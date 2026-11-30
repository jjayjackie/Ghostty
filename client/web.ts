import {
  createElement,
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
} from "react";
import { Platform } from "react-native";
import {
  Restty,
  getBuiltinTheme,
  isBuiltinThemeName,
  listBuiltinThemeNames,
  parseGhosttyTheme,
  type GhosttyTheme,
  type PtyCallbacks,
  type PtyConnectOptions,
  type PtyResizeMeta,
  type PtyTransport,
  type ResttyConfig,
  type ResttyFontInput,
} from "restty";
import type { GhosttySettings } from "../shared/contracts";
import {
  buildPaseoGhosttyThemeText,
  type PaseoThemePaletteInput,
} from "../shared/themes";

interface WebTextDecoderLike {
  decode(input?: Uint8Array, options?: { stream?: boolean }): string;
}

interface WebTextDecoderConstructorLike {
  new (label?: string, options?: { fatal?: boolean }): WebTextDecoderLike;
}

interface WebResizeObserverLike {
  observe(target: WebElementLike): void;
  disconnect(): void;
}

interface WebResizeObserverConstructorLike {
  new (callback: () => void): WebResizeObserverLike;
}

interface WebEventTargetLike {
  readonly tagName?: string;
  readonly className?: string;
}

interface WebKeyboardEventLike {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly key: string;
  readonly code: string;
  readonly isComposing?: boolean;
  readonly target?: WebEventTargetLike | null;
  preventDefault(): void;
  stopPropagation(): void;
}

interface WebElementLike {
  addEventListener?(
    type: string,
    listener: (event: WebKeyboardEventLike) => void,
    options?: boolean | { capture?: boolean },
  ): void;
  removeEventListener?(
    type: string,
    listener: (event: WebKeyboardEventLike) => void,
    options?: boolean | { capture?: boolean },
  ): void;
}

interface WebNavigatorLike {
  readonly platform?: string;
  readonly userAgent?: string;
}

interface WebDocumentLike {
  readonly activeElement?: WebEventTargetLike | null;
}

interface WebGlobalScope {
  readonly document?: WebDocumentLike;
  readonly navigator?: WebNavigatorLike;
  readonly ResizeObserver?: WebResizeObserverConstructorLike;
  readonly TextDecoder?: WebTextDecoderConstructorLike;
  readonly requestAnimationFrame?: (callback: () => void) => number;
  readonly cancelAnimationFrame?: (handle: number) => void;
}

interface Utf8StreamDecoder {
  decode(chunk: Uint8Array): string;
  reset(): void;
}

export interface LocalFontBuffer {
  readonly data: Uint8Array;
  readonly name: string;
}

export interface TerminalConnectInfo {
  readonly cols: number;
  readonly rows: number;
}

export interface GhosttyWebTerminalHandle {
  feedOutput(chunk: Uint8Array): void;
  notifyConnected(shell: string): void;
  notifyDisconnected(): void;
  notifyExit(code: number): void;
  notifyError(message: string): void;
  resetDecoder(): void;
  toggleSearch(): void;
  clearScreen(): void;
  copySelection(): Promise<boolean>;
  pasteClipboard(): Promise<boolean>;
  focus(): void;
  fit(): void;
  getBackend(): string;
}

export interface GhosttyWebTerminalCanvasProps {
  readonly settings: GhosttySettings;
  readonly paseoThemeColors: PaseoThemePaletteInput;
  readonly themeOverride?: string | null;
  readonly fontReloadKey: string;
  readonly loadFonts: () => Promise<LocalFontBuffer[]>;
  readonly onConnect: (info: TerminalConnectInfo) => void;
  readonly onSendInput: (data: string) => void;
  readonly onResize: (cols: number, rows: number) => void;
  readonly onDisconnect?: () => void;
  readonly onBackendChange?: (backend: string) => void;
  readonly onFontsLoadingChange?: (loading: boolean) => void;
}

const DIV_ELEMENT_TAG: string = "div";

const CONTAINER_STYLE: Readonly<Record<string, string | number>> = {
  position: "relative",
  display: "flex",
  flex: 1,
  width: "100%",
  height: "100%",
  minWidth: 0,
  minHeight: 0,
  overflow: "hidden",
  outline: "none",
};

