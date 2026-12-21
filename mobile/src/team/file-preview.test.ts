import assert from 'node:assert/strict'
import { test } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { PreviewError, attachmentOpenMode, previewFormat, readFilePreview, type FileRef } from './file-preview.ts'

test('binary attachment cards save instead of entering the text reader', () => {
  for (const name of ['Report.pdf', 'Budget.xlsx', 'Legacy.doc', 'Upload.bin']) {
    const file = { name, attachmentId: 'attachment' }
    assert.equal(attachmentOpenMode(file, false), 'save')
    assert.equal(attachmentOpenMode(file, true), 'save')
  }
  const word = { name: 'Report.docx', attachmentId: 'attachment' }
  assert.equal(attachmentOpenMode(word, false), 'save')
  assert.equal(attachmentOpenMode(word, true), 'preview')
  assert.equal(attachmentOpenMode({ name: 'Notes.md', attachmentId: 'attachment' }, false), 'text')
  assert.equal(attachmentOpenMode({ name: 'Notes.md', seq: 1 }, false), 'save')
})

function preview(file: FileRef, data: string | Uint8Array, requests: object[] = []) {
  const bytes = typeof data === 'string' ? strToU8(data) : data
  return readFilePreview(async (endpoint, payload) => {
    assert.equal(endpoint, 'file-download')
    requests.push(payload)
    const { offset } = payload as { offset: number }
    const nextOffset = offset === 0 && bytes.length > 4 ? 4 : bytes.length
    return { bytes: Buffer.from(bytes.subarray(offset, nextOffset)).toString('base64'), nextOffset, size: bytes.length, version: 'v1', done: nextOffset === bytes.length }
  }, file, 'current-part', new AbortController().signal)
}

test('Markdown previews use exact presented-file coordinates and render heading, lists and code', async () => {
  const requests: object[] = []
  const result = await preview({ name: 'Notes.MD', sessionId: 'earlier-part', seq: 42, index: 2 }, '# 标题\n\n- **Readable**\n- `code`', requests)
  assert.deepEqual(requests, [
    { sessionId: 'earlier-part', seq: 42, index: 2, offset: 0 },
    { sessionId: 'earlier-part', seq: 42, index: 2, offset: 4, version: 'v1' },
  ])
  assert.equal(result.kind, 'html')
  assert.match(result.content, /<h1>标题<\/h1>/)
  assert.match(result.content, /<li><strong>Readable<\/strong><\/li>/)
  assert.match(result.content, /<li><code>code<\/code><\/li>/)
})

test('HTML preview keeps readable content but removes document styling, actions and external resources', async () => {
  const result = await preview({ name: 'Report.html', seq: 1 }, `<html><head><title>Hidden</title><meta http-equiv="refresh" content="0;url=https://example.com"></head>
    <body><h1 onclick="alert(1)">Schedule</h1><style>@import "https://example.com";</style>
    <p style="display:none">A &amp; B <a href="https://example.com">Reference</a><img src="https://example.com" alt=" (diagram)"></p>
    <script>bad()</script><iframe src="https://example.com"></iframe><svg><a href="https://example.com">SVG</a></svg></body></html>`)
  assert.equal(result.kind, 'html')
  assert.match(result.content, /<h1>Schedule<\/h1>/)
  assert.match(result.content, /<p>A &amp; B Reference \(diagram\)<\/p>/)
  assert.doesNotMatch(result.content, /Hidden|example\.com|style|onclick|bad\(\)|SVG/)
})

test('previews preserve numeric list numbering and table spans only on supported elements', async () => {
  const html = '<ol start=" -2 " value="3"><li value="4" onclick="bad()">Item</li><li value="5 &quot; onclick=&quot;bad">Next</li></ol>'
    + '<table><tr><th colspan="2" rowspan="0">Heading</th><td colspan="0" rowspan="-1">Cell</td>'
    + '<td rowspan="2" colspan="3px">Tall</td></tr></table>'
  assert.deepEqual(await preview({ name: 'Notes.html', seq: 1 }, html), {
    kind: 'html',
    content: '<ol start="-2"><li value="4">Item</li><li>Next</li></ol>'
      + '<table><tr><th colspan="2" rowspan="0">Heading</th><td>Cell</td><td rowspan="2">Tall</td></tr></table>',
  })
  const markdown = await preview({ name: 'Notes.md', seq: 1 }, '3. Third\n4. Fourth')
  assert.match(markdown.content, /<ol start="3">/)
})

test('HTML previews preserve countdown lists with a bare reversed attribute', async () => {
  const html = '<ol start="10" reversed="&quot; onclick=&quot;bad"><li>Ten</li><li>Nine</li></ol>'
    + '<ul reversed><li reversed>Not a countdown</li></ul>'
  assert.deepEqual(await preview({ name: 'Notes.html', seq: 1 }, html), {
    kind: 'html',
    content: '<ol start="10" reversed><li>Ten</li><li>Nine</li></ol><ul><li>Not a countdown</li></ul>',
  })
})

