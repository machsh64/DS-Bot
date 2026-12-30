// Pure-JS, zero-IO Web APIs installed lazily inside the QuickJS guest sandbox (and its dry-run
// counterpart) so scripts can rely on standard URL, URLSearchParams, TextEncoder,
// TextDecoder, atob, btoa, and structuredClone without touching host capabilities or paying
// bootstrap eval cost when unused.
export const GUEST_WEB_API_NAMES = Object.freeze([
  'atob',
  'btoa',
  'TextEncoder',
  'TextDecoder',
  'URL',
  'URLSearchParams',
  'structuredClone',
])

export const GUEST_WEB_APIS_SOURCE = String.raw`(function installGuestWebApis(dryHooks, intrinsics) {
  'use strict'

  const isTaintedValue = dryHooks && typeof dryHooks.isTaintedValue === 'function' ? dryHooks.isTaintedValue : null
  const makeTainted = dryHooks && typeof dryHooks.makeTainted === 'function' ? dryHooks.makeTainted : null
  const taintSentinel = dryHooks && typeof dryHooks.taintSentinel === 'string'
    ? dryHooks.taintSentinel
    : (makeTainted ? String(makeTainted()) : null)

  const I = intrinsics && typeof intrinsics === 'object' ? intrinsics : null
  const _ObjectKeys = I ? I.ObjectKeys : Object.keys
  const _ObjectGetPrototypeOf = I ? I.ObjectGetPrototypeOf : Object.getPrototypeOf
  const _ObjectGetOwnPropertyDescriptor = I ? I.ObjectGetOwnPropertyDescriptor : Object.getOwnPropertyDescriptor
  const _ObjectCreate = I ? I.ObjectCreate : Object.create
  const _ObjectDefineProperty = I ? I.ObjectDefineProperty : Object.defineProperty
  const _ArrayIsArray = I ? I.ArrayIsArray : Array.isArray
  const _ArrayBufferIsView = I ? I.ArrayBufferIsView : ArrayBuffer.isView
  const _StringFromCharCode = I ? I.StringFromCharCode : String.fromCharCode
  const _StringFromCodePoint = I ? I.StringFromCodePoint : String.fromCodePoint
  const _Map = I ? I.Map : Map
  const _Set = I ? I.Set : Set
  const _WeakMap = I ? I.WeakMap : WeakMap
  const _MapPrototype = _Map.prototype
  const _SetPrototype = _Set.prototype
  const _DatePrototype = I ? I.DatePrototype : Date.prototype
  const _BigIntValueOf = I ? I.BigIntValueOf : (typeof BigInt === 'function' ? BigInt.prototype.valueOf : null)
  const _SymbolValueOf = I ? I.SymbolValueOf : Symbol.prototype.valueOf
  const _SymbolIterator = I ? I.SymbolIterator : Symbol.iterator
  const _SymbolToStringTag = I ? I.SymbolToStringTag : Symbol.toStringTag
  const _Uint8Array = I ? I.Uint8Array : Uint8Array
  const _TypedArrayProto = _ObjectGetPrototypeOf(_Uint8Array.prototype)
  const _TypedArrayNameGetter = _TypedArrayProto
    ? (_ObjectGetOwnPropertyDescriptor(_TypedArrayProto, _SymbolToStringTag)?.get ?? null)
    : null
  const INTRINSIC_TYPED_ARRAYS = I && I.TypedArrays ? I.TypedArrays : {
    Int8Array,
    Uint8Array: _Uint8Array,
    Uint8ClampedArray,
    Int16Array,
    Uint16Array,
    Int32Array,
    Uint32Array,
    Float32Array,
    Float64Array,
  }
  if (!I?.TypedArrays) {
    if (typeof Float16Array === 'function') INTRINSIC_TYPED_ARRAYS.Float16Array = Float16Array
    if (typeof BigInt64Array === 'function') INTRINSIC_TYPED_ARRAYS.BigInt64Array = BigInt64Array
    if (typeof BigUint64Array === 'function') INTRINSIC_TYPED_ARRAYS.BigUint64Array = BigUint64Array
  }
  const taintedBufferRanges = isTaintedValue ? new _WeakMap() : null
  const spState = new _WeakMap()
  const urlState = new _WeakMap()

  function isTaintedInput(v) {
    if (!isTaintedValue) return false
    if (isTaintedValue(v)) return true
    if (v !== null && typeof v === 'object') {
      const uSt = urlState.get(v)
      if (uSt && uSt.tainted) return true
      const sSt = spState.get(v)
      if (sSt && (sSt.taintedKeys || sSt.taintedValues)) return true
    }
    return false
  }

  function coerceDryString(v) {
    if (isTaintedInput(v)) return { tainted: true, value: '' }
    const s = String(v)
    if (isTaintedValue && isTaintedValue(s)) return { tainted: true, value: '' }
    return { tainted: false, value: s }
  }

  function markTaintedBufferRange(buf, start, end) {
    if (!taintedBufferRanges || !buf) return
    let ranges = taintedBufferRanges.get(buf)
    if (!ranges) {
      ranges = []
      taintedBufferRanges.set(buf, ranges)
    }
    ranges.push([start, end])
  }

  function isTaintedBufferInput(input) {
    if (!taintedBufferRanges || input === null || typeof input !== 'object') return false
    let buf = null
    let viewStart = 0
    let viewEnd = 0
    if (input instanceof ArrayBuffer) {
      buf = input
      viewStart = 0
      viewEnd = input.byteLength
    } else if (_ArrayBufferIsView(input)) {
      buf = input.buffer
      viewStart = input.byteOffset
      viewEnd = input.byteOffset + input.byteLength
    }
    if (!buf) return false
    const ranges = taintedBufferRanges.get(buf)
    if (!ranges) return false
    for (let i = 0; i < ranges.length; i++) {
      const start = ranges[i][0]
      const end = ranges[i][1]
      if ((viewStart < end && viewEnd > start) || (viewStart === viewEnd && viewStart >= start && viewStart < end)) {
        return true
      }
    }
    return false
  }

  function makeDomError(name, message) {
    const err = new Error(message)
    err.name = name
    return err
  }

  // ---- UTF-8 byte encode / decode helpers ----
  function encodeUtf8Bytes(str) {
    const len = str.length
    const bytes = []
    for (let i = 0; i < len; i++) {
      let cp = str.charCodeAt(i)
      if (cp < 0x80) {
        bytes.push(cp)
      } else if (cp < 0x800) {
        bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f))
      } else if (cp >= 0xd800 && cp <= 0xdbff) {
        if (i + 1 < len) {
          const lo = str.charCodeAt(i + 1)
          if (lo >= 0xdc00 && lo <= 0xdfff) {
            cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00)
            i += 1
            bytes.push(
              0xf0 | (cp >> 18),
              0x80 | ((cp >> 12) & 0x3f),
              0x80 | ((cp >> 6) & 0x3f),
              0x80 | (cp & 0x3f),
            )
            continue
          }
        }
        bytes.push(0xef, 0xbf, 0xbd)
      } else if (cp >= 0xdc00 && cp <= 0xdfff) {
        bytes.push(0xef, 0xbf, 0xbd)
      } else {
        bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
      }
    }
    return new Uint8Array(bytes)
  }

  function decodeUtf8Strict(bytes, fatal, state) {
    const out = []
    let cp = state ? state.cp : 0
    let needed = state ? state.needed : 0
    let lower = state ? state.lower : 0x80
    let upper = state ? state.upper : 0xbf

    function emitError() {
      cp = 0
      needed = 0
      lower = 0x80
      upper = 0xbf
      if (fatal) {
        if (state) {
          state.cp = 0
          state.needed = 0
          state.lower = 0x80
          state.upper = 0xbf
        }
        throw new TypeError('The encoded data was not valid for encoding utf-8')
      }
      out.push('\uFFFD')
    }

    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]
      if (needed === 0) {
        if (b <= 0x7f) {
          out.push(_StringFromCharCode(b))
        } else if (b >= 0xc2 && b <= 0xdf) {
          needed = 1
          cp = b & 0x1f
          lower = 0x80
          upper = 0xbf
        } else if (b >= 0xe0 && b <= 0xef) {
          needed = 2
          cp = b & 0x0f
          lower = b === 0xe0 ? 0xa0 : 0x80
          upper = b === 0xed ? 0x9f : 0xbf
        } else if (b >= 0xf0 && b <= 0xf4) {
          needed = 3
          cp = b & 0x07
          lower = b === 0xf0 ? 0x90 : 0x80
          upper = b === 0xf4 ? 0x8f : 0xbf
        } else {
          emitError()
        }
      } else if (b < lower || b > upper) {
        emitError()
        // Reprocess current byte as a fresh lead byte per WHATWG maximal subpart rule.
        i -= 1
      } else {
        lower = 0x80
        upper = 0xbf
        cp = (cp << 6) | (b & 0x3f)
        needed -= 1
        if (needed === 0) {
          out.push(_StringFromCodePoint(cp))
          cp = 0
        }
      }
    }

    if (state) {
      state.cp = cp
      state.needed = needed
      state.lower = lower
      state.upper = upper
    } else if (needed > 0) {
      emitError()
    }
    return out.join('')
  }

  // ---- atob / btoa (WHATWG HTML forgiving-base64) ----
  const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const B64_LOOKUP = new Int16Array(128).fill(-1)
  for (let i = 0; i < B64_CHARS.length; i++) B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i

  function btoa(data) {
    if (arguments.length === 0) {
      throw new TypeError("Failed to execute 'btoa': 1 argument required, but only 0 present.")
    }
    const coerced = coerceDryString(data)
    if (coerced.tainted) return makeTainted()
    const str = coerced.value
    const len = str.length
    const out = []
    for (let i = 0; i < len; i += 3) {
      const c0 = str.charCodeAt(i)
      if (c0 > 0xff) {
        throw makeDomError('InvalidCharacterError', 'The string to be encoded contains characters outside of the Latin1 range.')
      }
      const has1 = i + 1 < len
      const has2 = i + 2 < len
      const c1 = has1 ? str.charCodeAt(i + 1) : 0
      const c2 = has2 ? str.charCodeAt(i + 2) : 0
      if (c1 > 0xff || c2 > 0xff) {
        throw makeDomError('InvalidCharacterError', 'The string to be encoded contains characters outside of the Latin1 range.')
      }
      const n = (c0 << 16) | (c1 << 8) | c2
      out.push(
        B64_CHARS[(n >> 18) & 63],
        B64_CHARS[(n >> 12) & 63],
        has1 ? B64_CHARS[(n >> 6) & 63] : '=',
        has2 ? B64_CHARS[n & 63] : '=',
      )
    }
    return out.join('')
  }

  function atob(data) {
    if (arguments.length === 0) {
      throw new TypeError("Failed to execute 'atob': 1 argument required, but only 0 present.")
    }
    const coerced = coerceDryString(data)
    if (coerced.tainted) return makeTainted()
    let str = coerced.value.replace(/[\t\n\f\r ]+/g, '')
    if (str.length % 4 === 0) {
      if (str.endsWith('==')) str = str.slice(0, -2)
      else if (str.endsWith('=')) str = str.slice(0, -1)
    }
    if (str.length % 4 === 1) {
      throw makeDomError('InvalidCharacterError', 'The string to be decoded is not correctly encoded.')
    }
    const out = []
    let buf = 0
    let bits = 0
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i)
      const val = code < 128 ? B64_LOOKUP[code] : -1
      if (val === -1) {
        throw makeDomError('InvalidCharacterError', 'The string to be decoded is not correctly encoded.')
      }
      buf = (buf << 6) | val
      bits += 6
      if (bits >= 8) {
        bits -= 8
        out.push(_StringFromCharCode((buf >> bits) & 0xff))
      }
    }
    return out.join('')
  }

  // ---- TextEncoder / TextDecoder (WHATWG Encoding Standard) ----
  class TextEncoder {
    get encoding() {
      return 'utf-8'
    }
    encode(input = '') {
      if (input === undefined) return encodeUtf8Bytes('')
      const coerced = coerceDryString(input)
      if (coerced.tainted) return makeTainted()
      return encodeUtf8Bytes(coerced.value)
    }
    encodeInto(source = '', destination) {
      const destTainted = isTaintedInput(destination)
      const coerced = source === undefined ? { tainted: false, value: '' } : coerceDryString(source)
      if (coerced.tainted || destTainted) {
        if (taintedBufferRanges && destination instanceof _Uint8Array && destination.buffer) {
          markTaintedBufferRange(destination.buffer, destination.byteOffset, destination.byteOffset + destination.byteLength)
        }
        return { read: makeTainted(), written: makeTainted() }
      }
      if (!(destination instanceof _Uint8Array)) {
        throw new TypeError('The "destination" argument must be an instance of Uint8Array.')
      }
      const str = coerced.value
      const maxOut = destination.length
      let read = 0
      let written = 0
      for (let i = 0; i < str.length; i++) {
        let cp = str.charCodeAt(i)
        let units = 1
        if (cp >= 0xd800 && cp <= 0xdbff) {
          if (i + 1 < str.length) {
            const lo = str.charCodeAt(i + 1)
            if (lo >= 0xdc00 && lo <= 0xdfff) {
              cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00)
              units = 2
            } else {
              cp = 0xfffd
            }
          } else {
            cp = 0xfffd
          }
        } else if (cp >= 0xdc00 && cp <= 0xdfff) {
          cp = 0xfffd
        }
        const need = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
        if (written + need > maxOut) break
        if (need === 1) {
          destination[written++] = cp
        } else if (need === 2) {
          destination[written++] = 0xc0 | (cp >> 6)
          destination[written++] = 0x80 | (cp & 0x3f)
        } else if (need === 3) {
          destination[written++] = 0xe0 | (cp >> 12)
          destination[written++] = 0x80 | ((cp >> 6) & 0x3f)
          destination[written++] = 0x80 | (cp & 0x3f)
        } else {
          destination[written++] = 0xf0 | (cp >> 18)
          destination[written++] = 0x80 | ((cp >> 12) & 0x3f)
          destination[written++] = 0x80 | ((cp >> 6) & 0x3f)
          destination[written++] = 0x80 | (cp & 0x3f)
        }
        read += units
        if (units === 2) i += 1
      }
      return { read, written }
    }
  }
  _ObjectDefineProperty(TextEncoder.prototype, _SymbolToStringTag, { value: 'TextEncoder', configurable: true })

  // WHATWG Encoding Standard windows-1252 mapping for 0x80..0x9F.
  const WIN1252_HIGH = [
    0x20ac, 0x0081, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021,
    0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008d, 0x017d, 0x008f,
    0x0090, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
    0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x009d, 0x017e, 0x0178,
  ]
  const UTF8_LABELS = new _Set([
    'unicode-1-1-utf-8',
    'unicode11utf8',
    'unicode20utf8',
    'utf-8',
    'utf8',
    'x-unicode20utf8',
  ])
  const WIN1252_LABELS = new _Set([
    'ansi_x3.4-1968',
    'ascii',
    'cp1252',
    'cp819',
    'csisolatin1',
    'ibm819',
    'iso-8859-1',
    'iso-ir-100',
    'iso8859-1',
    'iso88591',
    'iso_8859-1',
    'iso_8859-1:1987',
    'l1',
    'latin1',
    'us-ascii',
    'windows-1252',
    'x-cp1252',
  ])
  const UTF16LE_LABELS = new _Set([
    'csunicode',
    'iso-10646-ucs-2',
    'ucs-2',
    'unicode',
    'unicodefeff',
    'utf-16',
    'utf-16le',
  ])
  const UTF16BE_LABELS = new _Set([
    'unicodefffe',
    'utf-16be',
  ])

  function toByteView(input) {
    if (input === undefined) return new Uint8Array(0)
    if (input instanceof ArrayBuffer) return new Uint8Array(input)
    if (_ArrayBufferIsView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    }
    throw new TypeError('The "input" argument must be an ArrayBuffer or ArrayBufferView.')
  }

  const decState = new _WeakMap()
  function getDecState(self) {
    const st = decState.get(self)
    if (!st) throw new TypeError('Illegal invocation')
    return st
  }
  function resetDecStream(st) {
    st.bomSeen = false
    st.state = { cp: 0, needed: 0, lower: 0x80, upper: 0xbf }
    st.utf16LeadByte = -1
    st.utf16LeadSurrogate = 0
  }
  function decodeUtf16Stream(st, bytes, stream, littleEndian) {
    const out = []
    const emitError = () => {
      if (st.fatal) {
        resetDecStream(st)
        throw new TypeError('The encoded data was not valid for encoding ' + st.encoding)
      }
      out.push('\uFFFD')
    }
    const pushUnit = cu => {
      if (st.utf16LeadSurrogate !== 0) {
        if (cu >= 0xdc00 && cu <= 0xdfff) {
          out.push(_StringFromCharCode(st.utf16LeadSurrogate, cu))
          st.utf16LeadSurrogate = 0
          return
        }
        st.utf16LeadSurrogate = 0
        emitError()
      }
      if (cu >= 0xd800 && cu <= 0xdbff) {
        st.utf16LeadSurrogate = cu
      } else if (cu >= 0xdc00 && cu <= 0xdfff) {
        emitError()
      } else {
        out.push(_StringFromCharCode(cu))
      }
    }
    let i = 0
    if (st.utf16LeadByte !== -1 && bytes.length > 0) {
      const b0 = st.utf16LeadByte
      const b1 = bytes[0]
      st.utf16LeadByte = -1
      pushUnit(littleEndian ? (b0 | (b1 << 8)) : ((b0 << 8) | b1))
      i = 1
    }
    for (; i + 1 < bytes.length; i += 2) {
      const b0 = bytes[i]
      const b1 = bytes[i + 1]
      pushUnit(littleEndian ? (b0 | (b1 << 8)) : ((b0 << 8) | b1))
    }
    if (i < bytes.length) {
      st.utf16LeadByte = bytes[i]
    }
    if (!stream) {
      if (st.utf16LeadSurrogate !== 0) {
        st.utf16LeadSurrogate = 0
        emitError()
      }
      if (st.utf16LeadByte !== -1) {
        st.utf16LeadByte = -1
        emitError()
      }
    }
    let text = out.join('')
    if (!st.ignoreBOM && !st.bomSeen && text.length > 0) {
      st.bomSeen = true
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    }
    if (!stream) resetDecStream(st)
    return text
  }

  class TextDecoder {
    constructor(label = 'utf-8', options = {}) {
      const normalized = String(label).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '').toLowerCase()
      let encoding
      if (UTF8_LABELS.has(normalized)) {
        encoding = 'utf-8'
      } else if (WIN1252_LABELS.has(normalized)) {
        encoding = 'windows-1252'
      } else if (UTF16LE_LABELS.has(normalized)) {
        encoding = 'utf-16le'
      } else if (UTF16BE_LABELS.has(normalized)) {
        encoding = 'utf-16be'
      } else {
        throw new RangeError('The encoding label provided (' + JSON.stringify(String(label)) + ') is invalid.')
      }
      const opts = options && typeof options === 'object' ? options : {}
      const st = {
        encoding,
        fatal: Boolean(opts.fatal),
        ignoreBOM: Boolean(opts.ignoreBOM),
        bomSeen: false,
        state: { cp: 0, needed: 0, lower: 0x80, upper: 0xbf },
        utf16LeadByte: -1,
        utf16LeadSurrogate: 0,
      }
      decState.set(this, st)
    }
    get encoding() { return getDecState(this).encoding }
    get fatal() { return getDecState(this).fatal }
    get ignoreBOM() { return getDecState(this).ignoreBOM }
    decode(input, options) {
      const st = getDecState(this)
      if (isTaintedValue && isTaintedValue(input)) return makeTainted()
      if (isTaintedBufferInput(input)) return makeTainted()
      const stream = Boolean(options && typeof options === 'object' && options.stream)
      const bytes = toByteView(input)
      if (st.encoding === 'windows-1252') {
        const out = new Array(bytes.length)
        for (let i = 0; i < bytes.length; i++) {
          const b = bytes[i]
          out[i] = _StringFromCharCode(b >= 0x80 && b <= 0x9f ? WIN1252_HIGH[b - 0x80] : b)
        }
        return out.join('')
      }
      if (st.encoding === 'utf-16le' || st.encoding === 'utf-16be') {
        return decodeUtf16Stream(st, bytes, stream, st.encoding === 'utf-16le')
      }
      let text
      try {
        text = decodeUtf8Strict(bytes, st.fatal, st.state)
      } catch (err) {
        resetDecStream(st)
        throw err
      }
      if (!stream && st.state.needed > 0) {
        resetDecStream(st)
        if (st.fatal) {
          throw new TypeError('The encoded data was not valid for encoding utf-8')
        }
        text += '\uFFFD'
      }
      if (!st.ignoreBOM && !st.bomSeen && text.length > 0) {
        st.bomSeen = true
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      }
      if (!stream) {
        resetDecStream(st)
      }
      return text
    }
  }
  _ObjectDefineProperty(TextDecoder.prototype, _SymbolToStringTag, { value: 'TextDecoder', configurable: true })

  // ---- URLSearchParams & URL (WHATWG URL Standard) ----
  const HEX_UPPER = '0123456789ABCDEF'
  function percentByte(b) {
    return '%' + HEX_UPPER[(b >> 4) & 0xf] + HEX_UPPER[b & 0xf]
  }

  function percentEncodeBytes(str, keepByte) {
    const bytes = encodeUtf8Bytes(str)
    const out = []
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]
      if (keepByte(b)) out.push(_StringFromCharCode(b))
      else out.push(percentByte(b))
    }
    return out.join('')
  }

  function hexDigit(code) {
    if (code >= 0x30 && code <= 0x39) return code - 0x30
    if (code >= 0x41 && code <= 0x46) return code - 0x37
    if (code >= 0x61 && code <= 0x66) return code - 0x57
    return -1
  }

  function percentDecodeString(str) {
    const raw = encodeUtf8Bytes(str)
    const out = []
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === 0x25 && i + 2 < raw.length) {
        const hi = hexDigit(raw[i + 1])
        const lo = hexDigit(raw[i + 2])
        if (hi >= 0 && lo >= 0) {
          out.push((hi << 4) | lo)
          i += 2
          continue
        }
      }
      out.push(raw[i])
    }
    return decodeUtf8Strict(new Uint8Array(out), false, null)
  }

  // RFC 3492 Punycode encoder for WHATWG IDNA domain-to-ASCII.
  function punycodeDigit(d) {
    return d < 26 ? d + 97 : d + 22
  }

  function punycodeAdapt(delta, numPoints, firstTime) {
    let d = firstTime ? Math.floor(delta / 700) : Math.floor(delta / 2)
    d += Math.floor(d / numPoints)
    let k = 0
    while (d > 455) {
      d = Math.floor(d / 35)
      k += 36
    }
    return Math.floor(k + (36 * d) / (d + 38))
  }

  function punycodeEncodeLabel(label) {
    const cps = []
    for (let i = 0; i < label.length; i++) {
      const cp = label.codePointAt(i)
      cps.push(cp)
      if (cp > 0xffff) i += 1
    }
    const out = []
    for (let i = 0; i < cps.length; i++) {
      if (cps[i] < 0x80) out.push(_StringFromCharCode(cps[i]))
    }
    const basicCount = out.length
    let handled = basicCount
    if (basicCount > 0) out.push('-')

    let n = 128
    let delta = 0
    let bias = 72
    while (handled < cps.length) {
      let m = 0x10ffff + 1
      for (let i = 0; i < cps.length; i++) {
        if (cps[i] >= n && cps[i] < m) m = cps[i]
      }
      delta += (m - n) * (handled + 1)
      n = m
      for (let i = 0; i < cps.length; i++) {
        const c = cps[i]
        if (c < n) {
          delta += 1
        } else if (c === n) {
          let q = delta
          for (let k = 36; ; k += 36) {
            const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias
            if (q < t) break
            out.push(_StringFromCharCode(punycodeDigit(t + ((q - t) % (36 - t)))))
            q = Math.floor((q - t) / (36 - t))
          }
          out.push(_StringFromCharCode(punycodeDigit(q)))
          bias = punycodeAdapt(delta, handled + 1, handled === basicCount)
          delta = 0
          handled += 1
        }
      }
      delta += 1
      n += 1
    }
    return 'xn--' + out.join('')
  }

  const FORBIDDEN_DOMAIN_RE = /[\u0000-\u001f\u007f #%/:<>?@[\\\]^|]/
  const ASCII_ONLY_RE = /^[\u0000-\u007f]*$/

  // WHATWG URL Standard §3.5 IPv4 parsing and serialization.
  function endsInNumber(domain) {
    const parts = domain.split('.')
    if (parts[parts.length - 1] === '') {
      if (parts.length === 1) return false
      parts.pop()
    }
    const last = parts[parts.length - 1]
    if (last === '') return false
    if (/^\d+$/.test(last)) return true
    if (/^0[xX][0-9a-fA-F]*$/.test(last)) return true
    return false
  }

  function parseIpv4Number(part) {
    if (part === '') return null
    if (/^0[xX]/.test(part)) {
      const hex = part.slice(2)
      if (hex === '') return 0
      if (!/^[0-9a-fA-F]+$/.test(hex)) return null
      return Number.parseInt(hex, 16)
    }
    if (part.length >= 2 && part[0] === '0') {
      const oct = part.slice(1)
      if (!/^[0-7]+$/.test(oct)) return null
      return Number.parseInt(oct, 8)
    }
    if (!/^\d+$/.test(part)) return null
    return Number.parseInt(part, 10)
  }

  function parseIpv4(domain) {
    const parts = domain.split('.')
    if (parts[parts.length - 1] === '') {
      if (parts.length > 1) parts.pop()
    }
    if (parts.length > 4) throw new TypeError('Invalid URL')
    const numbers = []
    for (let i = 0; i < parts.length; i++) {
      const n = parseIpv4Number(parts[i])
      if (n === null || !Number.isFinite(n)) throw new TypeError('Invalid URL')
      numbers.push(n)
    }
    for (let i = 0; i < numbers.length - 1; i++) {
      if (numbers[i] > 255) throw new TypeError('Invalid URL')
    }
    const maxLast = Math.pow(256, 5 - numbers.length)
    if (numbers[numbers.length - 1] >= maxLast) throw new TypeError('Invalid URL')
    let ipv4 = numbers.pop()
    for (let i = 0; i < numbers.length; i++) {
      ipv4 += numbers[i] * Math.pow(256, 3 - i)
    }
    return [
      (ipv4 >>> 24) & 255,
      (ipv4 >>> 16) & 255,
      (ipv4 >>> 8) & 255,
      ipv4 & 255,
    ].join('.')
  }

  // WHATWG URL Standard §3.5 IPv6 parsing and RFC 5952 compression.
  function parseAndSerializeIpv6(input) {
    const address = [0, 0, 0, 0, 0, 0, 0, 0]
    let pieceIndex = 0
    let compress = null
    let i = 0
    const len = input.length
    if (len === 0) throw new TypeError('Invalid URL')
    if (input[i] === ':') {
      if (input[i + 1] !== ':') throw new TypeError('Invalid URL')
      i += 2
      pieceIndex += 1
      compress = pieceIndex
    }
    while (i < len) {
      if (pieceIndex === 8) throw new TypeError('Invalid URL')
      if (input[i] === ':') {
        if (compress !== null) throw new TypeError('Invalid URL')
        i += 1
        pieceIndex += 1
        compress = pieceIndex
        continue
      }
      let value = 0
      let length = 0
      const start = i
      while (length < 4 && i < len) {
        const d = hexDigit(input.charCodeAt(i))
        if (d < 0) break
        value = (value << 4) | d
        i += 1
        length += 1
      }
      if (input[i] === '.') {
        if (length === 0) throw new TypeError('Invalid URL')
        i = start
        if (pieceIndex > 6) throw new TypeError('Invalid URL')
        let numbersSeen = 0
        while (i < len) {
          let ipv4Piece = null
          if (numbersSeen > 0) {
            if (input[i] === '.' && numbersSeen < 4) i += 1
            else throw new TypeError('Invalid URL')
          }
          if (i >= len || input.charCodeAt(i) < 0x30 || input.charCodeAt(i) > 0x39) {
            throw new TypeError('Invalid URL')
          }
          while (i < len && input.charCodeAt(i) >= 0x30 && input.charCodeAt(i) <= 0x39) {
            const digit = input.charCodeAt(i) - 0x30
            if (ipv4Piece === null) ipv4Piece = digit
            else if (ipv4Piece === 0) throw new TypeError('Invalid URL')
            else ipv4Piece = ipv4Piece * 10 + digit
            if (ipv4Piece > 255) throw new TypeError('Invalid URL')
            i += 1
          }
          address[pieceIndex] = (address[pieceIndex] << 8) + ipv4Piece
          numbersSeen += 1
          if (numbersSeen === 2 || numbersSeen === 4) pieceIndex += 1
        }
        if (numbersSeen !== 4) throw new TypeError('Invalid URL')
        break
      } else if (input[i] === ':') {
        i += 1
        if (i >= len) throw new TypeError('Invalid URL')
      } else if (i < len) {
        throw new TypeError('Invalid URL')
      }
      address[pieceIndex] = value
      pieceIndex += 1
    }
    if (compress !== null) {
      let swaps = pieceIndex - compress
      pieceIndex = 7
      while (pieceIndex !== 0 && swaps > 0) {
        const tmp = address[pieceIndex]
        address[pieceIndex] = address[compress + swaps - 1]
        address[compress + swaps - 1] = tmp
        pieceIndex -= 1
        swaps -= 1
      }
    } else if (pieceIndex !== 8) {
      throw new TypeError('Invalid URL')
    }

    let bestStart = -1
    let bestLen = 1
    let curStart = -1
    let curLen = 0
    for (let idx = 0; idx < 8; idx++) {
      if (address[idx] === 0) {
        if (curStart === -1) curStart = idx
        curLen += 1
        if (curLen > bestLen) {
          bestStart = curStart
          bestLen = curLen
        }
      } else {
        curStart = -1
        curLen = 0
      }
    }
    let out = ''
    let ignore0 = false
    for (let idx = 0; idx < 8; idx++) {
      if (ignore0 && address[idx] === 0) continue
      ignore0 = false
      if (idx === bestStart) {
        out += idx === 0 ? '::' : ':'
        ignore0 = true
        continue
      }
      out += address[idx].toString(16)
      if (idx !== 7) out += ':'
    }
    return '[' + out + ']'
  }

  function domainToAscii(rawHost) {
    const decoded = percentDecodeString(rawHost)
    if (decoded.length === 0 || FORBIDDEN_DOMAIN_RE.test(decoded)) {
      throw new TypeError('Invalid URL')
    }
    const normalized = ASCII_ONLY_RE.test(decoded)
      ? decoded.toLowerCase()
      : decoded.normalize('NFKC').toLowerCase().normalize('NFC')
    if (normalized.length === 0 || FORBIDDEN_DOMAIN_RE.test(normalized)) {
      throw new TypeError('Invalid URL')
    }
    const labels = normalized.split(/[\u002e\u3002\uff0e\uff61]/)
    const out = []
    for (let i = 0; i < labels.length; i++) {
      const label = labels[i]
      if (ASCII_ONLY_RE.test(label)) {
        out.push(label)
      } else {
        out.push(punycodeEncodeLabel(label))
      }
    }
    const ascii = out.join('.')
    if (endsInNumber(ascii)) {
      return parseIpv4(ascii)
    }
    return ascii
  }

  function toUSVString(str) {
    const s = String(str)
    let hasLone = false
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i)
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1
        } else {
          hasLone = true
          break
        }
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        hasLone = true
        break
      }
    }
    if (!hasLone) return s
    const out = []
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i)
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
        if (next >= 0xdc00 && next <= 0xdfff) {
          out.push(s[i], s[i + 1])
          i += 1
        } else {
          out.push('\uFFFD')
        }
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        out.push('\uFFFD')
      } else {
        out.push(s[i])
      }
    }
    return out.join('')
  }

  function formEncode(str) {
    const bytes = encodeUtf8Bytes(str)
    const out = []
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]
      if (b === 0x20) {
        out.push('+')
      } else if (
        b === 0x2a || b === 0x2d || b === 0x2e || b === 0x5f ||
        (b >= 0x30 && b <= 0x39) ||
        (b >= 0x41 && b <= 0x5a) ||
        (b >= 0x61 && b <= 0x7a)
      ) {
        out.push(_StringFromCharCode(b))
      } else {
        out.push(percentByte(b))
      }
    }
    return out.join('')
  }

  function formDecode(str) {
    return percentDecodeString(str.replace(/\+/g, ' '))
  }

  function parseQueryPairs(query) {
    const list = []
    if (!query) return list
    const raw = query.startsWith('?') ? query.slice(1) : query
    if (!raw) return list
    const parts = raw.split('&')
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]
      if (part === '') continue
      const eq = part.indexOf('=')
      if (eq === -1) {
        list.push([formDecode(part), ''])
      } else {
        list.push([formDecode(part.slice(0, eq)), formDecode(part.slice(eq + 1))])
      }
    }
    return list
  }

  function getSpState(self) {
    const st = spState.get(self)
    if (!st) throw new TypeError('Illegal invocation')
    return st
  }

  function getUrlState(self) {
    const st = urlState.get(self)
    if (!st) throw new TypeError('Illegal invocation')
    return st
  }

  function serializeSearchParams(st) {
    if ((st.taintedKeys || st.taintedValues) && taintSentinel !== null) return taintSentinel
    const out = []
    for (let i = 0; i < st.list.length; i++) {
      out.push(formEncode(st.list[i][0]) + '=' + formEncode(st.list[i][1]))
    }
    return out.join('&')
  }

  function syncSpToUrl(st) {
    if (st.urlSt) {
      if (st.taintedKeys || st.taintedValues) {
        st.urlSt.tainted = true
        return
      }
      const s = serializeSearchParams(st)
      st.urlSt.query = s ? s : null
    }
  }

  class URLSearchParams {
    constructor(init = '') {
      const st = {
        list: [],
        urlSt: null,
        taintedKeys: false,
        taintedValues: false,
      }
      spState.set(this, st)
      if (init === undefined || init === null || init === '') return
      if (spState.has(init)) {
        const src = spState.get(init)
        st.taintedKeys = src.taintedKeys
        st.taintedValues = src.taintedValues
        for (let i = 0; i < src.list.length; i++) {
          st.list.push([src.list[i][0], src.list[i][1]])
        }
      } else if (isTaintedInput(init)) {
        st.taintedKeys = true
        st.taintedValues = true
        return
      } else if (typeof init === 'string') {
        st.list = parseQueryPairs(init)
      } else if (typeof init === 'object' && typeof init[_SymbolIterator] === 'function') {
        for (const pair of init) {
          if (isTaintedInput(pair)) {
            st.taintedKeys = true
            st.taintedValues = true
            continue
          }
          if (pair === null || typeof pair !== 'object' || typeof pair[_SymbolIterator] !== 'function') {
            throw new TypeError('URLSearchParams iterable entry must be a [name, value] sequence.')
          }
          const items = Array.from(pair)
          if (items.length !== 2) {
            throw new TypeError('URLSearchParams iterable entry must have exactly 2 elements.')
          }
          const kCoerced = coerceDryString(items[0])
          if (kCoerced.tainted) {
            st.taintedKeys = true
            st.taintedValues = true
            continue
          }
          const vCoerced = coerceDryString(items[1])
          if (vCoerced.tainted) {
            st.taintedValues = true
            st.list.push([toUSVString(kCoerced.value), makeTainted()])
          } else {
            st.list.push([toUSVString(kCoerced.value), toUSVString(vCoerced.value)])
          }
        }
      } else if (typeof init === 'object') {
        const keys = _ObjectKeys(init)
        const dedup = new _Map()
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]
          const val = init[k]
          if (isTaintedInput(k)) {
            st.taintedKeys = true
            st.taintedValues = true
            continue
          }
          const normKey = toUSVString(k)
          const vCoerced = coerceDryString(val)
          if (vCoerced.tainted) {
            st.taintedValues = true
            dedup.set(normKey, makeTainted())
          } else {
            dedup.set(normKey, toUSVString(vCoerced.value))
          }
        }
        dedup.forEach((v, k) => { st.list.push([k, v]) })
      } else {
        const coerced = coerceDryString(init)
        if (coerced.tainted) {
          st.taintedKeys = true
          st.taintedValues = true
          return
        }
        st.list = parseQueryPairs(coerced.value)
      }
    }
    get size() {
      const st = getSpState(this)
      return st.taintedKeys && makeTainted ? makeTainted() : st.list.length
    }
    append(name, value) {
      const st = getSpState(this)
      if (arguments.length < 2) throw new TypeError("Failed to execute 'append' on 'URLSearchParams': 2 arguments required.")
      const kCoerced = coerceDryString(name)
      if (kCoerced.tainted) {
        st.taintedKeys = true
        st.taintedValues = true
        syncSpToUrl(st)
        return
      }
      const vCoerced = coerceDryString(value)
      if (vCoerced.tainted) {
        st.taintedValues = true
        st.list.push([toUSVString(kCoerced.value), makeTainted()])
        syncSpToUrl(st)
        return
      }
      st.list.push([toUSVString(kCoerced.value), toUSVString(vCoerced.value)])
      syncSpToUrl(st)
    }
    delete(name, value) {
      const st = getSpState(this)
      if (arguments.length < 1) throw new TypeError("Failed to execute 'delete' on 'URLSearchParams': 1 argument required.")
      const kCoerced = coerceDryString(name)
      if (kCoerced.tainted) {
        st.list = []
        st.taintedKeys = true
        st.taintedValues = true
        syncSpToUrl(st)
        return
      }
      const k = toUSVString(kCoerced.value)
      const hasVal = value !== undefined
      const vCoerced = hasVal ? coerceDryString(value) : { tainted: false, value: '' }
      if (hasVal && vCoerced.tainted) {
        const hadKey = st.list.some(entry => entry[0] === k)
        if (!hadKey) {
          syncSpToUrl(st)
          return
        }
        st.list = st.list.filter(entry => entry[0] !== k)
        st.taintedKeys = true
        st.taintedValues = true
        syncSpToUrl(st)
        return
      }
      const v = hasVal ? toUSVString(vCoerced.value) : ''
      const next = []
      for (let i = 0; i < st.list.length; i++) {
        const entry = st.list[i]
        if (entry[0] === k && (!hasVal || (!isTaintedValue || !isTaintedValue(entry[1])) && entry[1] === v)) continue
        next.push(entry)
      }
      st.list = next
      syncSpToUrl(st)
    }
    get(name) {
      const st = getSpState(this)
      if (arguments.length < 1) throw new TypeError("Failed to execute 'get' on 'URLSearchParams': 1 argument required.")
      const kCoerced = coerceDryString(name)
      if (kCoerced.tainted) return makeTainted()
      const k = toUSVString(kCoerced.value)
      for (let i = 0; i < st.list.length; i++) {
        if (st.list[i][0] === k) return st.list[i][1]
      }
      return st.taintedKeys && makeTainted ? makeTainted() : null
    }
    getAll(name) {
      const st = getSpState(this)
      if (arguments.length < 1) throw new TypeError("Failed to execute 'getAll' on 'URLSearchParams': 1 argument required.")
      const kCoerced = coerceDryString(name)
      if (kCoerced.tainted) return [makeTainted()]
      const k = toUSVString(kCoerced.value)
      const out = []
      for (let i = 0; i < st.list.length; i++) {
        if (st.list[i][0] === k) out.push(st.list[i][1])
      }
      if (out.length === 0 && st.taintedKeys && makeTainted) return [makeTainted()]
      return out
    }
    has(name, value) {
      const st = getSpState(this)
      if (arguments.length < 1) throw new TypeError("Failed to execute 'has' on 'URLSearchParams': 1 argument required.")
      const kCoerced = coerceDryString(name)
      if (kCoerced.tainted) return true
      const k = toUSVString(kCoerced.value)
      const hasVal = value !== undefined
      const vCoerced = hasVal ? coerceDryString(value) : { tainted: false, value: '' }
      const valTainted = hasVal && vCoerced.tainted
      const v = hasVal && !valTainted ? toUSVString(vCoerced.value) : ''
      for (let i = 0; i < st.list.length; i++) {
        if (st.list[i][0] === k) {
          if (!hasVal || valTainted) return true
          if (isTaintedValue && isTaintedValue(st.list[i][1])) return true
          if (st.list[i][1] === v) return true
        }
      }
      return st.taintedKeys ? true : false
    }
    set(name, value) {
      const st = getSpState(this)
      if (arguments.length < 2) throw new TypeError("Failed to execute 'set' on 'URLSearchParams': 2 arguments required.")
      const kCoerced = coerceDryString(name)
      if (kCoerced.tainted) {
        st.taintedKeys = true
        st.taintedValues = true
        // A dynamic key may overwrite any existing entry's value at runtime.
        for (let i = 0; i < st.list.length; i++) {
          st.list[i][1] = makeTainted()
        }
        syncSpToUrl(st)
        return
      }
      const k = toUSVString(kCoerced.value)
      const vCoerced = coerceDryString(value)
      if (vCoerced.tainted) st.taintedValues = true
      const v = vCoerced.tainted ? makeTainted() : toUSVString(vCoerced.value)
      let replaced = false
      const next = []
      for (let i = 0; i < st.list.length; i++) {
        const entry = st.list[i]
        if (entry[0] === k) {
          if (!replaced) {
            next.push([k, v])
            replaced = true
          }
        } else {
          next.push(entry)
        }
      }
      if (!replaced) next.push([k, v])
      st.list = next
      syncSpToUrl(st)
    }
    sort() {
      const st = getSpState(this)
      st.list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      syncSpToUrl(st)
    }
    forEach(callback, thisArg) {
      const st = getSpState(this)
      if (typeof callback !== 'function') throw new TypeError('Callback must be a function.')
      for (let i = 0; i < st.list.length; i++) {
        callback.call(thisArg, st.list[i][1], st.list[i][0], this)
      }
      if (st.taintedKeys && makeTainted) {
        callback.call(thisArg, makeTainted(), makeTainted(), this)
      }
    }
    *entries() {
      const st = getSpState(this)
      for (let i = 0; i < st.list.length; i++) yield [st.list[i][0], st.list[i][1]]
      if (st.taintedKeys && makeTainted) {
        yield [makeTainted(), makeTainted()]
      }
    }
    *keys() {
      const st = getSpState(this)
      for (let i = 0; i < st.list.length; i++) yield st.list[i][0]
      if (st.taintedKeys && makeTainted) {
        yield makeTainted()
      }
    }
    *values() {
      const st = getSpState(this)
      for (let i = 0; i < st.list.length; i++) yield st.list[i][1]
      if (st.taintedKeys && makeTainted) {
        yield makeTainted()
      }
    }
    toString() {
      return serializeSearchParams(getSpState(this))
    }
  }
  URLSearchParams.prototype[_SymbolIterator] = URLSearchParams.prototype.entries
  _ObjectDefineProperty(URLSearchParams.prototype, _SymbolToStringTag, { value: 'URLSearchParams', configurable: true })

  const SPECIAL_PORTS = {
    'http:': '80',
    'https:': '443',
    'ws:': '80',
    'wss:': '443',
    'ftp:': '21',
    'file:': null,
  }
  const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*$/
  const FULL_SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):([\s\S]*)$/
  const WIN_DRIVE_SEG_RE = /^[A-Za-z][:|]$/
  const NORM_WIN_DRIVE_RE = /^[A-Za-z]:$/

  function isSpecialProtocol(protocol) {
    return Object.hasOwn(SPECIAL_PORTS, protocol)
  }

  function keepUserinfoByte(b) {
    return b > 0x20 && b < 0x7f && b !== 0x22 && b !== 0x23 && b !== 0x2f && b !== 0x3a &&
      b !== 0x3b && b !== 0x3c && b !== 0x3d && b !== 0x3e && b !== 0x3f && b !== 0x40 &&
      b !== 0x5b && b !== 0x5c && b !== 0x5d && b !== 0x5e && b !== 0x60 && b !== 0x7b &&
      b !== 0x7c && b !== 0x7d
  }
  function keepPathByte(b) {
    return b > 0x20 && b < 0x7f && b !== 0x22 && b !== 0x23 && b !== 0x3c && b !== 0x3e &&
      b !== 0x3f && b !== 0x60 && b !== 0x7b && b !== 0x7d
  }
  function keepQueryByte(b, special) {
    return b > 0x20 && b < 0x7f && b !== 0x22 && b !== 0x23 && b !== 0x3c && b !== 0x3e && (!special || b !== 0x27)
  }
  function keepHashByte(b) {
    return b > 0x1f && b < 0x7f && b !== 0x20 && b !== 0x22 && b !== 0x3c && b !== 0x3e && b !== 0x60
  }

  function isSingleDotSegment(seg) {
    return seg === '.' || seg.toLowerCase() === '%2e'
  }
  function isDoubleDotSegment(seg) {
    const low = seg.toLowerCase()
    return low === '..' || low === '.%2e' || low === '%2e.' || low === '%2e%2e'
  }

  function normalizePathSegments(rawPath, forceLeadingSlash, isFileScheme = false) {
    if (!rawPath) return forceLeadingSlash ? '/' : ''
    const hasLeading = rawPath.startsWith('/')
    const input = hasLeading ? rawPath.slice(1) : rawPath
    const parts = input.split('/')
    const stack = []
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i]
      if (isDoubleDotSegment(seg)) {
        if (stack.length > 0 && !(isFileScheme && stack.length === 1 && NORM_WIN_DRIVE_RE.test(stack[0]))) {
          stack.pop()
        }
        if (i === parts.length - 1) stack.push('')
      } else if (isSingleDotSegment(seg)) {
        if (i === parts.length - 1) stack.push('')
      } else if (isFileScheme && stack.length === 0 && WIN_DRIVE_SEG_RE.test(seg)) {
        stack.push(seg[0] + ':')
      } else {
        stack.push(percentEncodeBytes(seg, keepPathByte))
      }
    }
    const joined = stack.join('/')
    return (hasLeading || forceLeadingSlash) ? '/' + joined : joined
  }

  function extractWindowsDrivePrefix(pathname) {
    const m = /^\/([A-Za-z]:)(?:\/|$)/.exec(pathname)
    return m ? m[1] : null
  }

  function parseAuthority(rawAuth, protocol) {
    const special = isSpecialProtocol(protocol)
    let userinfo = ''
    let hostPort = rawAuth
    const atIdx = rawAuth.lastIndexOf('@')
    if (atIdx !== -1) {
      userinfo = rawAuth.slice(0, atIdx)
      hostPort = rawAuth.slice(atIdx + 1)
    }
    let username = ''
    let password = ''
    if (userinfo) {
      const colonIdx = userinfo.indexOf(':')
      if (colonIdx === -1) {
        username = percentEncodeBytes(userinfo, keepUserinfoByte)
      } else {
        username = percentEncodeBytes(userinfo.slice(0, colonIdx), keepUserinfoByte)
        password = percentEncodeBytes(userinfo.slice(colonIdx + 1), keepUserinfoByte)
      }
    }

    let hostname = ''
    let port = ''
    let hasPort = false
    if (hostPort.startsWith('[')) {
      const closeIdx = hostPort.indexOf(']')
      if (closeIdx === -1) throw new TypeError('Invalid URL')
      const ipv6Body = hostPort.slice(1, closeIdx)
      hostname = parseAndSerializeIpv6(ipv6Body)
      const rest = hostPort.slice(closeIdx + 1)
      if (rest.length > 0) {
        if (!rest.startsWith(':')) throw new TypeError('Invalid URL')
        port = rest.slice(1)
        hasPort = port.length > 0
      }
    } else {
      const colonIdx = hostPort.lastIndexOf(':')
      if (colonIdx !== -1) {
        hostname = hostPort.slice(0, colonIdx)
        port = hostPort.slice(colonIdx + 1)
        hasPort = port.length > 0
      } else {
        hostname = hostPort
      }
      if (special && protocol !== 'file:' && hostname.length === 0) {
        throw new TypeError('Invalid URL')
      }
      if (special) {
        hostname = hostname.length === 0 ? '' : domainToAscii(hostname)
      } else {
        if (/[\u0000\t\n\r #/:<>?@[\\\]^|]/.test(hostname)) {
          throw new TypeError('Invalid URL')
        }
        hostname = percentEncodeBytes(hostname, b => b > 0x1f && b < 0x7f)
      }
    }

    if (hasPort && port.length > 0) {
      if (!/^\d+$/.test(port)) throw new TypeError('Invalid URL')
      const portNum = Number(port)
      if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) {
        throw new TypeError('Invalid URL')
      }
      const normPort = String(portNum)
      port = SPECIAL_PORTS[protocol] === normPort ? '' : normPort
    }
    if (protocol === 'file:') port = ''
    return { username, password, hostname, port, hasPort }
  }

  function parseUrlRecord(rawInput, baseRecord, allowScheme = true, fromSameSchemeRelative = false) {
    const trimmed = fromSameSchemeRelative
      ? String(rawInput)
      : String(rawInput).replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').replace(/[\t\n\r]/g, '')
    const schemeMatch = allowScheme ? FULL_SCHEME_RE.exec(trimmed) : null
    let protocol = ''
    let rest = ''
    let hasAuthority = false
    let username = ''
    let password = ''
    let hostname = ''
    let port = ''
    let pathname = ''
    let query = null
    let fragment = null

    if (schemeMatch) {
      protocol = schemeMatch[1].toLowerCase() + ':'
      rest = schemeMatch[2]
      const special = isSpecialProtocol(protocol)
      let rawHash = null
      let rawQuery = null
      const hashIdx = rest.indexOf('#')
      if (hashIdx !== -1) {
        rawHash = rest.slice(hashIdx + 1)
        fragment = percentEncodeBytes(rawHash, keepHashByte)
        rest = rest.slice(0, hashIdx)
      }
      const queryIdx = rest.indexOf('?')
      if (queryIdx !== -1) {
        rawQuery = rest.slice(queryIdx + 1)
        query = percentEncodeBytes(rawQuery, b => keepQueryByte(b, special))
        rest = rest.slice(0, queryIdx)
      }
      if (special && protocol !== 'file:') {
        rest = rest.replace(/\\/g, '/')
        if (rest.startsWith('//')) {
          rest = rest.replace(/^\/+/, '')
        } else if (baseRecord && baseRecord.protocol === protocol) {
          // Special relative URL with the same scheme as base (e.g. "http:foo:bar" or
          // "https: //evil.com/x"): disable scheme re-parsing, C0/space trimming, and '//'
          // authority switching so it stays strictly relative to baseRecord.
          const relSuffix = (rawQuery !== null ? '?' + rawQuery : '') + (rawHash !== null ? '#' + rawHash : '')
          return parseUrlRecord(rest + relSuffix, baseRecord, false, true)
        } else {
          rest = rest.replace(/^\/+/, '')
        }
        hasAuthority = true
        const slashIdx = rest.indexOf('/')
        const authPart = slashIdx === -1 ? rest : rest.slice(0, slashIdx)
        const pathPart = slashIdx === -1 ? '/' : rest.slice(slashIdx)
        const auth = parseAuthority(authPart, protocol)
        username = auth.username
        password = auth.password
        hostname = auth.hostname
        port = auth.port
        pathname = normalizePathSegments(pathPart, true, false)
      } else if (protocol === 'file:') {
        rest = rest.replace(/\\/g, '/')
        hasAuthority = true
        if (rest.startsWith('//')) {
          rest = rest.slice(2)
          const slashIdx = rest.indexOf('/')
          const authPart = slashIdx === -1 ? rest : rest.slice(0, slashIdx)
          const pathPart = slashIdx === -1 ? '/' : rest.slice(slashIdx)
          if (WIN_DRIVE_SEG_RE.test(authPart)) {
            pathname = normalizePathSegments('/' + authPart + pathPart, true, true)
          } else {
            const auth = parseAuthority(authPart, protocol)
            hostname = auth.hostname === 'localhost' ? '' : auth.hostname
            pathname = normalizePathSegments(pathPart, true, true)
          }
        } else if (baseRecord && baseRecord.protocol === 'file:') {
          const firstSeg = rest.split('/')[0]
          if (WIN_DRIVE_SEG_RE.test(firstSeg)) {
            pathname = normalizePathSegments('/' + rest, true, true)
          } else {
            const relSuffix = (rawQuery !== null ? '?' + rawQuery : '') + (rawHash !== null ? '#' + rawHash : '')
            return parseUrlRecord(rest + relSuffix, baseRecord, false, true)
          }
        } else {
          pathname = normalizePathSegments(rest || '/', true, true)
        }
      } else if (rest.startsWith('//')) {
        hasAuthority = true
        rest = rest.slice(2)
        const slashIdx = rest.indexOf('/')
        const authPart = slashIdx === -1 ? rest : rest.slice(0, slashIdx)
        const pathPart = slashIdx === -1 ? '' : rest.slice(slashIdx)
        const auth = parseAuthority(authPart, protocol)
        username = auth.username
        password = auth.password
        hostname = auth.hostname
        port = auth.port
        pathname = pathPart ? normalizePathSegments(pathPart, true, false) : ''
      } else if (rest.startsWith('/')) {
        pathname = normalizePathSegments(rest, true, false)
      } else {
        pathname = percentEncodeBytes(rest, b => b > 0x1f && b < 0x7f)
        return { protocol, hasAuthority, hasOpaquePath: true, username, password, hostname, port, pathname, query, fragment }
      }
      return { protocol, hasAuthority, hasOpaquePath: false, username, password, hostname, port, pathname, query, fragment }
    }

    if (!baseRecord) {
      throw new TypeError('Invalid URL')
    }
    if (baseRecord.hasOpaquePath && !trimmed.startsWith('#') && trimmed !== '') {
      throw new TypeError('Invalid URL')
    }

    protocol = baseRecord.protocol
    const special = isSpecialProtocol(protocol)
    const isFile = protocol === 'file:'
    rest = trimmed

    // Extract raw #fragment and ?query BEFORE converting '\\' to '/' on special schemes,
    // per WHATWG URL Standard §4.3 so backslashes in query/hash are never rewritten.
    let rawHash = null
    const hashIdx = rest.indexOf('#')
    if (hashIdx !== -1) {
      rawHash = rest.slice(hashIdx + 1)
      fragment = percentEncodeBytes(rawHash, keepHashByte)
      rest = rest.slice(0, hashIdx)
    }

    if (rest === '') {
      return {
        protocol: baseRecord.protocol,
        hasAuthority: baseRecord.hasAuthority,
        hasOpaquePath: baseRecord.hasOpaquePath,
        username: baseRecord.username,
        password: baseRecord.password,
        hostname: baseRecord.hostname,
        port: baseRecord.port,
        pathname: baseRecord.pathname,
        query: baseRecord.query,
        fragment,
      }
    }

    let rawQuery = null
    const queryIdx = rest.indexOf('?')
    if (queryIdx !== -1) {
      rawQuery = rest.slice(queryIdx + 1)
      rest = rest.slice(0, queryIdx)
    }

    const normPrefix = special ? rest.replace(/\\/g, '/') : rest

    if (!fromSameSchemeRelative && normPrefix.startsWith('//')) {
      const suffix = (rawQuery !== null ? '?' + rawQuery : '') + (rawHash !== null ? '#' + rawHash : '')
      return parseUrlRecord(protocol + normPrefix + suffix, null, true, false)
    }

    if (rawQuery !== null) {
      query = percentEncodeBytes(rawQuery, b => keepQueryByte(b, special))
    }

    hasAuthority = baseRecord.hasAuthority
    username = baseRecord.username
    password = baseRecord.password
    hostname = baseRecord.hostname
    port = baseRecord.port

    if (normPrefix === '') {
      pathname = baseRecord.pathname
    } else if (normPrefix.startsWith('/')) {
      if (isFile) {
        const baseDrive = extractWindowsDrivePrefix(baseRecord.pathname)
        if (baseDrive && !/^\/[A-Za-z][:|](?:\/|$)/.test(normPrefix)) {
          pathname = normalizePathSegments('/' + baseDrive + normPrefix, true, true)
        } else {
          pathname = normalizePathSegments(normPrefix, true, true)
        }
      } else {
        pathname = normalizePathSegments(normPrefix, true, false)
      }
    } else {
      const basePath = baseRecord.pathname || '/'
      const lastSlash = basePath.lastIndexOf('/')
      const baseDir = lastSlash >= 0 ? basePath.slice(0, lastSlash + 1) : '/'
      pathname = normalizePathSegments(baseDir + normPrefix, true, isFile)
    }

    return { protocol, hasAuthority, hasOpaquePath: false, username, password, hostname, port, pathname, query, fragment }
  }

  function isTaintedUrlInput(v) {
    return isTaintedInput(v)
  }

  function applyUrlRecord(st, rec) {
    st.protocol = rec.protocol
    st.hasAuthority = rec.hasAuthority
    st.hasOpaquePath = Boolean(rec.hasOpaquePath)
    st.username = rec.username
    st.password = rec.password
    st.hostname = rec.hostname
    st.port = rec.port
    st.pathname = rec.pathname
    st.query = rec.query
    st.fragment = rec.fragment
    if (st.searchParams) {
      const spSt = spState.get(st.searchParams)
      if (spSt) {
        spSt.taintedKeys = false
        spSt.taintedValues = false
        spSt.list = parseQueryPairs(st.query ?? '')
      }
    }
  }

  function urlStateToRecord(st) {
    return {
      protocol: st.protocol,
      hasAuthority: st.hasAuthority,
      hasOpaquePath: st.hasOpaquePath,
      username: st.username,
      password: st.password,
      hostname: st.hostname,
      port: st.port,
      pathname: st.pathname,
      query: st.query,
      fragment: st.fragment,
    }
  }

  class URL {
    constructor(input, base) {
      if (arguments.length === 0) {
        throw new TypeError("Failed to construct 'URL': 1 argument required, but only 0 present.")
      }
      if (isTaintedUrlInput(input) || (base !== undefined && isTaintedUrlInput(base))) {
        return makeTainted()
      }
      let baseRecord = null
      if (base !== undefined) {
        if (urlState.has(base)) {
          baseRecord = urlStateToRecord(urlState.get(base))
        } else {
          const baseCoerced = coerceDryString(base)
          if (baseCoerced.tainted) return makeTainted()
          baseRecord = parseUrlRecord(baseCoerced.value, null, true, false)
        }
      }
      const inCoerced = coerceDryString(input)
      if (inCoerced.tainted) return makeTainted()
      const rec = parseUrlRecord(inCoerced.value, baseRecord, true, false)
      const st = {
        tainted: false,
        protocol: '',
        hasAuthority: false,
        hasOpaquePath: false,
        username: '',
        password: '',
        hostname: '',
        port: '',
        pathname: '',
        query: null,
        fragment: null,
        searchParams: null,
      }
      urlState.set(this, st)
      applyUrlRecord(st, rec)
      const sp = new URLSearchParams(st.query ?? '')
      spState.get(sp).urlSt = st
      st.searchParams = sp
    }
    get href() {
      const st = getUrlState(this)
      if (st.tainted && makeTainted) return makeTainted()
      let out = st.protocol
      if (st.hasAuthority) {
        out += '//'
        if (st.username || st.password) {
          out += st.username
          if (st.password) out += ':' + st.password
          out += '@'
        }
        out += st.port ? st.hostname + ':' + st.port : st.hostname
      }
      out += st.pathname
      if (st.query !== null) out += '?' + st.query
      if (st.fragment !== null) out += '#' + st.fragment
      return out
    }
    set href(val) {
      const st = getUrlState(this)
      const coerced = coerceDryString(val)
      if (coerced.tainted) {
        st.tainted = true
        const spSt = st.searchParams ? spState.get(st.searchParams) : null
        if (spSt) {
          spSt.list = []
          spSt.taintedKeys = true
          spSt.taintedValues = true
        }
        return
      }
      const rec = parseUrlRecord(coerced.value, null, true, false)
      st.tainted = false
      applyUrlRecord(st, rec)
    }
    get origin() {
      const st = getUrlState(this)
      if (st.tainted && makeTainted) return makeTainted()
      if (
        st.protocol === 'http:' ||
        st.protocol === 'https:' ||
        st.protocol === 'ws:' ||
        st.protocol === 'wss:' ||
        st.protocol === 'ftp:'
      ) {
        const host = st.port ? st.hostname + ':' + st.port : st.hostname
        return st.protocol + '//' + host
      }
      return 'null'
    }
    get protocol() {
      const st = getUrlState(this)
      return st.tainted && makeTainted ? makeTainted() : st.protocol
    }
    set protocol(val) {
      const st = getUrlState(this)
      const coerced = coerceDryString(val)
      if (coerced.tainted) {
        st.tainted = true
        return
      }
      const str = coerced.value
      const colonIdx = str.indexOf(':')
      const raw = (colonIdx === -1 ? str : str.slice(0, colonIdx)).toLowerCase()
      if (!SCHEME_RE.test(raw)) return
      const next = raw + ':'
      if (isSpecialProtocol(st.protocol) !== isSpecialProtocol(next)) return
      if (next === 'file:' && (st.username || st.password || st.port)) return
      if (st.protocol === 'file:' && next !== 'file:' && st.hostname === '') return
      st.protocol = next
      if (SPECIAL_PORTS[next] && st.port === SPECIAL_PORTS[next]) st.port = ''
      if (next === 'file:') st.port = ''
    }
    get username() {
      const st = getUrlState(this)
      return st.tainted && makeTainted ? makeTainted() : st.username
    }
    set username(val) {
      const st = getUrlState(this)
      const coerced = coerceDryString(val)
      if (coerced.tainted) {
        st.tainted = true
        return
      }
      if (!st.hasAuthority || st.protocol === 'file:') return
      st.username = percentEncodeBytes(coerced.value, keepUserinfoByte)
    }
    get password() {
      const st = getUrlState(this)
      return st.tainted && makeTainted ? makeTainted() : st.password
    }
    set password(val) {
      const st = getUrlState(this)
      const coerced = coerceDryString(val)
      if (coerced.tainted) {
        st.tainted = true
        return
      }
      if (!st.hasAuthority || st.protocol === 'file:') return
      st.password = percentEncodeBytes(coerced.value, keepUserinfoByte)
    }
    get host() {
      const st = getUrlState(this)
      if (st.tainted && makeTainted) return makeTainted()
      return st.port ? st.hostname + ':' + st.port : st.hostname
    }
    set host(val) {
      const st = getUrlState(this)
      const coerced = coerceDryString(val)
      if (coerced.tainted) {
        st.tainted = true
        return
      }
      if (!st.hasAuthority) return
      const delimRe = isSpecialProtocol(st.protocol) ? /[/?#\\]/ : /[/?#]/
      const delimIdx = coerced.value.search(delimRe)
      const str = delimIdx === -1 ? coerced.value : coerced.value.slice(0, delimIdx)
      if (str.includes('@')) return
      try {
        const auth = parseAuthority(str, st.protocol)
        st.hostname = auth.hostname
        if (auth.hasPort) st.port = auth.port
      } catch {
        // WHATWG URL setters ignore invalid host assignments.
      }
    }
    get hostname() {
      const st = getUrlState(this)
      return st.tainted && makeTainted ? makeTainted() : st.hostname
    }
    set hostname(val) {
      const st = getUrlState(this)
      const coerced = coerceDryString(val)
      if (coerced.tainted) {
        st.tainted = true
        return
      }
      if (!st.hasAuthority) return
      const str = coerced.value
      if (str.includes('@') || (!str.startsWith('[') && str.includes(':'))) return
      try {
        const auth = parseAuthority(str, st.protocol)
        st.hostname = auth.hostname
      } catch {
        // Ignore invalid hostname assignments.
      }
    }
    get port() {
      const st = getUrlState(this)
      return st.tainted && makeTainted ? makeTainted() : st.port
    }
    set port(val) {
      const st = getUrlState(this)
      const coerced = coerceDryString(val)
      if (coerced.tainted) {
        st.tainted = true
        return
      }
      if (!st.hasAuthority || st.protocol === 'file:') return
      const str = coerced.value.trim()
      if (str === '') {
        st.port = ''
        return
      }
      const m = /^(\d+)/.exec(str)
      if (!m) return
      const portNum = Number(m[1])
      if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) return
      const normPort = String(portNum)
      st.port = SPECIAL_PORTS[st.protocol] === normPort ? '' : normPort
    }
    get pathname() {
      const st = getUrlState(this)
      return st.tainted && makeTainted ? makeTainted() : st.pathname
    }
    set pathname(val) {
      const st = getUrlState(this)
      const coerced = coerceDryString(val)
      if (coerced.tainted) {
        st.tainted = true
        return
      }
      if (st.hasOpaquePath) return
      const str = coerced.value
      const special = isSpecialProtocol(st.protocol)
      const isFile = st.protocol === 'file:'
      st.pathname = normalizePathSegments(special ? str.replace(/\\/g, '/') : str, true, isFile)
    }
    get search() {
      const st = getUrlState(this)
      if (st.tainted && makeTainted) return makeTainted()
      return st.query ? '?' + st.query : ''
    }
    set search(val) {
      const st = getUrlState(this)
      const srcSpSt = val !== null && typeof val === 'object' ? spState.get(val) : null
      if (srcSpSt && (srcSpSt.taintedKeys || srcSpSt.taintedValues)) {
        st.tainted = true
        const spSt = st.searchParams ? spState.get(st.searchParams) : null
        if (spSt) {
          spSt.list = srcSpSt.list.map(entry => [entry[0], entry[1]])
          spSt.taintedKeys = srcSpSt.taintedKeys
          spSt.taintedValues = srcSpSt.taintedValues
        }
        return
      }
      const coerced = coerceDryString(val)
      if (coerced.tainted) {
        st.tainted = true
        const spSt = st.searchParams ? spState.get(st.searchParams) : null
        if (spSt) {
          spSt.list = []
          spSt.taintedKeys = true
          spSt.taintedValues = true
        }
        return
      }
      const str = coerced.value
      if (str === '') {
        st.query = null
      } else {
        const raw = str.startsWith('?') ? str.slice(1) : str
        const special = isSpecialProtocol(st.protocol)
        st.query = percentEncodeBytes(raw, b => keepQueryByte(b, special))
      }
      const spSt = st.searchParams ? spState.get(st.searchParams) : null
      if (spSt) {
        spSt.taintedKeys = false
        spSt.taintedValues = false
        spSt.list = parseQueryPairs(st.query ?? '')
      }
    }
    get searchParams() { return getUrlState(this).searchParams }
    get hash() {
      const st = getUrlState(this)
      if (st.tainted && makeTainted) return makeTainted()
      return st.fragment ? '#' + st.fragment : ''
    }
    set hash(val) {
      const st = getUrlState(this)
      const coerced = coerceDryString(val)
      if (coerced.tainted) {
        st.tainted = true
        return
      }
      const str = coerced.value
      if (str === '') {
        st.fragment = null
      } else {
        const raw = str.startsWith('#') ? str.slice(1) : str
        st.fragment = percentEncodeBytes(raw, keepHashByte)
      }
    }
    toString() {
      const st = getUrlState(this)
      if (st.tainted && taintSentinel !== null) return taintSentinel
      return this.href
    }
    toJSON() {
      const st = getUrlState(this)
      if (st.tainted && taintSentinel !== null) return taintSentinel
      return this.href
    }
    static canParse(input, base) {
      if (isTaintedUrlInput(input) || (base !== undefined && isTaintedUrlInput(base))) {
        return true
      }
      try {
        new URL(input, base)
        return true
      } catch {
        return false
      }
    }
    static parse(input, base) {
      if (isTaintedUrlInput(input) || (base !== undefined && isTaintedUrlInput(base))) {
        return makeTainted()
      }
      try {
        return new URL(input, base)
      } catch {
        return null
      }
    }
  }
  _ObjectDefineProperty(URL.prototype, _SymbolToStringTag, { value: 'URL', configurable: true })

  // ---- structuredClone (HTML Structured Clone Algorithm) ----
  const ERROR_CTORS = {
    Error,
    EvalError,
    RangeError,
    ReferenceError,
    SyntaxError,
    TypeError,
    URIError,
  }
  if (typeof AggregateError === 'function') ERROR_CTORS.AggregateError = AggregateError

  function cloneArrayBuffer(buf, seen) {
    if (seen.has(buf)) return seen.get(buf)
    if (buf.detached) {
      throw makeDomError('DataCloneError', 'Cannot clone a detached ArrayBuffer.')
    }
    const copy = buf.slice(0)
    if (taintedBufferRanges) {
      const ranges = taintedBufferRanges.get(buf)
      if (ranges) {
        taintedBufferRanges.set(copy, ranges.map(r => [r[0], r[1]]))
      }
    }
    seen.set(buf, copy)
    return copy
  }

  function cloneValue(val, seen) {
    if (isTaintedValue && isTaintedValue(val)) return makeTainted()
    if (val === null || val === undefined) return val
    const t = typeof val
    if (t === 'boolean' || t === 'number' || t === 'string' || t === 'bigint') return val
    if (t === 'function' || t === 'symbol') {
      throw makeDomError('DataCloneError', 'Value of type ' + t + ' cannot be cloned.')
    }
    if (seen.has(val)) return seen.get(val)

    if (
      val instanceof _WeakMap ||
      val instanceof WeakSet ||
      val instanceof Promise ||
      val instanceof URL ||
      val instanceof URLSearchParams ||
      val instanceof TextEncoder ||
      val instanceof TextDecoder
    ) {
      throw makeDomError('DataCloneError', 'Object cannot be cloned.')
    }
    if (val instanceof Date) {
      const copy = new Date(_DatePrototype.getTime.call(val))
      seen.set(val, copy)
      return copy
    }
    if (val instanceof RegExp) {
      const copy = new RegExp(val.source, val.flags)
      seen.set(val, copy)
      return copy
    }
    if (val instanceof Boolean) {
      const copy = new Boolean(val.valueOf())
      seen.set(val, copy)
      return copy
    }
    if (val instanceof Number) {
      const copy = new Number(val.valueOf())
      seen.set(val, copy)
      return copy
    }
    if (val instanceof String) {
      const copy = new String(val.valueOf())
      seen.set(val, copy)
      return copy
    }
    if (_BigIntValueOf && val instanceof BigInt) {
      try {
        const copy = Object(_BigIntValueOf.call(val))
        seen.set(val, copy)
        return copy
      } catch {}
    }
    if (val instanceof Symbol) {
      let isBoxedSymbol = false
      try {
        _SymbolValueOf.call(val)
        isBoxedSymbol = true
      } catch {}
      if (isBoxedSymbol) {
        throw makeDomError('DataCloneError', 'Symbol wrapper cannot be cloned.')
      }
    }
    if (val instanceof ArrayBuffer) {
      return cloneArrayBuffer(val, seen)
    }
    if (_ArrayBufferIsView(val)) {
      const clonedBuf = cloneArrayBuffer(val.buffer, seen)
      let copy
      if (val instanceof DataView) {
        copy = new DataView(clonedBuf, val.byteOffset, val.byteLength)
      } else {
        const tag = _TypedArrayNameGetter ? _TypedArrayNameGetter.call(val) : null
        const Ctor = (tag && Object.hasOwn(INTRINSIC_TYPED_ARRAYS, tag))
          ? INTRINSIC_TYPED_ARRAYS[tag]
          : Uint8Array
        copy = new Ctor(clonedBuf, val.byteOffset, val.length)
      }
      seen.set(val, copy)
      return copy
    }
    if (val instanceof _Map) {
      const copy = new _Map()
      seen.set(val, copy)
      _MapPrototype.forEach.call(val, (v, k) => {
        copy.set(cloneValue(k, seen), cloneValue(v, seen))
      })
      return copy
    }
    if (val instanceof _Set) {
      const copy = new _Set()
      seen.set(val, copy)
      _SetPrototype.forEach.call(val, v => {
        copy.add(cloneValue(v, seen))
      })
      return copy
    }
    if (val instanceof Error) {
      const Ctor = Object.hasOwn(ERROR_CTORS, val.name) ? ERROR_CTORS[val.name] : Error
      const msg = typeof val.message === 'string' ? val.message : ''
      const copy = Ctor === ERROR_CTORS.AggregateError && typeof AggregateError === 'function'
        ? new AggregateError([], msg)
        : new Ctor(msg)
      seen.set(val, copy)
      if (Ctor === ERROR_CTORS.AggregateError && typeof AggregateError === 'function') {
        copy.errors = _ArrayIsArray(val.errors) ? val.errors.map(e => cloneValue(e, seen)) : []
      }
      if (typeof val.name === 'string' && val.name !== copy.name) copy.name = val.name
      if (typeof val.stack === 'string') copy.stack = val.stack
      if ('cause' in val) {
        _ObjectDefineProperty(copy, 'cause', {
          value: cloneValue(val.cause, seen),
          writable: true,
          enumerable: false,
          configurable: true,
        })
      }
      return copy
    }
    if (_ArrayIsArray(val)) {
      const copy = new Array(val.length)
      seen.set(val, copy)
      const keys = _ObjectKeys(val)
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]
        _ObjectDefineProperty(copy, k, {
          value: cloneValue(val[k], seen),
          writable: true,
          enumerable: true,
          configurable: true,
        })
      }
      return copy
    }

    const proto = _ObjectGetPrototypeOf(val)
    const copy = proto === null ? _ObjectCreate(null) : {}
    seen.set(val, copy)
    const keys = _ObjectKeys(val)
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      _ObjectDefineProperty(copy, k, {
        value: cloneValue(val[k], seen),
        writable: true,
        enumerable: true,
        configurable: true,
      })
    }
    return copy
  }

  function structuredClone(value, options) {
    if (arguments.length === 0) {
      throw new TypeError("Failed to execute 'structuredClone': 1 argument required, but only 0 present.")
    }
    if (isTaintedValue && isTaintedValue(value)) return makeTainted()
    const seen = new _Map()
    const transferList = []
    if (options !== undefined && options !== null) {
      if (typeof options !== 'object') throw new TypeError('structuredClone options must be an object.')
      if (options.transfer !== undefined) {
        if (typeof options.transfer[_SymbolIterator] !== 'function') {
          throw new TypeError('structuredClone transfer option must be iterable.')
        }
        const seenTransfer = new _Set()
        for (const item of options.transfer) {
          if (!(item instanceof ArrayBuffer)) {
            throw makeDomError('DataCloneError', 'Transferable item must be an ArrayBuffer.')
          }
          if (seenTransfer.has(item)) {
            throw makeDomError('DataCloneError', 'Duplicate ArrayBuffer in transfer list.')
          }
          if (item.detached) {
            throw makeDomError('DataCloneError', 'Cannot transfer a detached ArrayBuffer.')
          }
          seenTransfer.add(item)
          transferList.push(item)
        }
      }
    }
    const result = cloneValue(value, seen)
    for (let i = 0; i < transferList.length; i++) {
      const buf = transferList[i]
      if (!buf.detached && typeof buf.transfer === 'function') {
        buf.transfer(0)
      }
    }
    return result
  }

  const webGlobals = {
    __proto__: null,
    atob,
    btoa,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    structuredClone,
  }
  if (I && I.skipDefine === true) {
    return webGlobals
  }
  for (const name of _ObjectKeys(webGlobals)) {
    _ObjectDefineProperty(globalThis, name, {
      __proto__: null,
      value: webGlobals[name],
      writable: true,
      enumerable: false,
      configurable: true,
    })
  }
  return webGlobals
})`
