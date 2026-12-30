// `only`: the words that let what a watch sees through. In a busy place, a repository's issues or a
// mailbox, everything would wake the Bot, one whole turn each time, and most of it is not its
// business. What has none of the words wakes nobody. It is set aside on the watch (`aside`), and
// its title comes along with the next thing that wakes the Bot: this watch, or its own look
// (initiative.js). So a word too few makes something late and never loses it.
import { inferSourceScope, sanitizeFrameField } from './envelope.js'

// The parameter of the `watch` tool.
export const ONLY_PARAM = { type: 'array', items: { type: 'string' }, description: 'Wake only for what has one of these words in its title, text, author or labels. For a place where much comes in that is not your business, such as the issues of a busy repository or a mailbox: give every word people use for yours, in each language they write there. The rest wakes nobody and is not lost: you get its titles with the next thing that wakes you.' }

// How many titles one message brings along. Of older ones only the number is told.
export const ASIDE_KEPT = 100
const TITLE_MAX = 160
const STARTS_LATIN = /^[a-z0-9]/
const LATIN = /[a-z0-9]/

// Several words in one entry are several words.
export const wordsOf = raw => [...new Set([raw].flat()
  .filter(entry => typeof entry === 'string')
  .flatMap(entry => entry.toLowerCase().split(/[,，、;；\n]/))
  .map(word => word.trim()).filter(Boolean))]

// A Latin word counts from its start on, so "ios" is not found in "scenarios". Other scripts do not
// put spaces between words, so there it counts anywhere.
function hasWord(text, word) {
  const latin = STARTS_LATIN.test(word)
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    if (!latin || at === 0 || !LATIN.test(text[at - 1])) return true
  }
  return false
}

export function getsThrough(only, event) {
  if (!Array.isArray(only) || only.length === 0) return true
  const text = [event.title, event.summary, event.body, event.source?.actor, ...(Array.isArray(event.meta?.labels) ? event.meta.labels : [])]
    .filter(part => typeof part === 'string').join('\n').toLowerCase()
  return only.some(word => hasWord(text, word))
}

// `items`: { n, id, key, title, from, by }, oldest first. `n` only ever grows, over all watches, so
// a message told of what was pushed out since when that has no higher one than the highest it saw.
// `from`: what decides who may have it (`canWatchReceiveEvent`), which can change until it is told.
// `by`: the event about the same thing that is on its way to the Bot.
// `older`: [n, how many], for those pushed out.
const OLDER_KEPT = 100
let last = 0
const newest = aside => Math.max(aside?.items.at(-1)?.n ?? 0, aside?.older.at(-1)?.[0] ?? 0)
const orNothing = aside => (aside.items.length === 0 && aside.older.length === 0 ? undefined : aside)

export function cleanAside(raw) {
  const items = (Array.isArray(raw?.items) ? raw.items : [])
    .filter(item => Number.isSafeInteger(item?.n) && [item.id, item.key, item.title].every(part => typeof part === 'string') && typeof item.from?.source?.kind === 'string')
    .map(({ n, id, key, title, from, by }) => ({ n, id, key, title, from, ...(typeof by === 'string' ? { by } : {}) }))
  const older = (Array.isArray(raw?.older) ? raw.older : []).filter(entry => Array.isArray(entry) && entry.length === 2 && entry.every(Number.isSafeInteger))
  // `n` goes on from what was saved.
  last = Math.max(last, newest({ items, older }))
  return orNothing({ items, older })
}

// What an event is about. One that only names where it comes from, as a folder does and a sender
// that gives no thread, is about something else each time.
const keyOf = ({ entityKey, source, id, title }) => String(entityKey && ![source?.id, `${source?.kind}:${source?.id}`].includes(entityKey) ? entityKey : id || title)

const fromOf = ({ watchId, source, trust, target, privateBotId, ...event }) => {
  const sourceScope = inferSourceScope(undefined, { source, trust, privateBotId, ...event })
  return Object.fromEntries(Object.entries({ watchId, source: { kind: String(source?.kind ?? '') }, trust, target, privateBotId, sourceScope }).filter(([, value]) => value !== undefined && value !== null))
}

// The latest word on each thing.
export function putAside(aside, event, kept = ASIDE_KEPT) {
  last += 1
  const key = keyOf(event)
  const items = [...(aside?.items ?? []).filter(item => item.key !== key), { n: last, id: String(event.id), key, title: sanitizeFrameField(event.summary || event.title || event.eventType, TITLE_MAX), from: fromOf(event) }]
  const older = [...aside?.older ?? [], ...items.splice(0, Math.max(0, items.length - kept)).map(({ n }) => [n, 1])]
  // The oldest of them become one. If a message told of only some of those, they count once more.
  while (older.length > OLDER_KEPT) older.splice(0, 2, [older[1][0], older[0][1] + older[1][1]])
  return { items, older }
}

// An event is on its way to whom the watch wakes. What is said here about the same thing later on
// is not marked.
export function comesWith(aside, event) {
  const key = keyOf(event)
  return aside?.items.some(item => item.key === key) ? { ...aside, items: aside.items.map(item => (item.key === key ? { ...item, by: String(event.id) } : item)) } : aside
}

// What is left once that event has come.
export function withoutEvent(aside, { id }) {
  const has = item => item.id === String(id) || item.by === String(id)
  return aside?.items.some(has) ? orNothing({ ...aside, items: aside.items.filter(item => !has(item)) }) : aside
}

// What can be told now. The rest waits.
export function toTell(aside, may) {
  const items = aside?.items.filter(({ from }) => may(from))
  return items === undefined || items.length === aside.items.length ? aside : items.length === 0 ? undefined : { ...aside, items }
}

// What is left once `shown` was told.
export function sinceTold(aside, shown) {
  const upTo = newest(shown)
  const told = new Set(shown.items.map(({ n }) => n))
  return aside && orNothing({ items: aside.items.filter(({ n }) => !told.has(n)), older: aside.older.filter(([n]) => n > upTo) })
}

const olderCount = aside => aside.older.reduce((sum, [, count]) => sum + count, 0)
export const asideCount = aside => (aside === undefined ? 0 : aside.items.length + olderCount(aside))

export const asideLines = aside => [
  ...aside.items.map(({ title }) => `- ${title}`),
  ...(aside.older.length > 0 ? [`- and ${olderCount(aside)} older`] : []),
]
