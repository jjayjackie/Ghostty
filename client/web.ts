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
  type PaseoThemePaletteInput,
} from "../shared/themes";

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

interface WebCancelableEventLike {
  preventDefault?(): void;
}

interface WebGpuCanvasContextLike {
  configure?(config: unknown): void;
  getCurrentTexture?(): unknown;
}

interface WebGlCanvasContextLike {
  isContextLost?(): boolean;
  getExtension?(name: string): { loseContext?(): void } | null;
  clear?: (...args: unknown[]) => unknown;
  drawArrays?: (...args: unknown[]) => unknown;
  drawElements?: (...args: unknown[]) => unknown;
  drawArraysInstanced?: (...args: unknown[]) => unknown;
  drawElementsInstanced?: (...args: unknown[]) => unknown;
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
  getContext?(contextId: string, options?: unknown): unknown;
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

interface WebGpuLike {
  requestAdapter?(): Promise<unknown>;
}

interface WebNavigatorLike {
  readonly platform?: string;
  readonly userAgent?: string;
  readonly gpu?: WebGpuLike | null;
}

interface WebDocumentLike {
  readonly activeElement?: WebEventTargetLike | null;
  readonly visibilityState?: string;
  createElement?(tagName: string): WebCanvasLike | null;
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
}

interface WebStorageLike {
  getItem?(key: string): string | null;
  setItem?(key: string, value: string): void;
  removeItem?(key: string): void;
}

interface WebGlobalScope {
  readonly document?: WebDocumentLike;
  readonly navigator?: WebNavigatorLike;
  readonly localStorage?: WebStorageLike;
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
  readonly kind?: FontKind;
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
  readonly hasObservedNonZeroSize?: boolean;
  readonly fontSize?: number;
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
  readonly onRendererContextLost?: (reason: string) => boolean | void;
  readonly onSurfaceWidthChange?: (width: number) => void;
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
 * R3-M4: Synchronously probes whether a real WebGL2 canvas context can be
 * acquired (and immediately releases the temporary probe context via
 * `WEBGL_lose_context`).
 */
export function probeWebGl2Support(): boolean {
  if (!isWebHost()) {
    return false;
  }
  if (cachedWebGl2Support !== null) {
    return cachedWebGl2Support;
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
  cachedWebGl2Support = supported;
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

interface WebGpuDeviceLike {
  readonly lost?: Promise<{
    readonly reason?: string;
    readonly message?: string;
  }>;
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
  dispose(): void;
}

function createPaneManagedResttyRuntimeSession(options: {
  readonly onAcquireCoreGeneration: (generation: number) => void;
  readonly onCoreGenerationLost: (generation: number, reason: string) => void;
}): PaneManagedRuntimeSessionController {
  const shared = getDefaultResttyRuntimeSession();
  const sharedGetFontResourceStore = shared.getFontResourceStore;
  const sharedAddWasmLogListener = shared.addWasmLogListener;
  const sharedRemoveWasmLogListener = shared.removeWasmLogListener;

  let disposed = false;
  let acquiredGeneration: number | null = null;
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
            const lostPromise = (core as unknown as WebGpuCoreLike).device
              ?.lost;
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
          }
        },
        () => {
          if (
            acquiredGeneration === assignedGeneration &&
            !lostCoreGenerations.has(assignedGeneration)
          ) {
            detachGenerationListener();
            acquiredGeneration = null;
          }
        },
      );

