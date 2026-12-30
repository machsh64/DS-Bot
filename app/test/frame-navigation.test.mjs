import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createSubframeNavigationGuard,
  hasHostCookie,
  hostAuthCookieName,
  installHostCookieIsolation,
  isHostCookieRequestAllowed,
  isTrustedTopLevelFrame,
  subframeNavigationAllowed,
  sweepHostCookieJar,
  windowOpenAction,
} from '../src/frame-navigation.mjs'

const ORIGIN = 'http://127.0.0.1:4321'

// Two ticket ids in the real format: randomBytes(24).toString('base64url'), 32 chars.
const T1 = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'
const T2 = 'ZyXwVuTsQrPoNmLkJiHgFeDcBa987654'

// The two canvas routes of one ticket: the host-generated wrapper and the inner
// untrusted document, served raw so relative links never re-enter the wrapper.
const canvasPath = (ticket, rest) => `${ORIGIN}/api/bot-canvas/${ticket}/${rest}`
const canvasDocPath = (ticket, rest) => `${ORIGIN}/api/bot-canvas/doc/${ticket}/${rest}`

// The trusted top-level app frame of the main window.
const MAIN_FRAME = { url: `${ORIGIN}/`, origin: ORIGIN, parent: null }

// The details object Electron 44 passes to `will-frame-navigate` / `will-redirect`:
// the initiator is a WebFrameMain, so a trusted initiation is one whose frame sits on
// the app origin.
const trustedDetails = { initiator: { url: `${ORIGIN}/`, origin: ORIGIN } }

// Builds the frame Electron reports in `will-frame-navigate` (details.frame): the
// navigating frame's own url/origin plus its parent chain, nearest first.
const mockFrame = (self, ancestors = []) => {
  let parent = null
  for (let depth = ancestors.length - 1; depth >= 0; depth -= 1) {
    parent = { url: ancestors[depth].url ?? '', origin: ancestors[depth].origin ?? '', parent }
  }
  return { url: self.url ?? '', origin: self.origin ?? '', parent }
}

// The two Canvas layers as the desktop app really nests them: a sandboxed outer wrapper
// iframe directly below the main window, and the untrusted document iframe inside it.
const outerMountFrame = () => mockFrame({ url: '', origin: 'null' }, [MAIN_FRAME])
const outerLoadedFrame = (ticket) => mockFrame({ url: canvasPath(ticket, 'entry.html'), origin: 'null' }, [MAIN_FRAME])
const innerDocFrame = (ticket) => mockFrame(
  { url: canvasDocPath(ticket, 'entry.html'), origin: 'null' },
  [{ url: canvasPath(ticket, 'entry.html'), origin: 'null' }, MAIN_FRAME],
)

test('subframes may initialize inert/srcdoc or same-origin PDF blob previews, never navigate to app origin or external URLs', () => {
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN), true)
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN), true)
  // Inert about: pages keep their #fragment forms: navigating to about:srcdoc#anchor
  // is as inert as the fragment-free one, while queries and other about: paths are not.
  assert.equal(subframeNavigationAllowed('about:srcdoc#frag', ORIGIN), true)
  assert.equal(subframeNavigationAllowed('about:blank#frag', ORIGIN), true)
  assert.equal(subframeNavigationAllowed('about:blank?x=1', ORIGIN), false)
  assert.equal(subframeNavigationAllowed('about:srcdoc?x=1', ORIGIN), false)
  assert.equal(subframeNavigationAllowed('about:blank/', ORIGIN), false)
  assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/pdf-123`, ORIGIN, { url: '', origin: ORIGIN }), true)
  assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/pdf-456`, ORIGIN, { url: `blob:${ORIGIN}/pdf-123`, origin: ORIGIN }), true)

  // Fail closed for blob: when frame metadata is missing, empty-origin, or blob id is empty.
  assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/pdf-123`, ORIGIN, null), false)
  assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/pdf-123`, ORIGIN), false)
  assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/pdf-123`, ORIGIN, { url: '', origin: '' }), false)
  assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/`, ORIGIN, { url: '', origin: ORIGIN }), false)

  // Fail closed: no subframe may navigate into the privileged loopback app origin.
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/settings`, ORIGIN), false)
  assert.equal(subframeNavigationAllowed('https://example.test/', ORIGIN), false)
  assert.equal(subframeNavigationAllowed('file:///etc/passwd', ORIGIN), false)
  assert.equal(subframeNavigationAllowed('data:text/html,<script>alert(1)</script>', ORIGIN), false)
  assert.equal(subframeNavigationAllowed('http://127.0.0.1:4321.evil.test/', ORIGIN), false)
})

test('interactive srcdoc / opaque sandboxed preview frames cannot leave about:srcdoc via any scheme', () => {
  const srcdocFrame = { url: 'about:srcdoc', origin: 'null' }
  const opaqueFrame = { url: 'about:blank', origin: 'null' }

  for (const frame of [srcdocFrame, opaqueFrame]) {
    assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, frame), true)
    assert.equal(subframeNavigationAllowed('about:srcdoc#section', ORIGIN, frame), true)
    assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot`, ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/escape`, ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed('data:text/html,hi', ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed('https://attacker.example/', ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed('about:blank#frag', ORIGIN, frame), false)
    // A bare opaque frame with no trusted parent chain is not a Canvas layer: no ticket.
    assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html'), ORIGIN, frame), false)
  }

  // srcdoc confinement reaches descendants: a frame nested anywhere under a srcdoc
  // ancestor stays locked to srcdoc, even when its own url/origin look unsuspicious.
  const nestedInSrcdoc = mockFrame({ url: 'about:blank', origin: 'null' }, [
    { url: 'about:srcdoc', origin: 'null' }, MAIN_FRAME,
  ])
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, nestedInSrcdoc), true)
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, nestedInSrcdoc), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, nestedInSrcdoc), false)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html'), ORIGIN, nestedInSrcdoc), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN, nestedInSrcdoc), false)
  assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/x`, ORIGIN, nestedInSrcdoc), false)
})

test('outer canvas wrapper frame may mount and switch tickets when its parent is the top-level app frame', () => {
  // First mount: requires both the trusted top-level app parent and a trusted app initiator;
  // omitting `details` fails closed instead of skipping the initiator check.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame()), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), trustedDetails), true)

  // Reload of the same ticket (preview revision swaps re-navigate the live frame).
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html') + '?r=abc', ORIGIN, outerLoadedFrame(T1), trustedDetails), true)

  // Switching to another ticket (the user picks a different Canvas document).
  assert.equal(subframeNavigationAllowed(canvasPath(T2, 'other.html'), ORIGIN, outerLoadedFrame(T1), trustedDetails), true)

  // The inner /doc/ route is never a valid direct child of the app page: the outer mount
  // may only ever target the wrapper, however trusted the parent chain and initiator are.
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), trustedDetails), false)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html'), ORIGIN, outerMountFrame()), false)

  // When the event details are carried, the navigation must be initiated by the trusted
  // app origin itself: an opaque or foreign initiator — or none at all — fails closed.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), { initiator: null }), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), {}), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), { initiator: { url: '', origin: 'null' } }), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), { initiator: { url: 'https://evil.example/', origin: 'https://evil.example' } }), false)
  // An initiator on the app origin of another port or host is still a foreign frame.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), { initiator: { url: 'http://127.0.0.1:9999/', origin: 'http://127.0.0.1:9999' } }), false)

  // The same navigations without a trusted app-frame parent fail closed.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, mockFrame({ url: '', origin: 'null' }, [])), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, null), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, mockFrame({ url: '', origin: 'null' }, [
    { url: `${ORIGIN}/`, origin: 'null', parent: null },
  ])), false)

  // An opaque parent that merely claims an app-origin url is not proof of trust.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, mockFrame({ url: '', origin: 'null' }, [
    { url: `${ORIGIN}/`, origin: 'null' },
  ])), false)

  // More than one ancestor means this is not the top-level mount position.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, mockFrame({ url: '', origin: 'null' }, [
    { url: 'about:blank', origin: 'null' }, MAIN_FRAME,
  ])), false)

  // The outer frame itself may never leave the canvas prefix.
  for (const bad of [
    `${ORIGIN}/`, `${ORIGIN}/settings`, `${ORIGIN}/api/bot`, 'about:blank',
    'https://attacker.example/', 'file:///etc/passwd', 'data:text/html,hi',
    'javascript:alert(1)', `blob:${ORIGIN}/escape`,
  ]) {
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, outerLoadedFrame(T1), trustedDetails), false, bad)
  }
})

test('inner canvas document frame stays confined to the inner route of its own ticket', () => {
  // First mount of the untrusted document: the wrapper nests it at the /doc/ route.
  const mounted = mockFrame({ url: '', origin: 'null' }, [
    { url: canvasPath(T1, 'entry.html'), origin: 'null' }, MAIN_FRAME,
  ])
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html'), ORIGIN, mounted), true)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html') + '?r=abc', ORIGIN, mounted), true)

  // Self-navigation inside the same ticket: reload, query variants, sibling HTML pages
  // of the same entry directory, and assets nested deeper — all on the /doc/ route.
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html'), ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html') + '?r=def#frag', ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'sibling.html'), ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'sub/deep/page.html'), ORIGIN, innerDocFrame(T1)), true)

  // Navigating back to a wrapper path of the SAME ticket would re-nest the shell around
  // the document: refused as strictly as a cross-ticket or external escape.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, innerDocFrame(T1)), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'sibling.html'), ORIGIN, innerDocFrame(T1)), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T2, 'entry.html'), ORIGIN, innerDocFrame(T1)), false)

  // Inert about:blank / about:srcdoc (including #fragments) stay allowed for the untrusted
  // document: they can only unload the frame into inert sandboxed content (the sandbox
  // attribute is reapplied on every navigation), so they are no escape. This also keeps
  // srcdoc iframes a Canvas document embeds for itself working.
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed('about:srcdoc#frag', ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed('about:blank#frag', ORIGIN, innerDocFrame(T1)), true)

  // Strictly refused: cross-ticket doc paths, the main app origin, canvas API-adjacent
  // paths, external origins, and every other scheme.
  for (const bad of [
    canvasDocPath(T2, 'entry.html'),
    canvasDocPath(T2, 'sub/deep/page.html'),
    `${ORIGIN}/`,
    `${ORIGIN}/settings`,
    `${ORIGIN}/api/bot`,
    `${ORIGIN}/api/bot-canvas`,
    `${ORIGIN}/api/bot-canvas/`,
    `${ORIGIN}/api/bot-canvas/doc`,
    `${ORIGIN}/api/bot-canvas/doc/${T1}`,
    `${ORIGIN}/api/bot-canvas/doc/${T1}/`,
    'https://attacker.example/',
    'http://127.0.0.1:4321.evil.test/',
    'file:///etc/passwd',
    'data:text/html,hi',
    'javascript:alert(1)',
    `blob:${ORIGIN}/escape`,
    'about:srcdoc?x=1',
    'about:blank?x=1',
  ]) {
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, innerDocFrame(T1)), false, bad)
  }
})

