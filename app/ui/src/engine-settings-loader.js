// Leaf loader for engine-settings-bridge.js shared by main.js (`ds-bot.engine-settings`
// plugin) and settings-entry-lazy.js without pulling SettingsDialog into cold-start JS.
import { createChunkLoader } from './retryable-lazy.js'

const loadEngineSettingsBridgeRaw = createChunkLoader(
  () => import('./engine-settings-bridge.js'),
  /\/engine-settings-bridge(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedEngineSettingsBridge = null

export function loadEngineSettingsBridgeChunk(attempt = 0) {
  if (cachedEngineSettingsBridge !== null) return Promise.resolve(cachedEngineSettingsBridge)
  return loadEngineSettingsBridgeRaw(attempt).then((mod) => {
    cachedEngineSettingsBridge = mod
    return mod
  })
}
