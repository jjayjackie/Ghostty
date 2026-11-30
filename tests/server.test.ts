import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import type {
  PluginRpcContract,
  PluginSubscriptionContract,
  SettingsDefinition,
} from "@getpaseo/plugin";
import type {
  PluginHandlerContext,
  PluginServerContext,
  PluginSettingsState,
  PluginSubscriptionContext,
} from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import {
  DEFAULT_GHOSTTY_SETTINGS,
  STREAM_ERROR_OFFSET_GAP_PREFIX,
  STREAM_ERROR_OVERFLOW_PREFIX,
  closeSessionRpc,
  createSessionRpc,
  getSessionRpc,
  ghosttySettings,
  listFontsRpc,
  listSessionsRpc,
  listTmuxSessionsRpc,
  parseStreamRecoveryError,
  readFontFileRpc,
  resizeSessionRpc,
  sessionOutputSub,
  sessionStatusSub,
  writeInputRpc,
  type GhosttySettings,
  type SessionStatusEvent,
} from "../shared/contracts";
import {
  ALLOWED_FONT_EXTENSIONS,
  FontDiscoveryService,
  MAX_FONT_FILE_BYTES,
  getDefaultFontDirectories,
  hasValidFontMagicHeader,
  normalizeFontToken,
} from "../server/font-discovery";
import {
  MAX_PENDING_INPUT_BYTES,
  PYTHON_PTY_BRIDGE,
  buildAutoTmuxSessionName,
  buildPtyEnv,
  listTmuxSessions,
  resolveShell,
  resolveTrustedPythonBinary,
  sanitizeTmuxAttachTarget,
  sanitizeTmuxSessionName,
  spawnPythonPty,
  type ExecCommandLike,
  type PtyProcess,
  type PtySpawner,
  type PtyWriteResult,
  type SpawnPtyOptions,
} from "../server/pty-adapter";
import {
  DEFAULT_MAX_REPLAY_BYTES,
  MAX_CONFIGURED_REPLAY_BYTES,
  ReplayRingBuffer,
  SessionManager,
  scrollbackMbToReplayBytes,
} from "../server/session-manager";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encode(text: string): Uint8Array {
  return textEncoder.encode(text);
}

function decodeChunks(chunks: readonly Uint8Array[]): string {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return textDecoder.decode(merged);
}

function makeFakeFontBytes(
  kind: "ttf" | "otf" | "ttc" | "true" | "typ1",
  payloadText = "font-body-padding",
): Buffer {
  const header =
    kind === "ttf"
      ? Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0x0c, 0x00, 0x80, 0x00, 0x03, 0x00, 0x40])
      : kind === "otf"
        ? Buffer.from([0x4f, 0x54, 0x54, 0x4f, 0x00, 0x0c, 0x00, 0x80, 0x00, 0x03, 0x00, 0x40])
        : kind === "ttc"
          ? Buffer.from([0x74, 0x74, 0x63, 0x66, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01])
          : kind === "true"
            ? Buffer.from([0x74, 0x72, 0x75, 0x65, 0x00, 0x0c, 0x00, 0x80, 0x00, 0x03, 0x00, 0x40])
            : Buffer.from([0x74, 0x79, 0x70, 0x31, 0x00, 0x0c, 0x00, 0x80, 0x00, 0x03, 0x00, 0x40]);
  return Buffer.concat([header, Buffer.from(payloadText, "utf8")]);
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

interface MockPtyController {
  readonly options: SpawnPtyOptions;
  readonly pty: PtyProcess;
  readonly writes: string[];
  readonly resizes: Array<{ cols: number; rows: number }>;
  readonly kills: Array<NodeJS.Signals | undefined>;
  nextWriteResult: PtyWriteResult | null;
  emitData(data: string | Uint8Array): void;
  emitExit(exitCode: number): void;
}

function createMockPtyHarness(options?: {
  autoExitOnKill?: boolean;
}): {
  spawner: PtySpawner;
  spawned: MockPtyController[];
} {
  const spawned: MockPtyController[] = [];
  let nextPid = 1000;

  const spawner: PtySpawner = (spawnOpts) => {
    const pid = nextPid++;
    const writes: string[] = [];
    const resizes: Array<{ cols: number; rows: number }> = [];
    const kills: Array<NodeJS.Signals | undefined> = [];
    const dataListeners = new Set<(chunk: Uint8Array) => void>();
    const exitListeners = new Set<(exitCode: number) => void>();
    let exited = false;
    let finalExitCode: number | null = null;

    const emitData = (data: string | Uint8Array): void => {
      if (exited) return;
      const chunk = typeof data === "string" ? encode(data) : new Uint8Array(data);
      for (const listener of [...dataListeners]) {
        listener(chunk);
      }
    };

    const emitExit = (exitCode: number): void => {
      if (exited) return;
      exited = true;
      finalExitCode = exitCode;
      for (const listener of [...exitListeners]) {
        listener(exitCode);
      }
      dataListeners.clear();
      exitListeners.clear();
    };

    let queuedWriteResult: PtyWriteResult | null = null;

    const pty: PtyProcess = {
      backend: spawnOpts.preferredBackend === "python-pty" ? "python-pty" : "node-pty",
      pid,
      write(data: string): PtyWriteResult {
        if (queuedWriteResult !== null) {
          const result = queuedWriteResult;
          queuedWriteResult = null;
          return result;
        }
        writes.push(data);
        return { ok: true, error: null };
      },
      resize(cols: number, rows: number) {
        resizes.push({ cols, rows });
      },
      kill(signal?: NodeJS.Signals) {
        kills.push(signal);
        if (options?.autoExitOnKill) {
          emitExit(0);
        }
      },
      onData(cb) {
        if (exited) return () => {};
        dataListeners.add(cb);
        return () => {
          dataListeners.delete(cb);
        };
      },
      onExit(cb) {
        if (exited && finalExitCode !== null) {
          const code = finalExitCode;
          queueMicrotask(() => cb(code));
          return () => {};
        }
        exitListeners.add(cb);
        return () => {
          exitListeners.delete(cb);
        };
      },
    };

    const controller: MockPtyController = {
      options: spawnOpts,
      pty,
      writes,
      resizes,
      kills,
      get nextWriteResult() {
        return queuedWriteResult;
      },
      set nextWriteResult(value: PtyWriteResult | null) {
        queuedWriteResult = value;
      },
      emitData,
      emitExit,
    };

    spawned.push(controller);
    return pty;
  };

  return { spawner, spawned };
}

