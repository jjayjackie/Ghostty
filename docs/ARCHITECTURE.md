# Architecture

A concise technical overview of **Ghostty for Paseo** (`ghostty-paseo`): runtime boundaries, rendering, binary PTY streaming, offline font delivery, attachment handling, and security.

```mermaid
flowchart LR
  subgraph Client["Paseo Client (Web / Electron)"]
    Panel["client/terminal-panel.tsx (lifecycle, handover, uploads)"]
    Web["client/web.ts (restty WASM, shortcuts, context menu, SFNT metrics)"]
    Settings["client/settings-screen.tsx (conflict-safe settings & Font Diagnostics)"]
  end

  subgraph Transport["Paseo Plugin Transport"]
    BinOut["Subscription: ghostty.session.output (GTF\\x01 Uint8Array)"]
    Status["Subscriptions: session.status / launch.events / sessions.watch"]
    Rpc["RPC: session.* / tmux.list / profiles.list / launch.*"]
    FontsRpc["RPC: fonts.list / fonts.stat / fonts.read / fonts.read-chunk (Uint8Array)"]
    AttachRpc["RPC: attachment.verify-local / attachment.upload-chunk (GAF\\x01 Uint8Array)"]
  end

  subgraph Server["Paseo Daemon (index.server.ts)"]
    Sess["server/session-manager.ts (offset replay & primary viewer)"]
    Pty["server/pty-adapter.ts (node-pty / isolated python3 + tmux)"]
    Fonts["server/font-discovery.ts + server/ttf-ttc.ts + bundled fonts"]
    Attach["server/attachment-store.ts (0o700/0o600 temp store)"]
    Hook["Hook: terminal.create.before (2-phase local Unix IPC)"]
  end

  Web --> Rpc --> Sess --> Pty
  Sess --> BinOut --> Panel --> Web
  Sess --> Status --> Panel
  Panel --> FontsRpc --> Fonts
  Settings --> FontsRpc
  Panel --> AttachRpc --> Attach
  Panel --> Hook --> Sess
```

---

## 1. Runtime Bundles & Module Boundaries

Paseo compiles the plugin via `@getpaseo/server`'s `compileDirectoryPlugin()` into two isolated CommonJS bundles:

| Target | Entry | Platform / Target | Allowed Imports |
| --- | --- | --- | --- |
| **Client** | `index.client.tsx` | `neutral` / `es2020` | `client/`, `shared/`, `restty`, Paseo client host externals (zero `node:*`) |
| **Server** | `index.server.ts` | `node` / `node20` | `server/`, `shared/`, Node built-ins, Paseo server externals |
| **Shared** | `shared/` | Runtime-neutral | `@getpaseo/plugin` contracts and `zod` only |

