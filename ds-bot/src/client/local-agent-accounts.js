// Accounts on the Local agents page: each CLI's Global login and its named
// accounts, plus the official sign-in the CLI itself runs. The host starts the
// CLI's own login flow and hands back a cleaned challenge (link, code, expiry);
// no token or raw callback ever reaches this page.
import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { AgentLogo, shortVersion } from './agent-cards.js'
import { CheckIcon, CopyIcon, DotsIcon } from './icons.js'
import { call } from './api.js'
import { copiedNow, copyCode, watchCopies } from './clipboard.js'
import { t } from './i18n.js'
import { Dialog } from './ui/dialog.js'
import { PopoverMenu, useAnchoredMenu } from './ui/popover.js'

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

// The host already checks the link; a second check here keeps a bad value from becoming an href.
export function safeAuthUrl(value) {
  try {
    const url = new URL(String(value))
    if (url.username !== '' || url.password !== '') return null
    if (url.protocol === 'https:') return url.href
    if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return url.href
  } catch {}
  return null
}

const norm = value => String(value ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-')
const SIGNED_IN = new Set(['signed-in', 'logged-in', 'ready'])
const SIGNED_OUT = new Set(['signed-out', 'not-signed-in', 'logged-out', 'needs-login', 'unauthenticated'])
const SIGNING_IN = new Set(['pending', 'signing-in', 'starting', 'waiting'])

// true, false, 'pending' or null (unknown). Unknown stays unknown, never "not signed in".
export function signedInOf(value) {
  if (value === true || value === false) return value
  const key = norm(value)
  if (SIGNED_IN.has(key)) return true
  if (SIGNED_OUT.has(key)) return false
  if (SIGNING_IN.has(key)) return 'pending'
  return null
}

export const routeOfAccount = account => account?.route
  ?? (account?.profileId ? `${account.baseRoute}@${account.profileId}` : account?.baseRoute)

const richOf = (accountsView) => {
  const list = Array.isArray(accountsView) ? accountsView : (accountsView?.accounts ?? [])
  const byRoute = new Map()
  for (const account of list) {
    const route = routeOfAccount(account)
    if (typeof route === 'string' && route !== '') byRoute.set(route, account)
  }
  return byRoute
}

const hasLogin = rich => Array.isArray(rich?.capabilities?.loginFlows) && rich.capabilities.loginFlows.length > 0

// The legacy `local-agents` view says what is installed and which profiles exist; the
// `local-agent-accounts` view adds sign-in state, plan, folders and use counts. Without the
// rich view the page still shows the legacy rows with the copy-command sign-in.
export function accountGroups(view, accountsView) {
  const rich = richOf(accountsView)
  const profiles = view?.profiles ?? []
  const groups = []
  const seen = new Set()
  const named = (profile, agentName) => {
    const extra = rich.get(profile.route)
    return {
      route: profile.route,
      isGlobal: false,
      title: profile.name,
      name: agentName,
      version: profile.version,
      configDir: extra?.configDir ?? profile.configDir ?? null,
      label: extra?.accountLabel ?? null,
      plan: extra?.plan ?? null,
      signIn: profile.signIn,
      signedIn: signedInOf(extra?.loginState ?? profile.signedIn),
      available: profile.available !== false,
      canLogin: hasLogin(extra),
      canLogout: extra?.capabilities?.logout === true,
      refs: extra?.refs ?? null,
      profile,
    }
  }
  for (const agent of view?.detected ?? []) {
    seen.add(agent.route)
    const extra = rich.get(agent.route)
    // The rich view says whether this CLI can take named accounts right now (a Grok that is too
    // old cannot); the legacy flag decides only when the host sent no rich view.
    const allowsNamed = extra?.capabilities?.namedAccounts
    groups.push({
      agent,
      installed: true,
      canAdd: typeof allowsNamed === 'boolean' ? allowsNamed : agent.supportsProfiles === true,
      accounts: [
        {
          route: agent.route,
          isGlobal: true,
          title: agent.name,
          name: agent.name,
          version: agent.version,
          path: agent.path,
          configDir: extra?.configDir ?? null,
          label: extra?.accountLabel ?? null,
          plan: extra?.plan ?? null,
          signIn: agent.signIn,
          signInCheckable: agent.signInCheckable,
          signedIn: signedInOf(extra?.loginState ?? agent.signedIn),
          available: true,
          canLogin: hasLogin(extra),
          canLogout: extra?.capabilities?.logout === true,
          refs: extra?.refs ?? null,
        },
        ...profiles.filter(profile => profile.baseRoute === agent.route).map(profile => named(profile, agent.name)),
      ],
    })
  }
  // A profile whose CLI is no longer installed still has to stay editable and removable.
  for (const profile of profiles) {
    if (seen.has(profile.baseRoute)) continue
    seen.add(profile.baseRoute)
    const name = String(profile.displayName ?? profile.name).replace(/\s*\([^)]*\)\s*$/u, '')
    groups.push({
      agent: { route: profile.baseRoute, name, supportsProfiles: false },
      installed: false,
      canAdd: false,
      accounts: profiles.filter(item => item.baseRoute === profile.baseRoute).map(item => named(item, name)),
    })
  }
  return groups
}

