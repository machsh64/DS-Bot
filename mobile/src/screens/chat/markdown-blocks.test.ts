import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { lexer } from 'marked'
import {
  LEXED_KEPT,
  STREAMING_BLOCKS_KEPT,
  blockTokensOf,
  clearLexedCache,
  hasBlockContent,
  lexedCacheHas,
  lexedCacheSize,
  splitMarkdownBlocks,
  streamingBlocksCacheSize,
} from './markdown-blocks.ts'

const normalizeTokens = (tokens: unknown) => JSON.parse(JSON.stringify(tokens))

test('splitMarkdownBlocks preserves exact text and produces identical tokens to whole-document lexing', () => {
  const samples = [
    '# Title\n\nFirst paragraph.\n\nSecond paragraph.',
    'Intro paragraph.\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n\nTrailing paragraph.',
    'Intro\n\n- item one\n\n- item two\n\nAfter list.',
    'Intro\n\n1. step one\n\n2. step two\n\nDone.',
    '> quote one\n\n> quote two\n\nNormal text.',
    '> quote one\n>\n> same quote\n\nAfter quote.',
    'Summary:\n\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n\nFootnote text.',
    'First\n\n---\n\nSecond',
    'Before math\n\n$$\nx^2 + y^2 = z^2\n\n$$\n\nAfter math.',
  ]

  for (const sample of samples) {
    clearLexedCache()
    const pieces = splitMarkdownBlocks(sample)
    assert.ok(pieces !== null && pieces.length >= 2, `expected multi-block split for: ${JSON.stringify(sample)}`)
    assert.equal(pieces.join(''), sample)

    const streamingTokens = blockTokensOf(sample, true)
    const wholeTokens = lexer(sample).filter(token => token.type !== 'space')
    assert.deepEqual(normalizeTokens(streamingTokens), normalizeTokens(wholeTokens))
  }
})

test('splitMarkdownBlocks bails cleanly on document-wide constructs and keeps pending list markers unsplit', () => {
  // Link reference definitions (top-level and inside containers) must bail to whole-doc parse.
  assert.equal(splitMarkdownBlocks('See [guide].\n\n[guide]: https://example.com'), null)
  assert.equal(splitMarkdownBlocks('See [guide].\n\n> [guide]: https://example.com'), null)
  assert.equal(splitMarkdownBlocks('See [guide].\n\n- [guide]: https://example.com'), null)

  // Footnotes, raw HTML blocks, container directives, Setext headings, and CRLF bail cleanly.
  assert.equal(splitMarkdownBlocks('Hello[^1]\n\n[^1]: note'), null)
  assert.equal(splitMarkdownBlocks('Intro\n\n<div>html</div>'), null)
  assert.equal(splitMarkdownBlocks('Intro\n\n:::note\nhi\n:::'), null)
  assert.equal(splitMarkdownBlocks('Heading\n---\n\nBody'), null)
  assert.equal(splitMarkdownBlocks('Heading\n===\n\nBody'), null)
  assert.equal(splitMarkdownBlocks('a\r\n\r\nb'), null)

  // Loose list items across blank lines and a trailing bare digit prefix that may become `2.` stay together.
  const looseList = '1. first\n\n2. second'
  assert.deepEqual(splitMarkdownBlocks(looseList), [looseList])
  const pendingDigit = '1. first\n\n2'
  assert.deepEqual(splitMarkdownBlocks(pendingDigit), [pendingDigit])
})

