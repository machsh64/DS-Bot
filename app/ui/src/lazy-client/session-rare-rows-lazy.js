// Desktop-only lazy wrappers for rarely-rendered transcript rows split out of session-chat.js.
import { createElement as h, useEffect, useRef, useState } from 'react'
import { createChunkLoader, createLazyPass } from '../retryable-lazy.js'

const rawLoadRareRows = createChunkLoader(
  () => import('../session-rare-rows.js'),
  'session-rare-rows',
)
let cachedRareRows = null
let inflightRareRows = null
let inflightAttempt = -1

function loadRareRows(attempt = 0) {
  if (cachedRareRows !== null) return Promise.resolve(cachedRareRows)
  if (inflightRareRows !== null && inflightAttempt === attempt) return inflightRareRows
  inflightAttempt = attempt
  const promise = Promise.resolve()
    .then(() => rawLoadRareRows(attempt))
    .then((mod) => {
      cachedRareRows = mod
      return mod
    })
    .finally(() => {
      if (inflightRareRows === promise) {
        inflightRareRows = null
        inflightAttempt = -1
      }
    })
  inflightRareRows = promise
  return promise
}
const lazy = name => createLazyPass(loadRareRows, name)

export const CompactionRow = lazy('CompactionRow')
export const SessionEventRow = lazy('SessionEventRow')
export const SessionEventGroupRow = lazy('SessionEventGroupRow')
export const TurnTriggerRow = lazy('TurnTriggerRow')
export const ContextInjectionRow = lazy('ContextInjectionRow')
export const TurnStatusRow = lazy('TurnStatusRow')
export const ModelRetryRow = lazy('ModelRetryRow')
export const TurnErrorRow = lazy('TurnErrorRow')
export const DeliverablesRow = lazy('DeliverablesRow')
export const SessionChangesRow = lazy('SessionChangesRow')
export const TurnProcessBar = lazy('TurnProcessBar')

// Classic's main transcript must never be blank while this chunk loads or fails: keep
// rendering the eager fallback until grouping is ready, and retry a failed chunk.
export function ClassicGroupedRows({ fallback, onGroupingReady, ...props }) {
  const [mod, setMod] = useState(() => cachedRareRows)
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)
  const onGroupingReadyRef = useRef(onGroupingReady)
  onGroupingReadyRef.current = onGroupingReady
  useEffect(() => {
    if (mod !== null || failed) {
      onGroupingReadyRef.current?.(true)
      return undefined
    }
    let live = true
    loadRareRows(attempt).then((m) => {
      if (!live) return
      setMod(m)
      onGroupingReadyRef.current?.(true)
    }, () => {
      if (!live) return
      if (attempt < 2) setAttempt(attempt + 1)
      else {
        setFailed(true)
        onGroupingReadyRef.current?.(true)
      }
    })
    return () => { live = false }
  }, [mod, attempt, failed])
  return mod === null ? fallback?.() : h(mod.ClassicGroupedRows, props)
}
ClassicGroupedRows.isReady = () => cachedRareRows !== null
// null until the chunk is in: the caller then counts the ungrouped fallback rows itself.
ClassicGroupedRows.countVisible = (...args) => cachedRareRows?.ClassicGroupedRows.countVisible(...args) ?? null
