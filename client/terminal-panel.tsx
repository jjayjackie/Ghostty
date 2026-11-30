import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  useRpc,
  useSettings,
  useSubscription,
  useTabState,
  useWorkspace,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, Loading, useToast } from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_GHOSTTY_SETTINGS,
  DEFAULT_GHOSTTY_TAB_STATE,
  GhosttyTabStateSchema,
  closeSessionRpc,
  createSessionRpc,
  getSessionRpc,
  ghosttySettings,
  listFontsRpc,
  listTmuxSessionsRpc,
  readFontFileRpc,
  resizeSessionRpc,
  sessionOutputSub,
  sessionStatusSub,
  writeInputRpc,
  type GhosttySettings,
  type GhosttyTabState,
  type PtyBackend,
  type SessionStatusEvent,
  type TmuxSessionInfo,
} from "../shared/contracts";
import { CURATED_GHOSTTY_THEMES } from "../shared/themes";
import { useGhosttyTranslation } from "./i18n";
import { GHOSTTY_PLUGIN_ICON } from "./icon";
import {
  GhosttyWebTerminalCanvas,
  isWebHost,
  type GhosttyWebTerminalHandle,
  type LocalFontBuffer,
  type TerminalConnectInfo,
} from "./web";

type ConnectionStatus =
  | "loading_fonts"
  | "connecting"
  | "connected"
  | "exited"
  | "error";

interface GridDimensions {
  readonly cols: number;
  readonly rows: number;
}

const hostFontBufferCache = new Map<
  string,
  Promise<readonly LocalFontBuffer[]>
>();

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

function basenameFromPath(input: string): string {
  const normalized = input.replace(/\\+/g, "/").replace(/\/+$/, "");
  if (!normalized) {
    return input;
  }
  const slashIndex = normalized.lastIndexOf("/");
  return slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized;
}

function shortenDirectoryPath(input: string): string {
  const normalized = input.replace(/\\+/g, "/").replace(/\/+$/, "");
  if (!normalized) {
    return "";
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length <= 2) {
    return normalized;
  }
  return `…/${segments.slice(-2).join("/")}`;
}

function formatGpuBackendName(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (normalized.includes("webgpu")) {
    return "WebGPU";
  }
  if (normalized.includes("webgl2") || normalized.includes("webgl")) {
    return "WebGL2";
  }
  return "Ghostty";
}

function getNextThemeOverride(currentOverride: string | null): string | null {
  if (currentOverride === null) {
    return CURATED_GHOSTTY_THEMES[0];
  }
  const idx = CURATED_GHOSTTY_THEMES.indexOf(
    currentOverride as (typeof CURATED_GHOSTTY_THEMES)[number],
  );
  if (idx < 0 || idx >= CURATED_GHOSTTY_THEMES.length - 1) {
    return null;
  }
  return CURATED_GHOSTTY_THEMES[idx + 1];
}

function resolveThemePillLabel(
  settings: GhosttySettings,
  themeOverride: string | null,
): string {
  if (themeOverride) {
    return themeOverride;
  }
  if (settings.themeMode === "builtin") {
    return settings.builtinTheme;
  }
  if (settings.themeMode === "custom") {
    return "Custom";
  }
  return "Paseo Sync";
}

interface GhosttySessionSubscriberProps {
  readonly sessionId: string;
  readonly onOutput: (chunk: Uint8Array) => void;
  readonly onStatus: (event: SessionStatusEvent) => void;
  readonly onSubscriptionError: (error: Error) => void;
}

function GhosttySessionSubscriber({
  sessionId,
  onOutput,
  onStatus,
  onSubscriptionError,
}: GhosttySessionSubscriberProps) {
  const outputInput = useMemo(
    () => ({ sessionId, replay: true }),
    [sessionId],
  );
  const statusInput = useMemo(() => ({ sessionId }), [sessionId]);

  const outputState = useSubscription(sessionOutputSub, outputInput, onOutput);
  const statusState = useSubscription(sessionStatusSub, statusInput, onStatus);

  useEffect(() => {
    if (outputState.status === "error") {
      onSubscriptionError(outputState.error);
    }
  }, [outputState, onSubscriptionError]);

  useEffect(() => {
    if (statusState.status === "error") {
      onSubscriptionError(statusState.error);
    }
  }, [statusState, onSubscriptionError]);

  return null;
}

