// Reliable clipboard helper shared by connector and subscription device-code sign-in flows.
// Prefers the Electron desktop native bridge (`dsBotApp.copyText`) so async post-network
// copies still succeed when document focus or user activation has expired, then falls back
// to navigator.clipboard and execCommand('copy').
import { lruSet } from './memo.js'

function fallbackCopyText(text) {
  if (typeof document === 'undefined' || !document.body || typeof document.execCommand !== 'function') return false
  // The copy event carries the text: a dialog that keeps the focus to itself takes it
  // back from the field at once, and the selection alone would then copy nothing.
  let carried = false
  const onCopy = (event) => {
    if (!event.clipboardData) return
    event.clipboardData.setData('text/plain', String(text ?? ''))
    event.preventDefault()
    event.stopImmediatePropagation()
    carried = true
  }
  const area = document.createElement('textarea')
  area.value = String(text ?? '')
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.top = '-9999px'
  area.style.opacity = '0'
  document.body.appendChild(area)
  const previous = document.activeElement
  area.focus()
  area.select()
  let ok = false
  document.addEventListener('copy', onCopy, true)
  try {
    const selected = document.activeElement === area
    ok = document.execCommand('copy') === true && (carried || selected)
  } catch { ok = false }
  document.removeEventListener('copy', onCopy, true)
  area.remove()
  if (previous && typeof previous.focus === 'function') previous.focus()
  return ok
}

export async function writeClipboardText(text) {
  const value = String(text ?? '')
  if (value === '') return false
  const nativeCopy = typeof window !== 'undefined' ? window.dsBotApp?.copyText : undefined
  if (typeof nativeCopy === 'function') {
    try {
      const result = await nativeCopy(value)
      if (result?.ok === true) return true
    } catch { /* fall through to browser clipboard */ }
  }
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(value)
      return true
    } catch { /* fall through to execCommand */ }
  }
  return fallbackCopyText(value)
}

// Tracks confirmed clipboard writes by code so sign-in panels show "Copied to clipboard"
// only for writes that actually succeeded, whether started before or after mount.
const MAX_CODE_COPIES = 50
export const codeCopies = new Map()
const autoCopyInFlight = new Map()
const copyWatchers = new Set()
let lastCopied = null
// How often this text was copied, or 0 once another one took its place.
export const copiedNow = text => text && lastCopied === text ? codeCopies.get(text) ?? 0 : 0

const noteCopied = (code) => {
  lastCopied = code
  lruSet(codeCopies, code, (codeCopies.get(code) ?? 0) + 1, MAX_CODE_COPIES)
  for (const watcher of copyWatchers) watcher()
}

export const copyCode = (code) => {
  if (!code) return Promise.resolve(false)
  return writeClipboardText(code).then((ok) => {
    if (ok) noteCopied(code)
    return ok
  })
}

// Copies inside the current click, before anything else can take the focus or use the
// click up. False where only an asynchronous write can do it (the Desktop bridge).
export const copyCodeNow = (code) => {
  if (!code || (typeof window !== 'undefined' && typeof window.dsBotApp?.copyText === 'function')) return false
  if (!fallbackCopyText(code)) return false
  noteCopied(code)
  return true
}

export const autoCopyCode = (code) => {
  if (!code) return Promise.resolve(false)
  if (copiedNow(code) > 0) return Promise.resolve(true)
  const existing = autoCopyInFlight.get(code)
  if (existing) return existing
  const pending = copyCode(code).finally(() => {
    if (autoCopyInFlight.get(code) === pending) autoCopyInFlight.delete(code)
  })
  autoCopyInFlight.set(code, pending)
  return pending
}

export const watchCopies = (watcher) => {
  copyWatchers.add(watcher)
  return () => copyWatchers.delete(watcher)
}
