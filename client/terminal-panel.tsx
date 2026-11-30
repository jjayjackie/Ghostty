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
  parseStreamRecoveryError,
  readFontFileRpc,
  resizeSessionRpc,
  sessionOutputSub,
  sessionStatusSub,
  writeInputRpc,
  type GhosttyRenderer,
  type GhosttySettings,
  type GhosttyTabState,
  type PtyBackend,
  type SessionStatusEvent,
  type TmuxSessionInfo,
} from "../shared/contracts";
import { decodeStreamFrame, reconcileStreamFrame } from "../shared/stream-frame";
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
  | "ended"
  | "error";

interface GridDimensions {
  readonly cols: number;
  readonly rows: number;
}

interface RendererMountConfig {
  readonly renderer: GhosttyRenderer;
  readonly scrollbackMb: number;
  readonly showResizeOverlay: boolean;
}

interface PendingHandover {
  readonly newSessionId: string;
  readonly newSessionGen: number;
  readonly previousSessionId: string;
  readonly previousSnapshot: {
    readonly shellLabel: string;
    readonly cwdLabel: string;
    readonly ptyBackend: PtyBackend | null;
    readonly connectionStatus: ConnectionStatus;
    readonly appliedOffset: number;
    readonly streamFromOffset: number;
  };
  readonly tmuxName?: string;
}

interface CachedFontEntry {
  readonly data: Uint8Array;
  readonly name: string;
  readonly cachedAt: number;
}

const MAX_FONT_CACHE_BYTES = 32 * 1024 * 1024;
const FONT_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CONSECUTIVE_RESYNC_ATTEMPTS = 5;
const INPUT_ERROR_TOAST_COOLDOWN_MS = 3000;

class BoundedFontCache {
  private readonly entries = new Map<string, CachedFontEntry>();
  private totalBytes = 0;

  private evictKey(key: string): void {
    const existing = this.entries.get(key);
    if (!existing) {
      return;
    }
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - existing.data.byteLength);
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now - entry.cachedAt > FONT_CACHE_TTL_MS) {
        this.evictKey(key);
      }
    }
  }

  get(key: string): CachedFontEntry | null {
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }
    const now = Date.now();
    if (now - entry.cachedAt > FONT_CACHE_TTL_MS) {
      this.evictKey(key);
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key: string, data: Uint8Array, name: string): void {
    if (data.byteLength === 0 || data.byteLength > MAX_FONT_CACHE_BYTES) {
      return;
    }
    const now = Date.now();
    this.pruneExpired(now);
    this.evictKey(key);

    while (
      this.totalBytes + data.byteLength > MAX_FONT_CACHE_BYTES &&
      this.entries.size > 0
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.evictKey(oldestKey);
    }

    if (this.totalBytes + data.byteLength > MAX_FONT_CACHE_BYTES) {
      return;
    }

    this.entries.set(key, {
      data: data.slice(),
      name,
      cachedAt: now,
    });
    this.totalBytes += data.byteLength;
  }
}

const boundedFontCache = new BoundedFontCache();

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

function formatGpuBackendName(
  raw: string,
  rendererError: string | null,
): string {
  if (rendererError !== null) {
    return "Unavailable";
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "webgpu") {
    return "WebGPU";
  }
  if (normalized === "webgl2" || normalized === "webgl") {
    return "WebGL2";
  }
  if (normalized === "none") {
    return "Unavailable";
  }
  return "Init…";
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
  readonly sessionGen: number;
  readonly subNonce: number;
  readonly fromOffset: number;
  readonly onOutput: (
    sessionId: string,
    sessionGen: number,
    subNonce: number,
    chunk: Uint8Array,
  ) => void;
  readonly onOutputLive: (
    sessionId: string,
    sessionGen: number,
    subNonce: number,
  ) => void;
  readonly onStatus: (
    sessionId: string,
    sessionGen: number,
    event: SessionStatusEvent,
  ) => void;
  readonly onOutputSubscriptionError: (
    sessionId: string,
    sessionGen: number,
    subNonce: number,
    error: Error,
  ) => void;
  readonly onOutputSubscriptionClosed: (
    sessionId: string,
    sessionGen: number,
    subNonce: number,
  ) => void;
  readonly onStatusSubscriptionError: (
    sessionId: string,
    sessionGen: number,
    subNonce: number,
    error: Error,
  ) => void;
}

