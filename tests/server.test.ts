import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
  closeSessionRpc,
  createSessionRpc,
  getSessionRpc,
  ghosttySettings,
  listFontsRpc,
  listSessionsRpc,
  listTmuxSessionsRpc,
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
  normalizeFontToken,
} from "../server/font-discovery";
import {
  buildAutoTmuxSessionName,
  buildPtyEnv,
  listTmuxSessions,
  resolveShell,
  sanitizeTmuxSessionName,
  spawnPythonPty,
  type ExecCommandLike,
  type PtyProcess,
  type PtySpawner,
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

    const pty: PtyProcess = {
      backend: spawnOpts.preferredBackend === "python-pty" ? "python-pty" : "node-pty",
      pid,
      write(data: string) {
        writes.push(data);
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
      emitData,
      emitExit,
    };
    spawned.push(controller);
    return pty;
  };

  return { spawner, spawned };
}

describe("ReplayRingBuffer", () => {
  it("appends chunks in FIFO order and returns defensive snapshot copies", () => {
    const ring = new ReplayRingBuffer(32);
    const first = encode("hello ");
    const second = encode("world");

    ring.push(first);
    ring.push(new Uint8Array(0)); // empty ignored
    ring.push(second);

    // Mutate caller buffer after push to verify copy isolation
    first[0] = 0x58; // 'X'

    expect(ring.byteLength).toBe(11);
    expect(ring.chunkCount).toBe(2);

    const snap1 = ring.snapshot();
    expect(decodeChunks(snap1)).toBe("hello world");

    // Mutate snapshot to verify internal buffer isolation
    snap1[0][0] = 0x5a; // 'Z'
    expect(decodeChunks(ring.snapshot())).toBe("hello world");
  });

  it("evicts oldest bytes and trims partial front chunks to enforce byte cap", () => {
    const ring = new ReplayRingBuffer(10);
    ring.push(encode("123456")); // 6 bytes
    ring.push(encode("7890ab")); // 12 -> trim 2 bytes from front => "3456" + "7890ab"

    expect(ring.byteLength).toBe(10);
    expect(decodeChunks(ring.snapshot())).toBe("34567890ab");

    ring.push(encode("cdef")); // drop "3456" completely -> "7890ab" + "cdef"
    expect(ring.byteLength).toBe(10);
    expect(decodeChunks(ring.snapshot())).toBe("7890abcdef");
  });

  it("retains only the trailing maxBytes when a single oversized chunk is pushed", () => {
    const ring = new ReplayRingBuffer(6);
    ring.push(encode("old"));
    ring.push(encode("0123456789"));

    expect(ring.byteLength).toBe(6);
    expect(ring.chunkCount).toBe(1);
    expect(decodeChunks(ring.snapshot())).toBe("456789");
  });

  it("clears buffered data and rejects invalid maxBytes", () => {
    const ring = new ReplayRingBuffer(16);
    ring.push(encode("data"));
    expect(ring.byteLength).toBe(4);

    ring.clear();
    expect(ring.byteLength).toBe(0);
    expect(ring.chunkCount).toBe(0);
    expect(ring.snapshot()).toEqual([]);

    expect(() => new ReplayRingBuffer(0)).toThrow(RangeError);
    expect(() => new ReplayRingBuffer(-5)).toThrow(RangeError);
    expect(() => new ReplayRingBuffer(Number.NaN)).toThrow(RangeError);
  });

  it("clamps scrollbackMbToReplayBytes between 1 MiB and 8 MiB", () => {
    expect(scrollbackMbToReplayBytes(1)).toBe(DEFAULT_MAX_REPLAY_BYTES);
    expect(scrollbackMbToReplayBytes(0)).toBe(DEFAULT_MAX_REPLAY_BYTES);
    expect(scrollbackMbToReplayBytes(4)).toBe(4 * 1024 * 1024);
    expect(scrollbackMbToReplayBytes(100)).toBe(MAX_CONFIGURED_REPLAY_BYTES);
    expect(scrollbackMbToReplayBytes(Number.NaN)).toBe(DEFAULT_MAX_REPLAY_BYTES);
  });
});

