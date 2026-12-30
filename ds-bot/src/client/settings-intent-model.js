// What the Settings input can change by itself (docs/plans/2026-12-18-settings-intent.md):
// each control knows its current value, how it is drawn and how it is saved. A setting
// without a control here is shown as its page draws it (settings-live.js).
import { FONT_SIZE, LINE_HEIGHT, readAppearance } from '../shared/appearance.js'
import { ACCENT_INKS, accentPreset, isAccent } from '../shared/inks.js'
import { acceptValue } from '../shared/settings-intent.js'
import { detectSecrets } from '../shared/secret-mask.js'
import { isLocalRoute } from '../shared/agent-routes.js'
import { restHourChoices, restHoursOf } from '../shared/rest-hours.js'
import { runningEnterMode } from './enter-key.js'
import { t } from './i18n.js'
import { ROOM_MODES, shownMode } from './room-modes.js'
import { entityEntries, settingEntries, searchHits } from './settings-palette.js'
import { effectsOf, flatWidthOf, layoutOf, MESSAGE_WIDTH, moveBasics, thinkingShown, themesOf, widthOf } from './themes.js'

// How many rows a half-typed sentence may bring up; a finished request shows all it needs.
const PREVIEW_ROWS = 5
const CLAUSE = /[\n,;，、；。]+|\s+(?:and|then)\s+|(?:然后|并且|同时|另外|再把|顺便)/i

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
// Parts of one save: nested groups (`appearance`, `memoryLimits`) merge field by field.
export function mergeParts(parts) {
  const out = {}
  for (const part of parts) {
    for (const [key, value] of Object.entries(part)) out[key] = isObject(value) && isObject(out[key]) ? { ...out[key], ...value } : value
  }
  return out
}

// The colors of the theme in use, for the mode on screen. A built-in theme stays as it is:
// the first change puts a copy in use, and setting the old colors again drops that copy.
const THEME_COLORS = { bg: ['colors-bg', 'Background color'], text: ['colors-text', 'Text color'], sidebar: ['colors-sidebar', 'Sidebar'], bubble: ['colors-bubble', 'Bubble'], card: ['colors-card', 'Card'], user: ['colors-user-bubble', 'Your bubble'], userText: ['colors-user-text', 'Your bubble text'] }
const prefersDark = () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches === true

// Writes team settings in one go. Colors land on the theme and the mode the same save asks
// for, so "dark, with a black background" never touches the light colors or the old theme.
function prefsSaver({ prefs, themes, mode, actions }) {
  const current = themes[prefs.theme] ? prefs.theme : 'deepseek'
  const modeOf = { light: 'light', dark: 'dark', system: prefersDark() ? 'dark' : 'light' }
  const stored = theme => ({ label: theme.label, light: theme.light, dark: theme.dark })
  // The theme the last save wrote to, and what was there.
  let touched
  return async (parts) => {
    const { themeColors: picked, ...patch } = mergeParts(parts)
    if (picked === undefined) return actions.setPrefs(patch)
    const keys = Object.keys(picked)
    if (touched !== undefined && keys.every(key => picked[key] === themes[current][mode][key])) {
      await actions.setPrefs({ theme: current, ...patch, themes: { [touched.id]: touched.before } })
      touched = undefined
      return
    }
    const id = themes[patch.theme] ? patch.theme : current
    const theme = themes[id]
    const side = modeOf[patch.appearance?.mode] ?? mode
    let colors = theme[side]
    const basics = Object.fromEntries(['bg', 'text'].filter(key => picked[key]).map(key => [key, picked[key]]))
    if (Object.keys(basics).length > 0) colors = moveBasics(colors, basics)
    // A color set on its own is where the background and text move it from next time.
    if (keys.some(key => key !== 'bg' && key !== 'text')) {
      const { base: _base, ...rest } = colors
      colors = { ...rest, ...picked }
    }
    const target = theme.own ? id : touched?.before === null ? touched.id : `my-${Date.now().toString(36)}`
    const label = theme.own ? theme.label : t('{name} (mine)', { name: t(theme.label) })
    await actions.setPrefs({ ...patch, themes: { [target]: { ...stored(theme), label, [side]: colors } }, theme: target })
    touched = { id: target, before: theme.own ? stored(theme) : null }
  }
}

