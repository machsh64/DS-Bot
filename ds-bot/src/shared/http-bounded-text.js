// Shared UTF-8 byte-bounded HTTP response text reader.
// Uses only standard Uint8Array + TextEncoder/TextDecoder (no Node-only Buffer) so
// it works identically across Node, React Native (Hermes), and browsers.
// Checks declared `content-length`, counts UTF-8 bytes across streaming chunks
// and non-streaming fallbacks, never splits multi-byte UTF-8 sequences when
// truncating, cancels oversized or early-stopped streams, and lets callers
// choose overflow handling (`'throw'`, `'truncate'`, or `'null'`).

const textEncoder = new TextEncoder()
const EMPTY_BYTES = new Uint8Array(0)

function toUint8Array(value) {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  return textEncoder.encode(String(value ?? ''))
}

function concatUint8Arrays(left, right) {
  if (left.byteLength === 0) return right
  if (right.byteLength === 0) return left
  const merged = new Uint8Array(left.byteLength + right.byteLength)
  merged.set(left, 0)
  merged.set(right, left.byteLength)
  return merged
}

function utf8PrefixByteLength(bytes, maxBytes) {
  if (maxBytes <= 0) return 0
  if (bytes.byteLength <= maxBytes) return bytes.byteLength
  let end = maxBytes
  // Walk back over UTF-8 continuation bytes (10xxxxxx).
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1
  if (end < bytes.byteLength) {
    const lead = bytes[end]
    const width = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
    if (end + width > maxBytes) return end
  }
  return maxBytes
}

function utf8CompletePrefixByteLength(bytes) {
  const len = bytes.byteLength
  if (len === 0) return 0
  // At most 3 trailing bytes can form an incomplete UTF-8 sequence.
  let leadIdx = len - 1
  let contCount = 0
  while (leadIdx >= 0 && contCount < 3 && (bytes[leadIdx] & 0xc0) === 0x80) {
    leadIdx -= 1
    contCount += 1
  }
  if (leadIdx < 0) return len
  const lead = bytes[leadIdx]
  if ((lead & 0x80) === 0) return len
  const width = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
  return leadIdx + width <= len ? len : leadIdx
}

function truncateUtf8Bytes(bytes, maxBytes) {
  const end = utf8PrefixByteLength(bytes, maxBytes)
  return new TextDecoder().decode(bytes.subarray(0, end))
}

export async function readBoundedText(
  response,
  maxBytes,
  {
    onOverflow = 'throw',
    overflowError = () => new Error(`Response exceeded ${maxBytes} bytes`),
    stopWhen,
  } = {},
) {
  const rawLength = response?.headers?.get?.('content-length')
  const declared = rawLength != null && rawLength !== '' ? Number(rawLength) : Number.NaN
  if (onOverflow !== 'truncate' && Number.isFinite(declared) && declared > maxBytes) {
    await response?.body?.cancel?.().catch(() => {})
    if (onOverflow === 'null') return null
    throw overflowError()
  }

  if (!response?.body || typeof response.body.getReader !== 'function') {
    if (typeof response?.text === 'function') {
      const text = await response.text()
      const bytes = textEncoder.encode(text)
      if (bytes.byteLength > maxBytes) {
        if (onOverflow === 'null') return null
        if (onOverflow === 'truncate') return truncateUtf8Bytes(bytes, maxBytes)
        throw overflowError()
      }
      return text
    }
    if (typeof response?.arrayBuffer === 'function') {
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength > maxBytes) {
        if (onOverflow === 'null') return null
        if (onOverflow === 'truncate') return truncateUtf8Bytes(bytes, maxBytes)
        throw overflowError()
      }
      return new TextDecoder().decode(bytes)
    }
    return ''
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let emittedBytes = 0
  let carry = EMPTY_BYTES
  let completed = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        completed = true
        break
      }
      const rawChunk = toUint8Array(value)
      const combined = concatUint8Arrays(carry, rawChunk)
      if (emittedBytes + combined.byteLength > maxBytes) {
        if (onOverflow === 'null') return null
        if (onOverflow === 'truncate') {
          const remaining = maxBytes - emittedBytes
          if (remaining > 0) text += truncateUtf8Bytes(combined, remaining)
          return text
        }
        throw overflowError()
      }
      const safeEnd = utf8CompletePrefixByteLength(combined)
      if (safeEnd > 0) {
        text += decoder.decode(combined.subarray(0, safeEnd))
        emittedBytes += safeEnd
      }
      carry = safeEnd < combined.byteLength ? combined.slice(safeEnd) : EMPTY_BYTES
      if (typeof stopWhen === 'function' && stopWhen(text)) break
    }
    if (completed && carry.length > 0) text += decoder.decode(carry)
  } finally {
    if (!completed) {
      await reader.cancel?.().catch(() => {})
    }
    try { reader.releaseLock?.() } catch {}
  }
  return text
}
