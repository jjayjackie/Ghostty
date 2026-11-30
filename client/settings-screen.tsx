import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  useSettings,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_GHOSTTY_SETTINGS,
  GhosttySettingsSchema,
  ghosttySettings,
  type GhosttyRenderer,
  type GhosttySettings,
  type GhosttyThemeMode,
} from "../shared/contracts";
import { CURATED_GHOSTTY_THEMES } from "../shared/themes";
import { useGhosttyTranslation } from "./i18n";

interface SettingsTextDraft {
  readonly scrollbackMb: string;
  readonly customThemeText: string;
  readonly fontFamily: string;
  readonly fontSize: string;
  readonly customFontPath: string;
  readonly defaultShell: string;
  readonly tmuxSessionPrefix: string;
}

function createTextDraft(values: GhosttySettings): SettingsTextDraft {
  return {
    scrollbackMb: String(values.scrollbackMb),
    customThemeText: values.customThemeText,
    fontFamily: values.fontFamily,
    fontSize: String(values.fontSize),
    customFontPath: values.customFontPath,
    defaultShell: values.defaultShell,
    tmuxSessionPrefix: values.tmuxSessionPrefix,
  };
}

function parseBoundedInt(
  raw: string,
  min: number,
  max: number,
): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return null;
  }
  return parsed;
}