describe("SessionManager", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("manages create, get, list, write, and resize lifecycle", () => {
    let clock = 1000;
    const harness = createMockPtyHarness();
    const manager = new SessionManager({
      spawner: harness.spawner,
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
      tmuxSession: "paseo-ws-b",
    });

    expect(s1.backend).toBe("node-pty");
    expect(s1.tmuxSession).toBeNull();
    expect(s2.tmuxSession).toBe("paseo-ws-b");
    expect(manager.sessionCount).toBe(2);
    expect(manager.activeSessionCount).toBe(2);

    expect(manager.getSession(s1.sessionId)).toEqual({
      exists: true,
      alive: true,
      exitCode: null,
      cwd: "/repo/a",
      shell: "/bin/zsh",
      cols: 120,
      rows: 36,
      backend: "node-pty",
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
    });

    expect(manager.listSessions().map((s) => s.sessionId)).toEqual([s1.sessionId, s2.sessionId]);
    expect(manager.listSessions("ws-b").map((s) => s.sessionId)).toEqual([s2.sessionId]);

    expect(manager.write(s1.sessionId, "ls -la\n")).toBe(true);
    expect(harness.spawned[0].writes).toEqual(["ls -la\n"]);

    expect(manager.resize(s1.sessionId, 140, 42)).toBe(true);
    expect(harness.spawned[0].resizes).toEqual([{ cols: 140, rows: 42 }]);
    expect(manager.getSession(s1.sessionId).cols).toBe(140);
    expect(manager.getSession(s1.sessionId).rows).toBe(42);

    expect(manager.write("missing-id", "x")).toBe(false);
    expect(manager.resize("missing-id", 100, 30)).toBe(false);

    manager.disposeAll();
  });

  it("streams replay + live Uint8Array chunks to multiple subscribers and detaches on AbortSignal", async () => {
    const harness = createMockPtyHarness();
    const manager = new SessionManager({ spawner: harness.spawner });

    const created = manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    const proc = harness.spawned[0];

    proc.emitData("prompt$ ");
    proc.emitData("boot\r\n");

    const subAChunks: Uint8Array[] = [];
    const subBChunks: Uint8Array[] = [];
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();

    manager.subscribeOutput(created.sessionId, {
      replay: true,
      signal: ctrlA.signal,
      push: async (chunk) => {
        expect(chunk).toBeInstanceOf(Uint8Array);
        subAChunks.push(chunk);
      },
    });

    manager.subscribeOutput(created.sessionId, {
      replay: false,
      signal: ctrlB.signal,
      push: async (chunk) => {
        expect(chunk).toBeInstanceOf(Uint8Array);
        subBChunks.push(chunk);
      },
    });

    await flushMicrotasks();
    expect(decodeChunks(subAChunks)).toBe("prompt$ boot\r\n");
    expect(decodeChunks(subBChunks)).toBe("");

    proc.emitData("live-1\n");
    await flushMicrotasks();
    expect(decodeChunks(subAChunks)).toBe("prompt$ boot\r\nlive-1\n");
    expect(decodeChunks(subBChunks)).toBe("live-1\n");

    // Abort subscriber A; only subscriber B should receive subsequent output
    ctrlA.abort();
    proc.emitData("live-2\n");
    await flushMicrotasks();
    expect(decodeChunks(subAChunks)).toBe("prompt$ boot\r\nlive-1\n");
    expect(decodeChunks(subBChunks)).toBe("live-1\nlive-2\n");

    // Already-aborted signal is a no-op
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedPush = vi.fn(async () => {});
    manager.subscribeOutput(created.sessionId, {
      replay: true,
      signal: preAborted.signal,
      push: preAbortedPush,
    });
    await flushMicrotasks();
    expect(preAbortedPush).not.toHaveBeenCalled();

    // Missing session throws synchronously
    expect(() =>
      manager.subscribeOutput("does-not-exist", {
        replay: true,
        signal: new AbortController().signal,
        push: async () => {},
      }),
    ).toThrow(/not found/i);

    ctrlB.abort();
    manager.disposeAll();
  });

  it("drops oldest queued chunks for a slow subscriber without blocking a fast subscriber", async () => {
    const harness = createMockPtyHarness();
    const manager = new SessionManager({
      spawner: harness.spawner,
      defaultMaxReplayBytes: 32,
      maxSubscriberQueueChunks: 2,
      maxSubscriberQueueBytes: 32,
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

    const slowCtrl = new AbortController();
    const fastCtrl = new AbortController();

    manager.subscribeOutput(created.sessionId, {
      replay: false,
      signal: slowCtrl.signal,
      push: async (chunk) => {
        const text = textDecoder.decode(chunk);
        slowReceived.push(text);
        if (slowReceived.length === 1) {
          await slowPushGate;
        }
      },
    });

    manager.subscribeOutput(created.sessionId, {
      replay: false,
      signal: fastCtrl.signal,
      push: async (chunk) => {
        fastReceived.push(textDecoder.decode(chunk));
      },
    });

    for (let i = 0; i < 6; i++) {
      proc.emitData(`c${i}`);
      await flushMicrotasks(2);
    }

    // Fast subscriber received every chunk immediately without waiting for slow subscriber
    expect(fastReceived).toEqual(["c0", "c1", "c2", "c3", "c4", "c5"]);
    // Slow subscriber is still stalled on c0
    expect(slowReceived).toEqual(["c0"]);

    releaseFirstSlowPush();
    await flushMicrotasks(16);

    // Slow subscriber got c0 plus only the bounded tail (2 chunks: c4, c5)
    expect(slowReceived).toEqual(["c0", "c4", "c5"]);

    slowCtrl.abort();
    fastCtrl.abort();
    manager.disposeAll();
  });

  it("emits status transitions, enforces max sessions by evicting exited ones, and runs TTL GC", async () => {
    vi.useFakeTimers();
    const harness = createMockPtyHarness();
    const manager = new SessionManager({
      spawner: harness.spawner,
      maxSessions: 2,
      exitedSessionTtlMs: 5000,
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

    // Cannot create 3rd while 2 are alive
    expect(() =>
      manager.createSession({
        workspaceId: "ws-1",
        cwd: "/tmp",
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
      }),
    ).toThrow(/maximum concurrent/i);

    const statusEvents: SessionStatusEvent[] = [];
    const statusCtrl = new AbortController();
    manager.subscribeStatus(s1.sessionId, {
      signal: statusCtrl.signal,
      push: async (event) => {
        statusEvents.push(event);
      },
    });
    await flushMicrotasks();
    expect(statusEvents).toEqual([
      { type: "connected", shell: "/bin/sh", cwd: "/tmp", backend: "node-pty" },
    ]);

    // Exit s1 -> status emits exit, write/resize return false, session retained until TTL
    harness.spawned[0].emitExit(42);
    await flushMicrotasks();
    expect(statusEvents).toEqual([
      { type: "connected", shell: "/bin/sh", cwd: "/tmp", backend: "node-pty" },
      { type: "exit", exitCode: 42 },
    ]);
    expect(manager.getSession(s1.sessionId)).toMatchObject({
      exists: true,
      alive: false,
      exitCode: 42,
    });
    expect(manager.write(s1.sessionId, "hi")).toBe(false);
    expect(manager.resize(s1.sessionId, 90, 30)).toBe(false);

    // Late status subscriber to exited session immediately sees exit event
    const lateEvents: SessionStatusEvent[] = [];
    const lateCtrl = new AbortController();
    manager.subscribeStatus(s1.sessionId, {
      signal: lateCtrl.signal,
      push: async (event) => {
        lateEvents.push(event);
      },
    });
    await flushMicrotasks();
    expect(lateEvents).toEqual([{ type: "exit", exitCode: 42 }]);

    // Creating a 3rd session now evicts exited s1 cleanly
    const s3 = manager.createSession({
      workspaceId: "ws-1",
      cwd: "/tmp",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    expect(manager.getSession(s1.sessionId).exists).toBe(false);
    expect(manager.getSession(s2.sessionId).exists).toBe(true);
    expect(manager.getSession(s3.sessionId).exists).toBe(true);

    // Exit s2 and advance past TTL -> s2 gets GC'd
    harness.spawned[1].emitExit(0);
    expect(manager.getSession(s2.sessionId).exists).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(manager.getSession(s2.sessionId).exists).toBe(false);

    statusCtrl.abort();
    lateCtrl.abort();
    manager.disposeAll();
  });

  it("close sends SIGHUP then escalates to SIGTERM, and disposeAll cleans up all sessions", () => {
    vi.useFakeTimers();
    const harness = createMockPtyHarness({ autoExitOnKill: false });
    const manager = new SessionManager({ spawner: harness.spawner });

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

    expect(manager.close("unknown")).toBe(false);
    expect(manager.close(s1.sessionId)).toBe(true);
    expect(manager.getSession(s1.sessionId).exists).toBe(false);
    expect(harness.spawned[0].kills).toEqual(["SIGHUP"]);

    vi.advanceTimersByTime(350);
    expect(harness.spawned[0].kills).toEqual(["SIGHUP", "SIGTERM"]);

    manager.disposeAll();
    expect(manager.sessionCount).toBe(0);
    expect(manager.getSession(s2.sessionId).exists).toBe(false);
    expect(harness.spawned[1].kills).toEqual(["SIGHUP", "SIGTERM"]);
  });
});

describe("FontDiscoveryService", () => {
  let tmpRoot: string;
  let fontsDir: string;
  let homeDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ghostty-fonts-test-"));
    fontsDir = path.join(tmpRoot, "fonts");
    homeDir = path.join(tmpRoot, "home");
    await fs.mkdir(fontsDir, { recursive: true });
    await fs.mkdir(path.join(homeDir, "Library", "Fonts"), { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("discovers and ranks fonts across primary, symbol, cjk, and emoji roles", async () => {
    await fs.writeFile(path.join(fontsDir, "JetBrainsMono-BoldItalic.ttf"), Buffer.from("jb-bi"));
    await fs.writeFile(path.join(fontsDir, "JetBrainsMono-Regular.ttf"), Buffer.from("jb-reg"));
    await fs.writeFile(path.join(fontsDir, "Menlo.ttc"), Buffer.from("menlo-data"));
    await fs.writeFile(path.join(fontsDir, "SymbolsNerdFontMono-Regular.ttf"), Buffer.from("nerd"));
    await fs.writeFile(path.join(fontsDir, "NotoSansCJKsc-Regular.otf"), Buffer.from("cjk-data"));
    await fs.writeFile(path.join(fontsDir, "NotoColorEmoji.ttf"), Buffer.from("emoji-data"));
    await fs.writeFile(path.join(fontsDir, "notes.txt"), Buffer.from("not a font"));
    await fs.writeFile(path.join(fontsDir, "EmptyFont.ttf"), Buffer.alloc(0));

    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir,
    });

    const fonts = await service.listFonts({ preferredFamily: "JetBrains Mono" });
    expect(fonts.map((f) => f.kind)).toEqual(["primary", "symbol", "cjk", "emoji"]);
    expect(fonts[0].name).toBe("JetBrainsMono-Regular");
    expect(fonts[1].name).toBe("SymbolsNerdFontMono-Regular");
    expect(fonts[2].name).toBe("NotoSansCJKsc-Regular");
    expect(fonts[3].name).toBe("NotoColorEmoji");

    // Ensure opaque 24-hex IDs with no filesystem paths leaked
    for (const font of fonts) {
      expect(font.id).toMatch(/^[a-f0-9]{24}$/);
      expect(font.name).not.toContain(path.sep);
      expect(service.hasFontId(font.id)).toBe(true);
    }

    // Switching preferredFamily ranks Menlo first
    const menloFonts = await service.listFonts({ preferredFamily: "Menlo" });
    expect(menloFonts[0].kind).toBe("primary");
    expect(menloFonts[0].name).toBe("Menlo");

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

  it("validates customFontPath strictly and blocks traversal, disallowed extensions, symlinks, and oversized files", async () => {
    const validCustom = path.join(homeDir, "Library", "Fonts", "CustomMono.otf");
    const secretTxt = path.join(tmpRoot, "secret.txt");
    const evilJs = path.join(tmpRoot, "script.js");
    const oversizedFont = path.join(tmpRoot, "Huge.ttf");
    const symlinkToTxt = path.join(tmpRoot, "disguised.ttf");

    await fs.writeFile(validCustom, Buffer.from("custom-otf-bytes"));
    await fs.writeFile(secretTxt, Buffer.from("top-secret"));
    await fs.writeFile(evilJs, Buffer.from("console.log(1)"));
    await fs.writeFile(oversizedFont, Buffer.alloc(1024, 0x41));
    await fs.symlink(secretTxt, symlinkToTxt);

    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir,
      maxFontBytes: 256,
    });

    // Valid absolute path and `~/` expansion both work
    const acceptedAbs = await service.validateCustomFontPath(validCustom);
    expect(acceptedAbs?.name).toBe("CustomMono");

    const acceptedTilde = await service.validateCustomFontPath("~/Library/Fonts/CustomMono.otf");
    expect(acceptedTilde?.id).toBe(acceptedAbs?.id);

    // Reject path traversal, relative paths, control chars, disallowed extensions, symlinks, and oversized files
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
    expect(await service.validateCustomFontPath(secretTxt)).toBeNull();
    expect(await service.validateCustomFontPath(evilJs)).toBeNull();
    expect(await service.validateCustomFontPath(symlinkToTxt)).toBeNull();
    expect(await service.validateCustomFontPath(oversizedFont)).toBeNull();
    expect(await service.validateCustomFontPath(fontsDir)).toBeNull();

    // Custom font takes precedence as primary when valid
    const list = await service.listFonts({ customFontPath: validCustom });
    expect(list).toHaveLength(1);
    expect(list[0].kind).toBe("primary");
    expect(list[0].name).toBe("CustomMono");
  });

  it("enforces opaque-ID allowlist in readFontById and guards against post-registration tampering", async () => {
    const fontPath = path.join(fontsDir, "FiraCode-Regular.ttf");
    const payload = Buffer.from([0x00, 0x01, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]);
    await fs.writeFile(fontPath, payload);

    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir,
      maxFontBytes: 64,
    });

    // Reject arbitrary paths and unregistered IDs before discovery
    await expect(service.readFontById(fontPath)).rejects.toThrow(/invalid font identifier/i);
    await expect(service.readFontById("/etc/passwd")).rejects.toThrow(/invalid font identifier/i);
    await expect(service.readFontById("a".repeat(24))).rejects.toThrow(/not in the allowlist/i);

    const discovered = await service.listFonts({ preferredFamily: "Fira Code" });
    expect(discovered).toHaveLength(1);
    const id = discovered[0].id;

    const bytes = await service.readFontById(id);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.byteOffset).toBe(0);
    expect(Array.from(bytes)).toEqual(Array.from(payload));

    // Grow file beyond maxFontBytes after discovery -> rejected
    await fs.writeFile(fontPath, Buffer.alloc(128, 0x42));
    await expect(service.readFontById(id)).rejects.toThrow(/maximum allowed size/i);

    // Delete file after discovery -> rejected and evicted from allowlist
    await fs.unlink(fontPath);
    await expect(service.readFontById(id)).rejects.toThrow(/no longer accessible/i);
    expect(service.hasFontId(id)).toBe(false);
  });
});

describe("pty-adapter", () => {
  it("sanitizes tmux session names strictly and builds safe auto-attach names", () => {
    expect(sanitizeTmuxSessionName("paseo-main_1.0")).toBe("paseo-main_1.0");
    expect(sanitizeTmuxSessionName("  valid_name  ")).toBe("valid_name");

    expect(sanitizeTmuxSessionName("")).toBeNull();
    expect(sanitizeTmuxSessionName("   ")).toBeNull();
    expect(sanitizeTmuxSessionName("foo; rm -rf /")).toBeNull();
    expect(sanitizeTmuxSessionName("hello world")).toBeNull();
    expect(sanitizeTmuxSessionName("$(whoami)")).toBeNull();
    expect(sanitizeTmuxSessionName("`id`")).toBeNull();
    expect(sanitizeTmuxSessionName("a/b")).toBeNull();
    expect(sanitizeTmuxSessionName("a\nb")).toBeNull();
    expect(sanitizeTmuxSessionName("x".repeat(129))).toBeNull();

    const auto = buildAutoTmuxSessionName("my prefix!!", "ws/abc 123");
    expect(auto).toMatch(/^[a-zA-Z0-9._-]+$/);
    expect(auto).toBe("my-prefix-ws-abc-123");

    expect(buildAutoTmuxSessionName("   ", "///")).toBe("paseo-default");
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

    // Reject control chars and relative traversal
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

    // Falls back to /bin/sh when nothing else is executable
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
    expect(regular.TMUX_PANE).toBe("%0");

    const stripped = buildPtyEnv({
      baseEnv: { ...baseEnv, LANG: "zh_CN.UTF-8" },
      stripTmux: true,
    });
    expect(stripped.LANG).toBe("zh_CN.UTF-8");
    expect(stripped.TMUX).toBeUndefined();
    expect(stripped.TMUX_PANE).toBeUndefined();
    expect(stripped.TMUX_PLUGIN_MANAGER_PATH).toBeUndefined();
  });

  it("lists tmux sessions via injectable ExecCommandLike and handles failures safely", async () => {
    const mockExecSuccess: ExecCommandLike = vi.fn(async () => ({
      stdout: "dev-main\t3\t1\nbuild_worker\t1\t0\n\nmalformed-line\n",
      stderr: "",
    }));

    const ok = await listTmuxSessions("/workspace", mockExecSuccess);
    expect(ok).toEqual({
      available: true,
      sessions: [
        { name: "dev-main", windows: 3, attached: true },
        { name: "build_worker", windows: 1, attached: false },
      ],
    });
    expect(mockExecSuccess).toHaveBeenCalledWith(
      "tmux",
      ["list-sessions", "-F", "#{session_name}\t#{session_windows}\t#{session_attached}"],
      { cwd: "/workspace", timeout: 3000 },
    );

    const mockExecFailure: ExecCommandLike = vi.fn(async () => {
      throw new Error("no server running on /tmp/tmux-1000/default");
    });

    const unavailable = await listTmuxSessions("/workspace", mockExecFailure);
    expect(unavailable).toEqual({ available: false, sessions: [] });
  });

  it.skipIf(process.platform === "win32")(
    "spawns a real POSIX python-pty process, streams binary output, and propagates exit codes",
    async () => {
      const proc = spawnPythonPty({
        shell: "/bin/sh",
        args: ["-c", "printf 'ghostty-ok'; exit 0"],
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      });

      expect(proc.backend).toBe("python-pty");
      expect(proc.pid).toBeGreaterThan(0);

      const chunks: Uint8Array[] = [];
      proc.onData((chunk) => {
        expect(chunk).toBeInstanceOf(Uint8Array);
        chunks.push(chunk);
      });

      proc.resize(100, 32);

      const exitCode = await new Promise<number>((resolve) => {
        proc.onExit(resolve);
      });

      expect(exitCode).toBe(0);
      expect(decodeChunks(chunks)).toContain("ghostty-ok");

      // Also verify non-zero exit code propagation
      const nonZeroProc = spawnPythonPty({
        shell: "/bin/sh",
        args: ["-c", "exit 7"],
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      });
      const nonZeroExit = await new Promise<number>((resolve) => {
        nonZeroProc.onExit(resolve);
      });
      expect(nonZeroExit).toBe(7);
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
    let currentSettings = initialSettings;

    const server = {
      registerSettings(definition: SettingsDefinition) {
        registeredSettingsDefs.push(definition);
        return {
          async read(): Promise<PluginSettingsState<typeof ghosttySettings.schema>> {
            return {
              status: "ready",
              revision: "rev-1",
              values: currentSettings,
            };
          },
          subscribe(
            listener: (
              state: PluginSettingsState<typeof ghosttySettings.schema>,
            ) => void | Promise<void>,
          ) {
            void listener({
              status: "ready",
              revision: "rev-1",
              values: currentSettings,
            });
            return unsubscribeSpy;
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

  it("registers ghosttySettings and all 11 RPC/subscription handlers", async () => {
    const mock = createMockServerHarness({
      ...DEFAULT_GHOSTTY_SETTINGS,
      defaultShell: "/bin/sh",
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

      // Font list + binary read roundtrip using a deterministic temp custom font file
      const customFont = path.join(tmpDir, "TestMono.ttf");
      const fontBytes = Buffer.from([0x00, 0x01, 0x00, 0x00, 0x11, 0x22, 0x33, 0x44]);
      await fs.writeFile(customFont, fontBytes);

      const paseo = createMockPaseo({});
      const listFontsHandler = mock.rpcHandlers.get(listFontsRpc.name);
      const readFontHandler = mock.rpcHandlers.get(readFontFileRpc.name);
      expect(listFontsHandler).toBeDefined();
      expect(readFontHandler).toBeDefined();

      const listed = (await listFontsHandler!(
        { customFontPath: customFont },
        { paseo },
      )) as { fonts: Array<{ id: string; name: string; kind: string; bytes: number }> };

      const primary = listed.fonts.find((f) => f.kind === "primary");
      expect(primary?.name).toBe("TestMono");

      const readBytes = (await readFontHandler!(
        { id: primary!.id },
        { paseo },
      )) as Uint8Array;
      expect(readBytes).toBeInstanceOf(Uint8Array);
      expect(Array.from(readBytes)).toEqual(Array.from(fontBytes));

      // Rejects invalid tmux session names cleanly
      const createHandler = mock.rpcHandlers.get(createSessionRpc.name)!;
      await expect(
        createHandler(
          { workspaceId: "ws-1", cols: 80, rows: 24, tmuxSession: "bad; rm -rf /" },
          { paseo },
        ),
      ).rejects.toThrow(/invalid tmux session name/i);

      // Missing session throws synchronously in both subscription handlers
      const outputSubHandler = mock.subHandlers.get(sessionOutputSub.name)!;
      const statusSubHandler = mock.subHandlers.get(sessionStatusSub.name)!;
      expect(() =>
        outputSubHandler(
          { sessionId: "nonexistent", replay: true },
          { paseo, push: async () => {}, signal: new AbortController().signal },
        ),
      ).toThrow(/not found/i);
      expect(() =>
        statusSubHandler(
          { sessionId: "nonexistent" },
          { paseo, push: async () => {}, signal: new AbortController().signal },
        ),
      ).toThrow(/not found/i);

      // listTmuxSessionsRpc always resolves cleanly with { available, sessions }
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
    "resolves workspace cwd fallback chain, keeps subscription handlers synchronous-void, and disposes sessions on cleanup",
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

        // 1. workspaceDirectory preferred when it exists
        const sDirect = (await createHandler(
          { workspaceId: "ws-direct", cols: 80, rows: 24 },
          { paseo },
        )) as { sessionId: string; cwd: string };
        expect(sDirect.cwd).toBe(wsDir);

        // 2. projectRootPath used when workspaceDirectory does not exist
        const sRoot = (await createHandler(
          { workspaceId: "ws-fallback-root", cols: 80, rows: 24 },
          { paseo },
        )) as { sessionId: string; cwd: string };
        expect(sRoot.cwd).toBe(rootDir);

        // 3. os.homedir() used when workspace is null
        const sHome = (await createHandler(
          { workspaceId: "ws-missing", cols: 80, rows: 24 },
          { paseo },
        )) as { sessionId: string; cwd: string };
        expect(sHome.cwd).toBe(os.homedir());

        // Subscription handlers MUST return undefined (NOT a Promise) so Paseo keeps streams open
        const outputCtrl = new AbortController();
        const statusCtrl = new AbortController();
        const statusEvents: SessionStatusEvent[] = [];

        const outputReturn = outputSubHandler(
          { sessionId: sDirect.sessionId, replay: true },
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
        expect(outputReturn).toBeUndefined();
        expect(statusReturn).toBeUndefined();

        await flushMicrotasks();
        expect(statusEvents[0]?.type).toBe("connected");

        // Exercise RPC operations
        expect(
          await writeHandler({ sessionId: sDirect.sessionId, data: "echo ok\n" }, { paseo }),
        ).toEqual({ ok: true });
        expect(
          await resizeHandler(
            { sessionId: sDirect.sessionId, cols: 100, rows: 30 },
            { paseo },
          ),
        ).toEqual({ ok: true });

        const listed = (await listHandler({ workspaceId: "ws-direct" }, { paseo })) as {
          sessions: Array<{ sessionId: string }>;
        };
        expect(listed.sessions.map((s) => s.sessionId)).toEqual([sDirect.sessionId]);

        expect(await closeHandler({ sessionId: sDirect.sessionId }, { paseo })).toEqual({
          ok: true,
        });
        expect(await getHandler({ sessionId: sDirect.sessionId }, { paseo })).toMatchObject({
          exists: false,
        });

        outputCtrl.abort();
        statusCtrl.abort();

        // Cleanup disposes remaining live sessions (sRoot, sHome)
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
