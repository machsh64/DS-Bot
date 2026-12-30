// Collects lightweight structured workspace context for Live voice turns
// (currently open preview file, active browser page, or highlighted text).
// Never captures screens or reads files silently; only summarizes state already
// visible in the user's open right panel / selection.
const MAX_SELECTION = 400
const MAX_TITLE = 120
const MAX_URL = 240

const HARD_BLOCKED_SELECTION_SELECTOR = [
  '[hidden]',
  '[inert]',
  '[data-leaving]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[aria-modal="true"]',
  '.bt-modal',
  '.dsb-dialog',
  '.dsb-signin-dialog',
  '.dsb-risk-dialog',
  '.dsb-engine-page',
  '.bt-settings',
  '.bt-overlay',
  '.bt-palette',
  '.bt-inbox',
  '.bt-new-chat',
  '.bt-side',
  '.dsb-side',
  '.dsb-sidebar-plugin-panel',
  '.bt-island',
  '.bt-live-pod',
  '.dsb-secret',
  'input[type="password"]',
].join(',')

const BLOCKED_SELECTION_SELECTOR = `${HARD_BLOCKED_SELECTION_SELECTOR},[aria-hidden="true"]`

// Trusted decorative or non-selectable gutter chrome carrying aria-hidden="true" inside
// code previews, diffs, KaTeX math, and inline icons so multi-line code or math selections
// are not discarded while genuine hidden content and .dsb-secret remain strictly blocked.
const BENIGN_ARIA_HIDDEN_SELECTOR = [
  '.dsb-pv-ln',
  '.dsb-code-num',
  '.dsb-diff-num',
  '.katex-html',
  'svg',
].join(',')

const isBenignAriaHiddenNode = (node) => {
  if (!node || typeof node !== 'object' || typeof node.closest !== 'function') return false
  if (node.closest(HARD_BLOCKED_SELECTION_SELECTOR)) return false
  return Boolean(node.closest(BENIGN_ARIA_HIDDEN_SELECTOR))
}

const hasBlockedSelectionAncestor = (el) => {
  if (!el || typeof el !== 'object' || typeof el.closest !== 'function') return true
  if (el.closest(HARD_BLOCKED_SELECTION_SELECTOR)) return true
  let cur = el
  while (cur && typeof cur.closest === 'function') {
    const ariaHidden = cur.closest('[aria-hidden="true"]')
    if (!ariaHidden) return false
    if (!isBenignAriaHiddenNode(ariaHidden)) return true
    cur = ariaHidden.parentElement ?? ariaHidden.parentNode ?? null
  }
  return false
}

const toElement = (node) => {
  if (!node || typeof node !== 'object') return null
  if (typeof node.closest === 'function') return node
  if (node.parentElement && typeof node.parentElement.closest === 'function') return node.parentElement
  if (node.parentNode && typeof node.parentNode.closest === 'function') return node.parentNode
  return null
}

const attr = (el, name) => {
  const val = el?.getAttribute?.(name)
  return typeof val === 'string' && val.trim() !== '' ? val.trim() : null
}

const clip = (value, max) => {
  const s = typeof value === 'string' ? value.trim() : ''
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

const baseName = (filePath) => {
  const clean = String(filePath ?? '').replace(/[\\/]+$/, '')
  const sep = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return sep >= 0 ? clean.slice(sep + 1) : clean
}

import { isSameLiveTarget, resolveRosterBot } from './target.js'

export { isSameLiveTarget, resolveRosterBot }

const matchesLiveTarget = (roster, sessionId, candidateId) => {
  if (!sessionId || !candidateId) return false
  if (isSameLiveTarget(roster, sessionId, candidateId)) return true
  const room = findRosterRoom(roster, sessionId)
  if (!room) return false
  return candidateId === room.id
    || (room.sessionId && candidateId === room.sessionId)
    || (Array.isArray(room.ownParts) && room.ownParts.includes(candidateId))
    || (Array.isArray(room.parts) && room.parts.includes(candidateId))
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]

// Pure-JS synchronous SHA-256 (24-hex-char prefix matching host `side-app.js` `rootTag`)
// so browser client code can resolve Reader/Canvas `workspaceTag` back to `workDir`/`extraDirs`.
const sha256Hex24 = (str) => {
  const bytes = new TextEncoder().encode(String(str ?? ''))
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const buf = new Uint8Array(paddedLen)
  buf.set(bytes)
  buf[bytes.length] = 0x80
  const view = new DataView(buf.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19
  const w = new Int32Array(64)
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getInt32(off + i * 4, false)
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3)
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) | 0
      h = g; g = f; f = e; e = (d + temp1) | 0; d = c; c = b; b = a; a = (temp1 + temp2) | 0
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0
  }
  return [h0, h1, h2].map(v => (v >>> 0).toString(16).padStart(8, '0')).join('')
}