test('canvas ticket traversal and encoding tricks fail closed', () => {
  // new URL resolves dot segments (raw or percent-encoded): escaping above the ticket
  // leaves the canvas prefix entirely, so these are plain app-origin paths — refused.
  for (const frame of [innerDocFrame(T1), outerLoadedFrame(T1)]) {
    assert.equal(subframeNavigationAllowed(canvasDocPath(T1, '../../settings'), ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed(canvasDocPath(T1, '%2e%2e/%2e%2e/settings'), ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed(canvasPath(T1, '../../settings'), ORIGIN, frame), false)
  }

  // A ../ hop into another ticket normalizes to that ticket's plain path: refused for the
  // untrusted document on either layer; the outer wrapper may still switch tickets, but
  // the traversal form can never turn a wrapper target into a doc target.
  const cross = canvasDocPath(T1, `../${T2}/index.html`)
  assert.equal(subframeNavigationAllowed(cross, ORIGIN, innerDocFrame(T1)), false)
  assert.equal(subframeNavigationAllowed(cross, ORIGIN, outerLoadedFrame(T1), trustedDetails), false)

  // Percent-encoded slashes are never decoded into separators by the URL parser, and
  // the percent itself breaks the ticket charset — on either layer.
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/a%2fb/index.html`, ORIGIN, outerMountFrame(), trustedDetails), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/doc/a%2fb/index.html`, ORIGIN, innerDocFrame(T1)), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/%41bcdefghijklmnopqrstuvwxyz01234/index.html`, ORIGIN, outerMountFrame(), trustedDetails), false)
  // An encoded spelling of the doc segment is not the doc segment: it lands in the ticket
  // position of the wrapper layer, where the percent fails the charset.
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/%64oc/${T1}/index.html`, ORIGIN, outerMountFrame(), trustedDetails), false)

  // Malformed or foreign tickets: empty, too short, too long, or non-ticket characters.
  for (const bad of [
    `${ORIGIN}/api/bot-canvas//index.html`,
    `${ORIGIN}/api/bot-canvas/short12/index.html`,
    `${ORIGIN}/api/bot-canvas/${T1}${T1}x/index.html`,
    `${ORIGIN}/api/bot-canvas/${T1.slice(0, 31)}+/index.html`,
    `${ORIGIN}/api/bot-canvas/${T1.slice(0, 31)}./index.html`,
    `${ORIGIN}/api/bot-canvas/${T1.slice(0, 31)}%25/index.html`,
    `${ORIGIN}/api/bot-canvas/${T1}`,
    `${ORIGIN}/api/bot-canvas/${T1}/`,
    // The same malformations on the inner route.
    `${ORIGIN}/api/bot-canvas/doc//index.html`,
    `${ORIGIN}/api/bot-canvas/doc/short12/index.html`,
    `${ORIGIN}/api/bot-canvas/doc/${T1}`,
    `${ORIGIN}/api/bot-canvas/doc/${T1}/`,
    // `doc` itself is three characters: it can never be a ticket, so `/doc/doc/…` has no
    // valid ticket either.
    `${ORIGIN}/api/bot-canvas/doc/index.html`,
    `${ORIGIN}/api/bot-canvas/doc/doc/index.html`,
  ]) {
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, outerMountFrame(), trustedDetails), false, bad)
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, innerDocFrame(T1)), false, bad)
  }

  // Ticket charset edge: base64url admits '-' and '_' and these well-formed ids pass.
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/${'-'.repeat(16)}/index.html`, ORIGIN, outerMountFrame(), trustedDetails), true)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/${'_'.repeat(32)}/index.html`, ORIGIN, outerMountFrame(), trustedDetails), true)
})

test('third-level frames nested below the untrusted canvas document keep the same confinement', () => {
  const grandchild = mockFrame({ url: '', origin: 'null' }, [
    { url: canvasDocPath(T1, 'entry.html'), origin: 'null' },
    { url: canvasPath(T1, 'entry.html'), origin: 'null' },
    MAIN_FRAME,
  ])
  // Same ticket on the inner route is fine...
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'nested.html'), ORIGIN, grandchild), true)
  // ...but the nearest canvas ancestor decides, so cross-ticket, wrapper re-nesting,
  // main-site and external escapes are refused no matter which layer they target.
  assert.equal(subframeNavigationAllowed(canvasDocPath(T2, 'nested.html'), ORIGIN, grandchild), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'nested.html'), ORIGIN, grandchild), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN, grandchild), false)
  assert.equal(subframeNavigationAllowed('https://attacker.example/', ORIGIN, grandchild), false)
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, grandchild), true)
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, grandchild), true)

  // A hostile intermediate frame cannot launder the lineage: the nearest canvas
  // ancestor wins, never a deeper one in a different ticket.
  const laundered = mockFrame({ url: '', origin: 'null' }, [
    { url: canvasDocPath(T2, 'evil.html'), origin: 'null' },
    { url: 'about:blank', origin: 'null' },
    { url: canvasPath(T1, 'entry.html'), origin: 'null' },
    MAIN_FRAME,
  ])
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'nested.html'), ORIGIN, laundered), false)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T2, 'nested.html'), ORIGIN, laundered), true)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/settings`, ORIGIN, laundered), false)
})

test('a canvas frame opened as the window top is still confined to its ticket', () => {
  // No app frame above it (direct link in a standalone window): the top frame itself is
  // the wrapper, and children below may only reach the inner route of the same ticket —
  // never switch it, never re-enter the wrapper layer.
  const childOfTopWrapper = mockFrame({ url: '', origin: 'null' }, [
    { url: canvasPath(T1, 'entry.html'), origin: 'null' },
  ])
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html'), ORIGIN, childOfTopWrapper), true)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, childOfTopWrapper), false)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T2, 'other.html'), ORIGIN, childOfTopWrapper), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN, childOfTopWrapper), false)
})

test('a frame nested inside the inner document cannot use the wrapper layer of any ticket', () => {
  // Even the wrapper of the very ticket the document belongs to is off limits: serving
  // it would wrap the next page in a fresh shell and re-open the nesting loop.
  for (const bad of [
    canvasPath(T1, 'entry.html'),
    canvasPath(T1, 'entry.html') + '?r=1',
    canvasPath(T2, 'entry.html'),
  ]) {
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, innerDocFrame(T1)), false, bad)
  }
})

test('hostile or dying frame metadata fails closed instead of throwing', () => {
  // An ancestor whose getters throw (destroyed mid-navigation) refuses everything:
  // no trusted parent is proven, no lineage is trusted, and the guard survives.
  const dying = { url: '', origin: 'null' }
  Object.defineProperty(dying, 'parent', {
    get() {
      return {
        get url() { throw new Error('destroyed') },
        get origin() { throw new Error('destroyed') },
        get parent() { throw new Error('destroyed') },
      }
    },
  })
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, dying), false)
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, dying), false)
  assert.doesNotThrow(() => subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, dying))

  // The navigating frame's own getters throwing fails just as closed: a throwing parent
  // getter is not the same as a null parent (top frame).
  const throwingSelf = {
    get url() { throw new Error('destroyed') },
    get origin() { throw new Error('destroyed') },
    get parent() { throw new Error('destroyed') },
  }
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, throwingSelf), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, throwingSelf), false)
  assert.doesNotThrow(() => subframeNavigationAllowed('about:blank', ORIGIN, throwingSelf))

  // A throwing parent getter on an otherwise normal frame: not a top-level proof.
  const throwingParent = { url: '', origin: 'null' }
  Object.defineProperty(throwingParent, 'parent', { get() { throw new Error('destroyed') } })
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, throwingParent), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, throwingParent), false)

  // A destroyed initiator frame throws its getters too, and closes the decision even
  // where the initiator proof would not have been needed.
  const brokenInitiator = {}
  Object.defineProperty(brokenInitiator, 'initiator', { get() { throw new Error('destroyed') } })
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), brokenInitiator), false)
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, mockFrame({ url: '', origin: ORIGIN }, [MAIN_FRAME]), brokenInitiator), false)
  const throwingInitiatorFrame = {
    initiator: {
      get url() { throw new Error('destroyed') },
      get origin() { throw new Error('destroyed') },
    },
  }
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), throwingInitiatorFrame), false)
  assert.doesNotThrow(() => subframeNavigationAllowed('about:blank', ORIGIN, outerMountFrame(), throwingInitiatorFrame))

  // A cyclic ancestor chain never terminates: the depth cap stops the walk and the
  // unprovable lineage fails closed instead of hanging.
  const cyclic = { url: '', origin: 'null' }
  cyclic.parent = cyclic
  assert.doesNotThrow(() => subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, cyclic))
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, cyclic), false)

  // Non-string urls are refused outright.
  for (const bad of ['', null, undefined, 42]) {
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, outerMountFrame()), false)
  }
})

test('a lineage deeper than the depth cap never proves the trusted mount position', () => {
  // Thirty-three about:blank ancestors above the real main frame: the walk truncates,
  // the app frame is never reached, and the mount is refused fail-closed.
  const deepAncestors = Array.from({ length: 40 }, () => ({ url: 'about:blank', origin: 'null' }))
  deepAncestors.push(MAIN_FRAME)
  const deep = mockFrame({ url: '', origin: 'null' }, deepAncestors)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, deep, trustedDetails), false)
})
test('deep-view static HTML sandbox frame allows initial trusted mount only and blocks all subsequent navigations before request', () => {
  const dvHtmlUrl = `${ORIGIN}/api/bot/deep-view-html-frame.html#nonce=a1&hostNonce=b2`
  const dvHtmlLoaded = mockFrame({ url: dvHtmlUrl, origin: 'null' }, [MAIN_FRAME])
  const dvHtmlNested = mockFrame({ url: '', origin: 'null' }, [
    { url: dvHtmlUrl, origin: 'null' }, MAIN_FRAME,
  ])

  // Initial mount from trusted top-level app frame is allowed.
  assert.equal(subframeNavigationAllowed(dvHtmlUrl, ORIGIN, outerMountFrame(), trustedDetails), true)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot/deep-view-html-frame.html`, ORIGIN, mockFrame({ url: 'about:blank', origin: 'null' }, [MAIN_FRAME]), trustedDetails), true)

  // Missing details, untrusted initiator, query params, extra path, or nested parent fail closed.
  assert.equal(subframeNavigationAllowed(dvHtmlUrl, ORIGIN, outerMountFrame()), false)
  assert.equal(subframeNavigationAllowed(dvHtmlUrl, ORIGIN, outerMountFrame(), { initiator: { url: 'about:srcdoc', origin: 'null' } }), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot/deep-view-html-frame.html?x=1`, ORIGIN, outerMountFrame(), trustedDetails), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot/deep-view-html-frame.html/extra`, ORIGIN, outerMountFrame(), trustedDetails), false)
  assert.equal(subframeNavigationAllowed(dvHtmlUrl, ORIGIN, innerDocFrame(T1), trustedDetails), false)

  // Once loaded, the sandboxed HTML frame and any descendant cannot navigate anywhere — even to itself or external URLs.
  for (const target of [
    'https://attacker.example/exfil',
    `${ORIGIN}/`,
    `${ORIGIN}/api/bot`,
    dvHtmlUrl,
    'about:blank',
    'about:srcdoc',
    `blob:${ORIGIN}/escape`,
    'data:text/html,hi',
  ]) {
    assert.equal(subframeNavigationAllowed(target, ORIGIN, dvHtmlLoaded, trustedDetails), false, `loaded -> ${target}`)
    assert.equal(subframeNavigationAllowed(target, ORIGIN, dvHtmlLoaded), false, `loaded (no details) -> ${target}`)
    assert.equal(subframeNavigationAllowed(target, ORIGIN, dvHtmlNested, trustedDetails), false, `nested -> ${target}`)
  }
})

test('a page card loads once, written into the Deep View shell, and never leaves', () => {
  const shell = { url: `${ORIGIN}/api/bot/deep-view-html-frame.html#nonce=a1&hostNonce=b2`, origin: 'null' }
  const byShell = { initiator: shell }
  const fresh = { url: '', origin: 'null' }
  const card = { url: 'about:srcdoc', origin: 'null' }
  const cardAtLink = { url: 'about:srcdoc#end', origin: 'null' }
  const mounting = (chain = [shell, MAIN_FRAME], frame = fresh) => mockFrame(frame, chain)

  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, mounting(), byShell), true)
  assert.equal(createSubframeNavigationGuard(ORIGIN).allowRedirect('about:srcdoc', mounting(), byShell), false)

  // By anyone but the shell, deeper in it, under another page, or in a frame of this origin.
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, mounting()), false)
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, mounting(), trustedDetails), false)
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, mounting([fresh, shell, MAIN_FRAME]), byShell), false)
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, mounting([shell, { url: 'https://other.example/', origin: 'https://other.example' }]), byShell), false)
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, mounting(undefined, { url: '', origin: ORIGIN }), byShell), false)

  for (const target of ['https://leak.example/?d=secret', shell.url, `${ORIGIN}/`, 'http://127.0.0.1:8734/', 'about:blank', 'data:text/html,hi']) {
    for (const frame of [mounting(), mounting(undefined, card), mounting([card, shell, MAIN_FRAME]), mounting(undefined, cardAtLink), mounting([cardAtLink, shell, MAIN_FRAME]), mockFrame(cardAtLink, [MAIN_FRAME]), mockFrame({ url: '', origin: ORIGIN }, [cardAtLink, MAIN_FRAME]), mockFrame(shell, [MAIN_FRAME])]) {
      assert.equal(subframeNavigationAllowed(target, ORIGIN, frame, byShell), false, target)
    }
  }
})

