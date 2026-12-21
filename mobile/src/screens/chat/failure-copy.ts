import { t } from '../../ui/i18n.ts'
import { canCallEndpoint } from '../../../../ds-bot/src/shared/browser-endpoints.js'

// The desktop's repair card (turn-error.js) failure copy, in pure functions so the
// phone's pending cards and the unit tests share one implementation. Keep in step
// with ds-bot/src/client/turn-error.js failureText / fixesFor.
// `canContinue: false` drops the Continue guidance of a paused turn where the card
// cannot offer the button (a browser may not call `resume`).
export function failureText(code: string, name: string, provider: string, status?: number, { canContinue = true }: { canContinue?: boolean } = {}): string {
  switch (code) {
    case 'MISSING_CREDENTIAL': return t("{name}'s model has no API key yet.", { name })
    case 'INVALID_CREDENTIAL': return t('This API key is not in the right format.')
    case 'AUTH': return status === undefined ? t('{provider} did not accept the current API key.', { provider }) : t('{provider} did not accept the current API key ({status}).', { provider, status })
    case 'CONTENT_POLICY': return status === undefined ? t('{provider} blocked this request with its content filter. The API key is not the problem; edit the input or start a new chat.', { provider }) : t('{provider} blocked this request with its content filter ({status}). The API key is not the problem; edit the input or start a new chat.', { provider, status })
    case 'CONTENT_REFUSED': return status === undefined ? t('{provider} refused this request under its content safety policy. Edit the input or start a new chat.', { provider }) : t('{provider} refused this request under its content safety policy ({status}). Edit the input or start a new chat.', { provider, status })
    case 'INPUT_CONTENT_BLOCKED': return t('The model service blocked this input.')
    case 'QUOTA': return status === undefined ? t('{provider} is out of balance or quota.', { provider }) : t('{provider} is out of balance or quota ({status}).', { provider, status })
    case 'ACCOUNT_QUOTA': return t('The DeepSeek account balance is too low.')
    case 'ACCOUNT_SIGN_IN_REQUIRED': case 'ACCOUNT_SIGNED_OUT': case 'ACCOUNT_TOKEN_INVALID': return t('The DeepSeek account sign-in has expired.')
    case 'TRANSPORT': case 'TIMEOUT': return t('Could not reach the model service.')
    case 'RATE_LIMIT': return status === undefined ? t('Too many requests. Wait a moment, then try again.') : t('Too many requests ({status}). Wait a moment, then try again.', { status })
    case 'SERVER': return status === undefined ? t('The model service failed.') : t('{provider} failed ({status}).', { provider, status })
    case 'INVALID_REQUEST': case 'BAD_REQUEST': return status === undefined ? t('The model service refused the request.') : t('{provider} refused this request ({status}).', { provider, status })
    case 'INTERRUPTED': return t('DeepSeek Harness stopped before this turn finished.')
    case 'CONTEXT_WINDOW_EXCEEDED': return t('This conversation no longer fits in the context window. Start a new part to continue.')
    case 'IMAGE_REQUEST_TOO_LARGE': return t('Image too large for {provider}. Send a smaller image or switch models.', { provider })
    case 'REQUEST_TOO_LARGE': return status === undefined ? t('This request is too large for {provider}. Start a new part or send less content.', { provider }) : t('{provider} rejected this request because it is too large ({status}). Start a new part or send less content.', { provider, status })
    case 'TOOL_HISTORY_INVALID': return t('This conversation has an incomplete tool call in its history. Start a new part to continue.')
    case 'INVALID_REPLAY_STATE': return t('The conversation history could not be replayed. Start a new part to continue.')
    case 'UNKNOWN_MODEL': return t('This model is unavailable or not found. Pick another model.')
    case 'MODEL_UNSUPPORTED': return t('This model is not supported by {provider}. Pick another model.', { provider })
    case 'UNSUPPORTED_CONTENT': return t('This model does not support part of this message (such as an image or attachment).')
    case 'UNSUPPORTED_OPTION': return t('This model does not support one of the current request settings.')
    case 'UNSUPPORTED_REASONING_EFFORT': return t('This model does not support the chosen thinking level.')
    case 'EMPTY_RESPONSE': return t('The model returned an empty reply. Try again.')
    case 'STREAM_CLOSED': return t('The connection closed before the model finished. Try again.')
    case 'INVALID_TOOL_ARGUMENTS': case 'MALFORMED_RESPONSE': return t('The model returned an unreadable reply. Try again.')
    case 'INVALID_CONFIG': return t('The model configuration is invalid. Check model settings or pick another model.')
    case 'CLIENT_UPGRADE_REQUIRED': return t('DS Bot needs to be updated to use this model service.')
    case 'LOCAL_AGENT_MISSING': return t('The local agent is not available. Check its installation or pick another model.')
    case 'LOCAL_AGENT_SIGNIN': return t('The local agent needs a sign-in before it can run.')
    case 'LOCAL_AGENT_QUOTA': return t('The local agent is out of quota.')
    case 'LOCAL_AGENT_BUSY': return t('The local agent is busy right now. Wait a moment, then try again.')
    case 'LOCAL_AGENT_EXIT': return t('The local agent closed unexpectedly. Try again.')
    case 'LOCAL_AGENT_ERROR': return t('The local agent ran into an error.')
    case 'LOCAL_AGENT_MODEL': return t('The local agent could not switch to that model. Pick another model.')
    case 'LOCAL_AGENT_MODE': return t('The local agent could not switch to the selected permission mode.')
    case 'LOCAL_AGENT_SESSION_LOST': return t('The local agent session could not be resumed')
    case 'NO_ADAPTER': return t('The model service this Bot is set to no longer exists')
    case 'MODEL_SWITCH_COMPACTION_FAILED': return t('The conversation could not be compacted for this model. Try again or choose another model.')
    case 'TURN_PAUSED_LOOP': return canContinue
      ? t('{name} paused because tool calls kept failing or repeating. Reply with guidance or click Continue.', { name })
      : t('{name} paused because tool calls kept failing or repeating. Reply with guidance.', { name })
    case 'TURN_PAUSED_SWITCH_LIMIT': return canContinue
      ? t('{name} paused after switching conversation parts several times without stopping. Reply with guidance or click Continue.', { name })
      : t('{name} paused after switching conversation parts several times without stopping. Reply with guidance.', { name })
    default: return t('This turn failed.')
  }
}

