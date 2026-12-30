import { useContext, useMemo, useRef, useState } from 'react'
import { Image, Linking, PanResponder, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import { ScrollView as GHScrollView } from 'react-native-gesture-handler'
import * as Clipboard from 'expo-clipboard'
import * as Haptics from 'expo-haptics'
import { INKS } from '../../../../ds-bot/src/shared/inks.js'
import Svg, { Circle, Line, Path, Polygon, Polyline, Rect } from 'react-native-svg'
import { compileFormula, createScope, evaluate, isFormula, choiceValue, inputDefault, show } from '../../../../ds-bot/src/deep-view/core-lite.js'
import { t } from '../../ui/i18n.ts'
import { DeepViewButton, DeepViewCard } from '../../ui/DeepViewCard.tsx'
import { DotsIcon } from '../../ui/icons.tsx'
import { radius, type as typeScale, type Palette } from '../../ui/tokens.ts'
import { Markdown, Selecting, registerDeepViewFenceRenderer } from './markdown.tsx'
import { computeTableWidths } from './markdown-model.ts'
import { useTeam } from '../../team/context.tsx'
import { clearDrafts, useDrafts, usePersistentState } from './draft-state.ts'
import { applyChoiceCustomDraft, applyCustomOptionText, effectiveOptionSelection, initialChoiceCustomDraft, toggleOptionSelection } from './inline-views.ts'
import { settledFormFieldValue, settledViewValues, type SettledViewAnswer } from './settled.ts'

const type = typeScale
const SERIES = ['accent', 'green', 'magenta', 'violet', 'cyan', 'star']

// A show_view card, split the way every card on the phone is split: the blueprint
// body renders the content and the answer/dismiss interactions, and DeepViewCard
// owns the frame. A pending card and a transcript card with controls take the
// active frame; a display-only transcript view flows unframed like the Bot's text.
export function ViewCard({ sessionId, id, draftId, title, root, p, readOnly, displayOnly, unframed, indent, onSettled }: {
  sessionId: string
  id?: string
  // Names the draft of a card that has no view id, such as a past one in the transcript.
  draftId?: string
  title?: string
  root: unknown
  p: Palette
  readOnly?: boolean
  displayOnly?: boolean
  unframed?: boolean
  indent?: boolean
  onSettled?: () => void
}) {
  return (
    <DeepViewCard variant={unframed === true ? 'unframed' : 'active'} indent={indent === true} title={title} p={p}>
      <ViewBlueprintBody sessionId={sessionId} id={id} draftId={draftId} root={root} p={p} readOnly={readOnly} displayOnly={displayOnly} unframed={unframed} onSettled={onSettled} />
    </DeepViewCard>
  )
}

// A node value is either literal or `{ '=': 'formula' }` resolved against the
// view's inputs and `let`s. A formula that fails under the current values shows
// a placeholder only where it sits, like the desktop's errored cell.
// `root` is the blueprint's root node (stack, options, form, …), as the computer stores it.
// The body is frameless so the Needs-you inbox can render the same content inline.
export function ViewBlueprintBody({ sessionId, id, draftId, root, settledAnswer, p, readOnly, displayOnly, unframed, onSettled }: {
  sessionId: string
  id?: string
  draftId?: string
  root: unknown
  settledAnswer?: SettledViewAnswer
  p: Palette
  readOnly?: boolean
  displayOnly?: boolean
  unframed?: boolean
  onSettled?: () => void
}) {
  const identity = id ?? draftId
  const draftKey = identity === undefined ? undefined : `view:${sessionId}:${identity}`
  const drafts = useDrafts()
  const [inputs, setInputs] = usePersistentState<Map<string, unknown>>(draftKey, () => {
    const defaults = collectInputs(root)
    for (const [id, value] of Object.entries(settledAnswer?.values?.inputs ?? {})) defaults.set(id, value)
    return defaults
  })
  const [lets] = useState<Map<string, unknown>>(() => collectLets(root))
  const [done, setDone] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [failed, setFailed] = useState<string | null>(null)
  const { call } = useTeam()
  const lookup = useMemo(() => createScope(inputs, lets), [inputs, lets])
  const val = (v: unknown) => {
    if (!isFormula(v)) return v
    const compiled = compileFormula(String((v as Record<string, unknown>)['=']))
    if ('error' in compiled) return undefined
    try {
      const out = evaluate(compiled.tree, lookup)
      return 'error' in out ? undefined : out.value
    } catch { return undefined }
  }
  // The answer names the component that sent it (deep-view's validateViewAnswer);
  // the card's inputs ride along so the Bot sees what the slider or choice was set to.
  const answer = (component: string, _kind: string, values: unknown) => {
    if (readOnly || displayOnly || done !== null || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setFailed(null)
    const sent = { ...(values as Record<string, unknown>), ...(inputs.size > 0 ? { inputs: Object.fromEntries(inputs) } : {}) }
    call('view-reply', { sessionId, viewId: id, action: component, values: sent })
      .then(() => { void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success); clearDrafts(drafts, draftKey); setFailed(null); setDone(component); onSettled?.() })
      .catch((failure: { message?: string }) => setFailed(failure?.message ?? String(failure)))
      .finally(() => { busyRef.current = false; setBusy(false) })
  }
  const dismiss = () => {
    if (readOnly || displayOnly || done !== null || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setFailed(null)
    void call('dismiss-view', { sessionId })
      .then(() => { clearDrafts(drafts, draftKey); setDone('dismiss'); onSettled?.() })
      .catch((failure: { message?: string }) => setFailed(failure?.message ?? String(failure)))
      .finally(() => { busyRef.current = false; setBusy(false) })
  }
  const surfaceBg = unframed === true ? p.main : p.card
  return (
    <View>
      <Node node={root} val={val} p={p} surfaceBg={surfaceBg} readOnly={readOnly === true || busy || done !== null} inputs={inputs} setInputs={setInputs} answer={answer} settledAnswer={settledAnswer} done={done} draftKey={draftKey} />
      {done === null && readOnly !== true && displayOnly !== true ? <Pressable accessibilityRole="button" disabled={busy} onPress={dismiss} style={[styles.dismiss, busy ? { opacity: 0.4 } : null]}><Text style={[type.caption, { color: p.ink3 }]}>{t('Dismiss')}</Text></Pressable> : null}
      {failed !== null ? <Text accessibilityRole="alert" style={[type.caption, { color: p.danger, marginTop: 4 }]}>{failed}</Text> : null}
      {done !== null && done !== 'dismiss' ? <Text style={[type.caption, { color: p.green, marginTop: 4 }]}>{t('Done')}</Text> : null}
    </View>
  )
}

// Inputs seed the formula scope with their declared values.
function collectInputs(blueprint: unknown, into = new Map<string, unknown>()): Map<string, unknown> {
  for (const node of walk(blueprint)) {
    if (node?.id !== undefined && ['slider', 'number', 'choice', 'toggle', 'input'].includes(String(node.type))) {
      into.set(String(node.id), inputDefault(node))
    }
  }
  return into
}
function collectLets(blueprint: unknown, into = new Map<string, unknown>()): Map<string, unknown> {
  for (const node of walk(blueprint)) {
    if (node?.let !== undefined) for (const [k, v] of Object.entries(node.let as Record<string, unknown>)) {
      const compiled = compileFormula(String((v as Record<string, unknown>)['='] ?? v))
      if (!('error' in compiled)) into.set(k, compiled.tree)
    }
  }
  return into
}
function* walk(node: unknown): Generator<Record<string, unknown>> {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return
  const rec = node as Record<string, unknown>
  yield rec
  if (Array.isArray(rec.children)) for (const child of rec.children) yield* walk(child)
  if (Array.isArray(rec.options)) for (const opt of rec.options) yield* walk(opt)
}

function Node({ node, val, p, surfaceBg, readOnly, inputs, setInputs, answer, settledAnswer, done, draftKey }: {
  node: unknown; val: (v: unknown) => unknown; p: Palette; surfaceBg: string; readOnly: boolean
  inputs: Map<string, unknown>; setInputs: (fn: (m: Map<string, unknown>) => Map<string, unknown>) => void
  answer: (id: string, action: string, values: unknown) => void; settledAnswer?: SettledViewAnswer; done: string | null; draftKey?: string
}) {
  if (node === null || typeof node !== 'object') return null
  const n = node as Record<string, unknown>
  const kids = () => (Array.isArray(n.children) ? n.children.map((c, i) => <Node key={i} node={c} val={val} p={p} surfaceBg={surfaceBg} readOnly={readOnly} inputs={inputs} setInputs={setInputs} answer={answer} settledAnswer={settledAnswer} done={done} draftKey={draftKey} />) : null)
  switch (n.type) {
    case 'stack': return <View style={{ gap: 10 }}>{kids()}</View>
    // Each cell takes an even share and wraps under the others when the card is too narrow.
    case 'row': return <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>{(kids() ?? []).map((kid, i) => <View key={i} style={{ flexGrow: 1, flexBasis: 220, minWidth: 0 }}>{kid}</View>)}</View>
    case 'tabs': return <TabsNode n={n} val={val} p={p} surfaceBg={surfaceBg} readOnly={readOnly} inputs={inputs} setInputs={setInputs} answer={answer} settledAnswer={settledAnswer} done={done} draftKey={draftKey} />
    case 'badge': {
      const tone = String(val(n.tone) ?? 'neutral')
      const toneColor: Record<string, string> = { good: p.green, warn: p.star, bad: p.danger, accent: p.accent }
      const fg = toneColor[tone] ?? p.ink2
      return (
        <View style={{ alignSelf: 'flex-start', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: p.hover }}>
          <Text style={[type.caption, { color: fg, fontWeight: '500' }]}>{String(val(n.text) ?? '')}</Text>
        </View>
      )
    }
    case 'image': {
      const src = String(n.src ?? '')
      const alt = String(n.alt ?? '')
      const caption = n.caption !== undefined ? String(val(n.caption) ?? '') : ''
      return (
        <View style={{ gap: 4 }}>
          {/^https:\/\//i.test(src)
            ? <Image source={{ uri: src }} accessibilityLabel={alt} style={{ width: '100%', height: 180, borderRadius: radius.item, backgroundColor: p.hover }} resizeMode="contain" />
            : <Text style={[type.caption, { color: p.ink3 }]}>{alt || t('Open it on the computer')}</Text>}
          {caption !== '' ? <Text style={[type.caption, { color: p.ink2 }]}>{caption}</Text> : null}
        </View>
      )
    }
    case 'steps': {
      const items = Array.isArray(n.items) ? n.items as Record<string, unknown>[] : []
      const dotColor: Record<string, string> = { done: p.green, active: p.accent, blocked: p.danger, pending: p.line2 }
      return (
        <View style={{ gap: 8 }}>
          {items.map((item, i) => {
            const st = String(val(item?.status) ?? 'pending')
            const detail = item?.detail !== undefined ? String(val(item.detail) ?? '') : ''
            const time = item?.time !== undefined ? String(val(item.time) ?? '') : ''
            return (
              <View key={i} style={{ flexDirection: 'row', gap: 10, alignItems: 'flex-start' }}>
                <View style={{ width: 9, height: 9, borderRadius: 5, marginTop: 5, backgroundColor: dotColor[st] ?? p.line2 }} />
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text style={[type.small, { color: st === 'blocked' ? p.danger : st === 'pending' ? p.ink2 : p.ink, fontWeight: st === 'active' ? '600' : '500' }]}>
                    {String(item?.label ?? '')}{time !== '' ? ` · ${time}` : ''}
                  </Text>
                  {detail !== '' ? <Text style={[type.caption, { color: p.ink2 }]}>{detail}</Text> : null}
                </View>
              </View>
            )
          })}
        </View>
      )
    }
    case 'text': {
      const text = val(n.text)
      return text === undefined ? <Placeholder p={p} /> : <Markdown text={String(text)} p={p} textColor={n.tone === 'muted' ? p.ink2 : p.ink} />
    }
    case 'metric': {
      const value = val(n.value)
      return value === undefined ? <Placeholder p={p} /> : (
        <View>
          <Text style={[type.caption, { color: p.ink3 }]}>{String(val(n.label) ?? '')}</Text>
          <Text style={[type.largeTitle, { color: p.ink }]}>{show(value)}</Text>
          {n.caption !== undefined ? <Text style={[type.caption, { color: p.ink2 }]}>{String(val(n.caption) ?? '')}</Text> : null}
        </View>
      )
    }
    case 'table': {
      // Columns are { key, label }; a cell may be a formula, shown as its value.
      const columns = val(n.columns), rows = val(n.rows)
      if (!Array.isArray(columns) || !Array.isArray(rows)) return <Placeholder p={p} />
      const label = (column: unknown) => column !== null && typeof column === 'object' ? String(val((column as { label?: unknown }).label) ?? (column as { key?: unknown }).key ?? '') : String(column)
      const cell = (value: unknown) => {
        const out = val(value)
        if (out === undefined) return '…'
        if (out !== null && typeof out === 'object' && !Array.isArray(out) && (out as { type?: unknown }).type === 'badge') {
          return String((out as { text?: unknown }).text ?? '')
        }
        return typeof out === 'number' ? show(out) : String(out ?? '')
      }
      return <DataTable columns={columns.map(label)} rows={rows.map(row => Array.isArray(row) ? row.map(cell) : [])} p={p} />
    }
    case 'chart': {
      const kind = String(val(n.kind) ?? 'bar')
      if (kind === 'scatter') {
        const rows = Array.isArray(n.data) ? n.data as Record<string, unknown>[] : []
        const xKey = String(n.xKey ?? 'x'), yKey = String(n.yKey ?? 'y')
        const cols = n.colorKey ? [String(n.colorKey), xKey, yKey] : [xKey, yKey]
        return (
          <View style={{ gap: 6 }}>
            <DataTable columns={cols} rows={rows.slice(0, 20).map(row => cols.map(k => String(row?.[k] ?? '')))} p={p} />
            {n.caption !== undefined ? <Text style={[type.caption, { color: p.ink3 }]}>{String(val(n.caption) ?? '')}</Text> : null}
          </View>
        )
      }
      const categories = val(n.categories), series = val(n.series)
      if (!Array.isArray(categories) || !Array.isArray(series)) return <Placeholder p={p} />
      const mappedKind = kind === 'sparkline' ? 'line' : (kind === 'histogram' || kind === 'waterfall') ? 'bar' : kind
      return <Chart kind={mappedKind} categories={categories.map(String)} series={series as { name?: string; values?: unknown[]; data?: unknown[] }[]} unit={String(val(n.unit) ?? '')} caption={n.caption !== undefined ? String(val(n.caption) ?? '') : undefined} p={p} surfaceBg={surfaceBg} />
    }
    case 'progress': {
      const percent = val(n.percent)
      const pct = percent !== undefined ? Number(percent) : Number(val(n.value) ?? 0) / Math.max(1, Number(val(n.max) ?? 1)) * 100
      return (
        <View style={{ gap: 4 }}>
          <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
            <Text style={[type.caption, { color: p.ink2, flex: 1, minWidth: 0 }]}>{String(val(n.label) ?? '')}</Text>
            <Text style={[type.caption, { color: p.ink3, flexShrink: 0 }]}>{n.valueLabel !== undefined ? String(val(n.valueLabel)) : `${Math.round(pct)}%`}</Text>
          </View>
          <View style={[styles.track, { backgroundColor: p.hover }]}>
            <View style={{ width: `${Math.min(100, Math.max(0, pct))}%`, height: '100%', borderRadius: 3, backgroundColor: p.accent }} />
          </View>
        </View>
      )
    }
    case 'callout': {
      const tones: Record<string, string> = { info: p.accent, good: p.green, warn: p.star, bad: p.danger }
      const c = tones[String(n.tone ?? 'info')] ?? p.accent
      return <View style={[styles.callout, { backgroundColor: p.hover, borderLeftColor: c }]}><Markdown text={String(val(n.text) ?? '')} p={p} textColor={p.ink} /></View>
    }
    case 'sources': {
      const items = val(n.items)
      if (!Array.isArray(items)) return <Placeholder p={p} />
      return (
        <View style={{ gap: 4 }}>
          {items.map((item: Record<string, unknown>, i: number) => {
            const href = String(item?.url ?? '')
            if (!/^https?:/i.test(href)) return null
            return <Text key={i} style={[type.caption, { color: p.accent }]} onPress={() => void Linking.openURL(href).catch(() => {})}>{String(item?.label ?? item?.title ?? href)}</Text>
          })}
        </View>
      )
    }
    case 'html':
      return (
        <View style={{ gap: 4 }}>
          {n.summary !== undefined ? <Markdown text={String(val(n.summary) ?? '')} p={p} textColor={p.ink2} /> : null}
          <Text style={[type.caption, { color: p.ink3 }]}>{t('Open it on the computer')}</Text>
        </View>
      )
    case 'slider': {
      const id = String(n.id)
      const min = Number(n.min ?? 0), max = Number(n.max ?? 100), step = Number(n.step ?? 1)
      const value = Number(inputs.get(id) ?? n.value ?? min)
      const snap = (v: number) => Math.min(max, Math.max(min, Math.round((min + (v / 100) * (max - min)) / step) * step))
      const set = (v: number) => { if (!readOnly) setInputs(prev => new Map(prev).set(id, snap(v))) }
      return (
        <View style={{ gap: 2 }}>
          <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
            <Text style={[type.caption, { color: p.ink2, flex: 1, minWidth: 0 }]}>{String(val(n.label) ?? '')}</Text>
            <Text style={[type.caption, { color: p.ink, flexShrink: 0 }]}>{value}{n.unit !== undefined ? ` ${String(val(n.unit) ?? '')}` : ''}</Text>
          </View>
          <SliderTrack p={p} percent={(value - min) / Math.max(1e-9, max - min) * 100} disabled={readOnly} onPercent={set} />
        </View>
      )
    }
    case 'number': {
      const id = String(n.id)
      const min = n.min !== undefined ? Number(n.min) : -Infinity, max = n.max !== undefined ? Number(n.max) : Infinity
      const step = Number(n.step ?? 1), value = Number(inputs.get(id) ?? n.value ?? 0)
      const bump = (d: number) => { if (!readOnly) setInputs(prev => new Map(prev).set(id, Math.min(max, Math.max(min, value + d * step)))) }
      return (
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <Text style={[type.caption, { color: p.ink2, flex: 1, minWidth: 0 }]}>{String(val(n.label) ?? '')}</Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 0 }}>
            <Pressable accessibilityRole="button" disabled={readOnly} onPress={() => bump(-1)} style={[styles.stepper, { borderColor: p.line }]}><Text style={{ color: p.ink, fontSize: 16 }}>−</Text></Pressable>
            <Text style={[type.settingsRow, { color: p.ink, minWidth: 36, textAlign: 'center' }]}>{value}{n.unit !== undefined ? ` ${String(val(n.unit) ?? '')}` : ''}</Text>
            <Pressable accessibilityRole="button" disabled={readOnly} onPress={() => bump(1)} style={[styles.stepper, { borderColor: p.line }]}><Text style={{ color: p.ink, fontSize: 16 }}>+</Text></Pressable>
          </View>
        </View>
      )
    }
    case 'choice':
      return <ChoiceNode n={n} val={val} p={p} readOnly={readOnly} inputs={inputs} setInputs={setInputs} />
    case 'input': {
      const id = String(n.id)
      const value = String(inputs.get(id) ?? n.value ?? '')
      const multiline = n.multiline === true
      return (
        <View style={{ gap: 4 }}>
          {n.label !== undefined ? <Text style={[type.caption, { color: p.ink2 }]}>{String(val(n.label) ?? '')}</Text> : null}
          <TextInput
          maxLength={typeof n.maxLength === 'number' ? n.maxLength : undefined}
            editable={!readOnly && n.readOnly !== true}
            placeholder={n.placeholder !== undefined ? String(val(n.placeholder) ?? '') : undefined}
            placeholderTextColor={p.ink3}
            multiline={multiline}
            value={value}
            onChangeText={text => { if (!readOnly && n.readOnly !== true) setInputs(prev => new Map(prev).set(id, text)) }}
            style={[styles.field, { color: p.ink, backgroundColor: p.hover, minHeight: multiline ? 72 : undefined }]}
          />
        </View>
      )
    }
    case 'flow':
    case 'math':
    case 'map': {
      const caption = n.caption !== undefined ? String(val(n.caption) ?? '') : (n.label !== undefined ? String(val(n.label) ?? '') : '')
      const summary = n.type === 'flow'
        ? t('{nodes} nodes · {edges} edges', { nodes: Array.isArray(n.nodes) ? n.nodes.length : 0, edges: Array.isArray(n.edges) ? n.edges.length : 0 })
        : n.type === 'math'
          ? t('{count} curves', { count: Array.isArray(n.curves) ? n.curves.length : 0 })
          : t('{count} locations', { count: Array.isArray(n.locations) ? n.locations.length : 0 })
      return (
        <View style={[styles.callout, { backgroundColor: p.hover, borderLeftColor: p.accent, gap: 2 }]}>
          {caption !== '' ? <Text style={[type.small, { color: p.ink, fontWeight: '500' }]}>{caption}</Text> : null}
          <Text style={[type.caption, { color: p.ink2 }]}>{`${n.type.toUpperCase()} (${summary})`}</Text>
          <Text style={[type.caption, { color: p.ink3 }]}>{t('Open it on the computer')}</Text>
        </View>
      )
    }
    case 'toggle': {
      const id = String(n.id), on = Boolean(inputs.get(id) ?? n.value)
      return (
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <Text style={[type.caption, { color: p.ink2, flex: 1, minWidth: 0 }]}>{String(val(n.label) ?? '')}</Text>
          <Switch value={on} disabled={readOnly} onValueChange={v => setInputs(prev => new Map(prev).set(id, v))} trackColor={{ false: p.line2, true: p.accent }} thumbColor={p.knob} />
        </View>
      )
    }
    case 'options':
      return <OptionsNode n={n} p={p} readOnly={readOnly} answer={answer} selected={settledViewValues(settledAnswer, n.id)?.selected} draftKey={draftKey} />
    case 'confirm': {
      const id = String(n.id)
      return (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 }}>
          <DeepViewButton label={String(val(n.cancelLabel) ?? t('Cancel'))} variant="secondary" disabled={readOnly} p={p}
            onPress={() => answer(id, 'confirm', { confirmed: false })} />
          <DeepViewButton label={String(val(n.confirmLabel) ?? t('Confirm'))} variant="primary" disabled={readOnly} p={p}
            onPress={() => answer(id, 'confirm', { confirmed: true })} />
        </View>
      )
    }
    case 'form':
      return <FormNode n={n} val={val} p={p} readOnly={readOnly} answer={answer} submittedFields={settledViewValues(settledAnswer, n.id)?.fields} draftKey={draftKey} />
    case 'submit':
      return <DeepViewButton label={String(val(n.label) ?? t('Submit'))} variant="primary" disabled={readOnly} p={p} fullWidth
        onPress={() => answer(String(n.id), 'submit', {})} />
    default: return null
  }
}

