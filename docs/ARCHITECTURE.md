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
| `4..7` | 4 B | `uint32` BE | `flags`: `STREAM_FLAG_REPLAY = 1`, `STREAM_FLAG_REPLAY_END = 2`, `STREAM_FLAG_GAP_RESET = 4`, `STREAM_FLAG_CATCHUP = 8` |
| `8..15` | 8 B | `float64` BE | `offset`: monotonic safe-integer byte offset of payload start |
| `16..19` | 4 B | `uint32` BE | `streamGeneration`: monotonic subscription generation |
| `20..23` | 4 B | `uint32` BE | `payloadLength`: exact length of raw PTY payload (`frame.byteLength - 24`) |
| `24..end` | `N` B | bytes | Raw PTY output payload |

```mermaid
flowchart LR
  subgraph Client["Paseo Client (Web / Electron)"]
    Panel["client/terminal-panel.tsx (reconcileStreamFrame)"]
    Web["client/web.ts (Restty autoInit:false + libghostty-vt)"]
    Decoder["Streaming TextDecoder (utf-8)"]
  end

  subgraph Protocol["Paseo Plugin Transport"]
    BinOut["Subscription: ghostty.session.output (fromOffset -> GTF\\x01 Uint8Array)"]
    StatusSub["Subscription: ghostty.session.status (JSON)"]
    CtrlRpc["RPC: create(ready) / get / list / write(ok,error) / resize / close"]
    FontRpc["RPC: fonts.list (JSON) + fonts.read (top-level Uint8Array)"]
  end

  subgraph Server["Paseo Daemon (index.server.ts)"]
    SessMgr["server/session-manager.ts (offset replay + isolated overflow)"]
    PtyAdp["server/pty-adapter.ts (node-pty / isolated python3 + tmux)"]
    Fonts["server/font-discovery.ts (O_NONBLOCK fd + opaque ID registry)"]
  end

  Web -->|"sendInput / resize"| CtrlRpc --> SessMgr
  SessMgr --> PtyAdp
  SessMgr -->|"GTF\\x01 framed binary chunks"| BinOut --> Panel --> Decoder -->|"feedFrame(isReplay)"| Web
  SessMgr -->|"connected / exit / error"| StatusSub --> Panel
  Panel -->|"load local fonts"| FontRpc --> Fonts
  Panel -->|"list / verify tmux sessions"| PtyAdp
```

### Deduplication, deterministic replay boundaries, and isolated overflow recovery

- **Transparent reconnect deduplication**: `ReplayRingBuffer` in `server/session-manager.ts` tracks monotonic `startOffset` and `endOffset`. On fresh reconstruction (`fromOffset === 0`), buffered frames carry `STREAM_FLAG_REPLAY`; on continuing catch-up (`fromOffset > 0`), unseen buffered frames carry `STREAM_FLAG_CATCHUP` (`8`). Both finish immediately with a 0-byte `STREAM_FLAG_REPLAY_END` boundary marker before live frames (`flags: 0`). On the client, `reconcileStreamFrame(appliedOffset, frame)` silently drops duplicate prefixes or slices partial overlaps so transparent Paseo reconnects never duplicate output.
- **Synchronous replay reply suppression**: In `client/web.ts`, `feedFrame(payload, { isReplay, isCatchup, isReplayEnd })` sets a synchronous `applyingReplayChunk` guard strictly around historical `isReplay` reconstruction chunks (zero heuristic timers), while allowing live terminal query replies on `isCatchup` unseen continuation bytes and live frames.
- **Isolated per-viewer overflow recovery**: Each output subscriber has a unified bounded queue (512 chunks / 2 MiB) and tracks its own `lastDeliveredOffset`. On overflow, the server detaches **only** that overflowing subscriber and rejects its lifecycle Promise with `ERR_BACKPRESSURE_OVERFLOW:<lastDeliveredOffset>` without broadcasting a `sessionStatusSub` error or disturbing healthy viewers. Recovery keys include `subNonce` and reset retry counts upon byte progress, resuming seamlessly at `appliedOffsetRef.current` unless the server reports a confirmed `ERR_OFFSET_GAP:<startOffset>`.

