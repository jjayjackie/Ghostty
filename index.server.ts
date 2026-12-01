import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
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
} from "./shared/contracts";
import { FontDiscoveryService } from "./server/font-discovery";
import {
  buildAutoTmuxLaunchArgs,
  buildPtyEnv,
  buildTmuxControlEnv,
  hasTmuxSession,
  listTmuxSessions,
  resolveAutoTmuxSession,
  resolveShell,
  resolveTmuxBinary,
  sanitizeTmuxAttachTarget,
} from "./server/pty-adapter";
import { SessionManager, scrollbackMbToReplayBytes } from "./server/session-manager";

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

export default function contribute(server: PluginServerContext): PluginCleanup {
  const settingsStore = server.registerSettings(ghosttySettings);
  const sessionManager = new SessionManager();
  const fontDiscovery = new FontDiscoveryService();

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
    const requestedAttachTarget = input.tmuxAttachTarget;

    let shell: string;
    let args: string[];
    let env: Record<string, string>;
    let tmuxSession: string | null = null;
    let earlyExitWindowMs = 30;

    if (requestedAttachTarget !== undefined) {
      const sanitizedTarget = sanitizeTmuxAttachTarget(requestedAttachTarget);
      if (!sanitizedTarget) {
        throw new Error(
          "Invalid tmux attach target: expected a tmux session ID ($0) or safe session name",
        );
      }
      const tmuxBinary = resolveTmuxBinary();
      if (!tmuxBinary) {
        throw new Error("tmux is not installed or could not be found on PATH");
      }
      const exists = await hasTmuxSession(sanitizedTarget, cwd, { tmuxBinary });
      assertNotDisposed();
      if (!exists) {
        throw new Error(
          `Failed to attach tmux session ${sanitizedTarget}: session not found`,
        );
      }
      shell = tmuxBinary;
      args = ["attach-session", "-t", sanitizedTarget];
      env = buildTmuxControlEnv();
      tmuxSession = sanitizedTarget;
      earlyExitWindowMs = 120;
    } else if (settings.tmuxAutoAttach) {
      const tmuxBinary = resolveTmuxBinary();
      if (tmuxBinary) {
        const listed = await listTmuxSessions(cwd, { tmuxBinary });
        assertNotDisposed();
        const autoAction = await resolveAutoTmuxSession(
          settings.tmuxSessionPrefix,
          input.workspaceId,
          cwd,
          listed.sessions,
          { tmuxBinary },
        );
        assertNotDisposed();
        shell = tmuxBinary;
        args = buildAutoTmuxLaunchArgs(autoAction, input.workspaceId);
        env = buildTmuxControlEnv();
        tmuxSession = autoAction.sessionName;
        earlyExitWindowMs = 120;
      } else {
        shell = resolveShell(settings.defaultShell);
        args = getInteractiveShellArgs(shell);
        env = buildPtyEnv();
      }
    } else {
      shell = resolveShell(settings.defaultShell);
      args = getInteractiveShellArgs(shell);
      env = buildPtyEnv();
    }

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
        tmuxSession,
        replaceSessionId: input.replaceSessionId,
      },
      { earlyExitWindowMs },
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
    return sessionManager.write(input.sessionId, input.data);
  });

  server.handle(resizeSessionRpc, (input) => {
    return {
      ok: sessionManager.resize(input.sessionId, input.cols, input.rows),
    };
  });

  // Idempotent close (R3-L1): converges cleanly when retrying after a lost ack.
  server.handle(closeSessionRpc, (input) => {
    const closed = sessionManager.close(input.sessionId);
    const alreadyAbsent = !sessionManager.getSession(input.sessionId).exists;
    return {
      ok: closed || alreadyAbsent,
    };
  });

  // Synchronously throws on missing session or ERR_OFFSET_GAP (refusing subscription);
  // otherwise returns a pending Promise that resolves on signal abort and rejects with
  // ERR_BACKPRESSURE_OVERFLOW on isolated subscriber queue overflow.
  server.handle(sessionOutputSub, (input, { push, signal }) => {
    return sessionManager.subscribeOutput(input.sessionId, {
      fromOffset: input.fromOffset,
      mode: input.mode,
      push,
      signal,
    });
  });

  // Returning synchronously (void) keeps the status stream open until `signal` aborts.
  server.handle(sessionStatusSub, (input, { push, signal }) => {
    sessionManager.subscribeStatus(input.sessionId, {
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
    return listTmuxSessions(cwd);
  });

  return async () => {
    // R4-M4 & R5-M5: Initiate session & font disposal synchronously BEFORE awaiting
    // unsubscribeSettings() so both managers immediately block late creates/reads
    // and reap active helper children cleanly.
    const sessionDispose = sessionManager.disposeAll();
    const fontDispose = fontDiscovery.dispose();
    try {
      await unsubscribeSettings();
    } finally {
      await Promise.allSettled([sessionDispose, fontDispose]);
    }
  };
}
