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
  type CreateSessionOutput,
  type GhosttyLaunchEvent,
  type GhosttySettings,
  type TerminalProfileInfo,
} from "./shared/contracts";
import { decodeAttachmentChunkFrame } from "./shared/attachment-frame";
import { AttachmentStore } from "./server/attachment-store";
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
export const DEFAULT_CONFIRM_LEASE_MS = 30_000;
export const MAX_SETTLED_LAUNCH_CLAIMS = 64;
export const DEFAULT_SETTLED_CLAIM_TTL_MS = 60_000;
export const MAX_PENDING_TAKEOVERS = 32;
export const TAKEOVER_TOKEN_TTL_MS = 10_000;
export const MAX_TAKEOVER_PAYLOAD_BYTES = 256 * 1024;
export const MAX_TAKEOVER_IPC_BYTES = MAX_TAKEOVER_PAYLOAD_BYTES;
export const MAX_TAKEOVER_SOCKETS = 16;
export const TAKEOVER_SOCKET_TIMEOUT_MS = 2_000;
export const TAKEOVER_COMMIT_DEADLINE_MS = 6_500;
export const TAKEOVER_WRAP_TIMEOUT_MS = 7_500;

/**
 * Tiny Node `-e` commit wrapper returned by `terminal.create.before` (R2-H1 & R2-H2).
 * Executed ONLY after all Paseo `terminal.create.before` hooks succeed and Paseo
 * actually launches the terminal: serializes the COMPLETE authoritative `process.env`
 * without truncating or dropping entries (failing visibly with exit 1 if > 256 KiB),
 * connects to the private local commit socket, requires an explicit `0x06` ACK byte
 * to exit `0`, and writes a clear diagnostic to stderr + exits `1` on NAK, EOF,
 * socket error, or timeout (7.5s, strictly > 6.5s server commit deadline).
 */
