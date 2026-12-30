import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// The user's own bubble on both sides of DSH 0.2.1-alpha.3: before it, the primitives
// projected user text (`projectUserText`); since, the host draws user contents by the
// `conversation.chat.user.content` factory it hands every slot (#1616).
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const bundle = await build({
  stdin: { contents: "export * from './src/client/user-message.js'", resolveDir: root },
  bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

// Hooks keep their state between renders, so a click and the render after it can be followed.
let hooks = []
let at = 0
const react = {
  Fragment: 'fragment',
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState: (initial) => {
    const index = at++
    if (!(index in hooks)) hooks[index] = initial
    return [hooks[index], (value) => { hooks[index] = typeof value === 'function' ? value(hooks[index]) : value }]
  },
  useMemo: make => make(), useCallback: fn => fn, useEffect: () => {}, useLayoutEffect: () => {},
  useRef: current => ({ current }), useId: () => 'um-id',
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
}
const clipboardWrites = []
const load = (primitives) => {
  const module = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports,
    navigator: {
      clipboard: {
        writeText: (value) => {
          clipboardWrites.push(value)
          return Promise.resolve()
        },
      },
    },
    setTimeout: () => 0,
    require: (name) => {
      const platform = { react, 'react-dom': { createPortal: node => node }, '@deepseek-ai/dsh-client-ui-primitives': primitives }
      if (!(name in platform)) throw new Error(`no platform module ${name}`)
      return platform[name]
    },
  })
  return module.exports
}
// The DSH the tests pin (0.2.2-rc.5) and every release since 0.2.1-alpha.3: no projection.
const current = load({ MarkdownText: () => null, UserTextRun: ({ text }) => text })
// A release before 0.2.1-alpha.3, which projected user text itself.
const older = load({ MarkdownText: () => null, projectUserText: text => [`projected:${text}`] })

const find = (node, match) => {
  if (Array.isArray(node)) return node.flatMap(child => find(child, match))
  if (node === null || typeof node !== 'object') return []
  return [...(match(node) ? [node] : []), ...find(node.children, match)]
}
// Renders the named components of an element tree, leaving the rest as elements.
const expand = (node, names) => {
  if (Array.isArray(node)) return node.flatMap(child => expand(child, names))
  if (node === null || typeof node !== 'object') return node
  if (names.includes(node.type?.name)) return expand(node.type({ ...node.props, children: node.children }), names)
  return { ...node, children: node.children.map(child => expand(child, names)) }
}
const words = node => (Array.isArray(node) ? node.map(words).join('')
  : node === null || typeof node !== 'object' ? String(node ?? '') : node.children.map(words).join(''))
const lines = count => Array.from({ length: count }, (_, index) => `第 ${index + 1} 行`).join('\n')

const roster = { bots: [], byId: { b: { id: 'b', name: 'Writer' } }, roomsById: { room: { members: ['b'] } } }
// What the host hands a chat node: its own render seats beside the node.
const hostProps = (content, { sessionId = 'room', data = {} } = {}) => {
  const drawn = []
  return {
    drawn,
    props: {
      node: { kind: 'user', data: { content, time: 1_700_000_000_000, ...data } },
      sessionId,
      useRoster: select => select(roster),
      actions: {},
      loadImage: () => 'image-url',
      renderFactorySlot: (name, input) => { drawn.push({ name, input }); return { type: `factory:${name}`, props: input, children: [] } },
    },
  }
}
const render = (exports, props) => { at = 0; return expand(exports.UserMessageCell(props), ['UserText', 'ProjectedContent', 'HostContent']) }
const fresh = () => { hooks = [] }

test('the bubble mounts on a DSH with the old text projection or with a user-text registry', () => {
  assert.equal(current.canDrawUserMessages(true), true)
  assert.equal(older.canDrawUserMessages(false), true)
  // Neither: DSH keeps its own bubble.
  assert.equal(current.canDrawUserMessages(false), false)
})

