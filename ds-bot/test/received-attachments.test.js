import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HISTORY_PAGES_MAX } from '../src/host/constants.js'
import { eventAttachmentBlocks, findReceivedAttachment, receivedAttachmentAtPath } from '../src/host/received-attachments.js'
import { resolveToolCaller, toolCallerBotId } from '../src/host/threads.js'

function makeFixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-recv-att-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const dshHome = join(root, 'dsh')
  const imgDir = join(dshHome, 'attachments', 'v1', 'objects', 'aa')
  const fileDir = join(dshHome, 'attachments', 'v1', 'files', 'bb', 'bb11')
  mkdirSync(imgDir, { recursive: true })
  mkdirSync(fileDir, { recursive: true })
  const imgPath = join(imgDir, 'aa11')
  const otherImgPath = join(imgDir, 'cc99')
  const filePath = join(fileDir, 'report.pdf')
  writeFileSync(imgPath, 'png-bytes')
  writeFileSync(otherImgPath, 'other-png')
  writeFileSync(filePath, 'pdf-bytes')

  const pathById = new Map([
    ['sha256:aa11', imgPath],
    ['sha256:cc99', otherImgPath],
    ['sha256:bb11', filePath],
  ])
  const attachments = {
    imageHostPath: ref => pathById.get(ref?.attachmentId),
    fileHostPath: ref => pathById.get(ref?.attachmentId),
  }
  return { root, dshHome, imgPath, otherImgPath, filePath, attachments, pathById }
}

function makeSession(id, events, { parentSession } = {}) {
  const bySeq = new Map(events.map((event, idx) => [event.seq ?? idx, event]))
  const nodes = [...bySeq.keys()]
  return {
    id,
    header: parentSession === undefined ? {} : { parentSession },
    surface: { nodes },
    eventAt: seq => bySeq.get(seq),
    deriveEventMessage: event => (event?.type === 'user/message' ? event.data : event?.data?.message),
  }
}

test('receivedAttachmentAtPath allows received image/file in user/message and tool/result, rejects unreceived and directories', async (t) => {
  const { dshHome, imgPath, otherImgPath, filePath, attachments } = makeFixture(t)
  const session = makeSession('b', [
    { seq: 1, type: 'user/message', data: { content: [{ type: 'file', attachment: { attachmentId: 'sha256:bb11', name: 'report.pdf' } }] } },
    { seq: 2, type: 'tool/result', data: { message: { content: [{ type: 'image', attachment: { attachmentId: 'sha256:aa11', mediaType: 'image/png' } }] } } },
  ])
  const rt = {
    dshHome,
    ctx: { get: name => (name === 'attachments' ? attachments : undefined) },
    botOf: id => (id === 'b' ? { id: 'b' } : undefined),
    selfOf: id => (id === 'b' ? 'b' : undefined),
  }
  const exec = { agent: { id: 'b', session } }

  const gotFile = await receivedAttachmentAtPath(rt, exec, filePath, 'b')
  assert.equal(gotFile?.kind, 'file')
  assert.equal(gotFile?.ref?.attachmentId, 'sha256:bb11')

  const gotToolImg = await receivedAttachmentAtPath(rt, exec, imgPath, 'b')
  assert.equal(gotToolImg?.kind, 'image')
  assert.equal(gotToolImg?.ref?.attachmentId, 'sha256:aa11')

  assert.equal(await receivedAttachmentAtPath(rt, exec, otherImgPath, 'b'), undefined)
  assert.equal(await receivedAttachmentAtPath(rt, exec, join(dshHome, 'attachments'), 'b'), undefined)
  assert.equal(await receivedAttachmentAtPath(rt, exec, join(dshHome, 'attachments', 'v1', 'objects', 'aa'), 'b'), undefined)
  assert.equal(await receivedAttachmentAtPath(rt, exec, join(dshHome, 'state.json'), 'b'), undefined)
})

