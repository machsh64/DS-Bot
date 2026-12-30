// Bridges DSH's built-in `plugin_manager` tool through DS Bot's unified plugin runtime
// for Bot sessions (both Model Bots and Local-Agent Bots over LoopbackMcp).
// Zero new tools are added to Bot tool catalogs:
// - Read-only list_* actions read directly without DSH's danger-full-access prompt.
// - Every mutating action (bundle and entry-level) is gated behind DS Bot's mandatory
//   human-only approval, kill-list, consent, system-bundle, and slot-fallback guarantees.

function okResult(payload) {
  return { isError: false, value: JSON.stringify(payload) }
}

function failResult(code, message, extra = {}) {
  return {
    isError: false,
    value: JSON.stringify({
      changed: false,
      application: 'failed',
      error: { code, diagnostic: message },
      ...extra,
      nextStep: extra.nextStep ?? message,
    }),
  }
}

function parsePagination(args) {
  const offset = args.offset ?? 0
  const limit = args.limit ?? 25
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    return { error: 'offset must be a non-negative integer and limit must be an integer from 1 to 100.' }
  }
  return { offset, limit }
}

function packageNameFromModule(moduleName) {
  if (typeof moduleName !== 'string') return null
  const trimmed = moduleName.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('@')) {
    const parts = trimmed.split('/')
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null
  }
  return trimmed.split('/')[0] || null
}

function resolveDshItem(plugins, rawTarget) {
  const target = String(rawTarget ?? '').trim()
  if (!target) return { item: null, ambiguous: null }
  const dshOnly = plugins.filter(p => p.kind === 'dsh')
  const exact = dshOnly.find(p => p.id === target || p.packageName === target)
  if (exact) return { item: exact, ambiguous: null }

  const bare = target.startsWith('dsh:') ? target.slice('dsh:'.length) : target
  const candidates = dshOnly.filter(p =>
    p.id === `dsh:${bare}` || p.packageName === bare,
  )
  if (candidates.length === 1) return { item: candidates[0], ambiguous: null }
  if (candidates.length > 1) return { item: null, ambiguous: candidates.map(p => p.packageName || p.id) }

  const lower = bare.toLowerCase()
  const ci = dshOnly.filter(p =>
    p.id.toLowerCase() === lower
    || p.id.toLowerCase() === `dsh:${lower}`
    || (typeof p.packageName === 'string' && p.packageName.toLowerCase() === lower),
  )
  if (ci.length === 1) return { item: ci[0], ambiguous: null }
  if (ci.length > 1) return { item: null, ambiguous: ci.map(p => p.packageName || p.id) }
  return { item: null, ambiguous: null }
}

function formatApprovalCopy(bot, details) {
  const name = bot.name
  switch (details.action) {
    case 'install_bundle': {
      const label = details.item
        ? `${details.item.name} (${details.item.id}, spec ${details.spec})`
        : details.spec
      const slotEn = details.slot ? ` and switch the team "${details.slot}" slot to it` : ''
      const slotZh = details.slot ? `并切换团队的「${details.slot}」槽位` : ''
      const buildsEn = details.approvedBuilds?.length ? ` with persistent build-script approval for ${details.approvedBuilds.join(', ')} in this profile` : ''
      const buildsZh = details.approvedBuilds?.length ? `（并为此配置持久允许 ${details.approvedBuilds.join('、')} 的安装脚本）` : ''
      const regEn = details.registry ? ` from registry ${details.registry}` : ''
      const regZh = details.registry ? `（来源 ${details.registry}）` : ''
      const disabledEn = details.enableAfterInstall === false ? ' (installed disabled)' : ''
      const disabledZh = details.enableAfterInstall === false ? '（仅安装不启用）' : ''
      return {
        en: `Allow ${name} to install plugin ${label}${regEn}${slotEn}${buildsEn}${disabledEn}? Installed plugins can execute code in DS Bot for the whole team.`,
        zh: `允许 ${name} 安装插件 ${label}${regZh}${slotZh}${buildsZh}${disabledZh}吗？安装后的插件会在 DS Bot 中运行代码，并影响团队所有 Bot。`,
      }
    }
    case 'remove_bundle': {
      const label = `${details.item.name} (${details.item.packageName || details.item.id})`
      const slotEn = details.item.slot && details.slotFallback
        ? ` The team "${details.item.slot}" slot will reset to ${details.slotFallback}.`
        : ''
      const slotZh = details.item.slot && details.slotFallback
        ? `团队的「${details.item.slot}」槽位将恢复默认（${details.slotFallback}）。`
        : ''
      return {
        en: `Allow ${name} to uninstall plugin ${label}? This removes it from DS Bot for the whole team.${slotEn}`,
        zh: `允许 ${name} 卸载插件 ${label} 吗？这会为团队所有 Bot 移除该插件。${slotZh}`,
      }
    }
    case 'set_bundle': {
      const label = `${details.item.name} (${details.item.packageName || details.item.id})`
      if (details.enabled) {
        if (details.item.slot) {
          return {
            en: `Allow ${name} to enable plugin ${label} and switch the team "${details.item.slot}" slot to it?`,
            zh: `允许 ${name} 启用插件 ${label} 并将全团队的「${details.item.slot}」槽位切换为它吗？`,
          }
        }
        return {
          en: `Allow ${name} to enable plugin ${label} for the team?`,
          zh: `允许 ${name} 为团队启用插件 ${label} 吗？`,
        }
      }
      if (details.item.slot) {
        if (details.slotFallback) {
          if (details.item.slot === 'browser' && details.slotFallback === 'builtin:readonly') {
            return {
              en: `Allow ${name} to disable plugin ${label} and switch the team "browser" slot to read-only (builtin:readonly)?`,
              zh: `允许 ${name} 停用插件 ${label} 并将全团队的「browser」槽位切换为只读模式（builtin:readonly）吗？`,
            }
          }
          return {
            en: `Allow ${name} to disable plugin ${label} and reset the team "${details.item.slot}" slot to its default (${details.slotFallback})?`,
            zh: `允许 ${name} 停用插件 ${label} 并将全团队的「${details.item.slot}」槽位恢复默认（${details.slotFallback}）吗？`,
          }
        }
        return {
          en: `Allow ${name} to disable plugin ${label} and deactivate the team "${details.item.slot}" slot?`,
          zh: `允许 ${name} 停用插件 ${label} 并清空全团队的「${details.item.slot}」槽位吗？`,
        }
      }
      return {
        en: `Allow ${name} to disable plugin ${label} for the team?`,
        zh: `允许 ${name} 为团队停用插件 ${label} 吗？`,
      }
    }
    case 'set_plugin': {
      const label = details.moduleName ? `${details.target} (${details.moduleName})` : details.target
      return details.enabled
        ? {
            en: `Allow ${name} to enable plugin entry ${label} for the team?`,
            zh: `允许 ${name} 为团队启用插件项 ${label} 吗？`,
          }
        : {
            en: `Allow ${name} to disable plugin entry ${label} for the team?`,
            zh: `允许 ${name} 为团队停用插件项 ${label} 吗？`,
          }
    }
    case 'set_version_exemption': {
      return details.enabled
        ? {
            en: `Allow ${name} to grant a DSH version exemption for ${details.target} on runtime ${details.runtimeVersion}? Incompatible plugins can cause crashes or data loss.`,
            zh: `允许 ${name} 为 ${details.target}（运行时 ${details.runtimeVersion}）添加版本兼容豁免吗？不兼容的插件可能导致崩溃或数据丢失。`,
          }
        : {
            en: `Allow ${name} to revoke the DSH version exemption for ${details.target} on runtime ${details.runtimeVersion}?`,
            zh: `允许 ${name} 撤销 ${details.target}（运行时 ${details.runtimeVersion}）的版本兼容豁免吗？`,
          }
    }
    default:
      return {
        en: `Allow ${name} to change profile plugins?`,
        zh: `允许 ${name} 修改插件设置吗？`,
      }
  }
}