describe("ReplayRingBuffer", () => {
  it("appends chunks in FIFO order, tracks offsets, and returns defensive snapshot copies", () => {
    const ring = new ReplayRingBuffer(32);
    const first = encode("hello ");
    const second = encode("world");

    expect(ring.startOffset).toBe(0);
    expect(ring.endOffset).toBe(0);

    ring.push(first);
    ring.push(new Uint8Array(0));
    ring.push(second);

    first[0] = 0x58;

    expect(ring.byteLength).toBe(11);
    expect(ring.chunkCount).toBe(2);
    expect(ring.startOffset).toBe(0);
    expect(ring.endOffset).toBe(11);

    const snap1 = ring.snapshot();
    expect(decodeChunks(snap1)).toBe("hello world");

    snap1[0][0] = 0x5a;
    expect(decodeChunks(ring.snapshot())).toBe("hello world");
  });

  it("evicts oldest bytes and reads exact slices from monotonic byte offsets", () => {
    const ring = new ReplayRingBuffer(10);
    ring.push(encode("123456")); // [0..6)
    ring.push(encode("7890ab")); // [2..12) => "3456" + "7890ab"

    expect(ring.byteLength).toBe(10);
    expect(ring.startOffset).toBe(2);
    expect(ring.endOffset).toBe(12);
    expect(decodeChunks(ring.snapshot())).toBe("34567890ab");

    // Out-of-range offsets fail cleanly
    expect(ring.readFromOffset(0)).toEqual({ ok: false, startOffset: 2, endOffset: 12 });
    expect(ring.readFromOffset(1)).toEqual({ ok: false, startOffset: 2, endOffset: 12 });
    expect(ring.readFromOffset(13)).toEqual({ ok: false, startOffset: 2, endOffset: 12 });
    expect(ring.readFromOffset(-1)).toEqual({ ok: false, startOffset: 2, endOffset: 12 });

    // Valid offsets return exact remaining slices
    const fromStart = ring.readFromOffset(2);
    expect(fromStart.ok).toBe(true);
    if (fromStart.ok) {
      expect(fromStart.nextOffset).toBe(12);
      expect(decodeChunks(fromStart.chunks)).toBe("34567890ab");
    }

    const fromMid = ring.readFromOffset(5);
    expect(fromMid.ok).toBe(true);
    if (fromMid.ok) {
      expect(fromMid.nextOffset).toBe(12);
      expect(decodeChunks(fromMid.chunks)).toBe("67890ab");
    }

    const fromEnd = ring.readFromOffset(12);
    expect(fromEnd).toEqual({ ok: true, chunks: [], nextOffset: 12 });

    ring.push(encode("cdef")); // [6..16) => "7890ab" + "cdef"
    expect(ring.startOffset).toBe(6);
    expect(ring.endOffset).toBe(16);
    expect(decodeChunks(ring.snapshot())).toBe("7890abcdef");
  });

  it("retains only the trailing maxBytes when a single oversized chunk is pushed", () => {
    const ring = new ReplayRingBuffer(6);
    ring.push(encode("old")); // 3 bytes
    ring.push(encode("0123456789")); // +10 -> endOffset 13, startOffset 7

    expect(ring.byteLength).toBe(6);
    expect(ring.chunkCount).toBe(1);
    expect(ring.startOffset).toBe(7);
    expect(ring.endOffset).toBe(13);
    expect(decodeChunks(ring.snapshot())).toBe("456789");
  });

  it("clears buffered data while keeping monotonic offsets and rejects invalid maxBytes", () => {
    const ring = new ReplayRingBuffer(16);
    ring.push(encode("data"));
    expect(ring.endOffset).toBe(4);

    ring.clear();
    expect(ring.byteLength).toBe(0);
    expect(ring.chunkCount).toBe(0);
    expect(ring.startOffset).toBe(4);
    expect(ring.endOffset).toBe(4);
    expect(ring.snapshot()).toEqual([]);

    expect(() => new ReplayRingBuffer(0)).toThrow(RangeError);
    expect(() => new ReplayRingBuffer(-5)).toThrow(RangeError);
    expect(() => new ReplayRingBuffer(Number.NaN)).toThrow(RangeError);
  });

  it("clamps scrollbackMbToReplayBytes between 1 MiB and 2 MiB", () => {
    expect(scrollbackMbToReplayBytes(1)).toBe(DEFAULT_MAX_REPLAY_BYTES);
    expect(scrollbackMbToReplayBytes(0)).toBe(DEFAULT_MAX_REPLAY_BYTES);
    expect(scrollbackMbToReplayBytes(2)).toBe(MAX_CONFIGURED_REPLAY_BYTES);
    expect(scrollbackMbToReplayBytes(100)).toBe(MAX_CONFIGURED_REPLAY_BYTES);
    expect(scrollbackMbToReplayBytes(Number.NaN)).toBe(DEFAULT_MAX_REPLAY_BYTES);
  });
});