const normalizePathForCompare = (raw) => {
  if (typeof raw !== 'string') return ''
  let s = raw.trim()
  if (!s) return ''
  if (s.startsWith('\\\\?\\UNC\\') || s.startsWith('//?/UNC/')) {
    s = `//${s.slice(8)}`
  } else if (s.startsWith('\\\\?\\') || s.startsWith('//?/')) {
    s = s.slice(4)
  }
  const isUnc = s.startsWith('\\\\') || s.startsWith('//')
  s = s.replace(/\\/g, '/')
  let prefix = ''
  let caseInsensitive = false
  if (isUnc) {
    prefix = '//'
    s = s.replace(/^\/+/, '')
    caseInsensitive = true
  } else if (/^[A-Za-z]:(?:\/|$)/.test(s)) {
    prefix = `${s[0].toLowerCase()}:/`
    s = s.slice(s.length >= 3 && s[2] === '/' ? 3 : 2)
    caseInsensitive = true
  } else if (s.startsWith('/')) {
    prefix = '/'
    s = s.slice(1)
  }
  const parts = []
  for (const part of s.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop()
      else if (!prefix) parts.push('..')
    } else {
      parts.push(caseInsensitive ? part.toLowerCase() : part)
    }
  }
  let out = prefix + parts.join('/')
  // Normalize macOS symlink root aliases (/private/tmp, /private/var, /private/etc)
  // so /tmp/... and /private/tmp/... compare equal across host & preview paths.
  if (prefix === '/') {
    if (out === '/private/tmp' || out.startsWith('/private/tmp/')) out = out.slice('/private'.length)
    else if (out === '/private/var' || out.startsWith('/private/var/')) out = out.slice('/private'.length)
    else if (out === '/private/etc' || out.startsWith('/private/etc/')) out = out.slice('/private'.length)
  }
  return out
}

const isTildePath = (raw) => {
  const s = typeof raw === 'string' ? raw.trim() : ''
  return s === '~' || s.startsWith('~/') || s.startsWith('~\\')
}

const normalizeTildeSuffix = (raw) => {
  const s = String(raw ?? '').trim().replace(/\\/g, '/')
  if (s === '~') return { suffix: '', escaped: false }
  const rest = s.slice(2)
  const parts = []
  let escaped = false
  for (const part of rest.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length > 0) parts.pop()
      else escaped = true
    } else {
      parts.push(part)
    }
  }
  return { suffix: parts.join('/'), escaped }
}

const extractHomeDir = (dirPath) => {
  const norm = normalizePathForCompare(dirPath)
  if (!norm) return null
  const posix = /^(\/(?:Users|home)\/[^/]+)(?:\/|$)/.exec(norm)
  if (posix) return posix[1]
  if (norm === '/root' || norm.startsWith('/root/')) return '/root'
  const win = /^([a-z]:\/users\/[^/]+)(?:\/|$)/.exec(norm)
  if (win) return win[1]
  return null
}

const collectKnownHomeDirs = (roster) => {
  const homes = new Set()
  const addHome = (candidate) => {
    const norm = normalizePathForCompare(candidate)
    if (norm && isAbsoluteNormPath(norm)) homes.add(norm)
  }
  const addFromPath = (p) => {
    const h = extractHomeDir(p)
    if (h) homes.add(h)
  }
  if (typeof roster?.homeDir === 'string') addHome(roster.homeDir)
  if (typeof roster?.userHome === 'string') addHome(roster.userHome)
  for (const bot of allRosterBots(roster)) {
    if (bot?.workDir) addFromPath(bot.workDir)
    if (Array.isArray(bot?.extraDirs)) for (const dir of bot.extraDirs) addFromPath(dir)
  }
  if (Array.isArray(roster?.rooms)) {
    for (const room of roster.rooms) {
      if (room?.workDir) addFromPath(room.workDir)
      if (Array.isArray(room?.extraDirs)) for (const dir of room.extraDirs) addFromPath(dir)
    }
  }
  if (Array.isArray(roster?.privateArchives)) {
    for (const archive of roster.privateArchives) {
      if (archive?.workDir) addFromPath(archive.workDir)
      if (Array.isArray(archive?.extraDirs)) for (const dir of archive.extraDirs) addFromPath(dir)
    }
  }
  return [...homes]
}

const isAbsoluteNormPath = norm => norm.startsWith('/') || /^[a-z]:\//.test(norm)

const resolveEntryPath = (filePath, root) => {
  if (isTildePath(filePath)) return normalizePathForCompare(filePath)
  const norm = normalizePathForCompare(filePath)
  if (!norm) return ''
  if (isAbsoluteNormPath(norm)) return norm
  const normRoot = normalizePathForCompare(root)
  if (!normRoot) return norm
  return normalizePathForCompare(`${normRoot}/${filePath}`)
}