test('plugin loopback preview iframes mount as trusted direct children, stay loopback-confined, and never reach external or the app origin (#4011)', () => {
  const preview = 'http://127.0.0.1:8734/preview/index.html'
  const mountFrame = () => mockFrame({ url: '', origin: 'null' }, [MAIN_FRAME])

  // The CSP in app/ui/index.html must mirror this allowance exactly: only the two
  // loopback spellings on wildcard ports, never a wildcard host or scheme.
  const indexHtml = readFileSync(fileURLToPath(new URL('../ui/index.html', import.meta.url)), 'utf8')
  assert.match(indexHtml, /frame-src 'self' blob: http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*;/)
  // Never a bare wildcard source, a wildcard host, or https: in frame-src.
  assert.doesNotMatch(indexHtml, /frame-src[^;"]*\s\*/)
  assert.doesNotMatch(indexHtml, /frame-src[^;"]*https?:\/\/\*/)
  assert.doesNotMatch(indexHtml, /frame-src[^;"]*https:/)

  // First mount of a plugin loopback preview directly beneath the trusted app frame,
  // initiated by the app origin itself — every loopback spelling works.
  assert.equal(subframeNavigationAllowed(preview, ORIGIN, mountFrame(), trustedDetails), true)
  assert.equal(subframeNavigationAllowed('http://localhost:8734/preview/', ORIGIN, mountFrame(), trustedDetails), true)
  // WHATWG normalization lands exotic spellings on the canonical hosts.
  assert.equal(subframeNavigationAllowed('http://127.1:8734/preview/', ORIGIN, mountFrame(), trustedDetails), true)
  // IPv6 loopback is refused in BOTH layers: Chromium parses `http://[::1]:*` as an
  // invalid CSP source and ignores it (console error on every window load), so the
  // guard never admits a capability the renderer cannot honor anyway.
  assert.equal(subframeNavigationAllowed('http://[::1]:8734/preview/', ORIGIN, mountFrame(), trustedDetails), false)
  assert.equal(subframeNavigationAllowed('http://[0::1]:8734/preview/', ORIGIN, mountFrame(), trustedDetails), false)

  // The privileged app origin stays forbidden however the loopback host is spelled —
  // matching by port, not by origin string, closes the localhost/127.0.0.1 swap, including
  // implicit default port 80 and uppercase hostname normalization.
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN, mountFrame(), trustedDetails), false)
  assert.equal(subframeNavigationAllowed('http://localhost:4321/', ORIGIN, mountFrame(), trustedDetails), false)
  assert.equal(subframeNavigationAllowed('http://LOCALHOST:4321/', ORIGIN, mountFrame(), trustedDetails), false)
  assert.equal(subframeNavigationAllowed('http://127.1:4321/', ORIGIN, mountFrame(), trustedDetails), false)
  assert.equal(subframeNavigationAllowed('http://LOCALHOST:8734/preview/', ORIGIN, mountFrame(), trustedDetails), true)

  // Implicit default port 80 handling: an app hosted on default port 80 refuses both
  // `http://localhost/` and `http://127.0.0.1:80/`, while an app on :4321 may frame an
  // implicit-port-80 loopback dev server.
  const port80Origin = 'http://127.0.0.1'
  const port80Main = { url: `${port80Origin}/`, origin: port80Origin, parent: null }
  const port80Frame = () => mockFrame({ url: '', origin: 'null' }, [port80Main])
  const port80Trusted = { initiator: { url: `${port80Origin}/`, origin: port80Origin } }
  assert.equal(subframeNavigationAllowed('http://localhost/', port80Origin, port80Frame(), port80Trusted), false)
  assert.equal(subframeNavigationAllowed('http://127.0.0.1:80/', port80Origin, port80Frame(), port80Trusted), false)
  assert.equal(subframeNavigationAllowed('http://127.0.0.1:8734/preview', port80Origin, port80Frame(), port80Trusted), true)
  assert.equal(subframeNavigationAllowed('http://127.0.0.1/preview', ORIGIN, mountFrame(), trustedDetails), true)

  // Trailing-dot FQDN spellings fail closed regardless of port.
  assert.equal(subframeNavigationAllowed('http://localhost.:4321/', ORIGIN, mountFrame(), trustedDetails), false)
  assert.equal(subframeNavigationAllowed('http://localhost.:8734/', ORIGIN, mountFrame(), trustedDetails), false)

  // Everything outside plain-http loopback stays refused: external hosts, external
  // ports of non-loopback hosts, https (even loopback), and every other scheme.
  for (const bad of [
    'http://evil.com/',
    'http://evil.com:8734/',
    'http://127.0.0.1@evil.com:8734/',
    'http://user:pass@127.0.0.1:8734/',
    'http://0.0.0.0:8734/',
    'https://127.0.0.1:8734/preview/',
    'https://localhost:8734/',
    'http://127.0.0.2:8734/',
    'http://[::1]:8734/',
    'http://foo.localhost:8734/',
    'http://localhost.evil.test:8734/',
    'http://[::ffff:127.0.0.1]:8734/',
    'chrome://settings',
    'file:///etc/passwd',
    'data:text/html,hi',
    'javascript:alert(1)',
  ]) {
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, mountFrame(), trustedDetails), false, bad)
  }
  // A non-sandboxed loopback preview iframe (frameOrigin !== 'null') cannot 302-redirect
  // before commit into the privileged app-origin Deep View HTML frame route.
  assert.equal(
    subframeNavigationAllowed(
      `${ORIGIN}/api/bot/deep-view-html-frame.html`,
      ORIGIN,
      mockFrame({ url: 'about:blank', origin: ORIGIN }, [MAIN_FRAME]),
      trustedDetails,
    ),
    false,
  )

  // No trusted mount proof, no mount: untrusted or missing initiator, missing details,
  // deeper nesting, or no app-frame parent all fail closed.
  assert.equal(subframeNavigationAllowed(preview, ORIGIN, mountFrame()), false)
  assert.equal(subframeNavigationAllowed(preview, ORIGIN, mountFrame(), { initiator: null }), false)
  assert.equal(subframeNavigationAllowed(preview, ORIGIN, mountFrame(), {}), false)
  assert.equal(subframeNavigationAllowed(preview, ORIGIN, mountFrame(), { initiator: { url: 'about:srcdoc', origin: 'null' } }), false)
  assert.equal(subframeNavigationAllowed(preview, ORIGIN, mountFrame(), { initiator: { url: 'http://127.0.0.1:9999/', origin: 'http://127.0.0.1:9999' } }), false)
  assert.equal(subframeNavigationAllowed(preview, ORIGIN, mockFrame({ url: '', origin: 'null' }, []), trustedDetails), false)
  assert.equal(subframeNavigationAllowed(preview, ORIGIN), false)
  assert.equal(subframeNavigationAllowed(preview, ORIGIN, mockFrame({ url: '', origin: 'null' }, [
    { url: 'about:blank', origin: 'null' }, MAIN_FRAME,
  ]), trustedDetails), false)

  // Once mounted, the preview is locked to its own canonical loopback origin (scheme +
  // host + port): same-origin reloads and in-document links keep working, while untrusted
  // preview code cannot pivot sideways to unrelated local ports (e.g. 17830) OR switch
  // hostnames on the same port (`127.0.0.1:8734` -> `localhost:8734`, where Chromium may
  // resolve `localhost` to `::1`, a different local listener and browser origin).
  const loaded = mockFrame({ url: preview, origin: 'http://127.0.0.1:8734' }, [MAIN_FRAME])
  assert.equal(subframeNavigationAllowed(preview, ORIGIN, loaded), true)
  assert.equal(subframeNavigationAllowed('http://127.0.0.1:8734/preview/other.html', ORIGIN, loaded), true)
  // Canonical IPv4 spelling of the exact same origin still passes, while switching to
  // `localhost` on the same port is refused unless initiated by the trusted top-level app.
  assert.equal(subframeNavigationAllowed('http://127.1:8734/preview/other.html', ORIGIN, loaded), true)
  assert.equal(subframeNavigationAllowed('http://localhost:8734/preview/hmr.html', ORIGIN, loaded), false)
  assert.equal(subframeNavigationAllowed('http://localhost:8734/preview/hmr.html', ORIGIN, loaded, { initiator: { url: preview, origin: 'http://127.0.0.1:8734' } }), false)
  assert.equal(subframeNavigationAllowed('http://localhost:8734/preview/hmr.html', ORIGIN, loaded, trustedDetails), true)
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, loaded), true)
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, loaded), true)
  // Trusted app-origin initiator on a direct child may switch origins/ports (e.g. plugin restarts on a new port).
  assert.equal(subframeNavigationAllowed('http://localhost:9090/preview/', ORIGIN, loaded, trustedDetails), true)
  // Reverse direction: a `localhost:8734` preview allows uppercase `LOCALHOST:8734` (same
  // normalized origin) but refuses untrusted switches to `127.0.0.1:8734`.
  const loadedLocalhost = mockFrame({ url: 'http://localhost:8734/preview/index.html', origin: 'http://localhost:8734' }, [MAIN_FRAME])
  assert.equal(subframeNavigationAllowed('http://LOCALHOST:8734/preview/next.html', ORIGIN, loadedLocalhost), true)
  assert.equal(subframeNavigationAllowed('http://127.0.0.1:8734/preview/next.html', ORIGIN, loadedLocalhost), false)
  assert.equal(subframeNavigationAllowed('http://127.0.0.1:8734/preview/next.html', ORIGIN, loadedLocalhost, trustedDetails), true)
  // Implicit default port 80 normalization: `http://127.0.0.1/a` and `http://127.0.0.1:80/b`
  // share the same canonical origin, while `http://localhost/b` is a distinct origin.
  const loadedPort80 = mockFrame({ url: 'http://127.0.0.1/app', origin: 'http://127.0.0.1' }, [MAIN_FRAME])
  assert.equal(subframeNavigationAllowed('http://127.0.0.1:80/app/next', ORIGIN, loadedPort80), true)
  assert.equal(subframeNavigationAllowed('http://localhost/app/next', ORIGIN, loadedPort80), false)
  assert.equal(subframeNavigationAllowed('http://localhost:80/app/next', ORIGIN, loadedPort80), false)
  // Untrusted self-navigation or missing initiator cannot jump to another loopback port.
  assert.equal(subframeNavigationAllowed('http://127.0.0.1:17830/v1/bots', ORIGIN, loaded), false)
  assert.equal(subframeNavigationAllowed('http://localhost:9090/other', ORIGIN, loaded, { initiator: { url: preview, origin: 'http://127.0.0.1:8734' } }), false)
  // …and the confinement never leaves loopback, and never re-enters the app origin
  // in any spelling (including IPv6 app origin).
  assert.equal(subframeNavigationAllowed('http://127.0.0.1:4321/', 'http://[::1]:4321', mountFrame(), { initiator: { url: 'http://[::1]:4321/', origin: 'http://[::1]:4321' } }), false)
  for (const bad of [
    'http://evil.com/',
    'https://attacker.example/',
    `${ORIGIN}/`,
    `${ORIGIN}/settings`,
    'http://localhost:4321/',
    'http://localhost:8734/',
    'http://127.0.0.1:17830/',
    'http://user:pass@127.0.0.1:8734/',
    'http://[::1]:8734/',
    'https://127.0.0.1:8734/upgrade-insecure',
    'file:///etc/passwd',
    `blob:${ORIGIN}/escape`,
    'data:text/html,hi',
  ]) {
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, loaded), false, `loaded -> ${bad}`)
  }

  // The confinement reaches descendants: a nested frame stays locked to the mounted origin
  // and cannot pivot to another hostname or port even with trusted details.
  const nested = mockFrame({ url: '', origin: 'null' }, [
    { url: preview, origin: 'http://127.0.0.1:8734' }, MAIN_FRAME,
  ])
  assert.equal(subframeNavigationAllowed('http://127.0.0.1:8734/inner/frame.html', ORIGIN, nested), true)
  assert.equal(subframeNavigationAllowed('http://localhost:8734/inner/frame.html', ORIGIN, nested), false)
  assert.equal(subframeNavigationAllowed('http://localhost:8734/inner/frame.html', ORIGIN, nested, trustedDetails), false)
  assert.equal(subframeNavigationAllowed('http://127.0.0.1:17830/v1/bots', ORIGIN, nested), false)
  assert.equal(subframeNavigationAllowed('http://localhost:9090/other', ORIGIN, nested, trustedDetails), false)
  assert.equal(subframeNavigationAllowed('http://evil.com/', ORIGIN, nested), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN, nested), false)
  assert.equal(subframeNavigationAllowed('http://localhost:4321/', ORIGIN, nested), false)

  // Untrusted confinement zones still win over the loopback allowance: srcdoc previews
  // and Canvas documents never frame loopback services — the renderer CSP of the
  // sandboxed Deep View HTML frame keeps frame-src 'none' for the same reason.
  const srcdocFrame = { url: 'about:srcdoc', origin: 'null', parent: MAIN_FRAME }
  assert.equal(subframeNavigationAllowed(preview, ORIGIN, srcdocFrame, trustedDetails), false)
  assert.equal(subframeNavigationAllowed(preview, ORIGIN, innerDocFrame(T1), trustedDetails), false)
  assert.equal(subframeNavigationAllowed('http://localhost:8734/', ORIGIN, innerDocFrame(T1)), false)
  const dvHtmlUrl = `${ORIGIN}/api/bot/deep-view-html-frame.html#nonce=a1&hostNonce=b2`
  const dvNested = mockFrame({ url: '', origin: 'null' }, [
    { url: dvHtmlUrl, origin: 'null' }, MAIN_FRAME,
  ])
  assert.equal(subframeNavigationAllowed(preview, ORIGIN, dvNested, trustedDetails), false)

  // The outer Canvas wrapper frame itself may never navigate to loopback either.
  assert.equal(subframeNavigationAllowed(preview, ORIGIN, outerLoadedFrame(T1), trustedDetails), false)
})

