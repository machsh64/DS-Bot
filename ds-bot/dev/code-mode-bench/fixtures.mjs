// Tool catalogs for the Code Mode benchmark. The built-in tools are the definitions a real host
// sends the model, captured by capture-tools.mjs. The MCP servers are made up: their names and
// counts are typical, but real servers usually describe their tools at greater length.
import { readFileSync } from 'node:fs'

const real = JSON.parse(readFileSync(new URL('./real-tools.json', import.meta.url), 'utf8'))
const toolsOf = bot => real.bots[bot].map(name => real.tools.find(tool => tool.name === name))

function makeTool(name, description, properties = {}, required = [], extra = {}) {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
    ...extra,
  }
}

function makeMcpServer(server, actions) {
  return actions.map(([action, desc, reqKeys = ['id']]) => {
    const props = {}
    for (const k of reqKeys) {
      props[k] = { type: 'string', description: `${k} parameter for ${server}.${action}.` }
    }
    props.limit = { type: 'integer', description: `Maximum results to return from ${server}.${action}.` }
    props.filter = { type: 'string', description: `Optional filter expression for ${server}.${action}.` }
    return makeTool(
      `mcp__${server}__${action}`,
      `[${server}] ${desc}`,
      props,
      reqKeys,
      { source: 'mcp' },
    )
  })
}

const GITHUB_MCP = makeMcpServer('github', [
  ['list_issues', 'List repository issues with labels and state filters.', ['repo']],
  ['get_issue', 'Fetch full issue body and metadata.', ['repo', 'number']],
  ['create_issue', 'Create a new GitHub issue.', ['repo', 'title', 'body']],
  ['update_issue', 'Update issue labels, assignees, or state.', ['repo', 'number']],
  ['add_comment', 'Post a comment on an issue or PR.', ['repo', 'number', 'body']],
  ['list_prs', 'List pull requests in a repository.', ['repo']],
  ['get_pr', 'Fetch PR details, status checks, and diff summary.', ['repo', 'number']],
  ['get_pr_files', 'List changed files in a pull request.', ['repo', 'number']],
  ['create_pr', 'Open a new pull request.', ['repo', 'head', 'base', 'title']],
  ['merge_pr', 'Merge an approved pull request.', ['repo', 'number']],
  ['search_code', 'Search code across repositories.', ['query']],
  ['search_issues', 'Search issues and PRs using GitHub query syntax.', ['query']],
  ['get_file', 'Fetch a file from a remote GitHub repository.', ['repo', 'path']],
  ['list_releases', 'List releases and tags for a repository.', ['repo']],
  ['get_workflow_runs', 'List recent GitHub Actions workflow runs.', ['repo']],
])

const POSTGRES_MCP = makeMcpServer('postgres', [
  ['list_tables', 'List tables in the configured Postgres schema.', []],
  ['describe_table', 'Inspect columns, indexes, and constraints of a table.', ['table']],
  ['query', 'Execute a read-only SQL query and return rows.', ['sql']],
  ['explain', 'Run EXPLAIN ANALYZE on a SQL query.', ['sql']],
  ['list_indexes', 'List indexes and bloat statistics.', ['table']],
  ['sample_rows', 'Return a sample of recent rows from a table.', ['table']],
])

const LINEAR_MCP = makeMcpServer('linear', [
  ['list_issues', 'List Linear issues by team or state.', ['team']],
  ['get_issue', 'Get details for one Linear issue.', ['issueId']],
  ['create_issue', 'Create a Linear issue.', ['team', 'title']],
  ['update_issue', 'Update state, priority, or assignee of a Linear issue.', ['issueId']],
  ['list_projects', 'List Linear projects and milestones.', []],
  ['list_cycles', 'List sprint cycles for a team.', ['team']],
  ['search_issues', 'Full-text search across Linear issues.', ['query']],
  ['add_comment', 'Comment on a Linear issue.', ['issueId', 'body']],
  ['list_teams', 'List available Linear teams.', []],
  ['get_viewer', 'Get current authenticated Linear user.', []],
])

const NOTION_MCP = makeMcpServer('notion', [
  ['search', 'Search Notion pages and databases.', ['query']],
  ['get_page', 'Read a Notion page and its properties.', ['pageId']],
  ['get_blocks', 'Fetch child content blocks of a Notion page.', ['blockId']],
  ['append_blocks', 'Append rich content blocks to a Notion page.', ['blockId']],
  ['create_page', 'Create a new page inside a Notion parent.', ['parentId', 'title']],
  ['query_database', 'Query a Notion database with filters and sorts.', ['databaseId']],
  ['update_page', 'Update properties of an existing Notion page.', ['pageId']],
  ['list_comments', 'List comments attached to a Notion page.', ['pageId']],
  ['add_comment', 'Add a comment to a Notion page.', ['pageId', 'body']],
  ['get_database', 'Fetch schema definition of a Notion database.', ['databaseId']],
])

