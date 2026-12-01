# Changelog

All notable changes to **Ghostty Terminal for Paseo** (`ghostty-terminal`) are documented in this file.

## [Unreleased]

### Added

- **Automatic CJK and English mixed typography calibration**:
  - Switched `restty@0.3.0` to `fontSizeMode: "em"` with pure optical scale calibration (`computeAutoCjkScale`) so CJK fallback glyphs match Latin monospace optical height and 2-cell spacing automatically with zero manual tuning required by default.
  - Added cloned primary SFNT metric calibration (`patchPrimaryFontMetricsSfnt`) adjusting `hhea` ascender/descender symmetrically for vertical centering and `hmtx` advance widths (`hhea.advanceWidthMax` + valid SFNT table and `head.checkSumAdjustment` checksums) so `lineHeight` and `cellWidth` keep cursor, selection, box-drawing, Powerline, and 2-cell CJK alignment pixel-exact.
  - Normalized CJK fallback labels with `WIDE_FONT_HINTS` tokens so `restty` assigns full 2-cell width (`maxSpan = 2`), with automatic discovery of macOS `SF Mono`, `Menlo`, and `PingFang SC` Regular + Bold alongside Linux/Windows CJK fonts (`Noto Sans CJK`, `Source Han Sans`, `WenQuanYi`, `Sarasa`, `LXGW`, etc.).
  - Added optional host-scoped settings in **Settings > Plugins > Ghostty Terminal**: `cjkFontFamily` (default `""` auto), `cjkFontScale` (`0.75`–`1.35`, default `1.0`), `lineHeight` (`0.9`–`1.8`, default `1.0`), and `cellWidth` (`0.85`–`1.25`, default `1.0`).
- **Large CJK / TTC font loading (up to 128 MiB), chunked binary transfer & live Font Diagnostics**:
  - Added zero-dependency streaming SFNT/TTC parser and single-face SFNT extractor (`server/ttf-ttc.ts`) inspecting only ~20–60 KiB of font headers/tables during scans (supporting SFNT, TTC v1.0/v2.0 up to 64 faces, and safe WOFF2 detection), deterministically selecting Regular + optional Bold faces, and extracting standalone SFNT payloads with valid checksums.
  - Raised daemon font discovery limit to **128 MiB** (`MAX_FONT_FILE_BYTES`, supporting macOS `PingFang.ttc`, `Songti.ttc`, `STHeiti`, etc.), server extracted-face cache to **64 MiB** LRU (5 min TTL), server aggregate in-flight budget to **160 MiB**, and client font LRU cache to **96 MiB**.
  - Added binary chunked font transfer RPC (`ghostty.fonts.read-chunk`, 1–4 MiB per request; 2 MiB client chunk size) with Web Crypto SHA-256 digest verification and graceful fallback diagnostics on errors.
  - Added live **Font Diagnostics** in Settings showing each resolved slot's family/face name, file path, TTC face index, original and delivered sizes, source format, load status badge, and skip/fallback reason, plus an on-demand refresh action.
