// Desktop-only lazy wrapper for voice.js: keeps LiveVoicePod (audio capture,
// VAD, Cascade & Realtime sessions) out of the eager desktop JS bundle until
// the user activates Live voice on a conversation.
import { createCompactLazy } from './compact-lazy.js'

export const LiveVoicePod = createCompactLazy({
  name: 'live-voice',
  load: () => import('../../../../ds-bot/src/client/voice.js'),
  chunkPattern: 'voice',
  pick: m => m.LiveVoicePod,
  shouldRender: props => Boolean(props?.sessionId),
})

export const VoiceMode = LiveVoicePod
