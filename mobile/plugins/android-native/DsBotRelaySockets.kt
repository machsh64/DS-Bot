package io.github.fei2411.dsbot.system

import com.facebook.react.modules.network.OkHttpClientFactory
import com.facebook.react.modules.network.OkHttpClientProvider
import com.facebook.react.modules.websocket.WebSocketModule
import io.github.fei2411.dsbot.BuildConfig
import java.io.IOException
import java.util.Locale
import okhttp3.Interceptor

object DsBotRelaySockets {
  private val ULA_IPV6 = Regex("^f[cd][0-9a-f]{2}:")

  internal fun normalizeHost(rawHost: String): String =
    rawHost.lowercase(Locale.US).removePrefix("[").removeSuffix("]")

  internal fun isLoopbackHost(rawHost: String): Boolean {
    val host = normalizeHost(rawHost)
    return host == "127.0.0.1" || host == "localhost" || host == "::1"
  }

  internal fun isLocalRelayHost(rawHost: String): Boolean {
    val host = normalizeHost(rawHost)
    if (host == "localhost" || host == "::1") return true
    if (ULA_IPV6.containsMatchIn(host)) return true
    val parts = host.split(".")
    if (parts.size != 4) return false
    val octets = parts.map { it.toIntOrNull() ?: return false }
    if (octets.any { it < 0 || it > 255 }) return false
    val a = octets[0]
    val b = octets[1]
    return a == 10 || a == 127 || (a == 192 && b == 168) || (a == 172 && b in 16..31)
      || (a == 169 && b == 254) || (a == 100 && b in 64..127)
  }

  // Enforces HTTPS-only traffic for React Native's shared OkHttpClient (fetch() and Fresco <Image>)
  // so app.json's usesCleartextTraffic=true (needed for LAN ws:// relay sockets) never re-enables
  // cleartext HTTP requests or HTTPS-to-HTTP redirect downgrades.
  private val httpCleartextBlocker = Interceptor { chain ->
    val request = chain.request()
    if (!request.isHttps) {
      val host = request.url.host
      val allowed = isLoopbackHost(host) || (BuildConfig.DEBUG && isLocalRelayHost(host))
      if (!allowed) {
        throw IOException("Cleartext HTTP traffic is not permitted for $host")
      }
    }
    chain.proceed(request)
  }

  // WebSocketModule clones OkHttpClientProvider.getOkHttpClient(); replace the HTTP blocker with
  // a relay-scoped guard that permits ws:// only to loopback/private/link-local/Tailscale hosts.
  private val relayCleartextGuard = Interceptor { chain ->
    val request = chain.request()
    if (!request.isHttps && !isLocalRelayHost(request.url.host)) {
      throw IOException("Cleartext WebSocket traffic is not permitted for ${request.url.host}")
    }
    chain.proceed(request)
  }

  fun install() {
    OkHttpClientProvider.setOkHttpClientFactory(
      OkHttpClientFactory {
        OkHttpClientProvider.createClientBuilder()
          .followSslRedirects(false)
          .addInterceptor(httpCleartextBlocker)
          .addNetworkInterceptor(httpCleartextBlocker)
          .build()
      }
    )
    WebSocketModule.setCustomClientBuilder { builder ->
      // The relay address was checked before dialing; redirects could bypass that check.
      builder.followRedirects(false)
      builder.followSslRedirects(false)
      builder.interceptors().remove(httpCleartextBlocker)
      builder.networkInterceptors().remove(httpCleartextBlocker)
      builder.addInterceptor(relayCleartextGuard)
      builder.addNetworkInterceptor(relayCleartextGuard)
      builder.addInterceptor { chain ->
        val request = chain.request()
        // Only native relay callers opt out of React Native's synthesized Origin.
        chain.proceed(if (request.header("Origin") == "") {
          request.newBuilder().removeHeader("Origin").build()
        } else request)
      }
    }
  }
}
