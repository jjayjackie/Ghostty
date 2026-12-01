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
import {
  createResttyRuntimeSession,
  getDefaultResttyRuntimeSession,
  type ResttyRuntimeSession,
} from "restty/internal/runtime";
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

interface WebRectLike {
  readonly width: number;
  readonly height: number;
}

interface WebStyleLike {
  display?: string;
  width?: string;
  height?: string;
  flex?: string;
  minWidth?: string;
  minHeight?: string;
  backgroundColor?: string;
}

interface WebIntersectionObserverEntryLike {
  readonly isIntersecting?: boolean;
  readonly intersectionRatio?: number;
  readonly boundingClientRect?: WebRectLike;
}

interface WebIntersectionObserverLike {
  observe(target: WebElementLike): void;
  disconnect(): void;
}

interface WebIntersectionObserverConstructorLike {
  new (
    callback: (entries: readonly WebIntersectionObserverEntryLike[]) => void,
    options?: { readonly threshold?: number | readonly number[] },
  ): WebIntersectionObserverLike;
}

interface WebMediaQueryListLike {
  readonly matches: boolean;
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
  addListener?(listener: () => void): void;
  removeListener?(listener: () => void): void;
}

interface WebVisualViewportLike {
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
}

interface WebErrorEventLike {
  readonly message?: string;
  readonly error?: unknown;
}

interface WebCancelableEventLike {
  preventDefault?(): void;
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
  readonly parentElement?: WebElementLike | null;
  readonly offsetWidth?: number;
  readonly offsetHeight?: number;
  readonly style?: WebStyleLike;
  getBoundingClientRect?(): WebRectLike;
  querySelector?(selector: string): WebElementLike | null;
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

interface WebCanvasLike extends WebElementLike {
  readonly width?: number;
  readonly height?: number;
}

interface WebDomListenerTargetLike {
  addEventListener?(
    type: string,
    listener: (event: WebCancelableEventLike) => void,
  ): void;
  removeEventListener?(
    type: string,
    listener: (event: WebCancelableEventLike) => void,
  ): void;
}

interface ResttyPaneDomLike {
  readonly container?: WebElementLike | null;
  readonly canvas?: WebCanvasLike | null;
  readonly focusTarget?: WebElementLike | null;
}

interface WebNavigatorLike {
  readonly platform?: string;
  readonly userAgent?: string;
}

interface WebDocumentLike {
  readonly activeElement?: WebEventTargetLike | null;
  readonly visibilityState?: string;
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
}

interface WebGlobalScope {
  readonly document?: WebDocumentLike;
  readonly navigator?: WebNavigatorLike;
  readonly devicePixelRatio?: number;
  readonly visualViewport?: WebVisualViewportLike;
  readonly ResizeObserver?: WebResizeObserverConstructorLike;
  readonly IntersectionObserver?: WebIntersectionObserverConstructorLike;
  readonly TextDecoder?: WebTextDecoderConstructorLike;
  readonly getComputedStyle?: (
    element: WebElementLike,
  ) => { readonly display?: string } | null;
  readonly matchMedia?: (query: string) => WebMediaQueryListLike;
  readonly requestAnimationFrame?: (callback: () => void) => number;
  readonly cancelAnimationFrame?: (handle: number) => void;
  readonly addEventListener?: (
    type: string,
    listener: (event?: unknown) => void,
  ) => void;
  readonly removeEventListener?: (
    type: string,
    listener: (event?: unknown) => void,
  ) => void;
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

export interface GhosttyRgbColorLike {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a?: number;
}

export interface ContainerVisibilitySnapshot {
  readonly documentVisibilityState?: string | null;
  readonly hasDisplayNoneAncestor: boolean;
  readonly rectWidth: number;
  readonly rectHeight: number;
  readonly hasObservedNonZeroSize: boolean;
}

export type ContainerVisibilityResult =
  | { readonly visible: true; readonly reason: "visible" }
  | {
      readonly visible: false;
      readonly reason: "document-hidden" | "display-none" | "collapsed";
    };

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
  readonly onRendererContextLost?: (reason: string) => void;
  readonly onFontWarning?: (missing: boolean) => void;
  readonly onFontsLoadingChange?: (loading: boolean) => void;
}

export const MAX_PENDING_OUTPUT_BYTES = 512 * 1024;
export const MIN_RENDERABLE_CONTAINER_PX = 16;
export const VT_FULL_RESET_SEQUENCE =
  "\x1bc\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l";

const DIV_ELEMENT_TAG: string = "div";
const POST_MOUNT_SETTLE_DELAYS_MS: readonly number[] = [0, 50, 150, 400, 1000];
const RESUME_SETTLE_DELAYS_MS: readonly number[] = [50, 150];
const WEBGPU_RENDER_ERROR_RE =
  /getCurrentTexture|createView|GPUDevice|GPUCanvasContext|InvalidStateError/i;

const CONTAINER_STYLE: Readonly<Record<string, string | number>> = {
  position: "absolute",
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  display: "flex",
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

/**
 * Extracts a normalized `#rrggbb` color string from a parsed GhosttyTheme color
 * (whether 0-255 byte RGB, 0-1 float RGB, or hex string), falling back cleanly
 * to `fallbackHex`.
 */
export function ghosttyColorToHex(
  color: GhosttyRgbColorLike | string | null | undefined,
  fallbackHex: string = "#111318",
): string {
  const normalizeHex = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
      return trimmed.toLowerCase();
    }
    if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
      return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`.toLowerCase();
    }
    if (/^[0-9a-f]{6}$/i.test(trimmed)) {
      return `#${trimmed.toLowerCase()}`;
    }
    return null;
  };

  const fallback = normalizeHex(fallbackHex) ?? "#111318";

  if (typeof color === "string") {
    return normalizeHex(color) ?? fallback;
  }

  if (color && typeof color === "object") {
    const { r, g, b } = color;
    if (
      typeof r === "number" &&
      Number.isFinite(r) &&
      typeof g === "number" &&
      Number.isFinite(g) &&
      typeof b === "number" &&
      Number.isFinite(b)
    ) {
      const isNormalizedFloat =
        r >= 0 &&
        r <= 1 &&
        g >= 0 &&
        g <= 1 &&
        b >= 0 &&
        b <= 1 &&
        (r !== Math.trunc(r) || g !== Math.trunc(g) || b !== Math.trunc(b));
      const toByteHex = (value: number): string => {
        const scaled = isNormalizedFloat ? value * 255 : value;
        const clamped = Math.max(0, Math.min(255, Math.round(scaled)));
        return clamped.toString(16).padStart(2, "0");
      };
      return `#${toByteHex(r)}${toByteHex(g)}${toByteHex(b)}`;
    }
  }

  return fallback;
}

