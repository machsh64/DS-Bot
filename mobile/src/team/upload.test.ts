import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hasActiveTransferHolds } from './transfer-hold.ts'
import { UPLOAD_CHUNK_BYTES, formatBytes, uploadAttachment, type PickedAttachment } from './upload.ts'

function makeItem(bytes: Uint8Array, kind: 'image' | 'file' = 'file', name = 'archive.bin'): PickedAttachment {
  return {
    id: 'test-1',
    kind,
    name,
    mediaType: kind === 'image' ? 'image/jpeg' : 'application/octet-stream',
    size: bytes.byteLength,
    readSlice: async (offset, length) => bytes.subarray(offset, Math.min(bytes.byteLength, offset + length)),
  }
}

test('uploadAttachment uses 1-RTT binary fast path for small attachments and releases transfer hold', async () => {
  const bytes = Uint8Array.from({ length: 12_345 }, (_, i) => (i * 11) & 0xff)
  let sawBinary = false
  let holdDuringCall = false
  const calls: string[] = []

  const res = await uploadAttachment(makeItem(bytes, 'image', 'shot.jpg'), {
    canChunkUpload: true,
    call: async () => { throw new Error('expected binary path') },
    callBinary: async (endpoint, payload, binary) => {
      calls.push(endpoint)
      holdDuringCall = hasActiveTransferHolds()
      assert.equal(endpoint, 'stage-upload-start')
      assert.equal((payload as { final?: boolean }).final, true)
      assert.ok(binary instanceof Uint8Array)
      assert.deepEqual(binary, bytes)
      sawBinary = true
      return { value: { id: 'staged-img-1', size: bytes.byteLength } as never }
    },
  })

  assert.equal(sawBinary, true)
  assert.equal(holdDuringCall, true)
  assert.equal(hasActiveTransferHolds(), false)
  assert.deepEqual(calls, ['stage-upload-start'])
  assert.deepEqual(res, { id: 'staged-img-1', kind: 'image', size: bytes.byteLength })
})

test('uploadAttachment streams multi-chunk files, recovers from offset conflict, and reports progress', async () => {
  const total = UPLOAD_CHUNK_BYTES * 2 + 5432
  const source = Uint8Array.from({ length: total }, (_, i) => (i * 17 + 1) & 0xff)
  const received: Uint8Array[] = []
  let offset = 0
  let injectedConflict = false
  const progress: [number, number][] = []

  const res = await uploadAttachment(makeItem(source, 'file', 'deck.pdf'), {
    canChunkUpload: true,
    onProgress: (loaded, size) => progress.push([loaded, size]),
    call: async () => { throw new Error('expected binary path') },
    callBinary: async (endpoint, payload, binary) => {
      const p = payload as { uploadId?: string; offset?: number; final?: boolean }
      assert.ok(binary instanceof Uint8Array)
      if (endpoint === 'stage-upload-start') {
        received.push(Uint8Array.from(binary))
        offset += binary.byteLength
        return { value: { uploadId: 'u-1', offset, chunkBytes: UPLOAD_CHUNK_BYTES, done: false } as never }
      }
      assert.equal(endpoint, 'stage-upload-chunk')
      if (!injectedConflict) {
        injectedConflict = true
        throw Object.assign(new Error('offset mismatch'), { code: 'bot/conflict', details: { expectedOffset: offset } })
      }
      assert.equal(p.offset, offset)
      received.push(Uint8Array.from(binary))
      offset += binary.byteLength
      if (p.final) {
        return { value: { id: 'staged-file-1', offset, done: true, size: offset } as never }
      }
      return { value: { uploadId: 'u-1', offset, done: false } as never }
    },
  })

  assert.equal(res.id, 'staged-file-1')
  assert.equal(offset, total)
  const joined = Buffer.concat(received.map(c => Buffer.from(c)))
  assert.deepEqual(joined, Buffer.from(source))
  assert.deepEqual(progress.at(-1), [total, total])
  assert.equal(hasActiveTransferHolds(), false)
})

test('uploadAttachment aborts host temp file cleanly when cancelled mid-upload', async () => {
  const source = Uint8Array.from({ length: UPLOAD_CHUNK_BYTES * 2 }, (_, i) => i & 0xff)
  const controller = new AbortController()
  const aborted: unknown[] = []

  await assert.rejects(
    uploadAttachment(makeItem(source, 'file', 'large.zip'), {
      canChunkUpload: true,
      signal: controller.signal,
      call: async (endpoint, payload) => {
        if (endpoint === 'stage-upload-abort') aborted.push(payload)
        return { aborted: true }
      },
      callBinary: async (endpoint, _payload, binary) => {
        if (endpoint === 'stage-upload-start') {
          controller.abort()
          return { value: { uploadId: 'u-abort', offset: binary?.byteLength ?? 0, done: false } as never }
        }
        throw new Error('should not send second chunk after abort')
      },
    }),
    /aborted/i,
  )

  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(aborted, [{ uploadId: 'u-abort' }])
  assert.equal(hasActiveTransferHolds(), false)
})

test('uploadAttachment falls back to legacy stage-image / stage-file when host lacks chunked uploads', async () => {
  const bytes = new TextEncoder().encode('hello legacy host')
  const seen: { endpoint: string; payload: unknown }[] = []
  const res = await uploadAttachment(makeItem(bytes, 'file', 'hi.txt'), {
    canChunkUpload: false,
    call: async (endpoint, payload) => {
      seen.push({ endpoint, payload })
      return { id: 'legacy-1' }
    },
  })
  assert.equal(res.id, 'legacy-1')
  assert.equal(seen.length, 1)
  assert.equal(seen[0]!.endpoint, 'stage-file')
  assert.equal(formatBytes(1536), '2 KB')
  assert.equal(formatBytes(2.5 * 1024 * 1024), '2.5 MB')
})
