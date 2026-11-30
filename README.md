# Ghostty Terminal for Paseo

<p align="center">
  <img src="assets/icon.png" alt="Ghostty Terminal icon" width="96" height="96" />
</p>

GPU-accelerated **Ghostty WASM** terminal workspace pane for [Paseo](https://paseo.sh) (`>= 0.18.0`), powered by [`restty`](https://github.com/wiedymi/restty) (`libghostty-vt` compiled to WebAssembly) with WebGPU/WebGL2 rendering, zero-copy binary PTY streaming, and zero-CDN local font loading.

> 中文简介请参阅 [OVERVIEW.zh-CN.md](OVERVIEW.zh-CN.md)（支持完整的英文与简体中文界面）。

![Ghostty Terminal workspace pane in Paseo](assets/screenshot-main.png)

## Features

- **Ghostty `libghostty-vt` WASM engine (`restty@0.3.0`)**: Runs Ghostty's terminal state machine in WebAssembly with SIMD128 support and zero runtime network fetches.
- **WebGPU and WebGL2 GPU rendering**: Uses WebGPU when available and falls back automatically to WebGL2, with programming ligatures, configurable font hinting, Kitty Graphics Protocol images, OSC 8 hyperlinks, and cursor-anchored IME composition.
- **Whole-terminal WASM search**: Built-in find overlay (`Cmd+F` / `Ctrl+Shift+F`) backed directly by the Ghostty terminal buffer.
- **Zero-CDN local font discovery**: Discovers monospace, Nerd Font/symbol, CJK, and emoji fonts directly from the Paseo daemon host (including `.ttf`, `.otf`, and macOS `.ttc` collections) and streams them via opaque server-issued IDs.
- **Zero-copy binary PTY streaming**: Server-managed POSIX PTY sessions stream raw bytes over Paseo's top-level `Uint8Array` binary subscription frames, with ring-buffer replay when reconnecting or switching tabs.
- **Resilient PTY backend**: Dynamically uses the daemon host's `node-pty` with automatic POSIX `python3` `pty` fallback if native `node-pty` is unavailable.
- **Optional `tmux` workflow**: Discover active `tmux` sessions on the daemon host and optionally auto-attach or create workspace-scoped `tmux` sessions.
- **Paseo theme sync & Ghostty themes**: Sync automatically with Paseo's light/dark theme colors, pick from built-in Ghostty color schemes (TokyoNight, Catppuccin Mocha, Gruvbox Dark, Dracula, Nord, and more), or paste custom Ghostty theme syntax.
- **Bilingual UI**: Native English (`en`) and Simplified Chinese (`zh-CN`) translations via Paseo's plugin i18n API.

## Installation

Install directly from GitHub using the Paseo CLI:

```bash
paseo plugin install https://github.com/jjayjackie/paseo-ghostty-terminal
```

After installation:

1. Open any workspace in Paseo.
2. Click the **`+`** new-tab button in the workspace panel bar and choose **Ghostty Terminal**, or open the Command Center (`Cmd+K` / `Ctrl+K`) and run **Open Ghostty Terminal**.
3. Configure preferences in **Settings > Plugins > Ghostty Terminal**.

![Ghostty Terminal settings screen in Paseo](assets/screenshot-settings.png)

## Settings guide

All settings are stored at `host` scope (`ghostty_terminal_settings`) on your Paseo daemon:

| Setting | Type / Values | Default | Description |
| --- | --- | --- | --- |
| `renderer` | `"auto"` \| `"webgpu"` \| `"webgl2"` | `"auto"` | GPU backend selection (`auto` prefers WebGPU and falls back to WebGL2). |
| `themeMode` | `"paseo"` \| `"builtin"` \| `"custom"` | `"paseo"` | Sync with Paseo's active theme, use a built-in Ghostty scheme, or apply custom Ghostty theme text. |
| `builtinTheme` | `string` | `"TokyoNight"` | Built-in Ghostty color scheme used when `themeMode` is `"builtin"`. |
| `customThemeText` | `string` (max 16 KiB) | `""` | Custom Ghostty palette syntax (`background = ...`, `palette = 0=...`) used when `themeMode` is `"custom"`. |
| `fontFamily` | `string` | `"JetBrains Mono"` | Preferred monospace font family matched against daemon host fonts. |
| `fontSize` | `integer` (`8`–`36`) | `14` | Terminal font size in pixels. |
| `customFontPath` | `string` | `""` | Optional absolute path to a local `.ttf`, `.otf`, or `.ttc` font file on the daemon host. |
| `ligatures` | `boolean` | `true` | Enable programming ligatures in the GPU text shaper. |
| `fontHinting` | `boolean` | `false` | Enable font hinting for glyph rasterization. |
| `scrollbackMb` | `integer` (`1`–`100`) | `10` | Client-side Ghostty scrollback buffer cap in megabytes. |
| `defaultShell` | `string` | `""` | Shell binary path override (empty defaults to `$SHELL` / daemon login shell). |
| `tmuxAutoAttach` | `boolean` | `false` | Automatically attach to or create a workspace-scoped `tmux` session on new terminal tabs. |
| `tmuxSessionPrefix` | `string` | `"paseo"` | Session name prefix when `tmuxAutoAttach` is enabled. |
| `macOptionIsMeta` | `boolean` | `true` | Treat macOS Option key as Meta (`Esc` prefix) for CLI workflows. |
| `showResizeOverlay` | `boolean` | `true` | Show column/row overlay briefly while resizing the terminal pane. |

## Keyboard shortcut behavior

Paseo listens for keyboard shortcuts in the window capture phase and routes keys according to its active focus scope:

- **Terminal focus scope**: The Ghostty web host marks its container with `data-testid="terminal-surface"` and focuses `restty`'s hidden IME `<textarea>`. This ensures terminal keys such as `Escape`, `Shift+?`, `Space`, `Enter`, `Cmd+Z`, and `Ctrl+*` reach your shell rather than triggering Paseo workspace or agent shortcuts.
- **Built-in Ghostty search**: Press `Cmd+F` (macOS) or `Ctrl+Shift+F` (Linux/Windows) while focused in the pane to search scrollback and viewport text.
- **Paseo tab ownership**: `restty`'s internal split-pane shortcuts are disabled (`surface.shortcuts: false`) so Paseo owns tab creation and workspace layout cleanly.
- **Host-owned shortcuts**: Global Paseo Desktop / Electron bindings (`Cmd+K`, `Cmd+W`, `Cmd+T`, `Cmd+Shift+T`, `Cmd+1`–`Cmd+9`, `Cmd+R`) remain controlled by Paseo.
- **Built-in terminal coexistence**: This plugin adds a **Ghostty Terminal** workspace panel without overriding Paseo's built-in `Ctrl+Shift+T` xterm panel.

## Architecture overview

The plugin compiles into two strict Paseo runtime bundles (`index.client.tsx` and `index.server.ts`) sharing typed contracts in `shared/contracts.ts`:

- **`client/`**: React Native / React Native Web workspace panel (`client/terminal-panel.tsx`), settings UI (`client/settings-screen.tsx`), inline SVG icon (`client/icon.ts`), client i18n helper (`client/i18n.ts`), and strictly isolated DOM/WebGPU bridge (`client/web.ts`) gated behind `Platform.OS === "web"`.
- **`server/`**: Dynamic `node-pty` / POSIX `python3` PTY adapter & `tmux` integration (`server/pty-adapter.ts`), session lifecycle & replay ring buffer (`server/session-manager.ts`), and local font discovery & opaque-ID file reader (`server/font-discovery.ts`).
- **`shared/`**: Runtime-neutral Zod RPC/subscription/settings contracts (`shared/contracts.ts`), Paseo-to-Ghostty theme generator (`shared/themes.ts`), and `en`/`zh-CN` translation resources (`shared/i18n.ts`).

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full technical deep dive.

## CI/CD verification workflow

All compilation, typechecking, asset validation, and tests execute in GitHub Actions (`.github/workflows/ci.yml`) across both `ubuntu-latest` and `macos-latest` on Node.js 22:

1. `node scripts/patch-restty-types.mjs`: Applies idempotent declaration import fixes to upstream `restty` and `text-shaper` `.d.ts` files for Paseo's declaration-aware boundary compiler (also invoked by `paseo-plugin.json#build`).
2. `npm run typecheck`: Runs `tsc --noEmit` with Paseo's strict no-DOM `tsconfig.json`.
3. `npm run verify:assets`: Verifies PNG/media magic bytes, dimensions, aspect ratios, and Paseo's inline SVG validator (`findSvgIconProblem`) on `client/icon.ts`.
4. `npm run verify:paseo`: Compiles the repository with `@getpaseo/server`'s real `compileDirectoryPlugin(cwd, "0.18.2")`, smoke-evaluates `serverBundle` with `evaluateBundle()`, verifies client bundle size is well under Paseo's 32 MiB Relay cap, enforces DOM isolation outside `client/web.ts`, and validates `OVERVIEW.md` and `OVERVIEW.zh-CN.md` against Paseo's overview policy.
5. `npm test`: Runs the Vitest unit and integration test suite (`tests/`).
6. **Production build check**: Runs `npm ci --omit=dev --ignore-scripts` followed by `node scripts/patch-restty-types.mjs` (matching `paseo-plugin.json#build`) when `package-lock.json` is present.

To regenerate and commit `package-lock.json` directly in GitHub Actions, trigger the manual **Sync Lockfile** workflow (`.github/workflows/sync-lockfile.yml`).

## Requirements & limitations

- **Paseo version**: `>= 0.18.0`
- **Client**: Desktop or web host supporting WebGPU or WebGL2. Mobile clients (iOS / Android) show a fallback notice.
- **Daemon**: macOS or Linux POSIX host (native Windows ConPTY is not currently supported).

## License

MIT License. See [LICENSE](LICENSE).