/**
 * Pure, happy-dom-safe container visibility evaluator used to gate WebGPU/WebGL
 * rendering and terminal sizing across Paseo's `<RetainedPanel display: none>`,
 * background tabs (`document.visibilityState`), and collapsed split layouts.
 */
export function evaluateContainerVisibility(
  snapshot: ContainerVisibilitySnapshot,
): ContainerVisibilityResult {
  if (
    typeof snapshot.documentVisibilityState === "string" &&
    snapshot.documentVisibilityState.length > 0 &&
    snapshot.documentVisibilityState !== "visible"
  ) {
    return { visible: false, reason: "document-hidden" };
  }
  if (snapshot.hasDisplayNoneAncestor) {
    return { visible: false, reason: "display-none" };
  }
  if (
    snapshot.hasObservedNonZeroSize &&
    (!Number.isFinite(snapshot.rectWidth) ||
      !Number.isFinite(snapshot.rectHeight) ||
      snapshot.rectWidth < MIN_RENDERABLE_CONTAINER_PX ||
      snapshot.rectHeight < MIN_RENDERABLE_CONTAINER_PX)
  ) {
    return { visible: false, reason: "collapsed" };
  }
  return { visible: true, reason: "visible" };
}

function hasDisplayNoneAncestor(element: WebElementLike | null): boolean {
  const globals = getWebGlobals();
  let node: WebElementLike | null | undefined = element;
  while (node) {
    const inlineDisplay = node.style?.display?.trim().toLowerCase();
    if (inlineDisplay === "none") {
      return true;
    }
    if (typeof globals.getComputedStyle === "function") {
      try {
        const computedDisplay = globals
          .getComputedStyle(node)
          ?.display?.trim()
          .toLowerCase();
        if (computedDisplay === "none") {
          return true;
        }
      } catch {
        // Ignore computed style errors on detached or mock nodes.
      }
    }
    node = node.parentElement;
  }
  return false;
}

