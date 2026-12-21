const pendingByHost = new Map<string, Promise<void>>()

export async function queueStagedSend(hostId: string, send: () => Promise<void>): Promise<void> {
  const previous = pendingByHost.get(hostId) ?? Promise.resolve()
  const pending = previous.catch(() => {}).then(send)
  pendingByHost.set(hostId, pending)
  try {
    await pending
  } finally {
    if (pendingByHost.get(hostId) === pending) pendingByHost.delete(hostId)
  }
}