test('streaming preserves strict Token object identity on committed blocks across trailing appends', () => {
  clearLexedCache()
  const prefix = '# Heading\n\nFirst committed paragraph.\n\n```js\nconsole.log(1)\n```\n\n'
  const firstFrame = blockTokensOf(`${prefix}Streaming tail`, true)
  const secondFrame = blockTokensOf(`${prefix}Streaming tail with more words`, true)
  const thirdFrame = blockTokensOf(`${prefix}Streaming tail with more words and **bold**`, true)

  assert.equal(firstFrame.length, 4)
  assert.equal(secondFrame.length, 4)
  assert.equal(thirdFrame.length, 4)

  // Leading committed blocks (heading, paragraph, code block) keep exact === references
  // so React.memo(Block) skips re-rendering them on every streamed token.
  for (let i = 0; i < 3; i += 1) {
    assert.strictEqual(secondFrame[i], firstFrame[i], `committed block ${i} token ref changed on frame 2`)
    assert.strictEqual(thirdFrame[i], firstFrame[i], `committed block ${i} token ref changed on frame 3`)
  }
  assert.notStrictEqual(secondFrame[3], firstFrame[3])
  assert.notStrictEqual(thirdFrame[3], secondFrame[3])
})

test('streaming never writes to or evicts settled history from the 400-entry lexed cache', () => {
  clearLexedCache()
  const settledMessages: string[] = []
  for (let i = 0; i < LEXED_KEPT; i += 1) {
    const msg = `Settled message #${i} with **markdown**`
    settledMessages.push(msg)
    blockTokensOf(msg, false)
  }
  assert.equal(lexedCacheSize(), LEXED_KEPT)

  // Stream a long multi-block reply across 500 incremental token frames.
  let streamed = ''
  for (let block = 0; block < 20; block += 1) {
    if (block > 0) streamed += '\n\n'
    streamed += `## Section ${block}\n\n`
    for (let step = 0; step < 25; step += 1) {
      streamed += `word${step} `
      hasBlockContent(streamed, true)
      blockTokensOf(streamed, true)
    }
  }

  // Every single settled history message must still be hot in `lexed` — zero evictions.
  assert.equal(lexedCacheSize(), LEXED_KEPT)
  for (const msg of settledMessages) {
    assert.equal(lexedCacheHas(msg), true, `streaming evicted settled message: ${msg}`)
  }
  assert.ok(streamingBlocksCacheSize() <= STREAMING_BLOCKS_KEPT)
})

test('hasBlockContent shares the streaming 1-slot doc memo and matches settled results', () => {
  clearLexedCache()
  const plain = 'Just a simple streaming sentence'
  assert.equal(hasBlockContent(plain, true), false)
  assert.equal(hasBlockContent(plain, false), false)

  const withCode = 'Intro paragraph.\n\n```ts\nconst x = 1\n```'
  assert.equal(hasBlockContent(withCode, true), true)
  const first = blockTokensOf(withCode, true)
  const second = blockTokensOf(withCode, true)
  assert.strictEqual(first, second, 'same streaming snapshot returns cached token array reference')
  assert.equal(lexedCacheSize(), 1) // only `plain` (settled) entered `lexed`
})

test('settled lexed cache enforces true LRU eviction at LEXED_KEPT', () => {
  clearLexedCache()
  for (let i = 0; i < LEXED_KEPT; i += 1) {
    blockTokensOf(`msg-${i}`, false)
  }
  // Touch msg-0 to make it most-recently-used before overflowing by 1.
  blockTokensOf('msg-0', false)
  blockTokensOf('msg-overflow', false)

  assert.equal(lexedCacheSize(), LEXED_KEPT)
  assert.equal(lexedCacheHas('msg-0'), true, 'LRU hit must keep msg-0 hot')
  assert.equal(lexedCacheHas('msg-1'), false, 'least-recently-used msg-1 must be evicted')
  assert.equal(lexedCacheHas('msg-overflow'), true)
})

