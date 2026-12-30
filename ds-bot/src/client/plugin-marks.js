// Brand marks and clean domain metadata for DS Bot's Plugins panel.
// All built-in marks are original DS Bot artwork.
// Marks render in calm grayscale when inactive and bloom into full color on
// activation, matching Connectors (connectors-page.js).
import { createElement as h } from 'react'
import { isExternalBrowserPlugin } from './browser-plugin-mode.js'

const svg = (...kids) => h('svg', { width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true }, ...kids)

// Bot Browser: clean browser frame with a crisp interactive pointer cursor.
const BotBrowserMark = () => svg(
  h('rect', { x: 2.5, y: 4, width: 19, height: 16, rx: 3.2, stroke: '#2563EB', strokeWidth: 1.6 }),
  h('path', { d: 'M2.5 8.5h19', stroke: '#3B82F6', strokeWidth: 1.4 }),
  h('circle', { cx: 5.4, cy: 6.3, r: 0.85, fill: '#3B82F6' }),
  h('circle', { cx: 7.9, cy: 6.3, r: 0.85, fill: '#60A5FA' }),
  h('path', {
    d: 'M10.2 11.1 16.4 13.7l-2.6.8-.9 2.6-2.7-6Z',
    fill: '#10B981',
    stroke: '#059669',
    strokeWidth: 1.15,
    strokeLinejoin: 'round',
  }),
)

// Read-only Browser: clean browser frame with a quiet cobalt viewing eye.
const ReadonlyBrowserMark = () => svg(
  h('rect', { x: 2.5, y: 4, width: 19, height: 16, rx: 3.2, stroke: '#3B82F6', strokeWidth: 1.6 }),
  h('path', { d: 'M2.5 8.5h19', stroke: '#3B82F6', strokeWidth: 1.4 }),
  h('path', { d: 'M6.8 14.3c1.25-1.9 3.15-2.85 5.2-2.85s3.95.95 5.2 2.85c-1.25 1.9-3.15 2.85-5.2 2.85s-3.95-.95-5.2-2.85Z', stroke: '#2563EB', strokeWidth: 1.5, strokeLinejoin: 'round' }),
  h('circle', { cx: 12, cy: 14.3, r: 1.5, fill: '#2563EB' }),
)

// Clean restrained fallback marks for non-browser / custom plugins.
const CustomBrowserMark = () => svg(
  h('circle', { cx: 12, cy: 12, r: 8.5, stroke: '#3B82F6', strokeWidth: 1.6 }),
  h('path', { d: 'M3.8 12h16.4M12 3.5c2.4 2.3 3.7 5.2 3.7 8.5s-1.3 6.2-3.7 8.5c-2.4-2.3-3.7-5.2-3.7-8.5s1.3-6.2 3.7-8.5Z', stroke: '#3B82F6', strokeWidth: 1.4 }),
)

