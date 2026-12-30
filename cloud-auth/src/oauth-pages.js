// Server-rendered HTML views for DS Bot Cloud Auth OAuth 2.0 / OIDC authorization flows.
// All dynamic strings are strictly HTML-escaped. Consent/login/error pages emit zero JavaScript;
// only the mobile handoff page optionally attaches a static, per-request nonce-locked script.

import {
  DSBOT_FAVICON_SVG,
  DSBOT_WHALE_PATHS,
  escapeHtml,
  parseAcceptLanguage,
  renderOAuthStagePage,
  renderWhaleMark,
  sanitizeScriptNonce,
} from '../../ds-bot/src/shared/oauth-stage.js'

export { DSBOT_FAVICON_SVG, escapeHtml }

const SCOPE_META = Object.freeze({
  openid: {
    label: 'Verify your DS Bot account',
    icon: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.75 13 3.7v4.1c0 3.1-2.1 5.45-5 6.45-2.9-1-5-3.35-5-6.45V3.7L8 1.75Z"/><path d="m5.8 8.1 1.5 1.5 3-3.1"/></svg>',
  },
  profile: {
    label: 'Display name and avatar',
    icon: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="5.5" r="2.75"/><path d="M2.75 13.5c.85-2.3 2.75-3.5 5.25-3.5s4.4 1.2 5.25 3.5"/></svg>',
  },
  email: {
    label: 'Verified email address',
    icon: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3.25" width="12" height="9.5" rx="2"/><path d="m2.75 4.5 5.25 3.9 5.25-3.9"/></svg>',
  },
})

const DEFAULT_SCOPE_ICON = '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M8 5.5v3l2 1.2"/></svg>'

function renderBrandMark(size = 54) {
  return `<div class="brand-badge" style="width:${size}px;height:${size}px" aria-hidden="true"><svg viewBox="2 10 96 84" width="${Math.round(size * 0.76)}" height="${Math.round(size * 0.67)}" aria-hidden="true">${DSBOT_WHALE_PATHS}</svg></div>`
}

// Provider marks match ds-bot/src/client/cloud-account.js & connector-marks.js.
const PROVIDER_ICONS = Object.freeze({
  google: '<svg viewBox="0 0 16 16" width="17" height="17" fill="#4285F4" aria-hidden="true"><path d="M15.545 6.558a9.42 9.42 0 0 1 .139 1.626c0 2.434-.87 4.492-2.384 5.885h.002C11.978 15.292 10.158 16 8 16A8 8 0 1 1 8 0a7.689 7.689 0 0 1 5.352 2.082l-2.284 2.284A4.347 4.347 0 0 0 8 3.166c-2.087 0-3.86 1.408-4.492 3.304a4.792 4.792 0 0 0 0 3.063h.003c.635 1.893 2.405 3.301 4.492 3.301 1.078 0 2.004-.276 2.722-.764h-.003a3.702 3.702 0 0 0 1.599-2.431H8v-3.08h7.545z"/></svg>',
  github: '<svg viewBox="0 0 16 16" width="17" height="17" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>',
  zhihu: '<svg viewBox="0 0 16 16" width="17" height="17" fill="none" stroke="#0066FF" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 2.5 2.4 6M2.8 4.6h4.4M2 8.2h5.4M5 4.6c-.1 3.6-1 6.3-3 8.5M5.2 9.3l2.2 2.4M9.2 4.2h4.4v7.6H9.2z"/></svg>',
})

const LOCK_ICON = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.75"/><path d="M5.5 7V5.25a2.5 2.5 0 0 1 5 0V7"/></svg>'
const BRIDGE_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5.5h9.5m0 0L10 3m2.5 2.5L10 8"/><path d="M13 10.5H3.5m0 0L6 8m-2.5 2.5L6 13"/></svg>'
const ALERT_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 5v3.5M8 11.25h.01"/></svg>'

export function preferredLang(request) {
  return parseAcceptLanguage(request?.headers?.get?.('accept-language'))
}

function initialOf(value, fallback = 'D') {
  const trimmed = String(value ?? '').trim()
  const ch = trimmed ? Array.from(trimmed)[0] : fallback
  return ch.toUpperCase()
}