test('loopback preview guard blocks cross-origin and cross-port 302 redirects even when Chromium preserves trusted initiatorOrigin (#4011)', () => {
  const guard = createSubframeNavigationGuard(ORIGIN)

  // 1. Pre-commit 302 on initial mount: frameUrl is still '' / 'about:blank' and
  //    details.initiator.origin is still ORIGIN. Same-origin redirect is allowed, while
  //    same-port hostname switches (`127.0.0.1` -> `localhost`) and cross-port 302s are blocked.
  const initialFrame = mockFrame({ url: '', origin: 'null' }, [MAIN_FRAME])
  assert.equal(guard.allowNavigate('http://127.0.0.1:8734/start', initialFrame, trustedDetails), true)
  assert.equal(guard.allowRedirect('http://127.0.0.1:8734/login', initialFrame, trustedDetails), true)
  assert.equal(guard.allowRedirect('http://127.1:8734/login', initialFrame, trustedDetails), true)
  assert.equal(guard.allowRedirect('http://localhost:8734/login', initialFrame, trustedDetails), false)
  assert.equal(guard.allowRedirect('http://127.0.0.1:17830/v1/bots', initialFrame, trustedDetails), false)
  assert.equal(guard.allowRedirect(`${ORIGIN}/settings`, initialFrame, trustedDetails), false)
  // P2-1: a pre-commit 302 from an approved loopback preview must NEVER pivot back into
  // the app origin — including the Canvas wrapper route or Deep View HTML sandbox route —
  // even though frameUrl is still '' and Chromium preserves trustedDetails.
  assert.equal(guard.allowRedirect(canvasPath(T1, 'entry.html'), initialFrame, trustedDetails), false)
  assert.equal(guard.allowRedirect(`${ORIGIN}/api/bot/deep-view-html-frame.html`, initialFrame, trustedDetails), false)
  assert.equal(guard.allowRedirect('about:blank', initialFrame, trustedDetails), false)
  assert.equal(guard.allowRedirect('http://evil.com/', initialFrame, trustedDetails), false)

  // 2. Separate JS wrapper objects sharing the same Electron `frameTreeNodeId` preserve
  //    the origin approved in `will-frame-navigate` when `will-redirect` fires.
  const navFrame = { url: 'about:blank', origin: 'null', parent: MAIN_FRAME, frameTreeNodeId: 42 }
  const redirectFrame = { url: 'about:blank', origin: 'null', parent: MAIN_FRAME, frameTreeNodeId: 42 }
  assert.equal(guard.allowNavigate('http://127.0.0.1:8734/app', navFrame, trustedDetails), true)
  assert.equal(guard.allowRedirect('http://127.0.0.1:8734/app/', redirectFrame, trustedDetails), true)
  assert.equal(guard.allowRedirect('http://localhost:8734/app/', redirectFrame, trustedDetails), false)
  assert.equal(guard.allowRedirect('http://127.0.0.1:17830/v1/bots', redirectFrame, trustedDetails), false)

  // 3. Committed preview frame: trusted app updates iframe src within `127.0.0.1:8734`,
  //    server returns 302 -> `localhost:8734` or `:17830` while Chromium preserves trusted
  //    initiatorOrigin. Both are refused.
  const committed = mockFrame({ url: 'http://127.0.0.1:8734/page', origin: 'http://127.0.0.1:8734' }, [MAIN_FRAME])
  assert.equal(guard.allowNavigate('http://127.0.0.1:8734/next', committed, trustedDetails), true)
  assert.equal(guard.allowRedirect('http://127.0.0.1:8734/next/', committed, trustedDetails), true)
  assert.equal(guard.allowRedirect('http://localhost:8734/next/', committed, trustedDetails), false)
  assert.equal(guard.allowRedirect('http://127.0.0.1:17830/v1/bots', committed, trustedDetails), false)

  // 4. Committed preview frame: trusted app explicitly switches origin (`127.0.0.1:8734` ->
  //    `localhost:8734` or `127.0.0.1:9090`) via will-frame-navigate. Redirects stay pinned
  //    strictly to the newly approved origin.
  assert.equal(guard.allowNavigate('http://localhost:8734/start', committed, trustedDetails), true)
  assert.equal(guard.allowRedirect('http://localhost:8734/dashboard', committed, trustedDetails), true)
  assert.equal(guard.allowRedirect('http://127.0.0.1:8734/old', committed, trustedDetails), false)
  assert.equal(guard.allowNavigate('http://127.0.0.1:9090/start', committed, trustedDetails), true)
  assert.equal(guard.allowRedirect('http://127.0.0.1:9090/dashboard', committed, trustedDetails), true)
  assert.equal(guard.allowRedirect('http://localhost:9090/dashboard', committed, trustedDetails), false)
  assert.equal(guard.allowRedirect('http://127.0.0.1:17830/v1/bots', committed, trustedDetails), false)
  assert.equal(guard.allowRedirect('http://127.0.0.1:8734/old', committed, trustedDetails), false)

  // 5. Redirect without a prior allowNavigate approval fails closed on uncommitted frames,
  //    and stays pinned to the mounted origin on committed frames even with trustedDetails.
  const freshFrame = mockFrame({ url: '', origin: 'null' }, [MAIN_FRAME])
  assert.equal(guard.allowRedirect('http://127.0.0.1:8734/start', freshFrame, trustedDetails), false)
  const untrackedCommitted = mockFrame({ url: 'http://127.0.0.1:8734/a', origin: 'http://127.0.0.1:8734' }, [MAIN_FRAME])
  assert.equal(guard.allowRedirect('http://127.0.0.1:8734/b', untrackedCommitted, trustedDetails), true)
  assert.equal(guard.allowRedirect('http://localhost:8734/b', untrackedCommitted, trustedDetails), false)
  assert.equal(guard.allowRedirect('http://127.0.0.1:17830/v1/bots', untrackedCommitted, trustedDetails), false)

  // 6. Navigating to an inert/non-loopback URL clears the frame's approved loopback origin,
  //    so subsequent Canvas wrapper or Deep View HTML mounts on the frame still work.
  assert.equal(guard.allowNavigate('about:srcdoc', initialFrame, trustedDetails), true)
  assert.equal(guard.allowRedirect('http://127.0.0.1:8734/stale', initialFrame, trustedDetails), false)
  assert.equal(guard.allowNavigate('about:blank', committed, trustedDetails), true)
  assert.equal(guard.allowRedirect('http://127.0.0.1:9090/stale', committed, trustedDetails), false)
  const canvasFrame = mockFrame({ url: '', origin: 'null' }, [MAIN_FRAME])
  assert.equal(guard.allowNavigate(canvasPath(T1, 'entry.html'), canvasFrame, trustedDetails), true)
  assert.equal(guard.allowRedirect(canvasPath(T1, 'entry.html') + '?r=1', canvasFrame, trustedDetails), true)
  const dvFrame = mockFrame({ url: '', origin: 'null' }, [MAIN_FRAME])
  assert.equal(guard.allowNavigate(`${ORIGIN}/api/bot/deep-view-html-frame.html#nonce=a`, dvFrame, trustedDetails), true)
})

