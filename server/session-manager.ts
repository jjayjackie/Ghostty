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
import {
  STREAM_FLAG_CATCHUP,
  STREAM_FLAG_REPLAY,
  STREAM_FLAG_REPLAY_END,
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
export const DEFAULT_DETACHED_SESSION_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_MIN_DETACHED_EVICTION_AGE_MS = 30 * 1000; // 30 seconds
export const DEFAULT_MAX_SUBSCRIBER_QUEUE_CHUNKS = 512;
export const DEFAULT_MAX_SUBSCRIBER_QUEUE_BYTES = 2 * 1024 * 1024; // 2 MiB payload cap (fits full 2 MiB replay cleanly)
export const DEFAULT_CLOSE_SIGTERM_DELAY_MS = 1500;
export const DEFAULT_CLOSE_SIGKILL_DELAY_MS = 1500;
export const DEFAULT_DISPOSE_TIMEOUT_MS = 5000;
const DISPOSE_SIGKILL_DELAY_MS = 1000;
const REPLAY_COALESCE_THRESHOLD = 64;
const REPLAY_COALESCE_CHUNK_BYTES = 32 * 1024;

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
  minDetachedEvictionAgeMs?: number;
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

export interface CreateSessionReadyOptions {
  readyTimeoutMs?: number;
  earlyExitWindowMs?: number;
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

interface QueuedStreamFrame {
  readonly frame: Uint8Array;
  readonly payloadBytes: number;
  readonly endOffset: number;
}

interface OutputSubscriber {
  readonly streamGeneration: number;
  queue: QueuedStreamFrame[];
  queuedBytes: number;
  lastDeliveredOffset: number;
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
  provisional: boolean;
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
  private readonly minDetachedEvictionAgeMs: number;
  private readonly maxSubscriberQueueChunks: number;
  private readonly maxSubscriberQueueBytes: number;
  private readonly closeSigtermDelayMs: number;
  private readonly closeSigkillDelayMs: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly closingProcesses = new Set<ClosingProcessEntry>();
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
    this.detachedSessionTtlMs =
      options?.detachedSessionTtlMs === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : Math.max(
            0,
            Math.floor(options?.detachedSessionTtlMs ?? DEFAULT_DETACHED_SESSION_TTL_MS),
          );
    this.minDetachedEvictionAgeMs = Math.max(
      0,
      Math.floor(options?.minDetachedEvictionAgeMs ?? DEFAULT_MIN_DETACHED_EVICTION_AGE_MS),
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
      provisional: false,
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
      const chunkOffset = session.replayBuffer.endOffset;
      session.replayBuffer.push(safeChunk);
      const chunkEndOffset = chunkOffset + safeChunk.byteLength;

      for (const subscriber of [...session.outputSubscribers]) {
        const frame = encodeStreamFrame({
          flags: 0,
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
      ready: true,
    };
  }

  /**
   * Spawns a session and verifies startup readiness before returning:
   * - awaits backend `waitReady()` (e.g. Python bridge `O_CLOEXEC` exec handshake)
   * - observes a brief early-exit window so immediate non-zero failures (vanished
   *   tmux attach targets or broken shell binaries) clean up and reject cleanly
   *   without disrupting any previous working session during atomic handover.
   */
  async createSessionReady(
    params: CreateSessionParams,
    options?: CreateSessionReadyOptions,
  ): Promise<CreateSessionOutput> {
    const created = this.createSession(params);
    const session = this.sessions.get(created.sessionId);
    if (!session) {
      throw new Error("Session terminated immediately after creation");
    }

    session.provisional = true;
    const readyTimeoutMs = options?.readyTimeoutMs ?? 3000;
    const earlyExitWindowMs = Math.max(0, options?.earlyExitWindowMs ?? 30);

    try {
      if (typeof session.pty.waitReady === "function") {
        await session.pty.waitReady(readyTimeoutMs);
      }

      if (earlyExitWindowMs > 0 && session.alive) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            disposeWatch();
            resolve();
          };
          const disposeWatch = session.pty.onExit(() => finish());
          const timer = setTimeout(finish, earlyExitWindowMs);
          timer.unref?.();
        });
      }
    } catch (err) {
      session.provisional = false;
      this.close(created.sessionId);
      throw err;
    }

    session.provisional = false;
    if (!session.alive && session.exitCode !== 0) {
      const exitCode = session.exitCode ?? 1;
      this.purgeSession(session);
      if (params.tmuxSession) {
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
   * Subscribes to `GTF\x01`-framed binary PTY output starting at an exact
   * monotonic byte offset.
   *
   * - Throws synchronously if the session does not exist or `fromOffset` is out
   *   of `[startOffset, endOffset]` (`ERR_OFFSET_GAP:<startOffset>`), refusing
   *   the subscription immediately.
   * - Emits replay chunks with `STREAM_FLAG_REPLAY`, followed unconditionally
   *   by a 0-byte `STREAM_FLAG_REPLAY_END` boundary frame, then live frames
   *   (`flags: 0`).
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

    const streamGeneration = (++this.nextStreamGeneration >>> 0) || 1;

    let resolveLifecycle!: () => void;
    let rejectLifecycle!: (error: Error) => void;
    const lifecyclePromise = new Promise<void>((resolve, reject) => {
      resolveLifecycle = resolve;
      rejectLifecycle = reject;
    });

    const subscriber: OutputSubscriber = {
      streamGeneration,
      queue: [],
      queuedBytes: 0,
      lastDeliveredOffset: options.fromOffset,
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

    const isHistoricalReplay = options.fromOffset === 0;
    const bufferedFlag = isHistoricalReplay ? STREAM_FLAG_REPLAY : STREAM_FLAG_CATCHUP;

    const replayChunks = coalesceReplayChunks(ringRead.chunks);
    let cursor = options.fromOffset;
    for (const chunk of replayChunks) {
      if (subscriber.closed) break;
      const endOffset = cursor + chunk.byteLength;
      const frame = encodeStreamFrame({
        flags: bufferedFlag,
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

    // Always emit a deterministic 0-byte boundary frame distinguishing historical replay from catch-up
    if (!subscriber.closed) {
      const boundaryFrame = encodeStreamFrame({
        flags: bufferedFlag | STREAM_FLAG_REPLAY_END,
        offset: cursor,
        streamGeneration,
        payload: new Uint8Array(0),
      });
      this.enqueueOutputFrame(session, subscriber, {
        frame: boundaryFrame,
        payloadBytes: 0,
        endOffset: cursor,
      });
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

  /**
   * Escalates all active and already-closing PTYs to SIGTERM (+ SIGKILL fallback)
   * and awaits confirmed exit up to `timeoutMs`. Any process that has not yet
   * emitted `onExit` remains tracked in `closingProcesses` until exit actually occurs.
   */
  async disposeAll(timeoutMs: number = DEFAULT_DISPOSE_TIMEOUT_MS): Promise<DisposeAllResult> {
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

  private enforceSessionCapacity(replaceSessionId?: string): void {
    const totalOccupied = (): number => this.sessions.size + this.closingProcesses.size;

    while (totalOccupied() >= this.maxSessions) {
      // 1. Reclaim oldest exited session first (immediately reduces occupancy without closing PTY)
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

      if (oldestExited) {
        this.purgeSession(oldestExited);
        continue;
      }

      // 2. Allow strictly +1 temporary handover slot when atomically replacing an existing session
      if (
        replaceSessionId !== undefined &&
        this.sessions.has(replaceSessionId) &&
        totalOccupied() < this.maxSessions + 1
      ) {
        return;
      }

      // 3. Reclaim oldest detached idle session older than `minDetachedEvictionAgeMs`
      //    (protects recently detached & provisional sessions from premature eviction)
      const now = this.now();
      let oldestDetached: ManagedSession | null = null;
      for (const candidate of this.sessions.values()) {
        if (
          candidate.alive &&
          !candidate.provisional &&
          candidate.outputSubscribers.size === 0 &&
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

      if (oldestDetached) {
        this.close(oldestDetached.sessionId);
        // If closing transitioned the evicted session into `closingProcesses` asynchronously
        // (and live `sessions.size` is now below `maxSessions` while total occupancy is `<= maxSessions`),
        // allow this single replacement creation to proceed without evicting another session.
        if (this.sessions.size < this.maxSessions && totalOccupied() <= this.maxSessions) {
          return;
        }
        continue;
      }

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
      return;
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

  private enqueueOutputFrame(
    session: ManagedSession,
    subscriber: OutputSubscriber,
    item: QueuedStreamFrame,
  ): void {
    if (subscriber.closed || subscriber.signal.aborted) return;

    // Isolated per-subscriber bounded queue: on overflow, NEVER silently drop
    // bytes and NEVER broadcast a session-wide status error to healthy viewers.
    if (
      subscriber.queue.length + 1 > this.maxSubscriberQueueChunks ||
      subscriber.queuedBytes + item.payloadBytes > this.maxSubscriberQueueBytes
    ) {
      const recoveryMessage = formatStreamRecoveryError(
        "overflow",
        subscriber.lastDeliveredOffset,
      );
      this.detachOutputSubscriber(session, subscriber, new Error(recoveryMessage));
      return;
    }

    subscriber.queue.push(item);
    subscriber.queuedBytes += item.payloadBytes;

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
