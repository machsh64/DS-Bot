package io.github.fei2411.dsbot.system

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import io.github.fei2411.dsbot.MainActivity
import org.json.JSONObject

/**
 * Multi-vendor Android Live Activity manager:
 * - Posts a dedicated silent ongoing notification (channel `dsbot_live`, id `4101`) completely
 *   separate from the Foreground Service keepalive notification (`dsbot_background`, id `4100`).
 * - Promotes via Android 16 Live Updates (`ProgressStyle` / `BigTextStyle` + `setShortCriticalText`
 *   + `android.requestPromotedOngoing`) across AOSP/Pixel, ColorOS 16, MagicOS 10, HyperOS 3.1+,
 *   One UI 8+, and Global OriginOS 6+, plus Xiaomi HyperOS Focus (`DsBotXiaomiFocus`) where allowed.
 * - Never posts ghost ongoing notifications on unsupported/unpermitted ROMs.
 */
object DsBotLiveActivity {
  private const val TAG = "DsBotLiveActivity"

  const val EXTRA_REQUEST_PROMOTED_ONGOING = "android.requestPromotedOngoing"
  const val ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS = "android.settings.APP_NOTIFICATION_PROMOTION_SETTINGS"

  private const val MIN_GAP_MS = 600L
  private const val REFRESH_MS = 4 * 60_000L
  private const val TIMEOUT_MS = 10 * 60_000L
  private const val ENDING_TIMEOUT_MS = 15_000L
  private const val EXIT_HOLD_MS = 2_000L
  private const val RETRY_DELAY_MS = 2_000L

  private val handler: Handler by lazy {
    Handler(HandlerThread("dsbot-live").apply { start() }.looper)
  }

  @Volatile private var appContext: Context? = null
  @Volatile private var promotableLast: Boolean? = null

  // Accessed strictly on the `dsbot-live` HandlerThread.
  private var desiredEnabled: Boolean = true
  private var desiredContent: DsBotLiveContent? = null
  private var shownContent: DsBotLiveContent? = null
  private var pendingForceRefresh: Boolean = false
  private var posted: Boolean = true // Clear any stale notification from a previous process on first idle.
  private var postedAt: Long = 0L
  private var retriedOnce: Boolean = false

  private val applyRunnable = Runnable { applyState() }
  private val exitHoldRunnable = Runnable {
    desiredContent = null
    applyState()
  }
  private val repostRunnable = Runnable {
    shownContent = null
    applyState()
  }

  /** Applies a Wire Contract A JSON payload update. */
  fun update(context: Context, payloadJson: String): Boolean {
    val ctx = attach(context)
    val parsed = DsBotLiveContent.parsePayload(payloadJson) ?: return false
    persistEnabled(ctx, parsed.enabled)

    handler.post {
      parsed.locale?.let { locale ->
        DsBotNotifyHelper.ensureChannels(ctx, locale)
      }
      desiredEnabled = parsed.enabled
      retriedOnce = false
      if (parsed.forceRefresh) {
        pendingForceRefresh = true
        shownContent = null
      }

      if (!parsed.enabled) {
        handler.removeCallbacks(exitHoldRunnable)
        handler.removeCallbacks(applyRunnable)
        handler.removeCallbacks(repostRunnable)
        desiredContent = null
        applyState()
        return@post
      }

      val next = if (parsed.active) parsed.content else null
      if (next != null) {
        handler.removeCallbacks(exitHoldRunnable)
        desiredContent = next
        scheduleApply(immediate = parsed.forceRefresh)
        return@post
      }

      // Hold briefly when leaving a `running` turn so a trailing `done`/`failed`/`waiting`
      // state updates in place without flashing the island away.
      val wasRunning = shownContent?.kind == DsBotLiveContent.Kind.RUNNING
        || desiredContent?.kind == DsBotLiveContent.Kind.RUNNING
      if (wasRunning && posted) {
        desiredContent = null
        handler.removeCallbacks(applyRunnable)
        handler.removeCallbacks(exitHoldRunnable)
        handler.postDelayed(exitHoldRunnable, EXIT_HOLD_MS)
      } else {
        handler.removeCallbacks(exitHoldRunnable)
        handler.removeCallbacks(applyRunnable)
        desiredContent = null
        applyState()
      }
    }
    return true
  }

  /** Immediately cancels the live notification and clears held timers. */
  fun clear(context: Context) {
    attach(context)
    handler.post {
      handler.removeCallbacks(exitHoldRunnable)
      handler.removeCallbacks(applyRunnable)
      handler.removeCallbacks(repostRunnable)
      desiredContent = null
      cancelNow()
    }
  }