function GhosttySessionSubscriber({
  sessionId,
  sessionGen,
  subNonce,
  fromOffset,
  onOutput,
  onOutputLive,
  onStatus,
  onOutputSubscriptionError,
  onOutputSubscriptionClosed,
  onStatusSubscriptionError,
}: GhosttySessionSubscriberProps) {
  const outputInput = useMemo(
    () => ({ sessionId, fromOffset }),
    [sessionId, fromOffset],
  );
  const statusInput = useMemo(() => ({ sessionId }), [sessionId]);

  const handleOutput = useCallback(
    (chunk: Uint8Array) => {
      onOutput(sessionId, sessionGen, subNonce, chunk);
    },
    [onOutput, sessionGen, sessionId, subNonce],
  );

  const handleStatus = useCallback(
    (event: SessionStatusEvent) => {
      onStatus(sessionId, sessionGen, event);
    },
    [onStatus, sessionGen, sessionId],
  );

  const outputState = useSubscription(
    sessionOutputSub,
    outputInput,
    handleOutput,
  );
  const statusState = useSubscription(
    sessionStatusSub,
    statusInput,
    handleStatus,
  );

  useEffect(() => {
    if (outputState.status === "live") {
      onOutputLive(sessionId, sessionGen, subNonce);
    } else if (outputState.status === "error") {
      onOutputSubscriptionError(
        sessionId,
        sessionGen,
        subNonce,
        outputState.error,
      );
    } else if (outputState.status === "closed") {
      onOutputSubscriptionClosed(sessionId, sessionGen, subNonce);
    }
  }, [
    onOutputLive,
    onOutputSubscriptionClosed,
    onOutputSubscriptionError,
    outputState,
    sessionGen,
    sessionId,
    subNonce,
  ]);

  useEffect(() => {
    if (statusState.status === "error") {
      onStatusSubscriptionError(
        sessionId,
        sessionGen,
        subNonce,
        statusState.error,
      );
    }
  }, [onStatusSubscriptionError, sessionGen, sessionId, statusState, subNonce]);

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
  const sessionGenRef = useRef<number>(0);
  const subNonceRef = useRef<number>(0);
  const tabStateRef = useRef<GhosttyTabState>(tabState);
  tabStateRef.current = tabState;

  const effectiveSettingsRef = useRef<GhosttySettings>(effectiveSettings);
  effectiveSettingsRef.current = effectiveSettings;

  const gridSizeRef = useRef<GridDimensions>({ cols: 120, rows: 36 });
  const lastSentSizeRef = useRef<{
    sessionId: string;
    cols: number;
    rows: number;
  } | null>(null);
  const bootstrapAttemptRef = useRef<number>(0);
  const fontRequestGenRef = useRef<number>(0);
  const appliedOffsetRef = useRef<number>(0);
  const resyncAttemptsRef = useRef<number>(0);
  const lastRecoveryKeyRef = useRef<string | null>(null);
  const isResyncingRef = useRef<boolean>(false);
  const lastInputErrorToastAtRef = useRef<number>(0);
  const pendingHandoverRef = useRef<PendingHandover | null>(null);
  const needsClearBeforeNewSessionRef = useRef<boolean>(false);

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [activeSessionGen, setActiveSessionGen] = useState<number>(0);
  const [streamFromOffset, setStreamFromOffset] = useState<number>(0);
  const [resubscribeNonce, setResubscribeNonce] = useState<number>(0);
  const [rendererEpoch, setRendererEpoch] = useState<number>(0);
  const [rendererReady, setRendererReady] = useState<boolean>(false);
  const rendererReadyRef = useRef<boolean>(rendererReady);
  rendererReadyRef.current = rendererReady;

  const [suspendingForReload, setSuspendingForReload] =
    useState<boolean>(false);
  const [mountedRendererConfig, setMountedRendererConfig] =
    useState<RendererMountConfig | null>(null);

  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("loading_fonts");
  const connectionStatusRef = useRef<ConnectionStatus>(connectionStatus);
  connectionStatusRef.current = connectionStatus;

  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [rendererError, setRendererError] = useState<string | null>(null);
  const [fontWarning, setFontWarning] = useState<boolean>(false);
  const [historyGapNotice, setHistoryGapNotice] = useState<boolean>(false);
  const [isResyncing, setIsResyncing] = useState<boolean>(false);
  const [isSwitchingSession, setIsSwitchingSession] = useState<boolean>(false);
  const [endingSession, setEndingSession] = useState<boolean>(false);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [shellLabel, setShellLabel] = useState<string>("");
  const shellLabelRef = useRef<string>(shellLabel);
  shellLabelRef.current = shellLabel;
  const [cwdLabel, setCwdLabel] = useState<string>("");
  const cwdLabelRef = useRef<string>(cwdLabel);
  cwdLabelRef.current = cwdLabel;
  const [ptyBackend, setPtyBackend] = useState<PtyBackend | null>(null);
  const ptyBackendRef = useRef<PtyBackend | null>(ptyBackend);
  ptyBackendRef.current = ptyBackend;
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

  const bumpSubNonce = useCallback((): number => {
    const next = ++subNonceRef.current;
    setResubscribeNonce(next);
    return next;
  }, []);

  useEffect(() => {
    return () => {
      bootstrapAttemptRef.current += 1;
      fontRequestGenRef.current += 1;
      pendingHandoverRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (settingsState.status === "loading" || !webSupported) {
      return;
    }
    const snap = effectiveSettingsRef.current;
    setMountedRendererConfig({
      renderer: snap.renderer,
      scrollbackMb: snap.scrollbackMb,
      showResizeOverlay: snap.showResizeOverlay,
    });
  }, [rendererEpoch, settingsState.status, webSupported]);

  const fontReloadKey = `${host.id}\0${effectiveSettings.fontFamily.trim()}\0${effectiveSettings.customFontPath.trim()}`;

  const loadHostFonts = useCallback(async (): Promise<LocalFontBuffer[]> => {
    const gen = ++fontRequestGenRef.current;
    const preferredFamily = effectiveSettings.fontFamily.trim();

    const listed = await listFonts({
      preferredFamily: preferredFamily || undefined,
    }).catch(() => null);

    if (
      !listed ||
      gen !== fontRequestGenRef.current ||
      listed.fonts.length === 0
    ) {
      return [];
    }

    const results = await Promise.allSettled(
      listed.fonts.map(async (descriptor) => {
        const cacheKey = `${host.id}\0${descriptor.id}\0${descriptor.revision}`;
        const cached = boundedFontCache.get(cacheKey);
        if (cached) {
          return {
            data: cached.data.slice(),
            name: descriptor.name,
          } satisfies LocalFontBuffer;
        }

        const bytes = await readFontFile({
          id: descriptor.id,
          revision: descriptor.revision,
        });
        if (bytes.byteLength === 0) {
          return null;
        }
        boundedFontCache.set(cacheKey, bytes, descriptor.name);
        return {
          data: bytes.slice(),
          name: descriptor.name,
        } satisfies LocalFontBuffer;
      }),
    );

    if (gen !== fontRequestGenRef.current) {
      return [];
    }

    const buffers: LocalFontBuffer[] = [];
    for (const result of results) {
      if (
        result.status === "fulfilled" &&
        result.value !== null &&
        result.value.data.byteLength > 0
      ) {
        buffers.push(result.value);
      }
    }
    return buffers;
  }, [effectiveSettings.fontFamily, host.id, listFonts, readFontFile]);

  const reportInputFailure = useCallback(
    (message: string) => {
      const now = Date.now();
      if (
        now - lastInputErrorToastAtRef.current <
        INPUT_ERROR_TOAST_COOLDOWN_MS
      ) {
        return;
      }
      lastInputErrorToastAtRef.current = now;
      toast.error(t("status.inputFailed", { message }));
    },
    [t, toast],
  );

  /**
   * R2-H3: Isolated overflow recovery without unnecessary emulator resets.
   * - On ERR_BACKPRESSURE_OVERFLOW: resume cleanly from appliedOffsetRef.current
   *   WITHOUT clearing/resetting the emulator (zero wipe if still inside ring buffer).
   * - ONLY on ERR_OFFSET_GAP (confirmed gap): reset emulator, jump to startOffset,
   *   and surface the non-intrusive historyGap notice.
   */
  const triggerStreamRecovery = useCallback(
    (sessionId: string, rawErrorMessage: string): boolean => {
      const recovery = parseStreamRecoveryError(rawErrorMessage);
      if (!recovery || sessionId !== activeSessionIdRef.current) {
        return false;
      }

      const targetOffset =
        recovery.kind === "overflow"
          ? appliedOffsetRef.current
          : recovery.nextOffset;
      const recoveryKey = `${sessionId}:${recovery.kind}:${targetOffset}`;
      if (lastRecoveryKeyRef.current === recoveryKey) {
        return true;
      }

      if (resyncAttemptsRef.current >= MAX_CONSECUTIVE_RESYNC_ATTEMPTS) {
        return false;
      }

      lastRecoveryKeyRef.current = recoveryKey;
      resyncAttemptsRef.current += 1;
      isResyncingRef.current = true;
      setIsResyncing(true);

      if (recovery.kind === "offset_gap") {
        terminalRef.current?.resetForReplay();
        appliedOffsetRef.current = recovery.nextOffset;
        setHistoryGapNotice(true);
        setStreamFromOffset(recovery.nextOffset);
      } else {
        setStreamFromOffset(appliedOffsetRef.current);
      }

      bumpSubNonce();
      return true;
    },
    [bumpSubNonce],
  );

  const reattachActiveSessionAfterReload = useCallback(
    async (sessionId: string, size: GridDimensions) => {
      const attempt = ++bootstrapAttemptRef.current;
      const cols = clampInt(size.cols, 10, 500);
      const rows = clampInt(size.rows, 4, 200);
      gridSizeRef.current = { cols, rows };
      setGridSize({ cols, rows });

      try {
        const info = await getSession({ sessionId });
        if (
          attempt !== bootstrapAttemptRef.current ||
          activeSessionIdRef.current !== sessionId
        ) {
          return;
        }
        const startOffset = info.replayStartOffset ?? 0;

        lastRecoveryKeyRef.current = null;
        resyncAttemptsRef.current = 0;
        appliedOffsetRef.current = startOffset;
        terminalRef.current?.resetDecoder();

        if (info.exists && info.alive) {
          terminalRef.current?.notifyConnected(info.shell ?? "shell");
          if (info.cols !== cols || info.rows !== rows) {
            lastSentSizeRef.current = { sessionId, cols, rows };
            void resizeSession({ sessionId, cols, rows }).catch(() => undefined);
          }
        }

        setStreamFromOffset(startOffset);
        bumpSubNonce();
        setSuspendingForReload(false);
      } catch {
        if (
          attempt !== bootstrapAttemptRef.current ||
          activeSessionIdRef.current !== sessionId
        ) {
          return;
        }
        lastRecoveryKeyRef.current = null;
        appliedOffsetRef.current = 0;
        terminalRef.current?.resetDecoder();
        setStreamFromOffset(0);
        bumpSubNonce();
        setSuspendingForReload(false);
      }
    },
    [bumpSubNonce, getSession, resizeSession],
  );

  const bootstrapSession = useCallback(
    async (initialSize: GridDimensions) => {
      const attempt = ++bootstrapAttemptRef.current;
      const cols = clampInt(initialSize.cols, 10, 500);
      const rows = clampInt(initialSize.rows, 4, 200);
      gridSizeRef.current = { cols, rows };
      setGridSize({ cols, rows });
      setConnectionStatus("connecting");
      setExitCode(null);
      setStatusMessage(null);
      setHistoryGapNotice(false);
      isResyncingRef.current = false;
      setIsResyncing(false);

      try {
        const savedSessionId = tabStateRef.current.sessionId;
        if (savedSessionId && savedSessionId.length > 0) {
          try {
            const existing = await getSession({ sessionId: savedSessionId });
            if (attempt !== bootstrapAttemptRef.current) {
              return;
            }
            if (existing.exists && existing.alive) {
              const startOffset = existing.replayStartOffset ?? 0;
              const nextGen = ++sessionGenRef.current;

              activeSessionIdRef.current = savedSessionId;
              appliedOffsetRef.current = startOffset;
              resyncAttemptsRef.current = 0;
              lastRecoveryKeyRef.current = null;
              terminalRef.current?.resetDecoder();

              setActiveSessionGen(nextGen);
              setStreamFromOffset(startOffset);
              bumpSubNonce();
              setActiveSessionId(savedSessionId);
              setSuspendingForReload(false);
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
        });

        if (attempt !== bootstrapAttemptRef.current) {
          void closeSession({ sessionId: created.sessionId }).catch(
            () => undefined,
          );
          return;
        }

        if (!created.ready) {
          void closeSession({ sessionId: created.sessionId }).catch(
            () => undefined,
          );
          throw new Error("Shell session did not pass startup readiness check");
        }

        const nextGen = ++sessionGenRef.current;
        activeSessionIdRef.current = created.sessionId;
        lastSentSizeRef.current = {
          sessionId: created.sessionId,
          cols,
          rows,
        };
        appliedOffsetRef.current = created.streamOffset;
        resyncAttemptsRef.current = 0;
        lastRecoveryKeyRef.current = null;
        terminalRef.current?.resetDecoder();

        setActiveSessionGen(nextGen);
        setStreamFromOffset(created.streamOffset);
        bumpSubNonce();
        setActiveSessionId(created.sessionId);
        setSuspendingForReload(false);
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
      } catch (err) {
        if (attempt !== bootstrapAttemptRef.current) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        activeSessionIdRef.current = null;
        setActiveSessionId(null);
        setSuspendingForReload(false);
        setConnectionStatus("error");
        setStatusMessage(message);
        terminalRef.current?.notifyError(message);
      }
    },
    [
      bumpSubNonce,
      closeSession,
      createSession,
      getSession,
      resizeSession,
      setTabState,
      tab,
      workspaceId,
    ],
  );

  const handleTerminalConnect = useCallback(
    (info: TerminalConnectInfo) => {
      if (connectionStatusRef.current === "ended") {
        gridSizeRef.current = {
          cols: clampInt(info.cols, 10, 500),
          rows: clampInt(info.rows, 4, 200),
        };
        setGridSize(gridSizeRef.current);
        setSuspendingForReload(false);
        return;
      }

      const existingActiveId = activeSessionIdRef.current;
      if (existingActiveId) {
        void reattachActiveSessionAfterReload(existingActiveId, info);
        return;
      }

      void bootstrapSession(info);
    },
    [bootstrapSession, reattachActiveSessionAfterReload],
  );

  const handleSendInput = useCallback(
    (data: string): boolean => {
      const sessionId = activeSessionIdRef.current;
      if (!sessionId || !data) {
        return false;
      }
      void writeInput({ sessionId, data }).then(
        (result) => {
          if (!result.ok) {
            reportInputFailure(result.error ?? "Input rejected");
          }
        },
        (err) => {
          const message = err instanceof Error ? err.message : String(err);
          reportInputFailure(message);
        },
      );
      return true;
    },
    [reportInputFailure, writeInput],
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

  const revertFailedHandover = useCallback(
    (handover: PendingHandover, reasonMessage: string) => {
      pendingHandoverRef.current = null;
      needsClearBeforeNewSessionRef.current = false;
      void closeSession({ sessionId: handover.newSessionId }).catch(
        () => undefined,
      );

      const revertedGen = ++sessionGenRef.current;
      activeSessionIdRef.current = handover.previousSessionId;
      appliedOffsetRef.current = handover.previousSnapshot.appliedOffset;
      resyncAttemptsRef.current = 0;
      lastRecoveryKeyRef.current = null;
      isResyncingRef.current = false;

      setIsResyncing(false);
      setActiveSessionGen(revertedGen);
      setStreamFromOffset(handover.previousSnapshot.appliedOffset);
      bumpSubNonce();
      setActiveSessionId(handover.previousSessionId);
      setShellLabel(handover.previousSnapshot.shellLabel);
      setCwdLabel(handover.previousSnapshot.cwdLabel);
      setPtyBackend(handover.previousSnapshot.ptyBackend);
      setConnectionStatus(handover.previousSnapshot.connectionStatus);
      setIsSwitchingSession(false);

      toast.error(t("status.switchFailed", { message: reasonMessage }));
    },
    [bumpSubNonce, closeSession, t, toast],
  );

  /**
   * R2-H1: Finalize atomic handover once the replacement session's output
   * subscription reaches "live" — only THEN closing the old session.
   */
  const handleOutputLive = useCallback(
    (sessionId: string, sessionGen: number, subNonce: number) => {
      if (
        sessionId !== activeSessionIdRef.current ||
        sessionGen !== sessionGenRef.current ||
        subNonce !== subNonceRef.current
      ) {
        return;
      }

      const handover = pendingHandoverRef.current;
      if (
        !handover ||
        handover.newSessionId !== sessionId ||
        handover.newSessionGen !== sessionGen
      ) {
        return;
      }

      pendingHandoverRef.current = null;
      if (needsClearBeforeNewSessionRef.current) {
        needsClearBeforeNewSessionRef.current = false;
        terminalRef.current?.resetDecoder();
        terminalRef.current?.clearScreen();
      }
      setIsSwitchingSession(false);
      setTabState({
        ...tabStateRef.current,
        sessionId,
      });

      if (
        handover.previousSessionId &&
        handover.previousSessionId !== sessionId
      ) {
        void closeSession({ sessionId: handover.previousSessionId }).catch(
          () => undefined,
        );
      }

      if (handover.tmuxName) {
        toast.show(t("status.tmuxAttached", { name: handover.tmuxName }), {
          variant: "success",
        });
      } else {
        toast.show(t("status.restarted"), { variant: "info" });
      }
    },
    [closeSession, setTabState, t, toast],
  );

  /**
   * R2-H2 + R2-M3: Decode GTF\x01 framed binary chunks, guard against stale
   * session/subscription generations, deduplicate overlapping bytes via
   * reconcileStreamFrame, and deliver deterministic replay flags to restty.
   */
  const handleOutputChunk = useCallback(
    (
      sessionId: string,
      sessionGen: number,
      subNonce: number,
      rawChunk: Uint8Array,
    ) => {
      if (
        sessionId !== activeSessionIdRef.current ||
        sessionGen !== sessionGenRef.current ||
        subNonce !== subNonceRef.current
      ) {
        return;
      }

      const frame = decodeStreamFrame(rawChunk);
      if (!frame) {
        return;
      }

      const reconciled = reconcileStreamFrame(appliedOffsetRef.current, frame);
      if (reconciled.kind === "duplicate") {
        return;
      }

      if (reconciled.kind === "gap") {
        terminalRef.current?.resetForReplay();
        appliedOffsetRef.current = reconciled.actualOffset;
        lastRecoveryKeyRef.current = null;
        setHistoryGapNotice(true);
        setStreamFromOffset(reconciled.actualOffset);
        bumpSubNonce();
        return;
      }

      appliedOffsetRef.current = reconciled.nextOffset;
      resyncAttemptsRef.current = 0;
      lastRecoveryKeyRef.current = null;

      if (isResyncingRef.current) {
        isResyncingRef.current = false;
        setIsResyncing(false);
      }

      if (needsClearBeforeNewSessionRef.current) {
        needsClearBeforeNewSessionRef.current = false;
        terminalRef.current?.resetDecoder();
        terminalRef.current?.clearScreen();
      }

      terminalRef.current?.feedFrame(reconciled.bytes, {
        isReplay: reconciled.isReplay,
        isReplayEnd: reconciled.isReplayEnd,
      });
    },
    [bumpSubNonce],
  );

  const handleStatusEvent = useCallback(
    (sessionId: string, sessionGen: number, event: SessionStatusEvent) => {
      if (
        sessionId !== activeSessionIdRef.current ||
        sessionGen !== sessionGenRef.current
      ) {
        return;
      }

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
        const handover = pendingHandoverRef.current;
        if (
          handover &&
          handover.newSessionId === sessionId &&
          handover.newSessionGen === sessionGen
        ) {
          revertFailedHandover(
            handover,
            `Process exited immediately with code ${event.exitCode}`,
          );
          return;
        }
        isResyncingRef.current = false;
        setIsResyncing(false);
        setConnectionStatus("exited");
        setExitCode(event.exitCode);
        tab.setModified(false);
        terminalRef.current?.notifyExit(event.exitCode);
        return;
      }

      if (triggerStreamRecovery(sessionId, event.message)) {
        return;
      }

      const handover = pendingHandoverRef.current;
      if (
        handover &&
        handover.newSessionId === sessionId &&
        handover.newSessionGen === sessionGen
      ) {
        revertFailedHandover(handover, event.message);
        return;
      }

      isResyncingRef.current = false;
      setIsResyncing(false);
      setConnectionStatus("error");
      setStatusMessage(event.message);
      terminalRef.current?.notifyError(event.message);
    },
    [revertFailedHandover, tab, triggerStreamRecovery],
  );

  const handleOutputSubscriptionError = useCallback(
    (
      sessionId: string,
      sessionGen: number,
      subNonce: number,
      error: Error,
    ) => {
      if (
        sessionId !== activeSessionIdRef.current ||
        sessionGen !== sessionGenRef.current ||
        subNonce !== subNonceRef.current
      ) {
        return;
      }

      const handover = pendingHandoverRef.current;
      if (
        handover &&
        handover.newSessionId === sessionId &&
        handover.newSessionGen === sessionGen
      ) {
        revertFailedHandover(handover, error.message);
        return;
      }

      if (triggerStreamRecovery(sessionId, error.message)) {
        return;
      }

      isResyncingRef.current = false;
      setIsResyncing(false);
      setConnectionStatus("error");
      setStatusMessage(error.message);
      terminalRef.current?.notifyError(error.message);
    },
    [revertFailedHandover, triggerStreamRecovery],
  );

  const handleOutputSubscriptionClosed = useCallback(
    (sessionId: string, sessionGen: number, subNonce: number) => {
      if (
        sessionId !== activeSessionIdRef.current ||
        sessionGen !== sessionGenRef.current ||
        subNonce !== subNonceRef.current
      ) {
        return;
      }

      const handover = pendingHandoverRef.current;
      if (
        handover &&
        handover.newSessionId === sessionId &&
        handover.newSessionGen === sessionGen
      ) {
        revertFailedHandover(handover, "Output stream closed before becoming live");
        return;
      }

      if (connectionStatusRef.current !== "connected") {
        return;
      }

      void getSession({ sessionId })
        .then((info) => {
          if (
            activeSessionIdRef.current !== sessionId ||
            sessionGenRef.current !== sessionGen ||
            connectionStatusRef.current !== "connected"
          ) {
            return;
          }
          if (info.exists && info.alive) {
            setStreamFromOffset(appliedOffsetRef.current);
            bumpSubNonce();
            return;
          }
          if (info.exists && !info.alive) {
            isResyncingRef.current = false;
            setIsResyncing(false);
            setConnectionStatus("exited");
            setExitCode(info.exitCode ?? 0);
            tab.setModified(false);
            terminalRef.current?.notifyExit(info.exitCode ?? 0);
          }
        })
        .catch(() => undefined);
    },
    [bumpSubNonce, getSession, revertFailedHandover, tab],
  );

  const handleStatusSubscriptionError = useCallback(
    (
      sessionId: string,
      sessionGen: number,
      subNonce: number,
      error: Error,
    ) => {
      if (
        sessionId !== activeSessionIdRef.current ||
        sessionGen !== sessionGenRef.current ||
        subNonce !== subNonceRef.current
      ) {
        return;
      }

      const handover = pendingHandoverRef.current;
      if (
        handover &&
        handover.newSessionId === sessionId &&
        handover.newSessionGen === sessionGen
      ) {
        revertFailedHandover(handover, error.message);
        return;
      }

      if (triggerStreamRecovery(sessionId, error.message)) {
        return;
      }

      setConnectionStatus("error");
      setStatusMessage(error.message);
      terminalRef.current?.notifyError(error.message);
    },
    [revertFailedHandover, triggerStreamRecovery],
  );

  const handleBackendChange = useCallback((backend: string) => {
    setGpuBackend(backend);
    const normalized = backend.trim().toLowerCase();
    if (
      normalized === "webgpu" ||
      normalized === "webgl2" ||
      normalized === "webgl"
    ) {
      setRendererError(null);
    }
  }, []);

  const handleRendererReady = useCallback((backend: string) => {
    setGpuBackend(backend);
    setRendererError(null);
    setRendererReady(true);
  }, []);

  const handleRendererError = useCallback((backend: string) => {
    setRendererReady(false);
    setSuspendingForReload(false);
    setRendererError(backend.trim() || "none");
  }, []);

  const handleFontsLoadingChange = useCallback((loading: boolean) => {
    setFontsLoading(loading);
    if (loading) {
      setConnectionStatus((prev) =>
        prev === "connected" || prev === "ended" ? prev : "loading_fonts",
      );
    }
  }, []);

  /**
   * R2-H1: True atomic session handover.
   * Creates the replacement session first (passing replaceSessionId), verifies
   * created.ready === true, switches the active subscription, and ONLY closes
   * previousSessionId after the replacement subscription reaches "live" (rolling
   * back cleanly to previousSessionId if creation or subscription startup fails).
   */
  const handleAtomicSwitchSession = useCallback(
    async (tmuxTarget?: { readonly id: string; readonly name: string }) => {
      if (isSwitchingSession || endingSession) {
        return;
      }

      const previousSessionId = activeSessionIdRef.current;
      const previousSnapshot = {
        shellLabel: shellLabelRef.current,
        cwdLabel: cwdLabelRef.current,
        ptyBackend: ptyBackendRef.current,
        connectionStatus: connectionStatusRef.current,
        appliedOffset: appliedOffsetRef.current,
        streamFromOffset,
      };
      const attempt = ++bootstrapAttemptRef.current;
      const cols = clampInt(gridSizeRef.current.cols, 10, 500);
      const rows = clampInt(gridSizeRef.current.rows, 4, 200);

      setIsSwitchingSession(true);
      let awaitingLiveHandover = false;

      try {
        const created = await createSession({
          workspaceId,
          cols,
          rows,
          ...(previousSessionId
            ? { replaceSessionId: previousSessionId }
            : {}),
          ...(tmuxTarget ? { tmuxAttachTarget: tmuxTarget.id } : {}),
        });

        if (attempt !== bootstrapAttemptRef.current) {
          void closeSession({ sessionId: created.sessionId }).catch(
            () => undefined,
          );
          return;
        }

        if (!created.ready) {
          void closeSession({ sessionId: created.sessionId }).catch(
            () => undefined,
          );
          throw new Error("Replacement session failed startup readiness check");
        }

        const nextGen = ++sessionGenRef.current;
        const canAwaitLiveHandover =
          previousSessionId !== null &&
          previousSessionId !== created.sessionId &&
          rendererReadyRef.current &&
          !suspendingForReload;

        if (canAwaitLiveHandover) {
          pendingHandoverRef.current = {
            newSessionId: created.sessionId,
            newSessionGen: nextGen,
            previousSessionId,
            previousSnapshot,
            tmuxName: tmuxTarget?.name,
          };
          needsClearBeforeNewSessionRef.current = true;
          awaitingLiveHandover = true;
        } else {
          pendingHandoverRef.current = null;
          needsClearBeforeNewSessionRef.current = false;
          terminalRef.current?.resetDecoder();
          terminalRef.current?.clearScreen();
        }

        activeSessionIdRef.current = created.sessionId;
        lastSentSizeRef.current = {
          sessionId: created.sessionId,
          cols,
          rows,
        };
        appliedOffsetRef.current = created.streamOffset;
        resyncAttemptsRef.current = 0;
        lastRecoveryKeyRef.current = null;
        isResyncingRef.current = false;

        setIsResyncing(false);
        setHistoryGapNotice(false);
        setTmuxBarOpen(false);
        setExitCode(null);
        setStatusMessage(null);
        setActiveSessionGen(nextGen);
        setStreamFromOffset(created.streamOffset);
        bumpSubNonce();
        setActiveSessionId(created.sessionId);
        setConnectionStatus("connected");
        setShellLabel(basenameFromPath(created.shell));
        setCwdLabel(created.cwd);
        setPtyBackend(created.backend);
        tab.setModified(false);
        terminalRef.current?.notifyConnected(created.shell);
        terminalRef.current?.focus();

        if (!canAwaitLiveHandover) {
          setTabState({
            ...tabStateRef.current,
            sessionId: created.sessionId,
          });
          if (previousSessionId && previousSessionId !== created.sessionId) {
            void closeSession({ sessionId: previousSessionId }).catch(
              () => undefined,
            );
          }
          if (tmuxTarget) {
            toast.show(
              t("status.tmuxAttached", { name: tmuxTarget.name }),
              { variant: "success" },
            );
          } else {
            toast.show(t("status.restarted"), { variant: "info" });
          }
        }
      } catch (err) {
        if (attempt !== bootstrapAttemptRef.current) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        toast.error(t("status.switchFailed", { message }));
      } finally {
        if (!awaitingLiveHandover) {
          setIsSwitchingSession(false);
        }
      }
    },
    [
      bumpSubNonce,
      closeSession,
      createSession,
      endingSession,
      isSwitchingSession,
      setTabState,
      streamFromOffset,
      suspendingForReload,
      t,
      tab,
      toast,
      workspaceId,
    ],
  );

  /**
   * R2-M2: Acknowledged End Session. Awaits closeSessionRpc FIRST; only clears
   * tabState.sessionId and detaches subscriptions after the daemon acknowledges
   * close. Failures preserve tabState.sessionId so the user can retry cleanly.
   */
  const handleEndSession = useCallback(async () => {
    const sessionIdToClose = activeSessionIdRef.current;
    if (!sessionIdToClose || endingSession || isSwitchingSession) {
      return;
    }

    setEndingSession(true);
    try {
      const result = await closeSession({ sessionId: sessionIdToClose });
      if (!result.ok) {
        throw new Error("Daemon did not acknowledge session close");
      }

      if (activeSessionIdRef.current !== sessionIdToClose) {
        return;
      }

      bootstrapAttemptRef.current += 1;
      sessionGenRef.current += 1;
      pendingHandoverRef.current = null;
      needsClearBeforeNewSessionRef.current = false;
      activeSessionIdRef.current = null;
      lastSentSizeRef.current = null;
      appliedOffsetRef.current = 0;
      resyncAttemptsRef.current = 0;
      lastRecoveryKeyRef.current = null;
      isResyncingRef.current = false;

      setIsResyncing(false);
      setHistoryGapNotice(false);
      setTmuxBarOpen(false);
      setActiveSessionId(null);
      setExitCode(null);
      setStatusMessage(null);
      setConnectionStatus("ended");
      tab.setModified(false);
      setTabState({
        ...tabStateRef.current,
        sessionId: null,
      });
      terminalRef.current?.notifyDisconnected();
      toast.show(t("status.sessionEnded"), { variant: "info" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error(t("status.endFailed", { message }));
    } finally {
      setEndingSession(false);
    }
  }, [
    closeSession,
    endingSession,
    isSwitchingSession,
    setTabState,
    t,
    tab,
    toast,
  ]);

  /**
   * R2-H4: Suspend active subscription BEFORE remounting the GPU renderer, then
   * wait for onRendererReady + reattach to mount one clean replay subscription.
   */
  const handleReloadRenderer = useCallback(() => {
    pendingHandoverRef.current = null;
    needsClearBeforeNewSessionRef.current = false;
    setIsSwitchingSession(false);
    setRendererReady(false);
    setSuspendingForReload(true);
    setRendererError(null);
    setHistoryGapNotice(false);
    setGpuBackend("");
    appliedOffsetRef.current = 0;
    setStreamFromOffset(0);
    setRendererEpoch((n) => n + 1);
  }, []);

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

  const rendererSettingsDiverged =
    mountedRendererConfig !== null &&
    (mountedRendererConfig.renderer !== effectiveSettings.renderer ||
      mountedRendererConfig.scrollbackMb !== effectiveSettings.scrollbackMb ||
      mountedRendererConfig.showResizeOverlay !==
        effectiveSettings.showResizeOverlay);

  const statusDotColor =
    rendererError !== null || connectionStatus === "error"
      ? theme.colors.statusDanger
      : connectionStatus === "connected" && !isResyncing && rendererReady
        ? theme.colors.statusSuccess
        : connectionStatus === "ended"
          ? theme.colors.foregroundMuted
          : theme.colors.statusWarning;

  const backendBadgeLabel = `${formatGpuBackendName(gpuBackend, rendererError)} · libghostty-vt`;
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
  const contextMetaText = isResyncing
    ? t("status.resyncing")
    : fontsLoading
      ? t("status.loadingFonts")
      : connectionStatus === "connecting"
        ? t("status.connecting")
        : connectionStatus === "ended"
          ? t("status.sessionEnded")
          : contextMetaParts.join(" · ");

  const activeThemeLabel = resolveThemePillLabel(
    effectiveSettings,
    tabState.themeOverride,
  );

  const shouldSubscribe =
    activeSessionId !== null && rendererReady && !suspendingForReload;

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]}>
      {shouldSubscribe ? (
        <GhosttySessionSubscriber
          key={`${activeSessionId}:${activeSessionGen}:${resubscribeNonce}`}
          sessionId={activeSessionId}
          sessionGen={activeSessionGen}
          subNonce={resubscribeNonce}
          fromOffset={streamFromOffset}
          onOutput={handleOutputChunk}
          onOutputLive={handleOutputLive}
          onStatus={handleStatusEvent}
          onOutputSubscriptionError={handleOutputSubscriptionError}
          onOutputSubscriptionClosed={handleOutputSubscriptionClosed}
          onStatusSubscriptionError={handleStatusSubscriptionError}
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
                borderColor:
                  rendererError !== null
                    ? theme.colors.statusDanger
                    : theme.colors.border,
              },
            ]}
          >
            <Icon
              icon={GHOSTTY_PLUGIN_ICON}
              size={12}
              color={
                rendererError !== null
                  ? theme.colors.statusDanger
                  : theme.colors.accent
              }
            />
            <Text
              numberOfLines={1}
              style={[
                styles.backendBadgeText,
                {
                  color:
                    rendererError !== null
                      ? theme.colors.statusDanger
                      : theme.colors.foreground,
                },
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
            label={t("toolbar.reinitRenderer")}
            iconName="RefreshCw"
            compact={layout.compact}
            borderColor={
              rendererSettingsDiverged || rendererError !== null
                ? theme.colors.accent
                : theme.colors.border
            }
            backgroundColor={theme.colors.surface2}
            activeBackgroundColor={theme.colors.surface0}
            textColor={
              rendererSettingsDiverged || rendererError !== null
                ? theme.colors.accent
                : theme.colors.foreground
            }
            onPress={handleReloadRenderer}
          />

          <ToolbarButton
            label={t("toolbar.tmux")}
            iconName="Layers"
            compact={layout.compact}
            disabled={tmuxLoading || isSwitchingSession || endingSession}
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
            disabled={isSwitchingSession || endingSession}
            borderColor={theme.colors.border}
            backgroundColor={theme.colors.surface2}
            activeBackgroundColor={theme.colors.surface0}
            textColor={theme.colors.foreground}
            onPress={() => {
              void handleAtomicSwitchSession();
            }}
          />

          <ToolbarButton
            label={t("toolbar.endSession")}
            iconName="Power"
            compact={layout.compact}
            disabled={!activeSessionId || isSwitchingSession || endingSession}
            borderColor={theme.colors.border}
            backgroundColor={theme.colors.surface2}
            activeBackgroundColor={theme.colors.surface0}
            textColor={theme.colors.foreground}
            onPress={() => {
              void handleEndSession();
            }}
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
                key={session.id}
                accessibilityRole="button"
                disabled={isSwitchingSession || endingSession}
                onPress={() => {
                  void handleAtomicSwitchSession({
                    id: session.id,
                    name: session.name,
                  });
                }}
                style={({ pressed }) => [
                  styles.tmuxChip,
                  {
                    backgroundColor: pressed
                      ? theme.colors.surface0
                      : theme.colors.surface2,
                    borderColor: session.attached
                      ? theme.colors.accent
                      : theme.colors.border,
                    opacity: isSwitchingSession || endingSession ? 0.5 : 1,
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

      {rendererError !== null ? (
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
            {t("status.rendererUnavailable", { backend: rendererError })}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={handleReloadRenderer}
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
              {t("toolbar.reinitRenderer")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {fontWarning ? (
        <View
          style={[
            styles.statusBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderBottomColor: theme.colors.statusWarning,
            },
          ]}
        >
          <Text
            numberOfLines={2}
            style={[
              styles.statusBannerText,
              { color: theme.colors.statusWarning },
            ]}
          >
            {t("status.fontMissing")}
          </Text>
        </View>
      ) : null}

      {historyGapNotice ? (
        <View
          style={[
            styles.statusBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderBottomColor: theme.colors.statusWarning,
            },
          ]}
        >
          <Text
            numberOfLines={2}
            style={[
              styles.statusBannerText,
              { color: theme.colors.statusWarning },
            ]}
          >
            {t("status.historyGap")}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => setHistoryGapNotice(false)}
            style={({ pressed }) => [
              styles.bannerDismissButton,
              {
                borderColor: theme.colors.border,
                backgroundColor: pressed
                  ? theme.colors.surface0
                  : theme.colors.surface2,
              },
            ]}
          >
            <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>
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
            disabled={isSwitchingSession || endingSession}
            onPress={() => {
              void handleAtomicSwitchSession();
            }}
            style={({ pressed }) => [
              styles.bannerActionButton,
              {
                backgroundColor: theme.colors.accent,
                opacity:
                  isSwitchingSession || endingSession
                    ? 0.5
                    : pressed
                      ? 0.85
                      : 1,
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

      {connectionStatus === "ended" ? (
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
              { color: theme.colors.foregroundMuted },
            ]}
          >
            {t("status.sessionEnded")}
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={isSwitchingSession || endingSession}
            onPress={() => {
              void handleAtomicSwitchSession();
            }}
            style={({ pressed }) => [
              styles.bannerActionButton,
              {
                backgroundColor: theme.colors.accent,
                opacity:
                  isSwitchingSession || endingSession
                    ? 0.5
                    : pressed
                      ? 0.85
                      : 1,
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
            disabled={isSwitchingSession || endingSession}
            onPress={() => {
              void handleAtomicSwitchSession();
            }}
            style={({ pressed }) => [
              styles.bannerActionButton,
              {
                backgroundColor: theme.colors.accent,
                opacity:
                  isSwitchingSession || endingSession
                    ? 0.5
                    : pressed
                      ? 0.85
                      : 1,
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
          key={rendererEpoch}
          ref={terminalRef}
          settings={effectiveSettings}
          paseoThemeColors={theme.colors}
          themeOverride={tabState.themeOverride}
          fontReloadKey={fontReloadKey}
          loadFonts={loadHostFonts}
          onConnect={handleTerminalConnect}
          onSendInput={handleSendInput}
          onResize={handleResize}
          onBackendChange={handleBackendChange}
          onRendererReady={handleRendererReady}
          onRendererError={handleRendererError}
          onFontWarning={setFontWarning}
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
  bannerDismissButton: {
    padding: 4,
    borderRadius: 6,
    borderWidth: 1,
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
