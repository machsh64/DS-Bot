import { createContext } from 'react'

export const MarkdownImageSession = createContext(null)

export function normalizeMarkdownImageContext(value) {
  if (typeof value === 'string') {
    const sessionId = value.trim()
    return sessionId ? { sessionId, botId: undefined, baseDir: undefined } : null
  }
  if (!value || typeof value !== 'object') return null
  const sessionId = typeof value.sessionId === 'string' ? value.sessionId.trim() : ''
  if (!sessionId) return null
  const botId = typeof value.botId === 'string' && value.botId.trim() !== '' ? value.botId.trim() : undefined
  const baseDir = typeof value.baseDir === 'string' && value.baseDir.trim() !== '' ? value.baseDir.trim() : undefined
  return { sessionId, botId, baseDir }
}

export function isLocalMarkdownImage(src) {
  let path = src?.trim().split(/[?#]/, 1)[0]
  if (!path || /^[/\\]{2}/.test(path)) return false
  try { path = decodeURIComponent(path) } catch { /* keep raw if malformed % */ }
  return /^(?:file:\/\/|[a-z]:[/\\])/i.test(path) || !/^[a-z][a-z\d+.-]*:/i.test(path)
}
