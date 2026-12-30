import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cleanText, entryLine, install as installDiagnostics, reportMarkdown } from '../src/host/diagnostics.js'
import { BLOCKING_CODES, failureLine, install as installTurns, turnFailure } from '../src/host/turns.js'
import { errorCode } from '../src/host/channel.js'
import { SOURCE_KIND } from '../src/host/constants.js'

test('cleanText hides keys, tokens and the home folder', () => {
  const home = '/home/user'
  const text = 'key sk-abcdef123456 and Bearer abc.def.ghi.jkl at http://h:1/?token=XYZ123&x=1 in /home/user/.dsh/bot, "api_key": "zzzzzzzzz", saved VALUE1234'
  const out = cleanText(text, { home, redact: value => value.replaceAll('VALUE1234', '[secret:DEMO]') })
  assert.equal(out, 'key sk-[hidden] and Bearer [hidden] at http://h:1/?token=[hidden]&x=1 in ~/.dsh/bot, "api_key": "[hidden]", saved [secret:DEMO]')
  assert.equal(cleanText('C:\\Users\\Shared\\x and C:/Users/Shared/y', { home: 'C:\\Users\\Shared' }), '~\\x and ~/y')
  assert.ok(cleanText('x'.repeat(5000)).length < 2100)
})

test('cleanText hides standalone credentials it was never given', () => {
  // Synthetic shapes only, built from parts so no string looks like a real key.
  const made = (...parts) => parts.join('')
  const out = cleanText([
    made('ghp_', 'A1'.repeat(12)),
    made('github_pat_', 'B2'.repeat(12)),
    made('AKIA', '0'.repeat(16)),
    made('xoxb-', '1234', '-', 'abcd'.repeat(3)),
    made('AIza', 'C3'.repeat(12)),
    made('eyJ', 'hbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxIn0', '.', 'dGVzdC1zaWduYXR1cmUtcGFydA'),
  ].join(' '), { home: '' })
  assert.equal(out, '[hidden] [hidden] [hidden] [hidden] [hidden] [hidden]')
})

test('cleanText hides URL userinfo, auth query values, and absolute paths outside home', () => {
  const out = cleanText('GET https://user:pass@example.com/a?auth=abc123&key=xyz789 /opt/private/x file:///var/secret C:\\Users\\Me\\secret', { home: '' })
  assert.equal(out.includes('user:pass'), false)
  assert.equal(out.includes('abc123'), false)
  assert.equal(out.includes('xyz789'), false)
  assert.equal(out.includes('/opt/private'), false)
  assert.equal(out.includes('/var/secret'), false)
  assert.equal(out.includes('C:\\Users\\Me'), false)
  assert.match(out, /https:\/\/\[hidden\]@example\.com\/a\?auth=\[hidden\]&key=\[hidden\]/)
})

// `stop()` runs the cleanups, as the plugin's stop does.
function host(home, extra = {}) {
  const warnings = []
  const cleanups = []
  const effect = (execute) => {
    const cleanup = execute()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  }
  const rt = {
    ctx: { logger: { warn: (...args) => warnings.push(args) }, effect },
    home,
    config: {},
    state: { bots: { a: { id: 'a', name: 'Chief', model: 'deepseek/deepseek-chat' } }, mainBotIds: ['a'], rooms: {} },
    readOnly: () => undefined,
    ...extra,
  }
  installDiagnostics(rt)
  rt.stop = () => Promise.all(cleanups.map(cleanup => cleanup()))
  return rt
}

test('warnings are kept, cleaned, written to the log, and read back after a restart', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const error = Object.assign(new Error(`cannot open ${homedir()}/x with sk-abcdefghij`), { code: 'EACCES' })
  const quiet = t.mock.method(console, 'error', () => {})
  const rt = host(home)
  rt.warn('ds-bot: state write failed: %s', error)
  rt.noteFailure({ source: 'turn', text: 'Rate limited', code: 'RATE_LIMIT', status: 429, bot: 'Chief', where: 'own chat' })
  const [first, second] = await rt.diagnostics.entries()
  assert.equal(first.level, 'warn')
  assert.equal(first.code, 'EACCES')
  assert.equal(first.text, 'state write failed: cannot open ~/x with sk-[hidden]')
  assert.match(first.stack, /^at TestContext/)
  assert.equal(second.code, 'RATE_LIMIT')

  const report = await rt.diagnostics.report({ client: { surface: 'Web', language: 'zh-CN', userAgent: 'Test/1' }, clientErrors: [{ time: 1, text: 'state: HTTP 502' }] })
  assert.equal(report.issuesUrl, 'https://github.com/Fei-Craft/DS-Bot/issues/new')
  assert.match(report.markdown, /\| DS Bot \| \d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)? \|/)
  assert.match(report.markdown, /\| Surface \| Web \|/)
  assert.match(report.markdown, /\| Models \| deepseek\/deepseek-chat \|/)
  assert.match(report.markdown, /WARN host \[EACCES\] state write failed/)
  assert.match(report.markdown, /ERROR turn \(Chief · own chat\) \[RATE_LIMIT 429\] Rate limited/)
  assert.match(report.markdown, /ERROR browser state: HTTP 502/)
  assert.doesNotMatch(report.markdown, /sk-abc|\/home\//)
  assert.equal(report.entries[0].code, 'RATE_LIMIT', 'newest first')

  // Written as JSON lines; a new host reads them back.
  await rt.stop()
  assert.equal(readFileSync(join(home, 'logs', 'diagnostics.jsonl'), 'utf8').trim().split('\n').length, 2)
  const again = host(home)
  assert.deepEqual((await again.diagnostics.entries()).map(entry => entry.code), ['EACCES', 'RATE_LIMIT'])
  assert.match(await again.diagnostics.logText(), /\n {4}at TestContext/)
  await again.diagnostics.clear()
  assert.deepEqual(await again.diagnostics.entries(), [])
  assert.deepEqual(await host(home).diagnostics.entries(), [])
  quiet.mock.restore()
})

test('reports hide private Bot and group names, custom provider ids, and workspace paths', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-private-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    config: { workspace: '/team/confidential-workspace' },
    state: {
      bots: {
        a: { id: 'a', name: 'Chief', model: 'deepseek/deepseek-chat' },
        priv: { id: 'priv', name: 'PrivateDiary', private: true, model: 'my-corp-gateway/internal-model', workDir: '/private/diary-work' },
      },
      mainBotIds: ['a'],
      rooms: {
        r1: { id: 'r1', name: 'Secret Council', members: ['a', 'priv'] },
      },
    },
  })
  rt.noteFailure({
    source: 'turn',
    text: 'PrivateDiary failed in Secret Council at /private/diary-work/x and /team/confidential-workspace/y with https://user:pass@example.com/?auth=abc123',
    bot: 'PrivateDiary',
    where: 'group "Secret Council"',
  })
  const report = await rt.diagnostics.report()
  for (const hidden of ['PrivateDiary', 'Secret Council', 'my-corp-gateway', 'internal-model', '/private/diary-work', '/team/confidential-workspace', 'user:pass', 'abc123']) {
    assert.equal(report.markdown.includes(hidden), false, hidden)
  }
  assert.match(report.markdown, /\[private Bot\]/)
  assert.match(report.markdown, /\[private group\]/)
  assert.match(report.markdown, /\| Models \| deepseek\/deepseek-chat, custom\/\[hidden\] \|/)
  await rt.stop()
})

test('cleanText preserves routes, commands and safe URLs while scrubbing real paths and secret query keys', () => {
  const out = cleanText([
    'POST /api/bot GET /v1/collect /compact cmd /c',
    'https://api.example.com?email=alice@example.com#alice@example.com',
    '/opt/private/x /foo/bar /api/internal /v2/items',
    'at run (/Users/Shared/repo/node_modules/@deepseek-ai/dsh-llm/src/a.js:12:3)',
    'https://x.test/cb?refresh_token=abc123&id_token=def456&session_token=ghi789&client_secret=jkl012&api-key=mno345&x-api-key=pqr678&sig=stu901&signature=vwx234&x-amz-signature=yza567&x-amz-security-token=bcd890&x-amz-credential=efg123&jwt=hij456',
  ].join('\n'), { home: '' })
  assert.match(out, /POST \/api\/bot/)
  assert.match(out, /GET \/v1\/collect/)
  assert.match(out, /\/compact cmd \/c/)
  assert.match(out, /https:\/\/api\.example\.com\?email=alice@example\.com#alice@example\.com/)
  assert.equal(out.includes('/opt/private'), false)
  assert.equal(out.includes('/foo/bar'), false)
  assert.match(out, /\/api\/internal/)
  assert.match(out, /\/v2\/items/)
  assert.match(out, /\[path\]\/node_modules\/@deepseek-ai\/dsh-llm\/src\/a\.js:12:3/)
  for (const leaked of ['abc123', 'def456', 'ghi789', 'jkl012', 'mno345', 'pqr678', 'stu901', 'vwx234', 'yza567', 'bcd890', 'efg123', 'hij456']) {
    assert.equal(out.includes(leaked), false, leaked)
  }
})

test('path scrubbing handles Windows case, trailing line colons, encoded file URLs, and UNC paths', () => {
  const win = cleanText('c:\\users\\me\\secret\\file:12:3', { home: '', paths: [['C:\\Users\\Me\\Secret\\file', '[win-file]']] })
  assert.equal(win, '[win-file]:12:3')
  const encoded = cleanText('open file:///Users/Shared/A%20B/x', { home: '', paths: [['/Users/Shared/A B', '[home-base]']] })
  assert.equal(encoded, 'open file://[home-base]/x')
  assert.equal(cleanText('copy \\\\server\\share\\secret\\x', { home: '' }), 'copy [path]')
})

test('entries re-clean private names structurally, drop private ids, and never nest labels', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-re-clean-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: {
        pub: { id: 'pub', name: 'Chief', model: 'deepseek/deepseek-chat' },
        priv: { id: 'priv', name: 'a', private: true, sessionId: 'session-private', model: 'deepseek-mycorp/internal-v1' },
      },
      mainBotIds: ['pub'],
      rooms: {
        'room-private': { id: 'room-private', name: 'g', members: ['pub', 'priv'] },
      },
      privateArchives: [{ id: 'archive-private', name: 'Bot', sessionIds: ['archive-session-private'] }],
    },
    selfOf: id => (id === 'session-private' || id === 'priv' ? 'priv' : undefined),
  })
  rt.noteFailure({
    source: 'turn',
    text: 'priv failed in room-private with archive-private',
    code: 'a',
    requestId: 'a',
    bot: 'a',
    where: 'group "g"',
    sessionId: 'session-private',
    botId: 'priv',
  })
  const [entry] = await rt.diagnostics.entries()
  assert.equal(entry.bot, '[private Bot]')
  assert.equal(entry.where, 'group "[private group]"')
  assert.equal(entry.sessionId, undefined)
  assert.equal(entry.botId, undefined)
  assert.equal(entry.code, 'a')
  assert.equal(entry.requestId, 'a')
  assert.doesNotMatch(entry.text, /\bpriv\b/)
  assert.equal(entry.text.includes('room-private'), false)
  assert.equal(entry.text.includes('archive-private'), false)

  const report = await rt.diagnostics.report()
  assert.match(report.markdown, /custom\/\[hidden\]/)
  assert.equal(report.markdown.includes('deepseek-mycorp'), false)
  assert.equal(report.markdown.includes('internal-v1'), false)
  assert.doesNotMatch(report.markdown, /\[private \[private/)
  await rt.stop()
})

test('a private Bot named Bot or a does not recursively nest labels or corrupt prose', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-nesting-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: {
        pub: { id: 'pub', name: 'Chief' },
        priv: { id: 'priv', name: 'Bot', private: true, sessionId: 'private-session' },
      },
      mainBotIds: ['pub'],
      rooms: {},
    },
  })
  rt.noteFailure({ text: 'Bot failed. Botnet and aBot stay public words.', bot: 'Bot', sessionId: 'private-session' })
  const [entry] = await rt.diagnostics.entries()
  assert.equal(entry.text, '[private Bot] failed. Botnet and aBot stay public words.')
  assert.equal(entry.bot, '[private Bot]')
  assert.doesNotMatch(entry.text, /\[private \[private/)
  assert.equal(entry.sessionId, undefined)
  await rt.stop()
})

