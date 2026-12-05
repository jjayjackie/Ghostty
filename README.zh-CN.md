<div align="center">

<img src="assets/icon.png" alt="Ghostty for Paseo" width="88" height="88" />

<h1>Ghostty for Paseo</h1>

<p>面向 <a href="https://paseo.sh">Paseo</a> 工作区的 GPU 加速 <strong>Ghostty WebAssembly</strong> 终端 —— 锐利字体渲染、离线中英与图标字体、通用终端快捷键引擎、开箱即用的截图粘贴。</p>

<p>
  <a href="https://github.com/jjayjackie/Ghostty/actions/workflows/ci.yml"><img src="https://github.com/jjayjackie/Ghostty/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Paseo-%3E%3D%200.18.0-6366f1" alt="Paseo >= 0.18.0" />
  <img src="https://img.shields.io/badge/Renderer-WebGPU%20%2F%20WebGL2-0ea5e9" alt="WebGPU / WebGL2" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-22c55e" alt="MIT License" /></a>
</p>

<p>
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

<p>
  <a href="#核心特性">核心特性</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#快捷键">快捷键</a> ·
  <a href="#设置项">设置项</a> ·
  <a href="docs/ARCHITECTURE.md">架构文档</a> ·
  <a href="CHANGELOG.md">更新日志</a>
</p>

<br />

<img src="assets/screenshot-main.png" alt="Paseo 中的 Ghostty 终端面板" width="100%" />

</div>

---

## 核心特性

- **GPU 加速与锐利字形：** 基于 WebGPU/WebGL2 运行 `libghostty-vt` WASM，支持 1:1 物理像素画布对齐、整数步进 `NEAREST` 采样、笔画对比度增强及 GPU 异常自动恢复。
- **原生级中英混排与图标：** 自动校准中英文字体比例并配对交付主字体真实粗体、斜体与粗斜体字面（支持 `SF Mono`、`Menlo`、`Hack Nerd Font Mono`、`PingFang SC` 及最高 256 MiB TTC 流式单字面抽离与 2 MiB 分片传输），并内置零 CDN 的 Nerd Fonts、Powerline 与彩色 Emoji。
- **通用终端快捷键引擎：** 完整实现 Kitty 键盘协议（`CSI u`）、xterm `modifyOtherKeys`、`DECCKM` 与全量 `Alt`/`Ctrl` 组合编码 —— `claude`、`codex`、`agy`、`vim`、`tmux` 的所有现有及未来快捷键均开箱即用。
- **丝滑的截图与文件导入：** 支持 Windows（`Win+V`、Snipaste、ShareX）与 macOS 剪贴板工具（Paste、Maccy、Raycast、CleanShot、PixPin）截图粘贴及文件拖放，全面兼容本地与远端主机。
- **极简的 Paseo 原生体验：** Paseo `+` 菜单中仅保留单一 **Ghostty** 入口，默认无边框精简模式，内置自动显隐多会话切换条（单会话 `0px` 隐藏；通过 `Terminal`、配置档或已可见时点击顶栏 **Ghostty** 启动 2 个及以上并发会话时自动出现紧凑 `[标题 ×]` + `[+]` 栏，回落至 1 个会话自动隐藏），自动同步 Paseo 主题，提供主题化右键菜单（**复制**、**粘贴**、**搜索**、**清屏**）且绝不弹出遮挡顶栏的悬浮 Toast。
- **双语界面与内置诊断：** 原生支持简体中文与英文界面，设置页内置实时 **字体诊断** 视图。

<p align="center">
  <img src="assets/screenshot-multisession.png" alt="Paseo 中的 Ghostty 多会话切换条与智能体 CLI" width="100%" />
</p>

---

## 快速开始

```bash
paseo plugin install https://github.com/jjayjackie/Ghostty
```

1. 在 **Paseo**（`>= 0.18.0`，macOS 或 Linux 守护进程）中打开任意工作区。
2. 点击 **`+` → Ghostty**、工作区顶栏 **Ghostty** 快捷按钮，或按 `Cmd+K` / `Ctrl+K` 运行 **打开 Ghostty**。
3. 前往 **设置 → 插件 → Ghostty** 自定义主题、字体排版、`tmux` 或 Paseo 终端接管。

---

## 快捷键

内置完整的 **Kitty 键盘协议（`CSI u`）**、xterm **`modifyOtherKeys`** 与 **`DECCKM`**，可将各类智能体 CLI 快捷键（`Shift+Enter`、`Alt+M`、`Ctrl+/`、`Ctrl+Shift+*` 等）原生传递给终端，同时自动避让中文 IME 输入法与 Paseo 全局快捷键。

