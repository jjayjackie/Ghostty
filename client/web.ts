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

export interface WebEventTargetLike {
  readonly tagName?: string;
  readonly className?: string;
  readonly isContentEditable?: boolean;
  closest?(selector: string): WebEventTargetLike | null;
}

export interface WebKeyboardEventLike {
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

export interface WebElementLike extends WebEventTargetLike {
  contains?(node: WebEventTargetLike | null | undefined): boolean;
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
  readonly addEventListener?: (type: string, listener: () => void) => void;
  readonly removeEventListener?: (type: string, listener: () => void) => void;
}

interface Utf8StreamDecoder {
  decode(chunk: Uint8Array): string;
  reset(): void;
}

interface PendingOutputEntry {
  readonly bytes: Uint8Array;
  readonly suppressReplies: boolean;
}

export interface LocalFontBuffer {
  readonly data: Uint8Array;
  readonly name: string;
}

export interface TerminalConnectInfo {
  readonly cols: number;
  readonly rows: number;
}

export interface TerminalInputMeta {
  readonly isEmulatorReply: boolean;
}

export interface FeedFrameOptions {
  readonly suppressReplies?: boolean;
  readonly isReplay?: boolean;
  readonly isCatchup?: boolean;
  readonly isReplayEnd?: boolean;
  readonly isInitial?: boolean;
}

export interface GhosttyWebTerminalHandle {
  feedFrame(payload: Uint8Array, opts: FeedFrameOptions): void;
  feedOutput(chunk: Uint8Array): void;
  setAllowAutoReplies(allow: boolean): void;
  notifyConnected(shell: string): void;
  notifyDisconnected(): void;
  notifyExit(code: number): void;
  notifyError(message: string): void;
  resetDecoder(): void;
  resetForReplay(): void;
  toggleSearch(): void;
  clearScreen(): void;
  copySelection(): Promise<boolean>;
  pasteClipboard(): Promise<boolean>;
  focus(): void;
  fit(): void;
  getBackend(): string;
}

export interface GhosttyWebTerminalCanvasProps {
  readonly autoFocus?: boolean;
  readonly settings: GhosttySettings;
  readonly paseoThemeColors: PaseoThemePaletteInput;
  readonly themeOverride?: string | null;
  readonly fontReloadKey: string;
  readonly loadFonts: () => Promise<LocalFontBuffer[]>;
  readonly onConnect: (info: TerminalConnectInfo) => void;
  readonly onSendInput: (data: string, meta?: TerminalInputMeta) => boolean;
  readonly onResize: (cols: number, rows: number) => void;
  readonly onDisconnect?: () => void;
  readonly onBackendChange?: (backend: string) => void;
  readonly onRendererReady?: (backend: string) => void;
  readonly onRendererError?: (backend: string, message?: string) => void;
  readonly onFontWarning?: (missing: boolean) => void;
  readonly onFontsLoadingChange?: (loading: boolean) => void;
}

export const MAX_PENDING_OUTPUT_BYTES = 512 * 1024;
export const VT_FULL_RESET_SEQUENCE =
  "\x1bc\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l";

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

const MAC_OPTION_DIGIT_MAP: Readonly<
  Record<string, readonly [string, string]>
> = {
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

/**
 * R8-M2: Subscribes to the host browser's `offline` connectivity event strictly
 * within `client/web.ts` (preserving zero DOM global access outside `web.ts`).
 */
export function subscribeWebOfflineEvent(onOffline: () => void): () => void {
  if (!isWebHost()) {
    return () => {};
  }
  const globals = getWebGlobals();
  if (
    typeof globals.addEventListener !== "function" ||
    typeof globals.removeEventListener !== "function"
  ) {
    return () => {};
  }
  const listener = () => {
    onOffline();
  };
  globals.addEventListener("offline", listener);
  return () => {
    globals.removeEventListener?.("offline", listener);
  };
}

function isMacWebHost(): boolean {
  const nav = getWebGlobals().navigator;
  const platformText = `${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`;
  return /mac|darwin/i.test(platformText);
}

function isReadyGpuBackend(backend: string): boolean {
  const normalized = backend.trim().toLowerCase();
  return (
    normalized === "webgpu" ||
    normalized === "webgl2" ||
    normalized === "webgl"
  );
}

/**
 * Validates that a font buffer begins with a known SFNT/OpenType/TrueType
 * collection magic signature (00 01 00 00, OTTO, ttcf, true, or typ1) and
 * has more than 12 bytes of header data.
 */
export function hasValidFontMagicBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength <= 12) {
    return false;
  }
  const b0 = bytes[0];
  const b1 = bytes[1];
  const b2 = bytes[2];
  const b3 = bytes[3];