const NEW_PART_CODES = new Set([
  'CONTEXT_WINDOW_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'INPUT_CONTENT_BLOCKED',
  'TOOL_HISTORY_INVALID',
  'INVALID_REPLAY_STATE',
])

export function blockedActions(blocked: { code: string; provider?: string }, _provider: string): { key: boolean; topUp: boolean; newPart: boolean; keyLabel: string } {
  return {
    key: ['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH'].includes(blocked.code),
    topUp: (blocked.code === 'QUOTA' && blocked.provider === 'deepseek-official') || blocked.code === 'ACCOUNT_QUOTA',
    newPart: NEW_PART_CODES.has(blocked.code),
    keyLabel: blocked.code === 'MISSING_CREDENTIAL' ? t('Enter API key') : t('Enter the key again'),
  }
}

// Failures whose fix is another model: the one action the phone can carry out.
// Mirrors the model-bearing entries of turn-error.js fixesFor.
const MODEL_FIX_CODES = new Set([
  'NO_ADAPTER', 'UNKNOWN_MODEL', 'MODEL_UNSUPPORTED', 'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_REASONING_EFFORT', 'UNSUPPORTED_OPTION', 'INVALID_CONFIG',
  'MODEL_SWITCH_COMPACTION_FAILED', 'LOCAL_AGENT_MISSING', 'LOCAL_AGENT_MODEL',
  'LOCAL_AGENT_MODE', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_QUOTA',
])

export const offersModelFix = (code?: string): boolean => code !== undefined && MODEL_FIX_CODES.has(code)

const PAUSED_CODES = new Set(['TURN_PAUSED_LOOP', 'TURN_PAUSED_SWITCH_LIMIT'])

// The buttons a failure card carries on this platform: another model where that is
// the fix, and Continue for a paused turn where the phone may call `resume` (the
// desktop card's Continue, turn-error.js).
export function failureCardActions(code: string | undefined, platformOs: string): { modelFix: boolean; resume: boolean } {
  return {
    modelFix: offersModelFix(code),
    resume: code !== undefined && PAUSED_CODES.has(code) && canCallEndpoint('resume', platformOs),
  }
}

type FailureEntry = { turn?: number; code?: string; message?: string; provider?: string; status?: number; at?: number }
type BlockedRef = { code?: string; sessionId?: string; at?: number }

// turns.js records one failure twice, back to back: rememberFailure (`bot.failures`)
// then blockBot (`bot.blocked`), each stamped with Date.now(). A later failure of the
// same part rewrites `bot.failures` alone when its code does not block, so only the
// same code stamped at the same moment is the failure the block reports.
const SAME_FAILURE_MS = 2_000

function failureOfBlock(failure: FailureEntry | undefined, blocked: BlockedRef | undefined): boolean {
  if (failure === undefined || blocked === undefined || failure.code !== blocked.code) return false
  // Older hosts stamp no time: the matching code is the only evidence.
  if (typeof failure.at !== 'number' || typeof blocked.at !== 'number') return true
  return Math.abs(blocked.at - failure.at) <= SAME_FAILURE_MS
}

// The upstream message of the failure `bot.blocked` reports, or undefined once a
// later failure of its part replaced it in `bot.failures`.
export function blockedFailureMessage(blocked: BlockedRef | undefined, failures: Record<string, FailureEntry> | undefined): string | undefined {
  if (blocked?.sessionId === undefined) return undefined
  const failure = failures?.[blocked.sessionId]
  return failureOfBlock(failure, blocked) ? failure?.message : undefined
}

// The current failure of a chat part, as Chat.tsx derives it from `bot.failures`
// (turns.js rememberFailure): keyed by part session, superseded once a later turn
// runs, and never doubled when `bot.blocked` already reports that very failure.
// `hostSessionId` is the Bot's current part: the host counts turns per part, so a page
// still on an older part cannot compare its failure with the new part's turns.
export function currentChatFailure(
  failures: Record<string, FailureEntry> | undefined,
  sessionId: string,
  latestTurn: number | undefined,
  blocked: BlockedRef | undefined,
  hostSessionId?: string,
): { code?: string; message?: string; provider?: string; status?: number } | undefined {
  if (hostSessionId !== undefined && hostSessionId !== sessionId) return undefined
  const entries = Object.entries(failures ?? {}).filter(([, failure]) => typeof failure?.code === 'string')
  if (entries.length === 0) return undefined
  const current = entries.filter(([partSessionId, failure]) => {
    if (partSessionId !== sessionId) return false
    if (partSessionId === blocked?.sessionId && failureOfBlock(failure, blocked)) return false
    const turn = failure.turn
    return !(typeof turn === 'number' && turn >= 1 && typeof latestTurn === 'number' && latestTurn > turn)
  })
  if (current.length === 0) return undefined
  const [, failure] = current.sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0))[0]
  return { code: failure.code, message: failure.message, provider: failure.provider, status: failure.status }
}
