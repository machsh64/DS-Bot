// Settings → Connectors: connected rows, a catalog with search and categories,
// an Add menu, and the mailbox. One row component draws the mark, name, status
// and the expanding panels (browser sign-in, device code, key/token, client).
import { createElement as h, Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Switch, SwitchRow } from './bot-settings.js'
import { Segmented, SPRING_SHAPE, useLinger, useMorph } from './motion.js'
import { openPage, reserveWindow } from './open-window.js'
import { contentText, currentPart } from './text.js'
import { useDockHold } from './card-hold.js'
import { requestOfCall } from '../shared/closed-cards.js'
import { heldCardKey } from './sources.js'
import { CellEmpty } from './cell-empty.js'
import { hostText, t } from './i18n.js'
import { CheckIcon, ChevronDownIcon, CloseIcon, SpinnerIcon } from './icons.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { Dialog } from './ui/dialog.js'
import { DeepView } from './ui/deep-view.js'
import { DeepViewActions, DeepViewFields, MaskedInput, useCardAction } from './ui/deep-view-blocks.js'
import { autoCopyCode, codeCopies, copiedNow, copyCode, copyCodeNow, watchCopies, writeClipboardText } from './clipboard.js'
import { clientFacts } from './diagnostics.js'

export { codeCopies, writeClipboardText }

export { GitHubMark } from './connector-marks.js'
import { MARKS } from './connector-marks.js'
export { BotConnectors } from './bot-connectors.js'

const TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new'
// Rows show the service mark, or a generated monogram for custom entries.
export function ConnectorMark({ connector }) {
  const Mark = MARKS[connector.id]
  if (Mark) return h(Mark)
  let hash = 0
  for (const ch of String(connector.id)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return h('span', { className: 'bt-connector-mono', style: { '--bt-hue': hash % 360 }, 'aria-hidden': true }, (connector.name ?? '?').slice(0, 1).toUpperCase())
}


export function cliSetupText(setup) {
  if (!setup) return null
  if (setup.phase === 'downloading') {
    return typeof setup.progress === 'number'
      ? t('Downloading Grok Build… {percent}%', { percent: setup.progress })
      : t('Downloading Grok Build…')
  }
  if (setup.phase === 'verifying') return t('Setting up Grok Build…')
  return null
}

function statusText(connector) {
  if (connector.state === 'connecting') {
    if (connector.pending) return t('Waiting for sign-in…')
    return cliSetupText(connector.cli?.setup) ?? t('Connecting…')
  }
  if ((connector.state === 'off' || connector.state === 'needs-sign-in') && connector.auth?.allowlist && !connector.auth.client?.id) return t('Remote MCP unavailable')
  if (connector.state === 'needs-sign-in') return t('Sign in again')
  if (connector.state === 'needs-client') return t('This service needs an app client ID')
  if (connector.state === 'error') return hostText(connector.error || 'Could not connect')
  if (connector.state === 'ready') {
    const who = connector.account ? t('Connected as {account}', { account: connector.account }) : t('Connected')
    return connector.tools > 0 ? `${who} · ${t('{count} tools', { count: connector.tools })}` : who
  }
  return connector.about ? t(connector.about) : ''
}

// The two ways to a sign-in page. It never opens by itself: the user may want another
// browser, and a page that takes the focus makes the browser refuse to copy the code.
function SignInLink({ url, code = null, small = false, onLeave = null }) {
  const copies = useSyncExternalStore(watchCopies, () => copiedNow(url))
  const pendingWindow = useRef(null)
  useEffect(() => () => {
    pendingWindow.current?.close()
    pendingWindow.current = null
  }, [])
  const size = small ? ' bt-soft-sm' : ''
  const open = () => {
    pendingWindow.current?.close()
    pendingWindow.current = null
    // Copied on every open: the user may have copied something else meanwhile, which
    // the page cannot see.
    if (!code || copyCodeNow(code)) {
      onLeave?.()
      return void openPage(url)
    }
    // Start the clipboard write before reserving the window so focus stays put while
    // writeText/execCommand starts, yet reserve synchronously inside the click gesture
    // for browser popup blockers. Desktop bridges defer window.open until go().
    const copy = copyCode(code)
    const win = reserveWindow()
    pendingWindow.current = win
    onLeave?.()
    const navigate = () => {
      if (pendingWindow.current !== win) return
      pendingWindow.current = null
      try {
        if (!win.go(url)) win.close()
      } catch {
        win.close()
      }
    }
    void copy.then(navigate, navigate)
  }
  return h('span', { className: small ? 'bt-connector-form-actions' : 'bt-cx-go' },
    h('button', { type: 'button', className: `bt-soft${size}`, onClick: () => { onLeave?.(); void copyCode(url) } },
      copies > 0 ? h('span', { key: copies, className: 'bt-cx-link-copied', role: 'status' }, h(CheckIcon), t('Link copied')) : t('Copy link')),
    h('button', { type: 'button', className: `bt-send${size}`, onClick: open }, t('Open in browser')))
}

// What a sign-in in progress shows where there is no dialog.
function BrowserPanel({ connector, actions, run }) {
  const [pasting, setPasting] = useState(false)
  const [input, setInput] = useState('')
  const controls = h('span', { className: 'bt-connector-form-actions' },
    h('button', { type: 'button', className: 'bt-connector-link', onClick: () => void run(actions.connectorCancel(connector.id)) }, t('Cancel')),
    h(SignInLink, { url: connector.pending.url, small: true }))
  return h('div', { className: 'bt-connector-form' },
    h('span', { className: 'bt-connector-wait' }, t('Finish signing in in your browser.')),
    pasting
      ? [
        h('div', { key: 'paste', className: 'bt-connector-form-row' },
          h('input', { className: 'bt-input', 'aria-label': t('Paste the address you land on'), placeholder: t('Paste the address you land on'), value: input, spellCheck: false, autoComplete: 'off', autoFocus: true, onChange: e => setInput(e.target.value) }),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: input.trim() === '', onClick: () => void run(actions.connectorSignInCode(connector.id, input.trim())) }, t('Finish sign-in'))),
        h('div', { key: 'actions', className: 'bt-connector-form-row bt-connector-form-end' }, controls),
      ]
      : h('div', { className: 'bt-connector-form-row' },
        h('button', { type: 'button', className: 'bt-connector-link', onClick: () => setPasting(true) }, t('Did not come back here?')),
        controls))
}

function detailStatusText(connector) {
  if (connector.state === 'off' && !(connector.auth?.allowlist && !connector.auth.client?.id)) return t('Not connected')
  return statusText(connector)
}

// A device code goes on the clipboard by itself. A browser refuses that without the focus,
// or too long after the click that asked for the code: the next focus or click tries again.
function useCodeCopies(userCode) {
  const copies = useSyncExternalStore(watchCopies, () => copiedNow(userCode))
  useEffect(() => {
    if (!userCode) return undefined
    // Once anything was copied from here, this code or the link, the clipboard is the user's.
    let done = false
    const unwatch = watchCopies(() => { done = true })
    void autoCopyCode(userCode).then((ok) => { if (ok) done = true })
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return unwatch
    const retry = (event) => {
      // A button does its own thing: Cancel must leave the clipboard alone.
      if (event.target?.closest?.('button')) return
      if (!done) void autoCopyCode(userCode)
    }
    window.addEventListener('focus', retry)
    window.addEventListener('pointerup', retry, true)
    return () => {
      unwatch()
      window.removeEventListener('focus', retry)
      window.removeEventListener('pointerup', retry, true)
    }
  }, [userCode])
  return copies
}

function DevicePanel({ connector, actions, run, onUseToken }) {
  const { userCode, verificationUri, verificationUriComplete } = connector.pending
  const openUrl = verificationUriComplete || verificationUri
  const hostLabel = verificationUri.replace(/^https?:\/\//, '').split('?')[0]
  const copies = useCodeCopies(userCode)
  return h('div', { className: 'bt-connector-form bt-connector-device-panel' },
    h('div', { className: 'bt-connector-device' },
      h('button', {
        type: 'button',
        className: 'bt-connector-code-btn',
        title: t('Copy'),
        onClick: () => void copyCode(userCode),
      }, h('code', { className: 'bt-connector-code' }, userCode)),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void copyCode(userCode) }, t('Copy')),
      h('span', { className: 'bt-connector-copied', role: 'status' },
        copies > 0 ? h('span', { key: copies, className: 'bt-connector-copied-text' }, h(CheckIcon), t('Copied to clipboard')) : null)),
    h('div', { className: 'bt-connector-form-row' },
      h('span', { className: 'bt-connector-wait' }, t('Paste the code on {host} and authorize.', { host: hostLabel })),
      h('span', { className: 'bt-connector-form-actions' },
        connector.auth?.token === true && onUseToken ? h('button', { type: 'button', className: 'bt-connector-link', onClick: () => void run(actions.connectorCancel(connector.id), onUseToken) }, t('Use a token instead')) : null,
        h('button', { type: 'button', className: 'bt-connector-link', onClick: () => void run(actions.connectorCancel(connector.id)) }, t('Cancel')),
        h(SignInLink, { url: openUrl, code: userCode, small: true }))))
}

// What a sign-in in progress shows, on a catalog tile and in the app's own view.
export function SignInPanel({ connector, actions, run, onUseToken }) {
  const kind = connector.pending?.kind
  if (kind === 'browser') return h(BrowserPanel, { connector, actions, run })
  if (kind === 'device') return h(DevicePanel, { connector, actions, run, onUseToken })
  return null
}

function ClientPanel({ connector, actions, run, onCancel = null, busy = false }) {
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const setup = connector.auth?.clientSetup
  const app = setup?.appUrl?.replace(/^https?:\/\//, '')
  const uri = connector.redirectUri
  const copies = useSyncExternalStore(watchCopies, () => copiedNow(uri))
  const submit = () => void run(actions.connectorClient(connector.id, clientId.trim(), clientSecret.trim() || undefined))
  return h('div', { className: 'bt-connector-form' },
    // The app on the service side has to know the address the browser comes back
    // to, and its own MCP features, before the pasted client can sign in.
    h('div', { className: 'bt-connector-setup' },
      h('ol', { className: 'bt-connector-steps' },
        h('li', null,
          h('span', null, setup?.kind === 'slack'
            ? t('In OAuth & Permissions at {app}, add this redirect URL:', { app })
            : t('In the app settings, add this redirect URL:')),
          uri ? h('div', { className: 'bt-connector-setup-uri' },
            h('code', { className: 'bt-connector-uri' }, uri),
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void copyCode(uri) }, t('Copy')),
            copies > 0 ? h('span', { className: 'bt-connector-copied', role: 'status' },
              h('span', { key: copies, className: 'bt-connector-copied-text' }, h(CheckIcon), t('Copied to clipboard'))) : null) : null),
        setup?.kind === 'slack' ? h('li', null, t('Turn on the MCP features and scopes the app needs.')) : null,
        h('li', null, t('Copy the Client ID and Client Secret here.')))),
    h('input', { className: 'bt-input', 'aria-label': t('Client ID'), placeholder: t('Client ID'), value: clientId, spellCheck: false, autoComplete: 'off', onChange: e => setClientId(e.target.value) }),
    h('label', { className: 'bt-q-field bt-secret-field' }, h(MaskedInput, { value: clientSecret, onChange: setClientSecret, label: t('Optional client secret') })),
    h('div', { className: 'bt-connector-form-row' },
      setup?.appUrl
        ? h('button', { type: 'button', className: 'bt-connector-link', onClick: () => openPage(setup.appUrl) }, t('Open app settings'))
        : h('span', { className: 'bt-connector-wait' }),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onCancel ?? (() => void run(actions.connectorCancel(connector.id))) }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || clientId.trim() === '', onClick: submit }, t('Continue'))))
}