test('cleanText handles file URIs, quoted paths, encoded query keys, atomic routes, and large input linearly', () => {
  const fileAndPaths = cleanText([
    'open file:///api/secret/x file://host/Users/<user>/y',
    'quoted "/Users/<user>/My Project/file.txt" and \'C:\\Users\\<user>\\My Name\\a.txt\'',
  ].join(' '), { home: '', replacements: [['My Project', '[private Bot]'], ['My Name', '[private Bot]']] })
  assert.match(fileAndPaths, /file:\/\/\[path\]/)
  assert.equal(fileAndPaths.includes('/api/secret'), false)
  assert.equal(fileAndPaths.includes('file://host/Users'), false)
  assert.match(fileAndPaths, /"\[path\]"/)
  assert.match(fileAndPaths, /'\[path\]'/)
  assert.equal(fileAndPaths.includes('My Project'), false)
  assert.equal(fileAndPaths.includes('My Name'), false)

  const query = cleanText('https://x/cb?%61pi_key=secret1&ok=1&client_secret=secret2&x-api-key=secret3#next=abc', { home: '', replacements: [['api', '[private Bot]']] })
  assert.equal(query, 'https://x/cb?%61pi_key=[hidden]&ok=1&client_secret=[hidden]&x-api-key=[hidden]#next=abc')

  const atomic = cleanText('POST /data/export GET /api/health [secret:TOKEN] [redacted:x] /opt/private/x', {
    home: '',
    replacements: [['GET', '[private Bot]'], ['secret', '[private Bot]'], ['data', '[private Bot]'], ['api', '[private Bot]'], ['TOKEN', '[private Bot]']],
  })
  // A private identifier inside a route segment must still be scrubbed, while the
  // structural tokens GET and api of the route itself stay readable.
  assert.match(atomic, /POST \/\[private Bot\]\/export/)
  assert.equal(atomic.includes('POST /data/export'), false)
  assert.match(atomic, /GET \/api\/health/)
  assert.match(atomic, /\[secret:TOKEN\]/)
  assert.match(atomic, /\[redacted:x\]/)
  assert.equal(atomic.includes('/opt/private'), false)

  // A question mark inside a query parameter value does not end the value
  // (RFC 3986), so the whole credential up to the next delimiter is redacted.
  const ambiguous = cleanText('https://x/?token=abc?secret123&next=ok', { home: '' })
  assert.equal(ambiguous, 'https://x/?token=[hidden]&next=ok')
  assert.equal(ambiguous.includes('secret123'), false)

  // Redaction passes compose: a sensitive query parameter on a file URI or a local
  // path must not exempt the path itself, and the path must not swallow the
  // redacted parameter.
  const fileQuery = cleanText('open file:///Users/Shared/project/doc.md?token=secret done', { home: '' })
  assert.equal(fileQuery, 'open file://[path]?token=[hidden] done')
  assert.equal(fileQuery.includes('Shared/project'), false)
  assert.equal(fileQuery.includes('secret'), false)
  // A plain POSIX path is not a URI: `?` and `#` are valid filename characters, so
  // the credential scanner may still hide `token=secret` but the path pass must not
  // split there. The whole token collapses into one [path] — the already-redacted
  // query span goes with it, which is strictly more private.
  const pathQuery = cleanText('path /Users/Shared/project/doc.md?token=secret end', { home: '' })
  assert.equal(pathQuery, 'path [path] end')
  assert.equal(pathQuery.includes('Shared/project'), false)
  assert.equal(pathQuery.includes('secret'), false)

  // A private Bot id or short name inside an HTTP route is scrubbed without
  // destroying the surrounding route structure.
  const route = cleanText('GET /api/bots/abc123/messages and abc123 POST /u/ab/keys', {
    home: '',
    replacements: [['abc123', '[private Bot]', 'id'], ['ab', '[private Bot]', 'id'], ['u', '[private Bot]', 'id']],
  })
  assert.equal(route.includes('abc123'), false)
  assert.equal(route.includes('/u/ab/keys'), false)
  assert.match(route, /GET \/api\/bots\/\[private Bot\]\/messages/)
  assert.match(route, /POST \/\[private Bot\]\/\[private Bot\]\/keys/)

  const unit = 'POST /data/export and /opt/private/x; '
  const small = unit.repeat(2500)
  const large = unit.repeat(20_000)
  assert.ok(large.length >= 700_000)
  const measureCpuMs = (input) => {
    const started = process.cpuUsage()
    const scrubbed = cleanText(input, { home: '' })
    const diff = process.cpuUsage(started)
    assert.ok(scrubbed.startsWith('POST /data/export and [path]; '))
    assert.equal(scrubbed.includes('/opt/private'), false)
    return (diff.user + diff.system) / 1000
  }
  const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
  // Warm up V8 JIT before measuring scaling so cold-start compilation does not skew samples.
  measureCpuMs(small)
  measureCpuMs(small)
  const smallSamples = []
  const largeSamples = []
  for (let i = 0; i < 3; i += 1) {
    smallSamples.push(measureCpuMs(small))
    largeSamples.push(measureCpuMs(large))
  }
  const smallCpuMs = median(smallSamples)
  const largeCpuMs = median(largeSamples)
  // An 8x input jump (95,000 -> 760,000 chars) scales ~8x for O(n) (~10.1x for O(n log n))
  // versus ~64x for O(n^2). Measure process CPU time (immune to CI runner preemption)
  // with a 20ms floor so Windows 15.6ms timer ticks cannot inflate the ratio.
  const ratio = largeCpuMs / Math.max(smallCpuMs, 20)
  const fmt = values => values.map(v => v.toFixed(1)).join(', ')
  assert.ok(
    largeCpuMs < 5000 && ratio < 24,
    `${large.length}-char repeated-command input must scale sub-quadratically (<5000ms CPU and <24x of ${small.length}-char), took ${largeCpuMs.toFixed(1)}ms CPU vs ${smallCpuMs.toFixed(1)}ms CPU (ratio=${ratio.toFixed(1)}x; small=[${fmt(smallSamples)}], large=[${fmt(largeSamples)}])`,
  )
})

test('private-source entries scrub archived, group, and short identifiers before export', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-private-ids-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: {
        pub: { id: 'pub', name: 'Chief' },
        p: { id: 'p', name: 'a', private: true, sessionId: 'ps' },
      },
      mainBotIds: ['pub'],
      rooms: {
        g: {
          id: 'g',
          name: 'g',
          sessionId: 'gs',
          members: ['pub', 'p'],
          sessions: { p: 'sp', pub: 'qs' },
          segments: { p: [{ sessionId: 'os' }] },
          parts: [{ sessionId: 'pt' }],
        },
      },
      privateArchives: [{ id: 'ar', name: 'Archived', sessionIds: ['as'] }],
    },
    selfOf: id => (id === 'p' || id === 'ps' ? 'p' : undefined),
  })
  rt.noteFailure({
    source: 'turn',
    text: 'a p ps as gs sp qs os pt failed',
    bot: 'a',
    where: 'group "g"',
    sessionId: 'ps',
    botId: 'p',
  })
  rt.noteFailure({ source: 'host', text: 'background mention as qs pt', bot: 'Chief' })
  const [privateEntry, publicEntry] = await rt.diagnostics.entries()
  for (const leaked of [' a ', ' p ', ' ps ', ' as ', ' gs ', ' sp ', ' qs ', ' os ', ' pt ']) {
    assert.equal(` ${privateEntry.text} `.includes(leaked), false, leaked)
  }
  assert.equal(privateEntry.sessionId, undefined)
  assert.equal(privateEntry.botId, undefined)
  assert.equal(privateEntry.bot, '[private Bot]')
  assert.equal(privateEntry.where, 'group "[private group]"')
  for (const leaked of ['as', 'qs', 'pt']) assert.equal(publicEntry.text.includes(leaked), false, leaked)
  const report = await rt.diagnostics.report()
  for (const leaked of ['ps', 'archived session as', ' sp ', ' qs ', ' os ', ' pt ']) {
    assert.equal(report.markdown.includes(leaked), false, leaked)
  }
  await rt.stop()
})

test('a query credential embedding an earlier placeholder is hidden to its real end', () => {
  // The secret masker runs before the query scanner, so a saved secret inside a
  // query value is already `[secret:...]` when the scanner arrives. A bracket must
  // not end the value scan: the credential tail after the placeholder is part of
  // the same token and the ENTIRE value becomes one [hidden].
  const withSecret = cleanText('https://x/?token=aaSECRETDEMObbccdd&next=ok', {
    home: '',
    redact: value => value.replaceAll('SECRETDEMO', '[secret:DEMO]'),
  })
  assert.equal(withSecret, 'https://x/?token=[hidden]&next=ok')
  assert.equal(withSecret.includes('bbccdd'), false)
  // The same composition with a private name (or any other placeholder-producing
  // replacement) inside the credential value.
  const withName = cleanText('https://x/?token=aaPrivateDiarybbccdd&next=ok', {
    home: '',
    replacements: [['PrivateDiary', '[private Bot]']],
  })
  assert.equal(withName, 'https://x/?token=[hidden]&next=ok')
  assert.equal(withName.includes('bbccdd'), false)
})

test('a quoted file URI already containing a placeholder still collapses to file://[path]', () => {
  // The path segment was redacted by an earlier pass; the URI must not be skipped
  // over that placeholder, and the already-redacted query suffix stays attached.
  const out = cleanText('open "file:///Users/Shared/secret/abc12345678/doc.md?token=abc" end', {
    home: '',
    replacements: [['abc12345678', '[private Bot]', 'id']],
  })
  assert.equal(out, 'open "file://[path]?token=[hidden]" end')
  assert.equal(out.includes('Shared/secret'), false)
  assert.equal(out.includes('doc.md'), false)
})

test('a plain POSIX path keeps ? and # as filename characters inside the redacted token', () => {
  // POSIX paths are not URIs: `?v=1#draft.txt` is the name of the file, not a
  // query, and must not leak as a suffix after the [path] label.
  const out = cleanText('path /Users/Shared/my?secret#file.txt end', { home: '' })
  assert.equal(out, 'path [path] end')
  assert.equal(out.includes('my?secret'), false)
  assert.equal(out.includes('draft'), false)
  const versioned = cleanText('cat /Users/Shared/dir/report?v=1#draft.txt done', { home: '' })
  assert.equal(versioned, 'cat [path] done')
  assert.equal(versioned.includes('report'), false)
})

test('a one or two character private Bot name is scrubbed in a route segment of any entry', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-short-route-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: {
        pub: { id: 'pub', name: 'Chief', model: 'deepseek-official/deepseek-chat' },
        priv: { id: 'priv', name: 'Al', private: true, model: 'deepseek-official/deepseek-chat' },
        priv2: { id: 'priv2', name: '秘', private: true, model: 'deepseek-official/deepseek-chat' },
      },
      mainBotIds: ['pub'],
      rooms: {},
    },
  })
  // A NON-private entry (owned by the public Bot) still leaks the private Bot's
  // short display name when it appears as a route segment or mention.
  rt.noteFailure({
    source: 'api',
    text: 'GET /bots/Al/messages failed for @Al; plain prose about Al stays, Alone stays, almost stays',
    bot: 'Chief',
  })
  const [entry] = await rt.diagnostics.entries()
  assert.equal(entry.bot, 'Chief', 'the public owner is not redacted')
  assert.match(entry.text, /GET \/bots\/\[private Bot\]\/messages/)
  assert.match(entry.text, /@\[private Bot\]/)
  assert.match(entry.text, /prose about Al stays/, 'the short name in plain prose is not scrubbed in a non-private entry')
  assert.match(entry.text, /Alone stays/)
  assert.match(entry.text, /almost stays/)

  // One non-ASCII character names follow the same rule.
  rt.noteFailure({
    source: 'api',
    text: 'POST /rooms/秘/chat failed for @秘, but 秘 in prose stays',
    bot: 'Chief',
  })
  const [, second] = await rt.diagnostics.entries()
  assert.match(second.text, /POST \/rooms\/\[private Bot\]\/chat/)
  assert.match(second.text, /@\[private Bot\]/)
  assert.match(second.text, /but 秘 in prose stays/)
  await rt.stop()
})

test('an entry from a custom provider hides a model that starts with a known provider prefix', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-custom-prefixed-model-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: { pub: { id: 'pub', name: 'Chief', model: 'deepseek-official/deepseek-chat' } },
      mainBotIds: ['pub'],
      rooms: {},
    },
  })
  // `openai/internal-v1` LOOKS like a known provider's model ref, but the entry is
  // already attributed to a custom provider: the model string still identifies the
  // private deployment behind that gateway and must never be exported.
  rt.noteFailure({
    source: 'turn',
    text: 'call failed',
    bot: 'Chief',
    provider: 'corp-gateway',
    model: 'openai/internal-v1',
    appliedModel: 'anthropic/internal-v2',
    modelRef: 'google/internal-v3',
  })
  const [entry] = await rt.diagnostics.entries()
  assert.equal(entry.provider, 'custom/[hidden]')
  assert.equal(entry.model, 'custom/[hidden]')
  assert.equal(entry.appliedModel, 'custom/[hidden]')
  assert.equal(entry.modelRef, 'custom/[hidden]')
  await rt.stop()
})