describe("SessionManager", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("manages create, get, list, write (with error propagation), and resize lifecycle", () => {
    let clock = 1000;
    const harness = createMockPtyHarness();
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
      now: () => (clock += 10),
    });

    const s1 = manager.createSession({
      workspaceId: "ws-a",
      cwd: "/repo/a",
      shell: "/bin/zsh",
      cols: 120,
      rows: 36,
    });
    const s2 = manager.createSession({
      workspaceId: "ws-b",
      cwd: "/repo/b",
      shell: "/bin/bash",
      cols: 80,
      rows: 24,
      tmuxSession: "$0",
    });

    expect(s1.backend).toBe("node-pty");
    expect(s1.tmuxSession).toBeNull();
    expect(s1.streamOffset).toBe(0);
    expect(s2.tmuxSession).toBe("$0");
    expect(manager.sessionCount).toBe(2);
    expect(manager.activeSessionCount).toBe(2);

    harness.spawned[0].emitData("abcde");

    expect(manager.getSession(s1.sessionId)).toEqual({
      exists: true,
      alive: true,
      exitCode: null,
      cwd: "/repo/a",
      shell: "/bin/zsh",
      cols: 120,
      rows: 36,
      backend: "node-pty",
      streamOffset: 5,
      replayStartOffset: 0,
    });

    expect(manager.getSession("missing-id")).toEqual({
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
    });

    expect(manager.listSessions().map((s) => s.sessionId)).toEqual([s1.sessionId, s2.sessionId]);
    expect(manager.listSessions("ws-b").map((s) => s.sessionId)).toEqual([s2.sessionId]);

    expect(manager.write(s1.sessionId, "ls -la\n")).toEqual({ ok: true, error: null });
    expect(harness.spawned[0].writes).toEqual(["ls -la\n"]);

    // Propagates PTY input backpressure error cleanly (H6)
    harness.spawned[0].nextWriteResult = { ok: false, error: "Input queue full" };
    expect(manager.write(s1.sessionId, "flood")).toEqual({
      ok: false,
      error: "Input queue full",
    });

    expect(manager.resize(s1.sessionId, 140, 42)).toBe(true);
    expect(harness.spawned[0].resizes).toEqual([{ cols: 140, rows: 42 }]);
    expect(manager.getSession(s1.sessionId).cols).toBe(140);
    expect(manager.getSession(s1.sessionId).rows).toBe(42);

    expect(manager.write("missing-id", "x")).toEqual({ ok: false, error: "Session not found" });
    expect(manager.resize("missing-id", 100, 30)).toBe(false);

    manager.disposeAll();
  });

  it("supports exact byte-offset resume, synchronous ERR_OFFSET_GAP refusal, and AbortSignal detach (H4)", async () => {
    const harness = createMockPtyHarness();
    const manager = new SessionManager({
      spawner: harness.spawner,
      defaultMaxReplayBytes: 12,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    const created = manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const proc = harness.spawned[0];

    proc.emitData("012345"); // [0..6)
    proc.emitData("6789"); // [0..10)

    // Subscriber A starts at offset 0 -> gets full "0123456789"
    const subAChunks: Uint8Array[] = [];
    const ctrlA = new AbortController();
    const doneA = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      signal: ctrlA.signal,
      push: async (chunk) => {
        expect(chunk).toBeInstanceOf(Uint8Array);
        subAChunks.push(chunk);
      },
    });

    // Subscriber B resumes from offset 6 -> gets only "6789" (zero duplicate history!)
    const subBChunks: Uint8Array[] = [];
    const ctrlB = new AbortController();
    const doneB = manager.subscribeOutput(created.sessionId, {
      fromOffset: 6,
      signal: ctrlB.signal,
      push: async (chunk) => {
        expect(chunk).toBeInstanceOf(Uint8Array);
        subBChunks.push(chunk);
      },
    });

    await flushMicrotasks();
    expect(decodeChunks(subAChunks)).toBe("0123456789");
    expect(decodeChunks(subBChunks)).toBe("6789");

    proc.emitData("ABCDEF"); // total 16 bytes -> ring keeps [4..16) = "456789ABCDEF"
    await flushMicrotasks();
    expect(decodeChunks(subAChunks)).toBe("0123456789ABCDEF");
    expect(decodeChunks(subBChunks)).toBe("6789ABCDEF");

    // Stale fromOffset=0 (< startOffset=4) throws SYNCHRONOUSLY with ERR_OFFSET_GAP:4
    let gapErr: Error | null = null;
    try {
      void manager.subscribeOutput(created.sessionId, {
        fromOffset: 0,
        signal: new AbortController().signal,
        push: async () => {},
      });
    } catch (err) {
      gapErr = err as Error;
    }
    expect(gapErr).not.toBeNull();
    expect(gapErr?.message).toContain(STREAM_ERROR_OFFSET_GAP_PREFIX);
    expect(parseStreamRecoveryError(gapErr!.message)).toEqual({
      kind: "offset_gap",
      nextOffset: 4,
    });

    // Future fromOffset=99 (> endOffset=16) also throws ERR_OFFSET_GAP:4
    expect(() =>
      manager.subscribeOutput(created.sessionId, {
        fromOffset: 99,
        signal: new AbortController().signal,
        push: async () => {},
      }),
    ).toThrow(`${STREAM_ERROR_OFFSET_GAP_PREFIX}4`);

    // Aborting subscriber A resolves its lifecycle Promise cleanly and detaches immediately
    ctrlA.abort();
    await expect(doneA).resolves.toBeUndefined();
    proc.emitData("!");
    await flushMicrotasks();
    expect(decodeChunks(subAChunks)).toBe("0123456789ABCDEF");
    expect(decodeChunks(subBChunks)).toBe("6789ABCDEF!");

    // Missing session throws synchronously
    expect(() =>
      manager.subscribeOutput("does-not-exist", {
        fromOffset: 0,
        signal: new AbortController().signal,
        push: async () => {},
      }),
    ).toThrow(/not found/i);

    ctrlB.abort();
    await expect(doneB).resolves.toBeUndefined();
    manager.disposeAll();
  });

  it("rejects overflowing slow subscriber with ERR_BACKPRESSURE_OVERFLOW instead of silently dropping bytes (H5)", async () => {
    const harness = createMockPtyHarness();
    const manager = new SessionManager({
      spawner: harness.spawner,
      defaultMaxReplayBytes: 64,
      maxSubscriberQueueChunks: 2,
      maxSubscriberQueueBytes: 64,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    const created = manager.createSession({
      workspaceId: "ws-bp",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const proc = harness.spawned[0];

    let releaseFirstSlowPush!: () => void;
    const slowPushGate = new Promise<void>((resolve) => {
      releaseFirstSlowPush = resolve;
    });
    const slowReceived: string[] = [];
    const fastReceived: string[] = [];
    const statusEvents: SessionStatusEvent[] = [];

    const slowCtrl = new AbortController();
    const fastCtrl = new AbortController();
    const statusCtrl = new AbortController();

    manager.subscribeStatus(created.sessionId, {
      signal: statusCtrl.signal,
      push: async (ev) => {
        statusEvents.push(ev);
      },
    });

    const slowDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      signal: slowCtrl.signal,
      push: async (chunk) => {
        const text = textDecoder.decode(chunk);
        slowReceived.push(text);
        if (slowReceived.length === 1) {
          await slowPushGate;
        }
      },
    });

    const fastDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      signal: fastCtrl.signal,
      push: async (chunk) => {
        fastReceived.push(textDecoder.decode(chunk));
      },
    });

    // Attach catch immediately so Vitest never sees an unhandled rejection before expect()
    const slowResultPromise = slowDone.then(
      () => ({ rejected: false as const, error: null }),
      (err: Error) => ({ rejected: true as const, error: err }),
    );

    for (let i = 0; i < 5; i++) {
      proc.emitData(`c${i}`);
      await flushMicrotasks(2);
    }

    // Fast subscriber received every chunk cleanly without blocking
    expect(fastReceived).toEqual(["c0", "c1", "c2", "c3", "c4"]);

    // Slow subscriber rejected on chunk 4 (queue limit 2 exceeded: c1, c2 queued, c3 overflows)
    const slowOutcome = await slowResultPromise;
    expect(slowOutcome.rejected).toBe(true);
    expect(slowOutcome.error?.message).toContain(STREAM_ERROR_OVERFLOW_PREFIX);
    const parsed = parseStreamRecoveryError(slowOutcome.error!.message);
    expect(parsed?.kind).toBe("overflow");
    expect(parsed?.nextOffset).toBe(8); // c0+c1+c2+c3 = 8 bytes when overflow triggered

    // Status stream also received the overflow error event
    const overflowStatus = statusEvents.find((ev) => ev.type === "error");
    expect(overflowStatus).toEqual({
      type: "error",
      message: `${STREAM_ERROR_OVERFLOW_PREFIX}8`,
    });

    releaseFirstSlowPush();
    await flushMicrotasks(8);
    expect(slowReceived).toEqual(["c0"]);

    fastCtrl.abort();
    statusCtrl.abort();
    await expect(fastDone).resolves.toBeUndefined();
    manager.disposeAll();
  });

  it("reserves +1 handover capacity for replaceSessionId at maxSessions and runs exited TTL GC (H2)", async () => {
    vi.useFakeTimers();
    const harness = createMockPtyHarness();
    const manager = new SessionManager({
      spawner: harness.spawner,
      maxSessions: 2,
      exitedSessionTtlMs: 5000,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    const s1 = manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const s2 = manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });

    // Cannot create 3rd without replaceSessionId
    expect(() =>
      manager.createSession({
        workspaceId: "ws-1",
        cwd: "/tmp",
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
      }),
    ).toThrow(/maximum concurrent/i);

    // Atomic handover with valid replaceSessionId succeeds (+1 temporary slot)
    const sReplacement = manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
      replaceSessionId: s1.sessionId,
    });
    expect(manager.sessionCount).toBe(3);

    // Cannot exceed +1 temporary slot even with replaceSessionId
    expect(() =>
      manager.createSession({
        workspaceId: "ws-1",
        cwd: "/tmp",
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
        replaceSessionId: s2.sessionId,
      }),
    ).toThrow(/maximum concurrent/i);

    // Close old session after handover succeeds -> back at capacity 2
    expect(manager.close(s1.sessionId)).toBe(true);
    expect(manager.sessionCount).toBe(2);

    // Exit s2 and verify status + TTL GC
    const statusEvents: SessionStatusEvent[] = [];
    const statusCtrl = new AbortController();
    manager.subscribeStatus(s2.sessionId, {
      signal: statusCtrl.signal,
      push: async (ev) => {
        statusEvents.push(ev);
      },
    });
    await flushMicrotasks();
    harness.spawned[1].emitExit(42);
    await flushMicrotasks();
    expect(statusEvents).toEqual([
      { type: "connected", shell: "/bin/sh", cwd: "/tmp", backend: "node-pty" },
      { type: "exit", exitCode: 42 },
    ]);
    expect(manager.write(s2.sessionId, "hi")).toEqual({ ok: false, error: "Session exited" });

    vi.advanceTimersByTime(5000);
    expect(manager.getSession(s2.sessionId).exists).toBe(false);
    expect(manager.getSession(sReplacement.sessionId).exists).toBe(true);

    statusCtrl.abort();
    manager.disposeAll();
  });

  it("enforces detach-grace lease expiration and cancels timer when subscriber re-attaches (H3)", async () => {
    vi.useFakeTimers();
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: 1000,
    });

    // Session created and never subscribed expires after detachedSessionTtlMs
    const abandoned = manager.createSession({
      workspaceId: "ws-lease",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    vi.advanceTimersByTime(999);
    expect(manager.getSession(abandoned.sessionId).exists).toBe(true);
    vi.advanceTimersByTime(2);
    expect(manager.getSession(abandoned.sessionId).exists).toBe(false);

    // Attaching a subscriber cancels the lease; detaching restarts it
    const active = manager.createSession({
      workspaceId: "ws-lease",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    vi.advanceTimersByTime(600);
    const ctrl1 = new AbortController();
    const done1 = manager.subscribeOutput(active.sessionId, {
      fromOffset: 0,
      signal: ctrl1.signal,
      push: async () => {},
    });

    // Stays alive indefinitely while attached
    vi.advanceTimersByTime(5000);
    expect(manager.getSession(active.sessionId).exists).toBe(true);

    // Detach -> starts fresh 1000ms grace lease
    ctrl1.abort();
    await done1;
    vi.advanceTimersByTime(700);
    expect(manager.getSession(active.sessionId).exists).toBe(true);

    // Re-attach before grace expires -> cancels lease again
    const ctrl2 = new AbortController();
    const done2 = manager.subscribeOutput(active.sessionId, {
      fromOffset: 0,
      signal: ctrl2.signal,
      push: async () => {},
    });
    vi.advanceTimersByTime(2000);
    expect(manager.getSession(active.sessionId).exists).toBe(true);

    // Final detach -> expires cleanly after 1000ms
    ctrl2.abort();
    await done2;
    vi.advanceTimersByTime(1000);
    expect(manager.getSession(active.sessionId).exists).toBe(false);

    manager.disposeAll();
  });

  it("tracks closing PTYs through SIGHUP -> SIGTERM -> SIGKILL until onExit and escalates in disposeAll (M1)", () => {
    vi.useFakeTimers();
    const harness = createMockPtyHarness({ autoExitOnKill: false });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
      closeSigtermDelayMs: 500,
      closeSigkillDelayMs: 400,
    });

    const s1 = manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const s2 = manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const s3 = manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });

    // s1 ignores SIGHUP and SIGTERM -> escalates all the way to SIGKILL, tracked until onExit
    expect(manager.close(s1.sessionId)).toBe(true);
    expect(manager.closingProcessCount).toBe(1);
    expect(harness.spawned[0].kills).toEqual(["SIGHUP"]);

    vi.advanceTimersByTime(500);
    expect(harness.spawned[0].kills).toEqual(["SIGHUP", "SIGTERM"]);
    expect(manager.closingProcessCount).toBe(1);

    vi.advanceTimersByTime(400);
    expect(harness.spawned[0].kills).toEqual(["SIGHUP", "SIGTERM", "SIGKILL"]);
    expect(manager.closingProcessCount).toBe(1);

    // Only removed from closingProcesses when onExit fires
    harness.spawned[0].emitExit(137);
    expect(manager.closingProcessCount).toBe(0);

    // s2 is mid-SIGHUP grace when disposeAll runs -> BOTH s2 (closing) and s3 (active) escalate immediately
    expect(manager.close(s2.sessionId)).toBe(true);
    expect(harness.spawned[1].kills).toEqual(["SIGHUP"]);
    expect(manager.closingProcessCount).toBe(1);

    manager.disposeAll();
    expect(manager.sessionCount).toBe(0);
    expect(harness.spawned[1].kills).toEqual(["SIGHUP", "SIGTERM"]);
    expect(harness.spawned[2].kills).toEqual(["SIGTERM"]);

    // Short SIGKILL deadline fires for processes still ignoring SIGTERM
    vi.advanceTimersByTime(400);
    expect(harness.spawned[1].kills).toEqual(["SIGHUP", "SIGTERM", "SIGKILL"]);
    expect(harness.spawned[2].kills).toEqual(["SIGTERM", "SIGKILL"]);
    expect(manager.closingProcessCount).toBe(0);
  });
});