- **Complete terminal keyboard shortcuts & screenshot / image / file import**:
  - Added a capture-phase shortcut dispatcher (`resolveTerminalShortcutAction`) with strict CJK IME composition protection (`event.isComposing || event.keyCode === 229`) and guaranteed Paseo host shortcut pass-through (`Cmd+W`, `Cmd+Shift+W`, `Cmd+Shift+T`, `Cmd+1`–`Cmd+9`, `Cmd+K`, `Cmd+Shift+F`, `Cmd+,`, `Cmd+B`, `Cmd+E`, `Cmd+[`/`]`, `Cmd+\`).
  - Fixed macOS editing/navigation shortcuts (`Cmd+Left` -> `\x01`, `Cmd+Right` -> `\x05`, `Cmd+Backspace` -> `\x15`, `Option+Left` -> `\x1bb`, `Option+Right` -> `\x1bf`, `Option+Backspace` -> `\x1b\x7f`, `Option+Enter` -> `\x1b\r`).
  - Added `Shift+Enter` multiline newline support for Claude Code (`claude`), Codex (`codex`), and Antigravity CLI (`agy`): passes through native Kitty keyboard protocol (`\x1b[13;2u`) when active and emits `\x1b\r` in legacy mode.
  - Preserved bare `Ctrl+V` (`0x16`) pass-through to the PTY on both macOS and Linux/Windows (while `Cmd+V` on macOS and `Ctrl+Shift+V` on Linux/Windows handle clipboard paste and screenshot import).
  - Owned search (`Cmd+F` on macOS, `Ctrl+Shift+F` on Linux/Windows) without colliding with Paseo's `Cmd+Shift+F` Focus Mode, plus `Cmd+Shift+K` / `Ctrl+Shift+L` clear scrollback, `Cmd+C` / `Ctrl+Shift+C` smart copy (never stealing `Ctrl+C` SIGINT), `Cmd+A` guard, and `Cmd`/`Ctrl` + `=`/`+`/`-`/`0` live terminal zoom (`8`–`36` px) without restarting the PTY.
  - Added capture-phase clipboard image/screenshot `paste` and container `dragover`/`dragleave`/`drop` file import with safe POSIX/Windows shell quoting (`shellQuoteTerminalPath`) and bracketed paste framing (`\x1b[200~...\x1b[201~`).
  - Added daemon-side temp attachment store (`server/attachment-store.ts`) and `GAF\x01` top-level `Uint8Array` attachment chunk framing (`shared/attachment-frame.ts`) with verified local-path fast-path (`ghostty.attachment.verify-local`) and 2 MiB chunked remote upload (`ghostty.attachment.upload-chunk`, up to 24 MiB per file, 128 MiB oldest-first quota, 16 concurrent uploads, 30 min TTL, `0o700` temp directory, `0o600` files, atomic `.part` rename, and PNG/JPEG/GIF/WEBP magic-byte extension sniffing).

### Changed

- **Clean single-menu-entry Paseo architecture**:
  - Removed dynamic `terminal-2`..`terminal-9` overflow panel registrations so Paseo's `+` New Tab menu always displays a single **Ghostty Terminal** entry (with `+ -> Ghostty Terminal` natively opening unlimited separate top-level tabs) and added startup cleanup (`clearLegacyOverflowPanels`) for any legacy `paseo.ghostty.overflowPanels.*` keys.
  - Fixed `isPanelBusy()` to treat initial mount, font loading, connecting, connected, and handover states as busy rather than idle.
  - Made Paseo `Terminal` takeover subscription (`ghostty.launch.events`) reactively track primary panel occupancy (`subscribePanelOccupancyChange`), excluding already-busy workspaces so a second Paseo `Terminal` launch never creates an unattached zombie PTY or overwrites an active Ghostty tab.
  - Kept the 1-tab-per-terminal layout with zero internal sub-tab bar and zero host-overlay floating toasts (using dismissible inline notices throughout panels and settings).

## Earlier Milestones

- **GPU-accelerated Ghostty WASM terminal pane (`restty@0.3.0`)**: Deterministic `autoInit: false` WebGPU/WebGL2 initialization, full-bleed 4-edge HiDPI DPR scaling, Paseo `<RetainedPanel display: none>` pause/restore without `10x4` grid collapse, automatic context-loss and stalled draw-loop watchdog recovery, Minimal Mode (default on), Paseo theme sync + built-in/custom Ghostty themes, and bilingual `en` / `zh-CN` UI.
- **Framed binary PTY streaming (`GTF\x01`) & hardened backend**: 24-byte offset-indexed `Uint8Array` streaming frames, explicit `initial` / `reconstruct` / `continue` subscription modes, `replyId`-deduplicated startup handshake with `STREAM_FLAG_STARTUP_PROBE` primary promotion, wrapped-ring gap-free reconnect (`decideGapRecovery`), isolated per-viewer backpressure overflow, double-buffered off-screen atomic handover with `confirm-handover`, dynamic `node-pty` + isolated `python3 -I -S` PTY fallback, and verified `$N` session-local `tmux` integration.
- **Zero-CDN offline fonts & opt-in 2-phase Paseo Terminal takeover**: Server-only Brotli-compressed MIT `Symbols Nerd Font` and SIL OFL 1.1 `Noto Emoji` / `Noto Sans Symbols 2` (`THIRD_PARTY_LICENSES.md`), descriptor-relative `dirfd` host font discovery, and opt-in `terminal.create.before` 2-phase local Unix IPC takeover with packaged Electron wrapper preservation and `claimId`-verified settlement.
- **GitHub Actions CI/CD verification**: Strict no-DOM `tsc`, PNG/SVG asset validation, real `@getpaseo/server` `compileDirectoryPlugin` verification, Vitest unit/integration/lifecycle suite, clean `--omit=dev` production fixture + 9-module client sandbox + real `plugin-process.js` worker IPC smoke on Ubuntu and macOS, and real headless Chromium browser E2E over private `--remote-debugging-pipe`.
