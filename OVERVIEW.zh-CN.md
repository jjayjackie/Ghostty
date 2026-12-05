Ghostty 为 Paseo 工作区带来基于 WebAssembly 与 GPU 加速的终端面板，内核采用 Ghostty 的 `libghostty-vt` 引擎。你可以在编辑器与智能体旁直接运行交互式 Shell，享受清晰锐利的字体渲染、离线本地字体支持以及顺畅的剪贴板截图导入体验。

## 核心亮点

- **GPU 加速的 WebAssembly 终端**：基于 `restty`（`libghostty-vt` WASM），支持 WebGPU 与自动 WebGL2 回退、1:1 物理像素画布对齐、整数步进 `NEAREST` 渲染、笔画对比度增强、WebGPU 线性 Alpha 混合，以及 GPU 上下文丢失或渲染停滞后的自动恢复。
- **开箱即用的中英混排离线字体**：自动发现守护进程主机最高 256 MiB 的本地字体并配对交付主字体真实粗体、斜体与粗斜体字面（包括 macOS `SF Mono`、`Menlo`、Nerd Fonts、`PingFang SC`、`Songti` 及 Linux 中文字体），通过流式 TTC 头部解析、单字面抽离与 2 MiB 分片传输（SHA-256 校验）按需加载；内置 `Symbols Nerd Font`、`Noto Color Emoji` 与 `Noto Sans Symbols 2`，零外部 CDN 请求即可完整显示 Powerline、Nerd 图标、彩色 Emoji 与 Unicode 符号。
- **通用终端快捷键引擎与右键菜单**：完整支持 Kitty 键盘协议（`CSI u`）、xterm `modifyOtherKeys`、`DECCKM` 与全量 `Alt`/`Ctrl` 组合编码，使 `claude`、`codex`、`agy`、`vim`、`tmux` 的所有现有及未来快捷键开箱即用，同时具备中文 IME 组合态保护、实时字号缩放、全终端搜索（`Cmd+F` / `Ctrl+Shift+F`）、清空回滚（`Cmd+Shift+K` / `Ctrl+Shift+L`）以及自适应 Paseo 主题的右键菜单（**复制**、**粘贴**、**搜索**、**清屏**）。
- **跨平台截图粘贴与文件拖放导入**：兼容 Windows（`Win+V`、Snipaste、ShareX、资源管理器）与 macOS 剪贴板工具（Paste、Maccy、Raycast、CleanShot、访达）截图粘贴及文件拖放。本地文件经校验后零上传直插路径，剪贴板截图与远端文件安全分片上传至守护进程私有临时目录，并按目标守护进程系统自动转义路径。
- **简洁的 Paseo 工作区集成**：在 Paseo 的 `+` 菜单中仅保留单一 **Ghostty** 入口，默认开启精简无边框画布；单会话时切换栏保持 `0px` 隐藏，打开两个及以上并发会话时自动显示紧凑的多会话切换条（支持切换、关闭与新建，回落至单会话时自动隐藏），自动同步 Paseo 浅色/深色主题（同时提供内置与自定义 Ghostty 配色）、可选 `tmux` 自动附加以及可选的 Paseo 终端接管。
- **完整中英双语界面**：原生支持英文与简体中文，并在设置页提供实时 **字体诊断** 视图。

## 设置项概览

在 **设置 > 插件 > Ghostty** 中可配置主机级偏好（支持远端并发冲突检测）：

- **外观与主题**：主题模式（`paseo`、`builtin`、`custom`）、内置/自定义 Ghostty 主题、精简模式（隐藏顶部工具栏）、缩放尺寸提示。
- **字体与排版**：主字体族、字号（`8` 至 `36` px）、自定义字体路径、中文字体族、中文缩放、行高、单元格宽度、编程连字、可选字体微调（默认关闭）及实时 **字体诊断**。
- **终端与 `tmux`**：GPU 渲染器（`auto`、`webgpu`、`webgl2`）、回滚缓冲区（`1` 至 `100` MB）、默认 Shell、macOS Option 作为 Meta 键、`tmux` 自动附加与前缀。
- **Paseo 集成**：控制工作区顶栏 **Ghostty** 按钮，以及可选开启 **使用 Ghostty 启动 Paseo 终端**（仅影响交互式客户端终端，不影响智能体、脚本与工作树终端，CLI/SDK 可通过 `PASEO_GHOSTTY_BYPASS=1` 按次跳过）。

## 运行要求

- Paseo `>= 0.18.0`
- 支持 WebGPU 或 WebGL2 的桌面端或网页端 Paseo 客户端
- POSIX 守护进程主机（macOS 或 Linux）
- 可选：启用会话附加时需安装 `tmux`；缺少原生 `node-pty` 时自动回退至隔离式系统 `python3` PTY

## 隐私与本地访问说明

本插件仅在你的 Paseo 客户端与守护进程主机间通信，无第三方遥测，不向外部 CDN 请求字体：

- **Shell 与 `tmux` 执行**：在目标工作区目录启动配置的登录 Shell、守护进程配置的 Paseo 终端配置档（严格按配置 ID 在服务端解析）或 `tmux`。
- **本地字体扫描**：通过文件描述符无跟随校验与不透明服务端 ID 扫描系统及用户字体目录（以及主机设置中指定的自定义字体文件）。
- **临时附件存储**：剪贴板截图与远端拖放文件写入守护进程私有临时目录（`0o700` 目录、`0o600` 文件、单文件上限 24 MiB、总配额 128 MiB、30 分钟自动清理并在插件退出时删除）。
- **主机设置存储**：通过 Paseo 内置的主机级设置存储保存插件偏好。

## 使用限制

- **仅限桌面端与网页端**：移动端客户端（iOS 与 Android）会显示说明性的回退提示。
- **POSIX 守护进程主机**：支持 macOS 与 Linux 守护进程，当前版本暂不支持 Windows 原生 ConPTY。
- **宿主保留快捷键**：Paseo 全局快捷键（如 `Cmd+K`、`Cmd+W`、`Cmd+T`、`Cmd+Shift+F`、`Cmd+1` 至 `Cmd+9`）仍由宿主应用接管。

完整文档、快捷键速查、更新日志与架构说明请参阅 [GitHub 仓库主页](https://github.com/jjayjackie/Ghostty#readme)。
