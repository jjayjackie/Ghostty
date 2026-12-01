import crypto from "node:crypto";
import {
  formatStreamRecoveryError,
  type ConfirmHandoverOutput,
  type CreateSessionOutput,
  type GetSessionOutput,
  type PtyBackend,
  type ResizeSessionOutput,
  type SessionStatusEvent,
  type SessionSummary,
  type SessionWatchEvent,
  type StreamSubscribeMode,
  type WorkspaceSessionsEvent,
  type WriteInputOutput,
} from "../shared/contracts";
import {
  STREAM_FLAG_CATCHUP,
  STREAM_FLAG_INITIAL,
  STREAM_FLAG_PRIMARY_VIEWER,
  STREAM_FLAG_REPLAY,
  STREAM_FLAG_REPLAY_END,
  STREAM_FLAG_SESSION_ALIVE,
  STREAM_FLAG_SESSION_EXITED,
  STREAM_FLAG_STARTUP_PROBE,
  encodeStreamFrame,
} from "../shared/stream-frame";
import {
  PYTHON_CLOSE_WATCHDOG_MS,
  PYTHON_FORCE_CLOSE_WATCHDOG_MS,
  spawnPty,
  type PtyProcess,
  type PtySpawner,
} from "./pty-adapter";

export const DEFAULT_MAX_SESSIONS = 32;
export const DEFAULT_MAX_REPLAY_BYTES = 1024 * 1024; // 1 MiB
export const MAX_CONFIGURED_REPLAY_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_EXITED_SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_DETACHED_SESSION_TTL_MS = 15 * 60 * 1000; // 15 minutes (legacy exported constant)
export const DEFAULT_UNWATCHED_DETACHED_SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes (survives Paseo cap:3 tab eviction, R3-H1)
export const DEFAULT_TAB_OWNERSHIP_LEASE_TTL_MS = 15 * 60 * 1000; // 15 minutes durable per-tab lease across LRU unmounts & watch drops (R6-H1)
export const MAX_TAB_OWNERSHIP_LEASE_TTL_MS = 3_600_000; // 60 minutes max tab ownership lease
export const MAX_TAB_OWNERSHIP_LEASES = 512;
export const DEFAULT_SESSION_RESERVATION_MS = 15 * 1000; // 15 seconds newly-created attach grace before orphan cleanup (R2-H3)
export const DEFAULT_MIN_DETACHED_EVICTION_AGE_MS = 30 * 1000; // 30 seconds
export const DEFAULT_EVICTION_WAIT_TIMEOUT_MS = 2500; // 2.5 seconds
export const DEFAULT_MAX_SUBSCRIBER_QUEUE_CHUNKS = 512;
export const DEFAULT_MAX_SUBSCRIBER_QUEUE_BYTES = 2 * 1024 * 1024; // 2 MiB payload cap (fits full 2 MiB replay cleanly)
export const DEFAULT_CLOSE_SIGTERM_DELAY_MS = 1500;
export const DEFAULT_CLOSE_SIGKILL_DELAY_MS = 1500;
export const DEFAULT_DISPOSE_TIMEOUT_MS = 5000;
export const STATUS_CLOSE_DRAIN_MS = 1000;
const DISPOSE_SIGKILL_DELAY_MS = 1000;
const CLOSE_SUBSCRIBER_FLUSH_TIMEOUT_MS = 1000;
const REPLAY_COALESCE_THRESHOLD = 64;
const REPLAY_COALESCE_CHUNK_BYTES = 32 * 1024;
const MAX_PENDING_INITIAL_ACKS = 16;
const MAX_ACCEPTED_REPLY_IDS = 512;
const MAX_STARTUP_PROBE_BYTES = 65536;
const earlyExitTextDecoder = new TextDecoder("utf-8", { fatal: false });

export interface DisposeAllResult {
  readonly closed: number;
  readonly timedOut: number;
}

export interface SessionManagerOptions {
  spawner?: PtySpawner;
  maxSessions?: number;
  defaultMaxReplayBytes?: number;
  exitedSessionTtlMs?: number;
  detachedSessionTtlMs?: number;
  unwatchedDetachedSessionTtlMs?: number;
  tabOwnershipLeaseTtlMs?: number;
  sessionReservationMs?: number;
  minDetachedEvictionAgeMs?: number;
  evictionWaitTimeoutMs?: number;
  maxSubscriberQueueChunks?: number;
  maxSubscriberQueueBytes?: number;
  closeSigtermDelayMs?: number;
  closeSigkillDelayMs?: number;
  statusCloseDrainMs?: number;
  now?: () => number;
}

export interface CreateSessionParams {
  workspaceId: string;
  cwd: string;
  shell: string;
  command?: string;
  args?: readonly string[];
  cols: number;
  rows: number;
  env?: NodeJS.ProcessEnv;
  extraEnv?: Readonly<Record<string, string>>;
  authoritativeEnv?: Readonly<Record<string, string>>;
  initialInput?: string | null;
  title?: string | null;
  ownerPanelId?: string | null;
  maxReplayBytes?: number;
  tmuxSession?: string | null;
  replaceSessionId?: string;
  preferredBackend?: PtyBackend | "auto";
  shouldAbort?: () => boolean;
  deadlineAt?: number;
}

export interface CreateSessionReadyOptions {
  readyTimeoutMs?: number;
  earlyExitWindowMs?: number;
  shouldAbort?: () => boolean;
  deadlineAt?: number;
}

export interface SubscribeOutputOptions {
  fromOffset: number;
  mode?: StreamSubscribeMode;
  viewerId?: string;
  push: (chunk: Uint8Array) => Promise<void>;
  signal: AbortSignal;
}

export interface SubscribeStatusOptions {
  viewerId?: string;
  push: (event: SessionStatusEvent) => Promise<void>;
  signal: AbortSignal;
}

export interface SubscribeWorkspaceSessionsOptions {
  push: (event: WorkspaceSessionsEvent) => Promise<void>;
  signal: AbortSignal;
}

export interface SubscribeSessionWatchOptions {
  push: (event: SessionWatchEvent) => Promise<void>;
  signal: AbortSignal;
}

export type RingReadResult =
  | {
      readonly ok: true;
      readonly chunks: Uint8Array[];
      readonly nextOffset: number;
    }
  | {
      readonly ok: false;
      readonly startOffset: number;
      readonly endOffset: number;
    };

interface QueuedStreamFrame {
  readonly frame: Uint8Array;
  readonly payloadBytes: number;
  readonly endOffset: number;
}

interface OutputSubscriber {
  readonly id: number;
  readonly streamGeneration: number;
  readonly viewerId: string | null;
  queue: QueuedStreamFrame[];
  queuedBytes: number;
  lastDeliveredOffset: number;
  enqueuedEndOffset: number;
  initializing: boolean;
  closingAfterDrain: boolean;
  closeFlushTimer: ReturnType<typeof setTimeout> | null;
  draining: boolean;
  closed: boolean;
  settled: boolean;
  push: (chunk: Uint8Array) => Promise<void>;
  signal: AbortSignal;
  onAbort: () => void;
  resolveLifecycle: () => void;
  rejectLifecycle: (error: Error) => void;
}

interface StatusSubscriber {
  readonly viewerId: string | null;
  queue: SessionStatusEvent[];
  closingAfterDrain: boolean;
  closeDrainTimer: ReturnType<typeof setTimeout> | null;
  draining: boolean;
  closed: boolean;
  settled: boolean;
  push: (event: SessionStatusEvent) => Promise<void>;
  signal: AbortSignal;
  onAbort: () => void;
  resolveLifecycle: () => void;
}

interface WorkspaceSessionWatcher {
  readonly workspaceId: string;
  dirty: boolean;
  draining: boolean;
  closed: boolean;
  settled: boolean;
  push: (event: WorkspaceSessionsEvent) => Promise<void>;
  signal: AbortSignal;
  onAbort: () => void;
  resolveLifecycle: () => void;
}

interface SessionWatchSubscriber {
  readonly workspaceId: string;
  readonly sessionIds: ReadonlySet<string>;
  readonly watchedSessions: Set<ManagedSession>;
  readonly queue: SessionWatchEvent[];
  draining: boolean;
  closed: boolean;
  settled: boolean;
  push: (event: SessionWatchEvent) => Promise<void>;
  signal: AbortSignal;
  onAbort: () => void;
  resolveLifecycle: () => void;
}

interface TabOwnershipLease {
  readonly key: string;
  readonly workspaceId: string;
  readonly tabId: string;
  readonly sessionIds: Set<string>;
  expiresAt: number;
}

interface ClosingProcessEntry {
  readonly pty: PtyProcess;
  readonly timers: Set<ReturnType<typeof setTimeout>>;
  readonly donePromise: Promise<void>;
  readonly resolveDone: () => void;
  disposeExit: () => void;
  exited: boolean;
}

interface ManagedSession {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly cwd: string;
  readonly shell: string;
  title: string | null;
  ownerPanelId: string | null;
  readonly backend: PtyBackend;
  readonly createdAt: number;
  readonly maxReplayBytes: number;
  readonly tmuxSession: string | null;
  readonly pty: PtyProcess;
  readonly replayBuffer: ReplayRingBuffer;
  readonly outputSubscribers: Set<OutputSubscriber>;
  readonly statusSubscribers: Set<StatusSubscriber>;
  watchRefs: number;
  primarySubscriberId: number | null;
  initialAttachCompleted: boolean;
  readonly pendingInitialAcks: Map<number, number>;
  readonly acceptedReplyIds: Set<string>;
  cols: number;
  rows: number;
  alive: boolean;
  provisional: boolean;
  exitCode: number | null;
  exitedAt: number | null;
  detachedAt: number | null;
  reservedUntil: number;
  gcTimer: ReturnType<typeof setTimeout> | null;
  detachTimer: ReturnType<typeof setTimeout> | null;
  disposeDataListener: () => void;
  disposeExitListener: () => void;
}

function copyUint8Array(source: Uint8Array): Uint8Array {
  const copy = new Uint8Array(source.byteLength);
  copy.set(source);
  return copy;
}

function coalesceReplayChunks(chunks: readonly Uint8Array[]): Uint8Array[] {
  if (chunks.length <= REPLAY_COALESCE_THRESHOLD) {
    return [...chunks];
  }
  const merged: Uint8Array[] = [];
  let bucket: Uint8Array[] = [];
  let bucketBytes = 0;

  const flushBucket = (): void => {
    if (bucket.length === 0) return;
    if (bucket.length === 1) {
      merged.push(bucket[0]);
    } else {
      const combined = new Uint8Array(bucketBytes);
      let offset = 0;
      for (const item of bucket) {
        combined.set(item, offset);
        offset += item.byteLength;
      }
      merged.push(combined);
    }
    bucket = [];
    bucketBytes = 0;
  };

  for (const chunk of chunks) {
    if (bucketBytes > 0 && bucketBytes + chunk.byteLength > REPLAY_COALESCE_CHUNK_BYTES) {
      flushBucket();
    }
    bucket.push(chunk);
    bucketBytes += chunk.byteLength;
  }
  flushBucket();
  return merged;
}

/**
 * Converts the user-facing `scrollbackMb` setting (1..100 MB client scrollback)
 * into a bounded server-side replay buffer byte limit (1..2 MiB).
 */
export function scrollbackMbToReplayBytes(scrollbackMb: number): number {
  if (!Number.isFinite(scrollbackMb)) {
    return DEFAULT_MAX_REPLAY_BYTES;
  }
  const bytes = Math.floor(scrollbackMb * 1024 * 1024);
  return Math.min(MAX_CONFIGURED_REPLAY_BYTES, Math.max(DEFAULT_MAX_REPLAY_BYTES, bytes));
}

/**
 * Bounded circular byte buffer storing recent PTY output chunks in FIFO order
 * while tracking monotonic byte offsets (`startOffset`..`endOffset`) for exact
 * reconnect resume and gap detection.
 */
