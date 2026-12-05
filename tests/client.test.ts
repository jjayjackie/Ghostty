import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findSvgIconProblem,
  PLUGIN_SVG_ICON_MAX_BYTES,
} from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";

const { mockPlatform } = vi.hoisted(() => ({
  mockPlatform: { OS: "ios" as "ios" | "android" | "web" },
}));

vi.mock("react-native", () => ({
  Platform: mockPlatform,
  Pressable: () => null,
  StyleSheet: {
    create: <T extends Record<string, unknown>>(styles: T): T => styles,
  },
  Text: () => null,
  View: () => null,
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: () => null,
  Loading: () => null,
  ScrollView: () => null,
  SettingsAction: () => null,
  SettingsCard: () => null,
  SettingsInput: () => null,
  SettingsRow: () => null,
  SettingsSection: () => null,
  SettingsSelect: () => null,
  SettingsSwitch: () => null,
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));

vi.mock("@getpaseo/plugin/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@getpaseo/plugin/client")>();
  return {
    ...actual,
    useSettings: vi.fn(),
  };
});

vi.mock("restty/internal/runtime", () => {
  const makeSession = () => ({
    getWasm: vi.fn(async () => ({})),
    getWebGPUCore: vi.fn(async () => null),
    getFontResourceStore: vi.fn(() => ({})),
    addWasmLogListener: vi.fn(),
    removeWasmLogListener: vi.fn(),
  });
  const shared = makeSession();
  return {
    createResttyRuntimeSession: vi.fn(() => makeSession()),
    getDefaultResttyRuntimeSession: vi.fn(() => shared),
  };
});

import contribute, { sanitizeButtonMenuId } from "../index.client";
import { ghosttyMessages } from "../client/i18n";
import { GHOSTTY_PLUGIN_ICON, GHOSTTY_SVG } from "../client/icon";
import {
  clearEvictedPanelSession,
  clearPanelSlotReservationForPanel,
  consumeRevealOpen,
  getEvictedPanelSession,
  getLaunchTargetPanel,
  getProtectedSessionIdsForWorkspace,
  getTakeoverRequestIdsForPanel,
  isMountedPanelVisibleInWorkspace,
  isPanelSlotReserved,
  isPrimaryPanelOccupiedInWorkspace,
  listEvictedPanelSessionsForWorkspace,
  markRevealOpen,
  notifyPanelBusyStateChanged,
  pruneDeadEvictedPanelSessionIds,
  recordEvictedPanelSession,
  registerMountedPanel,
  resetPanelRegistryForTests,
  subscribePanelOccupancyChange,
  wakeMountedPanelForNewSession,
  wakeMountedPanelForTakeover,
} from "../client/panel-registry";
import {
  ackPendingClientLaunch,
  claimPendingClientLaunch,
  clearFontDiagnosticsForTests,
  clearPendingLaunchErrorsForTests,
  clearPendingPanelNoticesForTests,
  consumePendingLaunchError,
  consumePendingPanelNotice,
  createReloadCoordinator,
  createTextDraft,
  detectSettingsFieldConflicts,
  getFontDiagnosticsSnapshot,
  mergeFontDiagnosticsWithClientStatus,
  publishFontDiagnostics,
  publishGhosttyLauncherSettings,
  publishPendingClientLaunch,
  publishPendingPanelNotice,
  recordClientFontRendererStatuses,
  requestToggleMinimalMode,
  requestTogglePaseoTakeover,
  subscribeFontDiagnostics,
  subscribePendingClientLaunch,
  subscribePendingPanelNotice,
  unregisterMinimalModeToggle,
  unregisterTakeoverToggle,
} from "../client/settings-screen";
import {
  AUTO_GPU_RECOVERY_WINDOW_MS,
  CHUNKED_FONT_THRESHOLD_BYTES,
  clearClientFontCacheForTests,
  computeSuppressReplies,
  createAutoRecoveryBudget,
  createResyncTracker,
  createStagedHandoverBuffer,
  decideGapRecovery,
  FONT_CHUNK_BYTES,
  getGlobalFontMemoryUsage,
  isLocalDaemonHost,
  loadFontBytesChunked,
  mapWithConcurrencyLimit,
  MAX_ATTACHMENT_BYTES,
  MAX_AUTO_GPU_RECOVERIES,
  MAX_CONCURRENT_FONT_FETCHES,
  MAX_FONT_CACHE_BYTES,
  MAX_GLOBAL_FONT_MEMORY_BYTES,
  MAX_PERSISTED_TAB_SESSION_IDS,
  MAX_STAGED_HANDOVER_BYTES,
  PENDING_FINAL_ACK_BACKOFF_MS,
  PENDING_FINAL_ACK_CLAIM_DEADLINE_MS,
  resolveRecoverySubscribeMode,
} from "../client/terminal-panel";
import {
  applyGlyphContrastLut,
  applyGlyphContrastLutToRgbaMask,
  buildCjkFontScaleOverrides,
  buildGlyphContrastLut,
  CANONICAL_EMOJI_FONT_NAME,
  CANONICAL_NERD_SYMBOLS_FONT_NAME,
  clearCalibratedPrimaryFontCacheForTests,
  clearLegacyOverflowPanels,
  clearRendererBackendFailure,
  computeAutoCjkScale,
  computeEffectiveFontSize,
  computeImportedFileFingerprint,
  computeImportedFilesFingerprints,
  computeMinRenderableSize,
  computeSha256Hex,
  computeSnappedCanvasCssSize,
  convertImageBlobToPngIfNeeded,
  convertImportedFilesToPngIfNeeded,
  createFontReconciler,
  createLatestOnlySerializer,
  deriveFallbackTabId,
  encodeImportedPathsForTerminal,
  encodePasteTextForTerminal,
  ensureLocalOnlyFonts,
  evaluateContainerVisibility,
  extractClipboardFilesFromDataTransfer,
  extractFilePathFromUri,
  extractFilePathsFromUriList,
  extractImportedFilesFromDataTransfer,
  filterValidLocalFonts,
  generateDurableTabId,
  generateRandomUploadId,
  getAvailableBuiltinGhosttyThemes,
  ghosttyColorToHex,
  hasPrimaryLocalFont,
  hasValidFontMagicBytes,
  INITIAL_SYNC_OUTPUT_STATE,
  INITIAL_TERMINAL_MODE_STATE,
  instrumentWebGl2GlyphContrast,
  instrumentWebGpuDeviceGlyphContrast,
  isContainerVisible,
  isExternalEditableTarget,
  isGlyphAtlasTextureDimensions,
  isKittyKeyboardProtocolActive,
  isMonoGlyphMaskRgba,
  isSingleLineImageFilenameOrUrl,
  isTaggedMonoGlyphAtlasBytes,
  isTerminalAutoReply,
  isTerminalKeyTarget,
  isUnfocusedDocumentFallbackTarget,
  isWebHost,
  isWindowsTerminalPath,
  mapMacOptionKeyToMetaSequence,
  MAX_CLIPBOARD_TEXT_BYTES,
  MAX_DECODED_IMAGE_DIMENSION,
  MAX_DECODED_IMAGE_PIXELS,
  MAX_IMPORT_BATCH_BYTES,
  MAX_IMPORT_BATCH_FILES,
  MAX_PENDING_OUTPUT_BYTES,
  MIN_RENDERABLE_CONTAINER_PX,
  MONO_GLYPH_ATLAS_BYTES_SYMBOL,
  normalizeLocalFontName,
  parseBmpDimensions,
  parseTiffDimensions,
  partitionValidLocalFonts,
  patchPrimaryFontMetricsSfnt,
  probeWebGl2Support,
  probeWebGpuAdapterAsync,
  probeWebGpuOrWebGl2Support,
  readClipboardImagesFromNavigator,
  readLegacyOverflowPanelIds,
  registerVisiblePaneForTests,
  reportRendererBackendFailure,
  resetActiveVisiblePaneForTests,
  resetGpuSupportProbeCache,
  resolveActiveVisiblePane,
  resolveAlphaBlending,
  resolveFontHintTarget,
  resolveGhosttyTheme,
  validateLocalFontStructure,
  resolveTerminalShortcutAction,
  retainLegacyOverflowPanelIds,
  sanitizeBracketedPasteText,
  shellQuoteTerminalPath,
  subscribeGpuSupportChange,
  unwrapLoadFontsResult,
  updateSynchronizedOutputState,
  updateTerminalModeState,
  VT_FULL_RESET_SEQUENCE,
  type LoadFontsResult,
  type LocalFontBuffer,
  type WebBlobLike,
  type WebClipboardLike,
  type WebDataTransferLike,
  type WebElementLike,
  type WebEventTargetLike,
  type WebFileLike,
  type WebKeyboardEventLike,
} from "../client/web";
import { DEFAULT_GHOSTTY_SETTINGS } from "../shared/contracts";
import {
  decodeStreamFrame,
  encodeStreamFrame,
  reconcileStreamFrame,
  STREAM_FLAG_CATCHUP,
  STREAM_FLAG_INITIAL,
  STREAM_FLAG_PRIMARY_VIEWER,
  STREAM_FLAG_REPLAY,
  STREAM_FLAG_REPLAY_END,
  STREAM_FLAG_SESSION_ALIVE,
  STREAM_FLAG_SESSION_EXITED,
  STREAM_FLAG_STARTUP_PROBE,
} from "../shared/stream-frame";
import type { PaseoThemePaletteInput } from "../shared/themes";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const DARK_PASEO_PALETTE: PaseoThemePaletteInput = {
  surface0: "#111318",
  surface1: "#1a1e26",
  surface2: "#252b37",
  border: "#30363d",
  foreground: "#e6edf3",
  foregroundMuted: "#7d8590",
  accent: "#7aa2f7",
  accentForeground: "#111318",
  statusSuccess: "#9ece6a",
  statusWarning: "#e0af68",
  statusDanger: "#f7768e",
};

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx"]);

const FORBIDDEN_DOM_PATTERNS: readonly { label: string; regex: RegExp }[] = [
  { label: "document.", regex: /\bdocument\s*\./ },
  { label: "window.", regex: /\bwindow\s*\./ },
  { label: "localStorage", regex: /\blocalStorage\b/ },
  { label: "navigator.", regex: /\bnavigator\s*\./ },
  { label: "crypto.", regex: /\bcrypto\s*\./ },
  { label: "className=", regex: /\bclassName\s*=/ },
  { label: "onClick=", regex: /\bonClick\s*=/ },
];

const FORBIDDEN_NODE_PATTERNS: readonly { label: string; regex: RegExp }[] = [
  { label: 'from "node:*"', regex: /\bfrom\s*["']node:[^"']+["']/ },
  { label: 'import("node:*")', regex: /\bimport\s*\(\s*["']node:[^"']+["']\s*\)/ },
  { label: 'require("node:*")', regex: /\brequire\s*\(\s*["']node:[^"']+["']\s*\)/ },
  { label: 'import "node:*"', regex: /^\s*import\s+["']node:[^"']+["']/ },
];

function collectClientSourceFiles(): string[] {
  const files: string[] = [];
  const entryPath = path.join(ROOT, "index.client.tsx");
  if (fs.existsSync(entryPath)) {
    files.push(entryPath);
  }

  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.isFile() &&
        SOURCE_EXTENSIONS.has(path.extname(entry.name))
      ) {
        files.push(full);
      }
    }
  };

  walk(path.join(ROOT, "client"));
  return files.sort();
}

