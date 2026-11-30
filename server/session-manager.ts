import crypto from "node:crypto";
import type {
  CreateSessionOutput,
  GetSessionOutput,
  PtyBackend,
  SessionStatusEvent,
  SessionSummary,
} from "../shared/contracts";
import { spawnPty, type PtyProcess, type PtySpawner } from "./pty-adapter";

export const DEFAULT_MAX_SESSIONS = 32;
export const DEFAULT_MAX_REPLAY_BYTES = 1024 * 1024; // 1 MiB
export const MAX_CONFIGURED_REPLAY_BYTES = 8 * 1024 * 1024; // 8 MiB
export const DEFAULT_EXITED_SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_MAX_SUBSCRIBER_QUEUE_CHUNKS = 512;
export const DEFAULT_MAX_SUBSCRIBER_QUEUE_BYTES = 4 * 1024 * 1024; // 4 MiB
const CLOSE_GRACE_MS = 300;

export interface SessionManagerOptions {
  spawner?: PtySpawner;
  maxSessions?: number;
  defaultMaxReplayBytes?: number;
  exitedSessionTtlMs?: number;
  maxSubscriberQueueChunks?: number;
  maxSubscriberQueueBytes?: number;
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
  preferredBackend?: PtyBackend | "auto";
}

export interface SubscribeOutputOptions {
  replay: boolean;
  push: (chunk: Uint8Array) => Promise<void>;
  signal: AbortSignal;
}

export interface SubscribeStatusOptions {
  push: (event: SessionStatusEvent) => Promise<void>;
  signal: AbortSignal;
}

interface OutputSubscriber {
  queue: Uint8Array[];
  queuedBytes: number;
  draining: boolean;
  closed: boolean;
  push: (chunk: Uint8Array) => Promise<void>;
  signal: AbortSignal;
  onAbort: () => void;
}

interface StatusSubscriber {
  queue: SessionStatusEvent[];
  draining: boolean;
  closed: boolean;
  push: (event: SessionStatusEvent) => Promise<void>;
  signal: AbortSignal;
  onAbort: () => void;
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
  gcTimer: ReturnType<typeof setTimeout> | null;
  disposeDataListener: () => void;
  disposeExitListener: () => void;
}

function copyUint8Array(source: Uint8Array): Uint8Array {
  const copy = new Uint8Array(source.byteLength);
  copy.set(source);
  return copy;
}

/**
 * Converts the user-facing `scrollbackMb` setting (1..100 MB client scrollback)
 * into a bounded server-side replay buffer byte limit (1..8 MiB).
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
 * for instant terminal replay when reconnecting or switching workspace tabs.
 */
export class ReplayRingBuffer {
  readonly maxBytes: number;
  private chunks: Uint8Array[] = [];
  private totalBytes = 0;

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

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;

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
  private readonly maxSubscriberQueueChunks: number;
  private readonly maxSubscriberQueueBytes: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly pendingKillTimers = new Set<ReturnType<typeof setTimeout>>();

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
    this.maxSubscriberQueueChunks = Math.max(
      1,
      Math.floor(options?.maxSubscriberQueueChunks ?? DEFAULT_MAX_SUBSCRIBER_QUEUE_CHUNKS),
    );
    this.maxSubscriberQueueBytes = Math.max(
      1,
      Math.floor(options?.maxSubscriberQueueBytes ?? DEFAULT_MAX_SUBSCRIBER_QUEUE_BYTES),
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

  createSession(params: CreateSessionParams): CreateSessionOutput {
    this.enforceSessionCapacity();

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
      gcTimer: null,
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
      this.broadcastStatus(session, { type: "exit", exitCode });
      this.scheduleSessionGc(session);
    });

    this.sessions.set(sessionId, session);