test('on a current DSH a long message folds, and the host draws only the part shown', async () => {
  fresh()
  const text = lines(60)
  const { props, drawn } = hostProps([{ type: 'text', text }])
  const folded = render(current, props)
  const [content] = drawn.filter(item => item.name === 'conversation.chat.user.content')
  assert.ok(content, 'the host content factory draws the text')
  assert.equal(content.input.content.text, lines(10))
  assert.equal(content.input.interactive, true)
  assert.equal(find(folded, node => node.props?.['data-folded'] === true).length, 1)
  const [show] = find(folded, node => node.type === 'button' && node.props.className === 'bt-more')
  assert.match(words(show), /Show all/)
  await show.props.onClick()
  drawn.length = 0
  render(current, props)
  assert.equal(drawn.find(item => item.name === 'conversation.chat.user.content').input.content.text, text)
})

test('a short message is drawn whole with no fold control', () => {
  fresh()
  const { props, drawn } = hostProps([{ type: 'text', text: '你好' }])
  const tree = render(current, props)
  assert.equal(drawn[0].input.content.text, '你好')
  assert.equal(find(tree, node => node.props?.className === 'bt-more').length, 0)
})

test('attachments, references and skills go to the host as it draws them itself', () => {
  fresh()
  const image = { attachmentId: 'i1', name: 'chart.png' }
  const file = { attachmentId: 'f1', name: 'notes.pdf', bytes: 10 }
  const extra = { type: 'tool-result', id: 'x' }
  const { props, drawn } = hostProps([
    { type: 'text', text: '看 @Docs' }, { type: 'image', attachment: image }, { type: 'file', attachment: file }, extra,
  ], { data: { referenceLabels: ['Docs'], skillNames: ['pdf'] } })
  const tree = render(current, props)
  assert.deepEqual(drawn.map(item => item.name), ['conversation.chat.user.content', 'conversation.chat.user.content'])
  const [attachmentLayer, textLayer] = drawn.map(item => item.input)
  assert.deepEqual(JSON.parse(JSON.stringify(attachmentLayer.content)), {
    text: '',
    attachments: [{ type: 'image', image: { attachment: image } }, { type: 'file', file }],
    extraBlocks: [],
  })
  assert.deepEqual(JSON.parse(JSON.stringify(textLayer.content)), {
    text: '看 @Docs',
    attachments: [],
    extraBlocks: [extra],
  })
  assert.deepEqual(JSON.parse(JSON.stringify(textLayer.facts)), { sessionLabels: ['Docs'], skillNames: ['pdf'], botMentionTime: props.node.data.time })
  assert.equal(attachmentLayer.loadImage, props.loadImage)
  assert.equal(textLayer.interactive, true)
  // Keep DS Bot's reference line below the host content.
  assert.match(words(find(tree, node => node.props?.className === 'bt-urefs')[0]), /Docs/)
})

test('text blocks join as the host joins them, and no facts are made up', () => {
  fresh()
  const { props, drawn } = hostProps([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }], { data: { time: undefined } })
  render(current, props)
  const { input } = drawn[0]
  assert.equal(input.content.text, 'ab')
  assert.deepEqual(JSON.parse(JSON.stringify(input.facts)), {})
})

test('the shell keeps the exact time as a tooltip, the copy of the whole text and the steering mark', () => {
  fresh()
  const text = lines(60)
  const { props } = hostProps([{ type: 'text', text }])
  const tree = render(current, { ...props, node: { ...props.node, kind: 'steering' } })
  // No visible clock strip at all; the exact time rides the message stack as a title,
  // not the row container, so HoverTip tools never see it inherited as a native tooltip.
  assert.equal(find(tree, node => node.props?.className === 'bt-utime').length, 0)
  assert.equal(tree.props.className, 'bt-umsg')
  assert.equal(tree.props.title, undefined)
  const [stack] = find(tree, node => node.props?.className === 'bt-ustack')
  assert.equal(typeof stack.props.title, 'string')
  assert.equal(find(tree, node => node.props?.['data-steering'] === true).length, 1)
  const [copy] = find(tree, node => node.type?.name === 'CopyButton')
  assert.equal(copy.props.text, text)
})

