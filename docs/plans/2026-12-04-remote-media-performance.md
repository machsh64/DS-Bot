# Remote Control Images, Files, and Extreme Load Optimization

- Date: 2026-12-04
- Related: [Mobile API](2026-10-24-mobile-api.md), [Mobile App](2026-10-24-mobile-app.md), [Web Remote](2026-11-17-web-remote.md)

## Why

Remote control (iOS/Android App and Web Remote `/web/`) previously supported photo-only uploads through single-shot base64 JSON RPCs (`stage-image`). That left four structural gaps under real workloads:

1. **No file sending**: users could not pick, paste, or drag-and-drop files from remote control, and user-sent `fileRefs` were not rendered in remote chat bubbles.
2. **2.8 MiB hard size wall**: `stage-image` and `stage-file` placed the entire file as base64 in one encrypted JSON RPC message, failing above ~2.8 MiB raw (`MAX_SECURE_MESSAGE_BYTES = 4 MiB`).
3. **1.78× wire inflation and heavy Relay CPU/GC**: binary payloads were encoded as base64 inside JSON (+33%) and then base64url inside Relay JSON frames (+33%), forcing the Relay (`link/server/gateway.ts`, deployed on 2C 2G hosts with 3,500+ concurrent sockets) to UTF-8 decode, `JSON.parse`, and `JSON.stringify` every 48 KiB chunk with no socket-level backpressure or global buffer ceiling.
4. **Host & client RAM spikes**: `stagedFiles` buffered uploads in Node heap; native photo picking decoded all assets in parallel into base64 strings; remote image caches had no byte budget or Web `Blob` URL revocation.

## Decided Design

### 1. Zero-Copy Binary Relay & Binary RPC (`link/`)

- **Binary Relay frames (`transport.relay.binary`)**: negotiated in `hello` / `hello.ack` and enabled per link when both Host and Client advertise it (`binary: true` on `connect.incoming` / `connect.accepted`). Uses a fixed 26-byte header (`[1B version=1][1B flags=0][16B connectionId UUID][8B counter BE]`) followed by raw Noise ciphertext.
  - `Gateway` reads `connectionId` and `counter` directly from `Buffer` offsets and forwards the original `Buffer` zero-copy (`ws.send(buf, { binary: true })`) with zero `toString()`, `JSON.parse()`, or `JSON.stringify()`.
  - Legacy JSON `relay` frames skip redundant `JSON.stringify()` and forward the validated UTF-8 frame verbatim.
- **Relay backpressure & OOM protection**:
  - Exact O(1) per-peer and global queued byte tracking via `ws.send` flush callbacks (`maxTotalBufferedBytes` default `64 MiB`, env `DSBOT_LINK_MAX_BUFFERED_MB`; hard per-socket cap `2 MiB`).
  - Soft high-water backpressure (`256 KiB` high / `128 KiB` low) pauses the paired sender's socket reads (`_socket.pause()`) until the receiver drains, preventing slow cellular links from hitting `SLOW_CONSUMER` disconnects while capping per-transfer Relay RAM.
- **Binary RPC envelope (`DSBB`, negotiated via `HandshakeHello.features: ['binary-rpc']`)**:
  - Format: `[4B "DSBB"][1B version=1][4B metaLen BE][UTF-8 JSON RemoteMessage][raw Uint8Array]`.
  - Eliminates base64 inside Noise for `stage-upload-*`, `file-download`, `image`, and `markdown-image`, cutting wire traffic by ~44% on media transfers.
  - 100% backward compatible: legacy hosts, relays, or clients transparently negotiate JSON text frames and base64 RPC.

### 2. Host Disk-Backed Streaming Staging & Media Optimization (`ds-bot/src/host/`)

- **Chunked streaming staging (`staged-uploads.js`)**: adds `stage-upload-start`, `stage-upload-chunk`, `stage-upload-finish`, and `stage-upload-abort` (classified in `TEAM_ENDPOINTS` and `BROWSER_ALLOWED`; advertised via `send-files` and `stage-upload-chunks`).
  - **1-RTT fast path**: attachments ≤ 256 KiB finish in `stage-upload-start { final: true }`.
  - **O(1) RAM streaming**: larger uploads stream 256 KiB chunks to `0600` temp files and stream into DSH `fileUploads.uploadStream` via `createReadStream`, capping Host heap to ~256 KiB even for 64 MiB files.
  - **Bounds & isolation**: per-device ownership checks, offset conflict recovery (`bot/conflict` + `expectedOffset`), max 6 concurrent in-flight uploads, 128 MiB total disk quota, 10-minute idle TTL, and immediate temp cleanup on abort/send/dispose.
- **Read-path optimizations (`mobile.js`, `preview.js`, `file-chunks.js`)**:
  - `image` adds a bounded 500-entry LRU attachment locator cache (O(1) lookup after first scan).
  - `markdown-image` adds `preview: true` off-thread thumbnailing keyed by content hash (`rev`), plus binary sidecar responses.
  - `preview.js` deduplicates concurrent jobs by key and caps queue depth at 32.
  - `file-chunks.js` supports binary RPC with a bounded 2-chunk sliding-window pipeline.

### 3. Mobile & Web Remote Experience (`mobile/`)

- **Unified photo & file composer (`composer.tsx`, `attachment-picker*.ts`, `upload.ts`)**:
  - `+` menu offers **Photos** and **Files** (`expo-image-picker` + `expo-document-picker` on native; `<input type="file">`, clipboard `paste`, and drag-and-drop on Web).
  - Pre-stages uploads immediately on attach (max 2 concurrent) with progress indicators, retry, `×` cancel/abort, and `acquireTransferHold()`.
  - Zero full-file base64 in React state: Web compresses images via `createImageBitmap` + `canvas.toBlob` and slices via `Blob.slice()`; native prepares photos sequentially (`base64: false`) and reads 256 KiB slices via `expo-file-system`.
- **Viewer & cache bounds (`items.tsx`, `markdown.tsx`, `image-cache.ts`)**:
  - User bubbles render `fileRefs`, `files`, and optimistic `localFiles`.
  - Byte-budgeted LRU caches (16 MiB previews, 24 MiB originals, 16 MiB markdown images) with Web `Blob` URLs (`URL.revokeObjectURL` on eviction), max-3 concurrent image fetch limiter, and lazy full-resolution lightbox loading.
