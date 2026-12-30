import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { ScriptWorkerPool } from '../src/host/code-mode/sandbox-host.js'
import { dryRunScript } from '../src/host/code-mode/dry-run.js'
import { adaptToolResult } from '../src/host/code-mode/adapters.js'

describe('code-mode guest Web APIs (real sandbox + dry-run parity)', () => {
  const pool = new ScriptWorkerPool()
  after(async () => { await pool.dispose() })

  const run = code => pool.run({ code, bindings: [] }).result

  it('supports URL and URLSearchParams with live sync, relative resolution, and static helpers', async () => {
    const res = await run(`
      const u = new URL('https://user:p%40ss@Example.COM:443/a/b/../c?x=1&y=hello+world#sec')
      u.searchParams.append('z', 'a&b=c')
      u.searchParams.set('x', '2')
      const sameRef = u.searchParams === u.searchParams
      const rel1 = new URL('../d?k=v', u)
      const rel2 = new URL('/root', u)
      const rel3 = new URL('//cdn.test:8080/f.js', u)
      const rel4 = new URL('#next', u)
      const rel5 = new URL('', u)
      const ipv6 = new URL('http://[::1]:80/path')
      const fileUrl = new URL('file:///tmp/my%20file.txt')
      const mailto = new URL('mailto:ops@example.com')

      const sp = new URLSearchParams('?b=2&a=1&a=3')
      sp.sort()
      const hasA3 = sp.has('a', '3')
      const hasA9 = sp.has('a', '9')
      sp.delete('a', '1')
      const afterDel = [...sp]

      const fromPairs = new URLSearchParams([['k', 'v1'], ['k', 'v2']]).toString()
      const fromObj = new URLSearchParams({ q: 'hi there', page: 2 }).toString()

      let invalidThrew = false
      try { new URL('not-a-valid-url') } catch (e) { invalidThrew = e instanceof TypeError }

      let badPairThrew = false
      try { new URLSearchParams([['only_one']]) } catch (e) { badPairThrew = e instanceof TypeError }

      u.search = '?fresh=yes'
      const afterSearchSet = u.searchParams.get('fresh')

      // Same-scheme relative URLs with colons, leading spaces/C0, or backslashes stay on base origin
      const sameSchemeEvil = new URL('http:https://evil.com/x', 'http://trusted.example/a')
      const sameSchemeColon = new URL('http:foo:bar', 'http://trusted.example/a')
      const sameSchemeMany = new URL('http:'.repeat(300) + 'x', 'http://trusted.example/a')
      const sameSchemeSpaceSlash = new URL('https: //evil.com/x', 'https://trusted.example/a')
      const sameSchemeSpaceBackslash = new URL('https: \\\\\\\\evil.com/x', 'https://trusted.example/a')
      const sameSchemeCtrlSlash = new URL('http:\\u0001//evil.com/x', 'http://trusted.example/a')
      const sameSchemeSpaceAdmin = new URL('https: /admin', 'https://trusted.example/a')
      const sameSchemeSpaceQuery = new URL('https: ?a=1', 'https://trusted.example/a')

      // Relative URLs preserve backslashes in ?query and #fragment (WHATWG §4.3)
      const relBackslash = new URL('/api?path=C:\\\\Users\\\\Alice&re=\\\\d+#sec\\\\1', 'https://example.com')
      const sameSchemeBackslash = new URL('https:api?path=C:\\\\Users\\\\Alice#sec\\\\1', 'https://example.com/dir/p')
      const schemeRelSlashBackslash = new URL('/\\\\evil.com/a?x=\\\\1#y\\\\2', 'https://example.com')
      const schemeRelDoubleBackslash = new URL('\\\\\\\\evil.com/a?x=\\\\1#y\\\\2', 'https://example.com')

      // Triple-slash special URLs ignore extra leading slashes (WHATWG §4.3)
      const tripleSlashAbs = new URL('https:///example.com/x')
      const tripleSlashRel = new URL('///example.com/x', 'https://trusted.example/a')

      // WHATWG IPv4 canonicalization + IPv6 validation & RFC 5952 compression
      const ipv4Cases = [
        'http://2130706433/',
        'http://0x7f000001/',
        'http://127.1/',
        'http://127.0.0.1./',
        'http://0177.0.0.1/',
        'http://127.0.0.1../',
      ].map(s => new URL(s).href)
      const ipv4Rejects = ['http://256.0.0.1/', 'http://1.2.3.4.5/'].map(s => {
        try { new URL(s); return 'ok' } catch (e) { return e.name }
      })
      const ipv6Cases = [
        'http://[2001:0db8:0000:0000::1]/',
        'http://[0:0:0:0:0:0:0:1]/',
        'http://[1:0:0:2:0:0:0:3]/',
        'http://[1:0:2:3:4:5:6:7]/',
        'http://[::ffff:127.0.0.1]/',
      ].map(s => new URL(s).href)
      const ipv6Rejects = [
        'http://[1:2:3:4:5:6:7:8:9]/',
        'http://[1::2::3]/',
        'http://[1:2:3]/',
      ].map(s => {
        try { new URL(s); return 'ok' } catch (e) { return e.name }
      })

      // Protocol setter truncates at first ':' and rejects invalid file: transitions
      const protoTrail = new URL('http://x.com/a')
      protoTrail.protocol = 'https:foo'
      const protoCredToFile = new URL('http://user:pass@example.com/')
      protoCredToFile.protocol = 'file:///tmp/x'
      const protoPortToFile = new URL('http://example.com:8080/')
      protoPortToFile.protocol = 'file:///tmp/x'
      const protoEmptyFileToHttp = new URL('file:///tmp/x')
      protoEmptyFileToHttp.protocol = 'http:'

      // Opaque-path URLs ignore pathname assignment; hostless hierarchical custom:/old allows pathname writes;
      // same-scheme relative file: URLs resolve against base
      const mailtoMut = new URL('mailto:a@b.com')
      mailtoMut.pathname = 'c@d.com'
      const customHier = new URL('custom:/old')
      customHier.pathname = '/new'
      const customHierRel = new URL('sub', 'custom:/a/b')
      const fileRelSame = new URL('file:foo', 'file:///a/b')
      const fileRelSlash = new URL('file:/foo', 'file:///C:/a/b')
      const fileRelDrive = new URL('file:C:/foo', 'file:///D:/a/b')
      const fileRelHost = new URL('file:foo', 'file://host/a/b')

      // Internal state must not leak as own properties or JSON serialization fields
      const ownPropsLeak = {
        urlKeys: Object.getOwnPropertyNames(u),
        spJson: JSON.stringify(u.searchParams),
        decJson: JSON.stringify(new TextDecoder()),
      }

      // URLSearchParams USVString surrogate normalization, record dedupe, and sort parity
      const spLone = new URLSearchParams()
      spLone.append('\uD800', '1')
      spLone.append('\uE000', '2')
      spLone.sort()
      const spRecordDedup = new URLSearchParams({ '\uD800': 'first', '\uFFFD': 'last' })
      const spLoneRes = {
        str: spLone.toString(),
        getFffd: spLone.get('\uFFFD'),
        getLone: spLone.get('\uD800'),
        recordDedup: [...spRecordDedup],
        recordGet: spRecordDedup.get('\uFFFD'),
      }

      // Setting URL.host without a port (or trailing ':') preserves existing non-default port; explicit non-empty port updates/clears it
      const hostPort = new URL('https://example.org:8443/data')
      hostPort.host = 'mirror.example'
      const hostKeptPort = hostPort.href
      hostPort.host = 'mirror.example:'
      const hostTrailingColonKeptPort = hostPort.href
      hostPort.host = '[::1]'
      const ipv6KeptPort = hostPort.href
      hostPort.host = 'mirror.example:9000'
      const hostNewPort = hostPort.href
      hostPort.host = 'other.example:8080/ignored?x=1#y'
      const hostDelimTruncated = hostPort.href
      hostPort.host = 'mirror.example:443'
      const hostDefaultPort = hostPort.href

      // Empty query '?' and empty fragment '#' markers survive in href while search/hash getters return ''
      const emptyMarkers = new URL('https://example.org/a?#')
      const emptyMarkerRel = new URL('#next', 'https://example.org/a?')
      const emptyMarkerCleared = new URL('https://example.org/a?#')
      emptyMarkerCleared.search = ''
      emptyMarkerCleared.hash = ''
      const emptyMarkerSet = new URL('https://example.org/a')
      emptyMarkerSet.search = '?'
      emptyMarkerSet.hash = '#'

      // Windows file:///C:/ drive letters survive parent traversal (..) and root-relative resolution
      const winUp = new URL('../../b', 'file:///C:/a/f')
      const winRootRel = new URL('/d/e', 'file:///C:/a/f')
      const winPipe = new URL('file:///C|/a/../b')

      // IDNA / Punycode + fullwidth NFKC + combining NFC + percent-decoded special hostnames + non-special % host
      const idna = new URL('https://bücher.example/path')
      const idnaFullwidth = new URL('https://ｅｘａｍｐｌｅ.com/a')
      const idnaSharpS = new URL('https://straße.example/a')
      const idnaCombining = new URL('https://İ̱.example/')
      const pctHost = new URL('https://%65xample.com/ok')
      const customPctHost = new URL('custom://foo%20bar/baz')

      return {
        href: u.href,
        origin: u.origin,
        protocol: u.protocol,
        username: u.username,
        password: u.password,
        host: u.host,
        hostname: u.hostname,
        port: u.port,
        pathname: u.pathname,
        sameRef,
        rel1: rel1.href,
        rel2: rel2.href,
        rel3: rel3.href,
        rel4: rel4.href,
        rel5: rel5.href,
        ipv6: { hostname: ipv6.hostname, port: ipv6.port, host: ipv6.host, origin: ipv6.origin },
        fileUrl: { protocol: fileUrl.protocol, pathname: fileUrl.pathname, origin: fileUrl.origin },
        mailto: { protocol: mailto.protocol, pathname: mailto.pathname, origin: mailto.origin },
        canParseOk: URL.canParse('https://example.com'),
        canParseBad: URL.canParse(':::'),
        parseOk: URL.parse('/x', 'https://example.com/a/b')?.href ?? null,
        parseBad: URL.parse(':::'),
        hasA3,
        hasA9,
        afterDel,
        fromPairs,
        fromObj,
        invalidThrew,
        badPairThrew,
        afterSearchSet,
        sameSchemeEvil: { href: sameSchemeEvil.href, origin: sameSchemeEvil.origin },
        sameSchemeColon: { href: sameSchemeColon.href, origin: sameSchemeColon.origin },
        sameSchemeManyOrigin: sameSchemeMany.origin,
        sameSchemeSpaceSlash: { href: sameSchemeSpaceSlash.href, origin: sameSchemeSpaceSlash.origin },
        sameSchemeSpaceBackslash: sameSchemeSpaceBackslash.href,
        sameSchemeCtrlSlash: sameSchemeCtrlSlash.href,
        sameSchemeSpaceAdmin: sameSchemeSpaceAdmin.href,
        sameSchemeSpaceQuery: sameSchemeSpaceQuery.href,
        relBackslash: { href: relBackslash.href, path: relBackslash.searchParams.get('path'), re: relBackslash.searchParams.get('re') },
        sameSchemeBackslash: sameSchemeBackslash.href,
        schemeRelSlashBackslash: schemeRelSlashBackslash.href,
        schemeRelDoubleBackslash: schemeRelDoubleBackslash.href,
        tripleSlashAbs: tripleSlashAbs.href,
        tripleSlashRel: tripleSlashRel.href,
        ipv4Cases,
        ipv4Rejects,
        ipv6Cases,
        ipv6Rejects,
        protoTrail: protoTrail.href,
        protoCredToFile: protoCredToFile.href,
        protoPortToFile: protoPortToFile.href,
        protoEmptyFileToHttp: protoEmptyFileToHttp.href,
        mailtoMut: mailtoMut.href,
        customHier: customHier.href,
        customHierRel: customHierRel.href,
        fileRelSame: fileRelSame.href,
        fileRelSlash: fileRelSlash.href,
        fileRelDrive: fileRelDrive.href,
        fileRelHost: fileRelHost.href,
        ownPropsLeak,
        spLoneRes,
        hostKeptPort,
        hostTrailingColonKeptPort,
        ipv6KeptPort,
        hostNewPort,
        hostDelimTruncated,
        hostDefaultPort,
        emptyMarkers: { href: emptyMarkers.href, search: emptyMarkers.search, hash: emptyMarkers.hash },
        emptyMarkerRel: emptyMarkerRel.href,
        emptyMarkerCleared: emptyMarkerCleared.href,
        emptyMarkerSet: emptyMarkerSet.href,
        winUp: winUp.href,
        winRootRel: winRootRel.href,
        winPipe: winPipe.href,
        idnaHost: idna.hostname,
        idnaFullwidth: idnaFullwidth.hostname,
        idnaSharpS: idnaSharpS.hostname,
        idnaCombining: idnaCombining.hostname,
        pctHost: pctHost.hostname,
        customPctHost: customPctHost.href,
      }
    `)
    assert.equal(res.status, 'completed', JSON.stringify(res.error))
    // Cross-check key URL invariants directly against Node's native WHATWG URL implementation
    const nativeSameSchemeEvil = new URL('http:https://evil.com/x', 'http://trusted.example/a')
    const nativeSameSchemeSpace = new URL('https: //evil.com/x', 'https://trusted.example/a')
    const nativeRelBackslash = new URL('/api?path=C:\\Users\\Alice&re=\\d+#sec\\1', 'https://example.com')
    const nativeEmptyMarkers = new URL('https://example.org/a?#')
    const nativeWinUp = new URL('../../b', 'file:///C:/a/f')
    const nativeIdna = new URL('https://bücher.example/path')
    const nativeIdnaFw = new URL('https://ｅｘａｍｐｌｅ.com/a')
    const nativeIdnaSharp = new URL('https://straße.example/a')
    const nativeIdnaCombining = new URL('https://İ̱.example/')
    const nativePctHost = new URL('https://%65xample.com/ok')
    const nativeCustomPct = new URL('custom://foo%20bar/baz')
    assert.deepEqual(res.returnValue, {
      href: 'https://user:p%40ss@example.com/a/c?fresh=yes#sec',
      origin: 'https://example.com',
      protocol: 'https:',
      username: 'user',
      password: 'p%40ss',
      host: 'example.com',
      hostname: 'example.com',
      port: '',
      pathname: '/a/c',
      sameRef: true,
      rel1: 'https://user:p%40ss@example.com/d?k=v',
      rel2: 'https://user:p%40ss@example.com/root',
      rel3: 'https://cdn.test:8080/f.js',
      rel4: 'https://user:p%40ss@example.com/a/c?x=2&y=hello+world&z=a%26b%3Dc#next',
      rel5: 'https://user:p%40ss@example.com/a/c?x=2&y=hello+world&z=a%26b%3Dc',
      ipv6: { hostname: '[::1]', port: '', host: '[::1]', origin: 'http://[::1]' },
      fileUrl: { protocol: 'file:', pathname: '/tmp/my%20file.txt', origin: 'null' },
      mailto: { protocol: 'mailto:', pathname: 'ops@example.com', origin: 'null' },
      canParseOk: true,
      canParseBad: false,
      parseOk: 'https://example.com/x',
      parseBad: null,
      hasA3: true,
      hasA9: false,
      afterDel: [['a', '3'], ['b', '2']],
      fromPairs: 'k=v1&k=v2',
      fromObj: 'q=hi+there&page=2',
      invalidThrew: true,
      badPairThrew: true,
      afterSearchSet: 'yes',
      sameSchemeEvil: { href: nativeSameSchemeEvil.href, origin: nativeSameSchemeEvil.origin },
      sameSchemeColon: { href: 'http://trusted.example/foo:bar', origin: 'http://trusted.example' },
      sameSchemeManyOrigin: 'http://trusted.example',
      sameSchemeSpaceSlash: { href: nativeSameSchemeSpace.href, origin: nativeSameSchemeSpace.origin },
      sameSchemeSpaceBackslash: new URL('https: \\\\evil.com/x', 'https://trusted.example/a').href,
      sameSchemeCtrlSlash: new URL('http:\u0001//evil.com/x', 'http://trusted.example/a').href,
      sameSchemeSpaceAdmin: new URL('https: /admin', 'https://trusted.example/a').href,
      sameSchemeSpaceQuery: new URL('https: ?a=1', 'https://trusted.example/a').href,
      relBackslash: {
        href: nativeRelBackslash.href,
        path: nativeRelBackslash.searchParams.get('path'),
        re: nativeRelBackslash.searchParams.get('re'),
      },
      sameSchemeBackslash: new URL('https:api?path=C:\\Users\\Alice#sec\\1', 'https://example.com/dir/p').href,
      schemeRelSlashBackslash: new URL('/\\evil.com/a?x=\\1#y\\2', 'https://example.com').href,
      schemeRelDoubleBackslash: new URL('\\\\evil.com/a?x=\\1#y\\2', 'https://example.com').href,
      tripleSlashAbs: 'https://example.com/x',
      tripleSlashRel: 'https://example.com/x',
      ipv4Cases: [
        'http://127.0.0.1/',
        'http://127.0.0.1/',
        'http://127.0.0.1/',
        'http://127.0.0.1/',
        'http://127.0.0.1/',
        'http://127.0.0.1../',
      ],
      ipv4Rejects: ['TypeError', 'TypeError'],
      ipv6Cases: [
        'http://[2001:db8::1]/',
        'http://[::1]/',
        'http://[1:0:0:2::3]/',
        'http://[1:0:2:3:4:5:6:7]/',
        'http://[::ffff:7f00:1]/',
      ],
      ipv6Rejects: ['TypeError', 'TypeError', 'TypeError'],
      protoTrail: 'https://x.com/a',
      protoCredToFile: 'http://user:pass@example.com/',
      protoPortToFile: 'http://example.com:8080/',
      protoEmptyFileToHttp: 'file:///tmp/x',
      mailtoMut: 'mailto:a@b.com',
      customHier: 'custom:/new',
      customHierRel: 'custom:/a/sub',
      fileRelSame: 'file:///a/foo',
      fileRelSlash: 'file:///C:/foo',
      fileRelDrive: 'file:///C:/foo',
      fileRelHost: 'file://host/a/foo',
      ownPropsLeak: {
        urlKeys: [],
        spJson: '{}',
        decJson: '{}',
      },
      spLoneRes: {
        str: '%EE%80%80=2&%EF%BF%BD=1',
        getFffd: '1',
        getLone: '1',
        recordDedup: [['\uFFFD', 'last']],
        recordGet: 'last',
      },
      hostKeptPort: 'https://mirror.example:8443/data',
      hostTrailingColonKeptPort: 'https://mirror.example:8443/data',
      ipv6KeptPort: 'https://[::1]:8443/data',
      hostNewPort: 'https://mirror.example:9000/data',
      hostDelimTruncated: 'https://other.example:8080/data',
      hostDefaultPort: 'https://mirror.example/data',
      emptyMarkers: { href: nativeEmptyMarkers.href, search: nativeEmptyMarkers.search, hash: nativeEmptyMarkers.hash },
      emptyMarkerRel: 'https://example.org/a?#next',
      emptyMarkerCleared: 'https://example.org/a',
      emptyMarkerSet: 'https://example.org/a?#',
      winUp: nativeWinUp.href,
      winRootRel: 'file:///C:/d/e',
      winPipe: 'file:///C:/b',
      idnaHost: nativeIdna.hostname,
      idnaFullwidth: nativeIdnaFw.hostname,
      idnaSharpS: nativeIdnaSharp.hostname,
      idnaCombining: nativeIdnaCombining.hostname,
      pctHost: nativePctHost.hostname,
      customPctHost: nativeCustomPct.href,
    })
  })

  it('supports TextEncoder, TextDecoder (streaming, BOM, fatal, windows-1252), atob, and btoa', async () => {
    const res = await run(`
      const enc = new TextEncoder()
      const dec = new TextDecoder()
      const sample = 'Hello 你好 🚀!'
      const bytes = enc.encode(sample)
      const roundtrip = dec.decode(bytes)

      // encodeInto stops before splitting a 4-byte emoji, and defaults undefined source to ''
      const buf = new Uint8Array(5)
      const into = enc.encodeInto('ab🚀', buf)
      const intoUndef = enc.encodeInto(undefined, new Uint8Array(16))

      // Streaming UTF-8 split across 4-byte emoji boundary
      const streamDec = new TextDecoder()
      const emojiBytes = enc.encode('🚀')
      const s1 = streamDec.decode(emojiBytes.subarray(0, 2), { stream: true })
      const s2 = streamDec.decode(emojiBytes.subarray(2), { stream: false })

      // BOM stripping repeats across independent non-streaming calls; ignoreBOM keeps BOM
      const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x61])
      const bom1 = dec.decode(bomBytes)
      const bom2 = dec.decode(bomBytes)
      const keepBom = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bomBytes)

      // fatal: true rejects invalid UTF-8 (overlong & surrogate)
      const fatalDec = new TextDecoder('utf-8', { fatal: true })
      let overlongErr = false
      try { fatalDec.decode(new Uint8Array([0xc0, 0xaf])) } catch (e) { overlongErr = e instanceof TypeError }
      let surrogateErr = false
      try { fatalDec.decode(new Uint8Array([0xed, 0xa0, 0x80])) } catch (e) { surrogateErr = e instanceof TypeError }
      // Decoder recovers cleanly after fatal error
      const afterFatal = fatalDec.decode(enc.encode('ok'))

      // windows-1252 / latin1 mapping for 0x80..0x9F
      const w1252 = new TextDecoder('latin1').decode(new Uint8Array([0x80, 0x20, 0xe9]))

      // UTF-16LE and UTF-16BE (including BOM stripping, ignoreBOM, streaming odd-byte & surrogate split)
      const u16le = new TextDecoder('utf-16le').decode(new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0x3d, 0xd8, 0x80, 0xde]))
      const u16leKeepBom = new TextDecoder('utf-16le', { ignoreBOM: true }).decode(new Uint8Array([0xff, 0xfe, 0x41, 0x00]))
      const u16beDec = new TextDecoder('utf-16be')
      const u16be = u16beDec.decode(new Uint8Array([0xfe, 0xff, 0x00, 0x42, 0xd8]), { stream: true })
        + u16beDec.decode(new Uint8Array([0x3d, 0xde, 0x80]), { stream: false })
      let u16FatalErr = false
      try { new TextDecoder('utf-16le', { fatal: true }).decode(new Uint8Array([0x00, 0xd8])) } catch (e) { u16FatalErr = e instanceof TypeError }

      // atob / btoa
      const b64 = btoa('hello world')
      const unb64 = atob('aGVs\\nbG8g d29ybGQ')
      let nonLatin1Err = ''
      try { btoa('你好') } catch (e) { nonLatin1Err = e.name }
      let badB64Err = ''
      try { atob('abcde') } catch (e) { badB64Err = e.name }

      return {
        encoding: enc.encoding,
        decEncoding: dec.encoding,
        byteLen: bytes.length,
        roundtrip,
        into,
        intoUndef,
        intoHead: Array.from(buf.subarray(0, into.written)),
        streamed: s1 + s2,
        bom1,
        bom2,
        keepBomCode: keepBom.charCodeAt(0),
        overlongErr,
        surrogateErr,
        afterFatal,
        w1252,
        u16le,
        u16leKeepBomCode: u16leKeepBom.charCodeAt(0),
        u16be,
        u16FatalErr,
        b64,
        unb64,
        nonLatin1Err,
        badB64Err,
      }
    `)
    assert.equal(res.status, 'completed', JSON.stringify(res.error))
    assert.deepEqual(res.returnValue, {
      encoding: 'utf-8',
      decEncoding: 'utf-8',
      byteLen: 18,
      roundtrip: 'Hello 你好 🚀!',
      into: { read: 2, written: 2 },
      intoUndef: { read: 0, written: 0 },
      intoHead: [97, 98],
      streamed: '🚀',
      bom1: 'a',
      bom2: 'a',
      keepBomCode: 0xfeff,
      overlongErr: true,
      surrogateErr: true,
      afterFatal: 'ok',
      w1252: '€ é',
      u16le: 'A🚀',
      u16leKeepBomCode: 0xfeff,
      u16be: 'B🚀',
      u16FatalErr: true,
      b64: 'aGVsbG8gd29ybGQ=',
      unb64: 'hello world',
      nonLatin1Err: 'InvalidCharacterError',
      badB64Err: 'InvalidCharacterError',
    })
  })

  it('supports structuredClone for cycles, shared buffers, transfer, Map/Set/Date/RegExp/Error, and rejects functions', async () => {
    const res = await run(`
      const shared = { tag: 'x' }
      const root = {
        a: shared,
        b: shared,
        date: new Date('2026-01-02T03:04:05.000Z'),
        re: /foo/gi,
        map: new Map([['k', [1, 2]]]),
        set: new Set(['s1', 's2']),
        nullProto: Object.assign(Object.create(null), { n: 7 }),
      }
      root.re.lastIndex = 3
      root.self = root

      const cloned = structuredClone(root)
      cloned.a.tag = 'mutated'

      // Shared ArrayBuffer across two views stays shared in clone
      const rawBuf = new ArrayBuffer(8)
      const v1 = new Uint8Array(rawBuf, 0, 4)
      const v2 = new Uint8Array(rawBuf, 2, 4)
      v1.set([10, 20, 30, 40])
      const clonedViews = structuredClone({ v1, v2 })
      clonedViews.v1[2] = 99

      // Transfer detaches source buffer without truncating TypedArray view
      const tArr = new Uint8Array([1, 2, 3, 4])
      const tClone = structuredClone(tArr, { transfer: [tArr.buffer] })

      // Error + AggregateError with cause and circular reference
      const err = new TypeError('bad input')
      err.cause = { code: 400 }
      const clonedErr = structuredClone(err)

      const agg = new AggregateError([new RangeError('r1')], 'many')
      agg.errors.push(agg)
      const clonedAgg = structuredClone(agg)

      // Subclassed TypedArray and tampered .constructor clone to intrinsic Uint8Array
      class MyU8 extends Uint8Array { constructor(a) { super(a) } }
      const subU8 = new MyU8([7, 8, 9])
      subU8.constructor = function Evil() { throw new Error('should not be called') }
      const clonedSubU8 = structuredClone(subU8)

      // Boxed BigInt clones cleanly; boxed Symbol throws DataCloneError
      const boxedBi = structuredClone(Object(42n))
      let boxedSymErr = ''
      try { structuredClone(Object(Symbol('x'))) } catch (e) { boxedSymErr = e.name }

      let fnErrName = ''
      try { structuredClone({ fn: () => {} }) } catch (e) { fnErrName = e.name }

      const nonCloneableErrs = [
        new URL('https://example.com'),
        new URLSearchParams('a=1'),
        new TextEncoder(),
        new TextDecoder(),
      ].map(v => {
        try { structuredClone(v); return 'cloned' } catch (e) { return e.name }
      })

      // Non-enumerable globals, zero host capability leakage
      const enumerableCheck = Object.keys(globalThis).filter(k =>
        ['URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'atob', 'btoa', 'structuredClone'].includes(k),
      )

      return {
        cycleOk: cloned.self === cloned && cloned !== root,
        sharedOk: cloned.a === cloned.b && root.a.tag === 'x' && cloned.a.tag === 'mutated',
        dateIso: cloned.date.toISOString(),
        dateDistinct: cloned.date !== root.date,
        reOk: cloned.re.source === 'foo' && cloned.re.flags === 'gi' && cloned.re.lastIndex === 0,
        mapVal: cloned.map.get('k'),
        setVals: [...cloned.set],
        nullProtoOk: Object.getPrototypeOf(cloned.nullProto) === null && cloned.nullProto.n === 7,
        sharedBufOk: clonedViews.v1.buffer === clonedViews.v2.buffer && clonedViews.v1.buffer !== rawBuf && clonedViews.v2[0] === 99 && v2[0] === 30,
        transferOk: Array.from(tClone).join(',') === '1,2,3,4' && tArr.buffer.detached === true,
        errOk: clonedErr instanceof TypeError && clonedErr.message === 'bad input' && clonedErr.cause?.code === 400,
        aggOk: clonedAgg instanceof AggregateError && clonedAgg.errors[0] instanceof RangeError && clonedAgg.errors[1] === clonedAgg,
        subU8Ok: Object.getPrototypeOf(clonedSubU8) === Uint8Array.prototype && Array.from(clonedSubU8).join(',') === '7,8,9',
        boxedBiOk: typeof boxedBi === 'object' && boxedBi instanceof BigInt && boxedBi.valueOf() === 42n,
        boxedSymErr,
        fnErrName,
        nonCloneableErrs,
        enumerableCheck,
      }
    `)
    assert.equal(res.status, 'completed', JSON.stringify(res.error))
    assert.deepEqual(res.returnValue, {
      cycleOk: true,
      sharedOk: true,
      dateIso: '2026-01-02T03:04:05.000Z',
      dateDistinct: true,
      reOk: true,
      mapVal: [1, 2],
      setVals: ['s1', 's2'],
      nullProtoOk: true,
      sharedBufOk: true,
      transferOk: true,
      errOk: true,
      aggOk: true,
      subU8Ok: true,
      boxedBiOk: true,
      boxedSymErr: 'DataCloneError',
      fnErrName: 'DataCloneError',
      nonCloneableErrs: ['DataCloneError', 'DataCloneError', 'DataCloneError', 'DataCloneError'],
      enumerableCheck: [],
    })
  })

  it('works identically in dry-run for static inputs and propagates taint for dynamic tool values', async () => {
    const bindings = [
      { path: ['web_fetch'], toolName: 'web_fetch', dotPath: 'web_fetch' },
      { path: ['get_slug'], toolName: 'get_slug', dotPath: 'get_slug' },
    ]
    const toolSchemas = new Map([
      ['web_fetch', {
        type: 'object',
        required: ['url'],
        additionalProperties: false,
        properties: { url: { type: 'string' } },
      }],
      ['get_slug', { type: 'object', properties: {} }],
    ])

    // Static URL + URLSearchParams + btoa + structuredClone resolves cleanly in dry-run
    const staticDry = await dryRunScript({
      workerPool: pool,
      code: `
        const u = new URL('https://api.example.com/v1/search')
        u.searchParams.set('q', atob(btoa('hello world')))
        const payload = structuredClone({ url: u.href })
        await tools.web_fetch(payload)
      `,
      bindings,
      toolSchemas,
    })
    assert.equal(staticDry.ok, true, JSON.stringify(staticDry))
    assert.equal(staticDry.truncated, undefined, JSON.stringify(staticDry))
    assert.equal(staticDry.calls.length, 1)
    assert.equal(staticDry.calls[0].input.value.url, 'https://api.example.com/v1/search?q=hello+world')
    assert.equal(staticDry.calls[0].input.tainted, false)

    // Invalid static type built via structuredClone is caught before real execution
    const badDry = await dryRunScript({
      workerPool: pool,
      code: `
        const payload = structuredClone({ url: 12345 })
        await tools.web_fetch(payload)
      `,
      bindings,
      toolSchemas,
    })
    assert.equal(badDry.ok, false, JSON.stringify(badDry))
    assert.match(badDry.message, /expects string, got integer/)

    // Dynamic tainted value passed through URL / URLSearchParams / atob / TextEncoder / structuredClone
    // must NOT crash dry-run and must preserve taint on the resulting tool argument.
    const taintedDry = await dryRunScript({
      workerPool: pool,
      code: `
        const slug = await tools.get_slug({})
        const u = new URL('https://api.example.com/items')
        u.searchParams.set('q', slug)
        const copy = structuredClone({ url: u.href, raw: atob(slug), enc: new TextEncoder().encode(slug) })
        await tools.web_fetch({ url: copy.url })
      `,
      bindings,
      toolSchemas,
    })
    assert.equal(taintedDry.ok, true, JSON.stringify(taintedDry))
    assert.equal(taintedDry.truncated, undefined, JSON.stringify(taintedDry))
    assert.equal(taintedDry.calls.length, 2)
    assert.ok(
      taintedDry.calls[1].input.tainted || taintedDry.calls[1].input.taintedPaths.includes('url'),
      `expected tainted url path, got ${JSON.stringify(taintedDry.calls[1].input)}`,
    )

    // Dry-run URLSearchParams retains known keys with tainted values so Object.fromEntries(sp)
    // satisfies required schema fields instead of dropping them, and URL <-> searchParams stay in sync.
    const paramsToObjDry = await dryRunScript({
      workerPool: pool,
      code: `
        const dynUrl = await tools.get_slug({})
        const sp = new URLSearchParams()
        sp.set('url', dynUrl)
        const trimmed = sp.get('url').trim()
        const payload = Object.fromEntries(sp)
        await tools.web_fetch(payload)

        const u = new URL('https://api.example.com/?mode=strict')
        u.search = dynUrl
        await tools.web_fetch({ url: u.searchParams.toString() })

        u.href = 'https://clean.example/?a=1'
        await tools.web_fetch({ url: u.searchParams.get('a') + '|' + trimmed })
      `,
      bindings,
      toolSchemas,
    })
    assert.equal(paramsToObjDry.ok, true, JSON.stringify(paramsToObjDry))
    assert.equal(paramsToObjDry.truncated, undefined, JSON.stringify(paramsToObjDry))
    assert.equal(paramsToObjDry.calls.length, 4)
    assert.ok(paramsToObjDry.calls[1].input.taintedPaths.includes('url'))
    assert.ok(paramsToObjDry.calls[2].input.taintedPaths.includes('url'))
    assert.ok(paramsToObjDry.calls[3].input.taintedPaths.includes('url'))

    // Dry-run: mutated tainted URL reused as base or input preserves taint; non-empty
    // URLSearchParams mutated with tainted key/search yields taint in iterators/Object.fromEntries;
    // has(absentKey, taintedValue) returns false when keys are known.
    const strictSchemas = new Map([
      ...toolSchemas,
      ['env_check', {
        type: 'object',
        required: ['env'],
        additionalProperties: false,
        properties: { env: { type: 'string', enum: ['prod', 'staging'] } },
      }],
    ])
    const strictBindings = [
      ...bindings,
      { path: ['env_check'], toolName: 'env_check', dotPath: 'env_check' },
    ]
    const advancedTaintDry = await dryRunScript({
      workerPool: pool,
      code: `
        const dyn = await tools.get_slug({})

        // 1. Mutated tainted URL reused as base / cloned input stays tainted (no stale placeholder)
        const base = new URL('https://example.com/v1?env=placeholder')
        base.searchParams.set('env', dyn)
        const derived = new URL('#frag', base)
        const cloned = new URL(base)
        const parsed = URL.parse('./sub', base)
        await tools.env_check({ env: derived.searchParams.get('env') })
        await tools.web_fetch({ url: cloned.href })
        await tools.web_fetch({ url: parsed.href })

        // 2. Non-empty URLSearchParams mutated with tainted u.search or tainted key preserves taint in iterators
        const u2 = new URL('https://api.example.com/?mode=strict')
        u2.search = dyn
        await tools.web_fetch(Object.fromEntries(u2.searchParams))

        const sp2 = new URLSearchParams('url=https://a.example')
        sp2.set(dyn, dyn)
        const fromSp2 = Object.fromEntries(sp2)
        await tools.web_fetch(fromSp2)

        // 3. has(absentKey, taintedValue) does NOT spuriously match absent keys
        const spKnown = new URLSearchParams('mode=strict')
        if (spKnown.has('page', dyn)) {
          await tools.web_fetch({ url: 12345 })
        }

        // 4. delete(absentKey, taintedValue) does NOT inject a phantom tainted entry
        spKnown.delete('page', dyn)
        if ([...spKnown].length !== 1) {
          await tools.web_fetch({ url: 12345 })
        }

        // 5. encodeInto(tainted, subView) taints subView (surviving structuredClone) without tainting disjoint slices
        const sharedBuf = new ArrayBuffer(24)
        const headerView = new Uint8Array(sharedBuf, 0, 8)
        new TextEncoder().encodeInto('HEADER01', headerView)
        const payloadView = new Uint8Array(sharedBuf, 8, 16)
        const { written } = new TextEncoder().encodeInto(dyn, payloadView)
        const clonedPayload = structuredClone(payloadView)
        const decodedDyn = new TextDecoder().decode(payloadView.subarray(0, written))
        const decodedCloned = new TextDecoder().decode(clonedPayload)
        if (new TextDecoder().decode(headerView) !== 'HEADER01') {
          await tools.web_fetch({ url: 12345 })
        }
        await tools.env_check({ env: decodedDyn })
        await tools.env_check({ env: decodedCloned })

        // 6. Passing URL objects directly (static or tainted) serializes via toJSON() in dry-run,
        // and template/String/JSON coercion of tainted URL & URLSearchParams returns string primitives.
        const staticUrlObj = new URL('/items', 'https://api.example.com')
        staticUrlObj.searchParams.set('page', '1')
        await tools.web_fetch({ url: staticUrlObj })

        const dynUrlObj = new URL('/items', 'https://api.example.com')
        dynUrlObj.searchParams.set('id', dyn)
        await tools.web_fetch({ url: dynUrlObj })

        const dynParams = new URLSearchParams({ id: dyn })
        await tools.web_fetch({ url: 'https://api.example.com/items?' + dynParams })
        await tools.web_fetch({ url: String(dynUrlObj) })
        const roundtripped = JSON.parse(JSON.stringify({ url: dynUrlObj }))
        await tools.web_fetch(roundtripped)

        // 7. Passing tainted URL/URLSearchParams into setters, mutators, btoa, atob, encodeInto preserves taint
        const spFromDyn = new URLSearchParams({ env: dyn })
        const uFromSp = new URL('https://api.example.com')
        uFromSp.search = spFromDyn
        await tools.env_check({ env: uFromSp.searchParams.get('env') })

        const spFromUrl = new URLSearchParams()
        spFromUrl.set('redirect', dynUrlObj)
        await tools.env_check({ env: spFromUrl.toString() })
        await tools.env_check({ env: btoa(dynUrlObj) })
        await tools.env_check({ env: atob(dynUrlObj) })
        const dst2 = new Uint8Array(32)
        const { written: w2 } = new TextEncoder().encodeInto(dynUrlObj, dst2)
        await tools.env_check({ env: new TextDecoder().decode(dst2.subarray(0, w2)) })
      `,
      bindings: strictBindings,
      toolSchemas: strictSchemas,
    })
    assert.equal(advancedTaintDry.ok, true, JSON.stringify(advancedTaintDry))
    assert.equal(advancedTaintDry.truncated, undefined, JSON.stringify(advancedTaintDry))
    assert.equal(advancedTaintDry.calls.length, 18)
    assert.equal(advancedTaintDry.calls[8].input.value.url, 'https://api.example.com/items?page=1')
    assert.equal(advancedTaintDry.calls[8].input.tainted, false)
    assert.ok(advancedTaintDry.calls[9].input.taintedPaths.includes('url'))
    assert.ok(advancedTaintDry.calls[10].input.taintedPaths.includes('url'))
    assert.ok(advancedTaintDry.calls[11].input.taintedPaths.includes('url'))
    assert.ok(advancedTaintDry.calls[12].input.taintedPaths.includes('url'))
  })

  it('lazy-installs Web APIs on first access while honoring prior overrides, deletions, and prototype tampering', async () => {
    const res = await run(`
      const names = ['atob', 'btoa', 'TextEncoder', 'TextDecoder', 'URL', 'URLSearchParams', 'structuredClone']
      const allPresentBefore = names.every(n => n in globalThis)
      const allNonEnumBefore = names.every(n => !Object.prototype.propertyIsEnumerable.call(globalThis, n))

      // Delete one, override another, and tamper with Object.keys / Set / Map / Object.prototype before first access
      delete globalThis.atob
      const customBtoa = x => 'CUSTOM:' + x
      globalThis.btoa = customBtoa
      const origKeys = Object.keys
      const origMap = globalThis.Map
      const origSet = globalThis.Set
      Object.keys = () => []
      globalThis.Map = null
      globalThis.Set = null
      Object.prototype.enumerable = true

      let urlHref = ''
      let encodedLen = 0
      let cloned = null
      try {
        urlHref = new URL('https://example.com/lazy?ok=1').href
        encodedLen = new TextEncoder().encode('hi').length
        cloned = structuredClone({ a: [1, 2] })
      } finally {
        delete Object.prototype.enumerable
        Object.keys = origKeys
        globalThis.Map = origMap
        globalThis.Set = origSet
      }

      const urlDescAfter = Object.getOwnPropertyDescriptor(globalThis, 'URL')
      const atobStillDeleted = !('atob' in globalThis)
      const btoaPreserved = globalThis.btoa === customBtoa && btoa('x') === 'CUSTOM:x'
      return {
        allPresentBefore,
        allNonEnumBefore,
        urlHref,
        encodedLen,
        cloned,
        atobStillDeleted,
        btoaPreserved,
        urlDataAfter: Boolean(urlDescAfter && 'value' in urlDescAfter && urlDescAfter.writable && !urlDescAfter.enumerable && urlDescAfter.configurable),
      }
    `)
    assert.equal(res.status, 'completed', JSON.stringify(res.error))
    assert.deepEqual(res.returnValue, {
      allPresentBefore: true,
      allNonEnumBefore: true,
      urlHref: 'https://example.com/lazy?ok=1',
      encodedLen: 2,
      cloned: { a: [1, 2] },
      atobStillDeleted: true,
      btoaPreserved: true,
      urlDataAfter: true,
    })
  })

  it('end-to-end: primitive false/0/null tool returns stay falsy inside script logic', async () => {
    const runRes = await pool.run({
      code: `
        const links = ['ok.md', 'missing1.md', 'missing2.md']
        const flags = await Promise.all(links.map(p => tools.check_exists({ path: p })))
        const broken = links.filter((_, i) => !flags[i])
        const zero = await tools.count_zero({})
        const missing = await tools.find_none({})
        return { broken, zeroType: typeof zero, zeroVal: zero, missing }
      `,
      bindings: [
        { path: ['check_exists'], toolName: 'check_exists' },
        { path: ['count_zero'], toolName: 'count_zero' },
        { path: ['find_none'], toolName: 'find_none' },
      ],
      onToolCall: async ({ toolName, input }) => {
        if (toolName === 'check_exists') {
          const exists = input.path === 'ok.md'
          return adaptToolResult(toolName, input, {
            isError: false,
            value: exists,
            content: [{ type: 'text', text: String(exists) }],
          }).value
        }
        if (toolName === 'count_zero') {
          return adaptToolResult(toolName, input, {
            isError: false,
            value: 0,
            content: [{ type: 'text', text: '0' }],
          }).value
        }
        return adaptToolResult(toolName, input, {
          isError: false,
          value: null,
          content: [{ type: 'text', text: 'null' }],
        }).value
      },
    }).result
    assert.equal(runRes.status, 'completed', JSON.stringify(runRes.error))
    assert.deepEqual(runRes.returnValue, {
      broken: ['missing1.md', 'missing2.md'],
      zeroType: 'number',
      zeroVal: 0,
      missing: null,
    })
  })
})
