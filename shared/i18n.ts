export const TRANSLATION_RESOURCES = {
  en: {
    panel: {
      title: "Ghostty Terminal",
      openCommand: "Open Ghostty Terminal",
      settingsTitle: "Ghostty Terminal",
    },
    toolbar: {
      search: "Find",
      copy: "Copy",
      paste: "Paste",
      clear: "Clear",
      restart: "Restart",
      settings: "Settings",
      tmux: "tmux",
      theme: "Theme",
      fontIncrease: "Increase font size",
      fontDecrease: "Decrease font size",
      endSession: "End",
      reinitRenderer: "Reload GPU",
      profiles: "Profiles",
      newShell: "New shell",
      sessions: "Sessions",
      paseoTakeoverOn: "Paseo Terminal -> Ghostty: ON",
      paseoTakeoverOff: "Paseo Terminal -> Ghostty: OFF",
    },
    header: {
      launchGhostty: "Ghostty Terminal",
      defaultShell: "Default shell",
      togglePaseoTakeover: "Use Ghostty for Paseo Terminal",
      toggleMinimalMode: "Minimal Mode (Hide Toolbar)",
      openSettings: "Ghostty settings",
    },
    command: {
      openGhostty: "Open Ghostty Terminal",
      launchDefaultShell: "Launch default shell in Ghostty",
    },
    status: {
      connecting: "Connecting to shell...",
      loadingFonts: "Loading host fonts...",
      connected: "Connected ({{shell}})",
      reconnecting: "Reconnecting...",
      disconnected: "Disconnected",
      exited: "Process exited with code {{code}}",
      error: "Terminal error: {{message}}",
      backendBadge: "{{renderer}} · {{pty}}",
      sessionSize: "{{cols}}×{{rows}}",
      copied: "Selection copied",
      noSelection: "Nothing selected to copy",
      pasted: "Pasted from clipboard",
      restarted: "Terminal session restarted",
      tmuxAttached: "Attached to tmux session {{name}}",
      tmuxUnavailable: "tmux is not available on this host",
      noTmuxSessions: "No active tmux sessions",
      rendererUnavailable:
        "GPU renderer unavailable ({{backend}}). Check WebGPU/WebGL2 support or switch renderer in settings.",
      fontMissing:
        "No usable local monospace font was found on the daemon host. Set a Custom Font Path in Ghostty Terminal settings.",
      resyncing: "Resyncing terminal stream...",
      inputFailed: "Failed to send input: {{message}}",
      switchFailed:
        "Could not start new session ({{message}}); kept current shell.",
      sessionEnded: "Session ended.",
      endFailed: "Failed to end session: {{message}}",
      historyGap: "Some terminal output was dropped; display resynced.",
      launchedFromPaseo: "Launched {{name}} in Ghostty Terminal",
      profileLaunched: "Started profile {{name}}",
    },
    mobile: {
      title: "Desktop browser required",
      description:
        "Ghostty Terminal renders with WebGPU or WebGL2 and WebAssembly, which are available in Paseo desktop and web sessions.",
      hint: "Open this workspace in Paseo on desktop to launch an interactive Ghostty terminal.",
    },
    settings: {
      loading: "Loading Ghostty Terminal settings...",
      loadError: "Failed to load settings: {{error}}",
      saved: "Settings saved",
      saveFailed: "Failed to save settings: {{error}}",
      resetConfirm: "Settings reset to defaults",
      appliesNextSessionHint:
        "Applies when opening a new terminal tab or reloading the renderer.",
      validationError: "Fix invalid numeric fields before saving.",
      fieldConflict:
        "Updated on another client ({{serverValue}}). Save again to keep your edit, or Reload to accept the server value.",
      reloadFailed: "Failed to reload settings.",
      useGhosttyForPaseoTerminal: "Use Ghostty for Paseo Terminal",
      useGhosttyForPaseoTerminalDesc:
        "Redirect Paseo Terminal and Terminal profile launches into Ghostty Terminal instead of the built-in xterm.",
      showHeaderLauncher: "Show header launcher",
      showHeaderLauncherDesc:
        "Show the Ghostty Terminal profiles menu button in the workspace header.",
      minimalMode: "Minimal Mode (Hide Top Toolbar)",
      minimalModeDesc:
        "Hide the top status and action toolbar for a clean, edge-to-edge terminal canvas (default on). Turn off to show renderer status, theme, tmux, and session buttons.",
      sections: {
        rendering: "Rendering",
        appearance: "Theme & Appearance",
        typography: "Fonts & Typography",
        shell: "Shell & Sessions",
        input: "Input & Layout",
        actions: "Reset",
      },
      fields: {
        renderer: {
          label: "GPU renderer",
          hint: "Auto prefers WebGPU and falls back to WebGL2.",
          auto: "Auto (WebGPU -> WebGL2)",
          webgpu: "WebGPU",
          webgl2: "WebGL2",
        },
        themeMode: {
          label: "Theme source",
          hint: "Match the active Paseo theme, pick a built-in Ghostty theme, or provide custom Ghostty theme config.",
          paseo: "Follow Paseo theme",
          builtin: "Built-in Ghostty theme",
          custom: "Custom Ghostty config",
        },
        builtinTheme: {
          label: "Built-in theme",
          hint: "Applied when Theme source is set to Built-in Ghostty theme.",
        },
        customThemeText: {
          label: "Custom theme text",
          hint: "Ghostty theme config lines such as background = #1a1b26 and palette = 0=#15161e.",
          placeholder: "background = #1a1b26\nforeground = #c0caf5",
        },
        fontFamily: {
          label: "Preferred font family",
          hint: "Matched against monospace fonts installed on the daemon host without CDN downloads.",
          placeholder: "JetBrains Mono",
        },
        fontSize: {
          label: "Font size (px)",
          hint: "Integer between 8 and 36.",
        },
        customFontPath: {
          label: "Custom host font path",
          hint: "Optional absolute path to a .ttf, .otf, or .ttc font file on the daemon host.",
          placeholder: "/Users/you/Library/Fonts/JetBrainsMonoNerdFont-Regular.ttf",
        },
        ligatures: {
          label: "Programming ligatures",
          hint: "Enable OpenType ligatures in the GPU text shaper.",
        },
        fontHinting: {
          label: "Font hinting",
          hint: "Sharper stems on low-DPI screens; keep disabled on Retina displays.",
        },
        scrollbackMb: {
          label: "Scrollback memory (MB)",
          hint: "Maximum WASM scrollback buffer per terminal pane (1 to 100 MB).",
        },
        defaultShell: {
          label: "Default shell",
          hint: "Leave empty to use the host login shell ($SHELL or /bin/zsh).",
          placeholder: "/bin/zsh",
        },
        tmuxAutoAttach: {
          label: "Auto-attach tmux session",
          hint: "Attach or create a workspace-scoped tmux session automatically when tmux is installed.",
        },
        tmuxSessionPrefix: {
          label: "tmux session prefix",
          hint: "Prefix used for auto-created workspace tmux sessions.",
          placeholder: "paseo",
        },
        macOptionIsMeta: {
          label: "macOS Option key as Meta",
          hint: "Send Escape-prefixed Meta sequences for Option key combinations on macOS.",
        },
        showResizeOverlay: {
          label: "Show resize overlay",
          hint: "Display column and row counts briefly while resizing the terminal pane.",
        },
        reset: {
          label: "Reset all settings",
          hint: "Restore all Ghostty Terminal settings to their default values.",
          action: "Reset to defaults",
        },
        reload: {
          label: "Reload settings",
          action: "Reload",
        },
      },
    },
  },
  "zh-CN": {
    panel: {
      title: "Ghostty 终端",
      openCommand: "打开 Ghostty 终端",
      settingsTitle: "Ghostty 终端",
    },
    toolbar: {
      search: "搜索",
      copy: "复制",
      paste: "粘贴",
      clear: "清屏",
      restart: "重启",
      settings: "设置",
      tmux: "tmux",
      theme: "主题",
      fontIncrease: "增大字号",
      fontDecrease: "减小字号",
      endSession: "结束",
      reinitRenderer: "重载渲染",
      profiles: "配置档",
      newShell: "新建 Shell",
      sessions: "会话",
      paseoTakeoverOn: "Paseo 终端 -> Ghostty：开启",
      paseoTakeoverOff: "Paseo 终端 -> Ghostty：关闭",
    },
    header: {
      launchGhostty: "Ghostty 终端",
      defaultShell: "默认 Shell",
      togglePaseoTakeover: "将 Paseo 终端切换至 Ghostty",
      toggleMinimalMode: "精简模式（隐藏工具栏）",
      openSettings: "Ghostty 设置",
    },
    command: {
      openGhostty: "打开 Ghostty 终端",
      launchDefaultShell: "在 Ghostty 中启动默认 Shell",
    },
    status: {
      connecting: "正在连接终端...",
      loadingFonts: "正在加载主机字体...",
      connected: "已连接 ({{shell}})",
      reconnecting: "正在重新连接...",
      disconnected: "已断开连接",
      exited: "进程已退出，退出码 {{code}}",
      error: "终端错误：{{message}}",
      backendBadge: "{{renderer}} · {{pty}}",
      sessionSize: "{{cols}}×{{rows}}",
      copied: "已复制选中内容",
      noSelection: "没有可复制的选中内容",
      pasted: "已从剪贴板粘贴",
      restarted: "终端会话已重启",
      tmuxAttached: "已连接到 tmux 会话 {{name}}",
      tmuxUnavailable: "当前主机未安装或不可用 tmux",
      noTmuxSessions: "当前没有活动中的 tmux 会话",
      rendererUnavailable:
        "GPU 渲染器不可用（{{backend}}）。请检查 WebGPU/WebGL2 支持或在设置中切换渲染器。",
      fontMissing:
        "守护进程主机未找到可用的本地等宽字体，请在 Ghostty 终端设置中指定自定义字体路径。",
      resyncing: "正在重新同步终端流...",
      inputFailed: "发送输入失败：{{message}}",
      switchFailed: "无法启动新会话（{{message}}），已保留当前终端。",
      sessionEnded: "会话已结束。",
      endFailed: "结束会话失败：{{message}}",
      historyGap: "部分终端输出已丢弃，显示已重新同步。",
      launchedFromPaseo: "已在 Ghostty 终端中启动 {{name}}",
      profileLaunched: "已启动配置档 {{name}}",
    },
    mobile: {
      title: "需要桌面浏览器环境",
      description:
        "Ghostty 终端基于 WebGPU 或 WebGL2 与 WebAssembly 渲染，目前在 Paseo 桌面端与网页端会话中可用。",
      hint: "请在桌面端 Paseo 中打开此工作区以启动交互式 Ghostty 终端。",
    },
    settings: {
      loading: "正在加载 Ghostty 终端设置...",
      loadError: "加载设置失败：{{error}}",
      saved: "设置已保存",
      saveFailed: "保存设置失败：{{error}}",
      resetConfirm: "已恢复默认设置",
      appliesNextSessionHint: "新建终端标签页或重载渲染器后生效。",
      validationError: "请先修正无效的数值字段后再保存。",
      fieldConflict:
        "已在其他客户端更新（{{serverValue}}）。再次保存以保留本地修改，或点击重新加载采用服务端值。",
      reloadFailed: "重新加载设置失败。",
      useGhosttyForPaseoTerminal: "使用 Ghostty 替代 Paseo 终端",
      useGhosttyForPaseoTerminalDesc:
        "将 Paseo 终端与终端配置档启动重定向至 Ghostty 终端，替代内置 xterm。",
      showHeaderLauncher: "显示顶部启动按钮",
      showHeaderLauncherDesc:
        "在工作区顶部栏显示 Ghostty 终端配置档快速启动菜单。",
      minimalMode: "精简模式（隐藏顶部工具栏）",
      minimalModeDesc:
        "隐藏顶部状态与操作工具栏，提供纯净全屏终端画布（默认开启）；关闭后可显示渲染器状态、主题、tmux 及会话操作按钮。",
      sections: {
        rendering: "渲染",
        appearance: "主题与外观",
        typography: "字体与排版",
        shell: "Shell 与会话",
        input: "输入与布局",
        actions: "重置",
      },
      fields: {
        renderer: {
          label: "GPU 渲染后端",
          hint: "自动模式优先使用 WebGPU，不可用时回退至 WebGL2。",
          auto: "自动（WebGPU 优先，回退 WebGL2）",
          webgpu: "WebGPU",
          webgl2: "WebGL2",
        },
        themeMode: {
          label: "主题来源",
          hint: "可跟随当前 Paseo 主题、选择内置 Ghostty 主题，或提供自定义 Ghostty 主题配置。",
          paseo: "跟随 Paseo 主题",
          builtin: "内置 Ghostty 主题",
          custom: "自定义 Ghostty 主题配置",
        },
        builtinTheme: {
          label: "内置主题",
          hint: "当主题来源设为“内置 Ghostty 主题”时生效。",
        },
        customThemeText: {
          label: "自定义主题文本",
          hint: "标准 Ghostty 主题配置行，例如 background = #1a1b26 与 palette = 0=#15161e。",
          placeholder: "background = #1a1b26\nforeground = #c0caf5",
        },
        fontFamily: {
          label: "首选字体家族",
          hint: "在守护进程主机已安装的等宽字体中匹配，无需从 CDN 下载。",
          placeholder: "JetBrains Mono",
        },
        fontSize: {
          label: "字体大小 (px)",
          hint: "8 到 36 之间的整数。",
        },
        customFontPath: {
          label: "自定义主机字体路径",
          hint: "可选：守护进程主机上 .ttf、.otf 或 .ttc 字体文件的绝对路径。",
          placeholder: "/Users/you/Library/Fonts/JetBrainsMonoNerdFont-Regular.ttf",
        },
        ligatures: {
          label: "编程连字",
          hint: "在 GPU 文本塑形引擎中启用 OpenType 编程连字。",
        },
        fontHinting: {
          label: "字体微调 (Hinting)",
          hint: "在低 DPI 屏幕上增强笔画清晰度；Retina 显示屏建议保持关闭。",
        },
        scrollbackMb: {
          label: "回滚缓冲区大小 (MB)",
          hint: "每个终端面板的 WASM 回滚缓冲区上限（1 至 100 MB）。",
        },
        defaultShell: {
          label: "默认 Shell",
          hint: "留空则使用主机登录 Shell（$SHELL 或 /bin/zsh）。",
          placeholder: "/bin/zsh",
        },
        tmuxAutoAttach: {
          label: "自动连接 tmux 会话",
          hint: "当主机已安装 tmux 时，自动连接或创建按工作区隔离的 tmux 会话。",
        },
        tmuxSessionPrefix: {
          label: "tmux 会话前缀",
          hint: "自动创建工作区 tmux 会话时使用的名称前缀。",
          placeholder: "paseo",
        },
        macOptionIsMeta: {
          label: "macOS Option 键作为 Meta",
          hint: "在 macOS 上将 Option 组合键发送为带 Escape 前缀的 Meta 序列。",
        },
        showResizeOverlay: {
          label: "显示尺寸调整浮层",
          hint: "调整终端面板尺寸时短暂显示当前行列数。",
        },
        reset: {
          label: "重置所有设置",
          hint: "将所有 Ghostty 终端设置恢复为默认值。",
          action: "恢复默认",
        },
        reload: {
          label: "重新加载设置",
          action: "重新加载",
        },
      },
    },
  },
} as const;

export type TranslationLocale = keyof typeof TRANSLATION_RESOURCES;
export type EnglishTranslationResource = (typeof TRANSLATION_RESOURCES)["en"];
