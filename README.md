<div align="center">

<img src="assets/icon.png" alt="Ghostty for Paseo" width="88" height="88" />

<h1>Ghostty for Paseo</h1>

<p>GPU-accelerated <strong>Ghostty WebAssembly</strong> terminal for <a href="https://paseo.sh">Paseo</a> workspaces — razor-sharp typography, offline CJK &amp; Nerd Fonts, universal CLI shortcuts, and effortless screenshot paste.</p>

<p>
  <a href="https://github.com/jjayjackie/Ghostty/actions/workflows/ci.yml"><img src="https://github.com/jjayjackie/Ghostty/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Paseo-%3E%3D%200.18.0-6366f1" alt="Paseo >= 0.18.0" />
  <img src="https://img.shields.io/badge/Renderer-WebGPU%20%2F%20WebGL2-0ea5e9" alt="WebGPU / WebGL2" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-22c55e" alt="MIT License" /></a>
</p>

<p>
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="#features">Features</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#shortcuts">Shortcuts</a> ·
  <a href="#settings">Settings</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

<br />

<img src="assets/screenshot-main.png" alt="Ghostty workspace terminal in Paseo" width="100%" />

</div>

---

## Features

- **GPU-Accelerated & Razor-Sharp:** Powered by `libghostty-vt` WASM on WebGPU/WebGL2 with 1:1 physical-pixel snapping, integer-advance `NEAREST` rendering, stem-contrast optimization, and automatic GPU recovery.
- **Native-Grade CJK & Icons:** Auto-calibrated CJK/Latin typography with paired primary Bold, Italic, and Bold Italic face delivery (`SF Mono`, `Menlo`, `Hack Nerd Font Mono`, `PingFang SC`, up to 256 MiB TTC with streaming single-face extraction & 2 MiB chunked transfer) plus zero-CDN bundled Nerd Fonts, Powerline, and Color Emoji.
- **Universal Terminal Keyboard Engine:** Full Kitty Keyboard Protocol (`CSI u`), xterm `modifyOtherKeys`, `DECCKM`, and complete `Alt`/`Ctrl` support — every current and future shortcut in `claude`, `codex`, `agy`, `vim`, and `tmux` works out of the box.
- **Effortless Screenshot & File Import:** Paste screenshots from Windows (`Win+V`, Snipaste, ShareX) or macOS clipboard managers (Paste, Maccy, Raycast, CleanShot, PixPin) or drag-and-drop files across local and remote hosts.
- **Minimal Paseo-Native Design:** Clean single **Ghostty** item in Paseo's `+` menu, edge-to-edge Minimal Mode, an auto-appearing multi-session switcher strip (`0px` hidden for 1 session; compact `[title ×]` + `[+]` bar when 2+ concurrent sessions run via `Terminal`, profiles, or clicking top-bar **Ghostty** while visible), Paseo theme sync, themed right-click menu (**Copy**, **Paste**, **Find**, **Clear**), and zero top-bar-blocking toasts.
- **Bilingual & Built-in Diagnostics:** Native English & 简体中文 interface with live **Font Diagnostics** right inside Settings.

<p align="center">
  <img src="assets/screenshot-multisession.png" alt="Ghostty multi-session switcher strip and coding-agent CLI in Paseo" width="100%" />
</p>

---

## Quick Start

```bash
paseo plugin install https://github.com/jjayjackie/Ghostty
```

1. Open any workspace in **Paseo** (`>= 0.18.0`, macOS or Linux daemon).
2. Click **`+` → Ghostty**, click the workspace header **Ghostty** button, or press `Cmd+K` / `Ctrl+K` → **Open Ghostty**.
3. Open **Settings → Plugins → Ghostty** to customize themes, typography, `tmux`, or Paseo Terminal takeover.

---

## Shortcuts

