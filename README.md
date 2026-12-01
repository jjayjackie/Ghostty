# Ghostty Terminal for Paseo

<p align="center">
  <img src="assets/icon.png" alt="Ghostty Terminal icon" width="96" height="96" />
</p>

GPU-accelerated **Ghostty WASM** terminal workspace pane for [Paseo](https://paseo.sh) (`>= 0.18.0`), powered by [`restty`](https://github.com/wiedymi/restty) (`libghostty-vt` compiled to WebAssembly) with deterministic WebGPU/WebGL2 initialization, framed binary PTY streaming with byte-offset deduplication, and zero-CDN local font loading.

> 中文简介请参阅 [OVERVIEW.zh-CN.md](OVERVIEW.zh-CN.md)（支持完整的英文与简体中文界面）。

![Ghostty Terminal workspace pane in Paseo](assets/screenshot-main.png)

## Features

- **Ghostty `libghostty-vt` WASM engine (`restty@0.3.0`)**: Runs Ghostty's terminal state machine in WebAssembly with SIMD128 support and zero runtime network fetches.
- **Deterministic WebGPU and WebGL2 GPU rendering with automatic recovery**: Uses `surface.autoInit: false` with awaited `pane.runtime.lifecycle.init()`, event-driven backend reporting (`webgpu` / `webgl2` / explicit unavailable diagnostics), full-bleed 4-edge viewport sizing & bidirectional HiDPI DPR transitions, Paseo `<RetainedPanel display: none>` hide/restore pausing without `10x4` grid collapse, pane-scoped WebGPU/WebGL2 context-loss & stalled draw-loop watchdog auto-recovery (preserving the active PTY session), serialized font application, explicit **Reload GPU** reinitialization, programming ligatures, configurable font hinting, Kitty Graphics Protocol images, OSC 8 hyperlinks, and cursor-anchored IME composition.
- **Minimal edge-to-edge mode (default on)**: Hides the top status and action toolbar by default (`minimalMode: true`) so the Ghostty canvas fills 100% of the workspace panel edge to edge; toggle **Minimal Mode (Hide Top Toolbar)** off in **Settings > Plugins > Ghostty Terminal** or via Command Center actions (`Toggle Ghostty Minimal Mode`, `Toggle Paseo Terminal -> Ghostty`, `Ghostty Settings`, plus per-profile `Ghostty: <Profile>` launchers) even when both minimal mode is on and the workspace header button is hidden.
- **Paseo Terminal -> Ghostty launch switch, Terminal Profiles & multi-session tabs**: Reads live Paseo `Terminal profiles` (`Claude Limited`, `Codex Limited`, `Antigravity Limited`, etc.) directly from daemon configuration (`paseo.config.get()`), exposes a direct one-click workspace header **Ghostty** action button (`client.addHeaderButton` with `behavior.kind: "action"`, toggleable via `showHeaderLauncher`, avoiding upstream Paseo `0.18.2` duplicate menu overlays) plus sanitized Command Center profile launchers (`Ghostty: <Profile>`), an in-panel **Profiles** bar, live `ghostty.sessions.watch`-backed **Session Tabs** switching, automatic orphan PTY cleanup on fresh top-level Ghostty tab reopen (`GhosttyTabState.initialized` + `ghostty.sessions.cleanup-detached`, reaping 0-viewer abandoned sessions while preserving attached multi-viewer tabs and pending launches), and an opt-in **Launch Paseo Terminals in Ghostty** switch (`useGhosttyForPaseoTerminal`) powered by Paseo's official `terminal.create.before` daemon hook using a policy-safe 2-phase local IPC commit (activates only when a Paseo desktop/web renderer is connected, scoped strictly to interactive `source === "client"` shell or configured-profile launches with empty `input`, leaving `agent`, `script`, `worktree`, and `PASEO_GHOSTTY_BYPASS=1` CLI/SDK terminals untouched).
- **Out-of-the-box Powerline separators, Nerd Fonts icons, Color Emoji & Unicode Symbols (zero CDN)**: Bundles MIT-licensed `SymbolsNerdFont-Regular.ttf` (`ryanoasis/nerd-fonts@v3.4.0`, `server/bundled-nerd-symbols-font.ts`) alongside SIL OFL 1.1 `NotoEmoji[wght].ttf` (`google/fonts@v3.002`, served as `"Noto Color Emoji"` to trigger `restty@0.3.0`'s Canvas2D native Apple/Windows/Linux Color Emoji rendering even when macOS's 180 MiB `Apple Color Emoji.ttc` exceeds the 24 MiB font cap) and `NotoSansSymbols2-Regular.ttf` (`notofonts/noto-fonts@2021-11-02`, covering technical, clock, dingbat, and geometric symbols absent from `Apple Symbols.ttf`) in `server/bundled-emoji-symbols-fonts.ts` — all cryptographically verified and Brotli-compressed strictly in GitHub Actions via `.github/workflows/sync-nerd-symbols-font.yml` (adding 0 bytes to `clientBundle`) and streamed over binary `0x21` font RPC.
- **Whole-terminal WASM search**: Built-in find overlay (`Cmd+F` / `Ctrl+Shift+F`) backed directly by the Ghostty terminal buffer.
- **Zero-CDN local font discovery**: Discovers monospace (with token-boundary `NF`/`NFM`/`Powerline` detection and Nerd-patched preference), Nerd Font/symbol, CJK, and emoji fonts directly from the Paseo daemon host (including `.ttf`, `.otf`, and macOS `.ttc` collections) requiring a true descriptor-relative `dirfd` no-follow backend (`/proc/self/fd` on Linux or isolated `python3 -I -S` `os.open(..., dir_fd=...)` on macOS — never falling back to pathname scans), with `O_NOFOLLOW | O_NONBLOCK` checks, magic-header validation, post-read identity verification, coalesced font reads under a 48 MiB aggregate in-flight budget, helper concurrency slots bound to POSIX process groups across all exit paths (reaping surviving descendants inline and reclaiming quarantined slots automatically via a bounded `ESRCH` watcher), bounded client fetch concurrency (`2` workers), and revision-keyed bounded caching. `customFontPath` is read exclusively from host settings.
- **Framed binary PTY streaming (`GTF\x01`)**: Server-managed POSIX PTY sessions stream top-level `Uint8Array` frames carrying a 24-byte `GTF\x01` header (flags including `REPLAY`, `REPLAY_END`, `CATCHUP`, `SESSION_ALIVE`, `SESSION_EXITED`, `PRIMARY_VIEWER`, `INITIAL`, and `STARTUP_PROBE`, monotonic byte offset, stream generation, and payload length) with explicit `mode: "initial" | "reconstruct" | "continue"` subscriptions, idempotent `replyId`-deduplicated startup query delivery & `ghostty.session.ack-initial` confirmation (plus `STREAM_FLAG_STARTUP_PROBE` recovery when a secondary viewer is promoted before initial ack), exact output-processing reply scoping (never dropping user input/pastes), single primary reply-owning viewer designation with live promotion, wrapped-ring gap-free resume (`decideGapRecovery` continuing seamlessly from `appliedOffset` without resetting scrollback even during partial reconstruction or pending initial attach), ordered `SESSION_EXITED` delivery on natural exit and explicit shared-PTY close, isolated per-viewer overflow recovery, structured resize error reporting with desired-size retry, input backpressure feedback, double-buffered off-screen handover gated on live `output` + `status` subscriptions and a fresh server `ghostty.session.confirm-handover` round-trip + isolated active status-error retries under a 10s deadline, an acknowledged **End** button, and idle detached-session reclamation.
- **Hardened PTY backend**: Dynamically uses the daemon host's `node-pty` (`encoding: null` on POSIX, Unix `_writeStream._writeQueue` backpressure accounting) with an automatic isolated system `python3 -I -S` nonblocking PTY fallback (including control-driven `CLOSE` shutdown, bounded post-exit draining, and parent-EOF process-group reaping).
- **Optional `tmux` workflow**: Discover active `tmux` sessions on the daemon host (verified with `tmux has-session` and attached strictly by immutable `$N` `#{session_id}`) or auto-attach verified workspace-owned sessions using session-local `tmux show-options -qv` ownership checks, canonical `.`/`:` -> `_` session naming, unified numeric suffix matching (`-2`, `-10`, ...), and create-only `tmux new-session` (without `-A`) so foreign or untagged sessions are never hijacked or retagged.
- **Paseo theme sync, Ghostty themes & conflict-safe settings**: Sync automatically with Paseo's light/dark theme colors, pick from built-in Ghostty color schemes (TokyoNight, Catppuccin Mocha, Gruvbox Dark, Dracula, Nord, and more), or paste custom Ghostty theme syntax, with field-level remote conflict detection in settings.
- **Bilingual UI**: Native English (`en`) and Simplified Chinese (`zh-CN`) translations via Paseo's plugin i18n API.

## Installation

This repository is configured for **Git distribution** (`"private": true`, committed `package-lock.json`, and `paseo-plugin.json#build` running `npm ci --omit=dev --ignore-scripts` followed by `node scripts/patch-restty-types.mjs`).

Install directly from GitHub using the Paseo CLI:

```bash
paseo plugin install https://github.com/jjayjackie/paseo-ghostty-terminal
```

After installation:

1. Open any workspace in Paseo.
2. Click the **`+`** new-tab button in the workspace panel bar and choose **Ghostty Terminal**, or open the Command Center (`Cmd+K` / `Ctrl+K`) and run **Open Ghostty Terminal**.
3. Configure preferences in **Settings > Plugins > Ghostty Terminal**.

> **Note on npm publishing**: Because `package.json` sets `"private": true` and `paseo-plugin.json#build` executes `npm ci --omit=dev --ignore-scripts`, this package is intentionally guarded against accidental un-shrinkwrapped npm publishing. If you fork and publish to npm instead of Git, follow Paseo's publishing guide: set `"private": false`, remove the Git-only `npm ci` command from `paseo-plugin.json#build` (keeping `["node", "scripts/patch-restty-types.mjs"]`), and generate `npm-shrinkwrap.json` (`npm install --package-lock-only --ignore-scripts && npm shrinkwrap`).

![Ghostty Terminal settings screen in Paseo](assets/screenshot-settings.png)

## Settings guide

All settings are stored at `host` scope (`ghostty_terminal_settings`) on your Paseo daemon. Concurrent edits from another client are detected per field with inline conflict prompts rather than silently overwritten:

| Setting | Type / Values | Default | Description |
| --- | --- | --- | --- |
| `renderer` | `"auto"` \| `"webgpu"` \| `"webgl2"` | `"auto"` | GPU backend selection (`auto` prefers WebGPU, falls back to WebGL2). Applies on new tabs or **Reload GPU**. |
| `themeMode` | `"paseo"` \| `"builtin"` \| `"custom"` | `"paseo"` | Sync with Paseo's active theme, use a built-in Ghostty scheme, or apply custom Ghostty theme text. |
| `builtinTheme` | `string` | `"TokyoNight"` | Built-in Ghostty color scheme used when `themeMode` is `"builtin"`. |
| `customThemeText` | `string` (max 16 KiB) | `""` | Custom Ghostty palette syntax (`background = ...`, `palette = 0=...`) used when `themeMode` is `"custom"`. |
| `fontFamily` | `string` | `"JetBrains Mono"` | Preferred monospace font family matched against daemon host fonts. |
| `fontSize` | `integer` (`8`–`36`) | `14` | Terminal font size in pixels. |
| `customFontPath` | `string` | `""` | Optional absolute path to a local `.ttf`, `.otf`, or `.ttc` font file on the daemon host (host settings only). |
| `ligatures` | `boolean` | `true` | Enable programming ligatures in the GPU text shaper. |
| `fontHinting` | `boolean` | `false` | Enable font hinting for glyph rasterization. |
| `scrollbackMb` | `integer` (`1`–`100`) | `10` | Client-side Ghostty scrollback buffer cap in megabytes. Applies on new tabs or **Reload GPU**. |
| `defaultShell` | `string` | `""` | Shell binary path override (empty defaults to `$SHELL` / daemon login shell). |
| `tmuxAutoAttach` | `boolean` | `false` | Automatically attach to or create a collision-resistant workspace-scoped `tmux` session (migrating legacy sessions if present). |
| `tmuxSessionPrefix` | `string` | `"paseo"` | Session name prefix when `tmuxAutoAttach` is enabled. |
| `macOptionIsMeta` | `boolean` | `true` | Send `Esc` Meta sequences for macOS Option+Key directly to the active PTY. |
| `showResizeOverlay` | `boolean` | `true` | Show column/row overlay briefly while resizing the terminal pane. Applies on new tabs or **Reload GPU**. |
| `useGhosttyForPaseoTerminal` | `boolean` | `false` | Launch Paseo's built-in `Terminal`, `Cmd+Shift+T`/`Ctrl+Shift+T`, and `Terminal profiles` dropdown (`source === "client"`) inside Ghostty Terminal when a Paseo desktop/web renderer is connected. Agent, script, worktree, and `PASEO_GHOSTTY_BYPASS=1` CLI/SDK terminals are never intercepted. |
| `showHeaderLauncher` | `boolean` | `true` | Show the one-click Ghostty Terminal action button in each workspace header. |
| `minimalMode` | `boolean` | `true` | Hide the top status and action toolbar for a clean, edge-to-edge Ghostty terminal canvas (default on). Turn off to display the renderer badge, grid dimensions, theme indicator, Profiles, `tmux`, and session action buttons. |

## Keyboard shortcut behavior

Paseo listens for keyboard shortcuts in the window capture phase and routes keys according to its active focus scope:

- **Terminal focus scope**: The Ghostty web host marks its container with `data-testid="terminal-surface"` and focuses `restty`'s hidden IME `<textarea>`. This ensures terminal keys such as `Escape`, `Shift+?`, `Space`, `Enter`, `Cmd+Z`, and `Ctrl+*` reach your shell rather than triggering Paseo workspace or agent shortcuts.
- **macOS Option as Meta**: Scoped strictly to the terminal's IME target (ignoring the search overlay) and routed directly to the PTY input RPC, consuming the DOM event only when accepted.
- **Built-in Ghostty search**: Press `Cmd+F` (macOS) or `Ctrl+Shift+F` (Linux/Windows) while focused in the pane to search scrollback and viewport text.
- **Paseo tab ownership**: `restty`'s internal split-pane shortcuts and default context menu are disabled (`surface.shortcuts: false`, `defaultContextMenu: false`, `contextMenu: null`) so Paseo owns tab creation and workspace layout cleanly.
- **Host-owned shortcuts**: Global Paseo Desktop / Electron bindings (`Cmd+K`, `Cmd+W`, `Cmd+T`, `Cmd+Shift+T`, `Cmd+1`–`Cmd+9`, `Cmd+R`) remain controlled by Paseo.
- **Built-in terminal coexistence & optional Ghostty takeover**: By default (`useGhosttyForPaseoTerminal: false`), Ghostty Terminal registers as an additional workspace panel without altering Paseo's built-in `Ctrl+Shift+T` / `Cmd+Shift+T` xterm panel. When **Launch Paseo Terminals in Ghostty** (`useGhosttyForPaseoTerminal`) is enabled in plugin settings or the in-panel **Profiles** bar, interactive client terminal launches (`source === "client"`, including `Ctrl+Shift+T` / `Cmd+Shift+T` and Paseo's `Terminal profiles` menu) seamlessly open in Ghostty Terminal via Paseo's official `terminal.create.before` hook while keeping agent, script, and worktree terminals untouched.