function readElementRect(element: WebElementLike | null): WebRectLike {
  if (!element || typeof element.getBoundingClientRect !== "function") {
    return { width: 0, height: 0 };
  }
  try {
    const rect = element.getBoundingClientRect();
    return {
      width: Number.isFinite(rect?.width) ? rect.width : 0,
      height: Number.isFinite(rect?.height) ? rect.height : 0,
    };
  } catch {
    return { width: 0, height: 0 };
  }
}

function resolvePaneCanvas(
  pane: ResttyPaneDomLike | null | undefined,
): WebCanvasLike | null {
  if (!pane) {
    return null;
  }
  if (pane.canvas) {
    return pane.canvas;
  }
  const queried = pane.container?.querySelector?.("canvas");
  if (queried) {
    return queried as WebCanvasLike;
  }
  if (pane.focusTarget?.tagName?.toUpperCase() === "CANVAS") {
    return pane.focusTarget as WebCanvasLike;
  }
  return null;
}

function enforceFullBleedPaneStyles(
  container: WebElementLike | null,
  pane: ResttyPaneDomLike | null | undefined,
  bgHex?: string,
): void {
  if (bgHex && container?.style) {
    container.style.backgroundColor = bgHex;
  }
  const paneContainer = pane?.container;
  if (paneContainer?.style) {
    paneContainer.style.width = "100%";
    paneContainer.style.height = "100%";
    paneContainer.style.flex = "1 1 0%";
    paneContainer.style.minWidth = "0";
    paneContainer.style.minHeight = "0";
  }
  const canvas = resolvePaneCanvas(pane);
  if (canvas?.style) {
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.display = "block";
  }
}

function isWebGpuRenderLoopError(event: unknown): boolean {
  if (!event || typeof event !== "object") {
    return false;
  }
  const errEvent = event as WebErrorEventLike;
  const parts: string[] = [];
  if (typeof errEvent.message === "string") {
    parts.push(errEvent.message);
  }
  if (errEvent.error instanceof Error) {
    parts.push(errEvent.error.name, errEvent.error.message);
  } else if (typeof errEvent.error === "string") {
    parts.push(errEvent.error);
  }
  return parts.some((text) => WEBGPU_RENDER_ERROR_RE.test(text));
}

interface WebGpuDeviceLike {
  readonly lost?: Promise<{
    readonly reason?: string;
    readonly message?: string;
  }>;
}

interface WebGpuCoreLike {
  readonly device?: WebGpuDeviceLike;
}

let managedWebGpuSession: ResttyRuntimeSession | null = null;
let managedWebGpuCorePromise: ReturnType<
  ResttyRuntimeSession["getWebGPUCore"]
> | null = null;
const webGpuDeviceLostListeners = new Set<(reason: string) => void>();

/**
 * Invalidates the cached WebGPU runtime session so the next remounted `Restty`
 * instance acquires a fresh `GPUDevice` rather than reusing a lost singleton.
 */
export function invalidateManagedWebGpuSession(): void {
  managedWebGpuSession = null;
  managedWebGpuCorePromise = null;
}

function notifyWebGpuDeviceLost(reason: string): void {
  for (const listener of [...webGpuDeviceLostListeners]) {
    try {
      listener(reason);
    } catch {
      // Isolate per-instance recovery listeners.
    }
  }
}

