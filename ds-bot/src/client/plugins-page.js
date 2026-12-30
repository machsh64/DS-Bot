// Settings → Plugins: unified Bot plugin catalog & manager.
// Browser control gets its own live viewport stage + hot-swappable engine deck;
// general plugins use additive switches. Every plugin uses a custom multi-color
// mark that sits in refined grayscale when inactive and blooms into full brand
// color with a light sweep (matching Connectors) when activated or enabled.
import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Switch } from './bot-settings.js'
import { writeClipboard } from './dsh-primitives.js'
import { BotAvatar } from './mark.js'
import { PluginMark, browserMetaFor } from './plugin-marks.js'
import { isExternalBrowserPlugin } from './browser-plugin-mode.js'
import {
  CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, CopyIcon,
  PlusIcon, SearchIcon, SpinnerIcon, TrashIcon,
} from './icons.js'
import { Segmented } from './motion.js'
import { hostText, t } from './i18n.js'
import { isReservedCuaPlugin, isUnsupportedPlatform, pluginText as localizedField, shownPlugins } from './plugin-text.js'
import { DelayedLoading } from './delayed-loading.js'

const DISCOVER_PAGE_SIZE = 24

const CATEGORIES = [
  ['all', 'All'],
  ['browser', 'Browser'],
  ['tools', 'Tools'],
  ['productivity', 'Productivity'],
  ['dev', 'Developer'],
  ['data', 'Data'],
  ['other', 'Other'],
]

const CUSTOM_KINDS = [
  ['dsh', 'DSH / Bot package'],
  ['mcp', 'MCP server'],
]

const MCP_TRANSPORTS = [
  ['stdio', 'Local command'],
  ['streamable-http', 'HTTP server'],
]

const SLOT_CHOICES = [
  ['', 'General plugin'],
  ['browser', 'Browser slot'],
]

// Allow only safe npm / GitHub / plain path specs without spaces or shell metacharacters
// (safe across POSIX shells, PowerShell, and Windows Command Prompt). Pinned GitHub
// subpath specs (`github:owner/repo#<sha>&path:...`) allow `&` strictly in the `&path:`
// suffix (no `..`, `$`, backtick, backslash, `"`, `!`, or `%`) and use double quotes
// so `&` is safely escaped across POSIX shells, PowerShell, and Windows cmd.exe.
const SAFE_CLI_SPEC_RE = /^[A-Za-z0-9@._/:#+-]+$/
const SAFE_QUOTED_CLI_SPEC_RE = /^[A-Za-z0-9@._/:#+-]+&path:[A-Za-z0-9._/-]+$/

function pluginErrorText(raw) {
  if (!raw) return ''
  const text = String(raw).trim()
  if (text === 'unsupported-platform') return t('Not supported on this platform.')
  return hostText(text)
}
function safeExternalUrl(raw) {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text) return null
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    return parsed.toString()
  } catch {
    return null
  }
}

function installCommandFor(plugin) {
  if (plugin.installRegistry) return null
  const value = String(plugin.installSpec || plugin.packageName || '').trim()
  if (!value || value.startsWith('-')) return null
  if (SAFE_CLI_SPEC_RE.test(value)) return `dsh plugin add ${value}`
  if (SAFE_QUOTED_CLI_SPEC_RE.test(value)) {
    const subpath = value.slice(value.indexOf('&path:') + 6)
    const segs = subpath.split('/')
    if (segs.every(seg => seg && seg !== '.' && seg !== '..')) {
      return `dsh plugin add "${value}"`
    }
  }
  return null
}

function sourceKeyOf(plugin) {
  if (!plugin) return 'official'
  if (plugin.sourceId === 'official') return 'official'
  if (plugin.sourceId === 'bundled') return plugin.featured === true ? 'official' : 'bundled-community'
  if (plugin.sourceId === 'builtin' || plugin.sourceId === 'installed' || plugin.sourceId === 'runtime' || plugin.sourceId === 'custom') return null
  return plugin.sourceId || null
}

function isRecommendedPlugin(plugin) {
  return plugin?.featured === true && (plugin.sourceId === 'official' || plugin.sourceId === 'bundled')
}

function pluginMatchesQuery(plugin, needle) {
  if (!needle) return true
  const hay = [
    localizedField(plugin, 'name'),
    localizedField(plugin, 'description'),
    plugin.name,
    plugin.description,
    plugin.author,
    plugin.packageName,
    plugin.id,
    plugin.sourceName,
    ...(plugin.tags ?? []),
  ].filter(Boolean).join(' ').toLowerCase()
  return hay.includes(needle)
}

function pluginKindLabel(kind) {
  if (kind === 'builtin') return t('Built-in')
  if (kind === 'mcp') return 'MCP'
  if (kind === 'provider') return t('Native')
  return 'DSH'
}

function parseKeyValueLines(text) {
  const out = {}
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const sep = line.indexOf('=')
    const colon = line.indexOf(':')
    const idx = sep !== -1 && (colon === -1 || sep < colon) ? sep : colon
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    const val = line.slice(idx + 1).trim()
    if (key) out[key] = val
  }
  return out
}

// Plays one sweep + icon pop when a plugin transitions from inactive → active,
// matching Connectors' useJustConnected. Plugins that load already active stay still.
function useJustActivated(active) {
  const last = useRef(active)
  const [fresh, setFresh] = useState(false)
  useEffect(() => {
    const was = last.current
    last.current = active
    if (!active) {
      setFresh(false)
      return undefined
    }
    if (was) return undefined
    setFresh(true)
    const timer = setTimeout(() => setFresh(false), 1100)
    if (typeof timer === 'object' && timer?.unref) timer.unref()
    return () => clearTimeout(timer)
  }, [active])
  return fresh
}

// Plays one cross-color sweep on the Browser Control Stage when the active engine changes.
function useJustSwitched(key) {
  const last = useRef(key)
  const [fresh, setFresh] = useState(false)
  useEffect(() => {
    const was = last.current
    last.current = key
    if (!key) {
      setFresh(false)
      return undefined
    }
    if (!was || was === key) return undefined
    setFresh(true)
    const timer = setTimeout(() => setFresh(false), 1100)
    if (typeof timer === 'object' && timer?.unref) timer.unref()
    return () => clearTimeout(timer)
  }, [key])
  return fresh
}

function PluginIcon({ plugin, size = 36 }) {
  return h('span', {
    className: 'bt-plg-icon',
    style: size === 36 ? undefined : { width: size, height: size },
    'aria-hidden': true,
  }, h(PluginMark, { plugin }))
}