test('display math following a list item preserves ordered list numbering parity with marked.lexer', () => {
  const cases = [
    // Unindented display math right after a list item: `marked` keeps it inside item 1,
    // so the following `1.` continues numbering as item 2 in one ordered list.
    '1. First step\n$$\nx^2 + y^2 = z^2\n$$\n\n1. Second step',
    '1. First step\n$$\nx = 1\n$$\n\n2. Second step\n\n3. Third step',
    'Intro paragraph.\n\n1. First step\n$$\nE = mc^2\n$$\n\n1. Second step\n\nOutro paragraph.',
    '1. First step\n$$a + b = c$$\n\n1. Second step',
    '1. First step\n\\[\nx = 1\n\\]\n\n1. Second step',
    '1. First step\n\n   $$\n   x = 1\n   $$\n\n1. Second step',
    // Blank line before unindented display math terminates the list in `marked`; must still match.
    '1. First step\n\n$$\nx = 1\n$$\n\n1. Second step',
    // Link definition inside `$$` is still a real link definition in vanilla `marked`.
    'See [ref].\n\n$$\n[ref]: https://example.com\n$$',
  ]

  for (const sample of cases) {
    clearLexedCache()
    const streamingTokens = blockTokensOf(sample, true)
    const wholeTokens = lexer(sample).filter(token => token.type !== 'space')
    assert.deepEqual(normalizeTokens(streamingTokens), normalizeTokens(wholeTokens), `parity mismatch for: ${JSON.stringify(sample)}`)

    // Also verify every line-by-line streaming prefix matches whole-document `marked.lexer`.
    const lines = sample.split('\n')
    let prefix = ''
    for (let i = 0; i < lines.length; i += 1) {
      prefix += (i > 0 ? '\n' : '') + lines[i]
      const prefixStreaming = blockTokensOf(prefix, true)
      const prefixWhole = lexer(prefix).filter(token => token.type !== 'space')
      assert.deepEqual(normalizeTokens(prefixStreaming), normalizeTokens(prefixWhole), `prefix mismatch at line ${i}: ${JSON.stringify(prefix)}`)
    }
  }

  // Confirm ordered list stayed a single list token (numbering 1., 2., not restarted at 1.).
  clearLexedCache()
  const singleList = blockTokensOf('1. First step\n$$\nx = 1\n$$\n\n1. Second step', true)
  assert.equal(singleList.length, 1)
  assert.equal(singleList[0].type, 'list')
  assert.equal((singleList[0] as { items: unknown[] }).items.length, 2)
})