export class ReplayRingBuffer {
  readonly maxBytes: number;
  private chunks: Uint8Array[] = [];
  private totalBytes = 0;
  private nextEndOffset = 0;

  constructor(maxBytes: number = DEFAULT_MAX_REPLAY_BYTES) {
    if (!Number.isFinite(maxBytes) || maxBytes < 1) {
      throw new RangeError(`ReplayRingBuffer maxBytes must be a positive number, got ${maxBytes}`);
    }
    this.maxBytes = Math.floor(maxBytes);
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  get chunkCount(): number {
    return this.chunks.length;
  }

  get endOffset(): number {
    return this.nextEndOffset;
  }

  get startOffset(): number {
    return this.nextEndOffset - this.totalBytes;
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;

    this.nextEndOffset += chunk.byteLength;

    if (chunk.byteLength >= this.maxBytes) {
      const start = chunk.byteLength - this.maxBytes;
      const tail = copyUint8Array(chunk.subarray(start));
      this.chunks = [tail];
      this.totalBytes = tail.byteLength;
      return;
    }

    const copy = copyUint8Array(chunk);
    this.chunks.push(copy);
    this.totalBytes += copy.byteLength;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const oldest = this.chunks[0];
      const excess = this.totalBytes - this.maxBytes;
      if (oldest.byteLength <= excess) {
        this.chunks.shift();
        this.totalBytes -= oldest.byteLength;
      } else {
        const trimmed = copyUint8Array(oldest.subarray(excess));
        this.chunks[0] = trimmed;
        this.totalBytes -= excess;
      }
    }
  }

  readFromOffset(fromOffset: number): RingReadResult {
    const startOffset = this.startOffset;
    const endOffset = this.endOffset;

    if (
      !Number.isSafeInteger(fromOffset) ||
      fromOffset < startOffset ||
      fromOffset > endOffset
    ) {
      return { ok: false, startOffset, endOffset };
    }

    if (fromOffset === endOffset) {
      return { ok: true, chunks: [], nextOffset: endOffset };
    }

    let skip = fromOffset - startOffset;
    const out: Uint8Array[] = [];

    for (const chunk of this.chunks) {
      if (skip >= chunk.byteLength) {
        skip -= chunk.byteLength;
        continue;
      }
      if (skip > 0) {
        out.push(copyUint8Array(chunk.subarray(skip)));
        skip = 0;
      } else {
        out.push(copyUint8Array(chunk));
      }
    }

    return { ok: true, chunks: out, nextOffset: endOffset };
  }

  snapshot(): Uint8Array[] {
    return this.chunks.map((chunk) => copyUint8Array(chunk));
  }

  clear(): void {
    this.chunks = [];
    this.totalBytes = 0;
  }
}

export class SessionManager {
  private readonly spawner: PtySpawner;
  private readonly maxSessions: number;
  private readonly defaultMaxReplayBytes: number;
  private readonly exitedSessionTtlMs: number;
  private readonly detachedSessionTtlMs: number;
  private readonly tabOwnershipLeaseTtlMs: number;
  private readonly sessionReservationMs: number;
  private readonly minDetachedEvictionAgeMs: number;
  private readonly evictionWaitTimeoutMs: number;
  private readonly maxSubscriberQueueChunks: number;
  private readonly maxSubscriberQueueBytes: number;
  private readonly closeSigtermDelayMs: number;
  private readonly closeSigkillDelayMs: number;
  private readonly statusCloseDrainMs: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly workspaceWatchers = new Map<string, Set<WorkspaceSessionWatcher>>();
  private readonly sessionWatchers = new Map<string, Set<SessionWatchSubscriber>>();
  private readonly activeSessionWatches = new Set<SessionWatchSubscriber>();
  private readonly tabLeases = new Map<string, TabOwnershipLease>();
  private readonly closingProcesses = new Set<ClosingProcessEntry>();
  private readonly disposeWaiters = new Set<() => void>();
  private tabLeaseExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private createAdmissionTail: Promise<void> = Promise.resolve();
  private disposed = false;
  private nextSubscriberId = 0;
  private nextStreamGeneration = 0;