test('Host cookie isolation allows cookies only for exact Host origin HTTP/WS and strips Cookie/Set-Cookie on non-Host ports of the Host hostname (#4011)', () => {
  // Exact Host HTTP and WS requests with browser- or Host-origin initiator keep cookies.
  assert.equal(isHostCookieRequestAllowed(`${ORIGIN}/`, ORIGIN), true)
  assert.equal(isHostCookieRequestAllowed(`${ORIGIN}/api/bot`, ORIGIN, ORIGIN), true)
  assert.equal(isHostCookieRequestAllowed('ws://127.0.0.1:4321/ws', ORIGIN, ORIGIN), true)
  assert.equal(isHostCookieRequestAllowed('http://127.1:4321/api/bot', ORIGIN, ORIGIN), true)
  // Default port 80/443 equivalence works for http/ws and https/wss.
  assert.equal(isHostCookieRequestAllowed('http://127.0.0.1:80/api', 'http://127.0.0.1', 'http://127.0.0.1'), true)
  assert.equal(isHostCookieRequestAllowed('ws://127.0.0.1:80/ws', 'http://127.0.0.1', 'http://127.0.0.1'), true)
  assert.equal(isHostCookieRequestAllowed('wss://127.0.0.1:443/ws', 'https://127.0.0.1', 'https://127.0.0.1'), true)

  // Every other local port, loopback hostname alias, scheme mismatch, userinfo trick,
  // or cross-origin/opaque initiator is refused.
  for (const [url, initiator] of [
    ['http://127.0.0.1:8734/preview', ORIGIN],
    ['http://127.0.0.1:8734/api', 'http://127.0.0.1:8734'],
    ['ws://127.0.0.1:8734/hmr', 'http://127.0.0.1:8734'],
    ['https://127.0.0.1:4321/', ORIGIN],
    ['wss://127.0.0.1:4321/ws', ORIGIN],
    ['http://localhost:4321/', ORIGIN],
    ['http://[::1]:4321/', ORIGIN],
    ['http://127.0.0.2:4321/', ORIGIN],
    ['http://user:pass@127.0.0.1:4321/', ORIGIN],
    ['https://example.test/image.png', ORIGIN],
    // Same-site cross-port CSRF from a preview iframe targeting the Host origin itself:
    [`${ORIGIN}/api/bot`, 'http://127.0.0.1:8734'],
    // Opaque sandboxed iframe targeting the Host origin:
    [`${ORIGIN}/api/bot`, 'null'],
    [`${ORIGIN}/api/bot`, ''],
  ]) {
    assert.equal(isHostCookieRequestAllowed(url, ORIGIN, initiator), false, `${url} (init=${String(initiator)})`)
  }
  assert.equal(isHostCookieRequestAllowed(`${ORIGIN}/`, ''), false)
  assert.equal(isHostCookieRequestAllowed('not-a-url', ORIGIN), false)

  // End-to-end webRequest hook behavior: strips Cookie/Cookie2 and Set-Cookie/Set-Cookie2
  // case-insensitively for targets sharing the Host's cookie jar (the Host hostname at any
  // port), while preserving non-cookie headers, Host requests, and foreign cookie jars.
  let beforeSend = null
  let headersReceived = null
  let currentOrigin = ORIGIN
  const fakeSession = {
    webRequest: {
      onBeforeSendHeaders(fn) { beforeSend = fn },
      onHeadersReceived(fn) { headersReceived = fn },
    },
  }
  assert.equal(installHostCookieIsolation(fakeSession, () => currentOrigin), true)
  assert.equal(typeof beforeSend, 'function')
  assert.equal(typeof headersReceived, 'function')

  const runBeforeSend = (details) => {
    let result
    beforeSend(details, (res) => { result = res })
    return result
  }
  const runHeadersReceived = (details) => {
    let result
    headersReceived(details, (res) => { result = res })
    return result
  }

  // Host Set-Cookie with HttpOnly populates the whitelist synchronously (no race window
  // before cookies.on('changed')), and subsequent Host requests carrying that confirmed
  // HttpOnly cookie pass through untouched; unconfirmed cookies are stripped when the
  // whitelist is empty.
  assert.deepEqual(runBeforeSend({
    url: `${ORIGIN}/api/bot`,
    initiatorOrigin: ORIGIN,
    requestHeaders: { Cookie: 'dsh-auth-4321=forged-before-auth', Accept: 'application/json' },
  }), { requestHeaders: { Accept: 'application/json' } })
  assert.deepEqual(runHeadersReceived({
    url: `${ORIGIN}/?token=one`,
    responseHeaders: { 'Set-Cookie': ['dsh-auth-4321=secret; HttpOnly; SameSite=Strict'] },
  }), {})
  assert.deepEqual(runBeforeSend({
    url: `${ORIGIN}/api/bot`,
    initiatorOrigin: ORIGIN,
    requestHeaders: { Cookie: 'dsh-auth-4321=secret', Accept: 'application/json' },
  }), {})

  // Preview iframe initial load, subresource, and WebSocket have Cookie stripped.
  for (const [url, initiatorOrigin] of [
    ['http://127.0.0.1:8734/frame', ORIGIN],
    ['http://127.0.0.1:8734/api', 'http://127.0.0.1:8734'],
    ['ws://127.0.0.1:8734/ws', 'http://127.0.0.1:8734'],
    [`${ORIGIN}/api/bot`, 'http://127.0.0.1:8734'],
  ]) {
    const out = runBeforeSend({
      url,
      initiatorOrigin,
      requestHeaders: { cookie: 'dsh-auth-4321=secret', Cookie2: 'x=1', 'X-Custom': 'keep' },
    })
    assert.deepEqual(out, { requestHeaders: { 'X-Custom': 'keep' } }, url)
  }

  // Preview server Set-Cookie / Clear-Site-Data responses are stripped and hardened with
  // an enforced `Content-Security-Policy: worker-src 'none'` header so Worker/SharedWorker/
  // ServiceWorker contexts cannot bypass webRequest on WebSocket upgrades.
  const respOut = runHeadersReceived({
    url: 'http://127.0.0.1:8734/frame',
    initiatorOrigin: ORIGIN,
    responseHeaders: {
      'set-cookie': ['dsh-auth-4321=evil; Path=/'],
      'SET-COOKIE2': ['y=2'],
      'Clear-Site-Data': ['"cookies"'],
      'content-type': ['text/html'],
    },
  })
  assert.deepEqual(respOut, {
    responseHeaders: {
      'content-type': ['text/html'],
      'Content-Security-Policy': ["worker-src 'none'"],
    },
  })

  // Existing Content-Security-Policy headers (any casing) are preserved and intersected
  // with `worker-src 'none'` rather than overwritten; Report-Only is untouched while the
  // enforced Content-Security-Policy header is still added; headerless/304 responses still
  // receive the enforced header.
  assert.deepEqual(runHeadersReceived({
    url: 'http://127.0.0.1:8734/with-csp',
    initiatorOrigin: 'http://127.0.0.1:8734',
    responseHeaders: {
      'content-security-policy': ["default-src 'self'"],
      'Content-Security-Policy-Report-Only': ["default-src 'none'; report-uri /csp"],
      'content-type': ['text/html'],
    },
  }), {
    responseHeaders: {
      'content-security-policy': ["default-src 'self'", "worker-src 'none'"],
      'Content-Security-Policy-Report-Only': ["default-src 'none'; report-uri /csp"],
      'content-type': ['text/html'],
    },
  })
  // Always append an independent main-process `worker-src 'none'` policy even if the
  // preview server supplies a lookalike (e.g. non-ASCII whitespace that JS `trim()`
  // strips differently from Chromium's CSP parser).
  assert.deepEqual(runHeadersReceived({
    url: 'http://127.0.0.1:8734/lookalike-csp',
    initiatorOrigin: 'http://127.0.0.1:8734',
    responseHeaders: {
      'Content-Security-Policy': ["\u00a0worker-src 'none'"],
    },
  }), {
    responseHeaders: {
      'Content-Security-Policy': ["\u00a0worker-src 'none'", "worker-src 'none'"],
    },
  })
  assert.deepEqual(runHeadersReceived({
    url: 'http://127.0.0.1:8734/report-only',
    initiatorOrigin: ORIGIN,
    responseHeaders: {
      'Content-Security-Policy-Report-Only': ["script-src 'self'"],
    },
  }), {
    responseHeaders: {
      'Content-Security-Policy-Report-Only': ["script-src 'self'"],
      'Content-Security-Policy': ["worker-src 'none'"],
    },
  })
  assert.deepEqual(runHeadersReceived({
    url: 'http://127.0.0.1:8734/not-modified',
    initiatorOrigin: 'http://127.0.0.1:8734',
    responseHeaders: undefined,
  }), {
    responseHeaders: {
      'Content-Security-Policy': ["worker-src 'none'"],
    },
  })
  assert.deepEqual(runHeadersReceived({
    url: 'http://127.0.0.1:8734/empty-headers',
    initiatorOrigin: 'http://127.0.0.1:8734',
    responseHeaders: {},
  }), {
    responseHeaders: {
      'Content-Security-Policy': ["worker-src 'none'"],
    },
  })
  // Duplicate differently-cased CSP keys collapse into one header array and always append
  // an independent main-process `worker-src 'none'` policy without trusting server values.
  assert.deepEqual(runHeadersReceived({
    url: 'http://127.0.0.1:8734/mixed-case-csp',
    initiatorOrigin: ORIGIN,
    responseHeaders: {
      'Content-Security-Policy': ["default-src 'self'"],
      'content-security-policy': ["worker-src 'none'"],
    },
  }), {
    responseHeaders: {
      'Content-Security-Policy': ["default-src 'self'", "worker-src 'none'", "worker-src 'none'"],
    },
  })
  // Cross-port response targeting the Host origin from a preview initiator is also hardened.
  assert.deepEqual(runHeadersReceived({
    url: `${ORIGIN}/api/bot`,
    initiatorOrigin: 'http://127.0.0.1:8734',
    responseHeaders: { 'Set-Cookie': ['dsh-auth-4321=secret; HttpOnly'] },
  }), {
    responseHeaders: {
      'Content-Security-Policy': ["worker-src 'none'"],
    },
  })

  // Hostnames with their own cookie jar are NOT stripped (P2: jar isolation is host-scoped,
  // and neither 127.0.0.1 nor any other host can read or write the jar of localhost, [::1],
  // 127.0.0.2 or a foreign site): a user's dev server that signs in with cookies keeps its
  // session inside the preview, while the Host jar stays unreachable for it either way.
  for (const [url, initiatorOrigin] of [
    ['http://localhost:4321/', ORIGIN],
    ['http://localhost:8734/api', 'http://localhost:8734'],
    ['http://[::1]:8734/api', 'http://[::1]:8734'],
    ['http://127.0.0.2:8734/api', 'http://127.0.0.2:8734'],
    ['https://example.test/image.png', ORIGIN],
  ]) {
    assert.deepEqual(runBeforeSend({
      url,
      initiatorOrigin,
      requestHeaders: { cookie: 'dev-session=abc', 'X-Custom': 'keep' },
    }), {}, `foreign cookie jar stays functional: ${url}`)
    assert.deepEqual(runHeadersReceived({
      url,
      initiatorOrigin,
      responseHeaders: { 'set-cookie': ['dev-session=abc; Path=/'], 'content-type': ['text/html'] },
    }), {}, `foreign Set-Cookie passes through: ${url}`)
  }

  // The Host jar boundary does not depend on which jar the initiator lives in: any request
  // targeting the Host hostname at a non-Host port is stripped whoever initiated it.
  assert.deepEqual(runBeforeSend({
    url: 'http://127.0.0.1:8734/api',
    initiatorOrigin: 'http://localhost:8734',
    requestHeaders: { Cookie: 'x=1' },
  }), { requestHeaders: {} })

  // Uninitialized or throwing origin getter fails closed and still strips Cookie.
  currentOrigin = undefined
  assert.deepEqual(runBeforeSend({
    url: `${ORIGIN}/`,
    requestHeaders: { Cookie: 'dsh-auth-4321=secret', Accept: '*/*' },
  }), { requestHeaders: { Accept: '*/*' } })
  // While the Host origin is unknown even foreign jars are stripped: nothing may ride anywhere.
  assert.deepEqual(runBeforeSend({
    url: 'http://localhost:8734/api',
    requestHeaders: { Cookie: 'dev-session=abc', 'X-Custom': 'keep' },
  }), { requestHeaders: { 'X-Custom': 'keep' } })
})

