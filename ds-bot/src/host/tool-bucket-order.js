// Stability-bucketed tool ordering for cross-Bot KV prefix cache sharing.
// Default lexicographical tool sorting inserts per-Bot MCP or plugin tools
// (e.g. `mcp__alpha__*`) ahead of shared tools, shifting every subsequent tool
// definition and preventing sibling Bots on the same model from sharing a
// cached tool prefix. Grouping by stability places universal tools first and
// per-Bot tail tools last while remaining 100% deterministic.

// Bucket 0: Code Mode primary entrypoint. Keeping `run_code` ahead of `read`
// preserves Code Mode's assembled order `['run_code', 'read', 'wait_for_script']`.
const CODE_MODE_ENTRYPOINT_TOOLS = new Set([
  'run_code',
])

// Bucket 1: Universal core tools shared by every Bot on the same model/engine.
// (`ask_user` and `show_view` are registered via `rt.teamTools` and land in bucket 2.)
const UNIVERSAL_BASE_TOOLS = new Set([
  'apply_patch',
  'bash',
  'edit',
  'glob',
  'grep',
  'pwsh',
  'read',
  'read_image',
  'skill',
  'terminal_read',
  'terminal_send',
  'wait_for_script',
  'web_fetch',
  'web_search',
  'write',
])

// Bucket 3: Conditional, role, group, pack, lazy-MCP, and Main-Bot tools.
// These tools appear or disappear based on Bot role, room membership, attached
// packs, OCR toggle, or MCP connectors — keeping them AFTER Bucket 2 ensures
// all unconditional shared team tools stay byte-identical across sibling Bots.
const ROLE_OR_CONDITIONAL_TOOLS = new Set([
  'create_bot',
  'stop_bot',
  'create_group',
  'delete_group',
  'delete_section',
  'update_group',
  'read_group_chat',
  'post_to_group',
  'group_todo',
  'group_goal',
  'group_task',
  'group_schedule_create',
  'schedule_script',
  'prepare_ds_bot_issue',
  'come_back',
  'open_browser',
  'read_browser',
  'open_canvas',
  'open_reader',
  'use_pack',
  'drop_pack',
  'read_document',
  'tool_search',
  'mcp_search',
  'mcp_call',
  'mcp_invoke',
  'vault_shell',
])

// Bucket 4: Per-Bot tail tools (MCP connectors, browser, computer, mail, x, optional packs).
const PER_BOT_TAIL_PREFIXES = [
  'mcp__',
  'browser_',
  'computer_',
  'mail_',
  'x_',
]

function cmpCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

export function stabilityBucketOf(name, { teamToolNames, mainToolNames } = {}) {
  if (typeof name !== 'string' || name === '') return 4
  if (PER_BOT_TAIL_PREFIXES.some(prefix => name.startsWith(prefix))) return 4
  if (CODE_MODE_ENTRYPOINT_TOOLS.has(name)) return 0
  if (UNIVERSAL_BASE_TOOLS.has(name)) return 1
  if (ROLE_OR_CONDITIONAL_TOOLS.has(name) || mainToolNames?.has(name)) return 3
  if (teamToolNames?.has(name)) return 2
  // Unknown optional / capability-pack tools (e.g. `cua`, `document_render`, custom
  // plugin tools) belong in the tail bucket so they never shift shared prefixes.
  return 4
}

export function orderToolsByStability(tools, options = {}) {
  if (!Array.isArray(tools) || tools.length <= 1) return tools
  const keyed = tools.map((tool, index) => {
    const name = typeof tool?.name === 'string' ? tool.name : ''
    return { tool, name, bucket: stabilityBucketOf(name, options), index }
  })
  // Preserve relative input order inside tail bucket 4 so append-only dynamic
  // reveals (e.g. lazy MCP tool loading) never re-sort earlier revealed tools
  // and invalidate an active KV prefix cache.
  keyed.sort((a, b) => (a.bucket - b.bucket) || (a.bucket === 4 ? (a.index - b.index) : (cmpCodeUnit(a.name, b.name) || (a.index - b.index))))
  let changed = false
  for (let i = 0; i < keyed.length; i += 1) {
    if (keyed[i].tool !== tools[i]) {
      changed = true
      break
    }
  }
  return changed ? keyed.map(entry => entry.tool) : tools
}