  if (b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) {
    return true;
  }
  if (b0 === 0x4f && b1 === 0x54 && b2 === 0x54 && b3 === 0x4f) {
    return true;
  }
  if (b0 === 0x74 && b1 === 0x74 && b2 === 0x63 && b3 === 0x66) {
    return true;
  }
  if (b0 === 0x74 && b1 === 0x72 && b2 === 0x75 && b3 === 0x65) {
    return true;
  }
  if (b0 === 0x74 && b1 === 0x79 && b2 === 0x70 && b3 === 0x31) {
    return true;
  }
  return false;
}

export function filterValidLocalFonts(
  fonts: readonly LocalFontBuffer[],
): LocalFontBuffer[] {
  return fonts.filter((font) => hasValidFontMagicBytes(font.data));
}

export interface LatestOnlySerializer<T> {
  enqueue(value: T): Promise<void>;
  cancel(): void;
}

/**
 * Single-flight async serializer that runs at most one apply call at a time
 * and collapses bursts of concurrent updates down to the latest pending value.
 */
export function createLatestOnlySerializer<T>(
  apply: (value: T) => Promise<void>,
): LatestOnlySerializer<T> {
  let active = false;
  let cancelled = false;
  let hasPending = false;
  let latestValue: T | undefined;
  let drainPromise: Promise<void> | null = null;

  const drain = async (): Promise<void> => {
    active = true;
    try {
      while (!cancelled && hasPending) {
        const next = latestValue as T;
        hasPending = false;
        latestValue = undefined;
        try {
          await apply(next);
        } catch {
          // Swallow individual apply errors so subsequent updates can proceed.
        }
      }
    } finally {
      active = false;
      drainPromise = null;
    }
  };

  return {
    enqueue(value: T): Promise<void> {
      if (cancelled) {
        return Promise.resolve();
      }
      latestValue = value;
      hasPending = true;
      if (!active) {
        drainPromise = drain();
      }
      return drainPromise ?? Promise.resolve();
    },
    cancel(): void {
      cancelled = true;
      hasPending = false;
      latestValue = undefined;
    },
  };
}

export interface FontReconcilerSnapshot {
  readonly desiredKey: string | null;
  readonly inFlightKey: string | null;
  readonly appliedKey: string | null;
}

export interface FontReconciler<T> {
  markInitialApplied(key: string): void;
  request(key: string, loadValue: () => Promise<T>): Promise<void>;
  getSnapshot(): FontReconcilerSnapshot;
  cancel(): void;
}

/**
 * R3-M5: Three-key font reconciler tracking desiredKey, inFlightKey, and appliedKey
 * separately so rapid A -> B -> A transitions while B is in flight always reconcile
 * back to A after B settles, with at most one load/apply in flight at a time.
 */