function BrowserStage({ plugin, slotStatus, slotError = null, isOff = false, onToggle = null, managerAvailable = false, busyId = null, readOnly = false, onActivateSlot = null, onInstall = null, onCopy = null, onConsent = null, toggleDisabled = false, onRetry = null, onUseBotBrowser = null, retryDisabled = false, onOpen }) {
  const fresh = useJustSwitched(isOff ? 'off' : (plugin?.id ?? ''))
  if (!plugin) return null
  const name = localizedField(plugin, 'name') || plugin.name || plugin.id
  const desc = localizedField(plugin, 'description') || plugin.description || ''
  const meta = browserMetaFor(plugin)
  const modeTrait = meta.traits[0] ? t(meta.traits[0]) : ''
  const unsupportedBlocked = isUnsupportedPlatform(plugin) && !plugin.enabled && !plugin.active
  const showConsent = Boolean(plugin.consentRequired && !plugin.killed && plugin.status !== 'unverifiable' && !unsupportedBlocked && !isReservedCuaPlugin(plugin))
  const needsInstall = Boolean(!plugin.installed && (plugin.kind === 'dsh' || plugin.kind === 'mcp') && !plugin.killed && plugin.status !== 'unverifiable' && !unsupportedBlocked && !isReservedCuaPlugin(plugin))
  const statusTone = showConsent
    ? 'warn'
    : slotStatus === 'error' || slotStatus === 'unavailable' || plugin.error
      ? 'error'
      : slotStatus === 'restart-required' || plugin.status === 'restart-required'
        ? 'warn'
        : isOff
          ? 'off'
          : 'ready'
  const statusLabel = showConsent
    ? t('Approval needed')
    : statusTone === 'error'
      ? t('Unavailable')
      : statusTone === 'warn'
        ? t('Restart required')
        : statusTone === 'off'
          ? t('Off')
          : t('In use')

  const stageEnd = (showConsent || needsInstall)
    ? h(PluginAction, {
      plugin,
      singleBrowser: false,
      managerAvailable,
      busyId,
      readOnly,
      onActivateSlot,
      onInstall,
      onToggle,
      onCopy,
      onConsent,
    })
    : (onToggle ? h(Switch, {
      on: Boolean(plugin.desired ?? !isOff),
      label: name,
      disabled: toggleDisabled,
      onChange: next => onToggle(plugin.id, next),
    }) : null)

  return h('div', {
    className: 'bt-plg-stage',
    'data-tone': statusTone,
    'data-fresh': fresh ? '' : undefined,
  },
  h('div', { className: 'bt-plg-stage-body' },
    h('button', {
      type: 'button',
      className: 'bt-plg-stage-main',
      title: desc || undefined,
      onClick: () => onOpen(plugin.id),
    },
    h(PluginIcon, { plugin, size: 40 }),
    h('div', { className: 'bt-plg-stage-copy' },
      h('span', { className: 'bt-plg-stage-head' },
        h('span', { className: 'bt-plg-stage-name' }, name),
        h('span', { className: 'bt-plg-stage-status' },
          h('span', { className: 'bt-plg-stage-dot', 'aria-hidden': true }),
          statusLabel)),
      (modeTrait || desc) ? h('span', { className: 'bt-plg-stage-traits' },
        [modeTrait, desc].filter(Boolean).join(' · ')) : null)),
    stageEnd ? h('div', { className: 'bt-plg-stage-end' }, stageEnd) : null),
  slotError ? h('div', { className: 'bt-plg-stage-alert', role: 'alert' },
    h('span', { className: 'bt-plg-stage-alert-text' }, slotError),
    (onUseBotBrowser || onRetry) ? h('div', { className: 'bt-plg-banner-actions' },
      onUseBotBrowser ? h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm',
        disabled: retryDisabled,
        onClick: onUseBotBrowser,
      }, t('Use Bot Browser')) : null,
      onRetry ? h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm',
        disabled: retryDisabled,
        onClick: onRetry,
      }, t('Try again')) : null) : null) : null)
}

function RefreshGlyph({ spinning }) {
  if (spinning) return h(SpinnerIcon)
  return h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M16 10a6 6 0 1 1-1.76-4.24L16 7.5' }),
    h('path', { d: 'M16 3.5v4h-4' }))
}

function Subview({ title = null, backLabel = null, onBack, end = null, children }) {
  return h('div', { className: 'bt-plg-subview' },
    h('div', { className: 'bt-plg-sub-head' },
      backLabel
        ? h('button', { type: 'button', className: 'bt-plg-back', onClick: onBack }, h(ChevronLeftIcon), backLabel)
        : h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back'), onClick: onBack }, h(ChevronLeftIcon)),
      title ? h('h3', null, title) : null,
      end ? h('div', { className: 'bt-plg-sub-end' }, end) : null),
    children)
}

function PluginAction({ plugin, singleBrowser = false, managerAvailable, busyId, readOnly, onActivateSlot, onInstall, onToggle, onCopy, onConsent }) {
  const name = localizedField(plugin, 'name') || plugin.name || plugin.id
  const isBusy = busyId === plugin.id
  const disabled = readOnly || busyId !== null
  const isSlot = Boolean(plugin.slot)

  // A killed plugin is stopped by the security kill list, unverifiable bytes are a
  // security failure, and a platform-incompatible disabled plugin cannot activate here:
  // none of them is an enableable preference, so omit the dead switch (an already-enabled
  // unsupported plugin keeps its switch so the user can turn it off).
  if (plugin.killed || plugin.status === 'unverifiable') return null
  // Legacy custom entries for DSH's Computer use bundle stay visible only so users can
  // open Details and remove them; host togglePluginInternal refuses toggling the Engine bundle.
  if (isReservedCuaPlugin(plugin)) return null
  if (isUnsupportedPlatform(plugin) && !plugin.enabled && !plugin.active) return null
  // Changed code, capabilities, execution tier, entry, or placement invalidates the
  // stored approval; an explicit Approve is the only path that re-consents, bound
  // server-side to the plugin exactly as it is now.
  if (plugin.consentRequired) {
    return h('button', {
      type: 'button',
      className: 'bt-plg-btn bt-plg-btn-approve',
      disabled,
      onClick: () => onConsent(plugin.id),
    }, isBusy ? t('Approving…') : t('Approve'))
  }

  if (singleBrowser && plugin.id === 'builtin:bot-browser') {
    return h(Switch, {
      on: Boolean(plugin.desired ?? plugin.active),
      label: name,
      disabled,
      onChange: next => onToggle(plugin.id, next),
    })
  }

  if (isSlot) {
    if (plugin.active && plugin.desired !== false) {
      return h('span', { className: 'bt-plg-btn bt-plg-btn-done' }, h(CheckIcon), t('In use'))
    }
    if (plugin.installed || plugin.kind === 'mcp') {
      return h('button', {
        type: 'button',
        className: 'bt-plg-btn',
        disabled,
        onClick: () => onActivateSlot(plugin.slot, plugin.id),
      }, isBusy ? t('Switching…') : t('Use'))
    }
    if (!managerAvailable && plugin.kind === 'dsh') {
      const cmd = installCommandFor(plugin)
      if (!cmd) return null
      return h('button', {
        type: 'button',
        className: 'bt-plg-btn',
        onClick: () => onCopy(cmd),
      }, h(CopyIcon), t('Copy install command'))
    }
    return h('button', {
      type: 'button',
      className: 'bt-plg-btn',
      disabled,
      onClick: () => onInstall(plugin),
    }, isBusy ? t('Installing…') : t('Install'))
  }

  if (!plugin.installed && plugin.kind === 'dsh') {
    if (!managerAvailable) {
      const cmd = installCommandFor(plugin)
      if (!cmd) return null
      return h('button', {
        type: 'button',
        className: 'bt-plg-btn',
        onClick: () => onCopy(cmd),
      }, h(CopyIcon), t('Copy install command'))
    }
    return h('button', {
      type: 'button',
      className: 'bt-plg-btn',
      disabled,
      onClick: () => onInstall(plugin),
    }, isBusy ? t('Installing…') : t('Install'))
  }

  if (!plugin.installed && plugin.kind === 'mcp') {
    return h('button', {
      type: 'button',
      className: 'bt-plg-btn',
      disabled,
      onClick: () => onInstall(plugin),
    }, isBusy ? t('Enabling…') : t('Add'))
  }

  return h(Switch, {
    on: plugin.kind === 'mcp' ? (plugin.desired ?? plugin.enabled) : plugin.enabled,
    label: name,
    disabled,
    onChange: next => onToggle(plugin.id, next),
  })
}