const ProtocolMark = () => svg(
  h('path', { d: 'M5.5 9h13M14.8 5.8 18.5 9l-3.7 3.2', stroke: '#4F46E5', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  h('path', { d: 'M18.5 15h-13M9.2 11.8 5.5 15l3.7 3.2', stroke: '#0EA5E9', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round' }),
)

const TeamMark = () => svg(
  h('path', { d: 'M12 6.8 6.8 16h10.4L12 6.8Z', stroke: '#10B981', strokeWidth: 1.5, strokeLinejoin: 'round' }),
  h('circle', { cx: 12, cy: 6.5, r: 2.2, fill: '#6366F1' }),
  h('circle', { cx: 6.8, cy: 16.2, r: 2.1, fill: '#10B981' }),
  h('circle', { cx: 17.2, cy: 16.2, r: 2.1, fill: '#3B82F6' }),
)

const DevCodeMark = () => svg(
  h('path', { d: 'M8.5 8 4.5 12l4 4M15.5 8l4 4-4 4', stroke: '#4F46E5', strokeWidth: 1.85, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  h('path', { d: 'M13.4 6.5 10.6 17.5', stroke: '#0EA5E9', strokeWidth: 1.7, strokeLinecap: 'round' }),
)

const TerminalMark = () => svg(
  h('rect', { x: 3, y: 4.5, width: 18, height: 15, rx: 3.2, stroke: '#0D9488', strokeWidth: 1.6 }),
  h('path', { d: 'M7.2 9.8 10.2 12.2 7.2 14.6', stroke: '#0D9488', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  h('path', { d: 'M12 14.8h4.5', stroke: '#64748B', strokeWidth: 1.7, strokeLinecap: 'round' }),
)

const GenericMcpMark = () => svg(
  h('path', { d: 'M7.5 15.2 12 10.7l4.5 4.5M12 10.7V6.5', stroke: '#7C3AED', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  h('circle', { cx: 12, cy: 6, r: 1.9, fill: '#0EA5E9' }),
  h('circle', { cx: 7.5, cy: 15.8, r: 2, fill: '#7C3AED' }),
  h('circle', { cx: 16.5, cy: 15.8, r: 2, fill: '#7C3AED' }),
)

const ModularPluginMark = () => svg(
  h('path', { d: 'M12 4.6 18.4 8.3v7.4L12 19.4l-6.4-3.7V8.3L12 4.6Z', stroke: '#6366F1', strokeWidth: 1.6, strokeLinejoin: 'round' }),
  h('path', { d: 'M12 12v7.4M5.6 8.3 12 12l6.4-3.7', stroke: '#6366F1', strokeWidth: 1.4, strokeLinejoin: 'round' }),
)

// Bespoke original marks for curated Bot & sidebar plugins.
const StarboardMark = () => svg(
  h('path', { d: 'M6.5 16.5 11.5 7.5l6 4.5-5 5.5-6-1Z', stroke: '#6366F1', strokeWidth: 1.45, strokeLinejoin: 'round' }),
  h('path', { d: 'm12 4.2.9 2.3 2.4.9-2.4.9-.9 2.3-.9-2.3-2.4-.9 2.4-.9.9-2.3Z', fill: '#F59E0B' }),
  h('circle', { cx: 6.5, cy: 16.5, r: 2, fill: '#10B981' }),
  h('circle', { cx: 17.5, cy: 12, r: 1.9, fill: '#3B82F6' }),
  h('circle', { cx: 12.5, cy: 17.5, r: 1.8, fill: '#8B5CF6' }),
)

const ThreadMapMark = () => svg(
  h('path', { d: 'M6.5 5.5v13M6.5 9.5h4.5a3 3 0 0 1 3 3v3a3 3 0 0 0 3 3', stroke: '#0EA5E9', strokeWidth: 1.65, strokeLinecap: 'round' }),
  h('circle', { cx: 6.5, cy: 5.5, r: 2.1, fill: '#2563EB' }),
  h('circle', { cx: 6.5, cy: 18.5, r: 2.1, fill: '#10B981' }),
  h('circle', { cx: 17, cy: 18.5, r: 2.1, fill: '#6366F1' }),
  h('circle', { cx: 14, cy: 12.5, r: 1.7, fill: '#0EA5E9' }),
)

const HeadbotMark = () => svg(
  h('rect', { x: 8.5, y: 4, width: 7, height: 5.5, rx: 1.8, stroke: '#4F46E5', strokeWidth: 1.55 }),
  h('path', { d: 'M12 9.5v3.2M6.5 15.2v-2.5h11v2.5', stroke: '#6366F1', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  h('rect', { x: 3.5, y: 15.2, width: 6, height: 4.8, rx: 1.6, fill: '#10B981' }),
  h('rect', { x: 14.5, y: 15.2, width: 6, height: 4.8, rx: 1.6, fill: '#0EA5E9' }),
)

const EnhanceMark = () => svg(
  h('rect', { x: 4, y: 4, width: 12.5, height: 16, rx: 2.5, stroke: '#2563EB', strokeWidth: 1.55 }),
  h('path', { d: 'M7.2 8.8h6M7.2 12.2h4.5M7.2 15.6h3.5', stroke: '#3B82F6', strokeWidth: 1.5, strokeLinecap: 'round' }),
  h('path', { d: 'm18 11.2.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2Z', fill: '#F59E0B' }),
)

const ReflexMark = () => svg(
  h('path', { d: 'M5 12a7 7 0 0 1 12.2-4.7M19 12a7 7 0 0 1-12.2 4.7', stroke: '#0EA5E9', strokeWidth: 1.55, strokeLinecap: 'round' }),
  h('path', { d: 'M13 6.5 8.8 12.5h3.4L11 17.5l4.2-6h-3.4L13 6.5Z', fill: '#F59E0B', stroke: '#D97706', strokeWidth: 0.9, strokeLinejoin: 'round' }),
)

const ChannelMark = () => svg(
  h('path', { d: 'M4.5 6.8A2.8 2.8 0 0 1 7.3 4h9.4a2.8 2.8 0 0 1 2.8 2.8v6.4a2.8 2.8 0 0 1-2.8 2.8H11l-4 3.5V16h-.3a2.2 2.2 0 0 1-2.2-2.2V6.8Z', stroke: '#10B981', strokeWidth: 1.6, strokeLinejoin: 'round' }),
  h('path', { d: 'M8.5 9.2h7M8.5 12.4h4.8', stroke: '#059669', strokeWidth: 1.6, strokeLinecap: 'round' }),
)

const ModelPanelMark = () => svg(
  h('path', { d: 'M5 7h14M5 12h14M5 17h14', stroke: '#94A3B8', strokeWidth: 1.55, strokeLinecap: 'round' }),
  h('circle', { cx: 9, cy: 7, r: 2.2, fill: '#4F46E5' }),
  h('circle', { cx: 15, cy: 12, r: 2.2, fill: '#0EA5E9' }),
  h('circle', { cx: 11, cy: 17, r: 2.2, fill: '#10B981' }),
)

const ChartsMark = () => svg(
  h('path', { d: 'M4.5 19h15', stroke: '#64748B', strokeWidth: 1.5, strokeLinecap: 'round' }),
  h('rect', { x: 6, y: 12, width: 2.8, height: 5.5, rx: 1, fill: '#3B82F6' }),
  h('rect', { x: 10.6, y: 8.5, width: 2.8, height: 9, rx: 1, fill: '#6366F1' }),
  h('rect', { x: 15.2, y: 5.5, width: 2.8, height: 12, rx: 1, fill: '#10B981' }),
)

const PomodoroMark = () => svg(
  h('circle', { cx: 12, cy: 13, r: 7.2, stroke: '#EF4444', strokeWidth: 1.65 }),
  h('path', { d: 'M9.5 3.5h5M12 13V9.2M12 13l2.6 1.8', stroke: '#F97316', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round' }),
)

const TimezoneMark = () => svg(
  h('circle', { cx: 12, cy: 12, r: 8.2, stroke: '#0EA5E9', strokeWidth: 1.6 }),
  h('path', { d: 'M12 3.8a12 12 0 0 1 0 16.4M4.2 12h15.6', stroke: '#38BDF8', strokeWidth: 1.35 }),
  h('path', { d: 'M12 7.8V12l3 1.8', stroke: '#2563EB', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }),
)

const TrajectoryMark = () => svg(
  h('path', { d: 'M4 15.5 8.2 10l3.6 3.5 4.2-6.5 4 4', stroke: '#6366F1', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  h('circle', { cx: 8.2, cy: 10, r: 1.8, fill: '#0EA5E9' }),
  h('circle', { cx: 16, cy: 7, r: 1.8, fill: '#10B981' }),
)

const LensMark = () => svg(
  h('circle', { cx: 10.8, cy: 10.8, r: 6.2, stroke: '#7C3AED', strokeWidth: 1.65 }),
  h('path', { d: 'm15.5 15.5 4 4', stroke: '#7C3AED', strokeWidth: 1.85, strokeLinecap: 'round' }),
  h('circle', { cx: 10.8, cy: 10.8, r: 2.1, fill: '#0EA5E9' }),
)

const GitTreeMark = () => svg(
  h('path', { d: 'M7.5 6.5v11M16.5 8.5v2a3 3 0 0 1-3 3H7.5', stroke: '#F97316', strokeWidth: 1.7, strokeLinecap: 'round' }),
  h('circle', { cx: 7.5, cy: 6.2, r: 2.1, fill: '#EA580C' }),
  h('circle', { cx: 7.5, cy: 17.8, r: 2.1, fill: '#10B981' }),
  h('circle', { cx: 16.5, cy: 7.5, r: 2.1, fill: '#3B82F6' }),
)

const RepoXrayMark = () => svg(
  h('rect', { x: 4, y: 4.5, width: 7.2, height: 15, rx: 1.8, stroke: '#4F46E5', strokeWidth: 1.55 }),
  h('rect', { x: 13.2, y: 4.5, width: 6.8, height: 6.5, rx: 1.8, fill: '#0EA5E9' }),
  h('rect', { x: 13.2, y: 13, width: 6.8, height: 6.5, rx: 1.8, fill: '#10B981' }),
)

const VaultMark = () => svg(
  h('path', { d: 'M12 3.8 18.8 6.5v5.3c0 4.2-2.8 7.5-6.8 8.7-4-1.2-6.8-4.5-6.8-8.7V6.5L12 3.8Z', stroke: '#2563EB', strokeWidth: 1.6, strokeLinejoin: 'round' }),
  h('circle', { cx: 12, cy: 11, r: 1.8, fill: '#10B981' }),
  h('path', { d: 'M12 12.8v2.6', stroke: '#10B981', strokeWidth: 1.7, strokeLinecap: 'round' }),
)

const DeckMark = () => svg(
  h('rect', { x: 4.5, y: 6, width: 11.5, height: 13, rx: 2.2, stroke: '#6366F1', strokeWidth: 1.55 }),
  h('path', { d: 'M9 4.2h8.2a2.2 2.2 0 0 1 2.2 2.2v10.5', stroke: '#0EA5E9', strokeWidth: 1.55, strokeLinecap: 'round' }),
)

const DivinationMark = () => svg(
  h('path', { d: 'M5.5 7h13M5.5 12h4.8M13.7 12h4.8M5.5 17h13', stroke: '#D97706', strokeWidth: 2, strokeLinecap: 'round' }),
)

const MnemonMark = () => svg(
  h('path', { d: 'M12 3.8 18.8 7.7v8.6L12 20.2l-6.8-3.9V7.7L12 3.8Z', stroke: '#7C3AED', strokeWidth: 1.55, strokeLinejoin: 'round' }),
  h('path', { d: 'M12 8.2v3.8l3.2 1.9M12 12l-3.2 1.9', stroke: '#0EA5E9', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  h('circle', { cx: 12, cy: 12, r: 2, fill: '#10B981' }),
)

const EverOsMark = () => svg(
  h('circle', { cx: 9.2, cy: 12, r: 5.2, stroke: '#0D9488', strokeWidth: 1.65 }),
  h('circle', { cx: 14.8, cy: 12, r: 5.2, stroke: '#2563EB', strokeWidth: 1.65 }),
  h('circle', { cx: 12, cy: 12, r: 1.6, fill: '#10B981' }),
)

const NowledgeMemMark = () => svg(
  h('path', { d: 'M6.8 15.8 11.4 7.6l5.8 4.4-4.2 5.4-6.2-1.6Z', stroke: '#4F46E5', strokeWidth: 1.5, strokeLinejoin: 'round' }),
  h('circle', { cx: 11.4, cy: 7.4, r: 2.1, fill: '#F59E0B' }),
  h('circle', { cx: 6.8, cy: 15.8, r: 2, fill: '#0EA5E9' }),
  h('circle', { cx: 17.2, cy: 12, r: 2, fill: '#6366F1' }),
  h('circle', { cx: 13, cy: 17.4, r: 1.7, fill: '#10B981' }),
)

const PLUGIN_MARKS = {
  'builtin:bot-browser': BotBrowserMark,
  'builtin:readonly': ReadonlyBrowserMark,
  'dsh:dsbot-starboard': StarboardMark,
  'dsh:dsbot-thread-map': ThreadMapMark,
  'dsh:ds-headbot': HeadbotMark,
  'dsh:dsh-enhance': EnhanceMark,
  'dsh:dsh-reflex': ReflexMark,
  'dsh:dsbot-channel': ChannelMark,
  'dsh:dsh-mnemon': MnemonMark,
  'dsh:everos-dsh-plugin': EverOsMark,
  'dsh:nowledge-mem-deepseek-harness': NowledgeMemMark,
  'dsh:ds-bot-plugin-model-panel': ModelPanelMark,
  'dsh:ds-bot-plugin-rhp-charts': ChartsMark,
  'dsh:ds-bot-plugin-pomodoro-timer': PomodoroMark,
  'dsh:ds-bot-plugin-timezone-guard': TimezoneMark,
  'dsh:ds-bot-plugin-session-trajectory': TrajectoryMark,
  'dsh:ds-bot-plugin-mcp-call-lens': LensMark,
  'dsh:ds-bot-plugin-git-commit-tree': GitTreeMark,
  'dsh:ds-bot-plugin-repo-xray': RepoXrayMark,
  'dsh:ds-bot-bitwarden-secrets': VaultMark,
  'dsh:ds-bot-plugin-adeck': DeckMark,
  'dsh:ds-bot-plugin-divination': DivinationMark,
  'mcp:grok-bot-bridge': ProtocolMark,
}

const DOMAIN_HINT_RULES = [
  [/(?:^|[-_:/\s])(memory|mnemon|everos|nowledge|nmem|knowledge)(?:$|[-_:/\s])/i, MnemonMark],
  [/(?:^|[-_:/\s])(git|commit|branch|diff)(?:$|[-_:/\s])/i, GitTreeMark],
  [/(?:^|[-_:/\s])(chart|charts|graph|plot|metrics|usage)(?:$|[-_:/\s])/i, ChartsMark],
  [/(?:^|[-_:/\s])(timer|pomodoro|focus|clock)(?:$|[-_:/\s])/i, PomodoroMark],
  [/(?:^|[-_:/\s])(timezone|world[-_]?clock|tz)(?:$|[-_:/\s])/i, TimezoneMark],
  [/(?:^|[-_:/\s])(secret|secrets|vault|bitwarden|password|key)(?:$|[-_:/\s])/i, VaultMark],
  [/(?:^|[-_:/\s])(channel|im|gateway|qqbot|wechat|weixin|lark|feishu|dingtalk|telegram|slack)(?:$|[-_:/\s])/i, ChannelMark],
  [/(?:^|[-_:/\s])(reflex|watchdog|wake|event|trigger)(?:$|[-_:/\s])/i, ReflexMark],
  [/(?:^|[-_:/\s])(markdown|enhance|theme|annotation|editor)(?:$|[-_:/\s])/i, EnhanceMark],
  [/(?:^|[-_:/\s])(trace|trajectory|timeline|thread[-_]?map)(?:$|[-_:/\s])/i, TrajectoryMark],
  [/(?:^|[-_:/\s])(lens|xray|x-ray|search|inspect)(?:$|[-_:/\s])/i, LensMark],
  [/(?:^|[-_:/\s])(model|models|provider|router)(?:$|[-_:/\s])/i, ModelPanelMark],
  [/(?:^|[-_:/\s])(acp|protocol|rpc|bridge)(?:$|[-_:/\s])/i, ProtocolMark],
  [/(?:^|[-_:/\s])(team|swarm|multi[-_]?agent|agents?|headbot|starboard)(?:$|[-_:/\s])/i, TeamMark],
  [/(?:^|[-_:/\s])(dev|debug|diag|devtools|developer)(?:$|[-_:/\s])/i, DevCodeMark],
  [/(?:^|[-_:/\s])(headless|cli|shell|daemon|runtime|terminal)(?:$|[-_:/\s])/i, TerminalMark],
]

function hashHue(id) {
  let hash = 0
  for (const ch of String(id ?? 'plugin')) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return hash % 360
}

export function PluginMark({ plugin }) {
  if (!plugin) return null
  const Known = PLUGIN_MARKS[plugin.id]
  const trustedKnown = Known && (
    String(plugin.id ?? '').startsWith('builtin:')
    || (!plugin.custom && (
      plugin.verified === true
      || plugin.sourceId === 'official'
      || plugin.sourceId === 'bundled'
    ))
  )
  if (trustedKnown) return h(Known)
  if (plugin.custom) {
    const letter = String(plugin.name || plugin.id || '?').trim().slice(0, 1).toUpperCase()
    return h('span', { className: 'bt-plg-mono', style: { '--bt-hue': hashHue(plugin.id) }, 'aria-hidden': true }, letter)
  }
  if (plugin.slot === 'browser' || plugin.category === 'browser') return h(CustomBrowserMark)
  const text = [plugin.id, plugin.packageName, plugin.name, ...(plugin.tags ?? [])].filter(Boolean).join(' ')
  for (const [re, Mark] of DOMAIN_HINT_RULES) {
    if (re.test(text)) return h(Mark)
  }
  if (plugin.kind === 'mcp') return h(GenericMcpMark)
  return h(ModularPluginMark)
}

const BROWSER_META = {
  'builtin:bot-browser': {
    url: 'browser://bot-browser',
    traits: ['Sidebar browser', 'Click & forms', 'Screenshots'],
  },
  'builtin:readonly': {
    url: 'browser://readonly',
    traits: ['Sidebar browser', 'Read current page', 'Zero writes'],
  },
}

export function browserMetaFor(plugin) {
  if (!plugin) return { url: 'browser://none', traits: [] }
  const isExternal = isExternalBrowserPlugin(plugin)
  const surfaceTrait = isExternal ? 'External window' : 'Sidebar browser'
  const known = BROWSER_META[plugin.id]
  if (known) {
    const rest = known.traits.filter(tr => tr !== 'External window' && tr !== 'Sidebar browser')
    return { url: known.url, traits: [surfaceTrait, ...rest] }
  }
  const slug = String(plugin.id || 'custom').replace(/^(builtin|dsh|mcp|provider):/, '').replace(/[^a-z0-9._-]+/gi, '-').toLowerCase()
  return {
    url: `browser://${slug || 'custom'}`,
    traits: plugin.kind === 'mcp' ? [surfaceTrait, 'Standard MCP'] : [surfaceTrait, 'Browser slot'],
  }
}
