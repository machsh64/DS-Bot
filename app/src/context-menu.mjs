// Native OS context menu for the desktop app's main window (`webContents` `context-menu`).
// Only runs when the page did not call `event.preventDefault()` on the DOM `contextmenu`
// event, so custom UI menus (sidebar Bot menu, file tree menu) remain untouched while
// selected text, inputs, links, and images get the native system menu (including
// macOS Look Up, Speech, spellcheck, Copy/Cut/Paste, link and image actions).

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const SAFE_IMAGE_URL_RE = /^(?:https?:\/\/|blob:|data:image\/)/iu

function isSafeExternalUrl(raw) {
  if (typeof raw !== 'string' || raw === '' || CONTROL_CHAR_RE.test(raw)) return false
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'mailto:') return true
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return /^https?:\/\//iu.test(raw)
    }
    return false
  } catch {
    return false
  }
}

function isSafeImageUrl(raw) {
  if (typeof raw !== 'string' || raw === '' || CONTROL_CHAR_RE.test(raw)) return false
  return SAFE_IMAGE_URL_RE.test(raw)
}

function isAlive(webContents) {
  return Boolean(webContents && !webContents.isDestroyed?.())
}

const LABELS = {
  en: {
    lookUp: text => `Look Up “${text}”`,
    addToDictionary: 'Add to Dictionary',
    openLink: 'Open Link in Browser',
    copyLink: 'Copy Link Address',
    copyImage: 'Copy Image',
    saveImage: 'Save Image As…',
    undo: 'Undo',
    redo: 'Redo',
    cut: 'Cut',
    copy: 'Copy',
    paste: 'Paste',
    pasteAndMatchStyle: 'Paste and Match Style',
    delete: 'Delete',
    selectAll: 'Select All',
    speech: 'Speech',
    startSpeaking: 'Start Speaking',
    stopSpeaking: 'Stop Speaking',
    inspect: 'Inspect Element',
  },
  zh: {
    lookUp: text => `查询“${text}”`,
    addToDictionary: '添加到词典',
    openLink: '在浏览器中打开链接',
    copyLink: '复制链接地址',
    copyImage: '复制图片',
    saveImage: '将图片存储为…',
    undo: '撤销',
    redo: '重做',
    cut: '剪切',
    copy: '复制',
    paste: '粘贴',
    pasteAndMatchStyle: '粘贴并匹配样式',
    delete: '删除',
    selectAll: '全选',
    speech: '语音',
    startSpeaking: '开始朗读',
    stopSpeaking: '停止朗读',
    inspect: '检查元素',
  },
  'zh-TW': {
    lookUp: text => `查詢「${text}」`,
    addToDictionary: '加入詞典',
    openLink: '在瀏覽器中開啟連結',
    copyLink: '複製連結位址',
    copyImage: '複製圖片',
    saveImage: '另存圖片為…',
    undo: '復原',
    redo: '重做',
    cut: '剪下',
    copy: '複製',
    paste: '貼上',
    pasteAndMatchStyle: '貼上並符合樣式',
    delete: '刪除',
    selectAll: '全選',
    speech: '語音',
    startSpeaking: '開始朗讀',
    stopSpeaking: '停止朗讀',
    inspect: '檢查元素',
  },
  ja: {
    lookUp: text => `“${text}”を調べる`,
    addToDictionary: '辞書に追加',
    openLink: 'ブラウザでリンクを開く',
    copyLink: 'リンクのアドレスをコピー',
    copyImage: '画像をコピー',
    saveImage: '名前を付けて画像を保存…',
    undo: '取り消す',
    redo: 'やり直す',
    cut: 'カット',
    copy: 'コピー',
    paste: 'ペースト',
    pasteAndMatchStyle: 'ペーストしてスタイルを合わせる',
    delete: '削除',
    selectAll: 'すべてを選択',
    speech: 'スピーチ',
    startSpeaking: '読み上げを開始',
    stopSpeaking: '読み上げを停止',
    inspect: '要素を検証',
  },
  ko: {
    lookUp: text => `“${text}” 찾아보기`,
    addToDictionary: '사전에 추가',
    openLink: '브라우저에서 링크 열기',
    copyLink: '링크 주소 복사',
    copyImage: '이미지 복사',
    saveImage: '이미지를 다른 이름으로 저장…',
    undo: '실행 취소',
    redo: '다시 실행',
    cut: '잘라내기',
    copy: '복사',
    paste: '붙여넣기',
    pasteAndMatchStyle: '붙여넣고 스타일 일치시키기',
    delete: '삭제',
    selectAll: '모두 선택',
    speech: '말하기',
    startSpeaking: '말하기 시작',
    stopSpeaking: '말하기 중단',
    inspect: '요소 검사',
  },
  es: {
    lookUp: text => `Consultar “${text}”`,
    addToDictionary: 'Añadir al diccionario',
    openLink: 'Abrir enlace en el navegador',
    copyLink: 'Copiar dirección del enlace',
    copyImage: 'Copiar imagen',
    saveImage: 'Guardar imagen como…',
    undo: 'Deshacer',
    redo: 'Rehacer',
    cut: 'Cortar',
    copy: 'Copiar',
    paste: 'Pegar',
    pasteAndMatchStyle: 'Pegar con el mismo estilo',
    delete: 'Eliminar',
    selectAll: 'Seleccionar todo',
    speech: 'Habla',
    startSpeaking: 'Iniciar locución',
    stopSpeaking: 'Detener locución',
    inspect: 'Inspeccionar elemento',
  },
  fr: {
    lookUp: text => `Rechercher « ${text} »`,
    addToDictionary: 'Ajouter au dictionnaire',
    openLink: 'Ouvrir le lien dans le navigateur',
    copyLink: 'Copier l’adresse du lien',
    copyImage: 'Copier l’image',
    saveImage: 'Enregistrer l’image sous…',
    undo: 'Annuler',
    redo: 'Rétablir',
    cut: 'Couper',
    copy: 'Copier',
    paste: 'Coller',
    pasteAndMatchStyle: 'Coller et adapter le style',
    delete: 'Supprimer',
    selectAll: 'Tout sélectionner',
    speech: 'Parole',
    startSpeaking: 'Commencer la lecture',
    stopSpeaking: 'Arrêter la lecture',
    inspect: 'Inspecter l’élément',
  },
  de: {
    lookUp: text => `„${text}“ nachschlagen`,
    addToDictionary: 'Zum Wörterbuch hinzufügen',
    openLink: 'Link im Browser öffnen',
    copyLink: 'Link-Adresse kopieren',
    copyImage: 'Bild kopieren',
    saveImage: 'Bild sichern unter…',
    undo: 'Widerrufen',
    redo: 'Wiederholen',
    cut: 'Ausschneiden',
    copy: 'Kopieren',
    paste: 'Einsetzen',
    pasteAndMatchStyle: 'Einsetzen und Stil anpassen',
    delete: 'Löschen',
    selectAll: 'Alles auswählen',
    speech: 'Sprachausgabe',
    startSpeaking: 'Sprachausgabe starten',
    stopSpeaking: 'Sprachausgabe stoppen',
    inspect: 'Element untersuchen',
  },
}