function PluginTile({ plugin, singleBrowser = false, showSourceMeta = false, compact = false, hint = null, managerAvailable, busyId, readOnly, onOpen, onActivateSlot, onInstall, onToggle, onCopy, onConsent }) {
  const name = localizedField(plugin, 'name') || plugin.name || plugin.id
  const desc = localizedField(plugin, 'description') || plugin.description || ''
  const isActive = Boolean(plugin.slot ? (plugin.active && plugin.desired !== false) : (plugin.installed && plugin.enabled))
  const externalBrowser = isExternalBrowserPlugin(plugin)
  const unsupportedPlatform = isUnsupportedPlatform(plugin)
  const unsupportedBlocked = unsupportedPlatform && !plugin.enabled && !plugin.active
  const reservedCua = isReservedCuaPlugin(plugin)
  const showConsentNeeded = Boolean(plugin.consentRequired && !plugin.killed && plugin.status !== 'unverifiable' && !unsupportedBlocked && !reservedCua)
  const fresh = useJustActivated(isActive)
  const unsupportedSuppressesConsentError = unsupportedBlocked && plugin.consentRequired && !plugin.killed && plugin.status !== 'unverifiable'
  const tileSourceKey = sourceKeyOf(plugin)
  const sourceBadge = showSourceMeta && !plugin.installed && !plugin.slot && tileSourceKey && tileSourceKey !== 'official' && tileSourceKey !== 'bundled-community'
    ? (plugin.sourceName || plugin.sourceId)
    : ''
  const alertSubtitle = unsupportedSuppressesConsentError
    ? t('Not supported on this platform.')
    : plugin.error
      ? pluginErrorText(plugin.error)
      : unsupportedPlatform
        ? t('Not supported on this platform.')
        : plugin.status === 'restart-required'
          ? t('Restart required')
          : ''
  const subtitle = alertSubtitle || sourceBadge || (compact ? (hint || desc) : '')
  const cardDesc = !compact && desc ? desc : ''
  const tone = plugin.status === 'error'
    || (plugin.status === 'unavailable' && (plugin.installed || plugin.desired || plugin.error))
    || plugin.killed
    || plugin.status === 'unverifiable'
    || unsupportedPlatform
    || (plugin.error && !showConsentNeeded)
    ? 'error'
    : plugin.status === 'restart-required' || showConsentNeeded ? 'warn' : undefined
  const blockedTag = plugin.killed || showConsentNeeded || plugin.status === 'unverifiable' || unsupportedPlatform

  const mainButton = h('button', {
    type: 'button',
    className: 'bt-plg-main',
    title: desc || undefined,
    onClick: () => onOpen(plugin.id),
  },
  h(PluginIcon, { plugin, size: 36 }),
  h('span', { className: 'bt-plg-text' },
    h('span', { className: 'bt-plg-name' },
      h('span', { className: 'bt-plg-label' }, name),
      externalBrowser && !blockedTag
        ? h('span', { className: 'bt-tag' }, t('External window')) : null,
      plugin.custom && !blockedTag
        ? h('span', { className: 'bt-tag' }, t('Added')) : null,
      plugin.killed ? h('span', { className: 'bt-tag', 'data-tone': 'error' }, t('Stopped')) : null,
      showConsentNeeded ? h('span', { className: 'bt-tag', 'data-tone': 'warn' }, t('Approval needed')) : null,
      plugin.status === 'unverifiable' ? h('span', { className: 'bt-tag', 'data-tone': 'error' }, t('Unverifiable')) : null,
      !plugin.killed && !showConsentNeeded && plugin.status !== 'unverifiable' && unsupportedPlatform
        ? h('span', { className: 'bt-tag', 'data-tone': 'error' }, t('Not supported')) : null),
    subtitle ? h('span', { className: 'bt-plg-sub' }, subtitle) : null))
  const action = h(PluginAction, { plugin, singleBrowser, managerAvailable, busyId, readOnly, onActivateSlot, onInstall, onToggle, onCopy, onConsent })

  if (compact) {
    return h('div', {
      className: 'bt-plg-tile',
      'data-active': isActive ? '' : undefined,
      'data-fresh': fresh ? '' : undefined,
      'data-error': tone === 'error' ? '' : undefined,
      'data-warn': tone === 'warn' ? '' : undefined,
    }, mainButton, action)
  }

  return h('div', {
    className: 'bt-plg-tile',
    'data-active': isActive ? '' : undefined,
    'data-fresh': fresh ? '' : undefined,
    'data-error': tone === 'error' ? '' : undefined,
    'data-warn': tone === 'warn' ? '' : undefined,
  },
  h('div', { className: 'bt-plg-tile-head' }, mainButton, action),
  cardDesc ? h('p', { className: 'bt-plg-desc' }, cardDesc) : null)
}

function PluginDetailView({ plugin, bots, singleBrowser = false, suppressHeroError = false, managerAvailable, busyId, readOnly, onBack, onActivateSlot, onInstall, onToggle, onUpdate, onRemove, onBotToggle, onCopy, onConsent, Section, Row }) {
  const [confirmRemove, setConfirmRemove] = useState(false)
  const name = localizedField(plugin, 'name') || plugin.name || plugin.id
  const desc = localizedField(plugin, 'description') || plugin.description || ''
  const disabled = readOnly || busyId !== null
  const offSet = useMemo(() => new Set(plugin.offFor ?? []), [plugin.offFor])
  const homepageUrl = safeExternalUrl(plugin.homepage)
  const repoUrl = safeExternalUrl(plugin.repository)

  const sourceKey = sourceKeyOf(plugin)
  const sourceLabel = sourceKey === 'bundled-community'
    ? t('Community plugins')
    : (sourceKey && sourceKey !== 'official'
      ? (plugin.sourceName || plugin.sourceId)
      : null)
  const metaParts = [
    pluginKindLabel(plugin.kind),
    plugin.version ? `v${plugin.version}` : null,
    plugin.verified ? t('Verified') : null,
    plugin.author || null,
    sourceLabel,
  ].filter(Boolean).join(' · ')

  const hasDetailRows = Boolean(
    plugin.slot === 'browser'
    || plugin.packageName
    || (plugin.installSpec && plugin.installSpec !== plugin.packageName)
    || plugin.mcp?.url
    || plugin.mcp?.command
    || plugin.toolPrefixes?.length
    || homepageUrl
    || repoUrl
    || (plugin.updatable && plugin.installed)
    || plugin.removable,
  )

  const isActive = Boolean(plugin.slot ? (plugin.active && plugin.desired !== false) : (plugin.installed && plugin.enabled))
  const unsupportedPlatform = isUnsupportedPlatform(plugin)
  const unsupportedBlocked = unsupportedPlatform && !plugin.enabled && !plugin.active
  const showConsentBanner = Boolean(plugin.consentRequired && !plugin.killed && plugin.status !== 'unverifiable' && !unsupportedBlocked && !isReservedCuaPlugin(plugin))
  const detailErrText = (unsupportedBlocked && plugin.consentRequired && !plugin.killed && plugin.status !== 'unverifiable')
    ? t('Not supported on this platform.')
    : plugin.error
      ? pluginErrorText(plugin.error)
      : unsupportedPlatform
        ? t('Not supported on this platform.')
        : ''

  return h(Subview, { backLabel: t('Plugins'), onBack },
    h('div', { className: 'bt-set-card bt-plg-detail-hero' },
      h('div', { className: 'bt-plg-detail-top', 'data-active': isActive ? '' : undefined },
        h(PluginIcon, { plugin, size: 44 }),
        h('div', { className: 'bt-plg-detail-title' },
          h('span', { className: 'bt-plg-detail-name' }, name),
          metaParts ? h('span', { className: 'bt-plg-detail-meta' }, metaParts) : null),
        showConsentBanner
          ? null
          : h(PluginAction, { plugin, singleBrowser, managerAvailable, busyId, readOnly, onActivateSlot, onInstall, onToggle, onCopy, onConsent })),
      detailErrText && !showConsentBanner && !suppressHeroError ? h('div', { className: 'bt-plg-detail-err', role: 'alert' }, detailErrText) : null),
    showConsentBanner ? h('div', { className: 'bt-plg-banner', 'data-tone': 'warn', role: 'alert' },
      h('span', null, plugin.error
        ? hostText(plugin.error)
        : t('This plugin changed since it was approved — its capabilities, execution tier, executable entry, content, or placement. It stays stopped until you approve the plugin exactly as it is now.')),
      h('div', { className: 'bt-plg-banner-actions' },
        h('button', {
          type: 'button',
          className: 'bt-send bt-soft-sm',
          disabled,
          onClick: () => onConsent(plugin.id),
        }, busyId === plugin.id ? t('Approving…') : t('Approve')))) : null,
    desc ? h('p', { className: 'bt-plg-about' }, desc) : null,
    plugin.unpinnedSpec ? h('p', { className: 'bt-plg-note' },
      t('Runs the latest published version at start time; approval does not pin exact bytes.')) : null,
    plugin.supportsPerBot && plugin.installed && bots.length > 0
      ? h(Section, { title: t('Bot access') },
        bots.map(bot => {
          const on = !offSet.has(bot.id)
          return h('div', { key: bot.id, className: 'bt-set-row bt-plg-bot-row' },
            h('span', { className: 'bt-plg-bot-who' }, h(BotAvatar, { bot, size: 24, badge: false, live: false }), h('span', null, bot.name)),
            h(Switch, {
              on,
              label: `${bot.name} — ${name}`,
              disabled,
              onChange: next => onBotToggle(plugin.id, bot.id, next),
            }))
        }))
      : null,
    hasDetailRows
      ? h(Section, { title: t('Details') },
        plugin.slot === 'browser'
          ? h(Row, { label: t('Browser window') },
            h('span', { className: 'bt-chip' }, isExternalBrowserPlugin(plugin) ? t('External window') : t('Sidebar browser')))
          : null,
        plugin.packageName ? h(Row, { label: t('Package') }, h('code', { className: 'bt-plg-code' }, plugin.packageName)) : null,
        plugin.installSpec && plugin.installSpec !== plugin.packageName ? h(Row, { label: t('Source') }, h('code', { className: 'bt-plg-code' }, plugin.installSpec)) : null,
        plugin.mcp?.url ? h(Row, { label: t('URL') }, h('code', { className: 'bt-plg-code' }, plugin.mcp.url)) : null,
        plugin.mcp?.command ? h(Row, { label: t('Command') }, h('code', { className: 'bt-plg-code' }, [plugin.mcp.command, ...(plugin.mcp.args ?? [])].join(' '))) : null,
        plugin.toolPrefixes?.length ? h(Row, { label: t('Tools') }, h('code', { className: 'bt-plg-code' }, plugin.toolPrefixes.join(', '))) : null,
        plugin.execution ? h(Row, { label: t('Execution tier') }, h('span', { className: 'bt-chip' }, plugin.execution)) : null,
        homepageUrl ? h(Row, { label: t('Homepage') }, h('a', { className: 'bt-plg-link', href: homepageUrl, target: '_blank', rel: 'noopener noreferrer' }, homepageUrl)) : null,
        repoUrl && repoUrl !== homepageUrl ? h(Row, { label: t('Repository') }, h('a', { className: 'bt-plg-link', href: repoUrl, target: '_blank', rel: 'noopener noreferrer' }, repoUrl)) : null,
        (plugin.updatable && plugin.installed) || plugin.removable
          ? h('div', { className: 'bt-plg-detail-foot' },
            plugin.updatable && plugin.installed ? h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              disabled,
              onClick: () => onUpdate(plugin.id),
            }, t('Update')) : null,
            plugin.removable ? (confirmRemove
              ? h('span', { className: 'bt-plg-confirm' },
                h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setConfirmRemove(false) }, t('Cancel')),
                h('button', {
                  type: 'button',
                  className: 'bt-soft bt-soft-sm bt-danger-btn',
                  disabled,
                  onClick: () => { setConfirmRemove(false); onRemove(plugin.id) },
                }, t('Confirm remove')))
              : h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm bt-with-icon',
                disabled,
                onClick: () => setConfirmRemove(true),
              }, h(TrashIcon), t('Remove'))) : null)
          : null)
      : null)
}

