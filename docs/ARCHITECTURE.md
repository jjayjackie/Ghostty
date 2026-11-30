# Architecture

This document details the runtime architecture, Paseo SDK boundaries, binary framing protocol, PTY management, font pipeline, keyboard focus integration, and CI verification design of **Ghostty Terminal for Paseo** (`ghostty-terminal`).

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
- `shared/` must remain strictly runtime-neutral (only `@getpaseo/plugin` shared contracts and `zod`). Translation resources live as plain objects in `shared/i18n.ts` and are wrapped with `defineTranslations` inside `client/`.

Because `tsconfig.json` intentionally omits `"DOM"` from `compilerOptions.lib` (matching Paseo's official plugin scaffold), all browser DOM access and `restty` mounting are isolated inside `client/web.ts` with minimal ambient DOM type declarations. `client/terminal-panel.tsx` gates the web surface behind `Platform.OS === "web"` and renders a clean React Native fallback notice on iOS and Android, while `client/settings-screen.tsx` implements the host-scoped settings UI using Paseo's native settings primitives.

## 2. Zero-copy `Uint8Array` binary frame streaming

Paseo's wire protocol (`@getpaseo/protocol`) supports zero-copy binary frames (`PluginFrameOpcode`: `0x20` Event, `0x21` Output, `0x22` Input) under one strict invariant: **a `Uint8Array` may only appear as the entire top-level payload**, never nested inside a JSON object or array (`assertPluginWireValue` throws `TypeError` for nested byte arrays).

To maximize terminal throughput while keeping control messages strongly typed, the plugin separates binary streams from JSON RPCs in `shared/contracts.ts`:

```mermaid
flowchart LR
  subgraph Client["Paseo Client (Web / Electron)"]
    Panel["client/terminal-panel.tsx"]
    Web["client/web.ts (Restty + libghostty-vt WASM)"]
    Decoder["Streaming TextDecoder (utf-8)"]
  end

  subgraph Protocol["Paseo Plugin Transport"]
    BinOut["Subscription: ghostty.session.output (top-level Uint8Array)"]
    StatusSub["Subscription: ghostty.session.status (JSON)"]
    CtrlRpc["RPC: create / get / list / write / resize / close"]
    FontRpc["RPC: fonts.list (JSON) + fonts.read (top-level Uint8Array)"]
  end

  subgraph Server["Paseo Daemon (index.server.ts)"]
    SessMgr["server/session-manager.ts (sessions + replay buffer)"]
    PtyAdp["server/pty-adapter.ts (node-pty / python3 + tmux)"]
    Fonts["server/font-discovery.ts (opaque ID registry)"]
  end

  Web -->|"sendInput / resize"| CtrlRpc --> SessMgr
  SessMgr --> PtyAdp
  SessMgr -->|"raw PTY chunks + replay"| BinOut --> Decoder -->|"callbacks.onData"| Web
  SessMgr -->|"connected / exit / error"| StatusSub --> Panel
  Panel -->|"load local fonts"| FontRpc --> Fonts
  Panel -->|"list tmux sessions"| PtyAdp
```

### UTF-8 chunk boundary safety

PTY byte reads can split multi-byte UTF-8 sequences (such as CJK characters, Nerd Font glyphs, or emoji) across consecutive frames. Each client `PtyTransport` instance maintains a persistent `new TextDecoder("utf-8", { fatal: false })` and decodes every incoming `Uint8Array` frame with `{ stream: true }` before forwarding strings to `restty`'s `callbacks.onData()`.

### Bundle size & Relay frame limits

`restty@0.3.0` embeds Ghostty's `libghostty-vt` WebAssembly module directly inside its ESM bundle (zero `fetch()` calls, zero `.wasm` loader dependency). After Paseo's esbuild bundling and minification (`charset: "ascii"`), `clientBundle` is approximately 4.4–5.0 MiB, comfortably below Paseo's 32 MiB Relay WebSocket message cap (and 100 MiB direct cap). CI enforces a hard 24 MiB safety ceiling in `scripts/verify-paseo-plugin.mjs`.

## 3. Server PTY management (`node-pty` + Python PTY fallback)

Paseo's built-in `paseo.terminals` client API exposes `write`, `sendKeys`, `capture`, and `kill`, but does **not** expose a live raw output stream or `resize()`. Therefore, `server/session-manager.ts` and `server/pty-adapter.ts` manage the plugin's PTY session lifecycle:

1. **Workspace directory resolution**: Resolves the target working directory via `await paseo.workspaces.ref(workspaceId).refresh()`, reading `ws?.workspaceDirectory ?? ws?.projectRootPath ?? os.homedir()` and validating that the directory exists on disk.
2. **Dynamic `node-pty` loading (`server/pty-adapter.ts`)**: Paseo's server bundler uses esbuild without a `.node` binary loader, so a static `import "node-pty"` would fail compilation. Instead, `server/pty-adapter.ts` loads `node-pty` dynamically at runtime via CJS `require` / `createRequire` (`node:module`), resolving the preinstalled `node-pty` shipped alongside `@getpaseo/server` on the daemon host.
3. **Automatic POSIX `python3` PTY fallback (`server/pty-adapter.ts`)**: If `node-pty` cannot be resolved or fails to spawn (for example, mismatched ABI or missing `spawn-helper` permissions), the adapter automatically spawns a self-contained `python3` PTY bridge using Python's standard `pty`, `os`, `fcntl`, `termios`, and `select` modules, with an out-of-band resize channel (`TIOCSWINSZ`).
4. **Replay ring buffer (`server/session-manager.ts`)**: Each session maintains a bounded `ReplayRingBuffer` so reopening or switching tabs with `replay: true` immediately repaints recent terminal output before streaming live bytes, with per-subscriber backpressure isolation and exited-session TTL garbage collection.
5. **Cleanup and `tmux` integration (`server/session-manager.ts` + `server/pty-adapter.ts`)**: Sessions are terminated cleanly (`SIGHUP` with `SIGTERM` escalation) on `ghostty.session.close` and during plugin cleanup (`PluginCleanup`). When `tmux` is installed on the host, `server/pty-adapter.ts` exposes `listTmuxSessions` via `execCommand("tmux", ["list-sessions", ...])` and supports workspace-scoped session attachment (`tmux new-session -A -s <name>`).

## 4. Zero-CDN local font discovery and loading

Because `restty` renders text with a GPU glyph atlas via `text-shaper@0.1.28`, it cannot rely on browser CSS font stacks. Leaving `terminal.fonts` unset causes `restty` to fetch more than ten font files from `cdn.jsdelivr.net`, which breaks offline environments and violates Paseo Registry transparency expectations.

Instead, `server/font-discovery.ts` implements a two-step local font pipeline:

1. **`ghostty.fonts.list`**: Scans standard host font directories (macOS: `~/Library/Fonts`, `/Library/Fonts`, `/System/Library/Fonts`, `/System/Library/Fonts/Supplemental`; Linux: `~/.local/share/fonts`, `/usr/local/share/fonts`, `/usr/share/fonts`) plus an optional user-configured `customFontPath`. It selects ranked candidates across four roles (`primary` monospace, `symbol` / Nerd Fonts, `cjk`, and `emoji`) and registers each discovered file under an opaque server-generated ID.
2. **`ghostty.fonts.read`**: Accepts only an opaque `id` from the server's validated registry (never an arbitrary filesystem path from the client) and returns the raw font bytes as a top-level `Uint8Array` binary RPC output.
3. **TrueType Collection (`.ttc`) support**: Both `text-shaper@0.1.28` and `restty@0.3.0` natively unpack `.ttc` collections via `Font.collection(buffer)` before falling back to `Font.loadAsync(buffer)`, so macOS system fonts such as `Menlo.ttc`, `PingFang.ttc`, `Apple Color Emoji.ttc`, `SFMono-Regular.otf`, and user-installed Nerd Fonts load cleanly as `{ data: Uint8Array }` entries in `terminal.fonts`.

## 5. Paseo `focus-scope` keyboard integration

Paseo attaches a global capture-phase listener (`window.addEventListener("keydown", ..., true)`) and classifies the active target in `focus-scope.ts`:

- Targets inside `[data-testid="terminal-surface"]` or `.xterm` resolve to focus scope `"terminal"`.
- `<input>`, `<textarea>`, and `contentEditable` elements resolve to `"editable"`.
- Plain `<canvas>` or `<div>` elements resolve to `"other"`, where Paseo intercepts `Escape`, `Shift+?`, `Space`, `Enter`, `Cmd+Z`, `Mod+/`, and non-mac `Ctrl+*`.

In `client/web.ts`, the Ghostty host container sets `data-testid="terminal-surface"`, and `restty` keeps focus in its hidden IME `<textarea>`. Together, these ensure interactive terminal keys (`Escape` in Vim, `Ctrl+C`, `Ctrl+R`, `Shift+?`, IME composition) flow directly to the PTY, while `surface.shortcuts: false` prevents `restty` from fighting Paseo's own tab/pane shortcuts (`Cmd+K`, `Cmd+W`, `Cmd+T`, `Cmd+1..9`).

## 6. Theme synchronization

`restty`'s `GhosttyTheme` uses numeric 0–255 `{ r, g, b, a? }` color objects rather than CSS hex strings, and provides `parseGhosttyTheme(text)` for standard Ghostty theme config syntax.

- **`paseo` mode (default)**: `shared/themes.ts` exposes `buildPaseoGhosttyThemeText(theme.colors)`. It parses Paseo's `surface0`, `surface1`, `surface2`, `foreground`, `foregroundMuted`, `accent`, `accentForeground`, `statusSuccess`, `statusWarning`, and `statusDanger` values (`#rgb`, `#rrggbb`, `rgb(...)`, `rgba(...)`), computes the relative luminance of `surface0` to classify light vs. dark surfaces, and emits a high-contrast 16-color ANSI palette plus cursor, selection, and search highlight entries in Ghostty config syntax. `client/web.ts` converts that text with `parseGhosttyTheme()` and applies it via `restty.applyTheme()`.
- **`builtin` mode**: Loads a built-in scheme via `getBuiltinTheme(settings.builtinTheme)` (with curated options exported from `shared/themes.ts`).
- **`custom` mode**: Parses user-provided Ghostty config text directly via `parseGhosttyTheme(settings.customThemeText)`, falling back safely to the Paseo-synced theme if invalid or empty.

## 7. CI/CD and verification pipeline

Every push and pull request runs `.github/workflows/ci.yml` across `ubuntu-latest` and `macos-latest` on Node.js 22:

1. **Declaration import patch (`scripts/patch-restty-types.mjs`)**: Idempotently fixes the broken relative `../runtime/core/api` declaration import in `restty@0.3.0` (`dist/surface/panes/types.d.ts`) and strips relative `.ts` extensions in `restty` / `text-shaper` `.d.ts` files so Paseo's declaration-aware `compileDirectoryPlugin` resolves them cleanly (also invoked by `paseo-plugin.json#build`).
2. **Strict typecheck**: `tsc --noEmit` with `"lib": ["ES2023"]` (no `"DOM"`).
3. **Asset validation (`scripts/verify-assets.mjs`)**: Checks PNG magic bytes and IHDR dimensions for `assets/icon.png` (square `256..1024`), PNG/JPEG/WebP dimensions and widescreen aspect ratio (`1.4..1.9`, width `>= 1024`) for every `manifest.media` file, and validates `client/icon.ts` against `@getpaseo/plugin`'s `findSvgIconProblem`.
4. **Real Paseo compilation (`scripts/verify-paseo-plugin.mjs`)**: Invokes `@getpaseo/server`'s `compileDirectoryPlugin(process.cwd(), "0.18.2")`, smoke-evaluates `serverBundle` via `evaluateBundle()`, verifies client bundle size is well below the 32 MiB Relay cap, audits `client/` for zero raw DOM globals outside `client/web.ts` and zero `node:*` imports, checks `paseo-plugin.json` / `package.json` metadata parity, and enforces Paseo's `pluginOverviewPolicy` on `OVERVIEW.md` and `OVERVIEW.zh-CN.md`.
5. **Tests (`vitest run`)**: Exercises theme luminance/palette generation, font discovery/opaque-ID enforcement, PTY session management, and contract schemas across Linux and macOS.
6. **Lockfile workflow (`.github/workflows/sync-lockfile.yml`)**: On-demand `workflow_dispatch` job that runs `npm install --package-lock-only --ignore-scripts` and commits a synchronized `package-lock.json` required by Paseo's Git plugin `build` steps (`["npm", "ci", "--omit=dev", "--ignore-scripts"]` followed by `["node", "scripts/patch-restty-types.mjs"]`).