function ChoiceNode({ n, val, p, readOnly, inputs, setInputs }: {
  n: Record<string, unknown>; val: (v: unknown) => unknown; p: Palette; readOnly: boolean
  inputs: Map<string, unknown>; setInputs: (fn: (m: Map<string, unknown>) => Map<string, unknown>) => void
}) {
  const id = String(n.id), options = Array.isArray(n.options) ? n.options : []
  const multi = n.multi === true
  const allowCustom = n.allowCustom === true
  const declaredValues = useMemo(() => new Set(options.map(choiceValue)), [options])
  const current = inputs.get(id) ?? inputDefault(n)
  const [customDraft, setCustomDraft] = useState(() => initialChoiceCustomDraft(current, declaredValues, multi))
  const short = !multi && !allowCustom && options.every(o => String(choiceValue(o)).length <= 12)
  const pick = (v: unknown) => {
    if (readOnly) return
    if (multi) {
      const list = Array.isArray(current) ? current : []
      const next = list.includes(v) ? list.filter(item => item !== v) : [...list, v]
      setInputs(prev => new Map(prev).set(id, next))
    } else {
      if (customDraft !== '') setCustomDraft('')
      setInputs(prev => new Map(prev).set(id, v))
    }
  }
  const updateCustom = (raw: string) => {
    if (readOnly) return
    const { draft, nextValue } = applyChoiceCustomDraft(current, raw, declaredValues, inputDefault(n), multi)
    setCustomDraft(draft)
    setInputs(prev => new Map(prev).set(id, nextValue))
  }
  return (
    <View style={{ gap: 4 }}>
      {n.label !== undefined ? <Text style={[type.caption, { color: p.ink2 }]}>{String(val(n.label) ?? '')}</Text> : null}
      <View style={short && options.length <= 4 ? styles.segment : { gap: 4 }}>
        {options.map((o, i) => {
          const v = choiceValue(o)
          const label = typeof o === 'object' && o !== null && 'label' in o ? String((o as { label?: unknown }).label ?? v) : String(v)
          const on = multi ? (Array.isArray(current) && current.includes(v)) : String(v) === String(current)
          return (
            <Pressable key={i} accessibilityRole="button" disabled={readOnly} onPress={() => pick(v)}
              style={[short && options.length <= 4 ? { flex: 1 } : null, styles.segmentRow, { borderColor: on ? p.accent : p.line, backgroundColor: on ? p.hover : 'transparent' }]}>
              <Text style={[type.caption, { color: on ? p.accent : p.ink2, textAlign: 'center' }]}>{label}</Text>
            </Pressable>
          )
        })}
      </View>
      {allowCustom ? (
        <TextInput
          editable={!readOnly}
          placeholder={typeof n.customPlaceholder === 'string' ? n.customPlaceholder : t('Type your own…')}
          placeholderTextColor={p.ink3}
          value={customDraft}
          onChangeText={updateCustom}
          style={[styles.field, { color: p.ink, backgroundColor: p.hover }]}
        />
      ) : null}
    </View>
  )
}

