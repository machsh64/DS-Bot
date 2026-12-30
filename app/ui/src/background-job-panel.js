// Standalone live background job panel & two-press Stop button backed by DSH
// `job-read` and `job-kill` RPCs, with full ANSI color rendering.
// Kept in a leaf module so both tool cards (`subagent-job-tool-views.js`) and
// `ClassicHeader` (`classic-sidebar.js`) can reuse it without circular or heavy imports.
import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { CheckIcon, CopyIcon, StopIcon } from '../../../ds-bot/src/client/icons.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { elapsedLabel } from '../../../ds-bot/src/client/text.js'
import { clipAnsiSpans, hasAnsiSequence, parseAnsiSpans, renderAnsiSpans } from './ansi.js'

const FOLD_LINES = 12
const FOLD_CHARS = 1200
const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'killed'])
const ARM_DISARM_MS = 3000
const JOB_POLL_MS = 1500

export const JOB_STATUS_LABELS = {
  running: 'Running',
  stopping: 'Stopping',
  completed: 'Completed',
  failed: 'Failed',
  killed: 'Stopped',
}

function clipPlainText(text) {
  if (typeof text !== 'string' || text === '') return { shown: '', folded: false, lines: 0 }
  const split = text.split('\n')
  const tooLong = split.length > FOLD_LINES || text.length > FOLD_CHARS
  if (!tooLong) return { shown: text, folded: false, lines: split.length }
  let head = split.slice(0, FOLD_LINES).join('\n')
  if (head.length > FOLD_CHARS) head = head.slice(0, FOLD_CHARS)
  return { shown: `${head}\n…`, folded: true, lines: split.length }
}

export function jobStatusTone(status) {
  if (status === 'completed') return 'ok'
  if (status === 'failed') return 'danger'
  if (status === 'killed' || status === 'stopping') return 'warn'
  return undefined
}

/**
 * Two-press Stop button matching DSH's `JobListAction`: first press arms for 3s,
 * second press sends `job-kill` through `api/bot`.
 */
export function JobStopButton({ sessionId, jobId, disabled = false, onStopped }) {
  const [stage, setStage] = useState('idle') // 'idle' | 'armed' | 'pending'
  const [error, setError] = useState('')
  const timerRef = useRef(0)

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current) }, [])

  const disarm = useCallback(() => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = 0 }
    setStage(prev => (prev === 'armed' ? 'idle' : prev))
  }, [])

  const onClick = async () => {
    if (disabled || stage === 'pending' || !sessionId || !jobId) return
    setError('')
    if (stage === 'idle') {
      setStage('armed')
      timerRef.current = setTimeout(() => {
        timerRef.current = 0
        setStage(prev => (prev === 'armed' ? 'idle' : prev))
      }, ARM_DISARM_MS)
      return
    }
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = 0 }
    setStage('pending')
    try {
      await call('job-kill', { sessionId, jobId })
      onStopped?.()
    } catch (failure) {
      setStage('idle')
      setError(failure?.message ? hostText(String(failure.message)) : t('Could not stop job'))
    }
  }

  return h('span', { className: 'dsb-job-stop-wrap' },
    h('button', {
      type: 'button',
      className: 'dsb-job-stop',
      'data-armed': stage === 'armed' ? '' : undefined,
      disabled: disabled || stage === 'pending',
      onClick: () => { void onClick() },
      onBlur: disarm,
    },
    h(StopIcon),
    h('span', null, stage === 'pending' ? t('Stopping…') : stage === 'armed' ? t('Confirm stop') : t('Stop'))),
    error ? h('span', { className: 'dsb-tool-errline', role: 'alert' }, error) : null)
}

/**
 * Live output, elapsed clock, status, and Stop control for a single DSH background job.
 * Reads via non-consuming `job-read` (`readAt`), renders ANSI color sequences cleanly,
 * and refreshes on `feed` `'jobs'` events.
 */
