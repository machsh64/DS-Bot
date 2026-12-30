// Desktop-only lazy wrapper for ds-bot/src/client/ui/dialog.js.
import { Component, createElement as h, Suspense, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { noteClientError } from '../../../../ds-bot/src/client/diagnostics.js'
import { t } from '../../../../ds-bot/src/client/i18n.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const DIALOG_RE = /\/dialog(?:-[^/?#]+)?\.js(?:$|[?#])/i
const baseLoad = createChunkLoader(() => import('../../../../ds-bot/src/client/ui/dialog.js'), DIALOG_RE)

const chunkErrorObjects = new WeakSet()
const chunkErrorPrimitives = new Set()
const notedErrors = new WeakSet()
let loadFailed = false
let loadInFlight = false

function recordChunkError(err) {
  if (err !== null && (typeof err === 'object' || typeof err === 'function')) {
    chunkErrorObjects.add(err)
  } else {
    if (chunkErrorPrimitives.size >= 16) chunkErrorPrimitives.clear()
    chunkErrorPrimitives.add(err)
  }
}

function isChunkError(err) {
  if (err !== null && (typeof err === 'object' || typeof err === 'function')) {
    return chunkErrorObjects.has(err)
  }
  return chunkErrorPrimitives.has(err)
}

const loadDialog = (attempt = 0) => {
  loadInFlight = true
  return Promise.resolve()
    .then(() => baseLoad(attempt))
    .then(
      (mod) => { loadInFlight = false; loadFailed = false; return mod },
      (err) => { loadInFlight = false; loadFailed = true; recordChunkError(err); throw err },
    )
}

const LazyDialog = createRetryableLazy(loadDialog, mod => mod.Dialog)
const resetDialogOnFailure = () => {
  if (!loadFailed || loadInFlight || LazyDialog.isLoaded?.()) return
  loadFailed = false
  LazyDialog.reset()
}
const resetDialog = () => {
  loadInFlight = false
  loadFailed = false
  LazyDialog.reset()
}

function shouldBindEscape({ variant = 'modal', registerEscape, onClose }) {
  return variant !== 'inline' && registerEscape !== false && typeof onClose === 'function'
}

function resolvePortalNode(portalTarget, portal) {
  if (portalTarget && typeof portalTarget === 'object' && portalTarget.nodeType === 1) return portalTarget
  if ((portalTarget === 'body' || portalTarget === 'popup' || portal) && typeof document !== 'undefined' && document.body) {
    return document.body
  }
  return null
}

class DialogChunkBoundary extends Component {
  state = { failed: false, rethrow: null }

  static getDerivedStateFromError(error) {
    if (isChunkError(error)) return { failed: true, rethrow: null }
    return { failed: false, rethrow: error }
  }

  componentDidCatch(error) {
    if (isChunkError(error)) {
      if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
        if (!notedErrors.has(error)) {
          notedErrors.add(error)
          noteClientError('dialog', error)
        }
      } else {
        noteClientError('dialog', error)
      }
      resetDialogOnFailure()
    }
  }

  componentDidMount() {
    this.syncEscape()
  }

  componentDidUpdate(prevProps, prevState) {
    if (
      prevState.failed !== this.state.failed
      || prevProps.variant !== this.props.variant
      || prevProps.registerEscape !== this.props.registerEscape
      || prevProps.onClose !== this.props.onClose
    ) {
      this.syncEscape()
    }
  }

  componentWillUnmount() {
    globalThis.removeEventListener?.('keydown', this.onKeyDown)
  }

  onKeyDown = (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented && shouldBindEscape(this.props)) {
      event.preventDefault()
      resetDialogOnFailure()
      this.setState({ failed: false, rethrow: null })
      this.props.onClose()
    }
  }

  syncEscape() {
    if (this.state.failed && shouldBindEscape(this.props)) {
      globalThis.addEventListener?.('keydown', this.onKeyDown)
    } else {
      globalThis.removeEventListener?.('keydown', this.onKeyDown)
    }
  }

  retry = () => {
    resetDialogOnFailure()
    this.setState({ failed: false, rethrow: null })
  }

  close = () => {
    resetDialogOnFailure()
    this.setState({ failed: false, rethrow: null })
    this.props.onClose?.()
  }

  render() {
    if (this.state.rethrow !== null) throw this.state.rethrow
    if (!this.state.failed) return this.props.children
    const node = h('div', { className: 'dsb-card-error dsb-card-error-compact', role: 'alert', 'aria-label': this.props.label || t('This view could not be shown.') },
      h('span', null, t('This view could not be shown.')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: this.retry }, t('Retry')),
      typeof this.props.onClose === 'function'
        ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: this.close }, t('Close'))
        : null)
    const target = resolvePortalNode(this.props.portalTarget, this.props.portal)
    return target ? createPortal(node, target) : node
  }
}

export function Dialog(props) {
  const attemptedRef = useRef(false)
  useEffect(() => () => {
    resetDialogOnFailure()
  }, [])
  if (props?.open === false && !props?.leaving) {
    attemptedRef.current = false
    return null
  }
  if (!attemptedRef.current) resetDialogOnFailure()
  attemptedRef.current = true
  return h(DialogChunkBoundary, {
    variant: props?.variant,
    registerEscape: props?.registerEscape,
    portal: props?.portal,
    portalTarget: props?.portalTarget,
    onClose: props?.onClose,
    label: props?.label,
  }, h(Suspense, { fallback: null }, h(LazyDialog, props)))
}

Dialog.reset = resetDialog
