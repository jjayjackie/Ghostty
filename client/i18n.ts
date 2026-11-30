import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import { TRANSLATION_RESOURCES } from "../shared/i18n";

export const ghosttyMessages = defineTranslations({
  resources: TRANSLATION_RESOURCES,
});

export function useGhosttyTranslation() {
  return useTranslation(ghosttyMessages);
}
