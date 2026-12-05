Ghostty brings a GPU-accelerated WebAssembly terminal panel to Paseo workspaces, powered by Ghostty's `libghostty-vt` engine. Open interactive shells right alongside your editors and coding agents with crisp typography, offline fonts, and seamless clipboard image import.

## Highlights

- **GPU-accelerated WebAssembly terminal**: Powered by `restty` (`libghostty-vt` WASM) with WebGPU and automatic WebGL2 fallback, 1:1 physical-pixel canvas snapping, integer-advance `NEAREST` rendering, grayscale stem-contrast optimization, WebGPU linear alpha blending, and automatic recovery from GPU context loss or stalled frames.
- **Balanced CJK and Latin typography offline**: Automatically discovers local fonts up to 256 MiB on the daemon host (including paired primary Bold, Italic, and Bold Italic faces for macOS `SF Mono`, `Menlo`, Nerd Fonts, `PingFang SC`, `Songti`, and Linux CJK families) using streaming TTC header inspection, single-face extraction, and 2 MiB chunked transfer with SHA-256 verification. Ships with bundled `Symbols Nerd Font`, `Noto Color Emoji`, and `Noto Sans Symbols 2` for out-of-the-box Powerline, Nerd icons, Emoji, and symbols with zero CDN requests.
- **Universal terminal keyboard engine**: Full Kitty Keyboard Protocol (`CSI u`), xterm `modifyOtherKeys`, `DECCKM`, and complete `Alt`/`Ctrl` encoding so every current and future shortcut in `claude`, `codex`, `agy`, `vim`, and `tmux` works automatically, alongside CJK IME protection, live zoom, whole-terminal search (`Cmd+F` / `Ctrl+Shift+F`), clear scrollback (`Cmd+Shift+K` / `Ctrl+Shift+L`), and a Paseo-themed right-click menu (**Copy**, **Paste**, **Find**, **Clear**).
- **Cross-OS screenshot paste and file drag-and-drop**: Paste screenshots from Windows (`Win+V`, Snipaste, ShareX, Explorer) or macOS clipboard tools (Paste, Maccy, Raycast, CleanShot, Finder) or drag and drop files directly into the terminal. Local files resolve directly without uploading; clipboard images and remote files stream safely to a private daemon temp folder and insert daemon-OS-aware paths.
- **Clean Paseo workspace integration**: Registers a single **Ghostty** entry in Paseo's `+` menu, opens edge-to-edge in Minimal Mode by default, reveals a compact multi-session switcher strip only when two or more concurrent sessions run inside the panel (staying hidden at `0px` for a single session and auto-hiding again at one session), syncs automatically with Paseo light/dark themes (plus built-in and custom Ghostty themes), supports optional `tmux` attachment, and offers opt-in Paseo Terminal takeover.
- **Bilingual interface**: Complete English (`en`) and Simplified Chinese (`zh-CN`) UI, including a live **Font Diagnostics** view in settings.

## Settings

Configure preferences under **Settings > Plugins > Ghostty** (stored at host scope with conflict detection):

- **Appearance**: Theme mode (`paseo`, `builtin`, `custom`), built-in and custom Ghostty themes, Minimal Mode (hide top toolbar), resize overlay.
- **Fonts & Typography**: Primary font family, font size (`8` to `36` px), optional custom font path, CJK font family, CJK scale, line height, cell width, ligatures, optional font hinting (default off), and live **Font Diagnostics**.
- **Terminal & `tmux`**: GPU renderer (`auto`, `webgpu`, `webgl2`), scrollback buffer (`1` to `100` MB), default shell, macOS Option as Meta, and `tmux` auto-attach/prefix.
- **Paseo Integration**: Toggle the workspace header **Ghostty** button and optional **Launch Paseo Terminals in Ghostty** takeover for interactive client terminal launches (`PASEO_GHOSTTY_BYPASS=1` opts out per command; agent, script, and worktree terminals are never affected).

## Requirements

- Paseo `>= 0.18.0`
- Desktop or web Paseo host with WebGPU or WebGL2 support
- POSIX daemon host (macOS or Linux) for PTY shells
- Optional: `tmux` for session attachment; system `python3` as an isolated PTY fallback when native `node-pty` is unavailable

## Privacy and local access

Ghostty communicates strictly between your Paseo client and daemon host with zero telemetry and zero external font CDN requests:

- **Shell & `tmux` execution**: Spawns your configured shell, daemon-configured Paseo terminal profiles (resolved by profile ID on the daemon), or `tmux` inside the workspace directory.
- **Local font discovery**: Reads standard system/user font directories (plus an explicit host-configured custom font path) using descriptor-relative no-follow checks and opaque server-issued IDs.
- **Temporary attachments**: Clipboard images and remote dropped files are stored in a private daemon temp directory (`0o700` dir, `0o600` files, 24 MiB max per file, 128 MiB quota, 30-minute auto-expiry, cleaned on exit).
- **Host settings**: Preferences are saved through Paseo's built-in host settings storage.

## Limitations

- **Desktop and web only**: Mobile clients (iOS and Android) show an informational fallback notice.
- **POSIX daemon hosts**: Targets macOS and Linux daemons; native Windows ConPTY is not currently supported.
- **Host shortcuts**: Global Paseo shortcuts (`Cmd+K`, `Cmd+W`, `Cmd+T`, `Cmd+Shift+F`, `Cmd+1` to `Cmd+9`) remain owned by Paseo.

For full documentation, keyboard shortcuts, changelog, and architecture details, visit the [GitHub repository](https://github.com/jjayjackie/Ghostty#readme).