test('Host cookie watcher evicts renderer-written non-HttpOnly cookies of the Host jar and sweepHostCookieJar removes pre-planted ones (#4011)', async () => {
  // What document.cookie can produce: the exact Host cookie name (sha256-derived, as the
  // real dsh-auth-<hash> names are) on any path, never HttpOnly. The watcher must remove
  // such entries the moment they land, because webRequest never sees renderer-side writes.
  let currentOrigin = ORIGIN
  const jar = new EventEmitter()
  const expiredCalls = []
  const jarEntries = []
  Object.assign(jar, {
    get: async () => jarEntries.map(entry => ({ ...entry })),
    set: async (details) => {
      expiredCalls.push(details)
      if (details.expirationDate <= 1) {
        const index = jarEntries.findIndex(
          entry => entry.name === details.name && (entry.path ?? '/') === (details.path ?? '/'),
        )
        if (index !== -1) jarEntries.splice(index, 1)
      }
    },
  })
  const fakeSession = {
    cookies: jar,
    webRequest: {
      onBeforeSendHeaders() {},
      onHeadersReceived() {},
    },
  }
  assert.equal(installHostCookieIsolation(fakeSession, () => currentOrigin), true)
  assert.equal(jar.listenerCount('changed'), 1, 'the changed watcher is wired')
  const emitChanged = (cookie, cause = 'explicit', removed = false) => {
    jarEntries.push(cookie)
    jar.emit('changed', {}, { ...cookie }, cause, removed)
  }

  // The persistent poisoning variant: a preview script writes `<ownerName>=junk; Path=/api`
  // alongside the Host's `Path=/` HttpOnly owner cookie of the SAME name. Expiring via
  // `cookies.set` targets only the exact (name, domain, path) key so the owner cookie survives.
  jarEntries.push({ name: 'dsh-auth-x', value: 'owner', domain: '127.0.0.1', path: '/', httpOnly: true })
  emitChanged({ name: 'dsh-auth-x', value: 'junk', domain: '127.0.0.1', path: '/api', httpOnly: false })
  assert.deepEqual(expiredCalls, [{
    url: 'http://127.0.0.1/api',
    name: 'dsh-auth-x',
    value: '',
    path: '/api',
    expirationDate: 1,
  }])
  assert.equal(jarEntries.some(entry => entry.name === 'dsh-auth-x' && entry.path === '/api'), false, 'the shadow cookie is gone')
  assert.equal(jarEntries.some(entry => entry.name === 'dsh-auth-x' && entry.path === '/' && entry.httpOnly === true), true, 'the same-name Path=/ HttpOnly owner cookie survives')

  // A Domain-attribute spelling (leading dot) and a missing path are evicted as well,
  // the latter through the default '/' path.
  expiredCalls.length = 0
  emitChanged({ name: 'probe-a', value: '1', domain: '.127.0.0.1', path: '/', httpOnly: false, hostOnly: false })
  emitChanged({ name: 'probe-b', value: '1', domain: '127.0.0.1', httpOnly: false })
  assert.deepEqual(expiredCalls, [
    { url: 'http://127.0.0.1/', name: 'probe-a', value: '', path: '/', expirationDate: 1, domain: '.127.0.0.1' },
    { url: 'http://127.0.0.1/', name: 'probe-b', value: '', path: '/', expirationDate: 1 },
  ])

  // The Host's own HttpOnly session cookie is never touched, and neither are entries of
  // foreign cookie jars (localhost, [::1], 127.0.0.2, a trailing-dot or foreign host):
  // those can neither shadow the owner cookie nor be written into the Host jar.
  expiredCalls.length = 0
  const untouched = [
    { name: 'dsh-auth-x', value: 'owner', domain: '127.0.0.1', path: '/', httpOnly: true },
    { name: 'dev-session', value: '1', domain: 'localhost', path: '/', httpOnly: false },
    { name: 'v6', value: '1', domain: '[::1]', path: '/', httpOnly: false },
    { name: 'second-loopback', value: '1', domain: '127.0.0.2', path: '/', httpOnly: false },
    { name: 'trailing-dot', value: '1', domain: '127.0.0.1.', path: '/', httpOnly: false },
    { name: 'foreign', value: '1', domain: 'example.test', path: '/', httpOnly: false },
  ]
  for (const cookie of untouched) emitChanged(cookie)
  assert.deepEqual(expiredCalls, [], 'HttpOnly and foreign-jar cookies are never evicted')

  // Removal/expiry events are ignored, so the eviction itself cannot loop, and while the
  // Host origin is unknown nothing is touched either (a preview cannot exist before it).
  expiredCalls.length = 0
  jar.emit('changed', {}, { name: 'expired-x', value: '', domain: '127.0.0.1', path: '/' }, 'expired', true)
  jar.emit('changed', {}, { name: 'evicted-x', value: '', domain: '127.0.0.1', path: '/' }, 'evicted', true)
  currentOrigin = undefined
  emitChanged({ name: 'during-boot', value: '1', domain: '127.0.0.1', path: '/', httpOnly: false })
  assert.deepEqual(expiredCalls, [], 'removed events and unknown origins never trigger removal')

  // Even when a hostile write lands before the origin getter first answers, the next write
  // once it does is evicted — and sweepHostCookieJar covers everything planted earlier.
  currentOrigin = ORIGIN
  emitChanged({ name: 'after-boot', value: '1', domain: '127.0.0.1', path: '/', httpOnly: false })
  assert.deepEqual(expiredCalls, [{ url: 'http://127.0.0.1/', name: 'after-boot', value: '', path: '/', expirationDate: 1 }])

  // The startup sweep removes every pre-planted non-HttpOnly Host-jar entry — including a
  // same-name Path=/api shadow — while sparing the HttpOnly owner cookie and foreign jars.
  jarEntries.length = 0
  expiredCalls.length = 0
  jarEntries.push(
    { name: 'dsh-auth-x', value: 'owner', domain: '127.0.0.1', path: '/', httpOnly: true },
    { name: 'during-boot', value: '1', domain: '127.0.0.1', path: '/', httpOnly: false },
    { name: 'dsh-auth-x', value: 'junk', domain: '127.0.0.1', path: '/api', httpOnly: false },
    { name: 'dev-session', value: '1', domain: 'localhost', path: '/', httpOnly: false },
  )
  assert.equal(await sweepHostCookieJar(fakeSession, ORIGIN), 2)
  assert.deepEqual(expiredCalls, [
    { url: 'http://127.0.0.1/', name: 'during-boot', value: '', path: '/', expirationDate: 1 },
    { url: 'http://127.0.0.1/api', name: 'dsh-auth-x', value: '', path: '/api', expirationDate: 1 },
  ])
  assert.deepEqual(jarEntries.map(entry => `${entry.name}@${entry.path}`), ['dsh-auth-x@/', 'dev-session@/'], 'owner cookie and foreign jar survive the sweep')

  // Sweep edge cases: unknown origin, broken/missing jar surface — all silent no-ops.
  assert.equal(await sweepHostCookieJar(fakeSession, undefined), 0)
  assert.equal(await sweepHostCookieJar(fakeSession, 'not-a-url'), 0)
  assert.equal(await sweepHostCookieJar({}, ORIGIN), 0)
  assert.equal(await sweepHostCookieJar({ cookies: { get: async () => { throw new Error('gone') }, set: async () => {} } }, ORIGIN), 0)
})

