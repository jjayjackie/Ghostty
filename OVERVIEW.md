Ghostty Terminal adds a GPU-accelerated terminal workspace panel to Paseo, powered by the Ghostty terminal emulation engine compiled to WebAssembly. You can open it from any workspace tab menu or the Command Center to run interactive shells in that workspace directory alongside your agents and editors.

## How it works

The client panel embeds `restty`, which runs Ghostty's `libghostty-vt` WebAssembly terminal state machine and renders glyphs with WebGPU (falling back automatically to WebGL2). Renderer initialization is explicitly awaited before terminal streaming begins, and the WASM binary is bundled inside the plugin with no external runtime fetches.

On the Paseo daemon host, the plugin server spawns real POSIX pseudoterminal (PTY) sessions in the selected workspace directory and verifies startup or `tmux` attach readiness before handing off the session. Terminal output flows to the client through Paseo's binary streaming `Uint8Array` subscription frames wrapped in a compact 24-byte offset header, while keyboard input and resize events travel over typed RPC calls with input backpressure reporting. Reconnecting tabs deduplicate already-applied bytes without duplicating output, and per-viewer overflow recovery keeps slow subscribers isolated from healthy viewers.

To keep rendering offline and predictable, fonts are discovered locally on the daemon host with nonblocking descriptor checks and font-header validation, paired with server-bundled MIT `Symbols Nerd Font` and SIL OFL 1.1 `Noto Emoji` and `Noto Sans Symbols 2` assets for out-of-the-box Powerline separators, Nerd Fonts icons, Color Emoji, and Unicode symbols, and streamed to the GPU text shaper on demand through opaque server-issued IDs and revisions. No CDN font requests are made.

## Requirements

- Paseo `>= 0.18.0`
- Desktop or web Paseo host with WebGPU or WebGL2 support (macOS, Linux, or Windows desktop browser / Electron client)
- POSIX daemon host (macOS or Linux) for PTY shell spawning
- Optional: `tmux` installed on the daemon host if you enable `tmux` session discovery or attachment
- Optional: `python3` in a standard system location (`/usr/bin/python3`, `/opt/homebrew/bin/python3`, `/usr/local/bin/python3`, or `/bin/python3`) as a hardened isolated PTY fallback when native `node-pty` is unavailable

## Capabilities and settings

- Open Ghostty Terminal panes from the workspace `+` tab menu, the optional one-click workspace header **Ghostty** button, or the Command Center (`Open Ghostty Terminal` and per-profile Ghostty launcher commands).
- Launch Paseo `Terminal profiles` directly inside Ghostty Terminal and run multiple concurrent workspace shells with a strict 1-tab-per-terminal Paseo layout (without any nested sub-tab bar inside the terminal). Clicking the workspace header **Ghostty** button, running **Open Ghostty Terminal**, or launching a profile while a Ghostty tab is active opens a new top-level Paseo tab using stable overflow panel slots (`Ghostty Terminal 2` through `Ghostty Terminal 9`).
- GPU rendering with selectable backend (`auto`, `webgpu`, or `webgl2`), automatic recovery from GPU context loss or stalled frames, explicit **Reload GPU** renderer reinitialization, programming ligatures, font hinting, offline Powerline, Nerd Fonts icon, Color Emoji, and Unicode symbol rendering, Kitty Graphics Protocol image rendering, cursor-anchored IME composition, OSC 8 hyperlinks, and whole-terminal search.
- Resilient session controls and non-blocking inline feedback: startup-verified atomic restart and `tmux` switching (the active shell stays untouched until the replacement stream is live), an acknowledged **End** button to close the PTY immediately, panel-scoped cleanup of abandoned detached sessions when reopening a closed tab without interrupting other active or retained tabs, and inline notices and errors inside the panel and settings screens with zero host-overlay toasts.
- Three theme modes: automatic sync with the active Paseo theme (adapting to light and dark surfaces), built-in Ghostty color schemes (such as TokyoNight, Catppuccin Mocha, Gruvbox Dark, Dracula, and Nord), or custom Ghostty palette configuration text.
- Host-scoped settings under **Settings > Plugins > Ghostty Terminal** with field-level remote conflict detection:
  - **Renderer**: `auto`, `webgpu`, or `webgl2` (applies on new tabs or after reloading the GPU renderer)
  - **Theme mode**: `paseo`, `builtin`, or `custom`
  - **Built-in theme** and **Custom theme text**: choose a bundled Ghostty theme or paste custom Ghostty theme key-value lines
  - **Font family**, **Font size** (`8` to `36` px), **Custom font path** (host-configured only), **Ligatures**, and **Font hinting**
  - **Scrollback buffer**: `1` to `100` MB (applies on new tabs or after reloading the GPU renderer)
  - **Default shell**: optional shell executable path (defaults to the daemon login shell)
  - **tmux auto-attach** and **tmux session prefix**: attach existing `tmux` sessions by session ID or automatically attach/create collision-resistant workspace-scoped sessions (preserving legacy workspace sessions automatically)
  - **macOS Option as Meta** and **Resize overlay**: toggle Option-key Meta escape sequences and dimension hints while resizing
  - **Minimal Mode (Hide Top Toolbar)** (default on): hides the top status and action toolbar for an edge-to-edge terminal canvas; turn off whenever you want renderer status, grid size, theme, Profiles, `tmux`, and session controls visible, or use Command Center actions (`Toggle Minimal Mode`, `Toggle Paseo Terminal Takeover`, `Open Ghostty Settings`, and per-profile launchers) when both minimal mode is on and the workspace header button is hidden
  - **Launch Paseo Terminals in Ghostty** and **Show workspace header launcher**: optionally route interactive Paseo `Terminal` and `Terminal profiles` launches (`source === "client"`) into Ghostty Terminal via a 2-phase post-hook private local IPC commit triggered through Paseo's official `terminal.create.before` hook when a GPU-capable Paseo desktop or web renderer capable of opening panels is actively connected for that workspace (never affecting agent, script, or worktree terminals, and bypassable by CLI or SDK callers via `PASEO_GHOSTTY_BYPASS=1`), and toggle the one-click workspace header button
