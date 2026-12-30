// File links in a Bot's text, read as DSH's chat reads them: a Markdown link (or image) to
// a path, with an optional #L12 or #L12-L20. A relative path names a file in the folder of
// the Session that wrote it, and DSH opens it from the folder of the Session that shows it.
// Text that goes on to another Session (a group, another Bot) may land in another folder,
// so its relative file links are made absolute first.
import { resolve } from 'node:path'
import { splitMarkdownCode } from './markdown-code.js'

const LINK = /(!?\[[^\]\n]*\]\()(<[^<>\n]*>|[^\s()<>]+)((?:\s+"[^"\n]*")?\))/g
const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/])/
const SCHEME = /^[a-z][a-z\d+.-]*:/i

function fileTarget(destination) {
  destination = destination.startsWith('<') ? destination.slice(1, -1) : destination
  const hash = destination.indexOf('#')
  const target = hash < 0 ? destination : destination.slice(0, hash)
  const fragment = hash < 0 ? '' : destination.slice(hash)
  if (target === '' || target.includes('?') || (fragment !== '' && !/^#L[1-9]\d*(?:-L[1-9]\d*)?$/.test(fragment))) return undefined
  let path
  try {
    path = decodeURIComponent(target)
  } catch {
    return undefined
  }
  const control = [...path].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  if (control || /^[\\/]{2}/.test(path) || (!ABSOLUTE.test(path) && SCHEME.test(path))) return undefined
  // Resolving a URL pathname like /G:/src/a.ts on C: checks C:\G:\src\a.ts.
  // Use the actual drive for both the file check and the clickable link.
  const drivePathname = process.platform === 'win32' && /^\/[A-Za-z]:[\\/](?![\\/])/.test(path)
  return { path: drivePathname ? path.slice(1) : path, fragment, drivePathname }
}

// File checks read the same decoded destination that the chat opens.
export function fileLinks(text) {
  return splitMarkdownCode(text).flatMap((part, index) => index % 2 === 1 ? [] :
    [...part.matchAll(LINK)].map(match => fileTarget(match[2])?.path).filter(path => path !== undefined))
}

// DSH decodes the link back to the path, so `%` and what would end the link are escaped.
// `#` and `?` end the path part in `fileTarget` above (a fragment, a query), so a file
// whose name contains either has to be encoded here: this function writes the destination
// that `fileTarget` later reads, and an unencoded `#` or `?` turned a link that worked
// before it was made absolute into one that no longer resolves at all.
const href = path => path.replace(/\\/g, '/').replace(/[%\s()<>#?]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)

export function absoluteLinks(text, folder) {
  if (typeof text !== 'string' || (!folder && process.platform !== 'win32') || !text.includes('](')) return text
  return splitMarkdownCode(text).map((part, index) => (index % 2 === 1 ? part : part.replace(LINK, (whole, open, destination, close) => {
    const file = fileTarget(destination)
    if (file === undefined) return whole
    // Keep the original escapes (including UTF-8 whitespace), angle brackets and line range.
    if (file.drivePathname) return `${open}${destination.replace(/^(<?)(?:\/|%2f)/i, '$1')}${close}`
    if (!folder || ABSOLUTE.test(file.path) || file.path.startsWith('~')) return whole
    return `${open}${href(resolve(folder, file.path))}${file.fragment}${close}`
  }))).join('')
}
