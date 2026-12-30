// What a click on a change card opens. Loaded on that click.
import { t } from './i18n.js'

// Which files a change row may open once its diff is gone, in the order to try them. A clicked
// row names only its own file; the card header names none, so every listed file is a candidate.
// Line counts are no deletion marker: a file that only lost lines has added 0, and a deleted
// empty or binary file has 0/0.
export function changedFileTargets(changes) {
  const files = Array.isArray(changes?.files) ? changes.files.filter(file => file !== null && typeof file === 'object') : []
  // A row may show a friendlier path than the file has; the workspace opens `rawPath`.
  const targetOf = file => (typeof file.rawPath === 'string' && file.rawPath !== '' ? file.rawPath : file.path)
  const asked = typeof changes?.initialPath === 'string' ? changes.initialPath : ''
  if (asked !== '') {
    const row = files.find(file => file.rawPath === asked) ?? files.find(file => file.path === asked)
    return [row === undefined ? asked : targetOf(row)]
  }
  return [...new Set(files.map(targetOf).filter(path => typeof path === 'string' && path !== ''))]
}

// The diff goes with the Session that made it; the files are still on disk. The Host is asked
// for each file before a tab opens, so a file that is gone never flashes an error tab, and a
// later click or a move to another chat (`current`) ends one that is still looking.
async function openChangedFile(changes, { current, call, actions, host }) {
  const targets = changedFileTargets(changes)
  if (typeof actions.openFile !== 'function') {
    // The Files tab follows the chat on screen, so it only helps when that chat owns the files.
    if (targets.length > 0 && actions.canOpenFiles() && host.showsFilesOf?.(changes.sessionId) === true) actions.openFiles()
    else actions.notice(t('These changes are no longer available'))
    return
  }
  for (const path of targets) {
    let found
    let missing = false
    try {
      found = await call('workspace-read', { sessionId: changes.sessionId, path, check: true })
    } catch (error) {
      missing = error?.code === 'bot/not-found' || error?.code === 'bot/refused' || error?.code === 'bot/invalid'
      // Any other failure says nothing about the files, and only the Host knows which folder
      // the path belongs to, so nothing is opened on a guess.
      if (!missing) {
        if (current()) actions.notice(t('Could not open this file'))
        return
      }
    }
    if (!current()) return
    if (missing || found?.kind === 'dir') continue
    actions.openFile({ path: found?.path || path, sessionId: changes.sessionId })
    return
  }
  actions.notice(t(targets.length > 0 ? 'Could not open this file' : 'These changes are no longer available'))
}

export async function openChanges(changes, context) {
  const { current, call, actions, host } = context
  let available = false
  try { available = (await call('changes-check', { sessionId: changes.sessionId, seq: changes.seq })) === true } catch { available = false }
  if (!current()) return
  if (!available) {
    await openChangedFile(changes, context)
    return
  }
  // The turn number is only needed to open the review tab, so it is checked after the fallback.
  if (host.requireChangesTurn === true && !Number.isInteger(changes.turn)) return
  await host.openChanges?.(changes, actions)
}
