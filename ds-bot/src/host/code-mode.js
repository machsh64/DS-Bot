import { AsyncLocalStorage } from 'node:async_hooks'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import z from '@deepseek-ai/schemastery'
import { createUserMessage, HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry, ToolExecutionPipeline, executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline'

import { parseScriptCall, ScriptCallError } from './code-mode/parser.js'
import { stripTypeScriptSyntax } from './code-mode/ts-strip.js'
import { ScriptSessionStore } from './code-mode/session-store.js'
import {
  buildAllToolsList,
  buildToolCatalog,
  describeToolCatalog,
  searchToolCatalog,
} from './code-mode/discovery.js'
import {
  CONTROL_PLANE_TOOLS,
  SessionCatalogLock,
  buildSoftDirectCallNudge,
  classifyToolTier,
} from './code-mode/catalog-lock.js'
import {
  TOP_LEVEL_ONLY_TOOLS,
  buildBindings,
  dotPathForToolName,
  formatBindingAccess,
  isDirectTool,
  isProgramTool,
  renderAddedTools,
  renderRemovedTools,
  renderDeltaBindings,
  renderScriptSdk,
} from './code-mode/sdk-gen.js'
import {
  RUN_CODE_DESCRIPTION,
  TOOL_SEARCH_DESCRIPTION,
  WAIT_FOR_SCRIPT_DESCRIPTION,
  runCodeSchema,
  toolSearchSchema,
  waitForScriptSchema,
} from './code-mode/meta-tools.js'
import { preflightScript } from './code-mode/preflight.js'
import { dryRunScript } from './code-mode/dry-run.js'
import { ScriptWorkerPool } from './code-mode/sandbox-host.js'
import { DEFAULT_CPU_MS, DEFAULT_HEAP_BYTES, DEFAULT_STACK_BYTES } from './code-mode/protocol.js'
import { NestedToolDispatcher, MAX_CONCURRENT_DISPATCH } from './code-mode/dispatcher.js'
import {
  DEFAULT_SHARED_TEXT_BUDGET,
  DEFAULT_TOOL_ECHO_BUDGET,
  ScriptOutputLedger,
} from './code-mode/output.js'
import { DEFAULT_FOREGROUND_WAIT_MS, ScriptRunManager } from './code-mode/manager.js'
import { codeModeRegistries } from './code-mode/registry-view.js'

export const name = 'ds-bot-code-mode'
export const inject = ['tools', 'systemPrompt']
export const VALID_CODE_MODES = new Set(['off', 'layered', 'hybrid', 'script', 'code-only'])

// Tracks the chain of active `run_code` execution hooks along the current async call
// stack (including nested subagent runs spawned inside a `run_code` call) so approval
// waits pause only the initiating run(s), never unrelated scripts in the same session.
const activeRunApprovalScope = new AsyncLocalStorage()

export const Config = z.object({
  mode: z.union([z.const('layered'), z.const('hybrid'), z.const('script'), z.const('code-only')]).default('layered'),
  maxResultChars: z.natural().min(256),
  sharedTextBudget: z.natural().min(256).default(DEFAULT_SHARED_TEXT_BUDGET),
  toolEchoBudget: z.natural().min(256).default(DEFAULT_TOOL_ECHO_BUDGET),
  foregroundWaitMs: z.natural().min(1000).default(DEFAULT_FOREGROUND_WAIT_MS),
  foldMcpInHybrid: z.boolean().default(true),
  dryRunPreflight: z.boolean().default(true),
  dryRunTimeoutMs: z.natural().min(50).default(500),
  strictScriptDirectCalls: z.boolean().default(false),
  // For an executor that serves one Session, as DS Bot mounts it: DSH renders the prompt section
  // from the tools alone, so the lock cannot tell Sessions apart. Turn it off for a shared one.
  lockPrefixInLayered: z.boolean().default(true),
  heapBytes: z.natural().min(8 * 1024 * 1024).default(DEFAULT_HEAP_BYTES),
  cpuMs: z.natural().min(50).default(DEFAULT_CPU_MS),
  maxConcurrentTools: z.natural().min(1).default(MAX_CONCURRENT_DISPATCH),
})

export {
  isProgramTool,
  isDirectTool,
  renderScriptSdk,
  renderDeltaBindings,
  parseScriptCall,
  ScriptCallError,
}

// Keep a compatibility export for tests/callers inspecting truncation directly.
export function capResultText(text, maxChars) {
  const chars = Array.from(String(text ?? ''))
  const budget = Math.max(0, Math.floor(maxChars))
  if (chars.length <= budget) return String(text ?? '')
  let omitted = chars.length
  let marker
  let kept
  let previous
  do {
    previous = omitted
    marker = `\n[code-mode: ${omitted} characters omitted. Filter in code and return only what is needed instead of raw dumps.]\n`
    kept = Math.max(0, budget - marker.length)
    omitted = chars.length - kept
  } while (omitted !== previous)
  if (kept === 0) return Array.from(marker).slice(0, budget).join('')
  const head = Math.ceil(kept * 0.7)
  const tail = kept - head
  return chars.slice(0, head).join('') + marker + (tail > 0 ? chars.slice(-tail).join('') : '')
}

export function renderCompactSdk(tools, mode = 'hybrid') {
  return renderScriptSdk(tools, { mode, includeGuidance: true })
}

function formatFailureMessage(err, statementAt) {
  let message = err?.message || String(err ?? 'Script execution failed')
  if (err?.position?.line !== undefined && typeof statementAt === 'function') {
    const stmt = statementAt(err.position.line)
    if (stmt) {
      const [first, ...rest] = message.split('\n')
      message = [first, `  at: ${stmt}`, ...rest].join('\n')
    }
  }
  if (err?.settled && !err.toolUseId) {
    message += `\n  after ${err.settled.label} (call #${err.settled.ordinal}) settled`
  }
  return message
}

function cloneToolArgs(args) {
  if (args === null || typeof args !== 'object') return args
  try {
    return structuredClone(args)
  } catch {
    try {
      return JSON.parse(JSON.stringify(args))
    } catch {
      return Array.isArray(args) ? [...args] : { ...args }
    }
  }
}

function shapeDispatchLog(ctx, payload) {
  if (typeof ctx.waterfall !== 'function') return Promise.resolve(payload.content)
  try {
    return Promise.resolve(ctx.waterfall('tools/ptc-dispatch-log', payload, () => payload.content))
      .catch(() => payload.content)
  } catch {
    return Promise.resolve(payload.content)
  }
}

// The path of the log is kept whole or left out: with a part of it, nobody finds the log.
function capClosingLine(line, maxChars) {
  const [, head, log] = /^(.*)( · log: .*\])$/s.exec(line) ?? [undefined, line, ']']
  const end = maxChars - log.length >= 24 ? log : ']'
  return Array.from(head).slice(0, maxChars - end.length).join('') + end
}

function capResultContent(result, maxChars) {
  if (!result || !Array.isArray(result.content)) return result
  const textBlocks = result.content.filter(block => block?.type === 'text')
  if (textBlocks.length === 0) return result
  const joined = textBlocks.map(block => String(block.text ?? '')).join('\n')
  if (Array.from(joined).length <= maxChars) return result
  const nonText = result.content.filter(block => block?.type !== 'text')
  // Preserve valid compacted JSON in leading block(s) by trimming trailing closingLine first.
  if (textBlocks.length >= 2) {
    const bodyText = textBlocks.slice(0, -1).map(block => String(block.text ?? '')).join('\n')
    const trimmedBody = bodyText.trim()
    const isValidJsonBody = (trimmedBody.startsWith('{') || trimmedBody.startsWith('[')) && (() => {
      try { JSON.parse(trimmedBody); return true } catch { return false }
    })()
    const bodyLen = Array.from(bodyText).length
    if (isValidJsonBody && bodyLen <= maxChars) {
      const remaining = maxChars - bodyLen - 1
      if (remaining >= 24) {
        return {
          ...result,
          content: [{ type: 'text', text: `${bodyText}\n${capClosingLine(String(textBlocks.at(-1).text ?? ''), remaining)}` }, ...nonText],
        }
      }
      return {
        ...result,
        content: [{ type: 'text', text: bodyText }, ...nonText],
      }
    }
  }
  return {
    ...result,
    content: [{ type: 'text', text: capResultText(joined, maxChars) }, ...nonText],
  }
}