const findRosterRoom = (roster, candidateSessionId) => {
  if (!roster || typeof roster !== 'object' || !candidateSessionId) return null
  return roster.roomsById?.[candidateSessionId]
    ?? (Array.isArray(roster.rooms)
      ? roster.rooms.find(r => r && (
        r.id === candidateSessionId
        || r.sessionId === candidateSessionId
        || (Array.isArray(r.parts) && r.parts.includes(candidateSessionId))
        || (Array.isArray(r.ownParts) && r.ownParts.includes(candidateSessionId))
      ))
      : null)
}

const collectAuthorizedRootsFor = (roster, candidateSessionId, candidateBotId) => {
  const roots = []
  const pushDir = (dir) => {
    if (typeof dir === 'string' && dir.trim() !== '' && !roots.includes(dir.trim())) roots.push(dir.trim())
  }
  const room = findRosterRoom(roster, candidateSessionId)
  if (room) {
    pushDir(room.workDir)
    if (Array.isArray(room.extraDirs)) for (const dir of room.extraDirs) pushDir(dir)
    if (candidateBotId) {
      const member = resolveRosterBot(roster, candidateBotId)
      pushDir(member?.workDir)
      if (Array.isArray(member?.extraDirs)) for (const dir of member.extraDirs) pushDir(dir)
    }
    return roots
  }
  const ownerBot = (candidateBotId ? resolveRosterBot(roster, candidateBotId) : null)
    ?? (candidateSessionId ? resolveRosterBot(roster, candidateSessionId) : null)
  pushDir(ownerBot?.workDir)
  if (Array.isArray(ownerBot?.extraDirs)) for (const dir of ownerBot.extraDirs) pushDir(dir)
  return roots
}

const resolveWorkDirFor = (roster, candidateSessionId, candidateBotId) => {
  if (!roster || typeof roster !== 'object') return null
  const room = findRosterRoom(roster, candidateSessionId)
  if (room) {
    if (typeof room.workDir === 'string' && room.workDir.trim() !== '') return room.workDir.trim()
    if (candidateBotId) {
      const member = resolveRosterBot(roster, candidateBotId)
      if (typeof member?.workDir === 'string' && member.workDir.trim() !== '') return member.workDir.trim()
    }
    return null
  }
  const ownerBot = (candidateBotId ? resolveRosterBot(roster, candidateBotId) : null)
    ?? (candidateSessionId ? resolveRosterBot(roster, candidateSessionId) : null)
  return typeof ownerBot?.workDir === 'string' && ownerBot.workDir.trim() !== '' ? ownerBot.workDir.trim() : null
}

// Resolve a Reader/Canvas file tab's `workspaceTag` back to the exact authorized root
// (`workDir` or `extraDirs` entry) using the host's SHA-256 24-hex `rootTag` scheme or
// direct normalized path match. Returns `{ matched: true, root }` on hit, `{ matched: false,
// unresolvedHex: true }` when a 24-hex tag matches none of the current roots (so relative
// paths fail closed against private isolation), or `{ matched: false, unresolvedHex: false }`
// when no tag (or a legacy non-hex tag) is present.
const resolveRootForWorkspaceTag = (workspaceTag, roster, candidateSessionId, candidateBotId) => {
  const tag = typeof workspaceTag === 'string' ? workspaceTag.trim() : ''
  if (!tag) return { matched: false, unresolvedHex: false, root: null }
  const roots = collectAuthorizedRootsFor(roster, candidateSessionId, candidateBotId)
  const normTag = normalizePathForCompare(tag)
  for (const dir of roots) {
    if (normTag && normalizePathForCompare(dir) === normTag) {
      return { matched: true, unresolvedHex: false, root: dir }
    }
  }
  if (/^[0-9a-f]{24}$/i.test(tag)) {
    const tagLower = tag.toLowerCase()
    for (const dir of roots) {
      const variants = [dir, dir.replace(/[\\/]+$/, ''), normalizePathForCompare(dir)]
      for (const candidate of variants) {
        if (!candidate) continue
        if (sha256Hex24(candidate) === tagLower || sha256Hex24(candidate.toLowerCase()) === tagLower) {
          return { matched: true, unresolvedHex: false, root: dir }
        }
      }
    }
    return { matched: false, unresolvedHex: true, root: null }
  }
  return { matched: false, unresolvedHex: false, root: null }
}

const isPathWithinDir = (filePath, dirPath, root = null) => {
  const normDir = normalizePathForCompare(dirPath)
  const normFile = resolveEntryPath(filePath, root)
  if (!normDir || !normFile) return false
  if (normDir === '/' || /^[a-z]:\/$/.test(normDir)) return false
  if (normFile === normDir) return true
  const dirPrefix = normDir.endsWith('/') ? normDir : `${normDir}/`
  return normFile.startsWith(dirPrefix)
}