function createManagedResttyRuntimeSession(): ResttyRuntimeSession {
  const shared = getDefaultResttyRuntimeSession();
  const sharedGetFontResourceStore = shared.getFontResourceStore;
  const sharedAddWasmLogListener = shared.addWasmLogListener;
  const sharedRemoveWasmLogListener = shared.removeWasmLogListener;
  return {
    getWasm: () => shared.getWasm(),
    ...(sharedGetFontResourceStore
      ? { getFontResourceStore: () => sharedGetFontResourceStore() }
      : {}),
    ...(sharedAddWasmLogListener
      ? { addWasmLogListener: (listener) => sharedAddWasmLogListener(listener) }
      : {}),
    ...(sharedRemoveWasmLogListener
      ? {
          removeWasmLogListener: (listener) =>
            sharedRemoveWasmLogListener(listener),
        }
      : {}),
    getWebGPUCore: (canvas) => {
      if (!managedWebGpuSession || !managedWebGpuCorePromise) {
        const nextSession = createResttyRuntimeSession();
        managedWebGpuSession = nextSession;
        const nextPromise = nextSession.getWebGPUCore(canvas);
        managedWebGpuCorePromise = nextPromise;
        void nextPromise.then(
          (core) => {
            if (!core) {
              if (managedWebGpuCorePromise === nextPromise) {
                invalidateManagedWebGpuSession();
              }
              return;
            }
            const lostPromise = (core as unknown as WebGpuCoreLike).device
              ?.lost;
            if (lostPromise && typeof lostPromise.then === "function") {
              void lostPromise.then(
                (info) => {
                  if (managedWebGpuCorePromise === nextPromise) {
                    invalidateManagedWebGpuSession();
                  }
                  const detail =
                    (typeof info?.message === "string" &&
                      info.message.trim()) ||
                    (typeof info?.reason === "string" && info.reason.trim()) ||
                    "WebGPU device lost";
                  notifyWebGpuDeviceLost(detail);
                },
                () => {
                  if (managedWebGpuCorePromise === nextPromise) {
                    invalidateManagedWebGpuSession();
                  }
                  notifyWebGpuDeviceLost("WebGPU device lost");
                },
              );
            }
          },
          () => {
            if (managedWebGpuCorePromise === nextPromise) {
              invalidateManagedWebGpuSession();
            }
          },
        );
      }
      return managedWebGpuCorePromise;
    },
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
    onRendererContextLost,
    onFontWarning,
    onFontsLoadingChange,
  } = props;

  const containerRef = useRef<WebElementLike | null>(null);
  const resttyRef = useRef<Restty | null>(null);
  const safeUpdateSizeRef = useRef<(force: boolean) => boolean>(() => false);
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

  const onRendererContextLostRef = useRef(onRendererContextLost);
  onRendererContextLostRef.current = onRendererContextLost;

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
        safeUpdateSizeRef.current(true);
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

    const globals = getWebGlobals();
    let disposed = false;
    let resizeObserver: WebResizeObserverLike | null = null;
    let intersectionObserver: WebIntersectionObserverLike | null = null;
    let resizeRafId: number | null = null;
    let postResumeHealthRafId: number | null = null;
    let unsubscribeRuntimeEvents: (() => void) | null = null;
    let attachedCanvas: WebCanvasLike | null = null;
    let attachedWebGlListener: ((event: WebCancelableEventLike) => void) | null =
      null;
    let cancelVisibilityWait: (() => void) | null = null;
    let windowListenersAttached = false;
    let webGpuListenersAttached = false;
    let dprMql: WebMediaQueryListLike | null = null;
    let dprChangeHandler: (() => void) | null = null;
    let activePaneRef: ResttyPaneDomLike | null = null;
    let activePaneLifecycleStateFn: (() => string) | null = null;
    let hasObservedNonZeroSize = false;
    let isHiddenOrPaused = false;
    let recoveryEmitted = false;
    let pendingRecoveryReason: string | null = null;
    const trackedTimers = new Set<ReturnType<typeof setTimeout>>();
    const macHost = isMacWebHost();

    const scheduleTrackedTimer = (delayMs: number, fn: () => void) => {
      if (disposed) {
        return;
      }
      const timer = setTimeout(() => {
        trackedTimers.delete(timer);
        if (!disposed) {
          fn();
        }
      }, delayMs);
      trackedTimers.add(timer);
    };

    const clearAllTrackedTimers = () => {
      for (const timer of trackedTimers) {
        clearTimeout(timer);
      }
      trackedTimers.clear();
    };

    const evaluateCurrentVisibility = (): {
      readonly result: ContainerVisibilityResult;
      readonly rect: WebRectLike;
      readonly hasPartialTinyRect: boolean;
    } => {
      const rect = readElementRect(container);
      if (
        rect.width >= MIN_RENDERABLE_CONTAINER_PX &&
        rect.height >= MIN_RENDERABLE_CONTAINER_PX
      ) {
        hasObservedNonZeroSize = true;
      }
      const hasPartialTinyRect =
        (rect.width > 0 || rect.height > 0) &&
        (rect.width < MIN_RENDERABLE_CONTAINER_PX ||
          rect.height < MIN_RENDERABLE_CONTAINER_PX);
      const result = evaluateContainerVisibility({
        documentVisibilityState: globals.document?.visibilityState,
        hasDisplayNoneAncestor: hasDisplayNoneAncestor(container),
        rectWidth: rect.width,
        rectHeight: rect.height,
        hasObservedNonZeroSize,
      });
      return { result, rect, hasPartialTinyRect };
    };

    const isContainerRenderable = (): boolean => {
      if (disposed || isHiddenOrPaused) {
        return false;
      }
      const { result, rect, hasPartialTinyRect } = evaluateCurrentVisibility();
      if (!result.visible || hasPartialTinyRect) {
        return false;
      }
      if (
        hasObservedNonZeroSize &&
        (rect.width < MIN_RENDERABLE_CONTAINER_PX ||
          rect.height < MIN_RENDERABLE_CONTAINER_PX ||
          (typeof container.offsetWidth === "number" &&
            container.offsetWidth <= 0) ||
          (typeof container.offsetHeight === "number" &&
            container.offsetHeight <= 0))
      ) {
        return false;
      }
      return true;
    };

    const safeUpdateSize = (force: boolean): boolean => {
      const instance = resttyRef.current;
      if (disposed || !instance) {
        return false;
      }
      const { result, rect, hasPartialTinyRect } = evaluateCurrentVisibility();
      if (!result.visible || hasPartialTinyRect) {
        return false;
      }
      if (
        hasObservedNonZeroSize &&
        (rect.width < MIN_RENDERABLE_CONTAINER_PX ||
          rect.height < MIN_RENDERABLE_CONTAINER_PX ||
          (typeof container.offsetWidth === "number" &&
            container.offsetWidth <= 0) ||
          (typeof container.offsetHeight === "number" &&
            container.offsetHeight <= 0))
      ) {
        return false;
      }
      enforceFullBleedPaneStyles(container, activePaneRef);
      try {
        instance.updateSize(force);
      } catch {
        return false;
      }
      return true;
    };
    safeUpdateSizeRef.current = safeUpdateSize;

    const scheduleSafeResize = (force: boolean) => {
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
            safeUpdateSize(force);
          }
        });
      } else {
        safeUpdateSize(force);
      }
    };

    const triggerAutoRecovery = (reason: string) => {
      if (disposed || recoveryEmitted) {
        return;
      }
      const { result } = evaluateCurrentVisibility();
      if (!result.visible) {
        pendingRecoveryReason = reason;
        return;
      }
      recoveryEmitted = true;
      pendingRecoveryReason = null;
      onRendererContextLostRef.current?.(reason);
    };

    const runPostResumeHealthCheck = () => {
      if (disposed || !resttyRef.current || recoveryEmitted) {
        return;
      }
      const { result, rect } = evaluateCurrentVisibility();
      if (
        !result.visible ||
        rect.width < MIN_RENDERABLE_CONTAINER_PX ||
        rect.height < MIN_RENDERABLE_CONTAINER_PX
      ) {
        return;
      }
      if (
        activePaneLifecycleStateFn &&
        activePaneLifecycleStateFn() !== "ready"
      ) {
        triggerAutoRecovery("Renderer lifecycle not ready after resume");
        return;
      }
      const canvas = resolvePaneCanvas(activePaneRef);
      if (
        canvas &&
        typeof canvas.width === "number" &&
        typeof canvas.height === "number" &&
        (canvas.width <= 1 || canvas.height <= 1)
      ) {
        triggerAutoRecovery("Renderer surface collapsed after resume");
      }
    };

    const syncVisibilityAndSize = (forceFitOnVisible: boolean = false) => {
      const instance = resttyRef.current;
      if (disposed || !instance) {
        return;
      }
      const { result } = evaluateCurrentVisibility();
      if (!result.visible) {
        if (!isHiddenOrPaused) {
          isHiddenOrPaused = true;
          try {
            instance.setPaused?.(true);
          } catch {
            // Ignore pause errors during teardown.
          }
        }
        return;
      }

      const wasHiddenOrPaused = isHiddenOrPaused;
      isHiddenOrPaused = false;
      enforceFullBleedPaneStyles(container, activePaneRef);

      if (pendingRecoveryReason !== null) {
        const deferredReason = pendingRecoveryReason;
        pendingRecoveryReason = null;
        triggerAutoRecovery(deferredReason);
        return;
      }

      if (wasHiddenOrPaused) {
        try {
          instance.setPaused?.(false);
        } catch {
          // Ignore resume errors during teardown.
        }
        safeUpdateSize(true);

        const raf = globals.requestAnimationFrame;
        if (typeof raf === "function") {
          if (postResumeHealthRafId !== null) {
            globals.cancelAnimationFrame?.(postResumeHealthRafId);
          }
          postResumeHealthRafId = raf(() => {
            postResumeHealthRafId = null;
            if (!disposed) {
              safeUpdateSize(true);
              runPostResumeHealthCheck();
            }
          });
        } else {
          safeUpdateSize(true);
          runPostResumeHealthCheck();
        }

        for (const delayMs of RESUME_SETTLE_DELAYS_MS) {
          scheduleTrackedTimer(delayMs, () => {
            safeUpdateSize(true);
          });
        }
        return;
      }

      if (forceFitOnVisible) {
        scheduleSafeResize(true);
      }
    };

    const detachDprListener = () => {
      if (dprMql && dprChangeHandler) {
        if (typeof dprMql.removeEventListener === "function") {
          dprMql.removeEventListener("change", dprChangeHandler);
        } else if (typeof dprMql.removeListener === "function") {
          dprMql.removeListener(dprChangeHandler);
        }
      }
      dprMql = null;
      dprChangeHandler = null;
    };

    const armDprListener = () => {
      detachDprListener();
      if (disposed || typeof globals.matchMedia !== "function") {
        return;
      }
      const dpr =
        typeof globals.devicePixelRatio === "number" &&
        Number.isFinite(globals.devicePixelRatio) &&
        globals.devicePixelRatio > 0
          ? globals.devicePixelRatio
          : 1;
      try {
        const mql = globals.matchMedia(`(resolution: ${dpr}dppx)`);
        const onChange = () => {
          if (disposed) {
            return;
          }
          armDprListener();
          scheduleSafeResize(true);
        };
        dprMql = mql;
        dprChangeHandler = onChange;
        if (typeof mql.addEventListener === "function") {
          mql.addEventListener("change", onChange);
        } else if (typeof mql.addListener === "function") {
          mql.addListener(onChange);
        }
      } catch {
        // Ignore unsupported resolution media queries.
      }
    };

    const detachCanvasContextLostListener = () => {
      if (attachedCanvas && attachedWebGlListener) {
        (
          attachedCanvas as unknown as WebDomListenerTargetLike
        ).removeEventListener?.("webglcontextlost", attachedWebGlListener);
      }
      attachedCanvas = null;
      attachedWebGlListener = null;
    };

    const attachCanvasContextLostListener = (
      pane: ResttyPaneDomLike | null,
    ) => {
      const canvas = resolvePaneCanvas(pane);
      if (canvas === attachedCanvas) {
        return;
      }
      detachCanvasContextLostListener();
      if (!canvas) {
        return;
      }
      const listener = (event: WebCancelableEventLike) => {
        event?.preventDefault?.();
        triggerAutoRecovery("WebGL context lost");
      };
      (
        canvas as unknown as WebDomListenerTargetLike
      ).addEventListener?.("webglcontextlost", listener);
      attachedCanvas = canvas;
      attachedWebGlListener = listener;
    };

    const handleWindowResize = () => {
      syncVisibilityAndSize(true);
    };

    const handleVisibilityChange = () => {
      syncVisibilityAndSize(true);
    };

    const handleWindowFocusOrPageShow = () => {
      syncVisibilityAndSize(true);
    };

    const handleWindowPageHide = () => {
      const instance = resttyRef.current;
      if (disposed || !instance) {
        return;
      }
      if (!isHiddenOrPaused) {
        isHiddenOrPaused = true;
        try {
          instance.setPaused?.(true);
        } catch {
          // Ignore pause errors during pagehide.
        }
      }
    };

    const handleGlobalError = (event?: unknown) => {
      if (
        disposed ||
        lastReportedBackendRef.current.toLowerCase() !== "webgpu"
      ) {
        return;
      }
      if (isWebGpuRenderLoopError(event)) {
        invalidateManagedWebGpuSession();
        triggerAutoRecovery("WebGPU render loop interrupted");
      }
    };

    const handleWebGpuDeviceLost = (reason: string) => {
      if (disposed) {
        return;
      }
      const backend = lastReportedBackendRef.current.toLowerCase();
      if (
        backend === "webgpu" ||
        (backend === "" && settingsRef.current.renderer !== "webgl2")
      ) {
        triggerAutoRecovery(reason);
      }
    };

    const waitUntilContainerVisible = (): Promise<boolean> => {
      if (disposed) {
        return Promise.resolve(false);
      }
      if (evaluateCurrentVisibility().result.visible) {
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => {
        let settled = false;
        let waitRo: WebResizeObserverLike | null = null;
        let waitIo: WebIntersectionObserverLike | null = null;

        const finish = (visible: boolean) => {
          if (settled) {
            return;
          }
          settled = true;
          waitRo?.disconnect();
          waitIo?.disconnect();
          globals.document?.removeEventListener?.("visibilitychange", check);
          globals.removeEventListener?.("focus", check);
          globals.removeEventListener?.("pageshow", check);
          globals.removeEventListener?.("resize", check);
          if (cancelVisibilityWait === cancel) {
            cancelVisibilityWait = null;
          }
          resolve(visible);
        };

        const check = () => {
          if (disposed) {
            finish(false);
            return;
          }
          if (evaluateCurrentVisibility().result.visible) {
            finish(true);
          }
        };

        const cancel = () => {
          finish(false);
        };

        cancelVisibilityWait = cancel;

        if (typeof globals.ResizeObserver === "function") {
          waitRo = new globals.ResizeObserver(check);
          waitRo.observe(container);
        }
        if (typeof globals.IntersectionObserver === "function") {
          waitIo = new globals.IntersectionObserver(check, { threshold: [0] });
          waitIo.observe(container);
        }
        globals.document?.addEventListener?.("visibilitychange", check);
        globals.addEventListener?.("focus", check);
        globals.addEventListener?.("pageshow", check);
        globals.addEventListener?.("resize", check);

        check();
      });
    };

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
      const initialBgHex = ghosttyColorToHex(
        initialTheme.colors.background,
        initialColors.surface0,
      );
      if (container.style) {
        container.style.backgroundColor = initialBgHex;
      }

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
          if (!isContainerRenderable()) {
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
        session: createManagedResttyRuntimeSession(),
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
          paneStyles: {
            paneBackground: initialBgHex,
            splitBackground: initialBgHex,
            inactivePaneOpacity: 1,
            activePaneOpacity: 1,
          },
          paneDom: {
            paneClassName: "pane ghostty-pane xterm",
            canvasClassName: "pane-canvas ghostty-canvas",
            imeInputClassName:
              "pane-ime-input restty-pane-ime-input ghostty-ime-input",
          },
        },
        terminal: {
          renderer: initialSettings.renderer,
          fontSize: initialSettings.fontSize,
          ligatures: initialSettings.ligatures,
          fontHinting: initialSettings.fontHinting,
          fonts: resolvedFonts,
          theme: initialTheme,
          autoResize: false,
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
          if (!disposed && resttyRef.current === restty) {
            safeUpdateSize(true);
          }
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

      activePaneRef = activePane as unknown as ResttyPaneDomLike;
      activePaneLifecycleStateFn = () => activePane.runtime.lifecycle.state();
      enforceFullBleedPaneStyles(container, activePaneRef, initialBgHex);
      attachCanvasContextLostListener(activePaneRef);

      // Register GPU loss listeners before init() so early device loss is caught.
      webGpuDeviceLostListeners.add(handleWebGpuDeviceLost);
      globals.addEventListener?.("error", handleGlobalError);
      webGpuListenersAttached = true;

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

      // Wait until container is visible before calling lifecycle.init() so a
      // tab mounted while hidden under Paseo <RetainedPanel display: none>
      // never initializes a 0x0 WebGPU swapchain.
      const becameVisible = await waitUntilContainerVisible();
      if (!becameVisible || disposed || resttyRef.current !== restty) {
        return;
      }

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

      enforceFullBleedPaneStyles(container, activePaneRef, initialBgHex);
      attachCanvasContextLostListener(activePaneRef);

      container.addEventListener?.("keydown", handleKeyDown, { capture: true });

      const ResizeObserverCtor = globals.ResizeObserver;
      if (typeof ResizeObserverCtor === "function") {
        resizeObserver = new ResizeObserverCtor(() => {
          syncVisibilityAndSize(true);
        });
        resizeObserver.observe(container);
        if (
          activePaneRef?.container &&
          activePaneRef.container !== container
        ) {
          resizeObserver.observe(activePaneRef.container);
        }
      }

      const IntersectionObserverCtor = globals.IntersectionObserver;
      if (typeof IntersectionObserverCtor === "function") {
        intersectionObserver = new IntersectionObserverCtor(
          () => {
            syncVisibilityAndSize(true);
          },
          { threshold: [0] },
        );
        intersectionObserver.observe(container);
      }

      globals.addEventListener?.("resize", handleWindowResize);
      globals.visualViewport?.addEventListener?.("resize", handleWindowResize);
      globals.document?.addEventListener?.(
        "visibilitychange",
        handleVisibilityChange,
      );
      globals.addEventListener?.("focus", handleWindowFocusOrPageShow);
      globals.addEventListener?.("pageshow", handleWindowFocusOrPageShow);
      globals.addEventListener?.("pagehide", handleWindowPageHide);
      windowListenersAttached = true;
      armDprListener();

      try {
        restty.connectPty("");
        syncVisibilityAndSize(false);
        if (!isHiddenOrPaused) {
          safeUpdateSize(true);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        lastReportedBackendRef.current = "none";
        onBackendChangeRef.current?.("none");
        onRendererErrorRef.current?.("none", message);
        return;
      }

      for (const delayMs of POST_MOUNT_SETTLE_DELAYS_MS) {
        scheduleTrackedTimer(delayMs, () => {
          syncVisibilityAndSize(true);
        });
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
      safeUpdateSizeRef.current = () => false;
      cancelVisibilityWait?.();
      cancelVisibilityWait = null;
      clearAllTrackedTimers();
      fontReconcilerRef.current?.cancel();
      fontReconcilerRef.current = null;
      unsubscribeRuntimeEvents?.();
      unsubscribeRuntimeEvents = null;
      detachCanvasContextLostListener();
      detachDprListener();

      if (resizeRafId !== null) {
        globals.cancelAnimationFrame?.(resizeRafId);
        resizeRafId = null;
      }
      if (postResumeHealthRafId !== null) {
        globals.cancelAnimationFrame?.(postResumeHealthRafId);
        postResumeHealthRafId = null;
      }
      resizeObserver?.disconnect();
      resizeObserver = null;
      intersectionObserver?.disconnect();
      intersectionObserver = null;

      if (windowListenersAttached) {
        globals.removeEventListener?.("resize", handleWindowResize);
        globals.visualViewport?.removeEventListener?.(
          "resize",
          handleWindowResize,
        );
        globals.document?.removeEventListener?.(
          "visibilitychange",
          handleVisibilityChange,
        );
        globals.removeEventListener?.("focus", handleWindowFocusOrPageShow);
        globals.removeEventListener?.("pageshow", handleWindowFocusOrPageShow);
        globals.removeEventListener?.("pagehide", handleWindowPageHide);
        windowListenersAttached = false;
      }
      if (webGpuListenersAttached) {
        webGpuDeviceLostListeners.delete(handleWebGpuDeviceLost);
        globals.removeEventListener?.("error", handleGlobalError);
        webGpuListenersAttached = false;
      }

      container.removeEventListener?.("keydown", handleKeyDown, {
        capture: true,
      });

      const activeInstance = resttyRef.current;
      resttyRef.current = null;
      activePaneRef = null;
      activePaneLifecycleStateFn = null;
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
    safeUpdateSizeRef.current(true);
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
    const nextBgHex = ghosttyColorToHex(
      nextTheme.colors.background,
      paseoThemeColors.surface0,
    );
    instance.applyTheme(nextTheme, resolveThemeLabel(settings, themeOverride));
    try {
      instance.setPaneStyleOptions?.({
        paneBackground: nextBgHex,
        splitBackground: nextBgHex,
        inactivePaneOpacity: 1,
        activePaneOpacity: 1,
      });
    } catch {
      // Ignore pane style sync errors during teardown.
    }
    if (containerRef.current?.style) {
      containerRef.current.style.backgroundColor = nextBgHex;
    }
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