## Architecture overview

The plugin compiles into two strict Paseo runtime bundles (`index.client.tsx` and `index.server.ts`) sharing typed contracts and binary stream framing in `shared/`:

- **`client/`**: React Native / React Native Web workspace panel (`client/terminal-panel.tsx`), field-conflict-safe settings UI (`client/settings-screen.tsx`), inline SVG icon (`client/icon.ts`), client i18n helper (`client/i18n.ts`), and strictly isolated DOM/WebGPU bridge (`client/web.ts`) gated behind `Platform.OS === "web"`.
- **`server/`**: Dynamic `node-pty` / hardened isolated `python3` PTY adapter & `tmux` integration (`server/pty-adapter.ts`), offset-indexed `GTF\x01` framed session & detach-lease manager (`server/session-manager.ts`), canonical `O_NONBLOCK` fd-validated local font discovery with multi-fallback ordering (`server/font-discovery.ts`), and server-only Brotli-compressed bundled fonts (`server/bundled-nerd-symbols-font.ts` for MIT `Symbols Nerd Font` and `server/bundled-emoji-symbols-fonts.ts` for SIL OFL 1.1 `Noto Emoji` + `Noto Sans Symbols 2`).
- **`shared/`**: Runtime-neutral Zod RPC/subscription/settings contracts (`shared/contracts.ts`), 24-byte `GTF\x01` binary frame encoder/decoder & byte-offset reconciler (`shared/stream-frame.ts`), Paseo-to-Ghostty theme generator (`shared/themes.ts`), and `en`/`zh-CN` translation resources (`shared/i18n.ts`).

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full technical deep dive.

