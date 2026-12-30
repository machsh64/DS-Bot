import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { LIVE_VOICE_HEADER_RE, stripLiveVoiceHeader } from '../../../../ds-bot/src/shared/live-voice-header.js'
import { cleanItemText, cleanPreview } from './settled.ts'

test('P1-23: mobile strips Live voice headers defensively for older Hosts', () => {
  const header = '[Live voice · Live voice mode: reply conversationally. Visible workspace: file=/repo/src/app.js:42]\n'
  const longPrefix = '[A long message: 5000 characters. See full text in chat.]\n'
  assert.equal(LIVE_VOICE_HEADER_RE.test(header), true)
  assert.equal(stripLiveVoiceHeader(`${header}What failed in CI?`), 'What failed in CI?')
  assert.equal(stripLiveVoiceHeader('Plain message'), 'Plain message')
  assert.equal(cleanPreview(`${header}What failed in CI?`), 'What failed in CI?')
  assert.equal(
    cleanPreview(`${longPrefix}${header}hello`),
    'hello',
    'nested [A long message: ...] + [Live voice · ...] prefixes must both be stripped in previews',
  )
  assert.equal(
    cleanPreview(`${header}${longPrefix}hello`),
    'hello',
    'nested [Live voice · ...] + [A long message: ...] prefixes must also both be stripped in previews',
  )

  // Behavioral coverage for items.tsx body/copy text stripping (both prefix orders).
  assert.equal(cleanItemText('user', `${header}What failed in CI?`, false), 'What failed in CI?')
  assert.equal(
    cleanItemText('user', `${longPrefix}${header}hello`, true),
    'hello',
    'items.tsx must strip [A long message: ...] before [Live voice · ...] on long user messages',
  )
  assert.equal(
    cleanItemText('user', `${header}${longPrefix}hello`, true),
    'hello',
    'items.tsx must also strip [Live voice · ...] before [A long message: ...] on long user messages',
  )
  assert.equal(
    cleanItemText('user', `${longPrefix}${header}hello`, false),
    `${longPrefix}${header}hello`,
    'ordinary messages without wholeFile keep literal [A long message: ...] text intact',
  )
  assert.equal(
    cleanItemText('bot', `${longPrefix}${header}hello`, true),
    `${header}hello`,
    'bot messages strip [A long message: ...] when wholeFile is present without stripping user Live voice headers',
  )

  // Guard that items.tsx delegates body text normalization to cleanItemText (used for both render & copy).
  const itemsSource = readFileSync(new URL('./items.tsx', import.meta.url), 'utf8')
  assert.match(itemsSource, /cleanItemText\(item\.kind,\s*item\.text,\s*wholeFile !== undefined\)/)
})
