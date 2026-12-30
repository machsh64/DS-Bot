package io.github.fei2411.dsbot.system

import android.graphics.Color
import org.json.JSONObject
import java.util.Locale

/** Parsed JS -> Android Live Activity wire payload (Wire Contract A). */
data class DsBotLivePayload(
  val enabled: Boolean,
  val active: Boolean,
  val isForeground: Boolean,
  val forceRefresh: Boolean = false,
  val locale: String?,
  val content: DsBotLiveContent?,
)

/** Immutable visual & routing state rendered into Android 16 Live Updates and HyperOS Focus notifications. */
data class DsBotLiveContent(
  val kind: Kind,
  val title: String,
  val text: String,
  val publicText: String,
  val chip: String?,
  val focusChip: String?,
  val badgeCount: Int,
  val sinceMs: Long?,
  val accentColor: Int,
  val character: String?,
  val preview: Boolean,
  val deepLink: String?,
  val eventId: String?,
  val locale: String,
  val staleLabel: String?,
) {
  enum class Kind(val wire: String) {
    RUNNING("running"),
    WAITING("waiting"),
    DONE("done"),
    FAILED("failed");

    companion object {
      fun parse(wire: String?): Kind? = entries.firstOrNull { it.wire == wire }
    }
  }

  val busy: Boolean get() = kind == Kind.RUNNING
  val ending: Boolean get() = kind == Kind.DONE || kind == Kind.FAILED

  /**
   * Short status chip passed to Android 16 `setShortCriticalText`.
   * Returns null while `running` with a valid start timestamp so the status-bar pill shows a live chronometer.
   */
  val chipWords: String?
    get() = if (kind == Kind.RUNNING && sinceMs != null) {
      null
    } else {
      chip?.trim()?.takeIf { it.isNotEmpty() }?.take(CHIP_MAX)
    }

  /**
   * Compact label (<= 6 chars) for HyperOS `bigIslandArea`.
   * Prefers `focusChip`, then a word-safe chip fit, then a localized semantic fallback so words are never sliced mid-word.
   */
  val focusWord: String
    get() {
      wordSafeFit(focusChip, FOCUS_MAX)?.let { return it }
      wordSafeFit(chip, FOCUS_MAX)?.let { return it }
      return defaultFocusWord(kind, locale)
    }

  /** Safe generic lock-screen description used when previews are hidden or device is locked. */
  val safeLockText: String
    get() = publicText.ifBlank { defaultPublicText(kind, locale) }

  companion object {
    const val TITLE_MAX = 80
    const val TEXT_MAX = 160
    const val CHIP_MAX = 12
    const val FOCUS_MAX = 6
    const val LINK_MAX = 512
    const val EVENT_ID_MAX = 200

    private const val COLOR_RUNNING = 0xFF4D6BFE.toInt()
    private const val COLOR_WAITING = 0xFFE59819.toInt()
    private const val COLOR_DONE = 0xFF22A06B.toInt()
    private const val COLOR_FAILED = 0xFFD94848.toInt()

    fun parsePayload(payloadJson: String?): DsBotLivePayload? {
      if (payloadJson.isNullOrBlank()) return null
      val json = try {
        JSONObject(payloadJson)
      } catch (_: Exception) {
        return null
      }
      val enabled = json.optBoolean("enabled", false)
      val active = json.optBoolean("active", false)
      val isForeground = json.optBoolean("isForeground", false)
      val forceRefresh = json.optBoolean("forceRefresh", false)
      val rawLocale = optTrimmed(json, "locale", 16)?.lowercase(Locale.US)
      val normalizedLocale = when {
        rawLocale == null -> null
        rawLocale.startsWith("zh") -> "zh"
        rawLocale.startsWith("en") -> "en"
        else -> null
      }
      if (!enabled || !active) {
        return DsBotLivePayload(
          enabled = enabled,
          active = active,
          isForeground = isForeground,
          forceRefresh = forceRefresh,
          locale = normalizedLocale,
          content = null,
        )
      }
      val kind = Kind.parse(optTrimmed(json, "kind", 24)) ?: return DsBotLivePayload(
        enabled = enabled,
        active = false,
        isForeground = isForeground,
        forceRefresh = forceRefresh,
        locale = normalizedLocale,
        content = null,
      )
      val effectiveLocale = normalizedLocale
        ?: if (Locale.getDefault().language.startsWith("zh")) "zh" else "en"
      val title = optTrimmed(json, "title", TITLE_MAX) ?: "DS Bot"
      val text = optTrimmed(json, "text", TEXT_MAX) ?: ""
      val publicText = optTrimmed(json, "publicText", TEXT_MAX) ?: defaultPublicText(kind, effectiveLocale)
      val chip = optTrimmed(json, "chip", CHIP_MAX)
      val focusChip = optTrimmed(json, "focusChip", CHIP_MAX)
      val badgeCount = json.optInt("badgeCount", 0).coerceAtLeast(0)
      val rawSince = if (json.has("sinceMs") && !json.isNull("sinceMs")) json.optLong("sinceMs", 0L) else 0L
      val sinceMs = rawSince.takeIf { it > 0L }
      val accentColor = parseAccentColor(optTrimmed(json, "accentHex", 16), kind)
      val character = optTrimmed(json, "character", 48)
      val preview = if (json.has("preview") && !json.isNull("preview")) json.optBoolean("preview", true) else true
      val deepLink = optTrimmed(json, "deepLink", LINK_MAX)?.takeIf { it.startsWith("dsbot://") }
      val eventId = optTrimmed(json, "eventId", EVENT_ID_MAX)
      val staleLabel = optTrimmed(json, "staleLabel", 80)

      val content = DsBotLiveContent(
        kind = kind,
        title = title,
        text = text,
        publicText = publicText,
        chip = chip,
        focusChip = focusChip,
        badgeCount = badgeCount,
        sinceMs = sinceMs,
        accentColor = accentColor,
        character = character,
        preview = preview,
        deepLink = deepLink,
        eventId = eventId,
        locale = effectiveLocale,
        staleLabel = staleLabel,
      )
      return DsBotLivePayload(
        enabled = true,
        active = true,
        isForeground = isForeground,
        forceRefresh = forceRefresh,
        locale = normalizedLocale,
        content = content,
      )
    }

    fun defaultAccentColor(kind: Kind): Int = when (kind) {
      Kind.RUNNING -> COLOR_RUNNING
      Kind.WAITING -> COLOR_WAITING
      Kind.DONE -> COLOR_DONE
      Kind.FAILED -> COLOR_FAILED
    }

    private fun parseAccentColor(hex: String?, kind: Kind): Int {
      if (hex.isNullOrBlank()) return defaultAccentColor(kind)
      val candidate = if (hex.startsWith("#")) hex else "#$hex"
      if (candidate.length != 7 && candidate.length != 9) return defaultAccentColor(kind)
      return try {
        Color.parseColor(candidate)
      } catch (_: Exception) {
        defaultAccentColor(kind)
      }
    }

    private fun optTrimmed(json: JSONObject, key: String, maxLen: Int): String? {
      if (!json.has(key) || json.isNull(key)) return null
      val value = json.optString(key, "").trim()
      if (value.isEmpty()) return null
      return if (value.length <= maxLen) value else value.substring(0, maxLen)
    }

    internal fun wordSafeFit(raw: String?, limit: Int): String? {
      val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
      if (trimmed.length <= limit) return trimmed
      // For multi-word labels, keep the first complete word only if it fits cleanly.
      val firstWord = trimmed.split(Regex("\\s+")).firstOrNull()?.takeIf { it.isNotEmpty() }
      if (firstWord != null && firstWord.length <= limit) return firstWord
      // For CJK strings without whitespace, truncate cleanly up to the limit.
      val isCjk = trimmed.any { ch -> ch in '\u4E00'..'\u9FFF' || ch in '\u3400'..'\u4DBF' || ch in '\uF900'..'\uFAFF' }
      if (isCjk) return trimmed.take(limit)
      return null
    }

    private fun defaultFocusWord(kind: Kind, locale: String): String {
      val zh = locale.startsWith("zh")
      return when (kind) {
        Kind.RUNNING -> if (zh) "工作中" else "Busy"
        Kind.WAITING -> if (zh) "待处理" else "Action"
        Kind.DONE -> if (zh) "已完成" else "Done"
        Kind.FAILED -> if (zh) "已失败" else "Failed"
      }
    }

    private fun defaultPublicText(kind: Kind, locale: String): String {
      val zh = locale.startsWith("zh")
      return when (kind) {
        Kind.RUNNING -> if (zh) "Bot 正在处理任务" else "Bot is working"
        Kind.WAITING -> if (zh) "有需要你处理的事项" else "Waiting for your input"
        Kind.DONE -> if (zh) "任务已完成" else "Task finished"
        Kind.FAILED -> if (zh) "任务遇到问题" else "Task needs attention"
      }
    }
  }
}