test('custom provider and model identifiers are scrubbed inside structured log entries', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-custom-model-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: { pub: { id: 'pub', name: 'Chief', model: 'corp-gateway/internal-model' } },
      mainBotIds: ['pub'],
      rooms: {},
    },
  })
  rt.noteFailure({
    source: 'turn',
    text: 'corp-gateway/internal-model failed',
    bot: 'Chief',
    provider: 'corp-gateway',
    model: 'internal-model',
  })
  const [entry] = await rt.diagnostics.entries()
  assert.equal(entry.provider, 'custom/[hidden]')
  assert.equal(entry.model, 'custom/[hidden]')
  assert.equal(entry.text.includes('corp-gateway'), false)
  assert.equal(entry.text.includes('internal-model'), false)
  await rt.stop()
})

test('an entry from a custom provider hides a bare model name that is not in bot state', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-custom-bare-model-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: { pub: { id: 'pub', name: 'Chief', model: 'deepseek-official/deepseek-chat' } },
      mainBotIds: ['pub'],
      rooms: {},
    },
  })
  rt.noteFailure({
    source: 'turn',
    text: 'call failed',
    bot: 'Chief',
    provider: 'corp-gateway',
    model: 'unregistered-internal-model',
  })
  const [entry] = await rt.diagnostics.entries()
  assert.equal(entry.provider, 'custom/[hidden]')
  assert.equal(entry.model, 'custom/[hidden]')
  assert.equal(entry.model.includes('unregistered'), false)
  await rt.stop()
})

test('warnings send only cleaned text to the logger and stderr', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const values = ['synthetic-api-key-123456', 'synthetic-bearer-token-12345', 'synthetic-query-token-12345']
  const error = new Error(`api_key=${values[0]} Bearer ${values[1]} https://example.invalid/?token=${values[2]}`)
  error.stack = `${error.name}: ${error.message}\n    at fake (https://example.invalid/?token=${values[2]}:1:1)`
  const warnings = []
  const stderr = []
  const quiet = t.mock.method(console, 'error', (...args) => stderr.push(args.join(' ')))
  const rt = host(home, { config: { diagnosticsFile: false } })
  rt.ctx.logger.warn = (...args) => warnings.push(args)
  rt.warn('ds-bot: warning: %s', error)
  quiet.mock.restore()

  assert.equal(warnings[0][0], '%s')
  assert.match(warnings[0][1], /\[hidden\]/)
  assert.match(stderr[0], /\[hidden\]/)
  assert.match(stderr[0], /at fake/)
  for (const value of values) {
    assert.equal(warnings.flat().join('\n').includes(value), false)
    assert.equal(stderr.join('\n').includes(value), false)
  }
})

test('diagnostics append fallback redacts an error message', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const value = 'synthetic-api-key-append-123456'
  const stderr = []
  const quiet = t.mock.method(console, 'error', (...args) => stderr.push(args.join(' ')))
  const rt = host(home)
  const originalAppend = fsp.appendFile
  fsp.appendFile = async (path, ...args) => {
    if (path === join(home, 'logs', 'diagnostics.jsonl')) throw new Error(`synthetic append failure api_key=${value}`)
    return originalAppend(path, ...args)
  }
  syncBuiltinESMExports()
  try {
    rt.noteFailure({ text: 'synthetic entry' })
    await rt.diagnostics.clear()
  } finally {
    fsp.appendFile = originalAppend
    syncBuiltinESMExports()
    quiet.mock.restore()
  }
  assert.equal(stderr.join('\n').includes(value), false)
  assert.match(stderr.join('\n'), /api_key=\[hidden\]/)
})

// #226: a test removed `home` right after the stop while a warning was still being
// written there, and the removal failed with ENOTEMPTY.
test('a stop waits for the log writes queued before it, and nothing is written after it', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const log = join(home, 'logs', 'diagnostics.jsonl')
  const originalAppend = fsp.appendFile
  let reached
  const appending = new Promise((resolve) => { reached = resolve })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  fsp.appendFile = async (...args) => {
    reached()
    await gate
    return originalAppend(...args)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.appendFile = originalAppend
    syncBuiltinESMExports()
  })
  const rt = host(home)
  rt.warn('ds-bot: before the stop')
  await appending
  let stopped = false
  const stopping = rt.stop().then(() => { stopped = true })
  await Promise.resolve()
  assert.equal(stopped, false, 'the stop waits for the write in progress')
  release()
  await stopping
  assert.match(readFileSync(log, 'utf8'), /before the stop/)

  rt.warn('ds-bot: after the stop')
  await rt.diagnostics.clear()
  // A write queued after the stop would be part of what a second stop waits for.
  await rt.stop()
  const lines = readFileSync(log, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1, 'neither the warning nor the clear reached the file')
  assert.match(lines[0], /before the stop/)
  assert.equal((await rt.diagnostics.entries()).length, 0, 'the clear still empties the list in memory')
})

test('reportMarkdown says when nothing went wrong', () => {
  const text = reportMarkdown({ facts: { botVersion: '0.1.0', os: 'linux' } })
  assert.match(text, /No host errors recorded\./)
  assert.doesNotMatch(text, /DSH \|/)
})

test('errorCode tells refusals from DS Bot faults', () => {
  assert.equal(errorCode(new Error('Unknown Bot')), 'bot/refused')
  assert.equal(errorCode(new TypeError('x is undefined')), 'bot/internal')
  assert.equal(errorCode(Object.assign(new Error('no'), { code: 'ENOENT' })), 'bot/internal')
  assert.equal(errorCode(Object.assign(new Error('no'), { code: 'ERR_SQLITE_ERROR' })), 'bot/internal')
  assert.equal(errorCode(Object.assign(new Error('no'), { code: 'ERR_INVALID_ARG_TYPE' })), 'bot/internal')
  assert.equal(errorCode(Object.assign(new Error('no'), { code: 'bot/read-only' })), 'bot/read-only')
})

test('turnFailure drops AUTH messages and keeps the facts', () => {
  assert.deepEqual(turnFailure({ code: 'AUTH', message: 'bad key sk-12***34', status: 401 }), { code: 'AUTH', message: '', status: 401 })
  assert.deepEqual(turnFailure({ code: 'RATE_LIMIT', message: ' slow down ', requestId: 'r1' }), { code: 'RATE_LIMIT', message: 'slow down', requestId: 'r1' })
  assert.deepEqual(turnFailure(undefined), { code: 'UNKNOWN', message: '' })
  assert.equal(failureLine({ code: 'SERVER', status: 503, message: 'busy' }), 'SERVER 503: busy')
})

test('a 403 content audit is not an AUTH failure, and keeps its body and request id', () => {
  const body = 'upstream 403 request-id=00000000-0000-4000-8000-000000000000: {"error":{"message":"内容审计命中风险规则，请调整输入后重试","type":"content_policy_violation"}}'
  assert.deepEqual(turnFailure({ code: 'AUTH', status: 403, message: body }), {
    code: 'CONTENT_POLICY',
    message: body,
    status: 403,
    requestId: '00000000-0000-4000-8000-000000000000',
  })
  // A real auth failure keeps AUTH and still loses the provider text.
  assert.deepEqual(turnFailure({ code: 'AUTH', status: 401, message: 'invalid api key' }), { code: 'AUTH', message: '', status: 401 })
  // A 403 without an audit body stays as DSH classified it.
  assert.deepEqual(turnFailure({ code: 'AUTH', status: 403, message: 'forbidden' }), { code: 'AUTH', message: '', status: 403 })
  // A structured request id wins over one found in the text.
  assert.equal(turnFailure({ code: 'AUTH', status: 403, message: body, requestId: 'r1' }).requestId, 'r1')
})

function turnsHost() {
  let listener
  const delivered = []
  const noted = []
  const rt = {
    ctx: { on: (name, fn) => { if (name === 'session/event') listener = fn } },
    state: { exchangeTurns: {}, questions: {} },
    bots: { a: { id: 'a', name: 'Chief' }, b: { id: 'b', name: 'Writer' } },
    isBotSession: () => true,
    roomOf: () => undefined,
    groupOwners: new Map(),
    chatOwners: new Map(),
    botOf: id => rt.bots[id],
    selfOf: id => id,
    save: async () => {},
    deliver: async (args) => { delivered.push(args) },
    noteFailure: entry => noted.push(entry),
    warn() {},
    switchJobs: () => [],
    userWrote() {},
  }
  installTurns(rt)
  let seq = 0
  const emit = (id, type, data, session) => listener(session ?? { id }, { type, seq: ++seq, data })
  return { rt, emit, delivered, noted }
}

const failed = { kind: 'error', error: { code: 'SERVER', message: 'upstream busy', status: 503 } }

test('a failed reply to message_bot tells the sender instead of leaving it waiting', () => {
  const { emit, delivered, noted } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'hi' }], source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'a', exchangeId: 'x1' } })
  emit('b', 'turn/end', { turn: 1, reason: failed })
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].toId, 'a')
  assert.equal(delivered[0].role, 'reply')
  assert.equal(delivered[0].replyTo, 'x1')
  assert.match(delivered[0].text, /^Writer could not answer your message: its model call failed \(SERVER 503: upstream busy\)/)
  assert.deepEqual(noted.map(entry => [entry.source, entry.code, entry.bot, entry.where]), [['turn', 'SERVER', 'Writer', 'own chat']])
})

test('a failed group turn fails its waiter; a stopped one counts as no answer', () => {
  const { rt, emit } = turnsHost()
  rt.roomWaiters.set('r1', { resolve: () => assert.fail('resolved'), fail: failure => rt.roomWaiters.failed = failure })
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: [], source: { kind: SOURCE_KIND, role: 'room', exchangeId: 'r1' } })
  emit('b', 'turn/end', { turn: 1, reason: failed })
  assert.deepEqual(rt.roomWaiters.failed, { code: 'SERVER', message: 'upstream busy', status: 503 })

  let value
  rt.roomWaiters.set('r2', { resolve: reply => { value = reply }, fail: () => assert.fail('failed') })
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: [], source: { kind: SOURCE_KIND, role: 'room', exchangeId: 'r2' } })
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  assert.equal(value, null)
})

// The failures the repair card is for, as the client reads them from `bot.blocked`.
test('the failures that block a Bot are the ones only the user can fix', () => {
  assert.deepEqual([...BLOCKING_CODES], ['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID', 'LOCAL_AGENT_MISSING', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_QUOTA', 'LOCAL_AGENT_EXIT', 'LOCAL_AGENT_ERROR'])
})

test('a local-agent error is reported and blocks the Bot', () => {
  const { rt, emit, noted } = turnsHost()
  const session = { id: 'b', requestHeader: () => ({ config: { provider: 'local-acp-fake', model: 'default' } }) }
  const error = { code: 'LOCAL_AGENT_ERROR', message: 'the local agent failed' }
  emit('b', 'turn/start', { turn: 1 }, session)
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'error', error } }, session)
  assert.deepEqual(noted.map(entry => [entry.code, entry.text]), [[error.code, error.message]])
  assert.equal(rt.bots.b.blocked?.code, error.code)
  assert.equal(rt.bots.b.blocked?.provider, 'local-acp-fake')
})

