// Plugin-only DOM adapter: bridges DSH's private DOM classes/attributes onto DS Bot's
// explicit `data-bt-*` contract so shared client modules never query DSH internals.
// Never imported by the desktop app (`app/ui/src/main.js`).
import { registerHostNodeSync, registerHostSlotSync } from './chat-room.js'
import { acquireInert, releaseInert } from './overlay-hooks.js'

const MIRROR_ATTRS = [
  ['data-chat-flow-key', 'data-bt-flow-key'],
  ['data-chat-flow-kind', 'data-bt-flow-kind'],
  ['data-chat-group-key', 'data-bt-group-key'],
  ['data-slot', 'data-bt-slot'],
]
const MIRROR_BY_SOURCE = new Map(MIRROR_ATTRS)
const CENTER_SELECTORS = ['[class*="_centerCol"]', '.dshDesktopConversationSurface']
const COLUMN_SELECTORS = ['[data-conversation-scroll] [class*="_column"]', '[data-conversation-scroll] [class*="_scrollBody"]']

// Grouped by target `data-bt-*` attribute so `stampOne` both sets AND removes flags
// when DSH removes its source attribute/class (e.g. `data-chat-running`).
const FLAG_RULES = [
  ['data-bt-center', CENTER_SELECTORS],
  ['data-bt-scroll', ['[data-conversation-scroll]']],
  ['data-bt-column', COLUMN_SELECTORS],
  ['data-bt-to-bottom', ['[class*="_toBottomSlot"] > button']],
  ['data-bt-flow', ['[data-chat-flow]']],
  ['data-bt-running', ['[data-chat-running]']],
  ['data-bt-composer', ['[data-composer-card]']],
  ['data-bt-composer-input', ['[data-composer-input]', '[data-composer-card] [role="textbox"][contenteditable="true"]']],
  ['data-bt-composing', ['[data-composer-composing]']],
]

// Single compound selector for fast subtree scanning on childList mutations outside chat flows.
const ALL_SOURCE_SELECTOR = [
  ...FLAG_RULES.flatMap(([, sels]) => sels),
  ...MIRROR_ATTRS.map(([from]) => `[${from}]`),
  '[data-chat-following-tail]',
].join(',')

// Narrow selector used inside `[data-bt-flow]`: skips shell/scroll/composer class-substring
// selectors so streaming markdown and tool output never trigger full-transcript scans.
const FLOW_SOURCE_SELECTOR = [
  '[data-chat-flow]',
  '[data-chat-running]',
  '[data-chat-flow-key]',
  '[data-chat-flow-kind]',
  '[data-chat-group-key]',
  '[data-slot]',
].join(',')

const CHAT_NODE_SLOT_SELECTOR = '[data-slot="conversation.chat.node"]'

const isElement = node => node != null && node.nodeType === 1
const classOf = el => (typeof el.className === 'string' ? el.className : '')
const isCenterClass = cls => cls.includes('_centerCol') || cls.includes('dshDesktopConversationSurface')
const isColumnClass = cls => cls.includes('_column') || cls.includes('_scrollBody')
const isToBottomSlotClass = cls => cls.includes('_toBottomSlot')
const isFlowItemClass = cls => cls.includes('_flowItem')

function setAttrIfChanged(el, name, value) {
  if (el.getAttribute(name) === value) return false
  el.setAttribute(name, value)
  return true
}

function removeAttrIfPresent(el, name) {
  if (!el.hasAttribute(name)) return false
  el.removeAttribute(name)
  return true
}

function setBoolFlag(el, name, matched) {
  return matched ? setAttrIfChanged(el, name, '') : removeAttrIfPresent(el, name)
}

function syncFlag(el, attr, selectors) {
  let matched = false
  for (const sel of selectors) {
    if (el.matches?.(sel)) { matched = true; break }
  }
  return setBoolFlag(el, attr, matched)
}

