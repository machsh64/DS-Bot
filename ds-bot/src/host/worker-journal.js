// The foreground is never a parent wait. A Worker has a durable brief, an execution
// lease, and a return address, but no row in the legacy task scheduler.
import { randomUUID } from 'node:crypto'
import { sameImOrigin } from './im/origin.js'
import { WORKER_REF_PREFIX } from '../shared/worker-source.js'

const scope = `coalesce('room:' || json_extract(body, '$.roomId'), 'dm:' || bot_id)`
const finished = `json_extract(body, '$.finishedAt')`
const pending = `status IN ('queued', 'starting', 'running', 'stopping', 'needs_input', 'blocked')`
const pageSize = 25
// One Bot can fill half of the team slots. A single synthesis can therefore
// cover four waves without producing an unbounded prompt or process burst.
export const WORKER_LIMITS = Object.freeze({ perBot: 4, team: 8, batch: 16 })

export function checkBatchSize(tasks) {
  if (!Array.isArray(tasks) || tasks.length < 2 || tasks.length > WORKER_LIMITS.batch) {
    throw new Error(`A Worker batch needs 2 to ${WORKER_LIMITS.batch} tasks. Split larger requests into smaller batches.`)
  }
}

export const WORKER_SCHEMA = `
  CREATE TABLE IF NOT EXISTS worker_sessions (
    id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT UNIQUE,
    status TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE, body TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS workers_by_bot ON worker_sessions(bot_id);
  CREATE INDEX IF NOT EXISTS workers_pending ON worker_sessions(${scope}) WHERE ${pending};
  CREATE INDEX IF NOT EXISTS workers_history ON worker_sessions(${scope}, ${finished} DESC, id DESC) WHERE NOT (${pending});
  CREATE TABLE IF NOT EXISTS worker_actions (
    request_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES worker_sessions(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS worker_room_receipts (
    run_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES worker_sessions(id) ON DELETE CASCADE, body TEXT NOT NULL
  );`

export const activeWorker = w => ['queued', 'starting', 'running', 'stopping'].includes(w?.status)
export const waitingWorker = w => w?.status === 'needs_input' || w?.status === 'blocked'

function retainUnapplied(w) {
  if (w.edits?.length) w.unapplied = [...w.unapplied ?? [], ...w.edits]
  delete w.edits
}

