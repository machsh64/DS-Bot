// Text-to-speech playback for Live voice and single-message read-aloud.
// Supports strict serial playback (default for createSpeechPlayer), 1-chunk
// prefetch (eliminating inter-sentence pauses), incremental streaming sentence
// queues, and mutual exclusion across message read-aloud and Live voice.
import { createSource } from './sources.js'
import { stripHeader } from './text.js'
import { stripLiveVoiceHeader } from '../shared/live-voice-header.js'
import { clampTtsRate, resolveEffectiveTts } from '../shared/voice-prefs.js'

// Han script, supplementary planes included — the same rule the host bills by.
const CJK = /\p{Script=Han}/u
const JP_KANA = /[\u3040-\u30ff]/
const KO_HANGUL = /[\uac00-\ud7af]/
const EDGE = /^\s+|\s+$/g
const ALWAYS_END = /^[!?。！？…；;]/
const CLOSER = /^['"”’」』）)\]]/
const ABBREV = /(?:^|[\s(["'“‘])(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e)$/i
const LIST_NUM = /(?:^|\s)\d{1,3}$/
const HAS_SPEAKABLE = /[\p{L}\p{N}]/u
// A cut inside a long run steps back to the last pause in its tail when one is
// near the end, so chunks break at clause bounds instead of mid-word.
const SOFT = /[\s,，、：:—–-][^,，、：:—–-\s]*$/

// Clean Markdown/code/tables/URLs into natural spoken text. Unclosed fenced
// blocks (mid-stream) are stripped from their opening fence onward so code is
// never read aloud while a reply streams.
export function plainSpeakableText(text) {
  if (typeof text !== 'string' || text === '') return ''
  let s = stripLiveVoiceHeader(stripHeader(text))
  // Complete fenced code blocks
  s = s.replace(/```[\s\S]*?```/g, ' ')
  // Unclosed trailing fence (mid-stream; line-start only so inline code containing ``` is preserved)
  s = s.replace(/(?:^|\r?\n)[ \t]*```[\s\S]*$/, '')
  // Protect inline code spans before stripping Markdown tables/images/links so prose
  // explaining syntax like ``Use `![alt]` to add an image.`` is never truncated.
  const codeSpans = []
  s = s.replace(/(`+)([^`\r\n]+?)\1/g, (_, _ticks, inner) => {
    const idx = codeSpans.push(inner) - 1
    return `\uE000${idx}\uE001`
  })
  // Markdown tables (complete rows + unclosed trailing table row mid-stream)
  s = s.replace(/^\s*\|.*\|\s*$/gm, ' ')
  s = s.replace(/(?:^|\r?\n)[ \t]*\|[^\r\n]*$/, '')
  // Markdown links & images: keep readable label for links, drop image syntax
  // (including unclosed trailing image syntax mid-stream: `![alt`, `![alt]`, `![alt](url`)
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  s = s.replace(/!\[[^\]\r\n]*(?:\](?:\([^)\r\n]*)?)?$/, '')
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  // Hold back unclosed trailing markdown link target mid-stream (`[label](url...`)
  // so relative URLs containing dots/spaces never emit prematurely and replay on close.
  s = s.replace(/\[[^\]\r\n]*\]\([^)\r\n]*$/, '')
  // Bare URLs
  s = s.replace(/https?:\/\/\S+/g, ' ')
  // Restore protected inline code spans & strip remaining backtick / formatting tokens
  if (codeSpans.length > 0) {
    s = s.replace(/\uE000(\d+)\uE001/g, (_, idx) => codeSpans[Number(idx)] ?? '')
  }
  s = s.replace(/`([^`]+)`/g, '$1')
  s = s.replace(/[*_~]+/g, '')
  s = s.replace(/[#>|]+/g, ' ')
  return s.replace(/[ \t]+/g, ' ').replace(/[ \t]*\n(?:[ \t]*\n)+/g, '\n\n').trim()
}

// Per-chunk language tag for browser speechSynthesis so mixed-language replies
// pick the right voice per sentence instead of locking to one global language.
export function detectSpeechLang(text) {
  if (typeof text !== 'string' || text === '') return 'en-US'
  if (JP_KANA.test(text)) return 'ja-JP'
  if (KO_HANGUL.test(text)) return 'ko-KR'
  if (CJK.test(text)) return 'zh-CN'
  return 'en-US'
}

// Split a paragraph at sentence boundaries without tearing apart decimals
// (`3.14`), version numbers (`v0.3.9`), hostnames (`api.deepseek.com`),
// numbered list markers (`1. First`) or common abbreviations (`Dr.`).
function splitSentences(paragraph) {
  const out = []
  let start = 0
  let at = 0
  const len = paragraph.length
  while (at < len) {
    const ch = paragraph[at]
    if (ALWAYS_END.test(ch)) {
      at += 1
      while (at < len && (ALWAYS_END.test(paragraph[at]) || paragraph[at] === '.' || CLOSER.test(paragraph[at]))) at += 1
      out.push(paragraph.slice(start, at))
      start = at
      continue
    }
    if (ch === '.') {
      let end = at + 1
      while (end < len && paragraph[end] === '.') end += 1
      const singleDot = end === at + 1
      let after = end
      while (after < len && CLOSER.test(paragraph[after])) after += 1
      const atBoundary = after === len || /\s/.test(paragraph[after])
      const before = paragraph.slice(start, at)
      const isAbbrev = singleDot && (ABBREV.test(before) || (after < len && LIST_NUM.test(before)))
      if (atBoundary && !isAbbrev) {
        out.push(paragraph.slice(start, after))
        start = after
        at = after
        continue
      }
      at = end
      continue
    }
    at += 1
  }
  if (start < len) out.push(paragraph.slice(start))
  return out
}

// The billing unit of the TTS endpoint: Han characters count double.
export const billedLength = (text) => {
  let count = 0
  for (const char of text) count += CJK.test(char) ? 2 : 1
  return count
}

const billedSlice = (text, limit) => {
  let count = 0
  let end = 0
  for (const char of text) {
    count += CJK.test(char) ? 2 : 1
    if (count > limit) break
    end += char.length
  }
  if (end === 0) return [...text][0]
  const soft = SOFT.exec(text.slice(0, end))
  // Only a break late in the window wins; an early comma would leave the chunk
  // too short to be worth the extra request.
  return soft !== null && soft.index >= Math.floor(end / 2) ? text.slice(0, soft.index + 1) : text.slice(0, end)
}

// Paragraphs first (blank lines), then sentence ends; a run over the limit is
// cut at it. Whitespace between chunks is dropped — silence needs no audio.
export const splitSpeech = (text, limit = 800) => {
  const chunks = []
  const push = (piece) => {
    let rest = piece.replace(EDGE, '')
    while (rest !== '') {
      const part = billedLength(rest) <= limit ? rest : billedSlice(rest, limit)
      chunks.push(part.replace(EDGE, ''))
      rest = rest.slice(part.length).replace(EDGE, '')
    }
  }
  for (const paragraph of text.split(/\n\s*\n/)) {
    for (const sentence of splitSentences(paragraph)) push(sentence)
  }
  return chunks
}

// True when `piece` ends with a single `.` that `splitSentences` will NOT split
// once more text follows (common abbreviations like `Dr.` / `e.g.`, or numbered
// list prefixes like `1.` / `100.` / `Step 1.`). Holding these back in streaming
// mode prevents premature emission from causing `emittedChunks` to drop the rest
// of the sentence when later tokens arrive.
function endsWithNonTerminalDot(piece) {
  let end = piece.length
  while (end > 0 && CLOSER.test(piece[end - 1])) end -= 1
  if (end === 0 || piece[end - 1] !== '.') return false
  if (end >= 2 && piece[end - 2] === '.') return false
  const before = piece.slice(0, end - 1)
  return ABBREV.test(before) || LIST_NUM.test(before)
}

// Incremental sentence splitter for streaming replies. Feeds cumulative raw
// markdown snapshots (or deltas) and emits each completed spoken sentence as
// soon as a stable boundary lands, holding back unfinished tails & open fences.
export function createSentenceSplitter({ limit = 800, minChars = 4 } = {}) {
  let baselineChunks = []
  let rawBuffer = ''
  let lastClean = ''

  const normChunk = chunk => String(chunk ?? '').replace(/[[\]()!|`*_~]+/g, '').replace(/\s+/g, ' ').trim()

  // Align `all` against the previously committed `baselineChunks`. Tracks stable
  // prefixes and handles shrinking/rewritten cleaned markdown (e.g. a multi-line
  // image or link closing mid-stream) so subsequent sentences are never silenced
  // while already-spoken chunks are never replayed.
  const diffChunks = (baseline, all) => {
    if (all.length === 0) return { fresh: [], nextBaseline: baseline }
    const fresh = []
    let b = 0
    let a = 0
    while (b < baseline.length && a < all.length) {
      if (baseline[b] === all[a]) {
        b += 1
        a += 1
        continue
      }
      const nb = normChunk(baseline[b])
      const na = normChunk(all[a])
      if (nb !== '' && nb === na) {
        b += 1
        a += 1
        continue
      }
      let skippedB = -1
      for (let j = b + 1; j < baseline.length; j += 1) {
        if (baseline[j] === all[a] || (na !== '' && normChunk(baseline[j]) === na)) {
          skippedB = j
          break
        }
      }
      if (skippedB !== -1) {
        b = skippedB + 1
        a += 1
        continue
      }
      let rawTail = null
      if (all[a].length > baseline[b].length && all[a].startsWith(baseline[b])) {
        rawTail = all[a].slice(baseline[b].length)
      } else if (nb !== '' && na.length > nb.length && na.startsWith(nb) && !HAS_SPEAKABLE.test(na[nb.length])) {
        rawTail = na.slice(nb.length)
      }
      if (rawTail !== null) {
        const tail = rawTail.trim()
        if (tail) {
          for (const part of splitSpeech(tail, limit)) {
            if (HAS_SPEAKABLE.test(part)) fresh.push(part)
          }
        }
        b += 1
        a += 1
        continue
      }
      fresh.push(...all.slice(a))
      return { fresh, nextBaseline: all }
    }
    if (a < all.length) fresh.push(...all.slice(a))
    return { fresh, nextBaseline: a === all.length && b < baseline.length ? baseline : all }
  }

  const extractComplete = (clean, { hasTrailingSpace = false } = {}) => {
    const ready = []
    const paragraphs = clean.split(/\n\s*\n/)
    for (let p = 0; p < paragraphs.length; p += 1) {
      const isLastParagraph = p === paragraphs.length - 1
      const sentences = splitSentences(paragraphs[p])
      for (let s = 0; s < sentences.length; s += 1) {
        const piece = sentences[s].replace(EDGE, '')
        if (!piece) continue
        const isLastPiece = isLastParagraph && s === sentences.length - 1
        // Hold back the very last piece until it ends with sentence punctuation,
        // another paragraph starts, or exceeds the chunk limit. Never treat a
        // non-terminal abbreviation or list-number dot (`Dr.`, `100.`) as complete.
        const endsSentence = /[!?。！？…；;.]['"”’」』）)\]]*$/.test(piece) && !endsWithNonTerminalDot(piece)
        const overLimit = billedLength(piece) >= limit
        if (isLastPiece && !endsSentence && !overLimit) continue
        if (isLastPiece && endsSentence && piece.length < minChars && !overLimit) continue
        // Also hold a single trailing '.' when the stream might still be typing a
        // decimal or version (e.g. "v0." before "4") unless trailing whitespace or
        // subsequent stripped syntax (unclosed fence/image/table) already arrived.
        if (isLastPiece && piece.endsWith('.') && !piece.endsWith('..') && !hasTrailingSpace) continue
        const chunks = splitSpeech(piece, limit)
        // When an unpunctuated tail crosses `limit`, emit only the already-full
        // leading chunk(s) and keep the unfinished trailing chunk buffered so
        // subsequent tokens appended to it are never skipped by baselineChunks.
        const emitChunks = isLastPiece && !endsSentence && overLimit
          ? chunks.slice(0, -1)
          : chunks
        for (const chunk of emitChunks) {
          if (chunk) ready.push(chunk)
        }
      }
    }
    return ready
  }

  return {
    push(raw, { cumulative = true } = {}) {
      rawBuffer = cumulative ? String(raw ?? '') : `${rawBuffer}${String(raw ?? '')}`
      const clean = plainSpeakableText(rawBuffer)
      lastClean = clean
      if (!clean) return []
      const hasUnclosedFence = /(?:^|\r?\n)[ \t]*```[\s\S]*$/.test(rawBuffer.replace(/```[\s\S]*?```/g, ' '))
      const hasTrailingSpace = /\s$/.test(rawBuffer)
        || !rawBuffer.trimEnd().endsWith('.')
        || hasUnclosedFence
        || /(?:```[^\r\n]*|(?:^|\r?\n)[ \t]*\|[^\r\n]*|!?\[[^\]\r\n]*\]\([^)\r\n]*|!\[[^\]\r\n]*\]?)$/.test(rawBuffer)
      const all = extractComplete(clean, { hasTrailingSpace })
      const { fresh, nextBaseline } = diffChunks(baselineChunks, all)
      baselineChunks = nextBaseline
      return fresh
    },
    flush(finalRaw) {
      if (finalRaw !== undefined) rawBuffer = String(finalRaw)
      const clean = finalRaw !== undefined ? plainSpeakableText(rawBuffer) : lastClean
      lastClean = clean
      if (!clean) return []
      const all = splitSpeech(clean, limit)
      const { fresh, nextBaseline } = diffChunks(baselineChunks, all)
      baselineChunks = nextBaseline
      return fresh
    },
    spokenSoFar() { return baselineChunks.join(' ') },
    reset() {
      baselineChunks = []
      rawBuffer = ''
      lastClean = ''
    },
  }
}

export const bytesOf = (base64) => {
  const text = atob(base64)
  const bytes = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index += 1) bytes[index] = text.charCodeAt(index)
  return bytes
}

// One clip: an object URL on an audio element, 'done' | 'failed' | 'aborted'.
// The URL is revoked at every outcome — none survives its clip.
export const playClip = (clip, signal, { rate = 1 } = {}) => new Promise((resolve) => {
  if (signal?.aborted || typeof Audio !== 'function') { resolve(signal?.aborted ? 'aborted' : 'failed'); return }
  if (typeof clip?.audioBase64 !== 'string' || clip.audioBase64 === '') { resolve('failed'); return }
  let url
  try {
    url = URL.createObjectURL(new Blob([bytesOf(clip.audioBase64)], { type: clip.mediaType || 'audio/wav' }))
  } catch {
    resolve('failed')
    return
  }
  const audio = new Audio()
  const safeRate = clampTtsRate(rate)
  if (safeRate !== 1) audio.playbackRate = safeRate
  let settled = false
  const finish = (outcome) => {
    if (settled) return
    settled = true
    signal?.removeEventListener('abort', onAbort)
    audio.onended = audio.onerror = null
    audio.pause()
    audio.removeAttribute('src')
    URL.revokeObjectURL(url)
    resolve(outcome)
  }
  const onAbort = () => finish('aborted')
  audio.onended = () => finish('done')
  audio.onerror = () => finish('failed')
  signal?.addEventListener('abort', onAbort, { once: true })
  audio.src = url
  Promise.resolve().then(() => audio.play()).catch(() => finish('failed'))
})

// Enumerate deduplicated browser/OS speechSynthesis voices sorted by language & name.
export function listSystemVoices() {
  const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined
  if (!synth || typeof synth.getVoices !== 'function') return []
  try {
    const raw = synth.getVoices()
    if (!Array.isArray(raw)) return []
    const seen = new Set()
    const out = []
    for (const voice of raw) {
      const uri = typeof voice?.voiceURI === 'string' && voice.voiceURI ? voice.voiceURI : String(voice?.name ?? '')
      if (!uri || seen.has(uri)) continue
      seen.add(uri)
      out.push({
        voiceURI: uri,
        name: String(voice?.name ?? uri),
        lang: String(voice?.lang ?? ''),
        localService: voice?.localService === true,
        default: voice?.default === true,
      })
    }
    out.sort((a, b) => a.lang.localeCompare(b.lang) || a.name.localeCompare(b.name))
    return out
  } catch {
    return []
  }
}

export function onSystemVoicesChanged(listener) {
  const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined
  if (!synth || typeof listener !== 'function') return () => {}
  if (typeof synth.addEventListener === 'function') {
    synth.addEventListener('voiceschanged', listener)
    return () => synth.removeEventListener('voiceschanged', listener)
  }
  const prev = synth.onvoiceschanged
  synth.onvoiceschanged = () => { prev?.(); listener() }
  return () => { if (synth.onvoiceschanged !== prev) synth.onvoiceschanged = prev ?? null }
}

const langPrefixOf = tag => String(tag ?? '').trim().toLowerCase().split(/[-_]/)[0]
const SCRIPT_SPECIFIC_LANGS = new Set(['zh', 'ja', 'ko'])

// CJK / Kana / Hangul scripts are detected reliably per chunk: require exact match so
// an English voice never reads Chinese (and vice versa). Latin/unclassified text falls
// back to 'en-US' in detectSpeechLang, so allow any non-CJK voice (en, fr, de, es, ...).
const voiceMatchesDetectedLang = (voiceLang, detectedLang) => {
  const voicePrefix = langPrefixOf(voiceLang)
  if (!voicePrefix) return true
  const detectedPrefix = langPrefixOf(detectedLang)
  if (SCRIPT_SPECIFIC_LANGS.has(detectedPrefix)) return voicePrefix === detectedPrefix
  return !SCRIPT_SPECIFIC_LANGS.has(voicePrefix)
}

// Speak one chunk through browser speechSynthesis with clean abort support,
// Chromium 15s stall-prevention keepalive, and bounded safety watchdog.
export const playSystemChunk = (text, { signal, rate = 1, voiceURI = '', forceVoice = false, keepaliveMs = 10_000, watchdogMs = 0 } = {}) => new Promise((resolve) => {
  if (signal?.aborted) { resolve('aborted'); return }
  const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined
  if (!synth || typeof SpeechSynthesisUtterance !== 'function') { resolve('failed'); return }
  const clean = String(text ?? '').trim()
  if (!clean) { resolve('done'); return }
  const utterance = new SpeechSynthesisUtterance(clean)
  const lang = detectSpeechLang(clean)
  utterance.lang = lang
  if (Number.isFinite(rate) && rate >= 0.5 && rate <= 2) utterance.rate = rate
  if (voiceURI && typeof synth.getVoices === 'function') {
    const voices = synth.getVoices()
    const match = Array.isArray(voices)
      ? voices.find(v => v?.voiceURI === voiceURI || v?.name === voiceURI)
      : null
    if (match && (forceVoice || voiceMatchesDetectedLang(match.lang, lang))) {
      utterance.voice = match
      if (match.lang && (forceVoice || !SCRIPT_SPECIFIC_LANGS.has(langPrefixOf(lang)))) {
        utterance.lang = match.lang
      }
    }
  }
  let settled = false
  let keepaliveTimer = null
  let watchdogTimer = null
  const finish = (outcome) => {
    if (settled) return
    settled = true
    if (keepaliveTimer !== null) clearInterval(keepaliveTimer)
    if (watchdogTimer !== null) clearTimeout(watchdogTimer)
    signal?.removeEventListener('abort', onAbort)
    utterance.onend = utterance.onerror = null
    resolve(outcome)
  }
  const onAbort = () => {
    try { synth.cancel() } catch {}
    finish('aborted')
  }
  utterance.onend = () => finish('done')
  utterance.onerror = (event) => finish(event?.error === 'canceled' || event?.error === 'interrupted' ? 'aborted' : 'failed')
  signal?.addEventListener('abort', onAbort, { once: true })
  if (keepaliveMs > 0 && typeof synth.pause === 'function' && typeof synth.resume === 'function') {
    keepaliveTimer = setInterval(() => {
      try {
        if (synth.speaking && !synth.paused) {
          synth.pause()
          synth.resume()
        }
      } catch {}
    }, keepaliveMs)
  }
  const effectiveWatchdog = watchdogMs > 0
    ? watchdogMs
    : Math.max(25_000, Math.min(180_000, Math.round((clean.length * 450) / Math.max(0.5, Number(rate) || 1))))
  watchdogTimer = setTimeout(() => {
    try { synth.cancel() } catch {}
    finish('done')
  }, effectiveWatchdog)
  try {
    synth.speak(utterance)
  } catch {
    finish('failed')
  }
})

// Unified TTS configuration resolved from `prefs.voice` with legacy fallback to
// `prefs.deepseekServices`. Returns `{ engine: 'system' | 'deepseek' | 'openai', voice, rate }`.
export const replyTts = (prefs) => resolveEffectiveTts(prefs)

// Legacy helper returning the active DeepSeek voice name or null.
export const replyVoice = (prefs) => {
  const tts = resolveEffectiveTts(prefs)
  return tts.engine === 'deepseek' ? (tts.voice === 'tide' ? 'tide' : 'stella') : null
}

// A say's completion is a pane event only while that say is still the current
// speech: a replaced or stopped say resolves 'aborted' and touches nothing —
// its 'failed' must not write a note nor move the phase under a newer speech.
export const settleSpeech = async (said, current, { failed, done } = {}) => {
  const outcome = await said
  if (current() && outcome !== 'aborted') {
    if (outcome === 'failed') failed?.()
    done?.()
  }
  return outcome
}

// Chunk player. Default `prefetch: 0` requests chunks strictly serially (the
// next chunk only starts after the previous clip ends). Setting `prefetch: 1`
// overlaps synthesis of chunk n+1 with playback of chunk n for gap-free Live
// speech while still aborting any in-flight prefetch on stop().
export const createSpeechPlayer = (synthesize, { prefetch = 0, limit = 800 } = {}) => {
  let generation = 0
  const activeControllers = new Set()
  let playing = Promise.resolve('done')

  const abortAll = () => {
    for (const ctl of activeControllers) ctl.abort()
    activeControllers.clear()
  }

  const startSynth = (chunk, voice) => {
    const abort = new AbortController()
    activeControllers.add(abort)
    let raw
    try {
      raw = synthesize(chunk, voice, abort.signal)
    } catch {
      return { abort, promise: Promise.resolve({ ok: false }) }
    }
    const promise = Promise.resolve(raw).then(clip => ({ ok: true, clip }), () => ({ ok: false }))
    return { abort, promise }
  }

  const run = async (text, voice, own) => {
    const chunks = splitSpeech(text, limit)
    if (chunks.length === 0) return 'done'
    const lookahead = Math.max(0, Math.min(2, Math.floor(prefetch)))
    const jobs = new Array(chunks.length)
    const ensureJob = (index) => {
      if (index >= chunks.length || jobs[index] !== undefined || own !== generation) return
      jobs[index] = startSynth(chunks[index], voice)
    }

    for (let i = 0; i < chunks.length; i += 1) {
      if (own !== generation) return 'aborted'
      ensureJob(i)
      const current = jobs[i]
      const result = await current.promise
      if (own !== generation) {
        activeControllers.delete(current.abort)
        return 'aborted'
      }
      if (!result.ok) {
        activeControllers.delete(current.abort)
        abortAll()
        return own === generation ? 'failed' : 'aborted'
      }
      // Start prefetching next chunk(s) only once the current chunk is ready to play.
      for (let ahead = 1; ahead <= lookahead; ahead += 1) ensureJob(i + ahead)
      const outcome = await playClip(result.clip, current.abort.signal)
      activeControllers.delete(current.abort)
      if (own !== generation || outcome === 'aborted') return 'aborted'
      if (outcome === 'failed') {
        abortAll()
        return 'failed'
      }
    }
    return 'done'
  }

  return {
    say(text, voice) {
      generation += 1
      abortAll()
      const own = generation
      playing = run(text, voice, own)
      return playing
    },
    stop() {
      generation += 1
      abortAll()
    },
    wait() { return playing },
  }
}

// Incremental streaming speech queue: accepts sentences as they arrive during a
// streaming reply (or batch chunks for message read-aloud), overlaps cloud TTS
// prefetch with current playback, and clears cleanly on barge-in or stop().
export function createStreamingSpeechQueue({
  synthesize = null,
  voice = null,
  systemRate = 1,
  systemVoiceURI = '',
  forceVoice = false,
  prefetch = 1,
  limit = 800,
  onState = null,
} = {}) {
  let generation = 0
  let queue = []
  let ended = false
  let running = false
  let busy = false
  let playing = false
  let wake = null
  let donePromise = Promise.resolve('done')
  let resolveDone = null
  const activeControllers = new Set()

  const useCloud = typeof synthesize === 'function' && typeof voice === 'string' && voice !== ''
  const lookahead = useCloud ? Math.max(0, Math.min(2, Math.floor(prefetch))) : 0

  const abortAll = () => {
    for (const ctl of activeControllers) ctl.abort()
    activeControllers.clear()
    if (!useCloud && typeof window !== 'undefined') {
      try { window.speechSynthesis?.cancel() } catch {}
    }
  }

  const notify = () => {
    if (wake) {
      const fn = wake
      wake = null
      fn()
    }
  }

  const startSynth = (item) => {
    if (!useCloud || item.job) return
    const abort = new AbortController()
    activeControllers.add(abort)
    item.abort = abort
    item.job = Promise.resolve()
      .then(() => synthesize(item.text, voice, abort.signal))
      .then(clip => ({ ok: true, clip }), () => ({ ok: false }))
  }

  const pump = async (own) => {
    running = true
    let outcome = 'done'
    try {
      while (own === generation) {
        if (queue.length === 0) {
          if (ended) break
          if (busy) {
            busy = false
            onState?.('idle', '')
            if (own !== generation || ended || queue.length > 0) continue
          }
          await new Promise((resolve) => { wake = resolve })
          continue
        }
        const item = queue.shift()
        if (own !== generation) { outcome = 'aborted'; break }
        busy = true
        if (useCloud) {
          startSynth(item)
          onState?.('loading', item.text)
          const res = await item.job
          if (own !== generation) {
            activeControllers.delete(item.abort)
            outcome = 'aborted'
            break
          }
          if (!res.ok) {
            activeControllers.delete(item.abort)
            outcome = 'failed'
            break
          }
          // Prefetch upcoming queued items only after this chunk succeeded.
          playing = true
          for (let i = 0; i < Math.min(lookahead, queue.length); i += 1) startSynth(queue[i])
          onState?.('speaking', item.text)
          const played = await playClip(res.clip, item.abort.signal, { rate: systemRate })
          if (own === generation) playing = false
          activeControllers.delete(item.abort)
          if (own !== generation || played === 'aborted') { outcome = 'aborted'; break }
          if (played === 'failed') { outcome = 'failed'; break }
        } else {
          const abort = new AbortController()
          activeControllers.add(abort)
          playing = true
          onState?.('speaking', item.text)
          const played = await playSystemChunk(item.text, { signal: abort.signal, rate: systemRate, voiceURI: systemVoiceURI, forceVoice })
          if (own === generation) playing = false
          activeControllers.delete(abort)
          if (own !== generation || played === 'aborted') { outcome = 'aborted'; break }
          if (played === 'failed') { outcome = 'failed'; break }
        }
      }
    } finally {
      if (own === generation) {
        running = false
        busy = false
        playing = false
        if (outcome === 'failed' || outcome === 'aborted') {
          queue = []
          abortAll()
        }
        // Resolve and clear this cycle's donePromise BEFORE firing onState so a
        // re-entrant enqueue()/finish() inside onState('idle') owns its fresh promise.
        const resolve = resolveDone
        resolveDone = null
        donePromise = Promise.resolve('done')
        resolve?.(outcome)
        onState?.(outcome === 'failed' ? 'failed' : 'idle', '')
      }
    }
    return outcome
  }

  const ensureRunning = () => {
    if (running) return
    const own = generation
    donePromise = new Promise((resolve) => { resolveDone = resolve })
    void pump(own)
  }

  return {
    enqueue(text) {
      const pieces = splitSpeech(String(text ?? ''), limit)
      if (pieces.length === 0) return
      // Re-open the stream when reusing the same queue across turns or announcements.
      ended = false
      for (const piece of pieces) queue.push({ text: piece, job: null, abort: null })
      ensureRunning()
      // Only prefetch upcoming chunks once the active chunk has already succeeded and is playing.
      if (useCloud && lookahead > 0 && playing) {
        for (let i = 0; i < Math.min(lookahead, queue.length); i += 1) startSynth(queue[i])
      }
      notify()
    },
    finish() {
      ended = true
      if (!running && queue.length === 0) {
        const res = donePromise
        resolveDone?.('done')
        resolveDone = null
        donePromise = Promise.resolve('done')
        return res
      }
      notify()
      return donePromise
    },
    stop() {
      generation += 1
      queue = []
      ended = true
      running = false
      busy = false
      playing = false
      abortAll()
      const r = resolveDone
      resolveDone = null
      donePromise = Promise.resolve('done')
      notify()
      r?.('aborted')
      onState?.('idle', '')
    },
    reset() {
      this.stop()
      ended = false
      donePromise = Promise.resolve('done')
    },
    isPlaying() { return playing },
    isBusy() { return busy || queue.length > 0 },
    isActive() { return running || queue.length > 0 },
    wait() { return donePromise },
  }
}

// App-wide singleton coordinator so message read-aloud and Live voice never speak
// over each other. Clicking Read Aloud on a second message immediately stops the
// first; opening Live voice stops any active message read-aloud.
function createSpeechController() {
  const state = createSource({ activeKey: null, status: 'idle' })
  let activeQueue = null
  let liveOwner = null
  let liveClaimAt = 0
  let seq = 0

  const set = (activeKey, status) => {
    const prev = state.getSnapshot()
    if (prev.activeKey === activeKey && prev.status === status) return
    state.set({ activeKey, status })
  }

  const suspendLive = () => {
    if (typeof liveOwner === 'function') liveOwner()
    else liveOwner?.onSuspend?.()
  }

  const resumeLive = () => {
    if (liveOwner && typeof liveOwner === 'object') liveOwner.onResume?.()
  }

  const stopMessage = (onlyKey, { resume = true } = {}) => {
    const cur = state.getSnapshot()
    if (onlyKey !== undefined && cur.activeKey !== onlyKey) return
    const hadActive = cur.activeKey !== null || activeQueue !== null
    seq += 1
    activeQueue?.stop()
    activeQueue = null
    set(null, 'idle')
    if (resume && hadActive) resumeLive()
  }

  return {
    getSnapshot: () => state.getSnapshot(),
    subscribe: listener => state.subscribe(listener),
    stop: stopMessage,
    claimLive(owner) {
      stopMessage(undefined, { resume: false })
      liveClaimAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
      liveOwner = owner
    },
    lastLiveClaimAt: () => liveClaimAt,
    releaseLive(owner) {
      if (liveOwner === owner) liveOwner = null
    },
    toggleMessage({ key, text, prefs, synthesizeSpeech, synthesizeVoice, forceVoice = false, onError }) {
      if (!key) return
      if (state.getSnapshot().activeKey === key) {
        stopMessage(key)
        return
      }
      const spoken = plainSpeakableText(text)
      if (!spoken) return
      // Silence Live output AND mute Live mic/VAD while message read-aloud plays so
      // loudspeaker audio never loops back into Live voice.
      suspendLive()
      stopMessage(undefined, { resume: false })
      const own = ++seq
      const tts = replyTts(prefs)
      const cloudSynth = tts.engine === 'openai' && typeof synthesizeVoice === 'function'
        ? (chunk, voice, signal) => synthesizeVoice({ engine: 'openai', text: chunk, voice, rate: tts.rate }, signal)
        : tts.engine === 'deepseek'
          ? (typeof synthesizeVoice === 'function'
              ? (chunk, voice, signal) => synthesizeVoice({ engine: 'deepseek', text: chunk, voice, rate: tts.rate }, signal)
              : (typeof synthesizeSpeech === 'function'
                  ? (chunk, voice, signal) => synthesizeSpeech({ text: chunk, voice }, signal)
                  : null))
          : null
      const cloudVoice = cloudSynth ? tts.voice : null
      if (!cloudSynth && (typeof window === 'undefined' || !window.speechSynthesis)) {
        resumeLive()
        onError?.('Speech playback is not available in this browser')
        return
      }
      set(key, cloudSynth ? 'loading' : 'speaking')
      const queue = createStreamingSpeechQueue({
        synthesize: cloudSynth,
        voice: cloudVoice,
        systemRate: tts.engine === 'openai' ? 1 : tts.rate,
        systemVoiceURI: tts.engine === 'system' ? tts.voice : '',
        forceVoice,
        prefetch: 1,
        onState: (nextStatus) => {
          if (seq !== own) return
          if (nextStatus === 'idle' || nextStatus === 'failed') set(null, 'idle')
          else set(key, nextStatus)
        },
      })
      activeQueue = queue
      queue.enqueue(spoken)
      void queue.finish().then((outcome) => {
        if (seq !== own) return
        activeQueue = null
        set(null, 'idle')
        resumeLive()
        if (outcome === 'failed') onError?.("Couldn't read the reply")
      })
    },
  }
}

export const speechController = createSpeechController()
