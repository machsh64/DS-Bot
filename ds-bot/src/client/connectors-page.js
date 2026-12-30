// Settings → Connectors. What is connected comes first, then the catalog: a two-column
// grid of apps grouped by category, with category chips on top; the input over the page
// finds an app by name. Connecting happens in one dialog (useConnect in connectors.js)
// wherever it is started; an app's own view holds what can be done once it is connected.
import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { cliSetupText, ConnectorMark, ConnectorRow, MailAccount, mailboxOf, MailCatalogRow, MailFailure, MailPending, MailRules, AddMenu, useConnect } from './connectors.js'
import { isLocalAgentBot } from './bot-connectors.js'
import { BotAvatar } from './mark.js'
import { Switch } from './ui/controls.js'
import { SPRING_POP } from './motion.js'
import { ChevronLeftIcon, CheckIcon, PlusIcon, SpinnerIcon } from './icons.js'
import { hostText, t } from './i18n.js'

const ROUTE_STATE_TTL_MS = 5_000

function peekRouteState(routeStateRef, route) {
  const nav = routeStateRef?.current?.nav
  if (!nav) return null
  if (typeof nav.at === 'number' && Date.now() - nav.at > ROUTE_STATE_TTL_MS) return null
  if (nav.route !== route) return null
  return nav
}

const CATEGORIES = [['dev', 'Developer'], ['docs', 'Docs & files'], ['work', 'Work'], ['design', 'Design'], ['data', 'Data'], ['commerce', 'Commerce'], ['search', 'Search']]
const FEATURED = ['github', 'mail', 'notion', 'linear', 'feishu', 'context7']
const PREVIEW = 6

// The row that just turned ready plays one sweep; rows that load already
// connected stay still.
function useJustConnected(state) {
  const last = useRef(state)
  const [fresh, setFresh] = useState(false)
  useEffect(() => {
    const was = last.current
    last.current = state
    if (state !== 'ready' || was === 'ready') return undefined
    setFresh(true)
    const timer = setTimeout(() => setFresh(false), 1100)
    return () => clearTimeout(timer)
  }, [state])
  return fresh
}

function AppIcon({ app, size = 36 }) {
  return h('span', { className: 'bt-app-icon', style: { width: size, height: size } }, h(ConnectorMark, { connector: app }))
}

// A line under the name: what is wrong or under way, else who is signed in, else what the app is for.
function tileStatus(app) {
  if (app.state === 'connecting') {
    if (app.pending) return t('Waiting for sign-in…')
    return cliSetupText(app.cli?.setup) ?? t('Connecting…')
  }
  if ((app.state === 'off' || app.state === 'needs-sign-in') && app.auth?.allowlist && !app.auth.client?.id) return t('Remote MCP unavailable')
  if (app.state === 'needs-client') return t('This service needs an app client ID')
  if (app.state === 'error' || (app.state === 'off' && app.error)) return hostText(app.error || 'Could not connect')
  if (app.state === 'ready' && app.account) return app.account
  return app.about ? t(app.about) : null
}

function AppTile({ app, connect, busy = false, onOpen, readOnly = false }) {
  const fresh = useJustConnected(app.state)
  const ready = app.state === 'ready'
  const blocked = (app.state === 'off' || app.state === 'needs-sign-in') && Boolean(app.auth?.allowlist && !app.auth.client?.id)
  const working = busy || app.state === 'connecting'
  const label = { error: t('Try again'), 'needs-sign-in': t('Sign in again'), 'needs-client': t('Continue') }[app.state]
  const status = tileStatus(app)
  let end
  if (ready) end = h('span', { className: 'bt-app-done', role: 'img', 'aria-label': t('Connected') }, h(CheckIcon))
  else if (blocked) end = h('button', { type: 'button', className: 'bt-app-btn', onClick: () => onOpen() }, t('Open'))
  else if (working) {
    // A sign-in that waits for the browser opens its dialog again; the rest only takes a moment.
    end = app.pending || app.cli?.setup
      ? h('button', { type: 'button', className: 'bt-app-btn', disabled: readOnly, onClick: () => connect(app) }, t('Continue'))
      : h('span', { className: 'bt-app-wait' }, h('span', { className: 'bt-spin bt-app-spin' }, h(SpinnerIcon)))
  } else if (label) end = h('button', { type: 'button', className: 'bt-app-btn', disabled: readOnly, onClick: () => connect(app) }, label)
  else end = h('button', { type: 'button', className: 'bt-app-add', 'aria-label': t('Connect {name}', { name: app.name }), title: t('Connect'), disabled: readOnly, onClick: () => connect(app) }, h(PlusIcon))
  return h('div', { className: 'bt-app', 'data-state': app.state, 'data-fresh': fresh ? '' : undefined },
    h('button', { type: 'button', className: 'bt-app-main', onClick: () => onOpen() },
      h(AppIcon, { app }),
      h('span', { className: 'bt-app-text' },
        h('span', { className: 'bt-app-name' }, app.name),
        status ? h('span', { className: 'bt-app-status', title: app.error ? status : undefined }, status) : null)),
    end)
}

