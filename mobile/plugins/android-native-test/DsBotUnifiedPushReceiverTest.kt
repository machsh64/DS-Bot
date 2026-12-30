package io.github.fei2411.dsbot.system

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DsBotUnifiedPushReceiverTest {
  @Test
  fun isSafeEndpointAcceptsValidHttpsUrls() {
    assertTrue(DsBotUnifiedPushReceiver.isSafeEndpoint("https://ntfy.sh/up-token-123"))
    assertTrue(DsBotUnifiedPushReceiver.isSafeEndpoint("HTTPS://push.example.org:8443/v2/hook?k=1"))
  }

  @Test
  fun isSafeEndpointRejectsUnsafeOrMalformedUrls() {
    assertFalse(DsBotUnifiedPushReceiver.isSafeEndpoint(""))
    assertFalse(DsBotUnifiedPushReceiver.isSafeEndpoint("http://ntfy.sh/up-token-123"))
    assertFalse(DsBotUnifiedPushReceiver.isSafeEndpoint("https://user:pass@ntfy.sh/up-token-123"))
    assertFalse(DsBotUnifiedPushReceiver.isSafeEndpoint("https:///no-host"))
    assertFalse(DsBotUnifiedPushReceiver.isSafeEndpoint("not-a-url"))
    assertFalse(DsBotUnifiedPushReceiver.isSafeEndpoint("https://ntfy.sh/" + "a".repeat(1025)))
  }
}
