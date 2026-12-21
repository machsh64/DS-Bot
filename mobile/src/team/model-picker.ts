import type { Bot, Room, TeamState } from '../connection.ts'
import {
  agentAvatar,
  badgeOf,
  botEngineOf,
  engineOfRef,
  isEngineSwitch,
  isLocalRoute,
  logoOf,
  modelsFor,
  routeOf,
} from '../../../ds-bot/src/shared/agent-routes.js'

export {
  agentAvatar,
  badgeOf,
  botEngineOf,
  engineOfRef,
  isEngineSwitch,
  isLocalRoute,
  logoOf,
  modelsFor,
  routeOf,
}

export interface Reasoning {
  efforts?: { id: string; name: string }[]
  defaultEffort?: string
}

export type ModelItem = NonNullable<TeamState['models']>[number] & {
  id?: string
  provider?: string
  providerName?: string
  needsKey?: boolean
  reasoning?: Reasoning
}

export interface LocalAgentEntry {
  route: string
  name: string
  baseRoute?: string
  profileId?: string
  version?: string
  command?: string
  args?: string[]
  signIn?: string
  signedIn?: boolean | null
}

export interface LocalAgentsResponse {
  detected?: {
    route: string
    name: string
    version?: string
    signIn?: string
    signedIn?: boolean | null
  }[]
  profiles?: {
    id: string
    route: string
    baseRoute?: string
    name: string
    displayName?: string
    version?: string
    signIn?: string
    signedIn?: boolean | null
    available?: boolean
  }[]
  custom?: {
    route: string
    name: string
    command?: string
    args?: string[]
    available?: boolean
  }[]
}

export type TranslateFn = (text: string, vars?: Record<string, string | number>) => string

const identityTranslate: TranslateFn = (text, vars) => (
  vars === undefined
    ? text
    : text.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ''))
)

export function modelNameOf(model: Pick<ModelItem, 'id' | 'name' | 'ref'>, translate: TranslateFn = identityTranslate): string {
  return model.id === 'default' && isLocalRoute(model.ref) ? translate('CLI default') : model.name
}

export function groupModels(models: readonly ModelItem[]): [string, ModelItem[]][] {
  const groups = new Map<string, ModelItem[]>()
  for (const model of models ?? []) {
    const provider = model.provider ?? model.providerName ?? model.ref.split('/')[0]
    if (!groups.has(provider)) groups.set(provider, [])
    groups.get(provider)!.push(model)
  }
  const names = new Map<string, number>()
  for (const list of groups.values()) {
    const name = list[0].providerName ?? list[0].ref.split('/')[0]
    names.set(name, (names.get(name) ?? 0) + 1)
  }
  return [...groups].map(([provider, list]) => {
    const name = list[0].providerName ?? provider
    return [(names.get(name) ?? 0) > 1 ? `${name} (${provider})` : name, list]
  })
}

export function filterModelGroups(
  models: readonly ModelItem[],
  query: string,
  translate: TranslateFn = identityTranslate,
): [string, ModelItem[]][] {
  const tokens = typeof query === 'string' ? query.trim().toLowerCase().split(/\s+/).filter(Boolean) : []
  const groups = groupModels(models)
  if (tokens.length === 0) return groups
  return groups
    .map(([provider, list]): [string, ModelItem[]] => [
      provider,
      list.filter((model) => {
        const hay = `${model.name ?? ''} ${modelNameOf(model, translate)} ${model.ref ?? ''} ${model.provider ?? ''} ${model.providerName ?? ''}`.toLowerCase()
        return tokens.every(token => hay.includes(token))
      }),
    ])
    .filter(([, list]) => list.length > 0)
}

export function groupIdOf(list: readonly ModelItem[]): string {
  return list[0]?.provider ?? (typeof list[0]?.ref === 'string' ? list[0].ref.split('/')[0] : '')
}

export function currentGroupId(groups: readonly [string, ModelItem[]][], current: string | undefined): string | undefined {
  if (current === undefined || current === '') return undefined
  const found = groups.find(([, list]) => list.some(model => model.ref === current))
  return found === undefined ? undefined : groupIdOf(found[1])
}

export function groupOpen({
  id,
  index,
  currentId,
  filtering,
  manual,
}: {
  id: string
  index: number
  currentId: string | undefined
  filtering: boolean
  manual: Record<string, boolean>
}): boolean {
  if (filtering) return true
  const chosen = manual[id]
  if (chosen !== undefined) return chosen
  return currentId === undefined ? index === 0 : id === currentId
}

export function toggledGroup(manual: Record<string, boolean>, id: string, open: boolean): Record<string, boolean> {
  return { ...manual, [id]: !open }
}

