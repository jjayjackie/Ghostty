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
import type { FontKind, GhosttySettings } from "../shared/contracts";
import {
  buildPaseoGhosttyThemeText,
  parseCssColorToRgb,
  type PaseoThemePaletteInput,
} from "../shared/themes";
import {
  encodeTerminalKeyEvent,
  getActiveKittyKeyboardFlags,
  INITIAL_TERMINAL_MODE_STATE,
  isAltGrLayoutComposition,
  isImeCompositionKeyEvent,
  isKittyKeyboardProtocolActive,
  updateTerminalModeState,
  updateTerminalModeStateWithReplies,
  type ModifyOtherKeysLevel,
  type TerminalModeState,
  type VtParserState,
} from "./keyboard-engine";

export {
  encodeTerminalKeyEvent,
  getActiveKittyKeyboardFlags,
  INITIAL_TERMINAL_MODE_STATE,
  isAltGrLayoutComposition,
  isKittyKeyboardProtocolActive,
  updateTerminalModeState,
  updateTerminalModeStateWithReplies,
  type ModifyOtherKeysLevel,
  type TerminalModeState,
  type VtParserState,
};

interface WebTextDecoderLike {
  decode(input?: Uint8Array, options?: { stream?: boolean }): string;
}

interface WebTextDecoderConstructorLike {
  new (label?: string, options?: { fatal?: boolean }): WebTextDecoderLike;
}

interface WebResizeObserverOptionsLike {
  readonly box?: "content-box" | "border-box" | "device-pixel-content-box";
}

