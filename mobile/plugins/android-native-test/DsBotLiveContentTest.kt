package io.github.fei2411.dsbot.system

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DsBotLiveContentTest {
  private fun sampleContent(
    kind: DsBotLiveContent.Kind = DsBotLiveContent.Kind.RUNNING,
    chip: String? = "Working",
    focusChip: String? = null,
    sinceMs: Long? = null,
    locale: String = "en",
  ) = DsBotLiveContent(
    kind = kind,
    title = "DS Bot",
    text = "Running task",
    publicText = "",
    chip = chip,
    focusChip = focusChip,
    badgeCount = 0,
    sinceMs = sinceMs,
    accentColor = DsBotLiveContent.defaultAccentColor(kind),
    character = null,
    preview = true,
    deepLink = null,
    eventId = null,
    locale = locale,
    staleLabel = null,
  )

  @Test
  fun parsePayloadRejectsBlankAndMalformedJson() {
    assertNull(DsBotLiveContent.parsePayload(null))
    assertNull(DsBotLiveContent.parsePayload(""))
    assertNull(DsBotLiveContent.parsePayload("   "))
    assertNull(DsBotLiveContent.parsePayload("{not-json"))
  }

  @Test
  fun parsePayloadHandlesInactiveAndUnknownKind() {
    val inactive = DsBotLiveContent.parsePayload("""{"enabled":true,"active":false,"isForeground":true,"locale":"zh-CN"}""")
    assertNotNull(inactive)
    assertTrue(inactive!!.enabled)
    assertFalse(inactive.active)
    assertTrue(inactive.isForeground)
    assertEquals("zh", inactive.locale)
    assertNull(inactive.content)

    val unknownKind = DsBotLiveContent.parsePayload("""{"enabled":true,"active":true,"kind":"bogus","locale":"en-US"}""")
    assertNotNull(unknownKind)
    assertFalse(unknownKind!!.active)
    assertNull(unknownKind.content)
  }

  @Test
  fun parsePayloadNormalizesFieldsAndGuardsDeepLinkScheme() {
    val json = """
      {
        "enabled": true,
        "active": true,
        "isForeground": false,
        "forceRefresh": true,
        "locale": "en-US",
        "kind": "waiting",
        "title": "  Review PR  ",
        "text": "  Approve merge  ",
        "chip": "  Need OK  ",
        "focusChip": "  OK  ",
        "badgeCount": -3,
        "sinceMs": 1700000000000,
        "deepLink": "dsbot://chat/bot-1",
        "preview": false
      }
    """.trimIndent()
    val parsed = DsBotLiveContent.parsePayload(json)
    assertNotNull(parsed)
    assertTrue(parsed!!.enabled)
    assertTrue(parsed.active)
    assertTrue(parsed.forceRefresh)
    assertEquals("en", parsed.locale)

    val content = parsed.content
    assertNotNull(content)
    assertEquals(DsBotLiveContent.Kind.WAITING, content!!.kind)
    assertEquals("Review PR", content.title)
    assertEquals("Approve merge", content.text)
    assertEquals("Need OK", content.chip)
    assertEquals("OK", content.focusChip)
    assertEquals(0, content.badgeCount)
    assertEquals(1700000000000L, content.sinceMs)
    assertEquals("dsbot://chat/bot-1", content.deepLink)
    assertFalse(content.preview)

    val unsafeLink = DsBotLiveContent.parsePayload(
      """{"enabled":true,"active":true,"kind":"done","deepLink":"https://evil.example/phish"}"""
    )
    assertNull(unsafeLink!!.content!!.deepLink)
  }

  @Test
  fun chipWordsReturnsNullWhenRunningWithChronometerOtherwiseTrimsAndCaps() {
    val runningWithTimer = sampleContent(kind = DsBotLiveContent.Kind.RUNNING, chip = "Busy", sinceMs = 123456L)
    assertNull(runningWithTimer.chipWords)

    val runningNoTimer = sampleContent(kind = DsBotLiveContent.Kind.RUNNING, chip = "  123456789012345  ", sinceMs = null)
    assertEquals("123456789012", runningNoTimer.chipWords)

    val waitingWithTimer = sampleContent(kind = DsBotLiveContent.Kind.WAITING, chip = "  Reply  ", sinceMs = 123456L)
    assertEquals("Reply", waitingWithTimer.chipWords)

    val blankChip = sampleContent(kind = DsBotLiveContent.Kind.DONE, chip = "   ")
    assertNull(blankChip.chipWords)
  }

  @Test
  fun focusWordPrefersFocusChipThenWordSafeChipThenLocalizedFallback() {
    assertEquals("Go", sampleContent(chip = "LongLabel", focusChip = " Go ").focusWord)
    assertEquals("Wait", sampleContent(chip = "Wait for user", focusChip = null).focusWord)
    assertEquals("正在处理任务", sampleContent(chip = "正在处理任务中请稍候", focusChip = null, locale = "zh").focusWord)
    assertEquals("Busy", sampleContent(kind = DsBotLiveContent.Kind.RUNNING, chip = "Synchronizing", focusChip = null, locale = "en").focusWord)
    assertEquals("待处理", sampleContent(kind = DsBotLiveContent.Kind.WAITING, chip = "Synchronizing", focusChip = null, locale = "zh").focusWord)
    assertEquals("Done", sampleContent(kind = DsBotLiveContent.Kind.DONE, chip = null, focusChip = null, locale = "en").focusWord)
    assertEquals("已失败", sampleContent(kind = DsBotLiveContent.Kind.FAILED, chip = null, focusChip = null, locale = "zh").focusWord)
  }
}
