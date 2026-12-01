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
import { Icon, Loading } from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_GHOSTTY_SETTINGS,
  DEFAULT_GHOSTTY_TAB_STATE,
  GhosttyTabStateSchema,
  abortAttachmentUploadRpc,
  ackInitialAttachRpc,
  ackLaunchRequestRpc,
  claimLaunchRequestRpc,
  cleanupDetachedSessionsRpc,
  closeSessionRpc,
  confirmHandoverRpc,
  createSessionRpc,
  formatStreamRecoveryError,
  getSessionRpc,
  ghosttySettings,
  launchEventsSub,
  listFontsRpc,
  listTerminalProfilesRpc,
  listTmuxSessionsRpc,
  parseStreamRecoveryError,
  readFontChunkRpc,
  readFontFileRpc,
  releaseFontTransferRpc,
  releaseTabOwnershipRpc,
  renewTabOwnershipRpc,
  resizeSessionRpc,
  sessionOutputSub,
  sessionStatusSub,
  sessionWatchSub,
  statFontTransferRpc,
  uploadAttachmentChunkRpc,
  verifyLocalFileRpc,
  writeInputRpc,
  type FontDescriptor,
  type FontDiagnosticEntry,
  type GhosttyLaunchEvent,
  type GhosttyRenderer,
  type GhosttySettings,
  type GhosttyTabState,
  type PtyBackend,
  type SessionStatusEvent,
  type SessionWatchEvent,
  type StreamRecoveryError,
  type StreamSubscribeMode,
  type TerminalProfileInfo,
  type TmuxSessionInfo,
} from "../shared/contracts";
import { encodeAttachmentChunkFrame } from "../shared/attachment-frame";
import {
  computeStartupReplyKey,
  decodeStreamFrame,
  extractStartupQueryReplies,
  reconcileStreamFrame,
} from "../shared/stream-frame";
import { CURATED_GHOSTTY_THEMES } from "../shared/themes";
import { useGhosttyTranslation } from "./i18n";
import { GHOSTTY_PLUGIN_ICON } from "./icon";
import {
  clearEvictedPanelSession,
  clearLaunchTargetPanel,
  clearPanelSlotReservationForPanel,
  consumeRevealOpen,
  getLaunchTargetPanel,
  getProtectedSessionIdsForWorkspace,
  getRequestIdsTargetedToOtherPanels,
  getTakeoverRequestIdsForPanel,
  getTargetedRequestIdsForPanel,
  notifyPanelBusyStateChanged,
  recordEvictedPanelSession,
  registerMountedPanel,
} from "./panel-registry";
import {
  ackPendingClientLaunch,
  claimPendingClientLaunch,
  consumePendingLaunchError,
  consumePendingPanelNotice,
  publishFontDiagnostics,
  publishGhosttyLauncherSettings,
  recordClientFontRendererStatuses,
  subscribePendingClientLaunch,
  subscribePendingLaunchError,
  subscribePendingPanelNotice,
  unregisterMinimalModeToggle,
  unregisterTakeoverToggle,
  type ClientFontRendererStatusRecord,
  type GhosttyPendingLaunchError,
  type GhosttyPendingPanelNotice,
  type LeasedPendingClientLaunch,
} from "./settings-screen";
import {
  GhosttyWebTerminalCanvas,
  MAX_IMPORT_BATCH_BYTES,
  MAX_IMPORT_BATCH_FILES,
  clearCalibratedPrimaryFontCacheForTests,
  clearRendererBackendFailure,
  computeSha256Hex,
  deriveFallbackTabId,
  encodeImportedPathsForTerminal,
  generateDurableTabId,
  generateRandomUploadId,
  isWebHost,
  probeWebGpuOrWebGl2Support,
  reportRendererBackendFailure,
  subscribeWebOfflineEvent,
  type AppliedFontsReport,
  type GhosttyWebTerminalHandle,
  type LoadFontsResult,
  type LocalFontBuffer,
  type TerminalConnectInfo,
  type TerminalImportPayload,
  type TerminalInputMeta,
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
  readonly cjkFontScale: number;
}

interface SessionGridSize {
  readonly sessionId: string;
  readonly cols: number;
  readonly rows: number;
}

interface ActiveStartupDeliveryState {
  sessionId: string | null;
  sessionGen: number;
  readonly kindCounts: Map<string, number>;
  readonly pendingReplyPromises: Promise<boolean>[];
  ackInFlight: boolean;
}

interface ProvisionalHandoverTarget {
  readonly slotId: number;
  readonly handoverId: number;
  readonly sessionId: string;
  readonly sessionGen: number;
  readonly subNonce: number;
  readonly statusSubNonce: number;
  readonly outputViewerId: string;
  readonly statusViewerId: string;
  readonly shell: string;
  readonly cwd: string;
  readonly backend: PtyBackend;
  readonly streamOffset: number;
  readonly cols: number;
  readonly rows: number;
  readonly tmuxName?: string;
  rendererReady: boolean;
  canvasConnectedNotified: boolean;
  reconstructing: boolean;
  outputHasBeenLive: boolean;
  statusHasBeenLive: boolean;
  initialAckRequired: boolean;
  initialAckConfirmed: boolean;
  startupAckInFlight: boolean;
  startupFailed: boolean;
  confirmingHandover: boolean;
  readonly startupReplyKindCounts: Map<string, number>;
  readonly pendingStartupReplyPromises: Promise<boolean>[];
  gpuBackend: string;
  fontWarning: boolean;
  observedCols: number | null;
  observedRows: number | null;
}

interface CachedFontEntry {
  readonly data: Uint8Array;
  readonly name: string;
  readonly cachedAt: number;
  readonly verified: boolean;
  readonly fallbackReason: string | null;
}

export type AttachSessionResult =
  | "attached"
  | "missing"
  | "exited"
  | "cancelled"
  | "retryable_error";

export interface PendingInitialBoundaryAck {
  readonly streamGeneration: number;
  readonly appliedOffset: number;
}

export interface StagedHandoverFrame {
  readonly bytes: Uint8Array;
  readonly streamGeneration: number;
  readonly isReplay: boolean;
  readonly isCatchup: boolean;
  readonly isReplayEnd: boolean;
  readonly isPrimaryViewer: boolean;
  readonly isInitial: boolean;
  readonly isPostReplayEnd: boolean;
}

export interface StagedHandoverStartupProbe {
  readonly bytes: Uint8Array;
  readonly streamGeneration: number;
  readonly appliedOffset: number;
  readonly isPrimaryViewer: boolean;
  readonly isInitial: boolean;
}

export interface StagedHandoverPushResult {
  readonly kind:
    | "invalid"
    | "duplicate"
    | "staged"
    | "gap"
    | "exited"
    | "startup_probe";
  readonly canCommit: boolean;
  readonly overflowed: boolean;
  readonly startupProbe?: StagedHandoverStartupProbe;
}

export interface StagedHandoverDrainResult {
  readonly frames: readonly StagedHandoverFrame[];
  readonly appliedOffset: number;
  readonly overflowed: boolean;
  readonly totalBytes: number;
  readonly isPrimaryViewer: boolean;
}

export interface StagedHandoverBuffer {
  markLive(): boolean;
  markStatusLive(): boolean;
  invalidateReadiness(): void;
  pushRawFrame(rawChunk: Uint8Array): StagedHandoverPushResult;
  canCommit(): boolean;
  isOverflowed(): boolean;
  hasReplayEnd(): boolean;
  getAppliedOffset(): number;
  isPrimaryViewer(): boolean;
  consumePendingInitialAck(): PendingInitialBoundaryAck | null;
  drain(): StagedHandoverDrainResult;
}

export interface GapRecoveryOptions {
  readonly isReconstructing: boolean;
  readonly isInitialPending?: boolean;
  readonly rendererPreserved?: boolean;
}

export type GapRecoveryDecision =
  | {
      readonly action: "resume_from_applied";
      readonly nextOffset: number;
      readonly nextMode: StreamSubscribeMode;
    }
  | {
      readonly action: "reset_to_ring_start";
      readonly nextOffset: number;
      readonly nextMode: StreamSubscribeMode;
    };

export type ResyncDecision =
  | { readonly action: "ignore" }
  | { readonly action: "duplicate" }
  | { readonly action: "exhausted"; readonly message: string }
  | { readonly action: "recover"; readonly recovery: StreamRecoveryError };

export interface ResyncTracker {
  recordProgress(newAppliedOffset: number, deliveredBytes?: number): boolean;
  setRequestedOffset(nextOffset: number): void;
  evaluateRecovery(
    sessionId: string,
    subNonce: number,
    rawMessage: string,
  ): ResyncDecision;
  reset(initialOffset: number): void;
  getAttempts(): number;
}

export interface AutoRecoveryBudget {
  tryConsume(now?: number): boolean;
  getRecentCount(now?: number): number;
  reset(): void;
}

export const MAX_AUTO_GPU_RECOVERIES = 3;
export const AUTO_GPU_RECOVERY_WINDOW_MS = 30_000;

/**
 * Sliding-window budget bounding automatic GPU context-loss recoveries so
 * transient macOS/Electron sleep or swapchain losses self-heal seamlessly
 * without ever entering an infinite reload loop.
 */
export function createAutoRecoveryBudget(
  maxAttempts: number = MAX_AUTO_GPU_RECOVERIES,
  windowMs: number = AUTO_GPU_RECOVERY_WINDOW_MS,
): AutoRecoveryBudget {
  const safeMax =
    Number.isInteger(maxAttempts) && maxAttempts >= 0 ? maxAttempts : 0;
  const safeWindow =
    Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 1;
  const timestamps: number[] = [];

  const prune = (now: number): void => {
    const cutoff = now - safeWindow;
    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift();
    }
  };

  return {
    tryConsume(now: number = Date.now()): boolean {
      prune(now);
      if (timestamps.length >= safeMax) {
        return false;
      }
      timestamps.push(now);
      return true;
    },
    getRecentCount(now: number = Date.now()): number {
      prune(now);
      return timestamps.length;
    },
    reset(): void {
      timestamps.length = 0;
    },
  };
}

export const MAX_STAGED_HANDOVER_BYTES = 512 * 1024;
export const HANDOVER_TIMEOUT_MS = 10_000;
export const HANDOVER_CONFIRM_TIMEOUT_MS = 5_000;
export const MAX_CONCURRENT_FONT_FETCHES = 2;
export const STARTUP_REPLY_BACKOFF_MS: readonly number[] = [50, 100, 200, 400];
export const ACK_INITIAL_BACKOFF_MS: readonly number[] = [50, 100, 200, 400];
export const RESIZE_RETRY_BACKOFF_MS: readonly number[] = [100, 250, 500, 1000];
export const LAUNCH_RETRY_BACKOFF_MS: readonly number[] = [250, 500, 1000];
export const MAX_LAUNCH_ATTACH_ATTEMPTS = LAUNCH_RETRY_BACKOFF_MS.length;
const LEASED_WAIT_BACKOFF_MS: readonly number[] = [100, 200, 300];

export const MAX_FONT_CACHE_BYTES = 256 * 1024 * 1024;
export const MAX_GLOBAL_FONT_MEMORY_BYTES = 320 * 1024 * 1024;
export const FONT_CHUNK_BYTES = 2 * 1024 * 1024;
export const CHUNKED_FONT_THRESHOLD_BYTES = 4 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024;
export const ATTACHMENT_CHUNK_BYTES = 2 * 1024 * 1024;
export const MAX_PANEL_SESSIONS = 8;
export const MAX_PERSISTED_TAB_SESSION_IDS = 16;
export const PENDING_FINAL_ACK_CLAIM_DEADLINE_MS = 30_000;
export const PENDING_FINAL_ACK_BACKOFF_MS: readonly number[] = [
  350, 700, 1_400, 2_800, 5_000,
];
export const LOCAL_FILE_VERIFY_SAMPLE_BYTES = 65536;
const PENDING_TAKEOVER_TTL_MS = 60_000;
const MAX_PENDING_TAKEOVER_QUEUE = 16;
const FONT_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CONSECUTIVE_RESYNC_ATTEMPTS = 5;
const MAX_CONSECUTIVE_STATUS_SUB_RETRIES = 5;
const MAX_STARTUP_REPLY_ATTEMPTS = 4;
const MAX_ACK_INITIAL_ATTEMPTS = 4;
const MAX_DRAIN_CLAIMS_PER_PASS = 16;
const MAX_CONSECUTIVE_DRAIN_PASSES = 4;
const MAX_TRACKED_LAUNCH_ATTEMPTS = 128;
const INLINE_NOTICE_AUTO_DISMISS_MS = 2_500;
const BUSY_HINT_AUTO_DISMISS_MS = 5_000;
const INPUT_ERROR_TOAST_COOLDOWN_MS = 3000;

let nextPanelInstanceId = 0;

export interface PanelSessionEntry {
  readonly sessionId: string;
  readonly title: string | null;
  readonly shell: string;
  readonly alive: boolean;
}

interface PendingTakeoverQueueEntry {
  readonly requestId: string;
  readonly source: "server" | "client";
  readonly allowReplaceBusy: boolean;
  readonly createdAt: number;
}

/**
 * R5-M7: Strictly require trusted local host ID (`host.id === "local"`) — NEVER
 * trust user-editable `host.label` (e.g. `label: "local"` on a remote SSH host)
 * to enter the URI-only local-path fast path!
 */
export function isLocalDaemonHost(
  host: { readonly id?: string; readonly label?: string } | null | undefined,
): boolean {
  const id = (host?.id ?? "").trim().toLowerCase();
  return id === "local";
}

export interface LoadFontBytesChunkedOptions {
  readonly statFont?: (input: {
    id: string;
    revision?: string;
  }) => Promise<{
    readonly id: string;
    readonly revision: string;
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly sourceFormat?: string;
    readonly transferToken?: string;
  }>;
  readonly releaseTransfer?: (input: {
    transferToken: string;
  }) => Promise<{ readonly ok: boolean }>;
  readonly onCryptoUnavailable?: (reason: string) => void;
}

export async function loadFontBytesChunked(
  descriptor: Pick<
    FontDescriptor,
    "id" | "revision" | "bytes" | "sha256" | "chunkedRecommended"
  >,
  readSingle: (input: {
    id: string;
    revision?: string;
  }) => Promise<Uint8Array>,
  readChunk: (input: {
    id: string;
    revision?: string;
    offset: number;
    length: number;
    transferToken?: string;
  }) => Promise<Uint8Array>,
  shouldAbort: () => boolean = () => false,
  computeHash: (bytes: Uint8Array) => Promise<string | null> = computeSha256Hex,
  options?: LoadFontBytesChunkedOptions,
): Promise<Uint8Array> {
  if (shouldAbort()) {
    return new Uint8Array(0);
  }
  let expectedTotal = Math.max(0, Math.floor(descriptor.bytes));
  let expectedSha256 = descriptor.sha256;
  let transferToken: string | undefined;

  // R4-M13 / R6-M9: Always call statFontTransferRpc before chunked download
  // (even for warm descriptors!) to acquire an isolated `transferToken`,
  // authoritative SHA-256, and exact transfer size!
  const willUseChunked =
    descriptor.chunkedRecommended === true ||
    expectedTotal > CHUNKED_FONT_THRESHOLD_BYTES;
  if (willUseChunked && typeof options?.statFont === "function") {
    const stat = await options.statFont({
      id: descriptor.id,
      revision: descriptor.revision,
    });
    if (
      typeof stat?.transferToken === "string" &&
      stat.transferToken.trim().length > 0
    ) {
      transferToken = stat.transferToken.trim();
    }
    if (shouldAbort()) {
      if (transferToken && typeof options.releaseTransfer === "function") {
        void options.releaseTransfer({ transferToken }).catch(() => undefined);
      }
      return new Uint8Array(0);
    }
    if (stat?.sha256) {
      expectedSha256 = stat.sha256;
    }
    if (typeof stat?.sizeBytes === "number" && stat.sizeBytes > 0) {
      expectedTotal = Math.floor(stat.sizeBytes);
    }
  }

  const releaseTransferIfNeeded = () => {
    if (transferToken && typeof options?.releaseTransfer === "function") {
      const tokenToRelease = transferToken;
      transferToken = undefined;
      void options
        .releaseTransfer({ transferToken: tokenToRelease })
        .catch(() => undefined);
    }
  };

  if (expectedTotal <= 0) {
    releaseTransferIfNeeded();
    throw new Error("Font descriptor has zero length");
  }
  const useChunked =
    descriptor.chunkedRecommended === true ||
    expectedTotal > CHUNKED_FONT_THRESHOLD_BYTES;

  let assembled: Uint8Array;
  let completedChunked = false;
  try {
    if (!useChunked) {
      assembled = await readSingle({
        id: descriptor.id,
        revision: descriptor.revision,
      });
      if (shouldAbort()) {
        return new Uint8Array(0);
      }
      if (assembled.byteLength === 0) {
        throw new Error("Font read returned empty payload");
      }
    } else {
      assembled = new Uint8Array(expectedTotal);
      let offset = 0;
      while (offset < expectedTotal) {
        if (shouldAbort()) {
          return new Uint8Array(0);
        }
        const length = Math.min(FONT_CHUNK_BYTES, expectedTotal - offset);
        const chunk = await readChunk({
          id: descriptor.id,
          revision: descriptor.revision,
          offset,
          length,
          ...(transferToken ? { transferToken } : {}),
        });
        if (shouldAbort()) {
          return new Uint8Array(0);
        }
        if (chunk.byteLength === 0) {
          throw new Error(
            `Unexpected EOF while streaming font chunk at offset ${offset}/${expectedTotal}`,
          );
        }
        if (chunk.byteLength !== length) {
          throw new Error(
            `Unexpected chunk length for font ${descriptor.id} at offset ${offset}: expected ${length}, got ${chunk.byteLength}`,
          );
        }
        if (offset + chunk.byteLength > expectedTotal) {
          throw new Error(
            `Chunk overflow for font ${descriptor.id}: ${offset + chunk.byteLength} > ${expectedTotal}`,
          );
        }
        assembled.set(chunk, offset);
        offset += chunk.byteLength;
      }
      if (offset !== expectedTotal) {
        throw new Error(
          `Truncated chunked font transfer: got ${offset} of ${expectedTotal} bytes`,
        );
      }
      completedChunked = true;
    }

    if (expectedSha256) {
      const actualSha256 = await computeHash(assembled);
      if (shouldAbort()) {
        completedChunked = false;
        return new Uint8Array(0);
      }
      if (actualSha256 === null) {
        options?.onCryptoUnavailable?.("Web Crypto unavailable");
      } else if (
        actualSha256.toLowerCase() !== expectedSha256.toLowerCase()
      ) {
        completedChunked = false;
        throw new Error(
          `SHA-256 mismatch for font ${descriptor.id}: expected ${expectedSha256.slice(0, 12)}, got ${actualSha256.slice(0, 12)}`,
        );
      }
    }
  } finally {
    if (!completedChunked) {
      releaseTransferIfNeeded();
    }
  }

  return assembled;
}

function createViewerId(
  panelId: number,
  channel: "out" | "sts",
  slotId: number,
  nonce: number,
): string {
  return `${channel}-p${panelId}-s${slotId}-n${nonce}`;
}

function allocateStartupReplyId(
  kindCounts: Map<string, number>,
  reply: string,
): string {
  const baseKey = computeStartupReplyKey(reply, 0);
  const occurrenceIndex = kindCounts.get(baseKey) ?? 0;
  kindCounts.set(baseKey, occurrenceIndex + 1);
  return computeStartupReplyKey(reply, occurrenceIndex);
}

/**
 * R5-M5: Runs an async worker over items with bounded concurrency while
 * preserving input priority order and isolating per-item failures.
 */
export async function mapWithConcurrencyLimit<TInput, TOutput>(
  items: readonly TInput[],
  concurrency: number,
  worker: (item: TInput, index: number) => Promise<TOutput | null>,
): Promise<TOutput[]> {
  if (items.length === 0) {
    return [];
  }
  const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  const results: Array<TOutput | null> = new Array<TOutput | null>(
    items.length,
  ).fill(null);
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      const currentIndex = nextIndex;
      if (currentIndex >= items.length) {
        return;
      }
      nextIndex = currentIndex + 1;
      try {
        results[currentIndex] = await worker(items[currentIndex], currentIndex);
      } catch {
        results[currentIndex] = null;
      }
    }
  };

  const workers: Promise<void>[] = [];
  for (let i = 0; i < limit; i += 1) {
    workers.push(runWorker());
  }
  await Promise.all(workers);

  const out: TOutput[] = [];
  for (const item of results) {
    if (item !== null) {
      out.push(item);
    }
  }
  return out;
}

/**
 * R4-M1 + R5-M1: Pure reply-suppression decision combining local renderer
 * reconstruction state, server-confirmed first-attach initial flag, and
 * server-assigned primary-viewer ownership.
 */
export function computeSuppressReplies(
  isReconstructing: boolean,
  isPrimaryViewer: boolean,
  isInitial: boolean = false,
): boolean {
  if (!isPrimaryViewer) {
    return true;
  }
  if (isInitial) {
    return false;
  }
  return isReconstructing;
}

/**
 * R6-M2: Selects the recovery subscription mode for an active session.
 * Preserves mode="initial" while a brand-new session's initial attach has not
 * yet completed (before REPLAY_END) so the server continues granting
 * STREAM_FLAG_INITIAL for unseen startup bytes.
 */
export function resolveRecoverySubscribeMode(
  isInitialPending: boolean,
  isReconstructing: boolean,
): StreamSubscribeMode {
  if (isInitialPending) {
    return "initial";
  }
  return isReconstructing ? "reconstruct" : "continue";
}

/**
 * R7-H1 + R8-M3: Distinguishes a stale-input reconnect after replay-ring wrap
 * (where the same mounted renderer is preserved at appliedOffset >= ringStartOffset
 * and can resume seamlessly without resetting scrollback/TUI state, preserving
 * "initial", "reconstruct", or "continue" mode) from a genuine unrecoverable
 * gap requiring emulator reset.
 */
export function decideGapRecovery(
  appliedOffset: number,
  ringStartOffset: number,
  optionsOrIsReconstructing: boolean | GapRecoveryOptions = false,
): GapRecoveryDecision {
  const safeApplied =
    Number.isSafeInteger(appliedOffset) && appliedOffset >= 0
      ? appliedOffset
      : 0;
  const safeRingStart =
    Number.isSafeInteger(ringStartOffset) && ringStartOffset >= 0
      ? ringStartOffset
      : 0;
  const isReconstructing =
    typeof optionsOrIsReconstructing === "boolean"
      ? optionsOrIsReconstructing
      : optionsOrIsReconstructing.isReconstructing;
  const isInitialPending =
    typeof optionsOrIsReconstructing === "boolean"
      ? false
      : Boolean(optionsOrIsReconstructing.isInitialPending);
  const rendererPreserved =
    typeof optionsOrIsReconstructing === "boolean"
      ? true
      : optionsOrIsReconstructing.rendererPreserved !== false;

  if (rendererPreserved && safeApplied >= safeRingStart) {
    return {
      action: "resume_from_applied",
      nextOffset: safeApplied,
      nextMode: resolveRecoverySubscribeMode(isInitialPending, isReconstructing),
    };
  }
  return {
    action: "reset_to_ring_start",
    nextOffset: safeRingStart,
    nextMode: isInitialPending ? "initial" : "reconstruct",
  };
}

/**
 * R3-H1 + R4-H1 + R6-M1 + R7-M1 + R7-M2 + R8-M1 + R8-M2: Bounded staging buffer
 * for provisional handover subscriptions. Holds incoming GTF\x01 frames
 * off-screen without touching the active terminal until BOTH output AND status
 * subscriptions are live (revokable via `invalidateReadiness()`) AND an ordered
 * STREAM_FLAG_REPLAY_END | STREAM_FLAG_SESSION_ALIVE boundary (with
 * isSessionExited === false AND overflowed === false) is observed on the output
 * stream.
 */
export function createStagedHandoverBuffer(
  maxBytes: number = MAX_STAGED_HANDOVER_BYTES,
  initialOffset: number = 0,
): StagedHandoverBuffer {
  const frames: StagedHandoverFrame[] = [];
  let totalBytes = 0;
  let appliedOffset =
    Number.isSafeInteger(initialOffset) && initialOffset >= 0
      ? initialOffset
      : 0;
  let isLive = false;
  let isStatusLive = false;
  let replayEndAlive = false;
  let sessionExited = false;
  let overflowed = false;
  let lastPrimaryViewer = false;
  let pendingInitialAck: PendingInitialBoundaryAck | null = null;

  const canCommit = (): boolean =>
    isLive && isStatusLive && replayEndAlive && !sessionExited && !overflowed;

  return {
    markLive(): boolean {
      isLive = true;
      return canCommit();
    },
    markStatusLive(): boolean {
      isStatusLive = true;
      return canCommit();
    },
    invalidateReadiness(): void {
      isLive = false;
      isStatusLive = false;
    },
    pushRawFrame(rawChunk: Uint8Array): StagedHandoverPushResult {
      if (sessionExited) {
        return { kind: "exited", canCommit: false, overflowed };
      }

      const frame = decodeStreamFrame(rawChunk);
      if (!frame) {
        return { kind: "invalid", canCommit: canCommit(), overflowed };
      }

      const reconciled = reconcileStreamFrame(appliedOffset, frame);
      if (reconciled.kind === "duplicate") {
        return { kind: "duplicate", canCommit: canCommit(), overflowed };
      }
      if (reconciled.kind === "gap") {
        return { kind: "gap", canCommit: false, overflowed };
      }

      if (reconciled.isStartupProbe) {
        lastPrimaryViewer = reconciled.isPrimaryViewer;
        return {
          kind: "startup_probe",
          canCommit: canCommit(),
          overflowed,
          startupProbe: {
            bytes: reconciled.bytes,
            streamGeneration: frame.streamGeneration,
            appliedOffset,
            isPrimaryViewer: reconciled.isPrimaryViewer,
            isInitial: reconciled.isInitial,
          },
        };
      }

      appliedOffset = reconciled.nextOffset;
      lastPrimaryViewer = reconciled.isPrimaryViewer;

      if (
        reconciled.isSessionExited ||
        (reconciled.isReplayEnd && !reconciled.isSessionAlive)
      ) {
        sessionExited = true;
        replayEndAlive = false;
        pendingInitialAck = null;
        return { kind: "exited", canCommit: false, overflowed };
      }

      const wasPostReplayEnd = replayEndAlive;

      if (reconciled.isReplayEnd && reconciled.isSessionAlive) {
        replayEndAlive = true;
        if (
          reconciled.isInitial &&
          reconciled.isPrimaryViewer &&
          frame.streamGeneration >= 1
        ) {
          pendingInitialAck = {
            streamGeneration: frame.streamGeneration,
            appliedOffset: reconciled.nextOffset,
          };
        }
      }

      if (reconciled.bytes.byteLength > 0) {
        if (reconciled.bytes.byteLength > maxBytes) {
          overflowed = true;
          frames.length = 0;
          totalBytes = 0;
        } else {
          while (
            totalBytes + reconciled.bytes.byteLength > maxBytes &&
            frames.length > 0
          ) {
            overflowed = true;
            const dropped = frames.shift();
            if (dropped) {
              totalBytes = Math.max(0, totalBytes - dropped.bytes.byteLength);
            }
          }
          frames.push({
            bytes: reconciled.bytes,
            streamGeneration: frame.streamGeneration,
            isReplay: reconciled.isReplay,
            isCatchup: reconciled.isCatchup,
            isReplayEnd: reconciled.isReplayEnd,
            isPrimaryViewer: reconciled.isPrimaryViewer,
            isInitial: reconciled.isInitial,
            isPostReplayEnd: wasPostReplayEnd,
          });
          totalBytes += reconciled.bytes.byteLength;
        }
      }

      return { kind: "staged", canCommit: canCommit(), overflowed };
    },
    canCommit,
    isOverflowed(): boolean {
      return overflowed;
    },
    hasReplayEnd(): boolean {
      return replayEndAlive;
    },
    getAppliedOffset(): number {
      return appliedOffset;
    },
    isPrimaryViewer(): boolean {
      return lastPrimaryViewer;
    },
    consumePendingInitialAck(): PendingInitialBoundaryAck | null {
      const current = pendingInitialAck;
      pendingInitialAck = null;
      return current;
    },
    drain(): StagedHandoverDrainResult {
      const drained = frames.splice(0, frames.length);
      const snapshot: StagedHandoverDrainResult = {
        frames: drained,
        appliedOffset,
        overflowed,
        totalBytes,
        isPrimaryViewer: lastPrimaryViewer,
      };
      totalBytes = 0;
      return snapshot;
    },
  };
}

/**
 * R3-M2 + R4-M3: Per-nonce overflow/gap recovery tracker.
 * Includes subNonce in deduplication keys so repeated overflows at the same
 * byte offset across new subscription nonces are never silently dropped,
 * separates requested offset advancement (setRequestedOffset, which preserves
 * attempts) from actual delivered byte progress (recordProgress, which resets
 * attempts only on > 0 forward payload bytes), and signals exhaustion cleanly
 * so the UI leaves Resyncing state.
 */
export function createResyncTracker(
  maxAttempts: number = MAX_CONSECUTIVE_RESYNC_ATTEMPTS,
): ResyncTracker {
  let attempts = 0;
  let lastDedupKey: string | null = null;
  let lastProgressOffset = 0;

  return {
    recordProgress(newAppliedOffset: number, deliveredBytes?: number): boolean {
      if (deliveredBytes !== undefined && deliveredBytes <= 0) {
        return false;
      }
      if (newAppliedOffset > lastProgressOffset) {
        lastProgressOffset = newAppliedOffset;
        attempts = 0;
        lastDedupKey = null;
        return true;
      }
      return false;
    },
    setRequestedOffset(nextOffset: number): void {
      if (Number.isSafeInteger(nextOffset) && nextOffset >= 0) {
        lastProgressOffset = nextOffset;
      }
    },
    evaluateRecovery(
      sessionId: string,
      subNonce: number,
      rawMessage: string,
    ): ResyncDecision {
      const recovery = parseStreamRecoveryError(rawMessage);
      if (!recovery) {
        return { action: "ignore" };
      }

      const dedupKey = `${sessionId}:${subNonce}:${rawMessage}`;
      if (lastDedupKey === dedupKey) {
        return { action: "duplicate" };
      }

      if (attempts >= maxAttempts) {
        return { action: "exhausted", message: rawMessage };
      }

      attempts += 1;
      lastDedupKey = dedupKey;
      return { action: "recover", recovery };
    },
    reset(initialOffset: number): void {
      attempts = 0;
      lastDedupKey = null;
      lastProgressOffset =
        Number.isSafeInteger(initialOffset) && initialOffset >= 0
          ? initialOffset
          : 0;
    },
    getAttempts(): number {
      return attempts;
    },
  };
}

interface ResidentFontRefRecord {
  count: number;
  readonly bytes: number;
  readonly cacheKey: string | null;
}

interface RendererFontRefRecord {
  count: number;
  readonly bytes: number;
}

class BoundedFontCache {
  private readonly entries = new Map<string, CachedFontEntry>();
  private readonly residentRefs = new Map<Uint8Array, ResidentFontRefRecord>();
  private readonly rendererRefs = new Map<Uint8Array, RendererFontRefRecord>();
  private totalBytes = 0;
  private inFlightBytes = 0;

  private isBufferPinned(data: Uint8Array): boolean {
    const rawRec = this.residentRefs.get(data);
    if (rawRec && rawRec.count > 0) {
      return true;
    }
    for (const [rendererBuf, rec] of this.rendererRefs) {
      if (rec.count > 0 && rendererBuf.buffer === data.buffer) {
        return true;
      }
    }
    return false;
  }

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

  /**
   * R7-H4: Computes unique backing-buffer bytes across cached raw fonts,
   * live pane resident refs, and unique calibrated / renderer-owned buffers
   * without double-counting any shared `ArrayBuffer`.
   */
  private totalChargedBytes(): number {
    const seenBuffers = new Map<ArrayBufferLike, number>();
    const addBuf = (data: Uint8Array) => {
      const prev = seenBuffers.get(data.buffer) ?? 0;
      if (data.byteLength > prev) {
        seenBuffers.set(data.buffer, data.byteLength);
      }
    };
    for (const entry of this.entries.values()) {
      addBuf(entry.data);
    }
    for (const [data, rec] of this.residentRefs) {
      if (rec.count > 0) {
        addBuf(data);
      }
    }
    for (const [data, rec] of this.rendererRefs) {
      if (rec.count > 0) {
        addBuf(data);
      }
    }
    let uniqueBytes = 0;
    for (const b of seenBuffers.values()) {
      uniqueBytes += b;
    }
    return uniqueBytes + this.inFlightBytes;
  }

  private computeResidentBytes(): number {
    const seenBuffers = new Map<ArrayBufferLike, number>();
    const addBuf = (data: Uint8Array) => {
      const prev = seenBuffers.get(data.buffer) ?? 0;
      if (data.byteLength > prev) {
        seenBuffers.set(data.buffer, data.byteLength);
      }
    };
    for (const [data, rec] of this.residentRefs) {
      if (rec.count > 0) {
        addBuf(data);
      }
    }
    for (const [data, rec] of this.rendererRefs) {
      if (rec.count > 0) {
        addBuf(data);
      }
    }
    let sum = 0;
    for (const b of seenBuffers.values()) {
      sum += b;
    }
    return sum;
  }

  private evictToFit(
    additionalBytes: number,
    budgetBytes: number = MAX_GLOBAL_FONT_MEMORY_BYTES,
  ): void {
    const now = Date.now();
    this.pruneExpired(now);
    while (
      this.totalChargedBytes() + additionalBytes > budgetBytes &&
      this.entries.size > 0
    ) {
      // Prefer evicting cache entries that are NOT currently pinned by live panes
      // or renderer-owned calibrated buffers.
      let candidateKey: string | undefined;
      for (const [k, entry] of this.entries) {
        if (!this.isBufferPinned(entry.data)) {
          candidateKey = k;
          break;
        }
      }
      if (candidateKey === undefined) {
        break;
      }
      this.evictKey(candidateKey);
    }
  }

  /**
   * R5-M10 / R6-H6 / R7-H4: Enforces a global module-level memory budget across
   * all panes covering retained cache (up to 256 MiB) + live resident &
   * calibrated renderer-owned buffers + concurrent in-flight transfers
   * (combined 320 MiB cap).
   */
  reserveInFlightBytes(requestedBytes: number): number {
    const safeBytes =
      Number.isFinite(requestedBytes) && requestedBytes > 0
        ? Math.floor(requestedBytes)
        : 0;
    if (safeBytes === 0) {
      return 0;
    }
    this.evictToFit(safeBytes, MAX_GLOBAL_FONT_MEMORY_BYTES);
    if (this.totalChargedBytes() + safeBytes > MAX_GLOBAL_FONT_MEMORY_BYTES) {
      return -1;
    }
    this.inFlightBytes += safeBytes;
    return safeBytes;
  }

  releaseInFlightBytes(reservedBytes: number): void {
    if (reservedBytes > 0) {
      this.inFlightBytes = Math.max(0, this.inFlightBytes - reservedBytes);
    }
  }

  /**
   * R6-H6: Acquires a live pane reference to an immutable shared `Uint8Array`
   * font backing buffer (zero `.slice()` copy!), charging uncached/evicted
   * buffers against the global 320 MiB memory budget through pane disposal.
   */
  acquireBuffer(data: Uint8Array, cacheKey: string | null = null): void {
    if (!data || data.byteLength === 0) {
      return;
    }
    const existing = this.residentRefs.get(data);
    if (existing) {
      existing.count += 1;
      return;
    }
    this.residentRefs.set(data, {
      count: 1,
      bytes: data.byteLength,
      cacheKey,
    });
  }

  releaseBuffer(data: Uint8Array): void {
    const existing = this.residentRefs.get(data);
    if (!existing) {
      return;
    }
    existing.count -= 1;
    if (existing.count <= 0) {
      this.residentRefs.delete(data);
    }
  }

  /**
   * R7-H4: Charges unique calibrated / renderer-owned font buffers against the
   * global 320 MiB memory budget through apply and teardown (deduped by backing
   * `ArrayBuffer` across canvases sharing a memoized calibrated SFNT).
   */
  chargeRendererFontBytes(data: Uint8Array): void {
    if (!data || data.byteLength === 0) {
      return;
    }
    const existing = this.rendererRefs.get(data);
    if (existing) {
      existing.count += 1;
      return;
    }
    this.rendererRefs.set(data, {
      count: 1,
      bytes: data.byteLength,
    });
    this.evictToFit(0, MAX_GLOBAL_FONT_MEMORY_BYTES);
  }

  releaseRendererFontBytes(data: Uint8Array): void {
    const existing = this.rendererRefs.get(data);
    if (!existing) {
      return;
    }
    existing.count -= 1;
    if (existing.count <= 0) {
      this.rendererRefs.delete(data);
    }
  }

  getUsage(): {
    readonly cachedBytes: number;
    readonly residentBytes: number;
    readonly inFlightBytes: number;
    readonly totalBudgetBytes: number;
  } {
    return {
      cachedBytes: this.totalBytes,
      residentBytes: this.computeResidentBytes(),
      inFlightBytes: this.inFlightBytes,
      totalBudgetBytes: MAX_GLOBAL_FONT_MEMORY_BYTES,
    };
  }

  clear(): void {
    this.entries.clear();
    this.residentRefs.clear();
    this.rendererRefs.clear();
    this.totalBytes = 0;
    this.inFlightBytes = 0;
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

  set(
    key: string,
    data: Uint8Array,
    name: string,
    integrity?: {
      readonly verified: boolean;
      readonly fallbackReason: string | null;
    },
  ): Uint8Array {
    if (data.byteLength === 0 || data.byteLength > MAX_FONT_CACHE_BYTES) {
      return data;
    }
    const now = Date.now();
    this.pruneExpired(now);
    this.evictKey(key);

    const alreadyAccounted = this.isBufferPinned(data);
    const additionalGlobalBytes = alreadyAccounted ? 0 : data.byteLength;

    while (
      (this.totalBytes + data.byteLength > MAX_FONT_CACHE_BYTES ||
        this.totalChargedBytes() + additionalGlobalBytes >
          MAX_GLOBAL_FONT_MEMORY_BYTES) &&
      this.entries.size > 0
    ) {
      let candidateKey: string | undefined;
      for (const [k, entry] of this.entries) {
        if (!this.isBufferPinned(entry.data)) {
          candidateKey = k;
          break;
        }
      }
      if (candidateKey === undefined) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        if (this.totalBytes + data.byteLength > MAX_FONT_CACHE_BYTES) {
          candidateKey = oldestKey;
        } else {
          break;
        }
      }
      this.evictKey(candidateKey);
    }

    if (
      this.totalBytes + data.byteLength > MAX_FONT_CACHE_BYTES ||
      this.totalChargedBytes() + additionalGlobalBytes >
        MAX_GLOBAL_FONT_MEMORY_BYTES
    ) {
      return data;
    }

    // R6-H6: Store ONE immutable shared Uint8Array backing buffer (ZERO .slice() copy!).
    this.entries.set(key, {
      data,
      name,
      cachedAt: now,
      verified: integrity?.verified ?? true,
      fallbackReason: integrity?.fallbackReason ?? null,
    });
    this.totalBytes += data.byteLength;
    return data;
  }
}