Full **Kitty Keyboard Protocol (`CSI u`)**, xterm **`modifyOtherKeys`**, and **`DECCKM`** pass every agent CLI shortcut (`Shift+Enter`, `Alt+M`, `Ctrl+/`, `Ctrl+Shift+*`, etc.) straight to the terminal while yielding cleanly to CJK IME composition and Paseo host shortcuts.

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| Search scrollback | `Cmd+F` | `Ctrl+Shift+F` |
| Copy selection | `Cmd+C` or Right-Click **Copy** | `Ctrl+Shift+C` or Right-Click **Copy** |
| Paste text or screenshot | `Cmd+V`, `Ctrl+V` (images), or Right-Click **Paste** | `Ctrl+V`, `Ctrl+Shift+V`, or Right-Click **Paste** |
| Clear scrollback | `Cmd+Shift+K` or Right-Click **Clear** | `Ctrl+Shift+L` or Right-Click **Clear** |
| Zoom in / out / reset | `Cmd+=` / `Cmd+-` / `Cmd+0` | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` |
| Multiline newline (`claude` / `codex` / `agy`) | `Shift+Enter` / `Option+Enter` | `Shift+Enter` / `Alt+Enter` |
| Line & word editing | `Cmd`/`Option` + `←`/`→`/`⌫` | Shell / TUI native |

---

## Settings

<p align="center">
  <img src="assets/screenshot-settings.png" alt="Ghostty settings in Paseo" width="100%" />
</p>

Sensible defaults require zero tuning: **Minimal Mode** on, **Paseo Theme Sync** on, **4-stage crisp rendering** always on (with **Font Hinting** off by default to avoid TrueType bytecode glyph artifacts), and **auto-calibrated CJK & Latin fonts** with a live **Font Diagnostics** panel.

<details>
<summary><strong>Full Settings Reference (22 host-scoped options)</strong></summary>

<br />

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
| `fontHinting` | `boolean` | `false` | Optional `restty` font hinting preference (off by default to avoid TrueType bytecode glyph artifacts; 4-stage crisp rendering is always active). |
| `scrollbackMb` | `1`–`100` | `10` | Client-side Ghostty scrollback cap in megabytes. |
| `defaultShell` | `string` | `""` | Optional shell binary path (empty = daemon login shell). |
| `tmuxAutoAttach` | `boolean` | `false` | Automatically attach or create a workspace-scoped `tmux` session. |
| `tmuxSessionPrefix` | `string` | `paseo` | Session name prefix when `tmuxAutoAttach` is enabled. |
| `macOptionIsMeta` | `boolean` | `true` | Send `Esc` Meta sequences for macOS Option+Key combinations. |
| `showResizeOverlay` | `boolean` | `true` | Briefly display terminal grid dimensions while resizing. |
| `minimalMode` | `boolean` | `true` | Hide the top status/action toolbar for an edge-to-edge terminal canvas. |
| `showHeaderLauncher` | `boolean` | `true` | Show the one-click **Ghostty** button in each workspace header (focuses when hidden; spawns a new concurrent session when already visible). |
| `useGhosttyForPaseoTerminal` | `boolean` | `false` | Route interactive Paseo `Terminal` & `Terminal profiles` launches into Ghostty (`PASEO_GHOSTTY_BYPASS=1` opts out; agent/script/worktree terminals untouched). |

</details>

---

## Documentation & License

- [Architecture Overview](docs/ARCHITECTURE.md) — Runtime boundaries, GPU rendering, keyboard engine, font pipeline, attachment store & CI
- [Changelog](CHANGELOG.md) — Release history and recent improvements
- [Third-Party Licenses](THIRD_PARTY_LICENSES.md) — MIT `Symbols Nerd Font` & SIL OFL 1.1 `Noto` bundled server fonts
- [MIT License](LICENSE)

<details>
<summary>Notes for forking or publishing to npm</summary>

This repository sets `"private": true` for direct Git installation via `paseo plugin install`. If you fork and publish to npm instead, set `"private": false`, remove `["npm", "ci", "--omit=dev", "--ignore-scripts"]` from `paseo-plugin.json#build` (keeping `["node", "scripts/patch-restty-types.mjs"]`), and generate `npm-shrinkwrap.json` per Paseo's plugin publishing guide.

</details>