interface WebResizeObserverLike {
  observe(target: WebElementLike, options?: WebResizeObserverOptionsLike): void;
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
  visibility?: string;
  flexDirection?: string;
  alignItems?: string;
  justifyContent?: string;
  gap?: string;
  position?: string;
  left?: string;
  top?: string;
  zIndex?: string;
  width?: string;
  height?: string;
  minWidth?: string;
  minHeight?: string;
  flex?: string;
  padding?: string;
  margin?: string;
  borderRadius?: string;
  border?: string;
  boxShadow?: string;
  boxSizing?: string;
  background?: string;
  backgroundColor?: string;
  color?: string;
  fontSize?: string;
  fontFamily?: string;
  fontWeight?: string;
  lineHeight?: string;
  letterSpacing?: string;
  textAlign?: string;
  whiteSpace?: string;
  userSelect?: string;
  cursor?: string;
  opacity?: string;
  outline?: string;
  outlineOffset?: string;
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

interface WebCancelableEventLike {
  preventDefault?(): void;
}

interface WebGpuCanvasContextLike {
  configure?(config: unknown): void;
  getCurrentTexture?(): unknown;
}

interface WebGlCanvasContextLike {
  readonly RGBA?: number;
  readonly RED?: number;
  readonly LUMINANCE?: number;
  readonly ALPHA?: number;
  readonly UNSIGNED_BYTE?: number;
  readonly TEXTURE_2D?: number;
  isContextLost?(): boolean;
  getExtension?(name: string): { loseContext?(): void } | null;
  clear?: (...args: unknown[]) => unknown;
  drawArrays?: (...args: unknown[]) => unknown;
  drawElements?: (...args: unknown[]) => unknown;
  drawArraysInstanced?: (...args: unknown[]) => unknown;
  drawElementsInstanced?: (...args: unknown[]) => unknown;
  bindTexture?: (...args: unknown[]) => unknown;
  texImage2D?: (...args: unknown[]) => unknown;
  texSubImage2D?: (...args: unknown[]) => unknown;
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
  readonly keyCode?: number;
  readonly which?: number;
  readonly isComposing?: boolean;
  readonly repeat?: boolean;
  readonly target?: WebEventTargetLike | null;
  getModifierState?(key: string): boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

export interface WebInputEventLike {
  readonly target?: WebEventTargetLike | null;
  readonly isComposing?: boolean;
  readonly inputType?: string;
  readonly data?: string | null;
  readonly dataTransfer?: WebDataTransferLike | null;
  preventDefault?(): void;
  stopPropagation?(): void;
  stopImmediatePropagation?(): void;
}

export interface WebFileSliceLike {
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface WebFileLike {
  readonly name?: string;
  readonly size?: number;
  readonly type?: string;
  readonly path?: string;
  arrayBuffer?(): Promise<ArrayBuffer>;
  slice?(start?: number, end?: number): WebFileSliceLike;
}

export interface WebDataTransferItemLike {
  readonly kind?: string;
  readonly type?: string;
  getAsFile?(): WebFileLike | null;
}

export interface WebDataTransferLike {
  readonly items?: ArrayLike<WebDataTransferItemLike> | null;
  readonly files?: ArrayLike<WebFileLike> | null;
  readonly types?: ArrayLike<string> | null;
  dropEffect?: string;
  getData?(format: string): string;
}

export interface WebClipboardEventLike {
  readonly clipboardData?: WebDataTransferLike | null;
  readonly target?: WebEventTargetLike | null;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation?(): void;
}

export interface WebDragEventLike {
  readonly dataTransfer?: WebDataTransferLike | null;
  readonly target?: WebEventTargetLike | null;
  preventDefault(): void;
  stopPropagation(): void;
}

export interface ImportedTerminalFile {
  readonly name: string;
  readonly size: number;
  readonly mimeType: string;
  readonly localPath: string | null;
  readonly readSlice: (offset: number, length: number) => Promise<Uint8Array>;
}

export interface TerminalImportPayload {
  readonly files: readonly ImportedTerminalFile[];
  readonly uriPaths: readonly string[];
  readonly bracketedPaste: boolean;
  readonly sessionEpoch?: string;
}

export interface WebMouseEventLike {
  readonly clientX?: number;
  readonly clientY?: number;
  readonly button?: number;
  readonly target?: WebEventTargetLike | null;
  preventDefault(): void;
  stopPropagation(): void;
}

export interface WebBlobLike {
  readonly size?: number;
  readonly type?: string;
  arrayBuffer(): Promise<ArrayBuffer>;
  slice?(start?: number, end?: number): WebFileSliceLike;
}

export interface WebClipboardItemLike {
  readonly types: readonly string[];
  getType(type: string): Promise<WebBlobLike>;
}

export interface WebClipboardLike {
  read?(): Promise<readonly WebClipboardItemLike[]>;
  readText?(): Promise<string>;
}

interface WebImageBitmapLike {
  readonly width: number;
  readonly height: number;
  close?(): void;
}

interface WebCanvas2dContextLike {
  drawImage?(image: unknown, dx: number, dy: number): void;
}

export interface WebElementLike extends WebEventTargetLike {
  readonly parentElement?: WebElementLike | null;
  readonly offsetWidth?: number;
  readonly offsetHeight?: number;
  readonly style?: WebStyleLike;
  textContent?: string | null;
  type?: string;
  getBoundingClientRect?(): WebRectLike;
  querySelector?(selector: string): WebElementLike | null;
  contains?(node: WebEventTargetLike | null | undefined): boolean;
  setAttribute?(name: string, value: string): void;
  appendChild?(child: WebElementLike): WebElementLike;
  remove?(): void;
  focus?(): void;
  addEventListener?(
    type: string,
    listener: (event: unknown) => void,
    options?: boolean | { capture?: boolean },
  ): void;
  removeEventListener?(
    type: string,
    listener: (event: unknown) => void,
    options?: boolean | { capture?: boolean },
  ): void;
}

interface WebCanvasLike extends WebElementLike {
  width?: number;
  height?: number;
  getContext?(contextId: string, options?: unknown): unknown;
  toBlob?(callback: (blob: WebBlobLike | null) => void, type?: string): void;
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
  readonly imeInput?: WebElementLike | null;
  readonly focusTarget?: WebElementLike | null;
}

interface WebGpuLike {
  requestAdapter?(): Promise<unknown>;
}

interface WebNavigatorLike {
  readonly platform?: string;
  readonly userAgent?: string;
  readonly gpu?: WebGpuLike | null;
  readonly clipboard?: WebClipboardLike;
}

interface WebDocumentLike {
  readonly activeElement?: WebEventTargetLike | null;
  readonly body?: WebElementLike | null;
  readonly documentElement?: WebEventTargetLike | null;
  readonly visibilityState?: string;
  createElement?(tagName: string): WebElementLike | null;
  addEventListener?(
    type: string,
    listener: (event?: unknown) => void,
    options?: boolean | { capture?: boolean },
  ): void;
  removeEventListener?(
    type: string,
    listener: (event?: unknown) => void,
    options?: boolean | { capture?: boolean },
  ): void;
}

interface WebStorageLike {
  readonly length?: number;
  key?(index: number): string | null;
  getItem?(key: string): string | null;
  setItem?(key: string, value: string): void;
  removeItem?(key: string): void;
}

interface WebSubtleCryptoLike {
  digest?(algorithm: string, data: Uint8Array): Promise<ArrayBuffer>;
}

interface WebCryptoLike {
  readonly subtle?: WebSubtleCryptoLike;
  getRandomValues?<T extends ArrayBufferView>(array: T): T;
}

interface WebElectronHostLike {
  readonly webUtils?: {
    getPathForFile?(file: WebFileLike): string;
  };
}

interface WebGlobalScope {
  readonly document?: WebDocumentLike;
  readonly navigator?: WebNavigatorLike;
  readonly localStorage?: WebStorageLike;
  readonly crypto?: WebCryptoLike;
  readonly electron?: WebElectronHostLike;
  readonly desktopHost?: WebElectronHostLike;
  readonly devicePixelRatio?: number;
  readonly innerWidth?: number;
  readonly innerHeight?: number;
  readonly visualViewport?: WebVisualViewportLike;
  readonly ResizeObserver?: WebResizeObserverConstructorLike;
  readonly IntersectionObserver?: WebIntersectionObserverConstructorLike;
  readonly TextDecoder?: WebTextDecoderConstructorLike;
  readonly Blob?: new (
    parts: readonly Uint8Array[],
    options?: { readonly type?: string },
  ) => WebBlobLike;
  readonly createImageBitmap?: (
    image: WebBlobLike,
  ) => Promise<WebImageBitmapLike>;
  readonly getComputedStyle?: (
    element: WebElementLike,
  ) => { readonly display?: string; readonly visibility?: string } | null;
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
  readonly id?: string;
  readonly revision?: string;
  readonly kind?: FontKind;
  readonly weight?: number | null;
  readonly metrics?: FontMetricsLike;
}

export interface AppliedFontRef {
  readonly id?: string;
  readonly revision?: string;
  readonly name: string;
  readonly kind?: FontKind;
}

export interface RejectedFontRef extends AppliedFontRef {
  readonly reason: string;
}

export interface AppliedFontsReport {
  readonly fontReloadKey: string;
  readonly fonts: readonly LocalFontBuffer[];
  readonly accepted: readonly AppliedFontRef[];
  readonly rejected: readonly RejectedFontRef[];
  readonly ok: boolean;
  readonly error?: string | null;
}

export type LoadFontsResult =
  | readonly LocalFontBuffer[]
  | { readonly status: "loaded"; readonly buffers: readonly LocalFontBuffer[] }
  | { readonly status: "cancelled" };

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
  isBracketedPasteEnabled(): boolean;
  isVisible(): boolean;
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
  readonly hasObservedNonZeroSize?: boolean;
  readonly fontSize?: number;
}

export type ContainerVisibilityResult =
  | { readonly visible: true; readonly reason: "visible" }
  | {
      readonly visible: false;
      readonly reason: "document-hidden" | "display-none" | "collapsed";
    };

export type GhosttyFontHintTarget = "auto" | "light" | "normal";

export interface TerminalContextMenuLabels {
  readonly copy: string;
  readonly paste: string;
  readonly find: string;
  readonly clear: string;
}

const DEFAULT_CONTEXT_MENU_LABELS: TerminalContextMenuLabels = {
  copy: "Copy",
  paste: "Paste",
  find: "Find",
  clear: "Clear",
};

export interface GhosttyWebTerminalCanvasProps {
  readonly autoFocus?: boolean;
  readonly sessionEpoch?: string;
  readonly settings: GhosttySettings;
  readonly paseoThemeColors: PaseoThemePaletteInput;
  readonly themeOverride?: string | null;
  readonly fontReloadKey: string;
  readonly contextMenuLabels?: TerminalContextMenuLabels;
  readonly loadFonts: () => Promise<LoadFontsResult>;
  readonly onConnect: (info: TerminalConnectInfo) => void;
  readonly onSendInput: (data: string, meta?: TerminalInputMeta) => boolean;
  readonly onResize: (cols: number, rows: number) => void;
  readonly onDisconnect?: () => void;
  readonly onBackendChange?: (backend: string) => void;
  readonly onRendererReady?: (backend: string) => void;
  readonly onRendererError?: (backend: string, message?: string) => void;
  readonly onRendererContextLost?: (reason: string) => boolean | void;
  readonly onSurfaceWidthChange?: (width: number) => void;
  readonly onFontWarning?: (missing: boolean) => void;
  readonly onFontsLoadingChange?: (loading: boolean) => void;
  readonly onFontsApplied?: (report: AppliedFontsReport) => void;
  readonly onFontsDisposed?: (fonts: readonly LocalFontBuffer[]) => void;
  readonly onRendererFontsChange?: (
    nextFonts: readonly LocalFontBuffer[],
    prevFonts: readonly LocalFontBuffer[],
  ) => void;
  readonly onFontScaleOverridesChange?: (effectiveCjkScale: number) => void;
  readonly onImportFiles?: (payload: TerminalImportPayload) => void;
  readonly onDragActiveChange?: (active: boolean) => void;
}

export interface PasteFallbackToken {
  consumed: boolean;
}

export interface PasteGestureRecord {
  committed: boolean;
  cancelledBySwitch?: boolean;
  committedKind?: "files" | "text" | null;
  committedText?: string | null;
  committedFileFingerprints?: readonly string[] | null;
  committedFingerprintsPromise?: Promise<string[] | null> | null;
  timerId: ReturnType<typeof setTimeout> | null;
  expiresAt: number;
  readonly originSessionEpoch: string;
}

export const MAX_PENDING_OUTPUT_BYTES = 512 * 1024;
export const MIN_RENDERABLE_CONTAINER_PX = 16;
export const VT_FULL_RESET_SEQUENCE =
  "\x1bc\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l";

const DIV_ELEMENT_TAG: string = "div";
const POST_MOUNT_SETTLE_DELAYS_MS: readonly number[] = [0, 50, 150, 400, 1000];
const RESUME_SETTLE_DELAYS_MS: readonly number[] = [50, 150];
const WAKE_DRIFT_POLL_MS = 5_000;
const WAKE_DRIFT_THRESHOLD_MS = 15_000;
const FRAME_WATCHDOG_RAF_STEPS = 3;
const FRAME_WATCHDOG_FALLBACK_MS = 350;
const RECOVERABLE_GPU_INIT_ERROR_RE =
  /device.*lost|context.*lost|surface|swapchain|getcurrenttexture|invalidstate|gpu.*lost/i;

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

let cachedWebGl2Support: boolean | null = null;
let cachedWebGpuAdapterSupported: boolean | null = null;
let webGpuAdapterProbePromise: Promise<boolean> | null = null;
let rendererBackendFailureReason: string | null = null;
let lastNotifiedGpuSupport: boolean | null = null;
const gpuSupportListeners = new Set<(supported: boolean) => void>();

function notifyGpuSupportListeners(supported: boolean): void {
  if (lastNotifiedGpuSupport === supported) {
    return;
  }
  lastNotifiedGpuSupport = supported;
  for (const listener of [...gpuSupportListeners]) {
    try {
      listener(supported);
    } catch {
      // Isolate subscriber errors.
    }
  }
}

export function resetGpuSupportProbeCache(): void {
  cachedWebGl2Support = null;
  cachedWebGpuAdapterSupported = null;
  webGpuAdapterProbePromise = null;
  rendererBackendFailureReason = null;
  lastNotifiedGpuSupport = null;
}

/**
 * R3-M4 & Issue 1: Synchronously probes whether a real WebGL2 canvas context
 * can be acquired (and immediately releases the temporary probe context via
 * `WEBGL_lose_context`). Only caches `true` so a transient cold-start ANGLE /
 * Electron GPU probe failure never locks `gpuSupported` to `false` forever.
 */
export function probeWebGl2Support(): boolean {
  if (!isWebHost()) {
    return false;
  }
  if (cachedWebGl2Support === true) {
    return true;
  }
  const globals = getWebGlobals();
  let supported = false;
  try {
    const canvas = globals.document?.createElement?.("canvas") as
      | WebCanvasLike
      | null
      | undefined;
    const gl2 = canvas?.getContext?.("webgl2") as
      | WebGlCanvasContextLike
      | null
      | undefined;
    if (gl2) {
      supported = true;
      try {
        gl2.getExtension?.("WEBGL_lose_context")?.loseContext?.();
      } catch {
        // Ignore WEBGL_lose_context cleanup errors.
      }
    }
  } catch {
    supported = false;
  }
  if (supported) {
    cachedWebGl2Support = true;
  }
  return supported;
}

/**
 * R2-M2 & R3-M4: Verifies real browser GPU capability before advertising
 * desktop Ghostty takeover eligibility to the daemon. Never blindly returns
 * `true` merely because `"gpu" in navigator`; returns `true` only when a real
 * WebGL2 context succeeded or a prior async `navigator.gpu.requestAdapter()`
 * confirmed a non-null adapter, AND no runtime backend failure has revoked it.
 */
export function probeWebGpuOrWebGl2Support(): boolean {
  if (!isWebHost()) {
    return false;
  }
  if (rendererBackendFailureReason !== null) {
    return false;
  }
  if (cachedWebGpuAdapterSupported === true) {
    return true;
  }
  return probeWebGl2Support();
}

/**
 * R3-M4: Asynchronously verifies `navigator.gpu.requestAdapter()` once per
 * host lifecycle and notifies `subscribeGpuSupportChange` listeners when
 * effective GPU eligibility changes.
 */
export async function probeWebGpuAdapterAsync(): Promise<boolean> {
  if (!isWebHost() || rendererBackendFailureReason !== null) {
    return false;
  }
  if (cachedWebGpuAdapterSupported !== null) {
    return cachedWebGpuAdapterSupported;
  }
  if (webGpuAdapterProbePromise !== null) {
    return webGpuAdapterProbePromise;
  }
  const gpu = getWebGlobals().navigator?.gpu;
  if (!gpu || typeof gpu.requestAdapter !== "function") {
    cachedWebGpuAdapterSupported = false;
    return false;
  }
  const probe = (async (): Promise<boolean> => {
    let ok = false;
    try {
      const adapter = await gpu.requestAdapter!();
      ok = adapter !== null && adapter !== undefined;
    } catch {
      ok = false;
    }
    cachedWebGpuAdapterSupported = ok;
    webGpuAdapterProbePromise = null;
    notifyGpuSupportListeners(probeWebGpuOrWebGl2Support());
    return ok;
  })();
  webGpuAdapterProbePromise = probe;
  return probe;
}

/**
 * R3-M4: Revokes advertised desktop GPU takeover eligibility when runtime GPU
 * initialization fails or exhausts context-loss recovery.
 */
export function reportRendererBackendFailure(reason: string): void {
  const normalized = reason.trim() || "renderer-backend-failed";
  const wasFailed = rendererBackendFailureReason !== null;
  rendererBackendFailureReason = normalized;
  if (!wasFailed) {
    notifyGpuSupportListeners(false);
  }
}

/**
 * R3-M4: Restores advertised GPU takeover eligibility once a live renderer
 * reports ready again (e.g. after manual Reload GPU recovery).
 */
export function clearRendererBackendFailure(): void {
  if (rendererBackendFailureReason === null) {
    return;
  }
  rendererBackendFailureReason = null;
  notifyGpuSupportListeners(probeWebGpuOrWebGl2Support());
}

export function subscribeGpuSupportChange(
  listener: (supported: boolean) => void,
): () => void {
  gpuSupportListeners.add(listener);
  return () => {
    gpuSupportListeners.delete(listener);
  };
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
 * M2: Minimum grid-capable container size (at least 10 columns x 4 rows) for a
 * given fontSize so undersized panes (e.g. 16x16) never pass the startup gate
 * or force a collapsed PTY grid.
 */
export function computeMinRenderableSize(fontSize: number): {
  readonly minWidth: number;
  readonly minHeight: number;
} {
  const safeFontSize =
    typeof fontSize === "number" && Number.isFinite(fontSize) && fontSize > 0
      ? fontSize
      : 14;
  return {
    minWidth: Math.max(80, Math.ceil(safeFontSize * 0.55 * 10)),
    minHeight: Math.max(48, Math.ceil(safeFontSize * 1.15 * 4)),
  };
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
  const { minWidth, minHeight } = computeMinRenderableSize(
    snapshot.fontSize ?? 14,
  );
  if (
    !Number.isFinite(snapshot.rectWidth) ||
    !Number.isFinite(snapshot.rectHeight) ||
    snapshot.rectWidth < minWidth ||
    snapshot.rectHeight < minHeight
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

/**
 * R4-M11: Checks real DOM visibility of a terminal container (`rect.width > 0 &&
 * rect.height > 0`, no ancestor with `display: none` or `visibility: hidden` /
 * `collapse`, and document not hidden).
 */
export function isContainerVisible(
  container: WebElementLike | null | undefined,
): boolean {
  if (!container) {
    return false;
  }
  const globals = getWebGlobals();
  if (globals.document?.visibilityState === "hidden") {
    return false;
  }
  let node: WebElementLike | null | undefined = container;
  while (node) {
    const inlineDisplay = node.style?.display?.trim().toLowerCase();
    const inlineVis = node.style?.visibility?.trim().toLowerCase();
    if (
      inlineDisplay === "none" ||
      inlineVis === "hidden" ||
      inlineVis === "collapse"
    ) {
      return false;
    }
    if (typeof globals.getComputedStyle === "function") {
      try {
        const cs = globals.getComputedStyle(node);
        const computedDisplay = cs?.display?.trim().toLowerCase();
        const computedVis = cs?.visibility?.trim().toLowerCase();
        if (
          computedDisplay === "none" ||
          computedVis === "hidden" ||
          computedVis === "collapse"
        ) {
          return false;
        }
      } catch {
        // Ignore computed style errors on detached or mock nodes.
      }
    }
    node = node.parentElement;
  }
  const rect = readElementRect(container);
  return rect.width > 0 && rect.height > 0;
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

/**
 * Issue 4: Selects the sharpest FreeType/text-shaper hinting target for the
 * active display DPR — `"normal"` on 1x/1.25x/1.5x non-Retina/Windows displays
 * (maximizing stem alignment) and `"light"` on >= 1.75x Retina/HiDPI displays.
 */
export function resolveFontHintTarget(dpr: number): "normal" | "light" {
  const safeDpr =
    typeof dpr === "number" && Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  return safeDpr < 1.75 ? "normal" : "light";
}

function isDarkThemeBgHex(themeBgHex: string): boolean {
  const rgb = parseCssColorToRgb(themeBgHex);
  if (!rgb) {
    return true;
  }
  const luminance = (0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b) / 255;
  return luminance < 0.5;
}

/**
 * Selects WebGPU `alphaBlending` for crisp CoreText/Ghostty glyph stroke weight:
 * - Dark themes (`luminance < 0.5`): `"linear"` avoids WebGPU's sRGB swapchain
 *   over-thinning light-on-dark strokes.
 * - Light themes (`luminance >= 0.5`): `"linear-corrected"` keeps dark-on-light
 *   strokes balanced without bloating.
 */
export function resolveAlphaBlending(
  themeBgHex: string,
): "linear" | "linear-corrected" {
  return isDarkThemeBgHex(themeBgHex) ? "linear" : "linear-corrected";
}

/**
 * Builds a 256-entry perceptual stem-darkening contrast LUT:
 * `lut[a] = round(255 * (a / 255)^gamma)` with exact endpoints `lut[0] = 0` and
 * `lut[255] = 255`. With `gamma < 1`, midtone coverage values are boosted cleanly
 * to compensate for grayscale alpha thinning on dark terminal backgrounds.
 */
export function buildGlyphContrastLut(gamma: number): Uint8Array {
  const safeGamma =
    typeof gamma === "number" && Number.isFinite(gamma) && gamma > 0
      ? Math.max(0.25, Math.min(2.5, gamma))
      : 1.0;
  const lut = new Uint8Array(256);
  lut[0] = 0;
  lut[255] = 255;
  for (let a = 1; a < 255; a += 1) {
    lut[a] = Math.max(
      0,
      Math.min(255, Math.round(255 * Math.pow(a / 255, safeGamma))),
    );
  }
  return lut;
}

/**
 * Pure immutable single-channel LUT application (`out[i] = lut[src[i]]`).
 */
export function applyGlyphContrastLut(
  src: Uint8Array,
  lut: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(src.byteLength);
  for (let i = 0; i < src.byteLength; i += 1) {
    out[i] = lut[src[i]!]!;
  }
  return out;
}

/**
 * Identifies `restty@0.3.0` / `text-shaper@0.1.28` monochrome glyph atlases
 * uploaded as `RGBA` (`atlasToRGBA` writes `R = G = B = 255, A = coverage` for
 * every active pixel `(row < height, col < width)`). Rejects color emoji and
 * Kitty graphics images on the very first non-white RGB pixel (< 1 us) while
 * respecting WebGPU's 256-byte `bytesPerRow` alignment padding.
 */
export function isMonoGlyphMaskRgba(
  bytes: Uint8Array,
  width: number,
  height: number,
  bytesPerRow: number = width * 4,
  byteOffset: number = 0,
): boolean {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(bytesPerRow) ||
    !Number.isFinite(byteOffset)
  ) {
    return false;
  }
  const w = Math.floor(width);
  const h = Math.floor(height);
  const stride = Math.floor(bytesPerRow);
  const base = Math.floor(byteOffset);
  if (w <= 0 || h <= 0 || stride < w * 4 || base < 0) {
    return false;
  }
  const requiredEnd = base + (h - 1) * stride + w * 4;
  if (requiredEnd > bytes.byteLength) {
    return false;
  }
  let hasIntermediateAlpha = false;
  for (let row = 0; row < h; row += 1) {
    const rowStart = base + row * stride;
    for (let col = 0; col < w; col += 1) {
      const idx = rowStart + col * 4;
      if (
        bytes[idx] !== 255 ||
        bytes[idx + 1] !== 255 ||
        bytes[idx + 2] !== 255
      ) {
        return false;
      }
      const alpha = bytes[idx + 3]!;
      if (alpha > 0 && alpha < 255) {
        hasIntermediateAlpha = true;
      }
    }
  }
  return hasIntermediateAlpha;
}

/**
 * Copies `src` and applies `lut` strictly to the alpha channel of a monochrome
 * RGBA glyph mask atlas (`R=G=B=255`), returning `null` untouched for color
 * emoji, Kitty graphics, or solid/empty textures.
 */
export function applyGlyphContrastLutToRgbaMask(
  src: Uint8Array,
  lut: Uint8Array,
  width: number,
  height: number,
  bytesPerRow: number = width * 4,
  byteOffset: number = 0,
): Uint8Array | null {
  if (!isMonoGlyphMaskRgba(src, width, height, bytesPerRow, byteOffset)) {
    return null;
  }
  const w = Math.floor(width);
  const h = Math.floor(height);
  const stride = Math.floor(bytesPerRow);
  const base = Math.floor(byteOffset);
  const out = src.slice();
  for (let row = 0; row < h; row += 1) {
    const rowStart = base + row * stride;
    for (let col = 0; col < w; col += 1) {
      const aIdx = rowStart + col * 4 + 3;
      out[aIdx] = lut[src[aIdx]!]!;
    }
  }
  return out;
}

const WEBGL2_DARK_GLYPH_LUT = buildGlyphContrastLut(0.78);
const WEBGL2_LIGHT_GLYPH_LUT = buildGlyphContrastLut(0.94);
const WEBGPU_DARK_GLYPH_LUT = buildGlyphContrastLut(0.84);
const WEBGPU_LIGHT_GLYPH_LUT = buildGlyphContrastLut(0.95);

const contrastWrappedWebGlContexts = new WeakMap<object, () => boolean>();
const contrastWrappedWebGpuDevices = new WeakMap<object, () => boolean>();

const GL_UNSIGNED_BYTE_FALLBACK = 0x1401;
const GL_ALPHA_FALLBACK = 0x1906;
const GL_RED_FALLBACK = 0x1903;
const GL_RGBA_FALLBACK = 0x1908;
const GL_LUMINANCE_FALLBACK = 0x1909;
const GL_TEXTURE_2D_FALLBACK = 0x0de1;

/**
 * R6-M15: Exact renderer-originated tag attached by `patch-restty-types.mjs`
 * exclusively to monochrome glyph-atlas RGBA `Uint8Array` buffers (`!colorGlyphs`),
 * guaranteeing 0% false positives on 512x512+ white translucent Kitty graphics!
 */
export const MONO_GLYPH_ATLAS_BYTES_SYMBOL = Symbol.for(
  "ghostty.monoGlyphAtlasBytes",
);

export function isTaggedMonoGlyphAtlasBytes(data: unknown): boolean {
  return (
    data instanceof Uint8Array &&
    (data as unknown as Readonly<Record<symbol, unknown>>)[
      MONO_GLYPH_ATLAS_BYTES_SYMBOL
    ] === true
  );
}

function isPowerOfTwoInt(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

/**
 * R4-M17 / R5-M14: Returns true ONLY for power-of-two texture dimensions
 * `>= 512x512` matching `restty`'s glyph atlas allocation (`DEFAULT_ATLAS_SIZE`
 * 2048, min 512), ensuring regular 256x256 white-translucent Kitty graphics and
 * small/non-PoT textures are NEVER altered by the monochrome glyph contrast LUT.
 */
export function isGlyphAtlasTextureDimensions(
  width: number,
  height: number,
): boolean {
  return (
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width >= 512 &&
    height >= 512 &&
    isPowerOfTwoInt(width) &&
    isPowerOfTwoInt(height)
  );
}

/**
 * R6-M15: Instruments a WebGL2/WebGL context's `bindTexture`, `texImage2D`, and
 * `texSubImage2D` once (idempotent via `WeakMap`) to apply perceptual
 * stem-darkening contrast EXCLUSIVELY to renderer-tagged monochrome glyph atlas
 * buffers (`Symbol.for("ghostty.monoGlyphAtlasBytes") === true`) — guaranteeing
 * 0% false positives on color emoji and 512x512+ white translucent Kitty graphics!
 */
export function instrumentWebGl2GlyphContrast(
  gl: WebGlCanvasContextLike | null | undefined,
  getIsDarkTheme: () => boolean,
): boolean {
  if (!gl || typeof gl !== "object") {
    return false;
  }
  const alreadyWrapped = contrastWrappedWebGlContexts.has(gl);
  contrastWrappedWebGlContexts.set(gl, getIsDarkTheme);
  if (alreadyWrapped) {
    return true;
  }

  let boundTexture2D: object | null = null;
  const origBindTexture = gl.bindTexture;
  if (typeof origBindTexture === "function") {
    try {
      gl.bindTexture = function wrappedBindTexture(
        this: unknown,
        ...args: unknown[]
      ): unknown {
        const target = args[0];
        const texture = args[1];
        const tex2d = gl.TEXTURE_2D ?? GL_TEXTURE_2D_FALLBACK;
        if (target === tex2d) {
          boundTexture2D =
            texture && typeof texture === "object" ? texture : null;
        }
        return origBindTexture.apply(this, args);
      };
    } catch {
      // Ignore non-writable bindTexture properties.
    }
  }

  const wrapUpload = (methodName: "texImage2D" | "texSubImage2D"): boolean => {
    const origFn = gl[methodName];
    if (typeof origFn !== "function") {
      return false;
    }
    const isSub = methodName === "texSubImage2D";
    try {
      gl[methodName] = function wrappedGlyphTexUpload(
        this: unknown,
        ...args: unknown[]
      ): unknown {
        // texImage2D(target, level, internalformat, width, height, border, format, type, pixels[, srcOffset])
        // texSubImage2D(target, level, xoffset, yoffset, width, height, format, type, pixels[, srcOffset])
        if (args.length >= 9) {
          const width = args[isSub ? 4 : 3];
          const height = args[isSub ? 5 : 4];
          const format = args[6];
          const type = args[7];
          const pixels = args[8];
          const unsignedByte = gl.UNSIGNED_BYTE ?? GL_UNSIGNED_BYTE_FALLBACK;
          if (
            typeof width === "number" &&
            typeof height === "number" &&
            width > 0 &&
            height > 0 &&
            type === unsignedByte &&
            pixels instanceof Uint8Array &&
            isTaggedMonoGlyphAtlasBytes(pixels)
          ) {
            void boundTexture2D;
            const isDark =
              contrastWrappedWebGlContexts.get(gl)?.() ?? true;
            const lut = isDark
              ? WEBGL2_DARK_GLYPH_LUT
              : WEBGL2_LIGHT_GLYPH_LUT;
            const rgbaFmt = gl.RGBA ?? GL_RGBA_FALLBACK;
            const redFmt = gl.RED ?? GL_RED_FALLBACK;
            const lumFmt = gl.LUMINANCE ?? GL_LUMINANCE_FALLBACK;
            const alphaFmt = gl.ALPHA ?? GL_ALPHA_FALLBACK;

            if (format === rgbaFmt) {
              const byteOffset =
                typeof args[9] === "number" && Number.isFinite(args[9])
                  ? Math.max(0, Math.floor(args[9]))
                  : 0;
              const transformed = applyGlyphContrastLutToRgbaMask(
                pixels,
                lut,
                width,
                height,
                width * 4,
                byteOffset,
              );
              if (transformed) {
                const nextArgs = [...args];
                nextArgs[8] = transformed;
                return origFn.apply(this, nextArgs);
              }
            } else if (
              format === redFmt ||
              format === lumFmt ||
              format === alphaFmt
            ) {
              const transformed = applyGlyphContrastLut(pixels, lut);
              const nextArgs = [...args];
              nextArgs[8] = transformed;
              return origFn.apply(this, nextArgs);
            }
          }
        }
        return origFn.apply(this, args);
      };
      return true;
    } catch {
      return false;
    }
  };

  const wrappedMain = wrapUpload("texImage2D");
  const wrappedSub = wrapUpload("texSubImage2D");
  return wrappedMain || wrappedSub;
}

function readWriteTextureExtent(size: unknown): {
  readonly width: number;
  readonly height: number;
} | null {
  if (Array.isArray(size)) {
    const w = typeof size[0] === "number" ? size[0] : 0;
    const h = typeof size[1] === "number" ? size[1] : 1;
    return w > 0 && h > 0 ? { width: Math.floor(w), height: Math.floor(h) } : null;
  }
  if (size && typeof size === "object") {
    const obj = size as { readonly width?: unknown; readonly height?: unknown };
    const w = typeof obj.width === "number" ? obj.width : 0;
    const h = typeof obj.height === "number" ? obj.height : 1;
    return w > 0 && h > 0 ? { width: Math.floor(w), height: Math.floor(h) } : null;
  }
  return null;
}

function toUint8View(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  return null;
}

interface WebGpuTextureGlyphMeta {
  readonly format: string;
  readonly getIsDarkTheme: () => boolean;
}

/**
 * R4-M17 / R6-M15: Instruments a WebGPU `GPUDevice` (`createTexture` +
 * `queue.writeTexture`) once (idempotent via `WeakMap`) so:
 * - Stem-darkening contrast applies EXCLUSIVELY to renderer-tagged monochrome
 *   glyph atlas buffers (`Symbol.for("ghostty.monoGlyphAtlasBytes") === true`),
 *   guaranteeing 0% false positives on color emoji and 512x512+ white
 *   translucent Kitty graphics.
 * - Each created texture binds the active pane's LUT policy at `createTexture` time
 *   so another pane mounting later on the shared `GPUDevice` never clobbers
 *   already-created textures.
 */
export function instrumentWebGpuDeviceGlyphContrast(
  device: WebGpuDeviceLike | null | undefined,
  getIsDarkTheme: () => boolean,
): boolean {
  if (!device || typeof device !== "object") {
    return false;
  }
  const alreadyWrapped = contrastWrappedWebGpuDevices.has(device);
  contrastWrappedWebGpuDevices.set(device, getIsDarkTheme);
  if (alreadyWrapped) {
    return true;
  }

  const textureMeta = new WeakMap<object, WebGpuTextureGlyphMeta>();

  const origCreateTexture = device.createTexture;
  if (typeof origCreateTexture === "function") {
    try {
      device.createTexture = function wrappedCreateTexture(
        this: unknown,
        descriptor: { readonly format?: string; readonly size?: unknown },
      ): unknown {
        const tex = origCreateTexture.call(this, descriptor);
        if (tex && typeof tex === "object") {
          const fmt =
            typeof descriptor?.format === "string"
              ? descriptor.format.trim().toLowerCase()
              : "";
          const boundPolicy =
            contrastWrappedWebGpuDevices.get(device) ?? (() => true);
          textureMeta.set(tex, {
            format: fmt,
            getIsDarkTheme: boundPolicy,
          });
        }
        return tex;
      };
    } catch {
      // Ignore non-writable createTexture properties.
    }
  }

  const queue = device.queue;
  const origWriteTexture = queue?.writeTexture;
  if (!queue || typeof origWriteTexture !== "function") {
    return false;
  }

  try {
    queue.writeTexture = function wrappedWriteTexture(
      this: unknown,
      destination: { readonly texture?: unknown },
      data: unknown,
      dataLayout: {
        readonly offset?: number;
        readonly bytesPerRow?: number;
        readonly rowsPerImage?: number;
      },
      size: unknown,
    ): void {
      const srcBytes = toUint8View(data);
      const extent = readWriteTextureExtent(size);
      const texObj =
        destination?.texture && typeof destination.texture === "object"
          ? destination.texture
          : null;
      if (srcBytes && extent && isTaggedMonoGlyphAtlasBytes(data)) {
        const meta = texObj ? textureMeta.get(texObj) : undefined;
        const isDark = meta
          ? meta.getIsDarkTheme()
          : (contrastWrappedWebGpuDevices.get(device)?.() ?? true);
        const lut = isDark ? WEBGPU_DARK_GLYPH_LUT : WEBGPU_LIGHT_GLYPH_LUT;
        const offset =
          typeof dataLayout?.offset === "number" &&
          Number.isFinite(dataLayout.offset)
            ? Math.max(0, Math.floor(dataLayout.offset))
            : 0;
        const trackedFmt = meta?.format || undefined;

        if (trackedFmt === "r8unorm") {
          const stride =
            typeof dataLayout?.bytesPerRow === "number" &&
            Number.isFinite(dataLayout.bytesPerRow) &&
            dataLayout.bytesPerRow >= extent.width
              ? Math.floor(dataLayout.bytesPerRow)
              : extent.width;
          const out = srcBytes.slice();
          for (let row = 0; row < extent.height; row += 1) {
            const rowStart = offset + row * stride;
            for (let col = 0; col < extent.width; col += 1) {
              const idx = rowStart + col;
              if (idx < out.byteLength) {
                out[idx] = lut[srcBytes[idx]!]!;
              }
            }
          }
          origWriteTexture.call(this, destination, out, dataLayout, size);
          return;
        }

        if (
          trackedFmt === undefined ||
          trackedFmt === "rgba8unorm" ||
          trackedFmt === "rgba8unorm-srgb"
        ) {
          const stride =
            typeof dataLayout?.bytesPerRow === "number" &&
            Number.isFinite(dataLayout.bytesPerRow) &&
            dataLayout.bytesPerRow >= extent.width * 4
              ? Math.floor(dataLayout.bytesPerRow)
              : extent.width * 4;
          const transformed = applyGlyphContrastLutToRgbaMask(
            srcBytes,
            lut,
            extent.width,
            extent.height,
            stride,
            offset,
          );
          if (transformed) {
            origWriteTexture.call(
              this,
              destination,
              transformed,
              dataLayout,
              size,
            );
            return;
          }
        }
      }
      origWriteTexture.call(this, destination, data, dataLayout, size);
    };
    return true;
  } catch {
    return false;
  }
}

/**
 * Issue 4: Computes exact 1:1 physical-pixel CSS dimensions (`canvas.width / dpr`
 * and `canvas.height / dpr`) to prevent Chromium compositor bilinear stretching
 * on fractional-DPR displays (e.g. Windows 125%/150%) or odd pixel widths.
 * When `rectWidth`/`rectHeight` are supplied, snaps ONLY when the canvas backing
 * store actually corresponds to that container rect (within <= 2 physical px) so
 * an uninitialized 300x150 default canvas never collapses the surface.
 */
export function computeSnappedCanvasCssSize(
  backingWidth: number,
  backingHeight: number,
  dpr: number,
  rectWidth?: number,
  rectHeight?: number,
): { readonly widthPx: string; readonly heightPx: string } | null {
  if (
    typeof backingWidth !== "number" ||
    typeof backingHeight !== "number" ||
    typeof dpr !== "number" ||
    !Number.isFinite(backingWidth) ||
    !Number.isFinite(backingHeight) ||
    !Number.isFinite(dpr) ||
    backingWidth <= 0 ||
    backingHeight <= 0 ||
    dpr <= 0
  ) {
    return null;
  }
  if (
    typeof rectWidth === "number" &&
    typeof rectHeight === "number" &&
    Number.isFinite(rectWidth) &&
    Number.isFinite(rectHeight) &&
    rectWidth > 0 &&
    rectHeight > 0
  ) {
    if (
      Math.abs(backingWidth - rectWidth * dpr) > 2 ||
      Math.abs(backingHeight - rectHeight * dpr) > 2
    ) {
      return null;
    }
  }
  return {
    widthPx: `${backingWidth / dpr}px`,
    heightPx: `${backingHeight / dpr}px`,
  };
}

function snapPaneCanvasToPhysicalPixels(
  container: WebElementLike | null,
  pane: ResttyPaneDomLike | null | undefined,
  dpr: number,
  rect?: WebRectLike,
): void {
  const canvas = resolvePaneCanvas(pane);
  if (!canvas?.style) {
    return;
  }
  const effectiveRect = rect ?? readElementRect(container);
  const snapped = computeSnappedCanvasCssSize(
    canvas.width ?? 0,
    canvas.height ?? 0,
    dpr,
    effectiveRect.width,
    effectiveRect.height,
  );
  if (snapped) {
    canvas.style.width = snapped.widthPx;
    canvas.style.height = snapped.heightPx;
  } else {
    canvas.style.width = "100%";
    canvas.style.height = "100%";
  }
  canvas.style.display = "block";
}

function enforceFullBleedPaneStyles(
  container: WebElementLike | null,
  pane: ResttyPaneDomLike | null | undefined,
  bgHex?: string,
  options?: {
    readonly snapToDpr?: number;
    readonly rect?: WebRectLike;
  },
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
    if (bgHex) {
      paneContainer.style.backgroundColor = bgHex;
    }
  }
  if (options?.snapToDpr !== undefined) {
    snapPaneCanvasToPhysicalPixels(
      container,
      pane,
      options.snapToDpr,
      options.rect,
    );
    return;
  }
  const canvas = resolvePaneCanvas(pane);
  if (canvas?.style) {
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.display = "block";
  }
}

interface WebGpuQueueLike {
  writeTexture?: (
    destination: { readonly texture?: unknown },
    data: unknown,
    dataLayout: {
      readonly offset?: number;
      readonly bytesPerRow?: number;
      readonly rowsPerImage?: number;
    },
    size: unknown,
  ) => void;
}

export interface WebGpuDeviceLike {
  readonly lost?: Promise<{
    readonly reason?: string;
    readonly message?: string;
  }>;
  createTexture?: (descriptor: {
    readonly format?: string;
    readonly size?: unknown;
  }) => unknown;
  readonly queue?: WebGpuQueueLike;
}

interface WebGpuCoreLike {
  readonly device?: WebGpuDeviceLike;
}

const MAX_TRACKED_LOST_CORE_GENERATIONS = 64;

let nextManagedCoreGeneration = 1;
let activeCoreGeneration = 0;
let managedWebGpuSession: ResttyRuntimeSession | null = null;
let managedWebGpuCorePromise: ReturnType<
  ResttyRuntimeSession["getWebGPUCore"]
> | null = null;
const lostCoreGenerations = new Map<number, string>();
const webGpuGenerationListeners = new Map<
  number,
  Set<(reason: string) => void>
>();

/**
 * Invalidates the cached WebGPU runtime session so the next remounted `Restty`
 * instance acquires a fresh `GPUDevice` rather than reusing a lost singleton.
 * When `expectedGeneration` is supplied, invalidation applies strictly to that
 * generation so healthy sibling panes on a newer core are never disturbed.
 */
export function invalidateManagedWebGpuSession(
  expectedGeneration?: number,
): void {
  if (
    expectedGeneration !== undefined &&
    activeCoreGeneration !== expectedGeneration
  ) {
    return;
  }
  managedWebGpuSession = null;
  managedWebGpuCorePromise = null;
  activeCoreGeneration = 0;
}

function recordLostCoreGeneration(generation: number, reason: string): void {
  lostCoreGenerations.set(generation, reason);
  if (lostCoreGenerations.size > MAX_TRACKED_LOST_CORE_GENERATIONS) {
    const oldest = lostCoreGenerations.keys().next().value;
    if (oldest !== undefined) {
      lostCoreGenerations.delete(oldest);
    }
  }
}

function notifyWebGpuGenerationLost(generation: number, reason: string): void {
  recordLostCoreGeneration(generation, reason);
  const listeners = webGpuGenerationListeners.get(generation);
  webGpuGenerationListeners.delete(generation);
  if (!listeners) {
    return;
  }
  for (const listener of [...listeners]) {
    try {
      listener(reason);
    } catch {
      // Isolate per-pane recovery listeners.
    }
  }
}

interface PaneManagedRuntimeSessionController {
  readonly session: ResttyRuntimeSession;
  getAcquiredCoreGeneration(): number | null;
  activatePaneGlyphPolicy(): void;
  dispose(): void;
}

function createPaneManagedResttyRuntimeSession(options: {
  readonly onAcquireCoreGeneration: (generation: number) => void;
  readonly onCoreGenerationLost: (generation: number, reason: string) => void;
  readonly getIsDarkTheme?: () => boolean;
}): PaneManagedRuntimeSessionController {
  const shared = getDefaultResttyRuntimeSession();
  const sharedGetFontResourceStore = shared.getFontResourceStore;
  const sharedAddWasmLogListener = shared.addWasmLogListener;
  const sharedRemoveWasmLogListener = shared.removeWasmLogListener;

  let disposed = false;
  let acquiredGeneration: number | null = null;
  let acquiredDevice: WebGpuDeviceLike | null = null;
  let registeredGeneration: number | null = null;
  let registeredListener: ((reason: string) => void) | null = null;

  const detachGenerationListener = () => {
    if (registeredGeneration !== null && registeredListener !== null) {
      const listeners = webGpuGenerationListeners.get(registeredGeneration);
      if (listeners) {
        listeners.delete(registeredListener);
        if (listeners.size === 0) {
          webGpuGenerationListeners.delete(registeredGeneration);
        }
      }
    }
    registeredGeneration = null;
    registeredListener = null;
  };

  const attachGenerationListener = (generation: number) => {
    if (disposed) {
      return;
    }
    if (registeredGeneration === generation && registeredListener !== null) {
      return;
    }
    detachGenerationListener();
    acquiredGeneration = generation;
    options.onAcquireCoreGeneration(generation);

    const alreadyLostReason = lostCoreGenerations.get(generation);
    if (alreadyLostReason !== undefined) {
      options.onCoreGenerationLost(generation, alreadyLostReason);
      return;
    }

    const listener = (reason: string) => {
      if (disposed || acquiredGeneration !== generation) {
        return;
      }
      options.onCoreGenerationLost(generation, reason);
    };
    let listeners = webGpuGenerationListeners.get(generation);
    if (!listeners) {
      listeners = new Set<(reason: string) => void>();
      webGpuGenerationListeners.set(generation, listeners);
    }
    listeners.add(listener);
    registeredGeneration = generation;
    registeredListener = listener;
  };

  const session: ResttyRuntimeSession = {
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
      let corePromise = managedWebGpuCorePromise;
      if (
        !managedWebGpuSession ||
        !corePromise ||
        activeCoreGeneration === 0
      ) {
        const generation = nextManagedCoreGeneration++;
        const nextSession = createResttyRuntimeSession();
        managedWebGpuSession = nextSession;
        activeCoreGeneration = generation;
        const nextPromise = nextSession.getWebGPUCore(canvas);
        managedWebGpuCorePromise = nextPromise;
        corePromise = nextPromise;
        void nextPromise.then(
          (core) => {
            if (!core) {
              if (managedWebGpuCorePromise === nextPromise) {
                invalidateManagedWebGpuSession(generation);
              }
              return;
            }
            const coreDevice = (core as unknown as WebGpuCoreLike).device;
            if (coreDevice && options.getIsDarkTheme) {
              instrumentWebGpuDeviceGlyphContrast(
                coreDevice,
                options.getIsDarkTheme,
              );
            }
            const lostPromise = coreDevice?.lost;
            if (lostPromise && typeof lostPromise.then === "function") {
              void lostPromise.then(
                (info) => {
                  if (managedWebGpuCorePromise === nextPromise) {
                    invalidateManagedWebGpuSession(generation);
                  }
                  const detail =
                    (typeof info?.message === "string" &&
                      info.message.trim()) ||
                    (typeof info?.reason === "string" && info.reason.trim()) ||
                    "WebGPU device lost";
                  notifyWebGpuGenerationLost(generation, detail);
                },
                () => {
                  if (managedWebGpuCorePromise === nextPromise) {
                    invalidateManagedWebGpuSession(generation);
                  }
                  notifyWebGpuGenerationLost(generation, "WebGPU device lost");
                },
              );
            }
          },
          () => {
            if (managedWebGpuCorePromise === nextPromise) {
              invalidateManagedWebGpuSession(generation);
            }
          },
        );
      }

      const assignedGeneration = activeCoreGeneration;
      attachGenerationListener(assignedGeneration);

      void corePromise.then(
        (core) => {
          if (core === null && acquiredGeneration === assignedGeneration) {
            detachGenerationListener();
            acquiredGeneration = null;
            acquiredDevice = null;
            return;
          }
          if (!disposed && core) {
            const coreDevice = (core as unknown as WebGpuCoreLike).device;
            if (coreDevice) {
              acquiredDevice = coreDevice;
              if (options.getIsDarkTheme) {
                instrumentWebGpuDeviceGlyphContrast(
                  coreDevice,
                  options.getIsDarkTheme,
                );
              }
            }
          }
        },
        () => {
          if (
            acquiredGeneration === assignedGeneration &&
            !lostCoreGenerations.has(assignedGeneration)
          ) {
            detachGenerationListener();
            acquiredGeneration = null;
            acquiredDevice = null;
          }
        },
      );

      return corePromise;
    },
  };

  return {
    session,
    getAcquiredCoreGeneration: () => acquiredGeneration,
    activatePaneGlyphPolicy: () => {
      if (!disposed && acquiredDevice && options.getIsDarkTheme) {
        instrumentWebGpuDeviceGlyphContrast(
          acquiredDevice,
          options.getIsDarkTheme,
        );
      }
    },
    dispose: () => {
      disposed = true;
      detachGenerationListener();
      acquiredGeneration = null;
      acquiredDevice = null;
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

export type LocalFontStructureResult =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: string };

const FONT_SFNT_TRUETYPE = 0x00010000;
const FONT_SFNT_OTTO = 0x4f54544f;
const FONT_SFNT_TRUE = 0x74727565;
const FONT_SFNT_TYP1 = 0x74797031;
const FONT_TTC_MAGIC = 0x74746366;
const FONT_TAG_HEAD = 0x68656164;
const FONT_TAG_HHEA = 0x68686561;
const FONT_TAG_MAXP = 0x6d617870;
const FONT_TAG_HMTX = 0x686d7478;
const FONT_HEAD_MAGIC = 0x5f0f3cf5;

function validateSingleSfntFaceStructure(
  bytes: Uint8Array,
  view: DataView,
  faceOffset: number,
): LocalFontStructureResult {
  if (faceOffset < 0 || faceOffset + 12 > bytes.byteLength) {
    return {
      valid: false,
      reason: "Corrupt SFNT face header (truncated offset table)",
    };
  }
  const sfntVersion = view.getUint32(faceOffset, false);
  if (
    sfntVersion !== FONT_SFNT_TRUETYPE &&
    sfntVersion !== FONT_SFNT_OTTO &&
    sfntVersion !== FONT_SFNT_TRUE &&
    sfntVersion !== FONT_SFNT_TYP1
  ) {
    return {
      valid: false,
      reason: "Invalid SFNT face version signature",
    };
  }
  const numTables = view.getUint16(faceOffset + 4, false);
  if (numTables < 1 || numTables > 512) {
    return {
      valid: false,
      reason: "Corrupt SFNT table directory (invalid table count)",
    };
  }
  const dirEnd = faceOffset + 12 + numTables * 16;
  if (dirEnd > bytes.byteLength) {
    return {
      valid: false,
      reason: "Corrupt SFNT table directory (truncated directory)",
    };
  }

  let head: { readonly offset: number; readonly length: number } | null = null;
  let hhea: { readonly offset: number; readonly length: number } | null = null;
  let maxp: { readonly offset: number; readonly length: number } | null = null;
  let hmtx: { readonly offset: number; readonly length: number } | null = null;

  for (let i = 0; i < numTables; i += 1) {
    const entryPos = faceOffset + 12 + i * 16;
    const tag = view.getUint32(entryPos, false);
    const tableOffset = view.getUint32(entryPos + 8, false);
    const tableLength = view.getUint32(entryPos + 12, false);
    if (
      tableLength === 0 ||
      tableOffset < 12 ||
      tableOffset > bytes.byteLength ||
      tableLength > bytes.byteLength - tableOffset
    ) {
      return {
        valid: false,
        reason: "Corrupt SFNT table directory (out-of-bounds table entry)",
      };
    }
    if (tag === FONT_TAG_HEAD) {
      head = { offset: tableOffset, length: tableLength };
    } else if (tag === FONT_TAG_HHEA) {
      hhea = { offset: tableOffset, length: tableLength };
    } else if (tag === FONT_TAG_MAXP) {
      maxp = { offset: tableOffset, length: tableLength };
    } else if (tag === FONT_TAG_HMTX) {
      hmtx = { offset: tableOffset, length: tableLength };
    }
  }

  if (!head || head.length < 54) {
    return {
      valid: false,
      reason: "Corrupt SFNT font (missing or truncated head table)",
    };
  }
  if (view.getUint32(head.offset + 12, false) !== FONT_HEAD_MAGIC) {
    return {
      valid: false,
      reason: "Corrupt SFNT head table (invalid magic number)",
    };
  }
  const unitsPerEm = view.getUint16(head.offset + 18, false);
  if (unitsPerEm < 16 || unitsPerEm > 16384) {
    return {
      valid: false,
      reason: "Corrupt SFNT head table (invalid unitsPerEm)",
    };
  }
  if (!hhea || hhea.length < 36) {
    return {
      valid: false,
      reason: "Corrupt SFNT font (missing or truncated hhea table)",
    };
  }
  const numberOfHMetrics = view.getUint16(hhea.offset + 34, false);
  if (numberOfHMetrics < 1) {
    return {
      valid: false,
      reason: "Corrupt SFNT hhea table (invalid numberOfHMetrics)",
    };
  }
  if (!maxp || maxp.length < 6) {
    return {
      valid: false,
      reason: "Corrupt SFNT font (missing or truncated maxp table)",
    };
  }
  const numGlyphs = view.getUint16(maxp.offset + 4, false);
  if (numGlyphs < 1 || numberOfHMetrics > numGlyphs) {
    return {
      valid: false,
      reason: "Corrupt SFNT maxp table (invalid glyph count)",
    };
  }
  if (!hmtx || hmtx.length < numberOfHMetrics * 4) {
    return {
      valid: false,
      reason: "Corrupt SFNT font (missing or truncated hmtx table)",
    };
  }
  return { valid: true };
}

/**
 * R7-M9: Validates structural SFNT / TTC integrity (directory bounds, in-bounds
 * table records, mandatory head/hhea/maxp/hmtx tables and header invariants)
 * rather than trusting 4 magic bytes alone so corrupt fallback fonts are
 * reported as `"error"`, never `"loaded"`.
 */
export function validateLocalFontStructure(
  bytes: Uint8Array,
): LocalFontStructureResult {
  if (!hasValidFontMagicBytes(bytes)) {
    return {
      valid: false,
      reason: "Invalid font file header (unsupported magic bytes)",
    };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, false);
  if (magic === FONT_TTC_MAGIC) {
    if (bytes.byteLength < 16) {
      return {
        valid: false,
        reason: "Corrupt TTC font header (truncated collection header)",
      };
    }
    const majorVersion = view.getUint16(4, false);
    const minorVersion = view.getUint16(6, false);
    if ((majorVersion !== 1 && majorVersion !== 2) || minorVersion !== 0) {
      return {
        valid: false,
        reason: "Corrupt TTC font header (unsupported collection version)",
      };
    }
    const numFonts = view.getUint32(8, false);
    if (numFonts < 1 || numFonts > 128) {
      return {
        valid: false,
        reason: "Corrupt TTC font header (invalid face count)",
      };
    }
    if (12 + numFonts * 4 > bytes.byteLength) {
      return {
        valid: false,
        reason: "Corrupt TTC font header (truncated face offset table)",
      };
    }
    for (let i = 0; i < numFonts; i += 1) {
      const faceOffset = view.getUint32(12 + i * 4, false);
      const faceCheck = validateSingleSfntFaceStructure(bytes, view, faceOffset);
      if (!faceCheck.valid) {
        return faceCheck;
      }
    }
    return { valid: true };
  }
  return validateSingleSfntFaceStructure(bytes, view, 0);
}

export function partitionValidLocalFonts(
  fonts: readonly LocalFontBuffer[],
): {
  readonly valid: LocalFontBuffer[];
  readonly rejected: RejectedFontRef[];
  readonly rejectedBuffers: LocalFontBuffer[];
} {
  const valid: LocalFontBuffer[] = [];
  const rejected: RejectedFontRef[] = [];
  const rejectedBuffers: LocalFontBuffer[] = [];
  for (const font of fonts) {
    const check = validateLocalFontStructure(font.data);
    if (check.valid) {
      valid.push(font);
    } else {
      rejectedBuffers.push(font);
      rejected.push({
        id: font.id,
        revision: font.revision,
        name: font.name,
        kind: font.kind,
        reason: check.reason,
      });
    }
  }
  return { valid, rejected, rejectedBuffers };
}

interface ResttyFontEntryProbeLike {
  readonly name?: unknown;
  readonly label?: unknown;
  readonly family?: unknown;
  readonly loaded?: unknown;
  readonly failed?: unknown;
  readonly error?: unknown;
  readonly font?: unknown;
}

function inspectResttyLoadedFontEntries(
  restty: Restty,
  activePane?: unknown,
): readonly ResttyFontEntryProbeLike[] | null {
  try {
    const resttyProbe = restty as unknown as {
      getFontEntries?: () => unknown;
    };
    if (typeof resttyProbe.getFontEntries === "function") {
      const entries = resttyProbe.getFontEntries();
      if (Array.isArray(entries)) {
        return entries as ResttyFontEntryProbeLike[];
      }
    }
    const paneRuntime = (
      activePane as {
        readonly runtime?: {
          getFontEntries?: () => unknown;
          readonly fontState?: { readonly fonts?: unknown };
        };
      } | null | undefined
    )?.runtime;
    if (typeof paneRuntime?.getFontEntries === "function") {
      const entries = paneRuntime.getFontEntries();
      if (Array.isArray(entries)) {
        return entries as ResttyFontEntryProbeLike[];
      }
    }
    if (Array.isArray(paneRuntime?.fontState?.fonts)) {
      return paneRuntime.fontState.fonts as ResttyFontEntryProbeLike[];
    }
  } catch {
    // Ignore optional runtime font inspection errors.
  }
  return null;
}

/**
 * R7-M9: Reconciles candidate valid fonts against actual faces reported loaded
 * by `restty` (when the runtime exposes `getFontEntries()` / `fontState.fonts`),
 * demoting any face that failed to parse or was dropped by `restty` to
 * `rejected` (`"error"`) rather than reporting `"loaded"`.
 */
export function reconcileLoadedResttyFonts(
  restty: Restty,
  activePane: unknown,
  candidateFonts: readonly LocalFontBuffer[],
  priorRejected: readonly RejectedFontRef[],
): {
  readonly accepted: AppliedFontRef[];
  readonly acceptedBuffers: LocalFontBuffer[];
  readonly rejected: RejectedFontRef[];
  readonly newlyRejectedBuffers: LocalFontBuffer[];
} {
  const entries = inspectResttyLoadedFontEntries(restty, activePane);
  if (entries === null || candidateFonts.length === 0) {
    return {
      accepted: toAppliedFontRefs(candidateFonts),
      acceptedBuffers: [...candidateFonts],
      rejected: [...priorRejected],
      newlyRejectedBuffers: [],
    };
  }

  const loadedNames = new Set<string>();
  const failedReasonsByName = new Map<string, string>();
  let anyNamedEntry = false;

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const rawNames: string[] = [];
    if (typeof entry.name === "string" && entry.name.trim()) {
      rawNames.push(entry.name.trim());
    }
    if (typeof entry.label === "string" && entry.label.trim()) {
      rawNames.push(entry.label.trim());
    }
    if (typeof entry.family === "string" && entry.family.trim()) {
      rawNames.push(entry.family.trim());
    }
    if (rawNames.length === 0) {
      continue;
    }
    anyNamedEntry = true;
    const isExplicitFailure =
      entry.failed === true ||
      entry.loaded === false ||
      (entry.error !== undefined && entry.error !== null && entry.error !== "") ||
      ("font" in entry && entry.font == null);
    if (isExplicitFailure) {
      const reason =
        typeof entry.error === "string" && entry.error.trim().length > 0
          ? entry.error.trim()
          : entry.error instanceof Error
            ? entry.error.message
            : "Renderer failed to parse font face";
      for (const n of rawNames) {
        failedReasonsByName.set(n.toLowerCase(), reason);
        failedReasonsByName.set(normalizeLocalFontName(n).toLowerCase(), reason);
      }
    } else {
      for (const n of rawNames) {
        loadedNames.add(n.toLowerCase());
        loadedNames.add(normalizeLocalFontName(n).toLowerCase());
      }
    }
  }

  // If the runtime reported entries without name/label/family metadata (unknown
  // shape), avoid false rejections unless the array is explicitly empty!
  if (!anyNamedEntry && entries.length > 0) {
    return {
      accepted: toAppliedFontRefs(candidateFonts),
      acceptedBuffers: [...candidateFonts],
      rejected: [...priorRejected],
      newlyRejectedBuffers: [],
    };
  }

  const acceptedBuffers: LocalFontBuffer[] = [];
  const newlyRejectedBuffers: LocalFontBuffer[] = [];
  const rejected: RejectedFontRef[] = [...priorRejected];

  for (const font of candidateFonts) {
    const rawKey = font.name.trim().toLowerCase();
    const normKey = normalizeLocalFontName(font.name).toLowerCase();
    const explicitReason =
      failedReasonsByName.get(rawKey) ?? failedReasonsByName.get(normKey);
    const isLoaded =
      !explicitReason && (loadedNames.has(rawKey) || loadedNames.has(normKey));
    if (isLoaded) {
      acceptedBuffers.push(font);
    } else {
      newlyRejectedBuffers.push(font);
      rejected.push({
        id: font.id,
        revision: font.revision,
        name: font.name,
        kind: font.kind,
        reason: explicitReason ?? "Renderer did not load font face",
      });
    }
  }

  return {
    accepted: toAppliedFontRefs(acceptedBuffers),
    acceptedBuffers,
    rejected,
    newlyRejectedBuffers,
  };
}

export function unwrapLoadFontsResult(
  result: LoadFontsResult,
):
  | { readonly cancelled: true; readonly buffers: readonly LocalFontBuffer[] }
  | { readonly cancelled: false; readonly buffers: readonly LocalFontBuffer[] } {
  if (Array.isArray(result)) {
    return { cancelled: false, buffers: result };
  }
  const structured = result as
    | { readonly status: "loaded"; readonly buffers: readonly LocalFontBuffer[] }
    | { readonly status: "cancelled" };
  if (structured.status === "cancelled") {
    return { cancelled: true, buffers: [] };
  }
  return { cancelled: false, buffers: structured.buffers };
}

function toAppliedFontRefs(
  fonts: readonly LocalFontBuffer[],
): AppliedFontRef[] {
  return fonts.map((f) => ({
    id: f.id,
    revision: f.revision,
    name: f.name,
    kind: f.kind,
  }));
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
  onDiscard?: (value: T) => void,
): FontReconciler<T> {
  let desiredKey: string | null = null;
  let desiredLoader: (() => Promise<T>) | null = null;
  let inFlightKey: string | null = null;
  let appliedKey: string | null = null;
  let cancelled = false;
  let active = false;
  let drainPromise: Promise<void> | null = null;

  const isDiscriminatedCancelled = (value: T): boolean =>
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as { readonly status?: unknown }).status === "cancelled";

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
          if (!isDiscriminatedCancelled(loaded)) {
            try {
              onDiscard?.(loaded);
            } catch {
              // Isolate discard hook errors.
            }
          }
          return;
        }

        // R6-M12: A cancelled discriminated font load MUST NOT be treated as an
        // applied empty font list (do not invoke apply or advance appliedKey!).
        if (isDiscriminatedCancelled(loaded)) {
          inFlightKey = null;
          if (desiredKey === targetKey) {
            break;
          }
          continue;
        }

        // Skip applying stale value if desiredKey already moved on during load.
        if (desiredKey !== targetKey) {
          inFlightKey = null;
          try {
            onDiscard?.(loaded);
          } catch {
            // Isolate discard hook errors.
          }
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

export const CANONICAL_NERD_SYMBOLS_FONT_NAME = "Symbols Nerd Font";
export const CANONICAL_EMOJI_FONT_NAME = "Noto Color Emoji";

const NERD_SYMBOLS_FONT_NAME_RE =
  /symbols\s*nerd|nerd\s*fonts?\s*symbols|symbolsnerd/i;
const NOTO_EMOJI_FONT_NAME_RE = /noto\s*(?:color\s*)?emoji/i;

export interface SynchronizedOutputState {
  readonly active: boolean;
  readonly sinceMs: number;
  readonly tail: string;
}

export const INITIAL_SYNC_OUTPUT_STATE: SynchronizedOutputState = {
  active: false,
  sinceMs: 0,
  tail: "",
};

export const SYNC_OUTPUT_HOLD_MAX_MS = 1_250;

export async function computeSha256Hex(
  bytes: Uint8Array,
): Promise<string | null> {
  const subtle = getWebGlobals().crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") {
    return null;
  }
  try {
    const digestBuf = await subtle.digest("SHA-256", bytes);
    const view = new Uint8Array(digestBuf);
    let hex = "";
    for (let i = 0; i < view.length; i += 1) {
      hex += view[i].toString(16).padStart(2, "0");
    }
    return hex;
  } catch {
    return null;
  }
}

/**
 * R5-M5 / R6 CSPRNG: Generates a cryptographically unpredictable 128-bit random
 * token strictly via Web Crypto `crypto.getRandomValues` (zero `Math.random()`
 * fallback; fails closed if CSPRNG is unavailable!).
 */
export function generateRandomUploadId(prefix: string = "up"): string {
  const bytes = new Uint8Array(16);
  const webCrypto = getWebGlobals().crypto;
  if (!webCrypto || typeof webCrypto.getRandomValues !== "function") {
    throw new Error(
      "Cryptographically secure random generator (crypto.getRandomValues) is unavailable",
    );
  }
  webCrypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  const cleanPrefix =
    prefix.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16) || "up";
  return `${cleanPrefix}-${hex}`;
}

/**
 * R6-H1: Generates a durable per-tab ownership ID (`tab-<32 hex>`) via CSPRNG.
 */
export function generateDurableTabId(): string {
  return generateRandomUploadId("tab");
}

/**
 * R7-L3: Deterministic, reload-stable fallback tab ID derived strictly from
 * persisted tab / workspace / panel identity when `crypto.getRandomValues` is
 * unavailable (zero `Math.random()`, zero reload-repeating process counters).
 */
export function deriveFallbackTabId(
  workspaceId: string,
  panelId: string,
  seedSessionId?: string | null,
): string {
  const payload = `${workspaceId}\0${panelId}\0${seedSessionId ?? ""}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (let i = 0; i < payload.length; i += 1) {
    const ch = payload.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch ^ ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  const hex = `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
  const cleanPanel =
    panelId.replace(/[^a-zA-Z0-9._:-]/g, "").slice(0, 24) || "terminal";
  return `tab-fb-${cleanPanel}-${hex}`;
}

export function computeEffectiveFontSize(
  baseFontSize: number,
  zoomDelta: number = 0,
): number {
  const safeBase =
    typeof baseFontSize === "number" && Number.isFinite(baseFontSize)
      ? baseFontSize
      : 14;
  const safeDelta =
    typeof zoomDelta === "number" && Number.isFinite(zoomDelta) ? zoomDelta : 0;
  const raw = Math.round(safeBase + safeDelta);
  return Math.max(8, Math.min(36, raw));
}

export type TerminalShortcutAction =
  | { readonly kind: "send"; readonly data: string }
  | { readonly kind: "toggle_search" }
  | { readonly kind: "copy" }
  | { readonly kind: "paste" }
  | { readonly kind: "ctrl_v_image_or_send" }
  | { readonly kind: "clear_screen" }
  | { readonly kind: "select_all" }
  | { readonly kind: "zoom"; readonly delta: 1 | -1 | 0 };

export interface TerminalShortcutContext {
  readonly isMac: boolean;
  readonly macOptionIsMeta: boolean;
  readonly kittyKeyboardActive: boolean;
  readonly modifyOtherKeys?: ModifyOtherKeysLevel;
}

const MAC_HOST_PASSTHROUGH_CODES = new Set<string>([
  "KeyW",
  "KeyT",
  "KeyB",
  "KeyE",
  "KeyO",
  "KeyN",
  "Comma",
  "BracketLeft",
  "BracketRight",
  "Backslash",
  "Digit1",
  "Digit2",
  "Digit3",
  "Digit4",
  "Digit5",
  "Digit6",
  "Digit7",
  "Digit8",
  "Digit9",
]);

function isMacPaseoHostShortcut(
  event: WebKeyboardEventLike,
  isMac: boolean,
): boolean {
  if (!isMac || !event.metaKey || event.ctrlKey || event.altKey) {
    return false;
  }
  const code = event.code ?? "";
  const keyLower = (event.key ?? "").toLowerCase();
  if (MAC_HOST_PASSTHROUGH_CODES.has(code)) {
    return true;
  }
  // Cmd+K (without Shift) is Paseo Command Center; Cmd+Shift+F is Paseo Focus Mode!
  if (!event.shiftKey && (code === "KeyK" || keyLower === "k")) {
    return true;
  }
  if (event.shiftKey && (code === "KeyF" || keyLower === "f")) {
    return true;
  }
  return false;
}

/**
 * Resolves terminal emulator chrome shortcuts with strict IME composition safety,
 * Paseo host shortcut pass-through, copy/paste/search/clear/zoom (without stealing
 * `Ctrl+_` Undo!), and legacy macOS convenience mappings when Kitty/modifyOtherKeys
 * are inactive. All other terminal keys flow through `encodeTerminalKeyEvent`.
 */
export function resolveTerminalShortcutAction(
  event: WebKeyboardEventLike,
  ctx: TerminalShortcutContext,
): TerminalShortcutAction | null {
  if (
    isImeCompositionKeyEvent(event, {
      isMac: ctx.isMac,
      macOptionIsMeta: ctx.macOptionIsMeta,
    })
  ) {
    return null;
  }

  const keyLower = (event.key ?? "").toLowerCase();
  const code = event.code ?? "";

  // 1. Guaranteed Paseo host shortcut pass-through on macOS (never steal!)
  if (isMacPaseoHostShortcut(event, ctx.isMac)) {
    return null;
  }

  // 2. Search UI: Cmd+F (macOS, !shiftKey) / Ctrl+Shift+F (non-mac)
  if (
    ctx.isMac &&
    event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    (code === "KeyF" || keyLower === "f")
  ) {
    return { kind: "toggle_search" };
  }
  if (
    !ctx.isMac &&
    event.ctrlKey &&
    event.shiftKey &&
    !event.metaKey &&
    !event.altKey &&
    (code === "KeyF" || keyLower === "f")
  ) {
    return { kind: "toggle_search" };
  }

  // 3. Clear Scrollback: Cmd+Shift+K (macOS) / Ctrl+Shift+L (non-mac)
  if (
    ctx.isMac &&
    event.metaKey &&
    event.shiftKey &&
    !event.ctrlKey &&
    !event.altKey &&
    (code === "KeyK" || keyLower === "k")
  ) {
    return { kind: "clear_screen" };
  }
  if (
    !ctx.isMac &&
    event.ctrlKey &&
    event.shiftKey &&
    !event.metaKey &&
    !event.altKey &&
    (code === "KeyL" || keyLower === "l")
  ) {
    return { kind: "clear_screen" };
  }

  // 4. Zoom: Cmd+(=/+/-/0) on macOS, Ctrl+(=/+/-/0) on non-mac (NEVER steal Ctrl+_ Undo!)
  const zoomMod = ctx.isMac
    ? event.metaKey && !event.ctrlKey && !event.altKey
    : event.ctrlKey && !event.metaKey && !event.altKey;
  if (zoomMod) {
    if (
      code === "Equal" ||
      code === "NumpadAdd" ||
      event.key === "+" ||
      event.key === "="
    ) {
      return { kind: "zoom", delta: 1 };
    }
    if (
      !event.shiftKey &&
      (code === "Minus" || code === "NumpadSubtract" || event.key === "-")
    ) {
      return { kind: "zoom", delta: -1 };
    }
    if (
      !event.shiftKey &&
      (code === "Digit0" || code === "Numpad0" || event.key === "0")
    ) {
      return { kind: "zoom", delta: 0 };
    }
  }

  // 5. Smart Copy: Cmd+C (macOS) / Ctrl+Shift+C (non-mac) — NEVER steal Ctrl+C SIGINT!
  if (
    ctx.isMac &&
    event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    (code === "KeyC" || keyLower === "c")
  ) {
    return { kind: "copy" };
  }
  if (
    !ctx.isMac &&
    event.ctrlKey &&
    event.shiftKey &&
    !event.metaKey &&
    !event.altKey &&
    (code === "KeyC" || keyLower === "c")
  ) {
    return { kind: "copy" };
  }

  // 6. Select All guard: Cmd+A (macOS only — NEVER steal Ctrl+A \x01!)
  if (
    ctx.isMac &&
    event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    (code === "KeyA" || keyLower === "a")
  ) {
    return { kind: "select_all" };
  }

  // 7 (Issue 5): Unified clipboard paste with screenshot/image support:
  if (
    !ctx.isMac &&
    event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    (code === "KeyV" || keyLower === "v")
  ) {
    return { kind: "paste" };
  }
  if (
    ctx.isMac &&
    event.ctrlKey &&
    !event.shiftKey &&
    !event.metaKey &&
    !event.altKey &&
    (code === "KeyV" || keyLower === "v")
  ) {
    return { kind: "ctrl_v_image_or_send" };
  }

  const mokLevel = ctx.modifyOtherKeys ?? 0;

  // 8. Shift+Enter multiline newline in legacy mode (Kitty & modifyOtherKeys use protocol encoder!)
  if (
    event.shiftKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    (code === "Enter" || event.key === "Enter")
  ) {
    return ctx.kittyKeyboardActive || mokLevel > 0
      ? null
      : { kind: "send", data: "\x1b\r" };
  }

  // 9. Option/Alt+Enter -> \x1b\r in legacy mode (Kitty & modifyOtherKeys use protocol encoder!)
  if (
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    (code === "Enter" || event.key === "Enter")
  ) {
    return ctx.kittyKeyboardActive || mokLevel > 0
      ? null
      : { kind: "send", data: "\x1b\r" };
  }

  // 10. macOS readline convenience (Cmd+Left/Right/Backspace when Kitty isn't requesting all keys)
  if (
    ctx.isMac &&
    event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey
  ) {
    if (code === "ArrowLeft" || event.key === "ArrowLeft") {
      return { kind: "send", data: "\x01" };
    }
    if (code === "ArrowRight" || event.key === "ArrowRight") {
      return { kind: "send", data: "\x05" };
    }
    if (code === "Backspace" || event.key === "Backspace") {
      return { kind: "send", data: "\x15" };
    }
  }

  if (
    !ctx.kittyKeyboardActive &&
    mokLevel === 0 &&
    ctx.isMac &&
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey
  ) {
    if (code === "ArrowLeft" || event.key === "ArrowLeft") {
      return { kind: "send", data: "\x1bb" };
    }
    if (code === "ArrowRight" || event.key === "ArrowRight") {
      return { kind: "send", data: "\x1bf" };
    }
    if (code === "Backspace" || event.key === "Backspace") {
      return { kind: "send", data: "\x1b\x7f" };
    }
  }

  // 11. macOS Option-as-Meta letters/digits/symbols ONLY in legacy mode (never intercept Kitty/MOK!)
  if (
    !ctx.kittyKeyboardActive &&
    mokLevel === 0 &&
    ctx.isMac &&
    ctx.macOptionIsMeta
  ) {
    const metaSeq = mapMacOptionKeyToMetaSequence(event);
    if (metaSeq) {
      return { kind: "send", data: metaSeq };
    }
  }

  return null;
}

function inferDefaultFileNameForMime(mimeType: string, index: number): string {
  const lower = mimeType.toLowerCase();
  const suffix = index > 0 ? `-${index + 1}` : "";
  if (lower.includes("png")) {
    return `screenshot${suffix}.png`;
  }
  if (lower.includes("jpeg") || lower.includes("jpg")) {
    return `screenshot${suffix}.jpg`;
  }
  if (lower.includes("webp")) {
    return `screenshot${suffix}.webp`;
  }
  if (lower.includes("gif")) {
    return `screenshot${suffix}.gif`;
  }
  if (lower.includes("bmp")) {
    return `screenshot${suffix}.bmp`;
  }
  if (lower.includes("tif")) {
    return `screenshot${suffix}.tiff`;
  }
  return `attachment${suffix}.bin`;
}

const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|tiff?|avif|heic|heif)$/i;
const SINGLE_LINE_IMAGE_PATH_OR_URL_RE =
  /\.(?:png|jpe?g|webp|gif|bmp|tiff?|avif|heic|heif)(?:[?#][^\s]*)?["'`)\]]*$/i;
const CONVERTIBLE_RASTER_IMAGE_MIME_RE = /^image\/(?:bmp|x-ms-bmp|tiff|x-tiff)$/i;
const CONVERTIBLE_RASTER_IMAGE_EXT_RE = /\.(?:bmp|tiff?)$/i;
const PATH_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_EAGER_CLIPBOARD_BYTES = 24 * 1024 * 1024;
export const MAX_IMPORT_BATCH_FILES = 8;
export const MAX_IMPORT_BATCH_BYTES = 96 * 1024 * 1024;
export const MAX_DECODED_IMAGE_PIXELS = 64_000_000;
export const MAX_DECODED_IMAGE_DIMENSION = 8192;
const CLIPBOARD_IMAGE_MIME_PRIORITY: readonly string[] = [
  "image/png",
  "image/webp",
  "image/jpeg",
  "image/gif",
  "image/bmp",
  "image/x-ms-bmp",
  "image/tiff",
  "image/x-tiff",
];

/**
 * Returns true when `text` is a single-line filename, path, or URL ending in a
 * known raster image extension (e.g. macOS Paste / Maccy / Raycast / CleanShot
 * putting `"Screenshot 2026.png"` in `text/plain` while holding the image in
 * the async clipboard).
 */
export function isSingleLineImageFilenameOrUrl(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || /\r?\n/.test(trimmed)) {
    return false;
  }
  return SINGLE_LINE_IMAGE_PATH_OR_URL_RE.test(trimmed);
}

function isImageFileLike(file: WebFileLike, itemType?: string): boolean {
  const fType = typeof file.type === "string" ? file.type.trim().toLowerCase() : "";
  if (fType.startsWith("image/")) {
    return true;
  }
  const iType = typeof itemType === "string" ? itemType.trim().toLowerCase() : "";
  if (iType.startsWith("image/")) {
    return true;
  }
  const fName = typeof file.name === "string" ? file.name.trim() : "";
  return fName.length > 0 && IMAGE_FILE_EXT_RE.test(fName);
}

function isMultiLineProse(text: string): boolean {
  return /\r?\n/.test(text.trim());
}

function doesPlainTextMatchFileNames(
  trimmedPlain: string,
  files: readonly WebFileLike[],
): boolean {
  if (!trimmedPlain) {
    return true;
  }
  const nameSet = new Set<string>();
  for (const file of files) {
    const rawName = typeof file.name === "string" ? file.name.trim() : "";
    if (rawName) {
      nameSet.add(rawName.toLowerCase());
    }
    const rawPath = typeof file.path === "string" ? file.path.trim() : "";
    if (rawPath) {
      nameSet.add(rawPath.toLowerCase());
      const normalized = rawPath.replace(/\\+/g, "/");
      const slash = normalized.lastIndexOf("/");
      if (slash >= 0 && slash + 1 < normalized.length) {
        nameSet.add(normalized.slice(slash + 1).toLowerCase());
      }
    }
  }
  if (nameSet.size === 0) {
    return false;
  }
  const lines = trimmedPlain
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return true;
  }
  return lines.every((line) => {
    const lower = line.toLowerCase();
    if (nameSet.has(lower)) {
      return true;
    }
    const normalized = line.replace(/\\+/g, "/");
    const slash = normalized.lastIndexOf("/");
    if (slash >= 0 && slash + 1 < normalized.length) {
      return nameSet.has(normalized.slice(slash + 1).toLowerCase());
    }
    return false;
  });
}

function isSafeRawFilePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim().length > 0 &&
    !PATH_CONTROL_CHAR_RE.test(value)
  );
}

