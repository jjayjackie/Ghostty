Ghostty Terminal adds a GPU-accelerated terminal workspace panel to Paseo, powered by the Ghostty terminal emulation engine compiled to WebAssembly. You can open it from any workspace tab menu or the Command Center to run interactive shells in that workspace directory alongside your agents and editors.

## How it works

The client panel embeds `restty`, which runs Ghostty's `libghostty-vt` WebAssembly terminal state machine and renders glyphs with WebGPU (falling back automatically to WebGL2). The WASM binary is bundled inside the plugin with no external runtime fetches.

On the Paseo daemon host, the plugin server spawns real POSIX pseudoterminal (PTY) sessions in the selected workspace directory. Terminal output streams to the client over Paseo's zero-copy binary `Uint8Array` subscription frames, while keyboard input and terminal resize events travel over typed RPC calls. A per-session replay buffer restores recent output when you reconnect or switch back to an existing tab.

To keep rendering offline and predictable, fonts are discovered locally on the daemon host and streamed to the GPU text shaper on demand through opaque font identifiers. No CDN font requests are made.

## Requirements

- Paseo `>= 0.18.0`
- Desktop or web Paseo host with WebGPU or WebGL2 support (macOS, Linux, or Windows desktop browser / Electron client)
- POSIX daemon host (macOS or Linux) for PTY shell spawning
- Optional: `tmux` installed on the daemon host if you enable `tmux` session discovery or automatic attachment
- Optional: `python3` on the daemon host as an automatic PTY fallback when native `node-pty` is unavailable

## Capabilities and settings

- Open Ghostty Terminal panes from the workspace `+` tab menu or via the Command Center (`Open Ghostty Terminal`).
- GPU rendering with selectable backend (`auto`, `webgpu`, or `webgl2`), programming ligatures, font hinting, Kitty Graphics Protocol image rendering, cursor-anchored IME composition, OSC 8 hyperlinks, and whole-terminal search.
- Three theme modes: automatic sync with the active Paseo theme (adapting to light and dark surfaces), built-in Ghostty color schemes (such as TokyoNight, Catppuccin Mocha, Gruvbox Dark, Dracula, and Nord), or custom Ghostty palette configuration text.
- Host-scoped settings under **Settings > Plugins > Ghostty Terminal**:
  - **Renderer**: `auto`, `webgpu`, or `webgl2`
  - **Theme mode**: `paseo`, `builtin`, or `custom`
  - **Built-in theme** and **Custom theme text**: choose a bundled Ghostty theme or paste custom Ghostty theme key-value lines
  - **Font family**, **Font size** (`8` to `36` px), **Custom font path**, **Ligatures**, and **Font hinting**
  - **Scrollback buffer**: `1` to `100` MB
  - **Default shell**: optional shell executable path (defaults to the daemon login shell)
  - **tmux auto-attach** and **tmux session prefix**: optionally attach or create workspace-scoped `tmux` sessions
  - **macOS Option as Meta** and **Resize overlay**: toggle Option-key behavior and dimension hints while resizing
- Localized interface in English and Simplified Chinese (`zh-CN`).

## Local access and transparency

This plugin operates strictly between your Paseo client and your Paseo daemon host with no third-party telemetry or external font CDN requests:

- **Process execution**: spawns your configured login shell (or `tmux` when requested) inside the workspace directory via `node-pty` or a local `python3` PTY helper, and runs `tmux list-sessions` when querying available `tmux` sessions.
- **Filesystem reads**: scans standard system and user font directories on the daemon host (plus any explicit custom font file you configure) to serve local `.ttf`, `.otf`, and `.ttc` fonts to the WebGPU/WebGL2 renderer. Clients only request fonts by opaque server-issued IDs, not arbitrary paths.
- **Stored settings**: saves host-scoped plugin preferences through Paseo's built-in settings storage.

## Limitations

- **Desktop and web only**: WebGPU and WebGL2 canvas rendering is available on desktop and web hosts. Mobile clients (iOS and Android) display a fallback message instead of an interactive GPU terminal.
- **Does not replace the built-in terminal shortcut**: Paseo's built-in `Ctrl+Shift+T` terminal panel remains separate; Ghostty Terminal registers as an additional workspace panel.
- **Host-owned desktop shortcuts**: Global Paseo and Electron shortcuts (such as `Cmd+K`, `Cmd+W`, `Cmd+T`, and `Cmd+1` through `Cmd+9`) remain owned by the Paseo host application.
- **POSIX daemon hosts**: Server PTY spawning targets macOS and Linux daemons; native Windows ConPTY is not supported in this release.

For repository documentation, keyboard shortcut details, and technical architecture notes, see the [GitHub repository](https://github.com/jjayjackie/paseo-ghostty-terminal#readme).