function AddCustomSection({ view, busy, readOnly, onBack, onSaveCustom, onInstallDirect, onSaveSource, onRemoveSource, Section, Row }) {
  const [kind, setKind] = useState('dsh')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [name, setName] = useState('')
  const [slot, setSlot] = useState('')
  const [spec, setSpec] = useState('')
  const [prefixes, setPrefixes] = useState('')
  const [transport, setTransport] = useState('stdio')
  const [command, setCommand] = useState('')
  const [args, setArgs] = useState('')
  const [envText, setEnvText] = useState('')
  const [url, setUrl] = useState('')
  const [headersText, setHeadersText] = useState('')
  const [sourceName, setSourceName] = useState('')
  const [sourceUrl, setSourceUrl] = useState('')
  const [localError, setLocalError] = useState('')
  const mountedRef = useRef(true)
  const specRef = useRef(spec)
  specRef.current = spec
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const disabled = readOnly || busy || !view

  const clearLocalError = () => {
    if (mountedRef.current) setLocalError('')
  }
  const resetCustomForm = (expectedSpec = null) => {
    if (!mountedRef.current) return
    setLocalError('')
    if (expectedSpec !== null && specRef.current.trim() !== expectedSpec) return
    specRef.current = ''
    setName('')
    setSpec('')
    setPrefixes('')
    setCommand('')
    setArgs('')
    setEnvText('')
    setUrl('')
    setHeadersText('')
  }

  const submitCustom = async (event) => {
    event.preventDefault()
    if (disabled) return
    setLocalError('')
    try {
      if (kind === 'dsh') {
        const cleanSpec = spec.trim()
        if (!cleanSpec) { setLocalError(t('Enter a package name, GitHub repository, or local path.')); return }
        const visibleName = showAdvanced ? name.trim() : ''
        const visibleSlot = showAdvanced ? (slot || null) : null
        const visiblePrefixes = showAdvanced ? prefixes : ''
        const hasMeta = Boolean(visibleName || visibleSlot || visiblePrefixes.trim())
        if (view?.managerAvailable) {
          const result = await onInstallDirect({
            spec: cleanSpec,
            ...(hasMeta ? {
              customMeta: {
                name: visibleName || cleanSpec,
                slot: visibleSlot,
                toolPrefixes: visiblePrefixes,
              },
            } : {}),
          }, { onApprovedSuccess: () => resetCustomForm(cleanSpec), onClearError: clearLocalError })
          if (result?.pendingApproval) return
        } else {
          await onSaveCustom({
            kind: 'dsh',
            name: visibleName || cleanSpec,
            spec: cleanSpec,
            packageName: cleanSpec,
            slot: visibleSlot,
            toolPrefixes: visiblePrefixes,
          })
        }
      } else {
        const body = {
          kind: 'mcp',
          name: name.trim(),
          slot: slot || null,
          toolPrefixes: prefixes,
          transport,
          ...(transport === 'stdio'
            ? { command: command.trim(), args, env: parseKeyValueLines(envText) }
            : { url: url.trim(), headers: parseKeyValueLines(headersText) }),
        }
        await onSaveCustom(body)
      }
      resetCustomForm()
    } catch (error) {
      setLocalError(hostText(error?.message ?? String(error)))
    }
  }

  const submitSource = async (event) => {
    event.preventDefault()
    if (disabled) return
    setLocalError('')
    try {
      await onSaveSource({ name: sourceName.trim(), url: sourceUrl.trim() })
      setSourceName('')
      setSourceUrl('')
    } catch (error) {
      setLocalError(hostText(error?.message ?? String(error)))
    }
  }

  const customSources = view?.sources ?? []

  return h(Subview, { title: t('Custom plugin'), onBack },
    localError ? h('div', { className: 'bt-plg-banner', 'data-tone': 'error', role: 'alert' },
      h('span', null, pluginErrorText(localError))) : null,
    h(Section, { title: t('Package or repository') },
      h('form', { className: 'bt-plg-form', onSubmit: submitCustom },
        kind === 'dsh'
          ? h('div', { className: 'bt-plg-quick-install' },
            h('input', {
              className: 'bt-input',
              type: 'text',
              'aria-label': t('Package or repository'),
              disabled,
              value: spec,
              placeholder: 'npm-package / github:owner/repo',
              onChange: e => { specRef.current = e.target.value; setSpec(e.target.value) },
            }),
            h('button', { type: 'submit', className: 'bt-send bt-soft-sm bt-with-icon', disabled },
              h(PlusIcon), view?.managerAvailable ? t('Install') : t('Add')))
          : null,
        h('div', { className: 'bt-plg-adv-row' },
          h('button', {
            type: 'button',
            className: 'bt-plg-adv-toggle',
            'aria-expanded': showAdvanced,
            onClick: () => {
              if (showAdvanced) setKind('dsh')
              setShowAdvanced(open => !open)
            },
          }, showAdvanced ? h(ChevronDownIcon) : h(ChevronRightIcon), t('Advanced'))),
        showAdvanced ? [
          h(Row, { key: 'kind', label: t('Type') },
            h(Segmented, { label: t('Type'), value: kind },
              CUSTOM_KINDS.map(([id, label]) => h('button', {
                key: id, type: 'button', 'aria-pressed': kind === id, disabled, onClick: () => setKind(id),
              }, t(label))))),
          h(Row, { key: 'name', label: t('Name') },
            h('input', {
              className: 'bt-input bt-plg-field',
              type: 'text',
              'aria-label': t('Name'),
              disabled,
              value: name,
              placeholder: kind === 'dsh' ? t('Optional display name') : t('Plugin name'),
              onChange: e => setName(e.target.value),
            })),
          ...(kind === 'mcp'
            ? [
              h(Row, { key: 'transport', label: t('Transport') },
                h(Segmented, { label: t('Transport'), value: transport },
                  MCP_TRANSPORTS.map(([id, label]) => h('button', {
                    key: id, type: 'button', 'aria-pressed': transport === id, disabled, onClick: () => setTransport(id),
                  }, t(label))))),
              ...(transport === 'stdio'
                ? [
                  h(Row, { key: 'cmd', label: t('Command') },
                    h('input', { className: 'bt-input bt-plg-field', type: 'text', 'aria-label': t('Command'), disabled, value: command, placeholder: 'npx', onChange: e => setCommand(e.target.value) })),
                  h(Row, { key: 'args', label: t('Arguments') },
                    h('input', { className: 'bt-input bt-plg-field', type: 'text', 'aria-label': t('Arguments'), disabled, value: args, placeholder: '-y @org/mcp-server', onChange: e => setArgs(e.target.value) })),
                  h(Row, { key: 'env', label: t('Environment') },
                    h('textarea', { className: 'bt-input bt-input-area bt-plg-field', rows: 2, 'aria-label': t('Environment'), disabled, value: envText, placeholder: 'API_TOKEN=$DSH_SECRET_MY_TOKEN', onChange: e => setEnvText(e.target.value) })),
                ]
                : [
                  h(Row, { key: 'url', label: t('Server URL') },
                    h('input', { className: 'bt-input bt-plg-field', type: 'url', 'aria-label': t('Server URL'), disabled, value: url, placeholder: 'https://example.com/mcp', onChange: e => setUrl(e.target.value) })),
                  h(Row, { key: 'headers', label: t('Headers') },
                    h('textarea', { className: 'bt-input bt-input-area bt-plg-field', rows: 2, 'aria-label': t('Headers'), disabled, value: headersText, placeholder: 'Authorization=Bearer $DSH_SECRET_TOKEN', onChange: e => setHeadersText(e.target.value) })),
                ]),
            ]
            : []),
          h(Row, { key: 'slot', label: t('Slot') },
            h(Segmented, { label: t('Slot'), value: slot },
              SLOT_CHOICES.map(([id, label]) => h('button', {
                key: id || 'general', type: 'button', 'aria-pressed': slot === id, disabled, onClick: () => setSlot(id),
              }, t(label))))),
          h(Row, { key: 'prefixes', label: t('Tool prefixes') },
            h('input', {
              className: 'bt-input bt-plg-field',
              type: 'text',
              'aria-label': t('Tool prefixes'),
              disabled,
              value: prefixes,
              placeholder: 'my_tool_, browser_',
              onChange: e => setPrefixes(e.target.value),
            })),
          kind === 'mcp' ? h('div', { key: 'foot', className: 'bt-browser-form-foot' },
            h('button', { type: 'submit', className: 'bt-send bt-soft-sm bt-with-icon', disabled },
              h(PlusIcon), t('Add'))) : null,
        ] : null)),
    h(Section, { title: t('Plugin registries') },
      ...customSources.map(src => h(Row, { key: src.id, label: src.name, hint: src.url },
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled,
          onClick: () => onRemoveSource(src.id),
        }, t('Remove')))),
      h('form', { className: 'bt-plg-source-form', onSubmit: submitSource },
        h('input', { className: 'bt-input', type: 'text', 'aria-label': t('Registry name'), disabled, value: sourceName, placeholder: t('Registry name'), onChange: e => setSourceName(e.target.value) }),
        h('input', { className: 'bt-input', type: 'url', 'aria-label': t('Server URL'), disabled, value: sourceUrl, placeholder: 'https://example.com/registry.json', onChange: e => setSourceUrl(e.target.value) }),
        h('button', { type: 'submit', className: 'bt-soft bt-soft-sm', disabled: disabled || !sourceUrl.trim() }, t('Add source')))))
}

