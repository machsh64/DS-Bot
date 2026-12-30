// A settled Worker wakes its own Bot. No other Bot spoke, so chats draw only the answer.
export const WORKER_REF_PREFIX = 'ws_'
export const isWorkerResultSource = source => source?.role === 'reply'
  && typeof source.workRef === 'string' && source.workRef.startsWith(WORKER_REF_PREFIX)
