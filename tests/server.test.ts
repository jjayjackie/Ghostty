import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import zlib from "node:zlib";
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
import contribute, {
  DEFAULT_CONFIRM_LEASE_MS,
  DEFAULT_PASEO_TERMINAL_PROFILES,
  DEFAULT_SETTLED_CLAIM_TTL_MS,
  LaunchCoordinator,
  MAX_SETTLED_LAUNCH_CLAIMS,
  MAX_TAKEOVER_IPC_BYTES,
  MAX_TAKEOVER_SOCKETS,
  TAKEOVER_COMMIT_DEADLINE_MS,
  TAKEOVER_COMMIT_WRAP_SCRIPT,
  TakeoverCommitServer,
  buildAuthoritativeTakeoverEnv,
  buildTakeoverWrapArgv,
  computeDaemonNamespace,
  createServerPlugin,
  isEligibleInteractiveTakeoverRequest,
  matchesProfileArgsTemplate,
  resolveProfileArgs,
} from "../index.server";
import {
  DEFAULT_GHOSTTY_SETTINGS,
  STREAM_ERROR_OFFSET_GAP_PREFIX,
  STREAM_ERROR_OVERFLOW_PREFIX,
  abortAttachmentUploadRpc,
  ackInitialAttachRpc,
  ackLaunchRequestRpc,
  claimLaunchRequestRpc,
  cleanupDetachedSessionsRpc,
  closeSessionRpc,
  confirmHandoverRpc,
  createSessionRpc,
  getSessionRpc,
  ghosttySettings,
  launchEventsSub,
  listFontsRpc,
  listSessionsRpc,
  listTerminalProfilesRpc,
  listTmuxSessionsRpc,
  parseStreamRecoveryError,
  patchLauncherSettingsRpc,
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
  workspaceSessionsSub,
  writeInputRpc,
  type GhosttyLaunchEvent,
  type GhosttySettings,
  type SessionStatusEvent,
  type SessionWatchEvent,
  type TerminalProfileInfo,
  type TmuxSessionInfo,
  type WorkspaceSessionsEvent,
} from "../shared/contracts";
import { encodeAttachmentChunkFrame } from "../shared/attachment-frame";
import {
  decodeStreamFrame,
  extractStartupQueryReplies,
  reconcileStreamFrame,
  type DecodedStreamFrame,
} from "../shared/stream-frame";
import {
  BUNDLED_EMOJI_FONT_AVAILABLE,
  BUNDLED_EMOJI_FONT_ID,
  BUNDLED_EMOJI_FONT_NAME,
  BUNDLED_SYMBOLS2_FONT_AVAILABLE,
  BUNDLED_SYMBOLS2_FONT_ID,
  BUNDLED_SYMBOLS2_FONT_NAME,
  loadBundledEmojiFont,
  loadBundledSymbols2Font,
} from "../server/bundled-emoji-symbols-fonts";
import {
  BUNDLED_NERD_SYMBOLS_FONT_ID,
  BUNDLED_NERD_SYMBOLS_FONT_NAME,
  decodeVerifiedBundledFontPayload,
} from "../server/bundled-nerd-symbols-font";
import {
  ALLOWED_FONT_EXTENSIONS,
  FontDiscoveryService,
  MAX_CONCURRENT_FONT_HELPERS,
  MAX_EXTRACTED_CACHE_BYTES,
  MAX_FONT_FILE_BYTES,
  MAX_INFLIGHT_FONT_BYTES,
  MAX_SINGLE_SHOT_FONT_BYTES,
  getDefaultFontDirectories,
  hasValidFontMagicHeader,
  isDedicatedNerdSymbolsFont,
  isNerdPatchedFontName,
  normalizeFontToken,
  type FontHelperOperationKind,
} from "../server/font-discovery";
import {
  MAX_PENDING_INPUT_BYTES,
  PASEO_TMUX_WORKSPACE_OPTION,
  PYTHON_PTY_BRIDGE,
  buildAutoTmuxLaunchArgs,
  buildAutoTmuxLockKey,
  buildAutoTmuxSessionName,
  buildLegacyAutoTmuxSessionName,
  buildPtyEnv,
  canonicalizeTmuxSessionName,
  executeAutoTmuxCreate,
  formatSuffixedTmuxName,
  getNodePtyQueuedWriteBytes,
  getTmuxSessionOption,
  getTmuxSocketKey,
  hasTmuxSession,
  isTmuxDuplicateSessionError,
  listTmuxSessions,
  loadNodePty,
  matchesSuffixedTmuxName,
  parseSuffixedTmuxNameIndex,
  resolveAutoTmuxSession,
  resolveCommandExecutable,
  resolveShell,
  resolveTrustedPythonBinary,
  sanitizeTmuxAttachTarget,
  sanitizeTmuxSessionName,
  selectAutoTmuxSession,
  spawnPty,
  spawnPythonPty,
  type ExecCommandLike,
  type PtyProcess,
  type PtyResizeResult,
  type PtySpawner,
  type PtyWriteResult,
  type SpawnPtyOptions,
} from "../server/pty-adapter";
import {
  DEFAULT_MAX_REPLAY_BYTES,
  DEFAULT_SESSION_RESERVATION_MS,
  DEFAULT_TAB_OWNERSHIP_LEASE_TTL_MS,
  DEFAULT_UNWATCHED_DETACHED_SESSION_TTL_MS,
  MAX_CONFIGURED_REPLAY_BYTES,
  ReplayRingBuffer,
  STATUS_CLOSE_DRAIN_MS,
  SessionManager,
  scrollbackMbToReplayBytes,
} from "../server/session-manager";

const BUNDLED_FONT_IDS = new Set([
  BUNDLED_NERD_SYMBOLS_FONT_ID,
  BUNDLED_EMOJI_FONT_ID,
  BUNDLED_SYMBOLS2_FONT_ID,
]);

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

function decodeFramedPayloads(frames: readonly DecodedStreamFrame[]): string {
  return decodeChunks(frames.map((f) => f.payload));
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
  nextResizeResult: PtyResizeResult | null;
  emitData(data: string | Uint8Array): void;
  emitExit(exitCode: number): void;
}

function createMockPtyHarness(options?: {
  autoExitOnKill?: boolean;
  waitReadyImpl?: (spawnOpts: SpawnPtyOptions) => Promise<void>;
  onSpawn?: (controller: MockPtyController) => void;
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
    let queuedWriteResult: PtyWriteResult | null = null;
    let queuedResizeResult: PtyResizeResult | null = null;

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
      resize(cols: number, rows: number): PtyResizeResult {
        if (queuedResizeResult !== null) {
          const result = queuedResizeResult;
          queuedResizeResult = null;
          return result;
        }
        resizes.push({ cols, rows });
        return { ok: true, error: null };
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
      waitReady() {
        return options?.waitReadyImpl ? options.waitReadyImpl(spawnOpts) : Promise.resolve();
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
      get nextResizeResult() {
        return queuedResizeResult;
      },
      set nextResizeResult(value: PtyResizeResult | null) {
        queuedResizeResult = value;
      },
      emitData,
      emitExit,
    };

    spawned.push(controller);
    options?.onSpawn?.(controller);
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

    expect(ring.readFromOffset(0)).toEqual({ ok: false, startOffset: 2, endOffset: 12 });
    expect(ring.readFromOffset(1)).toEqual({ ok: false, startOffset: 2, endOffset: 12 });
    expect(ring.readFromOffset(13)).toEqual({ ok: false, startOffset: 2, endOffset: 12 });
    expect(ring.readFromOffset(-1)).toEqual({ ok: false, startOffset: 2, endOffset: 12 });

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

    expect(ring.readFromOffset(12)).toEqual({ ok: true, chunks: [], nextOffset: 12 });

    ring.push(encode("cdef")); // [6..16)
    expect(ring.startOffset).toBe(6);
    expect(ring.endOffset).toBe(16);
    expect(decodeChunks(ring.snapshot())).toBe("7890abcdef");
  });

  it("retains only the trailing maxBytes when a single oversized chunk is pushed", () => {
    const ring = new ReplayRingBuffer(6);
    ring.push(encode("old"));
    ring.push(encode("0123456789"));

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

  it("manages create, get, list, write (with error propagation), and resize lifecycle", async () => {
    let clock = 1000;
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
      now: () => (clock += 10),
    });

    const s1 = await manager.createSession({
      workspaceId: "ws-a",
      cwd: "/repo/a",
      shell: "/bin/zsh",
      cols: 120,
      rows: 36,
    });
    const s2 = await manager.createSession({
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
    expect(s1.ready).toBe(true);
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
      title: null,
      initialAttachCompleted: false,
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
      title: null,
      initialAttachCompleted: true,
    });

    expect(manager.listSessions().map((s) => s.sessionId)).toEqual([s1.sessionId, s2.sessionId]);
    expect(manager.listSessions("ws-b").map((s) => s.sessionId)).toEqual([s2.sessionId]);

    expect(manager.write(s1.sessionId, "ls -la\n")).toEqual({ ok: true, error: null });
    expect(harness.spawned[0].writes).toEqual(["ls -la\n"]);

    harness.spawned[0].nextWriteResult = { ok: false, error: "Input queue full" };
    expect(manager.write(s1.sessionId, "flood")).toEqual({
      ok: false,
      error: "Input queue full",
    });

    expect(manager.resize(s1.sessionId, 140, 42)).toEqual({ ok: true, error: null });
    expect(harness.spawned[0].resizes).toEqual([{ cols: 140, rows: 42 }]);
    expect(manager.getSession(s1.sessionId).cols).toBe(140);
    expect(manager.getSession(s1.sessionId).rows).toBe(42);

    expect(manager.write("missing-id", "x")).toEqual({ ok: false, error: "Session not found" });
    expect(manager.resize("missing-id", 100, 30)).toEqual({
      ok: false,
      error: "Session not found",
    });

    await manager.disposeAll();
  });

  it("verifies startup readiness and rejects/cleans up failed or early-exiting sessions including exit code 0 (R2-H1, R4-H1)", async () => {
    // 1. waitReady rejection cleans up session
    const failingReady = createMockPtyHarness({
      autoExitOnKill: true,
      waitReadyImpl: async () => {
        throw new Error("Failed to chdir to /missing");
      },
    });
    const manager1 = new SessionManager({
      spawner: failingReady.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    await expect(
      manager1.createSessionReady(
        {
          workspaceId: "ws-1",
          cwd: "/missing",
          shell: "/bin/sh",
          cols: 80,
          rows: 24,
        },
        { earlyExitWindowMs: 10 },
      ),
    ).rejects.toThrow(/failed to chdir/i);
    expect(manager1.sessionCount).toBe(0);

    // 2. Non-zero exit during early-exit window (e.g. vanished tmux target) rejects and purges session
    const earlyExit = createMockPtyHarness({
      onSpawn: (ctrl) => {
        setTimeout(() => ctrl.emitExit(1), 5);
      },
    });
    const manager2 = new SessionManager({
      spawner: earlyExit.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    await expect(
      manager2.createSessionReady(
        {
          workspaceId: "ws-1",
          cwd: "/tmp",
          shell: "/usr/bin/tmux",
          args: ["attach-session", "-t", "$9"],
          cols: 80,
          rows: 24,
          tmuxSession: "$9",
        },
        { earlyExitWindowMs: 60 },
      ),
    ).rejects.toThrow(/failed to attach tmux session \$9/i);
    expect(manager2.sessionCount).toBe(0);

    // 3. R4-H1: Even exitCode === 0 before readiness settles MUST reject and purge session!
    const earlyExitZero = createMockPtyHarness({
      onSpawn: (ctrl) => {
        setTimeout(() => ctrl.emitExit(0), 5);
      },
    });
    const manager3 = new SessionManager({
      spawner: earlyExitZero.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    await expect(
      manager3.createSessionReady(
        {
          workspaceId: "ws-1",
          cwd: "/tmp",
          shell: "/bin/sh",
          cols: 80,
          rows: 24,
        },
        { earlyExitWindowMs: 60 },
      ),
    ).rejects.toThrow(/exited immediately with code 0/i);
    expect(manager3.sessionCount).toBe(0);
  });

  it("emits GTF\\x01 framed output with explicit mode, single primary viewer promotion, and ordered alive/exited flags (R2-H2, R4-H1, R4-M1)", async () => {
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      defaultMaxReplayBytes: 24,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    const created = await manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const proc = harness.spawned[0];

    proc.emitData("012345"); // [0..6)
    proc.emitData("6789"); // [0..10)

    // Viewer A (primary): mode="reconstruct", fromOffset=0
    const framesA: DecodedStreamFrame[] = [];
    const ctrlA = new AbortController();
    const doneA = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      mode: "reconstruct",
      signal: ctrlA.signal,
      push: async (raw) => {
        const decoded = decodeStreamFrame(raw);
        expect(decoded).not.toBeNull();
        framesA.push(decoded!);
      },
    });

    // Viewer B (secondary): explicit mode="continue" at fromOffset=0 -> MUST emit CATCHUP, NOT REPLAY!
    const framesB: DecodedStreamFrame[] = [];
    const ctrlB = new AbortController();
    const doneB = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      mode: "continue",
      signal: ctrlB.signal,
      push: async (raw) => {
        const decoded = decodeStreamFrame(raw);
        expect(decoded).not.toBeNull();
        framesB.push(decoded!);
      },
    });

    // Viewer C (secondary): explicit mode="reconstruct" at fromOffset=6 (>0) -> MUST emit REPLAY, NOT CATCHUP!
    const framesC: DecodedStreamFrame[] = [];
    const ctrlC = new AbortController();
    const doneC = manager.subscribeOutput(created.sessionId, {
      fromOffset: 6,
      mode: "reconstruct",
      signal: ctrlC.signal,
      push: async (raw) => {
        const decoded = decodeStreamFrame(raw);
        expect(decoded).not.toBeNull();
        framesC.push(decoded!);
      },
    });

    await flushMicrotasks();

    // Viewer A: REPLAY + boundary carries REPLAY | REPLAY_END | SESSION_ALIVE | PRIMARY_VIEWER
    expect(
      framesA.map((f) => ({
        replay: f.isReplay,
        catchup: f.isCatchup,
        end: f.isReplayEnd,
        alive: f.isSessionAlive,
        exited: f.isSessionExited,
        primary: f.isPrimaryViewer,
        offset: f.offset,
        len: f.payload.byteLength,
      })),
    ).toEqual([
      { replay: true, catchup: false, end: false, alive: false, exited: false, primary: true, offset: 0, len: 6 },
      { replay: true, catchup: false, end: false, alive: false, exited: false, primary: true, offset: 6, len: 4 },
      { replay: true, catchup: false, end: true, alive: true, exited: false, primary: true, offset: 10, len: 0 },
    ]);
    expect(decodeFramedPayloads(framesA)).toBe("0123456789");

    // Viewer B: mode="continue" with fromOffset=0 -> CATCHUP + primary=false
    expect(
      framesB.map((f) => ({
        replay: f.isReplay,
        catchup: f.isCatchup,
        end: f.isReplayEnd,
        alive: f.isSessionAlive,
        exited: f.isSessionExited,
        primary: f.isPrimaryViewer,
        offset: f.offset,
        len: f.payload.byteLength,
      })),
    ).toEqual([
      { replay: false, catchup: true, end: false, alive: false, exited: false, primary: false, offset: 0, len: 6 },
      { replay: false, catchup: true, end: false, alive: false, exited: false, primary: false, offset: 6, len: 4 },
      { replay: false, catchup: true, end: true, alive: true, exited: false, primary: false, offset: 10, len: 0 },
    ]);

    // Viewer C: mode="reconstruct" with fromOffset=6 -> REPLAY + primary=false
    expect(
      framesC.map((f) => ({
        replay: f.isReplay,
        catchup: f.isCatchup,
        end: f.isReplayEnd,
        alive: f.isSessionAlive,
        primary: f.isPrimaryViewer,
        offset: f.offset,
        len: f.payload.byteLength,
      })),
    ).toEqual([
      { replay: true, catchup: false, end: false, alive: false, primary: false, offset: 6, len: 4 },
      { replay: true, catchup: false, end: true, alive: true, primary: false, offset: 10, len: 0 },
    ]);
    expect(framesB[0].streamGeneration).toBeGreaterThan(framesA[0].streamGeneration);

    // Live frame: ONLY Viewer A has isPrimaryViewer=true; Viewers B & C have isPrimaryViewer=false
    proc.emitData("ABCDEF"); // [10..16)
    await flushMicrotasks();
    const liveA = framesA[framesA.length - 1];
    const liveB = framesB[framesB.length - 1];
    const liveC = framesC[framesC.length - 1];
    expect(liveA.isPrimaryViewer).toBe(true);
    expect(liveB.isPrimaryViewer).toBe(false);
    expect(liveC.isPrimaryViewer).toBe(false);
    expect(liveA.offset).toBe(10);
    expect(textDecoder.decode(liveA.payload)).toBe("ABCDEF");

    // Primary Viewer A detaches (before any initial attach ack) -> Viewer B is immediately promoted
    // via a STREAM_FLAG_PRIMARY_VIEWER | STREAM_FLAG_STARTUP_PROBE frame carrying the unconfirmed
    // startup bytes without advancing offset (R8-M1)!
    ctrlA.abort();
    await expect(doneA).resolves.toBeUndefined();
    await flushMicrotasks();

    const promotionFrame = framesB[framesB.length - 1];
    expect(promotionFrame.isStartupProbe).toBe(true);
    expect(promotionFrame.isInitial).toBe(true);
    expect(promotionFrame.isSessionAlive).toBe(true);
    expect(textDecoder.decode(promotionFrame.payload)).toBe("0123456789ABCDEF");
    expect(promotionFrame.offset).toBe(16);
    expect(promotionFrame.isPrimaryViewer).toBe(true);
    expect(promotionFrame.isReplayEnd).toBe(false);
    expect(promotionFrame.isSessionExited).toBe(false);
    expect(reconcileStreamFrame(16, promotionFrame)).toMatchObject({
      kind: "apply",
      nextOffset: 16,
      isPrimaryViewer: true,
      isStartupProbe: true,
    });

    // Subsequent live bytes go to Viewer B with isPrimaryViewer=true and Viewer C with isPrimaryViewer=false
    proc.emitData("!"); // [16..17)
    await flushMicrotasks();
    expect(framesB[framesB.length - 1].isPrimaryViewer).toBe(true);
    expect(framesC[framesC.length - 1].isPrimaryViewer).toBe(false);

    // Simulate transparent reconnect deduplication
    const reconnectState = { appliedOffset: 17 };
    const reconnectApplied: Uint8Array[] = [];
    const reconnectCtrl = new AbortController();
    const reconnectDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      mode: "reconstruct",
      signal: reconnectCtrl.signal,
      push: async (raw) => {
        const decoded = decodeStreamFrame(raw)!;
        const reconciled = reconcileStreamFrame(reconnectState.appliedOffset, decoded);
        if (reconciled.kind === "apply") {
          reconnectState.appliedOffset = reconciled.nextOffset;
          if (reconciled.bytes.byteLength > 0) {
            reconnectApplied.push(reconciled.bytes);
          }
        }
      },
    });
    await flushMicrotasks();
    expect(decodeChunks(reconnectApplied)).toBe("");

    // Push past 24-byte ring buffer to trigger ERR_OFFSET_GAP on stale offset=0
    proc.emitData("0123456789"); // [17..27) -> ring retains [3..27)
    await flushMicrotasks();
    expect(decodeChunks(reconnectApplied)).toBe("0123456789");

    let gapErr: Error | null = null;
    try {
      void manager.subscribeOutput(created.sessionId, {
        fromOffset: 0,
        mode: "reconstruct",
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
      nextOffset: 3,
    });

    // R4-H1: Live exit enqueues an ordered 0-byte STREAM_FLAG_SESSION_EXITED frame right after final bytes
    proc.emitData("BYE"); // [27..30) -> ring retains [6..30)
    proc.emitExit(0);
    await flushMicrotasks();

    const tailB = framesB.slice(-2);
    expect(textDecoder.decode(tailB[0].payload)).toBe("BYE");
    expect(tailB[0].offset).toBe(27);
    expect(tailB[0].isSessionExited).toBe(false);
    expect(tailB[1].payload.byteLength).toBe(0);
    expect(tailB[1].offset).toBe(30);
    expect(tailB[1].isSessionExited).toBe(true);
    expect(tailB[1].isSessionAlive).toBe(false);
    expect(tailB[1].isPrimaryViewer).toBe(true);

    // New subscriber attaching to an ALREADY-exited session gets REPLAY_END | SESSION_EXITED (not SESSION_ALIVE)
    const exitedFrames: DecodedStreamFrame[] = [];
    const exitedCtrl = new AbortController();
    const exitedDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 6,
      mode: "reconstruct",
      signal: exitedCtrl.signal,
      push: async (raw) => {
        exitedFrames.push(decodeStreamFrame(raw)!);
      },
    });
    await flushMicrotasks();
    const exitedBoundary = exitedFrames[exitedFrames.length - 1];
    expect(exitedBoundary.isReplayEnd).toBe(true);
    expect(exitedBoundary.isSessionExited).toBe(true);
    expect(exitedBoundary.isSessionAlive).toBe(false);
    expect(exitedBoundary.offset).toBe(30);

    ctrlB.abort();
    ctrlC.abort();
    reconnectCtrl.abort();
    exitedCtrl.abort();
    await expect(doneB).resolves.toBeUndefined();
    await expect(doneC).resolves.toBeUndefined();
    await expect(reconnectDone).resolves.toBeUndefined();
    await expect(exitedDone).resolves.toBeUndefined();
    await manager.disposeAll();
  });

  it("isolates slow-viewer overflow without interrupting healthy viewers or polluting sessionStatusSub (R2-H3)", async () => {
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      defaultMaxReplayBytes: 256,
      maxSubscriberQueueChunks: 2,
      maxSubscriberQueueBytes: 512,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    const created = await manager.createSession({
      workspaceId: "ws-bp",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const proc = harness.spawned[0];

    let releaseSlowPush!: () => void;
    const slowPushGate = new Promise<void>((resolve) => {
      releaseSlowPush = resolve;
    });
    const slowPayloads: string[] = [];
    const fastPayloads: string[] = [];
    const fastFrames: DecodedStreamFrame[] = [];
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
      push: async (raw) => {
        const frame = decodeStreamFrame(raw)!;
        if (frame.payload.byteLength === 0) return; // let empty REPLAY_END pass
        slowPayloads.push(textDecoder.decode(frame.payload));
        if (slowPayloads.length === 1) {
          await slowPushGate;
        }
      },
    });

    const fastState = { appliedOffset: 0 };
    const fastDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      signal: fastCtrl.signal,
      push: async (raw) => {
        const frame = decodeStreamFrame(raw)!;
        const reconciled = reconcileStreamFrame(fastState.appliedOffset, frame);
        expect(reconciled.kind).toBe("apply");
        if (reconciled.kind === "apply") {
          fastState.appliedOffset = reconciled.nextOffset;
        }
        fastFrames.push(frame);
        if (frame.payload.byteLength > 0 && !frame.isStartupProbe) {
          fastPayloads.push(textDecoder.decode(frame.payload));
        }
      },
    });

    const slowResultPromise = slowDone.then(
      () => ({ rejected: false as const, error: null }),
      (err: Error) => ({ rejected: true as const, error: err }),
    );

    // Let initial 0-byte REPLAY_END boundary frames drain first
    await flushMicrotasks(4);
    expect(fastFrames[0].isPrimaryViewer).toBe(false);

    for (let i = 0; i < 5; i++) {
      proc.emitData(`c${i}`);
      await flushMicrotasks(2);
    }

    // Fast viewer receives ALL 5 live payloads completely unbroken AND was promoted to primary
    // (with STREAM_FLAG_STARTUP_PROBE because initial attach was unacked) when primary slow viewer overflowed!
    expect(fastPayloads).toEqual(["c0", "c1", "c2", "c3", "c4"]);
    expect(fastState.appliedOffset).toBe(10);
    expect(fastFrames.some((f) => f.isStartupProbe && f.isPrimaryViewer && !f.isReplayEnd)).toBe(true);
    expect(fastFrames[fastFrames.length - 1].isPrimaryViewer).toBe(true);

    // Slow viewer rejected with its exact lastDeliveredOffset (0, since c0 push is still stalled)
    const slowOutcome = await slowResultPromise;
    expect(slowOutcome.rejected).toBe(true);
    expect(slowOutcome.error?.message).toContain(STREAM_ERROR_OVERFLOW_PREFIX);
    expect(parseStreamRecoveryError(slowOutcome.error!.message)).toEqual({
      kind: "overflow",
      nextOffset: 0,
    });

    // Session status stream received ONLY "connected" — ZERO overflow error broadcast!
    expect(statusEvents).toEqual([
      { type: "connected", shell: "/bin/sh", cwd: "/tmp", backend: "node-pty" },
    ]);

    releaseSlowPush();
    await flushMicrotasks(8);
    expect(slowPayloads).toEqual(["c0"]);

    fastCtrl.abort();
    statusCtrl.abort();
    await expect(fastDone).resolves.toBeUndefined();
    await manager.disposeAll();
  });

  it("decides admission BEFORE evicting detached shells, awaits single victim exit, and preserves bystanders on rejection (R3-M3, R4-M5)", async () => {
    let clock = 1000;
    const harness = createMockPtyHarness({ autoExitOnKill: false });
    const manager = new SessionManager({
      spawner: harness.spawner,
      maxSessions: 2,
      minDetachedEvictionAgeMs: 30_000,
      evictionWaitTimeoutMs: 40,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
      now: () => clock,
    });

    // s1 created at t=1000 (detachedAt=1000), s2 attached
    const s1 = await manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    clock += 1000;
    const s2 = await manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });

    const ctrl2 = new AbortController();
    const done2 = manager.subscribeOutput(s2.sessionId, {
      fromOffset: 0,
      signal: ctrl2.signal,
      push: async () => {},
    });

    // At t=10_000 (only 9s detached < 30s grace), s1 MUST be protected from eviction!
    clock = 10_000;
    await expect(
      manager.createSession({
        workspaceId: "ws-1",
        cwd: "/tmp",
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
      }),
    ).rejects.toThrow(/session limit reached/i);
    expect(manager.getSession(s1.sessionId).exists).toBe(true);
    expect(harness.spawned[0].kills).toEqual([]);

    // Advance past 30s grace (t=35_000): s1 is eligible, createSession closes s1 and AWAITS its exit!
    clock = 35_000;
    const createS3Promise = manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    await flushMicrotasks();
    // s1 was closed (SIGHUP) and createSession is waiting for its confirmed exit before spawning s3
    expect(manager.getSession(s1.sessionId).exists).toBe(false);
    expect(manager.closingProcessCount).toBe(1);
    expect(harness.spawned).toHaveLength(2);

    // Confirm s1 exit -> slot opens -> s3 spawns cleanly!
    harness.spawned[0].emitExit(0);
    const s3 = await createS3Promise;
    expect(manager.closingProcessCount).toBe(0);
    expect(manager.getSession(s2.sessionId).exists).toBe(true);
    expect(manager.getSession(s3.sessionId).exists).toBe(true);
    expect(harness.spawned).toHaveLength(3);

    // R4-M5: If TWO old detached sessions exist and the first victim refuses to exit in time,
    // createSession rejects cleanly WITHOUT evicting the second detached session!
    ctrl2.abort();
    await expect(done2).resolves.toBeUndefined();
    clock = 100_000; // Both s2 (detached at 35_000) and s3 (detached at 35_000) are old enough

    // s3 was created at t=35_000, s2 detached at t=35_000 -> oldestDetached is whichever comes first (s2).
    // Neither exits on kill -> waits evictionWaitTimeoutMs (40ms) -> rejects without touching s3!
    await expect(
      manager.createSession({
        workspaceId: "ws-1",
        cwd: "/tmp",
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
      }),
    ).rejects.toThrow(/session limit reached/i);
    expect(manager.closingProcessCount).toBe(1);
    expect(manager.getSession(s3.sessionId).exists).toBe(true);
    expect(harness.spawned[2].kills).toEqual([]);

    // R4-M5: When closingProcesses already fill capacity (2 hung processes >= maxSessions=2),
    // a new create MUST reject immediately WITHOUT closing any remaining detached session!
    // First create another hung closing process by attaching s4 via handover? No, close s3 after adding a 2nd closing.
    // Let's test directly on a dedicated manager with maxSessions=2 where 2 closingProcesses + 1 detached would exist,
    // or close nothing: with s2 still closing (1) + s3 active (1) = 2 occupied >= 2.
    // Actually let's confirm s3 (detached old) is NOT evicted when closingProcesses already occupy 2 slots:
    const guardHarness = createMockPtyHarness({ autoExitOnKill: false });
    let guardClock = 1000;
    const guardManager = new SessionManager({
      spawner: guardHarness.spawner,
      maxSessions: 2,
      minDetachedEvictionAgeMs: 1000,
      evictionWaitTimeoutMs: 40,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
      now: () => guardClock,
    });
    const g1 = await guardManager.createSession({
      workspaceId: "ws-g",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const g2 = await guardManager.createSession({
      workspaceId: "ws-g",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    // Use handover slot (+1) to create g3, then close g1 and g2 (both stay in closingProcesses = 2!)
    const g3 = await guardManager.createSession({
      workspaceId: "ws-g",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
      replaceSessionId: g1.sessionId,
    });
    expect(guardManager.close(g1.sessionId)).toBe(true);
    expect(guardManager.close(g2.sessionId)).toBe(true);
    expect(guardManager.closingProcessCount).toBe(2);
    guardClock = 50_000; // g3 is detached and old enough to evict, EXCEPT closingProcesses (2) >= maxSessions (2)!
    await expect(
      guardManager.createSession({
        workspaceId: "ws-g",
        cwd: "/tmp",
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
      }),
    ).rejects.toThrow(/session limit reached/i);
    // g3 MUST remain completely untouched!
    expect(guardManager.getSession(g3.sessionId).exists).toBe(true);
    expect(guardHarness.spawned[2].kills).toEqual([]);

    const guardDispose = guardManager.disposeAll(500);
    guardHarness.spawned[0].emitExit(0);
    guardHarness.spawned[1].emitExit(0);
    guardHarness.spawned[2].emitExit(0);
    expect(await guardDispose).toEqual({ closed: 3, timedOut: 0 });

    // Confirm s2 exit on main manager -> frees slot -> fill back to maxSessions=2 and test +1 handover slot!
    harness.spawned[1].emitExit(0);
    expect(manager.closingProcessCount).toBe(0);

    const ctrl3 = new AbortController();
    const done3 = manager.subscribeOutput(s3.sessionId, {
      fromOffset: 0,
      signal: ctrl3.signal,
      push: async () => {},
    });
    const s4 = await manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const ctrl4 = new AbortController();
    const done4 = manager.subscribeOutput(s4.sessionId, {
      fromOffset: 0,
      signal: ctrl4.signal,
      push: async () => {},
    });

    // Atomic handover with replaceSessionId succeeds via +1 temporary slot
    const sReplacement = await manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
      replaceSessionId: s3.sessionId,
    });
    expect(manager.sessionCount).toBe(3);

    expect(manager.close(s3.sessionId)).toBe(true);
    harness.spawned[2].emitExit(0);
    expect(manager.sessionCount).toBe(2);
    expect(manager.getSession(sReplacement.sessionId).exists).toBe(true);

    ctrl3.abort();
    ctrl4.abort();
    await expect(done3).resolves.toBeUndefined();
    await expect(done4).resolves.toBeUndefined();
    const disposePromise = manager.disposeAll(500);
    harness.spawned[3].emitExit(0);
    harness.spawned[4].emitExit(0);
    expect(await disposePromise).toEqual({ closed: 2, timedOut: 0 });
  });

  it("enforces detach-grace lease expiration and cancels timer when subscriber re-attaches (H3)", async () => {
    vi.useFakeTimers();
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: 1000,
    });

    const abandoned = await manager.createSession({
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

    const active = await manager.createSession({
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

    vi.advanceTimersByTime(5000);
    expect(manager.getSession(active.sessionId).exists).toBe(true);

    ctrl1.abort();
    await done1;
    vi.advanceTimersByTime(700);
    expect(manager.getSession(active.sessionId).exists).toBe(true);

    const ctrl2 = new AbortController();
    const done2 = manager.subscribeOutput(active.sessionId, {
      fromOffset: 0,
      signal: ctrl2.signal,
      push: async () => {},
    });
    vi.advanceTimersByTime(2000);
    expect(manager.getSession(active.sessionId).exists).toBe(true);

    ctrl2.abort();
    await done2;
    vi.advanceTimersByTime(1000);
    expect(manager.getSession(active.sessionId).exists).toBe(false);

    await manager.disposeAll();
  });

  it("tracks closing PTYs through SIGHUP -> SIGTERM -> SIGKILL, confirms exit in disposeAll, and reports timedOut hung processes without untrack (R3-H2)", async () => {
    vi.useFakeTimers();
    const harness = createMockPtyHarness({ autoExitOnKill: false });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
      closeSigtermDelayMs: 500,
      closeSigkillDelayMs: 400,
    });

    const s1 = await manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const s2 = await manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const s3 = await manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });

    expect(manager.close(s1.sessionId)).toBe(true);
    expect(manager.closingProcessCount).toBe(1);
    expect(harness.spawned[0].kills).toEqual(["SIGHUP"]);

    vi.advanceTimersByTime(500);
    expect(harness.spawned[0].kills).toEqual(["SIGHUP", "SIGTERM"]);
    vi.advanceTimersByTime(400);
    expect(harness.spawned[0].kills).toEqual(["SIGHUP", "SIGTERM", "SIGKILL"]);
    expect(manager.closingProcessCount).toBe(1);

    harness.spawned[0].emitExit(137);
    expect(manager.closingProcessCount).toBe(0);

    // s2 is mid-SIGHUP when disposeAll() runs; confirmed disposal resolves with { closed: 2, timedOut: 0 }
    expect(manager.close(s2.sessionId)).toBe(true);
    expect(manager.closingProcessCount).toBe(1);

    const disposeState = { resolved: false };
    const disposePromise = manager.disposeAll(2000).then((res) => {
      disposeState.resolved = true;
      return res;
    });
    expect(manager.isDisposed).toBe(true);

    await flushMicrotasks();
    expect(manager.sessionCount).toBe(0);
    expect(harness.spawned[1].kills).toEqual(["SIGHUP", "SIGTERM"]);
    expect(harness.spawned[2].kills).toEqual(["SIGTERM"]);
    expect(disposeState.resolved).toBe(false);

    // Advance past SIGKILL deadline -> escalates to SIGKILL, STILL stays pending until real onExit fires!
    vi.advanceTimersByTime(400);
    await flushMicrotasks();
    expect(harness.spawned[1].kills).toEqual(["SIGHUP", "SIGTERM", "SIGKILL"]);
    expect(harness.spawned[2].kills).toEqual(["SIGTERM", "SIGKILL"]);
    expect(disposeState.resolved).toBe(false);
    expect(manager.closingProcessCount).toBe(2);

    // Once real onExit arrives, disposeAll resolves cleanly with { closed: 2, timedOut: 0 }
    harness.spawned[1].emitExit(137);
    harness.spawned[2].emitExit(137);
    expect(await disposePromise).toEqual({ closed: 2, timedOut: 0 });
    expect(disposeState.resolved).toBe(true);
    expect(manager.closingProcessCount).toBe(0);

    // Hung process that NEVER emits onExit (on fresh manager) -> disposeAll reports timedOut: 1 and keeps tracking it!
    const hungHarness = createMockPtyHarness({ autoExitOnKill: false });
    const hungManager = new SessionManager({
      spawner: hungHarness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
      closeSigtermDelayMs: 500,
      closeSigkillDelayMs: 400,
    });
    const hung = await hungManager.createSession({
      workspaceId: "ws-hung",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    expect(hung.ready).toBe(true);

    const hungDisposePromise = hungManager.disposeAll(600);
    vi.advanceTimersByTime(600);
    const hungResult = await hungDisposePromise;
    expect(hungResult).toEqual({ closed: 0, timedOut: 1 });
    expect(hungManager.closingProcessCount).toBe(1);

    // Only cleared when real onExit eventually fires
    hungHarness.spawned[0].emitExit(137);
    expect(hungManager.closingProcessCount).toBe(0);
  });

  it("blocks late creates synchronously on disposeAll() at spawn boundary and after waitReady() without leaking a PTY (R4-M4)", async () => {
    // 1. Late create after synchronous disposeAll() invocation is rejected before spawner runs
    const harness1 = createMockPtyHarness({ autoExitOnKill: true });
    const manager1 = new SessionManager({
      spawner: harness1.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });
    const dispose1 = manager1.disposeAll();
    expect(manager1.isDisposed).toBe(true);
    await expect(
      manager1.createSession({
        workspaceId: "ws-late",
        cwd: "/tmp",
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
      }),
    ).rejects.toThrow(/shutting down/i);
    await expect(
      manager1.createSessionReady({
        workspaceId: "ws-late",
        cwd: "/tmp",
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
      }),
    ).rejects.toThrow(/shutting down/i);
    expect(harness1.spawned).toHaveLength(0);
    await dispose1;

    // 2. disposeAll() racing while createSessionReady() is paused in waitReady():
    //    rejects cleanly and terminates the PTY with zero leaked sessions!
    let resolveReady!: () => void;
    const readyGate = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const harness2 = createMockPtyHarness({
      autoExitOnKill: false,
      waitReadyImpl: () => readyGate,
    });
    const manager2 = new SessionManager({
      spawner: harness2.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    const pendingCreate = manager2.createSessionReady(
      {
        workspaceId: "ws-race",
        cwd: "/tmp",
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
      },
      { earlyExitWindowMs: 50 },
    );

    await flushMicrotasks();
    expect(harness2.spawned).toHaveLength(1);

    const dispose2 = manager2.disposeAll(500);
    expect(manager2.isDisposed).toBe(true);
    expect(harness2.spawned[0].kills).toEqual(["SIGTERM"]);

    // Now waitReady settles -> createSessionReady MUST reject and leave zero active sessions
    resolveReady();
    await expect(pendingCreate).rejects.toThrow(/shutting down/i);
    expect(manager2.sessionCount).toBe(0);

    harness2.spawned[0].emitExit(143);
    expect(await dispose2).toEqual({ closed: 1, timedOut: 0 });
    expect(manager2.closingProcessCount).toBe(0);

    // 3. disposeAll() racing while createSession() is waiting for a single victim's exit
    //    wakes up immediately, rejects, and NEVER invokes spawner for the late create!
    let clock3 = 1000;
    const harness3 = createMockPtyHarness({ autoExitOnKill: false });
    const manager3 = new SessionManager({
      spawner: harness3.spawner,
      maxSessions: 1,
      minDetachedEvictionAgeMs: 1000,
      evictionWaitTimeoutMs: 5000,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
      now: () => clock3,
    });
    await manager3.createSession({
      workspaceId: "ws-v",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    clock3 = 50_000;
    const waitingCreate = manager3.createSession({
      workspaceId: "ws-v",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    await flushMicrotasks();
    expect(harness3.spawned).toHaveLength(1);

    const dispose3 = manager3.disposeAll(500);
    await expect(waitingCreate).rejects.toThrow(/shutting down/i);
    expect(harness3.spawned).toHaveLength(1); // Late create never spawned!
    harness3.spawned[0].emitExit(143);
    expect(await dispose3).toEqual({ closed: 1, timedOut: 0 });
  });

  it("emits STREAM_FLAG_INITIAL once on first initial attach at offset 0 and downgrades subsequent initial attaches to STREAM_FLAG_REPLAY (R5-M1)", async () => {
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    const created = await manager.createSession({
      workspaceId: "ws-init",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    harness.spawned[0].emitData("\x1b[c"); // startup DA1 query emitted before first attach

    const firstFrames: DecodedStreamFrame[] = [];
    const ctrl1 = new AbortController();
    const done1 = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      mode: "initial",
      signal: ctrl1.signal,
      push: async (raw) => {
        firstFrames.push(decodeStreamFrame(raw)!);
      },
    });
    await flushMicrotasks();

    expect(
      firstFrames.map((f) => ({
        initial: f.isInitial,
        replay: f.isReplay,
        catchup: f.isCatchup,
        end: f.isReplayEnd,
        alive: f.isSessionAlive,
        primary: f.isPrimaryViewer,
        len: f.payload.byteLength,
      })),
    ).toEqual([
      { initial: true, replay: false, catchup: false, end: false, alive: false, primary: true, len: 3 },
      { initial: true, replay: false, catchup: false, end: true, alive: true, primary: true, len: 0 },
    ]);

    // Second subscriber requesting mode="initial" (e.g. reconnect or second tab) MUST downgrade to STREAM_FLAG_REPLAY
    const secondFrames: DecodedStreamFrame[] = [];
    const ctrl2 = new AbortController();
    const done2 = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      mode: "initial",
      signal: ctrl2.signal,
      push: async (raw) => {
        secondFrames.push(decodeStreamFrame(raw)!);
      },
    });
    await flushMicrotasks();

    expect(
      secondFrames.map((f) => ({
        initial: f.isInitial,
        replay: f.isReplay,
        end: f.isReplayEnd,
        alive: f.isSessionAlive,
        primary: f.isPrimaryViewer,
        len: f.payload.byteLength,
      })),
    ).toEqual([
      { initial: false, replay: true, end: false, alive: false, primary: false, len: 3 },
      { initial: false, replay: true, end: true, alive: true, primary: false, len: 0 },
    ]);

    // R7-M1: Brand-new session (initialAttachCompleted === false) requesting mode="initial"
    // with fromOffset > 0 (e.g. resuming after partial startup delivery) MUST STILL receive
    // STREAM_FLAG_INITIAL on remaining startup chunks + boundary while primary, and ONLY
    // after ackInitialAttach() succeeds does a subsequent primary mode="initial" downgrade
    // to STREAM_FLAG_REPLAY!
    const created2 = await manager.createSession({
      workspaceId: "ws-init-2",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    harness.spawned[1].emitData("abcdef");
    const nonzeroFrames: DecodedStreamFrame[] = [];
    const ctrl3 = new AbortController();
    const done3 = manager.subscribeOutput(created2.sessionId, {
      fromOffset: 3,
      mode: "initial",
      signal: ctrl3.signal,
      push: async (raw) => {
        nonzeroFrames.push(decodeStreamFrame(raw)!);
      },
    });
    await flushMicrotasks();

    expect(nonzeroFrames[0].isInitial).toBe(true);
    expect(nonzeroFrames[0].isReplay).toBe(false);
    expect(nonzeroFrames[0].isPrimaryViewer).toBe(true);
    expect(textDecoder.decode(nonzeroFrames[0].payload)).toBe("def");
    expect(nonzeroFrames[1].isInitial).toBe(true);
    expect(nonzeroFrames[1].isReplay).toBe(false);
    expect(nonzeroFrames[1].isReplayEnd).toBe(true);

    // Acknowledge primary initial attach boundary at offset 6, then disconnect primary
    expect(
      manager.ackInitialAttach(created2.sessionId, nonzeroFrames[1].streamGeneration, 6),
    ).toBe(true);
    ctrl3.abort();
    await expect(done3).resolves.toBeUndefined();

    const afterDoneFrames: DecodedStreamFrame[] = [];
    const ctrl4 = new AbortController();
    const done4 = manager.subscribeOutput(created2.sessionId, {
      fromOffset: 3,
      mode: "initial",
      signal: ctrl4.signal,
      push: async (raw) => {
        afterDoneFrames.push(decodeStreamFrame(raw)!);
      },
    });
    await flushMicrotasks();

    expect(afterDoneFrames[0].isInitial).toBe(false);
    expect(afterDoneFrames[0].isReplay).toBe(true);
    expect(afterDoneFrames[0].isPrimaryViewer).toBe(true);
    expect(afterDoneFrames[1].isInitial).toBe(false);
    expect(afterDoneFrames[1].isReplay).toBe(true);
    expect(afterDoneFrames[1].isReplayEnd).toBe(true);

    ctrl1.abort();
    ctrl2.abort();
    ctrl4.abort();
    await expect(done1).resolves.toBeUndefined();
    await expect(done2).resolves.toBeUndefined();
    await expect(done4).resolves.toBeUndefined();
    await manager.disposeAll();
  });

  it("delivers ordered STREAM_FLAG_SESSION_EXITED and status exit to ALL viewers on explicit close() before resolving streams (R5-M3)", async () => {
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    const created = await manager.createSession({
      workspaceId: "ws-shared",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const proc = harness.spawned[0];

    const v1Events: string[] = [];
    const v2Events: string[] = [];
    const v2Frames: DecodedStreamFrame[] = [];
    const v1Status: SessionStatusEvent[] = [];
    const v2Status: SessionStatusEvent[] = [];
    const v2State = { appliedOffset: 0 };

    const ctrl1 = new AbortController();
    const ctrl2 = new AbortController();
    const statusCtrl1 = new AbortController();
    const statusCtrl2 = new AbortController();

    manager.subscribeStatus(created.sessionId, {
      signal: statusCtrl1.signal,
      push: async (ev) => {
        v1Status.push(ev);
      },
    });
    manager.subscribeStatus(created.sessionId, {
      signal: statusCtrl2.signal,
      push: async (ev) => {
        v2Status.push(ev);
      },
    });

    const done1 = manager
      .subscribeOutput(created.sessionId, {
        fromOffset: 0,
        mode: "initial",
        signal: ctrl1.signal,
        push: async (raw) => {
          const decoded = decodeStreamFrame(raw)!;
          if (decoded.isSessionExited) v1Events.push("exited-frame");
        },
      })
      .then(() => {
        v1Events.push("stream-resolved");
      });

    const done2 = manager
      .subscribeOutput(created.sessionId, {
        fromOffset: 0,
        mode: "reconstruct",
        signal: ctrl2.signal,
        push: async (raw) => {
          const decoded = decodeStreamFrame(raw)!;
          const reconciled = reconcileStreamFrame(v2State.appliedOffset, decoded);
          expect(reconciled.kind).toBe("apply");
          if (reconciled.kind === "apply") {
            v2State.appliedOffset = reconciled.nextOffset;
          }
          v2Frames.push(decoded);
          if (decoded.payload.byteLength > 0) {
            v2Events.push(`data:${textDecoder.decode(decoded.payload)}`);
          }
          if (decoded.isSessionExited) {
            v2Events.push("exited-frame");
          }
        },
      })
      .then(() => {
        v2Events.push("stream-resolved");
      });

    await flushMicrotasks();
    proc.emitData("hello-shared");
    await flushMicrotasks();

    // Viewer 1 explicitly closes the shared session
    expect(manager.close(created.sessionId)).toBe(true);
    expect(manager.getSession(created.sessionId).exists).toBe(false);

    // BOTH output streams drain STREAM_FLAG_SESSION_EXITED strictly BEFORE resolving!
    await expect(done1).resolves.toBeUndefined();
    await expect(done2).resolves.toBeUndefined();
    await flushMicrotasks();

    expect(v1Events).toEqual(["exited-frame", "stream-resolved"]);
    expect(v2Events).toEqual(["data:hello-shared", "exited-frame", "stream-resolved"]);

    const v2Last = v2Frames[v2Frames.length - 1];
    expect(v2Last.payload.byteLength).toBe(0);
    expect(v2Last.offset).toBe(12);
    expect(v2Last.isSessionExited).toBe(true);
    expect(v2Last.isPrimaryViewer).toBe(false); // No spurious promotion during explicit close!

    // BOTH status subscribers received { type: "exit", exitCode: 0 }
    expect(v1Status[v1Status.length - 1]).toEqual({ type: "exit", exitCode: 0 });
    expect(v2Status[v2Status.length - 1]).toEqual({ type: "exit", exitCode: 0 });

    statusCtrl1.abort();
    statusCtrl2.abort();
    await manager.disposeAll();
  });

  it("preserves STREAM_FLAG_INITIAL across failed, pre-ack, and concurrent secondary attaches until primary ackInitialAttach succeeds (R6-M2 / R7-M1)", async () => {
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    const created = await manager.createSession({
      workspaceId: "ws-r7-m1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    harness.spawned[0].emitData("hello");
    harness.spawned[0].emitData("\x1b[c");

    // 1. "reconstruct" and "continue" arriving before "initial" MUST NOT flip initialAttachCompleted
    const reconFrames: DecodedStreamFrame[] = [];
    const reconCtrl = new AbortController();
    const reconDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      mode: "reconstruct",
      signal: reconCtrl.signal,
      push: async (raw) => {
        reconFrames.push(decodeStreamFrame(raw)!);
      },
    });
    const contFrames: DecodedStreamFrame[] = [];
    const contCtrl = new AbortController();
    const contDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 5,
      mode: "continue",
      signal: contCtrl.signal,
      push: async (raw) => {
        contFrames.push(decodeStreamFrame(raw)!);
      },
    });
    await flushMicrotasks();

    expect(reconFrames.some((f) => f.isInitial)).toBe(false);
    expect(reconFrames.every((f) => f.isReplay)).toBe(true);
    expect(contFrames.some((f) => f.isInitial)).toBe(false);
    expect(contFrames.every((f) => f.isCatchup)).toBe(true);
    // Non-initial generations MUST be rejected by ackInitialAttach
    expect(
      manager.ackInitialAttach(created.sessionId, reconFrames[0].streamGeneration, 8),
    ).toBe(false);
    expect(
      manager.ackInitialAttach(created.sessionId, contFrames[0].streamGeneration, 8),
    ).toBe(false);
    reconCtrl.abort();
    contCtrl.abort();
    await expect(reconDone).resolves.toBeUndefined();
    await expect(contDone).resolves.toBeUndefined();

    // 2. First "initial" attempt fails BEFORE frame 0 delivers -> MUST NOT consume initialAttachCompleted
    const failedCtrl = new AbortController();
    const failedDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      mode: "initial",
      signal: failedCtrl.signal,
      push: async () => {
        throw new Error("transport disconnected before frame 0");
      },
    });
    await expect(failedDone).resolves.toBeUndefined();

    // 3. Second "initial" attempt receives chunk 0 ("hello", [0..5)) then aborts BEFORE chunk 1 & boundary
    const partialFrames: DecodedStreamFrame[] = [];
    const partialCtrl = new AbortController();
    const partialDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      mode: "initial",
      signal: partialCtrl.signal,
      push: async (raw) => {
        const decoded = decodeStreamFrame(raw)!;
        partialFrames.push(decoded);
        partialCtrl.abort();
      },
    });
    await expect(partialDone).resolves.toBeUndefined();
    expect(partialFrames).toHaveLength(1);
    expect(partialFrames[0].isInitial).toBe(true);
    expect(partialFrames[0].isReplayEnd).toBe(false);
    expect(textDecoder.decode(partialFrames[0].payload)).toBe("hello");

    // 4. R7-M1: Worker push() completes for boundary, THEN downstream disconnects BEFORE
    //    ackInitialAttach() is called -> initialAttachCompleted MUST remain false!
    const preAckFrames: DecodedStreamFrame[] = [];
    const preAckCtrl = new AbortController();
    const preAckDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 5,
      mode: "initial",
      signal: preAckCtrl.signal,
      push: async (raw) => {
        preAckFrames.push(decodeStreamFrame(raw)!);
      },
    });
    await flushMicrotasks();

    expect(
      preAckFrames.map((f) => ({
        initial: f.isInitial,
        replay: f.isReplay,
        end: f.isReplayEnd,
        primary: f.isPrimaryViewer,
        text: textDecoder.decode(f.payload),
      })),
    ).toEqual([
      { initial: true, replay: false, end: false, primary: true, text: "\x1b[c" },
      { initial: true, replay: false, end: true, primary: true, text: "" },
    ]);

    // Disconnect BEFORE calling ackInitialAttach!
    preAckCtrl.abort();
    await expect(preAckDone).resolves.toBeUndefined();

    // 5. Retry after pre-ack disconnect STILL receives STREAM_FLAG_INITIAL as primary, AND a
    //    concurrent secondary mode="initial" viewer MUST get STREAM_FLAG_REPLAY (NOT INITIAL)
    //    and its streamGeneration MUST NOT be accepted by ackInitialAttach!
    const primaryFrames: DecodedStreamFrame[] = [];
    const primaryCtrl = new AbortController();
    const primaryDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 5,
      mode: "initial",
      signal: primaryCtrl.signal,
      push: async (raw) => {
        primaryFrames.push(decodeStreamFrame(raw)!);
      },
    });

    const secondaryFrames: DecodedStreamFrame[] = [];
    const secondaryCtrl = new AbortController();
    const secondaryDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      mode: "initial",
      signal: secondaryCtrl.signal,
      push: async (raw) => {
        secondaryFrames.push(decodeStreamFrame(raw)!);
      },
    });
    await flushMicrotasks();

    const primaryBoundary = primaryFrames.find((f) => f.isReplayEnd)!;
    const secondaryBoundary = secondaryFrames.find((f) => f.isReplayEnd)!;
    expect(primaryBoundary.isInitial).toBe(true);
    expect(primaryBoundary.isPrimaryViewer).toBe(true);
    expect(primaryBoundary.offset).toBe(8);

    expect(secondaryFrames.some((f) => f.isInitial)).toBe(false);
    expect(secondaryFrames.every((f) => f.isReplay)).toBe(true);
    expect(secondaryBoundary.isPrimaryViewer).toBe(false);

    // Secondary generation MUST return false and MUST NOT flip initialAttachCompleted
    expect(
      manager.ackInitialAttach(created.sessionId, secondaryBoundary.streamGeneration, 8),
    ).toBe(false);
    // Primary generation with appliedOffset < boundaryOffset (7 < 8) MUST return false
    expect(
      manager.ackInitialAttach(created.sessionId, primaryBoundary.streamGeneration, 7),
    ).toBe(false);
    // Missing session MUST return false
    expect(manager.ackInitialAttach("nonexistent", primaryBoundary.streamGeneration, 8)).toBe(
      false,
    );

    // Primary generation with appliedOffset >= boundaryOffset (8 >= 8) succeeds and is idempotent!
    expect(
      manager.ackInitialAttach(created.sessionId, primaryBoundary.streamGeneration, 8),
    ).toBe(true);
    expect(
      manager.ackInitialAttach(created.sessionId, primaryBoundary.streamGeneration, 8),
    ).toBe(true);

    // 6. Disconnect primary + secondary, then attach a NEW primary with mode="initial":
    //    MUST downgrade to STREAM_FLAG_REPLAY now that initialAttachCompleted === true!
    primaryCtrl.abort();
    secondaryCtrl.abort();
    await expect(primaryDone).resolves.toBeUndefined();
    await expect(secondaryDone).resolves.toBeUndefined();

    const downgradedFrames: DecodedStreamFrame[] = [];
    const downgradedCtrl = new AbortController();
    const downgradedDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      mode: "initial",
      signal: downgradedCtrl.signal,
      push: async (raw) => {
        downgradedFrames.push(decodeStreamFrame(raw)!);
      },
    });
    await flushMicrotasks();

    expect(downgradedFrames.length).toBeGreaterThanOrEqual(2);
    expect(downgradedFrames.some((f) => f.isInitial)).toBe(false);
    expect(downgradedFrames.every((f) => f.isReplay)).toBe(true);
    expect(downgradedFrames[downgradedFrames.length - 1].isReplayEnd).toBe(true);
    expect(downgradedFrames[downgradedFrames.length - 1].isPrimaryViewer).toBe(true);

    downgradedCtrl.abort();
    await expect(downgradedDone).resolves.toBeUndefined();
    await manager.disposeAll();
  });

  it("returns a status lifecycle Promise settling cleanly on abort, natural exit, already-exited subscribe, explicit close, and stalled-push deadline (R6-M3)", async () => {
    expect(STATUS_CLOSE_DRAIN_MS).toBe(1000);

    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
      exitedSessionTtlMs: 60_000,
      statusCloseDrainMs: 40,
    });

    // 1. Stays pending while alive, settles immediately on signal abort
    const s1 = await manager.createSession({
      workspaceId: "ws-r6-m3",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const abortCtrl = new AbortController();
    const abortEvents: SessionStatusEvent[] = [];
    const abortState = { settled: false };
    const abortPromise = manager.subscribeStatus(s1.sessionId, {
      signal: abortCtrl.signal,
      push: async (ev) => {
        abortEvents.push(ev);
      },
    });
    void abortPromise.then(() => {
      abortState.settled = true;
    });
    await flushMicrotasks();
    expect(abortEvents).toHaveLength(1);
    expect(abortEvents[0].type).toBe("connected");
    expect(abortState.settled).toBe(false);

    abortCtrl.abort();
    await expect(abortPromise).resolves.toBeUndefined();
    expect(abortState.settled).toBe(true);

    // 2. Natural PTY exit delivers { type: "exit" } and resolves Promise WITHOUT client abort
    const naturalCtrl = new AbortController();
    const naturalEvents: SessionStatusEvent[] = [];
    const naturalState = { settled: false };
    const naturalPromise = manager.subscribeStatus(s1.sessionId, {
      signal: naturalCtrl.signal,
      push: async (ev) => {
        naturalEvents.push(ev);
      },
    });
    void naturalPromise.then(() => {
      naturalState.settled = true;
    });
    await flushMicrotasks();
    expect(naturalState.settled).toBe(false);

    harness.spawned[0].emitExit(42);
    await expect(naturalPromise).resolves.toBeUndefined();
    expect(naturalEvents.map((e) => e.type)).toEqual(["connected", "exit"]);
    expect(naturalEvents[1]).toEqual({ type: "exit", exitCode: 42 });

    // 3. Subscribing to an already-exited session drains { type: "exit" } and resolves WITHOUT abort
    const lateCtrl = new AbortController();
    const lateEvents: SessionStatusEvent[] = [];
    const latePromise = manager.subscribeStatus(s1.sessionId, {
      signal: lateCtrl.signal,
      push: async (ev) => {
        lateEvents.push(ev);
      },
    });
    await expect(latePromise).resolves.toBeUndefined();
    expect(lateEvents).toEqual([{ type: "exit", exitCode: 42 }]);

    // 4. Explicit close() delivers { type: "exit", exitCode: 0 } and resolves WITHOUT client abort
    const s2 = await manager.createSession({
      workspaceId: "ws-r6-m3",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const closeCtrl = new AbortController();
    const closeEvents: SessionStatusEvent[] = [];
    const closeState = { settled: false };
    const closePromise = manager.subscribeStatus(s2.sessionId, {
      signal: closeCtrl.signal,
      push: async (ev) => {
        closeEvents.push(ev);
      },
    });
    void closePromise.then(() => {
      closeState.settled = true;
    });
    await flushMicrotasks();
    expect(closeState.settled).toBe(false);

    expect(manager.close(s2.sessionId)).toBe(true);
    await expect(closePromise).resolves.toBeUndefined();
    expect(closeEvents.map((e) => e.type)).toEqual(["connected", "exit"]);
    expect(closeEvents[1]).toEqual({ type: "exit", exitCode: 0 });

    // 5. Stalled status push on exit/close resolves cleanly on bounded statusCloseDrainMs deadline!
    const s3 = await manager.createSession({
      workspaceId: "ws-r6-m3",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const stalledCtrl = new AbortController();
    const stalledTypes: string[] = [];
    const stalledPromise = manager.subscribeStatus(s3.sessionId, {
      signal: stalledCtrl.signal,
      push: async (ev) => {
        stalledTypes.push(ev.type);
        if (ev.type === "exit") {
          await new Promise<void>(() => {});
        }
      },
    });
    await flushMicrotasks();
    expect(stalledTypes).toEqual(["connected"]);

    const startedAt = Date.now();
    expect(manager.close(s3.sessionId)).toBe(true);
    await expect(stalledPromise).resolves.toBeUndefined();
    expect(stalledTypes).toEqual(["connected", "exit"]);
    expect(Date.now() - startedAt).toBeLessThan(500);

    await manager.disposeAll();
  });

  it("deduplicates accepted write replyIds without caching rejected writes and bounds acceptedReplyIds (R8-H1)", async () => {
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    const created = await manager.createSession({
      workspaceId: "ws-r8-h1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const proc = harness.spawned[0];

    // Rejected write MUST NOT cache replyId
    proc.nextWriteResult = { ok: false, error: "Input queue full" };
    expect(manager.write(created.sessionId, "\x1b[?62;22c", "startup:da1:0")).toEqual({
      ok: false,
      error: "Input queue full",
    });
    expect(proc.writes).toEqual([]);

    // Retry with same replyId succeeds and writes once
    expect(manager.write(created.sessionId, "\x1b[?62;22c", "startup:da1:0")).toEqual({
      ok: true,
      error: null,
    });
    expect(proc.writes).toEqual(["\x1b[?62;22c"]);

    // Subsequent duplicate retry with same replyId returns ok without writing duplicate bytes
    expect(manager.write(created.sessionId, "\x1b[?62;22c", "startup:da1:0")).toEqual({
      ok: true,
      error: null,
    });
    expect(proc.writes).toEqual(["\x1b[?62;22c"]);

    // Writes without replyId are never deduplicated
    expect(manager.write(created.sessionId, "a")).toEqual({ ok: true, error: null });
    expect(manager.write(created.sessionId, "a")).toEqual({ ok: true, error: null });
    expect(proc.writes).toEqual(["\x1b[?62;22c", "a", "a"]);

    // Evicts oldest replyIds beyond 512 cap so set stays bounded
    for (let i = 0; i < 515; i += 1) {
      expect(manager.write(created.sessionId, `r${i}`, `reply-${i}`)).toEqual({
        ok: true,
        error: null,
      });
    }
    const writesBeforeEvictedRetry = proc.writes.length;
    // "startup:da1:0" was oldest and has been evicted beyond 512 entries
    expect(manager.write(created.sessionId, "\x1b[?62;22c", "startup:da1:0")).toEqual({
      ok: true,
      error: null,
    });
    expect(proc.writes.length).toBe(writesBeforeEvictedRetry + 1);
    // Most recent entry "reply-514" is still cached
    expect(manager.write(created.sessionId, "r514", "reply-514")).toEqual({
      ok: true,
      error: null,
    });
    expect(proc.writes.length).toBe(writesBeforeEvictedRetry + 1);

    await manager.disposeAll();
  });

  it("emits STREAM_FLAG_STARTUP_PROBE on secondary promotion before initial ack, authorizes ackInitialAttach, and deduplicates replies (R8-M1)", async () => {
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    const created = await manager.createSession({
      workspaceId: "ws-r8-m1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const proc = harness.spawned[0];
    // Startup bytes containing DA1 + DSR queries (4 + 3 + 4 = 11 bytes)
    proc.emitData("boot\x1b[c\x1b[5n");

    const primaryCtrl = new AbortController();
    const primaryDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      mode: "initial",
      signal: primaryCtrl.signal,
      push: async () => {},
    });

    const secondaryFrames: DecodedStreamFrame[] = [];
    const secondaryState = { appliedOffset: 0 };
    const secondaryCtrl = new AbortController();
    const secondaryDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      mode: "reconstruct",
      signal: secondaryCtrl.signal,
      push: async (raw) => {
        const decoded = decodeStreamFrame(raw)!;
        const reconciled = reconcileStreamFrame(secondaryState.appliedOffset, decoded);
        expect(reconciled.kind).toBe("apply");
        if (reconciled.kind === "apply") {
          secondaryState.appliedOffset = reconciled.nextOffset;
        }
        secondaryFrames.push(decoded);
      },
    });
    await flushMicrotasks();

    expect(secondaryState.appliedOffset).toBe(11);
    expect(secondaryFrames.some((f) => f.isPrimaryViewer)).toBe(false);
    expect(secondaryFrames.some((f) => f.isStartupProbe)).toBe(false);

    // Primary answered DA1 before disconnecting without answering DSR or sending ackInitialAttach
    expect(manager.write(created.sessionId, "\x1b[?62;22c", "startup:da1:0")).toEqual({
      ok: true,
      error: null,
    });
    expect(proc.writes).toEqual(["\x1b[?62;22c"]);

    // Primary disconnects while !initialAttachCompleted -> secondary is promoted with STREAM_FLAG_STARTUP_PROBE!
    primaryCtrl.abort();
    await expect(primaryDone).resolves.toBeUndefined();
    await flushMicrotasks();

    const probeFrame = secondaryFrames[secondaryFrames.length - 1];
    expect(probeFrame.isPrimaryViewer).toBe(true);
    expect(probeFrame.isInitial).toBe(true);
    expect(probeFrame.isStartupProbe).toBe(true);
    expect(probeFrame.isSessionAlive).toBe(true);
    expect(probeFrame.offset).toBe(11);
    // Reconciler MUST NOT advance appliedOffset on startup probe frames
    expect(secondaryState.appliedOffset).toBe(11);
    expect(textDecoder.decode(probeFrame.payload)).toBe("boot\x1b[c\x1b[5n");

    // Extract startup queries from probe payload and send through idempotent write():
    // DA1 is deduplicated (already accepted from original primary), DSR is delivered once!
    const extracted = extractStartupQueryReplies(probeFrame.payload);
    expect(extracted.map((r) => r.replyId)).toEqual(["startup:da1:0", "startup:dsr:0"]);
    for (const item of extracted) {
      expect(manager.write(created.sessionId, item.reply, item.replyId)).toEqual({
        ok: true,
        error: null,
      });
    }
    expect(proc.writes).toEqual(["\x1b[?62;22c", "\x1b[0n"]);

    // Promoted secondary's streamGeneration is authorized to complete initial attach!
    expect(
      manager.ackInitialAttach(created.sessionId, probeFrame.streamGeneration, 11),
    ).toBe(true);

    // Subsequent promotion AFTER initialAttachCompleted === true emits normal 0-byte promotion frame
    const tertiaryFrames: DecodedStreamFrame[] = [];
    const tertiaryCtrl = new AbortController();
    const tertiaryDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 11,
      mode: "continue",
      signal: tertiaryCtrl.signal,
      push: async (raw) => {
        tertiaryFrames.push(decodeStreamFrame(raw)!);
      },
    });
    await flushMicrotasks();

    secondaryCtrl.abort();
    await expect(secondaryDone).resolves.toBeUndefined();
    await flushMicrotasks();

    const normalPromotion = tertiaryFrames[tertiaryFrames.length - 1];
    expect(normalPromotion.isPrimaryViewer).toBe(true);
    expect(normalPromotion.isStartupProbe).toBe(false);
    expect(normalPromotion.isInitial).toBe(false);
    expect(normalPromotion.payload.byteLength).toBe(0);
    expect(normalPromotion.offset).toBe(11);

    tertiaryCtrl.abort();
    await expect(tertiaryDone).resolves.toBeUndefined();
    await manager.disposeAll();
  });

  it("verifies live session, active output+status viewerIds, and initial ack in confirmHandover (R8-M2)", async () => {
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
      exitedSessionTtlMs: 60_000,
    });

    expect(
      manager.confirmHandover({
        sessionId: "missing",
        outputViewerId: "out-1",
        statusViewerId: "st-1",
      }),
    ).toEqual({ ok: false, confirmed: false, reason: "Session not found" });

    const created = await manager.createSession({
      workspaceId: "ws-r8-m2",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });

    const outFrames: DecodedStreamFrame[] = [];
    const outCtrl = new AbortController();
    const outDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      mode: "initial",
      viewerId: "out-1",
      signal: outCtrl.signal,
      push: async (raw) => {
        outFrames.push(decodeStreamFrame(raw)!);
      },
    });

    const statusCtrl = new AbortController();
    const statusDone = manager.subscribeStatus(created.sessionId, {
      viewerId: "st-1",
      signal: statusCtrl.signal,
      push: async () => {},
    });
    await flushMicrotasks();

    // Missing/mismatched viewerIds rejected
    expect(
      manager.confirmHandover({
        sessionId: created.sessionId,
        outputViewerId: "wrong-out",
        statusViewerId: "st-1",
      }),
    ).toEqual({ ok: true, confirmed: false, reason: "Output subscriber not active" });
    expect(
      manager.confirmHandover({
        sessionId: created.sessionId,
        outputViewerId: "out-1",
        statusViewerId: "wrong-st",
      }),
    ).toEqual({ ok: true, confirmed: false, reason: "Status subscriber not active" });

    // Unacknowledged initial attach rejected when requireInitialAck !== false, allowed when false
    expect(
      manager.confirmHandover({
        sessionId: created.sessionId,
        outputViewerId: "out-1",
        statusViewerId: "st-1",
        requireInitialAck: true,
      }),
    ).toEqual({ ok: true, confirmed: false, reason: "Initial attach not acknowledged" });
    expect(
      manager.confirmHandover({
        sessionId: created.sessionId,
        outputViewerId: "out-1",
        statusViewerId: "st-1",
        requireInitialAck: false,
      }),
    ).toEqual({ ok: true, confirmed: true, reason: null });

    // Once primary initial attach is acknowledged -> confirmed: true!
    const boundary = outFrames.find((f) => f.isReplayEnd)!;
    expect(manager.ackInitialAttach(created.sessionId, boundary.streamGeneration, 0)).toBe(true);
    expect(
      manager.confirmHandover({
        sessionId: created.sessionId,
        outputViewerId: "out-1",
        statusViewerId: "st-1",
        requireInitialAck: true,
      }),
    ).toEqual({ ok: true, confirmed: true, reason: null });

    // Detaching status subscriber immediately invalidates confirmation
    statusCtrl.abort();
    await expect(statusDone).resolves.toBeUndefined();
    expect(
      manager.confirmHandover({
        sessionId: created.sessionId,
        outputViewerId: "out-1",
        statusViewerId: "st-1",
      }),
    ).toEqual({ ok: true, confirmed: false, reason: "Status subscriber not active" });

    // Re-attach status then exit session -> confirmed: false ("Session exited")
    const statusCtrl2 = new AbortController();
    const statusDone2 = manager.subscribeStatus(created.sessionId, {
      viewerId: "st-2",
      signal: statusCtrl2.signal,
      push: async () => {},
    });
    await flushMicrotasks();
    harness.spawned[0].emitExit(0);
    await expect(statusDone2).resolves.toBeUndefined();
    expect(
      manager.confirmHandover({
        sessionId: created.sessionId,
        outputViewerId: "out-1",
        statusViewerId: "st-2",
      }),
    ).toEqual({ ok: true, confirmed: false, reason: "Session exited" });

    outCtrl.abort();
    await expect(outDone).resolves.toBeUndefined();
    await manager.disposeAll();
  });

  it("preserves prior cols/rows when PTY resize fails and succeeds on retry (R8-M4)", async () => {
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    const created = await manager.createSession({
      workspaceId: "ws-r8-m4",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const proc = harness.spawned[0];

    // Simulated backend resize failure MUST NOT mutate stored cols/rows
    proc.nextResizeResult = { ok: false, error: "PTY control stream closed" };
    expect(manager.resize(created.sessionId, 132, 43)).toEqual({
      ok: false,
      error: "PTY control stream closed",
    });
    expect(manager.getSession(created.sessionId).cols).toBe(80);
    expect(manager.getSession(created.sessionId).rows).toBe(24);
    expect(proc.resizes).toEqual([]);

    // Retry succeeds and updates cols/rows
    expect(manager.resize(created.sessionId, 132, 43)).toEqual({ ok: true, error: null });
    expect(manager.getSession(created.sessionId).cols).toBe(132);
    expect(manager.getSession(created.sessionId).rows).toBe(43);
    expect(proc.resizes).toEqual([{ cols: 132, rows: 43 }]);

    // Exited session rejects resize cleanly
    proc.emitExit(0);
    expect(manager.resize(created.sessionId, 100, 30)).toEqual({
      ok: false,
      error: "Session exited",
    });

    await manager.disposeAll();
  });

  it("exposes initialAttachCompleted on getSession before and after ackInitialAttach (M3)", async () => {
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    expect(manager.getSession("does-not-exist").initialAttachCompleted).toBe(true);

    const created = await manager.createSession({
      workspaceId: "ws-m3",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    harness.spawned[0].emitData("boot\n");

    expect(manager.getSession(created.sessionId).initialAttachCompleted).toBe(false);

    const frames: DecodedStreamFrame[] = [];
    const ctrl = new AbortController();
    const subDone = manager.subscribeOutput(created.sessionId, {
      fromOffset: 0,
      mode: "initial",
      signal: ctrl.signal,
      push: async (raw) => {
        frames.push(decodeStreamFrame(raw)!);
      },
    });
    await flushMicrotasks();

    const boundary = frames.find((f) => f.isReplayEnd);
    expect(boundary).toBeDefined();
    // Still false until client explicitly calls ackInitialAttach
    expect(manager.getSession(created.sessionId).initialAttachCompleted).toBe(false);

    expect(
      manager.ackInitialAttach(created.sessionId, boundary!.streamGeneration, boundary!.offset),
    ).toBe(true);
    expect(manager.getSession(created.sessionId).initialAttachCompleted).toBe(true);

    ctrl.abort();
    await expect(subDone).resolves.toBeUndefined();
    await manager.disposeAll();
  });

  it("streams live workspaceSessionsSub updates and pins inactive tabs while watched, starting detach grace only after last watcher disconnects (M4)", async () => {
    vi.useFakeTimers();
    let clock = 1_000;
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      maxSessions: 2,
      minDetachedEvictionAgeMs: 1_000,
      detachedSessionTtlMs: 2_000,
      now: () => clock,
    });

    const watchedUpdates: WorkspaceSessionsEvent[] = [];
    const watcherCtrl1 = new AbortController();
    const watcherDone1 = manager.subscribeWorkspaceSessions("ws-tabs", {
      signal: watcherCtrl1.signal,
      push: async (ev) => {
        watchedUpdates.push(ev);
      },
    });
    await flushMicrotasks();

    // Emits initial empty snapshot immediately
    expect(watchedUpdates).toHaveLength(1);
    expect(watchedUpdates[0].sessions).toEqual([]);
    expect(manager.getWorkspaceWatcherCount("ws-tabs")).toBe(1);

    // Create two tabs in ws-tabs + confirm live updates
    const tab1 = await manager.createSession({
      workspaceId: "ws-tabs",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
      title: "Tab 1",
    });
    await flushMicrotasks();
    expect(watchedUpdates[watchedUpdates.length - 1].sessions.map((s) => s.sessionId)).toEqual([
      tab1.sessionId,
    ]);

    const tab2 = await manager.createSession({
      workspaceId: "ws-tabs",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
      title: "Tab 2",
    });
    await flushMicrotasks();
    expect(watchedUpdates[watchedUpdates.length - 1].sessions.map((s) => s.sessionId)).toEqual([
      tab1.sessionId,
      tab2.sessionId,
    ]);

    // Simulate user switching away from tab1 (its output subscriber detaches while watcher remains open)
    const outCtrl1 = new AbortController();
    const outDone1 = manager.subscribeOutput(tab1.sessionId, {
      fromOffset: 0,
      signal: outCtrl1.signal,
      push: async () => {},
    });
    await flushMicrotasks();
    outCtrl1.abort();
    await expect(outDone1).resolves.toBeUndefined();

    // Advance well past BOTH detachedSessionTtlMs (2s) AND minDetachedEvictionAgeMs (1s):
    // Both tabs MUST remain alive and MUST NOT be evicted while workspace watcher is active!
    clock += 60_000;
    vi.advanceTimersByTime(60_000);
    expect(manager.getSession(tab1.sessionId).exists).toBe(true);
    expect(manager.getSession(tab2.sessionId).exists).toBe(true);

    // At maxSessions=2, creating a 3rd session MUST reject cleanly instead of killing a tab-pinned session!
    await expect(
      manager.createSession({
        workspaceId: "ws-other",
        cwd: "/tmp",
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
      }),
    ).rejects.toThrow(/session limit reached/i);
    expect(manager.getSession(tab1.sessionId).exists).toBe(true);
    expect(manager.getSession(tab2.sessionId).exists).toBe(true);

    // Exited session emits live update AND gets purged first on capacity pressure while keeping live tab1 pinned!
    harness.spawned[1].emitExit(7);
    await flushMicrotasks();
    const afterExit = watchedUpdates[watchedUpdates.length - 1].sessions;
    expect(afterExit.find((s) => s.sessionId === tab2.sessionId)).toMatchObject({
      alive: false,
      exitCode: 7,
    });

    const otherSession = await manager.createSession({
      workspaceId: "ws-other",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    await flushMicrotasks();
    // tab2 (exited) was purged to free capacity; tab1 (live & pinned) stayed untouched!
    expect(manager.getSession(tab1.sessionId).exists).toBe(true);
    expect(manager.getSession(tab2.sessionId).exists).toBe(false);
    expect(watchedUpdates[watchedUpdates.length - 1].sessions.map((s) => s.sessionId)).toEqual([
      tab1.sessionId,
    ]);

    // Close otherSession cleanly so only tab1 remains
    expect(manager.close(otherSession.sessionId)).toBe(true);

    // Add a 2nd watcher on ws-tabs, disconnect the 1st -> tab1 stays pinned while 2nd watcher is live!
    const watcherCtrl2 = new AbortController();
    const watcherDone2 = manager.subscribeWorkspaceSessions("ws-tabs", {
      signal: watcherCtrl2.signal,
      push: async () => {},
    });
    await flushMicrotasks();
    expect(manager.getWorkspaceWatcherCount("ws-tabs")).toBe(2);

    watcherCtrl1.abort();
    await expect(watcherDone1).resolves.toBeUndefined();
    expect(manager.getWorkspaceWatcherCount("ws-tabs")).toBe(1);

    clock += 10_000;
    vi.advanceTimersByTime(10_000);
    expect(manager.getSession(tab1.sessionId).exists).toBe(true);

    // Disconnect the LAST watcher -> normal detach grace timer starts cleanly and reaps tab1 after 2s!
    watcherCtrl2.abort();
    await expect(watcherDone2).resolves.toBeUndefined();
    expect(manager.getWorkspaceWatcherCount("ws-tabs")).toBe(0);

    vi.advanceTimersByTime(1_999);
    expect(manager.getSession(tab1.sessionId).exists).toBe(true);
    vi.advanceTimersByTime(2);
    expect(manager.getSession(tab1.sessionId).exists).toBe(false);

    // disposeAll() cleanly settles active workspace watchers
    const disposeWatcherCtrl = new AbortController();
    const disposeWatcherDone = manager.subscribeWorkspaceSessions("ws-tabs", {
      signal: disposeWatcherCtrl.signal,
      push: async () => {},
    });
    await flushMicrotasks();
    await manager.disposeAll();
    await expect(disposeWatcherDone).resolves.toBeUndefined();
  });

  it("closes detached workspace sessions selectively via closeDetachedWorkspaceSessions while guarding watched workspaces, 15s creation reservation, 10m default TTL, and ownerPanelId isolation (Bug #230, R2-H3, R3-H1)", async () => {
    vi.useFakeTimers();
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    expect(DEFAULT_UNWATCHED_DETACHED_SESSION_TTL_MS).toBe(10 * 60_000);
    expect(DEFAULT_SESSION_RESERVATION_MS).toBe(15_000);

    // R3-H1: Default SessionManager uses 10-minute unwatched detach TTL so Paseo cap:3 evicted tabs survive
    const defaultManager = new SessionManager({ spawner: harness.spawner });
    const autoReapSession = await defaultManager.createSession({
      workspaceId: "ws-default-ttl",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    vi.advanceTimersByTime(10 * 60_000 - 1);
    expect(defaultManager.getSession(autoReapSession.sessionId).exists).toBe(true);
    vi.advanceTimersByTime(2);
    expect(defaultManager.getSession(autoReapSession.sessionId).exists).toBe(false);
    await defaultManager.disposeAll();

    // closeDetachedWorkspaceSessions protects watched workspaces, 15s unattached reservations,
    // and sibling ownerPanelIds, killing only eligible 0-viewer sessions in target workspace
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    const watchedUpdates: WorkspaceSessionsEvent[] = [];
    const watcherCtrl = new AbortController();
    const watcherDone = manager.subscribeWorkspaceSessions("ws-target", {
      signal: watcherCtrl.signal,
      push: async (ev) => {
        watchedUpdates.push(ev);
      },
    });
    await flushMicrotasks();

    const orphanAlive = await manager.createSession({
      workspaceId: "ws-target",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
      title: "Orphan Alive",
      ownerPanelId: "terminal",
    });
    const orphanExited = await manager.createSession({
      workspaceId: "ws-target",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
      title: "Orphan Exited",
      ownerPanelId: "terminal",
    });
    const siblingEvicted = await manager.createSession({
      workspaceId: "ws-target",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
      title: "Sibling Evicted Panel",
      ownerPanelId: "terminal-2",
    });
    const activeViewed = await manager.createSession({
      workspaceId: "ws-target",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
      title: "Active Viewed",
      ownerPanelId: "terminal",
    });
    const excludedLaunch = await manager.createSession({
      workspaceId: "ws-target",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
      title: "Excluded Launch",
    });
    expect(manager.getSessionOwnerPanel(orphanAlive.sessionId)).toBe("terminal");
    expect(manager.getSessionOwnerPanel(siblingEvicted.sessionId)).toBe("terminal-2");
    expect(manager.getSessionOwnerPanel(excludedLaunch.sessionId)).toBeNull();
    expect(manager.setSessionOwnerPanel(excludedLaunch.sessionId, "terminal")).toBe(true);
    expect(manager.getSessionOwnerPanel(excludedLaunch.sessionId)).toBe("terminal");
    expect(manager.setSessionOwnerPanel("missing-id", "terminal")).toBe(false);

    const otherWorkspace = await manager.createSession({
      workspaceId: "ws-other",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
      title: "Other WS",
      ownerPanelId: "terminal",
    });

    // Mark orphanExited as already exited
    harness.spawned[2].emitExit(0);

    // Attach active output viewer to activeViewed
    const outCtrl = new AbortController();
    const outDone = manager.subscribeOutput(activeViewed.sessionId, {
      fromOffset: 0,
      signal: outCtrl.signal,
      push: async () => {},
    });
    await flushMicrotasks();

    // Attach & detach orphanAlive and siblingEvicted once so their 15s reservations clear (`reservedUntil = 0`)
    for (const sid of [orphanAlive.sessionId, siblingEvicted.sessionId]) {
      const detachCtrl = new AbortController();
      const detachDone = manager.subscribeOutput(sid, {
        fromOffset: 0,
        signal: detachCtrl.signal,
        push: async () => {},
      });
      await flushMicrotasks();
      detachCtrl.abort();
      await expect(detachDone).resolves.toBeUndefined();
    }

    // R2-H3: While ws-target has an active workspaceSessionsSub watcher, cleanup MUST be a no-op!
    expect(
      manager.closeDetachedWorkspaceSessions("ws-target", [excludedLaunch.sessionId], "terminal"),
    ).toBe(0);
    expect(manager.getSession(orphanAlive.sessionId).exists).toBe(true);
    expect(manager.getSession(orphanExited.sessionId).exists).toBe(true);
    expect(manager.getSession(siblingEvicted.sessionId).exists).toBe(true);
    await flushMicrotasks();
    expect(watchedUpdates[watchedUpdates.length - 1].sessions.map((s) => s.sessionId)).toEqual([
      orphanAlive.sessionId,
      orphanExited.sessionId,
      siblingEvicted.sessionId,
      activeViewed.sessionId,
      excludedLaunch.sessionId,
    ]);

    // Disconnect workspace watcher -> panel-scoped cleanup for "terminal" reaps ONLY orphanAlive,
    // sparing orphanExited (still reserved 15s) AND siblingEvicted (owned by "terminal-2")!
    watcherCtrl.abort();
    await expect(watcherDone).resolves.toBeUndefined();

    expect(
      manager.closeDetachedWorkspaceSessions("ws-target", [excludedLaunch.sessionId], "terminal"),
    ).toBe(1);
    expect(manager.getSession(orphanAlive.sessionId).exists).toBe(false);
    expect(manager.getSession(orphanExited.sessionId).exists).toBe(true);
    expect(manager.getSession(siblingEvicted.sessionId).exists).toBe(true);
    expect(manager.getSession(activeViewed.sessionId).exists).toBe(true);
    expect(manager.getSession(excludedLaunch.sessionId).exists).toBe(true);
    expect(manager.getSession(otherWorkspace.sessionId).exists).toBe(true);

    // Advance past the 15s reservation window -> panel-scoped cleanup for "terminal" now reaps
    // orphanExited while STILL protecting siblingEvicted ("terminal-2"), activeViewed, excludedLaunch, and otherWorkspace!
    vi.advanceTimersByTime(DEFAULT_SESSION_RESERVATION_MS + 1);
    expect(
      manager.closeDetachedWorkspaceSessions("ws-target", [excludedLaunch.sessionId], "terminal"),
    ).toBe(1);
    expect(manager.getSession(orphanExited.sessionId).exists).toBe(false);
    expect(manager.getSession(siblingEvicted.sessionId).exists).toBe(true);
    expect(manager.getSession(activeViewed.sessionId).exists).toBe(true);
    expect(manager.getSession(excludedLaunch.sessionId).exists).toBe(true);
    expect(manager.getSession(otherWorkspace.sessionId).exists).toBe(true);
    expect(manager.listSessions("ws-target").map((s) => s.sessionId)).toEqual([
      siblingEvicted.sessionId,
      activeViewed.sessionId,
      excludedLaunch.sessionId,
    ]);

    outCtrl.abort();
    await expect(outDone).resolves.toBeUndefined();
    await manager.disposeAll();
  });

  it("checks shouldAbort and deadlineAt inside serialized PTY admission before evicting or spawning (R3-M11)", async () => {
    const clockState = { now: 10_000 };
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      maxSessions: 1,
      minDetachedEvictionAgeMs: 0,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
      now: () => clockState.now,
    });

    // Existing idle detached session fills capacity (`maxSessions = 1`)
    const existing = await manager.createSession({
      workspaceId: "ws-admit",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
      title: "Existing Idle",
    });
    expect(harness.spawned).toHaveLength(1);

    // 1. Expired deadlineAt rejects inside admission WITHOUT evicting existing or spawning a new PTY!
    await expect(
      manager.createSessionReady(
        {
          workspaceId: "ws-admit",
          cwd: "/tmp",
          shell: "/bin/sh",
          cols: 80,
          rows: 24,
        },
        { deadlineAt: clockState.now },
      ),
    ).rejects.toThrow(/cancelled or deadline exceeded/i);
    expect(manager.getSession(existing.sessionId).exists).toBe(true);
    expect(harness.spawned).toHaveLength(1);

    // 2. Queued create behind an in-flight admission whose shouldAbort flips true while queued
    //    MUST NOT evict existing and MUST NOT spawn!
    const abortState = { aborted: false };
    // Hold serialized admission briefly by triggering an eviction wait on a non-auto-exiting PTY
    const slowHarness = createMockPtyHarness({ autoExitOnKill: false });
    const slowManager = new SessionManager({
      spawner: slowHarness.spawner,
      maxSessions: 1,
      minDetachedEvictionAgeMs: 0,
      evictionWaitTimeoutMs: 5_000,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
      now: () => clockState.now,
    });
    const first = await slowManager.createSession({
      workspaceId: "ws-admit-2",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    expect(slowHarness.spawned).toHaveLength(1);

    // First create enters admission lock and waits for `first` to exit during eviction
    const create1Promise = slowManager.createSessionReady(
      {
        workspaceId: "ws-admit-2",
        cwd: "/tmp",
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
      },
      { earlyExitWindowMs: 0 },
    );
    await flushMicrotasks();

    // Queue second create behind create1, then flip abortState.aborted = true BEFORE releasing create1!
    const create2Promise = slowManager.createSessionReady(
      {
        workspaceId: "ws-admit-2",
        cwd: "/tmp",
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
      },
      {
        earlyExitWindowMs: 0,
        shouldAbort: () => abortState.aborted,
      },
    );
    abortState.aborted = true;

    // Release first's eviction so create1 finishes spawning `second`
    slowHarness.spawned[0].emitExit(0);
    const second = await create1Promise;
    expect(slowManager.getSession(second.sessionId).exists).toBe(true);
    expect(slowHarness.spawned).toHaveLength(2);

    // create2 wakes up inside serialized admission, sees shouldAbort() === true BEFORE eviction/spawn ->
    // rejects cleanly, spares `second` (0 kills on spawned[1]), and spawns 0 extra PTYs!
    await expect(create2Promise).rejects.toThrow(/cancelled or deadline exceeded/i);
    expect(slowManager.getSession(second.sessionId).exists).toBe(true);
    expect(slowHarness.spawned[1].kills).toHaveLength(0);
    expect(slowHarness.spawned).toHaveLength(2);
    expect(slowManager.getSession(first.sessionId).exists).toBe(false);

    // Cleanup cleanly
    slowHarness.spawned[1].emitExit(0);
    await slowManager.disposeAll();
    await manager.disposeAll();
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
    expect(hasValidFontMagicHeader(Buffer.from([0x00, 0x01, 0x00, 0x00]))).toBe(false);

    await fs.writeFile(path.join(fontsDir, "JetBrainsMono-BoldItalic.ttf"), makeFakeFontBytes("ttf", "bi"));
    await fs.writeFile(path.join(fontsDir, "JetBrainsMono-Regular.ttf"), makeFakeFontBytes("ttf", "reg"));
    await fs.writeFile(path.join(fontsDir, "Menlo.ttc"), makeFakeFontBytes("ttc", "menlo"));
    await fs.writeFile(path.join(fontsDir, "SymbolsNerdFontMono-Regular.ttf"), makeFakeFontBytes("ttf", "nerd"));
    await fs.writeFile(path.join(fontsDir, "NotoSansCJKsc-Regular.otf"), makeFakeFontBytes("otf", "cjk"));
    await fs.writeFile(path.join(fontsDir, "NotoColorEmoji.ttf"), makeFakeFontBytes("ttf", "emoji"));
    await fs.writeFile(path.join(fontsDir, "FakeMono.ttf"), Buffer.from("definitely not a real font!"));
    await fs.writeFile(path.join(fontsDir, "notes.txt"), Buffer.from("not a font"));
    await fs.writeFile(path.join(fontsDir, "EmptyFont.ttf"), Buffer.alloc(0));
    // Legitimate nested subdirectory font passes root-pinned descriptor containment (R3-M4)
    const nestedDir = path.join(fontsDir, "nested", "sub");
    await fs.mkdir(nestedDir, { recursive: true });
    await fs.writeFile(path.join(nestedDir, "Iosevka-Regular.ttf"), makeFakeFontBytes("ttf", "iosevka"));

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
    const hostFonts = fonts.filter((f) => !BUNDLED_FONT_IDS.has(f.id));
    expect(hostFonts.map((f) => f.kind)).toEqual(["primary", "primary", "symbol", "emoji", "cjk"]);
    expect(hostFonts[0].name).toBe("JetBrainsMono-Regular");
    expect(hostFonts[1].name).toBe("JetBrainsMono Bold Italic");
    expect(hostFonts[2].name).toBe(BUNDLED_NERD_SYMBOLS_FONT_NAME);
    expect(hostFonts[3].name).toBe("NotoColorEmoji");
    expect(hostFonts[4].name).toBe("NotoSansCJKsc-Regular");

    for (const font of fonts) {
      expect(font.id).toMatch(/^[a-f0-9]{24}$/);
      expect(font.revision).toMatch(/^[a-f0-9]{16}$/);
      expect(font.name).not.toContain(path.sep);
      expect(service.hasFontId(font.id)).toBe(true);
    }

    const fakeSearch = await service.listFonts({ preferredFamily: "FakeMono" });
    expect(fakeSearch.some((f) => f.name.includes("FakeMono"))).toBe(false);
    const escapedSearch = await service.listFonts({ preferredFamily: "Escaped" });
    expect(escapedSearch.some((f) => f.name.includes("Escaped"))).toBe(false);
    const nestedSearch = await service.listFonts({ preferredFamily: "Iosevka" });
    expect(nestedSearch[0]?.name).toBe("Iosevka-Regular");

    expect(ALLOWED_FONT_EXTENSIONS.has(".ttf")).toBe(true);
    expect(ALLOWED_FONT_EXTENSIONS.has(".otf")).toBe(true);
    expect(ALLOWED_FONT_EXTENSIONS.has(".ttc")).toBe(true);
    expect(ALLOWED_FONT_EXTENSIONS.has(".woff2")).toBe(false);
    expect(MAX_FONT_FILE_BYTES).toBe(256 * 1024 * 1024);
    expect(MAX_SINGLE_SHOT_FONT_BYTES).toBe(24 * 1024 * 1024);
    expect(MAX_EXTRACTED_CACHE_BYTES).toBe(96 * 1024 * 1024);
    expect(normalizeFontToken("JetBrains Mono")).toBe("jetbrainsmono");
    expect(getDefaultFontDirectories("darwin", "/Users/dev")).toContain("/Users/dev/Library/Fonts");
    expect(getDefaultFontDirectories("darwin", "/Users/dev")).toContain(
      "/System/Applications/Utilities/Terminal.app/Contents/Resources/Fonts",
    );
    expect(getDefaultFontDirectories("linux", "/home/dev")).toContain("/home/dev/.local/share/fonts");
  });

  it("rejects FIFO named pipes without blocking via O_NONBLOCK and bounds opendir enumeration (R2-M5, R2-M6)", async () => {
    for (let i = 0; i < 6; i++) {
      await fs.writeFile(
        path.join(fontsDir, `Font${String(i).padStart(2, "0")}Mono.ttf`),
        makeFakeFontBytes("ttf", `font-${i}`),
      );
    }

    if (process.platform !== "win32") {
      const fifoPath = path.join(fontsDir, "BlockingFifo.ttf");
      execFileSync("mkfifo", [fifoPath]);

      const fifoService = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir,
        scanCacheTtlMs: 0,
      });

      // Must NOT block on FIFO open in either validateCustomFontPath or listFonts!
      expect(await fifoService.validateCustomFontPath(fifoPath)).toBeNull();
      const listed = await fifoService.listFonts({ preferredFamily: "BlockingFifo" });
      expect(listed.some((f) => f.name.includes("BlockingFifo"))).toBe(false);
    }

    // Coalescing, caching, invalidation, and opendir entry-budget cap
    let nowMs = 1000;
    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir,
      scanCacheTtlMs: 15_000,
      now: () => nowMs,
    });

    const [r1, r2, r3] = await Promise.all([
      service.listFonts(),
      service.listFonts(),
      service.listFonts(),
    ]);
    expect(r1.filter((f) => !BUNDLED_FONT_IDS.has(f.id))).toHaveLength(1);
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
    expect(service.completedScanCount).toBe(1);

    nowMs += 5000;
    await service.listFonts();
    expect(service.completedScanCount).toBe(1);

    service.invalidateCache();
    await service.listFonts();
    expect(service.completedScanCount).toBe(2);

    const capped = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir,
      maxScannedEntries: 2,
      scanCacheTtlMs: 0,
    });
    await capped.listFonts();
    expect(capped.lastScannedEntryCount).toBe(2);
  });

  it("validates customFontPath strictly and enforces fd identity TOCTOU protection in readFontById (R2-M5)", async () => {
    const validCustom = path.join(homeDir, "Library", "Fonts", "CustomMono.otf");
    const bogusMagicFont = path.join(homeDir, "Library", "Fonts", "Bogus.ttf");
    const secretTxt = path.join(tmpRoot, "secret.txt");
    const oversizedFont = path.join(tmpRoot, "Huge.ttf");
    const symlinkToTxt = path.join(tmpRoot, "disguised.ttf");
    const fontPath = path.join(fontsDir, "FiraCode-Regular.ttf");
    const payload = makeFakeFontBytes("ttf", "fira-regular-v1");

    await fs.writeFile(validCustom, makeFakeFontBytes("otf", "custom-otf-bytes"));
    await fs.writeFile(bogusMagicFont, Buffer.from("not-a-valid-font-header-123456"));
    await fs.writeFile(secretTxt, Buffer.from("top-secret-text-file"));
    await fs.writeFile(oversizedFont, Buffer.concat([makeFakeFontBytes("ttf"), Buffer.alloc(1024, 0x41)]));
    await fs.symlink(secretTxt, symlinkToTxt);
    await fs.writeFile(fontPath, payload);

    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir,
      maxFontBytes: 256,
      scanCacheTtlMs: 0,
    });

    const acceptedAbs = await service.validateCustomFontPath(validCustom);
    expect(acceptedAbs?.name).toBe("CustomMono");
    expect((await service.validateCustomFontPath("~/Library/Fonts/CustomMono.otf"))?.id).toBe(
      acceptedAbs?.id,
    );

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
    expect(await service.validateCustomFontPath(symlinkToTxt)).toBeNull();
    expect(await service.validateCustomFontPath(oversizedFont)).toBeNull();
    expect(await service.validateCustomFontPath(fontsDir)).toBeNull();

    // Opaque-ID allowlist + revision + replacement TOCTOU
    await expect(service.readFontById(fontPath)).rejects.toThrow(/invalid font identifier/i);
    await expect(service.readFontById("a".repeat(24))).rejects.toThrow(/not in the allowlist/i);

    const discovered = await service.listFonts({ preferredFamily: "Fira Code" });
    const { id, revision } = discovered[0];

    await expect(service.readFontById(id, "deadbeefdeadbeef")).rejects.toThrow(/revision mismatch/i);
    const bytes = await service.readFontById(id, revision);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.byteOffset).toBe(0);
    expect(Array.from(bytes)).toEqual(Array.from(payload));

    const replacementPath = path.join(tmpRoot, "replacement.ttf");
    await fs.writeFile(replacementPath, makeFakeFontBytes("ttf", "replaced-with-longer-payload"));
    await fs.rename(replacementPath, fontPath);
    await expect(service.readFontById(id, revision)).rejects.toThrow(/changed after discovery/i);
    expect(service.hasFontId(id)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "enforces descriptor-relative O_NOFOLLOW traversal on BOTH Linux /proc/self/fd and macOS python3 -I -S openat(dir_fd) against intermediate directory symlink swaps (R4-M6)",
    async () => {
      const verifyDirFdEngine = async (usePosixDirFdHelper: boolean | undefined) => {
        const subRoot = await fs.mkdtemp(path.join(tmpRoot, "dirfd-case-"));
        const caseFonts = path.join(subRoot, "fonts");
        const caseOutside = path.join(subRoot, "outside");
        const caseHome = path.join(subRoot, "home");
        const nestedSub = path.join(caseFonts, "nested", "sub");
        const customParent = path.join(caseHome, "Library", "Fonts", "custom-dir");

        await fs.mkdir(nestedSub, { recursive: true });
        await fs.mkdir(caseOutside, { recursive: true });
        await fs.mkdir(customParent, { recursive: true });

        const swapPayload = makeFakeFontBytes("ttf", "nested-swap-mono-payload");
        const swapFontPath = path.join(nestedSub, "SwapMono.ttf");
        await fs.writeFile(swapFontPath, swapPayload);

        const outsideFontPath = path.join(caseOutside, "OutsideMono.ttf");
        await fs.writeFile(outsideFontPath, makeFakeFontBytes("ttf", "outside-secret-font"));
        await fs.symlink(caseOutside, path.join(caseFonts, "symlink-dir"));
        await fs.symlink(outsideFontPath, path.join(caseFonts, "SymlinkFont.ttf"));

        const customPayload = makeFakeFontBytes("otf", "custom-dirfd-otf-payload");
        const customFontPath = path.join(customParent, "CustomSwapMono.otf");
        await fs.writeFile(customFontPath, customPayload);

        // Also place a FIFO in caseFonts to ensure dirfd scanner/inspector never blocks
        const fifoPath = path.join(caseFonts, "DirFdFifo.ttf");
        execFileSync("mkfifo", [fifoPath]);

        const service = new FontDiscoveryService({
          fontDirs: [caseFonts],
          homeDir: caseHome,
          scanCacheTtlMs: 0,
          usePosixDirFdHelper,
        });

        try {
          // 1. Discover legitimate nested font while rejecting symlinks & FIFOs
          const listed = await service.listFonts({ preferredFamily: "SwapMono" });
          if (usePosixDirFdHelper === true || process.platform === "darwin") {
            expect(service.lastTraversalMode).toBe("posix-python-dirfd");
          } else if (process.platform === "linux") {
            expect(service.lastTraversalMode).toBe("linux-proc-dirfd");
          }
          expect(listed.filter((f) => !BUNDLED_FONT_IDS.has(f.id))).toHaveLength(1);
          expect(listed[0].name).toBe("SwapMono");
          expect(await service.validateCustomFontPath(fifoPath)).toBeNull();

          // 2. Read succeeds before swap
          const beforeBytes = await service.readFontById(listed[0].id, listed[0].revision);
          expect(Array.from(beforeBytes)).toEqual(Array.from(swapPayload));

          // 3. Intermediate directory symlink swap preserving the EXACT SAME (dev, ino, size, mtimeNs)!
          const movedSub = path.join(caseOutside, "moved-sub");
          await fs.rename(nestedSub, movedSub);
          await fs.symlink(movedSub, nestedSub);

          // readFontById MUST fail with parent-directory symlink rejection (O_DIRECTORY | O_NOFOLLOW)
          // EVEN THOUGH the moved file retains identical (dev, ino, size, mtimeNs)!
          await expect(service.readFontById(listed[0].id, listed[0].revision)).rejects.toThrow(
            /symlink|rejected|accessible/i,
          );
          expect(service.hasFontId(listed[0].id)).toBe(false);

          // Subsequent scan MUST also refuse to traverse the symlinked intermediate directory
          service.invalidateCache();
          const afterSwapList = await service.listFonts({ preferredFamily: "SwapMono" });
          expect(afterSwapList.some((f) => f.name === "SwapMono")).toBe(false);

          // 4. Custom font path also enforces component-by-component O_NOFOLLOW on readFontById
          const customList = await service.listFonts({ customFontPath });
          expect(customList[0]?.name).toBe("CustomSwapMono");
          const customBytes = await service.readFontById(
            customList[0].id,
            customList[0].revision,
          );
          expect(Array.from(customBytes)).toEqual(Array.from(customPayload));

          const movedCustomParent = path.join(caseOutside, "moved-custom-dir");
          await fs.rename(customParent, movedCustomParent);
          await fs.symlink(movedCustomParent, customParent);
          await expect(
            service.readFontById(customList[0].id, customList[0].revision),
          ).rejects.toThrow(/symlink|rejected|accessible/i);
          expect(service.hasFontId(customList[0].id)).toBe(false);
        } finally {
          await service.dispose();
        }

        // 5. Verify maxScannedEntries cap under the dirfd engine
        for (let i = 0; i < 4; i++) {
          await fs.writeFile(
            path.join(caseFonts, `Cap${i}Mono.ttf`),
            makeFakeFontBytes("ttf", `cap-${i}`),
          );
        }
        const capped = new FontDiscoveryService({
          fontDirs: [caseFonts],
          homeDir: caseHome,
          maxScannedEntries: 2,
          scanCacheTtlMs: 0,
          usePosixDirFdHelper,
        });
        try {
          await capped.listFonts();
          expect(capped.lastScannedEntryCount).toBe(2);
        } finally {
          await capped.dispose();
        }
      };

      // Exercise the default platform engine (Linux /proc/self/fd on Ubuntu, Python openat on macOS)
      await verifyDirFdEngine(undefined);
      // ALWAYS exercise the macOS python3 -I -S openat(dir_fd) engine directly in CI (even on Ubuntu!)
      await verifyDirFdEngine(true);
    },
    15000,
  );

  it.skipIf(process.platform === "win32")(
    "returns [] without pathname fallback when descriptor-relative backends are unavailable, coalesces reads, enforces aggregate byte budget, and reaps helper children on dispose (R5-M4, R5-M5)",
    async () => {
      const fontAPayload = makeFakeFontBytes("ttf", "alpha-mono-font-bytes-0001"); // 38 bytes
      const fontBPayload = makeFakeFontBytes("otf", "beta-symbol-font-bytes-002"); // 38 bytes
      await fs.writeFile(path.join(fontsDir, "JetBrainsMono-Regular.ttf"), fontAPayload);
      await fs.writeFile(path.join(fontsDir, "SymbolsNerdFont-Regular.otf"), fontBPayload);

      // 1. R5-M4: When neither Linux /proc/self/fd nor Python dir_fd is available,
      //    discoverFonts() & listFonts() return [] (NEVER falling back to pathname scan!).
      const noDirFdService = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir,
        scanCacheTtlMs: 0,
        useLinuxProcDirFd: false,
        usePosixDirFdHelper: false,
      });
      expect(await noDirFdService.discoverFonts()).toEqual([]);
      expect(noDirFdService.lastTraversalMode).toBe("unavailable");
      expect(
        (await noDirFdService.listFonts()).filter((f) => !BUNDLED_FONT_IDS.has(f.id)),
      ).toEqual([]);
      expect(
        await noDirFdService.validateCustomFontPath(
          path.join(fontsDir, "JetBrainsMono-Regular.ttf"),
        ),
      ).toBeNull();

      // 2. R5-M5: Coalescing concurrent reads for identical (id, revision) performs 1 underlying read
      //    and returns independent .slice() buffers to every caller.
      expect(MAX_INFLIGHT_FONT_BYTES).toBe(320 * 1024 * 1024);
      let releaseCoalesceGate!: () => void;
      const coalesceGate = new Promise<void>((resolve) => {
        releaseCoalesceGate = resolve;
      });
      const coalesceReadsStarted: string[] = [];
      const coalesceService = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir,
        scanCacheTtlMs: 0,
        onBeforeFileRead: async (id) => {
          coalesceReadsStarted.push(id);
          await coalesceGate;
        },
      });
      const listedCoalesce = await coalesceService.listFonts({ preferredFamily: "JetBrains Mono" });
      const primaryDesc = listedCoalesce.find((f) => f.kind === "primary")!;

      const p1 = coalesceService.readFontById(primaryDesc.id, primaryDesc.revision);
      const p2 = coalesceService.readFontById(primaryDesc.id, primaryDesc.revision);
      const p3 = coalesceService.readFontById(primaryDesc.id, primaryDesc.revision);
      await flushMicrotasks();

      // All 3 concurrent callers share ONE underlying read!
      expect(coalesceReadsStarted).toEqual([primaryDesc.id]);
      expect(coalesceService.activeInFlightReadBytes).toBe(primaryDesc.bytes);

      releaseCoalesceGate();
      const [buf1, buf2, buf3] = await Promise.all([p1, p2, p3]);
      expect(coalesceService.completedReadCount).toBe(1);
      expect(coalesceService.activeInFlightReadBytes).toBe(0);
      expect(Array.from(buf1)).toEqual(Array.from(fontAPayload));
      expect(Array.from(buf2)).toEqual(Array.from(fontAPayload));
      expect(Array.from(buf3)).toEqual(Array.from(fontAPayload));

      // Mutating caller 1's buffer MUST NOT mutate caller 2 or 3's independent copies!
      buf1[0] = 0xff;
      expect(buf2[0]).toBe(fontAPayload[0]);
      expect(buf3[0]).toBe(fontAPayload[0]);
      await coalesceService.dispose();

      // 3. R5-M5: Aggregate in-flight byte budget serializes distinct concurrent font reads FIFO,
      //    and dispose() rejects queued reads immediately!
      let releaseFirstRead!: () => void;
      const firstReadGate = new Promise<void>((resolve) => {
        releaseFirstRead = resolve;
      });
      const budgetOrder: string[] = [];
      const budgetService = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir,
        scanCacheTtlMs: 0,
        // Fits 1 font (38 bytes), blocks 2nd concurrent font (38 + 38 = 76 > 50)
        maxInFlightReadBytes: 50,
        onBeforeFileRead: async (id) => {
          budgetOrder.push(id);
          if (budgetOrder.length === 1) {
            await firstReadGate;
          }
        },
      });
      const listedBudget = await budgetService.listFonts({ preferredFamily: "JetBrains Mono" });
      const fontA = listedBudget.find((f) => f.kind === "primary")!;
      const fontB = listedBudget.find((f) => f.kind === "symbol")!;

      const readA = budgetService.readFontById(fontA.id, fontA.revision);
      const readB = budgetService.readFontById(fontB.id, fontB.revision);
      await flushMicrotasks();

      expect(budgetOrder).toEqual([fontA.id]);
      expect(budgetService.activeInFlightReadBytes).toBe(fontA.bytes);
      expect(budgetService.queuedReadCount).toBe(1);

      releaseFirstRead();
      const [bytesA, bytesB] = await Promise.all([readA, readB]);
      expect(budgetOrder).toEqual([fontA.id, fontB.id]);
      expect(budgetService.activeInFlightReadBytes).toBe(0);
      expect(budgetService.queuedReadCount).toBe(0);
      expect(Array.from(bytesA)).toEqual(Array.from(fontAPayload));
      expect(Array.from(bytesB)).toEqual(Array.from(fontBPayload));

      // Now verify dispose() rejects a queued read immediately
      let releaseHold!: () => void;
      const holdGate = new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
      const disposeBudgetService = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir,
        scanCacheTtlMs: 0,
        maxInFlightReadBytes: 50,
        onBeforeFileRead: async () => {
          await holdGate;
        },
      });
      const dispListed = await disposeBudgetService.listFonts({ preferredFamily: "JetBrains Mono" });
      const dispA = dispListed.find((f) => f.kind === "primary")!;
      const dispB = dispListed.find((f) => f.kind === "symbol")!;

      const heldRead = disposeBudgetService
        .readFontById(dispA.id, dispA.revision)
        .then(
          () => ({ rejected: false as const, message: "" }),
          (err: Error) => ({ rejected: true as const, message: err.message }),
        );
      const queuedRead = disposeBudgetService
        .readFontById(dispB.id, dispB.revision)
        .then(
          () => ({ rejected: false as const, message: "" }),
          (err: Error) => ({ rejected: true as const, message: err.message }),
        );
      await flushMicrotasks();
      expect(disposeBudgetService.queuedReadCount).toBe(1);

      const disposeP = disposeBudgetService.dispose();
      const queuedOutcome = await queuedRead;
      expect(queuedOutcome.rejected).toBe(true);
      expect(queuedOutcome.message).toMatch(/disposed/i);
      releaseHold();
      const heldOutcome = await heldRead;
      expect(heldOutcome.rejected).toBe(true);
      expect(heldOutcome.message).toMatch(/disposed/i);
      await disposeP;
      expect(disposeBudgetService.isDisposed).toBe(true);
      await expect(disposeBudgetService.readFontById(dispA.id)).rejects.toThrow(/disposed/i);
      await expect(disposeBudgetService.discoverFonts()).rejects.toThrow(/disposed/i);

      // 4. R5-M5: dispose() sends SIGTERM/SIGKILL to active Python helper child processes and awaits exit!
      const slowHelperPath = path.join(tmpRoot, "slow-python-helper.sh");
      await fs.writeFile(slowHelperPath, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
      await fs.chmod(slowHelperPath, 0o755);

      const helperService = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir,
        scanCacheTtlMs: 0,
        usePosixDirFdHelper: true,
        pythonBinary: slowHelperPath,
      });

      const scanOutcomePromise = helperService.discoverFonts().then(
        () => ({ rejected: false as const, message: "" }),
        (err: Error) => ({ rejected: true as const, message: err.message }),
      );
      // Give child process a brief tick to spawn and register in activeHelpers
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(helperService.activeHelperCount).toBe(1);

      await helperService.dispose(2000);
      expect(helperService.activeHelperCount).toBe(0);
      const scanOutcome = await scanOutcomePromise;
      expect(scanOutcome.rejected).toBe(true);
      expect(scanOutcome.message).toMatch(/disposed/i);
    },
    15000,
  );

  it.skipIf(process.platform === "win32")(
    "coalesces concurrent custom-font inspections and enforces shared helper concurrency limit across scan, inspect, and read (R6-M4)",
    async () => {
      expect(MAX_CONCURRENT_FONT_HELPERS).toBe(2);

      const fontAPayload = makeFakeFontBytes("ttf", "r6-m4-primary-font-payload");
      const fontBPayload = makeFakeFontBytes("otf", "r6-m4-symbol-font-payload");
      const customPayload = makeFakeFontBytes("ttf", "r6-m4-custom-font-payload");
      await fs.writeFile(path.join(fontsDir, "JetBrainsMono-Regular.ttf"), fontAPayload);
      await fs.writeFile(path.join(fontsDir, "SymbolsNerdFont-Regular.otf"), fontBPayload);
      const customPath = path.join(outsideDir, "MyCustomMono.ttf");
      await fs.writeFile(customPath, customPayload);

      const waitForCondition = async (
        predicate: () => boolean,
        timeoutMs = 5000,
      ): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (!predicate()) {
          if (Date.now() > deadline) {
            throw new Error("Timed out waiting for helper concurrency condition");
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      };

      // 1. Concurrent listFonts() calls with the same customFontPath coalesce onto ONE inspection!
      let releaseCustomInspect!: () => void;
      const customInspectGate = new Promise<void>((resolve) => {
        releaseCustomInspect = resolve;
      });
      const customInspectPaths: string[] = [];
      const coalesceCustomService = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir,
        scanCacheTtlMs: 60_000,
        usePosixDirFdHelper: true,
        onBeforeCustomInspect: async (normalizedPath) => {
          customInspectPaths.push(normalizedPath);
          await customInspectGate;
        },
      });

      await coalesceCustomService.discoverFonts();

      const c1 = coalesceCustomService.listFonts({ customFontPath: customPath });
      const c2 = coalesceCustomService.listFonts({ customFontPath: customPath });
      const c3 = coalesceCustomService.listFonts({ customFontPath: customPath });
      await waitForCondition(() => customInspectPaths.length === 1);
      await flushMicrotasks();

      expect(customInspectPaths).toHaveLength(1);
      releaseCustomInspect();

      const [list1, list2, list3] = await Promise.all([c1, c2, c3]);
      expect(coalesceCustomService.completedCustomInspectionCount).toBe(1);
      expect(list1.find((f) => f.kind === "primary")?.name).toBe("MyCustomMono");
      expect(list2.find((f) => f.kind === "primary")?.name).toBe("MyCustomMono");
      expect(list3.find((f) => f.kind === "primary")?.name).toBe("MyCustomMono");
      await coalesceCustomService.dispose();

      // 2. Shared maxConcurrentHelpers semaphore bounds simultaneous helper spawns across scan, inspect, and read!
      const gateState = { enabled: false, peakActive: 0 };
      const startedKinds: FontHelperOperationKind[] = [];
      const pendingReleases: Array<() => void> = [];

      const helperLimitService = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir,
        scanCacheTtlMs: 60_000,
        usePosixDirFdHelper: true,
        maxConcurrentHelpers: 2,
        onBeforeHelperSpawn: async (kind) => {
          if (!gateState.enabled) return;
          startedKinds.push(kind);
          gateState.peakActive = Math.max(
            gateState.peakActive,
            helperLimitService.activeHelperSlotCount,
          );
          await new Promise<void>((resolve) => {
            pendingReleases.push(resolve);
          });
        },
      });

      const warmupListed = await helperLimitService.listFonts({
        preferredFamily: "JetBrains Mono",
      });
      const fontA = warmupListed.find((f) => f.kind === "primary")!;
      const fontB = warmupListed.find((f) => f.kind === "symbol")!;
      expect(fontA).toBeDefined();
      expect(fontB).toBeDefined();

      gateState.enabled = true;

      // Occupy both helper slots with a "read" and a custom-font "inspect"
      const opReadA = helperLimitService.readFontById(fontA.id, fontA.revision);
      const opInspect = helperLimitService.validateCustomFontPath(customPath);
      await waitForCondition(() => pendingReleases.length === 2);

      expect(startedKinds).toEqual(["read", "inspect"]);
      expect(helperLimitService.activeHelperSlotCount).toBe(2);
      expect(helperLimitService.queuedHelperSlotCount).toBe(0);

      // Now queue a directory "scan" AND a second "read" — BOTH must wait on the shared 2-slot semaphore!
      helperLimitService.invalidateCache();
      const opScan = helperLimitService.discoverFonts();
      const opReadB = helperLimitService.readFontById(fontB.id, fontB.revision);
      await flushMicrotasks(16);

      expect(startedKinds).toEqual(["read", "inspect"]);
      expect(helperLimitService.activeHelperSlotCount).toBe(2);
      expect(helperLimitService.queuedHelperSlotCount).toBe(2);
      expect(gateState.peakActive).toBe(2);

      // Release slot 1 -> once real Python read finishes, exactly 1 queued helper starts
      pendingReleases[0]();
      await waitForCondition(() => pendingReleases.length === 3);
      expect(helperLimitService.activeHelperSlotCount).toBe(2);
      expect(helperLimitService.queuedHelperSlotCount).toBe(1);
      expect(gateState.peakActive).toBe(2);

      // Release slot 2 -> final queued helper starts
      pendingReleases[1]();
      await waitForCondition(() => pendingReleases.length === 4);
      expect(gateState.peakActive).toBe(2);

      // Release remaining 2 helpers and verify all 4 complete cleanly
      pendingReleases[2]();
      pendingReleases[3]();

      const [bytesA, inspectedFile, scannedFiles, bytesB] = await Promise.all([
        opReadA,
        opInspect,
        opScan,
        opReadB,
      ]);

      expect(startedKinds).toHaveLength(4);
      expect(new Set(startedKinds)).toEqual(new Set(["read", "inspect", "scan"]));
      expect(gateState.peakActive).toBe(2);
      expect(helperLimitService.activeHelperSlotCount).toBe(0);
      expect(helperLimitService.queuedHelperSlotCount).toBe(0);
      expect(Array.from(bytesA)).toEqual(Array.from(fontAPayload));
      expect(Array.from(bytesB)).toEqual(Array.from(fontBPayload));
      expect(inspectedFile?.name).toBe("MyCustomMono");
      expect(scannedFiles.length).toBe(2);

      await helperLimitService.dispose();
    },
    15000,
  );

  it.skipIf(process.platform === "win32")(
    "reaps surviving SIGTERM-ignoring descendants on normal leader exit before releasing the helper slot (R6-L1 / R8-M5)",
    async () => {
      const customPath = path.join(outsideDir, "R8M5NormalExit.ttf");
      await fs.writeFile(customPath, makeFakeFontBytes("ttf", "r8-m5-normal-exit"));

      const pidFile = path.join(tmpRoot, "grandchild.pid");
      const launcherPath = path.join(tmpRoot, "orphan-grandchild-helper.sh");
      const escapedPidFile = pidFile.replace(/'/g, "'\\''");
      const escapedTmpPidFile = `${pidFile}.tmp`.replace(/'/g, "'\\''");
      const launcherScript = [
        "#!/bin/sh",
        `if [ ! -f '${escapedPidFile}' ]; then`,
        "  trap '' TERM",
        "  sleep 30 </dev/null >/dev/null 2>&1 &",
        `  printf '%s\\n' "$!" > '${escapedTmpPidFile}'`,
        `  mv '${escapedTmpPidFile}' '${escapedPidFile}'`,
        '  printf \'{"scannedEntries":0,"files":[]}\'',
        "  exit 0",
        "fi",
        'printf \'{"ok":false}\'',
        "exit 0",
        "",
      ].join("\n");
      await fs.writeFile(launcherPath, launcherScript, { mode: 0o755 });
      await fs.chmod(launcherPath, 0o755);

      const waitForCondition = async (
        predicate: () => Promise<boolean> | boolean,
        timeoutMs = 5000,
      ): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (!(await predicate())) {
          if (Date.now() > deadline) {
            throw new Error("Timed out waiting for R8-M5 normal-exit condition");
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      };

      const obs = {
        grandchildPid: -1,
        helper2Started: false,
        grandchildCodeAtH2Start: null as string | null,
      };

      const service = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir,
        scanCacheTtlMs: 0,
        usePosixDirFdHelper: true,
        pythonBinary: launcherPath,
        maxConcurrentHelpers: 1,
        helperCleanupGraceMs: 250,
        helperCleanupTimeoutMs: 1500,
        onBeforeHelperSpawn: (kind) => {
          if (kind === "inspect") {
            obs.helper2Started = true;
            if (obs.grandchildPid > 0) {
              try {
                process.kill(obs.grandchildPid, 0);
                obs.grandchildCodeAtH2Start = null;
              } catch (err) {
                obs.grandchildCodeAtH2Start = (err as NodeJS.ErrnoException).code ?? "UNKNOWN";
              }
            }
          }
        },
      });

      try {
        // Leader prints valid JSON and exits 0 immediately while leaving a SIGTERM-ignoring grandchild!
        const scanPromise = service.discoverFonts();

        await waitForCondition(async () => {
          try {
            const rawPid = (await fs.readFile(pidFile, "utf8")).trim();
            const parsed = Number.parseInt(rawPid, 10);
            if (Number.isInteger(parsed) && parsed > 0) {
              obs.grandchildPid = parsed;
              return true;
            }
            return false;
          } catch {
            return false;
          }
        });

        // Queue Helper 2 while Helper 1's slot is still held reaping the surviving grandchild!
        const inspectPromise = service.validateCustomFontPath(customPath);
        const [discovered, inspectRes] = await Promise.all([scanPromise, inspectPromise]);

        expect(discovered).toEqual([]);
        expect(inspectRes).toBeNull();
        expect(obs.helper2Started).toBe(true);
        // R8-M5: Grandchild MUST be confirmed dead (ESRCH post-SIGKILL) BEFORE Helper 2 acquired the slot!
        expect(obs.grandchildCodeAtH2Start).toBe("ESRCH");
        expect(service.activeHelperCount).toBe(0);
        expect(service.activeHelperGroupCount).toBe(0);
        expect(service.activeHelperSlotCount).toBe(0);

        let errCode: string | undefined;
        try {
          process.kill(obs.grandchildPid, 0);
        } catch (err) {
          errCode = (err as NodeJS.ErrnoException).code;
        }
        expect(errCode).toBe("ESRCH");
      } finally {
        if (obs.grandchildPid > 0) {
          try {
            process.kill(obs.grandchildPid, "SIGKILL");
          } catch {
            // Already reaped
          }
        }
        await service.dispose(1000);
      }
    },
    15000,
  );

  it.skipIf(process.platform === "win32")(
    "holds helper semaphore slot until timed-out SIGTERM-ignoring process group reaches ESRCH and permanently reduces capacity if cleanup fails (R7-M4)",
    async () => {
      const customPath = path.join(outsideDir, "R7M4Custom.ttf");
      await fs.writeFile(customPath, makeFakeFontBytes("ttf", "r7-m4-custom-font"));

      const waitForCondition = async (
        predicate: () => Promise<boolean> | boolean,
        timeoutMs = 5000,
      ): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (!(await predicate())) {
          if (Date.now() > deadline) {
            throw new Error("Timed out waiting for R7-M4 condition");
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      };

      const probePidCode = (pid: number): string | null => {
        try {
          process.kill(pid, 0);
          return null;
        } catch (err) {
          return (err as NodeJS.ErrnoException).code ?? "UNKNOWN";
        }
      };

      // Part A: With maxConcurrentHelpers=1, queue Helper 2 behind a timed-out Helper 1 whose
      // leader + grandchild BOTH ignore SIGTERM. Helper 2 MUST NOT acquire the slot until
      // Helper 1's entire process group is confirmed dead (ESRCH after SIGKILL)!
      const pidFile = path.join(tmpRoot, "r7-m4-group.pid");
      const launcherPath = path.join(tmpRoot, "r7-m4-helper.sh");
      const escapedPidFile = pidFile.replace(/'/g, "'\\''");
      const escapedTmpPidFile = `${pidFile}.tmp`.replace(/'/g, "'\\''");
      const launcherScript = [
        "#!/bin/sh",
        `if [ ! -f '${escapedPidFile}' ]; then`,
        "  trap '' TERM",
        "  sleep 30 </dev/null >/dev/null 2>&1 &",
        `  printf '%s %s\\n' "$$" "$!" > '${escapedTmpPidFile}'`,
        `  mv '${escapedTmpPidFile}' '${escapedPidFile}'`,
        "  wait",
        "  exit 0",
        "fi",
        'printf \'{"ok":false}\'',
        "exit 0",
        "",
      ].join("\n");
      await fs.writeFile(launcherPath, launcherScript, { mode: 0o755 });
      await fs.chmod(launcherPath, 0o755);

      const obs = {
        helper1SpawnedAt: 0,
        helper2StartedAt: 0,
        helper2Started: false,
        leaderPid: -1,
        grandchildPid: -1,
        leaderCodeAtH2Start: null as string | null,
        grandchildCodeAtH2Start: null as string | null,
        groupCodeAtH2Start: null as string | null,
        activeGroupsAtH2Start: -1,
      };

      const service = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir,
        scanCacheTtlMs: 0,
        usePosixDirFdHelper: true,
        pythonBinary: launcherPath,
        maxConcurrentHelpers: 1,
        helperTimeoutMs: 200,
        helperCleanupGraceMs: 250,
        helperCleanupTimeoutMs: 1500,
        onBeforeHelperSpawn: (kind) => {
          if (kind === "scan") {
            obs.helper1SpawnedAt = Date.now();
          } else if (kind === "inspect") {
            obs.helper2Started = true;
            obs.helper2StartedAt = Date.now();
            obs.activeGroupsAtH2Start = service.activeHelperGroupCount;
            if (obs.leaderPid > 0) {
              obs.leaderCodeAtH2Start = probePidCode(obs.leaderPid);
              obs.groupCodeAtH2Start = probePidCode(-obs.leaderPid);
            }
            if (obs.grandchildPid > 0) {
              obs.grandchildCodeAtH2Start = probePidCode(obs.grandchildPid);
            }
          }
        },
      });

      try {
        const scanPromise = service.discoverFonts();

        await waitForCondition(async () => {
          try {
            const raw = (await fs.readFile(pidFile, "utf8")).trim();
            const parts = raw.split(/\s+/);
            if (parts.length === 2) {
              obs.leaderPid = Number.parseInt(parts[0], 10);
              obs.grandchildPid = Number.parseInt(parts[1], 10);
              return obs.leaderPid > 0 && obs.grandchildPid > 0;
            }
            return false;
          } catch {
            return false;
          }
        });

        expect(probePidCode(obs.leaderPid)).toBeNull();
        expect(probePidCode(obs.grandchildPid)).toBeNull();
        expect(service.activeHelperSlotCount).toBe(1);

        // Queue Helper 2 while Helper 1 is still running
        const inspectPromise = service.validateCustomFontPath(customPath);
        await waitForCondition(() => service.queuedHelperSlotCount === 1);
        expect(obs.helper2Started).toBe(false);

        const [scanRes, inspectRes] = await Promise.all([scanPromise, inspectPromise]);
        expect(scanRes).toEqual([]);
        expect(inspectRes).toBeNull();

        // Helper 2 MUST have started ONLY AFTER Helper 1's entire process group hit ESRCH (post-SIGKILL)!
        expect(obs.helper2Started).toBe(true);
        expect(obs.leaderCodeAtH2Start).toBe("ESRCH");
        expect(obs.grandchildCodeAtH2Start).toBe("ESRCH");
        expect(obs.groupCodeAtH2Start).toBe("ESRCH");
        expect(obs.activeGroupsAtH2Start).toBe(0);
        expect(obs.helper2StartedAt - obs.helper1SpawnedAt).toBeGreaterThanOrEqual(380);
        expect(service.activeHelperSlotCount).toBe(0);
        expect(service.stuckHelperSlotCount).toBe(0);
        expect(service.activeHelperGroupCount).toBe(0);
      } finally {
        for (const pid of [obs.leaderPid, obs.grandchildPid]) {
          if (pid > 0) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // Already dead
            }
          }
        }
        await service.dispose(1000);
      }

      // Part B: When inline cleanup deadline expires (terminated === false), pgid & slot are
      // quarantined (rejecting queued/new work while stuck), AND the bounded quarantine watcher
      // kills & reclaims the slot automatically once ESRCH confirms the group is dead (R7-M4 / R8-M5)!
      const stuckMarkerFile = path.join(tmpRoot, "r8-m5-stuck-ran.flag");
      const escapedStuckMarker = stuckMarkerFile.replace(/'/g, "'\\''");
      const stuckHelperPath = path.join(tmpRoot, "r7-m4-stuck.sh");
      await fs.writeFile(
        stuckHelperPath,
        [
          "#!/bin/sh",
          `if [ ! -f '${escapedStuckMarker}' ]; then`,
          `  printf '1' > '${escapedStuckMarker}'`,
          "  trap '' TERM",
          "  sleep 30",
          "  exit 0",
          "fi",
          'printf \'{"scannedEntries":0,"files":[]}\'',
          "exit 0",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      await fs.chmod(stuckHelperPath, 0o755);

      const stuckSpawnKinds: FontHelperOperationKind[] = [];
      const quarantineObs = { pgid: -1 };
      const stuckService = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir,
        scanCacheTtlMs: 0,
        usePosixDirFdHelper: true,
        pythonBinary: stuckHelperPath,
        maxConcurrentHelpers: 1,
        helperTimeoutMs: 250,
        quarantinePollIntervalMs: 80,
        onBeforeHelperSpawn: (kind) => {
          stuckSpawnKinds.push(kind);
        },
        terminateHelperGroupOverride: async (pgid) => {
          quarantineObs.pgid = pgid;
          // Leave the real SIGTERM-ignoring process group alive past the inline cleanup
          // deadline so the R8-M5 quarantine watcher genuinely SIGKILLs and reclaims it!
          await new Promise((resolve) => setTimeout(resolve, 20));
          return false;
        },
      });

      try {
        const op1 = stuckService.discoverFonts().then(
          () => ({ rejected: false as const, message: "" }),
          (err: Error) => ({ rejected: true as const, message: err.message }),
        );
        await waitForCondition(() => stuckService.activeHelperCount === 1);

        const op2 = stuckService.validateCustomFontPath(customPath).then(
          () => ({ rejected: false as const, message: "" }),
          (err: Error) => ({ rejected: true as const, message: err.message }),
        );
        await waitForCondition(() => stuckService.queuedHelperSlotCount === 1);

        const [out1, out2] = await Promise.all([op1, op2]);
        expect(out1.rejected).toBe(true);
        expect(out1.message).toMatch(/timed out/i);
        expect(out2.rejected).toBe(true);
        expect(out2.message).toMatch(/helper slots are exhausted/i);
        expect(stuckSpawnKinds).toEqual(["scan"]);
        expect(stuckService.stuckHelperSlotCount).toBe(1);
        expect(stuckService.quarantinedHelperGroupCount).toBe(1);
        expect(stuckService.hasActiveQuarantineWatcher).toBe(true);
        expect(stuckService.activeHelperSlotCount).toBe(1);
        expect(stuckService.queuedHelperSlotCount).toBe(0);

        // Immediately while still quarantined, new work rejects cleanly
        await expect(stuckService.discoverFonts()).rejects.toThrow(/helper slots are exhausted/i);
        expect(stuckSpawnKinds).toEqual(["scan"]);

        // R8-M5: Bounded quarantine watcher sends SIGKILL to -pgid, detects ESRCH, reclaims
        // the slot, and stops its interval automatically!
        await waitForCondition(
          () =>
            stuckService.quarantinedHelperGroupCount === 0 &&
            stuckService.stuckHelperSlotCount === 0 &&
            stuckService.activeHelperSlotCount === 0 &&
            !stuckService.hasActiveQuarantineWatcher,
          3000,
        );

        expect(quarantineObs.pgid).toBeGreaterThan(0);
        expect(probePidCode(-quarantineObs.pgid)).toBe("ESRCH");

        // Capacity is restored: subsequent helper work now runs cleanly!
        expect(await stuckService.discoverFonts()).toEqual([]);
        expect(stuckSpawnKinds).toEqual(["scan", "scan"]);
        expect(stuckService.activeHelperSlotCount).toBe(0);
        expect(stuckService.hasActiveQuarantineWatcher).toBe(false);
      } finally {
        if (quarantineObs.pgid > 0) {
          try {
            process.kill(-quarantineObs.pgid, "SIGKILL");
          } catch {
            // Already dead
          }
        }
        await stuckService.dispose(1000);
      }
    },
    15000,
  );

  it("detects Nerd Font/Powerline tokens without false positives, prefers Nerd-patched primary, and serves dual Symbols Nerd Font + system symbol fallback", async () => {
    // 1. Token-boundary Nerd/Powerline detection (zero false positives on Conf/Info/CONFERENCE)
    expect(isNerdPatchedFontName("JetBrainsMonoNerdFont-Regular.ttf")).toBe(true);
    expect(isNerdPatchedFontName("MesloLGS NF.ttf")).toBe(true);
    expect(isNerdPatchedFontName("FiraCodeNFM-Regular.ttf")).toBe(true);
    expect(isNerdPatchedFontName("CascadiaCodeNFP-Regular.otf")).toBe(true);
    expect(isNerdPatchedFontName("DejaVu Sans Mono for Powerline.ttf")).toBe(true);
    expect(isNerdPatchedFontName("Conf-Regular.ttf")).toBe(false);
    expect(isNerdPatchedFontName("InfoSans-Regular.ttf")).toBe(false);
    expect(isNerdPatchedFontName("CONFERENCE-Regular.ttf")).toBe(false);
    expect(isNerdPatchedFontName("JetBrainsMono-Regular.ttf")).toBe(false);

    expect(
      isDedicatedNerdSymbolsFont({
        name: "SymbolsNerdFont-Regular",
        normalizedName: normalizeFontToken("SymbolsNerdFont-Regular"),
      }),
    ).toBe(true);
    expect(
      isDedicatedNerdSymbolsFont({
        name: "AppleSymbols",
        normalizedName: normalizeFontToken("AppleSymbols"),
      }),
    ).toBe(false);

    // 2. Brotli bundled payload verification (magic + length + SHA-256)
    const rawBundled = makeFakeFontBytes("ttf", "bundled-symbols-nerd-font-v3.4.0-payload");
    const bundledSha256 = crypto.createHash("sha256").update(rawBundled).digest("hex");
    const bundledBrotliBase64 = zlib.brotliCompressSync(rawBundled).toString("base64");
    const decoded = decodeVerifiedBundledFontPayload({
      brotliBase64: bundledBrotliBase64,
      expectedBytes: rawBundled.byteLength,
      expectedSha256: bundledSha256,
    });
    expect(decoded).not.toBeNull();
    expect(Array.from(decoded!)).toEqual(Array.from(rawBundled));
    expect(
      decodeVerifiedBundledFontPayload({
        brotliBase64: bundledBrotliBase64,
        expectedBytes: rawBundled.byteLength + 1,
        expectedSha256: bundledSha256,
      }),
    ).toBeNull();
    expect(
      decodeVerifiedBundledFontPayload({
        brotliBase64: bundledBrotliBase64,
        expectedBytes: rawBundled.byteLength,
        expectedSha256: "0".repeat(64),
      }),
    ).toBeNull();
    const badMagic = Buffer.from("not-a-valid-sfnt-header-payload");
    expect(
      decodeVerifiedBundledFontPayload({
        brotliBase64: zlib.brotliCompressSync(badMagic).toString("base64"),
        expectedBytes: badMagic.byteLength,
        expectedSha256: crypto.createHash("sha256").update(badMagic).digest("hex"),
      }),
    ).toBeNull();

    // 3. Primary Nerd-patched Regular bonus (+60) & dual symbol fallback with bundled Symbols Nerd Font
    await fs.writeFile(path.join(fontsDir, "JetBrainsMono-Regular.ttf"), makeFakeFontBytes("ttf", "jb-plain"));
    await fs.writeFile(
      path.join(fontsDir, "JetBrainsMonoNerdFont-Regular.ttf"),
      makeFakeFontBytes("ttf", "jb-nerd-reg"),
    );
    await fs.writeFile(
      path.join(fontsDir, "JetBrainsMonoNerdFont-Bold.ttf"),
      makeFakeFontBytes("ttf", "jb-nerd-bold"),
    );
    await fs.writeFile(path.join(fontsDir, "AppleSymbols.ttf"), makeFakeFontBytes("ttf", "apple-sym"));

    const bundledRevision = bundledSha256.slice(0, 16);
    const bundledService = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir,
      scanCacheTtlMs: 0,
      bundledNerdSymbols: {
        available: true,
        id: BUNDLED_NERD_SYMBOLS_FONT_ID,
        name: BUNDLED_NERD_SYMBOLS_FONT_NAME,
        bytes: rawBundled.byteLength,
        revision: bundledRevision,
        load: () => rawBundled.slice(),
      },
      bundledEmoji: {
        available: false,
        id: BUNDLED_EMOJI_FONT_ID,
        name: BUNDLED_EMOJI_FONT_NAME,
        bytes: 0,
        revision: "0000000000000000",
        load: () => null,
      },
      bundledSymbols2: {
        available: false,
        id: BUNDLED_SYMBOLS2_FONT_ID,
        name: BUNDLED_SYMBOLS2_FONT_NAME,
        bytes: 0,
        revision: "0000000000000000",
        load: () => null,
      },
    });

    const bundledList = await bundledService.listFonts({ preferredFamily: "JetBrains Mono" });
    expect(bundledList[0].kind).toBe("primary");
    expect(bundledList[0].name).toBe("JetBrainsMonoNerdFont-Regular");

    const bundledSymbols = bundledList.filter((f) => f.kind === "symbol");
    expect(bundledSymbols.map((f) => ({ id: f.id, name: f.name }))).toEqual([
      { id: BUNDLED_NERD_SYMBOLS_FONT_ID, name: "Symbols Nerd Font" },
      { id: bundledSymbols[1].id, name: "AppleSymbols" },
    ]);

    const readBundledA = await bundledService.readFontById(
      BUNDLED_NERD_SYMBOLS_FONT_ID,
      bundledRevision,
    );
    const readBundledB = await bundledService.readFontById(
      BUNDLED_NERD_SYMBOLS_FONT_ID,
      bundledRevision,
    );
    expect(Array.from(readBundledA)).toEqual(Array.from(rawBundled));
    readBundledA[0] = 0xff;
    expect(readBundledB[0]).toBe(rawBundled[0]);
    await expect(
      bundledService.readFontById(BUNDLED_NERD_SYMBOLS_FONT_ID, "0000000000000000"),
    ).rejects.toThrow(/revision mismatch/i);

    // 4. When host HAS SymbolsNerdFont-Regular.ttf, host overrides bundled (still labeled "Symbols Nerd Font")
    //    AND AppleSymbols stays registered as the 2nd symbol fallback!
    const hostNerdPayload = makeFakeFontBytes("ttf", "host-symbols-nerd-font-regular");
    await fs.writeFile(path.join(fontsDir, "SymbolsNerdFont-Regular.ttf"), hostNerdPayload);
    await fs.writeFile(
      path.join(fontsDir, "SymbolsNerdFontMono-Regular.ttf"),
      makeFakeFontBytes("ttf", "host-symbols-nerd-mono"),
    );

    const hostList = await bundledService.listFonts({ preferredFamily: "JetBrains Mono" });
    const hostSymbols = hostList.filter((f) => f.kind === "symbol");
    expect(hostSymbols).toHaveLength(2);
    expect(hostSymbols[0].id).not.toBe(BUNDLED_NERD_SYMBOLS_FONT_ID);
    expect(hostSymbols[0].name).toBe("Symbols Nerd Font");
    expect(hostSymbols[1].name).toBe("AppleSymbols");

    const readHostNerd = await bundledService.readFontById(hostSymbols[0].id, hostSymbols[0].revision);
    expect(Array.from(readHostNerd)).toEqual(Array.from(hostNerdPayload));
    await bundledService.dispose();
  });

  it("discovers and serves bundled Noto Color Emoji & Noto Sans Symbols 2 in optimal priority order with budget, slice isolation, and host overrides (Bug #231)", async () => {
    // Pre-sync / post-sync contract for module loaders
    const moduleEmoji = loadBundledEmojiFont();
    if (BUNDLED_EMOJI_FONT_AVAILABLE) {
      expect(moduleEmoji).toBeInstanceOf(Uint8Array);
      expect(hasValidFontMagicHeader(moduleEmoji!)).toBe(true);
    } else {
      expect(moduleEmoji).toBeNull();
    }
    const moduleSymbols2 = loadBundledSymbols2Font();
    if (BUNDLED_SYMBOLS2_FONT_AVAILABLE) {
      expect(moduleSymbols2).toBeInstanceOf(Uint8Array);
      expect(hasValidFontMagicHeader(moduleSymbols2!)).toBe(true);
    } else {
      expect(moduleSymbols2).toBeNull();
    }

    await fs.writeFile(
      path.join(fontsDir, "JetBrainsMono-Regular.ttf"),
      makeFakeFontBytes("ttf", "jb-regular"),
    );
    await fs.writeFile(
      path.join(fontsDir, "AppleSymbols.ttf"),
      makeFakeFontBytes("ttf", "apple-symbols"),
    );
    await fs.writeFile(
      path.join(fontsDir, "NotoSansCJKsc-Regular.otf"),
      makeFakeFontBytes("otf", "cjk-regular"),
    );

    const nerdBytes = new Uint8Array(makeFakeFontBytes("ttf", "bundled-nerd-payload"));
    const emojiBytes = new Uint8Array(makeFakeFontBytes("ttf", "bundled-emoji-payload-123456"));
    const symbols2Bytes = new Uint8Array(makeFakeFontBytes("ttf", "bundled-symbols2-payload"));
    const nerdRev = crypto.createHash("sha256").update(nerdBytes).digest("hex").slice(0, 16);
    const emojiRev = crypto.createHash("sha256").update(emojiBytes).digest("hex").slice(0, 16);
    const symbols2Rev = crypto
      .createHash("sha256")
      .update(symbols2Bytes)
      .digest("hex")
      .slice(0, 16);

    const beforeReadIds: string[] = [];
    let releaseReadGate!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseReadGate = resolve;
    });

    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir,
      scanCacheTtlMs: 0,
      maxInFlightReadBytes: emojiBytes.byteLength + 4,
      onBeforeFileRead: async (id) => {
        beforeReadIds.push(id);
        if (id === BUNDLED_EMOJI_FONT_ID && beforeReadIds.length === 1) {
          await readGate;
        }
      },
      bundledNerdSymbols: {
        available: true,
        id: BUNDLED_NERD_SYMBOLS_FONT_ID,
        name: BUNDLED_NERD_SYMBOLS_FONT_NAME,
        bytes: nerdBytes.byteLength,
        revision: nerdRev,
        load: () => nerdBytes.slice(),
      },
      bundledEmoji: {
        available: true,
        id: BUNDLED_EMOJI_FONT_ID,
        name: BUNDLED_EMOJI_FONT_NAME,
        bytes: emojiBytes.byteLength,
        revision: emojiRev,
        load: () => emojiBytes.slice(),
      },
      bundledSymbols2: {
        available: true,
        id: BUNDLED_SYMBOLS2_FONT_ID,
        name: BUNDLED_SYMBOLS2_FONT_NAME,
        bytes: symbols2Bytes.byteLength,
        revision: symbols2Rev,
        load: () => symbols2Bytes.slice(),
      },
    });

    // 1. Exact priority order: primary -> Symbols Nerd Font -> Noto Color Emoji -> AppleSymbols -> Noto Sans Symbols 2 -> cjk
    const listed = await service.listFonts({ preferredFamily: "JetBrains Mono" });
    expect(listed.map((f) => ({ kind: f.kind, name: f.name }))).toEqual([
      { kind: "primary", name: "JetBrainsMono-Regular" },
      { kind: "symbol", name: "Symbols Nerd Font" },
      { kind: "emoji", name: "Noto Color Emoji" },
      { kind: "symbol", name: "AppleSymbols" },
      { kind: "symbol", name: "Noto Sans Symbols 2" },
      { kind: "cjk", name: "NotoSansCJKsc-Regular" },
    ]);
    expect(listed[2].id).toBe(BUNDLED_EMOJI_FONT_ID);
    expect(listed[4].id).toBe(BUNDLED_SYMBOLS2_FONT_ID);

    // 2. Read budget serializes concurrent bundled reads; returns independent .slice() copies; enforces revision!
    const pendingEmoji = service.readFontById(BUNDLED_EMOJI_FONT_ID, emojiRev);
    const pendingSymbols2 = service.readFontById(BUNDLED_SYMBOLS2_FONT_ID, symbols2Rev);
    await flushMicrotasks();
    // Budget fits only 1 bundled font at a time -> symbols2 waits until emoji finishes!
    expect(beforeReadIds).toEqual([BUNDLED_EMOJI_FONT_ID]);

    releaseReadGate();
    const [readEmojiA, readSymbols2A] = await Promise.all([pendingEmoji, pendingSymbols2]);
    expect(beforeReadIds).toEqual([BUNDLED_EMOJI_FONT_ID, BUNDLED_SYMBOLS2_FONT_ID]);
    expect(Array.from(readEmojiA)).toEqual(Array.from(emojiBytes));
    expect(Array.from(readSymbols2A)).toEqual(Array.from(symbols2Bytes));

    // Mutating returned buffer does NOT corrupt subsequent reads (.slice() isolation)
    readEmojiA[0] = 0xee;
    readSymbols2A[0] = 0xdd;
    const readEmojiB = await service.readFontById(BUNDLED_EMOJI_FONT_ID, emojiRev);
    const readSymbols2B = await service.readFontById(BUNDLED_SYMBOLS2_FONT_ID, symbols2Rev);
    expect(readEmojiB[0]).toBe(emojiBytes[0]);
    expect(readSymbols2B[0]).toBe(symbols2Bytes[0]);

    await expect(
      service.readFontById(BUNDLED_EMOJI_FONT_ID, "0000000000000000"),
    ).rejects.toThrow(/revision mismatch/i);
    await expect(
      service.readFontById(BUNDLED_SYMBOLS2_FONT_ID, "0000000000000000"),
    ).rejects.toThrow(/revision mismatch/i);

    // 3. Host NotoColorEmoji.ttf & NotoSansSymbols2-Regular.ttf suppress bundled fallbacks cleanly
    await fs.writeFile(
      path.join(fontsDir, "NotoColorEmoji.ttf"),
      makeFakeFontBytes("ttf", "host-emoji-override"),
    );
    await fs.writeFile(
      path.join(fontsDir, "NotoSansSymbols2-Regular.ttf"),
      makeFakeFontBytes("ttf", "host-symbols2-override"),
    );

    const hostOverrideList = await service.listFonts({ preferredFamily: "JetBrains Mono" });
    const emojiDesc = hostOverrideList.find((f) => f.kind === "emoji");
    expect(emojiDesc).toBeDefined();
    expect(emojiDesc?.id).not.toBe(BUNDLED_EMOJI_FONT_ID);
    expect(emojiDesc?.name).toBe("NotoColorEmoji");
    expect(hostOverrideList.some((f) => f.id === BUNDLED_SYMBOLS2_FONT_ID)).toBe(false);
    const hostSymbols2Desc = hostOverrideList.find((f) => f.name === BUNDLED_SYMBOLS2_FONT_NAME);
    expect(hostSymbols2Desc).toBeDefined();
    expect(hostSymbols2Desc?.id).not.toBe(BUNDLED_SYMBOLS2_FONT_ID);

    // 3b. R2-M9: Host-only NotoSansSymbols2-Regular.ttf (winning Slot 4 without AppleSymbols)
    //     ALSO normalizes its descriptor name to "Noto Sans Symbols 2" and suppresses bundled Symbols 2!
    const soloSymbols2Dir = path.join(tmpRoot, "solo-symbols2-fonts");
    await fs.mkdir(soloSymbols2Dir, { recursive: true });
    await fs.writeFile(
      path.join(soloSymbols2Dir, "JetBrainsMono-Regular.ttf"),
      makeFakeFontBytes("ttf", "solo-primary"),
    );
    await fs.writeFile(
      path.join(soloSymbols2Dir, "NotoSansSymbols2-Regular.ttf"),
      makeFakeFontBytes("ttf", "solo-symbols2-slot4"),
    );
    const soloService = new FontDiscoveryService({
      fontDirs: [soloSymbols2Dir],
      homeDir,
    });
    try {
      const soloList = await soloService.listFonts({ preferredFamily: "JetBrains Mono" });
      expect(soloList.some((f) => f.id === BUNDLED_SYMBOLS2_FONT_ID)).toBe(false);
      const slot4Symbols2 = soloList.find((f) => f.name === BUNDLED_SYMBOLS2_FONT_NAME);
      expect(slot4Symbols2).toBeDefined();
      expect(slot4Symbols2?.kind).toBe("symbol");
      expect(slot4Symbols2?.id).not.toBe(BUNDLED_SYMBOLS2_FONT_ID);
    } finally {
      await soloService.dispose();
    }

    // 4. Post-dispose reads reject cleanly
    await service.dispose();
    await expect(service.readFontById(BUNDLED_EMOJI_FONT_ID, emojiRev)).rejects.toThrow(
      /disposed/i,
    );
    await expect(service.readFontById(BUNDLED_SYMBOLS2_FONT_ID, symbols2Rev)).rejects.toThrow(
      /disposed/i,
    );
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

  it("accounts for real node-pty _writeStream._writeQueue bytes defensively (R2-H5)", () => {
    expect(getNodePtyQueuedWriteBytes(null)).toBe(0);
    expect(getNodePtyQueuedWriteBytes({})).toBe(0);

    // Exact node-pty UnixTerminal CustomWriteStream._writeQueue layout
    expect(
      getNodePtyQueuedWriteBytes({
        _writeStream: {
          _writeQueue: [
            { buffer: Buffer.alloc(1000), offset: 250 },
            { buffer: new Uint8Array(500), offset: 0 },
            { buffer: Buffer.alloc(100), offset: 100 },
          ],
        },
      }),
    ).toBe(1250);

    // Fallback to _socket.writableLength when _writeQueue is absent
    expect(
      getNodePtyQueuedWriteBytes({
        _socket: { writableLength: 4096 },
      }),
    ).toBe(4096);
  });

  it("sanitizes & canonicalizes tmux names (./: -> _), verifies session-local show-options -qv, matches -10+ suffixes, attaches strictly by $N ID, and creates without -A (R2-H1, R4-M7, R5-M6, R5-M7)", async () => {
    // R5-M7: `.` and `:` canonicalize to `_` matching tmux session.c
    expect(canonicalizeTmuxSessionName("team.dev:1")).toBe("team_dev_1");
    expect(sanitizeTmuxSessionName("paseo-main_1.0")).toBe("paseo-main_1_0");
    expect(sanitizeTmuxSessionName("team.dev:main")).toBe("team_dev_main");
    expect(sanitizeTmuxSessionName("foo; rm -rf /")).toBeNull();
    expect(sanitizeTmuxSessionName("valid\n")).toBeNull();

    // R5-M7: Unified suffix formatting & parsing covers -2..-9, -10..-19, -100+ and rejects -0/-1/-02
    expect(formatSuffixedTmuxName("team.dev-ws", 2)).toBe("team_dev-ws-2");
    expect(formatSuffixedTmuxName("team.dev-ws", 10)).toBe("team_dev-ws-10");
    expect(parseSuffixedTmuxNameIndex("team_dev-ws-2", "team.dev-ws")).toBe(2);
    expect(parseSuffixedTmuxNameIndex("team_dev-ws-10", "team.dev-ws")).toBe(10);
    expect(parseSuffixedTmuxNameIndex("team_dev-ws-19", "team.dev-ws")).toBe(19);
    expect(parseSuffixedTmuxNameIndex("team_dev-ws-100", "team.dev-ws")).toBe(100);
    expect(matchesSuffixedTmuxName("team_dev-ws-10", "team.dev-ws")).toBe(true);
    expect(parseSuffixedTmuxNameIndex("team_dev-ws-1", "team.dev-ws")).toBeNull();
    expect(parseSuffixedTmuxNameIndex("team_dev-ws-0", "team.dev-ws")).toBeNull();
    expect(parseSuffixedTmuxNameIndex("team_dev-ws-02", "team.dev-ws")).toBeNull();

    expect(sanitizeTmuxAttachTarget("$0")).toBe("$0");
    expect(sanitizeTmuxAttachTarget("$42")).toBe("$42");
    expect(sanitizeTmuxAttachTarget("work-1_main")).toBe("work-1_main");
    expect(sanitizeTmuxAttachTarget("$abc")).toBeNull();
    expect(sanitizeTmuxAttachTarget("foo; rm -rf /")).toBeNull();
    expect(sanitizeTmuxAttachTarget("$0\n")).toBeNull();

    // Collision-resistant hashed auto-attach names (canonicalized with zero `.` or `:`)
    const hashedA = buildAutoTmuxSessionName("paseo", "workspace/alpha");
    const hashedB = buildAutoTmuxSessionName("paseo", "workspace:alpha");
    expect(hashedA).not.toBe(hashedB);
    expect(hashedB).not.toContain(":");
    const dottedHashed = buildAutoTmuxSessionName("team.dev", "app.v1");
    expect(dottedHashed.startsWith("team_dev-app_v1-")).toBe(true);
    expect(dottedHashed).not.toContain(".");

    const legacyName = buildLegacyAutoTmuxSessionName("paseo", "ws-one");
    const hashedName = buildAutoTmuxSessionName("paseo", "ws-one");
    expect(legacyName).toBe("paseo-ws-one");
    expect(hashedName).not.toBe(legacyName);

    // 1. No existing sessions -> create-only with hashedName
    expect(selectAutoTmuxSession("paseo", "ws-one", [], {})).toEqual({
      mode: "create",
      sessionName: hashedName,
    });

    // 2. Untagged or foreign legacy session MUST NOT be attached or retagged
    expect(
      selectAutoTmuxSession(
        "paseo",
        "ws-one",
        [{ id: "$0", name: legacyName, windows: 2, attached: false }],
        { $0: null },
      ),
    ).toEqual({
      mode: "create",
      sessionName: hashedName,
    });
    expect(
      selectAutoTmuxSession(
        "paseo",
        "ws-one",
        [{ id: "$0", name: legacyName, windows: 2, attached: false }],
        { $0: "ws-other" },
      ),
    ).toEqual({
      mode: "create",
      sessionName: hashedName,
    });

    // 3. Verified legacy session owned by exact workspaceId attaches strictly by immutable $0 ID
    expect(
      selectAutoTmuxSession(
        "paseo",
        "ws-one",
        [{ id: "$0", name: legacyName, windows: 2, attached: false }],
        { $0: "ws-one" },
      ),
    ).toEqual({
      mode: "attach",
      sessionId: "$0",
      sessionName: legacyName,
    });

    // 4. R4-M7: Foreign/untagged session colliding on the HASHED name MUST NOT be attached or retagged;
    //    instead picks a unique non-colliding suffixed name (`-2`, `-3`, ...) for create-only launch!
    expect(
      selectAutoTmuxSession(
        "paseo",
        "ws-one",
        [{ id: "$1", name: hashedName, windows: 1, attached: false }],
        { $1: null },
      ),
    ).toEqual({
      mode: "create",
      sessionName: `${hashedName}-2`,
    });

    expect(
      selectAutoTmuxSession(
        "paseo",
        "ws-one",
        [
          { id: "$1", name: hashedName, windows: 1, attached: false },
          { id: "$2", name: `${hashedName}-2`, windows: 1, attached: false },
        ],
        { $1: "ws-other", $2: null },
      ),
    ).toEqual({
      mode: "create",
      sessionName: `${hashedName}-3`,
    });

    // 5. Verified hashed, dotted-prefix, AND `-10` suffixed sessions attach strictly by immutable $N ID (R5-M7)
    expect(
      selectAutoTmuxSession(
        "paseo",
        "ws-one",
        [
          { id: "$0", name: legacyName, windows: 2, attached: false },
          { id: "$1", name: hashedName, windows: 1, attached: true },
        ],
        { $0: "ws-one", $1: "ws-one" },
      ),
    ).toEqual({
      mode: "attach",
      sessionId: "$1",
      sessionName: hashedName,
    });

    expect(
      selectAutoTmuxSession(
        "team.dev",
        "app.v1",
        [{ id: "$4", name: dottedHashed, windows: 1, attached: false }],
        { $4: "app.v1" },
      ),
    ).toEqual({
      mode: "attach",
      sessionId: "$4",
      sessionName: dottedHashed,
    });

    // Owned `-10` suffixed session MUST be rediscovered and attached by $10!
    expect(
      selectAutoTmuxSession(
        "paseo",
        "ws-one",
        [
          { id: "$1", name: hashedName, windows: 1, attached: false },
          { id: "$10", name: `${hashedName}-10`, windows: 1, attached: false },
        ],
        { $1: "ws-foreign", $10: "ws-one" },
      ),
    ).toEqual({
      mode: "attach",
      sessionId: "$10",
      sessionName: `${hashedName}-10`,
    });

    // 6. R5-M6: getTmuxSessionOption & resolveAutoTmuxSession strictly invoke
    //    `show-options -qv -t $N @paseo_workspace_id` (NO display-message, NO -A, NO -g!)
    const capturedOptionArgvs: string[][] = [];
    const execVerifiedHashed: ExecCommandLike = vi.fn(async (_cmd, args) => {
      capturedOptionArgvs.push(args);
      const target = args[3];
      return { stdout: target === "$7" ? "ws-one\n" : "\n", stderr: "" };
    });
    expect(
      await resolveAutoTmuxSession(
        "paseo",
        "ws-one",
        "/workspace",
        [{ id: "$7", name: hashedName, windows: 1, attached: false }],
        { exec: execVerifiedHashed, tmuxBinary: "/usr/bin/tmux" },
      ),
    ).toEqual({
      mode: "attach",
      sessionId: "$7",
      sessionName: hashedName,
    });
    expect(execVerifiedHashed).toHaveBeenCalledWith(
      "/usr/bin/tmux",
      ["show-options", "-qv", "-t", "$7", PASEO_TMUX_WORKSPACE_OPTION],
      expect.objectContaining({ cwd: "/workspace", timeout: 3000 }),
    );
    expect(capturedOptionArgvs[0][0]).toBe("show-options");
    expect(capturedOptionArgvs[0]).not.toContain("display-message");
    expect(capturedOptionArgvs[0]).not.toContain("-A");
    expect(capturedOptionArgvs[0]).not.toContain("-g");

    // R5-M6: Session with ONLY a global option returns empty/non-zero under `show-options -qv`,
    // so getTmuxSessionOption returns null and colliding session is NOT attached!
    const execGlobalOnly: ExecCommandLike = vi.fn(async (_cmd, args) => {
      if (args.includes("-A") || args.includes("-g") || args[0] === "display-message") {
        return { stdout: "ws-one\n", stderr: "" };
      }
      throw new Error("invalid option");
    });
    expect(
      await getTmuxSessionOption("$7", PASEO_TMUX_WORKSPACE_OPTION, "/workspace", {
        exec: execGlobalOnly,
        tmuxBinary: "/usr/bin/tmux",
      }),
    ).toBeNull();
    expect(
      await resolveAutoTmuxSession(
        "paseo",
        "ws-one",
        "/workspace",
        [{ id: "$7", name: hashedName, windows: 1, attached: false }],
        { exec: execGlobalOnly, tmuxBinary: "/usr/bin/tmux" },
      ),
    ).toEqual({
      mode: "create",
      sessionName: `${hashedName}-2`,
    });

    const execForeignHashed: ExecCommandLike = vi.fn(async () => ({
      stdout: "ws-other\n",
      stderr: "",
    }));
    expect(
      await resolveAutoTmuxSession(
        "paseo",
        "ws-one",
        "/workspace",
        [{ id: "$7", name: hashedName, windows: 1, attached: false }],
        { exec: execForeignHashed, tmuxBinary: "/usr/bin/tmux" },
      ),
    ).toEqual({
      mode: "create",
      sessionName: `${hashedName}-2`,
    });

    const execVerifiedLegacy: ExecCommandLike = vi.fn(async () => ({
      stdout: "ws-one\n",
      stderr: "",
    }));
    expect(
      await resolveAutoTmuxSession(
        "paseo",
        "ws-one",
        "/workspace",
        [{ id: "$0", name: legacyName, windows: 1, attached: false }],
        { exec: execVerifiedLegacy, tmuxBinary: "/usr/bin/tmux" },
      ),
    ).toEqual({
      mode: "attach",
      sessionId: "$0",
      sessionName: legacyName,
    });

    // 7. buildAutoTmuxLaunchArgs: attach uses immutable $N without retagging; create omits -A and canonicalizes!
    expect(
      buildAutoTmuxLaunchArgs(
        { mode: "attach", sessionId: "$7", sessionName: hashedName },
        "ws-one",
      ),
    ).toEqual(["attach-session", "-t", "$7"]);

    const createArgs = buildAutoTmuxLaunchArgs(
      { mode: "create", sessionName: `${hashedName}-2` },
      "ws-one",
    );
    expect(createArgs).not.toContain("-A");
    expect(createArgs).toEqual([
      "new-session",
      "-s",
      `${hashedName}-2`,
      ";",
      "set-option",
      "-q",
      PASEO_TMUX_WORKSPACE_OPTION,
      "ws-one",
    ]);

    // hasTmuxSession verification
    const okExec: ExecCommandLike = vi.fn(async () => ({ stdout: "", stderr: "" }));
    expect(
      await hasTmuxSession("$0", "/workspace", { exec: okExec, tmuxBinary: "/usr/bin/tmux" }),
    ).toBe(true);
    expect(okExec).toHaveBeenCalledWith(
      "/usr/bin/tmux",
      ["has-session", "-t", "$0"],
      expect.objectContaining({ cwd: "/workspace", timeout: 3000 }),
    );

    const failExec: ExecCommandLike = vi.fn(async () => {
      throw new Error("can't find session");
    });
    expect(
      await hasTmuxSession("$99", "/workspace", { exec: failExec, tmuxBinary: "/usr/bin/tmux" }),
    ).toBe(false);
    expect(
      await hasTmuxSession("bad; target", "/workspace", { exec: okExec, tmuxBinary: "/usr/bin/tmux" }),
    ).toBe(false);
  });

  it("resolves shells, builds Ghostty env, and lists tmux sessions with session_id (M8)", async () => {
    const available = new Set(["/opt/homebrew/bin/fish", "/bin/bash", "/bin/sh"]);
    const check = (p: string) => available.has(p);

    expect(
      resolveShell("/opt/homebrew/bin/fish", { env: { SHELL: "/bin/bash" }, checkExecutable: check }),
    ).toBe("/opt/homebrew/bin/fish");
    expect(
      resolveShell("/opt/homebrew/bin/fish\n", { env: { SHELL: "/bin/bash" }, checkExecutable: check }),
    ).toBe("/bin/bash");
    expect(
      resolveShell("../bin/sh", { env: { SHELL: "/nonexistent/zsh" }, checkExecutable: check }),
    ).toBe("/bin/bash");

    const regular = buildPtyEnv({
      baseEnv: { PATH: "/usr/bin:/bin", TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%0" },
    });
    expect(regular.TERM).toBe("xterm-256color");
    expect(regular.COLORTERM).toBe("truecolor");
    expect(regular.TERM_PROGRAM).toBe("ghostty");
    expect(regular.LANG).toBe("en_US.UTF-8");
    expect(regular.TMUX).toBe("/tmp/tmux,1,0");

    const stripped = buildPtyEnv({
      baseEnv: { PATH: "/usr/bin:/bin", LANG: "zh_CN.UTF-8", TMUX: "/tmp/tmux,1,0" },
      stripTmux: true,
    });
    expect(stripped.LANG).toBe("zh_CN.UTF-8");
    expect(stripped.TMUX).toBeUndefined();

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
    expect(captured.env?.TMUX).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "enforces cumulative input queue cap on live native node-pty when available (R2-H5)",
    async () => {
      const nativePty = loadNodePty();
      if (process.env.CI === "true") {
        expect(nativePty).not.toBeNull();
      }
      if (!nativePty) {
        return;
      }
      const proc = spawnPty({
        shell: "/bin/sh",
        args: ["-c", "stty -echo 2>/dev/null; sleep 3"],
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
        preferredBackend: "node-pty",
      });

      try {
        expect(proc.backend).toBe("node-pty");
        // Rapidly queue 32 KiB chunks synchronously until cumulative _writeQueue exceeds 256 KiB
        const chunk32k = "x".repeat(32 * 1024);
        let rejected: PtyWriteResult | null = null;
        for (let i = 0; i < 16; i++) {
          const res = proc.write(chunk32k);
          if (!res.ok) {
            rejected = res;
            break;
          }
        }
        expect(rejected).toEqual({ ok: false, error: "Input queue full" });
      } finally {
        proc.kill("SIGKILL");
        await new Promise<void>((resolve) => {
          proc.onExit(() => resolve());
        });
      }
    },
    15000,
  );

  it.skipIf(process.platform === "win32")(
    "isolates python-pty from workspace pty.py/sitecustomize.py, verifies startup handshake, and rejects invalid cwd (H1, R2-H1)",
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
          env: { ...process.env, PYTHONPATH: realWorkspaceDir },
        });

        await proc.waitReady?.(3000);
        expect(proc.backend).toBe("python-pty");
        expect(proc.pid).toBeGreaterThan(0);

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
        expect(proc.write("after-exit")).toEqual({ ok: false, error: "Session closed" });
        expect(proc.resize(100, 32)).toEqual({ ok: false, error: "Session closed" });

        // Nonexistent cwd fails O_CLOEXEC handshake cleanly via waitReady()
        const badCwdProc = spawnPythonPty({
          shell: "/bin/sh",
          cwd: path.join(realWorkspaceDir, "does-not-exist-subdir"),
          cols: 80,
          rows: 24,
        });
        await expect(badCwdProc.waitReady?.(3000)).rejects.toThrow(/failed to chdir/i);
        const badCode = await new Promise<number>((resolve) => {
          badCwdProc.onExit(resolve);
        });
        expect(badCode).toBe(126);
      } finally {
        await fs.rm(maliciousDir, { recursive: true, force: true });
      }
    },
    15000,
  );

  it.skipIf(process.platform === "win32")(
    "handles python-pty CLOSE control reaping, parent-EOF reaping, and bounded post-exit drain (R2-M1)",
    async () => {
      // 1. CLOSE control message via kill("SIGHUP") reaps SIGHUP-ignoring child cleanly
      const closeProc = spawnPythonPty({
        shell: "/bin/sh",
        args: ["-c", "trap '' HUP; printf 'ready\\n'; sleep 30"],
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      });
      await closeProc.waitReady?.(3000);
      await new Promise<void>((resolve) => {
        let acc = "";
        closeProc.onData((chunk) => {
          acc += textDecoder.decode(chunk);
          if (acc.includes("ready")) resolve();
        });
      });

      closeProc.kill("SIGHUP"); // sends CLOSE\n on fd 3 -> Python escalates SIGHUP -> SIGTERM
      const closeExitCode = await new Promise<number>((resolve) => {
        closeProc.onExit(resolve);
      });
      expect(closeExitCode).not.toBe(0);

      // 1b. FORCE_CLOSE control message via kill("SIGTERM") reaps child ignoring both HUP & TERM via SIGKILL (~0.45s)
      const forceProc = spawnPythonPty({
        shell: "/bin/sh",
        args: ["-c", "trap '' HUP TERM; printf 'force-ready\\n'; sleep 30"],
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      });
      await forceProc.waitReady?.(3000);
      await new Promise<void>((resolve) => {
        let acc = "";
        forceProc.onData((chunk) => {
          acc += textDecoder.decode(chunk);
          if (acc.includes("force-ready")) resolve();
        });
      });

      forceProc.kill("SIGTERM"); // sends FORCE_CLOSE\n on fd 3 -> Python escalates SIGTERM -> 0.4s -> SIGKILL
      const forceExitCode = await new Promise<number>((resolve) => {
        forceProc.onExit(resolve);
      });
      expect(forceExitCode).toBe(137);

      // 2. Bounded post-exit drain does not hang if background grandchild keeps flooding slave_fd
      const noisyProc = spawnPythonPty({
        shell: "/bin/sh",
        args: [
          "-c",
          "(i=0; while [ $i -lt 4000 ]; do printf 'ghostty-flood-0123456789abcdef\\n'; i=$((i+1)); done &); exit 0",
        ],
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      });
      await noisyProc.waitReady?.(3000);
      const drainStats = { bytes: 0 };
      noisyProc.onData((chunk) => {
        drainStats.bytes += chunk.byteLength;
      });
      const noisyExitCode = await new Promise<number>((resolve) => {
        noisyProc.onExit(resolve);
      });
      expect(noisyExitCode).toBe(0);
      expect(drainStats.bytes).toBeLessThanOrEqual(256 * 1024);

      // 3. Parent-EOF (closing fd 0 and fd 3) triggers Python's own reaper on SIGHUP-ignoring child
      const pythonBin = resolveTrustedPythonBinary();
      const rawChild = spawn(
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
          "trap '' HUP; printf 'eof-ready\\n'; sleep 30",
        ],
        {
          cwd: "/",
          stdio: ["pipe", "pipe", "pipe", "pipe"],
        },
      );
      const ctrlStream = rawChild.stdio[3] as Writable;
      await new Promise<void>((resolve, reject) => {
        let acc = "";
        rawChild.stdout?.on("data", (buf: Buffer) => {
          acc += buf.toString("utf8");
          if (acc.includes("eof-ready")) resolve();
        });
        rawChild.on("error", reject);
      });

      rawChild.stdin?.end();
      ctrlStream.end();

      const eofExit = await new Promise<number | null>((resolve) => {
        rawChild.on("close", (code) => resolve(code));
      });
      expect(eofExit).not.toBe(0);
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

  type AnyHookHandler = (
    payload: unknown,
    context: unknown,
  ) => unknown | Promise<unknown>;

  function createMockServerHarness(initialSettings: GhosttySettings) {
    const rpcHandlers = new Map<string, AnyRpcHandler>();
    const subHandlers = new Map<string, AnySubHandler>();
    const hookHandlers = new Map<string, AnyHookHandler>();
    const registeredSettingsDefs: SettingsDefinition[] = [];
    const unsubscribeSpy = vi.fn(() => {});
    const hookUnsubscribeSpy = vi.fn(() => {});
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
      addHook(name: string, handler: AnyHookHandler) {
        hookHandlers.set(name, handler);
        return () => {
          hookHandlers.delete(name);
          hookUnsubscribeSpy();
        };
      },
    } as unknown as PluginServerContext;

    return {
      server,
      rpcHandlers,
      subHandlers,
      hookHandlers,
      registeredSettingsDefs,
      unsubscribeSpy,
      hookUnsubscribeSpy,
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
    options?: { terminalProfiles?: readonly TerminalProfileInfo[] },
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
      config: {
        async get() {
          return {
            requestId: "cfg-1",
            config: {
              ...(options?.terminalProfiles !== undefined
                ? { terminalProfiles: [...options.terminalProfiles] }
                : {}),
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

  it("registers all 23 handlers, reads customFontPath strictly from host settings (M3), validates tmuxAttachTarget (M8), and wires chunked font + attachment RPCs", async () => {
    const customFont = path.join(tmpDir, "HostOnlyMono.ttf");
    const fontBytes = makeFakeFontBytes("ttf", "host-only-font-data");
    await fs.writeFile(customFont, fontBytes);

    const mock = createMockServerHarness({
      ...DEFAULT_GHOSTTY_SETTINGS,
      defaultShell: "/bin/sh",
      customFontPath: customFont,
    });

    const cleanup = contribute(mock.server);
    let uploadedAttachmentPath: string | null = null;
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
          cleanupDetachedSessionsRpc.name,
          renewTabOwnershipRpc.name,
          releaseTabOwnershipRpc.name,
          ackInitialAttachRpc.name,
          confirmHandoverRpc.name,
          listFontsRpc.name,
          readFontFileRpc.name,
          readFontChunkRpc.name,
          statFontTransferRpc.name,
          releaseFontTransferRpc.name,
          uploadAttachmentChunkRpc.name,
          abortAttachmentUploadRpc.name,
          verifyLocalFileRpc.name,
          listTmuxSessionsRpc.name,
          listTerminalProfilesRpc.name,
          patchLauncherSettingsRpc.name,
          claimLaunchRequestRpc.name,
          ackLaunchRequestRpc.name,
        ].sort(),
      );

      expect([...mock.subHandlers.keys()].sort()).toEqual(
        [
          sessionOutputSub.name,
          sessionStatusSub.name,
          sessionWatchSub.name,
          launchEventsSub.name,
          workspaceSessionsSub.name,
        ].sort(),
      );
      expect(mock.hookHandlers.has("terminal.create.before")).toBe(true);

      const paseo = createMockPaseo({});
      const ackInitialHandler = mock.rpcHandlers.get(ackInitialAttachRpc.name)!;
      expect(
        await ackInitialHandler(
          { sessionId: "nonexistent", streamGeneration: 1, appliedOffset: 0 },
          { paseo },
        ),
      ).toEqual({ ok: false });
      const confirmHandoverHandler = mock.rpcHandlers.get(confirmHandoverRpc.name)!;
      expect(
        await confirmHandoverHandler(
          {
            sessionId: "nonexistent",
            outputViewerId: "out-1",
            statusViewerId: "st-1",
            requireInitialAck: true,
          },
          { paseo },
        ),
      ).toEqual({ ok: false, confirmed: false, reason: "Session not found" });
      const listFontsHandler = mock.rpcHandlers.get(listFontsRpc.name)!;
      const readFontHandler = mock.rpcHandlers.get(readFontFileRpc.name)!;
      const readFontChunkHandler = mock.rpcHandlers.get(readFontChunkRpc.name)!;
      const statFontTransferHandler = mock.rpcHandlers.get(statFontTransferRpc.name)!;
      const uploadAttachmentHandler = mock.rpcHandlers.get(uploadAttachmentChunkRpc.name)!;
      const verifyLocalHandler = mock.rpcHandlers.get(verifyLocalFileRpc.name)!;

      const listed = (await listFontsHandler({}, { paseo })) as {
        fonts: Array<{ id: string; name: string; kind: string; bytes: number; revision: string }>;
        diagnostics: Array<{ slot: string; familyName: string; status: string }>;
      };

      const primary = listed.fonts.find((f) => f.kind === "primary");
      expect(primary?.name).toBe("HostOnlyMono");
      expect(primary?.revision).toMatch(/^[a-f0-9]{16}$/);
      expect(Array.isArray(listed.diagnostics)).toBe(true);
      expect(
        listed.diagnostics.some((d) => d.slot === "primary" && d.status === "discovered"),
      ).toBe(true);

      // R4-M13: statFontTransferRpc returns authoritative sizeBytes + sha256
      const fontStat = (await statFontTransferHandler(
        { id: primary!.id, revision: primary!.revision },
        { paseo },
      )) as {
        id: string;
        revision: string;
        sizeBytes: number;
        sha256: string;
        sourceFormat: string;
      };
      expect(fontStat).toEqual({
        id: primary!.id,
        revision: primary!.revision,
        sizeBytes: fontBytes.byteLength,
        sha256: crypto.createHash("sha256").update(fontBytes).digest("hex"),
        sourceFormat: "sfnt",
      });

      const readBytes = (await readFontHandler(
        { id: primary!.id, revision: primary!.revision },
        { paseo },
      )) as Uint8Array;
      expect(readBytes).toBeInstanceOf(Uint8Array);
      expect(Array.from(readBytes)).toEqual(Array.from(fontBytes));

      // Chunked font read via RPC returns exact byte slices
      const firstChunk = (await readFontChunkHandler(
        { id: primary!.id, revision: primary!.revision, offset: 0, length: 8 },
        { paseo },
      )) as Uint8Array;
      const secondChunk = (await readFontChunkHandler(
        { id: primary!.id, revision: primary!.revision, offset: 8, length: fontBytes.byteLength },
        { paseo },
      )) as Uint8Array;
      expect(Array.from(new Uint8Array([...firstChunk, ...secondChunk]))).toEqual(
        Array.from(fontBytes),
      );

      await expect(
        readFontHandler({ id: primary!.id, revision: "0000000000000000" }, { paseo }),
      ).rejects.toThrow(/revision mismatch/i);

      // Attachment upload (top-level Uint8Array GAF\x01 binary frame) + local file verification via RPC
      const badUploadFrame = (await uploadAttachmentHandler(
        new Uint8Array([0x00, 0x01, 0x02]),
        { paseo },
      )) as { ok: boolean; completed: boolean; path: string | null; sizeBytes: number; error: string | null };
      expect(badUploadFrame.ok).toBe(false);
      expect(badUploadFrame.error).toMatch(/invalid attachment chunk frame/i);

      const pngPayload = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03,
      ]);
      const uploadPart1 = (await uploadAttachmentHandler(
        encodeAttachmentChunkFrame(
          {
            uploadId: "rpc_upload_001",
            fileName: "paste-image",
            mimeType: "image/png",
            totalSize: pngPayload.byteLength,
            offset: 0,
            isFinal: false,
          },
          pngPayload.slice(0, 6),
        ),
        { paseo },
      )) as { ok: boolean; completed: boolean; path: string | null; sizeBytes: number; error: string | null };
      expect(uploadPart1).toEqual({
        ok: true,
        completed: false,
        path: null,
        sizeBytes: 6,
        error: null,
      });

      const uploadPart2 = (await uploadAttachmentHandler(
        encodeAttachmentChunkFrame(
          {
            uploadId: "rpc_upload_001",
            fileName: "paste-image",
            mimeType: "image/png",
            totalSize: pngPayload.byteLength,
            offset: 6,
            isFinal: true,
          },
          pngPayload.slice(6),
        ),
        { paseo },
      )) as { ok: boolean; completed: boolean; path: string | null; sizeBytes: number; error: string | null };
      expect(uploadPart2.ok).toBe(true);
      expect(uploadPart2.completed).toBe(true);
      expect(uploadPart2.sizeBytes).toBe(pngPayload.byteLength);
      expect(uploadPart2.path).toMatch(/\.png$/);
      uploadedAttachmentPath = uploadPart2.path;

      const sampleSha = crypto
        .createHash("sha256")
        .update(pngPayload.subarray(0, 8))
        .digest("hex");
      const verifiedExisting = (await verifyLocalHandler(
        {
          filePath: uploadPart2.path!,
          expectedSize: pngPayload.byteLength,
          sampleSha256: sampleSha,
          sampleBytes: 8,
        },
        { paseo },
      )) as { exists: boolean; normalizedPath: string | null };
      expect(verifiedExisting.exists).toBe(true);
      expect(verifiedExisting.normalizedPath).toBeTruthy();

      const verifiedWrongSample = (await verifyLocalHandler(
        {
          filePath: uploadPart2.path!,
          expectedSize: pngPayload.byteLength,
          sampleSha256: "0".repeat(64),
          sampleBytes: 8,
        },
        { paseo },
      )) as { exists: boolean; normalizedPath: string | null };
      expect(verifiedWrongSample).toEqual({ exists: false, normalizedPath: null });

      const verifiedWrongSize = (await verifyLocalHandler(
        { filePath: uploadPart2.path!, expectedSize: pngPayload.byteLength + 1 },
        { paseo },
      )) as { exists: boolean; normalizedPath: string | null };
      expect(verifiedWrongSize).toEqual({ exists: false, normalizedPath: null });

      const verifiedMissing = (await verifyLocalHandler(
        { filePath: path.join(tmpDir, "missing.png") },
        { paseo },
      )) as { exists: boolean; normalizedPath: string | null };
      expect(verifiedMissing).toEqual({ exists: false, normalizedPath: null });

      const createHandler = mock.rpcHandlers.get(createSessionRpc.name)!;
      await expect(
        createHandler(
          { workspaceId: "ws-1", cols: 80, rows: 24, tmuxAttachTarget: "bad; rm -rf /" },
          { paseo },
        ),
      ).rejects.toThrow(/invalid tmux attach target/i);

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
      if (uploadedAttachmentPath) {
        await expect(fs.stat(uploadedAttachmentPath)).rejects.toThrow();
      }
    }
  });

  it.skipIf(process.platform === "win32")(
    "resolves workspace cwd fallback chain, emits GTF\\x01 framed binary output, and awaits disposal on cleanup",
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
        )) as { sessionId: string; cwd: string; streamOffset: number; ready: boolean };
        expect(sDirect.cwd).toBe(wsDir);
        expect(sDirect.streamOffset).toBe(0);
        expect(sDirect.ready).toBe(true);

        const sRoot = (await createHandler(
          { workspaceId: "ws-fallback-root", cols: 80, rows: 24 },
          { paseo },
        )) as { sessionId: string; cwd: string; ready: boolean };
        expect(sRoot.cwd).toBe(rootDir);
        expect(sRoot.ready).toBe(true);

        const sHome = (await createHandler(
          { workspaceId: "ws-missing", cols: 80, rows: 24 },
          { paseo },
        )) as { sessionId: string; cwd: string; ready: boolean };
        expect(sHome.cwd).toBe(os.homedir());
        expect(sHome.ready).toBe(true);

        // Out-of-range fromOffset throws synchronously
        expect(() =>
          outputSubHandler(
            { sessionId: sDirect.sessionId, fromOffset: 999_999 },
            { paseo, push: async () => {}, signal: new AbortController().signal },
          ),
        ).toThrow(STREAM_ERROR_OFFSET_GAP_PREFIX);

        const outputCtrl = new AbortController();
        const statusCtrl = new AbortController();
        const receivedFrames: DecodedStreamFrame[] = [];
        const statusEvents: SessionStatusEvent[] = [];

        const outputReturn = outputSubHandler(
          { sessionId: sDirect.sessionId, fromOffset: 0, mode: "reconstruct" },
          {
            paseo,
            push: async (raw) => {
              const decoded = decodeStreamFrame(raw as Uint8Array);
              expect(decoded).not.toBeNull();
              receivedFrames.push(decoded!);
            },
            signal: outputCtrl.signal,
          },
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
        expect(statusReturn).toBeInstanceOf(Promise);

        await flushMicrotasks();
        expect(statusEvents[0]?.type).toBe("connected");
        // Always emits deterministic replay boundary frame with ordered ALIVE & PRIMARY_VIEWER flags
        const boundary = receivedFrames.find((f) => f.isReplayEnd);
        expect(boundary).toBeDefined();
        expect(boundary?.isReplay).toBe(true);
        expect(boundary?.isCatchup).toBe(false);
        expect(boundary?.isSessionAlive).toBe(true);
        expect(boundary?.isSessionExited).toBe(false);
        expect(boundary?.isPrimaryViewer).toBe(true);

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
        ).toEqual({ ok: true, error: null });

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
        // Idempotent close retry after lost response still converges with { ok: true } (R3-L1)
        expect(await closeHandler({ sessionId: sDirect.sessionId }, { paseo })).toEqual({
          ok: true,
        });
        expect(await getHandler({ sessionId: sDirect.sessionId }, { paseo })).toMatchObject({
          exists: false,
          streamOffset: null,
          replayStartOffset: null,
        });

        // R6-M3: Status subscription Promise drains { type: "exit" } and resolves automatically
        // after close() WITHOUT waiting for client abort/unsubscribe!
        await expect(statusReturn).resolves.toBeUndefined();
        expect(statusEvents[statusEvents.length - 1]).toEqual({ type: "exit", exitCode: 0 });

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

        // R4-M4 & R5-M5: createSessionRpc and listFontsRpc after cleanup() reject immediately
        await expect(
          createHandler({ workspaceId: "ws-direct", cols: 80, rows: 24 }, { paseo }),
        ).rejects.toThrow(/shutting down/i);
        const listFontsHandler = mock.rpcHandlers.get(listFontsRpc.name)!;
        await expect(listFontsHandler({}, { paseo })).rejects.toThrow(/disposed/i);
      } catch (err) {
        await cleanup();
        throw err;
      }
    },
    15000,
  );

  it("rejects in-flight createSessionRpc when cleanup() runs mid-workspace-refresh without spawning a PTY (R4-M4)", async () => {
    const mock = createMockServerHarness({
      ...DEFAULT_GHOSTTY_SETTINGS,
      defaultShell: "/bin/sh",
    });
    const cleanup = contribute(mock.server);

    let resolveRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      resolveRefresh = resolve;
    });
    const slowPaseo = {
      workspaces: {
        ref() {
          return {
            async refresh() {
              await refreshGate;
              return { workspaceDirectory: tmpDir, projectRootPath: tmpDir };
            },
          };
        },
      },
    } as unknown as PluginHandlerContext["paseo"];

    const createHandler = mock.rpcHandlers.get(createSessionRpc.name)!;
    const listHandler = mock.rpcHandlers.get(listSessionsRpc.name)!;

    const pendingCreate = createHandler(
      { workspaceId: "ws-slow", cols: 80, rows: 24 },
      { paseo: slowPaseo },
    );

    // Invoke cleanup() while createSessionRpc is suspended on workspace.refresh()
    const cleanupPromise = cleanup();
    resolveRefresh();

    await expect(pendingCreate).rejects.toThrow(/shutting down/i);
    await cleanupPromise;

    const listed = (await listHandler({}, { paseo: slowPaseo })) as {
      sessions: unknown[];
    };
    expect(listed.sessions).toEqual([]);
  });

  it("serializes per-workspace auto-tmux creation and recovers cleanly from external duplicate-name races (R6-M5)", async () => {
    expect(getTmuxSocketKey({})).toBe("default");
    expect(getTmuxSocketKey({ TMUX_TMPDIR: "   " })).toBe("default");
    expect(getTmuxSocketKey({ TMUX_TMPDIR: "/tmp/custom-tmux/" })).toBe("/tmp/custom-tmux");
    expect(buildAutoTmuxLockKey("ws-1", { TMUX_TMPDIR: "/tmp/custom-tmux/" })).toBe(
      "ws-1\0/tmp/custom-tmux",
    );
    expect(
      isTmuxDuplicateSessionError(
        new Error("Failed to create tmux session paseo-ws: duplicate session (exit code 1)"),
      ),
    ).toBe(true);
    expect(
      isTmuxDuplicateSessionError(new Error("Maximum concurrent terminal sessions (32) reached")),
    ).toBe(false);

    const dirRace = path.join(tmpDir, "ws-race");
    const dirA = path.join(tmpDir, "ws-block-a");
    const dirB = path.join(tmpDir, "ws-block-b");
    const dirExtOwn = path.join(tmpDir, "ws-ext-own");
    const dirExtForeign = path.join(tmpDir, "ws-ext-foreign");
    await Promise.all([
      fs.mkdir(dirRace, { recursive: true }),
      fs.mkdir(dirA, { recursive: true }),
      fs.mkdir(dirB, { recursive: true }),
      fs.mkdir(dirExtOwn, { recursive: true }),
      fs.mkdir(dirExtForeign, { recursive: true }),
    ]);

    const paseo = createMockPaseo({
      "ws-race": { workspaceDirectory: dirRace, projectRootPath: dirRace },
      "ws-block-a": { workspaceDirectory: dirA, projectRootPath: dirA },
      "ws-block-b": { workspaceDirectory: dirB, projectRootPath: dirB },
      "ws-ext-own": { workspaceDirectory: dirExtOwn, projectRootPath: dirExtOwn },
      "ws-ext-foreign": { workspaceDirectory: dirExtForeign, projectRootPath: dirExtForeign },
    });

    const tmuxSessions: TmuxSessionInfo[] = [];
    const ownerById = new Map<string, string | null>();
    let nextTmuxId = 0;

    const concurrencyTracker = { activeRace: 0, peakRace: 0 };
    let releaseBlockAGate!: () => void;
    const blockAGate = new Promise<void>((resolve) => {
      releaseBlockAGate = resolve;
    });
    const externalHooks = {
      injectOwnedBeforeFirstCreate: false,
      injectForeignBeforeFirstCreate: false,
    };

    const harness = createMockPtyHarness({
      autoExitOnKill: true,
      onSpawn: (controller) => {
        const args = controller.options.args ?? [];
        if (args[0] === "new-session") {
          const name = args[2] ?? "";
          const ownerWsId = args[7] ?? "";

          if (
            externalHooks.injectOwnedBeforeFirstCreate &&
            ownerWsId === "ws-ext-own" &&
            !tmuxSessions.some((s) => s.name === name)
          ) {
            externalHooks.injectOwnedBeforeFirstCreate = false;
            const extId = "$90";
            tmuxSessions.push({ id: extId, name, windows: 1, attached: true });
            ownerById.set(extId, "ws-ext-own");
          }

          if (
            externalHooks.injectForeignBeforeFirstCreate &&
            ownerWsId === "ws-ext-foreign" &&
            !tmuxSessions.some((s) => s.name === name)
          ) {
            externalHooks.injectForeignBeforeFirstCreate = false;
            const extId = "$91";
            tmuxSessions.push({ id: extId, name, windows: 1, attached: false });
            ownerById.set(extId, null);
          }

          if (tmuxSessions.some((s) => s.name === name)) {
            queueMicrotask(() => {
              controller.emitData(`duplicate session: ${name}\n`);
              controller.emitExit(1);
            });
            return;
          }

          const assignedId = `$${nextTmuxId++}`;
          tmuxSessions.push({ id: assignedId, name, windows: 1, attached: true });
          ownerById.set(assignedId, ownerWsId);
        } else if (args[0] === "attach-session") {
          const targetId = args[2] ?? "";
          if (!tmuxSessions.some((s) => s.id === targetId)) {
            queueMicrotask(() => {
              controller.emitData(`can't find session: ${targetId}\n`);
              controller.emitExit(1);
            });
          }
        }
      },
    });

    const fakeExec: ExecCommandLike = async (_cmd, args) => {
      if (args[0] === "show-options") {
        const targetId = args[3] ?? "";
        const value = ownerById.get(targetId);
        return { stdout: value ? `${value}\n` : "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });

    const mock = createMockServerHarness({
      ...DEFAULT_GHOSTTY_SETTINGS,
      tmuxAutoAttach: true,
      tmuxSessionPrefix: "paseo",
    });

    const cleanup = createServerPlugin(mock.server, {
      sessionManager: manager,
      env: { ...process.env, TMUX_TMPDIR: "/tmp/paseo-r6-m5-test" },
      resolveTmuxBinary: () => "/usr/bin/tmux",
      listTmuxSessions: async (cwd) => {
        if (cwd === dirRace) {
          concurrencyTracker.activeRace++;
          concurrencyTracker.peakRace = Math.max(
            concurrencyTracker.peakRace,
            concurrencyTracker.activeRace,
          );
          await new Promise((resolve) => setTimeout(resolve, 15));
          concurrencyTracker.activeRace--;
        } else if (cwd === dirA) {
          await blockAGate;
        }
        return { available: true, sessions: [...tmuxSessions] };
      },
      resolveAutoTmuxSession: (prefix, workspaceId, cwd, existingSessions, options) =>
        resolveAutoTmuxSession(prefix, workspaceId, cwd, existingSessions, {
          ...options,
          exec: fakeExec,
        }),
    });

    const createHandler = mock.rpcHandlers.get(createSessionRpc.name)!;

    try {
      // 1. Two concurrent createSessionRpc calls for the SAME workspace serialize cleanly:
      //    first creates with new-session + @paseo_workspace_id; second attaches strictly by $0!
      const expectedRaceName = buildAutoTmuxSessionName("paseo", "ws-race");
      const [firstRes, secondRes] = (await Promise.all([
        createHandler({ workspaceId: "ws-race", cols: 80, rows: 24 }, { paseo }),
        createHandler({ workspaceId: "ws-race", cols: 80, rows: 24 }, { paseo }),
      ])) as Array<{ sessionId: string; tmuxSession: string | null; ready: boolean }>;

      expect(firstRes.ready).toBe(true);
      expect(secondRes.ready).toBe(true);
      expect(firstRes.tmuxSession).toBe(expectedRaceName);
      expect(secondRes.tmuxSession).toBe(expectedRaceName);
      expect(concurrencyTracker.peakRace).toBe(1);
      expect(harness.spawned).toHaveLength(2);
      expect(harness.spawned[0].options.args).toEqual([
        "new-session",
        "-s",
        expectedRaceName,
        ";",
        "set-option",
        "-q",
        PASEO_TMUX_WORKSPACE_OPTION,
        "ws-race",
      ]);
      expect(harness.spawned[1].options.args).toEqual(["attach-session", "-t", "$0"]);

      // 2. Concurrent createSessionRpc for a DIFFERENT workspace does NOT wait on ws-block-a's lock
      const blockAState = { resolved: false };
      const pendingBlockA = (
        createHandler({ workspaceId: "ws-block-a", cols: 80, rows: 24 }, { paseo }) as Promise<{
          tmuxSession: string | null;
        }>
      ).then((res) => {
        blockAState.resolved = true;
        return res;
      });
      const resBlockB = (await createHandler(
        { workspaceId: "ws-block-b", cols: 80, rows: 24 },
        { paseo },
      )) as { tmuxSession: string | null; ready: boolean };
      expect(resBlockB.ready).toBe(true);
      expect(blockAState.resolved).toBe(false);
      releaseBlockAGate();
      await pendingBlockA;
      expect(blockAState.resolved).toBe(true);

      // 3. External duplicate-session race owned by SAME workspace -> re-lists once & attaches by $90!
      const expectedExtOwnName = buildAutoTmuxSessionName("paseo", "ws-ext-own");
      externalHooks.injectOwnedBeforeFirstCreate = true;
      const beforeExtOwnCount = harness.spawned.length;
      const extOwnRes = (await createHandler(
        { workspaceId: "ws-ext-own", cols: 80, rows: 24 },
        { paseo },
      )) as { tmuxSession: string | null; ready: boolean };

      expect(extOwnRes.ready).toBe(true);
      expect(extOwnRes.tmuxSession).toBe(expectedExtOwnName);
      expect(harness.spawned.length).toBe(beforeExtOwnCount + 2);
      expect(harness.spawned[beforeExtOwnCount].options.args?.[0]).toBe("new-session");
      expect(harness.spawned[beforeExtOwnCount + 1].options.args).toEqual([
        "attach-session",
        "-t",
        "$90",
      ]);

      // 4. External duplicate-session race owned by FOREIGN/untagged actor -> re-lists once & creates -2!
      const expectedExtForeignName = buildAutoTmuxSessionName("paseo", "ws-ext-foreign");
      const expectedSuffixedName = formatSuffixedTmuxName(expectedExtForeignName, 2);
      externalHooks.injectForeignBeforeFirstCreate = true;
      const beforeExtForeignCount = harness.spawned.length;
      const extForeignRes = (await createHandler(
        { workspaceId: "ws-ext-foreign", cols: 80, rows: 24 },
        { paseo },
      )) as { tmuxSession: string | null; ready: boolean };

      expect(extForeignRes.ready).toBe(true);
      expect(extForeignRes.tmuxSession).toBe(expectedSuffixedName);
      expect(harness.spawned.length).toBe(beforeExtForeignCount + 2);
      expect(harness.spawned[beforeExtForeignCount].options.args?.[2]).toBe(
        expectedExtForeignName,
      );
      expect(harness.spawned[beforeExtForeignCount + 1].options.args).toEqual([
        "new-session",
        "-s",
        expectedSuffixedName,
        ";",
        "set-option",
        "-q",
        PASEO_TMUX_WORKSPACE_OPTION,
        "ws-ext-foreign",
      ]);

      // 5. executeAutoTmuxCreate does NOT retry unrelated non-duplicate errors (e.g. capacity limit)
      const directLocks = new Map<string, Promise<void>>();
      let listCalls = 0;
      await expect(
        executeAutoTmuxCreate({
          locks: directLocks,
          workspaceId: "ws-no-retry",
          listSessions: async () => {
            listCalls++;
            return { available: true, sessions: [] };
          },
          resolveAction: async () => ({ mode: "create", sessionName: "paseo-ws-no-retry" }),
          createWithAction: async () => {
            throw new Error("Maximum concurrent terminal sessions (32) reached");
          },
        }),
      ).rejects.toThrow(/maximum concurrent terminal sessions/i);
      expect(listCalls).toBe(1);
      expect(directLocks.size).toBe(0);
    } finally {
      releaseBlockAGate();
      await cleanup();
    }
  });

  it("resolves Paseo terminal profiles, launches profileId securely on daemon, and intercepts terminal.create.before when enabled", async () => {
    // 1. resolveProfileArgs, resolveCommandExecutable, and buildPtyEnv extraEnv safety
    expect(
      resolveProfileArgs(["--model", "opus", "{{{prompt}}}", "--prompt={{{prompt}}}", "hi {{{prompt}}}"]),
    ).toEqual(["--model", "opus", "hi "]);

    expect(
      resolveCommandExecutable("/usr/local/bin/claude", {
        checkExecutable: (p) => p === "/usr/local/bin/claude",
      }),
    ).toBe("/usr/local/bin/claude");
    expect(
      resolveCommandExecutable("claude", {
        env: { PATH: "/custom/bin" },
        checkExecutable: (p) => p === "/custom/bin/claude",
      }),
    ).toBe("/custom/bin/claude");
    expect(
      resolveCommandExecutable("../evil", { checkExecutable: () => true }),
    ).toBeNull();
    expect(
      resolveCommandExecutable("claude\0evil", { checkExecutable: () => true }),
    ).toBeNull();

    const mergedEnv = buildPtyEnv({
      baseEnv: { PATH: "/usr/bin" },
      extraEnv: {
        PASEO_PROFILE: "limited",
        TERM: "dumb",
        TERM_PROGRAM: "other",
        "": "drop-empty",
        "BAD=KEY": "drop-eq",
        BAD_VAL: "has\0nul",
      },
    });
    expect(mergedEnv.PASEO_PROFILE).toBe("limited");
    expect(mergedEnv.TERM).toBe("xterm-256color");
    expect(mergedEnv.COLORTERM).toBe("truecolor");
    expect(mergedEnv.TERM_PROGRAM).toBe("ghostty");
    expect(mergedEnv[""]).toBeUndefined();
    expect(mergedEnv["BAD=KEY"]).toBeUndefined();
    expect(mergedEnv.BAD_VAL).toBeUndefined();

    // R2-H2 & R3-M12: buildPtyEnv with authoritativeEnv starts strictly from authoritativeEnv,
    // preserves explicit empty strings ("") verbatim, and buildAuthoritativeTakeoverEnv preserves
    // OLDPWD/SHLVL while stripping wrapper-owned `_`/`ELECTRON_RUN_AS_NODE` ONLY when absent from stagedHookEnv
    const authEnv = buildPtyEnv({
      baseEnv: { DAEMON_SECRET: "must-not-leak", RESET_VAR: "daemon-value" },
      authoritativeEnv: {
        RESET_VAR: "policy-baseline",
        POLICY_OK: "1",
        "BAD=KEY": "drop-eq",
        BAD_VAL: "has\0nul",
      },
    });
    expect(authEnv.DAEMON_SECRET).toBeUndefined();
    expect(authEnv.RESET_VAR).toBe("policy-baseline");
    expect(authEnv.POLICY_OK).toBe("1");
    expect(authEnv.TERM).toBe("xterm-256color");
    expect(authEnv.COLORTERM).toBe("truecolor");
    expect(authEnv.TERM_PROGRAM).toBe("ghostty");
    expect(authEnv.LANG).toBe("en_US.UTF-8");
    expect(authEnv["BAD=KEY"]).toBeUndefined();
    expect(authEnv.BAD_VAL).toBeUndefined();

    const explicitEmptyAuthEnv = buildPtyEnv({
      authoritativeEnv: {
        LANG: "",
        TERM: "",
        COLORTERM: "",
        TERM_PROGRAM: "",
      },
    });
    expect(explicitEmptyAuthEnv.LANG).toBe("");
    expect(explicitEmptyAuthEnv.TERM).toBe("");
    expect(explicitEmptyAuthEnv.COLORTERM).toBe("");
    expect(explicitEmptyAuthEnv.TERM_PROGRAM).toBe("");

    expect(
      buildAuthoritativeTakeoverEnv({
        KEEP: "yes",
        SHLVL: "2",
        OLDPWD: "/old",
        _: "/usr/bin/node",
        ELECTRON_RUN_AS_NODE: "1",
      }),
    ).toEqual({ KEEP: "yes", SHLVL: "2", OLDPWD: "/old" });

    expect(
      buildAuthoritativeTakeoverEnv(
        {
          KEEP: "yes",
          _: "/usr/bin/env",
          ELECTRON_RUN_AS_NODE: "1",
        },
        {
          _: "/custom/tool",
          ELECTRON_RUN_AS_NODE: "0",
        },
      ),
    ).toEqual({
      KEEP: "yes",
      _: "/custom/tool",
      ELECTRON_RUN_AS_NODE: "0",
    });

    // Packaged Electron Desktop wrap argv (POSIX env ELECTRON_RUN_AS_NODE=1 + fallbacks)
    expect(
      buildTakeoverWrapArgv("/tmp/c.sock", "tok123", {
        platform: "darwin",
        execPath: "/Applications/Paseo.app/Contents/MacOS/Paseo",
        isElectronRuntime: true,
        envBin: "/usr/bin/env",
      }),
    ).toEqual([
      "/usr/bin/env",
      "ELECTRON_RUN_AS_NODE=1",
      "/Applications/Paseo.app/Contents/MacOS/Paseo",
      "-e",
      TAKEOVER_COMMIT_WRAP_SCRIPT,
      "--",
      "/tmp/c.sock",
      "tok123",
    ]);
    expect(
      buildTakeoverWrapArgv("/tmp/c.sock", "tok123", {
        platform: "linux",
        execPath: "/opt/Paseo/paseo",
        isElectronRuntime: true,
        envBin: null,
        nodeBin: "/usr/local/bin/node",
      }),
    ).toEqual([
      "/usr/local/bin/node",
      "-e",
      TAKEOVER_COMMIT_WRAP_SCRIPT,
      "--",
      "/tmp/c.sock",
      "tok123",
    ]);
    expect(
      buildTakeoverWrapArgv("\\\\.\\pipe\\p", "tok123", {
        platform: "win32",
        execPath: "C:\\Paseo\\Paseo.exe",
        isElectronRuntime: true,
        nodeBin: "C:\\Program Files\\nodejs\\node.exe",
      }),
    ).toEqual([
      "C:\\Program Files\\nodejs\\node.exe",
      "-e",
      TAKEOVER_COMMIT_WRAP_SCRIPT,
      "--",
      "\\\\.\\pipe\\p",
      "tok123",
    ]);
    expect(
      buildTakeoverWrapArgv("\\\\.\\pipe\\p", "tok123", {
        platform: "win32",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        isElectronRuntime: false,
      }),
    ).toEqual([
      "C:\\Program Files\\nodejs\\node.exe",
      "-e",
      TAKEOVER_COMMIT_WRAP_SCRIPT,
      "--",
      "\\\\.\\pipe\\p",
      "tok123",
    ]);

    // 2. Setup plugin with custom profiles + mock PTY harness
    const wsDir = path.join(tmpDir, "ws-profiles");
    await fs.mkdir(wsDir, { recursive: true });
    const customProfiles: TerminalProfileInfo[] = [
      {
        id: "claude-limited",
        name: "Claude Limited",
        command: "claude-limited",
        args: ["--permission-mode", "plan", "{{{prompt}}}"],
        icon: "claude",
      },
      {
        id: "codex-limited",
        name: "Codex Limited",
        command: "codex-limited",
        args: ["--prompt={{{prompt}}}"],
        icon: "codex",
      },
    ];
    const paseoWithProfiles = createMockPaseo(
      { "ws-p": { workspaceDirectory: wsDir, projectRootPath: wsDir } },
      { terminalProfiles: customProfiles },
    );
    const paseoDefaultProfiles = createMockPaseo({
      "ws-p": { workspaceDirectory: wsDir, projectRootPath: wsDir },
    });

    const spawnBehavior = { failNext: false };
    const harness = createMockPtyHarness({
      autoExitOnKill: true,
      onSpawn: (controller) => {
        if (spawnBehavior.failNext) {
          spawnBehavior.failNext = false;
          queueMicrotask(() => {
            controller.emitExit(1);
          });
        }
      },
    });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });
    const mock = createMockServerHarness({
      ...DEFAULT_GHOSTTY_SETTINGS,
      tmuxAutoAttach: true,
      useGhosttyForPaseoTerminal: false,
      showHeaderLauncher: true,
      minimalMode: true,
    });

    const cleanup = createServerPlugin(mock.server, {
      sessionManager: manager,
      resolveTmuxBinary: () => "/usr/bin/tmux",
      resolveCommandExecutable: (cmd) =>
        cmd === "claude-limited" || cmd === "codex-limited" ? `/mock/bin/${cmd}` : null,
    });

    const profilesHandler = mock.rpcHandlers.get(listTerminalProfilesRpc.name)!;
    const patchLauncherHandler = mock.rpcHandlers.get(patchLauncherSettingsRpc.name)!;
    const createHandler = mock.rpcHandlers.get(createSessionRpc.name)!;
    const getHandler = mock.rpcHandlers.get(getSessionRpc.name)!;
    const listHandler = mock.rpcHandlers.get(listSessionsRpc.name)!;
    const claimHandler = mock.rpcHandlers.get(claimLaunchRequestRpc.name)!;
    const ackLaunchHandler = mock.rpcHandlers.get(ackLaunchRequestRpc.name)!;
    const launchSubHandler = mock.subHandlers.get(launchEventsSub.name)!;
    const wsSessionsSubHandler = mock.subHandlers.get(workspaceSessionsSub.name)!;
    const beforeHook = mock.hookHandlers.get("terminal.create.before")!;
    expect(beforeHook).toBeDefined();

    type MockTerminalCreateRequest = {
      workspaceId: string;
      cwd: string;
      source: "client" | "agent" | "script" | "worktree";
      name: string | null;
      command: string | null;
      args: string[];
      input: string | null;
      env: Record<string, string>;
      wrap?: readonly string[];
    };

    const runPaseoHookChain = async (
      hooks: ReadonlyArray<
        (
          payload: { request: MockTerminalCreateRequest },
          ctx: { paseo: PluginHandlerContext["paseo"] },
        ) => Promise<MockTerminalCreateRequest | undefined> | MockTerminalCreateRequest | undefined
      >,
      initial: MockTerminalCreateRequest,
      paseoCtx: PluginHandlerContext["paseo"],
    ): Promise<MockTerminalCreateRequest> => {
      let current: MockTerminalCreateRequest = structuredClone(initial);
      for (const hook of hooks) {
        const next = await hook({ request: structuredClone(current) }, { paseo: paseoCtx });
        if (next === undefined) continue;
        // Mirror Paseo 0.18.2 `keepSelectedWrap`: a later hook may omit wrap or repeat it,
        // while supplying a different wrap fails the whole terminal creation.
        if (
          current.wrap &&
          next.wrap &&
          JSON.stringify(current.wrap) !== JSON.stringify(next.wrap)
        ) {
          throw new Error(
            "terminal.create.before hooks cannot change a wrap an earlier hook selected",
          );
        }
        const selectedWrap = current.wrap ?? next.wrap;
        current = selectedWrap ? { ...next, wrap: selectedWrap } : { ...next };
      }
      return current;
    };

    const executeWrappedLaunch = async (
      wrap: readonly string[],
      command: string,
      args: readonly string[],
      env: NodeJS.ProcessEnv,
    ): Promise<{ code: number; stderr: string }> => {
      const [executable, ...wrapArgs] = wrap;
      const child = spawn(executable, [...wrapArgs, command, ...args], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stderrChunks: Buffer[] = [];
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk);
      });
      return await new Promise<{ code: number; stderr: string }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) =>
          resolve({
            code: code ?? -1,
            stderr: Buffer.concat(stderrChunks).toString("utf8"),
          }),
        );
      });
    };

    const capturedState = { socketPath: null as string | null };

    try {
      // 3. M6 & R6-M16: ghostty.profiles.list returns daemon profiles, launcher flags, and deterministic daemonNamespace
      expect(await profilesHandler({}, { paseo: paseoWithProfiles })).toEqual({
        profiles: customProfiles,
        useGhosttyForPaseoTerminal: false,
        showHeaderLauncher: true,
        minimalMode: true,
        daemonNamespace: expect.stringMatching(/^[a-f0-9]{16}$/),
      });
      const fallbackResult = (await profilesHandler({}, { paseo: paseoDefaultProfiles })) as {
        profiles: TerminalProfileInfo[];
        useGhosttyForPaseoTerminal: boolean;
        showHeaderLauncher: boolean;
        minimalMode: boolean;
      };
      expect(fallbackResult.profiles).toEqual(DEFAULT_PASEO_TERMINAL_PROFILES);
      expect(fallbackResult.showHeaderLauncher).toBe(true);
      expect(fallbackResult.minimalMode).toBe(true);

      // M6: ghostty.launcher.patch-settings persists via context.settings.set when available
      const persistedSettings: GhosttySettings[] = [];
      const patchWithHostStore = (await patchLauncherHandler(
        { showHeaderLauncher: false, minimalMode: false },
        {
          paseo: paseoWithProfiles,
          settings: {
            async set(_def: unknown, values: GhosttySettings) {
              persistedSettings.push(values);
              mock.setSettings(values);
            },
          },
        } as unknown as PluginHandlerContext,
      )) as {
        ok: boolean;
        useGhosttyForPaseoTerminal: boolean;
        showHeaderLauncher: boolean;
        minimalMode: boolean;
      };
      expect(patchWithHostStore).toEqual({
        ok: true,
        useGhosttyForPaseoTerminal: false,
        showHeaderLauncher: false,
        minimalMode: false,
      });
      expect(persistedSettings).toHaveLength(1);
      expect(persistedSettings[0].showHeaderLauncher).toBe(false);
      expect(persistedSettings[0].minimalMode).toBe(false);
      expect(await profilesHandler({}, { paseo: paseoWithProfiles })).toMatchObject({
        useGhosttyForPaseoTerminal: false,
        showHeaderLauncher: false,
        minimalMode: false,
      });

      // R2-M7: Without context.settings.set (Paseo 0.18.2 read-only PluginSettings),
      // patchLauncherSettingsRpc MUST return honest `ok: false` and MUST NOT install a phantom in-memory overlay!
      expect(
        await patchLauncherHandler(
          { showHeaderLauncher: true, minimalMode: true },
          { paseo: paseoWithProfiles },
        ),
      ).toEqual({
        ok: false,
        useGhosttyForPaseoTerminal: false,
        showHeaderLauncher: false,
        minimalMode: false,
      });
      expect(await profilesHandler({}, { paseo: paseoWithProfiles })).toMatchObject({
        useGhosttyForPaseoTerminal: false,
        showHeaderLauncher: false,
        minimalMode: false,
      });

      // M4: Verify workspaceSessionsSub handler emits live session creation updates
      const wsSubSnapshots: WorkspaceSessionsEvent[] = [];
      const wsSubCtrl = new AbortController();
      const wsSubDone = wsSessionsSubHandler(
        { workspaceId: "ws-p" },
        {
          paseo: paseoWithProfiles,
          push: async (ev) => {
            wsSubSnapshots.push(ev as WorkspaceSessionsEvent);
          },
          signal: wsSubCtrl.signal,
        },
      );
      await flushMicrotasks();
      expect(wsSubSnapshots).toHaveLength(1);
      expect(wsSubSnapshots[0].sessions).toEqual([]);

      // 4. ghostty.session.create with valid profileId launches command directly (skipping tmuxAutoAttach!)
      const createdProfile = (await createHandler(
        { workspaceId: "ws-p", cols: 100, rows: 30, profileId: "claude-limited" },
        { paseo: paseoWithProfiles },
      )) as { sessionId: string; shell: string; title: string | null; tmuxSession: string | null };
      expect(createdProfile.shell).toBe("/mock/bin/claude-limited");
      expect(createdProfile.title).toBe("Claude Limited");
      expect(createdProfile.tmuxSession).toBeNull();
      expect(harness.spawned[0].options.command).toBe("/mock/bin/claude-limited");
      expect(harness.spawned[0].options.args).toEqual(["--permission-mode", "plan"]);

      await flushMicrotasks();
      expect(wsSubSnapshots[wsSubSnapshots.length - 1].sessions.map((s) => s.sessionId)).toEqual([
        createdProfile.sessionId,
      ]);
      wsSubCtrl.abort();
      await expect(wsSubDone).resolves.toBeUndefined();

      const sessionInfo = (await getHandler(
        { sessionId: createdProfile.sessionId },
        { paseo: paseoWithProfiles },
      )) as { title: string | null; initialAttachCompleted: boolean };
      expect(sessionInfo.title).toBe("Claude Limited");
      expect(sessionInfo.initialAttachCompleted).toBe(false);

      const listedSessions = (await listHandler(
        { workspaceId: "ws-p" },
        { paseo: paseoWithProfiles },
      )) as { sessions: Array<{ sessionId: string; title: string | null }> };
      expect(listedSessions.sessions[0]?.title).toBe("Claude Limited");

      // Unknown profileId rejects cleanly
      await expect(
        createHandler(
          { workspaceId: "ws-p", cols: 80, rows: 24, profileId: "does-not-exist" },
          { paseo: paseoWithProfiles },
        ),
      ).rejects.toThrow(/profile not found/i);

      // 5. H2 & R2-M1 eligibility unit checks (strict arg-template matching, NEVER command+title alone)
      expect(
        matchesProfileArgsTemplate(
          ["--permission-mode", "plan", "{{{prompt}}}"],
          ["--permission-mode", "plan"],
        ),
      ).toBe(true);
      expect(
        matchesProfileArgsTemplate(
          ["--permission-mode", "plan", "{{{prompt}}}"],
          ["--permission-mode", "plan", "fix failing tests"],
        ),
      ).toBe(true);
      expect(
        matchesProfileArgsTemplate(["--prompt={{{prompt}}}"], ["--prompt=review diff"]),
      ).toBe(true);
      expect(
        matchesProfileArgsTemplate(
          ["--permission-mode", "plan", "{{{prompt}}}"],
          ["--dangerously-skip-permissions"],
        ),
      ).toBe(false);
      expect(
        matchesProfileArgsTemplate(
          ["--permission-mode", "plan", "{{{prompt}}}"],
          ["--permission-mode", "plan", "prompt-1", "extra"],
        ),
      ).toBe(false);

      expect(
        isEligibleInteractiveTakeoverRequest(
          { command: null, args: [], name: null },
          customProfiles,
        ),
      ).toBe(true);
      expect(
        isEligibleInteractiveTakeoverRequest(
          { command: null, args: ["-c", "echo hi"], name: null },
          customProfiles,
        ),
      ).toBe(false);
      expect(
        isEligibleInteractiveTakeoverRequest(
          { command: "claude-limited", args: ["--permission-mode", "plan"], name: "Claude Limited" },
          customProfiles,
        ),
      ).toBe(true);
      expect(
        isEligibleInteractiveTakeoverRequest(
          {
            command: "claude-limited",
            args: ["--permission-mode", "plan", "audit repo"],
            name: "Claude Limited",
          },
          customProfiles,
        ),
      ).toBe(true);
      expect(
        isEligibleInteractiveTakeoverRequest(
          { command: "codex-limited", args: ["--prompt=check diff"], name: "Codex Limited" },
          customProfiles,
        ),
      ).toBe(true);
      // R2-M1: matching command + title with mismatched args MUST be rejected!
      expect(
        isEligibleInteractiveTakeoverRequest(
          {
            command: "claude-limited",
            args: ["--dangerously-skip-permissions"],
            name: "Claude Limited",
          },
          customProfiles,
        ),
      ).toBe(false);
      expect(
        isEligibleInteractiveTakeoverRequest(
          { command: "claude-limited", args: ["--version"], name: "Claude Limited" },
          customProfiles,
        ),
      ).toBe(false);
      expect(
        isEligibleInteractiveTakeoverRequest(
          { command: "npm", args: ["test"], name: null },
          customProfiles,
        ),
      ).toBe(false);
      expect(
        isEligibleInteractiveTakeoverRequest(
          { command: "npm", args: ["test"], name: "Claude Limited" },
          customProfiles,
        ),
      ).toBe(false);

      // R3-L2: Shared `{{{prompt}}}` substitution across BOTH profile.command AND profile.args
      const templatedProfiles: TerminalProfileInfo[] = [
        {
          id: "templated-agent",
          name: "Templated Agent",
          command: "/opt/tools/agent-{{{prompt}}}",
          args: ["--mode", "plan", "{{{prompt}}}"],
          icon: null,
        },
        {
          id: "command-only-prompt",
          name: "Command Prompt",
          command: "/opt/tools/run-{{{prompt}}}",
          args: ["--fixed"],
          icon: null,
        },
      ];
      expect(
        isEligibleInteractiveTakeoverRequest(
          {
            command: "/opt/tools/agent-fix",
            args: ["--mode", "plan", "fix"],
            name: "Templated Agent",
          },
          templatedProfiles,
        ),
      ).toBe(true);
      expect(
        isEligibleInteractiveTakeoverRequest(
          {
            command: "/opt/tools/agent-fix",
            args: ["--mode", "plan", "different"],
            name: "Templated Agent",
          },
          templatedProfiles,
        ),
      ).toBe(false);
      expect(
        isEligibleInteractiveTakeoverRequest(
          {
            command: "/opt/tools/agent-",
            args: ["--mode", "plan"],
            name: "Templated Agent",
          },
          templatedProfiles,
        ),
      ).toBe(true);
      expect(
        isEligibleInteractiveTakeoverRequest(
          {
            command: "/opt/tools/agent-fix",
            args: ["--mode", "plan"],
            name: "Templated Agent",
          },
          templatedProfiles,
        ),
      ).toBe(false);
      expect(
        isEligibleInteractiveTakeoverRequest(
          {
            command: "/opt/tools/run-audit",
            args: ["--fixed"],
            name: "Command Prompt",
          },
          templatedProfiles,
        ),
      ).toBe(true);
      expect(
        isEligibleInteractiveTakeoverRequest(
          {
            command: "/opt/tools/run-audit",
            args: ["--other"],
            name: "Command Prompt",
          },
          templatedProfiles,
        ),
      ).toBe(false);

      // 6. H2 & R2-M2: terminal.create.before guards
      const baseReq: MockTerminalCreateRequest = {
        workspaceId: "ws-p",
        cwd: wsDir,
        source: "client",
        name: "Claude Limited",
        command: "claude-limited",
        args: ["--permission-mode", "plan"],
        input: null,
        env: {
          ANTHROPIC_TIER: "limited",
          STRIPPED_SECRET: "top-secret",
          RESET_VAR: "overridden",
        },
      };

      // Switch OFF -> no-op
      expect(
        await beforeHook({ request: baseReq }, { paseo: paseoWithProfiles }),
      ).toBeUndefined();
      expect(harness.spawned).toHaveLength(1);

      // Enable takeover switch!
      mock.setSettings({
        ...DEFAULT_GHOSTTY_SETTINGS,
        useGhosttyForPaseoTerminal: true,
      });

      // H2 guard: 0 desktop web renderers -> NO takeover!
      expect(
        await beforeHook({ request: baseReq }, { paseo: paseoWithProfiles }),
      ).toBeUndefined();

      // H2 & R2-M2 guards: mobile/native, no-GPU, no-panel-opener, unscoped, or other-workspace-only -> NO takeover!
      const mobileCtrl = new AbortController();
      const mobileSub = launchSubHandler(
        { clientPlatform: "native", desktopRenderer: false, gpuSupported: false, canOpenPanel: false },
        {
          paseo: paseoWithProfiles,
          push: async () => {},
          signal: mobileCtrl.signal,
        },
      );
      const noGpuCtrl = new AbortController();
      const noGpuSub = launchSubHandler(
        {
          workspaceIds: ["ws-p"],
          clientPlatform: "web",
          desktopRenderer: true,
          gpuSupported: false,
          canOpenPanel: true,
        },
        {
          paseo: paseoWithProfiles,
          push: async () => {},
          signal: noGpuCtrl.signal,
        },
      );
      const noOpenCtrl = new AbortController();
      const noOpenSub = launchSubHandler(
        {
          workspaceIds: ["ws-p"],
          clientPlatform: "web",
          desktopRenderer: true,
          gpuSupported: true,
          canOpenPanel: false,
        },
        {
          paseo: paseoWithProfiles,
          push: async () => {},
          signal: noOpenCtrl.signal,
        },
      );
      const unscopedCtrl = new AbortController();
      const unscopedSub = launchSubHandler(
        {
          clientPlatform: "web",
          desktopRenderer: true,
          gpuSupported: true,
          canOpenPanel: true,
        },
        {
          paseo: paseoWithProfiles,
          push: async () => {},
          signal: unscopedCtrl.signal,
        },
      );
      const otherWsEvents: GhosttyLaunchEvent[] = [];
      const ctrlOther = new AbortController();
      const subOther = launchSubHandler(
        {
          workspaceId: "ws-other",
          clientPlatform: "web",
          desktopRenderer: true,
          gpuSupported: true,
          canOpenPanel: true,
        },
        {
          paseo: paseoWithProfiles,
          push: async (ev) => {
            otherWsEvents.push(ev as GhosttyLaunchEvent);
          },
          signal: ctrlOther.signal,
        },
      );
      expect(
        await beforeHook({ request: baseReq }, { paseo: paseoWithProfiles }),
      ).toBeUndefined();
      expect(harness.spawned).toHaveLength(1);

      // Subscribe live GPU-capable desktop/web renderers explicitly covering ws-p
      const globalEvents: GhosttyLaunchEvent[] = [];
      const wsEvents: GhosttyLaunchEvent[] = [];
      const ctrlGlobal = new AbortController();
      const ctrlWs = new AbortController();

      const subGlobal = launchSubHandler(
        {
          workspaceIds: ["ws-p", "ws-other"],
          clientPlatform: "web",
          desktopRenderer: true,
          gpuSupported: true,
          canOpenPanel: true,
        },
        {
          paseo: paseoWithProfiles,
          push: async (ev) => {
            globalEvents.push(ev as GhosttyLaunchEvent);
          },
          signal: ctrlGlobal.signal,
        },
      );
      const subWs = launchSubHandler(
        {
          workspaceId: "ws-p",
          clientPlatform: "web",
          desktopRenderer: true,
          gpuSupported: true,
          canOpenPanel: true,
        },
        {
          paseo: paseoWithProfiles,
          push: async (ev) => {
            wsEvents.push(ev as GhosttyLaunchEvent);
          },
          signal: ctrlWs.signal,
        },
      );

      // Non-client sources MUST remain no-op even with live eligible desktop renderer
      for (const source of ["agent", "script", "worktree"] as const) {
        expect(
          await beforeHook(
            { request: { ...baseReq, source } },
            { paseo: paseoWithProfiles },
          ),
        ).toBeUndefined();
      }
      // Existing request.wrap MUST remain no-op
      expect(
        await beforeHook(
          { request: { ...baseReq, wrap: ["/usr/bin/env"] } },
          { paseo: paseoWithProfiles },
        ),
      ).toBeUndefined();
      // H2 guard: PASEO_GHOSTTY_BYPASS=1 -> NO takeover!
      expect(
        await beforeHook(
          { request: { ...baseReq, env: { ...baseReq.env, PASEO_GHOSTTY_BYPASS: "1" } } },
          { paseo: paseoWithProfiles },
        ),
      ).toBeUndefined();
      // H2 guard: non-empty input -> NO takeover!
      expect(
        await beforeHook(
          { request: { ...baseReq, input: "echo piped\n" } },
          { paseo: paseoWithProfiles },
        ),
      ).toBeUndefined();
      // R2-M1 guard: matching command + title with mismatched args -> NO takeover!
      expect(
        await beforeHook(
          { request: { ...baseReq, args: ["--dangerously-skip-permissions"] } },
          { paseo: paseoWithProfiles },
        ),
      ).toBeUndefined();
      // H2 guard: arbitrary non-profile CLI/SDK command (`npm test`) -> NO takeover!
      expect(
        await beforeHook(
          { request: { ...baseReq, command: "npm", args: ["test"], name: null } },
          { paseo: paseoWithProfiles },
        ),
      ).toBeUndefined();
      // H2 guard: shell with explicit non-empty args -> NO takeover!
      expect(
        await beforeHook(
          { request: { ...baseReq, command: null, args: ["-c", "echo hi"], name: null } },
          { paseo: paseoWithProfiles },
        ),
      ).toBeUndefined();
      expect(harness.spawned).toHaveLength(1);

      // 7. H1, M8, R2-H1 & R2-H2: Multi-hook composition tests
      const ghosttyHook = (
        payload: { request: MockTerminalCreateRequest },
        ctx: { paseo: PluginHandlerContext["paseo"] },
      ) =>
        beforeHook(payload, ctx) as Promise<MockTerminalCreateRequest | undefined>;

      // 7a. Later policy hook throws -> ZERO Ghostty PTY spawned & ZERO launch event published!
      await expect(
        runPaseoHookChain(
          [
            ghosttyHook,
            async () => {
              throw new Error("Blocked by workspace policy");
            },
          ],
          baseReq,
          paseoWithProfiles,
        ),
      ).rejects.toThrow(/blocked by workspace policy/i);
      expect(harness.spawned).toHaveLength(1);
      await flushMicrotasks();
      expect(globalEvents).toHaveLength(0);

      // 7b. Later sandbox hook selects a different wrap -> Paseo aborts, ZERO Ghostty PTY spawned!
      await expect(
        runPaseoHookChain(
          [
            ghosttyHook,
            async ({ request }) => ({
              ...request,
              wrap: ["/usr/bin/sandbox-exec", "-f", "/tmp/policy.sb"],
            }),
          ],
          baseReq,
          paseoWithProfiles,
        ),
      ).rejects.toThrow(/cannot change a wrap/i);
      expect(harness.spawned).toHaveLength(1);
      await flushMicrotasks();
      expect(globalEvents).toHaveLength(0);

      // 7c. R2-H2: Later policy hook injects POLICY_INJECTED="yes", resets RESET_VAR="baseline",
      //     AND removes STRIPPED_SECRET -> executing the returned wrap commits over the 0o600
      //     private socket with authoritativeEnv preserving removals & resets, gets 0x06 ACK,
      //     publishes launch event, and exits 0 cleanly!
      const composed = await runPaseoHookChain(
        [
          ghosttyHook,
          async ({ request }) => {
            const nextEnv: Record<string, string> = {
              ...request.env,
              POLICY_INJECTED: "yes",
              RESET_VAR: "baseline",
            };
            delete nextEnv.STRIPPED_SECRET;
            return {
              ...request,
              wrap: undefined, // later hook omits wrap -> Paseo preserves Ghostty's wrap
              env: nextEnv,
            };
          },
        ],
        baseReq,
        paseoWithProfiles,
      );

      expect(composed.wrap).toBeDefined();
      const wrapArgv = composed.wrap ?? [];
      if (process.platform !== "win32") {
        expect(wrapArgv[0]).toBe("/usr/bin/env");
        expect(wrapArgv[1]).toBe("ELECTRON_RUN_AS_NODE=1");
        expect(wrapArgv[2]).toBe(process.execPath);
        expect(wrapArgv[3]).toBe("-e");
        expect(wrapArgv[4]).toBe(TAKEOVER_COMMIT_WRAP_SCRIPT);
        expect(wrapArgv[5]).toBe("--");
      } else {
        expect(wrapArgv[0]).toBe(process.execPath);
        expect(wrapArgv[1]).toBe("-e");
        expect(wrapArgv[2]).toBe(TAKEOVER_COMMIT_WRAP_SCRIPT);
        expect(wrapArgv[3]).toBe("--");
      }
      const dashIdx = wrapArgv.indexOf("--");
      expect(dashIdx).toBeGreaterThanOrEqual(3);
      const socketPath = wrapArgv[dashIdx + 1] ?? "";
      const token = wrapArgv[dashIdx + 2] ?? "";
      expect(socketPath.length).toBeGreaterThan(0);
      expect(token).toMatch(/^[a-f0-9]{64}$/);
      capturedState.socketPath = socketPath;

      // STILL zero PTY spawned before Paseo actually executes the wrap!
      expect(harness.spawned).toHaveLength(1);
      expect(globalEvents).toHaveLength(0);

      if (process.platform !== "win32") {
        const sockStat = await fs.stat(socketPath);
        expect(sockStat.mode & 0o777).toBe(0o600);
        const dirStat = await fs.stat(path.dirname(socketPath));
        expect(dirStat.mode & 0o777).toBe(0o700);
      }

      // Simulate Paseo's createExternalProcessEnv stripping ELECTRON_RUN_AS_NODE AND Hook #2 deleting STRIPPED_SECRET!
      const childEnv: NodeJS.ProcessEnv = { ...process.env, ...composed.env };
      delete childEnv.STRIPPED_SECRET;
      delete childEnv.ELECTRON_RUN_AS_NODE;
      const wrapResult = await executeWrappedLaunch(
        composed.wrap!,
        "/mock/bin/claude-limited",
        ["--permission-mode", "plan"],
        childEnv,
      );
      expect(wrapResult.code).toBe(0);
      expect(wrapResult.stderr).toBe("");

      expect(harness.spawned).toHaveLength(2);
      expect(harness.spawned[1].options.command).toBe("/mock/bin/claude-limited");
      expect(harness.spawned[1].options.args).toEqual(["--permission-mode", "plan"]);
      expect(harness.spawned[1].options.authoritativeEnv).toMatchObject({
        ANTHROPIC_TIER: "limited",
        POLICY_INJECTED: "yes",
        RESET_VAR: "baseline",
      });
      expect(harness.spawned[1].options.authoritativeEnv?.STRIPPED_SECRET).toBeUndefined();
      // ELECTRON_RUN_AS_NODE injected by /usr/bin/env for the commit wrapper MUST NOT leak into the Ghostty PTY!
      expect(harness.spawned[1].options.authoritativeEnv?.ELECTRON_RUN_AS_NODE).toBeUndefined();

      await flushMicrotasks();
      expect(globalEvents).toHaveLength(1);
      expect(wsEvents).toHaveLength(1);
      expect(otherWsEvents).toHaveLength(0);
      expect(globalEvents[0]).toMatchObject({
        workspaceId: "ws-p",
        title: "Claude Limited",
        source: "paseo-terminal",
        reason: "launch",
      });
      expect(wsEvents[0]).toMatchObject({
        workspaceId: "ws-p",
        title: "Claude Limited",
        source: "paseo-terminal",
        reason: "launch",
      });

      // R2-H1: Replaying the exact same single-use wrap/token MUST exit non-zero (NAK) and spawn 0 PTYs!
      const replayResult = await executeWrappedLaunch(
        composed.wrap!,
        "/mock/bin/claude-limited",
        ["--permission-mode", "plan"],
        childEnv,
      );
      expect(replayResult.code).toBe(1);
      expect(replayResult.stderr).toMatch(/NAK|rejected/i);
      expect(harness.spawned).toHaveLength(2);

      // R2-H2: Oversized wrapper environment (> 256 KiB total) fails visibly (exit 1) without truncating!
      // Split across 6 x 50 KiB vars (= 300 KiB total) so each individual entry stays well under
      // Linux's 128 KiB per-string `MAX_ARG_STRLEN` execve limit while exceeding 256 KiB IPC cap.
      const oversizeComposed = await runPaseoHookChain([ghosttyHook], baseReq, paseoWithProfiles);
      expect(oversizeComposed.wrap).toBeDefined();
      const oversizedEnv: NodeJS.ProcessEnv = { ...process.env };
      const chunk50k = "a".repeat(50 * 1024);
      for (let i = 0; i < 6; i++) {
        oversizedEnv[`HUGE_POLICY_PAYLOAD_${i}`] = chunk50k;
      }
      const oversizeResult = await executeWrappedLaunch(
        oversizeComposed.wrap!,
        "/mock/bin/claude-limited",
        ["--permission-mode", "plan"],
        oversizedEnv,
      );
      expect(oversizeResult.code).toBe(1);
      expect(oversizeResult.stderr).toMatch(/256 KiB/i);
      expect(harness.spawned).toHaveLength(2);

      // 7d. Default interactive shell (`command: null, args: []`) also commits cleanly via 2-phase wrap!
      const defaultShellComposed = await runPaseoHookChain(
        [ghosttyHook],
        {
          workspaceId: "ws-p",
          cwd: wsDir,
          source: "client",
          name: "Terminal",
          command: null,
          args: [],
          input: null,
          env: {},
        },
        paseoWithProfiles,
      );
      expect(defaultShellComposed.wrap).toBeDefined();
      expect(harness.spawned).toHaveLength(2);
      const defaultWrapResult = await executeWrappedLaunch(
        defaultShellComposed.wrap!,
        "/bin/sh",
        [],
        { ...process.env },
      );
      expect(defaultWrapResult.code).toBe(0);
      expect(defaultWrapResult.stderr).toBe("");
      expect(harness.spawned).toHaveLength(3);
      await flushMicrotasks();
      expect(globalEvents).toHaveLength(2);

      // 8. H5, R2-M4, R2-M5, R3-M8 & R3-H1: Non-destructive claimId-bound lease + excludeRequestIds +
      //    hasActiveLeasedForWorkspace + ownerPanelId tagging + explicit ack/release + release wake broadcast
      const firstRequestId = globalEvents[0].requestId;
      const claimed1 = (await claimHandler(
        { workspaceId: "ws-p", requestId: firstRequestId },
        { paseo: paseoWithProfiles },
      )) as {
        launch: GhosttyLaunchEvent | null;
        claimId: string | null;
        hasActiveLeasedForWorkspace: boolean;
      };
      expect(claimed1.launch?.sessionId).toBe(globalEvents[0].sessionId);
      expect(typeof claimed1.claimId).toBe("string");
      expect((claimed1.claimId ?? "").length).toBeGreaterThan(0);
      expect(claimed1.hasActiveLeasedForWorkspace).toBe(false);

      // Concurrent second claim while lease is active gets null launch & reports hasActiveLeasedForWorkspace: true!
      const claimedConcurrent = (await claimHandler(
        { workspaceId: "ws-p", requestId: firstRequestId },
        { paseo: paseoWithProfiles },
      )) as {
        launch: GhosttyLaunchEvent | null;
        claimId: string | null;
        hasActiveLeasedForWorkspace: boolean;
      };
      expect(claimedConcurrent).toEqual({
        launch: null,
        claimId: null,
        hasActiveLeasedForWorkspace: true,
      });

      // R3-M8: Excluding the leased requestId reports hasActiveLeasedForWorkspace: false when no other launch is leased
      expect(
        await claimHandler(
          {
            workspaceId: "ws-p",
            requestId: firstRequestId,
            excludeRequestIds: [firstRequestId],
          },
          { paseo: paseoWithProfiles },
        ),
      ).toEqual({
        launch: null,
        claimId: null,
        hasActiveLeasedForWorkspace: false,
      });

      // Wrong workspace ack is rejected without releasing or deleting
      expect(
        await ackLaunchHandler(
          {
            workspaceId: "ws-other",
            requestId: firstRequestId,
            claimId: claimed1.claimId!,
            outcome: "release",
          },
          { paseo: paseoWithProfiles },
        ),
      ).toEqual({ ok: false });

      // R2-M4: Wrong claimId on the right workspace is rejected for both "release" and "attached"
      expect(
        await ackLaunchHandler(
          {
            workspaceId: "ws-p",
            requestId: firstRequestId,
            claimId: "wrong-claim-id",
            outcome: "release",
          },
          { paseo: paseoWithProfiles },
        ),
      ).toEqual({ ok: false });
      expect(
        await ackLaunchHandler(
          {
            workspaceId: "ws-p",
            requestId: firstRequestId,
            claimId: "wrong-claim-id",
            outcome: "attached",
          },
          { paseo: paseoWithProfiles },
        ),
      ).toEqual({ ok: false });

      // R2-M5 & Bug 2: Explicit "release" with active claimId clears lease AND wakes ONLY
      // workspace-scoped mounted panels (`subWs`, tagged `reason: "released"`), NEVER app-lifetime
      // multi-workspace openers (`subGlobal`), so releasing a lease never re-opens a closed tab!
      const wsEventsBeforeRelease = wsEvents.length;
      const globalEventsBeforeRelease = globalEvents.length;
      expect(
        await ackLaunchHandler(
          {
            workspaceId: "ws-p",
            requestId: firstRequestId,
            claimId: claimed1.claimId!,
            outcome: "release",
          },
          { paseo: paseoWithProfiles },
        ),
      ).toEqual({ ok: true });
      await flushMicrotasks();
      expect(wsEvents.length).toBe(wsEventsBeforeRelease + 1);
      expect(wsEvents[wsEvents.length - 1].requestId).toBe(firstRequestId);
      expect(wsEvents[wsEvents.length - 1].reason).toBe("released");
      expect(globalEvents.length).toBe(globalEventsBeforeRelease);

      // Re-claim produces a fresh claimId; stale claimId1 can NEVER release or attach claimId2!
      const reclaimed = (await claimHandler(
        { workspaceId: "ws-p", requestId: firstRequestId },
        { paseo: paseoWithProfiles },
      )) as {
        launch: GhosttyLaunchEvent | null;
        claimId: string | null;
        hasActiveLeasedForWorkspace: boolean;
      };
      expect(reclaimed.launch?.sessionId).toBe(globalEvents[0].sessionId);
      expect(reclaimed.claimId).not.toBeNull();
      expect(reclaimed.claimId).not.toBe(claimed1.claimId);

      expect(
        await ackLaunchHandler(
          {
            workspaceId: "ws-p",
            requestId: firstRequestId,
            claimId: claimed1.claimId!,
            outcome: "release",
          },
          { paseo: paseoWithProfiles },
        ),
      ).toEqual({ ok: false });
      expect(
        await ackLaunchHandler(
          {
            workspaceId: "ws-p",
            requestId: firstRequestId,
            claimId: claimed1.claimId!,
            outcome: "attached",
          },
          { paseo: paseoWithProfiles },
        ),
      ).toEqual({ ok: false });

      // Explicit "attached" with active claimId2 + ownerPanelId removes pending launch AND tags session ownerPanelId (R3-H1)!
      expect(
        await ackLaunchHandler(
          {
            workspaceId: "ws-p",
            requestId: firstRequestId,
            claimId: reclaimed.claimId!,
            outcome: "attached",
            ownerPanelId: "terminal-2",
          },
          { paseo: paseoWithProfiles },
        ),
      ).toEqual({ ok: true });
      expect(manager.getSessionOwnerPanel(globalEvents[0].sessionId)).toBe("terminal-2");
      expect(
        await claimHandler(
          { workspaceId: "ws-p", requestId: firstRequestId },
          { paseo: paseoWithProfiles },
        ),
      ).toEqual({
        launch: null,
        claimId: null,
        hasActiveLeasedForWorkspace: false,
      });
      // R4-H2: Duplicate "attached" with the same (workspaceId, claimId) is idempotent,
      // whereas a mismatched claimId or post-settlement "release" returns ok: false
      expect(
        await ackLaunchHandler(
          {
            workspaceId: "ws-p",
            requestId: firstRequestId,
            claimId: reclaimed.claimId!,
            outcome: "attached",
          },
          { paseo: paseoWithProfiles },
        ),
      ).toEqual({ ok: true });
      expect(
        await ackLaunchHandler(
          {
            workspaceId: "ws-p",
            requestId: firstRequestId,
            claimId: "stale-claim-id",
            outcome: "attached",
          },
          { paseo: paseoWithProfiles },
        ),
      ).toEqual({ ok: false });
      expect(
        await ackLaunchHandler(
          {
            workspaceId: "ws-p",
            requestId: firstRequestId,
            claimId: reclaimed.claimId!,
            outcome: "release",
          },
          { paseo: paseoWithProfiles },
        ),
      ).toEqual({ ok: false });

      // Closing a session via closeSessionRpc purges any unacknowledged pending launch for it
      const closeHandler = mock.rpcHandlers.get(closeSessionRpc.name)!;
      const secondLaunch = globalEvents[1];
      expect(
        await closeHandler(
          { sessionId: secondLaunch.sessionId },
          { paseo: paseoWithProfiles },
        ),
      ).toEqual({ ok: true });
      expect(
        await claimHandler(
          { workspaceId: "ws-p", requestId: secondLaunch.requestId },
          { paseo: paseoWithProfiles },
        ),
      ).toEqual({
        launch: null,
        claimId: null,
        hasActiveLeasedForWorkspace: false,
      });

      // 9. R2-H1: Failed commit spawn MUST return NAK and exit non-zero (1) with stderr diagnostic,
      //    without publishing a broken launch event!
      const globalEventsBeforeFail = globalEvents.length;
      spawnBehavior.failNext = true;
      const failingComposed = await runPaseoHookChain(
        [ghosttyHook],
        baseReq,
        paseoWithProfiles,
      );
      expect(failingComposed.wrap).toBeDefined();
      const failWrapResult = await executeWrappedLaunch(
        failingComposed.wrap!,
        "/mock/bin/claude-limited",
        ["--permission-mode", "plan"],
        { ...process.env, ...failingComposed.env },
      );
      expect(failWrapResult.code).toBe(1);
      expect(failWrapResult.stderr).toMatch(/NAK|rejected/i);
      await flushMicrotasks();
      expect(globalEvents).toHaveLength(globalEventsBeforeFail);

      mobileCtrl.abort();
      noGpuCtrl.abort();
      noOpenCtrl.abort();
      unscopedCtrl.abort();
      ctrlGlobal.abort();
      ctrlWs.abort();
      ctrlOther.abort();
      await expect(mobileSub).resolves.toBeUndefined();
      await expect(noGpuSub).resolves.toBeUndefined();
      await expect(noOpenSub).resolves.toBeUndefined();
      await expect(unscopedSub).resolves.toBeUndefined();
      await expect(subGlobal).resolves.toBeUndefined();
      await expect(subWs).resolves.toBeUndefined();
      await expect(subOther).resolves.toBeUndefined();
    } finally {
      await cleanup();
      expect(mock.hookUnsubscribeSpy).toHaveBeenCalledTimes(1);
    }

    // Verify private socket directory is deleted cleanly on plugin cleanup()
    if (process.platform !== "win32" && capturedState.socketPath !== null) {
      await expect(fs.stat(path.dirname(capturedState.socketPath))).rejects.toThrow();
    }

    // 10. R2-M3: Direct TakeoverCommitServer security tests:
    //     TTL expiry, token-first validation, >256 KiB payload rejection, 16-socket cap, absolute deadline timer
    expect(MAX_TAKEOVER_IPC_BYTES).toBe(256 * 1024);
    expect(MAX_TAKEOVER_SOCKETS).toBe(16);
    expect(TAKEOVER_COMMIT_DEADLINE_MS).toBe(6_500);

    const commitClockState = { now: 5_000 };
    const commitStats = { calls: 0 };
    const commitServer = new TakeoverCommitServer({
      ttlMs: 1_000,
      now: () => commitClockState.now,
      onCommit: async () => {
        commitStats.calls++;
        return true;
      },
    });
    try {
      const sock = await commitServer.ensureListening();
      const expiredToken = commitServer.stage({
        workspaceId: "ws-t",
        cwd: wsDir,
        name: null,
        command: null,
        args: [],
        env: {},
        input: null,
        maxReplayBytes: 1024 * 1024,
        defaultShell: "/bin/sh",
      });
      expect(commitServer.pendingCount).toBe(1);

      // Advance clock past TTL -> token expires cleanly and commit returns NAK (0x15)
      commitClockState.now += 1_500;
      expect(commitServer.pendingCount).toBe(0);
      const nakByte = await new Promise<number | null>((resolve, reject) => {
        const client = net.createConnection(sock, () => {
          client.write(`${JSON.stringify({ token: expiredToken, env: {} })}\n`);
        });
        const receivedState = { byte: null as number | null };
        client.on("data", (buf) => {
          if (buf.byteLength > 0 && receivedState.byte === null) {
            receivedState.byte = buf[0];
          }
        });
        client.once("error", reject);
        client.once("close", () => resolve(receivedState.byte));
      });
      expect(nakByte).toBe(0x15);
      expect(commitStats.calls).toBe(0);

      // R2-M3: Token-first check returns 0x15 NAK immediately even when env is malformed
      const tokenFirstNak = await new Promise<number | null>((resolve, reject) => {
        const client = net.createConnection(sock, () => {
          client.write(`${JSON.stringify({ token: "f".repeat(64), env: "malformed-not-object" })}\n`);
        });
        const receivedState = { byte: null as number | null };
        client.on("data", (buf) => {
          if (buf.byteLength > 0 && receivedState.byte === null) {
            receivedState.byte = buf[0];
          }
        });
        client.once("error", reject);
        client.once("close", () => resolve(receivedState.byte));
      });
      expect(tokenFirstNak).toBe(0x15);
      expect(commitStats.calls).toBe(0);

      // Oversized payload (> 256 KiB) closes socket without invoking onCommit
      const freshToken = commitServer.stage({
        workspaceId: "ws-t",
        cwd: wsDir,
        name: null,
        command: null,
        args: [],
        env: {},
        input: null,
        maxReplayBytes: 1024 * 1024,
        defaultShell: "/bin/sh",
      });
      await new Promise<void>((resolve) => {
        const client = net.createConnection(sock, () => {
          client.write(
            JSON.stringify({ token: freshToken, env: { BIG: "x".repeat(270 * 1024) } }),
          );
        });
        client.on("error", () => {});
        client.once("close", () => resolve());
      });
      expect(commitStats.calls).toBe(0);
      expect(commitServer.pendingCount).toBe(1);
    } finally {
      await commitServer.dispose();
    }

    // R2-M3: Concurrent socket cap + absolute deadline timer (slowloris defense)
    const boundedCommitServer = new TakeoverCommitServer({
      maxSockets: 2,
      commitDeadlineMs: 80,
      readTimeoutMs: 5_000,
      onCommit: async () => true,
    });
    const heldSockets: net.Socket[] = [];
    try {
      const boundedSock = await boundedCommitServer.ensureListening();

      // Open 2 idle sockets up to maxSockets = 2
      for (let i = 0; i < 2; i++) {
        const s = await new Promise<net.Socket>((resolve, reject) => {
          const client = net.createConnection(boundedSock, () => resolve(client));
          client.once("error", reject);
        });
        s.on("error", () => {});
        heldSockets.push(s);
      }
      // Wait briefly for server accept callbacks to track both sockets
      for (let attempt = 0; attempt < 20 && boundedCommitServer.activeSocketCount < 2; attempt++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(boundedCommitServer.activeSocketCount).toBe(2);

      // 3rd concurrent socket MUST be rejected/closed immediately while cap holds!
      const thirdClosed = await new Promise<boolean>((resolve) => {
        const extra = net.createConnection(boundedSock);
        extra.on("error", () => {});
        extra.once("close", () => resolve(true));
      });
      expect(thirdClosed).toBe(true);
      expect(boundedCommitServer.activeSocketCount).toBeLessThanOrEqual(2);

      for (const s of heldSockets) {
        s.destroy();
      }
      heldSockets.length = 0;
      for (let attempt = 0; attempt < 20 && boundedCommitServer.activeSocketCount > 0; attempt++) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // Slowloris client dribbling 1 byte every 30ms (never idle for readTimeoutMs=5000ms)
      // MUST still be closed by the absolute deadline timer (80ms + 100ms grace)!
      const slowlorisClosedAt = await new Promise<number>((resolve, reject) => {
        const startedAt = Date.now();
        const client = net.createConnection(boundedSock);
        const trickleState = {
          timer: null as ReturnType<typeof setInterval> | null,
          failSafe: null as ReturnType<typeof setTimeout> | null,
        };
        const stopTimers = (): void => {
          if (trickleState.timer !== null) {
            clearInterval(trickleState.timer);
            trickleState.timer = null;
          }
          if (trickleState.failSafe !== null) {
            clearTimeout(trickleState.failSafe);
            trickleState.failSafe = null;
          }
        };
        client.once("connect", () => {
          trickleState.timer = setInterval(() => {
            if (!client.destroyed && client.writable) {
              client.write(" ");
            }
          }, 30);
        });
        client.on("error", () => {});
        client.once("close", () => {
          stopTimers();
          resolve(Date.now() - startedAt);
        });
        trickleState.failSafe = setTimeout(() => {
          stopTimers();
          client.destroy();
          reject(new Error("Slowloris client was not closed by absolute deadline timer"));
        }, 2_000);
      });
      expect(slowlorisClosedAt).toBeLessThan(1_500);
    } finally {
      for (const s of heldSockets) {
        s.destroy();
      }
      await boundedCommitServer.dispose();
    }

    // 11. H2, H5, R2-M2, R2-M4 & R2-M5: LaunchCoordinator eligibility, claimId leases, stale acks, release wake, TTL, dispose
    let clock = 1000;
    const coord = new LaunchCoordinator({
      maxPending: 2,
      ttlMs: 1_000,
      leaseMs: 250,
      now: () => clock,
    });
    const makeEv = (id: string, wsId = "ws-a"): GhosttyLaunchEvent => ({
      requestId: id,
      workspaceId: wsId,
      sessionId: `sess-${id}`,
      title: `Title ${id}`,
      shell: "/bin/sh",
      cwd: "/tmp",
      backend: "node-pty",
      createdAt: clock,
      source: "paseo-terminal",
    });

    const nativeCtrl = new AbortController();
    const nativeSub = coord.subscribe({
      workspaceId: "ws-a",
      clientPlatform: "native",
      desktopRenderer: false,
      gpuSupported: false,
      canOpenPanel: false,
      push: async () => {},
      signal: nativeCtrl.signal,
    });
    const noGpuCoordCtrl = new AbortController();
    const noGpuCoordSub = coord.subscribe({
      workspaceIds: ["ws-a"],
      clientPlatform: "web",
      desktopRenderer: true,
      gpuSupported: false,
      canOpenPanel: true,
      push: async () => {},
      signal: noGpuCoordCtrl.signal,
    });
    const desktopReceived: GhosttyLaunchEvent[] = [];
    const desktopCtrl = new AbortController();
    const desktopSub = coord.subscribe({
      workspaceIds: ["ws-a"],
      clientPlatform: "web",
      desktopRenderer: true,
      gpuSupported: true,
      canOpenPanel: true,
      push: async (ev) => {
        desktopReceived.push(ev);
      },
      signal: desktopCtrl.signal,
    });
    const panelReceived: GhosttyLaunchEvent[] = [];
    const panelCtrl = new AbortController();
    const panelSub = coord.subscribe({
      workspaceId: "ws-a",
      clientPlatform: "web",
      desktopRenderer: true,
      gpuSupported: true,
      canOpenPanel: true,
      push: async (ev) => {
        panelReceived.push(ev);
      },
      signal: panelCtrl.signal,
    });
    expect(coord.subscriberCount).toBe(4);
    expect(coord.activeDesktopWebRendererCount).toBe(2);
    expect(coord.hasEligibleDesktopRendererForWorkspace("ws-a")).toBe(true);
    expect(coord.hasEligibleDesktopRendererForWorkspace("ws-b")).toBe(false);

    coord.publishLaunch(makeEv("r1"));
    coord.publishLaunch(makeEv("r2"));
    coord.publishLaunch(makeEv("r3")); // evicts oldest "r1"
    expect(coord.pendingCount).toBe(2);
    expect(coord.claimLaunch("ws-a", "r1")).toEqual({
      launch: null,
      claimId: null,
      hasActiveLeasedForWorkspace: false,
    });

    // First claim leases "r2" with unique claimId (does NOT delete it); second claim returns null + hasActiveLeasedForWorkspace: true
    const claimA = coord.claimLaunch("ws-a");
    expect(claimA.launch?.requestId).toBe("r2");
    expect(claimA.launch?.reason).toBe("launch");
    expect(claimA.claimId).not.toBeNull();
    expect(claimA.hasActiveLeasedForWorkspace).toBe(false);
    expect(coord.claimLaunch("ws-a", "r2")).toEqual({
      launch: null,
      claimId: null,
      hasActiveLeasedForWorkspace: true,
    });
    // R3-M8: Excluding all leased launches reports hasActiveLeasedForWorkspace: false;
    // excluding only unleased "r3" reports hasActiveLeasedForWorkspace: true (because "r2" is leased)!
    expect(coord.claimLaunch("ws-a", undefined, ["r2", "r3"])).toEqual({
      launch: null,
      claimId: null,
      hasActiveLeasedForWorkspace: false,
    });
    expect(coord.claimLaunch("ws-a", undefined, ["r3"])).toEqual({
      launch: null,
      claimId: null,
      hasActiveLeasedForWorkspace: true,
    });
    expect(coord.pendingCount).toBe(2);

    // R2-M5 & Bug 2: Release wakes ONLY workspace-scoped panelSub with reason: "released",
    // and NEVER wakes app-lifetime workspaceIds subscriber desktopSub!
    await flushMicrotasks();
    expect(desktopReceived.every((ev) => ev.reason === "launch")).toBe(true);
    expect(panelReceived.every((ev) => ev.reason === "launch")).toBe(true);
    const desktopBeforeRelease = desktopReceived.length;
    const panelBeforeRelease = panelReceived.length;
    expect(coord.ackLaunch("ws-a", "r2", claimA.claimId!, "release")).toBe(true);
    await flushMicrotasks();
    expect(desktopReceived.length).toBe(desktopBeforeRelease);
    expect(panelReceived.length).toBe(panelBeforeRelease + 1);
    expect(panelReceived[panelReceived.length - 1].requestId).toBe("r2");
    expect(panelReceived[panelReceived.length - 1].reason).toBe("released");

    // R3-M8: excludeRequestIds skips "r2" cleanly and claims "r3" instead!
    const skippedToR3 = coord.claimLaunch("ws-a", undefined, ["r2"]);
    expect(skippedToR3.launch?.requestId).toBe("r3");
    expect(skippedToR3.claimId).not.toBeNull();
    expect(coord.ackLaunch("ws-a", "r3", skippedToR3.claimId!, "release")).toBe(true);

    const claimB = coord.claimLaunch("ws-a", "r2");
    expect(claimB.launch?.requestId).toBe("r2");
    expect(claimB.claimId).not.toBeNull();
    expect(claimB.claimId).not.toBe(claimA.claimId);

    // Advancing past leaseMs (250ms) without ack expires claimB's lease so claimC can claim "r2"!
    clock += 300;
    const claimC = coord.claimLaunch("ws-a", "r2");
    expect(claimC.launch?.requestId).toBe("r2");
    expect(claimC.claimId).not.toBeNull();
    expect(claimC.claimId).not.toBe(claimB.claimId);

    // R2-M4: Stale claimB CANNOT release or attach claimC's active lease!
    expect(coord.ackLaunch("ws-a", "r2", claimB.claimId!, "release")).toBe(false);
    expect(coord.ackLaunch("ws-a", "r2", claimB.claimId!, "attached")).toBe(false);
    expect(coord.claimLaunch("ws-a", "r2")).toEqual({
      launch: null,
      claimId: null,
      hasActiveLeasedForWorkspace: true,
    });

    // Active claimC permanently deletes "r2" on "attached" and returns its sessionId via ackLaunchWithDetails
    expect(coord.ackLaunchWithDetails("ws-a", "r2", claimC.claimId!, "attached")).toEqual({
      ok: true,
      sessionId: "sess-r2",
    });
    expect(coord.claimLaunch("ws-a", "r2")).toEqual({
      launch: null,
      claimId: null,
      hasActiveLeasedForWorkspace: false,
    });
    expect(coord.pendingCount).toBe(1);

    // R3-H3: Reconnecting subscribers immediately replay unexpired, unleased pending launches ("r3")
    // with reason: "launch", while NOT replaying currently leased launches!
    const replayAppEvents: GhosttyLaunchEvent[] = [];
    const replayAppCtrl = new AbortController();
    const replayAppSub = coord.subscribe({
      workspaceIds: ["ws-a"],
      clientPlatform: "web",
      desktopRenderer: true,
      gpuSupported: true,
      canOpenPanel: true,
      push: async (ev) => {
        replayAppEvents.push(ev);
      },
      signal: replayAppCtrl.signal,
    });
    const replayPanelEvents: GhosttyLaunchEvent[] = [];
    const replayPanelCtrl = new AbortController();
    const replayPanelSub = coord.subscribe({
      workspaceId: "ws-a",
      clientPlatform: "web",
      desktopRenderer: true,
      gpuSupported: true,
      canOpenPanel: false,
      push: async (ev) => {
        replayPanelEvents.push(ev);
      },
      signal: replayPanelCtrl.signal,
    });
    await flushMicrotasks();
    expect(replayAppEvents.map((e) => ({ id: e.requestId, reason: e.reason }))).toEqual([
      { id: "r3", reason: "launch" },
    ]);
    expect(replayPanelEvents.map((e) => ({ id: e.requestId, reason: e.reason }))).toEqual([
      { id: "r3", reason: "launch" },
    ]);

    // While "r3" is leased, a newly subscribing panel does NOT receive a duplicate replay
    const leasedR3 = coord.claimLaunch("ws-a", "r3");
    expect(leasedR3.launch?.requestId).toBe("r3");
    const whileLeasedEvents: GhosttyLaunchEvent[] = [];
    const whileLeasedCtrl = new AbortController();
    const whileLeasedSub = coord.subscribe({
      workspaceId: "ws-a",
      clientPlatform: "web",
      desktopRenderer: true,
      gpuSupported: true,
      canOpenPanel: false,
      push: async (ev) => {
        whileLeasedEvents.push(ev);
      },
      signal: whileLeasedCtrl.signal,
    });
    await flushMicrotasks();
    expect(whileLeasedEvents).toHaveLength(0);
    whileLeasedCtrl.abort();
    await expect(whileLeasedSub).resolves.toBeUndefined();
    expect(coord.ackLaunch("ws-a", "r3", leasedR3.claimId!, "release")).toBe(true);
    replayAppCtrl.abort();
    replayPanelCtrl.abort();
    await expect(replayAppSub).resolves.toBeUndefined();
    await expect(replayPanelSub).resolves.toBeUndefined();

    // discardSession removes pending launches matching a closed sessionId
    coord.publishLaunch(makeEv("r-discard"));
    expect(coord.discardSession("sess-r-discard")).toBe(1);
    expect(coord.claimLaunch("ws-a", "r-discard")).toEqual({
      launch: null,
      claimId: null,
      hasActiveLeasedForWorkspace: false,
    });
    expect(coord.pendingCount).toBe(1);

    // Aborting both eligible desktop subscribers drops eligible renderer count back to 0
    desktopCtrl.abort();
    panelCtrl.abort();
    await expect(desktopSub).resolves.toBeUndefined();
    await expect(panelSub).resolves.toBeUndefined();
    expect(coord.activeDesktopWebRendererCount).toBe(0);
    expect(coord.hasEligibleDesktopRendererForWorkspace("ws-a")).toBe(false);

    // TTL expires "r3"
    clock += 800;
    expect(coord.claimLaunch("ws-a", "r3")).toEqual({
      launch: null,
      claimId: null,
      hasActiveLeasedForWorkspace: false,
    });
    expect(coord.pendingCount).toBe(0);

    // dispose() resolves remaining active subscribers cleanly
    coord.dispose();
    await expect(nativeSub).resolves.toBeUndefined();
    await expect(noGpuCoordSub).resolves.toBeUndefined();
    expect(coord.subscriberCount).toBe(0);
    expect(coord.activeDesktopWebRendererCount).toBe(0);
  });

  it("atomically cancels takeover PTY with NAK exit 1 when renderer disconnects or server commit deadline expires mid-spawn (R2-H1, R2-M2)", async () => {
    const wsDir = path.join(tmpDir, "ws-takeover-race");
    await fs.mkdir(wsDir, { recursive: true });
    const paseo = createMockPaseo({
      "ws-race": { workspaceDirectory: wsDir, projectRootPath: wsDir },
    });

    const runWrap = async (
      wrap: readonly string[],
      env: NodeJS.ProcessEnv,
    ): Promise<{ code: number; stderr: string }> => {
      const [executable, ...wrapArgs] = wrap;
      const child = spawn(executable, [...wrapArgs, "/bin/sh"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stderrChunks: Buffer[] = [];
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk);
      });
      return await new Promise<{ code: number; stderr: string }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) =>
          resolve({
            code: code ?? -1,
            stderr: Buffer.concat(stderrChunks).toString("utf8"),
          }),
        );
      });
    };

    // Case A: Sole eligible desktop renderer disconnects while createSessionReady awaits waitReady()
    const readyGate = {
      startedResolve: null as (() => void) | null,
      releaseResolve: null as (() => void) | null,
    };
    const waitReadyStarted = new Promise<void>((resolve) => {
      readyGate.startedResolve = resolve;
    });
    const waitReadyRelease = new Promise<void>((resolve) => {
      readyGate.releaseResolve = resolve;
    });

    const harnessA = createMockPtyHarness({
      autoExitOnKill: true,
      waitReadyImpl: async () => {
        readyGate.startedResolve?.();
        await waitReadyRelease;
      },
    });
    const managerA = new SessionManager({
      spawner: harnessA.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });
    const mockA = createMockServerHarness({
      ...DEFAULT_GHOSTTY_SETTINGS,
      defaultShell: "/bin/sh",
      useGhosttyForPaseoTerminal: true,
    });
    const cleanupA = createServerPlugin(mockA.server, {
      sessionManager: managerA,
    });
    const launchSubA = mockA.subHandlers.get(launchEventsSub.name)!;
    const beforeHookA = mockA.hookHandlers.get("terminal.create.before")!;
    const receivedA: GhosttyLaunchEvent[] = [];
    const rendererCtrlA = new AbortController();
    const rendererDoneA = launchSubA(
      {
        workspaceIds: ["ws-race"],
        clientPlatform: "web",
        desktopRenderer: true,
        gpuSupported: true,
        canOpenPanel: true,
      },
      {
        paseo,
        push: async (ev) => {
          receivedA.push(ev as GhosttyLaunchEvent);
        },
        signal: rendererCtrlA.signal,
      },
    );
    try {
      const stagedA = (await beforeHookA(
        {
          request: {
            workspaceId: "ws-race",
            cwd: wsDir,
            source: "client",
            name: "Terminal",
            command: null,
            args: [],
            input: null,
            env: {},
          },
        },
        { paseo },
      )) as { wrap?: readonly string[] } | undefined;
      expect(stagedA?.wrap).toBeDefined();

      const wrapPromiseA = runWrap(stagedA!.wrap!, { ...process.env });
      await waitReadyStarted;
      // Disconnect sole eligible renderer mid-spawn before releasing waitReady!
      rendererCtrlA.abort();
      await expect(rendererDoneA).resolves.toBeUndefined();
      readyGate.releaseResolve?.();

      const resultA = await wrapPromiseA;
      expect(resultA.code).toBe(1);
      expect(resultA.stderr).toMatch(/NAK|rejected/i);
      expect(harnessA.spawned).toHaveLength(1);
      expect(harnessA.spawned[0].kills.length).toBeGreaterThan(0);
      expect(managerA.listSessions("ws-race")).toEqual([]);
      expect(receivedA).toHaveLength(0);
    } finally {
      rendererCtrlA.abort();
      readyGate.releaseResolve?.();
      await cleanupA();
    }

    // Case B: Server commit deadline expires while createSessionReady awaits slow waitReady()
    const harnessB = createMockPtyHarness({
      autoExitOnKill: true,
      waitReadyImpl: async () => {
        await new Promise((r) => setTimeout(r, 140));
      },
    });
    const managerB = new SessionManager({
      spawner: harnessB.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });
    const mockB = createMockServerHarness({
      ...DEFAULT_GHOSTTY_SETTINGS,
      defaultShell: "/bin/sh",
      useGhosttyForPaseoTerminal: true,
    });
    const cleanupB = createServerPlugin(mockB.server, {
      sessionManager: managerB,
      takeoverCommitDeadlineMs: 80,
    });
    const launchSubB = mockB.subHandlers.get(launchEventsSub.name)!;
    const beforeHookB = mockB.hookHandlers.get("terminal.create.before")!;
    const receivedB: GhosttyLaunchEvent[] = [];
    const rendererCtrlB = new AbortController();
    const rendererDoneB = launchSubB(
      {
        workspaceIds: ["ws-race"],
        clientPlatform: "web",
        desktopRenderer: true,
        gpuSupported: true,
        canOpenPanel: true,
      },
      {
        paseo,
        push: async (ev) => {
          receivedB.push(ev as GhosttyLaunchEvent);
        },
        signal: rendererCtrlB.signal,
      },
    );
    try {
      const stagedB = (await beforeHookB(
        {
          request: {
            workspaceId: "ws-race",
            cwd: wsDir,
            source: "client",
            name: "Terminal",
            command: null,
            args: [],
            input: null,
            env: {},
          },
        },
        { paseo },
      )) as { wrap?: readonly string[] } | undefined;
      expect(stagedB?.wrap).toBeDefined();

      const resultB = await runWrap(stagedB!.wrap!, { ...process.env });
      expect(resultB.code).toBe(1);
      expect(resultB.stderr).toMatch(/NAK|rejected|closed|timed out/i);
      expect(harnessB.spawned).toHaveLength(1);
      expect(harnessB.spawned[0].kills.length).toBeGreaterThan(0);
      expect(managerB.listSessions("ws-race")).toEqual([]);
      expect(receivedB).toHaveLength(0);

      rendererCtrlB.abort();
      await expect(rendererDoneB).resolves.toBeUndefined();
    } finally {
      rendererCtrlB.abort();
      await cleanupB();
    }
  });

  it("commits irreversibly once 0x06 ACK succeeds and replays committed launch on renderer reconnect (R3-H3)", async () => {
    const wsDir = path.join(tmpDir, "ws-r3-h3");
    await fs.mkdir(wsDir, { recursive: true });
    const paseo = createMockPaseo({
      "ws-h3": { workspaceDirectory: wsDir, projectRootPath: wsDir },
    });

    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });
    const coordinator = new LaunchCoordinator();
    const mock = createMockServerHarness({
      ...DEFAULT_GHOSTTY_SETTINGS,
      defaultShell: "/bin/sh",
      useGhosttyForPaseoTerminal: true,
    });
    const cleanup = createServerPlugin(mock.server, {
      sessionManager: manager,
      launchCoordinator: coordinator,
    });

    const launchSub = mock.subHandlers.get(launchEventsSub.name)!;
    const beforeHook = mock.hookHandlers.get("terminal.create.before")!;
    const claimHandler = mock.rpcHandlers.get(claimLaunchRequestRpc.name)!;
    const initialCtrl = new AbortController();
    const initialDone = launchSub(
      {
        workspaceIds: ["ws-h3"],
        clientPlatform: "web",
        desktopRenderer: true,
        gpuSupported: true,
        canOpenPanel: true,
      },
      {
        paseo,
        push: async () => {
          // Simulate brief client disconnect right as commit finishes!
          initialCtrl.abort();
        },
        signal: initialCtrl.signal,
      },
    );

    try {
      const staged = (await beforeHook(
        {
          request: {
            workspaceId: "ws-h3",
            cwd: wsDir,
            source: "client",
            name: "Terminal",
            command: null,
            args: [],
            input: null,
            env: {},
          },
        },
        { paseo },
      )) as { wrap?: readonly string[] } | undefined;
      expect(staged?.wrap).toBeDefined();

      const [executable, ...wrapArgs] = staged!.wrap!;
      const wrapExit = await new Promise<number>((resolve, reject) => {
        const child = spawn(executable, [...wrapArgs, "/bin/sh"], {
          env: { ...process.env },
          stdio: ["ignore", "pipe", "pipe"],
        });
        child.once("error", reject);
        child.once("close", (code) => resolve(code ?? -1));
      });
      expect(wrapExit).toBe(0);
      await expect(initialDone).resolves.toBeUndefined();

      // Committed PTY MUST stay alive even though initial subscriber disconnected right at commit
      expect(harness.spawned).toHaveLength(1);
      expect(harness.spawned[0].kills).toHaveLength(0);
      expect(manager.listSessions("ws-h3")).toHaveLength(1);

      // Reconnecting app-lifetime launchEventsSub immediately replays the unleased committed launch!
      const replayed: GhosttyLaunchEvent[] = [];
      const reconnectCtrl = new AbortController();
      const reconnectDone = launchSub(
        {
          workspaceIds: ["ws-h3"],
          clientPlatform: "web",
          desktopRenderer: true,
          gpuSupported: true,
          canOpenPanel: true,
        },
        {
          paseo,
          push: async (ev) => {
            replayed.push(ev as GhosttyLaunchEvent);
          },
          signal: reconnectCtrl.signal,
        },
      );
      await flushMicrotasks();
      expect(replayed).toHaveLength(1);
      expect(replayed[0].workspaceId).toBe("ws-h3");
      expect(replayed[0].reason).toBe("launch");

      const claimed = (await claimHandler(
        { workspaceId: "ws-h3", requestId: replayed[0].requestId },
        { paseo },
      )) as { launch: GhosttyLaunchEvent | null; claimId: string | null };
      expect(claimed.launch?.sessionId).toBe(replayed[0].sessionId);

      reconnectCtrl.abort();
      await expect(reconnectDone).resolves.toBeUndefined();
    } finally {
      initialCtrl.abort();
      await cleanup();
    }
  });

  it("reaps only ownerPanelId-matched unreserved 0-viewer unwatched workspace PTYs via ghostty.sessions.cleanup-detached while protecting sibling panels, watchers, 15s reservations, active viewers, excludeSessionIds, pending launches, and other workspaces (Bug #230, R2-H3, R3-H1)", async () => {
    const wsDirA = path.join(tmpDir, "ws-clean-a");
    const wsDirB = path.join(tmpDir, "ws-clean-b");
    await Promise.all([
      fs.mkdir(wsDirA, { recursive: true }),
      fs.mkdir(wsDirB, { recursive: true }),
    ]);

    const paseo = createMockPaseo({
      "ws-clean-a": { workspaceDirectory: wsDirA, projectRootPath: wsDirA },
      "ws-clean-b": { workspaceDirectory: wsDirB, projectRootPath: wsDirB },
    });

    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const manager = new SessionManager({
      spawner: harness.spawner,
      detachedSessionTtlMs: Number.POSITIVE_INFINITY,
    });
    const coordinator = new LaunchCoordinator();
    const mock = createMockServerHarness({
      ...DEFAULT_GHOSTTY_SETTINGS,
      defaultShell: "/bin/sh",
    });

    const cleanup = createServerPlugin(mock.server, {
      sessionManager: manager,
      launchCoordinator: coordinator,
    });

    const createHandler = mock.rpcHandlers.get(createSessionRpc.name)!;
    const getHandler = mock.rpcHandlers.get(getSessionRpc.name)!;
    const claimHandler = mock.rpcHandlers.get(claimLaunchRequestRpc.name)!;
    const ackHandler = mock.rpcHandlers.get(ackLaunchRequestRpc.name)!;
    const cleanupDetachedHandler = mock.rpcHandlers.get(cleanupDetachedSessionsRpc.name)!;
    const outputSubHandler = mock.subHandlers.get(sessionOutputSub.name)!;
    const wsSessionsSubHandler = mock.subHandlers.get(workspaceSessionsSub.name)!;

    const attachAndDetachOnce = async (sessionId: string): Promise<void> => {
      const ctrl = new AbortController();
      const done = outputSubHandler(
        { sessionId, fromOffset: 0 },
        { paseo, push: async () => {}, signal: ctrl.signal },
      );
      await flushMicrotasks();
      ctrl.abort();
      await expect(done).resolves.toBeUndefined();
    };

    try {
      const orphan1 = (await createHandler(
        { workspaceId: "ws-clean-a", cols: 80, rows: 24, ownerPanelId: "panel-fresh" },
        { paseo },
      )) as { sessionId: string; cwd: string; shell: string; backend: "node-pty" | "python-pty"; createdAt: number };
      const orphan2 = (await createHandler(
        { workspaceId: "ws-clean-a", cols: 80, rows: 24, ownerPanelId: "panel-fresh" },
        { paseo },
      )) as { sessionId: string };
      const siblingEvicted = (await createHandler(
        { workspaceId: "ws-clean-a", cols: 80, rows: 24, ownerPanelId: "panel-evicted-2" },
        { paseo },
      )) as { sessionId: string };
      const takeoverOwned = (await createHandler(
        { workspaceId: "ws-clean-a", cols: 80, rows: 24 },
        { paseo },
      )) as { sessionId: string; cwd: string; shell: string; backend: "node-pty" | "python-pty"; createdAt: number };
      const newlyReserved = (await createHandler(
        { workspaceId: "ws-clean-a", cols: 80, rows: 24, ownerPanelId: "panel-fresh" },
        { paseo },
      )) as { sessionId: string };
      const activeViewed = (await createHandler(
        { workspaceId: "ws-clean-a", cols: 80, rows: 24, ownerPanelId: "panel-fresh" },
        { paseo },
      )) as { sessionId: string };
      const explicitlyExcluded = (await createHandler(
        { workspaceId: "ws-clean-a", cols: 80, rows: 24, ownerPanelId: "panel-fresh" },
        { paseo },
      )) as { sessionId: string };
      const pendingIntercepted = (await createHandler(
        { workspaceId: "ws-clean-a", cols: 80, rows: 24, ownerPanelId: "panel-fresh" },
        { paseo },
      )) as { sessionId: string; cwd: string; shell: string; backend: "node-pty" | "python-pty"; createdAt: number };
      const otherWorkspaceSession = (await createHandler(
        { workspaceId: "ws-clean-b", cols: 80, rows: 24, ownerPanelId: "panel-fresh" },
        { paseo },
      )) as { sessionId: string };

      // R3-H1: Tag `takeoverOwned` with ownerPanelId="panel-fresh" via ackLaunchRequestRpc("attached")!
      coordinator.publishLaunch({
        requestId: "req-takeover-owned",
        workspaceId: "ws-clean-a",
        sessionId: takeoverOwned.sessionId,
        title: "Takeover Owned",
        shell: takeoverOwned.shell,
        cwd: takeoverOwned.cwd,
        backend: takeoverOwned.backend,
        createdAt: takeoverOwned.createdAt,
        source: "paseo-terminal",
      });
      const takeoverClaim = (await claimHandler(
        { workspaceId: "ws-clean-a", requestId: "req-takeover-owned" },
        { paseo },
      )) as { launch: GhosttyLaunchEvent | null; claimId: string | null };
      expect(takeoverClaim.claimId).not.toBeNull();
      expect(
        await ackHandler(
          {
            workspaceId: "ws-clean-a",
            requestId: "req-takeover-owned",
            claimId: takeoverClaim.claimId!,
            outcome: "attached",
            ownerPanelId: "panel-fresh",
          },
          { paseo },
        ),
      ).toEqual({ ok: true });
      expect(manager.getSessionOwnerPanel(takeoverOwned.sessionId)).toBe("panel-fresh");

      // Register `pendingIntercepted` in LaunchCoordinator (simulating an in-flight Paseo Terminal takeover!)
      coordinator.publishLaunch({
        requestId: "req-inflight-1",
        workspaceId: "ws-clean-a",
        sessionId: pendingIntercepted.sessionId,
        title: "Claude Limited",
        shell: pendingIntercepted.shell,
        cwd: pendingIntercepted.cwd,
        backend: pendingIntercepted.backend,
        createdAt: pendingIntercepted.createdAt,
        source: "paseo-terminal",
      });
      expect(coordinator.getPendingSessionIds("ws-clean-a")).toEqual([
        pendingIntercepted.sessionId,
      ]);

      // R2-H3: Brand-new unattached sessions are all within their 15s reservation window -> closedCount: 0!
      expect(
        await cleanupDetachedHandler(
          { workspaceId: "ws-clean-a", excludeSessionIds: [], ownerPanelId: "panel-fresh" },
          { paseo },
        ),
      ).toEqual({ ok: true, closedCount: 0 });

      // Clear initial 15s reservation on orphan1, orphan2, siblingEvicted, takeoverOwned,
      // explicitlyExcluded, and pendingIntercepted (leaving newlyReserved unattached!)
      await attachAndDetachOnce(orphan1.sessionId);
      await attachAndDetachOnce(orphan2.sessionId);
      await attachAndDetachOnce(siblingEvicted.sessionId);
      await attachAndDetachOnce(takeoverOwned.sessionId);
      await attachAndDetachOnce(explicitlyExcluded.sessionId);
      await attachAndDetachOnce(pendingIntercepted.sessionId);

      // Attach an active viewer to `activeViewed`
      const viewerCtrl = new AbortController();
      const viewerDone = outputSubHandler(
        { sessionId: activeViewed.sessionId, fromOffset: 0 },
        { paseo, push: async () => {}, signal: viewerCtrl.signal },
      );
      await flushMicrotasks();

      // R2-H3: While an active workspaceSessionsSub watcher exists for ws-clean-a, cleanup MUST return 0!
      const wsWatcherCtrl = new AbortController();
      const wsWatcherDone = wsSessionsSubHandler(
        { workspaceId: "ws-clean-a" },
        { paseo, push: async () => {}, signal: wsWatcherCtrl.signal },
      );
      await flushMicrotasks();
      expect(
        await cleanupDetachedHandler(
          {
            workspaceId: "ws-clean-a",
            excludeSessionIds: [explicitlyExcluded.sessionId],
            ownerPanelId: "panel-fresh",
          },
          { paseo },
        ),
      ).toEqual({ ok: true, closedCount: 0 });

      // Abort the workspace watcher -> now unwatched, panel-scoped cleanup for "panel-fresh" reaps
      // ONLY orphan1, orphan2, and takeoverOwned (3), sparing siblingEvicted ("panel-evicted-2")!
      wsWatcherCtrl.abort();
      await expect(wsWatcherDone).resolves.toBeUndefined();

      const cleanupResult = (await cleanupDetachedHandler(
        {
          workspaceId: "ws-clean-a",
          excludeSessionIds: [explicitlyExcluded.sessionId],
          ownerPanelId: "panel-fresh",
        },
        { paseo },
      )) as { ok: boolean; closedCount: number };

      expect(cleanupResult).toEqual({ ok: true, closedCount: 3 });

      // orphan1, orphan2, and takeoverOwned were terminated
      expect(await getHandler({ sessionId: orphan1.sessionId }, { paseo })).toMatchObject({
        exists: false,
      });
      expect(await getHandler({ sessionId: orphan2.sessionId }, { paseo })).toMatchObject({
        exists: false,
      });
      expect(await getHandler({ sessionId: takeoverOwned.sessionId }, { paseo })).toMatchObject({
        exists: false,
      });

      // siblingEvicted, newlyReserved, activeViewed, explicitlyExcluded, pendingIntercepted, and otherWorkspaceSession ALL survived!
      expect(await getHandler({ sessionId: siblingEvicted.sessionId }, { paseo })).toMatchObject({
        exists: true,
        alive: true,
      });
      expect(await getHandler({ sessionId: newlyReserved.sessionId }, { paseo })).toMatchObject({
        exists: true,
        alive: true,
      });
      expect(await getHandler({ sessionId: activeViewed.sessionId }, { paseo })).toMatchObject({
        exists: true,
        alive: true,
      });
      expect(
        await getHandler({ sessionId: explicitlyExcluded.sessionId }, { paseo }),
      ).toMatchObject({
        exists: true,
        alive: true,
      });
      expect(
        await getHandler({ sessionId: pendingIntercepted.sessionId }, { paseo }),
      ).toMatchObject({
        exists: true,
        alive: true,
      });
      expect(
        await getHandler({ sessionId: otherWorkspaceSession.sessionId }, { paseo }),
      ).toMatchObject({
        exists: true,
        alive: true,
      });

      viewerCtrl.abort();
      await expect(viewerDone).resolves.toBeUndefined();
    } finally {
      await cleanup();
    }

    // Throws cleanly after plugin cleanup()
    expect(() =>
      cleanupDetachedHandler({ workspaceId: "ws-clean-a", excludeSessionIds: [] }, { paseo }),
    ).toThrow(/shutting down/i);
  });

  it("supports recoverable 2-phase confirm + idempotent attached lease settlement with bounded settledClaims and exposes ownerPanelId in listSessionsRpc (R4-H2 & R4-M2)", async () => {
    expect(DEFAULT_CONFIRM_LEASE_MS).toBe(30_000);
    expect(MAX_SETTLED_LAUNCH_CLAIMS).toBe(64);
    expect(DEFAULT_SETTLED_CLAIM_TTL_MS).toBe(60_000);

    // 1. Unit tests on LaunchCoordinator 2-phase "confirm" + idempotent "attached"
    let clock = 10_000;
    const coord = new LaunchCoordinator({
      maxPending: 16,
      ttlMs: 60_000,
      leaseMs: 10_000,
      now: () => clock,
    });
    const makeEv = (requestId: string, workspaceId = "ws-h2"): GhosttyLaunchEvent => ({
      requestId,
      workspaceId,
      sessionId: `sess-${requestId}`,
      title: `Tab ${requestId}`,
      shell: "/bin/sh",
      cwd: "/tmp",
      backend: "node-pty",
      createdAt: clock,
      source: "paseo-terminal",
    });

    coord.publishLaunch(makeEv("req-recover"));
    const claim1 = coord.claimLaunch("ws-h2", "req-recover");
    expect(claim1.launch?.requestId).toBe("req-recover");
    expect(claim1.claimId).toBeTruthy();

    // Phase 1: "confirm" validates active claimId and extends lease to 30s WITHOUT deleting from pending
    expect(
      coord.ackLaunchWithDetails("ws-h2", "req-recover", "wrong-claim", "confirm"),
    ).toEqual({ ok: false, sessionId: null });
    expect(
      coord.ackLaunchWithDetails("ws-h2", "req-recover", claim1.claimId!, "confirm"),
    ).toEqual({ ok: true, sessionId: "sess-req-recover" });
    expect(coord.pendingCount).toBe(1);

    // Still leased at +25s (beyond normal 10s leaseMs, within 30s confirm lease)
    clock += 25_000;
    expect(coord.claimLaunch("ws-h2", "req-recover")).toEqual({
      launch: null,
      claimId: null,
      hasActiveLeasedForWorkspace: true,
    });

    // Simulate panel crash before "attached": after 30s confirm lease expires (+5_001ms),
    // entry is STILL in pending and recoverable by a fresh claim!
    clock += 5_001;
    const claim2 = coord.claimLaunch("ws-h2", "req-recover");
    expect(claim2.launch?.requestId).toBe("req-recover");
    expect(claim2.claimId).toBeTruthy();
    expect(claim2.claimId).not.toBe(claim1.claimId);

    // Stale claim1 can no longer confirm or attach
    expect(
      coord.ackLaunchWithDetails("ws-h2", "req-recover", claim1.claimId!, "confirm"),
    ).toEqual({ ok: false, sessionId: null });
    expect(
      coord.ackLaunchWithDetails("ws-h2", "req-recover", claim1.claimId!, "attached"),
    ).toEqual({ ok: false, sessionId: null });

    // Phase 2: "attached" settles & deletes from pending and records in settledClaims
    expect(
      coord.ackLaunchWithDetails("ws-h2", "req-recover", claim2.claimId!, "attached"),
    ).toEqual({ ok: true, sessionId: "sess-req-recover" });
    expect(coord.pendingCount).toBe(0);

    // Dropped-response retry with matching (workspaceId, claimId) succeeds idempotently!
    expect(
      coord.ackLaunchWithDetails("ws-h2", "req-recover", claim2.claimId!, "attached"),
    ).toEqual({ ok: true, sessionId: "sess-req-recover" });

    // Wrong claimId, wrong workspaceId, or non-"attached" outcomes fail against settledClaims
    expect(
      coord.ackLaunchWithDetails("ws-h2", "req-recover", claim1.claimId!, "attached"),
    ).toEqual({ ok: false, sessionId: null });
    expect(
      coord.ackLaunchWithDetails("ws-other", "req-recover", claim2.claimId!, "attached"),
    ).toEqual({ ok: false, sessionId: null });
    expect(
      coord.ackLaunchWithDetails("ws-h2", "req-recover", claim2.claimId!, "confirm"),
    ).toEqual({ ok: false, sessionId: null });
    expect(
      coord.ackLaunchWithDetails("ws-h2", "req-recover", claim2.claimId!, "release"),
    ).toEqual({ ok: false, sessionId: null });

    // TTL expiry (60s): settledClaim expires after DEFAULT_SETTLED_CLAIM_TTL_MS
    clock += DEFAULT_SETTLED_CLAIM_TTL_MS;
    expect(
      coord.ackLaunchWithDetails("ws-h2", "req-recover", claim2.claimId!, "attached"),
    ).toEqual({ ok: false, sessionId: null });

    // Bounded capacity (MAX_SETTLED_LAUNCH_CLAIMS = 64): settling 65 claims evicts the oldest
    const settledIds: Array<{ reqId: string; claimId: string }> = [];
    for (let i = 0; i < MAX_SETTLED_LAUNCH_CLAIMS + 1; i++) {
      const reqId = `bounded-${i}`;
      coord.publishLaunch(makeEv(reqId));
      const c = coord.claimLaunch("ws-h2", reqId);
      expect(coord.ackLaunchWithDetails("ws-h2", reqId, c.claimId!, "attached").ok).toBe(true);
      settledIds.push({ reqId, claimId: c.claimId! });
    }
    // Entry 0 was evicted; entries 1 and 64 are still idempotently retryable
    expect(
      coord.ackLaunchWithDetails("ws-h2", settledIds[0]!.reqId, settledIds[0]!.claimId, "attached"),
    ).toEqual({ ok: false, sessionId: null });
    expect(
      coord.ackLaunchWithDetails("ws-h2", settledIds[1]!.reqId, settledIds[1]!.claimId, "attached"),
    ).toEqual({ ok: true, sessionId: `sess-${settledIds[1]!.reqId}` });
    expect(
      coord.ackLaunchWithDetails(
        "ws-h2",
        settledIds[MAX_SETTLED_LAUNCH_CLAIMS]!.reqId,
        settledIds[MAX_SETTLED_LAUNCH_CLAIMS]!.claimId,
        "attached",
      ),
    ).toEqual({ ok: true, sessionId: `sess-${settledIds[MAX_SETTLED_LAUNCH_CLAIMS]!.reqId}` });

    coord.dispose();

    // 2. End-to-end RPC wiring: ackLaunchRequestRpc confirm -> attached -> retry + listSessionsRpc ownerPanelId
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const sessionManager = new SessionManager({ spawner: harness.spawner });
    const mock = createMockServerHarness({
      ...DEFAULT_GHOSTTY_SETTINGS,
      defaultShell: "/bin/sh",
    });
    const launchCoord = new LaunchCoordinator();
    const cleanup = createServerPlugin(mock.server, {
      sessionManager,
      launchCoordinator: launchCoord,
      env: { PATH: "/usr/bin:/bin", HOME: os.tmpdir() },
    });
    const paseo = createMockPaseo({
      "ws-rpc-h2": { workspaceDirectory: os.tmpdir(), projectRootPath: os.tmpdir() },
    });
    try {
      const createHandler = mock.rpcHandlers.get(createSessionRpc.name)!;
      const listHandler = mock.rpcHandlers.get(listSessionsRpc.name)!;
      const claimHandler = mock.rpcHandlers.get(claimLaunchRequestRpc.name)!;
      const ackHandler = mock.rpcHandlers.get(ackLaunchRequestRpc.name)!;

      const created = (await createHandler(
        { workspaceId: "ws-rpc-h2", cols: 80, rows: 24 },
        { paseo },
      )) as { sessionId: string };

      launchCoord.publishLaunch({
        requestId: "rpc-req-1",
        workspaceId: "ws-rpc-h2",
        sessionId: created.sessionId,
        title: "Takeover",
        shell: "/bin/sh",
        cwd: os.tmpdir(),
        backend: "node-pty",
        createdAt: Date.now(),
        source: "paseo-terminal",
      });

      const claimed = (await claimHandler(
        { workspaceId: "ws-rpc-h2", requestId: "rpc-req-1" },
        { paseo },
      )) as { launch: GhosttyLaunchEvent | null; claimId: string | null };
      expect(claimed.launch?.requestId).toBe("rpc-req-1");

      // Phase 1 confirm keeps launch pending and does NOT prematurely set ownerPanelId
      expect(
        await ackHandler(
          {
            workspaceId: "ws-rpc-h2",
            requestId: "rpc-req-1",
            claimId: claimed.claimId!,
            outcome: "confirm",
            ownerPanelId: "terminal-7",
          },
          { paseo },
        ),
      ).toEqual({ ok: true });
      expect(launchCoord.pendingCount).toBe(1);
      const listedAfterConfirm = (await listHandler({ workspaceId: "ws-rpc-h2" }, { paseo })) as {
        sessions: Array<{ sessionId: string; ownerPanelId?: string | null }>;
      };
      expect(
        listedAfterConfirm.sessions.find((s) => s.sessionId === created.sessionId)?.ownerPanelId,
      ).toBeNull();

      // Phase 2 attached settles and tags ownerPanelId, visible via listSessionsRpc (R4-M2)
      expect(
        await ackHandler(
          {
            workspaceId: "ws-rpc-h2",
            requestId: "rpc-req-1",
            claimId: claimed.claimId!,
            outcome: "attached",
            ownerPanelId: "terminal-7",
          },
          { paseo },
        ),
      ).toEqual({ ok: true });
      expect(launchCoord.pendingCount).toBe(0);

      // Idempotent retry of attached succeeds
      expect(
        await ackHandler(
          {
            workspaceId: "ws-rpc-h2",
            requestId: "rpc-req-1",
            claimId: claimed.claimId!,
            outcome: "attached",
            ownerPanelId: "terminal-7",
          },
          { paseo },
        ),
      ).toEqual({ ok: true });

      const listed = (await listHandler({ workspaceId: "ws-rpc-h2" }, { paseo })) as {
        sessions: Array<{ sessionId: string; ownerPanelId?: string | null }>;
      };
      expect(listed.sessions.find((s) => s.sessionId === created.sessionId)?.ownerPanelId).toBe(
        "terminal-7",
      );
    } finally {
      await cleanup();
    }
  });

  it("ref-counts background sessions via sessionWatchSub with workspace isolation, detach/eviction immunity, live updates, and wires abortAttachmentUploadRpc & verifyLocalFileRpc.fullSha256 (R5-H1, R5-M5, R5-M7)", async () => {
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    let fakeNow = 1_000_000;
    const sessionManager = new SessionManager({
      spawner: harness.spawner,
      maxSessions: 3,
      detachedSessionTtlMs: 400,
      unwatchedDetachedSessionTtlMs: 400,
      sessionReservationMs: 0,
      minDetachedEvictionAgeMs: 0,
      now: () => fakeNow,
    });
    const mock = createMockServerHarness({
      ...DEFAULT_GHOSTTY_SETTINGS,
      defaultShell: "/bin/sh",
    });
    const cleanup = createServerPlugin(mock.server, {
      sessionManager,
      env: { PATH: "/usr/bin:/bin", HOME: os.tmpdir() },
    });
    const tmpVerifyDir = await fs.mkdtemp(path.join(os.tmpdir(), "ghostty-r5-rpc-"));
    const paseo = createMockPaseo({
      "ws-watch-a": { workspaceDirectory: tmpVerifyDir, projectRootPath: tmpVerifyDir },
      "ws-watch-b": { workspaceDirectory: tmpVerifyDir, projectRootPath: tmpVerifyDir },
    });

    try {
      const createHandler = mock.rpcHandlers.get(createSessionRpc.name)!;
      const cleanupDetachedHandler = mock.rpcHandlers.get(cleanupDetachedSessionsRpc.name)!;
      const watchHandler = mock.subHandlers.get(sessionWatchSub.name)!;
      const uploadHandler = mock.rpcHandlers.get(uploadAttachmentChunkRpc.name)!;
      const abortUploadHandler = mock.rpcHandlers.get(abortAttachmentUploadRpc.name)!;
      const verifyLocalHandler = mock.rpcHandlers.get(verifyLocalFileRpc.name)!;

      const s1 = (await createHandler(
        { workspaceId: "ws-watch-a", cols: 80, rows: 24 },
        { paseo },
      )) as { sessionId: string };
      const s2 = (await createHandler(
        { workspaceId: "ws-watch-a", cols: 80, rows: 24 },
        { paseo },
      )) as { sessionId: string };
      const sOther = (await createHandler(
        { workspaceId: "ws-watch-b", cols: 80, rows: 24 },
        { paseo },
      )) as { sessionId: string };

      const watchEvents: SessionWatchEvent[] = [];
      const watchCtrl = new AbortController();
      const watchPromise = watchHandler(
        {
          workspaceId: "ws-watch-a",
          sessionIds: [s1.sessionId, s2.sessionId, sOther.sessionId, "missing-session"],
        },
        {
          paseo,
          push: async (ev) => {
            watchEvents.push(ev as SessionWatchEvent);
          },
          signal: watchCtrl.signal,
        },
      );
      await flushMicrotasks(16);

      // Immediate snapshots: s1 & s2 exist in ws-watch-a; sOther (ws-watch-b) & missing-session report exists: false!
      expect(watchEvents).toHaveLength(4);
      expect(watchEvents[0]).toMatchObject({
        sessionId: s1.sessionId,
        exists: true,
        alive: true,
        exitCode: null,
      });
      expect(watchEvents[1]).toMatchObject({
        sessionId: s2.sessionId,
        exists: true,
        alive: true,
        exitCode: null,
      });
      expect(watchEvents[2]).toEqual({
        sessionId: sOther.sessionId,
        exists: false,
        alive: false,
        exitCode: null,
        title: null,
      });
      expect(watchEvents[3]).toEqual({
        sessionId: "missing-session",
        exists: false,
        alive: false,
        exitCode: null,
        title: null,
      });

      // Workspace isolation: watchRefs incremented ONLY on ws-watch-a sessions!
      expect(sessionManager.getSessionWatchRefCount(s1.sessionId)).toBe(1);
      expect(sessionManager.getSessionWatchRefCount(s2.sessionId)).toBe(1);
      expect(sessionManager.getSessionWatchRefCount(sOther.sessionId)).toBe(0);

      // Cleanup detached MUST NOT close watched sessions s1/s2!
      const cleanupRes = (await cleanupDetachedHandler(
        { workspaceId: "ws-watch-a", excludeSessionIds: [] },
        { paseo },
      )) as { ok: boolean; closedCount: number };
      expect(cleanupRes).toEqual({ ok: true, closedCount: 0 });

      // Wait past unwatchedDetachedSessionTtlMs (400ms) -> unwatched sOther is reaped, watched s1 & s2 survive!
      await new Promise((resolve) => setTimeout(resolve, 550));
      expect(sessionManager.getSession(s1.sessionId).exists).toBe(true);
      expect(sessionManager.getSession(s1.sessionId).alive).toBe(true);
      expect(sessionManager.getSession(s2.sessionId).exists).toBe(true);
      expect(sessionManager.getSession(s2.sessionId).alive).toBe(true);
      expect(sessionManager.getSession(sOther.sessionId).exists).toBe(false);

      // Admission eviction immunity: with maxSessions=3, fill slot 3 with s3 (watched via a 2nd watcher)
      // -> 4th create MUST reject instead of evicting any watched session!
      const s3 = (await createHandler(
        { workspaceId: "ws-watch-a", cols: 80, rows: 24 },
        { paseo },
      )) as { sessionId: string };
      const watchCtrl3 = new AbortController();
      const watchPromise3 = watchHandler(
        { workspaceId: "ws-watch-a", sessionIds: [s3.sessionId] },
        {
          paseo,
          push: async () => {},
          signal: watchCtrl3.signal,
        },
      );
      await flushMicrotasks(8);
      fakeNow += 60_000;
      await expect(
        createHandler({ workspaceId: "ws-watch-a", cols: 80, rows: 24 }, { paseo }),
      ).rejects.toThrow(/session limit reached/i);

      // Live updates: title change, PTY exit, and session close push cleanly to watcher!
      watchEvents.length = 0;
      expect(sessionManager.setSessionTitle(s1.sessionId, "Background Build")).toBe(true);
      await flushMicrotasks(8);
      expect(watchEvents).toContainEqual({
        sessionId: s1.sessionId,
        exists: true,
        alive: true,
        exitCode: null,
        title: "Background Build",
      });

      harness.spawned[0]!.emitExit(42);
      await flushMicrotasks(8);
      expect(watchEvents).toContainEqual({
        sessionId: s1.sessionId,
        exists: true,
        alive: false,
        exitCode: 42,
        title: "Background Build",
      });

      expect(sessionManager.close(s2.sessionId)).toBe(true);
      await flushMicrotasks(8);
      expect(watchEvents).toContainEqual({
        sessionId: s2.sessionId,
        exists: false,
        alive: false,
        exitCode: 0,
        title: null,
      });

      // Aborting watch drops watchRefs to 0 and re-arms detachTimer -> s3 is reaped after 400ms!
      watchCtrl.abort();
      watchCtrl3.abort();
      await Promise.all([watchPromise, watchPromise3]);
      expect(sessionManager.getSessionWatchRefCount(s3.sessionId)).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 550));
      expect(sessionManager.getSession(s3.sessionId).exists).toBe(false);

      // End-to-end RPC wiring for abortAttachmentUploadRpc (R5-M5)
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const partFrame = encodeAttachmentChunkFrame(
        {
          uploadId: "rpc_abort_00001",
          ownerToken: "tok-owner-1",
          fileName: "abort-me.png",
          mimeType: "image/png",
          totalSize: 24,
          offset: 0,
          isFinal: false,
        },
        pngBytes,
      );
      expect(await uploadHandler(partFrame, { paseo })).toMatchObject({ ok: true, completed: false });
      expect(
        await abortUploadHandler(
          { uploadId: "rpc_abort_00001", ownerToken: "tok-wrong" },
          { paseo },
        ),
      ).toEqual({ ok: false });
      expect(
        await abortUploadHandler(
          { uploadId: "rpc_abort_00001", ownerToken: "tok-owner-1" },
          { paseo },
        ),
      ).toEqual({ ok: true });
      expect(
        await abortUploadHandler(
          { uploadId: "rpc_abort_00001", ownerToken: "tok-owner-1" },
          { paseo },
        ),
      ).toEqual({ ok: false });

      // End-to-end RPC wiring for verifyLocalFileRpc.fullSha256 (R5-M7)
      const bigFile = path.join(tmpVerifyDir, "full-hash-check.bin");
      const bigBuf = new Uint8Array(72 * 1024).fill(0x33);
      bigBuf[70_000] = 0x77;
      await fs.writeFile(bigFile, bigBuf);
      const exactSha = crypto.createHash("sha256").update(bigBuf).digest("hex");
      const badSha = "0".repeat(64);
      expect(
        await verifyLocalHandler(
          { filePath: bigFile, expectedSize: bigBuf.byteLength, fullSha256: exactSha },
          { paseo },
        ),
      ).toEqual({ exists: true, normalizedPath: await fs.realpath(bigFile) });
      expect(
        await verifyLocalHandler(
          { filePath: bigFile, expectedSize: bigBuf.byteLength, fullSha256: badSha },
          { paseo },
        ),
      ).toEqual({ exists: false, normalizedPath: null });
    } finally {
      await cleanup();
      await fs.rm(tmpVerifyDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "preserves explicit or intentionally unset PWD in PYTHON_PTY_BRIDGE when authoritativeEnv is provided (R5-L5)",
    async () => {
      const targetDir = await fs.mkdtemp(path.join(os.tmpdir(), "ghostty-r5-l5-cwd-"));
      const realTargetDir = await fs.realpath(targetDir);
      const pythonBin = resolveTrustedPythonBinary();
      const probeScript =
        "import json, os; print('PROBE:' + json.dumps({'cwd': os.getcwd(), 'pwd': os.environ.get('PWD'), 'flag': os.environ.get('__PASEO_GHOSTTY_PRESERVE_AUTHORITATIVE_ENV__')}))";

      const runProbe = async (authoritativeEnv?: Readonly<Record<string, string>>) => {
        const proc = spawnPythonPty({
          shell: "/bin/sh",
          command: pythonBin,
          args: ["-I", "-S", "-c", probeScript],
          cwd: targetDir,
          cols: 80,
          rows: 24,
          authoritativeEnv,
        });
        let output = "";
        proc.onData((chunk) => {
          output += textDecoder.decode(chunk);
        });
        await proc.waitReady?.(3000);
        const exitCode = await new Promise<number>((resolve) => {
          proc.onExit(resolve);
        });
        expect(exitCode).toBe(0);
        const match = /PROBE:(\{[^\r\n]+\})/.exec(output);
        expect(match).not.toBeNull();
        return JSON.parse(match![1]!) as { cwd: string; pwd: string | null; flag: string | null };
      };

      try {
        // 1. Explicit PWD in authoritativeEnv is preserved verbatim (never overwritten by chdir)
        const withCustomPwd = await runProbe({
          PATH: "/usr/bin:/bin",
          PWD: "/custom/authoritative/pwd",
        });
        expect(withCustomPwd).toEqual({
          cwd: realTargetDir,
          pwd: "/custom/authoritative/pwd",
          flag: null,
        });

        // 2. Intentionally unset PWD in authoritativeEnv stays unset (null)
        const withUnsetPwd = await runProbe({
          PATH: "/usr/bin:/bin",
        });
        expect(withUnsetPwd).toEqual({
          cwd: realTargetDir,
          pwd: null,
          flag: null,
        });

        // 3. Normal non-authoritative spawn still sets PWD to targetDir
        const normalSpawn = await runProbe(undefined);
        expect(normalSpawn).toEqual({
          cwd: realTargetDir,
          pwd: targetDir,
          flag: null,
        });
      } finally {
        await fs.rm(targetDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it.skipIf(process.platform === "win32")(
    "completes full terminal.create.before native wrapper lifecycle for interactive shell takeover and settles launch idempotently (R5-L3 & R5-M2)",
    async () => {
      const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "ghostty-r5-l3-"));
      const harness = createMockPtyHarness({ autoExitOnKill: true });
      const sessionManager = new SessionManager({ spawner: harness.spawner });
      const launchCoord = new LaunchCoordinator();
      const mock = createMockServerHarness({
        ...DEFAULT_GHOSTTY_SETTINGS,
        useGhosttyForPaseoTerminal: true,
        defaultShell: "/bin/sh",
      });
      const cleanup = createServerPlugin(mock.server, {
        sessionManager,
        launchCoordinator: launchCoord,
        env: { PATH: "/usr/bin:/bin", HOME: workDir },
      });
      const paseo = createMockPaseo({
        "ws-r5-l3": { workspaceDirectory: workDir, projectRootPath: workDir },
      });

      const receivedLaunches: GhosttyLaunchEvent[] = [];
      const subCtrl = new AbortController();
      let launchSubPromise: Promise<unknown> | void = undefined;
      try {
        const launchSub = mock.subHandlers.get(launchEventsSub.name)!;
        const claimHandler = mock.rpcHandlers.get(claimLaunchRequestRpc.name)!;
        const ackHandler = mock.rpcHandlers.get(ackLaunchRequestRpc.name)!;
        const beforeHook = mock.hookHandlers.get("terminal.create.before")!;

        launchSubPromise = launchSub(
          {
            workspaceId: "ws-r5-l3",
            clientPlatform: "web",
            desktopRenderer: true,
            gpuSupported: true,
            canOpenPanel: true,
          },
          {
            paseo,
            push: async (ev) => {
              receivedLaunches.push(ev as GhosttyLaunchEvent);
            },
            signal: subCtrl.signal,
          },
        );

        const wrapped = (await beforeHook(
          {
            request: {
              workspaceId: "ws-r5-l3",
              cwd: workDir,
              name: "Shell",
              command: null,
              args: [],
              env: { CUSTOM_SHELL_TAG: "r5-l3" },
              source: "client",
            },
          },
          { paseo },
        )) as { wrap?: string[]; env?: Record<string, string> } | undefined;

        expect(wrapped?.wrap).toBeDefined();
        expect(harness.spawned).toHaveLength(0);
        expect(receivedLaunches).toHaveLength(0);

        // Execute Paseo's native wrap helper command -> commits over private IPC, spawns Ghostty PTY, exits 0!
        const [wrapExec, ...wrapArgs] = wrapped!.wrap!;
        const childEnv: NodeJS.ProcessEnv = { ...process.env, ...(wrapped!.env ?? {}) };
        delete childEnv.ELECTRON_RUN_AS_NODE;
        const child = spawn(wrapExec, [...wrapArgs, "/bin/sh"], {
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const stderrChunks: Buffer[] = [];
        child.stderr?.on("data", (buf: Buffer) => stderrChunks.push(buf));
        const exitCode = await new Promise<number>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", (code) => resolve(code ?? -1));
        });
        expect(exitCode).toBe(0);
        expect(Buffer.concat(stderrChunks).toString("utf8")).toBe("");

        expect(harness.spawned).toHaveLength(1);
        expect(harness.spawned[0]!.options.authoritativeEnv?.CUSTOM_SHELL_TAG).toBe("r5-l3");
        await flushMicrotasks();
        expect(receivedLaunches).toHaveLength(1);
        const launch = receivedLaunches[0]!;
        expect(launch.workspaceId).toBe("ws-r5-l3");
        expect(launch.source).toBe("paseo-terminal");

        // Claim -> confirm -> attached -> idempotent attached retry -> post-settlement release rejected (R5-M2)
        const claimed = (await claimHandler(
          { workspaceId: "ws-r5-l3", requestId: launch.requestId },
          { paseo },
        )) as { launch: GhosttyLaunchEvent | null; claimId: string | null };
        expect(claimed.launch?.requestId).toBe(launch.requestId);
        expect(claimed.claimId).toBeTruthy();

        expect(
          await ackHandler(
            {
              workspaceId: "ws-r5-l3",
              requestId: launch.requestId,
              claimId: claimed.claimId!,
              outcome: "confirm",
            },
            { paseo },
          ),
        ).toEqual({ ok: true });
        expect(
          await ackHandler(
            {
              workspaceId: "ws-r5-l3",
              requestId: launch.requestId,
              claimId: claimed.claimId!,
              outcome: "attached",
              ownerPanelId: "panel-l3",
            },
            { paseo },
          ),
        ).toEqual({ ok: true });
        expect(
          await ackHandler(
            {
              workspaceId: "ws-r5-l3",
              requestId: launch.requestId,
              claimId: claimed.claimId!,
              outcome: "attached",
              ownerPanelId: "panel-l3",
            },
            { paseo },
          ),
        ).toEqual({ ok: true });
        expect(
          await ackHandler(
            {
              workspaceId: "ws-r5-l3",
              requestId: launch.requestId,
              claimId: claimed.claimId!,
              outcome: "release",
            },
            { paseo },
          ),
        ).toEqual({ ok: false });
      } finally {
        subCtrl.abort();
        await launchSubPromise;
        await cleanup();
        await fs.rm(workDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it("protects detached sessions across detach-TTL, 30s admission eviction, and workspace cleanup via durable per-tab ownership leases (R6-H1)", async () => {
    expect(DEFAULT_TAB_OWNERSHIP_LEASE_TTL_MS).toBe(15 * 60 * 1000);
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "ghostty-r6-h1-"));
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const sessionManager = new SessionManager({
      spawner: harness.spawner,
      maxSessions: 2,
      detachedSessionTtlMs: 300,
      minDetachedEvictionAgeMs: 0,
      sessionReservationMs: 0,
    });
    const mock = createMockServerHarness({
      ...DEFAULT_GHOSTTY_SETTINGS,
      defaultShell: "/bin/sh",
    });
    const cleanup = createServerPlugin(mock.server, {
      sessionManager,
      env: { PATH: "/usr/bin:/bin", HOME: workDir },
    });
    const paseo = createMockPaseo({
      "ws-lease-1": { workspaceDirectory: workDir, projectRootPath: workDir },
      "ws-lease-2": { workspaceDirectory: workDir, projectRootPath: workDir },
    });

    try {
      const createHandler = mock.rpcHandlers.get(createSessionRpc.name)!;
      const renewHandler = mock.rpcHandlers.get(renewTabOwnershipRpc.name)!;
      const releaseHandler = mock.rpcHandlers.get(releaseTabOwnershipRpc.name)!;
      const cleanupDetachedHandler = mock.rpcHandlers.get(cleanupDetachedSessionsRpc.name)!;

      // 1. Create 2 sessions in ws-lease-1 (at maxSessions=2) and lease BOTH via renewTabOwnershipRpc
      const s1 = (await createHandler(
        { workspaceId: "ws-lease-1", cols: 80, rows: 24 },
        { paseo },
      )) as { sessionId: string };
      const s2 = (await createHandler(
        { workspaceId: "ws-lease-1", cols: 80, rows: 24 },
        { paseo },
      )) as { sessionId: string };

      const renewed = (await renewHandler(
        {
          workspaceId: "ws-lease-1",
          tabId: "tab-main-1",
          sessionIds: [s1.sessionId, s2.sessionId, "nonexistent-session"],
          ttlMs: 60_000,
        },
        { paseo },
      )) as { ok: boolean; leasedSessionIds: string[] };
      expect(renewed).toEqual({ ok: true, leasedSessionIds: [s1.sessionId, s2.sessionId] });
      expect(sessionManager.hasActiveTabLease(s1.sessionId)).toBe(true);
      expect(sessionManager.hasActiveTabLease(s2.sessionId)).toBe(true);
      expect(sessionManager.getActiveTabLeaseCount()).toBe(1);

      // Workspace isolation: ws-lease-2 CANNOT lease sessions belonging to ws-lease-1!
      const crossWs = (await renewHandler(
        {
          workspaceId: "ws-lease-2",
          tabId: "tab-evil",
          sessionIds: [s1.sessionId],
          ttlMs: 60_000,
        },
        { paseo },
      )) as { ok: boolean; leasedSessionIds: string[] };
      expect(crossWs).toEqual({ ok: true, leasedSessionIds: [] });

      // 2. Wait PAST detachedSessionTtlMs (300ms) with ZERO subscribers and ZERO watchers ->
      //    BOTH leased sessions MUST remain alive!
      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(sessionManager.getSession(s1.sessionId).exists).toBe(true);
      expect(sessionManager.getSession(s2.sessionId).exists).toBe(true);

      // 3. cleanupDetachedSessionsRpc MUST NOT close leased sessions
      expect(
        await cleanupDetachedHandler({ workspaceId: "ws-lease-1" }, { paseo }),
      ).toEqual({ ok: true, closedCount: 0 });
      expect(sessionManager.getSession(s1.sessionId).exists).toBe(true);
      expect(sessionManager.getSession(s2.sessionId).exists).toBe(true);

      // 4. Admission eviction (at maxSessions=2, minDetachedEvictionAgeMs=0) MUST refuse to evict leased sessions!
      await expect(
        createHandler({ workspaceId: "ws-lease-2", cols: 80, rows: 24 }, { paseo }),
      ).rejects.toThrow(/session limit reached/i);

      // 5. Dropping s2 from renewTabOwnershipRpc re-arms s2's detachTimer while s1 stays protected!
      const narrowed = (await renewHandler(
        {
          workspaceId: "ws-lease-1",
          tabId: "tab-main-1",
          sessionIds: [s1.sessionId],
          ttlMs: 60_000,
        },
        { paseo },
      )) as { ok: boolean; leasedSessionIds: string[] };
      expect(narrowed).toEqual({ ok: true, leasedSessionIds: [s1.sessionId] });
      expect(sessionManager.hasActiveTabLease(s1.sessionId)).toBe(true);
      expect(sessionManager.hasActiveTabLease(s2.sessionId)).toBe(false);

      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(sessionManager.getSession(s1.sessionId).exists).toBe(true);
      expect(sessionManager.getSession(s2.sessionId).exists).toBe(false);

      // 6. Explicit releaseTabOwnershipRpc releases s1 and re-arms its detachTimer -> reaped!
      expect(
        await releaseHandler(
          { workspaceId: "ws-lease-1", tabId: "tab-main-1" },
          { paseo },
        ),
      ).toEqual({ ok: true });
      expect(sessionManager.hasActiveTabLease(s1.sessionId)).toBe(false);
      expect(sessionManager.getActiveTabLeaseCount()).toBe(0);

      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(sessionManager.getSession(s1.sessionId).exists).toBe(false);

      // 7. Automatic TTL expiry of a tab lease re-arms detachTimer and reaps the session!
      const s3 = (await createHandler(
        { workspaceId: "ws-lease-1", cols: 80, rows: 24 },
        { paseo },
      )) as { sessionId: string };
      expect(
        sessionManager.renewTabOwnership("ws-lease-1", "tab-short-ttl", [s3.sessionId], 150),
      ).toEqual({ ok: true, leasedSessionIds: [s3.sessionId] });
      expect(sessionManager.hasActiveTabLease(s3.sessionId)).toBe(true);

      // Wait past lease TTL (150ms) + detach TTL (300ms) -> reaped automatically!
      await new Promise((resolve) => setTimeout(resolve, 650));
      expect(sessionManager.hasActiveTabLease(s3.sessionId)).toBe(false);
      expect(sessionManager.getSession(s3.sessionId).exists).toBe(false);
    } finally {
      await cleanup();
      await fs.rm(workDir, { recursive: true, force: true });
    }
  });

  it("computes deterministic daemonNamespace across listSessionsRpc & listTerminalProfilesRpc and wires releaseFontTransferRpc & transferToken (R6-M16 & R6-M9)", async () => {
    // 1. computeDaemonNamespace determinism & sensitivity to host/home/PASEO_CONFIG_DIR
    const nsA1 = computeDaemonNamespace({
      hostname: "dev-mac-1",
      homeDir: "/Users/alice",
      env: {},
    });
    const nsA2 = computeDaemonNamespace({
      hostname: "dev-mac-1",
      homeDir: "/Users/alice",
      env: {},
    });
    const nsDiffHost = computeDaemonNamespace({
      hostname: "dev-mac-2",
      homeDir: "/Users/alice",
      env: {},
    });
    const nsDiffConfig = computeDaemonNamespace({
      hostname: "dev-mac-1",
      homeDir: "/Users/alice",
      env: { PASEO_CONFIG_DIR: "/Users/alice/.paseo-staging" },
    });
    expect(nsA1).toMatch(/^[a-f0-9]{16}$/);
    expect(nsA1).toBe(nsA2);
    expect(nsDiffHost).not.toBe(nsA1);
    expect(nsDiffConfig).not.toBe(nsA1);

    // 2. Wire createServerPlugin with explicit daemonNamespace + stub fontDiscovery exposing transferToken
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "ghostty-r6-m16-"));
    const harness = createMockPtyHarness({ autoExitOnKill: true });
    const sessionManager = new SessionManager({ spawner: harness.spawner });
    const mock = createMockServerHarness({
      ...DEFAULT_GHOSTTY_SETTINGS,
      defaultShell: "/bin/sh",
    });

    const issuedTokens = new Set<string>();
    const observedChunkTokens: Array<string | undefined> = [];
    const fakeFontDiscovery = {
      listFontsWithDiagnostics: async () => ({ fonts: [], diagnostics: [] }),
      readFontById: async () => new Uint8Array([0, 1, 0, 0]),
      statFontTransfer: async (id: string, rev?: string) => {
        const tok = "0123456789abcdef0123456789abcdef";
        issuedTokens.add(tok);
        return {
          id,
          revision: rev ?? "1111222233334444",
          sizeBytes: 64,
          sha256: "a".repeat(64),
          sourceFormat: "ttc-extracted" as const,
          transferToken: tok,
        };
      },
      readFontChunk: async (
        _id: string,
        _rev: string | undefined,
        _off: number,
        len: number,
        transferToken?: string,
      ) => {
        observedChunkTokens.push(transferToken);
        return new Uint8Array(Math.min(len, 16));
      },
      releaseFontTransfer: (token: string) => issuedTokens.delete(token),
      dispose: async () => {},
    } as unknown as FontDiscoveryService;

    const cleanup = createServerPlugin(mock.server, {
      sessionManager,
      fontDiscovery: fakeFontDiscovery,
      daemonNamespace: "feedfacecafebeef",
      env: { PATH: "/usr/bin:/bin", HOME: workDir },
    });
    const paseo = createMockPaseo({
      "ws-ns": { workspaceDirectory: workDir, projectRootPath: workDir },
    });

    try {
      const listSessionsHandler = mock.rpcHandlers.get(listSessionsRpc.name)!;
      const listProfilesHandler = mock.rpcHandlers.get(listTerminalProfilesRpc.name)!;
      const statFontHandler = mock.rpcHandlers.get(statFontTransferRpc.name)!;
      const readChunkHandler = mock.rpcHandlers.get(readFontChunkRpc.name)!;
      const releaseFontHandler = mock.rpcHandlers.get(releaseFontTransferRpc.name)!;

      const sessionsOut = (await listSessionsHandler({}, { paseo })) as {
        sessions: unknown[];
        daemonNamespace?: string;
      };
      const profilesOut = (await listProfilesHandler({}, { paseo })) as {
        profiles: unknown[];
        daemonNamespace?: string;
      };
      expect(sessionsOut.daemonNamespace).toBe("feedfacecafebeef");
      expect(profilesOut.daemonNamespace).toBe("feedfacecafebeef");

      // R6-M9 RPC wiring: stat -> readChunk(transferToken) -> releaseFontTransferRpc
      const statOut = (await statFontHandler(
        { id: "a".repeat(24), revision: "1111222233334444" },
        { paseo },
      )) as { transferToken?: string };
      expect(statOut.transferToken).toBe("0123456789abcdef0123456789abcdef");

      await readChunkHandler(
        {
          id: "a".repeat(24),
          revision: "1111222233334444",
          offset: 0,
          length: 16,
          transferToken: statOut.transferToken,
        },
        { paseo },
      );
      expect(observedChunkTokens).toEqual(["0123456789abcdef0123456789abcdef"]);

      expect(
        await releaseFontHandler({ transferToken: statOut.transferToken! }, { paseo }),
      ).toEqual({ ok: true });
      expect(
        await releaseFontHandler({ transferToken: statOut.transferToken! }, { paseo }),
      ).toEqual({ ok: false });
    } finally {
      await cleanup();
      await fs.rm(workDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "executes real terminal.create.before wrapper child process end-to-end with a live Ghostty PTY, streams real shell output, and settles via 2-phase confirm -> attached (R6-L7)",
    async () => {
      const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "ghostty-r6-l7-live-"));
      // Real SessionManager using real Python PTY bridge (NO mocked PTY!)
      const sessionManager = new SessionManager({ spawner: spawnPythonPty });
      const launchCoord = new LaunchCoordinator();
      const mock = createMockServerHarness({
        ...DEFAULT_GHOSTTY_SETTINGS,
        useGhosttyForPaseoTerminal: true,
        defaultShell: "/bin/sh",
      });
      const cleanup = createServerPlugin(mock.server, {
        sessionManager,
        launchCoordinator: launchCoord,
        env: { PATH: "/usr/bin:/bin", HOME: workDir },
      });
      const paseo = createMockPaseo({
        "ws-r6-l7": { workspaceDirectory: workDir, projectRootPath: workDir },
      });

      const receivedLaunches: GhosttyLaunchEvent[] = [];
      const launchCtrl = new AbortController();
      const outputCtrl = new AbortController();
      let launchSubPromise: Promise<unknown> | void = undefined;
      let outputSubPromise: Promise<unknown> | void = undefined;

      try {
        const launchSub = mock.subHandlers.get(launchEventsSub.name)!;
        const outputSub = mock.subHandlers.get(sessionOutputSub.name)!;
        const writeHandler = mock.rpcHandlers.get(writeInputRpc.name)!;
        const listHandler = mock.rpcHandlers.get(listSessionsRpc.name)!;
        const claimHandler = mock.rpcHandlers.get(claimLaunchRequestRpc.name)!;
        const ackHandler = mock.rpcHandlers.get(ackLaunchRequestRpc.name)!;
        const beforeHook = mock.hookHandlers.get("terminal.create.before")!;

        launchSubPromise = launchSub(
          {
            workspaceId: "ws-r6-l7",
            clientPlatform: "web",
            desktopRenderer: true,
            gpuSupported: true,
            canOpenPanel: true,
          },
          {
            paseo,
            push: async (ev) => {
              receivedLaunches.push(ev as GhosttyLaunchEvent);
            },
            signal: launchCtrl.signal,
          },
        );

        // 1. Drive Paseo's terminal.create.before hook -> returns real native wrapper argv + private IPC env
        const wrapped = (await beforeHook(
          {
            request: {
              workspaceId: "ws-r6-l7",
              cwd: workDir,
              name: "Live Shell",
              command: null,
              args: [],
              env: { R6_L7_ENV_TOKEN: "LIVE_9421" },
              source: "client",
            },
          },
          { paseo },
        )) as { wrap?: string[]; env?: Record<string, string> } | undefined;

        expect(wrapped?.wrap).toBeDefined();
        expect(receivedLaunches).toHaveLength(0);

        // 2. Spawn the REAL wrapper child process exactly as Paseo daemon executes `request.wrap`
        const [wrapExec, ...wrapArgs] = wrapped!.wrap!;
        const childEnv: NodeJS.ProcessEnv = { ...process.env, ...(wrapped!.env ?? {}) };
        delete childEnv.ELECTRON_RUN_AS_NODE;
        const wrapperChild = spawn(wrapExec, [...wrapArgs, "/bin/sh"], {
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const stderrChunks: Buffer[] = [];
        wrapperChild.stderr?.on("data", (buf: Buffer) => stderrChunks.push(buf));
        const wrapperExitCode = await new Promise<number>((resolve, reject) => {
          wrapperChild.once("error", reject);
          wrapperChild.once("close", (code) => resolve(code ?? -1));
        });
        expect(wrapperExitCode).toBe(0);
        expect(Buffer.concat(stderrChunks).toString("utf8")).toBe("");

        // 3. Verify launch event was published and real live PTY session was spawned!
        const launchDeadline = Date.now() + 5_000;
        while (receivedLaunches.length === 0 && Date.now() < launchDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(receivedLaunches).toHaveLength(1);
        const launch = receivedLaunches[0]!;
        expect(launch.workspaceId).toBe("ws-r6-l7");
        expect(sessionManager.getSession(launch.sessionId).alive).toBe(true);

        // 4. Subscribe to live PTY output, run a real shell command echoing R6_L7_ENV_TOKEN, and verify real output!
        let liveOutput = "";
        outputSubPromise = outputSub(
          {
            sessionId: launch.sessionId,
            fromOffset: 0,
            mode: "initial",
            viewerId: "viewer-r6-l7",
          },
          {
            paseo,
            push: async (frameBytes) => {
              const decoded = decodeStreamFrame(frameBytes as Uint8Array);
              if (decoded && decoded.payload.byteLength > 0) {
                liveOutput += textDecoder.decode(decoded.payload);
              }
            },
            signal: outputCtrl.signal,
          },
        );

        await writeHandler(
          {
            sessionId: launch.sessionId,
            data: "printf 'R6_L7_LIVE_PTY_%s\\n' \"$R6_L7_ENV_TOKEN\"\n",
          },
          { paseo },
        );

        const outDeadline = Date.now() + 5_000;
        while (!liveOutput.includes("R6_L7_LIVE_PTY_LIVE_9421") && Date.now() < outDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(liveOutput).toContain("R6_L7_LIVE_PTY_LIVE_9421");

        // 5. Complete full 2-phase settlement: claim -> confirm -> attached -> verify listSessionsRpc!
        const claimed = (await claimHandler(
          { workspaceId: "ws-r6-l7", requestId: launch.requestId },
          { paseo },
        )) as { launch: GhosttyLaunchEvent | null; claimId: string | null };
        expect(claimed.launch?.sessionId).toBe(launch.sessionId);
        expect(claimed.claimId).toBeTruthy();

        expect(
          await ackHandler(
            {
              workspaceId: "ws-r6-l7",
              requestId: launch.requestId,
              claimId: claimed.claimId!,
              outcome: "confirm",
            },
            { paseo },
          ),
        ).toEqual({ ok: true });
        expect(
          await ackHandler(
            {
              workspaceId: "ws-r6-l7",
              requestId: launch.requestId,
              claimId: claimed.claimId!,
              outcome: "attached",
              ownerPanelId: "panel-r6-l7",
            },
            { paseo },
          ),
        ).toEqual({ ok: true });

        const listed = (await listHandler({ workspaceId: "ws-r6-l7" }, { paseo })) as {
          sessions: Array<{ sessionId: string; alive: boolean; ownerPanelId?: string | null }>;
          daemonNamespace?: string;
        };
        expect(listed.daemonNamespace).toMatch(/^[a-f0-9]{16}$/);
        const liveSummary = listed.sessions.find((s) => s.sessionId === launch.sessionId);
        expect(liveSummary?.alive).toBe(true);
        expect(liveSummary?.ownerPanelId).toBe("panel-r6-l7");
      } finally {
        outputCtrl.abort();
        launchCtrl.abort();
        await Promise.allSettled([
          Promise.resolve(outputSubPromise),
          Promise.resolve(launchSubPromise),
        ]);
        await cleanup();
        await fs.rm(workDir, { recursive: true, force: true });
      }
    },
    20_000,
  );
});