test('a failure only the user can fix blocks its Bot with the facts, never the message, until a turn completes', () => {
  const { rt, emit } = turnsHost()
  const fail = (turn, error, session) => {
    emit('b', 'turn/start', { turn }, session)
    emit('b', 'turn/end', { turn, reason: { kind: 'error', error } }, session)
  }
  rt.bots.b.appliedModel = 'deepseek-official/deepseek-v4-flash'
  fail(1, { code: 'AUTH', message: 'bad key sk-12***34', status: 401, requestId: 'r1' })
  const { at, ...facts } = rt.bots.b.blocked
  assert.deepEqual(facts, { code: 'AUTH', status: 401, requestId: 'r1', provider: 'deepseek-official', sessionId: 'b' })
  assert.equal(typeof at, 'number')
  // The route of the request that failed names the provider.
  const account = { id: 'b', requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-v4-flash' } }) }
  fail(2, { code: 'ACCOUNT_TOKEN_INVALID', message: '' }, account)
  assert.deepEqual(Object.keys(rt.bots.b.blocked), ['code', 'provider', 'sessionId', 'at'])
  assert.equal(rt.bots.b.blocked.provider, 'deepseek-account')
  // A failure a retry can fix, or a stopped turn, leaves the block as it is.
  fail(3, { code: 'SERVER', message: 'busy', status: 503 })
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  assert.equal(rt.bots.b.blocked.code, 'ACCOUNT_TOKEN_INVALID')
  emit('b', 'turn/start', { turn: 5 })
  emit('b', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  assert.equal(rt.bots.b.blocked, undefined)
})

test('a greeting a key, a sign-in or a balance stopped is held again; one that failed otherwise is not', () => {
  const { rt, emit } = turnsHost()
  const held = []
  rt.chatOwners.set('b', 'b')
  rt.holdKickoffAgain = id => held.push(id)
  rt.userAnswered = () => {}
  const greet = (turn, error) => {
    emit('b', 'turn/start', { turn })
    emit('b', 'user/message', { content: [{ type: 'text', text: '[Bot team setup]\nhi' }], source: { kind: SOURCE_KIND, role: 'kickoff', exchangeId: `k${turn}` } })
    emit('b', 'turn/end', { turn, reason: { kind: 'error', error } })
  }
  greet(1, { code: 'QUOTA', message: 'Insufficient Balance', status: 402 })
  greet(2, { code: 'SERVER', message: 'busy', status: 503 })
  assert.deepEqual(held, ['b'])
})

test('a completed turn the user opened, or a Retry, answers the message a greeting was held for', () => {
  const { rt, emit } = turnsHost()
  const answered = []
  rt.chatOwners.set('b', 'b')
  rt.userAnswered = id => answered.push(id)
  const run = (turn, source) => {
    emit('b', 'turn/start', { turn })
    emit('b', 'user/message', { content: [{ type: 'text', text: 'hi' }], source })
    emit('b', 'turn/end', { turn, reason: { kind: 'completed' } })
  }
  run(1, { kind: 'user' })
  run(2, { kind: SOURCE_KIND, role: 'request', senderSessionId: 'a', exchangeId: 'x1' })
  run(3, { kind: SOURCE_KIND, role: 'continue', exchangeId: 'c1' })
  assert.deepEqual(answered, ['b', 'b'])
})

test('a key lifts the key failures of the providers that read it, a sign-in the account ones, nothing a balance', () => {
  const { rt } = turnsHost()
  const blocked = {
    official: { code: 'AUTH', provider: 'deepseek-official' },
    stepfun: { code: 'MISSING_CREDENTIAL', provider: 'stepfun' },
    unknown: { code: 'INVALID_CREDENTIAL' },
    keyless: { code: 'AUTH', provider: 'ollama' },
    account: { code: 'ACCOUNT_TOKEN_INVALID', provider: 'deepseek-account' },
    lapsed: { code: 'ACCOUNT_SIGNED_OUT', provider: 'deepseek-account' },
    balance: { code: 'QUOTA', provider: 'deepseek-official' },
    accountBalance: { code: 'ACCOUNT_QUOTA', provider: 'deepseek-account' },
  }
  const reset = () => {
    rt.state.bots = Object.fromEntries(Object.entries(blocked).map(([id, facts]) => [id, { id, name: id, blocked: { ...facts, at: 1 } }]))
  }
  const released = []
  rt.releaseKickoff = async (bot) => { released.push(bot.id); return false }
  rt.keyRefs = () => new Map([['deepseek-official', 'DEEPSEEK_API_KEY'], ['stepfun', 'STEPFUN_API_KEY']])
  const still = () => Object.values(rt.state.bots).filter(bot => bot.blocked !== undefined).map(bot => bot.id)

  reset()
  rt.unblockBots({ ref: 'DEEPSEEK_API_KEY' })
  assert.deepEqual(released, ['official', 'unknown', 'keyless'])
  assert.deepEqual(still(), ['stepfun', 'account', 'lapsed', 'balance', 'accountBalance'])

  released.length = 0
  reset()
  rt.unblockBots({ signedIn: true })
  assert.deepEqual(released, ['account', 'lapsed'])

  // With no provider map to read, any key may be the fix.
  released.length = 0
  reset()
  rt.keyRefs = () => { throw new Error('no settings') }
  rt.unblockBots({ ref: 'DEEPSEEK_API_KEY' })
  assert.deepEqual(released, ['official', 'stepfun', 'unknown', 'keyless'])

  // A provider listed with its key again lifts only what its missing key blocked.
  released.length = 0
  reset()
  rt.unblockBots({ keyed: new Set(['stepfun', 'deepseek-official', 'ollama']) })
  assert.deepEqual(released, ['stepfun'])

  released.length = 0
  reset()
  rt.unblockBots()
  assert.deepEqual(released, [])
  assert.equal(still().length, Object.keys(blocked).length)
})

test('a Bot saved with a null block is skipped when a fix lifts the others', () => {
  const { rt } = turnsHost()
  rt.state.bots = {
    empty: { id: 'empty', name: 'empty', blocked: null },
    official: { id: 'official', name: 'official', blocked: { code: 'AUTH', provider: 'deepseek-official', at: 1 } },
  }
  const released = []
  rt.releaseKickoff = async (bot) => { released.push(bot.id); return false }
  rt.keyRefs = () => new Map([['deepseek-official', 'DEEPSEEK_API_KEY']])
  for (const fix of [{ keyed: new Set(['deepseek-official']) }, { signedIn: true }, { ref: 'DEEPSEEK_API_KEY' }]) {
    assert.doesNotThrow(() => rt.unblockBots(fix))
  }
  assert.deepEqual(released, ['official'])
  assert.equal(rt.state.bots.official.blocked, undefined)
})

test('Retry adds no turn while a greeting is on its way or a turn runs in the Bot\'s chat', async () => {
  const { rt, emit, delivered } = turnsHost()
  rt.chatOf = id => id
  rt.releaseKickoff = async () => false
  let out = true
  rt.greetingOut = () => out
  await rt.resumeBot(rt.bots.b)
  out = false
  emit('b', 'turn/start', { turn: 1 })
  await rt.resumeBot(rt.bots.b)
  assert.equal(delivered.length, 0)
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await rt.resumeBot(rt.bots.b)
  assert.deepEqual(delivered.map(args => args.role), ['continue'])
})

// #637: the route a refused turn ran on is read from the Session's request header,
// not from the Bot's record — a group Session may carry another Bot's route.
test('a turn refused for not being a model endpoint refuses that route', () => {
  const { rt, emit } = turnsHost()
  const calls = []
  rt.routeRefused = async (ref, bot) => { calls.push([ref, bot?.id]) }
  const session = { id: 'b', requestHeader: () => ({ config: { provider: 'external', model: 'default' } }) }
  emit('b', 'turn/start', { turn: 1 }, session)
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'HOSTED_ENGINE_ROUTE', message: 'provider "external" is a hosted loop engine route, not a model endpoint' } } }, session)
  assert.deepEqual(calls, [['external/default', 'b']])
  // An ordinary failure takes no such path.
  emit('b', 'turn/start', { turn: 2 }, session)
  emit('b', 'turn/end', { turn: 2, reason: failed }, session)
  assert.equal(calls.length, 1)
})

// #1937: the first sign that a Session's selection names a provider with no adapter is
// a turn that fails before its request leaves. The Bot's model is applied again there,
// which rewrites the selection, so the next turn can run.
test('a turn refused for a Session with no adapter applies the Bot model again', () => {
  const { rt, emit } = turnsHost()
  const calls = []
  rt.reapplyModel = async (bot, sessionId) => { calls.push([bot?.id, sessionId]) }
  const session = { id: 'b', requestHeader: () => ({ config: { provider: 'gone', model: 'x' } }) }
  emit('b', 'turn/start', { turn: 1 }, session)
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'NO_ADAPTER', message: 'no adapter registered for provider "gone"' } } }, session)
  assert.deepEqual(calls, [['b', 'b']])
  // A model DSH no longer serves is the same kind of failure.
  emit('b', 'turn/start', { turn: 2 }, session)
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'UNKNOWN_MODEL', message: 'unknown model' } } }, session)
  assert.deepEqual(calls, [['b', 'b'], ['b', 'b']])
  // An ordinary failure takes no such path.
  emit('b', 'turn/start', { turn: 3 }, session)
  emit('b', 'turn/end', { turn: 3, reason: failed }, session)
  assert.equal(calls.length, 2)
  // A group's own Session heals its selection with force too.
  const room = { id: 'r1', members: ['b'] }
  const roomCalls = []
  rt.roomOf = id => (id === 'r1' ? room : undefined)
  rt.selectRoomSession = async (sessionId, target, options) => { roomCalls.push([sessionId, target?.id, options?.force]) }
  const roomSession = { id: 'r1', requestHeader: () => ({ config: { provider: 'gone', model: 'x' } }) }
  emit('r1', 'turn/start', { turn: 1 }, roomSession)
  emit('r1', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'NO_ADAPTER', message: 'no adapter registered for provider "gone"' } } }, roomSession)
  assert.deepEqual(roomCalls, [['r1', 'r1', true]])
})

test('a turn start retries a model that failed to apply before it', () => {
  const { rt, emit } = turnsHost()
  const calls = []
  rt.retryModel = async botId => { calls.push(botId) }
  emit('b', 'turn/start', { turn: 1 })
  assert.deepEqual(calls, ['b'])
})

test('issueUrl fills the issue form, keeps the versions when the errors are too long, and falls back to the clipboard', async () => {
  const { issueUrl } = await import('../src/client/diagnostics.js')
  const base = 'https://github.com/Fei-Craft/DS-Bot/issues/new'
  const short = issueUrl(base, { what: 'Writer failed\nin the group', diagnostics: '| DS Bot | 0.1.0 |' })
  assert.equal(short.inline, true)
  const params = new URL(short.url).searchParams
  assert.equal(params.get('template'), 'bug.yml')
  assert.equal(params.get('title'), 'Writer failed')
  assert.equal(params.get('what'), 'Writer failed\nin the group')
  assert.equal(params.get('diagnostics'), '| DS Bot | 0.1.0 |')
  const long = issueUrl(base, { diagnostics: '错误'.repeat(2000) })
  assert.equal(long.inline, false)
  assert.ok(long.url.length < 7000)
  assert.match(new URL(long.url).searchParams.get('diagnostics'), /clipboard/)
  assert.equal(new URL(long.url).searchParams.has('title'), false)
  const table = '| | |\n|---|---|\n| DS Bot | 0.1.2 |\n| DSH | 0.2.0 |'
  const errors = issueUrl(base, { what: 'Writer failed', diagnostics: `${table}\n\nRecent host errors:\n${'错误'.repeat(2000)}` })
  assert.equal(errors.inline, false)
  assert.ok(errors.url.length < 7000)
  const kept = new URL(errors.url).searchParams.get('diagnostics')
  assert.ok(kept.startsWith(`${table}\n\n`))
  assert.match(kept, /clipboard: paste them below this line/)
  assert.doesNotMatch(kept, /错误/)
})

test('a browser error is noted once, repeats are counted, and clear empties the list', async () => {
  const { noteClientError, markNoted, clientErrors, clearClientErrors } = await import('../src/client/diagnostics.js')
  clearClientErrors()
  const shown = markNoted(new Error('Could not reach DSH.'))
  noteClientError('menu', shown)
  assert.equal(clientErrors().length, 0)
  const failed = new Error('HTTP 502')
  noteClientError('state', failed)
  noteClientError('menu', failed)
  noteClientError('state', new Error('HTTP 502'))
  assert.deepEqual(clientErrors().map(entry => entry.text), ['state: HTTP 502 (×2)'])
  clearClientErrors()
  assert.equal(clientErrors().length, 0)
})

