import crypto from "node:crypto";
import {
  formatStreamRecoveryError,
  type CreateSessionOutput,
  type GetSessionOutput,
  type PtyBackend,
  type SessionStatusEvent,
  type SessionSummary,
  type WriteInputOutput,
} from "../shared/contracts";
import { spawnPty, type PtyProcess, type PtySpawner } from "./pty-adapter";

export const DEFAULT_MAX_SESSIONS = 32;
export const DEFAULT_MAX_REPLAY_BYTES = 1024 * 1024; // 1 MiB
export const MAX_CONFIGURED_REPLAY_BYTES = 2 * 1024 * 1024; // 2 MiB (matches unified subscriber queue cap)
export const DEFAULT_EXITED_SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_DETACHED_SESSION_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_MAX_SUBSCRIBER_QUEUE_CHUNKS = 512;
export const DEFAULT_MAX_SUBSCRIBER_QUEUE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_CLOSE_SIGTERM_DELAY_MS = 1500;
export const DEFAULT_CLOSE_SIGKILL_DELAY_MS = 1500;
const DISPOSE_SIGKILL_DELAY_MS = 1000;
const REPLAY_COALESCE_THRESHOLD = 64;
const REPLAY_COALESCE_CHUNK_BYTES = 32 * 1024;

export interface SessionManagerOptions {
  spawner?: PtySpawner;
  maxSessions?: number;
  defaultMaxReplayBytes?: number;
  exitedSessionTtlMs?: number;
  detachedSessionTtlMs?: number;
  maxSubscriberQueueChunks?: number;
  maxSubscriberQueueBytes?: number;
  closeSigtermDelayMs?: number;
  closeSigkillDelayMs?: number;
  now?: () => number;
}

export interface CreateSessionParams {
  workspaceId: string;
  cwd: string;
  shell: string;
  args?: readonly string[];
  cols: number;
  rows: number;
  env?: NodeJS.ProcessEnv;
  maxReplayBytes?: number;
  tmuxSession?: string | null;
  replaceSessionId?: string;
  preferredBackend?: PtyBackend | "auto";
}

export interface SubscribeOutputOptions {
  fromOffset: number;
  push: (chunk: Uint8Array) => Promise<void>;
  signal: AbortSignal;
}

export interface SubscribeStatusOptions {
  push: (event: SessionStatusEvent) => Promise<void>;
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

interface OutputSubscriber {
  queue: Uint8Array[];
  queuedBytes: number;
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
  queue: SessionStatusEvent[];
  draining: boolean;
  closed: boolean;
  push: (event: SessionStatusEvent) => Promise<void>;
  signal: AbortSignal;
  onAbort: () => void;
}

interface ClosingProcessEntry {
  readonly pty: PtyProcess;
  readonly timers: Set<ReturnType<typeof setTimeout>>;
  disposeExit: () => void;
  exited: boolean;
}

interface ManagedSession {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly cwd: string;
  readonly shell: string;
  readonly backend: PtyBackend;
  readonly createdAt: number;
  readonly maxReplayBytes: number;
  readonly tmuxSession: string | null;
  readonly pty: PtyProcess;
  readonly replayBuffer: ReplayRingBuffer;
  readonly outputSubscribers: Set<OutputSubscriber>;
  readonly statusSubscribers: Set<StatusSubscriber>;
  cols: number;
  rows: number;
  alive: boolean;
  exitCode: number | null;
  exitedAt: number | null;
  detachedAt: number | null;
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
  private readonly maxSubscriberQueueChunks: number;
  private readonly maxSubscriberQueueBytes: number;
  private readonly closeSigtermDelayMs: number;
  private readonly closeSigkillDelayMs: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly closingProcesses = new Set<ClosingProcessEntry>();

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
    this.detachedSessionTtlMs =
      options?.detachedSessionTtlMs === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : Math.max(
            0,
            Math.floor(options?.detachedSessionTtlMs ?? DEFAULT_DETACHED_SESSION_TTL_MS),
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
    this.now = options?.now ?? (() => Date.now());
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

  createSession(params: CreateSessionParams): CreateSessionOutput {
    this.enforceSessionCapacity(params.replaceSessionId);

    const cols = Math.min(500, Math.max(10, Math.floor(params.cols)));
    const rows = Math.min(200, Math.max(4, Math.floor(params.rows)));
    const maxReplayBytes =
      params.maxReplayBytes !== undefined && Number.isFinite(params.maxReplayBytes)
        ? Math.max(1, Math.floor(params.maxReplayBytes))
        : this.defaultMaxReplayBytes;

    const pty = this.spawner({
      shell: params.shell,
      args: params.args,
      cwd: params.cwd,
      cols,
      rows,
      env: params.env,
      preferredBackend: params.preferredBackend,
    });

    const sessionId = crypto.randomUUID();
    const createdAt = this.now();
    const tmuxSession = params.tmuxSession ?? null;

    const session: ManagedSession = {
      sessionId,
      workspaceId: params.workspaceId,
      cwd: params.cwd,
      shell: params.shell,
      backend: pty.backend,
      createdAt,
      maxReplayBytes,
      tmuxSession,
      pty,
      replayBuffer: new ReplayRingBuffer(maxReplayBytes),
      outputSubscribers: new Set(),
      statusSubscribers: new Set(),
      cols,
      rows,
      alive: true,
      exitCode: null,
      exitedAt: null,
      detachedAt: createdAt,
      gcTimer: null,
      detachTimer: null,
      disposeDataListener: () => {},
      disposeExitListener: () => {},
    };

    session.disposeDataListener = pty.onData((chunk) => {
      if (chunk.byteLength === 0) return;
      const safeChunk = copyUint8Array(chunk);
      session.replayBuffer.push(safeChunk);
      for (const subscriber of [...session.outputSubscribers]) {
        this.enqueueOutputChunk(session, subscriber, safeChunk);
      }
    });

    session.disposeExitListener = pty.onExit((exitCode) => {
      if (!session.alive) return;
      session.alive = false;
      session.exitCode = exitCode;
      session.exitedAt = this.now();
      session.detachedAt = null;
      this.clearDetachTimer(session);
      this.broadcastStatus(session, { type: "exit", exitCode });
      this.scheduleSessionGc(session);
    });

    this.sessions.set(sessionId, session);
    this.scheduleDetachTimer(session);

    return {
      sessionId,
      cwd: session.cwd,
      shell: session.shell,
      backend: session.backend,
      createdAt: session.createdAt,
      tmuxSession: session.tmuxSession,
      streamOffset: 0,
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
      });
    }

