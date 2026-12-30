// The Local agents page: the agent CLIs found on this machine with their Global login
// and named accounts, and custom ACP agents the user added. A Bot runs on one of these
// when the user chooses it: on the Create Bot form, or later under Runs on in the Bot's
// settings.
import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { AgentLogo } from './agent-cards.js'
import { AccountRow, RowMenu, accountGroups, signedInOf, uniquePaths, usesOf } from './local-agent-accounts.js'
import { ResetIcon } from './icons.js'
import { call } from './api.js'
import { t } from './i18n.js'
import { QuotaGlance, QuotaHoverRow, invalidateClientQuotas, useAutoQuotas } from './quota-strip.js'
import { AddRow } from './ui/controls.js'
import { Dialog } from './ui/dialog.js'

function AgentForm({ initial, submit, close }) {
  const [name, setName] = useState(initial?.name ?? '')
  const [command, setCommand] = useState(initial?.command ?? '')
  const [args, setArgs] = useState((initial?.args ?? []).join(' '))
  const [error, setError] = useState('')
  const save = () => {
    const payload = { name, command, args: args.split(/\s+/).filter(Boolean) }
    submit(payload).then(() => close()).catch(failure => setError(failure?.message ?? String(failure)))
  }
  return h('div', { className: 'bt-set-form bt-la-form' },
    h('label', { className: 'bt-set-field' }, h('span', null, t('Name')), h('input', { className: 'bt-input', value: name, autoFocus: true, onChange: event => setName(event.target.value) })),
    h('div', { className: 'bt-set-form-row' },
      h('label', { className: 'bt-set-field' }, h('span', null, t('Command')), h('input', { className: 'bt-input bt-la-code-input', value: command, placeholder: 'my-agent', spellCheck: false, onChange: event => setCommand(event.target.value) })),
      h('label', { className: 'bt-set-field' }, h('span', null, t('Arguments')), h('input', { className: 'bt-input bt-la-code-input', value: args, placeholder: 'acp', spellCheck: false, onChange: event => setArgs(event.target.value) }))),
    error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
    h('div', { className: 'bt-set-actions bt-set-form-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: close }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', onClick: save }, t('Save'))))
}