function Grid({ apps, open, connect, busyId, readOnly = false }) {
  return h('div', { className: 'bt-app-grid' }, apps.map(app => h(AppTile, {
    key: app.id, app, connect, readOnly, busy: busyId === app.id, onOpen: () => open(app.id),
  })))
}

function Section({ title, apps, onAll, tour = null, ...grid }) {
  if (apps.length === 0) return null
  return h('section', { className: 'bt-app-section', 'data-tour': tour || undefined },
    h('div', { className: 'bt-app-section-head' },
      h('h3', null, title),
      onAll && apps.length > PREVIEW ? h('button', { type: 'button', className: 'bt-app-all', onClick: onAll }, t('See all')) : null),
    h(Grid, { apps: onAll ? apps.slice(0, PREVIEW) : apps, ...grid }))
}

function Subview({ title, onBack, rootRef, bare = false, children }) {
  return h('div', { ref: rootRef, className: 'bt-app-sub' },
    bare ? null : h('div', { className: 'bt-app-sub-head' },
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back'), onClick: onBack }, h(ChevronLeftIcon)),
      h('h3', null, title)),
    children)
}

function ConnectorBotsSection({ connector, bots, actions, run, readOnly = false }) {
  const [overrides, setOverrides] = useState({})
  const seqRef = useRef(0)
  const queueRef = useRef(Promise.resolve())
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  useEffect(() => { setOverrides({}) }, [connector.id])
  if (connector.state !== 'ready') return null
  const list = Array.isArray(bots) ? bots : []
  if (list.length === 0) return null
  const bridged = connector.bridged === true || connector.id === 'x'
  const eligible = bridged ? list : list.filter(bot => !isLocalAgentBot(bot))
  if (eligible.length === 0) return null
  const offFor = Array.isArray(connector.offFor) ? connector.offFor : []
  const toggleBot = (botId, checked) => {
    if (readOnly) return
    const seq = ++seqRef.current
    setOverrides(cur => ({ ...cur, [botId]: { enabled: checked, seq } }))
    const connectorId = connector.id
    const clear = () => {
      if (!mountedRef.current) return
      setOverrides((cur) => {
        if (cur[botId]?.seq !== seq) return cur
        const next = { ...cur }
        delete next[botId]
        return next
      })
    }
    const job = queueRef.current.then(
      () => run(actions.connectorSet(connectorId, { botId, enabled: checked })),
      () => run(actions.connectorSet(connectorId, { botId, enabled: checked })),
    )
    queueRef.current = job.finally(clear)
  }
  return h('section', { className: 'bt-set-section' },
    h('h3', null, t('Bots')),
    h('div', { className: 'bt-set-card' },
      eligible.map((bot) => {
        const enabled = Object.hasOwn(overrides, bot.id) ? overrides[bot.id].enabled : !offFor.includes(bot.id)
        return h('div', { key: bot.id, className: 'bt-set-row bt-conn-bot-row' },
          h(BotAvatar, { bot, size: 24, badge: false, live: false }),
          h('span', { className: 'bt-conn-bot-info' },
            h('span', { className: 'bt-conn-bot-name' }, bot.name),
            bot.role ? h('span', { className: 'bt-tag' }, bot.role) : null),
          h('span', { className: 'bt-set-control' },
            h(Switch, {
              label: bot.name,
              on: enabled,
              disabled: readOnly,
              onChange: checked => toggleBot(bot.id, checked),
            })))
      })))
}

function viewFromRoute(route, extra = null) {
  if (!route) return null
  if (route === 'custom') return { kind: 'custom', name: extra?.name ?? '', url: extra?.url ?? '' }
  if (route.startsWith('app:')) return { app: route.slice(4) }
  return null
}

function routeFromView(next) {
  if (next === null || next === undefined) return null
  if (next === 'custom' || next?.kind === 'custom') return 'custom'
  if (next?.app) return `app:${next.app}`
  return null
}