const DIRECT_FLAG_ATTRS = new Map([
  ['data-conversation-scroll', 'data-bt-scroll'],
  ['data-chat-flow', 'data-bt-flow'],
  ['data-chat-running', 'data-bt-running'],
  ['data-composer-card', 'data-bt-composer'],
  ['data-composer-composing', 'data-bt-composing'],
])

const COMPOSER_INPUT_SELS = FLAG_RULES.find(([attr]) => attr === 'data-bt-composer-input')[1]
const TO_BOTTOM_SELS = FLAG_RULES.find(([attr]) => attr === 'data-bt-to-bottom')[1]

function syncStepProcessEmpty(group, knownHasEmptied = false) {
  if (!isElement(group) || !group.hasAttribute('data-step-process')) return
  if (!knownHasEmptied && group.querySelector('[data-step-process-body] [data-slot="conversation.chat.node"][data-bt-emptied]') === null) {
    removeAttrIfPresent(group, 'data-bt-emptied')
    return
  }
  const hasNonEmptied = group.querySelector('[data-step-process-body] [data-slot="conversation.chat.node"]:not([data-bt-emptied])') !== null
  setBoolFlag(group, 'data-bt-emptied', !hasNonEmptied)
}

function syncSlotEmptied(slot, isEmptied) {
  if (!isElement(slot) || slot.getAttribute('data-slot') !== 'conversation.chat.node') return
  const item = slot.parentElement
  if (isElement(item) && isFlowItemClass(classOf(item))) {
    setBoolFlag(item, 'data-bt-emptied', isEmptied)
  }
  const group = slot.closest?.('[data-step-process]')
  if (!group) return
  if (!isEmptied) {
    removeAttrIfPresent(group, 'data-bt-emptied')
    return
  }
  syncStepProcessEmpty(group, true)
}