/**
 * Every control the input can draw right now, by id. Ids are the search entries' own.
 * `device` holds what lives outside the team's settings and is read once the window opens:
 * the computer's proxy, its notifications, the app's updates and what it may report.
 * @param {{ roster: any, actions: any, dsh?: any, dark?: boolean, device?: { proxy?: { value: any, save: Function } | null, notify?: { on: boolean, save: Function } | null, telemetry?: { value: any, save: Function } | null, updates?: any } }} context
 * @returns {Map<string, any>}
 */
export function settingControls({ roster, actions, dsh, dark = false, device = {} }) {
  const { proxy = null, notify = null, telemetry = null, updates = null } = device
  const ownWindow = dsh?.ownWindow ?? (dsh === undefined)
  const prefs = roster.prefs ?? {}
  const look = readAppearance(prefs.appearance)
  const controls = new Map()
  const add = (id, label, group, control) => controls.set(id, { id, label: t(label), source: label, group, ...control })
  const themes = themesOf(prefs)
  const mode = dark ? 'dark' : 'light'
  const prefsBatch = { key: 'prefs', save: prefsSaver({ prefs, themes, mode, actions }) }
  const pref = (id, label, group, control, part) => add(id, label, group, { ...control, part, batch: prefsBatch })
  const appearance = (id, label, control, field) => pref(id, label, 'Appearance', control, value => ({ appearance: { [field]: value } }))

  if (ownWindow) {
    appearance('color-mode', 'Color mode', { kind: 'choice', value: look.mode ?? 'system', options: [['light', t('Light mode')], ['dark', t('Dark mode')], ['system', t('System')]], recolors: true }, 'mode')
    appearance('font-size', 'Font size', { kind: 'number', value: look.fontSize ?? FONT_SIZE.initial, min: FONT_SIZE.min, max: FONT_SIZE.max, step: 1 }, 'fontSize')
    appearance('line-height', 'Line height', { kind: 'number', value: look.lineHeight ?? LINE_HEIGHT.initial, min: LINE_HEIGHT.min, max: LINE_HEIGHT.max, step: 0.05, format: value => value.toFixed(2) }, 'lineHeight')
    if (look.background === undefined) appearance('window-material', 'Window material', { kind: 'switch', value: look.material !== false }, 'material')
  }
  pref('theme-picker', 'Theme', 'Appearance', {
    kind: 'choice', value: themes[prefs.theme] ? prefs.theme : 'deepseek', recolors: true,
    options: Object.entries(themes).map(([id, theme]) => [id, theme.own ? theme.label : t(theme.label)]), themes,
  }, theme => ({ theme }))
  pref('accent', 'Accent', 'Appearance', { kind: 'color', value: accentPreset(prefs.accent) ?? (isAccent(prefs.accent) ? prefs.accent : null), nullable: true, recolors: true, fallback: themes[prefs.theme]?.light.accent ?? themes.deepseek.light.accent, swatches: true, presets: ACCENT_INKS }, accent => ({ accent }))
  for (const [key, [id, label]] of Object.entries(THEME_COLORS)) {
    const value = (themes[prefs.theme] ?? themes.deepseek)[mode][key]
    if (value) add(id, label, 'Theme colors', { kind: 'color', value, fallback: value, recolors: true, part: color => ({ themeColors: { [key]: color } }), batch: prefsBatch })
  }
  appearance('density', 'Density', { kind: 'choice', value: look.density ?? 'standard', options: [['compact', t('Compact')], ['standard', t('Standard')], ['roomy', t('Roomy')]] }, 'density')
  appearance('ui-font', 'Interface font', { kind: 'text', value: look.uiFont ?? null, nullable: true }, 'uiFont')
  appearance('code-font', 'Code font', { kind: 'text', value: look.codeFont ?? null, nullable: true }, 'codeFont')
  const layout = layoutOf(prefs)
  const percent = value => `${value}%`
  pref('layout', 'Message layout', 'Appearance', { kind: 'choice', value: layout, options: [['bubble', t('Bubble')], ['flat', t('Flat')]] }, value => ({ layout: value }))
  pref('bubble-width', 'Bubble width', 'Appearance', { kind: 'number', value: widthOf(prefs), ...MESSAGE_WIDTH, format: percent }, width => ({ width }))
  if (layout === 'flat') pref('text-width', 'Text width', 'Appearance', { kind: 'number', value: flatWidthOf(prefs), ...MESSAGE_WIDTH, format: percent }, flatWidth => ({ flatWidth }))
  pref('show-thinking', 'Show thinking', 'Appearance', { kind: 'switch', value: thinkingShown(prefs) }, thinking => ({ thinking }))
  pref('interface-motion', 'Interface motion', 'Appearance', { kind: 'choice', value: effectsOf(prefs), options: [['off', t('None')], ['reduced', t('Reduced')], ['full', t('Full')]] }, effects => ({ effects }))
  pref('bot-animation', 'Bot animation', 'Appearance', { kind: 'choice', value: prefs.motion === 'quiet' || prefs.motion === 'lively' ? prefs.motion : 'normal', options: [['quiet', t('Quiet')], ['normal', t('Normal')], ['lively', t('Lively')]] }, motion => ({ motion }))

  if (dsh?.language) {
    add('language', 'Language', 'General', { kind: 'choice', value: dsh.language.value, options: dsh.language.options, part: value => value, batch: { key: 'language', save: ([value]) => dsh.language.save(value) } })
  }
  pref('enter-send', 'Enter sends message', 'General', { kind: 'switch', value: prefs.enterToSend !== false }, enterToSend => ({ enterToSend }))
  if (!(dsh?.items ?? []).some(item => item.id === 'composer-enter')) {
    pref('enter-while-running', 'Enter while running', 'General', { kind: 'choice', value: runningEnterMode(prefs), options: [['queue', t('Queue')], ['steer', t('Steer')]] }, runningEnter => ({ runningEnter }))
  }
  pref('settings-expanded', 'Always open full settings', 'General', { kind: 'switch', value: prefs.settingsExpanded !== false }, settingsExpanded => ({ settingsExpanded }))
  pref('default-model', 'Default model', 'New Bots', { kind: 'model', value: prefs.defaultBotModel ?? null, nullable: true, fallback: roster.defaultModel }, defaultBotModel => ({ defaultBotModel }))
  pref('default-work-mode', 'Default work mode', 'New Bots', { kind: 'choice', value: prefs.defaultWorkMode === 'router' ? 'router' : 'direct', options: [['direct', t('Work directly')], ['router', t('Router')]] }, defaultWorkMode => ({ defaultWorkMode }))
  pref('approval-model', 'Approval model', 'Approvals', { kind: 'model', value: prefs.approvalModel ?? null, nullable: true, fallback: prefs.defaultBotModel ?? roster.defaultModel }, approvalModel => ({ approvalModel }))
  pref('memory', 'Bring up related memory', 'Memory', { kind: 'switch', value: prefs.memoryAutoRecall !== false }, memoryAutoRecall => ({ memoryAutoRecall }))
  if (roster.memoryReviewAvailable === true) {
    pref('memory-review', 'Automatic memory review', 'Memory', { kind: 'switch', value: roster.memoryReview === true }, memoryReview => ({ memoryReview }))
    pref('memory-review-model', 'Automatic memory review model', 'Memory', { kind: 'model', value: prefs.memoryReviewModel ?? null, nullable: true }, memoryReviewModel => ({ memoryReviewModel }))
  }
  pref('auxiliary-model', 'Auxiliary tasks model', 'General', { kind: 'model', value: prefs.auxiliaryModel ?? null, nullable: true }, auxiliaryModel => ({ auxiliaryModel }))
  if (roster.learningAvailable === true) pref('learning', 'Automatic skill & AGENTS.md suggestions', 'Memory', { kind: 'switch', value: roster.learningEnabled === true }, learning => ({ learning }))
  for (const [scope, label, size] of [['group', 'Group memory size', 12_000], ['bot', 'Bot memory size', 8_000], ['team', 'Team memory size', 4_000]]) {
    pref(`memory-limit-${scope}`, label, 'Memory', { kind: 'number', value: prefs.memoryLimits?.[scope] ?? size, min: 1_000, max: 200_000, step: 1_000 }, value => ({ memoryLimits: { [scope]: value } }))
  }
  pref('rest-hours', 'New part after a break (hours)', 'General', { kind: 'choice', value: String(restHoursOf(prefs)), options: restHourChoices(restHoursOf(prefs)).map(hours => [String(hours), hours === 0 ? t('Off') : String(hours)]) }, value => ({ restHours: Number(value) }))
  pref('background', 'Background commands after (seconds)', 'General', { kind: 'number', value: prefs.backgroundAfterSec ?? 5, min: 0, max: 600, step: 1 }, backgroundAfterSec => ({ backgroundAfterSec }))

  if (proxy) {
    const batch = { key: 'proxy', save: parts => proxy.save(mergeParts(parts)) }
    add('network', 'Proxy', 'Network', { kind: 'choice', value: proxy.value.mode, options: [['system', t('System')], ['custom', t('Custom')], ['direct', t('No proxy')]], part: mode => ({ mode }), batch })
    add('network-proxy-address', 'Proxy address', 'Network', { kind: 'text', value: proxy.value.url || null, nullable: true, placeholder: 'http://127.0.0.1:7890', part: url => ({ url: url ?? '' }), batch, implies: url => (url ? { id: 'network', value: 'custom' } : undefined) })
    add('network-proxy-bypass', 'Bypass', 'Network', { kind: 'text', value: proxy.value.bypass || null, nullable: true, placeholder: 'localhost, 127.0.0.1, .local', part: bypass => ({ bypass: bypass ?? '' }), batch })
  }
  if (roster.computer && typeof actions.computerSetEnabled === 'function') {
    add('computer-enabled', 'Let Bots use the computer', 'Tools', { kind: 'switch', value: roster.computer.enabled === true, part: value => value, batch: { key: 'computer', save: ([on]) => actions.computerSetEnabled(on) } })
  }

  if (roster.api && typeof actions.apiSet === 'function') {
    const batch = { key: 'api', save: parts => actions.apiSet(mergeParts(parts)) }
    add('api-enable', 'Enable local API server', 'API', { kind: 'switch', value: roster.api.enabled === true, part: enabled => ({ enabled }), batch })
    add('api-openai-compat', 'OpenAI compatibility', 'API', { kind: 'switch', value: roster.api.openaiCompat !== false, part: openaiCompat => ({ openaiCompat }), batch })
  }

  if (notify) add('notifications', 'Notifications', 'General', { kind: 'switch', value: notify.on, part: value => value, batch: { key: 'notify', save: async ([on]) => notify.save(on) } })
  if (typeof updates?.autoUpdate === 'boolean' && typeof actions.setOwnAppAutoUpdate === 'function') {
    add('auto-update', 'Automatic updates', 'Updates', { kind: 'switch', value: updates.autoUpdate, part: value => value, batch: { key: 'auto-update', save: ([on]) => actions.setOwnAppAutoUpdate(on) } })
  }
  if (typeof updates?.channel === 'string' && typeof actions.setOwnAppUpdateChannel === 'function') {
    add('update-channel', 'Update channel', 'Updates', { kind: 'choice', value: updates.channel === 'alpha' ? 'alpha' : 'stable', options: [['stable', t('Stable')], ['alpha', t('Alpha')]], part: value => value, batch: { key: 'update-channel', save: ([channel]) => actions.setOwnAppUpdateChannel(channel) } })
  }
  if (telemetry && telemetry.value.envDisabled !== true) {
    const accepted = telemetry.value.noticeAccepted === true
    // Before the notice was answered, one switch turned on must not turn the other on too.
    const batch = { key: 'telemetry', save: parts => telemetry.save(accepted ? mergeParts(parts) : { usage: false, errors: false, ...mergeParts(parts), noticeAccepted: true }) }
    for (const [field, id, label] of [['usage', 'privacy-usage', 'Anonymous usage statistics'], ['errors', 'privacy-errors', 'Anonymous error reports']]) {
      add(id, label, 'Privacy', { kind: 'switch', value: accepted && telemetry.value[field] === true, part: on => ({ [field]: on }), batch })
    }
  }

  const mains = roster.mainBotIds ?? []
  for (const bot of roster.bots ?? []) {
    const profile = { key: `bot:${bot.id}`, save: parts => actions.updateBot(bot.id, mergeParts(parts)) }
    const flags = { key: `flags:${bot.id}`, save: parts => actions.setFlags(bot.id, mergeParts(parts)) }
    const own = (field, label, control) => add(`bot:${bot.id}:${field}`, label, bot.name, { bot, ...control })
    const ref = bot.model ?? bot.appliedModel
    // Moving a Bot on or off a local agent changes more than its model; its own page asks first.
    if (!isLocalRoute(ref)) own('model', 'Model', { kind: 'model', value: ref ?? null, part: model => ({ model }), batch: profile })
    own('name', 'Name', { kind: 'text', value: bot.name, required: true, part: name => ({ name }), batch: profile })
    own('role', 'Label', { kind: 'text', value: bot.role || null, nullable: true, part: role => ({ role: role ?? '' }), batch: profile })
    const main = mains.includes(bot.id)
    // Only what Undo puts back as it was: the order of the Main Bots, the first one's tile and
    // a hidden Bot's place all move along otherwise. The Bot's own page has the switch for that.
    if (main ? mains.length > 1 && mains.at(-1) === bot.id : bot.private !== true && bot.hidden !== true) own('main', 'Main Bot', { kind: 'switch', value: main, part: on => on, batch: { key: `main:${bot.id}`, save: ([on]) => actions.setMain(bot.id, on) } })
    if (roster.mainBotId !== bot.id) own('pinned', 'Pin', { kind: 'switch', value: bot.pinned === true, part: pinned => ({ pinned }), batch: flags })
    if (!main) own('hidden', 'Hide from sidebar', { kind: 'switch', value: bot.hidden === true, part: hidden => ({ hidden }), batch: flags })
  }
  for (const room of roster.rooms ?? []) {
    const profile = { key: `room:${room.id}`, save: parts => actions.updateRoom(room.id, mergeParts(parts)) }
    const flags = { key: `flags:${room.id}`, save: parts => actions.setFlags(room.id, mergeParts(parts)) }
    const own = (field, label, control) => add(`room:${room.id}:${field}`, label, room.name, { room, ...control })
    own('name', 'Group name', { kind: 'text', value: room.named ? room.name : null, nullable: true, placeholder: t('Name after members'), part: name => ({ name: name ?? '' }), batch: profile })
    if (roster.byId?.[room.admin]) own('mode', 'Who answers', { kind: 'choice', value: shownMode(room, roster), options: ROOM_MODES.map(([id, label]) => [id, t(label)]), part: mode => ({ mode }), batch: profile })
    own('pinned', 'Pin', { kind: 'switch', value: room.pinned === true, part: pinned => ({ pinned }), batch: flags })
    own('hidden', 'Hide from sidebar', { kind: 'switch', value: room.hidden === true, part: hidden => ({ hidden }), batch: flags })
  }
  return controls
}

