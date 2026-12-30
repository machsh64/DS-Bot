import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

type Node = { type: unknown; props: Record<string, any> }
const jsx = (type: unknown, props: Node['props']): Node => ({ type, props })
const nodes = (value: unknown): Node[] => Array.isArray(value) ? value.flatMap(nodes)
  : typeof value === 'object' && value !== null && 'props' in value ? [value as Node, ...nodes((value as Node).props.children)] : []

test('one tap answers one question, and the next question waits for it', () => {
  const host: Record<string, any> = {}
  let ask: (request: object) => void = () => {}
  let request: unknown = null
  const refs: { current: unknown }[] = []
  let ref = 0
  let next: (() => void) | undefined
  runInNewContext(ts.transpileModule(readFileSync(new URL('./ConfirmHost.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, {
    exports: host,
    require: (name: string) => ({
      'react/jsx-runtime': { jsx, jsxs: jsx },
      react: { useEffect: (run: () => void) => run(), useRef: (value: unknown) => refs[ref++ % 2] ??= { current: value }, useState: () => [request, (next: unknown) => { request = next }] },
      'react-native': { StyleSheet: { create: (styles: unknown) => styles }, View: 'view', Text: 'text', ScrollView: 'scroll' },
      '../ui/bottom-sheet.tsx': { BottomSheet: 'sheet' },
      '../ui/form.tsx': { Button: 'button' },
      '../ui/i18n.ts': { t: (key: string) => key },
      '../ui/tokens.ts': { useTheme: () => ({ p: {} }), type: {} },
      '../ui/sheet-exit.ts': { afterSheets: (run: () => void) => { next = run } },
      './confirm-store.ts': { hostConfirm: (show: typeof ask) => { ask = show }, settleConfirm: () => {} },
    } as Record<string, unknown>)[name],
  })
  let runs = 0
  host.ConfirmHost()
  ask({ title: 'Delete?', action: 'Delete', message: 'All of it', onConfirm: () => { runs += 1 } })
  const danger = nodes(host.ConfirmHost()).find(node => node.type === 'button' && node.props.variant === 'danger')!
  danger.props.onPress()
  danger.props.onPress()
  assert.equal(runs, 1)
  assert.equal(request, null)
  ask({ title: 'First' })
  ask({ title: 'Second' })
  assert.equal((request as { title: string } | null)?.title, 'First', 'a second question does not replace the first')
  nodes(host.ConfirmHost()).filter(node => node.type === 'button')[1].props.onPress()
  assert.equal(request, null)
  next!()
  assert.equal((request as { title: string } | null)?.title, 'Second')
})
