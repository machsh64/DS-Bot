// The question on screen, if any. A plain store: whoever asks (a page, a menu) has no
// need to hold the panel that shows it.
export interface ConfirmRequest { title: string; action: string; message?: string; onConfirm: () => void }

let host: ((request: ConfirmRequest) => void) | null = null
let pending: ConfirmRequest[] = []

/** Takes a question on until it is settled; false for one already asked, as by a double tap. */
export function claimConfirm(request: ConfirmRequest): boolean {
  if (pending.some(asked => asked.title === request.title && asked.action === request.action && asked.message === request.message)) return false
  pending.push(request)
  return true
}

export function settleConfirm(request: ConfirmRequest): void {
  pending = pending.filter(asked => asked !== request)
}

/** Shows the question in the mounted host; false when none is mounted. */
export function askConfirm(request: ConfirmRequest): boolean {
  if (host === null) return false
  host(request)
  return true
}

export function hostConfirm(show: (request: ConfirmRequest) => void): () => void {
  host = show
  return () => {
    if (host !== show) return
    host = null
    pending = []
  }
}