const MAC_OPTION_DIGIT_MAP: Readonly<Record<string, readonly [string, string]>> = {
  Digit0: ["0", ")"],
  Digit1: ["1", "!"],
  Digit2: ["2", "@"],
  Digit3: ["3", "#"],
  Digit4: ["4", "$"],
  Digit5: ["5", "%"],
  Digit6: ["6", "^"],
  Digit7: ["7", "&"],
  Digit8: ["8", "*"],
  Digit9: ["9", "("],
  Minus: ["-", "_"],
  Equal: ["=", "+"],
  BracketLeft: ["[", "{"],
  BracketRight: ["]", "}"],
  Backslash: ["\\", "|"],
  Semicolon: [";", ":"],
  Quote: ["'", '"'],
  Backquote: ["`", "~"],
  Comma: [",", "<"],
  Period: [".", ">"],
  Slash: ["/", "?"],
  Space: [" ", " "],
};

function getWebGlobals(): WebGlobalScope {
  return globalThis as unknown as WebGlobalScope;
}

export function isWebHost(): boolean {
  if (Platform.OS !== "web") {
    return false;
  }
  return typeof getWebGlobals().document !== "undefined";
}

function isMacWebHost(): boolean {
  const nav = getWebGlobals().navigator;
  const platformText = `${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`;
  return /mac|darwin/i.test(platformText);
}

function fallbackDecodeUtf8(chunk: Uint8Array): string {
  let out = "";
  for (let i = 0; i < chunk.length; i += 1) {
    out += String.fromCharCode(chunk[i]);
  }
  return out;
}

function createUtf8StreamDecoder(): Utf8StreamDecoder {
  const createNativeDecoder = (): WebTextDecoderLike | null => {
    const DecoderCtor = getWebGlobals().TextDecoder;
    if (typeof DecoderCtor !== "function") {
      return null;
    }
    try {
      return new DecoderCtor("utf-8", { fatal: false });
    } catch {
      return null;
    }
  };

  let decoder = createNativeDecoder();

  return {
    decode(chunk: Uint8Array): string {
      if (chunk.byteLength === 0) {
        return "";
      }
      if (!decoder) {
        return fallbackDecodeUtf8(chunk);
      }
      return decoder.decode(chunk, { stream: true });
    },
    reset(): void {
      decoder = createNativeDecoder();
    },
  };
}

function ensureLocalOnlyFonts(
  loadedFonts: readonly LocalFontBuffer[],
  preferredFamily: string,
): ResttyFontInput[] {
  if (loadedFonts.length > 0) {
    return loadedFonts.map((font) => ({
      data: font.data,
      name: font.name,
    }));
  }
  const family = preferredFamily.trim() || "monospace";
  return [{ family, local: "require" }];
}

function mapMacOptionKeyToMetaSequence(
  event: WebKeyboardEventLike,
): string | null {
  if (event.isComposing) {
    return null;
  }
  if (!event.altKey || event.ctrlKey || event.metaKey) {
    return null;
  }
  const targetTag = event.target?.tagName?.toUpperCase();
  if (targetTag === "INPUT") {
    return null;
  }

  if (event.code === "Backspace") {
    return "\x1b\x7f";
  }

  if (event.code.startsWith("Key") && event.code.length === 4) {
    const letter = event.code.slice(3);
    const mapped = event.shiftKey ? letter.toUpperCase() : letter.toLowerCase();
    return `\x1b${mapped}`;
  }

  const pair = MAC_OPTION_DIGIT_MAP[event.code];
  if (pair) {
    return `\x1b${event.shiftKey ? pair[1] : pair[0]}`;
  }

  return null;
}

export function getAvailableBuiltinGhosttyThemes(): readonly string[] {
  return listBuiltinThemeNames();
}

