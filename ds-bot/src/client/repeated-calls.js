// Some models use the same short call ids again and again. DSH's own page tells calls apart by
// their id alone, so all calls with one id are one row there: it stays where the first one ran
// and shows the last. A card drawn again under its id then vanished, and a card of a later turn
// took the place of an earlier one.
//
// DSH lets a plugin follow the same events with definitions of its own. These run DSH's own one,
// but know a call by its turn and step too. A call whose id came up before gets a row of its own;
// the first one keeps the row DSH has for it. What each row is for, `callOf` reads from a node
// that is never drawn. Calls with ids of their own are left to DSH.
export const CALL_ROW_KIND = 'ds-bot:tool-call'
export const SAME_ID_KIND = 'ds-bot:same-id-calls'

// The key DSH's store has a node under is DSH's to make, so it is learned from the first one.
let keyStart = ''
export const sameIdKey = callId => `${keyStart}${callId}`

const inStep = (dshDefinition, event) => {
  const call = dshDefinition()?.match(event)
  const { turn, step } = event.data ?? {}
  return call && Number.isInteger(turn) && Number.isInteger(step) ? { call, turn, step } : null
}

const withState = (context, state) => ({ ...context, state })

// The ids of the calls up to one, each with the place it first had. A long chat has thousands,
// so the newest call adds to the list the others have, also when it is read again; any other
// starts from a copy.
function withCall({ places, size } = { places: new Map(), size: 0 }, callId) {
  const isNewest = places.size === 0 || places.last === size || (places.last === size + 1 && places.lastId === callId)
  const list = isNewest ? places : new Map([...places].filter(([, place]) => place <= size))
  if (!list.has(callId)) list.set(callId, size + 1)
  list.last = size + 1
  list.lastId = callId
  return { seen: { places: list, size: size + 1 }, isRepeated: list.get(callId) <= size }
}

function repeatedCallRows(dshDefinition) {
  const match = (event) => {
    const found = inStep(dshDefinition, event)
    return found && { id: JSON.stringify([found.turn, found.step, found.call.id]), role: found.call.role }
  }
  return {
    kind: CALL_ROW_KIND,
    target: 'chat',
    match: { 'assistant/live-chunk': match, 'tool/call': match, 'tool/result': match },
    start(context, start, reader) {
      return {
        call: dshDefinition().start(context, start, reader),
        ...withCall(reader.previous(CALL_ROW_KIND)?.state.seen, JSON.parse(context.id)[2]),
      }
    },
    update: (context, next) => ({ ...context.state, call: dshDefinition().update(withState(context, context.state.call), next) }),
    publication: next => dshDefinition()?.publication?.(next) ?? 'immediate',
    buildViewNode(context) {
      if (context.state?.isRepeated) return dshDefinition().buildViewNode(withState(context, context.state.call))
      // A row that was there may not be taken back, only hidden.
      const current = context.current.get('chat')
      return !current || current.visibility === 'hidden' ? current ?? null : { ...current, visibility: 'hidden' }
    },
  }
}

const stepKey = (turn, step) => `${turn}.${step}`
const NO_STEP = stepKey()
const stepOf = ({ event, location }) => stepKey(event.data.turn ?? location.turn?.turn, event.data.step ?? location.step?.step)

// A form that waits, a request or an approval is looked up by the id of its call, and it is for
// the newest one. So an earlier call takes an id of its own, as in DS Bot's own chats, and keeps
// what the model sent as `modelCallId`.
const asEarlier = (call, mark) => ({
  ...call,
  callId: `${call.callId}@${mark}`,
  modelCallId: call.callId,
  subCalls: call.subCalls.map(each => asEarlier(each, mark)),
})

// All calls with one id, each followed for itself.
function sameIdCalls(dshDefinition) {
  // The page may start in the middle of a call, so any of its events can come first.
  const match = (event) => {
    const call = dshDefinition()?.match(event)
    return call ? { id: call.id, role: 'start' } : null
  }
  const callFor = ({ steps, newest }, next) => {
    const { event } = next
    if (event.type === 'tool/call') return undefined
    // What a script called does not say in which step, but it runs before the next call does.
    if (event.type !== 'tool/result') return newest
    const step = stepOf(next)
    // On a page that starts within a script, only its result says where the script ran.
    if (!steps.has(step) && newest?.step === NO_STEP) {
      steps.delete(NO_STEP)
      steps.set(step, Object.assign(newest, { step }))
    }
    return steps.get(step)
  }
  // `state` starts over whenever DSH reads the events again, so it may grow in place.
  const follow = (context, state, next) => {
    const definition = dshDefinition()
    let call = callFor(state, next)
    if (call === undefined) {
      call = { step: stepOf(next), first: next, state: definition.start(withState(context, undefined), next) }
      if (next.event.type !== 'tool/call') call.state = definition.update(withState(context, call.state), next)
      state.steps.set(call.step, call)
      state.newest = call
    } else call.state = definition.update(withState(context, call.state), next)
    return state
  }
  const nodeOf = (context, call) => dshDefinition()?.buildViewNode({ ...withState(context, call.state), start: call.first, current: new Map() }) ?? null
  return {
    kind: SAME_ID_KIND,
    target: 'chat',
    match: { 'tool/call': match, 'tool/result': match, 'tool/ptc-dispatch-start': match, 'tool/ptc-dispatch': match },
    start(context, next) {
      keyStart = context.key.slice(0, context.key.length - context.id.length)
      return follow(context, { steps: new Map(), newest: undefined }, next)
    },
    update: (context, next) => follow(context, context.state, next),
    buildViewNode(context) {
      const { steps, newest } = context.state ?? {}
      const node = steps?.size > 1 ? nodeOf(context, newest) : null
      if (node === null) return context.current.get('chat') ?? null
      // Read by row, so a chat with thousands of calls does not make them all again for each.
      const callAt = (turn, step) => {
        const call = steps.get(stepKey(turn, step))
        const root = call && nodeOf(context, call)?.data.root
        if (root === undefined || call === newest) return root
        if (call.root !== root) Object.assign(call, { root, earlier: asEarlier(root, call.step) })
        return call.earlier
      }
      return { ...node, kind: SAME_ID_KIND, visibility: 'hidden', data: { callAt } }
    },
  }
}

// Installed only with DS Bot's own cells, so Agent mode keeps DSH's rows as they are.
export function installRepeatedCallRows(uiConversation) {
  const events = uiConversation?.events
  if (typeof events?.register !== 'function' || typeof events.entries !== 'function') return () => {}
  const dshDefinition = () => events.entries().find(entry => entry.kind === 'tool-call' && entry.target === 'chat')
  const removers = [sameIdCalls(dshDefinition), repeatedCallRows(dshDefinition)].map(definition => events.register(definition))
  return () => { for (const remove of removers.reverse()) remove() }
}

// The call a row is for: the one that ran where the row stands. `sameId` is the node of all calls
// with the row's id, if any.
export function callOf(node, sameId) {
  const root = node?.data?.root
  if (!root || typeof root !== 'object') return null
  // Until the first call the start of the keys is not known, and an id may be the key of another node.
  if (sameId?.kind !== SAME_ID_KIND) return root
  return sameId.data.callAt(node.location?.turn?.turn, node.location?.step?.step) ?? root
}
