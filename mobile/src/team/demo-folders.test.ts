import assert from 'node:assert/strict'
import test from 'node:test'
import { demoFolderListing, demoUpdateBot, demoUpdateRoom } from './demo-folders.ts'

// The same breadcrumb contract the real host answers and the Folder screen reads.
const PRESETS = ['read-only', 'workspace-write', 'danger-full-access', 'review']

const parentOf = (listing: ReturnType<typeof demoFolderListing>) => listing.crumbs.length > 1 ? listing.crumbs.at(-2)?.path : undefined

test('demo folder listing walks up and down with host-shaped crumbs', () => {
  const start = demoFolderListing('')
  assert.equal(start.path, '/')
  assert.equal(parentOf(start), undefined)
  assert.deepEqual(start.entries, [{ name: 'work', path: '/work' }])
  const project = demoFolderListing('/work/ds-bot')
  assert.deepEqual(project.crumbs.map(crumb => crumb.path), ['/', '/work', '/work/ds-bot'])
  assert.equal(parentOf(project), '/work')
  assert.deepEqual(project.entries.map(entry => entry.path), ['/work/ds-bot/mobile', '/work/ds-bot/ds-bot', '/work/ds-bot/app'])
  assert.equal(parentOf(demoFolderListing('/work')), '/')
  assert.equal('parent' in project, false)
})

test('demo team state carries the permission catalog the host answers', async () => {
  const { demoData } = await import('./demo-team.ts')
  const permissions = demoData().state.permissions
  assert.ok(permissions?.options?.some(option => option.value === 'workspace-write'))
  assert.ok(permissions?.options?.some(option => option.value === 'review'))
  assert.equal(permissions?.options?.some(option => option.value === 'auto'), false, "'auto' never reaches the catalog a group may keep")
  assert.ok(permissions?.defaultPreset)
})

test('demo room updates change only the given fields and an empty folder clears it', () => {
  const room: Record<string, unknown> = { id: 'r1', name: 'Team', notice: 'Hi', mode: 'admin', admin: 'b1', members: ['b1', 'b2'], workDir: '/work' }
  demoUpdateRoom(room, { id: 'r1', workDir: '/work/docs' }, PRESETS)
  assert.deepEqual(room, { id: 'r1', name: 'Team', notice: 'Hi', mode: 'admin', admin: 'b1', members: ['b1', 'b2'], workDir: '/work/docs' })
  demoUpdateRoom(room, { id: 'r1', workDir: '' }, PRESETS)
  assert.equal('workDir' in room, false)
  assert.equal(room.name, 'Team')
  assert.deepEqual(room.members, ['b1', 'b2'])
})

test('demo room updates drop the permission key on null or empty, like the host omits it', () => {
  const room: Record<string, unknown> = { id: 'r1', name: 'Team', members: ['b1'] }
  demoUpdateRoom(room, { id: 'r1', permission: 'workspace-write' }, PRESETS)
  assert.equal(room.permission, 'workspace-write')
  for (const clear of [null, '']) {
    demoUpdateRoom(room, { id: 'r1', permission: 'read-only' }, PRESETS)
    demoUpdateRoom(room, { id: 'r1', permission: clear }, PRESETS)
    assert.equal('permission' in room, false, `permission ${JSON.stringify(clear)} clears`)
    assert.equal(room.name, 'Team')
  }
})

test('a demo Bot write that names only the permission keeps the rest of the Bot', async () => {
  const { demoData } = await import('./demo-team.ts')
  const { state } = demoData()
  const chief = state.bots.find(bot => bot.id === 'b-chief')!
  const before = { ...chief }
  demoUpdateBot(chief, { id: 'b-chief', permission: 'read-only' }, PRESETS)
  assert.deepEqual(chief, { ...before, permission: 'read-only' })
  // A Bot name check like the new Bot sheet's still reads every name.
  const clash = (name: string) => state.bots.some(bot => bot.name.toLowerCase() === name.toLowerCase())
  assert.equal(clash('chief'), true)
  assert.equal(clash('New Bot'), false)
})