// The model refs a "model" control takes: usable model APIs, never a local agent.
export const intentModels = roster => (roster.models ?? []).filter(model => model.needsKey !== true && !isLocalRoute(model.ref))

// A place to go, as the search palette describes it.
const placeId = hit => (hit.kind === 'setting' || hit.kind === undefined ? hit.id : `go:${hit.id}`)

/**
 * Everything the window can show: its controls, every other setting, page and thing as a
 * place of its own, and for each control the page it lives on (`homes`).
 */
export function intentCatalog(context) {
  const controls = settingControls(context)
  const places = new Map()
  const homes = new Map()
  const settings = settingEntries(context)
  const entities = entityEntries(context)
  for (const entry of settings) {
    if (controls.has(entry.id)) homes.set(entry.id, entry)
    else if (!places.has(entry.id)) places.set(entry.id, entry)
  }
  for (const entry of entities) places.set(`go:${entry.id}`, entry)
  for (const bot of context.roster.bots ?? []) places.set(`go:bot:${bot.id}`, { id: `bot:${bot.id}`, kind: 'bot', bot, title: bot.name, meta: t('Bot settings'), page: 'bots', target: bot.id })
  for (const room of context.roster.rooms ?? []) places.set(`go:room:${room.id}`, { id: `room:${room.id}`, kind: 'room', room, title: room.name, meta: t('Group settings'), page: 'groups', target: room.id })
  const namedEntries = [...homes.values(), ...places.values()].map(hit => ({ id: placeId(hit), hit }))
  return { controls, places, homes, namedEntries, searchIndex: { settings, entities }, models: intentModels(context.roster) }
}