function AllowlistPanel({ connector, onUseLocal, readOnly = false }) {
  const allowlist = connector.auth?.allowlist
  const localUrl = allowlist?.localUrl
  const docsUrl = allowlist?.docsUrl
  const copies = useSyncExternalStore(watchCopies, () => copiedNow(localUrl))
  return h('div', { className: 'bt-connector-form' },
    h('div', { className: 'bt-connector-setup' },
      h('span', null, t('{name} remote MCP only allows approved clients.', { name: connector.name })),
      localUrl ? h('div', null,
        h('span', null, t('Use the desktop local MCP server instead:')),
        h('div', { className: 'bt-connector-setup-uri' },
          h('code', { className: 'bt-connector-uri' }, localUrl),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void copyCode(localUrl) }, t('Copy')),
          copies > 0 ? h('span', { className: 'bt-connector-copied', role: 'status' },
            h('span', { key: copies, className: 'bt-connector-copied-text' }, h(CheckIcon), t('Copied to clipboard'))) : null)) : null),
    (docsUrl || (localUrl && onUseLocal && !readOnly)) ? h('div', { className: 'bt-connector-form-row' },
      docsUrl
        ? h('button', { type: 'button', className: 'bt-connector-link', onClick: () => openPage(docsUrl) }, t('Official help'))
        : h('span', { className: 'bt-connector-wait' }),
      localUrl && onUseLocal && !readOnly
        ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => onUseLocal({ name: `${connector.name} Local`, url: localUrl }) }, t('Add local server'))
        : null) : null)
}

function TokenPanel({ connector, actions, run, onDone = null, busy = false }) {
  const [token, setToken] = useState('')
  const isKey = connector.auth?.kind === 'key'
  const connect = () => {
    if (busy || token.trim() === '') return
    void run(isKey ? actions.connectorConnect(connector.id, { key: token.trim() }) : actions.connectorConnect(connector.id, { token: token.trim() }), (view) => {
      // The host answers a key that did not work with the app's error: it stays, to be corrected.
      if (view?.connectors?.find(entry => entry.id === connector.id)?.state === 'error') return
      setToken('')
      onDone?.()
    })
  }
  return h('div', { className: 'bt-connector-form' },
    h('label', { className: 'bt-q-field bt-secret-field' }, h(MaskedInput, { value: token, onChange: setToken, onEnter: connect, label: isKey ? t('{name} key', { name: connector.name }) : t('{name} token', { name: connector.name }), autoFocus: true })),
    h('div', { className: 'bt-connector-form-row' },
      (connector.id === 'github' ? h('a', { className: 'bt-connector-link', href: TOKEN_URL, target: '_blank', rel: 'noopener noreferrer' }, t('Create a token on GitHub'))
        : connector.auth?.keyUrl ? h('a', { className: 'bt-connector-link', href: connector.auth.keyUrl, target: '_blank', rel: 'noopener noreferrer' }, t('Get a key')) : h('span', { className: 'bt-connector-wait' })),
      onDone ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onDone }, t('Cancel')) : null,
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || token.trim() === '', onClick: connect }, busy ? t('Connecting…') : t('Connect'))))
}

const X_MODES = [['cli', 'Grok Build'], ['api', 'X Platform API']]
const X_CONSOLE_URL = 'https://console.x.com'
const X_DEFAULT_REDIRECT_URI = 'http://127.0.0.1:56122/callback'

function CliPanel({ connector, actions, run, onCliConnect, readOnly, busy = false, xMode = 'cli', onModeChange }) {
  const cli = connector.cli ?? {}
  const redirectUri = connector.redirectUri || X_DEFAULT_REDIRECT_URI
  const [command, setCommand] = useState(cli.command ?? '')
  const [showPath, setShowPath] = useState(Boolean(cli.command))
  const [apiAuth, setApiAuth] = useState(connector.mode === 'api' ? 'bearer' : 'oauth')
  const [bearerToken, setBearerToken] = useState('')
  const [clientId, setClientId] = useState(connector.clientId ?? '')
  const [clientSecret, setClientSecret] = useState('')
  const [includeDms, setIncludeDms] = useState(connector.includeDms === true)
  const uriCopies = useSyncExternalStore(watchCopies, () => copiedNow(redirectUri))
  useEffect(() => {
    setCommand(cli.command ?? '')
    if (cli.command) setShowPath(true)
  }, [cli.command])
  useEffect(() => {
    if (connector.mode === 'api') setApiAuth('bearer')
    else if (connector.mode === 'oauth') setApiAuth('oauth')
  }, [connector.mode])
  useEffect(() => {
    if (connector.clientId) setClientId(connector.clientId)
  }, [connector.clientId])
  useEffect(() => {
    setIncludeDms(connector.includeDms === true)
  }, [connector.includeDms])

  const dirty = command.trim() !== (cli.command ?? '')
  const settingUp = connector.state === 'connecting' && Boolean(cli.setup)
  if (settingUp || connector.pending) return null

  const ready = connector.state === 'ready'
  if (ready) {
    if (readOnly || connector.mode === 'api' || connector.mode === 'oauth') return null
    return h('div', { className: 'bt-connector-form' },
      !showPath ? h('div', { className: 'bt-connector-form-row' },
        h('button', { type: 'button', className: 'bt-connector-link', onClick: () => setShowPath(true) }, t('Custom CLI path'))) : null,
      showPath ? h('div', { className: 'bt-connector-form-row' },
        h('input', {
          className: 'bt-input',
          'aria-label': t('Grok Build path'),
          placeholder: 'grok',
          value: command,
          spellCheck: false,
          autoComplete: 'off',
          onChange: e => setCommand(e.target.value),
        }),
        dirty ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: busy,
          onClick: () => void run(actions.connectorSet(connector.id, { command: command.trim() }), () => { if (!command.trim()) setShowPath(false) }),
        }, t('Save')) : null,
        !cli.command && !dirty ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          onClick: () => setShowPath(false),
        }, t('Cancel')) : null) : null)
  }

  if (readOnly) return null

  const canInstallManaged = (Boolean(cli.command) && cli.installed === false) || (cli.installed === true && cli.socketIsolated === false)
  const consoleUrl = connector.consoleUrl || X_CONSOLE_URL
  const cliSummary = t('Auto-installs Grok Build and signs in with SpaceXSI')
  const cliHint = t('Uses your SpaceXSI plan — no X API credits required')
  const apiHint = t('console.x.com → Keys and tokens → Bearer Token')
  const cliActionLabel = busy
    ? t('Connecting…')
    : connector.state === 'needs-sign-in'
      ? t('Sign in again')
      : connector.state === 'error'
        ? t('Try again')
        : t('Connect')
  const oauthReady = clientId.trim() !== ''
  const secretPlaceholder = connector.hasClientSecret && clientId.trim() === (connector.clientId ?? '')
    ? t('Client secret (saved)')
    : t('Client secret (optional)')

  const connectApi = () => {
    if (busy || bearerToken.trim() === '') return
    void run(actions.connectorConnect(connector.id, { mode: 'api', bearerToken: bearerToken.trim() }), () => { setBearerToken('') })
  }

  const connectOAuth = () => {
    if (busy || !oauthReady) return
    const payload = {
      mode: 'oauth',
      clientId: clientId.trim(),
      includeDms,
      ...(clientSecret.trim() !== '' ? { clientSecret: clientSecret.trim() } : {}),
    }
    void run(actions.connectorConnect(connector.id, payload), () => { setClientSecret('') }, null, true)
  }

  return h('div', { className: 'bt-connector-form bt-x-form' },
    h(Segmented, { label: t('Connection method'), value: xMode, className: 'bt-x-seg' },
      X_MODES.map(([id, label]) => h('button', {
        key: id,
        type: 'button',
        'aria-pressed': xMode === id,
        disabled: busy,
        onClick: () => onModeChange?.(id),
      }, t(label)))),
    h('div', { className: 'bt-x-body' },
      xMode === 'api'
        ? (apiAuth === 'oauth'
          ? [
            h('div', { key: 'uri', className: 'bt-x-uri-row' },
              h('span', { className: 'bt-x-uri-label' }, t('Callback URL')),
              h('code', { className: 'bt-connector-uri bt-x-uri' }, redirectUri),
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void copyCode(redirectUri) }, t('Copy')),
              h('span', { className: 'bt-connector-copied', role: 'status' },
                uriCopies > 0 ? h('span', { key: uriCopies, className: 'bt-connector-copied-text' }, h(CheckIcon), t('Copied')) : null)),
            h('div', { key: 'creds', className: 'bt-provider-pair' },
              h('input', {
                className: 'bt-input',
                'aria-label': t('Client ID'),
                placeholder: t('Client ID'),
                value: clientId,
                spellCheck: false,
                autoComplete: 'off',
                disabled: busy,
                onChange: e => setClientId(e.target.value),
                onKeyDown: e => { if (e.key === 'Enter' && oauthReady) connectOAuth() },
              }),
              h('label', { className: 'bt-q-field bt-secret-field bt-x-field' },
                h(MaskedInput, {
                  value: clientSecret,
                  onChange: setClientSecret,
                  onEnter: connectOAuth,
                  label: secretPlaceholder,
                  disabled: busy,
                }))),
            h('div', { key: 'opts', className: 'bt-x-subrow' },
              h('span', { className: 'bt-x-dm-toggle' },
                h(Switch, { label: t('Direct messages'), on: includeDms, disabled: busy, onChange: setIncludeDms }),
                h('span', { className: 'bt-x-hint' }, t('Direct messages'))),
              h('button', { type: 'button', className: 'bt-connector-link', disabled: busy, onClick: () => setApiAuth('bearer') }, t('Use Bearer Token instead'))),
          ]
          : [
            h('label', { key: 'token', className: 'bt-q-field bt-secret-field bt-x-field' },
              h(MaskedInput, {
                value: bearerToken,
                onChange: setBearerToken,
                onEnter: connectApi,
                label: t('X API Bearer Token'),
                disabled: busy,
              })),
            h('div', { key: 'hint', className: 'bt-x-subrow' },
              h('span', { className: 'bt-x-hint', title: apiHint }, apiHint),
              h('button', { type: 'button', className: 'bt-connector-link', disabled: busy, onClick: () => setApiAuth('oauth') }, t('Use OAuth 2.0 instead'))),
          ])
        : showPath
          ? [
            h('div', { key: 'path', className: 'bt-x-path-row' },
              h('input', {
                className: 'bt-input',
                'aria-label': t('Grok Build path'),
                placeholder: 'grok',
                value: command,
                spellCheck: false,
                autoComplete: 'off',
                disabled: busy,
                onChange: e => setCommand(e.target.value),
              }),
              dirty ? h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm',
                disabled: busy,
                onClick: () => void run(actions.connectorSet(connector.id, { command: command.trim() }), () => { if (!command.trim()) setShowPath(false) }),
              }, t('Save')) : null,
              !cli.command && !dirty ? h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm',
                onClick: () => setShowPath(false),
              }, t('Cancel')) : null),
            h('span', { key: 'hint', className: 'bt-x-hint', title: cliHint }, cliHint),
          ]
          : [
            h('span', { key: 'summary', className: 'bt-x-summary', title: cliSummary }, cliSummary),
            h('span', { key: 'hint', className: 'bt-x-hint', title: cliHint }, cliHint),
          ]),
    h('div', { className: 'bt-connector-form-row bt-x-foot' },
      h('span', { className: 'bt-x-links' },
        xMode === 'api'
          ? h('button', { type: 'button', className: 'bt-connector-link', onClick: () => openPage(consoleUrl) }, t('Open X Developer Console'))
          : [
            canInstallManaged ? h('button', { key: 'install', type: 'button', className: 'bt-connector-link', disabled: busy, onClick: () => void run(actions.connectorConnect(connector.id, { mode: 'cli', install: true }), null, null, true) }, t('Install Grok Build')) : null,
            !showPath ? h('button', { key: 'path', type: 'button', className: 'bt-connector-link', onClick: () => setShowPath(true) }, t('Custom CLI path')) : null,
          ]),
      xMode === 'api'
        ? (apiAuth === 'oauth'
          ? h('button', {
            type: 'button',
            className: 'bt-send bt-soft-sm',
            disabled: busy || !oauthReady,
            onClick: connectOAuth,
          }, busy ? t('Connecting…') : t('Sign in with X'))
          : h('button', {
            type: 'button',
            className: 'bt-send bt-soft-sm',
            disabled: busy || bearerToken.trim() === '',
            onClick: connectApi,
          }, busy ? t('Connecting…') : t('Connect')))
        : h('button', {
          type: 'button',
          className: 'bt-send bt-soft-sm',
          disabled: busy,
          onClick: onCliConnect,
        }, cliActionLabel)))
}

