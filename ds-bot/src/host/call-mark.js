// What the log has for a call that runs now: its number and its time. Some models use the same
// short call ids again and again, so a card is saved with these and stays with the call that
// asked. Calls made by a program have no number.
export function callMark(rt, sessionId, callId) {
  if (typeof callId !== 'string' || callId === '') return {}
  const callSeq = rt.callSeq?.(sessionId, callId)
  const callTime = rt.callTime?.(sessionId, callId)
  return {
    ...(Number.isInteger(callSeq) ? { callSeq } : {}),
    ...(Number.isFinite(callTime) ? { callTime } : {}),
  }
}