// What a Bot runs on, for display: the chosen model, else the one it last ran on.
export function modelOf(
  bot: Pick<Bot, 'model' | 'appliedModel'>,
  models: readonly ModelItem[],
  translate: TranslateFn = identityTranslate,
): { ref: string; name: string; provider: string; served: boolean; local: boolean } | undefined {
  const ref = bot.model ?? bot.appliedModel
  if (!ref) return undefined
  const served = models.find(model => model.ref === ref)
  const [provider, ...rest] = ref.split('/')
  const local = isLocalRoute(ref)
  const fallbackId = rest.join('/')
  const name = served !== undefined
    ? modelNameOf(served, translate)
    : (fallbackId === 'default' && local ? translate('CLI default') : fallbackId)
  return {
    ref,
    name,
    provider: served?.providerName ?? provider,
    served: served !== undefined,
    local,
  }
}

const EFFORT_RANK = new Map(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((id, rank) => [id, rank]))

export function orderedEfforts(efforts: readonly { id: string; name: string }[]): { id: string; name: string }[] {
  if (efforts.length < 2) return [...efforts]
  const rankOf = (effort: { id: string; name: string }) => EFFORT_RANK.get(String(effort?.id ?? '').trim().toLowerCase())
  if (!efforts.some(effort => rankOf(effort) !== undefined)) return [...efforts]
  return efforts
    .map((effort, index) => ({ effort, index, rank: rankOf(effort) }))
    .sort((a, b) => {
      if (a.rank !== undefined && b.rank !== undefined) return a.rank - b.rank || a.index - b.index
      if (a.rank !== undefined) return -1
      if (b.rank !== undefined) return 1
      return a.index - b.index
    })
    .map(entry => entry.effort)
}

export function effortLabel(
  reasoning: Reasoning | null | undefined,
  effort: string | undefined,
  translate: TranslateFn = identityTranslate,
): string | undefined {
  const efforts = orderedEfforts(reasoning?.efforts ?? [])
  if (efforts.length === 0) return undefined
  const picked = efforts.some(e => e.id === effort) ? effort : undefined
  const current = picked ?? reasoning?.defaultEffort
  return current === undefined ? translate('Default') : efforts.find(e => e.id === current)?.name ?? current
}

// When the model names its default level the stops are the levels and a reset
// clears back to Default; otherwise Default sits at the first stop.
export function effortStops(
  reasoning: Reasoning | null | undefined,
  translate: TranslateFn = identityTranslate,
): { effort?: string; label: string }[] {
  const efforts = orderedEfforts(reasoning?.efforts ?? [])
  if (efforts.length === 0) return []
  const hasDefault = efforts.some(effort => effort.id === reasoning?.defaultEffort)
  const levels = efforts.map(effort => ({ effort: effort.id, label: effort.name }))
  return hasDefault ? levels : [{ label: translate('Default') }, ...levels]
}

export function normalizeLocalAgents(view: LocalAgentsResponse | null | undefined): LocalAgentEntry[] {
  if (!view) return []
  const detected: LocalAgentEntry[] = (view.detected ?? []).map(agent => ({
    route: agent.route,
    name: agent.name,
    version: agent.version,
    signIn: agent.signIn,
    signedIn: agent.signedIn,
  }))
  const profiles: LocalAgentEntry[] = (view.profiles ?? [])
    .filter(profile => profile.available !== false)
    .map(profile => ({
      route: profile.route,
      baseRoute: profile.baseRoute,
      profileId: profile.id,
      name: profile.displayName ?? profile.name,
      version: profile.version,
      signIn: profile.signIn,
      signedIn: profile.signedIn,
    }))
  const custom: LocalAgentEntry[] = (view.custom ?? [])
    .filter(agent => agent.available !== false)
    .map(agent => ({
      route: agent.route,
      name: agent.name,
      command: agent.command,
      args: agent.args,
      signedIn: null,
    }))
  return [...detected, ...profiles, ...custom]
}

export function localAgentModelsFor(rosterModels: readonly ModelItem[], agent: Pick<LocalAgentEntry, 'route' | 'name'>): ModelItem[] {
  const list = (rosterModels ?? []).filter(model => routeOf(model.ref) === agent.route)
  if (list.length > 0) return list
  return [{
    ref: `${agent.route}/default`,
    id: 'default',
    name: 'CLI default',
    provider: agent.route,
    providerName: agent.name,
  }]
}

export function mergeLocalAgents(
  agents: readonly LocalAgentEntry[],
  rosterModels: readonly ModelItem[],
  currentEngine?: string,
): LocalAgentEntry[] {
  const seen = new Set<string>()
  const out: LocalAgentEntry[] = []
  for (const agent of agents ?? []) {
    if (!agent?.route || seen.has(agent.route)) continue
    seen.add(agent.route)
    out.push(agent)
  }
  const fallbackRoutes = new Map<string, LocalAgentEntry>()
  for (const model of rosterModels ?? []) {
    const route = routeOf(model?.ref)
    if (!isLocalRoute(model?.ref) || seen.has(route) || fallbackRoutes.has(route)) continue
    fallbackRoutes.set(route, { route, name: model.providerName ?? route, signedIn: null })
  }
  if (currentEngine && isLocalRoute(currentEngine) && !seen.has(currentEngine) && !fallbackRoutes.has(currentEngine)) {
    fallbackRoutes.set(currentEngine, { route: currentEngine, name: currentEngine, signedIn: null })
  }
  for (const entry of fallbackRoutes.values()) out.push(entry)
  return out
}