// `onConnect`: whoever draws the row has the connect dialog, so nothing opens inside it.
export function ConnectorRow({ connector, actions, readOnly = false, onUseLocal = null, detail = false, onConnect = null }) {
  const [form, setForm] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [xMode, setXMode] = useState(connector.mode === 'api' || connector.mode === 'oauth' ? 'api' : 'cli')
  useEffect(() => {
    if (connector.state === 'ready') setError(null)
  }, [connector.state])
  useEffect(() => {
    if (connector.mode === 'api' || connector.mode === 'oauth') setXMode('api')
    else if (connector.mode === 'cli') setXMode('cli')
  }, [connector.mode])
  const run = (task, after, failed) => {
    setBusy(true); setError(null)
    return Promise.resolve(task).then(value => { after?.(value) }, (failure) => { failed?.(); setError(failure?.message ?? String(failure)) }).finally(() => setBusy(false))
  }
  const on = connector.state !== 'off' && connector.state !== 'needs-client'
  const allowlistBlocked = (connector.state === 'off' || connector.state === 'needs-sign-in') && Boolean(connector.auth?.allowlist && !connector.auth.client?.id)
  const pending = connector.pending
  const installingCli = connector.state === 'connecting' && Boolean(connector.cli?.setup) && !pending
  const isDualSetup = connector.auth?.kind === 'cli' && !readOnly && connector.state !== 'ready' && !installingCli && !pending
  const locked = busy || readOnly
  const row = useRef(null)
  useMorph(row, `${form}:${error !== null}:${connector.state}:${pending?.kind ?? ''}`)
  const signIn = () => {
    if (readOnly) return
    void run(actions.connectorConnect(connector.id, connector.auth?.kind === 'cli' ? { mode: 'cli' } : {}))
  }
  const connect = () => {
    if (readOnly || allowlistBlocked) return undefined
    if (connector.auth?.kind === 'none') return void run(actions.connectorConnect(connector.id, {}))
    if (connector.auth?.kind === 'cli') return signIn()
    if (connector.auth?.kind === 'key') return setForm('token')
    if (connector.auth?.kind === 'oauth') return connector.auth.client?.id || !connector.auth.token ? signIn() : setForm('token')
    return undefined
  }
  const button = (label, onClick, primary = false) => h('button', { type: 'button', className: primary ? 'bt-send bt-soft-sm' : 'bt-soft bt-soft-sm', disabled: locked, onClick: () => { if (!readOnly) onClick() } }, label)
  let actionsNode = null
  if (onConnect && !allowlistBlocked && connector.state !== 'ready') {
    const waiting = pending || installingCli || connector.state === 'connecting'
    const neverConnected = connector.auth?.kind === 'oauth' && !connector.custom && connector.readOnly === undefined
    actionsNode = [
      waiting
        ? pending || installingCli ? h('button', { key: 'go', type: 'button', className: 'bt-send bt-soft-sm', disabled: locked, onClick: () => onConnect() }, t('Continue')) : null
        : h('button', { key: 'go', type: 'button', className: 'bt-send bt-soft-sm', disabled: locked, onClick: () => onConnect() }, connector.state === 'needs-sign-in' ? t('Sign in again') : connector.state === 'needs-client' ? t('Continue') : connector.state === 'error' ? t('Try again') : t('Connect')),
      // Nothing is saved for an app that has never been connected, so there is nothing to disconnect.
      (waiting && (pending || installingCli || neverConnected)) || (connector.state === 'needs-client' && !connector.custom)
        ? h('button', { key: 'end', type: 'button', className: 'bt-soft bt-soft-sm', disabled: locked, onClick: () => void run(actions.connectorCancel(connector.id)) }, t('Cancel'))
        : on || connector.custom ? h('button', { key: 'end', type: 'button', className: 'bt-soft bt-soft-sm', disabled: locked, onClick: () => void run(actions.connectorDisconnect(connector.id)) }, connector.custom ? t('Remove') : neverConnected ? t('Dismiss') : t('Disconnect')) : null,
    ]
  }
  else if (pending || form || connector.state === 'needs-client') actionsNode = null
  else if (allowlistBlocked) actionsNode = connector.state === 'needs-sign-in' ? button(connector.custom ? t('Remove') : t('Disconnect'), () => void run(actions.connectorDisconnect(connector.id))) : null
  else if (installingCli) actionsNode = button(t('Cancel'), () => void run(actions.connectorCancel(connector.id)))
  else if (isDualSetup) actionsNode = on ? button(t('Disconnect'), () => void run(actions.connectorDisconnect(connector.id))) : null
  else if (connector.state === 'needs-sign-in') actionsNode = [button(t('Sign in again'), signIn, detail), button(t('Disconnect'), () => void run(actions.connectorDisconnect(connector.id)))]
  else if (connector.state === 'error') actionsNode = [button(t('Try again'), connector.auth?.kind === 'cli' || (connector.auth?.kind === 'oauth' && signsInAgain(connector)) ? signIn : () => void run(actions.connectorRetry(connector.id)), detail), button(connector.custom ? t('Remove') : t('Disconnect'), () => void run(actions.connectorDisconnect(connector.id)))]
  else if (on) actionsNode = button(connector.custom ? t('Remove') : t('Disconnect'), () => void run(actions.connectorDisconnect(connector.id)))
  else {
    actionsNode = [
      connector.auth?.kind === 'oauth' && connector.auth.token === true && connector.auth.client?.id
        ? h('button', { key: 'token', type: 'button', className: 'bt-connector-link', disabled: locked, onClick: () => { if (!readOnly) setForm('token') } }, t('Use a token instead'))
        : null,
      h('button', { key: 'connect', type: 'button', className: detail ? 'bt-send bt-soft-sm' : 'bt-soft bt-soft-sm', disabled: locked, onClick: connect }, busy ? t('Connecting…') : t('Connect')),
      // An added server that has no sign-in token yet still needs a way to be removed.
      connector.custom ? h('button', { key: 'remove', type: 'button', className: 'bt-soft bt-soft-sm', disabled: locked, onClick: () => { if (!readOnly) void run(actions.connectorDisconnect(connector.id)) } }, t('Remove')) : null,
    ]
  }
  const showReadOnly = connector.readOnly !== undefined && on && connector.state === 'ready'
  const inPlace = onConnect === null
  const showCliPanel = (inPlace || connector.state === 'ready') && connector.auth?.kind === 'cli' && !installingCli && !pending && !readOnly && (connector.state !== 'ready' || (connector.mode !== 'api' && connector.mode !== 'oauth'))
  const showAllowlist = allowlistBlocked && !pending?.kind
  const showClient = inPlace && !readOnly && connector.state === 'needs-client' && !pending?.kind
  const showToken = inPlace && !readOnly && form === 'token'
  const showSignIn = inPlace && Boolean(pending?.kind)
  const hasPanel = Boolean(showSignIn || showCliPanel || showAllowlist || showClient || showToken)

  if (detail) {
    return h('div', { ref: row, className: 'bt-conn-detail', 'data-state': connector.state },
      h('div', { className: 'bt-conn-hero', 'data-state': connector.state },
        h('span', { className: 'bt-conn-hero-icon' }, h(ConnectorMark, { connector })),
        h('div', { className: 'bt-conn-hero-copy' },
          h('div', { className: 'bt-conn-hero-head' },
            h('span', { className: 'bt-conn-hero-name' }, connector.name),
            connector.custom ? h('span', { className: 'bt-tag' }, t('Added')) : null),
          connector.about ? h('p', { className: 'bt-conn-hero-about' }, t(connector.about)) : null,
          h('div', { className: 'bt-conn-hero-meta', 'data-state': connector.state },
            h('span', { className: 'bt-conn-dot', 'data-state': connector.state, 'aria-hidden': true }),
            h('span', { className: 'bt-conn-hero-status' }, detailStatusText(connector)))),
        actionsNode ? h('div', { className: 'bt-conn-hero-actions' }, actionsNode) : null),
      hasPanel ? h('div', { className: 'bt-set-card bt-conn-panel-card' },
        !showSignIn ? null : h(SignInPanel, { connector, actions, run, onUseToken: () => { if (!readOnly) setForm('token') } }),
        showCliPanel ? h(CliPanel, { connector, actions, run, onCliConnect: signIn, readOnly, busy, xMode, onModeChange: (next) => { setXMode(next); setError(null) } }) : null,
        showAllowlist ? h(AllowlistPanel, { connector, onUseLocal, readOnly }) : null,
        showClient ? h(ClientPanel, { connector, actions, run, busy }) : null,
        showToken ? h(TokenPanel, { connector, actions, run, busy, onDone: () => { setForm(null); setError(null) } }) : null) : null,
      error ? h('div', { className: 'bt-conn-error', role: 'alert' }, hostText(error)) : null,
      showReadOnly ? h('div', { className: 'bt-set-card' },
        h(SwitchRow, { label: t('Read-only'), on: connector.readOnly === true, disabled: readOnly, onChange: checked => { if (!readOnly) void run(actions.connectorSet(connector.id, { readOnly: checked })) } })) : null)
  }

  return h('div', { ref: row, className: 'bt-connector', 'data-state': connector.state },
    h('div', { className: 'bt-connector-head' },
      h('span', { className: 'bt-connector-mark' }, h(ConnectorMark, { connector })),
      h('span', { className: 'bt-connector-text' },
        h('span', { className: 'bt-connector-name' }, connector.name, connector.custom ? h('span', { className: 'bt-tag' }, t('Added')) : null),
        h('span', { className: 'bt-connector-status' }, statusText(connector))),
      actionsNode ? h('span', { className: 'bt-connector-actions' }, actionsNode) : null),
    showReadOnly ? h('div', { className: 'bt-connector-ro' },
      h(SwitchRow, { label: t('Read-only'), on: connector.readOnly === true, disabled: readOnly, onChange: checked => { if (!readOnly) void run(actions.connectorSet(connector.id, { readOnly: checked })) } })) : null,
    h(SignInPanel, { connector, actions, run, onUseToken: () => { if (!readOnly) setForm('token') } }),
    connector.auth?.kind === 'cli' ? h(CliPanel, { connector, actions, run, onCliConnect: signIn, readOnly, busy, xMode, onModeChange: (next) => { setXMode(next); setError(null) } }) : null,
    showAllowlist ? h(AllowlistPanel, { connector, onUseLocal, readOnly }) : null,
    showClient ? h(ClientPanel, { connector, actions, run, busy }) : null,
    showToken ? h(TokenPanel, { connector, actions, run, busy, onDone: () => { setForm(null); setError(null) } }) : null,
    error ? h('div', { className: 'bt-connector-error', role: 'alert' }, hostText(error)) : null)
}