## CI/CD verification workflow

All compilation, typechecking, asset validation, and tests execute in GitHub Actions (`.github/workflows/ci.yml`) on `ubuntu-latest` for every `push` to `main`, `pull_request`, and `workflow_dispatch`, plus `macos-latest` automatically on pull requests touching macOS-relevant paths (`detect-macos-changes` covering `server/pty-adapter.ts`, `server/font-discovery.ts`, verification scripts, `tests/server.test.ts`, and `.github/workflows/ci.yml`) or on-demand via `run_macos: true`:

1. **Lockfile enforcement**: Requires committed `package-lock.json` and installs with `npm ci --ignore-scripts`.
2. `node scripts/patch-restty-types.mjs --strict`: Applies and strictly verifies idempotent declaration import fixes for upstream `restty` and `text-shaper` `.d.ts` files (also invoked by `paseo-plugin.json#build`).
3. `npm run typecheck`: Runs `tsc --noEmit` with Paseo's strict no-DOM `tsconfig.json`.
4. `npm run verify:assets`: Validates `IHDR` dimensions and hard 64 MiB decoded byte cap before decompression, enforces strict raw ASCII-letter chunk type bytes and PNG critical-chunk bit-5 rules (rejecting unknown critical chunks alongside IEEE CRC32, `PLTE`, and consecutive `IDAT` checks), runs bounded `zlib.inflateSync` (`maxOutputLength`), scanline filter byte (`0..4`) checks, and full indexed PNG (`colorType === 3`) scanline unfiltering + MSB-first pixel palette bounds validation across non-interlaced and Adam7 passes, validates dimensions/aspect ratios, and checks `client/icon.ts` against Paseo's `findSvgIconProblem`. Its exported `validatePngBuffer` is also tested directly by `tests/manifest.test.ts`.
5. `npm run verify:paseo`: Compiles the repository with `@getpaseo/server`'s real `compileDirectoryPlugin(cwd, "0.18.2")`, smoke-evaluates `serverBundle` with `evaluateBundle()`, enforces client bundle size under Paseo's 32 MiB Relay cap, audits DOM isolation outside `client/web.ts`, and validates `OVERVIEW.md` and `OVERVIEW.zh-CN.md` against Paseo's overview policy.
6. `npm test`: Runs the Vitest unit, integration, and mounted React/DOM (`happy-dom` + `react-dom`) client lifecycle test suite (`tests/`).
7. **Clean production-only fixture, compiled `clientBundle` sandbox, real Paseo worker IPC smoke & real Chromium + Paseo `0.18.2` WS browser E2E**: Builds an isolated `/tmp/paseo-prod-fixture` containing only `package.json#files` + `package.json` + `package-lock.json` (zero `devDependencies`), runs the exact `paseo-plugin.json#build` commands (`npm ci --omit=dev --ignore-scripts` and `node scripts/patch-restty-types.mjs --strict`), compiles `/tmp/paseo-prod-fixture` via `compileDirectoryPlugin()`, evaluates the compiled `clientBundle` in a strict 9-module Paseo sandbox (verifying direct `behavior.kind: "action"` header buttons, sanitized Command Center profile launchers `^[a-z][a-z0-9-]*$`, `launchEventsSub` auto-open, and full cleanup), verifies `@getpaseo/protocol` binary `Output`/`Event` frames + multi-viewer overflow isolation and overflow-triggered primary promotion, forks Paseo's actual `plugin-process.js` worker subprocess over Node `advanced` IPC (verifying `ghostty.profiles.list`, `ghostty.launcher.patch-settings`, `ghostty.launch.claim`/`ack`, `ghostty.sessions.cleanup-detached`, `ghostty.sessions.watch`, `ghostty.fonts.list`/`read` for `"Symbols Nerd Font"`, `"Noto Color Emoji"`, and `"Noto Sans Symbols 2"`, `replyId` write dedup, structured `resize` results, unacked `STREAM_FLAG_STARTUP_PROBE` secondary promotion, pre-ack `mode: "initial"` retry + `ghostty.session.confirm-handover` + `ghostty.session.ack-initial` + post-ack downgrade, `GTF\x01` reconnect dedup, split UTF-8 `STREAM_FLAG_CATCHUP`, natural & shared-PTY explicit `close` `STREAM_FLAG_SESSION_EXITED` + automatic `ghostty.session.status` exit & `subscription.closed`, and graceful `shutdown`), and runs `scripts/verify-browser-e2e.mjs` in **real headless Chromium** over private anonymous `--remote-debugging-pipe` (fds 3/4, zero DevTools TCP port, per-run 256-bit `localCredential` token injected via CDP, WS `hello.rejected` `4001`, disallowed RPC `access_denied`, `>512 KiB` WS `1009`, WebGL2 SwiftShader, localhost-only DNS blocking all external CDNs) mounting the compiled production `clientBundle` and real `restty@0.3.0` WASM inside Paseo `0.18.2`'s real `PluginRpcProvider`, `PluginTranslationProvider`, `PluginClientStateProvider`, and `DaemonClient` (real binary `0x20`/`0x21` WebSocket frames) against the forked `plugin-process.js` worker to verify:
   - **Step A**: Default **Minimal Mode** (`minimalMode: true` hides the top toolbar so `<canvas>` fills 100% of the viewport edge-to-edge from `top <= 2` to `bottom = viewportHeight`), live daemon font loading over binary `0x21` WS frames, `ack-initial`, `navigator.maxTouchPoints = 1` 4-edge full-bleed geometry, bidirectional `1x -> 2x -> 1x -> 2x` DPR backing scaling, themed right/bottom edge pixel sampling (not `#000`), and real `restty` keyboard-shortcut WASM Find (`1/1`) + composited WebGL2 pixel output.
   - **Step A2**: Exact `requestId`-correlated binary `0x21` WS delivery (zero CDN) of `"Symbols Nerd Font"` (`2,440,316` B), Emoji (`"Noto Color Emoji"` `1,982,596` B bundled / host `NotoColorEmoji`), and `"Noto Sans Symbols 2"` (`656,828` B), rendering ALL 13 individual codepoints (`U+E0B6`, `U+E0B4`, `U+E0B0`, `U+E0B2`, `U+F09B`, `U+E725`, `U+F024B`, `U+1F916` 🤖, `U+1F525` 🔥, `U+1F4CA` 📊, `U+23F3` ⏳, `U+2728` ✨, `U+23F1` ⏱) on separate known rows verified via WASM Find (`1/1`) and pairwise distinct non-blank/non-tofu glyph band bitmaps across all 78 pairs.
   - **Step A3**: Live reactive toggle to `minimalMode: false` (preserving exact `<canvas>` & PTY identity), verifying the top toolbar renders cleanly above the full-bleed canvas and all narrow desktop split (`540x800`) toolbar buttons remain unclipped and clickable.
   - **Step B**: Exact `<canvas>` & output subscription identity survival across failed handover rollback.
   - **Step C**: Wrapped-ring (>2 MiB) real server-side WS disconnect -> `DaemonClient` reconnect & `OwnedSubscriptions.restore()` continuity without emulator reset.
   - **Step C2 / C3 / C4**: Paseo `<RetainedPanel display: none>` hide -> background output -> visible restore (0 collapsed `<=10x4` resizes), `webglcontextlost` automatic GPU recovery on the same PTY, and WebGPU adapter probe + stalled WebGL2 draw-loop watchdog auto-recovery on the same PTY.
   - **Step D**: Clean `DaemonClient`, Chromium pipe, and `plugin-process.js` shutdown (`exit code 0`).