const both = (source, shown) => (source && source !== shown ? `${source} (${shown})` : shown)
const PLACE_NAMES = {
  bot: name => `Bot: ${name}, all settings`,
  room: name => `Group chat: ${name}, all settings`,
  app: name => `Connector: ${name}, connect or disconnect`,
  plugin: name => `Plugin: ${name}, install, turn on or off`,
  im: name => `IM platform: ${name}, connect a Bot to it`,
  provider: name => `Model provider: ${name}, API key and models`,
}
/** The catalog as the model reads it. Credentials and private Bots stay on this computer. */
export function intentSpecs({ controls, places }) {
  return [
    ...[...controls.values()]
      .filter(control => control.bot?.private !== true)
      .map(({ id, kind, label, source, group, value, options, min, max, step, nullable, presets }) => ({
        id, kind, name: `${group}: ${both(source, label)}`, ...(typeof value === 'string' && holdsSecret(value) ? {} : { value }),
        ...(options ? { options } : {}), ...(kind === 'number' ? { min, max, step } : {}), ...(nullable ? { nullable } : {}),
        ...(presets ? { presets } : {}),
      })),
    ...[...places]
      .filter(([, hit]) => !hit.isShortcut && hit.bot?.private !== true)
      .map(([id, hit]) => ({ id, kind: 'open', name: PLACE_NAMES[hit.kind]?.(hit.title) ?? both(hit.label, hit.title) })),
  ]
}

