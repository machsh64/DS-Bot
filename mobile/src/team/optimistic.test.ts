import assert from 'node:assert/strict'
import { test } from 'node:test'
import { optimistic, withWrites } from './optimistic.ts'
import type { TeamState } from '../connection.ts'

const team: TeamState = {
  revision: 7,
  bots: [
    { id: 'b1', name: 'Chief', color: '#111111', effort: 'medium', workDir: '/work/a', capabilities: ['shell'] },
    { id: 'b2', name: 'Coder', capabilities: [] },
  ],
  rooms: [
    { id: 'r1', name: 'Standup', members: ['b1', 'b2'] },
    { id: 'r2', name: 'Quiet', members: ['b2'] },
  ],
  mainBotIds: ['b1'],
  mainBotId: 'b1',
}

test('update-bot shallow-merges the patch into that bot', () => {
  const next = optimistic(team, 'update-bot', { id: 'b1', color: '#abcdef', name: 'Boss' })!
  assert.equal(next.bots[0].color, '#abcdef')
  assert.equal(next.bots[0].name, 'Boss')
  assert.equal(next.bots[0].effort, 'medium')
  assert.equal(next.bots[1].name, 'Coder')
  assert.equal(team.bots[0].color, '#111111')
})

test('update-bot clears effort on null and workDir on empty', () => {
  const next = optimistic(team, 'update-bot', { id: 'b1', effort: null, workDir: '' })!
  assert.equal('effort' in next.bots[0], false)
  assert.equal('workDir' in next.bots[0], false)
})

test('update-bot keeps what a Bot takes care of when only its switch or its text changes', () => {
  const on = optimistic(team, 'update-bot', { id: 'b1', duty: { text: 'Check mail', on: true } })
  const off = optimistic(on, 'update-bot', { id: 'b1', duty: { on: false } })
  assert.deepEqual(off!.bots[0].duty, { text: 'Check mail', on: false })
  assert.deepEqual(optimistic(team, 'update-bot', { id: 'b1', duty: { on: true } })!.bots[0].duty, { text: '', on: true })
})

test('update-bot replaces the whole avatar object', () => {
  const next = optimistic({ ...team, bots: [{ ...team.bots[0], avatar: { shape: 'star', image: 'data:x' } }, team.bots[1]] }, 'update-bot', { id: 'b1', avatar: { shape: 'moon' } })!
  assert.deepEqual(next.bots[0].avatar, { shape: 'moon' })
})