export function useCopySignIn(command) {
  const [note, setNote] = useState(null)
  const copy = () => {
    const done = copied => setNote({ copied, command })
    try {
      const writing = navigator.clipboard?.writeText(command)
      if (writing === undefined) { done(false); return }
      void Promise.resolve(writing).then(() => done(true), () => done(false))
    } catch {
      done(false)
    }
  }
  const message = note === null ? null : h('span', {
    className: note.copied ? 'bt-note bt-la-note' : 'bt-note bt-la-note bt-danger',
    role: note.copied ? 'status' : 'alert',
  }, note.copied
    ? t('Sign-in command copied. Run it in a terminal: {command}', { command: note.command })
    : t('Could not copy the sign-in command. Run this in a terminal: {command}', { command: note.command }))
  return { copy, message }
}

const STAGE = {
  done: ['complete', 'completed', 'done', 'success', 'signed-in'],
  failed: ['failed', 'error'],
  cancelled: ['cancelled', 'canceled'],
  expired: ['expired', 'timeout', 'timed-out'],
  waiting: ['waiting', 'pending'],
}
// `starting`, `waiting` and `submitting` are the only states of a sign-in that is still going on.
// `idle` (the host holds no run) and anything the page does not know are ended, never "waiting".
const stageOf = (challenge) => {
  if (challenge === null) return 'starting'
  const key = norm(challenge.state)
  if (key === 'starting' || key === 'submitting' || key === 'idle') return key
  for (const stage of ['done', 'failed', 'cancelled', 'expired', 'waiting']) if (STAGE[stage].includes(key)) return stage
  return 'unknown'
}
const RUNNING = new Set(['starting', 'waiting', 'submitting'])