function unverifiableBridgeMessage(item) {
  const label = `${item.name} (${item.packageName || item.id})`
  const detail = item.error ? ` (${item.error})` : ''
  const shipped = item.removable === false
    || (typeof item.error === 'string' && item.error.includes('update or reinstall the desktop app'))
  const recovery = shipped
    ? 'Restart DS Bot and try again; if the problem persists, update or reinstall the desktop app.'
    : 'Remove and reinstall it instead.'
  return `${label} could not be verified safely${detail}. ${recovery}`
}

function sanitizeBundleRow(bundle, dsBotItem, slots) {
  const { meta: _meta, update: _update, listedByDefault: _listedByDefault, rows, ...rest } = bundle
  const slot = dsBotItem?.slot
  return {
    ...rest,
    ...(Array.isArray(rows) ? { rows: rows.map(({ meta: _rowMeta, ...declared }) => declared) } : {}),
    ...(dsBotItem ? { dsBotId: dsBotItem.id, dsBotStatus: dsBotItem.status } : {}),
    ...(slot ? { slot, slotActive: slots?.[slot]?.active ?? null } : {}),
  }
}

function attachNextStep(result, fallbackTarget) {
  if (!result || typeof result !== 'object') return result
  if (result.nextStep) return result
  if (result.application === 'restart-required') {
    const reason = result.restartReason ? ` (${result.restartReason})` : ''
    return {
      ...result,
      nextStep: `Tell the user to restart DS Bot to apply this change${reason}.`,
    }
  }
  if (result.application === 'overridden') {
    return {
      ...result,
      nextStep: 'Saved, but a higher-priority layer such as the agent preset overrides it; tell the user it is not in effect.',
    }
  }
  if (result.application === 'failed') {
    const diagnostic = result.error?.diagnostic || result.error?.code || `Could not update ${fallbackTarget}.`
    return { ...result, nextStep: diagnostic }
  }
  return result
}