export function createFontReconciler<T>(
  apply: (key: string, value: T) => Promise<void>,
): FontReconciler<T> {
  let desiredKey: string | null = null;
  let desiredLoader: (() => Promise<T>) | null = null;
  let inFlightKey: string | null = null;
  let appliedKey: string | null = null;
  let cancelled = false;
  let active = false;
  let drainPromise: Promise<void> | null = null;

  const drain = async (): Promise<void> => {
    active = true;
    try {
      while (
        !cancelled &&
        desiredKey !== null &&
        desiredLoader !== null &&
        desiredKey !== appliedKey
      ) {
        const targetKey = desiredKey;
        const targetLoader = desiredLoader;
        inFlightKey = targetKey;

        let loaded: T;
        try {
          loaded = await targetLoader();
        } catch {
          inFlightKey = null;
          if (desiredKey === targetKey) {
            break;
          }
          continue;
        }

        if (cancelled) {
          inFlightKey = null;
          return;
        }

        // Skip applying stale value if desiredKey already moved on during load.
        if (desiredKey !== targetKey) {
          inFlightKey = null;
          continue;
        }

        try {
          await apply(targetKey, loaded);
          if (!cancelled) {
            appliedKey = targetKey;
          }
        } catch {
          inFlightKey = null;
          if (desiredKey === targetKey) {
            break;
          }
          continue;
        }

        inFlightKey = null;
      }
    } finally {
      inFlightKey = null;
      active = false;
      drainPromise = null;
    }
  };

  return {
    markInitialApplied(key: string): void {
      appliedKey = key;
      if (desiredKey === null) {
        desiredKey = key;
      }
    },
    request(key: string, loadValue: () => Promise<T>): Promise<void> {
      if (cancelled) {
        return Promise.resolve();
      }
      desiredKey = key;
      desiredLoader = loadValue;

      if (!active && desiredKey === appliedKey && inFlightKey === null) {
        return Promise.resolve();
      }
      if (!active) {
        drainPromise = drain();
      }
      return drainPromise ?? Promise.resolve();
    },
    getSnapshot(): FontReconcilerSnapshot {
      return {
        desiredKey,
        inFlightKey,
        appliedKey,
      };
    },
    cancel(): void {
      cancelled = true;
      desiredLoader = null;
    },
  };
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

function hasClassToken(className: string | undefined, token: string): boolean {
  if (!className) {
    return false;
  }
  return className.split(/\s+/).includes(token);
}

/**
 * Returns true only when the keyboard event target belongs to this terminal's
 * IME input or pane canvas, and explicitly excludes search inputs and non-terminal controls.
 */
export function isTerminalKeyTarget(
  target: WebEventTargetLike | null | undefined,
  container: WebElementLike | null | undefined,
): boolean {
  if (!target) {
    return false;
  }
  if (container?.contains && !container.contains(target)) {
    return false;
  }

  const tagName = target.tagName?.toUpperCase() ?? "";
  if (
    tagName === "INPUT" ||
    tagName === "SELECT" ||
    tagName === "BUTTON" ||
    tagName === "A"
  ) {
    return false;
  }

  if (
    target.closest?.(
      "[class*='search'], [data-restty-search], [role='dialog'], [role='menu']",
    )
  ) {
    return false;
  }

  const className =
    typeof target.className === "string" ? target.className : "";
  if (hasClassToken(className, "ghostty-ime-input")) {
    return true;
  }

  if (tagName === "TEXTAREA" || target.isContentEditable) {
    return false;
  }

  return (
    target === container ||
    tagName === "CANVAS" ||
    hasClassToken(className, "ghostty-canvas") ||
    hasClassToken(className, "ghostty-pane") ||
    hasClassToken(className, "ghostty-terminal-surface")
  );
}

export function mapMacOptionKeyToMetaSequence(
  event: WebKeyboardEventLike,
): string | null {
  if (event.isComposing) {
    return null;
  }
  if (!event.altKey || event.ctrlKey || event.metaKey) {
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

/**
 * Matches emulator-generated terminal query replies (DA1/DA2/DSR/CPR/DECRQM/OSC/DCS/APC).
 */
export function isTerminalAutoReply(data: string): boolean {
  if (!data.startsWith("\x1b")) {
    return false;
  }
  if (
    /^\x1b\[[?>=<]?[0-9;]*[cnRt]$/.test(data) ||
    /^\x1b\[\??[0-9;]+\$y$/.test(data) ||
    /^\x1b\[\?[0-9]+u$/.test(data)
  ) {
    return true;
  }
  if (
    data.startsWith("\x1b]") ||
    data.startsWith("\x1bP") ||
    data.startsWith("\x1b_")
  ) {
    return true;
  }
  return false;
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
    autoFocus = true,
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
    onRendererReady,
    onRendererError,
    onFontWarning,
    onFontsLoadingChange,
  } = props;

  const containerRef = useRef<WebElementLike | null>(null);
  const resttyRef = useRef<Restty | null>(null);
  const ptyCallbacksRef = useRef<PtyCallbacks | null>(null);
  const ptyConnectedRef = useRef<boolean>(false);
  const processingOutputDepthRef = useRef<number>(0);
  const suppressRepliesForCurrentChunkRef = useRef<boolean>(false);
  const allowAutoRepliesRef = useRef<boolean>(true);
  const decoderRef = useRef<Utf8StreamDecoder>(createUtf8StreamDecoder());
  const pendingChunksRef = useRef<PendingOutputEntry[]>([]);
  const pendingBytesRef = useRef<number>(0);
  const pendingShellRef = useRef<string | null>(null);
  const fontReconcilerRef = useRef<FontReconciler<LocalFontBuffer[]> | null>(
    null,
  );
  const lastReportedBackendRef = useRef<string>("");

  const autoFocusRef = useRef<boolean>(autoFocus);
  autoFocusRef.current = autoFocus;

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

  const onRendererReadyRef = useRef(onRendererReady);
  onRendererReadyRef.current = onRendererReady;

  const onRendererErrorRef = useRef(onRendererError);
  onRendererErrorRef.current = onRendererError;

  const onFontWarningRef = useRef(onFontWarning);
  onFontWarningRef.current = onFontWarning;

  const onFontsLoadingChangeRef = useRef(onFontsLoadingChange);
  onFontsLoadingChangeRef.current = onFontsLoadingChange;

  const clearPendingOutput = () => {
    pendingChunksRef.current = [];
    pendingBytesRef.current = 0;
  };

  const enqueuePendingOutput = (
    bytes: Uint8Array,
    suppressReplies: boolean,
  ) => {
    if (bytes.byteLength === 0) {
      return;
    }
    if (bytes.byteLength >= MAX_PENDING_OUTPUT_BYTES) {
      const tail = bytes.slice(bytes.byteLength - MAX_PENDING_OUTPUT_BYTES);
      pendingChunksRef.current = [{ bytes: tail, suppressReplies }];
      pendingBytesRef.current = tail.byteLength;
      return;
    }

    const queue = pendingChunksRef.current;
    while (
      pendingBytesRef.current + bytes.byteLength > MAX_PENDING_OUTPUT_BYTES &&
      queue.length > 0
    ) {
      const dropped = queue.shift();
      if (dropped) {
        pendingBytesRef.current = Math.max(
          0,
          pendingBytesRef.current - dropped.bytes.byteLength,
        );
      }
    }

    queue.push({ bytes, suppressReplies });
    pendingBytesRef.current += bytes.byteLength;
  };

  const deliverDecodedToEmulator = (
    callbacks: PtyCallbacks,
    bytes: Uint8Array,
    suppressReplies: boolean,
  ) => {
    if (!callbacks.onData || bytes.byteLength === 0) {
      return;
    }
    const decoded = decoderRef.current.decode(bytes);
    if (decoded.length === 0) {
      return;
    }
    const prevSuppress = suppressRepliesForCurrentChunkRef.current;
    processingOutputDepthRef.current += 1;
    suppressRepliesForCurrentChunkRef.current = prevSuppress || suppressReplies;
    try {
      callbacks.onData(decoded);
    } finally {
      processingOutputDepthRef.current = Math.max(
        0,
        processingOutputDepthRef.current - 1,
      );
      suppressRepliesForCurrentChunkRef.current = prevSuppress;
    }
  };

  const flushPendingOutput = () => {
    const callbacks = ptyCallbacksRef.current;
    if (!callbacks?.onData || pendingChunksRef.current.length === 0) {
      return;
    }
    const queued = pendingChunksRef.current;
    pendingChunksRef.current = [];
    pendingBytesRef.current = 0;
    for (const entry of queued) {
      deliverDecodedToEmulator(callbacks, entry.bytes, entry.suppressReplies);
    }
  };

  /**
   * R4-M1 + R5-M1: Explicit reply suppression derived from renderer
   * reconstruction state, initial-attach flag, and server primary-viewer
   * ownership (falling back to isReplay && !isCatchup && !isInitial).
   */
  const applyFrame = (payload: Uint8Array, opts: FeedFrameOptions) => {
    const suppressReplies =
      opts.suppressReplies !== undefined
        ? opts.suppressReplies
        : Boolean(opts.isReplay && !opts.isCatchup && !opts.isInitial);
    const callbacks = ptyCallbacksRef.current;
    if (!callbacks?.onData) {
      if (payload.byteLength > 0) {
        enqueuePendingOutput(payload, suppressReplies);
      }
      return;
    }
    if (pendingChunksRef.current.length > 0) {
      flushPendingOutput();
    }
    if (payload.byteLength === 0) {
      return;
    }
    deliverDecodedToEmulator(callbacks, payload, suppressReplies);
  };

  useImperativeHandle(
    ref,
    () => ({
      feedFrame(payload: Uint8Array, opts: FeedFrameOptions): void {
        if (!payload) {
          return;
        }
        applyFrame(payload, opts);
      },
      feedOutput(chunk: Uint8Array): void {
        if (!chunk || chunk.byteLength === 0) {
          return;
        }
        applyFrame(chunk, {
          suppressReplies: false,
          isReplay: false,
          isCatchup: false,
          isReplayEnd: false,
        });
      },
      setAllowAutoReplies(allow: boolean): void {
        allowAutoRepliesRef.current = allow;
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
        clearPendingOutput();
      },
      resetForReplay(): void {
        decoderRef.current.reset();
        clearPendingOutput();
        const callbacks = ptyCallbacksRef.current;
        if (callbacks?.onData) {
          const prevSuppress = suppressRepliesForCurrentChunkRef.current;
          processingOutputDepthRef.current += 1;
          suppressRepliesForCurrentChunkRef.current = true;
          try {
            callbacks.onData(VT_FULL_RESET_SEQUENCE);
          } finally {
            processingOutputDepthRef.current = Math.max(
              0,
              processingOutputDepthRef.current - 1,
            );
            suppressRepliesForCurrentChunkRef.current = prevSuppress;
          }
        }
        try {
          resttyRef.current?.setMouseMode("auto");
        } catch {
          // Ignore mouse mode reset before runtime initialization completes.
        }
        resttyRef.current?.clearScreen();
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
    let unsubscribeRuntimeEvents: (() => void) | null = null;
    const macHost = isMacWebHost();

    const handleKeyDown = (event: WebKeyboardEventLike) => {
      if (!macHost || !settingsRef.current.macOptionIsMeta) {
        return;
      }
      if (!ptyConnectedRef.current || !resttyRef.current) {
        return;
      }
      if (!isTerminalKeyTarget(event.target, container)) {
        return;
      }
      const sequence = mapMacOptionKeyToMetaSequence(event);
      if (!sequence) {
        return;
      }
      const sent = onSendInputRef.current(sequence, { isEmulatorReply: false });
      if (sent) {
        event.preventDefault();
        event.stopPropagation();
      }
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

      const validFonts = filterValidLocalFonts(loadedFonts);
      onFontWarningRef.current?.(validFonts.length === 0);

      const initialSettings = settingsRef.current;
      const initialColors = paseoThemeColorsRef.current;
      const initialOverride = themeOverrideRef.current;

      const resolvedFonts = ensureLocalOnlyFonts(
        validFonts,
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
          // R5-M2 + R8-H1: Scope reply suppression strictly to emulator writes
          // produced while processing PTY output (processingOutputDepthRef > 0),
          // and pass `{ isEmulatorReply }` metadata to the panel so startup
          // query replies use idempotent retry delivery while user input passes
          // through directly.
          const isEmulatorReply = processingOutputDepthRef.current > 0;
          if (isEmulatorReply) {
            if (
              suppressRepliesForCurrentChunkRef.current ||
              !allowAutoRepliesRef.current
            ) {
              return false;
            }
          }
          return onSendInputRef.current(data, { isEmulatorReply });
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
          createInitialPane: { focus: autoFocusRef.current },
          autoInit: false,
          shortcuts: false,
          searchUi: {
            enabled: true,
            shortcut: true,
          },
          defaultContextMenu: false,
          contextMenu: null,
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

      let restty: Restty;
      try {
        restty = new Restty(config);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        lastReportedBackendRef.current = "none";
        onBackendChangeRef.current?.("none");
        onRendererErrorRef.current?.("none", message);
        return;
      }

      if (disposed) {
        try {
          restty.destroy();
        } catch {
          // Ignore teardown errors on cancelled mount.
        }
        return;
      }

      resttyRef.current = restty;
      const reconciler = createFontReconciler<LocalFontBuffer[]>(
        async (_key, nextLoadedFonts) => {
          if (disposed || resttyRef.current !== restty) {
            return;
          }
          const nextValid = filterValidLocalFonts(nextLoadedFonts);
          onFontWarningRef.current?.(nextValid.length === 0);
          await restty.setFonts(
            ensureLocalOnlyFonts(nextValid, settingsRef.current.fontFamily),
          );
        },
      );
      reconciler.markInitialApplied(initialFontKey);
      fontReconcilerRef.current = reconciler;

      const activePane = restty.getActivePane();
      if (!activePane) {
        lastReportedBackendRef.current = "none";
        onBackendChangeRef.current?.("none");
        onRendererErrorRef.current?.(
          "none",
          "Failed to initialize terminal pane",
        );
        try {
          restty.destroy();
        } catch {
          // Ignore teardown error.
        }
        resttyRef.current = null;
        return;
      }

      unsubscribeRuntimeEvents = activePane.runtime.events.subscribe(
        (event) => {
          if (disposed || resttyRef.current !== restty) {
            return;
          }
          if (event.type === "backend") {
            const nextBackend = (event.backend ?? "").trim();
            if (nextBackend && nextBackend !== lastReportedBackendRef.current) {
              lastReportedBackendRef.current = nextBackend;
              onBackendChangeRef.current?.(nextBackend);
            }
            if (nextBackend.toLowerCase() === "none") {
              onRendererErrorRef.current?.("none");
            }
          } else if (event.type === "state" && event.state === "failed") {
            const failedBackend = (restty.getBackend() ?? "").trim() || "none";
            lastReportedBackendRef.current = failedBackend;
            onBackendChangeRef.current?.(failedBackend);
            onRendererErrorRef.current?.(failedBackend);
          }
        },
      );

      try {
        await activePane.runtime.lifecycle.init();
      } catch (err) {
        if (disposed) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        const failedBackend = (restty.getBackend() ?? "").trim() || "none";
        lastReportedBackendRef.current = failedBackend;
        onBackendChangeRef.current?.(failedBackend);
        onRendererErrorRef.current?.(failedBackend, message);
        return;
      }

      if (disposed || resttyRef.current !== restty) {
        return;
      }

      const lifecycleState = activePane.runtime.lifecycle.state();
      const resolvedBackend = (restty.getBackend() ?? "").trim();
      if (lifecycleState !== "ready" || !isReadyGpuBackend(resolvedBackend)) {
        const reported = resolvedBackend || "none";
        lastReportedBackendRef.current = reported;
        onBackendChangeRef.current?.(reported);
        onRendererErrorRef.current?.(reported);
        return;
      }

      lastReportedBackendRef.current = resolvedBackend;
      onBackendChangeRef.current?.(resolvedBackend);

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

      try {
        restty.connectPty("");
        restty.updateSize(true);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        lastReportedBackendRef.current = "none";
        onBackendChangeRef.current?.("none");
        onRendererErrorRef.current?.("none", message);
        return;
      }

      onRendererReadyRef.current?.(resolvedBackend);

      if (fontReloadKeyRef.current !== initialFontKey) {
        const nextFontKey = fontReloadKeyRef.current;
        onFontsLoadingChangeRef.current?.(true);
        void reconciler
          .request(nextFontKey, () => loadFontsRef.current())
          .finally(() => {
            if (!disposed) {
              onFontsLoadingChangeRef.current?.(false);
            }
          });
      }
    };

    void mountRestty();

    return () => {
      disposed = true;
      fontReconcilerRef.current?.cancel();
      fontReconcilerRef.current = null;
      unsubscribeRuntimeEvents?.();
      unsubscribeRuntimeEvents = null;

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
      processingOutputDepthRef.current = 0;
      suppressRepliesForCurrentChunkRef.current = false;
      clearPendingOutput();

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
    const reconciler = fontReconcilerRef.current;
    if (!reconciler) {
      return;
    }
    const snap = reconciler.getSnapshot();
    if (snap.appliedKey === fontReloadKey && snap.inFlightKey === null) {
      return;
    }

    let cancelled = false;
    onFontsLoadingChangeRef.current?.(true);

    void reconciler
      .request(fontReloadKey, () => loadFontsRef.current())
      .finally(() => {
        if (!cancelled && reconciler.getSnapshot().inFlightKey === null) {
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
