import { createElement as h, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { presentedFileTarget } from '../../../ds-bot/src/client/file-target.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ImageIcon } from '../../../ds-bot/src/client/icons.js'
import { fileChunks } from '../../../ds-bot/src/shared/file-chunks.js'
import { buildImageUrl, imageSizeCache, isInlineImageUrl, previewImageCache, reservedImageStyle } from './image-cache.js'
import { ImageContextMenu, ImageLightbox, defaultImageFilename } from './image-lightbox.js'

const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp)$/
const INLINE_IMAGE_MIME_RE = /^image\/[a-z\d.+-]+$/i
const MAX_PREVIEW_BYTES = 16 * 1024 * 1024
const IMG_RETRY_DELAYS = [400, 1200, 3000]
const nextKeyedUrl = (key, url) => (prev) => (prev.key === key && prev.url === url ? prev : { key, url })
const nextKeyedUrlGen = (key, url, gen = null) => (prev) => (prev.key === key && prev.url === url && prev.gen === gen ? prev : { key, url, gen })

export function UserImageThumb({ sessionId, parent, mode, ancestors, attachment, loadImage }) {
  const name = attachment?.name || t('Image')
  const direct = attachment?.previewUrl ?? null
  const attachmentId = attachment?.attachmentId
  const ancKey = Array.isArray(ancestors) && ancestors.length > 0 ? ancestors.map(a => a.sessionId).join('>') : ''
  const cacheKey = `${sessionId}:${parent ?? ''}:${mode ?? ''}:${ancKey}:${attachmentId}:p`
  const cached = !direct && sessionId && attachmentId ? previewImageCache.peek(cacheKey) : null
  const canLoad = !direct && Boolean(sessionId && attachmentId && typeof loadImage === 'function')
  const [loadedState, setLoadedState] = useState(() => ({ key: cacheKey, url: cached }))
  const [pendingLoad, setPendingLoad] = useState(() => canLoad && !cached)
  const [directFailed, setDirectFailed] = useState(false)
  const [cycle, setCycle] = useState(0)
  const [zoomed, setZoomed] = useState(false)
  const [ctxMenu, setCtxMenu] = useState(null)
  const [decodedSrc, setDecodedSrc] = useState(null)
  const imgRef = useRef(null)
  const loaded = loadedState.key === cacheKey ? loadedState.url : cached
  const src = direct ? (directFailed ? null : direct) : loaded
  const dimKey = direct ? null : cacheKey
  useEffect(() => {
    const img = imgRef.current
    if (!src || !img) return
    if (img.complete && img.naturalWidth > 0) {
      if (dimKey) imageSizeCache.set(dimKey, img.naturalWidth, img.naturalHeight)
      setDecodedSrc(src)
    }
  }, [src, dimKey])

  // A reused row (same domKey/key) must not keep a dead preview: a new cacheKey
  // resets to its own cached URL, and failed loads or <img> decode errors share
  // one bounded backoff budget — the host may still be inside its claim-to-commit window.
  const retryCountRef = useRef(0)
  const failedUrlRef = useRef(null)
  const freshLoadRef = useRef(false)
  const delayLoadRef = useRef(0)
  const effectReleaseRef = useRef({ url: null, release: () => {} })
  useEffect(() => {
    const peeked = !direct && sessionId && attachmentId ? previewImageCache.peek(cacheKey) : null
    setLoadedState(nextKeyedUrl(cacheKey, peeked))
    setPendingLoad(Boolean(!direct && !peeked && sessionId && attachmentId && typeof loadImage === 'function'))
    setDirectFailed(false)
    setCycle(0)
    retryCountRef.current = 0
    failedUrlRef.current = null
    freshLoadRef.current = false
    delayLoadRef.current = 0
  }, [cacheKey, direct, sessionId, attachmentId, loadImage])

  useEffect(() => {
    if (direct || !sessionId || !attachmentId || typeof loadImage !== 'function') {
      setPendingLoad(false)
      return undefined
    }
    let alive = true
    let timer
    const setRelease = (fn, url = null) => {
      effectReleaseRef.current.release()
      effectReleaseRef.current = { url, release: fn }
    }
    const bind = (url) => {
      setRelease(previewImageCache.acquire(cacheKey, url), url)
      setLoadedState(nextKeyedUrl(cacheKey, url))
      setPendingLoad(false)
    }
    const unsubInv = previewImageCache.subscribeInvalidation(cacheKey, () => {
      if (!alive) return
      alive = false
      clearTimeout(timer)
      setRelease(() => {})
      setLoadedState(nextKeyedUrl(cacheKey, null))
      setPendingLoad(false)
      setZoomed(false)
    })
    const reqGen = previewImageCache.getGen(cacheKey)
    const fresh = freshLoadRef.current
    freshLoadRef.current = false
    const initialDelay = delayLoadRef.current
    delayLoadRef.current = 0
    if (!fresh) {
      const hit = previewImageCache.get(cacheKey)
      if (hit && hit !== failedUrlRef.current) {
        bind(hit)
        return () => { alive = false; unsubInv(); setRelease(() => {}) }
      }
    }
    setPendingLoad(true)
    const tryLoad = (useFresh) => {
      void loadImage(sessionId, attachmentId, { parent, mode, ancestors, preview: true, fresh: useFresh }).then((url) => {
        if (!alive || previewImageCache.getInvalidatedGen(cacheKey) > reqGen) return
        if (url && url !== failedUrlRef.current) { bind(url); return }
        const n = retryCountRef.current
        if (n < IMG_RETRY_DELAYS.length) {
          retryCountRef.current = n + 1
          timer = setTimeout(() => { if (alive) tryLoad(true) }, IMG_RETRY_DELAYS[n])
        } else {
          setPendingLoad(false)
        }
      })
    }
    if (initialDelay > 0) {
      timer = setTimeout(() => { if (alive) tryLoad(fresh) }, initialDelay)
    } else {
      tryLoad(fresh)
    }
    return () => { alive = false; unsubInv(); clearTimeout(timer); setRelease(() => {}) }
  }, [direct, sessionId, parent, mode, ancestors, attachmentId, cacheKey, cycle, loadImage])

  if (!src) {
    const retryable = !direct && !!sessionId && !!attachmentId && typeof loadImage === 'function'
    return h(retryable ? 'button' : 'span', {
      ...(retryable ? {
        type: 'button',
        onClick: () => {
          retryCountRef.current = 0
          failedUrlRef.current = null
          freshLoadRef.current = true
          delayLoadRef.current = 0
          setPendingLoad(true)
          setCycle(c => c + 1)
        },
      } : {}),
      className: 'bt-ufile', title: name,
      'data-bt-img-pending': pendingLoad ? '' : undefined,
    },
      h('span', { className: 'dsb-ufile-icon', 'aria-hidden': true }, h(ImageIcon)),
      h('span', { className: 'bt-ufile-text' }, h('span', { className: 'bt-ufile-name' }, name)))
  }
  const loadFull = !direct && sessionId && attachmentId && typeof loadImage === 'function'
    ? () => loadImage(sessionId, attachmentId, { parent, mode, ancestors, preview: false })
    : undefined
  const downloadName = defaultImageFilename(src, name, attachment?.name)
  const savedDims = dimKey ? imageSizeCache.peek(dimKey) : null
  const imgStyle = reservedImageStyle(savedDims, '220px', '240px')
  const imgPending = !savedDims && decodedSrc !== src
  return h(Fragment, null,
    h('button', {
      type: 'button',
      className: 'dsb-uimg-btn',
      title: name,
      'aria-label': name,
      'data-bt-img-pending': imgPending ? '' : undefined,
      onClick: () => setZoomed(true),
      onContextMenu: (event) => {
        event.preventDefault()
        event.stopPropagation()
        setCtxMenu({ x: event.clientX, y: event.clientY })
      },
    }, h('img', {
      ref: imgRef,
      className: 'dsb-uimg', src, alt: name,
      loading: isInlineImageUrl(src) ? undefined : 'lazy',
      width: savedDims?.width,
      height: savedDims?.height,
      style: imgStyle,
      onLoad: (event) => {
        if (dimKey) imageSizeCache.set(dimKey, event?.currentTarget?.naturalWidth, event?.currentTarget?.naturalHeight)
        setDecodedSrc(src)
      },
      onError: () => {
        if (direct) { setDirectFailed(true); return }
        const cur = previewImageCache.peek(cacheKey)
        if (effectReleaseRef.current.url === src) {
          effectReleaseRef.current.release()
          effectReleaseRef.current = { url: null, release: () => {} }
        }
        if (cur === src) previewImageCache.invalidate(cacheKey)
        if (cur === src || cur === null) imageSizeCache.delete(dimKey)
        failedUrlRef.current = src
        setLoadedState({ key: cacheKey, url: null })
        setZoomed(false)
        const n = retryCountRef.current
        if (n < IMG_RETRY_DELAYS.length) {
          retryCountRef.current = n + 1
          freshLoadRef.current = true
          delayLoadRef.current = IMG_RETRY_DELAYS[n]
          setPendingLoad(true)
          setCycle(c => c + 1)
        } else {
          setPendingLoad(false)
        }
      },
    })),
    h(ImageContextMenu, { menu: ctxMenu, src, loadFull, filename: downloadName, onClose: () => setCtxMenu(null) }),
    h(ImageLightbox, { open: zoomed, src, loadFull, alt: name, downloadName, onClose: () => setZoomed(false) }))
}

