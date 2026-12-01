import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import { TRANSLATION_RESOURCES } from "../shared/i18n";

const CLIENT_TRANSLATION_RESOURCES = {
  en: {
    ...TRANSLATION_RESOURCES.en,
    panel: {
      ...TRANSLATION_RESOURCES.en.panel,
      title: "Ghostty",
      openCommand: "Open Ghostty",
      settingsTitle: "Ghostty Settings",
      slotTitle: "Ghostty {{slot}}",
      busyProfileHint:
        "Current Ghostty tab is active. End it or open a new Ghostty tab via +.",
    },
    header: {
      ...TRANSLATION_RESOURCES.en.header,
      launchGhostty: "Ghostty",
      openSettings: "Ghostty Settings",
    },
    command: {
      ...TRANSLATION_RESOURCES.en.command,
      openGhostty: "Open Ghostty",
      openSettings: "Open Ghostty Settings",
    },
    toolbar: {
      ...TRANSLATION_RESOURCES.en.toolbar,
      retryProfile: "Retry Profile",
    },
    contextMenu: {
      copy: "Copy",
      paste: "Paste",
      find: "Find",
      clear: "Clear",
    },
    displaced: {
      switchedTo: "Switched to {{next}}",
      returnTo: "Return to {{prev}}",
      endPrev: "End {{prev}}",
      dismiss: "Dismiss",
    },
    mobile: {
      ...TRANSLATION_RESOURCES.en.mobile,
      title: "Ghostty",
      description:
        "Ghostty renders with WebGPU or WebGL2 and WebAssembly, which are available in Paseo desktop and web sessions.",
      hint: "Open this workspace in Paseo on desktop to launch an interactive Ghostty session.",
    },
    settings: {
      ...TRANSLATION_RESOURCES.en.settings,
      loading: "Loading Ghostty settings...",
      useGhosttyForPaseoTerminalDesc:
        "Redirect Paseo Terminal and Terminal profile launches into Ghostty instead of the built-in xterm. Activates only while a Paseo Desktop or Web renderer is connected; CLI and SDK callers can set PASEO_GHOSTTY_BYPASS=1 to opt out.",
      showHeaderLauncherDesc:
        "Show the Ghostty launcher button in the workspace header.",
      fields: {
        ...TRANSLATION_RESOURCES.en.settings.fields,
        fontHinting: {
          ...TRANSLATION_RESOURCES.en.settings.fields.fontHinting,
          hint: "Crisp glyph stem alignment with DPR-adaptive hinting (normal on 1x-1.5x displays, light on Retina).",
        },
        reset: {
          ...TRANSLATION_RESOURCES.en.settings.fields.reset,
          hint: "Restore all Ghostty settings to defaults.",
        },
      },
      cjkFontFamily: "CJK Font Family",
      cjkFontFamilyPlaceholder: "Auto (PingFang SC / Noto Sans CJK)",
      cjkFontFamilyHint:
        "Leave empty to auto-detect PingFang SC, Hiragino Sans GB, Noto Sans CJK, or Microsoft YaHei.",
      cjkFontScale: "CJK Font Scale",
      cjkFontScaleAuto: "1.00 (Auto)",
      lineHeight: "Line Height",
      cellWidth: "Cell Width",
      fontDiagnosticsTitle: "Font Diagnostics",
      fontDiagnosticsDescription:
        "Inspect active daemon font files, TTC face selection, size, and fallback status.",
      fontDiagnosticsEmpty:
        "Open a Ghostty tab or refresh to inspect loaded fonts.",
      fontDiagnosticsRefresh: "Refresh Diagnostics",
      fontDiagnosticsSlot: "Slot",
      fontDiagnosticsFace: "Face",
      fontDiagnosticsSize: "Size",
      fontDiagnosticsStatus: "Status",
    },
    status: {
      ...TRANSLATION_RESOURCES.en.status,
      fontMissing:
        "No usable local monospace font was found on the daemon host. Set a Custom Font Path in Ghostty settings.",
      launchedFromPaseo: "Launched {{name}} in Ghostty",
      profileLaunchFailed: "Could not launch {{name}}: {{message}}",
      maxTabsReached:
        "Maximum Ghostty tabs ({{max}}) are open in this workspace. Close an existing tab to open another.",
      importingFiles: "Importing {{count}} file(s)...",
      importFailed: "Failed to import file: {{message}}",
      importSessionChanged:
        "Import cancelled because the terminal session switched before delivery.",
      importBatchTooMany:
        "Too many files in one import (maximum {{max}} files).",
      importBatchTooLarge:
        "Import batch exceeds the {{maxMb}} MiB total size limit.",
      importRemoteUriUnsupported:
        "Cannot import URI-only path on a remote host without file contents.",
      fileTooLarge: "File exceeds the 24 MiB attachment limit: {{name}}",
      dropFilesHint: "Drop images or files to insert paths",
    },
  },
  "zh-CN": {
    ...TRANSLATION_RESOURCES["zh-CN"],
    panel: {
      ...TRANSLATION_RESOURCES["zh-CN"].panel,
      title: "Ghostty",
      openCommand: "打开 Ghostty",
      settingsTitle: "Ghostty 设置",
      slotTitle: "Ghostty {{slot}}",
      busyProfileHint:
        "当前 Ghostty 正在运行。请先结束当前会话，或通过标签栏 + 打开新的 Ghostty。",
    },
    header: {
      ...TRANSLATION_RESOURCES["zh-CN"].header,
      launchGhostty: "Ghostty",
      openSettings: "Ghostty 设置",
    },
    command: {
      ...TRANSLATION_RESOURCES["zh-CN"].command,
      openGhostty: "打开 Ghostty",
      openSettings: "打开 Ghostty 设置",
    },
    toolbar: {
      ...TRANSLATION_RESOURCES["zh-CN"].toolbar,
      retryProfile: "重试配置",
    },
    contextMenu: {
      copy: "复制",
      paste: "粘贴",
      find: "搜索",
      clear: "清屏",
    },
    displaced: {
      switchedTo: "已切换至 {{next}}",
      returnTo: "返回 {{prev}}",
      endPrev: "结束 {{prev}}",
      dismiss: "忽略",
    },
    mobile: {
      ...TRANSLATION_RESOURCES["zh-CN"].mobile,
      title: "Ghostty",
      description:
        "Ghostty 基于 WebGPU 或 WebGL2 与 WebAssembly 渲染，目前在 Paseo 桌面端与网页端会话中可用。",
      hint: "请在桌面端 Paseo 中打开此工作区以启动交互式 Ghostty 会话。",
    },
    settings: {
      ...TRANSLATION_RESOURCES["zh-CN"].settings,
      loading: "正在加载 Ghostty 设置...",
      useGhosttyForPaseoTerminalDesc:
        "将 Paseo 终端与终端配置档启动重定向至 Ghostty，替代内置 xterm。仅在 Paseo 桌面端或网页端渲染器连接时生效；CLI 与 SDK 调用方可设置 PASEO_GHOSTTY_BYPASS=1 跳过接管。",
      showHeaderLauncherDesc:
        "在工作区顶部栏显示 Ghostty 快速启动按钮。",
      fields: {
        ...TRANSLATION_RESOURCES["zh-CN"].settings.fields,
        fontHinting: {
          ...TRANSLATION_RESOURCES["zh-CN"].settings.fields.fontHinting,
          hint: "开启按 DPR 自适应的清晰字形微调（1x-1.5x 屏使用 normal，Retina 屏使用 light）。",
        },
        reset: {
          ...TRANSLATION_RESOURCES["zh-CN"].settings.fields.reset,
          hint: "将所有 Ghostty 设置恢复为默认值。",
        },
      },
      cjkFontFamily: "中文字体族",
      cjkFontFamilyPlaceholder: "自动（苹方 PingFang SC / 思源黑体）",
      cjkFontFamilyHint:
        "留空将自动检测苹方 PingFang SC、冬青黑体、Noto Sans CJK 或微软雅黑。",
      cjkFontScale: "中文字体缩放",
      cjkFontScaleAuto: "1.00（自动）",
      lineHeight: "行高倍率",
      cellWidth: "字宽倍率",
      fontDiagnosticsTitle: "字体诊断",
      fontDiagnosticsDescription:
        "查看服务端当前选中的字体文件、TTC 字面索引、体积与回退状态。",
      fontDiagnosticsEmpty:
        "打开 Ghostty 标签或点击刷新以查看字体诊断信息。",
      fontDiagnosticsRefresh: "刷新诊断",
      fontDiagnosticsSlot: "槽位",
      fontDiagnosticsFace: "字面",
      fontDiagnosticsSize: "体积",
      fontDiagnosticsStatus: "状态",
    },
    status: {
      ...TRANSLATION_RESOURCES["zh-CN"].status,
      fontMissing:
        "守护进程主机未找到可用的本地等宽字体，请在 Ghostty 设置中指定自定义字体路径。",
      launchedFromPaseo: "已在 Ghostty 中启动 {{name}}",
      profileLaunchFailed: "无法启动 {{name}}：{{message}}",
      maxTabsReached:
        "当前工作区已打开最大数量（{{max}}）的 Ghostty 标签页，请先关闭一个标签页后再新建。",
      importingFiles: "正在导入 {{count}} 个文件…",
      importFailed: "导入文件失败：{{message}}",
      importSessionChanged: "导入已取消：投递前终端会话已切换。",
      importBatchTooMany: "单次导入文件过多（最多 {{max}} 个）。",
      importBatchTooLarge: "单次导入总大小超过 {{maxMb}} MiB 限制。",
      importRemoteUriUnsupported:
        "远程主机无法在缺少文件内容时直接导入 URI 路径。",
      fileTooLarge: "文件超过 24 MiB 限制：{{name}}",
      dropFilesHint: "松开鼠标以导入截图或文件路径",
    },
  },
} as const;

export const ghosttyMessages = defineTranslations({
  resources: CLIENT_TRANSLATION_RESOURCES,
});

export function useGhosttyTranslation() {
  return useTranslation(ghosttyMessages);
}
