// The Bot browsers' webviews in the app window, adapted from DeepSeek Harness
// apps/desktop/src/browser-guests.ts (see NOTICE). ds-bot asks for a lease on a storage key
// (`bot:<id>`) and creates a webview that carries the lease; only such a webview attaches, and it
// gets fixed preferences. Unlike DSH Desktop's, a key's storage is kept on disk: a Bot stays signed
// in after a restart until ds-bot forgets the key.
import { createHash, randomUUID } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

const KEY_MAX = 4096
const BLANK = 'about:blank#'
const LOOPBACK = new Set(['localhost', '0.0.0.0', '[::1]', '[::]', '[::ffff:7f00:1]'])

/** The persistent partition of a storage key: the same key keeps the same storage across restarts. */
export const partitionOf = key => `persist:ds-bot-browser-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`

/** Whether a URL reaches the app's own Host: its port answers under every loopback name. */
export function isAppHost(url, origin) {
  if (origin === undefined) return false
  const host = new URL(origin)
  if (url.port !== host.port) return false
  const name = url.hostname.replace(/\.$/u, '')
  return name === host.hostname || LOOPBACK.has(name) || name.endsWith('.localhost') || /^127\./u.test(name)
}

const credentialFree = url => url.username === '' && url.password === ''

function isMetadataHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.$/u, '')
  const mapped = host.match(/^(?:(?:0+:){5}|::)ffff:(?:(\d+)\.(\d+)\.(\d+)\.(\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/)
  const ipv4Host = mapped && mapped[1] !== undefined ? `${mapped[1]}.${mapped[2]}.${mapped[3]}.${mapped[4]}`
    : mapped ? [parseInt(mapped[5], 16) >> 8, parseInt(mapped[5], 16) & 0xff, parseInt(mapped[6], 16) >> 8, parseInt(mapped[6], 16) & 0xff].join('.')
    : host
  return /^169\.254\.\d+\.\d+$/.test(ipv4Host)
    || ipv4Host === '168.63.129.16'
    || ipv4Host === '100.100.100.200'
    || /^fe[89ab][0-9a-f]:/.test(host)
    || host === 'fd00:ec2::254'
    || host === 'metadata.google.internal'
}

async function resolveMetadataVerdict(hostname, resolveAddresses) {
  const bare = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/u, '')
  if (!bare) return 'blocked'
  if (isMetadataHost(bare)) return 'blocked'
  if (isIP(bare) !== 0 || bare === 'localhost' || bare.endsWith('.localhost')) return 'allowed'
  try {
    const addresses = await resolveAddresses(bare)
    if (!Array.isArray(addresses) || addresses.length === 0) return 'unresolved'
    return addresses.some(addr => typeof addr === 'string' && isMetadataHost(addr)) ? 'blocked' : 'allowed'
  } catch {
    return 'unresolved'
  }
}

function isProxiedRoute(proxyString) {
  const firstHop = String(proxyString ?? '').split(';')[0]?.trim().toUpperCase() ?? ''
  return firstHop.length > 0 && firstHop !== 'DIRECT'
}

/** Where a page may go, or open a new tab to: http(s) without credentials, never the app's Host or cloud metadata. */
export function allowedNavigation(value, origin) {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return (url.protocol === 'http:' || url.protocol === 'https:') && credentialFree(url) && !isAppHost(url, origin) && !isMetadataHost(url.hostname)
}

