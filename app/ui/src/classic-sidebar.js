// Classic Agent mode sidebar, session header, and blank-session hero for the desktop
// app's own interface (docs/plans/2026-11-21-own-frontend.md): a plain session list
// (create, rename, archive) sharing the exact same conversation view and workspace right panel.
import { createElement as h, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { FishLogo } from '../../../ds-bot/src/client/dsh-primitives.js'
import { FolderMenu } from '../../../ds-bot/src/client/folder-menu.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { ArchiveIcon, ChevronRightIcon, DotsIcon, FolderIcon, GlobeIcon, PencilIcon, PeopleIcon, PlusIcon, SidebarIcon, TerminalIcon } from '../../../ds-bot/src/client/icons.js'
import { useAutoHideScrollbar } from '../../../ds-bot/src/client/motion.js'
import { useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { relativeShort } from '../../../ds-bot/src/client/text.js'
import { activityTime } from '../../../ds-bot/src/shared/conversation-order.js'
import { BackgroundJobPanel, JOB_STATUS_LABELS, JobStopButton, jobStatusTone } from './background-job-panel.js'

const CLASSIC_BROWSER_OWNER = 'classic'

const sessionLabel = session => (!session.blank && session.title && session.title.trim() !== '' ? session.title : t('New session'))

function folderBaseName(cwd) {
  if (typeof cwd !== 'string') return ''
  const trimmed = cwd.trim().replace(/[\\/]+$/, '')
  if (trimmed === '') return ''
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

function canSwimOnHover(event) {
  if (event?.pointerType === 'touch') return false
  if (typeof document !== 'undefined') {
    const fx = document.body?.dataset?.btEffects
    if (fx === 'off' || fx === 'reduced') return false
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(hover: hover) and (prefers-reduced-motion: no-preference)').matches
  }
  return false
}

function ClassicSessionRow({ session, agent, actions, renaming, readOnly }) {
  const inputRef = useRef(null)
  const settledRef = useRef(false)
  useLayoutEffect(() => {
    if (!renaming) { settledRef.current = false; return }
    settledRef.current = false
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [renaming])

  if (renaming) {
    const initialTitle = session.blank ? '' : session.title
    const commit = (keep) => {
      if (settledRef.current) return
      settledRef.current = true
      const value = inputRef.current?.value ?? ''
      if (!keep || value.trim() === '' || value.trim() === initialTitle) {
        actions.endAgentRename?.()
        return
      }
      void (async () => {
        try {
          await actions.renameAgentSession(agent.id, session.id, value)
          actions.endAgentRename?.()
        } catch (error) {
          settledRef.current = false
          actions.reportError?.(error, 'agent-rename')
        }
      })()
    }
    return h('div', { className: 'dsb-classic-row dsb-classic-editing', role: 'listitem' },
      h('input', {
        ref: inputRef,
        className: 'bt-input dsb-classic-input',
        defaultValue: initialTitle,
        placeholder: t('New session'),
        'aria-label': t('Rename'),
        onKeyDown: (event) => {
          if (event.nativeEvent?.isComposing) return
          if (event.key === 'Enter') commit(true)
          else if (event.key === 'Escape') {
            event.stopPropagation()
            commit(false)
          }
        },
        onBlur: () => commit(true),
      }))
  }

  return h('div', {
    className: 'dsb-classic-row',
    role: 'listitem',
    'data-active': session.active ? '' : undefined,
    'data-has-actions': !readOnly ? '' : undefined,
    'data-session-id': session.id,
  },
  h('button', {
    type: 'button',
    className: 'dsb-classic-btn',
    'aria-current': session.active ? 'page' : undefined,
    onClick: () => actions.openAgentSession(session.id),
    onContextMenu: (event) => {
      event.preventDefault()
      event.stopPropagation()
      actions.openMenu?.({ kind: 'agent-session', id: session.id, agentId: agent.id, x: event.clientX, y: event.clientY })
    },
  },
  session.running ? h('span', { className: 'dsb-classic-dot', 'aria-hidden': true }) : null,
  h('span', { className: 'dsb-classic-title' }, sessionLabel(session)),
  session.at > 0 ? h('span', { className: 'dsb-classic-time' }, relativeShort(session.at)) : null),
  !readOnly ? h('div', { className: 'dsb-classic-acts' },
    h('button', {
      type: 'button',
      className: 'bt-icon-btn dsb-classic-act',
      'aria-label': t('Rename'),
      title: t('Rename'),
      onClick: (event) => {
        event.stopPropagation()
        actions.beginAgentRename?.(session.id)
      },
    }, h(PencilIcon)),
    h('button', {
      type: 'button',
      className: 'bt-icon-btn dsb-classic-act',
      'aria-label': t('Archive'),
      title: t('Archive'),
      onClick: (event) => {
        event.stopPropagation()
        void actions.archiveAgentSession(agent.id, session.id).catch(error => actions.reportError?.(error, 'agent-archive'))
      },
    }, h(ArchiveIcon))) : null)
}

export function ClassicSidebar({ useRoster, useSessions, useSessionStatus, useUi, actions, wide, pluginRows }) {
  const roster = useRoster(value => value)
  const agent = (roster.agents ?? [])[0] ?? null
  const readOnly = Boolean(roster.readOnly)
  const renaming = useUi(value => value.renameAgent)

  const sessionIds = agent?.sessions ?? []
  const infoKey = useSessions(list => JSON.stringify(sessionIds.map((id, order) => {
    const row = list.byId[id]
    const blank = row?.blank === true
    return {
      id,
      order,
      blank,
      title: blank ? '' : (row?.displayTitle || row?.title || ''),
      at: activityTime(row?.updatedAt),
      running: row?.running === true,
      active: (row?.retainedBy?.mainView ?? 0) > 0,
    }
  }).sort((a, b) => (b.at - a.at) || (b.order - a.order))))

  const statusKey = useSessionStatus(map => JSON.stringify(sessionIds.map(id => ({
    id,
    running: map.get(id)?.running === true,
  }))))

  const sessions = useMemo(() => {
    const statuses = Object.fromEntries(JSON.parse(statusKey).map(entry => [entry.id, entry]))
    return JSON.parse(infoKey).map(entry => ({
      ...entry,
      running: statuses[entry.id]?.running ?? entry.running,
    }))
  }, [infoKey, statusKey])

  const createSession = () => {
    if (readOnly) return
    const promise = agent
      ? actions.newAgentSession(agent.id)
      : actions.addAgent()
    void Promise.resolve(promise).catch(error => actions.reportError?.(error, 'agent-session'))
  }

  const onListScroll = useAutoHideScrollbar()

  if (!wide) {
    return h('div', { className: 'dsb-classic-rail', 'data-classic-sidebar': 'rail' },
      h('button', {
        type: 'button',
        className: 'bt-round dsb-classic-rail-btn',
        disabled: readOnly,
        'aria-label': t('New session'),
        title: t('New session'),
        onClick: createSession,
      }, h(PlusIcon)))
  }

  return h('div', { className: 'dsb-classic-side', 'data-classic-sidebar': 'wide' },
    h('div', { className: 'dsb-classic-head' },
      h('span', { className: 'dsb-classic-brand' },
        h('span', { className: 'dsb-classic-brand-logo', 'aria-hidden': true }, h(FishLogo, { size: 22 })),
        h('span', { className: 'dsb-classic-brand-name' }, 'DSH Agent')),
      h('button', {
        type: 'button',
        className: 'bt-round dsb-classic-collapse',
        'aria-label': t('Collapse sidebar'),
        title: t('Collapse sidebar'),
        onClick: () => actions.toggleSidebar?.(),
      }, h(SidebarIcon))),
    readOnly ? h('div', { className: 'bt-hint bt-read-only dsb-classic-read-only', role: 'status' }, hostText(roster.readOnly)) : null,
    h('button', {
      type: 'button',
      className: 'dsb-classic-new',
      disabled: readOnly,
      onClick: createSession,
    },
    h('span', { className: 'dsb-classic-new-ico', 'aria-hidden': true }, h(PlusIcon)),
    h('span', { className: 'dsb-classic-new-label' }, t('New session'))),
    h('div', { className: 'dsb-classic-list', role: 'list', 'aria-label': t('Classic Agent mode'), onScroll: onListScroll },
      pluginRows,
      sessions.length === 0
        ? h('div', { className: 'dsb-classic-empty' },
          h('span', { className: 'dsb-classic-empty-mark', 'aria-hidden': true }, h(FishLogo, { size: 28 })),
          h('span', { className: 'dsb-classic-empty-text' }, t('No messages yet')))
        : sessions.map(session => h(ClassicSessionRow, {
          key: session.id,
          session,
          agent,
          actions,
          renaming: renaming === session.id,
          readOnly,
        }))))
}

const NO_STATUS_MAP = new Map()
const NO_UI_STATE = {}
const EMPTY_LIST = []
const NO_ROSTER_STATE = { browser: true }
const useNoStatus = selector => selector(NO_STATUS_MAP)
const useNoUi = selector => selector(NO_UI_STATE)
const useNoRoster = selector => selector(NO_ROSTER_STATE)

function subagentModeText(mode) {
  if (mode === 'continuable') return t('Continuable')
  if (mode === 'one-shot' || mode === 'one_shot') return t('One-shot')
  if (mode === 'external') return t('External')
  return ''
}

function usePopoverDismiss(open, rootRef, close) {
  useEscape(close, open, { priority: 25 })
  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined
    const onDown = (event) => {
      if (rootRef.current && event.target && rootRef.current.contains(event.target)) return
      close()
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open, rootRef, close])
}

function ClassicSubagentMenu({ sessionId, catalog, useSessionStatus, onOpenSubagent }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef(null)
  const close = useCallback(() => setOpen(false), [])
  usePopoverDismiss(open, rootRef, close)

  const items = Array.isArray(catalog) ? catalog : EMPTY_LIST
  const childIds = useMemo(() => items.map(item => item.childSessionId), [items])
  const runningKey = (useSessionStatus ?? useNoStatus)(map => JSON.stringify(
    childIds.map(id => [id, map.get(id)?.running === true]),
  ))
  const runningById = useMemo(() => new Map(JSON.parse(runningKey)), [runningKey])

  if (items.length === 0) return null
  const runningCount = items.filter(item => runningById.get(item.childSessionId) === true).length

  return h('div', { ref: rootRef, className: 'dsb-classic-pop-wrap' },
    h('button', {
      type: 'button',
      className: 'dsb-classic-bar-pill',
      'data-classic-subagents': '',
      'data-active': runningCount > 0 ? '' : undefined,
      'aria-haspopup': 'menu',
      'aria-expanded': open,
      'aria-label': t('Subagents'),
      title: t('Subagents'),
      onClick: () => setOpen(v => !v),
    },
    h(PeopleIcon),
    h('span', { className: 'dsb-classic-pill-count' }, String(items.length)),
    runningCount > 0 ? h('span', { className: 'dsb-classic-bar-dot', 'aria-hidden': true }) : null),
    open ? h('div', { className: 'dsb-classic-popover', role: 'menu', 'aria-label': t('Subagents') },
      h('div', { className: 'dsb-classic-pop-head' }, t('Subagents')),
      h('div', { className: 'dsb-classic-pop-list' },
        items.map((item) => {
          const isRunning = runningById.get(item.childSessionId) === true
          const label = item.label || item.name || item.childSessionId
          const modeLabel = subagentModeText(item.mode)
          const clickable = item.mode !== 'external' && typeof onOpenSubagent === 'function'
          return h('button', {
            key: item.childSessionId,
            type: 'button',
            role: 'menuitem',
            className: 'dsb-classic-pop-row',
            disabled: !clickable,
            onClick: () => {
              if (!clickable) return
              onOpenSubagent({
                sessionId: item.childSessionId,
                parentSessionId: sessionId,
                mode: item.mode || 'unknown',
                label,
                name: item.name || '',
              })
              setOpen(false)
            },
          },
          h('span', { className: 'dsb-classic-pop-title', title: label }, label),
          h('span', { className: 'dsb-classic-pop-meta' },
            isRunning
              ? h('span', { className: 'dsb-tool-pill', 'data-tone': 'ok' }, t('Running'))
              : h('span', { className: 'dsb-tool-pill' }, t('Completed')),
            modeLabel ? h('span', { className: 'dsb-tool-pill' }, modeLabel) : null))
        }))) : null)
}

export function ClassicJobsMenu({ sessionId, feed, readOnly }) {
  const [open, setOpen] = useState(false)
  const [jobs, setJobs] = useState(EMPTY_LIST)
  const [previewId, setPreviewId] = useState(null)
  const rootRef = useRef(null)
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)
  const activeSessionRef = useRef(sessionId)
  activeSessionRef.current = sessionId
  const refreshRef = useRef(null)
  const close = useCallback(() => setOpen(false), [])
  usePopoverDismiss(open, rootRef, close)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestSeqRef.current += 1
    }
  }, [])

  const refresh = useCallback(async () => {
    const seq = ++requestSeqRef.current
    if (!sessionId) { setJobs(EMPTY_LIST); return }
    const isCurrent = () => (
      mountedRef.current
      && seq === requestSeqRef.current
      && activeSessionRef.current === sessionId
    )
    try {
      const res = await call('job-list', { sessionId })
      if (!isCurrent()) return
      setJobs(Array.isArray(res?.jobs) ? res.jobs : EMPTY_LIST)
    } catch {
      if (!isCurrent()) return
      setJobs(EMPTY_LIST)
    }
  }, [sessionId])
  refreshRef.current = refresh

  useEffect(() => {
    requestSeqRef.current += 1
    setPreviewId(null)
    setJobs(EMPTY_LIST)
    if (!sessionId) return undefined
    void refreshRef.current?.()
    return undefined
  }, [sessionId])

  useEffect(() => {
    if (!sessionId || !feed || typeof feed.on !== 'function') return undefined
    return feed.on((event, data) => {
      if (event !== 'jobs') return
      if (data?.sessionId && data.sessionId !== sessionId) return
      void refreshRef.current?.()
    })
  }, [sessionId, feed])

  useEffect(() => {
    if (open) void refreshRef.current?.()
  }, [open])

  if (jobs.length === 0) return null
  const runningCount = jobs.filter(item => item?.status === 'running' || item?.status === 'stopping').length

  return h('div', { ref: rootRef, className: 'dsb-classic-pop-wrap' },
    h('button', {
      type: 'button',
      className: 'dsb-classic-bar-pill',
      'data-classic-jobs': '',
      'data-active': runningCount > 0 ? '' : undefined,
      'aria-haspopup': 'dialog',
      'aria-expanded': open,
      'aria-label': t('Background jobs'),
      title: t('Background jobs'),
      onClick: () => setOpen(v => !v),
    },
    h(TerminalIcon),
    h('span', { className: 'dsb-classic-pill-count' }, String(runningCount > 0 ? runningCount : jobs.length)),
    runningCount > 0 ? h('span', { className: 'dsb-classic-bar-dot', 'aria-hidden': true }) : null),
    open ? h('div', { className: 'dsb-classic-popover dsb-classic-jobs-pop', role: 'region', 'aria-label': t('Background jobs') },
      h('div', { className: 'dsb-classic-pop-head' },
        h('span', null, t('Background jobs')),
        runningCount > 0 ? h('span', { className: 'dsb-tool-pill', 'data-tone': 'warn' }, t('{count} running', { count: runningCount })) : null),
      h('div', { className: 'dsb-classic-pop-list' },
        jobs.map((item) => {
          const isOpen = previewId === item.id
          return h('div', { key: item.id, className: 'dsb-classic-job-item' },
            h('div', { className: 'dsb-classic-job-head' },
              h('button', {
                type: 'button',
                className: 'dsb-classic-job-toggle',
                'aria-expanded': isOpen,
                onClick: () => setPreviewId(cur => (cur === item.id ? null : item.id)),
              },
              h('span', { className: 'dsb-classic-job-chev', 'data-open': isOpen ? '' : undefined, 'aria-hidden': true }, h(ChevronRightIcon)),
              h('span', { className: 'dsb-classic-pop-title', title: item.label || item.id }, item.label || item.id)),
              h('span', { className: 'dsb-tool-pill', 'data-tone': jobStatusTone(item.status) }, t(JOB_STATUS_LABELS[item.status] ?? item.status)),
              item.status === 'running' && !readOnly
                ? h(JobStopButton, { sessionId, jobId: item.id, onStopped: () => { void refresh() } })
                : null),
            isOpen ? h('div', { className: 'dsb-classic-job-body' },
              h(BackgroundJobPanel, { sessionId, jobId: item.id, feed, readOnly, initialStatus: item.status })) : null)
        }))) : null)
}