    summaries.sort((a, b) => a.createdAt - b.createdAt);
    return summaries;
  }

  write(sessionId: string, data: string): WriteInputOutput {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: "Session not found" };
    }
    if (!session.alive) {
      return { ok: false, error: "Session exited" };
    }
    try {
      const result = session.pty.write(data);
      return { ok: result.ok, error: result.error };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to write to session",
      };
    }
  }

  resize(sessionId: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !session.alive) return false;
    const safeCols = Math.min(500, Math.max(10, Math.floor(cols)));
    const safeRows = Math.min(200, Math.max(4, Math.floor(rows)));
    try {
      session.cols = safeCols;
      session.rows = safeRows;
      session.pty.resize(safeCols, safeRows);
      return true;
    } catch {
      return false;
    }
  }

  close(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    this.sessions.delete(sessionId);
    this.clearSessionGcTimer(session);
    this.clearDetachTimer(session);
    this.detachAllSubscribers(session);
    session.disposeDataListener();
    session.disposeExitListener();

    if (session.alive) {
      session.alive = false;
      this.beginProcessShutdown(session.pty, false);
    }

    return true;
  }

  /**
   * Subscribes to binary PTY output starting at an exact monotonic byte offset.
   *
   * - Throws synchronously if the session does not exist or `fromOffset` is out
   *   of `[startOffset, endOffset]` (`ERR_OFFSET_GAP:<startOffset>`), refusing
   *   the subscription immediately.
   * - Returns a pending Promise that stays open until `signal` aborts (resolves
   *   cleanly) or rejects with `ERR_BACKPRESSURE_OVERFLOW:<endOffset>` if this
   *   subscriber overflows its bounded queue (never silently dropping chunks).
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

    let resolveLifecycle!: () => void;
    let rejectLifecycle!: (error: Error) => void;
    const lifecyclePromise = new Promise<void>((resolve, reject) => {
      resolveLifecycle = resolve;
      rejectLifecycle = reject;
    });

    const subscriber: OutputSubscriber = {
      queue: [],
      queuedBytes: 0,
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
    options.signal.addEventListener("abort", subscriber.onAbort, { once: true });

    const replayFrames = coalesceReplayChunks(ringRead.chunks);
    for (const chunk of replayFrames) {
      if (subscriber.closed) break;
      this.enqueueOutputChunk(session, subscriber, chunk);
    }

    return lifecyclePromise;
  }

  subscribeStatus(sessionId: string, options: SubscribeStatusOptions): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Terminal session not found: ${sessionId}`);
    }
    if (options.signal.aborted) {
      return;
    }

    const subscriber: StatusSubscriber = {
      queue: [],
      draining: false,
      closed: false,
      push: options.push,
      signal: options.signal,
      onAbort: () => {
        this.detachStatusSubscriber(session, subscriber);
      },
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

    void this.drainStatusSubscriber(session, subscriber);
  }

  disposeAll(): void {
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

    // Escalate ALL active + previously-closing PTYs straight to SIGTERM + short SIGKILL deadline
    for (const entry of [...this.closingProcesses]) {
      this.escalateImmediateDispose(entry);
    }
  }

  private enforceSessionCapacity(replaceSessionId?: string): void {
    while (this.sessions.size >= this.maxSessions) {
      let oldestExited: ManagedSession | null = null;
      for (const candidate of this.sessions.values()) {
        if (!candidate.alive) {
          if (
            oldestExited === null ||
            (candidate.exitedAt ?? candidate.createdAt) <
              (oldestExited.exitedAt ?? oldestExited.createdAt)
          ) {
            oldestExited = candidate;
          }
        }
      }

      if (oldestExited) {
        this.purgeSession(oldestExited);
        continue;
      }

      // Allow strictly +1 temporary handover slot when atomically replacing an existing session
      if (
        replaceSessionId !== undefined &&
        this.sessions.has(replaceSessionId) &&
        this.sessions.size < this.maxSessions + 1
      ) {
        return;
      }

      throw new Error(
        `Maximum concurrent terminal sessions (${this.maxSessions}) reached`,
      );
    }
  }

  private trackClosingProcess(pty: PtyProcess): ClosingProcessEntry {
    const entry: ClosingProcessEntry = {
      pty,
      timers: new Set(),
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
  }

  private beginProcessShutdown(pty: PtyProcess, immediate: boolean): void {
    const entry = this.trackClosingProcess(pty);
    if (immediate) {
      this.escalateImmediateDispose(entry);
      return;
    }

    try {
      pty.kill("SIGHUP");
    } catch {
      // Ignore if already dead
    }

    if (entry.exited) return;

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

    const killDelay = Math.min(this.closeSigkillDelayMs, DISPOSE_SIGKILL_DELAY_MS);
    const killTimer = setTimeout(() => {
      entry.timers.delete(killTimer);
      if (entry.exited) return;
      try {
        entry.pty.kill("SIGKILL");
      } catch {
        // Ignore
      }
      this.finishClosingProcess(entry);
    }, killDelay);
    killTimer.unref?.();
    entry.timers.add(killTimer);
  }

  private scheduleDetachTimer(session: ManagedSession): void {
    this.clearDetachTimer(session);
    if (!session.alive || session.outputSubscribers.size > 0) {
      return;
    }
    if (!Number.isFinite(this.detachedSessionTtlMs)) {
      return;
    }
    const timer = setTimeout(() => {
      session.detachTimer = null;
      if (
        this.sessions.get(session.sessionId) === session &&
        session.alive &&
        session.outputSubscribers.size === 0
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
    this.sessions.delete(session.sessionId);
    this.clearSessionGcTimer(session);
    this.clearDetachTimer(session);
    this.detachAllSubscribers(session);
    session.disposeDataListener();
    session.disposeExitListener();
    session.replayBuffer.clear();
  }

  private enqueueOutputChunk(
    session: ManagedSession,
    subscriber: OutputSubscriber,
    chunk: Uint8Array,
  ): void {
    if (subscriber.closed || subscriber.signal.aborted) return;

    const toQueue = copyUint8Array(chunk);

    // Unified bounded queue: never silently drop chunks — overflow terminates
    // this subscriber cleanly with an explicit recovery error carrying nextOffset.
    if (
      subscriber.queue.length + 1 > this.maxSubscriberQueueChunks ||
      subscriber.queuedBytes + toQueue.byteLength > this.maxSubscriberQueueBytes
    ) {
      const recoveryMessage = formatStreamRecoveryError(
        "overflow",
        session.replayBuffer.endOffset,
      );
      this.detachOutputSubscriber(session, subscriber, new Error(recoveryMessage));
      this.broadcastStatus(session, { type: "error", message: recoveryMessage });
      return;
    }

    subscriber.queue.push(toQueue);
    subscriber.queuedBytes += toQueue.byteLength;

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
        subscriber.queuedBytes -= next.byteLength;
        try {
          await subscriber.push(next);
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
    }
  }

  private broadcastStatus(session: ManagedSession, event: SessionStatusEvent): void {
    for (const subscriber of [...session.statusSubscribers]) {
      if (subscriber.closed || subscriber.signal.aborted) continue;
      if (subscriber.queue.length >= 64) {
        subscriber.queue.shift();
      }
      subscriber.queue.push(event);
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
    }
  }

  private detachOutputSubscriber(
    session: ManagedSession,
    subscriber: OutputSubscriber,
    rejectionError: Error | null,
  ): void {
    if (subscriber.closed) return;
    subscriber.closed = true;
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

    if (
      this.sessions.get(session.sessionId) === session &&
      session.alive &&
      session.outputSubscribers.size === 0
    ) {
      session.detachedAt = this.now();
      this.scheduleDetachTimer(session);
    }
  }

  private detachStatusSubscriber(session: ManagedSession, subscriber: StatusSubscriber): void {
    if (subscriber.closed) return;
    subscriber.closed = true;
    subscriber.queue.length = 0;
    session.statusSubscribers.delete(subscriber);
    subscriber.signal.removeEventListener("abort", subscriber.onAbort);
  }

  private detachAllSubscribers(session: ManagedSession): void {
    for (const sub of [...session.outputSubscribers]) {
      this.detachOutputSubscriber(session, sub, null);
    }
    for (const sub of [...session.statusSubscribers]) {
      this.detachStatusSubscriber(session, sub);
    }
  }
}