      return corePromise;
    },
  };

  return {
    session,
    getAcquiredCoreGeneration: () => acquiredGeneration,
    dispose: () => {
      disposed = true;
      detachGenerationListener();
      acquiredGeneration = null;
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
    data: font.data,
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
    onSurfaceWidthChange,
    onFontWarning,
    onFontsLoadingChange,
  } = props;

  const containerRef = useRef<WebElementLike | null>(null);
  const resttyRef = useRef<Restty | null>(null);
  const activePaneDomRef = useRef<ResttyPaneDomLike | null>(null);
  const safeUpdateSizeRef = useRef<(force: boolean) => boolean>(() => false);
  const lastReportedGridRef = useRef<TerminalConnectInfo | null>(null);
  const observedTermSizeRef = useRef<TerminalConnectInfo | null>(null);
  const pendingRejectedGridRef = useRef<TerminalConnectInfo | null>(null);
  const hiddenMetricsDirtyRef = useRef<boolean>(false);
  const ptyCallbacksRef = useRef<PtyCallbacks | null>(null);
  const ptyConnectedRef = useRef<boolean>(false);
  const processingOutputDepthRef = useRef<number>(0);
  const suppressRepliesForCurrentChunkRef = useRef<boolean>(false);
  const allowAutoRepliesRef = useRef<boolean>(true);
  const decoderRef = useRef<Utf8StreamDecoder>(createUtf8StreamDecoder());
  const syncOutputStateRef = useRef<SynchronizedOutputState>(
    INITIAL_SYNC_OUTPUT_STATE,
  );
  const pendingConnectDeferralRef = useRef<boolean>(false);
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

  const onSurfaceWidthChangeRef = useRef(onSurfaceWidthChange);
  onSurfaceWidthChangeRef.current = onSurfaceWidthChange;

  const onFontWarningRef = useRef(onFontWarning);
  onFontWarningRef.current = onFontWarning;

  const onFontsLoadingChangeRef = useRef(onFontsLoadingChange);
  onFontsLoadingChangeRef.current = onFontsLoadingChange;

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

  const applyCurrentTheme = (instance: Restty): string => {
    const { theme, bgHex, label } = resolveCurrentThemeAndBg();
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
        syncOutputStateRef.current = INITIAL_SYNC_OUTPUT_STATE;
        clearPendingOutput();
      },
      resetForReplay(): void {
        decoderRef.current.reset();
        syncOutputStateRef.current = INITIAL_SYNC_OUTPUT_STATE;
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
      lastObservedDpr = readCurrentDpr();
      reportSurfaceWidth(rect.width);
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
        instance.setFontSize(settingsRef.current.fontSize);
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
      enforceFullBleedPaneStyles(container, activePaneRef);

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

      const dprChanged = readCurrentDpr() !== lastObservedDpr;
      if (dprChanged) {
        lastObservedDpr = readCurrentDpr();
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
          lastObservedDpr = readCurrentDpr();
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

    const handleWindowFocus = () => {
      probePaneLiveness("focus");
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
      onFontWarningRef.current?.(!hasPrimaryLocalFont(validFonts));

      const initialSettings = settingsRef.current;
      const resolvedFonts = ensureLocalOnlyFonts(
        validFonts,
        initialSettings.fontFamily,
      );
      const { theme: initialTheme, bgHex: initialBgHex } =
        resolveCurrentThemeAndBg();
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
      });

      const ptyTransport: PtyTransport = {
        connect(options: PtyConnectOptions): void {
          ptyCallbacksRef.current = options.callbacks;
          ptyConnectedRef.current = true;
          decoderRef.current.reset();
          syncOutputStateRef.current = INITIAL_SYNC_OUTPUT_STATE;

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
          onFontWarningRef.current?.(!hasPrimaryLocalFont(nextValid));
          await restty.setFonts(
            ensureLocalOnlyFonts(nextValid, settingsRef.current.fontFamily),
          );
          if (!disposed && resttyRef.current === restty) {
            if (!safeUpdateSize(true)) {
              hiddenMetricsDirtyRef.current = true;
            } else {
              reconcileVisibleGridIfChanged();
            }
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
      activePaneDomRef.current = activePaneRef;
      activePaneLifecycleStateFn = () => activePane.runtime.lifecycle.state();
      enforceFullBleedPaneStyles(container, activePaneRef, initialBgHex);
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
        lastReportedBackendRef.current = failedBackend;
        onBackendChangeRef.current?.(failedBackend);
        onRendererErrorRef.current?.(failedBackend, message);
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
        lastReportedBackendRef.current = reported;
        onBackendChangeRef.current?.(reported);
        onRendererErrorRef.current?.(reported);
        return;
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
        try {
          const dpRo = new ResizeObserverCtor(() => {
            if (disposed || !mountInitialized) {
              return;
            }
            lastObservedDpr = readCurrentDpr();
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
      mountInitialized = false;
      pendingConnectDeferralRef.current = false;
      syncOutputStateRef.current = INITIAL_SYNC_OUTPUT_STATE;
      safeUpdateSizeRef.current = () => false;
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
        globals.removeEventListener?.("pageshow", handleWindowPageShow);
        globals.removeEventListener?.("pagehide", handleWindowPageHide);
        windowListenersAttached = false;
      }

      container.removeEventListener?.("keydown", handleKeyDown, {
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
    instance.setFontSize(settings.fontSize);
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
    instance.setFontHinting(settings.fontHinting);
  }, [settings.fontHinting]);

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

export interface PersistedOverflowPanelEntry {
  readonly id: string;
  readonly title: string;
  readonly workspaceId: string;
}

const OVERFLOW_PANELS_LEGACY_KEY = "paseo.ghostty.overflowPanels.v1";
const OVERFLOW_PANELS_KEY_PREFIX = "paseo.ghostty.overflowPanels.v2:";
const OVERFLOW_PANEL_ID_PATTERN = /^terminal-[2-9]\d*$/;
const MAX_PERSISTED_OVERFLOW_PANELS = 8;
const MAX_OVERFLOW_PANEL_TITLE_LEN = 64;

function resolveOverflowStorageKey(namespace?: string): string {
  const clean =
    typeof namespace === "string"
      ? namespace
          .trim()
          .replace(/[^a-zA-Z0-9._-]+/g, "_")
          .slice(0, 64)
      : "";
  return `${OVERFLOW_PANELS_KEY_PREFIX}${clean || "default"}`;
}

function sanitizeOverflowPanelEntries(
  rawEntries: readonly unknown[],
): PersistedOverflowPanelEntry[] {
  const seenIds = new Set<string>();
  const sanitized: PersistedOverflowPanelEntry[] = [];
  for (const item of rawEntries) {
    if (sanitized.length >= MAX_PERSISTED_OVERFLOW_PANELS) {
      break;
    }
    if (!item || typeof item !== "object") {
      continue;
    }
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    const title = typeof record.title === "string" ? record.title.trim() : "";
    const workspaceId =
      typeof record.workspaceId === "string" ? record.workspaceId.trim() : "";
    if (
      !OVERFLOW_PANEL_ID_PATTERN.test(id) ||
      seenIds.has(id) ||
      title.length === 0 ||
      workspaceId.length === 0
    ) {
      continue;
    }
    seenIds.add(id);
    sanitized.push({
      id,
      title: title.slice(0, MAX_OVERFLOW_PANEL_TITLE_LEN),
      workspaceId,
    });
  }
  return sanitized;
}

function readRawOverflowEntries(
  storage: WebStorageLike,
  key: string,
): PersistedOverflowPanelEntry[] {
  if (typeof storage.getItem !== "function") {
    return [];
  }
  const raw = storage.getItem(key);
  if (!raw) {
    return [];
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return sanitizeOverflowPanelEntries(parsed);
}

/**
 * R3-M5: Loads persisted overflow panel registrations scoped to `namespace`
 * (sanitized daemon/host ID, defaulting to `"default"`), falling back to legacy
 * v1 storage only for the default namespace.
 */
export function loadPersistedOverflowPanels(
  namespace?: string,
): readonly PersistedOverflowPanelEntry[] {
  if (!isWebHost()) {
    return [];
  }
  try {
    const storage = getWebGlobals().localStorage;
    if (!storage) {
      return [];
    }
    const key = resolveOverflowStorageKey(namespace);
    const entries = readRawOverflowEntries(storage, key);
    if (entries.length > 0 || (namespace && namespace.trim().length > 0)) {
      return entries;
    }
    return readRawOverflowEntries(storage, OVERFLOW_PANELS_LEGACY_KEY);
  } catch {
    return [];
  }
}

/**
 * R3-M5: Persists overflow panel registrations using read-merge-write scoped to
 * `namespace` so concurrent same-origin Paseo windows never clobber each
 * other's registered overflow slots (pass `{ replace: true }` only when
 * explicitly clearing or replacing the entire namespace).
 */
export function savePersistedOverflowPanels(
  entries: readonly PersistedOverflowPanelEntry[],
  namespace?: string,
  options?: { readonly replace?: boolean },
): void {
  if (!isWebHost()) {
    return;
  }
  try {
    const storage = getWebGlobals().localStorage;
    if (!storage || typeof storage.setItem !== "function") {
      return;
    }
    const key = resolveOverflowStorageKey(namespace);
    const incoming = sanitizeOverflowPanelEntries(entries);
    if (options?.replace === true) {
      if (incoming.length === 0 && typeof storage.removeItem === "function") {
        storage.removeItem(key);
        return;
      }
      storage.setItem(key, JSON.stringify(incoming));
      return;
    }

    const mergedById = new Map<string, PersistedOverflowPanelEntry>();
    for (const existing of readRawOverflowEntries(storage, key)) {
      mergedById.set(existing.id, existing);
    }
    for (const entry of incoming) {
      mergedById.set(entry.id, entry);
    }
    const merged = sanitizeOverflowPanelEntries([...mergedById.values()]);
    if (merged.length === 0 && typeof storage.removeItem === "function") {
      storage.removeItem(key);
      return;
    }
    storage.setItem(key, JSON.stringify(merged));
  } catch {
    // Ignore storage quota or restricted context errors.
  }
}

export function clearPersistedOverflowPanels(namespace?: string): void {
  savePersistedOverflowPanels([], namespace, { replace: true });
}

/**
 * R3-M5: Subscribes to cross-window `storage` events for the given overflow
 * persistence namespace so same-origin windows immediately register overflow
 * slots allocated by sibling windows.
 */
export function subscribeOverflowPanelsStorage(
  namespace: string | undefined,
  listener: (entries: readonly PersistedOverflowPanelEntry[]) => void,
): () => void {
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
  const storageKey = resolveOverflowStorageKey(namespace);
  const handler = (event?: unknown) => {
    const key =
      event && typeof event === "object" && "key" in event
        ? (event as { readonly key?: string | null }).key
        : undefined;
    if (key !== undefined && key !== null && key !== storageKey) {
      return;
    }
    try {
      listener(loadPersistedOverflowPanels(namespace));
    } catch {
      // Isolate listener errors.
    }
  };
  globals.addEventListener("storage", handler);
  return () => {
    globals.removeEventListener?.("storage", handler);
  };
}