export function ClassicHeader({
  sessionId,
  agent,
  useSessions,
  useSessionStatus,
  useUi,
  useRoster,
  actions,
  readOnly = false,
  sidebarWide = true,
  subagentCatalog = EMPTY_LIST,
  onOpenSubagent = null,
  feed = null,
}) {
  const hasRow = useSessions(list => list.byId[sessionId] !== undefined)
  const title = useSessions((list) => {
    const row = list.byId[sessionId]
    if (!row || row.blank === true) return ''
    return row.displayTitle || row.title || ''
  })
  const blank = useSessions((list) => {
    const row = list.byId[sessionId]
    if (!row) return true
    if (row.blank !== true) return false
    const outline = row.projectionValues?.turnOutline
    return !Array.isArray(outline) || outline.length === 0
  })
  const running = (useSessionStatus ?? useNoStatus)(map => map.get(sessionId)?.running === true)
  const renaming = (useUi ?? useNoUi)(value => value.renameAgent === sessionId)
  const panelView = (useUi ?? useNoUi)(value => (value.details ? value.view : null))
  const browserEnabled = (useRoster ?? useNoRoster)(value => value.browser !== false)
  const moreRef = useRef(null)
  const inputRef = useRef(null)
  const settledRef = useRef(false)
  const inlineRename = renaming && !sidebarWide

  useLayoutEffect(() => {
    if (!inlineRename) { settledRef.current = false; return }
    settledRef.current = false
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [inlineRename])

  const named = !blank && title.trim() !== ''
  const label = named ? title : t('New session')
  const showActions = !readOnly && Boolean(agent) && hasRow && !blank
  const canToggleRightPanel = typeof actions?.toggleRightPanel === 'function' || typeof actions?.openFiles === 'function'
  const canToggleBrowser = browserEnabled && (typeof actions?.toggleBrowser === 'function' || typeof actions?.openBrowser === 'function')

  const rightControls = (canToggleRightPanel || canToggleBrowser)
    ? h('div', { className: 'dsb-classic-bar-right' },
      canToggleBrowser ? h('button', {
        type: 'button',
        className: 'bt-icon-btn dsb-classic-bar-tool',
        'aria-label': t('Toggle Bot browser'),
        'aria-pressed': panelView === 'browser',
        title: t('Toggle Bot browser'),
        onClick: () => {
          if (typeof actions.toggleBrowser === 'function') actions.toggleBrowser(CLASSIC_BROWSER_OWNER)
          else actions.openBrowser?.(CLASSIC_BROWSER_OWNER)
        },
      }, h(GlobeIcon)) : null,
      canToggleRightPanel ? h('button', {
        type: 'button',
        className: 'bt-icon-btn dsb-classic-bar-tool',
        'aria-label': t('Toggle right panel'),
        'aria-pressed': panelView === 'workspace',
        title: t('Toggle right panel'),
        onClick: () => {
          if (typeof actions.toggleRightPanel === 'function') actions.toggleRightPanel()
          else actions.openFiles?.()
        },
      }, h(FolderIcon)) : null)
    : null

  if (inlineRename && agent) {
    const commit = (keep) => {
      if (settledRef.current) return
      settledRef.current = true
      const value = inputRef.current?.value ?? ''
      if (!keep || value.trim() === '' || value.trim() === title) {
        actions.endAgentRename?.()
        return
      }
      void (async () => {
        try {
          await actions.renameAgentSession(agent.id, sessionId, value)
          actions.endAgentRename?.()
        } catch (error) {
          settledRef.current = false
          actions.reportError?.(error, 'agent-rename')
        }
      })()
    }
    return h('header', { className: 'dsb-classic-bar dsb-classic-bar-editing' },
      h('div', { className: 'dsb-classic-bar-edit' },
        h('input', {
          ref: inputRef,
          className: 'bt-input dsb-classic-bar-input',
          defaultValue: title,
          placeholder: t('New session'),
          'aria-label': t('Rename'),
          onKeyDown: (event) => {
            if (event.nativeEvent?.isComposing) return
            if (event.key === 'Enter') commit(true)
            else if (event.key === 'Escape') {
              event.stopPropagation()
              commit(false)
            }
          },
          onBlur: () => commit(true),
        })),
      rightControls)
  }

  const openActionsMenu = (event) => {
    event.stopPropagation()
    const rect = moreRef.current?.getBoundingClientRect?.()
    const x = rect ? Math.round(rect.left) : event.clientX
    const y = rect ? Math.round(rect.bottom + 6) : event.clientY
    actions.openMenu?.({ kind: 'agent-session', id: sessionId, agentId: agent.id, x, y })
  }

  if (blank) {
    return h('header', { className: 'dsb-classic-bar', 'data-blank': '' }, rightControls)
  }

  return h('header', {
    className: 'dsb-classic-bar',
    'data-has-actions': showActions ? '' : undefined,
  },
  h('div', { className: 'dsb-classic-bar-center' },
    h('span', { className: 'dsb-classic-bar-title', title: label }, label),
    running ? h('span', { className: 'dsb-classic-bar-dot', 'aria-hidden': true }) : null,
    showActions ? h('button', {
      ref: moreRef,
      type: 'button',
      className: 'dsb-classic-bar-more',
      'aria-label': t('Session actions'),
      'aria-haspopup': 'menu',
      title: t('Session actions'),
      onClick: openActionsMenu,
    }, h(DotsIcon)) : null),
  h('div', { className: 'dsb-classic-bar-tools' },
    h(ClassicSubagentMenu, { sessionId, catalog: subagentCatalog, useSessionStatus, onOpenSubagent }),
    h(ClassicJobsMenu, { sessionId, feed, readOnly }),
    rightControls))
}


const HERO_SWIM_UP_PATH = 'M22.403 0.567C22.145 0.477 22.068 0.718 21.939 0.85C21.895 0.893 21.86 0.947 21.824 0.997C21.515 1.421 21.13 1.721 20.591 1.77C19.829 1.867 19.221 2.244 18.712 2.958C18.535 2.227 18.116 1.839 17.516 1.626C17.203 1.506 16.887 1.379 16.663 1.064C16.508 0.839 16.462 0.581 16.383 0.329C16.332 0.176 16.283 0.02 16.121 -0.002C15.944 -0.029 15.875 0.133 15.805 0.269C15.52 0.822 15.408 1.43 15.42 2.046C15.449 3.432 16.031 4.532 17.202 5.274C17.337 5.356 17.374 5.445 17.335 5.582C17.261 5.862 17.169 6.134 17.086 6.413C17.032 6.59 16.952 6.63 16.764 6.558C16.118 6.301 15.562 5.909 15.074 5.433C14.248 4.633 13.5 3.751 12.568 3.06C12.349 2.898 12.13 2.748 11.903 2.605C10.952 1.682 12.028 0.923 12.277 0.833C12.537 0.739 12.367 0.416 11.526 0.42C10.684 0.424 9.914 0.706 8.933 1.081C8.789 1.138 8.638 1.179 8.484 1.213C7.593 1.044 6.668 1.006 5.702 1.115C3.883 1.318 2.43 2.178 1.362 3.646C0.079 5.41 -0.223 7.415 0.147 9.506C0.535 11.71 1.66 13.535 3.389 14.962C5.181 16.441 7.246 17.166 9.601 17.027C11.032 16.944 12.624 16.753 14.421 15.232C14.874 15.458 15.35 15.548 16.138 15.615C16.746 15.672 17.331 15.585 17.784 15.491C18.493 15.341 18.444 14.684 18.188 14.564C16.108 13.595 16.565 13.989 16.15 13.67C17.206 12.42 18.82 10.198 19.363 7.086C19.421 6.709 19.484 6.171 19.469 5.866C19.458 5.681 19.493 5.604 19.681 5.556C20.199 5.412 20.691 5.172 21.125 4.806C22.366 3.824 22.758 2.554 22.708 1.1C22.7 0.878 22.649 0.654 22.403 0.567ZM11.175 14.451C9.159 12.726 8.182 12.088 7.778 12.067C7.401 12.047 7.469 12.505 7.552 12.807C7.639 13.103 7.752 13.313 7.91 13.581C8.02 13.758 8.095 14.01 7.801 14.16C7.152 14.487 6.023 13.806 5.97 13.772C4.657 12.85 3.559 11.766 2.785 10.369C2.037 9.025 1.603 7.583 1.532 6.044C1.513 5.672 1.622 5.541 1.992 5.473C2.479 5.383 2.981 5.364 3.468 5.436C5.525 5.736 7.276 6.675 8.744 8.323C9.582 9.299 10.216 10.425 10.869 11.496C11.563 12.592 12.31 13.603 13.262 14.414C13.598 14.696 13.866 14.91 14.123 15.068C13.349 15.154 12.058 15.167 11.175 14.452L11.175 14.451ZM12.141 8.26C12.141 8.095 12.273 7.963 12.439 7.963C12.476 7.963 12.511 7.971 12.541 7.982C12.582 7.997 12.62 8.019 12.65 8.053C12.704 8.106 12.733 8.181 12.733 8.26C12.733 8.425 12.601 8.556 12.435 8.556C12.27 8.556 12.141 8.425 12.141 8.26ZM15.142 9.799C14.949 9.878 14.757 9.945 14.572 9.953C14.284 9.968 13.972 9.851 13.802 9.709C13.537 9.487 13.348 9.363 13.27 8.977C13.236 8.812 13.255 8.556 13.284 8.41C13.352 8.094 13.277 7.892 13.055 7.708C12.873 7.558 12.643 7.516 12.39 7.516C12.296 7.516 12.209 7.475 12.145 7.441C12.039 7.389 11.952 7.257 12.035 7.096C12.062 7.043 12.19 6.916 12.22 6.893C12.563 6.698 12.96 6.762 13.326 6.908C13.665 7.047 13.922 7.302 14.292 7.663C14.669 8.098 14.738 8.218 14.953 8.545C15.123 8.801 15.277 9.063 15.383 9.364C15.447 9.551 15.364 9.705 15.142 9.799Z'
const HERO_SWIM_DOWN_PATH = 'M23.271 2.216C23.039 2.071 22.91 2.287 22.755 2.388C22.703 2.42 22.656 2.464 22.61 2.505C22.214 2.848 21.771 3.054 21.225 2.956C20.412 2.784 19.68 2.919 19.005 3.435C18.92 2.663 18.493 2.157 17.808 1.798C17.446 1.621 17.08 1.449 16.83 1.111C16.656 0.872 16.611 0.612 16.524 0.354C16.469 0.198 16.414 0.039 16.223 0.009C16.017 -0.024 15.936 0.137 15.856 0.271C15.539 0.822 15.418 1.43 15.429 2.046C15.454 3.432 16.041 4.538 17.196 5.36C17.325 5.456 17.356 5.547 17.312 5.674C17.229 5.936 17.134 6.191 17.051 6.454C16.999 6.623 16.921 6.659 16.738 6.58C16.107 6.306 15.56 5.909 15.074 5.433C14.248 4.633 13.5 3.751 12.568 3.06C12.349 2.898 12.13 2.748 11.903 2.605C10.952 1.682 12.028 0.923 12.277 0.833C12.537 0.739 12.367 0.416 11.526 0.42C10.684 0.424 9.914 0.706 8.933 1.081C8.789 1.138 8.638 1.179 8.484 1.213C7.593 1.044 6.668 1.006 5.702 1.115C3.883 1.318 2.43 2.178 1.362 3.646C0.079 5.41 -0.223 7.415 0.147 9.506C0.535 11.71 1.66 13.535 3.389 14.962C5.181 16.441 7.246 17.166 9.601 17.027C11.032 16.944 12.624 16.753 14.421 15.232C14.874 15.458 15.35 15.548 16.138 15.615C16.746 15.672 17.331 15.585 17.784 15.491C18.493 15.341 18.444 14.684 18.188 14.564C16.108 13.595 16.565 13.989 16.15 13.67C17.206 12.42 18.82 10.198 19.278 7.246C19.318 6.948 19.375 6.534 19.371 6.293C19.371 6.145 19.411 6.092 19.597 6.098C20.113 6.109 20.619 6.051 21.096 5.891C22.503 5.375 23.169 4.232 23.448 2.804C23.49 2.586 23.491 2.356 23.271 2.216ZM11.175 14.49C9.159 13.005 8.182 12.567 7.778 12.621C7.401 12.673 7.469 13.087 7.552 13.354C7.639 13.619 7.752 13.797 7.91 14.024C8.02 14.175 8.095 14.406 7.801 14.609C7.152 15.063 6.023 14.63 5.97 14.609C4.657 13.941 3.559 12.965 2.785 11.569C2.037 10.225 1.603 8.783 1.532 7.244C1.513 6.872 1.622 6.741 1.992 6.673C2.479 6.583 2.981 6.564 3.468 6.636C5.525 6.936 7.276 7.843 8.744 9.163C9.582 9.888 10.216 10.783 10.869 11.679C11.563 12.659 12.31 13.617 13.262 14.415C13.598 14.696 13.866 14.91 14.123 15.068C13.349 15.155 12.058 15.177 11.175 14.491L11.175 14.49ZM12.141 8.26C12.141 8.095 12.273 7.963 12.439 7.963C12.476 7.963 12.511 7.971 12.541 7.982C12.582 7.997 12.62 8.019 12.65 8.053C12.704 8.106 12.733 8.181 12.733 8.26C12.733 8.425 12.601 8.556 12.435 8.556C12.27 8.556 12.141 8.425 12.141 8.26ZM15.142 9.799C14.949 9.878 14.757 9.945 14.572 9.953C14.284 9.968 13.972 9.851 13.802 9.709C13.537 9.487 13.348 9.363 13.27 8.977C13.236 8.812 13.255 8.556 13.284 8.41C13.352 8.094 13.277 7.892 13.055 7.708C12.873 7.558 12.643 7.516 12.39 7.516C12.296 7.516 12.209 7.475 12.145 7.441C12.039 7.389 11.952 7.257 12.035 7.096C12.062 7.043 12.19 6.916 12.22 6.893C12.563 6.698 12.96 6.762 13.326 6.908C13.665 7.047 13.922 7.302 14.292 7.663C14.669 8.098 14.738 8.218 14.953 8.545C15.123 8.801 15.277 9.063 15.383 9.364C15.447 9.551 15.364 9.705 15.142 9.799Z'
const HERO_SWIM_PATHS = [HERO_SWIM_UP_PATH, HERO_SWIM_DOWN_PATH]

export function AgentEmptyHero({ cwd, sessionId = null, actions, readOnly = false, noSession = false }) {
  const [hovering, setHovering] = useState(false)
  const folderName = folderBaseName(cwd)
  const canOpenFiles = typeof actions?.openFiles === 'function'
  const canSwitchFolder = !readOnly && !noSession
    && typeof actions?.setClassicWorkDir === 'function'
    && typeof actions?.folders === 'function'
  const runFolder = promise => Promise.resolve(promise).catch(error => actions?.reportError?.(error, 'folder'))

  return h('div', { className: 'dsb-agent-hero', 'data-agent-hero': '' },
    h('div', { className: 'dsb-agent-hero-head' },
      h('span', {
        className: 'dsb-agent-hero-hitbox',
        'aria-hidden': true,
        onPointerEnter: (event) => {
          if (canSwimOnHover(event)) setHovering(true)
        },
        onPointerLeave: () => setHovering(false),
      }, h(FishLogo, { size: 36, className: 'dsb-agent-hero-fish', swim: hovering, swimPaths: HERO_SWIM_PATHS })),
      h('h1', { className: 'dsb-agent-hero-title' }, 'DSH Agent')),
    noSession
      ? h('button', {
        type: 'button',
        className: 'bt-soft dsb-agent-hero-cta',
        disabled: readOnly,
        onClick: () => {
          void Promise.resolve(actions?.createClassicSession?.()).catch(error => actions?.reportError?.(error, 'agent-session'))
        },
      }, h(PlusIcon), h('span', null, t('New session')))
      : canSwitchFolder
        ? h('div', { className: 'dsb-agent-hero-folder-bar' },
          h(FolderMenu, {
            value: cwd || undefined,
            multiple: false,
            actions,
            run: runFolder,
            disabled: readOnly,
            onPick: path => runFolder(actions.setClassicWorkDir(sessionId, path)),
          }),
          canOpenFiles ? h('button', {
            type: 'button',
            className: 'bt-icon-btn dsb-agent-hero-files-btn',
            'aria-label': t('Files'),
            title: t('Files'),
            onClick: () => actions.openFiles(),
          }, h(FolderIcon)) : null)
        : folderName
          ? (canOpenFiles
              ? h('button', {
                type: 'button',
                className: 'dsb-agent-hero-folder',
                title: cwd,
                'aria-label': `${t('Working folder')}: ${folderName}`,
                onClick: () => actions.openFiles(),
              },
              h('span', { className: 'dsb-agent-hero-folder-ico', 'aria-hidden': true }, h(FolderIcon)),
              h('span', { className: 'dsb-agent-hero-folder-name' }, folderName))
              : h('span', { className: 'dsb-agent-hero-folder is-static', title: cwd },
                h('span', { className: 'dsb-agent-hero-folder-ico', 'aria-hidden': true }, h(FolderIcon)),
                h('span', { className: 'dsb-agent-hero-folder-name' }, folderName)))
          : null)
}