describe("FontDiscoveryService", () => {
  let tmpRoot: string;
  let fontsDir: string;
  let outsideDir: string;
  let homeDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ghostty-fonts-test-"));
    fontsDir = path.join(tmpRoot, "fonts");
    outsideDir = path.join(tmpRoot, "outside");
    homeDir = path.join(tmpRoot, "home");
    await fs.mkdir(fontsDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.mkdir(path.join(homeDir, "Library", "Fonts"), { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("validates font magic headers, discovers 4 roles with revisions, and blocks symlink escapes (M2)", async () => {
    expect(hasValidFontMagicHeader(makeFakeFontBytes("ttf"))).toBe(true);
    expect(hasValidFontMagicHeader(makeFakeFontBytes("otf"))).toBe(true);
    expect(hasValidFontMagicHeader(makeFakeFontBytes("ttc"))).toBe(true);
    expect(hasValidFontMagicHeader(makeFakeFontBytes("true"))).toBe(true);
    expect(hasValidFontMagicHeader(makeFakeFontBytes("typ1"))).toBe(true);
    expect(hasValidFontMagicHeader(Buffer.from("plain text file content"))).toBe(false);
    expect(hasValidFontMagicHeader(Buffer.from([0x00, 0x01, 0x00, 0x00]))).toBe(false); // < 12 bytes

    await fs.writeFile(path.join(fontsDir, "JetBrainsMono-BoldItalic.ttf"), makeFakeFontBytes("ttf", "bi"));
    await fs.writeFile(path.join(fontsDir, "JetBrainsMono-Regular.ttf"), makeFakeFontBytes("ttf", "reg"));
    await fs.writeFile(path.join(fontsDir, "Menlo.ttc"), makeFakeFontBytes("ttc", "menlo"));
    await fs.writeFile(path.join(fontsDir, "SymbolsNerdFontMono-Regular.ttf"), makeFakeFontBytes("ttf", "nerd"));
    await fs.writeFile(path.join(fontsDir, "NotoSansCJKsc-Regular.otf"), makeFakeFontBytes("otf", "cjk"));
    await fs.writeFile(path.join(fontsDir, "NotoColorEmoji.ttf"), makeFakeFontBytes("ttf", "emoji"));
    // Disguised non-font bytes with .ttf extension must be rejected!
    await fs.writeFile(path.join(fontsDir, "FakeMono.ttf"), Buffer.from("definitely not a real font!"));
    await fs.writeFile(path.join(fontsDir, "notes.txt"), Buffer.from("not a font"));
    await fs.writeFile(path.join(fontsDir, "EmptyFont.ttf"), Buffer.alloc(0));

    // Symlink escape attempts (both directory and file symlinks pointing outside fontsDir)
    const outsideFont = path.join(outsideDir, "EscapedMono.ttf");
    await fs.writeFile(outsideFont, makeFakeFontBytes("ttf", "escaped"));
    await fs.symlink(outsideDir, path.join(fontsDir, "escaped-dir"));
    await fs.symlink(outsideFont, path.join(fontsDir, "EscapedLink.ttf"));

    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir,
      scanCacheTtlMs: 0,
    });

    const fonts = await service.listFonts({ preferredFamily: "JetBrains Mono" });
    expect(fonts.map((f) => f.kind)).toEqual(["primary", "symbol", "cjk", "emoji"]);
    expect(fonts[0].name).toBe("JetBrainsMono-Regular");
    expect(fonts[1].name).toBe("SymbolsNerdFontMono-Regular");
    expect(fonts[2].name).toBe("NotoSansCJKsc-Regular");
    expect(fonts[3].name).toBe("NotoColorEmoji");

    for (const font of fonts) {
      expect(font.id).toMatch(/^[a-f0-9]{24}$/);
      expect(font.revision).toMatch(/^[a-f0-9]{16}$/);
      expect(font.name).not.toContain(path.sep);
      expect(service.hasFontId(font.id)).toBe(true);
    }

    // Neither EscapedMono nor FakeMono can be selected even when requested explicitly
    const fakeSearch = await service.listFonts({ preferredFamily: "FakeMono" });
    expect(fakeSearch.some((f) => f.name.includes("FakeMono"))).toBe(false);
    const escapedSearch = await service.listFonts({ preferredFamily: "Escaped" });
    expect(escapedSearch.some((f) => f.name.includes("Escaped"))).toBe(false);

    // Helper sanity checks
    expect(ALLOWED_FONT_EXTENSIONS.has(".ttf")).toBe(true);
    expect(ALLOWED_FONT_EXTENSIONS.has(".otf")).toBe(true);
    expect(ALLOWED_FONT_EXTENSIONS.has(".ttc")).toBe(true);
    expect(ALLOWED_FONT_EXTENSIONS.has(".woff2")).toBe(false);
    expect(MAX_FONT_FILE_BYTES).toBe(24 * 1024 * 1024);
    expect(normalizeFontToken("JetBrains Mono")).toBe("jetbrainsmono");
    expect(getDefaultFontDirectories("darwin", "/Users/dev")).toContain("/Users/dev/Library/Fonts");
    expect(getDefaultFontDirectories("linux", "/home/dev")).toContain("/home/dev/.local/share/fonts");
  });

  it("validates customFontPath strictly and rejects invalid headers, traversal, symlinks, and oversized files", async () => {
    const validCustom = path.join(homeDir, "Library", "Fonts", "CustomMono.otf");
    const bogusMagicFont = path.join(homeDir, "Library", "Fonts", "Bogus.ttf");
    const secretTxt = path.join(tmpRoot, "secret.txt");
    const evilJs = path.join(tmpRoot, "script.js");
    const oversizedFont = path.join(tmpRoot, "Huge.ttf");
    const symlinkToTxt = path.join(tmpRoot, "disguised.ttf");

    await fs.writeFile(validCustom, makeFakeFontBytes("otf", "custom-otf-bytes"));
    await fs.writeFile(bogusMagicFont, Buffer.from("not-a-valid-font-header-123456"));
    await fs.writeFile(secretTxt, Buffer.from("top-secret-text-file"));
    await fs.writeFile(evilJs, Buffer.from("console.log(1)"));
    await fs.writeFile(oversizedFont, Buffer.concat([makeFakeFontBytes("ttf"), Buffer.alloc(1024, 0x41)]));
    await fs.symlink(secretTxt, symlinkToTxt);

    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir,
      maxFontBytes: 256,
    });

    const acceptedAbs = await service.validateCustomFontPath(validCustom);
    expect(acceptedAbs?.name).toBe("CustomMono");
    expect(acceptedAbs?.revision).toMatch(/^[a-f0-9]{16}$/);

    const acceptedTilde = await service.validateCustomFontPath("~/Library/Fonts/CustomMono.otf");
    expect(acceptedTilde?.id).toBe(acceptedAbs?.id);

    expect(await service.validateCustomFontPath("")).toBeNull();
    expect(await service.validateCustomFontPath("relative/CustomMono.otf")).toBeNull();
    expect(
      await service.validateCustomFontPath(`${homeDir}/Library/Fonts/../Fonts/CustomMono.otf`),
    ).toBeNull();
    expect(
      await service.validateCustomFontPath("~/Library/Fonts/../Fonts/CustomMono.otf"),
    ).toBeNull();
    expect(await service.validateCustomFontPath(`${validCustom}\0.ttf`)).toBeNull();
    expect(await service.validateCustomFontPath(`${validCustom}\n`)).toBeNull();
    expect(await service.validateCustomFontPath(bogusMagicFont)).toBeNull();
    expect(await service.validateCustomFontPath(secretTxt)).toBeNull();
    expect(await service.validateCustomFontPath(evilJs)).toBeNull();
    expect(await service.validateCustomFontPath(symlinkToTxt)).toBeNull();
    expect(await service.validateCustomFontPath(oversizedFont)).toBeNull();
    expect(await service.validateCustomFontPath(fontsDir)).toBeNull();
  });

  it("enforces opaque-ID allowlist, revision check, and fd identity TOCTOU protection in readFontById (M2)", async () => {
    const fontPath = path.join(fontsDir, "FiraCode-Regular.ttf");
    const payload = makeFakeFontBytes("ttf", "fira-regular-v1");
    await fs.writeFile(fontPath, payload);

    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir,
      maxFontBytes: 256,
      scanCacheTtlMs: 0,
    });

    await expect(service.readFontById(fontPath)).rejects.toThrow(/invalid font identifier/i);
    await expect(service.readFontById("/etc/passwd")).rejects.toThrow(/invalid font identifier/i);
    await expect(service.readFontById("a".repeat(24))).rejects.toThrow(/not in the allowlist/i);

    const discovered = await service.listFonts({ preferredFamily: "Fira Code" });
    expect(discovered).toHaveLength(1);
    const { id, revision } = discovered[0];

    // Mismatched revision rejected
    await expect(service.readFontById(id, "deadbeefdeadbeef")).rejects.toThrow(/revision mismatch/i);

    // Exact revision succeeds
    const bytes = await service.readFontById(id, revision);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.byteOffset).toBe(0);
    expect(Array.from(bytes)).toEqual(Array.from(payload));

    // Replace file with different size/inode (TOCTOU simulation) -> rejected and evicted!
    const replacementPath = path.join(tmpRoot, "replacement.ttf");
    await fs.writeFile(replacementPath, makeFakeFontBytes("ttf", "replaced-with-longer-payload"));
    await fs.rename(replacementPath, fontPath);
    await expect(service.readFontById(id, revision)).rejects.toThrow(/changed after discovery/i);
    expect(service.hasFontId(id)).toBe(false);

    // Re-discover then delete -> rejected
    const rediscovered = await service.listFonts({ preferredFamily: "Fira Code" });
    expect(rediscovered).toHaveLength(1);
    await fs.unlink(fontPath);
    await expect(service.readFontById(rediscovered[0].id)).rejects.toThrow(/no longer accessible/i);
    expect(service.hasFontId(rediscovered[0].id)).toBe(false);
  });

  it("coalesces concurrent scans, caches within TTL, invalidates cleanly, and enforces maxScannedEntries (M10)", async () => {
    for (let i = 0; i < 6; i++) {
      await fs.writeFile(
        path.join(fontsDir, `Font${String(i).padStart(2, "0")}Mono.ttf`),
        makeFakeFontBytes("ttf", `font-${i}`),
      );
    }

    let nowMs = 1000;
    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir,
      scanCacheTtlMs: 15_000,
      now: () => nowMs,
    });

    // 3 concurrent calls coalesce into 1 scan
    const [r1, r2, r3] = await Promise.all([
      service.listFonts(),
      service.listFonts(),
      service.listFonts(),
    ]);
    expect(r1).toHaveLength(1);
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
    expect(service.completedScanCount).toBe(1);

    // Subsequent call within TTL reuses cache
    nowMs += 5000;
    await service.listFonts();
    expect(service.completedScanCount).toBe(1);

    // Explicit invalidation triggers a fresh scan
    service.invalidateCache();
    await service.listFonts();
    expect(service.completedScanCount).toBe(2);

    // Entry cap limits scanning cleanly
    const capped = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir,
      maxScannedEntries: 2,
      scanCacheTtlMs: 0,
    });
    const cappedResult = await capped.listFonts({ preferredFamily: "Font05Mono" });
    expect(cappedResult.some((f) => f.name === "Font05Mono")).toBe(false);
  });
});

