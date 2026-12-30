// The saved half of a Bot's own initiative (initiative.js): what the Bot takes care of
// (`bot.duty`, the user's setting) and where it is with that (`bot.pace`).

// The messages that wake a Bot when nobody wrote: a look at what it takes care of, and a
// return it set.
export const OWN_TIME = 'own-time'
export const COME_BACK = 'come-back'

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const time = at => Number.isFinite(at) && at > 0
const count = value => Number.isInteger(value) && value > 0
const word = value => typeof value === 'string' && value !== ''

// A saved record that cannot be read is dropped, not guessed at (store.js).
export function cleanDuty(value) {
  if (!record(value) || typeof value.text !== 'string') return undefined
  return { text: value.text, on: value.on === true }
}

export function cleanPace(value) {
  if (!record(value)) return undefined
  const returnOf = entry => (record(entry) && time(entry.at) && word(entry.for)
    ? { at: entry.at, for: entry.for, setAt: time(entry.setAt) ? entry.setAt : entry.at, ...(word(entry.by) ? { by: entry.by } : {}), ...(entry.forDuty === true ? { forDuty: true } : {}), ...(word(entry.onBehalf) ? { onBehalf: entry.onBehalf } : {}), ...(entry.imOrigin ? { imOrigin: entry.imOrigin } : {}) }
    : undefined)
  const lookOf = entry => (record(entry)
    ? { ...(time(entry.at) ? { at: entry.at } : {}), ...(word(entry.for) ? { for: entry.for } : {}), ...(entry.soon === true && time(entry.at) ? { soon: true } : {}), ...(entry.held === true ? { held: true } : {}), ...(count(entry.idle) ? { idle: entry.idle } : {}) }
    : undefined)
  const turnOf = (entry) => {
    if (!record(entry) || ![OWN_TIME, COME_BACK].includes(entry.kind) || !word(entry.exchangeId) || !time(entry.at)) return undefined
    const back = returnOf(entry.back)
    if (entry.kind === COME_BACK && back === undefined && entry.joined !== true) return undefined
    return { kind: entry.kind, exchangeId: entry.exchangeId, at: entry.at, ...(entry.joined === true ? { joined: true } : {}), ...(back ? { back } : {}) }
  }
  const next = returnOf(value.next)
  const look = lookOf(value.look)
  const turn = turnOf(value.turn)
  const done = (Array.isArray(value.done) ? value.done : []).filter(entry => record(entry) && time(entry.at) && word(entry.text)).map(({ at, text }) => ({ at, text }))
  const resting = (Array.isArray(value.resting) ? value.resting : []).filter(word)
  const today = record(value.today) && word(value.today.day) ? { day: value.today.day, done: count(value.today.done) ? value.today.done : 0, tokens: count(value.today.tokens) ? value.today.tokens : 0 } : undefined
  return {
    ...(time(value.userAt) ? { userAt: value.userAt } : {}),
    ...(value.imOrigin ? { imOrigin: value.imOrigin } : {}),
    ...(next ? { next } : {}),
    ...(look ? { look } : {}),
    ...(turn ? { turn } : {}),
    ...(done.length > 0 ? { done } : {}),
    ...(today ? { today } : {}),
    ...(resting.length > 0 ? { resting } : {}),
  }
}
