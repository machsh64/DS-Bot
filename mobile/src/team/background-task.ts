import { AppState, Platform } from 'react-native'
import { parsePushEnvelope } from '../../../link/src/index.ts'
import { callBot, openLink, type TeamState } from '../connection.ts'
import { listComputers, loadComputer, loadIdentity, readPrefs } from '../store.ts'
import { resolvedLang, setLang, t } from '../ui/i18n.ts'
import {
  findComputersForPushEnvelope,
  isBackgroundAuthStopError,
  isDialableComputerServer,
  openPushFromCandidates,
} from './background-helpers.ts'
import { loadCloudSession } from './cloud-auth.ts'
import { isDshComputer } from './dsh-auth-core.ts'
import { resolveDshClientIdentity } from './dsh-auth.ts'
import {
  emptyLiveActivitySnapshot,
  reduceLiveActivity,
  type LiveActivitySnapshot,
} from './live-activity.ts'
import { clearNativeLiveActivity, updateNativeLiveActivity } from './live-activity-native'
import { mergeTeamState } from './mark-state.ts'
import { createNoticeCursor, type NoticeCursorAnswer } from './notices.ts'
import { loadNoticeCursor, saveNoticeCursor } from './notice-cursor-store.ts'
import { deliverSystemNotice, isForegroundLinkOnline } from './notification-bridge.ts'
import { readNotifyPrefsFromRecord, type NoticeEntry } from './notifications.ts'
import { onStopKeepalive, updateBackgroundStatusText } from './notifications-native'

const DEMO = process.env.EXPO_PUBLIC_DSB_DEMO === '1'
export const BG_LIVE_DEBOUNCE_MS = 800

export interface BackgroundTaskParams {
  kind?: 'push' | 'sync' | 'keepalive'
  rawPayload?: string
}

async function applyStoredLanguage(): Promise<void> {
  const prefs = await readPrefs().catch(() => ({} as Record<string, string>))
  const lang = prefs.lang === 'zh' || prefs.lang === 'en' ? prefs.lang : 'system'
  setLang(lang)
}

async function handlePushWakeup(rawPayload?: string): Promise<void> {
  if (!rawPayload) return
  const envelope = parsePushEnvelope(rawPayload)
  if (envelope === null) return
  const [identity, { computers, activeId }] = await Promise.all([loadIdentity(), listComputers()])
  const candidates = findComputersForPushEnvelope(computers, envelope.h, activeId ?? undefined)
  if (candidates.length === 0) return
  // Verifies both E2E confidentiality and host static-key sender authentication across
  // all matching entries, preferring the active computer and supporting DSH Remote
  // UUIDv8 computers with rotated phone identities alongside direct/custom-relay entries.
  const matched = await openPushFromCandidates(candidates, identity, envelope, resolveDshClientIdentity)
  if (matched === null) return
  const { computer, opened, hostId } = matched
  await deliverSystemNotice(opened.payload.notice, {
    hostId,
    hostName: opened.payload.hostName || computer.name,
    boot: opened.payload.boot,
    appActive: false,
    dedupe: true,
  })
}

let syncAbort: AbortController | null = null

export function stopBackgroundSync(): void {
  syncAbort?.abort()
  syncAbort = null
}