test('text previews honor UTF-16 LE and BE byte order marks', async () => {
  const le = Uint8Array.from([0xff, 0xfe, 0x2d, 0x4e, 0x3d, 0xd8, 0x00, 0xde])
  const be = Uint8Array.from([0xfe, 0xff, 0x4e, 0x2d, 0xd8, 0x3d, 0xde, 0x00])
  for (const bytes of [le, be]) {
    assert.deepEqual(await preview({ name: 'Notes.txt', seq: 1 }, bytes), { kind: 'text', content: '中😀' })
  }
})

test('HTML previews decode declared Windows-1252 and Latin-1 but prefer a UTF-8 BOM', async () => {
  for (const charset of ['windows-1252', 'ISO-8859-1']) {
    const html = `<meta charset="${charset}"><p>\x93Caf\xe9\x94 \x80</p>`
    const bytes = Uint8Array.from(html, char => char.charCodeAt(0))
    assert.deepEqual(await preview({ name: 'Notes.html', seq: 1 }, bytes), { kind: 'html', content: '<p>“Café” €</p>' })
  }
  const html = '\uFEFF<meta charset="windows-1252"><p>Café</p>'
  assert.deepEqual(await preview({ name: 'Notes.html', seq: 1 }, html), { kind: 'html', content: '<p>Café</p>' })
})

test('DOCX reads body headings, line breaks and tables without loading relationships', async () => {
  const doc = `<?xml version="1.0" encoding="UTF-8"?><x:document xmlns:x="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><x:body>
    <x:p><x:pPr><x:pStyle x:val="Heading1"/></x:pPr><x:r><x:t>Field &amp; office notes</x:t></x:r></x:p>
    <x:p><x:r><x:t>First</x:t><x:br/><x:t>Second</x:t></x:r></x:p>
    <x:tbl><x:tr><x:tc><x:p><x:r><x:t>Table cell</x:t></x:r></x:p></x:tc></x:tr></x:tbl>
    </x:body></x:document>`
  const bytes = zipSync({ 'word/document.xml': strToU8(doc), 'word/_rels/document.xml.rels': strToU8('https://example.com') })
  const result = await preview({ name: 'Notes.docx', seq: 1 }, bytes)
  assert.deepEqual(result, { kind: 'html', content: '<h1>Field &amp; office notes</h1><p>First<br>Second</p><table><tbody><tr><td><p>Table cell</p></td></tr></tbody></table>' })
})

