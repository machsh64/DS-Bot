import { failureReasonText, t } from '../../ui/i18n.ts'
import { viewAnswerText } from '../../../../ds-bot/src/deep-view/core-lite.js'
import { stripLiveVoiceHeader } from '../../../../ds-bot/src/shared/live-voice-header.js'
import type { ChatItem } from './items.tsx'

export interface SettledQuestionData {
  id?: string
  question: string
  detail?: string
  options?: (string | { label: string })[]
}

export interface RelayReplyData {
  kind?: string
  event?: string
  botId?: string
  name?: string
  color?: string
  text?: string
  code?: string
  status?: number
  idle?: boolean
  count?: number
  names?: string[]
}

export const stripLongNote = (text: string) => text.replace(/^\[A long message: \d+ characters\.[^\]\n]*\]\r?\n/, '')

export function cleanItemText(kind: ChatItem['kind'], raw: string | undefined, hasWholeFile: boolean): string {
  const base = raw ?? ''
  if (kind !== 'user') return hasWholeFile ? stripLongNote(base) : base
  const afterLive = stripLiveVoiceHeader(hasWholeFile ? stripLongNote(base) : base)
  return hasWholeFile ? stripLongNote(afterLive) : afterLive
}

// Host previews come from historyEntry/replyText, which frame card replies as
// "[Browser handoff] …" or "[Answer to question card] …" for compaction context.
export function cleanPreview(raw?: string): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const text = stripLongNote(stripLiveVoiceHeader(stripLongNote(raw))).trim()
  const handoff = /^\[Browser handoff\]\s*([^\s—]+)(?:\s*—\s*(.+?))?\s+Answer:\s*\S+$/s.exec(text)
  if (handoff !== null) {
    const title = handoffTitleOf(handoff[1])
    return handoff[2] ? `${title} · ${handoff[2].trim()}` : title
  }
  const qAnswer = /^\[Answer to question card\]\s*(.+?)\s+Answer:\s*(.+)$/s.exec(text)
  if (qAnswer !== null) return qAnswer[2].trim() === '(skipped)' ? qAnswer[1].trim() : qAnswer[2].trim()
  const qCard = /^\[Question card\]\s*(.+?)(?:\s+Options:\s*.+)?$/s.exec(text)
  if (qCard !== null) return qCard[1].trim()
  return text
}

export function settledQuestionPicks(
  question: SettledQuestionData | undefined,
  answer: { selected?: string[]; custom?: string } | undefined,
): { label: string; letter: string }[] {
  const options = (question?.options ?? []).map(opt => (typeof opt === 'string' ? opt : opt.label))
  const selected = Array.isArray(answer?.selected) ? answer.selected : []
  const custom = typeof answer?.custom === 'string' ? answer.custom.trim() : ''
  return [
    ...selected.map((label, j) => {
      const idx = options.indexOf(label)
      return { label, letter: String.fromCharCode(65 + (idx >= 0 ? idx : j)) }
    }),
    ...(custom !== '' ? [{ label: custom, letter: String.fromCharCode(65 + options.length) }] : []),
  ]
}

export type SettledViewAnswer = NonNullable<ChatItem['answers']>[number]

export function settledViewValues(answer: SettledViewAnswer | undefined, nodeId: unknown) {
  return typeof nodeId === 'string' && answer?.action === nodeId ? answer.values : undefined
}

export function settledFormFieldValue(fields: Record<string, string>, id: string): string {
  return Object.hasOwn(fields, id) ? fields[id] : ''
}

export function settledViewReplies(item: Pick<ChatItem, 'views' | 'answers'>) {
  return (item.views ?? []).map((entry, index) => {
    const answer = item.answers?.find(candidate => candidate.id === entry.id) ?? item.answers?.[index]
    return {
      ...entry,
      detail: answer !== undefined && entry.view !== undefined ? viewAnswerText(entry.view, answer as never) : '',
      answer,
    }
  })
}