export function AssistantImages({ images, sessionId, parent, mode, ancestors, loadImage }) {
  const files = useMemo(() => {
    if (!Array.isArray(images) || images.length === 0) return []
    const out = []
    for (let index = 0; index < images.length; index += 1) {
      const block = images[index]
      if (block?.attachment) {
        out.push({ key: block.attachment.attachmentId ?? `asst-img:${index}`, file: block.attachment })
      } else if (
        typeof block?.data === 'string'
        && block.data !== ''
        && typeof block?.mediaType === 'string'
        && INLINE_IMAGE_MIME_RE.test(block.mediaType)
      ) {
        const previewUrl = buildImageUrl(block.mediaType, block.data, { blob: false }).url
        out.push({ key: `asst-inline:${index}:${block.name ?? ''}:${block.data.length}`, file: { name: block.name || t('Image'), previewUrl } })
      }
    }
    return out
  }, [images])
  if (files.length === 0) return null
  return h('div', { className: 'dsb-asst-images' }, files.map(({ key, file }) => h(UserImageThumb, {
    key,
    sessionId,
    parent,
    mode,
    ancestors,
    attachment: file,
    loadImage,
  })))
}

const DELIVERED_IMAGE_ROOT_MARGIN = '900px 0px'
const ACCESS_REVOKED_CODES = new Set(['bot/forbidden', 'bot/not-found', 'bot/refused', 'bot/invalid', 'HTTP_403', 'HTTP_404'])
const isAccessRevokedError = (error) => Boolean(error && error.transport !== true
  && ((typeof error.code === 'string' && ACCESS_REVOKED_CODES.has(error.code)) || error.status === 403 || error.status === 404))