test('on a current DSH the host bubble is the one text source, so a quote is not doubled', () => {
  fresh()
  const { props } = hostProps([{ type: 'text', text: lines(60) }])
  const tree = render(current, props)
  assert.equal(find(tree, node => node.props?.['data-text-interaction-source'] !== undefined).length, 0)
})

// A slot registry with the two calls installUserBubble makes.
const registry = () => {
  const entries = new Map()
  const listeners = new Map()
  const notify = key => { for (const fn of listeners.get(key) ?? []) fn() }
  return {
    listeners,
    entries: key => entries.get(key) ?? [],
    subscribe: (key, fn) => {
      listeners.set(key, new Set([...(listeners.get(key) ?? []), fn]))
      return () => listeners.get(key).delete(fn)
    },
    add: (key, entry) => { entries.set(key, [...(entries.get(key) ?? []), entry]); notify(key) },
    remove: (key, entry) => { entries.set(key, (entries.get(key) ?? []).filter(item => item !== entry)); notify(key) },
  }
}

test('DS Bot draws the user rows only while no plugin marks where a message came from', () => {
  const slots = registry()
  let drawn = 0
  const draw = () => { drawn += 1; return () => { drawn -= 1 } }
  const off = current.installUserBubble(slots, draw)
  assert.equal(drawn, 1, 'no source marks: DS Bot draws the rows')
  // A source mark that registers later (Liveshare) takes the rows back to DSH's own,
  // which renders the mark; only that row declares the slot it lives in.
  const mark = { component: () => null }
  slots.add(current.USER_SOURCE_SLOT, mark)
  assert.equal(drawn, 0)
  slots.add(current.USER_SOURCE_SLOT, { component: () => null })
  assert.equal(drawn, 0)
  slots.remove(current.USER_SOURCE_SLOT, mark)
  assert.equal(drawn, 0, 'one mark is still there')
  slots.remove(current.USER_SOURCE_SLOT, slots.entries(current.USER_SOURCE_SLOT)[0])
  assert.equal(drawn, 1, 'the last mark gone: DS Bot draws again')
  off()
  assert.equal(drawn, 0)
  assert.equal(slots.listeners.get(current.USER_SOURCE_SLOT).size, 0)
  assert.equal(slots.listeners.get(current.USER_TEXT_NODE_SLOT).size, 0)
})

test('HostContent avoids folding long quoted messages while DSH quote rendering is registered', () => {
  const slots = registry()
  const off = current.installUserBubble(slots, () => () => {})
  const longQuote = Array.from({ length: 35 }, (_, i) => `> 引用第 ${i + 1} 行：${'较长的引用内容用于测试长文本引用。'.repeat(4)}`).join('\n')
  const withReply = `${longQuote}\n\n我建议保留`
  try {
    // Without DSH's quote node entry, the long quote still folds as plain text.
    fresh()
    const withoutQuote = hostProps([{ type: 'text', text: withReply }])
    const foldedTree = render(current, withoutQuote.props)
    assert.equal(find(foldedTree, node => node.props?.['data-folded'] === true).length, 1)

    // Once DSH's message-quotes plugin registers the `quote` node, HostContent passes the full
    // message through so DSH's compact QuotePreview renders cleanly alongside the user's reply.
    slots.add(current.USER_TEXT_NODE_SLOT, { options: { key: 'quote' }, component: () => null })
    fresh()
    const withQuote = hostProps([{ type: 'text', text: withReply }])
    const openTree = render(current, withQuote.props)
    assert.equal(find(openTree, node => node.props?.['data-folded'] === true).length, 0)
    assert.equal(withQuote.drawn.at(-1).input.content.text, withReply)

    // CommonMark 1-3 leading spaces before `>` are also recognized by DSH's quoteRule; 4 spaces still fold.
    for (const n of [1, 2, 3, 4]) {
      const indented = `${Array(28).fill(`${' '.repeat(n)}> ${'文'.repeat(33 - n)}`).join('\n')}\n\n好的`
      fresh()
      const res = hostProps([{ type: 'text', text: indented }])
      const tree = render(current, res.props)
      const expectFolded = n > 3
      assert.equal(find(tree, node => node.props?.['data-folded'] === true).length, expectFolded ? 1 : 0, `indent n=${n}`)
      assert.equal(res.drawn.at(-1).input.content.text.endsWith('好的'), !expectFolded, `reply visible n=${n}`)
    }

    // Repeat disposal of an older install does not clobber a newer active install.
    const off2 = current.installUserBubble(slots, () => () => {})
    off()
    off()
    fresh()
    const stillOpen = hostProps([{ type: 'text', text: withReply }])
    assert.equal(find(render(current, stillOpen.props), node => node.props?.['data-folded'] === true).length, 0)
    off2()
  } finally {
    off()
  }
})