interface ViewNode { children?: ViewNode[]; fields?: { id?: string; label?: unknown }[] }
// A model wrote the view, so a node may be anything.
const nodesOf = (node: ViewNode | null | undefined): ViewNode[] =>
  node === null || typeof node !== 'object' ? [] : [node, ...(Array.isArray(node.children) ? node.children : []).flatMap(nodesOf)]

// What the user answered, whole, for the message menu to copy: a card shows a shortened line of it.
export function settledAnswerText(item: Pick<ChatItem, 'views' | 'answers'>): string {
  const picks = (answer: SettledViewAnswer | undefined) => [...(answer?.selected ?? []), ...(answer?.custom ? [answer.custom] : [])].join(', ')
  const replies = settledViewReplies(item)
  if (replies.length === 0) return (item.answers ?? []).map(picks).join('\n')
  return replies.map(({ view, answer, detail }) => {
    const nodes = nodesOf(view as ViewNode | undefined)
    const { fields, selected, inputs } = answer?.values ?? {}
    const around = inputs === undefined || view === undefined ? '' : viewAnswerText(view, { ...answer, values: { inputs } } as never)
    const whole = (lines: string[]) => [...lines, around].filter(line => line !== '').join('\n')
    if (fields !== undefined) {
      const labels = new Map(nodes.flatMap(node => Array.isArray(node.fields) ? node.fields : []).map(field => [field.id, field.label]))
      return whole(Object.entries(fields).map(([id, value]) => {
        const label = labels.get(id)
        return `${typeof label === 'string' && label !== '' ? label : id}: ${value}`
      }))
    }
    // Already the words picked or typed; another control may use the same word as an option's value.
    if (selected !== undefined && selected.length > 0) return whole(selected)
    return detail !== '' ? detail : picks(answer)
  }).filter(text => text !== '').join('\n\n')
}

export function handoffTitleOf(reason?: string): string {
  switch (reason) {
    case 'sign-in': return t('Sign-in needed')
    case 'verification': return t('Verification needed')
    case 'confirmation': return t('Confirmation needed')
    default: return t('Your turn in the browser')
  }
}

export function roundEventText(name: string, event: string | undefined, text?: string, code?: string, status?: number): string | undefined {
  if (event === undefined) return undefined
  const map: Record<string, () => string> = {
    failed: () => {
      const reason = failureReasonText(text, code, status)
      return reason ? t('{name} could not answer: {reason}', { name, reason }) : t('{name} could not answer', { name })
    },
    lookup: () => (text ? t('{name} looked up its own chat for “{text}”', { name, text }) : t('{name} looked up its own chat', { name })),
    missed: () => t("{name} didn't answer in time", { name }),
    'admin-passed': () => t('{name} did not answer or delegate to anyone. The user can address a member with @Name.', { name }),
    resumed: () => t('{name} was cut off by a restart and picked its work back up', { name }),
    cut: () => t('{name} was cut off by a restart again and stopped', { name }),
    approval: () => t('{name} paused for your approval', { name }),
    working: () => t('{name} started on it', { name }),
    folder: () => text ?? '',
    stopped: () => t("You stopped {name}'s work", { name }),
    done: () => t('{name} finished its work', { name }),
    schedule: () => text ?? '',
  }
  return map[event]?.()
}

export function relayReplyText(reply?: RelayReplyData): string | undefined {
  if (reply === undefined) return undefined
  const kind = reply.kind ?? reply.event
  const name = reply.name ?? t('a Bot')
  if (kind === 'paused') {
    const joiner = t(' and ')
    return reply.idle
      ? t('{names} went back and forth {count} times without progress and paused. Write here to go on', { count: reply.count ?? 0, names: [name, ...(reply.names ?? [])].join(joiner) })
      : t('Paused after {count} Bot relays. Waiting: {names}', { count: reply.count ?? 0, names: (reply.names ?? []).join(joiner) })
  }
  return roundEventText(name, kind, reply.text, reply.code, reply.status)
}
