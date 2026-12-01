import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  DEFAULT_GHOSTTY_SETTINGS,
  TerminalProfileInfoSchema,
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
  patchLauncherSettingsRpc,
  readFontFileRpc,
  resizeSessionRpc,
  sessionOutputSub,
  sessionStatusSub,
  workspaceSessionsSub,
  writeInputRpc,
  type CreateSessionOutput,
  type GhosttyLaunchEvent,
  type GhosttySettings,
  type TerminalProfileInfo,
} from "./shared/contracts";
import { FontDiscoveryService } from "./server/font-discovery";
import {
  buildAutoTmuxLaunchArgs,
  buildPtyEnv,
  buildTmuxControlEnv,
  executeAutoTmuxCreate,
  hasTmuxSession,
  listTmuxSessions,
  resolveAutoTmuxSession,
  resolveCommandExecutable,
  resolveShell,
  resolveTmuxBinary,
  sanitizeTmuxAttachTarget,
} from "./server/pty-adapter";
import { SessionManager, scrollbackMbToReplayBytes } from "./server/session-manager";

export const PROMPT_SENTINEL = "{{{prompt}}}";
export const MAX_PENDING_LAUNCH_REQUESTS = 32;
export const DEFAULT_LAUNCH_TTL_MS = 60_000;
export const DEFAULT_LAUNCH_LEASE_MS = 10_000;
export const MAX_PENDING_TAKEOVERS = 32;
export const TAKEOVER_TOKEN_TTL_MS = 10_000;
export const MAX_TAKEOVER_PAYLOAD_BYTES = 128 * 1024;
export const TAKEOVER_SOCKET_TIMEOUT_MS = 2_000;

/**
 * Tiny Node `-e` commit wrapper returned by `terminal.create.before`.
 * Executed ONLY after all Paseo `terminal.create.before` hooks succeed and
 * Paseo actually launches the terminal: connects to the private local commit
 * socket, forwards `{ token, env }` (preserving env additions from later hooks),
 * waits up to 2s for a 1-byte ack, and exits 0 cleanly.
 */
export const TAKEOVER_COMMIT_WRAP_SCRIPT = [
  'const net=require("node:net");',
  'const a=process.argv.slice(1);',
  'const i=a[0]==="--"?1:0;',
  'const s=a[i],t=a[i+1];',
  'if(!s||!t)process.exit(0);',
  'const env={};let approx=t.length+64;',
  'for(const[k,v]of Object.entries(process.env)){',
  'if(typeof v!=="string"||v.length>8192)continue;',
  'if(approx+k.length+v.length+16>114688)break;',
  'env[k]=v;approx+=k.length+v.length+16;',
  '}',
  'const payload=JSON.stringify({token:t,env})+String.fromCharCode(10);',
  'let done=false,c=null;',
  'const finish=()=>{if(done)return;done=true;clearTimeout(tm);try{if(c)c.destroy();}catch{}process.exit(0);};',
  'const tm=setTimeout(finish,2000);',
  'try{',
  'c=net.createConnection(s,()=>{try{c.write(payload);}catch{finish();}});',
  'c.on("data",finish);c.on("end",finish);c.on("error",finish);c.on("close",finish);',
  '}catch{finish();}',
].join("");

export const DEFAULT_PASEO_TERMINAL_PROFILES: readonly TerminalProfileInfo[] = [
  { id: "claude", name: "Claude Code", command: "claude", args: [PROMPT_SENTINEL], icon: "claude" },
  { id: "codex", name: "Codex", command: "codex", args: [PROMPT_SENTINEL], icon: "codex" },
  {
    id: "opencode",
    name: "OpenCode",
    command: "opencode",
    args: [`--prompt=${PROMPT_SENTINEL}`],
    icon: "opencode",
  },
  { id: "pi", name: "Pi", command: "pi", args: [PROMPT_SENTINEL], icon: "pi" },
];

function isPromptOnlyArg(arg: string): boolean {
  if (arg === PROMPT_SENTINEL) {
    return true;
  }
  const sep = arg.indexOf("=");
  return sep > 0 && arg.slice(sep + 1) === PROMPT_SENTINEL;
}

/**
 * Resolves Paseo terminal profile argv entries, dropping prompt-only `{{{prompt}}}`
 * and `--flag={{{prompt}}}` arguments when no prompt is supplied (matching Paseo 0.18.2).
 */
export function resolveProfileArgs(args: readonly string[], prompt = ""): string[] {
  return args.flatMap((arg) =>
    prompt === "" && isPromptOnlyArg(arg) ? [] : [arg.split(PROMPT_SENTINEL).join(prompt)],
  );
}

/**
 * Loads daemon-configured Paseo Terminal profiles via `paseo.config.get()`,
 * validating each entry against `TerminalProfileInfoSchema` and falling back
 * to Paseo's default profiles when unavailable.
 */
export async function loadPaseoTerminalProfiles(
  paseo: PluginHandlerContext["paseo"] | undefined,
): Promise<TerminalProfileInfo[]> {
  try {
    const configApi = paseo?.config;
    if (configApi && typeof configApi.get === "function") {
      const response = await configApi.get();
      const rawProfiles = (
        response?.config as { readonly terminalProfiles?: unknown } | undefined
      )?.terminalProfiles;
      if (Array.isArray(rawProfiles)) {
        const parsed: TerminalProfileInfo[] = [];
        const seenIds = new Set<string>();
        for (const item of rawProfiles) {
          const result = TerminalProfileInfoSchema.safeParse(item);
          if (result.success && !seenIds.has(result.data.id)) {
            seenIds.add(result.data.id);
            parsed.push(result.data);
          }
        }
        return parsed;
      }
    }
  } catch {
    // Fall back to default profiles when daemon config is unreachable
  }
  return DEFAULT_PASEO_TERMINAL_PROFILES.map((profile) => ({
    ...profile,
    args: [...profile.args],
  }));
}

export function isEligibleInteractiveTakeoverRequest(
  request: {
    readonly command: string | null;
    readonly args: readonly string[];
    readonly name: string | null;
  },
  profiles: readonly TerminalProfileInfo[],
): boolean {
  const rawCommand = typeof request.command === "string" ? request.command.trim() : "";
  const reqArgs = Array.isArray(request.args) ? request.args : [];

  // Default interactive shell: no explicit command and no explicit args.
  if (rawCommand.length === 0) {
    return reqArgs.length === 0;
  }

  // Explicit command must match one of Paseo's configured terminalProfiles
  // (`profile.command === request.command` with matching resolved args or name).
  const reqName = typeof request.name === "string" ? request.name.trim() : "";
  for (const profile of profiles) {
    const profileCommand = profile.command.split(PROMPT_SENTINEL).join("").trim();
    if (profileCommand.length === 0 || profileCommand !== rawCommand) {
      continue;
    }
    const resolvedArgs = resolveProfileArgs(profile.args);
    const argsMatch =
      reqArgs.length === resolvedArgs.length &&
      reqArgs.every((arg, index) => arg === resolvedArgs[index]);
    const nameMatch = reqName.length > 0 && reqName === profile.name.trim();
    if (argsMatch || nameMatch) {
      return true;
    }
  }

  return false;
}