export function GhosttySettingsScreen({ theme }: PluginSurfaceProps) {
  const { locale, t } = useGhosttyTranslation();
  const toast = useToast();
  const settings = useSettings(ghosttySettings);

  const readyValues = settings.status === "ready" ? settings.values : null;
  const readyRevision = settings.status === "ready" ? settings.revision : null;

  const [draft, setDraft] = useState<SettingsTextDraft>(() =>
    createTextDraft(readyValues ?? DEFAULT_GHOSTTY_SETTINGS),
  );

  const scrollbackInputRef = useRef<SettingsInputHandle | null>(null);
  const customThemeInputRef = useRef<SettingsInputHandle | null>(null);
  const fontFamilyInputRef = useRef<SettingsInputHandle | null>(null);
  const fontSizeInputRef = useRef<SettingsInputHandle | null>(null);
  const customFontPathInputRef = useRef<SettingsInputHandle | null>(null);
  const defaultShellInputRef = useRef<SettingsInputHandle | null>(null);
  const tmuxPrefixInputRef = useRef<SettingsInputHandle | null>(null);

  const syncedRevisionRef = useRef<string | null>(null);
  const lastSaveErrorRef = useRef<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  useEffect(() => {
    if (!readyValues || !readyRevision) {
      return;
    }
    const syncKey = `${readyRevision}:${reloadNonce}`;
    if (syncedRevisionRef.current === syncKey) {
      return;
    }
    syncedRevisionRef.current = syncKey;
    const nextDraft = createTextDraft(readyValues);
    setDraft(nextDraft);

    scrollbackInputRef.current?.replaceText(nextDraft.scrollbackMb);
    customThemeInputRef.current?.replaceText(nextDraft.customThemeText);
    fontFamilyInputRef.current?.replaceText(nextDraft.fontFamily);
    fontSizeInputRef.current?.replaceText(nextDraft.fontSize);
    customFontPathInputRef.current?.replaceText(nextDraft.customFontPath);
    defaultShellInputRef.current?.replaceText(nextDraft.defaultShell);
    tmuxPrefixInputRef.current?.replaceText(nextDraft.tmuxSessionPrefix);
  }, [readyRevision, readyValues, reloadNonce]);

  useEffect(() => {
    if (settings.saveError && settings.saveError !== lastSaveErrorRef.current) {
      lastSaveErrorRef.current = settings.saveError;
      toast.error(t("settings.saveFailed", { error: settings.saveError }));
    } else if (!settings.saveError) {
      lastSaveErrorRef.current = null;
    }
  }, [settings.saveError, t, toast]);

  const parsedScrollbackMb = useMemo(
    () => parseBoundedInt(draft.scrollbackMb, 1, 100),
    [draft.scrollbackMb],
  );
  const parsedFontSize = useMemo(
    () => parseBoundedInt(draft.fontSize, 8, 36),
    [draft.fontSize],
  );

  const scrollbackError =
    parsedScrollbackMb === null
      ? t("settings.fields.scrollbackMb.hint")
      : null;
  const fontSizeError =
    parsedFontSize === null ? t("settings.fields.fontSize.hint") : null;
  const hasValidationErrors =
    scrollbackError !== null || fontSizeError !== null;

  const isDirty = useMemo(() => {
    if (!readyValues) {
      return false;
    }
    return (
      draft.scrollbackMb.trim() !== String(readyValues.scrollbackMb) ||
      draft.customThemeText !== readyValues.customThemeText ||
      draft.fontFamily !== readyValues.fontFamily ||
      draft.fontSize.trim() !== String(readyValues.fontSize) ||
      draft.customFontPath !== readyValues.customFontPath ||
      draft.defaultShell !== readyValues.defaultShell ||
      draft.tmuxSessionPrefix !== readyValues.tmuxSessionPrefix
    );
  }, [draft, readyValues]);

  const rendererOptions = useMemo(
    () =>
      [
        {
          value: "auto" as const,
          label: t("settings.fields.renderer.auto"),
        },
        {
          value: "webgpu" as const,
          label: t("settings.fields.renderer.webgpu"),
        },
        {
          value: "webgl2" as const,
          label: t("settings.fields.renderer.webgl2"),
        },
      ] as const,
    [t],
  );

  const themeModeOptions = useMemo(
    () =>
      [
        {
          value: "paseo" as const,
          label: t("settings.fields.themeMode.paseo"),
        },
        {
          value: "builtin" as const,
          label: t("settings.fields.themeMode.builtin"),
        },
        {
          value: "custom" as const,
          label: t("settings.fields.themeMode.custom"),
        },
      ] as const,
    [t],
  );

  const builtinThemeOptions = useMemo(() => {
    const base = CURATED_GHOSTTY_THEMES.map((name) => ({
      value: name as string,
      label: name as string,
    }));
    if (
      readyValues &&
      readyValues.builtinTheme &&
      !base.some((option) => option.value === readyValues.builtinTheme)
    ) {
      base.push({
        value: readyValues.builtinTheme,
        label: readyValues.builtinTheme,
      });
    }
    return base;
  }, [readyValues]);

  const saveSettings = useCallback(
    async (candidate: GhosttySettings) => {
      if (!readyRevision) {
        return;
      }
      const parsed = GhosttySettingsSchema.safeParse(candidate);
      if (!parsed.success) {
        const message =
          parsed.error.issues[0]?.message ?? "Invalid settings values";
        toast.error(t("settings.saveFailed", { error: message }));
        return;
      }
      const ok = await settings.save(parsed.data, readyRevision);
      if (ok) {
        toast.show(t("settings.saved"), { variant: "success" });
      }
    },
    [readyRevision, settings, t, toast],
  );

  const buildCandidateWithDraft = useCallback(
    (
      base: GhosttySettings,
      patch?: Partial<GhosttySettings>,
    ): GhosttySettings => ({
      ...base,
      scrollbackMb: parsedScrollbackMb ?? base.scrollbackMb,
      customThemeText: draft.customThemeText.slice(0, 16384),
      fontFamily: draft.fontFamily.slice(0, 128),
      fontSize: parsedFontSize ?? base.fontSize,
      customFontPath: draft.customFontPath.slice(0, 512),
      defaultShell: draft.defaultShell.slice(0, 256),
      tmuxSessionPrefix: draft.tmuxSessionPrefix.slice(0, 64),
      ...patch,
    }),
    [draft, parsedFontSize, parsedScrollbackMb],
  );

  const handleSaveDrafts = useCallback(() => {
    if (!readyValues || hasValidationErrors || settings.saving) {
      return;
    }
    void saveSettings(buildCandidateWithDraft(readyValues));
  }, [
    buildCandidateWithDraft,
    hasValidationErrors,
    readyValues,
    saveSettings,
    settings.saving,
  ]);

  const handlePatchSetting = useCallback(
    (patch: Partial<GhosttySettings>) => {
      if (!readyValues || settings.saving) {
        return;
      }
      void saveSettings(buildCandidateWithDraft(readyValues, patch));
    },
    [buildCandidateWithDraft, readyValues, saveSettings, settings.saving],
  );

  const handleReset = useCallback(async () => {
    if (settings.saving) {
      return;
    }
    const ok = await settings.reset();
    if (ok) {
      toast.show(t("settings.resetConfirm"), { variant: "success" });
    }
  }, [settings, t, toast]);

  const handleReload = useCallback(async () => {
    syncedRevisionRef.current = null;
    await settings.reload();
    setReloadNonce((n) => n + 1);
  }, [settings]);

  const isChineseLocale = locale.toLowerCase().startsWith("zh");
  const saveActionLabel = isChineseLocale ? "保存更改" : "Save changes";
  const saveCompactLabel = isChineseLocale ? "保存" : "Save";
  const unsavedNoticeLabel = isChineseLocale
    ? "文本或数值项有未保存的更改"
    : "Unsaved changes in text fields";

  if (settings.status === "loading") {
    return (
      <View
        style={[
          styles.loadingWrap,
          { backgroundColor: theme.colors.surface0 },
        ]}
      >
        <Loading />
      </View>
    );
  }

  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <ScrollView
        style={[styles.scroll, { backgroundColor: theme.colors.surface0 }]}
        contentContainerStyle={styles.contentContainer}
      >
        <SettingsSection title={t("settings.sections.rendering")}>
          <SettingsCard>
            <SettingsRow
              label={t("settings.fields.reload.label")}
              error={t("settings.loadError", { error: settings.error })}
            />
            <SettingsAction
              label={t("settings.fields.reload.label")}
              actionLabel={t("settings.fields.reload.action")}
              disabled={settings.saving}
              onPress={() => {
                void handleReload();
              }}
            />
            {settings.status === "invalid" ? (
              <SettingsAction
                label={t("settings.fields.reset.label")}
                hint={t("settings.fields.reset.hint")}
                actionLabel={t("settings.fields.reset.action")}
                disabled={settings.saving}
                onPress={() => {
                  void handleReset();
                }}
              />
            ) : null}
          </SettingsCard>
        </SettingsSection>
      </ScrollView>
    );
  }

  const values = settings.values;

  const saveTrailingPill = isDirty ? (
    <Pressable
      accessibilityRole="button"
      disabled={settings.saving || hasValidationErrors}
      onPress={handleSaveDrafts}
      style={({ pressed }) => [
        styles.savePill,
        {
          backgroundColor: theme.colors.accent,
          opacity:
            settings.saving || hasValidationErrors
              ? 0.45
              : pressed
                ? 0.85
                : 1,
        },
      ]}
    >
      <Text
        style={[
          styles.savePillText,
          { color: theme.colors.accentForeground },
        ]}
      >
        {saveCompactLabel}
      </Text>
    </Pressable>
  ) : undefined;

  return (
    <ScrollView
      style={[styles.scroll, { backgroundColor: theme.colors.surface0 }]}
      contentContainerStyle={styles.contentContainer}
      keyboardShouldPersistTaps="handled"
    >
      {settings.saveError ? (
        <SettingsCard>
          <SettingsAction
            label={t("settings.fields.reload.label")}
            error={t("settings.saveFailed", { error: settings.saveError })}
            actionLabel={t("settings.fields.reload.action")}
            disabled={settings.saving}
            onPress={() => {
              void handleReload();
            }}
          />
        </SettingsCard>
      ) : null}

      <SettingsSection
        title={t("settings.sections.rendering")}
        trailing={saveTrailingPill}
      >
        <SettingsCard>
          <SettingsSelect<GhosttyRenderer>
            label={t("settings.fields.renderer.label")}
            hint={t("settings.fields.renderer.hint")}
            value={values.renderer}
            options={rendererOptions}
            disabled={settings.saving}
            onValueChange={(renderer) => handlePatchSetting({ renderer })}
          />
          <SettingsSwitch
            label={t("settings.fields.ligatures.label")}
            hint={t("settings.fields.ligatures.hint")}
            value={values.ligatures}
            disabled={settings.saving}
            onValueChange={(ligatures) => handlePatchSetting({ ligatures })}
          />
          <SettingsSwitch
            label={t("settings.fields.fontHinting.label")}
            hint={t("settings.fields.fontHinting.hint")}
            value={values.fontHinting}
            disabled={settings.saving}
            onValueChange={(fontHinting) => handlePatchSetting({ fontHinting })}
          />
          <SettingsSwitch
            label={t("settings.fields.showResizeOverlay.label")}
            hint={t("settings.fields.showResizeOverlay.hint")}
            value={values.showResizeOverlay}
            disabled={settings.saving}
            onValueChange={(showResizeOverlay) =>
              handlePatchSetting({ showResizeOverlay })
            }
          />
          <SettingsInput
            ref={scrollbackInputRef}
            label={t("settings.fields.scrollbackMb.label")}
            hint={t("settings.fields.scrollbackMb.hint")}
            error={scrollbackError}
            initialValue={draft.scrollbackMb}
            placeholder="10"
            disabled={settings.saving}
            onChangeText={(text) =>
              setDraft((prev) => ({ ...prev, scrollbackMb: text }))
            }
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sections.appearance")}>
        <SettingsCard>
          <SettingsSelect<GhosttyThemeMode>
            label={t("settings.fields.themeMode.label")}
            hint={t("settings.fields.themeMode.hint")}
            value={values.themeMode}
            options={themeModeOptions}
            disabled={settings.saving}
            onValueChange={(themeMode) => handlePatchSetting({ themeMode })}
          />
          <SettingsSelect<string>
            label={t("settings.fields.builtinTheme.label")}
            hint={t("settings.fields.builtinTheme.hint")}
            value={values.builtinTheme}
            options={builtinThemeOptions}
            disabled={settings.saving || values.themeMode !== "builtin"}
            onValueChange={(builtinTheme) =>
              handlePatchSetting({ builtinTheme })
            }
          />
          {values.themeMode === "custom" ? (
            <SettingsInput
              ref={customThemeInputRef}
              label={t("settings.fields.customThemeText.label")}
              hint={t("settings.fields.customThemeText.hint")}
              initialValue={draft.customThemeText}
              placeholder={t("settings.fields.customThemeText.placeholder")}
              disabled={settings.saving}
              onChangeText={(text) =>
                setDraft((prev) => ({ ...prev, customThemeText: text }))
              }
            />
          ) : null}
          <SettingsInput
            ref={fontFamilyInputRef}
            label={t("settings.fields.fontFamily.label")}
            hint={t("settings.fields.fontFamily.hint")}
            initialValue={draft.fontFamily}
            placeholder={t("settings.fields.fontFamily.placeholder")}
            disabled={settings.saving}
            onChangeText={(text) =>
              setDraft((prev) => ({ ...prev, fontFamily: text }))
            }
          />
          <SettingsInput
            ref={fontSizeInputRef}
            label={t("settings.fields.fontSize.label")}
            hint={t("settings.fields.fontSize.hint")}
            error={fontSizeError}
            initialValue={draft.fontSize}
            placeholder="14"
            disabled={settings.saving}
            onChangeText={(text) =>
              setDraft((prev) => ({ ...prev, fontSize: text }))
            }
          />
          <SettingsInput
            ref={customFontPathInputRef}
            label={t("settings.fields.customFontPath.label")}
            hint={t("settings.fields.customFontPath.hint")}
            initialValue={draft.customFontPath}
            placeholder={t("settings.fields.customFontPath.placeholder")}
            disabled={settings.saving}
            onChangeText={(text) =>
              setDraft((prev) => ({ ...prev, customFontPath: text }))
            }
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sections.shell")}>
        <SettingsCard>
          <SettingsInput
            ref={defaultShellInputRef}
            label={t("settings.fields.defaultShell.label")}
            hint={t("settings.fields.defaultShell.hint")}
            initialValue={draft.defaultShell}
            placeholder={t("settings.fields.defaultShell.placeholder")}
            disabled={settings.saving}
            onChangeText={(text) =>
              setDraft((prev) => ({ ...prev, defaultShell: text }))
            }
          />
          <SettingsSwitch
            label={t("settings.fields.tmuxAutoAttach.label")}
            hint={t("settings.fields.tmuxAutoAttach.hint")}
            value={values.tmuxAutoAttach}
            disabled={settings.saving}
            onValueChange={(tmuxAutoAttach) =>
              handlePatchSetting({ tmuxAutoAttach })
            }
          />
          <SettingsInput
            ref={tmuxPrefixInputRef}
            label={t("settings.fields.tmuxSessionPrefix.label")}
            hint={t("settings.fields.tmuxSessionPrefix.hint")}
            initialValue={draft.tmuxSessionPrefix}
            placeholder={t("settings.fields.tmuxSessionPrefix.placeholder")}
            disabled={settings.saving}
            onChangeText={(text) =>
              setDraft((prev) => ({ ...prev, tmuxSessionPrefix: text }))
            }
          />
          <SettingsSwitch
            label={t("settings.fields.macOptionIsMeta.label")}
            hint={t("settings.fields.macOptionIsMeta.hint")}
            value={values.macOptionIsMeta}
            disabled={settings.saving}
            onValueChange={(macOptionIsMeta) =>
              handlePatchSetting({ macOptionIsMeta })
            }
          />
          <SettingsAction
            label={t("settings.fields.reset.label")}
            hint={t("settings.fields.reset.hint")}
            actionLabel={t("settings.fields.reset.action")}
            disabled={settings.saving}
            onPress={() => {
              void handleReset();
            }}
          />
        </SettingsCard>
      </SettingsSection>

      {isDirty ? (
        <View
          style={[
            styles.saveBar,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text
            style={[
              styles.saveBarText,
              { color: theme.colors.foregroundMuted },
            ]}
          >
            {unsavedNoticeLabel}
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={settings.saving || hasValidationErrors}
            onPress={handleSaveDrafts}
            style={({ pressed }) => [
              styles.saveBarButton,
              {
                backgroundColor: theme.colors.accent,
                opacity:
                  settings.saving || hasValidationErrors
                    ? 0.45
                    : pressed
                      ? 0.85
                      : 1,
              },
            ]}
          >
            <Text
              style={[
                styles.saveBarButtonText,
                { color: theme.colors.accentForeground },
              ]}
            >
              {saveActionLabel}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  loadingWrap: {
    flex: 1,
  },
  scroll: {
    flex: 1,
  },
  contentContainer: {
    padding: 16,
    gap: 20,
    paddingBottom: 32,
  },
  savePill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  savePillText: {
    fontSize: 12,
    fontWeight: "600",
  },
  saveBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  saveBarText: {
    fontSize: 12,
    flex: 1,
  },
  saveBarButton: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 7,
  },
  saveBarButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
