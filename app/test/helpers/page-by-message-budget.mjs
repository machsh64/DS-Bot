// Match DSH sessionController.page contract: count append-origin user/assistant messages
// toward `maxMessages`, returning interleaved tool/call and tool/result records alongside them.
export function pageByMessageBudget(records, maxMessages) {
  let counted = 0
  let startIdx = records.length
  for (let i = records.length - 1; i >= 0; i -= 1) {
    startIdx = i
    const type = records[i].event.type
    if (type === 'user/message' || type === 'assistant/message') {
      counted += 1
      if (counted >= maxMessages) break
    }
  }
  return { records: records.slice(startIdx), hasMore: startIdx > 0 }
}
