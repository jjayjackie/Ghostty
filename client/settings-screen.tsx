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

type DraftFieldKey =
  | "scrollbackMb"
  | "customThemeText"
  | "fontFamily"
  | "fontSize"
  | "customFontPath"
  | "defaultShell"
  | "tmuxSessionPrefix";

const DRAFT_FIELD_KEYS: readonly DraftFieldKey[] = [
  "scrollbackMb",
  "customThemeText",
  "fontFamily",
  "fontSize",
  "customFontPath",
  "defaultShell",
  "tmuxSessionPrefix",
];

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

function isFieldDifferentFromServer(
  field: DraftFieldKey,
  draftValue: string,
  serverValues: GhosttySettings,
): boolean {
  if (field === "scrollbackMb") {
    return draftValue.trim() !== String(serverValues.scrollbackMb);
  }
  if (field === "fontSize") {
    return draftValue.trim() !== String(serverValues.fontSize);
  }
  return draftValue !== serverValues[field];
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
  const [dirtyFields, setDirtyFields] = useState<ReadonlySet<DraftFieldKey>>(
    () => new Set(),
  );
  const dirtyFieldsRef = useRef<ReadonlySet<DraftFieldKey>>(dirtyFields);
  dirtyFieldsRef.current = dirtyFields;

  const scrollbackInputRef = useRef<SettingsInputHandle | null>(null);
  const customThemeInputRef = useRef<SettingsInputHandle | null>(null);
  const fontFamilyInputRef = useRef<SettingsInputHandle | null>(null);
  const fontSizeInputRef = useRef<SettingsInputHandle | null>(null);
  const customFontPathInputRef = useRef<SettingsInputHandle | null>(null);
  const defaultShellInputRef = useRef<SettingsInputHandle | null>(null);
  const tmuxPrefixInputRef = useRef<SettingsInputHandle | null>(null);

  const baseRevisionRef = useRef<string | null>(null);
  const lastSaveErrorRef = useRef<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  const getInputHandle = useCallback(
    (field: DraftFieldKey): SettingsInputHandle | null => {
      switch (field) {
        case "scrollbackMb":
          return scrollbackInputRef.current;
        case "customThemeText":
          return customThemeInputRef.current;
        case "fontFamily":
          return fontFamilyInputRef.current;
        case "fontSize":
          return fontSizeInputRef.current;
        case "customFontPath":
          return customFontPathInputRef.current;
        case "defaultShell":
          return defaultShellInputRef.current;
        case "tmuxSessionPrefix":
          return tmuxPrefixInputRef.current;
      }
    },
    [],
  );

  const syncAllInputsToDraft = useCallback(
    (nextDraft: SettingsTextDraft) => {
      setDraft(nextDraft);
      for (const field of DRAFT_FIELD_KEYS) {
        getInputHandle(field)?.replaceText(nextDraft[field]);
      }
    },
    [getInputHandle],
  );

  /**
   * M9: Sync non-dirty text fields when revision changes from another client or
   * isolated switch save, preserving any in-progress dirty user drafts untouched.
   */
  useEffect(() => {
    if (!readyValues || !readyRevision) {
      return;
    }
    const syncKey = `${readyRevision}:${reloadNonce}`;
    if (baseRevisionRef.current === syncKey) {
      return;
    }
    baseRevisionRef.current = syncKey;

    const serverDraft = createTextDraft(readyValues);
    const currentDirty = dirtyFieldsRef.current;

    setDraft((prev) => ({
      scrollbackMb: currentDirty.has("scrollbackMb")
        ? prev.scrollbackMb
        : serverDraft.scrollbackMb,
      customThemeText: currentDirty.has("customThemeText")
        ? prev.customThemeText
        : serverDraft.customThemeText,
      fontFamily: currentDirty.has("fontFamily")
        ? prev.fontFamily
        : serverDraft.fontFamily,
      fontSize: currentDirty.has("fontSize")
        ? prev.fontSize
        : serverDraft.fontSize,
      customFontPath: currentDirty.has("customFontPath")
        ? prev.customFontPath
        : serverDraft.customFontPath,
      defaultShell: currentDirty.has("defaultShell")
        ? prev.defaultShell
        : serverDraft.defaultShell,
      tmuxSessionPrefix: currentDirty.has("tmuxSessionPrefix")
        ? prev.tmuxSessionPrefix
        : serverDraft.tmuxSessionPrefix,
    }));

    for (const field of DRAFT_FIELD_KEYS) {
      if (!currentDirty.has(field)) {
        getInputHandle(field)?.replaceText(serverDraft[field]);
      }
    }
  }, [getInputHandle, readyRevision, readyValues, reloadNonce]);

  useEffect(() => {
    if (settings.saveError && settings.saveError !== lastSaveErrorRef.current) {
      lastSaveErrorRef.current = settings.saveError;
      toast.error(t("settings.saveFailed", { error: settings.saveError }));
    } else if (!settings.saveError) {
      lastSaveErrorRef.current = null;
    }
  }, [settings.saveError, t, toast]);

  const handleDraftChange = useCallback(
    (field: DraftFieldKey, text: string) => {
      setDraft((prev) => ({ ...prev, [field]: text }));
      const nextDirty = new Set(dirtyFieldsRef.current);
      if (
        !readyValues ||
        isFieldDifferentFromServer(field, text, readyValues)
      ) {
        nextDirty.add(field);
      } else {
        nextDirty.delete(field);
      }
      dirtyFieldsRef.current = nextDirty;
      setDirtyFields(nextDirty);
    },
    [readyValues],
  );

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

  const isDirty = dirtyFields.size > 0;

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

  const persistValidated = useCallback(
    async (candidate: GhosttySettings): Promise<GhosttySettings | null> => {
      if (!readyRevision) {
        return null;
      }
      const parsed = GhosttySettingsSchema.safeParse(candidate);
      if (!parsed.success) {
        const message =
          parsed.error.issues[0]?.message ?? t("settings.validationError");
        toast.error(t("settings.saveFailed", { error: message }));
        return null;
      }
      const ok = await settings.save(parsed.data, readyRevision);
      if (!ok) {
        return null;
      }
      toast.show(t("settings.saved"), { variant: "success" });
      return parsed.data;
    },
    [readyRevision, settings, t, toast],
  );

  /**
   * M9: Isolated switch/select save. Merges ONLY the single toggled/selected field
   * onto the latest clean server settings.values — never sweeping dirty/invalid text drafts.
   */
  const handlePatchImmediate = useCallback(
    (patch: Partial<GhosttySettings>) => {
      if (!readyValues || settings.saving) {
        return;
      }
      void persistValidated({
        ...readyValues,
        ...patch,
      });
    },
    [persistValidated, readyValues, settings.saving],
  );

  /**
   * M9: Explicit Save for dirty text/numeric inputs with strict numeric validation.
   */
  const handleSaveDrafts = useCallback(() => {
    if (!readyValues || settings.saving || dirtyFieldsRef.current.size === 0) {
      return;
    }

    if (hasValidationErrors) {
      toast.error(t("settings.validationError"));
      return;
    }

    const activeDirty = dirtyFieldsRef.current;
    const candidate: GhosttySettings = {
      ...readyValues,
      ...(activeDirty.has("scrollbackMb") && parsedScrollbackMb !== null
        ? { scrollbackMb: parsedScrollbackMb }
        : {}),
      ...(activeDirty.has("customThemeText")
        ? { customThemeText: draft.customThemeText }
        : {}),
      ...(activeDirty.has("fontFamily")
        ? { fontFamily: draft.fontFamily }
        : {}),
      ...(activeDirty.has("fontSize") && parsedFontSize !== null
        ? { fontSize: parsedFontSize }
        : {}),
      ...(activeDirty.has("customFontPath")
        ? { customFontPath: draft.customFontPath }
        : {}),
      ...(activeDirty.has("defaultShell")
        ? { defaultShell: draft.defaultShell }
        : {}),
      ...(activeDirty.has("tmuxSessionPrefix")
        ? { tmuxSessionPrefix: draft.tmuxSessionPrefix }
        : {}),
    };

    void persistValidated(candidate).then((saved) => {
      if (!saved) {
        return;
      }
      const empty = new Set<DraftFieldKey>();
      dirtyFieldsRef.current = empty;
      setDirtyFields(empty);
      syncAllInputsToDraft(createTextDraft(saved));
    });
  }, [
    draft,
    hasValidationErrors,
    parsedFontSize,
    parsedScrollbackMb,
    persistValidated,
    readyValues,
    settings.saving,
    syncAllInputsToDraft,
    t,
    toast,
  ]);

  /**
   * M9: Explicit Reset resync. Clears dirtyFields and resets all SettingsInputHandle
   * refs directly to DEFAULT_GHOSTTY_SETTINGS even if the revision string is unchanged.
   */
  const handleReset = useCallback(async () => {
    if (settings.saving) {
      return;
    }
    const ok = await settings.reset();
    if (ok) {
      const empty = new Set<DraftFieldKey>();
      dirtyFieldsRef.current = empty;
      setDirtyFields(empty);
      syncAllInputsToDraft(createTextDraft(DEFAULT_GHOSTTY_SETTINGS));
      toast.show(t("settings.resetConfirm"), { variant: "success" });
    }
  }, [settings, syncAllInputsToDraft, t, toast]);

  const handleReload = useCallback(async () => {
    const empty = new Set<DraftFieldKey>();
    dirtyFieldsRef.current = empty;
    setDirtyFields(empty);
    baseRevisionRef.current = null;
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
  const appliesNextSessionHint = t("settings.appliesNextSessionHint");

  const saveTrailingPill = isDirty ? (
    <Pressable
      accessibilityRole="button"
      disabled={settings.saving}
      onPress={handleSaveDrafts}
      style={({ pressed }) => [
        styles.savePill,
        {
          backgroundColor: hasValidationErrors
            ? theme.colors.statusWarning
            : theme.colors.accent,
          opacity: settings.saving ? 0.45 : pressed ? 0.85 : 1,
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
            hint={`${t("settings.fields.renderer.hint")} ${appliesNextSessionHint}`}
            value={values.renderer}
            options={rendererOptions}
            disabled={settings.saving}
            onValueChange={(renderer) => handlePatchImmediate({ renderer })}
          />
          <SettingsSwitch
            label={t("settings.fields.ligatures.label")}
            hint={t("settings.fields.ligatures.hint")}
            value={values.ligatures}
            disabled={settings.saving}
            onValueChange={(ligatures) => handlePatchImmediate({ ligatures })}
          />
          <SettingsSwitch
            label={t("settings.fields.fontHinting.label")}
            hint={t("settings.fields.fontHinting.hint")}
            value={values.fontHinting}
            disabled={settings.saving}
            onValueChange={(fontHinting) =>
              handlePatchImmediate({ fontHinting })
            }
          />
          <SettingsSwitch
            label={t("settings.fields.showResizeOverlay.label")}
            hint={`${t("settings.fields.showResizeOverlay.hint")} ${appliesNextSessionHint}`}
            value={values.showResizeOverlay}
            disabled={settings.saving}
            onValueChange={(showResizeOverlay) =>
              handlePatchImmediate({ showResizeOverlay })
            }
          />
          <SettingsInput
            ref={scrollbackInputRef}
            label={t("settings.fields.scrollbackMb.label")}
            hint={`${t("settings.fields.scrollbackMb.hint")} ${appliesNextSessionHint}`}
            error={scrollbackError}
            initialValue={draft.scrollbackMb}
            placeholder="10"
            disabled={settings.saving}
            onChangeText={(text) => handleDraftChange("scrollbackMb", text)}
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
            onValueChange={(themeMode) => handlePatchImmediate({ themeMode })}
          />
          <SettingsSelect<string>
            label={t("settings.fields.builtinTheme.label")}
            hint={t("settings.fields.builtinTheme.hint")}
            value={values.builtinTheme}
            options={builtinThemeOptions}
            disabled={settings.saving || values.themeMode !== "builtin"}
            onValueChange={(builtinTheme) =>
              handlePatchImmediate({ builtinTheme })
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
                handleDraftChange("customThemeText", text)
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
            onChangeText={(text) => handleDraftChange("fontFamily", text)}
          />
          <SettingsInput
            ref={fontSizeInputRef}
            label={t("settings.fields.fontSize.label")}
            hint={t("settings.fields.fontSize.hint")}
            error={fontSizeError}
            initialValue={draft.fontSize}
            placeholder="14"
            disabled={settings.saving}
            onChangeText={(text) => handleDraftChange("fontSize", text)}
          />
          <SettingsInput
            ref={customFontPathInputRef}
            label={t("settings.fields.customFontPath.label")}
            hint={t("settings.fields.customFontPath.hint")}
            initialValue={draft.customFontPath}
            placeholder={t("settings.fields.customFontPath.placeholder")}
            disabled={settings.saving}
            onChangeText={(text) => handleDraftChange("customFontPath", text)}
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
            onChangeText={(text) => handleDraftChange("defaultShell", text)}
          />
          <SettingsSwitch
            label={t("settings.fields.tmuxAutoAttach.label")}
            hint={t("settings.fields.tmuxAutoAttach.hint")}
            value={values.tmuxAutoAttach}
            disabled={settings.saving}
            onValueChange={(tmuxAutoAttach) =>
              handlePatchImmediate({ tmuxAutoAttach })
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
              handleDraftChange("tmuxSessionPrefix", text)
            }
          />
          <SettingsSwitch
            label={t("settings.fields.macOptionIsMeta.label")}
            hint={t("settings.fields.macOptionIsMeta.hint")}
            value={values.macOptionIsMeta}
            disabled={settings.saving}
            onValueChange={(macOptionIsMeta) =>
              handlePatchImmediate({ macOptionIsMeta })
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
              borderColor: hasValidationErrors
                ? theme.colors.statusWarning
                : theme.colors.border,
            },
          ]}
        >
          <Text
            style={[
              styles.saveBarText,
              {
                color: hasValidationErrors
                  ? theme.colors.statusWarning
                  : theme.colors.foregroundMuted,
              },
            ]}
          >
            {hasValidationErrors
              ? t("settings.validationError")
              : unsavedNoticeLabel}
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={settings.saving}
            onPress={handleSaveDrafts}
            style={({ pressed }) => [
              styles.saveBarButton,
              {
                backgroundColor: hasValidationErrors
                  ? theme.colors.statusWarning
                  : theme.colors.accent,
                opacity: settings.saving ? 0.45 : pressed ? 0.85 : 1,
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