/**
 * What a change brings with it: a proxy address is there to be used, so it switches the
 * proxy to it. Shown and undone like any other change, never done on the side.
 * @param {{ control: any, value: unknown }} change
 */
export function impliedChange({ control, value }, catalog) {
  const next = control.implies?.(value)
  const other = next && catalog.controls.get(next.id)
  return other && other.value !== next.value ? { control: other, value: next.value } : undefined
}

// A theme color is the color of one theme in one mode. Asked for together with another theme
// or mode it is meant for that one, so it counts even when it equals the color shown now.
const differs = (control, value, others, controls) => value !== control.value
  || control.group === 'Theme colors' && others.some(({ id, value: next }) => (id === 'color-mode' || id === 'theme-picker') && next !== undefined && next !== controls.get(id)?.value)

/** The changes a plan on screen would save. */
export const proposedChanges = (rows, { controls }) => rows.flatMap((row) => {
  const control = controls.get(row.id)
  return control && 'proposed' in row && differs(control, row.proposed, rows.map(({ id, proposed }) => ({ id, value: proposed })), controls) ? [{ control, value: row.proposed }] : []
})

/** Rows for a plan: each control with its proposed value, each place with its hit. */
export function planRows(items, catalog) {
  const rows = []
  for (const item of items) {
    const control = catalog.controls.get(item.id)
    if (control) {
      const accepted = item.value === undefined ? undefined : acceptValue(control, item.value, catalog.models)
      const changes = accepted !== undefined && differs(control, accepted.value, items, catalog.controls)
      rows.push(changes ? { id: item.id, proposed: accepted.value } : { id: item.id })
      const implied = changes ? impliedChange({ control, value: accepted.value }, catalog) : undefined
      if (implied && !items.some(other => other.id === implied.control.id)) rows.push({ id: implied.control.id, proposed: implied.value })
    } else if (catalog.places.has(item.id)) rows.push({ id: item.id })
  }
  return rows
}