test('DOCX previews show the destination and omit the source of tracked moves', async () => {
  const doc = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
    <w:p><w:moveFrom w:id="1"><w:r><w:t>Moved text</w:t></w:r></w:moveFrom><w:r><w:t>Original paragraph</w:t></w:r></w:p>
    <w:p><w:r><w:t>Destination: </w:t></w:r><w:moveTo w:id="2"><w:r><w:t>Moved text</w:t></w:r></w:moveTo></w:p>
    </w:body></w:document>`
  const result = await preview({ name: 'Notes.docx', seq: 1 }, zipSync({ 'word/document.xml': strToU8(doc) }))
  assert.deepEqual(result, { kind: 'html', content: '<p>Original paragraph</p><p>Destination: Moved text</p>' })
})

test('plain text stays literal and unsupported formats remain share-only', async () => {
  const requests: object[] = []
  assert.deepEqual(await preview({ name: 'Notes.txt', attachmentId: 'file-id' }, '\uFEFF<script>plain text</script>', requests),
    { kind: 'text', content: '<script>plain text</script>' })
  assert.deepEqual(requests[0], { sessionId: 'current-part', attachmentId: 'file-id', offset: 0 })
  assert.equal(previewFormat('Legacy.doc'), undefined)
  assert.equal(previewFormat('Report.pdf'), undefined)
  assert.equal(previewFormat('Budget.xlsx'), undefined)
  assert.equal(previewFormat('md'), undefined)
})

test('previews refuse invalid and oversized documents', async () => {
  await assert.rejects(preview({ name: 'invalid.docx' }, 'not a ZIP'), /cannot be read/)
  await assert.rejects(preview({ name: 'large.docx' }, zipSync({ 'word/document.xml': new Uint8Array(2 * 1024 * 1024 + 1) })), /too large/)
  const requests: object[] = []
  await assert.rejects(preview({ name: 'large.html' }, new Uint8Array(2 * 1024 * 1024 + 1), requests), /too large/)
  assert.equal(requests.length, 1)
})

test('DOCX previews read CDATA and reject duplicate word/document.xml entries in the same ZIP block', async () => {
  const doc = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t><![CDATA[Hello <CDATA>]]></w:t></w:r></w:p></w:body></w:document>'
  const single = zipSync({ 'word/document.xml': strToU8(doc) })
  assert.deepEqual(await preview({ name: 'cdata.docx', seq: 1 }, single), { kind: 'html', content: '<p>Hello &lt;CDATA&gt;</p>' })

  // Craft a ZIP with two local file entries named word/document.xml by concatenating two small entries
  // where the first is valid but followed by a duplicate before the central directory, or two entries within one chunk.
  const firstEntry = zipSync({ 'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>One</w:t></w:r></w:p></w:body></w:document>') })
  // Extract just the local file header + data (before central directory signature PK\x01\x02)
  let cdOffset = -1
  for (let i = 0; i + 3 < firstEntry.length; i += 1) {
    if (firstEntry[i] === 0x50 && firstEntry[i + 1] === 0x4b && firstEntry[i + 2] === 0x01 && firstEntry[i + 3] === 0x02) {
      cdOffset = i
      break
    }
  }
  assert.ok(cdOffset > 0)
  const local = firstEntry.subarray(0, cdOffset)
  const dup = new Uint8Array(local.length * 2 + (firstEntry.length - cdOffset))
  dup.set(local, 0)
  dup.set(local, local.length)
  dup.set(firstEntry.subarray(cdOffset), local.length * 2)
  await assert.rejects(preview({ name: 'dup.docx', seq: 1 }, dup), (err: unknown) => err instanceof PreviewError && err.kind === 'unreadable')
})

test('DOCX rejects duplicate body entries in a later ZIP block', async () => {
  const doc = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>One</w:t></w:r></w:p></w:body></w:document>'
  const archive = Buffer.from(zipSync({
    'word/document.xml': strToU8(doc),
    'padding.bin': new Uint8Array(8192),
    'word/document.xm2': strToU8(doc),
  }, { level: 0 }))
  const duplicate = 'word/document.xm2'
  const local = archive.indexOf(duplicate)
  const central = archive.indexOf(duplicate, local + duplicate.length)
  assert.ok(local >= 8192 && central > local)
  archive.write('word/document.xml', local)
  archive.write('word/document.xml', central)
  await assert.rejects(preview({ name: 'dup.docx', seq: 1 }, archive), (err: unknown) => err instanceof PreviewError && err.kind === 'unreadable')
})

test('HTML previews skip unknown charset declarations before the first supported one', async () => {
  const html = '<meta charset="unknown"><meta http-equiv="Content-Type" content="text/html; charset=windows-1252"><p>\x93Caf\xe9\x94</p>'
  assert.deepEqual(await preview({ name: 'Legacy.html', seq: 1 }, Uint8Array.from(html, ch => ch.charCodeAt(0))), {
    kind: 'html',
    content: '<p>“Café”</p>',
  })
  const utf8 = '<meta charset="utf-8"><meta charset="windows-1252"><p>Café</p>'
  assert.deepEqual(await preview({ name: 'UTF-8.html', seq: 1 }, utf8), { kind: 'html', content: '<p>Café</p>' })
})

test('HTML previews honor all WHATWG UTF-8 labels before later declarations', async () => {
  for (const label of ['unicode-1-1-utf-8', 'unicode11utf8', 'unicode20utf8', 'utf-8', 'utf8', 'x-unicode20utf8']) {
    const html = `<meta charset="${label}"><meta charset="windows-1252"><p>Café</p>`
    assert.deepEqual(await preview({ name: 'UTF-8.html', seq: 1 }, html), { kind: 'html', content: '<p>Café</p>' }, label)
  }
})

test('HTML previews reject deeply nested trees, honor legacy Content-Type charset, and surface host errors', async () => {
  const deep = '<div>'.repeat(105) + 'x' + '</div>'.repeat(105)
  await assert.rejects(preview({ name: 'deep.html', seq: 1 }, deep), (err: unknown) => err instanceof PreviewError && err.kind === 'unreadable')

  const legacy = '<meta http-equiv="Content-Type" content="text/html; charset=windows-1252"><p>\x93Hi\x94</p>'
  assert.deepEqual(await preview({ name: 'legacy.html', seq: 1 }, Uint8Array.from(legacy, ch => ch.charCodeAt(0))), { kind: 'html', content: '<p>“Hi”</p>' })

  // Host/network error must not be wrapped as PreviewError so Chat can display the actual reason.
  await assert.rejects(readFilePreview(async () => { throw new Error('Not connected to the computer') }, { name: 'a.md', seq: 1 }, 's1', new AbortController().signal),
    (err: unknown) => !(err instanceof PreviewError) && (err as Error).message === 'Not connected to the computer')

  // Mid-transfer abort stops fetching subsequent chunks.
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(readFilePreview(async () => {
    calls += 1
    controller.abort()
    return { bytes: Buffer.from('abcd').toString('base64'), nextOffset: 4, size: 100, version: 'v1', done: false }
  }, { name: 'abort.txt', seq: 1 }, 's1', controller.signal), (err: unknown) => err instanceof PreviewError && err.kind === 'unreadable')
  assert.equal(calls, 1)
})