test('update-bot strips changeEngine, clears blocked on model change, and updates engine', () => {
  const blockedTeam: TeamState = {
    ...team,
    bots: [
      { ...team.bots[0], model: 'local-antigravity/gemini-4-neon', engine: 'local-antigravity', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-antigravity' } },
      team.bots[1],
    ],
  }
  const toBuiltIn = optimistic(blockedTeam, 'update-bot', {
    id: 'b1',
    model: 'deepseek-official/deepseek-chat',
    effort: null,
    changeEngine: true,
    avatar: null,
  })!
  assert.equal(toBuiltIn.bots[0].model, 'deepseek-official/deepseek-chat')
  assert.equal('changeEngine' in toBuiltIn.bots[0], false)
  assert.equal('blocked' in toBuiltIn.bots[0], false)
  assert.equal('engine' in toBuiltIn.bots[0], false)
  assert.equal('effort' in toBuiltIn.bots[0], false)
  assert.equal('avatar' in toBuiltIn.bots[0], false)

  const toCodex = optimistic(toBuiltIn, 'update-bot', {
    id: 'b1',
    model: 'local-codex-cli/gpt-5.4',
    effort: null,
    changeEngine: true,
  })!
  assert.equal(toCodex.bots[0].engine, 'local-codex-cli')
})

test('set-main adds and removes in mainBotIds and keeps mainBotId', () => {
  const added = optimistic(team, 'set-main', { id: 'b2', main: true })!
  assert.deepEqual(added.mainBotIds, ['b1', 'b2'])
  assert.equal(added.mainBotId, 'b1')
  const removed = optimistic(added, 'set-main', { id: 'b1', main: false })!
  assert.deepEqual(removed.mainBotIds, ['b2'])
  assert.equal(removed.mainBotId, 'b2')
  const none = optimistic(removed, 'set-main', { id: 'b2', main: false })!
  assert.deepEqual(none.mainBotIds, [])
  assert.equal(none.mainBotId, null)
})

test('bot-capability adds and removes the name in that bot', () => {
  const added = optimistic(team, 'bot-capability', { botId: 'b2', name: 'shell', attached: true })!
  assert.deepEqual(added.bots[1].capabilities, ['shell'])
  const removed = optimistic(team, 'bot-capability', { botId: 'b1', name: 'shell', attached: false })!
  assert.deepEqual(removed.bots[0].capabilities, [])
})

test('update-room drops the folder on empty and keeps it otherwise', () => {
  const rooms = (team.rooms ?? []).map(room => room.id === 'r1' ? { ...room, workDir: '/work/a' } : room)
  const withFolder = { ...team, rooms }
  const cleared = optimistic(withFolder, 'update-room', { id: 'r1', workDir: '' })!
  assert.equal('workDir' in cleared.rooms![0], false)
  assert.equal(cleared.rooms![0].id, 'r1')
  assert.equal(optimistic(withFolder, 'update-room', { id: 'r1', workDir: '/work/b' })!.rooms![0].workDir, '/work/b')
  assert.equal(optimistic(withFolder, 'update-room', { id: 'r1', name: 'x' })!.rooms![0].workDir, '/work/a')
})

test('a group whose name is cleared goes by its members at once', () => {
  const named = { ...team, rooms: (team.rooms ?? []).map(room => room.id === 'r1' ? { ...room, name: 'Daily', named: true } : room) }
  const cleared = optimistic(named, 'update-room', { id: 'r1', name: '' })!.rooms![0]
  assert.equal('named' in cleared, false)
  const names = cleared.members!.map(id => team.bots.find(bot => bot.id === id)!.name)
  assert.equal(cleared.name, ['You', ...names].join(', '))
})

test('update-room shallow-merges the patch into that room', () => {
  const next = optimistic(team, 'update-room', { id: 'r1', name: 'Daily', notice: 'Bring updates' })!
  assert.equal(next.rooms![0].name, 'Daily')
  assert.equal(next.rooms![0].named, true)
  assert.equal(next.rooms![0].notice, 'Bring updates')
  assert.deepEqual(next.rooms![0].members, ['b1', 'b2'])
  assert.equal(next.rooms![1].name, 'Quiet')
})

test('update-room applies and clears the group permission without changing other rooms or members', () => {
  const enabled = optimistic(team, 'update-room', { id: 'r1', permission: 'workspace-write' })!
  assert.equal(enabled.rooms![0].permission, 'workspace-write')
  const picked = optimistic(enabled, 'update-room', { id: 'r1', permission: 'read-only' })!
  assert.equal(picked.rooms![0].permission, 'read-only')
  assert.equal(optimistic(picked, 'update-room', { id: 'r1', name: 'Daily' })!.rooms![0].permission, 'read-only')
  const cleared = optimistic(picked, 'update-room', { id: 'r1', permission: null })!
  assert.equal('permission' in cleared.rooms![0], false)
  assert.equal(cleared.rooms![1], team.rooms![1])
  assert.equal(cleared.bots, team.bots)
})

test('update-room also clears the group permission on an empty string, as the host reads it', () => {
  const enabled = optimistic(team, 'update-room', { id: 'r1', permission: 'workspace-write' })!
  const cleared = optimistic(enabled, 'update-room', { id: 'r1', permission: '' })!
  assert.equal('permission' in cleared.rooms![0], false)
})

test('unknown ids, unknown endpoints and an empty team change nothing', () => {
  assert.equal(optimistic(team, 'update-bot', { id: 'ghost', color: '#000000' }), team)
  assert.equal(optimistic(team, 'set-main', { id: 'ghost', main: true }), team)
  assert.equal(optimistic(team, 'bot-capability', { botId: 'ghost', name: 'shell', attached: true }), team)
  assert.equal(optimistic(team, 'update-room', { id: 'ghost', name: 'x' }), team)
  assert.equal(optimistic(team, 'delete-bot', { id: 'b1' }), team)
  assert.equal(optimistic(null, 'update-bot', { id: 'b1' }), null)
})

test('a stale read keeps the guess of a write still in flight', () => {
  const stale = { ...team, bots: [{ ...team.bots[0], permission: 'workspace-write' }, team.bots[1]] }
  const next = withWrites(stale, [{ endpoint: 'update-bot', payload: { id: 'b1', permission: 'read-only' } }])
  assert.equal(next.bots[0].permission, 'read-only')
  assert.equal(withWrites(stale, []), stale)
})

test('the team link switches to a lower-revision computer and rolls back a rejected room permission write', async () => {
  const { registerHooks } = await import('node:module')
  let states: any[] = []
  let refs: { current: any }[] = []
  let callbacks: { fn: unknown; deps?: unknown[] }[] = []
  let effects: { deps?: unknown[]; cleanup?: () => void }[] = []
  let cursor = 0
  let refCursor = 0
  let cbCursor = 0
  let effectCursor = 0
  let pendingEffects: (() => void)[] = []
  const closed: string[] = []
  const sent: { host: string; endpoint: string; payload: unknown; state?: unknown }[] = []
  const byHost: Record<string, TeamState> = {
    'host-a': { revision: 10, bots: [{ id: 'a1', name: 'Alpha' }] },
    'host-b': { revision: 2, bots: [{ id: 'b1', name: 'Beta' }], rooms: [{ id: 'r1', name: 'Group', permission: 'workspace-write' }] },
  }
  let rejectRoomWrite: (reason: Error) => void = () => {}

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react' || specifier === 'react-native' || specifier === '../connection.ts' || specifier === './gate' || specifier === '../ui/i18n.ts') {
        return { url: `mock:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:react') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const useState = globalThis.__linkTestHooks.useState
            export const useRef = globalThis.__linkTestHooks.useRef
            export const useCallback = globalThis.__linkTestHooks.useCallback
            export const useEffect = globalThis.__linkTestHooks.useEffect
          `,
        }
      }
      if (url === 'mock:react-native') {
        return { format: 'module', shortCircuit: true, source: `export const AppState = { addEventListener: () => ({ remove() {} }) }; export const Platform = { OS: 'ios' }` }
      }
      if (url === 'mock:../connection.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const openLink = globalThis.__linkTestHooks.openLink
            export const callBot = globalThis.__linkTestHooks.callBot
            export const callBotBinary = (...args) => (globalThis.__linkTestHooks.callBotBinary ?? globalThis.__linkTestHooks.callBot)(...args)
            export const callBotState = globalThis.__linkTestHooks.callBotState
          `,
        }
      }
      if (url === 'mock:./gate') {
        return { format: 'module', shortCircuit: true, source: `export const ensureUnlock = async () => {}` }
      }
      if (url === 'mock:../ui/i18n.ts') {
        return { format: 'module', shortCircuit: true, source: `export const t = (s) => s` }
      }
      return nextLoad(url, context)
    },
  })

  ;(globalThis as any).__linkTestHooks = {
    useState(init: unknown) {
      const idx = cursor++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? (init as () => unknown)() : init
      const set = (next: unknown) => { states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[idx]) : next }
      return [states[idx], set]
    },
    useRef(init: unknown) {
      const idx = refCursor++
      if (!(idx in refs)) refs[idx] = { current: init }
      return refs[idx]
    },
    useCallback(fn: unknown, deps?: unknown[]) {
      const idx = cbCursor++
      const prev = callbacks[idx]
      const changed = prev === undefined || deps === undefined || prev.deps === undefined || deps.some((d, i) => !Object.is(d, prev.deps![i]))
      if (changed) callbacks[idx] = { fn, deps }
      return callbacks[idx].fn
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const idx = effectCursor++
      const prev = effects[idx]
      const changed = prev === undefined || deps === undefined || prev.deps === undefined || deps.some((d, i) => !Object.is(d, prev.deps![i]))
      if (changed) {
        effects[idx] = { deps, cleanup: prev?.cleanup }
        pendingEffects.push(() => {
          prev?.cleanup?.()
          const cleanup = fn()
          effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
        })
      }
    },
    openLink: async (computer: { hostDeviceId: string }) => ({
      host: computer.hostDeviceId,
      onEvent() {},
      onClose() {},
      close: async () => { closed.push(computer.hostDeviceId) },
      probe() {},
    }),
    callBot: async (client: { host: string }, endpoint: string, payload: unknown) => {
      sent.push({ host: client.host, endpoint, payload })
      if (endpoint === 'state') return byHost[client.host]
      if (endpoint === 'hello') return { api: 1, capabilities: [], boot: `boot-${client.host}`, seq: 0 }
      if (endpoint === 'notices') return { reset: false }
      return {}
    },
    callBotState: async (client: { host: string }, endpoint: string, payload: unknown, state: unknown) => {
      sent.push({ host: client.host, endpoint, payload, state })
      if (endpoint === 'update-room') return new Promise((_resolve, reject) => { rejectRoomWrite = reject })
      byHost[client.host] = { ...byHost[client.host], revision: byHost[client.host].revision + 1 }
      return { value: true, state: byHost[client.host] }
    },
  }

  try {
    const { useTeamLink } = await import('./link.ts')
    const identity = { deviceId: 'p1', publicKey: 'k', privateKey: 's', accessToken: 't' }
    const render = (computer: any) => {
      for (let pass = 0; pass < 3; pass += 1) {
        cursor = 0; refCursor = 0; cbCursor = 0; effectCursor = 0; pendingEffects = []
        const out = useTeamLink(computer, identity)
        if (pendingEffects.length === 0) return out
        for (const run of pendingEffects) run()
      }
      cursor = 0; refCursor = 0; cbCursor = 0; effectCursor = 0; pendingEffects = []
      return useTeamLink(computer, identity)
    }

    const compA = { server: 's', hostDeviceId: 'host-a', hostKey: 'ka', name: 'A' }
    const compB = { server: 's', hostDeviceId: 'host-b', hostKey: 'kb', name: 'B' }

    render(compA)
    await new Promise(resolve => setTimeout(resolve, 20))
    const onA = render(compA)
    assert.equal(onA.team?.revision, 10)
    assert.equal(onA.team?.bots[0].name, 'Alpha')

    // Switch to computer B whose revision (2) is lower than computer A's (10).
    cursor = 0; refCursor = 0; cbCursor = 0; effectCursor = 0; pendingEffects = []
    const beforeEffects = useTeamLink(compB, identity)
    assert.equal(beforeEffects.team, null)
    for (const run of pendingEffects) run()
    await new Promise(resolve => setTimeout(resolve, 20))
    const onB = render(compB)
    assert.equal(closed.includes('host-a'), true)
    assert.equal(onB.team?.revision, 2)
    assert.equal(onB.team?.bots[0].name, 'Beta')

    await assert.rejects(onA.call('stage-file', { name: 'notes.txt', data: '' }))
    assert.equal(sent.some(entry => entry.endpoint === 'stage-file'), false)
    await onB.call('update-bot', { id: 'b1', name: 'Beta 2' })
    const writeCall = sent.findLast(entry => entry.endpoint === 'update-bot')
    assert.equal(writeCall?.host, 'host-b')
    assert.equal((writeCall?.state as { since?: number })?.since, 2)

    const clearing = onB.call('update-room', { id: 'r1', permission: null })
    await Promise.resolve()
    assert.equal('permission' in render(compB).team!.rooms![0], false)
    onB.refresh()
    await Promise.resolve()
    assert.equal('permission' in render(compB).team!.rooms![0], false)
    const rejected = assert.rejects(clearing, /Preset change rejected/)
    rejectRoomWrite(new Error('Preset change rejected'))
    await rejected
    const rollbackPoll = sent.findLast(entry => entry.endpoint === 'state')
    assert.equal((rollbackPoll?.payload as { since?: number } | undefined)?.since, -1)
    assert.equal(render(compB).team?.rooms?.[0].permission, 'workspace-write')
  } finally {
    for (const effect of effects) effect?.cleanup?.()
    hooks.deregister()
    delete (globalThis as any).__linkTestHooks
  }
})