// Per-scroller live tail element sets avoid scanning the entire unvirtualized
// transcript whenever tail/toBottom nodes toggle.
function createTailTracker() {
  const refsByScroller = new WeakMap()
  const trackedScrollers = new Set()
  const toBottomSlots = new WeakSet()

  const ensureRefs = (scroller) => {
    let refs = refsByScroller.get(scroller)
    if (!refs) {
      refs = { following: new Set(), toBottom: new Set(), seeded: false }
      refsByScroller.set(scroller, refs)
    }
    return refs
  }

  const updateTrackedMembership = (scroller, refs) => {
    if (refs.following.size > 0 || refs.toBottom.size > 0) trackedScrollers.add(scroller)
    else trackedScrollers.delete(scroller)
  }

  const seedScroller = (scroller) => {
    if (!isElement(scroller)) return null
    const refs = ensureRefs(scroller)
    refs.following.clear()
    refs.toBottom.clear()
    if (scroller.hasAttribute('data-chat-following-tail')) refs.following.add(scroller)
    for (const el of scroller.querySelectorAll?.('[data-chat-following-tail]') ?? []) {
      refs.following.add(el)
    }
    for (const btn of scroller.querySelectorAll?.('[class*="_toBottomSlot"] > button') ?? []) {
      refs.toBottom.add(btn)
      if (btn.parentElement) toBottomSlots.add(btn.parentElement)
    }
    refs.seeded = true
    updateTrackedMembership(scroller, refs)
    return refs
  }

  const recordFollowing = (el, present) => {
    const scroller = el.closest?.('[data-conversation-scroll]')
    if (!scroller) return null
    const refs = ensureRefs(scroller)
    if (present) refs.following.add(el)
    else refs.following.delete(el)
    updateTrackedMembership(scroller, refs)
    return scroller
  }

  const recordToBottomButton = (btn, present, explicitScroller) => {
    const scroller = explicitScroller ?? btn.closest?.('[data-conversation-scroll]')
    if (btn.parentElement && present) toBottomSlots.add(btn.parentElement)
    if (!scroller) return null
    const refs = ensureRefs(scroller)
    if (present) refs.toBottom.add(btn)
    else refs.toBottom.delete(btn)
    updateTrackedMembership(scroller, refs)
    return scroller
  }

  const forgetScroller = (scroller) => {
    refsByScroller.delete(scroller)
    trackedScrollers.delete(scroller)
  }

  const pruneDetached = (dirtyScrollers) => {
    for (const scroller of trackedScrollers) {
      if (!scroller.isConnected || !scroller.hasAttribute('data-conversation-scroll')) {
        trackedScrollers.delete(scroller)
        if (scroller.isConnected) dirtyScrollers.add(scroller)
        else refsByScroller.delete(scroller)
        continue
      }
      const refs = refsByScroller.get(scroller)
      if (!refs) { trackedScrollers.delete(scroller); continue }
      let changed = false
      for (const el of refs.following) {
        if (!el.isConnected || !el.hasAttribute('data-chat-following-tail') || !scroller.contains(el)) {
          refs.following.delete(el)
          changed = true
        }
      }
      for (const btn of refs.toBottom) {
        const parent = btn.parentElement
        if (!btn.isConnected || !parent || !isToBottomSlotClass(classOf(parent)) || !scroller.contains(btn)) {
          refs.toBottom.delete(btn)
          changed = true
        }
      }
      updateTrackedMembership(scroller, refs)
      if (changed) dirtyScrollers.add(scroller)
    }
  }

  const applyTailState = (scroller) => {
    if (!isElement(scroller)) return
    if (!scroller.hasAttribute('data-conversation-scroll')) {
      removeAttrIfPresent(scroller, 'data-bt-following-tail')
      forgetScroller(scroller)
      return
    }
    let refs = refsByScroller.get(scroller)
    if (!refs || !refs.seeded) refs = seedScroller(scroller)
    let hasFollowing = false
    for (const el of refs.following) {
      if (el.isConnected && el.hasAttribute('data-chat-following-tail') && scroller.contains(el)) {
        hasFollowing = true
        break
      }
      refs.following.delete(el)
    }
    let hasToBottom = false
    if (!hasFollowing) {
      for (const btn of refs.toBottom) {
        const parent = btn.parentElement
        if (btn.isConnected && parent && isToBottomSlotClass(classOf(parent)) && scroller.contains(btn)) {
          hasToBottom = true
          break
        }
        refs.toBottom.delete(btn)
      }
    }
    updateTrackedMembership(scroller, refs)
    setAttrIfChanged(scroller, 'data-bt-following-tail', hasFollowing ? 'true' : (hasToBottom ? 'false' : 'true'))
  }

  return {
    toBottomSlots,
    seedScroller,
    ensureRefs,
    recordFollowing,
    recordToBottomButton,
    forgetScroller,
    pruneDetached,
    applyTailState,
  }
}

const defaultTracker = createTailTracker()

