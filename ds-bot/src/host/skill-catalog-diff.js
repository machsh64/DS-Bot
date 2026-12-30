// Incremental diff projection for DSH `skill-catalog` replacement messages.
// When a session already has an intact baseline complete skill catalog on its
// surface and a later update changes only a subset of skills (e.g. pack load/unload),
// rewrites the newly appended update text into a compact lossless delta while
// preserving `source.entries` for `dsh-tool-skill` digest checks. If earlier
// compaction ever shadows the baseline full catalog while a compact diff survives,
// automatically restores a complete visible catalog so baseline skills never vanish.
import { createUserMessage } from '@deepseek-ai/dsh-llm'

const DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH = 500

function escapeText(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function catalogDescription(value, maxLength = DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH) {
  const normalized = String(value ?? '').replaceAll(/\s+/g, ' ').trim()
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 3)}...`
}

export function readSkillCatalogEntries(source) {
  const entries = source?.entries
  if (!Array.isArray(entries)) return undefined
  const out = []
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') return undefined
    if (typeof entry.name !== 'string' || entry.name === '' || typeof entry.description !== 'string') return undefined
    out.push({ name: entry.name, description: entry.description })
  }
  return out
}

export function isBaselineCompleteCatalog(source) {
  return source?.kind === 'skill-catalog'
    && source.archived !== true
    && source.incomplete !== true
    && source.compactDiff !== true
}

export function scanSurfaceCatalogState(session) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || typeof session?.eventAt !== 'function') {
    return { hasBaseline: false, latestEntries: undefined, orphanedCompactDiffEntries: undefined }
  }
  const baseSeq = Number.isInteger(session.baseSeq) && session.baseSeq >= 0 ? session.baseSeq : 0
  let hasBaseline = false
  let latestEntries
  let latestCompactDiffEntries
  for (let i = 0; i < nodes.length; i += 1) {
    const seq = nodes[i]
    if (seq < baseSeq) continue
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      continue
    }
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'skill-catalog') continue
    const source = event.data.source
    if (source.archived === true) continue
    const entries = readSkillCatalogEntries(source)
    if (isBaselineCompleteCatalog(source) && entries !== undefined) {
      hasBaseline = true
      latestEntries = entries
      latestCompactDiffEntries = undefined
    } else if (source.compactDiff === true && entries !== undefined) {
      latestEntries = entries
      latestCompactDiffEntries = entries
    } else {
      // A newer non-archived catalog (e.g. `incomplete: true` or unreadable entries)
      // invalidates prior baselines and compactDiffs so the next complete catalog stays full.
      hasBaseline = false
      latestEntries = undefined
      latestCompactDiffEntries = undefined
    }
  }
  return {
    hasBaseline,
    latestEntries: hasBaseline ? latestEntries : undefined,
    orphanedCompactDiffEntries: !hasBaseline ? latestCompactDiffEntries : undefined,
  }
}

export function latestVisibleCatalogEntries(session) {
  return scanSurfaceCatalogState(session).latestEntries
}

// Matches `@deepseek-ai/dsh-tool-skill`'s canonical full skill catalog framing
// and usage warnings so an orphan-recovered baseline preserves identical rules.
export function buildFullSkillCatalogText(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null
  const lines = [
    '<system-reminder>',
    'A skill is a reusable set of task-specific instructions. The following skills are available in this session:',
    '',
    '<available_skills>',
    ...entries.map(entry => `- \`${entry.name}\`: ${escapeText(entry.description)}`),
    '</available_skills>',
    '',
    "If the user names a skill, or the task clearly matches a skill's description, call the `skill` tool with the exact skill name before taking task actions. Load all applicable skills, then follow their full instructions. This catalog contains summaries only; do not infer or follow a skill's instructions until it has been loaded.",
    'A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.',
    '</system-reminder>',
  ]
  return lines.join('\n')
}