test('a source mark already there when DS Bot installs keeps DSH\'s own rows', () => {
  const slots = registry()
  slots.add(current.USER_SOURCE_SLOT, { component: () => null })
  let drawn = 0
  const off = current.installUserBubble(slots, () => { drawn += 1; return () => { drawn -= 1 } })
  assert.equal(drawn, 0)
  off()
  assert.equal(drawn, 0)
})

test('an older DSH still draws the text through its projection, folded', () => {
  fresh()
  const { props, drawn } = hostProps([{ type: 'text', text: lines(60) }])
  const tree = render(older, props)
  assert.equal(drawn.length, 0)
  assert.match(words(tree), /projected:第 1 行/)
  assert.doesNotMatch(words(tree), /第 11 行/)
  assert.equal(find(tree, node => node.props?.['data-folded'] === true).length, 1)
})

test('API messages display via API · TokenName from apiVia and post-restart roster.api.tokens in both DSH modes', () => {
  const expandVia = (mod, props) => {
    at = 0
    return expand(mod.UserMessageCell(props), ['UserText', 'ProjectedContent', 'HostContent', 'ViaTag'])
  }
  for (const [label, mod] of [['current', current], ['older', older]]) {
    // 1. Live in-memory apiVia takes precedence over generic source.rpcId
    fresh()
    const liveRoster = {
      ...roster,
      apiVia: { room: { 7: 'Claude Code' } },
      api: { tokens: [{ keyId: 'k1', name: 'Renamed Later' }] },
    }
    const live = hostProps([{ type: 'text', text: 'hi' }], {
      data: { seq: 7, source: { kind: 'user', rpcId: 'api:k1:run_1' } },
    })
    let pickedValue
    live.props.useRoster = (select) => {
      pickedValue = select(liveRoster)
      return pickedValue
    }
    const liveTree = expandVia(mod, live.props)
    const liveVia = find(liveTree, node => node.props?.className === 'bt-uvia')
    assert.equal(liveVia.length, 1, `${label}: live apiVia should render a via badge`)
    assert.match(words(liveVia[0]), /Claude Code/, `${label}: live apiVia must not be shadowed by bare "api"`)
    if (label === 'current') assert.equal(pickedValue, 'api:Claude Code', 'current mode selector must return primitive string for Object.is memoization')

    // 2. Post-restart fallback: apiVia is empty, resolves token name via roster.api.tokens
    fresh()
    const restartRoster = {
      ...roster,
      apiVia: {},
      api: { tokens: [{ keyId: 'k2', name: 'CI Pipeline' }] },
    }
    const restarted = hostProps([{ type: 'text', text: 'hi' }], {
      data: { seq: 9, source: { kind: 'user', rpcId: 'api:k2:run_2' } },
    })
    restarted.props.useRoster = select => select(restartRoster)
    const restartedTree = expandVia(mod, restarted.props)
    const restartedVia = find(restartedTree, node => node.props?.className === 'bt-uvia')
    assert.equal(restartedVia.length, 1, `${label}: post-restart fallback should render a via badge`)
    assert.match(words(restartedVia[0]), /CI Pipeline/, `${label}: post-restart fallback should resolve token name from roster.api.tokens`)
  }
})

