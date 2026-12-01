import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import { TRANSLATION_RESOURCES } from "../shared/i18n";

const CLIENT_TRANSLATION_RESOURCES = {
  en: {
    ...TRANSLATION_RESOURCES.en,
    panel: {
      ...TRANSLATION_RESOURCES.en.panel,
      slotTitle: "Ghostty Terminal {{slot}}",
    },
    toolbar: {
      ...TRANSLATION_RESOURCES.en.toolbar,
      retryProfile: "Retry Profile",
    },
    status: {
      ...TRANSLATION_RESOURCES.en.status,
      profileLaunchFailed: "Could not launch {{name}}: {{message}}",
      maxTabsReached:
        "Maximum Ghostty tabs ({{max}}) are open in this workspace. Close an existing tab to open another.",
    },
  },
  "zh-CN": {
    ...TRANSLATION_RESOURCES["zh-CN"],
    panel: {
      ...TRANSLATION_RESOURCES["zh-CN"].panel,
      slotTitle: "Ghostty 终端 {{slot}}",
    },
    toolbar: {
      ...TRANSLATION_RESOURCES["zh-CN"].toolbar,
      retryProfile: "重试配置",
    },
    status: {
      ...TRANSLATION_RESOURCES["zh-CN"].status,
      profileLaunchFailed: "无法启动 {{name}}：{{message}}",
      maxTabsReached:
        "当前工作区已打开最大数量（{{max}}）的 Ghostty 标签页，请先关闭一个标签页后再新建。",
    },
  },
} as const;

export const ghosttyMessages = defineTranslations({
  resources: CLIENT_TRANSLATION_RESOURCES,
});

export function useGhosttyTranslation() {
  return useTranslation(ghosttyMessages);
}