export type LaunchClientPlatform = "web" | "native" | "unknown";

interface PendingLaunchEntry {
  readonly event: GhosttyLaunchEvent;
  readonly expiresAt: number;
  leaseExpiresAt: number;
}

interface LaunchSubscriber {
  readonly workspaceId: string | null;
  readonly clientPlatform: LaunchClientPlatform;
  readonly desktopRenderer: boolean;
  readonly isDesktopWebRenderer: boolean;
  readonly queue: GhosttyLaunchEvent[];
  draining: boolean;
  closed: boolean;
  settled: boolean;
  readonly push: (event: GhosttyLaunchEvent) => Promise<void>;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
  readonly resolveLifecycle: () => void;
}

export interface LaunchCoordinatorOptions {
  readonly maxPending?: number;
  readonly ttlMs?: number;
  readonly leaseMs?: number;
  readonly now?: () => number;
}

/**
 * Bounded per-daemon coordinator for pending Ghostty launch requests (from
 * `terminal.create.before` 2-phase takeover or profile launcher) with TTL
 * eviction, non-destructive claim leases + explicit ack/release (H5), desktop
 * web renderer capability tracking (H2), and reactive `launchEventsSub` fanout.
 */
export class LaunchCoordinator {
  private readonly maxPending: number;
  private readonly ttlMs: number;
  private readonly leaseMs: number;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingLaunchEntry>();
  private readonly subscribers = new Set<LaunchSubscriber>();
  private activeDesktopWebRenderers = 0;
  private disposed = false;

  constructor(options?: LaunchCoordinatorOptions) {
    this.maxPending = Math.max(
      1,
      Math.floor(options?.maxPending ?? MAX_PENDING_LAUNCH_REQUESTS),
    );
    this.ttlMs = Math.max(1, Math.floor(options?.ttlMs ?? DEFAULT_LAUNCH_TTL_MS));
    this.leaseMs = Math.max(1, Math.floor(options?.leaseMs ?? DEFAULT_LAUNCH_LEASE_MS));
    this.now = options?.now ?? (() => Date.now());
  }

  get pendingCount(): number {
    this.pruneExpired();
    return this.pending.size;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  get activeDesktopWebRendererCount(): number {
    return this.activeDesktopWebRenderers;
  }

  hasDesktopWebRendererForWorkspace(workspaceId: string): boolean {
    if (this.activeDesktopWebRenderers <= 0) {
      return false;
    }
    const target = workspaceId.trim();
    for (const sub of this.subscribers) {
      if (sub.closed || sub.signal.aborted || !sub.isDesktopWebRenderer) continue;
      if (sub.workspaceId === null || sub.workspaceId === target) {
        return true;
      }
    }
    return false;
  }

  publishLaunch(event: GhosttyLaunchEvent): void {
    if (this.disposed) return;
    this.pruneExpired();

    while (this.pending.size >= this.maxPending) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey === undefined) break;
      this.pending.delete(oldestKey);
    }

    this.pending.set(event.requestId, {
      event,
      expiresAt: this.now() + this.ttlMs,
      leaseExpiresAt: 0,
    });

