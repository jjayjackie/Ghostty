Ghostty 终端为 Paseo 工作区提供基于 WebAssembly 与 GPU 加速的 Ghostty 终端面板。你可以从任意工作区的标签页菜单或命令中心打开该面板，直接在对应工作区目录中运行交互式 Shell，并与智能体和编辑器并排协同工作。

## 工作原理

客户端面板集成了 `restty`，内部运行编译为 WebAssembly 的 Ghostty `libghostty-vt` 终端状态机，并通过 WebGPU（不可用时自动回退至 WebGL2）渲染字形。WASM 二进制已直接内联在插件包中，运行时无需访问外部网络。

在 Paseo 守护进程主机上，插件服务端会在所选工作区目录中启动真实的 POSIX 伪终端（PTY）会话。终端输出通过 Paseo 的 `Uint8Array` 二进制流式传输订阅帧实时推送到客户端，键盘输入与窗口尺寸变化通过类型化 RPC 调用传输并提供输入背压错误反馈。每个会话维护单调字节偏移回放缓冲区，标签页重连时可从上次接收的字节偏移精确续传而不重复输出；发生偏移断层或背压溢出时则自动重新同步。

为保证离线可用性与渲染一致性，字体由守护进程主机本地发现，经由文件描述符与字体魔数校验后，通过服务端签发的不透明字体 ID 与修订号按需传输给 GPU 文本整形器，不向任何外部 CDN 发起字体请求。

## 运行要求

- Paseo `>= 0.18.0`
- 支持 WebGPU 或 WebGL2 的桌面端或网页端 Paseo 客户端（macOS、Linux 或 Windows 桌面应用 / 浏览器）
- POSIX 守护进程主机（macOS 或 Linux），用于创建 PTY Shell 会话
- 可选：若启用 `tmux` 会话发现或附加功能，守护进程主机需已安装 `tmux`
- 可选：当原生 `node-pty` 不可用时，守护进程主机可使用标准系统路径中的 `python3`（`/usr/bin/python3`、`/opt/homebrew/bin/python3`、`/usr/local/bin/python3` 或 `/bin/python3`）作为隔离式 PTY 回退方案

## 功能与设置

- 支持从工作区 `+` 标签页菜单或命令中心（打开 Ghostty 终端）快速创建终端面板。
- 支持 WebGPU / WebGL2 渲染后端切换（`auto`、`webgpu`、`webgl2`）、工具栏 **重载渲染** 操作、编程连字、字体微调、Kitty 图形协议图像显示、跟随光标的 IME 输入法组合、OSC 8 超链接以及全终端搜索。
- 提供健壮的会话生命周期控制：原子化重启与 `tmux` 切换（新会话启动失败时保持当前 Shell 不受影响）、工具栏显式 **结束** 按钮以及分离会话宽限租约自动回收机制。
- 提供三种主题模式：自动同步当前 Paseo 主题（自适应深色与浅色界面）、内置 Ghostty 配色方案（如 TokyoNight、Catppuccin Mocha、Gruvbox Dark、Dracula、Nord 等）或自定义 Ghostty 主题配置文本。
- 在 **设置 > 插件 > Ghostty 终端** 中提供主机级配置项：
  - **渲染器**：`auto`、`webgpu` 或 `webgl2`（新建终端标签页或重载渲染器后生效）
  - **主题模式**：`paseo`、`builtin` 或 `custom`
  - **内置主题** 与 **自定义主题文本**：选择预置 Ghostty 主题或粘贴 Ghostty 配色键值对
  - **字体族**、**字号**（`8` 至 `36` px）、**自定义字体路径**（仅从主机设置读取）、**编程连字** 与 **字体微调**
  - **回滚缓冲区**：`1` 至 `100` MB（新建终端标签页或重载渲染器后生效）
  - **默认 Shell**：可选指定 Shell 可执行文件路径（默认使用守护进程主机的登录 Shell）
  - **tmux 自动附加** 与 **tmux 会话前缀**：按会话 ID 附加现有 `tmux` 会话，或自动创建并附加防冲突的工作区专属 `tmux` 会话
  - **macOS Option 作为 Meta 键** 与 **调整尺寸浮层**：控制 Option 键 Meta 转义序列以及缩放时的行列尺寸提示
- 完整支持英文与简体中文（`zh-CN`）双语界面。

## 本地访问与透明度说明

本插件仅在你的 Paseo 客户端与 Paseo 守护进程主机之间通信，不包含第三方统计，也不会向外部 CDN 请求字体：

- **进程执行**：在目标工作区目录中通过 `node-pty` 或受隔离的系统 `python3`（`-I -S`）PTY 辅助进程启动你配置的 Shell（或在启用时附加 `tmux`），并在查询可用会话时执行 `tmux list-sessions`。
- **文件系统读取**：在规范目录约束、`O_NOFOLLOW` 与字体文件头校验下扫描守护进程主机的标准系统与用户字体目录（以及主机设置中显式指定的自定义字体文件），向 WebGPU / WebGL2 渲染器提供本地 `.ttf`、`.otf` 和 `.ttc` 字体。客户端仅通过服务端下发的不透明 ID 与修订号读取字体，无法请求任意路径。
- **配置存储**：通过 Paseo 内置的主机级设置存储保存插件偏好。

## 使用限制

- **仅限桌面端与网页端**：WebGPU / WebGL2 画布渲染仅在桌面端和网页端主机上可用；移动端客户端（iOS 与 Android）会显示说明性的回退视图。
- **不替换内置终端快捷键**：Paseo 原生的 `Ctrl+Shift+T` 内置终端保持独立，本插件作为额外的工作区面板注册。
- **宿主保留快捷键**：Paseo 与 Electron 的全局快捷键（如 `Cmd+K`、`Cmd+W`、`Cmd+T` 以及 `Cmd+1` 至 `Cmd+9`）仍由宿主应用接管。
- **POSIX 守护进程主机**：服务端 PTY 会话支持 macOS 与 Linux 守护进程，当前版本暂不支持 Windows 原生 ConPTY。

更多仓库文档、快捷键行为与架构设计说明请参阅 [GitHub 仓库主页](https://github.com/jjayjackie/paseo-ghostty-terminal#readme)。