export function buildSkillCatalogDiffText(prevEntries, nextEntries, { incomplete = false, originalText = '' } = {}) {
  if (incomplete === true) return null
  if (!Array.isArray(prevEntries) || prevEntries.length === 0) return null
  if (!Array.isArray(nextEntries) || nextEntries.length === 0) return null

  const prevByName = new Map(prevEntries.map(entry => [entry.name, entry.description]))
  const nextByName = new Map(nextEntries.map(entry => [entry.name, entry.description]))

  const added = []
  const updated = []
  const removed = []

  for (const entry of nextEntries) {
    if (!prevByName.has(entry.name)) {
      added.push(entry)
    } else if (prevByName.get(entry.name) !== entry.description) {
      updated.push(entry)
    }
  }
  for (const entry of prevEntries) {
    if (!nextByName.has(entry.name)) removed.push(entry.name)
  }

  if (added.length === 0 && updated.length === 0 && removed.length === 0) return null

  const lines = [
    '<system-reminder>',
    'The available skill catalog changed relative to the earlier skill list in this session. All other previously listed skills remain available unchanged.',
  ]
  if (added.length > 0) {
    lines.push('', 'Added skills:', ...added.map(entry => `- \`${entry.name}\`: ${escapeText(entry.description)}`))
  }
  if (updated.length > 0) {
    lines.push('', 'Updated skills:', ...updated.map(entry => `- \`${entry.name}\`: ${escapeText(entry.description)}`))
  }
  if (removed.length > 0) {
    lines.push('', `Removed skills (no longer available): ${removed.map(name => `\`${name}\``).join(', ')}`)
  }
  lines.push('', 'Call the `skill` tool with the exact skill name before acting on a matching task.', '</system-reminder>')

  const diffText = lines.join('\n')
  if (originalText !== '' && diffText.length >= originalText.length * 0.85) return null
  return diffText
}

export function compactSkillCatalogMessage(message, prevEntries) {
  if (message?.role !== 'user' || message.source?.kind !== 'skill-catalog' || message.source?.update !== true) {
    return null
  }
  if (message.source.incomplete === true || message.source.compactDiff === true) return null
  const nextEntries = readSkillCatalogEntries(message.source)
  if (nextEntries === undefined) return null
  if (!Array.isArray(message.content) || message.content.length !== 1 || message.content[0]?.type !== 'text') return null
  const originalText = message.content[0].text
  const diffText = buildSkillCatalogDiffText(prevEntries, nextEntries, {
    incomplete: message.source.incomplete === true,
    originalText,
  })
  if (diffText === null) return null
  return {
    ...message,
    content: [{ ...message.content[0], text: diffText }],
    source: { ...message.source, compactDiff: true },
  }
}

export function installSkillCatalogDiff(rt) {
  const { ctx } = rt
  if (typeof ctx?.on !== 'function') return () => {}
  // Prepend so our post-`next()` pass sees the catalog update appended by DSH's
  // `dsh-tool-skill` listener before the step commits it to the session.
  return ctx.on('agent/pre-step', async function compactSkillCatalogUpdates({ agent, signal }, next) {
    const decision = await next()
    if (decision?.kind === 'reject' || signal?.aborted) return decision
    const sid = agent?.session?.id ?? agent?.id
    if (sid === undefined || !rt.isBotSession?.(sid) || rt.contextRuntime?.isLocal?.(agent?.session ?? sid) === true) {
      return decision
    }
    const existingMessages = Array.isArray(decision?.messages) ? decision.messages : []
    const hasAnyCatalog = existingMessages.some(
      msg => msg?.role === 'user' && msg.source?.kind === 'skill-catalog',
    )
    const hasUpdate = existingMessages.some(
      msg => msg?.role === 'user' && msg.source?.kind === 'skill-catalog' && msg.source?.update === true,
    )
    const state = scanSurfaceCatalogState(agent?.session)

    if (!hasUpdate) {
      // Self-heal: if earlier compaction shadowed the baseline full catalog while a
      // compactDiff message remained in the tail, re-emit the complete catalog text
      // so baseline skills stay visible to the model — unless a fresh baseline
      // `skill-catalog` is already being injected in this same step, the `skill`
      // tool is currently unavailable/restricted, or no listed skills remain invocable.
      if (!hasAnyCatalog && state.orphanedCompactDiffEntries !== undefined && state.orphanedCompactDiffEntries.length > 0) {
        const serviceOf = (name) => {
          try {
            const viaGet = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
            if (viaGet !== undefined) return viaGet
          } catch {}
          try { return ctx?.[name] } catch { return undefined }
        }
        const toolsSvc = serviceOf('tools')
        if (typeof toolsSvc?.get === 'function' && toolsSvc.get('skill', agent) === undefined) {
          return decision
        }
        let entriesToRestore = state.orphanedCompactDiffEntries
        const skillsSvc = serviceOf('skills')
        if (typeof skillsSvc?.snapshot === 'function') {
          try {
            const wdSvc = serviceOf('workingDirectory')
            const cwd = typeof wdSvc?.ensure === 'function'
              ? await wdSvc.ensure(agent, signal)
              : (typeof wdSvc?.get === 'function'
                  ? wdSvc.get(agent?.session)
                  : agent?.session?.header?.cwd)
            const snap = await skillsSvc.snapshot({ cwd, signal, scope: agent })
            if (signal?.aborted) return decision
            if (snap?.complete !== true || !Array.isArray(snap.skills)) return decision
            const orphanedByName = new Map(state.orphanedCompactDiffEntries.map(entry => [entry.name, entry.description]))
            const liveEntries = []
            for (const skill of snap.skills) {
              if (skill?.invocation?.modelInvocable !== true || typeof skill.name !== 'string' || skill.name === '') {
                continue
              }
              const rawDescription = typeof skill.description === 'string' && skill.description.trim() !== ''
                ? catalogDescription(skill.description)
                : orphanedByName.get(skill.name)
              if (typeof rawDescription !== 'string') continue
              liveEntries.push({ name: skill.name, description: rawDescription })
            }
            entriesToRestore = liveEntries
          } catch (err) {
            if (signal?.aborted) throw err
            return decision
          }
        }
        if (entriesToRestore.length === 0) return decision
        const fullText = buildFullSkillCatalogText(entriesToRestore)
        if (fullText !== null) {
          const restored = createUserMessage({
            content: [{ type: 'text', text: fullText }],
            source: {
              kind: 'skill-catalog',
              form: 'catalog',
              update: true,
              restoredBaseline: true,
              entries: entriesToRestore,
            },
          })
          return { ...(decision ?? { kind: 'allow' }), messages: [...existingMessages, restored] }
        }
      }
      return decision
    }
    const prevEntries = state.latestEntries
    if (prevEntries === undefined) return decision

    let changed = false
    const messages = existingMessages.map((msg) => {
      const compacted = compactSkillCatalogMessage(msg, prevEntries)
      if (compacted === null) return msg
      changed = true
      return compacted
    })
    return changed ? { ...decision, messages } : decision
  }, { prepend: true })
}