function TabsNode({ n, val, p, surfaceBg, readOnly, inputs, setInputs, answer, settledAnswer, done, draftKey }: {
  n: Record<string, unknown>; val: (v: unknown) => unknown; p: Palette; surfaceBg: string; readOnly: boolean
  inputs: Map<string, unknown>; setInputs: (fn: (m: Map<string, unknown>) => Map<string, unknown>) => void
  answer: (id: string, action: string, values: unknown) => void; settledAnswer?: SettledViewAnswer; done: string | null; draftKey?: string
}) {
  const children = Array.isArray(n.children) ? n.children as Record<string, unknown>[] : []
  const [active, setActive] = useState(0)
  const index = Math.min(active, Math.max(0, children.length - 1))
  if (children.length === 0) return null
  return (
    <View style={{ gap: 8 }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
        {children.map((child, i) => {
          const on = i === index
          const label = typeof child?.label === 'string' && child.label !== '' ? child.label : String(i + 1)
          return (
            <Pressable key={i} accessibilityRole="tab" accessibilityState={{ selected: on }} onPress={() => setActive(i)}
              style={[styles.segmentRow, { borderColor: on ? p.accent : p.line, backgroundColor: on ? p.hover : 'transparent' }]}>
              <Text style={[type.caption, { color: on ? p.accent : p.ink2, fontWeight: on ? '600' : '400' }]}>{label}</Text>
            </Pressable>
          )
        })}
      </ScrollView>
      <Node node={children[index]} val={val} p={p} surfaceBg={surfaceBg} readOnly={readOnly} inputs={inputs} setInputs={setInputs} answer={answer} settledAnswer={settledAnswer} done={done} draftKey={draftKey} />
    </View>
  )
}

function OptionsNode({ n, p, readOnly, answer, selected, draftKey }: { n: Record<string, unknown>; p: Palette; readOnly: boolean; answer: (id: string, action: string, values: unknown) => void; selected?: string[]; draftKey?: string }) {
  const id = String(n.id), options = Array.isArray(n.options) ? n.options : [], multi = n.multi === true, allowCustom = n.allowCustom === true
  const labels = options.map(o => typeof o?.label === 'string' && o.label.trim() !== '' ? o.label : String(choiceValue(o)))
  const selectedCustom = selected?.find(label => !labels.includes(label))
  const [picked, setPicked] = usePersistentState<Set<string>>(draftKey === undefined ? undefined : `${draftKey}/picked`, () => new Set())
  const [customText, setCustomText] = usePersistentState<string>(draftKey === undefined ? undefined : `${draftKey}/custom`, () => '')
  const toggle = (v: string) => {
    const next = toggleOptionSelection(picked, customText, v, { multi, allowCustom })
    setPicked(next.picked)
    if (next.customText !== customText) setCustomText(next.customText)
  }
  const onChangeCustom = (text: string) => {
    const next = applyCustomOptionText(picked, text, { multi })
    setCustomText(next.customText)
    if (next.picked.size !== picked.size) setPicked(next.picked)
  }
  const effective = effectiveOptionSelection(picked, customText, { multi, allowCustom })
  return (
    <View style={{ gap: 6, marginTop: 4 }}>
      {options.map((o, i) => {
        const label = labels[i]
        const description = typeof (o as any)?.description === 'string' ? String((o as any).description) : ''
        const v = label
        const on = selected?.includes(v) ?? picked.has(v)
        return (
          <Pressable key={i} accessibilityRole="button" accessibilityState={{ selected: on }} disabled={readOnly} onPress={() => (multi || allowCustom) ? toggle(v) : answer(id, 'options', { selected: [v] })}
            style={[styles.optionRow, { borderColor: on ? p.accent : p.line, backgroundColor: on ? p.hover : 'transparent' }]}>
            <Text style={[type.settingsRow, { color: p.ink }]}>{label}</Text>
            {description ? <Text style={[type.settingsRow, { color: p.ink3, fontSize: 12 }]}>{description}</Text> : null}
          </Pressable>
        )
      })}
      {selectedCustom !== undefined ? (
        <Text accessibilityState={{ selected: true }} style={[styles.optionRow, type.settingsRow, { borderColor: p.accent, backgroundColor: p.hover, color: p.ink }]}>{selectedCustom}</Text>
      ) : allowCustom && selected === undefined ? (
        <TextInput
          editable={!readOnly}
          placeholder={typeof n.customPlaceholder === 'string' ? n.customPlaceholder : t('Type your own…')}
          placeholderTextColor={p.ink3}
          value={customText}
          onChangeText={onChangeCustom}
          style={[styles.field, { color: p.ink, backgroundColor: p.hover }]}
        />
      ) : null}
      {(multi || allowCustom) ? <DeepViewButton label={t('Submit')} variant="primary" disabled={readOnly || effective.length === 0} p={p} fullWidth onPress={() => answer(id, 'options', { selected: effective })} /> : null}
    </View>
  )
}

function FormNode({ n, val, p, readOnly, answer, submittedFields, draftKey }: { n: Record<string, unknown>; val: (v: unknown) => unknown; p: Palette; readOnly: boolean; answer: (id: string, action: string, values: unknown) => void; submittedFields?: Record<string, string>; draftKey?: string }) {
  const id = String(n.id), fields = Array.isArray(n.fields) ? n.fields : []
  const selecting = useContext(Selecting)
  const [values, setValues] = usePersistentState<Record<string, string>>(draftKey === undefined ? undefined : `${draftKey}/form`, () => ({}))
  return (
    <View style={{ gap: 8, marginTop: 4 }}>
      {fields.map((f: Record<string, unknown>, i: number) => (
        <View key={i} style={{ gap: 4 }}>
        {f?.label !== undefined ? <Text style={[type.caption, { color: p.ink2 }]}>{String(val(f.label) ?? '')}</Text> : null}
        {submittedFields !== undefined
          ? <Text selectable={selecting} style={[styles.field, { color: p.ink, backgroundColor: p.hover }]}>{settledFormFieldValue(submittedFields, String(f?.id ?? i))}</Text>
          : <TextInput editable={!readOnly} placeholder={f?.placeholder !== undefined ? String(val(f.placeholder) ?? '') : undefined} placeholderTextColor={p.ink3} multiline={f?.kind === 'multiline'}
          value={values[String(f?.id ?? i)] ?? ''} onChangeText={v => setValues(prev => ({ ...prev, [String(f?.id ?? i)]: v }))}
          style={[styles.field, { color: p.ink, backgroundColor: p.hover }]} />}
        </View>
      ))}
      <DeepViewButton label={String(val(n.submitLabel) ?? t('Submit'))} variant="primary" disabled={readOnly} p={p} fullWidth
        onPress={() => answer(id, 'form', { fields: values })} />
    </View>
  )
}

function Placeholder({ p }: { p: Palette }) {
  return <Text style={[type.caption, { color: p.ink3, fontStyle: 'italic' }]}>…</Text>
}

// A draggable bar, implemented directly on PanResponder — no new dependency.
function SliderTrack({ p, percent, disabled, onPercent }: { p: Palette; percent: number; disabled: boolean; onPercent: (v: number) => void }) {
  const width = useRef(1)
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled
  const onPercentRef = useRef(onPercent)
  onPercentRef.current = onPercent
  const responder = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => !disabledRef.current,
    onMoveShouldSetPanResponder: () => !disabledRef.current,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: e => { if (!disabledRef.current) onPercentRef.current(e.nativeEvent.locationX / width.current * 100) },
    onPanResponderMove: e => { if (!disabledRef.current) onPercentRef.current(e.nativeEvent.locationX / width.current * 100) },
  })).current
  return (
    <View style={{ paddingVertical: 8 }} {...responder.panHandlers} onLayout={e => { width.current = e.nativeEvent.layout.width }}>
      <View style={[styles.track, { backgroundColor: p.hover }]}>
        <View style={{ width: `${percent}%`, height: '100%', borderRadius: 3, backgroundColor: p.accent }} />
      </View>
      <View style={[styles.knob, { backgroundColor: p.accent, left: `${Math.min(100, Math.max(0, percent))}%` }]} />
    </View>
  )
}

