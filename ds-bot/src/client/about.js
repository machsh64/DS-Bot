// Settings → About DS Bot: the version, updates for DS Bot and DSH, and the links to
// the repository. The sidebar's cloud button shows the same update state.
import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { whenText } from './feedback.js'
import { dateLocale, hostText, t } from './i18n.js'
import { ArrowUpRightIcon, StarLineIcon } from './icons.js'
import { SPRING_POP, useLinger } from './motion.js'
import { SelectMenu } from './select-menu.js'
import { Choice, StatusAlert, useStableBusyWidth } from './ui/controls.js'
import { Dialog } from './ui/dialog.js'
import { useScrollFade } from './ui/scroll-fade.js'
import { BotMark } from './mark.js'
import { MAIN_LOOK } from '../shared/characters.js'
import { showsDshRow } from './dsh-offer.js'

// The length of the mark's `done` hop (bt-done in styles.js).
const CHEER_MS = 1800

const starCount = count => new Intl.NumberFormat(dateLocale(), { notation: 'compact', maximumFractionDigits: 1 }).format(count)

function formatReleaseDate(iso) {
  if (typeof iso !== 'string' || iso.trim() === '') return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  try {
    return new Intl.DateTimeFormat(dateLocale(), { year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(ts))
  } catch {
    return iso.slice(0, 10)
  }
}

function isSafeHttpsUrl(url) {
  if (typeof url !== 'string' || url.trim() === '') return false
  try {
    return new URL(url).protocol === 'https:'
  } catch {
    return false
  }
}

function botHint(update) {
  const isRollback = update.action === 'rollback'
  const version = update.installed ?? update.targetVersion ?? update.latest
  if (update.phase === 'installing') return isRollback ? t('Rolling back DS Bot…') : t('Updating DS Bot…')
  if (update.phase === 'installed') return t('Restart DSH to start using DS Bot {version}.', { version })
  if (update.phase === 'updated') return t('DS Bot {version} is installed.', { version })
  if (update.phase === 'failed') {
    return isRollback
      ? t('The rollback did not finish: {reason}', { reason: hostText(update.error ?? '') })
      : t('The update did not finish: {reason}', { reason: hostText(update.error ?? '') })
  }
  if (update.available) return t('DS Bot {version} is available', { version: update.latest })
  if (update.source === 'app') return null
  if (update.enabled === false) return t('Update checks are off.')
  if (update.source === 'path') return t('Installed from a local folder; update it there.')
  if (!update.checkedAt) return null
  if (!update.latest && update.source !== 'registry') return t('Updates are not offered for this install.')
  const checked = t('Checked {time}', { time: whenText(update.checkedAt) })
  return `${update.latest ? t('Up to date') : t('Could not check for updates.')} · ${checked}`
}

// The DS Bot row in the desktop app shows the app's own update state, kept as ownApp on
// the update value. Anything that is not a state object (DSH Desktop, DSH Web, an
// unpackaged app) leaves the row with today's "comes with the app" text.
export function ownAppRow(ownApp) {
  if (ownApp === null || typeof ownApp !== 'object') return null
  const version = typeof ownApp.version === 'string' ? ownApp.version : ''
  const isRollback = ownApp.action === 'rollback'
  const pct = typeof ownApp.percent === 'number' && Number.isFinite(ownApp.percent) && ownApp.percent > 0
    ? Math.min(100, Math.floor(ownApp.percent))
    : 0
  switch (ownApp.phase) {
    case 'idle': return { hint: ownApp.autoUpdate === false ? t('Automatic updates are off.') : null, button: 'check' }
    case 'checking': return { hint: t('Checking for updates…'), button: null }
    case 'current': return { hint: t('Up to date'), button: 'check' }
    case 'downloading': return {
      hint: pct > 0
        ? t('Downloading {version}… {percent}%', { version, percent: pct })
        : t('Downloading {version}…', { version }),
      button: isRollback ? 'cancel-rollback' : null,
    }
    case 'downloaded': return {
      hint: isRollback || ownApp.autoInstall === false
        ? t('{version} is ready', { version })
        : t('{version} is ready; it installs when you restart', { version }),
      button: isRollback ? 'restart-rollback' : 'restart',
    }
    case 'available': return { hint: t('{version} is available', { version }), button: ownApp.canDownload === true ? 'download' : 'open' }
    case 'failed': return {
      hint: isRollback
        ? (version ? t('Could not roll back to {version}.', { version }) : t('Could not roll back.'))
        : t('Could not check for updates.'),
      button: 'check',
    }
    default: return null
  }
}

function dshHint(dsh, shown) {
  if (dsh.phase === 'installing') return t('Updating DSH…')
  if (dsh.phase === 'installed') return t('Restart DSH to start using DSH {version}.', { version: dsh.installed ?? dsh.verified })
  if (dsh.phase === 'failed') return t('The update did not finish: {reason}', { reason: hostText(dsh.error ?? '') })
  if (dsh.available === false && dsh.blockedBy) return t('Update DS Bot {version} first.', { version: dsh.blockedBy })
  if (shown) return t('DSH {version} is available', { version: dsh.verified })
  return t('Version {version}', { version: dsh.current })
}

const linkProps = href => ({ className: 'bt-soft bt-soft-sm bt-about-link', href, target: '_blank', rel: 'noopener noreferrer' })

export function VersionRollbackDialog({
  open,
  leaving = false,
  current = '',
  isDesktop = false,
  loadVersions,
  onSelectVersion,
  onClose,
}) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [supported, setSupported] = useState(true)
  const [versions, setVersions] = useState([])
  const [tab, setTab] = useState('stable')
  const [confirmItem, setConfirmItem] = useState(null)
  const [submitting, setSubmitting] = useState(false)
  const [confirmShown, confirmLeaving] = useLinger(confirmItem !== null, 160)
  const heldConfirmRef = useRef(null)
  if (confirmItem !== null) heldConfirmRef.current = confirmItem
  const activeConfirm = confirmItem ?? (confirmShown ? heldConfirmRef.current : null)
  const listRef = useRef(null)
  const reqSeqRef = useRef(0)

  const fetchList = (fresh = false) => {
    const seq = ++reqSeqRef.current
    setLoading(true)
    setError('')
    void Promise.resolve().then(() => loadVersions({ fresh })).then(
      (res) => {
        if (seq !== reqSeqRef.current) return
        const list = Array.isArray(res?.versions) ? res.versions : []
        setSupported(res?.supported !== false)
        setVersions(list)
        const hasStable = list.some(item => item.prerelease !== true)
        const hasAlpha = list.some(item => item.prerelease === true)
        if (!hasStable && hasAlpha) setTab('alpha')
        else if (hasStable) setTab('stable')
        setLoading(false)
      },
      () => {
        if (seq !== reqSeqRef.current) return
        setError(t('Could not load previous versions.'))
        setLoading(false)
      },
    )
  }

  useEffect(() => {
    if (!open) {
      setConfirmItem(null)
      setSubmitting(false)
      return
    }
    fetchList(false)
  }, [open])

  const { hasStable, hasAlpha, visible } = useMemo(() => {
    let stableCount = 0
    let alphaCount = 0
    for (const item of versions) {
      if (item.prerelease === true) alphaCount += 1
      else stableCount += 1
    }
    const list = stableCount > 0 && alphaCount > 0
      ? versions.filter(item => (tab === 'alpha' ? item.prerelease === true : item.prerelease !== true))
      : versions
    return { hasStable: stableCount > 0, hasAlpha: alphaCount > 0, visible: list }
  }, [versions, tab])

  useScrollFade(listRef, { axis: 'y', active: open && !loading && visible.length > 0, syncKey: `${tab}:${visible.length}` })

  const handlePick = (item) => {
    if (submitting || confirmItem !== null) return
    if (item.canInstall === false) {
      setSubmitting(true)
      void Promise.resolve().then(() => onSelectVersion(item)).then(
        () => {
          setSubmitting(false)
          onClose()
        },
        (failure) => {
          setSubmitting(false)
          setError(hostText(failure?.message ?? String(failure)))
        },
      )
      return
    }
    setConfirmItem(item)
  }

  const handleConfirm = () => {
    if (!confirmItem || submitting) return
    const target = confirmItem
    setSubmitting(true)
    void Promise.resolve().then(() => onSelectVersion(target)).then(
      () => {
        setSubmitting(false)
        setConfirmItem(null)
        onClose()
      },
      (failure) => {
        setSubmitting(false)
        setConfirmItem(null)
        setError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  return [
    h(Dialog, {
      key: 'picker',
      variant: 'modal',
      portal: true,
      open,
      leaving,
      title: t('Roll back version'),
      className: 'bt-rb-dialog',
      onClose: () => { if (!submitting && confirmItem === null) onClose() },
    },
    h('div', { className: 'bt-rb-bar' },
      current ? h('span', { className: 'bt-rb-current' }, t('Current: v{version}', { version: current })) : h('span', null),
      hasStable && hasAlpha
        ? h(Choice, {
            label: t('Update channel'),
            value: tab,
            options: [['stable', t('Stable')], ['alpha', t('Alpha')]],
            translate: false,
            pick: setTab,
            className: 'bt-rb-seg',
          })
        : null),
    error
      ? h('div', { className: 'bt-rb-state' },
          h(StatusAlert, { error }),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => fetchList(true) }, t('Try again')))
      : loading
        ? h('div', { className: 'bt-rb-state bt-rb-muted' }, t('Loading versions…'))
        : !supported
          ? h('div', { className: 'bt-rb-state bt-rb-muted' }, t('Version rollback is not available for this update source.'))
          : visible.length === 0
            ? h('div', { className: 'bt-rb-state bt-rb-muted' }, t('No older versions available.'))
            : h('div', { ref: listRef, className: 'bt-rb-list' },
                visible.map((item) => {
                  const dateText = formatReleaseDate(item.publishedAt)
                  const safePage = isSafeHttpsUrl(item.page) ? item.page : null
                  return h('div', { key: item.version, className: 'bt-rb-row' },
                    h('div', { className: 'bt-rb-info' },
                      h('div', { className: 'bt-rb-top' },
                        h('span', { className: 'bt-rb-ver' }, `v${item.version}`),
                        item.prerelease ? h('span', { className: 'bt-rb-tag' }, t('Alpha')) : null,
                        dateText ? h('span', { className: 'bt-rb-date' }, dateText) : null),
                      item.summary ? h('div', { className: 'bt-rb-summary' }, item.summary) : null),
                    h('div', { className: 'bt-rb-actions' },
                      safePage
                        ? h('a', {
                            className: 'bt-icon-btn bt-rb-notes',
                            href: safePage,
                            target: '_blank',
                            rel: 'noopener noreferrer',
                            'aria-label': t('Open release notes for v{version}', { version: item.version }),
                            title: t('Open release notes for v{version}', { version: item.version }),
                          }, h(ArrowUpRightIcon))
                        : null,
                      h('button', {
                        type: 'button',
                        className: 'bt-soft bt-soft-sm',
                        disabled: submitting,
                        onClick: () => handlePick(item),
                      }, item.canInstall === false ? t('Download') : t('Roll back'))))
                }))),
    confirmShown && activeConfirm
      ? h(Dialog, {
          key: 'confirm',
          variant: 'confirm',
          portal: true,
          open: confirmItem !== null,
          leaving: confirmLeaving,
          title: t('Roll back to v{version}?', { version: activeConfirm.version }),
          onClose: () => { if (!submitting) setConfirmItem(null) },
          footer: [
            h('button', {
              key: 'cancel',
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              disabled: submitting || confirmItem === null,
              onClick: () => setConfirmItem(null),
            }, t('Cancel')),
            h('button', {
              key: 'go',
              type: 'button',
              className: 'bt-fb-primary',
              disabled: submitting || confirmItem === null,
              'aria-busy': submitting || undefined,
              onClick: handleConfirm,
            }, t('Roll back')),
          ],
        },
        h('p', { className: 'bt-rb-confirm-body' },
          isDesktop
            ? t('DS Bot will download v{version} and turn off automatic updates so it won’t update back.', { version: activeConfirm.version })
            : t('DS Bot will install v{version}. Restart DSH after it finishes to switch.', { version: activeConfirm.version })))
      : null,
  ]
}

export function AboutPage({ useUpdate, roster = null, actions, run, Section, Row, Switch = null, onStartTour = null, inlineFeedback = false }) {
  const update = useUpdate(value => value) ?? {}
  const [checking, setChecking] = useState(false)
  const [installingOwn, setInstallingOwn] = useState(false)
  const [stars, setStars] = useState(null)
  const [rollbackOpen, setRollbackOpen] = useState(false)
  const [rollbackShown, rollbackLeaving] = useLinger(rollbackOpen, 160)
  useEffect(() => {
    if (update.ownApp?.phase !== 'downloaded') setInstallingOwn(false)
  }, [update.ownApp?.phase])
  useEffect(() => {
    let live = true
    actions.repoStars().then((count) => { if (live && Number.isInteger(count)) setStars(count) }, () => {})
    return () => { live = false }
  }, [])
  // The whale hops when the page opens, after a check, and when an update is in.
  const [cheer, setCheer] = useState(true)
  useEffect(() => {
    if (!cheer) return undefined
    const timer = setTimeout(() => setCheer(false), CHEER_MS)
    return () => clearTimeout(timer)
  }, [cheer])
  const check = () => {
    setChecking(true)
    void run(actions.checkUpdate()).then((done) => { setChecking(false); if (done) setCheer(true) })
  }
  const phase = update.phase ?? 'idle'
  const dsh = update.dsh
  const dshPhase = dsh?.phase ?? 'idle'
  const botBusy = checking || phase === 'installing'
  const botBtnStable = useStableBusyWidth(botBusy)
  const dshBtnStable = useStableBusyWidth(dshPhase === 'installing')
  useEffect(() => { if (phase === 'installed' || phase === 'updated' || dshPhase === 'installed') setCheer(true) }, [phase, dshPhase])
  const markState = checking ? 'searching' : phase === 'installing' || dshPhase === 'installing' ? 'working' : cheer ? 'done' : 'idle'
  // Same rule as the sidebar card.
  const dshNew = showsDshRow(dsh, update.app)
  const dshShown = dshNew && dsh.available
  const installOwn = () => {
    if (installingOwn) return
    setInstallingOwn(true)
    let started = false
    let pending
    try {
      pending = actions.installOwnApp()
    } catch (error) {
      pending = Promise.reject(error)
    }
    void run(Promise.resolve(pending).then((ok) => {
      started = ok !== false
      return ok
    })).then((done) => {
      if (!done || !started) setInstallingOwn(false)
    })
  }
  const ownRow = update.source === 'app' ? ownAppRow(update.ownApp) : null
  const ownControl = ownRow?.button === 'restart'
    ? h('button', { type: 'button', className: 'bt-fb-primary', disabled: installingOwn, 'aria-busy': installingOwn || undefined, onClick: installOwn }, t('Restart to update'))
    : ownRow?.button === 'restart-rollback'
      ? [
          typeof actions.cancelOwnAppRollback === 'function'
            ? h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', disabled: installingOwn, onClick: () => run(actions.cancelOwnAppRollback()) }, t('Cancel'))
            : null,
          h('button', { key: 'restart', type: 'button', className: 'bt-fb-primary', disabled: installingOwn, 'aria-busy': installingOwn || undefined, onClick: installOwn }, t('Restart to roll back')),
        ]
      : ownRow?.button === 'cancel-rollback'
        ? (typeof actions.cancelOwnAppRollback === 'function'
            ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => run(actions.cancelOwnAppRollback()) }, t('Cancel'))
            : null)
        : ownRow?.button === 'check'
          ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => run(actions.checkOwnApp()) }, t('Check for updates'))
          : ownRow?.button === 'download'
            ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => run(actions.downloadOwnApp()) }, t('Download'))
            : ownRow?.button === 'open'
              ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => run(actions.openOwnApp()) }, t('Download'))
              : null
  const isPluginRollback = phase !== 'idle' && update.action === 'rollback'
  const canRetryPluginRollback = isPluginRollback
    && phase === 'failed'
    && typeof update.targetVersion === 'string'
    && update.targetVersion !== ''
    && typeof actions.rollbackUpdate === 'function'
  const botControl = ownRow !== null ? ownControl
    : phase === 'installed' || phase === 'updated' || update.source === 'app' ? null
    : canRetryPluginRollback
      ? [
          h('button', {
            key: 'retry-rollback',
            ref: update.available ? undefined : botBtnStable.ref,
            type: 'button',
            className: update.available ? 'bt-soft bt-soft-sm' : 'bt-fb-primary',
            style: update.available ? undefined : botBtnStable.style,
            onClick: () => { if (!update.available) botBtnStable.capture(); void run(actions.rollbackUpdate(update.targetVersion)) },
          }, t('Try again')),
          update.available
            ? h('button', {
                key: 'forward-update',
                ref: botBtnStable.ref,
                type: 'button',
                className: 'bt-fb-primary',
                style: botBtnStable.style,
                onClick: () => { botBtnStable.capture(); void run(actions.installUpdate()) },
              }, t('Update'))
            : null,
        ]
    : isPluginRollback && phase === 'failed'
      ? (update.available
          ? h('button', { ref: botBtnStable.ref, type: 'button', className: 'bt-fb-primary', style: botBtnStable.style, onClick: () => { botBtnStable.capture(); void run(actions.installUpdate()) } }, t('Update'))
          : h('button', { ref: botBtnStable.ref, type: 'button', className: 'bt-soft bt-soft-sm', style: botBtnStable.style, disabled: checking || update.enabled === false, 'aria-busy': checking || undefined, onClick: () => { botBtnStable.capture(); check() } }, checking ? t('Checking…') : t('Check for updates')))
    : update.available || phase === 'installing'
      ? h('button', { ref: botBtnStable.ref, type: 'button', className: 'bt-fb-primary', style: botBtnStable.style, disabled: phase === 'installing', 'aria-busy': phase === 'installing' || undefined, onClick: () => { botBtnStable.capture(); void run(actions.installUpdate()) } },
          phase === 'installing' ? (isPluginRollback ? t('Rolling back…') : t('Updating…')) : phase === 'failed' ? t('Try again') : t('Update'))
      : h('button', { ref: botBtnStable.ref, type: 'button', className: 'bt-soft bt-soft-sm', style: botBtnStable.style, disabled: checking || update.enabled === false, 'aria-busy': checking || undefined, onClick: () => { botBtnStable.capture(); check() } }, checking ? t('Checking…') : t('Check for updates'))
  const canRollbackDesktop = ownRow !== null
    && update.ownAppCanRollback !== false
    && update.ownApp?.canRollback !== false
    && typeof actions.listOwnAppVersions === 'function'
    && typeof actions.rollbackOwnApp === 'function'
  const canRollbackPlugin = ownRow === null
    && update.rollbackSupported !== false
    && (update.source === 'registry' || update.source === 'git')
    && typeof actions.listUpdateVersions === 'function'
    && typeof actions.rollbackUpdate === 'function'
  const showRollbackRow = canRollbackDesktop || canRollbackPlugin
  const rollbackBusy = ownRow !== null
    ? (update.ownApp?.phase === 'downloading' || update.ownApp?.phase === 'checking' || installingOwn)
    : (phase === 'installing' || checking)
  const dshControl = !dshNew || dshPhase === 'installed' ? null
    : dsh.kind === 'app'
      ? dsh.available ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => run(actions.openAppUpdates(dsh.verified)) }, t('Open updates')) : null
      : dsh.available || dshPhase !== 'idle'
        ? h('button', { ref: dshBtnStable.ref, type: 'button', className: 'bt-fb-primary', style: dshBtnStable.style, disabled: dshPhase === 'installing', 'aria-busy': dshPhase === 'installing' || undefined, onClick: () => { dshBtnStable.capture(); void run(actions.installDshUpdate()) } },
            dshPhase === 'installing' ? t('Updating…') : dshPhase === 'failed' ? t('Try again') : t('Update'))
        : null
  const repo = update.repoUrl
  const anState = roster?.announcements ?? null
  const anDisabledByEnv = typeof anState?.disabledByEnv === 'string' && anState.disabledByEnv !== '' ? anState.disabledByEnv : null
  const anEnabled = anDisabledByEnv === null && anState?.enabled !== false
  const anPendingCount = Array.isArray(anState?.pending) ? anState.pending.length : 0
  const showNoticesToggle = anState !== null && Switch && typeof actions.setAnnouncementsEnabled === 'function'
  const showAnnouncementsRow = anState !== null && typeof actions.openAnnouncements === 'function'
  const hasBotRow = Boolean((ownRow?.hint ?? botHint(update)) || botControl || (update.available && update.notesUrl))
  return [
    h('div', { key: 'hero', className: 'bt-about-hero' },
      h('span', { className: 'bt-about-mark bt-pet-zone' }, h(BotMark, { look: MAIN_LOOK, bot: { id: 'about' }, size: 52, state: markState, live: true, gaze: true, pokeable: true })),
      h('div', { className: 'bt-about-copy' },
        h('span', { className: 'bt-about-name' }, 'DS Bot'),
        update.current ? h('span', { className: 'bt-about-version' }, t('Version {version}', { version: update.current })) : null),
      repo ? h('a', {
        className: 'bt-star', href: repo, target: '_blank', rel: 'noopener noreferrer', title: t('Star DS Bot on GitHub'),
        'aria-label': stars === null ? t('Star DS Bot on GitHub') : `${t('Star DS Bot on GitHub')} · ${t('{count} stars', { count: stars })}`,
      },
      h('span', { className: 'bt-star-main' }, h('span', { className: 'bt-star-icon' }, h(StarLineIcon)), 'Star'),
      stars === null ? null : h('span', { className: 'bt-star-count' }, starCount(stars))) : null),
    h(Section, { key: 'about' },
      hasBotRow
        ? h(Row, { label: 'DS Bot', hint: ownRow?.hint ?? botHint(update), settingId: 'about-updates' }, botControl, update.available && update.notesUrl ? h('a', linkProps(update.notesUrl), t("What's new")) : null)
        : null,
      ownRow !== null && Switch && typeof update.ownApp?.autoUpdate === 'boolean'
        ? h(Row, { label: t('Automatic updates'), settingId: 'auto-update' },
            h(Switch, { label: t('Automatic updates'), on: update.ownApp.autoUpdate, disabled: installingOwn, onChange: on => run(actions.setOwnAppAutoUpdate(on)) }))
        : null,
      ownRow !== null && typeof update.ownApp?.channel === 'string' && typeof actions.setOwnAppUpdateChannel === 'function'
        ? h(Row, { label: t('Update channel'), settingId: 'update-channel' },
            h(SelectMenu, {
              'aria-label': t('Update channel'),
              disabled: installingOwn,
              value: update.ownApp.channel === 'alpha' ? 'alpha' : 'stable',
              options: [
                { value: 'stable', label: t('Stable') },
                { value: 'alpha', label: t('Alpha') },
              ],
              onChange: next => {
                const currentChannel = update.ownApp.channel === 'alpha' ? 'alpha' : 'stable'
                if (next && next !== currentChannel) void run(actions.setOwnAppUpdateChannel(next))
              },
            }))
        : null,
      showRollbackRow
        ? h(Row, { label: t('Roll back version'), settingId: 'version-rollback' },
            h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              disabled: rollbackBusy,
              onClick: () => setRollbackOpen(true),
            }, t('Choose…')))
        : null,
      // At rest the version is a value at the row's end, like any other row's control. The row
      // stands for "Updates" where DS Bot has none of its own.
      dsh?.current
        ? dshControl === null && dshPhase === 'idle' && !dshNew && !(dsh.available === false && dsh.blockedBy)
          ? h(Row, { label: 'DeepSeek Harness', settingId: hasBotRow ? null : 'about-updates' }, h('span', { className: 'bt-set-value' }, dsh.current))
          : h(Row, { label: 'DeepSeek Harness', hint: dshHint(dsh, dshShown), settingId: hasBotRow ? null : 'about-updates' }, dshControl)
        : null,
      showNoticesToggle
        ? h(Row, {
            label: t('Official notices'),
            settingId: 'official-notices',
            hint: anDisabledByEnv ? t('Turned off by {env}.', { env: anDisabledByEnv }) : null,
          }, h(Switch, {
            label: t('Official notices'),
            on: anEnabled,
            disabled: Boolean(anDisabledByEnv) || Boolean(roster?.readOnly),
            onChange: next => run(actions.setAnnouncementsEnabled(next)),
          }))
        : null,
      onStartTour ? h(Row, { label: t('Settings guide'), settingId: 'settings-guide' }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onStartTour }, t('Start'))) : null,
      repo ? h(Row, { label: t('Source code') }, h('a', linkProps(repo), t('Open'))) : null,
      typeof actions.openReleaseNotes === 'function'
        ? h(Row, { label: t('Release notes'), settingId: 'release-notes' }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openReleaseNotes({ current: update.current ?? null, notesUrl: update.notesUrl ?? null }) }, t('Open')))
        : update.notesUrl ? h(Row, { label: t('Release notes'), settingId: 'release-notes' }, h('a', linkProps(update.notesUrl), t('Open'))) : null,
      showAnnouncementsRow
        ? h(Row, { label: t('Announcements'), settingId: 'announcements' },
            h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              onClick: () => actions.openAnnouncements(),
            }, anPendingCount > 0 ? `${t('Open')} (${anPendingCount})` : t('Open')))
        : null,
      inlineFeedback ? null : h(Row, { label: t('Report a problem') }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSettings('feedback') }, t('Open')))),
    showRollbackRow && rollbackShown
      ? h(VersionRollbackDialog, {
          key: 'rollback-dialog',
          open: rollbackOpen,
          leaving: rollbackLeaving,
          current: update.current ?? '',
          isDesktop: canRollbackDesktop,
          loadVersions: opts => (canRollbackDesktop ? actions.listOwnAppVersions(opts) : actions.listUpdateVersions(opts)),
          onSelectVersion: item => (canRollbackDesktop ? actions.rollbackOwnApp(item.version) : actions.rollbackUpdate(item.version)),
          onClose: () => setRollbackOpen(false),
        })
      : null,
  ]
}

