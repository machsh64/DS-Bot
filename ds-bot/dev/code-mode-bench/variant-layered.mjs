// Variant D adapter: measures the REAL production DS-Bot Layered Concurrent Code Mode v3
// surface (real CodeModeExecutor meta-tool schemas, real renderScriptSdk(..., { mode: 'layered' }),
// real parseScriptCall + stripTypeScriptSyntax + preflightScript, real SessionCatalogLock).
import {
  CONTROL_PLANE_TOOLS,
  SessionCatalogLock,
  buildSoftDirectCallNudge,
  classifyToolTier,
  computeCatalogPrefixHash,
} from '../../src/host/code-mode/catalog-lock.js'
import { runCodeSchema, toolSearchSchema, waitForScriptSchema } from '../../src/host/code-mode/meta-tools.js'
import { parseScriptCall } from '../../src/host/code-mode/parser.js'
import { preflightScript } from '../../src/host/code-mode/preflight.js'
import { buildBindings, renderDeltaBindings, renderScriptSdk, safeIdent, toolFingerprint } from '../../src/host/code-mode/sdk-gen.js'
import { compactStructuredValue, capDisplayOutput } from '../../src/host/code-mode/structured-truncate.js'
import { stripTypeScriptSyntax, unwrapCodeFences } from '../../src/host/code-mode/ts-strip.js'
import { ScriptSessionStore } from '../../src/host/code-mode/session-store.js'
import { buildToolCatalog, describeToolCatalog, searchToolCatalog } from '../../src/host/code-mode/discovery.js'

const VARIANT_ID = 'layered-v3'
const VARIANT_LABEL = 'Variant D: DS-Bot Layered Concurrent Code Mode v3'