// Where each mail provider's authorization code or app password comes from.
const NETEASE_STEPS = [
  'Sign in at {host} and open Settings → POP3/SMTP/IMAP.',
  'Turn on IMAP/SMTP and send the text message it asks for.',
  'Paste the 16-character code below. It is shown only once.',
]
const NETEASE_HELP = 'https://help.mail.163.com/faqDetail.do?code=d7a5dc8471cd0c0e8b4b8f4f8e49998b374173cfe9171305fa1ce630d7f67ac2a5feb28b66796d3b'
const MAIL_GUIDES = {
  qq: {
    host: 'mail.qq.com',
    open: 'https://mail.qq.com',
    help: 'https://help.mail.qq.com/detail/106/985',
    label: 'Authorization code',
    steps: [
      'Sign in at mail.qq.com, click your avatar at the top right, and open Settings → Account and Security → Security Settings.',
      'Turn on the POP3/IMAP/SMTP service, then click Generate authorization code and verify yourself.',
      'Paste the 16-letter code below. Changing your QQ password cancels it.',
    ],
  },
  '163': { host: 'mail.163.com', open: 'https://mail.163.com', help: NETEASE_HELP, label: 'Authorization code', steps: NETEASE_STEPS },
  '126': { host: 'mail.126.com', open: 'https://mail.126.com', help: NETEASE_HELP, label: 'Authorization code', steps: NETEASE_STEPS },
  gmail: {
    host: 'myaccount.google.com',
    open: 'https://myaccount.google.com/apppasswords',
    help: 'https://support.google.com/accounts/answer/185833',
    label: 'App password',
    steps: [
      'Turn on 2-Step Verification for your Google Account.',
      'Open App passwords, create one, and paste the 16-character password below.',
      'Work and school accounts cannot use app passwords.',
    ],
  },
  icloud: {
    host: 'account.apple.com',
    open: 'https://account.apple.com',
    help: 'https://support.apple.com/102654',
    label: 'App password',
    steps: [
      'Your Apple Account needs two-factor authentication.',
      'Sign in at account.apple.com and open Sign-In and Security → App-Specific Passwords.',
      'Generate a password and paste it below.',
    ],
  },
}

