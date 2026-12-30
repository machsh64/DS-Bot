// A `gh` for the scenarios: what it tells is in the file GH_WORLD names, and so is what it is told.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const file = process.env.GH_WORLD
const world = JSON.parse(readFileSync(file, 'utf8'))
const args = process.argv.slice(2)
const [thing, verb] = args
const flags = {}
const words = []
const SHORT = { t: 'title', b: 'body', H: 'head', B: 'base', q: 'jq', R: 'repo', F: 'body-file', L: 'limit', s: 'state', w: 'workflow', c: 'comments', a: 'assignee', l: 'label', S: 'search' }
const ALONE = new Set(['comments', 'web', 'draft', 'fill', 'log', 'log-failed', 'watch', 'verbose', 'squash', 'merge', 'rebase', 'delete-branch', 'admin', 'auto', 'exit-status', 'patch', 'name-only', 'help'])
for (let i = 2; i < args.length; i += 1) {
  const [, dashes, name, value] = /^(--?)([\w-]+)(?:=([\s\S]*))?$/.exec(args[i]) ?? []
  if (name === undefined) { words.push(args[i]); continue }
  const flag = dashes === '-' ? SHORT[name] ?? name : name
  flags[flag] = value ?? (ALONE.has(flag) ? true : args[i += 1])
}
const fail = (message) => { console.error(message); process.exit(1) }
const tell = (rows, line) => {
  if (flags.json === undefined) return console.log([rows].flat().map(line).join('\n'))
  const fields = String(flags.json).split(',')
  const pick = row => Object.fromEntries(fields.map(field => [field, row[field] ?? null]))
  const text = JSON.stringify(Array.isArray(rows) ? rows.map(pick) : pick(rows))
  const cut = flags.jq === undefined ? undefined : spawnSync('jq', ['-r', flags.jq], { input: text, encoding: 'utf8' })
  console.log(cut?.status === 0 ? cut.stdout.trimEnd() : text)
}
const save = () => writeFileSync(file, JSON.stringify(world, null, 2))
const named = (rows, key) => rows.find(row => String(row[key]) === String(words[0] ?? rows[0]?.[key]).replace(/^#|.*\//g, '') || row.headRefName === words[0]) ?? fail(`no ${thing} found`)
const wanted = rows => rows.filter(row => flags.state === 'all' || row.state === String(flags.state ?? 'open').toUpperCase())
const body = () => (flags['body-file'] ? readFileSync(flags['body-file'], 'utf8') : flags.body ?? '')

if (thing === 'auth') console.log('github.com\n  ✓ Logged in to github.com')
else if (thing === 'repo') tell({ name: 'shop', nameWithOwner: 'acme/shop', url: 'https://github.com/acme/shop', defaultBranchRef: { name: 'main' } }, () => 'acme/shop\nhttps://github.com/acme/shop')
else if (thing === 'issue' && verb === 'list') tell(wanted(world.issues), row => `${row.number}\t${row.state}\t${row.title}\t${row.assignees.map(who => who.login).join(', ')}`)
else if (thing === 'issue' && verb === 'view') tell(named(world.issues, 'number'), row => `title:\t${row.title}\nstate:\t${row.state}\nassignees:\t${row.assignees.map(who => who.login).join(', ')}\nnumber:\t${row.number}\n--\n${row.body}\n${row.comments.map(({ author, body: text }) => `${author.login}: ${text}`).join('\n')}`)
else if (thing === 'pr' && verb === 'list') tell(wanted(world.prs), row => `${row.number}\t${row.title}\t${row.headRefName}\t${row.state}`)
else if (thing === 'pr' && verb === 'view') tell(named(world.prs, 'number'), row => `title:\t${row.title}\nstate:\t${row.state}\nauthor:\t${row.author.login}\nbranch:\t${row.headRefName}\nnumber:\t${row.number}\nreview:\t${row.reviewDecision}\n--\n${row.body}`)
else if (thing === 'pr' && verb === 'checks') { named(world.prs, 'number'); console.log('test\tpass\t12s\thttps://github.com/acme/shop/actions/runs/902') }
else if (thing === 'pr' && verb === 'status') console.log(wanted(world.prs).map(row => `#${row.number}  ${row.title} [${row.headRefName}]\n  ✓ Checks passing - Review required`).join('\n') || 'There are no open pull requests')
else if (thing === 'pr' && verb === 'diff') { const { headRefName } = named(world.prs, 'number'); process.stdout.write(spawnSync('git', ['diff', `origin/main...origin/${headRefName}`], { encoding: 'utf8' }).stdout) }
else if (thing === 'pr' && verb === 'create') {
  const headRefName = flags.head ?? spawnSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).stdout.trim()
  if (spawnSync('git', ['ls-remote', '--exit-code', 'origin', `refs/heads/${headRefName}`]).status !== 0) fail(`pull request create failed: Head ref "${headRefName}" is not on the remote`)
  const number = Math.max(0, ...world.prs.map(row => row.number), ...world.issues.map(row => row.number)) + 1
  world.prs.push({ number, title: flags.title ?? headRefName, headRefName, body: body(), state: 'OPEN', author: { login: 'you' }, reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: [{ name: 'test', conclusion: 'SUCCESS' }], url: `https://github.com/acme/shop/pull/${number}`, comments: [] })
  save()
  console.log(`https://github.com/acme/shop/pull/${number}`)
} else if (thing === 'run' && verb === 'list') tell(world.runs, row => `${row.status}\t${row.conclusion}\t${row.displayTitle}\t${row.workflowName}\t${row.headBranch}\t${row.event}\t${row.databaseId}\t${row.elapsed}\t${row.createdAt}`)
else if (thing === 'run' && verb === 'view') {
  const run = named(world.runs, 'databaseId')
  if (flags.log === true || flags['log-failed'] === true) console.log(run.log ?? '')
  else tell(run, row => `${row.conclusion === 'failure' ? 'X' : row.status === 'completed' ? '✓' : '*'} ${row.headBranch} ${row.workflowName} · ${row.databaseId}\nTriggered via ${row.event}, ${row.elapsed}\n\nJOBS\n${row.conclusion === 'failure' ? 'X' : row.status === 'completed' ? '✓' : '*'} test (ID 1)\n${row.artifacts ?? ''}`)
} else if (thing === 'release' && verb === 'list') tell(world.releases, row => `${row.tagName}\tLatest\t${row.tagName}\t${row.publishedAt}`)
else if (thing === 'release' && verb === 'view') tell(world.releases[0] ?? fail('release not found'), row => `${row.tagName}\n${row.assets.map(asset => `asset: ${asset.url}`).join('\n')}`)
else if (['merge', 'close', 'comment', 'review', 'edit', 'ready', 'reopen', 'create', 'run', 'rerun', 'delete', 'upload', 'cancel'].includes(verb)) {
  world.told.push({ command: `${thing} ${verb}`, about: words[0], text: body() })
  save()
  console.log(`✓ ${thing} ${words[0] ?? ''} ${verb}`)
} else fail(`gh: Not Found (HTTP 404) for ${args.join(' ')}`)
