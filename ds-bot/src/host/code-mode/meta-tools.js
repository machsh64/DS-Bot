// The tools Code Mode itself puts at top level. The benchmark measures these same definitions.
export const RUN_CODE_DESCRIPTION = [
  'Execute JavaScript/TypeScript with top-level `await` in an isolated sandbox to orchestrate multiple tool calls, loops, branches, and parallel reads in one turn.',
  'Only values passed to `text()`, `console.*`, `image()`, `notify()`, or returned from the script reach you; intermediate tool outputs stay inside the script.',
  'Use `store(key, value, desc?)` / `load(key)` / `storeKeys()` for cross-turn state, and `ALL_TOOLS` / `searchTools(q)` / `describeTool(name)` for in-script tool introspection.',
  'Pass multiline file bodies, patches, or scripts via the `inputs` object or leading/interleaved `// @input: name <<\'TAG\'` blocks and read them as `inputs.<name>`.',
  'Prefix `// @script: {"startInBackground": true}` to launch a long job immediately and inspect or stop it later with `wait_for_script`.',
].join(' ')

export const WAIT_FOR_SCRIPT_DESCRIPTION = 'Observe, check status of, or stop a running `run_code` script by its `toolCallId` (supports unambiguous ID prefixes). Use `action: "wait"` (default) to wait for completion or progress, `"status"` for an immediate snapshot, or `"kill"` to cancel the script and its active calls.'

export const TOOL_SEARCH_DESCRIPTION = 'Search and inspect the tools that are only listed by name (Bot, group, capability, connector, schedule and Watch management, MCP servers, browser, office, computer) for use inside `run_code`. Returns exact TypeScript signatures ready to call via `tools.mcp.<server>.<tool>(args)` or `tools["mcp__<server>__<tool>"](args)`.'

export const runCodeSchema = () => ({
  name: 'run_code',
  description: RUN_CODE_DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description: 'JavaScript program with top-level await. Optional leading `// @script: {"startInBackground": true}` and leading/interleaved `// @input: name <<\'TAG\'` blocks are supported.',
      },
      inputs: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'Optional named raw strings exposed as read-only `inputs.<name>` inside `code` to avoid JS string escaping for multiline patches, file bodies, or commands.',
      },
      description: {
        type: 'string',
        description: 'Optional short one-line summary of what this script does.',
      },
    },
    required: ['code'],
    additionalProperties: false,
  },
})

export const waitForScriptSchema = () => ({
  name: 'wait_for_script',
  description: WAIT_FOR_SCRIPT_DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      toolCallId: {
        type: 'string',
        description: 'The toolCallId of the running run_code call (exact ID or unambiguous prefix).',
      },
      action: {
        type: 'string',
        enum: ['wait', 'status', 'kill'],
        description: '"wait" (default) waits up to the foreground window, "status" returns immediately, "kill" stops the script and its active calls.',
      },
    },
    required: ['toolCallId'],
    additionalProperties: false,
  },
})

export const toolSearchSchema = () => ({
  name: 'tool_search',
  description: TOOL_SEARCH_DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Keyword, tool name, or namespace (e.g. "mcp.github", "browser", "issue", "sql").',
      },
      namespace: {
        type: 'string',
        description: 'Optional namespace filter such as "mcp.github", "browser", or "office".',
      },
      unlock: {
        type: 'boolean',
        description: 'When true (default), include full TypeScript signatures for matched tools so you can call them immediately inside run_code.',
      },
      limit: {
        type: 'integer',
        description: 'Maximum number of matching tools to return (default 10, max 25).',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
})
