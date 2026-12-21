// Browser only: react-native-web decides whether Enter submits by `blurOnSubmit`,
// not `submitBehavior` (its keydown handler calls onSubmitEditing only when
// blurOnSubmit is true, and a multiline input defaults to false). So Enter is
// handled here instead, before that check. The native props would do nothing.
import type { TextInputKeyPressEvent } from 'react-native'

export const submitProps = (_sends: boolean): Record<string, never> => ({})

// Enter sends and never inserts a newline; Shift+Enter keeps the newline. A CJK IME
// ends a composition with Enter and reports keyCode 229, which must not send.
// When the mention/command picker is open, plain Enter accepts the top candidate
// instead of sending an incomplete trigger token. Auto-repeated Enter events and
// follow-up Enter presses before key release are prevented so holding Enter to
// accept a picker candidate cannot immediately fire send(). Escape closes an open
// picker and never sends.
export function enterHandler(
  sends: boolean,
  send: () => void,
  onPickerEnter?: () => void,
  awaitEnterRelease?: boolean | (() => boolean),
  onPickerEscape?: () => void,
): ((event: TextInputKeyPressEvent) => void) | undefined {
  const waiting = typeof awaitEnterRelease === 'function' ? awaitEnterRelease() : awaitEnterRelease === true
  if (!sends && onPickerEnter === undefined && onPickerEscape === undefined && !waiting) return undefined
  return event => {
    const native = event.nativeEvent as typeof event.nativeEvent & {
      isComposing?: boolean
      keyCode?: number
      repeat?: boolean
      shiftKey?: boolean
    }
    if (native.key === 'Escape') {
      if (onPickerEscape === undefined || native.isComposing || native.keyCode === 229) return
      event.preventDefault()
      onPickerEscape()
      return
    }
    if (native.key !== 'Enter' || native.shiftKey || native.isComposing || native.keyCode === 229) return
    const isRepeat = native.repeat === true || (event as { repeat?: boolean }).repeat === true
    const pendingRelease = typeof awaitEnterRelease === 'function' ? awaitEnterRelease() : awaitEnterRelease === true
    if (isRepeat || pendingRelease) {
      event.preventDefault()
      return
    }
    if (onPickerEnter !== undefined) {
      event.preventDefault()
      onPickerEnter()
      return
    }
    if (!sends) return
    event.preventDefault()
    send()
  }
}