export const ABOUT_CSS = `
.bt-about-hero{display:flex;align-items:center;gap:14px;padding:16px;border:.5px solid var(--bt-glass-rim);border-radius:12px;background:var(--bt-card);box-shadow:var(--bt-card-shadow)}
.bt-about-mark{flex:none;display:inline-flex;position:relative}
.bt-about-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.bt-about-name{font-size:16px;line-height:22px;font-weight:600}
.bt-about-version{font-size:12px;line-height:16px;color:var(--bt-ink-2);font-variant-numeric:tabular-nums}
.bt-star{flex:none;display:inline-flex;align-items:stretch;height:30px;border-radius:999px;border:1px solid var(--bt-line-2,var(--bt-line));overflow:hidden;color:var(--bt-ink);text-decoration:none;font-size:12px;line-height:28px;transition:transform .12s ease,border-color .15s ease}
.bt-star:hover{border-color:color-mix(in srgb,var(--bt-star) 55%,var(--bt-line))}
.bt-star:active{transform:scale(.96)}
.bt-star-main{display:inline-flex;align-items:center;gap:6px;padding:0 12px 0 10px;background:var(--bt-hover);font-weight:500}
.bt-star-icon{display:inline-flex;color:var(--bt-ink-2);transition:color .15s ease}
.bt-star-icon path{transition:fill .15s ease}
.bt-star:hover .bt-star-icon{color:var(--bt-star);animation:bt-star-pop ${SPRING_POP.duration}ms ${SPRING_POP.easing}}
.bt-star:hover .bt-star-icon path{fill:currentColor}
.bt-star-count{display:inline-flex;align-items:center;padding:0 11px;border-left:1px solid var(--bt-line-2,var(--bt-line));color:var(--bt-ink-2);font-variant-numeric:tabular-nums;animation:bt-star-count-in ${SPRING_POP.duration}ms ${SPRING_POP.easing},bt-veil-in .2s ease-out}
@keyframes bt-star-pop{from{scale:.6;rotate:-30deg}}
@keyframes bt-star-count-in{from{translate:-6px 0}}
.bt-about-link{text-decoration:none}
.bt-fb-primary:disabled{opacity:.6;cursor:default;filter:none}
.bt-rb-dialog{width:min(460px,100%)}
.bt-rb-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:4px 16px 12px;border-bottom:1px solid var(--bt-line)}
.bt-rb-current{font-size:12px;line-height:16px;color:var(--bt-ink-2);font-variant-numeric:tabular-nums}
.bt-rb-seg{flex:none}
.bt-rb-list{max-height:360px;overflow-y:auto;padding:4px 8px 12px}
.bt-rb-list[data-fade=top]{-webkit-mask-image:linear-gradient(to bottom,transparent,#000 18px);mask-image:linear-gradient(to bottom,transparent,#000 18px)}
.bt-rb-list[data-fade=bottom]{-webkit-mask-image:linear-gradient(to top,transparent,#000 18px);mask-image:linear-gradient(to top,transparent,#000 18px)}
.bt-rb-list[data-fade=both]{-webkit-mask-image:linear-gradient(to bottom,transparent,#000 18px,#000 calc(100% - 18px),transparent);mask-image:linear-gradient(to bottom,transparent,#000 18px,#000 calc(100% - 18px),transparent)}
.bt-rb-row{display:flex;align-items:center;gap:12px;min-height:48px;padding:10px 8px;border-radius:8px;transition:background-color .12s ease}
.bt-rb-row+.bt-rb-row{border-top:1px solid var(--bt-line);border-top-left-radius:0;border-top-right-radius:0}
.bt-rb-row:hover{background:var(--bt-hover)}
.bt-rb-info{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.bt-rb-top{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.bt-rb-ver{font-size:14px;line-height:20px;font-weight:600;color:var(--bt-ink);font-variant-numeric:tabular-nums}
.bt-rb-tag{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:999px;background:var(--bt-hover);border:1px solid var(--bt-line);font-size:11px;line-height:16px;font-weight:500;color:var(--bt-ink-2)}
.bt-rb-date{font-size:12px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
.bt-rb-summary{font-size:12px;line-height:16px;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-rb-actions{flex:none;display:flex;align-items:center;gap:6px}
.bt-rb-notes{text-decoration:none}
.bt-rb-notes svg{width:14px;height:14px}
.bt-rb-state{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;min-height:140px;padding:20px 16px;text-align:center}
.bt-rb-muted{font-size:13px;line-height:18px;color:var(--bt-ink-2)}
.bt-rb-confirm-body{margin:12px 16px 4px;font-size:13px;line-height:20px;color:var(--bt-ink-2)}
@media (prefers-reduced-motion:reduce){.bt-star:hover .bt-star-icon,.bt-star-count{animation:none}}
`
