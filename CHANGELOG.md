# Changelog

All notable changes to **Ghostty for Paseo** (`ghostty-paseo`) are documented here.

## [Unreleased]

## [0.1.1] - 2026-12-05

### Added

- **Companion primary monospace font styles (`primary-bold`, `primary-italic`, `primary-bold-italic`)** ([#1](https://github.com/jjayjackie/Ghostty/issues/1))
  - Automatically discovers and delivers companion Bold, Italic, and Bold Italic faces immediately after `primary` (before symbol and CJK slots) from both multi-face `.ttc` collections (e.g., `Menlo.ttc` faces `#0`–`#3`, prioritizing public non-condensed faces over private `.`-prefixed or mismatched width faces) and scanned standalone SFNT siblings (e.g., `HackNerdFontMono-*.ttf`, `SF-Mono-*.otf`, `Courier New*.ttf`).
  - Matches standalone siblings strictly by exact normalized family stem and style suffix with SFNT metadata verification (preventing cross-family pairing such as `HackNerdFontMono` vs. `HackNerdFont` / `Propo` or `JetBrainsMono` vs. `NL` / `NerdFont`), prefers same directory and extension, ranks italic weight to match the primary face (`SF-Mono-RegularItalic.otf` over `SF-Mono-MediumItalic.otf`, `Italic` over `Oblique`), and supports same-weight `primary-bold-italic` when an already-bold primary is selected.
  - Normalizes delivered styled primary labels (`normalizePrimaryFontLabel`) with word-bounded `Bold` / `Italic` / `Bold Italic` tokens so `restty@0.3.0`'s `/\bbold\b/i` and `/\b(italic|oblique)\b/i` matchers resolve authentic faces (splitting `BoldItalic`, `RegularItalic`, `_Bold`, and mapping `Semibold`).

### Fixed

- **Prevented wide `cjk-bold` fonts from hijacking bold/italic Latin glyphs** ([#1](https://github.com/jjayjackie/Ghostty/issues/1)): Added a strict idempotent `pickWithStyle` patch in `scripts/patch-restty-types.mjs` (`restty/dist/chunk-*.js` and `restty/dist/restty.esm.js`) reusing `WIDE_FONT_HINTS` so wide CJK bold fallbacks (e.g., `Hiragino Sans GB W6`, `PingFang SC Semibold`) never steal glyphs already covered by a non-wide font (such as single-weight `Monaco`), fixing overlapping proportional bold Latin text while keeping genuine bold CJK intact.
- **Font Diagnostics exact-name descriptor matching**: Updated `findMatchingFontDescriptor` in `client/settings-screen.tsx` to match exact `(faceIndex, name === familyName)` / `name === familyName` before falling back to `faceName`, keeping per-slot load statuses isolated when companion faces share identical SFNT `nameID=4` full names.

## [0.1.0] - 2026-12-01

### Added

- **Automatic CJK / Latin typography calibration & razor-sharp rendering**
  - Switched `restty` to `em` font sizing with automatic optical CJK scaling (preventing oversized CJK height downscale blur) and 2-cell width normalization so Chinese and Latin characters align naturally with zero manual tuning.
  - Added an always-active 4-stage crispness pipeline: 1:1 physical-pixel canvas snapping (`canvas.width / dpr` x `canvas.height / dpr`), integer-advance primary font snapping for true `NEAREST` 1:1 glyph sampling across all `(fontSize, dpr)` combinations, dark-theme linear WebGPU blending, and runtime RGBA mono-glyph stem-contrast LUT (preserving color emoji & Kitty graphics).
  - Added optional typography controls in Settings: **CJK Font Family**, **CJK Font Scale** (`0.75`–`1.35`), **Line Height** (`0.9`–`1.8`), and **Cell Width** (`0.85`–`1.25`), applied live without restarting the GPU renderer.
  - Added macOS `Terminal.app` bundled font root discovery so macOS 14+ hosts automatically pick crisp `SF-Mono-Regular.otf`.
- **Large font & TTC support (up to 256 MiB) + Font Diagnostics**
  - Added a zero-dependency streaming SFNT/TTC parser and single-face extractor reading only font headers during scans, selecting exact Regular/Bold faces (e.g. `PingFang SC`, `Menlo`, `SF Mono`), and extracting standalone SFNT payloads.
  - Raised single-font discovery limit to **256 MiB** (with 96 MiB RAM / 320 MiB disk server extracted cache, 320 MiB server in-flight budget, and 256 MiB retained / 320 MiB global client font cache) while keeping single-shot transfers under 24 MiB and streaming larger fonts in 2 MiB chunks with SHA-256 verification.
  - Preserved compact bundled `Noto Color Emoji` over macOS's 180 MiB `Apple Color Emoji.ttc` for fast native Canvas2D color emoji rendering.
  - Added a live **Font Diagnostics** section in Settings displaying resolved family/face names, paths, TTC face indices, original vs. delivered sizes, formats, and load/fallback statuses.
- **Universal terminal keyboard engine, custom right-click menu & cross-OS image paste**
  - Built a protocol-level universal terminal keyboard engine (`client/keyboard-engine.ts`) supporting Kitty Keyboard Protocol (`CSI u`), xterm `modifyOtherKeys` (levels `0`/`1`/`2` + `CSI ? 4 m` query reply), `DECCKM` application cursor keys, bracketed paste, and full `Alt`/`Ctrl`/macOS dead-key combinations so every current and future shortcut in `claude`, `codex`, `agy`, `vim`, and `tmux` works automatically while preserving CJK IME and Paseo host shortcuts.
  - Added a localized (`en` / `zh-CN`), Paseo-themed floating right-click menu (**Copy**, **Paste**, **Find**, **Clear**) replacing Electron's disabled native canvas Copy menu, plus live `Cmd`/`Ctrl` + `=`/`-`/`0` zoom.
  - Added cross-OS clipboard screenshot paste (supporting Windows `Win+V`, Explorer, Snipaste, ShareX, and macOS Paste, Maccy, Raycast, CleanShot, PixPin, Finder) plus drag-and-drop file import, backed by verified local-path fast-path and a private daemon temp attachment store (2 MiB binary chunked uploads, up to 24 MiB/file, 128 MiB quota, 30-minute TTL, `0o700`/`0o600` permissions, magic-byte image sniffing, and daemon-OS-aware path quoting).
- **Bilingual GitHub documentation**: Added Simplified Chinese `README.zh-CN.md` alongside redesigned `README.md` with centered hero, badges, language switcher, and collapsible settings reference.

### Changed

- **Redesigned Paseo-compliant icon and full-bleed promotional screenshots**: Replaced legacy assets with a high-contrast matte Zinc `512×512` `assets/icon.png` and 3 full-bleed `16:9` dark Paseo Desktop interface screenshots (`assets/screenshot-main.png`, `assets/screenshot-multisession.png`, `assets/screenshot-settings.png`) matching Paseo's official plugin publishing guide, Zinc-950 design language, `16:10` card / `16:9` gallery framing, current **Ghostty** name, default Minimal Mode, auto-appearing multi-session strip, and live Font Diagnostics UI.
- **Renamed GitHub repository to `Ghostty` and plugin ID to `ghostty-paseo`**: Moved the repository to `https://github.com/jjayjackie/Ghostty` and updated `paseo-plugin.json#id` (`ghostty-paseo`), `package.json`, documentation, and verification scripts.
- **Renamed display name to `Ghostty`**: Updated manifest and bilingual UI display titles to **Ghostty**.
- **Default `fontHinting` set to `false` with `buildAtlas` `padding: 1` patching**: Kept the 4-stage crispness pipeline always enabled while enforcing runtime `fontHinting: false` and patching `text-shaper@0.1.28`'s `buildAtlas` `padding: 0` -> `padding: 1` (eliminating `px = -1` left-stem clipping on CFF `.otf` fonts like `SF Mono` with zero placement shift).
- **Clean single-menu-entry architecture & auto-appearing multi-session switcher strip**: Removed dynamic `terminal-2`..`terminal-9` overflow panel registrations so Paseo's `+` menu shows strictly one **Ghostty** entry (cleaning up any legacy overflow storage keys on startup), with zero host-overlay toasts. Single-session tabs stay completely edge-to-edge (`0px` hidden); opening 2–8 concurrent sessions (via `Terminal` / `Terminal profiles` takeover, Command Center profiles, `[+]`, or clicking the workspace header **Ghostty** button while already visible) reveals a compact 28px pill bar (`[title ×]` + `[+]`) that auto-hides back to `0px` upon returning to 1 session.
- **Reliable Paseo Terminal takeover**: Kept all active workspaces eligible for `Launch Paseo Terminals in Ghostty` even when a Ghostty tab is already open, settling claims via idempotent 2-phase `"confirm"` -> `"attached"` lease ACKs and preserving existing live PTYs in the multi-session switcher strip.

### Fixed

- Fixed Chinese/CJK IME leaking the first pinyin letter (`t添加`, `y一个`) under Kitty Keyboard Protocol in `codex`/`agy`/`claude` by intercepting `Process`/`keyCode === 229` `keydown`/`keyup` and preedit `input` events in capture phase without blocking native IME composition, and blocked delayed cross-session-switch IME `compositionend`/`insertFromComposition` commits in both event orders without wedging `restty`.
- Fixed native text-only paste and `beforeinput(insertFromPaste)` (both file-first and text) falling through to unsanitized terminal input by routing all paste paths through Ghostty's single file-first/bracketed-paste pipeline with bounded cancelled-paste suppression, high-resolution `(dev, ino, size, mtimeNs, ctimeNs)` + full-file SHA-256 local verification, and post-conversion whole-file SHA-256 deduplication.
- Fixed background sessions inside the multi-session switcher strip being exposed to detach-TTL or admission eviction across Paseo LRU unmounts, overflow evictions, and reconnects by persisting up to 16 live/closing session IDs until daemon close confirmation, adding durable `ghostty.sessions.renew-ownership`/`release-ownership` tab leases (`tabId`), workspace-isolated `ghostty.session.watch` live subscriptions, per-tab eviction keys, and confirmed `closeSessionRpc` removal.
- Hardened font discovery, calibration, and artifact transfers with pure descriptor-relative POSIX `dir_fd`/`openat` reads, stuck-reader quarantine under a bounded helper supervisor, bounded (`<= 64`) per-transfer CSPRNG `transferToken` artifact leases (`ghostty.fonts.release-transfer`) with confirmed-unlink accounting across `invalidateCache()`, unified 128-face TTC directory overlap validation, shared calibrated primary SFNT LRU + renderer font byte charging, and strict per-artifact `Symbol.for("ghostty.monoGlyphAtlasBytes")` tagging so untagged Kitty graphics are never modified by the stem-contrast LUT.
- Fixed uppercase `M` displaying a filled inverted white triangle in its top V counter caused by `text-shaper@0.1.28`'s `buildAtlas` `padding: 0` clipping `px = -1` left-stem edges (e.g., macOS `SF-Mono-Regular.otf` at `17px`) and inverting scanline fill parity.
- Fixed CJK TTC faces (`PingFang SC`, `PingFang SC Bold`) failing with `"Global font memory budget exceeded"` by reserving delivered single-face `bytes` instead of multi-face TTC `fileSizeBytes` and raising the client font cache budget to `256 MiB` retained / `320 MiB` global.
- Fixed clicking the workspace header **Ghostty** quick-launch button while a Ghostty terminal is already visible so it spawns a new concurrent shell session inside the multi-session strip (while clicking it when hidden focuses Ghostty cleanly).
- Fixed clipboard image paste failing when clipboard managers also populate single-line `text/plain` filenames/URLs, when clipboard popups briefly return focus to `document.body`, or when Windows `Ctrl+V` was intercepted before the native `paste` event fired.
- Fixed startup panel occupancy reporting during initial font loading and prevented transient WebGL2 probe failures from permanently caching `gpuSupported = false`.
- Fixed right-click context menu interception so capture-phase handling always runs ahead of internal renderer listeners and excludes only actual search/menu controls.

## Earlier Milestones

- **Ghostty WASM GPU terminal**: Deterministic WebGPU/WebGL2 initialization, full-bleed HiDPI scaling, `<RetainedPanel display: none>` pause/restore without grid collapse, automatic context-loss and stalled-frame recovery, Minimal Mode, Paseo theme sync + built-in/custom themes, and bilingual `en` / `zh-CN` UI.
- **Framed binary PTY streaming & hardened backend**: 24-byte offset-indexed `Uint8Array` streaming frames with reconnect deduplication, isolated per-viewer overflow recovery, atomic off-screen restart/switch handover, dynamic `node-pty` + isolated `python3` PTY fallback, and session-local `tmux` integration.
- **Offline bundled fonts & opt-in 2-phase Paseo Terminal takeover**: Server-bundled `Symbols Nerd Font`, `Noto Color Emoji`, and `Noto Sans Symbols 2` (`THIRD_PARTY_LICENSES.md`), descriptor-relative `dirfd` host font discovery, and 2-phase local Unix IPC `terminal.create.before` takeover.
- **CI/CD verification**: Automated `Verify (ubuntu-latest)` on every `push` / `pull_request` (strict no-DOM typecheck, PNG/SVG assets, real Paseo plugin compilation, Vitest unit/lifecycle tests, clean `--omit=dev` production fixture + 9-module sandbox + real `plugin-process.js` worker IPC smoke, and full headless Chromium E2E), plus manual `Verify (macos-latest)` via `workflow_dispatch` with `run_macos=true` (typecheck, assets, Paseo compiler, Vitest, and clean prod fixture + worker IPC smoke without Chromium E2E).
