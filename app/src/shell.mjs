// The window and the tray share one life: closing the window hides it, the tray is the way
// back to it, and explicit Quit (from the tray, or macOS's application menu / ⌘Q) ends the app.
// The app itself decides when a close really ends it: an update, a data move, a failed start
// and the end of the operating system's session all close the window for good.
import { BackgroundNotice } from './background-notice.mjs'
import { createTray } from './tray.mjs'

export const SHELL_TEXT = {
  en: {
    tooltip: 'DS Bot',
    recentBots: 'Recent Bots',
    working: 'Working',
    waiting: 'Waiting for you',
    unread: 'Unread activity',
    open: 'Open DS Bot',
    reloadTeam: 'Reload team view',
    settings: 'Settings…',
    quit: 'Quit DS Bot',
    notice: 'DS Bot keeps running in the system tray. Its Bots go on working while the window is closed.',
    noticeConfirm: 'OK',
    fallback: 'The system tray is not available, so DS Bot cannot stay in the background. Do you want to end it?',
    cancel: 'Cancel',
    stopAll: 'Stop all',
    menuClose: 'Close',
    menuReload: 'Reload',
  },
  zh: {
    tooltip: 'DS Bot',
    recentBots: '最近的 Bot',
    working: '进行中',
    waiting: '等你处理',
    unread: '有未读',
    open: '打开 DS Bot',
    reloadTeam: '重新载入团队界面',
    settings: '设置…',
    quit: '退出 DS Bot',
    notice: 'DS Bot 会留在系统托盘里继续运行，关掉窗口时 Bot 们照常工作。',
    noticeConfirm: '好',
    fallback: '系统托盘不可用，DS Bot 不能留在后台。要结束它吗？',
    cancel: '取消',
    stopAll: '全部停止',
    menuClose: '关闭',
    menuReload: '重新加载',
  },
  'zh-TW': {
    tooltip: 'DS Bot',
    recentBots: '最近的 Bot',
    working: '進行中',
    waiting: '等你處理',
    unread: '有未讀',
    open: '打開 DS Bot',
    reloadTeam: '重新載入團隊介面',
    settings: '設定…',
    quit: '結束 DS Bot',
    notice: 'DS Bot 會留在系統匣裡繼續運行，關掉視窗時 Bot 們照常工作。',
    noticeConfirm: '好',
    fallback: '系統匣不可用，DS Bot 不能留在背景。要結束它嗎？',
    cancel: '取消',
    stopAll: '全部停止',
    menuClose: '關閉',
    menuReload: '重新載入',
  },
  ja: {
    tooltip: 'DS Bot',
    recentBots: '最近の Bot',
    working: '作業中',
    waiting: '確認待ち',
    unread: '未読あり',
    open: 'DS Bot を開く',
    reloadTeam: 'チーム画面を再読み込み',
    settings: '設定…',
    quit: 'DS Bot を終了',
    notice: 'DS Bot はシステムトレイで動作し続けます。ウィンドウを閉じても Bot は作業を続けます。',
    noticeConfirm: 'OK',
    fallback: 'システムトレイが利用できないため、DS Bot をバックグラウンドに残せません。終了しますか？',
    cancel: 'キャンセル',
    stopAll: 'すべて停止',
    menuClose: '閉じる',
    menuReload: '再読み込み',
  },
  ko: {
    tooltip: 'DS Bot',
    recentBots: '최근 Bot',
    working: '작업 중',
    waiting: '확인 대기',
    unread: '읽지 않은 활동',
    open: 'DS Bot 열기',
    reloadTeam: '팀 화면 다시 불러오기',
    settings: '설정…',
    quit: 'DS Bot 종료',
    notice: 'DS Bot은 시스템 트레이에서 계속 실행됩니다. 창을 닫아도 Bot은 계속 작업합니다.',
    noticeConfirm: '확인',
    fallback: '시스템 트레이를 사용할 수 없어 DS Bot을 백그라운드에 유지할 수 없습니다. 종료할까요?',
    cancel: '취소',
    stopAll: '모두 중지',
    menuClose: '닫기',
    menuReload: '새로 고침',
  },
  es: {
    tooltip: 'DS Bot',
    recentBots: 'Bots recientes',
    working: 'En curso',
    waiting: 'Esperándote',
    unread: 'Actividad sin leer',
    open: 'Abrir DS Bot',
    reloadTeam: 'Recargar la vista del equipo',
    settings: 'Ajustes…',
    quit: 'Salir de DS Bot',
    notice: 'DS Bot sigue ejecutándose en la bandeja del sistema. Sus Bots continúan trabajando mientras la ventana está cerrada.',
    noticeConfirm: 'Aceptar',
    fallback: 'La bandeja del sistema no está disponible, por lo que DS Bot no puede permanecer en segundo plano. ¿Quieres cerrarlo?',
    cancel: 'Cancelar',
    stopAll: 'Detener todo',
    menuClose: 'Cerrar',
    menuReload: 'Recargar',
  },
  fr: {
    tooltip: 'DS Bot',
    recentBots: 'Bots récents',
    working: 'En cours',
    waiting: 'En attente',
    unread: 'Activité non lue',
    open: 'Ouvrir DS Bot',
    reloadTeam: 'Recharger la vue d’équipe',
    settings: 'Réglages…',
    quit: 'Quitter DS Bot',
    notice: 'DS Bot continue de fonctionner dans la barre d’état système. Ses Bots continuent de travailler lorsque la fenêtre est fermée.',
    noticeConfirm: 'OK',
    fallback: 'La barre d’état système n’est pas disponible, DS Bot ne peut donc pas rester en arrière-plan. Voulez-vous l’arrêter ?',
    cancel: 'Annuler',
    stopAll: 'Tout arrêter',
    menuClose: 'Fermer',
    menuReload: 'Recharger',
  },
  de: {
    tooltip: 'DS Bot',
    recentBots: 'Letzte Bots',
    working: 'Arbeitet',
    waiting: 'Wartet auf dich',
    unread: 'Ungelesene Aktivität',
    open: 'DS Bot öffnen',
    reloadTeam: 'Teamansicht neu laden',
    settings: 'Einstellungen…',
    quit: 'DS Bot beenden',
    notice: 'DS Bot läuft im Systembereich weiter. Seine Bots arbeiten weiter, während das Fenster geschlossen ist.',
    noticeConfirm: 'OK',
    fallback: 'Der Systembereich ist nicht verfügbar, daher kann DS Bot nicht im Hintergrund bleiben. Möchtest du es beenden?',
    cancel: 'Abbrechen',
    stopAll: 'Alle stoppen',
    menuClose: 'Schließen',
    menuReload: 'Neu laden',
  },
}

