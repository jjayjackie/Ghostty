# Architecture

This document details the runtime architecture, Paseo SDK boundaries, `GTF\x01` binary streaming protocol, PTY management, font pipeline, renderer lifecycle, keyboard focus integration, conflict-safe settings, and CI verification design of **Ghostty Terminal for Paseo** (`ghostty-terminal`).

## 1. Dual-bundle compilation model (`index.client.tsx` vs `index.server.ts`)

Paseo compiles directory plugins using `@getpaseo/server`'s `compileDirectoryPlugin()` into two separate CommonJS bundles:

| Target | Entry point | esbuild platform / target | Runtime environment | Host externals |
| --- | --- | --- | --- | --- |
| **Client** | `index.client.tsx` | `neutral` / `es2020`, `async-await` lowered, minified | Paseo Web / Electron (React Native Web) and iOS / Android (Hermes) | `@getpaseo/plugin*`, `react`, `react/jsx-runtime`, `react-native`, `@tanstack/react-query`, `zod` |
| **Server** | `index.server.ts` | `node` / `node20` | Paseo daemon (Node.js `>= 22.16`) | `@getpaseo/plugin*`, `zod` (plus daemon `nodeRequire` fallback) |

### Strict module & DOM boundaries

Paseo's compiler plugin (`createRuntimeBoundaryPlugin`) enforces directory ownership at build time:

- `client/` and `index.client.tsx` may import only from `client/`, `shared/`, bundled browser-safe packages (`restty`), and client host externals. Importing `server/` or `node:*` modules fails compilation.
- `server/` and `index.server.ts` may import only from `server/`, `shared/`, and Node/daemon modules. Importing `client/` or client-only SDK subpaths fails compilation.
- `shared/` must remain strictly runtime-neutral (only `@getpaseo/plugin` shared contracts and `zod`). Translation resources live as plain objects in `shared/i18n.ts` and are wrapped with `defineTranslations` inside `client/i18n.ts`.