    return {
      sessionId,
      cwd: session.cwd,
      shell: session.shell,
      backend: session.backend,
      createdAt: session.createdAt,
      tmuxSession: session.tmuxSession,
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

  write(sessionId: string, data: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !session.alive) return false;
    try {
      session.pty.write(data);
      return true;
    } catch {
      return false;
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
    this.detachAllSubscribers(session);
    session.disposeDataListener();
    session.disposeExitListener();

    if (session.alive) {
      session.alive = false;
      const graceState: {
        exited: boolean;
        timer: ReturnType<typeof setTimeout> | null;
      } = {
        exited: false,
        timer: null,
      };
      const disposeGraceExit = session.pty.onExit(() => {
        graceState.exited = true;
        if (graceState.timer !== null) {
          clearTimeout(graceState.timer);
          this.pendingKillTimers.delete(graceState.timer);
          graceState.timer = null;
        }
      });

      try {
        session.pty.kill("SIGHUP");
      } catch {
        // Ignore if already dead
      }

      if (graceState.exited) {
        disposeGraceExit();
      } else {
        const timer = setTimeout(() => {
          this.pendingKillTimers.delete(timer);
          graceState.timer = null;
          disposeGraceExit();
          if (!graceState.exited) {
            try {
              session.pty.kill("SIGTERM");
            } catch {
              // Ignore if already dead
            }
          }
        }, CLOSE_GRACE_MS);
        graceState.timer = timer;
        timer.unref?.();
        this.pendingKillTimers.add(timer);
      }
    }

    return true;
  }

  subscribeOutput(sessionId: string, options: SubscribeOutputOptions): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Terminal session not found: ${sessionId}`);
    }
    if (options.signal.aborted) {
      return;
    }

    const subscriber: OutputSubscriber = {
      queue: [],
      queuedBytes: 0,
      draining: false,
      closed: false,
      push: options.push,
      signal: options.signal,
      onAbort: () => {
        this.detachOutputSubscriber(session, subscriber);
      },
    };

    if (options.replay) {
      const replayChunks = session.replayBuffer.snapshot();
      for (const chunk of replayChunks) {
        subscriber.queue.push(chunk);
        subscriber.queuedBytes += chunk.byteLength;
      }
    }

    session.outputSubscribers.add(subscriber);
    options.signal.addEventListener("abort", subscriber.onAbort, { once: true });

    if (subscriber.queue.length > 0) {
      void this.drainOutputSubscriber(session, subscriber);
    }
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
    for (const timer of this.pendingKillTimers) {
      clearTimeout(timer);
    }
    this.pendingKillTimers.clear();

    for (const session of this.sessions.values()) {
      this.clearSessionGcTimer(session);
      this.detachAllSubscribers(session);
      session.disposeDataListener();
      session.disposeExitListener();

      if (session.alive) {
        session.alive = false;
        try {
          session.pty.kill("SIGHUP");
        } catch {
          // Ignore
        }
        try {
          session.pty.kill("SIGTERM");
        } catch {
          // Ignore
        }
      }
    }

    this.sessions.clear();
  }

  private enforceSessionCapacity(): void {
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

      if (!oldestExited) {
        throw new Error(
          `Maximum concurrent terminal sessions (${this.maxSessions}) reached`,
        );
      }

      this.purgeSession(oldestExited);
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

    const byteCap = Math.max(this.maxSubscriberQueueBytes, session.maxReplayBytes);
    const toQueue =
      chunk.byteLength > byteCap
        ? copyUint8Array(chunk.subarray(chunk.byteLength - byteCap))
        : copyUint8Array(chunk);

    while (
      subscriber.queue.length >= this.maxSubscriberQueueChunks ||
      (subscriber.queue.length > 0 && subscriber.queuedBytes + toQueue.byteLength > byteCap)
    ) {
      const dropped = subscriber.queue.shift();
      if (dropped) {
        subscriber.queuedBytes -= dropped.byteLength;
      }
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
          this.detachOutputSubscriber(session, subscriber);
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

  private detachOutputSubscriber(session: ManagedSession, subscriber: OutputSubscriber): void {
    if (subscriber.closed) return;
    subscriber.closed = true;
    subscriber.queue.length = 0;
    subscriber.queuedBytes = 0;
    session.outputSubscribers.delete(subscriber);
    subscriber.signal.removeEventListener("abort", subscriber.onAbort);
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
      this.detachOutputSubscriber(session, sub);
    }
    for (const sub of [...session.statusSubscribers]) {
      this.detachStatusSubscriber(session, sub);
    }
  }
}