function resolveElectronLocalFilePath(file: WebFileLike): string | null {
  const globals = getWebGlobals();
  try {
    const fromDesktop = globals.desktopHost?.webUtils?.getPathForFile?.(file);
    if (isSafeRawFilePath(fromDesktop)) {
      return fromDesktop;
    }
  } catch {
    // Ignore Electron webUtils lookup errors.
  }
  try {
    const fromElectron = globals.electron?.webUtils?.getPathForFile?.(file);
    if (isSafeRawFilePath(fromElectron)) {
      return fromElectron;
    }
  } catch {
    // Ignore Electron webUtils lookup errors.
  }
  if (isSafeRawFilePath(file.path)) {
    return file.path;
  }
  return null;
}

function startEagerClipboardFileRead(
  file: WebFileLike,
  size: number,
): Promise<Uint8Array | null> | null {
  if (size > MAX_EAGER_CLIPBOARD_BYTES) {
    return null;
  }
  try {
    if (typeof file.arrayBuffer === "function") {
      return file.arrayBuffer().then(
        (ab) => new Uint8Array(ab),
        () => null,
      );
    }
    if (typeof file.slice === "function") {
      const sliceEnd = size > 0 ? size : MAX_EAGER_CLIPBOARD_BYTES + 1;
      const sliced = file.slice(0, sliceEnd);
      if (sliced && typeof sliced.arrayBuffer === "function") {
        return sliced.arrayBuffer().then(
          (ab) => new Uint8Array(ab),
          () => null,
        );
      }
    }
  } catch {
    return null;
  }
  return null;
}

function wrapWebFileForImport(
  file: WebFileLike,
  index: number,
  fallbackMimeType?: string,
  options?: { readonly eagerRead?: boolean },
): ImportedTerminalFile {
  const mimeType =
    typeof file.type === "string" && file.type.trim().length > 0
      ? file.type.trim()
      : fallbackMimeType && fallbackMimeType.trim().length > 0
        ? fallbackMimeType.trim()
        : "application/octet-stream";
  const rawName =
    typeof file.name === "string" && file.name.trim().length > 0
      ? file.name.trim()
      : inferDefaultFileNameForMime(mimeType, index);
  const size =
    typeof file.size === "number" && Number.isFinite(file.size) && file.size >= 0
      ? Math.floor(file.size)
      : 0;
  const localPath = resolveElectronLocalFilePath(file);
  // Start reading clipboard File bytes synchronously inside the paste event tick
  // so Electron/Chromium clipboard File handles cannot expire across async RPCs!
  const eagerBytesPromise = options?.eagerRead
    ? startEagerClipboardFileRead(file, size)
    : null;

  return {
    name: rawName,
    size,
    mimeType,
    localPath,
    readSlice: async (offset: number, length: number): Promise<Uint8Array> => {
      const start = Math.max(0, Math.floor(offset));
      const end = Math.max(start, start + Math.max(0, Math.floor(length)));
      if (eagerBytesPromise) {
        const snapshot = await eagerBytesPromise;
        if (snapshot) {
          return snapshot.subarray(
            Math.min(start, snapshot.byteLength),
            Math.min(end, snapshot.byteLength),
          );
        }
      }
      if (typeof file.slice === "function") {
        const sliced = file.slice(start, end);
        const ab = await sliced.arrayBuffer();
        return new Uint8Array(ab);
      }
      if (typeof file.arrayBuffer === "function") {
        const ab = await file.arrayBuffer();
        return new Uint8Array(ab).subarray(start, end);
      }
      throw new Error("File bytes cannot be read in this browser context");
    },
  };
}

function wrapBlobForImport(
  blob: WebBlobLike,
  mimeType: string,
  index: number,
): ImportedTerminalFile {
  const effectiveMime =
    (typeof blob.type === "string" && blob.type.trim()) ||
    mimeType.trim() ||
    "image/png";
  const name = inferDefaultFileNameForMime(effectiveMime, index);
  const size =
    typeof blob.size === "number" && Number.isFinite(blob.size) && blob.size >= 0
      ? Math.floor(blob.size)
      : 0;
  return {
    name,
    size,
    mimeType: effectiveMime,
    localPath: null,
    readSlice: async (offset: number, length: number): Promise<Uint8Array> => {
      const start = Math.max(0, Math.floor(offset));
      const end = Math.max(start, start + Math.max(0, Math.floor(length)));
      if (typeof blob.slice === "function") {
        const sliced = blob.slice(start, end);
        const ab = await sliced.arrayBuffer();
        return new Uint8Array(ab);
      }
      const ab = await blob.arrayBuffer();
      return new Uint8Array(ab).subarray(start, end);
    },
  };
}

/**
 * R5-M15: Parses BMP header dimensions (`BITMAPCOREHEADER` 12-byte or
 * `BITMAPINFOHEADER` / V4 / V5 `>= 40`-byte, bytes 18..25) BEFORE invoking
 * `createImageBitmap` so oversized BMP payloads are rejected pre-decode!
 */
