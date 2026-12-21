import { fileChunks } from '../../../ds-bot/src/shared/file-chunks.js'
import type { BinaryCall } from './context.tsx'
import { acquireTransferHold } from './transfer-hold.ts'

export async function downloadFile(
  call: (endpoint: string, payload: object) => Promise<unknown>,
  target: object,
  options?: { callBinary?: BinaryCall; signal?: AbortSignal; onProgress?: (loaded: number, total: number) => void },
) {
  const releaseHold = acquireTransferHold()
  try {
    const chunks: Uint8Array<ArrayBuffer>[] = []
    let name = 'file'
    let mime = 'application/octet-stream'
    for await (const part of fileChunks(call, target, {
      callBinary: options?.callBinary,
      signal: options?.signal,
      onProgress: options?.onProgress,
    })) {
      if (chunks.length === 0) {
        name = String(part.name || 'file').replace(/[\\/\u0000-\u001f]/g, '_')
        if (name === '.' || name === '..') name = 'file'
        mime = part.mime || mime
      }
      chunks.push(new Uint8Array(part.data))
    }
    return { uri: URL.createObjectURL(new Blob(chunks, { type: mime })), name, mime }
  } finally {
    releaseHold()
  }
}