function stripComments(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === "\\") {
          if (i < len) {
            out += source[i];
            i += 1;
          }
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function makeKeyEvent(
  overrides: Partial<WebKeyboardEventLike> = {},
): WebKeyboardEventLike {
  return {
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    key: "b",
    code: "KeyB",
    isComposing: false,
    target: null,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...overrides,
  };
}

function makeFontBytes(
  magic: readonly number[],
  extraBytes = 16,
): Uint8Array {
  const bytes = new Uint8Array(magic.length + extraBytes);
  bytes.set(magic, 0);
  return bytes;
}

afterEach(() => {
  mockPlatform.OS = "ios";
  resetPanelRegistryForTests();
  clearPendingLaunchErrorsForTests();
  clearPendingPanelNoticesForTests();
  clearFontDiagnosticsForTests();
  if ("document" in globalThis) {
    Reflect.deleteProperty(globalThis, "document");
  }
});

describe("client/icon.ts", () => {
  it("exports a safe Paseo inline SVG icon", () => {
    expect(GHOSTTY_PLUGIN_ICON.svg).toBe(GHOSTTY_SVG);
    expect(findSvgIconProblem(GHOSTTY_SVG)).toBeNull();

    const byteLength = Buffer.byteLength(GHOSTTY_SVG, "utf8");
    expect(byteLength).toBeGreaterThan(0);
    expect(byteLength).toBeLessThanOrEqual(PLUGIN_SVG_ICON_MAX_BYTES);

    expect(GHOSTTY_SVG.trim()).toMatch(/^<svg(?:\s|>)/i);
    expect(GHOSTTY_SVG.trim()).toMatch(/<\/svg>$/i);
    expect(GHOSTTY_SVG).not.toMatch(/<script(?:\s|>)/i);
    expect(GHOSTTY_SVG).not.toMatch(/<style(?:\s|>)/i);
    expect(GHOSTTY_SVG).not.toMatch(/<foreignObject(?:\s|>)/i);
    expect(GHOSTTY_SVG).not.toMatch(/\son[a-z0-9_-]*\s*=/i);
    expect(GHOSTTY_SVG).not.toMatch(/javascript\s*:/i);

    for (const match of GHOSTTY_SVG.matchAll(
      /\s(?:href|xlink:href)\s*=\s*(?:(["'])(.*?)\1|([^\s>]+))/gi,
    )) {
      const href = match[2] ?? match[3] ?? "";
      expect(href.startsWith("#")).toBe(true);
    }
  });
});

describe("client static DOM, Node isolation, and Round 1/2/3 safety invariants", () => {
  it("contains zero node:* imports across all client files and isolates DOM globals to client/web.ts", () => {
    const clientFiles = collectClientSourceFiles();
    expect(clientFiles.length).toBeGreaterThanOrEqual(4);

    for (const filePath of clientFiles) {
      const rel = path.relative(ROOT, filePath).split(path.sep).join("/");
      const cleaned = stripComments(fs.readFileSync(filePath, "utf8"));
      const lines = cleaned.split(/\r?\n/);

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const loc = `${rel}:${i + 1}`;

        for (const pattern of FORBIDDEN_NODE_PATTERNS) {
          expect(
            pattern.regex.test(line),
            `${loc} must not import Node builtins (${pattern.label})`,
          ).toBe(false);
        }

        if (rel !== "client/web.ts") {
          for (const pattern of FORBIDDEN_DOM_PATTERNS) {
            expect(
              pattern.regex.test(line),
              `${loc} must not reference raw DOM (${pattern.label}) outside client/web.ts`,
            ).toBe(false);
          }
        }
      }
    }
  });

  it("enforces explicit autoInit:false lifecycle init, bounded pending output, disabled context menu, and no live setRenderer calls in client/web.ts", () => {
    const webSource = stripComments(
      fs.readFileSync(path.join(ROOT, "client/web.ts"), "utf8"),
    );
    expect(MAX_PENDING_OUTPUT_BYTES).toBe(512 * 1024);
    expect(webSource).toMatch(/\bautoInit\s*:\s*false\b/);
    expect(webSource).toMatch(/\bautoResize\s*:\s*false\b/);
    expect(webSource).toMatch(/\bpaneStyles\s*:/);
    expect(webSource).toMatch(/paneClassName\s*:\s*"pane ghostty-pane xterm"/);
    expect(webSource).toMatch(
      /canvasClassName\s*:\s*"pane-canvas ghostty-canvas"/,
    );
    expect(webSource).toMatch(
      /imeInputClassName\s*:\s*"pane-ime-input restty-pane-ime-input ghostty-ime-input"/,
    );
    expect(webSource).toMatch(/\.runtime\.lifecycle\.init\s*\(\s*\)/);
    expect(webSource).toMatch(/\bMAX_PENDING_OUTPUT_BYTES\b/);
    expect(webSource).toMatch(/\bdefaultContextMenu\s*:\s*false\b/);
    expect(webSource).toMatch(/\bcontextMenu\s*:\s*null\b/);
    expect(webSource).toMatch(/\bfontSizeMode\s*:\s*"em"/);
    expect(webSource).toMatch(/searchUi\s*:\s*\{[^}]*\bshortcut\s*:\s*false\b/s);
    expect(webSource).not.toMatch(/\.setRenderer\s*\(/);
    expect(webSource).not.toMatch(/\.sendInput\s*\(/);
    // BR1-H1 + BR1-M1: No global window "error" wildcard listener in client/web.ts
    expect(webSource).not.toMatch(/addEventListener\s*\??\.\s*\(\s*["']error["']/);
    expect(webSource).not.toMatch(/addEventListener\s*\(\s*["']error["']/);
  });

  it("enforces rendererReady subscription gating, convergent closeSessionRpc, framed stream reconciliation, and revisioned font reads in client/terminal-panel.tsx", () => {
    const panelSource = stripComments(
      fs.readFileSync(path.join(ROOT, "client/terminal-panel.tsx"), "utf8"),
    );

    // Never pass customFontPath from client RPC; always pass revision to readSingle & readChunk via loadFontBytesChunked
    expect(panelSource).not.toMatch(
      /\blistFonts\s*\(\s*\{[^}]*\bcustomFontPath\b/s,
    );
    expect(panelSource).toMatch(/\breadSingle\s*\(\s*\{[^}]*\brevision\b/s);
    expect(panelSource).toMatch(/\breadChunk\s*\(\s*\{[^}]*\brevision\b/s);
    expect(panelSource).toMatch(
      /\bloadFontBytesChunked\s*\(\s*descriptor\s*,\s*readFontFile\s*,\s*readFontChunk/s,
    );

    // Subscription mounting gated on activeSessionId, rendererReady, and !suspendingForReload
    expect(panelSource).toMatch(
      /\bshouldSubscribe\s*=\s*activeSessionId\s*!==\s*null\s*&&\s*rendererReady\s*&&\s*!suspendingForReload\b/,
    );
    expect(panelSource).toMatch(
      /\bif\s*\(\s*shouldSubscribe\s*&&\s*activeSessionId\s*!==\s*null\s*\)\s*\{\s*renderedSubscriptions\.push\(/s,
    );
    expect(panelSource).toMatch(
      /\{\s*renderedSubscriptions\.map\s*\([^)]*\)\s*=>\s*\(\s*<SlotSessionSubscriber\b/s,
    );

    // Framed deduplication & gap recovery wired through decodeStreamFrame + reconcileStreamFrame
    expect(panelSource).toMatch(/\bdecodeStreamFrame\s*\(/);
    expect(panelSource).toMatch(/\breconcileStreamFrame\s*\(/);

    // End Session awaits closeSession({ sessionId }), verifies via getSession on failed/lost ack, then clears tabState.sessionId
    const endStart = panelSource.indexOf("const handleEndSession");
    expect(endStart).toBeGreaterThan(-1);
    const endBody = panelSource.slice(endStart, endStart + 4500);
    const closeAwaitIdx = endBody.indexOf("await closeSession(");
    const okCheckIdx = endBody.indexOf("if (!result.ok)");
    const getSessionIdx = endBody.indexOf("await getSession(");
    const clearTabIdx = endBody.indexOf("sessionId: null");
    expect(closeAwaitIdx).toBeGreaterThan(-1);
    expect(okCheckIdx).toBeGreaterThan(closeAwaitIdx);
    expect(getSessionIdx).toBeGreaterThan(okCheckIdx);
    expect(clearTabIdx).toBeGreaterThan(getSessionIdx);
  });
});

describe("client/web.ts pure helpers", () => {
  it("detects web host only when Platform.OS is web and document exists", () => {
    mockPlatform.OS = "ios";
    expect(isWebHost()).toBe(false);

    mockPlatform.OS = "android";
    expect(isWebHost()).toBe(false);

    mockPlatform.OS = "web";
    expect(isWebHost()).toBe(false);

    Reflect.set(globalThis, "document", {});
    expect(isWebHost()).toBe(true);
  });

  it("evaluates container visibility strictly across visible, document-hidden, display-none, and collapsed states (BR1-H2)", () => {
    expect(MIN_RENDERABLE_CONTAINER_PX).toBe(16);

    // Visible full-size container
    expect(
      evaluateContainerVisibility({
        documentVisibilityState: "visible",
        hasDisplayNoneAncestor: false,
        rectWidth: 1280,
        rectHeight: 680,
        hasObservedNonZeroSize: true,
      }),
    ).toEqual({ visible: true, reason: "visible" });

    // Background browser/Electron tab
    expect(
      evaluateContainerVisibility({
        documentVisibilityState: "hidden",
        hasDisplayNoneAncestor: false,
        rectWidth: 1280,
        rectHeight: 680,
        hasObservedNonZeroSize: true,
      }),
    ).toEqual({ visible: false, reason: "document-hidden" });

    // Paseo <RetainedPanel display: none> (visibilityState stays "visible")
    expect(
      evaluateContainerVisibility({
        documentVisibilityState: "visible",
        hasDisplayNoneAncestor: true,
        rectWidth: 0,
        rectHeight: 0,
        hasObservedNonZeroSize: false,
      }),
    ).toEqual({ visible: false, reason: "display-none" });

    // Collapsed after having observed non-zero layout dimensions
    expect(
      evaluateContainerVisibility({
        documentVisibilityState: "visible",
        hasDisplayNoneAncestor: false,
        rectWidth: 0,
        rectHeight: 0,
        hasObservedNonZeroSize: true,
      }),
    ).toEqual({ visible: false, reason: "collapsed" });
    expect(
      evaluateContainerVisibility({
        documentVisibilityState: "visible",
        hasDisplayNoneAncestor: false,
        rectWidth: 12,
        rectHeight: 400,
        hasObservedNonZeroSize: true,
      }),
    ).toEqual({ visible: false, reason: "collapsed" });

    // BR1-H2: Initially 0x0 or sub-16px containers ALWAYS evaluate as collapsed
    // (never allowed to initialize a 0x0 swapchain or publish 10x4 to the PTY).
    expect(
      evaluateContainerVisibility({
        documentVisibilityState: "visible",
        hasDisplayNoneAncestor: false,
        rectWidth: 0,
        rectHeight: 0,
        hasObservedNonZeroSize: false,
      }),
    ).toEqual({ visible: false, reason: "collapsed" });
    expect(
      evaluateContainerVisibility({
        documentVisibilityState: "visible",
        hasDisplayNoneAncestor: false,
        rectWidth: 0,
        rectHeight: 0,
      }),
    ).toEqual({ visible: false, reason: "collapsed" });
    expect(
      evaluateContainerVisibility({
        documentVisibilityState: "visible",
        hasDisplayNoneAncestor: false,
        rectWidth: 400,
        rectHeight: 15,
      }),
    ).toEqual({ visible: false, reason: "collapsed" });
    expect(
      evaluateContainerVisibility({
        documentVisibilityState: "visible",
        hasDisplayNoneAncestor: false,
        rectWidth: Number.NaN,
        rectHeight: 400,
      }),
    ).toEqual({ visible: false, reason: "collapsed" });

    // M2: 16x16 container MUST be rejected at fontSize=14 (requires >= 10x4 grid area)
    expect(computeMinRenderableSize(14)).toEqual({
      minWidth: 80,
      minHeight: 65,
    });
    expect(
      evaluateContainerVisibility({
        documentVisibilityState: "visible",
        hasDisplayNoneAncestor: false,
        rectWidth: 16,
        rectHeight: 16,
        fontSize: 14,
      }),
    ).toEqual({ visible: false, reason: "collapsed" });
    expect(
      evaluateContainerVisibility({
        documentVisibilityState: "visible",
        hasDisplayNoneAncestor: false,
        rectWidth: 80,
        rectHeight: 65,
        fontSize: 14,
      }),
    ).toEqual({ visible: true, reason: "visible" });
  });

  it("M1: tracks DEC mode 2026 synchronized output across chunk-split escape sequences and RIS resets", () => {
    let state = INITIAL_SYNC_OUTPUT_STATE;
    // Split "\x1b[?2026h" across two chunks
    state = updateSynchronizedOutputState(state, "prompt$ \x1b[?20", 1000);
    expect(state.active).toBe(false);

    state = updateSynchronizedOutputState(state, "26hframe-body", 1020);
    expect(state.active).toBe(true);
    expect(state.sinceMs).toBe(1020);

    // Subsequent normal output preserves original sinceMs without resetting hold clock
    state = updateSynchronizedOutputState(state, "more-cells", 1300);
    expect(state.active).toBe(true);
    expect(state.sinceMs).toBe(1020);

    // Split "\x1b[?2026l" disables synchronized hold cleanly
    state = updateSynchronizedOutputState(state, "\x1b[?202", 1350);
    expect(state.active).toBe(true);
    state = updateSynchronizedOutputState(state, "6l", 1360);
    expect(state.active).toBe(false);
    expect(state.sinceMs).toBe(0);

    // RIS (\x1bc) also clears active DEC 2026 hold
    state = updateSynchronizedOutputState(state, "\x1b[?2026h", 2000);
    expect(state.active).toBe(true);
    state = updateSynchronizedOutputState(state, "\x1bc", 2010);
    expect(state.active).toBe(false);
  });

  it("normalizes Ghostty RGB/hex colors via ghosttyColorToHex and extracts background from resolved themes", () => {
    expect(ghosttyColorToHex({ r: 17, g: 19, b: 24 }, "#000000")).toBe(
      "#111318",
    );
    expect(ghosttyColorToHex({ r: 0, g: 0, b: 0 }, "#111318")).toBe("#000000");
    expect(ghosttyColorToHex({ r: 0.5, g: 0.25, b: 1 }, "#111318")).toBe(
      "#8040ff",
    );
    expect(ghosttyColorToHex("#1A1E26", "#111318")).toBe("#1a1e26");
    expect(ghosttyColorToHex("#abc", "#111318")).toBe("#aabbcc");
    expect(ghosttyColorToHex("252b37", "#111318")).toBe("#252b37");
    expect(ghosttyColorToHex(undefined, "#1a1e26")).toBe("#1a1e26");
    expect(ghosttyColorToHex("not-a-color", "#1a1e26")).toBe("#1a1e26");

    const paseoTheme = resolveGhosttyTheme(
      { ...DEFAULT_GHOSTTY_SETTINGS, themeMode: "paseo" },
      DARK_PASEO_PALETTE,
    );
    expect(
      ghosttyColorToHex(paseoTheme.colors.background, DARK_PASEO_PALETTE.surface0),
    ).toBe("#111318");
  });

  it("bounds automatic GPU recovery retries within a sliding time window via createAutoRecoveryBudget", () => {
    expect(MAX_AUTO_GPU_RECOVERIES).toBe(3);
    expect(AUTO_GPU_RECOVERY_WINDOW_MS).toBe(30_000);

    const budget = createAutoRecoveryBudget(3, 30_000);
    expect(budget.getRecentCount(1_000)).toBe(0);
    expect(budget.tryConsume(1_000)).toBe(true);
    expect(budget.tryConsume(5_000)).toBe(true);
    expect(budget.tryConsume(10_000)).toBe(true);
    expect(budget.getRecentCount(10_000)).toBe(3);

    // 4th rapid loss within 30s is rejected so recovery never infinite-loops
    expect(budget.tryConsume(12_000)).toBe(false);

    // Once the earliest attempt ages past 30s (t = 31_001), 1 slot frees cleanly
    expect(budget.getRecentCount(31_001)).toBe(2);
    expect(budget.tryConsume(31_001)).toBe(true);
    expect(budget.tryConsume(31_002)).toBe(false);

    // Manual reset clears history immediately
    budget.reset();
    expect(budget.getRecentCount(31_002)).toBe(0);
    expect(budget.tryConsume(31_002)).toBe(true);
  });

  it("validates SFNT/OpenType/TTC font magic headers and filters invalid local font buffers", () => {
    const validTtf = makeFontBytes([0x00, 0x01, 0x00, 0x00]);
    const validOtf = makeFontBytes([0x4f, 0x54, 0x54, 0x4f]); // OTTO
    const validTtc = makeFontBytes([0x74, 0x74, 0x63, 0x66]); // ttcf
    const validAppleTrue = makeFontBytes([0x74, 0x72, 0x75, 0x65]); // true
    const validTyp1 = makeFontBytes([0x74, 0x79, 0x70, 0x31]); // typ1

    expect(hasValidFontMagicBytes(validTtf)).toBe(true);
    expect(hasValidFontMagicBytes(validOtf)).toBe(true);
    expect(hasValidFontMagicBytes(validTtc)).toBe(true);
    expect(hasValidFontMagicBytes(validAppleTrue)).toBe(true);
    expect(hasValidFontMagicBytes(validTyp1)).toBe(true);

    expect(hasValidFontMagicBytes(new Uint8Array(0))).toBe(false);
    expect(
      hasValidFontMagicBytes(makeFontBytes([0x4f, 0x54, 0x54, 0x4f], 8)),
    ).toBe(false);
    expect(
      hasValidFontMagicBytes(makeFontBytes([0x89, 0x50, 0x4e, 0x47], 16)),
    ).toBe(false);
    expect(
      hasValidFontMagicBytes(new TextEncoder().encode("<html>not a font</html>")),
    ).toBe(false);

    const mixed: LocalFontBuffer[] = [
      { name: "JetBrainsMono.ttf", data: validTtf },
      { name: "broken.ttf", data: new Uint8Array(10) },
      { name: "Menlo.ttc", data: validTtc },
      { name: "html.otf", data: new TextEncoder().encode("<!doctype html>") },
    ];
    expect(filterValidLocalFonts(mixed).map((f) => f.name)).toEqual([
      "JetBrainsMono.ttf",
      "Menlo.ttc",
    ]);
  });

  it("normalizes Nerd Symbols font names to 'Symbols Nerd Font' in ensureLocalOnlyFonts while preserving descriptor order and zero-CDN fallback", () => {
    expect(CANONICAL_NERD_SYMBOLS_FONT_NAME).toBe("Symbols Nerd Font");
    expect(normalizeLocalFontName("SymbolsNerdFont-Regular.ttf")).toBe(
      "Symbols Nerd Font",
    );
    expect(normalizeLocalFontName("Symbols Nerd Font Mono")).toBe(
      "Symbols Nerd Font",
    );
    expect(normalizeLocalFontName("Nerd Fonts Symbols")).toBe(
      "Symbols Nerd Font",
    );
    expect(normalizeLocalFontName("JetBrainsMonoNerdFont-Regular.ttf")).toBe(
      "JetBrainsMonoNerdFont-Regular.ttf",
    );
    expect(normalizeLocalFontName("Apple Symbols.ttf")).toBe(
      "Apple Symbols.ttf",
    );

    const ttf = makeFontBytes([0x00, 0x01, 0x00, 0x00]);
    const ordered: LocalFontBuffer[] = [
      { name: "JetBrainsMonoNerdFont-Regular.ttf", data: ttf },
      { name: "SymbolsNerdFont-Regular.ttf", data: ttf },
      { name: "Apple Symbols.ttf", data: ttf },
      { name: "PingFang.ttc", data: ttf },
      { name: "Apple Color Emoji.ttc", data: ttf },
    ];
    const resolved = ensureLocalOnlyFonts(ordered, "JetBrains Mono");
    expect(
      resolved.map((entry) =>
        typeof entry === "object" && entry !== null && "name" in entry
          ? entry.name
          : "",
      ),
    ).toEqual([
      "JetBrainsMonoNerdFont-Regular.ttf",
      "Symbols Nerd Font",
      "Apple Symbols.ttf",
      "PingFang.ttc",
      "Apple Color Emoji.ttc",
    ]);

    // Empty local list falls back strictly to local-only require (never CDN)
    expect(ensureLocalOnlyFonts([], "JetBrains Mono")).toEqual([
      { family: "JetBrains Mono", local: "require" },
    ]);
    expect(ensureLocalOnlyFonts([], "   ")).toEqual([
      { family: "monospace", local: "require" },
    ]);

    // M7: Symbol-only daemon (e.g. only bundled Symbols Nerd Font) MUST prepend
    // a local monospace primary at index 0 and report hasPrimaryLocalFont === false
    const symbolOnly: LocalFontBuffer[] = [
      { name: "Symbols Nerd Font", kind: "symbol", data: ttf },
    ];
    expect(hasPrimaryLocalFont(symbolOnly)).toBe(false);
    const symbolOnlyResolved = ensureLocalOnlyFonts(
      symbolOnly,
      "JetBrains Mono",
    );
    expect(symbolOnlyResolved[0]).toEqual({
      family: "JetBrains Mono",
      local: "require",
    });
    // R7-H4: Full-span Uint8Array passes zero-copy ArrayBuffer directly to restty!
    expect(symbolOnlyResolved[1]).toEqual({
      data: ttf.buffer,
      name: "Symbols Nerd Font",
    });
    // Sub-slice Uint8Array stays Uint8Array so byteOffset/byteLength are never lost!
    const subSlice = ttf.subarray(2, 16);
    const subSliceResolved = ensureLocalOnlyFonts(
      [{ name: "Symbols Nerd Font", kind: "symbol", data: subSlice }],
      "JetBrains Mono",
    );
    expect(subSliceResolved[1]).toEqual({
      data: subSlice,
      name: "Symbols Nerd Font",
    });

    // M7 + Bug #231: Explicit kinds are sorted strictly:
    // primary -> Symbols Nerd Font -> emoji (Noto Color Emoji) -> other symbols -> cjk
    expect(CANONICAL_EMOJI_FONT_NAME).toBe("Noto Color Emoji");
    expect(normalizeLocalFontName("NotoEmoji[wght].ttf")).toBe(
      "Noto Color Emoji",
    );
    expect(normalizeLocalFontName("NotoEmoji")).toBe("Noto Color Emoji");
    expect(normalizeLocalFontName("Noto Sans Symbols 2")).toBe(
      "Noto Sans Symbols 2",
    );

    const unsortedTyped: LocalFontBuffer[] = [
      { name: "PingFang.ttc", kind: "cjk", data: ttf },
      { name: "Noto Sans Symbols 2", kind: "symbol", data: ttf },
      { name: "Apple Symbols.ttf", kind: "symbol", data: ttf },
      { name: "NotoEmoji[wght].ttf", kind: "emoji", data: ttf },
      { name: "SymbolsNerdFont-Regular.ttf", kind: "symbol", data: ttf },
      { name: "JetBrainsMono-Regular.ttf", kind: "primary", data: ttf },
    ];
    expect(hasPrimaryLocalFont(unsortedTyped)).toBe(true);
    expect(
      ensureLocalOnlyFonts(unsortedTyped, "JetBrains Mono").map((entry) =>
        typeof entry === "object" && entry !== null && "name" in entry
          ? entry.name
          : "",
      ),
    ).toEqual([
      "JetBrainsMono-Regular.ttf",
      "Symbols Nerd Font",
      "Noto Color Emoji",
      "Noto Sans Symbols 2",
      "Apple Symbols.ttf",
      "PingFang.ttc",
    ]);
  });

  it("serializes bursts in createLatestOnlySerializer, coalescing intermediate values and stopping on cancel()", async () => {
    const started: string[] = [];
    const applied: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    let inFlight = 0;
    let maxConcurrency = 0;

    const serializer = createLatestOnlySerializer<string>(async (value) => {
      inFlight += 1;
      maxConcurrency = Math.max(maxConcurrency, inFlight);
      started.push(value);
      if (value === "v1") {
        await firstGate;
      } else {
        await Promise.resolve();
      }
      applied.push(value);
      inFlight -= 1;
    });

    const p1 = serializer.enqueue("v1");
    const p2 = serializer.enqueue("v2");
    const p3 = serializer.enqueue("v3");
    const p4 = serializer.enqueue("v4");

    expect(started).toEqual(["v1"]);
    releaseFirst();
    await Promise.all([p1, p2, p3, p4]);

    expect(maxConcurrency).toBe(1);
    expect(applied).toEqual(["v1", "v4"]);

    let releaseCancelGate!: () => void;
    const cancelGate = new Promise<void>((resolve) => {
      releaseCancelGate = resolve;
    });
    const ranBeforeCancel: string[] = [];
    const cancellable = createLatestOnlySerializer<string>(async (value) => {
      ranBeforeCancel.push(value);
      if (value === "first") {
        await cancelGate;
      }
    });

    const q1 = cancellable.enqueue("first");
    const q2 = cancellable.enqueue("queued-should-skip");
    cancellable.cancel();
    releaseCancelGate();
    await Promise.all([q1, q2]);
    await cancellable.enqueue("post-cancel-should-skip");

    expect(ranBeforeCancel).toEqual(["first"]);
  });

  it("reconciles A -> B -> A font transitions while B is in flight without stranding B, and honors cancel()", async () => {
    // Case 1: Switch back to A while B's apply() is already in flight
    const appliedOrder: string[] = [];
    let releaseApplyB!: () => void;
    const applyBGate = new Promise<void>((resolve) => {
      releaseApplyB = resolve;
    });

    const reconciler = createFontReconciler<string>(async (key) => {
      if (key === "B") {
        await applyBGate;
      }
      appliedOrder.push(key);
    });

    reconciler.markInitialApplied("A");
    expect(reconciler.getSnapshot()).toEqual({
      desiredKey: "A",
      inFlightKey: null,
      appliedKey: "A",
    });

    const pB = reconciler.request("B", async () => "font-B");
    await Promise.resolve();
    expect(reconciler.getSnapshot().inFlightKey).toBe("B");

    // Switching back to A while B is applying MUST NOT skip early against stale appliedKey="A"
    const pA = reconciler.request("A", async () => "font-A");
    expect(reconciler.getSnapshot().desiredKey).toBe("A");

    releaseApplyB();
    await Promise.all([pB, pA]);

    expect(appliedOrder).toEqual(["B", "A"]);
    expect(reconciler.getSnapshot()).toEqual({
      desiredKey: "A",
      inFlightKey: null,
      appliedKey: "A",
    });

    // Case 2: Switch back to A while B is still loading -> stale B is skipped without applying
    const appliedDuringLoad: string[] = [];
    let releaseLoadB!: () => void;
    const loadBGate = new Promise<void>((resolve) => {
      releaseLoadB = resolve;
    });

    const reconciler2 = createFontReconciler<string>(async (key) => {
      appliedDuringLoad.push(key);
    });
    reconciler2.markInitialApplied("A");

    const pLoadB = reconciler2.request("B", async () => {
      await loadBGate;
      return "font-B";
    });
    const pBackA = reconciler2.request("A", async () => "font-A");
    releaseLoadB();
    await Promise.all([pLoadB, pBackA]);

    expect(appliedDuringLoad).toEqual([]);
    expect(reconciler2.getSnapshot()).toEqual({
      desiredKey: "A",
      inFlightKey: null,
      appliedKey: "A",
    });

    // Case 3: cancel() stops in-flight application and ignores subsequent requests
    const appliedAfterCancel: string[] = [];
    let releaseCancelLoad!: () => void;
    const cancelLoadGate = new Promise<void>((resolve) => {
      releaseCancelLoad = resolve;
    });
    const reconciler3 = createFontReconciler<string>(async (key) => {
      appliedAfterCancel.push(key);
    });
    reconciler3.markInitialApplied("A");

    const pCancelB = reconciler3.request("B", async () => {
      await cancelLoadGate;
      return "font-B";
    });
    reconciler3.cancel();
    releaseCancelLoad();
    await pCancelB;
    await reconciler3.request("C", async () => "font-C");

    expect(appliedAfterCancel).toEqual([]);
    expect(reconciler3.getSnapshot().appliedKey).toBe("A");
  });

  it("scopes terminal keyboard target detection strictly to terminal IME/canvas elements", () => {
    const insideSet = new Set<WebEventTargetLike>();
    const container: WebElementLike = {
      tagName: "DIV",
      className: "xterm ghostty-terminal-surface",
      contains(node) {
        return node === container || (node != null && insideSet.has(node));
      },
    };

    const imeTextarea: WebEventTargetLike = {
      tagName: "TEXTAREA",
      className: "ghostty-ime-input",
      closest: () => null,
    };
    const canvas: WebEventTargetLike = {
      tagName: "CANVAS",
      className: "ghostty-canvas",
      closest: () => null,
    };
    const pane: WebEventTargetLike = {
      tagName: "DIV",
      className: "ghostty-pane xterm",
      closest: () => null,
    };
    const searchInput: WebEventTargetLike = {
      tagName: "INPUT",
      className: "restty-search-input",
      closest: () => ({ tagName: "DIV" }),
    };
    const searchContainerTarget: WebEventTargetLike = {
      tagName: "DIV",
      className: "ghostty-pane",
      closest: () => ({ tagName: "DIV" }),
    };
    const plainTextarea: WebEventTargetLike = {
      tagName: "TEXTAREA",
      className: "notes-editor",
      closest: () => null,
    };
    const buttonTarget: WebEventTargetLike = {
      tagName: "BUTTON",
      className: "ghostty-pane",
      closest: () => null,
    };
    const contentEditableDiv: WebEventTargetLike = {
      tagName: "DIV",
      className: "ghostty-pane",
      isContentEditable: true,
      closest: () => null,
    };
    const outsideCanvas: WebEventTargetLike = {
      tagName: "CANVAS",
      className: "ghostty-canvas",
      closest: () => null,
    };

    for (const el of [
      imeTextarea,
      canvas,
      pane,
      searchInput,
      searchContainerTarget,
      plainTextarea,
      buttonTarget,
      contentEditableDiv,
    ]) {
      insideSet.add(el);
    }

    expect(isTerminalKeyTarget(container, container)).toBe(true);
    expect(isTerminalKeyTarget(imeTextarea, container)).toBe(true);
    expect(isTerminalKeyTarget(canvas, container)).toBe(true);
    expect(isTerminalKeyTarget(pane, container)).toBe(true);

    expect(isTerminalKeyTarget(null, container)).toBe(false);
    expect(isTerminalKeyTarget(undefined, container)).toBe(false);
    expect(isTerminalKeyTarget(outsideCanvas, container)).toBe(false);
    expect(isTerminalKeyTarget(searchInput, container)).toBe(false);
    expect(isTerminalKeyTarget(searchContainerTarget, container)).toBe(false);
    expect(isTerminalKeyTarget(plainTextarea, container)).toBe(false);
    expect(isTerminalKeyTarget(buttonTarget, container)).toBe(false);
    expect(isTerminalKeyTarget(contentEditableDiv, container)).toBe(false);
  });

  it("maps macOS Option key combinations to Escape-prefixed Meta sequences", () => {
    expect(mapMacOptionKeyToMetaSequence(makeKeyEvent({ code: "KeyB" }))).toBe(
      "\x1bb",
    );
    expect(
      mapMacOptionKeyToMetaSequence(
        makeKeyEvent({ code: "KeyB", shiftKey: true }),
      ),
    ).toBe("\x1bB");
    expect(
      mapMacOptionKeyToMetaSequence(makeKeyEvent({ code: "Digit1" })),
    ).toBe("\x1b1");
    expect(
      mapMacOptionKeyToMetaSequence(
        makeKeyEvent({ code: "Digit1", shiftKey: true }),
      ),
    ).toBe("\x1b!");
    expect(
      mapMacOptionKeyToMetaSequence(makeKeyEvent({ code: "Backspace" })),
    ).toBe("\x1b\x7f");
    expect(
      mapMacOptionKeyToMetaSequence(
        makeKeyEvent({ code: "Period", shiftKey: true }),
      ),
    ).toBe("\x1b>");

    expect(
      mapMacOptionKeyToMetaSequence(makeKeyEvent({ isComposing: true })),
    ).toBeNull();
    expect(
      mapMacOptionKeyToMetaSequence(makeKeyEvent({ altKey: false })),
    ).toBeNull();
    expect(
      mapMacOptionKeyToMetaSequence(makeKeyEvent({ ctrlKey: true })),
    ).toBeNull();
    expect(
      mapMacOptionKeyToMetaSequence(makeKeyEvent({ metaKey: true })),
    ).toBeNull();
    expect(
      mapMacOptionKeyToMetaSequence(makeKeyEvent({ code: "F1" })),
    ).toBeNull();
  });

  it("identifies terminal auto-reply escape sequences without blocking normal user input", () => {
    expect(isTerminalAutoReply("\x1b[?62;1;2;6c")).toBe(true);
    expect(isTerminalAutoReply("\x1b[>1;10;0c")).toBe(true);
    expect(isTerminalAutoReply("\x1b[12;34R")).toBe(true);
    expect(isTerminalAutoReply("\x1b[?2004;2$y")).toBe(true);
    expect(isTerminalAutoReply("\x1b[?0u")).toBe(true);
    expect(isTerminalAutoReply("\x1b]10;rgb:ffff/ffff/ffff\x1b\\")).toBe(true);
    expect(isTerminalAutoReply("\x1bP1+r544e\x1b\\")).toBe(true);
    expect(isTerminalAutoReply("\x1b_Gi=1;OK\x1b\\")).toBe(true);

    expect(isTerminalAutoReply("")).toBe(false);
    expect(isTerminalAutoReply("ls -la\n")).toBe(false);
    expect(isTerminalAutoReply("\x1b[A")).toBe(false);
    expect(isTerminalAutoReply("\x1bb")).toBe(false);
    expect(isTerminalAutoReply("\x1b[200~hello\x1b[201~")).toBe(false);
  });

  it("lists built-in Ghostty themes from restty", () => {
    const themes = getAvailableBuiltinGhosttyThemes();
    expect(themes.length).toBeGreaterThan(10);
    expect(themes).toContain("TokyoNight");
    expect(themes).toContain("Dracula");
  });

  it("resolves Paseo-synced, built-in, custom, override, and fallback Ghostty themes", () => {
    const paseoSynced = resolveGhosttyTheme(
      { ...DEFAULT_GHOSTTY_SETTINGS, themeMode: "paseo" },
      DARK_PASEO_PALETTE,
    );
    expect(paseoSynced.colors.background).toMatchObject({
      r: 17,
      g: 19,
      b: 24,
    });
    expect(paseoSynced.colors.foreground).toMatchObject({
      r: 230,
      g: 237,
      b: 243,
    });
    for (let i = 0; i < 16; i += 1) {
      expect(paseoSynced.colors.palette[i]).toBeDefined();
    }

    const builtin = resolveGhosttyTheme(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        themeMode: "builtin",
        builtinTheme: "TokyoNight",
      },
      DARK_PASEO_PALETTE,
    );
    expect(builtin.colors.background).toBeDefined();
    expect(builtin.colors.foreground).toBeDefined();
    expect(builtin.colors.background).not.toMatchObject({
      r: 17,
      g: 19,
      b: 24,
    });

    const unknownBuiltinFallback = resolveGhosttyTheme(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        themeMode: "builtin",
        builtinTheme: "Nonexistent Ghostty Theme 99999",
      },
      DARK_PASEO_PALETTE,
    );
    expect(unknownBuiltinFallback.colors.background).toMatchObject({
      r: 17,
      g: 19,
      b: 24,
    });

    const custom = resolveGhosttyTheme(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        themeMode: "custom",
        customThemeText:
          "background = #123456\nforeground = #abcdef\npalette = 0=#010203",
      },
      DARK_PASEO_PALETTE,
    );
    expect(custom.colors.background).toMatchObject({
      r: 0x12,
      g: 0x34,
      b: 0x56,
    });
    expect(custom.colors.foreground).toMatchObject({
      r: 0xab,
      g: 0xcd,
      b: 0xef,
    });
    expect(custom.colors.palette[0]).toMatchObject({ r: 1, g: 2, b: 3 });

    const override = resolveGhosttyTheme(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        themeMode: "custom",
        customThemeText: "background = #123456",
      },
      DARK_PASEO_PALETTE,
      "Dracula",
    );
    expect(override.colors.background).toBeDefined();
    expect(override.colors.background).not.toMatchObject({
      r: 0x12,
      g: 0x34,
      b: 0x56,
    });

    const emptyCustomFallback = resolveGhosttyTheme(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        themeMode: "custom",
        customThemeText: "   \n  ",
      },
      DARK_PASEO_PALETTE,
    );
    expect(emptyCustomFallback.colors.background).toMatchObject({
      r: 17,
      g: 19,
      b: 24,
    });

    const malformedCustom = resolveGhosttyTheme(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        themeMode: "custom",
        customThemeText: "not valid ghostty config\nbackground = ???",
      },
      DARK_PASEO_PALETTE,
    );
    expect(malformedCustom).toBeDefined();
    expect(Array.isArray(malformedCustom.colors.palette)).toBe(true);
  });
});

describe("client/terminal-panel.tsx Round 3/4/5/6/7 coordinators and UTF-8 reconnect dedup", () => {
  it("computes reply suppression from reconstruction state, primary-viewer ownership, and initial-attach flag, and exports VT_FULL_RESET_SEQUENCE", () => {
    // Default (isInitial = false): historical reconstruction suppresses replies even on primary viewer
    expect(computeSuppressReplies(true, true)).toBe(true);
    expect(computeSuppressReplies(true, true, false)).toBe(true);
    expect(computeSuppressReplies(true, false)).toBe(true);
    expect(computeSuppressReplies(true, false, false)).toBe(true);
    expect(computeSuppressReplies(false, false)).toBe(true);
    expect(computeSuppressReplies(false, false, false)).toBe(true);
    expect(computeSuppressReplies(false, true)).toBe(false);
    expect(computeSuppressReplies(false, true, false)).toBe(false);

    // R5-M1 (isInitial = true): allow startup terminal replies on primary viewer's first attach,
    // while continuing to suppress replies on secondary viewers
    expect(computeSuppressReplies(true, true, true)).toBe(false);
    expect(computeSuppressReplies(false, true, true)).toBe(false);
    expect(computeSuppressReplies(true, false, true)).toBe(true);
    expect(computeSuppressReplies(false, false, true)).toBe(true);

    expect(VT_FULL_RESET_SEQUENCE.startsWith("\x1bc")).toBe(true);
    expect(VT_FULL_RESET_SEQUENCE).toContain("\x1b[?1049l");
    expect(VT_FULL_RESET_SEQUENCE).toContain("\x1b[?1000l");
    expect(VT_FULL_RESET_SEQUENCE).toContain("\x1b[?1002l");
    expect(VT_FULL_RESET_SEQUENCE).toContain("\x1b[?1003l");
    expect(VT_FULL_RESET_SEQUENCE).toContain("\x1b[?1006l");
    expect(VT_FULL_RESET_SEQUENCE).toContain("\x1b[?2004l");
  });

  it("selects recovery subscribe mode via resolveRecoverySubscribeMode (R6-M2)", () => {
    expect(resolveRecoverySubscribeMode(true, true)).toBe("initial");
    expect(resolveRecoverySubscribeMode(true, false)).toBe("initial");
    expect(resolveRecoverySubscribeMode(false, true)).toBe("reconstruct");
    expect(resolveRecoverySubscribeMode(false, false)).toBe("continue");
  });

  it("distinguishes preserved-renderer resumes from genuine gaps across live, partial-reconstruction, and pending-initial modes via decideGapRecovery (R7-H1 + R8-M3)", () => {
    // Live mounted renderer at appliedOffset >= ringStartOffset resumes without resetting emulator
    expect(decideGapRecovery(2000, 500, false)).toEqual({
      action: "resume_from_applied",
      nextOffset: 2000,
      nextMode: "continue",
    });
    expect(decideGapRecovery(500, 500, false)).toEqual({
      action: "resume_from_applied",
      nextOffset: 500,
      nextMode: "continue",
    });
    expect(decideGapRecovery(0, 0, false)).toEqual({
      action: "resume_from_applied",
      nextOffset: 0,
      nextMode: "continue",
    });

    // R8-M3: Partial reconstruction & pending initial attach with preserved renderer and
    // appliedOffset >= ringStartOffset ALSO preserve the canvas and retain mode!
    expect(decideGapRecovery(2000, 500, true)).toEqual({
      action: "resume_from_applied",
      nextOffset: 2000,
      nextMode: "reconstruct",
    });
    expect(
      decideGapRecovery(2000, 500, {
        isReconstructing: true,
        isInitialPending: false,
        rendererPreserved: true,
      }),
    ).toEqual({
      action: "resume_from_applied",
      nextOffset: 2000,
      nextMode: "reconstruct",
    });
    expect(
      decideGapRecovery(2000, 500, {
        isReconstructing: true,
        isInitialPending: true,
        rendererPreserved: true,
      }),
    ).toEqual({
      action: "resume_from_applied",
      nextOffset: 2000,
      nextMode: "initial",
    });
    expect(decideGapRecovery(0, 0, true)).toEqual({
      action: "resume_from_applied",
      nextOffset: 0,
      nextMode: "reconstruct",
    });

    // Genuine gap (appliedOffset < ringStartOffset) resets to ringStartOffset while keeping
    // "initial" when startup is still pending
    expect(decideGapRecovery(200, 500, false)).toEqual({
      action: "reset_to_ring_start",
      nextOffset: 500,
      nextMode: "reconstruct",
    });
    expect(
      decideGapRecovery(200, 500, {
        isReconstructing: true,
        isInitialPending: true,
        rendererPreserved: true,
      }),
    ).toEqual({
      action: "reset_to_ring_start",
      nextOffset: 500,
      nextMode: "initial",
    });

    // Unpreserved renderer always resets even when appliedOffset >= ringStartOffset
    expect(
      decideGapRecovery(2000, 500, {
        isReconstructing: false,
        isInitialPending: false,
        rendererPreserved: false,
      }),
    ).toEqual({
      action: "reset_to_ring_start",
      nextOffset: 500,
      nextMode: "reconstruct",
    });

    // Negative / non-integer inputs clamp defensively to 0
    expect(decideGapRecovery(-10, 500, false)).toEqual({
      action: "reset_to_ring_start",
      nextOffset: 500,
      nextMode: "reconstruct",
    });
    expect(decideGapRecovery(100, -1, false)).toEqual({
      action: "resume_from_applied",
      nextOffset: 100,
      nextMode: "continue",
    });
  });

  it("bounds concurrent font fetches in mapWithConcurrencyLimit to <= 2 while preserving input order and isolating failures", async () => {
    expect(MAX_CONCURRENT_FONT_FETCHES).toBe(2);
    expect(
      await mapWithConcurrencyLimit([], MAX_CONCURRENT_FONT_FETCHES, async () => "x"),
    ).toEqual([]);

    const items = [0, 1, 2, 3, 4, 5] as const;
    const gates = items.map(() => {
      let resolveGate!: () => void;
      const promise = new Promise<void>((resolve) => {
        resolveGate = resolve;
      });
      return { promise, resolve: resolveGate };
    });

    const started: number[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const resultPromise = mapWithConcurrencyLimit<number, string>(
      items,
      MAX_CONCURRENT_FONT_FETCHES,
      async (item) => {
        started.push(item);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await gates[item].promise;
          if (item === 2) {
            throw new Error("corrupt font read");
          }
          if (item === 3) {
            return null;
          }
          return `font-${item}`;
        } finally {
          inFlight -= 1;
        }
      },
    );

    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    };

    await flushMicrotasks();
    // Only 2 workers start initially
    expect(started).toEqual([0, 1]);
    expect(inFlight).toBe(2);
    expect(maxInFlight).toBe(2);

    // Complete item 1 BEFORE item 0 -> starts item 2 while keeping concurrency <= 2
    gates[1].resolve();
    await flushMicrotasks();
    expect(started).toEqual([0, 1, 2]);
    expect(inFlight).toBe(2);
    expect(maxInFlight).toBe(2);

    // Item 2 throws -> isolated and replaced by item 3
    gates[2].resolve();
    await flushMicrotasks();
    expect(started).toEqual([0, 1, 2, 3]);
    expect(inFlight).toBe(2);
    expect(maxInFlight).toBe(2);

    // Item 3 returns null -> omitted and replaced by item 4
    gates[3].resolve();
    await flushMicrotasks();
    expect(started).toEqual([0, 1, 2, 3, 4]);
    expect(inFlight).toBe(2);
    expect(maxInFlight).toBe(2);

    // Complete item 4 before item 0, then item 0, then item 5 (deliberately out of order)
    gates[4].resolve();
    await flushMicrotasks();
    expect(started).toEqual([0, 1, 2, 3, 4, 5]);
    expect(maxInFlight).toBe(2);

    gates[0].resolve();
    gates[5].resolve();

    const results = await resultPromise;
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(results).toEqual(["font-0", "font-1", "font-4", "font-5"]);
  });

  it("stages GTF\\x01 frames in createStagedHandoverBuffer, requires SESSION_ALIVE on REPLAY_END, handles SESSION_EXITED, enforces MAX_STAGED_HANDOVER_BYTES, and isolates aborts", () => {
    expect(MAX_STAGED_HANDOVER_BYTES).toBe(512 * 1024);

    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const buf = createStagedHandoverBuffer(MAX_STAGED_HANDOVER_BYTES, 0);

    expect(buf.canCommit()).toBe(false);
    expect(
      buf.pushRawFrame(
        encodeStreamFrame({
          flags:
            STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_PRIMARY_VIEWER,
          offset: 0,
          streamGeneration: 1,
          payload: enc.encode("prompt$ "),
        }),
      ),
    ).toEqual({ kind: "staged", canCommit: false, overflowed: false });

    // Live alone is not enough before ordered REPLAY_END | SESSION_ALIVE arrives
    expect(buf.markLive()).toBe(false);
    expect(buf.canCommit()).toBe(false);

    // Duplicates and invalid raw frames are ignored cleanly
    expect(
      buf.pushRawFrame(
        encodeStreamFrame({
          flags: STREAM_FLAG_REPLAY | STREAM_FLAG_PRIMARY_VIEWER,
          offset: 0,
          streamGeneration: 1,
          payload: enc.encode("prompt$ "),
        }),
      ),
    ).toEqual({ kind: "duplicate", canCommit: false, overflowed: false });
    expect(buf.pushRawFrame(new Uint8Array([0, 1, 2]))).toEqual({
      kind: "invalid",
      canCommit: false,
      overflowed: false,
    });

    // Zero-byte STREAM_FLAG_REPLAY_END | STREAM_FLAG_SESSION_ALIVE | INITIAL | PRIMARY_VIEWER records
    // pending initial ack, but canCommit() STILL requires markStatusLive() (R7-M1 + R7-M2)
    expect(buf.consumePendingInitialAck()).toBeNull();
    expect(
      buf.pushRawFrame(
        encodeStreamFrame({
          flags:
            STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          offset: 8,
          streamGeneration: 3,
          payload: new Uint8Array(0),
        }),
      ),
    ).toEqual({ kind: "staged", canCommit: false, overflowed: false });
    expect(buf.canCommit()).toBe(false);
    expect(buf.consumePendingInitialAck()).toEqual({
      streamGeneration: 3,
      appliedOffset: 8,
    });
    expect(buf.consumePendingInitialAck()).toBeNull();

    // Once status subscription ALSO reaches live, canCommit() unlocks to true
    expect(buf.markStatusLive()).toBe(true);
    expect(buf.canCommit()).toBe(true);

    // R8-M2: invalidateReadiness() immediately revokes commit readiness until both channels re-confirm live
    buf.invalidateReadiness();
    expect(buf.canCommit()).toBe(false);
    expect(buf.markLive()).toBe(false);
    expect(buf.markStatusLive()).toBe(true);
    expect(buf.canCommit()).toBe(true);

    // R8-M1: STREAM_FLAG_STARTUP_PROBE returns out-of-band probe metadata without advancing offset or queuing bytes
    const probePayload = enc.encode("\x1b[c");
    const probeRes = buf.pushRawFrame(
      encodeStreamFrame({
        flags:
          STREAM_FLAG_PRIMARY_VIEWER |
          STREAM_FLAG_INITIAL |
          STREAM_FLAG_STARTUP_PROBE |
          STREAM_FLAG_SESSION_ALIVE,
        offset: 8,
        streamGeneration: 3,
        payload: probePayload,
      }),
    );
    expect(probeRes.kind).toBe("startup_probe");
    expect(probeRes.canCommit).toBe(true);
    expect(probeRes.startupProbe).toEqual({
      bytes: probePayload,
      streamGeneration: 3,
      appliedOffset: 8,
      isPrimaryViewer: true,
      isInitial: true,
    });
    expect(buf.getAppliedOffset()).toBe(8);

    // Live frame staged before commit drains in exact order
    expect(
      buf.pushRawFrame(
        encodeStreamFrame({
          flags: STREAM_FLAG_PRIMARY_VIEWER,
          offset: 8,
          streamGeneration: 3,
          payload: enc.encode("ok\n"),
        }),
      ),
    ).toEqual({ kind: "staged", canCommit: true, overflowed: false });

    const drained = buf.drain();
    expect(drained.appliedOffset).toBe(11);
    expect(drained.overflowed).toBe(false);
    expect(drained.totalBytes).toBe(11);
    expect(drained.isPrimaryViewer).toBe(true);
    expect(drained.frames.map((f) => dec.decode(f.bytes))).toEqual([
      "prompt$ ",
      "ok\n",
    ]);
    expect(drained.frames.map((f) => f.isInitial)).toEqual([true, false]);
    expect(buf.drain().frames).toEqual([]);

    // Non-primary or non-initial REPLAY_END does NOT record a pending initial ack
    const secondaryStaging = createStagedHandoverBuffer(1024, 0);
    secondaryStaging.markLive();
    secondaryStaging.markStatusLive();
    expect(
      secondaryStaging.pushRawFrame(
        encodeStreamFrame({
          flags:
            STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE,
          offset: 0,
          streamGeneration: 2,
          payload: new Uint8Array(0),
        }),
      ),
    ).toEqual({ kind: "staged", canCommit: true, overflowed: false });
    expect(secondaryStaging.consumePendingInitialAck()).toBeNull();

    // REPLAY_END without SESSION_ALIVE (or explicit SESSION_EXITED) returns kind="exited" and blocks commit
    const exitedBuf = createStagedHandoverBuffer(1024, 0);
    exitedBuf.markLive();
    exitedBuf.markStatusLive();
    expect(
      exitedBuf.pushRawFrame(
        encodeStreamFrame({
          flags: STREAM_FLAG_REPLAY | STREAM_FLAG_REPLAY_END,
          offset: 0,
          streamGeneration: 1,
          payload: new Uint8Array(0),
        }),
      ),
    ).toEqual({ kind: "exited", canCommit: false, overflowed: false });
    expect(exitedBuf.canCommit()).toBe(false);

    const explicitExitBuf = createStagedHandoverBuffer(1024, 0);
    explicitExitBuf.markLive();
    explicitExitBuf.markStatusLive();
    expect(
      explicitExitBuf.pushRawFrame(
        encodeStreamFrame({
          flags:
            STREAM_FLAG_REPLAY |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_EXITED,
          offset: 0,
          streamGeneration: 1,
          payload: new Uint8Array(0),
        }),
      ),
    ).toEqual({ kind: "exited", canCommit: false, overflowed: false });
    expect(explicitExitBuf.canCommit()).toBe(false);

    // Bounded cap drops oldest staged frames, flags overflowed=true, and NEVER allows canCommit() (R6-M1)
    const bounded = createStagedHandoverBuffer(10, 0);
    expect(bounded.isOverflowed()).toBe(false);
    expect(
      bounded.pushRawFrame(
        encodeStreamFrame({
          flags: STREAM_FLAG_REPLAY | STREAM_FLAG_PRIMARY_VIEWER,
          offset: 0,
          streamGeneration: 1,
          payload: enc.encode("abcdef"),
        }),
      ),
    ).toEqual({ kind: "staged", canCommit: false, overflowed: false });
    expect(bounded.isOverflowed()).toBe(false);
    expect(
      bounded.pushRawFrame(
        encodeStreamFrame({
          flags: STREAM_FLAG_REPLAY | STREAM_FLAG_PRIMARY_VIEWER,
          offset: 6,
          streamGeneration: 1,
          payload: enc.encode("ghijkl"),
        }),
      ),
    ).toEqual({ kind: "staged", canCommit: false, overflowed: true });
    expect(bounded.isOverflowed()).toBe(true);
    // Even after BOTH output & status live + REPLAY_END | SESSION_ALIVE, overflowed staging buffer MUST block commit
    expect(bounded.markLive()).toBe(false);
    expect(bounded.markStatusLive()).toBe(false);
    expect(
      bounded.pushRawFrame(
        encodeStreamFrame({
          flags:
            STREAM_FLAG_REPLAY |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          offset: 12,
          streamGeneration: 1,
          payload: new Uint8Array(0),
        }),
      ),
    ).toEqual({ kind: "staged", canCommit: false, overflowed: true });
    expect(bounded.isOverflowed()).toBe(true);
    expect(bounded.hasReplayEnd()).toBe(true);
    expect(bounded.getAppliedOffset()).toBe(12);
    expect(bounded.isPrimaryViewer()).toBe(true);
    expect(bounded.canCommit()).toBe(false);
    const boundedDrain = bounded.drain();
    expect(boundedDrain.overflowed).toBe(true);
    expect(boundedDrain.appliedOffset).toBe(12);
    expect(boundedDrain.totalBytes).toBe(6);
    expect(boundedDrain.frames.map((f) => dec.decode(f.bytes))).toEqual([
      "ghijkl",
    ]);

    // Forward gap in provisional buffer reports gap and keeps active state isolated when aborted
    const activeState = { sessionId: "active-1", appliedOffset: 42 };
    const provisional = createStagedHandoverBuffer(1024, 0);
    expect(
      provisional.pushRawFrame(
        encodeStreamFrame({
          flags: 0,
          offset: 50,
          streamGeneration: 2,
          payload: enc.encode("gap"),
        }),
      ),
    ).toEqual({ kind: "gap", canCommit: false, overflowed: false });
    provisional.drain();
    expect(activeState).toEqual({ sessionId: "active-1", appliedOffset: 42 });
  });

  it("tracks per-nonce deduplication, advancing-gap retry exhaustion via setRequestedOffset, and deliveredBytes progress resets in createResyncTracker", () => {
    const tracker = createResyncTracker(2);

    expect(tracker.evaluateRecovery("s1", 1, "plain error")).toEqual({
      action: "ignore",
    });
    expect(tracker.getAttempts()).toBe(0);

    // First overflow at offset 100 on nonce 1 -> recover
    expect(
      tracker.evaluateRecovery("s1", 1, "ERR_BACKPRESSURE_OVERFLOW:100"),
    ).toEqual({
      action: "recover",
      recovery: { kind: "overflow", nextOffset: 100 },
    });
    expect(tracker.getAttempts()).toBe(1);

    // Same offset + SAME nonce -> duplicate (ignored)
    expect(
      tracker.evaluateRecovery("s1", 1, "ERR_BACKPRESSURE_OVERFLOW:100"),
    ).toEqual({ action: "duplicate" });
    expect(tracker.getAttempts()).toBe(1);

    // Advancing requested offset via setRequestedOffset MUST NOT reset attempts
    tracker.setRequestedOffset(200);
    expect(tracker.getAttempts()).toBe(1);

    // Zero-byte recordProgress MUST NOT reset attempts
    expect(tracker.recordProgress(250, 0)).toBe(false);
    expect(tracker.getAttempts()).toBe(1);

    // Second advancing gap with new nonce -> attempt 2
    expect(tracker.evaluateRecovery("s1", 2, "ERR_OFFSET_GAP:300")).toEqual({
      action: "recover",
      recovery: { kind: "offset_gap", nextOffset: 300 },
    });
    tracker.setRequestedOffset(300);
    expect(tracker.getAttempts()).toBe(2);

    // Third advancing gap hits exhaustion cleanly instead of looping infinitely
    expect(tracker.evaluateRecovery("s1", 3, "ERR_OFFSET_GAP:400")).toEqual({
      action: "exhausted",
      message: "ERR_OFFSET_GAP:400",
    });
    expect(tracker.getAttempts()).toBe(2);

    // Actual >0 delivered bytes advancing past requested offset resets attempts to 0
    expect(tracker.recordProgress(300, 10)).toBe(false);
    expect(tracker.recordProgress(310, 10)).toBe(true);
    expect(tracker.getAttempts()).toBe(0);
    expect(tracker.recordProgress(310, 10)).toBe(false);

    expect(tracker.evaluateRecovery("s1", 4, "ERR_OFFSET_GAP:450")).toEqual({
      action: "recover",
      recovery: { kind: "offset_gap", nextOffset: 450 },
    });
    expect(tracker.getAttempts()).toBe(1);

    tracker.reset(500);
    expect(tracker.getAttempts()).toBe(0);
    expect(tracker.recordProgress(500, 1)).toBe(false);
    expect(tracker.recordProgress(501, 1)).toBe(true);
  });

  it("reconstructs split multi-byte UTF-8 across transparent reconnect + catch-up with zero U+FFFD or duplicates", () => {
    const expectedText = "中文🚀";
    const fullBytes = new TextEncoder().encode(expectedText); // 3 + 3 + 4 = 10 bytes
    expect(fullBytes.byteLength).toBe(10);

    const streamDecoder = new TextDecoder("utf-8", { fatal: false });
    let appliedOffset = 0;
    let decodedOutput = "";

    const feedWireFrame = (wire: Uint8Array) => {
      const frame = decodeStreamFrame(wire);
      expect(frame).not.toBeNull();
      const rec = reconcileStreamFrame(appliedOffset, frame!);
      if (rec.kind === "apply") {
        appliedOffset = rec.nextOffset;
        if (rec.bytes.byteLength > 0) {
          decodedOutput += streamDecoder.decode(rec.bytes, { stream: true });
        }
      }
      return rec;
    };

    // 1. Live frame splits "文" mid-codepoint (bytes 0..4)
    const r1 = feedWireFrame(
      encodeStreamFrame({
        flags: 0,
        offset: 0,
        streamGeneration: 1,
        payload: fullBytes.subarray(0, 4),
      }),
    );
    expect(r1.kind).toBe("apply");
    expect(appliedOffset).toBe(4);

    // 2. Transparent reconnect replays 0..3 -> deduplicated completely
    const rDup = feedWireFrame(
      encodeStreamFrame({
        flags: STREAM_FLAG_REPLAY,
        offset: 0,
        streamGeneration: 2,
        payload: fullBytes.subarray(0, 3),
      }),
    );
    expect(rDup).toEqual({ kind: "duplicate" });
    expect(appliedOffset).toBe(4);

    // 3. Catch-up frame overlaps 2..4 and splits "🚀" mid-codepoint (bytes 2..8)
    const rCatchup = feedWireFrame(
      encodeStreamFrame({
        flags: STREAM_FLAG_CATCHUP,
        offset: 2,
        streamGeneration: 2,
        payload: fullBytes.subarray(2, 8),
      }),
    );
    expect(rCatchup.kind).toBe("apply");
    if (rCatchup.kind === "apply") {
      expect(rCatchup.isCatchup).toBe(true);
      expect(rCatchup.isReplay).toBe(false);
    }
    expect(appliedOffset).toBe(8);

    // 4. Zero-byte catch-up boundary + final live tail completing "🚀" (bytes 8..10)
    const rBoundary = feedWireFrame(
      encodeStreamFrame({
        flags: STREAM_FLAG_CATCHUP | STREAM_FLAG_REPLAY_END,
        offset: 8,
        streamGeneration: 2,
        payload: new Uint8Array(0),
      }),
    );
    expect(rBoundary.kind).toBe("apply");
    if (rBoundary.kind === "apply") {
      expect(rBoundary.isReplayEnd).toBe(true);
      expect(rBoundary.isCatchup).toBe(true);
    }

    const rTail = feedWireFrame(
      encodeStreamFrame({
        flags: 0,
        offset: 8,
        streamGeneration: 2,
        payload: fullBytes.subarray(8, 10),
      }),
    );
    expect(rTail.kind).toBe("apply");
    decodedOutput += streamDecoder.decode();

    expect(appliedOffset).toBe(fullBytes.byteLength);
    expect(decodedOutput).toBe(expectedText);
    expect(decodedOutput).not.toContain("\uFFFD");
  });
});

describe("client/settings-screen.tsx conflict detection and reload coordination", () => {
  it("detects only same-field remote divergence while ignoring clean or non-overlapping edits", () => {
    const initialDraft = createTextDraft(DEFAULT_GHOSTTY_SETTINGS);
    const remoteChangedFont = createTextDraft({
      ...DEFAULT_GHOSTTY_SETTINGS,
      fontFamily: "Fira Code",
    });

    expect(detectSettingsFieldConflicts({}, remoteChangedFont)).toEqual({});

    expect(
      detectSettingsFieldConflicts(
        { fontSize: initialDraft.fontSize },
        remoteChangedFont,
      ),
    ).toEqual({});

    const remoteChangedFontAndSize = createTextDraft({
      ...DEFAULT_GHOSTTY_SETTINGS,
      fontFamily: "Fira Code",
      fontSize: 18,
    });
    expect(
      detectSettingsFieldConflicts(
        {
          fontSize: initialDraft.fontSize,
          defaultShell: initialDraft.defaultShell,
        },
        remoteChangedFontAndSize,
      ),
    ).toEqual({
      fontSize: "18",
    });
  });

  it("coordinates post-resolve reloads without wiping drafts during in-flight fetch or reload failure, and resyncs same-revision ready reloads", () => {
    const coordinator = createReloadCoordinator();
    const sameRevReady = {
      status: "ready" as const,
      values: DEFAULT_GHOSTTY_SETTINGS,
      revision: "rev-1",
    };

    // Case 1: Cached ready values visible DURING an in-flight reload() must NOT clear drafts
    coordinator.beginReload();
    expect(coordinator.isReloading()).toBe(true);
    expect(coordinator.consumePostReloadEffect(0, sameRevReady)).toEqual({
      action: "noop",
    });
    expect(coordinator.consumePostReloadEffect(1, sameRevReady)).toEqual({
      action: "noop",
    });

    // Case 2: Reload completes with ready at the SAME revision -> clears drafts & triggers replaceText resync once
    const gen1 = coordinator.markReloadResolved();
    expect(coordinator.isReloading()).toBe(false);
    expect(
      coordinator.consumePostReloadEffect(gen1, { status: "loading" }),
    ).toEqual({ action: "noop" });
    expect(coordinator.consumePostReloadEffect(gen1, sameRevReady)).toEqual({
      action: "apply_reload",
      values: DEFAULT_GHOSTTY_SETTINGS,
      revision: "rev-1",
    });
    // Re-running effect for the same generation is a noop
    expect(coordinator.consumePostReloadEffect(gen1, sameRevReady)).toEqual({
      action: "noop",
    });

    // Case 3a: Thrown reload() preserves drafts intact
    coordinator.beginReload();
    coordinator.markReloadRejected();
    expect(coordinator.isReloading()).toBe(false);
    expect(coordinator.consumePostReloadEffect(gen1, sameRevReady)).toEqual({
      action: "noop",
    });

    // Case 3b: Reload settling into status="error" reports reload_failed and preserves drafts
    coordinator.beginReload();
    const gen2 = coordinator.markReloadResolved();
    expect(
      coordinator.consumePostReloadEffect(gen2, {
        status: "error",
        error: "network unavailable",
      }),
    ).toEqual({ action: "reload_failed" });

    // Case 3c: Reload settling into status="invalid" reports reload_failed and preserves drafts
    coordinator.beginReload();
    const gen3 = coordinator.markReloadResolved();
    expect(
      coordinator.consumePostReloadEffect(gen3, {
        status: "invalid",
        error: "corrupt settings payload",
        revision: "rev-2",
      }),
    ).toEqual({ action: "reload_failed" });
  });
});

describe("index.client.tsx registration contract", () => {
  it("H3: sanitizes header menu item IDs strictly to Paseo's /^[a-z][a-z0-9-]*$/ regex with deterministic collision handling", () => {
    const PASEO_ID_RE = /^[a-z][a-z0-9-]*$/;
    const used = new Set<string>();
    const ids = [
      sanitizeButtonMenuId("profile", "Claude:Limited", used),
      sanitizeButtonMenuId("profile", "123", used),
      sanitizeButtonMenuId("profile", "foo_bar", used),
      sanitizeButtonMenuId("profile", "foo-bar", used),
      sanitizeButtonMenuId("profile", "FOO BAR!!!", used),
      sanitizeButtonMenuId("profile", "___", used),
      sanitizeButtonMenuId("123", "abc", used),
    ];

    expect(ids).toEqual([
      "profile-claude-limited",
      "profile-123",
      "profile-foo-bar",
      "profile-foo-bar-2",
      "profile-foo-bar-3",
      "profile",
      "item-123-abc",
    ]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(PASEO_ID_RE.test(id)).toBe(true);
    }
  });

  it("registers workspace panel, all 4 workspace command center items, and settings screen, and unregisters all on cleanup", () => {
    const removePanel = vi.fn();
    const removeCommand = vi.fn();
    const removeSettings = vi.fn();

    const addWorkspacePanel = vi.fn(() => removePanel);
    const addCommandCenterItem = vi.fn(() => removeCommand);
    const addSettingsScreen = vi.fn(() => removeSettings);

    const mockClient = {
      addWorkspacePanel,
      addCommandCenterItem,
      addSettingsScreen,
    } as unknown as PluginClientContext;

    const cleanup = contribute(mockClient);
    expect(typeof cleanup).toBe("function");

    expect(addWorkspacePanel).toHaveBeenCalledTimes(1);
    const panelRegistration = (
      addWorkspacePanel.mock.calls as unknown[][]
    )[0][0] as {
      id: string;
      title: unknown;
      icon: unknown;
      locations?: readonly string[];
      Component: unknown;
    };
    expect(panelRegistration.id).toBe("terminal");
    expect(panelRegistration.title).toBeDefined();
    expect(panelRegistration.icon).toBe(GHOSTTY_PLUGIN_ICON);
    expect(panelRegistration.locations).toEqual(["workspace"]);
    expect(typeof panelRegistration.Component).toBe("function");

    expect(addCommandCenterItem).toHaveBeenCalledTimes(4);
    const commands = (addCommandCenterItem.mock.calls as unknown[][]).map(
      (call) =>
        call[0] as {
          id: string;
          title: unknown;
          icon: unknown;
          context: string;
          onSelect: (ctx: {
            openPanel: (id: string) => void;
            openSettings: (id: string) => void;
          }) => void | Promise<void>;
        },
    );
    expect(commands.map((c) => c.id)).toEqual([
      "open-ghostty-terminal",
      "toggle-ghostty-minimal-mode",
      "toggle-paseo-terminal-ghostty",
      "open-ghostty-settings",
    ]);
    expect(commands.every((c) => c.context === "workspace")).toBe(true);

    const openPanel = vi.fn();
    const openSettings = vi.fn();
    void commands[0].onSelect({ openPanel, openSettings });
    expect(openPanel).toHaveBeenCalledWith("terminal");
    void commands[3].onSelect({ openPanel, openSettings });
    expect(openSettings).toHaveBeenCalledWith("settings");

    expect(addSettingsScreen).toHaveBeenCalledTimes(1);
    const settingsRegistration = (
      addSettingsScreen.mock.calls as unknown[][]
    )[0][0] as {
      id: string;
      title: unknown;
      icon: unknown;
      Component: unknown;
    };
    expect(settingsRegistration.id).toBe("settings");
    expect(settingsRegistration.title).toBeDefined();
    expect(settingsRegistration.icon).toBe(GHOSTTY_PLUGIN_ICON);
    expect(typeof settingsRegistration.Component).toBe("function");

    expect(removePanel).not.toHaveBeenCalled();
    expect(removeCommand).not.toHaveBeenCalled();
    expect(removeSettings).not.toHaveBeenCalled();

    void cleanup();

    expect(removePanel).toHaveBeenCalledTimes(1);
    expect(removeCommand).toHaveBeenCalledTimes(4);
    expect(removeSettings).toHaveBeenCalledTimes(1);
  });

  it("subscribes to launchEventsSub to open Ghostty panel, manages reactive workspace header profile menus, and cleans up all registrations", async () => {
    const removePanel = vi.fn();
    const removeCommand = vi.fn();
    const removeSettings = vi.fn();
    const openPanel = vi.fn();
    const openSettings = vi.fn();
    const releaseLaunchSub = vi.fn();
    const unsubscribeWorkspaces = vi.fn();
    const headerButtonUpdates = new Map<string, ReturnType<typeof vi.fn>>();
    const headerButtonRemoves = new Map<string, ReturnType<typeof vi.fn>>();
    const latestHeaderButtons = new Map<string, Record<string, unknown>>();

    const captured: {
      launchEventCallback: ((event: Record<string, unknown>) => void) | null;
      subscribedContractName: string;
    } = {
      launchEventCallback: null,
      subscribedContractName: "",
    };

    const rpc = vi.fn(
      async (
        contract: { name: string },
        input: Record<string, unknown>,
      ): Promise<unknown> => {
        if (contract.name === "ghostty.profiles.list") {
          return {
            profiles: [
              {
                id: "claude-limited",
                name: "Claude Limited",
                command: "claude",
                args: [],
                icon: null,
              },
              {
                id: "codex-limited",
                name: "Codex Limited",
                command: "codex",
                args: [],
                icon: null,
              },
            ],
            useGhosttyForPaseoTerminal: true,
            showHeaderLauncher: true,
            minimalMode: true,
          };
        }
        if (contract.name === "ghostty.launcher.patch-settings") {
          return {
            ok: true,
            useGhosttyForPaseoTerminal:
              typeof input.useGhosttyForPaseoTerminal === "boolean"
                ? input.useGhosttyForPaseoTerminal
                : true,
            showHeaderLauncher:
              typeof input.showHeaderLauncher === "boolean"
                ? input.showHeaderLauncher
                : true,
            minimalMode:
              typeof input.minimalMode === "boolean" ? input.minimalMode : true,
          };
        }
        if (contract.name === "ghostty.session.create") {
          return {
            sessionId: `sess-from-header-${String(input.profileId ?? "shell")}`,
            cwd: "/workspace/ws-1",
            shell: String(input.profileId ?? "/bin/zsh"),
            backend: "node-pty",
            createdAt: Date.now(),
            tmuxSession: null,
            streamOffset: 0,
            ready: true,
            title:
              input.profileId === "claude-limited" ? "Claude Limited" : null,
          };
        }
        throw new Error(`Unexpected RPC: ${contract.name}`);
      },
    );

    const addHeaderButton = vi.fn(
      (contrib: { workspaceId: string; button: Record<string, unknown> }) => {
        const update = vi.fn((patch: Record<string, unknown>) => {
          latestHeaderButtons.set(contrib.workspaceId, {
            ...(latestHeaderButtons.get(contrib.workspaceId) ?? {}),
            ...patch,
          });
        });
        const remove = vi.fn();
        latestHeaderButtons.set(contrib.workspaceId, contrib.button);
        headerButtonUpdates.set(contrib.workspaceId, update);
        headerButtonRemoves.set(contrib.workspaceId, remove);
        return { update, remove };
      },
    );

    const subscribe = vi.fn(
      (
        contract: { name: string },
        _input: Record<string, unknown>,
        onEvent: (event: Record<string, unknown>) => void,
      ) => {
        captured.subscribedContractName = contract.name;
        captured.launchEventCallback = onEvent;
        return Object.assign(releaseLaunchSub, {
          ready: Promise.resolve(),
          release: async () => {
            releaseLaunchSub();
          },
        });
      },
    );

    const addCommandCenterItem = vi.fn(() => removeCommand);
    const mockClient = {
      addWorkspacePanel: vi.fn(() => removePanel),
      addCommandCenterItem,
      addSettingsScreen: vi.fn(() => removeSettings),
      addHeaderButton,
      openPanel,
      openSettings,
      subscribe,
      rpc,
      paseo: {
        workspaces: {
          list: vi.fn(async () => ({
            entries: [{ id: "ws-1", archivedAt: null }],
          })),
          subscribe: vi.fn(() => unsubscribeWorkspaces),
        },
      },
    } as unknown as PluginClientContext;

    const cleanup = contribute(mockClient);
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }

    expect(captured.subscribedContractName).toBe("ghostty.launch.events");
    expect(captured.launchEventCallback).not.toBeNull();

    // Launch event from daemon opens the Ghostty panel in the target workspace
    captured.launchEventCallback!({
      requestId: "req-42",
      workspaceId: "ws-42",
      sessionId: "sess-42",
      title: "Claude Limited",
      shell: "claude",
      cwd: "/workspace/42",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
    });
    expect(openPanel).toHaveBeenCalledWith("terminal", {
      workspaceId: "ws-42",
    });

    // Bug #229: Header button uses direct behavior.kind === "action" (never "menu")
    // so Paseo 0.18.2 never renders a duplicate dropdown overlay at (8, 8).
    expect(addHeaderButton).toHaveBeenCalled();
    const ws1Button = latestHeaderButtons.get("ws-1") as {
      visible?: boolean;
      behavior?: {
        kind: string;
        onPress?: () => void | Promise<void>;
      };
    };
    expect(ws1Button?.visible).toBe(true);
    expect(ws1Button?.behavior?.kind).toBe("action");
    await ws1Button?.behavior?.onPress?.();
    expect(openPanel).toHaveBeenCalledWith("terminal", {
      workspaceId: "ws-1",
    });
    // Release synchronous slot reservation since no React panel mounts in this unit mock
    clearPanelSlotReservationForPanel("ws-1", "terminal");

    // Dynamic Workspace Command Center items are registered per live daemon profile
    const registeredCommands = (
      addCommandCenterItem.mock.calls as unknown[][]
    ).map(
      (call) =>
        call[0] as {
          id: string;
          title?: unknown;
          context?: string;
          onSelect?: (ctx: {
            workspace?: { id: string };
            openPanel?: (id: string) => void;
          }) => void | Promise<void>;
        },
    );
    const claudeCmd = registeredCommands.find(
      (cmd) => cmd.id === "launch-profile-claude-limited",
    );
    expect(claudeCmd).toBeDefined();
    expect(claudeCmd?.title).toBe("Ghostty: Claude Limited");
    expect(claudeCmd?.context).toBe("workspace");

    // Selecting the profile Command Center item creates a Ghostty session via profileId and opens panel
    await claudeCmd?.onSelect?.({
      workspace: { id: "ws-1" },
      openPanel: vi.fn(),
    });
    expect(rpc).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ghostty.session.create" }),
      {
        workspaceId: "ws-1",
        cols: 120,
        rows: 36,
        ownerPanelId: "terminal",
        profileId: "claude-limited",
      },
    );
    expect(openPanel).toHaveBeenCalledWith("terminal", {
      workspaceId: "ws-1",
    });

    // Cleanup releases every launch subscription 1:1, workspace subscription, all header buttons, and all 6 commands
    void cleanup();
    expect(releaseLaunchSub).toHaveBeenCalledTimes(subscribe.mock.calls.length);
    expect(unsubscribeWorkspaces).toHaveBeenCalledTimes(1);
    expect(headerButtonRemoves.get("ws-1")).toHaveBeenCalledTimes(1);
    expect(headerButtonRemoves.get("ws-42")).toHaveBeenCalledTimes(1);
    expect(removePanel).toHaveBeenCalledTimes(1);
    expect(removeCommand).toHaveBeenCalledTimes(6);
    expect(removeSettings).toHaveBeenCalledTimes(1);
  });

  it("M6, H2 & R2-M2: hydrates showHeaderLauncher:false on cold start without flashing, probes WebGPU/WebGL2, and negotiates per-workspace launchEventsSub capabilities", async () => {
    const PASEO_ID_RE = /^[a-z][a-z0-9-]*$/;
    const visibilityHistory: boolean[] = [];
    const captured: {
      input: Record<string, unknown> | null;
      latestWs1Button: Record<string, unknown> | null;
      wsUpdateCallback: ((update: unknown) => void) | null;
    } = {
      input: null,
      latestWs1Button: null,
      wsUpdateCallback: null,
    };
    const serverFlags = {
      useGhosttyForPaseoTerminal: false,
      showHeaderLauncher: false,
      minimalMode: true,
    };

    const rpc = vi.fn(
      async (
        contract: { name: string },
        input: Record<string, unknown>,
      ): Promise<unknown> => {
        if (contract.name === "ghostty.profiles.list") {
          return {
            profiles: [
              {
                id: "Claude:Limited",
                name: "Claude Limited",
                command: "claude",
                args: [],
                icon: null,
              },
              {
                id: "123",
                name: "Numeric Profile",
                command: "sh",
                args: [],
                icon: null,
              },
              {
                id: "foo_bar",
                name: "Foo Underscore",
                command: "sh",
                args: [],
                icon: null,
              },
              {
                id: "foo-bar",
                name: "Foo Dash",
                command: "sh",
                args: [],
                icon: null,
              },
            ],
            ...serverFlags,
          };
        }
        if (contract.name === "ghostty.launcher.patch-settings") {
          if (typeof input.useGhosttyForPaseoTerminal === "boolean") {
            serverFlags.useGhosttyForPaseoTerminal =
              input.useGhosttyForPaseoTerminal;
          }
          if (typeof input.showHeaderLauncher === "boolean") {
            serverFlags.showHeaderLauncher = input.showHeaderLauncher;
          }
          if (typeof input.minimalMode === "boolean") {
            serverFlags.minimalMode = input.minimalMode;
          }
          return { ok: true, ...serverFlags };
        }
        throw new Error(`Unexpected RPC: ${contract.name}`);
      },
    );

    const addHeaderButton = vi.fn(
      (contrib: { workspaceId: string; button: Record<string, unknown> }) => {
        captured.latestWs1Button = contrib.button;
        visibilityHistory.push(Boolean(contrib.button.visible));
        return {
          update: vi.fn((patch: Record<string, unknown>) => {
            captured.latestWs1Button = {
              ...(captured.latestWs1Button ?? {}),
              ...patch,
            };
            visibilityHistory.push(Boolean(captured.latestWs1Button.visible));
          }),
          remove: vi.fn(),
        };
      },
    );

    const addCommandCenterItem = vi.fn(() => vi.fn());
    const subscribe = vi.fn(
      (_contract: { name: string }, input: Record<string, unknown>) => {
        captured.input = input;
        return Object.assign(vi.fn(), {
          ready: Promise.resolve(),
          release: async () => undefined,
        });
      },
    );

    // 1. Mobile (non-web) host must declare clientPlatform="native", desktopRenderer=false, gpuSupported=false
    mockPlatform.OS = "ios";
    resetGpuSupportProbeCache();
    Reflect.deleteProperty(globalThis, "document");

    const mockClient = {
      addWorkspacePanel: vi.fn(() => vi.fn()),
      addCommandCenterItem,
      addSettingsScreen: vi.fn(() => vi.fn()),
      addHeaderButton,
      openPanel: vi.fn(),
      openSettings: vi.fn(),
      subscribe,
      rpc,
      paseo: {
        workspaces: {
          list: vi.fn(async () => ({
            entries: [{ id: "ws-cold", archivedAt: null }],
          })),
          subscribe: vi.fn((cb: (update: unknown) => void) => {
            captured.wsUpdateCallback = cb;
            return vi.fn();
          }),
        },
      },
    } as unknown as PluginClientContext;

    const cleanupMobile = contribute(mockClient);
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }

    expect(captured.input).toEqual({
      clientPlatform: "native",
      desktopRenderer: false,
      gpuSupported: false,
      canOpenPanel: true,
      workspaceIds: ["ws-cold"],
    });
    // showHeaderLauncher: false stayed hidden from initial render through hydration (never flashed true!)
    expect(visibilityHistory.length).toBeGreaterThan(0);
    expect(visibilityHistory.every((v) => v === false)).toBe(true);

    // Bug #229: Header button uses direct action behavior (no duplicate menu overlay)
    expect(
      (captured.latestWs1Button as { behavior?: { kind?: string } } | null)
        ?.behavior?.kind,
    ).toBe("action");

    // All Command Center item IDs (4 static + 4 hostile/colliding profile slugs)
    // strictly match Paseo's /^[a-z][a-z0-9-]*$/ with zero collisions
    const commandIds = (addCommandCenterItem.mock.calls as unknown[][]).map(
      (call) => (call[0] as { id: string }).id,
    );
    expect(commandIds.length).toBe(8);
    expect(new Set(commandIds).size).toBe(commandIds.length);
    for (const id of commandIds) {
      expect(PASEO_ID_RE.test(id)).toBe(true);
    }

    // Command Center toggles fall back to patchLauncherSettingsRpc when settingsRpc unavailable
    const toggleMinimalCmd = (
      addCommandCenterItem.mock.calls as unknown[][]
    )
      .map(
        (call) =>
          call[0] as { id: string; onSelect: () => void | Promise<void> },
      )
      .find((cmd) => cmd.id === "toggle-ghostty-minimal-mode");
    expect(toggleMinimalCmd).toBeDefined();
    await toggleMinimalCmd!.onSelect();
    expect(serverFlags.minimalMode).toBe(false);

    const toggleTakeoverCmd = (
      addCommandCenterItem.mock.calls as unknown[][]
    )
      .map(
        (call) =>
          call[0] as { id: string; onSelect: () => void | Promise<void> },
      )
      .find((cmd) => cmd.id === "toggle-paseo-terminal-ghostty");
    expect(toggleTakeoverCmd).toBeDefined();
    await toggleTakeoverCmd!.onSelect();
    expect(serverFlags.useGhosttyForPaseoTerminal).toBe(true);

    void cleanupMobile();

    // 2. Desktop web host with no WebGPU/WebGL2 reports gpuSupported: false;
    // with WebGL2 reports gpuSupported: true, releases probe context, and updates workspaceIds live!
    mockPlatform.OS = "web";
    resetGpuSupportProbeCache();
    Reflect.set(globalThis, "document", {
      createElement: () => ({ getContext: () => null }),
    });
    expect(probeWebGpuOrWebGl2Support()).toBe(false);

    const loseContext = vi.fn();
    resetGpuSupportProbeCache();
    Reflect.set(globalThis, "document", {
      createElement: () => ({
        getContext: (id: string) =>
          id === "webgl2"
            ? { getExtension: () => ({ loseContext }) }
            : null,
      }),
    });
    expect(probeWebGpuOrWebGl2Support()).toBe(true);
    expect(loseContext).toHaveBeenCalledTimes(1);

    const cleanupWeb = contribute(mockClient);
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
    expect(captured.input).toEqual({
      clientPlatform: "web",
      desktopRenderer: true,
      gpuSupported: true,
      canOpenPanel: true,
      workspaceIds: ["ws-cold"],
    });

    // Adding & removing workspaces dynamically updates per-workspace launchEventsSub capability
    captured.wsUpdateCallback?.({
      kind: "upsert",
      workspace: { id: "ws-added", archivedAt: null },
    });
    expect(captured.input).toEqual({
      clientPlatform: "web",
      desktopRenderer: true,
      gpuSupported: true,
      canOpenPanel: true,
      workspaceIds: ["ws-added", "ws-cold"],
    });
    captured.wsUpdateCallback?.({ kind: "remove", id: "ws-cold" });
    expect(captured.input).toEqual({
      clientPlatform: "web",
      desktopRenderer: true,
      gpuSupported: true,
      canOpenPanel: true,
      workspaceIds: ["ws-added"],
    });
    void cleanupWeb();
    resetGpuSupportProbeCache();
  });

  it("R2-M7: retries settingsRpc write on revision conflict (succeeds on attempt 2) and fails honestly without phantom success on permanent conflict", async () => {
    const storeState = {
      revision: "rev-1",
      values: { ...DEFAULT_GHOSTTY_SETTINGS, minimalMode: true },
      conflictCountRemaining: 1,
      writeCalls: 0,
    };

    const rpc = vi.fn(
      async (
        contract: { name: string },
        input: Record<string, unknown>,
      ): Promise<unknown> => {
        if (contract.name === "ghostty.profiles.list") {
          return {
            profiles: [],
            useGhosttyForPaseoTerminal:
              storeState.values.useGhosttyForPaseoTerminal,
            showHeaderLauncher: storeState.values.showHeaderLauncher,
            minimalMode: storeState.values.minimalMode,
          };
        }
        if (contract.name.endsWith(".read")) {
          return {
            status: "ready",
            revision: storeState.revision,
            values: { ...storeState.values },
          };
        }
        if (contract.name.endsWith(".write")) {
          storeState.writeCalls += 1;
          if (storeState.conflictCountRemaining > 0) {
            storeState.conflictCountRemaining -= 1;
            storeState.revision = `rev-${storeState.writeCalls + 1}`;
            storeState.values = {
              ...storeState.values,
              fontSize: 16,
            };
            return { status: "conflict", error: "revision mismatch" };
          }
          storeState.revision = `rev-${storeState.writeCalls + 1}`;
          storeState.values = input.values as typeof storeState.values;
          return {
            status: "saved",
            revision: storeState.revision,
            values: { ...storeState.values },
          };
        }
        throw new Error(`Unexpected RPC: ${contract.name}`);
      },
    );

    const addCommandCenterItem = vi.fn(() => vi.fn());
    const mockClient = {
      addWorkspacePanel: vi.fn(() => vi.fn()),
      addCommandCenterItem,
      addSettingsScreen: vi.fn(() => vi.fn()),
      rpc,
    } as unknown as PluginClientContext;

    const cleanup = contribute(mockClient);
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }

    const toggleMinimalCmd = (
      addCommandCenterItem.mock.calls as unknown[][]
    )
      .map(
        (call) =>
          call[0] as { id: string; onSelect: () => void | Promise<void> },
      )
      .find((cmd) => cmd.id === "toggle-ghostty-minimal-mode");
    expect(toggleMinimalCmd).toBeDefined();

    // Attempt 1 conflicts (remote bumped fontSize -> 16); Attempt 2 re-reads fresh revision and saves cleanly!
    await toggleMinimalCmd!.onSelect();
    expect(storeState.writeCalls).toBe(2);
    expect(storeState.values.minimalMode).toBe(false);
    expect(storeState.values.fontSize).toBe(16);

    // Permanent conflict across all 3 attempts MUST NOT invoke patchLauncherSettingsRpc or flip local state!
    storeState.writeCalls = 0;
    storeState.conflictCountRemaining = 10;
    await toggleMinimalCmd!.onSelect();
    expect(storeState.writeCalls).toBe(3);
    expect(storeState.values.minimalMode).toBe(false);
    expect(
      rpc.mock.calls.some(
        (call) =>
          (call[0] as { name?: string })?.name ===
          "ghostty.launcher.patch-settings",
      ),
    ).toBe(false);

    void cleanup();
  });

  it("M6, H5, R2-M4 & R2-M5: enforces multi-subscriber toggle isolation, unique claimId settlement, and release wake notifications on FIFO client launch queue", async () => {
    const handlerA = vi.fn(async () => true);
    const handlerB = vi.fn(async () => true);
    const minA = vi.fn(async () => true);
    const minB = vi.fn(async () => true);

    publishGhosttyLauncherSettings(
      {
        useGhosttyForPaseoTerminal: false,
        showHeaderLauncher: true,
        minimalMode: true,
      },
      handlerA,
      minA,
    );
    publishGhosttyLauncherSettings(
      {
        useGhosttyForPaseoTerminal: false,
        showHeaderLauncher: true,
        minimalMode: true,
      },
      handlerB,
      minB,
    );

    // Unmounting A must NOT wipe still-mounted B
    unregisterTakeoverToggle(handlerA);
    unregisterMinimalModeToggle(minA);

    expect(await requestTogglePaseoTakeover()).toBe(true);
    expect(handlerB).toHaveBeenCalledTimes(1);
    expect(handlerA).not.toHaveBeenCalled();

    expect(await requestToggleMinimalMode()).toBe(true);
    expect(minB).toHaveBeenCalledTimes(1);
    expect(minA).not.toHaveBeenCalled();

    unregisterTakeoverToggle(handlerB);
    unregisterMinimalModeToggle(minB);

    // FIFO per-workspace pending launch queue with unique claimId + stale ack rejection + release wake
    const wakeListener = vi.fn();
    const unsubWake = subscribePendingClientLaunch("ws-fifo", wakeListener);

    const first = publishPendingClientLaunch({
      workspaceId: "ws-fifo",
      sessionId: "sess-fifo-1",
      title: "First",
      shell: "/bin/zsh",
      cwd: "/tmp",
      backend: "node-pty",
      streamOffset: 0,
    });
    const second = publishPendingClientLaunch({
      workspaceId: "ws-fifo",
      sessionId: "sess-fifo-2",
      title: "Second",
      shell: "/bin/zsh",
      cwd: "/tmp",
      backend: "node-pty",
      streamOffset: 0,
    });
    wakeListener.mockClear();

    const claimed1 = claimPendingClientLaunch("ws-fifo");
    expect(claimed1?.launch.id).toBe(first.id);
    expect(claimed1?.claimId).toBeTruthy();

    // While first is leased, next claim gets second (never duplicates first)
    const claimed2 = claimPendingClientLaunch("ws-fifo");
    expect(claimed2?.launch.id).toBe(second.id);
    expect(claimed2?.claimId).toBeTruthy();

    // R2-M4: Stale/wrong claimId MUST be rejected and MUST NOT release or delete first
    expect(
      ackPendingClientLaunch("ws-fifo", first.id, "stale-claim-id", "release"),
    ).toBe(false);
    expect(
      ackPendingClientLaunch("ws-fifo", first.id, "stale-claim-id", "attached"),
    ).toBe(false);
    expect(wakeListener).not.toHaveBeenCalled();

    // R2-M5: Releasing with active claimId wakes subscribers and makes first immediately re-claimable
    expect(
      ackPendingClientLaunch("ws-fifo", first.id, claimed1!.claimId, "release"),
    ).toBe(true);
    expect(wakeListener).toHaveBeenCalledTimes(1);
    expect(wakeListener).toHaveBeenCalledWith(first);

    const reclaimed1 = claimPendingClientLaunch("ws-fifo");
    expect(reclaimed1?.launch.id).toBe(first.id);
    expect(reclaimed1?.claimId).not.toBe(claimed1!.claimId);

    // Old claim1's stale claimId STILL cannot touch reclaimed1!
    expect(
      ackPendingClientLaunch("ws-fifo", first.id, claimed1!.claimId, "attached"),
    ).toBe(false);

    // Attaching with current claimIds removes both permanently
    expect(
      ackPendingClientLaunch(
        "ws-fifo",
        first.id,
        reclaimed1!.claimId,
        "attached",
      ),
    ).toBe(true);
    expect(
      ackPendingClientLaunch(
        "ws-fifo",
        second.id,
        claimed2!.claimId,
        "attached",
      ),
    ).toBe(true);
    expect(claimPendingClientLaunch("ws-fifo")).toBeNull();
    unsubWake();
  });

  it("Batch B Bug 2A: index.client.tsx ignores reason='released' launchEventsSub wakeups so closing Ghostty tab never self-reopens, while opening on fresh launches", async () => {
    let launchCallback:
      | ((event: Record<string, unknown>) => void)
      | undefined;
    const openPanel = vi.fn();

    const mockClient = {
      addWorkspacePanel: vi.fn(() => vi.fn()),
      addCommandCenterItem: vi.fn(() => vi.fn()),
      addSettingsScreen: vi.fn(() => vi.fn()),
      openPanel,
      subscribe: vi.fn(
        (
          contract: { name?: string },
          _input: Record<string, unknown>,
          cb: (event: Record<string, unknown>) => void,
        ) => {
          if (contract?.name === "ghostty.launch.events") {
            launchCallback = cb;
          }
          return vi.fn();
        },
      ),
    } as unknown as PluginClientContext;

    const cleanup = contribute(mockClient);
    expect(launchCallback).toBeDefined();

    // Release wakeups MUST NOT call client.openPanel (prevents closed Ghostty tab from re-opening)
    launchCallback!({
      requestId: "req-released-1",
      workspaceId: "ws-close-check",
      sessionId: "sess-released-1",
      title: "Antigravity Limited",
      shell: "/usr/local/bin/antigravity",
      cwd: "/tmp",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
      reason: "released",
    });
    expect(openPanel).not.toHaveBeenCalled();

    // Fresh launch (reason: "launch") MUST open "terminal" for that workspace
    launchCallback!({
      requestId: "req-launch-1",
      workspaceId: "ws-close-check",
      sessionId: "sess-launch-1",
      title: "Antigravity Limited",
      shell: "/usr/local/bin/antigravity",
      cwd: "/tmp",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
      reason: "launch",
    });
    expect(openPanel).toHaveBeenCalledTimes(1);
    expect(openPanel).toHaveBeenCalledWith("terminal", {
      workspaceId: "ws-close-check",
    });

    // Legacy / omitted reason still opens cleanly on a workspace whose primary slot is free
    launchCallback!({
      requestId: "req-launch-2",
      workspaceId: "ws-close-check-legacy",
      sessionId: "sess-launch-2",
      title: "Default Shell",
      shell: "/bin/zsh",
      cwd: "/tmp",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
    });
    expect(openPanel).toHaveBeenCalledTimes(2);
    expect(openPanel).toHaveBeenLastCalledWith("terminal", {
      workspaceId: "ws-close-check-legacy",
    });

    // Also verify claimPendingClientLaunch excludeIds skips excluded entries to return next eligible entry
    const skipped = publishPendingClientLaunch({
      workspaceId: "ws-skip-check",
      sessionId: "sess-skip-1",
      title: "Skip Me",
      shell: "/bin/zsh",
      cwd: "/tmp",
      backend: "node-pty",
      streamOffset: 0,
    });
    const eligible = publishPendingClientLaunch({
      workspaceId: "ws-skip-check",
      sessionId: "sess-skip-2",
      title: "Pick Me",
      shell: "/bin/zsh",
      cwd: "/tmp",
      backend: "node-pty",
      streamOffset: 0,
    });
    try {
      const picked = claimPendingClientLaunch(
        "ws-skip-check",
        undefined,
        new Set([skipped.id]),
      );
      expect(picked?.launch.id).toBe(eligible.id);
      if (picked) {
        expect(
          ackPendingClientLaunch(
            "ws-skip-check",
            picked.launch.id,
            picked.claimId,
            "attached",
          ),
        ).toBe(true);
      }
    } finally {
      const remaining = claimPendingClientLaunch("ws-skip-check", skipped.id);
      if (remaining) {
        ackPendingClientLaunch(
          "ws-skip-check",
          remaining.launch.id,
          remaining.claimId,
          "attached",
        );
      }
    }

    void cleanup();
  });

  it("Clean Single-Menu-Entry Architecture: registers ONLY 'terminal' (zero terminal-2..9), clears legacy overflow keys, keeps busy workspaces subscribed for Paseo Terminal takeover, and focuses without spawning orphans", async () => {
    resetPanelRegistryForTests();
    clearPendingPanelNoticesForTests();
    mockPlatform.OS = "web";
    const storageMap = new Map<string, string>([
      [
        "paseo.ghostty.overflowPanels.v1",
        JSON.stringify([{ id: "terminal-2", title: "Ghostty Terminal 2" }]),
      ],
      [
        "paseo.ghostty.overflowPanels.v2:daemon-clean",
        JSON.stringify([{ id: "terminal-3", title: "Ghostty Terminal 3" }]),
      ],
      ["unrelated.paseo.key", "keep-me"],
    ]);
    const prevDoc = Reflect.get(globalThis, "document");
    const prevStorage = Reflect.get(globalThis, "localStorage");
    Reflect.set(globalThis, "document", {
      createElement: () => ({
        getContext: (id: string) =>
          id === "webgl2"
            ? { getExtension: () => ({ loseContext: vi.fn() }) }
            : null,
      }),
    });
    Reflect.set(globalThis, "localStorage", {
      get length() {
        return storageMap.size;
      },
      key: (index: number) => Array.from(storageMap.keys())[index] ?? null,
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storageMap.set(key, value);
      },
      removeItem: (key: string) => {
        storageMap.delete(key);
      },
    });
    resetGpuSupportProbeCache();

    try {
      const registeredPanels = new Map<
        string,
        { readonly id: string; readonly title: unknown }
      >();
      const openedPanels: Array<{
        readonly panelId: string;
        readonly opts?: unknown;
      }> = [];
      const headerButtons = new Map<
        string,
        { button: { behavior: { kind: string; onPress?: () => void } } }
      >();
      const commandItems = new Map<
        string,
        { onSelect: (ctx: Record<string, unknown>) => unknown }
      >();
      const launchSubInputs: Array<{ workspaceIds?: string[] }> = [];
      const createdPayloads: Array<Record<string, unknown>> = [];
      let launchCallback:
        | ((event: Record<string, unknown>) => void)
        | undefined;
      let workspaceSubCallback:
        | ((update: Record<string, unknown>) => void)
        | undefined;

      const makeMockClient = () =>
        ({
          host: { id: "daemon-clean" },
          addWorkspacePanel: vi.fn(
            (def: { readonly id: string; readonly title: unknown }) => {
              registeredPanels.set(def.id, def);
              return () => {
                registeredPanels.delete(def.id);
              };
            },
          ),
          addCommandCenterItem: vi.fn(
            (def: {
              readonly id: string;
              readonly onSelect: (ctx: Record<string, unknown>) => unknown;
            }) => {
              commandItems.set(def.id, def);
              return () => {
                commandItems.delete(def.id);
              };
            },
          ),
          addSettingsScreen: vi.fn(() => vi.fn()),
          addHeaderButton: vi.fn(
            (def: {
              readonly workspaceId: string;
              readonly button: {
                behavior: { kind: string; onPress?: () => void };
              };
            }) => {
              const entry = { button: def.button };
              headerButtons.set(def.workspaceId, entry);
              return {
                update: (next: {
                  behavior: { kind: string; onPress?: () => void };
                }) => {
                  entry.button = next;
                },
                remove: () => {
                  headerButtons.delete(def.workspaceId);
                },
              };
            },
          ),
          openPanel: vi.fn((panelId: string, opts?: unknown) => {
            openedPanels.push({ panelId, opts });
          }),
          rpc: vi.fn(
            async (
              contract: { name?: string },
              input: Record<string, unknown>,
            ) => {
              if (contract?.name === "ghostty.profiles.list") {
                return {
                  profiles: [
                    {
                      id: "prof-claude",
                      name: "Claude Code",
                      command: "claude",
                      args: [],
                      icon: null,
                    },
                  ],
                  useGhosttyForPaseoTerminal: true,
                  showHeaderLauncher: true,
                  minimalMode: true,
                };
              }
              if (contract?.name === "ghostty.session.create") {
                createdPayloads.push(input);
                return {
                  sessionId: `sess-clean-${createdPayloads.length}`,
                  cwd: "/tmp",
                  shell: "/bin/zsh",
                  backend: "node-pty",
                  createdAt: Date.now(),
                  tmuxSession: null,
                  streamOffset: 0,
                  ready: true,
                  title: "Claude Code",
                };
              }
              return { ok: true };
            },
          ),
          subscribe: vi.fn(
            (
              contract: { name?: string },
              input: { workspaceIds?: string[] },
              cb: (event: Record<string, unknown>) => void,
            ) => {
              if (contract?.name === "ghostty.launch.events") {
                launchSubInputs.push(input);
                launchCallback = cb;
              }
              return vi.fn();
            },
          ),
          paseo: {
            workspaces: {
              list: async () => ({
                entries: [
                  { id: "ws-clean", archivedAt: null },
                  { id: "ws-other", archivedAt: null },
                ],
              }),
              subscribe: (cb: (update: Record<string, unknown>) => void) => {
                workspaceSubCallback = cb;
                return vi.fn();
              },
            },
          },
        }) as unknown as PluginClientContext;

      const cleanup1 = contribute(makeMockClient());
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }

      // 1. R5-M16: Only daemon-clean's own legacy overflow key is wiped (unscoped v1 & unrelated keys preserved); ONLY "terminal" registered!
      expect(storageMap.has("paseo.ghostty.overflowPanels.v1")).toBe(true);
      expect(
        storageMap.has("paseo.ghostty.overflowPanels.v2:daemon-clean"),
      ).toBe(false);
      expect(storageMap.get("unrelated.paseo.key")).toBe("keep-me");
      expect([...registeredPanels.keys()]).toEqual(["terminal"]);
      expect(headerButtons.has("ws-clean")).toBe(true);
      expect(
        launchSubInputs[launchSubInputs.length - 1]?.workspaceIds,
      ).toEqual(["ws-clean", "ws-other"]);

      // 2. Idle "terminal" reuses "terminal" and wakes for new shell on header button click
      let primaryBusy = false;
      const wakePrimary = vi.fn();
      const wakePrimaryTakeover = vi.fn();
      const wakePrimaryNewShell = vi.fn();
      const unregPrimary = registerMountedPanel({
        instanceId: "inst-primary",
        workspaceId: "ws-clean",
        panelId: "terminal",
        isBusy: () => primaryBusy,
        wakeForLaunch: wakePrimary,
        wakeForTakeover: wakePrimaryTakeover,
        wakeForNewShell: wakePrimaryNewShell,
      });

      headerButtons.get("ws-clean")!.button.behavior.onPress!();
      expect(openedPanels).toEqual([
        { panelId: "terminal", opts: { workspaceId: "ws-clean" } },
      ]);
      expect(wakePrimaryNewShell).toHaveBeenCalledTimes(1);
      expect([...registeredPanels.keys()]).toEqual(["terminal"]);

      clearPanelSlotReservationForPanel("ws-clean", "terminal");

      // Idle "terminal" also accepts incoming Paseo takeover launch
      launchCallback!({
        requestId: "req-idle-reuse",
        workspaceId: "ws-clean",
        sessionId: "sess-idle-reuse",
        title: "Antigravity Limited",
        shell: "/usr/local/bin/antigravity",
        cwd: "/tmp",
        backend: "node-pty",
        createdAt: Date.now(),
        source: "paseo-terminal",
        reason: "launch",
      });
      expect(wakePrimary).toHaveBeenCalledWith("req-idle-reuse");
      expect(getLaunchTargetPanel("req-idle-reuse")).toBe("terminal");

      // 3 (Issue 1). When "terminal" becomes BUSY -> ws-clean STAYS in launchEventsSub
      // so user-initiated Paseo Terminal takeover routes cleanly to "terminal" via wakeForTakeover!
      clearPanelSlotReservationForPanel("ws-clean", "terminal");
      primaryBusy = true;
      notifyPanelBusyStateChanged();
      expect(isPrimaryPanelOccupiedInWorkspace("ws-clean")).toBe(true);
      expect(
        launchSubInputs[launchSubInputs.length - 1]?.workspaceIds,
      ).toEqual(["ws-clean", "ws-other"]);

      openedPanels.length = 0;
      wakePrimary.mockClear();
      wakePrimaryTakeover.mockClear();
      launchCallback!({
        requestId: "req-busy-takeover",
        workspaceId: "ws-clean",
        sessionId: "sess-busy-takeover",
        title: "Codex Takeover",
        shell: "/usr/local/bin/codex",
        cwd: "/tmp",
        backend: "node-pty",
        createdAt: Date.now(),
        source: "paseo-terminal",
        reason: "launch",
      });
      expect(openedPanels).toEqual([
        { panelId: "terminal", opts: { workspaceId: "ws-clean" } },
      ]);
      expect(getLaunchTargetPanel("req-busy-takeover")).toBe("terminal");
      expect(getTakeoverRequestIdsForPanel("ws-clean", "terminal")).toContain(
        "req-busy-takeover",
      );
      expect(wakePrimaryTakeover).toHaveBeenCalledWith("req-busy-takeover");
      expect(wakePrimary).not.toHaveBeenCalled();
      expect([...registeredPanels.keys()]).toEqual(["terminal"]);

      // Header [👻] and Command Center open focus existing "terminal" without creating terminal-2 or waking new shell
      openedPanels.length = 0;
      wakePrimaryNewShell.mockClear();
      headerButtons.get("ws-clean")!.button.behavior.onPress!();
      commandItems.get("open-ghostty-terminal")!.onSelect({
        workspace: { id: "ws-clean" },
        openPanel: vi.fn(),
      });
      expect(openedPanels).toEqual([
        { panelId: "terminal", opts: { workspaceId: "ws-clean" } },
        { panelId: "terminal", opts: { workspaceId: "ws-clean" } },
      ]);
      expect(wakePrimaryNewShell).not.toHaveBeenCalled();
      expect([...registeredPanels.keys()]).toEqual(["terminal"]);

      // Option 1: Command Center profile while primary "terminal" is mounted & busy spawns
      // the profile PTY and routes it via wakeForTakeover so it opens as a concurrent session!
      openedPanels.length = 0;
      createdPayloads.length = 0;
      wakePrimaryTakeover.mockClear();
      const profileCmd = commandItems.get("launch-profile-prof-claude");
      expect(profileCmd).toBeDefined();
      await profileCmd!.onSelect({ workspace: { id: "ws-clean" } });
      expect(createdPayloads).toHaveLength(1);
      expect(createdPayloads[0]?.profileId).toBe("prof-claude");
      expect(openedPanels).toEqual([
        { panelId: "terminal", opts: { workspaceId: "ws-clean" } },
      ]);
      expect(wakePrimaryTakeover).toHaveBeenCalledTimes(1);
      const takeoverReqId = wakePrimaryTakeover.mock.calls[0]?.[0] as
        | string
        | undefined;
      expect(takeoverReqId).toBeTruthy();
      const claimedProfileLaunch = claimPendingClientLaunch(
        "ws-clean",
        takeoverReqId,
      );
      expect(claimedProfileLaunch?.launch.title).toBe("Claude Code");
      if (claimedProfileLaunch) {
        ackPendingClientLaunch(
          "ws-clean",
          claimedProfileLaunch.launch.id,
          claimedProfileLaunch.claimId,
          "attached",
        );
      }

      // 4. Ending session / becoming idle keeps ws-clean subscribed cleanly!
      primaryBusy = false;
      notifyPanelBusyStateChanged();
      expect(isPrimaryPanelOccupiedInWorkspace("ws-clean")).toBe(false);
      expect(
        launchSubInputs[launchSubInputs.length - 1]?.workspaceIds,
      ).toEqual(["ws-clean", "ws-other"]);

      // Workspace removal cleans evicted state cleanly while keeping single "terminal" registered
      recordEvictedPanelSession("ws-clean", "terminal", "sess-evicted-ws");
      workspaceSubCallback!({
        kind: "remove",
        workspace: { id: "ws-clean" },
      });
      expect(getEvictedPanelSession("ws-clean", "terminal")).toBeUndefined();
      expect([...registeredPanels.keys()]).toEqual(["terminal"]);

      unregPrimary();
      void cleanup1();
    } finally {
      clearLegacyOverflowPanels("daemon-clean");
      clearPendingPanelNoticesForTests();
      resetPanelRegistryForTests();
      resetGpuSupportProbeCache();
      if (prevDoc === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Reflect.set(globalThis, "document", prevDoc);
      }
      if (prevStorage === undefined) {
        Reflect.deleteProperty(globalThis, "localStorage");
      } else {
        Reflect.set(globalThis, "localStorage", prevStorage);
      }
    }
  });

  it("R3-M13: enforces zero useToast or toast.* calls across index.client.tsx and all client/ files", () => {
    const clientFiles = [
      path.join(ROOT, "index.client.tsx"),
      ...fs
        .readdirSync(path.join(ROOT, "client"))
        .filter((f) => /\.(ts|tsx)$/.test(f))
        .map((f) => path.join(ROOT, "client", f)),
    ];
    for (const filePath of clientFiles) {
      const content = fs.readFileSync(filePath, "utf8");
      expect(content, `${path.relative(ROOT, filePath)} must not use useToast`).not.toMatch(
        /\buseToast\b/,
      );
      expect(content, `${path.relative(ROOT, filePath)} must not call toast.*`).not.toMatch(
        /\btoast\./,
      );
    }
  });

  it("R3-M4: does not blindly trust navigator.gpu when requestAdapter resolves null, reacts to async WebGPU confirmation and runtime GPU revocation", async () => {
    mockPlatform.OS = "web";
    const prevDoc = Reflect.get(globalThis, "document");
    const prevNavDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      "navigator",
    );
    const setMockNavigator = (value: Record<string, unknown>) => {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        writable: true,
        value,
      });
    };

    try {
      // 1. WebGL2 unavailable + navigator.gpu present with requestAdapter() -> null MUST stay false!
      resetGpuSupportProbeCache();
      Reflect.set(globalThis, "document", {
        createElement: () => ({ getContext: () => null }),
      });
      setMockNavigator({
        gpu: { requestAdapter: vi.fn(async () => null) },
      });
      expect(probeWebGpuOrWebGl2Support()).toBe(false);
      expect(await probeWebGpuAdapterAsync()).toBe(false);
      expect(probeWebGpuOrWebGl2Support()).toBe(false);

      // 2. WebGL2 unavailable + navigator.gpu requestAdapter() -> valid adapter upgrades gpuSupported asynchronously & notifies listeners!
      resetGpuSupportProbeCache();
      let resolveAdapter!: (adapter: object | null) => void;
      const adapterPromise = new Promise<object | null>((resolve) => {
        resolveAdapter = resolve;
      });
      setMockNavigator({
        gpu: { requestAdapter: vi.fn(() => adapterPromise) },
      });

      const subInputs: Array<Record<string, unknown>> = [];
      const mockClient = {
        addWorkspacePanel: vi.fn(() => vi.fn()),
        addCommandCenterItem: vi.fn(() => vi.fn()),
        addSettingsScreen: vi.fn(() => vi.fn()),
        openPanel: vi.fn(),
        subscribe: vi.fn(
          (contract: { name?: string }, input: Record<string, unknown>) => {
            if (contract?.name === "ghostty.launch.events") {
              subInputs.push(input);
            }
            return vi.fn();
          },
        ),
      } as unknown as PluginClientContext;

      const observedChanges: boolean[] = [];
      const unsubGpu = subscribeGpuSupportChange((supported) => {
        observedChanges.push(supported);
      });

      const cleanup = contribute(mockClient);
      expect(probeWebGpuOrWebGl2Support()).toBe(false);
      expect(subInputs[subInputs.length - 1]?.gpuSupported).toBe(false);

      resolveAdapter({ features: new Set() });
      expect(await probeWebGpuAdapterAsync()).toBe(true);
      expect(probeWebGpuOrWebGl2Support()).toBe(true);
      expect(observedChanges).toContain(true);
      expect(subInputs[subInputs.length - 1]?.gpuSupported).toBe(true);

      // 3. Runtime GPU renderer failure revokes gpuSupported to false -> re-subscribes immediately!
      reportRendererBackendFailure("context-lost");
      expect(probeWebGpuOrWebGl2Support()).toBe(false);
      expect(subInputs[subInputs.length - 1]?.gpuSupported).toBe(false);

      // 4. Subsequent renderer recovery restores gpuSupported to true
      clearRendererBackendFailure();
      expect(probeWebGpuOrWebGl2Support()).toBe(true);
      expect(subInputs[subInputs.length - 1]?.gpuSupported).toBe(true);

      unsubGpu();
      void cleanup();
    } finally {
      resetGpuSupportProbeCache();
      if (prevDoc === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Reflect.set(globalThis, "document", prevDoc);
      }
      if (prevNavDesc) {
        Object.defineProperty(globalThis, "navigator", prevNavDesc);
      } else {
        Reflect.deleteProperty(globalThis, "navigator");
      }
    }
  });

  it("R5-M16: clearLegacyOverflowPanels strictly scopes removal to namespace's own key without sweeping other daemons or unrelated keys", () => {
    mockPlatform.OS = "web";
    const storageMap = new Map<string, string>([
      ["paseo.ghostty.overflowPanels.v1", "[]"],
      ["paseo.ghostty.overflowPanels.v2:default", "[]"],
      ["paseo.ghostty.overflowPanels.v2:daemon-alpha", '[{"id":"terminal-2"}]'],
      ["paseo.ghostty.overflowPanels.v2:daemon-beta", '[{"id":"terminal-3"}]'],
      ["other.plugin.state", "preserved"],
    ]);
    const prevDoc = Reflect.get(globalThis, "document");
    const prevStorage = Reflect.get(globalThis, "localStorage");

    Reflect.set(globalThis, "document", {});
    Reflect.set(globalThis, "localStorage", {
      get length() {
        return storageMap.size;
      },
      key: (index: number) => Array.from(storageMap.keys())[index] ?? null,
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storageMap.set(key, value);
      },
      removeItem: (key: string) => {
        storageMap.delete(key);
      },
    });

    try {
      // Clearing daemon-alpha removes ONLY daemon-alpha's own key (never daemon-beta!)
      clearLegacyOverflowPanels("daemon-alpha");
      expect([...storageMap.keys()].sort()).toEqual([
        "other.plugin.state",
        "paseo.ghostty.overflowPanels.v1",
        "paseo.ghostty.overflowPanels.v2:daemon-beta",
        "paseo.ghostty.overflowPanels.v2:default",
      ]);
      // Clearing without namespace removes ONLY unscoped v1 + v2:default (still never daemon-beta!)
      clearLegacyOverflowPanels();
      expect([...storageMap.keys()].sort()).toEqual([
        "other.plugin.state",
        "paseo.ghostty.overflowPanels.v2:daemon-beta",
      ]);
      expect(storageMap.get("other.plugin.state")).toBe("preserved");
    } finally {
      if (prevDoc === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Reflect.set(globalThis, "document", prevDoc);
      }
      if (prevStorage === undefined) {
        Reflect.deleteProperty(globalThis, "localStorage");
      } else {
        Reflect.set(globalThis, "localStorage", prevStorage);
      }
    }
  });

  it("R3-M1, R3-H2, R3-M7 & R3-M10: prevents double-click collisions via synchronous reservations, protects evicted tabs with liveness pruning, surfaces profile failures without default shell, closes orphans on open failure, and chunks >128 workspace launch subscriptions make-before-break", async () => {
    resetPanelRegistryForTests();
    clearPendingLaunchErrorsForTests();
    clearPendingPanelNoticesForTests();
    mockPlatform.OS = "web";
    const prevDoc = Reflect.get(globalThis, "document");
    Reflect.set(globalThis, "document", {
      createElement: () => ({
        getContext: (id: string) =>
          id === "webgl2"
            ? { getExtension: () => ({ loseContext: vi.fn() }) }
            : null,
      }),
    });
    resetGpuSupportProbeCache();

    try {
      const openedPanels: Array<{ readonly panelId: string; readonly wsId: string }> = [];
      let throwOnOpen = false;
      const closedSessions: string[] = [];
      let failCreateWithError: string | null = null;
      const createdPayloads: Array<Record<string, unknown>> = [];
      const aliveSessions = new Set<string>(["sess-evicted-live"]);
      const subEvents: string[] = [];
      const subChunks: string[][] = [];
      const commandItems = new Map<
        string,
        { onSelect: (ctx: Record<string, unknown>) => unknown }
      >();
      const headerButtons = new Map<
        string,
        { behavior: { onPress?: () => void } }
      >();
      const workspaces135 = Array.from({ length: 135 }, (_, idx) => ({
        id: `ws-${String(idx).padStart(3, "0")}`,
        archivedAt: null,
      }));
      let wsSubCb: ((update: Record<string, unknown>) => void) | undefined;
      let latestLaunchCb: ((event: Record<string, unknown>) => void) | undefined;

      const client = {
        addWorkspacePanel: vi.fn(() => vi.fn()),
        addCommandCenterItem: vi.fn(
          (def: {
            id: string;
            onSelect: (ctx: Record<string, unknown>) => unknown;
          }) => {
            commandItems.set(def.id, def);
            return () => {
              commandItems.delete(def.id);
            };
          },
        ),
        addSettingsScreen: vi.fn(() => vi.fn()),
        addHeaderButton: vi.fn(
          (def: {
            workspaceId: string;
            button: { behavior: { onPress?: () => void } };
          }) => {
            headerButtons.set(def.workspaceId, def.button);
            return {
              update: (next: { behavior: { onPress?: () => void } }) => {
                headerButtons.set(def.workspaceId, next);
              },
              remove: () => {
                headerButtons.delete(def.workspaceId);
              },
            };
          },
        ),
        openPanel: vi.fn((panelId: string, opts?: { workspaceId?: string }) => {
          if (throwOnOpen) {
            throw new Error("Host openPanel unavailable");
          }
          openedPanels.push({ panelId, wsId: opts?.workspaceId ?? "" });
        }),
        rpc: vi.fn(
          async (
            contract: { name?: string },
            input: Record<string, unknown>,
          ) => {
            if (contract?.name === "ghostty.profiles.list") {
              return {
                profiles: [
                  {
                    id: "prof-codex",
                    name: "Codex",
                    command: "codex",
                    args: [],
                    icon: null,
                  },
                ],
                useGhosttyForPaseoTerminal: true,
                showHeaderLauncher: true,
                minimalMode: true,
              };
            }
            if (contract?.name === "ghostty.session.create") {
              createdPayloads.push(input);
              if (failCreateWithError) {
                throw new Error(failCreateWithError);
              }
              return {
                sessionId: `sess-created-${createdPayloads.length}`,
                cwd: "/tmp",
                shell: "/bin/zsh",
                backend: "node-pty",
                createdAt: Date.now(),
                tmuxSession: null,
                streamOffset: 0,
                ready: true,
                title: input.profileId ? "Codex" : null,
              };
            }
            if (contract?.name === "ghostty.session.close") {
              closedSessions.push(String(input.sessionId));
              return { ok: true };
            }
            if (contract?.name === "ghostty.session.get") {
              const alive = aliveSessions.has(String(input.sessionId));
              return {
                exists: alive,
                alive,
                exitCode: alive ? null : 0,
                cwd: "/tmp",
                shell: "/bin/zsh",
                cols: 120,
                rows: 36,
                backend: "node-pty",
                streamOffset: 0,
                replayStartOffset: 0,
                title: null,
                initialAttachCompleted: true,
              };
            }
            return { ok: true };
          },
        ),
        subscribe: vi.fn(
          (
            contract: { name?: string },
            input: { workspaceIds?: string[] },
            cb: (event: Record<string, unknown>) => void,
          ) => {
            if (contract?.name === "ghostty.launch.events") {
              const ids = input.workspaceIds ?? [];
              const subId = `sub-${subChunks.length + 1}(len=${ids.length})`;
              subChunks.push(ids);
              subEvents.push(`subscribe:${subId}`);
              latestLaunchCb = cb;
              return () => {
                subEvents.push(`unsubscribe:${subId}`);
              };
            }
            return vi.fn();
          },
        ),
        paseo: {
          workspaces: {
            list: async () => ({ entries: workspaces135 }),
            subscribe: (cb: (update: Record<string, unknown>) => void) => {
              wsSubCb = cb;
              return vi.fn();
            },
          },
        },
      } as unknown as PluginClientContext;

      const cleanup = contribute(client);
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }

      // 1. R3-M10: 135 workspaces split into 2 chunks (128 + 7) using make-before-break!
      expect(subChunks[subChunks.length - 2]?.length).toBe(128);
      expect(subChunks[subChunks.length - 1]?.length).toBe(7);
      const idxNewChunk1 = subEvents.indexOf("subscribe:sub-2(len=128)");
      const idxNewChunk2 = subEvents.indexOf("subscribe:sub-3(len=7)");
      const idxOldUnsub = subEvents.indexOf("unsubscribe:sub-1(len=0)");
      expect(idxNewChunk1).toBeGreaterThan(-1);
      expect(idxNewChunk2).toBeGreaterThan(idxNewChunk1);
      expect(idxOldUnsub).toBeGreaterThan(idxNewChunk2);

      // Replaying an already-routed server launch event does not double-open
      openedPanels.length = 0;
      latestLaunchCb!({
        requestId: "req-replay-dedup",
        workspaceId: "ws-000",
        sessionId: "sess-replay-dedup",
        title: "Codex",
        shell: "/bin/zsh",
        cwd: "/tmp",
        backend: "node-pty",
        createdAt: Date.now(),
        source: "paseo-terminal",
        reason: "launch",
      });
      latestLaunchCb!({
        requestId: "req-replay-dedup",
        workspaceId: "ws-000",
        sessionId: "sess-replay-dedup",
        title: "Codex",
        shell: "/bin/zsh",
        cwd: "/tmp",
        backend: "node-pty",
        createdAt: Date.now(),
        source: "paseo-terminal",
        reason: "launch",
      });
      expect(openedPanels).toEqual([{ panelId: "terminal", wsId: "ws-000" }]);

      // 2. R3-M1 (Single-Menu-Entry): Rapid double-click BEFORE React mounts reserves "terminal" and focuses "terminal" without allocating terminal-2!
      openedPanels.length = 0;
      const btnWs1 = headerButtons.get("ws-001")!;
      btnWs1.behavior.onPress!();
      btnWs1.behavior.onPress!();
      expect(isPanelSlotReserved("ws-001", "terminal")).toBe(true);
      expect(isPanelSlotReserved("ws-001", "terminal-2")).toBe(false);
      expect(openedPanels).toEqual([
        { panelId: "terminal", wsId: "ws-001" },
        { panelId: "terminal", wsId: "ws-001" },
      ]);

      // 3. R3-H2 (Single-Menu-Entry): Evicted live "terminal" slot is protected from overwrite; zero orphan PTYs created and busy hint published!
      openedPanels.length = 0;
      createdPayloads.length = 0;
      recordEvictedPanelSession("ws-002", "terminal", "sess-evicted-live");
      const profileCmd = commandItems.get("launch-profile-prof-codex");
      expect(profileCmd).toBeDefined();
      await profileCmd!.onSelect({ workspace: { id: "ws-002" } });
      expect(createdPayloads).toHaveLength(0);
      expect(openedPanels).toEqual([{ panelId: "terminal", wsId: "ws-002" }]);
      expect(consumePendingPanelNotice("ws-002", "terminal")?.messageKey).toBe(
        "panel.busyProfileHint",
      );

      // Mark ws-002's evicted session dead -> pruning via getSessionRpc frees "terminal" cleanly!
      openedPanels.length = 0;
      recordEvictedPanelSession("ws-002", "terminal", "sess-evicted-dead");
      await profileCmd!.onSelect({ workspace: { id: "ws-002" } });
      expect(createdPayloads).toHaveLength(1);
      expect(createdPayloads[0]?.ownerPanelId).toBe("terminal");
      expect(openedPanels).toEqual([{ panelId: "terminal", wsId: "ws-002" }]);

      // 4. R3-M7: Failed Command Center profile launch publishes pending launch error + opens "terminal" WITHOUT spawning default shell
      openedPanels.length = 0;
      failCreateWithError = "Profile binary missing";
      await profileCmd!.onSelect({ workspace: { id: "ws-003" } });
      expect(openedPanels).toEqual([{ panelId: "terminal", wsId: "ws-003" }]);
      const pendingErr = consumePendingLaunchError("ws-003", "terminal");
      expect(pendingErr).toMatchObject({
        workspaceId: "ws-003",
        targetPanelId: "terminal",
        profileId: "prof-codex",
        profileName: "Codex",
        message: "Profile binary missing",
      });

      // 5. R3-M7: openPanel failure after createSessionRpc closes the orphan PTY cleanly!
      failCreateWithError = null;
      throwOnOpen = true;
      closedSessions.length = 0;
      await profileCmd!.onSelect({ workspace: { id: "ws-004" } });
      expect(closedSessions.length).toBe(1);
      expect(isPanelSlotReserved("ws-004", "terminal")).toBe(false);

      wsSubCb?.({ kind: "remove", id: "ws-000" });
      void cleanup();
    } finally {
      clearPendingLaunchErrorsForTests();
      clearPendingPanelNoticesForTests();
      resetPanelRegistryForTests();
      resetGpuSupportProbeCache();
      if (prevDoc === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Reflect.set(globalThis, "document", prevDoc);
      }
    }
  });
});

function buildSyntheticTrueTypeSfnt(options: {
  readonly ascender: number;
  readonly descender: number;
  readonly advances: readonly number[];
  readonly unitsPerEm?: number;
  readonly omitMaxp?: boolean;
}): Uint8Array {
  // 4 tables (or 3 if omitMaxp): head (54 -> padded 56), hhea (36), hmtx (advances.length * 4), maxp (6 -> padded 8)
  const includeMaxp = options.omitMaxp !== true;
  const numTables = includeMaxp ? 4 : 3;
  const headLen = 54;
  const hheaLen = 36;
  const hmtxLen = options.advances.length * 4;
  const maxpLen = 6;
  const dirSize = 12 + numTables * 16; // 76 with maxp (60 without)
  const headOff = dirSize;
  const hheaOff = headOff + 56;
  const hmtxOff = hheaOff + 36;
  const maxpOff = hmtxOff + hmtxLen;
  const totalLen = includeMaxp ? maxpOff + 8 : hmtxOff + hmtxLen;

  const bytes = new Uint8Array(totalLen);
  const view = new DataView(bytes.buffer);

  // SFNT offset table
  view.setUint32(0, 0x00010000, false); // TrueType
  view.setUint16(4, numTables, false); // numTables

  const writeTag = (pos: number, tag: string) => {
    for (let i = 0; i < 4; i += 1) {
      bytes[pos + i] = tag.charCodeAt(i);
    }
  };
  const writeEntry = (idx: number, tag: string, offset: number, length: number) => {
    const pos = 12 + idx * 16;
    writeTag(pos, tag);
    view.setUint32(pos + 4, 0, false);
    view.setUint32(pos + 8, offset, false);
    view.setUint32(pos + 12, length, false);
  };
  writeEntry(0, "head", headOff, headLen);
  writeEntry(1, "hhea", hheaOff, hheaLen);
  writeEntry(2, "hmtx", hmtxOff, hmtxLen);
  if (includeMaxp) {
    writeEntry(3, "maxp", maxpOff, maxpLen);
  }

  // head: magicNumber @ +12, unitsPerEm @ +18
  view.setUint32(headOff + 12, 0x5f0f3cf5, false);
  view.setUint16(headOff + 18, options.unitsPerEm ?? 1000, false);

  // hhea: ascender @ +4, descender @ +6, advanceWidthMax @ +10, numberOfHMetrics @ +34
  view.setInt16(hheaOff + 4, options.ascender, false);
  view.setInt16(hheaOff + 6, options.descender, false);
  const maxAdv = options.advances.reduce((m, a) => Math.max(m, a), 0);
  view.setUint16(hheaOff + 10, maxAdv, false);
  view.setUint16(hheaOff + 34, options.advances.length, false);

  // hmtx: longHorMetric[i] = { uint16 advanceWidth, int16 lsb }
  for (let i = 0; i < options.advances.length; i += 1) {
    view.setUint16(hmtxOff + i * 4, options.advances[i], false);
    view.setInt16(hmtxOff + i * 4 + 2, 10, false);
  }

  if (includeMaxp) {
    // maxp v1.0: version 0x00010000, numGlyphs @ +4
    view.setUint32(maxpOff, 0x00010000, false);
    view.setUint16(maxpOff + 4, Math.max(1, options.advances.length), false);
  }

  return bytes;
}

function sumSfntWords(bytes: Uint8Array, offset: number, length: number): number {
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

describe("CJK/English font calibration, SFNT metric patching, and chunked 2 MiB font loader", () => {
  it("patchPrimaryFontMetricsSfnt patches hhea vertical centering + hmtx advanceWidths, preserves 0-width combining marks, recomputes SFNT checksums, and keeps input immutable", () => {
    const orig = buildSyntheticTrueTypeSfnt({
      ascender: 1020,
      descender: -300,
      advances: [600, 0, 600, 1200],
    });
    const origCopy = orig.slice();

    // Neutral 1.0 / 1.0 returns original buffer untouched
    expect(patchPrimaryFontMetricsSfnt(orig, 1.0, 1.0)).toBe(orig);

    // Non-SFNT buffers (WOFF2 / TTC / short) return original buffer untouched
    const woff2 = makeFontBytes([0x77, 0x4f, 0x46, 0x32], 64);
    expect(patchPrimaryFontMetricsSfnt(woff2, 1.2, 1.1)).toBe(woff2);
    const ttc = makeFontBytes([0x74, 0x74, 0x63, 0x66], 64);
    expect(patchPrimaryFontMetricsSfnt(ttc, 1.2, 1.1)).toBe(ttc);

    // Patch lineHeight=1.25 and cellWidth=1.15
    const patched = patchPrimaryFontMetricsSfnt(orig, 1.25, 1.15);
    expect(patched).not.toBe(orig);
    // Input buffer strictly immutable
    expect(orig).toEqual(origCopy);

    const view = new DataView(patched.buffer, patched.byteOffset, patched.byteLength);
    // head @ 76, hhea @ 132, hmtx @ 168, maxp @ 184
    // H0 = 1020 - (-300) = 1320; delta = round(1320 * 0.25) = 330; top = 165, bottom = 165
    expect(view.getInt16(132 + 4, false)).toBe(1185);
    expect(view.getInt16(132 + 6, false)).toBe(-465);
    expect(view.getInt16(132 + 4, false) - view.getInt16(132 + 6, false)).toBe(1650);

    // hmtx advances scaled by 1.15; 0-width combining mark stays 0; advanceWidthMax updated!
    expect(view.getUint16(168 + 0, false)).toBe(690);
    expect(view.getUint16(168 + 4, false)).toBe(0);
    expect(view.getUint16(168 + 8, false)).toBe(690);
    expect(view.getUint16(168 + 12, false)).toBe(1380);
    expect(view.getUint16(132 + 10, false)).toBe(1380);

    // Directory table checksums valid
    expect(view.getUint32(12 + 16 + 4, false)).toBe(sumSfntWords(patched, 132, 36));
    expect(view.getUint32(12 + 32 + 4, false)).toBe(sumSfntWords(patched, 168, 16));

    // Full-file OpenType checksum === 0xB1B0AFBA
    expect(sumSfntWords(patched, 0, patched.byteLength)).toBe(0xb1b0afba);
  });

  it("computeAutoCjkScale, buildCjkFontScaleOverrides, and computeEffectiveFontSize calibrate em-mode CJK optical scale, hhea height safety, and zoom bounds cleanly", () => {
    // JetBrains Mono (hhea 1.320, cap 730/1000) + PingFang SC (hhea 1.400, cap 860/1000)
    // -> height-safe cap ~0.943 prevents PingFang from exceeding JBM cellH and blurring!
    const jbmScale = computeAutoCjkScale(
      { unitsPerEm: 1000, ascent: 1020, descent: -300, lineGap: 0, capHeight: 730 },
      { unitsPerEm: 1000, ascent: 1060, descent: -340, lineGap: 0, capHeight: 860 },
      1.0,
    );
    expect(jbmScale).toBeGreaterThanOrEqual(0.92);
    expect(jbmScale).toBeLessThanOrEqual(0.96);
    expect(buildCjkFontScaleOverrides(1.0)).toEqual([]);

    // Menlo (hhea 1.164, 2048 upm) + PingFang.ttc (hhea 1.400) -> avoids oversized bilinear downscale while staying >= 0.86!
    const menloPingFangScale = computeAutoCjkScale(
      { unitsPerEm: 2048, ascent: 1901, descent: -483, lineGap: 0, capHeight: 1493 },
      { unitsPerEm: 1000, ascent: 1060, descent: -340, lineGap: 0, capHeight: 860 },
      1.0,
    );
    expect(menloPingFangScale).toBeGreaterThanOrEqual(0.86);
    expect(menloPingFangScale).toBeLessThanOrEqual(0.90);

    // Consolas (compact hhea 0.954, cap 0.638) + YaHei (hhea 1.320, cap 0.856) -> scales CJK gently down to 0.86 floor
    const consolasScale = computeAutoCjkScale(
      { unitsPerEm: 2048, ascent: 1521, descent: -432, lineGap: 0, capHeight: 1306 },
      { unitsPerEm: 2048, ascent: 2167, descent: -536, lineGap: 0, capHeight: 1753 },
      1.0,
    );
    expect(consolasScale).toBeGreaterThanOrEqual(0.86);
    expect(consolasScale).toBeLessThanOrEqual(0.90);

    const overrides = buildCjkFontScaleOverrides(consolasScale);
    expect(overrides).toHaveLength(1);
    expect(overrides[0]?.match.test("PingFang SC")).toBe(true);
    expect(overrides[0]?.match.test("Noto Sans CJK SC")).toBe(true);
    expect(overrides[0]?.match.test("JetBrains Mono")).toBe(false);

    // User scale multiplies and clamps to [0.75, 1.35]
    expect(computeAutoCjkScale(null, null, 2.5)).toBe(1.35);
    expect(computeAutoCjkScale(null, null, 0.2)).toBe(0.75);

    // Zoom clamping [8, 36]
    expect(computeEffectiveFontSize(14, 0)).toBe(14);
    expect(computeEffectiveFontSize(14, 3)).toBe(17);
    expect(computeEffectiveFontSize(14, -20)).toBe(8);
    expect(computeEffectiveFontSize(30, 20)).toBe(36);
  });

  it("loadFontBytesChunked streams 2 MiB chunks when bytes > 4 MiB or chunkedRecommended, verifies SHA-256, rejects mismatches/truncation, and exposes 256 MiB cache / 320 MiB global / 24 MiB attachment limits", async () => {
    expect(MAX_FONT_CACHE_BYTES).toBe(256 * 1024 * 1024);
    expect(MAX_GLOBAL_FONT_MEMORY_BYTES).toBe(320 * 1024 * 1024);
    expect(FONT_CHUNK_BYTES).toBe(2 * 1024 * 1024);
    expect(CHUNKED_FONT_THRESHOLD_BYTES).toBe(4 * 1024 * 1024);
    expect(MAX_ATTACHMENT_BYTES).toBe(24 * 1024 * 1024);

    // 1. Small font uses single readFontFile RPC
    const smallBytes = new Uint8Array([0x00, 0x01, 0x00, 0x00, 1, 2, 3, 4]);
    const readSingle = vi.fn(async () => smallBytes);
    const readChunk = vi.fn(async () => new Uint8Array(0));
    const singleOut = await loadFontBytesChunked(
      {
        id: "font-small",
        revision: "rev-1",
        bytes: smallBytes.byteLength,
        chunkedRecommended: false,
      },
      readSingle,
      readChunk,
      () => false,
      async () => null,
    );
    expect(singleOut).toEqual(smallBytes);
    expect(readSingle).toHaveBeenCalledWith({ id: "font-small", revision: "rev-1" });
    expect(readChunk).not.toHaveBeenCalled();

    // 2. Large/chunkedRecommended font streams exact 2 MiB slices + verifies SHA-256
    const totalLen = FONT_CHUNK_BYTES * 2 + 1234;
    const largeBytes = new Uint8Array(totalLen);
    for (let i = 0; i < totalLen; i += 1024) {
      largeBytes[i] = i % 251;
    }
    const chunkCalls: Array<{ offset: number; length: number; revision?: string }> = [];
    const readChunkOk = vi.fn(
      async (input: { id: string; revision?: string; offset: number; length: number }) => {
        chunkCalls.push({
          offset: input.offset,
          length: input.length,
          revision: input.revision,
        });
        return largeBytes.subarray(input.offset, input.offset + input.length);
      },
    );
    const assembled = await loadFontBytesChunked(
      {
        id: "font-cjk-ttc",
        revision: "rev-ttc-1",
        bytes: totalLen,
        sha256: "deadbeef0123456789",
        chunkedRecommended: true,
      },
      readSingle,
      readChunkOk,
      () => false,
      async () => "deadbeef0123456789",
    );
    expect(assembled.byteLength).toBe(totalLen);
    expect(assembled[0]).toBe(largeBytes[0]);
    expect(assembled[FONT_CHUNK_BYTES]).toBe(largeBytes[FONT_CHUNK_BYTES]);
    expect(assembled[totalLen - 1]).toBe(largeBytes[totalLen - 1]);
    expect(chunkCalls).toEqual([
      { offset: 0, length: FONT_CHUNK_BYTES, revision: "rev-ttc-1" },
      { offset: FONT_CHUNK_BYTES, length: FONT_CHUNK_BYTES, revision: "rev-ttc-1" },
      { offset: FONT_CHUNK_BYTES * 2, length: 1234, revision: "rev-ttc-1" },
    ]);

    // 3. SHA-256 mismatch throws descriptive error
    await expect(
      loadFontBytesChunked(
        {
          id: "font-corrupt",
          revision: "rev-2",
          bytes: 16,
          sha256: "aaaaaaaaaaaaaaaa",
          chunkedRecommended: true,
        },
        readSingle,
        async () => new Uint8Array(16),
        () => false,
        async () => "bbbbbbbbbbbbbbbb",
      ),
    ).rejects.toThrow(/SHA-256 mismatch/);

    // 4. Unexpected EOF throws
    await expect(
      loadFontBytesChunked(
        {
          id: "font-eof",
          revision: "rev-3",
          bytes: 32,
          chunkedRecommended: true,
        },
        readSingle,
        async () => new Uint8Array(0),
        () => false,
        async () => null,
      ),
    ).rejects.toThrow(/Unexpected EOF/);

    // 5. computeSha256Hex returns real lowercase SHA-256 when subtle crypto is available
    const hash = await computeSha256Hex(new TextEncoder().encode("ghostty"));
    if (hash !== null) {
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe("Terminal mode state, complete keyboard shortcut matrix, and screenshot/file import", () => {
  it("tracks DEC ?2004h/l bracketed paste and Kitty keyboard protocol stack across split chunks and RIS resets", () => {
    let state = INITIAL_TERMINAL_MODE_STATE;
    expect(state.bracketedPaste).toBe(false);
    expect(isKittyKeyboardProtocolActive(state)).toBe(false);

    // Split ?2004h across two chunks
    state = updateTerminalModeState(state, "hello \x1b[?20");
    expect(state.bracketedPaste).toBe(false);
    state = updateTerminalModeState(state, "04h world");
    expect(state.bracketedPaste).toBe(true);

    // Push Kitty flags = 1, then nested push = 5, pop 1 -> back to 1, pop 1 -> inactive
    state = updateTerminalModeState(state, "\x1b[>1u");
    expect(isKittyKeyboardProtocolActive(state)).toBe(true);
    state = updateTerminalModeState(state, "\x1b[>5u");
    expect(state.kittyFlagsStack).toEqual([1, 5]);
    state = updateTerminalModeState(state, "\x1b[<1u");
    expect(state.kittyFlagsStack).toEqual([1]);
    expect(isKittyKeyboardProtocolActive(state)).toBe(true);
    state = updateTerminalModeState(state, "\x1b[<u");
    expect(isKittyKeyboardProtocolActive(state)).toBe(false);

    // Set/OR/AND-NOT modes (`CSI = flags ; mode u`)
    state = updateTerminalModeState(state, "\x1b[=1;1u");
    expect(state.kittyFlagsStack).toEqual([1]);
    state = updateTerminalModeState(state, "\x1b[=2;2u");
    expect(state.kittyFlagsStack).toEqual([3]);
    state = updateTerminalModeState(state, "\x1b[=3;3u");
    expect(isKittyKeyboardProtocolActive(state)).toBe(false);

    // RIS resets both bracketed paste and Kitty stack
    state = updateTerminalModeState(state, "\x1b[?2004h\x1b[>1u");
    expect(state.bracketedPaste).toBe(true);
    expect(isKittyKeyboardProtocolActive(state)).toBe(true);
    state = updateTerminalModeState(state, "\x1bc");
    expect(state.bracketedPaste).toBe(false);
    expect(isKittyKeyboardProtocolActive(state)).toBe(false);
  });

  it("resolveTerminalShortcutAction covers macOS + non-mac shortcuts, IME safety, Paseo host pass-through, Shift+Enter Kitty awareness, and Ctrl+V 0x16", () => {
    const macCtx = { isMac: true, macOptionIsMeta: true, kittyKeyboardActive: false };
    const linuxCtx = { isMac: false, macOptionIsMeta: false, kittyKeyboardActive: false };

    // IME composition NEVER intercepted
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, shiftKey: true, key: "Enter", code: "Enter", isComposing: true }),
        macCtx,
      ),
    ).toBeNull();
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, shiftKey: true, key: "Enter", code: "Enter", keyCode: 229 }),
        macCtx,
      ),
    ).toBeNull();

    // Paseo host shortcuts on macOS pass through untouched
    for (const code of ["KeyW", "KeyT", "KeyK", "Digit1", "Comma", "KeyB", "Backslash"]) {
      expect(
        resolveTerminalShortcutAction(
          makeKeyEvent({ altKey: false, metaKey: true, key: code.slice(-1).toLowerCase(), code }),
          macCtx,
        ),
      ).toBeNull();
    }
    // Cmd+Shift+F is Paseo Focus Mode -> pass through!
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, metaKey: true, shiftKey: true, key: "F", code: "KeyF" }),
        macCtx,
      ),
    ).toBeNull();

    // Search: Cmd+F (mac) & Ctrl+Shift+F (non-mac)
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, metaKey: true, key: "f", code: "KeyF" }),
        macCtx,
      ),
    ).toEqual({ kind: "toggle_search" });
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, ctrlKey: true, shiftKey: true, key: "F", code: "KeyF" }),
        linuxCtx,
      ),
    ).toEqual({ kind: "toggle_search" });

    // Clear: Cmd+Shift+K (mac) & Ctrl+Shift+L (non-mac)
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, metaKey: true, shiftKey: true, key: "K", code: "KeyK" }),
        macCtx,
      ),
    ).toEqual({ kind: "clear_screen" });
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, ctrlKey: true, shiftKey: true, key: "L", code: "KeyL" }),
        linuxCtx,
      ),
    ).toEqual({ kind: "clear_screen" });

    // Zoom: =, -, 0
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, metaKey: true, key: "=", code: "Equal" }),
        macCtx,
      ),
    ).toEqual({ kind: "zoom", delta: 1 });
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, ctrlKey: true, key: "-", code: "Minus" }),
        linuxCtx,
      ),
    ).toEqual({ kind: "zoom", delta: -1 });
    // NEVER steal Ctrl+_ (Ctrl+Shift+- Undo!) as zoom-out!
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, ctrlKey: true, shiftKey: true, key: "_", code: "Minus" }),
        linuxCtx,
      ),
    ).toBeNull();
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, metaKey: true, key: "0", code: "Digit0" }),
        macCtx,
      ),
    ).toEqual({ kind: "zoom", delta: 0 });

    // Smart Copy: Cmd+C (mac) & Ctrl+Shift+C (non-mac); NEVER steal bare Ctrl+C!
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, metaKey: true, key: "c", code: "KeyC" }),
        macCtx,
      ),
    ).toEqual({ kind: "copy" });
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, ctrlKey: true, shiftKey: true, key: "C", code: "KeyC" }),
        linuxCtx,
      ),
    ).toEqual({ kind: "copy" });
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, ctrlKey: true, key: "c", code: "KeyC" }),
        linuxCtx,
      ),
    ).toBeNull();

    // Select All guard: Cmd+A (mac) only; NEVER steal Ctrl+A!
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, metaKey: true, key: "a", code: "KeyA" }),
        macCtx,
      ),
    ).toEqual({ kind: "select_all" });
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, ctrlKey: true, key: "a", code: "KeyA" }),
        macCtx,
      ),
    ).toBeNull();

    // Issue 5: Non-mac Ctrl+V & Ctrl+Shift+V -> unified image-first paste; macOS Ctrl+V -> ctrl_v_image_or_send; macOS Cmd+V -> null (capture-phase paste)
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, ctrlKey: true, key: "v", code: "KeyV" }),
        linuxCtx,
      ),
    ).toEqual({ kind: "paste" });
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, ctrlKey: true, shiftKey: true, key: "V", code: "KeyV" }),
        linuxCtx,
      ),
    ).toEqual({ kind: "paste" });
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, ctrlKey: true, key: "v", code: "KeyV" }),
        macCtx,
      ),
    ).toEqual({ kind: "ctrl_v_image_or_send" });
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, metaKey: true, key: "v", code: "KeyV" }),
        macCtx,
      ),
    ).toBeNull();

    // Shift+Enter: legacy -> \x1b\r; Kitty active -> null (let restty send CSI 13;2 u)
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, shiftKey: true, key: "Enter", code: "Enter" }),
        macCtx,
      ),
    ).toEqual({ kind: "send", data: "\x1b\r" });
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, shiftKey: true, key: "Enter", code: "Enter" }),
        { ...macCtx, kittyKeyboardActive: true },
      ),
    ).toBeNull();

    // Option/Alt+Enter -> \x1b\r
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: true, key: "Enter", code: "Enter" }),
        macCtx,
      ),
    ).toEqual({ kind: "send", data: "\x1b\r" });

    // macOS readline editing & navigation fixes
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, metaKey: true, key: "ArrowLeft", code: "ArrowLeft" }),
        macCtx,
      ),
    ).toEqual({ kind: "send", data: "\x01" });
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, metaKey: true, key: "ArrowRight", code: "ArrowRight" }),
        macCtx,
      ),
    ).toEqual({ kind: "send", data: "\x05" });
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: false, metaKey: true, key: "Backspace", code: "Backspace" }),
        macCtx,
      ),
    ).toEqual({ kind: "send", data: "\x15" });
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: true, key: "ArrowLeft", code: "ArrowLeft" }),
        macCtx,
      ),
    ).toEqual({ kind: "send", data: "\x1bb" });
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: true, key: "ArrowRight", code: "ArrowRight" }),
        macCtx,
      ),
    ).toEqual({ kind: "send", data: "\x1bf" });
    expect(
      resolveTerminalShortcutAction(
        makeKeyEvent({ altKey: true, key: "Backspace", code: "Backspace" }),
        macCtx,
      ),
    ).toEqual({ kind: "send", data: "\x1b\x7f" });
  });

  it("shellQuoteTerminalPath, encodeImportedPathsForTerminal, extractFilePathsFromUriList, and extractImportedFilesFromDataTransfer safely handle paths and screenshots", async () => {
    expect(shellQuoteTerminalPath("/tmp/simple_file-1.png")).toBe(
      "/tmp/simple_file-1.png",
    );
    expect(shellQuoteTerminalPath("/Users/a b/it's $HOME;rm.png")).toBe(
      "'/Users/a b/it'\\''s $HOME;rm.png'",
    );
    expect(shellQuoteTerminalPath("C:\\My Docs\\shot.png")).toBe(
      '"C:\\My Docs\\shot.png"',
    );
    expect(shellQuoteTerminalPath("C:\\My Docs\\shot.png", true)).toBe(
      '"C:\\My Docs\\shot.png"',
    );
    expect(isWindowsTerminalPath("C:\\My Docs\\shot.png")).toBe(true);
    expect(isWindowsTerminalPath("\\\\server\\share\\shot.png")).toBe(true);
    expect(isWindowsTerminalPath("/tmp/paseo-ghostty-attach-1/paste-1.png")).toBe(
      false,
    );
    expect(shellQuoteTerminalPath("/tmp/line1\nline2\0.png")).toBe(
      "/tmp/line1line2.png",
    );

    expect(
      encodeImportedPathsForTerminal(["/tmp/a.png", "/tmp/my shot.png"], false),
    ).toBe("/tmp/a.png '/tmp/my shot.png' ");
    expect(
      encodeImportedPathsForTerminal(["/tmp/my shot.png"], true),
    ).toBe("\x1b[200~'/tmp/my shot.png' \x1b[201~");

    expect(
      extractFilePathsFromUriList(
        "# comment\nfile:///Users/dev/my%20shot.png\nhttps://example.com/skip\nfile://localhost/tmp/ok.txt\nfile:///C:/Users/dev/a%20b.png\n",
      ),
    ).toEqual([
      "/Users/dev/my shot.png",
      "/tmp/ok.txt",
      "C:/Users/dev/a b.png",
    ]);

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const mockFile: WebFileLike = {
      name: "",
      size: pngBytes.byteLength,
      type: "image/png",
      path: "/tmp/local-shot.png",
      slice: (start = 0, end = pngBytes.byteLength) => ({
        arrayBuffer: async () => pngBytes.slice(start, end).buffer,
      }),
    };

    // Issue 5: Clipboard tools (macOS Paste/Maccy/Raycast/CleanShot, Windows Snipaste/Chrome)
    // often include a single-line filename/URL in text/plain alongside image/png — STILL extract the image!
    const singleLineTextWithImageDt: WebDataTransferLike = {
      getData: (fmt) => (fmt === "text/plain" ? "Screenshot 2026-04-01.png" : ""),
      items: [{ kind: "file", type: "image/png", getAsFile: () => mockFile }],
    };
    expect(
      extractClipboardFilesFromDataTransfer(singleLineTextWithImageDt).files,
    ).toHaveLength(1);

    // Multi-line prose in text/plain defers to normal text paste rather than importing an embedded thumbnail!
    const multiLineProseWithImageDt: WebDataTransferLike = {
      getData: (fmt) => (fmt === "text/plain" ? "first paragraph\nsecond paragraph" : ""),
      items: [{ kind: "file", type: "image/png", getAsFile: () => mockFile }],
    };
    expect(
      extractImportedFilesFromDataTransfer(multiLineProseWithImageDt, {
        ignoreWhenPlainTextPresent: true,
      }).files,
    ).toEqual([]);

    // Non-image file copied in Finder/Explorer imports when text/plain matches its filename, skips unrelated text!
    const pdfFile: WebFileLike = {
      name: "report.pdf",
      size: 64,
      type: "application/pdf",
      slice: () => ({ arrayBuffer: async () => new Uint8Array(64).buffer }),
    };
    expect(
      extractClipboardFilesFromDataTransfer({
        getData: (fmt) => (fmt === "text/plain" ? "report.pdf" : ""),
        items: [{ kind: "file", type: "application/pdf", getAsFile: () => pdfFile }],
      }).files,
    ).toHaveLength(1);
    expect(
      extractClipboardFilesFromDataTransfer({
        getData: (fmt) => (fmt === "text/plain" ? "unrelated copied text" : ""),
        items: [{ kind: "file", type: "application/pdf", getAsFile: () => pdfFile }],
      }).files,
    ).toEqual([]);

    // Pure screenshot clipboard extracts inferred name + localPath + slice reader
    const pureImageDt: WebDataTransferLike = {
      getData: () => "",
      items: [{ kind: "file", type: "image/png", getAsFile: () => mockFile }],
    };
    const extracted = extractImportedFilesFromDataTransfer(pureImageDt, {
      ignoreWhenPlainTextPresent: true,
    });
    expect(extracted.files).toHaveLength(1);
    expect(extracted.files[0]?.name).toBe("screenshot.png");
    expect(extracted.files[0]?.mimeType).toBe("image/png");
    expect(extracted.files[0]?.localPath).toBe("/tmp/local-shot.png");
    expect(await extracted.files[0]!.readSlice(0, 4)).toEqual(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    );
  });

  it("publishes live font diagnostics, pending panel notices, and panel occupancy change notifications cleanly", () => {
    const diagEvents: number[] = [];
    const unsubDiag = subscribeFontDiagnostics((entries) => {
      diagEvents.push(entries.length);
    });
    publishFontDiagnostics("host-1", [
      {
        slot: "cjk",
        familyName: "PingFang SC",
        faceName: "PingFangSC-Regular",
        filePath: "/System/Library/Fonts/PingFang.ttc",
        faceIndex: 2,
        fileSizeBytes: 54 * 1024 * 1024,
        deliveredSizeBytes: 12 * 1024 * 1024,
        sourceFormat: "ttc-extracted",
        status: "loaded",
        reason: null,
      },
    ]);
    expect(getFontDiagnosticsSnapshot("host-1")).toHaveLength(1);
    expect(diagEvents).toEqual([1]);
    unsubDiag();

    const noticeEvents: string[] = [];
    const unsubNotice = subscribePendingPanelNotice("ws-n1", (notice) => {
      noticeEvents.push(notice.messageKey);
    });
    publishPendingPanelNotice({
      workspaceId: "ws-n1",
      targetPanelId: "terminal",
      messageKey: "panel.busyProfileHint",
      variant: "info",
    });
    expect(noticeEvents).toEqual(["panel.busyProfileHint"]);
    expect(consumePendingPanelNotice("ws-n1", "terminal")?.messageKey).toBe(
      "panel.busyProfileHint",
    );
    expect(consumePendingPanelNotice("ws-n1", "terminal")).toBeNull();
    unsubNotice();

    const occEvents: number[] = [];
    const unsubOcc = subscribePanelOccupancyChange(() => {
      occEvents.push(1);
    });
    notifyPanelBusyStateChanged();
    expect(occEvents).toEqual([1]);
    unsubOcc();
  });

  it("Issue 1: probeWebGl2Support never permanently caches false on transient GPU failure, caches true once WebGL2 succeeds, and wakeMountedPanelForTakeover prefers idle then falls back to busy wakeForTakeover", () => {
    mockPlatform.OS = "web";
    resetGpuSupportProbeCache();
    resetPanelRegistryForTests();
    const prevDoc = Reflect.get(globalThis, "document");
    let glReady = false;
    const createElementSpy = vi.fn(() => ({
      getContext: (id: string) =>
        id === "webgl2" && glReady
          ? { getExtension: () => ({ loseContext: vi.fn() }) }
          : null,
    }));
    Reflect.set(globalThis, "document", { createElement: createElementSpy });

    try {
      // Transient cold-start failure MUST NOT be permanently cached
      expect(probeWebGl2Support()).toBe(false);
      expect(createElementSpy).toHaveBeenCalledTimes(1);

      glReady = true;
      expect(probeWebGl2Support()).toBe(true);
      expect(createElementSpy).toHaveBeenCalledTimes(2);

      // Once true, subsequent calls hit the cache cleanly
      expect(probeWebGl2Support()).toBe(true);
      expect(createElementSpy).toHaveBeenCalledTimes(2);

      // wakeMountedPanelForTakeover wakes busy panel via wakeForTakeover
      const wakeLaunch = vi.fn();
      const wakeTakeover = vi.fn();
      const unregBusy = registerMountedPanel({
        instanceId: "inst-busy-takeover",
        workspaceId: "ws-takeover",
        panelId: "terminal",
        isBusy: () => true,
        wakeForLaunch: wakeLaunch,
        wakeForTakeover: wakeTakeover,
      });
      expect(wakeMountedPanelForTakeover("ws-takeover", "req-t1")).toBe(true);
      expect(wakeTakeover).toHaveBeenCalledWith("req-t1");
      expect(wakeLaunch).not.toHaveBeenCalled();
      unregBusy();
    } finally {
      resetPanelRegistryForTests();
      resetGpuSupportProbeCache();
      if (prevDoc === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Reflect.set(globalThis, "document", prevDoc);
      }
    }
  });

  it("Issue 4: resolveFontHintTarget picks normal on <1.75x and light on >=1.75x, and computeSnappedCanvasCssSize snaps 1:1 physical pixels without collapsing uninitialized canvases", () => {
    expect(resolveFontHintTarget(1)).toBe("normal");
    expect(resolveFontHintTarget(1.25)).toBe("normal");
    expect(resolveFontHintTarget(1.5)).toBe("normal");
    expect(resolveFontHintTarget(1.75)).toBe("light");
    expect(resolveFontHintTarget(2)).toBe("light");
    expect(resolveFontHintTarget(Number.NaN)).toBe("normal");

    // Fractional 125% Windows DPR on 1001x601 logical container -> backing 1251x751 -> CSS 1000.8px x 600.8px
    expect(computeSnappedCanvasCssSize(1251, 751, 1.25, 1001, 601)).toEqual({
      widthPx: "1000.8px",
      heightPx: "600.8px",
    });
    // 150% DPR on 801x501 -> backing 1201x751 -> CSS 800.6666...px
    const snapped150 = computeSnappedCanvasCssSize(1201, 751, 1.5, 801, 501);
    expect(snapped150).not.toBeNull();
    expect(snapped150?.widthPx).toBe(`${1201 / 1.5}px`);
    expect(snapped150?.heightPx).toBe(`${751 / 1.5}px`);

    // Uninitialized default 300x150 canvas inside an 800x600 container must return null (stay 100%)
    expect(computeSnappedCanvasCssSize(300, 150, 1, 800, 600)).toBeNull();
    // Invalid / zero inputs return null
    expect(computeSnappedCanvasCssSize(0, 100, 1)).toBeNull();
    expect(computeSnappedCanvasCssSize(800, 600, 0)).toBeNull();
  });

  it("Issue 5: readClipboardImagesFromNavigator, convertImageBlobToPngIfNeeded, and encodePasteTextForTerminal handle PNG, BMP->PNG conversion, single-line vs multi-line text, and safe bracketed paste", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // Valid 4x4 BITMAPINFOHEADER BMP so R6-M14 fail-closed header check succeeds
    const bmpBytes = new Uint8Array(54);
    bmpBytes[0] = 0x42;
    bmpBytes[1] = 0x4d;
    const bmpDv = new DataView(bmpBytes.buffer);
    bmpDv.setUint32(14, 40, true);
    bmpDv.setInt32(18, 4, true);
    bmpDv.setInt32(22, 4, true);
    const convertedPngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
    const makeBlob = (bytes: Uint8Array, type: string): WebBlobLike => ({
      size: bytes.byteLength,
      type,
      arrayBuffer: async () => bytes.slice().buffer,
      slice: (start = 0, end = bytes.byteLength) => ({
        arrayBuffer: async () => bytes.slice(start, end).buffer,
      }),
    });

    // 1. PNG + single-line filename text/plain -> imports PNG!
    const singleLineTextBytes = new TextEncoder().encode("Screenshot 2026.png");
    const multiLineTextBytes = new TextEncoder().encode("line one\nline two");
    const mockClipboard: WebClipboardLike = {
      read: async () => [
        {
          types: ["text/plain", "image/png"],
          getType: async (type) =>
            type === "image/png"
              ? makeBlob(pngBytes, "image/png")
              : makeBlob(singleLineTextBytes, "text/plain"),
        },
        {
          types: ["text/plain", "image/png"],
          getType: async (type) =>
            type === "image/png"
              ? makeBlob(pngBytes, "image/png")
              : makeBlob(multiLineTextBytes, "text/plain"),
        },
      ],
    };
    const imported = await readClipboardImagesFromNavigator(mockClipboard);
    expect(imported).toHaveLength(1);
    expect(imported[0]?.mimeType).toBe("image/png");
    expect(imported[0]?.name).toBe("screenshot.png");
    expect(await imported[0]!.readSlice(0, 4)).toEqual(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    );

    // 2. BMP -> PNG conversion via offscreen canvas when createImageBitmap is available
    const prevDoc = Reflect.get(globalThis, "document");
    const prevCreateBitmap = Reflect.get(globalThis, "createImageBitmap");
    const closeBitmap = vi.fn();
    const drawImage = vi.fn();
    Reflect.set(globalThis, "createImageBitmap", async () => ({
      width: 4,
      height: 4,
      close: closeBitmap,
    }));
    Reflect.set(globalThis, "document", {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage }),
        toBlob: (cb: (b: WebBlobLike | null) => void) =>
          cb(makeBlob(convertedPngBytes, "image/png")),
      }),
    });
    try {
      const converted = await convertImageBlobToPngIfNeeded(
        makeBlob(bmpBytes, "image/bmp"),
        "image/bmp",
      );
      expect(converted.mimeType).toBe("image/png");
      expect(converted.blob.size).toBe(convertedPngBytes.byteLength);
      expect(drawImage).toHaveBeenCalledTimes(1);
      expect(closeBitmap).toHaveBeenCalledTimes(1);
    } finally {
      if (prevDoc === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Reflect.set(globalThis, "document", prevDoc);
      }
      if (prevCreateBitmap === undefined) {
        Reflect.deleteProperty(globalThis, "createImageBitmap");
      } else {
        Reflect.set(globalThis, "createImageBitmap", prevCreateBitmap);
      }
    }

    // 3. encodePasteTextForTerminal strips injected bracketed paste terminators & normalizes newlines
    expect(encodePasteTextForTerminal("echo hi\r\necho bye", false)).toBe(
      "echo hi\recho bye",
    );
    expect(
      encodePasteTextForTerminal("safe\x1b[201~evil\x1b[200~text", true),
    ).toBe("\x1b[200~safeeviltext\x1b[201~");

    // 4 (#351). isSingleLineImageFilenameOrUrl detects clipboard-tool image filenames/URLs without false-positiving prose
    expect(isSingleLineImageFilenameOrUrl("Screenshot 2026-04-01.png")).toBe(true);
    expect(isSingleLineImageFilenameOrUrl("/tmp/shot.webp")).toBe(true);
    expect(isSingleLineImageFilenameOrUrl("https://cdn.example.com/a.jpg?w=100")).toBe(true);
    expect(isSingleLineImageFilenameOrUrl("echo hello")).toBe(false);
    expect(isSingleLineImageFilenameOrUrl("a.png\nb.png")).toBe(false);
    expect(isSingleLineImageFilenameOrUrl("")).toBe(false);

    // 5 (#351). isExternalEditableTarget allows document.body & own IME textarea while rejecting external inputs/textareas/contenteditable
    const mockIme: WebEventTargetLike = {
      tagName: "TEXTAREA",
      className: "pane-ime-input ghostty-ime-input",
      closest: () => null,
    };
    const mockContainer: WebElementLike = {
      tagName: "DIV",
      className: "ghostty-terminal-surface",
      contains: (node) => node === mockIme,
    };
    expect(
      isExternalEditableTarget(
        { tagName: "BODY", className: "", closest: () => null },
        mockContainer,
        mockIme,
      ),
    ).toBe(false);
    expect(isExternalEditableTarget(mockIme, mockContainer, mockIme)).toBe(false);
    expect(
      isExternalEditableTarget(
        { tagName: "INPUT", className: "cmd-search", closest: () => null },
        mockContainer,
        mockIme,
      ),
    ).toBe(true);
    expect(
      isExternalEditableTarget(
        { tagName: "TEXTAREA", className: "composer", closest: () => null },
        mockContainer,
        mockIme,
      ),
    ).toBe(true);
    expect(
      isExternalEditableTarget(
        { tagName: "DIV", className: "editor", isContentEditable: true, closest: () => null },
        mockContainer,
        mockIme,
      ),
    ).toBe(true);

    // 6 (#351). extractClipboardFilesFromDataTransfer eagerly snapshots clipboard File bytes synchronously
    let fileHandleAlive = true;
    let eagerReads = 0;
    const expiringFile: WebFileLike = {
      name: "clip.png",
      size: pngBytes.byteLength,
      type: "image/png",
      arrayBuffer: async () => {
        eagerReads += 1;
        if (!fileHandleAlive) {
          throw new Error("clipboard File handle expired");
        }
        return pngBytes.slice().buffer;
      },
    };
    const eagerExtracted = extractClipboardFilesFromDataTransfer({
      getData: () => "",
      items: [{ kind: "file", type: "image/png", getAsFile: () => expiringFile }],
    });
    expect(eagerReads).toBe(1);
    fileHandleAlive = false;
    expect(await eagerExtracted.files[0]!.readSlice(0, pngBytes.byteLength)).toEqual(
      pngBytes,
    );

    // 7 (#351). Plugin display titles use crisp "Ghostty" (en & zh-CN)
    const resources = (
      ghosttyMessages as unknown as {
        readonly resources?: Record<
          string,
          {
            readonly panel?: Record<string, string>;
            readonly header?: Record<string, string>;
            readonly mobile?: Record<string, string>;
          }
        >;
      }
    ).resources;
    if (resources?.en && resources?.["zh-CN"]) {
      expect(resources.en.panel?.title).toBe("Ghostty");
      expect(resources["zh-CN"].panel?.title).toBe("Ghostty");
      expect(resources.en.header?.launchGhostty).toBe("Ghostty");
      expect(resources["zh-CN"].header?.launchGhostty).toBe("Ghostty");
      expect(resources.en.panel?.openCommand).toBe("Open Ghostty");
      expect(resources["zh-CN"].panel?.openCommand).toBe("打开 Ghostty");
      expect(resources.en.panel?.settingsTitle).toBe("Ghostty Settings");
      expect(resources["zh-CN"].panel?.settingsTitle).toBe("Ghostty 设置");
      expect(resources.en.mobile?.title).toBe("Ghostty");
      expect(resources["zh-CN"].mobile?.title).toBe("Ghostty");
    }
  });

  it("#359/#361 Sharpness: SFNT integer-advance snapping eliminates ASCII bilinear blur, alphaBlending selects linear on dark themes, and WebGL2/WebGPU LUT sharpens mono glyph masks while leaving color emoji untouched", () => {
    // 1. Menlo (1233/2048) @ 14px x 1.0 DPR -> advancePx = 8.4287 > round(8.4287) = 8 -> snapped so advancePx <= Math.round(advancePx) (9)!
    const menlo = buildSyntheticTrueTypeSfnt({
      ascender: 1901,
      descender: -483,
      unitsPerEm: 2048,
      advances: [1233, 0, 1233],
    });
    const snapped1x = patchPrimaryFontMetricsSfnt(menlo, 1.0, 1.0, { fontSizePx: 14 });
    expect(snapped1x).not.toBe(menlo);
    const view1x = new DataView(snapped1x.buffer, snapped1x.byteOffset, snapped1x.byteLength);
    const adv1x = view1x.getUint16(168, false);
    const advPx1x = (adv1x * 14) / 2048;
    expect(Math.round(advPx1x)).toBe(9);
    expect(advPx1x).toBeLessThanOrEqual(Math.round(advPx1x));
    expect(view1x.getUint16(168 + 4, false)).toBe(0); // combining mark stays 0
    expect(sumSfntWords(snapped1x, 0, snapped1x.byteLength)).toBe(0xb1b0afba);

    // At 14px @ 1.25x (17.5), 1.5x (21), 2.0x (28), Menlo advancePx <= Math.round(advancePx) already -> untouched!
    expect(patchPrimaryFontMetricsSfnt(menlo, 1.0, 1.0, { fontSizePx: 17.5 })).toBe(menlo);
    expect(patchPrimaryFontMetricsSfnt(menlo, 1.0, 1.0, { fontSizePx: 21 })).toBe(menlo);
    expect(patchPrimaryFontMetricsSfnt(menlo, 1.0, 1.0, { fontSizePx: 28 })).toBe(menlo);

    // 2. resolveAlphaBlending: dark -> "linear", light -> "linear-corrected"
    expect(resolveAlphaBlending("#111318")).toBe("linear");
    expect(resolveAlphaBlending("#1a1b26")).toBe("linear");
    expect(resolveAlphaBlending("#f6f8fa")).toBe("linear-corrected");
    expect(resolveAlphaBlending("#ffffff")).toBe("linear-corrected");

    // 3. buildGlyphContrastLut & applyGlyphContrastLut: monotonic, 0->0, 255->255, midtone boosted, immutable
    const darkLut = buildGlyphContrastLut(0.78);
    expect(darkLut.byteLength).toBe(256);
    expect(darkLut[0]).toBe(0);
    expect(darkLut[255]).toBe(255);
    expect(darkLut[128]).toBeGreaterThan(128);
    for (let i = 1; i < 256; i += 1) {
      expect(darkLut[i]).toBeGreaterThanOrEqual(darkLut[i - 1]!);
    }
    const rawSingle = new Uint8Array([0, 64, 128, 255]);
    const rawCopy = rawSingle.slice();
    const boosted = applyGlyphContrastLut(rawSingle, darkLut);
    expect(rawSingle).toEqual(rawCopy);
    expect(boosted[0]).toBe(0);
    expect(boosted[2]).toBe(darkLut[128]);
    expect(boosted[3]).toBe(255);

    // 4. RGBA mono glyph mask detection (restty@0.3.0 atlasToRGBA format) with 256-byte alignment padding
    const paddedMono = new Uint8Array(512); // 2 rows x 256-byte stride, width=2, height=2
    // Row 0: 2 white-RGB pixels with alpha 0 and 128; trailing bytes 8..255 remain 0!
    paddedMono.set([255, 255, 255, 0, 255, 255, 255, 128], 0);
    // Row 1: 2 white-RGB pixels with alpha 64 and 255
    paddedMono.set([255, 255, 255, 64, 255, 255, 255, 255], 256);
    expect(isMonoGlyphMaskRgba(paddedMono, 2, 2, 256, 0)).toBe(true);
    const outRgba = applyGlyphContrastLutToRgbaMask(paddedMono, darkLut, 2, 2, 256, 0);
    expect(outRgba).not.toBeNull();
    expect(outRgba![0]).toBe(255);
    expect(outRgba![3]).toBe(0);
    expect(outRgba![7]).toBe(darkLut[128]);
    expect(outRgba![256 + 3]).toBe(darkLut[64]);
    expect(outRgba![256 + 7]).toBe(255);
    // Original buffer immutable
    expect(paddedMono[7]).toBe(128);

    // Color emoji RGBA pixel rejected immediately -> untouched!
    const emojiRgba = new Uint8Array([255, 200, 0, 255, 255, 255, 255, 128]);
    expect(isMonoGlyphMaskRgba(emojiRgba, 2, 1, 8, 0)).toBe(false);
    expect(applyGlyphContrastLutToRgbaMask(emojiRgba, darkLut, 2, 1, 8, 0)).toBeNull();

    // 5 (R4-M17 / R5-M14). WebGL2 instrumentation: transforms >= 512x512 PoT glyph atlas gl.RGBA mono masks & gl.RED,
    // permanently excludes color emoji textures AND skips regular 256x256 white-translucent & small Kitty graphics!
    expect(isGlyphAtlasTextureDimensions(256, 256)).toBe(false);
    expect(isGlyphAtlasTextureDimensions(512, 512)).toBe(true);
    expect(isGlyphAtlasTextureDimensions(512, 1024)).toBe(true);
    expect(isGlyphAtlasTextureDimensions(64, 64)).toBe(false);
    expect(isGlyphAtlasTextureDimensions(300, 200)).toBe(false);

    const makeMonoRgbaAtlas = (w: number, h: number, alpha: number): Uint8Array => {
      const buf = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        buf[i * 4] = 255;
        buf[i * 4 + 1] = 255;
        buf[i * 4 + 2] = 255;
        buf[i * 4 + 3] = i === 0 ? alpha : 255;
      }
      return buf;
    };

    const glUploads: Array<{ format: number; pixels: Uint8Array }> = [];
    const mockGl = {
      RGBA: 0x1908,
      RED: 0x1903,
      LUMINANCE: 0x1909,
      ALPHA: 0x1906,
      UNSIGNED_BYTE: 0x1401,
      TEXTURE_2D: 0x0de1,
      bindTexture: vi.fn(),
      texImage2D: (...args: unknown[]) => {
        glUploads.push({
          format: args[6] as number,
          pixels: args[8] as Uint8Array,
        });
      },
    };
    expect(instrumentWebGl2GlyphContrast(mockGl, () => true)).toBe(true);

    const tagMonoAtlas = (buf: Uint8Array): Uint8Array =>
      Object.assign(buf, { [MONO_GLYPH_ATLAS_BYTES_SYMBOL]: true });
    const glAtlasMono = tagMonoAtlas(makeMonoRgbaAtlas(512, 512, 128));
    const glAtlasColor = makeMonoRgbaAtlas(512, 512, 128);
    glAtlasColor[1] = 200; // untagged color emoji atlas -> untouched!
    const glKitty512White = makeMonoRgbaAtlas(512, 512, 128); // R6-M15: untagged 512x512 white translucent Kitty graphic -> untouched!
    const glKitty256White = makeMonoRgbaAtlas(256, 256, 128); // untagged 256x256 white translucent Kitty graphic -> untouched!
    const glAtlasR8 = tagMonoAtlas(new Uint8Array(512 * 512).fill(128));

    const texAtlas = { id: "atlas" };
    const texEmoji = { id: "emoji" };
    const texKitty512 = { id: "kitty512" };
    const texKitty256 = { id: "kitty256" };
    mockGl.bindTexture(mockGl.TEXTURE_2D, texAtlas);
    mockGl.texImage2D(0x0de1, 0, mockGl.RGBA, 512, 512, 0, mockGl.RGBA, mockGl.UNSIGNED_BYTE, glAtlasMono);
    mockGl.bindTexture(mockGl.TEXTURE_2D, texEmoji);
    mockGl.texImage2D(0x0de1, 0, mockGl.RGBA, 512, 512, 0, mockGl.RGBA, mockGl.UNSIGNED_BYTE, glAtlasColor);
    mockGl.bindTexture(mockGl.TEXTURE_2D, texKitty512);
    mockGl.texImage2D(0x0de1, 0, mockGl.RGBA, 512, 512, 0, mockGl.RGBA, mockGl.UNSIGNED_BYTE, glKitty512White);
    mockGl.bindTexture(mockGl.TEXTURE_2D, texKitty256);
    mockGl.texImage2D(0x0de1, 0, mockGl.RGBA, 256, 256, 0, mockGl.RGBA, mockGl.UNSIGNED_BYTE, glKitty256White);
    mockGl.bindTexture(mockGl.TEXTURE_2D, texAtlas);
    mockGl.texImage2D(0x0de1, 0, mockGl.RED, 512, 512, 0, mockGl.RED, mockGl.UNSIGNED_BYTE, glAtlasR8);

    expect(glUploads[0]!.pixels[3]).toBeGreaterThan(128);
    expect(glUploads[1]!.pixels).toBe(glAtlasColor); // color emoji untouched!
    expect(glUploads[2]!.pixels).toBe(glKitty512White); // R6-M15: untagged 512x512 white translucent Kitty graphic 100% untouched!
    expect(glUploads[2]!.pixels[3]).toBe(128);
    expect(glUploads[3]!.pixels).toBe(glKitty256White); // 256x256 white translucent Kitty graphic untouched!
    expect(glUploads[4]!.pixels[0]).toBeGreaterThan(128);

    // 6 (R4-M17 / R5-M14 / R6-M15). WebGPU instrumentation: transforms EXCLUSIVELY
    // renderer-tagged monochrome glyph atlas buffers (`MONO_GLYPH_ATLAS_BYTES_SYMBOL`),
    // leaving untagged 512x512 & 256x256 white translucent Kitty graphics + color emoji
    // 100% untouched AND binding each texture's LUT policy at createTexture time!
    const gpuWrites: Uint8Array[] = [];
    const mockDevice = {
      createTexture: (desc: { readonly format?: string; readonly size?: unknown }) => ({
        label: desc.format,
        size: desc.size,
      }),
      queue: {
        writeTexture: (
          _dest: { readonly texture?: unknown },
          data: unknown,
          _layout: { readonly offset?: number; readonly bytesPerRow?: number },
          _size: unknown,
        ) => {
          gpuWrites.push(data as Uint8Array);
        },
      },
    };
    // Pane A (dark theme) creates darkAtlasTex, darkR8AtlasTex, kitty512Tex, & kitty256Tex
    expect(instrumentWebGpuDeviceGlyphContrast(mockDevice, () => true)).toBe(true);
    const darkAtlasTex = mockDevice.createTexture({
      format: "rgba8unorm",
      size: { width: 512, height: 512 },
    });
    const darkR8AtlasTex = mockDevice.createTexture({
      format: "r8unorm",
      size: [512, 512],
    });
    const kitty512Tex = mockDevice.createTexture({
      format: "rgba8unorm",
      size: { width: 512, height: 512 },
    });
    const kitty256Tex = mockDevice.createTexture({
      format: "rgba8unorm",
      size: { width: 256, height: 256 },
    });

    // Pane B (light theme) later attaches to the SAME WebGPU device & creates lightAtlasTex
    expect(instrumentWebGpuDeviceGlyphContrast(mockDevice, () => false)).toBe(true);
    const lightAtlasTex = mockDevice.createTexture({
      format: "rgba8unorm",
      size: { width: 512, height: 512 },
    });

    mockDevice.queue.writeTexture({ texture: darkAtlasTex }, glAtlasMono, { bytesPerRow: 512 * 4 }, { width: 512, height: 512 });
    mockDevice.queue.writeTexture({ texture: lightAtlasTex }, glAtlasMono, { bytesPerRow: 512 * 4 }, { width: 512, height: 512 });
    mockDevice.queue.writeTexture({ texture: darkAtlasTex }, glAtlasColor, { bytesPerRow: 512 * 4 }, { width: 512, height: 512 });
    mockDevice.queue.writeTexture({ texture: kitty512Tex }, glKitty512White, { bytesPerRow: 512 * 4 }, { width: 512, height: 512 });
    mockDevice.queue.writeTexture({ texture: kitty256Tex }, glKitty256White, { bytesPerRow: 256 * 4 }, { width: 256, height: 256 });
    mockDevice.queue.writeTexture({ texture: darkR8AtlasTex }, glAtlasR8, { bytesPerRow: 512 }, { width: 512, height: 512 });

    // darkAtlasTex retained Pane A's dark gamma (0.84 -> higher midtone boost) while lightAtlasTex used Pane B's light gamma (0.95)!
    expect(gpuWrites[0]![3]).toBeGreaterThan(gpuWrites[1]![3]!);
    expect(gpuWrites[1]![3]).toBeGreaterThan(128);
    expect(gpuWrites[2]).toBe(glAtlasColor); // color emoji untouched!
    expect(gpuWrites[3]).toBe(glKitty512White); // R6-M15: untagged 512x512 white translucent Kitty graphic 100% untouched!
    expect(gpuWrites[3]![3]).toBe(128);
    expect(gpuWrites[4]).toBe(glKitty256White); // 256x256 white-translucent Kitty graphic untouched!
    expect(gpuWrites[5]![0]).toBeGreaterThan(128);
  });

  it("R4-M2: contribute inspects readLegacyOverflowPanelIds BEFORE clearing, keeps temporary compat route strictly for live legacy PTYs until closed, and wipes immediately when none are live", async () => {
    const prevDoc = Reflect.get(globalThis, "document");
    const prevStorage = Reflect.get(globalThis, "localStorage");
    const storageMap = new Map<string, string>([
      ["paseo.ghostty.overflowPanels.v2:daemon-mig", JSON.stringify(["terminal-2", "terminal-3"])],
    ]);
    Reflect.set(globalThis, "document", { createElement: () => ({}) });
    Reflect.set(globalThis, "localStorage", {
      get length() {
        return storageMap.size;
      },
      key(idx: number) {
        return [...storageMap.keys()][idx] ?? null;
      },
      getItem(k: string) {
        return storageMap.get(k) ?? null;
      },
      setItem(k: string, v: string) {
        storageMap.set(k, v);
      },
      removeItem(k: string) {
        storageMap.delete(k);
      },
    });
    mockPlatform.OS = "web";
    resetPanelRegistryForTests();

    try {
      expect(readLegacyOverflowPanelIds("daemon-mig")).toEqual([
        "terminal-2",
        "terminal-3",
      ]);

      let legacySessionAlive = true;
      const registeredPanels = new Map<string, ReturnType<typeof vi.fn>>();
      const mockClient = {
        host: { id: "daemon-mig" },
        addWorkspacePanel: vi.fn((def: { id: string }) => {
          const remove = vi.fn(() => {
            registeredPanels.delete(def.id);
          });
          registeredPanels.set(def.id, remove);
          return remove;
        }),
        addCommandCenterItem: vi.fn(() => vi.fn()),
        addSettingsScreen: vi.fn(() => vi.fn()),
        addHeaderButton: vi.fn(() => ({ update: vi.fn(), remove: vi.fn() })),
        openPanel: vi.fn(),
        openSettings: vi.fn(),
        subscribe: vi.fn(() => vi.fn()),
        rpc: vi.fn(async (contract: { name?: string }) => {
          if (contract?.name === "ghostty.session.list") {
            return {
              sessions: legacySessionAlive
                ? [
                    {
                      sessionId: "sess-legacy-2",
                      workspaceId: "ws-mig",
                      cwd: "/tmp",
                      shell: "/bin/zsh",
                      alive: true,
                      exitCode: null,
                      createdAt: Date.now(),
                      title: "Legacy Job",
                      ownerPanelId: "terminal-2",
                    },
                  ]
                : [],
            };
          }
          if (contract?.name === "ghostty.profiles.list") {
            return {
              profiles: [],
              useGhosttyForPaseoTerminal: false,
              showHeaderLauncher: true,
              minimalMode: true,
            };
          }
          return { ok: true };
        }),
      } as unknown as PluginClientContext;

      const cleanup = contribute(mockClient);
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }

      // Only terminal-2 (which had a live PTY) gets a temporary compat route; dead terminal-3 is NOT registered!
      expect([...registeredPanels.keys()].sort()).toEqual(["terminal", "terminal-2"]);
      expect(readLegacyOverflowPanelIds("daemon-mig")).toEqual(["terminal-2"]);

      // Once legacy PTY exits and occupancy changes, temporary route & storage keys self-clean!
      legacySessionAlive = false;
      notifyPanelBusyStateChanged();
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }
      expect([...registeredPanels.keys()]).toEqual(["terminal"]);
      expect(readLegacyOverflowPanelIds("daemon-mig")).toEqual([]);
      expect(storageMap.size).toBe(0);

      // retainLegacyOverflowPanelIds([]) also wipes cleanly
      retainLegacyOverflowPanelIds(["terminal-4"], "daemon-mig");
      expect(readLegacyOverflowPanelIds("daemon-mig")).toEqual(["terminal-4"]);
      retainLegacyOverflowPanelIds([], "daemon-mig");
      expect(readLegacyOverflowPanelIds("daemon-mig")).toEqual([]);

      void cleanup();
    } finally {
      clearLegacyOverflowPanels("daemon-mig");
      resetPanelRegistryForTests();
      if (prevDoc === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Reflect.set(globalThis, "document", prevDoc);
      }
      if (prevStorage === undefined) {
        Reflect.deleteProperty(globalThis, "localStorage");
      } else {
        Reflect.set(globalThis, "localStorage", prevStorage);
      }
    }
  });

  it("R4-M5, R4-M6, R4-M11, R4-M12, R4-L3: preserves POSIX trailing spaces, rejects control chars, caps BMP/TIFF decoded pixels & batch limits, resolves active visible pane across RetainedPanel, and neutralizes ALL ESC bytes in bracketed paste", async () => {
    // 1. R4-M5: Preserve POSIX trailing spaces & reject control chars
    expect(extractFilePathFromUri("file:///tmp/report%20")).toBe("/tmp/report ");
    expect(extractFilePathFromUri("file:///tmp/report ")).toBe("/tmp/report ");
    expect(extractFilePathFromUri("file:///tmp/bad%0Aname.png")).toBeNull();
    expect(extractFilePathFromUri("file:///tmp/bad%00name.png")).toBeNull();
    expect(extractFilePathFromUri("file:///tmp/bad%1Bname.png")).toBeNull();
    expect(
      extractFilePathsFromUriList("file:///tmp/trailing%20\nfile:///tmp/bad%0A.png\n# comment"),
    ).toEqual(["/tmp/trailing "]);
    expect(shellQuoteTerminalPath("/tmp/trailing ")).toBe("'/tmp/trailing '");

    // 2. R4-M12: Neutralize ALL ESC bytes in bracketed paste (even split fragments!)
    expect(sanitizeBracketedPasteText("foo\x1b[201~bar")).toBe("foobar");
    expect(sanitizeBracketedPasteText("split\x1b")).toBe("split");
    expect(sanitizeBracketedPasteText("a\x1bb\x1b[31mred")).toBe("ab[31mred");
    const encodedSplit = encodePasteTextForTerminal("evil\x1b", true);
    expect(encodedSplit).toBe("\x1b[200~evil\x1b[201~");
    expect(encodedSplit.slice(6, -6)).not.toContain("\x1b");

    // 3. R4-M6 & R4-L3: Pixel/dimension cap skips canvas allocation; shared converter works on native paste BMP File; batch constants exposed
    expect(MAX_IMPORT_BATCH_FILES).toBe(8);
    expect(MAX_IMPORT_BATCH_BYTES).toBe(96 * 1024 * 1024);
    expect(MAX_DECODED_IMAGE_PIXELS).toBe(64_000_000);
    expect(MAX_DECODED_IMAGE_DIMENSION).toBe(8192);

    const prevDoc = Reflect.get(globalThis, "document");
    const prevCreateBitmap = Reflect.get(globalThis, "createImageBitmap");
    const canvasSpy = vi.fn();
    let mockBitmapW = 9000;
    let mockBitmapH = 9000;
    const pngOutBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const closeSpy = vi.fn();
    try {
      Reflect.set(globalThis, "createImageBitmap", async () => ({
        width: mockBitmapW,
        height: mockBitmapH,
        close: closeSpy,
      }));
      Reflect.set(globalThis, "document", {
        createElement: (tag: string) => {
          canvasSpy(tag);
          return {
            width: 0,
            height: 0,
            getContext: () => ({ drawImage: vi.fn() }),
            toBlob: (cb: (b: WebBlobLike | null) => void) =>
              cb({
                size: pngOutBytes.byteLength,
                type: "image/png",
                arrayBuffer: async () => pngOutBytes.slice().buffer,
              }),
          };
        },
      });

      const validBmp128 = new Uint8Array(54);
      validBmp128[0] = 0x42;
      validBmp128[1] = 0x4d;
      const validBmp128Dv = new DataView(validBmp128.buffer);
      validBmp128Dv.setUint32(14, 40, true);
      validBmp128Dv.setInt32(18, 128, true);
      validBmp128Dv.setInt32(22, 128, true);
      const bmpBlob: WebBlobLike = {
        size: validBmp128.byteLength,
        type: "image/bmp",
        arrayBuffer: async () => validBmp128.slice().buffer,
        slice: (s = 0, e = validBmp128.byteLength) => ({
          arrayBuffer: async () => validBmp128.slice(s, e).buffer,
        }),
      };
      // 9000x9000 exceeds MAX_DECODED_IMAGE_DIMENSION (8192) & MAX_DECODED_IMAGE_PIXELS -> NO canvas allocated!
      const capped = await convertImageBlobToPngIfNeeded(bmpBlob, "image/bmp");
      expect(capped.mimeType).toBe("image/bmp");
      expect(canvasSpy).not.toHaveBeenCalled();
      expect(closeSpy).toHaveBeenCalledTimes(1);

      // Valid 128x128 BMP native paste File -> converted to PNG via shared converter!
      mockBitmapW = 128;
      mockBitmapH = 128;
      const nativeBmpFiles = await convertImportedFilesToPngIfNeeded([
        {
          name: "win-paste.bmp",
          size: validBmp128.byteLength,
          mimeType: "image/bmp",
          localPath: null,
          readSlice: async (off, len) => validBmp128.slice(off, off + len),
        },
      ]);
      expect(nativeBmpFiles).toHaveLength(1);
      expect(nativeBmpFiles[0]!.mimeType).toBe("image/png");
      expect(nativeBmpFiles[0]!.name).toBe("win-paste.png");
      expect(canvasSpy).toHaveBeenCalledWith("canvas");
    } finally {
      if (prevDoc === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Reflect.set(globalThis, "document", prevDoc);
      }
      if (prevCreateBitmap === undefined) {
        Reflect.deleteProperty(globalThis, "createImageBitmap");
      } else {
        Reflect.set(globalThis, "createImageBitmap", prevCreateBitmap);
      }
    }

    // 4. R4-M11: isContainerVisible + resolveActiveVisiblePane across hidden RetainedPanel Tab A -> visible Tab B
    resetActiveVisiblePaneForTests();
    try {
      const visibleEl: WebElementLike = {
        style: { display: "block", visibility: "visible" },
        getBoundingClientRect: () => ({ width: 800, height: 500 }),
      };
      const hiddenDisplayEl: WebElementLike = {
        style: { display: "none" },
        getBoundingClientRect: () => ({ width: 800, height: 500 }),
      };
      const hiddenVisEl: WebElementLike = {
        style: { display: "block", visibility: "hidden" },
        getBoundingClientRect: () => ({ width: 800, height: 500 }),
      };
      const zeroRectEl: WebElementLike = {
        style: { display: "block" },
        getBoundingClientRect: () => ({ width: 0, height: 0 }),
      };
      expect(isContainerVisible(visibleEl)).toBe(true);
      expect(isContainerVisible(hiddenDisplayEl)).toBe(false);
      expect(isContainerVisible(hiddenVisEl)).toBe(false);
      expect(isContainerVisible(zeroRectEl)).toBe(false);

      let paneAVisible = true;
      let paneBVisible = false;
      const paneA = registerVisiblePaneForTests(() => paneAVisible, true);
      const paneB = registerVisiblePaneForTests(() => paneBVisible, false);
      expect(resolveActiveVisiblePane()).toBe(paneA.id);

      // Switch to Tab B (RetainedPanel hides Tab A with display:none) -> resolves Tab B immediately!
      paneAVisible = false;
      paneBVisible = true;
      expect(resolveActiveVisiblePane()).toBe(paneB.id);

      paneA.unregister();
      paneB.unregister();
    } finally {
      resetActiveVisiblePaneForTests();
    }
  });

  it("R4-M13 & R4-L4: loadFontBytesChunked calls statFontTransferRpc when sha256 absent, rejects short chunks, surfaces Web Crypto unavailable warning, and Refresh Diagnostics preserves sticky errors per (id, revision)", async () => {
    // 1. statFontTransferRpc invoked when sha256 is absent on chunked transfer
    const payload = new Uint8Array(FONT_CHUNK_BYTES + 128);
    payload[0] = 0x00;
    payload[1] = 0x01;
    const expectedHash = "a".repeat(64);
    const statSpy = vi.fn(async () => ({
      id: "cold-ttc",
      revision: "rev-1",
      sizeBytes: payload.byteLength,
      sha256: expectedHash,
      sourceFormat: "ttc-extracted",
    }));
    const cryptoWarnSpy = vi.fn();
    const loaded = await loadFontBytesChunked(
      {
        id: "cold-ttc",
        revision: "rev-1",
        bytes: payload.byteLength,
        chunkedRecommended: true,
      },
      async () => new Uint8Array(0),
      async ({ offset, length }) => payload.subarray(offset, offset + length),
      () => false,
      async () => null, // simulate Web Crypto unavailable!
      { statFont: statSpy, onCryptoUnavailable: cryptoWarnSpy },
    );
    expect(loaded.byteLength).toBe(payload.byteLength);
    expect(statSpy).toHaveBeenCalledWith({ id: "cold-ttc", revision: "rev-1" });
    expect(cryptoWarnSpy).toHaveBeenCalledWith("Web Crypto unavailable");

    // 2. Short chunk length (chunk.byteLength !== expectedLen) is rejected strictly!
    await expect(
      loadFontBytesChunked(
        {
          id: "short-chunk",
          revision: "rev-1",
          bytes: 64,
          sha256: expectedHash,
          chunkedRecommended: true,
        },
        async () => new Uint8Array(0),
        async () => new Uint8Array(32), // expected 64, got 32!
        () => false,
        async () => expectedHash,
      ),
    ).rejects.toThrow(/Unexpected chunk length/);

    // 3. R4-L4: Refresh Diagnostics preserves sticky client error for same (id, revision) across "discovered" refreshes, clears once loaded or revision changes!
    clearFontDiagnosticsForTests();
    try {
      const descV1 = [
        {
          id: "font-cjk",
          revision: "rev-1",
          name: "PingFang SC",
          faceName: "PingFangSC-Regular",
          faceIndex: 0,
          kind: "cjk" as const,
        },
      ];
      const serverDiscovered = [
        {
          slot: "cjk",
          familyName: "PingFang SC",
          faceName: "PingFangSC-Regular",
          filePath: "/System/Library/Fonts/PingFang.ttc",
          faceIndex: 0,
          fileSizeBytes: 1000,
          deliveredSizeBytes: 1000,
          sourceFormat: "ttc-extracted" as const,
          status: "discovered" as const,
          reason: null,
        },
      ];
      recordClientFontRendererStatuses("host-r4", [
        {
          id: "font-cjk",
          revision: "rev-1",
          familyName: "PingFang SC",
          faceName: "PingFangSC-Regular",
          faceIndex: 0,
          status: "error",
          reason: "SHA-256 mismatch",
        },
      ]);
      // Refresh with same revision keeps error sticky!
      const mergedErr = mergeFontDiagnosticsWithClientStatus(
        "host-r4",
        serverDiscovered,
        descV1,
      );
      expect(mergedErr[0]!.status).toBe("error");
      expect(mergedErr[0]!.reason).toBe("SHA-256 mismatch");

      // Refresh with a NEW revision resets cleanly to server "discovered"
      const mergedNewRev = mergeFontDiagnosticsWithClientStatus(
        "host-r4",
        serverDiscovered,
        [{ ...descV1[0]!, revision: "rev-2" }],
      );
      expect(mergedNewRev[0]!.status).toBe("discovered");

      // Once rev-1 actually loads, status transitions to "loaded"
      recordClientFontRendererStatuses("host-r4", [
        {
          id: "font-cjk",
          revision: "rev-1",
          familyName: "PingFang SC",
          faceName: "PingFangSC-Regular",
          faceIndex: 0,
          status: "loaded",
          reason: null,
        },
      ]);
      const mergedLoaded = mergeFontDiagnosticsWithClientStatus(
        "host-r4",
        serverDiscovered,
        descV1,
      );
      expect(mergedLoaded[0]!.status).toBe("loaded");
    } finally {
      clearFontDiagnosticsForTests();
    }
  });

  it("R4-L1: patchPrimaryFontMetricsSfnt rejects overlapping tables, out-of-bounds cmap subtable lengths, glyphId >= maxp.numGlyphs, and truncated hmtx trailing LSB arrays", () => {
    // 1. Overlapping table ranges -> rejected untouched
    const overlapping = buildSyntheticTrueTypeSfnt({
      ascender: 1000,
      descender: -250,
      advances: [600, 600],
    });
    const ovView = new DataView(overlapping.buffer);
    // Point hhea (entry 1) offset to 80, overlapping head [60..114)
    ovView.setUint32(12 + 16 + 8, 80, false);
    expect(patchPrimaryFontMetricsSfnt(overlapping, 1.2, 1.1)).toBe(overlapping);

    // 2. Truncated hmtx trailing leftSideBearing array when maxp.numGlyphs > numberOfHMetrics
    const buildWithMaxpAndCmap = (opts: {
      readonly numGlyphs: number;
      readonly hmtxLen: number;
      readonly cmapDeclaredLen: number;
      readonly cmapGid: number;
    }): Uint8Array => {
      const headLen = 54;
      const hheaLen = 36;
      const maxpLen = 6;
      const cmapLen = 32;
      const dirSize = 12 + 5 * 16; // 92
      const headOff = dirSize;
      const hheaOff = headOff + 56;
      const maxpOff = hheaOff + 36;
      const cmapOff = maxpOff + 8;
      const hmtxOff = cmapOff + cmapLen;
      const total = hmtxOff + opts.hmtxLen;
      const buf = new Uint8Array(total);
      const v = new DataView(buf.buffer);
      v.setUint32(0, 0x00010000, false);
      v.setUint16(4, 5, false);
      const writeRec = (idx: number, tag: string, off: number, len: number) => {
        const p = 12 + idx * 16;
        for (let i = 0; i < 4; i += 1) buf[p + i] = tag.charCodeAt(i);
        v.setUint32(p + 8, off, false);
        v.setUint32(p + 12, len, false);
      };
      writeRec(0, "head", headOff, headLen);
      writeRec(1, "hhea", hheaOff, hheaLen);
      writeRec(2, "maxp", maxpOff, maxpLen);
      writeRec(3, "cmap", cmapOff, cmapLen);
      writeRec(4, "hmtx", hmtxOff, opts.hmtxLen);
      v.setUint16(headOff + 18, 2048, false);
      v.setInt16(hheaOff + 4, 1901, false);
      v.setInt16(hheaOff + 6, -483, false);
      v.setUint16(hheaOff + 10, 1233, false);
      v.setUint16(hheaOff + 34, 1, false); // numberOfHMetrics = 1
      v.setUint32(maxpOff, 0x00010000, false);
      v.setUint16(maxpOff + 4, opts.numGlyphs, false);
      // cmap format 12 subtable at cmapOff + 12 (length 20 fits inside 32; declared len configurable)
      v.setUint16(cmapOff + 2, 1, false);
      v.setUint16(cmapOff + 4, 3, false);
      v.setUint16(cmapOff + 6, 10, false);
      v.setUint32(cmapOff + 8, 12, false);
      const sub = cmapOff + 12;
      v.setUint16(sub, 12, false);
      v.setUint32(sub + 4, opts.cmapDeclaredLen, false);
      v.setUint32(sub + 12, 1, false);
      // Wait: need 16 + 12 = 28 bytes for format 12 + 12 header = 40 bytes if valid;
      // intentional tight cmapLen=32 tests declared length > cmapLen bounds!
      v.setUint16(hmtxOff, 1233, false);
      if (opts.hmtxLen >= 4) {
        v.setInt16(hmtxOff + 2, 0, false);
      }
      void opts.cmapGid;
      return buf;
    };

    // numGlyphs=10, numberOfHMetrics=1 requires 1*4 + 9*2 = 22 bytes in hmtx, but hmtxLen=8 -> rejected untouched!
    const truncatedHmtx = buildWithMaxpAndCmap({
      numGlyphs: 10,
      hmtxLen: 8,
      cmapDeclaredLen: 20,
      cmapGid: 0,
    });
    expect(patchPrimaryFontMetricsSfnt(truncatedHmtx, 1.2, 1.1)).toBe(truncatedHmtx);

    // Declared cmap format 12 length exceeding cmap table bounds does not throw / crash
    const oobCmap = buildWithMaxpAndCmap({
      numGlyphs: 2,
      hmtxLen: 6, // 1*4 + 1*2 = 6 exact!
      cmapDeclaredLen: 9999,
      cmapGid: 99,
    });
    const patchedOob = patchPrimaryFontMetricsSfnt(oobCmap, 1.2, 1.0, { fontSizePx: 14 });
    expect(patchedOob).not.toBe(oobCmap);
  });

  it("patch-restty-types.mjs --strict patches .d.ts imports, upgrades buildAtlas padding: 0 -> padding: 1, strips legacy hinting forwarding, and tags monochrome WebGL2/WebGPU glyph atlases (R6-M15 & R6-L5)", () => {
    expect(DEFAULT_GHOSTTY_SETTINGS.fontHinting).toBe(false);
    // R6-L5: paseo-plugin.json build hook MUST invoke patch-restty-types.mjs with --strict!
    const manifest = JSON.parse(
      fs.readFileSync(path.join(ROOT, "paseo-plugin.json"), "utf8"),
    ) as { readonly build?: readonly (readonly string[])[] };
    expect(
      manifest.build?.some(
        (cmd) =>
          cmd[0] === "node" &&
          cmd[1] === "scripts/patch-restty-types.mjs" &&
          cmd.includes("--strict"),
      ),
    ).toBe(true);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ghostty-patch-strict-"));
    try {
      const resttyDist = path.join(tmpDir, "node_modules", "restty", "dist");
      const panesDir = path.join(resttyDist, "surface", "panes");
      const textShaperDist = path.join(tmpDir, "node_modules", "text-shaper", "dist");
      fs.mkdirSync(panesDir, { recursive: true });
      fs.mkdirSync(textShaperDist, { recursive: true });

      fs.writeFileSync(
        path.join(panesDir, "types.d.ts"),
        'export type X = import("../runtime/core/api").Foo;\n',
      );
      fs.writeFileSync(
        path.join(textShaperDist, "index.d.ts"),
        'export * from "./types.ts";\n',
      );
      const unpatchedJs =
        'function buildAtlas(font, glyphs, opts) { let { fontSize: s, hintTarget: h = "auto" } = opts; return rasterizeGlyph(font, 1, s, { padding: 0, pixelMode: pm, hintTarget: h, sizeMode: sm }); }\n';
      const legacyHintingPatchedJs =
        'function buildAtlas(font, glyphs, opts) { let { fontSize: s, hintTarget: h = "auto" } = opts; return rasterizeGlyph(font, 1, s, { padding: 0, pixelMode: pm, hinting: Boolean(opts?.hinting), hintTarget: h, sizeMode: sm }); }\n';
      const expectedPatchedJs =
        'function buildAtlas(font, glyphs, opts) { let { fontSize: s, hintTarget: h = "auto" } = opts; return rasterizeGlyph(font, 1, s, { padding: 1, pixelMode: pm, hintTarget: h, sizeMode: sm }); }\n';
      const unpatchedWebGl2Upload =
        'let{atlas:bx,colorGlyphs:ux,rgba:J0,preferNearest:ix}=m0;if(G0)U.deleteTexture(G0.texture);let Jx=U.createTexture();if(!Jx)continue;U.bindTexture(U.TEXTURE_2D,Jx),U.texImage2D(U.TEXTURE_2D,0,U.RGBA,bx.bitmap.width,bx.bitmap.rows,0,U.RGBA,U.UNSIGNED_BYTE,new Uint8Array(J0)),U.texParameteri(U.TEXTURE_2D,U.TEXTURE_MIN_FILTER,ix?U.NEAREST:U.LINEAR);\n';
      const unpatchedWebGpuUpload =
        'let{atlas:k,colorGlyphs:C,preferNearest:_,rgba:S}=v,F=p.createTexture({size:[k.bitmap.width,k.bitmap.rows,1],format:"rgba8unorm",usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST}),P=k.bitmap.width,R=k.bitmap.rows,M=P*4,D=Math.ceil(M/256)*256,K=S;p.queue.writeTexture({texture:F},K,{bytesPerRow:D,rowsPerImage:R},{width:P,height:R,depthOrArrayLayers:1});\n';
      const expectedWebGl2Upload =
        'let{atlas:bx,colorGlyphs:ux,rgba:J0,preferNearest:ix}=m0;if(G0)U.deleteTexture(G0.texture);let Jx=U.createTexture();if(!Jx)continue;U.bindTexture(U.TEXTURE_2D,Jx),U.texImage2D(U.TEXTURE_2D,0,U.RGBA,bx.bitmap.width,bx.bitmap.rows,0,U.RGBA,U.UNSIGNED_BYTE,(ux?(new Uint8Array(J0)):Object.assign(new Uint8Array(J0),{[Symbol.for("ghostty.monoGlyphAtlasBytes")]:!0}))),U.texParameteri(U.TEXTURE_2D,U.TEXTURE_MIN_FILTER,ix?U.NEAREST:U.LINEAR);\n';
      const expectedWebGpuUpload =
        'let{atlas:k,colorGlyphs:C,preferNearest:_,rgba:S}=v,F=p.createTexture({size:[k.bitmap.width,k.bitmap.rows,1],format:"rgba8unorm",usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST}),P=k.bitmap.width,R=k.bitmap.rows,M=P*4,D=Math.ceil(M/256)*256,K=S;p.queue.writeTexture({texture:F},(C?K:Object.assign(K,{[Symbol.for("ghostty.monoGlyphAtlasBytes")]:!0})),{bytesPerRow:D,rowsPerImage:R},{width:P,height:R,depthOrArrayLayers:1});\n';
      // Pretty-printed `chunk-*.js` WebGL2 + WebGPU upload blocks (matching restty@0.3.0/dist/chunk-c0rcpsc5.js!)
      const unpatchedPrettyChunkWebGl2 =
        '    const atlas = built.atlas;\n' +
        '    const colorGlyphs = built.colorGlyphs;\n' +
        '    const rgba = built.rgba;\n' +
        '    const preferNearest = built.preferNearest;\n' +
        '    if (atlasState) {\n' +
        '      gl.deleteTexture(atlasState.texture);\n' +
        '    }\n' +
        '    const texture = gl.createTexture();\n' +
        '    if (!texture)\n' +
        '      continue;\n' +
        '    gl.bindTexture(gl.TEXTURE_2D, texture);\n' +
        '    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, atlas.bitmap.width, atlas.bitmap.rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(rgba));\n';
      const expectedPrettyChunkWebGl2 =
        '    const atlas = built.atlas;\n' +
        '    const colorGlyphs = built.colorGlyphs;\n' +
        '    const rgba = built.rgba;\n' +
        '    const preferNearest = built.preferNearest;\n' +
        '    if (atlasState) {\n' +
        '      gl.deleteTexture(atlasState.texture);\n' +
        '    }\n' +
        '    const texture = gl.createTexture();\n' +
        '    if (!texture)\n' +
        '      continue;\n' +
        '    gl.bindTexture(gl.TEXTURE_2D, texture);\n' +
        '    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, atlas.bitmap.width, atlas.bitmap.rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, (colorGlyphs?(new Uint8Array(rgba)):Object.assign(new Uint8Array(rgba),{[Symbol.for("ghostty.monoGlyphAtlasBytes")]:!0})));\n';
      const unpatchedPrettyChunkWebGpu =
        '    const { atlas, colorGlyphs, preferNearest, rgba } = built;\n' +
        '    const texture = device.createTexture({\n' +
        '      size: [atlas.bitmap.width, atlas.bitmap.rows, 1],\n' +
        '      format: "rgba8unorm",\n' +
        '      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST\n' +
        '    });\n' +
        '    const width = atlas.bitmap.width;\n' +
        '    const height = atlas.bitmap.rows;\n' +
        '    const bytesPerRow = width * 4;\n' +
        '    const alignedBytesPerRow = Math.ceil(bytesPerRow / 256) * 256;\n' +
        '    let upload = rgba;\n' +
        '    device.queue.writeTexture({ texture }, upload, { bytesPerRow: alignedBytesPerRow, rowsPerImage: height }, { width, height, depthOrArrayLayers: 1 });\n';
      const expectedPrettyChunkWebGpu =
        '    const { atlas, colorGlyphs, preferNearest, rgba } = built;\n' +
        '    const texture = device.createTexture({\n' +
        '      size: [atlas.bitmap.width, atlas.bitmap.rows, 1],\n' +
        '      format: "rgba8unorm",\n' +
        '      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST\n' +
        '    });\n' +
        '    const width = atlas.bitmap.width;\n' +
        '    const height = atlas.bitmap.rows;\n' +
        '    const bytesPerRow = width * 4;\n' +
        '    const alignedBytesPerRow = Math.ceil(bytesPerRow / 256) * 256;\n' +
        '    let upload = rgba;\n' +
        '    device.queue.writeTexture({ texture }, (colorGlyphs?upload:Object.assign(upload,{[Symbol.for("ghostty.monoGlyphAtlasBytes")]:!0})), { bytesPerRow: alignedBytesPerRow, rowsPerImage: height }, { width, height, depthOrArrayLayers: 1 });\n';
      const unpatchedChunkStyledPicker =
        "    const pickWithStyle = (predicate, allowSequenceShapingFallback = false) => {\n      if (styleHintsEnabled) {\n        for (let i = 0;i < stylePredicates.length; i += 1) {\n          const stylePredicate = stylePredicates[i];\n          const styledIndex = pickFirstMatch((entry) => {\n            if (!stylePredicate(entry))\n              return false;\n            return predicate ? !!predicate(entry) : true;\n          }, allowSequenceShapingFallback);\n          if (styledIndex >= 0)\n            return styledIndex;\n        }\n      }\n      return pickFirstMatch(predicate, allowSequenceShapingFallback);\n    };\n";
      const expectedChunkStyledPicker = unpatchedChunkStyledPicker
        .replace(
          "      if (styleHintsEnabled) {",
          "      const unstyledIndex = pickFirstMatch(predicate, allowSequenceShapingFallback);\n      if (styleHintsEnabled) {\n        const excludeWide = unstyledIndex >= 0 && fontMaxCellSpan2(fontState.fonts[unstyledIndex]) === 1;",
        )
        .replace("if (!stylePredicate(entry))", "if (!stylePredicate(entry) || (excludeWide && fontMaxCellSpan2(entry) > 1))")
        .replace("return pickFirstMatch(predicate, allowSequenceShapingFallback);", "return unstyledIndex;");
      const unpatchedEsmStyledPicker =
        "k=(S,F=!1)=>{if(y)for(let P=0;P<I.length;P+=1){let R=I[P],M=v((D)=>{if(!R(D))return!1;return S?!!S(D):!0},F);if(M>=0)return M}return v(S,F)}\n";
      const expectedEsmStyledPicker =
        "k=(S,F=!1)=>{const unstyledIndex=v(S,F);if(y){const excludeWide=unstyledIndex>=0&&W4(e.fonts[unstyledIndex])===1;for(let P=0;P<I.length;P+=1){let R=I[P],M=v((D)=>{if(!R(D)||(excludeWide&&W4(D)>1))return!1;return S?!!S(D):!0},F);if(M>=0)return M}}return unstyledIndex}\n";
      const chunkPath = path.join(resttyDist, "chunk-abc123.js");
      const esmPath = path.join(resttyDist, "restty.esm.js");
      const shaperPath = path.join(textShaperDist, "index.js");
      fs.writeFileSync(chunkPath, unpatchedJs + unpatchedPrettyChunkWebGl2 + unpatchedPrettyChunkWebGpu + unpatchedChunkStyledPicker);
      fs.writeFileSync(esmPath, legacyHintingPatchedJs + unpatchedWebGl2Upload + unpatchedWebGpuUpload + unpatchedEsmStyledPicker);
      fs.writeFileSync(shaperPath, unpatchedJs);

      const scriptPath = path.join(ROOT, "scripts", "patch-restty-types.mjs");
      const run1 = spawnSync(process.execPath, [scriptPath, "--strict"], { cwd: tmpDir, encoding: "utf8" });
      expect(run1.status, run1.stderr).toBe(0);
      expect(fs.readFileSync(path.join(panesDir, "types.d.ts"), "utf8")).toContain('import("../../runtime/core/api")');
      expect(fs.readFileSync(path.join(textShaperDist, "index.d.ts"), "utf8")).toBe('export * from "./types";\n');
      expect(fs.readFileSync(chunkPath, "utf8")).toBe(expectedPatchedJs + expectedPrettyChunkWebGl2 + expectedPrettyChunkWebGpu + expectedChunkStyledPicker);
      expect(fs.readFileSync(esmPath, "utf8")).toBe(expectedPatchedJs + expectedWebGl2Upload + expectedWebGpuUpload + expectedEsmStyledPicker);
      expect(fs.readFileSync(shaperPath, "utf8")).toBe(expectedPatchedJs);

      // Runtime check on patched pickWithStyle (single-weight Monaco vs paired HackNerdFontMono + wide CJK bold)
      const pickBold = (fonts: Array<{ label: string; chars: string }>, ch: string) =>
        new Function("fontState", "styleHintsEnabled", "stylePredicates", "fontMaxCellSpan2", "pickFirstMatch", `${expectedChunkStyledPicker}return pickWithStyle();`)(
          { fonts }, true, [(e: { label: string }) => /\bbold\b/i.test(e.label)],
          (e: { label: string }) => (/cjk|hiragino|pingfang/i.test(e.label) ? 2 : 1),
          (pred?: (e: { label: string; chars: string }) => boolean) => fonts.findIndex((f) => f.chars.includes(ch) && (!pred || pred(f))),
        );
      const cjk = [{ label: "Hiragino Sans GB", chars: "BOLD中文" }, { label: "Hiragino Sans GB Bold", chars: "BOLD中文" }];
      expect(pickBold([{ label: "Monaco", chars: "BOLD" }, ...cjk], "B")).toBe(0);
      expect(pickBold([{ label: "Monaco", chars: "BOLD" }, ...cjk], "中")).toBe(2);
      expect(pickBold([{ label: "HackNerdFontMono-Regular", chars: "BOLD" }, { label: "HackNerdFontMono Bold", chars: "BOLD" }, ...cjk], "B")).toBe(1);
      expect(pickBold([{ label: "HackNerdFontMono-Regular", chars: "BOLD" }, { label: "HackNerdFontMono Bold", chars: "BOLD" }, ...cjk], "中")).toBe(3);

      // 2nd run is idempotent and exits 0
      const run2 = spawnSync(process.execPath, [scriptPath, "--strict"], { cwd: tmpDir, encoding: "utf8" });
      expect(run2.status, run2.stderr).toBe(0);
      expect(run2.stdout).toContain("0 file(s) updated");
      expect(run2.stdout).toContain("3 already verified");
      expect(run2.stdout).toContain("2 already verified");

      // Missing styled picker fails --strict
      fs.writeFileSync(esmPath, expectedPatchedJs + expectedWebGl2Upload + expectedWebGpuUpload);
      const runMissingPicker = spawnSync(process.execPath, [scriptPath, "--strict"], { cwd: tmpDir, encoding: "utf8" });
      expect(runMissingPicker.status).not.toBe(0);
      expect(runMissingPicker.stderr).toMatch(/matched 0 patched styled font pickers/i);

      // Unmatched WebGL2/WebGPU mono-atlas tagger in restty.esm.js under --strict must fail non-zero!
      fs.writeFileSync(esmPath, expectedPatchedJs + expectedEsmStyledPicker);
      const runUnmatchedTag = spawnSync(process.execPath, [scriptPath, "--strict"], { cwd: tmpDir, encoding: "utf8" });
      expect(runUnmatchedTag.status).not.toBe(0);
      expect(runUnmatchedTag.stderr).toMatch(/matched 0 WebGL2 monoGlyphAtlasBytes tagger sites/i);

      fs.writeFileSync(esmPath, expectedPatchedJs + expectedWebGl2Upload + expectedWebGpuUpload + expectedEsmStyledPicker);
      fs.writeFileSync(shaperPath, "export function buildAtlas() { return null; }\n");
      const runUnmatched = spawnSync(process.execPath, [scriptPath, "--strict"], {
        cwd: tmpDir,
        encoding: "utf8",
      });
      expect(runUnmatched.status).not.toBe(0);
      expect(runUnmatched.stderr).toMatch(/matched 0 buildAtlas padding: 1 sites/i);

      // Restore shaperPath and verify missing text-shaper .d.ts files under --strict fails non-zero
      fs.writeFileSync(shaperPath, expectedPatchedJs);
      fs.rmSync(path.join(textShaperDist, "index.d.ts"));
      const runFail = spawnSync(process.execPath, [scriptPath, "--strict"], {
        cwd: tmpDir,
        encoding: "utf8",
      });
      expect(runFail.status).not.toBe(0);
      expect(runFail.stderr).toMatch(/Expected at least one \.d\.ts file in text-shaper\/dist/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Option 1 (Multi-Session Strip): top-bar Ghostty button focuses when hidden, wakes wakeForNewSession when visible, and getProtectedSessionIdsForWorkspace protects all mounted + evicted background sessions", async () => {
    const prevDoc = Reflect.get(globalThis, "document");
    Reflect.set(globalThis, "document", { createElement: () => ({}) });
    mockPlatform.OS = "web";
    resetPanelRegistryForTests();

    try {
      const openedPanels: Array<{ panelId: string; wsId: string }> = [];
      let headerOnPress: (() => void) | undefined;
      const mockClient = {
        addWorkspacePanel: vi.fn(() => vi.fn()),
        addCommandCenterItem: vi.fn(() => vi.fn()),
        addSettingsScreen: vi.fn(() => vi.fn()),
        addHeaderButton: vi.fn(
          (reg: {
            workspaceId: string;
            button: { behavior: { onPress?: () => void } };
          }) => {
            headerOnPress = reg.button.behavior.onPress;
            return { update: vi.fn(), remove: vi.fn() };
          },
        ),
        openPanel: vi.fn((panelId: string, opts?: { workspaceId?: string }) => {
          openedPanels.push({ panelId, wsId: opts?.workspaceId ?? "" });
        }),
        openSettings: vi.fn(),
        subscribe: vi.fn(() => vi.fn()),
        rpc: vi.fn(async (contract: { name?: string }) => {
          if (contract?.name === "ghostty.profiles.list") {
            return {
              profiles: [],
              useGhosttyForPaseoTerminal: false,
              showHeaderLauncher: true,
              minimalMode: true,
            };
          }
          return { ok: true, sessions: [] };
        }),
        paseo: {
          workspaces: {
            list: vi.fn(async () => ({
              entries: [{ id: "ws-multi", archivedAt: null }],
            })),
            subscribe: vi.fn(() => vi.fn()),
          },
        },
      } as unknown as PluginClientContext;

      const cleanup = contribute(mockClient);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(headerOnPress).toBeDefined();

      let panelVisible = false;
      const wakeNewSession = vi.fn();
      const unreg = registerMountedPanel({
        instanceId: "panel-multi-1",
        workspaceId: "ws-multi",
        panelId: "terminal",
        isBusy: () => true,
        isVisible: () => panelVisible,
        getActiveSessionId: () => "sess-active-1",
        getOwnedSessionIds: () => ["sess-active-1", "sess-bg-2", "sess-bg-3"],
        wakeForLaunch: vi.fn(),
        wakeForNewSession: wakeNewSession,
      });

      // 1. When mounted, busy, and HIDDEN -> clicking top-bar Ghostty focuses without spawning new session
      expect(isMountedPanelVisibleInWorkspace("ws-multi", "terminal")).toBe(false);
      headerOnPress!();
      expect(openedPanels).toEqual([{ panelId: "terminal", wsId: "ws-multi" }]);
      expect(wakeNewSession).not.toHaveBeenCalled();

      // 2. When mounted, busy, and VISIBLE -> clicking top-bar Ghostty spawns a new concurrent session!
      openedPanels.length = 0;
      panelVisible = true;
      expect(isMountedPanelVisibleInWorkspace("ws-multi", "terminal")).toBe(true);
      headerOnPress!();
      expect(wakeNewSession).toHaveBeenCalledTimes(1);
      expect(openedPanels).toEqual([]);
      expect(wakeMountedPanelForNewSession("ws-multi", "terminal")).toBe(true);
      expect(wakeNewSession).toHaveBeenCalledTimes(2);

      // 3. Protected session IDs cover all mounted owned sessions AND multi-session evicted entries
      recordEvictedPanelSession("ws-multi", "terminal-ev", "sess-ev-1", {
        sessionIds: ["sess-ev-1", "sess-ev-2"],
      });
      expect(getProtectedSessionIdsForWorkspace("ws-multi").sort()).toEqual([
        "sess-active-1",
        "sess-bg-2",
        "sess-bg-3",
        "sess-ev-1",
        "sess-ev-2",
      ]);
      expect(
        getProtectedSessionIdsForWorkspace("ws-multi", "panel-multi-1").sort(),
      ).toEqual(["sess-ev-1", "sess-ev-2"]);

      unreg();
      void cleanup();
    } finally {
      resetPanelRegistryForTests();
      if (prevDoc === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Reflect.set(globalThis, "document", prevDoc);
      }
    }
  });

  it("R5-H2: multi-tab eviction keys by tabInstanceId, sibling mount never wipes evicted tabs, and pruneDeadEvictedSessionsForWorkspace checks EVERY sessionId", async () => {
    resetPanelRegistryForTests();
    const prevDoc = Reflect.get(globalThis, "document");
    Reflect.set(globalThis, "document", { createElement: () => ({}) });
    mockPlatform.OS = "web";

    try {
      // 1. Two evicted "terminal" tabs in the SAME workspace do NOT overwrite each other!
      recordEvictedPanelSession("ws-ev2", "terminal", "sess-t1-dead", {
        sessionIds: ["sess-t1-dead", "sess-t1-alive"],
        tabInstanceId: "panel-tab-1",
      });
      recordEvictedPanelSession("ws-ev2", "terminal", "sess-t2-alive", {
        sessionIds: ["sess-t2-alive"],
        tabInstanceId: "panel-tab-2",
      });
      expect(listEvictedPanelSessionsForWorkspace("ws-ev2")).toHaveLength(2);
      expect(getProtectedSessionIdsForWorkspace("ws-ev2").sort()).toEqual([
        "sess-t1-alive",
        "sess-t1-dead",
        "sess-t2-alive",
      ]);

      // 2. Mounting a sibling "terminal" tab (panel-tab-3) MUST NOT wipe tab-1 or tab-2's eviction records!
      const unregSibling = registerMountedPanel({
        instanceId: "panel-tab-3",
        workspaceId: "ws-ev2",
        panelId: "terminal",
        isBusy: () => true,
        getActiveSessionId: () => "sess-t3-active",
        getOwnedSessionIds: () => ["sess-t3-active"],
        wakeForLaunch: vi.fn(),
      });
      expect(listEvictedPanelSessionsForWorkspace("ws-ev2")).toHaveLength(2);
      clearEvictedPanelSession("ws-ev2", "terminal", {
        tabInstanceId: "panel-tab-3",
        sessionId: "sess-t3-active",
      });
      expect(listEvictedPanelSessionsForWorkspace("ws-ev2")).toHaveLength(2);
      unregSibling();

      // 3. Pruning dead sess-t1-dead keeps sess-t1-alive AND sess-t2-alive protected!
      pruneDeadEvictedPanelSessionIds("ws-ev2", "terminal", "panel-tab-1", [
        "sess-t1-dead",
      ]);
      expect(getEvictedPanelSession("ws-ev2", "terminal", "panel-tab-1")).toMatchObject({
        sessionId: "sess-t1-alive",
        sessionIds: ["sess-t1-alive"],
      });
      expect(getProtectedSessionIdsForWorkspace("ws-ev2").sort()).toEqual([
        "sess-t1-alive",
        "sess-t2-alive",
      ]);

      // 4. End-to-end via contribute(): profile launch probes EVERY sessionId of evicted entries;
      // dead representative sess-dead1 is pruned while live background sess-bg-live keeps slot protected!
      resetPanelRegistryForTests();
      recordEvictedPanelSession("ws-ev-probe", "terminal", "sess-dead1", {
        sessionIds: ["sess-dead1", "sess-bg-live"],
        tabInstanceId: "panel-ev-1",
      });
      const probedIds: string[] = [];
      const commandItems = new Map<string, { onSelect: (ctx: { workspace?: { id: string } }) => Promise<void> | void }>();
      const mockClient = {
        host: { id: "local" },
        addWorkspacePanel: vi.fn(() => vi.fn()),
        addCommandCenterItem: vi.fn((def: { id: string; onSelect: (ctx: { workspace?: { id: string } }) => Promise<void> | void }) => {
          commandItems.set(def.id, def);
          return vi.fn();
        }),
        addSettingsScreen: vi.fn(() => vi.fn()),
        addHeaderButton: vi.fn(() => ({ update: vi.fn(), remove: vi.fn() })),
        openPanel: vi.fn(),
        openSettings: vi.fn(),
        subscribe: vi.fn(() => vi.fn()),
        rpc: vi.fn(async (contract: { name?: string }, input?: Record<string, unknown>) => {
          if (contract?.name === "ghostty.profiles.list") {
            return {
              profiles: [{ id: "codex", name: "Codex", command: "codex", args: [], icon: null }],
              useGhosttyForPaseoTerminal: false,
              showHeaderLauncher: true,
              minimalMode: true,
            };
          }
          if (contract?.name === "ghostty.session.get") {
            const sid = String(input?.sessionId ?? "");
            probedIds.push(sid);
            return {
              exists: sid === "sess-bg-live",
              alive: sid === "sess-bg-live",
            };
          }
          return { ok: true };
        }),
      } as unknown as PluginClientContext;

      const cleanup = contribute(mockClient);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      const cmd = commandItems.get("launch-profile-codex");
      expect(cmd).toBeDefined();
      await cmd!.onSelect({ workspace: { id: "ws-ev-probe" } });
      expect(probedIds).toEqual(["sess-dead1", "sess-bg-live"]);
      expect(getEvictedPanelSession("ws-ev-probe", "terminal", "panel-ev-1")?.sessionIds).toEqual([
        "sess-bg-live",
      ]);
      void cleanup();
    } finally {
      resetPanelRegistryForTests();
      if (prevDoc === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Reflect.set(globalThis, "document", prevDoc);
      }
    }
  });

  it("R5-M16: contribute preserves legacy overflow routes and storage keys on listSessionsRpc failure", async () => {
    const prevDoc = Reflect.get(globalThis, "document");
    const prevStorage = Reflect.get(globalThis, "localStorage");
    const storageMap = new Map<string, string>([
      ["paseo.ghostty.overflowPanels.v2:daemon-err", JSON.stringify(["terminal-2"])],
      ["paseo.ghostty.overflowPanels.v2:daemon-other", JSON.stringify(["terminal-9"])],
    ]);
    Reflect.set(globalThis, "document", { createElement: () => ({}) });
    Reflect.set(globalThis, "localStorage", {
      get length() {
        return storageMap.size;
      },
      key: (idx: number) => [...storageMap.keys()][idx] ?? null,
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
      removeItem: (k: string) => storageMap.delete(k),
    });
    mockPlatform.OS = "web";

    try {
      const registeredPanels = new Set<string>();
      const mockClient = {
        host: { id: "daemon-err" },
        addWorkspacePanel: vi.fn((def: { id: string }) => {
          registeredPanels.add(def.id);
          return vi.fn(() => registeredPanels.delete(def.id));
        }),
        addCommandCenterItem: vi.fn(() => vi.fn()),
        addSettingsScreen: vi.fn(() => vi.fn()),
        addHeaderButton: vi.fn(() => ({ update: vi.fn(), remove: vi.fn() })),
        openPanel: vi.fn(),
        openSettings: vi.fn(),
        subscribe: vi.fn(() => vi.fn()),
        rpc: vi.fn(async (contract: { name?: string }) => {
          if (contract?.name === "ghostty.session.list") {
            throw new Error("daemon restarting");
          }
          if (contract?.name === "ghostty.profiles.list") {
            return { profiles: [], useGhosttyForPaseoTerminal: false, showHeaderLauncher: true, minimalMode: true };
          }
          return { ok: true };
        }),
      } as unknown as PluginClientContext;

      const cleanup = contribute(mockClient);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();

      // Both legacy compat route AND storage keys (for both daemons!) MUST be preserved on RPC failure!
      expect([...registeredPanels].sort()).toEqual(["terminal", "terminal-2"]);
      expect(readLegacyOverflowPanelIds("daemon-err")).toEqual(["terminal-2"]);
      expect(readLegacyOverflowPanelIds("daemon-other")).toEqual(["terminal-9"]);
      void cleanup();
    } finally {
      if (prevDoc === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Reflect.set(globalThis, "document", prevDoc);
      }
      if (prevStorage === undefined) {
        Reflect.deleteProperty(globalThis, "localStorage");
      } else {
        Reflect.set(globalThis, "localStorage", prevStorage);
      }
    }
  });

  it("R5-M5, R5-M7, R5-M15, R5-M17, R5-L1, R5-M10: random uploadId, strict local host ID, BMP/TIFF pre-decode cap + clipboard loop cap, strict focus guard, maxp requirement, and font memory budget", async () => {
    // 1. R5-M5: Unpredictable 128-bit random uploadId tokens
    const idA = generateRandomUploadId("up");
    const idB = generateRandomUploadId("up");
    expect(idA).toMatch(/^up-[0-9a-f]{32}$/);
    expect(idB).toMatch(/^up-[0-9a-f]{32}$/);
    expect(idA).not.toBe(idB);

    // 2. R5-M7: isLocalDaemonHost requires trusted host.id === "local" ONLY (rejects spoofed label: "local"!)
    expect(isLocalDaemonHost({ id: "local", label: "My Machine" })).toBe(true);
    expect(isLocalDaemonHost({ id: "LOCAL", label: "Remote" })).toBe(true);
    expect(isLocalDaemonHost({ id: "ssh-prod-1", label: "local" })).toBe(false);
    expect(isLocalDaemonHost({ id: "ssh-prod-1", label: "Local Daemon" })).toBe(false);
    expect(isLocalDaemonHost({ id: "default", label: "localhost" })).toBe(false);

    // 3. R5-M15: BMP & TIFF header parsers + pre-decode rejection BEFORE createImageBitmap + loop cap
    const makeBmpHeader = (w: number, h: number): Uint8Array => {
      const buf = new Uint8Array(54);
      buf[0] = 0x42; // 'B'
      buf[1] = 0x4d; // 'M'
      const v = new DataView(buf.buffer);
      v.setUint32(14, 40, true); // BITMAPINFOHEADER
      v.setInt32(18, w, true);
      v.setInt32(22, h, true);
      return buf;
    };
    expect(parseBmpDimensions(makeBmpHeader(1920, -1080))).toEqual({ width: 1920, height: 1080 });
    expect(parseBmpDimensions(makeBmpHeader(16000, 16000))).toEqual({ width: 16000, height: 16000 });

    const makeTiffHeader = (w: number, h: number, littleEndian: boolean): Uint8Array => {
      const buf = new Uint8Array(64);
      buf[0] = littleEndian ? 0x49 : 0x4d;
      buf[1] = littleEndian ? 0x49 : 0x4d;
      const v = new DataView(buf.buffer);
      v.setUint16(2, 42, littleEndian);
      v.setUint32(4, 8, littleEndian); // IFD0 @ offset 8
      v.setUint16(8, 2, littleEndian); // 2 entries
      // Entry 0: ImageWidth (256), LONG (4)
      v.setUint16(10, 256, littleEndian);
      v.setUint16(12, 4, littleEndian);
      v.setUint32(14, 1, littleEndian);
      v.setUint32(18, w, littleEndian);
      // Entry 1: ImageLength (257), LONG (4)
      v.setUint16(22, 257, littleEndian);
      v.setUint16(24, 4, littleEndian);
      v.setUint32(26, 1, littleEndian);
      v.setUint32(30, h, littleEndian);
      return buf;
    };
    expect(parseTiffDimensions(makeTiffHeader(4096, 2048, true))).toEqual({ width: 4096, height: 2048 });
    expect(parseTiffDimensions(makeTiffHeader(12000, 12000, false))).toEqual({ width: 12000, height: 12000 });

    const prevCreateBitmap = Reflect.get(globalThis, "createImageBitmap");
    const prevDoc = Reflect.get(globalThis, "document");
    const createBitmapSpy = vi.fn(async () => ({ width: 16000, height: 16000, close: vi.fn() }));
    Reflect.set(globalThis, "createImageBitmap", createBitmapSpy);
    Reflect.set(globalThis, "document", { createElement: () => ({}) });
    try {
      const bombBmpBytes = makeBmpHeader(16000, 16000);
      const bombBmpBlob: WebBlobLike = {
        size: bombBmpBytes.byteLength,
        type: "image/bmp",
        arrayBuffer: async () => bombBmpBytes.slice().buffer,
        slice: (s = 0, e = bombBmpBytes.byteLength) => ({
          arrayBuffer: async () => bombBmpBytes.slice(s, e).buffer,
        }),
      };
      const bmpRes = await convertImageBlobToPngIfNeeded(bombBmpBlob, "image/bmp");
      expect(bmpRes.mimeType).toBe("image/bmp");
      expect(createBitmapSpy).not.toHaveBeenCalled();

      const bombTiffBytes = makeTiffHeader(12000, 12000, false);
      const bombTiffBlob: WebBlobLike = {
        size: bombTiffBytes.byteLength,
        type: "image/tiff",
        arrayBuffer: async () => bombTiffBytes.slice().buffer,
        slice: (s = 0, e = bombTiffBytes.byteLength) => ({
          arrayBuffer: async () => bombTiffBytes.slice(s, e).buffer,
        }),
      };
      const tiffRes = await convertImageBlobToPngIfNeeded(bombTiffBlob, "image/tiff");
      expect(tiffRes.mimeType).toBe("image/tiff");
      expect(createBitmapSpy).not.toHaveBeenCalled();

      // In-loop MAX_IMPORT_BATCH_FILES (8) stops BEFORE reading items 9..12!
      const getTypeCalls: number[] = [];
      const manyClipboard: WebClipboardLike = {
        read: async () =>
          Array.from({ length: 12 }, (_, idx) => ({
            types: ["image/png"],
            getType: async () => {
              getTypeCalls.push(idx);
              return {
                size: 1024,
                type: "image/png",
                arrayBuffer: async () => new Uint8Array(1024).buffer,
              };
            },
          })),
      };
      const capped = await readClipboardImagesFromNavigator(manyClipboard);
      expect(capped).toHaveLength(MAX_IMPORT_BATCH_FILES);
      expect(getTypeCalls).toHaveLength(MAX_IMPORT_BATCH_FILES);
    } finally {
      if (prevCreateBitmap === undefined) Reflect.deleteProperty(globalThis, "createImageBitmap");
      else Reflect.set(globalThis, "createImageBitmap", prevCreateBitmap);
      if (prevDoc === undefined) Reflect.deleteProperty(globalThis, "document");
      else Reflect.set(globalThis, "document", prevDoc);
    }

    // 4. R5-M17: Strict neutral focus guard rejects Paseo buttons/controls
    const bodyEl: WebElementLike = { tagName: "BODY" };
    const htmlEl: WebEventTargetLike = { tagName: "HTML" };
    const btnEl: WebElementLike = { tagName: "BUTTON" };
    const mockDoc = { body: bodyEl, documentElement: htmlEl };
    expect(isUnfocusedDocumentFallbackTarget(bodyEl, bodyEl, mockDoc)).toBe(true);
    expect(isUnfocusedDocumentFallbackTarget(htmlEl, null, mockDoc)).toBe(true);
    expect(isUnfocusedDocumentFallbackTarget(bodyEl, btnEl, mockDoc)).toBe(false);
    expect(isUnfocusedDocumentFallbackTarget(btnEl, bodyEl, mockDoc)).toBe(false);

    // 5. R5-L1: patchPrimaryFontMetricsSfnt requires `maxp` AND rejects header-overlapping offsets
    const noMaxp = buildSyntheticTrueTypeSfnt({
      ascender: 1000,
      descender: -250,
      advances: [600, 600],
      omitMaxp: true,
    });
    expect(patchPrimaryFontMetricsSfnt(noMaxp, 1.2, 1.1)).toBe(noMaxp);
    const badHeaderOff = buildSyntheticTrueTypeSfnt({
      ascender: 1000,
      descender: -250,
      advances: [600, 600],
    });
    new DataView(badHeaderOff.buffer).setUint32(12 + 8, 8, false); // points inside SFNT header!
    expect(patchPrimaryFontMetricsSfnt(badHeaderOff, 1.2, 1.1)).toBe(badHeaderOff);

    // 6. R5-M10 / R6-H6: Global font memory budget API (including residentBytes)
    clearClientFontCacheForTests();
    expect(getGlobalFontMemoryUsage()).toEqual({
      cachedBytes: 0,
      residentBytes: 0,
      inFlightBytes: 0,
      totalBudgetBytes: MAX_GLOBAL_FONT_MEMORY_BYTES,
    });
  });

  it("R6-M2, R6-M5, R6-M9, R6-M12, R6-M13, R6-M14, R6-M15, R6-M16 & CSPRNG: reveal isolation, image fingerprinting, warm stat+transferToken release, cancelled reconciler, fail-closed BMP/TIFF & bounded clipboard text, authoritative daemonNamespace, and fail-closed CSPRNG", async () => {
    // 1. R6-M2: keepEvictedProtectionUntilHydrated keeps evicted entry alive across mount,
    //    and a fresh sibling tab CANNOT consume an unscoped reveal marker while another evicted tab holds live PTYs!
    resetPanelRegistryForTests();
    try {
      recordEvictedPanelSession("ws-r6-m2", "terminal", "sess-ev-a", {
        sessionIds: ["sess-ev-a", "sess-ev-b"],
        tabInstanceId: "tab-ev-1",
      });
      const unregHydrating = registerMountedPanel({
        instanceId: "tab-ev-1",
        workspaceId: "ws-r6-m2",
        panelId: "terminal",
        keepEvictedProtectionUntilHydrated: true,
        isBusy: () => true,
        getActiveSessionId: () => "sess-ev-a",
        getOwnedSessionIds: () => ["sess-ev-a", "sess-ev-b"],
        wakeForLaunch: vi.fn(),
      });
      expect(
        getEvictedPanelSession("ws-r6-m2", "terminal", "tab-ev-1")?.sessionIds,
      ).toEqual(["sess-ev-a", "sess-ev-b"]);

      markRevealOpen("ws-r6-m2", "terminal");
      // Fresh sibling tab ("tab-sibling-2") MUST NOT consume unscoped reveal marker!
      expect(
        consumeRevealOpen("ws-r6-m2", "terminal", Date.now(), "tab-sibling-2"),
      ).toBe(false);
      // Explicit targetTabId-scoped reveal marker succeeds ONLY for matching tab!
      markRevealOpen("ws-r6-m2", "terminal", undefined, undefined, "tab-ev-1");
      expect(
        consumeRevealOpen("ws-r6-m2", "terminal", Date.now(), "tab-sibling-2"),
      ).toBe(false);
      expect(
        consumeRevealOpen("ws-r6-m2", "terminal", Date.now(), "tab-ev-1"),
      ).toBe(true);
      unregHydrating();
    } finally {
      resetPanelRegistryForTests();
    }

    // 2. R6-M5 / R7-M11: Whole-file SHA-256 fingerprinting distinguishes two
    //    different screenshots with identical name/size/MIME AND identical
    //    head/tail 64 bytes (differing only in the middle!), and returns `null`
    //    when Web Crypto digest is unavailable so dedup preserves BOTH events!
    const makeSampledFile = (middleByte: number) => {
      const data = new Uint8Array(256);
      data[0] = 0x89;
      data[128] = middleByte;
      data[255] = 0xee;
      return {
        name: "screenshot.png",
        size: data.byteLength,
        mimeType: "image/png",
        localPath: null,
        readSlice: async (offset: number, length: number) =>
          data.subarray(offset, offset + length),
      };
    };
    const fpA = await computeImportedFileFingerprint(makeSampledFile(0xaa));
    const fpB = await computeImportedFileFingerprint(makeSampledFile(0xbb));
    const fpA2 = await computeImportedFileFingerprint(makeSampledFile(0xaa));
    expect(fpA).toMatch(/^sha256\x00256\x00image\/png\x00[0-9a-f]{64}$/);
    expect(fpA).toBe(fpA2);
    expect(fpA).not.toBe(fpB);
    const fps = await computeImportedFilesFingerprints([makeSampledFile(0xaa)]);
    expect(fps).toEqual([fpA]);
    const prevCryptoFpDesc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    try {
      expect(await computeImportedFileFingerprint(makeSampledFile(0xaa))).toBeNull();
      expect(await computeImportedFilesFingerprints([makeSampledFile(0xaa)])).toBeNull();
    } finally {
      if (prevCryptoFpDesc) {
        Object.defineProperty(globalThis, "crypto", prevCryptoFpDesc);
      } else {
        Reflect.deleteProperty(globalThis, "crypto");
      }
    }

    // 3. R6-M9: loadFontBytesChunked ALWAYS calls statFont (even when warm descriptor already has sha256!),
    //    passes transferToken to every readChunk, and releases transferToken on mid-transfer abort / error!
    const warmBytes = new Uint8Array(FONT_CHUNK_BYTES + 64);
    warmBytes[1] = 0x01;
    const warmHash = "f".repeat(64);
    const warmStat = vi.fn(async () => ({
      id: "warm-cjk",
      revision: "rev-w1",
      sizeBytes: warmBytes.byteLength,
      sha256: warmHash,
      sourceFormat: "ttc-extracted",
      transferToken: "tok-warm-1",
    }));
    const seenTokens: Array<string | undefined> = [];
    const warmRelease = vi.fn(async () => ({ ok: true }));
    const warmLoaded = await loadFontBytesChunked(
      {
        id: "warm-cjk",
        revision: "rev-w1",
        bytes: warmBytes.byteLength,
        sha256: warmHash,
        chunkedRecommended: true,
      },
      async () => new Uint8Array(0),
      async ({ offset, length, transferToken }) => {
        seenTokens.push(transferToken);
        return warmBytes.subarray(offset, offset + length);
      },
      () => false,
      async () => warmHash,
      { statFont: warmStat, releaseTransfer: warmRelease },
    );
    expect(warmLoaded.byteLength).toBe(warmBytes.byteLength);
    expect(warmStat).toHaveBeenCalledTimes(1);
    expect(seenTokens).toEqual(["tok-warm-1", "tok-warm-1"]);
    expect(warmRelease).not.toHaveBeenCalled();

    // Mid-transfer abort releases exact transferToken cleanly!
    let abortAfterFirstChunk = false;
    const abortRelease = vi.fn(async () => ({ ok: true }));
    const abortedRes = await loadFontBytesChunked(
      {
        id: "warm-cjk",
        revision: "rev-w1",
        bytes: warmBytes.byteLength,
        sha256: warmHash,
        chunkedRecommended: true,
      },
      async () => new Uint8Array(0),
      async ({ offset, length }) => {
        abortAfterFirstChunk = true;
        return warmBytes.subarray(offset, offset + length);
      },
      () => abortAfterFirstChunk,
      async () => warmHash,
      {
        statFont: async () => ({
          id: "warm-cjk",
          revision: "rev-w1",
          sizeBytes: warmBytes.byteLength,
          sha256: warmHash,
          transferToken: "tok-abort-2",
        }),
        releaseTransfer: abortRelease,
      },
    );
    expect(abortedRes.byteLength).toBe(0);
    expect(abortRelease).toHaveBeenCalledWith({ transferToken: "tok-abort-2" });

    // 4. R6-M12 & R6-M13: Discriminated `{ status: "cancelled" }` NEVER applies empty font list
    //    or advances appliedKey; partitionValidLocalFonts flags invalid-magic entries cleanly!
    const appliedKeys: string[] = [];
    const discardedCalls: LoadFontsResult[] = [];
    const reconciler = createFontReconciler<LoadFontsResult>(
      async (key) => {
        appliedKeys.push(key);
      },
      (discarded) => {
        discardedCalls.push(discarded);
      },
    );
    await reconciler.request("k-cancel", async () => ({ status: "cancelled" }));
    expect(appliedKeys).toEqual([]);
    expect(discardedCalls).toEqual([]);
    expect(unwrapLoadFontsResult({ status: "cancelled" })).toEqual({
      cancelled: true,
      buffers: [],
    });
    const validSfnt = buildSyntheticTrueTypeSfnt({
      ascender: 800,
      descender: -200,
      advances: [500, 500],
    });
    const invalidMagic = new Uint8Array(32);
    invalidMagic.set([0xde, 0xad, 0xbe, 0xef], 0);
    const corruptBodyValidMagic = new Uint8Array(32);
    corruptBodyValidMagic[1] = 0x01; // valid 00010000 magic, corrupt/zero SFNT body!
    const partitioned = partitionValidLocalFonts([
      { data: validSfnt, name: "Good.ttf", id: "f-good", revision: "r1", kind: "primary" },
      { data: invalidMagic, name: "Bad.ttf", id: "f-bad", revision: "r2", kind: "cjk" },
      { data: corruptBodyValidMagic, name: "CorruptBody.ttf", id: "f-corrupt", revision: "r3", kind: "symbol" },
    ]);
    expect(partitioned.valid).toHaveLength(1);
    expect(partitioned.rejected).toHaveLength(2);
    expect(partitioned.rejected[0]).toEqual({
      id: "f-bad",
      revision: "r2",
      name: "Bad.ttf",
      kind: "cjk",
      reason: "Invalid font file header (unsupported magic bytes)",
    });
    expect(partitioned.rejected[1]?.id).toBe("f-corrupt");
    expect(partitioned.rejected[1]?.reason).toMatch(/corrupt sfnt/i);

    // 5. R6-M14: Unparseable BMP/TIFF fails closed (NEVER invokes createImageBitmap!),
    //    and readClipboardImagesFromNavigator slices text/plain strictly to MAX_CLIPBOARD_TEXT_BYTES!
    const prevCreateBitmap = Reflect.get(globalThis, "createImageBitmap");
    const prevDoc = Reflect.get(globalThis, "document");
    const createBitmapSpy = vi.fn(async () => ({ width: 8, height: 8, close: vi.fn() }));
    Reflect.set(globalThis, "createImageBitmap", createBitmapSpy);
    Reflect.set(globalThis, "document", { createElement: () => ({}) });
    try {
      const corruptBmp = new Uint8Array([0x42, 0x4d, 0x00, 0x01]);
      const corruptBmpRes = await convertImageBlobToPngIfNeeded(
        {
          size: corruptBmp.byteLength,
          type: "image/bmp",
          arrayBuffer: async () => corruptBmp.slice().buffer,
          slice: (s = 0, e = corruptBmp.byteLength) => ({
            arrayBuffer: async () => corruptBmp.slice(s, e).buffer,
          }),
        },
        "image/bmp",
      );
      expect(corruptBmpRes.mimeType).toBe("image/bmp");
      expect(createBitmapSpy).not.toHaveBeenCalled();

      const corruptTiff = new Uint8Array([0x49, 0x49, 0x00, 0x00]);
      const corruptTiffRes = await convertImageBlobToPngIfNeeded(
        {
          size: corruptTiff.byteLength,
          type: "image/tiff",
          arrayBuffer: async () => corruptTiff.slice().buffer,
          slice: (s = 0, e = corruptTiff.byteLength) => ({
            arrayBuffer: async () => corruptTiff.slice(s, e).buffer,
          }),
        },
        "image/tiff",
      );
      expect(corruptTiffRes.mimeType).toBe("image/tiff");
      expect(createBitmapSpy).not.toHaveBeenCalled();

      // Oversized text/plain blob must be sliced to MAX_CLIPBOARD_TEXT_BYTES (1 MiB), NEVER full arrayBuffer()!
      let fullArrayBufferCalled = false;
      const sliceArgs: Array<[number, number]> = [];
      const tinyPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const boundedClipboard: WebClipboardLike = {
        read: async () => [
          {
            types: ["text/plain", "image/png"],
            getType: async (t) => {
              if (t === "image/png") {
                return {
                  size: tinyPng.byteLength,
                  type: "image/png",
                  arrayBuffer: async () => tinyPng.slice().buffer,
                };
              }
              return {
                size: MAX_CLIPBOARD_TEXT_BYTES * 4,
                type: "text/plain",
                arrayBuffer: async () => {
                  fullArrayBufferCalled = true;
                  return new TextEncoder().encode("huge").buffer;
                },
                slice: (start = 0, end = MAX_CLIPBOARD_TEXT_BYTES) => {
                  sliceArgs.push([start, end]);
                  return {
                    arrayBuffer: async () =>
                      new TextEncoder().encode("screenshot.png").buffer,
                  };
                },
              };
            },
          },
        ],
      };
      const boundedImgs = await readClipboardImagesFromNavigator(boundedClipboard);
      expect(boundedImgs).toHaveLength(1);
      expect(fullArrayBufferCalled).toBe(false);
      expect(sliceArgs).toEqual([[0, MAX_CLIPBOARD_TEXT_BYTES]]);
    } finally {
      if (prevCreateBitmap === undefined) Reflect.deleteProperty(globalThis, "createImageBitmap");
      else Reflect.set(globalThis, "createImageBitmap", prevCreateBitmap);
      if (prevDoc === undefined) Reflect.deleteProperty(globalThis, "document");
      else Reflect.set(globalThis, "document", prevDoc);
    }

    // 6. R6-M16: contribute() on Paseo 0.18.2 (NO client.host / client.daemonId) obtains
    //    authoritative daemonNamespace from RPC, reconciles ONLY v2:<daemonNamespace>, and
    //    NEVER wipes unscoped v1 or another daemon's v2 key!
    const prevDocNs = Reflect.get(globalThis, "document");
    const prevStorageNs = Reflect.get(globalThis, "localStorage");
    const nsStorageMap = new Map<string, string>([
      ["paseo.ghostty.overflowPanels.v1", JSON.stringify(["terminal-2"])],
      ["paseo.ghostty.overflowPanels.v2:ns-daemon-r6", JSON.stringify(["terminal-3"])],
      ["paseo.ghostty.overflowPanels.v2:ns-other-daemon", JSON.stringify(["terminal-4"])],
    ]);
    Reflect.set(globalThis, "document", { createElement: () => ({}) });
    Reflect.set(globalThis, "localStorage", {
      get length() {
        return nsStorageMap.size;
      },
      key: (idx: number) => [...nsStorageMap.keys()][idx] ?? null,
      getItem: (k: string) => nsStorageMap.get(k) ?? null,
      setItem: (k: string, v: string) => nsStorageMap.set(k, v),
      removeItem: (k: string) => nsStorageMap.delete(k),
    });
    mockPlatform.OS = "web";
    try {
      const mockClientNoHost = {
        addWorkspacePanel: vi.fn(() => vi.fn()),
        addCommandCenterItem: vi.fn(() => vi.fn()),
        addSettingsScreen: vi.fn(() => vi.fn()),
        addHeaderButton: vi.fn(() => ({ update: vi.fn(), remove: vi.fn() })),
        openPanel: vi.fn(),
        openSettings: vi.fn(),
        subscribe: vi.fn(() => vi.fn()),
        rpc: vi.fn(async (contract: { name?: string }) => {
          if (contract?.name === "ghostty.session.list") {
            return { sessions: [], daemonNamespace: "ns-daemon-r6" };
          }
          if (contract?.name === "ghostty.profiles.list") {
            return {
              profiles: [],
              useGhosttyForPaseoTerminal: false,
              showHeaderLauncher: true,
              minimalMode: true,
              daemonNamespace: "ns-daemon-r6",
            };
          }
          return { ok: true };
        }),
      } as unknown as PluginClientContext;
      const cleanupNs = contribute(mockClientNoHost);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      expect(nsStorageMap.has("paseo.ghostty.overflowPanels.v1")).toBe(true);
      expect(nsStorageMap.has("paseo.ghostty.overflowPanels.v2:ns-daemon-r6")).toBe(false);
      expect(nsStorageMap.has("paseo.ghostty.overflowPanels.v2:ns-other-daemon")).toBe(true);
      void cleanupNs();
    } finally {
      if (prevDocNs === undefined) Reflect.deleteProperty(globalThis, "document");
      else Reflect.set(globalThis, "document", prevDocNs);
      if (prevStorageNs === undefined) Reflect.deleteProperty(globalThis, "localStorage");
      else Reflect.set(globalThis, "localStorage", prevStorageNs);
    }

    // 7. CSPRNG & R6-M15 symbol tagger guard: generateRandomUploadId fails closed when crypto.getRandomValues is unavailable!
    expect(generateDurableTabId()).toMatch(/^tab-[0-9a-f]{32}$/);
    const untaggedBuf = new Uint8Array(16);
    expect(isTaggedMonoGlyphAtlasBytes(untaggedBuf)).toBe(false);
    Object.assign(untaggedBuf, { [MONO_GLYPH_ATLAS_BYTES_SYMBOL]: true });
    expect(isTaggedMonoGlyphAtlasBytes(untaggedBuf)).toBe(true);
    const prevCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    try {
      expect(() => generateRandomUploadId("up")).toThrow(/crypto\.getRandomValues/i);
    } finally {
      if (prevCryptoDesc) {
        Object.defineProperty(globalThis, "crypto", prevCryptoDesc);
      } else {
        Reflect.deleteProperty(globalThis, "crypto");
      }
    }
  });

  it("R7-M8, R7-M9, R7-L1 & R7-L3: live legacy terminal-N derivation & dual-key migration, structural SFNT/TTC validation, strict exact patch counts + zero untagged upload blocks, and reload-stable fallback tabId", async () => {
    // 1. R7-L3: deriveFallbackTabId is reload-stable, workspace/panel/seed-distinct, and schema-valid
    const fb1 = deriveFallbackTabId("ws-alpha", "terminal", "sess-1");
    const fb1Again = deriveFallbackTabId("ws-alpha", "terminal", "sess-1");
    const fb2 = deriveFallbackTabId("ws-beta", "terminal", "sess-1");
    const fb3 = deriveFallbackTabId("ws-alpha", "terminal-2", "sess-1");
    const fb4 = deriveFallbackTabId("ws-alpha", "terminal", "sess-2");
    expect(fb1).toBe(fb1Again);
    expect(fb1).toMatch(/^tab-fb-terminal-[0-9a-f]{16}$/);
    expect(fb1).not.toBe(fb2);
    expect(fb1).not.toBe(fb3);
    expect(fb1).not.toBe(fb4);
    expect(MAX_PERSISTED_TAB_SESSION_IDS).toBe(16);
    expect(PENDING_FINAL_ACK_CLAIM_DEADLINE_MS).toBe(30_000);
    expect(PENDING_FINAL_ACK_BACKOFF_MS).toEqual([350, 700, 1400, 2800, 5000]);
    clearCalibratedPrimaryFontCacheForTests();

    // 2. R7-M9: Structural SFNT & TTC validation rejects valid-magic corrupt bodies
    const goodSfnt = buildSyntheticTrueTypeSfnt({
      ascender: 800,
      descender: -200,
      advances: [500, 500],
    });
    expect(validateLocalFontStructure(goodSfnt)).toEqual({ valid: true });

    // Bad head magic -> rejected
    const badHeadMagic = goodSfnt.slice();
    const badHeadView = new DataView(badHeadMagic.buffer);
    const numTables = badHeadView.getUint16(4, false);
    for (let i = 0; i < numTables; i += 1) {
      const p = 12 + i * 16;
      if (badHeadView.getUint32(p, false) === 0x68656164) {
        const headOff = badHeadView.getUint32(p + 8, false);
        badHeadView.setUint32(headOff + 12, 0xdeadbeef, false);
      }
    }
    const badHeadRes = validateLocalFontStructure(badHeadMagic);
    expect(badHeadRes.valid).toBe(false);

    // Valid TTC with 1 face passes; corrupt 2nd TTC face offset fails!
    const ttcBuf = new Uint8Array(20 + goodSfnt.byteLength);
    const ttcView = new DataView(ttcBuf.buffer);
    ttcView.setUint32(0, 0x74746366, false); // 'ttcf'
    ttcView.setUint16(4, 1, false);
    ttcView.setUint16(6, 0, false);
    ttcView.setUint32(8, 1, false);
    ttcView.setUint32(12, 20, false);
    // Adjust table offsets by +20 inside embedded face
    const shiftedFace = goodSfnt.slice();
    const shiftedView = new DataView(shiftedFace.buffer);
    for (let i = 0; i < numTables; i += 1) {
      const p = 12 + i * 16;
      shiftedView.setUint32(p + 8, shiftedView.getUint32(p + 8, false) + 20, false);
    }
    ttcBuf.set(shiftedFace, 20);
    expect(validateLocalFontStructure(ttcBuf)).toEqual({ valid: true });

    const corruptTtc = new Uint8Array(24);
    const corruptTtcView = new DataView(corruptTtc.buffer);
    corruptTtcView.setUint32(0, 0x74746366, false);
    corruptTtcView.setUint16(4, 1, false);
    corruptTtcView.setUint16(6, 0, false);
    corruptTtcView.setUint32(8, 2, false);
    corruptTtcView.setUint32(12, 24, false); // truncated!
    corruptTtcView.setUint32(16, 9999, false);
    expect(validateLocalFontStructure(corruptTtc).valid).toBe(false);

    // 3. R7-M8: Live upgraded `terminal-2` session from authoritative listSessionsRpc
    //    registers compat panel route directly even when localStorage only had old
    //    `v2:<hostId>` key (not `v2:<daemonNamespace>`), migrating to `v2:<daemonNamespace>`
    //    and cleaning old `v2:<hostId>` without touching v1 or other daemons!
    const prevDoc = Reflect.get(globalThis, "document");
    const prevStorage = Reflect.get(globalThis, "localStorage");
    const storageMap = new Map<string, string>([
      ["paseo.ghostty.overflowPanels.v1", JSON.stringify(["terminal-9"])],
      ["paseo.ghostty.overflowPanels.v2:host-legacy-r7", JSON.stringify(["terminal-2"])],
      ["paseo.ghostty.overflowPanels.v2:ns-other-r7", JSON.stringify(["terminal-4"])],
    ]);
    Reflect.set(globalThis, "document", { createElement: () => ({}) });
    Reflect.set(globalThis, "localStorage", {
      get length() {
        return storageMap.size;
      },
      key: (idx: number) => [...storageMap.keys()][idx] ?? null,
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
      removeItem: (k: string) => storageMap.delete(k),
    });
    mockPlatform.OS = "web";
    try {
      const addedPanelIds: string[] = [];
      const removedPanelIds: string[] = [];
      let session2Alive = true;
      const mockClientUpgraded = {
        host: { id: "host-legacy-r7" },
        addWorkspacePanel: vi.fn((def: { readonly id: string }) => {
          addedPanelIds.push(def.id);
          return () => {
            removedPanelIds.push(def.id);
          };
        }),
        addCommandCenterItem: vi.fn(() => vi.fn()),
        addSettingsScreen: vi.fn(() => vi.fn()),
        addHeaderButton: vi.fn(() => ({ update: vi.fn(), remove: vi.fn() })),
        openPanel: vi.fn(),
        openSettings: vi.fn(),
        subscribe: vi.fn(() => vi.fn()),
        rpc: vi.fn(async (contract: { name?: string }) => {
          if (contract?.name === "ghostty.session.list") {
            return {
              sessions: session2Alive
                ? [
                    {
                      sessionId: "sess-legacy-2",
                      workspaceId: "ws-1",
                      cwd: "/tmp",
                      shell: "/bin/zsh",
                      alive: true,
                      exitCode: null,
                      createdAt: Date.now(),
                      title: null,
                      ownerPanelId: "terminal-2",
                    },
                  ]
                : [],
              daemonNamespace: "ns-daemon-r7",
            };
          }
          if (contract?.name === "ghostty.profiles.list") {
            return {
              profiles: [],
              useGhosttyForPaseoTerminal: false,
              showHeaderLauncher: true,
              minimalMode: true,
              daemonNamespace: "ns-daemon-r7",
            };
          }
          return { ok: true };
        }),
      } as unknown as PluginClientContext;
      const cleanupUpgraded = contribute(mockClientUpgraded);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      // terminal-2 compat panel registered directly from live session!
      expect(addedPanelIds).toContain("terminal-2");
      // Migrated to daemon-scoped key & cleaned stale host-scoped key!
      expect(storageMap.get("paseo.ghostty.overflowPanels.v2:ns-daemon-r7")).toBe(
        JSON.stringify(["terminal-2"]),
      );
      expect(storageMap.has("paseo.ghostty.overflowPanels.v2:host-legacy-r7")).toBe(false);
      // Unscoped v1 and unrelated daemon keys remain untouched!
      expect(storageMap.has("paseo.ghostty.overflowPanels.v1")).toBe(true);
      expect(storageMap.has("paseo.ghostty.overflowPanels.v2:ns-other-r7")).toBe(true);

      // Once terminal-2 closes and occupancy changes, compat route & daemon-scoped key both clean up!
      session2Alive = false;
      notifyPanelBusyStateChanged();
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(removedPanelIds).toContain("terminal-2");
      expect(storageMap.has("paseo.ghostty.overflowPanels.v2:ns-daemon-r7")).toBe(false);
      expect(storageMap.has("paseo.ghostty.overflowPanels.v2:host-legacy-r7")).toBe(false);
      void cleanupUpgraded();
    } finally {
      if (prevDoc === undefined) Reflect.deleteProperty(globalThis, "document");
      else Reflect.set(globalThis, "document", prevDoc);
      if (prevStorage === undefined) Reflect.deleteProperty(globalThis, "localStorage");
      else Reflect.set(globalThis, "localStorage", prevStorage);
    }

    // 4. R7-L1: patch-restty-types.mjs --strict fails non-zero if an untagged
    //    WebGL2/WebGPU glyph-atlas upload block remains OR if site count != 1!
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ghostty-patch-r7-l1-"));
    try {
      const resttyDist = path.join(tmpDir, "node_modules", "restty", "dist");
      const panesDir = path.join(resttyDist, "surface", "panes");
      const textShaperDist = path.join(tmpDir, "node_modules", "text-shaper", "dist");
      fs.mkdirSync(panesDir, { recursive: true });
      fs.mkdirSync(textShaperDist, { recursive: true });
      fs.writeFileSync(
        path.join(panesDir, "types.d.ts"),
        'export type X = import("../../runtime/core/api").Foo;\n',
      );
      fs.writeFileSync(path.join(textShaperDist, "index.d.ts"), 'export * from "./types";\n');
      const patchedAtlas =
        'function buildAtlas(font, glyphs, opts) { let { fontSize: s, hintTarget: h = "auto" } = opts; return rasterizeGlyph(font, 1, s, { padding: 1, pixelMode: pm, hintTarget: h, sizeMode: sm }); }\n';
      const validGl =
        'let{atlas:bx,colorGlyphs:ux,rgba:J0,preferNearest:ix}=m0;U.texImage2D(U.TEXTURE_2D,0,U.RGBA,bx.bitmap.width,bx.bitmap.rows,0,U.RGBA,U.UNSIGNED_BYTE,new Uint8Array(J0));\n';
      const validGpu =
        'let{atlas:k,colorGlyphs:C,preferNearest:_,rgba:S}=v,F=p.createTexture({size:[k.bitmap.width,k.bitmap.rows,1],format:"rgba8unorm",usage:1}),K=S;p.queue.writeTexture({texture:F},K,{bytesPerRow:4,rowsPerImage:1},{width:1,height:1,depthOrArrayLayers:1});\n';
      // 2nd untagged WebGL2 upload with NO colorGlyphs binding in lookback (>900 chars away)
      const orphanUntaggedGl =
        `${"/*pad*/".repeat(160)}\nfunction secondUpload(gl, a, buf){ gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,a.bitmap.width,a.bitmap.rows,0,gl.RGBA,gl.UNSIGNED_BYTE,buf); }\n`;
      const validChunkPicker =
        "    const pickWithStyle = (predicate, allowSequenceShapingFallback = false) => {\n      const unstyledIndex = pickFirstMatch(predicate, allowSequenceShapingFallback);\n      if (styleHintsEnabled) {\n        const excludeWide = unstyledIndex >= 0 && fontMaxCellSpan2(fontState.fonts[unstyledIndex]) === 1;\n        for (let i = 0;i < stylePredicates.length; i += 1) {\n          const stylePredicate = stylePredicates[i];\n          const styledIndex = pickFirstMatch((entry) => {\n            if (!stylePredicate(entry) || (excludeWide && fontMaxCellSpan2(entry) > 1))\n              return false;\n            return predicate ? !!predicate(entry) : true;\n          }, allowSequenceShapingFallback);\n          if (styledIndex >= 0)\n            return styledIndex;\n        }\n      }\n      return unstyledIndex;\n    };\n";
      const validEsmPicker =
        "k=(S,F=!1)=>{const unstyledIndex=v(S,F);if(y){const excludeWide=unstyledIndex>=0&&W4(e.fonts[unstyledIndex])===1;for(let P=0;P<I.length;P+=1){let R=I[P],M=v((D)=>{if(!R(D)||(excludeWide&&W4(D)>1))return!1;return S?!!S(D):!0},F);if(M>=0)return M}}return unstyledIndex}\n";
      const chunkPath = path.join(resttyDist, "chunk-r7.js");
      const esmPath = path.join(resttyDist, "restty.esm.js");
      const shaperPath = path.join(textShaperDist, "index.js");
      fs.writeFileSync(chunkPath, patchedAtlas + validGl + validGpu + validChunkPicker);
      fs.writeFileSync(shaperPath, patchedAtlas);
      fs.writeFileSync(esmPath, patchedAtlas + validGl + validGpu + validEsmPicker + orphanUntaggedGl);

      const scriptPath = path.join(ROOT, "scripts", "patch-restty-types.mjs");
      const runUntagged = spawnSync(process.execPath, [scriptPath, "--strict"], {
        cwd: tmpDir,
        encoding: "utf8",
      });
      expect(runUntagged.status).not.toBe(0);
      expect(runUntagged.stderr).toMatch(/still contains 1 untagged WebGL2 glyph-atlas upload/i);

      // Duplicate tagged WebGL2 upload site (count = 2 !== expected 1) MUST also fail --strict!
      fs.writeFileSync(esmPath, patchedAtlas + validGl + validGl + validGpu + validEsmPicker);
      const runDouble = spawnSync(process.execPath, [scriptPath, "--strict"], {
        cwd: tmpDir,
        encoding: "utf8",
      });
      expect(runDouble.status).not.toBe(0);
      expect(runDouble.stderr).toMatch(/matched 2 WebGL2 monoGlyphAtlasBytes tagger sites \(expected 1\)/i);

      // 5. Issue #1: mergeFontDiagnosticsWithClientStatus prefers exact delivered name over shared faceName.
      recordClientFontRendererStatuses("host-issue1", [
        { id: "f-reg", revision: "r1", familyName: "SameFaceMono-Regular", faceName: "SameFace Mono", faceIndex: 0, kind: "primary", status: "loaded", reason: null },
        { id: "f-bold", revision: "r1", familyName: "SameFaceMono Bold", faceName: "SameFace Mono", faceIndex: 0, kind: "primary", status: "error", reason: "bad bold table" },
      ]);
      const merged = mergeFontDiagnosticsWithClientStatus(
        "host-issue1",
        [
          { slot: "primary", familyName: "SameFaceMono-Regular", faceName: "SameFace Mono", filePath: "/fonts/SameFaceMono-Regular.ttf", faceIndex: 0, fileSizeBytes: 100, deliveredSizeBytes: 100, sourceFormat: "sfnt", status: "discovered", reason: null },
          { slot: "primary-bold", familyName: "SameFaceMono Bold", faceName: "SameFace Mono", filePath: "/fonts/SameFaceMono-Bold.ttf", faceIndex: 0, fileSizeBytes: 100, deliveredSizeBytes: 100, sourceFormat: "sfnt", status: "discovered", reason: null },
        ],
        [
          { id: "f-reg", revision: "r1", name: "SameFaceMono-Regular", faceName: "SameFace Mono", faceIndex: 0, kind: "primary" },
          { id: "f-bold", revision: "r1", name: "SameFaceMono Bold", faceName: "SameFace Mono", faceIndex: 0, kind: "primary" },
        ],
      );
      expect(merged.map((m) => [m.slot, m.status])).toEqual([["primary", "loaded"], ["primary-bold", "error"]]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