Because `tsconfig.json` intentionally omits `"DOM"` from `compilerOptions.lib` (matching Paseo's official plugin scaffold), all browser DOM access and `restty` mounting are isolated inside `client/web.ts` with minimal ambient DOM type declarations. `client/terminal-panel.tsx` gates the web surface behind `Platform.OS === "web"` and renders a clean React Native fallback notice on iOS and Android, while `client/settings-screen.tsx` implements the host-scoped settings UI using Paseo's native settings primitives.

## 2. Binary `Uint8Array` streaming and 24-byte `GTF\x01` framing

Paseo's wire protocol (`@getpaseo/protocol/binary-frames/plugin`) supports binary streaming frames (`PluginFrameOpcode`: `0x20` Event, `0x21` Output, `0x22` Input) under one strict invariant: **a `Uint8Array` may only appear as the entire top-level payload**, never nested inside a JSON object or array (`assertPluginWireValue` throws `TypeError` for nested byte arrays).

To achieve exact byte-offset deduplication and deterministic replay boundaries inside top-level `Uint8Array` events, `shared/stream-frame.ts` defines a self-contained 24-byte big-endian binary frame header (`GTF\x01`):

| Byte offset | Size | Type | Field |
| --- | --- | --- | --- |
| `0..3` | 4 B | Magic | `0x47 0x54 0x46 0x01` (`"GTF\x01"`) |
| `4..7` | 4 B | `uint32` BE | `flags`: `STREAM_FLAG_REPLAY = 1`, `STREAM_FLAG_REPLAY_END = 2`, `STREAM_FLAG_GAP_RESET = 4`, `STREAM_FLAG_CATCHUP = 8`, `STREAM_FLAG_SESSION_ALIVE = 16`, `STREAM_FLAG_SESSION_EXITED = 32`, `STREAM_FLAG_PRIMARY_VIEWER = 64`, `STREAM_FLAG_INITIAL = 128` |
| `8..15` | 8 B | `float64` BE | `offset`: monotonic safe-integer byte offset of payload start |
| `16..19` | 4 B | `uint32` BE | `streamGeneration`: monotonic subscription generation |
| `20..23` | 4 B | `uint32` BE | `payloadLength`: exact length of raw PTY payload (`frame.byteLength - 24`) |
| `24..end` | `N` B | bytes | Raw PTY output payload |

```mermaid
flowchart LR
  subgraph Client["Paseo Client (Web / Electron)"]
    Panel["client/terminal-panel.tsx (reconcileStreamFrame + primary reply gate)"]
    Web["client/web.ts (Restty autoInit:false + libghostty-vt)"]
    Decoder["Streaming TextDecoder (utf-8)"]
  end

  subgraph Protocol["Paseo Plugin Transport"]
    BinOut["Subscription: ghostty.session.output (fromOffset, mode -> GTF\\x01 Uint8Array)"]
    StatusSub["Subscription: ghostty.session.status (JSON)"]
    CtrlRpc["RPC: create(ready) / get / list / write(ok,error) / resize / close / ack-initial"]
    FontRpc["RPC: fonts.list (JSON) + fonts.read (top-level Uint8Array)"]
  end

  subgraph Server["Paseo Daemon (index.server.ts)"]
    SessMgr["server/session-manager.ts (offset replay + primary viewer + ordered exit)"]
    PtyAdp["server/pty-adapter.ts (node-pty / isolated python3 + tmux)"]
    Fonts["server/font-discovery.ts (dirfd no-follow + O_NONBLOCK + opaque IDs)"]
  end

  Web -->|"sendInput / resize"| CtrlRpc --> SessMgr
  SessMgr --> PtyAdp
  SessMgr -->|"GTF\\x01 framed binary chunks"| BinOut --> Panel --> Decoder -->|"feedFrame(suppressReplies)"| Web
  SessMgr -->|"connected / exit / error"| StatusSub --> Panel
  Panel -->|"load local fonts"| FontRpc --> Fonts
  Panel -->|"list / verify tmux sessions"| PtyAdp
```

### Deduplication, explicit subscription modes, primary viewer ownership, and ordered lifecycle flags

- **Explicit `mode: "initial" | "reconstruct" | "continue"` & client-acknowledged startup ownership (`ghostty.session.ack-initial`)**: `ReplayRingBuffer` in `server/session-manager.ts` tracks monotonic `startOffset` and `endOffset`. On a brand-new PTY, `subscribeOutput` grants `STREAM_FLAG_INITIAL` strictly when `mode === "initial" && !session.initialAttachCompleted && isPrimarySubscriber` (concurrent secondary `"initial"` viewers get `STREAM_FLAG_REPLAY` and never consume startup ownership) and records `(streamGeneration -> boundaryOffset)` in a bounded `pendingInitialAcks` map. `initialAttachCompleted` flips to `true` only after the browser's primary renderer finishes feeding the `STREAM_FLAG_INITIAL | STREAM_FLAG_REPLAY_END` boundary (and submitting any startup DA1/DSR replies) and invokes `ghostty.session.ack-initial` (`{ sessionId, streamGeneration, appliedOffset }`) with `appliedOffset >= boundaryOffset`. Once acknowledged, later `"initial"` requests downgrade safely to `STREAM_FLAG_REPLAY`. All modes finish with a deterministic 0-byte `STREAM_FLAG_REPLAY_END` boundary carrying `STREAM_FLAG_SESSION_ALIVE` (16) or `STREAM_FLAG_SESSION_EXITED` (32), natural exit and explicit `close()` flush `STREAM_FLAG_SESSION_EXITED` on output streams and `{ type: "exit" }` + automatic `subscription.closed` via `subscribeStatus`'s lifecycle Promise, and `reconcileStreamFrame(appliedOffset, frame)` deduplicates overlaps cleanly.
- **Wrapped-ring gap-free reconnect (`decideGapRecovery`)**: When Paseo transparently reconnects a long-running subscription using its original mounted input (`fromOffset: 0`) after the server replay ring (up to 2 MiB) has wrapped (`startOffset > 0`), the server rejects with `ERR_OFFSET_GAP:<ringStartOffset>`. On the client, `decideGapRecovery(appliedOffset, ringStartOffset, isReconstructing)` checks whether the live mounted renderer is already at `appliedOffset >= ringStartOffset` (`!isReconstructing`): if so, `triggerStreamRecovery` resumes seamlessly with `{ fromOffset: appliedOffset, mode: "continue" }` without calling `resetForReplay()`, preserving live scrollback/TUI state and avoiding false `historyGap` banners; genuine gaps (`appliedOffset < ringStartOffset` or mid-reconstruction) still perform a full reset and `mode: "reconstruct"`.
- **Exact output-processing reply scoping & single primary reply owner**: The server designates a single `primarySubscriberId` per PTY session, setting `STREAM_FLAG_PRIMARY_VIEWER` (64) only on that viewer's frames and sending an immediate 0-byte `STREAM_FLAG_PRIMARY_VIEWER` promotion control frame to the next active viewer when the primary detaches or overflows. On the client, `terminal-panel.tsx` computes `computeSuppressReplies(isReconstructing, isPrimaryViewer, isInitial)` (allowing startup replies when `isInitial && isPrimaryViewer`, suppressing historical reconstruction and secondary viewers). Inside `client/web.ts`, `ptyTransport.sendInput` scopes suppression strictly to synchronous emulator replies emitted while `processingOutputDepthRef > 0`, ensuring legitimate user keystrokes and pastes (even starting with `ESC ]` / `ESC P` / `ESC _`) are never dropped.
- **Isolated per-viewer overflow & honest byte-progress resync tracking**: Each output subscriber has a unified bounded queue (512 chunks / 2 MiB) and tracks its own `lastDeliveredOffset`. On overflow, the server detaches **only** that overflowing subscriber (promoting the next viewer if it was primary) and rejects its lifecycle Promise with `ERR_BACKPRESSURE_OVERFLOW:<lastDeliveredOffset>` without broadcasting a `sessionStatusSub` error. On the client, `createResyncTracker` records progress strictly when real payload bytes (`bytes.byteLength > 0`) are applied rather than when a gap resets the requested offset, preventing infinite retry loops under heavy output.

### UTF-8 chunk boundary safety & bundle budget

Each `PtyTransport` instance maintains a persistent `new TextDecoder("utf-8", { fatal: false })` decoding incoming payload bytes with `{ stream: true }`. `restty@0.3.0` embeds `libghostty-vt` WASM inline (zero runtime fetches); minified `clientBundle` is ~3.4 MiB, safely under Paseo's 32 MiB Relay cap (24 MiB CI ceiling).

## 3. Server PTY management (`node-pty` + isolated Python PTY fallback)

Paseo's built-in `paseo.terminals` client API does not expose raw output streams or `resize()`. `server/session-manager.ts` and `server/pty-adapter.ts` manage the full PTY lifecycle:

1. **Workspace directory resolution, synchronous disposal guard & strict startup readiness**: Resolves target cwd via `paseo.workspaces.ref(workspaceId).refresh()` (`workspaceDirectory ?? projectRootPath ?? os.homedir()`), checking `sessionManager.isDisposed` synchronously before/after every `await` and at the spawn/`waitReady()` boundary so plugin shutdown never leaks a late PTY. Before `createSessionRpc` resolves with `{ ..., ready: true }`, `createSessionReady()` verifies backend readiness and rejects **any** early exit (including exit code `0`) occurring before readiness settles.
2. **Dynamic binary `node-pty` loading & real `_writeQueue` accounting (`server/pty-adapter.ts`)**: Loads `node-pty` dynamically via CJS `require` / `createRequire` (`node:module`), spawns with `encoding: null` on POSIX for binary passthrough, accounts for real queued bytes defensively via `_writeStream._writeQueue` (falling back to `_socket.writableLength`) against a 256 KiB cap (`writeInputRpc` returns `{ ok, error }`), and calls `instance.destroy?.()` on teardown.
3. **Hardened isolated POSIX `python3` PTY fallback (`server/pty-adapter.ts`)**: Resolves `python3` strictly from trusted system paths (`/usr/bin/python3`, `/opt/homebrew/bin/python3`, `/usr/local/bin/python3`, `/bin/python3`), launches `python3 -I -S -u -c` with `cwd: "/"` and calls `os.chdir(target_cwd)` only inside the forked child. A single nonblocking `select.select` loop multiplexes bounded stdin (256 KiB), stdout (1 MiB), fd 3 resize commands (`TIOCSWINSZ`), and fd 3 `"CLOSE\n"` (graceful `SIGHUP` -> `SIGTERM` -> `SIGKILL`) / `"FORCE_CLOSE\n"` (fast `SIGTERM` -> `SIGKILL`) child process-group reaping with bounded 64 KiB / 250ms post-exit drain and immediate parent-EOF reaping. Node's last-resort watchdog waits past Python's full child-group escalation window.
4. **Double-buffered off-screen atomic handover, non-destructive capacity admission, and confirmed exit tracking (`server/session-manager.ts`, `client/terminal-panel.tsx`)**:
   - `createSessionRpc` supports `replaceSessionId` (+1 handover reservation counting `sessions.size + closingProcesses.size` against `maxSessions`). On the client, `<GhosttyTerminalPanel>` uses a two-slot double-buffered architecture (`activeSlot` + off-screen `stagingSlot`, each owning both a keyed `<GhosttyWebTerminalCanvas key={slotId} />` and a unified keyed `<SlotSessionSubscriber key={slotId} />` containing an independently keyed `<SlotStatusSubRunner key={statusSubNonce} />`) under a 10s deadline (`HANDOVER_TIMEOUT_MS`). During Restart or tmux Switch, the staging canvas initializes off-screen (`opacity: 0, pointerEvents: "none"`), drains buffered staging frames as soon as `onRendererReady` fires (aborting immediately if the 512 KiB staging buffer overflows before readiness), and promotes atomically only once **both** `output` and `status` subscriptions are `live` (`canCommit()` requires `isLive && isStatusLive && replayEndAlive && !sessionExited && !overflowed`) by flipping `role: "staging" -> "active"` on the same React keys (keeping the initialized `Restty` instance and both already-live subscriptions mounted with zero resubscription gap, zero blank flash, and zero leaked modes) before closing the previous PTY in the background. Any staging renderer error, output or status subscription error/close, exit, overflow, or timeout tears down only `stagingSlot`, keeping the working terminal 100% intact. On an active session with a healthy `live` output stream, status-only errors retry `<SlotStatusSubRunner>` independently (bounded by `MAX_CONSECUTIVE_STATUS_SUB_RETRIES = 5`) without interrupting output or user input. Explicit `close()` delivers ordered `STREAM_FLAG_SESSION_EXITED` on output streams and `{ type: "exit" }` + automatic `subscription.closed` on `sessionStatusSub`, and End Session is idempotent on already-absent sessions.
   - At capacity, `ensureCapacityForCreate` checks admission before evicting any session: if no eligible detached victim (`>= minDetachedEvictionAgeMs`, non-provisional) exists, it rejects immediately without closing anything; otherwise it closes a single selected victim and awaits its confirmed exit before re-checking capacity.
   - `disposeAll()` sets `disposed = true` synchronously on entry, keeps unexited processes tracked in `closingProcesses` until real `onExit` fires, and reports `{ closed, timedOut }` rather than dropping live processes at deadline.
5. **Verified `$N` `tmux` attachment, session-local ownership & serialized auto-attach (`server/pty-adapter.ts`, `index.server.ts`)**: Uses one `resolveTmuxBinary()` + control environment for `listTmuxSessions` (`#{session_id}\t#{session_name}\t#{session_windows}\t#{session_attached}`), `has-session`, explicit ID attachment (`tmux attach-session -t <id>`), and `tmuxAutoAttach`. `getTmuxSessionOption` queries strictly session-local options via `tmux show-options -qv -t $N @paseo_workspace_id` (no `-A`, no `-g`). Session names canonicalize `.` and `:` to `_` and share unified numeric suffix formatting/matching (`-2`, `-10`, ...). Per-workspace+socket async locks (`autoTmuxLocks`) serialize concurrent auto-attach lookups and creation, with single-retry duplicate-session recovery for external races, attaching verified matches strictly by `$N` ID and creating via create-only `tmux new-session` (never `-A`).

## 4. Zero-CDN local font discovery and loading

To eliminate `restty`'s default `cdn.jsdelivr.net` fetches and harden daemon host reads against symlink-swap races and memory spikes, `server/font-discovery.ts` implements:

1. **Host-only `customFontPath` & strict descriptor-relative `dirfd` traversal**: `listFontsRpc` accepts only `{ preferredFamily? }`; `customFontPath` comes strictly from `ghosttySettings`. Concurrent scans and custom-font inspections coalesce (`inFlightCustomInspections`) under bounded entry/duration caps and a shared helper-process concurrency semaphore (`MAX_CONCURRENT_FONT_HELPERS = 2`). Auto-discovered host fonts strictly require a descriptor-relative backend — Linux `/proc/self/fd/${dirFd}/${entry}` (`O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK`) or macOS isolated `python3 -I -S` POSIX `os.open(..., os.O_NOFOLLOW, dir_fd=...)` — returning `[]` rather than ever falling back to racy pathname traversal.
2. **Nonblocking single-fd validation**: Candidate and custom font files are opened with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (preventing FIFO hangs), verified via `fstat` (`isFile()`, size bounds), checked for valid font magic bytes (`00 01 00 00`, `OTTO`, `ttcf`, `true`, `typ1`), and registered with opaque IDs and revision hashes `(dev, ino, size, mtimeMs)`.
3. **Coalesced TOCTOU-verified reads, 48 MiB budget & ESRCH-gated PGID supervision (`ghostty.fonts.read`)**: Concurrent `readFontById(id, expectedRevision)` calls coalesce per `(id, revision)` (returning independent `.slice()` copies) under the shared helper semaphore and a 48 MiB aggregate in-flight byte budget, re-open strictly via the descriptor-relative reader, verify `fstat` identity pre- and post-read, and supervise POSIX helper process groups (`activeHelperGroups`) through full `SIGTERM -> SIGKILL` escalation. Timed-out or output-capped helpers await confirmed process-group death (`ESRCH`) **inside** their held semaphore slot before releasing it; if an unkillable group remains alive past cleanup deadline, its slot is permanently held (`stuckHelperSlots`) and further helper work fails fast once all slots are stuck.
4. **Client bounded cache, 2-worker fetch pool & serialized `setFonts()`**: The client fetches discovered fonts with bounded concurrency (`MAX_CONCURRENT_FONT_FETCHES = 2`), caches valid buffers in a bounded 32 MiB / 5-minute LRU cache keyed by `${host.id}\0${id}\0${revision}`, validates font magic headers before handing buffers to `restty`, and applies updates through a single-flight serialized `setFonts()` queue guarded by a monotonic generation counter. Both `text-shaper@0.1.28` and `restty@0.3.0` natively unpack `.ttc` collections alongside `.ttf` and `.otf`.

## 5. Deterministic renderer lifecycle, keyboard focus, and settings conflicts

- **Deterministic `autoInit: false` init (`client/web.ts`)**: Mounts `Restty` with `surface.autoInit: false`, subscribes to `pane.runtime.events.subscribe(...)`, and explicitly awaits `pane.runtime.lifecycle.init()`. If initialization throws or settles on backend `"none"`, the panel reports `status.rendererUnavailable` instead of proceeding with a blank canvas. Pending pre-connect output is capped at 512 KiB, and `terminal-panel.tsx` gates `<GhosttySessionSubscriber>` strictly on `rendererReady === true` (suspending subscriptions cleanly during **Reload GPU**).
- **Paseo `focus-scope` & Option-as-Meta**: The web container sets `data-testid="terminal-surface"` and `.xterm` while `restty` focuses its hidden IME `<textarea>`, ensuring terminal keys bypass Paseo's capture-phase workspace shortcuts. macOS Option-as-Meta is scoped strictly to the terminal IME target (never search inputs), sends `\x1b<key>` directly to the PTY input path, and consumes the DOM event only when accepted. `surface.shortcuts: false` and `defaultContextMenu: false` (`contextMenu: null`) keep pane/tab ownership in Paseo.
- **Field-level settings conflict detection (`client/settings-screen.tsx`)**: Tracks `dirtyFieldBases` per edited text field against the server value at edit start. Remote revision updates sync untouched fields cleanly while flagging inline conflicts (`settings.fieldConflict`) on fields modified on both sides, requiring explicit acknowledgement before overwriting and preserving drafts if `settings.reload()` fails.

## 6. Theme synchronization

- **`paseo` mode (default)**: `shared/themes.ts` (`buildPaseoGhosttyThemeText`) parses Paseo theme colors (`#rgb`, `#rrggbb`, `rgb(...)`, `rgba(...)`, CSS Color 4 percentages), computes relative luminance of `surface0` for light/dark classification, and emits a 16-color ANSI palette + cursor/selection/search config parsed by `parseGhosttyTheme()`.
- **`builtin` mode**: Loads a built-in Ghostty scheme via `getBuiltinTheme(settings.builtinTheme)` (default `"TokyoNight"`).
- **`custom` mode**: Parses user-supplied Ghostty theme config text with safe fallback to Paseo sync.

## 7. CI/CD and verification pipeline

Every push to `main`, pull request, and manual dispatch runs `.github/workflows/ci.yml` on `ubuntu-latest` with Node.js 22 (plus an optional `run_macos: true` dispatch job on `macos-latest`):

1. **Lockfile enforcement**: Fails if `package-lock.json` is absent and installs via `npm ci --ignore-scripts`.
2. **Strict declaration patch (`scripts/patch-restty-types.mjs --strict`)**: Idempotently patches `restty@0.3.0` (`dist/surface/panes/types.d.ts`) and `text-shaper` `.d.ts` files and verifies zero unpatched specifiers remain (also invoked by `paseo-plugin.json#build`).
3. **Strict typecheck**: `tsc --noEmit` with `"lib": ["ES2023"]` (no `"DOM"`).
4. **Hardened PNG & inline SVG validation (`scripts/verify-assets.mjs`)**: Exports `validatePngBuffer(buf, rules)` (tested directly by `tests/manifest.test.ts`), validates `IHDR` dimensions (`<= 16384`) and hard decoded byte cap (`<= 64 MiB`) before decompression, enforces raw ASCII-letter chunk type bytes and PNG critical-chunk bit-5 checks (rejecting unknown critical chunks), verifies IEEE CRC32 on every chunk, enforces strict `PLTE` rules and consecutive `IDAT` chunks, inflates `IDAT` with `{ maxOutputLength: expectedBytes + 1 }`, verifies every scanline filter byte is in `0..4` (non-interlaced + Adam7), unfilters (`None`/`Sub`/`Up`/`Average`/`Paeth`) and unpacks `1`/`2`/`4`/`8`-bit indexed PNG (`colorType === 3`) pixels across non-interlaced and Adam7 passes rejecting any index `>= paletteEntries`, checks icon/media geometry, and runs Paseo's `findSvgIconProblem` on `client/icon.ts`.
5. **Real Paseo compilation (`scripts/verify-paseo-plugin.mjs`)**: Invokes `@getpaseo/server`'s `compileDirectoryPlugin(targetDir, "0.18.2")`, smoke-evaluates `serverBundle`, enforces client bundle size (<24 MiB budget / 32 MiB Relay cap), audits DOM isolation outside `client/web.ts`, checks `package.json#private === true` and metadata parity, and enforces Paseo's `pluginOverviewPolicy` on `OVERVIEW.md` and `OVERVIEW.zh-CN.md`.
6. **Unit, integration & mounted React/DOM lifecycle tests (`vitest run`)**: Covers `shared/stream-frame`, contracts, themes, i18n, production `validatePngBuffer` negative fixtures (including indexed palette bounds across filtered & Adam7 PNGs), DOM isolation, strict descriptor-only Linux `/proc/self/fd` + macOS `dirfd` font security & read coalescing/budgeting, PTY isolation/backpressure, session-local `tmux` ownership & canonical naming, framed session streaming, and mounted `happy-dom` + `react-dom` client terminal/double-buffered handover/settings lifecycle tests.
7. **Clean production-only fixture, compiled `clientBundle` sandbox, real Paseo worker IPC smoke & hardened Chromium browser E2E**: Copies only `package.json#files` + `package.json` + `package-lock.json` into `/tmp/paseo-prod-fixture` (zero `devDependencies`), runs exact `paseo-plugin.json#build` commands, compiles the fixture via `compileDirectoryPlugin()`, evaluates the compiled `clientBundle` in a strict 9-module Paseo sandbox (asserting `"terminal"`, `"open-ghostty-terminal"`, `"settings"`, valid inline SVG icon, and clean disposal), verifies `@getpaseo/protocol` binary `Output`/`Event` frames + multi-viewer overflow isolation and overflow-triggered primary promotion, forks Paseo's actual `plugin-process.js` subprocess over Node `advanced` IPC (verifying pre-ack `mode: "initial"` retry + `ghostty.session.ack-initial` + post-ack downgrade, multi-viewer primary promotion, `GTF\x01` reconnect dedup, split UTF-8 `STREAM_FLAG_CATCHUP`, natural & shared-PTY explicit `close` `STREAM_FLAG_SESSION_EXITED` + automatic `ghostty.session.status` exit & `subscription.closed`, and graceful `shutdown`), and executes `scripts/verify-browser-e2e.mjs` in **real headless Chromium** over private anonymous `--remote-debugging-pipe` (fds 3/4, zero DevTools TCP port), with a per-run 256-bit `X-Bridge-Token` injected privately via CDP `Page.addScriptToEvaluateOnNewDocument` (verified via `crypto.timingSafeEqual`), strict RPC/subscription allowlists and 512 KiB body caps (self-tested for `403`/`413`), WebGL2 SwiftShader, and localhost-only DNS blocking external CDNs. Mounting the compiled production `clientBundle` and real `restty@0.3.0` WASM against the forked `plugin-process.js` worker verifies live daemon font transfer, `ack-initial`, real `restty` WASM Find (`1/1`) & composited WebGL2 pixel output (`>= 4` RGB colors), exact `<canvas>` & output subscription identity survival across handover rollback, and wrapped-ring (>2 MiB) Paseo reconnect continuity without emulator reset.
8. **Lockfile workflow (`.github/workflows/sync-lockfile.yml`)**: Regenerates `package-lock.json` and runs the entire CI verification suite — including the isolated `/tmp/paseo-prod-fixture` `--runtime-smoke` check — before committing.
