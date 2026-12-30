// Shared local OAuth callback HTML renderer for DS Bot host loopback servers.
// Delegates Whale mark, stage CSS, static canvas script, HTML escaping, and
// Accept-Language parsing to ds-bot/src/shared/oauth-stage.js while keeping
// Node.js cryptographic nonce generation and loopback security headers local.

import { randomBytes } from 'node:crypto'
import {
  DSBOT_FAVICON_DATA_URI,
  escapeHtml,
  parseAcceptLanguage,
  renderOAuthStagePage,
  renderWhaleMark,
  sanitizeScriptNonce,
} from '../shared/oauth-stage.js'

export { escapeHtml }

export function preferredCallbackLang(acceptLanguage) {
  return parseAcceptLanguage(acceptLanguage)
}

export function renderOAuthCallbackPage({ ok = true, title = '', body = '', lang = 'en', scriptNonce = null } = {}) {
  const safeNonce = sanitizeScriptNonce(scriptNonce)
  const interactive = safeNonce !== null
  const safeTitle = escapeHtml(title)
  const safeBody = escapeHtml(body)
  const bodyHtml = `<div class="mark-hero">${renderWhaleMark({ size: 76, badge: ok ? 'ok' : 'err', hero: true, interactive })}</div>
    <h1>${safeTitle}</h1>
    <p class="sub">${safeBody}</p>`
  return renderOAuthStagePage({
    title,
    bodyHtml,
    lang,
    faviconHref: DSBOT_FAVICON_DATA_URI,
    centered: false,
    showBrandRow: false,
    okState: Boolean(ok),
    scriptNonce: safeNonce,
    cssOptions: {
      bodyPadding: '40px 24px 72px',
      stageMaxWidth: '380px',
      centerStage: true,
      markHeroSelector: '.mark-hero',
      markHeroMarginBottom: '28px',
      headingMarginBottom: '10px',
      subMarginBottom: '0',
    },
    scriptOptions: {
      includeHandoffControls: false,
      fallbackViewport: 'desktop',
    },
  })
}

export function buildOAuthCallbackResponse({ ok = true, title = '', body = '', lang = 'en', closeConnection = false } = {}) {
  const scriptNonce = randomBytes(16).toString('base64url')
  const html = renderOAuthCallbackPage({ ok, title, body, lang, scriptNonce })
  const headers = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': `default-src 'none'; script-src 'nonce-${scriptNonce}'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'`,
    ...(closeConnection ? { connection: 'close' } : {}),
  }
  return { headers, html }
}

export function sendOAuthCallbackPage(res, { status = 200, ok = true, title = '', body = '', lang = 'en', closeConnection = false } = {}) {
  const { headers, html } = buildOAuthCallbackResponse({ ok, title, body, lang, closeConnection })
  res.writeHead(status, headers).end(html)
}