const CONCURRENCY_RE = /\bPromise\.(?:all|allSettled|race|any)\s*\(/
const STORE_LOAD_RE = /\b(?:store|load)\s*\(/

function toolNameOf(tool) {
  return typeof tool === 'string' ? tool : (typeof tool?.name === 'string' ? tool.name : '')
}

function cmpCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizeToolObject(tool) {
  if (typeof tool === 'string') {
    return { name: tool, description: '', parameters: { type: 'object', properties: {} } }
  }
  return tool
}

function dotPathForTool(toolName) {
  if (toolName.startsWith('mcp__')) {
    const rest = toolName.slice(5)
    const sep = rest.indexOf('__')
    if (sep > 0 && sep + 2 < rest.length) {
      return `mcp.${safeIdent(rest.slice(0, sep))}.${safeIdent(rest.slice(sep + 2))}`
    }
    return `mcp.${safeIdent(rest)}`
  }
  return toolName
}

function ensureControlMetaTools(controlTools) {
  const names = new Set(controlTools.map(toolNameOf))
  const out = controlTools.slice()
  if (!names.has('run_code')) out.push(runCodeSchema())
  if (!names.has('wait_for_script')) out.push(waitForScriptSchema())
  if (!names.has('tool_search')) out.push(toolSearchSchema())
  out.sort((a, b) => cmpCodeUnit(toolNameOf(a), toolNameOf(b)))
  return out
}

function diffBucket(prevMap, nextMap) {
  const added = []
  const removed = []
  const updated = []
  for (const [name, nextTool] of nextMap.entries()) {
    const prevTool = prevMap.get(name)
    if (!prevTool) added.push(nextTool)
    else if (toolFingerprint(prevTool) !== toolFingerprint(nextTool)) updated.push(nextTool)
  }
  for (const [name, prevTool] of prevMap.entries()) {
    if (!nextMap.has(name)) removed.push(prevTool)
  }
  added.sort((a, b) => cmpCodeUnit(toolNameOf(a), toolNameOf(b)))
  removed.sort((a, b) => cmpCodeUnit(toolNameOf(a), toolNameOf(b)))
  updated.sort((a, b) => cmpCodeUnit(toolNameOf(a), toolNameOf(b)))
  return { added, removed, updated }
}

export function createLayeredCodeModeVariant(options = {}) {
  const catalogLock = options.catalogLock instanceof SessionCatalogLock
    ? options.catalogLock
    : new SessionCatalogLock()
  const sessionSchemas = new Map()

  function computeSurface(tools) {
    const normalized = (Array.isArray(tools) ? tools : [])
      .map(normalizeToolObject)
      .filter(t => toolNameOf(t).length > 0)

    const controlTools = []
    const hotDataTools = []
    const longTailTools = []

    for (const tool of normalized) {
      const tier = classifyToolTier(tool)
      if (tier === 'control') controlTools.push(tool)
      else if (tier === 'hot-data') hotDataTools.push(tool)
      else longTailTools.push(tool)
    }

    const topLevelSchemas = ensureControlMetaTools(controlTools)
    const topLevelNames = topLevelSchemas.map(toolNameOf).sort(cmpCodeUnit)
    // Use the EXACT production layered SDK renderer (all hot-data tools + real guidance + long-tail index).
    const staticSdkText = renderScriptSdk(normalized, {
      mode: 'layered',
      includeGuidance: true,
      foldMcpInHybrid: true,
    })

    return {
      topLevelSchemas,
      topLevelNames,
      hotDataTools,
      longTailTools,
      staticSdkText,
    }
  }

  return {
    id: VARIANT_ID,
    label: VARIANT_LABEL,
    catalogLock,

    buildPromptAndSchemas(tools, opts = {}) {
      const sessionId = String(opts.sessionId ?? 'default')
      const mode = String(opts.mode ?? VARIANT_ID)
      if (opts.invalidateBoundary) {
        catalogLock.invalidateOnBoundary(sessionId, String(opts.invalidateBoundary))
        sessionSchemas.delete(sessionId)
      }
      if (opts.unlockTools || opts.unlockLongTail) {
        catalogLock.unlockTools(sessionId, opts.unlockTools ?? opts.unlockLongTail)
      }

      const fresh = computeSurface(tools)
      const locked = catalogLock.lockOrGet(sessionId, () => {
        sessionSchemas.set(sessionId, fresh.topLevelSchemas)
        const prefixHash = computeCatalogPrefixHash({
          mode,
          topLevelNames: fresh.topLevelNames,
          staticSdkText: fresh.staticSdkText,
        })
        return {
          mode,
          topLevelNames: fresh.topLevelNames,
          staticSdkText: fresh.staticSdkText,
          prefixHash,
        }
      })

      const schemas = sessionSchemas.get(sessionId) ?? fresh.topLevelSchemas
      const unlockedTools = catalogLock.unlockedTools(sessionId)
      const longTailIndex = locked.staticSdkText
        .split('\n')
        .filter(line => line.startsWith('- ') && /\(\d+ tools?\):/.test(line))
        .join('\n')

      return {
        mode: locked.mode,
        systemPrompt: locked.staticSdkText,
        sdkText: locked.staticSdkText,
        schemas,
        topLevelNames: [...locked.topLevelNames],
        staticSdkText: locked.staticSdkText,
        longTailIndex,
        hotTools: fresh.hotDataTools.map(toolNameOf).sort(cmpCodeUnit),
        longTailTools: fresh.longTailTools.map(toolNameOf).sort(cmpCodeUnit),
        unlockedTools,
        prefixHash: locked.prefixHash,
        compactOutput: (value, maxBytes, compactOpts) => compactStructuredValue(value, maxBytes, compactOpts),
        capDisplay: (text, displayOpts) => capDisplayOutput(text, displayOpts),
      }
    },

    prepareCode(rawCode, explicitInputs = {}, tools = null) {
      try {
        const { code: unfenced } = unwrapCodeFences(rawCode)
        const parsed = parseScriptCall(unfenced, explicitInputs)
        const erased = stripTypeScriptSyntax(parsed.code)
        const jsCode = erased.code
        if (Array.isArray(tools) && tools.length > 0) {
          const bindings = buildBindings(tools, 'layered')
          const schemaByName = new Map(tools.map(t => [toolNameOf(t), t]))
          const check = preflightScript({
            code: parsed.code,
            erased,
            bindings,
            toolSchemas: schemaByName,
            topLevelTools: CONTROL_PLANE_TOOLS,
          })
          if (!check.ok) {
            return { ok: false, reason: check.message, code: jsCode, inputs: parsed.inputs }
          }
        }
        return {
          ok: true,
          code: jsCode,
          inputs: parsed.inputs,
          usesConcurrency: CONCURRENCY_RE.test(jsCode),
          usesStoreLoad: STORE_LOAD_RE.test(jsCode),
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },

    runStoreLoadCheck() {
      const store = new ScriptSessionStore()
      const tx1 = store.beginTransaction()
      tx1.set('triage', [{ id: 1 }, { id: 2 }], '2 items')
      tx1.commit()
      const tx2 = store.beginTransaction()
      tx2.set('triage', [{ id: 999 }], 'bad write')
      tx2.rollback()
      return store.get('triage')?.length === 2 && store.get('triage')[0].id === 1
    },

    runStructuredCompactionCheck(payload, budget) {
      return compactStructuredValue(payload, budget)
    },

    runLazyDiscoveryCheck(tools, query) {
      const sid = 'bench-disc-layered'
      const before = this.buildPromptAndSchemas(tools, { sessionId: sid })
      const catalog = buildToolCatalog(tools, { mode: 'layered' })
      const found = searchToolCatalog(catalog, query)
      const doc = describeToolCatalog(catalog, found.matches.map(m => m.name))
      const after = this.buildPromptAndSchemas(tools, { sessionId: sid })
      return {
        found: found.matches.length > 0,
        hasSignature: doc.includes('list_issues'),
        prefixUnchanged: before.prefixHash === after.prefixHash,
      }
    },

    onToolCatalogChange(prevTools, nextTools) {
      const bucketize = list => {
        const control = new Map()
        const hotData = new Map()
        const longTail = new Map()
        for (const raw of (Array.isArray(list) ? list : [])) {
          const tool = normalizeToolObject(raw)
          const name = toolNameOf(tool)
          if (!name) continue
          const tier = classifyToolTier(tool)
          if (tier === 'control') control.set(name, tool)
          else if (tier === 'hot-data') hotData.set(name, tool)
          else longTail.set(name, tool)
        }
        return { control, hotData, longTail }
      }

      const prev = bucketize(prevTools)
      const next = bucketize(nextTools)
      const controlDiff = diffBucket(prev.control, next.control)
      const hotDataDiff = diffBucket(prev.hotData, next.hotData)
      const longTailDiff = diffBucket(prev.longTail, next.longTail)

      // As in CodeModeExecutor: the locked prompt is rendered again when a control or hot-data
      // tool comes or goes. A control tool's definition is also sent beside the prompt, so a new
      // one changes the request. A new hot-data signature waits for the next boundary.
      const prefixInvalidated =
        controlDiff.added.length > 0 || controlDiff.removed.length > 0 || controlDiff.updated.length > 0 ||
        hotDataDiff.added.length > 0 || hotDataDiff.removed.length > 0
      const controlOrHotChanged = prefixInvalidated || hotDataDiff.updated.length > 0
      const longTailChanged =
        longTailDiff.added.length > 0 || longTailDiff.removed.length > 0 || longTailDiff.updated.length > 0

      const deltaTargets = [...longTailDiff.added, ...longTailDiff.updated]
      const deltaText = deltaTargets.length > 0 ? renderDeltaBindings(deltaTargets, 'layered') : ''

      return {
        prefixStable: !prefixInvalidated,
        prefixInvalidated,
        deferredUntilBoundary: controlOrHotChanged && !prefixInvalidated,
        delivery: longTailChanged ? 'tool-result-delta' : 'none',
        reason: controlOrHotChanged ? 'control-or-hot-data-changed' : (longTailChanged ? 'long-tail-delta' : 'unchanged'),
        addedControl: controlDiff.added.map(toolNameOf),
        removedControl: controlDiff.removed.map(toolNameOf),
        updatedControl: controlDiff.updated.map(toolNameOf),
        addedHotData: hotDataDiff.added.map(toolNameOf),
        removedHotData: hotDataDiff.removed.map(toolNameOf),
        updatedHotData: hotDataDiff.updated.map(toolNameOf),
        addedLongTail: longTailDiff.added.map(toolNameOf),
        removedLongTail: longTailDiff.removed.map(toolNameOf),
        updatedLongTail: longTailDiff.updated.map(toolNameOf),
        deltaText,
      }
    },

    describeDirectCall(toolName) {
      const name = toolNameOf(toolName)
      const tier = classifyToolTier(name)
      if (tier === 'control') {
        return {
          tier,
          allowed: true,
          softFallback: false,
          dotPath: null,
          nudge: null,
        }
      }
      const dotPath = dotPathForTool(name)
      return {
        tier,
        allowed: true,
        softFallback: true,
        dotPath,
        nudge: buildSoftDirectCallNudge(name, dotPath),
      }
    },
  }
}