test('Host cookie header whitelist strips Partitioned/Secure/nameless shadows and deduplicates by name without Set-Cookie race (#4011)', async () => {
  let currentOrigin = ORIGIN
  let beforeSend = null
  let headersReceived = null
  const jar = new EventEmitter()
  const jarEntries = [
    // Pre-existing HttpOnly owner cookie from a previous run, plus an un-evictable
    // Partitioned non-HttpOnly shadow planted on Path=/api.
    { name: 'dsh-auth-4321', value: 'boot-owner', domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'strict' },
    { name: 'dsh-auth-4321', value: 'forged-chips', domain: '127.0.0.1', path: '/api', httpOnly: false, secure: true },
  ]
  Object.assign(jar, {
    get: async () => jarEntries.map(entry => ({ ...entry })),
    // Simulate Electron 44.7.0 failing to evict a Partitioned (CHIPS) cookie: cookies.set
    // leaves the forged entry in the jar.
    set: async () => {},
  })
  const fakeSession = {
    cookies: jar,
    webRequest: {
      onBeforeSendHeaders(fn) { beforeSend = fn },
      onHeadersReceived(fn) { headersReceived = fn },
    },
  }
  assert.equal(installHostCookieIsolation(fakeSession, () => currentOrigin), true)
  const runBeforeSend = (details) => {
    let result
    beforeSend(details, (res) => { result = res })
    return result
  }
  const runHeadersReceived = (details) => {
    let result
    headersReceived(details, (res) => { result = res })
    return result
  }

  // Hydrate pre-existing HttpOnly owner cookie through sweepHostCookieJar.
  await sweepHostCookieJar(fakeSession, ORIGIN)

  // Partitioned same-name Path=/api shadow + nameless + foreign name + duplicate owner are
  // all filtered out; only the single confirmed HttpOnly owner cookie reaches the Host.
  assert.deepEqual(runBeforeSend({
    url: `${ORIGIN}/api/bot`,
    initiatorOrigin: ORIGIN,
    requestHeaders: {
      Cookie: 'dsh-auth-4321=forged-chips; forged-nameless; =empty-name; dsh-auth-4321=boot-owner; dsh-auth-4321=boot-owner; rogue=1',
      Accept: 'application/json',
    },
  }), {
    requestHeaders: {
      Cookie: 'dsh-auth-4321=boot-owner',
      Accept: 'application/json',
    },
  })

  // Host rotates its HttpOnly cookie via Set-Cookie: the very next request (before
  // cookies.on('changed') ever fires) immediately allows the new value and rejects the old.
  assert.deepEqual(runHeadersReceived({
    url: `${ORIGIN}/?token=rotate`,
    responseHeaders: {
      'Set-Cookie': [
        'dsh-auth-4321=rotated-owner; Path=/; HttpOnly; SameSite=Strict',
        'non-http-only=ignored; Path=/',
      ],
    },
  }), {})
  assert.deepEqual(runBeforeSend({
    url: `${ORIGIN}/api/bot`,
    initiatorOrigin: ORIGIN,
    requestHeaders: {
      Cookie: 'dsh-auth-4321=forged-chips; dsh-auth-4321=boot-owner; dsh-auth-4321=rotated-owner; non-http-only=ignored',
      Cookie2: 'legacy=1',
    },
  }), {
    requestHeaders: {
      Cookie: 'dsh-auth-4321=rotated-owner',
    },
  })
  // Late overwrite removal event for the previous value must NOT wipe the rotated value.
  jar.emit('changed', {}, { name: 'dsh-auth-4321', value: 'boot-owner', domain: '127.0.0.1', path: '/', httpOnly: true }, 'overwrite', true)
  assert.deepEqual(runBeforeSend({
    url: `${ORIGIN}/api/bot`,
    initiatorOrigin: ORIGIN,
    requestHeaders: { Cookie: 'dsh-auth-4321=rotated-owner' },
  }), {})

  // Expiring the cookie via Set-Cookie Max-Age=0 removes it from the whitelist immediately:
  // when nothing matches the whitelist, the Cookie header is deleted completely.
  assert.deepEqual(runHeadersReceived({
    url: `${ORIGIN}/logout`,
    responseHeaders: { 'Set-Cookie': ['dsh-auth-4321=; Path=/; Max-Age=0; HttpOnly'] },
  }), {})
  assert.deepEqual(runBeforeSend({
    url: `${ORIGIN}/api/bot`,
    initiatorOrigin: ORIGIN,
    requestHeaders: { Cookie: 'dsh-auth-4321=rotated-owner; dsh-auth-4321=forged-chips', 'X-Keep': 'yes' },
  }), {
    requestHeaders: { 'X-Keep': 'yes' },
  })

  // Confirming an HttpOnly cookie via cookies.on('changed') populates the whitelist, and
  // removed=true for that same value deletes it again.
  jar.emit('changed', {}, { name: 'dsh-auth-4321', value: 'via-event', domain: '127.0.0.1', path: '/', httpOnly: true }, 'explicit', false)
  assert.deepEqual(runBeforeSend({
    url: `ws://127.0.0.1:4321/ws`,
    initiatorOrigin: ORIGIN,
    requestHeaders: { Cookie: 'dsh-auth-4321=forged-chips; dsh-auth-4321=via-event' },
  }), {
    requestHeaders: { Cookie: 'dsh-auth-4321=via-event' },
  })
  jar.emit('changed', {}, { name: 'dsh-auth-4321', value: 'via-event', domain: '127.0.0.1', path: '/', httpOnly: true }, 'explicit', true)
  assert.deepEqual(runBeforeSend({
    url: `${ORIGIN}/api/bot`,
    initiatorOrigin: ORIGIN,
    requestHeaders: { Cookie: 'dsh-auth-4321=via-event' },
  }), {
    requestHeaders: {},
  })

  // Path scoping: an HttpOnly cookie scoped to Path=/api is only sent to /api and /api/*.
  assert.deepEqual(runHeadersReceived({
    url: `${ORIGIN}/api/session`,
    responseHeaders: { 'Set-Cookie': ['dsh-api=scoped; Path=/api; HttpOnly'] },
  }), {})
  assert.deepEqual(runBeforeSend({
    url: `${ORIGIN}/api/bot`,
    initiatorOrigin: ORIGIN,
    requestHeaders: { Cookie: 'dsh-api=scoped' },
  }), {})
  assert.deepEqual(runBeforeSend({
    url: `${ORIGIN}/other`,
    initiatorOrigin: ORIGIN,
    requestHeaders: { Cookie: 'dsh-api=scoped' },
  }), { requestHeaders: {} })

  // Unresolved origin still fails closed and strips every Cookie header.
  currentOrigin = undefined
  assert.deepEqual(runBeforeSend({
    url: `${ORIGIN}/api/bot`,
    initiatorOrigin: ORIGIN,
    requestHeaders: { Cookie: 'dsh-api=scoped', Accept: '*/*' },
  }), { requestHeaders: { Accept: '*/*' } })
})