  /** Returns JSON matching Wire Contract A `getLiveActivityStatus(fresh)`. Call off the main thread. */
  fun statusJson(context: Context, fresh: Boolean): String {
    val ctx = attach(context)
    val sdkInt = Build.VERSION.SDK_INT
    val vendor = DsBotVendorInfo.currentVendor()
    val canPromoteNow = canPromote(ctx)
    val focusProtocol = DsBotXiaomiFocus.protocol(ctx)
    val focusAllowed = DsBotXiaomiFocus.allowed(ctx, fresh)
    val notificationsEnabled = NotificationManagerCompat.from(ctx).areNotificationsEnabled()
    val channelBlocked = !notificationsEnabled || isLiveChannelBlocked(ctx)
    val promoPageAvailable = sdkInt >= Build.VERSION_CODES.BAKLAVA && promotionSettingsIntent(ctx).resolveActivity(ctx.packageManager) != null

    val supported = sdkInt >= Build.VERSION_CODES.BAKLAVA || focusProtocol >= 1 || canPromoteNow || focusAllowed || promoPageAvailable
    val allowed = (canPromoteNow || focusAllowed) && !channelBlocked
    val backend = when {
      canPromoteNow && focusAllowed -> "android16+xiaomi_focus"
      canPromoteNow -> "android16"
      focusAllowed -> "xiaomi_focus"
      else -> "none"
    }
    val canOpenSettings = promoPageAvailable || sdkInt >= Build.VERSION_CODES.O

    return JSONObject().apply {
      put("platform", "android")
      put("supported", supported)
      put("allowed", allowed)
      put("backend", backend)
      put("vendor", vendor)
      put("sdkInt", sdkInt)
      put("canPromote", canPromoteNow)
      put("focusProtocol", focusProtocol)
      put("focusAllowed", focusAllowed)
      put("channelBlocked", channelBlocked)
      put("canOpenSettings", canOpenSettings)
      val promoLast = promotableLast
      if (promoLast != null) put("promotableLast", promoLast) else put("promotableLast", JSONObject.NULL)
    }.toString()
  }

