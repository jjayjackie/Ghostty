import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import { TRANSLATION_RESOURCES } from "../shared/i18n";

const CLIENT_TRANSLATION_RESOURCES = {
  en: {
    ...TRANSLATION_RESOURCES.en,
    panel: {
      ...TRANSLATION_RESOURCES.en.panel,
      slotTitle: "Ghostty Terminal {{slot}}",
      busyProfileHint:
        "Current Ghostty tab is active. End it or open a new Ghostty tab via +.",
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
    settings: {
      ...TRANSLATION_RESOURCES.en.settings,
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
        "Open a Ghostty terminal tab or refresh to inspect loaded fonts.",
      fontDiagnosticsRefresh: "Refresh Diagnostics",
      fontDiagnosticsSlot: "Slot",
      fontDiagnosticsFace: "Face",
      fontDiagnosticsSize: "Size",
      fontDiagnosticsStatus: "Status",
    },
    status: {
      ...TRANSLATION_RESOURCES.en.status,
      profileLaunchFailed: "Could not launch {{name}}: {{message}}",
      maxTabsReached:
        "Maximum Ghostty tabs ({{max}}) are open in this workspace. Close an existing tab to open another.",
      importingFiles: "Importing {{count}} file(s)...",
      importFailed: "Failed to import file: {{message}}",
      fileTooLarge: "File exceeds the 24 MiB attachment limit: {{name}}",
      dropFilesHint: "Drop images or files to insert paths",
    },
  },
  "zh-CN": {
    ...TRANSLATION_RESOURCES["zh-CN"],
    panel: {
      ...TRANSLATION_RESOURCES["zh-CN"].panel,
      slotTitle: "Ghostty 终端 {{slot}}",
      busyProfileHint:
        "当前 Ghostty 终端正在运行。请先结束当前会话，或通过标签栏 + 打开新的 Ghostty 终端。",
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
    settings: {
      ...TRANSLATION_RESOURCES["zh-CN"].settings,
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
        "打开 Ghostty 终端标签或点击刷新以查看字体诊断信息。",
      fontDiagnosticsRefresh: "刷新诊断",
      fontDiagnosticsSlot: "槽位",
      fontDiagnosticsFace: "字面",
      fontDiagnosticsSize: "体积",
      fontDiagnosticsStatus: "状态",
    },
    status: {
      ...TRANSLATION_RESOURCES["zh-CN"].status,
      profileLaunchFailed: "无法启动 {{name}}：{{message}}",
      maxTabsReached:
        "当前工作区已打开最大数量（{{max}}）的 Ghostty 标签页，请先关闭一个标签页后再新建。",
      importingFiles: "正在导入 {{count}} 个文件…",
      importFailed: "导入文件失败：{{message}}",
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