export function workerJournal(db, transaction) {
  // A read-only window can precede the first writer that installs the additive tables.
  const schema = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_sessions'")
  let installed = false
  const available = () => installed ||= Boolean(schema.get())
  const read = row => {
    if (!row) return undefined
    const w = JSON.parse(row.body)
    // Older failed rows can still contain edits. Do not let amend() inherit them.
    if (w.edits && !activeWorker(w) && !waitingWorker(w)) retainUnapplied(w)
    return w
  }
  const get = id => available() ? read(db.prepare('SELECT body FROM worker_sessions WHERE id=?').get(id)) : undefined
  const list = botId => !available() ? [] : (botId === undefined
    ? db.prepare('SELECT body FROM worker_sessions ORDER BY rowid DESC').all()
    : db.prepare('SELECT body FROM worker_sessions WHERE bot_id=? ORDER BY rowid DESC').all(botId)).map(read)
  const byRequest = key => key && read(db.prepare(`SELECT body FROM worker_actions a
    JOIN worker_sessions w ON w.id=a.worker_id WHERE a.request_id=?`).get(key))
  // The room drawer shows its whole team. A Router in that same room sees
  // only its own jobs, so apply the owner condition before the page limit.
  // Apply current membership before LIMIT so a former member cannot consume
  // the last visible row and take the page cursor with it.
  const addressFilter = `${scope}=? AND (? IS NULL OR bot_id=?)
    AND (? IS NULL OR bot_id IN (SELECT value FROM json_each(?)))`
  let pendingRows, history
  const pendingFor = () => pendingRows ??= db.prepare(`SELECT body FROM worker_sessions WHERE ${addressFilter} AND ${pending}`)
  const pendingRoom = roomId => available() ? pendingFor().all(`room:${roomId}`, null, null, null, null).map(read) : []
  function page(botId, roomId, before, members) {
    if (!available()) return []
    history ??= db.prepare(`SELECT body FROM worker_sessions
      WHERE ${addressFilter} AND NOT (${pending}) AND status <> 'retired' AND (${finished}, id) < (?, ?)
      ORDER BY ${finished} DESC, id DESC LIMIT ?`)
    const visible = members ? JSON.stringify(members) : null
    const address = [roomId ? `room:${roomId}` : `dm:${botId}`, botId ?? null, botId ?? null, visible, visible]
    if (before && (!Number.isSafeInteger(before.finishedAt) || typeof before.id !== 'string')) throw new Error('Invalid Worker history cursor')
    const rows = history.all(...address, before?.finishedAt ?? Number.MAX_SAFE_INTEGER, before?.id ?? '', pageSize + 1)
    const recent = rows.slice(0, pageSize).map(read)
    if (rows.length > pageSize) recent.at(-1).hasOlder = true
    return before ? recent : [...pendingFor().all(...address).map(read), ...recent]
  }
  const hasPending = botId => available() && Boolean(db.prepare(`SELECT 1 FROM worker_sessions WHERE bot_id=? AND ${pending} LIMIT 1`).get(botId))

  function put(w) {
    w.updatedAt = Date.now()
    db.prepare(`INSERT INTO worker_sessions (id,bot_id,session_id,status,run_id,body)
      VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      session_id=excluded.session_id, status=excluded.status, run_id=excluded.run_id, body=excluded.body`)
      .run(w.id, w.botId, w.sessionId ?? null, w.status, w.runId, JSON.stringify(w))
    return w
  }
  function once(key, action) {
    return transaction(() => {
      const existing = byRequest(key)
      if (existing) return { worker: existing, created: false }
      const worker = action()
      if (key) db.prepare('INSERT INTO worker_actions VALUES (?,?)').run(key, worker.id)
      return { worker, created: true }
    })
  }
  function accept(brief, key) {
    return once(key, () => put({
      ...brief, id: `${WORKER_REF_PREFIX}${randomUUID()}`, runId: randomUUID(), status: 'queued',
      original: { input: brief.input, attachments: brief.attachments },
      createdAt: Date.now(), revision: 1, runCount: 1,
    }))
  }
  function acceptBatch(briefs, key) {
    checkBatchSize(briefs)
    return transaction(() => {
      const existing = byRequest(key)
      if (existing) return { created: false, workers: list(existing.botId).filter(w => w.batchId === existing.batchId).reverse() }
      const batchId = randomUUID()
      const workers = briefs.map((brief, index) => accept({ ...brief, batchId, delivery: 'aggregate' }, index ? undefined : key).worker)
      return { created: true, workers }
    })
  }
  // Account for the entire turn, not just the followup() call. A cancelled
  // create/flush may still be in flight after its row was stopped or removed.
  function claimReady(launching, eligible) {
    return transaction(() => {
      const busy = new Map(launching)
      for (const row of db.prepare(`SELECT bot_id, run_id FROM worker_sessions
        WHERE ${pending} AND status IN ('starting','running','stopping')`).all()) {
        busy.set(row.run_id, row.bot_id)
      }
      const free = WORKER_LIMITS.team - busy.size
      if (free <= 0) return []
      const counts = new Map()
      const reserve = id => counts.set(id, (counts.get(id) ?? 0) + 1)
      for (const botId of busy.values()) reserve(botId)
      const ready = []
      const queued = db.prepare(`SELECT id, bot_id FROM worker_sessions WHERE ${pending} AND status='queued'
        ORDER BY coalesce(json_extract(body, '$.queuedAt'), json_extract(body, '$.createdAt')), rowid`)
      for (const row of queued.iterate()) {
        if (counts.get(row.bot_id) >= WORKER_LIMITS.perBot) continue
        const w = get(row.id)
        if (!eligible(w)) continue
        reserve(row.bot_id)
        ready.push(w)
        if (ready.length === free) break
      }
      return ready.map(w => put({ ...w, status: 'starting', candidate: undefined }))
    })
  }
  function advance(w) {
    const { edits, report, candidate, startedAt, finishedAt, resultTurn, resultSessionId, restoreBrief, ...current } = w
    // A follow-up on settled private work is a new round that the Router has
    // acknowledged in chat, so its result must come back as a reply. Work the
    // user started has no such turn and keeps its result card.
    if (!w.roomId && !w.fromUser && w.delivery !== 'silent' && (!w.batchId || w.batchClosed) && !activeWorker(w) && !waitingWorker(w)) current.delivery = 'synthesize'
    let input = edits
    if (w.status === 'needs_verification' || w.status === 'stopped') {
      // DSH can put a previously interrupted request next to a new follow-up.
      // Keep the old log inspectable, but never resume it as executable context.
      if (w.sessionId) current.previousSessions = [...w.previousSessions ?? [], w.sessionId]
      delete current.sessionId
      current.restoreBrief = true
      input = [
        'The prior execution ended with an unknown outcome. Check existing effects first. Do not repeat earlier actions without explicit authorization.',
        edits.at(-1),
      ]
      if (edits.length > 1) current.unapplied = [...w.unapplied ?? [], ...edits.slice(0, -1)]
    } else if (w.status === 'failed' && (restoreBrief || !w.sessionId)) {
      // A Session may have been allocated without ever receiving a message.
      // Only the latest explicit follow-up authorizes another attempt.
      current.restoreBrief = true
      input = ['The earlier launch failed before dispatch. Follow the current request only.', edits.at(-1)]
    }
    return put({ ...current, status: 'queued', queuedAt: Date.now(), runId: randomUUID(), runCount: w.runCount + 1, input })
  }
  function amend(worker, message, key, imOrigin, expectedRevision) {
    return once(key, () => {
      const w = get(worker.id)
      if (!w || w.runId !== worker.runId || w.status === 'stopping'
        || (expectedRevision !== undefined && expectedRevision !== w.revision)) throw new Error('Worker changed; check its status first')
      // Mixing two channels must not export material from a private edit.
      if (!sameImOrigin(w.imOrigin, imOrigin)) delete w.imOrigin
      w.revision++
      ;(w.edits ??= []).push(message)
      if (!activeWorker(w)) return advance(w)
      if (w.status === 'queued') {
        w.input = [...w.input, ...w.edits]
        delete w.edits
      }
      return put(w)
    })
  }
  function change(worker, expected, patch) {
    return transaction(() => {
      const w = get(worker.id)
      if (!w || w.botId !== worker.botId || w.runId !== worker.runId || !expected.includes(w.status)) return undefined
      return put({ ...w, ...patch })
    })
  }
  function settle(worker, report, publish, anchor) {
    return transaction(() => {
      const w = get(worker.id)
      if (!activeWorker(w) || w.botId !== worker.botId || w.runId !== worker.runId || w.sessionId !== worker.sessionId) return undefined
      if (w.status === 'stopping' && !['stopped', 'needs_verification'].includes(report.status)) return undefined
      // Edits submitted before a question are not its answer. Publish the
      // question and let amend() deliver the edits with the eventual reply.
      if (w.edits?.length && ['completed', 'reported', 'partial'].includes(report.status)) return advance(w)
      if (w.status === 'starting' && report.status === 'failed') {
        // The first brief is retained separately. A later attempt may also
        // contain a context-only prefix followed by the actual pending edits.
        const offset = w.runCount === 1 ? w.original?.input?.length ?? 0 : w.restoreBrief ? 1 : 0
        const unsent = w.input?.slice(offset)
        if (unsent?.length) w.unapplied = [...w.unapplied ?? [], ...unsent]
        if (unsent?.length || w.edits?.length) {
          report = { ...report, gap: 'Follow-up not dispatched. Inspect the Worker history before retrying.' }
        }
        if (w.runCount === 1) w.restoreBrief = true
      } else delete w.restoreBrief
      w.status = report.status
      if (anchor) {
        w.resultTurn = anchor.turn
        w.resultSessionId = anchor.sessionId
      }
      w.report = {
        ...report,
        execution: waitingWorker(report) ? 'waiting' : report.status === 'stopped' ? 'stopped'
          : report.status === 'needs_verification' ? 'unknown' : report.status === 'failed' ? 'failed' : 'completed',
        outcome: report.status === 'completed' ? 'success' : ['partial', 'failed'].includes(report.status) ? report.status : 'unknown',
        confidence: report.errors ? 'contradicted' : report.reported ? 'self_reported' : 'unverified',
      }
      delete w.candidate
      delete w.attachments
      w.finishedAt = Date.now()
      delete w.input
      if (!waitingWorker(report) || report.failedJobs) retainUnapplied(w)
      put(w)
      // The last finisher publishes exactly once, in the same transaction as
      // all member seals. Requests for input do not close the batch.
      if (w.batchId && !w.batchClosed && !waitingWorker(w)) {
        const siblings = list(w.botId).filter(other => other.batchId === w.batchId)
        if (siblings.every(other => !activeWorker(other) && !waitingWorker(other))) {
          for (const sibling of siblings) put({ ...sibling, batchClosed: true })
          w.batchClosed = true
          publish(w, siblings.reverse())
        }
      } else if (w.roomId) {
        const { original, ...receipt } = w
        db.prepare('INSERT INTO worker_room_receipts VALUES (?,?,?)').run(w.runId, w.id, JSON.stringify(receipt))
      } else {
        publish(w)
      }
      return w
    })
  }
  // A roster change can reach disk before asynchronous Session retirement.
  // Release the slot and revoke delivery atomically, retaining only the
  // Session references needed to finish archiving after another interruption.
  function retire(worker) {
    return transaction(() => {
      const w = get(worker.id)
      if (!w || w.runId !== worker.runId) return
      if (w.status === 'retired') return w
      db.prepare('DELETE FROM worker_room_receipts WHERE worker_id=?').run(w.id)
      db.prepare('DELETE FROM worker_actions WHERE worker_id=?').run(w.id)
      const { id, botId, roomId, sessionId, previousSessions, model, workDir } = w
      return put({ id, botId, roomId, sessionId, previousSessions, model, workDir, status: 'retired', runId: randomUUID() })
    })
  }
  function forget(id) {
    transaction(() => {
      db.prepare('DELETE FROM worker_actions WHERE worker_id=?').run(id)
      db.prepare('DELETE FROM worker_sessions WHERE id=?').run(id)
    })
  }
  // Keep the original outbox table name for existing teams. A DM has no
  // room-log step and enters the IM stage in the settlement transaction.
  const stageDirectIm = ({ id, runId, botId, imOrigin }, imText) =>
    db.prepare('INSERT INTO worker_room_receipts VALUES (?,?,?)')
      .run(runId, id, JSON.stringify({ id, runId, botId, imOrigin, imText }))
  const pendingRooms = () => db.prepare(`SELECT body FROM worker_room_receipts
    WHERE json_extract(body, '$.roomId') IS NOT NULL ORDER BY rowid`).all().map(read)
  // The same durable row moves from local publication to outbound IM. A
  // disconnected adapter must not hold up later lines in the room transcript.
  const nextRoom = id => read(db.prepare(`SELECT body FROM worker_room_receipts
    WHERE worker_id=? AND json_extract(body, '$.imText') IS NULL ORDER BY rowid LIMIT 1`).get(id))
  const stageRoomIm = (runId, text) => db.prepare(`UPDATE worker_room_receipts
    SET body=json_set(body, '$.imText', ?) WHERE run_id=?`).run(text, runId)
  const pendingRoomIm = () => available() ? db.prepare(`SELECT body FROM worker_room_receipts
    WHERE json_extract(body, '$.imText') IS NOT NULL ORDER BY rowid`).all().map(read) : []
  const parkRoomIm = runId => db.prepare(`UPDATE worker_room_receipts SET body=json_set(body, '$.imRetry', 1)
    WHERE run_id=?`).run(runId)
  const ackRoom = runId => db.prepare('DELETE FROM worker_room_receipts WHERE run_id=?').run(runId)
  return { get, list, page, hasPending, pendingRoom, accept, acceptBatch, claimReady, amend, change, settle, retire, forget,
    pendingRooms, nextRoom, stageRoomIm, stageDirectIm, pendingRoomIm, parkRoomIm, ackRoom }
}
