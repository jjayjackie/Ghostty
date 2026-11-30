# Ghostty Terminal for Paseo

<p align="center">
  <img src="assets/icon.png" alt="Ghostty Terminal icon" width="96" height="96" />
</p>

GPU-accelerated **Ghostty WASM** terminal workspace pane for [Paseo](https://paseo.sh) (`>= 0.18.0`), powered by [`restty`](https://github.com/wiedymi/restty) (`libghostty-vt` compiled to WebAssembly) with WebGPU/WebGL2 rendering, binary PTY streaming with byte-offset resume, and zero-CDN local font loading.

> 中文简介请参阅 [OVERVIEW.zh-CN.md](OVERVIEW.zh-CN.md)（支持完整的英文与简体中文界面）。

![Ghostty Terminal workspace pane in Paseo](assets/screenshot-main.png)

## Features

- **Ghostty `libghostty-vt` WASM engine (`restty@0.3.0`)**: Runs Ghostty's terminal state machine in WebAssembly with SIMD128 support and zero runtime network fetches.
- **WebGPU and WebGL2 GPU rendering**: Uses WebGPU when available and falls back automatically to WebGL2, with explicit **Reload GPU** reinitialization, renderer/font diagnostics, programming ligatures, configurable font hinting, Kitty Graphics Protocol images, OSC 8 hyperlinks, and cursor-anchored IME composition.
- **Whole-terminal WASM search**: Built-in find overlay (`Cmd+F` / `Ctrl+Shift+F`) backed directly by the Ghostty terminal buffer.
- **Zero-CDN local font discovery**: Discovers monospace, Nerd Font/symbol, CJK, and emoji fonts directly from the Paseo daemon host (including `.ttf`, `.otf`, and macOS `.ttc` collections) with canonical root containment, `O_NOFOLLOW` descriptor checks, magic-header validation, and revision-keyed bounded caching. `customFontPath` is read exclusively from host settings.
- **Binary PTY streaming with byte-offset resume**: Server-managed POSIX PTY sessions stream raw `Uint8Array` frames with monotonic byte offsets (`fromOffset`), explicit gap/overflow recovery, input backpressure feedback, atomic session handover on restart/`tmux` switch, an explicit **End** button, and detach-grace session cleanup.
- **Hardened PTY backend**: Dynamically uses the daemon host's `node-pty` (`encoding: null` on POSIX) with an automatic isolated system `python3 -I -S` nonblocking PTY fallback (including parent-EOF process-group cleanup).
- **Optional `tmux` workflow**: Discover active `tmux` sessions on the daemon host (attaching by stable `#{session_id}`) or auto-attach collision-resistant workspace-scoped sessions.
- **Paseo theme sync & Ghostty themes**: Sync automatically with Paseo's light/dark theme colors, pick from built-in Ghostty color schemes (TokyoNight, Catppuccin Mocha, Gruvbox Dark, Dracula, Nord, and more), or paste custom Ghostty theme syntax.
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

All settings are stored at `host` scope (`ghostty_terminal_settings`) on your Paseo daemon:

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
| `tmuxAutoAttach` | `boolean` | `false` | Automatically attach to or create a collision-resistant workspace-scoped `tmux` session on new terminal tabs. |
| `tmuxSessionPrefix` | `string` | `"paseo"` | Session name prefix when `tmuxAutoAttach` is enabled. |
| `macOptionIsMeta` | `boolean` | `true` | Send `Esc` Meta sequences for macOS Option+Key directly to the active PTY. |
| `showResizeOverlay` | `boolean` | `true` | Show column/row overlay briefly while resizing the terminal pane. Applies on new tabs or **Reload GPU**. |

## Keyboard shortcut behavior

Paseo listens for keyboard shortcuts in the window capture phase and routes keys according to its active focus scope:

- **Terminal focus scope**: The Ghostty web host marks its container with `data-testid="terminal-surface"` and focuses `restty`'s hidden IME `<textarea>`. This ensures terminal keys such as `Escape`, `Shift+?`, `Space`, `Enter`, `Cmd+Z`, and `Ctrl+*` reach your shell rather than triggering Paseo workspace or agent shortcuts.
- **macOS Option as Meta**: Scoped strictly to the terminal's IME target (ignoring the search overlay) and routed directly to the PTY input RPC, consuming the DOM event only when accepted.
- **Built-in Ghostty search**: Press `Cmd+F` (macOS) or `Ctrl+Shift+F` (Linux/Windows) while focused in the pane to search scrollback and viewport text.
- **Paseo tab ownership**: `restty`'s internal split-pane shortcuts and default context menu are disabled (`surface.shortcuts: false`, `defaultContextMenu: false`) so Paseo owns tab creation and workspace layout cleanly.
- **Host-owned shortcuts**: Global Paseo Desktop / Electron bindings (`Cmd+K`, `Cmd+W`, `Cmd+T`, `Cmd+Shift+T`, `Cmd+1`–`Cmd+9`, `Cmd+R`) remain controlled by Paseo.
- **Built-in terminal coexistence**: This plugin adds a **Ghostty Terminal** workspace panel without overriding Paseo's built-in `Ctrl+Shift+T` xterm panel.

## Architecture overview

The plugin compiles into two strict Paseo runtime bundles (`index.client.tsx` and `index.server.ts`) sharing typed contracts in `shared/contracts.ts`:

- **`client/`**: React Native / React Native Web workspace panel (`client/terminal-panel.tsx`), draft-preserving settings UI (`client/settings-screen.tsx`), inline SVG icon (`client/icon.ts`), client i18n helper (`client/i18n.ts`), and strictly isolated DOM/WebGPU bridge (`client/web.ts`) gated behind `Platform.OS === "web"`.
- **`server/`**: Dynamic `node-pty` / hardened isolated `python3` PTY adapter & `tmux` integration (`server/pty-adapter.ts`), offset-indexed session lifecycle & detach-grace manager (`server/session-manager.ts`), and canonical fd-validated local font discovery (`server/font-discovery.ts`).
- **`shared/`**: Runtime-neutral Zod RPC/subscription/settings contracts & stream recovery helpers (`shared/contracts.ts`), Paseo-to-Ghostty theme generator (`shared/themes.ts`), and `en`/`zh-CN` translation resources (`shared/i18n.ts`).

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full technical deep dive.

## CI/CD verification workflow

All compilation, typechecking, asset validation, and tests execute in GitHub Actions (`.github/workflows/ci.yml`) on `ubuntu-latest` for every `push` to `main`, `pull_request`, and `workflow_dispatch` (with an optional `run_macos: true` dispatch input for on-demand `macos-latest` verification):

1. **Lockfile enforcement**: Requires committed `package-lock.json` and installs with `npm ci --ignore-scripts`.
2. `node scripts/patch-restty-types.mjs --strict`: Applies and strictly verifies idempotent declaration import fixes for upstream `restty` and `text-shaper` `.d.ts` files (also invoked by `paseo-plugin.json#build`).
3. `npm run typecheck`: Runs `tsc --noEmit` with Paseo's strict no-DOM `tsconfig.json`.
4. `npm run verify:assets`: Performs full PNG chunk walking, IEEE CRC32 validation on every chunk, `zlib.inflateSync` scanline verification, aspect/dimension checks, and Paseo's inline SVG validator (`findSvgIconProblem`) on `client/icon.ts`.
5. `npm run verify:paseo`: Compiles the repository with `@getpaseo/server`'s real `compileDirectoryPlugin(cwd, "0.18.2")`, smoke-evaluates `serverBundle` with `evaluateBundle()`, enforces client bundle size under Paseo's 32 MiB Relay cap, audits DOM isolation outside `client/web.ts`, and validates `OVERVIEW.md` and `OVERVIEW.zh-CN.md` against Paseo's overview policy.
6. `npm test`: Runs the Vitest unit and integration test suite (`tests/`).
7. **Clean production-only fixture & live binary PTY smoke**: Builds an isolated `/tmp/paseo-prod-fixture` containing only `package.json#files` + lockfile (zero `devDependencies`), runs the exact `paseo-plugin.json#build` commands (`npm ci --omit=dev --ignore-scripts` and `node scripts/patch-restty-types.mjs --strict`), compiles the fixture via `compileDirectoryPlugin()`, evaluates the compiled `serverBundle`, and executes a real end-to-end `/bin/sh` binary `Uint8Array` PTY round-trip.

To regenerate, verify, and commit `package-lock.json` directly in GitHub Actions, trigger the manual **Sync Lockfile** workflow (`.github/workflows/sync-lockfile.yml`).

## Requirements & limitations

- **Paseo version**: `>= 0.18.0`
- **Client**: Desktop or web host supporting WebGPU or WebGL2. Mobile clients (iOS / Android) show a fallback notice.
- **Daemon**: macOS or Linux POSIX host (native Windows ConPTY is not currently supported).

## License

MIT License. See [LICENSE](LICENSE).