test('cleanText redacts query credentials with balanced parens, IPv6 file URIs, known-root ?/# filenames, and URL-encoded short private names', () => {
  // Balanced and unbalanced parens inside query values stay part of the credential; outer wrapping `)` stays outside.
  assert.equal(
    cleanText('GET https://example.test/?token=demo(fake-tail)&v=1 and ?token=demo)fake-tail&v=1 (https://example.test/?token=abc)'),
    'GET https://example.test/?token=[hidden]&v=1 and ?token=[hidden]&v=1 (https://example.test/?token=[hidden])',
  )
  // Standalone password / API-key fields must redact `&` and `#` suffixes instead of truncating at query delimiters.
  assert.equal(
    cleanText('password: my&secret#123 api_key=abc&def#ghi https://example.test/?api_key=abc123&v=1'),
    'password: [hidden] api_key=[hidden] https://example.test/?api_key=[hidden]&v=1',
  )

  // IPv6 authority `[::1]` is NOT a redaction placeholder: the local file path MUST be redacted,
  // including when the path after `[::1]` equals a known root.
  assert.equal(
    cleanText('open file://[::1]/Users/Shared/secret.txt'),
    'open file://[path]',
  )
  assert.equal(
    cleanText('open file://[::1]/Users/Shared/work', { paths: [['/Users/Shared/work', '[workspace]']] }),
    'open file://[path]',
  )

  // Known root matching must not terminate at `?` or `#` on plain paths and leak the filename suffix,
  // even for single-segment roots like `/workspace`, while preserving host-qualified `file://` and `https://` URIs
  // (including `;`-delimited path segments) and still redacting braced roots like `{/project}`.
  const knownRootOut = cleanText(
    'read /Users/Shared/work?secret#file and /workspace?private-note#draft and {/project} and [https://example.test],/project and file://example.test/workspace?ok=1 and https://example.test/path;/workspace?ok=1',
    { paths: [['/Users/Shared/work', '[workspace]'], ['/workspace', '[workspace]'], ['/project', '[workspace]']] },
  )
  assert.equal(knownRootOut, 'read [path] and [path] and {[workspace]} and [https://example.test],[workspace] and file://[path]?ok=1 and https://example.test/path;/workspace?ok=1')
  assert.doesNotMatch(knownRootOut, /secret|private-note|draft/)

  // URL-encoded short private Bot name in a route segment is redacted even on non-private logs.
  const encodedRoute = cleanText('GET /bots/%E7%A7%98/messages and GET /bots/%e7%a7%98/status', {
    replacements: [['秘', '[private Bot]', 'name']],
  })
  assert.equal(encodedRoute, 'GET /bots/[private Bot]/messages and GET /bots/[private Bot]/status')
})

test('cleanText redacts query authorization, Bearer/Basic decoded & encoded forms, and preserves unrelated query params', () => {
  // 1. `?authorization=` opaque token and decoded/encoded Bearer & Basic tokens.
  assert.equal(
    cleanText('GET https://example.test/?authorization=OpaqueToken123&mode=preview', { home: '' }),
    'GET https://example.test/?authorization=[hidden]&mode=preview',
  )
  assert.equal(
    cleanText('GET https://example.test/?auth=Bearer secretToken123&mode=preview', { home: '' }),
    'GET https://example.test/?auth=[hidden]&mode=preview',
  )
  assert.equal(
    cleanText('GET https://example.test/?auth=Bearer secret(tail)&mode=preview (https://example.test/?auth=Basic YTox)', { home: '' }),
    'GET https://example.test/?auth=[hidden]&mode=preview (https://example.test/?auth=[hidden])',
  )
  assert.equal(
    cleanText('GET https://example.test/?auth=Bearer%20abc%2Fdefsecret&mode=preview and ?other=Bearer%20secretToken123&other2=Basic+YTox&v=1', { home: '' }),
    'GET https://example.test/?auth=[hidden]&mode=preview and ?other=Bearer%20[hidden]&other2=Basic+[hidden]&v=1',
  )
  assert.equal(
    cleanText('Authorization: Basic YTox and Authorization: Bearer secretToken123 and Authorization: Opaque&tail#frag', { home: '' }),
    'Authorization: Basic [hidden] and Authorization: Bearer [hidden] and Authorization: [hidden]',
  )
  // Idempotent on second clean pass.
  const cleanedAuth = cleanText('Authorization: Bearer secretToken123 and Authorization: Basic YTox', { home: '' })
  assert.equal(cleanText(cleanedAuth, { home: '' }), cleanedAuth)

  // 2. Non-credential query keys containing `password`/`secret` substrings must not swallow neighboring params.
  assert.equal(
    cleanText('GET https://example.test/?show_password=false&mode=preview&my.password=false&view=1', { home: '' }),
    'GET https://example.test/?show_password=false&mode=preview&my.password=false&view=1',
  )
  // Standalone credential fields still consume `&` and `#` (even `&k=v`-shaped passwords).
  assert.equal(
    cleanText('password=foo&bar=baz api_key=abc&def#ghi', { home: '' }),
    'password=[hidden] api_key=[hidden]',
  )
})

test('cleanText scrubs URL-encoded private names in query values and avoids prose over-redaction for short/generic custom model parts', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-query-model-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: {
        pub: { id: 'pub', name: 'Chief', model: 'gw/chat', appliedModel: 'ai/in' },
        priv: { id: 'priv', name: '秘', private: true, model: 'deepseek/deepseek-chat' },
      },
      mainBotIds: ['pub'],
      rooms: {
        r1: { id: 'r1', name: 'Secret Council', members: ['pub', 'priv'] },
      },
    },
  })
  rt.noteFailure({
    source: 'api',
    text: 'GET /api/rooms?room=Secret%20Council&alt=Secret+Council&bot=%e7%a7%98&ok=1 failed in own chat for gw/chat and ai/in (provider=gw model=chat provider=ai model=in)',
    bot: 'Chief',
    where: 'own chat',
    provider: 'gw',
    model: 'chat',
  })
  const [entry] = await rt.diagnostics.entries()
  assert.equal(entry.where, 'own chat', 'generic custom model part `chat` must not corrupt `own chat`')
  assert.equal(entry.provider, 'custom/[hidden]')
  assert.equal(entry.model, 'custom/[hidden]')
  assert.equal(entry.text.includes('Secret%20Council'), false)
  assert.equal(entry.text.includes('Secret+Council'), false)
  assert.equal(entry.text.includes('%e7%a7%98'), false)
  assert.equal(entry.text.includes('gw/chat'), false)
  assert.equal(entry.text.includes('ai/in'), false)
  assert.match(entry.text, /\?room=\[private group\]&alt=\[private group\]&bot=\[private Bot\]&ok=1/)
  assert.match(entry.text, /failed in own chat for custom\/\[hidden\] and custom\/\[hidden\]/)
  assert.match(entry.text, /\(provider=custom\/\[hidden\] model=custom\/\[hidden\] provider=custom\/\[hidden\] model=custom\/\[hidden\]\)/)
  await rt.stop()
})

test('noteFailure deep-sanitizes arbitrary extended fields and blocks telemetry.noteError for private sources without sessionId', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-extra-fields-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const telemetryCalls = []
  const rt = host(home, {
    telemetry: { noteError: payload => telemetryCalls.push(payload) },
    state: {
      bots: {
        pub: { id: 'pub', name: 'Chief', model: 'deepseek/deepseek-chat' },
        priv: { id: 'priv', name: 'PrivateDiary', private: true, workDir: '/private/diary' },
      },
      mainBotIds: ['pub'],
      rooms: {
        rPriv: { id: 'rPriv', name: 'Secret Council', members: ['pub', 'priv'] },
      },
      privateArchives: [
        { id: 'arch-1', name: 'OldDiary', archivePath: '/private/archives/arch-1', sessionIds: ['as-1'] },
      ],
    },
  })

  const cyclic = { label: 'PrivateDiary', url: new URL('https://u:p@example.test/?authorization=OpaqueSecret123&ok=1') }
  cyclic.self = cyclic
  const nullProto = Object.assign(Object.create(null), { secret: 'sk-abcdef123456', path: '/Users/Shared/secret.txt' })

  // 1. Private group identified ONLY via `where` (no sessionId, no bot/botId) must NOT call telemetry.noteError,
  //    and extended fields (nested objects, arrays, null-proto, URL, Error, cycles) must be sanitized before disk write.
  rt.noteFailure({
    source: 'turn',
    text: 'group turn error',
    where: 'group "Secret Council"',
    detail: 'token Bearer secretToken123 at /private/diary/note.md',
    nested: { list: ['PrivateDiary', nullProto], err: new Error('fail at /Users/Shared/key.pem'), cyclic },
  })
  // 2. Private archive identified ONLY via `where` or `archiveId` (no sessionId) must also be gated from telemetry.
  rt.noteFailure({
    source: 'host',
    text: 'archive load failed',
    where: '/private/archives/arch-1',
    archiveDetail: 'OldDiary sk-9876543210ab',
  })
  rt.noteFailure({
    source: 'host',
    text: 'archive cleanup failed',
    archiveId: 'arch-1',
  })
  // 3. Public error still reaches telemetry.noteError while its extended fields are still sanitized.
  rt.noteFailure({
    source: 'host',
    text: 'public failure',
    bot: 'Chief',
    where: 'own chat',
    extra: { raw: 'https://example.test/?authorization=PublicLeak123&ok=1' },
  })

  await rt.stop()
  assert.equal(telemetryCalls.length, 1, 'only the non-private error may reach telemetry.noteError')
  assert.equal(telemetryCalls[0].bot, 'Chief')

  const rawLog = readFileSync(join(home, 'logs', 'diagnostics.jsonl'), 'utf8')
  for (const leaked of ['PrivateDiary', 'Secret Council', 'OldDiary', 'arch-1', 'secretToken123', 'OpaqueSecret123', 'PublicLeak123', 'sk-abcdef123456', 'sk-9876543210ab', '/private/diary', '/private/archives', '/Users/Shared', 'u:p']) {
    assert.equal(rawLog.includes(leaked), false, `diagnostics.jsonl leaked: ${leaked}`)
  }
  const [first, , , fourth] = await host(home, { state: rt.state }).diagnostics.entries()
  assert.equal(first.nested.cyclic.self, '[circular]')
  assert.equal(first.nested.list[1].secret, 'sk-[hidden]')
  assert.equal(fourth.extra.raw, 'https://example.test/?authorization=[hidden]&ok=1')
})

test('cleanText and diagnostics report handle pathological Bearer/Basic and key=value inputs in linear time (ReDoS)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-redos-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const pathological = [
    `Bearer${' '.repeat(200)}!`,
    `Basic${'\t'.repeat(200)}!`,
    `Bearer${'%20'.repeat(200)}!`,
    `Bearer${'+++ '.repeat(200)}!`,
    `authorization=Bearer${' '.repeat(200)}!`,
    `authorization=Basic${' '.repeat(200)}"`,
    `authorization=${' '.repeat(200)}Basic${' '.repeat(200)}"`,
    `Bearer${' '.repeat(200)}[hidden]`,
  ]
  const started = performance.now()
  for (const sample of pathological) cleanText(sample, { home: '' })
  const elapsed = performance.now() - started
  assert.ok(elapsed < 50, `pathological credential inputs must finish in linear time (<50ms), took ${elapsed.toFixed(1)}ms`)

  const rt = host(home, { config: { diagnosticsFile: false } })
  const reportStarted = performance.now()
  const report = await rt.diagnostics.report({
    clientErrors: pathological.map((text, index) => ({ time: index + 1, text })),
  })
  const reportElapsed = performance.now() - reportStarted
  assert.ok(reportElapsed < 100, `diagnostics.report must not stall on pathological client errors (<100ms), took ${reportElapsed.toFixed(1)}ms`)
  assert.match(report.markdown, /Recent browser errors/)
  await rt.stop()
})