test('demo Bot writes clear on null or an empty folder, model or effort, and never drop the name', () => {
  const bot: Record<string, unknown> = { id: 'b1', name: 'Chief', role: 'Lead', instructions: 'Ship it', model: 'm', effort: 'high', workDir: '/work', permission: 'read-only', avatar: { shape: 'star' } }
  demoUpdateBot(bot, { id: 'b1', workDir: '', model: '', effort: null, avatar: null, name: '  ', instructions: undefined }, PRESETS)
  assert.deepEqual(bot, { id: 'b1', name: 'Chief', role: 'Lead', instructions: 'Ship it', permission: 'read-only' })
  demoUpdateBot(bot, { id: 'b1', name: ' Boss ', role: '' }, PRESETS)
  assert.equal(bot.name, 'Boss')
  assert.equal(bot.role, '')
  demoUpdateBot(bot, { id: 'b1', duty: { on: true } }, PRESETS)
  demoUpdateBot(bot, { id: 'b1', duty: { text: 'Release notes' } }, PRESETS)
  assert.deepEqual((bot as Record<string, unknown>).duty, { text: 'Release notes', on: true })
})

test('demo Bot writes refuse a null or empty permission and keep the Bot as it was, while a group may clear its own', () => {
  for (const permission of [null, '']) {
    const bot: Record<string, unknown> = { id: 'b1', name: 'Chief', model: 'm', permission: 'read-only' }
    const before = structuredClone(bot)
    assert.throws(() => demoUpdateBot(bot, { id: 'b1', permission, model: '', name: 'Boss' }, PRESETS), /unknown preset/)
    assert.deepEqual(bot, before, 'a refused write changes nothing, not even the other fields it named')
    const room: { workDir?: string; permission?: string } = { permission: 'read-only' }
    demoUpdateRoom(room, { id: 'r1', permission }, PRESETS)
    assert.equal('permission' in room, false)
  }
})

test('demo writes refuse a preset the catalog does not offer, like auto, and change nothing', () => {
  for (const permission of ['auto', 'full-yolo', ' ', 42]) {
    const bot: Record<string, unknown> = { id: 'b1', name: 'Chief', model: 'm', permission: 'read-only' }
    const botBefore = structuredClone(bot)
    assert.throws(() => demoUpdateBot(bot, { id: 'b1', permission, model: '', name: 'Boss' }, PRESETS), /unknown preset/)
    assert.deepEqual(bot, botBefore, `Bot ${JSON.stringify(permission)}: a refused write changes nothing`)
    const room: Record<string, unknown> = { id: 'r1', name: 'Team', workDir: '/work', permission: 'read-only' }
    const roomBefore = structuredClone(room)
    assert.throws(() => demoUpdateRoom(room, { id: 'r1', permission, workDir: '', name: 'Other' }, PRESETS), /unknown preset/)
    assert.deepEqual(room, roomBefore, `group ${JSON.stringify(permission)}: a refused write changes nothing`)
  }
  // Without a catalog, as on a host without permissions, no preset is kept, but a group may still clear its own.
  assert.throws(() => demoUpdateBot({ id: 'b1', name: 'Chief' }, { id: 'b1', permission: 'read-only' }, undefined), /not available/)
  assert.throws(() => demoUpdateRoom({}, { id: 'r1', permission: 'read-only' }, undefined), /not available/)
  const room: { permission?: string } = { permission: 'read-only' }
  demoUpdateRoom(room, { id: 'r1', permission: null }, undefined)
  assert.equal('permission' in room, false)
  // A preset the catalog offers lands as the host keeps it, trimmed.
  const bot: Record<string, unknown> = { id: 'b1', name: 'Chief' }
  demoUpdateBot(bot, { id: 'b1', permission: ' review ' }, PRESETS)
  assert.equal(bot.permission, 'review')
})