// bar/hbar/line/area/donut, theme-colored, first series on the accent. A tap on a
// category shows its values and dims the rest; a legend tap hides the series;
// the "…" menu swaps to a table or copies the data as CSV.
function Chart({ kind, categories, series, unit, caption, p, surfaceBg }: { kind: string; categories: string[]; series: { name?: string; values?: unknown[]; data?: unknown[] }[]; unit: string; caption?: string; p: Palette; surfaceBg: string }) {
  const [pinned, setPinned] = useState(-1)
  const [hidden, setHidden] = useState<Set<number>>(new Set())
  const [menu, setMenu] = useState(false)
  const [asTable, setAsTable] = useState(false)
  const color = (i: number) => { const key = SERIES[i % SERIES.length]; return (p as unknown as Record<string, string>)[key] ?? (INKS as Record<string, string[]>)[key]?.[0] ?? p.accent }
  const valuesOf = (s: { values?: unknown[]; data?: unknown[] } | undefined) => (s?.values ?? s?.data ?? []).map(Number)
  // A donut's slices are the categories of its first series; the other kinds draw one mark set per series.
  const rows = kind === 'donut'
    ? categories.map((c, i) => ({ name: c, values: [valuesOf(series[0])[i] ?? 0], color: color(i) }))
    : series.map((s, si) => ({ name: String(s?.name ?? `${si + 1}`), values: valuesOf(s), color: color(si) }))
  const visible = rows.filter((_, si) => !hidden.has(si))
  const table = kind === 'donut'
    ? { columns: ['', String(series[0]?.name ?? '')], body: categories.map((c, i) => [c, rows[i]?.values[0]]) }
    : { columns: ['', ...rows.map(s => s.name)], body: categories.map((c, i) => [c, ...rows.map(s => s.values[i])]) }
  const max = Math.max(1, ...visible.flatMap(s => s.values))
  const W = 280, H = 160, pad = 6
  const pick = (i: number) => setPinned(prev => prev === i ? -1 : i)
  if (asTable) return (
    <View>
      <DataTable columns={table.columns} rows={table.body.map(([c, ...vs]) => [c, ...vs.map(v => v !== undefined ? `${v}${unit}` : '—')])} p={p} />
      <Text style={[type.caption, { color: p.accent }]} onPress={() => setAsTable(false)}>{t('View as chart')}</Text>
    </View>
  )
  const bw = Math.max(6, (W - pad * 2) / Math.max(1, categories.length) - 6)
  return (
    <View>
      <View style={{ position: 'relative', height: H }}>
        <Svg width="100%" height={H} viewBox={`0 0 ${W} ${H}`}>
        {kind === 'donut' ? <Donut rows={rows.map((r, i) => hidden.has(i) ? { ...r, values: [0] } : r)} pinned={pinned} holeBg={surfaceBg} /> :
         kind === 'line' || kind === 'area' ? visible.map((s, si) => {
          const xs = s.values.map((_, i) => pad + (i + 0.5) * (W - 2 * pad) / categories.length)
          const pts = s.values.map((v, i) => `${xs[i]},${H - pad - (v / max) * (H - 2 * pad)}`)
          if (kind === 'line') return <Polyline key={si} points={pts.join(' ')} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          const base = xs.length === 0 ? [] : [`${xs[xs.length - 1]},${H - pad}`, `${xs[0]},${H - pad}`]
          return <Polygon key={si} points={[...pts, ...base].join(' ')} fill={s.color} fillOpacity={0.25} stroke={s.color} strokeWidth={2} strokeLinejoin="round" />
        }) :
         visible.map((s, si) => s.values.map((v, i) => {
          const h = (v / max) * (H - 2 * pad)
          const x = pad + i * ((W - 2 * pad) / categories.length) + si * (bw / Math.max(1, visible.length))
          const y = kind === 'hbar' ? pad + i * ((H - 2 * pad) / categories.length) + si * (bw / Math.max(1, visible.length)) : H - pad - h
          return kind === 'hbar'
            ? <Rect key={`${si}-${i}`} x={pad} y={y} width={(v / max) * (W - 2 * pad)} height={bw / visible.length - 2} rx={2} fill={s.color} opacity={pinned === -1 || pinned === i ? 1 : 0.25} onPress={() => pick(i)} />
            : <Rect key={`${si}-${i}`} x={x} y={y} width={bw / visible.length - 2} height={h} rx={2} fill={s.color} opacity={pinned === -1 || pinned === i ? 1 : 0.25} onPress={() => pick(i)} />
        }))}
        </Svg>
        <View style={styles.chartTouch} pointerEvents="box-none">
          {categories.map((_, i) => <Pressable key={i} style={{ flex: 1 }} onPress={() => pick(i)} />)}
        </View>
      </View>
      {kind !== 'donut' && kind !== 'hbar' ? (
        <View style={{ flexDirection: 'row', paddingHorizontal: `${pad / W * 100}%` }}>
          {categories.map((c, i) => <Text key={i} numberOfLines={1} style={[type.caption, { flex: 1, textAlign: 'center', color: pinned === i ? p.ink : p.ink3 }]}>{c}</Text>)}
        </View>
      ) : null}
      {pinned >= 0 ? <Text style={[type.caption, { color: p.ink }]}>{kind === 'donut' ? `${categories[pinned]} ${rows[pinned]?.values[0] ?? '—'}${unit}` : `${categories[pinned]}: ${visible.map(s => `${s.name} ${s.values[pinned] ?? '—'}${unit}`).join(' · ')}`}</Text> : null}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 4, alignItems: 'center' }}>
        {rows.map((s, si) => (
          <Pressable key={si} onPress={() => setHidden(prev => { const h = new Set(prev); h.has(si) ? h.delete(si) : h.add(si); return h })} style={{ flexDirection: 'row', alignItems: 'center', gap: 4, opacity: hidden.has(si) ? 0.35 : 1 }}>
            <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: s.color }} />
            <Text style={[type.caption, { color: p.ink2 }]}>{s.name}</Text>
          </Pressable>
        ))}
        <Pressable accessibilityRole="button" accessibilityLabel={t('More')} accessibilityState={{ expanded: menu }} hitSlop={12} onPress={() => setMenu(on => !on)} style={{ marginLeft: 'auto', padding: 2 }}><DotsIcon size={18} color={p.ink3} /></Pressable>
      </View>
      {caption ? <Text style={[type.caption, { color: p.ink3, marginTop: 2 }]}>{caption}</Text> : null}
      {/* Inline, not a modal: a chart can sit in a chat row, where a modal takes no touches. */}
      {menu ? (
        <View style={{ flexDirection: 'row', gap: 16, marginTop: 6 }}>
          <Text accessibilityRole="button" style={[type.small, { color: p.accent }]} onPress={() => { setAsTable(true); setMenu(false) }}>{t('View as table')}</Text>
          <Text accessibilityRole="button" style={[type.small, { color: p.accent }]} onPress={() => { void Clipboard.setStringAsync([table.columns.join(','), ...table.body.map(r => r.map(v => v ?? '').join(','))].join('\n')); setMenu(false) }}>{t('Copy as CSV')}</Text>
        </View>
      ) : null}
    </View>
  )
}

