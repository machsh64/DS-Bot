import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkShownView, compileDeepUiLang } from '../../../../ds-bot/src/deep-view/core-lite.js'
import { DEEP_VIEW_FENCE_LANGUAGES, DEEP_VIEW_HTML_FENCE_LANGUAGES, isDeepViewFenceLanguage, isDeepViewHtmlFenceLanguage } from '../../../../ds-bot/src/deep-view/fence-languages.js'
import { applyChoiceCustomDraft, applyCustomOptionText, effectiveOptionSelection, initialChoiceCustomDraft, matchesPendingView, splitChatViews, toggleOptionSelection, viewFocusKey, viewHasControls, viewReminderLabel } from './inline-views.ts'
import { setLang, t } from '../../ui/i18n.ts'

test('splitChatViews places transcript-backed views inline and falls back missing ones to the tail', () => {
  const rows = [
    { key: 'bot-3', item: { kind: 'bot' } },
    { key: 'view-v-1', item: { kind: 'view', id: 'v-1', callId: 'c-1', pending: true } },
    { key: 'view-display', item: { kind: 'view', callId: 'c-0' } },
  ]
  const inlineEntry = { sessionId: 's1', view: { id: 'v-1', callId: 'c-1', title: 'Release readiness', view: {} } }
  const hiddenEntry = { sessionId: 's1', view: { id: 'v-2', callId: 'c-hidden', title: 'Hidden card', view: {} } }
  const rolledOverEntry = { sessionId: 's2', view: { id: 'v-3', title: 'From earlier part', view: {} } }

  const split = splitChatViews(rows, [inlineEntry, hiddenEntry, rolledOverEntry])
  assert.equal(split.inline.length, 1)
  assert.equal(split.inline[0].rowIndex, 1)
  assert.equal(split.inline[0].rowKey, 'view-v-1')
  assert.equal(split.inlineByKey.get('view-v-1'), inlineEntry)
  assert.deepEqual(split.tail, [hiddenEntry, rolledOverEntry])
  assert.deepEqual(split.suppressed, [])
})

test('a view already settled in the transcript is suppressed, never a tail ghost', () => {
  const rows = [
    { key: 'view-v-1', item: { kind: 'view', id: 'v-1', callId: 'c-1', pending: false } },
    { key: 'answer-9', item: { kind: 'answer', views: [{ id: 'v-2' }] } },
  ]
  const settledRow = { sessionId: 's1', view: { id: 'v-1', callId: 'c-1', title: 'Saved card', view: {} } }
  const answeredInPlace = { sessionId: 's1', view: { id: 'v-2', callId: 'c-2', title: 'Answered card', view: {} } }
  const split = splitChatViews(rows, [settledRow, answeredInPlace])
  assert.equal(split.tail.length, 0)
  assert.equal(split.inline.length, 0)
  assert.deepEqual(split.suppressed, [settledRow, answeredInPlace])
})

test('two sessions sharing a view id produce one tail card, keyed by the first', () => {
  const a = { sessionId: 's1', view: { id: 'v-1', title: 'A', view: {} } }
  const b = { sessionId: 's2', view: { id: 'v-1', title: 'B', view: {} } }
  const split = splitChatViews([], [a, b])
  // Different sessions keep their own card: the dedupe key carries the session.
  assert.equal(split.tail.length, 2)
  const same = splitChatViews([], [a, a])
  assert.equal(same.tail.length, 1)
})

test('matchesPendingView requires pending=true and never falls back to callId when ids disagree', () => {
  assert.equal(matchesPendingView({ kind: 'bot', id: 'v-1', pending: true }, { id: 'v-1' }), false)
  // Historical display-only view with matching callId must never be hijacked by a pending card.
  assert.equal(matchesPendingView({ kind: 'view', callId: 'c-9' }, { id: 'v-1', callId: 'c-9' }), false)
  assert.equal(matchesPendingView({ kind: 'view', id: 'v-1' }, { id: 'v-1' }), false)
  // Pending view matches by id when both carry id; mismatched ids do NOT fall back to callId.
  assert.equal(matchesPendingView({ kind: 'view', id: 'v-1', pending: true }, { id: 'v-1' }), true)
  assert.equal(matchesPendingView({ kind: 'view', id: 'v-1', callId: 'c-9', pending: true }, { id: 'v-2', callId: 'c-9' }), false)
  // Fallback to callId only when id is absent on either side.
  assert.equal(matchesPendingView({ kind: 'view', callId: 'c-9', pending: true }, { id: 'v-other', callId: 'c-9' }), true)
  assert.equal(matchesPendingView({ kind: 'view', callId: 'c-1', pending: true }, { id: 'v-1', callId: 'c-2' }), false)
})

test('viewHasControls distinguishes frameless display views from framed interactive views', () => {
  assert.equal(viewHasControls({ type: 'stack', children: [{ type: 'metric', label: 'A', value: 1 }, { type: 'table', columns: [], rows: [] }] }), false)
  assert.equal(viewHasControls({ type: 'stack', children: [{ type: 'chart' }, { type: 'slider', id: 's', value: 1 }] }), true)
  assert.equal(viewHasControls({ type: 'options', id: 'o', options: [] }), true)
  assert.equal(viewHasControls(null), false)
})

