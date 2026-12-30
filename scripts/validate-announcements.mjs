#!/usr/bin/env node
// Validates an official announcements feed JSON file against the shared DS Bot schema.
// Usage: node scripts/validate-announcements.mjs [path/to/announcements.json]
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAX_ANNOUNCEMENTS_BYTES, parseAnnouncementsDocument } from '../ds-bot/src/shared/announcements.js'

const target = process.argv[2]
  ? resolve(process.argv[2])
  : fileURLToPath(new URL('../announcements.json', import.meta.url))

let rawText
try {
  rawText = readFileSync(target, 'utf8')
} catch (error) {
  console.error(`Failed to read ${target}: ${error?.message ?? error}`)
  process.exit(1)
}

const byteLength = Buffer.byteLength(rawText, 'utf8')
if (byteLength > MAX_ANNOUNCEMENTS_BYTES) {
  console.error(`File ${target} is ${byteLength} bytes, exceeding the ${MAX_ANNOUNCEMENTS_BYTES}-byte limit.`)
  process.exit(1)
}

let parsed
try {
  parsed = JSON.parse(rawText)
} catch (error) {
  console.error(`Invalid JSON in ${target}: ${error?.message ?? error}`)
  process.exit(1)
}

try {
  const doc = parseAnnouncementsDocument(parsed, { strict: true })
  console.log(`OK: ${target} (${doc.announcements.length} announcement${doc.announcements.length === 1 ? '' : 's'}, ${byteLength} bytes)`)
} catch (error) {
  console.error(`Validation failed for ${target}: ${error?.message ?? error}`)
  process.exit(1)
}
