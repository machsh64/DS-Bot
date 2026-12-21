package io.github.fei2411.dsbot.system

import android.app.KeyguardManager
import android.app.Notification
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import androidx.core.content.ContextCompat
import org.json.JSONObject

/**
 * Xiaomi HyperOS Focus Notification (`miui.focus.param` v2 + `miui.focus.pics`) adapter.
 * Runtime-gated on `notification_focus_protocol >= 1` and SystemUI's `canShowFocus` check;
 * never attaches dead extras when HyperOS denies Focus rendering.
 */
object DsBotXiaomiFocus {
  const val EXTRA_PARAM = "miui.focus.param"
  const val EXTRA_PICS = "miui.focus.pics"
  const val PIC_ICON = "miui.focus.pic_icon"
  const val BUSINESS_ID = "dsbot_live"
  const val PARAM_MAX_BYTES = 3072

  private const val PROTOCOL_SETTING = "notification_focus_protocol"
  private const val PROVIDER_URI = "content://miui.statusbar.notification.public"
  private const val CHECK_TTL_MS = 60_000L
  private const val BADGE_SIZE_PX = 96

  @Volatile private var cachedCheck: Pair<Long, Boolean>? = null

  /** Clears the cached `canShowFocus` result so returning from System Settings re-checks immediately. */
  fun invalidate() {
    cachedCheck = null
  }

  /** HyperOS Focus protocol version (1, 2, 3), or 0 on non-Xiaomi / unsupported ROMs. */
  fun protocol(context: Context): Int {
    if (DsBotVendorInfo.currentVendor() != DsBotVendorInfo.XIAOMI) return 0
    return runCatching {
      Settings.System.getInt(context.contentResolver, PROTOCOL_SETTING, 0)
    }.getOrDefault(0)
  }

  /** True when SystemUI allows Focus Notifications for this package. Call off the main thread. */
  fun allowed(context: Context, fresh: Boolean = false): Boolean {
    if (fresh) invalidate()
    val now = SystemClock.elapsedRealtime()
    cachedCheck?.let { (at, ok) ->
      if (now - at < CHECK_TTL_MS) return ok
    }
    val ok = protocol(context) >= 1 && queryCanShowFocus(context)
    cachedCheck = now to ok
    return ok
  }

  private fun queryCanShowFocus(context: Context): Boolean = runCatching {
    val extras = Bundle().apply { putString("package", context.packageName) }
    val result = context.contentResolver.call(Uri.parse(PROVIDER_URI), "canShowFocus", null, extras)
    result?.getBoolean("canShowFocus", false) == true
  }.getOrDefault(false)

  private fun isKeyguardLocked(context: Context): Boolean {
    val km = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager ?: return false
    return runCatching { km.isKeyguardLocked }.getOrDefault(false)
  }

  /** Builds a UTF-8 size-capped `miui.focus.param` JSON string with optional lock-screen redaction. */
  fun buildParamJson(content: DsBotLiveContent, redact: Boolean): String {
    val word = content.focusWord
    var title = if (redact) {
      "DS Bot"
    } else if (content.badgeCount > 0) {
      "${content.title} +${content.badgeCount}"
    } else {
      content.title
    }
    var text = if (redact) content.safeLockText else content.text

    while (true) {
      val json = assembleParamJson(word, title, text)
      if (json.toByteArray(Charsets.UTF_8).size <= PARAM_MAX_BYTES || (title.length <= 8 && text.isEmpty())) {
        return json
      }
      if (text.isNotEmpty()) {
        text = text.take(text.length / 2)
      } else {
        title = title.take(title.length / 2)
      }
    }
  }

  private fun assembleParamJson(word: String, title: String, text: String): String {
    val picInfo = JSONObject()
      .put("type", 1)
      .put("pic", PIC_ICON)

    val imageTextInfoLeft = JSONObject()
      .put("type", 1)
      .put("picInfo", picInfo)
      .put("textInfo", JSONObject().put("title", word))

    val paramIsland = JSONObject()
      .put("islandProperty", 1)
      .put("bigIslandArea", JSONObject().put("imageTextInfoLeft", imageTextInfoLeft))
      .put("smallIslandArea", JSONObject().put("picInfo", JSONObject().put("type", 1).put("pic", PIC_ICON)))

    val baseInfo = JSONObject()
      .put("type", 2)
      .put("title", title)
      .put("content", text)

    val paramV2 = JSONObject()
      .put("protocol", 1)
      .put("business", BUSINESS_ID)
      .put("updatable", true)
      .put("enableFloat", false)
      .put("ticker", "$word · $title")
      .put("aodTitle", word)
      .put("param_island", paramIsland)
      .put("baseInfo", baseInfo)

    return JSONObject().put("param_v2", paramV2).toString()
  }

  /** Attaches HyperOS Focus extras and tinted DS Bot icon when Focus is permitted. Call off the main thread. */
  fun apply(context: Context, builder: Notification.Builder, content: DsBotLiveContent) {
    if (!allowed(context)) return
    val redact = !content.preview || isKeyguardLocked(context)
    val paramJson = buildParamJson(content, redact)
    val icon = buildBadgeIcon(context, content.accentColor)
    builder.addExtras(
      Bundle().apply {
        putString(EXTRA_PARAM, paramJson)
        putBundle(EXTRA_PICS, Bundle().apply { putParcelable(PIC_ICON, icon) })
      },
    )
  }

  private fun buildBadgeIcon(context: Context, accentColor: Int): Icon {
    val bitmap = runCatching {
      val bmp = Bitmap.createBitmap(BADGE_SIZE_PX, BADGE_SIZE_PX, Bitmap.Config.ARGB_8888)
      val canvas = Canvas(bmp)
      val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = accentColor }
      val radius = BADGE_SIZE_PX / 2f
      canvas.drawCircle(radius, radius, radius, paint)
      val drawable = ContextCompat.getDrawable(context, DsBotNotifyHelper.smallIconRes())?.mutate()
      if (drawable != null) {
        val inset = (BADGE_SIZE_PX * 0.18f).toInt()
        drawable.setBounds(inset, inset, BADGE_SIZE_PX - inset, BADGE_SIZE_PX - inset)
        drawable.draw(canvas)
      }
      bmp
    }.getOrNull()
    return if (bitmap != null) {
      Icon.createWithBitmap(bitmap)
    } else {
      Icon.createWithResource(context, DsBotNotifyHelper.smallIconRes())
    }
  }
}
