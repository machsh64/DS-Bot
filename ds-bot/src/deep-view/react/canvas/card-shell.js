// The document around a page card. A frame's own policy cannot stop the frame from going to
// another address, and a script could put data in that address; the policy of the page around
// it can. DSH's own page has none, so every card brings this one: it holds the card's document
// in a second sandboxed frame, lets that frame load nothing else, and passes messages through.
//
// The card is written into the shell (`srcdoc`). An address of its own would not load: the
// shell is no origin, so the browser sends no sign-in along with what it asks for.
import { INLINE_SELF_CONTAINED_CSP } from './bootstrap.js'
import { CANVAS_FRAME_LOAD_EVENT, CANVAS_THEME_EVENT } from './capture.js'

export const HTML_SHELL_PATH = '/api/bot/deep-view-html-frame.html'

const STYLE = 'html,body{margin:0;height:100%;overflow:hidden;background:transparent}iframe{display:block;width:100%;height:100%;border:0}'
const THEME_EVENTS = [CANVAS_THEME_EVENT, 'dv-view-theme']

// Runs in the card. `#name` in a srcdoc document means the page around it, so a link within the
// card would leave the card. Once the page is done with a click, the link gets the card's own
// address for as long as the browser takes to follow it, or not to if the page cancelled it.
function followCardLinks() {
  const stay = (event) => {
    if (event.defaultPrevented) return
    const link = event.composedPath().find(node => node.matches?.('a,area'))
    const name = link?.hasAttribute('href') ? 'href' : 'xlink:href'
    const written = link?.getAttribute(name)
    if (!written?.trim().startsWith('#')) return
    const own = 'about:srcdoc' + written.trim()
    link.setAttribute(name, own)
    // The page can still read what it wrote.
    link.getAttribute = key => key === name ? written : Element.prototype.getAttribute.call(link, key)
    setTimeout(() => {
      delete link.getAttribute
      if (link.getAttribute(name) === own) link.setAttribute(name, written)
    })
  }
  addEventListener('click', (event) => {
    // A click the page stops does not reach the listener below.
    for (const name of ['stopPropagation', 'stopImmediatePropagation']) {
      event[name] = () => {
        Event.prototype[name].call(event)
        stay(event)
      }
    }
  }, true)
  addEventListener('click', stay)
}
export const CARD_LINKS = `(${followCardLinks})();`

/** Where the shell the host serves writes what follows `#` in its own address into the card. */
export const HASH_SLOT = '__dvui_hash__'

// Runs in the shell, from its source text: it can use nothing but its argument.
function runShell({ html, nonce, colorScheme, hashSlot, loadEvent, themeEvents }) {
  if (parent === window) return
  const root = document.documentElement
  // A frame with another color scheme than the element it sits in gets an opaque backdrop,
  // so the shell follows the scheme it passes on.
  const follow = (scheme) => { if (scheme) root.style.colorScheme = scheme }
  const hash = new URLSearchParams(location.hash.slice(1))
  const frame = document.createElement('iframe')
  let loads = 0
  addEventListener('message', (event) => {
    const { data, source } = event
    if (source === parent) {
      if (themeEvents.includes(data?.type)) {
        follow(typeof data.declarations === 'string'
          ? /(?:^|;)\s*color-scheme:([^;]+)/.exec(data.declarations)?.[1]
          : data.vars?.['color-scheme'])
      }
      frame.contentWindow?.postMessage(data, '*')
    } else if (source !== null && source === frame.contentWindow && data?.type !== loadEvent) parent.postMessage(data, '*')
  })
  // Any load after the first is the card leaving its document; the page decides what to do.
  frame.addEventListener('load', () => {
    loads += 1
    if (loads > 1) parent.postMessage({ type: loadEvent, nonce: nonce ?? hash.get('nonce') }, '*')
  })
  follow(colorScheme)
  frame.setAttribute('sandbox', 'allow-scripts')
  frame.referrerPolicy = 'no-referrer'
  frame.srcdoc = hashSlot === undefined ? html : html.replace(hashSlot, () => hash.toString())
  document.body.append(frame)
}

/**
 * The shell with a card's document in it. A srcdoc document has its parent's policy as well as
 * its own, so the shell's is the one cards have.
 */
export function createShellDocument(html, { nonce, colorScheme, hashSlot } = {}) {
  const input = { html, nonce, colorScheme, hashSlot, loadEvent: CANVAS_FRAME_LOAD_EVENT, themeEvents: THEME_EVENTS }
  return `<!doctype html><html><head><meta charset="utf-8">${INLINE_SELF_CONTAINED_CSP}<style>${STYLE}</style></head>`
    + `<body><script>(${runShell})(${JSON.stringify(input).replace(/</g, '\\u003c')})</script></body></html>`
}