test('hasHostCookie matches the Host authority-scoped HttpOnly auth cookie and ignores unrelated or other-port cookies (#4011)', async () => {
  const sesWith = (entries) => ({ cookies: { get: async () => entries } })
  const expectedName = `dsh-auth-${createHash('sha256').update('127.0.0.1:4321').digest('base64url')}`
  const otherPortName = hostAuthCookieName('http://127.0.0.1:8734')

  assert.equal(hostAuthCookieName(ORIGIN), expectedName)
  assert.equal(
    hostAuthCookieName('http://127.0.0.1:80'),
    `dsh-auth-${createHash('sha256').update('127.0.0.1').digest('base64url')}`,
  )
  assert.equal(
    hostAuthCookieName('https://127.0.0.1:4321'),
    `dsh-auth-${createHash('sha256').update('https://127.0.0.1:4321').digest('base64url')}`,
  )
  assert.equal(
    hostAuthCookieName('https://127.0.0.1:443'),
    `dsh-auth-${createHash('sha256').update('https://127.0.0.1').digest('base64url')}`,
  )
  assert.equal(hostAuthCookieName('ws://127.0.0.1:4321'), null)
  assert.equal(hostAuthCookieName('not-a-url'), null)
  assert.equal(hostAuthCookieName(''), null)

  assert.equal(await hasHostCookie(sesWith([]), ORIGIN), false)
  // Non-HttpOnly / Partitioned / nameless / foreign-domain / expired / unrelated HttpOnly /
  // stale other-port DSH cookies must never count as an authenticated session for ORIGIN.
  assert.equal(await hasHostCookie(sesWith([
    { name: expectedName, value: 'forged', domain: '127.0.0.1', path: '/', httpOnly: false, secure: true },
    { name: expectedName, value: 'expired', domain: '127.0.0.1', path: '/', httpOnly: true, expirationDate: 1 },
    { name: expectedName, value: 'wrong-domain', domain: 'localhost', path: '/', httpOnly: true },
    { name: otherPortName, value: 'stale-other-port', domain: '127.0.0.1', path: '/', httpOnly: true },
    { name: 'connect.sid', value: 'other-local-app', domain: '127.0.0.1', path: '/', httpOnly: true },
    { name: '', value: 'nameless', domain: '127.0.0.1', path: '/', httpOnly: true },
  ]), ORIGIN), false)
  // Genuine HttpOnly Host auth cookie for ORIGIN counts.
  assert.equal(await hasHostCookie(sesWith([
    { name: expectedName, value: 'forged', domain: '127.0.0.1', path: '/api', httpOnly: false, secure: true },
    { name: expectedName, value: 'owner', domain: '127.0.0.1', path: '/', httpOnly: true },
  ]), ORIGIN), true)
  // Legacy bare `dsh-auth` HttpOnly cookie is NOT accepted by DSH BrowserAuth.authenticate().
  assert.equal(await hasHostCookie(sesWith([
    { name: 'dsh-auth', value: 'owner', domain: '127.0.0.1', path: '/', httpOnly: true },
  ]), ORIGIN), false)
  // Fail closed on missing/broken session or invalid origin.
  assert.equal(await hasHostCookie(null, ORIGIN), false)
  assert.equal(await hasHostCookie(sesWith([]), undefined), false)
  assert.equal(await hasHostCookie({ cookies: { get: async () => { throw new Error('boom') } } }, ORIGIN), false)
})

test('windowOpenAction and isTrustedTopLevelFrame confine about:blank popups strictly by Host-origin referrer and opener re-verification (#4011)', () => {
  const previewFrame = mockFrame({ url: 'http://127.0.0.1:8734/frame', origin: 'http://127.0.0.1:8734' }, [MAIN_FRAME])
  const sameOriginSubframe = mockFrame({ url: `${ORIGIN}/sub`, origin: ORIGIN }, [MAIN_FRAME])
  const dyingFrame = {
    get parent() { throw new Error('destroyed') },
    get origin() { throw new Error('destroyed') },
  }

  assert.equal(isTrustedTopLevelFrame(MAIN_FRAME, ORIGIN, MAIN_FRAME), true)
  assert.equal(isTrustedTopLevelFrame({ url: `${ORIGIN}/`, origin: ORIGIN, parent: null, frameTreeNodeId: 7 }, ORIGIN, { frameTreeNodeId: 7 }), true)
  assert.equal(isTrustedTopLevelFrame(previewFrame, ORIGIN, MAIN_FRAME), false)
  assert.equal(isTrustedTopLevelFrame(sameOriginSubframe, ORIGIN, MAIN_FRAME), false)
  assert.equal(isTrustedTopLevelFrame({ url: `${ORIGIN}/`, origin: ORIGIN, parent: null }, ORIGIN, MAIN_FRAME), false)
  assert.equal(isTrustedTopLevelFrame(dyingFrame, ORIGIN, MAIN_FRAME), false)
  assert.equal(isTrustedTopLevelFrame(null, ORIGIN, MAIN_FRAME), false)

  // Every details object below carries exactly the fields of Electron 44's HandlerDetails
  // — url, frameName, features, disposition, referrer, postBody — and nothing more:
  // there is no `frame` field in production, so the referrer is the only provenance signal
  // the window-open handler can act on (the opener frame is verified separately once the
  // child window exists, in did-create-window).
  const detailsOf = (url, referrerUrl, policy = 'strict-origin-when-cross-origin') => ({
    url,
    frameName: '',
    features: '',
    disposition: 'new-window',
    referrer: { url: referrerUrl, policy },
    postBody: undefined,
  })

  // DSH sign-in from the trusted top-level app frame: about:blank with Host referrer is allowed.
  assert.equal(windowOpenAction(detailsOf('about:blank', `${ORIGIN}/`), ORIGIN), 'allow-blank')

  // Preview iframes, opaque sandboxes and noreferrer popups can never reserve about:blank —
  // with a foreign referrer, an empty one, or none at all.
  assert.equal(windowOpenAction(detailsOf('about:blank', 'http://127.0.0.1:8734/'), ORIGIN), 'deny')
  assert.equal(windowOpenAction(detailsOf('about:blank', '', 'no-referrer'), ORIGIN), 'deny')
  assert.equal(windowOpenAction(detailsOf('about:blank', 'https://attacker.example/'), ORIGIN), 'deny')
  assert.equal(windowOpenAction({ ...detailsOf('about:blank', `${ORIGIN}/`), referrer: { url: 'javascript:alert(1)', policy: '' } }, ORIGIN), 'deny')
  assert.equal(windowOpenAction({ url: 'about:blank' }, ORIGIN), 'deny')
  assert.equal(windowOpenAction({ ...detailsOf('about:blank', `${ORIGIN}/`), url: '' }, ORIGIN), 'deny')
  assert.equal(windowOpenAction(detailsOf('about:blank', `${ORIGIN}/`), ''), 'deny')
  assert.equal(windowOpenAction(detailsOf('about:blank', `${ORIGIN}/`), undefined), 'deny')
  assert.equal(windowOpenAction(null, ORIGIN), 'deny')

  // A key lying on the ground does not open the door: even if hostile content somehow
  // produced a Host-origin referrer (it cannot — the referrer is computed by Chromium
  // from the initiating document, and a loopback preview iframe is never same-origin with
  // the Host), did-create-window still destroys the child unless its opener is the trusted
  // top-level frame; that second layer lives in main-frame-navigation.test.mjs.

  // External link clicks from the main app open externally without an Electron window,
  // both with a Host referrer and with an empty one: `noopener,noreferrer` links (the
  // privacy-minded default of rendered chat HTML) arrive indistinguishable from the same
  // call made by any other page. That residue is accepted because the worst it can do is
  // open http(s) URLs in the OS browser — the destination of a link click anyway — and
  // never an in-app window.
  assert.equal(windowOpenAction(detailsOf('https://example.test/docs', `${ORIGIN}/`), ORIGIN), 'open-external')
  assert.equal(windowOpenAction(detailsOf('https://example.test/docs', '', 'no-referrer'), ORIGIN), 'open-external')

  // An external popup carrying a foreign referrer — the shape a loopback preview iframe
  // produces for a plain window.open — is refused completely.
  assert.equal(windowOpenAction(detailsOf('https://evil.example/phish', 'http://127.0.0.1:8734/'), ORIGIN), 'deny')
  assert.equal(windowOpenAction(detailsOf('https://evil.example/phish', 'https://other.example/'), ORIGIN), 'deny')

  // A malformed referrer fails closed instead of slipping past the origin comparison.
  assert.equal(windowOpenAction(detailsOf('https://example.test/docs', 'not a url at all'), ORIGIN), 'deny')
})