test('cleanText redacts percent-encoded private names in JSON/prose and encoded custom model fragments while preserving safe prose', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-encoded-names-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})

  // Multi-char percent-encoded private names match in JSON, prose, and encoded sentences,
  // while word boundaries keep unrelated encoded words like `login%20as` or `alpha%20beta` intact.
  const jsonAndProse = cleanText(
    '{"team": "Secret%20Council", "alt": "Secret+Council", "cn": "%e7%a7%81%e5%af%86", "msg": "in%20Secret%20Council%20chat", "safe1": "login%20as", "safe2": "alpha%20beta", "math": "a+b"}',
    {
      home: '',
      replacements: [
        ['Secret Council', '[private group]', 'name'],
        ['私密', '[private Bot]', 'name'],
        ['in a', '[private group]', 'name'],
        ['a b', '[private Bot]', 'name'],
      ],
    },
  )
  assert.equal(jsonAndProse.includes('Secret%20Council'), false)
  assert.equal(jsonAndProse.includes('Secret+Council'), false)
  assert.equal(jsonAndProse.includes('%e7%a7%81%e5%af%86'), false)
  assert.match(jsonAndProse, /"team": "\[private group\]"/)
  assert.match(jsonAndProse, /"alt": "\[private group\]"/)
  assert.match(jsonAndProse, /"cn": "\[private Bot\]"/)
  assert.match(jsonAndProse, /"msg": "in%20\[private group\]%20chat"/)
  assert.match(jsonAndProse, /"safe1": "login%20as"/)
  assert.match(jsonAndProse, /"safe2": "alpha%20beta"/)
  assert.match(jsonAndProse, /"math": "a\+b"/)

  const rt = host(home, {
    state: {
      bots: {
        pub: { id: 'pub', name: 'Chief', model: 'corp-gw/internal model', appliedModel: '内部网关/私密模型' },
        pubGeneric: { id: 'pubGeneric', name: 'Helper', model: 'gw/own chat', appliedModel: 'corp/私' },
        priv: { id: 'priv', name: '秘', private: true, sessionId: 'priv-sess', model: 'deepseek/deepseek-chat' },
      },
      mainBotIds: ['pub'],
      rooms: {
        rPriv: { id: 'rPriv', name: 'Secret Council', members: ['pub', 'priv'] },
      },
    },
  })

  // 1. Strict private-source entry redacts both multi-char and 1-char percent-encoded private names in JSON/prose.
  rt.noteFailure({
    source: 'turn',
    text: '{"team": "Secret%20Council", "bot": "%E7%A7%98", "lower": "%e7%a7%98"} failed for Secret%20Council',
    bot: '秘',
    sessionId: 'priv-sess',
    where: 'group "Secret Council"',
  })
  // 2. Public entry scrubs percent-encoded custom model fragments (spaces, slashes, non-ASCII)
  //    in JSON, prose, and URLs, while keeping normal prose (`own chat`) and unrelated non-private percent words (`%E7%A7%98%E9%92%A5`) intact.
  rt.noteFailure({
    source: 'api',
    text: 'failed in own chat: {"team": "Secret%20Council", "model": "internal%20model", "alt": "internal+model", "ref1": "corp-gw%2Finternal%20model", "ref2": "corp-gw/internal%20model", "prov": "%E5%86%85%E9%83%A8%E7%BD%91%E5%85%B3", "cnModel": "%e7%a7%81%e5%af%86%e6%a8%a1%e5%9e%8b", "generic": "own%20chat", "shortCn": "%E7%A7%81"} model=own%20chat provider=%E7%A7%81 GET /models/%E7%A7%81 GET /docs/%E7%A7%98%E9%92%A5',
    bot: 'Chief',
    where: 'own chat',
  })

  const [privateEntry, publicEntry] = await rt.diagnostics.entries()
  for (const leaked of ['Secret%20Council', '%E7%A7%98', '%e7%a7%98']) {
    assert.equal(privateEntry.text.includes(leaked), false, `private entry leaked: ${leaked}`)
  }
  assert.match(privateEntry.text, /"team": "\[private group\]"/)
  assert.match(privateEntry.text, /"bot": "\[private Bot\]"/)
  assert.match(privateEntry.text, /"lower": "\[private Bot\]"/)

  assert.equal(publicEntry.where, 'own chat')
  assert.match(publicEntry.text, /^failed in own chat:/)
  for (const leaked of [
    'Secret%20Council',
    'internal%20model',
    'internal+model',
    'corp-gw%2Finternal%20model',
    'corp-gw/internal%20model',
    '%E5%86%85%E9%83%A8%E7%BD%91%E5%85%B3',
    '%e7%a7%81%e5%af%86%e6%a8%a1%e5%9e%8b',
  ]) {
    assert.equal(publicEntry.text.includes(leaked), false, `public entry leaked: ${leaked}`)
  }
  assert.match(publicEntry.text, /"model": "custom\/\[hidden\]"/)
  assert.match(publicEntry.text, /"alt": "custom\/\[hidden\]"/)
  assert.match(publicEntry.text, /"ref1": "custom\/\[hidden\]"/)
  assert.match(publicEntry.text, /"ref2": "custom\/\[hidden\]"/)
  assert.match(publicEntry.text, /"prov": "custom\/\[hidden\]"/)
  assert.match(publicEntry.text, /"cnModel": "custom\/\[hidden\]"/)
  assert.match(publicEntry.text, /model=custom\/\[hidden\]/)
  assert.match(publicEntry.text, /provider=custom\/\[hidden\]/)
  assert.match(publicEntry.text, /GET \/models\/custom\/\[hidden\]/)
  assert.match(publicEntry.text, /GET \/docs\/%E7%A7%98%E9%92%A5/, 'unrelated non-private percent-encoded word must not be corrupted by 1-char private name')

  // Second clean pass via report() must remain idempotent with no nested placeholders.
  const report = await rt.diagnostics.report()
  assert.doesNotMatch(report.markdown, /\[private \[private|custom\/\[hidden\]\/\[hidden\]/)
  await rt.stop()
})

test('entryLine suppresses persisted auth-like turn provider text while keeping 403 content policy details', () => {
  const base = { time: Date.UTC(2026, 11, 2, 10, 0, 0), level: 'error', source: 'turn', bot: 'Chief', where: 'own chat' }
  const http401 = entryLine({ ...base, code: 'HTTP_401', status: 401, text: 'invalid key sk-persisted-secret' })
  assert.doesNotMatch(http401, /sk-persisted-secret/)
  assert.match(http401, /the model call failed/)
  const unknown403 = entryLine({ ...base, code: 'UNKNOWN', status: 403, text: 'forbidden key sk-persisted-403' })
  assert.doesNotMatch(unknown403, /sk-persisted-403/)
  const policy403 = entryLine({ ...base, code: 'CONTENT_POLICY', status: 403, text: 'content_policy_violation: blocked' })
  assert.match(policy403, /content_policy_violation/)
})

