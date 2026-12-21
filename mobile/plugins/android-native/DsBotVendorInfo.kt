package io.github.fei2411.dsbot.system

import android.os.Build
import java.util.Locale

/** Classifies Android device vendor families for Live Updates and OEM capsule reporting. */
object DsBotVendorInfo {
  const val OPPO = "oppo"
  const val XIAOMI = "xiaomi"
  const val HONOR = "honor"
  const val VIVO = "vivo"
  const val SAMSUNG = "samsung"
  const val MEIZU = "meizu"
  const val GOOGLE = "google"
  const val OTHER = "other"

  fun currentVendor(): String = vendorOf(Build.MANUFACTURER, Build.BRAND)

  fun vendorOf(manufacturer: String?, brand: String?): String =
    classify(manufacturer) ?: classify(brand) ?: OTHER

  private fun classify(raw: String?): String? {
    val normalized = raw?.trim()?.lowercase(Locale.US)?.takeIf { it.isNotEmpty() } ?: return null
    fun startsWithAny(vararg prefixes: String): Boolean = prefixes.any { normalized.startsWith(it) }
    return when {
      startsWithAny("oppo", "oneplus", "realme") -> OPPO
      startsWithAny("xiaomi", "redmi", "poco") -> XIAOMI
      startsWithAny("honor", "hihonor") -> HONOR
      startsWithAny("vivo", "iqoo") -> VIVO
      startsWithAny("samsung") -> SAMSUNG
      startsWithAny("meizu") -> MEIZU
      startsWithAny("google") -> GOOGLE
      else -> null
    }
  }
}
