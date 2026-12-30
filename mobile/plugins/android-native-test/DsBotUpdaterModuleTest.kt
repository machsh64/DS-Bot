package io.github.fei2411.dsbot.system

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DsBotUpdaterModuleTest {
  @Test
  fun isAllowedDownloadUrlEnforcesHttpsAndBlocksUserInfo() {
    assertTrue(DsBotUpdaterModule.isAllowedDownloadUrl("https://github.com/Fei-Craft/DS-Bot/releases/download/v1.0.0/app.apk", isDebug = false))
    assertTrue(DsBotUpdaterModule.isAllowedDownloadUrl("HTTPS://cdn.example.com/update.apk", isDebug = false))

    assertFalse(DsBotUpdaterModule.isAllowedDownloadUrl("http://github.com/app.apk", isDebug = false))
    assertFalse(DsBotUpdaterModule.isAllowedDownloadUrl("http://127.0.0.1:8080/app.apk", isDebug = false))
    assertFalse(DsBotUpdaterModule.isAllowedDownloadUrl("http://10.0.2.2:8080/app.apk", isDebug = false))
    assertFalse(DsBotUpdaterModule.isAllowedDownloadUrl("http://localhost:8080/app.apk", isDebug = false))
    assertFalse(DsBotUpdaterModule.isAllowedDownloadUrl("https://user:pass@github.com/app.apk", isDebug = false))
    assertFalse(DsBotUpdaterModule.isAllowedDownloadUrl("https:///missing-host.apk", isDebug = false))
    assertFalse(DsBotUpdaterModule.isAllowedDownloadUrl("file:///tmp/app.apk", isDebug = false))
    assertFalse(DsBotUpdaterModule.isAllowedDownloadUrl("not a url", isDebug = false))
  }

  @Test
  fun isAllowedDownloadUrlPermitsLocalHttpOnlyInDebugMode() {
    assertTrue(DsBotUpdaterModule.isAllowedDownloadUrl("http://10.0.2.2:8080/app.apk", isDebug = true))
    assertTrue(DsBotUpdaterModule.isAllowedDownloadUrl("http://127.0.0.1:8080/app.apk", isDebug = true))
    assertTrue(DsBotUpdaterModule.isAllowedDownloadUrl("http://LOCALHOST:8080/app.apk", isDebug = true))

    assertFalse(DsBotUpdaterModule.isAllowedDownloadUrl("http://192.168.1.5:8080/app.apk", isDebug = true))
    assertFalse(DsBotUpdaterModule.isAllowedDownloadUrl("http://example.com/app.apk", isDebug = true))
    assertFalse(DsBotUpdaterModule.isAllowedDownloadUrl("http://user@localhost/app.apk", isDebug = true))
  }

  @Test
  fun safeApkNameAllowsOnlySimpleApkFilenames() {
    assertTrue(DsBotUpdaterModule.SAFE_APK_NAME.matches("ds-bot-0.4.14.apk"))
    assertTrue(DsBotUpdaterModule.SAFE_APK_NAME.matches("DS_Bot_rc.1.apk"))

    assertFalse(DsBotUpdaterModule.SAFE_APK_NAME.matches("../evil.apk"))
    assertFalse(DsBotUpdaterModule.SAFE_APK_NAME.matches("subdir/app.apk"))
    assertFalse(DsBotUpdaterModule.SAFE_APK_NAME.matches("app.apk.zip"))
    assertFalse(DsBotUpdaterModule.SAFE_APK_NAME.matches("app with spaces.apk"))
    assertFalse(DsBotUpdaterModule.SAFE_APK_NAME.matches(".apk"))
  }

  @Test
  fun sha256RegexAndSafeCompareHexValidateChecksums() {
    val lower = "a".repeat(64)
    val upper = "A".repeat(64)
    val other = "b" + "a".repeat(63)

    assertTrue(DsBotUpdaterModule.SHA256_HEX.matches(lower))
    assertTrue(DsBotUpdaterModule.SHA256_HEX.matches(upper))
    assertFalse(DsBotUpdaterModule.SHA256_HEX.matches("a".repeat(63)))
    assertFalse(DsBotUpdaterModule.SHA256_HEX.matches("g".repeat(64)))

    assertTrue(DsBotUpdaterModule.safeCompareHex(lower, upper))
    assertTrue(DsBotUpdaterModule.safeCompareHex(lower, lower))
    assertFalse(DsBotUpdaterModule.safeCompareHex(lower, other))
    assertFalse(DsBotUpdaterModule.safeCompareHex(lower, "a".repeat(63)))
  }
}
