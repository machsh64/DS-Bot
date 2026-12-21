// Desktop-side mirror of DS Bot's UI architecture and composer-slot allowlist guards.
// Ensures app/-only PRs (where test.yml skips the ds-bot shard) still enforce both guards.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evaluateComposerSlots, readAllowlist, scanComposerSlots } from '../../ds-bot/scripts/composer-slot-guard.mjs'
import { findViolations, readDebt } from '../../ds-bot/scripts/ui-architecture-guard.mjs'

test('composer-adjacent mount surfaces stay within the closed allowlist', () => {
  const allowlist = readAllowlist()
  const violations = evaluateComposerSlots(allowlist, scanComposerSlots(undefined, { allowlist }))
  assert.deepEqual(
    violations,
    [],
    `Unapproved UI mounted around the composer:\n${violations.join('\n')}`,
  )
})

test('desktop UI files introduce zero new UI architecture carrier violations', () => {
  const found = findViolations()
  const debt = readDebt()
  const regressions = []
  for (const kind of Object.keys(found)) {
    for (const [file, now] of Object.entries(found[kind])) {
      const was = debt[kind]?.[file] ?? {}
      for (const [value, count] of Object.entries(now)) {
        const more = count - (was[value] ?? 0)
        if (more > 0) regressions.push(`${kind}: ${file}: ${value} (+${more})`)
      }
    }
  }
  assert.deepEqual(
    regressions,
    [],
    `New UI architecture violations detected:\n${regressions.join('\n')}`,
  )
})