export function filterLocalAgents(
  agents: readonly LocalAgentEntry[],
  rosterModels: readonly ModelItem[],
  query: string,
  translate: TranslateFn = identityTranslate,
): { agent: LocalAgentEntry; models: ModelItem[] }[] {
  const tokens = typeof query === 'string' ? query.trim().toLowerCase().split(/\s+/).filter(Boolean) : []
  const result: { agent: LocalAgentEntry; models: ModelItem[] }[] = []
  for (const agent of agents ?? []) {
    const models = localAgentModelsFor(rosterModels, agent)
    if (tokens.length === 0) {
      result.push({ agent, models })
      continue
    }
    const agentHay = `${agent.name ?? ''} ${agent.route ?? ''}`.toLowerCase()
    if (tokens.every(token => agentHay.includes(token))) {
      result.push({ agent, models })
      continue
    }
    const matched = models.filter((model) => {
      const hay = `${agentHay} ${model.name ?? ''} ${modelNameOf(model, translate)} ${model.ref ?? ''} ${model.providerName ?? ''}`.toLowerCase()
      return tokens.every(token => hay.includes(token))
    })
    if (matched.length > 0) result.push({ agent, models: matched })
  }
  return result
}

// A Bot that wears its old CLI's logo changes it along; a picture of its own stays.
export function avatarAfter(bot: Pick<Bot, 'avatar' | 'engine' | 'model' | 'appliedModel'>, target: string): Record<string, unknown> {
  const currentEngine = botEngineOf(bot)
  const worn = currentEngine === undefined ? undefined : agentAvatar(currentEngine)?.image
  if (worn === undefined || bot.avatar === undefined || bot.avatar.image !== worn) return {}
  const { image: _worn, imageRef: _ref, ...rest } = bot.avatar
  const logo = isLocalRoute(target) ? agentAvatar(routeOf(target))?.image : undefined
  if (logo !== undefined) return { avatar: { ...rest, image: logo } }
  return { avatar: Object.keys(rest).length > 0 ? rest : null }
}

// The update-bot patch that moves a Bot across engines (model <-> CLI or CLI A <-> CLI B),
// matching ds-bot/src/client/bot-draft.js engineSwitchPatch and ds-bot/src/host/roster.js.
export function engineSwitchPatch(bot: Pick<Bot, 'avatar' | 'engine' | 'model' | 'appliedModel'>, target: string): Record<string, unknown> {
  return {
    model: target,
    effort: null,
    changeEngine: true,
    ...avatarAfter(bot, target),
  }
}

export function runModeNotes({
  bot,
  rooms,
  target,
  agent,
  translate = identityTranslate,
}: {
  bot: Pick<Bot, 'id' | 'capabilities' | 'private'>
  rooms?: readonly Room[]
  target: string
  agent?: Pick<LocalAgentEntry, 'name' | 'signedIn'>
  translate?: TranslateFn
}): string[] {
  const groups = (rooms ?? []).filter(room => room.members?.includes(bot.id)).length
  const notes = [groups === 0
    ? translate('Its own chat starts a new part with a handoff before the next turn.')
    : translate('Its own chat and {count} group chats each start a new part with a handoff before the next turn.', { count: groups })]
  notes.push(translate('Earlier messages stay readable. Its memory and instructions stay the same.'))
  if (!isLocalRoute(target)) return notes
  if ((bot.capabilities ?? []).length > 0) notes.push(translate('Its shared MCP servers and skills do not reach a local agent.'))
  if (agent?.signedIn === false) notes.push(translate('{agent} is not signed in. Sign in first, or its turns fail.', { agent: agent.name }))
  if (bot.private === true) notes.push(translate('The privacy rules of a private Bot do not cover the tools of a local agent.'))
  return notes
}

export type PickResolution =
  | { kind: 'noop' }
  | { kind: 'confirm'; target: string }
  | { kind: 'save'; patch: Record<string, unknown> }

// Resolves a tap on a model row: cross-engine switches require confirmation (which sends
// changeEngine: true); same-engine picks save immediately whenever the model changed or
// was previously unset (inherited/applied only).
export function resolveModelPick(
  bot: Pick<Bot, 'avatar' | 'engine' | 'model' | 'appliedModel'>,
  target: string,
  allowEngineSwitch = true,
): PickResolution {
  if (!target) return { kind: 'noop' }
  if (allowEngineSwitch && isEngineSwitch(bot, target)) {
    return { kind: 'confirm', target }
  }
  const current = bot.model ?? bot.appliedModel
  if (target === current && Boolean(bot.model)) {
    return { kind: 'noop' }
  }
  return { kind: 'save', patch: { model: target } }
}
