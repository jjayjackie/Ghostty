Ghostty 终端为 Paseo 工作区提供基于 WebAssembly 与 GPU 加速的 Ghostty 终端面板。你可以从任意工作区的标签页菜单或命令中心打开该面板，直接在对应工作区目录中运行交互式 Shell，并与智能体和编辑器并排协同工作。

## 工作原理

客户端面板集成了 `restty`，内部运行编译为 WebAssembly 的 Ghostty `libghostty-vt` 终端状态机，并通过 WebGPU（不可用时自动回退至 WebGL2）渲染字形。客户端会显式等待渲染器初始化就绪后再建立终端流订阅，且 WASM 二进制已直接内联在插件包中，运行时无需访问外部网络。

在 Paseo 守护进程主机上，插件服务端会在所选工作区目录中启动真实的 POSIX 伪终端（PTY）会话，并在移交会话前验证启动或 `tmux` 附加就绪状态。终端输出通过 Paseo 的 `Uint8Array` 二进制流式传输订阅帧（附带 24 字节偏移帧头）实时推送到客户端，键盘输入与窗口尺寸变化通过类型化 RPC 调用传输并提供输入背压错误反馈。标签页重连时会自动去重已应用的字节偏移而不重复输出，单个慢订阅者的背压溢出恢复相互隔离，不会影响同一会话中的其他健康视图。

为保证离线可用性、字形锐利度与中英混排观感，字体由守护进程主机在非阻塞文件描述符校验、流式 SFNT/TTC 头部解析、确定性 TTC 字面索引选择与单字面 SFNT 抽离机制下本地发现，支持最高 256 MiB 的大体积字体集合（如 macOS 上的 `PingFang.ttc`、`Songti.ttc`、`STHeiti` 以及 `SF-Mono-Regular.otf` 等），并内置开源 MIT 协议的 `Symbols Nerd Font` 与 SIL OFL 1.1 协议的 `Noto Emoji` 和 `Noto Sans Symbols 2` 服务端字体资源以开箱即用地渲染 Powerline 分隔符、Nerd Fonts 图标、彩色 Emoji 与 Unicode 符号。字体通过服务端签发的不透明 ID 与修订号按需单次或 2 MiB 分片二进制传输（支持 SHA-256 完整性校验），结合 1:1 物理像素画布对齐（消除非整数缩放模糊）、默认开启的 DPR 自适应字体微调，以及 `fontSizeMode: "em"` 下的中英文光学缩放自动校准，不向任何外部 CDN 发起字体请求。

## 运行要求

- Paseo `>= 0.18.0`
- 支持 WebGPU 或 WebGL2 的桌面端或网页端 Paseo 客户端（macOS、Linux 或 Windows 桌面应用 / 浏览器）
- POSIX 守护进程主机（macOS 或 Linux），用于创建 PTY Shell 会话
- 可选：若启用 `tmux` 会话发现或附加功能，守护进程主机需已安装 `tmux`
- 可选：当原生 `node-pty` 不可用时，守护进程主机可使用标准系统路径中的 `python3`（`/usr/bin/python3`、`/opt/homebrew/bin/python3`、`/usr/local/bin/python3` 或 `/bin/python3`）作为隔离式 PTY 回退方案

## 功能与设置

- 简洁的单一菜单入口架构：在每个工作区的 `+` 新建标签页菜单中仅注册一个 **Ghostty 终端** 入口（通过 `+` -> **Ghostty 终端** 可由 Paseo 原生打开任意多个独立顶栏标签页，无嵌套内部子标签栏，也不会污染菜单），同时支持可选的工作区顶栏 **Ghostty** 快捷按钮与命令中心操作（打开 Ghostty 终端及按配置启动项）。
- 支持 WebGPU / WebGL2 渲染后端切换（`auto`、`webgpu`、`webgl2`）、GPU 上下文丢失与渲染停滞自动恢复、工具栏 **重载渲染** 操作、1:1 物理像素画布对齐以保持非整数缩放下的锐利文字显示、默认免手动调参的中英混排字体自动校准、编程连字、默认开启的 DPR 自适应字体微调、离线 Powerline 分隔符、Nerd Fonts 图标、彩色 Emoji 与 Unicode 符号渲染、Kitty 图形协议图像显示、跟随光标的 IME 输入法组合、OSC 8 超链接以及全终端搜索。
- 自定义 Paseo 主题右键菜单、完整终端快捷键体系与跨系统截图 / 图片 / 文件导入（面向 `claude`、`codex`、`agy` 等 CLI 工具）：
  - 右键提供自适应当前 Paseo 主题的 **复制**、**粘贴**（同时支持剪贴板图片与纯文本）、**搜索** 与 **清屏** 浮动菜单。
  - 捕获阶段快捷键处理严格避让中文 IME 组合态，并完整保留 Paseo 宿主快捷键（`Cmd+W`、`Cmd+K`、`Cmd+Shift+F`、`Cmd+1` 至 `Cmd+9` 等）。
  - 支持 macOS 行/词编辑快捷键（`Cmd+Left`/`Right`/`Backspace`、`Option+Left`/`Right`/`Backspace`）、多行换行（`Shift+Enter` 自适应 Kitty 键盘协议与传统模式、`Option+Enter`）、`Cmd+F`（macOS）/ `Ctrl+Shift+F`（Linux/Windows）终端搜索（不与 Paseo 专注模式冲突）、`Cmd+Shift+K` / `Ctrl+Shift+L` 清空回滚、智能复制（`Cmd+C` / `Ctrl+Shift+C`）以及实时缩放字号（`Cmd`/`Ctrl` + `=`、`-`、`0`）。
  - 支持 Windows、Linux 与 macOS 剪贴板工具的截图/图片粘贴（捕获阶段 `paste` 优先提取 `image/*` 图片，并在 `Cmd+V`、`Ctrl+V`、`Ctrl+Shift+V` 及右键粘贴时通过异步 `navigator.clipboard.read()` 兜底读取图片，macOS 上无图片时 `Ctrl+V` 仍照常透传 `0x16`）与文件拖放导入：本地路径先经守护进程存在性校验后直接插入，剪贴板图片或远端主机文件自动按 2 MiB 分片上传至守护进程私有临时目录（单文件上限 24 MiB），按目标守护进程系统自动执行安全路径转义与括号粘贴封装。
