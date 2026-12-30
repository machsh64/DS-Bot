// The connector catalog: services that publish a remote MCP server (or need no
// server, like the mailbox). Each entry is plain data: name, category, address,
// and how it signs in. `about` is our own one-line text.
//
// auth kinds:
//   none  — the server needs no sign-in.
//   oauth — MCP OAuth sign-in (browser PKCE); `client` names a known public
//           client (GitHub device flow), `token: true` also offers pasting a token.
//           `clientSetup` marks a service where the user brings a client of
//           their own: `appUrl` is where they configure it, `kind` picks the
//           steps the client form explains before they paste it.
//           `allowlist` marks a remote server restricted to approved clients
//           (DCR returns 403 and custom OAuth apps cannot request its MCP
//           scope); optional `localUrl` and `docsUrl` guide the user to its
//           official local server until a pre-registered `client.id` exists.
//   key   — an API key in a header (`header`, optional `prefix`) or a query
//           parameter (`query`); `keyUrl` is where the user gets one.
//   cli   — backed by a local CLI (such as Grok CLI for X public search).
// `headers` are extra static headers; `whoami` reads the account name after
// sign-in for the row.

// The OAuth client id DS Bot is registered as on GitHub. Filled in at release;
// overridable for development. Empty keeps the pasted-token form only.
export const GITHUB_CLIENT_ID = process.env.DS_BOT_GITHUB_OAUTH_CLIENT_ID ?? 'Ov23liin4waZGLSJJgn5'

const oauth = (url, clientSetup) => ({ remote: { url }, auth: { kind: 'oauth', ...(clientSetup ? { clientSetup } : {}) } })