/** Every request of a guest: network ones as navigations allow, else only inert local schemes. */
export function requestAllowed(value, origin) {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  if (['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return credentialFree(url) && !isAppHost(url, origin) && !isMetadataHost(url.hostname)
  return ['about:', 'data:', 'blob:'].includes(url.protocol)
}

const keyOf = (key) => {
  if (typeof key !== 'string' || key.length === 0 || key.length > KEY_MAX) throw new Error('DS Bot: a browser storage key is required')
  return key
}

export class BotBrowserGuests {
  /** @type {Map<string, {owner: any, partition: string, attached: boolean, guest?: any}>} */
  #leases = new Map()
  #configured = new Set()
  #downloadHandlers = new Map()

  /**
   * @param {{ session: any, origin: () => string | undefined, devTools: boolean, configureSession?: (storage: any) => void, onProxyLogin?: (authInfo: any) => { username: string, password: string } | null, lookup?: Function, dnsTimeoutMs?: number }} options - Electron's
   * `session` module, the Host's loopback origin, which guests cannot reach, and whether guests open DevTools.
   */
  constructor({ session, origin, devTools, configureSession, onProxyLogin, lookup, dnsTimeoutMs = 5000 }) {
    this.session = session
    this.origin = origin
    this.devTools = devTools
    this.configureSession = configureSession
    this.onProxyLogin = onProxyLogin
    this.lookup = lookup ?? null
    this.dnsTimeoutMs = dnsTimeoutMs
  }

  /** Re-apply proxy configuration to every already-configured Bot browser partition. */
  async applyProxy(apply) {
    await Promise.allSettled([...this.#configured].map(partition => Promise.resolve(apply(this.session.fromPartition(partition)))))
  }

  /** One guest in the key's partition: an opaque lease and the partition approved for it. */
  acquire(owner, key) {
    const { partition } = this.storageFor(key)
    const lease = randomUUID()
    this.#leases.set(lease, { owner, partition, attached: false })
    return { lease, partition }
  }

  /** Return the configured storage used by both the legacy guest and main-owned views. */
  storageFor(key) {
    const partition = partitionOf(keyOf(key))
    if (!this.#configured.has(partition)) {
      this.#configure(this.session.fromPartition(partition), partition)
      this.#configured.add(partition)
    }
    return { partition, storage: this.session.fromPartition(partition) }
  }

  setDownloadHandler(key, handler) {
    const { storage, partition } = this.storageFor(key)
    this.#downloadHandlers.set(partition, handler)
    return storage
  }

  /** Close a lease's guest; its partition's storage stays. */
  async release(owner, id) {
    if (typeof id !== 'string') throw new Error('DS Bot: invalid browser lease')
    const lease = this.#leases.get(id)
    if (lease === undefined) return
    if (lease.owner !== owner) throw new Error('DS Bot: the browser lease belongs to another window')
    this.#leases.delete(id)
    const guest = lease.guest
    if (guest !== undefined && !guest.isDestroyed()) {
      const destroyed = new Promise((resolve) => { guest.once('destroyed', resolve) })
      guest.close({ waitForBeforeUnload: false })
      await destroyed
    }
  }

  /** Close the key's guests and clear its storage, as when its Bot is deleted. */
  async forget(owner, key) {
    const partition = partitionOf(keyOf(key))
    const own = [...this.#leases].filter(([, lease]) => lease.owner === owner && lease.partition === partition)
    await Promise.all(own.map(([id]) => this.release(owner, id)))
    const storage = this.session.fromPartition(partition)
    await storage.clearStorageData()
    await storage.clearCache()
    this.#downloadHandlers.delete(partition)
    this.#configured.delete(partition)
  }

  /** Install the attachment checks before the window's page can create a webview. */
  bind(window) {
    const owner = window.webContents
    owner.on('will-attach-webview', (event, preferences, params) => {
      const id = typeof params.src === 'string' && params.src.startsWith(BLANK) ? params.src.slice(BLANK.length) : ''
      const lease = this.#leases.get(id)
      if (lease === undefined || lease.owner !== owner || lease.attached || params.partition !== lease.partition) {
        event.preventDefault()
        return
      }
      lease.attached = true
      // Keep Electron's allowpopups flag: it lets window requests reach the guest's handler, which denies them all.
      for (const key of Object.keys(preferences)) {
        if (key !== 'disablePopups') Reflect.deleteProperty(preferences, key)
      }
      Object.assign(preferences, {
        partition: lease.partition,
        nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
        webviewTag: false, plugins: false, navigateOnDragDrop: false, disableDialogs: true, devTools: this.devTools,
      })
      params.httpreferrer = ''
    })
    owner.on('did-attach-webview', (_event, guest) => {
      let attached
      // The first document is the inert about:blank that carries the lease; the guest is bound on
      // this main-process event, before the page can navigate it.
      guest.once('dom-ready', () => {
        const url = guest.getURL()
        const id = url.startsWith(BLANK) ? url.slice(BLANK.length) : ''
        const lease = this.#leases.get(id)
        if (lease === undefined || lease.owner !== owner || lease.guest !== undefined) {
          guest.close({ waitForBeforeUnload: false })
          return
        }
        lease.guest = guest
        attached = id
        guest.once('destroyed', () => { this.#leases.delete(id) })
      })
      // A page's new window becomes a new tab of the same Bot, which ds-bot opens on this request.
      guest.setWindowOpenHandler(({ url, postBody }) => {
        const lease = attached === undefined ? undefined : this.#leases.get(attached)
        if (lease?.guest === guest && !owner.isDestroyed() && postBody === undefined && allowedNavigation(url, this.origin())) {
          owner.send('ds-bot:browser-open-requested', { lease: attached, url: new URL(url).href })
        }
        return { action: 'deny' }
      })
      guest.on('will-frame-navigate', (event) => {
        if (event.isMainFrame && !allowedNavigation(event.url, this.origin())) event.preventDefault()
      })
      guest.on('will-redirect', (event) => {
        if (event.isMainFrame && !allowedNavigation(event.url, this.origin())) event.preventDefault()
      })
      guest.on('will-attach-webview', (event) => { event.preventDefault() })
      guest.on('login', (event, details, authInfo, callback) => {
        event.preventDefault()
        const creds = authInfo?.isProxy ? this.onProxyLogin?.(details, authInfo) : null
        if (creds) callback(creds.username, creds.password)
        else callback()
      })
    })
    const releaseAll = () => {
      for (const [id, lease] of this.#leases) {
        if (lease.owner === owner) void this.release(owner, id).catch((error) => { console.error(error) })
      }
    }
    owner.on('did-start-navigation', (event) => {
      if (event.isMainFrame && !event.isSameDocument) releaseAll()
    })
    owner.on('render-process-gone', releaseAll)
    owner.once('destroyed', releaseAll)
  }

  #configure(storage, partition) {
    storage.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false) })
    storage.setPermissionCheckHandler(() => false)
    storage.setDevicePermissionHandler(() => false)
    storage.setDisplayMediaRequestHandler((_request, callback) => { callback({}) })
    storage.on('will-download', (event, item, source) => {
      const handler = this.#downloadHandlers.get(partition)
      if (handler) handler(event, item, source)
      else event.preventDefault()
    })
    // Resolve via Electron's own Chromium DNS stack (`storage.resolveHost`) when available
    // so the guard shares Chromium's resolver/DoH/TTL cache and never blocks Node's threadpool;
    // fall back to Node `dns.lookup` (or an injected test `lookup`) otherwise.
    const resolveAddresses = async (bare) => {
      if (this.lookup) {
        const records = await this.lookup(bare, { all: true, verbatim: true })
        return Array.isArray(records) ? records.map(r => r?.address).filter(a => typeof a === 'string') : []
      }
      if (typeof storage.resolveHost === 'function') {
        const resolved = await storage.resolveHost(bare)
        return Array.isArray(resolved?.endpoints)
          ? resolved.endpoints.map(e => e?.address).filter(a => typeof a === 'string')
          : []
      }
      const records = await dnsLookup(bare, { all: true, verbatim: true })
      return Array.isArray(records) ? records.map(r => r?.address).filter(a => typeof a === 'string') : []
    }
    const raceTimeout = (promise, ms, fallbackValue) => new Promise(resolve => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve(fallbackValue)
      }, Math.max(1, ms))
      timer.unref?.()
      promise.then(value => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      }, () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(fallbackValue)
      })
    })
    // Deduplicate only concurrently in-flight DNS checks per hostname with a bounded lifetime
    // so a hung lookup always evicts itself at `dnsTimeoutMs` and never poisons later requests.
    const inflightDns = new Map()
    const lookupVerdict = (hostname, isMain, timeoutMs) => {
      const key = String(hostname ?? '').toLowerCase()
      if (isMain) return raceTimeout(resolveMetadataVerdict(hostname, resolveAddresses), timeoutMs, 'unresolved')
      let pending = inflightDns.get(key)
      if (pending === undefined) {
        const bounded = raceTimeout(resolveMetadataVerdict(hostname, resolveAddresses), this.dnsTimeoutMs, 'unresolved')
        pending = bounded.finally(() => {
          if (inflightDns.get(key) === pending) inflightDns.delete(key)
        })
        inflightDns.set(key, pending)
      }
      return timeoutMs < this.dnsTimeoutMs ? raceTimeout(pending, timeoutMs, 'unresolved') : pending
    }
    const checkDnsMetadata = async (hostname, url, isMain) => {
      const proxyString = typeof storage.resolveProxy === 'function'
        ? await raceTimeout(storage.resolveProxy(url), this.dnsTimeoutMs, null)
        : 'DIRECT'
      // Never forge `DIRECT` when proxy resolution itself fails or times out; fail closed.
      if (proxyString === null) return true
      // When routed through a proxy (including DS Bot's IP-pinned proxyBridge or a remote-DNS
      // corporate proxy), do not trigger redundant/leaking local DNS queries here: literal
      // metadata targets are already blocked by `requestAllowed`, and proxyBridge enforces
      // single-lookup IP pinning at TCP connect time.
      if (isProxiedRoute(proxyString)) return false
      // On truly DIRECT routes there is no downstream proxyBridge transport guard, so give
      // DNS lookup its own full `dnsTimeoutMs` budget and fail closed if still unresolved.
      const verdict = await lookupVerdict(hostname, isMain, this.dnsTimeoutMs)
      return verdict !== 'allowed'
    }
    // Gate initial network requests on `configureSession` (which installs the IP-pinned
    // guestSessionProxy) so the first navigation cannot race ahead on the unconfigured
    // session proxy; reset on error so a transient setProxy failure fails closed and retries.
    let sessionReadyPromise = null
    const ensureSessionReady = () => {
      if (!this.configureSession) return Promise.resolve(true)
      if (sessionReadyPromise === null) {
        const pending = Promise.resolve()
          .then(() => this.configureSession(storage))
          .then(() => true, () => {
            if (sessionReadyPromise === pending) sessionReadyPromise = null
            return false
          })
        sessionReadyPromise = pending
      }
      return sessionReadyPromise
    }
    void ensureSessionReady()

    storage.webRequest.onBeforeRequest((details, callback) => {
      if (!requestAllowed(details.url, this.origin())) {
        callback({ cancel: true })
        return
      }
      const parsed = new URL(details.url)
      const isNetwork = ['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)
      if (!isNetwork) {
        callback({ cancel: false })
        return
      }
      const bare = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/u, '')
      const needsDnsGuard = isIP(bare) === 0 && bare !== 'localhost' && !bare.endsWith('.localhost')
      if (!this.configureSession && !needsDnsGuard) {
        callback({ cancel: false })
        return
      }
      void (async () => {
        const ready = await ensureSessionReady()
        if (!ready) return true
        if (!needsDnsGuard) return false
        return checkDnsMetadata(parsed.hostname, details.url, details.resourceType === 'mainFrame')
      })().then(blocked => callback({ cancel: blocked }), () => callback({ cancel: true }))
    })
  }
}
