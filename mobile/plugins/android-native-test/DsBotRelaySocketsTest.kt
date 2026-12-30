package io.github.fei2411.dsbot.system

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DsBotRelaySocketsTest {
  @Test
  fun normalizeHostLowercasesAndStripsIpv6Brackets() {
    assertEquals("localhost", DsBotRelaySockets.normalizeHost("LOCALHOST"))
    assertEquals("::1", DsBotRelaySockets.normalizeHost("[::1]"))
    assertEquals("fd12:3456::1", DsBotRelaySockets.normalizeHost("[FD12:3456::1]"))
    assertEquals("192.168.1.10", DsBotRelaySockets.normalizeHost("192.168.1.10"))
  }

  @Test
  fun isLoopbackHostAcceptsLoopbackAddressesOnly() {
    assertTrue(DsBotRelaySockets.isLoopbackHost("127.0.0.1"))
    assertTrue(DsBotRelaySockets.isLoopbackHost("localhost"))
    assertTrue(DsBotRelaySockets.isLoopbackHost("LOCALHOST"))
    assertTrue(DsBotRelaySockets.isLoopbackHost("::1"))
    assertTrue(DsBotRelaySockets.isLoopbackHost("[::1]"))

    assertFalse(DsBotRelaySockets.isLoopbackHost("127.0.0.2"))
    assertFalse(DsBotRelaySockets.isLoopbackHost("192.168.1.1"))
    assertFalse(DsBotRelaySockets.isLoopbackHost("10.0.0.1"))
    assertFalse(DsBotRelaySockets.isLoopbackHost("example.com"))
    assertFalse(DsBotRelaySockets.isLoopbackHost(""))
  }

  @Test
  fun isLocalRelayHostAcceptsLoopbackPrivateLinkLocalTailscaleAndUla() {
    val allowed = listOf(
      "localhost",
      "LOCALHOST",
      "::1",
      "[::1]",
      "127.0.0.1",
      "127.255.255.254",
      "10.0.0.1",
      "10.255.255.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.0.1",
      "192.168.255.254",
      "169.254.1.2",
      "100.64.0.1",
      "100.127.255.254",
      "fc00::1",
      "[FD12:3456:789a::1]",
    )
    for (host in allowed) {
      assertTrue("expected local relay host to be allowed: $host", DsBotRelaySockets.isLocalRelayHost(host))
    }
  }

  @Test
  fun isLocalRelayHostRejectsPublicAndMalformedHosts() {
    val rejected = listOf(
      "",
      "example.com",
      "8.8.8.8",
      "1.1.1.1",
      "172.15.255.255",
      "172.32.0.1",
      "192.167.1.1",
      "100.63.255.255",
      "100.128.0.1",
      "169.253.0.1",
      "2001:db8::1",
      "[fe80::1]",
      "10.0.0.256",
      "10.0.0.-1",
      "10.0.0",
      "10.0.0.1.2",
    )
    for (host in rejected) {
      assertFalse("expected host to be rejected: $host", DsBotRelaySockets.isLocalRelayHost(host))
    }
  }
}