test('plugin user-message Copy masks tokens, URL passwords, and PEM keys by default and follows reveal state', async () => {
  const joinStr = (...parts) => parts.join('')
  const token = joinStr('sk-', 'proj9876543210AbCdEfGhIjKlMnOpQr')
  const urlPass = 'TopS3cretDbPass!'
  const pemBegin = joinStr('-----BEGIN ', 'PRIVATE KEY-----')
  const pemEnd = joinStr('-----END ', 'PRIVATE KEY-----')
  const pemBody = 'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSk'
  const pem = `${pemBegin}\n${pemBody}\n${pemEnd}`
  const text = `Use ${token} with https://admin:${urlPass}@db.example.com/app\n${pem}`

  // 1. Current DSH (HostContent): CopyButton receives masked text and never writes raw secrets to clipboard.
  fresh()
  clipboardWrites.length = 0
  const { props: currentProps } = hostProps([{ type: 'text', text }])
  const currentTree = expand(
    current.UserMessageCell(currentProps),
    ['UserText', 'ProjectedContent', 'HostContent', 'CopyButton'],
  )
  const [currentCopyBtn] = find(currentTree, node => node.type === 'button' && node.props?.className === 'bt-tool')
  assert.ok(currentCopyBtn, 'current mode renders Copy button')
  currentCopyBtn.props.onClick()
  assert.equal(clipboardWrites.length, 1)
  const copiedCurrent = clipboardWrites[0]
  assert.equal(copiedCurrent.includes(token), false, 'clipboard must never hold raw API token')
  assert.equal(copiedCurrent.includes(urlPass), false, 'clipboard must never hold raw URL password')
  assert.equal(copiedCurrent.includes(pemBody), false, 'clipboard must never hold raw PEM body')
  assert.equal(copiedCurrent.includes('sk-proj9'), true, 'token prefix preserved')
  assert.equal(copiedCurrent.includes('https://admin:'), true, 'URL scheme/user preserved')
  assert.equal(copiedCurrent.includes('@db.example.com/app'), true, 'URL host/path preserved')
  assert.equal(copiedCurrent.includes(pemBegin), true, 'PEM header preserved')

  // 2. Folded long message in current DSH: Copy still masks secrets past the fold cut.
  fresh()
  clipboardWrites.length = 0
  const foldedText = `${lines(20)}\n${text}`
  const { props: foldedProps } = hostProps([{ type: 'text', text: foldedText }])
  const foldedTree = expand(
    current.UserMessageCell(foldedProps),
    ['UserText', 'ProjectedContent', 'HostContent', 'CopyButton'],
  )
  const [foldedCopyBtn] = find(foldedTree, node => node.type === 'button' && node.props?.className === 'bt-tool')
  foldedCopyBtn.props.onClick()
  assert.equal(clipboardWrites[0].includes(token), false)
  assert.equal(clipboardWrites[0].includes(urlPass), false)
  assert.equal(clipboardWrites[0].includes(pemBody), false)

  // 3. Legacy ProjectedContent mode: masks secrets in display & Copy, and revealing one secret updates only that secret in Copy.
  fresh()
  clipboardWrites.length = 0
  const { props: olderProps } = hostProps([{ type: 'text', text }])
  const renderOlder = () => {
    at = 0
    return expand(older.UserMessageCell(olderProps), ['UserText', 'ProjectedContent', 'HostContent', 'CopyButton'])
  }
  const maskedTree = renderOlder()
  assert.equal(words(maskedTree).includes(token), false, 'older display masks token')
  assert.equal(words(maskedTree).includes(urlPass), false, 'older display masks URL password')
  assert.equal(words(maskedTree).includes(pemBody), false, 'older display masks PEM body')
  const [olderCopyBefore] = find(maskedTree, node => node.type === 'button' && node.props?.className === 'bt-tool')
  olderCopyBefore.props.onClick()
  assert.equal(clipboardWrites[0].includes(token), false)
  assert.equal(clipboardWrites[0].includes(urlPass), false)
  assert.equal(clipboardWrites[0].includes(pemBody), false)

  // Reveal only the first secret (the API token).
  const toggles = find(maskedTree, node => node.type === 'button' && node.props?.className === 'dsb-secret-toggle')
  assert.equal(toggles.length, 3, 'all 3 secrets have independent reveal toggles')
  toggles[0].props.onClick({ stopPropagation() {} })
  const revealedTree = renderOlder()
  assert.equal(words(revealedTree).includes(token), true, 'revealed token displays verbatim')
  assert.equal(words(revealedTree).includes(urlPass), false, 'unrevealed URL password stays masked')
  assert.equal(words(revealedTree).includes(pemBody), false, 'unrevealed PEM stays masked')
  const [olderCopyAfter] = find(revealedTree, node => node.type === 'button' && node.props?.className === 'bt-tool')
  olderCopyAfter.props.onClick()
  assert.equal(clipboardWrites[1].includes(token), true, 'Copy includes explicitly revealed token')
  assert.equal(clipboardWrites[1].includes(urlPass), false, 'Copy keeps unrevealed URL password masked')
  assert.equal(clipboardWrites[1].includes(pemBody), false, 'Copy keeps unrevealed PEM masked')
})

