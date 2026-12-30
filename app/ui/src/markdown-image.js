import { createElement as h, Fragment, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ImageIcon } from '../../../ds-bot/src/client/icons.js'
import { buildImageUrl, imageSizeCache, previewImageCache } from './image-cache.js'
import { ImageContextMenu, ImageLightbox, defaultImageFilename } from './image-lightbox.js'
import { MarkdownImageSession, isLocalMarkdownImage, normalizeMarkdownImageContext } from './markdown-image-context.js'
export { MarkdownImageSession, isLocalMarkdownImage, normalizeMarkdownImageContext }

function isAbsoluteOrHomePath(path) {
  return /^(?:file:\/\/|\/|\\|~(?:[/\\]|$)|[a-z]:[/\\])/i.test(path)
}

// Joins a relative URI-encoded Markdown image target onto a filesystem `baseDir` by
// percent-encoding `baseDir` segments first so the host (`cleanLocalTarget`) remains
// the single authoritative decoder and special characters (`#`, `?`, `%`) in folder names survive.
export function resolveMarkdownImagePath(src, baseDir) {
  if (typeof src !== 'string') return src
  const trimmed = src.trim()
  if (!baseDir || trimmed === '') return trimmed
  const cut = trimmed.search(/[?#]/)
  const rawPath = cut === -1 ? trimmed : trimmed.slice(0, cut)
  let decoded = rawPath
  try { decoded = decodeURIComponent(rawPath) } catch { /* keep raw if malformed % */ }
  if (isAbsoluteOrHomePath(decoded)) return trimmed
  const slashBase = baseDir.replace(/\\/g, '/')
  const leadingSlash = slashBase.startsWith('/')
  const normalizedBase = slashBase.replace(/\/+$/, '')
  if (!leadingSlash && (normalizedBase === '' || normalizedBase === '.')) return trimmed
  const rawBaseSegments = normalizedBase.split('/').filter(Boolean)
  const driveRoot = !leadingSlash && /^[a-z]:$/i.test(rawBaseSegments[0] ?? '')
  const encodedBaseSegments = rawBaseSegments.map((seg, idx) => (driveRoot && idx === 0 ? seg : encodeURIComponent(seg)))
  const rawRelSegments = rawPath.replace(/\\/g, '/').split('/')
  const parts = []
  for (const segment of [...encodedBaseSegments, ...rawRelSegments]) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      const floor = driveRoot ? 1 : 0
      if (parts.length > floor && parts.at(-1) !== '..') {
        parts.pop()
      } else if (!leadingSlash && !driveRoot) {
        parts.push('..')
      }
    } else {
      parts.push(segment)
    }
  }
  const result = `${leadingSlash ? '/' : ''}${parts.join('/')}`
  return result || trimmed
}

