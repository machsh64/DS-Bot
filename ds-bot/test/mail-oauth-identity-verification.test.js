// Regression tests verifying Google OAuth mail sign-in fails closed whenever
// Google userinfo cannot verify the authorized mailbox identity, preventing
// tokens for account B from overwriting an existing account A's credentials or
// active session via form-address fallback.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { install } from '../src/host/connectors/mail/index.js'
import { mailSecretName } from '../src/host/connectors/mail/presets.js'

const GOOGLE_AS_METADATA = {
  issuer: 'https://accounts.google.com',
  authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  token_endpoint: 'https://oauth2.googleapis.com/token',
  token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
}

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
})

function withGoogleOAuthEnv(t) {
  const prevId = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
  const prevSecret = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = 'google-verify-test-client'
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = 'google-verify-test-secret'
  t.after(() => {
    if (prevId === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = prevId
    if (prevSecret === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = prevSecret
  })
}

function createHarness(t, {
  initialAccounts,
  initialSecrets,
  tokenResponse = () => json({
    access_token: 'tok-from-oauth-exchange',
    refresh_token: 'ref-from-oauth-exchange',
    expires_in: 3600,
    token_type: 'Bearer',
  }),
  userinfoResponse,
} = {}) {
  const secrets = new Map(Object.entries(initialSecrets ?? {}))
  const writeSecretCalls = []
  const deletedSecrets = []
  const warnings = []
  let saveCalls = 0
  let settleCalls = 0

  const state = {
    connectors: {
      mail: {
        accounts: structuredClone(initialAccounts ?? {}),
      },
    },
  }

  let currentUserinfoHandler = userinfoResponse
  let currentTokenHandler = tokenResponse

  const mailFetch = async (url, init) => {
    const href = String(url)
    if (href.includes('.well-known/oauth-authorization-server') || href.includes('.well-known/openid-configuration')) {
      return json(GOOGLE_AS_METADATA)
    }
    if (href === 'https://oauth2.googleapis.com/token') {
      return currentTokenHandler(url, init)
    }
    if (href === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return currentUserinfoHandler(url, init)
    }
    return new Response('not found', { status: 404 })
  }

  const rt = {
    state,
    readOnly: () => undefined,
    loadSecrets: async () => {},
    secretValue: key => secrets.get(key),
    secretEndpoint: async (endpoint, body) => {
      if (endpoint === 'secret-delete') {
        deletedSecrets.push(body.name)
        secrets.delete(body.name)
      }
    },
    save: async () => { saveCalls += 1 },
    warn: (...args) => warnings.push(args),
    addTeamTool: () => {},
    removeTeamTool: () => {},
    config: { mail: { fetch: mailFetch } },
  }

  const host = {
    secrets: {
      writeSecret: async (name, value, purpose) => {
        writeSecretCalls.push({ name, value, purpose })
        secrets.set(name, value)
      },
    },
    settleRequests: async () => { settleCalls += 1 },
    reason: error => String(error?.message ?? error),
  }

  const mail = install(rt, host)
  t.after(() => mail.dispose())

  return {
    mail,
    rt,
    state,
    secrets,
    writeSecretCalls,
    deletedSecrets,
    warnings,
    get saveCalls() { return saveCalls },
    get settleCalls() { return settleCalls },
    setUserinfoHandler(fn) { currentUserinfoHandler = fn },
    setTokenHandler(fn) { currentTokenHandler = fn },
  }
}

function attachActiveSession(mail, accountId, kind = 'gmail') {
  let closeCalls = 0
  const session = {
    kind,
    usable: true,
    async close() {
      closeCalls += 1
      session.usable = false
    },
  }
  mail._internals.sessions.set(accountId, session)
  return {
    session,
    get closeCalls() { return closeCalls },
  }
}

async function startGoogleSignIn(mail, address) {
  const view = await mail.endpoint('mail-account-add', {
    ...(address !== undefined ? { address } : {}),
    google: true,
  })
  assert.ok(Array.isArray(view.pending) && view.pending.length > 0, 'beginGoogle must publish pending browser URL')
  const authUrl = new URL(view.pending[0].url)
  const redirectUri = authUrl.searchParams.get('redirect_uri')
  const oauthState = authUrl.searchParams.get('state')
  return { authUrl, redirectUri, oauthState }
}

test('Google OAuth fails closed on userinfo failures without overwriting existing account A credentials, record, or active session', async (t) => {
  withGoogleOAuthEnv(t)

  const alice = 'alice@example.com'
  const aliceTokenKey = mailSecretName(alice, 'TOKEN')
  const aliceRefreshKey = mailSecretName(alice, 'REFRESH')
  const aliceAccount = { id: 'g-alice', address: alice, provider: 'gmail', auth: 'google', createdAt: 1000 }

  const failureCases = [
    {
      name: 'userinfo timeout',
      handler: async () => { throw new DOMException('Google userinfo timed out', 'TimeoutError') },
      expectedError: /timed out/i,
    },
    {
      name: 'userinfo HTTP 500',
      handler: async () => new Response('upstream failure', { status: 500 }),
      expectedError: /Google userinfo answered 500/,
    },
    {
      name: 'userinfo empty object (missing email)',
      handler: async () => json({}),
      expectedError: /Google did not say which account this is/,
    },
    {
      name: 'userinfo blank email',
      handler: async () => json({ email: '   ' }),
      expectedError: /Google did not say which account this is/,
    },
    {
      name: 'userinfo JSON null body',
      handler: async () => json(null),
      expectedError: /Google did not say which account this is/,
    },
    {
      name: 'userinfo invalid non-email string',
      handler: async () => json({ email: 'not-an-email' }),
      expectedError: /Google did not say which account this is/,
    },
    {
      name: 'userinfo explicitly unverified email_verified=false',
      handler: async () => json({ email: alice, email_verified: false }),
      expectedError: /Google did not say which account this is/,
    },
    {
      name: 'userinfo explicitly unverified verified_email=false',
      handler: async () => json({ email: alice, verified_email: false }),
      expectedError: /Google did not say which account this is/,
    },
  ]

  for (const scenario of failureCases) {
    await t.test(scenario.name, async (st) => {
      const h = createHarness(st, {
        initialAccounts: { 'g-alice': aliceAccount },
        initialSecrets: {
          [aliceTokenKey]: 'alice-token-original',
          [aliceRefreshKey]: 'alice-refresh-original',
        },
        tokenResponse: () => json({
          access_token: 'bob-token-leaked-if-fallback',
          refresh_token: 'bob-refresh-leaked-if-fallback',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
        userinfoResponse: scenario.handler,
      })

      const active = attachActiveSession(h.mail, 'g-alice', 'gmail')
      const { redirectUri, oauthState } = await startGoogleSignIn(h.mail, alice)

      await assert.rejects(
        () => h.mail.endpoint('mail-sign-in-code', {
          address: alice,
          input: `${redirectUri}?code=auth-code-bob&state=${oauthState}`,
        }),
        scenario.expectedError,
      )

      // Zero writes, zero saves, zero session invalidations, zero credential epoch bumps.
      assert.equal(h.writeSecretCalls.length, 0, 'must not write any secret when identity is unverified')
      assert.equal(h.deletedSecrets.length, 0, 'must not delete any secret when identity is unverified')
      assert.equal(h.saveCalls, 0, 'must not persist state when identity is unverified')
      assert.equal(h.settleCalls, 0, 'must not report connection success to bots')
      assert.equal(h.mail._internals.credentialEpochs.get(alice), undefined, 'must not bump credential epoch for form address')

      // Account A's secrets, account row, and live session must be 100% intact.
      assert.equal(h.secrets.get(aliceTokenKey), 'alice-token-original')
      assert.equal(h.secrets.get(aliceRefreshKey), 'alice-refresh-original')
      assert.deepEqual(h.state.connectors.mail.accounts, { 'g-alice': aliceAccount })
      assert.equal(h.mail._internals.sessions.get('g-alice'), active.session)
      assert.equal(active.session.usable, true)
      assert.equal(active.closeCalls, 0, 'active session for account A must not be invalidated or closed')

      // Pending attempt is cleared and connector view surfaces retryable failure state.
      const view = h.mail.mailView()
      assert.equal(view.pending, undefined)
      assert.equal(view.error, 'Could not connect')
      assert.deepEqual(view.accounts, [{ id: 'g-alice', address: alice, provider: 'gmail', auth: 'google', state: 'ready' }])
    })
  }
})

test('Google OAuth failure on existing password-auth account A preserves password secret and IMAP session', async (t) => {
  withGoogleOAuthEnv(t)

  const alice = 'alice@example.com'
  const alicePasswordKey = mailSecretName(alice, 'PASSWORD')
  const alicePasswordAccount = {
    id: 'm-alice',
    address: alice,
    provider: 'gmail',
    auth: 'password',
    imap: { host: 'imap.gmail.com', port: 993, secure: true },
    smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
    createdAt: 500,
  }

  const h = createHarness(t, {
    initialAccounts: { 'm-alice': alicePasswordAccount },
    initialSecrets: { [alicePasswordKey]: 'alice-app-password' },
    userinfoResponse: async () => new Response('service unavailable', { status: 503 }),
  })
  const activeImap = attachActiveSession(h.mail, 'm-alice', 'imap')
  const { redirectUri, oauthState } = await startGoogleSignIn(h.mail, alice)

  await assert.rejects(
    () => h.mail.endpoint('mail-sign-in-code', {
      address: alice,
      input: `${redirectUri}?code=C1&state=${oauthState}`,
    }),
    /Google userinfo answered 503/,
  )

  assert.equal(h.secrets.get(alicePasswordKey), 'alice-app-password')
  assert.equal(h.secrets.has(mailSecretName(alice, 'TOKEN')), false)
  assert.equal(h.deletedSecrets.length, 0)
  assert.equal(h.writeSecretCalls.length, 0)
  assert.equal(h.saveCalls, 0)
  assert.deepEqual(h.state.connectors.mail.accounts, { 'm-alice': alicePasswordAccount })
  assert.equal(h.mail._internals.sessions.get('m-alice'), activeImap.session)
  assert.equal(activeImap.closeCalls, 0)
})

test('Google OAuth loopback callback fails closed on userinfo error and allows clean retry', async (t) => {
  withGoogleOAuthEnv(t)

  const alice = 'alice@example.com'
  const aliceTokenKey = mailSecretName(alice, 'TOKEN')
  const aliceRefreshKey = mailSecretName(alice, 'REFRESH')
  const aliceAccount = { id: 'g-alice', address: alice, provider: 'gmail', auth: 'google', createdAt: 1000 }

  const h = createHarness(t, {
    initialAccounts: { 'g-alice': aliceAccount },
    initialSecrets: {
      [aliceTokenKey]: 'alice-token-original',
      [aliceRefreshKey]: 'alice-refresh-original',
    },
    tokenResponse: () => json({
      access_token: 'bob-token',
      refresh_token: 'bob-refresh',
      expires_in: 3600,
      token_type: 'Bearer',
    }),
    userinfoResponse: async () => new Response('bad gateway', { status: 502 }),
  })
  const active = attachActiveSession(h.mail, 'g-alice', 'gmail')

  const { redirectUri, oauthState } = await startGoogleSignIn(h.mail, alice)
  const callbackRes = await fetch(`${redirectUri}?code=C-loopback&state=${oauthState}`)
  assert.equal(callbackRes.status, 200)
  await callbackRes.text()

  // Wait for async loopback googleCode completion to settle into failed state.
  for (let i = 0; i < 200 && h.mail.mailView().error === undefined; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }

  assert.equal(h.mail.mailView().error, 'Could not connect')
  assert.equal(h.mail.mailView().pending, undefined)
  assert.ok(
    h.warnings.some(args => String(args.join(' ')).includes('Google userinfo answered 502')),
    'loopback failure must be logged cleanly',
  )
  assert.equal(h.writeSecretCalls.length, 0)
  assert.equal(h.saveCalls, 0)
  assert.equal(h.secrets.get(aliceTokenKey), 'alice-token-original')
  assert.equal(h.secrets.get(aliceRefreshKey), 'alice-refresh-original')
  assert.equal(h.mail._internals.sessions.get('g-alice'), active.session)
  assert.equal(active.closeCalls, 0)

  // Retry succeeds once userinfo returns the verified identity.
  h.setTokenHandler(() => json({
    access_token: 'alice-token-retried',
    refresh_token: 'alice-refresh-retried',
    expires_in: 3600,
    token_type: 'Bearer',
  }))
  h.setUserinfoHandler(async () => json({ email: alice, email_verified: true }))

  const retry = await startGoogleSignIn(h.mail, alice)
  assert.equal(h.mail.mailView().error, undefined, 'starting a retry must clear the previous failure')
  const afterRetry = await h.mail.endpoint('mail-sign-in-code', {
    address: alice,
    input: `${retry.redirectUri}?code=C-retry&state=${retry.oauthState}`,
  })
  assert.equal(afterRetry.error, undefined)
  assert.equal(afterRetry.pending, undefined)
  assert.equal(h.secrets.get(aliceTokenKey), 'alice-token-retried')
  assert.equal(h.secrets.get(aliceRefreshKey), 'alice-refresh-retried')
  assert.equal(active.closeCalls, 1, 'successful re-sign-in for account A invalidates A old session')
  assert.equal(h.saveCalls, 1)
})

test('Google OAuth binds verified account B without modifying existing account A when form address was A', async (t) => {
  withGoogleOAuthEnv(t)

  const alice = 'alice@example.com'
  const bob = 'bob@example.com'
  const aliceTokenKey = mailSecretName(alice, 'TOKEN')
  const aliceRefreshKey = mailSecretName(alice, 'REFRESH')
  const bobTokenKey = mailSecretName(bob, 'TOKEN')
  const bobRefreshKey = mailSecretName(bob, 'REFRESH')
  const aliceAccount = { id: 'g-alice', address: alice, provider: 'gmail', auth: 'google', createdAt: 1000 }

  const h = createHarness(t, {
    initialAccounts: { 'g-alice': aliceAccount },
    initialSecrets: {
      [aliceTokenKey]: 'alice-token-original',
      [aliceRefreshKey]: 'alice-refresh-original',
    },
    tokenResponse: () => json({
      access_token: 'bob-token-fresh',
      refresh_token: 'bob-refresh-fresh',
      expires_in: 3600,
      token_type: 'Bearer',
    }),
    userinfoResponse: async () => json({ email: 'Bob@Example.com', email_verified: true }),
  })
  const activeAlice = attachActiveSession(h.mail, 'g-alice', 'gmail')

  const { redirectUri, oauthState } = await startGoogleSignIn(h.mail, alice)
  const view = await h.mail.endpoint('mail-sign-in-code', {
    address: alice,
    input: `${redirectUri}?code=C-bob&state=${oauthState}`,
  })

  assert.equal(view.error, undefined)
  assert.equal(view.pending, undefined)
  assert.equal(view.accounts.length, 2, 'must keep account A and add verified account B')
  const bobRow = view.accounts.find(a => a.address === bob)
  const aliceRow = view.accounts.find(a => a.address === alice)
  assert.ok(bobRow && bobRow.id !== 'g-alice', 'account B must get its own account id')
  assert.deepEqual(aliceRow, { id: 'g-alice', address: alice, provider: 'gmail', auth: 'google', state: 'ready' })

  // Bob's credentials are saved under Bob; Alice's credentials and active session are untouched.
  assert.equal(h.secrets.get(bobTokenKey), 'bob-token-fresh')
  assert.equal(h.secrets.get(bobRefreshKey), 'bob-refresh-fresh')
  assert.equal(h.secrets.get(aliceTokenKey), 'alice-token-original')
  assert.equal(h.secrets.get(aliceRefreshKey), 'alice-refresh-original')
  assert.deepEqual(h.state.connectors.mail.accounts['g-alice'], aliceAccount)
  assert.equal(h.mail._internals.sessions.get('g-alice'), activeAlice.session)
  assert.equal(activeAlice.session.usable, true)
  assert.equal(activeAlice.closeCalls, 0, 'binding verified account B must not invalidate account A session')
  assert.equal(h.saveCalls, 1)
  assert.equal(h.settleCalls, 1)
})

test('Google OAuth updates existing account A normally when userinfo verifies account A (with or without email_verified field)', async (t) => {
  withGoogleOAuthEnv(t)

  const alice = 'alice@example.com'
  const aliceTokenKey = mailSecretName(alice, 'TOKEN')
  const aliceRefreshKey = mailSecretName(alice, 'REFRESH')
  const aliceAccount = { id: 'g-alice', address: alice, provider: 'gmail', auth: 'google', createdAt: 1000, error: 'Sign in again' }

  const h = createHarness(t, {
    initialAccounts: { 'g-alice': aliceAccount },
    initialSecrets: {
      [aliceTokenKey]: 'alice-token-old',
      [aliceRefreshKey]: 'alice-refresh-old',
    },
    tokenResponse: () => json({
      access_token: 'alice-token-v2',
      refresh_token: 'alice-refresh-v2',
      expires_in: 3600,
      token_type: 'Bearer',
    }),
    // Omit email_verified to ensure standard OIDC mocks / minimal responses are not over-rejected.
    userinfoResponse: async () => json({ email: 'ALICE@EXAMPLE.COM' }),
  })
  const activeAlice = attachActiveSession(h.mail, 'g-alice', 'gmail')

  const { redirectUri, oauthState } = await startGoogleSignIn(h.mail, alice)
  const view = await h.mail.endpoint('mail-sign-in-code', {
    address: alice,
    input: `${redirectUri}?code=C-alice&state=${oauthState}`,
  })

  assert.equal(view.error, undefined)
  assert.equal(view.pending, undefined)
  assert.equal(view.accounts.length, 1)
  assert.deepEqual(view.accounts[0], {
    id: 'g-alice',
    address: alice,
    provider: 'gmail',
    auth: 'google',
    state: 'ready',
  })
  assert.equal(h.state.connectors.mail.accounts['g-alice'].createdAt, 1000)
  assert.equal(h.secrets.get(aliceTokenKey), 'alice-token-v2')
  assert.equal(h.secrets.get(aliceRefreshKey), 'alice-refresh-v2')
  assert.equal(activeAlice.closeCalls, 1, 'updating verified account A must invalidate old session')
  assert.equal(h.mail._internals.sessions.has('g-alice'), false)
  assert.equal(h.saveCalls, 1)
  assert.equal(h.settleCalls, 1)
})
