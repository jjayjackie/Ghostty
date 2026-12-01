# Ghostty for Paseo

<p align="center">
  <img src="assets/icon.png" alt="Ghostty icon" width="96" height="96" />
</p>

A GPU-accelerated **Ghostty WebAssembly** terminal panel for [Paseo](https://paseo.sh) (`>= 0.18.0`), powered by [`restty`](https://github.com/wiedymi/restty) (`libghostty-vt` WASM) with crisp fractional-DPI rendering, offline CJK/Nerd/Emoji fonts, and seamless clipboard screenshot import.

> 简体中文简介请参阅 [OVERVIEW.zh-CN.md](OVERVIEW.zh-CN.md) · 更新日志请参阅 [CHANGELOG.md](CHANGELOG.md)

![Ghostty terminal workspace pane in Paseo](assets/screenshot-main.png)

## Highlights

- **GPU-accelerated WebAssembly terminal**: Runs Ghostty's `libghostty-vt` state machine offline with WebGPU (automatic WebGL2 fallback), 1:1 physical-pixel canvas snapping for sharp fractional-DPI text, DPR-adaptive font hinting, Kitty Graphics Protocol images, OSC 8 hyperlinks, and automatic recovery from GPU context loss or stalled frames.
- **Balanced CJK & Latin typography out of the box**: Automatically discovers local daemon fonts up to **256 MiB** (including macOS `SF Mono`, `Menlo`, `PingFang SC`, `Songti`, and Linux CJK families) via streaming TTC header inspection and single-face extraction, paired with bundled `Symbols Nerd Font`, `Noto Color Emoji`, and `Noto Sans Symbols 2` for zero-CDN Powerline, Nerd icons, Color Emoji, and Unicode symbols.
- **Built for AI coding CLIs (`claude`, `codex`, `agy`)**: Full terminal shortcut matrix with `Shift+Enter` / `Option+Enter` multiline input, macOS line/word editing, live zoom, whole-terminal search, clear scrollback, strict CJK IME protection, and a Paseo-themed right-click context menu (**Copy**, **Paste**, **Find**, **Clear**).
- **Cross-OS screenshot paste & file drag-and-drop**: Paste screenshots from Windows (`Win+V`, Snipaste, ShareX, Explorer) or macOS clipboard managers (Paste, Maccy, Raycast, CleanShot, PixPin, Finder) or drag files straight into the terminal. Local files resolve directly with zero upload; clipboard images and remote files stream safely to a private daemon temp folder and insert daemon-OS-aware paths.
- **Clean Paseo workspace integration**: Registers a single **Ghostty** item in Paseo's `+` New Tab menu (zero menu clutter, zero nested sub-tab bar, zero host-overlay floating toasts), defaults to edge-to-edge **Minimal Mode**, syncs with Paseo light/dark themes, supports optional `tmux` sessions, and includes opt-in **Launch Paseo Terminals in Ghostty** takeover.
- **Bilingual UI & live diagnostics**: Native English (`en`) and Simplified Chinese (`zh-CN`) interface with conflict-safe host settings and a live **Font Diagnostics** panel.

## Installation

Install directly from GitHub with the Paseo CLI:

```bash
paseo plugin install https://github.com/jjayjackie/paseo-ghostty-terminal
```

After installation:

1. Open any workspace in Paseo.
2. Click **`+`** in the workspace tab bar and choose **Ghostty**, click the workspace header **Ghostty** button, or press `Cmd+K` / `Ctrl+K` and run **Open Ghostty**.
3. Customize preferences in **Settings > Plugins > Ghostty**.

> **Forking for npm**: This repo sets `"private": true` for Git distribution. To publish a fork to npm instead, follow Paseo's publishing guide: set `"private": false`, remove `["npm", "ci", "--omit=dev", "--ignore-scripts"]` from `paseo-plugin.json#build` (keeping `["node", "scripts/patch-restty-types.mjs"]`), and generate `npm-shrinkwrap.json`.

![Ghostty settings screen in Paseo](assets/screenshot-settings.png)

## Keyboard Shortcuts

All shortcuts automatically yield during CJK IME composition (`isComposing`) and preserve global Paseo shortcuts (`Cmd+K`, `Cmd+W`, `Cmd+Shift+W`, `Cmd+T`, `Cmd+Shift+T`, `Cmd+Shift+F`, `Cmd+1`–`Cmd+9`, `Cmd+,`, `Cmd+B`, `Cmd+E`, `Cmd+[`/`]`, `Cmd+\`).

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| Search scrollback | `Cmd+F` | `Ctrl+Shift+F` |
| Copy selection | `Cmd+C` or Right-Click **Copy** | `Ctrl+Shift+C` or Right-Click **Copy** |
| Paste text or screenshot | `Cmd+V`, `Ctrl+V` (images), or Right-Click **Paste** | `Ctrl+V`, `Ctrl+Shift+V`, or Right-Click **Paste** |
| Multiline newline (`claude`, `codex`, `agy`) | `Shift+Enter` / `Option+Enter` | `Shift+Enter` / `Alt+Enter` |
| Line start / end / delete to start | `Cmd+Left` / `Cmd+Right` / `Cmd+Backspace` | Shell default |
| Word backward / forward / delete word | `Option+Left` / `Option+Right` / `Option+Backspace` | Shell default |
| Clear scrollback | `Cmd+Shift+K` or Right-Click **Clear** | `Ctrl+Shift+L` or Right-Click **Clear** |
| Zoom in / out / reset (`8`–`36` px) | `Cmd+=` / `Cmd+-` / `Cmd+0` | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` |
| Context menu | Right-click terminal canvas | Right-click terminal canvas |

- **`Ctrl+C`** always sends `SIGINT` (`0x03`) to the shell.
- **macOS `Ctrl+V`** imports a clipboard image when one is available, and forwards `0x16` to the shell otherwise.
- **`Shift+Enter`** uses native Kitty keyboard protocol (`\x1b[13;2u`) when enabled by the active CLI, falling back to `\x1b\r` in legacy mode.

## Fonts & Clipboard Image Import

### Automatic CJK / Latin Typography & Font Diagnostics

- Works cleanly out of the box with zero manual adjustment: primary monospace + CJK fallback metrics are optically calibrated under `em` sizing, with 1:1 physical-pixel canvas snapping and DPR-adaptive hinting.
- Supports local `.ttf`, `.otf`, and `.ttc` collections up to **256 MiB** on the daemon host (streaming only font headers during scans, extracting the exact Regular/Bold face, and transferring large fonts in 2 MiB chunks with SHA-256 verification).
- Open **Settings > Plugins > Ghostty > Font Diagnostics** at any time to inspect the active family/face name, file path, TTC face index, file vs. delivered size, format, and status for every font slot.

### Screenshot Paste & Drag-and-Drop

- **Clipboard images**: Paste screenshots directly from Windows (`Win+V`, Snipaste, ShareX, Explorer) or macOS clipboard managers (Paste, Maccy, Raycast, CleanShot, PixPin, Finder) via keyboard shortcut or Right-Click **Paste** — even when clipboard tools also include a single-line filename or briefly steal window focus.
- **Drag and drop**: Drop one or more files onto the terminal canvas. Local files are verified on the daemon and inserted with zero upload overhead; clipboard screenshots and remote-host files upload in 2 MiB chunks into a private daemon temp folder (`0o700`/`0o600`, max 24 MiB per file, 30-minute auto-expiry) and insert safely formatted paths matching the daemon's OS.

## Settings Reference

Stored at host scope (`ghostty_terminal_settings`) with field-level conflict detection:

| Setting | Values | Default | Description |
| --- | --- | --- | --- |
| `renderer` | `auto` \| `webgpu` \| `webgl2` | `auto` | GPU rendering backend (`auto` prefers WebGPU). |
| `themeMode` | `paseo` \| `builtin` \| `custom` | `paseo` | Sync with Paseo theme, use a built-in Ghostty scheme, or apply custom palette text. |
| `builtinTheme` | `string` | `TokyoNight` | Built-in scheme (TokyoNight, Catppuccin Mocha, Gruvbox Dark, Dracula, Nord, etc.). |
| `customThemeText` | `string` (max 16 KiB) | `""` | Custom Ghostty theme syntax (`background = ...`, `palette = 0=...`). |
| `fontFamily` | `string` | `JetBrains Mono` | Preferred monospace font family matched on the daemon host. |
| `fontSize` | `8`–`36` | `14` | Terminal font size in pixels. |
| `customFontPath` | `string` | `""` | Optional absolute path to a `.ttf`, `.otf`, or `.ttc` file on the daemon host. |
| `cjkFontFamily` | `string` | `""` | Optional CJK fallback override (empty = auto-discover). |
| `cjkFontScale` | `0.75`–`1.35` | `1.0` | Fine-tune multiplier on top of automatic optical CJK scaling. |
| `lineHeight` | `0.9`–`1.8` | `1.0` | Row height multiplier (calibrated live without remounting GPU). |
| `cellWidth` | `0.85`–`1.25` | `1.0` | Cell width multiplier (calibrated live without remounting GPU). |
| `ligatures` | `boolean` | `true` | Enable programming ligatures. |
| `fontHinting` | `boolean` | `true` | Enable DPR-adaptive font hinting (`normal` < 1.75x, `light` on Retina). |
| `scrollbackMb` | `1`–`100` | `10` | Client-side Ghostty scrollback cap in megabytes. |
| `defaultShell` | `string` | `""` | Optional shell binary path (empty = daemon login shell). |
| `tmuxAutoAttach` | `boolean` | `false` | Automatically attach or create a workspace-scoped `tmux` session. |
| `tmuxSessionPrefix` | `string` | `paseo` | Session name prefix when `tmuxAutoAttach` is enabled. |
| `macOptionIsMeta` | `boolean` | `true` | Send `Esc` Meta sequences for macOS Option+Key combinations. |
| `showResizeOverlay` | `boolean` | `true` | Briefly display terminal grid dimensions while resizing. |
| `minimalMode` | `boolean` | `true` | Hide the top status/action toolbar for an edge-to-edge terminal canvas. |
| `showHeaderLauncher` | `boolean` | `true` | Show the one-click **Ghostty** button in each workspace header. |
| `useGhosttyForPaseoTerminal` | `boolean` | `false` | Route interactive Paseo `Terminal` and `Terminal profiles` launches into Ghostty (`PASEO_GHOSTTY_BYPASS=1` opts out; agent/script/worktree terminals untouched). |

## Architecture & Verification

- **Dual-bundle Paseo plugin**: Compiles into strict isolated `client/` (React Native Web + `restty` WASM) and `server/` (POSIX PTY + font discovery + attachment store) bundles sharing runtime-neutral Zod contracts and binary framing in `shared/`. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the technical overview.
- **Automated CI/CD (`.github/workflows/ci.yml`)**: Every push and pull request runs on Ubuntu and macOS (Node 22): strict no-DOM `tsc`, PNG/SVG validation, real `@getpaseo/server` plugin compilation, Vitest unit & mounted DOM lifecycle suites, clean production-only fixture + 9-module client sandbox + real `plugin-process.js` worker IPC smoke, and real headless Chromium E2E over private `--remote-debugging-pipe`.
- **Release history**: See [CHANGELOG.md](CHANGELOG.md).

## Requirements & License

- **Paseo**: `>= 0.18.0`
- **Client**: Desktop or web host with WebGPU or WebGL2 (mobile displays an informational fallback)
- **Daemon**: macOS or Linux POSIX host (native Windows ConPTY is not currently supported)
- **License**: MIT ([LICENSE](LICENSE)) · Bundled font licenses in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)
