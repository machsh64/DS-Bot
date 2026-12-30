# Real Voice Stack — End-to-End Architecture & Verification Plan

## Context

DS Bot previously exposed four separate voice touchpoints (composer dictation, message read-aloud, Live voice DynamicIsland pod, and DeepSeek voice switches) that each suffered from production-blocking gaps:

1. **Desktop macOS TCC & Electron permissions**: `app/electron-builder.yml` omitted `NSMicrophoneUsageDescription`, the main window had no explicit audio-only `setPermissionRequestHandler` / `setPermissionCheckHandler` or macOS `askForMediaAccess('microphone')` IPC bridge, and `AudioWorklet` used `blob:` URLs that could be blocked in stricter CSP contexts.
2. **Realtime voice (OpenAI + Gemini) half-wired**:
   - Gemini Live was completely disabled on Desktop because Desktop CSP restricts `connect-src` to `'self' blob:`.
   - OpenAI Realtime still targeted legacy Beta endpoints (`/v1/realtime/sessions`, `gpt-4o-realtime-preview`) and had no WebSocket fallback when corporate/NAT/proxy environments blocked WebRTC ICE.
   - The Realtime ↔ Main Bot loop was one-way: Realtime could dispatch `dispatch_work`, but main Bot replies, pending questions, and abort control (`stop_current_work`) did not feed back cleanly.
3. **Read-aloud, dictation, and UX defects**:
   - Chromium/Electron `speechSynthesis` silently stalls after ~15 seconds without keepalive/watchdog recovery, and lacked system voice picking & playback rate.
   - Users with an OpenAI API key could not use official OpenAI TTS (`/v1/audio/speech`) or OpenAI ASR (`/v1/audio/transcriptions`).
   - Composer dictation cancelled on `window` `blur` (`#4630`), and lacked mic device selection, Push-to-Talk (PTT), or a unified Voice settings page.

## Architecture

```
Desktop / Web Renderer
├── Settings → General → Voice (lazy-loaded VoiceSettingsPage)
│     ├── Mic picker (localStorage) + live level probe + macOS TCC IPC
│     ├── ASR engine (Auto / Local SenseVoice / DeepSeek / OpenAI) + one-click model download
│     ├── TTS engine (System / DeepSeek / OpenAI) + voice picker + speed slider (0.75–1.75×) + live preview
│     └── Live voice defaults (Standard / OpenAI Live / Gemini Live, Hands-free / Push-to-Talk, Realtime voice, transport)
├── Composer Dictation (blur-safe #4630, 120s browser fallback guard, OpenAI ASR opt-in, mic picker, System Settings action)
├── ReadAloudButton (System keepalive+watchdog / DeepSeek / OpenAI TTS + speed)
└── LiveVoicePod (DynamicIsland)
      ├── Standard Cascade (VAD or Push-to-Talk, Local/DeepSeek/OpenAI ASR, System/DeepSeek/OpenAI TTS)
      ├── OpenAI Live (GA client_secrets + /v1/realtime/calls WebRTC, auto-fallback to Host WS relay)
      ├── Gemini Live (Desktop + Web via authenticated Host WS relay)
      └── Closed Bot Feedback Loop (dispatch_work, steer_current_work, read_work_status, stop_current_work, watchStream replies, approvals & questions)

Host (`ds-bot/src/host/live-realtime.js` + `channel.js`)
├── Static same-origin AudioWorklet route: `GET /api/bot/live-pcm-worklet.js`
├── Authenticated same-origin WS relay: `WS /api/bot/live-realtime-ws?ticket=<single-use>`
│     ├── Registered via DSH documented `ctx.webServer.registerUpgrade`
│     ├── Same-origin check + `ctx.connection.admit` owner authorization + 30s single-use ticket
│     └── Upstream WS via `im/platforms/socket.js` `loadWs()` (HTTP/HTTPS CONNECT proxy traversal, permanent API keys never leave host)
└── Computer-only endpoints (`voice-status`, `voice-config`, `voice-synthesize`, `voice-transcribe`, `live-realtime-*`)
      ├── Unified `prefs.voice` with bidirectional sync to `prefs.deepseekServices`
      └── Strict opt-in & official-origin isolation (no third-party proxy leakage, no silent paid fallback)

Electron Main (`app/src/microphone-permission.mjs` + `main.mjs` + `preload.cjs`)
├── `NSMicrophoneUsageDescription` in `app/electron-builder.yml`
├── Main-frame same-origin audio-only + clipboard permission handlers (denies video/camera/subframes/foreign origins)
└── Preload IPC `dsBotApp.microphone.{status, request, openSettings}`
```

## Non-Goals

- Paired-phone remote voice / Capacitor native audio (`mobile/`, Issues `#4161`/`#4361`) remains out of scope for this PR; all new host voice endpoints remain in `COMPUTER_ONLY_ENDPOINTS`.
- Zero DSH core patches; uses only documented `ctx.webServer.registerUpgrade` and `ctx.connection.fetch.register`.