export function DeliveredImage({ card, actionUrl, name, description }) {
  const initialTarget = presentedFileTarget(actionUrl)
  const cacheKey = initialTarget ? `delivered:${initialTarget.sessionId}:${initialTarget.seq}:${initialTarget.index}` : null
  const initialCached = cacheKey ? previewImageCache.peek(cacheKey) : null
  const [srcState, setSrcState] = useState(() => ({
    key: cacheKey,
    url: initialCached,
    gen: initialCached ? previewImageCache.peekGen(cacheKey, initialCached) : null,
  }))
  const [loadedSrc, setLoadedSrc] = useState(initialCached)
  const [decodedSrc, setDecodedSrc] = useState(null)
  const [settled, setSettled] = useState(Boolean(initialCached || initialTarget === null))
  const [zoomed, setZoomed] = useState(false)
  const [ctxMenu, setCtxMenu] = useState(null)
  const ref = useRef(null)
  const imgRef = useRef(null)
  const effectReleaseRef = useRef(() => {})
  const pinnedRef = useRef({ key: null, src: null, rev: null, gen: null })
  const src = srcState.key === cacheKey ? srcState.url : null
  const renderGen = srcState.key === cacheKey ? srcState.gen : null
  const renderRev = cacheKey && src ? previewImageCache.peekRev(cacheKey, src) : undefined
  const saveDims = useCallback((w, h) => {
    if (!cacheKey) return
    if (renderGen !== null && previewImageCache.getGen(cacheKey) !== renderGen) return
    if (renderRev !== undefined && previewImageCache.has(cacheKey) && previewImageCache.peekRev(cacheKey) !== renderRev) return
    imageSizeCache.set(cacheKey, w, h, renderRev)
  }, [cacheKey, renderGen, renderRev])

  // Pin any live/deferred blob URL for this exact cacheKey during commit; if the entry
  // was already evicted and revoked before commit, tryAcquire returns null so useEffect
  // re-downloads instead of rendering a dead blob URL.
  useLayoutEffect(() => {
    if (!cacheKey || !src || previewImageCache.isInvalidated(cacheKey)) {
      pinnedRef.current = { key: null, src: null, rev: null, gen: null }
      return undefined
    }
    const release = previewImageCache.tryAcquire(cacheKey, src)
    if (!release) {
      pinnedRef.current = { key: null, src: null, rev: null, gen: null }
      return undefined
    }
    const rev = previewImageCache.peekRev(cacheKey, src)
    const gen = previewImageCache.peekGen(cacheKey, src)
    if (gen === null) {
      release()
      pinnedRef.current = { key: null, src: null, rev: null, gen: null }
      return undefined
    }
    pinnedRef.current = { key: cacheKey, src, rev, gen }
    return () => {
      if (pinnedRef.current.key === cacheKey && pinnedRef.current.src === src) {
        pinnedRef.current = { key: null, src: null, rev: null, gen: null }
      }
      release()
    }
  }, [cacheKey, src])

  useEffect(() => {
    const img = imgRef.current
    if (!src || !img) return
    if (img.complete && img.naturalWidth > 0) {
      saveDims(img.naturalWidth, img.naturalHeight)
      setLoadedSrc(src)
      setDecodedSrc(src)
      setSettled(true)
    }
  }, [src, saveDims])

  useEffect(() => {
    const target = presentedFileTarget(actionUrl)
    if (target === null || !cacheKey || !ref.current) {
      setSrcState(nextKeyedUrlGen(cacheKey, null, null))
      setLoadedSrc(null)
      setSettled(true)
      return undefined
    }
    const controller = new AbortController()
    let alive = true
    const setRelease = (fn) => {
      effectReleaseRef.current()
      effectReleaseRef.current = fn
    }
    const clearLocal = () => {
      setRelease(() => {})
      if (alive) {
        setSrcState(nextKeyedUrlGen(cacheKey, null, null))
        setLoadedSrc(null)
        setSettled(true)
        setZoomed(false)
      }
    }
    let observer
    const onInvalidated = () => {
      clearLocal()
      alive = false
      observer?.disconnect()
      controller.abort()
    }
    const unsubInv = previewImageCache.subscribeInvalidation(cacheKey, onInvalidated)
    const syncToLive = () => {
      const live = previewImageCache.get(cacheKey)
      if (!live) return false
      const liveGen = previewImageCache.peekGen(cacheKey, live)
      setRelease(previewImageCache.acquire(cacheKey, live))
      setSrcState(nextKeyedUrlGen(cacheKey, live, liveGen))
      setLoadedSrc(live)
      setSettled(true)
      return true
    }
    const evictStale = (knownVersion, expectedGen) => {
      if (expectedGen !== undefined && previewImageCache.getGen(cacheKey) !== expectedGen) {
        if (!syncToLive()) clearLocal()
        return
      }
      const sameRev = (previewImageCache.has(cacheKey)
        ? previewImageCache.peekRev(cacheKey)
        : previewImageCache.peekRev(cacheKey, pinnedRef.current.src)) === knownVersion
      if (sameRev || !previewImageCache.has(cacheKey)) previewImageCache.invalidate(cacheKey)
      if (sameRev || !previewImageCache.has(cacheKey)) {
        imageSizeCache.delete(cacheKey)
        clearLocal()
      }
    }
    const fetchPresented = async ({ knownVersion, expectedGen } = {}) => {
      const reqGen = expectedGen ?? previewImageCache.getGen(cacheKey)
      const parts = []
      let size = 0
      let mime
      let version = null
      const reqTarget = knownVersion ? { ...target, knownVersion } : target
      for await (const part of fileChunks((endpoint, body) => call(endpoint, body, controller.signal), reqTarget)) {
        if (controller.signal.aborted) return
        if (part.unchanged === true) {
          if (previewImageCache.getGen(cacheKey) !== reqGen && !syncToLive() && previewImageCache.isInvalidated(cacheKey)) {
            clearLocal()
          }
          return
        }
        if (version === null && typeof part.version === 'string' && part.version !== '') version = part.version
        size += part.data.byteLength
        if (!IMAGE_TYPE.test(part.mime) || part.size > MAX_PREVIEW_BYTES || size > MAX_PREVIEW_BYTES) {
          if (knownVersion) evictStale(knownVersion, reqGen)
          else if (alive) setSettled(true)
          return
        }
        parts.push(part.data)
        mime = part.mime
      }
      if (controller.signal.aborted || !alive) return
      if (size === 0) {
        if (knownVersion) evictStale(knownVersion, reqGen)
        else setSettled(true)
        return
      }
      if (previewImageCache.getGen(cacheKey) !== reqGen) {
        if (!syncToLive()) {
          if (previewImageCache.isInvalidated(cacheKey)) clearLocal()
          else if (!knownVersion) setSettled(true)
        }
        return
      }
      const curRev = previewImageCache.peekRev(cacheKey)
      let url = null
      if (version && curRev === version) {
        url = previewImageCache.get(cacheKey)
      } else if (!knownVersion && !version) {
        url = previewImageCache.get(cacheKey)
      }
      if (!url) {
        const recordedRev = imageSizeCache.peekRev(cacheKey)
        const prevRev = recordedRev !== undefined
          ? recordedRev
          : (previewImageCache.has(cacheKey) ? previewImageCache.peekRev(cacheKey) : null)
        const created = URL.createObjectURL(new Blob(parts, { type: mime }))
        url = previewImageCache.set(cacheKey, { url: created, bytes: size, isBlob: true, rev: version })
        if ((recordedRev !== undefined && (!version || recordedRev !== version))
          || (knownVersion && (!version || prevRev !== version))) {
          imageSizeCache.delete(cacheKey)
        }
      }
      if (!alive || controller.signal.aborted) return
      const nextGen = previewImageCache.peekGen(cacheKey, url)
      setRelease(previewImageCache.acquire(cacheKey, url))
      setSrcState({ key: cacheKey, url, gen: nextGen })
      if (knownVersion) setLoadedSrc(url)
    }
    const revalidate = (knownVersion, expectedGen) => {
      if (!knownVersion) return
      void fetchPresented({ knownVersion, expectedGen }).catch((error) => {
        if (!alive || controller.signal.aborted || !isAccessRevokedError(error)) return
        // Access revocation on warm revalidation is path-scoped: fail closed even if a newer
        // sibling version landed before this 403/404 arrived, unless already superseded by a tombstone.
        if (expectedGen === undefined || previewImageCache.getInvalidatedGen(cacheKey) <= expectedGen) {
          const sameGen = expectedGen === undefined || previewImageCache.getGen(cacheKey) === expectedGen
          previewImageCache.invalidate(cacheKey)
          if (sameGen) imageSizeCache.delete(cacheKey)
          clearLocal()
          return
        }
        if (!syncToLive()) clearLocal()
      })
    }
    const cached = previewImageCache.get(cacheKey)
    if (cached) {
      const reqGen = previewImageCache.peekGen(cacheKey, cached) ?? previewImageCache.getGen(cacheKey)
      setRelease(previewImageCache.acquire(cacheKey, cached))
      setSrcState(nextKeyedUrlGen(cacheKey, cached, reqGen))
      setLoadedSrc(cached)
      setSettled(true)
      revalidate(previewImageCache.peekRev(cacheKey, cached), reqGen)
      return () => {
        alive = false
        unsubInv()
        controller.abort()
        setRelease(() => {})
      }
    }
    // If `useLayoutEffect` pinned a live blob URL for this cacheKey that subsequently moved
    // into `deferred` under LRU pressure before this passive effect ran, keep using it only
    // while its generation is still current and not invalidated.
    if (pinnedRef.current.key === cacheKey && pinnedRef.current.src) {
      if (previewImageCache.isInvalidated(cacheKey)) {
        clearLocal()
        return () => {
          alive = false
          unsubInv()
          controller.abort()
          setRelease(() => {})
        }
      }
      const pinned = pinnedRef.current.src
      const pinnedGen = pinnedRef.current.gen
      if (pinnedGen !== null && previewImageCache.getGen(cacheKey) === pinnedGen) {
        const pinnedRelease = previewImageCache.tryAcquire(cacheKey, pinned)
        if (pinnedRelease) {
          setRelease(pinnedRelease)
          setLoadedSrc(pinned)
          setSettled(true)
          revalidate(previewImageCache.peekRev(cacheKey, pinned) ?? pinnedRef.current.rev, pinnedGen)
          return () => {
            alive = false
            unsubInv()
            controller.abort()
            setRelease(() => {})
          }
        }
      }
    }
    setSrcState(nextKeyedUrlGen(cacheKey, null, null))
    setLoadedSrc(null)
    setSettled(false)
    const start = () => {
      const reqGen = previewImageCache.getGen(cacheKey)
      void fetchPresented({ expectedGen: reqGen }).catch((error) => {
        if (!alive || controller.signal.aborted) return
        // Fail closed on cold-load access revocation unless a newer invalidation tombstone already
        // superseded this request cohort (so a sibling's earlier positive load cannot mask 403/404).
        if (isAccessRevokedError(error) && previewImageCache.getInvalidatedGen(cacheKey) <= reqGen) {
          previewImageCache.invalidate(cacheKey)
          imageSizeCache.delete(cacheKey)
        } else if (syncToLive()) {
          return
        }
        setSettled(true)
      })
    }
    let intersectionObserver
    if (typeof IntersectionObserver === 'function') {
      const scrollRoot = typeof ref.current.closest === 'function' ? ref.current.closest('[data-bt-scroll]') : null
      intersectionObserver = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return
        intersectionObserver.disconnect()
        start()
      }, { root: scrollRoot, rootMargin: DELIVERED_IMAGE_ROOT_MARGIN })
      observer = intersectionObserver
      intersectionObserver.observe(ref.current)
    } else {
      start()
    }
    return () => {
      alive = false
      unsubInv()
      intersectionObserver?.disconnect()
      controller.abort()
      setRelease(() => {})
    }
  }, [actionUrl, cacheKey])

  const ready = src !== null && loadedSrc === src
  const decoded = src !== null && decodedSrc === src
  const rawDims = cacheKey ? imageSizeCache.peek(cacheKey) : null
  const savedDims = rawDims && (renderRev === undefined || imageSizeCache.peekRev(cacheKey) === renderRev)
    ? rawDims
    : null
  const pending = cacheKey !== null && ((!ready && !settled) || (ready && !decoded && !savedDims))
  return h('div', { ref, 'data-bt-img-pending': pending ? '' : undefined },
    src ? h(Fragment, null,
      h('button', {
        type: 'button',
        className: 'dsb-timg-btn dsb-delivered-image',
        hidden: !ready,
        title: t('Click to enlarge'),
        'aria-label': `${name} · ${t('Click to enlarge')}`,
        onClick: () => setZoomed(true),
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
          setCtxMenu({ x: event.clientX, y: event.clientY })
        },
      }, h('img', {
        ref: imgRef,
        className: 'dsb-timg', src, alt: name, decoding: 'async',
        width: savedDims?.width,
        height: savedDims?.height,
        style: reservedImageStyle(savedDims, 'min(460px, 60vh)'),
        onLoad: (event) => {
          saveDims(event?.currentTarget?.naturalWidth, event?.currentTarget?.naturalHeight)
          setLoadedSrc(src)
          setDecodedSrc(src)
          setSettled(true)
        },
        onError: () => {
          if (cacheKey) {
            const cur = previewImageCache.peek(cacheKey)
            const ownsKey = cur === src
              || (cur === null && renderGen !== null && previewImageCache.getGen(cacheKey) === renderGen)
            if (ownsKey) {
              previewImageCache.invalidate(cacheKey)
              imageSizeCache.delete(cacheKey)
            }
          }
          const release = effectReleaseRef.current
          effectReleaseRef.current = () => {}
          release()
          setSrcState({ key: cacheKey, url: null, gen: null })
          setLoadedSrc(null)
          setDecodedSrc(null)
          setSettled(true)
          setZoomed(false)
        },
      })),
      h(ImageContextMenu, { menu: ctxMenu, src, filename: name, onClose: () => setCtxMenu(null) }),
      h(ImageLightbox, { open: ready && zoomed, src, alt: name, caption: description, downloadName: name, onClose: () => setZoomed(false) })) : null,
    ready ? null : card)
}
