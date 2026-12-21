import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { enterMode, sendsOnEnter } from './enter-key.ts'

// Node runs the native copy of a platform file, so the browser one is loaded below
// under its own name to keep both under test.
import { enterHandler as nativeEnter, submitProps as nativeProps } from './composer.enter.ts'
import { enterHandler as webEnter, submitProps as webProps } from './composer.enter.web.ts'

test('native mobile defaults to newline, while web follows the computer until overridden', () => {
  assert.equal(enterMode(undefined), 'newline')
  assert.equal(enterMode(undefined, 'ios'), 'newline')
  assert.equal(enterMode({}, 'android'), 'newline')
  assert.equal(enterMode(undefined, 'web'), 'follow')
  assert.equal(enterMode({}, 'web'), 'follow')
  assert.equal(enterMode({ enterToSend: 'follow' }, 'ios'), 'follow')
  assert.equal(enterMode({ enterToSend: 'follow' }, 'android'), 'follow')
  assert.equal(enterMode({ enterToSend: 'send' }, 'ios'), 'send')
  assert.equal(enterMode({ enterToSend: 'newline' }, 'web'), 'newline')
})

test('following the computer keeps its default of sending, and its off switch', () => {
  assert.equal(sendsOnEnter('follow', undefined), true)
  assert.equal(sendsOnEnter('follow', {}), true)
  assert.equal(sendsOnEnter('follow', { enterToSend: false }), false)
  assert.equal(sendsOnEnter('follow', { enterToSend: true }), true)
})

test('the phone keeps its own answer when it has one', () => {
  assert.equal(sendsOnEnter('send', { enterToSend: false }), true)
  assert.equal(sendsOnEnter('newline', { enterToSend: true }), false)
})

test('the native build names the props both ways, so switching clears the last one', () => {
  assert.deepEqual(nativeProps(true), { returnKeyType: 'send', submitBehavior: 'submit' })
  assert.deepEqual(nativeProps(false), { returnKeyType: 'default', submitBehavior: 'newline' })
})

test('the native build leaves Enter to the platform, never to a key handler', () => {
  assert.equal(nativeEnter(true, () => assert.fail('the native handler must not send')), undefined)
})

test('the browser build handles Enter itself, since react-native-web ignores submitBehavior', () => {
  assert.deepEqual(webProps(true), {}, 'no prop the browser would ignore')

  const sent: string[] = []
  const press = (over: Record<string, unknown> = {}, sends = true) => {
    let kept = false
    webEnter(sends, () => sent.push('send'))?.({
      preventDefault: () => { kept = true },
      nativeEvent: { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13, ...over },
    } as never)
    return kept
  }

  assert.equal(press(), true, 'Enter sends and keeps the newline out')
  assert.deepEqual(sent, ['send'])
  assert.equal(press({ shiftKey: true }), false, 'Shift+Enter keeps the newline')
  assert.equal(press({ isComposing: true }), false, 'a composing IME does not send')
  assert.equal(press({ isComposing: false, keyCode: 229 }), false, 'a CJK IME closing Enter does not send')
  assert.deepEqual(sent, ['send'], 'only the plain Enter sent')
  assert.equal(webEnter(false, () => sent.push('no')), undefined, 'newline mode leaves the key alone')
  assert.equal(press({}, false), false)

  const picked: string[] = []
  const pressWithPicker = (over: Record<string, unknown> = {}, sends = true) => {
    let kept = false
    webEnter(sends, () => sent.push('send-while-open'), () => picked.push('pick'))?.({
      preventDefault: () => { kept = true },
      nativeEvent: { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13, ...over },
    } as never)
    return kept
  }
  assert.equal(pressWithPicker({}, true), true, 'plain Enter accepts the top picker candidate instead of sending')
  assert.equal(pressWithPicker({}, false), true, 'plain Enter accepts the top picker candidate even in newline mode')
  assert.equal(pressWithPicker({ shiftKey: true }, true), false, 'Shift+Enter keeps newline while picker is open')
  assert.equal(pressWithPicker({ isComposing: true }, true), false, 'IME composition does not accept picker')
  assert.equal(pressWithPicker({ isComposing: false, keyCode: 229 }, true), false, 'CJK IME closing Enter does not accept picker')
  assert.deepEqual(picked, ['pick', 'pick'])
  assert.deepEqual(sent, ['send'], 'picker Enter never sent the partial trigger')

  // Holding Enter: auto-repeat events must be prevented and never send or re-pick.
  assert.equal(press({ repeat: true }, true), true, 'repeated Enter in send mode is prevented')
  assert.equal(pressWithPicker({ repeat: true }, true), true, 'repeated Enter with picker open is prevented')
  let topLevelRepeatKept = false
  webEnter(true, () => sent.push('send-top-repeat'))?.({
    repeat: true,
    preventDefault: () => { topLevelRepeatKept = true },
    nativeEvent: { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13 },
  } as never)
  assert.equal(topLevelRepeatKept, true, 'top-level synthetic event repeat is also prevented')
  assert.deepEqual(picked, ['pick', 'pick'])
  assert.deepEqual(sent, ['send'])

  // Holding Enter across picker accept -> close -> repeat -> release -> fresh Enter:
  let open = true
  let waitingRelease = false
  const sequence: string[] = []
  const fire = (over: Record<string, unknown> = {}, sends = true) => {
    let kept = false
    const handler = webEnter(
      sends,
      () => sequence.push('send'),
      open
        ? () => {
            waitingRelease = true
            open = false
            sequence.push('pick')
          }
        : undefined,
      () => waitingRelease,
    )
    handler?.({
      preventDefault: () => { kept = true },
      nativeEvent: { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13, ...over },
    } as never)
    return kept
  }
  assert.equal(fire({ repeat: false }), true, 'initial Enter accepts picker candidate')
  assert.equal(fire({ repeat: true }), true, 'auto-repeated Enter after picker closes does not send')
  assert.equal(fire({ repeat: false }), true, 'even a non-repeat Enter before keyup does not send')
  assert.equal(fire({ repeat: true }, false), true, 'repeated Enter in newline mode after picker accept is also prevented until release')
  assert.deepEqual(sequence, ['pick'])
  waitingRelease = false
  assert.equal(webEnter(false, () => sequence.push('no'), undefined, () => waitingRelease), undefined, 'after release newline mode returns to native newline behavior')
  assert.equal(fire({ repeat: false }), true, 'fresh Enter after key release sends')
  assert.deepEqual(sequence, ['pick', 'send'])
})