export function parseBmpDimensions(
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | null {
  if (bytes.byteLength < 22 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dibSize = view.getUint32(14, true);
  if (dibSize === 12) {
    const width = view.getUint16(18, true);
    const height = view.getUint16(20, true);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (dibSize >= 40 && bytes.byteLength >= 26) {
    const rawWidth = view.getInt32(18, true);
    const rawHeight = view.getInt32(22, true);
    const width = Math.abs(rawWidth);
    const height = Math.abs(rawHeight);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

function parseTiffIfdDimensionsAt(
  bytes: Uint8Array,
  view: DataView,
  ifdOffset: number,
  littleEndian: boolean,
): { readonly width: number; readonly height: number } | null {
  if (ifdOffset < 0 || ifdOffset + 2 > bytes.byteLength) {
    return null;
  }
  const numEntries = view.getUint16(ifdOffset, littleEndian);
  const maxEntries = Math.min(numEntries, 256);
  let width = 0;
  let height = 0;
  for (let i = 0; i < maxEntries; i += 1) {
    const pos = ifdOffset + 2 + i * 12;
    if (pos + 12 > bytes.byteLength) {
      break;
    }
    const tag = view.getUint16(pos, littleEndian);
    if (tag !== 256 && tag !== 257) {
      continue;
    }
    const fieldType = view.getUint16(pos + 2, littleEndian);
    const count = view.getUint32(pos + 4, littleEndian);
    if (count < 1) {
      continue;
    }
    let val = 0;
    if (fieldType === 3) {
      val = view.getUint16(pos + 8, littleEndian);
    } else if (fieldType === 4) {
      val = view.getUint32(pos + 8, littleEndian);
    } else if (fieldType === 1) {
      val = bytes[pos + 8] ?? 0;
    }
    if (tag === 256 && val > 0) {
      width = val;
    } else if (tag === 257 && val > 0) {
      height = val;
    }
    if (width > 0 && height > 0) {
      return { width, height };
    }
  }
  return null;
}

/**
 * R5-M15: Parses TIFF IFD `ImageWidth` (tag 256) and `ImageLength` (tag 257)
 * across both little-endian (`II`) and big-endian (`MM`) byte orders BEFORE
 * calling `createImageBitmap` so huge TIFF bitmaps are rejected pre-decode!
 */
export function parseTiffDimensions(
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | null {
  if (bytes.byteLength < 8) {
    return null;
  }
  let littleEndian: boolean;
  if (bytes[0] === 0x49 && bytes[1] === 0x49) {
    littleEndian = true;
  } else if (bytes[0] === 0x4d && bytes[1] === 0x4d) {
    littleEndian = false;
  } else {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint16(2, littleEndian);
  if (magic !== 42) {
    return null;
  }
  let ifdOffset = view.getUint32(4, littleEndian);
  const visited = new Set<number>();
  for (let page = 0; page < 8; page += 1) {
    if (ifdOffset < 8 || visited.has(ifdOffset) || ifdOffset + 2 > bytes.byteLength) {
      break;
    }
    visited.add(ifdOffset);
    const dims = parseTiffIfdDimensionsAt(bytes, view, ifdOffset, littleEndian);
    if (dims) {
      return dims;
    }
    const numEntries = view.getUint16(ifdOffset, littleEndian);
    const nextPtrPos = ifdOffset + 2 + numEntries * 12;
    if (nextPtrPos + 4 > bytes.byteLength) {
      break;
    }
    ifdOffset = view.getUint32(nextPtrPos, littleEndian);
  }
  return null;
}

function isDecodedRasterWithinCaps(width: number, height: number): boolean {
  return (
    width > 0 &&
    height > 0 &&
    width <= MAX_DECODED_IMAGE_DIMENSION &&
    height <= MAX_DECODED_IMAGE_DIMENSION &&
    width * height <= MAX_DECODED_IMAGE_PIXELS
  );
}

async function readBlobHeadBytes(
  blob: WebBlobLike,
  start: number,
  length: number,
): Promise<Uint8Array | null> {
  try {
    if (typeof blob.slice === "function") {
      const ab = await blob.slice(start, start + length).arrayBuffer();
      return new Uint8Array(ab);
    }
    if (start === 0) {
      const ab = await blob.arrayBuffer();
      return new Uint8Array(ab).subarray(0, Math.min(ab.byteLength, length));
    }
  } catch {
    // Ignore header slice read failures.
  }
  return null;
}

async function inspectConvertibleRasterHeaderDimensions(
  blob: WebBlobLike,
  normalizedMime: string,
): Promise<{ readonly width: number; readonly height: number } | null> {
  const head = await readBlobHeadBytes(blob, 0, 65536);
  if (!head || head.byteLength < 8) {
    return null;
  }
  const isBmp =
    normalizedMime.includes("bmp") || (head[0] === 0x42 && head[1] === 0x4d);
  if (isBmp) {
    return parseBmpDimensions(head);
  }
  const isTiff =
    normalizedMime.includes("tiff") ||
    (head[0] === 0x49 && head[1] === 0x49) ||
    (head[0] === 0x4d && head[1] === 0x4d);
  if (isTiff) {
    const direct = parseTiffDimensions(head);
    if (direct) {
      return direct;
    }
    // If TIFF IFD sits past the first 64 KiB (common for multi-MB TIFFs where
    // the IFD is appended after pixel strips), seek directly to IFD0 with a
    // bounded 8 KiB slice before invoking `createImageBitmap`!
    const littleEndian = head[0] === 0x49 && head[1] === 0x49;
    const bigEndian = head[0] === 0x4d && head[1] === 0x4d;
    if (littleEndian || bigEndian) {
      const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
      if (view.getUint16(2, littleEndian) === 42) {
        const ifdOffset = view.getUint32(4, littleEndian);
        const totalSize =
          typeof blob.size === "number" && Number.isFinite(blob.size)
            ? blob.size
            : 0;
        if (
          ifdOffset >= head.byteLength &&
          (totalSize === 0 || ifdOffset < totalSize) &&
          typeof blob.slice === "function"
        ) {
          const ifdSlice = await readBlobHeadBytes(blob, ifdOffset, 8192);
          if (ifdSlice && ifdSlice.byteLength >= 2) {
            const sliceView = new DataView(
              ifdSlice.buffer,
              ifdSlice.byteOffset,
              ifdSlice.byteLength,
            );
            return parseTiffIfdDimensionsAt(
              ifdSlice,
              sliceView,
              0,
              littleEndian,
            );
          }
        }
      }
    }
  }
  return null;
}

/**
 * Issue 5, R4-M6 & R5-M15: Converts Windows/macOS clipboard `image/bmp` or
 * `image/tiff` blobs to lossless `image/png` via an offscreen `<canvas>` when
 * supported, parsing BMP/TIFF header dimensions BEFORE `createImageBitmap()`
 * and enforcing `<= 8192` px per side / `<= 64_000_000` total pixels pre-decode
 * so decompression bombs never reach the raster decoder!
 */
export async function convertImageBlobToPngIfNeeded(
  blob: WebBlobLike,
  mimeType: string,
): Promise<{ readonly blob: WebBlobLike; readonly mimeType: string }> {
  const normalizedMime = mimeType.trim().toLowerCase();
  if (!CONVERTIBLE_RASTER_IMAGE_MIME_RE.test(normalizedMime)) {
    return { blob, mimeType: normalizedMime || "image/png" };
  }
  if (
    typeof blob.size === "number" &&
    Number.isFinite(blob.size) &&
    blob.size > MAX_EAGER_CLIPBOARD_BYTES
  ) {
    return { blob, mimeType: normalizedMime };
  }
  const globals = getWebGlobals();
  if (
    typeof globals.createImageBitmap !== "function" ||
    typeof globals.document?.createElement !== "function"
  ) {
    return { blob, mimeType: normalizedMime };
  }
  // R5-M15 / R6-M14: Strictly require parsed BMP/TIFF header dimensions within
  // caps BEFORE createImageBitmap() — fail closed whenever header dimensions
  // are unreadable (`null`) or exceed caps!
  const headerDims = await inspectConvertibleRasterHeaderDimensions(
    blob,
    normalizedMime,
  );
  if (
    headerDims === null ||
    !isDecodedRasterWithinCaps(headerDims.width, headerDims.height)
  ) {
    return { blob, mimeType: normalizedMime };
  }
  let bitmap: WebImageBitmapLike | null = null;
  try {
    bitmap = await globals.createImageBitmap(blob);
    if (!bitmap || !isDecodedRasterWithinCaps(bitmap.width, bitmap.height)) {
      return { blob, mimeType: normalizedMime };
    }
    const canvas = globals.document.createElement("canvas") as
      | WebCanvasLike
      | null
      | undefined;
    if (!canvas || typeof canvas.getContext !== "function") {
      return { blob, mimeType: normalizedMime };
    }
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx2d = canvas.getContext("2d") as WebCanvas2dContextLike | null;
    if (!ctx2d || typeof ctx2d.drawImage !== "function") {
      return { blob, mimeType: normalizedMime };
    }
    ctx2d.drawImage(bitmap, 0, 0);
    if (typeof canvas.toBlob !== "function") {
      return { blob, mimeType: normalizedMime };
    }
    const pngBlob = await new Promise<WebBlobLike | null>((resolve) => {
      try {
        canvas.toBlob!((result) => resolve(result), "image/png");
      } catch {
        resolve(null);
      }
    });
    if (pngBlob && (pngBlob.size ?? 0) > 0) {
      return { blob: pngBlob, mimeType: "image/png" };
    }
  } catch {
    // Graceful fallback to original bytes when bitmap decoding is unavailable.
  } finally {
    try {
      bitmap?.close?.();
    } catch {
      // Ignore bitmap close errors.
    }
  }
  return { blob, mimeType: normalizedMime };
}

function isConvertibleRasterImageFile(file: ImportedTerminalFile): boolean {
  const mime = file.mimeType.trim().toLowerCase();
  if (CONVERTIBLE_RASTER_IMAGE_MIME_RE.test(mime)) {
    return true;
  }
  return (
    (!mime || mime === "application/octet-stream") &&
    CONVERTIBLE_RASTER_IMAGE_EXT_RE.test(file.name)
  );
}

function inferConvertibleMimeForFile(file: ImportedTerminalFile): string {
  const mime = file.mimeType.trim().toLowerCase();
  if (CONVERTIBLE_RASTER_IMAGE_MIME_RE.test(mime)) {
    return mime;
  }
  return /\.tiff?$/i.test(file.name) ? "image/tiff" : "image/bmp";
}

function createBlobFromUint8Array(
  bytes: Uint8Array,
  mimeType: string,
): WebBlobLike {
  const BlobCtor = getWebGlobals().Blob;
  if (typeof BlobCtor === "function") {
    try {
      return new BlobCtor([bytes], { type: mimeType });
    } catch {
      // Fall back to lightweight WebBlobLike wrapper below.
    }
  }
  return {
    size: bytes.byteLength,
    type: mimeType,
    arrayBuffer: async () => bytes.slice().buffer,
    slice: (start?: number, end?: number) => {
      const s = Math.max(0, start ?? 0);
      const e = Math.min(bytes.byteLength, end ?? bytes.byteLength);
      const sub = bytes.subarray(s, Math.max(s, e));
      return {
        arrayBuffer: async () => sub.slice().buffer,
      };
    },
  };
}

/**
 * R4-M6: Applies the shared BMP/TIFF-to-PNG converter (`convertImageBlobToPngIfNeeded`)
 * to native `paste` `File`s (not only `navigator.clipboard.read()` blobs), while
 * preserving filenames, local paths, and batch byte caps.
 */
export async function convertImportedFilesToPngIfNeeded(
  files: readonly ImportedTerminalFile[],
): Promise<ImportedTerminalFile[]> {
  if (files.length === 0) {
    return [];
  }
  const results: ImportedTerminalFile[] = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]!;
    if (
      !isConvertibleRasterImageFile(file) ||
      file.size > MAX_EAGER_CLIPBOARD_BYTES ||
      i >= MAX_IMPORT_BATCH_FILES
    ) {
      results.push(file);
      continue;
    }
    try {
      const readLen = file.size > 0 ? file.size : MAX_EAGER_CLIPBOARD_BYTES + 1;
      const rawBytes = await file.readSlice(0, readLen);
      if (
        rawBytes.byteLength === 0 ||
        rawBytes.byteLength > MAX_EAGER_CLIPBOARD_BYTES
      ) {
        results.push(file);
        continue;
      }
      const sourceMime = inferConvertibleMimeForFile(file);
      const sourceBlob = createBlobFromUint8Array(rawBytes, sourceMime);
      const converted = await convertImageBlobToPngIfNeeded(
        sourceBlob,
        sourceMime,
      );
      if (converted.mimeType === "image/png" && converted.blob !== sourceBlob) {
        const baseName = file.name.replace(/\.(?:bmp|tiff?)$/i, "");
        const pngName = baseName
          ? `${baseName}.png`
          : inferDefaultFileNameForMime("image/png", i);
        const wrapped = wrapBlobForImport(converted.blob, "image/png", i);
        results.push({
          ...wrapped,
          name: pngName,
          localPath: null,
        });
        continue;
      }
    } catch {
      // Keep original file if BMP/TIFF decoding fails.
    }
    results.push(file);
  }
  return results;
}

export const MAX_CLIPBOARD_TEXT_BYTES = 1024 * 1024;
const FILE_FINGERPRINT_CHUNK_BYTES = 256 * 1024;

/**
 * R7-M11: Computes a whole-file SHA-256 digest (`sha256\0size\0mime\0hex`) via
 * Web Crypto `computeSha256Hex` after post-conversion normalization so:
 * - Two different screenshots pasted back-to-back within 300ms (even with
 *   identical `image.png` name/size/MIME and identical head/tail bytes) are
 *   NEVER falsely swallowed,
 * - A delayed native `paste` / `beforeinput(insertFromPaste)` of the exact same
 *   screenshot IS deduped against an async `navigator.clipboard.read()` commit
 *   (including BMP/TIFF converted to PNG), AND
 * - If Web Crypto digest is unavailable (uncertain identity), returns `null` so
 *   dedup preserves BOTH events rather than falsely suppressing!
 */
export async function computeImportedFileFingerprint(
  file: ImportedTerminalFile,
): Promise<string | null> {
  const subtle = getWebGlobals().crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") {
    return null;
  }
  const safeSize =
    typeof file.size === "number" && Number.isFinite(file.size) && file.size > 0
      ? Math.floor(file.size)
      : 0;
  if (safeSize <= 0 || safeSize > MAX_IMPORT_BATCH_BYTES) {
    return null;
  }
  const normalizedMime = file.mimeType.trim().toLowerCase();
  try {
    let fullBytes: Uint8Array;
    if (safeSize <= FILE_FINGERPRINT_CHUNK_BYTES) {
      fullBytes = await file.readSlice(0, safeSize);
    } else {
      const assembled = new Uint8Array(safeSize);
      let offset = 0;
      while (offset < safeSize) {
        const chunkLen = Math.min(FILE_FINGERPRINT_CHUNK_BYTES, safeSize - offset);
        const chunk = await file.readSlice(offset, chunkLen);
        if (chunk.byteLength === 0) {
          break;
        }
        const copyLen = Math.min(chunk.byteLength, safeSize - offset);
        assembled.set(chunk.subarray(0, copyLen), offset);
        offset += copyLen;
      }
      fullBytes = offset === safeSize ? assembled : assembled.subarray(0, offset);
    }
    if (fullBytes.byteLength === 0) {
      return null;
    }
    const digest = await computeSha256Hex(fullBytes);
    if (!digest) {
      return null;
    }
    return `sha256\0${fullBytes.byteLength}\0${normalizedMime}\0${digest}`;
  } catch {
    return null;
  }
}

export async function computeImportedFilesFingerprints(
  files: readonly ImportedTerminalFile[],
): Promise<string[] | null> {
  if (files.length === 0) {
    return null;
  }
  const out: string[] = [];
  for (let i = 0; i < files.length && i < MAX_IMPORT_BATCH_FILES; i += 1) {
    const fp = await computeImportedFileFingerprint(files[i]!);
    if (fp === null) {
      return null;
    }
    out.push(fp);
  }
  return out;
}

function fileFingerprintsMatch(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  if (!a || !b || a.length === 0 || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Issue 5 / R6-M14: Reads `image/*` items from `navigator.clipboard.read()`.
 * Inspects image MIME types and enforces batch file/byte caps BEFORE reading
 * `text/plain`, and slices any `text/plain` blob read to `MAX_CLIPBOARD_TEXT_BYTES`
 * (1 MiB) so oversized clipboard prose never causes unbounded allocations.
 */
export async function readClipboardImagesFromNavigator(
  clipboard: WebClipboardLike | null | undefined = getWebGlobals().navigator
    ?.clipboard,
): Promise<ImportedTerminalFile[]> {
  if (!clipboard || typeof clipboard.read !== "function") {
    return [];
  }
  let items: readonly WebClipboardItemLike[];
  try {
    items = await clipboard.read();
  } catch {
    return [];
  }
  if (!items || items.length === 0) {
    return [];
  }

  const imported: ImportedTerminalFile[] = [];
  let totalBatchBytes = 0;
  for (let i = 0; i < items.length; i += 1) {
    // R5-M15 / R6-M14: Enforce file-count & total-byte caps BEFORE reading further items.
    if (
      imported.length >= MAX_IMPORT_BATCH_FILES ||
      totalBatchBytes >= MAX_IMPORT_BATCH_BYTES
    ) {
      break;
    }
    const item = items[i];
    if (!item || !Array.isArray(item.types) || typeof item.getType !== "function") {
      continue;
    }
    const lowerMap = new Map<string, string>();
    for (const rawType of item.types) {
      if (typeof rawType === "string" && rawType.trim().length > 0) {
        const lower = rawType.trim().toLowerCase();
        if (!lowerMap.has(lower)) {
          lowerMap.set(lower, rawType);
        }
      }
    }
    let chosenType: string | null = null;
    for (const preferred of CLIPBOARD_IMAGE_MIME_PRIORITY) {
      const exact = lowerMap.get(preferred);
      if (exact) {
        chosenType = exact;
        break;
      }
    }
    if (!chosenType) {
      for (const [lower, original] of lowerMap) {
        if (lower.startsWith("image/")) {
          chosenType = original;
          break;
        }
      }
    }
    if (!chosenType) {
      continue;
    }

    try {
      // R6-M14: Inspect image blob & enforce batch byte caps BEFORE reading text/plain!
      const rawBlob = await item.getType(chosenType);
      const rawSize =
        typeof rawBlob.size === "number" &&
        Number.isFinite(rawBlob.size) &&
        rawBlob.size >= 0
          ? Math.floor(rawBlob.size)
          : 0;
      if (
        rawSize > MAX_IMPORT_BATCH_BYTES ||
        totalBatchBytes + rawSize > MAX_IMPORT_BATCH_BYTES
      ) {
        break;
      }

      // If the same clipboard item ALSO carries multi-line plain-text prose
      // (e.g. rich document copy), defer to text paste rather than importing a thumbnail.
      // Slice text/plain reads strictly to MAX_CLIPBOARD_TEXT_BYTES (1 MiB)!
      const plainType = lowerMap.get("text/plain");
      if (plainType) {
        try {
          const textBlob = await item.getType(plainType);
          const textSize =
            typeof textBlob.size === "number" &&
            Number.isFinite(textBlob.size) &&
            textBlob.size >= 0
              ? Math.floor(textBlob.size)
              : 0;
          if (
            typeof textBlob.slice !== "function" &&
            textSize > MAX_CLIPBOARD_TEXT_BYTES
          ) {
            // Unsliceable > 1 MiB text/plain blob: avoid reading unbounded memory; skip thumbnail.
            continue;
          }
          const boundedTextBlob =
            typeof textBlob.slice === "function"
              ? textBlob.slice(0, MAX_CLIPBOARD_TEXT_BYTES)
              : textBlob;
          const textAb = await boundedTextBlob.arrayBuffer();
          const plainText = createUtf8StreamDecoder().decode(
            new Uint8Array(textAb),
          );
          if (isMultiLineProse(plainText)) {
            continue;
          }
        } catch {
          // Proceed with image extraction when text/plain cannot be read.
        }
      }

      const converted = await convertImageBlobToPngIfNeeded(
        rawBlob,
        chosenType,
      );
      const wrapped = wrapBlobForImport(
        converted.blob,
        converted.mimeType,
        imported.length,
      );
      if (totalBatchBytes + wrapped.size > MAX_IMPORT_BATCH_BYTES) {
        break;
      }
      totalBatchBytes += wrapped.size;
      imported.push(wrapped);
    } catch {
      // Skip unreadable clipboard item.
    }
  }
  return imported;
}

/**
 * R5-M17: Strictly validates that a document-level keyboard/paste fallback event
 * occurred only while focus is neutral (`activeElement` is null, `document.body`,
 * or `document.documentElement`) AND `event.target` is `document`, `body`, `html`,
 * or null — so pressing Ctrl+V / pasting while ANY Paseo button or UI control has
 * focus NEVER steals focus or pastes into the shell!
 */
export function isUnfocusedDocumentFallbackTarget(
  target: WebEventTargetLike | null | undefined,
  activeElement: WebEventTargetLike | null | undefined,
  doc: WebDocumentLike | null | undefined,
): boolean {
  const body = doc?.body ?? null;
  const docEl = doc?.documentElement ?? null;
  const isRootOrNull = (
    node: WebEventTargetLike | null | undefined,
  ): boolean => {
    if (node == null) {
      return true;
    }
    if (
      node === (doc as unknown as WebEventTargetLike) ||
      (body !== null && node === body) ||
      (docEl !== null && node === docEl)
    ) {
      return true;
    }
    const tag =
      typeof node.tagName === "string" ? node.tagName.toUpperCase() : "";
    return tag === "BODY" || tag === "HTML";
  };
  return isRootOrNull(activeElement) && isRootOrNull(target);
}

/**
 * R4-M12: Neutralizes ALL `\x1b` (`ESC`) bytes (after removing any explicit
 * bracketed paste delimiters `\x1b[200~` / `\x1b[201~`) so pasted text or split
 * fragments can NEVER escape or recombine into a bracketed paste terminator!
 */
export function sanitizeBracketedPasteText(text: string): string {
  if (!text) {
    return "";
  }
  return text.replace(/\x1b\[20[01]~/g, "").replace(/\x1b/g, "");
}

/**
 * Encodes plain clipboard text for PTY injection, wrapping in bracketed paste
 * sequences (`ESC[200~...ESC[201~`) when active and neutralizing ALL embedded
 * `\x1b` (`ESC`) bytes to prevent paste-escape injection.
 */
export function encodePasteTextForTerminal(
  text: string,
  bracketedPasteEnabled: boolean = false,
): string {
  if (!text) {
    return "";
  }
  if (bracketedPasteEnabled) {
    const safe = sanitizeBracketedPasteText(text);
    return `\x1b[200~${safe}\x1b[201~`;
  }
  return text.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
}

/**
 * Issue 5: Extracts clipboard or drag-and-drop files from `DataTransfer`.
 * In clipboard mode (`ignoreWhenPlainTextPresent: true`):
 * - Checks `image/*` items FIRST even when single-line `text/plain` (filename,
 *   path, or URL from macOS Paste/Maccy/Raycast/CleanShot/Snipaste/Finder or
 *   Windows Explorer/Snipaste/ShareX/Chrome Copy Image) is present — only
 *   deferring to text paste when `text/plain` is multi-line prose (`\n`)!
 * - For non-image files (e.g. `.pdf`/`.txt` copied in Finder/Explorer), imports
 *   when `text/plain` is empty or matches the copied filename(s).
 */
export function extractImportedFilesFromDataTransfer(
  dataTransfer: WebDataTransferLike | null | undefined,
  options?: {
    readonly ignoreWhenPlainTextPresent?: boolean;
    readonly eagerRead?: boolean;
  },
): {
  readonly files: ImportedTerminalFile[];
  readonly uriPaths: string[];
} {
  if (!dataTransfer) {
    return { files: [], uriPaths: [] };
  }

  interface CollectedRawFile {
    readonly file: WebFileLike;
    readonly itemType?: string;
  }

  const collected: CollectedRawFile[] = [];
  const seenFiles = new Set<WebFileLike>();
  const items = dataTransfer.items;
  if (items && items.length > 0) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item && item.kind === "file" && typeof item.getAsFile === "function") {
        const file = item.getAsFile();
        if (file && !seenFiles.has(file)) {
          seenFiles.add(file);
          collected.push({ file, itemType: item.type });
        }
      }
    }
  }
  if (
    collected.length === 0 &&
    dataTransfer.files &&
    dataTransfer.files.length > 0
  ) {
    for (let i = 0; i < dataTransfer.files.length; i += 1) {
      const file = dataTransfer.files[i];
      if (file && !seenFiles.has(file)) {
        seenFiles.add(file);
        collected.push({ file });
      }
    }
  }

  const wrapEntriesForImport = (
    entries: readonly CollectedRawFile[],
  ): ImportedTerminalFile[] => {
    const wantEager = Boolean(options?.eagerRead);
    const totalDeclaredBytes = entries.reduce(
      (sum, entry) =>
        sum +
        (typeof entry.file.size === "number" &&
        Number.isFinite(entry.file.size) &&
        entry.file.size > 0
          ? Math.floor(entry.file.size)
          : 0),
      0,
    );
    const allowEager =
      wantEager &&
      entries.length <= MAX_IMPORT_BATCH_FILES &&
      totalDeclaredBytes <= MAX_IMPORT_BATCH_BYTES;
    return entries.map((entry, idx) =>
      wrapWebFileForImport(
        entry.file,
        idx,
        entry.itemType,
        allowEager ? { eagerRead: true } : undefined,
      ),
    );
  };

  if (options?.ignoreWhenPlainTextPresent) {
    const plainText = dataTransfer.getData?.("text/plain") ?? "";
    const trimmedPlain = plainText.trim();
    const imageEntries = collected.filter((entry) =>
      isImageFileLike(entry.file, entry.itemType),
    );
    if (imageEntries.length > 0) {
      if (isMultiLineProse(trimmedPlain)) {
        return { files: [], uriPaths: [] };
      }
      return {
        files: wrapEntriesForImport(imageEntries),
        uriPaths: [],
      };
    }

    if (
      collected.length === 0 ||
      !doesPlainTextMatchFileNames(
        trimmedPlain,
        collected.map((entry) => entry.file),
      )
    ) {
      return { files: [], uriPaths: [] };
    }
    return {
      files: wrapEntriesForImport(collected),
      uriPaths: [],
    };
  }

  const files = wrapEntriesForImport(collected);
  const uriText = dataTransfer.getData?.("text/uri-list") ?? "";
  const uriPaths = uriText ? extractFilePathsFromUriList(uriText) : [];
  return { files, uriPaths };
}

export function extractClipboardFilesFromDataTransfer(
  clipboardData: WebDataTransferLike | null | undefined,
): {
  readonly files: ImportedTerminalFile[];
  readonly uriPaths: string[];
} {
  return extractImportedFilesFromDataTransfer(clipboardData, {
    ignoreWhenPlainTextPresent: true,
    eagerRead: true,
  });
}

/**
 * M1: Tracks DEC private mode 2026 synchronized output (`\x1b[?2026h` enable,
 * `\x1b[?2026l` disable, `\x1bc` RIS reset) across arbitrary chunk splits using
 * a 16-char unmatched tail buffer so the frame-progress watchdog never false-fires
 * while an app holds rendering for synchronized redraws.
 */
export function updateSynchronizedOutputState(
  prev: SynchronizedOutputState,
  chunk: string,
  nowMs: number,
): SynchronizedOutputState {
  if (!chunk) {
    return prev;
  }
  const combined = prev.tail + chunk;
  let active = prev.active;
  let sinceMs = prev.sinceMs;
  let lastMatchEnd = 0;
  const re = /\x1b\[\?2026([hl])|\x1bc/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(combined)) !== null) {
    lastMatchEnd = match.index + match[0].length;
    if (match[1] === "h") {
      if (!active) {
        sinceMs = nowMs;
      }
      active = true;
    } else {
      active = false;
      sinceMs = 0;
    }
  }
  const remainder = lastMatchEnd > 0 ? combined.slice(lastMatchEnd) : combined;
  const tail = remainder.length > 16 ? remainder.slice(-16) : remainder;
  return { active, sinceMs, tail };
}

export function normalizeLocalFontName(name: string): string {
  const trimmed = name.trim();
  if (NERD_SYMBOLS_FONT_NAME_RE.test(trimmed)) {
    return CANONICAL_NERD_SYMBOLS_FONT_NAME;
  }
  if (NOTO_EMOJI_FONT_NAME_RE.test(trimmed)) {
    return CANONICAL_EMOJI_FONT_NAME;
  }
  return trimmed;
}

export function hasPrimaryLocalFont(
  loadedFonts: readonly LocalFontBuffer[],
): boolean {
  return loadedFonts.some(
    (font) =>
      font.kind === "primary" ||
      (font.kind === undefined &&
        !NERD_SYMBOLS_FONT_NAME_RE.test(font.name) &&
        !NOTO_EMOJI_FONT_NAME_RE.test(font.name)),
  );
}

function fontSortRank(font: LocalFontBuffer): number {
  if (font.kind === "primary") {
    return 0;
  }
  if (NERD_SYMBOLS_FONT_NAME_RE.test(font.name)) {
    return 1;
  }
  if (font.kind === "emoji" || NOTO_EMOJI_FONT_NAME_RE.test(font.name)) {
    return 2;
  }
  if (font.kind === "symbol") {
    return 3;
  }
  if (font.kind === "cjk") {
    return 4;
  }
  return 0;
}

/**
 * R7-H4: Pass full-span `ArrayBuffer` directly to `restty` when safe
 * (`byteOffset === 0 && byteLength === buffer.byteLength && buffer instanceof ArrayBuffer`)
 * so `restty`'s `runtime-io-utils.ts` takes the zero-copy `ArrayBuffer` branch
 * instead of cloning every font buffer via `Uint8Array` view slicing.
 */
function toZeroCopyResttyFontData(bytes: Uint8Array): ArrayBuffer | Uint8Array {
  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes.buffer;
  }
  return bytes;
}

export function ensureLocalOnlyFonts(
  loadedFonts: readonly LocalFontBuffer[],
  preferredFamily: string,
): ResttyFontInput[] {
  const family = preferredFamily.trim() || "monospace";
  if (loadedFonts.length === 0) {
    return [{ family, local: "require" }];
  }

  const hasExplicitKinds = loadedFonts.some((font) => font.kind !== undefined);
  const orderedFonts = hasExplicitKinds
    ? loadedFonts
        .map((font, index) => ({ font, index, rank: fontSortRank(font) }))
        .sort((a, b) => a.rank - b.rank || a.index - b.index)
        .map((entry) => entry.font)
    : loadedFonts;

  const entries: ResttyFontInput[] = orderedFonts.map((font) => ({
    data: toZeroCopyResttyFontData(font.data),
    name: normalizeLocalFontName(font.name),
  }));

  if (!hasPrimaryLocalFont(loadedFonts)) {
    entries.unshift({ family, local: "require" });
  }
  return entries;
}

function hasClassToken(className: string | undefined, token: string): boolean {
  if (!className) {
    return false;
  }
  return className.split(/\s+/).includes(token);
}

function isInsideExcludedControl(
  target: WebEventTargetLike | null | undefined,
  container: WebElementLike | null | undefined,
  selector: string,
  paneContainer?: WebElementLike | null,
): boolean {
  if (!target || typeof target.closest !== "function") {
    return false;
  }
  const matched = target.closest(selector);
  if (!matched) {
    return false;
  }
  // Never exclude the terminal surface root itself, the restty pane wrapper,
  // or any outer host ancestor above container (e.g. if restty attaches a
  // search-enabled class/attribute to root or pane when searchUi is enabled).
  if (container && matched === container) {
    return false;
  }
  if (paneContainer && matched === paneContainer) {
    return false;
  }
  const matchedEl = matched as WebElementLike;
  if (
    container &&
    typeof matchedEl.contains === "function" &&
    matchedEl.contains(container)
  ) {
    return false;
  }
  return true;
}

function resolvePaneImeTarget(
  pane: ResttyPaneDomLike | null | undefined,
  container: WebElementLike | null | undefined,
): WebElementLike | null {
  const isAllowed = (el: WebElementLike | null | undefined): el is WebElementLike => {
    if (!el) {
      return false;
    }
    if (container?.contains && !container.contains(el)) {
      return false;
    }
    if (
      isInsideExcludedControl(
        el,
        container,
        "[class*='search'], [data-restty-search], [role='dialog'], [role='menu']",
        pane?.container,
      )
    ) {
      return false;
    }
    return true;
  };
  if (isAllowed(pane?.imeInput)) {
    return pane.imeInput;
  }
  if (
    isAllowed(pane?.focusTarget) &&
    pane.focusTarget.tagName?.toUpperCase() !== "CANVAS"
  ) {
    return pane.focusTarget;
  }
  const fromPane = pane?.container?.querySelector?.("textarea");
  if (isAllowed(fromPane)) {
    return fromPane;
  }
  const fromContainer = container?.querySelector?.(
    "textarea.ghostty-ime-input, textarea.restty-pane-ime-input, textarea.pane-ime-input, textarea.restty-ime-input, textarea",
  );
  if (isAllowed(fromContainer)) {
    return fromContainer;
  }
  return null;
}

/**
 * Returns true only when the keyboard event target belongs to this terminal's
 * IME input or pane canvas, and explicitly excludes search inputs and non-terminal controls.
 */
export function isTerminalKeyTarget(
  target: WebEventTargetLike | null | undefined,
  container: WebElementLike | null | undefined,
  knownImeTarget?: WebEventTargetLike | null,
  paneContainer?: WebElementLike | null,
): boolean {
  if (!target) {
    return false;
  }
  if (container?.contains && !container.contains(target)) {
    return false;
  }

  if (
    isInsideExcludedControl(
      target,
      container,
      "[class*='search'], [data-restty-search], [role='dialog'], [role='menu']",
      paneContainer,
    )
  ) {
    return false;
  }

  const tagName = target.tagName?.toUpperCase() ?? "";
  if (tagName === "SELECT" || tagName === "BUTTON" || tagName === "A") {
    return false;
  }

  if (knownImeTarget && target === knownImeTarget) {
    return true;
  }

  if (tagName === "INPUT") {
    return false;
  }

  const className =
    typeof target.className === "string" ? target.className : "";
  if (
    hasClassToken(className, "ghostty-ime-input") ||
    hasClassToken(className, "restty-pane-ime-input") ||
    hasClassToken(className, "pane-ime-input") ||
    hasClassToken(className, "restty-ime-input") ||
    hasClassToken(className, "ime-input")
  ) {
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

/**
 * Returns true when `target` is another editable input/textarea/contenteditable,
 * search bar, or modal dialog outside this terminal's own IME input — so
 * document-level clipboard-tool paste capture NEVER steals paste from Paseo's
 * command palette, search bar, settings inputs, or prompt composers.
 */
export function isExternalEditableTarget(
  target: WebEventTargetLike | null | undefined,
  container: WebElementLike | null | undefined,
  knownImeTarget?: WebEventTargetLike | null,
  paneContainer?: WebElementLike | null,
): boolean {
  if (!target) {
    return false;
  }
  if (knownImeTarget && target === knownImeTarget) {
    return false;
  }
  if (
    isInsideExcludedControl(
      target,
      container,
      "[class*='search'], [data-restty-search], [role='dialog'], [role='menu']",
      paneContainer,
    )
  ) {
    return true;
  }
  const tagName = target.tagName?.toUpperCase() ?? "";
  if (tagName === "INPUT" || tagName === "SELECT") {
    return true;
  }
  const className =
    typeof target.className === "string" ? target.className : "";
  if (tagName === "TEXTAREA") {
    const insideOwnContainer = Boolean(container?.contains?.(target));
    const isTerminalIme =
      insideOwnContainer &&
      (hasClassToken(className, "ghostty-ime-input") ||
        hasClassToken(className, "restty-pane-ime-input") ||
        hasClassToken(className, "pane-ime-input") ||
        hasClassToken(className, "restty-ime-input") ||
        hasClassToken(className, "ime-input"));
    return !isTerminalIme;
  }
  if (target.isContentEditable) {
    return true;
  }
  if (
    typeof target.closest === "function" &&
    target.closest(
      '[contenteditable="true"], [contenteditable=""], [role="textbox"]',
    )
  ) {
    return !isTerminalKeyTarget(
      target,
      container,
      knownImeTarget,
      paneContainer,
    );
  }
  return false;
}

interface MountedVisiblePaneEntry {
  readonly id: number;
  readonly isVisible: () => boolean;
}

let activeVisiblePaneId: number | null = null;
let nextVisiblePaneSeq = 1;
const mountedVisiblePanes = new Map<number, MountedVisiblePaneEntry>();

/**
 * R4-M11: Selects the active visibly rendered pane from the ordered mounted
 * pane registry. If the last-focused pane became hidden (e.g. Paseo
 * `RetainedPanel` `display:none`), falls back to the most-recently-focused
 * actually visible pane instead of blocking on the hidden tab!
 */
export function resolveActiveVisiblePane(): number | null {
  if (activeVisiblePaneId !== null) {
    const activeEntry = mountedVisiblePanes.get(activeVisiblePaneId);
    if (activeEntry) {
      try {
        if (activeEntry.isVisible()) {
          return activeEntry.id;
        }
      } catch {
        // Fall through to scan remaining mounted panes.
      }
    }
  }
  const ordered = [...mountedVisiblePanes.values()].reverse();
  for (const entry of ordered) {
    try {
      if (entry.isVisible()) {
        return entry.id;
      }
    } catch {
      // Ignore visibility probe errors.
    }
  }
  return null;
}

export function registerVisiblePaneForTests(
  isVisible: () => boolean,
  focus: boolean = true,
): { readonly id: number; readonly focus: () => void; readonly unregister: () => void } {
  const id = nextVisiblePaneSeq++;
  const entry: MountedVisiblePaneEntry = { id, isVisible };
  mountedVisiblePanes.set(id, entry);
  if (focus || activeVisiblePaneId === null) {
    activeVisiblePaneId = id;
  }
  return {
    id,
    focus: () => {
      if (mountedVisiblePanes.has(id)) {
        mountedVisiblePanes.delete(id);
        mountedVisiblePanes.set(id, entry);
        activeVisiblePaneId = id;
      }
    },
    unregister: () => {
      mountedVisiblePanes.delete(id);
      if (activeVisiblePaneId === id) {
        activeVisiblePaneId = resolveActiveVisiblePane();
      }
    },
  };
}

export function resetActiveVisiblePaneForTests(): void {
  activeVisiblePaneId = null;
  mountedVisiblePanes.clear();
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
    sessionEpoch,
    settings,
    paseoThemeColors,
    themeOverride,
    fontReloadKey,
    contextMenuLabels,
    loadFonts,
    onConnect,
    onSendInput,
    onResize,
    onDisconnect,
    onBackendChange,
    onRendererReady,
    onRendererError,
    onRendererContextLost,
    onSurfaceWidthChange,
    onFontWarning,
    onFontsLoadingChange,
    onFontsApplied,
    onFontsDisposed,
    onRendererFontsChange,
    onFontScaleOverridesChange,
    onImportFiles,
    onDragActiveChange,
  } = props;

  const containerRef = useRef<WebElementLike | null>(null);
  const resttyRef = useRef<Restty | null>(null);
  const activePaneDomRef = useRef<ResttyPaneDomLike | null>(null);
  const safeUpdateSizeRef = useRef<(force: boolean) => boolean>(() => false);
  const pasteWithImageSupportRef = useRef<() => Promise<boolean>>(
    async () => false,
  );
  const lastReportedGridRef = useRef<TerminalConnectInfo | null>(null);
  const observedTermSizeRef = useRef<TerminalConnectInfo | null>(null);
  const pendingRejectedGridRef = useRef<TerminalConnectInfo | null>(null);
  const hiddenMetricsDirtyRef = useRef<boolean>(false);
  const ptyCallbacksRef = useRef<PtyCallbacks | null>(null);
  const ptyConnectedRef = useRef<boolean>(false);
  const processingOutputDepthRef = useRef<number>(0);
  const suppressRepliesForCurrentChunkRef = useRef<boolean>(false);
  const suppressStaleImeSendRef = useRef<boolean>(false);
  const allowAutoRepliesRef = useRef<boolean>(true);
  const decoderRef = useRef<Utf8StreamDecoder>(createUtf8StreamDecoder());
  const syncOutputStateRef = useRef<SynchronizedOutputState>(
    INITIAL_SYNC_OUTPUT_STATE,
  );
  const terminalModeStateRef = useRef<TerminalModeState>(
    INITIAL_TERMINAL_MODE_STATE,
  );
  const zoomDeltaRef = useRef<number>(0);
  const pendingConnectDeferralRef = useRef<boolean>(false);
  const pendingChunksRef = useRef<PendingOutputEntry[]>([]);
  const pendingBytesRef = useRef<number>(0);
  const pendingShellRef = useRef<string | null>(null);
  const fontReconcilerRef = useRef<FontReconciler<LoadFontsResult> | null>(
    null,
  );
  const lastReportedBackendRef = useRef<string>("");
  const activeThemeIsDarkRef = useRef<boolean>(true);
  const lastValidFontsRef = useRef<LocalFontBuffer[]>([]);
  const lastAppliedCalibratedFontsRef = useRef<LocalFontBuffer[]>([]);
  const lastAppliedPrimaryBytesRef = useRef<Uint8Array | null>(null);
  const appliedEffectiveCjkScaleRef = useRef<number>(1.0);
  const resnapFontsForScaleRef = useRef<() => void>(() => undefined);
  const clearPressedKittyCodesRef = useRef<() => void>(() => undefined);
  const clearActivePasteGestureRef = useRef<() => void>(() => undefined);
  const markImeCompositionCancelledOnSwitchRef = useRef<
    (prevEpoch?: string) => void
  >(() => undefined);
  const activatePaneGlyphPolicyRef = useRef<() => void>(() => undefined);
  const internalSessionEpochRef = useRef<number>(0);

  const sessionEpochPropRef = useRef<string>(sessionEpoch ?? "");
  if (sessionEpochPropRef.current !== (sessionEpoch ?? "")) {
    const prevEpoch = `${sessionEpochPropRef.current}#${internalSessionEpochRef.current}`;
    sessionEpochPropRef.current = sessionEpoch ?? "";
    // R6-H4 / R7-H2 / R7-H3: Immediately mark any in-flight/armed paste gesture
    // and active IME composition as cancelled by session switch!
    clearActivePasteGestureRef.current();
    markImeCompositionCancelledOnSwitchRef.current(prevEpoch);
  }

  const getCurrentSessionEpoch = (): string =>
    `${sessionEpochPropRef.current}#${internalSessionEpochRef.current}`;

  const autoFocusRef = useRef<boolean>(autoFocus);
  autoFocusRef.current = autoFocus;

  const settingsRef = useRef<GhosttySettings>(settings);
  settingsRef.current = settings;

  const paseoThemeColorsRef = useRef<PaseoThemePaletteInput>(paseoThemeColors);
  paseoThemeColorsRef.current = paseoThemeColors;

  const themeOverrideRef = useRef<string | null | undefined>(themeOverride);
  themeOverrideRef.current = themeOverride;

  const contextMenuLabelsRef = useRef<TerminalContextMenuLabels>(
    contextMenuLabels ?? DEFAULT_CONTEXT_MENU_LABELS,
  );
  contextMenuLabelsRef.current =
    contextMenuLabels ?? DEFAULT_CONTEXT_MENU_LABELS;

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

  const onSurfaceWidthChangeRef = useRef(onSurfaceWidthChange);
  onSurfaceWidthChangeRef.current = onSurfaceWidthChange;

  const onFontWarningRef = useRef(onFontWarning);
  onFontWarningRef.current = onFontWarning;

  const onFontsLoadingChangeRef = useRef(onFontsLoadingChange);
  onFontsLoadingChangeRef.current = onFontsLoadingChange;

  const onFontsAppliedRef = useRef(onFontsApplied);
  onFontsAppliedRef.current = onFontsApplied;

  const onFontsDisposedRef = useRef(onFontsDisposed);
  onFontsDisposedRef.current = onFontsDisposed;

  const onRendererFontsChangeRef = useRef(onRendererFontsChange);
  onRendererFontsChangeRef.current = onRendererFontsChange;

  const onFontScaleOverridesChangeRef = useRef(onFontScaleOverridesChange);
  onFontScaleOverridesChangeRef.current = onFontScaleOverridesChange;

  const onImportFilesRef = useRef(onImportFiles);
  onImportFilesRef.current = onImportFiles;

  const onDragActiveChangeRef = useRef(onDragActiveChange);
  onDragActiveChangeRef.current = onDragActiveChange;

  const resolveCurrentThemeAndBg = () => {
    const curSettings = settingsRef.current;
    const curColors = paseoThemeColorsRef.current;
    const curOverride = themeOverrideRef.current;
    const theme = resolveGhosttyTheme(curSettings, curColors, curOverride);
    const bgHex = ghosttyColorToHex(
      theme.colors.background,
      curColors.surface0,
    );
    const label = resolveThemeLabel(curSettings, curOverride);
    return { theme, bgHex, label };
  };

  const readGlobalDpr = (): number => {
    const raw = getWebGlobals().devicePixelRatio;
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 1;
  };

  const syncFontHintTarget = (instance: Restty | null, dpr: number) => {
    if (!instance) {
      return;
    }
    const target = resolveFontHintTarget(dpr);
    try {
      (
        instance as unknown as {
          setFontHintTarget?: (value: GhosttyFontHintTarget) => void;
        }
      ).setFontHintTarget?.(target);
    } catch {
      // Ignore setFontHintTarget errors during teardown.
    }
    resnapFontsForScaleRef.current();
  };

  const applyCurrentTheme = (instance: Restty): string => {
    const { theme, bgHex, label } = resolveCurrentThemeAndBg();
    activeThemeIsDarkRef.current = isDarkThemeBgHex(bgHex);
    activatePaneGlyphPolicyRef.current();
    try {
      instance.applyTheme(theme, label);
    } catch {
      // Ignore applyTheme errors during teardown.
    }
    try {
      instance.setPaneStyleOptions?.({
        paneBackground: bgHex,
        splitBackground: bgHex,
        inactivePaneOpacity: 1,
        activePaneOpacity: 1,
      });
    } catch {
      // Ignore pane style sync errors during teardown.
    }
    enforceFullBleedPaneStyles(
      containerRef.current,
      activePaneDomRef.current,
      bgHex,
      { snapToDpr: readGlobalDpr() },
    );
    return bgHex;
  };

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
    syncOutputStateRef.current = updateSynchronizedOutputState(
      syncOutputStateRef.current,
      decoded,
      Date.now(),
    );
    const modeUpdate = updateTerminalModeStateWithReplies(
      terminalModeStateRef.current,
      decoded,
    );
    terminalModeStateRef.current = modeUpdate.state;
    const prevSuppress = suppressRepliesForCurrentChunkRef.current;
    processingOutputDepthRef.current += 1;
    suppressRepliesForCurrentChunkRef.current = prevSuppress || suppressReplies;
    try {
      callbacks.onData(decoded);
      if (
        modeUpdate.replies.length > 0 &&
        allowAutoRepliesRef.current &&
        !suppressRepliesForCurrentChunkRef.current &&
        ptyConnectedRef.current
      ) {
        for (const reply of modeUpdate.replies) {
          onSendInputRef.current(reply, { isEmulatorReply: true });
        }
      }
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
        const prevEpoch = getCurrentSessionEpoch();
        ptyConnectedRef.current = false;
        internalSessionEpochRef.current += 1;
        clearPressedKittyCodesRef.current();
        clearActivePasteGestureRef.current();
        markImeCompositionCancelledOnSwitchRef.current(prevEpoch);
        ptyCallbacksRef.current?.onDisconnect?.();
      },
      notifyExit(code: number): void {
        const prevEpoch = getCurrentSessionEpoch();
        ptyConnectedRef.current = false;
        internalSessionEpochRef.current += 1;
        clearPressedKittyCodesRef.current();
        clearActivePasteGestureRef.current();
        markImeCompositionCancelledOnSwitchRef.current(prevEpoch);
        ptyCallbacksRef.current?.onExit?.(code);
      },
      notifyError(message: string): void {
        ptyCallbacksRef.current?.onError?.(message);
      },
      resetDecoder(): void {
        const prevEpoch = getCurrentSessionEpoch();
        internalSessionEpochRef.current += 1;
        decoderRef.current.reset();
        syncOutputStateRef.current = INITIAL_SYNC_OUTPUT_STATE;
        terminalModeStateRef.current = INITIAL_TERMINAL_MODE_STATE;
        clearPressedKittyCodesRef.current();
        clearActivePasteGestureRef.current();
        markImeCompositionCancelledOnSwitchRef.current(prevEpoch);
        clearPendingOutput();
      },
      resetForReplay(): void {
        const prevEpoch = getCurrentSessionEpoch();
        internalSessionEpochRef.current += 1;
        decoderRef.current.reset();
        syncOutputStateRef.current = INITIAL_SYNC_OUTPUT_STATE;
        terminalModeStateRef.current = INITIAL_TERMINAL_MODE_STATE;
        clearPressedKittyCodesRef.current();
        clearActivePasteGestureRef.current();
        markImeCompositionCancelledOnSwitchRef.current(prevEpoch);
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
        return await pasteWithImageSupportRef.current();
      },
      isBracketedPasteEnabled(): boolean {
        return terminalModeStateRef.current.bracketedPaste;
      },
      isVisible(): boolean {
        return isContainerVisible(containerRef.current);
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
    let mountInitialized = false;
    let resizeObserver: WebResizeObserverLike | null = null;
    let devicePixelResizeObserver: WebResizeObserverLike | null = null;
    let intersectionObserver: WebIntersectionObserverLike | null = null;
    let resizeRafId: number | null = null;
    let postResumeHealthRafId: number | null = null;
    let unsubscribeRuntimeEvents: (() => void) | null = null;
    let attachedCanvas: WebCanvasLike | null = null;
    let attachedWebGlListener: ((event: WebCancelableEventLike) => void) | null =
      null;
    let instrumentedCanvas: WebCanvasLike | null = null;
    let originalCanvasGetContext: WebCanvasLike["getContext"] | null = null;
    let canvasHadOwnGetContext = false;
    let cancelVisibilityWait: (() => void) | null = null;
    let cancelFrameProbe: (() => void) | null = null;
    let wakeDriftInterval: ReturnType<typeof setInterval> | null = null;
    let windowListenersAttached = false;
    let dprMql: WebMediaQueryListLike | null = null;
    let dprChangeHandler: (() => void) | null = null;
    let activePaneRef: ResttyPaneDomLike | null = null;
    let activePaneLifecycleStateFn: (() => string) | null = null;
    let paneSessionController: PaneManagedRuntimeSessionController | null =
      null;
    let coreLostDuringInitReason: string | null = null;
    let isHiddenOrPaused = false;
    let recoveryEmitted = false;
    let pendingRecoveryReason: string | null = null;
    let lastReportedSurfaceWidth = 0;
    const trackedTimers = new Set<ReturnType<typeof setTimeout>>();
    const instrumentedContexts = new WeakSet<object>();
    const paneHealth = {
      drawFrameSeq: 0,
      instrumented: false,
      lastWebGpuConfig: null as unknown,
    };
    const macHost = isMacWebHost();

    lastReportedGridRef.current = null;
    observedTermSizeRef.current = null;
    pendingRejectedGridRef.current = null;
    hiddenMetricsDirtyRef.current = false;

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

    const reportSurfaceWidth = (rawWidth: number) => {
      if (
        !Number.isFinite(rawWidth) ||
        rawWidth < MIN_RENDERABLE_CONTAINER_PX
      ) {
        return;
      }
      const rounded = Math.round(rawWidth);
      if (rounded !== lastReportedSurfaceWidth) {
        lastReportedSurfaceWidth = rounded;
        onSurfaceWidthChangeRef.current?.(rounded);
      }
    };

    const evaluateCurrentVisibility = (): {
      readonly result: ContainerVisibilityResult;
      readonly rect: WebRectLike;
    } => {
      const rect = readElementRect(container);
      const result = evaluateContainerVisibility({
        documentVisibilityState: globals.document?.visibilityState,
        hasDisplayNoneAncestor: hasDisplayNoneAncestor(container),
        rectWidth: rect.width,
        rectHeight: rect.height,
        fontSize: settingsRef.current.fontSize,
      });
      return { result, rect };
    };

    const isContainerRenderable = (): boolean => {
      if (disposed || isHiddenOrPaused) {
        return false;
      }
      return evaluateCurrentVisibility().result.visible;
    };

    const readCurrentDpr = (): number =>
      typeof globals.devicePixelRatio === "number" &&
      Number.isFinite(globals.devicePixelRatio) &&
      globals.devicePixelRatio > 0
        ? globals.devicePixelRatio
        : 1;
    let lastObservedDpr = readCurrentDpr();

    const safeUpdateSize = (force: boolean): boolean => {
      const instance = resttyRef.current;
      if (disposed || !instance) {
        return false;
      }
      const { result, rect } = evaluateCurrentVisibility();
      if (!result.visible) {
        return false;
      }
      const currentDpr = readCurrentDpr();
      if (currentDpr !== lastObservedDpr) {
        lastObservedDpr = currentDpr;
        syncFontHintTarget(instance, currentDpr);
      }
      reportSurfaceWidth(rect.width);
      // Reset canvas CSS to 100% BEFORE updateSize() so restty measures the
      // true full-bleed container rect on growth/shrink, then snap immediately
      // AFTER updateSize() to exact 1:1 physical device pixels (Issue 4).
      enforceFullBleedPaneStyles(container, activePaneRef);
      try {
        instance.updateSize(force);
      } catch {
        return false;
      }
      snapPaneCanvasToPhysicalPixels(container, activePaneRef, currentDpr, rect);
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

    const stopFrameProbe = () => {
      cancelFrameProbe?.();
      cancelFrameProbe = null;
    };

    const getCurrentCoreLostReason = (): string | null => {
      if (coreLostDuringInitReason !== null) {
        return coreLostDuringInitReason;
      }
      const gen = paneSessionController?.getAcquiredCoreGeneration() ?? null;
      if (gen !== null) {
        return lostCoreGenerations.get(gen) ?? null;
      }
      return null;
    };

    const invalidateAcquiredCore = () => {
      const gen = paneSessionController?.getAcquiredCoreGeneration() ?? null;
      if (gen !== null) {
        invalidateManagedWebGpuSession(gen);
      }
    };

    const triggerAutoRecovery = (reason: string): boolean => {
      if (disposed || recoveryEmitted) {
        return false;
      }
      const { result } = evaluateCurrentVisibility();
      if (!result.visible) {
        pendingRecoveryReason = reason;
        return false;
      }
      const accepted = onRendererContextLostRef.current?.(reason);
      if (accepted === false) {
        pendingRecoveryReason = reason;
        return false;
      }
      recoveryEmitted = true;
      pendingRecoveryReason = null;
      stopFrameProbe();
      return true;
    };

    const reconcileHiddenMetrics = (instance: Restty): boolean => {
      if (!hiddenMetricsDirtyRef.current) {
        return true;
      }
      if (!evaluateCurrentVisibility().result.visible) {
        return false;
      }
      hiddenMetricsDirtyRef.current = false;
      observedTermSizeRef.current = null;
      try {
        instance.setFontSize(
          computeEffectiveFontSize(
            settingsRef.current.fontSize,
            zoomDeltaRef.current,
          ),
        );
      } catch {
        // Ignore font size re-application errors during teardown.
      }
      return safeUpdateSize(true);
    };

    const reconcileVisibleGridIfChanged = () => {
      if (!isContainerRenderable() || !ptyConnectedRef.current) {
        return;
      }
      const candidate =
        pendingRejectedGridRef.current ?? observedTermSizeRef.current;
      pendingRejectedGridRef.current = null;
      if (!candidate || candidate.cols < 10 || candidate.rows < 4) {
        return;
      }
      const last = lastReportedGridRef.current;
      if (last && last.cols === candidate.cols && last.rows === candidate.rows) {
        return;
      }
      lastReportedGridRef.current = {
        cols: candidate.cols,
        rows: candidate.rows,
      };
      onResizeRef.current(candidate.cols, candidate.rows);
    };

    const runPostResumeHealthCheck = () => {
      if (disposed || !resttyRef.current || recoveryEmitted) {
        return;
      }
      const { result } = evaluateCurrentVisibility();
      if (!result.visible) {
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

    /**
     * BR1-H1: Pane-scoped frame-progress watchdog. After a visible resume,
     * focus, visibilitychange, pageshow, or OS wake drift, verifies that an
     * instrumented GPU context actually emits draw/swapchain progress within a
     * bounded 3-rAF / 350ms window; if the render loop died silently, triggers
     * pane-scoped auto-recovery on the same PTY.
     */
    const probeFrameProgress = (
      reason: string,
      preservedBaselineSeq?: number,
      nudgedAfterHold: boolean = false,
    ) => {
      if (
        disposed ||
        !mountInitialized ||
        recoveryEmitted ||
        !paneHealth.instrumented ||
        cancelFrameProbe !== null
      ) {
        return;
      }
      if (!evaluateCurrentVisibility().result.visible) {
        return;
      }

      const baselineSeq = preservedBaselineSeq ?? paneHealth.drawFrameSeq;
      // R2-M8: If a release/redraw frame already painted during the DEC 2026
      // deferral window, resolve healthy immediately without false reload.
      if (
        preservedBaselineSeq !== undefined &&
        paneHealth.drawFrameSeq > baselineSeq
      ) {
        return;
      }

      // R2-M8: Once a DEC 2026 deferral timer fires after synchronized hold
      // ended and no frame has painted since baseline (idle pane), issue a
      // fresh buffer-preserving redraw nudge BEFORE counting check frames.
      let hasNudged = nudgedAfterHold;
      if (
        preservedBaselineSeq !== undefined &&
        !hasNudged &&
        resttyRef.current
      ) {
        const syncState = syncOutputStateRef.current;
        const now = Date.now();
        const holdStillActive =
          syncState.active && now - syncState.sinceMs < SYNC_OUTPUT_HOLD_MAX_MS;
        if (!holdStillActive) {
          applyCurrentTheme(resttyRef.current);
          hasNudged = true;
          if (paneHealth.drawFrameSeq > baselineSeq) {
            return;
          }
        }
      }

      let finished = false;
      let rafId: number | null = null;
      let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
      let remainingRafs = FRAME_WATCHDOG_RAF_STEPS;

      const cleanupProbe = () => {
        if (finished) {
          return;
        }
        finished = true;
        if (rafId !== null) {
          globals.cancelAnimationFrame?.(rafId);
          rafId = null;
        }
        if (fallbackTimer !== null) {
          clearTimeout(fallbackTimer);
          trackedTimers.delete(fallbackTimer);
          fallbackTimer = null;
        }
        if (cancelFrameProbe === cleanupProbe) {
          cancelFrameProbe = null;
        }
      };

      const checkStalled = () => {
        cleanupProbe();
        if (
          disposed ||
          !mountInitialized ||
          !resttyRef.current ||
          recoveryEmitted ||
          !paneHealth.instrumented
        ) {
          return;
        }
        if (!evaluateCurrentVisibility().result.visible) {
          return;
        }
        if (paneHealth.drawFrameSeq > baselineSeq) {
          return;
        }
        // M1 + R2-M8: Do not false-trigger stall recovery while DEC mode 2026
        // synchronized output (`\x1b[?2026h`) is legitimately holding draws;
        // preserve original baselineSeq across deferrals.
        const syncState = syncOutputStateRef.current;
        const now = Date.now();
        if (
          syncState.active &&
          now - syncState.sinceMs < SYNC_OUTPUT_HOLD_MAX_MS
        ) {
          const remainingMs = Math.max(
            50,
            SYNC_OUTPUT_HOLD_MAX_MS - (now - syncState.sinceMs) + 25,
          );
          scheduleTrackedTimer(remainingMs, () => {
            probeFrameProgress(reason, baselineSeq, hasNudged);
          });
          return;
        }
        invalidateAcquiredCore();
        triggerAutoRecovery(`Terminal render loop stalled after ${reason}`);
      };

      cancelFrameProbe = cleanupProbe;

      fallbackTimer = setTimeout(() => {
        if (fallbackTimer !== null) {
          trackedTimers.delete(fallbackTimer);
          fallbackTimer = null;
        }
        checkStalled();
      }, FRAME_WATCHDOG_FALLBACK_MS);
      trackedTimers.add(fallbackTimer);

      const raf = globals.requestAnimationFrame;
      if (typeof raf === "function") {
        const step = () => {
          rafId = null;
          if (finished || disposed) {
            return;
          }
          if (paneHealth.drawFrameSeq > baselineSeq) {
            cleanupProbe();
            return;
          }
          if (!evaluateCurrentVisibility().result.visible) {
            cleanupProbe();
            return;
          }
          remainingRafs -= 1;
          if (remainingRafs <= 0) {
            checkStalled();
            return;
          }
          rafId = raf(step);
        };
        rafId = raf(step);
      }
    };

    const probePaneLiveness = (reason: string) => {
      const instance = resttyRef.current;
      if (disposed || !instance || !mountInitialized) {
        return;
      }
      const { result, rect } = evaluateCurrentVisibility();
      if (!result.visible) {
        stopFrameProbe();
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

      reportSurfaceWidth(rect.width);
      const wasHiddenOrPaused = isHiddenOrPaused;
      isHiddenOrPaused = false;

      if (pendingRecoveryReason !== null) {
        const deferredReason = pendingRecoveryReason;
        if (triggerAutoRecovery(deferredReason)) {
          return;
        }
      }

      try {
        instance.setPaused?.(false);
      } catch {
        // Ignore resume errors during teardown.
      }

      if (hiddenMetricsDirtyRef.current) {
        reconcileHiddenMetrics(instance);
      } else {
        safeUpdateSize(false);
      }

      // BR1-M3 + BR1-L1: Buffer-preserving explicit redraw nudge via applyTheme.
      applyCurrentTheme(instance);
      reconcileVisibleGridIfChanged();

      const raf = globals.requestAnimationFrame;
      if (typeof raf === "function") {
        if (postResumeHealthRafId !== null) {
          globals.cancelAnimationFrame?.(postResumeHealthRafId);
        }
        postResumeHealthRafId = raf(() => {
          postResumeHealthRafId = null;
          if (!disposed) {
            safeUpdateSize(false);
            reconcileVisibleGridIfChanged();
            runPostResumeHealthCheck();
          }
        });
      } else {
        safeUpdateSize(false);
        reconcileVisibleGridIfChanged();
        runPostResumeHealthCheck();
      }

      if (wasHiddenOrPaused) {
        for (const delayMs of RESUME_SETTLE_DELAYS_MS) {
          scheduleTrackedTimer(delayMs, () => {
            safeUpdateSize(false);
            reconcileVisibleGridIfChanged();
          });
        }
      }

      probeFrameProgress(reason);
    };

    const syncVisibilityAndSize = (fitOnVisible: boolean = false) => {
      const instance = resttyRef.current;
      if (disposed || !instance || !mountInitialized) {
        return;
      }
      const { result, rect } = evaluateCurrentVisibility();
      if (!result.visible) {
        stopFrameProbe();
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

      reportSurfaceWidth(rect.width);
      const wasHiddenOrPaused = isHiddenOrPaused;
      isHiddenOrPaused = false;
      const currentDpr = readCurrentDpr();
      enforceFullBleedPaneStyles(container, activePaneRef, undefined, {
        snapToDpr: currentDpr,
        rect,
      });

      if (pendingRecoveryReason !== null) {
        const deferredReason = pendingRecoveryReason;
        if (triggerAutoRecovery(deferredReason)) {
          return;
        }
      }

      if (wasHiddenOrPaused) {
        probePaneLiveness("resume");
        return;
      }

      if (hiddenMetricsDirtyRef.current) {
        reconcileHiddenMetrics(instance);
        reconcileVisibleGridIfChanged();
        return;
      }

      const dprChanged = currentDpr !== lastObservedDpr;
      if (dprChanged) {
        lastObservedDpr = currentDpr;
        syncFontHintTarget(instance, currentDpr);
        armDprListener();
      }
      if (fitOnVisible || dprChanged) {
        scheduleSafeResize(false);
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
      const dpr = readCurrentDpr();
      try {
        const mql = globals.matchMedia(`(resolution: ${dpr}dppx)`);
        const onChange = () => {
          if (disposed) {
            return;
          }
          const nextDpr = readCurrentDpr();
          lastObservedDpr = nextDpr;
          syncFontHintTarget(resttyRef.current, nextDpr);
          armDprListener();
          scheduleSafeResize(false);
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

    const syncDprIfChanged = (): boolean => {
      if (disposed || !mountInitialized) {
        return false;
      }
      const currentDpr = readCurrentDpr();
      if (currentDpr === lastObservedDpr) {
        return false;
      }
      lastObservedDpr = currentDpr;
      syncFontHintTarget(resttyRef.current, currentDpr);
      armDprListener();
      scheduleSafeResize(false);
      return true;
    };

    const restorePaneCanvasGetContext = () => {
      if (instrumentedCanvas && originalCanvasGetContext !== null) {
        try {
          if (canvasHadOwnGetContext) {
            instrumentedCanvas.getContext = originalCanvasGetContext;
          } else {
            Reflect.deleteProperty(
              instrumentedCanvas as unknown as Record<string, unknown>,
              "getContext",
            );
          }
        } catch {
          // Ignore restoration errors on frozen/mock canvases.
        }
      }
      instrumentedCanvas = null;
      originalCanvasGetContext = null;
      canvasHadOwnGetContext = false;
    };

    /**
     * BR1-H1 & BR1-M1: Pane-scoped `canvas.getContext` instrumentation installed
     * strictly on THIS pane's `<canvas>` BEFORE `lifecycle.init()`. Wraps WebGPU
     * `configure` + `getCurrentTexture` (one inline self-heal retry before
     * pane-scoped invalidation/recovery) and WebGL2 draw/clear calls to track
     * real frame progress without touching global `window` error events.
     */
    const instrumentPaneCanvasGetContext = (
      pane: ResttyPaneDomLike | null,
    ) => {
      const canvas = resolvePaneCanvas(pane);
      if (!canvas || canvas === instrumentedCanvas) {
        return;
      }
      restorePaneCanvasGetContext();
      if (typeof canvas.getContext !== "function") {
        return;
      }

      const origGetContext = canvas.getContext;
      canvasHadOwnGetContext = Object.prototype.hasOwnProperty.call(
        canvas,
        "getContext",
      );
      originalCanvasGetContext = origGetContext;
      instrumentedCanvas = canvas;

      try {
        canvas.getContext = function wrappedPaneGetContext(
          this: unknown,
          contextId: string,
          options?: unknown,
        ): unknown {
          const ctx = origGetContext.call(this, contextId, options);
          if (!ctx || typeof ctx !== "object") {
            return ctx;
          }
          const normalizedId =
            typeof contextId === "string"
              ? contextId.trim().toLowerCase()
              : "";

          if (normalizedId === "webgpu") {
            if (!instrumentedContexts.has(ctx)) {
              instrumentedContexts.add(ctx);
              const gpuCtx = ctx as WebGpuCanvasContextLike;
              const origConfigure =
                typeof gpuCtx.configure === "function"
                  ? gpuCtx.configure
                  : null;
              const origGetCurrentTexture =
                typeof gpuCtx.getCurrentTexture === "function"
                  ? gpuCtx.getCurrentTexture
                  : null;

              if (origConfigure) {
                try {
                  gpuCtx.configure = function wrappedWebGpuConfigure(
                    this: unknown,
                    config: unknown,
                  ): void {
                    paneHealth.lastWebGpuConfig = config;
                    const cfgDevice = (
                      config as { readonly device?: WebGpuDeviceLike } | null
                    )?.device;
                    if (cfgDevice) {
                      instrumentWebGpuDeviceGlyphContrast(
                        cfgDevice,
                        () => activeThemeIsDarkRef.current,
                      );
                    }
                    return origConfigure.call(this, config);
                  };
                } catch {
                  // Ignore non-writable context properties.
                }
              }

              if (origGetCurrentTexture) {
                try {
                  gpuCtx.getCurrentTexture =
                    function wrappedWebGpuGetCurrentTexture(
                      this: unknown,
                    ): unknown {
                      try {
                        const texture = origGetCurrentTexture.call(this);
                        paneHealth.drawFrameSeq += 1;
                        return texture;
                      } catch (firstErr) {
                        if (
                          origConfigure &&
                          paneHealth.lastWebGpuConfig !== null
                        ) {
                          try {
                            origConfigure.call(
                              this,
                              paneHealth.lastWebGpuConfig,
                            );
                            const recovered = origGetCurrentTexture.call(this);
                            paneHealth.drawFrameSeq += 1;
                            return recovered;
                          } catch {
                            // Fall through to pane-scoped auto-recovery.
                          }
                        }
                        invalidateAcquiredCore();
                        triggerAutoRecovery(
                          "WebGPU surface acquisition failed",
                        );
                        throw firstErr;
                      }
                    };
                  paneHealth.instrumented = true;
                } catch {
                  // Ignore non-writable context properties.
                }
              }
            }
          } else if (normalizedId === "webgl2" || normalizedId === "webgl") {
            if (!instrumentedContexts.has(ctx)) {
              instrumentedContexts.add(ctx);
              const gl = ctx as WebGlCanvasContextLike;
              instrumentWebGl2GlyphContrast(
                gl,
                () => activeThemeIsDarkRef.current,
              );
              const drawMethods = [
                "clear",
                "drawArrays",
                "drawElements",
                "drawArraysInstanced",
                "drawElementsInstanced",
              ] as const;
              let wrappedAny = false;
              for (const methodName of drawMethods) {
                const origFn = gl[methodName];
                if (typeof origFn !== "function") {
                  continue;
                }
                try {
                  gl[methodName] = function wrappedWebGlDraw(
                    this: unknown,
                    ...args: unknown[]
                  ): unknown {
                    if (typeof gl.isContextLost === "function") {
                      try {
                        if (gl.isContextLost()) {
                          triggerAutoRecovery("WebGL context lost");
                          return undefined;
                        }
                      } catch {
                        // Ignore isContextLost inspection errors.
                      }
                    }
                    paneHealth.drawFrameSeq += 1;
                    return origFn.apply(this, args);
                  };
                  wrappedAny = true;
                } catch {
                  // Ignore non-writable context properties.
                }
              }
              if (wrappedAny) {
                paneHealth.instrumented = true;
              }
            }
          }
          return ctx;
        };
      } catch {
        instrumentedCanvas = null;
        originalCanvasGetContext = null;
        canvasHadOwnGetContext = false;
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
      if (!evaluateCurrentVisibility().result.visible) {
        syncVisibilityAndSize(false);
        return;
      }
      probePaneLiveness("visibility");
    };

    const paneInstanceId = nextVisiblePaneSeq++;
    const paneEntry: MountedVisiblePaneEntry = {
      id: paneInstanceId,
      isVisible: () =>
        !disposed &&
        resttyRef.current !== null &&
        isContainerVisible(container),
    };
    mountedVisiblePanes.set(paneInstanceId, paneEntry);
    if (autoFocusRef.current || activeVisiblePaneId === null) {
      activeVisiblePaneId = paneInstanceId;
    }

    const markPaneActive = () => {
      if (!disposed && mountedVisiblePanes.has(paneInstanceId)) {
        mountedVisiblePanes.delete(paneInstanceId);
        mountedVisiblePanes.set(paneInstanceId, paneEntry);
        activeVisiblePaneId = paneInstanceId;
      }
    };

    const isThisActiveVisiblePane = (): boolean => {
      if (disposed || !resttyRef.current) {
        return false;
      }
      if (!isContainerVisible(container)) {
        return false;
      }
      return resolveActiveVisiblePane() === paneInstanceId;
    };

    const focusImeInputIfUnfocused = () => {
      const imeEl = resolvePaneImeTarget(activePaneRef, container);
      if (imeEl && typeof imeEl.focus === "function") {
        try {
          if (globals.document?.activeElement !== imeEl) {
            imeEl.focus();
          }
        } catch {
          // Ignore focus errors in headless mocks.
        }
      }
    };

    // R4-M11: On window.focus, ONLY refocus imeInput when document.activeElement
    // is null or document.body (NEVER pull focus from a Paseo button/link/input!).
    const handleWindowFocus = () => {
      probePaneLiveness("focus");
      if (!isThisActiveVisiblePane()) {
        return;
      }
      const activeEl = globals.document?.activeElement ?? null;
      if (activeEl === null || activeEl === globals.document?.body) {
        focusImeInputIfUnfocused();
      }
    };

    const handleWindowPageShow = () => {
      probePaneLiveness("pageshow");
    };

    const handleWindowPageHide = () => {
      const instance = resttyRef.current;
      if (disposed || !instance) {
        return;
      }
      stopFrameProbe();
      if (!isHiddenOrPaused) {
        isHiddenOrPaused = true;
        try {
          instance.setPaused?.(true);
        } catch {
          // Ignore pause errors during pagehide.
        }
      }
    };

    const waitUntilContainerVisible = (): Promise<boolean> => {
      if (disposed) {
        return Promise.resolve(false);
      }
      const initialVis = evaluateCurrentVisibility();
      if (initialVis.result.visible) {
        reportSurfaceWidth(initialVis.rect.width);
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
          const current = evaluateCurrentVisibility();
          if (current.result.visible) {
            reportSurfaceWidth(current.rect.width);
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

    let dragDepth = 0;
    let activeContextMenuEl: WebElementLike | null = null;
    let detachContextMenuDismissListeners: (() => void) | null = null;
    let activePasteGesture: PasteGestureRecord | null = null;
    const PASTE_GESTURE_DEDUP_WINDOW_MS = 300;
    const CANCELLED_PASTE_GESTURE_WINDOW_MS = 350;
    const MAX_CANCELLED_PASTE_GESTURES = 16;
    const cancelledPasteGestures: Array<{
      readonly originSessionEpoch: string;
      readonly expiresAt: number;
    }> = [];
    const handledPasteEvents = new WeakSet<object>();
    const pressedKittyCodes = new Set<string>();
    let imeComposing = false;
    let compositionStartEpoch: string | null = null;
    let compositionProcessKeyAt = 0;
    let cancelledCompositionOriginEpoch: string | null = null;
    let cancelledCompositionExpiresAt = 0;
    const CANCELLED_IME_WINDOW_MS = 600;
    const imeSuppressedKeyIds = new Set<string>();

    const pruneExpiredCancelledPasteGestures = (now: number) => {
      let writeIdx = 0;
      for (let i = 0; i < cancelledPasteGestures.length; i += 1) {
        const entry = cancelledPasteGestures[i]!;
        if (entry.expiresAt >= now) {
          cancelledPasteGestures[writeIdx] = entry;
          writeIdx += 1;
        }
      }
      cancelledPasteGestures.length = writeIdx;
    };

    const hasActiveCancelledPasteGesture = (
      now: number,
      currentEpoch: string,
    ): boolean => {
      pruneExpiredCancelledPasteGestures(now);
      for (let i = 0; i < cancelledPasteGestures.length; i += 1) {
        const entry = cancelledPasteGestures[i]!;
        if (entry.originSessionEpoch !== currentEpoch && entry.expiresAt >= now) {
          return true;
        }
      }
      return false;
    };

    const isCrossEpochCompositionCancelled = (): boolean => {
      const currentEpoch = getCurrentSessionEpoch();
      if (
        compositionStartEpoch !== null &&
        compositionStartEpoch !== currentEpoch
      ) {
        return true;
      }
      if (
        cancelledCompositionOriginEpoch !== null &&
        cancelledCompositionOriginEpoch !== currentEpoch &&
        Date.now() <= cancelledCompositionExpiresAt
      ) {
        return true;
      }
      return false;
    };

    const markImeCompositionCancelledOnSwitch = (prevEpoch?: string) => {
      const currentEpoch = getCurrentSessionEpoch();
      if (
        imeComposing ||
        (compositionStartEpoch !== null &&
          compositionStartEpoch !== currentEpoch)
      ) {
        cancelledCompositionOriginEpoch =
          compositionStartEpoch ??
          prevEpoch ??
          cancelledCompositionOriginEpoch ??
          "__switched__";
        cancelledCompositionExpiresAt = Date.now() + CANCELLED_IME_WINDOW_MS;
      }
    };
    markImeCompositionCancelledOnSwitchRef.current =
      markImeCompositionCancelledOnSwitch;

    clearPressedKittyCodesRef.current = () => {
      pressedKittyCodes.clear();
      // R6-H5 / R7-H3: Keep compositionStartEpoch & cancelledComposition state
      // intact if an IME composition is active across a session switch so
      // compositionend / insertFromComposition suppresses PTY A's stale commit!
      imeSuppressedKeyIds.clear();
    };

    const handleWindowBlur = () => {
      pressedKittyCodes.clear();
      // R7-H3: Do NOT wipe compositionStartEpoch or cancelledComposition state
      // on window blur — switching tabs/pills can blur right before compositionend!
      if (!isCrossEpochCompositionCancelled()) {
        imeComposing = false;
      }
      imeSuppressedKeyIds.clear();
    };

    const clearPendingPasteFallback = (
      mode: "switch" | "replace" | "dispose" = "replace",
    ) => {
      if (activePasteGesture !== null) {
        if (activePasteGesture.timerId !== null) {
          clearTimeout(activePasteGesture.timerId);
          activePasteGesture.timerId = null;
        }
        activePasteGesture.committed = true;
        if (mode === "switch") {
          // R7-H2: Record cancelled PTY A gesture in dedicated bounded
          // `cancelledPasteGestures` list (never erased on 1st suppressed event
          // AND never overwritten by a fresh PTY B Ctrl+V!) for its full window.
          activePasteGesture.cancelledBySwitch = true;
          const now = Date.now();
          pruneExpiredCancelledPasteGestures(now);
          if (cancelledPasteGestures.length >= MAX_CANCELLED_PASTE_GESTURES) {
            cancelledPasteGestures.shift();
          }
          cancelledPasteGestures.push({
            originSessionEpoch: activePasteGesture.originSessionEpoch,
            expiresAt: now + CANCELLED_PASTE_GESTURE_WINDOW_MS,
          });
        }
        activePasteGesture = null;
      }
      if (mode === "dispose") {
        cancelledPasteGestures.length = 0;
      }
    };
    clearActivePasteGestureRef.current = () =>
      clearPendingPasteFallback("switch");

    const closeContextMenu = () => {
      if (detachContextMenuDismissListeners) {
        try {
          detachContextMenuDismissListeners();
        } catch {
          // Ignore dismiss listener cleanup errors.
        }
        detachContextMenuDismissListeners = null;
      }
      if (activeContextMenuEl) {
        try {
          activeContextMenuEl.remove?.();
        } catch {
          // Ignore menu removal errors.
        }
        activeContextMenuEl = null;
      }
    };

    const tryClaimPasteGesture = (
      gestureRecord?: PasteGestureRecord,
      committedKind?: "files" | "text",
      committedText?: string,
      committedFileFingerprints?: readonly string[] | null,
    ): boolean => {
      if (!gestureRecord) {
        return true;
      }
      if (gestureRecord.committed) {
        return false;
      }
      gestureRecord.committed = true;
      gestureRecord.committedKind = committedKind ?? null;
      gestureRecord.committedText = committedText ?? null;
      gestureRecord.committedFileFingerprints =
        committedFileFingerprints ?? null;
      gestureRecord.committedFingerprintsPromise =
        committedFileFingerprints !== undefined
          ? Promise.resolve(
              committedFileFingerprints ? [...committedFileFingerprints] : null,
            )
          : null;
      if (gestureRecord.timerId !== null) {
        clearTimeout(gestureRecord.timerId);
        gestureRecord.timerId = null;
      }
      return true;
    };

    const pasteFromClipboardWithImageSupport = async (
      fallbackPlainText?: string,
      gestureRecord?: PasteGestureRecord,
      explicitOriginEpoch?: string,
    ): Promise<boolean> => {
      // R5-H5: Capture destination session epoch synchronously AT gesture start
      // before ANY async clipboard read so switching sessions aborts cleanly!
      const originEpoch =
        gestureRecord?.originSessionEpoch ??
        explicitOriginEpoch ??
        getCurrentSessionEpoch();
      const isGestureValid = (): boolean =>
        !disposed &&
        !gestureRecord?.committed &&
        !gestureRecord?.cancelledBySwitch &&
        getCurrentSessionEpoch() === originEpoch;

      if (!isGestureValid()) {
        return false;
      }
      const clipboard = globals.navigator?.clipboard;
      if (
        clipboard &&
        typeof clipboard.read === "function" &&
        onImportFilesRef.current
      ) {
        const rawImageFiles = await readClipboardImagesFromNavigator(clipboard);
        if (!isGestureValid()) {
          return false;
        }
        if (rawImageFiles.length > 0 && onImportFilesRef.current) {
          // R7-M11: Normalize convertible raster images (BMP/TIFF -> PNG)
          // BEFORE computing whole-file SHA-256 digests so BOTH async
          // clipboard.read() and native paste/beforeinput hash at the EXACT
          // same post-conversion stage!
          const imageFiles = rawImageFiles.some((f) =>
            isConvertibleRasterImageFile(f),
          )
            ? await convertImportedFilesToPngIfNeeded(rawImageFiles)
            : rawImageFiles;
          if (!isGestureValid() || imageFiles.length === 0) {
            return false;
          }
          const fingerprints = gestureRecord
            ? await computeImportedFilesFingerprints(imageFiles)
            : null;
          if (!isGestureValid()) {
            return false;
          }
          if (
            !tryClaimPasteGesture(
              gestureRecord,
              "files",
              undefined,
              fingerprints,
            )
          ) {
            return false;
          }
          onImportFilesRef.current({
            files: imageFiles,
            uriPaths: [],
            bracketedPaste: terminalModeStateRef.current.bracketedPaste,
            sessionEpoch: originEpoch,
          });
          return true;
        }
      }
      if (!isGestureValid()) {
        return false;
      }
      if (
        typeof fallbackPlainText === "string" &&
        fallbackPlainText.length > 0 &&
        ptyConnectedRef.current
      ) {
        if (!tryClaimPasteGesture(gestureRecord, "text", fallbackPlainText)) {
          return false;
        }
        const encoded = encodePasteTextForTerminal(
          fallbackPlainText,
          terminalModeStateRef.current.bracketedPaste,
        );
        return onSendInputRef.current(encoded, { isEmulatorReply: false });
      }
      if (clipboard && typeof clipboard.readText === "function") {
        try {
          const text = await clipboard.readText();
          if (!isGestureValid()) {
            return false;
          }
          if (text && text.length > 0 && ptyConnectedRef.current) {
            if (!tryClaimPasteGesture(gestureRecord, "text", text)) {
              return false;
            }
            const encoded = encodePasteTextForTerminal(
              text,
              terminalModeStateRef.current.bracketedPaste,
            );
            return onSendInputRef.current(encoded, { isEmulatorReply: false });
          }
        } catch {
          // R5-H6: NEVER fall through to restty's unsanitized pasteFromClipboard().
          return false;
        }
      }
      return false;
    };
    pasteWithImageSupportRef.current = () =>
      pasteFromClipboardWithImageSupport(
        undefined,
        undefined,
        getCurrentSessionEpoch(),
      );

    // R4-M10 / R5-M4 / R5-H5 / R6-H4: Single shared PasteGestureRecord provides
    // bidirectional dedup + cancelled-by-switch retention AND locks delivery
    // strictly to the synchronous `originSessionEpoch` captured at keypress!
    const armPasteFallbackTimer = () => {
      clearPendingPasteFallback("replace");
      const record: PasteGestureRecord = {
        committed: false,
        timerId: null,
        expiresAt: Date.now() + PASTE_GESTURE_DEDUP_WINDOW_MS,
        originSessionEpoch: getCurrentSessionEpoch(),
      };
      activePasteGesture = record;
      record.timerId = setTimeout(() => {
        record.timerId = null;
        if (
          !disposed &&
          !record.committed &&
          getCurrentSessionEpoch() === record.originSessionEpoch
        ) {
          void pasteFromClipboardWithImageSupport(undefined, record);
        }
      }, 60);
    };

    const openContextMenu = (clientX: number, clientY: number) => {
      closeContextMenu();
      const instance = resttyRef.current;
      const doc = globals.document;
      if (disposed || !instance || !doc || typeof doc.createElement !== "function") {
        return;
      }
      const menuEl = doc.createElement("div");
      if (!menuEl) {
        return;
      }
      const colors = paseoThemeColorsRef.current;
      const labels = contextMenuLabelsRef.current;
      menuEl.setAttribute?.("role", "menu");
      menuEl.setAttribute?.("data-testid", "ghostty-context-menu");
      if (menuEl.style) {
        menuEl.style.position = "fixed";
        menuEl.style.left = `${Math.max(8, Math.round(clientX))}px`;
        menuEl.style.top = `${Math.max(8, Math.round(clientY))}px`;
        menuEl.style.zIndex = "9999";
        menuEl.style.minWidth = "188px";
        menuEl.style.padding = "4px";
        menuEl.style.borderRadius = "8px";
        menuEl.style.border = `1px solid ${colors.border}`;
        menuEl.style.backgroundColor = colors.surface1;
        menuEl.style.color = colors.foreground;
        menuEl.style.boxShadow = "0 10px 28px rgba(0, 0, 0, 0.38)";
        menuEl.style.boxSizing = "border-box";
        menuEl.style.display = "flex";
        menuEl.style.flexDirection = "column";
        menuEl.style.gap = "2px";
        menuEl.style.fontFamily =
          '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        menuEl.style.fontSize = "12px";
        menuEl.style.userSelect = "none";
      }

      const menuItems: ReadonlyArray<{
        readonly action: "copy" | "paste" | "find" | "clear";
        readonly label: string;
        readonly shortcut: string;
        readonly onSelect: () => void;
      }> = [
        {
          action: "copy",
          label: labels.copy,
          shortcut: macHost ? "⌘C" : "Ctrl+Shift+C",
          onSelect: () => {
            closeContextMenu();
            void instance.copySelectionToClipboard().catch(() => false);
            try {
              instance.focus();
            } catch {
              // Ignore focus errors during teardown.
            }
          },
        },
        {
          action: "paste",
          label: labels.paste,
          shortcut: macHost ? "⌘V" : "Ctrl+V",
          onSelect: () => {
            closeContextMenu();
            void pasteFromClipboardWithImageSupport();
            try {
              instance.focus();
            } catch {
              // Ignore focus errors during teardown.
            }
          },
        },
        {
          action: "find",
          label: labels.find,
          shortcut: macHost ? "⌘F" : "Ctrl+Shift+F",
          onSelect: () => {
            closeContextMenu();
            try {
              instance.toggleSearch();
            } catch {
              // Ignore search toggle errors during teardown.
            }
          },
        },
        {
          action: "clear",
          label: labels.clear,
          shortcut: macHost ? "⌘⇧K" : "Ctrl+Shift+L",
          onSelect: () => {
            closeContextMenu();
            try {
              instance.clearScreen();
              instance.focus();
            } catch {
              // Ignore clear errors during teardown.
            }
          },
        },
      ];

      for (const item of menuItems) {
        const btn = doc.createElement("button");
        if (!btn) {
          continue;
        }
        btn.type = "button";
        btn.setAttribute?.("role", "menuitem");
        btn.setAttribute?.("data-action", item.action);
        if (btn.style) {
          btn.style.display = "flex";
          btn.style.alignItems = "center";
          btn.style.justifyContent = "space-between";
          btn.style.gap = "16px";
          btn.style.width = "100%";
          btn.style.padding = "6px 10px";
          btn.style.margin = "0";
          btn.style.border = "none";
          btn.style.borderRadius = "5px";
          btn.style.backgroundColor = "transparent";
          btn.style.color = colors.foreground;
          btn.style.fontSize = "12px";
          btn.style.fontFamily = "inherit";
          btn.style.lineHeight = "1.35";
          btn.style.textAlign = "left";
          btn.style.whiteSpace = "nowrap";
          btn.style.cursor = "pointer";
          btn.style.boxSizing = "border-box";
        }
        const labelSpan = doc.createElement("span");
        if (labelSpan) {
          labelSpan.textContent = item.label;
          btn.appendChild?.(labelSpan);
        } else {
          btn.textContent = item.label;
        }
        const shortcutSpan = doc.createElement("span");
        if (shortcutSpan) {
          shortcutSpan.textContent = item.shortcut;
          if (shortcutSpan.style) {
            shortcutSpan.style.color = colors.foregroundMuted;
            shortcutSpan.style.fontSize = "11px";
            shortcutSpan.style.opacity = "0.85";
          }
          btn.appendChild?.(shortcutSpan);
        }
        btn.addEventListener?.("mouseenter", () => {
          if (btn.style) {
            btn.style.backgroundColor = colors.surface2;
          }
        });
        btn.addEventListener?.("mouseleave", () => {
          if (btn.style) {
            btn.style.backgroundColor = "transparent";
          }
        });
        btn.addEventListener?.("mousedown", (rawEvt: unknown) => {
          const evt = rawEvt as WebMouseEventLike | null | undefined;
          // Preserve terminal selection until click executes Copy!
          evt?.preventDefault?.();
        });
        btn.addEventListener?.("click", (rawEvt: unknown) => {
          const evt = rawEvt as WebMouseEventLike | null | undefined;
          evt?.preventDefault?.();
          evt?.stopPropagation?.();
          item.onSelect();
        });
        menuEl.appendChild?.(btn);
      }

      const mountHost = doc.body ?? container;
      mountHost.appendChild?.(menuEl);
      activeContextMenuEl = menuEl;

      // Clamp floating menu inside viewport bounds cleanly.
      const viewportW =
        typeof globals.innerWidth === "number" && globals.innerWidth > 0
          ? globals.innerWidth
          : 1280;
      const viewportH =
        typeof globals.innerHeight === "number" && globals.innerHeight > 0
          ? globals.innerHeight
          : 800;
      const measuredRect = readElementRect(menuEl);
      const menuW = Math.max(188, Math.round(measuredRect.width || 196));
      const menuH = Math.max(120, Math.round(measuredRect.height || 148));
      const clampedLeft = Math.max(
        8,
        Math.min(Math.round(clientX), Math.max(8, viewportW - menuW - 8)),
      );
      const clampedTop = Math.max(
        8,
        Math.min(Math.round(clientY), Math.max(8, viewportH - menuH - 8)),
      );
      if (menuEl.style) {
        menuEl.style.left = `${clampedLeft}px`;
        menuEl.style.top = `${clampedTop}px`;
      }

      const onOutsidePointer = (rawEvt: unknown) => {
        const evt = rawEvt as { readonly target?: WebEventTargetLike | null } | null;
        if (evt?.target && menuEl.contains?.(evt.target)) {
          return;
        }
        closeContextMenu();
      };
      const onMenuKeyDown = (rawEvt: unknown) => {
        const evt = rawEvt as WebKeyboardEventLike | null | undefined;
        if (evt?.key === "Escape" || evt?.code === "Escape") {
          evt.preventDefault();
          evt.stopPropagation();
          closeContextMenu();
          try {
            resttyRef.current?.focus();
          } catch {
            // Ignore focus errors during teardown.
          }
        }
      };

      doc.addEventListener?.("pointerdown", onOutsidePointer, { capture: true });
      doc.addEventListener?.("mousedown", onOutsidePointer, { capture: true });
      doc.addEventListener?.("keydown", onMenuKeyDown, { capture: true });
      globals.addEventListener?.("blur", closeContextMenu);
      globals.addEventListener?.("resize", closeContextMenu);
      detachContextMenuDismissListeners = () => {
        doc.removeEventListener?.("pointerdown", onOutsidePointer, {
          capture: true,
        });
        doc.removeEventListener?.("mousedown", onOutsidePointer, {
          capture: true,
        });
        doc.removeEventListener?.("keydown", onMenuKeyDown, { capture: true });
        globals.removeEventListener?.("blur", closeContextMenu);
        globals.removeEventListener?.("resize", closeContextMenu);
      };
    };

    const handleContextMenu = (rawEvent: unknown) => {
      const event = rawEvent as WebMouseEventLike | null | undefined;
      if (!event || disposed || !resttyRef.current) {
        return;
      }
      const target = event.target;
      if (target) {
        const tag = target.tagName?.toUpperCase() ?? "";
        if (
          tag === "INPUT" ||
          isInsideExcludedControl(
            target,
            container,
            ".restty-pane-search, [data-restty-search-bar], [role='menu'], [data-testid='ghostty-context-menu'], [data-testid='ghostty-session-strip'], [role='tablist']",
            activePaneRef?.container,
          )
        ) {
          return;
        }
      }
      event.preventDefault();
      event.stopPropagation();
      markPaneActive();
      openContextMenu(event.clientX ?? 0, event.clientY ?? 0);
    };

    const handleContainerFocusIn = () => {
      markPaneActive();
    };

    const handleContainerPointerDown = (rawEvent: unknown) => {
      const event = rawEvent as WebMouseEventLike | null | undefined;
      if (!event || disposed || !resttyRef.current) {
        return;
      }
      markPaneActive();
      // Do not disturb right-click selection or interactive controls / search input.
      if (event.button === 2) {
        return;
      }
      const target = event.target;
      if (target) {
        const tag = target.tagName?.toUpperCase() ?? "";
        if (
          tag === "INPUT" ||
          tag === "BUTTON" ||
          tag === "A" ||
          tag === "SELECT" ||
          isInsideExcludedControl(
            target,
            container,
            "[class*='search'], [data-restty-search], [role='dialog'], [role='menu'], [data-testid='ghostty-session-strip'], [role='tablist']",
            activePaneRef?.container,
          )
        ) {
          return;
        }
      }
      const imeEl = resolvePaneImeTarget(activePaneRef, container);
      if (imeEl && typeof imeEl.focus === "function") {
        try {
          if (globals.document?.activeElement !== imeEl) {
            imeEl.focus();
          }
        } catch {
          // Ignore focus errors in headless mocks.
        }
      }
    };

    const setDropHighlight = (active: boolean) => {
      if (container.style) {
        if (active) {
          container.style.outline = `2px solid ${paseoThemeColorsRef.current.accent}`;
          container.style.outlineOffset = "-2px";
        } else {
          container.style.outline = "none";
          container.style.outlineOffset = "0px";
        }
      }
      onDragActiveChangeRef.current?.(active);
    };

    const hasDroppablePayload = (
      dt: WebDataTransferLike | null | undefined,
    ): boolean => {
      if (!dt) {
        return false;
      }
      if (dt.files && dt.files.length > 0) {
        return true;
      }
      if (dt.items && dt.items.length > 0) {
        for (let i = 0; i < dt.items.length; i += 1) {
          if (dt.items[i]?.kind === "file") {
            return true;
          }
        }
      }
      if (dt.types && dt.types.length > 0) {
        for (let i = 0; i < dt.types.length; i += 1) {
          const t = dt.types[i];
          if (t === "Files" || t === "text/uri-list") {
            return true;
          }
        }
      }
      return false;
    };

    const handleKeyDown = (rawEvent: unknown) => {
      const event = rawEvent as WebKeyboardEventLike | null | undefined;
      const instance = resttyRef.current;
      if (!event || !instance) {
        return;
      }
      const knownImeTarget = resolvePaneImeTarget(activePaneRef, container);
      const inTerminalTarget = isTerminalKeyTarget(
        event.target,
        container,
        knownImeTarget,
        activePaneRef?.container,
      );
      const inContainer =
        inTerminalTarget ||
        (event.target != null && Boolean(container.contains?.(event.target)));
      if (!inContainer) {
        return;
      }

      const imeEvent = isImeCompositionKeyEvent(event, {
        isMac: macHost,
        macOptionIsMeta: settingsRef.current.macOptionIsMeta,
      });
      if (inTerminalTarget && (imeComposing || imeEvent)) {
        // R6-H5: Capture destination session epoch on initial Process/229
        // keydown before compositionstart so switching PTYs mid-composition
        // suppresses the stale commit cleanly!
        if (imeEvent && compositionStartEpoch === null) {
          compositionStartEpoch = getCurrentSessionEpoch();
          compositionProcessKeyAt = Date.now();
        }
        // #420 Chinese IME fix: Stop propagation (WITHOUT preventDefault!) so
        // restty@0.3.0's bubble-phase window `onKeyDown` never sees `key: "Process"` /
        // `keyCode: 229` and never leaks `\x1b[116u` ('t') under Kitty keyboard
        // protocol while browser native IME composition on `imeInput` proceeds!
        const keyId = event.code || event.key;
        if (keyId) {
          if (imeSuppressedKeyIds.size >= 64) {
            imeSuppressedKeyIds.clear();
          }
          imeSuppressedKeyIds.add(keyId);
        }
        event.stopPropagation();
        return;
      }
      if (imeEvent) {
        return;
      }
      if (
        !imeComposing &&
        compositionStartEpoch !== null &&
        compositionStartEpoch === getCurrentSessionEpoch()
      ) {
        compositionStartEpoch = null;
        compositionProcessKeyAt = 0;
      }
      if (isMacPaseoHostShortcut(event, macHost)) {
        return;
      }
      const modeState = terminalModeStateRef.current;
      const action = resolveTerminalShortcutAction(event, {
        isMac: macHost,
        macOptionIsMeta: settingsRef.current.macOptionIsMeta,
        kittyKeyboardActive: isKittyKeyboardProtocolActive(modeState),
        modifyOtherKeys: modeState.modifyOtherKeys,
      });
      if (!action) {
        if (!inTerminalTarget) {
          return;
        }
        const encoded = encodeTerminalKeyEvent(event, modeState, {
          isMac: macHost,
          macOptionIsMeta: settingsRef.current.macOptionIsMeta,
          eventType: "keydown",
        });
        if (encoded !== null) {
          // R4-M9 / R5-M13: Track ONLY initial non-repeat presses whose keydown
          // was actually encoded as a Kitty sequence so keyup (:3) is NEVER
          // emitted for plain-text repeats or Ghostty chrome shortcuts.
          const kittyKeyId = event.code || event.key;
          if (
            !event.repeat &&
            isKittyKeyboardProtocolActive(modeState) &&
            kittyKeyId
          ) {
            pressedKittyCodes.add(kittyKeyId);
          }
          if (ptyConnectedRef.current) {
            onSendInputRef.current(encoded, { isEmulatorReply: false });
          }
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }

      if (action.kind === "toggle_search") {
        event.preventDefault();
        event.stopPropagation();
        try {
          instance.toggleSearch();
        } catch {
          // Ignore search toggle errors during teardown.
        }
        return;
      }

      // Remaining shortcuts apply strictly when focus is on the terminal surface
      // / IME input (never hijacking the search input box!).
      if (!inTerminalTarget) {
        return;
      }

      if (action.kind === "clear_screen") {
        event.preventDefault();
        event.stopPropagation();
        try {
          instance.clearScreen();
        } catch {
          // Ignore clearScreen errors during teardown.
        }
        return;
      }

      if (action.kind === "copy") {
        event.preventDefault();
        event.stopPropagation();
        void instance.copySelectionToClipboard().catch(() => false);
        return;
      }

      if (action.kind === "paste") {
        // #349/#351 Smoking Gun #1: On Windows/Linux Ctrl+V & Ctrl+Shift+V,
        // stopPropagation() prevents restty's bubble keydown listener from
        // hijacking Ctrl+V into text-only pasteFromClipboard(), while NOT
        // calling preventDefault() lets Chromium fire the genuine zero-permission
        // native `paste` event (with full clipboardData.items + CF_HDROP files!).
        // Arm a 60ms single-shot fallback in case Chromium suppresses `paste`.
        event.stopPropagation();
        focusImeInputIfUnfocused();
        armPasteFallbackTimer();
        return;
      }

      if (action.kind === "ctrl_v_image_or_send") {
        const clipboard = globals.navigator?.clipboard;
        if (
          clipboard &&
          typeof clipboard.read === "function" &&
          onImportFilesRef.current
        ) {
          event.preventDefault();
          event.stopPropagation();
          const originEpoch = getCurrentSessionEpoch();
          void (async () => {
            const imageFiles = await readClipboardImagesFromNavigator(clipboard);
            if (disposed || getCurrentSessionEpoch() !== originEpoch) {
              return;
            }
            if (imageFiles.length > 0 && onImportFilesRef.current) {
              onImportFilesRef.current({
                files: imageFiles,
                uriPaths: [],
                bracketedPaste: terminalModeStateRef.current.bracketedPaste,
                sessionEpoch: originEpoch,
              });
              return;
            }
            if (ptyConnectedRef.current) {
              const fallbackCtrlV =
                encodeTerminalKeyEvent(event, terminalModeStateRef.current, {
                  isMac: macHost,
                  macOptionIsMeta: settingsRef.current.macOptionIsMeta,
                  eventType: "keydown",
                }) ?? "\x16";
              onSendInputRef.current(fallbackCtrlV, { isEmulatorReply: false });
            }
          })();
          return;
        }
        if (!ptyConnectedRef.current) {
          return;
        }
        const fallbackCtrlV =
          encodeTerminalKeyEvent(event, terminalModeStateRef.current, {
            isMac: macHost,
            macOptionIsMeta: settingsRef.current.macOptionIsMeta,
            eventType: "keydown",
          }) ?? "\x16";
        const sent = onSendInputRef.current(fallbackCtrlV, {
          isEmulatorReply: false,
        });
        if (sent) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }

      if (action.kind === "select_all") {
        event.preventDefault();
        event.stopPropagation();
        const maybeSelectAll = (
          instance as unknown as { selectAll?: () => void }
        ).selectAll;
        if (typeof maybeSelectAll === "function") {
          try {
            maybeSelectAll.call(instance);
          } catch {
            // Ignore optional selectAll failures.
          }
        }
        return;
      }

      if (action.kind === "zoom") {
        event.preventDefault();
        event.stopPropagation();
        const nextDelta =
          action.delta === 0
            ? 0
            : Math.max(-6, Math.min(16, zoomDeltaRef.current + action.delta));
        zoomDeltaRef.current = nextDelta;
        const nextSize = computeEffectiveFontSize(
          settingsRef.current.fontSize,
          nextDelta,
        );
        try {
          instance.setFontSize(nextSize);
          resnapFontsForScaleRef.current();
          if (!safeUpdateSize(true)) {
            hiddenMetricsDirtyRef.current = true;
          }
        } catch {
          // Ignore zoom errors during teardown.
        }
        return;
      }

      if (!ptyConnectedRef.current) {
        return;
      }
      const sent = onSendInputRef.current(action.data, {
        isEmulatorReply: false,
      });
      if (sent) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    const handleKeyUp = (rawEvent: unknown) => {
      const event = rawEvent as WebKeyboardEventLike | null | undefined;
      const instance = resttyRef.current;
      if (!event || !instance || disposed) {
        return;
      }
      const knownImeTarget = resolvePaneImeTarget(activePaneRef, container);
      const inTerminalTarget = isTerminalKeyTarget(
        event.target,
        container,
        knownImeTarget,
        activePaneRef?.container,
      );
      const kittyKeyId = event.code || event.key;
      const wasImeSuppressed =
        kittyKeyId.length > 0 && imeSuppressedKeyIds.delete(kittyKeyId);
      const imeEvent = isImeCompositionKeyEvent(event, {
        isMac: macHost,
        macOptionIsMeta: settingsRef.current.macOptionIsMeta,
      });
      if (inTerminalTarget && (imeComposing || imeEvent || wasImeSuppressed)) {
        if (kittyKeyId) {
          pressedKittyCodes.delete(kittyKeyId);
        }
        // #420 Chinese IME fix: Block restty@0.3.0's window `onKeyUp` from
        // emitting stray Kitty `:3` release sequences for IME composition keys.
        event.stopPropagation();
        return;
      }
      const modeState = terminalModeStateRef.current;
      const wasTrackedKittyPress =
        kittyKeyId.length > 0 && pressedKittyCodes.delete(kittyKeyId);
      // R4-M9: Emit Kitty keyup (:3) ONLY when flags & 2 is active AND this key's
      // keydown was actually encoded as a Kitty press!
      if (
        (getActiveKittyKeyboardFlags(modeState) & 2) === 0 ||
        !wasTrackedKittyPress
      ) {
        return;
      }
      if (!inTerminalTarget) {
        return;
      }
      const encoded = encodeTerminalKeyEvent(event, modeState, {
        isMac: macHost,
        macOptionIsMeta: settingsRef.current.macOptionIsMeta,
        eventType: "keyup",
      });
      if (encoded !== null) {
        if (ptyConnectedRef.current) {
          onSendInputRef.current(encoded, { isEmulatorReply: false });
        }
        event.preventDefault();
        event.stopPropagation();
      }
    };

    const clearImeTargetValue = (target?: WebEventTargetLike | null) => {
      const targetVal = target as { value?: string } | null | undefined;
      if (targetVal && typeof targetVal.value === "string") {
        targetVal.value = "";
      }
      const imeEl = resolvePaneImeTarget(activePaneRef, container) as
        | { value?: string }
        | null;
      if (imeEl && typeof imeEl.value === "string") {
        imeEl.value = "";
      }
    };

    const handleCompositionStart = (rawEvent: unknown) => {
      const event = rawEvent as { readonly target?: WebEventTargetLike | null } | null | undefined;
      if (!event || disposed) {
        return;
      }
      const knownImeTarget = resolvePaneImeTarget(activePaneRef, container);
      if (
        isTerminalKeyTarget(
          event.target,
          container,
          knownImeTarget,
          activePaneRef?.container,
        )
      ) {
        const wasComposing = imeComposing;
        const currentEpoch = getCurrentSessionEpoch();
        imeComposing = true;
        if (
          compositionStartEpoch === null ||
          (!wasComposing &&
            (compositionProcessKeyAt === 0 ||
              Date.now() - compositionProcessKeyAt > 500))
        ) {
          compositionStartEpoch = currentEpoch;
          cancelledCompositionOriginEpoch = null;
          cancelledCompositionExpiresAt = 0;
        }
        compositionProcessKeyAt = 0;
      }
    };

    const handleCompositionEnd = (rawEvent: unknown) => {
      const event = rawEvent as
        | {
            readonly target?: WebEventTargetLike | null;
            preventDefault?: () => void;
            stopPropagation?: () => void;
            stopImmediatePropagation?: () => void;
          }
        | null
        | undefined;
      if (!event || disposed) {
        return;
      }
      const knownImeTarget = resolvePaneImeTarget(activePaneRef, container);
      if (
        isTerminalKeyTarget(
          event.target,
          container,
          knownImeTarget,
          activePaneRef?.container,
        )
      ) {
        const wasCrossEpochCancelled = isCrossEpochCompositionCancelled();
        const originEpoch =
          compositionStartEpoch ?? cancelledCompositionOriginEpoch;
        imeComposing = false;
        compositionStartEpoch = null;
        compositionProcessKeyAt = 0;
        // R7-H3: On cross-epoch compositionend, clear imeInput.value and arm a
        // synchronous microtask-scoped sendInput drop guard WITHOUT calling
        // stopImmediatePropagation() / stopPropagation(), so restty@0.3.0's
        // target onCompositionEnd still runs `imeState.composing = false;
        // setPreedit("", true)` cleanly while stale PTY A text is dropped!
        if (wasCrossEpochCancelled) {
          cancelledCompositionOriginEpoch = originEpoch ?? "__switched__";
          cancelledCompositionExpiresAt = Date.now() + 250;
          clearImeTargetValue(event.target);
          suppressStaleImeSendRef.current = true;
          const resetSuppress = () => {
            suppressStaleImeSendRef.current = false;
          };
          if (typeof queueMicrotask === "function") {
            queueMicrotask(resetSuppress);
          } else {
            void Promise.resolve().then(resetSuppress);
          }
        }
      }
    };

    /**
     * R7-H2 / R7-M11 / R7-M12: Unified file-first paste handler shared by BOTH
     * native `paste` (container + document fallback) AND capture-phase
     * `beforeinput(insertFromPaste)`:
     * - Checks `cancelledPasteGestures` (retaining entries across BOTH delayed
     *   `paste` and follow-up `beforeinput` while allowing fresh PTY B Ctrl+V),
     * - Checks `dataTransfer.files`/`items` FIRST for image/file attachments,
     * - Computes post-conversion whole-file SHA-256 digests (`R7-M11`),
     *   preserving BOTH events if Web Crypto digest is unavailable, AND
     * - Sanitizes ALL text pastes via `encodePasteTextForTerminal`.
     */
    const processPastePayload = (params: {
      readonly event: {
        preventDefault?(): void;
        stopPropagation?(): void;
        stopImmediatePropagation?(): void;
      };
      readonly dataTransfer: WebDataTransferLike | null | undefined;
      readonly fallbackEventData?: string | null;
      readonly fromDocument: boolean;
      readonly targetInTerminal: boolean;
    }) => {
      const {
        event,
        dataTransfer,
        fallbackEventData,
        fromDocument,
        targetInTerminal,
      } = params;
      if (disposed || handledPasteEvents.has(event)) {
        return;
      }

      const now = Date.now();
      const currentEpoch = getCurrentSessionEpoch();
      const hasFreshCurrentEpochGesture =
        activePasteGesture !== null &&
        !activePasteGesture.cancelledBySwitch &&
        activePasteGesture.originSessionEpoch === currentEpoch &&
        now <= activePasteGesture.expiresAt;

      if (
        !hasFreshCurrentEpochGesture &&
        hasActiveCancelledPasteGesture(now, currentEpoch)
      ) {
        // R7-H2: Pre-switch Ctrl+V's delayed native paste / beforeinput MUST be
        // dropped WITHOUT deleting the cancelledPasteGestures entry!
        handledPasteEvents.add(event);
        event.preventDefault?.();
        event.stopImmediatePropagation?.();
        event.stopPropagation?.();
        return;
      }

      const extracted = onImportFilesRef.current
        ? extractClipboardFilesFromDataTransfer(dataTransfer)
        : { files: [], uriPaths: [] };
      const plainText =
        (dataTransfer && typeof dataTransfer.getData === "function"
          ? dataTransfer.getData("text/plain")
          : "") ||
        (typeof fallbackEventData === "string" ? fallbackEventData : "");
      const clipboard = globals.navigator?.clipboard;
      const shouldTryAsyncClipboardImage =
        extracted.files.length === 0 &&
        (plainText.length === 0 || isSingleLineImageFilenameOrUrl(plainText)) &&
        Boolean(clipboard && typeof clipboard.read === "function");

      let priorFingerprintsPromise: Promise<string[] | null> | null = null;
      let claimedGestureForFiles: PasteGestureRecord | null = null;
      let unclaimedGestureForAsyncClipboard: PasteGestureRecord | undefined =
        undefined;

      if (activePasteGesture !== null) {
        const currentGesture = activePasteGesture;
        if (currentGesture.timerId !== null) {
          clearTimeout(currentGesture.timerId);
          currentGesture.timerId = null;
        }
        if (
          now <= currentGesture.expiresAt &&
          currentGesture.originSessionEpoch === currentEpoch &&
          !currentGesture.cancelledBySwitch
        ) {
          if (currentGesture.committed) {
            if (currentGesture.committedKind === "files") {
              if (extracted.files.length > 0) {
                // R7-M11: Suppress ONLY when BOTH prior and incoming post-conversion
                // SHA-256 digests are non-null and equal; if Web Crypto was
                // unavailable (`null`), uncertain identity preserves BOTH events!
                if (currentGesture.committedFingerprintsPromise) {
                  priorFingerprintsPromise =
                    currentGesture.committedFingerprintsPromise;
                } else if (
                  currentGesture.committedFileFingerprints &&
                  currentGesture.committedFileFingerprints.length > 0
                ) {
                  priorFingerprintsPromise = Promise.resolve([
                    ...currentGesture.committedFileFingerprints,
                  ]);
                }
              } else {
                const isTrailingDuplicateAfterFileCommit =
                  extracted.uriPaths.length > 0 ||
                  plainText.length === 0 ||
                  isSingleLineImageFilenameOrUrl(plainText);
                if (isTrailingDuplicateAfterFileCommit) {
                  handledPasteEvents.add(event);
                  event.preventDefault?.();
                  event.stopImmediatePropagation?.();
                  event.stopPropagation?.();
                  return;
                }
              }
            } else if (currentGesture.committedKind === "text") {
              const isDuplicateTextCommit =
                extracted.files.length === 0 &&
                extracted.uriPaths.length === 0 &&
                (currentGesture.committedText == null ||
                  plainText === currentGesture.committedText);
              if (isDuplicateTextCommit) {
                handledPasteEvents.add(event);
                event.preventDefault?.();
                event.stopImmediatePropagation?.();
                event.stopPropagation?.();
                return;
              }
            } else {
              handledPasteEvents.add(event);
              event.preventDefault?.();
              event.stopImmediatePropagation?.();
              event.stopPropagation?.();
              return;
            }
          } else if (extracted.files.length > 0 && onImportFilesRef.current) {
            currentGesture.committed = true;
            currentGesture.committedKind = "files";
            currentGesture.expiresAt = now + PASTE_GESTURE_DEDUP_WINDOW_MS;
            claimedGestureForFiles = currentGesture;
          } else if (shouldTryAsyncClipboardImage) {
            // Leave uncommitted for pasteFromClipboardWithImageSupport to claim
            // cleanly with its final `"files"` / `"text"` outcome & SHA-256!
            unclaimedGestureForAsyncClipboard = currentGesture;
          } else {
            currentGesture.committed = true;
            currentGesture.committedKind = "text";
            currentGesture.committedText = plainText;
            currentGesture.expiresAt = now + PASTE_GESTURE_DEDUP_WINDOW_MS;
          }
        } else {
          currentGesture.committed = true;
          activePasteGesture = null;
        }
      }

      handledPasteEvents.add(event);
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
      event.stopPropagation?.();

      // R5-H5: Capture destination session epoch synchronously AT gesture start!
      const originEpoch = currentEpoch;

      if (extracted.files.length > 0 && onImportFilesRef.current) {
        const needsRasterConversion = extracted.files.some((f) =>
          isConvertibleRasterImageFile(f),
        );
        const recordClaimedFingerprints = (
          normalizedFiles: readonly ImportedTerminalFile[],
        ) => {
          if (!claimedGestureForFiles) {
            return;
          }
          const gesture = claimedGestureForFiles;
          const fpPromise = computeImportedFilesFingerprints(normalizedFiles).then(
            (fps) => {
              gesture.committedFileFingerprints = fps;
              return fps;
            },
          );
          gesture.committedFingerprintsPromise = fpPromise;
        };

        if (!needsRasterConversion && !priorFingerprintsPromise) {
          recordClaimedFingerprints(extracted.files);
          onImportFilesRef.current({
            files: extracted.files,
            uriPaths: [],
            bracketedPaste: terminalModeStateRef.current.bracketedPaste,
            sessionEpoch: originEpoch,
          });
        } else {
          void (async () => {
            const normalizedFiles = needsRasterConversion
              ? await convertImportedFilesToPngIfNeeded(extracted.files)
              : extracted.files;
            if (
              disposed ||
              getCurrentSessionEpoch() !== originEpoch ||
              !onImportFilesRef.current ||
              normalizedFiles.length === 0
            ) {
              return;
            }
            if (priorFingerprintsPromise) {
              const [priorFps, incomingFps] = await Promise.all([
                priorFingerprintsPromise,
                computeImportedFilesFingerprints(normalizedFiles),
              ]);
              if (
                disposed ||
                getCurrentSessionEpoch() !== originEpoch ||
                !onImportFilesRef.current
              ) {
                return;
              }
              if (fileFingerprintsMatch(priorFps, incomingFps)) {
                return;
              }
            }
            recordClaimedFingerprints(normalizedFiles);
            onImportFilesRef.current({
              files: normalizedFiles,
              uriPaths: [],
              bracketedPaste: terminalModeStateRef.current.bracketedPaste,
              sessionEpoch: originEpoch,
            });
          })();
        }
        return;
      }

      // macOS / Windows clipboard tools (Paste / Maccy / Raycast / CleanShot /
      // Snipaste) may leave synthetic `clipboardData.items` empty (or put only
      // a single-line image filename/URL in `text/plain`) while the async
      // Clipboard API still holds the copied image; try image read FIRST and
      // fall back to pasting `plainText` if no image is present!
      if (shouldTryAsyncClipboardImage) {
        void pasteFromClipboardWithImageSupport(
          plainText,
          unclaimedGestureForAsyncClipboard,
          originEpoch,
        );
        return;
      }

      // R5-H6 / R6-H3 (CRITICAL SECURITY): Consume ALL text pastes inside
      // Ghostty and route EVERY text paste through our ONE
      // `encodePasteTextForTerminal` / `sanitizeBracketedPasteText` encoder —
      // NEVER falling through to `restty@0.3.0`'s unsanitized `bind-ime-events.ts`!
      if (plainText.length > 0 && ptyConnectedRef.current) {
        const encoded = encodePasteTextForTerminal(
          plainText,
          terminalModeStateRef.current.bracketedPaste,
        );
        onSendInputRef.current(encoded, { isEmulatorReply: false });
        if (fromDocument && !targetInTerminal) {
          focusImeInputIfUnfocused();
        }
      }
    };

    const isCompositionInputType = (inputType: string | undefined): boolean =>
      inputType === "insertFromComposition" ||
      inputType === "insertCompositionText" ||
      inputType === "deleteCompositionText" ||
      inputType === "deleteByComposition";

    const handleBeforeInputCapture = (rawEvent: unknown) => {
      const event = rawEvent as WebInputEventLike | null | undefined;
      if (!event || disposed) {
        return;
      }
      const isPasteBeforeInput = event.inputType === "insertFromPaste";
      const isCompositionBeforeInput =
        isCompositionInputType(event.inputType) || event.isComposing === true;
      if (!isPasteBeforeInput && !isCompositionBeforeInput) {
        return;
      }
      const knownImeTarget = resolvePaneImeTarget(activePaneRef, container);
      if (
        !isTerminalKeyTarget(
          event.target,
          container,
          knownImeTarget,
          activePaneRef?.container,
        )
      ) {
        return;
      }
      if (isCompositionBeforeInput) {
        if (isCrossEpochCompositionCancelled()) {
          // R7-H3: Suppress stale composition beforeinput (Safari
          // `insertFromComposition`/`deleteByComposition` AND Chromium
          // `insertCompositionText`/`deleteCompositionText`) WITHOUT clearing
          // the cross-epoch guard before compositionend arrives so BOTH event
          // orders cleanly drop stale text AND reset restty's imeState.composing!
          cancelledCompositionOriginEpoch =
            compositionStartEpoch ??
            cancelledCompositionOriginEpoch ??
            "__switched__";
          cancelledCompositionExpiresAt = Date.now() + CANCELLED_IME_WINDOW_MS;
          clearImeTargetValue(event.target);
          event.preventDefault?.();
          event.stopImmediatePropagation?.();
          event.stopPropagation?.();
        }
        return;
      }
      // R6-H3 / R7-M12: Route beforeinput(insertFromPaste) through the EXACT
      // SAME file-first paste handler as native `paste`!
      processPastePayload({
        event,
        dataTransfer: event.dataTransfer,
        fallbackEventData: event.data,
        fromDocument: false,
        targetInTerminal: true,
      });
    };

    const handleInputCapture = (rawEvent: unknown) => {
      const event = rawEvent as WebInputEventLike | null | undefined;
      if (!event || disposed) {
        return;
      }
      const knownImeTarget = resolvePaneImeTarget(activePaneRef, container);
      const inTerminal = isTerminalKeyTarget(
        event.target,
        container,
        knownImeTarget,
        activePaneRef?.container,
      );
      if (!inTerminal) {
        return;
      }
      const isCompositionInput =
        isCompositionInputType(event.inputType) || event.isComposing === true;
      // R6-H5 / R7-H3: Suppress stale composition input arriving across a
      // session switch (both Safari `insertFromComposition`/`deleteByComposition`
      // and Chromium `insertCompositionText`/`deleteCompositionText`) WITHOUT
      // clearing the guard before compositionend!
      if (isCompositionInput && isCrossEpochCompositionCancelled()) {
        cancelledCompositionOriginEpoch =
          compositionStartEpoch ??
          cancelledCompositionOriginEpoch ??
          "__switched__";
        cancelledCompositionExpiresAt = Date.now() + CANCELLED_IME_WINDOW_MS;
        clearImeTargetValue(event.target);
        event.stopImmediatePropagation?.();
        event.stopPropagation?.();
        return;
      }
      const isPreeditInput =
        event.isComposing === true ||
        event.inputType === "insertCompositionText" ||
        event.inputType === "deleteCompositionText";
      if (!isPreeditInput) {
        return;
      }
      // #420 Secondary IME guard: Stop preedit `insertCompositionText` /
      // `deleteCompositionText` propagation BEFORE restty's `bind-ime-events.ts`
      // `onInput` runs (which ignores `event.isComposing` / `event.inputType`),
      // while never blocking `insertFromComposition` / `insertText` / `compositionend`!
      event.stopPropagation?.();
    };

    const handleDocumentKeyDown = (rawEvent: unknown) => {
      const event = rawEvent as WebKeyboardEventLike | null | undefined;
      const instance = resttyRef.current;
      if (
        !event ||
        !instance ||
        disposed ||
        isImeCompositionKeyEvent(event, {
          isMac: macHost,
          macOptionIsMeta: settingsRef.current.macOptionIsMeta,
        })
      ) {
        return;
      }
      if (event.target != null && container.contains?.(event.target)) {
        return;
      }
      if (!isThisActiveVisiblePane()) {
        return;
      }
      // R5-M17: Strictly require neutral document/body/html focus & target so
      // pressing Ctrl+V while ANY Paseo button/control has focus NEVER steals
      // focus or pastes into the terminal!
      if (
        !isUnfocusedDocumentFallbackTarget(
          event.target,
          globals.document?.activeElement,
          globals.document,
        )
      ) {
        return;
      }
      const code = event.code ?? "";
      const keyLower = (event.key ?? "").toLowerCase();
      if (code !== "KeyV" && keyLower !== "v") {
        return;
      }
      // Windows/Linux Ctrl+V / Ctrl+Shift+V when focus fell back to document.body
      // (e.g. right after Win+V / Ditto / Snipaste / PixPin closes): focus IME
      // synchronously without preventDefault() so native paste fires, plus 60ms fallback.
      if (!macHost && event.ctrlKey && !event.metaKey && !event.altKey) {
        focusImeInputIfUnfocused();
        armPasteFallbackTimer();
        return;
      }
      // macOS Cmd+V after Paste/Maccy/Raycast closes with focus on document.body:
      if (
        macHost &&
        event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        focusImeInputIfUnfocused();
        armPasteFallbackTimer();
        return;
      }
      // macOS Ctrl+V image-first or \x16 when focus fell back to document.body:
      if (
        macHost &&
        event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        const clipboard = globals.navigator?.clipboard;
        if (
          clipboard &&
          typeof clipboard.read === "function" &&
          onImportFilesRef.current
        ) {
          event.preventDefault();
          event.stopPropagation();
          const originEpoch = getCurrentSessionEpoch();
          void (async () => {
            const imageFiles = await readClipboardImagesFromNavigator(clipboard);
            if (disposed || getCurrentSessionEpoch() !== originEpoch) {
              return;
            }
            if (imageFiles.length > 0 && onImportFilesRef.current) {
              onImportFilesRef.current({
                files: imageFiles,
                uriPaths: [],
                bracketedPaste: terminalModeStateRef.current.bracketedPaste,
                sessionEpoch: originEpoch,
              });
              return;
            }
            if (ptyConnectedRef.current) {
              onSendInputRef.current("\x16", { isEmulatorReply: false });
            }
          })();
          return;
        }
        if (ptyConnectedRef.current) {
          const sent = onSendInputRef.current("\x16", {
            isEmulatorReply: false,
          });
          if (sent) {
            event.preventDefault();
            event.stopPropagation();
          }
        }
      }
    };

    const handlePasteCore = (rawEvent: unknown, fromDocument: boolean) => {
      const event = rawEvent as WebClipboardEventLike | null | undefined;
      if (
        !event ||
        typeof event !== "object" ||
        disposed ||
        handledPasteEvents.has(event)
      ) {
        return;
      }
      const knownImeTarget = resolvePaneImeTarget(activePaneRef, container);
      const targetInTerminal =
        event.target != null &&
        isTerminalKeyTarget(
          event.target,
          container,
          knownImeTarget,
          activePaneRef?.container,
        );
      if (fromDocument) {
        const activeMatches = isTerminalKeyTarget(
          globals.document?.activeElement,
          container,
          knownImeTarget,
          activePaneRef?.container,
        );
        // R5-M17: Strictly require neutral document/body/html focus & target
        // for document-level paste fallback!
        const bodyFallbackMatches =
          !targetInTerminal &&
          !activeMatches &&
          isThisActiveVisiblePane() &&
          isUnfocusedDocumentFallbackTarget(
            event.target,
            globals.document?.activeElement,
            globals.document,
          );
        if (!targetInTerminal && !activeMatches && !bodyFallbackMatches) {
          return;
        }
      } else if (event.target != null && !targetInTerminal) {
        return;
      }

      processPastePayload({
        event,
        dataTransfer: event.clipboardData,
        fromDocument,
        targetInTerminal,
      });
    };

    const handlePaste = (rawEvent: unknown) => {
      handlePasteCore(rawEvent, false);
    };

    const handleDocumentPaste = (rawEvent: unknown) => {
      handlePasteCore(rawEvent, true);
    };

    const handleDragEnter = (rawEvent: unknown) => {
      const event = rawEvent as WebDragEventLike | null | undefined;
      if (!event || !hasDroppablePayload(event.dataTransfer)) {
        return;
      }
      dragDepth += 1;
      event.preventDefault();
      setDropHighlight(true);
    };

    const handleDragOver = (rawEvent: unknown) => {
      const event = rawEvent as WebDragEventLike | null | undefined;
      if (!event || !hasDroppablePayload(event.dataTransfer)) {
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) {
        try {
          event.dataTransfer.dropEffect = "copy";
        } catch {
          // Ignore read-only dropEffect in mock environments.
        }
      }
      setDropHighlight(true);
    };

    const handleDragLeave = () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        setDropHighlight(false);
      }
    };

    const handleDrop = (rawEvent: unknown) => {
      const event = rawEvent as WebDragEventLike | null | undefined;
      dragDepth = 0;
      setDropHighlight(false);
      if (!event || !onImportFilesRef.current) {
        return;
      }
      const extracted = extractImportedFilesFromDataTransfer(
        event.dataTransfer,
        { ignoreWhenPlainTextPresent: false },
      );
      if (extracted.files.length === 0 && extracted.uriPaths.length === 0) {
        return;
      }
      const originEpoch = getCurrentSessionEpoch();
      event.preventDefault();
      event.stopPropagation();
      onImportFilesRef.current({
        files: extracted.files,
        uriPaths: extracted.uriPaths,
        bracketedPaste: terminalModeStateRef.current.bracketedPaste,
        sessionEpoch: originEpoch,
      });
    };

    // Register capture-phase surface listeners BEFORE new Restty(...) so our
    // keyboard, screenshot paste, drag-drop, and custom right-click context
    // menu handlers ALWAYS run ahead of any internal restty DOM listeners!
    container.addEventListener?.("keydown", handleKeyDown, { capture: true });
    container.addEventListener?.("keyup", handleKeyUp, { capture: true });
    container.addEventListener?.("compositionstart", handleCompositionStart, {
      capture: true,
    });
    container.addEventListener?.("compositionend", handleCompositionEnd, {
      capture: true,
    });
    container.addEventListener?.("beforeinput", handleBeforeInputCapture, {
      capture: true,
    });
    container.addEventListener?.("input", handleInputCapture, {
      capture: true,
    });
    container.addEventListener?.("paste", handlePaste, { capture: true });
    container.addEventListener?.("contextmenu", handleContextMenu, {
      capture: true,
    });
    container.addEventListener?.("focusin", handleContainerFocusIn);
    container.addEventListener?.("pointerdown", handleContainerPointerDown);
    container.addEventListener?.("dragenter", handleDragEnter);
    container.addEventListener?.("dragover", handleDragOver);
    container.addEventListener?.("dragleave", handleDragLeave);
    container.addEventListener?.("drop", handleDrop);
    globals.document?.addEventListener?.("keydown", handleDocumentKeyDown, {
      capture: true,
    });
    globals.document?.addEventListener?.("paste", handleDocumentPaste, {
      capture: true,
    });

    const syncRendererOwnedFonts = (nextFonts: readonly LocalFontBuffer[]) => {
      const prevFonts = lastAppliedCalibratedFontsRef.current;
      if (
        prevFonts.length === nextFonts.length &&
        prevFonts.every((f, idx) => f.data === nextFonts[idx]?.data)
      ) {
        return;
      }
      const nextCopy = [...nextFonts];
      lastAppliedCalibratedFontsRef.current = nextCopy;
      onRendererFontsChangeRef.current?.(nextCopy, prevFonts);
    };

    const mountRestty = async () => {
      const initialFontKey = fontReloadKeyRef.current;

      onFontsLoadingChangeRef.current?.(true);
      let loadedFonts: readonly LocalFontBuffer[] = [];
      let initialLoadWasCancelled = false;
      try {
        const rawLoaded = await loadFontsRef.current();
        const unwrapped = unwrapLoadFontsResult(rawLoaded);
        initialLoadWasCancelled = unwrapped.cancelled;
        loadedFonts = unwrapped.buffers;
      } catch {
        loadedFonts = [];
      } finally {
        if (!disposed) {
          onFontsLoadingChangeRef.current?.(false);
        }
      }

      if (disposed || containerRef.current !== container) {
        if (loadedFonts.length > 0) {
          onFontsDisposedRef.current?.(loadedFonts);
        }
        return;
      }

      const initialPartition = partitionValidLocalFonts(loadedFonts);
      const validFonts = initialPartition.valid;
      const initialRejectedFonts = initialPartition.rejected;
      if (initialPartition.rejectedBuffers.length > 0) {
        onFontsDisposedRef.current?.(initialPartition.rejectedBuffers);
      }
      lastValidFontsRef.current = validFonts;
      onFontWarningRef.current?.(!hasPrimaryLocalFont(validFonts));

      const initialSettings = settingsRef.current;
      const primaryFont = validFonts.find((f) => f.kind === "primary");
      const cjkFont = validFonts.find((f) => f.kind === "cjk");
      const effectiveCjkScale = computeAutoCjkScale(
        primaryFont?.metrics,
        cjkFont?.metrics,
        initialSettings.cjkFontScale,
      );
      const fontScaleOverrides = buildCjkFontScaleOverrides(effectiveCjkScale);
      appliedEffectiveCjkScaleRef.current =
        fontScaleOverrides.length > 0 ? fontScaleOverrides[0]!.scale : 1.0;
      const effectiveFontSize = computeEffectiveFontSize(
        initialSettings.fontSize,
        zoomDeltaRef.current,
      );
      const initialDpr = readCurrentDpr();
      const calibratedFonts = applyPrimaryFontMetrics(
        validFonts,
        initialSettings.lineHeight,
        initialSettings.cellWidth,
        { fontSizePx: effectiveFontSize * initialDpr },
      );
      lastAppliedPrimaryBytesRef.current =
        findPrimaryFontBytes(calibratedFonts);
      const resolvedFonts = ensureLocalOnlyFonts(
        calibratedFonts,
        initialSettings.fontFamily,
      );
      const { theme: initialTheme, bgHex: initialBgHex } =
        resolveCurrentThemeAndBg();
      activeThemeIsDarkRef.current = isDarkThemeBgHex(initialBgHex);
      if (container.style) {
        container.style.backgroundColor = initialBgHex;
      }

      paneSessionController = createPaneManagedResttyRuntimeSession({
        onAcquireCoreGeneration: () => {
          coreLostDuringInitReason = null;
        },
        onCoreGenerationLost: (_generation, reason) => {
          if (disposed) {
            return;
          }
          coreLostDuringInitReason = reason;
          triggerAutoRecovery(reason);
        },
        getIsDarkTheme: () => activeThemeIsDarkRef.current,
      });
      activatePaneGlyphPolicyRef.current = () => {
        paneSessionController?.activatePaneGlyphPolicy();
      };

      const ptyTransport: PtyTransport = {
        connect(options: PtyConnectOptions): void {
          const prevEpoch = getCurrentSessionEpoch();
          ptyCallbacksRef.current = options.callbacks;
          ptyConnectedRef.current = true;
          internalSessionEpochRef.current += 1;
          markImeCompositionCancelledOnSwitch(prevEpoch);
          decoderRef.current.reset();
          syncOutputStateRef.current = INITIAL_SYNC_OUTPUT_STATE;
          terminalModeStateRef.current = INITIAL_TERMINAL_MODE_STATE;

          if (pendingShellRef.current !== null) {
            const shell = pendingShellRef.current;
            pendingShellRef.current = null;
            options.callbacks.onConnect?.();
            options.callbacks.onStatus?.(shell);
          }

          flushPendingOutput();

          const rawCols =
            typeof options.cols === "number" && Number.isFinite(options.cols)
              ? Math.round(options.cols)
              : null;
          const rawRows =
            typeof options.rows === "number" && Number.isFinite(options.rows)
              ? Math.round(options.rows)
              : null;
          // M2: Never forward undersized (<10x4) initial grids to the PTY.
          if (
            (rawCols !== null && rawCols < 10) ||
            (rawRows !== null && rawRows < 4)
          ) {
            const fallbackGrid =
              observedTermSizeRef.current ?? lastReportedGridRef.current;
            if (
              fallbackGrid &&
              fallbackGrid.cols >= 10 &&
              fallbackGrid.rows >= 4
            ) {
              pendingConnectDeferralRef.current = false;
              lastReportedGridRef.current = fallbackGrid;
              pendingRejectedGridRef.current = null;
              onConnectRef.current(fallbackGrid);
            } else {
              pendingConnectDeferralRef.current = true;
            }
            return;
          }

          const initialCols = rawCols ?? 120;
          const initialRows = rawRows ?? 36;
          pendingConnectDeferralRef.current = false;
          lastReportedGridRef.current = {
            cols: initialCols,
            rows: initialRows,
          };
          pendingRejectedGridRef.current = null;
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
          // R5-M2 + R8-H1 + R7-H3: Drop stale cross-epoch IME commits at the
          // ptyTransport boundary during compositionend while restty resets
          // `imeState.composing = false`; scope reply suppression strictly to
          // emulator writes produced while processing PTY output.
          const isEmulatorReply = processingOutputDepthRef.current > 0;
          if (!isEmulatorReply && suppressStaleImeSendRef.current) {
            return false;
          }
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
          const roundedCols = Math.round(cols);
          const roundedRows = Math.round(rows);
          if (roundedCols < 10 || roundedRows < 4) {
            return false;
          }
          if (!isContainerRenderable()) {
            // BR1-M2: Remember valid non-collapsed grid changes (e.g. fontSize
            // or font family updates while hidden) so restore reconciles PTY.
            pendingRejectedGridRef.current = {
              cols: roundedCols,
              rows: roundedRows,
            };
            return false;
          }
          pendingRejectedGridRef.current = null;
          lastReportedGridRef.current = {
            cols: roundedCols,
            rows: roundedRows,
          };
          if (pendingConnectDeferralRef.current) {
            pendingConnectDeferralRef.current = false;
            onConnectRef.current({ cols: roundedCols, rows: roundedRows });
            return true;
          }
          onResizeRef.current(roundedCols, roundedRows);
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
        session: paneSessionController.session,
        surface: {
          createInitialPane: { focus: autoFocusRef.current },
          autoInit: false,
          shortcuts: false,
          searchUi: {
            enabled: true,
            shortcut: false,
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
          fontSize: effectiveFontSize,
          fontSizeMode: "em",
          alphaBlending: resolveAlphaBlending(initialBgHex),
          ...(fontScaleOverrides.length > 0
            ? { fontScaleOverrides: [...fontScaleOverrides] }
            : {}),
          ligatures: initialSettings.ligatures,
          // R5-L6: Force effective runtime `fontHinting: false` while
          // `text-shaper@0.1.28`'s TrueType bytecode VM is pinned so even
          // saved `fontHinting: true` never corrupts uppercase `M`/symbol glyphs!
          fontHinting: false,
          fontHintTarget: resolveFontHintTarget(initialDpr),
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
      syncRendererOwnedFonts(calibratedFonts);
      try {
        restty = new Restty(config);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        syncRendererOwnedFonts([]);
        lastReportedBackendRef.current = "none";
        onBackendChangeRef.current?.("none");
        onRendererErrorRef.current?.("none", message);
        onFontsAppliedRef.current?.({
          fontReloadKey: initialFontKey,
          fonts: validFonts,
          accepted: [],
          rejected: [
            ...initialRejectedFonts,
            ...toAppliedFontRefs(validFonts).map((ref) => ({
              ...ref,
              reason: message,
            })),
          ],
          ok: false,
          error: message,
        });
        if (lastValidFontsRef.current.length > 0) {
          const failedFonts = lastValidFontsRef.current;
          lastValidFontsRef.current = [];
          onFontsDisposedRef.current?.(failedFonts);
        }
        return;
      }

      if (disposed) {
        syncRendererOwnedFonts([]);
        try {
          restty.destroy();
        } catch {
          // Ignore teardown errors on cancelled mount.
        }
        return;
      }

      resttyRef.current = restty;
      const resnapFontsForScale = () => {
        if (disposed || resttyRef.current !== restty) {
          return;
        }
        const rawFonts = lastValidFontsRef.current;
        if (rawFonts.length === 0) {
          return;
        }
        const curSettings = settingsRef.current;
        const curFontSize = computeEffectiveFontSize(
          curSettings.fontSize,
          zoomDeltaRef.current,
        );
        const curDpr = readCurrentDpr();
        const nextCalibrated = applyPrimaryFontMetrics(
          rawFonts,
          curSettings.lineHeight,
          curSettings.cellWidth,
          { fontSizePx: curFontSize * curDpr },
        );
        const nextPrimaryBytes = findPrimaryFontBytes(nextCalibrated);
        const prevPrimaryBytes = lastAppliedPrimaryBytesRef.current;
        if (bytesEqual(prevPrimaryBytes, nextPrimaryBytes)) {
          return;
        }
        lastAppliedPrimaryBytesRef.current = nextPrimaryBytes;
        syncRendererOwnedFonts(nextCalibrated);
        activatePaneGlyphPolicyRef.current();
        void restty
          .setFonts(
            ensureLocalOnlyFonts(nextCalibrated, curSettings.fontFamily),
          )
          .then(() => {
            if (!disposed && resttyRef.current === restty) {
              if (!safeUpdateSize(true)) {
                hiddenMetricsDirtyRef.current = true;
              } else {
                reconcileVisibleGridIfChanged();
              }
            }
          })
          .catch(() => undefined);
      };
      resnapFontsForScaleRef.current = resnapFontsForScale;

      const reconciler = createFontReconciler<LoadFontsResult>(
        async (_key, nextLoadedResult) => {
          const unwrapped = unwrapLoadFontsResult(nextLoadedResult);
          if (unwrapped.cancelled) {
            return;
          }
          if (disposed || resttyRef.current !== restty) {
            if (unwrapped.buffers.length > 0) {
              onFontsDisposedRef.current?.(unwrapped.buffers);
            }
            return;
          }
          const partition = partitionValidLocalFonts(unwrapped.buffers);
          const nextValid = partition.valid;
          const nextRejected = partition.rejected;
          if (partition.rejectedBuffers.length > 0) {
            onFontsDisposedRef.current?.(partition.rejectedBuffers);
          }
          const prevValidFonts = lastValidFontsRef.current;
          lastValidFontsRef.current = nextValid;
          onFontWarningRef.current?.(!hasPrimaryLocalFont(nextValid));
          const nextSettings = settingsRef.current;
          const nextFontSize = computeEffectiveFontSize(
            nextSettings.fontSize,
            zoomDeltaRef.current,
          );
          const nextCalibrated = applyPrimaryFontMetrics(
            nextValid,
            nextSettings.lineHeight,
            nextSettings.cellWidth,
            { fontSizePx: nextFontSize * readCurrentDpr() },
          );
          lastAppliedPrimaryBytesRef.current =
            findPrimaryFontBytes(nextCalibrated);
          syncRendererOwnedFonts(nextCalibrated);
          activatePaneGlyphPolicyRef.current();
          try {
            await restty.setFonts(
              ensureLocalOnlyFonts(nextCalibrated, nextSettings.fontFamily),
            );
          } catch (err) {
            syncRendererOwnedFonts([]);
            if (prevValidFonts.length > 0) {
              onFontsDisposedRef.current?.(prevValidFonts);
            }
            if (!disposed && resttyRef.current === restty) {
              const message = err instanceof Error ? err.message : String(err);
              onFontsAppliedRef.current?.({
                fontReloadKey: _key,
                fonts: nextValid,
                accepted: [],
                rejected: [
                  ...nextRejected,
                  ...toAppliedFontRefs(nextValid).map((ref) => ({
                    ...ref,
                    reason: message,
                  })),
                ],
                ok: false,
                error: message,
              });
            }
            throw err;
          }
          if (prevValidFonts.length > 0) {
            onFontsDisposedRef.current?.(prevValidFonts);
          }
          if (!disposed && resttyRef.current === restty) {
            const reconciled = reconcileLoadedResttyFonts(
              restty,
              activePaneRef,
              nextValid,
              nextRejected,
            );
            if (reconciled.newlyRejectedBuffers.length > 0) {
              const acceptedSet = new Set(reconciled.acceptedBuffers);
              lastValidFontsRef.current = reconciled.acceptedBuffers;
              syncRendererOwnedFonts(
                nextCalibrated.filter((_entry, idx) =>
                  acceptedSet.has(nextValid[idx]!),
                ),
              );
              onFontsDisposedRef.current?.(reconciled.newlyRejectedBuffers);
            }
            onFontsAppliedRef.current?.({
              fontReloadKey: _key,
              fonts: reconciled.acceptedBuffers,
              accepted: reconciled.accepted,
              rejected: reconciled.rejected,
              ok: true,
              error: null,
            });
            if (!safeUpdateSize(true)) {
              hiddenMetricsDirtyRef.current = true;
            } else {
              reconcileVisibleGridIfChanged();
            }
            // R4-M16: Recalculate CJK fontScaleOverrides from actually applied
            // fonts and trigger clean reconfigure ONLY if overrides changed!
            const nextPrimary = reconciled.acceptedBuffers.find(
              (f) => f.kind === "primary",
            );
            const nextCjk = reconciled.acceptedBuffers.find(
              (f) => f.kind === "cjk",
            );
            const nextEffectiveCjk = computeAutoCjkScale(
              nextPrimary?.metrics,
              nextCjk?.metrics,
              nextSettings.cjkFontScale,
            );
            const nextOverrides = buildCjkFontScaleOverrides(nextEffectiveCjk);
            const normalizedNextScale =
              nextOverrides.length > 0 ? nextOverrides[0]!.scale : 1.0;
            if (
              Math.abs(
                normalizedNextScale - appliedEffectiveCjkScaleRef.current,
              ) >= 0.005
            ) {
              appliedEffectiveCjkScaleRef.current = normalizedNextScale;
              onFontScaleOverridesChangeRef.current?.(normalizedNextScale);
            }
          }
        },
        (discardedResult) => {
          const discarded = unwrapLoadFontsResult(discardedResult);
          if (!discarded.cancelled && discarded.buffers.length > 0) {
            onFontsDisposedRef.current?.(discarded.buffers);
          }
        },
      );
      if (!initialLoadWasCancelled) {
        reconciler.markInitialApplied(initialFontKey);
      }
      fontReconcilerRef.current = reconciler;

      const activePane = restty.getActivePane();
      if (!activePane) {
        syncRendererOwnedFonts([]);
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
      activePaneDomRef.current = activePaneRef;
      activePaneLifecycleStateFn = () => activePane.runtime.lifecycle.state();
      enforceFullBleedPaneStyles(container, activePaneRef, initialBgHex, {
        snapToDpr: readCurrentDpr(),
      });
      attachCanvasContextLostListener(activePaneRef);
      instrumentPaneCanvasGetContext(activePaneRef);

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
              const lostReason = getCurrentCoreLostReason();
              if (lostReason !== null) {
                invalidateAcquiredCore();
                triggerAutoRecovery(lostReason);
              } else {
                onRendererErrorRef.current?.("none");
              }
            }
          } else if (event.type === "state" && event.state === "failed") {
            const lostReason = getCurrentCoreLostReason();
            if (lostReason !== null) {
              invalidateAcquiredCore();
              triggerAutoRecovery(lostReason);
              return;
            }
            const failedBackend = (restty.getBackend() ?? "").trim() || "none";
            lastReportedBackendRef.current = failedBackend;
            onBackendChangeRef.current?.(failedBackend);
            onRendererErrorRef.current?.(failedBackend);
          } else if (event.type === "term-size") {
            const termEvt = event as {
              readonly cols?: unknown;
              readonly rows?: unknown;
            };
            const nextCols =
              typeof termEvt.cols === "number" && Number.isFinite(termEvt.cols)
                ? Math.round(termEvt.cols)
                : 0;
            const nextRows =
              typeof termEvt.rows === "number" && Number.isFinite(termEvt.rows)
                ? Math.round(termEvt.rows)
                : 0;
            if (nextCols >= 10 && nextRows >= 4) {
              observedTermSizeRef.current = { cols: nextCols, rows: nextRows };
              if (isContainerRenderable()) {
                if (pendingConnectDeferralRef.current) {
                  pendingConnectDeferralRef.current = false;
                  lastReportedGridRef.current = {
                    cols: nextCols,
                    rows: nextRows,
                  };
                  onConnectRef.current({ cols: nextCols, rows: nextRows });
                } else {
                  reconcileVisibleGridIfChanged();
                }
              }
            }
          }
        },
      );

      const triggerOrDeferInitRecovery = async (
        reason: string,
      ): Promise<void> => {
        invalidateAcquiredCore();
        if (triggerAutoRecovery(reason)) {
          return;
        }
        // H4: Container became hidden during async lifecycle.init(); keep a
        // cancellable visibility waiter armed so recovery fires as soon as the
        // pane returns to view instead of stranding this slot.
        const visibleAgain = await waitUntilContainerVisible();
        if (!visibleAgain || disposed || resttyRef.current !== restty) {
          return;
        }
        triggerAutoRecovery(pendingRecoveryReason ?? reason);
      };

      // BR1-H2 + M2: Wait until container is genuinely visible & grid-capable
      // (>= 10 cols x 4 rows, !display-none, visibilityState === "visible")
      // before calling lifecycle.init() so a hidden/collapsed tab never
      // initializes a 0x0 WebGPU swapchain or publishes 10x4 to the PTY.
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
        const lostReason = getCurrentCoreLostReason();
        if (
          lostReason !== null ||
          RECOVERABLE_GPU_INIT_ERROR_RE.test(message)
        ) {
          await triggerOrDeferInitRecovery(lostReason ?? message);
          return;
        }
        const failedBackend = (restty.getBackend() ?? "").trim() || "none";
        syncRendererOwnedFonts([]);
        lastReportedBackendRef.current = failedBackend;
        onBackendChangeRef.current?.(failedBackend);
        onRendererErrorRef.current?.(failedBackend, message);
        onFontsAppliedRef.current?.({
          fontReloadKey: initialFontKey,
          fonts: validFonts,
          accepted: [],
          rejected: [
            ...initialRejectedFonts,
            ...toAppliedFontRefs(validFonts).map((ref) => ({
              ...ref,
              reason: message,
            })),
          ],
          ok: false,
          error: message,
        });
        if (lastValidFontsRef.current.length > 0) {
          const failedFonts = lastValidFontsRef.current;
          lastValidFontsRef.current = [];
          onFontsDisposedRef.current?.(failedFonts);
        }
        return;
      }

      if (disposed || resttyRef.current !== restty) {
        return;
      }

      // BR1-H3 + H4: If this pane's WebGPU core generation was lost during
      // async init(), invalidate strictly that generation and recover now or
      // upon becoming visible again.
      const lostDuringInitReason = getCurrentCoreLostReason();
      if (lostDuringInitReason !== null) {
        await triggerOrDeferInitRecovery(lostDuringInitReason);
        return;
      }

      const lifecycleState = activePane.runtime.lifecycle.state();
      const resolvedBackend = (restty.getBackend() ?? "").trim();
      if (lifecycleState !== "ready" || !isReadyGpuBackend(resolvedBackend)) {
        const reported = resolvedBackend || "none";
        syncRendererOwnedFonts([]);
        lastReportedBackendRef.current = reported;
        onBackendChangeRef.current?.(reported);
        onRendererErrorRef.current?.(reported);
        onFontsAppliedRef.current?.({
          fontReloadKey: initialFontKey,
          fonts: validFonts,
          accepted: [],
          rejected: [
            ...initialRejectedFonts,
            ...toAppliedFontRefs(validFonts).map((ref) => ({
              ...ref,
              reason: `GPU renderer not ready (${reported})`,
            })),
          ],
          ok: false,
          error: `GPU renderer not ready (${reported})`,
        });
        if (lastValidFontsRef.current.length > 0) {
          const failedFonts = lastValidFontsRef.current;
          lastValidFontsRef.current = [];
          onFontsDisposedRef.current?.(failedFonts);
        }
        return;
      }

      // R5-M11 / R6-M13 / R7-M9: Publish accepted/rejected Font Diagnostics
      // ONLY AFTER GPU lifecycle.init() succeeds, GPU backend is ready, AND
      // actual loaded faces are reconciled against `restty`!
      if (!initialLoadWasCancelled) {
        const reconciled = reconcileLoadedResttyFonts(
          restty,
          activePaneRef,
          validFonts,
          initialRejectedFonts,
        );
        if (reconciled.newlyRejectedBuffers.length > 0) {
          const acceptedSet = new Set(reconciled.acceptedBuffers);
          lastValidFontsRef.current = reconciled.acceptedBuffers;
          syncRendererOwnedFonts(
            calibratedFonts.filter((_entry, idx) =>
              acceptedSet.has(validFonts[idx]!),
            ),
          );
          onFontsDisposedRef.current?.(reconciled.newlyRejectedBuffers);
        }
        onFontsAppliedRef.current?.({
          fontReloadKey: initialFontKey,
          fonts: reconciled.acceptedBuffers,
          accepted: reconciled.accepted,
          rejected: reconciled.rejected,
          ok: true,
          error: null,
        });
      }

      // BR1-H2: Re-verify measurable visibility AFTER async lifecycle.init()
      // and BEFORE connectPty("") in case the pane collapsed during init.
      if (!evaluateCurrentVisibility().result.visible) {
        const stillVisible = await waitUntilContainerVisible();
        if (!stillVisible || disposed || resttyRef.current !== restty) {
          return;
        }
        const postWaitLostReason = getCurrentCoreLostReason();
        if (postWaitLostReason !== null) {
          await triggerOrDeferInitRecovery(postWaitLostReason);
          return;
        }
      }

      lastReportedBackendRef.current = resolvedBackend;
      onBackendChangeRef.current?.(resolvedBackend);

      // BR1-L1: Dynamically re-resolve and apply the latest theme & background
      // hex after (possibly deferred) startup rather than using stale initialBgHex.
      applyCurrentTheme(restty);
      attachCanvasContextLostListener(activePaneRef);
      instrumentPaneCanvasGetContext(activePaneRef);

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
        try {
          const dpRo = new ResizeObserverCtor(() => {
            if (disposed || !mountInitialized) {
              return;
            }
            const nextDpr = readCurrentDpr();
            lastObservedDpr = nextDpr;
            syncFontHintTarget(resttyRef.current, nextDpr);
            armDprListener();
            syncVisibilityAndSize(true);
          });
          dpRo.observe(container, { box: "device-pixel-content-box" });
          devicePixelResizeObserver = dpRo;
        } catch {
          // Fallback for engines that do not support device-pixel-content-box.
          devicePixelResizeObserver = null;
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
      globals.addEventListener?.("focus", handleWindowFocus);
      globals.addEventListener?.("blur", handleWindowBlur);
      globals.addEventListener?.("pageshow", handleWindowPageShow);
      globals.addEventListener?.("pagehide", handleWindowPageHide);
      windowListenersAttached = true;
      armDprListener();

      let lastWakeTickAt = Date.now();
      wakeDriftInterval = setInterval(() => {
        const now = Date.now();
        const elapsed = now - lastWakeTickAt;
        lastWakeTickAt = now;
        if (disposed || !mountInitialized) {
          return;
        }
        if (elapsed > WAKE_DRIFT_THRESHOLD_MS) {
          probePaneLiveness("wake");
        } else {
          syncDprIfChanged();
        }
      }, WAKE_DRIFT_POLL_MS);

      try {
        let sized = hiddenMetricsDirtyRef.current
          ? reconcileHiddenMetrics(restty)
          : safeUpdateSize(false);
        if (!sized) {
          const visibleForSize = await waitUntilContainerVisible();
          if (!visibleForSize || disposed || resttyRef.current !== restty) {
            return;
          }
          sized = hiddenMetricsDirtyRef.current
            ? reconcileHiddenMetrics(restty)
            : safeUpdateSize(false);
        }
        if (!sized || disposed || resttyRef.current !== restty) {
          return;
        }
        snapPaneCanvasToPhysicalPixels(
          container,
          activePaneRef,
          readCurrentDpr(),
        );
        restty.connectPty("");
        mountInitialized = true;
        reportSurfaceWidth(readElementRect(container).width);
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

      if (
        initialLoadWasCancelled ||
        fontReloadKeyRef.current !== initialFontKey
      ) {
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
      mountInitialized = false;
      pendingConnectDeferralRef.current = false;
      syncOutputStateRef.current = INITIAL_SYNC_OUTPUT_STATE;
      terminalModeStateRef.current = INITIAL_TERMINAL_MODE_STATE;
      pressedKittyCodes.clear();
      imeComposing = false;
      compositionStartEpoch = null;
      cancelledCompositionOriginEpoch = null;
      cancelledCompositionExpiresAt = 0;
      suppressStaleImeSendRef.current = false;
      imeSuppressedKeyIds.clear();
      clearPressedKittyCodesRef.current = () => undefined;
      clearActivePasteGestureRef.current = () => undefined;
      markImeCompositionCancelledOnSwitchRef.current = () => undefined;
      activatePaneGlyphPolicyRef.current = () => undefined;
      mountedVisiblePanes.delete(paneInstanceId);
      if (activeVisiblePaneId === paneInstanceId) {
        activeVisiblePaneId = resolveActiveVisiblePane();
      }
      clearPendingPasteFallback("dispose");
      syncRendererOwnedFonts([]);
      if (lastValidFontsRef.current.length > 0) {
        const disposedFonts = lastValidFontsRef.current;
        lastValidFontsRef.current = [];
        onFontsDisposedRef.current?.(disposedFonts);
      }
      dragDepth = 0;
      closeContextMenu();
      setDropHighlight(false);
      safeUpdateSizeRef.current = () => false;
      resnapFontsForScaleRef.current = () => undefined;
      pasteWithImageSupportRef.current = async () => false;
      stopFrameProbe();
      cancelVisibilityWait?.();
      cancelVisibilityWait = null;
      if (wakeDriftInterval !== null) {
        clearInterval(wakeDriftInterval);
        wakeDriftInterval = null;
      }
      clearAllTrackedTimers();
      fontReconcilerRef.current?.cancel();
      fontReconcilerRef.current = null;
      unsubscribeRuntimeEvents?.();
      unsubscribeRuntimeEvents = null;
      detachCanvasContextLostListener();
      restorePaneCanvasGetContext();
      detachDprListener();
      paneSessionController?.dispose();
      paneSessionController = null;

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
      devicePixelResizeObserver?.disconnect();
      devicePixelResizeObserver = null;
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
        globals.removeEventListener?.("focus", handleWindowFocus);
        globals.removeEventListener?.("blur", handleWindowBlur);
        globals.removeEventListener?.("pageshow", handleWindowPageShow);
        globals.removeEventListener?.("pagehide", handleWindowPageHide);
        windowListenersAttached = false;
      }

      container.removeEventListener?.("keydown", handleKeyDown, {
        capture: true,
      });
      container.removeEventListener?.("keyup", handleKeyUp, {
        capture: true,
      });
      container.removeEventListener?.(
        "compositionstart",
        handleCompositionStart,
        { capture: true },
      );
      container.removeEventListener?.("compositionend", handleCompositionEnd, {
        capture: true,
      });
      container.removeEventListener?.("beforeinput", handleBeforeInputCapture, {
        capture: true,
      });
      container.removeEventListener?.("input", handleInputCapture, {
        capture: true,
      });
      container.removeEventListener?.("paste", handlePaste, {
        capture: true,
      });
      container.removeEventListener?.("contextmenu", handleContextMenu, {
        capture: true,
      });
      container.removeEventListener?.("focusin", handleContainerFocusIn);
      container.removeEventListener?.(
        "pointerdown",
        handleContainerPointerDown,
      );
      container.removeEventListener?.("dragenter", handleDragEnter);
      container.removeEventListener?.("dragover", handleDragOver);
      container.removeEventListener?.("dragleave", handleDragLeave);
      container.removeEventListener?.("drop", handleDrop);
      globals.document?.removeEventListener?.(
        "keydown",
        handleDocumentKeyDown,
        { capture: true },
      );
      globals.document?.removeEventListener?.("paste", handleDocumentPaste, {
        capture: true,
      });

      const activeInstance = resttyRef.current;
      resttyRef.current = null;
      activePaneRef = null;
      activePaneDomRef.current = null;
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
    instance.setFontSize(
      computeEffectiveFontSize(settings.fontSize, zoomDeltaRef.current),
    );
    resnapFontsForScaleRef.current();
    if (!safeUpdateSizeRef.current(true)) {
      hiddenMetricsDirtyRef.current = true;
    }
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
    // R5-L6: Keep runtime fontHinting forced to false while text-shaper@0.1.28 is pinned.
    instance.setFontHinting(false);
    syncFontHintTarget(instance, readGlobalDpr());
  }, [settings.fontHinting]);

  // R4-M16: Reuse resident cached font bytes without re-downloading when ONLY
  // lineHeight or cellWidth changes!
  useEffect(() => {
    if (!resttyRef.current) {
      return;
    }
    resnapFontsForScaleRef.current();
  }, [settings.lineHeight, settings.cellWidth]);

  // R4-M16: Recalculate CJK fontScaleOverrides from resident loaded fonts when
  // cjkFontScale changes, triggering clean renderer reconfigure ONLY if the
  // effective scale override actually changed (zero font re-download!).
  useEffect(() => {
    if (!resttyRef.current) {
      return;
    }
    const resident = lastValidFontsRef.current;
    const primaryFont = resident.find((f) => f.kind === "primary");
    const cjkFont = resident.find((f) => f.kind === "cjk");
    const nextEffective = computeAutoCjkScale(
      primaryFont?.metrics,
      cjkFont?.metrics,
      settings.cjkFontScale,
    );
    const nextOverrides = buildCjkFontScaleOverrides(nextEffective);
    const normalizedNextScale =
      nextOverrides.length > 0 ? nextOverrides[0]!.scale : 1.0;
    if (
      Math.abs(normalizedNextScale - appliedEffectiveCjkScaleRef.current) >=
      0.005
    ) {
      appliedEffectiveCjkScaleRef.current = normalizedNextScale;
      onFontScaleOverridesChangeRef.current?.(normalizedNextScale);
    }
  }, [settings.cjkFontScale]);

  useEffect(() => {
    const instance = resttyRef.current;
    if (!instance) {
      return;
    }
    applyCurrentTheme(instance);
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

const LEGACY_OVERFLOW_PANELS_PREFIX = "paseo.ghostty.overflowPanels.";
const LEGACY_OVERFLOW_PANELS_V1_KEY = "paseo.ghostty.overflowPanels.v1";
const LEGACY_OVERFLOW_PANELS_V2_DEFAULT_KEY =
  "paseo.ghostty.overflowPanels.v2:default";
const LEGACY_OVERFLOW_PANEL_ID_RE = /^terminal-\d+$/;
const MAX_LEGACY_OVERFLOW_PANEL_IDS = 32;

function resolveLegacyOverflowStorageKeys(
  _storage: WebStorageLike,
  namespace?: string,
): Set<string> {
  // R5-M16: Strictly scope legacy overflow keys to `namespace`'s own storage
  // key (never sweeping other daemons' keys!). When `namespace` is omitted,
  // target ONLY the unscoped v1 + v2:default keys.
  if (typeof namespace === "string" && namespace.trim().length > 0) {
    const clean = namespace
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .slice(0, 64);
    if (clean) {
      return new Set<string>([`${LEGACY_OVERFLOW_PANELS_PREFIX}v2:${clean}`]);
    }
  }
  return new Set<string>([
    LEGACY_OVERFLOW_PANELS_V1_KEY,
    LEGACY_OVERFLOW_PANELS_V2_DEFAULT_KEY,
  ]);
}

/**
 * R4-M2: Inspects legacy `paseo.ghostty.overflowPanels.*` keys in `localStorage`
 * BEFORE clearing so upgrading from a prior build with live PTY sessions in a
 * legacy `terminal-N` slot can keep a temporary compatibility route strictly
 * for those live slots until closed.
 */
export function readLegacyOverflowPanelIds(namespace?: string): string[] {
  if (!isWebHost()) {
    return [];
  }
  try {
    const storage = getWebGlobals().localStorage;
    if (!storage || typeof storage.getItem !== "function") {
      return [];
    }
    const keys = resolveLegacyOverflowStorageKeys(storage, namespace);
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const key of keys) {
      const raw = storage.getItem(key);
      if (!raw) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      const candidates: unknown[] = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === "object" &&
            Array.isArray((parsed as { readonly panelIds?: unknown }).panelIds)
          ? ((parsed as { readonly panelIds: unknown[] }).panelIds)
          : [];
      for (const item of candidates) {
        const value =
          typeof item === "string"
            ? item.trim()
            : item &&
                typeof item === "object" &&
                typeof (item as { readonly panelId?: unknown }).panelId ===
                  "string"
              ? (item as { readonly panelId: string }).panelId.trim()
              : "";
        if (
          value &&
          LEGACY_OVERFLOW_PANEL_ID_RE.test(value) &&
          !seen.has(value)
        ) {
          seen.add(value);
          ids.push(value);
          if (ids.length >= MAX_LEGACY_OVERFLOW_PANEL_IDS) {
            return ids;
          }
        }
      }
    }
    return ids;
  } catch {
    return [];
  }
}

/**
 * R4-M2: Rewrites legacy overflow storage strictly to `keepPanelIds` when
 * live legacy PTY slots still exist, or wipes all legacy keys cleanly when
 * `keepPanelIds` is empty.
 */
export function retainLegacyOverflowPanelIds(
  keepPanelIds: readonly string[],
  namespace?: string,
): void {
  const validKeep = keepPanelIds
    .map((id) => id.trim())
    .filter((id) => LEGACY_OVERFLOW_PANEL_ID_RE.test(id));
  clearLegacyOverflowPanels(namespace);
  if (validKeep.length === 0 || !isWebHost()) {
    return;
  }
  try {
    const storage = getWebGlobals().localStorage;
    if (!storage || typeof storage.setItem !== "function") {
      return;
    }
    const cleanNs =
      typeof namespace === "string" && namespace.trim().length > 0
        ? namespace
            .trim()
            .replace(/[^a-zA-Z0-9._-]+/g, "_")
            .slice(0, 64)
        : "default";
    const key = `${LEGACY_OVERFLOW_PANELS_PREFIX}v2:${cleanNs || "default"}`;
    storage.setItem(key, JSON.stringify([...new Set(validKeep)]));
  } catch {
    // Ignore restricted storage environments.
  }
}

/**
 * Clean Single-Menu-Entry Architecture: removes any legacy overflow panel keys
 * (`paseo.ghostty.overflowPanels.*`) left behind in `localStorage` by older
 * builds so Paseo's `+` New Tab menu stays strictly clean with a single
 * `Ghostty Terminal` entry.
 */
export function clearLegacyOverflowPanels(namespace?: string): void {
  if (!isWebHost()) {
    return;
  }
  try {
    const storage = getWebGlobals().localStorage;
    if (!storage || typeof storage.removeItem !== "function") {
      return;
    }
    const keysToRemove = resolveLegacyOverflowStorageKeys(storage, namespace);
    for (const key of keysToRemove) {
      storage.removeItem(key);
    }
  } catch {
    // Ignore restricted storage environments.
  }
}

export interface FontMetricsLike {
  readonly unitsPerEm: number;
  readonly ascent: number;
  readonly descent: number;
  readonly lineGap: number;
  readonly capHeight?: number | null;
  readonly xHeight?: number | null;
}

export const CJK_FONT_SCALE_OVERRIDE_REGEX =
  /cjk|pingfang|hiragino|source han|noto sans.*cjk|yahei|stheiti|songti|sarasa|lxgw|wenquanyi|yu gothic|meiryo|simhei|simsun|nanum|apple sd gothic/i;

const SFNT_VERSION_TRUETYPE = 0x00010000;
const SFNT_VERSION_OTTO = 0x4f54544f;
const SFNT_VERSION_APPLE_TRUE = 0x74727565;
const SFNT_TAG_HEAD = 0x68656164;
const SFNT_TAG_HHEA = 0x68686561;
const SFNT_TAG_HMTX = 0x686d7478;
const SFNT_HEAD_CHECKSUM_MAGIC = 0xb1b0afba;

function computeSfntChecksum(
  bytes: Uint8Array,
  offset: number,
  length: number,
): number {
  let sum = 0;
  const end = offset + length;
  let pos = offset;
  while (pos + 4 <= end) {
    const word =
      ((bytes[pos]! << 24) |
        (bytes[pos + 1]! << 16) |
        (bytes[pos + 2]! << 8) |
        bytes[pos + 3]!) >>>
      0;
    sum = (sum + word) >>> 0;
    pos += 4;
  }
  if (pos < end) {
    let tail = 0;
    const rem = end - pos;
    if (rem >= 1) tail |= bytes[pos]! << 24;
    if (rem >= 2) tail |= bytes[pos + 1]! << 16;
    if (rem >= 3) tail |= bytes[pos + 2]! << 8;
    sum = (sum + (tail >>> 0)) >>> 0;
  }
  return sum >>> 0;
}

const SFNT_TAG_CMAP = 0x636d6170;
const SFNT_TAG_MAXP = 0x6d617870;

function lookupCmapGlyphId(
  bytes: Uint8Array,
  view: DataView,
  cmapOffset: number,
  cmapLength: number,
  codePoint: number,
  maxNumGlyphs: number | null = null,
): number | null {
  if (cmapLength < 4 || cmapOffset + cmapLength > bytes.byteLength) {
    return null;
  }
  const cmapEnd = cmapOffset + cmapLength;
  const numTables = view.getUint16(cmapOffset + 2, false);
  if (4 + numTables * 8 > cmapLength) {
    return null;
  }
  let bestFormat4Offset: number | null = null;
  let bestFormat12Offset: number | null = null;
  for (let i = 0; i < numTables; i += 1) {
    const rec = cmapOffset + 4 + i * 8;
    const platformId = view.getUint16(rec, false);
    const encodingId = view.getUint16(rec + 2, false);
    const subRel = view.getUint32(rec + 4, false);
    if (subRel < 4 || subRel + 2 > cmapLength) {
      continue;
    }
    const subOff = cmapOffset + subRel;
    const format = view.getUint16(subOff, false);
    const isUnicode =
      platformId === 0 || (platformId === 3 && (encodingId === 1 || encodingId === 10));
    if (!isUnicode) {
      continue;
    }
    if (format === 12 && bestFormat12Offset === null) {
      bestFormat12Offset = subOff;
    } else if (format === 4 && bestFormat4Offset === null) {
      bestFormat4Offset = subOff;
    }
  }

  // R4-L1: Strictly bound cmap format 12 reads by declared subtable `length`
  // clamped inside `cmap` table bounds and validate `glyphId < maxp.numGlyphs`.
  if (bestFormat12Offset !== null && bestFormat12Offset + 16 <= cmapEnd) {
    const declaredSubLen = view.getUint32(bestFormat12Offset + 4, false);
    if (declaredSubLen >= 16 && bestFormat12Offset + declaredSubLen <= cmapEnd) {
      const subEnd = Math.min(cmapEnd, bestFormat12Offset + declaredSubLen);
      const numGroups = view.getUint32(bestFormat12Offset + 12, false);
      const maxGroups = Math.floor((subEnd - (bestFormat12Offset + 16)) / 12);
      if (numGroups <= maxGroups) {
        for (let i = 0; i < numGroups; i += 1) {
          const gOff = bestFormat12Offset + 16 + i * 12;
          const startCode = view.getUint32(gOff, false);
          const endCode = view.getUint32(gOff + 4, false);
          if (startCode > endCode) {
            continue;
          }
          if (codePoint >= startCode && codePoint <= endCode) {
            const startGid = view.getUint32(gOff + 8, false);
            const gid = startGid + (codePoint - startCode);
            if (maxNumGlyphs !== null && gid >= maxNumGlyphs) {
              return null;
            }
            return gid;
          }
        }
      }
    }
  }

  // R4-L1: Strictly bound cmap format 4 reads by declared subtable `length`
  // clamped inside `cmap` table bounds and validate `glyphId < maxp.numGlyphs`.
  if (
    bestFormat4Offset !== null &&
    codePoint <= 0xffff &&
    bestFormat4Offset + 14 <= cmapEnd
  ) {
    const declaredSubLen = view.getUint16(bestFormat4Offset + 2, false);
    if (declaredSubLen >= 14 && bestFormat4Offset + declaredSubLen <= cmapEnd) {
      const subEnd = Math.min(cmapEnd, bestFormat4Offset + declaredSubLen);
      const segCountX2 = view.getUint16(bestFormat4Offset + 6, false);
      if (segCountX2 >= 2 && (segCountX2 & 1) === 0) {
        const segCount = segCountX2 >>> 1;
        const endCodeBase = bestFormat4Offset + 14;
        const startCodeBase = endCodeBase + segCountX2 + 2;
        const idDeltaBase = startCodeBase + segCountX2;
        const idRangeOffsetBase = idDeltaBase + segCountX2;
        if (idRangeOffsetBase + segCountX2 <= subEnd) {
          for (let i = 0; i < segCount; i += 1) {
            const endCode = view.getUint16(endCodeBase + i * 2, false);
            if (codePoint > endCode) {
              continue;
            }
            const startCode = view.getUint16(startCodeBase + i * 2, false);
            if (codePoint < startCode) {
              break;
            }
            const idDelta = view.getInt16(idDeltaBase + i * 2, false);
            const idRangeOff = view.getUint16(idRangeOffsetBase + i * 2, false);
            let gid: number;
            if (idRangeOff === 0) {
              gid = (codePoint + idDelta) & 0xffff;
            } else {
              const glyphIdxPos =
                idRangeOffsetBase + i * 2 + idRangeOff + (codePoint - startCode) * 2;
              if (glyphIdxPos < idRangeOffsetBase || glyphIdxPos + 2 > subEnd) {
                return null;
              }
              const rawGid = view.getUint16(glyphIdxPos, false);
              gid = rawGid === 0 ? 0 : (rawGid + idDelta) & 0xffff;
            }
            if (maxNumGlyphs !== null && gid >= maxNumGlyphs) {
              return null;
            }
            return gid;
          }
        }
      }
    }
  }
  return null;
}

function readPrimaryMonospaceAdvanceUnits(
  bytes: Uint8Array,
  view: DataView,
  hheaOffset: number,
  hmtxOffset: number,
  hmtxLength: number,
  cmapOffset: number | null,
  cmapLength: number,
  maxNumGlyphs: number | null = null,
): number {
  const numberOfHMetrics = view.getUint16(hheaOffset + 34, false);
  if (numberOfHMetrics === 0 || numberOfHMetrics * 4 > hmtxLength) {
    return 0;
  }
  if (maxNumGlyphs !== null) {
    if (numberOfHMetrics > maxNumGlyphs) {
      return 0;
    }
    const requiredHmtxLen =
      numberOfHMetrics * 4 + (maxNumGlyphs - numberOfHMetrics) * 2;
    if (requiredHmtxLen > hmtxLength) {
      return 0;
    }
  }
  // 1. Prefer exact 'M' (0x4d) advanceWidth via cmap -> hmtx.
  if (cmapOffset !== null) {
    const gid = lookupCmapGlyphId(
      bytes,
      view,
      cmapOffset,
      cmapLength,
      0x4d,
      maxNumGlyphs,
    );
    if (gid !== null && gid > 0) {
      const idx = Math.min(gid, numberOfHMetrics - 1);
      const adv = view.getUint16(hmtxOffset + idx * 4, false);
      if (adv > 0) {
        return adv;
      }
    }
  }
  // 2. Fallback: modal non-zero advanceWidth across first 256 hMetrics entries.
  const counts = new Map<number, number>();
  const sampleLimit = Math.min(numberOfHMetrics, 256);
  let bestAdv = 0;
  let bestCount = 0;
  for (let i = 0; i < sampleLimit; i += 1) {
    const adv = view.getUint16(hmtxOffset + i * 4, false);
    if (adv === 0) {
      continue;
    }
    const nextCount = (counts.get(adv) ?? 0) + 1;
    counts.set(adv, nextCount);
    if (nextCount > bestCount) {
      bestCount = nextCount;
      bestAdv = adv;
    }
  }
  if (bestAdv > 0) {
    return bestAdv;
  }
  return view.getUint16(hheaOffset + 10, false);
}

export interface PrimaryFontSnapOptions {
  readonly fontSizePx?: number;
}

/**
 * Pure SFNT metric calibrator for `restty@0.3.0` (`fontSizeMode: "em"`):
 * - Clones the input buffer (never mutating cached font bytes in place).
 * - Scales `hhea.ascender` (offset 4) and `hhea.descender` (offset 6)
 *   symmetrically around the vertical center when `lineHeight !== 1.0`,
 *   producing real, vertically centered `cellH` changes in `text-shaper`.
 * - Scales every non-zero `advanceWidth` in `hmtx` (`0..hhea.numberOfHMetrics-1`)
 *   and updates `hhea.advanceWidthMax` (offset 10) when `cellWidth !== 1.0` OR
 *   when `snapOptions.fontSizePx` would otherwise produce `advancePx > Math.round(advancePx)`
 *   (eliminating `restty@0.3.0`'s ~50% `(fontSize, dpr)` ASCII bilinear downscale blur!).
 * - Recomputes patched SFNT table checksums and `head.checkSumAdjustment`.
 * - Safely returns the original buffer untouched for non-SFNT inputs
 *   (WOFF2, TTC, truncated data) or neutral `1.0 / 1.0` settings when no snap is needed.
 */
export function patchPrimaryFontMetricsSfnt(
  bytes: Uint8Array,
  lineHeight: number = 1.0,
  cellWidth: number = 1.0,
  snapOptions?: PrimaryFontSnapOptions,
): Uint8Array {
  const safeLineHeight =
    typeof lineHeight === "number" && Number.isFinite(lineHeight)
      ? Math.max(0.9, Math.min(1.8, lineHeight))
      : 1.0;
  const safeCellWidth =
    typeof cellWidth === "number" && Number.isFinite(cellWidth)
      ? Math.max(0.85, Math.min(1.25, cellWidth))
      : 1.0;
  const fontSizePx =
    typeof snapOptions?.fontSizePx === "number" &&
    Number.isFinite(snapOptions.fontSizePx) &&
    snapOptions.fontSizePx > 0
      ? snapOptions.fontSizePx
      : null;

  const patchLineHeight = Math.abs(safeLineHeight - 1.0) >= 0.001;
  const patchCellWidth = Math.abs(safeCellWidth - 1.0) >= 0.001;
  if (!patchLineHeight && !patchCellWidth && fontSizePx === null) {
    return bytes;
  }
  if (bytes.byteLength < 12) {
    return bytes;
  }

  const inView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sfntVersion = inView.getUint32(0, false);
  if (
    sfntVersion !== SFNT_VERSION_TRUETYPE &&
    sfntVersion !== SFNT_VERSION_OTTO &&
    sfntVersion !== SFNT_VERSION_APPLE_TRUE
  ) {
    return bytes;
  }

  const numTables = inView.getUint16(4, false);
  const directoryEnd = 12 + numTables * 16;
  if (numTables === 0 || directoryEnd > bytes.byteLength) {
    return bytes;
  }

  interface SfntTableEntry {
    readonly entryOffset: number;
    readonly offset: number;
    readonly length: number;
  }

  let head: SfntTableEntry | null = null;
  let hhea: SfntTableEntry | null = null;
  let hmtx: SfntTableEntry | null = null;
  let cmap: SfntTableEntry | null = null;
  let maxp: SfntTableEntry | null = null;
  const seenTags = new Set<number>();
  const tableRanges: Array<{ readonly start: number; readonly end: number }> =
    [];

  // R4-L1: Validate every SFNT table entry against header/directory overlap,
  // file bounds, duplicate tags, and overlapping table ranges before reading.
  for (let i = 0; i < numTables; i += 1) {
    const entryOffset = 12 + i * 16;
    const tag = inView.getUint32(entryOffset, false);
    const offset = inView.getUint32(entryOffset + 8, false);
    const length = inView.getUint32(entryOffset + 12, false);
    if (
      seenTags.has(tag) ||
      offset < directoryEnd ||
      offset > bytes.byteLength ||
      length > bytes.byteLength - offset
    ) {
      return bytes;
    }
    seenTags.add(tag);
    if (length > 0) {
      tableRanges.push({ start: offset, end: offset + length });
    }
    if (tag === SFNT_TAG_HEAD) {
      head = { entryOffset, offset, length };
    } else if (tag === SFNT_TAG_HHEA) {
      hhea = { entryOffset, offset, length };
    } else if (tag === SFNT_TAG_HMTX) {
      hmtx = { entryOffset, offset, length };
    } else if (tag === SFNT_TAG_CMAP) {
      cmap = { entryOffset, offset, length };
    } else if (tag === SFNT_TAG_MAXP) {
      maxp = { entryOffset, offset, length };
    }
  }

  tableRanges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < tableRanges.length; i += 1) {
    if (tableRanges[i]!.start < tableRanges[i - 1]!.end) {
      return bytes;
    }
  }

  // R5-L1: Strictly require `head`, `hhea`, AND `maxp` tables (in addition to
  // rejecting any table pointing into the SFNT header/directory region above).
  if (
    !head ||
    head.length < 54 ||
    !hhea ||
    hhea.length < 36 ||
    !maxp ||
    maxp.length < 6
  ) {
    return bytes;
  }

  // R4-L1 / R5-L1: Validate maxp.numGlyphs and hmtx trailing leftSideBearing array bounds.
  const parsedNumGlyphs = inView.getUint16(maxp.offset + 4, false);
  if (parsedNumGlyphs === 0) {
    return bytes;
  }
  const maxNumGlyphs: number = parsedNumGlyphs;
  if (hmtx) {
    const numberOfHMetricsCheck = inView.getUint16(hhea.offset + 34, false);
    if (numberOfHMetricsCheck === 0 || numberOfHMetricsCheck * 4 > hmtx.length) {
      return bytes;
    }
    if (maxNumGlyphs !== null) {
      if (numberOfHMetricsCheck > maxNumGlyphs) {
        return bytes;
      }
      const requiredHmtxLen =
        numberOfHMetricsCheck * 4 + (maxNumGlyphs - numberOfHMetricsCheck) * 2;
      if (requiredHmtxLen > hmtx.length) {
        return bytes;
      }
    }
  }

  let effectiveCellWidth = safeCellWidth;
  let snappedAdvance = false;
  if (fontSizePx !== null && hmtx) {
    const unitsPerEm = inView.getUint16(head.offset + 18, false);
    const baseAdvUnits = readPrimaryMonospaceAdvanceUnits(
      bytes,
      inView,
      hhea.offset,
      hmtx.offset,
      hmtx.length,
      cmap ? cmap.offset : null,
      cmap ? cmap.length : 0,
      maxNumGlyphs,
    );
    if (unitsPerEm > 0 && baseAdvUnits > 0) {
      const scaledBaseAdv = Math.max(1, Math.round(baseAdvUnits * safeCellWidth));
      const advancePx = (scaledBaseAdv * fontSizePx) / unitsPerEm;
      const roundedCellW = Math.round(advancePx);
      if (roundedCellW >= 1 && advancePx > roundedCellW + 0.001) {
        const targetCellW = Math.ceil(advancePx);
        const targetUnits = Math.floor(
          (targetCellW * unitsPerEm) / fontSizePx + 1e-6,
        );
        if (targetUnits > scaledBaseAdv && targetUnits <= 65535) {
          effectiveCellWidth = safeCellWidth * (targetUnits / scaledBaseAdv);
          snappedAdvance = true;
        }
      }
    }
  }

  const needHmtxPatch = patchCellWidth || snappedAdvance;
  if (!patchLineHeight && !needHmtxPatch) {
    return bytes;
  }

  const out = bytes.slice();
  const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let hheaModified = false;
  let hmtxModified = false;

  if (patchLineHeight) {
    const asc0 = outView.getInt16(hhea.offset + 4, false);
    const desc0 = outView.getInt16(hhea.offset + 6, false);
    const h0 = asc0 - desc0;
    if (h0 > 0) {
      const delta = Math.round(h0 * (safeLineHeight - 1.0));
      const topDelta = Math.round(delta / 2);
      const bottomDelta = delta - topDelta;
      const newAsc = Math.max(-32768, Math.min(32767, asc0 + topDelta));
      const newDesc = Math.max(-32768, Math.min(32767, desc0 - bottomDelta));
      if (newAsc - newDesc >= 1 && (newAsc !== asc0 || newDesc !== desc0)) {
        outView.setInt16(hhea.offset + 4, newAsc, false);
        outView.setInt16(hhea.offset + 6, newDesc, false);
        hheaModified = true;
      }
    }
  }

  if (needHmtxPatch && hmtx) {
    const numberOfHMetrics = outView.getUint16(hhea.offset + 34, false);
    if (numberOfHMetrics > 0 && numberOfHMetrics * 4 <= hmtx.length) {
      let maxAdv = 0;
      for (let i = 0; i < numberOfHMetrics; i += 1) {
        const metricPos = hmtx.offset + i * 4;
        const adv = outView.getUint16(metricPos, false);
        const scaledAdv =
          adv === 0
            ? 0
            : Math.max(
                1,
                Math.min(
                  65535,
                  snappedAdvance
                    ? Math.floor(adv * effectiveCellWidth + 1e-6)
                    : Math.round(adv * safeCellWidth),
                ),
              );
        outView.setUint16(metricPos, scaledAdv, false);
        if (scaledAdv > maxAdv) {
          maxAdv = scaledAdv;
        }
      }
      outView.setUint16(hhea.offset + 10, maxAdv, false);
      hmtxModified = true;
      hheaModified = true;
    }
  }

  if (!hheaModified && !hmtxModified) {
    return bytes;
  }

  if (hheaModified) {
    outView.setUint32(
      hhea.entryOffset + 4,
      computeSfntChecksum(out, hhea.offset, hhea.length),
      false,
    );
  }
  if (hmtxModified && hmtx) {
    outView.setUint32(
      hmtx.entryOffset + 4,
      computeSfntChecksum(out, hmtx.offset, hmtx.length),
      false,
    );
  }

  outView.setUint32(head.offset + 8, 0, false);
  outView.setUint32(
    head.entryOffset + 4,
    computeSfntChecksum(out, head.offset, head.length),
    false,
  );
  const totalSum = computeSfntChecksum(out, 0, out.byteLength);
  const adjustment = (SFNT_HEAD_CHECKSUM_MAGIC - totalSum) >>> 0;
  outView.setUint32(head.offset + 8, adjustment, false);

  return out;
}

function findPrimaryFontBytes(
  fonts: readonly LocalFontBuffer[],
): Uint8Array | null {
  for (const font of fonts) {
    if (
      font.kind === "primary" ||
      (font.kind === undefined &&
        !NERD_SYMBOLS_FONT_NAME_RE.test(font.name) &&
        !NOTO_EMOJI_FONT_NAME_RE.test(font.name))
    ) {
      return font.data;
    }
  }
  return null;
}

function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b || a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

interface CalibratedPrimaryFontCacheEntry {
  readonly sourceData: Uint8Array;
  readonly calibrated: Uint8Array;
  readonly byteLength: number;
}

const CALIBRATED_FONT_CACHE_MAX_ENTRIES = 16;
const CALIBRATED_FONT_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const calibratedPrimaryFontCache = new Map<
  string,
  CalibratedPrimaryFontCacheEntry
>();
let calibratedPrimaryFontCacheBytes = 0;

/**
 * R7-H4: Clears the shared calibrated primary SFNT LRU cache (for tests).
 */
export function clearCalibratedPrimaryFontCacheForTests(): void {
  calibratedPrimaryFontCache.clear();
  calibratedPrimaryFontCacheBytes = 0;
}

function getOrCreateCalibratedPrimaryFont(
  font: LocalFontBuffer,
  lineHeight: number,
  cellWidth: number,
  snapOptions?: PrimaryFontSnapOptions,
): Uint8Array {
  const hasSnap =
    typeof snapOptions?.fontSizePx === "number" &&
    Number.isFinite(snapOptions.fontSizePx) &&
    snapOptions.fontSizePx > 0;
  const key = [
    font.id ?? font.name,
    font.revision ?? "",
    lineHeight.toFixed(4),
    cellWidth.toFixed(4),
    hasSnap ? snapOptions.fontSizePx!.toFixed(2) : "",
  ].join("\0");

  const existing = calibratedPrimaryFontCache.get(key);
  if (existing && existing.sourceData === font.data) {
    // Refresh LRU order.
    calibratedPrimaryFontCache.delete(key);
    calibratedPrimaryFontCache.set(key, existing);
    return existing.calibrated;
  }

  const patched = patchPrimaryFontMetricsSfnt(
    font.data,
    lineHeight,
    cellWidth,
    snapOptions,
  );
  if (patched === font.data) {
    return font.data;
  }

  if (existing) {
    calibratedPrimaryFontCacheBytes = Math.max(
      0,
      calibratedPrimaryFontCacheBytes - existing.byteLength,
    );
    calibratedPrimaryFontCache.delete(key);
  }
  const entryBytes = patched.byteLength;
  if (entryBytes <= CALIBRATED_FONT_CACHE_MAX_BYTES) {
    while (
      calibratedPrimaryFontCache.size >= CALIBRATED_FONT_CACHE_MAX_ENTRIES ||
      calibratedPrimaryFontCacheBytes + entryBytes >
        CALIBRATED_FONT_CACHE_MAX_BYTES
    ) {
      const oldestKey = calibratedPrimaryFontCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const evicted = calibratedPrimaryFontCache.get(oldestKey);
      calibratedPrimaryFontCache.delete(oldestKey);
      if (evicted) {
        calibratedPrimaryFontCacheBytes = Math.max(
          0,
          calibratedPrimaryFontCacheBytes - evicted.byteLength,
        );
      }
    }
    calibratedPrimaryFontCache.set(key, {
      sourceData: font.data,
      calibrated: patched,
      byteLength: entryBytes,
    });
    calibratedPrimaryFontCacheBytes += entryBytes;
  }
  return patched;
}

function applyPrimaryFontMetrics(
  fonts: readonly LocalFontBuffer[],
  lineHeight: number,
  cellWidth: number,
  snapOptions?: PrimaryFontSnapOptions,
): LocalFontBuffer[] {
  const hasSnap =
    typeof snapOptions?.fontSizePx === "number" &&
    Number.isFinite(snapOptions.fontSizePx) &&
    snapOptions.fontSizePx > 0;
  if (
    Math.abs(lineHeight - 1.0) < 0.001 &&
    Math.abs(cellWidth - 1.0) < 0.001 &&
    !hasSnap
  ) {
    return [...fonts];
  }
  let patchedUntaggedPrimary = false;
  return fonts.map((font) => {
    const isPrimary =
      font.kind === "primary" ||
      (font.kind === undefined &&
        !NERD_SYMBOLS_FONT_NAME_RE.test(font.name) &&
        !NOTO_EMOJI_FONT_NAME_RE.test(font.name) &&
        !patchedUntaggedPrimary);
    if (!isPrimary) {
      return font;
    }
    if (font.kind === undefined) {
      patchedUntaggedPrimary = true;
    }
    return {
      ...font,
      data: getOrCreateCalibratedPrimaryFont(
        font,
        lineHeight,
        cellWidth,
        snapOptions,
      ),
    };
  });
}

/**
 * Computes a balanced optical scale factor for CJK fallback glyphs relative to
 * the active Latin primary monospace font under `fontSizeMode: "em"`, balancing
 * Latin `capHeight / unitsPerEm` against CJK ideographic body proportion,
 * capping gently against `primaryHheaRatio / cjkHheaRatio` (floor `0.86`) so
 * taller CJK faces like `PingFang.ttc` (`1.40 em`) do not trigger `restty`'s
 * `metrics.height > cellH` bilinear GPU downscale blur, and multiplying by the
 * user's `cjkFontScale` override (`1.0` = pure auto).
 */
export function computeAutoCjkScale(
  primaryMetrics?: FontMetricsLike | null,
  cjkMetrics?: FontMetricsLike | null,
  userCjkScale: number = 1.0,
): number {
  const safeUserScale =
    typeof userCjkScale === "number" && Number.isFinite(userCjkScale)
      ? Math.max(0.75, Math.min(1.35, userCjkScale))
      : 1.0;

  let autoScale = 1.0;
  if (
    primaryMetrics &&
    cjkMetrics &&
    primaryMetrics.unitsPerEm > 0 &&
    cjkMetrics.unitsPerEm > 0
  ) {
    const primaryCapRatio =
      typeof primaryMetrics.capHeight === "number" &&
      primaryMetrics.capHeight > 0
        ? primaryMetrics.capHeight / primaryMetrics.unitsPerEm
        : 0.72;
    const cjkCapRatio =
      typeof cjkMetrics.capHeight === "number" && cjkMetrics.capHeight > 0
        ? cjkMetrics.capHeight / cjkMetrics.unitsPerEm
        : 0.85;
    if (primaryCapRatio > 0 && cjkCapRatio > 0) {
      // Standard CJK-to-Latin optical balance in em-sizing: ideographs sit ~18%
      // taller than Latin uppercase cap-height (0.72 * 1.18 ~= 0.85).
      const targetCjkRatio = primaryCapRatio * 1.18;
      const rawAuto = targetCjkRatio / cjkCapRatio;
      if (Number.isFinite(rawAuto) && rawAuto > 0) {
        autoScale = Math.max(0.88, Math.min(1.15, rawAuto));
      }
    }

    // Prevent CJK hhea vertical box from exceeding primary cellH and forcing
    // restty's bilinear GPU downscale blur (clamped cleanly to floor 0.86).
    const primaryHhea = primaryMetrics.ascent - primaryMetrics.descent;
    const cjkHhea = cjkMetrics.ascent - cjkMetrics.descent;
    if (primaryHhea > 0 && cjkHhea > 0) {
      const primaryHheaRatio = primaryHhea / primaryMetrics.unitsPerEm;
      const cjkHheaRatio = cjkHhea / cjkMetrics.unitsPerEm;
      if (cjkHheaRatio > primaryHheaRatio) {
        const heightSafeCap = Math.max(0.86, primaryHheaRatio / cjkHheaRatio);
        autoScale = Math.min(autoScale, heightSafeCap);
      }
    }
  }

  const combined = autoScale * safeUserScale;
  return Math.round(Math.max(0.75, Math.min(1.35, combined)) * 1000) / 1000;
}

export function buildCjkFontScaleOverrides(
  effectiveScale: number,
): ReadonlyArray<{ readonly match: RegExp; readonly scale: number }> {
  const clamped = Math.max(0.75, Math.min(1.35, effectiveScale));
  if (Math.abs(clamped - 1.0) < 0.005) {
    return [];
  }
  return [
    {
      match: CJK_FONT_SCALE_OVERRIDE_REGEX,
      scale: clamped,
    },
  ];
}

/**
 * Issue 5: Infers whether a daemon-returned path uses Windows syntax (drive
 * letter `C:\...` / `C:/...` or UNC `\\server\...`) directly from the path
 * itself rather than client browser `navigator.platform`, keeping remote
 * Windows-to-macOS/Linux sessions 100% POSIX-safe!
 */
export function isWindowsTerminalPath(filePath: string): boolean {
  const trimmed = filePath.trim();
  return /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\");
}

/**
 * Safely quotes a file path for injection into a POSIX or Windows shell,
 * inferring Windows vs POSIX from the path itself unless explicitly overridden,
 * preserving valid POSIX trailing spaces (`R4-M5`), and neutralizing control chars.
 */
export function shellQuoteTerminalPath(
  filePath: string,
  isWindows?: boolean,
): string {
  const cleaned = filePath.replace(/[\x00-\x1f\x7f]+/g, "");
  if (!cleaned || cleaned.trim().length === 0) {
    return "";
  }
  const useWindowsQuoting =
    isWindows !== undefined ? isWindows : isWindowsTerminalPath(cleaned);
  if (useWindowsQuoting) {
    if (!/[\s"&|<>^()%!]/.test(cleaned)) {
      return cleaned;
    }
    return `"${cleaned.replace(/"/g, '\\"')}"`;
  }
  if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(cleaned)) {
    return cleaned;
  }
  return `'${cleaned.replace(/'/g, "'\\''")}'`;
}

/**
 * Formats one or more imported file paths for PTY injection (space-separated
 * with trailing space), wrapping in bracketed paste sequences (`ESC[200~...ESC[201~`)
 * when the terminal has bracketed paste mode enabled.
 */
export function encodeImportedPathsForTerminal(
  paths: readonly string[],
  bracketedPasteEnabled: boolean = false,
  isWindows?: boolean,
): string {
  const quoted = paths
    .map((p) => shellQuoteTerminalPath(p, isWindows))
    .filter((p) => p.length > 0);
  if (quoted.length === 0) {
    return "";
  }
  const payload = `${quoted.join(" ")} `;
  if (bracketedPasteEnabled) {
    return `\x1b[200~${sanitizeBracketedPasteText(payload)}\x1b[201~`;
  }
  return payload;
}

/**
 * R4-M5: Decodes a single `file://` URI into a raw local file path WITHOUT
 * calling `.trim()` (preserving valid POSIX trailing spaces!), while explicitly
 * rejecting control characters (`[\x00-\x1f\x7f]`) and remote hosts.
 */
export function extractFilePathFromUri(rawUri: string): string | null {
  if (!rawUri || typeof rawUri !== "string") {
    return null;
  }
  const withoutCr = rawUri.replace(/\r$/, "");
  const leadingTrimmed = withoutCr.replace(/^[ \t]+/, "");
  if (
    !leadingTrimmed ||
    leadingTrimmed.trim().length === 0 ||
    leadingTrimmed.startsWith("#")
  ) {
    return null;
  }
  if (!leadingTrimmed.toLowerCase().startsWith("file://")) {
    return null;
  }
  try {
    const rest = leadingTrimmed.slice("file://".length);
    let rawPath = rest;
    if (rest.toLowerCase().startsWith("localhost/")) {
      rawPath = rest.slice("localhost".length);
    } else if (!rest.startsWith("/")) {
      return null;
    }
    const decoded = decodeURIComponent(rawPath);
    if (PATH_CONTROL_CHAR_RE.test(decoded)) {
      return null;
    }
    const normalized = /^\/[a-zA-Z]:[\\/]/.test(decoded)
      ? decoded.slice(1)
      : decoded;
    if (!normalized || normalized.trim().length === 0) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

/**
 * Safely parses `text/uri-list` drop data into decoded local file paths,
 * skipping comments (`#...`), non-`file://` URLs, and control characters,
 * while preserving valid POSIX trailing spaces (`R4-M5`).
 */
export function extractFilePathsFromUriList(uriList: string): string[] {
  if (!uriList || typeof uriList !== "string") {
    return [];
  }
  const paths: string[] = [];
  for (const rawLine of uriList.split(/\r?\n/)) {
    const extracted = extractFilePathFromUri(rawLine);
    if (extracted !== null) {
      paths.push(extracted);
    }
  }
  return paths;
}