    for (const sub of [...this.subscribers]) {
      if (sub.closed || sub.signal.aborted) continue;
      if (sub.workspaceId !== null && sub.workspaceId !== event.workspaceId) continue;
      if (sub.queue.length >= 64) {
        sub.queue.shift();
      }
      sub.queue.push(event);
      if (!sub.draining) {
        void this.drainSubscriber(sub);
      }
    }
  }

  /**
   * H5: Assigns a temporary claim lease (`leaseExpiresAt = now + leaseMs`) to an
   * unclaimed or lease-expired pending launch without deleting it. Concurrent
   * claimers receive `null` while the lease is active until either `ackLaunch(..., "attached")`
   * permanently deletes it, `ackLaunch(..., "release")` immediately clears the lease,
   * or the lease expires.
   */
  claimLaunch(workspaceId: string, requestId?: string): GhosttyLaunchEvent | null {
    if (this.disposed) return null;
    this.pruneExpired();
    const currentNow = this.now();

    if (requestId !== undefined) {
      const entry = this.pending.get(requestId);
      if (
        !entry ||
        entry.event.workspaceId !== workspaceId ||
        entry.leaseExpiresAt > currentNow
      ) {
        return null;
      }
      entry.leaseExpiresAt = currentNow + this.leaseMs;
      return entry.event;
    }

    for (const entry of this.pending.values()) {
      if (entry.event.workspaceId === workspaceId && entry.leaseExpiresAt <= currentNow) {
        entry.leaseExpiresAt = currentNow + this.leaseMs;
        return entry.event;
      }
    }

    return null;
  }

  ackLaunch(
    workspaceId: string,
    requestId: string,
    outcome: "attached" | "release",
  ): boolean {
    if (this.disposed) return false;
    this.pruneExpired();

    const entry = this.pending.get(requestId);
    if (!entry || entry.event.workspaceId !== workspaceId) {
      return false;
    }

    if (outcome === "attached") {
      this.pending.delete(requestId);
      return true;
    }

    entry.leaseExpiresAt = 0;
    return true;
  }

  /**
   * Returns all session IDs belonging to pending (unclaimed or leased but not yet
   * attached) launches in `workspaceId` so `cleanupDetachedSessionsRpc` never kills
   * an in-flight intercepted Paseo Terminal launch (Bug #230).
   */
  getPendingSessionIds(workspaceId: string): string[] {
    if (this.disposed) return [];
    this.pruneExpired();
    const target = workspaceId.trim();
    if (!target) return [];
    const sessionIds: string[] = [];
    for (const entry of this.pending.values()) {
      if (entry.event.workspaceId.trim() === target) {
        sessionIds.push(entry.event.sessionId);
      }
    }
    return sessionIds;
  }

  subscribe(options: {
    workspaceId?: string;
    clientPlatform?: LaunchClientPlatform;
    desktopRenderer?: boolean;
    push: (event: GhosttyLaunchEvent) => Promise<void>;
    signal: AbortSignal;
  }): Promise<void> {
    if (this.disposed || options.signal.aborted) {
      return Promise.resolve();
    }

    let resolveLifecycle!: () => void;
    const lifecyclePromise = new Promise<void>((resolve) => {
      resolveLifecycle = resolve;
    });

    const clientPlatform: LaunchClientPlatform = options.clientPlatform ?? "unknown";
    const desktopRenderer = options.desktopRenderer === true;
    const isDesktopWebRenderer = clientPlatform === "web" && desktopRenderer;

    const sub: LaunchSubscriber = {
      workspaceId:
        typeof options.workspaceId === "string" && options.workspaceId.trim().length > 0
          ? options.workspaceId.trim()
          : null,
      clientPlatform,
      desktopRenderer,
      isDesktopWebRenderer,
      queue: [],
      draining: false,
      closed: false,
      settled: false,
      push: options.push,
      signal: options.signal,
      onAbort: () => {
        this.detachSubscriber(sub);
      },
      resolveLifecycle,
    };

    this.subscribers.add(sub);
    if (sub.isDesktopWebRenderer) {
      this.activeDesktopWebRenderers++;
    }
    options.signal.addEventListener("abort", sub.onAbort, { once: true });
    return lifecyclePromise;
  }

  dispose(): void {
    this.disposed = true;
    this.pending.clear();
    for (const sub of [...this.subscribers]) {
      this.detachSubscriber(sub);
    }
    this.activeDesktopWebRenderers = 0;
  }

  private pruneExpired(): void {
    const currentNow = this.now();
    for (const [key, entry] of this.pending.entries()) {
      if (currentNow >= entry.expiresAt) {
        this.pending.delete(key);
      }
    }
  }

  private async drainSubscriber(sub: LaunchSubscriber): Promise<void> {
    if (sub.draining) return;
    sub.draining = true;
    try {
      while (!sub.closed && !sub.signal.aborted && sub.queue.length > 0) {
        const next = sub.queue.shift();
        if (!next) break;
        try {
          await sub.push(next);
        } catch {
          this.detachSubscriber(sub);
          return;
        }
      }
    } finally {
      sub.draining = false;
    }
    if (!sub.closed && !sub.signal.aborted && sub.queue.length > 0) {
      void this.drainSubscriber(sub);
    }
  }

  private detachSubscriber(sub: LaunchSubscriber): void {
    if (sub.closed) return;
    sub.closed = true;
    sub.queue.length = 0;
    this.subscribers.delete(sub);
    if (sub.isDesktopWebRenderer) {
      this.activeDesktopWebRenderers = Math.max(0, this.activeDesktopWebRenderers - 1);
    }
    sub.signal.removeEventListener("abort", sub.onAbort);
    if (!sub.settled) {
      sub.settled = true;
      sub.resolveLifecycle();
    }
  }
}

export interface PendingTakeoverEntry {
  readonly workspaceId: string;
  readonly cwd: string;
  readonly name: string | null;
  readonly command: string | null;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly input: string | null;
  readonly maxReplayBytes: number;
  readonly defaultShell: string;
  readonly expiresAt: number;
}

export interface TakeoverCommitServerOptions {
  readonly maxPending?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly onCommit: (
    entry: PendingTakeoverEntry,
    wrapEnv: Readonly<Record<string, string>>,
  ) => Promise<boolean>;
}

const TRANSIENT_WRAP_ENV_KEYS = new Set([
  "TERM",
  "COLORTERM",
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
  "SHLVL",
  "PWD",
  "OLDPWD",
  "_",
]);

function extractSafeWrapEnv(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return result;
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      key.length === 0 ||
      key.includes("=") ||
      key.includes("\0") ||
      typeof value !== "string" ||
      value.includes("\0")
    ) {
      continue;
    }
    result[key] = value;
  }
  return result;
}