const allRosterBots = (roster) => {
  if (!roster || typeof roster !== 'object') return []
  const seen = new Map()
  if (Array.isArray(roster.bots)) {
    for (const bot of roster.bots) {
      if (bot?.id && !seen.has(bot.id)) seen.set(bot.id, bot)
    }
  }
  if (roster.byId && typeof roster.byId === 'object') {
    for (const bot of Object.values(roster.byId)) {
      if (bot?.id && !seen.has(bot.id)) seen.set(bot.id, bot)
    }
  }
  return [...seen.values()]
}

const isOtherPrivatePath = (filePath, root, roster, targetBotId) => {
  if (!filePath) return false
  const tilde = isTildePath(filePath)
  const tildeInfo = tilde ? normalizeTildeSuffix(filePath) : null
  let knownHomesCache = null
  const getKnownHomes = () => (knownHomesCache ??= collectKnownHomeDirs(roster))
  const resolved = tilde ? '' : resolveEntryPath(filePath, root)
  if (!tilde && !resolved) return false
  const isRelativeUnresolved = !tilde && !isAbsoluteNormPath(resolved)
  const checkDirMatch = (dir) => {
    if (!dir) return false
    if (tilde) {
      if (tildeInfo.escaped) return true
      if (isTildePath(dir)) {
        const dirInfo = normalizeTildeSuffix(dir)
        if (dirInfo.escaped) return true
        const f = tildeInfo.suffix
        const d = dirInfo.suffix
        if (!d) return true
        return f === d || f.startsWith(`${d}/`)
      }
      const candidates = new Set(getKnownHomes())
      const dirHome = extractHomeDir(dir)
      if (dirHome) candidates.add(dirHome)
      if (candidates.size === 0) return true
      for (const home of candidates) {
        const expanded = tildeInfo.suffix ? `${home}/${tildeInfo.suffix}` : home
        if (isPathWithinDir(expanded, dir, null)) return true
      }
      return false
    }
    if (isTildePath(dir)) {
      const dirInfo = normalizeTildeSuffix(dir)
      if (dirInfo.escaped) return true
      const candidates = new Set(getKnownHomes())
      const fileHome = extractHomeDir(resolved)
      if (fileHome) candidates.add(fileHome)
      if (candidates.size === 0) return true
      for (const home of candidates) {
        const expandedDir = dirInfo.suffix ? `${home}/${dirInfo.suffix}` : home
        if (isPathWithinDir(resolved, expandedDir, null)) return true
      }
      return false
    }
    return isPathWithinDir(filePath, dir, root)
  }
  const matchesProtectedEntry = (entry) => {
    if (!entry || typeof entry !== 'object') return false
    if (targetBotId && entry.id && entry.id === targetBotId) return false
    // Fail closed when a relative path cannot be resolved to an absolute location
    // while another Private Bot or privateArchive exists in the roster.
    if (isRelativeUnresolved) return true
    if (entry.workDir && checkDirMatch(entry.workDir)) return true
    if (Array.isArray(entry.extraDirs)) {
      for (const dir of entry.extraDirs) {
        if (dir && checkDirMatch(dir)) return true
      }
    }
    // Fail closed for tilde paths when another protected entry exists without a
    // resolvable home directory (e.g. a private bot outside /Users or /home).
    if (tilde && getKnownHomes().length === 0 && !extractHomeDir(entry.workDir)) return true
    return false
  }
  for (const bot of allRosterBots(roster)) {
    if (bot?.private !== true) continue
    if (matchesProtectedEntry(bot)) return true
  }
  if (Array.isArray(roster?.privateArchives)) {
    for (const archive of roster.privateArchives) {
      if (matchesProtectedEntry(archive)) return true
    }
  }
  return false
}