function InstalledSummary({ plugins, count, onClick }) {
  if (count === 0) return null
  return h('button', { type: 'button', className: 'bt-plg-summary', onClick },
    h('span', { className: 'bt-plg-stack', 'aria-hidden': true },
      plugins.slice(0, 3).map(p => h(PluginIcon, { key: p.id, plugin: p, size: 22 }))),
    t('{count} installed', { count }),
    h(ChevronRightIcon))
}

// `only`: one plugin by itself, for the Settings input.
export function PluginsPage({ roster, actions, Section, Row, only = null, initialFilter = null, openEnginePlugins = null, windowPlugins = null, engineDiagnostics = null, ownWindow = Boolean(globalThis.dsBotApp), viewCache }) {
  const [view, setView] = useState(() => viewCache?.current ?? null)
  const [loading, setLoading] = useState(view === null)
  const [error, setError] = useState('')
  const [pendingApproval, setPendingApproval] = useState(null)
  const [subview, setSubview] = useState(null) // null | 'add' | 'installed' | { plugin: id }
  const [category, setCategory] = useState(initialFilter === 'browser' ? 'browser' : 'all')
  const [sourceFilter, setSourceFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [discoverLimit, setDiscoverLimit] = useState(DISCOVER_PAGE_SIZE)
  const [busyId, setBusyId] = useState(null)
  const [refreshing, setRefreshing] = useState(false)
  const aliveRef = useRef(true)
  const seqRef = useRef(0)
  const busySeqRef = useRef(0)
  const hasViewRef = useRef(view !== null)
  const busyRef = useRef(false)
  busyRef.current = busyId !== null
  const readOnly = Boolean(roster?.readOnly)
  const livePluginsKey = JSON.stringify(roster?.plugins ?? null)
  const lastLiveKeyRef = useRef(livePluginsKey)
  const receiveView = useCallback((next) => {
    hasViewRef.current = true
    if (viewCache) viewCache.current = next
    setView(next)
  }, [viewCache])

  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  useEffect(() => {
    if (initialFilter === 'browser') {
      setCategory('browser')
      setSubview(null)
    }
  }, [initialFilter])

  const load = useCallback((refresh = false, { keepError = false } = {}) => {
    if (!actions.pluginsList) {
      setLoading(false)
      return Promise.resolve()
    }
    const seq = ++seqRef.current
    if (refresh) setRefreshing(true)
    else if (!hasViewRef.current) setLoading(true)
    if (!keepError) setError('')
    return Promise.resolve(refresh && actions.pluginsCatalogRefresh ? actions.pluginsCatalogRefresh() : actions.pluginsList(refresh))
      .then((next) => {
        if (!aliveRef.current || seq !== seqRef.current) return
        if (next) receiveView(next)
      })
      .catch((failure) => {
        if (!aliveRef.current || seq !== seqRef.current) return
        setError(hostText(failure?.message ?? String(failure)))
      })
      .finally(() => {
        if (!aliveRef.current || seq !== seqRef.current) return
        setLoading(false)
        setRefreshing(false)
      })
  }, [actions, receiveView])

  useEffect(() => { void load(false) }, [load])

  // Refresh the detailed plugin view if another window updates live plugin state while open.
  useEffect(() => {
    if (lastLiveKeyRef.current === livePluginsKey) return
    lastLiveKeyRef.current = livePluginsKey
    if (hasViewRef.current && !busyRef.current) void load(false)
  }, [livePluginsKey, load])

  const exec = (id, promise, { onError } = {}) => {
    const seq = ++seqRef.current
    const busySeq = ++busySeqRef.current
    setBusyId(id)
    setError('')
    return Promise.resolve(promise)
      .then((res) => {
        if (!aliveRef.current || seq !== seqRef.current) return res
        const nextView = res?.view ?? (res?.plugins ? res : null)
        if (nextView) {
          receiveView(nextView)
        } else {
          return load(false).then(() => res)
        }
        return res
      })
      .catch((failure) => {
        if (!aliveRef.current || seq !== seqRef.current) throw failure
        const handled = onError?.(failure) === true
        if (!handled) setError(hostText(failure?.message ?? String(failure)))
        throw failure
      })
      .finally(() => {
        if (aliveRef.current && busySeq === busySeqRef.current) setBusyId(null)
      })
  }

  const runInstall = (body, busyKey, { suppressError = false, onApprovedSuccess = null, onClearError = null } = {}) => {
    if (!body?.approvedBuilds) setPendingApproval(null)
    let pendingTriggered = false
    return exec(busyKey, actions.pluginsInstall(body), {
      onError(failure) {
        const pending = failure?.details?.pendingBuilds
        if (Array.isArray(pending) && pending.length > 0) {
          pendingTriggered = true
          setPendingApproval({ body, busyKey, packages: pending, onApprovedSuccess, onClearError })
          return true
        }
        setPendingApproval(null)
        return suppressError
      },
    }).then((res) => {
      if (aliveRef.current) setPendingApproval(null)
      return res
    }, (failure) => {
      if (pendingTriggered) return { pendingApproval: true }
      throw failure
    })
  }

  const handleActivateSlot = (slot, id) => {
    void exec(id, actions.pluginsSlotSet(slot, id)).catch(() => { void load(false, { keepError: true }) })
  }
  const handleInstall = (plugin) => {
    void runInstall({
      id: plugin.id,
      spec: plugin.installSpec,
      ...(plugin.installRegistry ? { registry: plugin.installRegistry } : {}),
    }, plugin.id).catch(() => {})
  }
  const handleApproveBuilds = () => {
    if (!pendingApproval) return
    const { body, busyKey, packages, onApprovedSuccess, onClearError } = pendingApproval
    onClearError?.()
    void runInstall({ ...body, approvedBuilds: packages }, busyKey, { onApprovedSuccess, onClearError }).then((res) => {
      if (aliveRef.current && !res?.pendingApproval) onApprovedSuccess?.()
    }, () => {})
  }
  const handleToggle = (id, enabled) => {
    void exec(id, actions.pluginsToggle(id, enabled)).catch(() => { void load(false, { keepError: true }) })
  }
  const handleConsent = (id) => { void exec(id, actions.pluginsConsent(id)).catch(() => {}) }
  const handleUpdate = (id) => { void exec(id, actions.pluginsUpdate(id)).catch(() => {}) }
  const handleRemove = (id) => {
    void exec(id, actions.pluginsRemove(id)).then(() => {
      if (aliveRef.current && subview?.plugin === id) setSubview(null)
    }, () => {})
  }
  const handleBotToggle = (id, botId, enabled) => { void exec(id, actions.pluginsBotToggle(id, botId, enabled)).catch(() => {}) }
  const handleRetry = () => { void exec('retry', actions.pluginsRetry()).catch(() => {}) }
  const handleCopy = (cmd) => {
    const copy = typeof writeClipboard === 'function'
      ? writeClipboard(cmd)
      : (typeof navigator !== 'undefined' && navigator.clipboard?.writeText ? navigator.clipboard.writeText(cmd).then(() => true, () => false) : Promise.resolve(false))
    void Promise.resolve(copy).then((ok) => {
      if (ok) actions.notice?.(t('Copied command'))
    }, () => {})
  }

  const plugins = useMemo(
    () => shownPlugins(view, { ownWindow }),
    [view, ownWindow],
  )
  const bots = roster?.bots ?? []
  const browserSlot = view?.slots?.browser
  const activeBrowserPlugin = plugins.find(p => p.id === browserSlot?.active)
  const desiredBrowserPlugin = browserSlot?.desired ? plugins.find(p => p.id === browserSlot.desired) : null
  const botBrowserPlugin = plugins.find(p => p.id === 'builtin:bot-browser')
  const hasPendingRestart = Boolean(
    browserSlot?.status === 'restart-required'
    || roster?.plugins?.pendingRestart
    || plugins.some(p => p.status === 'restart-required'),
  )
  const catalogErrors = (view?.catalog?.errors ?? []).filter(e => e.sourceId !== 'official' || !view?.catalog?.offline)

  // Only show categories that actually have plugins (plus All and Browser).
  const availableCategories = useMemo(() => {
    const present = new Set(['all', 'browser'])
    for (const p of plugins) {
      if (p.id === 'builtin:readonly') continue
      if (p.slot) present.add(p.slot)
      if (p.category) present.add(p.category)
    }
    return CATEGORIES.filter(([id]) => present.has(id))
  }, [plugins])

  useEffect(() => {
    if (!view || loading) return
    if (category !== 'all' && !availableCategories.some(([id]) => id === category)) {
      setCategory('all')
    }
  }, [view, loading, category, availableCategories])

  // `builtin:readonly` is the internal read-only fallback when Bot Browser is turned off
  // or fails — hide it from installed counts and the browser tile grid so users see one
  // clean built-in browser control plugin (`Bot Browser`) unless they add third-party ones.
  const allVisibleBrowsers = useMemo(
    () => plugins.filter(p => p.slot === 'browser' && p.id !== 'builtin:readonly'),
    [plugins],
  )
  const singleBrowserMode = allVisibleBrowsers.length <= 1
  const stagePlugin = activeBrowserPlugin && activeBrowserPlugin.id !== 'builtin:readonly'
    ? activeBrowserPlugin
    : (desiredBrowserPlugin && desiredBrowserPlugin.id !== 'builtin:readonly'
      ? desiredBrowserPlugin
      : (botBrowserPlugin ?? activeBrowserPlugin))
  const stageIsFallbackForUnlistedDesired = Boolean(
    !desiredBrowserPlugin
    && browserSlot?.desired
    && stagePlugin?.id === 'builtin:bot-browser'
    && browserSlot.desired !== 'builtin:bot-browser'
    && browserSlot.desired !== 'builtin:readonly',
  )
  const stageIsOff = Boolean(
    stagePlugin?.id === 'builtin:bot-browser'
    && browserSlot?.active === 'builtin:readonly'
    && (!browserSlot?.desired || browserSlot.desired === 'builtin:readonly' || stageIsFallbackForUnlistedDesired),
  )
  const stageSlotStatus = stageIsOff ? 'ready' : browserSlot?.status

  const installedAll = useMemo(
    () => plugins.filter(p => p.id !== 'builtin:readonly' && (p.installed || p.active)),
    [plugins],
  )
  const activeInstalledIcons = useMemo(
    () => installedAll.filter(p => p.active || (!p.slot && p.enabled)).concat(installedAll.filter(p => !p.active && (p.slot || !p.enabled))),
    [installedAll],
  )

  const availableSources = useMemo(() => {
    const map = new Map()
    let hasThirdPartySource = false
    for (const p of plugins) {
      const key = sourceKeyOf(p)
      if (!key) continue
      if (key !== 'official' && key !== 'bundled-community') hasThirdPartySource = true
      if (map.has(key)) continue
      map.set(key, key === 'official'
        ? t('Official')
        : (key === 'bundled-community' ? t('Community plugins') : (p.sourceName || key)))
    }
    if (!hasThirdPartySource || map.size <= 1) return []
    return [['all', t('All sources')], ...map.entries()]
  }, [plugins])

  useEffect(() => {
    if (!view || loading) return
    if (sourceFilter !== 'all' && !availableSources.some(([id]) => id === sourceFilter)) {
      setSourceFilter('all')
    }
  }, [view, loading, sourceFilter, availableSources])

  const normalizedQuery = query.trim().toLowerCase()
  const filtered = useMemo(
    () => plugins.filter((p) => {
      if (category !== 'all' && p.category !== category && p.slot !== category) return false
      if (sourceFilter !== 'all') {
        const key = sourceKeyOf(p)
        if (key !== sourceFilter) return false
      }
      if (normalizedQuery && !pluginMatchesQuery(p, normalizedQuery)) return false
      return true
    }),
    [plugins, category, sourceFilter, normalizedQuery],
  )

  const browserList = useMemo(
    () => filtered.filter(p => p.slot === 'browser' && p.id !== 'builtin:readonly'),
    [filtered],
  )
  const generalInstalled = useMemo(
    () => filtered.filter(p => !p.slot && p.installed),
    [filtered],
  )
  const generalDiscover = useMemo(
    () => filtered.filter(p => !p.slot && !p.installed && !p.builtin),
    [filtered],
  )
  // Only entries marked `featured` by the official/bundled DS Bot registry appear in
  // Recommended; external links cataloged in the registry and third-party community
  // sources always render separately under Community plugins.
  const recommendedDiscover = useMemo(
    () => generalDiscover.filter(isRecommendedPlugin),
    [generalDiscover],
  )
  const communityDiscover = useMemo(
    () => generalDiscover.filter(p => !isRecommendedPlugin(p)),
    [generalDiscover],
  )

  useEffect(() => {
    if (!view || loading || !subview?.plugin) return
    if (!plugins.some(p => p.id === subview.plugin)) setSubview(null)
  }, [view, loading, subview, plugins])

  const onlyPlugin = only !== null ? plugins.find(entry => entry.id === only) ?? null : null
  const detailPlugin = subview?.plugin ? plugins.find(p => p.id === subview.plugin) : null
  const focusedPlugin = detailPlugin ?? onlyPlugin
  const inMainView = only === null && !detailPlugin && subview !== 'add' && subview !== 'installed'
  const showBrowserSection = (category === 'all' || category === 'browser') && browserList.length > 0
  const stageShownInMain = inMainView && showBrowserSection && Boolean(stagePlugin) && !normalizedQuery && sourceFilter === 'all'
  const browserSlotError = browserSlot?.status === 'error' || browserSlot?.status === 'unavailable'
    ? pluginErrorText(browserSlot.error || t('Active browser plugin failed to load.'))
    : null
  const canFallbackToBotBrowser = Boolean(
    browserSlotError
    && botBrowserPlugin
    && botBrowserPlugin.available !== false
    && !botBrowserPlugin.killed
    && botBrowserPlugin.status !== 'unverifiable'
    && browserSlot?.desired
    && browserSlot.desired !== 'builtin:bot-browser'
    && browserSlot.desired !== 'builtin:readonly',
  )
  const handleUseBotBrowser = canFallbackToBotBrowser
    ? () => handleActivateSlot('browser', 'builtin:bot-browser')
    : null
  const focusedMatchesBrowserSlot = Boolean(
    focusedPlugin?.slot === 'browser'
    && (focusedPlugin.id === browserSlot?.desired || (!desiredBrowserPlugin && focusedPlugin.id === stagePlugin?.id)),
  )
  const showSlotErrorBanner = Boolean(
    browserSlotError
    && !stageShownInMain
    && (focusedPlugin
      ? focusedMatchesBrowserSlot
      : (only === null && subview !== 'add' && (subview === 'installed' || category === 'all' || category === 'browser'))),
  )
  const showRestartBanner = Boolean(
    only === null
      ? hasPendingRestart
      : (focusedPlugin?.status === 'restart-required'
        || (focusedPlugin?.slot === 'browser' && browserSlot?.status === 'restart-required' && browserSlot?.desired === focusedPlugin.id)),
  )
  const showReadOnlyBanner = Boolean(readOnly && only === null)
  const showCatalogErrorsBanner = Boolean(catalogErrors.length > 0 && only === null && !detailPlugin)

  const banners = [
    showReadOnlyBanner ? h('div', { key: 'ro', className: 'bt-plg-banner', 'data-tone': 'warn', role: 'status' },
      h('span', null, hostText(roster.readOnly))) : null,
    error ? h('div', { key: 'err', className: 'bt-plg-banner', 'data-tone': 'error', role: 'alert' },
      h('span', null, pluginErrorText(error)),
      h('button', { type: 'button', className: 'bt-x', 'aria-label': t('Dismiss'), onClick: () => setError('') }, '×')) : null,
    pendingApproval ? h('div', { key: 'approval', className: 'bt-plg-banner', 'data-tone': 'warn', role: 'alert' },
      h('span', null, t('Build scripts require approval for: {packages}', { packages: pendingApproval.packages.join(', ') })),
      h('div', { className: 'bt-plg-banner-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busyId !== null, onClick: () => setPendingApproval(null) }, t('Cancel')),
        h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: readOnly || busyId !== null, onClick: handleApproveBuilds }, t('Approve & install')))) : null,
    showSlotErrorBanner ? h('div', { key: 'slot-err', className: 'bt-plg-banner', 'data-tone': 'error', role: 'alert' },
      h('span', null, browserSlotError),
      h('div', { className: 'bt-plg-banner-actions' },
        handleUseBotBrowser ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || busyId !== null, onClick: handleUseBotBrowser }, t('Use Bot Browser')) : null,
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || busyId !== null, onClick: handleRetry }, t('Try again')))) : null,
    showRestartBanner ? h('div', { key: 'restart', className: 'bt-plg-banner', 'data-tone': 'warn' },
      h('span', null, browserSlot?.status === 'restart-required' && (only === null || focusedPlugin?.slot === 'browser')
        ? t('Restart DS Bot to finish loading the selected browser plugin.')
        : t('Restart DS Bot to finish applying plugin changes.'))) : null,
    showCatalogErrorsBanner ? h('div', { key: 'cat-err', className: 'bt-plg-banner', 'data-tone': 'warn' },
      h('span', null, t('Catalog sync failed: {details}', { details: catalogErrors.map(e => `${e.sourceId}: ${e.message}`).join('; ') }))) : null,
  ].filter(Boolean)

  // Subview: Plugin detail
  if (detailPlugin) {
    return h('div', { className: 'bt-plugins-page' },
      banners,
      h(PluginDetailView, {
        key: detailPlugin.id,
        plugin: detailPlugin,
        bots,
        singleBrowser: singleBrowserMode,
        suppressHeroError: showSlotErrorBanner && focusedMatchesBrowserSlot,
        managerAvailable: view?.managerAvailable === true,
        busyId,
        readOnly,
        onBack: () => setSubview(null),
        onActivateSlot: handleActivateSlot,
        onInstall: handleInstall,
        onToggle: handleToggle,
        onUpdate: handleUpdate,
        onRemove: handleRemove,
        onBotToggle: handleBotToggle,
        onCopy: handleCopy,
        onConsent: handleConsent,
        Section,
        Row,
      }))
  }

  // Subview: Add custom plugin & registries
  if (subview === 'add') {
    return h('div', { className: 'bt-plugins-page' },
      banners,
      h(AddCustomSection, {
        key: 'add-custom',
        view,
        busy: busyId !== null,
        readOnly,
        onBack: () => setSubview(null),
        onSaveCustom: body => exec('custom', actions.pluginsCustomSave(body), { onError: () => true }),
        onInstallDirect: (body, hooks) => runInstall(body, 'custom', { suppressError: true, ...hooks }),
        onSaveSource: body => exec('source', actions.pluginsSourceSave(body), { onError: () => true }),
        onRemoveSource: id => exec('source', actions.pluginsSourceRemove(id)).catch(() => {}),
        Section,
        Row,
      }))
  }

  // Subview: Installed plugins summary
  if (subview === 'installed') {
    const installedBrowser = installedAll.filter(p => p.slot === 'browser')
    const installedOther = installedAll.filter(p => !p.slot)
    return h('div', { className: 'bt-plugins-page' },
      banners,
      h(Subview, { title: t('Installed'), onBack: () => setSubview(null) },
        installedBrowser.length > 0 ? h('section', { className: 'bt-plg-section' },
          h('div', { className: 'bt-plg-sec-head' },
            h('h3', null, t('Browser plugins')),
            stagePlugin && !stageIsOff ? h('span', { className: 'bt-plg-sec-meta' }, `${t('In use')}: ${localizedField(stagePlugin, 'name') || stagePlugin.name}`) : null),
          h('div', { className: 'bt-plg-list' },
            installedBrowser.map(plugin => h(PluginTile, {
              key: plugin.id,
              plugin,
              compact: true,
              singleBrowser: singleBrowserMode,
              managerAvailable: view?.managerAvailable === true,
              busyId,
              readOnly,
              onOpen: id => setSubview({ plugin: id }),
              onActivateSlot: handleActivateSlot,
              onInstall: handleInstall,
              onToggle: handleToggle,
              onCopy: handleCopy,
              onConsent: handleConsent,
            })))) : null,
        installedOther.length > 0 ? h('section', { className: 'bt-plg-section' },
          h('div', { className: 'bt-plg-sec-head' }, h('h3', null, t('Installed plugins'))),
          h('div', { className: 'bt-plg-list' },
            installedOther.map(plugin => h(PluginTile, {
              key: plugin.id,
              plugin,
              compact: true,
              managerAvailable: view?.managerAvailable === true,
              busyId,
              readOnly,
              onOpen: id => setSubview({ plugin: id }),
              onActivateSlot: handleActivateSlot,
              onInstall: handleInstall,
              onToggle: handleToggle,
              onCopy: handleCopy,
              onConsent: handleConsent,
            })))) : null))
  }

  if (only !== null) {
    const plugin = plugins.find(entry => entry.id === only)
    return h('div', { className: 'bt-plugins-page bt-plg-only' },
      banners,
      plugin ? h('div', { className: 'bt-plg-grid' }, h(PluginTile, {
        plugin,
        compact: true,
        singleBrowser: singleBrowserMode,
        hint: plugin.slot === 'browser' ? t('Browser plugin') : t('Plugin'),
        managerAvailable: view?.managerAvailable === true,
        busyId,
        readOnly,
        onOpen: id => setSubview({ plugin: id }),
        onActivateSlot: handleActivateSlot,
        onInstall: handleInstall,
        onToggle: handleToggle,
        onCopy: handleCopy,
        onConsent: handleConsent,
      })) : null)
  }

  const showCategories = availableCategories.length > 2 || category !== 'all'
  const visibleCatalogCount = plugins.filter(p => p.id !== 'builtin:readonly').length
  const multiSourceActive = availableSources.length > 0
  // Settings already has a top ⌘K search bar that indexes every plugin directly;
  // only show an inline filter bar on large catalogs (>12 items) or multi-source catalogs.
  const showInlineSearch = visibleCatalogCount > 12 || normalizedQuery.length > 0
  const showToolbar = showInlineSearch || multiSourceActive
  const visibleCommunity = communityDiscover.slice(0, discoverLimit)
  const remainingCommunity = Math.max(0, communityDiscover.length - visibleCommunity.length)

  return h('div', { className: 'bt-plugins-page', 'aria-busy': loading || undefined },
    banners,
    h('div', { className: 'bt-plg-bar' },
      // Two filters that show the same list are no choice (unless deep-linked into a specific filter).
      showCategories ? h('div', { className: 'bt-plg-cats', role: 'group', 'aria-label': t('Categories') },
        availableCategories.map(([id, label]) => h('button', {
          key: id,
          type: 'button',
          'aria-pressed': category === id,
          onClick: () => { setCategory(id); setDiscoverLimit(DISCOVER_PAGE_SIZE) },
        }, t(label)))) : null,
      h('div', { className: 'bt-plg-bar-end' },
        h(InstalledSummary, {
          plugins: activeInstalledIcons,
          count: installedAll.length,
          onClick: () => setSubview('installed'),
        }),
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm bt-with-icon',
          disabled: readOnly,
          onClick: () => { if (!readOnly) setSubview('add') },
        }, h(PlusIcon), t('Custom')))),
    showToolbar ? h('div', { className: 'bt-plg-toolbar' },
      showInlineSearch ? h('div', { className: 'bt-plg-search' },
        h('span', { className: 'bt-plg-search-icon', 'aria-hidden': true }, h(SearchIcon)),
        h('input', {
          className: 'bt-input bt-plg-search-input',
          type: 'search',
          'aria-label': t('Search plugins…'),
          placeholder: t('Search plugins…'),
          value: query,
          onChange: (e) => { setQuery(e.target.value); setDiscoverLimit(DISCOVER_PAGE_SIZE) },
        }),
        query ? h('button', {
          type: 'button',
          className: 'bt-plg-search-clear',
          'aria-label': t('Clear search'),
          onClick: () => { setQuery(''); setDiscoverLimit(DISCOVER_PAGE_SIZE) },
        }, '×') : null) : null,
      multiSourceActive ? h('div', { className: 'bt-plg-sources', role: 'group', 'aria-label': t('Plugin registries') },
        availableSources.map(([id, label]) => h('button', {
          key: id,
          type: 'button',
          'aria-pressed': sourceFilter === id,
          onClick: () => { setSourceFilter(id); setDiscoverLimit(DISCOVER_PAGE_SIZE) },
        }, label))) : null) : null,
    category === 'all' && !normalizedQuery && sourceFilter === 'all' ? windowPlugins : null,
    loading && !view
      ? h(DelayedLoading, null, h('p', { className: 'bt-plg-empty' }, t('Loading…')))
      : [
        showBrowserSection ? h('section', { key: 'browser-slot', className: 'bt-plg-section bt-plg-browser-sec' },
          h('div', { className: 'bt-plg-sec-head' },
            h('h3', null, t('Browser control'))),
          stagePlugin && !normalizedQuery && sourceFilter === 'all' ? h(BrowserStage, {
            plugin: stagePlugin,
            slotStatus: stageSlotStatus,
            slotError: browserSlotError,
            isOff: stageIsOff,
            onToggle: !stagePlugin.killed
              && stagePlugin.status !== 'unverifiable'
              && !stagePlugin.consentRequired
              && !(isUnsupportedPlatform(stagePlugin) && !stagePlugin.enabled && !stagePlugin.active)
              && !isReservedCuaPlugin(stagePlugin)
              && (stagePlugin.id === 'builtin:bot-browser' || !stageIsOff)
              ? handleToggle
              : null,
            managerAvailable: view?.managerAvailable === true,
            busyId,
            readOnly,
            onActivateSlot: handleActivateSlot,
            onInstall: handleInstall,
            onCopy: handleCopy,
            onConsent: handleConsent,
            toggleDisabled: readOnly || busyId !== null,
            onRetry: handleRetry,
            onUseBotBrowser: handleUseBotBrowser,
            retryDisabled: readOnly || busyId !== null,
            onOpen: id => setSubview({ plugin: id }),
          }) : null,
          (() => {
            const stageDisplayed = Boolean(stagePlugin && !normalizedQuery && sourceFilter === 'all')
            const browserCards = stageDisplayed
              ? browserList.filter(p => p.id !== stagePlugin.id)
              : browserList
            if (browserCards.length === 0) return null
            return h('div', { className: 'bt-plg-grid' },
              browserCards.map(plugin => h(PluginTile, {
                key: plugin.id,
                plugin,
                singleBrowser: singleBrowserMode,
                managerAvailable: view?.managerAvailable === true,
                busyId,
                readOnly,
                onOpen: id => setSubview({ plugin: id }),
                onActivateSlot: handleActivateSlot,
                onInstall: handleInstall,
                onToggle: handleToggle,
                onCopy: handleCopy,
                onConsent: handleConsent,
              })))
          })()) : null,
        generalInstalled.length > 0 ? h('section', { key: 'installed-general', className: 'bt-plg-section' },
          h('div', { className: 'bt-plg-sec-head' },
            h('h3', null, t('Installed plugins'))),
          h('div', { className: 'bt-plg-list' },
            generalInstalled.map(plugin => h(PluginTile, {
              key: plugin.id,
              plugin,
              compact: true,
              managerAvailable: view?.managerAvailable === true,
              busyId,
              readOnly,
              onOpen: id => setSubview({ plugin: id }),
              onActivateSlot: handleActivateSlot,
              onInstall: handleInstall,
              onToggle: handleToggle,
              onCopy: handleCopy,
              onConsent: handleConsent,
            })))) : null,
        recommendedDiscover.length > 0 ? h('section', { key: 'recommended', className: 'bt-plg-section', 'data-section': 'recommended' },
          h('div', { className: 'bt-plg-sec-head' },
            h('h3', null, t('Recommended'))),
          h('div', { className: 'bt-plg-grid' },
            recommendedDiscover.map(plugin => h(PluginTile, {
              key: plugin.id,
              plugin,
              managerAvailable: view?.managerAvailable === true,
              busyId,
              readOnly,
              onOpen: id => setSubview({ plugin: id }),
              onActivateSlot: handleActivateSlot,
              onInstall: handleInstall,
              onToggle: handleToggle,
              onCopy: handleCopy,
              onConsent: handleConsent,
            })))) : null,
        visibleCommunity.length > 0 ? h('section', { key: 'community', className: 'bt-plg-section', 'data-section': 'community' },
          h('div', { className: 'bt-plg-sec-head' },
            h('h3', null, t('Community plugins'))),
          h('div', { className: 'bt-plg-grid' },
            visibleCommunity.map(plugin => h(PluginTile, {
              key: plugin.id,
              plugin,
              showSourceMeta: multiSourceActive && sourceFilter === 'all',
              managerAvailable: view?.managerAvailable === true,
              busyId,
              readOnly,
              onOpen: id => setSubview({ plugin: id }),
              onActivateSlot: handleActivateSlot,
              onInstall: handleInstall,
              onToggle: handleToggle,
              onCopy: handleCopy,
              onConsent: handleConsent,
            }))),
          remainingCommunity > 0 ? h('div', { className: 'bt-plg-more' },
            h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              onClick: () => setDiscoverLimit(n => n + DISCOVER_PAGE_SIZE),
            }, t('Show more ({count})', { count: remainingCommunity }))) : null) : null,
        !showBrowserSection && generalInstalled.length === 0 && recommendedDiscover.length === 0 && visibleCommunity.length === 0
          ? h('p', { key: 'empty', className: 'bt-plg-empty' }, t('No matching plugins'))
          : null,
      ],
    (openEnginePlugins || actions.pluginsList) ? h('div', { className: 'bt-plg-foot' },
      openEnginePlugins ? h('button', {
        type: 'button',
        className: 'bt-plg-engine-link',
        onClick: openEnginePlugins,
      }, t('Engine plugins'), h(ChevronRightIcon)) : null,
      h('button', {
        type: 'button',
        className: 'bt-icon-btn bt-plg-refresh',
        'aria-label': t('Refresh'),
        title: t('Refresh'),
        'data-spinning': refreshing ? '' : undefined,
        disabled: refreshing || loading || busyId !== null,
        onClick: () => void load(true),
      }, h(RefreshGlyph, { spinning: refreshing }))) : null,
    engineDiagnostics)
}