function mergeCommittedTakeoverEnv(
  stagedRequestEnv: Readonly<Record<string, string>>,
  wrapEnv: Readonly<Record<string, string>>,
  daemonBaseEnv: NodeJS.ProcessEnv | undefined,
): Record<string, string> {
  const baseline = daemonBaseEnv ?? process.env;
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(stagedRequestEnv)) {
    if (key.length === 0 || key.includes("=") || key.includes("\0") || value.includes("\0")) {
      continue;
    }
    merged[key] = value;
  }
  for (const [key, value] of Object.entries(wrapEnv)) {
    if (key.length === 0 || key.includes("=") || key.includes("\0") || value.includes("\0")) {
      continue;
    }
    if (TRANSIENT_WRAP_ENV_KEYS.has(key)) {
      continue;
    }
    if (baseline[key] !== value) {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * H1: Lazily initialized, private local-only 2-phase commit IPC server for
 * `terminal.create.before` takeover. On POSIX listens on a `0o600` Unix socket
 * inside an exclusive `0o700` temp directory; on win32 listens on a random
 * per-process named pipe. Staged single-use 256-bit tokens expire after 10s
 * and are verified in constant time via `crypto.timingSafeEqual`.
 */
export class TakeoverCommitServer {
  private readonly maxPending: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly onCommit: TakeoverCommitServerOptions["onCommit"];
  private readonly pendingTakeovers = new Map<string, PendingTakeoverEntry>();
  private readonly activeSockets = new Set<net.Socket>();
  private server: net.Server | null = null;
  private socketDir: string | null = null;
  private socketPath: string | null = null;
  private listenPromise: Promise<string> | null = null;
  private pruneTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: TakeoverCommitServerOptions) {
    this.maxPending = Math.max(1, Math.floor(options.maxPending ?? MAX_PENDING_TAKEOVERS));
    this.ttlMs = Math.max(1, Math.floor(options.ttlMs ?? TAKEOVER_TOKEN_TTL_MS));
    this.now = options.now ?? (() => Date.now());
    this.onCommit = options.onCommit;
  }

  get pendingCount(): number {
    this.pruneExpired();
    return this.pendingTakeovers.size;
  }

  get listeningPath(): string | null {
    return this.socketPath;
  }

  async ensureListening(): Promise<string> {
    if (this.disposed) {
      throw new Error("Takeover commit server is disposed");
    }
    if (this.socketPath !== null) {
      return this.socketPath;
    }
    if (this.listenPromise !== null) {
      return this.listenPromise;
    }

    const pendingListen = this.startListening();
    this.listenPromise = pendingListen;
    try {
      return await pendingListen;
    } catch (err) {
      if (this.listenPromise === pendingListen) {
        this.listenPromise = null;
      }
      throw err;
    }
  }

  stage(entry: Omit<PendingTakeoverEntry, "expiresAt">): string {
    if (this.disposed) {
      throw new Error("Takeover commit server is disposed");
    }
    this.pruneExpired();

    while (this.pendingTakeovers.size >= this.maxPending) {
      const oldestKey = this.pendingTakeovers.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingTakeovers.delete(oldestKey);
    }

    const token = crypto.randomBytes(32).toString("hex");
    this.pendingTakeovers.set(token, {
      ...entry,
      args: [...entry.args],
      env: { ...entry.env },
      expiresAt: this.now() + this.ttlMs,
    });
    this.schedulePruneTimer();
    return token;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearPruneTimer();
    this.pendingTakeovers.clear();

    for (const socket of [...this.activeSockets]) {
      socket.destroy();
    }
    this.activeSockets.clear();

    if (this.listenPromise !== null) {
      await this.listenPromise.catch(() => undefined);
      this.listenPromise = null;
    }

    const srv = this.server;
    this.server = null;
    this.socketPath = null;
    if (srv !== null) {
      await new Promise<void>((resolve) => {
        try {
          srv.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }

    const dir = this.socketDir;
    this.socketDir = null;
    if (dir !== null) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async startListening(): Promise<string> {
    if (process.platform === "win32") {
      const pipePath = `\\\\.\\pipe\\paseo-ghostty-${process.pid}-${crypto.randomBytes(12).toString("hex")}`;
      const srv = net.createServer({ allowHalfOpen: true }, (socket) => {
        this.handleConnection(socket);
      });
      await this.bindServer(srv, pipePath);
      srv.unref?.();
      if (this.disposed) {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
        throw new Error("Takeover commit server is disposed");
      }
      this.server = srv;
      this.socketPath = pipePath;
      return pipePath;
    }

    const osTmp = os.tmpdir();
    const baseTmpDir =
      path.join(osTmp, "paseo-ghostty-XXXXXX", "commit.sock").length < 100 ? osTmp : "/tmp";
    const dir = await fsp.mkdtemp(path.join(baseTmpDir, "paseo-ghostty-"));
    let srv: net.Server | null = null;
    try {
      await fsp.chmod(dir, 0o700);
      if (this.disposed) {
        throw new Error("Takeover commit server is disposed");
      }

      const sockPath = path.join(dir, "commit.sock");
      srv = net.createServer({ allowHalfOpen: true }, (socket) => {
        this.handleConnection(socket);
      });
      await this.bindServer(srv, sockPath);
      srv.unref?.();
      await fsp.chmod(sockPath, 0o600);

      if (this.disposed) {
        throw new Error("Takeover commit server is disposed");
      }

      this.socketDir = dir;
      this.socketPath = sockPath;
      this.server = srv;
      return sockPath;
    } catch (err) {
      if (srv !== null) {
        const closingServer = srv;
        await new Promise<void>((resolve) => {
          try {
            closingServer.close(() => resolve());
          } catch {
            resolve();
          }
        });
      }
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  }

  private bindServer(srv: net.Server, endpoint: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        srv.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        srv.off("error", onError);
        // Keep a silent error listener post-bind so unexpected socket errors never crash the worker.
        srv.on("error", () => {});
        resolve();
      };
      srv.once("error", onError);
      srv.once("listening", onListening);
      srv.listen(endpoint);
    });
  }

  private handleConnection(socket: net.Socket): void {
    if (this.disposed) {
      socket.destroy();
      return;
    }

    this.activeSockets.add(socket);
    socket.setTimeout(TAKEOVER_SOCKET_TIMEOUT_MS);

    const conn = {
      chunks: [] as Buffer[],
      totalBytes: 0,
      handled: false,
    };

    const replyAndClose = (ok: boolean): void => {
      if (socket.destroyed) return;
      try {
        socket.end(Buffer.from([ok ? 0x06 : 0x15]));
      } catch {
        socket.destroy();
      }
    };

    const processPayload = async (rawText: string): Promise<void> => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        replyAndClose(false);
        return;
      }

      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        typeof (parsed as { token?: unknown }).token !== "string"
      ) {
        replyAndClose(false);
        return;
      }

      const candidateToken = (parsed as { token: string }).token;
      const wrapEnv = extractSafeWrapEnv((parsed as { env?: unknown }).env);
      const entry = this.consumeTokenConstantTime(candidateToken);
      if (!entry || this.disposed) {
        replyAndClose(false);
        return;
      }

      let ok = false;
      try {
        ok = await this.onCommit(entry, wrapEnv);
      } catch {
        ok = false;
      }
      replyAndClose(ok);
    };

    socket.on("data", (chunk: Buffer) => {
      if (conn.handled) return;
      conn.totalBytes += chunk.byteLength;
      if (conn.totalBytes > MAX_TAKEOVER_PAYLOAD_BYTES) {
        conn.handled = true;
        socket.destroy();
        return;
      }
      conn.chunks.push(chunk);
      if (chunk.includes(0x0a)) {
        conn.handled = true;
        const full = Buffer.concat(conn.chunks, conn.totalBytes).toString("utf8");
        const newlineIndex = full.indexOf("\n");
        const line = newlineIndex >= 0 ? full.slice(0, newlineIndex) : full;
        void processPayload(line);
      }
    });

    socket.on("end", () => {
      if (conn.handled) return;
      conn.handled = true;
      if (conn.totalBytes === 0) {
        replyAndClose(false);
        return;
      }
      const rawText = Buffer.concat(conn.chunks, conn.totalBytes).toString("utf8").trim();
      void processPayload(rawText);
    });

    socket.on("timeout", () => {
      conn.handled = true;
      socket.destroy();
    });

    socket.on("error", () => {
      conn.handled = true;
      socket.destroy();
    });

    socket.on("close", () => {
      this.activeSockets.delete(socket);
    });
  }

  private consumeTokenConstantTime(candidateToken: string): PendingTakeoverEntry | null {
    this.pruneExpired();
    if (candidateToken.length !== 64 || !/^[a-f0-9]{64}$/.test(candidateToken)) {
      return null;
    }

    const candidateBuf = Buffer.from(candidateToken, "utf8");
    let matchedKey: string | null = null;
    let matchedEntry: PendingTakeoverEntry | null = null;

    for (const [key, entry] of this.pendingTakeovers.entries()) {
      const keyBuf = Buffer.from(key, "utf8");
      if (
        keyBuf.byteLength === candidateBuf.byteLength &&
        crypto.timingSafeEqual(keyBuf, candidateBuf)
      ) {
        matchedKey = key;
        matchedEntry = entry;
      }
    }

    if (matchedKey !== null && matchedEntry !== null) {
      this.pendingTakeovers.delete(matchedKey);
      this.schedulePruneTimer();
      return matchedEntry;
    }

    return null;
  }

  private pruneExpired(): void {
    const currentNow = this.now();
    for (const [key, entry] of this.pendingTakeovers.entries()) {
      if (currentNow >= entry.expiresAt) {
        this.pendingTakeovers.delete(key);
      }
    }
  }

  private schedulePruneTimer(): void {
    this.clearPruneTimer();
    if (this.disposed || this.pendingTakeovers.size === 0) {
      return;
    }
    let earliestExpiry = Number.POSITIVE_INFINITY;
    for (const entry of this.pendingTakeovers.values()) {
      if (entry.expiresAt < earliestExpiry) {
        earliestExpiry = entry.expiresAt;
      }
    }
    if (!Number.isFinite(earliestExpiry)) {
      return;
    }
    const delayMs = Math.max(1, earliestExpiry - this.now());
    const timer = setTimeout(() => {
      this.pruneTimer = null;
      this.pruneExpired();
      this.schedulePruneTimer();
    }, delayMs);
    timer.unref?.();
    this.pruneTimer = timer;
  }

  private clearPruneTimer(): void {
    if (this.pruneTimer !== null) {
      clearTimeout(this.pruneTimer);
      this.pruneTimer = null;
    }
  }
}