### UTF-8 chunk boundary safety & bundle budget

Each `PtyTransport` instance maintains a persistent `new TextDecoder("utf-8", { fatal: false })` decoding incoming payload bytes with `{ stream: true }`. `restty@0.3.0` embeds `libghostty-vt` WASM inline (zero runtime fetches); minified `clientBundle` is ~3.4 MiB, safely under Paseo's 32 MiB Relay cap (24 MiB CI ceiling).

## 3. Server PTY management (`node-pty` + isolated Python PTY fallback)

Paseo's built-in `paseo.terminals` client API does not expose raw output streams or `resize()`. `server/session-manager.ts` and `server/pty-adapter.ts` manage the full PTY lifecycle:

1. **Workspace directory resolution & startup readiness**: Resolves target cwd via `paseo.workspaces.ref(workspaceId).refresh()` (`workspaceDirectory ?? projectRootPath ?? os.homedir()`). Before `createSessionRpc` resolves with `{ ..., ready: true }`, the server verifies startup readiness (including `tmux has-session -t <target>` before attaching and checking for immediate child exit/exec failures) so failed spawns reject cleanly without disrupting an existing terminal.
2. **Dynamic binary `node-pty` loading & real `_writeQueue` accounting (`server/pty-adapter.ts`)**: Loads `node-pty` dynamically via CJS `require` / `createRequire` (`node:module`), spawns with `encoding: null` on POSIX for binary passthrough, accounts for real queued bytes defensively via `_writeStream._writeQueue` (falling back to `_socket.writableLength`) against a 256 KiB cap (`writeInputRpc` returns `{ ok, error }`), and calls `instance.destroy?.()` on teardown.
3. **Hardened isolated POSIX `python3` PTY fallback (`server/pty-adapter.ts`)**: Resolves `python3` strictly from trusted system paths (`/usr/bin/python3`, `/opt/homebrew/bin/python3`, `/usr/local/bin/python3`, `/bin/python3`), launches `python3 -I -S -u -c` with `cwd: "/"` and calls `os.chdir(target_cwd)` only inside the forked child. A single nonblocking `select.select` loop multiplexes bounded stdin (256 KiB), stdout (1 MiB), fd 3 resize commands (`TIOCSWINSZ`), and fd 3 `"CLOSE\n"` (graceful `SIGHUP` -> `SIGTERM` -> `SIGKILL`) / `"FORCE_CLOSE\n"` (fast `SIGTERM` -> `SIGKILL`) child process-group reaping with bounded 64 KiB / 250ms post-exit drain and immediate parent-EOF reaping. Node's last-resort watchdog waits past Python's full child-group escalation window.
4. **Staged atomic handover, protected idle reclamation, and confirmed exit tracking (`server/session-manager.ts`, `client/terminal-panel.tsx`)**:
   - `createSessionRpc` supports `replaceSessionId` (+1 handover reservation counting `sessions.size + closingProcesses.size` against `maxSessions`). On the client, a separate `<ProvisionalSessionSubscriber>` stages frames in memory while leaving the working terminal untouched; handover commits atomically only once `ready: true`, `status === "live"`, and `STREAM_FLAG_REPLAY_END` arrive, and End Session is idempotent on already-absent sessions.
   - At capacity, after evicting exited sessions, `createSession` reclaims only detached idle sessions older than `minDetachedEvictionAgeMs` (default 30s) so recently detached or provisional sessions are protected.
   - `disposeAll()` keeps unexited processes tracked in `closingProcesses` until real `onExit` fires and reports `{ closed, timedOut }` rather than dropping live processes at deadline.
5. **Unified `tmux` integration & verified legacy adoption (`server/pty-adapter.ts`, `index.server.ts`)**: Uses one `resolveTmuxBinary()` + control environment for `listTmuxSessions` (`#{session_id}\t#{session_name}\t#{session_windows}\t#{session_attached}`), `has-session`, explicit ID attachment (`tmux attach-session -t <id>`), and `tmuxAutoAttach`. Auto-attached sessions are tagged with `@paseo_workspace_id <workspaceId>`, and legacy unhashed session names are adopted only when their `@paseo_workspace_id` option matches the exact `workspaceId`.