export function MailAccount({ account, actions, run, readOnly = false }) {
  const [busy, setBusy] = useState(false)
  const remove = () => {
    if (busy || readOnly) return
    setBusy(true)
    void Promise.resolve(run(actions.mailAccountRemove(account.id))).finally(() => setBusy(false))
  }
  const markId = `mail-${account.provider}`
  return h('div', { className: 'bt-connector', 'data-state': account.error ? 'error' : 'ready' },
    h('div', { className: 'bt-connector-head' },
      h('span', { className: 'bt-connector-mark' }, h(ConnectorMark, { connector: { id: markId, name: account.address } })),
      h('span', { className: 'bt-connector-text' },
        h('span', { className: 'bt-connector-name' }, account.address),
        h('span', { className: 'bt-connector-status' }, account.error ? hostText(account.error) : t('Connected'))),
      h('span', { className: 'bt-connector-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly, onClick: remove }, t('Remove')))))
}

// A Google sign-in the host started.
export function MailPending({ pending }) {
  return h('div', { className: 'bt-connector', 'data-state': 'connecting' },
    h('div', { className: 'bt-connector-head' },
      h('span', { className: 'bt-connector-mark' }, h(ConnectorMark, { connector: { id: 'mail-gmail', name: 'Google' } })),
      h('span', { className: 'bt-connector-text' },
        h('span', { className: 'bt-connector-name' }, pending.address ?? 'Gmail'),
        h('span', { className: 'bt-connector-status' }, t('Finish signing in in your browser.'))),
      h('span', { className: 'bt-connector-actions' }, h(SignInLink, { url: pending.url, small: true }))))
}

// A Google sign-in that failed after the browser came back; the mailboxes already here go on.
export function MailFailure({ error, actions }) {
  return h('div', { className: 'bt-connector', 'data-state': 'error' },
    h('div', { className: 'bt-connector-head' },
      h('span', { className: 'bt-connector-mark' }, h(ConnectorMark, { connector: { id: 'mail-gmail', name: 'Google' } })),
      h('span', { className: 'bt-connector-text' },
        h('span', { className: 'bt-connector-name' }, 'Gmail'),
        h('span', { className: 'bt-connector-status', role: 'alert' }, hostText(error))),
      h('span', { className: 'bt-connector-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void Promise.resolve(actions.connectorCancel?.('mail', { read: true })).catch(() => {}) }, t('Dismiss')))))
}

// The sending rules a mail card added; they only show once there is one.
export function MailRules({ mail, bots, actions, run, readOnly = false }) {
  const allowed = mail?.allowedRecipients ?? []
  const direct = mail?.noDraftFor ?? []
  if (allowed.length === 0 && direct.length === 0) return null
  const rule = (key, name, kind, onRemove) => h('div', { key, className: 'bt-mail-rule' },
    h('span', { className: 'bt-connector-text' },
      h('span', { className: 'bt-mail-rule-name' }, name),
      h('span', { className: 'bt-connector-status' }, kind)),
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => { if (!readOnly) onRemove() } }, t('Remove')))
  return h('div', { className: 'bt-connector bt-mail-rules', 'data-state': 'ready' },
    h('div', { className: 'bt-mail-rules-title' }, t('Sending rules')),
    allowed.map(addr => rule(`r:${addr}`, addr, t('Allow recipient'), () => void run(actions.mailRuleSet({ removeRecipient: addr })))),
    direct.map(botId => rule(`b:${botId}`, (bots ?? []).find(b => b.id === botId)?.name ?? botId, t('Allow this Bot to send directly'), () => void run(actions.mailRuleSet({ botId, noDraft: false })))))
}

const PROVIDERS = [['qq', 'QQ'], ['163', '163'], ['126', '126'], ['gmail', 'Gmail'], ['icloud', 'iCloud'], ['other', 'Other']]
const guessProvider = (address) => {
  const domain = address.split('@')[1]?.toLowerCase() ?? ''
  if (['qq.com', 'foxmail.com'].includes(domain)) return 'qq'
  if (['163.com', '126.com'].includes(domain)) return domain.slice(0, 3)
  if (['gmail.com', 'googlemail.com'].includes(domain)) return 'gmail'
  if (['icloud.com', 'me.com', 'mac.com'].includes(domain)) return 'icloud'
  return ''
}

// The host's Gmail verification failures, by code. Copied diagnostics carry the code
// and the client facts only, never the address, the password or the host's text.
const GMAIL_FAILURES = {
  'bot/mail-gmail-timeout': 'Gmail did not answer within 20 seconds. Check that your network or proxy can reach Gmail, then try again.',
  'bot/mail-gmail-network': 'Could not reach Gmail. Check your network, firewall, or proxy, then try again.',
  'bot/mail-gmail-tls': 'Could not open a secure connection to Gmail. Check your network or proxy settings, then try again.',
  'bot/mail-gmail-auth': 'Gmail refused the sign-in. Check your app password, then try again.',
  'bot/mail-gmail-signin': 'Gmail needs a browser sign-in. Sign in to Google in your browser, complete any security checks, then try Add again.',
  'bot/mail-gmail-verification': 'Could not verify Gmail. Try again, or copy the diagnostics for support.',
}

export function mailDiagnostics(code, provider) {
  const facts = clientFacts()
  return [
    'DS Bot mailbox add diagnostics',
    `Code: ${code}`,
    `Provider: ${provider}`,
    `Surface: ${facts.surface}`,
    `Language: ${facts.language}`,
    `User agent: ${facts.userAgent}`,
    `Time: ${new Date().toISOString()}`,
  ].join('\n')
}

// The add form opens under the Mailbox catalog row. While the host verifies the
// login every field is disabled, so a second click cannot add twice; a good add
// closes the form and drops what was typed.
function MailForm({ mail, actions, onClose, cancelable = true, onSigning = null }) {
  const [fields, setFields] = useState({ address: '', password: '', provider: '', imapHost: '', smtpHost: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [copies, setCopies] = useState(0)
  const busyRef = useRef(false)
  const set = (key, value) => setFields(current => ({ ...current, [key]: value }))
  const chosen = fields.provider || guessProvider(fields.address) || 'qq'
  const guide = MAIL_GUIDES[chosen]
  const google = chosen === 'gmail' && mail?.google === true
  const go = (task, done) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    setCopies(0)
    void Promise.resolve().then(task).then(done, (failure) => {
      const code = typeof failure?.code === 'string' ? failure.code : undefined
      setError({ message: failure?.message ?? String(failure), code, provider: chosen })
    }).finally(() => { busyRef.current = false; setBusy(false) })
  }
  const gmailFailure = error && Object.hasOwn(GMAIL_FAILURES, error.code ?? '') ? GMAIL_FAILURES[error.code] : null
  const copyDiagnostics = () => {
    void navigator.clipboard?.writeText(mailDiagnostics(error.code, error.provider)).then(() => setCopies(n => n + 1), () => {})
  }
  const add = () => go(() => actions.mailAccountAdd({ address: fields.address.trim(), password: fields.password, provider: chosen, imapHost: fields.imapHost.trim(), smtpHost: fields.smtpHost.trim() }), onClose)
  const signInWithGoogle = () => go(async () => {
    onSigning?.(true)
    try { return await actions.mailAccountAdd({ address: fields.address.trim(), google: true }) } finally { onSigning?.(false) }
  }, onClose)
  const input = (key, label, extra = {}) => h('input', { className: 'bt-input', 'aria-label': label, placeholder: label, value: fields[key], autoComplete: 'off', spellCheck: false, disabled: busy, onChange: e => set(key, e.target.value), ...extra })
  return h('div', { className: 'bt-connector-form bt-mail-form' },
    h(Segmented, { label: t('Provider'), value: chosen, className: 'bt-mail-seg' },
      PROVIDERS.map(([id, label]) => h('button', { key: id, type: 'button', 'aria-pressed': chosen === id, disabled: busy, onClick: () => set('provider', id) }, id === 'other' ? t(label) : label))),
    guide ? h('div', { className: 'bt-mail-guide' },
      h('ol', null, guide.steps.map(step => h('li', { key: step }, t(step, { host: guide.host })))),
      h('div', { className: 'bt-mail-links' },
        h('button', { type: 'button', className: 'bt-connector-link', onClick: () => openPage(guide.open) }, t('Open {host}', { host: guide.host })),
        h('button', { type: 'button', className: 'bt-connector-link', onClick: () => openPage(guide.help) }, t('Official help')))) : null,
    input('address', t('Email address'), { type: 'email' }),
    h('label', { className: 'bt-q-field bt-secret-field' }, h(MaskedInput, { value: fields.password, onChange: value => set('password', value), onEnter: add, label: t(guide?.label ?? 'Password or app password'), disabled: busy })),
    chosen === 'other' ? h('div', { className: 'bt-provider-pair' }, input('imapHost', t('IMAP host')), input('smtpHost', t('SMTP host'))) : null,
    busy && chosen === 'gmail' ? h('div', { className: 'bt-set-hint', role: 'status' }, t('Checking Gmail. This can take up to 20 seconds.')) : null,
    error ? h('div', { className: 'bt-mail-error', role: 'alert' }, gmailFailure ? t(gmailFailure) : hostText(error.message)) : null,
    gmailFailure ? h('div', { className: 'bt-mail-links' },
      h('button', { type: 'button', className: 'bt-connector-link', onClick: copyDiagnostics }, t('Copy diagnostics')),
      h('span', { className: 'bt-connector-copied', role: 'status' },
        copies > 0 ? h('span', { key: copies, className: 'bt-connector-copied-text' }, h(CheckIcon), t('Copied to clipboard')) : null)) : null,
    h('div', { className: 'bt-secret-row-actions' },
      google ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: signInWithGoogle }, t('Sign in with Google')) : null,
      h('span', { className: 'bt-set-hint' }),
      cancelable ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onClose }, t('Cancel')) : null,
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || !fields.address.includes('@') || fields.password === '' || (chosen === 'other' && (fields.imapHost.trim() === '' || fields.smtpHost.trim() === '')), onClick: add }, busy ? t('Verifying…') : t('Add'))))
}

// The Mailbox in the catalog: one row for every mail service, with the add form.
export function MailCatalogRow({ mail, actions, readOnly = false }) {
  const [open, setOpen] = useState(false)
  const row = useRef(null)
  useMorph(row, String(open))
  return h('div', { ref: row, className: 'bt-connector', 'data-state': 'off' },
    h('div', { className: 'bt-connector-head' },
      h('span', { className: 'bt-connector-mark' }, h(ConnectorMark, { connector: { id: 'mail', name: t('Mailbox') } })),
      h('span', { className: 'bt-connector-text' },
        h('span', { className: 'bt-connector-name' }, t('Mailbox')),
        h('span', { className: 'bt-connector-status' }, t('QQ, 163, 126, Gmail, iCloud, and other IMAP mail'))),
      open ? null : h('span', { className: 'bt-connector-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => { if (!readOnly) setOpen(true) } }, (mail?.accounts?.length ?? 0) > 0 ? t('Add another') : t('Connect')))),
    !readOnly && open ? h(MailForm, { mail, actions, onClose: () => setOpen(false) }) : null)
}

// The name an address suggests: mcp.acme.com reads as Acme.
export function nameFromAddress(address) {
  let host
  try { host = new URL(address.trim()).hostname } catch { return '' }
  if (!host.includes('.') || /^[\d.]+$/.test(host)) return host.replace(/^\[|\]$/g, '')
  const parts = host.split('.').slice(0, -1).filter(part => !/^(?:www|mcp|api|remote)$/.test(part))
  const word = parts.at(-1) ?? host.split('.')[0]
  return word.slice(0, 1).toUpperCase() + word.slice(1)
}

// Your own MCP servers: an address, a command, or ones found in other apps.
export function AddMenu({ actions, run, initialKind = null, initialName = '', initialUrl = '', onCancel = null, onAdded = null, titled = true, readOnly = false }) {
  const [kind, setKind] = useState(initialKind)
  const [name, setName] = useState(initialName)
  const [url, setUrl] = useState(initialUrl)
  const [command, setCommand] = useState('')
  const [found, setFound] = useState(null)
  const [picked, setPicked] = useState([])
  const [busy, setBusy] = useState(false)
  const row = useRef(null)
  // Someone who left while the server answered stays where they are.
  const here = useRef(true)
  useEffect(() => {
    here.current = true
    return () => { here.current = false }
  }, [])
  useMorph(row, `${kind}:${found === null}`)
  const reset = () => {
    if (!here.current) return
    setKind(initialKind)
    setName('')
    setUrl('')
    setCommand('')
    setFound(null)
    setPicked([])
    if (initialKind !== null) onCancel?.()
  }
  const choose = (next) => {
    setKind(next)
    if (next === 'import' && found === null) void Promise.resolve(actions.connectorImportScan()).then(list => setFound(Array.isArray(list) ? list : list?.items ?? []), () => setFound([]))
  }
  const key = (item) => `${item.source}:${item.name}`
  const suggested = kind === 'url' ? nameFromAddress(url) : ''
  const finalName = name.trim() || suggested
  const ready = finalName !== '' && (kind === 'url' ? url.trim() !== '' : command.trim() !== '')
  // Whether the address needs a sign-in is the server's answer, not the user's guess.
  const add = () => {
    if (readOnly || !ready || busy) return
    setBusy(true)
    const task = kind === 'url'
      ? actions.connectorAdd({ name: finalName, url: url.trim(), oauth: 'auto' })
      : actions.connectorAdd({ name: finalName, command: command.trim() })
    void Promise.resolve(run(task, (view) => {
      if (!here.current) return
      onAdded?.(view)
      reset()
    })).finally(() => setBusy(false))
  }
  return h('div', { ref: row, className: 'bt-connector', 'data-state': 'off' },
    !titled ? null : h('div', { className: 'bt-connector-head' },
      h('span', { className: 'bt-connector-mark' }, h(ConnectorMark, { connector: { id: 'custom', name: '+' } })),
      h('span', { className: 'bt-connector-text' },
        h('span', { className: 'bt-connector-name' }, t('Other MCP server')),
        h('span', { className: 'bt-connector-status' }, t('An address, a command, or one from Claude Desktop, Cursor, or VS Code'))),
      kind === null ? h('span', { className: 'bt-connector-actions' }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => { if (!readOnly) choose('url') } }, t('Add'))) : null),
    kind === null ? null : h('div', { className: 'bt-connector-form' },
      h(Segmented, { label: t('Kind of server'), value: kind },
        [['url', t('Address')], ['command', t('Command')], ['import', t('Import from other apps')]].map(([id, label]) => h('button', { key: id, type: 'button', 'aria-pressed': kind === id, disabled: readOnly, onClick: () => { if (!readOnly) choose(id) } }, label))),
      kind === 'import'
        ? (found === null ? h('span', { className: 'bt-set-hint' }, t('Scanning…'))
          : found.length === 0 ? h('span', { className: 'bt-set-hint' }, t('No MCP servers found in Claude Desktop, Cursor, or VS Code settings.'))
            : h('div', { className: 'bt-mail-rules' }, found.map(item => h('div', { key: key(item), className: 'bt-mail-rule' },
              h('span', { className: 'bt-connector-text' },
                h('span', { className: 'bt-mail-rule-name' }, item.name),
                h('span', { className: 'bt-connector-status' }, `${item.source} · ${item.url ?? item.command}`)),
              h(Switch, { label: item.name, disabled: readOnly, on: picked.some(p => key(p) === key(item)), onChange: on => setPicked(list => on ? [...list, { source: item.source, name: item.name }] : list.filter(p => key(p) !== key(item))) })))))
        : [
          kind === 'url'
            ? h('input', { key: 'url', className: 'bt-input', 'aria-label': t('Server address'), placeholder: 'https://…', value: url, spellCheck: false, autoFocus: true, disabled: readOnly || busy, onChange: e => setUrl(e.target.value), onKeyDown: e => { if (e.key === 'Enter') add() } })
            : h('input', { key: 'cmd', className: 'bt-input', 'aria-label': t('Command'), placeholder: t('Command, e.g. npx -y some-mcp'), value: command, spellCheck: false, autoFocus: true, disabled: readOnly || busy, onChange: e => setCommand(e.target.value), onKeyDown: e => { if (e.key === 'Enter') add() } }),
          h('input', { key: 'name', className: 'bt-input', 'aria-label': t('Name'), placeholder: suggested || t('Name'), value: name, disabled: readOnly || busy, onChange: e => setName(e.target.value), onKeyDown: e => { if (e.key === 'Enter') add() } }),
        ],
      h('div', { className: 'bt-secret-row-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: reset }, t('Cancel')),
        kind === 'import'
          ? h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: readOnly || picked.length === 0, onClick: () => { if (!readOnly) void run(actions.connectorImport(picked), reset) } }, t('Import {count}', { count: picked.length }))
          : h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: readOnly || !ready || busy, onClick: add }, busy ? t('Connecting…') : t('Add')))))
}

// --- connect dialog --------------------------------------------------------

// The mailbox is many accounts behind one catalog entry.
export function mailboxOf(mail) {
  const accounts = mail?.accounts ?? []
  const pending = mail?.pending ?? []
  return {
    id: 'mail', name: t('Mailbox'), category: 'work', about: t('QQ, 163, 126, Gmail, iCloud, and other IMAP mail'),
    state: accounts.length > 0 ? 'ready' : pending.length > 0 || mail?.finishing ? 'connecting' : 'off',
    ...(accounts.length === 0 && mail?.error ? { error: mail.error } : {}),
    account: accounts.length === 1 ? accounts[0].address : accounts.length > 1 ? t('{count} accounts', { count: accounts.length }) : null,
    ...(accounts.length === 0 && pending.length > 0 ? { pending: { kind: 'browser', url: pending.at(-1).url } } : {}),
  }
}

export const connectAppsOf = roster => [mailboxOf(roster?.connectors?.mail), ...(roster?.connectors?.connectors ?? []).filter(entry => entry.id !== 'mail')]