// A named account of one CLI: `initial` edits it, `baseRoute` alone adds one.
function ProfileForm({ initial, baseRoute, submit, close }) {
  const [name, setName] = useState(initial?.name ?? '')
  const [configDir, setConfigDir] = useState(initial?.customConfigDir ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const savingRef = useRef(false)
  const save = () => {
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setError('')
    const dir = configDir.trim()
    const payload = initial
      ? { route: initial.route, name, configDir: dir === '' ? null : dir }
      : { baseRoute, name, ...(dir === '' ? {} : { configDir: dir }) }
    submit(payload)
      .then(() => close())
      .catch((failure) => {
        savingRef.current = false
        setSaving(false)
        setError(failure?.message ?? String(failure))
      })
  }
  return h('div', { className: 'bt-set-form bt-la-form' },
    h('div', { className: 'bt-set-form-row' },
      h('label', { className: 'bt-set-field' },
        h('span', null, t('Account name')),
        h('input', { className: 'bt-input', value: name, autoFocus: true, disabled: saving, placeholder: 'Work', maxLength: 32, onChange: event => setName(event.target.value) })),
      h('label', { className: 'bt-set-field' },
        h('span', null, t('Config folder')),
        h('input', { className: 'bt-input bt-la-code-input', value: configDir, disabled: saving, placeholder: t('Default folder'), spellCheck: false, onChange: event => setConfigDir(event.target.value) }))),
    error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
    h('div', { className: 'bt-set-actions bt-set-form-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: saving, onClick: close }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: saving, onClick: save }, saving ? t('Saving…') : t('Save'))))
}

// A detected agent's row: logo, name + version, path, and sign-in state. An agent that is
// already signed in or has no sign-in of its own shows no Sign in button; a CLI without a
// guided sign-in copies its command, and the copy result stays visible (#1083).
export function AgentSignInRow({ agent, account = null, ...rest }) {
  const resolved = account ?? {
    route: agent.route,
    isGlobal: true,
    title: agent.name,
    name: agent.name,
    version: agent.version,
    path: agent.path,
    signIn: agent.signIn,
    signInCheckable: agent.signInCheckable,
    signedIn: signedInOf(agent.signedIn),
  }
  const paths = uniquePaths([resolved.path, resolved.configDir])
  const row = h(AccountRow, { ...rest, account: resolved })
  return paths.length > 0 ? h(QuotaHoverRow, { supportsQuota: false, paths }, row) : row
}

function CustomAgentRow({ agent, readOnly, onEdit, onRemove }) {
  const command = [agent.command, ...(agent.args ?? [])].join(' ').trim()
  const row = h('div', { className: 'bt-set-row bt-la-row' },
    h(AgentLogo, { route: agent.route, name: agent.name, size: 32, className: 'bt-cli-logo bt-la-logo' }),
    h('div', { className: 'bt-set-copy bt-la-copy' },
      h('span', { className: 'bt-la-head' }, h('span', { className: 'bt-la-name' }, agent.name)),
      command !== '' ? h('span', { className: 'bt-la-path' }, command) : null),
    h('div', { className: 'bt-set-control bt-la-actions' },
      h(RowMenu, {
        label: t('{name} actions', { name: agent.name }),
        disabled: readOnly,
        items: [{ label: t('Edit'), onSelect: onEdit }, { label: t('Delete'), danger: true, onSelect: onRemove }],
      })))
  return command === '' ? row : h(QuotaHoverRow, { supportsQuota: false, paths: [command] }, row)
}

// Signing out or removing asks once, and says what else it touches.
function ConfirmDialog({ ask, close }) {
  const acted = useRef(false)
  // A fast second press lands before the dialog is gone.
  const act = () => {
    if (acted.current) return
    acted.current = true
    close()
    ask.act()
  }
  return h(Dialog, {
    variant: 'confirm', portal: true, label: ask.title, title: ask.title, onClose: close,
    footer: [
      h('button', { key: 'no', type: 'button', className: 'bt-soft bt-soft-sm', onClick: close }, t('Cancel')),
      h('button', { key: 'yes', type: 'button', className: 'bt-soft bt-soft-sm bt-danger', 'data-confirm': '', onClick: act }, ask.action),
    ],
  }, ask.name || ask.detail ? h('div', { className: 'bt-la-confirm' },
    ask.name ? h('strong', null, ask.name) : null,
    ask.detail ? h('span', null, ask.detail) : null) : null)
}

function quotaEligibleRoutesOf(viewData) {
  if (!viewData || viewData.available === false) return []
  const routes = []
  const detectedByRoute = new Map()
  for (const agent of (viewData.detected ?? [])) {
    if (!agent?.route) continue
    detectedByRoute.set(agent.route, agent)
    if (agent.supportsQuota === true && agent.signedIn !== false) routes.push(agent.route)
  }
  for (const profile of (viewData.profiles ?? [])) {
    if (!profile?.route || profile.supportsQuota !== true || profile.signedIn === false) continue
    if (profile.baseRoute && !detectedByRoute.has(profile.baseRoute)) continue
    routes.push(profile.route)
  }
  return routes
}

export function LocalAgentsPage({ run, readOnly = false }) {
  const [view, setView] = useState(null)
  const [editing, setEditing] = useState(null) // 'new' | custom.id | 'add:' + CLI route | 'profile:' + route
  const [ask, setAsk] = useState(null) // what the confirmation asks: { title, name?, detail?, action, act }
  const [failed, setFailed] = useState(false)
  const [loginOpenRoutes, setLoginOpenRoutes] = useState(() => new Set())
  const [accounts, setAccounts] = useState(null)
  const [accountsError, setAccountsError] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [signInRoute, setSignInRoute] = useState(null) // an account just added, whose sign-in opens next
  const signInTurn = useRef(0)
  const accountsSeq = useRef(0)
  const accountsLoadRef = useRef(null)
  const loadSeq = useRef(0)
  const latestViewRef = useRef(null)
  const latestLoadPromiseRef = useRef(null)
  const droppedRoutesRef = useRef(new Set())
  // run() reports a failure and resolves to whether it worked, so the page's
  // data is taken from the call itself.
  // Only a host that does not know the endpoint falls back to the copy-command sign-in; any
  // other failure is shown, so a CLI with guided sign-in is never quietly downgraded.
  const loadAccounts = () => {
    const mine = ++accountsSeq.current
    return call('local-agent-accounts').then((next) => {
      if (mine !== accountsSeq.current) return
      setAccounts(next)
      setAccountsError(false)
    }, (failure) => {
      if (mine !== accountsSeq.current) return
      setAccounts(null)
      setAccountsError(failure?.code !== 'bot/not-found' && failure?.code !== 'HTTP_404')
    })
  }
  // Whether a CLI has a guided sign-in is known once the newest account details are in.
  const accountsSettled = async () => {
    let seen
    while (seen !== accountsLoadRef.current) {
      seen = accountsLoadRef.current
      await seen
    }
  }
  const load = (endpoint) => {
    const mine = ++loadSeq.current
    setFailed(false)
    let loaded = null
    const task = run(call(endpoint).then((next) => {
      loaded = next
      if (mine !== loadSeq.current) return next
      latestViewRef.current = next
      droppedRoutesRef.current.clear()
      setView(next)
      setFailed(false)
      accountsLoadRef.current = loadAccounts()
      return next
    }, (err) => {
      if (mine === loadSeq.current) setFailed(true)
      throw err
    })).then((ok) => {
      if (!ok) return null
      if (mine === loadSeq.current) return loaded
      const latest = latestLoadPromiseRef.current
      if (latest && latest !== task) return latest.then(newer => newer ?? latestViewRef.current ?? loaded)
      return latestViewRef.current ?? loaded
    })
    latestLoadPromiseRef.current = task
    return task
  }
  // The sign-in after an add waits for the account details. Anything opened meanwhile takes its place.
  const dropSignIn = () => {
    signInTurn.current += 1
    setSignInRoute(null)
  }
  useEffect(() => {
    void load('local-agents')
    return () => { signInTurn.current += 1 }
  }, [])
  // A question or form left open does not come back when the page can be edited again.
  useEffect(() => {
    if (!readOnly) return
    setAsk(null)
    setEditing(null)
    dropSignIn()
  }, [readOnly])

  const groups = useMemo(() => (view && view.available !== false ? accountGroups(view, accounts) : []), [view, accounts])
  useEffect(() => {
    if (!editing?.startsWith('add:')) return
    if (!groups.some(group => group.canAdd && editing === `add:${group.agent.route}`)) setEditing(null)
  }, [editing, groups])
  // Prefetch quotas for every signed-in quota-capable account as soon as Models → Local agents
  // loads, so every row shows what is left without waiting for a cold CLI probe.
  const { quotaRoutes, initialQuotas } = useMemo(() => {
    const routes = []
    const initial = {}
    for (const group of groups) {
      for (const account of group.accounts) {
        const profile = account.profile
        const supportsQuota = account.isGlobal
          ? group.agent.supportsQuota === true
          : account.available !== false && profile?.supportsQuota === true
        if (!supportsQuota || account.signedIn === false) continue
        routes.push(account.route)
        const snap = account.isGlobal ? (group.agent.quota ?? null) : (profile?.quota ?? null)
        if (snap !== null) initial[account.route] = snap
      }
    }
    return { quotaRoutes: routes, initialQuotas: initial }
  }, [groups])

  const { quotas, loadingByRoute, refreshOne, refreshRoutes } = useAutoQuotas(quotaRoutes, initialQuotas)

  const refresh = () => {
    if (readOnly) return Promise.resolve(null)
    setRefreshing(true)
    return load('local-agent-refresh').then((next) => {
      if (next === null) return null
      const dropped = droppedRoutesRef.current
      const freshRoutes = quotaEligibleRoutesOf(next).filter(route => !dropped.has(route))
      invalidateClientQuotas([...new Set([...quotaRoutes, ...freshRoutes, ...dropped])])
      refreshRoutes(freshRoutes, true)
      return next
    }).finally(() => setRefreshing(false))
  }

  const reloadAfterAccountChange = (route, { refetch = true } = {}) => {
    if (refetch) droppedRoutesRef.current.delete(route)
    else droppedRoutesRef.current.add(route)
    invalidateClientQuotas([route])
    return load('local-agents').then((next) => {
      if (next !== null && refetch && !droppedRoutesRef.current.has(route) && quotaEligibleRoutesOf(next).includes(route)) {
        refreshRoutes([route], true)
      }
      return next
    })
  }

  if (view === null) {
    return h('section', { className: 'bt-set-section', 'data-tour': 'la-detected' },
      h('div', { className: 'bt-set-card' },
        failed
          ? h('div', { className: 'bt-set-row' },
              h('span', { className: 'bt-set-hint bt-danger', role: 'alert' }, t('Could not load local agents.')),
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void load('local-agents') }, t('Try again')))
          : h('div', { className: 'bt-set-row' },
              h('span', { className: 'bt-set-hint', role: 'status' }, t('Checking local agents…')))))
  }
  if (view.available === false) return h('p', { className: 'bt-set-hint' }, t('This DSH cannot register local agent routes.'))
  const edit = (key) => {
    if (readOnly) return
    dropSignIn()
    setEditing(key)
  }
  // A form that finishes saving closes itself, not another one opened since.
  const closeForm = key => () => setEditing(now => (now === key ? null : now))
  const confirm = (next) => {
    if (readOnly) return
    dropSignIn()
    setAsk(next)
  }
  const addAccount = (payload) => {
    const turn = ++signInTurn.current
    return call('local-agent-profile-add', payload).then(added => load('local-agents').then((next) => {
      // A list without the new account has no row to open, now or on a later refresh.
      if (!added?.route || !next?.profiles?.some(profile => profile.route === added.route)) return
      void accountsSettled().then(() => { if (turn === signInTurn.current) setSignInRoute(added.route) })
    }))
  }
  const askLogout = account => confirm({
    title: t('Sign out?'),
    name: account.title,
    detail: account.isGlobal ? t('This also signs {agent} out in your terminal.', { agent: account.name }) : null,
    action: t('Sign out'),
    act: () => void run(call('local-agent-logout', { route: account.route })).then((ok) => { if (ok) void reloadAfterAccountChange(account.route, { refetch: false }) }),
  })
  const askRemove = (account) => {
    const uses = usesOf(account.refs)
    confirm({
      title: t('Delete {name}?', { name: account.title }),
      detail: uses === '' ? null : t('Still used by {uses}. They will need another account.', { uses }),
      action: t('Delete'),
      act: () => void run(call('local-agent-profile-remove', { route: account.route })).then((ok) => { if (ok) void reloadAfterAccountChange(account.route, { refetch: false }) }),
    })
  }
  const renderAccountRow = (group, account, nested) => {
    const profile = account.profile
    const key = profile === undefined ? null : `profile:${account.route}`
    if (key !== null && editing === key && !readOnly) {
      return h(ProfileForm, {
        key,
        initial: profile,
        close: closeForm(key),
        submit: payload => call('local-agent-profile-update', payload).then(() => reloadAfterAccountChange(account.route)),
      })
    }
    const supportsQuota = (account.isGlobal
      ? group.agent.supportsQuota === true
      : account.available !== false && profile?.supportsQuota === true) && account.signedIn !== false
    const quota = supportsQuota ? (quotas[account.route] ?? null) : null
    const loading = supportsQuota && loadingByRoute[account.route] === true
    const row = h(AccountRow, {
      key: account.route,
      account,
      nested,
      readOnly,
      quota: supportsQuota && account.signedIn === true ? h(QuotaGlance, { result: quota, loading }) : null,
      signInNow: signInRoute === account.route,
      onSignInNow: () => setSignInRoute(null),
      onAdd: account.isGlobal && group.canAdd ? () => edit(`add:${group.agent.route}`) : undefined,
      onEdit: () => edit(key),
      onRemove: () => askRemove(account),
      onLogout: () => askLogout(account),
      onChanged: () => { void reloadAfterAccountChange(account.route) },
      onLoginOpenChange: (isOpen) => {
        if (isOpen) dropSignIn()
        setLoginOpenRoutes((prev) => {
          const has = prev.has(account.route)
          if (isOpen === has) return prev
          const next = new Set(prev)
          if (isOpen) next.add(account.route)
          else next.delete(account.route)
          return next
        })
      },
    })
    const paths = uniquePaths([account.path, account.configDir])
    return h(QuotaHoverRow, {
      key: account.route,
      route: account.route,
      supportsQuota,
      initialQuota: account.isGlobal ? (group.agent.quota ?? null) : (profile?.quota ?? null),
      quota,
      loading,
      onRefresh: supportsQuota ? () => refreshOne(account.route) : undefined,
      paths,
      disabled: loginOpenRoutes.has(account.route),
    }, row)
  }
  return h('section', { className: 'bt-set-section', 'data-tour': 'la-detected' },
    h('div', { className: 'bt-set-card' },
      accountsError ? h('div', { className: 'bt-set-row' },
        h('span', { className: 'bt-set-hint bt-danger', role: 'alert' }, t('Could not load account details.')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { accountsLoadRef.current = loadAccounts() } }, t('Try again'))) : null,
      groups.length === 0 && view.custom.length === 0
        ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No agent CLIs found')))
        : null,
      groups.map(group => h('div', { key: group.agent.route, className: 'bt-la-group' },
        group.accounts.map((account, index) => renderAccountRow(group, account, index > 0 && group.accounts[0].isGlobal === true)),
        editing === `add:${group.agent.route}` && group.canAdd && !readOnly
          ? h(ProfileForm, {
            key: 'add',
            baseRoute: group.agent.route,
            close: closeForm(`add:${group.agent.route}`),
            submit: addAccount,
          })
          : null)),
      view.custom.map(agent => (editing === agent.id && !readOnly
        ? h(AgentForm, { key: agent.id, initial: agent, close: closeForm(agent.id), submit: payload => call('local-agent-update', { id: agent.id, ...payload }).then(() => load('local-agents')) })
        : h(CustomAgentRow, {
          key: agent.id,
          agent,
          readOnly,
          onEdit: () => edit(agent.id),
          onRemove: () => confirm({
            title: t('Delete {name}?', { name: agent.name }),
            action: t('Delete'),
            act: () => void run(call('local-agent-remove', { id: agent.id })).then((ok) => { if (ok) void load('local-agents') }),
          }),
        }))),
      editing === 'new' && !readOnly
        ? h(AgentForm, { key: 'new', close: closeForm('new'), submit: payload => call('local-agent-add', payload).then(() => load('local-agents')) })
        : h('div', { key: 'foot', className: 'bt-set-foot' },
          h(AddRow, { label: t('Add agent'), tour: 'la-add', disabled: readOnly, onClick: () => edit('new') }),
          h('button', {
            type: 'button', className: 'bt-icon-btn bt-la-refresh', 'aria-label': t('Refresh'), title: t('Refresh'),
            disabled: readOnly || refreshing, 'data-spinning': refreshing ? 'true' : undefined, onClick: refresh,
          }, h(ResetIcon)))),
    ask === null || readOnly ? null : h(ConfirmDialog, { ask, close: () => setAsk(null) }))
}
