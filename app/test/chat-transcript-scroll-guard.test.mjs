import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const src = readFileSync(fileURLToPath(new URL('../ui/src/chat-transcript.js', import.meta.url)), 'utf8')

test('PR #3859 R11b: programmatic scrollTop writes sync tracked refs and ignore synchronous scroll events', () => {
  // Every programmatic write flows through the one guarded helper.
  const writes = [...src.matchAll(/[A-Za-z_$][\w$]*\.scrollTop\s*=/g)].map(match => match[0])
  assert.ok(writes.length > 0, 'expected at least one scrollTop write')
  assert.deepEqual([...new Set(writes)], ['node.scrollTop ='], `unexpected raw scrollTop writes: ${[...new Set(writes)]}`)

  const helper = src.slice(src.indexOf('const writeScrollTop'), src.indexOf('const pinTail'))
  assert.match(helper, /programmaticScrollRef\.current = true[\s\S]*node\.scrollTop = top[\s\S]*finally \{\s*programmaticScrollRef\.current = false/)
  assert.match(helper, /lastScrollTopRef\.current = top/, 'tracked scrollTop must be synced before the write')
  assert.match(helper, /lastScrollEndRef\.current = scrollEnd\(node\)/, 'tracked scroll end must be synced before the write')
  assert.match(src, /if \(programmaticScrollRef\.current\) return/, 'onScroll must ignore synchronous events from programmatic writes')
})

test('PR #4486 review fixes: EventGroup disclosure guard, stale reveal reset, and scroll chaining', () => {
  const noteBlock = src.slice(src.indexOf('const noteFlowInteraction'), src.indexOf('const onFlowPointerDownCapture'))
  assert.match(
    noteBlock,
    /if \(compactGroup && follow\.current\) \{[\s\S]*if \(committed && !compactGroup\.hasAttribute\?\.\('data-open'\)\) \{\s*localDisclosureUntilRef\.current = until/,
    'expanding EventGroup while following must set localDisclosureUntilRef on commit'
  )

  const tailStart = src.indexOf('if (tailActivityChanged)')
  const tailBlock = src.slice(tailStart, src.indexOf('const node = scrollerRef.current', tailStart))
  assert.match(tailBlock, /compactRevealRef\.current = null/, 'tailActivityChanged must clear stale compactRevealRef')

  const nestedBlock = src.slice(src.indexOf('const isInsideNestedScrollable'), src.indexOf('const deferHeadRef'))
  assert.match(nestedBlock, /direction === 'down' \? st \+ ch < sh - 1 : st > 0/, 'nested scroll check must respect scroll direction room')
  assert.match(nestedBlock, /oby === 'contain' \|\| oby === 'none'/, 'nested scrollers at their boundary must chain unless CSS blocks overscroll')

  const revealStart = src.indexOf('const reveal = compactRevealRef.current')
  const revealBlock = src.slice(revealStart, src.indexOf('lastScrollEndRef.current = end', revealStart))
  assert.match(revealBlock, /const bottomSafe = sRect\.bottom - readComposerInset\(cs\) - 14/, 'compactRevealRef must check bottomSafe before shifting')
  assert.match(revealBlock, /overflow > 1 \? Math\.min\(overflow, dist, maxShift\) : 0/, 'compactRevealRef must only shift by visible overflow')
  assert.match(revealBlock, /writeScrollTop\(node, Math\.min\(end, top \+ shift\)\)/, 'compactRevealRef must go through writeScrollTop')

  const eventStart = src.indexOf('const onRevealGroup')
  const eventHandlerBlock = src.slice(eventStart, src.indexOf('observer.observe(column)', eventStart))
  assert.match(eventHandlerBlock, /event\.preventDefault\(\)/, 'desktop scroller must claim bt:reveal-group so generic component never raw-writes scrollTop')
  assert.match(eventHandlerBlock, /pendingRestoreRef\.current !== null/, 'bt:reveal-group must not scroll during active pendingRestore')
  assert.match(eventHandlerBlock, /writeScrollTop\(node,/, 'bt:reveal-group must go through writeScrollTop')
})