/**
 * The window and the tray of the desktop app.
 *
 * @param {{
 *   electron: { app: any, Menu: any, Tray: any, powerMonitor: any },
 *   platform: string,
 *   messages: () => { tooltip: string, open: string, reloadTeam?: string, quit: string, notice: string, noticeConfirm: string, fallback: string, cancel: string },
 *   trayImage: () => any,
 *   window: () => any,
 *   build: () => any,
 *   reveal: (window: any) => void,
 *   quit: () => void,
 *   busy: () => boolean,
 *   ready: () => boolean,
 *   notice: { marker: () => string, show: (options: object) => Promise<{ response: number }>, focus?: () => void },
 *   fallback?: { show: (options: object) => Promise<{ response: number }> },
 *   log?: Pick<Console, 'warn'>,
 * }} options the pieces of the app the shell drives
 */
export function createShell(options) {
  const { electron, platform, log = console } = options
  const { app, powerMonitor } = electron
  // The tray is kept here, so that it stays alive as long as the app runs.
  let tray
  let notice
  // The app is on its way out: the window may close for good.
  let quitting = false
  // A quit was asked for; the app may still refuse it (a first-run dialog, a copy).
  let quitAsked = false
  let sessionEnding = false
  // The windows the shell has hidden: they do not show themselves again.
  const hidden = new WeakSet()
  // The hides that wait for a fullscreen window to leave fullscreen.
  const pending = new WeakMap()

  const text = () => options.messages()
  const current = () => options.window()

  const hide = (target = current()) => {
    if (quitting || sessionEnding || target === undefined || target.isDestroyed()) return
    hidden.add(target)
    if (platform === 'darwin' && target.isFullScreen()) {
      // A fullscreen window leaves an empty black space behind when it is hidden.
      const onLeave = () => {
        pending.delete(target)
        if (quitting || sessionEnding || target.isDestroyed()) return
        // The window was opened again while it was leaving fullscreen: it stays.
        if (!hidden.has(target)) return
        target.hide()
      }
      pending.set(target, onLeave)
      target.once('leave-full-screen', onLeave)
      target.setFullScreen(false)
      return
    }
    target.hide()
  }

  /** The window is there: show it. It is gone: build one that talks to the running Host. */
  const open = () => {
    if (quitting) return
    const target = current()
    if (target !== undefined && !target.isDestroyed()) {
      if (target.isMinimized()) target.restore()
      // A hide that waits for the fullscreen to end is called off: the window stays.
      const waiting = pending.get(target)
      if (waiting !== undefined) {
        pending.delete(target)
        target.removeListener?.('leave-full-screen', waiting)
      }
      hidden.delete(target)
      options.reveal(target)
      return
    }
    // There is no window yet, and the app is still starting: nothing to show.
    if (!options.ready()) return
    const built = options.build()
    if (built !== undefined && !built.isDestroyed()) {
      hidden.delete(built)
      options.reveal(built)
    }
  }

  /**
   * Explicit quit from the tray. The app may still refuse it (a first-run dialog is open, a copy
   * is under way); then it says so with {@link cancelQuit}.
   */
  const quit = () => {
    if (quitAsked) return
    quitAsked = true
    options.quit()
  }

  /** The app is on its way out; the window may close for good. */
  function beginQuit() { quitting = true; quitAsked = true }

  /** The app refused the quit: it goes on, and the tray works again. */
  function cancelQuit() { quitting = false; quitAsked = false }

  const buildTray = () => {
    try {
      const image = options.trayImage()
      tray = createTray({
        Tray: electron.Tray, Menu: electron.Menu, platform, osRelease: options.osRelease,
        image, tooltip: text().tooltip,
        open: { label: text().open, run: () => { open() } },
        reload: typeof options.reloadTeamView === 'function'
          ? { label: text().reloadTeam ?? 'Reload team view', run: () => { open(); options.reloadTeamView() } }
          : undefined,
        settings: typeof options.openSettings === 'function'
          ? {
              label: text().settings ?? 'Settings…',
              accelerator: options.settingsAccelerator,
              run: () => { open(); options.openSettings() },
            }
          : undefined,
        quit: { label: text().quit, run: () => { quit() } },
        computer: { onAction: (kind, botId) => { options.computer?.(kind, botId) }, stopAll: () => text().stopAll },
        bots: typeof options.openSession === 'function'
          ? {
              header: () => text().recentBots ?? 'Recent Bots',
              statusLabel: state => text()[state] ?? '',
              onOpen: (id) => { open(); options.openSession(id) },
              createIcon: options.createIcon,
            }
          : undefined,
        log,
      })
    } catch (error) {
      // Without a tray the window stays where the user can reach it; the app never vanishes.
      tray = undefined
      log.warn(`DS Bot: the system tray is not available: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Without a tray there is no Quit of its own: the close asks whether the app should end.
   * @param {any} target the window that stays reachable
   */
  const askFallback = async (target) => {
    const t = text()
    try {
      const { response } = await options.fallback.show({
        type: 'question', title: 'DS Bot', message: t.fallback,
        buttons: [t.quit, t.cancel], defaultId: 1, cancelId: 1, noLink: true,
      })
      if (response === 0) { quit(); return }
    } catch (error) {
      log.warn(`DS Bot: the fallback quit could not be asked: ${error instanceof Error ? error.message : String(error)}`)
    }
    // The window stays in the task bar, where the user can reach it.
    target.minimize()
  }

  /**
   * The window's close: it hides, unless the app is really leaving.
   * @param {{ preventDefault: () => void }} event the window's close event
   */
  const close = (event) => {
    if (quitting || sessionEnding) return
    event.preventDefault()
    const target = current()
    if (target === undefined) return
    // An import or a data move is under way: the close cancels it, as it did before.
    if (options.busy()) { quit(); return }
    // Without a tray there is no way back to a hidden window, and no Quit of its own: the
    // close asks whether the app should end.
    if (tray === undefined) { void askFallback(target); return }
    if (notice === undefined) { hide(target); return }
    notice.close(() => { hide(target) })
  }

  /** The window's own listeners. */
  const watch = (target) => {
    target.on('close', (event) => { close(event) })
    if (platform === 'win32') {
      // The session ends for good: the window may close.
      target.on('session-end', () => { sessionEnding = true })
    } else {
      // A shutdown that another application called off leaves the app running; the next focus
      // or show of the window says that the session goes on.
      target.on('focus', () => { sessionEnding = false })
      target.on('show', () => { sessionEnding = false })
    }
  }

  const install = () => {
    // The app stays in the tray: a closed window is not a closed app.
    app.on('window-all-closed', () => {})
    // macOS: the Dock icon opens the window again.
    app.on('activate', () => { sessionEnding = false; open() })
    if (platform !== 'win32') {
      // macOS and Linux: the power-off notification comes before the terminate request, and
      // another application can still call the shutdown off.
      powerMonitor.on('shutdown', () => { sessionEnding = true })
    }
    notice = new BackgroundNotice({
      marker: options.notice.marker(), show: options.notice.show, focus: options.notice.focus, message: text().notice, confirm: text().noticeConfirm, log,
    })
    buildTray()
  }

  const dispose = () => {
    notice?.dispose()
    notice = undefined
    tray?.dispose()
    tray = undefined
  }

  return {
    install,
    watch,
    close,
    open,
    quit,
    beginQuit,
    cancelQuit,
    dispose,
    /** The same computer-use entries the floating indicator carries. */
    setComputer: entries => { tray?.setComputer(entries) },
    /** Recent/active Bots and localized labels for the tray menu. */
    setBots: payload => { tray?.setBots(payload) },
    /** Unread/waiting count reflected beside the macOS tray icon. */
    setBadge: count => { tray?.setBadge(count) },
    hasTray: () => tray !== undefined,
    isQuitting: () => quitting,
    isHidden: (target) => hidden.has(target),
    isSessionEnding: () => sessionEnding,
  }
}