export const CATALOG = [
  {
    id: 'github', name: 'GitHub', category: 'dev',
    about: 'Repositories, issues, and pull requests',
    remote: { url: 'https://api.githubcopilot.com/mcp/' },
    headers: { 'X-MCP-Toolsets': 'context,repos,issues,pull_requests' },
    auth: { kind: 'oauth', scopes: ['repo', 'read:org'], client: { id: GITHUB_CLIENT_ID, deviceFlow: true }, token: true },
    whoami: { url: 'https://api.github.com/user', field: 'login' },
  },
  { id: 'gitlab', name: 'GitLab', category: 'dev', about: 'Repositories, issues, and merge requests', ...oauth('https://gitlab.com/api/v4/mcp') },
  { id: 'notion', name: 'Notion', category: 'docs', about: 'Pages, databases, and wiki content', ...oauth('https://mcp.notion.com/mcp') },
  { id: 'linear', name: 'Linear', category: 'work', about: 'Issues, projects, and cycles', ...oauth('https://mcp.linear.app/mcp') },
  { id: 'feishu', name: 'Feishu', category: 'work', about: 'Docs, messages, and calendars', ...oauth('https://mcp.feishu.cn/mcp') },
  { id: 'atlassian', name: 'Atlassian', category: 'work', about: 'Jira issues and Confluence pages', ...oauth('https://mcp.atlassian.com/v1/mcp') },
  { id: 'sentry', name: 'Sentry', category: 'dev', about: 'Errors, traces, and releases', ...oauth('https://mcp.sentry.dev/mcp') },
  { id: 'stripe', name: 'Stripe', category: 'commerce', about: 'Payments, invoices, and customers', ...oauth('https://mcp.stripe.com') },
  { id: 'paypal', name: 'PayPal', category: 'commerce', about: 'Orders, payments, and invoices', ...oauth('https://mcp.paypal.com/mcp') },
  { id: 'square', name: 'Square', category: 'commerce', about: 'Payments, orders, and catalog', ...oauth('https://mcp.squareup.com/mcp') },
  { id: 'cloudflare', name: 'Cloudflare', category: 'dev', about: 'Workers, DNS, and account resources', ...oauth('https://bindings.mcp.cloudflare.com/mcp') },
  { id: 'vercel', name: 'Vercel', category: 'dev', about: 'Projects, deployments, and logs', ...oauth('https://mcp.vercel.com') },
  { id: 'supabase', name: 'Supabase', category: 'data', about: 'Databases, tables, and project settings', ...oauth('https://mcp.supabase.com/mcp') },
  { id: 'neon', name: 'Neon', category: 'data', about: 'Postgres databases and branches', ...oauth('https://mcp.neon.tech/mcp') },
  { id: 'prisma', name: 'Prisma', category: 'data', about: 'Postgres databases and schemas', ...oauth('https://mcp.prisma.io/mcp') },
  { id: 'posthog', name: 'PostHog', category: 'data', about: 'Product analytics, flags, and errors', ...oauth('https://mcp.posthog.com/mcp') },
  { id: 'canva', name: 'Canva', category: 'design', about: 'Designs, folders, and exports', ...oauth('https://mcp.canva.com/mcp') },
  { id: 'gamma', name: 'Gamma', category: 'design', about: 'Presentations, decks, and documents', ...oauth('https://mcp.gamma.app/mcp') },
  { id: 'intercom', name: 'Intercom', category: 'work', about: 'Conversations, contacts, and articles', ...oauth('https://mcp.intercom.com/mcp') },
  { id: 'monday', name: 'monday.com', category: 'work', about: 'Boards, items, and workflows', ...oauth('https://mcp.monday.com/mcp') },
  { id: 'webflow', name: 'Webflow', category: 'design', about: 'Sites, pages, and CMS content', ...oauth('https://mcp.webflow.com/mcp') },
  { id: 'wix', name: 'Wix', category: 'design', about: 'Sites, pages, and site content', ...oauth('https://mcp.wix.com/mcp') },
  { id: 'netlify', name: 'Netlify', category: 'dev', about: 'Sites, deploys, and forms', ...oauth('https://netlify-mcp.netlify.app/mcp') },
  { id: 'airtable', name: 'Airtable', category: 'data', about: 'Bases, tables, and records', ...oauth('https://mcp.airtable.com/mcp') },
  { id: 'dropbox', name: 'Dropbox', category: 'docs', about: 'Files and folders', ...oauth('https://mcp.dropbox.com/mcp') },
  { id: 'readwise', name: 'Readwise', category: 'docs', about: 'Saved articles, highlights, and notes', ...oauth('https://mcp2.readwise.io/mcp') },
  { id: 'zapier', name: 'Zapier', category: 'work', about: 'Zaps and app actions', ...oauth('https://mcp.zapier.com/api/mcp/mcp') },
  { id: 'clickup', name: 'ClickUp', category: 'work', about: 'Tasks, lists, and docs', ...oauth('https://mcp.clickup.com/mcp') },
  { id: 'todoist', name: 'Todoist', category: 'work', about: 'Tasks and projects', ...oauth('https://ai.todoist.net/mcp') },
  { id: 'calcom', name: 'Cal.com', category: 'work', about: 'Availability, bookings, and event types', ...oauth('https://mcp.cal.com/mcp') },
  { id: 'granola', name: 'Granola', category: 'work', about: 'Meeting notes and transcripts', ...oauth('https://mcp.granola.ai/mcp') },
  { id: 'miro', name: 'Miro', category: 'design', about: 'Boards and whiteboard items', ...oauth('https://mcp.miro.com/') },
  { id: 'attio', name: 'Attio', category: 'work', about: 'CRM records, lists, and notes', ...oauth('https://mcp.attio.com/mcp') },
  { id: 'postman', name: 'Postman', category: 'dev', about: 'Collections, requests, and workspaces', ...oauth('https://mcp.postman.com/mcp') },
  { id: 'huggingface', name: 'Hugging Face', category: 'data', about: 'Models, datasets, and Spaces', remote: { url: 'https://huggingface.co/mcp' }, auth: { kind: 'none' } },
  { id: 'exa', name: 'Exa', category: 'search', about: 'Web search for agents', remote: { url: 'https://mcp.exa.ai/mcp' }, auth: { kind: 'none' } },
  { id: 'tavily', name: 'Tavily', category: 'search', about: 'Web search and research for agents', ...oauth('https://mcp.tavily.com/mcp/') },
  { id: 'firecrawl', name: 'Firecrawl', category: 'search', about: 'Web scraping, crawling, and parsing', ...oauth('https://mcp.firecrawl.dev/v2/mcp-oauth') },
  { id: 'jina', name: 'Jina AI', category: 'search', about: 'URL reading, web search, and academic papers', remote: { url: 'https://mcp.jina.ai/v1' }, auth: { kind: 'none' } },
  { id: 'deepwiki', name: 'DeepWiki', category: 'docs', about: 'Documentation for public code repositories', remote: { url: 'https://mcp.deepwiki.com/mcp' }, auth: { kind: 'none' } },
  { id: 'context7', name: 'Context7', category: 'docs', about: 'Library documentation and code examples', remote: { url: 'https://mcp.context7.com/mcp' }, auth: { kind: 'none' } },
  { id: 'aws-knowledge', name: 'AWS Knowledge', category: 'docs', about: 'AWS documentation and regional availability', remote: { url: 'https://knowledge-mcp.global.api.aws' }, auth: { kind: 'none' } },
  { id: 'mslearn', name: 'Microsoft Learn', category: 'docs', about: 'Microsoft product documentation', remote: { url: 'https://learn.microsoft.com/api/mcp' }, auth: { kind: 'none' } },
  { id: 'cloudflare-docs', name: 'Cloudflare Docs', category: 'docs', about: 'Cloudflare product documentation', remote: { url: 'https://docs.mcp.cloudflare.com/mcp' }, auth: { kind: 'none' } },
  {
    id: 'amap', name: 'Amap', category: 'search', about: 'Maps, places, and routes in China',
    remote: { url: 'https://mcp.amap.com/mcp' },
    auth: { kind: 'key', query: 'key', keyUrl: 'https://lbs.amap.com/api/mcp-server/create' },
  },
  {
    id: 'x', name: 'X', category: 'search',
    about: 'Search, read, and post on X',
    auth: { kind: 'cli', cli: 'grok' },
  },
  { id: 'mail', name: 'Mailbox', category: 'mail', about: 'Read and send email over IMAP and SMTP', auth: { kind: 'none' } },
]