Maintenance workflows (manual `workflow_dispatch`, never running toolchains locally):
- **Sync Lockfile** (`.github/workflows/sync-lockfile.yml`): Regenerates `package-lock.json` and runs the entire CI verification suite — including the isolated `/tmp/paseo-prod-fixture` `--runtime-smoke` and real Chromium E2E checks — before committing.
- **Sync Bundled Fonts** (`.github/workflows/sync-nerd-symbols-font.yml`): Least-privilege two-job workflow (`prepare-and-verify` with `contents: read` + minimal `publish` job with `contents: write` verifying artifact SHA-256 digests of all 3 generated files, all GitHub Actions pinned to 40-char commit SHAs) that stream-caps (`4 MiB`) and cryptographically verifies (exact byte length, git blob SHA-1, SHA-256, and TrueType `00 01 00 00` magic) MIT `SymbolsNerdFont-Regular.ttf` (`ryanoasis/nerd-fonts@v3.4.0`), SIL OFL 1.1 `NotoEmoji[wght].ttf` (`google/fonts@v3.002`), and SIL OFL 1.1 `NotoSansSymbols2-Regular.ttf` (`notofonts/noto-fonts@2021-11-02`) plus their upstream licenses, Brotli-compresses (`quality=11`) into `server/bundled-nerd-symbols-font.ts` and `server/bundled-emoji-symbols-fonts.ts`, writes `THIRD_PARTY_LICENSES.md` (included in `package.json#files`), and runs the full CI + Chromium E2E suite before committing.

## Requirements & limitations

- **Paseo version**: `>= 0.18.0`
- **Client**: Desktop or web host supporting WebGPU or WebGL2. Mobile clients (iOS / Android) show a fallback notice.
- **Daemon**: macOS or Linux POSIX host (native Windows ConPTY is not currently supported).

## License

MIT License. See [LICENSE](LICENSE).