const expiryOf = (challenge) => {
  const value = challenge?.expiresAt
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}
const clock = (ms) => {
  const total = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

// The code to type on the sign-in page. Pressing anywhere on it copies it; when that fails it
// is left selected to copy by hand, and only the button tries again.
function UserCode({ code, failed, onCopy }) {
  const copied = useSyncExternalStore(watchCopies, () => copiedNow(code), () => 0) > 0 && !failed
  const text = useRef(null)
  useEffect(() => { if (failed && text.current) globalThis.getSelection?.()?.selectAllChildren(text.current) }, [failed])
  return [
    h('div', { key: 'code', className: 'bt-la-usercode', 'data-failed': failed ? '' : undefined, onClick: failed ? undefined : onCopy },
      h('code', { ref: text }, code),
      h('button', { type: 'button', className: 'bt-icon-btn bt-la-usercode-copy', 'data-copied': copied ? '' : undefined, 'aria-label': `${t('Copy')} ${code}`, title: t('Copy'), onClick: failed ? onCopy : undefined }, h(copied ? CheckIcon : CopyIcon))),
    failed ? h('p', { key: 'failed', className: 'bt-la-login-line bt-danger', role: 'alert' }, t('Copy failed')) : null,
  ]
}

// The CLI's own sign-in, in a dialog over the page. The host owns the process: closing the
// panel waits for the host to confirm the stop, so nothing is left running in the background.
function LoginPanel({ account, replacing = false, onClose, onDone }) {
  const [challenge, setChallenge] = useState(null)
  const [error, setError] = useState('')
  const [cancelError, setCancelError] = useState('')
  const [cancelling, setCancelling] = useState(false)
  const [code, setCode] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  // The status reads kept failing. The sign-in itself may still be running, so `active` stays
  // set and closing the panel still asks the host to stop it.
  const [lost, setLost] = useState(false)
  const [uncopied, setUncopied] = useState('') // the code whose last copy failed
  // `attempt` numbers each sign-in run; an answer that belongs to an earlier run is dropped.
  const live = useRef({ active: false, closed: false, attempt: 0, polling: false, misses: 0, cancelling: false, stopping: undefined })
  const route = account.route
  const stage = stageOf(challenge)
  const expiresAt = expiryOf(challenge)
  const timedOut = stage === 'waiting' && expiresAt !== null && expiresAt <= now
  const shown = timedOut ? 'expired' : stage
  const waiting = !lost && RUNNING.has(shown)

  const adopt = (next, attempt) => {
    if (live.current.closed || attempt !== live.current.attempt || next === null || typeof next !== 'object') return
    const nextStage = stageOf(next)
    // An unknown state may still be a live run, so closing asks the host to stop it.
    live.current.active = RUNNING.has(nextStage) || nextStage === 'unknown'
    live.current.misses = 0
    setLost(false)
    setNow(Date.now())
    setChallenge(next)
    if (nextStage === 'done') onDone()
  }
  // Resolves true once the host has confirmed the stop (or there was nothing to stop).
  // One cancel at a time: a second ask joins the one already on its way.
  const cancelHost = () => {
    if (!live.current.active) return Promise.resolve(true)
    if (live.current.stopping === undefined) {
      live.current.stopping = call('local-agent-login-cancel', { route }).then(
        () => { live.current.active = false; live.current.stopping = undefined; return true },
        () => { live.current.stopping = undefined; return false },
      )
    }
    return live.current.stopping
  }
  const begin = () => {
    const attempt = ++live.current.attempt
    setError('')
    setCancelError('')
    // A run that is still going stops before the next one starts; if it cannot be stopped, no
    // new one starts.
    void cancelHost().then((stopped) => {
      if (live.current.closed || attempt !== live.current.attempt) return undefined
      if (!stopped) { setCancelError(t('Could not cancel sign-in. Try again.')); return undefined }
      setCode('')
      setChallenge(null)
      setLost(false)
      setSubmitting(false)
      live.current.misses = 0
      live.current.polling = false
      live.current.active = true
      return call('local-agent-login-begin', { route }).then(
        next => adopt(next, attempt),
        (failure) => {
          if (live.current.closed || attempt !== live.current.attempt) return
          live.current.active = false
          setError(failure?.message ?? t('Could not start sign-in.'))
        },
      )
    })
  }
  // Cancel and Esc close the panel only after the host says the sign-in is stopped.
  const cancel = () => {
    if (live.current.cancelling) return
    live.current.cancelling = true
    setCancelling(true)
    setCancelError('')
    void cancelHost().then((stopped) => {
      live.current.cancelling = false
      if (live.current.closed) return
      setCancelling(false)
      if (stopped) onClose()
      else setCancelError(t('Could not cancel sign-in. Try again.'))
    })
  }

  useEffect(() => {
    begin()
    return () => { live.current.closed = true; void cancelHost() }
  }, [])
  useEffect(() => {
    if (!waiting) return undefined
    const poll = setInterval(() => {
      if (live.current.polling) return
      const mine = live.current.attempt
      live.current.polling = true
      call('local-agent-login-status', { route }).then(next => adopt(next, mine), () => {
        if (live.current.closed || mine !== live.current.attempt) return
        live.current.misses += 1
        if (live.current.misses >= 3) setLost(true)
      }).finally(() => { if (mine === live.current.attempt) live.current.polling = false })
    }, 2000)
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => { clearInterval(poll); clearInterval(tick) }
  }, [waiting])
  useEffect(() => { if (shown === 'expired') void cancelHost() }, [shown])

  const submit = () => {
    const value = code.trim()
    if (value === '' || submitting) return
    const mine = live.current.attempt
    setSubmitting(true)
    setError('')
    call('local-agent-login-submit', { route, code: value }).then(
      (next) => { if (mine === live.current.attempt) setCode(''); adopt(next, mine) },
      (failure) => { if (mine === live.current.attempt && !live.current.closed) setError(failure?.message ?? t('Sign-in failed')) },
    ).finally(() => { if (mine === live.current.attempt && !live.current.closed) setSubmitting(false) })
  }

  const url = challenge?.url === undefined || challenge?.url === null ? null : safeAuthUrl(challenge.url)
  const ended = shown === 'idle' || shown === 'unknown'
  const failure = shown === 'failed' || lost || ended || (error !== '' && challenge === null)
  const retry = failure || shown === 'expired' || shown === 'cancelled'
  const detail = typeof challenge?.error === 'string' ? challenge.error.slice(0, 200) : ''

  const userCode = challenge?.userCode ? String(challenge.userCode) : ''
  const acceptsCode = challenge?.acceptsCode === true
  const handingOver = submitting || shown === 'submitting'
  const copyUserCode = () => {
    if (userCode === '') return
    setUncopied('')
    void copyCode(userCode).then((ok) => { if (!ok && !live.current.closed) setUncopied(userCode) })
  }

  let body
  if (retry) {
    body = h('p', { className: 'bt-la-login-line', role: 'alert' }, shown === 'expired' ? t('Sign-in timed out')
      : shown === 'cancelled' ? t('Sign-in was cancelled')
        : lost ? t('Could not check sign-in status.')
          : shown === 'idle' ? t('Sign-in is no longer active.')
            : shown === 'unknown' ? t('Sign-in status is unknown.') : (error || detail || t('Sign-in failed')))
  } else if (shown === 'done') {
    body = h('p', { className: 'bt-la-login-line', role: 'status' }, t('Signed in'))
  } else if (challenge === null) {
    body = h('p', { className: 'bt-la-login-line', role: 'status' }, t('Starting sign-in…'))
  } else {
    body = [
      userCode !== '' ? h(UserCode, { key: 'code', code: userCode, failed: uncopied === userCode, onCopy: copyUserCode }) : null,
      h('div', { key: 'wait', className: 'bt-la-login-wait' },
        h('span', { role: 'status' }, acceptsCode ? t('Open the page, sign in, then paste the code here.')
          : userCode !== '' ? t('Waiting for sign-in…') : t('Finish signing in in your browser.')),
        expiresAt === null ? null : h('time', { title: t('Expires in {time}', { time: clock(expiresAt - now) }) }, clock(expiresAt - now))),
      acceptsCode
        ? h('input', {
          key: 'paste',
          className: 'bt-input bt-la-code-input',
          value: code,
          disabled: handingOver,
          placeholder: t('Authorization code'),
          'aria-label': t('Authorization code'),
          spellCheck: false,
          autoComplete: 'off',
          onChange: event => setCode(event.target.value),
          onKeyDown: (event) => { if (event.key === 'Enter') { event.preventDefault(); submit() } },
        })
        : null,
      url === null ? h('p', { key: 'bad', className: 'bt-la-login-line bt-danger', role: 'alert' }, t('The sign-in link was not recognized.')) : null,
      error !== '' ? h('p', { key: 'error', className: 'bt-la-login-line bt-danger', role: 'alert' }, error) : null,
    ]
  }
  // One main button at a time: open the page, then hand over the code it gave.
  const primary = challenge === null || retry || shown === 'done' ? null
    : acceptsCode && (handingOver || code.trim() !== '')
      ? h('button', { key: 'submit', type: 'button', className: 'bt-send bt-soft-sm', disabled: handingOver, onClick: submit }, t('Submit code'))
      : url === null ? null
        : h('a', {
          key: 'open', className: 'bt-send bt-soft-sm', href: url, title: url, target: '_blank', rel: 'noopener noreferrer',
          onClick: copyUserCode,
        }, t('Open sign-in page'))
  const again = action => h('button', { key: 'again', type: 'button', className: 'bt-send bt-soft-sm', disabled: cancelling, onClick: action }, t('Try again'))
  const close = shown === 'done' ? onClose : cancel
  const title = t('Sign in to {name}', { name: account.profile !== undefined && account.name && account.name !== account.title ? `${account.name} · ${account.title}` : account.title })

  return h(Dialog, {
    // It stacks over Settings like a confirmation. A stray press outside must not end the sign-in.
    variant: 'confirm', role: 'dialog', portal: true, closeOnBackdrop: false,
    className: 'bt-la-login', label: title, title, busy: cancelling, onClose: close,
    // Until the host confirms the stop, the only way out is to retry the stop.
    footer: cancelError !== '' ? again(cancel) : [
      h('button', { key: 'close', type: 'button', className: 'bt-soft bt-soft-sm', disabled: cancelling, onClick: close }, retry || shown === 'done' ? t('Close') : t('Cancel')),
      retry ? again(begin) : primary,
    ],
  }, h('div', { className: 'bt-la-login-body' },
    body,
    replacing && !retry && shown !== 'done'
      ? h('p', { className: 'bt-la-login-note' }, t('Finishing sign-in ends and clears the CLI sessions on this account.'))
      : null,
    cancelError !== '' ? h('p', { className: 'bt-la-login-line bt-danger', role: 'alert' }, cancelError) : null))
}

export const usesOf = (refs) => {
  if (refs === null || refs === undefined) return ''
  return [['Bots', refs.bots], ['Group chats', refs.rooms], ['Classic sessions', refs.classic], ['Archived sessions', refs.archived]]
    .filter(([, count]) => Number(count) > 0)
    .map(([label, count]) => `${t(label)} ${count}`)
    .join(' · ')
}

export function uniquePaths(list) {
  const seen = new Set()
  const out = []
  for (const raw of list) {
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (value !== '' && !seen.has(value)) {
      seen.add(value)
      out.push(value)
    }
  }
  return out
}

// What can be done with a row now and then, behind one button at its end. A row with
// nothing to offer keeps the button's place, so the column before it stays in line.
export function RowMenu({ label, items, disabled = false }) {
  const { isOpen, shownPlace, leaving, button, menu, open, close } = useAnchoredMenu(184)
  const plain = items.filter(item => item && !item.danger)
  const danger = items.filter(item => item && item.danger)
  const empty = plain.length + danger.length === 0
  useEffect(() => { if (disabled || empty) close() }, [disabled, empty])
  if (empty) return h('span', { className: 'bt-la-more', 'aria-hidden': true })
  const entry = item => h('button', {
    key: item.label,
    type: 'button',
    role: 'menuitem',
    'data-danger': item.danger ? '' : undefined,
    onClick: () => { close(); button.current?.focus?.({ preventScroll: true }); item.onSelect() },
  }, h('span', { className: 'bt-menu-label' }, item.label))
  return [
    h('button', {
      key: 'more', ref: button, type: 'button', className: 'bt-icon-btn bt-la-more',
      'aria-label': label, title: label, 'aria-haspopup': 'menu', 'aria-expanded': isOpen, disabled,
      onClick: () => { if (isOpen) close(); else open() },
    }, h(DotsIcon)),
    h(PopoverMenu, { key: 'menu', menuRef: menu, place: shownPlace, leaving, label },
      plain.map(entry),
      plain.length > 0 && danger.length > 0 ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
      danger.map(entry)),
  ]
}

// One account's row: who it is, how much quota is left, and a Sign in button only while it
// is needed. A `nested` row belongs to the CLI above it and leaves the logo out.
// A CLI with no guided sign-in keeps the copy-command button.
export function AccountRow({ account, readOnly = false, nested = false, quota = null, onAdd, onEdit, onRemove, onLogout, onChanged, onLoginOpenChange, signInNow = false, onSignInNow }) {
  const [open, setOpen] = useState(false)
  // Focus goes back to the row when the panel closes: to its menu, as Sign in goes away once
  // the account is signed in. A row without a menu gets one only then, so focus follows later.
  const actionsRef = useRef(null)
  const wasOpen = useRef(false)
  const followFocus = useRef(false)
  const onLoginOpenRef = useRef(onLoginOpenChange)
  onLoginOpenRef.current = onLoginOpenChange
  const effectiveOpen = open && !readOnly
  useEffect(() => {
    if (readOnly && open) setOpen(false)
  }, [readOnly, open])
  useEffect(() => {
    if (wasOpen.current && !effectiveOpen && !readOnly) (actionsRef.current?.querySelector?.('button.bt-la-more') ?? actionsRef.current?.querySelector?.('button'))?.focus()
    if (effectiveOpen || readOnly) followFocus.current = false
    if (wasOpen.current !== effectiveOpen) onLoginOpenRef.current?.(effectiveOpen)
    wasOpen.current = effectiveOpen
  }, [effectiveOpen, readOnly])
  useEffect(() => {
    if (account.signedIn !== true || !followFocus.current) return
    followFocus.current = false
    const active = globalThis.document?.activeElement
    if (active == null || active === globalThis.document.body) actionsRef.current?.querySelector?.('button.bt-la-more')?.focus()
  }, [account.signedIn])
  useEffect(() => () => { if (wasOpen.current) onLoginOpenRef.current?.(false) }, [])
  const { copy, message } = useCopySignIn(account.signIn)
  const version = shortVersion(account.version)
  const named = account.profile !== undefined
  const present = account.available !== false
  const signedIn = account.signedIn === true
  const guided = present && account.canLogin === true
  // An account just added goes straight to its sign-in.
  useEffect(() => {
    if (!signInNow) return
    onSignInNow?.()
    if (guided && !signedIn && !readOnly) setOpen(true)
  }, [signInNow])
  const canCopy = present && !guided && Boolean(account.signIn) && !signedIn
  // A CLI with no sign-in check cannot answer, so say unknown instead of leaving the
  // row looking signed out (#2648). A check that answered null still means signed out.
  const status = !present ? t('Not installed')
    : signedIn ? t('Signed in')
      : account.signedIn === false ? t('Not signed in')
        : account.signedIn === 'pending' ? t('Signing in…')
          : account.signInCheckable === false ? t('Sign-in unknown') : null
  const cliTag = named && !nested && account.name && account.title !== account.name ? account.name : null
  const identity = [account.label, account.plan].filter(Boolean)
  // Who is signed in already says that someone is.
  const line = [cliTag, ...identity, present && signedIn && identity.length > 0 ? null : status].filter(Boolean).join(' · ')
  const busy = readOnly || open
  const row = h('div', { key: 'row', className: 'bt-set-row bt-la-row', 'data-nested': nested ? '' : undefined },
    nested
      ? h('span', { className: 'bt-la-logo', 'aria-hidden': true })
      : h(AgentLogo, { route: account.route, name: account.name, size: 32, className: 'bt-cli-logo bt-la-logo' }),
    h('div', { className: 'bt-set-copy bt-la-copy' },
      h('span', { className: 'bt-la-head' },
        h('span', { className: 'bt-la-name' }, account.title),
        version && !nested ? h('span', { className: 'bt-la-ver', title: version }, version) : null),
      line !== '' ? h('span', { className: 'bt-la-state', title: line }, line) : null,
      message),
    h('div', { ref: actionsRef, className: 'bt-set-control bt-la-actions' },
      quota,
      guided && !signedIn ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => { if (!busy) setOpen(true) } }, t('Sign in')) : null,
      canCopy ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', title: t('Copies the sign-in command'), onClick: copy }, t('Sign in')) : null,
      h(RowMenu, {
        label: t('{name} actions', { name: account.title }),
        disabled: busy,
        items: [
          onAdd ? { label: t('Add account'), onSelect: onAdd } : null,
          named && onEdit ? { label: t('Edit'), onSelect: onEdit } : null,
          guided && signedIn ? { label: t('Sign in again'), onSelect: () => setOpen(true) } : null,
          guided && signedIn && account.canLogout && onLogout ? { label: t('Sign out'), danger: true, onSelect: onLogout } : null,
          named && onRemove ? { label: t('Delete'), danger: true, onSelect: onRemove } : null,
        ],
      })))
  if (!open || readOnly) return row
  const close = () => setOpen(false)
  return [
    row,
    h(LoginPanel, { key: 'login', account, replacing: signedIn, onClose: close, onDone: () => { followFocus.current = !signedIn; close(); onChanged?.() } }),
  ]
}