export function resolveGhosttyTheme(
  settings: GhosttySettings,
  paseoThemeColors: PaseoThemePaletteInput,
  themeOverride?: string | null,
): GhosttyTheme {
  if (themeOverride && isBuiltinThemeName(themeOverride)) {
    const overrideTheme = getBuiltinTheme(themeOverride);
    if (overrideTheme) {
      return overrideTheme;
    }
  }

  if (
    settings.themeMode === "custom" &&
    settings.customThemeText.trim().length > 0
  ) {
    try {
      return parseGhosttyTheme(settings.customThemeText);
    } catch {
      // Fall through to Paseo-synced theme if custom Ghostty config is malformed.
    }
  }

  if (
    settings.themeMode === "builtin" &&
    isBuiltinThemeName(settings.builtinTheme)
  ) {
    const builtinTheme = getBuiltinTheme(settings.builtinTheme);
    if (builtinTheme) {
      return builtinTheme;
    }
  }

  return parseGhosttyTheme(buildPaseoGhosttyThemeText(paseoThemeColors));
}

function resolveThemeLabel(
  settings: GhosttySettings,
  themeOverride?: string | null,
): string {
  if (themeOverride && isBuiltinThemeName(themeOverride)) {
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

export const GhosttyWebTerminalCanvas = forwardRef<
  GhosttyWebTerminalHandle,
  GhosttyWebTerminalCanvasProps
>(function GhosttyWebTerminalCanvas(props, ref) {
  const {
    settings,
    paseoThemeColors,
    themeOverride,
    fontReloadKey,
    loadFonts,
    onConnect,
    onSendInput,
    onResize,
    onDisconnect,
    onBackendChange,
    onFontsLoadingChange,
  } = props;

  const containerRef = useRef<WebElementLike | null>(null);
  const resttyRef = useRef<Restty | null>(null);
  const ptyCallbacksRef = useRef<PtyCallbacks | null>(null);
  const ptyConnectedRef = useRef<boolean>(false);
  const decoderRef = useRef<Utf8StreamDecoder>(createUtf8StreamDecoder());
  const pendingChunksRef = useRef<Uint8Array[]>([]);
  const pendingShellRef = useRef<string | null>(null);
  const lastLoadedFontKeyRef = useRef<string | null>(null);
  const lastReportedBackendRef = useRef<string>("");

  const settingsRef = useRef<GhosttySettings>(settings);
  settingsRef.current = settings;

  const paseoThemeColorsRef = useRef<PaseoThemePaletteInput>(paseoThemeColors);
  paseoThemeColorsRef.current = paseoThemeColors;

  const themeOverrideRef = useRef<string | null | undefined>(themeOverride);
  themeOverrideRef.current = themeOverride;

  const loadFontsRef = useRef(loadFonts);
  loadFontsRef.current = loadFonts;

  const fontReloadKeyRef = useRef(fontReloadKey);
  fontReloadKeyRef.current = fontReloadKey;

  const onConnectRef = useRef(onConnect);
  onConnectRef.current = onConnect;

  const onSendInputRef = useRef(onSendInput);
  onSendInputRef.current = onSendInput;

  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;

  const onDisconnectRef = useRef(onDisconnect);
  onDisconnectRef.current = onDisconnect;

  const onBackendChangeRef = useRef(onBackendChange);
  onBackendChangeRef.current = onBackendChange;

  const onFontsLoadingChangeRef = useRef(onFontsLoadingChange);
  onFontsLoadingChangeRef.current = onFontsLoadingChange;

  const flushPendingOutput = () => {
    const callbacks = ptyCallbacksRef.current;
    if (!callbacks?.onData || pendingChunksRef.current.length === 0) {
      return;
    }
    const queued = pendingChunksRef.current;
    pendingChunksRef.current = [];
    for (const chunk of queued) {
      const decoded = decoderRef.current.decode(chunk);
      if (decoded.length > 0) {
        callbacks.onData(decoded);
      }
    }
  };

  useImperativeHandle(
    ref,
    () => ({
      feedOutput(chunk: Uint8Array): void {
        if (!chunk || chunk.byteLength === 0) {
          return;
        }
        const callbacks = ptyCallbacksRef.current;
        if (!callbacks?.onData) {
          pendingChunksRef.current.push(chunk);
          return;
        }
        if (pendingChunksRef.current.length > 0) {
          flushPendingOutput();
        }
        const decoded = decoderRef.current.decode(chunk);
        if (decoded.length > 0) {
          callbacks.onData(decoded);
        }
      },
      notifyConnected(shell: string): void {
        ptyConnectedRef.current = true;
        const callbacks = ptyCallbacksRef.current;
        if (!callbacks) {
          pendingShellRef.current = shell;
          return;
        }
        callbacks.onConnect?.();
        callbacks.onStatus?.(shell);
      },
      notifyDisconnected(): void {
        ptyConnectedRef.current = false;
        ptyCallbacksRef.current?.onDisconnect?.();
      },
      notifyExit(code: number): void {
        ptyConnectedRef.current = false;
        ptyCallbacksRef.current?.onExit?.(code);
      },
      notifyError(message: string): void {
        ptyCallbacksRef.current?.onError?.(message);
      },
      resetDecoder(): void {
        decoderRef.current.reset();
        pendingChunksRef.current = [];
      },
      toggleSearch(): void {
        resttyRef.current?.toggleSearch();
      },
      clearScreen(): void {
        resttyRef.current?.clearScreen();
      },
      async copySelection(): Promise<boolean> {
        const instance = resttyRef.current;
        if (!instance) {
          return false;
        }
        try {
          return await instance.copySelectionToClipboard();
        } catch {
          return false;
        }
      },
      async pasteClipboard(): Promise<boolean> {
        const instance = resttyRef.current;
        if (!instance) {
          return false;
        }
        try {
          return await instance.pasteFromClipboard();
        } catch {
          return false;
        }
      },
      focus(): void {
        resttyRef.current?.focus();
      },
      fit(): void {
        resttyRef.current?.updateSize(true);
      },
      getBackend(): string {
        return resttyRef.current?.getBackend() ?? "";
      },
    }),
    [],
  );

  useEffect(() => {
    if (!isWebHost()) {
      return;
    }

    const container = containerRef.current;
    if (!container) {
      return;
    }

    let disposed = false;
    let resizeObserver: WebResizeObserverLike | null = null;
    let resizeRafId: number | null = null;
    const backendTimers: ReturnType<typeof setTimeout>[] = [];
    const macHost = isMacWebHost();

    const reportBackend = (instance: Restty) => {
      try {
        const backend = instance.getBackend();
        if (backend && backend !== lastReportedBackendRef.current) {
          lastReportedBackendRef.current = backend;
          onBackendChangeRef.current?.(backend);
        }
      } catch {
        // Ignore transient backend queries before GPU context settles.
      }
    };

    const handleKeyDown = (event: WebKeyboardEventLike) => {
      if (!macHost || !settingsRef.current.macOptionIsMeta) {
        return;
      }
      const instance = resttyRef.current;
      if (!instance) {
        return;
      }
      const sequence = mapMacOptionKeyToMetaSequence(event);
      if (!sequence) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      instance.sendInput(sequence, "mac-option-meta");
    };

    const mountRestty = async () => {
      const initialFontKey = fontReloadKeyRef.current;

      onFontsLoadingChangeRef.current?.(true);
      let loadedFonts: LocalFontBuffer[] = [];
      try {
        loadedFonts = await loadFontsRef.current();
      } catch {
        loadedFonts = [];
      } finally {
        if (!disposed) {
          onFontsLoadingChangeRef.current?.(false);
        }
      }

      if (disposed || containerRef.current !== container) {
        return;
      }

      const initialSettings = settingsRef.current;
      const initialColors = paseoThemeColorsRef.current;
      const initialOverride = themeOverrideRef.current;

      lastLoadedFontKeyRef.current = initialFontKey;
      const resolvedFonts = ensureLocalOnlyFonts(
        loadedFonts,
        initialSettings.fontFamily,
      );
      const initialTheme = resolveGhosttyTheme(
        initialSettings,
        initialColors,
        initialOverride,
      );

      const ptyTransport: PtyTransport = {
        connect(options: PtyConnectOptions): void {
          ptyCallbacksRef.current = options.callbacks;
          ptyConnectedRef.current = true;
          decoderRef.current.reset();

          if (pendingShellRef.current !== null) {
            const shell = pendingShellRef.current;
            pendingShellRef.current = null;
            options.callbacks.onConnect?.();
            options.callbacks.onStatus?.(shell);
          }

          flushPendingOutput();

          const initialCols =
            typeof options.cols === "number" && options.cols > 0
              ? Math.round(options.cols)
              : 120;
          const initialRows =
            typeof options.rows === "number" && options.rows > 0
              ? Math.round(options.rows)
              : 36;
          onConnectRef.current({ cols: initialCols, rows: initialRows });
        },
        disconnect(): void {
          ptyConnectedRef.current = false;
          ptyCallbacksRef.current?.onDisconnect?.();
          onDisconnectRef.current?.();
        },
        sendInput(data: string): boolean {
          if (!data) {
            return false;
          }
          onSendInputRef.current(data);
          return true;
        },
        resize(cols: number, rows: number, _meta?: PtyResizeMeta): boolean {
          if (
            !Number.isFinite(cols) ||
            !Number.isFinite(rows) ||
            cols <= 0 ||
            rows <= 0
          ) {
            return false;
          }
          onResizeRef.current(Math.round(cols), Math.round(rows));
          return true;
        },
        isConnected(): boolean {
          return ptyConnectedRef.current;
        },
        destroy(): void {
          ptyConnectedRef.current = false;
          ptyCallbacksRef.current = null;
        },
      };

      const config: ResttyConfig = {
        root: container as unknown as ResttyConfig["root"],
        surface: {
          createInitialPane: { focus: true },
          autoInit: true,
          shortcuts: false,
          searchUi: {
            enabled: true,
            shortcut: true,
          },
          defaultContextMenu: true,
          paneDom: {
            paneClassName: "ghostty-pane xterm",
            canvasClassName: "ghostty-canvas",
            imeInputClassName: "ghostty-ime-input",
          },
        },
        terminal: {
          renderer: initialSettings.renderer,
          fontSize: initialSettings.fontSize,
          ligatures: initialSettings.ligatures,
          fontHinting: initialSettings.fontHinting,
          fonts: resolvedFonts,
          theme: initialTheme,
          autoResize: true,
          showResizeOverlay: initialSettings.showResizeOverlay,
          forwardTerminalReplies: true,
          maxScrollbackBytes: initialSettings.scrollbackMb * 1024 * 1024,
        },
        services: {
          ptyTransport,
        },
      };

      const restty = new Restty(config);
      if (disposed) {
        try {
          restty.destroy();
        } catch {
          // Ignore teardown errors on cancelled mount.
        }
        return;
      }

      resttyRef.current = restty;
      container.addEventListener?.("keydown", handleKeyDown, { capture: true });

      const globals = getWebGlobals();
      const ResizeObserverCtor = globals.ResizeObserver;
      if (typeof ResizeObserverCtor === "function") {
        resizeObserver = new ResizeObserverCtor(() => {
          if (disposed || !resttyRef.current) {
            return;
          }
          const raf = globals.requestAnimationFrame;
          if (typeof raf === "function") {
            if (resizeRafId !== null) {
              globals.cancelAnimationFrame?.(resizeRafId);
            }
            resizeRafId = raf(() => {
              resizeRafId = null;
              if (!disposed) {
                resttyRef.current?.updateSize(true);
              }
            });
          } else {
            resttyRef.current.updateSize(true);
          }
        });
        resizeObserver.observe(container);
      }

      restty.connectPty("");
      restty.updateSize(true);
      reportBackend(restty);

      if (fontReloadKeyRef.current !== initialFontKey) {
        const nextFontKey = fontReloadKeyRef.current;
        void loadFontsRef
          .current()
          .then((nextFonts) => {
            if (disposed || resttyRef.current !== restty) {
              return;
            }
            lastLoadedFontKeyRef.current = nextFontKey;
            return restty.setFonts(
              ensureLocalOnlyFonts(nextFonts, settingsRef.current.fontFamily),
            );
          })
          .catch(() => undefined);
      }

      for (const delayMs of [60, 250, 900]) {
        const timer = setTimeout(() => {
          if (!disposed && resttyRef.current === restty) {
            reportBackend(restty);
            restty.updateSize(true);
          }
        }, delayMs);
        backendTimers.push(timer);
      }
    };

    void mountRestty();

    return () => {
      disposed = true;
      for (const timer of backendTimers) {
        clearTimeout(timer);
      }
      if (resizeRafId !== null) {
        getWebGlobals().cancelAnimationFrame?.(resizeRafId);
        resizeRafId = null;
      }
      resizeObserver?.disconnect();
      resizeObserver = null;
      container.removeEventListener?.("keydown", handleKeyDown, {
        capture: true,
      });

      const activeInstance = resttyRef.current;
      resttyRef.current = null;
      ptyCallbacksRef.current = null;
      ptyConnectedRef.current = false;

      if (activeInstance) {
        try {
          activeInstance.disconnectPty();
        } catch {
          // Ignore disconnect errors during unmount.
        }
        try {
          activeInstance.destroy();
        } catch {
          // Ignore destroy errors during unmount.
        }
      }
    };
  }, []);

  useEffect(() => {
    const instance = resttyRef.current;
    if (!instance) {
      return;
    }
    instance.setFontSize(settings.fontSize);
    instance.updateSize(true);
  }, [settings.fontSize]);

  useEffect(() => {
    const instance = resttyRef.current;
    if (!instance) {
      return;
    }
    instance.setLigatures(settings.ligatures);
  }, [settings.ligatures]);

  useEffect(() => {
    const instance = resttyRef.current;
    if (!instance) {
      return;
    }
    instance.setFontHinting(settings.fontHinting);
  }, [settings.fontHinting]);

  useEffect(() => {
    const instance = resttyRef.current;
    if (!instance) {
      return;
    }
    instance.setRenderer(settings.renderer);
    const timer = setTimeout(() => {
      const current = resttyRef.current;
      if (!current) {
        return;
      }
      const backend = current.getBackend();
      if (backend && backend !== lastReportedBackendRef.current) {
        lastReportedBackendRef.current = backend;
        onBackendChangeRef.current?.(backend);
      }
    }, 120);
    return () => clearTimeout(timer);
  }, [settings.renderer]);

  useEffect(() => {
    const instance = resttyRef.current;
    if (!instance) {
      return;
    }
    const nextTheme = resolveGhosttyTheme(
      settings,
      paseoThemeColors,
      themeOverride,
    );
    instance.applyTheme(nextTheme, resolveThemeLabel(settings, themeOverride));
  }, [
    settings.themeMode,
    settings.builtinTheme,
    settings.customThemeText,
    paseoThemeColors.surface0,
    paseoThemeColors.surface1,
    paseoThemeColors.surface2,
    paseoThemeColors.border,
    paseoThemeColors.foreground,
    paseoThemeColors.foregroundMuted,
    paseoThemeColors.accent,
    paseoThemeColors.accentForeground,
    paseoThemeColors.statusSuccess,
    paseoThemeColors.statusWarning,
    paseoThemeColors.statusDanger,
    themeOverride,
  ]);

  useEffect(() => {
    const instance = resttyRef.current;
    if (!instance) {
      return;
    }
    if (lastLoadedFontKeyRef.current === fontReloadKey) {
      return;
    }
    let cancelled = false;
    onFontsLoadingChangeRef.current?.(true);

    void loadFontsRef
      .current()
      .then((loadedFonts) => {
        if (cancelled || resttyRef.current !== instance) {
          return;
        }
        lastLoadedFontKeyRef.current = fontReloadKey;
        const resolved = ensureLocalOnlyFonts(
          loadedFonts,
          settingsRef.current.fontFamily,
        );
        return instance.setFonts(resolved);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) {
          onFontsLoadingChangeRef.current?.(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [fontReloadKey]);

  if (!isWebHost()) {
    return null;
  }

  return createElement<Record<string, unknown>>(DIV_ELEMENT_TAG, {
    ref: containerRef,
    "data-testid": "terminal-surface",
    className: "xterm ghostty-terminal-surface",
    style: CONTAINER_STYLE,
  });
});