| 操作 | macOS | Windows / Linux |
| --- | --- | --- |
| 搜索回滚内容 | `Cmd+F` | `Ctrl+Shift+F` |
| 复制选中内容 | `Cmd+C` 或右键 **复制** | `Ctrl+Shift+C` 或右键 **复制** |
| 粘贴文本或截图 | `Cmd+V`、`Ctrl+V`（图片）或右键 **粘贴** | `Ctrl+V`、`Ctrl+Shift+V` 或右键 **粘贴** |
| 清空回滚记录 | `Cmd+Shift+K` 或右键 **清屏** | `Ctrl+Shift+L` 或右键 **清屏** |
| 缩放 / 重置字号 | `Cmd+=` / `Cmd+-` / `Cmd+0` | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` |
| 多行换行（`claude` / `codex` / `agy`） | `Shift+Enter` / `Option+Enter` | `Shift+Enter` / `Alt+Enter` |
| 行首行尾与按词编辑 | `Cmd`/`Option` + `←`/`→`/`⌫` | Shell / TUI 原生 |

---

## 设置项

<p align="center">
  <img src="assets/screenshot-settings.png" alt="Paseo 中的 Ghostty 设置页" width="100%" />
</p>

开箱即用的合理默认值无需手动调参：默认开启 **精简模式**、**同步 Paseo 主题**、始终启用的 **四级锐化渲染**（默认关闭 **字体微调** 以避免 TrueType 字节码字形伪影）及 **中英字体自动校准**，并附带实时 **字体诊断** 面板。

<details>
<summary><strong>完整设置项参考（22 项主机级配置）</strong></summary>

<br />

| 设置项 | 可选值 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `renderer` | `auto` \| `webgpu` \| `webgl2` | `auto` | GPU 渲染后端（`auto` 优先 WebGPU）。 |
| `themeMode` | `paseo` \| `builtin` \| `custom` | `paseo` | 自动同步 Paseo 主题、使用内置 Ghostty 配色或自定义配色文本。 |
| `builtinTheme` | `string` | `TokyoNight` | 内置主题方案（TokyoNight、Catppuccin Mocha、Gruvbox Dark、Dracula、Nord 等）。 |
| `customThemeText` | `string`（最大 16 KiB） | `""` | 自定义 Ghostty 配色语法（`background = ...`、`palette = 0=...`）。 |
| `fontFamily` | `string` | `JetBrains Mono` | 在守护进程主机上优先匹配的等宽主字体族。 |
| `fontSize` | `8`–`36` | `14` | 终端字号（像素）。 |
| `customFontPath` | `string` | `""` | 可选的守护进程主机本地 `.ttf` / `.otf` / `.ttc` 绝对路径。 |
| `cjkFontFamily` | `string` | `""` | 可选的中文字体覆盖（留空则自动发现）。 |
| `cjkFontScale` | `0.75`–`1.35` | `1.0` | 在中英自动光学缩放基础上的微调倍率。 |
| `lineHeight` | `0.9`–`1.8` | `1.0` | 行高倍率（实时生效，无需重载 GPU）。 |
| `cellWidth` | `0.85`–`1.25` | `1.0` | 单元格宽度倍率（实时生效，无需重载 GPU）。 |
| `ligatures` | `boolean` | `true` | 开启编程连字。 |
| `fontHinting` | `boolean` | `false` | 可选开启 `restty` 字体微调偏好（默认关闭以避免 TrueType 字节码字形伪影；四级锐化渲染始终开启）。 |
| `scrollbackMb` | `1`–`100` | `10` | 客户端 Ghostty 回滚缓冲区大小上限（MB）。 |
| `defaultShell` | `string` | `""` | 可选的 Shell 可执行文件路径（留空则使用守护进程登录 Shell）。 |
| `tmuxAutoAttach` | `boolean` | `false` | 自动附加或创建工作区专属 `tmux` 会话。 |
| `tmuxSessionPrefix` | `string` | `paseo` | 开启 `tmuxAutoAttach` 时的会话名前缀。 |
| `macOptionIsMeta` | `boolean` | `true` | 将 macOS `Option+键` 发送为 `Esc` Meta 转义序列。 |
| `showResizeOverlay` | `boolean` | `true` | 调整尺寸时短暂显示当前行列数浮层。 |
| `minimalMode` | `boolean` | `true` | 隐藏顶部状态与操作工具栏，提供纯净无边框终端画布。 |
| `showHeaderLauncher` | `boolean` | `true` | 在工作区顶栏显示一键 **Ghostty** 快捷按钮（面板隐藏时切换聚焦；已可见时新建并发会话）。 |
| `useGhosttyForPaseoTerminal` | `boolean` | `false` | 将交互式 Paseo 终端与 `Terminal profiles` 启动路由至 Ghostty（设置 `PASEO_GHOSTTY_BYPASS=1` 可按次跳过，不影响智能体/脚本/工作树终端）。 |

</details>

---

## 更多文档与许可

- [架构概览](docs/ARCHITECTURE.md) — 双端编译边界、GPU 渲染、键盘引擎、字体管线、临时附件存储与 CI 验证
- [更新日志](CHANGELOG.md) — 版本演进与最新改进记录
- [第三方字体许可](THIRD_PARTY_LICENSES.md) — 服务端内置 MIT `Symbols Nerd Font` 与 SIL OFL 1.1 `Noto` 字体许可
- [MIT 开源许可](LICENSE)

<details>
<summary>Fork 或发布至 npm 的说明</summary>

本仓库默认配置 `"private": true`，适用于通过 `paseo plugin install` 直接从 Git 安装。如需 Fork 并发布至 npm，请按 Paseo 插件发布规范将 `"private"` 改为 `false`，从 `paseo-plugin.json#build` 中移除 `["npm", "ci", "--omit=dev", "--ignore-scripts"]`（保留 `["node", "scripts/patch-restty-types.mjs"]`），并生成 `npm-shrinkwrap.json`。

</details>