export class CodeModeRegistry extends NativeToolRegistry {
  constructor(ctx, config = {}, options = {}) {
    super()
    this.ctx = ctx
    const parsed = Config(config)
    // `maxResultChars` caps the whole result, so the text leaves room for the closing line: 512, or
    // half of a small cap. A larger cap never gives the text less.
    this.config = {
      ...parsed,
      sharedTextBudget: parsed.maxResultChars !== undefined
        ? parsed.maxResultChars - Math.min(512, Math.floor(parsed.maxResultChars / 2))
        : parsed.sharedTextBudget,
    }
    this.filterTools = typeof options.filterTools === 'function' ? options.filterTools : undefined
    this.filterConnectorTools = typeof options.filterConnectorTools === 'function' ? options.filterConnectorTools : undefined
    this.redactSecrets = typeof options.redactSecrets === 'function' ? options.redactSecrets : (s => s)
    this.getUnloadedPacks = typeof options.getUnloadedPacks === 'function' ? options.getUnloadedPacks : (() => [])
    this.canYieldOnSteer = typeof options.canYieldOnSteer === 'function' ? options.canYieldOnSteer : undefined
    this.logDir = options.logDir ?? join(tmpdir(), 'ds-bot-script-logs')
    this.workerPool = options.workerPool ?? new ScriptWorkerPool({ idleTtlMs: 30_000 })
    this.ownsWorkerPool = options.workerPool === undefined
    this.manager = options.manager ?? new ScriptRunManager({
      foregroundWaitMs: this.config.foregroundWaitMs,
      onBackgroundComplete: options.onBackgroundComplete,
      onNotify: options.onNotify,
    })
    this.ownsManager = options.manager === undefined
    this._injectedSessionStore = options.sessionStore ?? null
    this._sessionStores = new Map()
    this._sessionAgents = new Map()
    if (options.agent !== undefined && options.agent !== null) {
      const boundId = options.agent?.session?.id ?? options.agent?.id
      if (typeof boundId === 'string' && boundId !== '' && boundId !== 'section') {
        this._sessionAgents.set(boundId, options.agent)
      }
    }
    this.ownsSessionStore = options.sessionStore === undefined
    this.catalogLock = new SessionCatalogLock()
    this._lockedPolicyFingerprint = null
    this._lockedToolNames = null
    this.policyFingerprintOf = typeof options.policyFingerprint === 'function' ? options.policyFingerprint : null
    this.liveApprovalHooks = new Set()
    this.activeApprovalHooks = new Map()
    this.activeCallApprovalHooks = new Map()
    this.activeSignalApprovalHooks = new Map()
    this.activeLocalApprovalWaits = new Map()
    this.livePendingRuns = new Set()
    this._disposed = false
    this._waitCalls = 0
    // Resolves once this executor is disposed and its last script has ended.
    const settled = Promise.withResolvers()
    this.settled = settled.promise
    this._settle = settled.resolve

    this.nonEnumerableToolSurface = true
    this.runCodeTool = this.#createRunCodeTool()
    codeModeRegistries.set(this.runCodeTool, this)
    this.waitForScriptTool = this.#createWaitForScriptTool()
    this.toolSearchTool = this.#createToolSearchTool()

    this.stepBindings = new WeakMap()
    this.pipeline = new ToolExecutionPipeline(ctx, {
      get: (name, scope, step) => {
        const current = super.get(name, scope)
        return current !== undefined
          && this.bindings(scope, step).get(name) === current
          && this.visibleTools([current]).length > 0 ? current : undefined
      },
    })

    // Pause active script foreground wait timers while a nested call waits on user approval
    // (both DSH `approval/request` waterfall waits and DS Bot's direct-local approval waits).
    if (typeof ctx.on === 'function') {
      this._disposeApproval = ctx.on('approval/request', async (request, next) => {
        const scoped = this.#resolveScopedApprovalHooks({
          callId: request?.callId,
          signal: request?.signal,
        })
        if (scoped.size === 0) return next()
        const paused = []
        try {
          for (const hook of scoped) {
            hook.pause()
            paused.push(hook)
          }
          return await next()
        } finally {
          for (const hook of paused) {
            try { hook.resume() } catch {}
          }
        }
      }, { prepend: true })
      this._disposeLocalApproval = ctx.on('ds-bot/local-approval-wait', (event) => {
        if (!event || typeof event !== 'object') return
        const { id, action, callId, signal } = event
        if (typeof id !== 'string' || id === '') return
        if (action === 'pause') {
          if (this.activeLocalApprovalWaits.has(id)) return
          const matched = this.#resolveScopedApprovalHooks({ callId, signal })
          if (matched.size === 0) return
          const paused = new Set()
          try {
            for (const hook of matched) {
              hook.pause()
              paused.add(hook)
            }
          } catch (error) {
            for (const hook of paused) {
              try { hook.resume() } catch {}
            }
            throw error
          }
          if (paused.size > 0) this.activeLocalApprovalWaits.set(id, paused)
          return
        }
        if (action === 'resume') {
          const paused = this.activeLocalApprovalWaits.get(id)
          if (!paused) return
          this.activeLocalApprovalWaits.delete(id)
          for (const hook of paused) {
            try { hook.resume() } catch {}
          }
        }
      })
      this._disposeAgentDisposed = ctx.on('agent/disposed', ({ agent } = {}) => {
        const id = agent?.session?.id ?? agent?.id
        if (typeof id !== 'string' || id === '' || id === 'section') return
        const trackedAgent = this._sessionAgents.get(id)
        if (trackedAgent !== undefined && trackedAgent !== agent) return
        const liveAgent = this.ctx.get?.('agents')?.get?.(id)
        if (liveAgent !== undefined && liveAgent !== agent) {
          if (trackedAgent === agent) this._sessionAgents.set(id, liveAgent)
          return
        }
        this.forgetSession(id)
      })
    }
  }

  #computeSectionPolicyFingerprint(visibleTools) {
    // Key prefix lock strictly on Tier-1 (control) + Tier-2 (hot-data) membership from classifyToolTier
    // plus caller policy (hidden/connector revocations), so late-arriving Tier-3 long-tail tools
    // (whether prefixed like mcp__* or non-prefixed like read_browser / custom plugin tools) never bust prefix cache.
    const tier12 = visibleTools
      .filter(tool => {
        const name = typeof tool === 'string' ? tool : tool?.name
        return typeof name === 'string' && classifyToolTier(tool) !== 'long-tail'
      })
      .map(tool => (typeof tool === 'string' ? tool : tool?.name))
      .sort()
    const extraPolicy = this.policyFingerprintOf ? String(this.policyFingerprintOf() ?? '') : ''
    return `${tier12.join(',')}|${extraPolicy}`
  }

  invalidatePrefixLock(sessionId = 'section', reason = 'boundary') {
    this._lockedPolicyFingerprint = null
    this._lockedToolNames = null
    this.catalogLock.invalidateOnBoundary('section', reason)
    if (sessionId && sessionId !== 'section') {
      this.catalogLock.invalidateOnBoundary(sessionId, reason)
    }
  }

  #noteSessionAgent(sessionId, agent) {
    if (typeof sessionId === 'string' && sessionId !== '' && sessionId !== 'default' && sessionId !== 'section'
      && agent !== undefined && agent !== null) {
      this._sessionAgents.set(sessionId, agent)
    }
  }

  forgetSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    this._sessionAgents.delete(sessionId)
    this.catalogLock.forgetSession(sessionId)
    this.activeApprovalHooks.delete(sessionId)
    if (this.ownsSessionStore) {
      const store = this._sessionStores.get(sessionId)
      if (store !== undefined) {
        store.clear()
        this._sessionStores.delete(sessionId)
      }
    }
  }

  #openTurnOf(agent) {
    const session = agent?.session
    if (session === undefined) return undefined
    if (typeof session.eventAt !== 'function' || !Number.isInteger(session.seq)) return undefined
    for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
      const ev = session.eventAt(seq)
      if (ev?.type === 'turn/end') return undefined
      if (ev?.type === 'step/start' || ev?.type === 'turn/start') {
        return typeof ev.data?.turn === 'number' ? ev.data.turn : undefined
      }
    }
    return undefined
  }

  #bindSignalHooks(signal, entries) {
    if (!signal || !Array.isArray(entries) || entries.length === 0) return () => {}
    const token = [...entries]
    let set = this.activeSignalApprovalHooks.get(signal)
    if (set === undefined) this.activeSignalApprovalHooks.set(signal, set = new Set())
    set.add(token)
    return () => {
      set.delete(token)
      if (set.size === 0) this.activeSignalApprovalHooks.delete(signal)
    }
  }

  #resolveScopedApprovalHooks({ callId, signal } = {}) {
    const matched = new Set()
    const addEntries = (entries) => {
      if (!entries) return
      for (const entry of entries) {
        if (entry?.executor === this && this.liveApprovalHooks.has(entry.hook)) {
          matched.add(entry.hook)
        }
      }
    }
    addEntries(activeRunApprovalScope.getStore())
    if (typeof callId === 'string' && callId !== '') {
      addEntries(this.activeCallApprovalHooks.get(callId))
    }
    if (signal !== undefined && signal !== null) {
      const tokens = this.activeSignalApprovalHooks.get(signal)
      if (tokens) {
        for (const token of tokens) addEntries(token)
      }
    }
    return matched
  }

  #releaseHookWaits(hook) {
    for (const [waitId, paused] of this.activeLocalApprovalWaits) {
      if (!paused.delete(hook)) continue
      try { hook.resume() } catch {}
      if (paused.size === 0) this.activeLocalApprovalWaits.delete(waitId)
    }
  }

  visibleTools(tools) {
    const filtered = this.filterTools ? this.filterTools(tools) : tools
    return this.filterConnectorTools ? this.filterConnectorTools(filtered) : filtered
  }

  bindings(scope, step) {
    const captured = step === undefined ? undefined : this.stepBindings.get(step)
    if (captured !== undefined) return captured
    const entries = this.visibleTools(this.registrations(scope))
      .filter(tool => tool.name !== 'run_code' && tool.name !== 'wait_for_script' && tool.name !== 'tool_search'
        && tool.name !== 'browser_exec'
        && (this.config.mode === 'code-only' || isProgramTool(tool, this.config.mode)))
    const bindings = new Map(entries.map(tool => [tool.name, tool]))
    if (step !== undefined) this.stepBindings.set(step, bindings)
    return bindings
  }

  registrations(scope) {
    return [...new Set(super.getAll(scope).map(tool => tool.name))]
      .map(name => super.get(name, scope))
      .filter(Boolean)
  }

  // Under DSH 0.4, ToolsService.execute() checks toolStep.declares(entry) against
  // the definitions captured from getAll(), so a tool cannot be called directly unless
  // declared here. Default `layered` mode and `strictScriptDirectCalls: true` stay
  // strictly slim; non-strict `script` mode includes program tools to keep soft-direct
  // nudges working without patching DSH.
  #allowsDirectTool(tool) {
    return (this.config.mode === 'script' && !this.config.strictScriptDirectCalls)
      || isDirectTool(tool, this.config.mode, { foldMcpInHybrid: this.config.foldMcpInHybrid })
  }

  getAll(scope) {
    // DSH admits model calls only for definitions captured from this list.
    const direct = this.config.mode === 'code-only' ? [] : this.visibleTools(this.registrations(scope)).filter(tool =>
      tool.name !== 'run_code' && tool.name !== 'wait_for_script' && tool.name !== 'tool_search' && this.#allowsDirectTool(tool))
    return [
      ...direct,
      this.runCodeTool,
      this.waitForScriptTool,
      ...(this.config.mode === 'layered' ? [this.toolSearchTool] : []),
    ]
  }

  get(name, scope) {
    if (name === 'run_code') return this.runCodeTool
    if (name === 'wait_for_script') return this.waitForScriptTool
    // Omitted from getAll() outside `layered` mode (so model turns governed by DSH 0.4's
    // `toolStep.declares()` reject it as undeclared), while retained on get() so stepless
    // `tools.execute()` callers still receive mode-specific `searchTools()` guidance.
    if (name === 'tool_search') return this.toolSearchTool
    const tool = super.get(name, scope)
    if (tool === undefined || this.config.mode === 'code-only' || this.visibleTools([tool]).length === 0) return undefined
    return this.#allowsDirectTool(tool) ? tool : undefined
  }

  renderSdk({ toolStep, scope }) {
    if (toolStep === undefined
      ? this.ctx.tools.get('run_code', scope) !== this.runCodeTool
      : !toolStep.declares(this.runCodeTool)) return ''
    const visible = [...this.bindings(toolStep?.agent ?? scope, toolStep).values()]
    if (this.config.mode === 'layered' && this.config.lockPrefixInLayered && visible.length > 0) {
      const policyFp = this.#computeSectionPolicyFingerprint(visible)
      if (this._lockedPolicyFingerprint !== null && this._lockedPolicyFingerprint !== policyFp) {
        this.catalogLock.invalidateOnBoundary('section', 'policy')
      }
      const locked = this.catalogLock.lockOrGet('section', () => {
        const staticSdkText = renderScriptSdk(visible, {
          mode: this.config.mode,
          includeGuidance: true,
          foldMcpInHybrid: this.config.foldMcpInHybrid,
        })
        const topLevelNames = visible
          .filter(tool => isDirectTool(tool, this.config.mode, { foldMcpInHybrid: this.config.foldMcpInHybrid }))
          .map(tool => tool?.name)
          .filter(Boolean)
        this._lockedToolNames = new Set(visible.map(tool => tool?.name))
        return { mode: this.config.mode, topLevelNames, staticSdkText }
      })
      this._lockedPolicyFingerprint = policyFp
      return locked.staticSdkText
    }
    return renderScriptSdk(visible, {
      mode: this.config.mode,
      includeGuidance: true,
      foldMcpInHybrid: this.config.foldMcpInHybrid,
    })
  }

  install() {
    const { ctx } = this
    const sectionOrder = typeof ctx.systemPrompt?.getSectionOrder === 'function'
      ? ctx.systemPrompt.getSectionOrder('TOOLS_SDK')
      : 5000
    this._disposePrompt = ctx.systemPrompt.section({
      name: 'tools:code-mode',
      order: sectionOrder,
      interpolate: false,
      text: context => this.renderSdk(context),
    })
    if (this.config.mode === 'layered' && this.config.lockPrefixInLayered) {
      // Without this a Bot would not hear of an MCP server attached or lost mid-chat until the
      // next summary. The text is empty at first. createSystemPromptPinner() keeps `mcp:` sections as
      // they were and sends a later change after the history, so the cached prompt stays valid.
      this._disposeAddedTools = ctx.systemPrompt.section({
        name: 'mcp:__dsbot_added_tools__',
        order: sectionOrder + 1,
        interpolate: false,
        text: context => {
          const { toolStep, scope } = context ?? {}
          if (toolStep === undefined
            ? this.ctx.tools.get('run_code', scope) !== this.runCodeTool
            : !toolStep.declares(this.runCodeTool)) return ''
          const locked = this._lockedToolNames
          if (locked === null || locked === undefined) return ''
          const visible = [...this.bindings(toolStep?.agent ?? scope, toolStep).values()]
          const names = new Set(visible.map(tool => tool.name))
          return [
            renderAddedTools(visible.filter(tool => !locked.has(tool.name))),
            renderRemovedTools([...locked].filter(name => !names.has(name)), visible),
          ].filter(Boolean).join('\n\n')
        },
      })
    }
    this._disposeResult = ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision
      // The bus is shared. Only the registry that owns this step may annotate it,
      // the same check renderSdk uses, or a script-mode Bot would note every sibling's tools.
      const ownsStep = exec.toolStep !== undefined
        ? exec.toolStep.declares(this.runCodeTool)
        : exec.agent !== undefined && ctx.tools.get('run_code', exec.agent) === this.runCodeTool
      if (!ownsStep) return decision
      const definition = exec.definition
      const mode = this.config.mode
      if ((mode !== 'script' && mode !== 'layered') || this.config.strictScriptDirectCalls || exec.parent
        || result.isError || this.get(exec.name, exec.agent) !== definition) return decision
      const programTools = this.bindings(exec.agent, exec.toolStep)
      if (programTools.get(exec.name) !== definition) return decision
      const topSet = mode === 'layered' ? CONTROL_PLANE_TOOLS : TOP_LEVEL_ONLY_TOOLS
      if (topSet.has(exec.name)) return decision
      const dotPath = dotPathForToolName(exec.name)
      let text
      if (mode === 'layered') {
        text = buildSoftDirectCallNudge(exec.name, dotPath)
      } else {
        const binding = buildBindings([...programTools.values()], mode).find(entry => entry.toolName === exec.name)
        if (binding === undefined) return decision
        text = `[code-mode] Note: "${exec.name}" is bound inside run_code as ${formatBindingAccess(binding)}(args). Next time, call it inside run_code to batch related steps in one turn.`
      }
      return {
        ...decision,
        additionalContexts: [...(decision.additionalContexts ?? []), createUserMessage({
          content: [{
            type: 'text',
            text,
          }],
          source: { kind: 'code-mode', internal: true },
        })],
      }
    })
  }

  finalizeContent(result) {
    const capped = capResultContent(result, this.config.maxResultChars ?? (this.config.sharedTextBudget + 1024))
    return capped === result ? undefined : capped.content
  }

  #storeFor(sessionId = 'default') {
    if (this._injectedSessionStore) return this._injectedSessionStore
    const key = String(sessionId ?? 'default')
    let store = this._sessionStores.get(key)
    if (store === undefined) {
      // If a single-session standalone caller pre-populated `executor.sessionStore`
      // ('default') before the first named session executes, adopt it for that first session
      // while keeping any subsequent distinct sessionId strictly isolated.
      if (key !== 'default' && this._sessionStores.size === 1 && this._sessionStores.has('default')) {
        store = this._sessionStores.get('default')
        this._sessionStores.delete('default')
        this._sessionStores.set(key, store)
        return store
      }
      store = new ScriptSessionStore({ redact: this.redactSecrets })
      this._sessionStores.set(key, store)
    }
    return store
  }

  get sessionStore() {
    if (this._injectedSessionStore) return this._injectedSessionStore
    if (this._sessionStores.size === 1) return this._sessionStores.values().next().value
    return this.#storeFor('default')
  }

  #buildToolDocsMap(catalog) {
    // Emit each tool's TS doc ONCE keyed by canonical tool name; sandbox-worker resolves
    // dotPath, namespace, and "mcp" selectors lazily from ALL_TOOLS + toolDocs.
    const docs = Object.create(null)
    for (const entry of catalog) {
      docs[entry.name] = describeToolCatalog(catalog, entry.name)
    }
    return docs
  }

  #buildStoreSnapshot(sessionId) {
    const store = this.#storeFor(sessionId)
    const snapshot = Object.create(null)
    // Include ALL tracked revisions (including bounded deleted-key tombstones) plus
    // the monotonic delete-epoch floor so sequential delete -> re-create succeeds even
    // after tombstone eviction while concurrent overlapping scripts still detect conflicts.
    const baseRevisions = typeof store?.revisionsSnapshot === 'function'
      ? store.revisionsSnapshot()
      : new Map()
    const baseDefaultRevision = typeof store?.defaultRevision === 'function'
      ? store.defaultRevision()
      : 0
    if (!store) return { snapshot, baseRevisions, baseDefaultRevision }
    // Transfer raw JSON strings so binary-slot IPC handles large entries zero-copy and
    // QuickJS allocates only compact strings, parsing lazily on load(key) without OOM risk.
    const entries = typeof store.rawEntries === 'function' ? store.rawEntries() : []
    for (const entry of entries) {
      snapshot[entry.key] = { json: entry.json, bytes: entry.bytes, desc: entry.desc }
      baseRevisions.set(entry.key, entry.rev ?? 0)
    }
    return { snapshot, baseRevisions, baseDefaultRevision }
  }

  /** Returns `rolledBack` when nothing changed, `unsaved` when the change is only in memory. */
  #commitStoreOps(sessionId, ops, baseRevisions, baseDefaultRevision = 0) {
    const store = this.#storeFor(sessionId)
    if (!store || !Array.isArray(ops) || ops.length === 0) return {}
    const expectedRevisions = new Map()
    for (const op of ops) {
      if (!op || typeof op.key !== 'string') continue
      expectedRevisions.set(op.key, baseRevisions?.get(op.key) ?? baseDefaultRevision)
    }
    // Defer aggregate maxTotalBytes/maxKeys checks until commit() and apply deletes
    // before sets so delete-then-grow and shrink-then-grow batches commit atomically.
    const tx = store.beginTransaction({ expectedRevisions, deferAggregateLimits: true })
    try {
      for (const op of ops) {
        if (!op || typeof op.key !== 'string') continue
        if (op.op === 'delete') tx.delete(op.key)
      }
      for (const op of ops) {
        if (!op || typeof op.key !== 'string') continue
        if (op.op === 'set') {
          const val = typeof op.json === 'string' ? JSON.parse(op.json) : op.value
          tx.set(op.key, val, op.desc)
        }
      }
      return tx.commit()
    } catch (error) {
      try { tx.rollback() } catch {}
      return { rolledBack: error instanceof Error ? error.message : String(error) }
    }
  }

  #createToolSearchTool() {
    const self = this
    return defineTool({
      name: 'tool_search',
      finalizeContent: (_exec, result) => self.finalizeContent(result),
      description: TOOL_SEARCH_DESCRIPTION,
      parameters: {
        query: { type: 'string', required: true, description: 'Keyword, tool name, or namespace.' },
        namespace: { type: 'string', description: 'Optional namespace filter.' },
        unlock: { type: 'boolean', description: 'Return full TypeScript signatures for matched tools (default true).' },
        limit: { type: 'integer', description: 'Maximum matches to return (default 10, max 25).' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
      },
      async execute(args, exec) {
        if (self.config.mode !== 'layered') {
          throw new Error(`Tool "tool_search" is only available in layered mode. In ${self.config.mode} mode, use searchTools(query), describeTool(name), or ALL_TOOLS inside run_code.`)
        }
        const sessionId = exec.agent?.session?.id ?? exec.agent?.id
        self.#noteSessionAgent(sessionId, exec.agent)
        const admittedDefs = [...self.bindings(exec.agent, exec.toolStep).values()]
        const admittedSchemas = admittedDefs.map(def => ({
          name: def.name,
          description: def.description,
          parameters: def.parameters,
        }))
        const catalog = buildToolCatalog(admittedSchemas, { mode: self.config.mode })
        const limit = Math.max(1, Math.min(25, Number.isInteger(args?.limit) ? args.limit : 10))
        const query = typeof args?.query === 'string' ? args.query.trim() : ''
        const namespace = typeof args?.namespace === 'string' && args.namespace.trim() ? args.namespace.trim() : undefined
        const { matches, total } = searchToolCatalog(catalog, query, { limit, namespace })
        if (matches.length === 0) {
          const namespaces = [...new Set(catalog.map(entry => entry.namespace))].sort()
          return `No tools matched "${query}"${namespace ? ` in namespace "${namespace}"` : ''}. Available namespaces: ${namespaces.join(', ') || '(none)'}.`
        }
        const matchedNames = matches.map(m => m.name)
        const includeDocs = args?.unlock !== false
        const lines = [
          `Found ${matches.length} of ${total} matching tool(s)${includeDocs ? ' (ready to call in run_code)' : ''}:`,
          ...matches.map(m => `- ${m.path} (${m.name}): ${m.description}`),
        ]
        if (includeDocs) {
          lines.push('', describeToolCatalog(catalog, matchedNames))
        }
        return lines.join('\n')
      },
    })
  }

  #createRunCodeTool() {
    const self = this
    return defineTool({
      name: 'run_code',
      finalizeContent: (_exec, result) => self.finalizeContent(result),
      description: RUN_CODE_DESCRIPTION,
      parameters: {
        code: { type: 'string', required: true, description: 'JavaScript program with top-level await.' },
        inputs: { type: 'object', additionalProperties: true, description: 'Optional raw string inputs exposed as inputs.<name>.' },
        description: { type: 'string', description: 'Optional short one-line summary of the script.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
          if (value && Array.isArray(value.blocks)) return value.blocks
          if (value && Array.isArray(value.logs)) return [{ type: 'text', text: value.logs.join('\n') }]
          return [{ type: 'text', text: String(value ?? '') }]
        },
      },
      async execute(args, exec) {
        if (self._disposed || self.manager?.disposed === true) {
          throw new Error('Code Mode was disposed before the script started.')
        }
        const sessionId = exec.agent?.session?.id ?? exec.agent?.id ?? 'default'
        self.#noteSessionAgent(sessionId, exec.agent)
        const cwd = exec.agent?.session?.header?.cwd ?? process.cwd()

        // 1. Parse raw directives (`// @script:`, `// @input:`) + JSON `inputs`.
        let parsed
        try {
          parsed = parseScriptCall(args?.code, args?.inputs)
        } catch (error) {
          if (error instanceof ScriptCallError) {
            throw new Error(`${error.message}\nThe script did not run; no tool was called.`)
          }
          throw error
        }

        // 2. Snapshot admitted program tools and build deterministic bindings.
        const pendingRun = {}
        self.livePendingRuns.add(pendingRun)
        let toolSetOwnedByRun = false
        let releasedRun = false
        const releaseRun = () => {
          if (releasedRun) return
          releasedRun = true
          self.livePendingRuns.delete(pendingRun)
          self.#finalizeWhenDone()
        }
        let snapshot
        try {
        const admittedMap = self.bindings(exec.agent, exec.toolStep)
        const admittedSchemas = [...admittedMap.values()]
        const schemaByName = new Map(admittedSchemas.map(s => [s.name, s]))
        const bindings = buildBindings(admittedSchemas, self.config.mode)
        const unloadedPacks = self.getUnloadedPacks(sessionId)

        // 3. Single-pass TypeScript erasure + zero-side-effect static preflight + taint-tracking dry-run oracle.
        const topLevelTools = self.config.mode === 'code-only'
          ? new Set(['run_code', 'wait_for_script'])
          : self.config.mode === 'layered'
            ? CONTROL_PLANE_TOOLS
            : TOP_LEVEL_ONLY_TOOLS
        const erased = stripTypeScriptSyntax(parsed.code)
        const execCode = erased.code
        const check = preflightScript({
          code: parsed.code,
          erased,
          bindings,
          toolSchemas: schemaByName,
          topLevelTools,
          unloadedPacks,
        })
        if (!check.ok) {
          throw new Error(check.message)
        }
        const catalog = buildToolCatalog(admittedSchemas, { mode: self.config.mode, bindings })
        const allTools = buildAllToolsList(catalog)
        const toolDocs = self.#buildToolDocsMap(catalog)
        const sessionStore = self.#storeFor(sessionId)
        const storeKeysMeta = sessionStore ? sessionStore.keys() : []

        if (
          self.config.dryRunPreflight &&
          check.mayInvokeTools !== false &&
          typeof self.workerPool.runDryRun === 'function'
        ) {
          const oracle = await dryRunScript({
            workerPool: self.workerPool,
            code: execCode,
            inputs: parsed.inputs,
            bindings,
            catalog: allTools,
            toolDocs,
            storeKeysMeta,
            toolSchemas: schemaByName,
            topLevelTools,
            unloadedPacks,
            timeoutMs: self.config.dryRunTimeoutMs,
            signal: exec.signal,
            alreadyStripped: true,
          })
          if (!oracle.ok) {
            throw new Error(oracle.message)
          }
        }
        if (self.manager?.disposed === true) {
          throw new Error('Code Mode was disposed before the script started.')
        }

        // 4. Create output ledger and nested dispatcher (honoring parsed @options budgets).
        const requestedMaxTokens = parsed.options?.max_output_tokens ?? parsed.options?.maxOutputTokens
        const effectiveSharedBudget = Number.isInteger(requestedMaxTokens) && requestedMaxTokens > 0
          ? Math.max(256, Math.min(self.config.sharedTextBudget, requestedMaxTokens * 4))
          : self.config.sharedTextBudget
        const requestedTimeoutMs = parsed.options?.timeout_ms ?? parsed.options?.timeoutMs
        const effectiveWallTimeoutMs = Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0
          ? Math.max(50, Math.min(Math.max(self.config.foregroundWaitMs, 600_000), Math.floor(requestedTimeoutMs)))
          : null

        const ledger = new ScriptOutputLedger({
          logDir: self.logDir,
          sessionId,
          callId: exec.callId,
          sharedTextBudget: effectiveSharedBudget,
          toolEchoBudget: Math.min(self.config.toolEchoBudget, effectiveSharedBudget),
          redact: self.redactSecrets,
          storeImage: block => self.#storedImage(block),
        })

        let subCallCounter = 0
        const logWork = new Set()
        const rootCallId = exec.rootCallId ?? exec.callId
        const originTurn = self.#openTurnOf(exec.agent)
        const originLog = originTurn === undefined ? undefined : { turn: originTurn }
        const parentScopeEntries = (activeRunApprovalScope.getStore() ?? [])
          .filter(entry => entry?.executor?.liveApprovalHooks?.has?.(entry.hook))
        let activeScopeEntries = null

        const runNestedTool = async ({ toolName, args: toolArgs, signal }) => {
          const subCallId = `${exec.callId}:ptc:${++subCallCounter}`
          const agent = exec.agent
          // Clone toolArgs so middleware mutations on nestedExec.arguments never diverge
          // `tool/ptc-dispatch` from its matching `tool/ptc-dispatch-start` payload.
          const dispatchArgs = cloneToolArgs(toolArgs)
          const nestedArgs = cloneToolArgs(toolArgs)
          const emitInProcessDispatch = (type, data) => {
            try {
              self.ctx.emit?.('ds-bot/ptc-dispatch', {
                sessionId,
                type,
                time: Date.now(),
                ...(originTurn === undefined ? {} : { originTurn }),
                data,
              })
            } catch (err) {
              self.ctx.logger?.warn?.('ds-bot: in-process %s notification failed: %s', type, err)
            }
          }
          const startData = {
            rootCallId,
            parentCallId: exec.callId,
            subCallId,
            name: toolName,
            arguments: cloneToolArgs(dispatchArgs),
          }
          let startAppended = false
          if (agent?.session?.append && self.canAppendToolEvent(agent, originLog)) {
            try {
              agent.session.append('tool/ptc-dispatch-start', startData)
              startAppended = true
            } catch (err) {
              self.ctx.logger?.warn?.('ds-bot: ptc-dispatch-start log failed: %s', err)
            }
          }
          if (!startAppended) {
            emitInProcessDispatch('tool/ptc-dispatch-start', {
              ...startData,
              arguments: cloneToolArgs(dispatchArgs),
            })
          }
          const nestedExec = {
            callId: subCallId,
            parent: { token: exec.token, host: exec.host },
            rootCallId,
            name: toolName,
            arguments: nestedArgs,
            ...(agent === undefined ? {} : { agent }),
            toolStep: exec.toolStep,
            signal,
          }
          const scopedEntries = activeScopeEntries
            ? activeScopeEntries.filter(entry => entry.executor.liveApprovalHooks.has(entry.hook))
            : []
          if (scopedEntries.length > 0) self.activeCallApprovalHooks.set(subCallId, scopedEntries)
          const unbindCallSignal = self.#bindSignalHooks(signal, scopedEntries)
          let result
          try {
            const executeNested = async () => {
              const prepared = await self.pipeline.prepare(nestedExec)
              let outcome
              if (prepared.kind === 'dispatch') {
                const dispatched = await self.pipeline.dispatch(prepared.exec)
                outcome = { ...dispatched, exec: prepared.exec }
              } else {
                outcome = { kind: prepared.kind, exec: prepared.exec, result: prepared.result }
              }
              return self.pipeline.complete(outcome.exec, outcome)
            }
            result = scopedEntries.length > 0
              ? await activeRunApprovalScope.run(scopedEntries, executeNested)
              : await executeNested()
          } finally {
            self.activeCallApprovalHooks.delete(subCallId)
            unbindCallSignal()
          }
          for (const extra of result.additionalContexts ?? []) exec.deferContext?.(extra)
          if (result.concludesTurn) exec.concludeTurn?.()

          const task = (async () => {
            try {
              const logged = await shapeDispatchLog(self.ctx, {
                exec,
                agent,
                subCallId,
                name: toolName,
                isError: result.isError,
                content: result.content,
              })
              const endData = {
                rootCallId,
                parentCallId: exec.callId,
                subCallId,
                name: toolName,
                arguments: cloneToolArgs(dispatchArgs),
                isError: result.isError,
                ...(result.error?.info === undefined ? {} : { error: result.error.info }),
                content: logged,
                ...(result.meta === undefined ? {} : { meta: result.meta }),
              }
              let endAppended = false
              if (startAppended && agent?.session?.append && self.canAppendToolEvent(agent, originLog)) {
                try {
                  agent.session.append('tool/ptc-dispatch', endData)
                  endAppended = true
                } catch (err) {
                  self.ctx.logger?.warn?.('ds-bot: ptc-dispatch log failed: %s', err)
                }
              }
              if (!endAppended) {
                emitInProcessDispatch('tool/ptc-dispatch', {
                  ...endData,
                  arguments: cloneToolArgs(dispatchArgs),
                })
              }
            } catch (err) {
              self.ctx.logger?.warn?.('ds-bot: ptc-dispatch log failed: %s', err)
            }
          })().finally(() => { logWork.delete(task) })
          logWork.add(task)
          return result
        }

        const dispatcher = new NestedToolDispatcher({
          runTool: runNestedTool,
          cwd,
          maxConcurrency: self.config.maxConcurrentTools,
          redactSecrets: self.redactSecrets,
        })

        // 5. Execute via ScriptRunManager (handles foreground wait, startInBackground, approval pause, steer yield, wait_for_script).
        const steerYield = parsed.control?.startInBackground === true
          ? { signal: undefined, dispose: () => {} }
          : self.#createSteerYieldController(exec, sessionId)
        try {
        snapshot = await self.manager.startRun({
          sessionId,
          toolCallId: exec.callId,
          startInBackground: parsed.control?.startInBackground === true,
          ledger,
          signal: exec.signal,
          yieldSignal: steerYield.signal,
          getProgressStats: () => dispatcher.stats(),
          executeFn: async ({ runSignal, pauseTimer, resumeTimer, notify }) => {
            toolSetOwnedByRun = true
            let wallAbort = null
            let wallTimer = null
            let wallTimedOut = false
            let wallRemainingMs = effectiveWallTimeoutMs ?? 0
            let wallStartedAt = 0
            let wallPauseDepth = 0
            let onRunAbort = null
            let effectiveRunSignal = runSignal
            const clearWallTimer = () => {
              if (wallTimer !== null) {
                clearTimeout(wallTimer)
                wallTimer = null
              }
            }
            const armWallTimer = () => {
              if (effectiveWallTimeoutMs === null || wallTimedOut || wallPauseDepth > 0 || wallAbort?.signal.aborted) {
                return
              }
              clearWallTimer()
              wallStartedAt = Date.now()
              wallTimer = setTimeout(() => {
                wallTimer = null
                wallRemainingMs = 0
                wallTimedOut = true
                wallAbort.abort(new Error(`Script wall-clock timeout (${effectiveWallTimeoutMs} ms) exceeded`))
              }, Math.max(0, wallRemainingMs))
              wallTimer.unref?.()
            }
            const pauseWallTimer = () => {
              if (effectiveWallTimeoutMs === null) return
              wallPauseDepth++
              if (wallPauseDepth === 1 && wallTimer !== null) {
                clearWallTimer()
                wallRemainingMs = Math.max(0, wallRemainingMs - (Date.now() - wallStartedAt))
              }
            }
            const resumeWallTimer = () => {
              if (effectiveWallTimeoutMs === null || wallPauseDepth === 0) return
              wallPauseDepth--
              if (wallPauseDepth === 0) {
                armWallTimer()
              }
            }
            const hook = {
              pause: () => {
                pauseTimer()
                pauseWallTimer()
              },
              resume: () => {
                resumeTimer()
                resumeWallTimer()
              },
              sessionId,
              toolCallId: exec.callId,
            }
            const scopeEntries = [
              ...parentScopeEntries.filter(entry => entry.executor.liveApprovalHooks.has(entry.hook)),
              { executor: self, hook },
            ]
            activeScopeEntries = scopeEntries
            self.liveApprovalHooks.add(hook)
            let set = self.activeApprovalHooks.get(sessionId)
            if (set === undefined) self.activeApprovalHooks.set(sessionId, set = new Set())
            set.add(hook)
            if (effectiveWallTimeoutMs !== null) {
              wallAbort = new AbortController()
              effectiveRunSignal = wallAbort.signal
              if (runSignal?.aborted) {
                wallAbort.abort(runSignal.reason)
              } else {
                if (runSignal) {
                  onRunAbort = () => {
                    clearWallTimer()
                    wallAbort.abort(runSignal.reason)
                  }
                  runSignal.addEventListener('abort', onRunAbort, { once: true })
                }
              }
            }
            const unbindRunSignal = self.#bindSignalHooks(effectiveRunSignal, scopeEntries)
            try {
              const { snapshot: storeSnapshot, baseRevisions, baseDefaultRevision } = self.#buildStoreSnapshot(sessionId)
              const activeStore = self.#storeFor(sessionId)
              const storeLimits = activeStore ? {
                maxEntryBytes: activeStore.maxEntryBytes,
                maxTotalBytes: activeStore.maxTotalBytes,
                maxKeys: activeStore.maxKeys,
              } : undefined
              const run = self.workerPool.run({
                code: execCode,
                inputs: parsed.inputs,
                bindings: bindings.map(({ path, toolName }) => ({ path, toolName })),
                catalog: allTools,
                toolDocs,
                storeSnapshot,
                storeLimits,
                limits: {
                  heapBytes: self.config.heapBytes,
                  stackBytes: DEFAULT_STACK_BYTES,
                  cpuMs: self.config.cpuMs,
                },
                signal: effectiveRunSignal,
                scriptOrigin: 'script.js',
                onToolCall: async ({ id, toolName, input, signal: callSignal }) => {
                  const dispatched = await dispatcher.dispatch({ id, toolName, input, signal: callSignal })
                  const handle = `r${dispatched.ordinal}`
                  ledger.recordNestedResult({
                    handle,
                    toolName: dispatched.toolName,
                    label: dispatched.label,
                    value: dispatched.value,
                    readMeta: dispatched.readMeta,
                  })
                  return {
                    value: dispatched.value,
                    isExecuteResult: dispatched.isExecuteResult,
                  }
                },
                onText: ({ value, render }) => {
                  const admitted = ledger.admitText({ value, render })
                  if (!admitted.delivered && admitted.reason === 'output-cap') {
                    throw new Error('Script output exceeded aggregate item or byte limit')
                  }
                },
                onImage: (imageBlock, meta) => {
                  const admitted = ledger.admitImage(imageBlock)
                  if (!admitted.delivered && admitted.reason === 'output-cap') {
                    if (meta?.autoReturn) return admitted
                    const err = new Error('Script image output exceeded aggregate limit')
                    err.code = 'OUTPUT_CAP'
                    throw err
                  }
                  return admitted
                },
                onNotify: (message) => {
                  const admitted = notify(message)
                  if (admitted && !admitted.delivered && admitted.reason === 'output-cap') {
                    throw new Error('Script notify output exceeded aggregate limit')
                  }
                },
              })

              await run.started
              // The time limit is the script's, so starting its sandbox does not count.
              armWallTimer()
              const outcome = await run.result
              clearWallTimer() // Nor does saving its images.
              if (logWork.size > 0) await Promise.allSettled(logWork)
              await ledger.imagesStored(runSignal)

              if (outcome.status === 'completed' || outcome.status === 'exited') {
                // Cancelled during the waits above: a cancelled run leaves nothing in the store.
                if (runSignal?.aborted) return { status: 'cancelled', ...dispatcher.stats() }
                if (outcome.returnValue !== undefined) {
                  ledger.admitText({ value: outcome.returnValue })
                }
                if (outcome.lateErrors) {
                  ledger.recordLateErrors(self.redactSecrets(outcome.lateErrors.join('; ')))
                }
                if (outcome.droppedTimers) ledger.recordDroppedTimers(outcome.droppedTimers)
                if (outcome.storeOpsError) {
                  ledger.recordStoreWarning(outcome.storeOpsError)
                } else {
                  // Record on ledger's unbudgeted closingLine channel so the warning is never
                  // dropped even if outcome.returnValue already filled sharedTextBudget.
                  const { rolledBack, unsaved } = self.#commitStoreOps(sessionId, outcome.storeOps, baseRevisions, baseDefaultRevision)
                  if (rolledBack) ledger.recordStoreWarning(rolledBack)
                  if (unsaved) ledger.recordStoreUnsaved(unsaved)
                }
                const stats = dispatcher.stats()
                // exit() cancels the open calls, and they may have ended by now.
                if (outcome.status === 'exited') stats.inFlightCalls = Math.max(stats.inFlightCalls, outcome.inFlightCount ?? 0)
                return { status: 'completed', ...stats }
              }
              if (wallTimedOut && outcome.status === 'cancelled') {
                const timeoutMsg = `Script wall-clock timeout (${effectiveWallTimeoutMs} ms) exceeded`
                const bounded = ledger.recordOverflowError(self.redactSecrets(timeoutMsg))
                const stats = dispatcher.stats()
                return { status: 'failed', error: bounded, ...stats }
              }
              if (outcome.status === 'cancelled') {
                const stats = dispatcher.stats()
                return { status: 'cancelled', ...stats }
              }
              const formatted = formatFailureMessage(outcome.error, parsed.statementAt)
              const bounded = ledger.recordOverflowError(self.redactSecrets(formatted))
              const stats = dispatcher.stats()
              return { status: 'failed', error: bounded, ...stats }
            } finally {
              clearWallTimer()
              if (onRunAbort && runSignal) runSignal.removeEventListener('abort', onRunAbort)
              activeScopeEntries = null
              unbindRunSignal()
              self.liveApprovalHooks.delete(hook)
              set.delete(hook)
              if (set.size === 0) self.activeApprovalHooks.delete(sessionId)
              self.#releaseHookWaits(hook)
              if (logWork.size > 0) await Promise.allSettled(logWork)
              await ledger.imagesStored(runSignal)
              ledger.close()
              releaseRun()
            }
          },
        })
        } finally {
          steerYield.dispose()
        }
        } finally {
          if (!toolSetOwnedByRun) releaseRun()
        }

        return self.#formatSnapshotResult(snapshot)
      },
    })
  }

  #createSteerYieldController(exec, sessionId) {
    const agent = exec?.agent
    if (agent === undefined || agent === null) return { signal: undefined, dispose: () => {} }
    const allowed = () => this.canYieldOnSteer === undefined || this.canYieldOnSteer(sessionId, agent) === true
    const hasPendingUserSteer = () => (agent.inbox?.nextStep ?? []).some(message => message?.source?.kind === 'user')
    const controller = new AbortController()
    const triggerIfSteered = () => {
      if (controller.signal.aborted) return
      if (!allowed() || !hasPendingUserSteer()) return
      controller.abort('user_steer')
    }
    const disposers = []
    if (typeof this.ctx?.on === 'function') {
      const offInserted = this.ctx.on('agent/inbox/inserted', ({ agent: subject } = {}) => {
        if (subject === agent || (subject?.id !== undefined && subject.id === sessionId)) {
          triggerIfSteered()
        }
      })
      if (typeof offInserted === 'function') disposers.push(offInserted)
      const offEvent = this.ctx.on('session/event', (session, event) => {
        if (session?.id !== sessionId) return
        if (event?.type === 'agent/inbox/spliced'
          && event.data?.target === 'next-step'
          && (event.data.inserted ?? []).some(message => message?.source?.kind === 'user')) {
          triggerIfSteered()
        }
      })
      if (typeof offEvent === 'function') disposers.push(offEvent)
    }
    triggerIfSteered()
    return {
      signal: controller.signal,
      dispose: () => {
        for (const off of disposers.splice(0)) {
          try { off() } catch {}
        }
      },
    }
  }

  #createWaitForScriptTool() {
    const self = this
    return defineTool({
      name: 'wait_for_script',
      finalizeContent: (_exec, result) => self.finalizeContent(result),
      description: WAIT_FOR_SCRIPT_DESCRIPTION,
      parameters: {
        toolCallId: { type: 'string', required: true, description: 'The toolCallId of the Script run (exact or unambiguous prefix).' },
        action: { type: 'string', enum: ['wait', 'status', 'kill'], description: '"wait" (default), "status", or "kill".' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
          if (value && Array.isArray(value.blocks)) return value.blocks
          return [{ type: 'text', text: String(value ?? '') }]
        },
      },
      async execute(args, exec) {
        const sessionId = exec.agent?.session?.id ?? exec.agent?.id ?? 'default'
        self.#noteSessionAgent(sessionId, exec.agent)
        const action = args.action ?? 'wait'
        const steerYield = action === 'wait'
          ? self.#createSteerYieldController(exec, sessionId)
          : { signal: undefined, dispose: () => {} }
        const pendingRun = {}
        self.livePendingRuns.add(pendingRun)
        try {
          const snapshot = await self.manager.waitForScript({
            sessionId,
            toolCallId: args.toolCallId,
            action,
            signal: exec.signal,
            yieldSignal: steerYield.signal,
          })
          return self.#formatSnapshotResult(snapshot)
        } finally {
          steerYield.dispose()
          self.livePendingRuns.delete(pendingRun)
          self.#finalizeWhenDone()
        }
      },
    })
  }

  // A message refers to a stored image and never holds its bytes. DSH cannot send a block
  // without that reference: each later request of the Session would fail. So an image that
  // cannot be stored, or a reference to one that is not there, becomes a line of text.
  async #storedImage(block) {
    try {
      const attachments = this.ctx.get?.('attachments')
      if (attachments === undefined) throw new Error('this host has no image storage')
      const attachment = block.attachment === undefined
        ? await attachments.saveImage({ data: Buffer.from(block.source.data, 'base64'), mediaType: block.source.mediaType })
        : (await attachments.readImage(block.attachment)).ref
      return { type: 'image', attachment }
    } catch (error) {
      return { type: 'text', text: `[Image not shown: ${String(error?.message ?? error).slice(0, 240)}]` }
    }
  }

  #formatSnapshotResult(snapshot) {
    const blocks = [...(snapshot.blocks ?? [])]
    if (snapshot.status === 'running') {
      const summary = JSON.stringify({
        toolCallId: snapshot.toolCallId,
        status: 'running',
        ...(snapshot.yieldedBy ? { yieldedBy: snapshot.yieldedBy } : {}),
        ...(snapshot.logPath ? { logPath: snapshot.logPath } : {}),
      })
      const note = snapshot.yieldedBy === 'user_steer'
        ? 'Yielded foreground wait so you can read the user’s new message right away; the script continues in the background and will notify you when it finishes.'
        : ''
      const trailing = [snapshot.progressLine, note, summary].filter(Boolean).join('\n')
      blocks.push({ type: 'text', text: trailing })
      return {
        status: 'running',
        toolCallId: snapshot.toolCallId,
        ...(snapshot.yieldedBy ? { yieldedBy: snapshot.yieldedBy } : {}),
        blocks,
      }
    }
    if (snapshot.closingLine) {
      blocks.push({ type: 'text', text: snapshot.closingLine })
    }
    if (snapshot.status === 'failed') {
      const parts = [
        // An error is text only.
        ...blocks.map(b => (b.type === 'text' ? b.text : '[Image not shown: the script failed]')),
        snapshot.error ? `Error: ${snapshot.error}` : 'Error: Script execution failed',
      ].filter(Boolean)
      throw new HarnessError(parts.join('\n\n'), 'CODE_RUN_FAILED')
    }
    if (blocks.length === 0) {
      blocks.push({ type: 'text', text: '(script completed with no output)' })
    }
    return {
      status: snapshot.status,
      toolCallId: snapshot.toolCallId,
      ...(snapshot.logPath ? { logPath: snapshot.logPath } : {}),
      blocks,
    }
  }

  describe(tools) {
    // Compatibility surface matching the earlier executor API. DSH 0.3 calls the root's
    // getAll()/get() entries directly; this projection stays for callers and tests that
    // inspect the model-facing surface from a list of visible tool definitions.
    const visible = this.visibleTools(Array.isArray(tools) ? tools : [])
    const programSchemas = this.config.mode === 'layered'
      ? [runCodeSchema(), waitForScriptSchema(), toolSearchSchema()]
      : [runCodeSchema(), waitForScriptSchema()]
    const programNames = this.config.mode === 'layered'
      ? ['run_code', 'wait_for_script', 'tool_search']
      : ['run_code', 'wait_for_script']
    if (this.config.mode === 'code-only') return { schemas: programSchemas }
    const direct = visible.filter(tool => isDirectTool(tool, this.config.mode, {
      foldMcpInHybrid: this.config.foldMcpInHybrid,
    }))
    const directSchemas = direct.map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }))
    return {
      schemas: [...directSchemas, ...programSchemas],
      knownNames: [...new Set([...direct.map(tool => tool.name), ...programNames])],
    }
  }

  canAppendToolEvent(agent, log) {
    const session = agent?.session
    if (session === undefined) return false
    const hasEventLog = typeof session.eventAt === 'function' && Number.isInteger(session.seq)
    if (!hasEventLog || session.seq === 0) return true
    let sawLifecycle = false
    for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
      const ev = session.eventAt(seq)
      if (ev?.type === 'step/end' || ev?.type === 'turn/end') return false
      if (ev?.type === 'step/start') {
        sawLifecycle = true
        if (log?.turn !== undefined && ev.data?.turn !== log.turn) return false
        if (log?.step !== undefined && ev.data?.step !== log.step) return false
        break
      }
      if (ev?.type === 'turn/start') return false
    }
    if (!sawLifecycle) return true
    const agents = this.ctx.get?.('agents')
    if (typeof agents?.turnBoundaryOf === 'function') {
      try {
        const boundary = agents.turnBoundaryOf(session)
        if (boundary?.openTurnStartSeq === null || boundary?.openTurnStartSeq === undefined) return false
      } catch {
        return false
      }
    }
    return true
  }

  async execute(input) {
    const registry = this
    const sessionId = input?.agent?.session?.id ?? input?.agent?.id
    this.#noteSessionAgent(sessionId, input?.agent)
    const open = new Set((input.calls ?? []).filter(call => call.name === 'wait_for_script').map(call => call.id))
    this._waitCalls += open.size
    const close = id => {
      if (!open.delete(id)) return
      this._waitCalls -= 1
      this.#finalizeWhenDone()
    }
    const refuseClosedTurn = (kind) => {
      const err = new Error(`Refused to append ${kind} outside an open turn/step`)
      err.code = 'CODE_MODE_CLOSED_TURN'
      this.ctx.logger?.warn?.('ds-bot: %s (session=%s)', err.message, input.agent?.session?.id ?? 'unknown')
      throw err
    }
    if (input.log !== undefined && Array.isArray(input.calls) && input.calls.length > 0 && !this.canAppendToolEvent(input.agent, input.log)) {
      refuseClosedTurn('tool/call')
    }
    const outerCap = this.config.maxResultChars ?? (this.config.sharedTextBudget + 1024)
    const pipeline = new ToolExecutionPipeline(this.ctx, {
      get: (name, scope, toolStep) => {
        const entry = registry.get(name, scope)
        return entry !== undefined && (toolStep?.declares(entry) ?? true) ? entry : undefined
      },
    })
    const batchPipeline = {
      executionMode: exec => pipeline.executionMode(exec),
      prepare: exec => pipeline.prepare(exec),
      dispatch: exec => pipeline.dispatch(exec),
      complete: async (exec, outcome) => {
        const result = await pipeline.complete(exec, outcome)
        close(exec.callId)
        if (input.log !== undefined && !this.canAppendToolEvent(input.agent, input.log)) {
          refuseClosedTurn('tool/result')
        }
        if (exec.name === 'run_code' || exec.name === 'wait_for_script' || exec.name === 'tool_search') {
          return capResultContent(result, outerCap)
        }
        if (
          !registry._disposeResult
          && (registry.config.mode === 'script' || registry.config.mode === 'layered')
          && !registry.config.strictScriptDirectCalls
          && !exec.parent
          && !result.isError
          && !result.additionalContexts?.some(m => m?.source?.kind === 'code-mode')
          && !(registry.config.mode === 'layered' ? CONTROL_PLANE_TOOLS : TOP_LEVEL_ONLY_TOOLS).has(exec.name)
        ) {
          const programTools = registry.bindings(exec.agent, exec.toolStep)
          let reminderText
          if (registry.config.mode === 'layered') {
            reminderText = buildSoftDirectCallNudge(exec.name, dotPathForToolName(exec.name))
          } else {
            const binding = buildBindings([...programTools.values()], registry.config.mode).find(entry => entry.toolName === exec.name)
            if (binding !== undefined) {
              reminderText = `[code-mode] Note: "${exec.name}" is bound inside run_code as ${formatBindingAccess(binding)}(args). Next time, call it inside run_code to batch related steps in one turn.`
            }
          }
          if (reminderText !== undefined) {
            const reminder = createUserMessage({
              content: [{
                type: 'text',
                text: reminderText,
              }],
              source: { kind: 'code-mode', internal: true },
            })
            return {
              ...result,
              additionalContexts: [...(result.additionalContexts ?? []), reminder],
            }
          }
        }
        return result
      },
    }
    try {
      return await executeToolBatch(input, batchPipeline)
    } finally {
      for (const id of [...open]) close(id)
    }
  }

  // A call that waits for a script hears of new messages through this scope.
  #finalizeWhenDone() {
    if (this._disposed && this._waitCalls === 0 && this.liveApprovalHooks.size === 0 && this.livePendingRuns.size === 0) {
      this.#finalizeApprovalDisposal()
    }
  }

  #finalizeApprovalDisposal() {
    this._disposeApproval?.()
    this._disposeApproval = undefined
    this._disposeLocalApproval?.()
    this._disposeLocalApproval = undefined
    for (const paused of this.activeLocalApprovalWaits.values()) {
      for (const hook of paused) {
        try { hook.resume() } catch {}
      }
    }
    this.activeLocalApprovalWaits.clear()
    this.liveApprovalHooks.clear()
    this.activeApprovalHooks.clear()
    this.activeCallApprovalHooks.clear()
    this.activeSignalApprovalHooks.clear()
    this.livePendingRuns.clear()
    this._settle()
  }

  dispose() {
    this._disposed = true
    this._disposePrompt?.()
    this._disposePrompt = undefined
    this._disposeAddedTools?.()
    this._disposeAddedTools = undefined
    this._disposeResult?.()
    this._disposeResult = undefined
    this._disposeAgentDisposed?.()
    this._disposeAgentDisposed = undefined
    // If active runs survive a hot mode switch (because the session's ScriptRunManager is
    // preserved), keep approval listeners attached until the last live or dry-running script
    // settles; live tool revocation is enforced directly by this.pipeline's get() callback.
    // The listeners belong to the scope of `ctx`, so its owner waits for `settled` as well.
    this.#finalizeWhenDone()
    if (this.ownsManager) this.manager.disposeAll()
    if (this.ownsWorkerPool) this.workerPool.dispose()
    if (this.ownsSessionStore) {
      for (const store of this._sessionStores.values()) store.clear()
      this._sessionStores.clear()
    }
    this._sessionAgents.clear()
    this._lockedPolicyFingerprint = null
    this._lockedToolNames = null
    this.catalogLock.clear()
  }
}

export const createFallbackRegistry = () => new NativeToolRegistry()

export function apply(ctx, config, options) {
  const executor = new CodeModeRegistry(ctx, config, options)
  const disposeExecutor = ctx.tools.setRoot(executor)
  let disposed = false
  const disposeAll = () => {
    if (disposed) return
    disposed = true
    executor.dispose()
    disposeExecutor?.()
  }
  executor.disposeSync = disposeAll
  ctx.effect(() => disposeAll, 'ds-bot: code-mode registry')
  executor.install()
  return executor
}
