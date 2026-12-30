// The demo's stand-ins for the host's `folder-list`, `update-room` and `update-bot` answers, in the
// shapes the real host returns (folders.js, roster.js), so demo mode walks the same paths.

const TREE: Record<string, string[]> = {
  '/': ['work'],
  '/work': ['ds-bot', 'docs', 'notes'],
  '/work/ds-bot': ['mobile', 'ds-bot', 'app'],
}

export function demoFolderListing(requested: unknown) {
  // Like the host, an empty path lists the start folder, and the reply names the real one.
  const path = typeof requested === 'string' && requested !== '' ? requested.replace(/\/+$/, '') || '/' : '/'
  const steps = path.split('/').filter(Boolean)
  const crumbs = [{ name: '/', path: '/' }, ...steps.map((name, index) => ({ name, path: `/${steps.slice(0, index + 1).join('/')}` }))]
  const entries = (TREE[path] ?? []).map(name => ({ name, path: path === '/' ? `/${name}` : `${path}/${name}` }))
  return { path, crumbs, entries, truncated: false }
}

// As the host's checkPreset (permissions.js): only a preset the catalog offers may be
// kept ('auto' never is), trimmed; anything else refuses the whole write.
function checkPreset(value: unknown, presets: readonly string[] | undefined): string {
  if (presets === undefined) throw new Error('Permissions are not available in this DeepSeek Harness')
  const wanted = typeof value === 'string' ? value.trim() : ''
  if (!presets.includes(wanted)) throw new Error(`permission: unknown preset "${wanted}"`)
  return wanted
}

// The patch lands on the room; the computer reads `''`/`null` as "clear" and the
// state omits the key. `presets` are the values the demo's permission catalog offers.
export function demoUpdateRoom<T extends { workDir?: string; permission?: string }>(room: T, body: Record<string, unknown>, presets: readonly string[] | undefined): void {
  const { id: _id, ...patch } = body
  const clearing = patch.permission === null || patch.permission === ''
  if (patch.permission !== undefined && !clearing) patch.permission = checkPreset(patch.permission, presets)
  Object.assign(room, patch)
  if (patch.workDir === '') delete room.workDir
  if (clearing) delete room.permission
}

// The fields the computer reads `''` as "clear" on a Bot (roster.js updateBot).
const BOT_CLEARS_ON_EMPTY = new Set(['workDir', 'model', 'effort'])

// Like the host, only the fields a write names change; a picker that sends just
// `{ permission }` leaves the name, folder and instructions as they were. `null`
// clears a field, and a Bot never loses its name. A Bot always keeps a permission
// preset: `null`, `''` or a preset the catalog does not offer refuses the whole
// write and nothing changes.
export function demoUpdateBot<T extends object>(bot: T, body: Record<string, unknown>, presets: readonly string[] | undefined): void {
  const { id: _id, ...patch } = body
  if (patch.permission !== undefined) patch.permission = checkPreset(patch.permission, presets)
  const target = bot as Record<string, unknown>
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (key === 'name') {
      if (typeof value === 'string' && value.trim() !== '') target.name = value.trim()
      continue
    }
    if (key === 'duty') {
      // A switch or a new text alone keeps the other half.
      target.duty = { text: '', on: false, ...(target.duty as object | undefined), ...(value as object) }
      continue
    }
    if (value === null || (value === '' && BOT_CLEARS_ON_EMPTY.has(key))) delete target[key]
    else target[key] = value
  }
}