function Donut({ rows, pinned, holeBg }: { rows: { name: string; values: number[]; color: string }[]; pinned: number; holeBg: string }) {
  const total = Math.max(1e-9, rows.reduce((sum, s) => sum + (s.values[0] ?? 0), 0))
  let at = -90
  return (
    <>
      {rows.map((s, i) => {
        const frac = (s.values[0] ?? 0) / total
        const large = frac > 0.5 ? 1 : 0
        const x1 = 140 + 60 * Math.cos(at * Math.PI / 180), y1 = 80 + 60 * Math.sin(at * Math.PI / 180)
        at += frac * 360
        const x2 = 140 + 60 * Math.cos(at * Math.PI / 180), y2 = 80 + 60 * Math.sin(at * Math.PI / 180)
        return <Path key={i} d={`M140 80 L${x1} ${y1} A60 60 0 ${large} 1 ${x2} ${y2} Z`} fill={s.color} opacity={pinned === -1 || pinned === i ? 1 : 0.25} />
      })}
      <Circle cx={140} cy={80} r={32} fill={holeBg} />
    </>
  )
}

// Columns align across rows and scroll smoothly sideways when wider than the card.
function DataTable({ columns, rows, p }: { columns: string[]; rows: unknown[][]; p: Palette }) {
  const [width, setWidth] = useState(0)
  const strRows = useMemo(() => rows.map(row => columns.map((_, ci) => String(row[ci] ?? ''))), [columns, rows])
  const colWidths = useMemo(() => computeTableWidths(columns, strRows, { containerWidth: width }), [columns, strRows, width])
  const selectableCell = useContext(Selecting) && Platform.OS !== 'android'
  return (
    <View onLayout={event => setWidth(Math.max(0, event.nativeEvent.layout.width - 2))} style={{ borderWidth: 1, borderColor: p.line, borderRadius: radius.item, overflow: 'hidden' }}>
      {width === 0 ? null : (
        <GHScrollView horizontal disallowInterruption nestedScrollEnabled directionalLockEnabled showsHorizontalScrollIndicator style={{ flexGrow: 0 }}>
          <View>
            <View style={{ flexDirection: 'row', backgroundColor: p.hover }}>
              {columns.map((c, i) => (
                <Text selectable={selectableCell} key={i} style={[type.caption, { width: colWidths[i] ?? 88, paddingHorizontal: 8, paddingVertical: 7, color: p.ink2, fontWeight: '500', borderLeftWidth: i > 0 ? StyleSheet.hairlineWidth : 0, borderLeftColor: p.line }]}>{c}</Text>
              ))}
            </View>
            {strRows.map((row, ri) => (
              <View key={ri} style={{ flexDirection: 'row', borderTopWidth: 1, borderTopColor: p.line }}>
                {row.map((cell, ci) => (
                  <Text selectable={selectableCell} key={ci} style={[type.small, { width: colWidths[ci] ?? 88, paddingHorizontal: 8, paddingVertical: 7, color: p.ink, borderLeftWidth: ci > 0 ? StyleSheet.hairlineWidth : 0, borderLeftColor: p.line }]}>{cell}</Text>
                ))}
              </View>
            ))}
          </View>
        </GHScrollView>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  track: { height: 6, borderRadius: 3 },
  knob: { position: 'absolute', top: 4, width: 14, height: 14, borderRadius: 7, marginLeft: -7 },
  callout: { borderLeftWidth: 3, borderRadius: radius.item, padding: 8 },
  segment: { flexDirection: 'row', gap: 4 },
  segmentRow: { borderWidth: 1, borderRadius: radius.input, paddingVertical: 7, paddingHorizontal: 10, minHeight: 44, justifyContent: 'center' },
  optionRow: { borderWidth: 1, borderRadius: radius.option, paddingVertical: 10, paddingHorizontal: 12, minHeight: 44, justifyContent: 'center' },
  field: { borderRadius: radius.input, paddingHorizontal: 10, paddingVertical: 8, fontSize: 15 },
  stepper: { width: 44, height: 44, borderRadius: radius.input, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  chartTouch: { position: 'absolute', top: 0, left: 0, right: 0, height: '100%', flexDirection: 'row' },
  dismiss: { alignSelf: 'center', paddingVertical: 4 },
})

registerDeepViewFenceRenderer(({ title, root, p, sessionId }) => (
  <ViewCard sessionId={sessionId ?? ''} title={title} root={root} p={p} readOnly displayOnly unframed />
))