const boundedFontCache = new BoundedFontCache();

export function getGlobalFontMemoryUsage(): {
  readonly cachedBytes: number;
  readonly residentBytes: number;
  readonly inFlightBytes: number;
  readonly totalBudgetBytes: number;
} {
  return boundedFontCache.getUsage();
}

export function clearClientFontCacheForTests(): void {
  boundedFontCache.clear();
  clearCalibratedPrimaryFontCacheForTests();
}

interface PersistentPendingFinalAck extends LaunchLeaseDescriptor {
  readonly workspaceId: string;
  readonly panelId: string;
  readonly ownerMountId: number;
  readonly sessionGen: number;
  readonly createdAt: number;
  live: boolean;
  inFlight: boolean;
}

const TAB_OWNERSHIP_RENEWAL_INTERVAL_MS = 5 * 60 * 1000;
const SESSION_WATCH_RETRY_BACKOFF_MS: readonly number[] = [
  500, 1000, 2000, 5000,
];
const RESTORE_RETRY_BACKOFF_MS: readonly number[] = [500, 1000, 2000, 4000];

// R6-M3: Module-level Map<claimId, PersistentPendingFinalAck> retained across
// session switches AND panel remounts until ackLaunchRequestRpc(..., "attached")
// actually resolves { ok: true } (or TTL expires)!
const pendingFinalAckLeases = new Map<string, PersistentPendingFinalAck>();
const pendingFinalAckWakeListeners = new Set<() => void>();

function notifyPendingFinalAckWake(): void {
  for (const listener of [...pendingFinalAckWakeListeners]) {
    try {
      listener();
    } catch {
      // Isolate listener errors.
    }
  }
}

export function clearPendingFinalAckLeasesForTests(): void {
  pendingFinalAckLeases.clear();
  pendingFinalAckWakeListeners.clear();
}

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

type SlotRole = "active" | "staging";

interface SlotSubscriptionEntry {
  readonly slotId: number;
  readonly role: SlotRole;
  readonly sessionId: string;
  readonly sessionGen: number;
  readonly subNonce: number;
  readonly statusSubNonce: number;
  readonly outputViewerId: string;
  readonly statusViewerId: string;
  readonly fromOffset: number;
  readonly mode: StreamSubscribeMode;
}

interface SlotStatusSubRunnerProps {
  readonly slotId: number;
  readonly sessionId: string;
  readonly sessionGen: number;
  readonly statusSubNonce: number;
  readonly viewerId: string;
  readonly onStatus: (
    slotId: number,
    sessionId: string,
    sessionGen: number,
    event: SessionStatusEvent,
  ) => void;
  readonly onStatusSubStateChange: (
    slotId: number,
    sessionId: string,
    sessionGen: number,
    statusSubNonce: number,
    status: string,
    error?: Error,
  ) => void;
}

/**
 * R7-M2 + R8-M2: Isolated status-subscription runner keyed independently by
 * statusSubNonce with a stable per-subscription `viewerId` so active
 * status-only errors can recover without disturbing a healthy binary output
 * subscription and handover confirmation can verify active registration.
 */
function SlotStatusSubRunner({
  slotId,
  sessionId,
  sessionGen,
  statusSubNonce,
  viewerId,
  onStatus,
  onStatusSubStateChange,
}: SlotStatusSubRunnerProps) {
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  const onStatusStateRef = useRef(onStatusSubStateChange);
  onStatusStateRef.current = onStatusSubStateChange;

  const statusInput = useMemo(
    () => ({ sessionId, viewerId }),
    [sessionId, viewerId],
  );

  const handleStatus = useCallback(
    (event: SessionStatusEvent) => {
      onStatusRef.current(slotId, sessionId, sessionGen, event);
    },
    [sessionGen, sessionId, slotId],
  );

  const statusState = useSubscription(
    sessionStatusSub,
    statusInput,
    handleStatus,
  );

  useEffect(() => {
    onStatusStateRef.current(
      slotId,
      sessionId,
      sessionGen,
      statusSubNonce,
      statusState.status,
      statusState.status === "error" ? statusState.error : undefined,
    );
  }, [sessionGen, sessionId, slotId, statusState, statusSubNonce]);

  return null;
}

interface SlotSessionSubscriberProps {
  readonly slotId: number;
  readonly role: SlotRole;
  readonly sessionId: string;
  readonly sessionGen: number;
  readonly subNonce: number;
  readonly statusSubNonce: number;
  readonly outputViewerId: string;
  readonly statusViewerId: string;
  readonly fromOffset: number;
  readonly mode: StreamSubscribeMode;
  readonly onLive: (
    slotId: number,
    sessionId: string,
    sessionGen: number,
    subNonce: number,
  ) => void;
  readonly onOutput: (
    slotId: number,
    sessionId: string,
    sessionGen: number,
    subNonce: number,
    chunk: Uint8Array,
  ) => void;
  readonly onOutputSubStateChange: (
    slotId: number,
    sessionId: string,
    sessionGen: number,
    subNonce: number,
    status: string,
  ) => void;
  readonly onStatus: (
    slotId: number,
    sessionId: string,
    sessionGen: number,
    event: SessionStatusEvent,
  ) => void;
  readonly onOutputSubscriptionError: (
    slotId: number,
    sessionId: string,
    sessionGen: number,
    subNonce: number,
    error: Error,
  ) => void;
  readonly onOutputSubscriptionClosed: (
    slotId: number,
    sessionId: string,
    sessionGen: number,
    subNonce: number,
  ) => void;
  readonly onStatusSubStateChange: (
    slotId: number,
    sessionId: string,
    sessionGen: number,
    statusSubNonce: number,
    status: string,
    error?: Error,
  ) => void;
}

/**
 * R6-H1 + R7-M2 + R8-M2: Unified keyed per-slot subscriber for both active and
 * off-screen staging slots. Preserving slotId:subNonce, statusSubNonce, and
 * viewerIds across staging -> active promotion keeps BOTH already-live output
 * and status streams mounted continuously with zero unmount or resubscription
 * gap, while isolating status recovery into <SlotStatusSubRunner />.
 */
function SlotSessionSubscriber({
  slotId,
  role: _role,
  sessionId,
  sessionGen,
  subNonce,
  statusSubNonce,
  outputViewerId,
  statusViewerId,
  fromOffset,
  mode,
  onLive,
  onOutput,
  onOutputSubStateChange,
  onStatus,
  onOutputSubscriptionError,
  onOutputSubscriptionClosed,
  onStatusSubStateChange,
}: SlotSessionSubscriberProps) {
  const onLiveRef = useRef(onLive);
  onLiveRef.current = onLive;
  const onOutputRef = useRef(onOutput);
  onOutputRef.current = onOutput;
  const onOutputStateRef = useRef(onOutputSubStateChange);
  onOutputStateRef.current = onOutputSubStateChange;
  const onOutputErrorRef = useRef(onOutputSubscriptionError);
  onOutputErrorRef.current = onOutputSubscriptionError;
  const onOutputClosedRef = useRef(onOutputSubscriptionClosed);
  onOutputClosedRef.current = onOutputSubscriptionClosed;

  const outputInput = useMemo(
    () => ({ sessionId, fromOffset, mode, viewerId: outputViewerId }),
    [sessionId, fromOffset, mode, outputViewerId],
  );

  const handleOutput = useCallback(
    (chunk: Uint8Array) => {
      onOutputRef.current(slotId, sessionId, sessionGen, subNonce, chunk);
    },
    [sessionGen, sessionId, slotId, subNonce],
  );

  const outputState = useSubscription(
    sessionOutputSub,
    outputInput,
    handleOutput,
  );

  useEffect(() => {
    onOutputStateRef.current(
      slotId,
      sessionId,
      sessionGen,
      subNonce,
      outputState.status,
    );
    if (outputState.status === "live") {
      onLiveRef.current(slotId, sessionId, sessionGen, subNonce);
    } else if (outputState.status === "error") {
      onOutputErrorRef.current(
        slotId,
        sessionId,
        sessionGen,
        subNonce,
        outputState.error,
      );
    } else if (outputState.status === "closed") {
      onOutputClosedRef.current(slotId, sessionId, sessionGen, subNonce);
    }
  }, [outputState, sessionGen, sessionId, slotId, subNonce]);

  return (
    <SlotStatusSubRunner
      key={statusSubNonce}
      slotId={slotId}
      sessionId={sessionId}
      sessionGen={sessionGen}
      statusSubNonce={statusSubNonce}
      viewerId={statusViewerId}
      onStatus={onStatus}
      onStatusSubStateChange={onStatusSubStateChange}
    />
  );
}

interface LaunchLeaseDescriptor {
  readonly requestId: string;
  readonly claimId: string;
  readonly sessionId: string;
  readonly source: "server" | "client";
}

interface PendingLaunchLease extends LaunchLeaseDescriptor {
  readonly sessionGen: number;
}

interface LaunchAttemptState {
  readonly source: "server" | "client";
  readonly requestId: string;
  readonly sessionId: string;
  attempts: number;
  nextRetryAt: number;
  transient: boolean;
}

function getLaunchAttemptKey(
  source: "server" | "client",
  requestId: string,
  sessionId: string,
): string {
  return `${source}:${requestId}:${sessionId}`;
}

interface InlinePanelNotice {
  readonly text: string;
  readonly variant: "info" | "warning" | "success" | "error";
}

interface WorkspaceLaunchSubscriberProps {
  readonly workspaceId: string;
  readonly onLaunchEvent: (event: GhosttyLaunchEvent) => void;
  readonly onLive: () => void;
}

function WorkspaceLaunchSubscriber({
  workspaceId,
  onLaunchEvent,
  onLive,
}: WorkspaceLaunchSubscriberProps) {
  const onLaunchEventRef = useRef(onLaunchEvent);
  onLaunchEventRef.current = onLaunchEvent;
  const onLiveRef = useRef(onLive);
  onLiveRef.current = onLive;
  const prevStatusRef = useRef<string>("");

  // R3-M3: Workspace panel subscribers only receive wakeups for already-mounted
  // panels and cannot open new Paseo tabs (`canOpenPanel: false`).
  const launchInput = useMemo(
    () => ({
      workspaceId,
      clientPlatform: "web" as const,
      desktopRenderer: true,
      gpuSupported: probeWebGpuOrWebGl2Support(),
      canOpenPanel: false,
    }),
    [workspaceId],
  );

  const handleEvent = useCallback((event: GhosttyLaunchEvent) => {
    onLaunchEventRef.current(event);
  }, []);

  const subState = useSubscription(launchEventsSub, launchInput, handleEvent);

  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = subState.status;
    if (subState.status === "live" && prev !== "live") {
      onLiveRef.current();
    }
  }, [subState.status]);

  return null;
}

interface SessionWatchSubscriberProps {
  readonly workspaceId: string;
  readonly sessionIds: readonly string[];
  readonly onWatchEvent: (event: SessionWatchEvent) => void;
  readonly onWatchStatusChange?: (status: string) => void;
}

interface SessionWatchRunnerProps {
  readonly workspaceId: string;
  readonly sortedKey: string;
  readonly onWatchEvent: (event: SessionWatchEvent) => void;
  readonly onStatusChange: (status: string) => void;
}

function SessionWatchRunner({
  workspaceId,
  sortedKey,
  onWatchEvent,
  onStatusChange,
}: SessionWatchRunnerProps) {
  const onWatchEventRef = useRef(onWatchEvent);
  onWatchEventRef.current = onWatchEvent;
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  const watchInput = useMemo(
    () => ({
      workspaceId,
      sessionIds: sortedKey ? sortedKey.split("\0") : [],
    }),
    [sortedKey, workspaceId],
  );

  const handleEvent = useCallback((event: SessionWatchEvent) => {
    onWatchEventRef.current(event);
  }, []);

  const subState = useSubscription(sessionWatchSub, watchInput, handleEvent);

  useEffect(() => {
    onStatusChangeRef.current(subState.status);
  }, [subState.status]);

  return null;
}

/**
 * R5-H1 / R6-H1: Holds a lightweight daemon-side ownership lease
 * (`ghostty.session.watch`) on ALL active & background sessions owned by this
 * open Ghostty tab, monitoring subscription status and automatically retrying
 * with bounded backoff on `error` / `closed`!
 */
