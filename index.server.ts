import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  DEFAULT_GHOSTTY_SETTINGS,
  TerminalProfileInfoSchema,
  ackInitialAttachRpc,
  claimLaunchRequestRpc,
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
  readFontFileRpc,
  resizeSessionRpc,
  sessionOutputSub,
  sessionStatusSub,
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

interface PendingLaunchEntry {
  readonly event: GhosttyLaunchEvent;
  readonly expiresAt: number;
}

interface LaunchSubscriber {
  readonly workspaceId: string | null;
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
  readonly now?: () => number;
}

/**
 * Bounded per-daemon coordinator for pending Ghostty launch requests (from
 * `terminal.create.before` takeover or profile launcher) with TTL eviction,
 * atomic claim, and reactive `launchEventsSub` fanout.
 */
export class LaunchCoordinator {
  private readonly maxPending: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingLaunchEntry>();
  private readonly subscribers = new Set<LaunchSubscriber>();
  private disposed = false;

  constructor(options?: LaunchCoordinatorOptions) {
    this.maxPending = Math.max(
      1,
      Math.floor(options?.maxPending ?? MAX_PENDING_LAUNCH_REQUESTS),
    );
    this.ttlMs = Math.max(1, Math.floor(options?.ttlMs ?? DEFAULT_LAUNCH_TTL_MS));
    this.now = options?.now ?? (() => Date.now());
  }

  get pendingCount(): number {
    this.pruneExpired();
    return this.pending.size;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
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

  claimLaunch(workspaceId: string, requestId?: string): GhosttyLaunchEvent | null {
    if (this.disposed) return null;
    this.pruneExpired();

    if (requestId !== undefined) {
      const entry = this.pending.get(requestId);
      if (!entry || entry.event.workspaceId !== workspaceId) {
        return null;
      }
      this.pending.delete(requestId);
      return entry.event;
    }

    for (const [key, entry] of this.pending.entries()) {
      if (entry.event.workspaceId === workspaceId) {
        this.pending.delete(key);
        return entry.event;
      }
    }

    return null;
  }

  subscribe(options: {
    workspaceId?: string;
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

    const sub: LaunchSubscriber = {
      workspaceId:
        typeof options.workspaceId === "string" && options.workspaceId.trim().length > 0
          ? options.workspaceId.trim()
          : null,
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
    options.signal.addEventListener("abort", sub.onAbort, { once: true });
    return lifecyclePromise;
  }

  dispose(): void {
    this.disposed = true;
    this.pending.clear();
    for (const sub of [...this.subscribers]) {
      this.detachSubscriber(sub);
    }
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
    sub.signal.removeEventListener("abort", sub.onAbort);
    if (!sub.settled) {
      sub.settled = true;
      sub.resolveLifecycle();
    }
  }
}

export interface ServerPluginDeps {
  readonly sessionManager?: SessionManager;
  readonly fontDiscovery?: FontDiscoveryService;
  readonly launchCoordinator?: LaunchCoordinator;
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

  function assertNotDisposed(): void {
    if (sessionManager.isDisposed) {
      throw new Error("Plugin is shutting down");
    }
  }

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
    };
  });

  server.handle(claimLaunchRequestRpc, (input) => {
    return {
      launch: launchCoordinator.claimLaunch(input.workspaceId, input.requestId),
    };
  });

  server.handle(launchEventsSub, (input, { push, signal }) => {
    return launchCoordinator.subscribe({
      workspaceId: input.workspaceId,
      push,
      signal,
    });
  });

  // Official Paseo 0.18.2 hook: when `useGhosttyForPaseoTerminal` is enabled,
  // intercept client-initiated Paseo Terminal / Terminal profile launches, spawn
  // them in Ghostty Terminal, publish a launch event for client auto-open, and
  // return a zero-exit wrap so Paseo's reconciler cleanly prunes the transient tab.
  const unsubscribeTerminalHook =
    typeof server.addHook === "function"
      ? server.addHook("terminal.create.before", async ({ request }) => {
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

          const settings = await readCurrentSettings();
          if (sessionManager.isDisposed || !settings.useGhosttyForPaseoTerminal) {
            return undefined;
          }

          const maxReplayBytes = scrollbackMbToReplayBytes(settings.scrollbackMb);
          const targetCwd = isExistingDirectory(request.cwd) ? request.cwd : os.homedir();
          const extraEnv =
            request.env && typeof request.env === "object" ? request.env : undefined;
          const mergedEnv = buildPtyEnv({ baseEnv, extraEnv });

          let resolvedExecutable: string;
          let resolvedArgs: string[];
          let sessionTitle: string;

          if (typeof request.command === "string" && request.command.trim().length > 0) {
            const cmd = resolveCommandExecutableFn(request.command.trim(), { env: mergedEnv });
            if (!cmd) {
              return undefined;
            }
            resolvedExecutable = cmd;
            resolvedArgs = Array.isArray(request.args) ? [...request.args] : [];
            sessionTitle =
              (typeof request.name === "string" && request.name.trim().length > 0
                ? request.name.trim()
                : path.basename(cmd)) || "Terminal";
          } else {
            resolvedExecutable = resolveShell(settings.defaultShell, { env: mergedEnv });
            resolvedArgs =
              Array.isArray(request.args) && request.args.length > 0
                ? [...request.args]
                : getInteractiveShellArgs(resolvedExecutable);
            sessionTitle =
              (typeof request.name === "string" && request.name.trim().length > 0
                ? request.name.trim()
                : path.basename(resolvedExecutable)) || "Terminal";
          }

          let created: CreateSessionOutput;
          try {
            created = await sessionManager.createSessionReady(
              {
                workspaceId: request.workspaceId,
                cwd: targetCwd,
                shell: resolvedExecutable,
                command: resolvedExecutable,
                args: resolvedArgs,
                cols: 120,
                rows: 36,
                env: baseEnv,
                extraEnv,
                initialInput: request.input,
                maxReplayBytes,
                tmuxSession: null,
                title: sessionTitle,
              },
              { earlyExitWindowMs: 30 },
            );
          } catch {
            // Graceful fallback to Paseo's built-in terminal so the user is never stranded
            return undefined;
          }

          if (!created.ready || sessionManager.isDisposed) {
            return undefined;
          }

          launchCoordinator.publishLaunch({
            requestId: crypto.randomUUID(),
            workspaceId: request.workspaceId,
            sessionId: created.sessionId,
            title: created.title ?? sessionTitle,
            shell: created.shell,
            cwd: created.cwd,
            backend: created.backend,
            createdAt: created.createdAt,
            source: "paseo-terminal",
          });

          return {
            ...request,
            wrap: [process.execPath, "-e", ""] as const,
          };
        })
      : () => {};

  return async () => {
    // R4-M4 & R5-M5: Initiate session & font disposal synchronously BEFORE awaiting
    // unsubscribeSettings() so both managers immediately block late creates/reads
    // and reap active helper children cleanly.
    try {
      unsubscribeTerminalHook();
    } catch {
      // Ignore hook cleanup failure
    }
    launchCoordinator.dispose();
    const sessionDispose = sessionManager.disposeAll();
    const fontDispose = fontDiscovery.dispose();
    try {
      await unsubscribeSettings();
    } finally {
      await Promise.allSettled([sessionDispose, fontDispose]);
    }
  };
}

export default function contribute(server: PluginServerContext): PluginCleanup {
  return createServerPlugin(server);
}