// Without a credential, or after a sign-in that failed, there is nothing to retry with.
const signsInAgain = app => app.readOnly === undefined || app.signInFailed === true

const isAllowlisted = app => Boolean(app.auth?.allowlist && !app.auth.client?.id)

// What has to be filled in before this app can connect, or null when a click is enough.
function formOf(app) {
  const auth = app.auth ?? {}
  if (app.id === 'mail') return 'mail'
  if (isAllowlisted(app)) return 'allowlist'
  if (auth.kind === 'key' || (auth.kind === 'oauth' && auth.token && !auth.client?.id)) return 'token'
  if (auth.kind === 'cli') return 'cli'
  return null
}

const DONE_MS = 1400
// The sign-in page the user went to last. A dialog closed and opened again still waits for it.
let visitedPage = null

// Connecting looks the same wherever it starts: the page, an app's own view and a
// request card in a chat all hold this flow and draw its one dialog.
// `rows`: the caller draws each app's own state, so one that needs no answer gets no dialog.
export function useConnect({ apps, mail = null, actions, readOnly = false, onUseLocal = null, rows = false }) {
  const [flow, setFlow] = useState(null)
  const seq = useRef(0)
  const live = useRef(null)
  const setLive = (next) => { live.current = next; setFlow(next) }
  useEffect(() => () => { live.current = null }, [])
  // An answer that comes late, after its dialog closed or gave way to another, changes nothing.
  const patch = (key, next) => { if (key !== undefined && live.current?.key === key) setLive({ ...live.current, ...next }) }
  // `signing`: the task leads to a sign-in, so closing the dialog before its page is ready ends it.
  const run = (task, after, failed, signing = false) => {
    const key = live.current?.key
    patch(key, { busy: true, error: null, signing })
    return Promise.resolve(task).then((value) => {
      if (live.current?.key === key && live.current.quiet) setLive(null)
      after?.(value)
    }, (failure) => {
      failed?.(failure)
      patch(key, { quiet: false, error: failure?.message ?? String(failure) })
    }).finally(() => patch(key, { busy: false, retrying: false, signing: false }))
  }
  const signIn = (app, payload = {}) => void run(actions.connectorConnect(app.id, payload), null, null, true)
  const go = (app) => {
    const auth = app.auth ?? {}
    if (auth.kind === 'cli') return signIn(app, { mode: 'cli' })
    if (auth.kind === 'oauth' && (app.state !== 'error' || signsInAgain(app))) return signIn(app)
    if (app.state === 'error') return void run(actions.connectorRetry(app.id))
    return void run(actions.connectorConnect(app.id, {}))
  }
  const start = (app) => {
    if (readOnly) return
    seq.current += 1
    // Kept while a sign-in waits: if that fails, this is what the user comes back to.
    const form = formOf(app)
    // Nothing to ask and nowhere to go: the row itself shows it.
    const quiet = rows && !app.pending && form === null && !['oauth', 'cli'].includes(app.auth?.kind) && app.state === 'off'
    // A saved key may be fine and the server was away: try it before asking for another.
    const saved = form === 'token' && app.state === 'error' && (app.auth.kind === 'key' || app.readOnly !== undefined)
    setLive({ id: app.id, key: seq.current, form, quiet, retrying: saved, busy: false, error: null })
    // The client form belongs to the attempt that is already waiting; a new one would
    // change the redirect address the user may have registered.
    if (app.pending || app.state === 'needs-client' || (form !== null && !saved) || app.cli?.setup) return
    go(app)
  }
  const close = (cancel = false) => {
    const current = live.current
    if (current === null) return
    const app = apps.find(entry => entry.id === current.id)
    // Closed before the sign-in page was ready: nothing is waiting for an answer yet.
    // A mailbox sign-in that failed has been read by now.
    const read = app?.id === 'mail' && Boolean(app.error) && !app.pending
    if (cancel || read || (current.busy && (current.form === null || current.signing) && !app?.pending && app?.state !== 'ready')) {
      // Several mailboxes may be signing in: the one meant is the one on screen.
      const which = app?.id !== 'mail' ? [] : read && !cancel && !current.busy ? [{ read: true }] : app.pending ? [{ url: app.pending.url }] : []
      void Promise.resolve(actions.connectorCancel?.(current.id, ...which)).catch(() => {})
    }
    setLive(null)
  }
  const app = flow === null ? null : apps.find(entry => entry.id === flow.id) ?? null
  const dialog = h(ConnectDialog, {
    key: 'connect',
    flow: flow !== null && !flow.quiet && app !== null ? flow : null,
    app, mail, actions, run,
    onStart: () => app && go(app),
    onForm: (key, form) => patch(key, { form, error: null }),
    // The mail form sends its own request; closing the dialog has to end that one too.
    onSigning: (key, on) => patch(key, { busy: on, signing: on }),
    onClose: () => close(),
    onCancel: () => close(true),
    onUseLocal: onUseLocal ? (local) => { setLive(null); onUseLocal(local) } : null,
  })
  return { start, dialog, open: flow !== null, busyId: flow?.busy ? flow.id : null }
}

function ConnectDialog({ flow, app, mail, actions, run, onStart, onForm, onSigning, onClose, onCancel, onUseLocal }) {
  // One object per change: useLinger stores what it is given and renders again for a new one.
  const current = useMemo(() => flow === null ? null : { flow, app }, [flow, app])
  const [shown, leaving] = useLinger(current, 160)
  return shown ? h(ConnectSteps, { key: shown.flow.key, ...shown, leaving, mail, actions, run, onStart, onForm, onSigning, onClose, onCancel, onUseLocal }) : null
}

function connectStep(app, flow) {
  if (app.state === 'ready') return 'done'
  if (app.pending?.kind === 'browser' || app.pending?.kind === 'device') return app.pending.kind
  if (app.state === 'needs-client') return 'client'
  // A form stays while its own answer is on the way: what was typed is still there if it fails.
  const sending = flow.busy && !flow.retrying && !app.cli?.setup
  if (flow.form !== null && (sending || (app.state !== 'connecting' && !flow.retrying))) return flow.form
  if (flow.busy || app.state === 'connecting') return 'busy'
  return 'stopped'
}

function ConnectSteps({ flow, app, leaving, mail, actions, run, onStart, onForm, onSigning, onClose, onCancel, onUseLocal }) {
  const [xMode, setXMode] = useState(app.mode === 'api' || app.mode === 'oauth' || app.pending?.kind === 'browser' ? 'api' : 'cli')
  const [pasting, setPasting] = useState(false)
  const [left, setLeft] = useState(visitedPage)
  const body = useRef(null)
  const step = connectStep(app, flow)
  const error = flow.error ?? (['stopped', 'token', 'cli', 'mail'].includes(step) ? app.error ?? null : null)
  useMorph(body, `${step}:${left}:${pasting}:${xMode}:${error !== null}`)
  useEffect(() => {
    if (step !== 'done' || leaving) return undefined
    const timer = setTimeout(onClose, DONE_MS)
    return () => clearTimeout(timer)
  }, [step, leaving])
  const quiet = (label, onClick) => h('button', { type: 'button', className: 'bt-cx-link', onClick }, label)
  const page = app.pending?.url ?? app.pending?.userCode
  const away = (step === 'browser' || step === 'device') && left === page
  const leave = () => { visitedPage = page; setLeft(page) }
  const waiting = step === 'busy' || away
  const line = {
    done: app.account ?? null,
    busy: cliSetupText(app.cli?.setup) ?? t('Connecting…'),
    browser: away ? t('Finish signing in in your browser.') : null,
    stopped: error === null && app.about ? t(app.about) : null,
    token: app.about ? t(app.about) : null,
  }[step] ?? null
  const usesToken = app.auth?.kind === 'oauth' && app.auth.token === true
  let content = null
  if (step === 'browser') {
    // The mailbox signs in at Google, which reports back by itself.
    const own = app.id !== 'mail'
    content = [
      pasting ? h(PasteAddress, { key: 'paste', app, actions, run }) : null,
      h(SignInLink, { key: 'go', url: app.pending.url, onLeave: leave }),
      h('div', { key: 'links', className: 'bt-cx-links' },
        pasting || !own || !away ? null : quiet(t('Did not come back here?'), () => setPasting(true)),
        quiet(t('Cancel'), onCancel)),
    ]
  } else if (step === 'device') {
    content = h(DeviceCode, { app, onLeave: leave, links: [
      usesToken ? quiet(t('Use a token instead'), () => void run(actions.connectorCancel(app.id), () => onForm(flow.key, 'token'))) : null,
      quiet(t('Cancel'), onCancel),
    ] })
  } else if (step === 'stopped') {
    content = [
      h('button', { key: 'main', type: 'button', className: 'bt-send bt-cx-wide', onClick: onStart }, error === null ? t('Connect') : t('Try again')),
      usesToken ? h('div', { key: 'links', className: 'bt-cx-links' }, quiet(t('Use a token instead'), () => onForm(flow.key, 'token'))) : null,
    ]
  } else if (step === 'busy' && app.cli?.setup) {
    content = h('div', { className: 'bt-cx-links' }, quiet(t('Cancel'), onCancel))
  } else if (step === 'client') content = h(ClientPanel, { connector: app, actions, run, onCancel, busy: flow.busy })
  else if (step === 'token') content = h(TokenPanel, { connector: app, actions, run, busy: flow.busy })
  else if (step === 'allowlist') content = h(AllowlistPanel, { connector: app, onUseLocal })
  else if (step === 'mail') content = h(MailForm, { mail, actions, cancelable: false, onClose: () => {}, onSigning: on => onSigning(flow.key, on) })
  else if (step === 'cli') content = h(CliPanel, { connector: app, actions, run, onCliConnect: onStart, readOnly: false, busy: flow.busy, xMode, onModeChange: setXMode })
  return h(Dialog, {
    portal: true,
    leaving,
    label: t('Connect {name}', { name: app.name }),
    size: 'sm',
    className: 'bt-cx',
    escapePriority: ESCAPE_PRIORITY.MODAL_CHILD,
    onClose,
  },
  h('button', { type: 'button', className: 'bt-icon-btn bt-cx-close', 'aria-label': t('Close'), onClick: onClose }, h(CloseIcon)),
  h('div', { ref: body, className: 'bt-cx-body', 'data-step': step },
    h('span', { className: 'bt-cx-icon' }, h(ConnectorMark, { connector: app }),
      step === 'done' ? h('span', { className: 'bt-cx-badge bt-cx-badge-done' }, h(CheckIcon))
        : waiting ? h('span', { className: 'bt-cx-badge' }, h('span', { className: 'bt-spin bt-cx-spin' }, h(SpinnerIcon))) : null),
    h('div', { className: 'bt-cx-head', role: 'status' },
      h('h2', null, step === 'done' ? t('{name} is connected', { name: app.name }) : t('Connect {name}', { name: app.name })),
      line ? h('p', null, line) : null),
    error !== null ? h('div', { className: 'bt-cx-error', role: 'alert' }, hostText(error)) : null,
    content ? h('div', { className: 'bt-cx-content' }, content) : null))
}

