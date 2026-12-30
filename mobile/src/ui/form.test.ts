import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

type Node = { type: unknown; props: Record<string, any> }

const jsx = (type: unknown, props: Node['props']) => ({ type, props })
const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && 'props' in value
const toArray = (children: unknown): unknown[] => [children].flat(Infinity).filter(child => child !== null && child !== undefined && typeof child !== 'boolean')

let typed: string | null = null
let leaving: (() => void)[] = []
const load = (react: Record<string, unknown>) => {
  const form: Record<string, any> = {}
  runInNewContext(ts.transpileModule(readFileSync(new URL('./form.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, {
    exports: form,
    require: (name: string) => ({
      'react/jsx-runtime': react.jsx === undefined ? { jsx, jsxs: jsx, Fragment: 'fragment' } : react,
      react,
      'react-native': { StyleSheet: { create: (styles: unknown) => styles }, Platform: { OS: 'android' }, View: 'view', Text: 'text', Pressable: 'pressable' },
      'react-native-reanimated': { default: { View: 'animated-view' }, __esModule: true, useSharedValue: (value: unknown) => ({ value }), useAnimatedStyle: () => ({}), useReducedMotion: () => true, withSpring: (value: unknown) => value },
      './press.tsx': { Press: 'press' },
      './tokens.ts': { useTheme: () => ({ p: {}, dark: false }), type: {}, radius: {}, shadow: () => ({}) },
    } as Record<string, unknown>)[name] ?? {},
  })
  return form
}
const form = load({
  Fragment: 'fragment', isValidElement: isNode, Children: { toArray }, useCallback: (run: unknown) => run, useRef: (value: unknown) => ({ current: value }),
  useState: (value: unknown) => [value === null ? typed : value, () => {}],
  useEffect: (run: () => unknown) => { const leave = run(); if (typeof leave === 'function') leaving.push(leave as () => void) },
})

function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes)
  if (!isNode(value)) return []
  return [value, ...(typeof value.type === 'function' ? nodes((value.type as (props: unknown) => unknown)(value.props)) : nodes(value.props.children))]
}

test('a disabled button is disabled to the finger and to a screen reader', () => {
  const button = (props: object) => nodes(form.Button({ label: 'Save', onPress: () => {}, ...props })).find(node => node.type === 'pressable')!
  assert.equal(button({ disabled: true }).props.disabled, true)
  assert.equal(button({ disabled: true }).props.accessibilityState.disabled, true)
  assert.equal(button({ busy: true }).props.disabled, true, 'a busy button takes no second press')
  assert.ok(!button({}).props.disabled)
})

test('a switch line is one target that reports its state and flips it', () => {
  const picked: boolean[] = []
  const line = (on: boolean) => nodes(form.SwitchRow({ label: 'Private', on, onChange: (next: boolean) => picked.push(next) })).find(node => node.props.accessibilityRole === 'switch')!
  assert.equal(line(true).props.accessibilityState.checked, true)
  line(true).props.onPress()
  line(false).props.onPress()
  assert.deepEqual(picked, [false, true])
})

test('a section with nothing to show leaves no empty card', () => {
  assert.equal(form.Section({ label: 'Work', children: [null, false, undefined] }), null)
  assert.equal(form.Section({ label: 'Work', children: jsx('fragment', { children: [null] }) }), null)
  assert.ok(form.Section({ label: 'Work', children: [null, jsx('text', {})] }))
})

// Pages grew their own copy of a row, a switch and a button once, and drifted apart.
test('screens build their forms from this file, not from copies of it', () => {
  const dir = new URL('../screens/', import.meta.url)
  for (const file of readdirSync(dir).filter(name => name.endsWith('.tsx'))) {
    const source = readFileSync(new URL(file, dir), 'utf8')
    for (const name of ['Page', 'Section', 'Row', 'SwitchRow', 'Segmented', 'InputRow', 'Button']) {
      assert.doesNotMatch(source, new RegExp(`function ${name}\\(`), `${file} defines its own ${name}`)
    }
  }
})

test('what was typed is saved once when the page is left, and never into a disabled field', () => {
  const field = (props: object) => {
    const saved: string[] = []
    leaving = []
    typed = ' New name '
    const input = form.Field({ label: 'Name', value: 'Old name', onSave: async (next: string) => { saved.push(next); return true }, ...props })
    typed = null
    return { saved, input, leave: () => leaving.forEach(run => run()) }
  }
  const left = field({})
  left.leave()
  assert.deepEqual(left.saved, ['New name'], 'the back button does not blur the field first')
  const blurred = field({})
  blurred.input.props.onBlur()
  blurred.leave()
  assert.deepEqual(blurred.saved, ['New name'])
  const locked = field({ disabled: true })
  locked.leave()
  assert.deepEqual(locked.saved, [])
})

test('what was typed stays until it is saved, and is sent again after a failure', async () => {
  typed = 'Taken name'
  const drafts: unknown[] = []
  const answers = [false, true]
  let sent = 0
  const own = load({
    Fragment: 'fragment', isValidElement: isNode, Children: { toArray }, useCallback: (run: unknown) => run, useRef: (value: unknown) => ({ current: value }), useEffect: () => {},
    useState: () => [typed, (next: (now: unknown) => unknown) => drafts.push(next(typed))],
  })
  const input = own.Field({ label: 'Name', value: 'Old name', onSave: async () => { sent += 1; return answers.shift() } })
  typed = null
  input.props.onBlur()
  input.props.onBlur()
  assert.equal(sent, 1, 'one send at a time')
  await new Promise(resolve => setImmediate(resolve))
  typed = 'Taken name'
  assert.deepEqual(drafts, [])
  input.props.onBlur()
  await new Promise(resolve => setImmediate(resolve))
  typed = null
  assert.equal(sent, 2)
  assert.deepEqual(drafts, [null])
})