export function htmlResponse(html, { status = 200, redirectOrigin = null, scriptNonce = null, extraHeaders = {} } = {}) {
  const formAction = redirectOrigin ? `'self' ${redirectOrigin}` : "'self'"
  const safeNonce = sanitizeScriptNonce(scriptNonce)
  const csp = [
    "default-src 'none'",
    ...(safeNonce ? [`script-src 'nonce-${safeNonce}'`] : []),
    "style-src 'unsafe-inline'",
    "img-src 'self' https:",
    `form-action ${formAction}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; ')

  const headers = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    // Use same-origin (not no-referrer) so browsers send the real Origin header on same-origin
    // consent form POSTs instead of "Origin: null", while still stripping Referer cross-origin.
    'referrer-policy': 'same-origin',
    'content-security-policy': csp,
  })
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null) headers.set(k, String(v))
  }
  return new Response(html, { status, headers })
}

function pageShell(title, bodyHtml, footerHtml = '', { lang = 'en', extraHead = '' } = {}) {
  return `<!doctype html>
<html lang="${lang === 'zh' ? 'zh-CN' : 'en'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">${extraHead ? `\n  ${extraHead}` : ''}
  <link rel="icon" type="image/svg+xml" href="/dsbot-icon.svg">
  <title>${escapeHtml(title)} — DS Bot Account</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7fb;
      --bg-halo: rgba(77, 107, 254, 0.09);
      --surface: #ffffff;
      --surface-subtle: #f4f6fa;
      --surface-hover: #eef1f7;
      --badge-top: #ffffff;
      --badge-bottom: #eef1f7;
      --ink: #141414;
      --ink-2: rgba(20, 20, 20, 0.62);
      --ink-3: rgba(20, 20, 20, 0.44);
      --line: rgba(20, 20, 20, 0.08);
      --line-strong: rgba(20, 20, 20, 0.14);
      --accent: #4d6bfe;
      --accent-hover: #3b59f5;
      --accent-soft: rgba(77, 107, 254, 0.10);
      --danger: #e02135;
      --danger-soft: rgba(224, 33, 53, 0.10);
      --card-shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 18px 44px -14px rgba(15, 23, 42, 0.10);
      --badge-shadow: 0 1px 2px rgba(15, 23, 42, 0.06), 0 8px 20px -6px rgba(77, 107, 254, 0.20);
      --btn-shadow: 0 1px 2px rgba(15, 23, 42, 0.05);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #101116;
        --bg-halo: rgba(91, 123, 255, 0.14);
        --surface: #171920;
        --surface-subtle: #1f222c;
        --surface-hover: #262a36;
        --badge-top: #232735;
        --badge-bottom: #191c26;
        --ink: #f2f2f2;
        --ink-2: rgba(242, 242, 242, 0.64);
        --ink-3: rgba(242, 242, 242, 0.44);
        --line: rgba(242, 242, 242, 0.09);
        --line-strong: rgba(242, 242, 242, 0.16);
        --accent: #5b7bff;
        --accent-hover: #4d6bfe;
        --accent-soft: rgba(91, 123, 255, 0.16);
        --danger: #ff6b7a;
        --danger-soft: rgba(255, 107, 122, 0.14);
        --card-shadow: 0 1px 2px rgba(0, 0, 0, 0.35), 0 22px 52px -14px rgba(0, 0, 0, 0.60);
        --badge-shadow: 0 2px 6px rgba(0, 0, 0, 0.35), 0 10px 24px -8px rgba(91, 123, 255, 0.28);
        --btn-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 28px 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
      background-color: var(--bg);
      background-image: radial-gradient(640px 360px at 50% 0%, var(--bg-halo), transparent 72%);
      color: var(--ink);
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    .wrap {
      width: 100%;
      max-width: 408px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 14px;
    }
    .card {
      width: 100%;
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 20px;
      padding: 30px 26px 24px;
      box-shadow: var(--card-shadow);
    }
    .hero {
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      margin-bottom: 22px;
    }
    .brand-row {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      margin-bottom: 16px;
    }
    .brand-badge {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border-radius: 15px;
      background: linear-gradient(180deg, var(--badge-top), var(--badge-bottom));
      border: 1px solid var(--line-strong);
      box-shadow: var(--badge-shadow);
      flex: 0 0 auto;
    }
    .app-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 46px;
      height: 46px;
      border-radius: 14px;
      background: var(--surface-subtle);
      border: 1px solid var(--line-strong);
      color: var(--ink);
      font-size: 18px;
      font-weight: 600;
      letter-spacing: -0.02em;
      flex: 0 0 auto;
    }
    .bridge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      border-radius: 999px;
      background: var(--surface-subtle);
      border: 1px solid var(--line);
      color: var(--ink-3);
      flex: 0 0 auto;
    }
    .status-dot {
      position: absolute;
      right: -4px;
      bottom: -4px;
      width: 22px;
      height: 22px;
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: var(--surface);
      border: 1px solid var(--line);
      color: var(--danger);
      box-shadow: var(--btn-shadow);
    }
    h1 {
      margin: 0 0 6px;
      font-size: 20px;
      font-weight: 600;
      letter-spacing: -0.02em;
      line-height: 1.3;
    }
    .sub {
      margin: 0;
      font-size: 13.5px;
      color: var(--ink-2);
      line-height: 1.5;
    }
    .sub strong {
      color: var(--ink);
      font-weight: 550;
    }
    .host-pill {
      display: inline-flex;
      align-items: center;
      margin-top: 8px;
      padding: 3px 10px;
      border-radius: 999px;
      background: var(--surface-subtle);
      border: 1px solid var(--line);
      font-size: 12px;
      color: var(--ink-2);
    }
    .user-box {
      display: flex;
      align-items: center;
      gap: 11px;
      padding: 10px 12px;
      border-radius: 12px;
      background: var(--surface-subtle);
      border: 1px solid var(--line);
      margin-bottom: 14px;
    }
    .avatar {
      width: 36px;
      height: 36px;
      border-radius: 999px;
      object-fit: cover;
      background: var(--accent-soft);
      color: var(--accent);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 14px;
      font-weight: 600;
      flex: 0 0 auto;
      border: 1px solid var(--line);
    }
    .user-meta { min-width: 0; flex: 1; }
    .user-name {
      font-size: 13.5px;
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .user-email {
      font-size: 12px;
      color: var(--ink-2);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .switch-btn {
      height: 28px;
      padding: 0 10px;
      border-radius: 8px;
      border: 1px solid var(--line-strong);
      background: var(--surface);
      color: var(--ink-2);
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      flex: 0 0 auto;
      transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
    }
    .switch-btn:hover {
      background: var(--surface-hover);
      color: var(--ink);
    }
    .perm-box {
      padding: 12px 14px;
      border-radius: 12px;
      background: var(--surface-subtle);
      border: 1px solid var(--line);
      margin-bottom: 20px;
    }
    .perm-title {
      margin: 0 0 9px;
      font-size: 12px;
      font-weight: 500;
      color: var(--ink-2);
    }
    .scopes {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .scopes li {
      display: flex;
      align-items: center;
      gap: 9px;
      font-size: 13px;
      color: var(--ink);
      line-height: 1.4;
    }
    .scope-ic {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      border-radius: 7px;
      background: var(--surface);
      border: 1px solid var(--line);
      color: var(--ink-2);
      flex: 0 0 auto;
    }
    .stack { display: flex; flex-direction: column; gap: 10px; }
    .row {
      display: grid;
      grid-template-columns: 1fr 1.25fr;
      gap: 10px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      width: 100%;
      height: 44px;
      padding: 0 16px;
      border-radius: 11px;
      border: 1px solid transparent;
      font-size: 14px;
      font-weight: 550;
      text-decoration: none;
      cursor: pointer;
      transition: background-color 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
    }
    .btn:focus-visible,
    .switch-btn:focus-visible,
    .cancel-btn:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .btn-provider {
      background: var(--surface);
      color: var(--ink);
      border-color: var(--line-strong);
      box-shadow: var(--btn-shadow);
    }
    .btn-provider:hover {
      background: var(--surface-subtle);
      border-color: var(--accent);
    }
    .btn-primary {
      height: 42px;
      background: var(--accent);
      color: #ffffff;
      box-shadow: 0 1px 2px rgba(77, 107, 254, 0.25);
    }
    .btn-primary:hover { background: var(--accent-hover); }
    .btn-secondary {
      height: 42px;
      background: var(--surface-subtle);
      color: var(--ink);
      border-color: var(--line-strong);
    }
    .btn-secondary:hover { background: var(--surface-hover); }
    .cancel-form {
      margin-top: 6px;
      text-align: center;
    }
    .cancel-btn {
      background: none;
      border: none;
      border-radius: 8px;
      color: var(--ink-2);
      font-size: 13px;
      font-weight: 500;
      padding: 6px 14px;
      cursor: pointer;
      transition: color 140ms ease, background-color 140ms ease;
    }
    .cancel-btn:hover {
      color: var(--ink);
      background: var(--surface-subtle);
    }
    .outer-note {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin: 0;
      font-size: 12px;
      color: var(--ink-3);
      text-align: center;
    }
    .err-box {
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
    }
    .err-code {
      display: inline-block;
      margin-top: 14px;
      padding: 4px 10px;
      border-radius: 8px;
      background: var(--danger-soft);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      color: var(--danger);
    }
    .field-label {
      display: block;
      font-size: 12.5px;
      font-weight: 550;
      color: var(--ink-2);
      margin-bottom: 6px;
    }
    .code-input {
      width: 100%;
      padding: 12px 14px;
      border-radius: 12px;
      border: 1px solid var(--line-strong);
      background: var(--surface-subtle);
      color: var(--ink);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 20px;
      font-weight: 700;
      letter-spacing: 0.14em;
      text-align: center;
      text-transform: uppercase;
      transition: border-color 140ms ease, background-color 140ms ease;
    }
    .code-input:focus {
      outline: none;
      background: var(--surface);
      border-color: var(--accent);
      box-shadow: 0 0 0 3px var(--accent-soft);
    }
    .inline-err {
      margin: 0 0 14px;
      padding: 9px 12px;
      border-radius: 10px;
      background: var(--danger-soft);
      color: var(--danger);
      font-size: 13px;
      line-height: 1.45;
    }
    .device-meta {
      display: inline-flex;
      align-items: center;
      margin: 8px 0 0;
      padding: 3px 10px;
      border-radius: 999px;
      background: var(--surface-subtle);
      border: 1px solid var(--line);
      font-size: 12px;
      color: var(--ink-2);
      max-width: 100%;
      overflow-wrap: anywhere;
    }
    .footer-note {
      margin: 16px 0 0;
      font-size: 12px;
      color: var(--ink-3);
      line-height: 1.5;
      text-align: center;
    }
    @media (prefers-reduced-motion: reduce) {
      .btn, .switch-btn, .cancel-btn, .code-input { transition: none; }
    }
    @media (max-width: 440px) {
      .card { padding: 26px 20px 22px; border-radius: 18px; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <main class="card">
      ${bodyHtml}
    </main>
    ${footerHtml}
  </div>
</body>
</html>`
}


const HANDOFF_EXTRA_ROOT_VARS = `      --surface: #f5f6f8;
      --surface-hover: #eceef2;
      --line: rgba(11, 13, 19, 0.08);
      --ink-3: rgba(11, 13, 19, 0.38);
      --btn-bg: #0b0d13;
      --btn-ink: #ffffff;
      --btn-hover: #222633;
      --md-primary: #0b0d13;
      --md-on-primary: #ffffff;
      --md-elev-1: 0 1px 2px rgba(0, 0, 0, 0.16), 0 1px 3px 1px rgba(0, 0, 0, 0.10);`

const HANDOFF_EXTRA_DARK_ROOT_VARS = `        --surface: #131722;
        --surface-hover: #1b202e;
        --line: rgba(243, 244, 247, 0.1);
        --ink-3: rgba(243, 244, 247, 0.4);
        --btn-bg: #f3f4f7;
        --btn-ink: #0b0d13;
        --btn-hover: #dfe3ec;
        --md-primary: #f3f4f7;
        --md-on-primary: #0b0d13;
        --md-elev-1: 0 1px 2px rgba(0, 0, 0, 0.32), 0 1px 3px 1px rgba(0, 0, 0, 0.18);`

const HANDOFF_EXTRA_CSS = `    .brand-row {
      display: inline-flex;
      align-items: center;
      gap: 9px;
      margin: 0 0 24px;
      font-size: 15px;
      font-weight: 600;
      letter-spacing: -0.015em;
      color: var(--ink);
    }
    .sub strong { color: var(--ink); font-weight: 500; }
    .user-box {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 12px 14px;
      border-radius: 16px;
      background: var(--surface);
      margin-bottom: 20px;
      text-align: left;
    }
    .avatar {
      width: 38px;
      height: 38px;
      border-radius: 999px;
      object-fit: cover;
      background: var(--line);
      flex: 0 0 auto;
    }
    .user-meta { min-width: 0; flex: 1; }
    .user-name { font-size: 14px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .user-email { font-size: 12.5px; color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .scopes {
      margin: 0 0 24px;
      padding: 0 0 0 18px;
      font-size: 14px;
      color: var(--ink-2);
      text-align: left;
    }
    .scopes li { margin-bottom: 6px; }
    .stack { display: flex; flex-direction: column; gap: 10px; }
    .row { display: flex; gap: 10px; }
    .btn {
      position: relative;
      overflow: hidden;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      min-height: 48px;
      padding: 12px 24px;
      border-radius: 999px;
      border: 0;
      font-size: 15px;
      font-weight: 600;
      letter-spacing: -0.01em;
      text-decoration: none;
      cursor: pointer;
      transition: background-color 140ms ease, transform 140ms cubic-bezier(0.22, 1.4, 0.36, 1), box-shadow 180ms ease;
    }
    .btn:active { transform: scale(0.965); }
    .btn-primary {
      background: var(--btn-bg);
      color: var(--btn-ink);
    }
    .btn-primary:hover {
      background: var(--btn-hover);
    }
    .btn-handoff {
      width: auto;
      min-width: 172px;
      min-height: 46px;
      padding: 0 28px;
      margin: 0 auto;
      border-radius: 999px;
      background: var(--md-primary);
      color: var(--md-on-primary);
      font-weight: 500;
      letter-spacing: 0.005em;
      box-shadow: none;
      transition: box-shadow 160ms cubic-bezier(0.2, 0, 0, 1), transform 140ms cubic-bezier(0.2, 0, 0, 1);
    }
    .btn-handoff::before {
      content: '';
      position: absolute;
      inset: 0;
      border-radius: inherit;
      background: var(--md-on-primary);
      opacity: 0;
      transition: opacity 160ms cubic-bezier(0.2, 0, 0, 1);
      pointer-events: none;
    }
    .btn-handoff:hover {
      background: var(--md-primary);
      box-shadow: var(--md-elev-1);
    }
    .btn-handoff:hover::before {
      opacity: 0.08;
    }
    .btn-handoff:focus-visible {
      outline: 2px solid var(--md-primary);
      outline-offset: 3px;
    }
    .btn-handoff:focus-visible::before {
      opacity: 0.12;
    }
    .btn-handoff:active {
      box-shadow: none;
      transform: scale(0.98);
    }
    .btn-handoff:active::before {
      opacity: 0.12;
    }
    .btn-label {
      position: relative;
      z-index: 1;
    }
    .md-ripple {
      position: absolute;
      border-radius: 50%;
      background: var(--md-on-primary);
      opacity: 0.2;
      transform: scale(0);
      animation: md-ripple 480ms cubic-bezier(0.2, 0, 0, 1) forwards;
      pointer-events: none;
    }
    @keyframes md-ripple {
      0% { transform: scale(0); opacity: 0.22; }
      70% { opacity: 0.12; }
      100% { transform: scale(1); opacity: 0; }
    }
    @media (prefers-reduced-motion: reduce) {
      .btn-handoff { transition: box-shadow 160ms ease; }
      .btn-handoff:active { transform: none; }
      .md-ripple { display: none; }
    }
    .btn-secondary {
      background: var(--surface);
      color: var(--ink);
    }
    .btn-secondary:hover { background: var(--surface-hover); }
    .link-btn {
      background: none;
      border: 0;
      color: var(--ink-2);
      font-size: 13.5px;
      padding: 8px 0 0;
      cursor: pointer;
      text-decoration: none;
    }
    .link-btn:hover { color: var(--ink); text-decoration: underline; }
    .footer-note {
      margin: 20px 0 0;
      font-size: 12.5px;
      color: var(--ink-3);
      line-height: 1.5;
    }
    .err-code {
      display: inline-block;
      margin-top: 18px;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--surface);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11.5px;
      color: var(--ink-2);
    }
    .fallback {
      margin-top: 26px;
      text-align: center;
    }
    .fallback summary {
      list-style: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      font-size: 13.5px;
      font-weight: 500;
      color: var(--ink-2);
      cursor: pointer;
      user-select: none;
      -webkit-user-select: none;
      padding: 6px 12px;
      border-radius: 999px;
      transition: background-color 140ms ease, color 140ms ease;
    }
    .fallback summary::-webkit-details-marker { display: none; }
    .fallback summary:hover { color: var(--ink); background: var(--surface); }
    .fallback-chevron {
      width: 14px;
      height: 14px;
      flex: 0 0 auto;
      color: var(--ink-3);
      transition: transform 160ms ease;
    }
    .fallback[open] .fallback-chevron { transform: rotate(180deg); }
    .fallback-body {
      margin-top: 14px;
      padding: 16px;
      border-radius: 18px;
      background: var(--surface);
      text-align: left;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .fallback-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .callback-hint {
      margin: 0;
      font-size: 13px;
      color: var(--ink-2);
      line-height: 1.45;
    }
    .copy-pill {
      flex: 0 0 auto;
      border: 0;
      border-radius: 999px;
      padding: 6px 13px;
      background: var(--btn-bg);
      color: var(--btn-ink);
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 140ms ease, transform 120ms ease;
    }
    .copy-pill:hover { background: var(--btn-hover); }
    .copy-pill:active { transform: scale(0.95); }
    .copy-pill.is-copied { background: var(--green); color: #ffffff; }
    .callback-box {
      width: 100%;
      resize: none;
      padding: 10px 12px;
      border-radius: 12px;
      border: 0;
      background: var(--bg);
      color: var(--ink-2);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 16px;
      letter-spacing: -0.02em;
      line-height: 1.4;
      word-break: break-all;
      scrollbar-width: none;
      user-select: all;
      -webkit-user-select: all;
      outline: none;
    }
    .callback-box::-webkit-scrollbar { display: none; }
    .callback-box:focus { box-shadow: 0 0 0 2px var(--accent); color: var(--ink); }
    .callback-meta {
      margin: 0;
      font-size: 12px;
      color: var(--ink-3);
      line-height: 1.45;
    }
    .sub-final {
      margin-bottom: 0;
    }`

function handoffPageShell(title, bodyHtml, { lang = 'en', centered = false, showBrandRow = true, scriptNonce = null, okState = false } = {}) {
  return renderOAuthStagePage({
    title,
    bodyHtml,
    lang,
    faviconHref: '/dsbot-icon.svg',
    centered,
    showBrandRow,
    okState,
    scriptNonce,
    cssOptions: {
      bodyPadding: '40px 24px 52px',
      stageMaxWidth: '360px',
      centerStage: false,
      markHeroSelector: '.stage-center .mark-hero',
      markHeroMarginBottom: '30px',
      headingMarginBottom: '8px',
      subMarginBottom: '32px',
      extraRootVars: HANDOFF_EXTRA_ROOT_VARS,
      extraDarkRootVars: HANDOFF_EXTRA_DARK_ROOT_VARS,
      extraCss: HANDOFF_EXTRA_CSS,
    },
    scriptOptions: {
      includeHandoffControls: true,
      fallbackViewport: 'mobile',
    },
  })
}

function renderScopeBox(scopes) {
  const items = scopes.map((scope) => {
    const meta = SCOPE_META[scope]
    const label = meta?.label ?? scope
    const icon = meta?.icon ?? DEFAULT_SCOPE_ICON
    return `<li><span class="scope-ic">${icon}</span><span>${escapeHtml(label)}</span></li>`
  }).join('')
  return `<div class="perm-box"><p class="perm-title">Permissions requested</p><ul class="scopes">${items}</ul></div>`
}

export function renderProviderChooserPage({ client, redirectHost, scopes, providers, txId, csrfToken }) {
  const providerButtons = providers.length > 0
    ? providers.map((provider) => {
      const icon = PROVIDER_ICONS[provider.id] ?? ''
      return `<a class="btn btn-provider" href="/oauth2/login/${encodeURIComponent(provider.id)}?tx=${encodeURIComponent(txId)}">${icon}<span>Continue with ${escapeHtml(provider.label)}</span></a>`
    }).join('')
    : '<p class="sub" style="text-align:center">No sign-in providers are currently configured.</p>'

  const body = `
    <div class="hero">
      <div class="brand-row">${renderBrandMark(56)}</div>
      <h1>Sign in to DS Bot</h1>
      <p class="sub">Continue to <strong>${escapeHtml(client.name)}</strong></p>
      <span class="host-pill">${escapeHtml(redirectHost)}</span>
    </div>
    ${renderScopeBox(scopes)}
    <div class="stack">
      ${providerButtons}
    </div>
    <form class="cancel-form" method="POST" action="/oauth2/authorize">
      <input type="hidden" name="tx" value="${escapeHtml(txId)}">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
      <button class="cancel-btn" type="submit" name="decision" value="deny">Cancel</button>
    </form>
  `
  const footer = `<p class="outer-note">${LOCK_ICON}<span>DS Bot Account</span></p>`
  return pageShell('Sign in', body, footer)
}

export function renderConsentPage({ client, redirectHost, scopes, user, txId, csrfToken }) {
  const displayName = user.displayName || 'DS Bot User'
  const secondary = user.email || (user.providers?.length ? `Signed in with ${user.providers.join(', ')}` : user.id)
  const avatarHtml = user.avatarUrl
    ? `<img class="avatar" src="${escapeHtml(user.avatarUrl)}" alt="">`
    : `<div class="avatar" aria-hidden="true">${escapeHtml(initialOf(displayName, 'D'))}</div>`
  const appInitial = initialOf(client.name, 'A')

  const body = `
    <div class="hero">
      <div class="brand-row">
        ${renderBrandMark(46)}
        <span class="bridge" aria-hidden="true">${BRIDGE_ICON}</span>
        <div class="app-badge" aria-hidden="true">${escapeHtml(appInitial)}</div>
      </div>
      <h1>Authorize ${escapeHtml(client.name)}</h1>
      <p class="sub">Wants to access your DS Bot account</p>
      <span class="host-pill">${escapeHtml(redirectHost)}</span>
    </div>
    <form method="POST" action="/oauth2/authorize">
      <input type="hidden" name="tx" value="${escapeHtml(txId)}">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
      <div class="user-box">
        ${avatarHtml}
        <div class="user-meta">
          <div class="user-name">${escapeHtml(displayName)}</div>
          <div class="user-email">${escapeHtml(secondary)}</div>
        </div>
        <button class="switch-btn" type="submit" name="decision" value="switch_account">Switch</button>
      </div>
      ${renderScopeBox(scopes)}
      <div class="row">
        <button class="btn btn-secondary" type="submit" name="decision" value="deny">Deny</button>
        <button class="btn btn-primary" type="submit" name="decision" value="allow">Allow</button>
      </div>
    </form>
  `
  const footer = `<p class="outer-note">${LOCK_ICON}<span>You will return to ${escapeHtml(redirectHost)}</span></p>`
  return pageShell(`Authorize ${client.name}`, body, footer)
}

export function renderErrorPage({ title = 'Authorization error', message, code, lang = 'en' }) {
  const body = `
    <div class="err-box">
      <div class="brand-row">
        <div class="brand-badge" style="width:54px;height:54px" aria-hidden="true">
          <svg viewBox="2 10 96 84" width="41" height="36" aria-hidden="true">${DSBOT_WHALE_PATHS}</svg>
          <span class="status-dot">${ALERT_ICON}</span>
        </div>
      </div>
      <h1>${escapeHtml(title)}</h1>
      <p class="sub">${escapeHtml(message)}</p>
      ${code ? `<span class="err-code">${escapeHtml(code)}</span>` : ''}
    </div>
  `
  const footer = `<p class="outer-note">${LOCK_ICON}<span>DS Bot Account</span></p>`
  return pageShell(title, body, footer, { lang })
}

const ALLOWED_HANDOFF_SCHEME_RE = /^[a-z][a-z0-9+.-]*:$/
const BLOCKED_HANDOFF_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:', 'http:'])

function isSafeHandoffUrl(raw, allowedPrefix = 'dsbot://') {
  if (typeof raw !== 'string' || raw.trim() === '') return false
  try {
    const parsed = new URL(raw)
    const proto = parsed.protocol.toLowerCase()
    if (!ALLOWED_HANDOFF_SCHEME_RE.test(proto) || BLOCKED_HANDOFF_SCHEMES.has(proto)) return false
    if (proto === 'dsbot:') return true
    if (typeof allowedPrefix === 'string' && allowedPrefix !== '') {
      const prefixParsed = new URL(allowedPrefix)
      const prefixProto = prefixParsed.protocol.toLowerCase()
      return !BLOCKED_HANDOFF_SCHEMES.has(prefixProto)
        && proto === prefixProto
        && parsed.host.toLowerCase() === prefixParsed.host.toLowerCase()
        && parsed.pathname === prefixParsed.pathname
    }
    return false
  } catch {
    return false
  }
}

export function renderMobileHandoffPage({ ok, targetUrl, allowedRedirectUri = '', providerLabel = '', errorCode = '', lang = 'en', scriptNonce = null }) {
  const zh = lang === 'zh'
  const safeTarget = isSafeHandoffUrl(targetUrl, allowedRedirectUri || 'dsbot://') ? escapeHtml(targetUrl) : ''
  const interactive = sanitizeScriptNonce(scriptNonce) !== null
  const localizedProvider = zh && providerLabel === 'Zhihu' ? '知乎' : providerLabel
  if (ok && safeTarget) {
    const title = zh ? '登录已完成' : 'Sign-in complete'
    const sub = zh
      ? (localizedProvider ? `已通过 <strong>${escapeHtml(localizedProvider)}</strong> 验证` : '身份验证已通过')
      : (localizedProvider ? `Signed in with <strong>${escapeHtml(localizedProvider)}</strong>` : 'Your account is verified')
    const openLabel = zh ? '打开 DS Bot' : 'Open DS Bot'
    const fallbackTitle = zh ? '无法跳转？鸿蒙 / 卓易通手动完成' : "Didn't open? Copy callback link"
    const fallbackHint = zh
      ? '复制后切回 DS Bot 粘贴即可'
      : 'Copy and paste back into DS Bot.'
    const copyLabel = zh ? '复制链接' : 'Copy link'
    const copiedLabel = zh ? '已复制 ✓' : 'Copied ✓'
    const copyAria = zh ? 'DS Bot 登录回调链接' : 'DS Bot sign-in callback link'
    const footer = zh
      ? '一次性链接，2 分钟内有效，仅限本机使用。'
      : 'One-time link · expires in 2 minutes · only works on this device.'
    const chevron = '<svg class="fallback-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>'
    const body = `
      <div class="mark-hero">${renderWhaleMark({ size: 76, badge: 'ok', hero: true, interactive })}</div>
      <h1>${escapeHtml(title)}</h1>
      <p class="sub">${sub}</p>
      <a class="btn btn-primary btn-handoff" href="${safeTarget}" target="_blank" rel="noopener noreferrer"><span class="btn-label">${escapeHtml(openLabel)}</span></a>
      <details class="fallback">
        <summary><span>${escapeHtml(fallbackTitle)}</span>${chevron}</summary>
        <div class="fallback-body">
          <div class="fallback-head">
            <p class="callback-hint">${escapeHtml(fallbackHint)}</p>
            <button id="dsb-copy-btn" class="copy-pill" type="button" hidden data-done="${escapeHtml(copiedLabel)}">${escapeHtml(copyLabel)}</button>
          </div>
          <textarea id="dsb-callback-box" class="callback-box" readonly rows="4" aria-label="${escapeHtml(copyAria)}">${safeTarget}</textarea>
          <p class="callback-meta">${escapeHtml(footer)}</p>
        </div>
      </details>
    `
    return handoffPageShell(title, body, { lang, centered: true, showBrandRow: false, scriptNonce, okState: true })
  }

  const title = errorCode === 'access_denied'
    ? (zh ? '已取消登录' : 'Sign-in cancelled')
    : errorCode === 'expired_state'
      ? (zh ? '登录已过期' : 'Sign-in expired')
      : (zh ? '登录失败' : 'Sign-in failed')
  const message = errorCode === 'access_denied'
    ? (zh ? '已取消本次授权，可返回 DS Bot 重试。' : 'Authorization was cancelled. Return to DS Bot to try again.')
    : errorCode === 'expired_state'
      ? (zh ? '本次登录已过期，请返回 DS Bot 重新发起。' : 'This sign-in session expired. Return to DS Bot and try again.')
      : (zh ? '未能完成登录，请返回 DS Bot 重试。' : 'Could not complete sign-in. Return to DS Bot and try again.')
  const returnLabel = zh ? '返回 DS Bot' : 'Return to DS Bot'
  const body = `
    <div class="mark-hero">${renderWhaleMark({ size: 76, badge: 'err', hero: true, interactive })}</div>
    <h1>${escapeHtml(title)}</h1>
    <p class="sub">${escapeHtml(message)}</p>
    ${safeTarget ? `<a class="btn btn-secondary" href="${safeTarget}" target="_blank" rel="noopener noreferrer">${escapeHtml(returnLabel)}</a>` : ''}
    ${errorCode ? `<span class="err-code">${escapeHtml(errorCode)}</span>` : ''}
  `
  return handoffPageShell(title, body, { lang, centered: true, showBrandRow: false, scriptNonce })
}

export function renderDeviceConfirmPage({ providerLabel, deviceLabel, txId, csrfToken, errorMessage = '', lang = 'en' }) {
  const zh = lang === 'zh'
  const localizedProvider = zh && providerLabel === 'Zhihu' ? '知乎' : providerLabel
  const deviceNote = deviceLabel
    ? `<p class="device-meta">${zh ? '设备上报名称（未验证）：' : 'Reported device name (unverified): '}${escapeHtml(deviceLabel)}</p>`
    : ''
  const errHtml = errorMessage
    ? `<p class="inline-err" role="alert">${escapeHtml(errorMessage)}</p>`
    : ''
  const heading = zh ? '在其他设备上登录' : 'Sign in to another device'
  const sub = zh
    ? `输入 DS Bot 上显示的确认码，继续使用 <strong>${escapeHtml(localizedProvider)}</strong> 登录。`
    : `Enter the confirmation code shown in DS Bot to continue signing in with <strong>${escapeHtml(providerLabel)}</strong>.`
  const codeLabel = zh ? '确认码' : 'Confirmation code'
  const continueLabel = zh ? `使用 ${localizedProvider} 继续` : `Continue with ${providerLabel}`
  const cancelLabel = zh ? '取消' : 'Cancel'
  const footNote = zh
    ? '请只输入你本人 DS Bot 屏幕上显示的确认码，切勿批准他人发起的登录请求。'
    : 'Only enter a code shown on your own DS Bot screen. Never approve a sign-in requested by someone else.'
  const body = `
    <div class="hero">
      <div class="brand-row">${renderBrandMark(56)}</div>
      <h1>${escapeHtml(heading)}</h1>
      <p class="sub">${sub}</p>
      ${deviceNote}
    </div>
    ${errHtml}
    <form method="POST" action="/v1/device/verify" class="stack">
      <input type="hidden" name="tx" value="${escapeHtml(txId)}">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
      <div>
        <label class="field-label" for="user_code">${escapeHtml(codeLabel)}</label>
        <input id="user_code" class="code-input" type="text" name="user_code" placeholder="XXXX-XXXX" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="32" autofocus>
      </div>
      <button class="btn btn-primary" type="submit" name="decision" value="continue">${escapeHtml(continueLabel)}</button>
      <button class="btn btn-secondary" type="submit" name="decision" value="deny">${escapeHtml(cancelLabel)}</button>
    </form>
    <p class="footer-note">${escapeHtml(footNote)}</p>
  `
  const footer = `<p class="outer-note">${LOCK_ICON}<span>DS Bot Account</span></p>`
  return pageShell(zh ? '确认登录' : 'Confirm sign-in', body, footer, { lang })
}

export function renderDeviceRedirectPage({ providerLabel, authorizeUrl, lang = 'en' }) {
  const zh = lang === 'zh'
  const localizedProvider = zh && providerLabel === 'Zhihu' ? '知乎' : providerLabel
  const safeUrl = escapeHtml(authorizeUrl)
  const title = zh ? `前往 ${localizedProvider}` : `Continue to ${providerLabel}`
  const heading = zh ? `正在前往 ${localizedProvider}…` : `Redirecting to ${providerLabel}…`
  const sub = zh
    ? '如果浏览器没有自动跳转，请点击下方按钮继续。'
    : 'If your browser does not redirect automatically, click below to continue.'
  const cta = zh ? `继续前往 ${localizedProvider}` : `Continue to ${providerLabel}`
  const body = `
    <div class="hero">
      <div class="brand-row">${renderBrandMark(56)}</div>
      <h1>${escapeHtml(heading)}</h1>
      <p class="sub">${escapeHtml(sub)}</p>
    </div>
    <a class="btn btn-primary" href="${safeUrl}">${escapeHtml(cta)}</a>
  `
  const footer = `<p class="outer-note">${LOCK_ICON}<span>DS Bot Account</span></p>`
  return pageShell(title, body, footer, {
    lang,
    extraHead: `<meta http-equiv="refresh" content="0;url=${safeUrl}">`,
  })
}

export function renderDeviceStatusPage({ ok, title, message, lang = 'en', scriptNonce = null }) {
  const interactive = sanitizeScriptNonce(scriptNonce) !== null
  const body = `
    <div class="mark-hero">${renderWhaleMark({ size: 76, badge: ok ? 'ok' : 'err', hero: true, interactive })}</div>
    <h1>${escapeHtml(title)}</h1>
    <p class="sub sub-final">${escapeHtml(message)}</p>
  `
  return handoffPageShell(title, body, { lang, centered: true, showBrandRow: false, scriptNonce, okState: Boolean(ok) })
}
