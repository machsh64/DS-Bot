export async function probeDocumentStaging(call: (endpoint: string, payload: object) => Promise<unknown>): Promise<boolean> {
  try {
    // Older hosts check upload support before validating the payload. A missing
    // filename therefore distinguishes support without staging a file.
    await call('stage-file', {})
    return false
  } catch (failure) {
    return (failure as { code?: unknown } | null)?.code === 'bot/invalid'
  }
}