test('unclosed inline HTML anchors and raw tags do not split across paragraphs and match marked.lexer', () => {
  const cases = [
    // Unclosed inline `<a ...>` spanning paragraphs: bare URL must NOT turn into a tappable link.
    'Read <a href="https://a.example">this\n\nhttps://b.example',
    'Intro paragraph.\n\nRead <a href="https://a.example">this\n\nhttps://b.example\n\nend</a>\n\nTrailing paragraph.',
    'Read <A HREF="https://a.example">upper\n\nhttps://b.example',
    // Quoted `</a>` inside attribute must not prematurely close anchor state.
    'Read <a title="</a>" href="https://a.example">this\n\nhttps://b.example',
    // Closing `</a>` inside codespan, comment, escape, link label, or spaced `</a >` must not close anchor state.
    'Read <a href="https://a.example">see `</a>` still open\n\nhttps://b.example',
    'Read <a href="https://a.example">see \\</a> still open\n\nhttps://b.example',
    'Read <a href="https://a.example">see <!-- </a> --> still open\n\nhttps://b.example',
    'Read <a href="https://a.example">see [x</a>](https://c.example)\n\nhttps://b.example',
    'Read <a href="https://a.example">see </a >\n\nhttps://b.example',
    // Stray unclosed backtick or unclosed comment before `<a ...>` must not hide open anchor.
    'Wait ` <a href="https://a.example">here\n\nhttps://b.example',
    'Wait <!-- <a href="https://a.example">here\n\nhttps://b.example',
    // Open anchor persists across fenced code blocks and 4-space indented code blocks in `marked`.
    'Read <a href="https://a.example">here\n\n```js\nconst x = 1\n```\n\nhttps://b.example',
    'Read <a href="https://a.example">here\n\n    </a>\n\nhttps://b.example',
    // Open anchor inside an ATX heading persists to subsequent paragraphs in `marked`.
    '# Heading <a href="https://a.example">open\n\nhttps://b.example',
    // Unclosed inline `<code>` / `<pre>` / `<kbd>` / `<script>` sets `inRawBlock` across paragraphs in `marked`.
    'Intro <code>a < b\n\nc & d</code>\n\nAfter code.',
    // Self-contained inline anchor and codespan containing `<a ...>` still split cleanly.
    'Read <a href="https://a.example">docs</a> now.\n\nhttps://b.example',
    'Use `<a href="https://a.example">` for links.\n\nhttps://b.example',
  ]

  for (const sample of cases) {
    clearLexedCache()
    const streamingTokens = blockTokensOf(sample, true)
    const wholeTokens = lexer(sample).filter(token => token.type !== 'space')
    assert.deepEqual(normalizeTokens(streamingTokens), normalizeTokens(wholeTokens), `parity mismatch for: ${JSON.stringify(sample)}`)
  }

  // Verify the bare URL stays plain text (not a link token) while `<a>` is open.
  clearLexedCache()
  const openAnchorText = 'Read <a href="https://a.example">this\n\nhttps://b.example'
  assert.deepEqual(splitMarkdownBlocks(openAnchorText), [openAnchorText])
  const tokens = blockTokensOf(openAnchorText, true)
  const secondPara = tokens[1] as { type: string; tokens?: { type: string }[] }
  assert.equal(secondPara.type, 'paragraph')
  assert.equal(secondPara.tokens?.some(tok => tok.type === 'link'), false)

  // Verify preceding and trailing paragraphs outside `<a ...>...</a>` still split cleanly.
  const wrapped = 'Intro paragraph.\n\nRead <a href="https://a.example">this\n\nhttps://b.example\n\nend</a>\n\nTrailing paragraph.'
  assert.deepEqual(splitMarkdownBlocks(wrapped), [
    'Intro paragraph.\n\n',
    'Read <a href="https://a.example">this\n\nhttps://b.example\n\nend</a>\n\n',
    'Trailing paragraph.',
  ])

  // Self-contained `<a ...>...</a>` and codespan `` `<a ...>` `` still split into 2 blocks.
  assert.equal(splitMarkdownBlocks('Read <a href="https://a.example">docs</a> now.\n\nhttps://b.example')?.length, 2)
  assert.equal(splitMarkdownBlocks('Use `<a href="https://a.example">` for links.\n\nhttps://b.example')?.length, 2)
})