function compactLookupLabel(text) {
  const clean = String(text ?? '').replace(/\s+/gu, ' ').trim()
  if (clean.length <= 24) return clean
  return `${clean.slice(0, 23).trimEnd()}…`
}

function pushSection(out, items) {
  if (!Array.isArray(items) || items.length === 0) return
  if (out.length > 0 && out.at(-1)?.type !== 'separator') {
    out.push({ type: 'separator' })
  }
  out.push(...items)
}

/**
 * Builds an Electron `Menu.buildFromTemplate` array for a `webContents` `context-menu` event.
 */
export function buildContextMenuTemplate(params, {
  platform = process.platform,
  lang = 'en',
  isPackaged = true,
  webContents,
  clipboard,
  openExternal,
} = {}) {
  const L = LABELS[lang] ?? LABELS.en
  const isMac = platform === 'darwin'
  const editFlags = params?.editFlags ?? {}
  const selection = typeof params?.selectionText === 'string' ? params.selectionText.trim() : ''
  const isEditable = params?.isEditable === true
  const isPassword = params?.inputFieldType === 'password'
  const linkURL = isSafeExternalUrl(params?.linkURL) ? params.linkURL : ''
  const isImage = params?.mediaType === 'image' && isSafeImageUrl(params?.srcURL)
  const misspelled = isEditable && !isPassword && typeof params?.misspelledWord === 'string' && params.misspelledWord.trim() !== ''
    ? params.misspelledWord.trim()
    : ''

  const template = []

  // 1. Spelling suggestions (editable non-password fields only).
  if (misspelled) {
    const spellingItems = []
    const suggestions = Array.isArray(params?.dictionarySuggestions) ? params.dictionarySuggestions.slice(0, 5) : []
    for (const suggestion of suggestions) {
      if (typeof suggestion !== 'string' || suggestion === '') continue
      spellingItems.push({
        label: suggestion,
        click: () => { if (isAlive(webContents)) webContents.replaceMisspelling?.(suggestion) },
      })
    }
    if (typeof webContents?.session?.addWordToSpellCheckerDictionary === 'function') {
      spellingItems.push({
        label: L.addToDictionary,
        click: () => { if (isAlive(webContents)) webContents.session?.addWordToSpellCheckerDictionary?.(misspelled) },
      })
    }
    pushSection(template, spellingItems)
  }

  // 2. macOS native Look Up for selected text (skip password inputs).
  if (isMac && !isPassword && selection !== '' && typeof webContents?.showDefinitionForSelection === 'function') {
    pushSection(template, [{
      label: L.lookUp(compactLookupLabel(selection)),
      click: () => { if (isAlive(webContents)) webContents.showDefinitionForSelection?.() },
    }])
  }

  // 3. Link actions.
  if (linkURL !== '') {
    pushSection(template, [
      {
        label: L.openLink,
        click: () => { void Promise.resolve(openExternal?.(linkURL)).catch(() => {}) },
      },
      {
        label: L.copyLink,
        click: () => { clipboard?.writeText?.(linkURL) },
      },
    ])
  }

  // 4. Image actions.
  if (isImage) {
    const imgItems = []
    if (typeof webContents?.copyImageAt === 'function') {
      imgItems.push({
        label: L.copyImage,
        click: () => { if (isAlive(webContents)) webContents.copyImageAt?.(params.x, params.y) },
      })
    }
    if (typeof webContents?.downloadURL === 'function') {
      imgItems.push({
        label: L.saveImage,
        click: () => { if (isAlive(webContents)) webContents.downloadURL?.(params.srcURL) },
      })
    }
    pushSection(template, imgItems)
  }

  // 5. Standard OS text / editing roles (keep native roles; add explicit labels because Electron fills bare roles in English).
  if (isEditable) {
    pushSection(template, [
      { role: 'undo', label: L.undo, enabled: editFlags.canUndo !== false },
      { role: 'redo', label: L.redo, enabled: editFlags.canRedo !== false },
    ])
    const editGroup = [
      { role: 'cut', label: L.cut, enabled: !isPassword && editFlags.canCut !== false },
      { role: 'copy', label: L.copy, enabled: !isPassword && editFlags.canCopy !== false },
      { role: 'paste', label: L.paste, enabled: editFlags.canPaste !== false },
    ]
    if (isMac) {
      editGroup.push({ role: 'pasteAndMatchStyle', label: L.pasteAndMatchStyle, enabled: editFlags.canPaste !== false })
    }
    editGroup.push({ role: 'delete', label: L.delete, enabled: editFlags.canDelete !== false })
    pushSection(template, editGroup)
    pushSection(template, [
      { role: 'selectAll', label: L.selectAll, enabled: editFlags.canSelectAll !== false },
    ])
  } else if (selection !== '') {
    pushSection(template, [
      { role: 'copy', label: L.copy },
      { role: 'selectAll', label: L.selectAll },
    ])
  }

  // 6. macOS native Speech submenu when text is selected or editable (skip password inputs).
  if (isMac && !isPassword && (selection !== '' || isEditable)) {
    pushSection(template, [{
      label: L.speech,
      submenu: [
        { role: 'startSpeaking', label: L.startSpeaking },
        { role: 'stopSpeaking', label: L.stopSpeaking },
      ],
    }])
  }

  // 7. Unpackaged developer convenience.
  if (!isPackaged && template.length > 0 && typeof webContents?.inspectElement === 'function') {
    pushSection(template, [{
      label: L.inspect,
      click: () => { if (isAlive(webContents)) webContents.inspectElement?.(params.x, params.y) },
    }])
  }

  return template
}

/**
 * Attaches the OS-native context menu to an Electron BrowserWindow's `webContents`.
 */
export function attachContextMenu(win, {
  Menu,
  clipboard,
  openExternal,
  getLang = () => 'en',
  platform = process.platform,
  isPackaged = true,
} = {}) {
  const contents = win?.webContents
  if (!contents || typeof contents.on !== 'function' || typeof Menu?.buildFromTemplate !== 'function') return () => {}
  const handler = (_event, params) => {
    if (win.isDestroyed?.() || contents.isDestroyed?.()) return
    const template = buildContextMenuTemplate(params, {
      platform,
      lang: getLang(),
      isPackaged,
      webContents: contents,
      clipboard,
      openExternal,
    })
    if (template.length === 0) return
    const menu = Menu.buildFromTemplate(template)
    menu.popup({ window: win })
  }
  contents.on('context-menu', handler)
  return () => { contents.off?.('context-menu', handler) }
}