export function installPluginManagerBridge(rt, api) {
  const { ctx } = rt
  let mutationQueue = Promise.resolve()
  const runSerialized = (fn) => {
    if (typeof rt.plugins?.runSerializedOp === 'function') return rt.plugins.runSerializedOp(fn)
    if (typeof api.runSerializedOp === 'function') return api.runSerializedOp(fn)
    return fn()
  }
  const enqueueMutation = (signal, fn) => {
    const assertNotAborted = () => {
      if (signal?.aborted) {
        throw Object.assign(new Error('The plugin operation was cancelled, so nothing changed.'), { code: 'bot/cancelled' })
      }
    }
    const execute = () => {
      assertNotAborted()
      return runSerialized(async () => {
        assertNotAborted()
        return await fn()
      })
    }
    const run = mutationQueue.then(execute, execute)
    mutationQueue = run.then(() => {}, () => {})
    return run
  }

  async function requestPluginApproval(exec, bot, details) {
    if (exec.signal?.aborted) {
      throw new Error('The approval was cancelled, so nothing changed.')
    }
    const approval = ctx.get?.('approval')
    if (approval === undefined || typeof rt.requestActionApproval !== 'function' || exec.agent?.session === undefined) {
      throw new Error('This plugin change needs the user\'s approval, and there is no way to ask here, so nothing changed. The user can make this change in Settings → Plugins.')
    }
    const displayReason = formatApprovalCopy(bot, details)
    let outcome
    try {
      outcome = await rt.requestActionApproval({
        agent: exec.agent,
        toolName: 'plugin_manager',
        ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
        reason: displayReason.en,
        displayReason,
        ...(exec.signal ? { signal: exec.signal } : {}),
      }, {
        kind: 'plugin',
        persistent: true,
        action: details.action,
        target: details.item?.packageName ?? details.item?.id ?? details.target ?? details.spec ?? '',
        ...(details.spec ? { spec: details.spec } : {}),
        ...(details.slot ? { slot: details.slot } : {}),
        ...(details.registry ? { registry: details.registry } : {}),
        ...(details.approvedBuilds?.length ? { approvedBuilds: details.approvedBuilds } : {}),
        ...(details.runtimeVersion ? { runtimeVersion: details.runtimeVersion } : {}),
        ...(typeof details.enabled === 'boolean' ? { enabled: details.enabled } : {}),
      })
    } catch (error) {
      const detail = typeof error?.message === 'string' && error.message.trim() ? ` (${error.message.trim()})` : ''
      throw new Error(`Could not request user approval${detail}, so nothing changed. The user can make this change in Settings → Plugins.`)
    }
    if (outcome === 'allowed-once') return
    if (outcome === 'rejected') {
      throw new Error('This plugin change was not approved (either rejected or approval prompts are disabled in this session), so nothing changed. The user can make this change in Settings → Plugins.')
    }
    if (outcome === 'cancelled') {
      throw new Error('The approval was cancelled, so nothing changed.')
    }
    throw new Error('The plugin change needed the user\'s approval, and no one could answer, so nothing changed. The user can make this change in Settings → Plugins.')
  }

  ctx.on('tools/execute', async function bridgeBotPluginManager(exec, next) {
    if (exec.name !== 'plugin_manager') return next()
    const agentId = exec.agent?.id
    if (!rt.isBotSession?.(agentId)) return next()

    const args = exec.arguments ?? {}
    const action = typeof args.action === 'string' ? args.action.trim() : ''

    if (rt.taskOwners?.has(agentId)) {
      return failResult('operation-error', 'Background tasks cannot manage plugins. Report back to your own chat so it can ask the user.')
    }

    const pluginManager = ctx.get?.('pluginManager')

    // Read-only listing actions bypass DSH's danger-full-access escalation prompt
    // so Bots can inspect installed bundles and plugin status without prompting the user.
    if (action === 'list_bundles') {
      const page = parsePagination(args)
      if (page.error) return failResult('invalid-spec', page.error)
      const view = await api.buildPluginsView({ signal: exec.signal })
      if (typeof pluginManager?.listBundles === 'function') {
        const rows = await pluginManager.listBundles()
        const slice = rows.slice(page.offset, page.offset + page.limit)
        const entries = slice.map((bundle) => {
          const dsBotItem = view.plugins.find(p => p.kind === 'dsh' && (p.packageName === bundle.name || p.id === `dsh:${bundle.name}`))
          return sanitizeBundleRow(bundle, dsBotItem, view.slots)
        })
        return okResult({
          entries,
          total: rows.length,
          nextOffset: page.offset + entries.length < rows.length ? page.offset + entries.length : null,
        })
      }
      const dshItems = view.plugins.filter(p => p.kind === 'dsh')
      const slice = dshItems.slice(page.offset, page.offset + page.limit)
      const entries = slice.map(item => ({
        name: item.packageName || item.id,
        official: Boolean(item.official),
        enabled: Boolean(item.active),
        installed: Boolean(item.installed),
        removable: Boolean(item.removable),
        ...(item.version ? { version: item.version } : {}),
        ...(item.description ? { description: item.description } : {}),
        ...(item.official && item.installSpec ? { installTarget: { spec: item.installSpec, ...(item.version ? { version: item.version } : {}) } } : {}),
        dsBotId: item.id,
        dsBotStatus: item.status,
        ...(item.slot ? { slot: item.slot, slotActive: view.slots?.[item.slot]?.active ?? null } : {}),
      }))
      return okResult({
        entries,
        total: dshItems.length,
        nextOffset: page.offset + entries.length < dshItems.length ? page.offset + entries.length : null,
      })
    }

    if (action === 'list_plugins') {
      const page = parsePagination(args)
      if (page.error) return failResult('invalid-spec', page.error)
      if (typeof pluginManager?.listPlugins !== 'function') {
        return failResult('operation-error', 'Plugin listing is unavailable in this environment.')
      }
      const rows = await pluginManager.listPlugins()
      const entries = rows.slice(page.offset, page.offset + page.limit).map(({ meta: _meta, ...row }) => row)
      return okResult({
        entries,
        total: rows.length,
        nextOffset: page.offset + entries.length < rows.length ? page.offset + entries.length : null,
      })
    }

    if (action === 'list_version_exemptions') {
      if (typeof pluginManager?.listVersionExemptions !== 'function') {
        return failResult('operation-error', 'Version exemption listing is unavailable in this environment.')
      }
      const runtimeVersion = await api.runtimeVersion?.()
      return okResult({
        ...(runtimeVersion ? { runtimeVersion } : {}),
        ...pluginManager.listVersionExemptions(),
      })
    }

    const isBundleMutation = action === 'install_bundle' || action === 'remove_bundle' || action === 'set_bundle'
    const isOtherMutation = action === 'set_plugin' || action === 'set_version_exemption'
    if (!isBundleMutation && !isOtherMutation) {
      return failResult('invalid-spec', `Unsupported plugin_manager action "${action}".`)
    }

    await rt.load()
    const bot = rt.botOf(rt.selfOf(agentId))
    if (!bot) {
      return failResult('operation-error', 'Only a Bot session can manage plugins through this bridge.')
    }
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) {
      return failResult('operation-error', `Cannot manage plugins right now. ${readOnly}`)
    }

    const rawTarget = typeof args.target === 'string' ? args.target.trim() : ''
    if (!rawTarget) {
      return failResult('invalid-spec', `target is required for ${action}.`)
    }

    if (action === 'set_version_exemption') {
      const runtimeVersion = typeof args.runtimeVersion === 'string' ? args.runtimeVersion.trim() : ''
      if (!runtimeVersion || typeof args.enabled !== 'boolean') {
        return failResult('invalid-spec', 'target (package-name@version), runtimeVersion, and enabled (boolean) are required for set_version_exemption.')
      }
      const targetPkg = rawTarget.replace(/^dsh(?:-pkg)?:/, '')
      const targetBarePkg = api.packageNameForSpec?.(targetPkg) ?? targetPkg
      let targetsReservedCuaComponent = Boolean(
        api.isReservedCuaPackage?.(targetPkg)
        || api.isReservedCuaComponentPackage?.(targetPkg),
      )
      if (!targetsReservedCuaComponent && typeof pluginManager?.listBundles === 'function') {
        try {
          const liveBundles = await pluginManager.listBundles()
          const cuaBundle = liveBundles.find(bundle => api.isReservedCuaPackage?.(bundle))
          if (cuaBundle && Array.isArray(cuaBundle.rows)) {
            targetsReservedCuaComponent = cuaBundle.rows.some(row => packageNameFromModule(row?.moduleName) === targetBarePkg)
          }
        } catch { /* fall back to static check */ }
      }
      if (targetsReservedCuaComponent) {
        return failResult('management-required', api.reservedCuaError || 'Computer use is managed in Settings → Tools → Computer use (and Engine plugins).')
      }
      if (args.enabled && args.acceptRisk !== true) {
        return failResult('operation-error', 'Granting a version exemption requires acceptRisk: true after warning the user about crash and data-loss risk and getting their explicit permission.')
      }
      if (typeof pluginManager?.setVersionExemption !== 'function') {
        return failResult('operation-error', 'Version exemption management is unavailable in this environment.')
      }
      try {
        await requestPluginApproval(exec, bot, {
          action,
          target: rawTarget,
          runtimeVersion,
          enabled: args.enabled,
        })
      } catch (error) {
        return failResult('operation-error', error.message)
      }
      try {
        const result = await enqueueMutation(
          exec.signal,
          () => pluginManager.setVersionExemption(rawTarget, runtimeVersion, args.enabled, args.acceptRisk),
        )
        return okResult(attachNextStep(result, rawTarget))
      } catch (error) {
        return failResult('operation-error', error?.message || 'Could not update version exemption.')
      }
    }

    const view = await api.buildPluginsView({ signal: exec.signal })

    if (action === 'set_plugin') {
      if (typeof args.enabled !== 'boolean') {
        return failResult('invalid-spec', 'enabled (boolean) is required for set_plugin.')
      }
      if (typeof pluginManager?.listPlugins !== 'function' || typeof pluginManager?.setPluginEnabled !== 'function') {
        return failResult('operation-error', 'Plugin entry management is unavailable in this environment.')
      }
      const pluginsList = await pluginManager.listPlugins()
      const entry = pluginsList.find(row => row.entryId === rawTarget)
      if (!entry) {
        return failResult('unknown-plugin', `Plugin entry "${rawTarget}" was not found. Call list_plugins and retry with an exact entryId.`)
      }
      if (entry.readOnlyReason) {
        return failResult(entry.readOnlyReason, `Plugin entry "${rawTarget}" cannot be modified (${entry.readOnlyReason}).`)
      }
      const bundlesList = typeof pluginManager.listBundles === 'function' ? await pluginManager.listBundles() : []
      const entryBundleHint = (typeof entry.bundleName === 'string' && entry.bundleName.trim())
        || (typeof entry.bundle === 'string' && entry.bundle.trim())
        || null
      const modulePkg = packageNameFromModule(entry.moduleName)
      const owningBundle = (() => {
        if (rawTarget) {
          const exactEntry = bundlesList.find(b => Array.isArray(b?.rows) && b.rows.some(r => r?.entryId === rawTarget))
          if (exactEntry) return exactEntry
        }
        if (entry.patchId) {
          const exactPatch = bundlesList.find(b => Array.isArray(b?.rows) && b.rows.some(r => r?.rowId === entry.patchId))
          if (exactPatch) return exactPatch
        }
        if (entryBundleHint) {
          const byHint = bundlesList.find(b => b?.name === entryBundleHint)
          if (byHint) return byHint
        }
        if (entry.moduleName) {
          const byModule = bundlesList.find(b => b?.name === entry.moduleName)
          if (byModule) return byModule
        }
        if (modulePkg) {
          const byPkg = bundlesList.find(b => b?.name === modulePkg)
          if (byPkg) return byPkg
        }
        if (entry.moduleName) {
          const moduleMatches = bundlesList.filter(b => Array.isArray(b?.rows) && b.rows.some(r => r?.moduleName === entry.moduleName))
          if (moduleMatches.length === 1) return moduleMatches[0]
        }
        return null
      })()
      const ownerPkg = owningBundle?.name ?? entryBundleHint ?? modulePkg
      const ownerCandidates = [...new Set([
        owningBundle?.name,
        ownerPkg,
        modulePkg,
        entry.moduleName,
      ].filter(Boolean))]
      if (
        (owningBundle && api.isReservedCuaPackage?.(owningBundle))
        || (ownerPkg && (api.isReservedCuaPackage?.(ownerPkg) || api.isReservedCuaComponentPackage?.(ownerPkg)))
      ) {
        return failResult('management-required', api.reservedCuaError || 'Computer use is managed in Settings → Tools → Computer use (and Engine plugins).')
      }
      if ((owningBundle && api.isSystemPackage?.(owningBundle)) || ownerCandidates.some(pkg => api.isSystemPackage?.(pkg))) {
        return failResult('management-required', `"${rawTarget}" belongs to host system bundle "${ownerPkg || owningBundle?.name}" and cannot be changed.`)
      }
      if (args.enabled && ownerCandidates.some(pkg => api.isBlockedEnginePackage?.(pkg))) {
        return failResult('management-required', `"${rawTarget}" belongs to blocked engine bundle "${ownerPkg || owningBundle?.name || modulePkg || entry.moduleName}" and cannot be enabled as a plugin.`)
      }
      if (args.enabled && !owningBundle) {
        return failResult(
          'operation-error',
          `Could not resolve an installed owning bundle for "${rawTarget}", so DS Bot cannot verify its security or slot status before enabling. Ask the user to manage it in Settings → Plugins.`,
        )
      }
      const ownerItem = ownerPkg ? resolveDshItem(view.plugins, ownerPkg).item : null
      if (ownerItem?.slot) {
        return failResult(
          'operation-error',
          `"${rawTarget}" belongs to slot-managed bundle "${ownerItem.packageName || ownerItem.id}" (slot "${ownerItem.slot}"). Use set_bundle on "${ownerItem.packageName || ownerItem.id}" so DS Bot keeps team slots in sync.`,
        )
      }
      if (args.enabled && ownerItem?.status === 'killed') {
        return failResult('operation-error', `${ownerItem.name} (${ownerItem.packageName || ownerItem.id}) is disabled by the kill list and cannot be enabled.`)
      }
      if (args.enabled && ownerItem?.status === 'consent-required') {
        return failResult('operation-error', `${ownerItem.name} (${ownerItem.packageName || ownerItem.id}) changed since last approval; tell the user to approve it in Settings → Plugins before enabling.`)
      }
      if (args.enabled && ownerItem?.status === 'unverifiable') {
        return failResult('operation-error', unverifiableBridgeMessage(ownerItem))
      }
      if (args.enabled && (ownerItem?.unsupportedPlatform || owningBundle?.error?.code === 'unsupported-platform')) {
        return failResult('unsupported-platform', ownerItem?.error || 'Not supported on this platform.')
      }
      try {
        await requestPluginApproval(exec, bot, {
          action,
          target: rawTarget,
          moduleName: entry.moduleName,
          enabled: args.enabled,
        })
      } catch (error) {
        return failResult('operation-error', error.message)
      }
      try {
        const result = await enqueueMutation(exec.signal, async () => {
          const usePreEnableGate = args.enabled && typeof rt.plugins?.enableDshPluginGated === 'function'
          const beforeTools = args.enabled && !usePreEnableGate && ownerPkg ? rt.plugins?.snapshotHostToolNames?.() : null
          const res = usePreEnableGate
            ? await rt.plugins.enableDshPluginGated(rawTarget, { row: entry, deferUnmask: true })
            : await pluginManager.setPluginEnabled(rawTarget, args.enabled)
          const resApp = res?.application ?? res?.outcome
          if (args.enabled && (resApp === 'applied' || resApp === 'restart-required')) {
            if (resApp === 'applied' && !usePreEnableGate && ownerPkg) {
              await rt.plugins?.recordExternalBundleTools?.(ownerPkg, beforeTools).catch((error) => {
                rt.warn?.('ds-bot: capture tools after set_plugin failed: %s', error)
              })
            }
            const genBefore = rt.plugins?.enforcementGeneration?.() ?? 0
            await rt.reconcilePlugins?.().catch((error) => {
              rt.warn?.('ds-bot: reconcile after set_plugin failed: %s', error)
            })
            const synced = await rt.plugins?.syncExternalPluginToggle?.(rawTarget, true, res, {
              beforeTools: resApp === 'applied' ? beforeTools : null,
              ownerPkg,
              enforcementGenBefore: genBefore,
            }).catch((error) => {
              rt.warn?.('ds-bot: sync after set_plugin failed: %s', error)
              return null
            })
            if (synced?.maskCleared) {
              await rt.reconcilePlugins?.().catch((error) => {
                rt.warn?.('ds-bot: post-unmask reconcile after set_plugin failed: %s', error)
              })
            }
          } else {
            await rt.plugins?.syncExternalPluginToggle?.(rawTarget, args.enabled, res, { beforeTools, ownerPkg }).catch((error) => {
              rt.warn?.('ds-bot: sync after set_plugin failed: %s', error)
            })
            await rt.reconcilePlugins?.().catch((error) => {
              rt.warn?.('ds-bot: reconcile after set_plugin failed: %s', error)
            })
          }
          return res
        })
        return okResult(attachNextStep(result, rawTarget))
      } catch (error) {
        return failResult('operation-error', error?.message || 'Could not update plugin entry state.')
      }
    }

    let resolved = resolveDshItem(view.plugins, rawTarget)
    if (!resolved.item && !resolved.ambiguous) {
      const aliasTargetId = api.resolveCatalogIdForPackage?.(rawTarget.replace(/^dsh(?:-pkg)?:/, ''))
      if (aliasTargetId) resolved = resolveDshItem(view.plugins, aliasTargetId)
    }
    if (resolved.ambiguous) {
      return failResult('operation-error', `"${rawTarget}" matches multiple plugins: ${resolved.ambiguous.join(', ')}. Pass an exact bundle package name from list_bundles.`)
    }
    const item = resolved.item

    if (action === 'install_bundle') {
      const enableAfterInstall = args.enabled !== false
      const registry = (typeof args.registry === 'string' && args.registry.trim() ? args.registry.trim() : undefined)
        || (typeof item?.installRegistry === 'string' && item.installRegistry.trim() ? item.installRegistry.trim() : undefined)
      const approvedBuilds = Array.isArray(args.approvedBuilds)
        ? [...new Set(args.approvedBuilds.map(entry => String(entry ?? '').trim()).filter(Boolean))]
        : []

      const bareTarget = rawTarget.replace(/^dsh(?:-pkg)?:/, '')
      const installSpec = item ? (item.installSpec || item.packageName || rawTarget) : rawTarget
      const specForCandidates = item ? installSpec : bareTarget
      const specPkg = api.packageNameForSpec?.(specForCandidates)
      const specTargets = api.packageNamesForSpec?.(specForCandidates) ?? []
      const candidatePkgs = [
        bareTarget,
        item?.packageName,
        specPkg,
        ...specTargets,
      ].filter(Boolean)
      if (candidatePkgs.some(pkg => api.isReservedCuaPackage?.(pkg)) || api.isReservedCuaPackage?.(installSpec)) {
        return failResult('management-required', api.reservedCuaError || 'Computer use is managed in Settings → Tools → Computer use (and Engine plugins).')
      }
      if (candidatePkgs.some(pkg => api.isSystemPackage?.(pkg))) {
        return failResult('management-required', `"${rawTarget}" is a host system bundle and cannot be installed as a plugin.`)
      }
      if (candidatePkgs.some(pkg => api.isBlockedEnginePackage?.(pkg))) {
        return failResult('management-required', `"${rawTarget}" is a blocked engine bundle and cannot be installed as a plugin.`)
      }
      if (item && api.isBundleInstalled(item.packageName)) {
        return failResult(
          'already-installed',
          `${item.name} (${item.packageName || item.id}) is already installed. Call remove_bundle first to reinstall, or set_bundle to enable/disable it.`,
        )
      }
      if (!item) {
        if (specPkg && api.isBundleInstalled(specPkg)) {
          const already = view.plugins.find(p => p.packageName === specPkg)
          if (already) {
            return failResult(
              'already-installed',
              `${already.name} (${already.packageName || already.id}) is already installed. Call remove_bundle first to reinstall, or set_bundle to enable/disable it.`,
            )
          }
        }
      }
      if (!api.canInstallBundles()) {
        const safeBare = !registry && !installSpec.startsWith('-') && /^[A-Za-z0-9@._/:#+-]+$/.test(installSpec)
        const safePath = !registry && !installSpec.startsWith('-') && /^[A-Za-z0-9@._/:#+-]+&path:[A-Za-z0-9._/-]+$/.test(installSpec)
          && installSpec.slice(installSpec.indexOf('&path:') + 6).split('/').every(seg => seg && seg !== '.' && seg !== '..')
        const hint = safeBare
          ? ` Tell the user to install manually via: dsh plugin --profile <profile> add ${installSpec}`
          : (safePath ? ` Tell the user to install manually via: dsh plugin --profile <profile> add "${installSpec}"` : '')
        return failResult('operation-error', `Plugin installation is unavailable in this environment.${hint}`)
      }
      try {
        await api.assertInstallAllowed({ id: item?.id, spec: installSpec, signal: exec.signal })
      } catch (error) {
        return failResult('operation-error', error?.message || 'Plugin is blocked by the kill list.')
      }

      const effectiveSlot = enableAfterInstall
        ? (item?.slot ?? api.inferredSlotForSpec?.(installSpec) ?? null)
        : null
      try {
        await requestPluginApproval(exec, bot, {
          action,
          item,
          spec: installSpec,
          ...(effectiveSlot ? { slot: effectiveSlot } : {}),
          ...(registry ? { registry } : {}),
          ...(approvedBuilds.length > 0 ? { approvedBuilds } : {}),
          enableAfterInstall,
        })
      } catch (error) {
        return failResult('operation-error', error.message)
      }

      try {
        const out = await enqueueMutation(exec.signal, () => api.installPlugin({
          ...(item ? { id: item.id } : {}),
          spec: installSpec,
          ...(approvedBuilds.length > 0 ? { approvedBuilds } : {}),
          ...(registry ? { registry } : {}),
          enableAfterInstall,
        }))
        const result = out?.result
        const nextPlugins = out?.view?.plugins ?? []
        const after = (item ? resolveDshItem(nextPlugins, item.id).item : null)
          ?? (result?.bundle ? resolveDshItem(nextPlugins, result.bundle).item : null)
        const pending = api.pendingRestartFor?.(result?.bundle || after?.packageName)
        const application = pending || result?.application === 'restart-required' || after?.status === 'restart-required'
          ? 'restart-required'
          : result?.application === 'overridden'
            ? 'overridden'
            : 'applied'
        const restartReason = result?.restartReason || after?.restartReason || pending?.reason || undefined
        const nextStep = after?.unsupportedPlatform
          ? `Installed disabled because this plugin is not supported on this platform${after.error ? ` (${after.error})` : ''}.`
          : application === 'restart-required'
            ? `Tell the user to restart DS Bot to finish loading this plugin${restartReason ? ` (${restartReason})` : ''}.`
            : application === 'overridden'
              ? 'Installed, but a higher-priority layer such as the agent preset overrides activation; tell the user it is not in effect.'
              : after?.status === 'consent-required'
                ? `Installed disabled and requires consent approval in Settings → Plugins${after.error ? ` (${after.error})` : ''}.`
                : after?.status === 'error' || after?.status === 'killed' || after?.status === 'unverifiable'
                  ? `Plugin installed with status ${after.status}${after.error ? `: ${after.error}` : ''}.`
                  : undefined
        return okResult({
          changed: true,
          application,
          stage: 'install',
          target: installSpec,
          ...(result?.bundle ? { bundle: result.bundle } : {}),
          ...(after?.slot ? { slot: after.slot, slotActive: out?.view?.slots?.[after.slot]?.active } : {}),
          ...(restartReason ? { restartReason } : {}),
          ...(nextStep ? { nextStep } : {}),
        })
      } catch (error) {
        if (Array.isArray(error?.details?.pendingBuilds) && error.details.pendingBuilds.length > 0) {
          return failResult('operation-error', error.message || 'Build scripts require approval.', {
            pendingBuilds: error.details.pendingBuilds,
            nextStep: `Ask the user whether to allow the install scripts of ${error.details.pendingBuilds.join(', ')}; if they approve, retry install_bundle with approvedBuilds: ${JSON.stringify(error.details.pendingBuilds)}.`,
          })
        }
        return failResult('operation-error', error?.message || 'Plugin installation failed.')
      }
    }

    if (action === 'remove_bundle') {
      const targetPkg = rawTarget.replace(/^dsh(?:-pkg)?:/, '')
      const targetsReservedCua = Boolean(
        api.isReservedCuaPackage?.(targetPkg)
        || (item?.packageName && api.isReservedCuaPackage?.(item.packageName)),
      )
      const isLegacyReservedCua = targetsReservedCua && Boolean(item?.custom)
      if (targetsReservedCua && !isLegacyReservedCua) {
        return failResult('management-required', api.reservedCuaError || 'Computer use is managed in Settings → Tools → Computer use (and Engine plugins).')
      }
      if (api.isSystemPackage?.(targetPkg)) {
        return failResult('not-removable', `"${rawTarget}" is a built-in host bundle and cannot be removed.`)
      }
      if (!item || (!item.installed && !isLegacyReservedCua)) {
        return failResult('unknown-plugin', `Bundle "${rawTarget}" is not installed. Call list_bundles to see installed bundles.`)
      }
      if (!item.removable) {
        return failResult('not-removable', `"${item.packageName || item.id}" cannot be removed from this profile.`)
      }
      if (!isLegacyReservedCua && !api.canRemoveBundles()) {
        return failResult('operation-error', 'Plugin removal is unavailable in this environment.')
      }
      const slotFallback = item.slot ? (api.slotDefaultFor?.(item.slot) ?? null) : null
      try {
        await requestPluginApproval(exec, bot, {
          action,
          item,
          ...(slotFallback ? { slotFallback } : {}),
        })
      } catch (error) {
        return failResult('operation-error', error.message)
      }
      try {
        const out = await enqueueMutation(exec.signal, () => api.removePlugin(item.id))
        const nextView = out?.view ?? out
        const pmResult = out?.result
        const pending = item.packageName ? api.pendingRestartFor?.(item.packageName) : null
        const application = pending || pmResult?.application === 'restart-required'
          ? 'restart-required'
          : pmResult?.application === 'overridden'
            ? 'overridden'
            : 'applied'
        const restartReason = pmResult?.restartReason || pending?.reason || undefined
        const slotActive = item.slot ? nextView?.slots?.[item.slot]?.active : undefined
        const hasMask = Boolean(item.packageName && api.hasToolMaskFor?.(item.packageName))
        const nextStep = application === 'restart-required'
          ? (hasMask
            ? `Tell the user to restart DS Bot to finish unloading ${item.packageName || item.id}${restartReason ? ` (${restartReason})` : ''}; its tools are hidden until restart.`
            : `Tell the user to restart DS Bot to finish unloading ${item.packageName || item.id}${restartReason ? ` (${restartReason})` : ''}; any tools it registered remain active until restart.`)
          : application === 'overridden'
            ? 'Saved, but a higher-priority layer such as the agent preset overrides this change; tell the user it is not in effect.'
            : undefined
        return okResult({
          changed: pmResult?.changed ?? true,
          application,
          stage: 'remove',
          target: item.packageName || item.id,
          ...(item.slot && slotActive ? { slot: item.slot, slotActive } : {}),
          ...(restartReason ? { restartReason } : {}),
          ...(nextStep ? { nextStep } : {}),
        })
      } catch (error) {
        return failResult('operation-error', error?.message || 'Could not remove bundle.')
      }
    }

    if (action === 'set_bundle') {
      if (typeof args.enabled !== 'boolean') {
        return failResult('invalid-spec', 'enabled (boolean) is required for set_bundle.')
      }
      const targetPkg = rawTarget.replace(/^dsh(?:-pkg)?:/, '')
      if (api.isReservedCuaPackage?.(targetPkg) || (item?.packageName && api.isReservedCuaPackage?.(item.packageName))) {
        return failResult('management-required', api.reservedCuaError || 'Computer use is managed in Settings → Tools → Computer use (and Engine plugins).')
      }
      if (api.isSystemPackage?.(targetPkg) || (item?.packageName && api.isSystemPackage?.(item.packageName))) {
        return failResult('management-required', `"${rawTarget}" is a host system bundle and cannot be changed.`)
      }
      if (
        args.enabled
        && (api.isBlockedEnginePackage?.(targetPkg) || (item?.packageName && api.isBlockedEnginePackage?.(item.packageName)))
      ) {
        return failResult('management-required', `"${rawTarget}" is a blocked engine bundle and cannot be enabled as a plugin.`)
      }
      if (!item || !item.installed) {
        return failResult('unknown-plugin', `Bundle "${rawTarget}" is not installed. Call list_bundles to see installed bundles.`)
      }
      const enabling = args.enabled
      if (!enabling && item.slot === 'browser' && item.id === 'builtin:readonly') {
        return okResult({
          changed: false,
          application: 'applied',
          target: item.id,
          enabled: false,
          nextStep: 'Read-only Browser is the built-in fallback and is already the read-only browser state.',
        })
      }
      if (!enabling && item.slot && (!item.active && !item.desired || item.desired === false)) {
        return okResult({
          changed: false,
          application: 'applied',
          target: item.packageName || item.id,
          enabled: false,
          nextStep: `${item.packageName || item.id} is already inactive in the "${item.slot}" slot.`,
        })
      }
      if (
        !item.slot
        && (enabling ? Boolean(item.active) : (!item.active && !item.desired))
        && !api.pendingRestartFor?.(item.packageName)
      ) {
        return okResult({
          changed: false,
          application: 'applied',
          target: item.packageName || item.id,
          enabled: enabling,
          nextStep: `${item.packageName || item.id} is already ${enabling ? 'enabled' : 'disabled'}.`,
        })
      }
      if (enabling && item.status === 'killed') {
        return failResult('operation-error', `${item.name} (${item.packageName || item.id}) is disabled by the kill list and cannot be enabled.`)
      }
      if (enabling && item.status === 'consent-required') {
        return failResult('operation-error', `${item.name} (${item.packageName || item.id}) changed since last approval; tell the user to approve it in Settings → Plugins before enabling.`)
      }
      if (enabling && item.status === 'unverifiable') {
        return failResult('operation-error', unverifiableBridgeMessage(item))
      }
      if (enabling && item.unsupportedPlatform) {
        return failResult('unsupported-platform', item.error || 'Not supported on this platform.')
      }
      if (!item.slot && !api.canToggleBundles()) {
        return failResult('operation-error', 'Plugin toggling is unavailable in this environment.')
      }
      const slotFallback = !enabling && item.slot && item.id !== 'builtin:readonly'
        ? (item.slot === 'browser' ? 'builtin:readonly' : (api.slotDefaultFor?.(item.slot) ?? null))
        : null
      try {
        await requestPluginApproval(exec, bot, {
          action,
          item,
          enabled: enabling,
          ...(slotFallback ? { slotFallback } : {}),
        })
      } catch (error) {
        return failResult('operation-error', error.message)
      }
      try {
        const out = await enqueueMutation(exec.signal, () => api.togglePlugin(item.id, enabling))
        const nextView = out?.view ?? out
        const pmResult = out?.result
        const after = nextView?.plugins ? resolveDshItem(nextView.plugins, item.id).item : null
        const pending = item.packageName ? api.pendingRestartFor?.(item.packageName) : null
        const application = pending || pmResult?.application === 'restart-required' || after?.status === 'restart-required'
          ? 'restart-required'
          : pmResult?.application === 'overridden'
            ? 'overridden'
            : 'applied'
        const restartReason = pmResult?.restartReason || after?.restartReason || pending?.reason || undefined
        const slotActive = item.slot ? nextView?.slots?.[item.slot]?.active : undefined
        const nextStep = application === 'restart-required'
          ? `Tell the user to restart DS Bot to apply this change${restartReason ? ` (${restartReason})` : ''}.`
          : application === 'overridden'
            ? 'Saved, but a higher-priority layer such as the agent preset overrides it; tell the user it is not in effect.'
            : enabling && item.slot && slotActive && slotActive !== item.id
              ? `Saved, but the "${item.slot}" slot is currently running "${slotActive}" instead of "${item.id}"${after?.error ? ` (${after.error})` : ''}.`
              : undefined
        return okResult({
          changed: pmResult?.changed ?? true,
          application,
          target: item.packageName || item.id,
          enabled: enabling,
          ...(item.slot && slotActive ? { slot: item.slot, slotActive } : {}),
          ...(restartReason ? { restartReason } : {}),
          ...(nextStep ? { nextStep } : {}),
        })
      } catch (error) {
        return failResult('operation-error', error?.message || 'Could not update bundle state.')
      }
    }

    return failResult('invalid-spec', `Unsupported plugin_manager action "${action}".`)
  })
}
