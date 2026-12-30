// Desktop-only lazy wrapper for speech.js: defers loading WAV encoding and audio-capture
// helpers until dictation or voice preparation is actually invoked.
import { createChunkLoader } from '../retryable-lazy.js'

const baseLoadSpeech = createChunkLoader(
  () => import('../../../../ds-bot/src/client/speech.js'),
  /\/speech(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let loadedMod = null
let inFlight = null
let attempt = 0

const loadSpeech = () => {
  if (loadedMod !== null) return Promise.resolve(loadedMod)
  if (inFlight !== null) return inFlight
  const currentAttempt = attempt
  inFlight = baseLoadSpeech(currentAttempt).then(
    (mod) => {
      loadedMod = mod
      inFlight = null
      bindReal(mod)
      return mod
    },
    (err) => {
      inFlight = null
      attempt = currentAttempt + 1
      throw err
    },
  )
  return inFlight
}

export const speechCatalog = async (...args) => (await loadSpeech()).speechCatalog(...args)
export const requestPreparation = async (...args) => {
  try {
    return await (await loadSpeech()).requestPreparation(...args)
  } catch {
    return false
  }
}
export const openCapture = async (...args) => (await loadSpeech()).openCapture(...args)
export const transcribeWave = async (...args) => (await loadSpeech()).transcribeWave(...args)
export const transcribeOpenAiWave = async (...args) => (await loadSpeech()).transcribeOpenAiWave(...args)

// Lazy proxy for speechController: stays zero-cost until a user actually clicks
// Read Aloud, keeping speech-playback.js out of the desktop eager JS bundle.
const IDLE_SPEECH = Object.freeze({ activeKey: null, status: 'idle' })
const listeners = new Set()
let boundReal = false
let pendingGen = 0
let pendingKey = null

const bindReal = (mod) => {
  if (boundReal || !mod?.speechController) return
  boundReal = true
  mod.speechController.subscribe(() => {
    for (const fn of listeners) fn()
  })
}

export const speechController = {
  getSnapshot: () => (loadedMod?.speechController ? loadedMod.speechController.getSnapshot() : IDLE_SPEECH),
  subscribe(listener) {
    if (loadedMod?.speechController) bindReal(loadedMod)
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
  stop(onlyKey) {
    if (onlyKey === undefined || onlyKey === pendingKey) {
      pendingGen += 1
      pendingKey = null
    }
    loadedMod?.speechController?.stop(onlyKey)
  },
  toggleMessage(options) {
    if (!loadedMod?.speechController && options?.key && pendingKey === options.key) {
      pendingGen += 1
      pendingKey = null
      return
    }
    const own = ++pendingGen
    const clickedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    pendingKey = options?.key ?? null
    if (loadedMod?.speechController) {
      pendingKey = null
      bindReal(loadedMod)
      loadedMod.speechController.toggleMessage(options)
      return
    }
    void loadSpeech().then((mod) => {
      bindReal(mod)
      if (own !== pendingGen) return
      pendingKey = null
      // If Live voice claimed audio AFTER this Read Aloud click while the speech chunk
      // was loading, let Live keep ownership instead of asynchronously interrupting it.
      const lastLive = mod.speechController?.lastLiveClaimAt?.() ?? 0
      if (lastLive > clickedAt) return
      mod.speechController?.toggleMessage(options)
    }).catch(() => {
      if (own !== pendingGen) return
      pendingKey = null
      options?.onError?.("Couldn't read the reply")
    })
  },
}