test('top-level and container-prefixed indented code blocks do not leak inline HTML state and preserve incremental Token identity', () => {
  // 1. Top-level indented code examples (single-line, multi-line, tab-indented, closed/unclosed HTML)
  //    must NOT set anchorOpen/rawBlockOpen, so subsequent paragraphs still split and keep === Token refs.
  const incrementalSamples = [
    'Code example:\n\n    <a href="https://example.com">\n\nHere is how it works.\n\n',
    'Code example:\n\n    const x = 1\n    <a href="https://example.com">link</a>\n    <code>raw</code>\n\nHere is how it works.\n\n',
    'Code example:\n\n\t<a href="https://example.com">\n\nHere is how it works.\n\n',
    'Intro.\n\n>     <a href="https://example.com">\n\nHere is how it works.\n\n',
    'Intro.\n\n-     <a href="https://example.com">\n\nHere is how it works.\n\n',
  ]
  for (const prefix of incrementalSamples) {
    clearLexedCache()
    const frame1 = `${prefix}Streaming tail`
    const frame2 = `${prefix}Streaming tail with more words`
    const pieces1 = splitMarkdownBlocks(frame1)
    assert.ok(pieces1 !== null && pieces1.length >= 2, `expected incremental split for: ${JSON.stringify(prefix)}`)
    assert.equal(pieces1.join(''), frame1)

    const tokens1 = blockTokensOf(frame1, true)
    const tokens2 = blockTokensOf(frame2, true)
    const whole1 = lexer(frame1).filter(token => token.type !== 'space')
    const whole2 = lexer(frame2).filter(token => token.type !== 'space')
    assert.deepEqual(normalizeTokens(tokens1), normalizeTokens(whole1), `parity mismatch frame1: ${JSON.stringify(prefix)}`)
    assert.deepEqual(normalizeTokens(tokens2), normalizeTokens(whole2), `parity mismatch frame2: ${JSON.stringify(prefix)}`)
    assert.ok(tokens1.length >= 3)
    for (let i = 0; i < tokens1.length - 1; i += 1) {
      assert.strictEqual(tokens2[i], tokens1[i], `committed block ${i} lost Token identity for: ${JSON.stringify(prefix)}`)
    }
  }

  // 2. Container-prefixed indented code closing tags (`>     </a>`, `-     </a>`, nested containers)
  //    must NOT prematurely clear anchorOpen/rawBlockOpen; blockquote paragraph continuation with 4 spaces
  //    STILL opens anchorOpen just like marked.lexer.
  const parityCases = [
    'Read <a href="https://a.example">here\n\n>     </a>\n\nhttps://b.example',
    'Read <a href="https://a.example">here\n\n> >     </a>\n\nhttps://b.example',
    'Read <a href="https://a.example">here\n\n-     </a>\n\nhttps://b.example',
    'Read <a href="https://a.example">here\n\n> -     </a>\n\nhttps://b.example',
    'Read <code>open\n\n>     </code>\n\na < b',
    '> hello\n>     <a href="https://a.example">still paragraph\n\nhttps://b.example',
    'Read this\n    <a href="https://a.example">paragraph continuation\n\nhttps://b.example',
  ]
  for (const sample of parityCases) {
    clearLexedCache()
    const streamingTokens = blockTokensOf(sample, true)
    const wholeTokens = lexer(sample).filter(token => token.type !== 'space')
    assert.deepEqual(normalizeTokens(streamingTokens), normalizeTokens(wholeTokens), `parity mismatch for: ${JSON.stringify(sample)}`)
    const last = streamingTokens[streamingTokens.length - 1]
    assert.equal(JSON.stringify(last).includes('"type":"link"'), false, `bare URL must stay plain text for: ${JSON.stringify(sample)}`)
  }
})

test('multi-line <a\\n...> open tags keep anchorOpen while non-anchor tags like <article> and <aside> still split', () => {
  // Multi-line `<a` at EOL must set anchorOpen (and match marked.lexer).
  const multilineAnchor = 'Read <a\nhref="https://a.example">this\n\nhttps://b.example'
  assert.deepEqual(splitMarkdownBlocks(multilineAnchor), [multilineAnchor])
  clearLexedCache()
  assert.deepEqual(
    normalizeTokens(blockTokensOf(multilineAnchor, true)),
    normalizeTokens(lexer(multilineAnchor).filter(token => token.type !== 'space')),
  )

  const multilineAnchorSpace = 'Read <a \nhref="https://a.example">this\n\nhttps://b.example'
  assert.deepEqual(splitMarkdownBlocks(multilineAnchorSpace), [multilineAnchorSpace])
  clearLexedCache()
  assert.deepEqual(
    normalizeTokens(blockTokensOf(multilineAnchorSpace, true)),
    normalizeTokens(lexer(multilineAnchorSpace).filter(token => token.type !== 'space')),
  )

  // Non-anchor tag names starting with `a` must NOT trigger anchorOpen and must still split cleanly.
  for (const sample of [
    'Read <article\nclass="card">intro</article>\n\nhttps://b.example',
    'Read <aside\nid="note">side</aside>\n\nhttps://b.example',
    'Read <a-custom\nid="1">x</a-custom>\n\nhttps://b.example',
  ]) {
    clearLexedCache()
    const pieces = splitMarkdownBlocks(sample)
    assert.ok(pieces !== null && pieces.length === 2, `expected 2-block split for: ${JSON.stringify(sample)}`)
    assert.deepEqual(
      normalizeTokens(blockTokensOf(sample, true)),
      normalizeTokens(lexer(sample).filter(token => token.type !== 'space')),
    )
  }
})