test('receivedAttachmentAtPath supports aliased dshHome/attachments ancestors while rejecting leaf symlinks', async (t) => {
  const { root, dshHome, imgPath, attachments } = makeFixture(t)
  const dshAlias = join(root, 'dsh-alias')
  const leafLink = join(dshHome, 'attachments', 'v1', 'objects', 'aa', 'leaf-link')
  try {
    symlinkSync(dshHome, dshAlias, 'dir')
    symlinkSync(imgPath, leafLink, 'file')
  } catch {
    t.skip('symlinks unavailable on this platform')
    return
  }

  const aliasedImg = join(dshAlias, 'attachments', 'v1', 'objects', 'aa', 'aa11')
  const session = makeSession('b', [
    { seq: 1, type: 'user/message', data: { content: [{ type: 'image', attachment: { attachmentId: 'sha256:aa11', mediaType: 'image/png' } }] } },
  ])
  const rt = {
    dshHome: dshAlias,
    ctx: { get: name => (name === 'attachments' ? attachments : undefined) },
    botOf: id => (id === 'b' ? { id: 'b' } : undefined),
    selfOf: id => (id === 'b' ? 'b' : undefined),
  }
  const exec = { agent: { id: 'b', session } }

  assert.equal((await receivedAttachmentAtPath(rt, exec, aliasedImg, 'b'))?.ref?.attachmentId, 'sha256:aa11')
  assert.equal((await receivedAttachmentAtPath(rt, exec, imgPath, 'b'))?.ref?.attachmentId, 'sha256:aa11')
  assert.equal(await receivedAttachmentAtPath(rt, exec, leafLink, 'b'), undefined, 'leaf symlink must be rejected')
})

test('receivedAttachmentAtPath allows native subagents to inherit root Bot attachments without crossing into another Bot', async (t) => {
  const { dshHome, imgPath, otherImgPath, attachments } = makeFixture(t)
  const rootSession = makeSession('b', [
    { seq: 1, type: 'user/message', data: { content: [{ type: 'image', attachment: { attachmentId: 'sha256:aa11', mediaType: 'image/png' } }] } },
  ])
  const midSession = makeSession('sub-1', [], { parentSession: 'b' })
  const leafSession = makeSession('sub-2', [], { parentSession: 'sub-1' })
  const otherBotSession = makeSession('c', [
    { seq: 1, type: 'user/message', data: { content: [{ type: 'image', attachment: { attachmentId: 'sha256:cc99', mediaType: 'image/png' } }] } },
  ])
  const crossSub = makeSession('sub-cross', [], { parentSession: 'c' })

  const sessionsMap = new Map([
    ['b', rootSession],
    ['sub-1', midSession],
    ['sub-2', leafSession],
    ['c', otherBotSession],
    ['sub-cross', crossSub],
  ])
  const rt = {
    dshHome,
    ctx: {
      get: (name) => {
        if (name === 'attachments') return attachments
        if (name === 'sessions') return sessionsMap
        return undefined
      },
    },
    botOf: id => (id === 'b' || id === 'c' ? { id } : undefined),
    selfOf: id => (id === 'b' ? 'b' : (id === 'c' ? 'c' : undefined)),
  }

  const found = await receivedAttachmentAtPath(rt, { agent: { id: 'sub-2', session: leafSession } }, imgPath, 'b')
  assert.equal(found?.ref?.attachmentId, 'sha256:aa11')

  // Never crosses into Bot c's session when called on behalf of Bot b.
  assert.equal(
    await receivedAttachmentAtPath(rt, { agent: { id: 'sub-cross', session: crossSub } }, otherImgPath, 'b'),
    undefined,
  )
})