test('cleanText redacts auth_token variants, nested Authorization/URL forms, and unencoded @ in URL passwords', () => {
  const input = [
    'wss://user:fake-p@ssword@relay.example.test/v1/link?auth_token=fake-live-secret&authtoken=fake-flat&auth-token=fake-hyphen&api_token=fake-apitok&bearer_token=fake-btok&private_key=fake-pkey',
    'auth_token=fake-kv-secret auth-token=fake-kv-hyphen authtoken=fake-kv-flat "private_key": "fake-json-pkey"',
    'Authorization: Bearer https://user:fake-p@ssword@relay.example.test/?auth_token=fake-nested',
    'https://proxy.example.test/err?next=wss%3A%2F%2Frelay.example.test%2Fv1%2Flink%3Fauth_token%3Dfake-enc-secret%26ok%3D1',
    '{"url": "wss://relay.example.test", "email": "alice@example.com"} wss://relay.example.test/users/bob@example.com?email=carol@example.com#dave@example.com [custom-relay]',
  ].join('\n')
  const out = cleanText(input, { home: '', replacements: [['relay', '[private Bot]', 'name']] })
  for (const leaked of [
    'fake-p@ssword', 'ssword', 'fake-live-secret', 'fake-flat', 'fake-hyphen',
    'fake-apitok', 'fake-btok', 'fake-pkey', 'fake-kv-secret', 'fake-kv-hyphen',
    'fake-kv-flat', 'fake-json-pkey', 'fake-nested', 'fake-enc-secret',
  ]) {
    assert.equal(out.includes(leaked), false, `cleanText leaked ${leaked}: ${out}`)
  }
  assert.match(out, /wss:\/\/\[hidden\]@/)
  assert.match(out, /auth_token=\[hidden\]&authtoken=\[hidden\]&auth-token=\[hidden\]/)
  assert.match(out, /Authorization: Bearer \[hidden\]/)
  assert.match(out, /%3Fauth_token%3D\[hidden\]%26ok%3D1/)
  assert.match(out, /"email": "alice@example\.com"/)
  assert.match(out, /\/users\/bob@example\.com\?email=carol@example\.com#dave@example\.com/)
  assert.match(out, /\[custom-relay\]/, 'atomic [custom-relay] placeholder must not be corrupted by private name replacement')
})

test('cleanText closes nested encoded query, encoded userinfo, query whitespace, key-value ;/)/quote/Cookie, and JWT ReDoS edge cases', () => {
  const input = [
    'https://proxy.example.test/err?u=https%3A%2F%2Fproxy.example.test%2Ferr%3Fnext%3D%3Fauth_token%3Dfake-nested-enc',
    'connect wss%3A%2F%2Fuser%3Afake-enc-pass%40relay.example.test%2Fv1%2Flink%3Ftoken%3Dfake-enc-query',
    'wss%3A%2F%2Frelay.example.test%2Fusers%2Fbob%40example.com',
    'wss://relay.example.test/v1/link?auth_token=\nfake-nl-secret&ok=1',
    'wss://relay.example.test/v1/link?auth_token =fake-sp-secret&ok=2',
    'password=abc;defgh password=ab)cd123 password=abcdef;ghijkl secret=hunter2;admin999 (password=outerParen123)',
    'token="abc123,def456" Cookie: sid=aaaaaa; sessionid=bbbbbb; tok=cccccc',
  ].join('\n')
  const out = cleanText(input, { home: '' })
  for (const leaked of [
    'fake-nested-enc', 'fake-enc-pass', 'fake-enc-query',
    'fake-nl-secret', 'fake-sp-secret',
    'abc;defgh', 'ab)cd123', 'ghijkl', 'hunter2', 'admin999', 'outerParen123',
    'abc123', 'def456', 'aaaaaa', 'bbbbbb', 'cccccc',
  ]) {
    assert.equal(out.includes(leaked), false, `cleanText leaked ${leaked}: ${out}`)
  }
  assert.match(out, /%3Fnext%3D%3Fauth_token%3D\[hidden\]/)
  assert.match(out, /wss%3A%2F%2F\[hidden\]%40relay\.example\.test%2Fv1%2Flink%3Ftoken%3D\[hidden\]/)
  assert.match(out, /wss%3A%2F%2Frelay\.example\.test%2Fusers%2Fbob%40example\.com/)
  assert.match(out, /\?auth_token=\n\[hidden\]&ok=1/)
  assert.match(out, /\?auth_token =\[hidden\]&ok=2/)
  assert.match(out, /password=\[hidden\] password=\[hidden\] password=\[hidden\] secret=\[hidden\] \(password=\[hidden\]\)/)
  assert.match(out, /token="\[hidden\]" Cookie: \[hidden\]/)

  // JWT ReDoS check on 64 KiB repeated `'eyJ-'` string (diagnostics.js must stay linear, not quadratic).
  const started = performance.now()
  cleanText('eyJ-'.repeat(16_000), { home: '' })
  const elapsed = performance.now() - started
  assert.ok(elapsed < 1000, `JWT cleanText must not backtrack quadratically (<1000ms), took ${elapsed.toFixed(1)}ms`)
})

test('cleanText redacts %XX/+ prefixed encoded userinfo, non-Bearer Authorization headers, and bracketed credentials while preserving placeholders', () => {
  const input = [
    'https://proxy.example/err?msg=dial%20wss%3A%2F%2Falice%3Asupersecret1%40relay.example%2Fv1%2Flink',
    'https://proxy.example/err?detail=target%3Dwss%3A%2F%2Falice%3Asupersecret2%40relay.example',
    'cannot_connect+wss%3A%2F%2Falice%3Asupersecret3%40relay.example',
    'Authorization: Token my_secret_token_12345 (HTTP 401)',
    'Authorization: ApiKey my_secret_98765',
    'Proxy-Authorization: Negotiate YIIFsecretblob==',
    'Proxy-Authorization: NTLM TlRMTVNTUAABAAAAB4IIog==',
    'Authorization: Digest username="alice", realm="corp", nonce="dcd98b71", response="deadbeef1234"',
    'Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261225/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=fe5f80f77d5fa3beca038a248ff027d0',
    'Authorization: OAuth oauth_consumer_key="ck123", oauth_token="tok456", oauth_signature="sig789"',
    'Authorization: CustomScheme custom_secret_xyz (HTTP 403)',
    'connection failed [token=supersecret4] [password=hunter2] [x-api-key: mysecret5] ["token": "supersecret6"] ["password=hunter3"] [secret=rawsec7] [secret: spacedsec8]',
    'file://[secret:DEMO]/path;token=fileurisek9',
    'saved [secret:DEMO] [secret:name] [redacted:x] [hidden] [custom-relay]',
  ].join('\n')

  const out = cleanText(input, { home: '' })
  for (const leaked of [
    'supersecret1', 'supersecret2', 'supersecret3', 'supersecret4', 'supersecret6',
    'my_secret_token_12345', 'my_secret_98765', 'YIIFsecretblob', 'TlRMTVNTUAABAAAAB4IIog',
    'dcd98b71', 'deadbeef1234', 'AKIAIOSFODNN7EXAMPLE', 'fe5f80f77d5fa3beca038a248ff027d0',
    'ck123', 'tok456', 'sig789', 'custom_secret_xyz',
    'hunter2', 'mysecret5', 'hunter3', 'rawsec7', 'spacedsec8', 'fileurisek9',
  ]) {
    assert.equal(out.includes(leaked), false, `cleanText leaked ${leaked}:\n${out}`)
  }

  assert.match(out, /dial%20wss%3A%2F%2F\[hidden\]%40relay\.example/)
  assert.match(out, /target%3Dwss%3A%2F%2F\[hidden\]%40relay\.example/)
  assert.match(out, /cannot_connect\+wss%3A%2F%2F\[hidden\]%40relay\.example/)
  assert.match(out, /Authorization: Token \[hidden\] \(HTTP 401\)/)
  assert.match(out, /Authorization: ApiKey \[hidden\]/)
  assert.match(out, /Proxy-Authorization: Negotiate \[hidden\]/)
  assert.match(out, /Proxy-Authorization: NTLM \[hidden\]/)
  assert.match(out, /Authorization: Digest \[hidden\]/)
  assert.match(out, /Authorization: AWS4-HMAC-SHA256 \[hidden\]/)
  assert.match(out, /Authorization: OAuth \[hidden\]/)
  assert.match(out, /Authorization: \[hidden\] \(HTTP 403\)/)
  assert.match(out, /\[token=\[hidden\]\] \[password=\[hidden\]\] \[x-api-key: \[hidden\]\] \["token": "\[hidden\]"\] \["password=\[hidden\]"\] \[secret=\[hidden\]\] \[secret: \[hidden\]\]/)
  assert.match(out, /file:\/\/\[secret:DEMO\]\/path;token=\[hidden\]/)
  assert.match(out, /saved \[secret:DEMO\] \[secret:name\] \[redacted:x\] \[hidden\] \[custom-relay\]/)

  // Re-running cleanText (as report() does on stored entries) must be idempotent.
  assert.equal(cleanText(out, { home: '' }), out)
})

test('cleanText redacts CLI flag credentials and backslash-escaped JSON/quoted credentials without breaking non-flag keys or placeholders', () => {
  // 1. CLI flags (`--token=`, `--password=`, `--api-key=`, `--client-secret=`, `-password=`)
  //    are redacted while hyphenated non-flag keys (`non-secret=ok`, `123-secret=ok`) stay intact.
  const cliInput = [
    'Command failed: tool',
    '--token=mySecret123',
    '--password=hunter2',
    '--api-key=customKey999',
    '--client-secret=cliClientSec42',
    '-password=shortFlagPass',
    '--token="quoted flag secret"',
    '--password=\'single quoted pass\'',
    '--token=\\"escapedFlagSecret\\"',
    'non-secret=ok',
    '123-secret=ok',
    'my_non-token=ok',
    '--code=1006',
  ].join(' ')
  const cliOut = cleanText(cliInput, { home: '' })
  for (const leaked of [
    'mySecret123', 'hunter2', 'customKey999', 'cliClientSec42',
    'shortFlagPass', 'quoted flag secret', 'single quoted pass', 'escapedFlagSecret',
  ]) {
    assert.equal(cliOut.includes(leaked), false, `cleanText CLI flag leaked ${leaked}: ${cliOut}`)
  }
  assert.equal(
    cliOut,
    'Command failed: tool --token=[hidden] --password=[hidden] --api-key=[hidden] --client-secret=[hidden] -password=[hidden] --token="[hidden]" --password=\'[hidden]\' --token=\\"[hidden]\\" non-secret=ok 123-secret=ok my_non-token=ok --code=1006',
  )
  assert.equal(cleanText(cliOut, { home: '' }), cliOut)

  // 2. Backslash-escaped JSON (single-escaped, double-backslash, and true double-JSON-stringified)
  //    plus escaped-quote key=value and Authorization forms.
  const singleJson = JSON.stringify(JSON.stringify({
    token: 'mysecret123',
    password: 'a"b',
    api_key: 'end\\',
  }))
  const doubleJson = JSON.stringify(singleJson)
  const escapedInput = [
    '{\\"token\\":\\"mysecret123\\",\\"password\\":\\"hunter2\\",\\"api_key\\":\\"abc123456\\"}',
    '{\\\'token\\\':\\\'sqSecret1\\\',\\\'password\\\':\\\'sqPass2\\\'}',
    'token=\\"mysecret123\\" password=\\\'hunter2\\\' token=\\"abc\\\\\\\\\\" next=1',
    '{\\\\"token\\\\":\\\\"dblBsTok\\\\",\\\\"password\\\\":\\\\"dblBsPass\\\\"}',
    `str1: ${singleJson}`,
    `str2: ${doubleJson}`,
    '{\\"Authorization\\":\\"Token escAuthTok99\\",\\"Proxy-Authorization\\":\\"Digest username=\\\\\\"alice\\\\\\", response=\\\\\\"deadbeef\\\\\\"\\"}',
    '{"error": "Authorization: Digest username=\\"alice\\", realm=\\"corp\\", response=\\"deadbeef\\""}',
    '{\\"msg\\": \\"password=innerPass99\\"}',
    '{\\"token\\":\\"\\",\\"password\\":\\"afterEmpty99\\"}',
    '{"msg": "token=\\"unclosedVal", "safe": "visible"}',
    '{"msg": "Authorization: Bearer "}',
    'saved [secret:DEMO] [secret:name] [redacted:x] [hidden] [custom-relay]',
  ].join('\n')
  const escapedOut = cleanText(escapedInput, { home: '', maxLength: 8192 })
  for (const leaked of [
    'mysecret123', 'hunter2', 'abc123456', 'sqSecret1', 'sqPass2',
    'dblBsTok', 'dblBsPass', 'escAuthTok99', 'alice', 'deadbeef',
    'innerPass99', 'afterEmpty99', 'unclosedVal', 'a\\"b', 'end\\\\',
  ]) {
    assert.equal(escapedOut.includes(leaked), false, `cleanText escaped credential leaked ${leaked}:\n${escapedOut}`)
  }
  assert.ok(escapedOut.includes('{\\"token\\":\\"[hidden]\\",\\"password\\":\\"[hidden]\\",\\"api_key\\":\\"[hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('{\\\'token\\\':\\\'[hidden]\\\',\\\'password\\\':\\\'[hidden]\\\'}'), escapedOut)
  assert.ok(escapedOut.includes('token=\\"[hidden]\\" password=\\\'[hidden]\\\' token=\\"[hidden]\\" next=1'), escapedOut)
  assert.ok(escapedOut.includes('{\\\\"token\\\\":\\\\"[hidden]\\\\",\\\\"password\\\\":\\\\"[hidden]\\\\"}'), escapedOut)
  assert.ok(escapedOut.includes('str1: "{\\"token\\":\\"[hidden]\\",\\"password\\":\\"[hidden]\\",\\"api_key\\":\\"[hidden]\\"}"'), escapedOut)
  assert.ok(escapedOut.includes('str2: "\\"{\\\\\\"token\\\\\\":\\\\\\"[hidden]\\\\\\",\\\\\\"password\\\\\\":\\\\\\"[hidden]\\\\\\",\\\\\\"api_key\\\\\\":\\\\\\"[hidden]\\\\\\"}\\""'), escapedOut)
  assert.ok(escapedOut.includes('{\\"Authorization\\":\\"Token [hidden]\\",\\"Proxy-Authorization\\":\\"Digest [hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('{"error": "Authorization: Digest [hidden]"}'), escapedOut)
  assert.ok(escapedOut.includes('{\\"msg\\": \\"password=[hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('{\\"token\\":\\"\\",\\"password\\":\\"[hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('{"msg": "token=\\"[hidden]", "safe": "visible"}'), escapedOut)
  assert.ok(escapedOut.includes('{"msg": "Authorization: [hidden] "}'), escapedOut)
  assert.ok(escapedOut.includes('saved [secret:DEMO] [secret:name] [redacted:x] [hidden] [custom-relay]'), escapedOut)
  assert.equal(cleanText(escapedOut, { home: '', maxLength: 8192 }), escapedOut)

  // 3. Linear-time ReDoS check for pathological backslash/escaped-quote sequences.
  const started = performance.now()
  cleanText(`token=\\"${'a\\\\\\"'.repeat(8_000)}`, { home: '' })
  cleanText(`${'\\\\\\'.repeat(8_000)}token=ok`, { home: '' })
  const elapsed = performance.now() - started
  assert.ok(elapsed < 100, `escaped-quote cleanText must finish in linear time (<100ms), took ${elapsed.toFixed(1)}ms`)
})

test('cleanText closes keySpans punctuation/entity bypasses and percent-encoded key=value boundaries', () => {
  // 1. HTML entities (&amp; / %26amp%3B), punctuation delimiters (;, :, ,, /), and # prose
  //    must never poison keySpans or bypass redaction.
  const p1Cases = [
    [
      'https://relay.example.com/v1/link?a=1&amp;token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1&amp;token=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;api_key=my_secret_key',
      ['my_secret_key'],
      'https://relay.example.com/v1/link?a=1&amp;api_key=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;key=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1&amp;key=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;auth=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1&amp;auth=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&AMP;token=upperAmpTok&AMP;key=upperAmpKey&AMP;ok=1',
      ['upperAmpTok', 'upperAmpKey'],
      'https://relay.example.com/v1/link?a=1&AMP;token=[hidden]&AMP;key=[hidden]&AMP;ok=1',
    ],
    [
      'https://relay.example.com/v1/link?a=1;access_token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1;access_token=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&foo;access_token=semiPoison123',
      ['semiPoison123'],
      'https://relay.example.com/v1/link?a=1&foo;access_token=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link#v1/token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link#v1/token=[hidden]',
    ],
    [
      'upstream error #502:password=hunter2',
      ['hunter2'],
      'upstream error #502:password=[hidden]',
    ],
    [
      'retry #3,token=supersecret123',
      ['supersecret123'],
      'retry #3,token=[hidden]',
    ],
    [
      'JSON {"a":"#1","token":"supersecret123"}',
      ['supersecret123'],
      'JSON {"a":"#1","token":"[hidden]"}',
    ],
    [
      'upstream error #502.password=dotPass123 and ?a=1&foo!token=bangTok123 and ?foo%20token=pctKeyTok123',
      ['dotPass123', 'bangTok123', 'pctKeyTok123'],
      'upstream error #502.password=[hidden] and ?a=1&foo!token=[hidden] and ?foo%20token=[hidden]',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fa%3D1%26amp%3Btoken%3DencAmpTok%26AMP%3Bkey%3DencAmpKey%26amp;auth%3DmixAmpAuth%26amp%3Bnext%3D1',
      ['encAmpTok', 'encAmpKey', 'mixAmpAuth'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fa%3D1%26amp%3Btoken%3D[hidden]%26AMP%3Bkey%3D[hidden]%26amp;auth%3D[hidden]%26amp%3Bnext%3D1',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;token=  &amp;ok=1',
      [],
      'https://relay.example.com/v1/link?a=1&amp;token=  &amp;ok=1',
    ],
    [
      'https://relay.example.com/v1/link?foo=1&bar=2&public_key=ok&show_password=false&my.password=false&amp;my.password=false&amp;public_key=ok',
      [],
      'https://relay.example.com/v1/link?foo=1&bar=2&public_key=ok&show_password=false&my.password=false&amp;my.password=false&amp;public_key=ok',
    ],
  ]
  for (const [input, forbidden, expected] of p1Cases) {
    const out = cleanText(input, { home: '' })
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `cleanText P1 leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(cleanText(out, { home: '' }), expected)
  }

  // Redacted `&amp;x-api-key=[hidden]` remains atomic during private-name replacement.
  assert.equal(
    cleanText('https://relay.example.com/v1/link?a=1&amp;x-api-key=secret123', {
      home: '',
      replacements: [['api', '[private Bot]', 'name']],
    }),
    'https://relay.example.com/v1/link?a=1&amp;x-api-key=[hidden]',
  )

  // 2. Percent-encoded whitespace and delimiter escapes act as valid left boundaries for KEY_VALUE_CANDIDATE_RE.
  const pctDelims = ['%20', '%09', '%0A', '%0a', '%0D', '%0d', '%3F', '%3f', '%26', '%23', '%3B', '%3b', '%2C', '%2c', '%22', '%27', '%3A', '%3a']
  for (const delim of pctDelims) {
    const sample = `err${delim}token=pctSecret_${delim.slice(1)}`
    const out = cleanText(sample, { home: '' })
    assert.equal(out.includes('pctSecret_'), false, `cleanText leaked after ${delim}: ${out}`)
    assert.equal(out, `err${delim}token=[hidden]`)
    assert.equal(cleanText(out, { home: '' }), out)
  }

  const p2Cases = [
    [
      'https://relay.example.com/err?msg=failed%20token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/err?msg=failed%20token=[hidden]',
    ],
    [
      'next=wss%3A%2F%2Frelay.example.com%3Ftoken=supersecret123',
      ['supersecret123'],
      'next=wss%3A%2F%2Frelay.example.com%3Ftoken=[hidden]',
    ],
    [
      'cmd%20-password=hunter2 err%20code=1006 err%20non-secret=ok err%20public_key=ok err%20show_token=false',
      ['hunter2'],
      'cmd%20-password=[hidden] err%20code=1006 err%20non-secret=ok err%20public_key=ok err%20show_token=false',
    ],
  ]
  for (const [input, forbidden, expected] of p2Cases) {
    const out = cleanText(input, { home: '' })
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `cleanText P2-1 leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(cleanText(out, { home: '' }), expected)
  }

  // 3. Horizontal whitespace (including NBSP) around `:`/`=` prevents empty multiline headers
  //    from consuming the next line's header name while still redacting NBSP & Bearer values.
  const wsCases = [
    ['Authorization:\r\nX-Api-Key: supersecret123', ['supersecret123'], 'Authorization:\r\nX-Api-Key: [hidden]'],
    ['Authorization: X-Api-Key: supersecret123', ['supersecret123'], 'Authorization: X-Api-Key: [hidden]'],
    ['token:\nX-Auth-Token: supersecret123', ['supersecret123'], 'token:\nX-Auth-Token: [hidden]'],
    ['Authorization:\r\nX-Api-Key:supersecret123', ['supersecret123'], 'Authorization:\r\nX-Api-Key:[hidden]'],
    ['token:\u00A0nbspSecret789', ['nbspSecret789'], 'token:\u00A0[hidden]'],
    ['Authorization:\n  Bearer mlBearerTok', ['mlBearerTok'], 'Authorization:\n  Bearer [hidden]'],
    ['Authorization: Bearer\u00A0nbspBearerTok', ['nbspBearerTok'], 'Authorization: Bearer\u00A0[hidden]'],
    ['Authorization: Token\u00A0nbspTokenScheme', ['nbspTokenScheme'], 'Authorization: Token\u00A0[hidden]'],
    ['[secret:a[secret:b] token=afterNestedSecret', ['afterNestedSecret'], '[secret:[hidden] token=[hidden]'],
    ['prefix [foo[secret:DEMO] [redacted:x] token=afterNestedSecret', ['afterNestedSecret'], 'prefix [foo[secret:DEMO] [redacted:x] token=[hidden]'],
  ]
  for (const [input, forbidden, expected] of wsCases) {
    const out = cleanText(input, { home: '' })
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `cleanText whitespace case leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(cleanText(out, { home: '' }), expected)
  }

  // 4. Linear-time ReDoS check for percent escapes, HTML entities, whitespace, and nested unclosed placeholder brackets.
  const started = performance.now()
  cleanText(`${'%20'.repeat(16_000)}token=ok`, { home: '' })
  cleanText(`${'%20-'.repeat(16_000)}token=ok`, { home: '' })
  cleanText(`${'&amp;'.repeat(8_000)}token=ok`, { home: '' })
  cleanText(`${'a'.repeat(40)}${'\n'.repeat(16_000)}`, { home: '' })
  cleanText(`token${'\u00A0'.repeat(16_000)}!`, { home: '' })
  const nestedSecretOut = cleanText(`${'[secret:'.repeat(10_000)} token=unclosedBracketSecret`, { home: '', maxLength: 200_000 })
  const nestedRedactedOut = cleanText(`${'[redacted:'.repeat(10_000)} password=unclosedRedactedPass`, { home: '', maxLength: 200_000 })
  const elapsed = performance.now() - started
  assert.ok(elapsed < 200, `percent/entity/placeholder cleanText must finish in linear time (<200ms), took ${elapsed.toFixed(1)}ms`)
  assert.equal(nestedSecretOut.includes('unclosedBracketSecret'), false)
  assert.equal(nestedRedactedOut.includes('unclosedRedactedPass'), false)
  assert.ok(nestedSecretOut.endsWith(' token=[hidden]'))
  assert.ok(nestedRedactedOut.endsWith(' password=[hidden]'))
})

test('cleanText redacts multi-param auth schemes and quoted Bearer/Basic values in raw and percent-encoded query/fragment params', () => {
  const cases = [
    [
      'https://relay.example.com/v1/link?authorization=Digest username="alice", realm="corp", nonce="dcd98b71", uri="/v1/link", response="deadbeef123456"&ok=1',
      ['alice', 'dcd98b71', 'deadbeef123456'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Digest username=alice, response=deadbeef123456&ok=1',
      ['alice', 'deadbeef123456'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=OAuth oauth_consumer_key="ck123", oauth_token="tok456", oauth_signature="sig789"&ok=1',
      ['ck123', 'tok456', 'sig789'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Hawk id="dh37fgj492je", ts="1353832234", nonce="j4h3g2", mac="6R4rV5iE="&ok=1',
      ['dh37fgj492je', 'j4h3g2', '6R4rV5iE'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261225/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=fe5f80f77d5fa3beca038a248ff027d0&ok=1',
      ['AKIAIOSFODNN7EXAMPLE', 'aws4_request', 'fe5f80f77d5fa3beca038a248ff027d0'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Bearer "MY_SECRET_TOKEN"&ok=1',
      ['MY_SECRET_TOKEN'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?token=Bearer "MY_SECRET_TOKEN"&auth=Basic \'YTox\'&ok=1',
      ['MY_SECRET_TOKEN', 'YTox'],
      'https://relay.example.com/v1/link?token=[hidden]&auth=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Bearer+"PLUS_QUOTED_TOK"&proxy_authorization=Token "TOK_SCHEME_VAL"&amp;ok=1',
      ['PLUS_QUOTED_TOK', 'TOK_SCHEME_VAL'],
      'https://relay.example.com/v1/link?authorization=[hidden]&proxy_authorization=[hidden]&amp;ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Bearer "unclosed_secret&ok=1',
      ['unclosed_secret'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link#authorization=Digest username="alice", response="fragbeef99"',
      ['alice', 'fragbeef99'],
      'https://relay.example.com/v1/link#authorization=[hidden]',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DDigest%20username%3Dalice%2C%20response%3Ddeadbeef123456%26ok%3D1',
      ['alice', 'deadbeef123456'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DDigest%20username%3D%22alice%22%2C%20response%3D%22deadbeef123456%22%26ok%3D1',
      ['alice', 'deadbeef123456'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DOAuth%20oauth_consumer_key%3D%22ck123%22%2C%20oauth_token%3D%22tok456%22%2C%20oauth_signature%3D%22sig789%22%26ok%3D1',
      ['ck123', 'tok456', 'sig789'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DHawk%20id%3D%22dh37fgj492je%22%2C%20mac%3D%226R4rV5iE%3D%22%26ok%3D1',
      ['dh37fgj492je', '6R4rV5iE'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DAWS4-HMAC-SHA256%20Credential%3DAKIAIOSFODNN7EXAMPLE%2F20261225%2Fus-east-1%2Fs3%2Faws4_request%2C%20SignedHeaders%3Dhost%3Bx-amz-date%2C%20Signature%3Dfe5f80f77d5fa3beca038a248ff027d0%26ok%3D1',
      ['AKIAIOSFODNN7EXAMPLE', 'aws4_request', 'fe5f80f77d5fa3beca038a248ff027d0'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DBearer%20%22ENC_BEARER_TOK%22%26token%3DBasic%20%27ENC_BASIC_TOK%27%26amp%3Bok%3D1',
      ['ENC_BEARER_TOK', 'ENC_BASIC_TOK'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26token%3D[hidden]%26amp%3Bok%3D1',
    ],
    [
      '{"url": "https://relay.example.com/v1/link?authorization=Bearer ", "safe": "visible"}',
      [],
      '{"url": "https://relay.example.com/v1/link?authorization=[hidden] ", "safe": "visible"}',
    ],
  ]

  for (const [input, forbidden, expected] of cases) {
    const out = cleanText(input, { home: '' })
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `cleanText query auth leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(cleanText(out, { home: '' }), expected)
  }

  // Linear-time ReDoS check for repeated unclosed quoted query auth params.
  const started = performance.now()
  cleanText(`${'?authorization=Bearer "a&'.repeat(5_000)}ok=1`, { home: '' })
  cleanText(`${'%3Fauthorization%3DDigest%20u%3D%22a%26'.repeat(5_000)}ok%3D1`, { home: '' })
  const elapsed = performance.now() - started
  assert.ok(elapsed < 150, `query auth cleanText must finish in linear time (<150ms), took ${elapsed.toFixed(1)}ms`)
})

test('cleanText redacts quoted cookies, prevents empty-header bleed, and redacts quoted query/fragment values', () => {
  const cases = [
    [
      'Cookie: sid="super_secret_session_id"; csrf=tok456',
      ['super_secret_session_id', 'tok456'],
      'Cookie: [hidden]',
    ],
    [
      'Set-Cookie: session="super_secret_session_id"; HttpOnly; Path=/',
      ['super_secret_session_id'],
      'Set-Cookie: [hidden]; HttpOnly; Path=/',
    ],
    [
      'Cookie: a=1; sid="secret1"; csrf="secret2"',
      ['secret1', 'secret2'],
      'Cookie: [hidden]',
    ],
    [
      '{"msg": "Cookie: sid=\\"escSecret\\"; csrf=tok789"}',
      ['escSecret', 'tok789'],
      '{"msg": "Cookie: [hidden]"}',
    ],
    [
      'Cookie: sid="unclosedSecret; csrf=tok999',
      ['unclosedSecret', 'tok999'],
      'Cookie: [hidden]',
    ],
    [
      'Cookie: sid=""; csrf=tok000',
      ['tok000'],
      'Cookie: [hidden]',
    ],
    [
      '{"msg": "Cookie: sid="}',
      [],
      '{"msg": "Cookie: [hidden]"}',
    ],
    [
      'Authorization:\r\nX-Api-Key: supersecret123',
      ['supersecret123'],
      'Authorization:\r\nX-Api-Key: [hidden]',
    ],
    [
      'Authorization: X-Api-Key: supersecret123',
      ['supersecret123'],
      'Authorization: X-Api-Key: [hidden]',
    ],
    [
      'token:\nX-Auth-Token: supersecret123',
      ['supersecret123'],
      'token:\nX-Auth-Token: [hidden]',
    ],
    [
      'Authorization: Token: supersecret123',
      ['supersecret123'],
      'Authorization: Token: [hidden]',
    ],
    [
      'Authorization: Host: example.com',
      [],
      'Authorization: Host: example.com',
    ],
    [
      'password: foo: bar',
      ['foo', 'bar'],
      'password: [hidden]',
    ],
    [
      'token: env: abcdef123456',
      ['env', 'abcdef123456'],
      'token: [hidden]',
    ],
    [
      'x-api-key: prod: secret98765',
      ['prod', 'secret98765'],
      'x-api-key: [hidden]',
    ],
    [
      'secret: myval:',
      ['myval'],
      'secret: [hidden]',
    ],
    [
      'secret: myval: (HTTP 401)',
      ['myval'],
      'secret: [hidden] (HTTP 401)',
    ],
    [
      'https://example.com/ws?token="supersecret123"',
      ['supersecret123'],
      'https://example.com/ws?token=[hidden]',
    ],
    [
      'GET /ws?password=\'my_secret\'&ok=1',
      ['my_secret'],
      'GET /ws?password=[hidden]&ok=1',
    ],
    [
      'GET /ws#token="fragSecret"',
      ['fragSecret'],
      'GET /ws#token=[hidden]',
    ],
    [
      '{"url": "https://example.com/ws?token=\\"escQuerySec\\"&ok=1"}',
      ['escQuerySec'],
      '{"url": "https://example.com/ws?token=[hidden]&ok=1"}',
    ],
    [
      '{"url": "https://example.com/ws?token=", "safe": "visible"}',
      [],
      '{"url": "https://example.com/ws?token=", "safe": "visible"}',
    ],
    [
      '{"url": "https://example.com/ws?a=1&amp;token=", "safe": "visible"}',
      [],
      '{"url": "https://example.com/ws?a=1&amp;token=", "safe": "visible"}',
    ],
    [
      'next=https%3A%2F%2Fexample.com%2Fws%3Ftoken%3D%22encQuotedSec%22%26ok%3D1',
      ['encQuotedSec'],
      'next=https%3A%2F%2Fexample.com%2Fws%3Ftoken%3D[hidden]%26ok%3D1',
    ],
  ]

  for (const [input, forbidden, expected] of cases) {
    const out = cleanText(input, { home: '' })
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `cleanText cookie/header/query case leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(cleanText(out, { home: '' }), expected)
  }

  // Linear-time ReDoS check for repeated quoted cookies.
  const started = performance.now()
  cleanText(`${'Cookie: a="x; b=1\n'.repeat(5_000)}`, { home: '' })
  const elapsed = performance.now() - started
  assert.ok(elapsed < 150, `quoted cookie cleanText must finish in linear time (<150ms), took ${elapsed.toFixed(1)}ms`)
})