function fallbackLabel(alt, path) {
  const cleanAlt = typeof alt === 'string' ? alt.trim() : ''
  if (cleanAlt !== '') return cleanAlt
  if (typeof path === 'string' && path.trim() !== '') {
    const clean = path.trim().split(/[?#]/, 1)[0]
    let decoded = clean
    try { decoded = decodeURIComponent(clean) } catch { /* keep raw */ }
    const name = decoded.split(/[/\\]/).filter(Boolean).at(-1)
    if (name) return name
  }
  return t('Image unavailable')
}

function ImageFallback({ alt, path, loading = false, inLink = false, onRetry }) {
  const label = loading ? (typeof alt === 'string' && alt.trim() !== '' ? alt.trim() : t('Loading image…')) : fallbackLabel(alt, path)
  const canRetry = !loading && !inLink && typeof onRetry === 'function'
  return h('span', {
    className: loading ? 'dsb-md-img-fallback is-loading' : 'dsb-md-img-fallback is-error',
    title: path || label,
    'data-bt-img-pending': loading ? '' : undefined,
  },
  h('span', {
    className: 'dsb-md-img-fallback-main',
    role: loading ? 'status' : 'img',
    'aria-label': label,
  },
  h('span', { className: 'dsb-md-img-fallback-ico', 'aria-hidden': true }, h(ImageIcon)),
  h('span', { className: 'dsb-md-img-fallback-label' }, label)),
  canRetry
    ? h('button', {
      type: 'button',
      className: 'dsb-md-img-retry',
      onClick: onRetry,
    }, t('Retry'))
    : null)
}

// A reply image opens the shared lightbox on click, like images the model returns.
// Inside a link the link keeps the click, so the image stays plain.
function ZoomableImage({ src, alt, downloadName, dimKey, dimRev, dimGen, inLink = false, onError, onLoad, ...props }) {
  const [open, setOpen] = useState(false)
  const [failedSrc, setFailedSrc] = useState(null)
  const [loadedSrc, setLoadedSrc] = useState(null)
  const [ctxMenu, setCtxMenu] = useState(null)
  const imgRef = useRef(null)
  const sizeKey = dimKey || (typeof src === 'string' && !src.startsWith('data:') ? `md-url:${src}` : null)
  const rawDims = sizeKey ? imageSizeCache.peek(sizeKey) : null
  const savedDims = rawDims && (dimRev === undefined || imageSizeCache.peekRev(sizeKey) === dimRev)
    ? rawDims
    : null
  const failed = Boolean(src) && failedSrc === src
  const loaded = Boolean(src) && loadedSrc === src
  const saveDims = useCallback((w, h) => {
    if (!sizeKey) return
    if (dimGen !== undefined && previewImageCache.getGen(sizeKey) !== dimGen) return
    if (dimRev !== undefined && previewImageCache.has(sizeKey) && previewImageCache.peekRev(sizeKey) !== dimRev) return
    imageSizeCache.set(sizeKey, w, h, dimRev)
  }, [sizeKey, dimRev, dimGen])
  useEffect(() => {
    const img = imgRef.current
    if (!src || !img) return
    if (img.complete && img.naturalWidth > 0) {
      saveDims(img.naturalWidth, img.naturalHeight)
      setLoadedSrc(src)
    }
  }, [src, saveDims])
  const fail = (event) => {
    if (!dimKey && sizeKey) imageSizeCache.delete(sizeKey)
    setFailedSrc(src)
    onError?.(event)
  }
  const handleLoad = (event) => {
    setLoadedSrc(src)
    saveDims(event?.currentTarget?.naturalWidth, event?.currentTarget?.naturalHeight)
    onLoad?.(event)
  }
  if (!src) return h('img', { ...props, alt, onError, src: undefined })
  if (failed) return h(ImageFallback, { alt, path: src, inLink })
  const saveName = defaultImageFilename(src, alt, downloadName)
  const useSavedDims = props.width == null && props.height == null
  const imgProps = {
    ...props,
    ref: imgRef,
    alt,
    src,
    width: useSavedDims ? savedDims?.width : props.width,
    height: useSavedDims ? savedDims?.height : props.height,
    'data-bt-img-pending': !loaded && !savedDims ? '' : undefined,
    onLoad: handleLoad,
    onError: fail,
  }
  const onContextMenu = (event) => {
    event.preventDefault()
    event.stopPropagation()
    setCtxMenu({ x: event.clientX, y: event.clientY })
  }
  if (inLink) {
    return h(Fragment, null,
      h('img', { ...imgProps, onContextMenu }),
      h(ImageContextMenu, { menu: ctxMenu, src, filename: saveName, onClose: () => setCtxMenu(null) }))
  }
  return h(Fragment, null,
    // The image's alt names the button; a bare image gets a generic label.
    h('button', {
      type: 'button',
      className: 'dsb-md-img-btn',
      'aria-label': alt ? undefined : t('Image'),
      onClick: () => setOpen(true),
      onContextMenu,
    }, h('img', imgProps)),
    h(ImageContextMenu, { menu: ctxMenu, src, filename: saveName, onClose: () => setCtxMenu(null) }),
    h(ImageLightbox, { open, src, alt: alt || t('Image'), downloadName: saveName, onClose: () => setOpen(false) }))
}

const ACCESS_REVOKED_CODES = new Set([
  'bot/forbidden',
  'bot/not-found',
  'bot/refused',
  'bot/invalid',
  'HTTP_403',
  'HTTP_404',
])

function isAccessRevokedError(error) {
  if (!error || error.transport === true) return false
  if (typeof error.code === 'string' && ACCESS_REVOKED_CODES.has(error.code)) return true
  return error.status === 403 || error.status === 404
}

function WorkspaceImage({ sessionId, botId, path, alt, inLink = false, ...props }) {
  const cacheKey = `md-img:${sessionId}:${botId ?? ''}:${path}`
  const [state, setState] = useState(() => {
    const cached = previewImageCache.peek(cacheKey)
    return cached ? { status: 'ready', src: cached, gen: previewImageCache.getGen(cacheKey) } : { status: 'loading', src: undefined, gen: undefined }
  })
  const [attempt, setAttempt] = useState(0)
  const effectReleaseRef = useRef(() => {})
  useEffect(() => {
    const controller = new AbortController()
    const setRelease = (fn) => {
      effectReleaseRef.current()
      effectReleaseRef.current = fn
    }
    const unsubInvalidation = previewImageCache.subscribeInvalidation(cacheKey, () => {
      if (controller.signal.aborted) return
      setRelease(() => {})
      setState(prev => (prev.status === 'error' && !prev.src ? prev : { status: 'error', src: undefined, gen: undefined }))
    })
    const payload = { sessionId, path, ...(botId ? { botId } : {}) }
    const syncToLive = () => {
      const live = previewImageCache.get(cacheKey)
      if (!live) return false
      const liveGen = previewImageCache.getGen(cacheKey)
      setRelease(previewImageCache.acquire(cacheKey, live))
      setState(prev => (prev.status === 'ready' && prev.src === live && prev.gen === liveGen ? prev : { status: 'ready', src: live, gen: liveGen }))
      return true
    }
    const isValidImageResult = (result) => {
      const { mime, bytes } = result ?? {}
      return /^image\/[a-z\d.+-]+$/i.test(mime) && typeof bytes === 'string' && bytes !== ''
    }
    const bindResult = (result, evictOnInvalid, expectedRev, expectedGen) => {
      if (expectedGen !== undefined && previewImageCache.getGen(cacheKey) !== expectedGen) {
        if (!syncToLive()) {
          if (!evictOnInvalid || !isValidImageResult(result) || previewImageCache.isInvalidated(cacheKey)) {
            setRelease(() => {})
            setState({ status: 'error', src: undefined, gen: undefined })
          }
        }
        return
      }
      const { mime, bytes, rev } = result ?? {}
      if (isValidImageResult(result)) {
        const nextRev = typeof rev === 'string' && rev !== '' ? rev : null
        // Drop a stale revalidation response if a newer live generation already landed for this key.
        if (expectedRev && nextRev === expectedRev && previewImageCache.has(cacheKey)) {
          const liveRev = previewImageCache.peekRev(cacheKey)
          if (liveRev && liveRev !== expectedRev) return
        }
        const recordedRev = imageSizeCache.peekRev(cacheKey)
        const prevRev = recordedRev !== undefined
          ? recordedRev
          : (previewImageCache.has(cacheKey) ? previewImageCache.peekRev(cacheKey) : null)
        const url = previewImageCache.set(cacheKey, { ...buildImageUrl(mime, bytes, { blob: false }), rev })
        const nextGen = previewImageCache.getGen(cacheKey)
        // Keep cached intrinsic dimensions only when provenance proves the same revision
        // (including cold-cache loads replacing stale dims from a previously evicted revision).
        if ((recordedRev !== undefined && (!nextRev || recordedRev !== nextRev))
          || (evictOnInvalid && (!nextRev || prevRev !== nextRev))) {
          imageSizeCache.delete(cacheKey)
        }
        setRelease(previewImageCache.acquire(cacheKey, url))
        setState(prev => (prev.status === 'ready' && prev.src === url && prev.gen === nextGen ? prev : { status: 'ready', src: url, gen: nextGen }))
      } else {
        const sameRev = previewImageCache.peekRev(cacheKey) === expectedRev
        if (!expectedRev || sameRev || !previewImageCache.has(cacheKey)) {
          if (evictOnInvalid) {
            if (sameRev || !previewImageCache.has(cacheKey)) previewImageCache.invalidate(cacheKey)
            imageSizeCache.delete(cacheKey)
            setRelease(() => {})
          }
          setState({ status: 'error', src: undefined, gen: undefined })
        }
      }
    }
    if (attempt === 0) {
      const cached = previewImageCache.get(cacheKey)
      if (cached) {
        const reqGen = previewImageCache.getGen(cacheKey)
        setRelease(previewImageCache.acquire(cacheKey, cached))
        setState(prev => (prev.status === 'ready' && prev.src === cached && prev.gen === reqGen ? prev : { status: 'ready', src: cached, gen: reqGen }))
        const knownRev = previewImageCache.peekRev(cacheKey, cached)
        if (knownRev) {
          void call('markdown-image', { ...payload, knownRev }, controller.signal).then(result => {
            if (controller.signal.aborted) return
            if (result?.unchanged === true) {
              if (previewImageCache.getGen(cacheKey) !== reqGen && !syncToLive() && previewImageCache.isInvalidated(cacheKey)) {
                setRelease(() => {})
                setState({ status: 'error', src: undefined, gen: undefined })
              }
              return
            }
            bindResult(result, true, knownRev, reqGen)
          }).catch((error) => {
            if (controller.signal.aborted || !isAccessRevokedError(error)) return
            // Access revocation on warm revalidation is path-scoped, not revision-scoped:
            // fail closed even if a newer sibling revision landed before this 403/404 arrived,
            // unless a newer invalidation tombstone already superseded this request cohort.
            if (previewImageCache.getInvalidatedGen(cacheKey) <= reqGen) {
              const sameGen = previewImageCache.getGen(cacheKey) === reqGen
              previewImageCache.invalidate(cacheKey)
              if (sameGen) imageSizeCache.delete(cacheKey)
              setRelease(() => {})
              setState({ status: 'error', src: undefined, gen: undefined })
              return
            }
            if (!syncToLive()) {
              setRelease(() => {})
              setState({ status: 'error', src: undefined, gen: undefined })
            }
          })
        }
        return () => { unsubInvalidation(); controller.abort(); setRelease(() => {}) }
      }
    }
    const reqGen = previewImageCache.getGen(cacheKey)
    setState({ status: 'loading', src: undefined, gen: undefined })
    void call('markdown-image', payload, controller.signal).then(result => {
      if (!controller.signal.aborted) bindResult(result, false, undefined, reqGen)
    }).catch((error) => {
      if (controller.signal.aborted) return
      // Fail closed on cold-load access revocation unless a newer invalidation tombstone already
      // superseded this request cohort (so a sibling's earlier positive load cannot mask 403/404).
      if (isAccessRevokedError(error) && previewImageCache.getInvalidatedGen(cacheKey) <= reqGen) {
        previewImageCache.invalidate(cacheKey)
        imageSizeCache.delete(cacheKey)
      } else if (syncToLive()) {
        return
      }
      setState({ status: 'error', src: undefined, gen: undefined })
    })
    return () => { unsubInvalidation(); controller.abort(); setRelease(() => {}) }
  }, [cacheKey, sessionId, botId, path, attempt])

  if (state.status === 'loading') {
    return h(ImageFallback, { alt, path, loading: true, inLink })
  }
  if (state.status === 'error' || !state.src) {
    return h(ImageFallback, { alt, path, inLink, onRetry: () => setAttempt(n => n + 1) })
  }
  return h(ZoomableImage, {
    ...props,
    alt,
    downloadName: defaultImageFilename(path, alt),
    dimKey: cacheKey,
    dimRev: previewImageCache.peekRev(cacheKey, state.src),
    dimGen: state.gen,
    inLink,
    src: state.src,
    onError: (event) => {
      const cur = previewImageCache.peek(cacheKey)
      if (cur === state.src || cur === null) {
        effectReleaseRef.current()
        effectReleaseRef.current = () => {}
        if (cur === state.src || (state.gen !== undefined && previewImageCache.getGen(cacheKey) === state.gen)) {
          previewImageCache.invalidate(cacheKey)
          imageSizeCache.delete(cacheKey)
        }
      }
      props.onError?.(event)
    },
  })
}

export function MarkdownImage({ node: _node, src, ...props }) {
  const ctx = normalizeMarkdownImageContext(useContext(MarkdownImageSession))
  if (isLocalMarkdownImage(src)) {
    if (!ctx) {
      return h(ImageFallback, { alt: props.alt, path: src, inLink: props.inLink })
    }
    const resolvedPath = resolveMarkdownImagePath(src, ctx.baseDir)
    return h(WorkspaceImage, {
      key: JSON.stringify([ctx.sessionId, ctx.botId ?? '', resolvedPath]),
      sessionId: ctx.sessionId,
      botId: ctx.botId,
      path: resolvedPath,
      ...props,
    })
  }
  return h(ZoomableImage, { ...props, src })
}