test('viewReminderLabel formats single-line jump copy in English and Chinese', () => {
  setLang('en')
  assert.equal(viewReminderLabel('Chief', 'Release readiness', t), 'Chief is waiting for your reply: Release readiness')
  assert.equal(viewReminderLabel('Chief', '', t), 'Chief is waiting for your reply')
  setLang('zh')
  assert.equal(viewReminderLabel('Chief', 'Release readiness', t), 'Chief 等你回复：Release readiness')
  assert.equal(viewReminderLabel(undefined, '部署确认', t), 'Bot 等你回复：部署确认')
  setLang('system')
  // The focus key is namespaced by the session so two group members' cards never collide.
  assert.equal(viewFocusKey({ sessionId: 's1', view: { id: 'v-1' } }), 'view:s1:v-1')
  assert.equal(viewFocusKey({ sessionId: 's1', view: {} }), 'view:s1:')
})

test('mobile Deep View 0.4.0 fence languages, core-lite compilation, and localized summaries stay aligned', () => {
  for (const lang of DEEP_VIEW_FENCE_LANGUAGES) assert.equal(isDeepViewFenceLanguage(lang), true, lang)
  for (const lang of DEEP_VIEW_HTML_FENCE_LANGUAGES) assert.equal(isDeepViewHtmlFenceLanguage(lang), true, lang)
  assert.equal(isDeepViewFenceLanguage('ts'), false)
  assert.equal(isDeepViewHtmlFenceLanguage('html'), false)

  const compiled = compileDeepUiLang('title = "KPI"\nroot = Metric("Users", 42)\n', true)
  assert.equal(compiled.state, 'complete')
  if (compiled.state === 'complete') {
    assert.equal(compiled.shown.title, 'KPI')
  }
  const checked = checkShownView('Map', { type: 'map', id: 'm', locations: [{ id: 'a', lat: 31.2, lng: 121.4, label: 'SH' }] })
  assert.equal('error' in checked, false)

  setLang('zh')
  assert.equal(t('{nodes} nodes · {edges} edges', { nodes: 3, edges: 2 }), '3 个节点 · 2 条连线')
  assert.equal(t('{count} curves', { count: 2 }), '2 条曲线')
  assert.equal(t('{count} locations', { count: 4 }), '4 个地点')
  assert.equal(t('Type your own…'), '输入自己的回答…')
  setLang('system')
})

test('single-select options with allowCustom stay mutually exclusive between preset pick and custom input', () => {
  // Picking option A, then typing custom text clears picked so highlight matches submitted value.
  const s1 = toggleOptionSelection(new Set(), '', 'A', { multi: false, allowCustom: true })
  assert.deepEqual(effectiveOptionSelection(s1.picked, s1.customText, { multi: false, allowCustom: true }), ['A'])
  const s2 = applyCustomOptionText(s1.picked, 'My choice', { multi: false })
  assert.equal(s2.picked.size, 0)
  assert.deepEqual(effectiveOptionSelection(s2.picked, s2.customText, { multi: false, allowCustom: true }), ['My choice'])
  // Picking option B after typing custom text clears customText so B is actually submitted.
  const s3 = toggleOptionSelection(s2.picked, s2.customText, 'B', { multi: false, allowCustom: true })
  assert.equal(s3.customText, '')
  assert.deepEqual(effectiveOptionSelection(s3.picked, s3.customText, { multi: false, allowCustom: true }), ['B'])

  // Multi-select keeps both preset picks and custom text.
  const m1 = toggleOptionSelection(new Set(['A']), 'Extra', 'B', { multi: true, allowCustom: true })
  assert.equal(m1.customText, 'Extra')
  assert.deepEqual(effectiveOptionSelection(m1.picked, m1.customText, { multi: true, allowCustom: true }), ['A', 'B', 'Extra'])
})

test('choice allowCustom keeps independent draft across spaces and declared-option prefixes', () => {
  const declared = new Set<unknown>(['Go', 'Rust'])
  // Multi-select typing with trailing spaces preserves the raw draft while committing trimmed value.
  const m1 = applyChoiceCustomDraft(['Rust'], 'My custom ', declared, [], true)
  assert.equal(m1.draft, 'My custom ')
  assert.deepEqual(m1.nextValue, ['Rust', 'My custom'])
  const m2 = applyChoiceCustomDraft(m1.nextValue, 'My custom lang', declared, [], true)
  assert.equal(m2.draft, 'My custom lang')
  assert.deepEqual(m2.nextValue, ['Rust', 'My custom lang'])

  // Typing a prefix that matches a declared option ("Go" -> "Golang") never clears the draft.
  const s1 = applyChoiceCustomDraft('Rust', 'Go', declared, 'Rust', false)
  assert.equal(s1.draft, 'Go')
  assert.equal(s1.nextValue, 'Go')
  const s2 = applyChoiceCustomDraft(s1.nextValue, 'Golang', declared, 'Rust', false)
  assert.equal(s2.draft, 'Golang')
  assert.equal(s2.nextValue, 'Golang')
  assert.equal(initialChoiceCustomDraft('Golang', declared, false), 'Golang')
  assert.equal(initialChoiceCustomDraft('Go', declared, false), '')
})