Because `tsconfig.json` omits `"DOM"` from `lib` (matching Paseo's strict cross-platform setup), all browser DOM, WebGPU/WebGL2, clipboard, and `restty` APIs live strictly inside `client/web.ts` gated behind `Platform.OS === "web"`. Mobile hosts render a clean React Native fallback notice.

---

## 2. Client Renderer & Terminal UX

- **Deterministic GPU init & 4-stage crisp rendering (`client/web.ts`, `scripts/patch-restty-types.mjs`)**: Mounts `restty@0.3.0` (`libghostty-vt` WASM) with `surface.autoInit: false`, awaiting `lifecycle.init()` only once the container has measurable visibility. Runs in `fontSizeMode: "em"` with an always-active 4-stage sharpness pipeline: (1) integer-advance primary SFNT snapping (`NEAREST`, preventing `advancePx > cellW` bilinear downscale), (2) 1:1 physical-pixel canvas CSS snapping (`canvas.width / dpr` x `canvas.height / dpr`) inside the full-bleed themed container, (3) exact `Symbol.for("ghostty.monoGlyphAtlasBytes")`-tagged RGBA mono-glyph stem-contrast LUT on WebGL2/WebGPU uploads (leaving untagged color emoji, `256x256`/`512x512` Kitty graphics, and sibling panes untouched), and (4) dark-theme `alphaBlending: "linear"` on WebGPU. `fontHinting` defaults to `false` and is locked off at runtime while `text-shaper@0.1.28` is pinned; `scripts/patch-restty-types.mjs --strict` patches `.d.ts` declaration imports, tags mono glyph atlas uploads, guards `restty`'s `pickWithStyle` so wide CJK bold/italic fallbacks (`WIDE_FONT_HINTS`) never hijack glyphs covered by a non-wide font, and updates `text-shaper@0.1.28`'s `buildAtlas` `rasterizeGlyph` call from `padding: 0` to `padding: 1` (without forwarding TrueType bytecode hinting), eliminating the fixed-point-vs-float `px = -1` left-stem clipping bug that inverted scanline parity on uppercase `M` (e.g., `SF-Mono-Regular.otf` `upem=2048, xMin=120` at `17px`) with `0.00px` placement shift — verified in E2E Step A4.1b against a real `OTTO` CFF 1.0 uppercase `M` control (`padding: 0` fails, patched `text-shaper` + live `restty` bundle pass).
- **Pause/resume & GPU auto-recovery**: Pauses rendering when Paseo hides a `<RetainedPanel>` (`display: none`) without emitting collapsed PTY resizes. Monitors WebGPU/WebGL2 context loss, frame-progress stalls, and OS sleep/wake drift to recover the renderer cleanly while keeping the live PTY session intact.
- **Clean single-menu Paseo integration & auto-appearing multi-session strip (`index.client.tsx`, `client/panel-registry.ts`, `client/terminal-panel.tsx`)**: Registers strictly one workspace panel (`panelId: "terminal"`, display name **Ghostty**) so Paseo's `+` menu stays clutter-free while `+ -> Ghostty` opens independent top-level tabs natively (temporarily preserving legacy overflow panel routes only while live legacy sessions remain open, never wiping them on RPC failure, and scoping cleanup strictly to the server-reported deterministic `daemonNamespace`). Each Ghostty tab persists a stable CSPRNG `tabId` and ordered `panelSessions` list (`MAX_PANEL_SESSIONS = 8`, persisted via `tabState.sessionIds` and reconciled atomically via `getSessionRpc` on remount; past capacity 8, the oldest exited then oldest inactive session is evicted via confirmed `closeSessionRpc`), holds durable daemon-side ownership leases via `ghostty.sessions.renew-ownership` / `ghostty.sessions.release-ownership` (15-min default TTL surviving Paseo LRU unmounts and transient subscription drops), AND subscribes to `ghostty.session.watch` (`sessionWatchSub`) for real-time `alive`/`title`/`!exists` updates (suppressing detach-TTL cleanup, 30s admission eviction, and detached reaping). When `<= 1` session exists, the switcher renders nothing (`0px`); when `>= 2` concurrent sessions run (via Paseo `Terminal` / `Terminal profiles` takeover, Command Center profiles, `[+]`, or clicking the workspace header **Ghostty** button while already visible; clicking the header button while hidden focuses Ghostty without spawning), a compact 28px `[data-testid="ghostty-session-strip"]` (`role="tablist"`, with `ArrowLeft`/`ArrowRight`/`Home`/`End` roving keyboard focus preserving pill focus until `Enter`/`Space`) appears with `[title ×]` pills and `[+]`, auto-hiding back to `0px` when returning to 1 session. `panel-registry.ts` keys evicted-alive tabs by `(workspaceId, panelId, tabInstanceId)` and tracks every owned session ID (`getOwnedSessionIds` / `getProtectedSessionIdsForWorkspace`) so orphan reaping on sibling tabs or workspace switches never touches active or background sessions. All panel and settings notices render inline (zero host-overlay toasts).
- **Opt-in 2-phase Paseo Terminal takeover**: Paseo `0.18.2`'s `terminal.create.before` hook has no abort/cancel return contract, so Paseo still creates a short-lived native Paseo terminal record for the wrapped commit helper command (`buildTakeoverWrapArgv`, using `/usr/bin/env ELECTRON_RUN_AS_NODE=1` + inline commit script on packaged Electron builds so Paseo's env sanitizer never launches a GUI window), which exits `0` immediately once local IPC commit succeeds. Specifically, when `useGhosttyForPaseoTerminal` is enabled and a GPU-capable desktop/web renderer is connected, the hook stages a single-use 256-bit token over a private local Unix socket (`0o700`/`0o600`), and only after all Paseo hooks allow execution does the wrapper commit over local IPC with the final authoritative environment, exiting `0` strictly on positive `0x06` ACK (or non-zero on rejection/timeout). Claims settle via an idempotent 2-phase lease ACK: `"confirm"` validates the active `claimId` and extends the lease to 30s without deleting the pending launch (preserving crash/reload recovery), followed by `"attached"` once the output stream is live (retained with bounded retries across mounts until settled and backed by a bounded `settledClaims` cache). When a user-initiated takeover attaches inside an already-busy **Ghostty** panel, previous live PTYs stay alive in `panelSessions` (protected by durable tab ownership leases + `ghostty.session.watch`) and surface immediately in the auto-appearing 28px multi-session switcher strip. `tests/server.test.ts` verifies the native `terminal.create.before` wrapper child-process lifecycle end-to-end with a real live PTY and 2-phase `confirm` -> `attached` settlement, while Chromium E2E Step C5 tests host-backed `openPanel`/`subscribe` takeover, 2-phase lease ACKs, and multi-session strip switching. Agent, script, worktree, and `PASEO_GHOSTTY_BYPASS=1` terminals are never intercepted.
- **Universal terminal keyboard engine, right-click menu & IME safety (`client/keyboard-engine.ts`, `client/web.ts`)**: A zero-DOM protocol-level keyboard engine tracks Kitty keyboard stack (`CSI > / < / = u`), xterm `modifyOtherKeys` (`CSI > 4 ; 0/1/2 m` + `CSI ? 4 m` query reply), `DECCKM` (`CSI ? 1 h/l`), `DECSTR` (`CSI ! p`) / parameterless `CSI > m` resets, and bracketed paste (`CSI ? 2004 h/l`) across split PTY output chunks, encoding all modifier combinations cleanly ahead of internal renderer handlers (including AZERTY/non-US `Ctrl+Alt` discrimination and passing through global Paseo shortcuts). For Chinese/CJK IME safety under Kitty Keyboard Protocol (`codex`/`agy`/`claude`), capture-phase `compositionstart`/`compositionend` tracking plus capture-phase `keydown`/`keyup` `stopPropagation()` (never `preventDefault()`) on `isImeCompositionKeyEvent` (`isComposing`, `keyCode === 229`, `which === 229`, `key === "Process"`, non-Meta `Dead`), capture-phase `input` suppression for `insertCompositionText`/`deleteCompositionText`, and cross-session-switch suppression of stale `compositionend` / `input(insertFromComposition)` commits prevent both raw first-letter leaks (`\x1b[116u` / `t添加`) and cross-session text injection while delivering committed characters cleanly. Paired with a Paseo-themed floating right-click menu (**Copy**, **Paste**, **Find**, **Clear**) and live font-size zoom (`8`–`36` px) without restarting the PTY.