test('indented ATX headings and thematic breaks inside a list preserve list continuation parity with marked.lexer', () => {
  const cases = [
    '1. First\n\n   ### Details\n\n   Note:\n$$\nx = 1\n$$\n\n1. Second',
    '1. First\n\n   ---\n\n   Note:\n$$\nx = 1\n$$\n\n1. Second',
    '1. First\n\n  ---\n\n  Note:\n$$\nx = 1\n$$\n\n1. Second',
    '- First\n\n  ## Subheading\n\n  Note:\n$$\nx = 1\n$$\n\n- Second',
    '- First\n\n  ---\n\n  Note:\n$$\nx = 1\n$$\n\n- Second',
  ]

  for (const sample of cases) {
    clearLexedCache()
    const streamingTokens = blockTokensOf(sample, true)
    const wholeTokens = lexer(sample).filter(token => token.type !== 'space')
    assert.deepEqual(normalizeTokens(streamingTokens), normalizeTokens(wholeTokens), `parity mismatch for: ${JSON.stringify(sample)}`)

    // Verify every line-by-line streaming prefix also matches whole-document marked.lexer.
    const lines = sample.split('\n')
    let prefix = ''
    for (let i = 0; i < lines.length; i += 1) {
      prefix += (i > 0 ? '\n' : '') + lines[i]
      const prefixStreaming = blockTokensOf(prefix, true)
      const prefixWhole = lexer(prefix).filter(token => token.type !== 'space')
      assert.deepEqual(normalizeTokens(prefixStreaming), normalizeTokens(prefixWhole), `prefix mismatch at line ${i}: ${JSON.stringify(prefix)}`)
    }
  }

  // Confirm indented heading and rule inside ordered list stay a single 2-item list token.
  clearLexedCache()
  const listWithHeading = blockTokensOf('1. First\n\n   ### Details\n\n   Note:\n$$\nx = 1\n$$\n\n1. Second', true)
  assert.equal(listWithHeading.length, 1)
  assert.equal(listWithHeading[0].type, 'list')
  assert.equal((listWithHeading[0] as { items: unknown[] }).items.length, 2)

  clearLexedCache()
  const listWithRule = blockTokensOf('1. First\n\n   ---\n\n   Note:\n$$\nx = 1\n$$\n\n1. Second', true)
  assert.equal(listWithRule.length, 1)
  assert.equal(listWithRule[0].type, 'list')
  assert.equal((listWithRule[0] as { items: unknown[] }).items.length, 2)

  // Unindented top-level ATX heading and thematic break still terminate the list and split cleanly.
  assert.equal(splitMarkdownBlocks('1. First\n\n### Top heading\n\nTrailing paragraph.')?.length, 3)
  assert.equal(splitMarkdownBlocks('1. First\n\n---\n\nTrailing paragraph.')?.length, 3)
})

test('long streaming replies (> STREAMING_BLOCKS_KEPT) preserve Token identity without LRU thrashing and repeated unclosed comments stay linear', () => {
  clearLexedCache()
  const totalBlocks = STREAMING_BLOCKS_KEPT + 10
  const prefix = Array.from({ length: totalBlocks }, (_, i) => `Paragraph #${i}\n\n`).join('')
  const frame1 = blockTokensOf(`${prefix}tail a`, true)
  const frame2 = blockTokensOf(`${prefix}tail ab`, true)
  assert.equal(frame1.length, totalBlocks + 1)
  assert.equal(frame2.length, totalBlocks + 1)
  for (let i = 0; i < totalBlocks; i += 1) {
    assert.strictEqual(frame2[i], frame1[i], `committed block ${i} lost Token identity past LRU capacity`)
  }
  assert.ok(streamingBlocksCacheSize() <= STREAMING_BLOCKS_KEPT)

  // Repeated unclosed HTML comment markers on a single line must not degrade quadratically.
  const commentLine = `Note ${'<!--x'.repeat(4000)}\n\nNext paragraph.`
  const start = performance.now()
  const pieces = splitMarkdownBlocks(commentLine)
  const elapsedMs = performance.now() - start
  assert.ok(pieces !== null && pieces.length === 2)
  assert.ok(elapsedMs < 500, `expected linear scan on repeated unclosed comments, took ${elapsedMs.toFixed(1)} ms`)
})