test('the browser build closes an open picker on Escape without sending', () => {
  const events: string[] = []
  const pressKey = (key: string, handlers: { pick?: boolean; escape?: boolean }, sends = true, over: Record<string, unknown> = {}) => {
    let kept = false
    webEnter(
      sends,
      () => events.push('send'),
      handlers.pick ? () => events.push('pick') : undefined,
      undefined,
      handlers.escape ? () => events.push('escape') : undefined,
    )?.({
      preventDefault: () => { kept = true },
      nativeEvent: { key, shiftKey: false, isComposing: false, keyCode: key === 'Escape' ? 27 : 13, ...over },
    } as never)
    return kept
  }
  assert.equal(pressKey('Escape', { pick: true, escape: true }), true, 'Escape with the picker open is consumed')
  assert.equal(pressKey('Escape', { pick: true, escape: true }, false), true, 'Escape closes the picker in newline mode too')
  assert.deepEqual(events, ['escape', 'escape'], 'Escape never sends or picks')
  assert.equal(pressKey('Escape', { pick: true, escape: true }, true, { isComposing: true }), false, 'an IME composition keeps its own Escape')
  assert.equal(pressKey('Escape', {}, true), false, 'Escape with no picker is left to the browser')
  assert.deepEqual(events, ['escape', 'escape'])
  assert.equal(nativeEnter(true, () => {}, () => {}, undefined, () => {}), undefined, 'native keeps no key handler')
})

test('the composer re-reads the live draft for Enter and wires Escape to dismiss the picker', () => {
  const composer = readFileSync(new URL('./composer.tsx', import.meta.url), 'utf8')
  assert.match(composer, /pickerItemsFor\(textRef\.current, caretRef\.current\)/, 'Enter recomputes candidates from the latest draft and caret')
  assert.doesNotMatch(composer, /pickCandidate\(pickerItems\[0\]\)/, 'Enter never picks from a stale render')
  assert.match(composer, /setDismissedTrigger\(composerTriggerKey\(/, 'Escape remembers which trigger it closed')
})

test('the composer takes its Enter behavior from the stored mode and the computer', () => {
  const composer = readFileSync(new URL('./composer.tsx', import.meta.url), 'utf8')
  for (const source of [composer, composer.replace(/\r?\n/g, '\r\n')]) {
    assert.match(source, /from '\.\/composer\.enter'\r?\n/, 'the import omits the extension so Metro picks the platform copy, with either line ending')
  }
  assert.match(composer, /submitProps\(sends\)/)
  assert.match(composer, /enterHandler\(/)
  assert.match(composer, /enterReleasePendingRef\.current = true/)
  assert.match(composer, /window\.addEventListener\('keyup'/)
  assert.match(composer, /onSubmitEditing=\{sends \? send : undefined\}/, 'newline mode cannot submit')
  const chat = readFileSync(new URL('../Chat.tsx', import.meta.url), 'utf8')
  assert.match(chat, /useState\(peekPrefs\)/, 'the first render uses the phone preferences already in memory')
  assert.match(chat, /enterMode\(prefs \?\? undefined, Platform\.OS\)/)
  assert.match(chat, /prefs !== null && sendsOnEnter\(mode, team\?\.prefs\)/, 'unloaded preferences cannot briefly enable submit')
  assert.match(chat, /onPrefsChange\(read\)/)
  const settings = readFileSync(new URL('../Settings.tsx', import.meta.url), 'utf8')
  assert.match(settings, /enterMode\(prefs, Platform\.OS\)/)
})