function SessionWatchSubscriber({
  workspaceId,
  sessionIds,
  onWatchEvent,
  onWatchStatusChange,
}: SessionWatchSubscriberProps) {
  const [retryNonce, setRetryNonce] = useState<number>(0);
  const retryCountRef = useRef<number>(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onWatchStatusChangeRef = useRef(onWatchStatusChange);
  onWatchStatusChangeRef.current = onWatchStatusChange;

  const sortedKey = useMemo(() => {
    const unique = new Set<string>();
    for (const id of sessionIds) {
      const trimmed = typeof id === "string" ? id.trim() : "";
      if (trimmed) {
        unique.add(trimmed);
      }
    }
    return [...unique].sort().slice(0, 16).join("\0");
  }, [sessionIds]);

  useEffect(() => {
    retryCountRef.current = 0;
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, [sortedKey, workspaceId]);

  useEffect(() => {
    return () => {
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, []);

  const handleStatusChange = useCallback((status: string) => {
    onWatchStatusChangeRef.current?.(status);
    if (status === "live") {
      retryCountRef.current = 0;
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      return;
    }
    if (status === "error" || status === "closed") {
      if (retryTimerRef.current !== null) {
        return;
      }
      const delayMs =
        SESSION_WATCH_RETRY_BACKOFF_MS[
          Math.min(
            retryCountRef.current,
            SESSION_WATCH_RETRY_BACKOFF_MS.length - 1,
          )
        ];
      retryCountRef.current += 1;
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        setRetryNonce((n) => n + 1);
      }, delayMs);
    }
  }, []);

  if (!sortedKey) {
    return null;
  }

  return (
    <SessionWatchRunner
      key={`${sortedKey}#${retryNonce}`}
      workspaceId={workspaceId}
      sortedKey={sortedKey}
      onWatchEvent={onWatchEvent}
      onStatusChange={handleStatusChange}
    />
  );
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
        compact ? styles.toolbarButtonCompact : null,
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

export interface GhosttyTerminalPanelProps extends PluginWorkspacePanelProps {
  readonly panelId?: string;
  readonly onOpenNewTab?: (
    workspaceId: string,
    profileId?: string,
  ) => Promise<void> | void;
}

export function GhosttyTerminalPanel({
  workspaceId,
  tab,
  theme,
  host,
  layout,
  panelId = "terminal",
  onOpenNewTab,
}: GhosttyTerminalPanelProps) {
  const { locale, t } = useGhosttyTranslation();
  const workspace = useWorkspace(workspaceId);
  const settingsState = useSettings(ghosttySettings);
  const [tabState, setTabStateRaw] = useTabState<GhosttyTabState>(
    tab,
    GhosttyTabStateSchema,
    DEFAULT_GHOSTTY_TAB_STATE,
  );

  const createSession = useRpc(createSessionRpc);
  const getSession = useRpc(getSessionRpc);
  const writeInput = useRpc(writeInputRpc);
  const resizeSession = useRpc(resizeSessionRpc);
  const closeSession = useRpc(closeSessionRpc);
  const ackInitialAttach = useRpc(ackInitialAttachRpc);
  const confirmHandover = useRpc(confirmHandoverRpc);
  const listFonts = useRpc(listFontsRpc);
  const readFontFile = useRpc(readFontFileRpc);
  const readFontChunk = useRpc(readFontChunkRpc);
  const statFontTransfer = useRpc(statFontTransferRpc);
  const releaseFontTransfer = useRpc(releaseFontTransferRpc);
  const uploadAttachmentChunk = useRpc(uploadAttachmentChunkRpc);
  const abortAttachmentUpload = useRpc(abortAttachmentUploadRpc);
  const verifyLocalFile = useRpc(verifyLocalFileRpc);
  const listTmuxSessions = useRpc(listTmuxSessionsRpc);
  const listTerminalProfiles = useRpc(listTerminalProfilesRpc);
  const claimLaunchRequest = useRpc(claimLaunchRequestRpc);
  const ackLaunchRequest = useRpc(ackLaunchRequestRpc);
  const cleanupDetachedSessions = useRpc(cleanupDetachedSessionsRpc);
  const renewTabOwnership = useRpc(renewTabOwnershipRpc);
  const releaseTabOwnership = useRpc(releaseTabOwnershipRpc);

  const webSupported =
    layout.platform === "web" && Platform.OS === "web" && isWebHost();

  const effectiveSettings: GhosttySettings =
    settingsState.status === "ready"
      ? settingsState.values
      : DEFAULT_GHOSTTY_SETTINGS;
  const isMinimalMode = effectiveSettings.minimalMode;

  const panelIdRef = useRef<number>(0);
  if (panelIdRef.current === 0) {
    panelIdRef.current = ++nextPanelInstanceId;
  }
  // R6-H1 / R6-M2: Durable per-tab identity persisted in `tabState.tabId` so
  // Paseo LRU eviction + remount reuse the exact same tab ownership identity!
  const tabIdRef = useRef<string>("");
  if (!tabIdRef.current) {
    const persistedTabId =
      typeof tabState.tabId === "string" && tabState.tabId.trim().length > 0
        ? tabState.tabId.trim()
        : null;
    if (persistedTabId) {
      tabIdRef.current = persistedTabId;
    } else {
      try {
        tabIdRef.current = generateDurableTabId();
      } catch {
        // R7-L3: Derive a reload-stable fallback from persisted tab/workspace/panel
        // identity instead of a process-local counter that repeats after reload!
        const seedSessionId =
          typeof tabState.sessionId === "string" && tabState.sessionId.trim()
            ? tabState.sessionId.trim()
            : Array.isArray(tabState.sessionIds) &&
                typeof tabState.sessionIds[0] === "string"
              ? tabState.sessionIds[0].trim()
              : null;
        tabIdRef.current = deriveFallbackTabId(
          workspaceId,
          panelId,
          seedSessionId,
        );
      }
    }
  }
  const tabInstanceId = tabIdRef.current;

  const terminalRef = useRef<GhosttyWebTerminalHandle | null>(null);
  const nextSlotIdRef = useRef<number>(1);
  const [activeSlotId, setActiveSlotId] = useState<number>(1);
  const activeSlotIdRef = useRef<number>(1);
  const slotHandlesRef = useRef<Map<number, GhosttyWebTerminalHandle>>(
    new Map(),
  );
  const slotRefCallbacksRef = useRef<
    Map<number, (handle: GhosttyWebTerminalHandle | null) => void>
  >(new Map());
  const unmountedRef = useRef<boolean>(false);
  const pendingRetryTimersRef = useRef<
    Map<ReturnType<typeof setTimeout>, () => void>
  >(new Map());

  const activeSessionIdRef = useRef<string | null>(null);
  const nextSessionGenRef = useRef<number>(0);
  const activeSessionGenRef = useRef<number>(0);
  const nextSubNonceRef = useRef<number>(0);
  const activeSubNonceRef = useRef<number>(0);
  const nextStatusSubNonceRef = useRef<number>(0);
  const activeStatusSubNonceRef = useRef<number>(0);
  const activeOutputViewerIdRef = useRef<string>(
    createViewerId(panelIdRef.current, "out", 1, 0),
  );
  const activeStatusViewerIdRef = useRef<string>(
    createViewerId(panelIdRef.current, "sts", 1, 0),
  );
  const activeOutputSubStatusRef = useRef<string>("connecting");
  const outputSubReadyForGenRef = useRef<number>(0);
  const outputSubReadyNonceRef = useRef<number>(0);
  const activeStatusRetryCountRef = useRef<number>(0);
  const tabStateRef = useRef<GhosttyTabState>(tabState);
  const prevRenderedTabStateRef = useRef<GhosttyTabState>(tabState);
  if (prevRenderedTabStateRef.current !== tabState) {
    prevRenderedTabStateRef.current = tabState;
    tabStateRef.current = tabState;
  }
  const setTabState = useCallback(
    (next: GhosttyTabState) => {
      const normalized: GhosttyTabState =
        next.tabId === tabInstanceId ? next : { ...next, tabId: tabInstanceId };
      tabStateRef.current = normalized;
      setTabStateRaw(normalized);
    },
    [setTabStateRaw, tabInstanceId],
  );

  const effectiveSettingsRef = useRef<GhosttySettings>(effectiveSettings);
  effectiveSettingsRef.current = effectiveSettings;
  const themeColorsRef = useRef(theme.colors);
  themeColorsRef.current = theme.colors;

  const gridSizeRef = useRef<GridDimensions>({ cols: 120, rows: 36 });
  const desiredSizeRef = useRef<SessionGridSize | null>(null);
  const acknowledgedSizeRef = useRef<SessionGridSize | null>(null);
  const resizeInFlightRef = useRef<SessionGridSize | null>(null);
  const resizeRetryCountRef = useRef<number>(0);
  const resizeRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const bootstrapAttemptRef = useRef<number>(0);
  const appliedOffsetRef = useRef<number>(0);
  const resyncTrackerRef = useRef<ResyncTracker>(
    createResyncTracker(MAX_CONSECUTIVE_RESYNC_ATTEMPTS),
  );
  const isResyncingRef = useRef<boolean>(false);
  const isReconstructingRef = useRef<boolean>(true);
  const activeInitialAttachRequestedRef = useRef<boolean>(false);
  const activeInitialAttachCompletedRef = useRef<boolean>(false);
  const isPrimaryViewerRef = useRef<boolean>(false);
  const lastInputErrorToastAtRef = useRef<number>(0);
  const activeStartupDeliveryRef = useRef<ActiveStartupDeliveryState>({
    sessionId: null,
    sessionGen: 0,
    kindCounts: new Map<string, number>(),
    pendingReplyPromises: [],
    ackInFlight: false,
  });

  const handoverIdRef = useRef<number>(0);
  const provisionalTargetRef = useRef<ProvisionalHandoverTarget | null>(null);
  const provisionalBufferRef = useRef<StagedHandoverBuffer | null>(null);

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [activeSessionGen, setActiveSessionGen] = useState<number>(0);
  const [streamFromOffset, setStreamFromOffset] = useState<number>(0);
  const [streamMode, setStreamMode] =
    useState<StreamSubscribeMode>("reconstruct");
  const [resubscribeNonce, setResubscribeNonce] = useState<number>(0);
  const [activeStatusSubNonce, setActiveStatusSubNonce] = useState<number>(0);
  const [activeOutputViewerId, setActiveOutputViewerId] = useState<string>(
    () => activeOutputViewerIdRef.current,
  );
  const [activeStatusViewerId, setActiveStatusViewerId] = useState<string>(
    () => activeStatusViewerIdRef.current,
  );
  const [provisionalTarget, setProvisionalTarget] =
    useState<ProvisionalHandoverTarget | null>(null);

  const [rendererReady, setRendererReady] = useState<boolean>(false);
  const rendererReadyRef = useRef<boolean>(rendererReady);
  rendererReadyRef.current = rendererReady;

  const [suspendingForReload, setSuspendingForReload] =
    useState<boolean>(false);
  const suspendingForReloadRef = useRef<boolean>(suspendingForReload);
  suspendingForReloadRef.current = suspendingForReload;
  const [mountedRendererConfig, setMountedRendererConfig] =
    useState<RendererMountConfig | null>(null);

  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("loading_fonts");
  const connectionStatusRef = useRef<ConnectionStatus>(connectionStatus);
  connectionStatusRef.current = connectionStatus;

  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [retryProfileTarget, setRetryProfileTarget] = useState<{
    readonly profileId: string;
    readonly profileName?: string | null;
  } | null>(null);
  const [rendererError, setRendererError] = useState<string | null>(null);
  const rendererErrorRef = useRef<string | null>(rendererError);
  rendererErrorRef.current = rendererError;
  const autoRecoveryBudgetRef = useRef<AutoRecoveryBudget>(
    createAutoRecoveryBudget(
      MAX_AUTO_GPU_RECOVERIES,
      AUTO_GPU_RECOVERY_WINDOW_MS,
    ),
  );
  const [fontWarning, setFontWarning] = useState<boolean>(false);
  const [historyGapNotice, setHistoryGapNotice] = useState<boolean>(false);
  const [inlineNotice, setInlineNotice] = useState<InlinePanelNotice | null>(
    null,
  );
  const inlineNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const [isResyncing, setIsResyncing] = useState<boolean>(false);
  const [resyncExhausted, setResyncExhausted] = useState<boolean>(false);
  const [isSwitchingSession, setIsSwitchingSession] = useState<boolean>(false);
  const isSwitchingSessionRef = useRef<boolean>(isSwitchingSession);
  isSwitchingSessionRef.current = isSwitchingSession;
  const [dragOverlayActive, setDragOverlayActive] = useState<boolean>(false);
  const [endingSession, setEndingSession] = useState<boolean>(false);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const exitCodeRef = useRef<number | null>(exitCode);
  exitCodeRef.current = exitCode;
  const [shellLabel, setShellLabel] = useState<string>("");
  const shellLabelRef = useRef<string>(shellLabel);
  shellLabelRef.current = shellLabel;
  const [cwdLabel, setCwdLabel] = useState<string>("");
  const [ptyBackend, setPtyBackend] = useState<PtyBackend | null>(null);
  const [gpuBackend, setGpuBackend] = useState<string>("");
  const [gridSize, setGridSize] = useState<GridDimensions>({
    cols: 120,
    rows: 36,
  });
  const [panelWidth, setPanelWidth] = useState<number>(0);
  const [fontsLoading, setFontsLoading] = useState<boolean>(true);
  const fontLoadGenerationRef = useRef<number>(0);
  const [tmuxBarOpen, setTmuxBarOpen] = useState<boolean>(false);
  const [tmuxLoading, setTmuxLoading] = useState<boolean>(false);
  const [tmuxSessions, setTmuxSessions] = useState<readonly TmuxSessionInfo[]>(
    [],
  );
  const [profilesBarOpen, setProfilesBarOpen] = useState<boolean>(false);
  const [profilesLoading, setProfilesLoading] = useState<boolean>(false);
  const [terminalProfiles, setTerminalProfiles] = useState<
    readonly TerminalProfileInfo[]
  >([]);
  const pendingLaunchLeaseRef = useRef<PendingLaunchLease | null>(null);
  const activeOutputHasBeenLiveRef = useRef<boolean>(false);
  const pendingTakeoverQueueRef = useRef<PendingTakeoverQueueEntry[]>([]);
  const [panelSessions, setPanelSessions] = useState<
    readonly PanelSessionEntry[]
  >([]);
  const panelSessionsRef = useRef<readonly PanelSessionEntry[]>([]);
  const closingSessionIdsRef = useRef<Set<string>>(new Set());
  const [closingSessionIds, setClosingSessionIds] = useState<readonly string[]>(
    [],
  );
  const explicitlyClosedSessionIdsRef = useRef<Set<string>>(new Set());
  const membershipCommitChainRef = useRef<Promise<void>>(Promise.resolve());
  const watchIsLiveRef = useRef<boolean>(false);
  const lastRenewedOwnershipKeyRef = useRef<string>("");
  const restoreRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const restoreRetryCountRef = useRef<number>(0);
  const inFlightFontLoadsRef = useRef<
    Map<
      string,
      {
        readonly promise: Promise<{
          readonly cancelled: boolean;
          readonly items: readonly {
            readonly buffer: LocalFontBuffer;
            readonly cacheKey: string;
          }[];
          readonly workerTempRefs: readonly Uint8Array[];
        }>;
        waiters: number;
      }
    >
  >(new Map());
  const pendingSavedSessionIdsRef = useRef<readonly string[]>(
    (() => {
      const initial: string[] = [];
      const seen = new Set<string>();
      const pushId = (raw: unknown) => {
        const trimmed = typeof raw === "string" ? raw.trim() : "";
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          initial.push(trimmed);
        }
      };
      if (Array.isArray(tabState.sessionIds)) {
        for (const id of tabState.sessionIds) {
          pushId(id);
        }
      }
      pushId(tabState.sessionId);
      return initial.slice(0, MAX_PERSISTED_TAB_SESSION_IDS);
    })(),
  );
  // R7-M1: Track ALL unresolved saved session IDs independently of
  // `hydratedBackgroundSessionsRef` (even for a solo 1-session saved tab!) so
  // both `sessionWatchSub` and `renewTabOwnershipRpc` protect them until
  // `getSessionRpc` returns an authoritative answer (`exists: true | false`).
  const unresolvedSavedSessionIdsRef = useRef<Set<string>>(
    new Set(pendingSavedSessionIdsRef.current),
  );
  const [unresolvedSavedSessionIds, setUnresolvedSavedSessionIds] = useState<
    readonly string[]
  >(() => [...pendingSavedSessionIdsRef.current]);
  const hydratedBackgroundSessionsRef = useRef<boolean>(
    pendingSavedSessionIdsRef.current.length <= 1,
  );
  const sessionTabRefsRef = useRef<Map<string, { focus?: () => void }>>(
    new Map(),
  );
  const pendingFontApplyMetaRef = useRef<{
    readonly fontReloadKey: string;
    readonly hostId: string;
    readonly baseDiagnostics: readonly FontDiagnosticEntry[];
    readonly descriptors: readonly FontDescriptor[];
    readonly fetchedStatuses: readonly ClientFontRendererStatusRecord[];
  } | null>(null);
  const launchNewSessionHandlerRef = useRef<
    (profile?: { readonly id: string; readonly name: string }) => Promise<void>
  >(async () => undefined);
  const endSessionHandlerRef = useRef<() => Promise<void>>(
    async () => undefined,
  );
  const bootstrapInFlightRef = useRef<boolean>(false);
  const launchDrainInFlightRef = useRef<boolean>(false);
  const launchDrainQueuedRef = useRef<boolean>(false);
  const launchDrainHintRequestIdRef = useRef<string | undefined>(undefined);
  const launchDrainAllowReplaceBusyRef = useRef<boolean>(false);
  const launchAttemptCountsRef = useRef<Map<string, LaunchAttemptState>>(
    new Map(),
  );
  const releasingLaunchCountsRef = useRef<Map<string, number>>(new Map());
  const launchRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const scheduleLaunchDrainRef = useRef<
    (preferredRequestId?: string, allowReplaceBusy?: boolean) => void
  >(() => undefined);
  const freshTabCleanedRef = useRef<boolean>(false);
  const [sessionTitle, setSessionTitle] = useState<string | null>(null);
  const sessionTitleRef = useRef<string | null>(sessionTitle);
  sessionTitleRef.current = sessionTitle;
  const [togglingTakeover, setTogglingTakeover] = useState<boolean>(false);

  const isPanelBusy = useCallback((): boolean => {
    if (bootstrapInFlightRef.current || isSwitchingSessionRef.current) {
      return true;
    }
    const status = connectionStatusRef.current;
    if (status === "loading_fonts" || status === "connecting") {
      return true;
    }
    return (
      activeSessionIdRef.current !== null &&
      status !== "ended" &&
      status !== "exited" &&
      status !== "error"
    );
  }, []);

  useEffect(() => {
    if (!webSupported) {
      return;
    }
    notifyPanelBusyStateChanged();
  }, [activeSessionId, connectionStatus, isSwitchingSession, webSupported]);

  const getSlotRefCallback = useCallback((slotId: number) => {
    let cb = slotRefCallbacksRef.current.get(slotId);
    if (!cb) {
      cb = (handle: GhosttyWebTerminalHandle | null) => {
        if (handle) {
          slotHandlesRef.current.set(slotId, handle);
        } else {
          slotHandlesRef.current.delete(slotId);
          slotRefCallbacksRef.current.delete(slotId);
        }
        if (slotId === activeSlotIdRef.current) {
          terminalRef.current = handle;
        }
      };
      slotRefCallbacksRef.current.set(slotId, cb);
    }
    return cb;
  }, []);

  const clearResizeRetryTimer = useCallback(() => {
    if (resizeRetryTimerRef.current !== null) {
      clearTimeout(resizeRetryTimerRef.current);
      resizeRetryTimerRef.current = null;
    }
  }, []);

  const resetResizeSync = useCallback(
    (acknowledged: SessionGridSize | null) => {
      clearResizeRetryTimer();
      desiredSizeRef.current = acknowledged;
      acknowledgedSizeRef.current = acknowledged;
      resizeInFlightRef.current = null;
      resizeRetryCountRef.current = 0;
    },
    [clearResizeRetryTimer],
  );

  const flushDesiredResizeRef = useRef<(resetRetries?: boolean) => void>(
    () => undefined,
  );

  /**
   * R8-M4: Reliable resize synchronization tracking desiredSizeRef and
   * acknowledgedSizeRef separately. Never caches a failed/rejected resize,
   * schedules bounded retries, coalesces newer desired sizes while in flight,
   * and flushes immediately on stream recovery/reconnect.
   */
  const flushDesiredResize = useCallback(
    (resetRetries: boolean = false) => {
      if (unmountedRef.current) {
        return;
      }
      const desired = desiredSizeRef.current;
      if (!desired || desired.sessionId !== activeSessionIdRef.current) {
        clearResizeRetryTimer();
        return;
      }
      if (
        connectionStatusRef.current === "exited" ||
        connectionStatusRef.current === "ended"
      ) {
        clearResizeRetryTimer();
        return;
      }
      // R7-M10: Gate ALL resize flushes (including ResizeObserver / layout
      // callbacks) strictly on the active generation & nonce's sessionOutputSub
      // reaching `live`, holding desiredSizeRef cleanly until handleSlotSubLive
      // flushes it once connected!
      if (
        activeSessionGenRef.current === 0 ||
        activeSubNonceRef.current === 0 ||
        outputSubReadyForGenRef.current !== activeSessionGenRef.current ||
        outputSubReadyNonceRef.current !== activeSubNonceRef.current
      ) {
        clearResizeRetryTimer();
        return;
      }
      if (resetRetries) {
        clearResizeRetryTimer();
        resizeRetryCountRef.current = 0;
      }

      const acknowledged = acknowledgedSizeRef.current;
      if (
        acknowledged &&
        acknowledged.sessionId === desired.sessionId &&
        acknowledged.cols === desired.cols &&
        acknowledged.rows === desired.rows
      ) {
        clearResizeRetryTimer();
        return;
      }

      const inFlight = resizeInFlightRef.current;
      if (inFlight && inFlight.sessionId === desired.sessionId) {
        return;
      }

      clearResizeRetryTimer();
      const target: SessionGridSize = desired;
      resizeInFlightRef.current = target;

      const scheduleRetryOrFlush = () => {
        if (
          unmountedRef.current ||
          activeSessionIdRef.current !== target.sessionId
        ) {
          return;
        }
        const latestDesired = desiredSizeRef.current;
        if (
          latestDesired &&
          latestDesired.sessionId === target.sessionId &&
          (latestDesired.cols !== target.cols ||
            latestDesired.rows !== target.rows)
        ) {
          flushDesiredResizeRef.current(true);
          return;
        }
        if (resizeRetryCountRef.current < RESIZE_RETRY_BACKOFF_MS.length) {
          const delayMs =
            RESIZE_RETRY_BACKOFF_MS[resizeRetryCountRef.current];
          resizeRetryCountRef.current += 1;
          resizeRetryTimerRef.current = setTimeout(() => {
            resizeRetryTimerRef.current = null;
            flushDesiredResizeRef.current(false);
          }, delayMs);
        }
      };

      void resizeSession({
        sessionId: target.sessionId,
        cols: target.cols,
        rows: target.rows,
      }).then(
        (result) => {
          if (resizeInFlightRef.current === target) {
            resizeInFlightRef.current = null;
          }
          if (
            unmountedRef.current ||
            activeSessionIdRef.current !== target.sessionId
          ) {
            return;
          }
          if (result.ok) {
            acknowledgedSizeRef.current = target;
            resizeRetryCountRef.current = 0;
            const latestDesired = desiredSizeRef.current;
            if (
              latestDesired &&
              latestDesired.sessionId === target.sessionId &&
              (latestDesired.cols !== target.cols ||
                latestDesired.rows !== target.rows)
            ) {
              flushDesiredResizeRef.current(false);
            }
            return;
          }
          scheduleRetryOrFlush();
        },
        () => {
          if (resizeInFlightRef.current === target) {
            resizeInFlightRef.current = null;
          }
          scheduleRetryOrFlush();
        },
      );
    },
    [clearResizeRetryTimer, resizeSession],
  );
  flushDesiredResizeRef.current = flushDesiredResize;

  const waitCancellable = useCallback(
    (ms: number, isStillValid: () => boolean): Promise<boolean> => {
      if (unmountedRef.current || !isStillValid()) {
        return Promise.resolve(false);
      }
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          pendingRetryTimersRef.current.delete(timer);
          resolve(!unmountedRef.current && isStillValid());
        }, ms);
        pendingRetryTimersRef.current.set(timer, () => resolve(false));
      });
    },
    [],
  );

  const resetActiveStartupDelivery = useCallback(
    (sessionId: string | null, sessionGen: number) => {
      const delivery = activeStartupDeliveryRef.current;
      delivery.sessionId = sessionId;
      delivery.sessionGen = sessionGen;
      delivery.kindCounts.clear();
      delivery.pendingReplyPromises.length = 0;
      delivery.ackInFlight = false;
    },
    [],
  );

  /**
   * R8-H1 + R8-M1: Delivers an idempotent startup reply with bounded
   * exponential backoff, reusing the exact same canonical `replyId` across
   * retries whenever `writeInput` rejects or resolves `{ ok: false }`.
   */
  const writeStartupReplyWithRetry = useCallback(
    async (
      sessionId: string,
      data: string,
      replyId: string,
      isStillValid: () => boolean,
    ): Promise<boolean> => {
      for (let attempt = 0; attempt < MAX_STARTUP_REPLY_ATTEMPTS; attempt += 1) {
        if (unmountedRef.current || !isStillValid()) {
          return false;
        }
        try {
          const result = await writeInput({ sessionId, data, replyId });
          if (result.ok) {
            return true;
          }
        } catch {
          // Retry transient write rejections while attempts remain.
        }
        if (attempt + 1 < MAX_STARTUP_REPLY_ATTEMPTS) {
          const delayMs =
            STARTUP_REPLY_BACKOFF_MS[
              Math.min(attempt, STARTUP_REPLY_BACKOFF_MS.length - 1)
            ];
          const shouldContinue = await waitCancellable(delayMs, isStillValid);
          if (!shouldContinue) {
            return false;
          }
        }
      }
      return false;
    },
    [waitCancellable, writeInput],
  );

  const ackInitialAttachWithRetry = useCallback(
    async (
      sessionId: string,
      streamGeneration: number,
      appliedOffset: number,
      isStillValid: () => boolean,
    ): Promise<boolean> => {
      for (let attempt = 0; attempt < MAX_ACK_INITIAL_ATTEMPTS; attempt += 1) {
        if (unmountedRef.current || !isStillValid()) {
          return false;
        }
        try {
          const result = await ackInitialAttach({
            sessionId,
            streamGeneration,
            appliedOffset,
          });
          if (result.ok) {
            return true;
          }
        } catch {
          // Retry transient ack rejections while attempts remain.
        }
        if (attempt + 1 < MAX_ACK_INITIAL_ATTEMPTS) {
          const delayMs =
            ACK_INITIAL_BACKOFF_MS[
              Math.min(attempt, ACK_INITIAL_BACKOFF_MS.length - 1)
            ];
          const shouldContinue = await waitCancellable(delayMs, isStillValid);
          if (!shouldContinue) {
            return false;
          }
        }
      }
      return false;
    },
    [ackInitialAttach, waitCancellable],
  );

  const waitForReplyPromises = useCallback(
    async (promises: Promise<boolean>[]): Promise<boolean> => {
      let allSucceeded = true;
      while (promises.length > 0) {
        const batch = promises.splice(0, promises.length);
        const results = await Promise.all(batch);
        if (results.some((ok) => !ok)) {
          allSucceeded = false;
        }
      }
      return allSucceeded;
    },
    [],
  );

  const bumpSubNonce = useCallback((): number => {
    const next = ++nextSubNonceRef.current;
    const nextViewerId = createViewerId(
      panelIdRef.current,
      "out",
      activeSlotIdRef.current,
      next,
    );
    activeSubNonceRef.current = next;
    activeOutputViewerIdRef.current = nextViewerId;
    activeOutputSubStatusRef.current = "connecting";
    outputSubReadyForGenRef.current = 0;
    outputSubReadyNonceRef.current = 0;
    setActiveOutputViewerId(nextViewerId);
    setResubscribeNonce(next);
    return next;
  }, []);

  const bumpStatusSubNonce = useCallback((): number => {
    const next = ++nextStatusSubNonceRef.current;
    const nextViewerId = createViewerId(
      panelIdRef.current,
      "sts",
      activeSlotIdRef.current,
      next,
    );
    activeStatusSubNonceRef.current = next;
    activeStatusViewerIdRef.current = nextViewerId;
    setActiveStatusViewerId(nextViewerId);
    setActiveStatusSubNonce(next);
    return next;
  }, []);

  const clearInlineNotice = useCallback(() => {
    if (inlineNoticeTimerRef.current !== null) {
      clearTimeout(inlineNoticeTimerRef.current);
      inlineNoticeTimerRef.current = null;
    }
    setInlineNotice(null);
  }, []);

  const showInlineNotice = useCallback(
    (
      text: string,
      variant: InlinePanelNotice["variant"],
      autoDismissMs?: number,
    ) => {
      if (inlineNoticeTimerRef.current !== null) {
        clearTimeout(inlineNoticeTimerRef.current);
        inlineNoticeTimerRef.current = null;
      }
      setInlineNotice({ text, variant });
      if (autoDismissMs !== undefined && autoDismissMs > 0) {
        inlineNoticeTimerRef.current = setTimeout(() => {
          inlineNoticeTimerRef.current = null;
          if (!unmountedRef.current) {
            setInlineNotice(null);
          }
        }, autoDismissMs);
      }
    },
    [],
  );

  const abortProvisionalHandover = useCallback(
    (handoverId: number, reason?: string, silent: boolean = false) => {
      const target = provisionalTargetRef.current;
      if (!target || target.handoverId !== handoverId) {
        return;
      }
      provisionalBufferRef.current?.invalidateReadiness();
      provisionalTargetRef.current = null;
      provisionalBufferRef.current = null;
      setProvisionalTarget(null);
      setIsSwitchingSession(false);

      void closeSession({ sessionId: target.sessionId }).catch(() => undefined);

      if (!silent && reason) {
        showInlineNotice(t("status.switchFailed", { message: reason }), "error");
      }
    },
    [closeSession, showInlineNotice, t],
  );

  const abortProvisionalHandoverRef = useRef(abortProvisionalHandover);
  abortProvisionalHandoverRef.current = abortProvisionalHandover;

  const cancelActiveProvisionalHandover = useCallback(() => {
    const target = provisionalTargetRef.current;
    if (target) {
      abortProvisionalHandover(target.handoverId, undefined, true);
    }
  }, [abortProvisionalHandover]);

  const clearLaunchRetryTimer = useCallback(() => {
    if (launchRetryTimerRef.current !== null) {
      clearTimeout(launchRetryTimerRef.current);
      launchRetryTimerRef.current = null;
    }
  }, []);

  const pruneExpiredPendingTakeovers = useCallback((now: number = Date.now()) => {
    const prev = pendingTakeoverQueueRef.current;
    if (prev.length === 0) {
      return prev;
    }
    const filtered = prev.filter(
      (entry) => now - entry.createdAt < PENDING_TAKEOVER_TTL_MS,
    );
    if (filtered.length !== prev.length) {
      pendingTakeoverQueueRef.current = filtered;
    }
    return filtered;
  }, []);

  const enqueuePendingTakeover = useCallback(
    (
      requestId: string,
      source: "server" | "client" = "server",
      allowReplaceBusy: boolean = true,
    ) => {
      const trimmed = requestId.trim();
      if (!trimmed) {
        return;
      }
      const now = Date.now();
      const queue = [...pruneExpiredPendingTakeovers(now)];
      const existingIdx = queue.findIndex((item) => item.requestId === trimmed);
      if (existingIdx >= 0) {
        const existing = queue[existingIdx]!;
        queue[existingIdx] = {
          ...existing,
          allowReplaceBusy: existing.allowReplaceBusy || allowReplaceBusy,
        };
      } else {
        queue.push({
          requestId: trimmed,
          source,
          allowReplaceBusy,
          createdAt: now,
        });
        while (queue.length > MAX_PENDING_TAKEOVER_QUEUE) {
          queue.shift();
        }
      }
      pendingTakeoverQueueRef.current = queue;
    },
    [pruneExpiredPendingTakeovers],
  );

  const removePendingTakeover = useCallback((requestId: string) => {
    const prev = pendingTakeoverQueueRef.current;
    if (prev.length === 0) {
      return;
    }
    const next = prev.filter((item) => item.requestId !== requestId);
    if (next.length !== prev.length) {
      pendingTakeoverQueueRef.current = next;
    }
  }, []);

  const getActivePendingTakeover = useCallback((): PendingTakeoverQueueEntry | null => {
    const queue = pruneExpiredPendingTakeovers();
    return queue.length > 0 ? queue[0]! : null;
  }, [pruneExpiredPendingTakeovers]);

  const scheduleLaunchRetryTimer = useCallback(
    (delayMs: number) => {
      if (unmountedRef.current) {
        return;
      }
      const clampedDelay = Math.max(10, Math.round(delayMs));
      clearLaunchRetryTimer();
      launchRetryTimerRef.current = setTimeout(() => {
        launchRetryTimerRef.current = null;
        if (!unmountedRef.current) {
          // R4-M1 / R5-M1: Preserve queued FIFO takeover requestId & allowReplaceBusy
          // across transient claim / getSession failure backoff retries!
          const pendingTakeover = getActivePendingTakeover();
          if (pendingTakeover) {
            scheduleLaunchDrainRef.current(
              pendingTakeover.requestId,
              pendingTakeover.allowReplaceBusy,
            );
          } else {
            scheduleLaunchDrainRef.current();
          }
        }
      }, clampedDelay);
    },
    [clearLaunchRetryTimer, getActivePendingTakeover],
  );

  const isLaunchIneligible = useCallback(
    (
      source: "server" | "client",
      requestId: string,
      sessionId: string,
      now: number = Date.now(),
    ): boolean => {
      const state = launchAttemptCountsRef.current.get(
        getLaunchAttemptKey(source, requestId, sessionId),
      );
      if (!state) {
        return false;
      }
      return (
        state.attempts >= MAX_LAUNCH_ATTACH_ATTEMPTS ||
        state.nextRetryAt > now
      );
    },
    [],
  );

  const recordLaunchAttachFailure = useCallback(
    (
      source: "server" | "client",
      requestId: string,
      sessionId: string,
      transient: boolean = false,
    ): LaunchAttemptState => {
      const key = getLaunchAttemptKey(source, requestId, sessionId);
      const map = launchAttemptCountsRef.current;
      const existing = map.get(key);
      const nextAttempts = (existing?.attempts ?? 0) + 1;
      const backoffIdx = Math.min(
        nextAttempts - 1,
        LAUNCH_RETRY_BACKOFF_MS.length - 1,
      );
      const nextState: LaunchAttemptState = {
        source,
        requestId,
        sessionId,
        attempts: nextAttempts,
        nextRetryAt: Date.now() + LAUNCH_RETRY_BACKOFF_MS[backoffIdx],
        transient,
      };
      map.delete(key);
      map.set(key, nextState);
      while (map.size > MAX_TRACKED_LAUNCH_ATTEMPTS) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        map.delete(oldestKey);
      }
      return nextState;
    },
    [],
  );

  const clearLaunchAttachFailure = useCallback(
    (source: "server" | "client", requestId: string, sessionId: string) => {
      launchAttemptCountsRef.current.delete(
        getLaunchAttemptKey(source, requestId, sessionId),
      );
    },
    [],
  );

  const clearRestoreRetryTimer = useCallback(() => {
    if (restoreRetryTimerRef.current !== null) {
      clearTimeout(restoreRetryTimerRef.current);
      restoreRetryTimerRef.current = null;
    }
  }, []);

  const markSessionClosing = useCallback((sessionId: string) => {
    if (!sessionId || closingSessionIdsRef.current.has(sessionId)) {
      return;
    }
    closingSessionIdsRef.current.add(sessionId);
    if (!unmountedRef.current) {
      setClosingSessionIds([...closingSessionIdsRef.current]);
    }
  }, []);

  const unmarkSessionClosing = useCallback((sessionId: string) => {
    if (!sessionId || !closingSessionIdsRef.current.has(sessionId)) {
      return;
    }
    closingSessionIdsRef.current.delete(sessionId);
    if (!unmountedRef.current) {
      setClosingSessionIds([...closingSessionIdsRef.current]);
    }
  }, []);

  const enqueueMembershipCommit = useCallback(
    <T,>(task: () => Promise<T>): Promise<T> => {
      const next = membershipCommitChainRef.current.then(task, task);
      membershipCommitChainRef.current = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    [],
  );

  const markSavedSessionResolved = useCallback((sessionId: string) => {
    const trimmed = sessionId.trim();
    if (!trimmed || !unresolvedSavedSessionIdsRef.current.has(trimmed)) {
      return;
    }
    unresolvedSavedSessionIdsRef.current.delete(trimmed);
    if (!unmountedRef.current) {
      setUnresolvedSavedSessionIds([...unresolvedSavedSessionIdsRef.current]);
    }
  }, []);

  const clearAllUnresolvedSavedSessions = useCallback(() => {
    if (unresolvedSavedSessionIdsRef.current.size === 0) {
      return;
    }
    unresolvedSavedSessionIdsRef.current.clear();
    if (!unmountedRef.current) {
      setUnresolvedSavedSessionIds([]);
    }
  }, []);

  const collectOwnedLiveSessionIds = useCallback((): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    const pushId = (raw: string | null | undefined) => {
      const trimmed = typeof raw === "string" ? raw.trim() : "";
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    };
    const activeId = activeSessionIdRef.current;
    if (
      activeId &&
      connectionStatusRef.current !== "ended" &&
      connectionStatusRef.current !== "exited"
    ) {
      pushId(activeId);
    }
    for (const entry of panelSessionsRef.current) {
      if (entry.alive) {
        pushId(entry.sessionId);
      }
    }
    // R7-M1: Always include ALL unresolved saved session IDs (even for a solo
    // 1-session saved tab!) until getSessionRpc returns an authoritative answer!
    for (const unresolvedId of unresolvedSavedSessionIdsRef.current) {
      if (!explicitlyClosedSessionIdsRef.current.has(unresolvedId)) {
        pushId(unresolvedId);
      }
    }
    if (!hydratedBackgroundSessionsRef.current) {
      for (const savedId of pendingSavedSessionIdsRef.current) {
        if (!explicitlyClosedSessionIdsRef.current.has(savedId)) {
          pushId(savedId);
        }
      }
    }
    return out.slice(0, MAX_PERSISTED_TAB_SESSION_IDS);
  }, []);

  const renewOwnershipIfNeeded = useCallback(
    (force: boolean = false) => {
      const ids = collectOwnedLiveSessionIds();
      if (ids.length === 0) {
        lastRenewedOwnershipKeyRef.current = "";
        return;
      }
      const key = ids.join("\0");
      if (!force && key === lastRenewedOwnershipKeyRef.current) {
        return;
      }
      lastRenewedOwnershipKeyRef.current = key;
      void renewTabOwnership({
        workspaceId,
        tabId: tabInstanceId,
        sessionIds: ids,
      }).catch(() => {
        if (lastRenewedOwnershipKeyRef.current === key) {
          lastRenewedOwnershipKeyRef.current = "";
        }
      });
    },
    [collectOwnedLiveSessionIds, renewTabOwnership, tabInstanceId, workspaceId],
  );

  const tryClearEvictedProtectionIfReady = useCallback(() => {
    if (
      unmountedRef.current ||
      !hydratedBackgroundSessionsRef.current ||
      unresolvedSavedSessionIdsRef.current.size > 0
    ) {
      return;
    }
    if (panelSessionsRef.current.length === 0 || watchIsLiveRef.current) {
      clearEvictedPanelSession(workspaceId, panelId, { tabInstanceId });
    }
  }, [panelId, tabInstanceId, workspaceId]);

  const handleSessionWatchStatusChange = useCallback(
    (status: string) => {
      const isLive = status === "live";
      watchIsLiveRef.current = isLive;
      if (isLive) {
        tryClearEvictedProtectionIfReady();
      }
    },
    [tryClearEvictedProtectionIfReady],
  );

  // R6-H1 / R7-M1: Renew daemon-side durable tab ownership leases whenever
  // owned or unresolved saved session membership changes and periodically while mounted.
  useEffect(() => {
    if (!webSupported) {
      return;
    }
    renewOwnershipIfNeeded(false);
  }, [
    activeSessionId,
    panelSessions,
    renewOwnershipIfNeeded,
    unresolvedSavedSessionIds,
    webSupported,
  ]);

  useEffect(() => {
    if (!webSupported) {
      return;
    }
    const timer = setInterval(() => {
      if (!unmountedRef.current) {
        renewOwnershipIfNeeded(true);
      }
    }, TAB_OWNERSHIP_RENEWAL_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [renewOwnershipIfNeeded, webSupported]);

  const settleLaunchLeaseDetailedAsync = useCallback(
    async (
      lease: LaunchLeaseDescriptor,
      outcome: "confirm" | "attached" | "release",
      ownerPanelId?: string,
    ): Promise<"ok" | "rejected" | "transport_error"> => {
      const releaseKey = getLaunchAttemptKey(
        lease.source,
        lease.requestId,
        lease.sessionId,
      );
      const markReleasing = () => {
        const map = releasingLaunchCountsRef.current;
        map.set(releaseKey, (map.get(releaseKey) ?? 0) + 1);
      };
      const unmarkReleasing = () => {
        const map = releasingLaunchCountsRef.current;
        const prev = map.get(releaseKey) ?? 0;
        if (prev <= 1) {
          map.delete(releaseKey);
        } else {
          map.set(releaseKey, prev - 1);
        }
      };

      if (lease.source === "server") {
        if (outcome === "release") {
          markReleasing();
        }
        try {
          const result = await ackLaunchRequest({
            workspaceId,
            requestId: lease.requestId,
            claimId: lease.claimId,
            outcome,
            ...((outcome === "attached" || outcome === "confirm") &&
            ownerPanelId
              ? { ownerPanelId }
              : {}),
          });
          return result?.ok === true ? "ok" : "rejected";
        } catch {
          return "transport_error";
        } finally {
          if (outcome === "release") {
            unmarkReleasing();
          }
        }
      }

      if (outcome === "release") {
        markReleasing();
        try {
          return ackPendingClientLaunch(
            workspaceId,
            lease.requestId,
            lease.claimId,
            outcome,
          )
            ? "ok"
            : "rejected";
        } finally {
          unmarkReleasing();
        }
      }
      return ackPendingClientLaunch(
        workspaceId,
        lease.requestId,
        lease.claimId,
        outcome,
      )
        ? "ok"
        : "rejected";
    },
    [ackLaunchRequest, workspaceId],
  );

  const settleLaunchLeaseAsync = useCallback(
    async (
      lease: LaunchLeaseDescriptor,
      outcome: "confirm" | "attached" | "release",
      ownerPanelId?: string,
    ): Promise<boolean> => {
      return (
        (await settleLaunchLeaseDetailedAsync(lease, outcome, ownerPanelId)) ===
        "ok"
      );
    },
    [settleLaunchLeaseDetailedAsync],
  );

  const settleLaunchLease = useCallback(
    (
      lease: LaunchLeaseDescriptor,
      outcome: "confirm" | "attached" | "release",
      ownerPanelId?: string,
    ) => {
      void settleLaunchLeaseAsync(lease, outcome, ownerPanelId);
    },
    [settleLaunchLeaseAsync],
  );

  const releasePendingLaunchLease = useCallback(() => {
    const activeLease = pendingLaunchLeaseRef.current;
    if (activeLease) {
      pendingLaunchLeaseRef.current = null;
      settleLaunchLease(activeLease, "release");
    }
  }, [settleLaunchLease]);

  const releasePendingLaunchLeaseRef = useRef(releasePendingLaunchLease);
  releasePendingLaunchLeaseRef.current = releasePendingLaunchLease;

  /**
   * R4-H2 / R5-M2 / R6-M3 / R7-M2: Confirms the final `"attached"` settlement
   * for every phase-1 confirmed lease ONLY once its output stream has gone live
   * (or the session ended/exited). Retries transient transport errors with
   * bounded exponential backoff (`350ms -> 700ms -> 1.4s -> 2.8s -> 5s`) all
   * the way through the daemon claim deadline (`30_000ms`), while terminating
   * immediately on authoritative `{ ok: true }` OR `{ status: "rejected" }`!
   */
  const finalizePendingAckLease = useCallback(
    (expectedSessionId?: string | null, expectedSessionGen?: number) => {
      const now = Date.now();
      for (const [claimKey, item] of pendingFinalAckLeases) {
        if (now - item.createdAt >= PENDING_FINAL_ACK_CLAIM_DEADLINE_MS) {
          pendingFinalAckLeases.delete(claimKey);
        }
      }

      const targets: PersistentPendingFinalAck[] = [];
      for (const entry of pendingFinalAckLeases.values()) {
        if (entry.workspaceId !== workspaceId || entry.panelId !== panelId) {
          continue;
        }
        const matchesFilter =
          expectedSessionId !== undefined &&
          expectedSessionId !== null &&
          entry.sessionId === expectedSessionId &&
          (expectedSessionGen === undefined ||
            entry.ownerMountId !== panelIdRef.current ||
            entry.sessionGen === expectedSessionGen);
        if (matchesFilter) {
          entry.live = true;
        }
        if (entry.live && !entry.inFlight) {
          targets.push(entry);
        }
      }

      for (const pending of targets) {
        pending.inFlight = true;
        void (async () => {
          try {
            let attempt = 0;
            while (true) {
              if (
                unmountedRef.current ||
                pendingFinalAckLeases.get(pending.claimId) !== pending
              ) {
                return;
              }
              if (
                Date.now() - pending.createdAt >=
                PENDING_FINAL_ACK_CLAIM_DEADLINE_MS
              ) {
                if (pendingFinalAckLeases.get(pending.claimId) === pending) {
                  pendingFinalAckLeases.delete(pending.claimId);
                }
                return;
              }
              const status = await settleLaunchLeaseDetailedAsync(
                pending,
                "attached",
                panelId,
              );
              // R7-M2: Terminate immediately on authoritative `{ ok: true }`
              // OR authoritative `{ status: "rejected" }`!
              if (status === "ok" || status === "rejected") {
                if (pendingFinalAckLeases.get(pending.claimId) === pending) {
                  pendingFinalAckLeases.delete(pending.claimId);
                }
                return;
              }
              const remainingMs =
                PENDING_FINAL_ACK_CLAIM_DEADLINE_MS -
                (Date.now() - pending.createdAt);
              if (remainingMs <= 0) {
                if (pendingFinalAckLeases.get(pending.claimId) === pending) {
                  pendingFinalAckLeases.delete(pending.claimId);
                }
                return;
              }
              const backoffMs =
                PENDING_FINAL_ACK_BACKOFF_MS[
                  Math.min(attempt, PENDING_FINAL_ACK_BACKOFF_MS.length - 1)
                ]!;
              const delayMs = Math.min(backoffMs, remainingMs);
              attempt += 1;
              const keepGoing = await waitCancellable(
                delayMs,
                () => pendingFinalAckLeases.get(pending.claimId) === pending,
              );
              if (!keepGoing) {
                return;
              }
            }
          } finally {
            pending.inFlight = false;
            if (
              unmountedRef.current &&
              pending.live &&
              pendingFinalAckLeases.get(pending.claimId) === pending
            ) {
              notifyPendingFinalAckWake();
            }
          }
        })();
      }
    },
    [panelId, settleLaunchLeaseDetailedAsync, waitCancellable, workspaceId],
  );

  // R6-M3: On panel mount/remount (and when a departing mount finishes an
  // in-flight attempt), immediately flush any surviving live `"attached"` ACKs.
  useEffect(() => {
    if (!webSupported) {
      return;
    }
    const listener = () => {
      if (!unmountedRef.current) {
        finalizePendingAckLease();
      }
    };
    pendingFinalAckWakeListeners.add(listener);
    finalizePendingAckLease();
    return () => {
      pendingFinalAckWakeListeners.delete(listener);
    };
  }, [finalizePendingAckLease, webSupported]);

  const confirmPendingLaunchLease = useCallback(
    (sessionId: string, sessionGen: number) => {
      activeOutputHasBeenLiveRef.current = true;
      finalizePendingAckLease(sessionId, sessionGen);
      const activeLease = pendingLaunchLeaseRef.current;
      if (
        !activeLease ||
        activeLease.sessionId !== sessionId ||
        activeLease.sessionGen !== sessionGen
      ) {
        return;
      }
      pendingLaunchLeaseRef.current = null;
      settleLaunchLease(activeLease, "attached", panelId);
    },
    [finalizePendingAckLease, panelId, settleLaunchLease],
  );

  const consumePendingLaunchLeaseForSession = useCallback(
    (targetSessionId?: string | null) => {
      finalizePendingAckLease(targetSessionId);
      const activeLease = pendingLaunchLeaseRef.current;
      if (!activeLease) {
        return;
      }
      if (
        targetSessionId !== undefined &&
        targetSessionId !== null &&
        activeLease.sessionId !== targetSessionId
      ) {
        return;
      }
      pendingLaunchLeaseRef.current = null;
      settleLaunchLease(activeLease, "attached", panelId);
    },
    [finalizePendingAckLease, panelId, settleLaunchLease],
  );

  /**
   * R5-H3 / R7-H1 / R7-M1: Persists ALL live + closing + failed-eviction +
   * unresolved saved session IDs in `tabState.sessionIds` up to the schema cap
   * (`MAX_PERSISTED_TAB_SESSION_IDS = 16`) until `closeSessionRpc` actually
   * confirms removal — NEVER truncating an unconfirmed victim at `8`!
   */
  const computePersistedSessionIds = useCallback(
    (
      list: readonly PanelSessionEntry[],
      activeId: string | null,
    ): string[] => {
      const out: string[] = [];
      const seen = new Set<string>();
      const pushId = (raw: string | null | undefined) => {
        const trimmed = typeof raw === "string" ? raw.trim() : "";
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          out.push(trimmed);
        }
      };
      for (const unresolvedId of unresolvedSavedSessionIdsRef.current) {
        if (!explicitlyClosedSessionIdsRef.current.has(unresolvedId)) {
          pushId(unresolvedId);
        }
      }
      if (!hydratedBackgroundSessionsRef.current) {
        for (const savedId of pendingSavedSessionIdsRef.current) {
          if (!explicitlyClosedSessionIdsRef.current.has(savedId)) {
            pushId(savedId);
          }
        }
      }
      for (const item of list) {
        pushId(item.sessionId);
      }
      for (const closingId of closingSessionIdsRef.current) {
        if (!explicitlyClosedSessionIdsRef.current.has(closingId)) {
          pushId(closingId);
        }
      }
      for (const evictingId of evictingSessionIdsRef.current) {
        if (!explicitlyClosedSessionIdsRef.current.has(evictingId)) {
          pushId(evictingId);
        }
      }
      pushId(activeId);
      if (out.length <= MAX_PERSISTED_TAB_SESSION_IDS) {
        return out;
      }
      const byId = new Map(list.map((item) => [item.sessionId, item]));
      const excess = out.length - MAX_PERSISTED_TAB_SESSION_IDS;
      const dropSet = new Set<string>();
      const tryDropBy = (predicate: (sid: string) => boolean) => {
        for (const sid of out) {
          if (dropSet.size >= excess) {
            break;
          }
          if (sid !== activeId && !dropSet.has(sid) && predicate(sid)) {
            dropSet.add(sid);
          }
        }
      };
      tryDropBy((sid) => {
        const entry = byId.get(sid);
        return (
          entry !== undefined &&
          !entry.alive &&
          !closingSessionIdsRef.current.has(sid) &&
          !evictingSessionIdsRef.current.has(sid)
        );
      });
      tryDropBy(() => true);
      return out
        .filter((sid) => !dropSet.has(sid))
        .slice(0, MAX_PERSISTED_TAB_SESSION_IDS);
    },
    [],
  );

  const confirmCloseSessionWithDaemon = useCallback(
    async (
      sessionIdToClose: string,
    ): Promise<{ readonly ok: boolean; readonly error: string | null }> => {
      let closeError: string | null = null;
      try {
        const res = await closeSession({ sessionId: sessionIdToClose });
        if (res.ok) {
          return { ok: true, error: null };
        }
        closeError = "Daemon did not acknowledge session close";
      } catch (err) {
        closeError = err instanceof Error ? err.message : String(err);
      }
      const verify = await getSession({ sessionId: sessionIdToClose }).catch(
        () => null,
      );
      if (verify !== null && !verify.exists) {
        return { ok: true, error: null };
      }
      return {
        ok: false,
        error: closeError ?? "Daemon did not acknowledge session close",
      };
    },
    [closeSession, getSession],
  );

  const evictingSessionIdsRef = useRef<Set<string>>(new Set());

  const evictExcessPanelSessionsAsync = useCallback(
    (protectedSessionId: string | null) => {
      void enqueueMembershipCommit(async () => {
        if (unmountedRef.current) {
          return;
        }
        const current = panelSessionsRef.current;
        if (current.length <= MAX_PANEL_SESSIONS) {
          return;
        }
        const excessCount = current.length - MAX_PANEL_SESSIONS;
        const victims: PanelSessionEntry[] = [];
        const chosen = new Set<string>();
        const pickNextVictim = (): PanelSessionEntry | undefined => {
          const exitedVictim = current.find(
            (s) =>
              !s.alive &&
              s.sessionId !== protectedSessionId &&
              s.sessionId !== activeSessionIdRef.current &&
              !chosen.has(s.sessionId) &&
              !evictingSessionIdsRef.current.has(s.sessionId) &&
              !closingSessionIdsRef.current.has(s.sessionId),
          );
          if (exitedVictim) {
            return exitedVictim;
          }
          return current.find(
            (s) =>
              s.sessionId !== protectedSessionId &&
              s.sessionId !== activeSessionIdRef.current &&
              !chosen.has(s.sessionId) &&
              !evictingSessionIdsRef.current.has(s.sessionId) &&
              !closingSessionIdsRef.current.has(s.sessionId),
          );
        };
        for (let i = 0; i < excessCount; i += 1) {
          const victim = pickNextVictim();
          if (!victim) {
            break;
          }
          chosen.add(victim.sessionId);
          victims.push(victim);
        }
        if (victims.length === 0) {
          return;
        }
        let evictedAny = false;
        for (const victim of victims) {
          if (unmountedRef.current) {
            return;
          }
          evictingSessionIdsRef.current.add(victim.sessionId);
          markSessionClosing(victim.sessionId);
          try {
            // R5-M3 / R6-M1: Await confirmed closeSessionRpc BEFORE deleting the
            // evicted pill while blocking switching to it via closingSessionIds!
            const closed = await confirmCloseSessionWithDaemon(
              victim.sessionId,
            );
            if (unmountedRef.current) {
              return;
            }
            if (closed.ok) {
              evictedAny = true;
              explicitlyClosedSessionIdsRef.current.add(victim.sessionId);
              void releaseTabOwnership({
                workspaceId,
                tabId: tabInstanceId,
                sessionIds: [victim.sessionId],
              }).catch(() => undefined);
              clearEvictedPanelSession(workspaceId, panelId, {
                sessionId: victim.sessionId,
              });
              const remaining = panelSessionsRef.current.filter(
                (s) => s.sessionId !== victim.sessionId,
              );
              panelSessionsRef.current = remaining;
              setPanelSessions(remaining);
              setTabState({
                ...tabStateRef.current,
                sessionIds: computePersistedSessionIds(
                  remaining,
                  activeSessionIdRef.current,
                ),
              });
            } else if (closed.error) {
              showInlineNotice(
                t("status.endFailed", { message: closed.error }),
                "error",
              );
            }
          } finally {
            evictingSessionIdsRef.current.delete(victim.sessionId);
            unmarkSessionClosing(victim.sessionId);
          }
        }
        if (evictedAny && !unmountedRef.current) {
          showInlineNotice(t("panel.sessions.capacityEvicted"), "info");
        }
      });
    },
    [
      computePersistedSessionIds,
      confirmCloseSessionWithDaemon,
      enqueueMembershipCommit,
      markSessionClosing,
      panelId,
      releaseTabOwnership,
      setTabState,
      showInlineNotice,
      t,
      tabInstanceId,
      unmarkSessionClosing,
      workspaceId,
    ],
  );

  const upsertPanelSession = useCallback(
    (
      entry: PanelSessionEntry,
      opts?: { readonly replaceSessionId?: string | null },
    ): readonly PanelSessionEntry[] => {
      const prev = panelSessionsRef.current;
      let next: PanelSessionEntry[];
      const replaceId = opts?.replaceSessionId ?? null;
      if (replaceId && replaceId !== entry.sessionId) {
        const replaceIdx = prev.findIndex((s) => s.sessionId === replaceId);
        const filtered = prev.filter((s) => s.sessionId !== entry.sessionId);
        if (replaceIdx >= 0) {
          const targetIdx = filtered.findIndex(
            (s) => s.sessionId === replaceId,
          );
          if (targetIdx >= 0) {
            next = [...filtered];
            next[targetIdx] = entry;
          } else {
            next = [...filtered, entry];
          }
        } else {
          next = [...filtered, entry];
        }
      } else {
        const existingIdx = prev.findIndex(
          (s) => s.sessionId === entry.sessionId,
        );
        if (existingIdx >= 0) {
          next = [...prev];
          next[existingIdx] = {
            ...prev[existingIdx]!,
            title: entry.title ?? prev[existingIdx]!.title,
            shell: entry.shell || prev[existingIdx]!.shell,
            alive: entry.alive,
          };
        } else {
          next = [...prev, entry];
        }
      }

      panelSessionsRef.current = next;
      setPanelSessions(next);
      if (next.length > MAX_PANEL_SESSIONS) {
        evictExcessPanelSessionsAsync(entry.sessionId);
      }
      return next;
    },
    [evictExcessPanelSessionsAsync],
  );

  const removePanelSession = useCallback(
    (sessionId: string): readonly PanelSessionEntry[] => {
      const prev = panelSessionsRef.current;
      if (!prev.some((item) => item.sessionId === sessionId)) {
        return prev;
      }
      const next = prev.filter((item) => item.sessionId !== sessionId);
      panelSessionsRef.current = next;
      setPanelSessions(next);
      return next;
    },
    [],
  );

  const markPanelSessionExited = useCallback(
    (sessionId: string): readonly PanelSessionEntry[] => {
      const prev = panelSessionsRef.current;
      const idx = prev.findIndex((item) => item.sessionId === sessionId);
      if (idx < 0) {
        return prev;
      }
      if (!prev[idx]!.alive) {
        return prev;
      }
      const next = [...prev];
      next[idx] = { ...prev[idx]!, alive: false };
      panelSessionsRef.current = next;
      setPanelSessions(next);
      return next;
    },
    [],
  );

  /**
   * R5-H1: Processes real-time `ghostty.session.watch` updates for all owned
   * sessions — updating pill `alive`/`title` status immediately and pruning
   * background sessions cleanly once the daemon confirms `!exists`.
   */
  const handleSessionWatchEvent = useCallback(
    (event: SessionWatchEvent) => {
      if (unmountedRef.current || !event?.sessionId) {
        return;
      }
      const prev = panelSessionsRef.current;
      const idx = prev.findIndex((item) => item.sessionId === event.sessionId);
      if (!event.exists) {
        markSavedSessionResolved(event.sessionId);
        // Prune confirmed-deleted background sessions cleanly; active session
        // lifecycle is coordinated by output/status subscriptions and End flow.
        if (idx >= 0 && event.sessionId !== activeSessionIdRef.current) {
          const next = prev.filter((item) => item.sessionId !== event.sessionId);
          panelSessionsRef.current = next;
          setPanelSessions(next);
          setTabState({
            ...tabStateRef.current,
            sessionIds: computePersistedSessionIds(
              next,
              activeSessionIdRef.current,
            ),
          });
        }
        return;
      }
      if (idx >= 0) {
        const existing = prev[idx]!;
        const nextTitle =
          event.title !== null ? event.title : existing.title;
        if (existing.alive !== event.alive || existing.title !== nextTitle) {
          const next = [...prev];
          next[idx] = {
            ...existing,
            alive: event.alive,
            title: nextTitle,
          };
          panelSessionsRef.current = next;
          setPanelSessions(next);
        }
      }
      if (
        event.sessionId === activeSessionIdRef.current &&
        event.title !== null &&
        event.title !== sessionTitleRef.current
      ) {
        setSessionTitle(event.title);
      }
    },
    [computePersistedSessionIds, markSavedSessionResolved, setTabState],
  );

  /**
   * R5-H3: Authoritatively hydrates saved background sessions on remount,
   * merging saved IDs + any concurrent takeover/active additions in ONE commit,
   * ALWAYS retaining `activeSessionId`, and explicitly closing any overflow
   * past `MAX_PANEL_SESSIONS` via confirmed `closeSessionRpc`.
   */
  const hydrateBackgroundPanelSessions = useCallback(
    async (activeId: string | null, savedIds: readonly string[]) => {
      const uniqueBgIds: string[] = [];
      const seen = new Set<string>();
      if (activeId) {
        seen.add(activeId);
      }
      for (const rawId of savedIds) {
        const trimmed = typeof rawId === "string" ? rawId.trim() : "";
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          uniqueBgIds.push(trimmed);
        }
      }
      if (uniqueBgIds.length === 0) {
        hydratedBackgroundSessionsRef.current = true;
        pendingSavedSessionIdsRef.current = [];
        tryClearEvictedProtectionIfReady();
        return;
      }
      const verified = new Map<string, PanelSessionEntry>();
      for (const bgId of uniqueBgIds) {
        if (unmountedRef.current) {
          return;
        }
        if (explicitlyClosedSessionIdsRef.current.has(bgId)) {
          continue;
        }
        try {
          const info = await getSession({ sessionId: bgId });
          if (unmountedRef.current) {
            return;
          }
          // R7-M1: Authoritative daemon response resolves this saved session ID.
          markSavedSessionResolved(bgId);
          if (info.exists) {
            verified.set(bgId, {
              sessionId: bgId,
              title: info.title ?? null,
              shell: info.shell ? basenameFromPath(info.shell) : "",
              alive: Boolean(info.alive),
            });
          }
        } catch {
          // Preserve unverified background session entry on transient RPC error
          // so a brief network blip during remount never drops a live PTY!
          verified.set(bgId, {
            sessionId: bgId,
            title: null,
            shell: "",
            alive: true,
          });
        }
      }
      if (unmountedRef.current) {
        return;
      }
      await enqueueMembershipCommit(async () => {
        if (unmountedRef.current) {
          return;
        }
        const latestActiveId = activeSessionIdRef.current ?? activeId;
        const current = panelSessionsRef.current;
        const currentById = new Map(
          current.map((item) => [item.sessionId, item]),
        );
        const ordered: PanelSessionEntry[] = [];
        const added = new Set<string>();
        for (const rawId of savedIds) {
          const trimmed = typeof rawId === "string" ? rawId.trim() : "";
          if (
            !trimmed ||
            added.has(trimmed) ||
            explicitlyClosedSessionIdsRef.current.has(trimmed)
          ) {
            continue;
          }
          const entry = currentById.get(trimmed) ?? verified.get(trimmed);
          if (entry) {
            added.add(trimmed);
            ordered.push(entry);
          }
        }
        for (const item of current) {
          if (!added.has(item.sessionId)) {
            added.add(item.sessionId);
            ordered.push(item);
          }
        }
        // Guarantee latestActiveId is ALWAYS retained in the authoritative merge!
        if (
          latestActiveId &&
          !added.has(latestActiveId) &&
          !explicitlyClosedSessionIdsRef.current.has(latestActiveId)
        ) {
          const fallbackActive =
            currentById.get(latestActiveId) ??
            verified.get(latestActiveId) ?? {
              sessionId: latestActiveId,
              title: sessionTitleRef.current,
              shell: shellLabelRef.current,
              alive: connectionStatusRef.current !== "exited",
            };
          added.add(latestActiveId);
          ordered.push(fallbackActive);
        }

        hydratedBackgroundSessionsRef.current = true;
        pendingSavedSessionIdsRef.current = [];
        panelSessionsRef.current = ordered;
        setPanelSessions(ordered);
        const nextIds = computePersistedSessionIds(ordered, latestActiveId);
        setTabState({
          ...tabStateRef.current,
          sessionIds: nextIds,
        });
        tryClearEvictedProtectionIfReady();
        if (ordered.length > MAX_PANEL_SESSIONS) {
          evictExcessPanelSessionsAsync(latestActiveId);
        }
      });
    },
    [
      computePersistedSessionIds,
      enqueueMembershipCommit,
      evictExcessPanelSessionsAsync,
      getSession,
      markSavedSessionResolved,
      setTabState,
      tryClearEvictedProtectionIfReady,
    ],
  );

  /**
   * Attaches this Ghostty terminal panel to an already-running workspace PTY
   * session (e.g. claimed Paseo Terminal takeover, Command Center profile
   * launch, or switching sessions in the auto-appearing multi-session strip).
   * R4-H2: Recoverable 2-phase lease ACK:
   * 1. Calls `settleLaunchLeaseAsync(opts.launchLease, "confirm", panelId)` BEFORE
   *    binding local state (validating ownership while extending server lease to
   *    30s WITHOUT deleting the pending launch!).
   * 2. Binds `activeSessionIdRef`, persists `tabState.sessionId` + `sessionIds`,
   *    mounts `sessionOutputSub`, and records `pendingFinalAckLeaseRef.current`.
   * 3. Finalizes idempotent `"attached"` once `sessionOutputSub` reaches `live`,
   *    receives its first frame, or intentionally unmounts after binding.
   * Option 1 (Multi-Session Strip): When `preservePreviousSession` is true, keeps
   * the previous session(s) ALIVE in `panelSessions` (capped at 8) so the 28px
   * switcher strip auto-appears cleanly whenever >= 2 sessions exist!
   */
  const attachExistingSession = useCallback(
    async (
      targetSessionId: string,
      opts: {
        readonly mode: StreamSubscribeMode;
        readonly titleHint?: string | null;
        readonly outerBootstrapAttempt?: number;
        readonly launchLease?: LaunchLeaseDescriptor;
        readonly deferLeaseRelease?: boolean;
        readonly preservePreviousSession?: boolean;
        readonly preservePillFocus?: boolean;
        readonly onLeaseAckAttempted?: () => void;
        readonly onLeaseConfirmed?: () => void;
        readonly onMissingOrDead?: (kind: "missing" | "dead") => void;
        readonly onAttachFailure?: (
          reason:
            | "missing_or_dead"
            | "rpc_error"
            | "confirm_rejected"
            | "confirm_transport_error",
        ) => void;
      },
    ): Promise<AttachSessionResult> => {
      const releaseLeaseOnAbort = () => {
        if (opts.launchLease && !opts.deferLeaseRelease) {
          settleLaunchLease(opts.launchLease, "release");
        }
      };

      if (unmountedRef.current) {
        releaseLeaseOnAbort();
        return "cancelled";
      }
      if (!targetSessionId) {
        opts.onMissingOrDead?.("missing");
        opts.onAttachFailure?.("missing_or_dead");
        releaseLeaseOnAbort();
        return "missing";
      }
      // R6-M1: Refuse switching to a session currently closing or evicting!
      if (closingSessionIdsRef.current.has(targetSessionId)) {
        releaseLeaseOnAbort();
        return "cancelled";
      }
      cancelActiveProvisionalHandover();
      const attempt =
        opts.outerBootstrapAttempt !== undefined
          ? opts.outerBootstrapAttempt
          : ++bootstrapAttemptRef.current;
      const cols = clampInt(gridSizeRef.current.cols, 10, 500);
      const rows = clampInt(gridSizeRef.current.rows, 4, 200);

      try {
        const existing = await getSession({ sessionId: targetSessionId });
        if (
          unmountedRef.current ||
          attempt !== bootstrapAttemptRef.current ||
          closingSessionIdsRef.current.has(targetSessionId)
        ) {
          releaseLeaseOnAbort();
          return "cancelled";
        }
        if (!existing.exists) {
          opts.onMissingOrDead?.("missing");
          opts.onAttachFailure?.("missing_or_dead");
          releaseLeaseOnAbort();
          return "missing";
        }
        if (!existing.alive) {
          opts.onMissingOrDead?.("dead");
          opts.onAttachFailure?.("missing_or_dead");
          releaseLeaseOnAbort();
          return "exited";
        }

        // R4-H2 / R6-M4 Phase 1: Confirm lease ownership & extend 30s lease
        // BEFORE binding local state, distinguishing transport errors (retryable,
        // retain takeover queue & release claim) from explicit server rejection!
        if (opts.launchLease) {
          const confirmStatus = await settleLaunchLeaseDetailedAsync(
            opts.launchLease,
            "confirm",
            panelId,
          );
          if (confirmStatus === "transport_error") {
            opts.onAttachFailure?.("confirm_transport_error");
            releaseLeaseOnAbort();
            return "retryable_error";
          }
          opts.onLeaseAckAttempted?.();
          if (confirmStatus === "rejected") {
            opts.onAttachFailure?.("confirm_rejected");
            return "retryable_error";
          }
          opts.onLeaseConfirmed?.();
          if (
            unmountedRef.current ||
            attempt !== bootstrapAttemptRef.current ||
            closingSessionIdsRef.current.has(targetSessionId)
          ) {
            // Aborted before binding tabState -> release immediately so another
            // panel or reconnect can claim cleanly.
            settleLaunchLease(opts.launchLease, "release");
            return "cancelled";
          }
        }

        // M3 + R2-L1: Honor daemon initialAttachCompleted on every attach and
        // always start from the daemon's reported replayStartOffset so wrapped
        // initial attaches never trigger ERR_OFFSET_GAP on fromOffset=0.
        const needsInitialAttach = existing.initialAttachCompleted === false;
        const effectiveMode: StreamSubscribeMode = needsInitialAttach
          ? "initial"
          : opts.mode;
        const isInitial = effectiveMode === "initial";
        const startOffset = existing.replayStartOffset ?? 0;
        const nextGen = ++nextSessionGenRef.current;

        // Preserve previous live session in ordered `panelSessions` before
        // switching active view so concurrent jobs stay one click away!
        const prevSessionId = activeSessionIdRef.current;
        const prevSessionGen = activeSessionGenRef.current;
        if (
          opts.preservePreviousSession === true &&
          prevSessionId !== null &&
          prevSessionId !== targetSessionId &&
          connectionStatusRef.current !== "ended"
        ) {
          upsertPanelSession({
            sessionId: prevSessionId,
            title: sessionTitleRef.current,
            shell: shellLabelRef.current,
            alive: connectionStatusRef.current !== "exited",
          });
        }

        // R5-M2 / R6-M3: If the previous session's output had already gone live,
        // ensure its module-level `pendingFinalAckLeases` entry stays flushing
        // without clobbering other sessions' pending final ACKs!
        if (activeOutputHasBeenLiveRef.current && prevSessionId) {
          finalizePendingAckLease(prevSessionId, prevSessionGen);
        }
        activeOutputHasBeenLiveRef.current = false;

        if (opts.launchLease) {
          clearLaunchAttachFailure(
            opts.launchLease.source,
            opts.launchLease.requestId,
            opts.launchLease.sessionId,
          );
          removePendingTakeover(opts.launchLease.requestId);
          if (opts.launchLease.source === "server") {
            clearLaunchTargetPanel(opts.launchLease.requestId);
          }
        }
        clearRestoreRetryTimer();
        restoreRetryCountRef.current = 0;
        clearPanelSlotReservationForPanel(workspaceId, panelId);
        tryClearEvictedProtectionIfReady();
        releasePendingLaunchLease();
        clearInlineNotice();
        setRetryProfileTarget(null);

        terminalRef.current?.setAllowAutoReplies(false);
        terminalRef.current?.resetForReplay();

        activeSessionIdRef.current = targetSessionId;
        activeSessionGenRef.current = nextGen;
        appliedOffsetRef.current = startOffset;
        resyncTrackerRef.current.reset(startOffset);
        isResyncingRef.current = false;
        isReconstructingRef.current = true;
        activeInitialAttachRequestedRef.current = isInitial;
        activeInitialAttachCompletedRef.current = !isInitial;
        resetActiveStartupDelivery(targetSessionId, nextGen);
        connectionStatusRef.current = "connected";
        exitCodeRef.current = null;

        const serverSize: SessionGridSize | null =
          existing.cols !== null && existing.rows !== null
            ? {
                sessionId: targetSessionId,
                cols: existing.cols,
                rows: existing.rows,
              }
            : null;
        resetResizeSync(serverSize);

        const resolvedTitle = existing.title ?? opts.titleHint ?? null;
        const resolvedShell = existing.shell
          ? basenameFromPath(existing.shell)
          : "";
        const nextSessions = upsertPanelSession({
          sessionId: targetSessionId,
          title: resolvedTitle,
          shell: resolvedShell,
          alive: true,
        });
        const nextSessionIds = computePersistedSessionIds(
          nextSessions,
          targetSessionId,
        );

        setIsResyncing(false);
        setResyncExhausted(false);
        setHistoryGapNotice(false);
        setProfilesBarOpen(false);
        setTmuxBarOpen(false);
        setExitCode(null);
        setStatusMessage(null);
        setActiveSessionGen(nextGen);
        setStreamFromOffset(startOffset);
        setStreamMode(effectiveMode);
        activeStatusRetryCountRef.current = 0;
        bumpSubNonce();
        bumpStatusSubNonce();
        setActiveSessionId(targetSessionId);
        setSuspendingForReload(false);
        setConnectionStatus("connected");
        setShellLabel(resolvedShell);
        setCwdLabel(existing.cwd ?? "");
        setPtyBackend(existing.backend);
        setSessionTitle(resolvedTitle);
        tab.setModified(false);
        setTabState({
          ...tabStateRef.current,
          sessionId: targetSessionId,
          sessionIds: nextSessionIds,
          title: resolvedTitle,
          initialized: true,
        });
        // R4-H2 / R5-M2 / R6-M3 Phase 2: Retain entry in module-level Map keyed
        // by claimId until outputSub reaches live AND ack resolves { ok: true }.
        if (opts.launchLease) {
          pendingFinalAckLeases.set(opts.launchLease.claimId, {
            ...opts.launchLease,
            workspaceId,
            panelId,
            ownerMountId: panelIdRef.current,
            sessionGen: nextGen,
            createdAt: Date.now(),
            live: false,
            inFlight: false,
          });
        }
        terminalRef.current?.notifyConnected(existing.shell ?? "shell");
        if (!opts.preservePillFocus) {
          terminalRef.current?.focus();
        }

        // Defer flushing resize until `sessionOutputSub` reaches live / replay_end
        // (`handleSlotSubLive` / `handleOutputChunk`) so resizing a session with a
        // full 2 MiB replay ring cannot emit a premature SIGWINCH prompt redraw
        // that advances `replayStartOffset` past `startOffset` before subscribe!
        if (existing.cols !== cols || existing.rows !== rows) {
          desiredSizeRef.current = { sessionId: targetSessionId, cols, rows };
        }

        return "attached";
      } catch {
        opts.onAttachFailure?.("rpc_error");
        releaseLeaseOnAbort();
        return "retryable_error";
      }
    },
    [
      bumpStatusSubNonce,
      bumpSubNonce,
      cancelActiveProvisionalHandover,
      clearInlineNotice,
      clearLaunchAttachFailure,
      clearRestoreRetryTimer,
      computePersistedSessionIds,
      finalizePendingAckLease,
      flushDesiredResize,
      getSession,
      panelId,
      releasePendingLaunchLease,
      removePendingTakeover,
      resetActiveStartupDelivery,
      resetResizeSync,
      setTabState,
      settleLaunchLease,
      settleLaunchLeaseDetailedAsync,
      tab,
      tryClearEvictedProtectionIfReady,
      upsertPanelSession,
      workspaceId,
    ],
  );

  /**
   * R5-H4 / R6-M1 / R6-L3: Discriminated pill switching — blocks closing
   * sessions, preserves keyboard roving focus when `preservePillFocus` is true,
   * removes a session ONLY on definitive `"missing"`, preserves on `"cancelled"`,
   * marks exited on `"exited"`, and keeps + warns inline on `"retryable_error"`!
   */
  const handleSwitchPanelSession = useCallback(
    async (
      entry: PanelSessionEntry,
      opts?: { readonly preservePillFocus?: boolean },
    ) => {
      if (
        unmountedRef.current ||
        isSwitchingSession ||
        endingSession ||
        closingSessionIdsRef.current.has(entry.sessionId)
      ) {
        return;
      }
      if (entry.sessionId === activeSessionIdRef.current) {
        if (!opts?.preservePillFocus) {
          terminalRef.current?.focus();
        }
        return;
      }
      const outcome = await attachExistingSession(entry.sessionId, {
        mode: "reconstruct",
        titleHint: entry.title,
        preservePreviousSession: true,
        preservePillFocus: opts?.preservePillFocus,
      });
      if (
        unmountedRef.current ||
        outcome === "attached" ||
        outcome === "cancelled"
      ) {
        return;
      }
      if (outcome === "missing") {
        const remaining = removePanelSession(entry.sessionId);
        setTabState({
          ...tabStateRef.current,
          sessionIds: computePersistedSessionIds(
            remaining,
            activeSessionIdRef.current,
          ),
        });
        showInlineNotice(t("panel.sessions.sessionMissing"), "info");
        return;
      }
      if (outcome === "exited") {
        markPanelSessionExited(entry.sessionId);
        showInlineNotice(t("panel.sessions.sessionClosed"), "info");
        return;
      }
      // retryable_error: keep pill intact so a transient RPC failure never orphans a live PTY!
      showInlineNotice(
        t("status.switchFailed", {
          message: "Temporary connection error — try again",
        }),
        "error",
      );
    },
    [
      attachExistingSession,
      computePersistedSessionIds,
      endingSession,
      isSwitchingSession,
      markPanelSessionExited,
      removePanelSession,
      setTabState,
      showInlineNotice,
      t,
    ],
  );

  /**
   * R5-M3 / R6-M1 / R6-H1: Serialized background close with `closingSessionIds`
   * guard, confirmed `closeSessionRpc`, and explicit `releaseTabOwnershipRpc`.
   */
  const handleClosePanelSession = useCallback(
    async (entry: PanelSessionEntry) => {
      if (
        unmountedRef.current ||
        isSwitchingSession ||
        endingSession ||
        closingSessionIdsRef.current.has(entry.sessionId)
      ) {
        return;
      }
      if (entry.sessionId === activeSessionIdRef.current) {
        await endSessionHandlerRef.current();
        return;
      }
      await enqueueMembershipCommit(async () => {
        if (
          unmountedRef.current ||
          closingSessionIdsRef.current.has(entry.sessionId)
        ) {
          return;
        }
        markSessionClosing(entry.sessionId);
        try {
          const closed = await confirmCloseSessionWithDaemon(entry.sessionId);
          if (unmountedRef.current) {
            return;
          }
          if (!closed.ok) {
            showInlineNotice(
              t("status.endFailed", {
                message: closed.error ?? "Failed to close session",
              }),
              "error",
            );
            return;
          }
          explicitlyClosedSessionIdsRef.current.add(entry.sessionId);
          void releaseTabOwnership({
            workspaceId,
            tabId: tabInstanceId,
            sessionIds: [entry.sessionId],
          }).catch(() => undefined);
          clearEvictedPanelSession(workspaceId, panelId, {
            sessionId: entry.sessionId,
          });
          const remaining = removePanelSession(entry.sessionId);
          setTabState({
            ...tabStateRef.current,
            sessionIds: computePersistedSessionIds(
              remaining,
              activeSessionIdRef.current,
            ),
          });
          terminalRef.current?.focus();
        } finally {
          unmarkSessionClosing(entry.sessionId);
        }
      });
    },
    [
      computePersistedSessionIds,
      confirmCloseSessionWithDaemon,
      endingSession,
      enqueueMembershipCommit,
      isSwitchingSession,
      markSessionClosing,
      panelId,
      releaseTabOwnership,
      removePanelSession,
      setTabState,
      showInlineNotice,
      t,
      tabInstanceId,
      unmarkSessionClosing,
      workspaceId,
    ],
  );

  /**
   * R4-H1: Explicit handover deadline timer so a stalled provisional session
   * or staging renderer aborts cleanly, closes only the provisional PTY, and
   * leaves the active terminal untouched.
   */
  useEffect(() => {
    if (!provisionalTarget) {
      return;
    }
    const { handoverId } = provisionalTarget;
    const timer = setTimeout(() => {
      abortProvisionalHandoverRef.current(
        handoverId,
        "Timed out waiting for replacement session",
      );
    }, HANDOVER_TIMEOUT_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [provisionalTarget]);

  /**
   * R8-M2: Revoke staging handover readiness immediately if the host browser
   * reports an `offline` connectivity transition.
   */
  useEffect(() => {
    if (!webSupported) {
      return;
    }
    return subscribeWebOfflineEvent(() => {
      provisionalBufferRef.current?.invalidateReadiness();
    });
  }, [webSupported]);

  /**
   * R3-H2 + R3-M1 + R5-H2 + R6-H1: Track live sessions whose React panel was
   * unmounted (e.g. Paseo LRU retention cap: 3 eviction) keyed by durable
   * `(workspaceId, panelId, tabInstanceId)` AND renew durable daemon-side tab
   * ownership leases on unmount! Never prematurely clear evicted protection on
   * mount before background hydration completes & watches are live.
   */
  useEffect(() => {
    return () => {
      clearPanelSlotReservationForPanel(workspaceId, panelId);
      const liveIds: string[] = [];
      const seen = new Set<string>();
      const pushLiveId = (raw: string | null | undefined) => {
        const trimmed = typeof raw === "string" ? raw.trim() : "";
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          liveIds.push(trimmed);
        }
      };
      const activeLiveId = activeSessionIdRef.current;
      if (
        activeLiveId !== null &&
        connectionStatusRef.current !== "ended" &&
        connectionStatusRef.current !== "exited"
      ) {
        pushLiveId(activeLiveId);
      }
      for (const entry of panelSessionsRef.current) {
        if (entry.alive) {
          pushLiveId(entry.sessionId);
        }
      }
      if (!hydratedBackgroundSessionsRef.current) {
        for (const savedId of pendingSavedSessionIdsRef.current) {
          pushLiveId(savedId);
        }
      }
      if (liveIds.length > 0) {
        recordEvictedPanelSession(workspaceId, panelId, liveIds[0]!, {
          sessionIds: liveIds,
          tabInstanceId,
        });
        void renewTabOwnership({
          workspaceId,
          tabId: tabInstanceId,
          sessionIds: liveIds.slice(0, 16),
        }).catch(() => undefined);
      }
    };
  }, [panelId, renewTabOwnership, tabInstanceId, workspaceId]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      bootstrapAttemptRef.current += 1;
      fontLoadGenerationRef.current += 1;
      // R5-M2 / R6-M3: NEVER prematurely emit `"attached"` on unmount/eviction
      // AND NEVER drop already-live module-level `pendingFinalAckLeases` entries
      // (a remounted panel will finish flushing them!). Only release an unbound claim.
      releasePendingLaunchLeaseRef.current();
      clearResizeRetryTimer();
      clearLaunchRetryTimer();
      clearRestoreRetryTimer();
      if (inlineNoticeTimerRef.current !== null) {
        clearTimeout(inlineNoticeTimerRef.current);
        inlineNoticeTimerRef.current = null;
      }
      for (const [timer, cancel] of pendingRetryTimersRef.current) {
        clearTimeout(timer);
        cancel();
      }
      pendingRetryTimersRef.current.clear();
      const pending = provisionalTargetRef.current;
      provisionalBufferRef.current?.invalidateReadiness();
      provisionalTargetRef.current = null;
      provisionalBufferRef.current = null;
      if (pending) {
        void closeSession({ sessionId: pending.sessionId }).catch(
          () => undefined,
        );
      }
    };
  }, [
    clearLaunchRetryTimer,
    clearResizeRetryTimer,
    clearRestoreRetryTimer,
    closeSession,
  ]);

  useEffect(() => {
    if (settingsState.status === "loading" || !webSupported) {
      return;
    }
    const snap = effectiveSettingsRef.current;
    setMountedRendererConfig({
      renderer: snap.renderer,
      scrollbackMb: snap.scrollbackMb,
      showResizeOverlay: snap.showResizeOverlay,
      cjkFontScale: snap.cjkFontScale,
    });
  }, [activeSlotId, settingsState.status, webSupported]);

  // R4-M16: Key font reloads strictly on font selection identity (host, family,
  // customFontPath, cjkFontFamily) — NEVER on lineHeight / cellWidth / cjkFontScale
  // so metric adjustments reuse resident cached font bytes with zero re-downloads!
  const fontReloadKey = `${host.id}\0${effectiveSettings.fontFamily.trim()}\0${effectiveSettings.customFontPath.trim()}\0${effectiveSettings.cjkFontFamily.trim()}`;

  // R5-M10: Advance fontLoadGenerationRef synchronously during render when
  // font selection changes so any in-flight chunked font transfer aborts right
  // away AND so child GhosttyWebTerminal's useEffect([fontReloadKey]) captures
  // the new generation instead of being self-aborted by a parent useEffect!
  const prevFontReloadKeyRef = useRef<string>(fontReloadKey);
  const latestFontReloadKeyRef = useRef<string>(fontReloadKey);
  latestFontReloadKeyRef.current = fontReloadKey;
  if (prevFontReloadKeyRef.current !== fontReloadKey) {
    prevFontReloadKeyRef.current = fontReloadKey;
    fontLoadGenerationRef.current += 1;
  }

  /**
   * R6-H6: Releases resident shared font buffer references when a terminal
   * canvas unmounts or replaces its applied fonts so global memory accounting
   * stays exact through pane disposal.
   */
  const handleFontsDisposed = useCallback(
    (disposedFonts: readonly LocalFontBuffer[]) => {
      for (const font of disposedFonts) {
        if (font?.data) {
          boundedFontCache.releaseBuffer(font.data);
        }
      }
    },
    [],
  );

  /**
   * R7-H4: Tracks unique calibrated / renderer-owned font buffers inside
   * `boundedFontCache` through initial apply, metric resnap, reconciler reload,
   * and unmount teardown so calibrated SFNTs are transparently accounted for
   * under the global 320 MiB font memory budget!
   */
  const handleRendererFontsChange = useCallback(
    (
      nextFonts: readonly LocalFontBuffer[],
      prevFonts: readonly LocalFontBuffer[],
    ) => {
      for (const font of nextFonts) {
        if (font?.data) {
          boundedFontCache.chargeRendererFontBytes(font.data);
        }
      }
      for (const font of prevFonts) {
        if (font?.data) {
          boundedFontCache.releaseRendererFontBytes(font.data);
        }
      }
    },
    [],
  );

  /**
   * R5-M11 / R6-M13: Publishes `"loaded"` / `"fallback"` / `"error"` to Font
   * Diagnostics ONLY AFTER `restty.setFonts(...)` / GPU `lifecycle.init()`
   * actually succeeds or fails, reconciling strictly per-font against
   * `report.accepted` and `report.rejected` so invalid-magic omitted fonts are
   * ALWAYS marked `"error"`, never `"loaded"`!
   */
  const handleFontsApplied = useCallback((report: AppliedFontsReport) => {
    if (unmountedRef.current) {
      return;
    }
    const meta = pendingFontApplyMetaRef.current;
    if (!meta || meta.fontReloadKey !== report.fontReloadKey) {
      return;
    }
    const rejectedByKey = new Map<string, string>();
    const rejectedByName = new Map<string, string>();
    if (Array.isArray(report.rejected)) {
      for (const ref of report.rejected) {
        if (ref.id && ref.revision) {
          rejectedByKey.set(`${ref.id}\0${ref.revision}`, ref.reason);
        } else if (ref.name) {
          rejectedByName.set(ref.name, ref.reason);
        }
      }
    }
    const hasAcceptedList = Array.isArray(report.accepted);
    const acceptedKeys = new Set<string>();
    const acceptedNames = new Set<string>();
    if (hasAcceptedList && report.accepted) {
      for (const ref of report.accepted) {
        if (ref.id && ref.revision) {
          acceptedKeys.add(`${ref.id}\0${ref.revision}`);
        } else if (ref.name) {
          acceptedNames.add(ref.name);
        }
      }
    }

    const finalStatuses: ClientFontRendererStatusRecord[] =
      meta.fetchedStatuses.map((rec) => {
        if (rec.status === "error") {
          return rec;
        }
        const compositeKey = `${rec.id}\0${rec.revision}`;
        const rejectedReason =
          rejectedByKey.get(compositeKey) ??
          rejectedByName.get(rec.familyName);
        if (rejectedReason !== undefined) {
          return {
            ...rec,
            status: "error" as const,
            reason: rejectedReason,
          };
        }
        if (!report.ok) {
          return {
            ...rec,
            status: "error" as const,
            reason: report.error ?? "Renderer failed to apply fonts",
          };
        }
        if (
          hasAcceptedList &&
          !acceptedKeys.has(compositeKey) &&
          !acceptedNames.has(rec.familyName)
        ) {
          return {
            ...rec,
            status: "error" as const,
            reason: "Font was rejected or omitted by renderer",
          };
        }
        return rec;
      });
    if (finalStatuses.length > 0) {
      recordClientFontRendererStatuses(meta.hostId, finalStatuses);
    }
    publishFontDiagnostics(meta.hostId, meta.baseDiagnostics, meta.descriptors);
  }, []);

  /**
   * R5-M5 + R4-M13 / R4-M16 / R4-L4 + R5-M10 / R5-M11 + R6-H6 / R6-M9 / R6-M12:
   * - Advances `fontLoadGenerationRef` ONLY on fontReloadKey change or unmount
   *   and coalesces concurrent identical loads across active + staging canvases.
   * - Returns discriminated `LoadFontsResult` (`{ status: "cancelled" }` vs
   *   `{ status: "loaded", buffers }`) so superseded loads NEVER clear fonts!
   * - Eliminates `.slice()` copies (ONE immutable shared `Uint8Array` backing
   *   buffer with per-caller `acquireBuffer` / `onFontsDisposed` ref-counting).
   * - Passes `releaseTransfer` so aborted chunked downloads release server tokens.
   */
  const loadHostFonts = useCallback(async (): Promise<LoadFontsResult> => {
    if (unmountedRef.current) {
      return { status: "cancelled" };
    }
    const generation = fontLoadGenerationRef.current;
    const capturedReloadKey = fontReloadKey;
    const coalescedKey = `${generation}\0${capturedReloadKey}`;
    const isSuperseded = () =>
      unmountedRef.current ||
      fontLoadGenerationRef.current !== generation ||
      latestFontReloadKeyRef.current !== capturedReloadKey;

    let entry = inFlightFontLoadsRef.current.get(coalescedKey);
    if (!entry) {
      const preferredFamily = effectiveSettings.fontFamily.trim();
      const preferredCjkFamily = effectiveSettings.cjkFontFamily.trim();
      const promise = (async () => {
        const workerTempRefs: Uint8Array[] = [];
        const releaseAllWorkerTempRefs = () => {
          while (workerTempRefs.length > 0) {
            const buf = workerTempRefs.pop();
            if (buf) {
              boundedFontCache.releaseBuffer(buf);
            }
          }
        };

        const listed = await listFonts({
          preferredFamily: preferredFamily || undefined,
          preferredCjkFamily: preferredCjkFamily || undefined,
        }).catch(() => null);

        if (isSuperseded()) {
          return { cancelled: true, items: [], workerTempRefs: [] };
        }
        if (!listed) {
          return { cancelled: false, items: [], workerTempRefs: [] };
        }

        const baseDiagnostics: FontDiagnosticEntry[] = Array.isArray(
          listed.diagnostics,
        )
          ? listed.diagnostics.map((item) => ({ ...item }))
          : [];
        const fetchedStatuses: ClientFontRendererStatusRecord[] = [];
        const errorStatuses: ClientFontRendererStatusRecord[] = [];

        if (listed.fonts.length === 0) {
          pendingFontApplyMetaRef.current = {
            fontReloadKey: capturedReloadKey,
            hostId: host.id,
            baseDiagnostics,
            descriptors: listed.fonts,
            fetchedStatuses: [],
          };
          publishFontDiagnostics(host.id, baseDiagnostics, listed.fonts);
          return { cancelled: false, items: [], workerTempRefs: [] };
        }

        const items = await mapWithConcurrencyLimit(
          listed.fonts,
          MAX_CONCURRENT_FONT_FETCHES,
          async (
            descriptor,
          ): Promise<{
            readonly buffer: LocalFontBuffer;
            readonly cacheKey: string;
          } | null> => {
            if (isSuperseded()) {
              return null;
            }
            const cacheKey = `${host.id}\0${descriptor.id}\0${descriptor.revision}`;
            const cached = boundedFontCache.get(cacheKey);
            if (cached) {
              boundedFontCache.acquireBuffer(cached.data, cacheKey);
              workerTempRefs.push(cached.data);
              // R5-M11: Preserve cached integrity status (e.g. "Web Crypto unavailable")
              fetchedStatuses.push({
                id: descriptor.id,
                revision: descriptor.revision,
                familyName: descriptor.name,
                faceName: descriptor.faceName,
                faceIndex: descriptor.faceIndex,
                kind: descriptor.kind,
                status:
                  !cached.verified && cached.fallbackReason !== null
                    ? "fallback"
                    : "loaded",
                reason: cached.fallbackReason,
              });
              return {
                cacheKey,
                buffer: {
                  // R6-H6: Share immutable cached backing buffer (ZERO .slice() copy!)
                  data: cached.data,
                  name: descriptor.name,
                  id: descriptor.id,
                  revision: descriptor.revision,
                  kind: descriptor.kind,
                  weight: descriptor.weight,
                  metrics: descriptor.metrics,
                },
              };
            }

            // Reserve actual delivered face bytes (NEVER the whole multi-face TTC
            // archive `fileSizeBytes` when extracted single-face `descriptor.bytes` is known!).
            const estimatedBytes = Math.max(
              0,
              Math.floor(
                descriptor.bytes > 0
                  ? descriptor.bytes
                  : (descriptor.fileSizeBytes ?? 0),
              ),
            );
            const reservedBytes = boundedFontCache.reserveInFlightBytes(
              estimatedBytes,
            );
            if (reservedBytes < 0) {
              const reason = "Global font memory budget exceeded";
              const errRec: ClientFontRendererStatusRecord = {
                id: descriptor.id,
                revision: descriptor.revision,
                familyName: descriptor.name,
                faceName: descriptor.faceName,
                faceIndex: descriptor.faceIndex,
                kind: descriptor.kind,
                status: "error",
                reason,
              };
              errorStatuses.push(errRec);
              fetchedStatuses.push(errRec);
              return null;
            }

            let cryptoWarningReason: string | null = null;
            let inFlightReleased = false;
            const releaseReservation = () => {
              if (!inFlightReleased) {
                inFlightReleased = true;
                boundedFontCache.releaseInFlightBytes(reservedBytes);
              }
            };
            try {
              const bytes = await loadFontBytesChunked(
                descriptor,
                readFontFile,
                readFontChunk,
                isSuperseded,
                computeSha256Hex,
                {
                  statFont: statFontTransfer,
                  releaseTransfer: releaseFontTransfer,
                  onCryptoUnavailable: (reason) => {
                    cryptoWarningReason = reason;
                  },
                },
              );
              if (isSuperseded() || bytes.byteLength === 0) {
                return null;
              }
              // Release in-flight reservation BEFORE caching so a large font
              // is never double-counted against the 320 MiB combined budget!
              releaseReservation();
              const sharedBytes = boundedFontCache.set(
                cacheKey,
                bytes,
                descriptor.name,
                {
                  verified: cryptoWarningReason === null,
                  fallbackReason: cryptoWarningReason,
                },
              );
              boundedFontCache.acquireBuffer(sharedBytes, cacheKey);
              workerTempRefs.push(sharedBytes);
              fetchedStatuses.push({
                id: descriptor.id,
                revision: descriptor.revision,
                familyName: descriptor.name,
                faceName: descriptor.faceName,
                faceIndex: descriptor.faceIndex,
                kind: descriptor.kind,
                status: cryptoWarningReason !== null ? "fallback" : "loaded",
                reason: cryptoWarningReason,
              });
              return {
                cacheKey,
                buffer: {
                  // R6-H6: Share immutable cached backing buffer (ZERO .slice() copy!)
                  data: sharedBytes,
                  name: descriptor.name,
                  id: descriptor.id,
                  revision: descriptor.revision,
                  kind: descriptor.kind,
                  weight: descriptor.weight,
                  metrics: descriptor.metrics,
                },
              };
            } catch (err) {
              if (isSuperseded()) {
                return null;
              }
              const reason = err instanceof Error ? err.message : String(err);
              const errRec: ClientFontRendererStatusRecord = {
                id: descriptor.id,
                revision: descriptor.revision,
                familyName: descriptor.name,
                faceName: descriptor.faceName,
                faceIndex: descriptor.faceIndex,
                kind: descriptor.kind,
                status: "error",
                reason,
              };
              errorStatuses.push(errRec);
              fetchedStatuses.push(errRec);
              return null;
            } finally {
              releaseReservation();
            }
          },
        );

        if (isSuperseded()) {
          releaseAllWorkerTempRefs();
          return { cancelled: true, items: [], workerTempRefs: [] };
        }

        pendingFontApplyMetaRef.current = {
          fontReloadKey: capturedReloadKey,
          hostId: host.id,
          baseDiagnostics,
          descriptors: listed.fonts,
          fetchedStatuses,
        };
        // Immediately record transfer/hash errors, while deferring `"loaded"` until
        // `handleFontsApplied` confirms `restty.setFonts(...)` actually succeeded!
        if (errorStatuses.length > 0) {
          recordClientFontRendererStatuses(host.id, errorStatuses);
          publishFontDiagnostics(host.id, baseDiagnostics, listed.fonts);
        }
        return { cancelled: false, items, workerTempRefs };
      })();

      const createdEntry = { promise, waiters: 0 };
      entry = createdEntry;
      inFlightFontLoadsRef.current.set(coalescedKey, createdEntry);
      void promise.finally(() => {
        if (inFlightFontLoadsRef.current.get(coalescedKey) === createdEntry) {
          inFlightFontLoadsRef.current.delete(coalescedKey);
        }
      });
    }

    entry.waiters += 1;
    let outcome: {
      readonly cancelled: boolean;
      readonly items: readonly {
        readonly buffer: LocalFontBuffer;
        readonly cacheKey: string;
      }[];
      readonly workerTempRefs: readonly Uint8Array[];
    };
    try {
      outcome = await entry.promise;
    } finally {
      entry.waiters = Math.max(0, entry.waiters - 1);
    }

    const releaseTempIfLastWaiter = () => {
      if (entry && entry.waiters === 0) {
        for (const buf of outcome.workerTempRefs) {
          boundedFontCache.releaseBuffer(buf);
        }
      }
    };

    if (outcome.cancelled || isSuperseded()) {
      releaseTempIfLastWaiter();
      return { status: "cancelled" };
    }

    // Acquire one resident reference per live canvas caller BEFORE releasing
    // the shared worker's temporary references.
    const buffers: LocalFontBuffer[] = [];
    for (const item of outcome.items) {
      boundedFontCache.acquireBuffer(item.buffer.data, item.cacheKey);
      buffers.push(item.buffer);
    }
    releaseTempIfLastWaiter();
    return { status: "loaded", buffers };
  }, [
    effectiveSettings.cjkFontFamily,
    effectiveSettings.fontFamily,
    fontReloadKey,
    host.id,
    listFonts,
    readFontChunk,
    readFontFile,
    releaseFontTransfer,
    statFontTransfer,
  ]);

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
      showInlineNotice(t("status.inputFailed", { message }), "error");
    },
    [showInlineNotice, t],
  );

  /**
   * R3-M2 + R2-H3 + R4-M1 + R4-M3: Per-nonce overflow/gap recovery.
   * - Overflow resumes cleanly at appliedOffsetRef.current without resetting the emulator.
   * - Confirmed gap resets the emulator, jumps to startOffset via setRequestedOffset
   *   (without resetting retry attempts until real payload bytes arrive), marks
   *   local reconstruction active, and shows historyGap.
   * - Exhausting max retries without byte progress clears Resyncing and shows error + manual Retry.
   */
  const triggerStreamRecovery = useCallback(
    (sessionId: string, subNonce: number, rawErrorMessage: string): boolean => {
      if (sessionId !== activeSessionIdRef.current) {
        return false;
      }

      const decision = resyncTrackerRef.current.evaluateRecovery(
        sessionId,
        subNonce,
        rawErrorMessage,
      );

      if (decision.action === "ignore") {
        return false;
      }
      if (decision.action === "duplicate") {
        return true;
      }
      if (decision.action === "exhausted") {
        isResyncingRef.current = false;
        setIsResyncing(false);
        setResyncExhausted(true);
        setConnectionStatus("error");
        setStatusMessage(decision.message);
        terminalRef.current?.notifyError(decision.message);
        return true;
      }

      isResyncingRef.current = true;
      setIsResyncing(true);
      setResyncExhausted(false);

      if (decision.recovery.kind === "offset_gap") {
        const isInitialPending =
          activeInitialAttachRequestedRef.current &&
          !activeInitialAttachCompletedRef.current;
        const gapPlan = decideGapRecovery(
          appliedOffsetRef.current,
          decision.recovery.nextOffset,
          {
            isReconstructing: isReconstructingRef.current,
            isInitialPending,
            rendererPreserved: rendererReadyRef.current,
          },
        );
        if (gapPlan.action === "resume_from_applied") {
          // R7-H1 + R8-M3: Same mounted renderer is preserved at
          // appliedOffset >= ringStartOffset — preserve canvas, retain
          // reconstruction/initial-attach state, and resume without reset!
          resyncTrackerRef.current.setRequestedOffset(gapPlan.nextOffset);
          setStreamFromOffset(gapPlan.nextOffset);
          setStreamMode(gapPlan.nextMode);
        } else {
          terminalRef.current?.setAllowAutoReplies(false);
          terminalRef.current?.resetForReplay();
          appliedOffsetRef.current = gapPlan.nextOffset;
          resyncTrackerRef.current.setRequestedOffset(gapPlan.nextOffset);
          isReconstructingRef.current = true;
          if (!isInitialPending) {
            activeInitialAttachCompletedRef.current = true;
          }
          setHistoryGapNotice(true);
          setStreamFromOffset(gapPlan.nextOffset);
          setStreamMode(gapPlan.nextMode);
        }
      } else {
        setStreamFromOffset(appliedOffsetRef.current);
        setStreamMode(
          resolveRecoverySubscribeMode(
            activeInitialAttachRequestedRef.current &&
              !activeInitialAttachCompletedRef.current,
            isReconstructingRef.current,
          ),
        );
      }

      bumpSubNonce();
      return true;
    },
    [bumpSubNonce],
  );

  const handleManualRetryResync = useCallback(() => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) {
      return;
    }
    resyncTrackerRef.current.reset(appliedOffsetRef.current);
    isResyncingRef.current = true;
    connectionStatusRef.current = "connected";
    setIsResyncing(true);
    setResyncExhausted(false);
    setStatusMessage(null);
    setConnectionStatus("connected");
    setStreamFromOffset(appliedOffsetRef.current);
    setStreamMode(
      resolveRecoverySubscribeMode(
        activeInitialAttachRequestedRef.current &&
          !activeInitialAttachCompletedRef.current,
        isReconstructingRef.current,
      ),
    );
    bumpSubNonce();
  }, [bumpSubNonce]);

  const reattachActiveSessionAfterReload = useCallback(
    async (sessionId: string, size: GridDimensions) => {
      const attempt = ++bootstrapAttemptRef.current;
      const cols = clampInt(size.cols, 10, 500);
      const rows = clampInt(size.rows, 4, 200);
      gridSizeRef.current = { cols, rows };
      setGridSize({ cols, rows });
      // BR1-H4: Preserve pending initial-attach handshake if the previous
      // renderer died before first REPLAY_END or while ack-initial was in flight.
      const preserveInitialPending =
        activeInitialAttachRequestedRef.current &&
        !activeInitialAttachCompletedRef.current;
      const nextMode: StreamSubscribeMode = preserveInitialPending
        ? "initial"
        : "reconstruct";

      try {
        const info = await getSession({ sessionId });
        if (
          attempt !== bootstrapAttemptRef.current ||
          activeSessionIdRef.current !== sessionId
        ) {
          return;
        }
        const startOffset = info.replayStartOffset ?? 0;

        appliedOffsetRef.current = startOffset;
        resyncTrackerRef.current.reset(startOffset);
        isReconstructingRef.current = true;
        activeInitialAttachRequestedRef.current = preserveInitialPending;
        activeInitialAttachCompletedRef.current = !preserveInitialPending;
        resetActiveStartupDelivery(sessionId, activeSessionGenRef.current);
        terminalRef.current?.setAllowAutoReplies(false);
        terminalRef.current?.resetDecoder();

        if (info.exists && info.alive) {
          terminalRef.current?.notifyConnected(info.shell ?? "shell");
          const serverSize: SessionGridSize | null =
            info.cols !== null && info.rows !== null
              ? { sessionId, cols: info.cols, rows: info.rows }
              : null;
          resetResizeSync(serverSize);
          if (info.cols !== cols || info.rows !== rows) {
            desiredSizeRef.current = { sessionId, cols, rows };
          }
        }

        setStreamFromOffset(startOffset);
        setStreamMode(nextMode);
        activeStatusRetryCountRef.current = 0;
        bumpSubNonce();
        bumpStatusSubNonce();
        setSuspendingForReload(false);
      } catch {
        if (
          attempt !== bootstrapAttemptRef.current ||
          activeSessionIdRef.current !== sessionId
        ) {
          return;
        }
        appliedOffsetRef.current = 0;
        resyncTrackerRef.current.reset(0);
        isReconstructingRef.current = true;
        activeInitialAttachRequestedRef.current = preserveInitialPending;
        activeInitialAttachCompletedRef.current = !preserveInitialPending;
        resetActiveStartupDelivery(sessionId, activeSessionGenRef.current);
        terminalRef.current?.setAllowAutoReplies(false);
        terminalRef.current?.resetDecoder();
        setStreamFromOffset(0);
        setStreamMode(nextMode);
        activeStatusRetryCountRef.current = 0;
        bumpSubNonce();
        bumpStatusSubNonce();
        setSuspendingForReload(false);
      }
    },
    [
      bumpStatusSubNonce,
      bumpSubNonce,
      flushDesiredResize,
      getSession,
      resetActiveStartupDelivery,
      resetResizeSync,
    ],
  );

  /**
   * R2-M4 & R2-M5: Single serialized launch drainer checking both the client
   * FIFO queue and the daemon server claim queue in order. Tracks bounded
   * per-launch failure backoff (`[250, 500, 1000]` ms, max 3 attempts per panel),
   * skips backed-off/exhausted launches cleanly to reach the NEXT distinct
   * eligible launch (including client -> server fallthrough), caps claims per
   * pass (`MAX_DRAIN_CLAIMS_PER_PASS`), and avoids self-wake loops on release.
   */
  const drainPendingLaunchesOnce = useCallback(
    async (opts?: {
      readonly outerBootstrapAttempt?: number;
      readonly preferredRequestId?: string;
      readonly cleanupFreshOrphans?: boolean;
      readonly allowReplaceBusy?: boolean;
    }): Promise<boolean> => {
      if (unmountedRef.current) {
        return false;
      }
      const isBootstrap = opts?.outerBootstrapAttempt !== undefined;
      const allowReplaceBusy = opts?.allowReplaceBusy === true;
      if (!isBootstrap && !allowReplaceBusy && isPanelBusy()) {
        return false;
      }
      const checkAttemptValid = (): boolean =>
        !unmountedRef.current &&
        (isBootstrap
          ? opts?.outerBootstrapAttempt === bootstrapAttemptRef.current
          : allowReplaceBusy || !isPanelBusy());

      let orphansCleaned = !opts?.cleanupFreshOrphans;
      const runFreshOrphanCleanupOnce = async (
        excludeSessionIds: string[],
      ): Promise<boolean> => {
        if (orphansCleaned) {
          return checkAttemptValid();
        }
        orphansCleaned = true;
        freshTabCleanedRef.current = true;
        const protectedIds = getProtectedSessionIdsForWorkspace(
          workspaceId,
          tabInstanceId,
        );
        const mergedExclude = [
          ...new Set([
            ...excludeSessionIds,
            ...panelSessionsRef.current.map((s) => s.sessionId),
            ...protectedIds,
          ]),
        ];
        await cleanupDetachedSessions({
          workspaceId,
          ownerPanelId: panelId,
          excludeSessionIds: mergedExclude,
        }).catch(() => undefined);
        return checkAttemptValid();
      };

      let totalClaims = 0;
      const transientRetry = { earliestAt: null as number | null };
      const recordTransientRetry = (state: LaunchAttemptState) => {
        if (state.attempts < MAX_LAUNCH_ATTACH_ATTEMPTS) {
          if (
            transientRetry.earliestAt === null ||
            state.nextRetryAt < transientRetry.earliestAt
          ) {
            transientRetry.earliestAt = state.nextRetryAt;
          }
        }
      };

      const attemptedClientIds = new Set<string>();
      const attemptedServerIds = new Set<string>();
      const excludedClientIds = new Set<string>();
      const nowAtStart = Date.now();
      for (const state of launchAttemptCountsRef.current.values()) {
        if (
          state.source === "client" &&
          (state.attempts >= MAX_LAUNCH_ATTACH_ATTEMPTS ||
            state.nextRetryAt > nowAtStart)
        ) {
          excludedClientIds.add(state.requestId);
          if (
            !allowReplaceBusy &&
            state.transient &&
            state.attempts < MAX_LAUNCH_ATTACH_ATTEMPTS &&
            state.nextRetryAt > nowAtStart
          ) {
            recordTransientRetry(state);
          }
        }
      }

      // 1. Drain client-bridge FIFO queue first (when allowReplaceBusy is true,
      // drain queued takeover requestIds in FIFO order so concurrent Command
      // Center profile launches NEVER overwrite each other!).
      const queuedTakeoverIds: string[] = [];
      const seenQueuedTakeovers = new Set<string>();
      const pushQueuedTakeover = (id: string | undefined) => {
        if (id && !seenQueuedTakeovers.has(id)) {
          seenQueuedTakeovers.add(id);
          queuedTakeoverIds.push(id);
        }
      };
      if (allowReplaceBusy) {
        for (const entry of pruneExpiredPendingTakeovers()) {
          pushQueuedTakeover(entry.requestId);
        }
        pushQueuedTakeover(opts?.preferredRequestId);
        for (const targetedId of getTakeoverRequestIdsForPanel(
          workspaceId,
          panelId,
        )) {
          pushQueuedTakeover(targetedId);
        }
      }

      let clientTakeoverCursor = 0;
      while (
        (!allowReplaceBusy || clientTakeoverCursor < queuedTakeoverIds.length) &&
        totalClaims < MAX_DRAIN_CLAIMS_PER_PASS
      ) {
        if (!checkAttemptValid()) {
          return false;
        }
        const targetClientReqId = allowReplaceBusy
          ? queuedTakeoverIds[clientTakeoverCursor++]
          : undefined;
        const claimedClient = claimPendingClientLaunch(
          workspaceId,
          targetClientReqId,
          excludedClientIds,
          panelId,
        );
        if (!claimedClient) {
          if (allowReplaceBusy) {
            continue;
          }
          break;
        }
        totalClaims += 1;
        const clientLease: LaunchLeaseDescriptor = {
          requestId: claimedClient.launch.id,
          claimId: claimedClient.claimId,
          sessionId: claimedClient.launch.sessionId,
          source: "client",
        };
        if (
          attemptedClientIds.has(claimedClient.launch.id) ||
          isLaunchIneligible(
            "client",
            claimedClient.launch.id,
            claimedClient.launch.sessionId,
            Date.now(),
          )
        ) {
          excludedClientIds.add(claimedClient.launch.id);
          settleLaunchLease(clientLease, "release");
          continue;
        }
        attemptedClientIds.add(claimedClient.launch.id);
        excludedClientIds.add(claimedClient.launch.id);

        const stillValidAfterCleanup = await runFreshOrphanCleanupOnce([
          claimedClient.launch.sessionId,
        ]);
        if (!stillValidAfterCleanup) {
          settleLaunchLease(clientLease, "release");
          return false;
        }

        const attachOutcome = await attachExistingSession(
          claimedClient.launch.sessionId,
          {
            mode: "initial",
            titleHint: claimedClient.launch.title,
            outerBootstrapAttempt: opts?.outerBootstrapAttempt,
            launchLease: clientLease,
            preservePreviousSession: allowReplaceBusy,
            onAttachFailure: (reason) => {
              const isTransient =
                reason === "rpc_error" || reason === "confirm_transport_error";
              const failureState = recordLaunchAttachFailure(
                "client",
                clientLease.requestId,
                clientLease.sessionId,
                isTransient,
              );
              if (isTransient) {
                recordTransientRetry(failureState);
              }
              if (
                reason === "missing_or_dead" ||
                reason === "confirm_rejected" ||
                failureState.attempts >= MAX_LAUNCH_ATTACH_ATTEMPTS
              ) {
                removePendingTakeover(clientLease.requestId);
              }
            },
          },
        );
        if (attachOutcome === "attached") {
          removePendingTakeover(clientLease.requestId);
          clearLaunchRetryTimer();
          // R5-M1: If more concurrent takeovers remain queued, drain next FIFO entry!
          const nextQueued = getActivePendingTakeover();
          if (nextQueued && !unmountedRef.current) {
            scheduleLaunchDrainRef.current(
              nextQueued.requestId,
              nextQueued.allowReplaceBusy,
            );
          }
          return true;
        }
        if (!checkAttemptValid()) {
          return false;
        }
      }

      // 2 (R3-M8 / R5-M1): Drain daemon server claim queue (including fallthrough
      // from failed client claim). Preserve queued FIFO takeover requestIds across
      // transient RPC errors; drop only on definitive server miss or max retries.
      const targetedRequestQueue: string[] = [];
      const seenTargeted = new Set<string>();
      const pushTargeted = (id: string | undefined) => {
        if (id && !seenTargeted.has(id)) {
          seenTargeted.add(id);
          targetedRequestQueue.push(id);
        }
      };
      if (allowReplaceBusy) {
        for (const entry of pruneExpiredPendingTakeovers()) {
          pushTargeted(entry.requestId);
        }
      }
      pushTargeted(opts?.preferredRequestId);
      const targetedSourceIds = allowReplaceBusy
        ? getTakeoverRequestIdsForPanel(workspaceId, panelId)
        : getTargetedRequestIdsForPanel(workspaceId, panelId);
      for (const targetedId of targetedSourceIds) {
        pushTargeted(targetedId);
      }

      let leasedWaitIdx = 0;
      let sawTransientClaimError = false;
      const deferredServerReleases: LaunchLeaseDescriptor[] = [];
      try {
        while (totalClaims < MAX_DRAIN_CLAIMS_PER_PASS) {
          if (!checkAttemptValid()) {
            return false;
          }
          const reqId = targetedRequestQueue.shift();
          if (allowReplaceBusy && !reqId) {
            break;
          }
          const excludeIdsForOtherPanels = !reqId
            ? getRequestIdsTargetedToOtherPanels(workspaceId, panelId).slice(
                0,
                64,
              )
            : [];
          const claimPayload = reqId
            ? { workspaceId, requestId: reqId }
            : excludeIdsForOtherPanels.length > 0
              ? { workspaceId, excludeRequestIds: excludeIdsForOtherPanels }
              : { workspaceId };
          let claimedServer: Awaited<ReturnType<typeof claimLaunchRequest>> | null =
            null;
          let claimThrew = false;
          try {
            claimedServer = await claimLaunchRequest(claimPayload);
          } catch {
            claimThrew = true;
          }
          if (!checkAttemptValid()) {
            if (claimedServer?.launch && claimedServer.claimId) {
              deferredServerReleases.push({
                requestId: claimedServer.launch.requestId,
                claimId: claimedServer.claimId,
                sessionId: claimedServer.launch.sessionId,
                source: "server",
              });
            }
            return false;
          }
          if (claimThrew) {
            // R5-M1: Transient claim RPC failure MUST retain the queued takeover
            // requestId and schedule a retry instead of silently dropping it!
            sawTransientClaimError = true;
            if (reqId) {
              continue;
            }
            break;
          }
          if (!claimedServer?.launch) {
            if (reqId) {
              // Definitive server miss (not a transient error): remove from
              // queue ONLY when the workspace does not have an active leased claim.
              if (claimedServer?.hasActiveLeasedForWorkspace !== true) {
                removePendingTakeover(reqId);
              }
              continue;
            }
            if (
              isBootstrap &&
              claimedServer?.hasActiveLeasedForWorkspace === true &&
              leasedWaitIdx < LEASED_WAIT_BACKOFF_MS.length
            ) {
              const waitMs = LEASED_WAIT_BACKOFF_MS[leasedWaitIdx++];
              const stillValidAfterWait = await waitCancellable(
                waitMs,
                checkAttemptValid,
              );
              if (!stillValidAfterWait) {
                return false;
              }
              continue;
            }
            break;
          }
          const serverLaunch = claimedServer.launch;
          totalClaims += 1;
          const serverClaimId =
            claimedServer.claimId ?? serverLaunch.requestId;
          const serverLease: LaunchLeaseDescriptor = {
            requestId: serverLaunch.requestId,
            claimId: serverClaimId,
            sessionId: serverLaunch.sessionId,
            source: "server",
          };
          if (attemptedServerIds.has(serverLaunch.requestId)) {
            deferredServerReleases.push(serverLease);
            break;
          }
          attemptedServerIds.add(serverLaunch.requestId);
          const routedPanelId = getLaunchTargetPanel(serverLaunch.requestId);
          if (routedPanelId !== undefined && routedPanelId !== panelId) {
            deferredServerReleases.push(serverLease);
            continue;
          }
          const nowForEligibility = Date.now();
          if (
            isLaunchIneligible(
              "server",
              serverLaunch.requestId,
              serverLaunch.sessionId,
              nowForEligibility,
            )
          ) {
            // Re-arm transient backoff timer if a retry fired slightly early (e.g.
            // 1-2ms OS/Node setTimeout timer drift) or a concurrent wake arrived
            // before `nextRetryAt`, so targeted takeovers can never strand!
            const backedOffState = launchAttemptCountsRef.current.get(
              getLaunchAttemptKey(
                "server",
                serverLaunch.requestId,
                serverLaunch.sessionId,
              ),
            );
            if (
              backedOffState?.transient &&
              backedOffState.attempts < MAX_LAUNCH_ATTACH_ATTEMPTS &&
              backedOffState.nextRetryAt > nowForEligibility
            ) {
              recordTransientRetry(backedOffState);
            }
            deferredServerReleases.push(serverLease);
            continue;
          }

          const stillValidAfterCleanup = await runFreshOrphanCleanupOnce([
            serverLaunch.sessionId,
          ]);
          if (!stillValidAfterCleanup) {
            deferredServerReleases.push(serverLease);
            return false;
          }

          const leaseAckState = { attempted: false };
          const attachOutcome = await attachExistingSession(
            serverLaunch.sessionId,
            {
              mode: "initial",
              titleHint: serverLaunch.title,
              outerBootstrapAttempt: opts?.outerBootstrapAttempt,
              launchLease: serverLease,
              deferLeaseRelease: true,
              preservePreviousSession: allowReplaceBusy,
              onLeaseAckAttempted: () => {
                leaseAckState.attempted = true;
              },
              onAttachFailure: (reason) => {
                const isTransient =
                  reason === "rpc_error" ||
                  reason === "confirm_transport_error";
                const failureState = recordLaunchAttachFailure(
                  "server",
                  serverLease.requestId,
                  serverLease.sessionId,
                  isTransient,
                );
                if (isTransient) {
                  recordTransientRetry(failureState);
                }
                if (
                  reason === "missing_or_dead" ||
                  reason === "confirm_rejected" ||
                  failureState.attempts >= MAX_LAUNCH_ATTACH_ATTEMPTS
                ) {
                  removePendingTakeover(serverLease.requestId);
                }
              },
            },
          );
          if (attachOutcome === "attached") {
            removePendingTakeover(serverLease.requestId);
            clearLaunchRetryTimer();
            const nextQueued = getActivePendingTakeover();
            if (nextQueued && !unmountedRef.current) {
              scheduleLaunchDrainRef.current(
                nextQueued.requestId,
                nextQueued.allowReplaceBusy,
              );
            }
            return true;
          }
          if (!leaseAckState.attempted) {
            deferredServerReleases.push(serverLease);
          }
          if (!checkAttemptValid()) {
            return false;
          }
        }
      } finally {
        for (const lease of deferredServerReleases) {
          settleLaunchLease(lease, "release");
        }
      }

      if (transientRetry.earliestAt !== null && checkAttemptValid()) {
        scheduleLaunchRetryTimer(
          Math.max(10, transientRetry.earliestAt - Date.now() + 5),
        );
      } else if (
        sawTransientClaimError &&
        getActivePendingTakeover() !== null &&
        checkAttemptValid()
      ) {
        scheduleLaunchRetryTimer(LAUNCH_RETRY_BACKOFF_MS[0]!);
      }

      if (!orphansCleaned) {
        await runFreshOrphanCleanupOnce([]);
      }
      return false;
    },
    [
      attachExistingSession,
      claimLaunchRequest,
      cleanupDetachedSessions,
      clearLaunchRetryTimer,
      getActivePendingTakeover,
      isLaunchIneligible,
      isPanelBusy,
      panelId,
      pruneExpiredPendingTakeovers,
      recordLaunchAttachFailure,
      removePendingTakeover,
      scheduleLaunchRetryTimer,
      settleLaunchLease,
      tabInstanceId,
      waitCancellable,
      workspaceId,
    ],
  );

  const scheduleLaunchDrain = useCallback(
    (preferredRequestId?: string, allowReplaceBusy: boolean = false) => {
      if (unmountedRef.current) {
        return;
      }
      if (preferredRequestId) {
        launchDrainHintRequestIdRef.current = preferredRequestId;
      }
      if (allowReplaceBusy) {
        launchDrainAllowReplaceBusyRef.current = true;
        // R4-M1 / R5-M1: Enqueue into bounded FIFO queue (deduped by requestId)
        // so concurrent Command Center launches NEVER overwrite each other!
        if (preferredRequestId) {
          enqueuePendingTakeover(preferredRequestId, "server", true);
        }
      }
      if (bootstrapInFlightRef.current || launchDrainInFlightRef.current) {
        launchDrainQueuedRef.current = true;
        return;
      }
      launchDrainInFlightRef.current = true;
      void (async () => {
        let passes = 0;
        try {
          do {
            launchDrainQueuedRef.current = false;
            passes += 1;
            const queuedHead = getActivePendingTakeover();
            const hint =
              launchDrainHintRequestIdRef.current ?? queuedHead?.requestId;
            const replaceBusy =
              launchDrainAllowReplaceBusyRef.current ||
              Boolean(queuedHead?.allowReplaceBusy);
            launchDrainHintRequestIdRef.current = undefined;
            launchDrainAllowReplaceBusyRef.current = false;
            await drainPendingLaunchesOnce(
              hint || replaceBusy
                ? {
                    ...(hint ? { preferredRequestId: hint } : {}),
                    ...(replaceBusy ? { allowReplaceBusy: true } : {}),
                  }
                : undefined,
            );
          } while (
            !unmountedRef.current &&
            launchDrainQueuedRef.current &&
            passes < MAX_CONSECUTIVE_DRAIN_PASSES
          );
          if (
            !unmountedRef.current &&
            launchDrainQueuedRef.current &&
            passes >= MAX_CONSECUTIVE_DRAIN_PASSES
          ) {
            launchDrainQueuedRef.current = false;
            scheduleLaunchRetryTimer(50);
          }
        } finally {
          launchDrainInFlightRef.current = false;
        }
      })();
    },
    [
      drainPendingLaunchesOnce,
      enqueuePendingTakeover,
      getActivePendingTakeover,
      scheduleLaunchRetryTimer,
    ],
  );
  scheduleLaunchDrainRef.current = scheduleLaunchDrain;

  const applyPendingLaunchError = useCallback(
    (err: GhosttyPendingLaunchError) => {
      clearPanelSlotReservationForPanel(workspaceId, panelId);
      tryClearEvictedProtectionIfReady();
      activeSessionIdRef.current = null;
      resetResizeSync(null);
      resetActiveStartupDelivery(null, 0);
      connectionStatusRef.current = "error";
      exitCodeRef.current = null;
      const formattedMessage = err.profileName
        ? t("status.profileLaunchFailed", {
            name: err.profileName,
            message: err.message,
          })
        : err.message;
      setActiveSessionId(null);
      setSuspendingForReload(false);
      setConnectionStatus("error");
      setExitCode(null);
      setStatusMessage(formattedMessage);
      setRetryProfileTarget(
        err.profileId
          ? { profileId: err.profileId, profileName: err.profileName }
          : null,
      );
      terminalRef.current?.notifyError(formattedMessage);
    },
    [
      panelId,
      resetActiveStartupDelivery,
      resetResizeSync,
      t,
      tryClearEvictedProtectionIfReady,
      workspaceId,
    ],
  );

  const bootstrapSession = useCallback(
    async (initialSize: GridDimensions) => {
      const attempt = ++bootstrapAttemptRef.current;
      bootstrapInFlightRef.current = true;
      const cols = clampInt(initialSize.cols, 10, 500);
      const rows = clampInt(initialSize.rows, 4, 200);
      gridSizeRef.current = { cols, rows };
      setGridSize({ cols, rows });
      connectionStatusRef.current = "connecting";
      exitCodeRef.current = null;
      setConnectionStatus("connecting");
      setExitCode(null);
      setStatusMessage(null);
      setRetryProfileTarget(null);
      setHistoryGapNotice(false);
      setResyncExhausted(false);
      isResyncingRef.current = false;
      setIsResyncing(false);

      try {
        // 0 (R3-M7): If a Command Center profile launch targeting THIS panel
        // failed before opening, surface the exact inline error + Retry Profile
        // action instead of silently spawning a default shell!
        const pendingError = consumePendingLaunchError(workspaceId, panelId);
        if (pendingError) {
          applyPendingLaunchError(pendingError);
          return;
        }

        // Capture any persisted multi-session IDs before Step 0.5 takeover or
        // Step 1 restore mutates tabState, so concurrent background sessions
        // survive workspace switches and Paseo LRU remounts.
        const persistedSavedIds: string[] = [];
        const seenSavedIds = new Set<string>();
        for (const rawId of tabStateRef.current.sessionIds ?? []) {
          const trimmed = typeof rawId === "string" ? rawId.trim() : "";
          if (trimmed && !seenSavedIds.has(trimmed)) {
            seenSavedIds.add(trimmed);
            persistedSavedIds.push(trimmed);
          }
        }
        if (
          tabStateRef.current.sessionId &&
          !seenSavedIds.has(tabStateRef.current.sessionId)
        ) {
          seenSavedIds.add(tabStateRef.current.sessionId);
          persistedSavedIds.unshift(tabStateRef.current.sessionId);
        }

        // 0.5 (Issue 1): If this panel just remounted (e.g. after LRU eviction)
        // specifically to handle a user-initiated Paseo Terminal takeover launch
        // routed to `(workspaceId, panelId)`, claim that takeover launch FIRST!
        const takeoverRequestIds = getTakeoverRequestIdsForPanel(
          workspaceId,
          panelId,
        );
        if (takeoverRequestIds.length > 0) {
          for (const reqId of takeoverRequestIds) {
            enqueuePendingTakeover(reqId, "server", true);
          }
          const attachedTakeover = await drainPendingLaunchesOnce({
            outerBootstrapAttempt: attempt,
            preferredRequestId: takeoverRequestIds[0],
            allowReplaceBusy: true,
          });
          if (attachedTakeover || attempt !== bootstrapAttemptRef.current) {
            if (
              attachedTakeover &&
              persistedSavedIds.length > 0 &&
              (!hydratedBackgroundSessionsRef.current ||
                unresolvedSavedSessionIdsRef.current.size > 0)
            ) {
              void hydrateBackgroundPanelSessions(
                activeSessionIdRef.current,
                persistedSavedIds,
              );
            }
            return;
          }
        }

        // 1. If this Paseo tab already owns a persisted sessionId (or surviving
        // background sessionIds from multi-session mode), restore its own live
        // session FIRST so it never steals a pending launch for another tab.
        const restoreCandidates: string[] = [];
        if (tabStateRef.current.sessionId) {
          restoreCandidates.push(tabStateRef.current.sessionId);
        }
        for (const candidateId of persistedSavedIds) {
          if (!restoreCandidates.includes(candidateId)) {
            restoreCandidates.push(candidateId);
          }
        }
        let sawRestoreTransportError = false;
        let lastRestoreErrorMessage: string | null = null;
        for (const savedSessionId of restoreCandidates) {
          try {
            const existing = await getSession({ sessionId: savedSessionId });
            if (attempt !== bootstrapAttemptRef.current) {
              return;
            }
            // R7-M1: Remove savedSessionId from unresolvedSavedSessionIdsRef
            // ONLY once getSessionRpc returns an authoritative answer!
            markSavedSessionResolved(savedSessionId);
            if (existing.exists && existing.alive) {
              clearRestoreRetryTimer();
              restoreRetryCountRef.current = 0;
              const needsInitialAttach =
                existing.initialAttachCompleted === false;
              const restoreMode: StreamSubscribeMode = needsInitialAttach
                ? "initial"
                : "reconstruct";
              // R2-L1: Always start from daemon's reported replayStartOffset
              // even on initial attach so wrapped rings never trigger ERR_OFFSET_GAP.
              const startOffset = existing.replayStartOffset ?? 0;
              const nextGen = ++nextSessionGenRef.current;
              const resolvedShell = existing.shell
                ? basenameFromPath(existing.shell)
                : "";
              const nextSessions = upsertPanelSession({
                sessionId: savedSessionId,
                title: existing.title ?? null,
                shell: resolvedShell,
                alive: true,
              });
              const nextSessionIds = computePersistedSessionIds(
                nextSessions,
                savedSessionId,
              );

              clearPanelSlotReservationForPanel(workspaceId, panelId);
              releasePendingLaunchLease();
              clearInlineNotice();
              activeSessionIdRef.current = savedSessionId;
              activeSessionGenRef.current = nextGen;
              appliedOffsetRef.current = startOffset;
              resyncTrackerRef.current.reset(startOffset);
              isReconstructingRef.current = true;
              activeInitialAttachRequestedRef.current = needsInitialAttach;
              activeInitialAttachCompletedRef.current = !needsInitialAttach;
              resetActiveStartupDelivery(savedSessionId, nextGen);
              connectionStatusRef.current = "connected";
              terminalRef.current?.setAllowAutoReplies(false);
              terminalRef.current?.resetDecoder();

              const serverSize: SessionGridSize | null =
                existing.cols !== null && existing.rows !== null
                  ? {
                      sessionId: savedSessionId,
                      cols: existing.cols,
                      rows: existing.rows,
                    }
                  : null;
              resetResizeSync(serverSize);

              setActiveSessionGen(nextGen);
              setStreamFromOffset(startOffset);
              setStreamMode(restoreMode);
              activeStatusRetryCountRef.current = 0;
              bumpSubNonce();
              bumpStatusSubNonce();
              setActiveSessionId(savedSessionId);
              setSuspendingForReload(false);
              setConnectionStatus("connected");
              setShellLabel(resolvedShell);
              setCwdLabel(existing.cwd ?? "");
              setPtyBackend(existing.backend);
              setSessionTitle(existing.title ?? null);
              tab.setModified(false);
              if (
                !tabStateRef.current.initialized ||
                tabStateRef.current.sessionId !== savedSessionId ||
                !tabStateRef.current.tabId
              ) {
                setTabState({
                  ...tabStateRef.current,
                  sessionId: savedSessionId,
                  sessionIds: nextSessionIds,
                  title: existing.title ?? null,
                  initialized: true,
                });
              }
              if (
                persistedSavedIds.length > 1 &&
                !hydratedBackgroundSessionsRef.current
              ) {
                void hydrateBackgroundPanelSessions(
                  savedSessionId,
                  persistedSavedIds,
                );
              } else {
                hydratedBackgroundSessionsRef.current = true;
                pendingSavedSessionIdsRef.current = [];
                tryClearEvictedProtectionIfReady();
              }
              terminalRef.current?.notifyConnected(existing.shell ?? "shell");

              if (existing.cols !== cols || existing.rows !== rows) {
                desiredSizeRef.current = {
                  sessionId: savedSessionId,
                  cols,
                  rows,
                };
              }
              return;
            }
          } catch (err) {
            if (attempt !== bootstrapAttemptRef.current) {
              return;
            }
            sawRestoreTransportError = true;
            lastRestoreErrorMessage =
              err instanceof Error ? err.message : String(err);
          }
        }

        // R6-H2: If persisted saved sessions existed and restore encountered a
        // transport/RPC error (NOT authoritative daemon exists===false / alive===false
        // for all candidates), preserve saved IDs, DO NOT spawn a fresh shell,
        // surface reconnect state, and schedule bounded automatic restore retry!
        if (restoreCandidates.length > 0 && sawRestoreTransportError) {
          if (!tabStateRef.current.tabId) {
            setTabState({
              ...tabStateRef.current,
              tabId: tabInstanceId,
            });
          }
          const retryMsg =
            lastRestoreErrorMessage ??
            "Temporary connection error while restoring session — retrying…";
          connectionStatusRef.current = "connecting";
          setConnectionStatus("connecting");
          setStatusMessage(retryMsg);
          showInlineNotice(retryMsg, "warning");
          if (!unmountedRef.current) {
            clearRestoreRetryTimer();
            const delayMs =
              RESTORE_RETRY_BACKOFF_MS[
                Math.min(
                  restoreRetryCountRef.current,
                  RESTORE_RETRY_BACKOFF_MS.length - 1,
                )
              ];
            restoreRetryCountRef.current += 1;
            restoreRetryTimerRef.current = setTimeout(() => {
              restoreRetryTimerRef.current = null;
              if (
                !unmountedRef.current &&
                activeSessionIdRef.current === null &&
                !bootstrapInFlightRef.current
              ) {
                void bootstrapSessionRef.current(gridSizeRef.current);
              }
            }, delayMs);
          }
          return;
        }

        // All persisted saved sessions were authoritatively dead/absent — hydration complete.
        clearRestoreRetryTimer();
        restoreRetryCountRef.current = 0;
        hydratedBackgroundSessionsRef.current = true;
        pendingSavedSessionIdsRef.current = [];
        clearAllUnresolvedSavedSessions();
        tryClearEvictedProtectionIfReady();

        // R3-H1 / R5-H2: Only trigger panel-scoped detached-session cleanup when
        // THIS panel was opened via a plugin reveal marker (`markRevealOpen`) on
        // a fresh uninitialized tab — never clearing another tab's eviction record.
        const revealedByPlugin = consumeRevealOpen(
          workspaceId,
          panelId,
          Date.now(),
          tabInstanceId,
        );
        const isFreshTabAfterClose =
          revealedByPlugin &&
          !freshTabCleanedRef.current &&
          !tabStateRef.current.initialized &&
          tabStateRef.current.sessionId === null;

        // 2 (R2-M4, R2-M5, Bug #230): Drain client & server launch queues
        // cleanly for this panel (falling through from failed client claim ->
        // server queue) and clean up panel-owned detached orphans on fresh-tab reopen.
        const attachedFromLaunch = await drainPendingLaunchesOnce({
          outerBootstrapAttempt: attempt,
          cleanupFreshOrphans: isFreshTabAfterClose,
        });
        if (attachedFromLaunch || attempt !== bootstrapAttemptRef.current) {
          return;
        }

        const created = await createSession({
          workspaceId,
          cols,
          rows,
          ownerPanelId: panelId,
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

        clearPanelSlotReservationForPanel(workspaceId, panelId);
        tryClearEvictedProtectionIfReady();
        const nextGen = ++nextSessionGenRef.current;
        activeSessionIdRef.current = created.sessionId;
        activeSessionGenRef.current = nextGen;
        resetResizeSync({
          sessionId: created.sessionId,
          cols,
          rows,
        });
        appliedOffsetRef.current = created.streamOffset;
        resyncTrackerRef.current.reset(created.streamOffset);
        isReconstructingRef.current = true;
        activeInitialAttachRequestedRef.current = true;
        activeInitialAttachCompletedRef.current = false;
        resetActiveStartupDelivery(created.sessionId, nextGen);
        connectionStatusRef.current = "connected";
        terminalRef.current?.setAllowAutoReplies(false);
        terminalRef.current?.resetDecoder();

        setActiveSessionGen(nextGen);
        setStreamFromOffset(created.streamOffset);
        // R5-M1 + R6-M2: First attach of a newly created PTY uses mode="initial"
        // so the primary viewer answers startup terminal queries without stalling.
        setStreamMode("initial");
        activeStatusRetryCountRef.current = 0;
        bumpSubNonce();
        bumpStatusSubNonce();
        const createdShell = basenameFromPath(created.shell);
        const createdSessions = upsertPanelSession({
          sessionId: created.sessionId,
          title: created.title ?? null,
          shell: createdShell,
          alive: true,
        });
        const createdSessionIds = computePersistedSessionIds(
          createdSessions,
          created.sessionId,
        );
        setActiveSessionId(created.sessionId);
        setSuspendingForReload(false);
        setConnectionStatus("connected");
        setShellLabel(createdShell);
        setCwdLabel(created.cwd);
        setPtyBackend(created.backend);
        setSessionTitle(created.title ?? null);
        tab.setModified(false);
        setTabState({
          ...tabStateRef.current,
          sessionId: created.sessionId,
          sessionIds: createdSessionIds,
          title: created.title ?? null,
          initialized: true,
        });
        terminalRef.current?.notifyConnected(created.shell);
        terminalRef.current?.focus();
      } catch (err) {
        if (attempt !== bootstrapAttemptRef.current) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        activeSessionIdRef.current = null;
        resetResizeSync(null);
        resetActiveStartupDelivery(null, 0);
        connectionStatusRef.current = "error";
        setActiveSessionId(null);
        setSuspendingForReload(false);
        setConnectionStatus("error");
        setStatusMessage(message);
        terminalRef.current?.notifyError(message);
      } finally {
        if (attempt === bootstrapAttemptRef.current) {
          bootstrapInFlightRef.current = false;
          clearPanelSlotReservationForPanel(workspaceId, panelId);
          if (
            launchDrainQueuedRef.current &&
            !unmountedRef.current &&
            (launchDrainAllowReplaceBusyRef.current || !isPanelBusy())
          ) {
            const queuedHint = launchDrainHintRequestIdRef.current;
            const queuedReplaceBusy = launchDrainAllowReplaceBusyRef.current;
            launchDrainHintRequestIdRef.current = undefined;
            launchDrainAllowReplaceBusyRef.current = false;
            scheduleLaunchDrain(queuedHint, queuedReplaceBusy);
          } else {
            launchDrainQueuedRef.current = false;
            launchDrainHintRequestIdRef.current = undefined;
            launchDrainAllowReplaceBusyRef.current = false;
          }
        }
      }
    },
    [
      applyPendingLaunchError,
      bumpStatusSubNonce,
      bumpSubNonce,
      clearAllUnresolvedSavedSessions,
      clearInlineNotice,
      clearRestoreRetryTimer,
      closeSession,
      computePersistedSessionIds,
      createSession,
      drainPendingLaunchesOnce,
      enqueuePendingTakeover,
      flushDesiredResize,
      getSession,
      hydrateBackgroundPanelSessions,
      isPanelBusy,
      markSavedSessionResolved,
      panelId,
      releasePendingLaunchLease,
      resetActiveStartupDelivery,
      resetResizeSync,
      scheduleLaunchDrain,
      setTabState,
      showInlineNotice,
      tab,
      tabInstanceId,
      tryClearEvictedProtectionIfReady,
      upsertPanelSession,
      workspaceId,
    ],
  );
  const bootstrapSessionRef = useRef(bootstrapSession);
  bootstrapSessionRef.current = bootstrapSession;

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
    (data: string, meta?: TerminalInputMeta): boolean => {
      const sessionId = activeSessionIdRef.current;
      if (
        !sessionId ||
        !data ||
        connectionStatusRef.current === "exited" ||
        connectionStatusRef.current === "ended"
      ) {
        return false;
      }

      // R8-H1: Emulator-generated replies produced during initial startup use
      // deterministic canonical `replyId` keys with idempotent bounded retry
      // and gate `ackInitialAttachRpc` until every reply is accepted `{ ok: true }`.
      if (
        meta?.isEmulatorReply === true &&
        activeInitialAttachRequestedRef.current &&
        !activeInitialAttachCompletedRef.current &&
        isReconstructingRef.current
      ) {
        const sessionGen = activeSessionGenRef.current;
        const delivery = activeStartupDeliveryRef.current;
        if (
          delivery.sessionId !== sessionId ||
          delivery.sessionGen !== sessionGen
        ) {
          resetActiveStartupDelivery(sessionId, sessionGen);
        }
        const replyId = allocateStartupReplyId(delivery.kindCounts, data);
        const deliveryPromise = writeStartupReplyWithRetry(
          sessionId,
          data,
          replyId,
          () =>
            activeSessionIdRef.current === sessionId &&
            activeSessionGenRef.current === sessionGen,
        );
        delivery.pendingReplyPromises.push(deliveryPromise);
        return true;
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
    [
      reportInputFailure,
      resetActiveStartupDelivery,
      writeInput,
      writeStartupReplyWithRetry,
    ],
  );

  /**
   * Screenshot / Image / File Import (`#300`, `#316`, `R4-H3`, `R4-M4`, `R4-M6`, `R4-L3`):
   * - Enforces shared batch limits (`MAX_IMPORT_BATCH_FILES = 8`,
   *   `MAX_IMPORT_BATCH_BYTES = 96 MiB`) upfront before snapshotting/uploading.
   * - Session-bound (`R4-H3`): captures `(originSessionId, originSessionGen)` at
   *   start, re-verifies after EVERY `await` and right before `writeInput`, reads
   *   live `terminalRef.current?.isBracketedPasteEnabled()` right before delivery,
   *   and awaits `writeInput` response so files NEVER land in a replacement PTY!
   * - Local path fast-path (`R4-M4`): computes SHA-256 of first `<= 65536` bytes
   *   and passes `{ filePath, expectedSize, sampleSha256, sampleBytes }` to
   *   `verifyLocalFileRpc` so remote files sharing path+size fall through to
   *   real upload; URI-only drops without a `File` fast-path ONLY on local hosts!
   */
  const handleImportFiles = useCallback(
    async (payload: TerminalImportPayload) => {
      const originSessionId = activeSessionIdRef.current;
      const originSessionGen = activeSessionGenRef.current;
      const expectedEpochPrefix = `${originSessionId ?? "none"}:${originSessionGen}#`;
      // R5-H5: Verify synchronous gesture originSessionEpoch matches current session!
      if (
        payload.sessionEpoch !== undefined &&
        !payload.sessionEpoch.startsWith(expectedEpochPrefix)
      ) {
        if (!unmountedRef.current) {
          showInlineNotice(t("status.importSessionChanged"), "warning");
        }
        return;
      }
      const isOriginSessionActive = (): boolean =>
        !unmountedRef.current &&
        originSessionId !== null &&
        activeSessionIdRef.current === originSessionId &&
        activeSessionGenRef.current === originSessionGen &&
        connectionStatusRef.current !== "exited" &&
        connectionStatusRef.current !== "ended";

      if (!isOriginSessionActive() || !originSessionId) {
        return;
      }

      const totalCount =
        payload.files.length > 0
          ? payload.files.length
          : payload.uriPaths.length;
      if (totalCount === 0) {
        return;
      }

      // R4-M6 / R4-L3: Enforce shared batch limits before snapshotting/uploading!
      if (totalCount > MAX_IMPORT_BATCH_FILES) {
        showInlineNotice(
          t("status.importBatchTooMany", { max: MAX_IMPORT_BATCH_FILES }),
          "error",
        );
        return;
      }
      if (payload.files.length > 0) {
        const declaredTotalBytes = payload.files.reduce(
          (sum, f) =>
            sum + (Number.isFinite(f.size) && f.size > 0 ? Math.floor(f.size) : 0),
          0,
        );
        if (declaredTotalBytes > MAX_IMPORT_BATCH_BYTES) {
          showInlineNotice(
            t("status.importBatchTooLarge", {
              maxMb: Math.round(MAX_IMPORT_BATCH_BYTES / (1024 * 1024)),
            }),
            "error",
          );
          return;
        }
      }

      let ownerToken = "";
      let batchId = "";
      let activeUploadId: string | null = null;

      showInlineNotice(t("status.importingFiles", { count: totalCount }), "info");
      const resolvedPaths: string[] = [];
      let lastErrorMessage: string | null = null;
      let cumulativeBatchBytes = 0;

      const abortActiveUploadIfAny = () => {
        if (activeUploadId !== null) {
          const uploadIdToAbort = activeUploadId;
          activeUploadId = null;
          void abortAttachmentUpload({
            uploadId: uploadIdToAbort,
            ownerToken,
          }).catch(() => undefined);
        }
      };

      const abortIfSessionSwitched = (): boolean => {
        if (isOriginSessionActive()) {
          return false;
        }
        // R5-M6: Immediately abort any in-flight chunked upload on session switch / unmount!
        abortActiveUploadIfAny();
        if (!unmountedRef.current) {
          showInlineNotice(t("status.importSessionChanged"), "warning");
        }
        return true;
      };

      try {
        // R5-M5 / R5-M6 / R7-L3: Generate unpredictable 128-bit random tokens
        // inside try/catch so missing Web Crypto surfaces an inline error notice
        // cleanly instead of throwing an unhandled rejection!
        ownerToken = generateRandomUploadId("own");
        batchId = generateRandomUploadId("batch");
        if (payload.files.length > 0) {
          for (const file of payload.files) {
            if (abortIfSessionSwitched()) {
              return;
            }
            let prefetchedFullBytes: Uint8Array | null = null;
            if (file.localPath) {
              try {
                // R5-M7: Compute FULL-FILE SHA-256 (`fullSha256`) for
                // `verifyLocalFileRpc` instead of trusting a 64 KiB prefix!
                let fullSha256: string | null = null;
                let verifiedSize = file.size > 0 ? Math.floor(file.size) : 0;
                if (file.size <= MAX_ATTACHMENT_BYTES) {
                  try {
                    const readLen =
                      file.size > 0 ? file.size : MAX_ATTACHMENT_BYTES + 1;
                    const rawBytes = await file.readSlice(0, readLen);
                    if (abortIfSessionSwitched()) {
                      return;
                    }
                    if (
                      rawBytes.byteLength > 0 &&
                      rawBytes.byteLength <= MAX_ATTACHMENT_BYTES
                    ) {
                      prefetchedFullBytes = rawBytes;
                      verifiedSize = rawBytes.byteLength;
                      fullSha256 = await computeSha256Hex(rawBytes);
                      if (abortIfSessionSwitched()) {
                        return;
                      }
                    }
                  } catch {
                    if (abortIfSessionSwitched()) {
                      return;
                    }
                    prefetchedFullBytes = null;
                    fullSha256 = null;
                  }
                }
                // R6-M8: Always require cryptographic full-file SHA-256
                // (`fullSha256`) regardless of `host.id` — never trust host.id === "local"!
                if (fullSha256 !== null) {
                  const verified = await verifyLocalFile({
                    filePath: file.localPath,
                    ...(verifiedSize > 0 ? { expectedSize: verifiedSize } : {}),
                    fullSha256,
                  });
                  if (abortIfSessionSwitched()) {
                    return;
                  }
                  if (verified.exists && verified.normalizedPath) {
                    resolvedPaths.push(verified.normalizedPath);
                    continue;
                  }
                }
              } catch {
                if (abortIfSessionSwitched()) {
                  return;
                }
                // Fall back to chunked upload when daemon cannot access localPath directly.
              }
            }

            if (file.size > MAX_ATTACHMENT_BYTES) {
              lastErrorMessage = t("status.fileTooLarge", { name: file.name });
              continue;
            }

            try {
              const totalSize = file.size;
              if (prefetchedFullBytes !== null || totalSize <= 0) {
                const whole =
                  prefetchedFullBytes ??
                  (await file.readSlice(0, MAX_ATTACHMENT_BYTES + 1));
                if (abortIfSessionSwitched()) {
                  return;
                }
                if (whole.byteLength === 0) {
                  lastErrorMessage = t("status.importFailed", {
                    message: `${file.name} is empty`,
                  });
                  continue;
                }
                if (whole.byteLength > MAX_ATTACHMENT_BYTES) {
                  lastErrorMessage = t("status.fileTooLarge", {
                    name: file.name,
                  });
                  continue;
                }
                if (
                  cumulativeBatchBytes + whole.byteLength >
                  MAX_IMPORT_BATCH_BYTES
                ) {
                  lastErrorMessage = t("status.importBatchTooLarge", {
                    maxMb: Math.round(MAX_IMPORT_BATCH_BYTES / (1024 * 1024)),
                  });
                  break;
                }
                cumulativeBatchBytes += whole.byteLength;
                const uploadId = generateRandomUploadId("up");
                activeUploadId = uploadId;
                let uploadedPath: string | null = null;
                let offset = 0;
                while (offset < whole.byteLength) {
                  if (abortIfSessionSwitched()) {
                    return;
                  }
                  const end = Math.min(
                    whole.byteLength,
                    offset + ATTACHMENT_CHUNK_BYTES,
                  );
                  const chunk = whole.subarray(offset, end);
                  const isFinal = end >= whole.byteLength;
                  const frame = encodeAttachmentChunkFrame(
                    {
                      uploadId,
                      fileName: file.name,
                      mimeType: file.mimeType,
                      totalSize: whole.byteLength,
                      offset,
                      isFinal,
                      ownerToken,
                      batchId,
                    },
                    chunk,
                  );
                  const res = await uploadAttachmentChunk(frame);
                  if (abortIfSessionSwitched()) {
                    return;
                  }
                  if (!res.ok) {
                    abortActiveUploadIfAny();
                    throw new Error(res.error ?? "Upload rejected");
                  }
                  if (isFinal && res.completed && res.path) {
                    activeUploadId = null;
                    uploadedPath = res.path;
                  }
                  offset = end;
                }
                activeUploadId = null;
                if (uploadedPath) {
                  resolvedPaths.push(uploadedPath);
                }
                continue;
              }

              if (cumulativeBatchBytes + totalSize > MAX_IMPORT_BATCH_BYTES) {
                lastErrorMessage = t("status.importBatchTooLarge", {
                  maxMb: Math.round(MAX_IMPORT_BATCH_BYTES / (1024 * 1024)),
                });
                break;
              }
              cumulativeBatchBytes += totalSize;

              const uploadId = generateRandomUploadId("up");
              activeUploadId = uploadId;
              let uploadedPath: string | null = null;
              let offset = 0;
              while (offset < totalSize) {
                if (abortIfSessionSwitched()) {
                  return;
                }
                const length = Math.min(
                  ATTACHMENT_CHUNK_BYTES,
                  totalSize - offset,
                );
                const chunk = await file.readSlice(offset, length);
                if (abortIfSessionSwitched()) {
                  return;
                }
                if (chunk.byteLength === 0) {
                  abortActiveUploadIfAny();
                  throw new Error("Unexpected EOF reading attachment bytes");
                }
                const nextOffset = offset + chunk.byteLength;
                const isFinal = nextOffset >= totalSize;
                const frame = encodeAttachmentChunkFrame(
                  {
                    uploadId,
                    fileName: file.name,
                    mimeType: file.mimeType,
                    totalSize,
                    offset,
                    isFinal,
                    ownerToken,
                    batchId,
                  },
                  chunk,
                );
                const res = await uploadAttachmentChunk(frame);
                if (abortIfSessionSwitched()) {
                  return;
                }
                if (!res.ok) {
                  abortActiveUploadIfAny();
                  throw new Error(res.error ?? "Upload rejected");
                }
                if (isFinal && res.completed && res.path) {
                  activeUploadId = null;
                  uploadedPath = res.path;
                }
                offset = nextOffset;
              }
              activeUploadId = null;
              if (uploadedPath) {
                resolvedPaths.push(uploadedPath);
              }
            } catch (err) {
              abortActiveUploadIfAny();
              if (abortIfSessionSwitched()) {
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              lastErrorMessage = t("status.importFailed", { message });
            }
          }
        } else {
          // R6-M8: Never trust `host.id === "local"` to bypass file byte hashing;
          // URI-only drops without a `File` object cannot prove content identity!
          showInlineNotice(t("status.importRemoteUriUnsupported"), "error");
          return;
        }

        if (abortIfSessionSwitched()) {
          return;
        }

        if (resolvedPaths.length > 0) {
          // R4-H3: Read live bracketedPaste right before delivery (not stale
          // pre-await state!) and verify origin session one final time!
          const liveBracketedPaste =
            terminalRef.current?.isBracketedPasteEnabled() ??
            payload.bracketedPaste;
          const encoded = encodeImportedPathsForTerminal(
            resolvedPaths,
            liveBracketedPaste,
          );
          if (encoded) {
            if (abortIfSessionSwitched()) {
              return;
            }
            const writeRes = await writeInput({
              sessionId: originSessionId,
              data: encoded,
            });
            if (unmountedRef.current) {
              return;
            }
            if (!writeRes?.ok) {
              showInlineNotice(
                t("status.importFailed", {
                  message: writeRes?.error ?? "Terminal input write failed",
                }),
                "error",
              );
              return;
            }
            if (isOriginSessionActive()) {
              terminalRef.current?.focus();
            }
          }
        } else if (totalCount > 0 && !lastErrorMessage) {
          lastErrorMessage = t("status.importFailed", {
            message: "No file or image data could be imported",
          });
        }

        if (lastErrorMessage) {
          showInlineNotice(lastErrorMessage, "error");
        } else {
          clearInlineNotice();
        }
      } catch (err) {
        if (!unmountedRef.current) {
          const message = err instanceof Error ? err.message : String(err);
          showInlineNotice(t("status.importFailed", { message }), "error");
        }
      }
    },
    [
      abortAttachmentUpload,
      clearInlineNotice,
      showInlineNotice,
      t,
      uploadAttachmentChunk,
      verifyLocalFile,
      writeInput,
    ],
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
      desiredSizeRef.current = {
        sessionId,
        cols: nextCols,
        rows: nextRows,
      };
      flushDesiredResize(true);
    },
    [flushDesiredResize],
  );

  const tryCommitProvisionalHandoverRef = useRef<(handoverId: number) => void>(
    () => undefined,
  );

  /**
   * R8-H1: Waits for ALL tracked staging startup reply RPCs to resolve
   * `{ ok: true }`, then sends `ackInitialAttachRpc` with bounded retry, and
   * only unlocks handover confirmation once both succeed. Permanent failure
   * aborts the provisional handover cleanly without touching the active slot.
   */
  const finalizeStagingStartupAck = useCallback(
    (
      handoverId: number,
      sessionId: string,
      streamGeneration: number,
      appliedOffset: number,
    ) => {
      const target = provisionalTargetRef.current;
      if (!target || target.handoverId !== handoverId) {
        return;
      }
      if (target.startupAckInFlight || target.initialAckConfirmed) {
        return;
      }
      target.initialAckRequired = true;
      target.startupAckInFlight = true;

      const isStagingStillValid = () =>
        provisionalTargetRef.current?.handoverId === handoverId &&
        provisionalTargetRef.current?.sessionId === sessionId;

      void (async () => {
        const allRepliesOk = await waitForReplyPromises(
          target.pendingStartupReplyPromises,
        );
        if (!isStagingStillValid()) {
          return;
        }
        if (!allRepliesOk) {
          target.startupAckInFlight = false;
          target.startupFailed = true;
          abortProvisionalHandoverRef.current(
            handoverId,
            "Failed to deliver replacement session startup replies",
          );
          return;
        }

        const acked = await ackInitialAttachWithRetry(
          sessionId,
          streamGeneration,
          appliedOffset,
          isStagingStillValid,
        );
        if (!isStagingStillValid()) {
          return;
        }
        target.startupAckInFlight = false;
        if (!acked) {
          target.startupFailed = true;
          abortProvisionalHandoverRef.current(
            handoverId,
            "Failed to acknowledge replacement session startup",
          );
          return;
        }

        target.initialAckConfirmed = true;
        tryCommitProvisionalHandoverRef.current(handoverId);
      })();
    },
    [ackInitialAttachWithRetry, waitForReplyPromises],
  );

  /**
   * R6-M1 + R7-M1 + R8-H1: Drains all currently buffered staging frames
   * directly into the already-ready off-screen staging canvas, honoring initial
   * startup query replies (computeSuppressReplies), and kicks off the gated
   * startup-reply -> ackInitialAttachRpc pipeline strictly AFTER the ready
   * renderer has processed the boundary and queued startup replies.
   */
  const drainBufferedFramesToStagingCanvas = useCallback(
    (
      target: ProvisionalHandoverTarget,
      buffer: StagedHandoverBuffer,
      stagingHandle: GhosttyWebTerminalHandle,
    ) => {
      if (!target.canvasConnectedNotified) {
        target.canvasConnectedNotified = true;
        stagingHandle.resetDecoder();
        stagingHandle.notifyConnected(target.shell);
      }
      const drained = buffer.drain();
      for (const frame of drained.frames) {
        const frameReconstructing =
          target.reconstructing && !frame.isPostReplayEnd;
        const suppressReplies = computeSuppressReplies(
          frameReconstructing,
          frame.isPrimaryViewer,
          frame.isInitial,
        );
        stagingHandle.setAllowAutoReplies(!suppressReplies);
        stagingHandle.feedFrame(frame.bytes, {
          suppressReplies,
          isReplay: frame.isReplay,
          isCatchup: frame.isCatchup,
          isReplayEnd: frame.isReplayEnd,
          isInitial: frame.isInitial,
        });
        if (frame.isReplayEnd || frame.isPostReplayEnd) {
          target.reconstructing = false;
        }
      }
      if (buffer.hasReplayEnd()) {
        target.reconstructing = false;
      }
      stagingHandle.setAllowAutoReplies(
        !computeSuppressReplies(
          target.reconstructing,
          buffer.isPrimaryViewer(),
        ),
      );
      const pendingAck = buffer.consumePendingInitialAck();
      if (pendingAck) {
        finalizeStagingStartupAck(
          target.handoverId,
          target.sessionId,
          pendingAck.streamGeneration,
          pendingAck.appliedOffset,
        );
      }
    },
    [finalizeStagingStartupAck],
  );

  /**
   * R3-H1 + R4-H1 + R5-H1 + R6-H1 + R6-M1 + R8-H1 + R8-M2: Atomic zero-gap
   * handover promotion. Invoked ONLY AFTER:
   * 1. Off-screen staging canvas reported onRendererReady,
   * 2. BOTH staging output & status subscriptions are live + ordered
   *    STREAM_FLAG_REPLAY_END | STREAM_FLAG_SESSION_ALIVE received with zero overflow,
   * 3. All startup replies & ackInitialAttachRpc succeeded `{ ok: true }`, AND
   * 4. Fresh bounded `confirmHandoverRpc` resolved `{ ok: true, confirmed: true }`
   *    with readiness re-verified afterward.
   * Promotes target.slotId / sessionGen / subNonce / statusSubNonce / viewerIds
   * with the EXACT same React keys and subscription inputs so BOTH the ready
   * Restty instance AND its already-live subscriptions remain continuously
   * mounted (ZERO resubscription gap!), persists tabState.sessionId, unmounts
   * the previous slot, and ONLY THEN closes the previous PTY in the background.
   */
  const commitProvisionalHandover = useCallback(
    (handoverId: number) => {
      const target = provisionalTargetRef.current;
      const buffer = provisionalBufferRef.current;
      if (
        !target ||
        !buffer ||
        target.handoverId !== handoverId ||
        !target.rendererReady ||
        target.startupFailed
      ) {
        return;
      }

      if (buffer.isOverflowed()) {
        abortProvisionalHandover(
          handoverId,
          "Replacement session output exceeded staging buffer before renderer was ready",
        );
        return;
      }

      if (
        !buffer.canCommit() ||
        (target.initialAckRequired && !target.initialAckConfirmed)
      ) {
        return;
      }

      const stagingHandle = slotHandlesRef.current.get(target.slotId);
      if (!stagingHandle) {
        abortProvisionalHandover(
          handoverId,
          "Replacement terminal surface unavailable",
        );
        return;
      }

      // Drain any remaining frames directly into the ready staging canvas
      // BEFORE flipping active refs (any reply emitted during staging routes
      // cleanly to target.sessionId via handleSlotSendInput).
      drainBufferedFramesToStagingCanvas(target, buffer, stagingHandle);

      const previousSessionId = activeSessionIdRef.current;
      const appliedOffset = buffer.getAppliedOffset();
      const primaryViewer = buffer.isPrimaryViewer();

      provisionalTargetRef.current = null;
      provisionalBufferRef.current = null;
      setProvisionalTarget(null);

      // Promote slot, session, and subscription refs synchronously with the
      // EXACT same (slotId, sessionId, sessionGen, subNonce, statusSubNonce,
      // outputViewerId, statusViewerId, fromOffset, mode) so the unified
      // <SlotSessionSubscriber> + <SlotStatusSubRunner> never unmount or
      // resubscribe.
      activeSlotIdRef.current = target.slotId;
      terminalRef.current = stagingHandle;
      activeSessionIdRef.current = target.sessionId;
      activeSessionGenRef.current = target.sessionGen;
      activeSubNonceRef.current = target.subNonce;
      outputSubReadyForGenRef.current = target.sessionGen;
      outputSubReadyNonceRef.current = target.subNonce;
      activeStatusSubNonceRef.current = target.statusSubNonce;
      activeOutputViewerIdRef.current = target.outputViewerId;
      activeStatusViewerIdRef.current = target.statusViewerId;
      activeOutputSubStatusRef.current = "live";
      activeStatusRetryCountRef.current = 0;
      connectionStatusRef.current = "connected";
      exitCodeRef.current = null;
      resetResizeSync({
        sessionId: target.sessionId,
        cols: target.cols,
        rows: target.rows,
      });

      appliedOffsetRef.current = appliedOffset;
      resyncTrackerRef.current.reset(appliedOffset);
      isResyncingRef.current = false;
      isReconstructingRef.current = false;
      activeInitialAttachRequestedRef.current = true;
      activeInitialAttachCompletedRef.current = true;
      resetActiveStartupDelivery(target.sessionId, target.sessionGen);
      isPrimaryViewerRef.current = primaryViewer;
      stagingHandle.setAllowAutoReplies(primaryViewer);

      const promotedCols = clampInt(
        target.observedCols ?? target.cols,
        10,
        500,
      );
      const promotedRows = clampInt(target.observedRows ?? target.rows, 4, 200);
      if (promotedCols !== target.cols || promotedRows !== target.rows) {
        gridSizeRef.current = { cols: promotedCols, rows: promotedRows };
        setGridSize({ cols: promotedCols, rows: promotedRows });
        desiredSizeRef.current = {
          sessionId: target.sessionId,
          cols: promotedCols,
          rows: promotedRows,
        };
        flushDesiredResize(true);
      }

      rendererReadyRef.current = true;
      setActiveSlotId(target.slotId);
      setRendererReady(true);
      setSuspendingForReload(false);
      setRendererError(null);
      setGpuBackend(target.gpuBackend);
      setFontWarning(target.fontWarning);
      setIsResyncing(false);
      setResyncExhausted(false);
      setHistoryGapNotice(false);
      clearInlineNotice();
      setRetryProfileTarget(null);
      tryClearEvictedProtectionIfReady();
      setTmuxBarOpen(false);
      setExitCode(null);
      setStatusMessage(null);
      setActiveSessionGen(target.sessionGen);
      setResubscribeNonce(target.subNonce);
      setActiveStatusSubNonce(target.statusSubNonce);
      setActiveOutputViewerId(target.outputViewerId);
      setActiveStatusViewerId(target.statusViewerId);
      setStreamFromOffset(target.streamOffset);
      setStreamMode("initial");
      const handedShell = basenameFromPath(target.shell);
      const handedSessions = upsertPanelSession(
        {
          sessionId: target.sessionId,
          title: null,
          shell: handedShell,
          alive: true,
        },
        { replaceSessionId: previousSessionId },
      );
      const handedSessionIds = computePersistedSessionIds(
        handedSessions,
        target.sessionId,
      );
      setActiveSessionId(target.sessionId);
      setConnectionStatus("connected");
      setShellLabel(handedShell);
      setCwdLabel(target.cwd);
      setPtyBackend(target.backend);
      setIsSwitchingSession(false);

      tab.setModified(false);
      setTabState({
        ...tabStateRef.current,
        sessionId: target.sessionId,
        sessionIds: handedSessionIds,
        initialized: true,
      });

      stagingHandle.fit();
      stagingHandle.focus();

      if (previousSessionId && previousSessionId !== target.sessionId) {
        explicitlyClosedSessionIdsRef.current.add(previousSessionId);
        void releaseTabOwnership({
          workspaceId,
          tabId: tabInstanceId,
          sessionIds: [previousSessionId],
        }).catch(() => undefined);
        void closeSession({ sessionId: previousSessionId }).catch(
          () => undefined,
        );
      }
    },
    [
      abortProvisionalHandover,
      clearInlineNotice,
      closeSession,
      computePersistedSessionIds,
      drainBufferedFramesToStagingCanvas,
      flushDesiredResize,
      releaseTabOwnership,
      resetActiveStartupDelivery,
      resetResizeSync,
      setTabState,
      tab,
      tabInstanceId,
      tryClearEvictedProtectionIfReady,
      upsertPanelSession,
      workspaceId,
    ],
  );

  /**
   * R8-H1 + R8-M2: Gates atomic handover promotion behind:
   * 1. Local staging readiness (`rendererReady && buffer.canCommit()`),
   * 2. Completed startup reply delivery & `ackInitialAttachRpc`, AND
   * 3. A fresh bounded `confirmHandoverRpc` server round-trip verifying both
   *    active `outputViewerId` and `statusViewerId` registrations (re-checking
   *    readiness after resolution before promoting & closing the old PTY).
   */
  const tryCommitProvisionalHandover = useCallback(
    (handoverId: number) => {
      const target = provisionalTargetRef.current;
      const buffer = provisionalBufferRef.current;
      if (
        !target ||
        !buffer ||
        target.handoverId !== handoverId ||
        target.startupFailed
      ) {
        return;
      }
      if (buffer.isOverflowed()) {
        abortProvisionalHandover(
          handoverId,
          "Replacement session output exceeded staging buffer before renderer was ready",
        );
        return;
      }
      if (!target.rendererReady || !buffer.canCommit()) {
        return;
      }

      // Ensure any pending initial ack buffered before readiness has been started.
      const pendingAck = buffer.consumePendingInitialAck();
      if (pendingAck) {
        finalizeStagingStartupAck(
          target.handoverId,
          target.sessionId,
          pendingAck.streamGeneration,
          pendingAck.appliedOffset,
        );
      }

      if (target.initialAckRequired && !target.initialAckConfirmed) {
        return;
      }
      if (target.confirmingHandover) {
        return;
      }

      target.confirmingHandover = true;
      void (async () => {
        let confirmTimer: ReturnType<typeof setTimeout> | null = null;
        const confirmPromise = confirmHandover({
          sessionId: target.sessionId,
          outputViewerId: target.outputViewerId,
          statusViewerId: target.statusViewerId,
          requireInitialAck: true,
        });
        void confirmPromise.catch(() => undefined);

        const timeoutPromise = new Promise<never>((_, reject) => {
          confirmTimer = setTimeout(() => {
            if (confirmTimer !== null) {
              pendingRetryTimersRef.current.delete(confirmTimer);
              confirmTimer = null;
            }
            reject(new Error("Timed out confirming replacement session handover"));
          }, HANDOVER_CONFIRM_TIMEOUT_MS);
          pendingRetryTimersRef.current.set(confirmTimer, () => {
            reject(new Error("Panel unmounted before handover confirmation"));
          });
        });

        try {
          const result = await Promise.race([confirmPromise, timeoutPromise]);
          const currentTarget = provisionalTargetRef.current;
          const currentBuffer = provisionalBufferRef.current;
          if (
            unmountedRef.current ||
            !currentTarget ||
            !currentBuffer ||
            currentTarget.handoverId !== handoverId
          ) {
            return;
          }
          currentTarget.confirmingHandover = false;
          if (!result.ok || !result.confirmed) {
            abortProvisionalHandoverRef.current(
              handoverId,
              result.reason ?? "Replacement session handover was not confirmed",
            );
            return;
          }
          if (
            currentTarget.startupFailed ||
            currentBuffer.isOverflowed() ||
            !currentTarget.rendererReady ||
            !currentBuffer.canCommit() ||
            (currentTarget.initialAckRequired &&
              !currentTarget.initialAckConfirmed)
          ) {
            abortProvisionalHandoverRef.current(
              handoverId,
              "Replacement session lost readiness during handover confirmation",
            );
            return;
          }
          commitProvisionalHandover(handoverId);
        } catch (err) {
          const currentTarget = provisionalTargetRef.current;
          if (
            unmountedRef.current ||
            !currentTarget ||
            currentTarget.handoverId !== handoverId
          ) {
            return;
          }
          currentTarget.confirmingHandover = false;
          const message =
            err instanceof Error
              ? err.message
              : "Failed to confirm replacement session handover";
          abortProvisionalHandoverRef.current(handoverId, message);
        } finally {
          if (confirmTimer !== null) {
            clearTimeout(confirmTimer);
            pendingRetryTimersRef.current.delete(confirmTimer);
            confirmTimer = null;
          }
        }
      })();
    },
    [
      abortProvisionalHandover,
      commitProvisionalHandover,
      confirmHandover,
      finalizeStagingStartupAck,
    ],
  );
  tryCommitProvisionalHandoverRef.current = tryCommitProvisionalHandover;

  const handleProvisionalLive = useCallback(
    (handoverId: number) => {
      const target = provisionalTargetRef.current;
      const buffer = provisionalBufferRef.current;
      if (!target || !buffer || target.handoverId !== handoverId) {
        return;
      }
      target.outputHasBeenLive = true;
      if (buffer.isOverflowed()) {
        abortProvisionalHandover(
          handoverId,
          "Replacement session output exceeded staging buffer before renderer was ready",
        );
        return;
      }
      if (buffer.markLive()) {
        tryCommitProvisionalHandover(handoverId);
      }
    },
    [abortProvisionalHandover, tryCommitProvisionalHandover],
  );

  const handleProvisionalStatusLive = useCallback(
    (handoverId: number) => {
      const target = provisionalTargetRef.current;
      const buffer = provisionalBufferRef.current;
      if (!target || !buffer || target.handoverId !== handoverId) {
        return;
      }
      target.statusHasBeenLive = true;
      if (buffer.isOverflowed()) {
        abortProvisionalHandover(
          handoverId,
          "Replacement session output exceeded staging buffer before renderer was ready",
        );
        return;
      }
      if (buffer.markStatusLive()) {
        tryCommitProvisionalHandover(handoverId);
      }
    },
    [abortProvisionalHandover, tryCommitProvisionalHandover],
  );

  const handleProvisionalOutput = useCallback(
    (handoverId: number, rawChunk: Uint8Array) => {
      const target = provisionalTargetRef.current;
      const buffer = provisionalBufferRef.current;
      if (!target || !buffer || target.handoverId !== handoverId) {
        return;
      }
      const res = buffer.pushRawFrame(rawChunk);
      if (res.kind === "gap") {
        abortProvisionalHandover(handoverId, "Stream gap during startup");
        return;
      }
      if (res.kind === "exited") {
        abortProvisionalHandover(
          handoverId,
          "Replacement session exited before becoming ready",
        );
        return;
      }
      if (res.kind === "startup_probe" && res.startupProbe) {
        const probe = res.startupProbe;
        if (
          probe.isPrimaryViewer &&
          probe.isInitial &&
          probe.streamGeneration >= 1
        ) {
          const colors = themeColorsRef.current;
          const replies = extractStartupQueryReplies(probe.bytes, {
            cols: target.observedCols ?? target.cols,
            rows: target.observedRows ?? target.rows,
            fgHex: colors.foreground,
            bgHex: colors.surface0,
            cursorHex: colors.accent,
          });
          const isStagingStillValid = () =>
            provisionalTargetRef.current?.handoverId === handoverId &&
            provisionalTargetRef.current?.sessionId === target.sessionId;
          for (const item of replies) {
            target.pendingStartupReplyPromises.push(
              writeStartupReplyWithRetry(
                target.sessionId,
                item.reply,
                item.replyId,
                isStagingStillValid,
              ),
            );
          }
          finalizeStagingStartupAck(
            handoverId,
            target.sessionId,
            probe.streamGeneration,
            probe.appliedOffset,
          );
        }
        return;
      }
      if (res.overflowed || buffer.isOverflowed()) {
        abortProvisionalHandover(
          handoverId,
          "Replacement session output exceeded staging buffer before renderer was ready",
        );
        return;
      }
      if (target.rendererReady) {
        const stagingHandle = slotHandlesRef.current.get(target.slotId);
        if (stagingHandle) {
          drainBufferedFramesToStagingCanvas(target, buffer, stagingHandle);
        }
      }
      if (res.canCommit) {
        tryCommitProvisionalHandover(handoverId);
      }
    },
    [
      abortProvisionalHandover,
      drainBufferedFramesToStagingCanvas,
      finalizeStagingStartupAck,
      tryCommitProvisionalHandover,
      writeStartupReplyWithRetry,
    ],
  );

  const handleProvisionalStatus = useCallback(
    (handoverId: number, event: SessionStatusEvent) => {
      const target = provisionalTargetRef.current;
      if (!target || target.handoverId !== handoverId) {
        return;
      }
      if (event.type === "exit") {
        abortProvisionalHandover(
          handoverId,
          `Process exited immediately with code ${event.exitCode}`,
        );
      } else if (event.type === "error") {
        abortProvisionalHandover(handoverId, event.message);
      }
    },
    [abortProvisionalHandover],
  );

  const handleProvisionalError = useCallback(
    (handoverId: number, error: Error) => {
      provisionalBufferRef.current?.invalidateReadiness();
      abortProvisionalHandover(handoverId, error.message);
    },
    [abortProvisionalHandover],
  );

  const handleProvisionalClosed = useCallback(
    (handoverId: number) => {
      provisionalBufferRef.current?.invalidateReadiness();
      abortProvisionalHandover(
        handoverId,
        "Output stream closed before becoming live",
      );
    },
    [abortProvisionalHandover],
  );

  /**
   * R5-M3: Marks the current active session terminally ended.
   */
  const markSessionTerminallyEnded = useCallback(() => {
    bootstrapAttemptRef.current += 1;
    const prevEndedId = activeSessionIdRef.current;
    const remainingAfterTerm = prevEndedId
      ? removePanelSession(prevEndedId)
      : panelSessionsRef.current;
    consumePendingLaunchLeaseForSession();
    if (prevEndedId) {
      clearEvictedPanelSession(workspaceId, panelId, {
        sessionId: prevEndedId,
      });
    }
    clearInlineNotice();
    setRetryProfileTarget(null);
    activeSessionGenRef.current = ++nextSessionGenRef.current;
    activeSessionIdRef.current = null;
    resetResizeSync(null);
    resetActiveStartupDelivery(null, 0);
    appliedOffsetRef.current = 0;
    resyncTrackerRef.current.reset(0);
    isResyncingRef.current = false;
    isReconstructingRef.current = true;
    activeInitialAttachRequestedRef.current = false;
    activeInitialAttachCompletedRef.current = false;
    activeOutputSubStatusRef.current = "connecting";
    outputSubReadyForGenRef.current = 0;
    outputSubReadyNonceRef.current = 0;
    activeStatusRetryCountRef.current = 0;
    connectionStatusRef.current = "ended";
    exitCodeRef.current = null;

    setIsResyncing(false);
    setResyncExhausted(false);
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
      sessionIds: computePersistedSessionIds(remainingAfterTerm, null),
    });
    terminalRef.current?.notifyDisconnected();
  }, [
    clearInlineNotice,
    consumePendingLaunchLeaseForSession,
    panelId,
    resetActiveStartupDelivery,
    resetResizeSync,
    setTabState,
    tab,
    workspaceId,
  ]);

  /**
   * R8-H1 + R8-M1: Waits for ALL tracked active startup replies to resolve
   * `{ ok: true }`, then sends `ackInitialAttachRpc` with bounded retry, and
   * marks `activeInitialAttachCompletedRef.current = true` strictly after both
   * succeed.
   */
  const finalizeActiveStartupAck = useCallback(
    (
      sessionId: string,
      sessionGen: number,
      streamGeneration: number,
      appliedOffset: number,
    ) => {
      const delivery = activeStartupDeliveryRef.current;
      if (
        delivery.sessionId !== sessionId ||
        delivery.sessionGen !== sessionGen
      ) {
        resetActiveStartupDelivery(sessionId, sessionGen);
      }

      const isActiveStillValid = () =>
        activeSessionIdRef.current === sessionId &&
        activeSessionGenRef.current === sessionGen;

      delivery.ackInFlight = true;
      void (async () => {
        const allRepliesOk = await waitForReplyPromises(
          delivery.pendingReplyPromises,
        );
        if (!isActiveStillValid()) {
          return;
        }
        if (!allRepliesOk) {
          delivery.ackInFlight = false;
          reportInputFailure("Failed to deliver startup terminal replies");
          return;
        }

        const acked = await ackInitialAttachWithRetry(
          sessionId,
          streamGeneration,
          appliedOffset,
          isActiveStillValid,
        );
        if (!isActiveStillValid()) {
          return;
        }
        delivery.ackInFlight = false;
        if (acked) {
          activeInitialAttachCompletedRef.current = true;
        }
      })();
    },
    [
      ackInitialAttachWithRetry,
      reportInputFailure,
      resetActiveStartupDelivery,
      waitForReplyPromises,
    ],
  );

  /**
   * R2-H2 + R3-M1 + R3-M2 + R4-M1 + R4-M3 + R5-M1 + R5-M3 + R6-M2 + R8-H1 +
   * R8-M1 + R8-M4: Decode GTF\x01 framed binary chunks, guard against stale
   * session/subscription generations, handle out-of-band STREAM_FLAG_STARTUP_PROBE
   * promotion frames without mutating the rendered canvas or advancing
   * appliedOffset, deduplicate overlapping bytes, route detected gaps through
   * bounded triggerStreamRecovery, reset resync retry counter strictly on > 0
   * delivered payload bytes, track server-designated primary-viewer ownership,
   * flush unacknowledged desired resize dimensions upon stream recovery, gate
   * ackInitialAttachRpc on confirmed startup reply writes, and handle ordered
   * STREAM_FLAG_SESSION_EXITED immediately on every viewer.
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
        sessionGen !== activeSessionGenRef.current ||
        subNonce !== activeSubNonceRef.current
      ) {
        return;
      }

      const frame = decodeStreamFrame(rawChunk);
      if (!frame) {
        return;
      }
      // R7-M10: Active generation/nonce frame confirms the output subscription is ready.
      outputSubReadyForGenRef.current = sessionGen;
      outputSubReadyNonceRef.current = subNonce;

      const reconciled = reconcileStreamFrame(appliedOffsetRef.current, frame);
      if (reconciled.kind === "duplicate") {
        return;
      }

      if (reconciled.kind === "gap") {
        triggerStreamRecovery(
          sessionId,
          subNonce,
          formatStreamRecoveryError("offset_gap", reconciled.actualOffset),
        );
        return;
      }

      // R8-M1: Out-of-band startup probe sent when promoting a secondary viewer
      // before initial attach was acknowledged. Never feed into the live canvas
      // or advance appliedOffset; parse queries, send canonical idempotent
      // replies, and acknowledge initial attach once every reply is accepted.
      if (reconciled.isStartupProbe) {
        isPrimaryViewerRef.current = reconciled.isPrimaryViewer;
        terminalRef.current?.setAllowAutoReplies(
          !computeSuppressReplies(
            isReconstructingRef.current,
            reconciled.isPrimaryViewer,
            reconciled.isInitial,
          ),
        );
        if (
          reconciled.isPrimaryViewer &&
          reconciled.isInitial &&
          frame.streamGeneration >= 1
        ) {
          const delivery = activeStartupDeliveryRef.current;
          if (
            delivery.sessionId !== sessionId ||
            delivery.sessionGen !== sessionGen
          ) {
            resetActiveStartupDelivery(sessionId, sessionGen);
          }
          const colors = themeColorsRef.current;
          const probeReplies = extractStartupQueryReplies(reconciled.bytes, {
            cols: gridSizeRef.current.cols,
            rows: gridSizeRef.current.rows,
            fgHex: colors.foreground,
            bgHex: colors.surface0,
            cursorHex: colors.accent,
          });
          const isActiveStillValid = () =>
            activeSessionIdRef.current === sessionId &&
            activeSessionGenRef.current === sessionGen;
          for (const item of probeReplies) {
            delivery.pendingReplyPromises.push(
              writeStartupReplyWithRetry(
                sessionId,
                item.reply,
                item.replyId,
                isActiveStillValid,
              ),
            );
          }
          finalizeActiveStartupAck(
            sessionId,
            sessionGen,
            frame.streamGeneration,
            appliedOffsetRef.current,
          );
        }
        return;
      }

      appliedOffsetRef.current = reconciled.nextOffset;
      isPrimaryViewerRef.current = reconciled.isPrimaryViewer;

      if (
        reconciled.bytes.byteLength > 0 &&
        resyncTrackerRef.current.recordProgress(
          reconciled.nextOffset,
          reconciled.bytes.byteLength,
        )
      ) {
        setResyncExhausted(false);
      }

      const wasResyncing = isResyncingRef.current;
      if (
        wasResyncing &&
        (reconciled.bytes.byteLength > 0 || reconciled.isReplayEnd)
      ) {
        isResyncingRef.current = false;
        setIsResyncing(false);
      }

      // R8-M4: Flush any unacknowledged resize immediately once stream recovery
      // or replay boundary completes (or if no retry loop is already active).
      if (
        wasResyncing ||
        reconciled.isReplayEnd ||
        (reconciled.bytes.byteLength > 0 && resizeRetryCountRef.current === 0)
      ) {
        flushDesiredResize(wasResyncing || reconciled.isReplayEnd);
      }

      const suppressReplies = computeSuppressReplies(
        isReconstructingRef.current,
        reconciled.isPrimaryViewer,
        reconciled.isInitial,
      );
      terminalRef.current?.setAllowAutoReplies(!suppressReplies);

      terminalRef.current?.feedFrame(reconciled.bytes, {
        suppressReplies,
        isReplay: reconciled.isReplay,
        isCatchup: reconciled.isCatchup,
        isReplayEnd: reconciled.isReplayEnd,
        isInitial: reconciled.isInitial,
      });

      // R4-H2 Phase 3: Finalize idempotent `"attached"` ACK on first frame!
      confirmPendingLaunchLease(sessionId, sessionGen);

      if (reconciled.isReplayEnd) {
        isReconstructingRef.current = false;
        terminalRef.current?.setAllowAutoReplies(reconciled.isPrimaryViewer);
        // R7-M1 + R8-H1: Acknowledge initial primary startup ONLY AFTER
        // synchronous feedFrame(...) has finished processing the boundary AND
        // every tracked startup reply writeInput has resolved `{ ok: true }`.
        if (
          reconciled.isInitial &&
          reconciled.isPrimaryViewer &&
          frame.streamGeneration >= 1
        ) {
          finalizeActiveStartupAck(
            sessionId,
            sessionGen,
            frame.streamGeneration,
            reconciled.nextOffset,
          );
        } else if (!reconciled.isInitial) {
          activeInitialAttachCompletedRef.current = true;
        }
      }

      if (
        reconciled.isSessionExited &&
        connectionStatusRef.current !== "exited" &&
        connectionStatusRef.current !== "ended"
      ) {
        consumePendingLaunchLeaseForSession(sessionId);
        clearEvictedPanelSession(workspaceId, panelId, {
          sessionId,
        });
        markPanelSessionExited(sessionId);
        isResyncingRef.current = false;
        clearResizeRetryTimer();
        connectionStatusRef.current = "exited";
        setIsResyncing(false);
        setResyncExhausted(false);
        setConnectionStatus("exited");
        tab.setModified(false);
        if (tabStateRef.current.sessionId === sessionId) {
          setTabState({
            ...tabStateRef.current,
            sessionId: null,
          });
        }
        terminalRef.current?.notifyExit(exitCodeRef.current ?? 0);
      }
    },
    [
      clearResizeRetryTimer,
      confirmPendingLaunchLease,
      consumePendingLaunchLeaseForSession,
      finalizeActiveStartupAck,
      flushDesiredResize,
      panelId,
      resetActiveStartupDelivery,
      setTabState,
      tab,
      triggerStreamRecovery,
      workspaceId,
      writeStartupReplyWithRetry,
    ],
  );

  const handleStatusEvent = useCallback(
    (sessionId: string, sessionGen: number, event: SessionStatusEvent) => {
      if (
        sessionId !== activeSessionIdRef.current ||
        sessionGen !== activeSessionGenRef.current
      ) {
        return;
      }

      if (event.type === "connected") {
        connectionStatusRef.current = "connected";
        exitCodeRef.current = null;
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
        consumePendingLaunchLeaseForSession(sessionId);
        clearEvictedPanelSession(workspaceId, panelId, {
          sessionId,
        });
        markPanelSessionExited(sessionId);
        isResyncingRef.current = false;
        clearResizeRetryTimer();
        connectionStatusRef.current = "exited";
        exitCodeRef.current = event.exitCode;
        setIsResyncing(false);
        setResyncExhausted(false);
        setConnectionStatus("exited");
        setExitCode(event.exitCode);
        tab.setModified(false);
        if (tabStateRef.current.sessionId === sessionId) {
          setTabState({
            ...tabStateRef.current,
            sessionId: null,
          });
        }
        terminalRef.current?.notifyExit(event.exitCode);
        return;
      }

      if (
        triggerStreamRecovery(
          sessionId,
          activeSubNonceRef.current,
          event.message,
        )
      ) {
        return;
      }

      isResyncingRef.current = false;
      connectionStatusRef.current = "error";
      setIsResyncing(false);
      setConnectionStatus("error");
      setStatusMessage(event.message);
      terminalRef.current?.notifyError(event.message);
    },
    [
      clearResizeRetryTimer,
      consumePendingLaunchLeaseForSession,
      panelId,
      setTabState,
      tab,
      triggerStreamRecovery,
      workspaceId,
    ],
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
        sessionGen !== activeSessionGenRef.current ||
        subNonce !== activeSubNonceRef.current
      ) {
        return;
      }

      if (triggerStreamRecovery(sessionId, subNonce, error.message)) {
        return;
      }

      isResyncingRef.current = false;
      connectionStatusRef.current = "error";
      setIsResyncing(false);
      setConnectionStatus("error");
      setStatusMessage(error.message);
      terminalRef.current?.notifyError(error.message);
    },
    [triggerStreamRecovery],
  );

  /**
   * R5-M3 + R6-M2: Re-checks (sessionId, sessionGen, subNonce) after
   * getSessionRpc; if !info.exists, marks the session terminally ended; if
   * still alive, retries preserving mode="initial" when initial attach has not
   * yet completed (before REPLAY_END).
   */
  const handleOutputSubscriptionClosed = useCallback(
    (sessionId: string, sessionGen: number, subNonce: number) => {
      if (
        sessionId !== activeSessionIdRef.current ||
        sessionGen !== activeSessionGenRef.current ||
        subNonce !== activeSubNonceRef.current
      ) {
        return;
      }

      if (
        connectionStatusRef.current !== "connected" &&
        connectionStatusRef.current !== "exited"
      ) {
        return;
      }

      void getSession({ sessionId })
        .then((info) => {
          if (
            activeSessionIdRef.current !== sessionId ||
            activeSessionGenRef.current !== sessionGen ||
            activeSubNonceRef.current !== subNonce
          ) {
            return;
          }
          if (!info.exists) {
            markSessionTerminallyEnded();
            return;
          }
          if (info.alive && connectionStatusRef.current === "connected") {
            setStreamFromOffset(appliedOffsetRef.current);
            setStreamMode(
              resolveRecoverySubscribeMode(
                activeInitialAttachRequestedRef.current &&
                  !activeInitialAttachCompletedRef.current,
                isReconstructingRef.current,
              ),
            );
            bumpSubNonce();
            return;
          }
          if (!info.alive) {
            clearEvictedPanelSession(workspaceId, panelId, {
              sessionId,
            });
            markPanelSessionExited(sessionId);
            isResyncingRef.current = false;
            clearResizeRetryTimer();
            connectionStatusRef.current = "exited";
            exitCodeRef.current = info.exitCode ?? 0;
            setIsResyncing(false);
            setResyncExhausted(false);
            setConnectionStatus("exited");
            setExitCode(info.exitCode ?? 0);
            tab.setModified(false);
            if (tabStateRef.current.sessionId === sessionId) {
              setTabState({
                ...tabStateRef.current,
                sessionId: null,
              });
            }
            terminalRef.current?.notifyExit(info.exitCode ?? 0);
          }
        })
        .catch(() => undefined);
    },
    [
      bumpSubNonce,
      clearResizeRetryTimer,
      getSession,
      markSessionTerminallyEnded,
      panelId,
      setTabState,
      tab,
      workspaceId,
    ],
  );

  /**
   * R7-M2: Isolates active status-subscription errors from healthy binary
   * output streams. When outputSub is live, keeps terminal output & user input
   * running uninterrupted and retries ONLY the isolated status subscription
   * via statusSubNonce (bounded by MAX_CONSECUTIVE_STATUS_SUB_RETRIES).
   */
  const handleActiveStatusSubStateChange = useCallback(
    (
      sessionId: string,
      sessionGen: number,
      statusSubNonce: number,
      status: string,
      error?: Error,
    ) => {
      if (
        sessionId !== activeSessionIdRef.current ||
        sessionGen !== activeSessionGenRef.current ||
        statusSubNonce !== activeStatusSubNonceRef.current
      ) {
        return;
      }

      if (status === "live") {
        activeStatusRetryCountRef.current = 0;
        return;
      }

      if (status !== "error") {
        return;
      }

      if (activeOutputSubStatusRef.current === "live") {
        if (
          activeStatusRetryCountRef.current < MAX_CONSECUTIVE_STATUS_SUB_RETRIES
        ) {
          activeStatusRetryCountRef.current += 1;
          bumpStatusSubNonce();
        }
        return;
      }

      if (
        error &&
        triggerStreamRecovery(
          sessionId,
          activeSubNonceRef.current,
          error.message,
        )
      ) {
        return;
      }

      if (
        activeOutputSubStatusRef.current === "connecting" &&
        activeStatusRetryCountRef.current < MAX_CONSECUTIVE_STATUS_SUB_RETRIES
      ) {
        activeStatusRetryCountRef.current += 1;
        bumpStatusSubNonce();
        return;
      }

      const message = error?.message ?? "Status subscription failed";
      connectionStatusRef.current = "error";
      setConnectionStatus("error");
      setStatusMessage(message);
      terminalRef.current?.notifyError(message);
    },
    [bumpStatusSubNonce, triggerStreamRecovery],
  );

  /**
   * R6-H1 + R7-M2: Unified slot-scoped subscription dispatchers bridging
   * <SlotSessionSubscriber> + <SlotStatusSubRunner> seamlessly across
   * staging -> active promotion.
   */
  const handleSlotSubOutputStateChange = useCallback(
    (
      slotId: number,
      sessionId: string,
      sessionGen: number,
      subNonce: number,
      status: string,
    ) => {
      if (
        slotId === activeSlotIdRef.current &&
        sessionId === activeSessionIdRef.current &&
        sessionGen === activeSessionGenRef.current &&
        subNonce === activeSubNonceRef.current
      ) {
        activeOutputSubStatusRef.current = status;
        if (status === "live") {
          outputSubReadyForGenRef.current = sessionGen;
          outputSubReadyNonceRef.current = subNonce;
        } else if (
          outputSubReadyForGenRef.current === sessionGen &&
          outputSubReadyNonceRef.current === subNonce
        ) {
          outputSubReadyForGenRef.current = 0;
          outputSubReadyNonceRef.current = 0;
        }
        return;
      }
      const target = provisionalTargetRef.current;
      if (
        target &&
        target.slotId === slotId &&
        target.sessionId === sessionId &&
        target.sessionGen === sessionGen &&
        target.subNonce === subNonce &&
        status !== "live" &&
        (target.outputHasBeenLive || status === "error" || status === "closed")
      ) {
        provisionalBufferRef.current?.invalidateReadiness();
      }
    },
    [],
  );

  const handleSlotSubLive = useCallback(
    (
      slotId: number,
      sessionId: string,
      sessionGen: number,
      subNonce: number,
    ) => {
      if (
        slotId === activeSlotIdRef.current &&
        sessionId === activeSessionIdRef.current &&
        sessionGen === activeSessionGenRef.current &&
        subNonce === activeSubNonceRef.current
      ) {
        // R7-M10: Mark this generation & nonce's output subscription ready BEFORE
        // flushing desiredSizeRef so any pending ResizeObserver / layout resize
        // flushes immediately once connected!
        outputSubReadyForGenRef.current = sessionGen;
        outputSubReadyNonceRef.current = subNonce;
        // R4-H2 Phase 3: Finalize idempotent `"attached"` ACK once output sub reaches live!
        confirmPendingLaunchLease(sessionId, sessionGen);
        // R8-M4: Flush any unacknowledged resize immediately upon live reconnect.
        flushDesiredResize(true);
        return;
      }
      const target = provisionalTargetRef.current;
      if (
        target &&
        target.slotId === slotId &&
        target.sessionId === sessionId &&
        target.sessionGen === sessionGen &&
        target.subNonce === subNonce
      ) {
        handleProvisionalLive(target.handoverId);
      }
    },
    [confirmPendingLaunchLease, flushDesiredResize, handleProvisionalLive],
  );

  const handleSlotSubOutput = useCallback(
    (
      slotId: number,
      sessionId: string,
      sessionGen: number,
      subNonce: number,
      chunk: Uint8Array,
    ) => {
      if (slotId === activeSlotIdRef.current) {
        handleOutputChunk(sessionId, sessionGen, subNonce, chunk);
        return;
      }
      const target = provisionalTargetRef.current;
      if (
        target &&
        target.slotId === slotId &&
        target.sessionId === sessionId &&
        target.sessionGen === sessionGen &&
        target.subNonce === subNonce
      ) {
        handleProvisionalOutput(target.handoverId, chunk);
      }
    },
    [handleOutputChunk, handleProvisionalOutput],
  );

  const handleSlotSubStatus = useCallback(
    (
      slotId: number,
      sessionId: string,
      sessionGen: number,
      event: SessionStatusEvent,
    ) => {
      if (slotId === activeSlotIdRef.current) {
        handleStatusEvent(sessionId, sessionGen, event);
        return;
      }
      const target = provisionalTargetRef.current;
      if (
        target &&
        target.slotId === slotId &&
        target.sessionId === sessionId &&
        target.sessionGen === sessionGen
      ) {
        handleProvisionalStatus(target.handoverId, event);
      }
    },
    [handleProvisionalStatus, handleStatusEvent],
  );

  const handleSlotSubOutputError = useCallback(
    (
      slotId: number,
      sessionId: string,
      sessionGen: number,
      subNonce: number,
      error: Error,
    ) => {
      if (slotId === activeSlotIdRef.current) {
        handleOutputSubscriptionError(sessionId, sessionGen, subNonce, error);
        return;
      }
      const target = provisionalTargetRef.current;
      if (
        target &&
        target.slotId === slotId &&
        target.sessionId === sessionId &&
        target.sessionGen === sessionGen &&
        target.subNonce === subNonce
      ) {
        handleProvisionalError(target.handoverId, error);
      }
    },
    [handleOutputSubscriptionError, handleProvisionalError],
  );

  const handleSlotSubOutputClosed = useCallback(
    (
      slotId: number,
      sessionId: string,
      sessionGen: number,
      subNonce: number,
    ) => {
      if (slotId === activeSlotIdRef.current) {
        handleOutputSubscriptionClosed(sessionId, sessionGen, subNonce);
        return;
      }
      const target = provisionalTargetRef.current;
      if (
        target &&
        target.slotId === slotId &&
        target.sessionId === sessionId &&
        target.sessionGen === sessionGen &&
        target.subNonce === subNonce
      ) {
        handleProvisionalClosed(target.handoverId);
      }
    },
    [handleOutputSubscriptionClosed, handleProvisionalClosed],
  );

  const handleSlotSubStatusStateChange = useCallback(
    (
      slotId: number,
      sessionId: string,
      sessionGen: number,
      statusSubNonce: number,
      status: string,
      error?: Error,
    ) => {
      if (slotId === activeSlotIdRef.current) {
        handleActiveStatusSubStateChange(
          sessionId,
          sessionGen,
          statusSubNonce,
          status,
          error,
        );
        return;
      }
      const target = provisionalTargetRef.current;
      if (
        target &&
        target.slotId === slotId &&
        target.sessionId === sessionId &&
        target.sessionGen === sessionGen &&
        target.statusSubNonce === statusSubNonce
      ) {
        if (status === "live") {
          handleProvisionalStatusLive(target.handoverId);
        } else if (status === "error") {
          provisionalBufferRef.current?.invalidateReadiness();
          abortProvisionalHandover(
            target.handoverId,
            error?.message ?? "Status subscription failed",
          );
        } else if (status === "closed") {
          provisionalBufferRef.current?.invalidateReadiness();
          abortProvisionalHandover(
            target.handoverId,
            "Status stream closed before becoming live",
          );
        } else if (target.statusHasBeenLive) {
          provisionalBufferRef.current?.invalidateReadiness();
        }
      }
    },
    [
      abortProvisionalHandover,
      handleActiveStatusSubStateChange,
      handleProvisionalStatusLive,
    ],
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
    clearRendererBackendFailure();
    setGpuBackend(backend);
    setRendererError(null);
    rendererReadyRef.current = true;
    setRendererReady(true);
  }, []);

  const handleRendererError = useCallback((backend: string) => {
    const detail = backend.trim() || "none";
    reportRendererBackendFailure(detail);
    rendererReadyRef.current = false;
    setRendererReady(false);
    setSuspendingForReload(false);
    setRendererError(detail);
  }, []);

  const handleFontsLoadingChange = useCallback((loading: boolean) => {
    setFontsLoading(loading);
    if (loading) {
      setConnectionStatus((prev) =>
        prev === "connected" || prev === "ended" || prev === "exited"
          ? prev
          : "loading_fonts",
      );
    }
  }, []);

  /**
   * R5-H1: Slot-scoped callbacks isolating active and off-screen staging
   * canvas lifecycles cleanly so staging failures or probes never disturb the
   * visible active session.
   */
  const handleSlotConnect = useCallback(
    (slotId: number, info: TerminalConnectInfo) => {
      if (slotId === activeSlotIdRef.current) {
        handleTerminalConnect(info);
        return;
      }
      const target = provisionalTargetRef.current;
      if (target && target.slotId === slotId) {
        target.observedCols = clampInt(info.cols, 10, 500);
        target.observedRows = clampInt(info.rows, 4, 200);
      }
    },
    [handleTerminalConnect],
  );

  const handleSlotSendInput = useCallback(
    (slotId: number, data: string, meta?: TerminalInputMeta): boolean => {
      if (!data) {
        return false;
      }
      if (slotId === activeSlotIdRef.current) {
        return handleSendInput(data, meta);
      }
      const target = provisionalTargetRef.current;
      if (target && target.slotId === slotId) {
        if (meta?.isEmulatorReply === true && target.reconstructing) {
          const replyId = allocateStartupReplyId(
            target.startupReplyKindCounts,
            data,
          );
          const handoverId = target.handoverId;
          const sessionId = target.sessionId;
          target.pendingStartupReplyPromises.push(
            writeStartupReplyWithRetry(
              sessionId,
              data,
              replyId,
              () =>
                provisionalTargetRef.current?.handoverId === handoverId &&
                provisionalTargetRef.current?.sessionId === sessionId,
            ),
          );
          return true;
        }
        void writeInput({ sessionId: target.sessionId, data }).catch(
          () => undefined,
        );
        return true;
      }
      return false;
    },
    [handleSendInput, writeInput, writeStartupReplyWithRetry],
  );

  const handleSlotResize = useCallback(
    (slotId: number, cols: number, rows: number) => {
      if (slotId === activeSlotIdRef.current) {
        handleResize(cols, rows);
        return;
      }
      const target = provisionalTargetRef.current;
      if (target && target.slotId === slotId) {
        target.observedCols = clampInt(cols, 10, 500);
        target.observedRows = clampInt(rows, 4, 200);
      }
    },
    [handleResize],
  );

  const handleSlotBackendChange = useCallback(
    (slotId: number, backend: string) => {
      if (slotId === activeSlotIdRef.current) {
        handleBackendChange(backend);
        return;
      }
      const target = provisionalTargetRef.current;
      if (target && target.slotId === slotId) {
        target.gpuBackend = backend;
      }
    },
    [handleBackendChange],
  );

  const handleSlotRendererReady = useCallback(
    (slotId: number, backend: string) => {
      if (slotId === activeSlotIdRef.current) {
        handleRendererReady(backend);
        return;
      }
      const target = provisionalTargetRef.current;
      const buffer = provisionalBufferRef.current;
      if (target && target.slotId === slotId) {
        target.gpuBackend = backend;
        target.rendererReady = true;
        if (buffer) {
          if (buffer.isOverflowed()) {
            abortProvisionalHandover(
              target.handoverId,
              "Replacement session output exceeded staging buffer before renderer was ready",
            );
            return;
          }
          const stagingHandle = slotHandlesRef.current.get(target.slotId);
          if (!stagingHandle) {
            abortProvisionalHandover(
              target.handoverId,
              "Replacement terminal surface unavailable",
            );
            return;
          }
          // R6-M1: Immediately drain buffered startup frames into the ready
          // staging canvas so startup queries can be answered before REPLAY_END.
          drainBufferedFramesToStagingCanvas(target, buffer, stagingHandle);
        }
        tryCommitProvisionalHandover(target.handoverId);
      }
    },
    [
      abortProvisionalHandover,
      drainBufferedFramesToStagingCanvas,
      handleRendererReady,
      tryCommitProvisionalHandover,
    ],
  );

  const handleSlotRendererError = useCallback(
    (slotId: number, backend: string, message?: string) => {
      if (slotId === activeSlotIdRef.current) {
        handleRendererError(backend);
        return;
      }
      const target = provisionalTargetRef.current;
      if (target && target.slotId === slotId) {
        const detail =
          message && message.trim().length > 0
            ? message
            : `Renderer unavailable (${backend.trim() || "none"})`;
        abortProvisionalHandover(target.handoverId, detail);
      }
    },
    [abortProvisionalHandover, handleRendererError],
  );

  const handleSlotFontWarning = useCallback(
    (slotId: number, missing: boolean) => {
      if (slotId === activeSlotIdRef.current) {
        setFontWarning(missing);
        return;
      }
      const target = provisionalTargetRef.current;
      if (target && target.slotId === slotId) {
        target.fontWarning = missing;
      }
    },
    [],
  );

  const handleSlotFontsLoadingChange = useCallback(
    (slotId: number, loading: boolean) => {
      if (slotId === activeSlotIdRef.current) {
        handleFontsLoadingChange(loading);
      }
    },
    [handleFontsLoadingChange],
  );

  /**
   * R3-H1 + R5-H1 + R6-H1: Double-buffered off-screen atomic handover.
   * When an active session exists, keeps activeSlot visible, mounted, subscribed,
   * and accepting user input while mounting a fresh off-screen staging slot
   * (<GhosttyWebTerminalCanvas key={stagingSlotId}> + unified <SlotSessionSubscriber mode="initial">).
   * Promotes atomically only after BOTH the staging renderer AND the replacement
   * stream are verified ready with zero staging overflow, preserving the live
   * subscription seamlessly across promotion and closing the old PTY only after.
   */
  const handleAtomicSwitchSession = useCallback(
    async (
      tmuxTarget?: { readonly id: string; readonly name: string },
      profileTarget?: { readonly id: string; readonly name: string },
    ) => {
      if (isSwitchingSession || endingSession) {
        return;
      }

      if (!rendererReadyRef.current || rendererError !== null) {
        showInlineNotice(
          t("status.rendererUnavailable", {
            backend: rendererError ?? (gpuBackend || "none"),
          }),
          "error",
        );
        return;
      }

      const previousSessionId = activeSessionIdRef.current;
      const attempt = ++bootstrapAttemptRef.current;
      const cols = clampInt(gridSizeRef.current.cols, 10, 500);
      const rows = clampInt(gridSizeRef.current.rows, 4, 200);

      setIsSwitchingSession(true);
      let stagedProvisional = false;

      try {
        const created = await createSession({
          workspaceId,
          cols,
          rows,
          ownerPanelId: panelId,
          ...(previousSessionId
            ? { replaceSessionId: previousSessionId }
            : {}),
          ...(tmuxTarget ? { tmuxAttachTarget: tmuxTarget.id } : {}),
          ...(profileTarget ? { profileId: profileTarget.id } : {}),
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

        if (previousSessionId && previousSessionId !== created.sessionId) {
          const handoverId = ++handoverIdRef.current;
          const stagingSlotId = ++nextSlotIdRef.current;
          const stagingSessionGen = ++nextSessionGenRef.current;
          const stagingSubNonce = ++nextSubNonceRef.current;
          const stagingStatusSubNonce = ++nextStatusSubNonceRef.current;
          const stagingOutputViewerId = createViewerId(
            panelIdRef.current,
            "out",
            stagingSlotId,
            stagingSubNonce,
          );
          const stagingStatusViewerId = createViewerId(
            panelIdRef.current,
            "sts",
            stagingSlotId,
            stagingStatusSubNonce,
          );
          const nextProvisional: ProvisionalHandoverTarget = {
            slotId: stagingSlotId,
            handoverId,
            sessionId: created.sessionId,
            sessionGen: stagingSessionGen,
            subNonce: stagingSubNonce,
            statusSubNonce: stagingStatusSubNonce,
            outputViewerId: stagingOutputViewerId,
            statusViewerId: stagingStatusViewerId,
            shell: created.shell,
            cwd: created.cwd,
            backend: created.backend,
            streamOffset: created.streamOffset,
            cols,
            rows,
            tmuxName: tmuxTarget?.name,
            rendererReady: false,
            canvasConnectedNotified: false,
            reconstructing: true,
            outputHasBeenLive: false,
            statusHasBeenLive: false,
            initialAckRequired: false,
            initialAckConfirmed: false,
            startupAckInFlight: false,
            startupFailed: false,
            confirmingHandover: false,
            startupReplyKindCounts: new Map<string, number>(),
            pendingStartupReplyPromises: [],
            gpuBackend: "",
            fontWarning: false,
            observedCols: null,
            observedRows: null,
          };
          provisionalTargetRef.current = nextProvisional;
          provisionalBufferRef.current = createStagedHandoverBuffer(
            MAX_STAGED_HANDOVER_BYTES,
            created.streamOffset,
          );
          setProvisionalTarget(nextProvisional);
          stagedProvisional = true;
          return;
        }

        // Starting fresh when there is no active working session to protect.
        terminalRef.current?.setAllowAutoReplies(false);
        terminalRef.current?.resetForReplay();

        const nextGen = ++nextSessionGenRef.current;
        activeSessionIdRef.current = created.sessionId;
        activeSessionGenRef.current = nextGen;
        connectionStatusRef.current = "connected";
        exitCodeRef.current = null;
        resetResizeSync({
          sessionId: created.sessionId,
          cols,
          rows,
        });
        appliedOffsetRef.current = created.streamOffset;
        resyncTrackerRef.current.reset(created.streamOffset);
        isResyncingRef.current = false;
        isReconstructingRef.current = true;
        activeInitialAttachRequestedRef.current = true;
        activeInitialAttachCompletedRef.current = false;
        resetActiveStartupDelivery(created.sessionId, nextGen);
        activeStatusRetryCountRef.current = 0;

        setIsResyncing(false);
        setResyncExhausted(false);
        setHistoryGapNotice(false);
        setTmuxBarOpen(false);
        setExitCode(null);
        setStatusMessage(null);
        setActiveSessionGen(nextGen);
        setStreamFromOffset(created.streamOffset);
        setStreamMode("initial");
        bumpSubNonce();
        bumpStatusSubNonce();
        const restartedShell = basenameFromPath(created.shell);
        const restartedSessions = upsertPanelSession(
          {
            sessionId: created.sessionId,
            title: created.title ?? null,
            shell: restartedShell,
            alive: true,
          },
          { replaceSessionId: previousSessionId },
        );
        const restartedSessionIds = computePersistedSessionIds(
          restartedSessions,
          created.sessionId,
        );
        setActiveSessionId(created.sessionId);
        setConnectionStatus("connected");
        setShellLabel(restartedShell);
        setCwdLabel(created.cwd);
        setPtyBackend(created.backend);
        setSessionTitle(created.title ?? null);
        tab.setModified(false);
        setTabState({
          ...tabStateRef.current,
          sessionId: created.sessionId,
          sessionIds: restartedSessionIds,
          title: created.title ?? null,
          initialized: true,
        });
        clearRestoreRetryTimer();
        restoreRetryCountRef.current = 0;
        clearInlineNotice();
        setRetryProfileTarget(null);
        tryClearEvictedProtectionIfReady();
        terminalRef.current?.notifyConnected(created.shell);
        terminalRef.current?.focus();
      } catch (err) {
        if (attempt !== bootstrapAttemptRef.current) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        showInlineNotice(t("status.switchFailed", { message }), "error");
      } finally {
        if (!stagedProvisional) {
          setIsSwitchingSession(false);
        }
      }
    },
    [
      bumpStatusSubNonce,
      bumpSubNonce,
      clearInlineNotice,
      clearRestoreRetryTimer,
      closeSession,
      computePersistedSessionIds,
      createSession,
      endingSession,
      gpuBackend,
      isSwitchingSession,
      panelId,
      rendererError,
      resetActiveStartupDelivery,
      resetResizeSync,
      setTabState,
      showInlineNotice,
      t,
      tab,
      tryClearEvictedProtectionIfReady,
      upsertPanelSession,
      workspaceId,
    ],
  );

  const trySwitchToRemainingPanelSession = useCallback(
    async (
      remaining: readonly PanelSessionEntry[],
      closedIdx: number,
    ): Promise<boolean> => {
      if (remaining.length === 0) {
        return false;
      }
      const preferredIdx = Math.min(
        closedIdx >= 0 ? closedIdx : remaining.length - 1,
        remaining.length - 1,
      );
      const orderedCandidates: PanelSessionEntry[] = [
        remaining[preferredIdx]!,
        ...remaining.filter((_, i) => i !== preferredIdx),
      ];
      for (const candidate of orderedCandidates) {
        if (unmountedRef.current) {
          return true;
        }
        if (closingSessionIdsRef.current.has(candidate.sessionId)) {
          continue;
        }
        const switched = await attachExistingSession(candidate.sessionId, {
          mode: "reconstruct",
          titleHint: candidate.title,
          preservePreviousSession: false,
        });
        if (switched === "attached" || switched === "cancelled") {
          return true;
        }
        if (switched === "missing") {
          removePanelSession(candidate.sessionId);
        } else if (switched === "exited") {
          markPanelSessionExited(candidate.sessionId);
        } else {
          showInlineNotice(
            t("status.switchFailed", {
              message: "Temporary connection error — try again",
            }),
            "error",
          );
        }
      }
      return false;
    },
    [
      attachExistingSession,
      markPanelSessionExited,
      removePanelSession,
      showInlineNotice,
      t,
    ],
  );

  /**
   * R2-M2 + R3-L1 + R5-M3 + R5-H4 + R6-H1 + R6-M1 + R6-L3: Acknowledged and
   * convergent End Session with `closingSessionIds` guard, explicit
   * `releaseTabOwnershipRpc`, and preserved inline error notice if auto-switch
   * to a remaining session fails transiently.
   */
  const handleEndSession = useCallback(async () => {
    const sessionIdToClose = activeSessionIdRef.current;
    if (
      !sessionIdToClose ||
      endingSession ||
      isSwitchingSession ||
      closingSessionIdsRef.current.has(sessionIdToClose)
    ) {
      return;
    }

    cancelActiveProvisionalHandover();
    markSessionClosing(sessionIdToClose);
    setEndingSession(true);
    try {
      let confirmedEnded = false;
      let closeErrorMessage: string | null = null;

      try {
        const result = await closeSession({ sessionId: sessionIdToClose });
        if (!result.ok) {
          closeErrorMessage = "Daemon did not acknowledge session close";
        } else {
          confirmedEnded = true;
        }
      } catch (err) {
        closeErrorMessage = err instanceof Error ? err.message : String(err);
      }

      if (!confirmedEnded) {
        const verify = await getSession({ sessionId: sessionIdToClose }).catch(
          () => null,
        );
        if (verify !== null && !verify.exists) {
          confirmedEnded = true;
        } else {
          throw new Error(
            closeErrorMessage ?? "Daemon did not acknowledge session close",
          );
        }
      }

      explicitlyClosedSessionIdsRef.current.add(sessionIdToClose);
      void releaseTabOwnership({
        workspaceId,
        tabId: tabInstanceId,
        sessionIds: [sessionIdToClose],
      }).catch(() => undefined);

      if (activeSessionIdRef.current !== sessionIdToClose) {
        // R5-M3: Reconcile removal by exact sessionId even if a concurrent takeover won!
        const reconciled = removePanelSession(sessionIdToClose);
        setTabState({
          ...tabStateRef.current,
          sessionIds: computePersistedSessionIds(
            reconciled,
            activeSessionIdRef.current,
          ),
        });
        return;
      }

      const prevSessionsList = panelSessionsRef.current;
      const closedIdx = prevSessionsList.findIndex(
        (item) => item.sessionId === sessionIdToClose,
      );
      const remainingAfterClose = removePanelSession(sessionIdToClose);

      bootstrapAttemptRef.current += 1;
      clearRestoreRetryTimer();
      consumePendingLaunchLeaseForSession(sessionIdToClose);
      activeSessionGenRef.current = ++nextSessionGenRef.current;
      activeSessionIdRef.current = null;
      resetResizeSync(null);
      resetActiveStartupDelivery(null, 0);
      appliedOffsetRef.current = 0;
      resyncTrackerRef.current.reset(0);
      isResyncingRef.current = false;
      isReconstructingRef.current = true;
      activeInitialAttachRequestedRef.current = false;
      activeInitialAttachCompletedRef.current = false;
      activeOutputSubStatusRef.current = "connecting";
      activeStatusRetryCountRef.current = 0;
      connectionStatusRef.current = "ended";
      exitCodeRef.current = null;

      if (await trySwitchToRemainingPanelSession(remainingAfterClose, closedIdx)) {
        return;
      }

      setIsResyncing(false);
      setResyncExhausted(false);
      setHistoryGapNotice(false);
      if (panelSessionsRef.current.length === 0) {
        clearInlineNotice();
      }
      setRetryProfileTarget(null);
      clearEvictedPanelSession(workspaceId, panelId, {
        sessionId: sessionIdToClose,
      });
      setTmuxBarOpen(false);
      setActiveSessionId(null);
      setExitCode(null);
      setStatusMessage(null);
      setConnectionStatus("ended");
      tab.setModified(false);
      setTabState({
        ...tabStateRef.current,
        sessionId: null,
        sessionIds: computePersistedSessionIds(panelSessionsRef.current, null),
      });
      terminalRef.current?.notifyDisconnected();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showInlineNotice(t("status.endFailed", { message }), "error");
    } finally {
      unmarkSessionClosing(sessionIdToClose);
      setEndingSession(false);
    }
  }, [
    cancelActiveProvisionalHandover,
    clearInlineNotice,
    clearRestoreRetryTimer,
    closeSession,
    computePersistedSessionIds,
    consumePendingLaunchLeaseForSession,
    endingSession,
    getSession,
    isSwitchingSession,
    markSessionClosing,
    panelId,
    releaseTabOwnership,
    removePanelSession,
    resetActiveStartupDelivery,
    resetResizeSync,
    setTabState,
    showInlineNotice,
    t,
    tab,
    tabInstanceId,
    trySwitchToRemainingPanelSession,
    unmarkSessionClosing,
    workspaceId,
  ]);
  endSessionHandlerRef.current = handleEndSession;

  /**
   * R2-H4 + BR1-H4: Suspend active & provisional subscriptions BEFORE
   * remounting the GPU renderer, then wait for onRendererReady + reattach to
   * mount one clean replay while preserving any pending initial-attach
   * handshake (`mode="initial"`) if startup had not yet been acknowledged.
   */
  const reloadRendererSurface = useCallback(() => {
    cancelActiveProvisionalHandover();
    clearResizeRetryTimer();
    const preserveInitialPending =
      activeInitialAttachRequestedRef.current &&
      !activeInitialAttachCompletedRef.current;
    const nextSlot = ++nextSlotIdRef.current;
    activeSlotIdRef.current = nextSlot;
    terminalRef.current = null;
    rendererReadyRef.current = false;
    suspendingForReloadRef.current = true;
    rendererErrorRef.current = null;
    setRendererReady(false);
    setSuspendingForReload(true);
    setRendererError(null);
    setHistoryGapNotice(false);
    setResyncExhausted(false);
    setGpuBackend("");
    appliedOffsetRef.current = 0;
    resyncTrackerRef.current.reset(0);
    isReconstructingRef.current = true;
    activeInitialAttachRequestedRef.current = preserveInitialPending;
    activeInitialAttachCompletedRef.current = !preserveInitialPending;
    if (preserveInitialPending) {
      const nextGen = ++nextSessionGenRef.current;
      activeSessionGenRef.current = nextGen;
      setActiveSessionGen(nextGen);
      resetActiveStartupDelivery(activeSessionIdRef.current, nextGen);
    }
    activeOutputSubStatusRef.current = "connecting";
    outputSubReadyForGenRef.current = 0;
    outputSubReadyNonceRef.current = 0;
    activeStatusRetryCountRef.current = 0;
    setStreamFromOffset(0);
    setStreamMode(preserveInitialPending ? "initial" : "reconstruct");
    setActiveSlotId(nextSlot);
  }, [
    cancelActiveProvisionalHandover,
    clearResizeRetryTimer,
    resetActiveStartupDelivery,
  ]);

  const handleReloadRenderer = useCallback(() => {
    autoRecoveryBudgetRef.current.reset();
    reloadRendererSurface();
  }, [reloadRendererSurface]);

  /**
   * BR1-H3: Bounded automatic GPU recovery handler wired to WebGL context loss,
   * WebGPU device/swapchain loss, and frame-progress stall detection. Accepts
   * losses on the active slot even while `suspendingForReload` is true so a
   * replacement renderer that loses its GPU during startup retries cleanly
   * within the sliding-window budget without closing the PTY.
   */
  const handleSlotRendererContextLost = useCallback(
    (slotId: number, reason: string): boolean => {
      if (slotId !== activeSlotIdRef.current) {
        const target = provisionalTargetRef.current;
        if (target && target.slotId === slotId) {
          abortProvisionalHandover(
            target.handoverId,
            reason || "Replacement renderer context lost",
          );
        }
        return false;
      }
      if (rendererErrorRef.current !== null) {
        return false;
      }
      if (autoRecoveryBudgetRef.current.tryConsume()) {
        reloadRendererSurface();
        return true;
      }
      const detail = reason.trim() || "context-lost";
      reportRendererBackendFailure(detail);
      rendererReadyRef.current = false;
      suspendingForReloadRef.current = false;
      rendererErrorRef.current = detail;
      setRendererReady(false);
      setSuspendingForReload(false);
      setRendererError(detail);
      return true;
    },
    [abortProvisionalHandover, reloadRendererSurface],
  );

  const handleRootLayout = useCallback(
    (event: {
      readonly nativeEvent: { readonly layout: { readonly width: number } };
    }) => {
      const width = Math.round(event.nativeEvent.layout.width);
      if (Number.isFinite(width) && width > 0) {
        setPanelWidth((prev) => (prev === width ? prev : width));
      }
    },
    [],
  );

  const handleSlotSurfaceWidthChange = useCallback(
    (slotId: number, width: number) => {
      if (slotId !== activeSlotIdRef.current) {
        return;
      }
      const rounded = Math.round(width);
      if (Number.isFinite(rounded) && rounded > 0) {
        setPanelWidth((prev) => (prev === rounded ? prev : rounded));
      }
    },
    [],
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
      showInlineNotice(
        t("status.copied"),
        "success",
        INLINE_NOTICE_AUTO_DISMISS_MS,
      );
    } else {
      showInlineNotice(
        t("status.noSelection"),
        "info",
        INLINE_NOTICE_AUTO_DISMISS_MS,
      );
    }
  }, [showInlineNotice, t]);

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
        showInlineNotice(t("status.tmuxUnavailable"), "warning");
        return;
      }
      if (result.sessions.length === 0) {
        showInlineNotice(t("status.noTmuxSessions"), "info");
        return;
      }
      clearInlineNotice();
      setTmuxSessions(result.sessions);
      setProfilesBarOpen(false);
      setTmuxBarOpen(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showInlineNotice(message, "error");
    } finally {
      setTmuxLoading(false);
    }
  }, [
    clearInlineNotice,
    listTmuxSessions,
    showInlineNotice,
    t,
    tmuxBarOpen,
    workspaceId,
  ]);

  const handleTogglePaseoTakeover = useCallback(async (): Promise<boolean> => {
    if (
      settingsState.status !== "ready" ||
      settingsState.saving ||
      togglingTakeover
    ) {
      return false;
    }
    setTogglingTakeover(true);
    try {
      const nextValue = !settingsState.values.useGhosttyForPaseoTerminal;
      return await settingsState.save(
        {
          ...settingsState.values,
          useGhosttyForPaseoTerminal: nextValue,
        },
        settingsState.revision,
      );
    } finally {
      setTogglingTakeover(false);
    }
  }, [settingsState, togglingTakeover]);

  const handleToggleMinimalMode = useCallback(async (): Promise<boolean> => {
    if (
      settingsState.status !== "ready" ||
      settingsState.saving ||
      togglingTakeover
    ) {
      return false;
    }
    const nextValue = !settingsState.values.minimalMode;
    return await settingsState.save(
      {
        ...settingsState.values,
        minimalMode: nextValue,
      },
      settingsState.revision,
    );
  }, [settingsState, togglingTakeover]);

  useEffect(() => {
    if (settingsState.status !== "ready") {
      return;
    }
    publishGhosttyLauncherSettings(
      {
        useGhosttyForPaseoTerminal:
          settingsState.values.useGhosttyForPaseoTerminal,
        showHeaderLauncher: settingsState.values.showHeaderLauncher,
        minimalMode: settingsState.values.minimalMode,
      },
      handleTogglePaseoTakeover,
      handleToggleMinimalMode,
    );
    return () => {
      unregisterTakeoverToggle(handleTogglePaseoTakeover);
      unregisterMinimalModeToggle(handleToggleMinimalMode);
    };
  }, [handleToggleMinimalMode, handleTogglePaseoTakeover, settingsState]);

  const prevMinimalModeRef = useRef<boolean>(isMinimalMode);
  useEffect(() => {
    if (isMinimalMode) {
      setProfilesBarOpen(false);
      setTmuxBarOpen(false);
    }
    if (prevMinimalModeRef.current !== isMinimalMode) {
      prevMinimalModeRef.current = isMinimalMode;
      terminalRef.current?.fit();
    }
  }, [isMinimalMode]);

  const handleToggleProfilesBar = useCallback(async () => {
    if (profilesBarOpen) {
      setProfilesBarOpen(false);
      return;
    }
    setTmuxBarOpen(false);
    setProfilesBarOpen(true);
    setProfilesLoading(true);
    try {
      const result = await listTerminalProfiles({});
      if (!unmountedRef.current) {
        setTerminalProfiles(result.profiles);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showInlineNotice(message, "error");
    } finally {
      if (!unmountedRef.current) {
        setProfilesLoading(false);
      }
    }
  }, [listTerminalProfiles, profilesBarOpen, showInlineNotice]);

  /**
   * Opens a new Ghostty PTY session (Default Shell or a Paseo Terminal profile).
   * When this tab already owns a live session and `onOpenNewTab` is provided,
   * delegates to Paseo top-level tab allocation instead of overwriting the active PTY.
   */
  const handleLaunchNewSession = useCallback(
    async (profile?: { readonly id: string; readonly name: string }) => {
      if (isSwitchingSession || endingSession) {
        return;
      }
      if (isPanelBusy() && onOpenNewTab) {
        setProfilesBarOpen(false);
        try {
          await onOpenNewTab(workspaceId, profile?.id);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          showInlineNotice(t("status.switchFailed", { message }), "error");
        }
        return;
      }
      if (!rendererReadyRef.current || rendererError !== null) {
        showInlineNotice(
          t("status.rendererUnavailable", {
            backend: rendererError ?? (gpuBackend || "none"),
          }),
          "error",
        );
        return;
      }
      const cols = clampInt(gridSizeRef.current.cols, 10, 500);
      const rows = clampInt(gridSizeRef.current.rows, 4, 200);
      setIsSwitchingSession(true);
      try {
        const created = await createSession({
          workspaceId,
          cols,
          rows,
          ownerPanelId: panelId,
          ...(profile ? { profileId: profile.id } : {}),
        });
        if (unmountedRef.current) {
          // R5-M3: Immediately close any late-arriving PTY created while the
          // panel unmounted so `+` never leaks an orphan shell!
          if (created?.sessionId) {
            void closeSession({ sessionId: created.sessionId }).catch(
              () => undefined,
            );
          }
          return;
        }
        if (!created.ready) {
          void closeSession({ sessionId: created.sessionId }).catch(
            () => undefined,
          );
          throw new Error("Session did not pass startup readiness check");
        }

        cancelActiveProvisionalHandover();
        clearRestoreRetryTimer();
        restoreRetryCountRef.current = 0;
        releasePendingLaunchLease();
        clearPanelSlotReservationForPanel(workspaceId, panelId);
        tryClearEvictedProtectionIfReady();
        setRetryProfileTarget(null);

        // Preserve any existing live session in `panelSessions` so adding a
        // concurrent shell or profile auto-reveals the multi-session strip!
        const prevLiveId = activeSessionIdRef.current;
        if (
          prevLiveId !== null &&
          prevLiveId !== created.sessionId &&
          connectionStatusRef.current !== "ended"
        ) {
          upsertPanelSession({
            sessionId: prevLiveId,
            title: sessionTitleRef.current,
            shell: shellLabelRef.current,
            alive: connectionStatusRef.current !== "exited",
          });
        }

        const nextGen = ++nextSessionGenRef.current;
        terminalRef.current?.setAllowAutoReplies(false);
        terminalRef.current?.resetForReplay();

        activeSessionIdRef.current = created.sessionId;
        activeSessionGenRef.current = nextGen;
        appliedOffsetRef.current = created.streamOffset;
        resyncTrackerRef.current.reset(created.streamOffset);
        isResyncingRef.current = false;
        isReconstructingRef.current = true;
        activeInitialAttachRequestedRef.current = true;
        activeInitialAttachCompletedRef.current = false;
        resetActiveStartupDelivery(created.sessionId, nextGen);
        connectionStatusRef.current = "connected";
        exitCodeRef.current = null;
        resetResizeSync({ sessionId: created.sessionId, cols, rows });

        const resolvedTitle = created.title ?? profile?.name ?? null;
        const resolvedShell = basenameFromPath(created.shell);
        const nextSessions = upsertPanelSession({
          sessionId: created.sessionId,
          title: resolvedTitle,
          shell: resolvedShell,
          alive: true,
        });
        const nextSessionIds = computePersistedSessionIds(
          nextSessions,
          created.sessionId,
        );
        setIsResyncing(false);
        setResyncExhausted(false);
        setHistoryGapNotice(false);
        setProfilesBarOpen(false);
        setTmuxBarOpen(false);
        setExitCode(null);
        setStatusMessage(null);
        setActiveSessionGen(nextGen);
        setStreamFromOffset(created.streamOffset);
        setStreamMode("initial");
        activeStatusRetryCountRef.current = 0;
        bumpSubNonce();
        bumpStatusSubNonce();
        setActiveSessionId(created.sessionId);
        setConnectionStatus("connected");
        setShellLabel(resolvedShell);
        setCwdLabel(created.cwd);
        setPtyBackend(created.backend);
        setSessionTitle(resolvedTitle);
        tab.setModified(false);
        setTabState({
          ...tabStateRef.current,
          sessionId: created.sessionId,
          sessionIds: nextSessionIds,
          title: resolvedTitle,
          initialized: true,
        });
        clearInlineNotice();
        terminalRef.current?.notifyConnected(created.shell);
        terminalRef.current?.focus();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (connectionStatusRef.current === "error" && profile) {
          setStatusMessage(
            t("status.profileLaunchFailed", {
              name: profile.name,
              message,
            }),
          );
        }
        showInlineNotice(t("status.switchFailed", { message }), "error");
      } finally {
        if (!unmountedRef.current) {
          setIsSwitchingSession(false);
        }
      }
    },
    [
      bumpStatusSubNonce,
      bumpSubNonce,
      cancelActiveProvisionalHandover,
      clearInlineNotice,
      clearRestoreRetryTimer,
      closeSession,
      computePersistedSessionIds,
      createSession,
      endingSession,
      gpuBackend,
      isPanelBusy,
      isSwitchingSession,
      onOpenNewTab,
      panelId,
      releasePendingLaunchLease,
      rendererError,
      resetActiveStartupDelivery,
      resetResizeSync,
      setTabState,
      showInlineNotice,
      t,
      tab,
      tryClearEvictedProtectionIfReady,
      upsertPanelSession,
      workspaceId,
    ],
  );
  launchNewSessionHandlerRef.current = handleLaunchNewSession;

  const handleLaunchEvent = useCallback(
    (event: GhosttyLaunchEvent) => {
      if (
        unmountedRef.current ||
        event.workspaceId !== workspaceId ||
        isPanelBusy()
      ) {
        return;
      }
      const routedPanelId = getLaunchTargetPanel(event.requestId);
      if (routedPanelId !== undefined && routedPanelId !== panelId) {
        return;
      }
      const key = getLaunchAttemptKey("server", event.requestId, event.sessionId);
      if (
        (releasingLaunchCountsRef.current.get(key) ?? 0) > 0 ||
        isLaunchIneligible("server", event.requestId, event.sessionId, Date.now())
      ) {
        return;
      }
      scheduleLaunchDrain(event.requestId);
    },
    [isLaunchIneligible, isPanelBusy, panelId, scheduleLaunchDrain, workspaceId],
  );

  const handleLaunchSubLive = useCallback(() => {
    if (unmountedRef.current) {
      return;
    }
    // R4-M1 / R5-M1: If a queued FIFO takeover is still pending across backoff/reconnect,
    // retry it with preferredRequestId AND allowReplaceBusy even if busy!
    const pendingTakeover = getActivePendingTakeover();
    if (pendingTakeover) {
      scheduleLaunchDrain(
        pendingTakeover.requestId,
        pendingTakeover.allowReplaceBusy,
      );
      return;
    }
    if (isPanelBusy()) {
      return;
    }
    scheduleLaunchDrain();
  }, [getActivePendingTakeover, isPanelBusy, scheduleLaunchDrain]);

  useEffect(() => {
    if (!webSupported) {
      return;
    }
    return subscribePendingClientLaunch(
      workspaceId,
      (launch: LeasedPendingClientLaunch) => {
        if (unmountedRef.current || isPanelBusy()) {
          return;
        }
        if (
          launch.targetPanelId !== undefined &&
          launch.targetPanelId !== panelId
        ) {
          return;
        }
        const key = getLaunchAttemptKey("client", launch.id, launch.sessionId);
        if (
          (releasingLaunchCountsRef.current.get(key) ?? 0) > 0 ||
          isLaunchIneligible("client", launch.id, launch.sessionId, Date.now())
        ) {
          return;
        }
        scheduleLaunchDrain();
      },
    );
  }, [
    isLaunchIneligible,
    isPanelBusy,
    panelId,
    scheduleLaunchDrain,
    webSupported,
    workspaceId,
  ]);

  useEffect(() => {
    if (!webSupported) {
      return;
    }
    return subscribePendingLaunchError(
      workspaceId,
      (err: GhosttyPendingLaunchError) => {
        if (
          unmountedRef.current ||
          isPanelBusy() ||
          err.targetPanelId !== panelId
        ) {
          return;
        }
        const consumed = consumePendingLaunchError(workspaceId, panelId);
        if (consumed) {
          applyPendingLaunchError(consumed);
        }
      },
    );
  }, [applyPendingLaunchError, isPanelBusy, panelId, webSupported, workspaceId]);

  useEffect(() => {
    if (!webSupported) {
      return;
    }
    const existingNotice = consumePendingPanelNotice(workspaceId, panelId);
    if (existingNotice) {
      showInlineNotice(
        t(existingNotice.messageKey as never),
        existingNotice.variant,
        BUSY_HINT_AUTO_DISMISS_MS,
      );
    }
    return subscribePendingPanelNotice(
      workspaceId,
      (notice: GhosttyPendingPanelNotice) => {
        if (unmountedRef.current || notice.targetPanelId !== panelId) {
          return;
        }
        const consumed = consumePendingPanelNotice(workspaceId, panelId);
        if (consumed) {
          showInlineNotice(
            t(consumed.messageKey as never),
            consumed.variant,
            BUSY_HINT_AUTO_DISMISS_MS,
          );
        }
      },
    );
  }, [panelId, showInlineNotice, t, webSupported, workspaceId]);

  useEffect(() => {
    if (!webSupported) {
      return;
    }
    return registerMountedPanel({
      instanceId: tabInstanceId,
      workspaceId,
      panelId,
      keepEvictedProtectionUntilHydrated: true,
      isBusy: () => isPanelBusy(),
      isVisible: () => terminalRef.current?.isVisible() ?? false,
      getActiveSessionId: () => activeSessionIdRef.current,
      getOwnedSessionIds: () => {
        const ids = panelSessionsRef.current.map((entry) => entry.sessionId);
        if (!hydratedBackgroundSessionsRef.current) {
          for (const savedId of pendingSavedSessionIdsRef.current) {
            if (!ids.includes(savedId)) {
              ids.push(savedId);
            }
          }
        }
        return ids;
      },
      wakeForLaunch: (requestId?: string) => {
        if (unmountedRef.current || isPanelBusy()) {
          return;
        }
        scheduleLaunchDrainRef.current(requestId, false);
      },
      wakeForTakeover: (requestId: string) => {
        if (unmountedRef.current) {
          return;
        }
        scheduleLaunchDrainRef.current(requestId, true);
      },
      wakeForNewShell: () => {
        if (
          unmountedRef.current ||
          isPanelBusy() ||
          rendererErrorRef.current !== null
        ) {
          return;
        }
        void bootstrapSessionRef.current(gridSizeRef.current);
      },
      wakeForNewSession: () => {
        if (unmountedRef.current || rendererErrorRef.current !== null) {
          return;
        }
        void launchNewSessionHandlerRef.current();
      },
    });
  }, [isPanelBusy, panelId, tabInstanceId, webSupported, workspaceId]);

  const contextMenuLabels = useMemo(
    () => ({
      copy: t("contextMenu.copy"),
      paste: t("contextMenu.paste"),
      find: t("contextMenu.find"),
      clear: t("contextMenu.clear"),
    }),
    [t],
  );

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
        effectiveSettings.showResizeOverlay ||
      mountedRendererConfig.cjkFontScale !== effectiveSettings.cjkFontScale);

  const statusDotColor =
    rendererError !== null || connectionStatus === "error"
      ? theme.colors.statusDanger
      : connectionStatus === "connected" && !isResyncing && rendererReady
        ? theme.colors.statusSuccess
        : connectionStatus === "ended"
          ? theme.colors.foregroundMuted
          : theme.colors.statusWarning;

  const isCompactToolbar =
    layout.compact || (panelWidth > 0 && panelWidth < 900);
  const isNarrowToolbar = panelWidth > 0 && panelWidth < 600;

  const gpuBackendDisplay = formatGpuBackendName(gpuBackend, rendererError);
  const backendBadgeLabel = isNarrowToolbar
    ? gpuBackendDisplay
    : `${gpuBackendDisplay} · libghostty-vt`;
  const resolvedCwd = cwdLabel || workspace?.directory || "";
  const contextMetaParts: string[] = [];
  if (sessionTitle && sessionTitle !== shellLabel) {
    contextMetaParts.push(sessionTitle);
  }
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

  const retryLabel = locale.toLowerCase().startsWith("zh") ? "重试" : "Retry";

  const shouldSubscribe =
    activeSessionId !== null && rendererReady && !suspendingForReload;

  const shouldMountProvisional =
    provisionalTarget !== null && rendererReady && !suspendingForReload;

  const renderedSubscriptions: SlotSubscriptionEntry[] = [];
  if (shouldSubscribe && activeSessionId !== null) {
    renderedSubscriptions.push({
      slotId: activeSlotId,
      role: "active",
      sessionId: activeSessionId,
      sessionGen: activeSessionGen,
      subNonce: resubscribeNonce,
      statusSubNonce: activeStatusSubNonce,
      outputViewerId: activeOutputViewerId,
      statusViewerId: activeStatusViewerId,
      fromOffset: streamFromOffset,
      mode: streamMode,
    });
  }
  if (shouldMountProvisional && provisionalTarget !== null) {
    renderedSubscriptions.push({
      slotId: provisionalTarget.slotId,
      role: "staging",
      sessionId: provisionalTarget.sessionId,
      sessionGen: provisionalTarget.sessionGen,
      subNonce: provisionalTarget.subNonce,
      statusSubNonce: provisionalTarget.statusSubNonce,
      outputViewerId: provisionalTarget.outputViewerId,
      statusViewerId: provisionalTarget.statusViewerId,
      fromOffset: provisionalTarget.streamOffset,
      mode: "initial",
    });
  }

  const renderedSlotIds =
    shouldMountProvisional && provisionalTarget
      ? [activeSlotId, provisionalTarget.slotId]
      : [activeSlotId];

  return (
    <View
      onLayout={handleRootLayout}
      style={[styles.root, { backgroundColor: theme.colors.surface0 }]}
    >
      {renderedSubscriptions.map((entry) => (
        <SlotSessionSubscriber
          key={`${entry.slotId}:${entry.subNonce}`}
          slotId={entry.slotId}
          role={entry.role}
          sessionId={entry.sessionId}
          sessionGen={entry.sessionGen}
          subNonce={entry.subNonce}
          statusSubNonce={entry.statusSubNonce}
          outputViewerId={entry.outputViewerId}
          statusViewerId={entry.statusViewerId}
          fromOffset={entry.fromOffset}
          mode={entry.mode}
          onLive={handleSlotSubLive}
          onOutput={handleSlotSubOutput}
          onOutputSubStateChange={handleSlotSubOutputStateChange}
          onStatus={handleSlotSubStatus}
          onOutputSubscriptionError={handleSlotSubOutputError}
          onOutputSubscriptionClosed={handleSlotSubOutputClosed}
          onStatusSubStateChange={handleSlotSubStatusStateChange}
        />
      ))}

      <WorkspaceLaunchSubscriber
        workspaceId={workspaceId}
        onLaunchEvent={handleLaunchEvent}
        onLive={handleLaunchSubLive}
      />

      {(() => {
        const watchedIds: string[] = [];
        const seenWatched = new Set<string>();
        for (const entry of panelSessions) {
          if (entry.sessionId && !seenWatched.has(entry.sessionId)) {
            seenWatched.add(entry.sessionId);
            watchedIds.push(entry.sessionId);
          }
        }
        // R7-M1: Always include ALL unresolved saved session IDs (even for a
        // solo 1-session saved tab!) until getSessionRpc returns an authoritative answer!
        for (const unresolvedId of unresolvedSavedSessionIds) {
          if (unresolvedId && !seenWatched.has(unresolvedId)) {
            seenWatched.add(unresolvedId);
            watchedIds.push(unresolvedId);
          }
        }
        if (!hydratedBackgroundSessionsRef.current) {
          for (const savedId of pendingSavedSessionIdsRef.current) {
            if (savedId && !seenWatched.has(savedId)) {
              seenWatched.add(savedId);
              watchedIds.push(savedId);
            }
          }
        }
        if (watchedIds.length === 0) {
          return null;
        }
        return (
          <SessionWatchSubscriber
            workspaceId={workspaceId}
            sessionIds={watchedIds}
            onWatchEvent={handleSessionWatchEvent}
            onWatchStatusChange={handleSessionWatchStatusChange}
          />
        );
      })()}

      {panelSessions.length >= 2 ||
      (panelSessions.length === 1 && activeSessionId === null) ? (
        <View
          testID="ghostty-session-strip"
          accessibilityRole="tablist"
          style={[
            styles.sessionStrip,
            {
              backgroundColor: theme.colors.surface1,
              borderBottomColor: theme.colors.border,
            },
          ]}
        >
          <View style={styles.sessionStripList}>
            {panelSessions.map((entry, idx) => {
              const isActive = entry.sessionId === activeSessionId;
              const isClosing = closingSessionIds.includes(entry.sessionId);
              const isRovingFocusStop =
                isActive || (activeSessionId === null && idx === 0);
              const label =
                entry.title || entry.shell || entry.sessionId.slice(0, 8);
              const dotColor = !entry.alive
                ? theme.colors.foregroundMuted
                : isActive
                  ? theme.colors.statusSuccess
                  : theme.colors.accent;
              const handleSessionTabKeyDown = (rawEvt: {
                readonly key?: string;
                readonly preventDefault?: () => void;
                readonly stopPropagation?: () => void;
              }) => {
                const key = rawEvt?.key;
                if (key === "Enter" || key === " ") {
                  rawEvt.preventDefault?.();
                  rawEvt.stopPropagation?.();
                  if (isClosing) {
                    return;
                  }
                  if (entry.sessionId === activeSessionIdRef.current) {
                    terminalRef.current?.focus();
                  } else {
                    void handleSwitchPanelSession(entry, {
                      preservePillFocus: false,
                    });
                  }
                  return;
                }
                if (
                  key !== "ArrowLeft" &&
                  key !== "ArrowRight" &&
                  key !== "Home" &&
                  key !== "End"
                ) {
                  return;
                }
                const list = panelSessionsRef.current;
                if (list.length < 2) {
                  return;
                }
                rawEvt.preventDefault?.();
                rawEvt.stopPropagation?.();
                // R7-L4: Skip any pill currently in `closingSessionIds` BEFORE
                // calling `.focus()` or updating selected tab state so roving
                // keyboard navigation never stalls on a closing/disabled pill!
                const isSelectablePill = (
                  item: PanelSessionEntry | undefined,
                ): item is PanelSessionEntry =>
                  Boolean(
                    item && !closingSessionIdsRef.current.has(item.sessionId),
                  );
                let targetEntry: PanelSessionEntry | undefined;
                if (key === "ArrowLeft" || key === "ArrowRight") {
                  const step = key === "ArrowLeft" ? -1 : 1;
                  for (let offset = 1; offset < list.length; offset += 1) {
                    const candidate =
                      list[(idx + step * offset + list.length) % list.length];
                    if (isSelectablePill(candidate)) {
                      targetEntry = candidate;
                      break;
                    }
                  }
                } else if (key === "Home") {
                  targetEntry = list.find((item) => isSelectablePill(item));
                } else {
                  for (let i = list.length - 1; i >= 0; i -= 1) {
                    const candidate = list[i];
                    if (isSelectablePill(candidate)) {
                      targetEntry = candidate;
                      break;
                    }
                  }
                }
                if (!targetEntry || targetEntry.sessionId === entry.sessionId) {
                  return;
                }
                sessionTabRefsRef.current.get(targetEntry.sessionId)?.focus?.();
                if (targetEntry.sessionId !== activeSessionIdRef.current) {
                  void handleSwitchPanelSession(targetEntry, {
                    preservePillFocus: true,
                  });
                }
              };
              const rovingTabProps = {
                tabIndex: isRovingFocusStop ? 0 : -1,
                onKeyDown: handleSessionTabKeyDown,
              } as Record<string, unknown>;
              return (
                <View
                  key={entry.sessionId}
                  testID={`ghostty-session-pill-${entry.sessionId}`}
                  style={[
                    styles.sessionPill,
                    {
                      backgroundColor: isActive
                        ? theme.colors.surface2
                        : "transparent",
                      borderColor: isActive
                        ? theme.colors.accent
                        : theme.colors.border,
                      opacity: isClosing ? 0.5 : 1,
                    },
                  ]}
                >
                  <Pressable
                    ref={(node) => {
                      if (node) {
                        sessionTabRefsRef.current.set(
                          entry.sessionId,
                          node as unknown as { focus?: () => void },
                        );
                      } else {
                        sessionTabRefsRef.current.delete(entry.sessionId);
                      }
                    }}
                    testID={`ghostty-session-tab-${entry.sessionId}`}
                    accessibilityRole="tab"
                    accessibilityState={{
                      selected: isActive,
                      disabled: isClosing || isSwitchingSession || endingSession,
                    }}
                    accessibilityLabel={t("panel.sessions.switchSession", {
                      title: label,
                    })}
                    disabled={isClosing || isSwitchingSession || endingSession}
                    onPress={() => {
                      void handleSwitchPanelSession(entry);
                    }}
                    {...rovingTabProps}
                    style={({ pressed }) => [
                      styles.sessionPillMain,
                      { opacity: pressed ? 0.75 : 1 },
                    ]}
                  >
                    <View
                      style={[
                        styles.sessionPillDot,
                        { backgroundColor: dotColor },
                      ]}
                    />
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.sessionPillLabel,
                        {
                          color: isActive
                            ? theme.colors.foreground
                            : theme.colors.foregroundMuted,
                          fontWeight: isActive ? "600" : "500",
                        },
                      ]}
                    >
                      {label}
                    </Text>
                  </Pressable>
                  <Pressable
                    testID={`ghostty-session-close-${entry.sessionId}`}
                    accessibilityRole="button"
                    accessibilityLabel={`${t("panel.sessions.closeSession")}: ${label}`}
                    disabled={isClosing || isSwitchingSession || endingSession}
                    onPress={() => {
                      void handleClosePanelSession(entry);
                    }}
                    style={({ pressed }) => [
                      styles.sessionPillClose,
                      { opacity: pressed ? 0.65 : 1 },
                    ]}
                  >
                    <Icon
                      name="X"
                      size={11}
                      color={
                        isActive
                          ? theme.colors.foreground
                          : theme.colors.foregroundMuted
                      }
                    />
                  </Pressable>
                </View>
              );
            })}
          </View>
          <Pressable
            testID="ghostty-session-add"
            accessibilityRole="button"
            accessibilityLabel={t("panel.sessions.newSession")}
            disabled={
              isSwitchingSession || endingSession || rendererError !== null
            }
            onPress={() => {
              void handleLaunchNewSession();
            }}
            style={({ pressed }) => [
              styles.sessionStripAddButton,
              {
                borderColor: theme.colors.border,
                backgroundColor: pressed
                  ? theme.colors.surface0
                  : theme.colors.surface2,
                opacity:
                  isSwitchingSession || endingSession || rendererError !== null
                    ? 0.45
                    : 1,
              },
            ]}
          >
            <Icon name="Plus" size={12} color={theme.colors.foreground} />
          </Pressable>
        </View>
      ) : null}

      {!isMinimalMode ? (
        <View
          style={[
            styles.toolbar,
            isNarrowToolbar ? styles.toolbarNarrow : null,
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

          {!isCompactToolbar && contextMetaText ? (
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

        <View
          style={[
            styles.toolbarRight,
            isCompactToolbar ? styles.toolbarRightCompact : null,
          ]}
        >
          {!layout.compact && !isNarrowToolbar ? (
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
              isCompactToolbar ? styles.themePillCompact : null,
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
            {!isNarrowToolbar ? (
              <Text
                numberOfLines={1}
                style={[
                  styles.themePillText,
                  { color: theme.colors.foreground },
                ]}
              >
                {activeThemeLabel}
              </Text>
            ) : null}
          </Pressable>

          <ToolbarButton
            label={t("toolbar.profiles")}
            iconName="Terminal"
            compact={isCompactToolbar}
            disabled={profilesLoading || isSwitchingSession || endingSession}
            borderColor={
              profilesBarOpen || effectiveSettings.useGhosttyForPaseoTerminal
                ? theme.colors.accent
                : theme.colors.border
            }
            backgroundColor={theme.colors.surface2}
            activeBackgroundColor={theme.colors.surface0}
            textColor={
              profilesBarOpen || effectiveSettings.useGhosttyForPaseoTerminal
                ? theme.colors.accent
                : theme.colors.foreground
            }
            onPress={() => {
              void handleToggleProfilesBar();
            }}
          />

          <ToolbarButton
            label={t("toolbar.reinitRenderer")}
            iconName="RefreshCw"
            compact={isCompactToolbar}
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
            compact={isCompactToolbar}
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
            compact={isCompactToolbar}
            borderColor={theme.colors.border}
            backgroundColor={theme.colors.surface2}
            activeBackgroundColor={theme.colors.surface0}
            textColor={theme.colors.foreground}
            onPress={handleToggleSearch}
          />

          <ToolbarButton
            label={t("toolbar.copy")}
            iconName="Copy"
            compact={isCompactToolbar}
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
            compact={isCompactToolbar}
            borderColor={theme.colors.border}
            backgroundColor={theme.colors.surface2}
            activeBackgroundColor={theme.colors.surface0}
            textColor={theme.colors.foreground}
            onPress={handleClearScreen}
          />

          <ToolbarButton
            label={t("toolbar.restart")}
            iconName="RotateCw"
            compact={isCompactToolbar}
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
            compact={isCompactToolbar}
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
      ) : null}

      {!isMinimalMode && profilesBarOpen ? (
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
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("toolbar.newShell")}
              disabled={isSwitchingSession || endingSession}
              onPress={() => {
                void handleLaunchNewSession();
              }}
              style={({ pressed }) => [
                styles.tmuxChip,
                {
                  backgroundColor: pressed
                    ? theme.colors.surface0
                    : theme.colors.surface2,
                  borderColor: theme.colors.border,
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
                {t("toolbar.newShell")}
              </Text>
            </Pressable>

            {terminalProfiles.map((profile) => (
              <Pressable
                key={profile.id}
                accessibilityRole="button"
                accessibilityLabel={profile.name}
                disabled={isSwitchingSession || endingSession}
                onPress={() => {
                  void handleLaunchNewSession({
                    id: profile.id,
                    name: profile.name,
                  });
                }}
                style={({ pressed }) => [
                  styles.tmuxChip,
                  {
                    backgroundColor: pressed
                      ? theme.colors.surface0
                      : theme.colors.surface2,
                    borderColor: theme.colors.border,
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
                  {profile.name}
                </Text>
              </Pressable>
            ))}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t(
                effectiveSettings.useGhosttyForPaseoTerminal
                  ? "toolbar.paseoTakeoverOn"
                  : "toolbar.paseoTakeoverOff",
              )}
              disabled={togglingTakeover || settingsState.saving}
              onPress={() => {
                void handleTogglePaseoTakeover();
              }}
              style={({ pressed }) => [
                styles.tmuxChip,
                {
                  backgroundColor: pressed
                    ? theme.colors.surface0
                    : theme.colors.surface2,
                  borderColor: effectiveSettings.useGhosttyForPaseoTerminal
                    ? theme.colors.accent
                    : theme.colors.border,
                  opacity: togglingTakeover || settingsState.saving ? 0.5 : 1,
                },
              ]}
            >
              <Text
                style={[
                  styles.tmuxChipText,
                  {
                    color: effectiveSettings.useGhosttyForPaseoTerminal
                      ? theme.colors.accent
                      : theme.colors.foregroundMuted,
                  },
                ]}
              >
                {t(
                  effectiveSettings.useGhosttyForPaseoTerminal
                    ? "toolbar.paseoTakeoverOn"
                    : "toolbar.paseoTakeoverOff",
                )}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {!isMinimalMode && tmuxBarOpen && tmuxSessions.length > 0 ? (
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

      {inlineNotice !== null ? (
        <View
          style={[
            styles.statusBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderBottomColor:
                inlineNotice.variant === "error"
                  ? theme.colors.statusDanger
                  : inlineNotice.variant === "warning"
                    ? theme.colors.statusWarning
                    : inlineNotice.variant === "success"
                      ? theme.colors.statusSuccess
                      : theme.colors.border,
            },
          ]}
        >
          <Text
            numberOfLines={2}
            style={[
              styles.statusBannerText,
              {
                color:
                  inlineNotice.variant === "error"
                    ? theme.colors.statusDanger
                    : inlineNotice.variant === "warning"
                      ? theme.colors.statusWarning
                      : inlineNotice.variant === "success"
                        ? theme.colors.statusSuccess
                        : theme.colors.foregroundMuted,
              },
            ]}
          >
            {inlineNotice.text}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss notice"
            onPress={clearInlineNotice}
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
          <View style={styles.bannerActionsRow}>
            {retryProfileTarget !== null ? (
              <Pressable
                accessibilityRole="button"
                disabled={isSwitchingSession || endingSession}
                onPress={() => {
                  void handleLaunchNewSession({
                    id: retryProfileTarget.profileId,
                    name:
                      retryProfileTarget.profileName ??
                      retryProfileTarget.profileId,
                  });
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
                  {t("toolbar.retryProfile")}
                </Text>
              </Pressable>
            ) : null}
            {resyncExhausted && activeSessionId ? (
              <Pressable
                accessibilityRole="button"
                onPress={handleManualRetryResync}
                style={({ pressed }) => [
                  styles.bannerSecondaryButton,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: pressed
                      ? theme.colors.surface0
                      : theme.colors.surface2,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.bannerActionText,
                    { color: theme.colors.foreground },
                  ]}
                >
                  {retryLabel}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              disabled={isSwitchingSession || endingSession}
              onPress={() => {
                void handleAtomicSwitchSession();
              }}
              style={({ pressed }) => [
                retryProfileTarget !== null
                  ? styles.bannerSecondaryButton
                  : styles.bannerActionButton,
                retryProfileTarget !== null
                  ? {
                      borderColor: theme.colors.border,
                      backgroundColor: pressed
                        ? theme.colors.surface0
                        : theme.colors.surface2,
                      opacity: isSwitchingSession || endingSession ? 0.5 : 1,
                    }
                  : {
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
                  {
                    color:
                      retryProfileTarget !== null
                        ? theme.colors.foreground
                        : theme.colors.accentForeground,
                  },
                ]}
              >
                {t("toolbar.restart")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {dragOverlayActive ? (
        <View
          style={[
            styles.statusBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderBottomColor: theme.colors.accent,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[styles.statusBannerText, { color: theme.colors.accent }]}
          >
            {t("status.dropFilesHint")}
          </Text>
        </View>
      ) : null}

      <View
        style={[
          styles.terminalSurfaceHost,
          { backgroundColor: theme.colors.surface0 },
        ]}
      >
        {renderedSlotIds.map((slotId) => {
          const isStaging =
            provisionalTarget !== null && slotId === provisionalTarget.slotId;
          return (
            <View
              key={slotId}
              pointerEvents={isStaging ? "none" : "auto"}
              style={isStaging ? styles.stagingSlotHost : styles.activeSlotHost}
            >
              <GhosttyWebTerminalCanvas
                key={slotId}
                ref={getSlotRefCallback(slotId)}
                autoFocus={!isStaging}
                sessionEpoch={
                  isStaging
                    ? `staging:${slotId}`
                    : `${activeSessionId ?? "none"}:${activeSessionGen}`
                }
                settings={effectiveSettings}
                paseoThemeColors={theme.colors}
                themeOverride={tabState.themeOverride}
                fontReloadKey={fontReloadKey}
                contextMenuLabels={contextMenuLabels}
                loadFonts={loadHostFonts}
                onConnect={(info) => {
                  handleSlotConnect(slotId, info);
                }}
                onSendInput={(data, meta) =>
                  handleSlotSendInput(slotId, data, meta)
                }
                onResize={(cols, rows) => {
                  handleSlotResize(slotId, cols, rows);
                }}
                onBackendChange={(backend) => {
                  handleSlotBackendChange(slotId, backend);
                }}
                onRendererReady={(backend) => {
                  handleSlotRendererReady(slotId, backend);
                }}
                onRendererError={(backend, message) => {
                  handleSlotRendererError(slotId, backend, message);
                }}
                onRendererContextLost={(reason) =>
                  handleSlotRendererContextLost(slotId, reason)
                }
                onSurfaceWidthChange={(width) => {
                  handleSlotSurfaceWidthChange(slotId, width);
                }}
                onFontWarning={(missing) => {
                  handleSlotFontWarning(slotId, missing);
                }}
                onFontsLoadingChange={(loading) => {
                  handleSlotFontsLoadingChange(slotId, loading);
                }}
                onFontsApplied={isStaging ? undefined : handleFontsApplied}
                onFontsDisposed={handleFontsDisposed}
                onRendererFontsChange={handleRendererFontsChange}
                onFontScaleOverridesChange={
                  isStaging
                    ? undefined
                    : () => {
                        reloadRendererSurface();
                      }
                }
                onImportFiles={
                  isStaging
                    ? undefined
                    : (payload) => {
                        void handleImportFiles(payload);
                      }
                }
                onDragActiveChange={
                  isStaging ? undefined : setDragOverlayActive
                }
              />
            </View>
          );
        })}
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
  toolbarNarrow: {
    paddingHorizontal: 8,
    gap: 6,
  },
  toolbarLeft: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minWidth: 0,
    overflow: "hidden",
  },
  toolbarRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  toolbarRightCompact: {
    gap: 4,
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
    flexShrink: 1,
    minWidth: 0,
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
  themePillCompact: {
    paddingHorizontal: 6,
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
  toolbarButtonCompact: {
    paddingHorizontal: 6,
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
  bannerActionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  bannerSecondaryButton: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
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
  sessionStrip: {
    height: 28,
    minHeight: 28,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 6,
    gap: 6,
    borderBottomWidth: 1,
    flexShrink: 0,
  },
  sessionStripList: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    overflow: "scroll",
  },
  sessionPill: {
    height: 22,
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 6,
    borderWidth: 1,
    paddingLeft: 7,
    paddingRight: 3,
    gap: 4,
    maxWidth: 180,
    flexShrink: 0,
  },
  sessionPillMain: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minWidth: 0,
    flexShrink: 1,
    paddingVertical: 2,
  },
  sessionPillDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  sessionPillLabel: {
    fontSize: 11,
    lineHeight: 14,
  },
  sessionPillClose: {
    padding: 2,
    borderRadius: 4,
    flexShrink: 0,
  },
  sessionStripAddButton: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  terminalSurfaceHost: {
    position: "relative",
    flex: 1,
    width: "100%",
    height: "100%",
    minWidth: 0,
    minHeight: 0,
    overflow: "hidden",
  },
  activeSlotHost: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    opacity: 1,
  },
  stagingSlotHost: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    opacity: 0,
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