test('non-1 ordered list markers and lazy nested quote continuations preserve inline anchor parity with marked.lexer', () => {
  const inlineHtmlCases = [
    // Ordered marker `2.` cannot interrupt a top-level paragraph, so `2.     <a ...>` is inline HTML.
    'Overview\n2.     <a href="https://a.example">Read more\n\nhttps://b.example\n\nEnd </a>',
    // Lazy continuation of a nested blockquote (`bqDepth` drops from 2 -> 1) continues the paragraph.
    '> > Overview\n>     <a href="https://a.example">Read more\n\nhttps://b.example\n\nEnd </a>',
    // Multi-line lazy continuation keeps `prevBqDepth` at 2 across consecutive `>` lines.
    '> > Overview\n> mid line\n>     <a href="https://a.example">Read more\n\nhttps://b.example\n\nEnd </a>',
  ]

  for (const sample of inlineHtmlCases) {
    clearLexedCache()
    const streamingTokens = blockTokensOf(sample, true)
    const wholeTokens = lexer(sample).filter(token => token.type !== 'space')
    assert.deepEqual(
      normalizeTokens(streamingTokens),
      normalizeTokens(wholeTokens),
      `streaming parity mismatch for: ${JSON.stringify(sample)}`,
    )
    // Verify `https://b.example` is NOT turned into a spurious clickable link token.
    const serialized = JSON.stringify(streamingTokens)
    assert.doesNotMatch(serialized, /"type":"link","raw":"https:\/\/b\.example"/, `spurious link emitted for: ${JSON.stringify(sample)}`)
  }

  // Nested quote followed by a shallower `> 2.     <a ...>` matches whole-document marked.lexer too.
  clearLexedCache()
  const nestedQuoteOrdered = '> > Overview\n> 2.     <a href="https://a.example">Read more\n\nhttps://b.example\n\nEnd </a>'
  assert.deepEqual(
    normalizeTokens(blockTokensOf(nestedQuoteOrdered, true)),
    normalizeTokens(lexer(nestedQuoteOrdered).filter(token => token.type !== 'space')),
  )

  // After a blank line, `2.     <a ...>` IS a genuine indented code block inside a list item,
  // so subsequent paragraphs still split incrementally.
  clearLexedCache()
  const afterBlank = 'Overview\n\n2.     <a href="https://a.example">code</a>\n\nFirst para.\n\nSecond para.'
  const pieces = splitMarkdownBlocks(afterBlank)
  assert.ok(pieces !== null && pieces.length === 4, `expected 4-block split after blank line, got ${pieces?.length}`)
  assert.deepEqual(
    normalizeTokens(blockTokensOf(afterBlank, true)),
    normalizeTokens(lexer(afterBlank).filter(token => token.type !== 'space')),
  )
})

test('markdown.tsx, items.tsx, and Chat.tsx wire incremental streaming, React.memo(Block), and memoized ink', () => {
  const markdownSrc = readFileSync(new URL('./markdown.tsx', import.meta.url), 'utf8')
  const itemsSrc = readFileSync(new URL('./items.tsx', import.meta.url), 'utf8')
  const chatSrc = readFileSync(new URL('../Chat.tsx', import.meta.url), 'utf8')

  assert.match(markdownSrc, /const blocks = useMemo\(\(\) => blockTokensOf\(text, streaming\), \[text, streaming\]\)/)
  assert.match(markdownSrc, /const ink = useMemo<Ink>\(/)
  assert.match(markdownSrc, /const Block = memo\(function Block\(/)
  assert.match(itemsSrc, /hasBlockContent\(part, streaming\)/)
  assert.match(itemsSrc, /<Markdown [^>]*streaming=\{streaming\}/)
  assert.match(chatSrc, /function StreamingRow[\s\S]*?<Item [^>]*streaming\s*\/>/)
})
