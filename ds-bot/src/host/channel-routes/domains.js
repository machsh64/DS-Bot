// Domain delegation route factories: secrets, connectors, API, capabilities, schedules,
// memory, learning, mobile, IM, local agents, DeepSeek services, and updates.

export function secretRoutes(rt) {
  const names = [
    'secret-set', 'secret-allow', 'secret-cancel', 'secret-update', 'secret-delete',
    'secret-store', 'secret-unlock', 'secret-encrypt', 'secret-decrypt', 'secret-refresh-external',
  ]
  const readOnly = new Set(['secret-store', 'secret-unlock', 'secret-refresh-external'])
  return Object.fromEntries(names.map(endpoint => [
    endpoint,
    {
      ...(readOnly.has(endpoint) ? { readOnly: true } : {}),
      handler: async ({ body }) => {
        await rt.load()
        return await rt.secretEndpoint(endpoint, body)
      },
    },
  ]))
}

export function connectorRoutes(rt) {
  const names = [
    'connector-connect', 'connector-disconnect', 'connector-retry', 'connector-sign-in-code',
    'connector-cancel', 'connector-client', 'connector-set', 'connector-add', 'connector-remove',
    'connector-import-scan', 'connector-import', 'connector-request-cancel',
    'mail-account-add', 'mail-account-remove', 'mail-rule-set', 'mail-send-answer', 'mail-sign-in-code',
  ]
  return Object.fromEntries(names.map(endpoint => [
    endpoint,
    {
      handler: async ({ body }) => {
        await rt.load()
        return await rt.connectorEndpoint(endpoint, body)
      },
    },
  ]))
}

export function apiRoutes(rt) {
  const names = [
    'api-set', 'api-token-create', 'api-token-update', 'api-token-revoke', 'api-audit', 'api-audit-clear',
  ]
  const readOnly = new Set(['api-audit'])
  return Object.fromEntries(names.map(endpoint => [
    endpoint,
    {
      ...(readOnly.has(endpoint) ? { readOnly: true } : {}),
      handler: async ({ body }) => {
        await rt.load()
        return await rt.apiEndpoint(endpoint, body)
      },
    },
  ]))
}

export function capabilityRoutes(rt) {
  const names = ['capability-save', 'capability-delete', 'capability-approve', 'bot-capability']
  return Object.fromEntries(names.map(endpoint => [
    endpoint,
    {
      handler: async ({ body }) => {
        await rt.load()
        return await rt.capabilityEndpoint(endpoint, body)
      },
    },
  ]))
}

export function scheduleRoutes(rt) {
  const names = ['schedules', 'schedule-enable', 'schedule-create', 'schedule-delete', 'schedule-pause']
  const readOnly = new Set(['schedules'])
  return Object.fromEntries(names.map(endpoint => [
    endpoint,
    {
      ...(readOnly.has(endpoint) ? { readOnly: true } : {}),
      handler: async ({ body, remote }) => {
        await rt.load()
        return await rt.scheduleEndpoint(endpoint, body, { remote })
      },
    },
  ]))
}

export function memoryRoutes(rt) {
  const names = [
    'memory-view', 'memory-ask', 'memory-pin', 'memory-tidy-undo', 'memory-layer',
    'memory-move', 'memory-forget', 'memory-history', 'memory-restore',
  ]
  const readOnly = new Set(['memory-view', 'memory-history'])
  return Object.fromEntries(names.map(endpoint => [
    endpoint,
    {
      ...(readOnly.has(endpoint) ? { readOnly: true } : {}),
      handler: async ({ body }) => {
        await rt.load()
        return await rt.memoryEndpoint(endpoint, body)
      },
    },
  ]))
}

export function learningRoutes(rt) {
  return {
    'learning-answer': {
      handler: async ({ body }) => {
        await rt.load()
        return await rt.learningEndpoint('learning-answer', body)
      },
    },
  }
}