test('findReceivedAttachment scans compacted current part and earlier parts within one shared page budget without cross-session projection', async (t) => {
  const { dshHome, filePath, attachments } = makeFixture(t)
  const currentSession = makeSession('b-part2', [])
  currentSession.deriveEventMessage = () => { throw new Error('must not derive earlier part events on current session') }

  const calls = []
  const rt = {
    dshHome,
    ctx: { get: name => (name === 'attachments' ? attachments : undefined) },
    botOf: id => (id === 'b' ? { id: 'b' } : undefined),
    selfOf: id => (id === 'b-part2' ? 'b' : undefined),
    partsOfThread: () => [
      { sessionId: 'b-part0', throughSeq: 10 },
      { sessionId: 'b-part1', throughSeq: 5 },
      { sessionId: 'b-part2' },
    ],
    async* eventsBackwards(sessionId, _signal, maxPages, read) {
      calls.push({ sessionId, maxPages })
      if (sessionId === 'b-part2') {
        read.pages = 2
        return
      }
      if (sessionId === 'b-part1') {
        read.pages = 1
        // Event beyond throughSeq must be ignored.
        yield { seq: 9, type: 'user/message', data: { content: [{ type: 'image', attachment: { attachmentId: 'sha256:cc99' } }] } }
        yield { seq: 4, type: 'user/message', data: { content: [{ type: 'file', attachment: { attachmentId: 'sha256:bb11', name: 'report.pdf' } }] } }
      }
    },
  }

  const found = await receivedAttachmentAtPath(rt, { agent: { id: 'b-part2', session: currentSession } }, filePath, 'b')
  assert.equal(found?.ref?.attachmentId, 'sha256:bb11')
  assert.deepEqual(calls, [
    { sessionId: 'b-part2', maxPages: HISTORY_PAGES_MAX },
    { sessionId: 'b-part1', maxPages: HISTORY_PAGES_MAX - 2 },
  ])

  // Verify budget caps multi-part scans.
  let scannedParts = 0
  const cappedRt = {
    botOf: () => ({ id: 'b' }),
    selfOf: id => (id === 'p-cur' ? 'b' : undefined),
    partsOfThread: () => [
      { sessionId: 'p-0' },
      { sessionId: 'p-1' },
      { sessionId: 'p-cur' },
    ],
    async* eventsBackwards(_sid, _sig, maxPages, read) {
      scannedParts += 1
      read.pages = maxPages
      read.capped = true
      yield { seq: 1, type: 'assistant/message', data: { content: [] } }
    },
  }
  const miss = await findReceivedAttachment(cappedRt, makeSession('p-cur', []), 'b', AbortSignal.timeout(5000), () => undefined)
  assert.equal(miss, undefined)
  assert.equal(scannedParts, 1, 'stops scanning earlier parts once shared page budget is exhausted')
})

test('receivedAttachmentAtPath fails closed when fs maps host path differently', async (t) => {
  const { dshHome, imgPath, attachments } = makeFixture(t)
  const session = makeSession('b', [
    { seq: 1, type: 'user/message', data: { content: [{ type: 'image', attachment: { attachmentId: 'sha256:aa11', mediaType: 'image/png' } }] } },
  ])
  const rt = {
    dshHome,
    ctx: {
      get: (name) => {
        if (name === 'attachments') return attachments
        if (name === 'fs') return { processPathFromHostPath: () => '/sandbox/other-path' }
        return undefined
      },
    },
    botOf: () => ({ id: 'b' }),
    selfOf: () => 'b',
  }
  assert.equal(await receivedAttachmentAtPath(rt, { agent: { id: 'b', session } }, imgPath, 'b'), undefined)
})

test('eventAttachmentBlocks reads cold user/message under event.data.message and toolCallerBotId respects depth cap and abort signal', async () => {
  const blocks = eventAttachmentBlocks({
    type: 'user/message',
    data: { message: { content: [{ type: 'file', attachment: { attachmentId: 'sha256:bb11', name: 'report.pdf' } }] } },
  })
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].attachment.attachmentId, 'sha256:bb11')

  // resolveToolCaller / toolCallerBotId short-circuits and fails closed when aborted.
  let reads = 0
  const abortedCtl = new AbortController()
  abortedCtl.abort()
  const abortedRt = {
    selfOf: () => undefined,
    readSessionHeader: async () => { reads += 1; return { parentSession: 'next' } },
  }
  const abortedExec = {
    agent: { id: 'child', session: { id: 'child', header: { parentSession: 'p0' } } },
    signal: abortedCtl.signal,
  }
  assert.deepEqual(await resolveToolCaller(abortedRt, abortedExec), {
    status: 'unresolved',
    reason: 'aborted',
    botId: undefined,
  })
  await assert.rejects(
    () => toolCallerBotId(abortedRt, abortedExec),
    error => error.code === 'bot/refused' && error.reason === 'aborted',
  )
  assert.equal(reads, 0)

  // resolveToolCaller / toolCallerBotId caps unbounded parent chains at 32 hops and fails closed.
  let hops = 0
  const deepRt = {
    selfOf: () => undefined,
    readSessionHeader: async (id) => { hops += 1; return { parentSession: `${id}-up` } },
  }
  const deepExec = {
    agent: { id: 'child', session: { id: 'child', header: { parentSession: 'p0' } } },
  }
  assert.deepEqual(await resolveToolCaller(deepRt, deepExec), {
    status: 'unresolved',
    reason: 'depth',
    botId: undefined,
  })
  assert.equal(hops, 32)
  hops = 0
  await assert.rejects(
    () => toolCallerBotId(deepRt, deepExec),
    error => error.code === 'bot/refused' && error.reason === 'depth',
  )
  assert.equal(hops, 32)
})
