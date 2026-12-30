// The contract of the Settings input: the window lists the settings it can show (`specs`),
// the model answers with ids and values from that list, and both sides check the answer with
// these rules. A value that does not fit its setting is dropped here and never reaches a
// control or a save (docs/plans/2026-12-18-settings-intent.md).

import { accentPreset } from './inks.js'

export const INTENT_TEXT_MAX = 2_000
export const INTENT_SPECS_MAX = 600
const ID_MAX = 200
const NAME_MAX = 160
const NOTE_MAX = 240
const TEXT_VALUE_MAX = 200
const PRESETS_MAX = 32
const PRESET_ID_MAX = 64
// `open` is a place to go: it has no value of its own.
export const INTENT_KINDS = ['switch', 'choice', 'number', 'color', 'text', 'model', 'open']
const HEX = /^#[0-9a-f]{6}$/i

const clip = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
const isScalar = value => value === null || ['string', 'number', 'boolean'].includes(typeof value)

/**
 * One setting as the model may read it, or undefined when it is not usable.
 * @param {unknown} raw
 */
export function cleanSpec(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  if (typeof raw.id !== 'string' || raw.id === '' || raw.id.length > ID_MAX || !INTENT_KINDS.includes(raw.kind)) return undefined
  const spec = { id: raw.id, kind: raw.kind, name: clip(raw.name, NAME_MAX) || raw.id }
  if (raw.kind === 'open') return spec
  if (raw.kind === 'choice') {
    const options = (Array.isArray(raw.options) ? raw.options : [])
      .filter(option => Array.isArray(option) && typeof option[0] === 'string' && option[0] !== '')
      .map(([id, label]) => [id, clip(label, NAME_MAX) || id])
    if (options.length === 0) return undefined
    spec.options = options
  }
  if (raw.kind === 'number') {
    if (![raw.min, raw.max].every(Number.isFinite) || raw.min > raw.max) return undefined
    Object.assign(spec, { min: raw.min, max: raw.max, step: Number.isFinite(raw.step) && raw.step > 0 ? raw.step : 1 })
  }
  if (raw.nullable === true) spec.nullable = true
  if (raw.kind === 'color' && Array.isArray(raw.presets)) {
    const presets = [...new Set(raw.presets.slice(0, PRESETS_MAX).filter(id => typeof id === 'string' && id !== '' && id.length <= PRESET_ID_MAX))]
    if (presets.length > 0) spec.presets = presets
  }
  if (isScalar(raw.value)) spec.value = typeof raw.value === 'string' ? raw.value.slice(0, TEXT_VALUE_MAX) : raw.value
  return spec
}

/** The specs of one request, first one wins per id. */
export function cleanSpecs(list) {
  const byId = new Map()
  for (const raw of Array.isArray(list) ? list.slice(0, INTENT_SPECS_MAX) : []) {
    const spec = cleanSpec(raw)
    if (spec !== undefined && !byId.has(spec.id)) byId.set(spec.id, spec)
  }
  return byId
}

/**
 * A proposed value as the setting can keep it.
 * @returns {{ value: unknown } | undefined} undefined when the setting cannot take it
 */
export function acceptValue(spec, value, models = []) {
  if (spec === undefined || spec.kind === 'open' || value === undefined) return undefined
  if (value === null) return spec.nullable ? { value: null } : undefined
  switch (spec.kind) {
    case 'switch':
      return typeof value === 'boolean' ? { value } : undefined
    case 'choice':
      return spec.options.some(([id]) => id === value) ? { value } : undefined
    case 'number': {
      const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
      if (typeof number !== 'number' || !Number.isFinite(number) || number < spec.min || number > spec.max) return undefined
      const decimals = (String(spec.step).split('.')[1] ?? '').length
      // The last step may end short of the maximum, never past it.
      const steps = Math.min(Math.round((number - spec.min) / spec.step), Math.floor((spec.max - spec.min) / spec.step + 1e-9))
      return { value: Number((steps * spec.step + spec.min).toFixed(decimals)) }
    }
    case 'color':
      if (typeof value !== 'string') return undefined
      // A preset is asked for by its id; a hex is the color itself, in any case. A hex with no
      // letters has one spelling, so it can still read back as the preset it once stood for.
      if (HEX.test(value)) {
        const color = value.toLowerCase()
        const preset = accentPreset(color)
        return { value: spec.presets?.includes(preset) ? preset : color }
      }
      return spec.presets?.includes(value) ? { value } : undefined
    case 'text': {
      if (typeof value !== 'string' || value.length > TEXT_VALUE_MAX) return undefined
      const text = value.trim()
      // Emptying a text that has a default is the same as resetting it.
      return text === '' ? (spec.nullable ? { value: null } : undefined) : { value: text }
    }
    case 'model':
      return models.some(model => model.ref === value) ? { value } : undefined
    default:
      return undefined
  }
}

// A model may wrap its JSON in a fence or a sentence; the outermost object is the answer.
function readObject(text) {
  const raw = String(text ?? '')
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const value = JSON.parse(raw.slice(start, end + 1))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * The model's answer as a plan: what to change, what to show, and a line for the user.
 * @param {string} text
 * @param {Map<string, object>} specs
 * @param {{ ref: string }[]} models
 * @returns {{ items: ({ id: string, value?: unknown })[], note: string, dropped: number } | undefined}
 *   undefined when the answer is not the JSON object it was asked for
 */
export function readPlan(text, specs, models = []) {
  const answer = readObject(text)
  if (answer === undefined || (!Array.isArray(answer.items) && typeof answer.note !== 'string')) return undefined
  const items = new Map()
  let dropped = 0
  for (const raw of Array.isArray(answer.items) ? answer.items : []) {
    const spec = specs.get(raw?.id)
    if (spec === undefined) { dropped += 1; continue }
    if (spec.kind === 'open' || raw.value === undefined) {
      if (!items.has(spec.id)) items.set(spec.id, { id: spec.id })
      continue
    }
    const accepted = acceptValue(spec, raw.value, models)
    // The setting was named but the value does not fit: show it, so the user sets it by hand.
    if (accepted === undefined) { dropped += 1; if (!items.has(spec.id)) items.set(spec.id, { id: spec.id }); continue }
    items.set(spec.id, { id: spec.id, value: accepted.value })
  }
  return { items: [...items.values()], note: clip(answer.note, NOTE_MAX), dropped }
}