interface ToolbarButtonProps {
  readonly label: string;
  readonly iconName?: string;
  readonly compact?: boolean;
  readonly disabled?: boolean;
  readonly borderColor: string;
  readonly backgroundColor: string;
  readonly activeBackgroundColor: string;
  readonly textColor: string;
  readonly onPress: () => void;
}

function ToolbarButton({
  label,
  iconName,
  compact = false,
  disabled = false,
  borderColor,
  backgroundColor,
  activeBackgroundColor,
  textColor,
  onPress,
}: ToolbarButtonProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.toolbarButton,
        {
          borderColor,
          backgroundColor: pressed ? activeBackgroundColor : backgroundColor,
          opacity: disabled ? 0.5 : 1,
        },
      ]}
    >
      {iconName ? <Icon name={iconName} size={12} color={textColor} /> : null}
      {!compact ? (
        <Text
          numberOfLines={1}
          style={[styles.toolbarButtonText, { color: textColor }]}
        >
          {label}
        </Text>
      ) : null}
    </Pressable>
  );
}

export function GhosttyTerminalPanel({
  workspaceId,
  tab,
  theme,
  host,
  layout,
}: PluginWorkspacePanelProps) {
  const { t } = useGhosttyTranslation();
  const toast = useToast();
  const workspace = useWorkspace(workspaceId);
  const settingsState = useSettings(ghosttySettings);
  const [tabState, setTabState] = useTabState<GhosttyTabState>(
    tab,
    GhosttyTabStateSchema,
    DEFAULT_GHOSTTY_TAB_STATE,
  );

  const createSession = useRpc(createSessionRpc);
  const getSession = useRpc(getSessionRpc);
  const writeInput = useRpc(writeInputRpc);
  const resizeSession = useRpc(resizeSessionRpc);
  const closeSession = useRpc(closeSessionRpc);
  const listFonts = useRpc(listFontsRpc);
  const readFontFile = useRpc(readFontFileRpc);
  const listTmuxSessions = useRpc(listTmuxSessionsRpc);

  const webSupported =
    layout.platform === "web" && Platform.OS === "web" && isWebHost();

  const effectiveSettings: GhosttySettings =
    settingsState.status === "ready"
      ? settingsState.values
      : DEFAULT_GHOSTTY_SETTINGS;

  const terminalRef = useRef<GhosttyWebTerminalHandle | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const tabStateRef = useRef<GhosttyTabState>(tabState);
  tabStateRef.current = tabState;

  const gridSizeRef = useRef<GridDimensions>({ cols: 120, rows: 36 });
  const lastSentSizeRef = useRef<{
    sessionId: string;
    cols: number;
    rows: number;
  } | null>(null);
  const bootstrapAttemptRef = useRef<number>(0);

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("loading_fonts");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [shellLabel, setShellLabel] = useState<string>("");
  const [cwdLabel, setCwdLabel] = useState<string>("");
  const [ptyBackend, setPtyBackend] = useState<PtyBackend | null>(null);
  const [gpuBackend, setGpuBackend] = useState<string>("");
  const [gridSize, setGridSize] = useState<GridDimensions>({
    cols: 120,
    rows: 36,
  });
  const [fontsLoading, setFontsLoading] = useState<boolean>(true);
  const [tmuxBarOpen, setTmuxBarOpen] = useState<boolean>(false);
  const [tmuxLoading, setTmuxLoading] = useState<boolean>(false);
  const [tmuxSessions, setTmuxSessions] = useState<readonly TmuxSessionInfo[]>(
    [],
  );

  useEffect(() => {
    return () => {
      bootstrapAttemptRef.current += 1;
    };
  }, []);

  const fontReloadKey = `${host.id}\0${effectiveSettings.fontFamily.trim()}\0${effectiveSettings.customFontPath.trim()}`;

  const loadHostFonts = useCallback(async (): Promise<LocalFontBuffer[]> => {
    const preferredFamily = effectiveSettings.fontFamily.trim();
    const customFontPath = effectiveSettings.customFontPath.trim();
    const cacheKey = `${host.id}\0${preferredFamily}\0${customFontPath}`;

    let pending = hostFontBufferCache.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        const listed = await listFonts({
          preferredFamily: preferredFamily || undefined,
          customFontPath: customFontPath || undefined,
        });
        if (!listed.fonts.length) {
          return [];
        }
        const results = await Promise.allSettled(
          listed.fonts.map(async (descriptor) => {
            const bytes = await readFontFile({ id: descriptor.id });
            return {
              data: bytes,
              name: descriptor.name,
            } satisfies LocalFontBuffer;
          }),
        );
        const buffers: LocalFontBuffer[] = [];
        for (const result of results) {
          if (
            result.status === "fulfilled" &&
            result.value.data.byteLength > 0
          ) {
            buffers.push(result.value);
          }
        }
        return buffers;
      })();
      hostFontBufferCache.set(cacheKey, pending);
    }

    try {
      const cached = await pending;
      if (cached.length === 0) {
        hostFontBufferCache.delete(cacheKey);
        return [];
      }
      return cached.map((entry) => ({
        data: entry.data.slice(),
        name: entry.name,
      }));
    } catch {
      hostFontBufferCache.delete(cacheKey);
      return [];
    }
  }, [
    effectiveSettings.customFontPath,
    effectiveSettings.fontFamily,
    host.id,
    listFonts,
    readFontFile,
  ]);

  const bootstrapSession = useCallback(
    async (
      initialSize: GridDimensions,
      options?: { forceNew?: boolean; tmuxSession?: string },
    ) => {
      const attempt = ++bootstrapAttemptRef.current;
      const cols = clampInt(initialSize.cols, 10, 500);
      const rows = clampInt(initialSize.rows, 4, 200);
      gridSizeRef.current = { cols, rows };
      setGridSize({ cols, rows });
      setConnectionStatus("connecting");
      setExitCode(null);
      setStatusMessage(null);

      try {
        const savedSessionId = tabStateRef.current.sessionId;
        if (
          !options?.forceNew &&
          !options?.tmuxSession &&
          savedSessionId &&
          savedSessionId.length > 0
        ) {
          try {
            const existing = await getSession({ sessionId: savedSessionId });
            if (attempt !== bootstrapAttemptRef.current) {
              return;
            }
            if (existing.exists && existing.alive) {
              activeSessionIdRef.current = savedSessionId;
              setActiveSessionId(savedSessionId);
              setConnectionStatus("connected");
              setShellLabel(
                existing.shell ? basenameFromPath(existing.shell) : "",
              );
              setCwdLabel(existing.cwd ?? "");
              setPtyBackend(existing.backend);
              tab.setModified(false);
              terminalRef.current?.notifyConnected(existing.shell ?? "shell");

              if (existing.cols !== cols || existing.rows !== rows) {
                lastSentSizeRef.current = {
                  sessionId: savedSessionId,
                  cols,
                  rows,
                };
                void resizeSession({
                  sessionId: savedSessionId,
                  cols,
                  rows,
                }).catch(() => undefined);
              }
              return;
            }
          } catch {
            // Existing session lookup failed; fall through to creating a new session.
          }
        }

        const created = await createSession({
          workspaceId,
          cols,
          rows,
          ...(options?.tmuxSession
            ? { tmuxSession: options.tmuxSession }
            : {}),
        });

        if (attempt !== bootstrapAttemptRef.current) {
          void closeSession({ sessionId: created.sessionId }).catch(
            () => undefined,
          );
          return;
        }

        activeSessionIdRef.current = created.sessionId;
        lastSentSizeRef.current = {
          sessionId: created.sessionId,
          cols,
          rows,
        };
        setActiveSessionId(created.sessionId);
        setConnectionStatus("connected");
        setShellLabel(basenameFromPath(created.shell));
        setCwdLabel(created.cwd);
        setPtyBackend(created.backend);
        tab.setModified(false);
        setTabState({
          ...tabStateRef.current,
          sessionId: created.sessionId,
        });
        terminalRef.current?.notifyConnected(created.shell);
        terminalRef.current?.focus();

        if (options?.tmuxSession) {
          toast.show(
            t("status.tmuxAttached", { name: options.tmuxSession }),
            { variant: "success" },
          );
        }
      } catch (err) {
        if (attempt !== bootstrapAttemptRef.current) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        activeSessionIdRef.current = null;
        setActiveSessionId(null);
        setConnectionStatus("error");
        setStatusMessage(message);
        terminalRef.current?.notifyError(message);
      }
    },
    [
      closeSession,
      createSession,
      getSession,
      resizeSession,
      setTabState,
      t,
      tab,
      toast,
      workspaceId,
    ],
  );

  const handleTerminalConnect = useCallback(
    (info: TerminalConnectInfo) => {
      void bootstrapSession(info);
    },
    [bootstrapSession],
  );

  const handleSendInput = useCallback(
    (data: string) => {
      const sessionId = activeSessionIdRef.current;
      if (!sessionId || !data) {
        return;
      }
      void writeInput({ sessionId, data }).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        setStatusMessage(message);
      });
    },
    [writeInput],
  );

  const handleResize = useCallback(
    (cols: number, rows: number) => {
      const nextCols = clampInt(cols, 10, 500);
      const nextRows = clampInt(rows, 4, 200);
      gridSizeRef.current = { cols: nextCols, rows: nextRows };
      setGridSize((prev) =>
        prev.cols === nextCols && prev.rows === nextRows
          ? prev
          : { cols: nextCols, rows: nextRows },
      );

      const sessionId = activeSessionIdRef.current;
      if (!sessionId) {
        return;
      }
      const prevSent = lastSentSizeRef.current;
      if (
        prevSent &&
        prevSent.sessionId === sessionId &&
        prevSent.cols === nextCols &&
        prevSent.rows === nextRows
      ) {
        return;
      }
      lastSentSizeRef.current = { sessionId, cols: nextCols, rows: nextRows };
      void resizeSession({
        sessionId,
        cols: nextCols,
        rows: nextRows,
      }).catch(() => undefined);
    },
    [resizeSession],
  );

  const handleOutputChunk = useCallback((chunk: Uint8Array) => {
    terminalRef.current?.feedOutput(chunk);
  }, []);

  const handleStatusEvent = useCallback(
    (event: SessionStatusEvent) => {
      if (event.type === "connected") {
        setConnectionStatus("connected");
        setExitCode(null);
        setStatusMessage(null);
        setShellLabel(basenameFromPath(event.shell));
        setCwdLabel(event.cwd);
        setPtyBackend(event.backend);
        tab.setModified(false);
        terminalRef.current?.notifyConnected(event.shell);
        return;
      }

      if (event.type === "exit") {
        setConnectionStatus("exited");
        setExitCode(event.exitCode);
        tab.setModified(false);
        terminalRef.current?.notifyExit(event.exitCode);
        return;
      }

      setConnectionStatus("error");
      setStatusMessage(event.message);
      terminalRef.current?.notifyError(event.message);
    },
    [tab],
  );

  const handleSubscriptionError = useCallback((error: Error) => {
    setConnectionStatus("error");
    setStatusMessage(error.message);
    terminalRef.current?.notifyError(error.message);
  }, []);

  const handleFontsLoadingChange = useCallback((loading: boolean) => {
    setFontsLoading(loading);
    if (loading) {
      setConnectionStatus((prev) =>
        prev === "connected" ? prev : "loading_fonts",
      );
    }
  }, []);

  const handleRestartSession = useCallback(
    (tmuxSession?: string) => {
      const previousSessionId = activeSessionIdRef.current;
      activeSessionIdRef.current = null;
      lastSentSizeRef.current = null;
      setActiveSessionId(null);
      setTmuxBarOpen(false);
      terminalRef.current?.resetDecoder();
      terminalRef.current?.clearScreen();

      if (previousSessionId) {
        void closeSession({ sessionId: previousSessionId }).catch(
          () => undefined,
        );
      }

      void bootstrapSession(gridSizeRef.current, {
        forceNew: true,
        tmuxSession,
      });

      if (!tmuxSession) {
        toast.show(t("status.restarted"), { variant: "info" });
      }
    },
    [bootstrapSession, closeSession, t, toast],
  );

  const handleCycleTheme = useCallback(() => {
    const nextOverride = getNextThemeOverride(tabStateRef.current.themeOverride);
    setTabState({
      ...tabStateRef.current,
      themeOverride: nextOverride,
    });
  }, [setTabState]);

  const handleToggleSearch = useCallback(() => {
    terminalRef.current?.toggleSearch();
  }, []);

  const handleCopySelection = useCallback(async () => {
    const copied = (await terminalRef.current?.copySelection()) ?? false;
    if (copied) {
      toast.show(t("status.copied"), { variant: "success" });
    } else {
      toast.show(t("status.noSelection"), { variant: "info" });
    }
  }, [t, toast]);

  const handleClearScreen = useCallback(() => {
    terminalRef.current?.clearScreen();
    terminalRef.current?.focus();
  }, []);

  const handleToggleTmuxBar = useCallback(async () => {
    if (tmuxBarOpen) {
      setTmuxBarOpen(false);
      return;
    }
    setTmuxLoading(true);
    try {
      const result = await listTmuxSessions({ workspaceId });
      if (!result.available) {
        toast.show(t("status.tmuxUnavailable"), { variant: "warning" });
        return;
      }
      if (result.sessions.length === 0) {
        toast.show(t("status.noTmuxSessions"), { variant: "info" });
        return;
      }
      setTmuxSessions(result.sessions);
      setTmuxBarOpen(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error(message);
    } finally {
      setTmuxLoading(false);
    }
  }, [listTmuxSessions, t, tmuxBarOpen, toast, workspaceId]);

  if (!webSupported) {
    const workspaceName = workspace?.title ?? workspace?.name ?? workspaceId;
    const workspaceDir = workspace?.directory ?? workspace?.projectRootPath ?? "";

    return (
      <View
        style={[
          styles.fallbackContainer,
          { backgroundColor: theme.colors.surface0 },
        ]}
      >
        <View
          style={[
            styles.fallbackCard,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <View
            style={[
              styles.fallbackIconWrap,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon
              icon={GHOSTTY_PLUGIN_ICON}
              size={28}
              color={theme.colors.accent}
            />
          </View>

          <Text
            style={[styles.fallbackTitle, { color: theme.colors.foreground }]}
          >
            {t("mobile.title")}
          </Text>
          <Text
            style={[
              styles.fallbackDescription,
              { color: theme.colors.foregroundMuted },
            ]}
          >
            {t("mobile.description")}
          </Text>
          <Text
            style={[styles.fallbackHint, { color: theme.colors.foregroundMuted }]}
          >
            {t("mobile.hint")}
          </Text>

          <View
            style={[
              styles.fallbackMeta,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[
                styles.fallbackMetaTitle,
                { color: theme.colors.foreground },
              ]}
            >
              {workspaceName}
            </Text>
            {workspaceDir ? (
              <Text
                numberOfLines={1}
                ellipsizeMode="middle"
                style={[
                  styles.fallbackMetaPath,
                  { color: theme.colors.foregroundMuted },
                ]}
              >
                {workspaceDir}
              </Text>
            ) : null}
          </View>
        </View>
      </View>
    );
  }

  if (settingsState.status === "loading") {
    return (
      <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]}>
        <Loading />
      </View>
    );
  }

  const statusDotColor =
    connectionStatus === "connected"
      ? theme.colors.statusSuccess
      : connectionStatus === "error"
        ? theme.colors.statusDanger
        : theme.colors.statusWarning;

  const backendBadgeLabel = `${formatGpuBackendName(gpuBackend)} · libghostty-vt`;
  const resolvedCwd = cwdLabel || workspace?.directory || "";
  const contextMetaParts: string[] = [];
  if (shellLabel) {
    contextMetaParts.push(shellLabel);
  }
  if (resolvedCwd) {
    contextMetaParts.push(shortenDirectoryPath(resolvedCwd));
  }
  if (ptyBackend === "python-pty") {
    contextMetaParts.push("python-pty");
  }
  const contextMetaText = fontsLoading
    ? t("status.loadingFonts")
    : connectionStatus === "connecting"
      ? t("status.connecting")
      : contextMetaParts.join(" · ");

  const activeThemeLabel = resolveThemePillLabel(
    effectiveSettings,
    tabState.themeOverride,
  );

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]}>
      {activeSessionId ? (
        <GhosttySessionSubscriber
          key={activeSessionId}
          sessionId={activeSessionId}
          onOutput={handleOutputChunk}
          onStatus={handleStatusEvent}
          onSubscriptionError={handleSubscriptionError}
        />
      ) : null}

      <View
        style={[
          styles.toolbar,
          {
            backgroundColor: theme.colors.surface1,
            borderBottomColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.toolbarLeft}>
          <View
            style={[styles.statusDot, { backgroundColor: statusDotColor }]}
          />
          <View
            style={[
              styles.backendBadge,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon
              icon={GHOSTTY_PLUGIN_ICON}
              size={12}
              color={theme.colors.accent}
            />
            <Text
              numberOfLines={1}
              style={[
                styles.backendBadgeText,
                { color: theme.colors.foreground },
              ]}
            >
              {backendBadgeLabel}
            </Text>
          </View>

          {!layout.compact && contextMetaText ? (
            <Text
              numberOfLines={1}
              ellipsizeMode="middle"
              style={[
                styles.contextMetaText,
                { color: theme.colors.foregroundMuted },
              ]}
            >
              {contextMetaText}
            </Text>
          ) : null}
        </View>

        <View style={styles.toolbarRight}>
          {!layout.compact ? (
            <Text
              style={[
                styles.sizeText,
                { color: theme.colors.foregroundMuted },
              ]}
            >
              {t("status.sessionSize", {
                cols: gridSize.cols,
                rows: gridSize.rows,
              })}
            </Text>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${t("toolbar.theme")}: ${activeThemeLabel}`}
            onPress={handleCycleTheme}
            style={({ pressed }) => [
              styles.themePill,
              {
                borderColor: tabState.themeOverride
                  ? theme.colors.accent
                  : theme.colors.border,
                backgroundColor: pressed
                  ? theme.colors.surface0
                  : theme.colors.surface2,
              },
            ]}
          >
            <Icon
              name="Palette"
              size={12}
              color={
                tabState.themeOverride
                  ? theme.colors.accent
                  : theme.colors.foregroundMuted
              }
            />
            <Text
              numberOfLines={1}
              style={[
                styles.themePillText,
                { color: theme.colors.foreground },
              ]}
            >
              {activeThemeLabel}
            </Text>
          </Pressable>

          <ToolbarButton
            label={t("toolbar.tmux")}
            iconName="Layers"
            compact={layout.compact}
            disabled={tmuxLoading}
            borderColor={tmuxBarOpen ? theme.colors.accent : theme.colors.border}
            backgroundColor={theme.colors.surface2}
            activeBackgroundColor={theme.colors.surface0}
            textColor={theme.colors.foreground}
            onPress={() => {
              void handleToggleTmuxBar();
            }}
          />

          <ToolbarButton
            label={t("toolbar.search")}
            iconName="Search"
            compact={layout.compact}
            borderColor={theme.colors.border}
            backgroundColor={theme.colors.surface2}
            activeBackgroundColor={theme.colors.surface0}
            textColor={theme.colors.foreground}
            onPress={handleToggleSearch}
          />

          <ToolbarButton
            label={t("toolbar.copy")}
            iconName="Copy"
            compact={layout.compact}
            borderColor={theme.colors.border}
            backgroundColor={theme.colors.surface2}
            activeBackgroundColor={theme.colors.surface0}
            textColor={theme.colors.foreground}
            onPress={() => {
              void handleCopySelection();
            }}
          />

          <ToolbarButton
            label={t("toolbar.clear")}
            iconName="Trash2"
            compact={layout.compact}
            borderColor={theme.colors.border}
            backgroundColor={theme.colors.surface2}
            activeBackgroundColor={theme.colors.surface0}
            textColor={theme.colors.foreground}
            onPress={handleClearScreen}
          />

          <ToolbarButton
            label={t("toolbar.restart")}
            iconName="RotateCw"
            compact={layout.compact}
            borderColor={theme.colors.border}
            backgroundColor={theme.colors.surface2}
            activeBackgroundColor={theme.colors.surface0}
            textColor={theme.colors.foreground}
            onPress={() => handleRestartSession()}
          />
        </View>
      </View>

      {tmuxBarOpen && tmuxSessions.length > 0 ? (
        <View
          style={[
            styles.subBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderBottomColor: theme.colors.border,
            },
          ]}
        >
          <View style={styles.tmuxChipsWrap}>
            {tmuxSessions.map((session) => (
              <Pressable
                key={session.name}
                accessibilityRole="button"
                onPress={() => handleRestartSession(session.name)}
                style={({ pressed }) => [
                  styles.tmuxChip,
                  {
                    backgroundColor: pressed
                      ? theme.colors.surface0
                      : theme.colors.surface2,
                    borderColor: session.attached
                      ? theme.colors.accent
                      : theme.colors.border,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.tmuxChipText,
                    { color: theme.colors.foreground },
                  ]}
                >
                  {session.name} ({session.windows})
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}

      {connectionStatus === "exited" ? (
        <View
          style={[
            styles.statusBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderBottomColor: theme.colors.border,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[
              styles.statusBannerText,
              { color: theme.colors.statusWarning },
            ]}
          >
            {t("status.exited", { code: exitCode ?? 0 })}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => handleRestartSession()}
            style={({ pressed }) => [
              styles.bannerActionButton,
              {
                backgroundColor: theme.colors.accent,
                opacity: pressed ? 0.85 : 1,
              },
            ]}
          >
            <Text
              style={[
                styles.bannerActionText,
                { color: theme.colors.accentForeground },
              ]}
            >
              {t("toolbar.restart")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {connectionStatus === "error" ? (
        <View
          style={[
            styles.statusBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderBottomColor: theme.colors.statusDanger,
            },
          ]}
        >
          <Text
            numberOfLines={2}
            style={[
              styles.statusBannerText,
              { color: theme.colors.statusDanger },
            ]}
          >
            {t("status.error", { message: statusMessage ?? "" })}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => handleRestartSession()}
            style={({ pressed }) => [
              styles.bannerActionButton,
              {
                backgroundColor: theme.colors.accent,
                opacity: pressed ? 0.85 : 1,
              },
            ]}
          >
            <Text
              style={[
                styles.bannerActionText,
                { color: theme.colors.accentForeground },
              ]}
            >
              {t("toolbar.restart")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      <View
        style={[
          styles.terminalSurfaceHost,
          { backgroundColor: theme.colors.surface0 },
        ]}
      >
        <GhosttyWebTerminalCanvas
          ref={terminalRef}
          settings={effectiveSettings}
          paseoThemeColors={theme.colors}
          themeOverride={tabState.themeOverride}
          fontReloadKey={fontReloadKey}
          loadFonts={loadHostFonts}
          onConnect={handleTerminalConnect}
          onSendInput={handleSendInput}
          onResize={handleResize}
          onBackendChange={setGpuBackend}
          onFontsLoadingChange={handleFontsLoadingChange}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: 1,
    gap: 8,
  },
  toolbarLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 1,
    minWidth: 0,
  },
  toolbarRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    flexShrink: 0,
  },
  backendBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
    flexShrink: 0,
  },
  backendBadgeText: {
    fontSize: 11,
    fontWeight: "600",
    fontFamily: "monospace",
  },
  contextMetaText: {
    fontSize: 12,
    fontFamily: "monospace",
    flexShrink: 1,
    minWidth: 0,
  },
  sizeText: {
    fontSize: 11,
    fontFamily: "monospace",
    marginRight: 2,
  },
  themePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    maxWidth: 150,
  },
  themePillText: {
    fontSize: 11,
    fontWeight: "500",
  },
  toolbarButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  toolbarButtonText: {
    fontSize: 11,
    fontWeight: "500",
  },
  subBanner: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  tmuxChipsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  tmuxChip: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  tmuxChipText: {
    fontSize: 11,
    fontFamily: "monospace",
    fontWeight: "500",
  },
  statusBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderBottomWidth: 1,
    gap: 10,
  },
  statusBannerText: {
    fontSize: 12,
    fontWeight: "500",
    flex: 1,
  },
  bannerActionButton: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  bannerActionText: {
    fontSize: 12,
    fontWeight: "600",
  },
  terminalSurfaceHost: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    overflow: "hidden",
  },
  fallbackContainer: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  fallbackCard: {
    width: "100%",
    maxWidth: 420,
    borderRadius: 12,
    borderWidth: 1,
    padding: 20,
    alignItems: "center",
    gap: 10,
  },
  fallbackIconWrap: {
    width: 52,
    height: 52,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 4,
  },
  fallbackTitle: {
    fontSize: 16,
    fontWeight: "600",
    textAlign: "center",
  },
  fallbackDescription: {
    fontSize: 13,
    lineHeight: 19,
    textAlign: "center",
  },
  fallbackHint: {
    fontSize: 12,
    lineHeight: 17,
    textAlign: "center",
  },
  fallbackMeta: {
    width: "100%",
    marginTop: 6,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 2,
  },
  fallbackMetaTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  fallbackMetaPath: {
    fontSize: 11,
    fontFamily: "monospace",
  },
});