  constructor(options?: SessionManagerOptions) {
    this.spawner = options?.spawner ?? spawnPty;
    this.maxSessions = Math.max(1, Math.floor(options?.maxSessions ?? DEFAULT_MAX_SESSIONS));
    this.defaultMaxReplayBytes = Math.max(
      1,
      Math.floor(options?.defaultMaxReplayBytes ?? DEFAULT_MAX_REPLAY_BYTES),
    );
    this.exitedSessionTtlMs =
      options?.exitedSessionTtlMs === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : Math.max(0, Math.floor(options?.exitedSessionTtlMs ?? DEFAULT_EXITED_SESSION_TTL_MS));
    const resolvedDetachedTtl =
      options?.unwatchedDetachedSessionTtlMs ??
      options?.detachedSessionTtlMs ??
      DEFAULT_UNWATCHED_DETACHED_SESSION_TTL_MS;
    this.detachedSessionTtlMs =
      resolvedDetachedTtl === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : Math.max(0, Math.floor(resolvedDetachedTtl));
    this.tabOwnershipLeaseTtlMs = Math.max(
      1,
      Math.min(
        MAX_TAB_OWNERSHIP_LEASE_TTL_MS,
        Math.floor(options?.tabOwnershipLeaseTtlMs ?? DEFAULT_TAB_OWNERSHIP_LEASE_TTL_MS),
      ),
    );
    this.sessionReservationMs = Math.max(
      0,
      Math.floor(options?.sessionReservationMs ?? DEFAULT_SESSION_RESERVATION_MS),
    );
    this.minDetachedEvictionAgeMs = Math.max(
      0,
      Math.floor(options?.minDetachedEvictionAgeMs ?? DEFAULT_MIN_DETACHED_EVICTION_AGE_MS),
    );
    this.evictionWaitTimeoutMs = Math.max(
      0,
      Math.floor(options?.evictionWaitTimeoutMs ?? DEFAULT_EVICTION_WAIT_TIMEOUT_MS),
    );
    this.maxSubscriberQueueChunks = Math.max(
      1,
      Math.floor(options?.maxSubscriberQueueChunks ?? DEFAULT_MAX_SUBSCRIBER_QUEUE_CHUNKS),
    );
    this.maxSubscriberQueueBytes = Math.max(
      1,
      Math.floor(options?.maxSubscriberQueueBytes ?? DEFAULT_MAX_SUBSCRIBER_QUEUE_BYTES),
    );
    this.closeSigtermDelayMs = Math.max(
      0,
      Math.floor(options?.closeSigtermDelayMs ?? DEFAULT_CLOSE_SIGTERM_DELAY_MS),
    );
    this.closeSigkillDelayMs = Math.max(
      0,
      Math.floor(options?.closeSigkillDelayMs ?? DEFAULT_CLOSE_SIGKILL_DELAY_MS),
    );
    this.statusCloseDrainMs = Math.max(
      0,
      Math.floor(options?.statusCloseDrainMs ?? STATUS_CLOSE_DRAIN_MS),
    );
    this.now = options?.now ?? (() => Date.now());
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  get activeSessionCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.alive) count++;
    }
    return count;
  }

  get closingProcessCount(): number {
    return this.closingProcesses.size;
  }

  getWorkspaceWatcherCount(workspaceId: string): number {
    const normalized = workspaceId.trim();
    return this.workspaceWatchers.get(normalized)?.size ?? 0;
  }

  getSessionWatchRefCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.watchRefs ?? 0;
  }

  hasActiveTabLease(sessionId: string): boolean {
    this.pruneExpiredTabLeases();
    return this.hasActiveTabLeaseNoPrune(sessionId);
  }

  getActiveTabLeaseCount(): number {
    this.pruneExpiredTabLeases();
    return this.tabLeases.size;
  }

  private hasActiveTabLeaseNoPrune(sessionId: string): boolean {
    for (const lease of this.tabLeases.values()) {
      if (lease.sessionIds.has(sessionId)) {
        return true;
      }
    }
    return false;
  }

  private rearmDetachIfUnowned(sessionId: string): void {
    if (this.disposed) return;
    const session = this.sessions.get(sessionId);
    if (
      session &&
      session.alive &&
      session.outputSubscribers.size === 0 &&
      session.watchRefs === 0 &&
      !this.hasActiveTabLeaseNoPrune(sessionId) &&
      !this.isWorkspaceWatched(session.workspaceId)
    ) {
      session.detachedAt = this.now();
      this.scheduleDetachTimer(session);
    }
  }

  private clearTabLeaseExpiryTimer(): void {
    if (this.tabLeaseExpiryTimer !== null) {
      clearTimeout(this.tabLeaseExpiryTimer);
      this.tabLeaseExpiryTimer = null;
    }
  }

  private rescheduleTabLeaseExpiryTimer(): void {
    this.clearTabLeaseExpiryTimer();
    if (this.disposed || this.tabLeases.size === 0) {
      return;
    }
    let earliest = Number.POSITIVE_INFINITY;
    for (const lease of this.tabLeases.values()) {
      if (lease.expiresAt < earliest) {
        earliest = lease.expiresAt;
      }
    }
    if (!Number.isFinite(earliest)) {
      return;
    }
    const delayMs = Math.max(1, earliest - this.now());
    const timer = setTimeout(() => {
      this.tabLeaseExpiryTimer = null;
      this.pruneExpiredTabLeases();
    }, delayMs);
    timer.unref?.();
    this.tabLeaseExpiryTimer = timer;
  }

  private pruneExpiredTabLeases(): void {
    if (this.tabLeases.size === 0) {
      this.clearTabLeaseExpiryTimer();
      return;
    }
    const currentNow = this.now();
    const expiredSessionIds = new Set<string>();
    let removedAny = false;
    for (const [key, lease] of [...this.tabLeases.entries()]) {
      if (currentNow >= lease.expiresAt || lease.sessionIds.size === 0) {
        this.tabLeases.delete(key);
        removedAny = true;
        for (const sid of lease.sessionIds) {
          expiredSessionIds.add(sid);
        }
      }
    }
    if (removedAny) {
      this.rescheduleTabLeaseExpiryTimer();
      for (const sid of expiredSessionIds) {
        this.rearmDetachIfUnowned(sid);
      }
    }
  }

  private removeSessionFromAllTabLeases(sessionId: string): void {
    if (this.tabLeases.size === 0) return;
    let changed = false;
    for (const [key, lease] of [...this.tabLeases.entries()]) {
      if (lease.sessionIds.delete(sessionId)) {
        changed = true;
        if (lease.sessionIds.size === 0) {
          this.tabLeases.delete(key);
        }
      }
    }
    if (changed) {
      this.rescheduleTabLeaseExpiryTimer();
    }
  }

  /**
   * R6-H1: Renews a durable per-tab ownership lease over live sessions in `workspaceId`.
   * Strictly enforces workspace isolation, cancels `detachTimer` for leased sessions,
   * and re-arms `detachTimer` for any previously leased session dropped from `sessionIds`
   * if it now has zero active subscribers, watchers, or other tab leases.
   */
  renewTabOwnership(
    workspaceId: string,
    tabId: string,
    sessionIds: readonly string[],
    ttlMs?: number,
  ): { readonly ok: boolean; readonly leasedSessionIds: string[] } {
    if (this.disposed) {
      return { ok: false, leasedSessionIds: [] };
    }
    const normalizedWorkspace = workspaceId.trim();
    const normalizedTabId = tabId.trim();
    if (!normalizedWorkspace || !normalizedTabId) {
      return { ok: false, leasedSessionIds: [] };
    }

    this.pruneExpiredTabLeases();

    const effectiveTtl =
      ttlMs !== undefined && Number.isFinite(ttlMs)
        ? Math.max(1, Math.min(MAX_TAB_OWNERSHIP_LEASE_TTL_MS, Math.floor(ttlMs)))
        : this.tabOwnershipLeaseTtlMs;
    const key = `${normalizedWorkspace}\0${normalizedTabId}`;
    const prev = this.tabLeases.get(key);

    const nextSet = new Set<string>();
    for (const rawId of sessionIds) {
      const sid = rawId.trim();
      if (!sid) continue;
      const session = this.sessions.get(sid);
      if (session && session.workspaceId.trim() === normalizedWorkspace) {
        nextSet.add(sid);
        if (nextSet.size >= 16) break;
      }
    }

    const droppedIds = new Set<string>();
    if (prev) {
      for (const oldSid of prev.sessionIds) {
        if (!nextSet.has(oldSid)) {
          droppedIds.add(oldSid);
        }
      }
    }

    if (nextSet.size === 0) {
      this.tabLeases.delete(key);
    } else {
      if (prev) {
        this.tabLeases.delete(key);
      } else if (this.tabLeases.size >= MAX_TAB_OWNERSHIP_LEASES) {
        const oldestKey = this.tabLeases.keys().next().value;
        if (oldestKey !== undefined) {
          const evicted = this.tabLeases.get(oldestKey);
          this.tabLeases.delete(oldestKey);
          if (evicted) {
            for (const sid of evicted.sessionIds) {
              droppedIds.add(sid);
            }
          }
        }
      }

      const expiresAt = this.now() + effectiveTtl;
      this.tabLeases.set(key, {
        key,
        workspaceId: normalizedWorkspace,
        tabId: normalizedTabId,
        sessionIds: nextSet,
        expiresAt,
      });

      for (const sid of nextSet) {
        const session = this.sessions.get(sid);
        if (session && session.alive) {
          session.detachedAt = null;
          this.clearDetachTimer(session);
        }
      }
    }

    this.rescheduleTabLeaseExpiryTimer();
    for (const sid of droppedIds) {
      this.rearmDetachIfUnowned(sid);
    }

    return {
      ok: true,
      leasedSessionIds: [...nextSet],
    };
  }

  /**
   * R6-H1: Releases specific `sessionIds` (or all sessions) leased by `(workspaceId, tabId)`
   * and immediately re-arms `detachTimer` for any newly unowned live sessions.
   */
  releaseTabOwnership(
    workspaceId: string,
    tabId: string,
    sessionIds?: readonly string[],
  ): boolean {
    if (this.disposed) {
      return false;
    }
    const normalizedWorkspace = workspaceId.trim();
    const normalizedTabId = tabId.trim();
    if (!normalizedWorkspace || !normalizedTabId) {
      return false;
    }

    this.pruneExpiredTabLeases();
    const key = `${normalizedWorkspace}\0${normalizedTabId}`;
    const existing = this.tabLeases.get(key);
    if (!existing) {
      return true;
    }

    const releasedIds = new Set<string>();
    if (sessionIds === undefined) {
      for (const sid of existing.sessionIds) {
        releasedIds.add(sid);
      }
      this.tabLeases.delete(key);
    } else {
      for (const rawId of sessionIds) {
        const sid = rawId.trim();
        if (sid && existing.sessionIds.delete(sid)) {
          releasedIds.add(sid);
        }
      }
      if (existing.sessionIds.size === 0) {
        this.tabLeases.delete(key);
      }
    }

    this.rescheduleTabLeaseExpiryTimer();
    for (const sid of releasedIds) {
      this.rearmDetachIfUnowned(sid);
    }
    return true;
  }

  private isWorkspaceWatched(workspaceId: string): boolean {
    const watchers = this.workspaceWatchers.get(workspaceId.trim());
    return watchers !== undefined && watchers.size > 0;
  }

  async createSession(params: CreateSessionParams): Promise<CreateSessionOutput> {
    const { created, session } = await this.admitAndSpawnSession(params, false);
    if (
      session.alive &&
      typeof params.initialInput === "string" &&
      params.initialInput.length > 0 &&
      !params.initialInput.includes("\0")
    ) {
      try {
        session.pty.write(params.initialInput);
      } catch {
        // Ignore early write failure on direct create
      }
    }
    return created;
  }

  /**
   * Spawns a session and verifies startup readiness before returning:
   * - serializes capacity admission and awaits single-victim exit before spawning (R4-M5)
   * - blocks late creates synchronously on `disposed` before & after `waitReady()` (R4-M4)
   * - awaits backend `waitReady()` (e.g. Python bridge `O_CLOEXEC` exec handshake)
   * - rejects ANY exit (including exit code 0!) occurring before readiness settles (R4-H1)
   */
  async createSessionReady(
    params: CreateSessionParams,
    options?: CreateSessionReadyOptions,
  ): Promise<CreateSessionOutput> {
    const shouldAbort = options?.shouldAbort ?? params.shouldAbort;
    const deadlineAt = options?.deadlineAt ?? params.deadlineAt;
    const assertNotAborted = (): void => {
      if (this.disposed) {
        throw new Error("Plugin is shutting down");
      }
      if (shouldAbort?.() || (deadlineAt !== undefined && this.now() >= deadlineAt)) {
        throw new Error("Session creation cancelled or deadline exceeded");
      }
    };

    const { created, session } = await this.admitAndSpawnSession(params, true, {
      shouldAbort,
      deadlineAt,
    });

    const configuredReadyTimeoutMs = options?.readyTimeoutMs ?? 3000;
    const readyTimeoutMs =
      deadlineAt !== undefined
        ? Math.max(1, Math.min(configuredReadyTimeoutMs, deadlineAt - this.now()))
        : configuredReadyTimeoutMs;
    const earlyExitWindowMs = Math.max(0, options?.earlyExitWindowMs ?? 30);

    try {
      assertNotAborted();
      if (typeof session.pty.waitReady === "function") {
        await session.pty.waitReady(readyTimeoutMs);
      }

      if (this.disposed || !this.sessions.has(created.sessionId)) {
        this.terminateLateOrOrphanedSession(session);
        throw new Error(
          this.disposed ? "Plugin is shutting down" : "Session closed before startup completed",
        );
      }
      assertNotAborted();

      if (
        session.alive &&
        typeof params.initialInput === "string" &&
        params.initialInput.length > 0 &&
        !params.initialInput.includes("\0")
      ) {
        try {
          session.pty.write(params.initialInput);
        } catch {
          // Ignore initial input write race
        }
      }

      if (earlyExitWindowMs > 0 && session.alive) {
        const effectiveEarlyExitMs =
          deadlineAt !== undefined
            ? Math.max(0, Math.min(earlyExitWindowMs, deadlineAt - this.now()))
            : earlyExitWindowMs;
        if (effectiveEarlyExitMs > 0) {
          await new Promise<void>((resolve) => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | null = null;
            let disposeWatch: () => void = () => {};
            let disposeShutdownWatch: () => void = () => {};
            const finish = (): void => {
              if (settled) return;
              settled = true;
              if (timer !== null) {
                clearTimeout(timer);
                timer = null;
              }
              disposeWatch();
              disposeShutdownWatch();
              resolve();
            };
            timer = setTimeout(finish, effectiveEarlyExitMs);
            timer.unref?.();
            disposeWatch = session.pty.onExit(() => finish());
            disposeShutdownWatch = this.registerDisposeWaiter(finish);
          });
        }
      }

      assertNotAborted();
    } catch (err) {
      session.provisional = false;
      if (this.sessions.has(created.sessionId)) {
        this.close(created.sessionId);
      } else {
        this.terminateLateOrOrphanedSession(session);
      }
      throw err;
    }

    session.provisional = false;

    if (this.disposed || !this.sessions.has(created.sessionId)) {
      this.terminateLateOrOrphanedSession(session);
      throw new Error(
        this.disposed ? "Plugin is shutting down" : "Session closed before startup completed",
      );
    }

    // R4-H1: Reject ANY exit (including exit code 0!) occurring before readiness settles.
    if (!session.alive) {
      const exitCode = session.exitCode ?? 0;
      let earlyOutputSnippet = "";
      try {
        const snapshot = session.replayBuffer.snapshot();
        if (snapshot.length > 0) {
          let total = 0;
          for (const chunk of snapshot) total += chunk.byteLength;
          const merged = new Uint8Array(Math.min(total, 512));
          let written = 0;
          for (const chunk of snapshot) {
            if (written >= merged.byteLength) break;
            const take = Math.min(chunk.byteLength, merged.byteLength - written);
            merged.set(chunk.subarray(0, take), written);
            written += take;
          }
          earlyOutputSnippet = earlyExitTextDecoder.decode(merged).trim();
        }
      } catch {
        // Ignore diagnostic decode issues
      }
      this.purgeSession(session);
      if (params.tmuxSession) {
        if (/duplicate session/i.test(earlyOutputSnippet)) {
          throw new Error(
            `Failed to create tmux session ${params.tmuxSession}: duplicate session (exit code ${exitCode})`,
          );
        }
        throw new Error(
          `Failed to attach tmux session ${params.tmuxSession} (exit code ${exitCode})`,
        );
      }
      throw new Error(`Shell exited immediately with code ${exitCode}`);
    }

    return {
      ...created,
      ready: true,
    };
  }

  private async runSerializedAdmission<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.createAdmissionTail;
    let release!: () => void;
    this.createAdmissionTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async admitAndSpawnSession(
    params: CreateSessionParams,
    provisional: boolean,
    guard?: { readonly shouldAbort?: () => boolean; readonly deadlineAt?: number },
  ): Promise<{ readonly created: CreateSessionOutput; readonly session: ManagedSession }> {
    const shouldAbort = guard?.shouldAbort ?? params.shouldAbort;
    const deadlineAt = guard?.deadlineAt ?? params.deadlineAt;
    const assertAdmissionActive = (): void => {
      if (this.disposed) {
        throw new Error("Plugin is shutting down");
      }
      if (shouldAbort?.() || (deadlineAt !== undefined && this.now() >= deadlineAt)) {
        throw new Error("Session creation cancelled or deadline exceeded");
      }
    };

    assertAdmissionActive();

    return this.runSerializedAdmission(async () => {
      // R3-M11: Abort/deadline check inside serialized admission BEFORE evicting any session!
      assertAdmissionActive();

      await this.ensureCapacityForCreate(params.replaceSessionId);

      // R4-M4 & R3-M11: Synchronous disposal & abort/deadline check immediately BEFORE spawner(...)!
      assertAdmissionActive();

      return this.spawnAndRegisterSession(params, provisional);
    });
  }

  private spawnAndRegisterSession(
    params: CreateSessionParams,
    provisional: boolean,
  ): { readonly created: CreateSessionOutput; readonly session: ManagedSession } {
    const cols = Math.min(500, Math.max(10, Math.floor(params.cols)));
    const rows = Math.min(200, Math.max(4, Math.floor(params.rows)));
    const maxReplayBytes =
      params.maxReplayBytes !== undefined && Number.isFinite(params.maxReplayBytes)
        ? Math.max(1, Math.floor(params.maxReplayBytes))
        : this.defaultMaxReplayBytes;

    const executable = params.command ?? params.shell;
    const pty = this.spawner({
      shell: params.shell,
      command: params.command,
      args: params.args,
      cwd: params.cwd,
      cols,
      rows,
      env: params.env,
      extraEnv: params.extraEnv,
      authoritativeEnv: params.authoritativeEnv,
      preferredBackend: params.preferredBackend,
    });

    const sessionId = crypto.randomUUID();
    const createdAt = this.now();
    const tmuxSession = params.tmuxSession ?? null;
    const normalizedTitle =
      typeof params.title === "string" && params.title.trim().length > 0
        ? params.title.trim()
        : null;
    const normalizedOwnerPanelId =
      typeof params.ownerPanelId === "string" && params.ownerPanelId.trim().length > 0
        ? params.ownerPanelId.trim()
        : null;

    const session: ManagedSession = {
      sessionId,
      workspaceId: params.workspaceId,
      cwd: params.cwd,
      shell: executable,
      title: normalizedTitle,
      ownerPanelId: normalizedOwnerPanelId,
      backend: pty.backend,
      createdAt,
      maxReplayBytes,
      tmuxSession,
      pty,
      replayBuffer: new ReplayRingBuffer(maxReplayBytes),
      outputSubscribers: new Set(),
      statusSubscribers: new Set(),
      watchRefs: 0,
      primarySubscriberId: null,
      initialAttachCompleted: false,
      pendingInitialAcks: new Map(),
      acceptedReplyIds: new Set(),
      cols,
      rows,
      alive: true,
      provisional,
      exitCode: null,
      exitedAt: null,
      detachedAt: this.isWorkspaceWatched(params.workspaceId) ? null : createdAt,
      reservedUntil: createdAt + this.sessionReservationMs,
      gcTimer: null,
      detachTimer: null,
      disposeDataListener: () => {},
      disposeExitListener: () => {},
    };

    session.disposeDataListener = pty.onData((chunk) => {
      if (chunk.byteLength === 0) return;
      const safeChunk = copyUint8Array(chunk);
      const chunkOffset = session.replayBuffer.endOffset;
      session.replayBuffer.push(safeChunk);
      const chunkEndOffset = chunkOffset + safeChunk.byteLength;

      for (const subscriber of [...session.outputSubscribers]) {
        const primaryFlag =
          session.primarySubscriberId === subscriber.id ? STREAM_FLAG_PRIMARY_VIEWER : 0;
        const frame = encodeStreamFrame({
          flags: primaryFlag,
          offset: chunkOffset,
          streamGeneration: subscriber.streamGeneration,
          payload: safeChunk,
        });
        this.enqueueOutputFrame(session, subscriber, {
          frame,
          payloadBytes: safeChunk.byteLength,
          endOffset: chunkEndOffset,
        });
      }
    });

    session.disposeExitListener = pty.onExit((exitCode) => {
      if (!session.alive) return;
      session.alive = false;
      session.exitCode = exitCode;
      session.exitedAt = this.now();
      session.detachedAt = null;
      this.clearDetachTimer(session);

      // R4-H1: Enqueue an ordered 0-byte STREAM_FLAG_SESSION_EXITED control frame
      // on every active output subscriber right after the final live output bytes.
      const exitOffset = session.replayBuffer.endOffset;
      for (const subscriber of [...session.outputSubscribers]) {
        const primaryFlag =
          session.primarySubscriberId === subscriber.id ? STREAM_FLAG_PRIMARY_VIEWER : 0;
        const exitFrame = encodeStreamFrame({
          flags: STREAM_FLAG_SESSION_EXITED | primaryFlag,
          offset: exitOffset,
          streamGeneration: subscriber.streamGeneration,
          payload: new Uint8Array(0),
        });
        this.enqueueOutputFrame(
          session,
          subscriber,
          {
            frame: exitFrame,
            payloadBytes: 0,
            endOffset: exitOffset,
          },
          true,
        );
      }

      this.broadcastStatus(session, { type: "exit", exitCode });
      this.notifySessionWatchers(session, true);
      this.notifyWorkspaceWatchers(session.workspaceId);
      this.scheduleSessionGc(session);
    });

    this.sessions.set(sessionId, session);
    this.scheduleDetachTimer(session);
    this.notifyWorkspaceWatchers(session.workspaceId);

    return {
      session,
      created: {
        sessionId,
        cwd: session.cwd,
        shell: session.shell,
        backend: session.backend,
        createdAt: session.createdAt,
        tmuxSession: session.tmuxSession,
        streamOffset: 0,
        ready: true,
        title: session.title,
      },
    };
  }

  getSession(sessionId: string): GetSessionOutput {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return {
        exists: false,
        alive: false,
        exitCode: null,
        cwd: null,
        shell: null,
        cols: null,
        rows: null,
        backend: null,
        streamOffset: null,
        replayStartOffset: null,
        title: null,
        initialAttachCompleted: true,
      };
    }
    return {
      exists: true,
      alive: session.alive,
      exitCode: session.exitCode,
      cwd: session.cwd,
      shell: session.shell,
      cols: session.cols,
      rows: session.rows,
      backend: session.backend,
      streamOffset: session.replayBuffer.endOffset,
      replayStartOffset: session.replayBuffer.startOffset,
      title: session.title,
      initialAttachCompleted: session.initialAttachCompleted,
    };
  }

  listSessions(workspaceId?: string): SessionSummary[] {
    const filter = workspaceId?.trim();
    const summaries: SessionSummary[] = [];

    for (const session of this.sessions.values()) {
      if (filter && session.workspaceId !== filter) continue;
      summaries.push({
        sessionId: session.sessionId,
        workspaceId: session.workspaceId,
        cwd: session.cwd,
        shell: session.shell,
        alive: session.alive,
        exitCode: session.exitCode,
        createdAt: session.createdAt,
        title: session.title,
        ownerPanelId: session.ownerPanelId ?? null,
      });
    }

    summaries.sort((a, b) => a.createdAt - b.createdAt);
    return summaries;
  }

  write(sessionId: string, data: string, replyId?: string): WriteInputOutput {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: "Session not found" };
    }
    if (!session.alive) {
      return { ok: false, error: "Session exited" };
    }
    const dedupReplyId =
      typeof replyId === "string" && replyId.length > 0 ? replyId : undefined;
    if (dedupReplyId !== undefined && session.acceptedReplyIds.has(dedupReplyId)) {
      return { ok: true, error: null };
    }
    try {
      const result = session.pty.write(data);
      if (result.ok && dedupReplyId !== undefined) {
        if (session.acceptedReplyIds.size >= MAX_ACCEPTED_REPLY_IDS) {
          const oldest = session.acceptedReplyIds.keys().next().value;
          if (oldest !== undefined) {
            session.acceptedReplyIds.delete(oldest);
          }
        }
        session.acceptedReplyIds.add(dedupReplyId);
      }
      return { ok: result.ok, error: result.error };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to write to session",
      };
    }
  }

  resize(sessionId: string, cols: number, rows: number): ResizeSessionOutput {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: "Session not found" };
    }
    if (!session.alive) {
      return { ok: false, error: "Session exited" };
    }
    const safeCols = Math.min(500, Math.max(10, Math.floor(cols)));
    const safeRows = Math.min(200, Math.max(4, Math.floor(rows)));
    try {
      const result = session.pty.resize(safeCols, safeRows);
      if (result.ok) {
        session.cols = safeCols;
        session.rows = safeRows;
      }
      return { ok: result.ok, error: result.error };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to resize session",
      };
    }
  }

  close(sessionId: string): boolean {
    return this.closeSessionInternal(sessionId) !== undefined;
  }

  setSessionOwnerPanel(sessionId: string, ownerPanelId: string): boolean {
    const session = this.sessions.get(sessionId);
    const normalized = ownerPanelId.trim();
    if (!session || normalized.length === 0) {
      return false;
    }
    session.ownerPanelId = normalized;
    return true;
  }

  getSessionOwnerPanel(sessionId: string): string | null {
    return this.sessions.get(sessionId)?.ownerPanelId ?? null;
  }

  setSessionTitle(sessionId: string, title: string | null): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return false;
    }
    const normalized =
      typeof title === "string" && title.trim().length > 0 ? title.trim() : null;
    if (session.title === normalized) {
      return true;
    }
    session.title = normalized;
    this.notifySessionWatchers(session, true);
    this.notifyWorkspaceWatchers(session.workspaceId);
    return true;
  }

  /**
   * Bug #230, R2-H3 & R3-H1: Closes unowned, unreserved detached (0 active output
   * subscribers) non-provisional sessions in `workspaceId` except any listed in
   * `excludeSessionIds`. When `ownerPanelId` is provided, strictly scopes cleanup to
   * sessions owned by that exact panel (never killing sibling or evicted panels' PTYs).
   * If another panel is actively watching `workspaceId`, immediately returns `0`.
   */
  closeDetachedWorkspaceSessions(
    workspaceId: string,
    excludeSessionIds?: readonly string[],
    ownerPanelId?: string,
  ): number {
    const targetWorkspace = workspaceId.trim();
    if (!targetWorkspace) {
      return 0;
    }
    // R2-H3: Never reap inactive tabs while another panel is watching this workspace.
    if (this.isWorkspaceWatched(targetWorkspace)) {
      return 0;
    }
    const normalizedOwnerPanelId =
      typeof ownerPanelId === "string" && ownerPanelId.trim().length > 0
        ? ownerPanelId.trim()
        : null;
    const excluded = new Set<string>();
    if (excludeSessionIds) {
      for (const rawId of excludeSessionIds) {
        const trimmed = rawId.trim();
        if (trimmed.length > 0) {
          excluded.add(trimmed);
        }
      }
    }

    this.pruneExpiredTabLeases();
    const currentNow = this.now();
    const toClose: string[] = [];
    for (const session of this.sessions.values()) {
      if (session.workspaceId.trim() !== targetWorkspace) continue;
      if (normalizedOwnerPanelId !== null && session.ownerPanelId !== normalizedOwnerPanelId) {
        continue;
      }
      if (excluded.has(session.sessionId)) continue;
      if (session.provisional) continue;
      if (
        session.outputSubscribers.size > 0 ||
        session.watchRefs > 0 ||
        this.hasActiveTabLeaseNoPrune(session.sessionId)
      ) {
        continue;
      }
      if (currentNow < session.reservedUntil) continue;
      toClose.push(session.sessionId);
    }

    let closedCount = 0;
    for (const sessionId of toClose) {
      if (this.close(sessionId)) {
        closedCount++;
      }
    }
    return closedCount;
  }

  private closeSessionInternal(sessionId: string): ClosingProcessEntry | null | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;

    const wasAlive = session.alive;
    if (wasAlive) {
      session.alive = false;
      session.exitCode = session.exitCode ?? 0;
      session.exitedAt = this.now();
      session.detachedAt = null;
    }

    this.sessions.delete(sessionId);
    this.removeSessionFromAllTabLeases(sessionId);
    this.notifySessionWatchers(session, false);
    this.notifyWorkspaceWatchers(session.workspaceId);
    this.clearSessionGcTimer(session);
    this.clearDetachTimer(session);
    session.disposeDataListener();
    session.disposeExitListener();

    // R5-M3: Explicit close on a live session emits ordered STREAM_FLAG_SESSION_EXITED
    // + status exit to ALL attached viewers and lets them drain the final frame cleanly
    // before resolving their lifecycle promises.
    if (wasAlive) {
      const exitCode = session.exitCode ?? 0;
      const activeOutputSubs = [...session.outputSubscribers];
      const activeStatusSubs = [...session.statusSubscribers];
      const primaryId = session.primarySubscriberId;
      // Clear primary owner before draining/detaching so zero promotion frames fire.
      session.primarySubscriberId = null;

      for (const subscriber of activeOutputSubs) {
        if (subscriber.closed || subscriber.signal.aborted) continue;
        subscriber.closingAfterDrain = true;
        const primaryFlag = primaryId === subscriber.id ? STREAM_FLAG_PRIMARY_VIEWER : 0;
        const offset = subscriber.enqueuedEndOffset;
        const exitFrame = encodeStreamFrame({
          flags: STREAM_FLAG_SESSION_EXITED | primaryFlag,
          offset,
          streamGeneration: subscriber.streamGeneration,
          payload: new Uint8Array(0),
        });
        this.enqueueOutputFrame(
          session,
          subscriber,
          {
            frame: exitFrame,
            payloadBytes: 0,
            endOffset: offset,
          },
          true,
        );
        this.armSubscriberCloseFlushTimer(session, subscriber);
      }

      for (const subscriber of activeStatusSubs) {
        if (subscriber.closed || subscriber.signal.aborted) continue;
        subscriber.closingAfterDrain = true;
        if (subscriber.queue.length >= 64) {
          subscriber.queue.shift();
        }
        subscriber.queue.push({ type: "exit", exitCode });
        this.armStatusCloseDrainTimer(session, subscriber);
        if (!subscriber.draining) {
          void this.drainStatusSubscriber(session, subscriber);
        }
      }

      return this.beginProcessShutdown(session.pty, false);
    }

    this.detachAllSubscribers(session);
    return null;
  }

  /**
   * Subscribes to `GTF\x01`-framed binary PTY output starting at an exact
   * monotonic byte offset.
   *
   * - Throws synchronously if the session does not exist or `fromOffset` is out
   *   of `[startOffset, endOffset]` (`ERR_OFFSET_GAP:<startOffset>`), refusing
   *   the subscription immediately.
   * - Honors explicit `mode`:
   *   - `"initial"` while `!session.initialAttachCompleted && isPrimarySubscriber`:
   *     marks buffered startup chunks `[fromOffset, endOffset)` and boundary with
   *     `STREAM_FLAG_INITIAL`, recording `(streamGeneration -> boundaryOffset)` in
   *     `pendingInitialAcks` until the browser explicitly acknowledges via
   *     `ackInitialAttach(sessionId, streamGeneration, appliedOffset)` (R7-M1);
   *     secondary concurrent `"initial"` viewers receive `STREAM_FLAG_REPLAY` and
   *     never consume startup ownership; once acknowledged, later `"initial"`
   *     attaches safely downgrade to `STREAM_FLAG_REPLAY`.
   *   - `"reconstruct"` -> `STREAM_FLAG_REPLAY` (never flips `initialAttachCompleted`).
   *   - `"continue"` -> `STREAM_FLAG_CATCHUP` (never flips `initialAttachCompleted`).
   * - Emits a deterministic 0-byte `STREAM_FLAG_REPLAY_END` boundary frame
   *   carrying ordered `STREAM_FLAG_SESSION_ALIVE` or `STREAM_FLAG_SESSION_EXITED` (R4-H1).
   * - Designates a single primary reply-owning viewer per PTY via
   *   `STREAM_FLAG_PRIMARY_VIEWER`, automatically promoting the next active
   *   subscriber with a 0-byte promotion frame on primary detach/overflow (R4-M1).
   * - On overflow, ONLY this slow subscriber is detached and rejected with
   *   `ERR_BACKPRESSURE_OVERFLOW:<lastDeliveredOffset>` — never affecting
   *   healthy viewers or broadcasting a session-wide status error.
   */
  subscribeOutput(sessionId: string, options: SubscribeOutputOptions): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Terminal session not found: ${sessionId}`);
    }

    const ringRead = session.replayBuffer.readFromOffset(options.fromOffset);
    if (!ringRead.ok) {
      throw new Error(formatStreamRecoveryError("offset_gap", ringRead.startOffset));
    }

    if (options.signal.aborted) {
      return Promise.resolve();
    }

    session.detachedAt = null;
    this.clearDetachTimer(session);

    const subscriberId = ++this.nextSubscriberId;
    const streamGeneration = (++this.nextStreamGeneration >>> 0) || 1;
    const mode: StreamSubscribeMode = options.mode ?? "reconstruct";

    let resolveLifecycle!: () => void;
    let rejectLifecycle!: (error: Error) => void;
    const lifecyclePromise = new Promise<void>((resolve, reject) => {
      resolveLifecycle = resolve;
      rejectLifecycle = reject;
    });

    const subscriber: OutputSubscriber = {
      id: subscriberId,
      streamGeneration,
      viewerId: options.viewerId ?? null,
      queue: [],
      queuedBytes: 0,
      lastDeliveredOffset: options.fromOffset,
      enqueuedEndOffset: options.fromOffset,
      initializing: true,
      closingAfterDrain: false,
      closeFlushTimer: null,
      draining: false,
      closed: false,
      settled: false,
      push: options.push,
      signal: options.signal,
      onAbort: () => {
        this.detachOutputSubscriber(session, subscriber, null);
      },
      resolveLifecycle,
      rejectLifecycle,
    };

    session.outputSubscribers.add(subscriber);
    // Once a real viewer has attached, clear the initial 15s unattached creation
    // reservation so a subsequent tab close + reopen can reap this session cleanly.
    session.reservedUntil = 0;
    if (session.primarySubscriberId === null) {
      session.primarySubscriberId = subscriber.id;
    }
    options.signal.addEventListener("abort", subscriber.onAbort, { once: true });

    // R7-M1 & R4-M1: Grant STREAM_FLAG_INITIAL ONLY to the primary reply-owning
    // subscriber while `!session.initialAttachCompleted`. Secondary concurrent
    // "initial" viewers get STREAM_FLAG_REPLAY and NEVER consume startup ownership.
    const isPrimarySubscriber = session.primarySubscriberId === subscriber.id;
    const isInitialHandshake =
      mode === "initial" && !session.initialAttachCompleted && isPrimarySubscriber;
    const bufferedFlag = isInitialHandshake
      ? STREAM_FLAG_INITIAL
      : mode === "continue"
        ? STREAM_FLAG_CATCHUP
        : STREAM_FLAG_REPLAY;

    const replayChunks = coalesceReplayChunks(ringRead.chunks);
    let cursor = options.fromOffset;
    for (const chunk of replayChunks) {
      if (subscriber.closed) break;
      const endOffset = cursor + chunk.byteLength;
      const primaryFlag =
        session.primarySubscriberId === subscriber.id ? STREAM_FLAG_PRIMARY_VIEWER : 0;
      const frame = encodeStreamFrame({
        flags: bufferedFlag | primaryFlag,
        offset: cursor,
        streamGeneration,
        payload: chunk,
      });
      this.enqueueOutputFrame(session, subscriber, {
        frame,
        payloadBytes: chunk.byteLength,
        endOffset,
      });
      cursor = endOffset;
    }

    // Always emit a deterministic 0-byte boundary frame carrying explicit mode flag,
    // ordered alive/exited session state (R4-H1), and primary viewer designation (R4-M1).
    if (!subscriber.closed) {
      const stateFlag = session.alive
        ? STREAM_FLAG_SESSION_ALIVE
        : STREAM_FLAG_SESSION_EXITED;
      const primaryFlag =
        session.primarySubscriberId === subscriber.id ? STREAM_FLAG_PRIMARY_VIEWER : 0;
      const boundaryFrame = encodeStreamFrame({
        flags: bufferedFlag | STREAM_FLAG_REPLAY_END | stateFlag | primaryFlag,
        offset: cursor,
        streamGeneration,
        payload: new Uint8Array(0),
      });
      if (isInitialHandshake) {
        this.recordPendingInitialAck(session, streamGeneration, cursor);
      }
      subscriber.initializing = false;
      this.enqueueOutputFrame(session, subscriber, {
        frame: boundaryFrame,
        payloadBytes: 0,
        endOffset: cursor,
      });
    } else {
      subscriber.initializing = false;
    }

    return lifecyclePromise;
  }

  /**
   * R7-M1: Acknowledges that the browser's primary renderer processed the
   * `STREAM_FLAG_INITIAL | STREAM_FLAG_REPLAY_END` boundary frame (and emitted
   * any generated startup replies). Only flips `initialAttachCompleted = true`
   * when `streamGeneration` matches an eligible primary initial attach and
   * `appliedOffset >= boundaryOffset`.
   */
  ackInitialAttach(
    sessionId: string,
    streamGeneration: number,
    appliedOffset: number,
  ): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return false;
    }
    if (session.initialAttachCompleted) {
      return true;
    }
    if (
      !Number.isSafeInteger(streamGeneration) ||
      streamGeneration < 1 ||
      !Number.isSafeInteger(appliedOffset) ||
      appliedOffset < 0
    ) {
      return false;
    }
    const requiredOffset = session.pendingInitialAcks.get(streamGeneration);
    if (requiredOffset === undefined || appliedOffset < requiredOffset) {
      return false;
    }
    session.initialAttachCompleted = true;
    session.pendingInitialAcks.clear();
    return true;
  }

  /**
   * R8-M2: Verifies end-to-end handover readiness on the server before the client
   * promotes a staging slot and closes the previous PTY: session alive, exact
   * staging output + status viewerIds actively subscribed, and initial attach
   * acknowledged (when `requireInitialAck !== false`).
   */
  confirmHandover(input: {
    sessionId: string;
    outputViewerId: string;
    statusViewerId: string;
    requireInitialAck?: boolean;
  }): ConfirmHandoverOutput {
    const session = this.sessions.get(input.sessionId);
    if (!session) {
      return { ok: false, confirmed: false, reason: "Session not found" };
    }
    if (!session.alive) {
      return { ok: true, confirmed: false, reason: "Session exited" };
    }

    let hasOutputViewer = false;
    for (const sub of session.outputSubscribers) {
      if (!sub.closed && !sub.signal.aborted && sub.viewerId === input.outputViewerId) {
        hasOutputViewer = true;
        break;
      }
    }
    if (!hasOutputViewer) {
      return { ok: true, confirmed: false, reason: "Output subscriber not active" };
    }

    let hasStatusViewer = false;
    for (const sub of session.statusSubscribers) {
      if (!sub.closed && !sub.signal.aborted && sub.viewerId === input.statusViewerId) {
        hasStatusViewer = true;
        break;
      }
    }
    if (!hasStatusViewer) {
      return { ok: true, confirmed: false, reason: "Status subscriber not active" };
    }

    if (input.requireInitialAck !== false && !session.initialAttachCompleted) {
      return { ok: true, confirmed: false, reason: "Initial attach not acknowledged" };
    }

    return { ok: true, confirmed: true, reason: null };
  }

  /**
   * R6-M3: Subscribes to session status events and returns a lifecycle Promise
   * that stays pending while the session is alive and `!signal.aborted`, settling
   * cleanly on signal abort, after draining the final `{ type: "exit" }` event on
   * natural exit or explicit `close()`, or on the bounded `statusCloseDrainMs`
   * deadline if a status push stalls.
   */
  subscribeStatus(sessionId: string, options: SubscribeStatusOptions): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Terminal session not found: ${sessionId}`);
    }
    if (options.signal.aborted) {
      return Promise.resolve();
    }

    let resolveLifecycle!: () => void;
    const lifecyclePromise = new Promise<void>((resolve) => {
      resolveLifecycle = resolve;
    });

    const alreadyExited = !session.alive;
    const subscriber: StatusSubscriber = {
      viewerId: options.viewerId ?? null,
      queue: [],
      closingAfterDrain: alreadyExited,
      closeDrainTimer: null,
      draining: false,
      closed: false,
      settled: false,
      push: options.push,
      signal: options.signal,
      onAbort: () => {
        this.detachStatusSubscriber(session, subscriber);
      },
      resolveLifecycle,
    };

    const initialEvent: SessionStatusEvent = session.alive
      ? {
          type: "connected",
          shell: session.shell,
          cwd: session.cwd,
          backend: session.backend,
        }
      : {
          type: "exit",
          exitCode: session.exitCode ?? 0,
        };

    subscriber.queue.push(initialEvent);
    session.statusSubscribers.add(subscriber);
    options.signal.addEventListener("abort", subscriber.onAbort, { once: true });

    if (alreadyExited) {
      this.armStatusCloseDrainTimer(session, subscriber);
    }

    void this.drainStatusSubscriber(session, subscriber);
    return lifecyclePromise;
  }

  /**
   * M4: Subscribes to live session-list updates for a workspace while pinning
   * inactive Session Tabs in that workspace against detached-session TTL and
   * capacity eviction for as long as at least one watcher stays connected.
   */
  subscribeWorkspaceSessions(
    workspaceId: string,
    options: SubscribeWorkspaceSessionsOptions,
  ): Promise<void> {
    const normalizedWorkspaceId = workspaceId.trim();
    if (!normalizedWorkspaceId) {
      throw new Error("Workspace ID is required");
    }
    if (this.disposed || options.signal.aborted) {
      return Promise.resolve();
    }

    let resolveLifecycle!: () => void;
    const lifecyclePromise = new Promise<void>((resolve) => {
      resolveLifecycle = resolve;
    });

    const watcher: WorkspaceSessionWatcher = {
      workspaceId: normalizedWorkspaceId,
      dirty: true,
      draining: false,
      closed: false,
      settled: false,
      push: options.push,
      signal: options.signal,
      onAbort: () => {
        this.detachWorkspaceWatcher(watcher);
      },
      resolveLifecycle,
    };

    let watcherSet = this.workspaceWatchers.get(normalizedWorkspaceId);
    const wasWatched = watcherSet !== undefined && watcherSet.size > 0;
    if (!watcherSet) {
      watcherSet = new Set();
      this.workspaceWatchers.set(normalizedWorkspaceId, watcherSet);
    }
    watcherSet.add(watcher);

    // Pin all live sessions in this workspace while at least one watcher is active.
    if (!wasWatched) {
      for (const session of this.sessions.values()) {
        if (session.workspaceId.trim() === normalizedWorkspaceId && session.alive) {
          session.detachedAt = null;
          this.clearDetachTimer(session);
        }
      }
    }

    options.signal.addEventListener("abort", watcher.onAbort, { once: true });
    void this.drainWorkspaceWatcher(watcher);
    return lifecyclePromise;
  }

  /**
   * R5-H1: Subscribes to live ownership & metadata updates for a workspace-scoped
   * set of session IDs (`ghostty.session.watch`) with ZERO PTY output bandwidth.
   *
   * - Validates `session.workspaceId === workspaceId` so a watcher in workspace A
   *   can never keep alive or probe sessions in workspace B.
   * - Holds `session.watchRefs` while connected: cancels `detachTimer` and excludes
   *   watched sessions from 30s admission eviction and orphan cleanup.
   * - Emits an immediate initial snapshot for every requested `sessionId` (including
   *   `exists: false` when missing or outside `workspaceId`) and live updates on
   *   exit, title change, or deletion.
   */
  subscribeSessionWatch(
    workspaceId: string,
    sessionIds: readonly string[],
    options: SubscribeSessionWatchOptions,
  ): Promise<void> {
    const normalizedWorkspaceId = workspaceId.trim();
    if (!normalizedWorkspaceId) {
      throw new Error("Workspace ID is required");
    }
    if (this.disposed || options.signal.aborted) {
      return Promise.resolve();
    }

    const uniqueIds = new Set<string>();
    for (const rawId of sessionIds) {
      const trimmed = rawId.trim();
      if (trimmed.length > 0) {
        uniqueIds.add(trimmed);
        if (uniqueIds.size >= 16) break;
      }
    }

    let resolveLifecycle!: () => void;
    const lifecyclePromise = new Promise<void>((resolve) => {
      resolveLifecycle = resolve;
    });

    const watcher: SessionWatchSubscriber = {
      workspaceId: normalizedWorkspaceId,
      sessionIds: uniqueIds,
      watchedSessions: new Set(),
      queue: [],
      draining: false,
      closed: false,
      settled: false,
      push: options.push,
      signal: options.signal,
      onAbort: () => {
        this.detachSessionWatchSubscriber(watcher);
      },
      resolveLifecycle,
    };

    this.activeSessionWatches.add(watcher);

    for (const sid of uniqueIds) {
      const session = this.sessions.get(sid);
      if (session && session.workspaceId.trim() === normalizedWorkspaceId) {
        session.watchRefs++;
        watcher.watchedSessions.add(session);
        if (session.alive) {
          session.detachedAt = null;
          this.clearDetachTimer(session);
        }
        let watcherSet = this.sessionWatchers.get(sid);
        if (!watcherSet) {
          watcherSet = new Set();
          this.sessionWatchers.set(sid, watcherSet);
        }
        watcherSet.add(watcher);
        watcher.queue.push({
          sessionId: sid,
          exists: true,
          alive: session.alive,
          exitCode: session.exitCode,
          title: session.title,
        });
      } else {
        watcher.queue.push({
          sessionId: sid,
          exists: false,
          alive: false,
          exitCode: null,
          title: null,
        });
      }
    }

    options.signal.addEventListener("abort", watcher.onAbort, { once: true });
    if (watcher.queue.length > 0) {
      void this.drainSessionWatchSubscriber(watcher);
    }
    return lifecyclePromise;
  }

  /**
   * Synchronously marks the manager as disposed (blocking all late creates),
   * escalates all active and already-closing PTYs to SIGTERM (+ SIGKILL fallback),
   * and awaits confirmed exit up to `timeoutMs`. Any process that has not yet
   * emitted `onExit` remains tracked in `closingProcesses` until exit actually occurs.
   */
  async disposeAll(timeoutMs: number = DEFAULT_DISPOSE_TIMEOUT_MS): Promise<DisposeAllResult> {
    // R4-M4: Set disposed synchronously BEFORE any await so concurrent creates cannot spawn.
    this.disposed = true;
    for (const wake of [...this.disposeWaiters]) {
      wake();
    }
    this.disposeWaiters.clear();

    for (const watcher of [...this.activeSessionWatches]) {
      this.detachSessionWatchSubscriber(watcher);
    }
    this.activeSessionWatches.clear();
    this.sessionWatchers.clear();
    this.clearTabLeaseExpiryTimer();
    this.tabLeases.clear();

    for (const watcherSet of [...this.workspaceWatchers.values()]) {
      for (const watcher of [...watcherSet]) {
        this.detachWorkspaceWatcher(watcher);
      }
    }
    this.workspaceWatchers.clear();

    for (const session of this.sessions.values()) {
      this.clearSessionGcTimer(session);
      this.clearDetachTimer(session);
      this.detachAllSubscribers(session);
      session.disposeDataListener();
      session.disposeExitListener();

      if (session.alive) {
        session.alive = false;
        this.trackClosingProcess(session.pty);
      }
    }
    this.sessions.clear();

    const tracked = [...this.closingProcesses];
    for (const entry of tracked) {
      this.escalateImmediateDispose(entry);
    }

    const pending = tracked.filter((entry) => !entry.exited).map((entry) => entry.donePromise);
    if (pending.length > 0) {
      const boundedMs = Math.max(0, Math.floor(timeoutMs));
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, boundedMs);
        timer.unref?.();
        void Promise.all(pending).then(finish, finish);
      });
    }

    let closed = 0;
    let timedOut = 0;
    for (const entry of tracked) {
      if (entry.exited) {
        closed++;
      } else {
        timedOut++;
      }
    }

    if (timedOut > 0) {
      console.error(
        `[ghostty-terminal] disposeAll timed out waiting for ${timedOut} PTY process(es) to exit`,
      );
    }

    return { closed, timedOut };
  }

  private registerDisposeWaiter(wake: () => void): () => void {
    if (this.disposed) {
      wake();
      return () => {};
    }
    this.disposeWaiters.add(wake);
    return () => {
      this.disposeWaiters.delete(wake);
    };
  }

  private findClosingEntry(pty: PtyProcess): ClosingProcessEntry | null {
    for (const entry of this.closingProcesses) {
      if (entry.pty === pty) {
        return entry;
      }
    }
    return null;
  }

  private terminateLateOrOrphanedSession(session: ManagedSession): void {
    if (this.sessions.get(session.sessionId) === session) {
      this.sessions.delete(session.sessionId);
      this.notifySessionWatchers(session, false);
      this.notifyWorkspaceWatchers(session.workspaceId);
    }
    this.clearSessionGcTimer(session);
    this.clearDetachTimer(session);
    this.detachAllSubscribers(session);
    session.disposeDataListener();
    session.disposeExitListener();

    const existingEntry = this.findClosingEntry(session.pty);
    if (existingEntry !== null) {
      return;
    }
    if (session.alive) {
      session.alive = false;
      this.beginProcessShutdown(session.pty, true);
    }
  }

  private async waitForClosingEntry(
    entry: ClosingProcessEntry,
    timeoutMs: number,
  ): Promise<void> {
    if (entry.exited || this.disposed) return;
    const boundedMs = Math.max(0, Math.floor(timeoutMs));
    if (boundedMs === 0) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let disposeShutdownWatch: () => void = () => {};
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        disposeShutdownWatch();
        resolve();
      };
      timer = setTimeout(finish, boundedMs);
      timer.unref?.();
      disposeShutdownWatch = this.registerDisposeWaiter(finish);
      void entry.donePromise.then(finish, finish);
    });
  }

  /**
   * R4-M5: Decides admission BEFORE evicting any detached shell:
   * 1. Computes `effectiveLimit = maxSessions + (canUseHandoverSlot ? 1 : 0)`.
   * 2. Purges already-exited non-provisional sessions (0 live processes).
   * 3. Admits immediately if `sessions.size + closingProcesses.size < effectiveLimit`.
   * 4. Rejects immediately WITHOUT closing any session if `closingProcesses.size >= effectiveLimit`,
   *    if evicting 1 session could not free a slot, or if no eligible detached victim exists.
   * 5. Otherwise closes THAT ONE selected victim, awaits its confirmed exit (bounded wait),
   *    re-checks disposal and capacity, and rejects cleanly without evicting a second session
   *    if still full.
   */
  private async ensureCapacityForCreate(replaceSessionId?: string): Promise<void> {
    if (this.disposed) {
      throw new Error("Plugin is shutting down");
    }

    const totalOccupied = (): number => this.sessions.size + this.closingProcesses.size;
    const canUseHandoverSlot = (): boolean =>
      replaceSessionId !== undefined && this.sessions.has(replaceSessionId);
    const effectiveLimit = (): number =>
      this.maxSessions + (canUseHandoverSlot() ? 1 : 0);

    // 1. Purge already-exited non-provisional sessions first (0 live processes).
    while (totalOccupied() >= effectiveLimit()) {
      let oldestExited: ManagedSession | null = null;
      for (const candidate of this.sessions.values()) {
        if (!candidate.alive && !candidate.provisional) {
          if (
            oldestExited === null ||
            (candidate.exitedAt ?? candidate.createdAt) <
              (oldestExited.exitedAt ?? oldestExited.createdAt)
          ) {
            oldestExited = candidate;
          }
        }
      }
      if (!oldestExited) {
        break;
      }
      this.purgeSession(oldestExited);
    }

    // 2. Admit immediately if under effective limit.
    if (totalOccupied() < effectiveLimit()) {
      return;
    }

    // 3. Reject immediately WITHOUT closing any session if closingProcesses alone
    //    fill capacity or evicting a single session could not open a real slot.
    if (
      this.closingProcesses.size >= effectiveLimit() ||
      totalOccupied() - 1 >= effectiveLimit()
    ) {
      throw new Error(
        "Session limit reached; end an idle terminal or wait for closing sessions to exit",
      );
    }

    // 4. Select a single eligible detached victim (older than minDetachedEvictionAgeMs,
    //    non-provisional, detached, not tab-pinned by a workspace watcher or durable tab lease,
    //    and not the replaceSessionId handover source).
    this.pruneExpiredTabLeases();
    const now = this.now();
    let oldestDetached: ManagedSession | null = null;
    for (const candidate of this.sessions.values()) {
      if (
        candidate.alive &&
        !candidate.provisional &&
        candidate.outputSubscribers.size === 0 &&
        candidate.watchRefs === 0 &&
        !this.hasActiveTabLeaseNoPrune(candidate.sessionId) &&
        !this.isWorkspaceWatched(candidate.workspaceId) &&
        candidate.detachedAt !== null &&
        now - candidate.detachedAt >= this.minDetachedEvictionAgeMs &&
        candidate.sessionId !== replaceSessionId
      ) {
        if (
          oldestDetached === null ||
          candidate.detachedAt < (oldestDetached.detachedAt ?? Number.POSITIVE_INFINITY)
        ) {
          oldestDetached = candidate;
        }
      }
    }

    if (!oldestDetached) {
      throw new Error(
        "Session limit reached; end an idle terminal or wait for closing sessions to exit",
      );
    }

    // 5. Close THAT ONE selected victim and await its confirmed exit (bounded wait).
    const closingEntry = this.closeSessionInternal(oldestDetached.sessionId);
    if (closingEntry && !closingEntry.exited) {
      await this.waitForClosingEntry(closingEntry, this.evictionWaitTimeoutMs);
    }

    // 6. Re-check disposal and capacity; never evict a second session if still full.
    if (this.disposed) {
      throw new Error("Plugin is shutting down");
    }

    if (totalOccupied() >= effectiveLimit()) {
      throw new Error(
        "Session limit reached; end an idle terminal or wait for closing sessions to exit",
      );
    }
  }

  private trackClosingProcess(pty: PtyProcess): ClosingProcessEntry {
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const entry: ClosingProcessEntry = {
      pty,
      timers: new Set(),
      donePromise,
      resolveDone,
      disposeExit: () => {},
      exited: false,
    };
    this.closingProcesses.add(entry);
    entry.disposeExit = pty.onExit(() => {
      this.finishClosingProcess(entry);
    });
    return entry;
  }

  private finishClosingProcess(entry: ClosingProcessEntry): void {
    if (entry.exited) return;
    entry.exited = true;
    for (const timer of entry.timers) {
      clearTimeout(timer);
    }
    entry.timers.clear();
    entry.disposeExit();
    this.closingProcesses.delete(entry);
    entry.resolveDone();
  }

  private beginProcessShutdown(pty: PtyProcess, immediate: boolean): ClosingProcessEntry {
    const entry = this.trackClosingProcess(pty);
    if (immediate) {
      this.escalateImmediateDispose(entry);
      return entry;
    }

    try {
      pty.kill("SIGHUP");
    } catch {
      // Ignore if already dead
    }

    if (entry.exited) return entry;

    // For `python-pty`, `kill("SIGHUP")` sends `CLOSE\n` on fd 3 and lets the Python
    // bridge own its full child-group escalation (`SIGHUP -> 0.8s -> SIGTERM -> 0.8s -> SIGKILL`
    // + `waitpid`). Give it the full watchdog window before sending last-resort SIGKILL.
    if (pty.backend === "python-pty") {
      const watchdogDelay = Math.max(
        this.closeSigtermDelayMs + this.closeSigkillDelayMs,
        PYTHON_CLOSE_WATCHDOG_MS,
      );
      const killTimer = setTimeout(() => {
        entry.timers.delete(killTimer);
        if (entry.exited) return;
        try {
          pty.kill("SIGKILL");
        } catch {
          // Ignore
        }
      }, watchdogDelay);
      killTimer.unref?.();
      entry.timers.add(killTimer);
      return entry;
    }

    const termTimer = setTimeout(() => {
      entry.timers.delete(termTimer);
      if (entry.exited) return;
      try {
        pty.kill("SIGTERM");
      } catch {
        // Ignore
      }
      if (entry.exited) return;

      const killTimer = setTimeout(() => {
        entry.timers.delete(killTimer);
        if (entry.exited) return;
        try {
          pty.kill("SIGKILL");
        } catch {
          // Ignore
        }
      }, this.closeSigkillDelayMs);
      killTimer.unref?.();
      entry.timers.add(killTimer);
    }, this.closeSigtermDelayMs);
    termTimer.unref?.();
    entry.timers.add(termTimer);
    return entry;
  }

  private escalateImmediateDispose(entry: ClosingProcessEntry): void {
    if (entry.exited) return;
    for (const timer of entry.timers) {
      clearTimeout(timer);
    }
    entry.timers.clear();

    try {
      entry.pty.kill("SIGTERM");
    } catch {
      // Ignore
    }

    if (entry.exited) return;

    // For `python-pty`, `kill("SIGTERM")` sends `FORCE_CLOSE\n` (0.4s SIGTERM -> SIGKILL
    // on child process group + waitpid), so keep last-resort SIGKILL past Python's reaper window.
    const killDelay =
      entry.pty.backend === "python-pty"
        ? Math.max(this.closeSigkillDelayMs, PYTHON_FORCE_CLOSE_WATCHDOG_MS)
        : Math.min(this.closeSigkillDelayMs, DISPOSE_SIGKILL_DELAY_MS);
    const killTimer = setTimeout(() => {
      entry.timers.delete(killTimer);
      if (entry.exited) return;
      try {
        entry.pty.kill("SIGKILL");
      } catch {
        // Ignore
      }
      // Do NOT remove `entry` from `closingProcesses` here — it remains tracked until
      // its actual `onExit` callback fires.
    }, killDelay);
    killTimer.unref?.();
    entry.timers.add(killTimer);
  }

  private scheduleDetachTimer(session: ManagedSession): void {
    this.clearDetachTimer(session);
    this.pruneExpiredTabLeases();
    if (
      !session.alive ||
      session.outputSubscribers.size > 0 ||
      session.watchRefs > 0 ||
      this.hasActiveTabLeaseNoPrune(session.sessionId) ||
      this.isWorkspaceWatched(session.workspaceId)
    ) {
      return;
    }
    if (!Number.isFinite(this.detachedSessionTtlMs)) {
      return;
    }
    const timer = setTimeout(() => {
      session.detachTimer = null;
      this.pruneExpiredTabLeases();
      if (
        this.sessions.get(session.sessionId) === session &&
        session.alive &&
        session.outputSubscribers.size === 0 &&
        session.watchRefs === 0 &&
        !this.hasActiveTabLeaseNoPrune(session.sessionId) &&
        !this.isWorkspaceWatched(session.workspaceId)
      ) {
        this.close(session.sessionId);
      }
    }, this.detachedSessionTtlMs);
    timer.unref?.();
    session.detachTimer = timer;
  }

  private clearDetachTimer(session: ManagedSession): void {
    if (session.detachTimer !== null) {
      clearTimeout(session.detachTimer);
      session.detachTimer = null;
    }
  }

  private scheduleSessionGc(session: ManagedSession): void {
    this.clearSessionGcTimer(session);
    if (!Number.isFinite(this.exitedSessionTtlMs)) {
      return;
    }
    const timer = setTimeout(() => {
      session.gcTimer = null;
      if (this.sessions.get(session.sessionId) === session && !session.alive) {
        this.purgeSession(session);
      }
    }, this.exitedSessionTtlMs);
    timer.unref?.();
    session.gcTimer = timer;
  }

  private clearSessionGcTimer(session: ManagedSession): void {
    if (session.gcTimer !== null) {
      clearTimeout(session.gcTimer);
      session.gcTimer = null;
    }
  }

  private purgeSession(session: ManagedSession): void {
    const existed = this.sessions.delete(session.sessionId);
    this.removeSessionFromAllTabLeases(session.sessionId);
    this.clearSessionGcTimer(session);
    this.clearDetachTimer(session);
    this.detachAllSubscribers(session);
    session.disposeDataListener();
    session.disposeExitListener();
    session.replayBuffer.clear();
    if (existed) {
      this.notifySessionWatchers(session, false);
      this.notifyWorkspaceWatchers(session.workspaceId);
    }
  }

  private armSubscriberCloseFlushTimer(
    session: ManagedSession,
    subscriber: OutputSubscriber,
  ): void {
    if (subscriber.closed || subscriber.closeFlushTimer !== null) return;
    const timer = setTimeout(() => {
      subscriber.closeFlushTimer = null;
      if (!subscriber.closed) {
        this.detachOutputSubscriber(session, subscriber, null);
      }
    }, CLOSE_SUBSCRIBER_FLUSH_TIMEOUT_MS);
    timer.unref?.();
    subscriber.closeFlushTimer = timer;
  }

  private enqueueOutputFrame(
    session: ManagedSession,
    subscriber: OutputSubscriber,
    item: QueuedStreamFrame,
    allowTerminalControl = false,
  ): void {
    if (subscriber.closed || subscriber.signal.aborted) return;

    // Isolated per-subscriber bounded queue: on overflow, NEVER silently drop
    // bytes and NEVER broadcast a session-wide status error to healthy viewers.
    const exceedsBudget =
      subscriber.queue.length + 1 > this.maxSubscriberQueueChunks ||
      subscriber.queuedBytes + item.payloadBytes > this.maxSubscriberQueueBytes;
    if (exceedsBudget && !(allowTerminalControl && item.payloadBytes === 0)) {
      const recoveryMessage = formatStreamRecoveryError(
        "overflow",
        subscriber.lastDeliveredOffset,
      );
      this.detachOutputSubscriber(session, subscriber, new Error(recoveryMessage));
      return;
    }

    subscriber.queue.push(item);
    subscriber.queuedBytes += item.payloadBytes;
    subscriber.enqueuedEndOffset = item.endOffset;

    if (!subscriber.draining) {
      void this.drainOutputSubscriber(session, subscriber);
    }
  }

  private async drainOutputSubscriber(
    session: ManagedSession,
    subscriber: OutputSubscriber,
  ): Promise<void> {
    if (subscriber.draining) return;
    subscriber.draining = true;

    try {
      while (!subscriber.closed && !subscriber.signal.aborted && subscriber.queue.length > 0) {
        const next = subscriber.queue.shift();
        if (!next) break;
        subscriber.queuedBytes -= next.payloadBytes;
        try {
          await subscriber.push(next.frame);
          subscriber.lastDeliveredOffset = next.endOffset;
        } catch {
          this.detachOutputSubscriber(session, subscriber, null);
          return;
        }
      }
    } finally {
      subscriber.draining = false;
    }

    if (!subscriber.closed && !subscriber.signal.aborted && subscriber.queue.length > 0) {
      void this.drainOutputSubscriber(session, subscriber);
      return;
    }

    if (!subscriber.closed && subscriber.closingAfterDrain && subscriber.queue.length === 0) {
      this.detachOutputSubscriber(session, subscriber, null);
    }
  }

  private armStatusCloseDrainTimer(
    session: ManagedSession,
    subscriber: StatusSubscriber,
  ): void {
    if (subscriber.closed || subscriber.closeDrainTimer !== null) return;
    const timer = setTimeout(() => {
      subscriber.closeDrainTimer = null;
      if (!subscriber.closed) {
        this.detachStatusSubscriber(session, subscriber);
      }
    }, this.statusCloseDrainMs);
    timer.unref?.();
    subscriber.closeDrainTimer = timer;
  }

  private broadcastStatus(session: ManagedSession, event: SessionStatusEvent): void {
    const isTerminalExit = event.type === "exit";
    for (const subscriber of [...session.statusSubscribers]) {
      if (subscriber.closed || subscriber.signal.aborted) continue;
      if (subscriber.queue.length >= 64) {
        subscriber.queue.shift();
      }
      subscriber.queue.push(event);
      if (isTerminalExit) {
        subscriber.closingAfterDrain = true;
        this.armStatusCloseDrainTimer(session, subscriber);
      }
      if (!subscriber.draining) {
        void this.drainStatusSubscriber(session, subscriber);
      }
    }
  }

  private async drainStatusSubscriber(
    session: ManagedSession,
    subscriber: StatusSubscriber,
  ): Promise<void> {
    if (subscriber.draining) return;
    subscriber.draining = true;

    try {
      while (!subscriber.closed && !subscriber.signal.aborted && subscriber.queue.length > 0) {
        const next = subscriber.queue.shift();
        if (!next) break;
        try {
          await subscriber.push(next);
        } catch {
          this.detachStatusSubscriber(session, subscriber);
          return;
        }
      }
    } finally {
      subscriber.draining = false;
    }

    if (!subscriber.closed && !subscriber.signal.aborted && subscriber.queue.length > 0) {
      void this.drainStatusSubscriber(session, subscriber);
      return;
    }

    if (!subscriber.closed && subscriber.closingAfterDrain && subscriber.queue.length === 0) {
      this.detachStatusSubscriber(session, subscriber);
    }
  }

  private recordPendingInitialAck(
    session: ManagedSession,
    streamGeneration: number,
    requiredOffset: number,
  ): void {
    if (session.pendingInitialAcks.size >= MAX_PENDING_INITIAL_ACKS) {
      const oldestGeneration = session.pendingInitialAcks.keys().next().value;
      if (oldestGeneration !== undefined) {
        session.pendingInitialAcks.delete(oldestGeneration);
      }
    }
    session.pendingInitialAcks.set(streamGeneration, requiredOffset);
  }

  private readStartupProbeBytes(session: ManagedSession, maxEndOffset: number): Uint8Array {
    const probeStart = session.replayBuffer.startOffset;
    const probeEnd = Math.min(maxEndOffset, probeStart + MAX_STARTUP_PROBE_BYTES);
    if (probeEnd <= probeStart) {
      return new Uint8Array(0);
    }
    const read = session.replayBuffer.readFromOffset(probeStart);
    if (!read.ok || read.chunks.length === 0) {
      return new Uint8Array(0);
    }
    const targetLen = probeEnd - probeStart;
    const merged = new Uint8Array(targetLen);
    let written = 0;
    for (const chunk of read.chunks) {
      if (written >= targetLen) break;
      const take = Math.min(chunk.byteLength, targetLen - written);
      merged.set(chunk.subarray(0, take), written);
      written += take;
    }
    return written === targetLen ? merged : merged.subarray(0, written);
  }

  private promoteNextPrimarySubscriber(session: ManagedSession): void {
    const nextPrimary = session.outputSubscribers.values().next().value;
    if (!nextPrimary) {
      session.primarySubscriberId = null;
      return;
    }
    session.primarySubscriberId = nextPrimary.id;
    if (nextPrimary.initializing || nextPrimary.closed || nextPrimary.signal.aborted) {
      return;
    }
    // Use `nextPrimary.enqueuedEndOffset` (NOT `session.replayBuffer.endOffset`) so
    // overflow-triggered promotion mid-broadcast emits the promotion frame at
    // the exact monotonic offset preceding the still-unencoded current broadcast chunk!
    const offset = nextPrimary.enqueuedEndOffset;

    // R8-M1: If a secondary viewer is promoted before initial startup was acknowledged
    // while the session is still alive, deliver an out-of-band STREAM_FLAG_STARTUP_PROBE
    // carrying unconfirmed startup bytes (without advancing enqueuedEndOffset) and
    // authorize its streamGeneration to acknowledge initial attach.
    if (!session.initialAttachCompleted && session.alive) {
      const startupBytes = this.readStartupProbeBytes(session, offset);
      this.recordPendingInitialAck(session, nextPrimary.streamGeneration, offset);
      const promotionFrame = encodeStreamFrame({
        flags:
          STREAM_FLAG_PRIMARY_VIEWER |
          STREAM_FLAG_INITIAL |
          STREAM_FLAG_STARTUP_PROBE |
          STREAM_FLAG_SESSION_ALIVE,
        offset,
        streamGeneration: nextPrimary.streamGeneration,
        payload: startupBytes,
      });
      this.enqueueOutputFrame(session, nextPrimary, {
        frame: promotionFrame,
        payloadBytes: startupBytes.byteLength,
        endOffset: offset,
      });
      return;
    }

    const promotionFrame = encodeStreamFrame({
      flags: STREAM_FLAG_PRIMARY_VIEWER,
      offset,
      streamGeneration: nextPrimary.streamGeneration,
      payload: new Uint8Array(0),
    });
    this.enqueueOutputFrame(session, nextPrimary, {
      frame: promotionFrame,
      payloadBytes: 0,
      endOffset: offset,
    });
  }

  private detachOutputSubscriber(
    session: ManagedSession,
    subscriber: OutputSubscriber,
    rejectionError: Error | null,
  ): void {
    if (subscriber.closed) return;
    subscriber.closed = true;
    if (subscriber.closeFlushTimer !== null) {
      clearTimeout(subscriber.closeFlushTimer);
      subscriber.closeFlushTimer = null;
    }
    subscriber.queue.length = 0;
    subscriber.queuedBytes = 0;
    session.outputSubscribers.delete(subscriber);
    subscriber.signal.removeEventListener("abort", subscriber.onAbort);

    if (!subscriber.settled) {
      subscriber.settled = true;
      if (rejectionError !== null) {
        subscriber.rejectLifecycle(rejectionError);
      } else {
        subscriber.resolveLifecycle();
      }
    }

    const wasPrimary = session.primarySubscriberId === subscriber.id;
    if (wasPrimary) {
      this.promoteNextPrimarySubscriber(session);
    }

    if (
      this.sessions.get(session.sessionId) === session &&
      session.alive &&
      session.outputSubscribers.size === 0
    ) {
      if (
        session.watchRefs > 0 ||
        this.hasActiveTabLease(session.sessionId) ||
        this.isWorkspaceWatched(session.workspaceId)
      ) {
        session.detachedAt = null;
        this.clearDetachTimer(session);
      } else {
        session.detachedAt = this.now();
        this.scheduleDetachTimer(session);
      }
    }
  }

  private notifySessionWatchers(session: ManagedSession, exists: boolean): void {
    if (this.disposed) return;
    const watcherSet = this.sessionWatchers.get(session.sessionId);
    if (!watcherSet || watcherSet.size === 0) return;

    const sessionWorkspace = session.workspaceId.trim();
    const event: SessionWatchEvent = {
      sessionId: session.sessionId,
      exists,
      alive: exists ? session.alive : false,
      exitCode: session.exitCode,
      title: exists ? session.title : null,
    };

    for (const watcher of [...watcherSet]) {
      if (watcher.closed || watcher.signal.aborted) continue;
      if (watcher.workspaceId !== sessionWorkspace) continue;
      if (watcher.queue.length >= 128) {
        watcher.queue.shift();
      }
      watcher.queue.push(event);
      if (!watcher.draining) {
        void this.drainSessionWatchSubscriber(watcher);
      }
    }
  }

  private async drainSessionWatchSubscriber(watcher: SessionWatchSubscriber): Promise<void> {
    if (watcher.draining) return;
    watcher.draining = true;

    try {
      while (!watcher.closed && !watcher.signal.aborted && watcher.queue.length > 0) {
        const next = watcher.queue.shift();
        if (!next) break;
        try {
          await watcher.push(next);
        } catch {
          this.detachSessionWatchSubscriber(watcher);
          return;
        }
      }
    } finally {
      watcher.draining = false;
    }

    if (!watcher.closed && !watcher.signal.aborted && watcher.queue.length > 0) {
      void this.drainSessionWatchSubscriber(watcher);
    }
  }

  private detachSessionWatchSubscriber(watcher: SessionWatchSubscriber): void {
    if (watcher.closed) return;
    watcher.closed = true;
    watcher.queue.length = 0;
    watcher.signal.removeEventListener("abort", watcher.onAbort);
    this.activeSessionWatches.delete(watcher);

    for (const sid of watcher.sessionIds) {
      const watcherSet = this.sessionWatchers.get(sid);
      if (watcherSet) {
        watcherSet.delete(watcher);
        if (watcherSet.size === 0) {
          this.sessionWatchers.delete(sid);
        }
      }
    }

    const currentNow = this.now();
    for (const session of watcher.watchedSessions) {
      session.watchRefs = Math.max(0, session.watchRefs - 1);
      if (
        !this.disposed &&
        this.sessions.get(session.sessionId) === session &&
        session.alive &&
        session.outputSubscribers.size === 0 &&
        session.watchRefs === 0 &&
        !this.hasActiveTabLease(session.sessionId) &&
        !this.isWorkspaceWatched(session.workspaceId)
      ) {
        session.detachedAt = currentNow;
        this.scheduleDetachTimer(session);
      }
    }
    watcher.watchedSessions.clear();

    if (!watcher.settled) {
      watcher.settled = true;
      watcher.resolveLifecycle();
    }
  }

  private notifyWorkspaceWatchers(workspaceId: string): void {
    if (this.disposed) return;
    const normalized = workspaceId.trim();
    const watcherSet = this.workspaceWatchers.get(normalized);
    if (!watcherSet || watcherSet.size === 0) return;

    for (const watcher of [...watcherSet]) {
      if (watcher.closed || watcher.signal.aborted) continue;
      watcher.dirty = true;
      if (!watcher.draining) {
        void this.drainWorkspaceWatcher(watcher);
      }
    }
  }

  private async drainWorkspaceWatcher(watcher: WorkspaceSessionWatcher): Promise<void> {
    if (watcher.draining) return;
    watcher.draining = true;

    try {
      while (!watcher.closed && !watcher.signal.aborted && watcher.dirty) {
        watcher.dirty = false;
        const snapshot: WorkspaceSessionsEvent = {
          sessions: this.listSessions(watcher.workspaceId),
        };
        try {
          await watcher.push(snapshot);
        } catch {
          this.detachWorkspaceWatcher(watcher);
          return;
        }
      }
    } finally {
      watcher.draining = false;
    }

    if (!watcher.closed && !watcher.signal.aborted && watcher.dirty) {
      void this.drainWorkspaceWatcher(watcher);
    }
  }

  private detachWorkspaceWatcher(watcher: WorkspaceSessionWatcher): void {
    if (watcher.closed) return;
    watcher.closed = true;
    watcher.dirty = false;
    watcher.signal.removeEventListener("abort", watcher.onAbort);

    const watcherSet = this.workspaceWatchers.get(watcher.workspaceId);
    if (watcherSet) {
      watcherSet.delete(watcher);
      if (watcherSet.size === 0) {
        this.workspaceWatchers.delete(watcher.workspaceId);
      }
    }

    if (!watcher.settled) {
      watcher.settled = true;
      watcher.resolveLifecycle();
    }

    if (!this.disposed && !this.isWorkspaceWatched(watcher.workspaceId)) {
      const now = this.now();
      for (const session of this.sessions.values()) {
        if (
          session.workspaceId.trim() === watcher.workspaceId &&
          session.alive &&
          session.outputSubscribers.size === 0 &&
          session.watchRefs === 0 &&
          !this.hasActiveTabLease(session.sessionId)
        ) {
          session.detachedAt = now;
          this.scheduleDetachTimer(session);
        }
      }
    }
  }

  private detachStatusSubscriber(session: ManagedSession, subscriber: StatusSubscriber): void {
    if (subscriber.closed) return;
    subscriber.closed = true;
    if (subscriber.closeDrainTimer !== null) {
      clearTimeout(subscriber.closeDrainTimer);
      subscriber.closeDrainTimer = null;
    }
    subscriber.queue.length = 0;
    session.statusSubscribers.delete(subscriber);
    subscriber.signal.removeEventListener("abort", subscriber.onAbort);
    if (!subscriber.settled) {
      subscriber.settled = true;
      subscriber.resolveLifecycle();
    }
  }

  private detachAllSubscribers(session: ManagedSession): void {
    // Clear primary owner first so tearing down all subscribers emits zero promotion frames.
    session.primarySubscriberId = null;
    for (const sub of [...session.outputSubscribers]) {
      this.detachOutputSubscriber(session, sub, null);
    }
    for (const sub of [...session.statusSubscribers]) {
      this.detachStatusSubscriber(session, sub);
    }
  }
}
