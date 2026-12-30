// Desktop-only lazy wrapper for markdown-image.js.
import { Component, createElement as h, Suspense, useEffect, useRef } from 'react'
import { noteClientError } from '../../../../ds-bot/src/client/diagnostics.js'
import { t } from '../../../../ds-bot/src/client/i18n.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'
export { MarkdownImageSession, isLocalMarkdownImage, normalizeMarkdownImageContext } from '../markdown-image-context.js'

const MARKDOWN_IMAGE_RE = /\/markdown-image(?:-[^/?#]+)?\.js(?:$|[?#])/i
const baseLoad = createChunkLoader(() => import('../markdown-image.js'), MARKDOWN_IMAGE_RE)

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

const loadMarkdownImage = (attempt = 0) => {
  loadInFlight = true
  return Promise.resolve()
    .then(() => baseLoad(attempt))
    .then(
      (mod) => { loadInFlight = false; loadFailed = false; return mod },
      (err) => { loadInFlight = false; loadFailed = true; recordChunkError(err); throw err },
    )
}

const LazyMarkdownImage = createRetryableLazy(loadMarkdownImage, mod => mod.MarkdownImage)
const resetMarkdownImageOnFailure = () => {
  if (!loadFailed || loadInFlight || LazyMarkdownImage.isLoaded?.()) return
  loadFailed = false
  LazyMarkdownImage.reset()
}
const resetMarkdownImage = () => {
  loadInFlight = false
  loadFailed = false
  LazyMarkdownImage.reset()
}

class MarkdownImageChunkBoundary extends Component {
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
          noteClientError('markdown-image', error)
        }
      } else {
        noteClientError('markdown-image', error)
      }
      resetMarkdownImageOnFailure()
    }
  }

  retry = (event) => {
    event?.preventDefault?.()
    event?.stopPropagation?.()
    resetMarkdownImageOnFailure()
    this.setState({ failed: false, rethrow: null })
  }

  render() {
    if (this.state.rethrow !== null) throw this.state.rethrow
    if (!this.state.failed) return this.props.children
    const label = this.props.alt || t('Image')
    return h('span', { className: 'bt-md-img-fallback', role: 'status' },
      h('span', null, label),
      this.props.inLink
        ? null
        : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: this.retry }, t('Retry')))
  }
}

export function MarkdownImage(props) {
  const attemptedRef = useRef(false)
  useEffect(() => () => {
    resetMarkdownImageOnFailure()
  }, [])
  if (!attemptedRef.current) resetMarkdownImageOnFailure()
  attemptedRef.current = true
  return h(MarkdownImageChunkBoundary, { alt: props?.alt, inLink: Boolean(props?.inLink) },
    h(Suspense, { fallback: h('span', { className: 'bt-md-img-pending', 'data-bt-img-pending': '' }) },
      h(LazyMarkdownImage, props)))
}

MarkdownImage.reset = resetMarkdownImage