function stampOneFast(el, tracker, dirtyScrollers, dirtyGroups, deferTail) {
  if (!isElement(el)) return false
  const cls = classOf(el)
  const centerChanged = (isCenterClass(cls) || el.hasAttribute('data-bt-center'))
    ? syncFlag(el, 'data-bt-center', CENTER_SELECTORS)
    : false
  const hasScroll = el.hasAttribute('data-conversation-scroll')
  setBoolFlag(el, 'data-bt-scroll', hasScroll)
  if (isColumnClass(cls) || el.hasAttribute('data-bt-column')) {
    syncFlag(el, 'data-bt-column', COLUMN_SELECTORS)
  }
  if (el.tagName === 'BUTTON') {
    const parent = el.parentElement
    if (parent && isToBottomSlotClass(classOf(parent))) {
      setAttrIfChanged(el, 'data-bt-to-bottom', '')
      const scroller = tracker?.recordToBottomButton(el, true)
      if (scroller && dirtyScrollers) dirtyScrollers.add(scroller)
    } else if (el.hasAttribute('data-bt-to-bottom')) {
      removeAttrIfPresent(el, 'data-bt-to-bottom')
      const scroller = tracker?.recordToBottomButton(el, false)
      if (scroller && dirtyScrollers) dirtyScrollers.add(scroller)
    }
  } else if (el.hasAttribute('data-bt-to-bottom')) {
    removeAttrIfPresent(el, 'data-bt-to-bottom')
  }
  setBoolFlag(el, 'data-bt-flow', el.hasAttribute('data-chat-flow'))
  setBoolFlag(el, 'data-bt-running', el.hasAttribute('data-chat-running'))
  setBoolFlag(el, 'data-bt-composer', el.hasAttribute('data-composer-card'))
  const isCandidateInput = el.hasAttribute('data-composer-input')
    || (el.getAttribute('role') === 'textbox' && el.getAttribute('contenteditable') === 'true')
  if (isCandidateInput) {
    setBoolFlag(el, 'data-bt-composer-input', el.hasAttribute('data-composer-input') || Boolean(el.closest?.('[data-composer-card]')))
  } else if (el.hasAttribute('data-bt-composer-input')) {
    removeAttrIfPresent(el, 'data-bt-composer-input')
  }
  setBoolFlag(el, 'data-bt-composing', el.hasAttribute('data-composer-composing'))
  for (const [from, to] of MIRROR_ATTRS) {
    if (el.hasAttribute(from)) setAttrIfChanged(el, to, el.getAttribute(from) ?? '')
    else removeAttrIfPresent(el, to)
  }
  if (el.hasAttribute('data-chat-following-tail') && tracker) {
    const scroller = tracker.recordFollowing(el, true)
    if (scroller && dirtyScrollers) dirtyScrollers.add(scroller)
  }
  if (el.getAttribute('data-slot') === 'conversation.chat.node') {
    const isEmptied = el.hasAttribute('data-bt-emptied')
    const item = el.parentElement
    if (isElement(item) && isFlowItemClass(classOf(item))) {
      setBoolFlag(item, 'data-bt-emptied', isEmptied)
    }
    const group = el.closest?.('[data-step-process]')
    if (group && dirtyGroups && (isEmptied || group.hasAttribute('data-bt-emptied'))) {
      dirtyGroups.add(group)
    }
  } else if (isFlowItemClass(cls) && el.hasAttribute('data-bt-emptied')) {
    if (el.querySelector?.(':scope > [data-slot="conversation.chat.node"][data-bt-emptied]') === null) {
      removeAttrIfPresent(el, 'data-bt-emptied')
    }
  }
  if (hasScroll) {
    if (deferTail && dirtyScrollers) dirtyScrollers.add(el)
    else tracker.applyTailState(el)
  } else if (el.hasAttribute('data-bt-following-tail')) {
    removeAttrIfPresent(el, 'data-bt-following-tail')
    tracker.forgetScroller(el)
  }
  return centerChanged
}

function stampFlowNodeFast(el, dirtyGroups) {
  if (!isElement(el)) return
  setBoolFlag(el, 'data-bt-flow', el.hasAttribute('data-chat-flow'))
  setBoolFlag(el, 'data-bt-running', el.hasAttribute('data-chat-running'))
  for (const [from, to] of MIRROR_ATTRS) {
    if (el.hasAttribute(from)) setAttrIfChanged(el, to, el.getAttribute(from) ?? '')
    else removeAttrIfPresent(el, to)
  }
  if (el.getAttribute('data-slot') === 'conversation.chat.node') {
    const isEmptied = el.hasAttribute('data-bt-emptied')
    const item = el.parentElement
    if (isElement(item) && isFlowItemClass(classOf(item))) {
      setBoolFlag(item, 'data-bt-emptied', isEmptied)
    }
    const group = el.closest?.('[data-step-process]')
    if (group && dirtyGroups && (isEmptied || group.hasAttribute('data-bt-emptied'))) dirtyGroups.add(group)
  } else if (isFlowItemClass(classOf(el)) && el.hasAttribute('data-bt-emptied')) {
    if (el.querySelector?.(':scope > [data-slot="conversation.chat.node"][data-bt-emptied]') === null) {
      removeAttrIfPresent(el, 'data-bt-emptied')
    }
  }
}