export const CATEGORIES = ['dev', 'docs', 'work', 'design', 'data', 'commerce', 'search', 'mail']

// Retired catalog OAuth connectors that older releases could connect via a
// manual or allowlisted client. Existing installations with saved credentials
// or state migrate in-place to Custom OAuth rows preserving their ID, tool
// prefix, and secrets; unconnected empty shells are removed to free the ID.
export const RETIRED_OAUTH_CATALOG = Object.freeze({
  asana: Object.freeze({ name: 'Asana', url: 'https://mcp.asana.com/v2/mcp' }),
  box: Object.freeze({ name: 'Box', url: 'https://mcp.box.com' }),
  figma: Object.freeze({ name: 'Figma', url: 'https://mcp.figma.com/mcp' }),
  hubspot: Object.freeze({ name: 'HubSpot', url: 'https://mcp.hubspot.com/' }),
  slack: Object.freeze({ name: 'Slack', url: 'https://mcp.slack.com/mcp' }),
})

export const entryOf = id => CATALOG.find(entry => entry.id === id)

// The secret names a connector's credentials live under. GitHub keeps its
// original GITHUB_TOKEN name; other ids become CONNECTOR_<ID>_*.
export const secretPrefix = (id) => {
  const safe = id.toUpperCase().replace(/[^A-Z0-9]/g, '_')
  return `CONNECTOR_${safe}`
}
export const tokenSecretOf = id => id === 'github' ? 'GITHUB_TOKEN' : `${secretPrefix(id)}_TOKEN`
export const refreshSecretOf = id => `${secretPrefix(id)}_REFRESH`
export const clientSecretOf = id => `${secretPrefix(id)}_CLIENT_SECRET`
export const keySecretOf = id => `${secretPrefix(id)}_KEY`
export const envSecretOf = (id, name) => `${secretPrefix(id)}_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`.slice(0, 64)

// Custom connector ids come from the name the user typed; never a catalog id.
export function customId(name, taken = new Set()) {
  const base = String(name ?? '').toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/^(\d)/, 'c-$1').slice(0, 28).replace(/-+$/g, '') || 'custom'
  const isReserved = candidate =>
    entryOf(candidate) !== undefined || candidate === 'github' || candidate === 'mail' || candidate === 'x'
  const isTaken = candidate => taken.has(candidate) || isReserved(candidate) || candidate.length > 32
  let id = !isReserved(base) ? base : `${base}-x`
  if (!isTaken(id)) return id
  const prefix = base.slice(0, 32 - 5).replace(/-+$/g, '') || 'custom'
  for (let attempt = 0; attempt < 1024; attempt += 1) {
    const suffix = Math.floor(Math.random() * (36 ** 4)).toString(36).padStart(4, '0')
    id = `${prefix}-${suffix}`
    if (!isTaken(id)) return id
  }
  const shortPrefix = base.slice(0, 32 - 9).replace(/-+$/g, '') || 'custom'
  for (let attempt = 0; attempt < 256; attempt += 1) {
    const suffix = Math.floor(Math.random() * (36 ** 8)).toString(36).padStart(8, '0')
    id = `${shortPrefix}-${suffix}`
    if (!isTaken(id)) return id
  }
  throw new Error('Could not allocate a unique connector id')
}