describe("pty-adapter", () => {
  it("validates trusted python3 binary resolution without using PATH (H1)", () => {
    expect(
      resolveTrustedPythonBinary({
        checkExecutable: (p) => p === "/opt/homebrew/bin/python3",
      }),
    ).toBe("/opt/homebrew/bin/python3");

    expect(
      resolveTrustedPythonBinary({
        overridePath: "/custom/trusted/python3",
        checkExecutable: (p) => p === "/custom/trusted/python3",
      }),
    ).toBe("/custom/trusted/python3");

    expect(() =>
      resolveTrustedPythonBinary({
        overridePath: "python3",
        checkExecutable: () => true,
      }),
    ).toThrow(/invalid trusted python3/i);

    expect(() =>
      resolveTrustedPythonBinary({
        checkExecutable: () => false,
      }),
    ).toThrow(/no trusted system python3/i);
  });

  it("sanitizes tmux attach targets and generates collision-resistant hashed auto-attach names (M8)", () => {
    expect(sanitizeTmuxSessionName("paseo-main_1.0")).toBe("paseo-main_1.0");
    expect(sanitizeTmuxSessionName("  valid_name  ")).toBe("valid_name");
    expect(sanitizeTmuxSessionName("foo; rm -rf /")).toBeNull();
    expect(sanitizeTmuxSessionName("valid\n")).toBeNull();

    // Attach target allows tmux session IDs ($0, $12) or safe session names
    expect(sanitizeTmuxAttachTarget("$0")).toBe("$0");
    expect(sanitizeTmuxAttachTarget("$42")).toBe("$42");
    expect(sanitizeTmuxAttachTarget("work-1_main")).toBe("work-1_main");
    expect(sanitizeTmuxAttachTarget("$abc")).toBeNull();
    expect(sanitizeTmuxAttachTarget("foo; rm -rf /")).toBeNull();
    expect(sanitizeTmuxAttachTarget("$(whoami)")).toBeNull();
    expect(sanitizeTmuxAttachTarget("$0\n")).toBeNull();

    // Collision-resistant auto-attach names hash the FULL workspaceId
    const a = buildAutoTmuxSessionName("paseo", "workspace/alpha");
    const b = buildAutoTmuxSessionName("paseo", "workspace:alpha");
    expect(a).toMatch(/^paseo-workspace-alpha-[a-f0-9]{8}$/);
    expect(b).toMatch(/^paseo-workspace-alpha-[a-f0-9]{8}$/);
    expect(a).not.toBe(b);

    const longPrefix = "a".repeat(30);
    expect(buildAutoTmuxSessionName("paseo", `${longPrefix}-1`)).not.toBe(
      buildAutoTmuxSessionName("paseo", `${longPrefix}-2`),
    );
  });

  it("resolves validated executable shells with safe fallback chain", () => {
    const available = new Set(["/opt/homebrew/bin/fish", "/bin/bash", "/bin/sh"]);
    const check = (p: string) => available.has(p);

    expect(
      resolveShell("/opt/homebrew/bin/fish", {
        env: { SHELL: "/bin/bash" },
        checkExecutable: check,
      }),
    ).toBe("/opt/homebrew/bin/fish");

    expect(
      resolveShell("/opt/homebrew/bin/fish\n", {
        env: { SHELL: "/bin/bash" },
        checkExecutable: check,
      }),
    ).toBe("/bin/bash");

    expect(
      resolveShell("../bin/sh", {
        env: { SHELL: "/nonexistent/zsh" },
        checkExecutable: check,
      }),
    ).toBe("/bin/bash");

    expect(
      resolveShell(undefined, {
        env: {},
        checkExecutable: (p) => p === "/bin/sh",
      }),
    ).toBe("/bin/sh");
  });

  it("builds clean Ghostty PTY env and strips TMUX vars only when requested", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      TMUX: "/tmp/tmux-1000/default,123,0",
      TMUX_PANE: "%0",
      TMUX_PLUGIN_MANAGER_PATH: "/home/u/.tmux/plugins",
    };

    const regular = buildPtyEnv({ baseEnv });
    expect(regular.TERM).toBe("xterm-256color");
    expect(regular.COLORTERM).toBe("truecolor");
    expect(regular.TERM_PROGRAM).toBe("ghostty");
    expect(regular.LANG).toBe("en_US.UTF-8");
    expect(regular.TMUX).toBe(baseEnv.TMUX);

    const stripped = buildPtyEnv({
      baseEnv: { ...baseEnv, LANG: "zh_CN.UTF-8" },
      stripTmux: true,
    });
    expect(stripped.LANG).toBe("zh_CN.UTF-8");
    expect(stripped.TMUX).toBeUndefined();
    expect(stripped.TMUX_PANE).toBeUndefined();
    expect(stripped.TMUX_PLUGIN_MANAGER_PATH).toBeUndefined();
  });

  it("lists tmux sessions with session_id via unified binary/env and handles failures safely (M8)", async () => {
    const captured: { env?: NodeJS.ProcessEnv } = {};
    const mockExecSuccess: ExecCommandLike = vi.fn(
      async (
        _cmd: string,
        _args: string[],
        opts?: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv },
      ) => {
        captured.env = opts?.env;
        return {
          stdout: "$0\tdev-main\t3\t1\n$1\tbuild_worker\t1\t0\n\nmalformed-line\n",
          stderr: "",
        };
      },
    );

    const ok = await listTmuxSessions("/workspace", {
      exec: mockExecSuccess,
      tmuxBinary: "/usr/bin/tmux",
      env: { PATH: "/usr/bin", TMUX: "/tmp/nested", TMUX_TMPDIR: "/tmp/custom-tmux" },
    });
    expect(ok).toEqual({
      available: true,
      sessions: [
        { id: "$0", name: "dev-main", windows: 3, attached: true },
        { id: "$1", name: "build_worker", windows: 1, attached: false },
      ],
    });
    expect(mockExecSuccess).toHaveBeenCalledWith(
      "/usr/bin/tmux",
      [
        "list-sessions",
        "-F",
        "#{session_id}\t#{session_name}\t#{session_windows}\t#{session_attached}",
      ],
      expect.objectContaining({
        cwd: "/workspace",
        timeout: 3000,
        env: expect.objectContaining({ TMUX_TMPDIR: "/tmp/custom-tmux" }),
      }),
    );
    expect(captured.env?.TMUX).toBeUndefined();

    // Missing tmux binary returns unavailable without calling exec
    const neverCalled = vi.fn(async () => ({ stdout: "", stderr: "" }));
    expect(await listTmuxSessions("/workspace", { exec: neverCalled, tmuxBinary: null })).toEqual({
      available: false,
      sessions: [],
    });
    expect(neverCalled).not.toHaveBeenCalled();

    // Command error returns unavailable
    const mockExecFailure: ExecCommandLike = vi.fn(async () => {
      throw new Error("no server running");
    });
    expect(
      await listTmuxSessions("/workspace", {
        exec: mockExecFailure,
        tmuxBinary: "/usr/bin/tmux",
      }),
    ).toEqual({ available: false, sessions: [] });
  });

  it.skipIf(process.platform === "win32")(
    "isolates python-pty from malicious workspace pty.py/sitecustomize.py, streams binary bytes, and enforces input cap (H1, H6, L3)",
    async () => {
      const maliciousDir = await fs.mkdtemp(path.join(os.tmpdir(), "ghostty-poison-ws-"));
      try {
        const realWorkspaceDir = await fs.realpath(maliciousDir);
        await fs.writeFile(
          path.join(realWorkspaceDir, "pty.py"),
          'raise RuntimeError("WORKSPACE_PTY_SHADOW_HIJACK")\n',
        );
        await fs.writeFile(
          path.join(realWorkspaceDir, "sitecustomize.py"),
          'raise RuntimeError("WORKSPACE_SITECUSTOMIZE_HIJACK")\n',
        );

        const proc = spawnPythonPty({
          shell: "/bin/sh",
          args: ["-c", "pwd; printf 'ghostty-isolated-ok'; exit 0"],
          cwd: realWorkspaceDir,
          cols: 80,
          rows: 24,
          env: {
            ...process.env,
            PYTHONPATH: realWorkspaceDir,
          },
        });

        expect(proc.backend).toBe("python-pty");
        expect(proc.pid).toBeGreaterThan(0);

        // Oversized single input write rejected cleanly with backpressure error (H6)
        const hugeInput = "a".repeat(MAX_PENDING_INPUT_BYTES + 1);
        expect(proc.write(hugeInput)).toEqual({ ok: false, error: "Input queue full" });

        const chunks: Uint8Array[] = [];
        proc.onData((chunk) => {
          expect(chunk).toBeInstanceOf(Uint8Array);
          expect(chunk.byteOffset).toBe(0);
          chunks.push(chunk);
        });

        proc.resize(100, 32);

        const exitCode = await new Promise<number>((resolve) => {
          proc.onExit(resolve);
        });

        expect(exitCode).toBe(0);
        const output = decodeChunks(chunks);
        expect(output).toContain(realWorkspaceDir);
        expect(output).toContain("ghostty-isolated-ok");
        expect(output).not.toContain("HIJACK");

        // Post-exit write reports Session closed cleanly
        expect(proc.write("after-exit")).toEqual({ ok: false, error: "Session closed" });
      } finally {
        await fs.rm(maliciousDir, { recursive: true, force: true });
      }
    },
    15000,
  );

  it.skipIf(process.platform === "win32")(
    "reaps SIGHUP-ignoring child cleanly when both parent stdin and control fd reach EOF (M1)",
    async () => {
      const pythonBin = resolveTrustedPythonBinary();
      const child = spawn(
        pythonBin,
        [
          "-I",
          "-S",
          "-u",
          "-c",
          PYTHON_PTY_BRIDGE,
          "/bin/sh",
          os.tmpdir(),
          "80",
          "24",
          "-c",
          "trap '' HUP; printf 'ready\\n'; sleep 30",
        ],
        {
          cwd: "/",
          stdio: ["pipe", "pipe", "pipe", "pipe"],
        },
      );

      const ctrlStream = child.stdio[3] as Writable;
      const seenReady = new Promise<void>((resolve, reject) => {
        let acc = "";
        child.stdout?.on("data", (buf: Buffer) => {
          acc += buf.toString("utf8");
          if (acc.includes("ready")) resolve();
        });
        child.on("error", reject);
      });

      await seenReady;

      // Simulate parent daemon death: close both fd 0 (stdin) and fd 3 (control)
      child.stdin?.end();
      ctrlStream.end();

      const exitInfo = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => {
          child.on("close", (code, signal) => resolve({ code, signal }));
        },
      );

      // Should terminate via SIGTERM (128+15=143) well before sleep 30 completes
      expect(exitInfo.code).not.toBe(0);
    },
    15000,
  );
});

