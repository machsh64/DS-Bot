// Regenerates mobile/plugins/ios-native/DsBotAvatarShapes.swift from the shared
// character art, so the Live Activity widget can draw the Bot's real avatar
// instead of an SF Symbol stand-in.
//
// Run: node scripts/gen-island-avatar-shapes.mjs
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CHARACTERS } from '../../ds-bot/src/shared/characters.js'

const out = join(dirname(fileURLToPath(import.meta.url)), '../plugins/ios-native/DsBotAvatarShapes.swift')

let source = `// Generated from ds-bot/src/shared/characters.js (CHARACTERS) by
// mobile/scripts/gen-island-avatar-shapes.mjs — do not edit by hand.
// Static rest poses of the DS Bot character avatars, drawn in a 100-unit box.
import SwiftUI

struct DsBotAvatarEye {
  let cx: Double
  let cy: Double
  let w: Double
  let h: Double
  let tilt: Double
}

struct DsBotAvatarPaint {
  let path: String
  let hex: String
  let opacity: Double
}

struct DsBotAvatarShape {
  let path: String
  let paints: [DsBotAvatarPaint]
  let eyes: [DsBotAvatarEye]
}

let dsBotAvatarShapes: [String: DsBotAvatarShape] = [
`
for (const [id, character] of Object.entries(CHARACTERS)) {
  const paints = (character.paints ?? [])
    .map(paint => `DsBotAvatarPaint(path: ${JSON.stringify(paint[0])}, hex: ${JSON.stringify(paint[1])}, opacity: ${paint[2]})`)
    .join(', ')
  const eyes = character.eyes
    .map(eye => `DsBotAvatarEye(cx: ${eye[0]}, cy: ${eye[1]}, w: ${eye[2]}, h: ${eye[3]}, tilt: ${eye[4]})`)
    .join(', ')
  source += `  ${JSON.stringify(id)}: DsBotAvatarShape(path: ${JSON.stringify(character.body)}, paints: [${paints}], eyes: [${eyes}]),\n`
}
source += ']\n'

writeFileSync(out, source)
console.log(`wrote ${out}`)