function PasteAddress({ app, actions, run }) {
  const [input, setInput] = useState('')
  const finish = () => { if (input.trim() !== '') void run(actions.connectorSignInCode(app.id, input.trim())) }
  return h('div', { className: 'bt-cx-paste' },
    h('input', { className: 'bt-input', 'aria-label': t('Paste the address you land on'), placeholder: t('Paste the address you land on'), value: input, spellCheck: false, autoComplete: 'off', autoFocus: true, onChange: e => setInput(e.target.value), onKeyDown: e => { if (e.key === 'Enter') finish() } }),
    h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: input.trim() === '', onClick: finish }, t('Finish sign-in')))
}

function DeviceCode({ app, links, onLeave }) {
  const { userCode, verificationUri, verificationUriComplete } = app.pending
  const host = verificationUri.replace(/^https?:\/\//, '').split('?')[0]
  const copies = useCodeCopies(userCode)
  return [
    h('button', { key: 'code', type: 'button', className: 'bt-cx-code', 'aria-label': t('Copy'), onClick: () => void copyCode(userCode) },
      h('code', { className: 'bt-connector-code' }, userCode),
      h('span', { className: 'bt-cx-copied', role: 'status' }, copies > 0 ? h('span', { key: copies, className: 'bt-connector-copied-text' }, h(CheckIcon), t('Copied to clipboard')) : t('Copy'))),
    h('p', { key: 'hint', className: 'bt-cx-hint' }, t('Paste the code on {host} and authorize.', { host })),
    h(SignInLink, { key: 'go', url: verificationUriComplete || verificationUri, code: userCode, onLeave }),
    h('div', { key: 'links', className: 'bt-cx-links' }, links),
  ]
}

// --- cards ---------------------------------------------------------------

// Request cards compose DeepView + declarative block primitives directly,
// keeping connectors.js decoupled from the lazy `deep-view` blueprint runtime.

const MailIcon = () => h('svg', { width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
  h('rect', { x: 2.5, y: 4.5, width: 15, height: 11, rx: 2 }),
  h('path', { d: 'M3 5.5l7 5 7-5' }))

export function ConnectorCard({ sessionId, bot, request, actions, onConnect = null, inline = false }) {
  const name = request.name ?? request.connectorId
  const hold = useDockHold(sessionId, 'connector', request.id, actions, inline)
  const { busy, error, run } = useCardAction(() => {
    hold()
    return actions.connectorRequestCancel(request.id)
  })
  const connect = () => {
    if (busy) return
    hold()
    if (onConnect) onConnect()
    else actions.openConnectors?.()
  }
  const dismiss = () => { void run() }
  return h(DeepView, {
    className: 'bt-connector-card',
    title: t('{bot} needs {name}', { bot: bot.name, name }),
    detail: request.purpose || null,
    busy,
    error,
    onDismiss: busy ? null : dismiss,
    onFocusCapture: hold,
    onPointerDownCapture: hold,
    buttons: [
      { key: 'dismiss', label: t('Dismiss'), variant: 'secondary', disabled: busy, onClick: dismiss },
      { key: 'connect', label: t('Connect'), variant: 'primary', disabled: busy, onClick: connect },
    ],
  })
}

function SettledConnector({ bot, request }) {
  const connected = request.status === 'connected'
  return h(DeepView, {
    settled: true,
    className: 'bt-connector-card',
    title: t('{bot} needs {name}', { bot: bot.name, name: request.name ?? request.connectorId }),
    detail: request.purpose || null,
    dismissed: !connected,
    checked: connected,
    checkedLabel: t('Connected'),
    badge: h('span', { className: 'bt-q-badge' }, connected ? t('Connected') : t('Canceled')),
  })
}

// Outlives the card's change from pending to settled, so the dialog can say it is done.
function ConnectorRequest({ sessionId, bot, request, roster, actions, inline = false, hidden = false, onOpen = null }) {
  const mail = roster?.connectors?.mail ?? null
  const apps = connectAppsOf(roster)
  const { start, dialog, open } = useConnect({ apps, mail, actions, readOnly: Boolean(roster?.readOnly) })
  const app = apps.find(entry => entry.id === request.connectorId)
  useEffect(() => { onOpen?.(open) }, [open])
  useEffect(() => () => { onOpen?.(false) }, [])
  const card = hidden ? h(CellEmpty) : h('div', { className: 'bt-q-inline' }, request.status === 'pending'
    ? h(ConnectorCard, { sessionId, bot, request, actions, inline, onConnect: app ? () => start(app) : null })
    : h(SettledConnector, { bot, request }))
  return [h(Fragment, { key: 'card' }, card), dialog]
}

const humanSize = bytes => bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`

const NONE = {}
export function ConnectorToolCell({ sessionId, callId, modelCallId, callSeq, callTime, done, content, roster, actions, heldCards = NONE }) {
  const bot = roster.byId[sessionId]
  if (!bot) return h(CellEmpty)
  const request = requestOfCall(roster.connectorRequests?.[bot.id], sessionId, { callId, modelCallId, callSeq, callTime })
  if (request) {
    const hidden = request.status === 'pending' && heldCards[heldCardKey('connector', request.id)] > 0
    return h(ConnectorRequest, { key: request.id, sessionId, bot, request, roster, actions, hidden, inline: true })
  }
  if (done && /already connected/.test(contentText(content))) return h(CellEmpty)
  return h(CellEmpty)
}

export function ConnectorTail({ ctx }) {
  const { sessionId, actions, use } = ctx
  const roster = use.roster(value => value)
  const shown = use.cards(state => state[sessionId]) ?? NONE
  const held = use.heldCards(state => state[sessionId]) ?? NONE
  // The request whose dialog is open stays until the dialog has said it is done.
  const [openId, setOpenId] = useState(null)
  const [keptId] = useLinger(openId, 200)
  const bot = roster.byId?.[sessionId]
  if (!bot || currentPart(bot) !== sessionId) return null
  const drawn = entry => shown[entry.id] > 0 && !(held[heldCardKey('connector', entry.id)] > 0)
  const waiting = entry => entry.status === 'pending' && !drawn(entry)
  const requests = (roster.connectorRequests?.[bot.id] ?? []).filter(entry => waiting(entry) || entry.id === keptId)
  if (requests.length === 0) return null
  return requests.map(request => h(ConnectorRequest, {
    key: request.id, sessionId, bot, request, roster, actions, hidden: !waiting(request),
    onOpen: open => setOpenId(id => open ? request.id : id === request.id ? null : id),
  }))
}

const RULE_LABELS = {
  'allow-recipient': 'Allow recipient',
  'require-approval': 'Needs approval',
  'no-draft': 'Allow this Bot to send directly',
}

function MailApprovalMenu({ bot, request, rule, onPick, actions, disabled = false }) {
  const [open, setOpen] = useState(false)
  const root = useRef(null)
  useEscape(() => setOpen(false), open)
  useEffect(() => {
    if (!open) return undefined
    const away = (event) => { if (!root.current?.contains(event.target)) setOpen(false) }
    document.addEventListener('pointerdown', away, true)
    return () => { document.removeEventListener('pointerdown', away, true) }
  }, [open])
  const choose = (mode) => {
    setOpen(false)
    onPick(mode)
    void Promise.resolve(actions.mailRuleSet?.({
      mode,
      botId: bot.id,
      recipients: [request.to, request.cc, request.bcc].filter(Boolean).join(', '),
    })).catch(() => {})
  }
  return h('div', { ref: root, className: 'bt-mail-rule-wrap' },
    h('button', {
      type: 'button', className: 'bt-mail-rule-btn', disabled,
      'aria-haspopup': 'menu', 'aria-expanded': open,
      onClick: () => setOpen(v => !v),
    }, t(RULE_LABELS[rule] ?? 'Needs approval'), h(ChevronDownIcon)),
    open ? h('div', { className: 'bt-menu bt-menu-up bt-mail-rule-menu', role: 'menu' },
      ['allow-recipient', 'require-approval', 'no-draft'].map(mode => h('button', {
        key: mode, type: 'button', role: 'menuitemradio', 'aria-checked': rule === mode,
        onClick: () => choose(mode),
      }, h('span', { className: 'bt-mail-rule-item-text' }, t(RULE_LABELS[mode])), rule === mode ? h(CheckIcon) : null)),
      h('div', { className: 'bt-menu-sep', role: 'separator' }),
      h('button', {
        type: 'button', role: 'menuitem',
        onClick: () => { setOpen(false); actions.openConnectors?.() },
      }, h('span', { className: 'bt-mail-rule-item-text' }, t('Manage rules')))) : null)
}

function mailFrom(request, roster) {
  const account = (roster?.connectors?.mail?.accounts ?? []).find(entry => entry.id === request.account)
  return account?.address ?? request.account ?? ''
}

export function MailSendCard({ sessionId, bot, request, roster, actions, inline = false }) {
  const from = mailFrom(request, roster)
  const [subject, setSubject] = useState(() => String(request.subject ?? ''))
  const [to, setTo] = useState(() => String(request.to ?? ''))
  const [cc, setCc] = useState(() => String(request.cc ?? ''))
  const [bcc, setBcc] = useState(() => String(request.bcc ?? ''))
  const [body, setBody] = useState(() => String(request.body ?? ''))
  const [rule, setRule] = useState('require-approval')
  const hold = useDockHold(sessionId, 'mail', request.id, actions, inline)
  const { busy, error, run } = useCardAction((choice, extra) => {
    hold()
    return actions.mailSendAnswer(request.id, choice, extra)
  })
  const send = () => {
    const fields = { subject, from: String(from), to, cc, ...(request.bcc ? { bcc } : {}), body }
    void run('send', { fields, rule })
  }
  const discard = () => { void run('cancel', { rule }) }
  const attachments = request.attachmentDetails?.length
    ? t('Attachments: {names}', { names: request.attachmentDetails.map(a => a.size !== undefined ? `${a.name} (${humanSize(a.size)})` : a.name).join(', ') })
    : ''
  const fields = [
    { id: 'subject', kind: 'text', ariaLabel: t('Subject'), placeholder: t('Subject'), value: subject, onChange: next => { hold(); setSubject(next) } },
    { id: 'from', kind: 'text', label: t('From'), inlineLabel: true, value: String(from), readOnly: true },
    { id: 'to', kind: 'text', label: t('To'), inlineLabel: true, placeholder: 'name@example.com', value: to, onChange: next => { hold(); setTo(next) } },
    { id: 'cc', kind: 'text', label: t('Cc'), inlineLabel: true, placeholder: 'name@example.com', value: cc, onChange: next => { hold(); setCc(next) } },
    ...(request.bcc ? [{ id: 'bcc', kind: 'text', label: t('Bcc'), inlineLabel: true, placeholder: 'name@example.com', value: bcc, onChange: next => { hold(); setBcc(next) } }] : []),
    { id: 'body', kind: 'textarea', ariaLabel: t('Message'), placeholder: t('Write a message…'), value: body, rows: 4, onChange: next => { hold(); setBody(next) } },
  ]
  return h(DeepView, {
    wide: true,
    className: 'bt-mail-card',
    title: t('Mail'),
    icon: h(MailIcon),
    busy,
    error,
    onDismiss: busy ? null : discard,
    onFocusCapture: hold,
    onPointerDownCapture: hold,
    footer: h(DeepViewActions, {
      start: h(MailApprovalMenu, { bot, request, rule, onPick: setRule, actions, disabled: busy }),
      actions: [
        { key: 'discard', label: t('Discard'), variant: 'secondary', disabled: busy, onClick: discard },
        { key: 'send', label: t('Send'), variant: 'primary', disabled: busy, onClick: send },
      ],
    }),
  },
  h(DeepViewFields, { dense: true, fields, busy, onSubmit: send }),
  attachments ? h('div', { className: 'bt-mail-attachments' }, attachments) : null)
}

function SettledMail({ request }) {
  const sent = request.status === 'sent'
  const failed = request.status === 'failed'
  const badgeText = sent ? t('Sent') : failed ? t('Failed') : t('Discarded')
  const detail = [request.subject, request.to ? `${t('To')}: ${request.to}` : ''].filter(Boolean).join(' · ') || null
  return h(DeepView, {
    settled: true,
    className: 'bt-mail-card',
    title: t('Mail'),
    icon: h(MailIcon),
    detail,
    dismissed: !sent && !failed,
    checked: sent,
    checkedLabel: t('Sent'),
    badge: h('span', { className: 'bt-q-badge' }, badgeText),
  })
}

export function MailToolCell({ sessionId, callId, modelCallId, callSeq, callTime, roster, actions, heldCards = NONE }) {
  const bot = roster.byId[sessionId]
  if (!bot) return h(CellEmpty)
  const request = requestOfCall(roster.mailRequests?.[bot.id], sessionId, { callId, modelCallId, callSeq, callTime })
  if (request?.status === 'pending' && heldCards[heldCardKey('mail', request.id)] > 0) return h(CellEmpty)
  if (request) {
    return request.status === 'pending'
      ? h('div', { className: 'bt-q-inline' }, h(MailSendCard, { sessionId, bot, request, roster, actions, inline: true }))
      : h('div', { className: 'bt-q-inline' }, h(SettledMail, { bot, request, roster }))
  }
  return h(CellEmpty)
}

export function MailTail({ ctx }) {
  const { sessionId, actions, use } = ctx
  const roster = use.roster(value => value)
  const shown = use.cards(state => state[sessionId]) ?? NONE
  const held = use.heldCards(state => state[sessionId]) ?? NONE
  const bot = roster.byId?.[sessionId]
  if (!bot || currentPart(bot) !== sessionId) return null
  const drawn = entry => shown[entry.id] > 0 && !(held[heldCardKey('mail', entry.id)] > 0)
  const waiting = (roster.mailRequests?.[bot.id] ?? []).filter(entry => entry.status === 'pending' && !drawn(entry))
  if (waiting.length === 0) return null
  return waiting.map(request => h('div', { key: request.id, className: 'bt-q-inline' },
    h(MailSendCard, { sessionId, bot, request, roster, actions })))
}

export const CONNECTOR_CSS = `
.bt-connector-mark{--bt-mark-ink:var(--bt-ink)}
.bt-provider-pair{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.bt-provider-pair .bt-sel{height:36px}
.bt-connector-form .bt-set-row{padding:0}
.bt-connector-mono{display:inline-flex;width:20px;height:20px;border-radius:6px;align-items:center;justify-content:center;background:var(--bt-accent);color:var(--bt-card);font-size:12px;font-weight:600;filter:hue-rotate(calc(var(--bt-hue,0)*1deg))}
.bt-connector-name{display:inline-flex;align-items:center;gap:6px}
.bt-connector-search{display:flex;flex-direction:column;gap:8px;padding:12px}
.bt-connector-chips{display:flex;flex-wrap:wrap;gap:6px}
.bt-connector-chips .bt-secret-seg{height:26px;padding:0 10px;border:.5px solid var(--bt-line)}
.bt-connector-chips .bt-secret-seg[aria-pressed=true]{background:var(--bt-active)}
.bt-connector-ro{margin:2px -16px 0;border-top:.5px solid var(--bt-line)}
.bt-connector-ro:last-child{margin-bottom:-14px}
.bt-connector-device{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px}
.bt-connector-copied:empty{display:none}
.bt-connector-copied-text{display:inline-flex;align-items:center;gap:4px;font-size:12px;line-height:16px;color:var(--bt-ink-2);animation:bt-veil-in .2s ease-out}
.bt-connector-copied-text svg{flex:none;width:13px;height:13px;color:var(--bt-green)}
.bt-connector-code-btn{display:inline-flex;align-items:center;padding:0;border:0;border-radius:8px;background:none;color:inherit;font:inherit;cursor:pointer}
.bt-connector-code-btn:hover .bt-connector-code{background:var(--bt-active)}
.bt-connector-code-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-connector-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:15px;line-height:20px;font-weight:600;letter-spacing:.14em;padding:5px 12px;border-radius:8px;background:var(--bt-hover);box-shadow:inset 0 0 0 .5px var(--bt-line-2);color:var(--bt-ink);transition:background-color .12s ease}
.bt-cx{width:min(400px,100%)}
.bt-cx:focus-visible{outline:none}
.bt-cx-close{position:absolute;top:12px;right:12px;z-index:1}
.bt-cx-body{display:flex;flex-direction:column;align-items:center;gap:16px;padding:32px 24px 24px;min-height:0;overflow-y:auto;box-sizing:border-box}
.bt-cx-icon{--bt-mark-ink:var(--bt-ink);position:relative;flex:none;width:56px;height:56px;border-radius:16px;display:inline-flex;align-items:center;justify-content:center;background:var(--bt-card);box-shadow:inset 0 0 0 .5px var(--bt-line-2),var(--bt-card-shadow)}
.bt-cx-icon>svg,.bt-cx-icon>.bt-connector-mono{width:30px;height:30px}
.bt-cx-icon>.bt-connector-mono{border-radius:8px;font-size:16px}
.bt-cx-badge{position:absolute;right:-6px;bottom:-6px;width:22px;height:22px;border-radius:50%;corner-shape:round;display:inline-flex;align-items:center;justify-content:center;background:var(--bt-main);color:var(--bt-ink-2);box-shadow:0 0 0 .5px var(--bt-line-2)}
.bt-cx-badge svg{width:14px;height:14px}
.bt-cx-badge-done{background:var(--bt-green);color:var(--bt-main);box-shadow:0 0 0 2px var(--bt-main);animation:bt-cx-pop ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing}}
@keyframes bt-cx-pop{0%{scale:.4;opacity:0}}
.bt-cx-spin{display:inline-flex;animation:bt-mem-spin .9s linear infinite}
.bt-cx-head{display:flex;flex-direction:column;gap:4px;max-width:100%;text-align:center}
.bt-cx-head h2{margin:0;font-size:16px;line-height:22px;font-weight:600;color:var(--bt-ink)}
.bt-cx-head p,.bt-cx-hint{margin:0;font-size:13px;line-height:18px;color:var(--bt-ink-2);text-align:center;text-wrap:pretty;overflow-wrap:anywhere}
.bt-cx-error{align-self:stretch;padding:10px 12px;border-radius:10px;background:var(--bt-danger-soft);color:var(--bt-danger);font-size:12px;line-height:17px;overflow-wrap:anywhere}
.bt-cx-content{align-self:stretch;display:flex;flex-direction:column;gap:12px;min-width:0}
.bt-cx-content .bt-connector-form{padding-left:0;gap:12px;animation:none}
.bt-cx-content .bt-seg{width:100%;align-self:stretch}
.bt-cx-content .bt-x-body{height:auto;min-height:0}
.bt-cx .bt-send,.bt-cx .bt-soft{font-family:inherit}
.bt-cx-wide{width:100%;height:36px;font-size:13px;font-weight:500}
.bt-cx-go{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.bt-cx-go>button{height:36px;padding:0 8px;font-size:13px;font-weight:500}
.bt-cx-link-copied{display:inline-flex;align-items:center;gap:4px;animation:bt-veil-in .2s ease-out}
.bt-cx-link-copied svg{flex:none;width:13px;height:13px;color:var(--bt-green)}
.bt-cx-links{display:flex;flex-wrap:wrap;justify-content:center;gap:4px 8px}
.bt-cx-link{min-height:28px;padding:0 8px;border:0;border-radius:8px;background:none;color:var(--bt-ink-2);font:inherit;font-size:12px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-cx-link:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-cx-code{display:flex;flex-direction:column;align-items:center;gap:6px;padding:14px 12px 10px;border:0;border-radius:12px;background:var(--bt-hover);color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:16px;cursor:pointer;transition:background-color .12s ease}
.bt-cx-code:hover{background:var(--bt-active)}
.bt-cx-code .bt-connector-code{padding:0;background:none;box-shadow:none;font-size:22px;line-height:28px}
.bt-cx-copied{min-height:16px}
.bt-cx-paste{display:flex;align-items:center;gap:8px}
.bt-cx-paste .bt-input{flex:1;min-width:0}
@media (prefers-reduced-motion:reduce){.bt-cx-badge-done{animation:none}}
.bt-connector-bot .bt-set-copy{min-width:0}
.bt-x-form{gap:10px}
.bt-x-seg{align-self:flex-start}
.bt-x-body{display:flex;flex-direction:column;justify-content:center;gap:8px;height:108px;min-width:0}
.bt-x-field{flex:none;height:36px;align-items:center}
.bt-x-uri-row{display:flex;align-items:center;gap:8px;height:28px;min-width:0}
.bt-x-uri-label{flex:none;font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-x-uri{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;word-break:normal}
.bt-x-subrow{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:22px;min-width:0}
.bt-x-dm-toggle{display:inline-flex;align-items:center;gap:8px;min-width:0}
.bt-x-path-row{display:flex;align-items:center;gap:6px;height:36px;min-width:0}
.bt-x-path-row .bt-input{flex:1;min-width:0}
.bt-x-summary{font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-x-hint{font-size:12px;line-height:16px;color:var(--bt-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-x-links{display:inline-flex;align-items:center;gap:12px;min-width:0}
.bt-x-foot{min-height:28px}
.bt-mail-rule-wrap{position:relative;display:inline-flex;align-items:center}
.bt-mail-rule-btn{display:inline-flex;align-items:center;gap:4px;height:30px;padding:0 8px;border:0;border-radius:8px;background:none;color:var(--bt-ink-2);font:inherit;font-size:13px;font-weight:500;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-mail-rule-btn:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-mail-rule-btn:disabled{opacity:.4;cursor:default}
.bt-mail-rule-btn svg{width:13px;height:13px;color:var(--bt-ink-2)}
.bt-menu.bt-mail-rule-menu{position:absolute;left:0;bottom:calc(100% + 6px);z-index:20;min-width:190px;--bt-origin:bottom left}
.bt-menu.bt-mail-rule-menu button{justify-content:space-between;gap:12px}
.bt-mail-rule-item-text{flex:1 1 auto;min-width:0}
.bt-mail-attachments{font-size:12px;line-height:17px;color:var(--bt-ink-2);overflow-wrap:anywhere}
`