async function handlePeriodicSync(): Promise<void> {
  if (DEMO) return
  // Never open a second socket with the same phone identity while keepalive or UI link is active.
  if (keepaliveAbort !== null || isForegroundLinkOnline() || AppState.currentState === 'active') return
  stopBackgroundSync()
  const controller = new AbortController()
  syncAbort = controller
  const signal = controller.signal
  const shouldYield = () => signal.aborted || keepaliveAbort !== null || isForegroundLinkOnline() || AppState.currentState === 'active'
  try {
    const prefs = readNotifyPrefsFromRecord(await readPrefs().catch(() => ({} as Record<string, string>)))
    if (shouldYield() || !prefs.enabled || prefs.bgMode === 'off') return
    const [identity, computer] = await Promise.all([loadIdentity(), loadComputer()])
    if (shouldYield() || computer === undefined || !isDialableComputerServer(computer)) return

    const client = await openLink(computer, identity, undefined, { signal })
    const bufferedLive: NoticeEntry[] = []
    const offEvent = client.onEvent(({ event, data }: { event: string; data: unknown }) => {
      if (shouldYield() || event !== 'notice') return
      bufferedLive.push(data as NoticeEntry)
    })
    const onAbort = () => { void client.close().catch(() => {}) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      if (shouldYield()) return
      const hello = await callBot<{ api: number | null; boot: string; seq: number }>(client, 'hello', {})
      if (shouldYield() || hello.api === null) return
      const saved = await loadNoticeCursor(computer.hostDeviceId)
      if (shouldYield()) return
      if (saved === null) {
        // First sync seeds the watermark so historical notices do not flood the phone,
        // then delivers any live notice emitted while this sync tunnel was open.
        await saveNoticeCursor(computer.hostDeviceId, hello.boot, hello.seq)
        const cursor = createNoticeCursor()
        cursor.connect(hello)
        while (bufferedLive.length > 0 && !shouldYield()) {
          const entry = bufferedLive.shift()!
          if (!cursor.acceptLive(hello.boot, entry)) continue
          await deliverSystemNotice(entry, {
            hostId: computer.hostDeviceId,
            hostName: computer.name,
            boot: hello.boot,
            appActive: false,
            dedupe: true,
          })
        }
        return
      }
      const answer = await callBot<NoticeCursorAnswer>(client, 'notices', { boot: saved.boot, since: saved.seq })
      if (shouldYield()) return
      const nextBoot = typeof answer.boot === 'string' && answer.boot.length > 0 ? answer.boot : hello.boot
      const cursor = createNoticeCursor()
      cursor.connect({ boot: saved.boot, seq: saved.seq })
      const { sameBoot } = cursor.connect(hello)
      // Keep the sync tunnel open until the fetched batch finishes posting so the host
      // does not emit a newer UnifiedPush that advances recordNoticeSeen past undelivered items,
      // and drain any live notices emitted over this tunnel before closing.
      const list = Array.isArray(answer.notices) ? (answer.notices as NoticeEntry[]) : []
      for (const entry of list) {
        if (shouldYield()) return
        await deliverSystemNotice(entry, {
          hostId: computer.hostDeviceId,
          hostName: computer.name,
          boot: nextBoot,
          appActive: false,
          dedupe: true,
        })
      }
      if (shouldYield()) return
      cursor.acceptCatchUp(hello.boot, sameBoot, answer)
      const finalSeq = typeof answer.seq === 'number' ? answer.seq : hello.seq
      await saveNoticeCursor(computer.hostDeviceId, nextBoot, finalSeq)
      while (bufferedLive.length > 0 && !shouldYield()) {
        const entry = bufferedLive.shift()!
        if (!cursor.acceptLive(nextBoot, entry)) continue
        await deliverSystemNotice(entry, {
          hostId: computer.hostDeviceId,
          hostName: computer.name,
          boot: nextBoot,
          appActive: false,
          dedupe: true,
        })
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      offEvent()
      await client.close().catch(() => {})
    }
  } finally {
    if (syncAbort === controller) syncAbort = null
  }
}

let keepaliveAbort: AbortController | null = null
let stopSubAttached = false

export function stopHeadlessKeepalive(): void {
  keepaliveAbort?.abort()
  keepaliveAbort = null
}

function ensureStopListener(): void {
  if (stopSubAttached || Platform.OS !== 'android') return
  stopSubAttached = true
  onStopKeepalive(() => stopHeadlessKeepalive())
}

async function handleKeepalive(): Promise<void> {
  ensureStopListener()
  stopBackgroundSync()
  stopHeadlessKeepalive()
  const controller = new AbortController()
  keepaliveAbort = controller
  const signal = controller.signal

  let bgLiveSnapshot: LiveActivitySnapshot = emptyLiveActivitySnapshot()
  let bgLastLiveJson: string | null = null
  let bgLivePosted = false
  let bgHostId = ''
  let bgLiveQueue: Promise<unknown> = Promise.resolve()
  const enqueueBgLive = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = bgLiveQueue.then(fn, fn)
    bgLiveQueue = next.then(() => {}, () => {})
    return next
  }

  try {
    while (!signal.aborted) {
      if (DEMO || isForegroundLinkOnline() || AppState.currentState === 'active') break
      const prefs = readNotifyPrefsFromRecord(await readPrefs().catch(() => ({} as Record<string, string>)))
      if (signal.aborted || !prefs.enabled || prefs.bgMode !== 'instant') break
      const [identity, computer] = await Promise.all([loadIdentity(), loadComputer()])
      if (signal.aborted || computer === undefined || !isDialableComputerServer(computer)) break

      if (bgHostId !== computer.hostDeviceId) {
        bgHostId = computer.hostDeviceId
        bgLiveSnapshot = emptyLiveActivitySnapshot()
        bgLastLiveJson = null
      }

      const cursor = createNoticeCursor()
      const saved = await loadNoticeCursor(computer.hostDeviceId)
      if (signal.aborted) break
      if (saved !== null) {
        cursor.connect({ boot: saved.boot, seq: saved.seq })
      }

      let client: Awaited<ReturnType<typeof openLink>> | undefined
      let offClose: (() => void) | undefined
      let offEvent: (() => void) | undefined
      let onAbort: (() => void) | undefined
      let livePollTimer: ReturnType<typeof setTimeout> | null = null
      let liveSettleTimer: ReturnType<typeof setTimeout> | null = null
      const clearLiveTimers = () => {
        if (livePollTimer !== null) {
          clearTimeout(livePollTimer)
          livePollTimer = null
        }
        if (liveSettleTimer !== null) {
          clearTimeout(liveSettleTimer)
          liveSettleTimer = null
        }
      }
      try {
        await updateBackgroundStatusText(t('Connecting…'))
        if (signal.aborted) break
        client = await openLink(computer, identity, undefined, { signal })

        // Bind close, abort, and event listeners immediately after openLink() so an early
        // socket drop or stopKeepalive signal during hello/notices can never leave await closed hung.
        let resolveClosed!: () => void
        const closed = new Promise<void>(resolve => { resolveClosed = resolve })
        let socketClosed = false
        const markClosed = () => {
          if (socketClosed) return
          socketClosed = true
          resolveClosed()
        }
        onAbort = () => {
          markClosed()
          void client?.close().catch(() => {})
        }
        offClose = client.onClose(markClosed)
        if (signal.aborted) {
          onAbort()
          break
        }
        signal.addEventListener('abort', onAbort, { once: true })

        let catchingUp = true
        let activeBoot = ''
        const bufferedLive: NoticeEntry[] = []

        let bgTeam: TeamState | null = null
        let bgRevision = -1
        let bgLiveKey: string | undefined
        let statePolling = false
        let statePollAgain = false

        const pushBgLiveActivity = (force = false): Promise<void> => enqueueBgLive(async () => {
          if (signal.aborted || socketClosed) return
          const latestPrefs = readNotifyPrefsFromRecord(await readPrefs().catch(() => ({} as Record<string, string>)))
          if (signal.aborted || socketClosed) return
          if (!latestPrefs.enabled || !latestPrefs.liveActivity) {
            if (bgLivePosted) {
              bgLivePosted = false
              bgLastLiveJson = null
              bgLiveSnapshot = emptyLiveActivitySnapshot()
              await clearNativeLiveActivity().catch(() => {})
            }
            return
          }
          const result = reduceLiveActivity(bgTeam, {
            hostId: computer.hostDeviceId,
            prefs: latestPrefs,
            locale: resolvedLang(),
            isForeground: false,
            activeChat: null,
            prevSnapshot: bgLiveSnapshot,
            nowMs: Date.now(),
          })
          bgLiveSnapshot = result.nextSnapshot
          if (liveSettleTimer !== null) {
            clearTimeout(liveSettleTimer)
            liveSettleTimer = null
          }
          if (result.settleDelayMs !== undefined && result.settleDelayMs > 0) {
            liveSettleTimer = setTimeout(() => {
              liveSettleTimer = null
              void pushBgLiveActivity()
            }, result.settleDelayMs + 50)
          }
          const nextJson = JSON.stringify(result.payload)
          if (!force && nextJson === bgLastLiveJson) return
          bgLastLiveJson = nextJson
          bgLivePosted = result.payload.active
          const outgoing = force ? { ...result.payload, forceRefresh: true } : result.payload
          await updateNativeLiveActivity(outgoing).catch(() => {})
        })

        const pollBgState = async (): Promise<void> => {
          const activeClient = client
          if (signal.aborted || socketClosed || activeClient === undefined) return
          if (statePolling) {
            statePollAgain = true
            return
          }
          statePolling = true
          try {
            const latestPrefs = readNotifyPrefsFromRecord(await readPrefs().catch(() => ({} as Record<string, string>)))
            if (signal.aborted || socketClosed || !latestPrefs.enabled || !latestPrefs.liveActivity) {
              if (!latestPrefs.enabled || !latestPrefs.liveActivity) {
                await pushBgLiveActivity()
              }
              return
            }
            const next = await callBot<TeamState>(activeClient, 'state', {
              since: bgRevision,
              avatars: 'ref',
              live: bgLiveKey,
            }).catch(() => null)
            if (signal.aborted || socketClosed || next === null || typeof next !== 'object') return
            if (!Array.isArray(next.bots) && next.unchanged !== true) return
            if (typeof next.revision === 'number' && next.revision >= bgRevision) {
              bgRevision = next.revision
            }
            if (typeof next.liveKey === 'string') bgLiveKey = next.liveKey
            bgTeam = mergeTeamState(bgTeam, next)
            await pushBgLiveActivity()
          } finally {
            statePolling = false
            if (statePollAgain && !signal.aborted && !socketClosed) {
              statePollAgain = false
              void pollBgState()
            }
          }
        }

        const scheduleBgStatePoll = (delayMs = BG_LIVE_DEBOUNCE_MS) => {
          if (signal.aborted || socketClosed) return
          if (livePollTimer !== null) return
          livePollTimer = setTimeout(() => {
            livePollTimer = null
            void pollBgState()
          }, delayMs)
        }

        const deliverLive = (entry: NoticeEntry) => {
          if (!cursor.acceptLive(activeBoot, entry)) return
          void deliverSystemNotice(entry, {
            hostId: computer.hostDeviceId,
            hostName: computer.name,
            boot: activeBoot,
            appActive: false,
            dedupe: true,
          })
        }

        offEvent = client.onEvent(({ event, data }: { event: string; data: unknown }) => {
          if (signal.aborted || socketClosed) return
          if (event === 'live' || event === 'revision') {
            if (!catchingUp) scheduleBgStatePoll()
            return
          }
          if (event !== 'notice') return
          const entry = data as NoticeEntry
          if (catchingUp) {
            bufferedLive.push(entry)
            return
          }
          deliverLive(entry)
        })

        const hello = await callBot<{ api: number | null; boot: string; seq: number }>(client, 'hello', {})
        if (signal.aborted || hello.api === null) break
        if (!socketClosed) {
          activeBoot = hello.boot
          await updateBackgroundStatusText(computer.name ? t('Connected to {name}', { name: computer.name }) : t('Connected'))
          if (signal.aborted) break
        }

        if (!socketClosed) {
          if (saved === null) {
            cursor.connect(hello)
            await saveNoticeCursor(computer.hostDeviceId, hello.boot, hello.seq)
            while (bufferedLive.length > 0 && !signal.aborted) {
              const entry = bufferedLive.shift()!
              if (!cursor.acceptLive(activeBoot, entry)) continue
              await deliverSystemNotice(entry, {
                hostId: computer.hostDeviceId,
                hostName: computer.name,
                boot: activeBoot,
                appActive: false,
                dedupe: true,
              })
            }
            catchingUp = false
          } else {
            const answer = await callBot<NoticeCursorAnswer>(client, 'notices', { boot: saved.boot, since: saved.seq }).catch(() => null)
            if (answer !== null && !signal.aborted) {
              const { sameBoot } = cursor.connect(hello)
              const nextBoot = typeof answer.boot === 'string' && answer.boot.length > 0 ? answer.boot : hello.boot
              activeBoot = nextBoot
              const list = Array.isArray(answer.notices) ? (answer.notices as NoticeEntry[]) : []
              let completedBatch = true
              for (const entry of list) {
                if (signal.aborted) {
                  completedBatch = false
                  break
                }
                await deliverSystemNotice(entry, {
                  hostId: computer.hostDeviceId,
                  hostName: computer.name,
                  boot: nextBoot,
                  appActive: false,
                  dedupe: true,
                })
              }
              if (completedBatch && !signal.aborted) {
                cursor.acceptCatchUp(hello.boot, sameBoot, answer)
                const finalSeq = typeof answer.seq === 'number' ? answer.seq : hello.seq
                await saveNoticeCursor(computer.hostDeviceId, nextBoot, finalSeq)
                while (bufferedLive.length > 0 && !signal.aborted) {
                  const entry = bufferedLive.shift()!
                  if (!cursor.acceptLive(activeBoot, entry)) continue
                  await deliverSystemNotice(entry, {
                    hostId: computer.hostDeviceId,
                    hostName: computer.name,
                    boot: activeBoot,
                    appActive: false,
                    dedupe: true,
                  })
                }
                catchingUp = false
              }
            }
          }

          if (!signal.aborted && !socketClosed && !catchingUp) {
            if (prefs.liveActivity) {
              void pollBgState()
            }
            await closed
          }
        }
      } catch (failure) {
        if (signal.aborted) break
        if ((failure as { code?: unknown })?.code === 'ANDROID_RELAY_TLS_REQUIRED') {
          break
        }
        const isDsh = isDshComputer(computer)
        const hasCloudSession = isDsh ? false : (await loadCloudSession().catch(() => null)) !== null
        if (isBackgroundAuthStopError(failure, { isDsh, hasCloudSession })) {
          break
        }
        /* backoff before retry */
      } finally {
        clearLiveTimers()
        if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
        offClose?.()
        offEvent?.()
        await client?.close().catch(() => {})
        await bgLiveQueue
      }

      if (signal.aborted) break
      await updateBackgroundStatusText(t('Reconnecting…'))
      if (signal.aborted) break
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer)
          signal.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, 5_000)
        signal.addEventListener('abort', done, { once: true })
      })
    }
  } finally {
    // Clear live island if keepalive exited permanently (e.g. disabled or unpaired),
    // but leave it intact when handing off to the foreground UI.
    await enqueueBgLive(async () => {
      if (bgLivePosted && !isForegroundLinkOnline() && AppState.currentState !== 'active') {
        bgLivePosted = false
        bgLastLiveJson = null
        bgLiveSnapshot = emptyLiveActivitySnapshot()
        await clearNativeLiveActivity().catch(() => {})
      }
    })
    if (keepaliveAbort === controller) keepaliveAbort = null
  }
}

export async function runBackgroundTask(params: BackgroundTaskParams = {}): Promise<void> {
  if (Platform.OS !== 'android') return
  ensureStopListener()
  await applyStoredLanguage()
  try {
    if (params.kind === 'push') {
      await handlePushWakeup(params.rawPayload)
    } else if (params.kind === 'keepalive') {
      await handleKeepalive()
    } else {
      await handlePeriodicSync()
    }
  } catch {
    // Background tasks must never crash the process.
  }
}
