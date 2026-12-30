// The basename of a presented path on POSIX or Windows.
export const presentedFileName = path => String(path ?? '').split(/[\\/]/).filter(Boolean).at(-1) || String(path ?? '') || 'file'

// The files of a reply or post, as far as they name a path.
export const presentedFiles = value => (Array.isArray(value) ? value : [])
  .filter(file => typeof file?.path === 'string' && file.path.trim() !== '')
  .map(file => ({
    path: file.path,
    ...(typeof file.description === 'string' && file.description !== '' ? { description: file.description } : {}),
    ...(typeof file.sessionId === 'string' && file.sessionId !== '' ? { sessionId: file.sessionId } : {}),
    ...(Number.isInteger(file.seq) ? { seq: file.seq } : {}),
    ...(Number.isInteger(file.index) ? { index: file.index } : {}),
  }))
