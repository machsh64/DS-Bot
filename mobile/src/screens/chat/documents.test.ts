import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareDocument, stageDocuments } from './documents.ts'

test('documents keep their filename and original bytes for staging', async () => {
  const pdf = await prepareDocument('Quarterly report.pdf', { size: 4, base64: async () => 'JVBERg==' })
  const workbook = await prepareDocument('Budget.xlsx', { size: 4, base64: async () => 'UEsDBA==' })
  const calls: unknown[] = []
  const ids = await stageDocuments(async (endpoint, payload) => {
    calls.push({ endpoint, payload })
    return { id: `file-${calls.length}` }
  }, [pdf, workbook])
  assert.deepEqual(calls, [
    { endpoint: 'stage-file', payload: { name: 'Quarterly report.pdf', data: 'JVBERg==' } },
    { endpoint: 'stage-file', payload: { name: 'Budget.xlsx', data: 'UEsDBA==' } },
  ])
  assert.deepEqual(ids, ['file-1', 'file-2'])
})

test('oversized documents are rejected before reading them into memory', async () => {
  await assert.rejects(
    prepareDocument('large.docx', { size: 3_000_001, base64: async () => assert.fail('read oversized file') }),
    /too large to send/,
  )
})

test('truncating long picker filenames preserves the extension', async () => {
  const file = { size: 0, base64: async () => '' }
  const stem = 'x'.repeat(270)
  assert.equal((await prepareDocument(`folder/${stem}.xlsx`, file)).name, `${stem.slice(0, 250)}.xlsx`)
  assert.equal((await prepareDocument(stem, file)).name, stem.slice(0, 255))
})

test('staging accepts 20 documents and rejects a larger batch before uploading any', async () => {
  const document = { name: 'Notes.txt', data: '', bytes: 0 }
  let staged = 0
  const call = async () => ({ id: String(++staged) })
  assert.equal((await stageDocuments(call, Array(20).fill(document))).length, 20)
  await assert.rejects(stageDocuments(call, Array(21).fill(document)), /up to 20 files/)
  assert.equal(staged, 20)
})

test('document limits and metadata use the actual bytes when the picker size is wrong', async () => {
  const file = { size: 1, base64: async () => 'AAAA'.repeat(1_000_000) }
  const prepared = await prepareDocument('exact.pdf', file)
  assert.equal(prepared.bytes, 3_000_000)
  await assert.rejects(
    prepareDocument('large.pdf', { ...file, base64: async () => prepared.data + 'AA==' }),
    /too large to send/,
  )
})
