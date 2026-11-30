# Architecture

This document details the runtime architecture, Paseo SDK boundaries, binary streaming protocol, PTY management, font pipeline, keyboard focus integration, and CI verification design of **Ghostty Terminal for Paseo** (`ghostty-terminal`).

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

Because `tsconfig.json` intentionally omits `"DOM"` from `compilerOptions.lib` (matching Paseo's official plugin scaffold), all browser DOM access and `restty` mounting are isolated inside `client/web.ts` with minimal ambient DOM type declarations. `client/terminal-panel.tsx` gates the web surface behind `Platform.OS === "web"` and renders a clean React Native fallback notice on iOS and Android, while `client/settings-screen.tsx` implements the draft-preserving host-scoped settings UI using Paseo's native settings primitives.

## 2. Binary `Uint8Array` streaming and byte-offset resume

Paseo's wire protocol (`@getpaseo/protocol`) supports binary streaming frames (`PluginFrameOpcode`: `0x20` Event, `0x21` Output, `0x22` Input) under one strict invariant: **a `Uint8Array` may only appear as the entire top-level payload**, never nested inside a JSON object or array (`assertPluginWireValue` throws `TypeError` for nested byte arrays).

To maximize terminal throughput while keeping control messages strongly typed, the plugin separates binary streams from JSON RPCs in `shared/contracts.ts`:

```mermaid
flowchart LR
  subgraph Client["Paseo Client (Web / Electron)"]
    Panel["client/terminal-panel.tsx"]
    Web["client/web.ts (Restty + libghostty-vt WASM)"]
    Decoder["Streaming TextDecoder (utf-8)"]
  end

  subgraph Protocol["Paseo Plugin Transport"]
    BinOut["Subscription: ghostty.session.output (fromOffset -> top-level Uint8Array)"]
    StatusSub["Subscription: ghostty.session.status (JSON)"]
    CtrlRpc["RPC: create / get / list / write / resize / close"]
    FontRpc["RPC: fonts.list (JSON) + fonts.read (top-level Uint8Array)"]
  end

  subgraph Server["Paseo Daemon (index.server.ts)"]
    SessMgr["server/session-manager.ts (offset replay + detach lease)"]
    PtyAdp["server/pty-adapter.ts (node-pty / isolated python3 + tmux)"]
    Fonts["server/font-discovery.ts (canonical fd + opaque ID registry)"]
  end

  Web -->|"sendInput / resize"| CtrlRpc --> SessMgr
  SessMgr --> PtyAdp
  SessMgr -->|"binary PTY chunks + offset replay"| BinOut --> Decoder -->|"callbacks.onData"| Web
  SessMgr -->|"connected / exit / error"| StatusSub --> Panel
  Panel -->|"load local fonts"| FontRpc --> Fonts
  Panel -->|"list tmux sessions"| PtyAdp
```

### Monotonic byte-offset resume and explicit overflow recovery

- `ReplayRingBuffer` in `server/session-manager.ts` tracks monotonic `totalBytes` (`endOffset`) and `startOffset = endOffset - bufferedBytes`.
- `ghostty.session.output` accepts `{ sessionId, fromOffset }` so reconnecting clients resume from their exact `receivedOffset` without duplicating scrollback.
- If `fromOffset` falls outside `[startOffset, endOffset]`, the subscription rejects with `ERR_OFFSET_GAP:<startOffset>`. If a slow subscriber overflows its unified chunk/byte queue, the server terminates that subscriber with `ERR_BACKPRESSURE_OVERFLOW:<endOffset>` (and emits a matching status error) instead of silently dropping terminal escape sequences.
- Upon receiving either recovery error (`parseStreamRecoveryError()`), the client clears and resets the emulator (`resetForReplay()` with terminal replies suppressed during replay so historical queries never leak back to the live shell) and resubscribes cleanly from `nextOffset`.

### UTF-8 chunk boundary safety

PTY byte reads can split multi-byte UTF-8 sequences (such as CJK characters, Nerd Font glyphs, or emoji) across consecutive frames. Each client `PtyTransport` instance maintains a persistent `new TextDecoder("utf-8", { fatal: false })` and decodes every incoming `Uint8Array` frame with `{ stream: true }` before forwarding strings to `restty`'s `callbacks.onData()`.

### Bundle size & Relay frame limits

`restty@0.3.0` embeds Ghostty's `libghostty-vt` WebAssembly module directly inside its ESM bundle (zero `fetch()` calls, zero `.wasm` loader dependency). After Paseo's esbuild bundling and minification (`charset: "ascii"`), `clientBundle` is approximately 3.4 MiB, comfortably below Paseo's 32 MiB Relay WebSocket message cap (and 100 MiB direct cap). CI enforces a hard 24 MiB safety ceiling in `scripts/verify-paseo-plugin.mjs`.

## 3. Server PTY management (`node-pty` + isolated Python PTY fallback)

Paseo's built-in `paseo.terminals` client API exposes `write`, `sendKeys`, `capture`, and `kill`, but does **not** expose a live raw output stream or `resize()`. Therefore, `server/session-manager.ts` and `server/pty-adapter.ts` manage the plugin's PTY session lifecycle:

1. **Workspace directory resolution**: Resolves the target working directory via `await paseo.workspaces.ref(workspaceId).refresh()`, reading `ws?.workspaceDirectory ?? ws?.projectRootPath ?? os.homedir()` and validating that the directory exists on disk.
2. **Dynamic binary `node-pty` loading (`server/pty-adapter.ts`)**: Paseo's server bundler uses esbuild without a `.node` binary loader, so static `import "node-pty"` fails compilation. `server/pty-adapter.ts` resolves `node-pty` dynamically at runtime via CJS `require` / `createRequire` (`node:module`) and spawns with `encoding: null` on POSIX so raw binary bytes pass through without premature UTF-8 replacement.
3. **Hardened isolated POSIX `python3` PTY fallback (`server/pty-adapter.ts`)**: If `node-pty` cannot be resolved or fails to spawn, the adapter resolves `python3` strictly from trusted system paths (`/usr/bin/python3`, `/opt/homebrew/bin/python3`, `/usr/local/bin/python3`, `/bin/python3`) and spawns `python3 -I -S -u -c` (isolated mode + no `site`) with `cwd: "/"`, passing the target workspace directory via `argv` and calling `os.chdir()` only inside the forked child. Inside the bridge, a single nonblocking `select.select` loop multiplexes stdin input (bounded 256 KiB queue), PTY master output, and fd 3 `TIOCSWINSZ` resize messages, and reaps the child process group (`SIGHUP` -> `SIGTERM` -> `SIGKILL`) immediately when parent stdin and control fd reach EOF.
4. **Input backpressure propagation**: `writeInputRpc` returns `{ ok, error }`, surfacing queue saturation or closed-session errors cleanly to the client UI.
5. **Atomic handover, detach-grace lease, and confirmed shutdown (`server/session-manager.ts`)**:
   - `createSessionRpc` accepts `replaceSessionId` to reserve `+1` temporary capacity at `maxSessions`, letting the client spawn a replacement shell (for Restart or `tmux` switch) before closing the old session.
   - Alive sessions with zero output subscribers start a bounded detach-grace timer (cancelled immediately on reattach) so closed tabs cannot exhaust session capacity permanently.
   - `closingProcesses` tracks terminating PTYs until `onExit` fires, escalating `SIGHUP` -> `SIGTERM` -> `SIGKILL` cleanly across both `close()` and `disposeAll()`.
6. **Unified `tmux` integration (`server/pty-adapter.ts`)**: Uses the same `resolveTmuxBinary()` and clean socket environment for both `ghostty.tmux.list` (`#{session_id}\t#{session_name}\t#{session_windows}\t#{session_attached}`) and session creation. Explicit selection attaches via `tmux attach-session -t <id>`, while `tmuxAutoAttach` uses collision-resistant SHA-256-suffixed workspace names (`tmux new-session -A -s ...`).

## 4. Zero-CDN local font discovery and loading

Because `restty` renders text with a GPU glyph atlas via `text-shaper@0.1.28`, it cannot rely on browser CSS font stacks. Leaving `terminal.fonts` unset causes `restty` to fetch more than ten font files from `cdn.jsdelivr.net`, which breaks offline environments and violates Paseo Registry transparency expectations.

Instead, `server/font-discovery.ts` implements a hardened local font pipeline:

1. **Host-only `customFontPath` & scan coalescing (`ghostty.fonts.list`)**: `listFontsRpc` accepts only `{ preferredFamily? }`; `customFontPath` is read exclusively from host settings (`ghosttySettings`). Concurrent directory scans are coalesced with a short TTL cache, bounded entry/duration caps, canonical root `realpath` containment, and symlink-directory skipping.
2. **Open-once fd validation & magic headers**: Candidate fonts are opened with `O_RDONLY | O_NOFOLLOW`, verified via `fstat()` (`isFile()`, size bounds), and inspected on the same file descriptor for valid font magic bytes (`00 01 00 00`, `OTTO`, `ttcf`, `true`, `typ1`). Each accepted font is registered under an opaque ID and a revision hash derived from `(dev, ino, size, mtimeMs)`.
3. **TOCTOU-resistant reads (`ghostty.fonts.read`)**: Opens the registered canonical path with `O_NOFOLLOW`, verifies `(dev, ino, size, mtimeMs)` and optional `revision` on the open descriptor, reads strictly up to `size`, re-verifies font magic headers, and returns raw bytes as a top-level `Uint8Array`.
4. **Client bounded revision cache & TrueType Collection (`.ttc`) support**: The client caches fetched font buffers in a bounded LRU cache keyed by `${host.id}:${font.id}:${font.revision}` guarded by a monotonic request generation counter. `text-shaper@0.1.28` + `restty@0.3.0` natively unpack `.ttc` collections (`Menlo.ttc`, `PingFang.ttc`, `Apple Color Emoji.ttc`) alongside `.ttf` and `.otf` files.

## 5. Paseo `focus-scope` keyboard integration and renderer lifecycle

Paseo attaches a global capture-phase listener (`window.addEventListener("keydown", ..., true)`) and classifies the active target in `focus-scope.ts`:

- Targets inside `[data-testid="terminal-surface"]` or `.xterm` resolve to focus scope `"terminal"`.
- `<input>`, `<textarea>`, and `contentEditable` elements resolve to `"editable"`.
- Plain `<canvas>` or `<div>` elements resolve to `"other"`, where Paseo intercepts `Escape`, `Shift+?`, `Space`, `Enter`, `Cmd+Z`, `Mod+/`, and non-mac `Ctrl+*`.

In `client/web.ts`:

- The Ghostty host container sets `data-testid="terminal-surface"` and `.xterm`, and `restty` keeps focus in its hidden IME `<textarea>`.
- `surface.shortcuts: false` and `defaultContextMenu: false` (`contextMenu: null`) keep tab/pane management cleanly owned by Paseo.
- macOS Option-as-Meta is scoped strictly to the terminal IME target (ignoring the search overlay), sends `\x1b<key>` directly to the PTY input path, and calls `preventDefault()`/`stopPropagation()` only when accepted.
- Construction-time GPU settings (`renderer`, `scrollbackMb`, `showResizeOverlay`) are never hot-swapped via destructive `setRenderer()` calls mid-session; users can apply changes on new tabs or explicitly click **Reload GPU**, which remounts `GhosttyWebTerminalCanvas` cleanly and replays from the server buffer. If GPU initialization fails or settles on `"none"`, the panel surfaces an explicit diagnostic banner instead of a blank surface.

## 6. Theme synchronization

`restty`'s `GhosttyTheme` uses numeric 0–255 `{ r, g, b, a? }` color objects rather than CSS hex strings, and provides `parseGhosttyTheme(text)` for standard Ghostty theme config syntax.

- **`paseo` mode (default)**: `shared/themes.ts` exposes `buildPaseoGhosttyThemeText(theme.colors)`. It parses Paseo's surface, foreground, accent, and status colors (`#rgb`, `#rrggbb`, `rgb(...)`, `rgba(...)`, CSS Color 4 percentages), computes the relative luminance of `surface0` to classify light vs. dark surfaces, and emits a high-contrast 16-color ANSI palette plus cursor, selection, and search highlight entries in Ghostty config syntax. `client/web.ts` converts that text with `parseGhosttyTheme()` and applies it via `restty.applyTheme()`.
- **`builtin` mode**: Loads a built-in scheme via `getBuiltinTheme(settings.builtinTheme)` (default `"TokyoNight"`).
- **`custom` mode**: Parses user-provided Ghostty config text directly via `parseGhosttyTheme(settings.customThemeText)`, falling back safely to the Paseo-synced theme if invalid or empty.

## 7. CI/CD and verification pipeline

Every push to `main`, pull request, and manual dispatch runs `.github/workflows/ci.yml` on `ubuntu-latest` with Node.js 22 (plus an optional `run_macos: true` dispatch job on `macos-latest`):

1. **Lockfile enforcement**: Fails immediately if `package-lock.json` is absent and installs via `npm ci --ignore-scripts`.
2. **Strict declaration import patch (`scripts/patch-restty-types.mjs --strict`)**: Idempotently fixes the broken relative `../runtime/core/api` declaration import in `restty@0.3.0` (`dist/surface/panes/types.d.ts`), strips relative `.ts`/`.tsx` extensions in `restty` and `text-shaper` `.d.ts` files, and asserts zero remaining unpatched specifiers (also invoked by `paseo-plugin.json#build`).
3. **Strict typecheck**: `tsc --noEmit` with `"lib": ["ES2023"]` (no `"DOM"`).
4. **Full PNG & inline SVG validation (`scripts/verify-assets.mjs`)**: Walks every PNG chunk (`IHDR` -> `IDAT` -> `IEND`), validates IEEE CRC32 on every chunk, inflates concatenated `IDAT` via `zlib.inflateSync` to verify exact scanline byte length, verifies square icon (`256..1024`) and widescreen screenshot (`>= 1024`, ratio `1.4..1.9`) dimensions, and validates `client/icon.ts` against `@getpaseo/plugin`'s `findSvgIconProblem`.
5. **Real Paseo compilation (`scripts/verify-paseo-plugin.mjs`)**: Invokes `@getpaseo/server`'s `compileDirectoryPlugin(targetDir, "0.18.2")`, smoke-evaluates `serverBundle` via `evaluateBundle()`, enforces client bundle size below the 24 MiB budget (32 MiB Relay cap), audits `client/` for zero raw DOM globals outside `client/web.ts` and zero `node:*` imports, checks `paseo-plugin.json` / `package.json` metadata parity (`private: true`), and enforces Paseo's `pluginOverviewPolicy` on `OVERVIEW.md` and `OVERVIEW.zh-CN.md`.
6. **Tests (`vitest run`)**: Exercises contracts, theme luminance/palette generation, i18n parity, PNG integrity, DOM isolation, font security/fd binding, PTY fallback/backpressure, and offset-based streaming.
7. **Clean production-only fixture compile & live binary PTY smoke**: Copies only `package.json#files` + `package.json` + `package-lock.json` into `/tmp/paseo-prod-fixture` (zero `devDependencies`), runs `npm ci --omit=dev --ignore-scripts` and `node scripts/patch-restty-types.mjs --strict`, compiles `/tmp/paseo-prod-fixture` with `compileDirectoryPlugin()`, evaluates the compiled `serverBundle`, and executes a real end-to-end `/bin/sh` binary `Uint8Array` PTY round-trip via `--runtime-smoke`.
8. **Lockfile workflow (`.github/workflows/sync-lockfile.yml`)**: On-demand `workflow_dispatch` job that regenerates `package-lock.json`, runs the full verification & test suite (`npm ci --ignore-scripts`, `patch-restty-types.mjs --strict`, `typecheck`, `verify:assets`, `verify:paseo`, `test`), and only commits if every check passes.