export function BackgroundJobPanel({ sessionId, jobId, feed, readOnly = false, initialStatus = '', onStatusChange, onUnavailable }) {
  const [job, setJob] = useState(null)
  const [segments, setSegments] = useState([])
  const [lossy, setLossy] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  const [now, setNow] = useState(Date.now)
  const [unavailable, setUnavailable] = useState(false)
  const offsetRef = useRef(0)
  const statusRef = useRef(initialStatus)
  const initialStatusRef = useRef(initialStatus)
  initialStatusRef.current = initialStatus
  const busyRef = useRef(false)
  const dirtyRef = useRef(false)
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)
  const activeTargetRef = useRef({ sessionId, jobId })
  activeTargetRef.current = { sessionId, jobId }
  const refreshRef = useRef(null)
  const onStatusRef = useRef(onStatusChange)
  onStatusRef.current = onStatusChange
  const onUnavailableRef = useRef(onUnavailable)
  onUnavailableRef.current = onUnavailable

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestSeqRef.current += 1
    }
  }, [])

  const refresh = useCallback(async () => {
    if (!sessionId || !jobId) return
    if (busyRef.current) {
      dirtyRef.current = true
      return
    }
    const seq = ++requestSeqRef.current
    const isCurrent = () => (
      mountedRef.current
      && seq === requestSeqRef.current
      && activeTargetRef.current.sessionId === sessionId
      && activeTargetRef.current.jobId === jobId
    )
    busyRef.current = true
    try {
      const res = await call('job-read', { sessionId, jobId, from: offsetRef.current })
      if (!isCurrent()) return
      if (res?.job) {
        setJob(res.job)
        const nextStatus = res.job.status ?? ''
        if (nextStatus && nextStatus !== statusRef.current) onStatusRef.current?.(nextStatus)
        statusRef.current = nextStatus
      }
      const chunks = Array.isArray(res?.chunks) ? res.chunks : null
      const hasChunkGap = chunks !== null && chunks.some(chunk => chunk?.gapBefore === true)
      if (res?.lossy === true || hasChunkGap) setLossy(true)
      const fallbackDelta = typeof res?.text === 'string' ? res.text : (typeof res?.output === 'string' ? res.output : '')
      const hasChunkText = chunks !== null && chunks.some(chunk => typeof chunk?.text === 'string' && chunk.text !== '')
      if (hasChunkGap || hasChunkText || fallbackDelta !== '') {
        setSegments((prev) => {
          const added = []
          if (chunks !== null && (hasChunkGap || hasChunkText)) {
            for (const chunk of chunks) {
              if (chunk?.gapBefore === true) added.push({ gap: true })
              if (typeof chunk?.text === 'string' && chunk.text !== '') added.push({ text: chunk.text })
            }
          } else if (fallbackDelta !== '') {
            added.push({ text: fallbackDelta })
          }
          return added.length > 0 ? [...prev, ...added] : prev
        })
      }
      const nextCursor = Number.isInteger(res?.next) ? res.next : res?.nextOffset
      if (Number.isInteger(nextCursor) && nextCursor >= offsetRef.current) {
        offsetRef.current = nextCursor
      }
      setUnavailable(false)
    } catch (error) {
      if (!isCurrent()) return
      if (error?.code === 'bot/not-found' || error?.code === 'bot/refused') {
        setUnavailable(true)
        statusRef.current = 'unknown'
        onUnavailableRef.current?.(true)
      }
    } finally {
      if (seq === requestSeqRef.current) {
        busyRef.current = false
        if (dirtyRef.current && isCurrent()) {
          dirtyRef.current = false
          void refreshRef.current?.()
        }
      }
    }
  }, [sessionId, jobId])
  refreshRef.current = refresh

  const status = job?.status || initialStatus || 'running'
  const active = !unavailable && (status === 'running' || status === 'stopping')
  const endedAt = Number.isFinite(job?.finishedAt) ? job.finishedAt : job?.endedAt
  const pollActive = Boolean(sessionId && jobId && active && !TERMINAL_JOB_STATUSES.has(job?.status))
  const clockActive = active
    && Number.isFinite(job?.startedAt)
    && !Number.isFinite(endedAt)
    && !TERMINAL_JOB_STATUSES.has(job?.status)

  useEffect(() => {
    requestSeqRef.current += 1
    busyRef.current = false
    dirtyRef.current = false
    offsetRef.current = 0
    setSegments([])
    setJob(null)
    setLossy(false)
    setUnavailable(false)
    statusRef.current = initialStatusRef.current
    if (!sessionId || !jobId) return undefined
    void refreshRef.current?.()
    return undefined
  }, [sessionId, jobId])

  useEffect(() => {
    if (!pollActive) return undefined
    let timer = 0
    const doc = typeof document === 'undefined' ? null : document
    const stop = () => {
      if (timer) {
        clearInterval(timer)
        timer = 0
      }
    }
    const start = () => {
      if (timer) return
      timer = setInterval(() => {
        if (TERMINAL_JOB_STATUSES.has(statusRef.current) || statusRef.current === 'unknown') {
          stop()
          return
        }
        if (doc?.hidden === true) {
          stop()
          return
        }
        void refresh()
      }, JOB_POLL_MS)
    }
    const onVisibility = () => {
      if (doc?.hidden === true) {
        stop()
      } else if (!TERMINAL_JOB_STATUSES.has(statusRef.current) && statusRef.current !== 'unknown') {
        void refresh()
        start()
      }
    }
    if (doc?.hidden !== true) start()
    doc?.addEventListener?.('visibilitychange', onVisibility)
    return () => {
      doc?.removeEventListener?.('visibilitychange', onVisibility)
      stop()
    }
  }, [pollActive, refresh])

  useEffect(() => {
    if (!feed || !sessionId || !jobId || !active) return undefined
    return feed.on((event, data) => {
      if (event !== 'jobs') return
      if (data?.sessionId && data.sessionId !== sessionId) return
      if (data?.jobId && data.jobId !== jobId) return
      void refresh()
    })
  }, [feed, sessionId, jobId, active, refresh])

  useEffect(() => {
    if (!clockActive) return undefined
    let timer = 0
    const doc = typeof document === 'undefined' ? null : document
    const stop = () => {
      if (timer) {
        clearInterval(timer)
        timer = 0
      }
    }
    const start = () => {
      if (timer) return
      timer = setInterval(() => {
        if (doc?.hidden === true || TERMINAL_JOB_STATUSES.has(statusRef.current) || statusRef.current === 'unknown') {
          stop()
          return
        }
        setNow(Date.now())
      }, 1000)
    }
    const onVisibility = () => {
      if (doc?.hidden === true) {
        stop()
      } else if (!TERMINAL_JOB_STATUSES.has(statusRef.current) && statusRef.current !== 'unknown') {
        setNow(Date.now())
        start()
      }
    }
    if (doc?.hidden !== true) {
      setNow(Date.now())
      start()
    }
    doc?.addEventListener?.('visibilitychange', onVisibility)
    return () => {
      doc?.removeEventListener?.('visibilitychange', onVisibility)
      stop()
    }
  }, [clockActive])

  const elapsed = Number.isFinite(job?.startedAt)
    ? elapsedLabel(Math.max(0, (Number.isFinite(endedAt) ? endedAt : now) - job.startedAt))
    : ''
  // Keep raw retained process text separate from rendered gap markers so Copy exports
  // exact job output without leaking localized UI prose into logs or JSONL streams.
  const rawOutput = useMemo(
    () => segments.map(seg => seg.text ?? '').join(''),
    [segments],
  )
  const displayOutput = useMemo(() => {
    let out = ''
    for (const seg of segments) {
      if (seg.gap) {
        if (out !== '' && !out.endsWith('\n')) out += '\n'
        out += `… ${t('Earlier output was dropped')} …\n`
      } else if (seg.text) {
        out += seg.text
      }
    }
    return out
  }, [segments])
  const ansiData = useMemo(() => {
    if (!hasAnsiSequence(displayOutput)) return null
    const parsed = parseAnsiSpans(displayOutput)
    const clippedAnsi = clipAnsiSpans(parsed, FOLD_LINES, FOLD_CHARS)
    return { parsed, clipped: clippedAnsi }
  }, [displayOutput])
  const clipped = useMemo(() => (ansiData ? ansiData.clipped : clipPlainText(displayOutput)), [ansiData, displayOutput])
  const shownContent = ansiData
    ? renderAnsiSpans(expanded || !ansiData.clipped.folded ? ansiData.parsed : ansiData.clipped.shown)
    : (expanded || !clipped.folded ? displayOutput : clipped.shown)

  const copyTimerRef = useRef(0)
  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
  }, [])

  const copy = () => {
    if (rawOutput === '') return
    const copyText = hasAnsiSequence(rawOutput) ? clipAnsiSpans(parseAnsiSpans(rawOutput), Infinity, Infinity).plain : rawOutput
    void writeClipboard(copyText).then((ok) => {
      if (!ok) return
      setCopied(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => { copyTimerRef.current = 0; setCopied(false) }, 1000)
    })
  }

  if (unavailable && !job && displayOutput === '') return null

  return h('div', { className: 'dsb-job-panel', 'data-status': status },
    h('div', { className: 'dsb-job-head' },
      h('span', { className: 'dsb-job-id' }, jobId),
      h('span', { className: 'dsb-tool-pill', 'data-tone': jobStatusTone(status) }, t(JOB_STATUS_LABELS[status] ?? status)),
      lossy ? h('span', { className: 'dsb-tool-pill', 'data-tone': 'warn' }, t('Truncated')) : null,
      elapsed ? h('span', { className: 'dsb-tool-time' }, elapsed) : null,
      status === 'running' && !readOnly
        ? h(JobStopButton, { sessionId, jobId, onStopped: () => { void refresh() } })
        : null),
    job?.detail ? h('div', { className: 'dsb-job-detail' }, job.detail) : null,
    displayOutput !== '' ? h('div', { className: 'dsb-tool-sec' },
      h('div', { className: 'dsb-tool-sec-head' },
        h('span', { className: 'dsb-tool-sec-label' }, active ? t('Live output') : t('Output')),
        rawOutput !== '' ? h('button', {
          type: 'button',
          className: 'bt-mini dsb-tool-copy',
          'aria-label': copied ? t('Copied') : t('Copy'),
          title: copied ? t('Copied') : t('Copy'),
          onClick: copy,
        }, copied ? h(CheckIcon) : h(CopyIcon)) : null),
      h('pre', { className: 'dsb-tool-pre' }, h('code', null, shownContent)),
      clipped.folded ? h('button', {
        type: 'button',
        className: 'dsb-tool-fold',
        'aria-expanded': expanded,
        onClick: () => setExpanded(v => !v),
      }, expanded ? t('Show less') : t('Show all {count} lines', { count: clipped.lines })) : null) : null)
}