const plain = text => String(text ?? '').toLowerCase().trim()
const LATIN = /^[\x00-\x7f]+$/
// "Turn off animations": what to do is the model's to read; the rest says where.
const ASK = /^(?:please\s+)?(?:turn\s+(?:on|off)|switch\s+(?:on|off|to)|enable|disable|set|change|make|use|show|hide|open|add)\s+(?:(?:the|my)\s+)?/i
const FIGURE = /\s*\d[\d.]*\s*(?:%|px|像素|号|倍)?$/
// "Switch to dark" and "换成月光" name a value, not a setting: the choice that has it counts.
// Values that many settings share say nothing on their own.
const COMMON = new Set(['system', 'standard', 'normal', 'full', 'off', 'custom', 'stable'])
const names = (clause, word) => word.length >= 2 && (LATIN.test(word) ? new RegExp(`(?:^|[^a-z0-9])${word.replace(/[^a-z0-9 ]/g, '\\$&')}(?:$|[^a-z0-9])`).test(clause) : clause.includes(word))
const byValue = (clause, controls) => [...controls.values()]
  .filter(control => control.kind === 'choice' && control.options.some(([id, label]) => !COMMON.has(id) && (names(clause, plain(label)) || names(clause, plain(id)))))
  .map(control => control.id)

/**
 * What a half-typed sentence already names, found on this computer without a model.
 * Models and Bots the words name come as places, with the batch switch the search offers.
 */