## 4. Zero-CDN local font discovery and loading

To eliminate `restty`'s default `cdn.jsdelivr.net` fetches and harden daemon host reads, `server/font-discovery.ts` implements:

1. **Host-only `customFontPath` & bounded streaming scan**: `listFontsRpc` accepts only `{ preferredFamily? }`; `customFontPath` comes strictly from `ghosttySettings`. Concurrent scans coalesce with a 15s TTL cache, streaming enumeration via `fs.opendir()` (bounded entry & duration caps), step-by-step canonical root containment, and symlink-directory skipping.
2. **Nonblocking single-fd validation**: Candidate and custom font files are opened with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (preventing FIFO hangs), verified via `handle.stat()` (`isFile()`, size bounds), checked for valid font magic bytes (`00 01 00 00`, `OTTO`, `ttcf`, `true`, `typ1`), and registered with opaque IDs and revision hashes `(dev, ino, size, mtimeMs)`.
3. **Pre- and post-read TOCTOU verification (`ghostty.fonts.read`)**: Re-opens the canonical path with `O_NOFOLLOW | O_NONBLOCK`, checks identity + optional `revision` before reading, reads strictly up to `size`, re-verifies `handle.stat()` identity after reading, validates magic headers, and returns top-level `Uint8Array` bytes.
4. **Client bounded cache & serialized `setFonts()`**: The client caches valid font buffers in a bounded 32 MiB / 5-minute LRU cache keyed by `${host.id}\0${id}\0${revision}`, validates font magic headers before handing buffers to `restty`, and applies updates through a single-flight serialized `setFonts()` queue guarded by a monotonic generation counter. Both `text-shaper@0.1.28` and `restty@0.3.0` natively unpack `.ttc` collections alongside `.ttf` and `.otf`.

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
4. **Hardened PNG & inline SVG validation (`scripts/verify-assets.mjs`)**: Validates `IHDR` dimensions (`<= 16384`) and hard decoded byte cap (`<= 64 MiB`) before decompression, verifies IEEE CRC32 on every chunk, enforces strict `PLTE` rules and consecutive `IDAT` chunks, inflates `IDAT` with `{ maxOutputLength: expectedBytes + 1 }`, verifies every scanline filter byte is in `0..4` (non-interlaced + Adam7), checks icon/media geometry, and runs Paseo's `findSvgIconProblem` on `client/icon.ts`.
5. **Real Paseo compilation (`scripts/verify-paseo-plugin.mjs`)**: Invokes `@getpaseo/server`'s `compileDirectoryPlugin(targetDir, "0.18.2")`, smoke-evaluates `serverBundle`, enforces client bundle size (<24 MiB budget / 32 MiB Relay cap), audits DOM isolation outside `client/web.ts`, checks `package.json#private === true` and metadata parity, and enforces Paseo's `pluginOverviewPolicy` on `OVERVIEW.md` and `OVERVIEW.zh-CN.md`.
6. **Unit & integration tests (`vitest run`)**: Covers `shared/stream-frame`, contracts, themes, i18n, PNG negative tests, DOM isolation, font security, PTY isolation/backpressure, and framed session streaming.
7. **Clean production-only fixture & real Paseo worker IPC / binary-frame smoke**: Copies only `package.json#files` + `package.json` + `package-lock.json` into `/tmp/paseo-prod-fixture` (zero `devDependencies`), runs exact `paseo-plugin.json#build` commands, compiles the fixture via `compileDirectoryPlugin()`, verifies `@getpaseo/protocol` binary `Output`/`Event` frames + multi-viewer overflow isolation, and forks Paseo's actual `plugin-process.js` subprocess over Node `advanced` IPC to exercise `initialize`, `invoke`, `subscribe`/`unsubscribe`, `GTF\x01` reconnect deduplication, split multi-byte UTF-8 `STREAM_FLAG_CATCHUP` catch-up, idempotent `close`, and graceful `shutdown` (`exit code 0`).
8. **Lockfile workflow (`.github/workflows/sync-lockfile.yml`)**: Regenerates `package-lock.json` and runs the entire CI verification suite — including the isolated `/tmp/paseo-prod-fixture` `--runtime-smoke` check — before committing.