const SLACK_MCP = makeMcpServer('slack', [
  ['list_channels', 'List Slack channels visible to the workspace.', []],
  ['get_history', 'Read recent messages in a Slack channel.', ['channel']],
  ['get_thread', 'Read replies in a Slack thread.', ['channel', 'ts']],
  ['search_messages', 'Search Slack messages across channels.', ['query']],
  ['post_message', 'Send a message to a Slack channel.', ['channel', 'text']],
  ['reply_thread', 'Reply inside a Slack thread.', ['channel', 'ts', 'text']],
  ['add_reaction', 'Add an emoji reaction to a Slack message.', ['channel', 'ts', 'emoji']],
  ['list_users', 'List workspace users and handles.', []],
  ['get_user', 'Get profile details for one Slack user.', ['userId']],
  ['get_channel_info', 'Get topic, purpose, and member count of a channel.', ['channel']],
])

export const LATE_MCP_TOOLS = makeMcpServer('sentry', [
  ['list_issues', 'List unresolved Sentry error groups.', ['project']],
  ['get_issue', 'Fetch full stacktrace and tags for a Sentry issue.', ['issueId']],
  ['get_events', 'List recent error events for an issue.', ['issueId']],
  ['resolve_issue', 'Mark a Sentry issue resolved.', ['issueId']],
  ['list_projects', 'List Sentry projects.', []],
  ['search_events', 'Query Sentry events by tag or release.', ['query']],
  ['get_release', 'Inspect release health and crash-free rate.', ['version']],
  ['list_alerts', 'List active Sentry alert rules.', []],
])

export const PROFILES = {
  chief: { name: 'Main Bot', tools: toolsOf('chief') },
  coderTwoMcp: { name: 'Bot + 2 MCP servers', tools: [...toolsOf('coder'), ...GITHUB_MCP, ...POSTGRES_MCP] },
  coderFiveMcp: { name: 'Bot + 5 MCP servers', tools: [...toolsOf('coder'), ...GITHUB_MCP, ...POSTGRES_MCP, ...LINEAR_MCP, ...NOTION_MCP, ...SLACK_MCP] },
}

// Ways a model writes scripts that each variant accepts or not. A checklist, not a quality score.
export const ERGONOMICS_CASES = [
  { id: 'plain_js', label: 'Plain JS async tool call', kind: 'script', code: 'const f = await tools.read({ file_path: "a.js" });\nreturn f.length;' },
  { id: 'ts_var_annotation', label: 'TypeScript variable type annotations', kind: 'script', code: 'const files: string[] = await tools.glob({ pattern: "**/*.js" });\nconst count: number = files.length;\nreturn count;' },
  { id: 'ts_fn_and_interface', label: 'TypeScript interface + typed helper fn', kind: 'script', code: 'interface Item { path: string; lines: number }\nasync function inspect(p: string): Promise<Item> {\n  const text = await tools.read({ file_path: p });\n  return { path: p, lines: text.split("\\n").length };\n}\nreturn await inspect("index.js");' },
  { id: 'ts_as_satisfies', label: 'TypeScript as / satisfies / non-null !', kind: 'script', code: 'const res = (await tools.grep({ pattern: "TODO" })) as Array<{ path: string }>;\nconst first = res[0]!;\nreturn first.path;' },
  { id: 'ts_generics', label: 'TypeScript generic call Promise.all<string>', kind: 'script', code: 'const map = new Map<string, number>();\nconst list = await Promise.all<string>([tools.read({ file_path: "a" })]);\nmap.set("a", list[0].length);\nreturn map.get("a");' },
  { id: 'markdown_fence', label: 'Markdown ```ts fenced code block', kind: 'script', code: '```ts\nconst data: string = await tools.read({ file_path: "README.md" });\nreturn data.slice(0, 40);\n```' },
  { id: 'flat_mcp_call', label: 'Flat MCP bracket call tools["mcp__github__list_issues"]', kind: 'script', code: 'const issues = await tools["mcp__github__list_issues"]({ repo: "Fei-Craft/DS-Bot" });\nreturn issues;' },
  { id: 'nested_mcp_call', label: 'Nested MCP call tools.mcp.github.list_issues', kind: 'script', code: 'const issues = await tools.mcp.github.list_issues({ repo: "Fei-Craft/DS-Bot" });\nreturn issues;' },
  { id: 'heredoc_input', label: 'Heredoc multiline // @input: patch', kind: 'script', code: '// @input: body <<\'EOF\'\nconst s = `hello ${world}`;\nEOF\nreturn inputs.body;' },
  { id: 'pi_options_directive', label: 'Pi-style // @options: directive', kind: 'script', code: '// @options: {"timeout_ms": 30000}\nreturn await tools.glob({ pattern: "*.md" });' },
  { id: 'direct_call_sunk', label: 'Habitual top-level direct call to read', kind: 'direct', toolName: 'read' },
  { id: 'direct_call_control', label: 'Top-level control-plane call (delegate_work)', kind: 'direct', toolName: 'delegate_work' },
  { id: 'bg_poll_in_code', label: 'Background job polling inside run_code (job_output)', kind: 'script', code: 'const status = await tools.job_output({ job_id: "job-1" });\nreturn status;' },
  { id: 'store_load', label: 'Transactional cross-turn store/load with rollback', kind: 'capability', capability: 'storeLoad' },
  { id: 'structured_parallel_cap', label: 'Budget-adaptive structured compaction preserves valid JSON & tail', kind: 'capability', capability: 'structuredTruncate' },
  { id: 'lazy_longtail_discovery', label: 'On-demand long-tail tool discovery without prefix bloat', kind: 'capability', capability: 'lazyDiscovery' },
]