// Read visible workspace context from UI state & browser pages store.
// Respects `panelVisible`: when the desktop/plugin side panel is closed or folded
// on narrow viewports, saved previews/file tabs are NOT reported as visible context.
// Enforces Bot & Private Bot isolation so another Bot's (especially a Private Bot's)
// open tabs, rightPanel previews, or workDir files never leak into the active session.
export function collectWorkspaceContext({ ui, roster, sessionId, browserPages, panelVisible } = {}) {
  const context = {}
  const bot = resolveRosterBot(roster, sessionId)
  const targetBotId = bot?.id ?? null
  const effectivePanelVisible = panelVisible !== undefined
    ? Boolean(panelVisible)
    : (ui?.details !== undefined ? Boolean(ui.details) : true)
  const detailsId = typeof ui?.details === 'string' && ui.details.trim() !== '' ? ui.details.trim() : null
  const rightPanelSessionId = typeof ui?.rightPanel?.sessionId === 'string' && ui.rightPanel.sessionId.trim() !== ''
    ? ui.rightPanel.sessionId.trim()
    : null
  const subjectId = typeof ui?.subject === 'string' && ui.subject.trim() !== ''
    ? ui.subject.trim()
    : null
  const readingRightPanel = Boolean(
    ui && typeof ui === 'object'
    && (ui.view === undefined || ui.view === 'workspace')
    && ui.rightPanel && typeof ui.rightPanel === 'object'
  )
  const applicableOwners = [
    detailsId,
    ...(readingRightPanel || !detailsId ? [rightPanelSessionId] : []),
    subjectId,
  ].filter(Boolean)
  const panelOwnerId = applicableOwners[0] ?? null
  const panelMatchesTarget = !sessionId || applicableOwners.every(owner => matchesLiveTarget(roster, sessionId, owner))

  const isPreviewEntryAllowed = (entry) => {
    if (!entry || typeof entry !== 'object') return false
    const entryBotId = typeof entry.botId === 'string' && entry.botId.trim() !== '' ? entry.botId.trim() : null
    const entrySessionId = typeof entry.sessionId === 'string' && entry.sessionId.trim() !== '' ? entry.sessionId.trim() : null
    const entryPath = typeof entry.path === 'string' && entry.path.trim() !== '' ? entry.path.trim() : ''
    const hasOwner = Boolean(entryBotId || entrySessionId)
    const ownerAllowed = !sessionId || (
      hasOwner
      && (!entryBotId || matchesLiveTarget(roster, sessionId, entryBotId))
      && (!entrySessionId || matchesLiveTarget(roster, sessionId, entrySessionId))
    )
    const entryRoot = (typeof entry.root === 'string' && entry.root.trim() !== '' ? entry.root.trim() : null)
      ?? (typeof entry.resolvedRoot === 'string' && entry.resolvedRoot.trim() !== '' ? entry.resolvedRoot.trim() : null)
      ?? resolveWorkDirFor(roster, entrySessionId ?? sessionId, entryBotId ?? targetBotId)
      ?? (typeof bot?.workDir === 'string' && bot.workDir.trim() !== '' ? bot.workDir.trim() : null)
    const privateLeak = entry.virtual === true ? false : isOtherPrivatePath(entryPath, entryRoot, roster, targetBotId)
    return ownerAllowed && !privateLeak
  }

  let panelContentAllowed = effectivePanelVisible && panelMatchesTarget

  if (effectivePanelVisible && panelMatchesTarget && ui && typeof ui === 'object') {
    const rp = ui.rightPanel
    const isDesktopWorkspace = ui.view === undefined || ui.view === 'workspace'
    if (isDesktopWorkspace && rp && typeof rp === 'object') {
      const rawTab = typeof rp.tab === 'string' && rp.tab !== ''
        ? rp.tab
        : (typeof rp.active === 'string' ? rp.active : '')
      const isPreviewTab = rawTab === 'preview' || rawTab.startsWith('preview:')

      let entry = null
      if (isPreviewTab) {
        if (rp.previews && typeof rp.previews === 'object') {
          entry = rp.previews[rawTab]
            ?? (rp.activePreview ? rp.previews[rp.activePreview] : null)
            ?? (rawTab === 'preview' ? rp.previews[Object.keys(rp.previews)[0]] : null)
        }
        if (!entry && typeof rp.file === 'string' && rp.file.trim() !== '') {
          entry = {
            path: rp.file,
            line: rp.fileLine,
            endLine: rp.fileEndLine,
            sessionId: rp.fileSessionId,
            botId: rp.fileBotId,
            root: rp.fileRoot,
            resolvedRoot: rp.fileResolvedRoot,
          }
        }
      }
      const entryPath = typeof entry?.path === 'string' && entry.path.trim() !== '' ? entry.path.trim() : ''
      const entryAllowed = isPreviewEntryAllowed(entry)
      if (isPreviewTab && !entryAllowed) panelContentAllowed = false

      if (rawTab && (!isPreviewTab || entryAllowed)) {
        context.tab = isPreviewTab ? 'preview' : rawTab
      }
      if (entryPath && entryAllowed) {
        context.filePath = entryPath
        if (Number.isInteger(entry.line) && entry.line > 0) {
          context.line = entry.line
          if (Number.isInteger(entry.endLine) && entry.endLine >= entry.line) {
            context.endLine = entry.endLine
          }
        }
      }
    } else if (ui.fileTab && ui.fileTabs && typeof ui.fileTabs === 'object') {
      // DSH Web plugin side-app file tabs (stored on ui.fileTabs[subject]).
      // Mirror BotPanel: only attach a file tab when its owner matches the active live
      // target Bot and its app matches the current ui.view.
      const ownerId = panelOwnerId
        ? (resolveRosterBot(roster, panelOwnerId)?.id ?? roster?.roomsById?.[panelOwnerId]?.id ?? panelOwnerId)
        : (sessionId ? (resolveRosterBot(roster, sessionId)?.id ?? sessionId) : null)
      const ownerMatches = !sessionId || (ownerId !== null && matchesLiveTarget(roster, sessionId, ownerId))
      if (!ownerMatches) panelContentAllowed = false
      const list = ownerMatches && ownerId && Array.isArray(ui.fileTabs[ownerId]) ? ui.fileTabs[ownerId] : []
      const activeFile = list.find(item => item?.key === ui.fileTab && (!ui.view || item?.app === ui.view))
      if (activeFile) {
        const displayPath = typeof activeFile.displayPath === 'string' && activeFile.displayPath.trim() !== ''
          ? activeFile.displayPath.trim()
          : ''
        const rawPath = typeof activeFile.path === 'string' ? activeFile.path.trim() : ''
        const filePath = displayPath || rawPath
        const tabBotId = typeof activeFile.botId === 'string' && activeFile.botId.trim() !== '' ? activeFile.botId.trim() : null
        const tabSessionId = typeof activeFile.sessionId === 'string' && activeFile.sessionId.trim() !== '' ? activeFile.sessionId.trim() : null
        // ui.fileTabs is keyed per subject (`ui.fileTabs[ownerId]`): when an entry carries
        // explicit `botId`/`sessionId`, every present field must match the Live target;
        // legacy restored entries lacking both fields fall back to explicit verification of
        // the enclosing `ui.fileTabs[ownerId]` bucket (fail-closed if panel owner is unattributed).
        const hasExplicitTabOwner = Boolean(tabBotId || tabSessionId)
        const tabOwnerAllowed = !sessionId || (
          hasExplicitTabOwner
            ? ((!tabBotId || matchesLiveTarget(roster, sessionId, tabBotId))
              && (!tabSessionId || matchesLiveTarget(roster, sessionId, tabSessionId)))
            : (ownerMatches && ownerId !== null && (panelOwnerId !== null || ui?.details === true))
        )
        const keyTag = typeof activeFile.key === 'string' && activeFile.key.includes('\u0000')
          ? activeFile.key.split('\u0000')[1]
          : ''
        const tagResolution = resolveRootForWorkspaceTag(
          activeFile.workspaceTag || keyTag,
          roster,
          tabSessionId ?? ownerId ?? sessionId,
          tabBotId ?? targetBotId,
        )
        const tabRoot = (typeof activeFile.root === 'string' && activeFile.root.trim() !== '' ? activeFile.root.trim() : null)
          ?? (typeof activeFile.resolvedRoot === 'string' && activeFile.resolvedRoot.trim() !== '' ? activeFile.resolvedRoot.trim() : null)
          ?? (tagResolution.matched ? tagResolution.root : null)
          ?? (tagResolution.unresolvedHex
            ? null
            : (resolveWorkDirFor(roster, tabSessionId ?? ownerId ?? sessionId, tabBotId ?? targetBotId)
              ?? (typeof bot?.workDir === 'string' && bot.workDir.trim() !== '' ? bot.workDir.trim() : null)))
        const rawNorm = normalizePathForCompare(rawPath)
        const displayNorm = normalizePathForCompare(displayPath)
        const tabPrivateLeak = isOtherPrivatePath(rawPath || filePath, tabRoot, roster, targetBotId)
          || (displayPath && (!rawPath || !isAbsoluteNormPath(rawNorm) || isAbsoluteNormPath(displayNorm) || isTildePath(displayPath))
            ? isOtherPrivatePath(displayPath, tabRoot, roster, targetBotId)
            : false)
        if (tabOwnerAllowed && !tabPrivateLeak) {
          if (filePath) context.filePath = filePath
          if (typeof activeFile.app === 'string' && activeFile.app) context.tab = activeFile.app
        } else {
          panelContentAllowed = false
        }
      } else if (typeof ui.view === 'string' && ui.view) {
        context.tab = ui.view === 'details' && typeof ui.tab === 'string' && ui.tab ? ui.tab : ui.view
      }
    } else if (typeof ui.view === 'string' && ui.view) {
      context.tab = ui.view === 'details' && typeof ui.tab === 'string' && ui.tab ? ui.tab : ui.view
    }
  }

  const browserViewActive = effectivePanelVisible && panelMatchesTarget && (
    ui?.view === 'browser'
    || context.tab === 'browser'
  )
  const page = browserViewActive && bot?.id && browserPages ? browserPages[bot.id] : null
  if (page && typeof page.url === 'string' && page.url.trim() !== '' && page.url !== 'about:blank') {
    context.browserUrl = clip(page.url, MAX_URL)
    if (typeof page.title === 'string' && page.title.trim() !== '') {
      context.browserTitle = clip(page.title, MAX_TITLE)
    }
  }

  // Fail-closed DOM selection capture: only include highlighted text when BOTH
  // selection endpoints reside in the same verified container owned by the active
  // Live target (never across another Bot's chat, Private Bot's preview, dialogs,
  // settings, sidebar, secrets, hidden panes, or unowned DOM regions).
  const isPanelEndpointAllowed = (el, panelEl) => {
    if (!panelContentAllowed) return false
    const panelSubject = attr(panelEl, 'data-bt-subject')
    if (sessionId && panelSubject && !matchesLiveTarget(roster, sessionId, panelSubject)) return false
    const wsBody = el.closest('.dsb-ws-body')
    const wsSession = attr(wsBody, 'data-bt-session')
    if (sessionId && wsSession && !matchesLiveTarget(roster, sessionId, wsSession)) return false
    const term = el.closest('.dsb-term[data-session-id]')
    const termSession = attr(term, 'data-session-id')
    if (sessionId && termSession && !matchesLiveTarget(roster, sessionId, termSession)) return false
    const previewPane = el.closest('.dsb-ws-pane[data-preview-tab]')
    let paneOwnerProven = false
    if (previewPane) {
      const paneBot = attr(previewPane, 'data-bt-bot')
      const paneSession = attr(previewPane, 'data-bt-session')
      if (sessionId && paneBot && !matchesLiveTarget(roster, sessionId, paneBot)) return false
      if (sessionId && paneSession && !matchesLiveTarget(roster, sessionId, paneSession)) return false
      paneOwnerProven = Boolean(paneBot || paneSession)
      const tabId = attr(previewPane, 'data-preview-tab')
      const entry = tabId && ui?.rightPanel?.previews && typeof ui.rightPanel.previews === 'object'
        ? ui.rightPanel.previews[tabId]
        : null
      if (entry) {
        if (!isPreviewEntryAllowed(entry)) return false
      } else if (sessionId && !paneOwnerProven) {
        return false
      }
    }
    if (sessionId && !panelOwnerId && !panelSubject && !wsSession && !termSession && !paneOwnerProven) {
      return false
    }
    return true
  }

  const isChatSelectionAllowed = (anchorEl, focusEl, chatEl) => {
    const anchorMsg = anchorEl.closest('[data-bt-message-session]')
    const focusMsg = focusEl.closest('[data-bt-message-session]')
    const anchorMsgSession = attr(anchorMsg, 'data-bt-message-session')
    const focusMsgSession = attr(focusMsg, 'data-bt-message-session')
    if (sessionId) {
      if (anchorMsgSession && !matchesLiveTarget(roster, sessionId, anchorMsgSession)) return false
      if (focusMsgSession && !matchesLiveTarget(roster, sessionId, focusMsgSession)) return false
    }
    if (chatEl) {
      const containerSession = attr(chatEl, 'data-bt-session')
        ?? attr(chatEl.querySelector?.('.bt-head[data-bt-session]'), 'data-bt-session')
        ?? attr(chatEl.parentElement?.querySelector?.('.bt-head[data-bt-session]'), 'data-bt-session')
        ?? attr(chatEl.closest?.('[data-bt-center]')?.querySelector?.('.bt-head[data-bt-session]'), 'data-bt-session')
      if (sessionId) {
        if (containerSession) return matchesLiveTarget(roster, sessionId, containerSession)
        return Boolean(anchorMsgSession && focusMsgSession)
      }
      return true
    }
    return Boolean(anchorMsgSession && focusMsgSession)
  }

  const isAllowedPair = (elA, elB, expectedRegion = null) => {
    if (
      !elA || !elB
      || hasBlockedSelectionAncestor(elA)
      || hasBlockedSelectionAncestor(elB)
    ) {
      return null
    }
    const panelA = elA.closest('.bt-panel')
    const panelB = elB.closest('.bt-panel')
    if (panelA || panelB) {
      if (
        panelA && panelA === panelB
        && (!expectedRegion || (expectedRegion.kind === 'panel' && expectedRegion.el === panelA))
        && isPanelEndpointAllowed(elA, panelA)
        && isPanelEndpointAllowed(elB, panelB)
      ) {
        return { kind: 'panel', el: panelA }
      }
      return null
    }
    const chatA = elA.closest('.dsb-chat, [data-bt-slot="main.conversation"], [data-bt-scroll]')
    const chatB = elB.closest('.dsb-chat, [data-bt-slot="main.conversation"], [data-bt-scroll]')
    if (chatA || chatB) {
      if (
        chatA && chatA === chatB
        && (!expectedRegion || (expectedRegion.kind === 'chat' && expectedRegion.el === chatA))
        && isChatSelectionAllowed(elA, elB, chatA)
      ) {
        return { kind: 'chat', el: chatA }
      }
      return null
    }
    if (
      (!expectedRegion || expectedRegion.kind === 'message')
      && isChatSelectionAllowed(elA, elB, null)
    ) {
      return { kind: 'message', el: null }
    }
    return null
  }

  const selectionRangesAllowed = (selection, region) => {
    if (
      typeof selection?.rangeCount !== 'number'
      || selection.rangeCount <= 0
      || typeof selection.getRangeAt !== 'function'
    ) {
      return true
    }
    for (let i = 0; i < selection.rangeCount; i += 1) {
      let range = null
      try { range = selection.getRangeAt(i) } catch { return false }
      if (!range || typeof range !== 'object') return false
      const startEl = toElement(range.startContainer)
      const endEl = toElement(range.endContainer)
      const commonEl = toElement(range.commonAncestorContainer)
      if (!startEl || !endEl) return false
      if (!isAllowedPair(startEl, endEl, region)) return false
      if (commonEl && hasBlockedSelectionAncestor(commonEl)) return false
      const commonInBenignAriaHidden = Boolean(commonEl && isBenignAriaHiddenNode(commonEl))
      if (commonEl && typeof commonEl.querySelectorAll === 'function') {
        const blockedNodes = commonEl.querySelectorAll(BLOCKED_SELECTION_SELECTOR)
        if (blockedNodes && blockedNodes.length > 0) {
          for (const node of blockedNodes) {
            if (isBenignAriaHiddenNode(node)) continue
            if (typeof range.intersectsNode === 'function') {
              let hits = true
              try { hits = Boolean(range.intersectsNode(node)) } catch { hits = true }
              if (hits) return false
            } else if (typeof range.cloneContents !== 'function') {
              return false
            }
          }
        }
      }
      if (typeof range.cloneContents === 'function') {
        try {
          const frag = range.cloneContents()
          const isAllowedFragNode = (node) => {
            if (!node) return true
            if (isBenignAriaHiddenNode(node)) return true
            // When the live-DOM commonAncestor already sits inside a benign decorative
            // wrapper (e.g. `.katex-html` or `svg`), the detached clone omits that outer
            // wrapper; still reject any hard-blocked descendant (`.dsb-secret`, etc.).
            if (
              commonInBenignAriaHidden
              && typeof node.closest === 'function'
              && !node.closest(HARD_BLOCKED_SELECTION_SELECTOR)
              && !(typeof node.matches === 'function' && node.matches(HARD_BLOCKED_SELECTION_SELECTOR))
            ) {
              return true
            }
            return false
          }
          if (frag && typeof frag.querySelectorAll === 'function') {
            for (const node of frag.querySelectorAll(BLOCKED_SELECTION_SELECTOR)) {
              if (!isAllowedFragNode(node)) return false
            }
          } else if (frag?.querySelector?.(HARD_BLOCKED_SELECTION_SELECTOR)) {
            return false
          } else if (frag?.querySelector?.(BLOCKED_SELECTION_SELECTOR)) {
            const hit = frag.querySelector(BLOCKED_SELECTION_SELECTOR)
            if (!isAllowedFragNode(hit)) return false
          }
        } catch {
          return false
        }
      }
    }
    return true
  }

  if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
    const selection = window.getSelection()
    if (selection && selection.isCollapsed !== true) {
      const rawSel = selection.toString?.() ?? ''
      const sel = clip(rawSel.replace(/\s+/g, ' '), MAX_SELECTION)
      if (sel.length >= 2) {
        const anchorEl = toElement(selection.anchorNode)
        const focusEl = toElement(selection.focusNode)
        const region = isAllowedPair(anchorEl, focusEl)
        if (region && selectionRangesAllowed(selection, region)) {
          context.selection = sel
        }
      }
    }
  }

  const parts = []
  if (context.filePath) {
    const loc = context.line
      ? (context.endLine ? `${baseName(context.filePath)}:${context.line}-${context.endLine}` : `${baseName(context.filePath)}:${context.line}`)
      : baseName(context.filePath)
    parts.push(loc)
  }
  if (context.browserTitle || context.browserUrl) {
    parts.push(context.browserTitle || context.browserUrl)
  }
  if (context.selection) {
    parts.push(`"${clip(context.selection, 36)}"`)
  }
  if (parts.length === 0 && !context.tab) return null

  return {
    ...context,
    label: parts[0] || context.tab || '',
    summary: parts.join(' · ') || context.tab || '',
  }
}

// Build the payload passed as `liveContext` on `send` RPCs.
export function buildLiveContextPayload({ attachWorkspace = false, workspace = null } = {}) {
  return {
    active: true,
    ...(attachWorkspace && workspace ? {
      workspace: {
        ...(workspace.tab ? { tab: workspace.tab } : {}),
        ...(workspace.filePath ? { filePath: workspace.filePath } : {}),
        ...(workspace.line ? { line: workspace.line } : {}),
        ...(workspace.endLine ? { endLine: workspace.endLine } : {}),
        ...(workspace.browserUrl ? { browserUrl: workspace.browserUrl } : {}),
        ...(workspace.browserTitle ? { browserTitle: workspace.browserTitle } : {}),
        ...(workspace.selection ? { selection: workspace.selection } : {}),
      },
    } : {}),
  }
}