  /** Opens Android 16 Live Updates promotion settings, falling back to `dsbot_live` channel or app notification settings. */
  fun openSettings(context: Context): Boolean {
    val ctx = attach(context)
    DsBotNotifyHelper.ensureChannels(ctx)
    val candidates = ArrayList<Intent>(4)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.BAKLAVA) {
      candidates.add(promotionSettingsIntent(ctx))
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      candidates.add(
        Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS).apply {
          putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName)
          putExtra(Settings.EXTRA_CHANNEL_ID, DsBotNotifyHelper.CHANNEL_LIVE)
        },
      )
      candidates.add(
        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
          putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName)
        },
      )
    }
    candidates.add(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${ctx.packageName}")))

    for (intent in candidates) {
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      if (runCatching { ctx.startActivity(intent) }.isSuccess) {
        DsBotXiaomiFocus.invalidate()
        handler.post {
          shownContent = null
          pendingForceRefresh = true
        }
        return true
      }
    }
    return false
  }

  @SuppressLint("InlinedApi")
  fun promotionSettingsIntent(context: Context): Intent =
    Intent(ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS).apply {
      putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
    }

  private fun attach(context: Context): Context = context.applicationContext.also { appContext = it }

  private fun persistEnabled(ctx: Context, enabled: Boolean) {
    val prefs = DsBotNotifyHelper.prefs(ctx)
    if (prefs.getBoolean(DsBotNotifyHelper.KEY_LIVE_ENABLED, true) != enabled) {
      prefs.edit().putBoolean(DsBotNotifyHelper.KEY_LIVE_ENABLED, enabled).apply()
    }
  }

  private fun nm(ctx: Context): NotificationManager =
    ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

  private fun canPromote(ctx: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.BAKLAVA) return false
    return runCatching { nm(ctx).canPostPromotedNotifications() }.getOrDefault(false)
  }

  private fun isLiveChannelBlocked(ctx: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
    val channel = runCatching { nm(ctx).getNotificationChannel(DsBotNotifyHelper.CHANNEL_LIVE) }.getOrNull()
      ?: return false
    return channel.importance <= NotificationManager.IMPORTANCE_MIN
  }

  private fun scheduleApply(immediate: Boolean = false) {
    handler.removeCallbacks(applyRunnable)
    val delay = if (immediate) 0L else (postedAt + MIN_GAP_MS - SystemClock.elapsedRealtime()).coerceAtLeast(0L)
    handler.postDelayed(applyRunnable, delay)
  }

  private fun cancelNow() {
    val ctx = appContext ?: return
    handler.removeCallbacks(repostRunnable)
    if (posted) {
      runCatching { nm(ctx).cancel(DsBotNotifyHelper.LIVE_NOTIFICATION_ID) }
    }
    posted = false
    shownContent = null
  }

  private fun applyState() {
    val ctx = appContext ?: return
    val content = desiredContent
    val force = pendingForceRefresh
    pendingForceRefresh = false
    val notificationsEnabled = NotificationManagerCompat.from(ctx).areNotificationsEnabled()
    val canPromoteNow = canPromote(ctx)
    val focusAllowedNow = DsBotXiaomiFocus.allowed(ctx, fresh = force)
    val eligible = desiredEnabled && notificationsEnabled && !isLiveChannelBlocked(ctx) && (canPromoteNow || focusAllowedNow)

    if (!eligible || content == null) {
      cancelNow()
      return
    }
    if (!force && content == shownContent && posted) return

    try {
      post(ctx, content, focusAllowedNow)
      posted = true
      shownContent = content
      postedAt = SystemClock.elapsedRealtime()
      retriedOnce = false
      handler.removeCallbacks(repostRunnable)
      if (!content.ending) {
        handler.postDelayed(repostRunnable, REFRESH_MS)
      }
    } catch (security: SecurityException) {
      Log.w(TAG, "Live activity notification blocked by permission: ${security.message}")
      cancelNow()
    } catch (error: Exception) {
      Log.w(TAG, "Failed to post live activity notification", error)
      if (!retriedOnce && desiredContent == content) {
        retriedOnce = true
        handler.removeCallbacks(applyRunnable)
        handler.postDelayed(applyRunnable, RETRY_DELAY_MS)
      }
    }
  }

  private fun post(ctx: Context, content: DsBotLiveContent, focusAllowed: Boolean) {
    DsBotNotifyHelper.ensureChannels(ctx, content.locale)
    val manager = nm(ctx)

    val titleText = content.title
    val bodyText = if (content.preview) content.text else content.safeLockText
    val builder = createNotificationBuilder(ctx)
      .setSmallIcon(DsBotNotifyHelper.smallIconRes())
      .setColor(content.accentColor)
      .setContentTitle(titleText)
      .setContentText(bodyText.ifEmpty { null })
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setCategory(if (content.busy) Notification.CATEGORY_PROGRESS else Notification.CATEGORY_STATUS)
      .setVisibility(Notification.VISIBILITY_PRIVATE)
      .setPublicVersion(buildPublicVersion(ctx, content))
      .setContentIntent(buildOpenIntent(ctx, content))
      .addExtras(Bundle().apply { putBoolean(EXTRA_REQUEST_PROMOTED_ONGOING, true) })

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      builder.setTimeoutAfter(if (content.ending) ENDING_TIMEOUT_MS else TIMEOUT_MS)
    }
    if (content.badgeCount > 0) {
      builder.setSubText("+${content.badgeCount}")
    }

    val since = content.sinceMs
    if (since != null && !content.ending) {
      builder.setWhen(since).setShowWhen(true).setUsesChronometer(true)
    } else {
      builder.setShowWhen(false)
    }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.BAKLAVA) {
      if (content.busy) {
        val segment = Notification.ProgressStyle.Segment(1).setColor(content.accentColor)
        builder.setStyle(
          Notification.ProgressStyle()
            .setProgressSegments(listOf(segment))
            .setProgressIndeterminate(true),
        )
      } else if (bodyText.isNotEmpty()) {
        builder.setStyle(Notification.BigTextStyle().bigText(bodyText))
      }
      content.chipWords?.let { builder.setShortCriticalText(it) }
    } else if (content.busy) {
      builder.setProgress(0, 0, true)
    } else if (bodyText.isNotEmpty()) {
      builder.setStyle(Notification.BigTextStyle().bigText(bodyText))
    }

    if (focusAllowed) {
      DsBotXiaomiFocus.apply(ctx, builder, content)
    }

    val notification = builder.build()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.BAKLAVA) {
      promotableLast = runCatching { notification.hasPromotableCharacteristics() }.getOrNull()
    } else {
      promotableLast = null
    }
    manager.notify(DsBotNotifyHelper.LIVE_NOTIFICATION_ID, notification)
  }

  private fun buildPublicVersion(ctx: Context, content: DsBotLiveContent): Notification {
    val builder = createNotificationBuilder(ctx)
      .setSmallIcon(DsBotNotifyHelper.smallIconRes())
      .setColor(content.accentColor)
      .setContentTitle("DS Bot")
      .setContentText(content.safeLockText)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setVisibility(Notification.VISIBILITY_PUBLIC)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.BAKLAVA) {
      content.chipWords?.let { builder.setShortCriticalText(it) }
    }
    return builder.build()
  }

  private fun createNotificationBuilder(ctx: Context): Notification.Builder =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(ctx, DsBotNotifyHelper.CHANNEL_LIVE)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(ctx)
    }

  private fun buildOpenIntent(ctx: Context, content: DsBotLiveContent): PendingIntent {
    val link = content.deepLink
    val intent = if (!link.isNullOrBlank() && link.startsWith("dsbot://")) {
      Intent(Intent.ACTION_VIEW, Uri.parse(link), ctx, MainActivity::class.java).apply {
        `package` = ctx.packageName
        addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      }
    } else {
      Intent(ctx, MainActivity::class.java).apply {
        addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      }
    }
    return PendingIntent.getActivity(
      ctx,
      DsBotNotifyHelper.LIVE_NOTIFICATION_ID,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }
}