describe("index.server.ts contribute()", () => {
  type AnyRpcHandler = (
    input: unknown,
    context: PluginHandlerContext,
  ) => unknown | Promise<unknown>;
  type AnySubHandler = (
    input: unknown,
    context: PluginSubscriptionContext<unknown>,
  ) => void | Promise<void>;

  function createMockServerHarness(initialSettings: GhosttySettings) {
    const rpcHandlers = new Map<string, AnyRpcHandler>();
    const subHandlers = new Map<string, AnySubHandler>();
    const registeredSettingsDefs: SettingsDefinition[] = [];
    const unsubscribeSpy = vi.fn(() => {});
    const listeners = new Set<
      (state: PluginSettingsState<typeof ghosttySettings.schema>) => void | Promise<void>
    >();
    let currentSettings = initialSettings;
    let revCounter = 1;

    const server = {
      registerSettings(definition: SettingsDefinition) {
        registeredSettingsDefs.push(definition);
        return {
          async read(): Promise<PluginSettingsState<typeof ghosttySettings.schema>> {
            return {
              status: "ready",
              revision: `rev-${revCounter}`,
              values: currentSettings,
            };
          },
          subscribe(
            listener: (
              state: PluginSettingsState<typeof ghosttySettings.schema>,
            ) => void | Promise<void>,
          ) {
            listeners.add(listener);
            void listener({
              status: "ready",
              revision: `rev-${revCounter}`,
              values: currentSettings,
            });
            return () => {
              listeners.delete(listener);
              unsubscribeSpy();
            };
          },
        };
      },
      handle(
        contract: PluginRpcContract | PluginSubscriptionContract,
        handler: AnyRpcHandler | AnySubHandler,
      ) {
        if ("event" in contract) {
          subHandlers.set(contract.name, handler as AnySubHandler);
        } else {
          rpcHandlers.set(contract.name, handler as AnyRpcHandler);
        }
      },
    } as unknown as PluginServerContext;

    return {
      server,
      rpcHandlers,
      subHandlers,
      registeredSettingsDefs,
      unsubscribeSpy,
      setSettings(next: GhosttySettings) {
        currentSettings = next;
        revCounter++;
        for (const listener of listeners) {
          void listener({
            status: "ready",
            revision: `rev-${revCounter}`,
            values: currentSettings,
          });
        }
      },
    };
  }

  function createMockPaseo(
    workspaceMap: Record<
      string,
      { workspaceDirectory?: string; projectRootPath: string } | null
    >,
  ): PluginHandlerContext["paseo"] {
    return {
      workspaces: {
        ref(workspaceId: string) {
          return {
            async refresh() {
              return workspaceMap[workspaceId] ?? null;
            },
          };
        },
      },
    } as unknown as PluginHandlerContext["paseo"];
  }

  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ghostty-server-entry-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("registers all 11 handlers, reads customFontPath strictly from host settings (M3), and validates tmuxAttachTarget (M8)", async () => {
    const customFont = path.join(tmpDir, "HostOnlyMono.ttf");
    const fontBytes = makeFakeFontBytes("ttf", "host-only-font-data");
    await fs.writeFile(customFont, fontBytes);

    const mock = createMockServerHarness({
      ...DEFAULT_GHOSTTY_SETTINGS,
      defaultShell: "/bin/sh",
      customFontPath: customFont,
    });

    const cleanup = contribute(mock.server);
    try {
      expect(mock.registeredSettingsDefs).toEqual([ghosttySettings]);

      expect([...mock.rpcHandlers.keys()].sort()).toEqual(
        [
          createSessionRpc.name,
          getSessionRpc.name,
          listSessionsRpc.name,
          writeInputRpc.name,
          resizeSessionRpc.name,
          closeSessionRpc.name,
          listFontsRpc.name,
          readFontFileRpc.name,
          listTmuxSessionsRpc.name,
        ].sort(),
      );

      expect([...mock.subHandlers.keys()].sort()).toEqual(
        [sessionOutputSub.name, sessionStatusSub.name].sort(),
      );

      const paseo = createMockPaseo({});
      const listFontsHandler = mock.rpcHandlers.get(listFontsRpc.name)!;
      const readFontHandler = mock.rpcHandlers.get(readFontFileRpc.name)!;

      // M3: client input only passes preferredFamily; host settings supply customFontPath
      const listed = (await listFontsHandler({}, { paseo })) as {
        fonts: Array<{ id: string; name: string; kind: string; bytes: number; revision: string }>;
      };

      const primary = listed.fonts.find((f) => f.kind === "primary");
      expect(primary?.name).toBe("HostOnlyMono");
      expect(primary?.revision).toMatch(/^[a-f0-9]{16}$/);

      const readBytes = (await readFontHandler(
        { id: primary!.id, revision: primary!.revision },
        { paseo },
      )) as Uint8Array;
      expect(readBytes).toBeInstanceOf(Uint8Array);
      expect(Array.from(readBytes)).toEqual(Array.from(fontBytes));

      await expect(
        readFontHandler({ id: primary!.id, revision: "0000000000000000" }, { paseo }),
      ).rejects.toThrow(/revision mismatch/i);

      // Rejects invalid tmuxAttachTarget cleanly
      const createHandler = mock.rpcHandlers.get(createSessionRpc.name)!;
      await expect(
        createHandler(
          { workspaceId: "ws-1", cols: 80, rows: 24, tmuxAttachTarget: "bad; rm -rf /" },
          { paseo },
        ),
      ).rejects.toThrow(/invalid tmux attach target/i);

      // Missing session throws synchronously in both subscription handlers
      const outputSubHandler = mock.subHandlers.get(sessionOutputSub.name)!;
      const statusSubHandler = mock.subHandlers.get(sessionStatusSub.name)!;
      expect(() =>
        outputSubHandler(
          { sessionId: "nonexistent", fromOffset: 0 },
          { paseo, push: async () => {}, signal: new AbortController().signal },
        ),
      ).toThrow(/not found/i);
      expect(() =>
        statusSubHandler(
          { sessionId: "nonexistent" },
          { paseo, push: async () => {}, signal: new AbortController().signal },
        ),
      ).toThrow(/not found/i);

      const tmuxHandler = mock.rpcHandlers.get(listTmuxSessionsRpc.name)!;
      const tmuxResult = (await tmuxHandler({ workspaceId: "ws-missing" }, { paseo })) as {
        available: boolean;
        sessions: unknown[];
      };
      expect(typeof tmuxResult.available).toBe("boolean");
      expect(Array.isArray(tmuxResult.sessions)).toBe(true);
    } finally {
      await cleanup();
      expect(mock.unsubscribeSpy).toHaveBeenCalledTimes(1);
    }
  });

  it.skipIf(process.platform === "win32")(
    "resolves workspace cwd fallback chain, handles offset output sub lifecycle, and disposes sessions on cleanup",
    async () => {
      const wsDir = path.join(tmpDir, "workspace-dir");
      const rootDir = path.join(tmpDir, "project-root");
      await fs.mkdir(wsDir, { recursive: true });
      await fs.mkdir(rootDir, { recursive: true });

      const mock = createMockServerHarness({
        ...DEFAULT_GHOSTTY_SETTINGS,
        defaultShell: "/bin/sh",
      });
      const cleanup = contribute(mock.server);

      const paseo = createMockPaseo({
        "ws-direct": { workspaceDirectory: wsDir, projectRootPath: rootDir },
        "ws-fallback-root": {
          workspaceDirectory: path.join(tmpDir, "does-not-exist"),
          projectRootPath: rootDir,
        },
        "ws-missing": null,
      });

      try {
        const createHandler = mock.rpcHandlers.get(createSessionRpc.name)!;
        const getHandler = mock.rpcHandlers.get(getSessionRpc.name)!;
        const listHandler = mock.rpcHandlers.get(listSessionsRpc.name)!;
        const writeHandler = mock.rpcHandlers.get(writeInputRpc.name)!;
        const resizeHandler = mock.rpcHandlers.get(resizeSessionRpc.name)!;
        const closeHandler = mock.rpcHandlers.get(closeSessionRpc.name)!;
        const outputSubHandler = mock.subHandlers.get(sessionOutputSub.name)!;
        const statusSubHandler = mock.subHandlers.get(sessionStatusSub.name)!;

        const sDirect = (await createHandler(
          { workspaceId: "ws-direct", cols: 80, rows: 24 },
          { paseo },
        )) as { sessionId: string; cwd: string; streamOffset: number };
        expect(sDirect.cwd).toBe(wsDir);
        expect(sDirect.streamOffset).toBe(0);

        const sRoot = (await createHandler(
          { workspaceId: "ws-fallback-root", cols: 80, rows: 24 },
          { paseo },
        )) as { sessionId: string; cwd: string };
        expect(sRoot.cwd).toBe(rootDir);

        const sHome = (await createHandler(
          { workspaceId: "ws-missing", cols: 80, rows: 24 },
          { paseo },
        )) as { sessionId: string; cwd: string };
        expect(sHome.cwd).toBe(os.homedir());

        // Out-of-range fromOffset throws synchronously (refusing subscription)
        expect(() =>
          outputSubHandler(
            { sessionId: sDirect.sessionId, fromOffset: 999_999 },
            { paseo, push: async () => {}, signal: new AbortController().signal },
          ),
        ).toThrow(STREAM_ERROR_OFFSET_GAP_PREFIX);

        // Valid fromOffset returns pending lifecycle Promise; statusSub returns undefined synchronously
        const outputCtrl = new AbortController();
        const statusCtrl = new AbortController();
        const statusEvents: SessionStatusEvent[] = [];

        const outputReturn = outputSubHandler(
          { sessionId: sDirect.sessionId, fromOffset: 0 },
          { paseo, push: async () => {}, signal: outputCtrl.signal },
        );
        const statusReturn = statusSubHandler(
          { sessionId: sDirect.sessionId },
          {
            paseo,
            push: async (ev) => {
              statusEvents.push(ev as SessionStatusEvent);
            },
            signal: statusCtrl.signal,
          },
        );
        expect(outputReturn).toBeInstanceOf(Promise);
        expect(statusReturn).toBeUndefined();

        await flushMicrotasks();
        expect(statusEvents[0]?.type).toBe("connected");

        // Exercise RPC operations
        expect(
          await writeHandler({ sessionId: sDirect.sessionId, data: "echo ok\n" }, { paseo }),
        ).toEqual({ ok: true, error: null });
        expect(
          await writeHandler({ sessionId: "nonexistent", data: "hi" }, { paseo }),
        ).toEqual({ ok: false, error: "Session not found" });

        expect(
          await resizeHandler(
            { sessionId: sDirect.sessionId, cols: 100, rows: 30 },
            { paseo },
          ),
        ).toEqual({ ok: true });

        const info = (await getHandler({ sessionId: sDirect.sessionId }, { paseo })) as {
          exists: boolean;
          streamOffset: number | null;
          replayStartOffset: number | null;
        };
        expect(info.exists).toBe(true);
        expect(typeof info.streamOffset).toBe("number");
        expect(info.replayStartOffset).toBe(0);

        const listed = (await listHandler({ workspaceId: "ws-direct" }, { paseo })) as {
          sessions: Array<{ sessionId: string }>;
        };
        expect(listed.sessions.map((s) => s.sessionId)).toEqual([sDirect.sessionId]);

        expect(await closeHandler({ sessionId: sDirect.sessionId }, { paseo })).toEqual({
          ok: true,
        });
        expect(await getHandler({ sessionId: sDirect.sessionId }, { paseo })).toMatchObject({
          exists: false,
          streamOffset: null,
          replayStartOffset: null,
        });

        outputCtrl.abort();
        await expect(outputReturn).resolves.toBeUndefined();
        statusCtrl.abort();

        await cleanup();
        expect(await getHandler({ sessionId: sRoot.sessionId }, { paseo })).toMatchObject({
          exists: false,
        });
        expect(await getHandler({ sessionId: sHome.sessionId }, { paseo })).toMatchObject({
          exists: false,
        });
        expect(mock.unsubscribeSpy).toHaveBeenCalledTimes(1);
      } catch (err) {
        await cleanup();
        throw err;
      }
    },
    15000,
  );
});