- 提供健壮的会话生命周期控制与无遮挡内联提示：带就绪验证的原子化重启与 `tmux` 切换（直到新流就绪前始终保留当前 Shell）、需服务端确认的显式 **结束** 按钮、重新打开已关闭标签页时按面板隔离清理遗留分离会话（不影响其他打开或后台保留的标签页），以及完全内联在面板与设置页中的通知和错误提示，不弹出遮挡顶栏的宿主悬浮 Toast。
- 提供三种主题模式：自动同步当前 Paseo 主题（自适应深色与浅色界面）、内置 Ghostty 配色方案（如 TokyoNight、Catppuccin Mocha、Gruvbox Dark、Dracula、Nord 等）或自定义 Ghostty 主题配置文本。
- 在 **设置 > 插件 > Ghostty 终端** 中提供带字段级远端冲突检测的主机级配置项，并附带实时 **字体诊断** 视图（展示各槽位实际字体名、字面名、文件路径、TTC 字面索引、原始与实际传输体积、源格式及加载/回退原因）：
  - **渲染器**：`auto`、`webgpu` 或 `webgl2`（新建终端标签页或重载渲染器后生效）
  - **主题模式**：`paseo`、`builtin` 或 `custom`
  - **内置主题** 与 **自定义主题文本**：选择预置 Ghostty 主题或粘贴 Ghostty 配色键值对
  - **字体族**、**字号**（`8` 至 `36` px）、**自定义字体路径**（仅从主机设置读取）、**中文字体族**（可选覆盖，默认自动）、**中文字体缩放**（`0.75` 至 `1.35`，默认 `1.0`）、**行高**（`0.9` 至 `1.8`，默认 `1.0`）、**单元格宽度**（`0.85` 至 `1.25`，默认 `1.0`）、**编程连字** 与 **字体微调**
  - **回滚缓冲区**：`1` 至 `100` MB（新建终端标签页或重载渲染器后生效）
  - **默认 Shell**：可选指定 Shell 可执行文件路径（默认使用守护进程主机的登录 Shell）
  - **tmux 自动附加** 与 **tmux 会话前缀**：按会话 ID 附加现有 `tmux` 会话，或自动创建并附加防冲突的工作区专属 `tmux` 会话（同时平滑兼容旧版未加哈希的工作区会话名）
  - **macOS Option 作为 Meta 键** 与 **调整尺寸浮层**：控制 Option 键 Meta 转义序列以及缩放时的行列尺寸提示
  - **精简模式（隐藏顶部工具栏）**（默认开启）：隐藏顶部状态与操作工具栏以提供纯净全屏终端画布；关闭后可显示渲染器状态、网格尺寸、主题、终端配置、`tmux` 与会话操作按钮；即使同时开启精简模式并隐藏顶栏按钮，仍可通过命令中心执行切换精简模式、切换 Paseo 终端接管、打开插件设置与按配置启动等操作
  - **使用 Ghostty 启动 Paseo 终端** 与 **显示工作区顶栏启动按钮**：可选通过 Paseo 官方 `terminal.create.before` 钩子的两阶段后置私有本地 IPC 提交机制，在对应工作区有支持 GPU 渲染的桌面端或网页端渲染器在线时，将交互式 Paseo 终端与 `Terminal profiles` 启动请求（仅限 `source === "client"`，不影响智能体、脚本或工作树终端，且 CLI/SDK 调用方可通过 `PASEO_GHOSTTY_BYPASS=1` 绕过）路由至 Ghostty 终端，并可按需开关一键式顶栏启动按钮
