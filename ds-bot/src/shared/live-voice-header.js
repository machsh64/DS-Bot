// Strips the single-line per-turn Live voice prompt header prepended by the host
// (`formatLiveContextHeader` in host/live-realtime.js) before displaying user
// turns across desktop, web plugin, earlier history, previews, and mobile.
export const LIVE_VOICE_HEADER_RE = /^\[Live voice · [^\r\n]*\]\r?\n/

export function stripLiveVoiceHeader(text) {
  return String(text ?? '').replace(LIVE_VOICE_HEADER_RE, '')
}