export interface ServerPluginDeps {
  readonly sessionManager?: SessionManager;
  readonly fontDiscovery?: FontDiscoveryService;
  readonly launchCoordinator?: LaunchCoordinator;
  readonly takeoverTokenTtlMs?: number;
  readonly now?: () => number;
  readonly env?: NodeJS.ProcessEnv;
  readonly resolveTmuxBinary?: typeof resolveTmuxBinary;
  readonly resolveCommandExecutable?: typeof resolveCommandExecutable;
  readonly listTmuxSessions?: typeof listTmuxSessions;
  readonly hasTmuxSession?: typeof hasTmuxSession;
  readonly resolveAutoTmuxSession?: typeof resolveAutoTmuxSession;
}

const MACOS_LOGIN_CAPABLE_SHELLS = new Set(["zsh", "bash", "fish", "ksh", "tcsh", "csh"]);

function isExistingDirectory(candidate: string | undefined): candidate is string {
  if (typeof candidate !== "string" || candidate.trim().length === 0) {
    return false;
  }
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

async function resolveWorkspaceCwd(
  paseo: PluginHandlerContext["paseo"],
  workspaceId: string,
): Promise<string> {
  try {
    const ws = await paseo.workspaces.ref(workspaceId).refresh();
    if (isExistingDirectory(ws?.workspaceDirectory)) {
      return ws.workspaceDirectory;
    }
    if (isExistingDirectory(ws?.projectRootPath)) {
      return ws.projectRootPath;
    }
  } catch {
    // Fall back to user's home directory if workspace lookup fails
  }
  return os.homedir();
}

function getInteractiveShellArgs(shellPath: string): string[] {
  if (process.platform === "darwin") {
    const base = path.basename(shellPath).toLowerCase();
    if (MACOS_LOGIN_CAPABLE_SHELLS.has(base)) {
      return ["-l"];
    }
  }
  return [];
}

export function createServerPlugin(
  server: PluginServerContext,
  deps?: ServerPluginDeps,
): PluginCleanup {
  const settingsStore = server.registerSettings(ghosttySettings);
  const sessionManager = deps?.sessionManager ?? new SessionManager();
  const fontDiscovery = deps?.fontDiscovery ?? new FontDiscoveryService();
  const launchCoordinator = deps?.launchCoordinator ?? new LaunchCoordinator();
  const baseEnv = deps?.env;
  const resolveTmuxBinaryFn = deps?.resolveTmuxBinary ?? resolveTmuxBinary;
  const resolveCommandExecutableFn =
    deps?.resolveCommandExecutable ?? resolveCommandExecutable;
  const listTmuxSessionsFn = deps?.listTmuxSessions ?? listTmuxSessions;
  const hasTmuxSessionFn = deps?.hasTmuxSession ?? hasTmuxSession;
  const resolveAutoTmuxSessionFn = deps?.resolveAutoTmuxSession ?? resolveAutoTmuxSession;
  const autoTmuxLocks = new Map<string, Promise<void>>();

  type LauncherSettingsPatch = Partial<
    Pick<GhosttySettings, "useGhosttyForPaseoTerminal" | "showHeaderLauncher" | "minimalMode">
  >;

  let currentSettings: GhosttySettings = DEFAULT_GHOSTTY_SETTINGS;
  let lastSettingsRevision: string | null = null;
  let inMemoryLauncherOverlay: {
    readonly baseRevision: string | null;
    readonly patch: LauncherSettingsPatch;
  } | null = null;

  function applySettingsUpdate(next: GhosttySettings, revision?: string): void {
    if (
      revision !== undefined &&
      inMemoryLauncherOverlay !== null &&
      revision !== inMemoryLauncherOverlay.baseRevision
    ) {
      inMemoryLauncherOverlay = null;
    }
    if (revision !== undefined) {
      lastSettingsRevision = revision;
    }
    const effective: GhosttySettings =
      inMemoryLauncherOverlay !== null
        ? { ...next, ...inMemoryLauncherOverlay.patch }
        : next;
    if (effective.customFontPath !== currentSettings.customFontPath) {
      fontDiscovery.invalidateCache();
    }
    currentSettings = effective;
  }

  const unsubscribeSettings = settingsStore.subscribe((state) => {
    if (state.status === "ready") {
      applySettingsUpdate(state.values, state.revision);
    }
  });

  async function readCurrentSettings(): Promise<GhosttySettings> {
    try {
      const state = await settingsStore.read();
      if (state.status === "ready") {
        applySettingsUpdate(state.values, state.revision);
      }
    } catch {
      // Keep last known ready settings or defaults
    }
    return currentSettings;
  }

  async function tryPersistSettings(
    context: PluginHandlerContext,
    nextSettings: GhosttySettings,
  ): Promise<boolean> {
    const maybeContextSettings = (
      context as {
        readonly settings?: {
          readonly set?: (
            definition: typeof ghosttySettings,
            values: GhosttySettings,
          ) => unknown | Promise<unknown>;
        };
      }
    )?.settings;
    if (maybeContextSettings && typeof maybeContextSettings.set === "function") {
      await maybeContextSettings.set(ghosttySettings, nextSettings);
      return true;
    }
    const maybeWritableStore = settingsStore as unknown as {
      readonly set?: (values: GhosttySettings) => unknown | Promise<unknown>;
    };
    if (typeof maybeWritableStore.set === "function") {
      await maybeWritableStore.set(nextSettings);
      return true;
    }
    return false;
  }

  function assertNotDisposed(): void {
    if (sessionManager.isDisposed) {
      throw new Error("Plugin is shutting down");
    }
  }

  const takeoverCommitServer = new TakeoverCommitServer({
    ttlMs: deps?.takeoverTokenTtlMs,
    now: deps?.now,
    onCommit: async (entry, wrapEnv) => {
      if (sessionManager.isDisposed) {
        return false;
      }

      const targetCwd = isExistingDirectory(entry.cwd) ? entry.cwd : os.homedir();
      const extraEnv = mergeCommittedTakeoverEnv(entry.env, wrapEnv, baseEnv);
      const mergedEnv = buildPtyEnv({ baseEnv, extraEnv });

      let resolvedExecutable: string;
      let resolvedArgs: string[];
      let sessionTitle: string;

      if (typeof entry.command === "string" && entry.command.trim().length > 0) {
        const cmd = resolveCommandExecutableFn(entry.command.trim(), { env: mergedEnv });
        if (!cmd) {
          return false;
        }
        resolvedExecutable = cmd;
        resolvedArgs = [...entry.args];
        sessionTitle =
          (typeof entry.name === "string" && entry.name.trim().length > 0
            ? entry.name.trim()
            : path.basename(cmd)) || "Terminal";
      } else {
        resolvedExecutable = resolveShell(entry.defaultShell, { env: mergedEnv });
        resolvedArgs =
          entry.args.length > 0
            ? [...entry.args]
            : getInteractiveShellArgs(resolvedExecutable);
        sessionTitle =
          (typeof entry.name === "string" && entry.name.trim().length > 0
            ? entry.name.trim()
            : path.basename(resolvedExecutable)) || "Terminal";
      }

      let created: CreateSessionOutput;
      try {
        created = await sessionManager.createSessionReady(
          {
            workspaceId: entry.workspaceId,
            cwd: targetCwd,
            shell: resolvedExecutable,
            command: resolvedExecutable,
            args: resolvedArgs,
            cols: 120,
            rows: 36,
            env: baseEnv,
            extraEnv,
            initialInput: entry.input,
            maxReplayBytes: entry.maxReplayBytes,
            tmuxSession: null,
            title: sessionTitle,
          },
          { earlyExitWindowMs: 30 },
        );
      } catch {
        return false;
      }

      if (!created.ready || sessionManager.isDisposed) {
        return false;
      }

      launchCoordinator.publishLaunch({
        requestId: crypto.randomUUID(),
        workspaceId: entry.workspaceId,
        sessionId: created.sessionId,
        title: created.title ?? sessionTitle,
        shell: created.shell,
        cwd: created.cwd,
        backend: created.backend,
        createdAt: created.createdAt,
        source: "paseo-terminal",
      });
      return true;
    },
  });

  server.handle(createSessionRpc, async (input, { paseo }) => {
    assertNotDisposed();

    const [cwd, settings] = await Promise.all([
      resolveWorkspaceCwd(paseo, input.workspaceId),
      readCurrentSettings(),
    ]);
    assertNotDisposed();

    const maxReplayBytes = scrollbackMbToReplayBytes(settings.scrollbackMb);
    const requestedProfileId = input.profileId;
    const requestedAttachTarget = input.tmuxAttachTarget;

    if (requestedProfileId !== undefined) {
      // Strictly resolve profile by ID from daemon config — never accept client-supplied command/args.
      const profiles = await loadPaseoTerminalProfiles(paseo);
      assertNotDisposed();
      const profile = profiles.find((entry) => entry.id === requestedProfileId);
      if (!profile) {
        throw new Error(`Terminal profile not found: ${requestedProfileId}`);
      }
      const rawCommand = profile.command.split(PROMPT_SENTINEL).join("").trim();
      const resolvedCommand = resolveCommandExecutableFn(rawCommand, { env: baseEnv });
      if (!resolvedCommand) {
        throw new Error(`Terminal profile command not found: ${rawCommand || profile.command}`);
      }
      const resolvedArgs = resolveProfileArgs(profile.args);
      const env = buildPtyEnv({ baseEnv });
      assertNotDisposed();

      return sessionManager.createSessionReady(
        {
          workspaceId: input.workspaceId,
          cwd,
          shell: resolvedCommand,
          command: resolvedCommand,
          args: resolvedArgs,
          cols: input.cols,
          rows: input.rows,
          env,
          maxReplayBytes,
          tmuxSession: null,
          title: profile.name,
          replaceSessionId: input.replaceSessionId,
        },
        { earlyExitWindowMs: 30 },
      );
    }

    if (requestedAttachTarget !== undefined) {
      const sanitizedTarget = sanitizeTmuxAttachTarget(requestedAttachTarget);
      if (!sanitizedTarget) {
        throw new Error(
          "Invalid tmux attach target: expected a tmux session ID ($0) or safe session name",
        );
      }
      const tmuxBinary = resolveTmuxBinaryFn({ env: baseEnv });
      if (!tmuxBinary) {
        throw new Error("tmux is not installed or could not be found on PATH");
      }
      const exists = await hasTmuxSessionFn(sanitizedTarget, cwd, {
        tmuxBinary,
        env: baseEnv,
      });
      assertNotDisposed();
      if (!exists) {
        throw new Error(
          `Failed to attach tmux session ${sanitizedTarget}: session not found`,
        );
      }
      return sessionManager.createSessionReady(
        {
          workspaceId: input.workspaceId,
          cwd,
          shell: tmuxBinary,
          args: ["attach-session", "-t", sanitizedTarget],
          cols: input.cols,
          rows: input.rows,
          env: buildTmuxControlEnv(baseEnv),
          maxReplayBytes,
          tmuxSession: sanitizedTarget,
          replaceSessionId: input.replaceSessionId,
        },
        { earlyExitWindowMs: 120 },
      );
    }

    if (settings.tmuxAutoAttach) {
      const tmuxBinary = resolveTmuxBinaryFn({ env: baseEnv });
      if (tmuxBinary) {
        const tmuxEnv = buildTmuxControlEnv(baseEnv);
        return executeAutoTmuxCreate({
          locks: autoTmuxLocks,
          workspaceId: input.workspaceId,
          env: tmuxEnv,
          assertNotDisposed,
          listSessions: () => listTmuxSessionsFn(cwd, { tmuxBinary, env: baseEnv }),
          resolveAction: (sessions) =>
            resolveAutoTmuxSessionFn(
              settings.tmuxSessionPrefix,
              input.workspaceId,
              cwd,
              sessions,
              { tmuxBinary, env: baseEnv },
            ),
          createWithAction: (autoAction) =>
            sessionManager.createSessionReady(
              {
                workspaceId: input.workspaceId,
                cwd,
                shell: tmuxBinary,
                args: buildAutoTmuxLaunchArgs(autoAction, input.workspaceId),
                cols: input.cols,
                rows: input.rows,
                env: tmuxEnv,
                maxReplayBytes,
                tmuxSession: autoAction.sessionName,
                replaceSessionId: input.replaceSessionId,
              },
              { earlyExitWindowMs: 120 },
            ),
        });
      }
    }

    const shell = resolveShell(settings.defaultShell, { env: baseEnv });
    const args = getInteractiveShellArgs(shell);
    const env = buildPtyEnv({ baseEnv });

    assertNotDisposed();

    return sessionManager.createSessionReady(
      {
        workspaceId: input.workspaceId,
        cwd,
        shell,
        args,
        cols: input.cols,
        rows: input.rows,
        env,
        maxReplayBytes,
        tmuxSession: null,
        replaceSessionId: input.replaceSessionId,
      },
      { earlyExitWindowMs: 30 },
    );
  });

  server.handle(getSessionRpc, (input) => {
    return sessionManager.getSession(input.sessionId);
  });

  server.handle(listSessionsRpc, (input) => {
    return {
      sessions: sessionManager.listSessions(input.workspaceId),
    };
  });

  server.handle(writeInputRpc, (input) => {
    return sessionManager.write(input.sessionId, input.data, input.replyId);
  });

  server.handle(resizeSessionRpc, (input) => {
    return sessionManager.resize(input.sessionId, input.cols, input.rows);
  });

  // Idempotent close (R3-L1): converges cleanly when retrying after a lost ack.
  server.handle(closeSessionRpc, (input) => {
    const closed = sessionManager.close(input.sessionId);
    const alreadyAbsent = !sessionManager.getSession(input.sessionId).exists;
    return {
      ok: closed || alreadyAbsent,
    };
  });

  // R7-M1: Client-acknowledged primary initial-attach completion.
  server.handle(ackInitialAttachRpc, (input) => {
    return {
      ok: sessionManager.ackInitialAttach(
        input.sessionId,
        input.streamGeneration,
        input.appliedOffset,
      ),
    };
  });

  // R8-M2: Server-side handover confirmation verifying live session, active output+status
  // viewerIds, and acknowledged initial attach before the client promotes & closes old PTY.
  server.handle(confirmHandoverRpc, (input) => {
    return sessionManager.confirmHandover({
      sessionId: input.sessionId,
      outputViewerId: input.outputViewerId,
      statusViewerId: input.statusViewerId,
      requireInitialAck: input.requireInitialAck,
    });
  });

  // Synchronously throws on missing session or ERR_OFFSET_GAP (refusing subscription);
  // otherwise returns a pending Promise that resolves on signal abort and rejects with
  // ERR_BACKPRESSURE_OVERFLOW on isolated subscriber queue overflow.
  server.handle(sessionOutputSub, (input, { push, signal }) => {
    return sessionManager.subscribeOutput(input.sessionId, {
      fromOffset: input.fromOffset,
      mode: input.mode,
      viewerId: input.viewerId,
      push,
      signal,
    });
  });

  // R6-M3: Returns a lifecycle Promise that stays pending while alive and settles
  // cleanly on abort, final exit drain, or deadline so Paseo emits `subscription.closed`.
  server.handle(sessionStatusSub, (input, { push, signal }) => {
    return sessionManager.subscribeStatus(input.sessionId, {
      viewerId: input.viewerId,
      push,
      signal,
    });
  });

  // Security (M3): `customFontPath` is read EXCLUSIVELY from host settings, never RPC input.
  server.handle(listFontsRpc, async (input) => {
    if (fontDiscovery.isDisposed) {
      throw new Error("Font discovery service is disposed");
    }
    const settings = await readCurrentSettings();
    const fonts = await fontDiscovery.listFonts({
      preferredFamily: input.preferredFamily ?? settings.fontFamily,
      customFontPath: settings.customFontPath,
    });
    return { fonts };
  });

  server.handle(readFontFileRpc, async (input) => {
    return fontDiscovery.readFontById(input.id, input.revision);
  });

  server.handle(listTmuxSessionsRpc, async (input, { paseo }) => {
    const cwd = await resolveWorkspaceCwd(paseo, input.workspaceId);
    return listTmuxSessionsFn(cwd, { env: baseEnv });
  });

  server.handle(listTerminalProfilesRpc, async (_input, { paseo }) => {
    const [profiles, settings] = await Promise.all([
      loadPaseoTerminalProfiles(paseo),
      readCurrentSettings(),
    ]);
    return {
      profiles,
      useGhosttyForPaseoTerminal: settings.useGhosttyForPaseoTerminal,
      showHeaderLauncher: settings.showHeaderLauncher,
      minimalMode: settings.minimalMode,
    };
  });

  server.handle(patchLauncherSettingsRpc, async (input, context) => {
    assertNotDisposed();
    const base = await readCurrentSettings();
    assertNotDisposed();

    const launcherPatch: LauncherSettingsPatch = {};
    if (typeof input.useGhosttyForPaseoTerminal === "boolean") {
      launcherPatch.useGhosttyForPaseoTerminal = input.useGhosttyForPaseoTerminal;
    }
    if (typeof input.showHeaderLauncher === "boolean") {
      launcherPatch.showHeaderLauncher = input.showHeaderLauncher;
    }
    if (typeof input.minimalMode === "boolean") {
      launcherPatch.minimalMode = input.minimalMode;
    }

    const nextSettings: GhosttySettings = {
      ...base,
      ...launcherPatch,
    };

    const persisted = await tryPersistSettings(context, nextSettings);
    if (persisted) {
      inMemoryLauncherOverlay = null;
      applySettingsUpdate(nextSettings);
    } else {
      inMemoryLauncherOverlay = {
        baseRevision: lastSettingsRevision,
        patch: {
          ...(inMemoryLauncherOverlay?.patch ?? {}),
          ...launcherPatch,
        },
      };
      currentSettings = nextSettings;
    }

    return {
      ok: true,
      useGhosttyForPaseoTerminal: currentSettings.useGhosttyForPaseoTerminal,
      showHeaderLauncher: currentSettings.showHeaderLauncher,
      minimalMode: currentSettings.minimalMode,
    };
  });

  server.handle(claimLaunchRequestRpc, (input) => {
    return {
      launch: launchCoordinator.claimLaunch(input.workspaceId, input.requestId),
    };
  });

  server.handle(ackLaunchRequestRpc, (input) => {
    return {
      ok: launchCoordinator.ackLaunch(input.workspaceId, input.requestId, input.outcome),
    };
  });

  server.handle(launchEventsSub, (input, { push, signal }) => {
    return launchCoordinator.subscribe({
      workspaceId: input.workspaceId,
      clientPlatform: input.clientPlatform,
      desktopRenderer: input.desktopRenderer,
      push,
      signal,
    });
  });

  server.handle(workspaceSessionsSub, (input, { push, signal }) => {
    return sessionManager.subscribeWorkspaceSessions(input.workspaceId, {
      push,
      signal,
    });
  });

  // Bug #230: Reaps 0-viewer detached PTYs in a workspace when a freshly opened
  // top-level Ghostty tab detects a prior close, while preserving any pending
  // (unacknowledged) intercepted Paseo Terminal launches in LaunchCoordinator.
  server.handle(cleanupDetachedSessionsRpc, (input) => {
    assertNotDisposed();
    const excludeIds = new Set<string>(input.excludeSessionIds ?? []);
    for (const pendingSessionId of launchCoordinator.getPendingSessionIds(input.workspaceId)) {
      excludeIds.add(pendingSessionId);
    }
    const closedCount = sessionManager.closeDetachedWorkspaceSessions(
      input.workspaceId,
      [...excludeIds],
    );
    return {
      ok: true,
      closedCount,
    };
  });

  // Official Paseo 0.18.2 hook (H1 & H2): 2-phase policy-safe takeover!
  // Inside `terminal.create.before`, ZERO PTY is spawned and ZERO launch event is
  // published. Instead, after enforcing all 6 strict desktop/UI eligibility guards,
  // we stage a single-use 256-bit token on our private local IPC commit server and
  // return `{ ...request, wrap: [process.execPath, "-e", TAKEOVER_COMMIT_WRAP_SCRIPT,
  // "--", socketPath, takeoverToken] }`. If ANY later hook throws or selects another
  // wrap, Paseo aborts and our wrap never executes. ONLY when Paseo actually runs our
  // wrap does the commit server spawn the Ghostty PTY (merging env additions from later
  // hooks!) and publish the launch event.
  const unsubscribeTerminalHook =
    typeof server.addHook === "function"
      ? server.addHook("terminal.create.before", async ({ request }, context) => {
          if (sessionManager.isDisposed) {
            return undefined;
          }
          if (request.source !== "client") {
            return undefined;
          }
          if (
            typeof request.workspaceId !== "string" ||
            request.workspaceId.trim().length === 0
          ) {
            return undefined;
          }
          if (Array.isArray(request.wrap) && request.wrap.length > 0) {
            return undefined;
          }
          if (request.env?.PASEO_GHOSTTY_BYPASS === "1") {
            return undefined;
          }
          if (
            request.input !== null &&
            request.input !== undefined &&
            request.input !== ""
          ) {
            return undefined;
          }
          if (
            launchCoordinator.activeDesktopWebRendererCount <= 0 ||
            !launchCoordinator.hasDesktopWebRendererForWorkspace(request.workspaceId)
          ) {
            return undefined;
          }

          const settings = await readCurrentSettings();
          if (sessionManager.isDisposed || !settings.useGhosttyForPaseoTerminal) {
            return undefined;
          }
          if (
            launchCoordinator.activeDesktopWebRendererCount <= 0 ||
            !launchCoordinator.hasDesktopWebRendererForWorkspace(request.workspaceId)
          ) {
            return undefined;
          }

          const rawCommand =
            typeof request.command === "string" ? request.command.trim() : "";
          const reqArgs = Array.isArray(request.args) ? [...request.args] : [];
          if (rawCommand.length > 0) {
            const profiles = await loadPaseoTerminalProfiles(context?.paseo);
            if (sessionManager.isDisposed) {
              return undefined;
            }
            if (
              !isEligibleInteractiveTakeoverRequest(
                {
                  command: rawCommand,
                  args: reqArgs,
                  name: request.name ?? null,
                },
                profiles,
              )
            ) {
              return undefined;
            }
            const checkEnv = buildPtyEnv({
              baseEnv,
              extraEnv:
                request.env && typeof request.env === "object" ? request.env : undefined,
            });
            if (!resolveCommandExecutableFn(rawCommand, { env: checkEnv })) {
              return undefined;
            }
          } else if (reqArgs.length > 0) {
            return undefined;
          }

          let socketPath: string;
          try {
            socketPath = await takeoverCommitServer.ensureListening();
          } catch {
            return undefined;
          }
          if (sessionManager.isDisposed) {
            return undefined;
          }

          const takeoverToken = takeoverCommitServer.stage({
            workspaceId: request.workspaceId,
            cwd: request.cwd,
            name: request.name ?? null,
            command: rawCommand.length > 0 ? rawCommand : null,
            args: reqArgs,
            env:
              request.env && typeof request.env === "object" ? { ...request.env } : {},
            input: null,
            maxReplayBytes: scrollbackMbToReplayBytes(settings.scrollbackMb),
            defaultShell: settings.defaultShell,
          });

          return {
            ...request,
            wrap: [
              process.execPath,
              "-e",
              TAKEOVER_COMMIT_WRAP_SCRIPT,
              "--",
              socketPath,
              takeoverToken,
            ] as const,
          };
        })
      : () => {};

  return async () => {
    // R4-M4 & R5-M5: Initiate session, takeover server & font disposal synchronously
    // BEFORE awaiting unsubscribeSettings() so managers immediately block late creates/reads
    // and reap active helper children and temp sockets cleanly.
    try {
      unsubscribeTerminalHook();
    } catch {
      // Ignore hook cleanup failure
    }
    launchCoordinator.dispose();
    const takeoverDispose = takeoverCommitServer.dispose();
    const sessionDispose = sessionManager.disposeAll();
    const fontDispose = fontDiscovery.dispose();
    try {
      await unsubscribeSettings();
    } finally {
      await Promise.allSettled([takeoverDispose, sessionDispose, fontDispose]);
    }
  };
}

export default function contribute(server: PluginServerContext): PluginCleanup {
  return createServerPlugin(server);
}