export function mobileRoutes(rt, ch) {
  const simpleReadNames = ['hello', 'notices', 'avatar', 'room-chat', 'usage-summary']
  const simpleWriteNames = ['memory-edit', 'memory-add']
  const routes = {}
  for (const endpoint of simpleReadNames) {
    routes[endpoint] = {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return await rt.mobileEndpoint(endpoint, body)
      },
    }
  }
  for (const endpoint of simpleWriteNames) {
    routes[endpoint] = {
      handler: async ({ body }) => {
        await rt.load()
        return await rt.mobileEndpoint(endpoint, body)
      },
    }
  }
  routes['file-download'] = {
    readOnly: true,
    handler: async ({ body, meta }) => {
      await rt.load()
      return await rt.mobileEndpoint('file-download', body, { supportsBinary: meta?.supportsBinary === true })
    },
  }
  routes['markdown-image'] = {
    readOnly: true,
    handler: async ({ body, remote, meta }) => {
      await rt.load()
      return await rt.mobileEndpoint('markdown-image', body, { allowAgentArtifacts: !remote, supportsBinary: meta?.supportsBinary === true, remote })
    },
  }
  routes.image = {
    readOnly: true,
    handler: async ({ body, remote, meta }) => {
      if (remote && body?.parent != null && String(body.parent).trim() !== '') {
        throw ch.fail('Session logs are read on the computer', 'bot/refused')
      }
      await rt.load()
      return await rt.mobileEndpoint('image', body, { supportsBinary: meta?.supportsBinary === true, remote })
    },
  }
  return routes
}

export function imRoutes(rt) {
  const names = [
    'im-add', 'im-update', 'im-remove', 'im-pair', 'im-unpair',
    'im-chat', 'im-retry', 'im-login-start', 'im-login-wait',
  ]
  return Object.fromEntries(names.map(endpoint => [
    endpoint,
    {
      handler: async ({ body }) => {
        await rt.load()
        return await rt.imEndpoint(endpoint, body)
      },
    },
  ]))
}

export function localAgentRoutes(rt) {
  const names = [
    'local-agents', 'local-agent-models', 'local-agent-quota', 'local-agent-quotas',
    'local-agent-refresh', 'local-agent-add', 'local-agent-update', 'local-agent-remove',
    'local-agent-profile-add', 'local-agent-profile-update', 'local-agent-profile-remove',
  ]
  const readOnly = new Set(['local-agents', 'local-agent-models', 'local-agent-quota', 'local-agent-quotas'])
  return Object.fromEntries(names.map(endpoint => [
    endpoint,
    {
      ...(readOnly.has(endpoint) ? { readOnly: true } : {}),
      handler: async ({ body }) => {
        await rt.load()
        return await rt.localAgentsEndpoint(endpoint, body)
      },
    },
  ]))
}

export function deepseekRoutes(rt) {
  const names = ['deepseek-services', 'deepseek-services-config', 'deepseek-synthesize']
  const readOnly = new Set(['deepseek-services', 'deepseek-synthesize'])
  return Object.fromEntries(names.map(endpoint => [
    endpoint,
    {
      ...(readOnly.has(endpoint) ? { readOnly: true } : {}),
      handler: async ({ body, signal }) => await rt.deepseekEndpoint(endpoint, body, signal),
    },
  ]))
}

export function updateRoutes(rt, ch) {
  return {
    'update-check': {
      readOnly: true,
      handler: async ({ body, remote }) => {
        const fresh = body.fresh === true
        const checked = await rt.updateCheck({ fresh })
        return {
          ...checked,
          ...(remote ? { rollbackSupported: false } : {}),
          dsh: (await rt.dshUpdateCheck?.({ fresh })) ?? null,
        }
      },
    },
    'update-install': {
      readOnly: true,
      handler: () => rt.updateStart(),
    },
    'update-versions': {
      readOnly: true,
      handler: async ({ body, remote }) => {
        if (remote) throw ch.fail('Version rollback is only available on this computer', 'bot/refused')
        return await rt.updateVersions({ fresh: body.fresh === true })
      },
    },
    'update-rollback': {
      handler: async ({ body, remote }) => {
        if (remote) throw ch.fail('Version rollback is only available on this computer', 'bot/refused')
        if (typeof body.version !== 'string' || body.version.trim() === '') {
          throw ch.fail('Version is required', 'bot/invalid')
        }
        return await rt.updateRollback(body.version)
      },
    },
    'release-notes-claim': {
      handler: async ({ body, remote }) => {
        if (remote) throw ch.fail('Release notes can only be claimed on this computer', 'bot/refused')
        return await rt.claimReleaseNotes(body.version)
      },
    },
    'dsh-update-install': {
      readOnly: true,
      handler: () => rt.dshUpdateStart?.(),
    },
    'repo-stars': {
      readOnly: true,
      handler: async () => await rt.repoStars(),
    },
  }
}