test('leaving gives up what was refused, and saves what was never sent', async () => {
  const leave = async (blurFirst: boolean) => {
    let gone = () => {}
    let sent = 0
    const own = load({
      Fragment: 'fragment', isValidElement: isNode, Children: { toArray }, useCallback: (run: unknown) => run, useRef: (value: unknown) => ({ current: value }),
      useEffect: (run: () => () => void) => { gone = run() }, useState: () => ['Taken name', () => {}],
    })
    const input = own.Field({ label: 'Name', value: 'Old name', onSave: async () => { sent += 1; throw new Error('refused') } })
    if (blurFirst) input.props.onBlur()
    await new Promise(resolve => setImmediate(resolve))
    gone()
    await new Promise(resolve => setImmediate(resolve))
    return sent
  }
  assert.equal(await leave(true), 1)
  assert.equal(await leave(false), 1)
})

test('what was refused, taken back and typed again is saved on leaving', async () => {
  const refs: { current: unknown }[] = []
  let at = 0
  let draft: string | null = null
  let gone = () => {}
  const sent: string[] = []
  const own = load({
    Fragment: 'fragment', isValidElement: isNode, Children: { toArray }, useCallback: (run: unknown) => run,
    useRef: (value: unknown) => refs[at++] ??= { current: value },
    useEffect: (run: () => () => void) => { gone = run() },
    useState: () => [draft, (next: unknown) => { draft = typeof next === 'function' ? next(draft) : next as string | null }],
  })
  const type = (text: string) => { draft = text; at = 0; return own.Field({ label: 'Name', value: 'Alice', onSave: async (next: string) => { sent.push(next); return false } }) }
  const tick = () => new Promise(resolve => setImmediate(resolve))
  type('Bob').props.onBlur(); await tick()
  type('Alice').props.onBlur(); await tick()
  type('Bob'); gone(); await tick()
  assert.deepEqual(sent, ['Bob', 'Bob'])
})

test('edits go out in the order they were made, a change back included', async () => {
  const open = (host: string, props: object = {}) => {
    const refs: { current: unknown }[] = []
    let at = 0
    let draft: string | null = null
    let value = host
    let gone = () => {}
    const sent: string[] = []
    const waiting: ((ok: boolean) => void)[] = []
    const own = load({
      Fragment: 'fragment', isValidElement: isNode, Children: { toArray }, useCallback: (run: unknown) => run,
      useRef: (first: unknown) => refs[at++] ?? (refs[at - 1] = { current: first }),
      useEffect: (run: () => () => void) => { gone = run() },
      useState: () => [draft, (next: any) => { draft = typeof next === 'function' ? next(draft) : next }],
    })
    const render = () => {
      at = 0
      return own.Field({ label: 'Name', value, ...props, onSave: (next: string) => { sent.push(next); return new Promise<boolean>(resolve => waiting.push(resolve)) } }).props
    }
    return {
      sent,
      type: (text: string) => { render().onChangeText(text) },
      blur: () => render().onBlur(),
      leave: () => { render(); gone() },
      reports: (next: string) => { value = next; render() },
      answer: async (ok: boolean) => { waiting.shift()?.(ok); await new Promise(resolve => setImmediate(resolve)) },
      draft: () => draft,
    }
  }
  // The link shows a write at once, so the reported value moves with it.
  const back = open('A')
  back.type('B'); back.blur(); back.reports('B')
  back.type('A'); back.leave()
  assert.deepEqual(back.sent, ['B', 'A'])

  const early = open('A')
  early.type('B'); early.blur()
  early.type('A'); early.blur()
  assert.deepEqual(early.sent, ['B', 'A'], 'before the value has moved too')
  await early.answer(true)
  assert.equal(early.draft(), 'A', 'the earlier answer settles nothing')
  await early.answer(true)
  assert.equal(early.draft(), null)

  const same = open('A')
  same.type('B '); same.blur()
  same.type('B'); same.blur()
  await same.answer(true)
  assert.deepEqual(same.sent, ['B'])
  assert.equal(same.draft(), null)

  const typing = open('A')
  typing.type('B'); typing.blur(); typing.reports('B')
  typing.type('Bo')
  await typing.answer(true)
  assert.equal(typing.draft(), 'Bo', 'what was typed since stays')

  const failed = open('A')
  failed.type('B'); failed.blur()
  await failed.answer(false)
  assert.equal(failed.draft(), 'B')
  failed.leave()
  assert.deepEqual(failed.sent, ['B'], 'leaving gives it up')

  const needed = open('A', { required: true })
  needed.type(' '); needed.blur()
  assert.deepEqual(needed.sent, [])
  assert.equal(needed.draft(), null, 'the saved text comes back')
})

test('a row that comes or goes leaves the keys of its neighbours alone', () => {
  const require = createRequire(import.meta.url)
  const React = require('react')
  const real = load({ ...React, ...require('react/jsx-runtime') })
  const keys = (photo: boolean) => {
    const section = real.Section({ children: [
      React.createElement('name', { key: 'name' }),
      photo ? React.createElement('photo', { key: 'photo' }) : null,
      React.createElement(React.Fragment, { key: 'more' }, React.createElement('a'), photo ? React.createElement('b') : null, React.createElement('notice')),
    ] })
    const card = section.props.children[1]
    return Object.fromEntries(card.props.children.map((row: any) => [row.props.children[1].type, row.key]))
  }
  const before = keys(false)
  const after = keys(true)
  assert.equal(new Set(Object.values(after)).size, 5)
  for (const row of Object.keys(before)) assert.equal(after[row], before[row], row)
})