- 完整支持英文与简体中文（`zh-CN`）双语界面。

## 本地访问与透明度说明

本插件仅在你的 Paseo 客户端与 Paseo 守护进程主机之间通信，不包含第三方统计，也不会向外部 CDN 请求字体：

- **进程执行**：在目标工作区目录中通过 `node-pty` 或受隔离的系统 `python3`（`-I -S`）PTY 辅助进程启动你配置的登录 Shell、守护进程配置的 Paseo 终端配置命令（严格在服务端按配置 ID 解析，不接受客户端任意命令）或在启用时附加 `tmux`，并在查询或附加会话时执行 `tmux list-sessions` / `tmux has-session`。
- **Paseo 守护进程配置读取与可选两阶段终端启动接管**：通过 `paseo.config.get()` 读取 Paseo 的 `terminalProfiles` 列表以支持在 Ghostty 终端中启动对应配置。仅当你主动开启 **使用 Ghostty 启动 Paseo 终端**（默认关闭），且目标工作区已有支持 GPU 渲染并可打开面板的桌面端或网页端渲染器在线时，插件才会通过 `terminal.create.before` 钩子处理无初始输入的交互式 `source === "client"` 终端启动请求。钩子执行阶段不会直接创建 PTY，而是在私有本地 Unix 套接字上登记一次性令牌并返回包装命令，待所有 Paseo 钩子均放行且宿主真正执行包装命令时，再携带最终权威钩子环境变量通过私有本地 IPC 提交并在 Ghostty 中启动工作区默认 Shell 或已配置的终端配置；仅在接管成功后正常退出，若被拒绝或超时则会以非零退出码显式报错而不会静默返回 0。智能体、脚本与工作树终端绝不会被拦截，CLI 或 SDK 调用方也可通过环境变量 `PASEO_GHOSTTY_BYPASS=1` 按次跳过接管。
- **文件系统读取**：通过流式目录枚举、规范路径约束、`O_NOFOLLOW` / `O_NONBLOCK`、流式 SFNT/TTC 头部解析（支持最高 256 MiB 集合与单字面抽离）与字体文件头校验扫描守护进程主机的标准系统与用户字体目录（在 macOS 上包含 Terminal.app 内置等宽字体目录以及主机设置中显式指定的自定义字体文件），并结合服务端内置的开源 MIT 协议 `Symbols Nerd Font` 与 SIL OFL 1.1 协议 `Noto Emoji` / `Noto Sans Symbols 2` 字体资源（详见 `THIRD_PARTY_LICENSES.md`）向 WebGPU / WebGL2 渲染器提供本地 `.ttf`、`.otf` 和 `.ttc` 字体。客户端仅通过服务端下发的不透明 ID 与修订号读取字体，无法请求任意路径。
- **临时附件存储**：粘贴截图或拖放文件时，本地路径会先在守护进程上做存在性校验后直接传递，剪贴板图片或远端主机文件则按 2 MiB 分片写入守护进程私有临时目录（`0o700` 目录、`0o600` 文件、单文件上限 24 MiB、总配额 128 MiB、30 分钟自动过期并在插件销毁时自动清理）。
- **配置存储**：通过 Paseo 内置的主机级设置存储保存插件偏好。

## 使用限制

- **仅限桌面端与网页端**：WebGPU / WebGL2 画布渲染仅在桌面端和网页端主机上可用；移动端客户端（iOS 与 Android）会显示说明性的回退视图。
- **与内置终端和平共存**：默认情况下，Paseo 原生的 `Ctrl+Shift+T` 内置终端保持独立，本插件作为额外的工作区面板注册；开启 **使用 Ghostty 启动 Paseo 终端** 后，在目标工作区存在支持 GPU 且可打开面板的桌面端或网页端渲染器在线时，通过两阶段后置私有本地 IPC 提交机制将交互式客户端终端启动（`source === "client"`）自动在 Ghostty 终端中打开（拒绝或超时时显式报错而不静默成功），智能体、脚本与工作树终端不受影响，且可通过 `PASEO_GHOSTTY_BYPASS=1` 绕过。
- **宿主保留快捷键**：Paseo 与 Electron 的全局快捷键（如 `Cmd+K`、`Cmd+W`、`Cmd+T`、`Cmd+Shift+F` 以及 `Cmd+1` 至 `Cmd+9`）仍由宿主应用接管。
- **POSIX 守护进程主机**：服务端 PTY 会话支持 macOS 与 Linux 守护进程，当前版本暂不支持 Windows 原生 ConPTY。

更多仓库文档、更新日志、快捷键行为与架构设计说明请参阅 [GitHub 仓库主页](https://github.com/jjayjackie/paseo-ghostty-terminal#readme)。