export function syncDshAncestors(node) {
  for (let cur = isElement(node) ? node : node?.parentElement; isElement(cur); cur = cur.parentElement) {
    stampOneFast(cur, defaultTracker, null, null, false)
  }
}

function syncDshNodeWithTracker(root, tracker, dirtyScrollers, dirtyGroups, { inFlow = false, deferTail = false } = {}) {
  let centerChanged = false
  if (!root) return centerChanged
  if (inFlow) {
    if (isElement(root)) stampFlowNodeFast(root, dirtyGroups)
    if (root.firstElementChild !== null && typeof root.querySelectorAll === 'function') {
      for (const el of root.querySelectorAll(FLOW_SOURCE_SELECTOR)) stampFlowNodeFast(el, dirtyGroups)
    }
    return false
  }
  const scrollers = deferTail && dirtyScrollers ? dirtyScrollers : new Set()
  const resetScrollerRefs = (el) => {
    if (!el.hasAttribute('data-conversation-scroll')) return
    const refs = tracker.ensureRefs(el)
    refs.following.clear()
    refs.toBottom.clear()
    refs.seeded = true
  }
  if (isElement(root)) {
    resetScrollerRefs(root)
    if (stampOneFast(root, tracker, scrollers, dirtyGroups, true)) centerChanged = true
    if (root.hasAttribute('data-bt-center')) centerChanged = true
  }
  if (root.firstElementChild !== null && typeof root.querySelectorAll === 'function') {
    const matched = root.querySelectorAll(ALL_SOURCE_SELECTOR)
    for (const el of matched) {
      resetScrollerRefs(el)
      if (stampOneFast(el, tracker, scrollers, dirtyGroups, true)) centerChanged = true
      if (el.hasAttribute('data-bt-center')) centerChanged = true
    }
  }
  if (!deferTail) {
    for (const scroller of scrollers) tracker.applyTailState(scroller)
  }
  return centerChanged
}

export function syncDshNode(root) {
  const dirtyGroups = new Set()
  syncDshNodeWithTracker(root, defaultTracker, null, dirtyGroups, { deferTail: false })
  for (const group of dirtyGroups) syncStepProcessEmpty(group)
}