test('P1-23: UserMessageCell and hostContent strip Live voice headers and drop shifted mentionRefs', () => {
  const header = '[Live voice · Live voice mode: reply short. Visible workspace: file=/secret/app.js:12]\n'
  const full = `${header}Check @Writer please`
  const shiftedRefs = [{ start: header.length + 6, end: header.length + 13, botId: 'b' }]
  const plainRefs = [{ start: 6, end: 13, botId: 'b' }]

  // hostContent drops stale botMentionRefs when Live voice header is stripped, and preserves them when untouched.
  const strippedHost = current.hostContent([{ type: 'text', text: full }], { mentionRefs: shiftedRefs })
  assert.equal(strippedHost.text, 'Check @Writer please')
  assert.equal(strippedHost.facts.botMentionRefs, undefined)
  const plainHost = current.hostContent([{ type: 'text', text: 'Check @Writer please' }], { mentionRefs: plainRefs })
  assert.equal(plainHost.text, 'Check @Writer please')
  assert.deepEqual(JSON.parse(JSON.stringify(plainHost.facts.botMentionRefs)), plainRefs)

  // Current DSH (HostContent)
  fresh()
  const { props: curProps, drawn } = hostProps([{ type: 'text', text: full }], { data: { mentionRefs: shiftedRefs } })
  const curTree = render(current, curProps)
  assert.equal(drawn[0].input.content.text, 'Check @Writer please')
  assert.equal(drawn[0].input.facts.botMentionRefs, undefined)
  const [copyCur] = find(curTree, node => node.type?.name === 'CopyButton')
  assert.equal(copyCur.props.text, 'Check @Writer please')

  // Legacy DSH (ProjectedContent)
  fresh()
  const { props: oldProps } = hostProps([{ type: 'text', text: full }])
  const oldTree = render(older, oldProps)
  assert.doesNotMatch(words(oldTree), /Live voice/)
  assert.match(words(oldTree), /Check/)
  assert.equal(find(oldTree, node => node.props?.className === 'bt-umention').length, 1)
})