---

## 3. Server PTY & Binary Streaming

- **PTY backends (`server/pty-adapter.ts`)**: Dynamically uses daemon `node-pty` (`encoding: null`, real write-queue backpressure accounting) with an automatic isolated system `python3 -I -S` nonblocking PTY fallback supporting `TIOCSWINSZ` resizes, graceful process-group reaping, and parent-EOF teardown. Optional `tmux` integration verifies sessions strictly by immutable `$N` ID and session-local ownership tags.
- **24-byte `GTF\x01` framed binary stream (`shared/stream-frame.ts`, `server/session-manager.ts`)**: Paseo's wire protocol requires binary payloads to be top-level `Uint8Array` values. Each output chunk carries a 24-byte big-endian header (`magic`, `flags`, `offset`, `streamGeneration`, `payloadLength`) followed by raw PTY bytes:
  - **Modes & deduplication**: Explicit `initial`, `reconstruct`, and `continue` subscription modes prevent duplicate output on reconnect and preserve scrollback even after the 2 MiB server replay ring wraps.
  - **Primary viewer & overflow isolation**: A single primary subscriber owns emulator startup replies (deduplicated by `replyId`), with seamless promotion on disconnect or per-viewer backpressure overflow (`512` chunks / `2 MiB` queue).
  - **Atomic off-screen handover (`client/terminal-panel.tsx`)**: Restart and `tmux` switches stage the replacement PTY off-screen, verify live `output` + `status` streams and server confirmation, and swap atomically so failures roll back cleanly without interrupting the active shell.

---

## 4. Zero-CDN Font Pipeline (up to 256 MiB)

All fonts load locally from the daemon host or server-only Brotli-compressed assets — zero runtime CDN requests:

- **Descriptor-relative host scanning (`server/font-discovery.ts`)**: Scans standard system/user font directories (including `/System/Applications/Utilities/Terminal.app/Contents/Resources/Fonts` on macOS when present for `SF-Mono-Regular.otf`) plus an optional host-configured `customFontPath`. All POSIX font metadata and reads route strictly through descriptor-relative `dir_fd` (`linux-proc-dirfd` `/proc/self/fd` on Linux or bounded `PersistentPythonFontReader` `python3 -I -S` `openat(dir_fd)` + `O_NOFOLLOW | O_NONBLOCK` + `os.pread` with O(N) stdout framing, 5s idle close, unified stuck-reader quarantine unblocking waiters, and ESRCH-verified slot accounting — never racy pathname `fs.open`), serving fonts strictly by opaque server-issued ID and revision.
- **Streaming SFNT/TTC parser & single-face extractor (`server/ttf-ttc.ts`)**: Reads only ~20–60 KiB of bounded priority-first `name`, `head`, `hhea`, and `OS/2` tables during discovery (capping valid TTC collections at 128 faces, validating ALL face directory headers against sibling overlap, rejecting duplicate/overlapping/reserved-header/out-of-bounds tables, and validating `head`/`maxp`/`hhea`/`hmtx` structures), deterministically selects Regular + companion Bold/Italic/Bold Italic monospace faces (`primary-bold`, `primary-italic`, `primary-bold-italic`, from `.ttc` collections or exact-stem scanned SFNT siblings with word-bounded `Bold`/`Italic` labels) and Regular + optional Bold CJK faces from `.ttc` collections up to **256 MiB** (`PingFang.ttc`, `Songti.ttc`, `STHeiti`, `Menlo.ttc`), and extracts standalone SFNT payloads with valid table and `head.checkSumAdjustment` checksums. Faces exceeding the 96 MiB in-memory LRU cache reserve staging bytes up front and stream in 2 MiB slices directly into private `0o700`/`0o600` temp artifact files under a **320 MiB** disk LRU (with serialized confirmed-unlink byte accounting retained through `invalidateCache()`, internal extraction pins separated from bounded `<= 64` per-transfer CSPRNG `transferToken` leases whose 60s TTL starts post-extraction via `ghostty.fonts.stat` / `read-chunk` / `release-transfer`, ~4 MiB peak RAM, automatically cleaned on cache invalidation and plugin disposal).
- **Bundled server fonts (`0` bytes in `clientBundle`)**: Embeds verified MIT `Symbols Nerd Font` and SIL OFL 1.1 `Noto Emoji` (served as `"Noto Color Emoji"` so `restty` renders native Canvas2D Apple/Windows/Linux color emoji without transferring macOS's 180 MiB `sbix` `Apple Color Emoji.ttc`) + `Noto Sans Symbols 2` (`THIRD_PARTY_LICENSES.md`).
- **Chunked transfer, `ghostty.fonts.stat` & live metric calibration**: Fonts `<= 24 MiB` may load via `ghostty.fonts.read`; larger fonts (`> 4 MiB` recommended, up to `256 MiB`) query authoritative size + SHA-256 via `ghostty.fonts.stat` when needed and stream in **2 MiB** chunks via `ghostty.fonts.read-chunk` (1–4 MiB per call) with Web Crypto SHA-256 verification and exact chunk-length checks. Host discovery reports `"discovered"` status until the client confirms `"loaded"` / `"fallback"` / `"error"`. On the client, optical CJK scaling (`fontScaleOverrides` + `WIDE_FONT_HINTS` 2-cell labels) and immutable cloned SFNT `hhea`/`hmtx` metric adjustments power live `cjkFontScale`, `lineHeight`, and `cellWidth` tuning without re-downloading resident font buffers.

| Budget | Limit | Scope |
| --- | --- | --- |
| Max local font file | `256 MiB` | Server discovery & chunked reads |
| Max single-shot RPC read | `24 MiB` | Below Paseo Relay's `32 MiB` frame cap |
| Chunked transfer size | `2 MiB` (max `4 MiB`) | `ghostty.fonts.read-chunk` + `fonts.stat` SHA-256 |
| Server extracted-face cache | `96 MiB` RAM / `320 MiB` disk LRU | In-memory LRU + `0o700`/`0o600` streamed TTC artifacts |
| Server aggregate in-flight | `320 MiB` | Concurrent font read ceiling |
| Client font LRU cache | `256 MiB` retained / `320 MiB` global (5 min TTL) | Keyed by `(hostId, fontId, revision)` reserving extracted face `bytes` |

---

## 5. Clipboard & Drag-Drop Attachment Store + Security & CI

- **Attachment pipeline (`client/web.ts`, `shared/attachment-frame.ts`, `server/attachment-store.ts`)**:
  1. **Unified paste sanitization, capture & focus resilience**: Capture-phase `paste`, `beforeinput(insertFromPaste)`, and `dragover`/`drop` listeners share ONE file-first payload pipeline (`dataTransfer.files`/`items` -> post-conversion whole-file SHA-256 dedup -> sanitized text fallback), consuming ALL native text-only pastes (`preventDefault()` + `stopImmediatePropagation()`) through Ghostty's single bracketed-paste sanitizer (never falling through to `restty@0.3.0`'s unsanitized paste path), capturing the active `sessionEpoch` synchronously to block delayed cross-switch `paste`/`beforeinput` without wedging subsequent pastes, deduping `Ctrl+V` vs. native `paste` bidirectionally via post-conversion SHA-256 fingerprints and a shared `PasteGestureRecord`, prioritizing `image/*` items over single-line `text/plain`, eagerly snapshotting clipboard `File` bytes, handling neutral `document`/`body`/`html` focus loss without stealing focus from Paseo controls, and enforcing pre-decode BMP/TIFF dimension bounds (`<= 8192` px / `<= 64M` px) and batch limits (`8` files / `96 MiB`) inside `navigator.clipboard.read()`.
  2. **Local fast-path vs. `GAF\x01` chunked upload**: Local-path attachment insertion requires real `File` bytes verified on the daemon via pre-hash `24 MiB` size capping, bounded concurrent full-content `fullSha256` streaming checks (`<= 4` concurrent hashes), and pre/post-hash high-resolution `(dev, ino, size, mtimeNs, ctimeNs)` + `realpath` re-verification (`ghostty.attachment.verify-local`, rejecting control characters, relative paths, and platform-aware `..` traversal while preserving literal `\` on POSIX), falling back seamlessly to chunked upload on mismatch or remote daemons — while URI-only drops without `File` bytes fail closed. Clipboard screenshots and remote/mismatched files stream with fail-closed CSPRNG 128-bit `uploadId`/`ownerToken`/`batchId` values in 2 MiB binary `0x22` top-level `Uint8Array` frames (`"GAF\x01"` + `uint32 BE metaLen` + UTF-8 JSON meta + raw bytes) via `ghostty.attachment.upload-chunk`, aborting immediately via `ghostty.attachment.abort-upload` (safely closing/unlinking even if `fsp.open` is still pending) on mid-upload session switch or unmount.
  3. **Bounded private storage**: Writes via atomic `.part` rename into a lazy `0o700` temp directory (`0o600` files, PNG/JPEG/GIF/WEBP magic-byte sniffing, `24 MiB` per-file cap, `128 MiB` oldest-first quota awaiting relied-upon confirmed unlinks and retaining byte charges for any failed `.part` unlinks, 120s active batch pinning, `16` concurrent upload cap, 30-minute TTL, full cleanup on disposal). Injected paths are quoted according to the daemon's OS path style and wrapped in bracketed paste when active.
- **Security model**: Zero client `node:*` imports; host-only `customFontPath`; opaque font IDs; server-only profile command resolution; no shell interpolation (`sh -c` avoided); private local IPC sockets (`0o700`/`0o600`, `timingSafeEqual`).
- **CI/CD (`.github/workflows/ci.yml`)**:
  - **`Verify (ubuntu-latest)` (every `push` to `main` and `pull_request`, Node 22)**: Lockfile verification (`npm ci --ignore-scripts`), strict `.d.ts` + `buildAtlas` `padding: 1` + exact per-artifact mono-atlas-tag site-count patching (`scripts/patch-restty-types.mjs --strict`), strict no-DOM `tsc --noEmit`, hardened PNG/SVG asset checks, real `@getpaseo/server` compilation + `OVERVIEW*.md` policy checks, Vitest unit/integration/lifecycle suite (incl. real takeover wrapper process test), clean `--omit=dev` production fixture + 9-module client sandbox + real `plugin-process.js` worker IPC smoke, and full real headless Chromium E2E over private `--remote-debugging-pipe` (incl. real `OTTO` CFF uppercase `M` control-vs-patched check, `beforeinput` file-first & text paste sanitization, both-order cross-switch paste/IME isolation, and multi-session strip roving navigation).
  - **`Verify (macos-latest)` (manual `workflow_dispatch` with `run_macos=true`, Node 22)**: Lockfile verification, strict `.d.ts` patching, strict no-DOM typecheck, PNG/SVG asset checks, real `@getpaseo/server` compilation + `OVERVIEW*.md` policy checks, Vitest suite, and clean `--omit=dev` production fixture + 9-module client sandbox + real `plugin-process.js` worker IPC smoke (no Chromium E2E; skipped on `push` / `pull_request` while GitHub Actions macOS arm64 runner capacity is constrained).