export function installDshAdapter(doc = document, subscribeCovered) {
  if (!doc) return () => {}
  const root = doc.body ?? doc.documentElement
  if (!root) return () => {}
  const tracker = createTailTracker()
  {
    const dirtyGroups = new Set()
    syncDshNodeWithTracker(root, tracker, null, dirtyGroups, { deferTail: false })
    for (const group of dirtyGroups) syncStepProcessEmpty(group)
  }
  const unregisterSync = registerHostNodeSync((node) => {
    for (let cur = isElement(node) ? node : node?.parentElement; isElement(cur); cur = cur.parentElement) {
      stampOneFast(cur, tracker, null, null, false)
    }
  })
  const unregisterSlotSync = registerHostSlotSync(syncSlotEmptied)
  let covered = false
  const held = new Map()
  const release = (column, ariaHidden) => {
    releaseInert(column)
    if (ariaHidden === null) removeAttrIfPresent(column, 'aria-hidden')
    else setAttrIfChanged(column, 'aria-hidden', ariaHidden)
    held.delete(column)
  }
  const syncCover = () => {
    if (!covered && held.size === 0) return
    const columns = new Set(covered ? root.querySelectorAll('[data-bt-center]') : [])
    for (const [column, ariaHidden] of held) {
      if (!columns.has(column)) release(column, ariaHidden)
    }
    for (const column of columns) {
      if (held.has(column)) continue
      held.set(column, column.getAttribute('aria-hidden'))
      acquireInert(column)
      setAttrIfChanged(column, 'aria-hidden', 'true')
    }
  }
  const unsubscribeCovered = subscribeCovered?.(value => {
    if (covered === value) return
    covered = value
    syncCover()
  })
  const dispose = () => {
    unsubscribeCovered?.()
    unregisterSlotSync()
    unregisterSync()
    for (const [column, ariaHidden] of held) release(column, ariaHidden)
  }
  if (typeof MutationObserver !== 'function') return dispose

  const observer = new MutationObserver((records) => {
    const dirtyScrollers = new Set()
    const dirtyGroups = new Set()
    let centerChanged = false
    let hadRemoved = false
    for (const record of records) {
      if (record.type === 'attributes') {
        const target = record.target
        if (!isElement(target)) continue
        const name = record.attributeName

        if (name === 'class') {
          const cls = classOf(target)
          if (isCenterClass(cls) || target.hasAttribute('data-bt-center')) {
            if (syncFlag(target, 'data-bt-center', CENTER_SELECTORS)) centerChanged = true
          }
          if (isColumnClass(cls) || target.hasAttribute('data-bt-column')) {
            syncFlag(target, 'data-bt-column', COLUMN_SELECTORS)
          }

          const isSlot = isToBottomSlotClass(cls)
          const wasSlot = !isSlot && tracker.toBottomSlots.has(target)
          if (isSlot || wasSlot) {
            const scroller = target.closest?.('[data-conversation-scroll]')
            if (isSlot) tracker.toBottomSlots.add(target)
            else tracker.toBottomSlots.delete(target)
            for (const child of target.children ?? []) {
              if (child.tagName === 'BUTTON') {
                syncFlag(child, 'data-bt-to-bottom', TO_BOTTOM_SELS)
                if (scroller) tracker.recordToBottomButton(child, isSlot, scroller)
              }
            }
            if (scroller) dirtyScrollers.add(scroller)
          }
          continue
        }

        if (name === 'data-chat-following-tail') {
          const scroller = tracker.recordFollowing(target, target.hasAttribute('data-chat-following-tail'))
          if (scroller) dirtyScrollers.add(scroller)
          continue
        }

        const mirrored = MIRROR_BY_SOURCE.get(name)
        if (mirrored) {
          if (target.hasAttribute(name)) setAttrIfChanged(target, mirrored, target.getAttribute(name) ?? '')
          else removeAttrIfPresent(target, mirrored)
          if (name === 'data-slot') {
            const item = target.parentElement
            if (isElement(item) && isFlowItemClass(classOf(item)) && (target.getAttribute('data-slot') === 'conversation.chat.node' || item.hasAttribute('data-bt-emptied'))) {
              const hasEmptied = item.querySelector?.(':scope > [data-slot="conversation.chat.node"][data-bt-emptied]') !== null
              setBoolFlag(item, 'data-bt-emptied', hasEmptied)
            }
            const group = target.closest?.('[data-step-process]')
            if (group && (target.getAttribute('data-slot') === 'conversation.chat.node' || group.hasAttribute('data-bt-emptied'))) {
              dirtyGroups.add(group)
            }
          }
          continue
        }

        const flag = DIRECT_FLAG_ATTRS.get(name)
        if (flag) {
          const present = target.hasAttribute(name)
          setBoolFlag(target, flag, present)
          if (name === 'data-conversation-scroll') {
            if (present) {
              tracker.seedScroller(target)
              dirtyScrollers.add(target)
            } else {
              removeAttrIfPresent(target, 'data-bt-following-tail')
              tracker.forgetScroller(target)
            }
            for (const col of target.querySelectorAll?.('[class*="_column"], [class*="_scrollBody"], [data-bt-column]') ?? []) {
              syncFlag(col, 'data-bt-column', COLUMN_SELECTORS)
            }
          }
          if (name === 'data-composer-card') {
            for (const tb of target.querySelectorAll?.('[role="textbox"][contenteditable="true"], [data-bt-composer-input]') ?? []) {
              syncFlag(tb, 'data-bt-composer-input', COMPOSER_INPUT_SELS)
            }
          }
          continue
        }

        if (name === 'data-composer-input' || name === 'role' || name === 'contenteditable') {
          const isCandidate = target.hasAttribute('data-composer-input')
            || (target.getAttribute('role') === 'textbox' && target.getAttribute('contenteditable') === 'true')
          if (isCandidate || target.hasAttribute('data-bt-composer-input')) {
            syncFlag(target, 'data-bt-composer-input', COMPOSER_INPUT_SELS)
          }
        }
        continue
      }
      if (record.type !== 'childList') continue
      const target = isElement(record.target) ? record.target : null
      const inFlow = target !== null && target.closest?.('[data-bt-flow]') !== null
      const parentGroup = target?.closest?.('[data-step-process]') ?? null
      for (const added of record.addedNodes) {
        if (!isElement(added)) continue
        const cls = classOf(added)
        // Only take the narrow flow path when the added node itself cannot introduce
        // outer shell/scroll/tail markers (keeps synthetic nested-structure tests intact).
        const staysInFlow = inFlow
          && !isCenterClass(cls)
          && !isColumnClass(cls)
          && !isToBottomSlotClass(cls)
          && !added.hasAttribute('data-conversation-scroll')
          && !added.hasAttribute('data-chat-following-tail')
          && !added.hasAttribute('data-composer-card')
          && !added.hasAttribute('data-composer-input')
          && !added.hasAttribute('data-composer-composing')
        if (syncDshNodeWithTracker(added, tracker, dirtyScrollers, dirtyGroups, { inFlow: staysInFlow, deferTail: true })) {
          centerChanged = true
        }
      }
      if (record.removedNodes.length > 0) {
        const targetIsFlowItem = target !== null && isFlowItemClass(classOf(target)) && target.hasAttribute('data-bt-emptied')
        for (const removed of record.removedNodes) {
          if (!isElement(removed)) continue
          hadRemoved = true
          const isChatNode = removed.getAttribute('data-slot') === 'conversation.chat.node'
          if (targetIsFlowItem && isChatNode) {
            if (target.querySelector?.(':scope > [data-slot="conversation.chat.node"][data-bt-emptied]') === null) {
              removeAttrIfPresent(target, 'data-bt-emptied')
            }
          }
          if (parentGroup && (isChatNode || (removed.firstElementChild !== null && removed.querySelector?.(CHAT_NODE_SLOT_SELECTOR) !== null))) {
            dirtyGroups.add(parentGroup)
          }
        }
      }
    }
    if (hadRemoved) {
      tracker.pruneDetached(dirtyScrollers)
      if (covered && !centerChanged) {
        for (const col of held.keys()) {
          if (!col.isConnected) { centerChanged = true; break }
        }
      }
    }
    for (const scroller of dirtyScrollers) tracker.applyTailState(scroller)
    for (const group of dirtyGroups) {
      if (group.isConnected) syncStepProcessEmpty(group)
    }
    if (centerChanged) syncCover()
  })

  observer.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      'class',
      'role',
      'contenteditable',
      'data-conversation-scroll',
      'data-chat-following-tail',
      'data-chat-flow',
      'data-chat-running',
      'data-chat-flow-key',
      'data-chat-flow-kind',
      'data-chat-group-key',
      'data-slot',
      'data-composer-card',
      'data-composer-input',
      'data-composer-composing',
    ],
  })
  return () => {
    observer.disconnect()
    dispose()
  }
}