export function previewRows(text, context, catalog, limit = PREVIEW_ROWS) {
  const rows = []
  const clauses = String(text ?? '').split(CLAUSE).map(part => part?.trim()).filter(Boolean)
  const hitCache = new Map()
  const lookup = (words) => {
    if (words === '') return []
    let cached = hitCache.get(words)
    if (cached === undefined) {
      cached = searchHits(words, context, catalog.searchIndex)
      hitCache.set(words, cached)
    }
    return cached
  }
  // The figure in "font size 16" is a value, so the words before it are what to look for.
  // Wishes set apart by spaces alone find nothing as one phrase.
  const finds = words => lookup(words).length > 0
  const phrases = clauses.flatMap((clause) => {
    const words = clause.replace(FIGURE, '').replace(ASK, '').trim()
    return finds(clause) ? [clause] : finds(words) ? [words] : (words || clause).split(/\s+/)
  })
  const found = phrases.map((phrase) => {
    const hits = lookup(phrase).map(hit => ({ id: placeId(hit), hit }))
    // A name in full brings what has it and nothing else; a page comes with all its settings.
    const named = namedRows(phrase, catalog)
    if (named.length > 0) return named
    // A model is in no list of places, but its name in full still brings it alone.
    const model = rowsNamed(phrase, hits)
    if (model.length > 0) return model
    return [...byValue(plain(phrase), catalog.controls).map(id => ({ id })), ...hits]
  })
  // One clause after another, best hit first, so every wish of a long sentence gets its row.
  for (let depth = 0; rows.length < limit && found.some(hits => depth < hits.length); depth += 1) {
    if (depth > 0 && found.length > 1) break
    for (const hits of found) {
      const entry = hits[depth]
      if (entry === undefined || rows.length >= limit || rows.some(row => row.id === entry.id)) continue
      if (catalog.controls.has(entry.id) || catalog.places.has(entry.id)) rows.push({ id: entry.id })
      else if (entry.hit !== undefined) rows.push({ id: entry.id, hit: entry.hit })
    }
  }
  return rows
}

const has = (text, ...names) => names.some(name => plain(name) === plain(text))
// What words say by name: the page called that, or everything that has the name (Slack is an
// app and an IM platform), or the pages of the group called that.
function rowsNamed(text, rows) {
  const named = rows.filter(({ hit }) => has(text, hit.title, hit.label))
  const page = named.find(({ hit }) => hit.isPage)
  if (page) return [page]
  return named.length > 0 ? named : rows.filter(({ hit }) => hit.isPage && has(text, hit.group, hit.meta))
}
/** The rows for words that are a name in full. It needs no model to find them. */
export const namedRows = (text, { homes, places, namedEntries }) => (plain(text) === '' ? []
  : rowsNamed(text, namedEntries ?? [...homes.values(), ...places.values()].map(hit => ({ id: placeId(hit), hit }))))

export const holdsSecret = text => detectSecrets(String(text ?? '')).length > 0

/**
 * Save changes, one request per batch. A refused batch leaves the others saved.
 * @param {{ control: any, value: unknown }[]} changes
 */
export async function saveChanges(changes) {
  const batches = new Map()
  for (const change of changes) {
    const { key, save } = change.control.batch
    if (!batches.has(key)) batches.set(key, { save, changes: [] })
    batches.get(key).changes.push(change)
  }
  const saved = []
  const failed = []
  for (const batch of batches.values()) {
    try {
      await batch.save(batch.changes.map(({ control, value }) => control.part(value)))
      saved.push(...batch.changes)
    } catch (error) {
      failed.push(...batch.changes.map(change => ({ ...change, message: error?.message ?? String(error) })))
    }
  }
  return { saved, failed }
}

/** A value in words, for the line that says what a setting is now. */
export function valueText(control, value, models = []) {
  if (value === null || value === undefined || value === '') {
    if (control.kind === 'model' && control.fallback) return models.find(model => model.ref === control.fallback)?.name ?? control.fallback
    return t('Default')
  }
  if (control.kind === 'switch') return value ? t('On') : t('Off')
  if (control.kind === 'choice') return control.options.find(([id]) => id === value)?.[1] ?? String(value)
  if (control.kind === 'number') return (control.format ?? String)(value)
  if (control.kind === 'model') return models.find(model => model.ref === value)?.name ?? value
  if (control.kind === 'color' && control.presets !== undefined) {
    const preset = accentPreset(value)
    if (preset !== undefined && control.presets.includes(preset)) return t(`${preset[0].toUpperCase()}${preset.slice(1)}`)
  }
  return String(value)
}