export const TAKEOVER_COMMIT_WRAP_SCRIPT = [
  'const net=require("node:net");',
  'const a=process.argv.slice(1);',
  'const i=a[0]==="--"?1:0;',
  'const s=a[i],t=a[i+1];',
  'const fail=(m)=>{try{process.stderr.write("ghostty-terminal takeover failed: "+m+String.fromCharCode(10));}catch{}process.exit(1);};',
  'if(!s||!t)fail("missing commit endpoint or token");',
  'const env={};',
  'for(const[k,v]of Object.entries(process.env)){if(typeof v==="string")env[k]=v;}',
  'const payload=JSON.stringify({token:t,env})+String.fromCharCode(10);',
  'if(Buffer.byteLength(payload,"utf8")>262144)fail("environment payload exceeds 256 KiB IPC limit");',
  'let done=false,c=null;',
  'const finish=(code,msg)=>{if(done)return;done=true;clearTimeout(tm);if(code===0){try{if(c)c.end();}catch{}process.exit(0);}try{if(c)c.destroy();}catch{}fail(msg||"commit rejected");};',
  'const tm=setTimeout(()=>finish(1,"commit timed out"),7500);',
  'try{',
  'c=net.createConnection(s,()=>{try{c.write(payload);}catch(e){finish(1,e&&e.message||"write failed");}});',
  'c.on("data",(b)=>{if(!b||b.length===0)return;if(b[0]===6){finish(0);}else{finish(1,"commit rejected by host (NAK)");}});',
  'c.on("end",()=>finish(1,"commit connection closed without ACK"));',
  'c.on("error",(e)=>finish(1,e&&e.message||"socket error"));',
  'c.on("close",()=>finish(1,"commit socket closed without ACK"));',
  '}catch(e){finish(1,e&&e.message||"connect failed");}',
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

function matchTemplateEntry(
  template: string,
  actual: string,
  expectedPrompt: string | null,
): { readonly matched: boolean; readonly prompt: string | null } {
  if (!template.includes(PROMPT_SENTINEL)) {
    return actual === template
      ? { matched: true, prompt: expectedPrompt }
      : { matched: false, prompt: expectedPrompt };
  }

  const parts = template.split(PROMPT_SENTINEL);
  if (expectedPrompt !== null) {
    return actual === parts.join(expectedPrompt)
      ? { matched: true, prompt: expectedPrompt }
      : { matched: false, prompt: expectedPrompt };
  }

  if (parts.length === 2) {
    const [prefix, suffix] = parts;
    if (
      actual.length < prefix.length + suffix.length ||
      !actual.startsWith(prefix) ||
      !actual.endsWith(suffix)
    ) {
      return { matched: false, prompt: null };
    }
    return {
      matched: true,
      prompt: actual.slice(prefix.length, actual.length - suffix.length),
    };
  }

  const prefix = parts[0];
  const suffix = parts[parts.length - 1];
  if (
    actual.length < prefix.length + suffix.length ||
    !actual.startsWith(prefix) ||
    !actual.endsWith(suffix)
  ) {
    return { matched: false, prompt: null };
  }
  const staticLen = parts.reduce((sum, part) => sum + part.length, 0);
  const placeholderCount = parts.length - 1;
  const remainder = actual.length - staticLen;
  if (remainder < 0 || remainder % placeholderCount !== 0) {
    return { matched: false, prompt: null };
  }
  const promptLen = remainder / placeholderCount;
  const candidatePrompt = actual.slice(prefix.length, prefix.length + promptLen);
  if (actual !== parts.join(candidatePrompt)) {
    return { matched: false, prompt: null };
  }
  return { matched: true, prompt: candidatePrompt };
}

/**
 * R2-M1 & R3-L2: Validates `reqArgs` strictly against a configured Paseo Terminal Profile's
 * `args` template: either exact element-for-element match against `resolveProfileArgs(profileArgs, "")`
 * (when no non-empty `expectedPrompt` is bound) OR exact `{{{prompt}}}` template substitution
 * where every placeholder agrees on one shared prompt value (including any `expectedPrompt`
 * already extracted from `profile.command`).
 */
export function matchesProfileArgsTemplate(
  profileArgs: readonly string[],
  reqArgs: readonly string[],
  expectedPrompt?: string | null,
): boolean {
  if (expectedPrompt === undefined || expectedPrompt === null || expectedPrompt === "") {
    const noPromptArgs = resolveProfileArgs(profileArgs, "");
    if (
      reqArgs.length === noPromptArgs.length &&
      reqArgs.every((arg, index) => arg === noPromptArgs[index])
    ) {
      return true;
    }
  }

  const hasArgPlaceholder = profileArgs.some((arg) => arg.includes(PROMPT_SENTINEL));
  if (!hasArgPlaceholder && (expectedPrompt === undefined || expectedPrompt === null)) {
    return false;
  }

  if (reqArgs.length !== profileArgs.length) {
    return false;
  }

  let sharedPrompt: string | null = expectedPrompt ?? null;
  for (let i = 0; i < profileArgs.length; i++) {
    const match = matchTemplateEntry(profileArgs[i], reqArgs[i], sharedPrompt);
    if (!match.matched) {
      return false;
    }
    sharedPrompt = match.prompt;
  }

  return true;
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

  // R2-M1 & R3-L2: Explicit command MUST match one of Paseo's configured terminalProfiles
  // with exact resolved args or a single shared `{{{prompt}}}` substitution across BOTH
  // `profile.command` AND `profile.args`. NEVER match by `command + title` alone!
  for (const profile of profiles) {
    const trimmedCommandTemplate = profile.command.trim();
    if (trimmedCommandTemplate.length === 0) {
      continue;
    }

    // 1. Exact no-prompt match (prompt === "")
    const noPromptCommand = trimmedCommandTemplate.split(PROMPT_SENTINEL).join("").trim();
    if (noPromptCommand.length > 0 && noPromptCommand === rawCommand) {
      const noPromptArgs = resolveProfileArgs(profile.args, "");
      if (
        reqArgs.length === noPromptArgs.length &&
        reqArgs.every((arg, index) => arg === noPromptArgs[index])
      ) {
        return true;
      }
    }

    // 2. Shared `{{{prompt}}}` substitution across command AND args
    const hasCommandPlaceholder = trimmedCommandTemplate.includes(PROMPT_SENTINEL);
    const hasArgPlaceholder = profile.args.some((arg) => arg.includes(PROMPT_SENTINEL));
    if (!hasCommandPlaceholder && !hasArgPlaceholder) {
      continue;
    }

    const commandMatch = matchTemplateEntry(trimmedCommandTemplate, rawCommand, null);
    if (!commandMatch.matched) {
      continue;
    }
    if (matchesProfileArgsTemplate(profile.args, reqArgs, commandMatch.prompt)) {
      return true;
    }
  }

  return false;
}

export type LaunchClientPlatform = "web" | "native" | "unknown";

export interface ClaimLaunchResult {
  readonly launch: GhosttyLaunchEvent | null;
  readonly claimId: string | null;
  readonly hasActiveLeasedForWorkspace: boolean;
}

export interface AckLaunchDetails {
  readonly ok: boolean;
  readonly sessionId: string | null;
}

export type AckLaunchOutcome = "confirm" | "attached" | "release";

interface PendingLaunchEntry {
  readonly event: GhosttyLaunchEvent;
  expiresAt: number;
  leaseExpiresAt: number;
  activeClaimId: string | null;
}

interface SettledLaunchClaim {
  readonly claimId: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly settledAt: number;
}

interface LaunchSubscriber {
  readonly workspaceId: string | null;
  readonly workspaceIds: ReadonlySet<string> | null;
  readonly clientPlatform: LaunchClientPlatform;
  readonly desktopRenderer: boolean;
  readonly gpuSupported: boolean;
  readonly canOpenPanel: boolean;
  readonly eligibleDesktopRenderer: boolean;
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
 * eviction, non-destructive `claimId`-bound claim leases + explicit ack/release
 * + release wake broadcast (H5, R2-M4, R2-M5), per-workspace GPU-ready desktop
 * renderer capability tracking (H2, R2-M2), and reactive `launchEventsSub` fanout.
 */
export class LaunchCoordinator {
  private readonly maxPending: number;
  private readonly ttlMs: number;
  private readonly leaseMs: number;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingLaunchEntry>();
  private readonly settledClaims = new Map<string, SettledLaunchClaim>();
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

  /**
   * R2-M2: Returns true ONLY when at least one active subscriber declared
   * `clientPlatform === "web" && desktopRenderer === true && gpuSupported === true &&
   * canOpenPanel === true` AND explicitly covers `workspaceId` via `workspaceId` or
   * `workspaceIds`.
   */
  hasEligibleDesktopRendererForWorkspace(workspaceId: string): boolean {
    if (this.activeDesktopWebRenderers <= 0) {
      return false;
    }
    const target = workspaceId.trim();
    if (!target) {
      return false;
    }
    for (const sub of this.subscribers) {
      if (sub.closed || sub.signal.aborted || !sub.eligibleDesktopRenderer) continue;
      if (
        sub.workspaceId === target ||
        (sub.workspaceIds !== null && sub.workspaceIds.has(target))
      ) {
        return true;
      }
    }
    return false;
  }

  hasDesktopWebRendererForWorkspace(workspaceId: string): boolean {
    return this.hasEligibleDesktopRendererForWorkspace(workspaceId);
  }

  publishLaunch(event: GhosttyLaunchEvent): void {
    if (this.disposed) return;
    this.pruneExpired();

    while (this.pending.size >= this.maxPending) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey === undefined) break;
      this.pending.delete(oldestKey);
    }

    const launchEvent: GhosttyLaunchEvent = {
      ...event,
      reason: "launch",
    };

    this.settledClaims.delete(launchEvent.requestId);
    this.pending.set(launchEvent.requestId, {
      event: launchEvent,
      expiresAt: this.now() + this.ttlMs,
      leaseExpiresAt: 0,
      activeClaimId: null,
    });

    this.notifySubscribers(launchEvent, { wakeAppLauncher: true });
  }

  /**
   * H5, R2-M4 & R3-M8: Assigns a temporary claim lease (`leaseExpiresAt = now + leaseMs`)
   * with a unique `claimId` without deleting the pending launch. Skips any requestId listed
   * in `excludeRequestIds` so Panel A never leases a launch targeted to Panel B, and reports
   * `hasActiveLeasedForWorkspace` when another eligible launch is currently leased.
   */
  claimLaunch(
    workspaceId: string,
    requestId?: string,
    excludeRequestIds?: readonly string[],
  ): ClaimLaunchResult {
    if (this.disposed) {
      return { launch: null, claimId: null, hasActiveLeasedForWorkspace: false };
    }
    this.pruneExpired();
    const currentNow = this.now();

    const excluded = new Set<string>();
    if (excludeRequestIds) {
      for (const rawId of excludeRequestIds) {
        const trimmed = rawId.trim();
        if (trimmed.length > 0) {
          excluded.add(trimmed);
        }
      }
    }

    const computeHasActiveLeased = (ignoreRequestId?: string): boolean => {
      for (const entry of this.pending.values()) {
        if (entry.event.workspaceId !== workspaceId) continue;
        if (entry.event.requestId === ignoreRequestId) continue;
        if (excluded.has(entry.event.requestId)) continue;
        if (entry.leaseExpiresAt > currentNow) {
          return true;
        }
      }
      return false;
    };

    if (requestId !== undefined) {
      if (excluded.has(requestId)) {
        return {
          launch: null,
          claimId: null,
          hasActiveLeasedForWorkspace: computeHasActiveLeased(),
        };
      }
      const entry = this.pending.get(requestId);
      if (
        !entry ||
        entry.event.workspaceId !== workspaceId ||
        entry.leaseExpiresAt > currentNow
      ) {
        return {
          launch: null,
          claimId: null,
          hasActiveLeasedForWorkspace: computeHasActiveLeased(),
        };
      }
      const claimId = crypto.randomUUID();
      entry.activeClaimId = claimId;
      entry.leaseExpiresAt = currentNow + this.leaseMs;
      return {
        launch: entry.event,
        claimId,
        hasActiveLeasedForWorkspace: computeHasActiveLeased(entry.event.requestId),
      };
    }

    for (const entry of this.pending.values()) {
      if (
        entry.event.workspaceId === workspaceId &&
        !excluded.has(entry.event.requestId) &&
        entry.leaseExpiresAt <= currentNow
      ) {
        const claimId = crypto.randomUUID();
        entry.activeClaimId = claimId;
        entry.leaseExpiresAt = currentNow + this.leaseMs;
        return {
          launch: entry.event,
          claimId,
          hasActiveLeasedForWorkspace: computeHasActiveLeased(entry.event.requestId),
        };
      }
    }

    return {
      launch: null,
      claimId: null,
      hasActiveLeasedForWorkspace: computeHasActiveLeased(),
    };
  }

  /**
   * R2-M4, R2-M5, R3-H1 & R4-H2: 2-phase recoverable, idempotent launch settlement:
   * - `"confirm"`: verifies `entry.activeClaimId === claimId`, extends lease to 30s
   *   WITHOUT deleting `entry` from `pending` (recoverable on crash/reload before viewer attaches).
   * - `"attached"`: atomically settles & deletes `entry`, recording in bounded `settledClaims`
   *   (max 64, TTL 60s) so duplicate/retried ACKs with the same `(workspaceId, claimId)` return
   *   `{ ok: true, sessionId }` idempotently.
   * - `"release"`: releases lease immediately and notifies mounted workspace panels.
   */
  ackLaunchWithDetails(
    workspaceId: string,
    requestId: string,
    claimId: string,
    outcome: AckLaunchOutcome,
  ): AckLaunchDetails {
    if (this.disposed) return { ok: false, sessionId: null };
    if (typeof claimId !== "string" || claimId.trim().length === 0) {
      return { ok: false, sessionId: null };
    }
    this.pruneExpired();
    const currentNow = this.now();

    const entry = this.pending.get(requestId);
    if (!entry) {
      if (outcome === "attached") {
        const settled = this.settledClaims.get(requestId);
        if (
          settled &&
          settled.workspaceId === workspaceId &&
          settled.claimId === claimId
        ) {
          return { ok: true, sessionId: settled.sessionId };
        }
      }
      return { ok: false, sessionId: null };
    }

    if (
      entry.event.workspaceId !== workspaceId ||
      entry.activeClaimId === null ||
      entry.activeClaimId !== claimId
    ) {
      return { ok: false, sessionId: null };
    }

    const sessionId = entry.event.sessionId;
    if (outcome === "confirm") {
      const extendedLease = currentNow + DEFAULT_CONFIRM_LEASE_MS;
      entry.leaseExpiresAt = Math.max(entry.leaseExpiresAt, extendedLease);
      entry.expiresAt = Math.max(entry.expiresAt, entry.leaseExpiresAt + this.leaseMs);
      return { ok: true, sessionId };
    }

    if (outcome === "attached") {
      this.pending.delete(requestId);
      while (this.settledClaims.size >= MAX_SETTLED_LAUNCH_CLAIMS) {
        const oldestKey = this.settledClaims.keys().next().value;
        if (oldestKey === undefined) break;
        this.settledClaims.delete(oldestKey);
      }
      this.settledClaims.set(requestId, {
        claimId,
        workspaceId,
        sessionId,
        settledAt: currentNow,
      });
      return { ok: true, sessionId };
    }

    entry.activeClaimId = null;
    entry.leaseExpiresAt = 0;
    const releasedEvent: GhosttyLaunchEvent = {
      ...entry.event,
      reason: "released",
    };
    // Wake ONLY already-mounted workspace-scoped panel subscribers (`sub.workspaceId === target`),
    // NEVER app-lifetime multi-workspace panel openers (`sub.workspaceId === null`), so releasing
    // a lease never re-opens a closed Ghostty tab.
    this.notifySubscribers(releasedEvent, { wakeAppLauncher: false });
    return { ok: true, sessionId };
  }

  /**
   * R2-M4, R2-M5 & R4-H2: Boolean convenience wrapper around `ackLaunchWithDetails`.
   */
  ackLaunch(
    workspaceId: string,
    requestId: string,
    claimId: string,
    outcome: AckLaunchOutcome,
  ): boolean {
    return this.ackLaunchWithDetails(workspaceId, requestId, claimId, outcome).ok;
  }

  /**
   * Purges any pending (unacknowledged) launch entries referencing `sessionId`
   * when that session is explicitly closed, preventing stale re-claims or re-opens.
   */
  discardSession(sessionId: string): number {
    if (this.disposed) return 0;
    let removed = 0;
    for (const [key, entry] of this.pending.entries()) {
      if (entry.event.sessionId === sessionId) {
        this.pending.delete(key);
        removed++;
      }
    }
    for (const [key, settled] of this.settledClaims.entries()) {
      if (settled.sessionId === sessionId) {
        this.settledClaims.delete(key);
      }
    }
    return removed;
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
    workspaceIds?: readonly string[];
    clientPlatform?: LaunchClientPlatform;
    desktopRenderer?: boolean;
    gpuSupported?: boolean;
    canOpenPanel?: boolean;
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
    const gpuSupported = options.gpuSupported === true;
    const canOpenPanel = options.canOpenPanel === true;
    const eligibleDesktopRenderer =
      clientPlatform === "web" && desktopRenderer && gpuSupported && canOpenPanel;

    const normalizedWorkspaceId =
      typeof options.workspaceId === "string" && options.workspaceId.trim().length > 0
        ? options.workspaceId.trim()
        : null;
    let normalizedWorkspaceIds: Set<string> | null = null;
    if (Array.isArray(options.workspaceIds)) {
      const set = new Set<string>();
      for (const rawId of options.workspaceIds) {
        if (typeof rawId === "string" && rawId.trim().length > 0) {
          set.add(rawId.trim());
        }
      }
      normalizedWorkspaceIds = set;
    }

    const sub: LaunchSubscriber = {
      workspaceId: normalizedWorkspaceId,
      workspaceIds: normalizedWorkspaceIds,
      clientPlatform,
      desktopRenderer,
      gpuSupported,
      canOpenPanel,
      eligibleDesktopRenderer,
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
    if (sub.eligibleDesktopRenderer) {
      this.activeDesktopWebRenderers++;
    }
    options.signal.addEventListener("abort", sub.onAbort, { once: true });

    // R3-H3: Replay any unexpired, currently unleased pending launches matching this
    // subscriber so a brief disconnect/reconnect right after an irreversible 0x06 ACK
    // commit never loses a committed launch!
    this.pruneExpired();
    const currentNow = this.now();
    for (const entry of this.pending.values()) {
      if (entry.leaseExpiresAt > currentNow) continue;
      const targetWorkspace = entry.event.workspaceId.trim();
      const matchesSingle = sub.workspaceId === targetWorkspace;
      const matchesMulti =
        sub.workspaceId === null &&
        sub.eligibleDesktopRenderer &&
        sub.workspaceIds !== null &&
        sub.workspaceIds.has(targetWorkspace);
      if (!matchesSingle && !matchesMulti) continue;
      if (sub.queue.length >= 64) {
        sub.queue.shift();
      }
      sub.queue.push({ ...entry.event, reason: "launch" });
    }
    if (sub.queue.length > 0 && !sub.draining) {
      void this.drainSubscriber(sub);
    }

    return lifecyclePromise;
  }

  dispose(): void {
    this.disposed = true;
    this.pending.clear();
    this.settledClaims.clear();
    for (const sub of [...this.subscribers]) {
      this.detachSubscriber(sub);
    }
    this.activeDesktopWebRenderers = 0;
  }

  private notifySubscribers(
    event: GhosttyLaunchEvent,
    options?: { readonly wakeAppLauncher?: boolean },
  ): void {
    const targetWorkspace = event.workspaceId.trim();
    const wakeAppLauncher = options?.wakeAppLauncher !== false;
    for (const sub of [...this.subscribers]) {
      if (sub.closed || sub.signal.aborted) continue;
      const matchesSingle = sub.workspaceId === targetWorkspace;
      const matchesMulti =
        wakeAppLauncher &&
        sub.workspaceId === null &&
        sub.eligibleDesktopRenderer &&
        sub.workspaceIds !== null &&
        sub.workspaceIds.has(targetWorkspace);
      if (!matchesSingle && !matchesMulti) {
        continue;
      }
      if (sub.queue.length >= 64) {
        sub.queue.shift();
      }
      sub.queue.push(event);
      if (!sub.draining) {
        void this.drainSubscriber(sub);
      }
    }
  }

  private pruneExpired(): void {
    const currentNow = this.now();
    for (const [key, entry] of this.pending.entries()) {
      if (currentNow >= entry.expiresAt) {
        this.pending.delete(key);
      }
    }
    for (const [key, settled] of this.settledClaims.entries()) {
      if (currentNow - settled.settledAt >= DEFAULT_SETTLED_CLAIM_TTL_MS) {
        this.settledClaims.delete(key);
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
    if (sub.eligibleDesktopRenderer) {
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

export interface TakeoverCommitContext {
  readonly commitDeadlineAt: number;
  readonly isSocketAlive: () => boolean;
  readonly sendAck: () => Promise<boolean>;
  readonly now: () => number;
}

export interface TakeoverCommitServerOptions {
  readonly maxPending?: number;
  readonly ttlMs?: number;
  readonly maxSockets?: number;
  readonly commitDeadlineMs?: number;
  readonly readTimeoutMs?: number;
  readonly now?: () => number;
  readonly onCommit: (
    entry: PendingTakeoverEntry,
    wrapEnv: Readonly<Record<string, string>>,
    context: TakeoverCommitContext,
  ) => Promise<boolean>;
}

const WRAPPER_OWNED_ENV_KEYS = new Set(["_", "ELECTRON_RUN_AS_NODE"]);

export interface BuildTakeoverWrapArgvOptions {
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
  readonly isElectronRuntime?: boolean;
  readonly envBin?: string | null;
  readonly nodeBin?: string | null;
}

/**
 * Builds the `terminal.create.before` 2-phase commit wrapper argv.
 *
 * On packaged macOS/Linux Electron builds (`Paseo.app`), the daemon runs via Electron's
 * binary (`process.execPath`) with `ELECTRON_RUN_AS_NODE=1`, while Paseo's
 * `createExternalProcessEnv` (`server/paseo-env.js`) unconditionally strips
 * `ELECTRON_RUN_AS_NODE` before spawning any terminal (including `wrap`). Prefixing
 * `[envBin, "ELECTRON_RUN_AS_NODE=1", runtimeExecPath, ...]` on POSIX restores
 * Node-mode execution inside the short-lived commit wrapper after Paseo scrubs the
 * spawn env, while `WRAPPER_OWNED_ENV_KEYS` strips `ELECTRON_RUN_AS_NODE` before
 * spawning the Ghostty PTY so Electron GUI apps launched in the shell stay unaffected.
 */
export function buildTakeoverWrapArgv(
  socketPath: string,
  takeoverToken: string,
  options?: BuildTakeoverWrapArgvOptions,
): readonly [executable: string, ...args: string[]] {
  const platform = options?.platform ?? process.platform;
  const runtimeExecPath = options?.execPath ?? process.execPath;
  const isElectronRuntime =
    options?.isElectronRuntime ??
    typeof (process.versions as Record<string, string | undefined>).electron === "string";

  if (platform !== "win32") {
    const resolvedEnvBin =
      options?.envBin !== undefined
        ? options.envBin
        : fs.existsSync("/usr/bin/env")
          ? "/usr/bin/env"
          : resolveCommandExecutable("env");
    if (typeof resolvedEnvBin === "string" && resolvedEnvBin.length > 0) {
      return [
        resolvedEnvBin,
        "ELECTRON_RUN_AS_NODE=1",
        runtimeExecPath,
        "-e",
        TAKEOVER_COMMIT_WRAP_SCRIPT,
        "--",
        socketPath,
        takeoverToken,
      ];
    }
    const fallbackBin =
      isElectronRuntime && typeof options?.nodeBin === "string" && options.nodeBin.length > 0
        ? options.nodeBin
        : runtimeExecPath;
    return [
      fallbackBin,
      "-e",
      TAKEOVER_COMMIT_WRAP_SCRIPT,
      "--",
      socketPath,
      takeoverToken,
    ];
  }

  const winExecBin =
    isElectronRuntime && typeof options?.nodeBin === "string" && options.nodeBin.length > 0
      ? options.nodeBin
      : runtimeExecPath;
  return [
    winExecBin,
    "-e",
    TAKEOVER_COMMIT_WRAP_SCRIPT,
    "--",
    socketPath,
    takeoverToken,
  ];
}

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

/**
 * R2-H2 & R3-M12: Builds the authoritative post-hook PTY environment strictly from the
 * wrapper's captured `process.env`, preserving variable removals, baseline resets, and
 * shell/policy keys (`OLDPWD`, `SHLVL`, explicit `""`). Strips wrapper-owned keys
 * (`_`, `ELECTRON_RUN_AS_NODE`) UNLESS explicitly provided in `stagedHookEnv`.
 */
export function buildAuthoritativeTakeoverEnv(
  wrapEnv: Readonly<Record<string, string>>,
  stagedHookEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const authoritative: Record<string, string> = {};
  for (const [key, value] of Object.entries(wrapEnv)) {
    if (
      key.length === 0 ||
      key.includes("=") ||
      key.includes("\0") ||
      value.includes("\0")
    ) {
      continue;
    }
    if (WRAPPER_OWNED_ENV_KEYS.has(key)) {
      if (
        stagedHookEnv !== undefined &&
        Object.prototype.hasOwnProperty.call(stagedHookEnv, key)
      ) {
        const stagedValue = stagedHookEnv[key];
        if (typeof stagedValue === "string" && !stagedValue.includes("\0")) {
          authoritative[key] = stagedValue;
        }
      }
      continue;
    }
    authoritative[key] = value;
  }
  return authoritative;
}

/**
 * H1, R2-H1, R2-H2, R2-M3: Lazily initialized, private local-only 2-phase commit
 * IPC server for `terminal.create.before` takeover. On POSIX listens on a `0o600`
 * Unix socket inside an exclusive `0o700` temp directory; on win32 listens on a
 * random per-process named pipe. Enforces a 16-socket cap, absolute per-socket
 * deadline timer, 256 KiB payload limit, token-first `crypto.timingSafeEqual`
 * verification BEFORE iterating `env`, and explicit `0x06` ACK / `0x15` NAK framing.
 */
export class TakeoverCommitServer {
  private readonly maxPending: number;
  private readonly ttlMs: number;
  private readonly maxSockets: number;
  private readonly commitDeadlineMs: number;
  private readonly readTimeoutMs: number;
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
    this.maxSockets = Math.max(1, Math.floor(options.maxSockets ?? MAX_TAKEOVER_SOCKETS));
    this.commitDeadlineMs = Math.max(
      1,
      Math.floor(options.commitDeadlineMs ?? TAKEOVER_COMMIT_DEADLINE_MS),
    );
    this.readTimeoutMs = Math.max(
      1,
      Math.floor(options.readTimeoutMs ?? TAKEOVER_SOCKET_TIMEOUT_MS),
    );
    this.now = options.now ?? (() => Date.now());
    this.onCommit = options.onCommit;
  }

  get pendingCount(): number {
    this.pruneExpired();
    return this.pendingTakeovers.size;
  }

  get activeSocketCount(): number {
    return this.activeSockets.size;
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
    // R2-M3: Hard concurrent IPC connection cap (16 sockets) prevents fd exhaustion.
    if (this.disposed || this.activeSockets.size >= this.maxSockets) {
      socket.destroy();
      return;
    }

    this.activeSockets.add(socket);
    const acceptedAt = this.now();
    const commitDeadlineAt = acceptedAt + this.commitDeadlineMs;
    socket.setTimeout(this.readTimeoutMs);

    const conn = {
      chunks: [] as Buffer[],
      totalBytes: 0,
      handled: false,
      closed: false,
      errored: false,
      ackSent: false,
    };

    // R2-M3: Absolute deadline timer from socket acceptance (independent of slowloris trickle).
    const absoluteGraceMs = Math.min(1000, Math.max(100, this.commitDeadlineMs));
    const absoluteDeadlineTimer = setTimeout(() => {
      conn.handled = true;
      conn.closed = true;
      conn.errored = true;
      socket.destroy();
    }, this.commitDeadlineMs + absoluteGraceMs);
    absoluteDeadlineTimer.unref?.();

    const isSocketAlive = (): boolean =>
      !this.disposed && !conn.closed && !conn.errored && !socket.destroyed && socket.writable;

    const replyNakAndClose = (): void => {
      if (conn.ackSent || socket.destroyed) return;
      try {
        socket.end(Buffer.from([0x15]));
      } catch {
        socket.destroy();
      }
    };

    const sendAck = (): Promise<boolean> => {
      if (conn.ackSent) {
        return Promise.resolve(!conn.errored && !this.disposed);
      }
      if (!isSocketAlive() || this.now() >= commitDeadlineAt) {
        return Promise.resolve(false);
      }
      conn.ackSent = true;
      return new Promise<boolean>((resolve) => {
        const ackState = { settled: false };
        const finish = (ok: boolean): void => {
          if (ackState.settled) return;
          ackState.settled = true;
          socket.off("error", onErr);
          socket.off("close", onClose);
          resolve(ok);
        };
        const onErr = (): void => finish(false);
        // If the socket closes before the ACK write callback completes, we cannot
        // prove the peer received the 0x06 byte — treat as failed so caller cancels.
        const onClose = (): void => finish(false);
        socket.once("error", onErr);
        socket.once("close", onClose);
        try {
          socket.end(Buffer.from([0x06]), () => {
            finish(!conn.errored && !this.disposed);
          });
        } catch {
          finish(false);
        }
      });
    };

    const processPayload = async (rawText: string): Promise<void> => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        replyNakAndClose();
        return;
      }

      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        typeof (parsed as { token?: unknown }).token !== "string"
      ) {
        replyNakAndClose();
        return;
      }

      // R2-M3: Validate & consume token in constant time BEFORE iterating/validating `env`.
      const candidateToken = (parsed as { token: string }).token;
      const entry = this.consumeTokenConstantTime(candidateToken);
      if (!entry || !isSocketAlive() || this.now() >= commitDeadlineAt) {
        replyNakAndClose();
        return;
      }

      // Extend inactivity timeout up to the shared commit deadline now that payload is validated.
      socket.setTimeout(Math.max(50, commitDeadlineAt - this.now() + 1000));

      const wrapEnv = extractSafeWrapEnv((parsed as { env?: unknown }).env);
      const commitContext: TakeoverCommitContext = {
        commitDeadlineAt,
        isSocketAlive,
        sendAck,
        now: this.now,
      };

      let ok = false;
      try {
        ok = await this.onCommit(entry, wrapEnv, commitContext);
      } catch {
        ok = false;
      }

      if (ok && !conn.ackSent) {
        await sendAck();
      } else if (!ok && !conn.ackSent) {
        replyNakAndClose();
      }
    };

    socket.on("data", (chunk: Buffer) => {
      if (conn.handled) return;
      conn.totalBytes += chunk.byteLength;
      if (conn.totalBytes > MAX_TAKEOVER_PAYLOAD_BYTES) {
        conn.handled = true;
        conn.closed = true;
        conn.errored = true;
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
        replyNakAndClose();
        return;
      }
      const rawText = Buffer.concat(conn.chunks, conn.totalBytes).toString("utf8").trim();
      void processPayload(rawText);
    });

    socket.on("timeout", () => {
      conn.handled = true;
      conn.closed = true;
      conn.errored = true;
      socket.destroy();
    });

    socket.on("error", () => {
      conn.handled = true;
      conn.closed = true;
      conn.errored = true;
      socket.destroy();
    });

    socket.on("close", () => {
      conn.closed = true;
      clearTimeout(absoluteDeadlineTimer);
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
  readonly attachmentStore?: AttachmentStore;
  readonly takeoverTokenTtlMs?: number;
  readonly takeoverCommitDeadlineMs?: number;
  readonly now?: () => number;
  readonly env?: NodeJS.ProcessEnv;
  readonly daemonNamespace?: string;
  readonly resolveTmuxBinary?: typeof resolveTmuxBinary;
  readonly resolveCommandExecutable?: typeof resolveCommandExecutable;
  readonly listTmuxSessions?: typeof listTmuxSessions;
  readonly hasTmuxSession?: typeof hasTmuxSession;
  readonly resolveAutoTmuxSession?: typeof resolveAutoTmuxSession;
}

const MACOS_LOGIN_CAPABLE_SHELLS = new Set(["zsh", "bash", "fish", "ksh", "tcsh", "csh"]);

/**
 * R6-M16: Computes a deterministic 16-hex daemon namespace derived from host identity,
 * user, and Paseo config/home directory so clients can safely isolate persisted storage
 * per daemon even when Paseo `0.18.2` omits `client.host` / `client.daemonId`.
 */
export function computeDaemonNamespace(options?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly hostname?: string;
  readonly homeDir?: string;
}): string {
  const source = options?.env ?? process.env;
  const host =
    typeof options?.hostname === "string" && options.hostname.trim().length > 0
      ? options.hostname.trim()
      : os.hostname() || "unknown-host";
  const home =
    (typeof options?.homeDir === "string" && options.homeDir.trim().length > 0
      ? options.homeDir.trim()
      : null) ??
    (typeof source.HOME === "string" && source.HOME.trim().length > 0 ? source.HOME.trim() : null) ??
    (typeof source.USERPROFILE === "string" && source.USERPROFILE.trim().length > 0
      ? source.USERPROFILE.trim()
      : null) ??
    os.homedir();
  const paseoDir =
    (typeof source.PASEO_CONFIG_DIR === "string" && source.PASEO_CONFIG_DIR.trim().length > 0
      ? source.PASEO_CONFIG_DIR.trim()
      : null) ??
    (typeof source.PASEO_HOME === "string" && source.PASEO_HOME.trim().length > 0
      ? source.PASEO_HOME.trim()
      : null) ??
    (typeof source.XDG_CONFIG_HOME === "string" && source.XDG_CONFIG_HOME.trim().length > 0
      ? path.join(source.XDG_CONFIG_HOME.trim(), "paseo")
      : path.join(home, ".paseo"));
  const user =
    (typeof source.USER === "string" && source.USER.trim().length > 0 ? source.USER.trim() : null) ??
    (typeof source.USERNAME === "string" && source.USERNAME.trim().length > 0
      ? source.USERNAME.trim()
      : "");
  const material = `paseo-ghostty-ns:v1\0${process.platform}\0${host}\0${user}\0${home}\0${paseoDir}`;
  return crypto.createHash("sha256").update(material, "utf8").digest("hex").slice(0, 16);
}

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
  const attachmentStore = deps?.attachmentStore ?? new AttachmentStore();
  const baseEnv = deps?.env;
  const daemonNamespace =
    typeof deps?.daemonNamespace === "string" && deps.daemonNamespace.trim().length > 0
      ? deps.daemonNamespace.trim().slice(0, 128)
      : computeDaemonNamespace({ env: baseEnv });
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

  function applySettingsUpdate(next: GhosttySettings): void {
    if (next.customFontPath !== currentSettings.customFontPath) {
      fontDiscovery.invalidateCache();
    }
    currentSettings = next;
  }

  const unsubscribeSettings = settingsStore.subscribe((state) => {
    if (state.status === "ready") {
      applySettingsUpdate(state.values);
    }
  });

  async function readCurrentSettings(): Promise<GhosttySettings> {
    try {
      const state = await settingsStore.read();
      if (state.status === "ready") {
        applySettingsUpdate(state.values);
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
    commitDeadlineMs: deps?.takeoverCommitDeadlineMs,
    now: deps?.now,
    onCommit: async (entry, wrapEnv, commitCtx) => {
      // R2-H1 & R2-M2: Verify deadline, socket liveness, and per-workspace GPU-ready
      // desktop renderer BEFORE spawning any Ghostty PTY.
      if (
        sessionManager.isDisposed ||
        !commitCtx.isSocketAlive() ||
        commitCtx.now() >= commitCtx.commitDeadlineAt ||
        !launchCoordinator.hasEligibleDesktopRendererForWorkspace(entry.workspaceId)
      ) {
        return false;
      }

      // R2-H2 & R3-M12: Use the wrapper's complete post-hook environment as authoritativeEnv
      // so policy variable removals and baseline resets are preserved 100%, while only
      // stripping wrapper-owned keys (`_`, `ELECTRON_RUN_AS_NODE`) when absent from entry.env.
      const targetCwd = isExistingDirectory(entry.cwd) ? entry.cwd : os.homedir();
      const authoritativeEnv = buildAuthoritativeTakeoverEnv(wrapEnv, entry.env);
      const effectiveEnv = buildPtyEnv({ authoritativeEnv });

      let resolvedExecutable: string;
      let resolvedArgs: string[];
      let sessionTitle: string;

      if (typeof entry.command === "string" && entry.command.trim().length > 0) {
        const cmd = resolveCommandExecutableFn(entry.command.trim(), { env: effectiveEnv });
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
        resolvedExecutable = resolveShell(entry.defaultShell, { env: effectiveEnv });
        resolvedArgs =
          entry.args.length > 0
            ? [...entry.args]
            : getInteractiveShellArgs(resolvedExecutable);
        sessionTitle =
          (typeof entry.name === "string" && entry.name.trim().length > 0
            ? entry.name.trim()
            : path.basename(resolvedExecutable)) || "Terminal";
      }

      const remainingBeforeSpawnMs = commitCtx.commitDeadlineAt - commitCtx.now();
      if (remainingBeforeSpawnMs <= 0) {
        return false;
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
            authoritativeEnv,
            initialInput: entry.input,
            maxReplayBytes: entry.maxReplayBytes,
            tmuxSession: null,
            title: sessionTitle,
          },
          {
            readyTimeoutMs: Math.min(3000, remainingBeforeSpawnMs),
            earlyExitWindowMs: 30,
            shouldAbort: () =>
              sessionManager.isDisposed ||
              !commitCtx.isSocketAlive() ||
              !launchCoordinator.hasEligibleDesktopRendererForWorkspace(entry.workspaceId),
            deadlineAt: commitCtx.commitDeadlineAt,
          },
        );
      } catch {
        return false;
      }

      // R2-H1, R2-M2 & R3-H3: Perform ALL readiness, liveness, deadline, and renderer
      // checks strictly BEFORE the irreversible 0x06 ACK commit point.
      const cancelCreatedSession = (): false => {
        sessionManager.close(created.sessionId);
        return false;
      };

      if (
        !created.ready ||
        sessionManager.isDisposed ||
        !commitCtx.isSocketAlive() ||
        commitCtx.now() >= commitCtx.commitDeadlineAt ||
        !launchCoordinator.hasEligibleDesktopRendererForWorkspace(entry.workspaceId)
      ) {
        return cancelCreatedSession();
      }

      // R3-H3: Stage the GhosttyLaunchEvent BEFORE calling sendAck().
      const launchEvent: GhosttyLaunchEvent = {
        requestId: crypto.randomUUID(),
        workspaceId: entry.workspaceId,
        sessionId: created.sessionId,
        title: created.title ?? sessionTitle,
        shell: created.shell,
        cwd: created.cwd,
        backend: created.backend,
        createdAt: created.createdAt,
        source: "paseo-terminal",
        reason: "launch",
      };

      // R2-H1 & R3-H3: Confirm positive 0x06 ACK write succeeds. If `!acked`, cancel PTY.
      // Once `acked === true` (IRREVERSIBLE COMMIT POINT), NEVER re-check renderer presence
      // and NEVER close the PTY — always publish & store so reconnecting clients replay it!
      const acked = await commitCtx.sendAck();
      if (!acked) {
        return cancelCreatedSession();
      }

      launchCoordinator.publishLaunch(launchEvent);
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
          ownerPanelId: input.ownerPanelId,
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
          ownerPanelId: input.ownerPanelId,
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
                ownerPanelId: input.ownerPanelId,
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
        ownerPanelId: input.ownerPanelId,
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
      daemonNamespace,
    };
  });

  server.handle(writeInputRpc, (input) => {
    return sessionManager.write(input.sessionId, input.data, input.replyId);
  });

  server.handle(resizeSessionRpc, (input) => {
    return sessionManager.resize(input.sessionId, input.cols, input.rows);
  });

  // Idempotent close (R3-L1): converges cleanly when retrying after a lost ack,
  // and purges any lingering unacknowledged LaunchCoordinator entry for that session.
  server.handle(closeSessionRpc, (input) => {
    launchCoordinator.discardSession(input.sessionId);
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

  // R5-H1: Holds daemon-side ownership leases (`watchRefs`) on all active & background
  // sessions owned by an open Ghostty tab and pushes live exit/title/deletion updates.
  server.handle(sessionWatchSub, (input, { push, signal }) => {
    return sessionManager.subscribeSessionWatch(input.workspaceId, input.sessionIds, {
      push,
      signal,
    });
  });

  // R6-H1: Durable per-tab ownership leases surviving Paseo LRU unmounts & transient watch drops.
  server.handle(renewTabOwnershipRpc, (input) => {
    assertNotDisposed();
    return sessionManager.renewTabOwnership(
      input.workspaceId,
      input.tabId,
      input.sessionIds,
      input.ttlMs,
    );
  });

  server.handle(releaseTabOwnershipRpc, (input) => {
    if (sessionManager.isDisposed) {
      return { ok: false };
    }
    return {
      ok: sessionManager.releaseTabOwnership(input.workspaceId, input.tabId, input.sessionIds),
    };
  });

  // Security (M3): `customFontPath` is read EXCLUSIVELY from host settings, never RPC input.
  server.handle(listFontsRpc, async (input) => {
    if (fontDiscovery.isDisposed) {
      throw new Error("Font discovery service is disposed");
    }
    const settings = await readCurrentSettings();
    const { fonts, diagnostics } = await fontDiscovery.listFontsWithDiagnostics({
      preferredFamily: input.preferredFamily ?? settings.fontFamily,
      preferredCjkFamily: input.preferredCjkFamily ?? settings.cjkFontFamily,
      customFontPath: settings.customFontPath,
    });
    return { fonts, diagnostics };
  });

  server.handle(readFontFileRpc, async (input) => {
    return fontDiscovery.readFontById(input.id, input.revision);
  });

  server.handle(readFontChunkRpc, async (input) => {
    return fontDiscovery.readFontChunk(
      input.id,
      input.revision,
      input.offset,
      input.length,
      input.transferToken,
    );
  });

  server.handle(statFontTransferRpc, async (input) => {
    return fontDiscovery.statFontTransfer(input.id, input.revision);
  });

  server.handle(releaseFontTransferRpc, (input) => {
    return {
      ok: fontDiscovery.releaseFontTransfer(input.transferToken),
    };
  });

  server.handle(uploadAttachmentChunkRpc, async (frame) => {
    assertNotDisposed();
    const decoded = decodeAttachmentChunkFrame(frame);
    if (!decoded) {
      return {
        ok: false,
        completed: false,
        path: null,
        sizeBytes: 0,
        error: "Invalid attachment chunk frame",
      };
    }
    return attachmentStore.uploadChunk({
      ...decoded.meta,
      chunk: decoded.chunk,
    });
  });

  server.handle(abortAttachmentUploadRpc, async (input) => {
    assertNotDisposed();
    const ok = await attachmentStore.abortUpload(input.uploadId, input.ownerToken);
    return { ok };
  });

  server.handle(verifyLocalFileRpc, async (input) => {
    assertNotDisposed();
    return attachmentStore.verifyLocalFile(input.filePath, input.expectedSize, {
      sampleSha256: input.sampleSha256,
      sampleBytes: input.sampleBytes,
      fullSha256: input.fullSha256,
    });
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
      daemonNamespace,
    };
  });

  // R2-M7: Honest settings persistence — only returns `ok: true` when backed by a
  // writable persistent store (`context.settings.set`). On Paseo 0.18.2's read-only
  // server `PluginSettings`, returns `ok: false` without installing an ephemeral
  // in-memory overlay (clients persist authoritatively via `settingsRpc`).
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
      applySettingsUpdate(nextSettings);
      return {
        ok: true,
        useGhosttyForPaseoTerminal: currentSettings.useGhosttyForPaseoTerminal,
        showHeaderLauncher: currentSettings.showHeaderLauncher,
        minimalMode: currentSettings.minimalMode,
      };
    }

    return {
      ok: false,
      useGhosttyForPaseoTerminal: currentSettings.useGhosttyForPaseoTerminal,
      showHeaderLauncher: currentSettings.showHeaderLauncher,
      minimalMode: currentSettings.minimalMode,
    };
  });

  server.handle(claimLaunchRequestRpc, (input) => {
    return launchCoordinator.claimLaunch(
      input.workspaceId,
      input.requestId,
      input.excludeRequestIds,
    );
  });

  server.handle(ackLaunchRequestRpc, (input) => {
    const result = launchCoordinator.ackLaunchWithDetails(
      input.workspaceId,
      input.requestId,
      input.claimId,
      input.outcome,
    );
    if (
      result.ok &&
      input.outcome === "attached" &&
      result.sessionId !== null &&
      typeof input.ownerPanelId === "string" &&
      input.ownerPanelId.trim().length > 0
    ) {
      sessionManager.setSessionOwnerPanel(result.sessionId, input.ownerPanelId);
    }
    return {
      ok: result.ok,
    };
  });

  server.handle(launchEventsSub, (input, { push, signal }) => {
    return launchCoordinator.subscribe({
      workspaceId: input.workspaceId,
      workspaceIds: input.workspaceIds,
      clientPlatform: input.clientPlatform,
      desktopRenderer: input.desktopRenderer,
      gpuSupported: input.gpuSupported,
      canOpenPanel: input.canOpenPanel,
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

  // Bug #230, R2-H3 & R3-H1: Reaps 0-viewer detached PTYs in a workspace when a freshly
  // opened top-level Ghostty tab detects a prior close, strictly scoped to `ownerPanelId`
  // when supplied, while preserving any pending (unacknowledged) launches in LaunchCoordinator.
  server.handle(cleanupDetachedSessionsRpc, (input) => {
    assertNotDisposed();
    const excludeIds = new Set<string>(input.excludeSessionIds ?? []);
    for (const pendingSessionId of launchCoordinator.getPendingSessionIds(input.workspaceId)) {
      excludeIds.add(pendingSessionId);
    }
    const closedCount = sessionManager.closeDetachedWorkspaceSessions(
      input.workspaceId,
      [...excludeIds],
      input.ownerPanelId,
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
          if (!launchCoordinator.hasEligibleDesktopRendererForWorkspace(request.workspaceId)) {
            return undefined;
          }

          const settings = await readCurrentSettings();
          if (sessionManager.isDisposed || !settings.useGhosttyForPaseoTerminal) {
            return undefined;
          }
          if (!launchCoordinator.hasEligibleDesktopRendererForWorkspace(request.workspaceId)) {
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

          const envBin =
            process.platform !== "win32"
              ? fs.existsSync("/usr/bin/env")
                ? "/usr/bin/env"
                : resolveCommandExecutableFn("env", { env: baseEnv })
              : null;
          const isElectronRuntime =
            typeof (process.versions as Record<string, string | undefined>).electron === "string";
          const nodeBin = isElectronRuntime
            ? resolveCommandExecutableFn("node", { env: baseEnv })
            : null;

          return {
            ...request,
            wrap: buildTakeoverWrapArgv(socketPath, takeoverToken, {
              envBin,
              nodeBin,
              isElectronRuntime,
            }),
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
    const attachmentDispose = attachmentStore.dispose();
    try {
      await unsubscribeSettings();
    } finally {
      await Promise.allSettled([
        takeoverDispose,
        sessionDispose,
        fontDispose,
        attachmentDispose,
      ]);
    }
  };
}

export default function contribute(server: PluginServerContext): PluginCleanup {
  return createServerPlugin(server);
}