- Localized interface in English and Simplified Chinese (`zh-CN`).

## Local access and transparency

This plugin operates strictly between your Paseo client and your Paseo daemon host with no third-party telemetry or external font CDN requests:

- **Process execution**: spawns your configured login shell, daemon-configured Paseo terminal profile commands (resolved strictly on the daemon by profile ID, never arbitrary client-supplied commands), or `tmux` when requested inside the workspace directory via `node-pty` or a hardened isolated system `python3` (`-I -S`) PTY helper, and runs `tmux list-sessions` / `tmux has-session` when querying or attaching `tmux` sessions.
- **Paseo daemon configuration and opt-in 2-phase terminal launch takeover**: reads Paseo's configured `terminalProfiles` via `paseo.config.get()` so your profiles can be launched inside Ghostty Terminal. When **Launch Paseo Terminals in Ghostty** (`useGhosttyForPaseoTerminal`) is explicitly enabled (off by default), the plugin registers Paseo's `terminal.create.before` hook solely for interactive `source === "client"` launches with empty initial input when a GPU-capable Paseo desktop or web renderer able to open panels is actively connected for the target workspace. No PTY is spawned inside the hook; instead, the hook stages a single-use token on a private local Unix IPC socket and returns a wrapper command so takeover defers spawning until all Paseo hooks pass and Paseo executes the wrapper. The wrapper then commits over private local IPC with the authoritative final hook environment to spawn the workspace shell or configured profile in Ghostty, exiting cleanly only after the handoff is accepted and failing visibly with a non-zero exit code on rejection or timeout rather than silently exiting zero. Agent, script, and worktree terminals are never intercepted, and CLI or SDK callers can opt out per invocation with `PASEO_GHOSTTY_BYPASS=1`.
- **Filesystem reads**: scans standard system and user font directories on the daemon host (plus any explicit custom font file configured in host settings) using streaming directory reads, canonical path containment, `O_NOFOLLOW` / `O_NONBLOCK`, and font-header checks to serve local `.ttf`, `.otf`, and `.ttc` fonts alongside the server-bundled MIT `Symbols Nerd Font` and SIL OFL 1.1 `Noto Emoji` / `Noto Sans Symbols 2` assets (`THIRD_PARTY_LICENSES.md`). Clients only request fonts by opaque server-issued IDs and revisions, never arbitrary paths.
- **Stored settings**: saves host-scoped plugin preferences through Paseo's built-in settings storage.

## Limitations

- **Desktop and web only**: WebGPU and WebGL2 canvas rendering is available on desktop and web hosts. Mobile clients (iOS and Android) display a fallback message instead of an interactive GPU terminal.
- **Built-in terminal coexistence**: By default, Paseo's built-in `Ctrl+Shift+T` terminal panel remains separate while Ghostty Terminal registers as an additional workspace panel. Enabling **Launch Paseo Terminals in Ghostty** routes interactive client terminal launches (`source === "client"`) into Ghostty Terminal via a 2-phase post-hook private local IPC commit only while a GPU-capable desktop or web renderer able to open panels is connected for that workspace (failing visibly rather than exiting silently on rejection or timeout), without modifying agent, script, or worktree terminals, and can be bypassed per call with `PASEO_GHOSTTY_BYPASS=1`.
- **Host-owned desktop shortcuts**: Global Paseo and Electron shortcuts (such as `Cmd+K`, `Cmd+W`, `Cmd+T`, and `Cmd+1` through `Cmd+9`) remain owned by the Paseo host application.
- **POSIX daemon hosts**: Server PTY spawning targets macOS and Linux daemons; native Windows ConPTY is not supported in this release.

For repository documentation, keyboard shortcut details, and technical architecture notes, see the [GitHub repository](https://github.com/jjayjackie/paseo-ghostty-terminal#readme).