// `only`: one app by itself, for the Settings input; what it takes to connect opens in place.
export function ConnectorsPage({ roster, actions, route = null, routeStateRef = null, only = null }) {
  const readOnly = Boolean(roster?.readOnly)
  const useSettingsRoute = only === null && typeof actions?.openSettings === 'function'
  const routed = route !== null && route !== ''
  const [category, setCategory] = useState('')
  const [localView, setLocalView] = useState(null)
  const [routeExtra, setRouteExtra] = useState(() => (routed ? peekRouteState(routeStateRef, route) : null))
  const [error, setError] = useState(null)
  const rootRef = useRef(null)
  const savedScroll = useRef(null)
  const scrollIntent = useRef(null)
  useEffect(() => {
    if (!routed) {
      setRouteExtra(null)
      if (routeStateRef?.current) routeStateRef.current.nav = null
      return
    }
    const next = peekRouteState(routeStateRef, route)
    if (routeStateRef?.current) routeStateRef.current.nav = null
    setRouteExtra(prev => next ?? (prev?.route === route ? prev : null))
  }, [routed, route, routeStateRef])
  const view = routed ? viewFromRoute(route, routeExtra) : localView
  const scrollBox = () => rootRef.current?.closest?.('.bt-settings-scroll') ?? null
  useLayoutEffect(() => {
    const intent = scrollIntent.current
    if (!intent) return
    scrollIntent.current = null
    const box = scrollBox()
    if (!box) return
    const part = rootRef.current?.closest?.('[data-part]')
    const top = intent.kind === 'restore' && typeof intent.top === 'number'
      ? intent.top
      : (!part || part.previousElementSibling === null
        ? 0
        : part.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop)
    const clamped = Math.max(0, top)
    if (typeof box.scrollTo === 'function') box.scrollTo({ top: clamped, behavior: 'auto' })
    else box.scrollTop = clamped
  }, [view, category])
  const enterView = (next) => {
    const targetRoute = routeFromView(next)
    if (useSettingsRoute && targetRoute) {
      if (routeStateRef?.current) {
        if (!routed) routeStateRef.current.scrollTop = scrollBox()?.scrollTop ?? null
        if (typeof next === 'object' && next !== null && (next.name || next.url)) {
          routeStateRef.current.nav = {
            route: targetRoute,
            at: Date.now(),
            ...(next.name ? { name: next.name } : {}),
            ...(next.url ? { url: next.url } : {}),
          }
        } else {
          routeStateRef.current.nav = null
        }
      }
      actions.openSettings('connectors', targetRoute)
      return
    }
    if (localView === null) savedScroll.current = scrollBox()?.scrollTop ?? null
    scrollIntent.current = { kind: 'top' }
    setLocalView(next)
  }
  const selectCategory = (next) => {
    if (next !== category) scrollIntent.current = { kind: 'top' }
    setCategory(next)
  }
  const run = (task, onDone) => Promise.resolve(task).then((value) => { setError(null); onDone?.(value) }, failure => setError(failure?.message ?? String(failure)))
  const data = roster?.connectors ?? { connectors: [], mail: { accounts: [], google: false } }
  const mail = data.mail ?? { accounts: [] }
  const accounts = mail.accounts ?? []
  const apps = [mailboxOf(mail), ...(data.connectors ?? []).filter(c => c.id !== 'mail')]
  const connected = apps.filter(app => app.state !== 'off' && !(app.state === 'connecting' && app.pending))
  const open = id => enterView({ app: id })
  const back = () => {
    if (routed && useSettingsRoute) {
      actions.openSettings('connectors')
      return
    }
    scrollIntent.current = { kind: 'restore', top: savedScroll.current }
    savedScroll.current = null
    setLocalView(null)
  }
  const { start: connect, dialog, busyId } = useConnect({
    apps, mail, actions, readOnly, rows: true, onUseLocal: ({ name, url }) => enterView({ kind: 'custom', name, url }),
  })
  useEffect(() => {
    const next = routed || only !== null ? null : routeStateRef?.current?.connect
    // Someone who left the page meanwhile does not get a sign-in later.
    const id = next && Date.now() - next.at < 10_000 ? next.id : null
    const app = id ? apps.find(entry => entry.id === id) : undefined
    if (!app) return
    routeStateRef.current.connect = null
    connect(app)
  })
  const banner = error ? h('div', { className: 'bt-connector-error bt-connector-banner', role: 'alert' }, hostText(error)) : null

  const mailCard = () => h('div', { className: 'bt-set-card bt-connectors-card' },
    accounts.map(account => h(MailAccount, { key: account.id, account, actions, run, readOnly })),
    (mail.pending ?? []).map(p => h(MailPending, { key: p.address ?? 'google', pending: p })),
    mail.error ? h(MailFailure, { error: mail.error, actions }) : null,
    h(MailCatalogRow, { mail, actions, readOnly }),
    h(MailRules, { mail, bots: roster?.bots, actions, run, readOnly }))
  if (only !== null && (view?.kind ?? view) !== 'custom') {
    const app = apps.find(entry => entry.id === only)
    if (!app) return null
    return h('div', { ref: rootRef, className: 'bt-app-only' }, banner, only === 'mail' ? mailCard() : h('div', { className: 'bt-set-card bt-connectors-card' },
      h(ConnectorRow, { connector: app, actions, readOnly, onUseLocal: ({ name, url }) => enterView({ kind: 'custom', name, url }) })), dialog)
  }
  if (view?.app === 'mail') return h(Subview, { title: t('Mailbox'), onBack: back, rootRef, bare: routed }, banner, mailCard())
  const shown = view?.app ? apps.find(app => app.id === view.app) : null
  if (shown) {
    return h(Subview, { title: shown.name, onBack: back, rootRef, bare: routed }, banner,
      h(ConnectorRow, {
        connector: shown,
        actions,
        readOnly,
        detail: true,
        onConnect: () => connect(shown),
        onUseLocal: ({ name, url }) => enterView({ kind: 'custom', name, url }),
      }),
      h(ConnectorBotsSection, { connector: shown, bots: roster?.bots, actions, run, readOnly }), dialog)
  }
  if (view === 'custom' || view?.kind === 'custom') {
    return h(Subview, { title: t('Other MCP server'), onBack: back, rootRef, bare: routed }, banner,
      h('div', { className: 'bt-set-card bt-connectors-card bt-app-custom' }, h(AddMenu, {
        key: `${view?.name ?? ''}:${view?.url ?? ''}`,
        actions,
        run,
        initialKind: 'url',
        initialName: view?.name ?? '',
        initialUrl: view?.url ?? '',
        titled: false,
        onCancel: back,
        // The new server is on the page behind this form; one that signs in goes straight on to it.
        onAdded: (view) => {
          const added = view?.connectors?.find(app => app.id === view.created)
          if (added?.auth?.kind !== 'oauth') return
          // The page behind a routed form is another instance, which starts it once it is drawn.
          if (routed && routeStateRef?.current) routeStateRef.current.connect = { id: added.id, at: Date.now() }
          else connect(added)
        },
        readOnly,
      })))
  }

  const inCategory = id => apps.filter(app => app.category === id)
  const grid = { open, connect, busyId, readOnly }
  let body
  if (category !== '') {
    body = h(Grid, { apps: inCategory(category), ...grid })
  } else {
    // An app is listed once: under what needs attention or Connected, else under Recommended, else under its category.
    const fresh = apps.filter(app => !connected.includes(app))
    const works = app => app.state === 'ready' || app.state === 'connecting'
    const featured = FEATURED.map(id => fresh.find(app => app.id === id)).filter(Boolean)
    const rest = id => fresh.filter(app => app.category === id && !featured.includes(app))
    body = [
      h(Section, { key: 'attention', title: t('Needs your attention'), apps: connected.filter(app => !works(app)), ...grid }),
      h(Section, { key: 'connected', title: t('Connected'), apps: connected.filter(works), ...grid }),
      // An added server that has not signed in yet has no catalog category to be found under.
      h(Section, { key: 'custom', title: t('Other MCP server'), apps: rest('custom'), ...grid }),
      h(Section, { key: 'featured', title: t('Recommended'), apps: featured, tour: 'conn-grid', ...grid }),
      ...CATEGORIES.map(([id, label]) => h(Section, { key: id, title: t(label), apps: rest(id), onAll: () => selectCategory(id), ...grid })),
    ]
  }
  return h('div', { ref: rootRef, className: 'bt-apps' },
    banner,
    h('div', { className: 'bt-app-bar' },
      h('div', { className: 'bt-app-chips', role: 'group', 'aria-label': t('Category') },
        [['', 'All'], ...CATEGORIES].map(([id, label]) => h('button', { key: id || 'all', type: 'button', 'aria-pressed': category === id, onClick: () => selectCategory(id) }, t(label)))),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-tour': 'conn-custom', disabled: readOnly, onClick: () => { if (!readOnly) enterView('custom') } }, h(PlusIcon), t('Custom'))),
    body,
    dialog)
}

export const CONNECTORS_PAGE_CSS = `
.bt-apps{display:flex;flex-direction:column;gap:14px;container-type:inline-size}
.bt-app-bar{display:flex;align-items:center;gap:8px 16px}
.bt-app-bar>.bt-with-icon{flex:none;margin-left:auto}
.bt-app-chips{display:flex;flex-wrap:wrap;gap:2px;margin-left:-10px}
.bt-app-chips button{height:28px;padding:0 10px;border:0;border-radius:999px;background:none;color:var(--bt-ink-2);font:inherit;font-size:13px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-app-chips button:hover{color:var(--bt-ink)}
.bt-app-chips button[aria-pressed=true]{background:var(--bt-active);color:var(--bt-ink)}
.bt-app-section{display:flex;flex-direction:column;gap:4px;margin-top:6px}
.bt-app-section-head{display:flex;align-items:center;justify-content:space-between;min-height:28px}
.bt-app-section-head h3{margin:0;font-size:14px;line-height:20px;font-weight:600}
.bt-app-all{display:inline-flex;align-items:center;min-height:28px;border:0;border-radius:6px;background:none;padding:0 8px;margin-right:-8px;color:var(--bt-ink-3);font:inherit;font-size:12px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-app-all:hover{color:var(--bt-ink);background:var(--bt-hover)}
.bt-app-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;align-items:start}
@container (max-width:520px){.bt-app-grid{grid-template-columns:minmax(0,1fr)}}
.bt-app{position:relative;display:flex;align-items:center;gap:10px;min-height:60px;padding:10px 12px;border:.5px solid var(--bt-glass-rim);border-radius:12px;background:var(--bt-card);box-shadow:var(--bt-card-shadow);box-sizing:border-box;transition:border-color .14s ease,background-color .14s ease}
.bt-app:hover{border-color:var(--bt-line-2);background:color-mix(in srgb,var(--bt-hover) 45%,var(--bt-card))}
.bt-app-main{flex:1;min-width:0;display:flex;align-items:center;gap:12px;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.bt-app-icon{--bt-mark-ink:var(--bt-ink);flex:none;display:inline-flex;align-items:center;justify-content:center;border-radius:10px;background:var(--bt-card);box-shadow:inset 0 0 0 .5px var(--bt-line-2)}
.bt-app-icon svg{width:22px;height:22px}
.bt-app-text{min-width:0;display:flex;flex-direction:column;gap:1px}
.bt-app-name{display:inline-flex;align-items:center;gap:6px;font-size:14px;line-height:20px;color:var(--bt-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-app-status{font-size:12px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-app[data-state=error] .bt-app-status{color:var(--bt-danger)}
.bt-app-btn{flex:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;padding:0 12px;border:0;border-radius:999px;background:var(--bt-hover);color:var(--bt-ink);font:inherit;font-size:13px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-app-btn:hover:not(:disabled){background:var(--bt-active)}
.bt-app-btn:disabled{opacity:.5;cursor:default}
.bt-app-add{flex:none;width:28px;height:28px;padding:0;border:0;border-radius:50%;corner-shape:round;display:inline-flex;align-items:center;justify-content:center;background:var(--bt-hover);color:var(--bt-ink-2);cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-app-add:hover:not(:disabled){background:var(--bt-active);color:var(--bt-ink)}
.bt-app-add:disabled{opacity:.5;cursor:default}
.bt-app-add svg{width:14px;height:14px}
.bt-app-done,.bt-app-wait{flex:none;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;color:var(--bt-ink-3)}
.bt-app-done{color:var(--bt-green)}
.bt-app-done svg,.bt-app-wait svg{width:16px;height:16px}
.bt-app-spin{display:inline-flex;animation:bt-mem-spin .9s linear infinite}
.bt-app[data-fresh] .bt-app-icon{animation:bt-app-pop ${SPRING_POP.duration}ms ${SPRING_POP.easing}}
.bt-app[data-fresh]::after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(105deg,transparent 28%,color-mix(in srgb,var(--bt-ink) 7%,transparent) 44%,color-mix(in srgb,var(--bt-ink) 2%,transparent) 50%,color-mix(in srgb,var(--bt-ink) 7%,transparent) 56%,transparent 72%);background-size:300% 100%;border-radius:inherit;animation:bt-app-shine .9s cubic-bezier(.25,.8,.3,1) both}
.bt-app[data-fresh] .bt-app-done{animation:bt-app-done .4s ease-out}
@keyframes bt-app-pop{from{transform:scale(.86)}}
@keyframes bt-app-shine{0%{background-position:100% 0}100%{background-position:0 0}}
@keyframes bt-app-done{0%{opacity:.4;transform:scale(.94)}100%{opacity:1;transform:none}}
.bt-app-empty{margin:24px 0;text-align:center;font-size:13px;color:var(--bt-ink-3)}
.bt-app-custom .bt-connector-form{padding-left:0;gap:12px}
.bt-app-sub{display:flex;flex-direction:column;gap:16px;container-type:inline-size}
.bt-app-sub-head{display:flex;align-items:center;gap:4px;margin-left:-10px}
.bt-app-sub-head h3{margin:0;font-size:14px;line-height:20px;font-weight:600}
.bt-conn-detail{display:flex;flex-direction:column;gap:16px}
.bt-conn-hero{display:flex;align-items:center;gap:14px;padding:4px 2px}
.bt-conn-hero-icon{--bt-mark-ink:var(--bt-ink);flex:none;width:44px;height:44px;border-radius:12px;background:var(--bt-card);border:.5px solid var(--bt-line-2);box-shadow:var(--bt-card-shadow);display:inline-flex;align-items:center;justify-content:center;color:var(--bt-ink)}
.bt-conn-hero-icon svg{width:24px;height:24px}
.bt-conn-hero-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.bt-conn-hero-head{display:flex;align-items:center;gap:6px;min-width:0}
.bt-conn-hero-name{font-size:16px;line-height:22px;font-weight:600;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-conn-hero-about{margin:0;font-size:13px;line-height:18px;color:var(--bt-ink-2);text-wrap:pretty}
.bt-conn-hero-meta{display:flex;align-items:center;gap:6px;margin-top:2px;min-width:0;font-size:12px;line-height:16px;color:var(--bt-ink-3)}
.bt-conn-hero-meta[data-state=ready]{color:var(--bt-ink-2)}
.bt-conn-hero-meta[data-state=error]{color:var(--bt-danger)}
.bt-conn-hero-status{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-conn-hero-meta[data-state=error] .bt-conn-hero-status{white-space:normal}
.bt-conn-dot{flex:none;width:7px;height:7px;border-radius:50%;corner-shape:round;background:var(--bt-ink-3)}
.bt-conn-dot[data-state=ready]{background:var(--bt-green)}
.bt-conn-dot[data-state=error]{background:var(--bt-danger)}
.bt-conn-dot[data-state=needs-sign-in],.bt-conn-dot[data-state=needs-client]{background:var(--bt-star)}
.bt-conn-dot[data-state=off]{background:none;box-shadow:inset 0 0 0 1.5px var(--bt-ink-3)}
.bt-conn-dot[data-state=connecting]{background:var(--bt-accent);animation:bt-conn-breathe 1.4s ease-in-out infinite}
@keyframes bt-conn-breathe{50%{opacity:.35}}
.bt-conn-hero-actions{flex:none;display:inline-flex;align-items:center;gap:8px}
@container (max-width:460px){.bt-conn-hero{flex-wrap:wrap}.bt-conn-hero-actions{flex-basis:100%;justify-content:flex-end;padding-top:4px}}
.bt-conn-panel-card .bt-connector-form{padding:14px 16px}
.bt-conn-panel-card .bt-connector-device-panel{gap:10px}
.bt-conn-panel-card .bt-connector-code{font-size:17px;line-height:22px;padding:6px 14px}
.bt-conn-error{padding:10px 14px;border-radius:12px;background:var(--bt-danger-soft);color:var(--bt-danger);font-size:12px;line-height:17px}
.bt-conn-bot-row{gap:12px;flex-direction:row;align-items:center}
.bt-conn-bot-info{flex:1;min-width:0;display:flex;align-items:center;gap:8px}
.bt-conn-bot-name{font-size:13px;line-height:18px;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-connector-mark{--bt-mark-ink:var(--bt-ink)}
[data-bt-effects=off] .bt-app,[data-bt-effects=off] .bt-app *,[data-bt-effects=off] .bt-app::after,[data-bt-effects=off] .bt-conn-dot{animation:none!important;transition:none!important}
@media (prefers-reduced-motion:reduce){.bt-app[data-fresh]::after,.bt-app[data-fresh] .bt-app-icon,.bt-app[data-fresh] .bt-app-done,.bt-conn-dot{animation:none}}
`