test('both HostContent and ProjectedContent anchor .bt-utools on .bt-ubody-line and keep fold controls outside it', async () => {
  const longText = 'Long folded message text that exceeds the 1500 character threshold. '.repeat(26)
  for (const [label, mod] of [['current', current], ['older', older]]) {
    // 1. Folded long message (> FOLD_AT chars): .bt-fold stays a sibling outside .bt-ubody-line.
    fresh()
    const { props } = hostProps([{ type: 'text', text: longText }])
    const foldedTree = render(mod, props)
    const [hostWrap] = find(foldedTree, node => node.props?.className === 'bt-uhost')
    assert.ok(hostWrap, `${label}: folded message wraps bubble line and fold control in .bt-uhost`)
    const directChildren = hostWrap.children.filter(child => child && typeof child === 'object')
    assert.equal(directChildren[0]?.props?.className, 'bt-ubody-line', `${label}: .bt-ubody-line is the first child inside .bt-uhost`)
    assert.equal(directChildren[1]?.props?.className, 'bt-fold', `${label}: .bt-fold sits directly beside .bt-ubody-line`)
    assert.equal(find(directChildren[0], node => node.props?.className === 'bt-utools').length, 1, `${label}: .bt-utools sits inside .bt-ubody-line`)
    assert.equal(find(directChildren[0], node => node.props?.className === 'bt-fold').length, 0, `${label}: .bt-fold must not sit inside .bt-ubody-line`)
    assert.equal(find(foldedTree, node => node.props?.['data-folded'] === true).length, 1, `${label}: exactly one data-folded marker`)
    if (label === 'older') {
      const [bubble] = find(directChildren[0], node => node.props?.className === 'bt-ubody')
      assert.ok(bubble, 'older: .bt-ubody sits inside .bt-ubody-line')
      assert.equal(bubble.props['data-folded'], true, 'older: data-folded stays on .bt-ubody')
      assert.equal(find(bubble, node => node.props?.className === 'bt-fold').length, 0, 'older: .bt-fold sits outside .bt-ubody')
    }
    // Expand and verify .bt-fold ("Show less") remains outside .bt-ubody-line.
    const [showAll] = find(directChildren[1], node => node.type === 'button' && node.props?.className === 'bt-more')
    await showAll.props.onClick()
    const expandedTree = render(mod, props)
    const [expandedWrap] = find(expandedTree, node => node.props?.className === 'bt-uhost')
    const expandedChildren = expandedWrap.children.filter(child => child && typeof child === 'object')
    assert.equal(expandedChildren[0]?.props?.className, 'bt-ubody-line', `${label}: expanded keeps .bt-ubody-line`)
    assert.equal(expandedChildren[1]?.props?.className, 'bt-fold', `${label}: expanded keeps .bt-fold outside .bt-ubody-line`)
    assert.match(words(expandedChildren[1]), /Show less/)

    // 2. Message with attachments and text keeps attachments outside .bt-ubody-line.
    fresh()
    const withAtt = hostProps([
      { type: 'file', attachment: { attachmentId: 'f1', name: 'notes.pdf', bytes: 12 } },
      { type: 'text', text: 'Please review.' },
    ])
    const attTree = render(mod, withAtt.props)
    const [bodyLine] = find(attTree, node => node.props?.className === 'bt-ubody-line')
    assert.ok(bodyLine, `${label}: text message wraps body and tools in .bt-ubody-line`)
    assert.equal(find(bodyLine, node => node.props?.className === 'bt-utools').length, 1)
    assert.equal(find(bodyLine, node => node.props?.className === 'bt-uattach').length, 0)
    if (label === 'current') {
      const factoryInLine = find(bodyLine, node => node.type === 'factory:conversation.chat.user.content')
      assert.equal(factoryInLine.length, 1, 'current: only text layer sits in .bt-ubody-line')
      assert.equal(factoryInLine[0].props.content.attachments.length, 0)
    }

    // 3. Attachment-only message renders no .bt-utools and no .bt-ubody-line.
    fresh()
    const attOnly = hostProps([
      { type: 'file', attachment: { attachmentId: 'f1', name: 'notes.pdf', bytes: 12 } },
    ])
    const attOnlyTree = render(mod, attOnly.props)
    assert.equal(find(attOnlyTree, node => node.props?.className === 'bt-ubody-line').length, 0, `${label}: attachment-only has no .bt-ubody-line`)
    assert.equal(find(attOnlyTree, node => node.props?.className === 'bt-utools').length, 0, `${label}: attachment-only has no .bt-utools`)
  }
})
