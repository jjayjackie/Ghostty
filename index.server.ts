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
  buildAutoTmuxSessionName,
  buildPtyEnv,
  listTmuxSessions,
  resolveShell,
  resolveTmuxBinary,
  sanitizeTmuxSessionName,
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

  const unsubscribeSettings = settingsStore.subscribe((state) => {
    if (state.status === "ready") {
      currentSettings = state.values;
    }
  });

  async function readCurrentSettings(): Promise<GhosttySettings> {
    try {
      const state = await settingsStore.read();
      if (state.status === "ready") {
        currentSettings = state.values;
      }
    } catch {
      // Keep last known ready settings or defaults
    }
    return currentSettings;
  }

  server.handle(createSessionRpc, async (input, { paseo }) => {
    const [cwd, settings] = await Promise.all([
      resolveWorkspaceCwd(paseo, input.workspaceId),
      readCurrentSettings(),
    ]);

    const maxReplayBytes = scrollbackMbToReplayBytes(settings.scrollbackMb);
    const requestedTmux = input.tmuxSession?.trim();

    let shell: string;
    let args: string[];
    let env: Record<string, string>;
    let tmuxSession: string | null = null;

    if (requestedTmux && requestedTmux.length > 0) {
      const sanitized = sanitizeTmuxSessionName(requestedTmux);
      if (!sanitized) {
        throw new Error(
          "Invalid tmux session name: only letters, numbers, '.', '_', and '-' are allowed",
        );
      }
      const tmuxBinary = resolveTmuxBinary();
      if (!tmuxBinary) {
        throw new Error("tmux is not installed or could not be found on PATH");
      }
      shell = tmuxBinary;
      args = ["new-session", "-A", "-s", sanitized];
      env = buildPtyEnv({ stripTmux: true });
      tmuxSession = sanitized;
    } else if (settings.tmuxAutoAttach) {
      const tmuxBinary = resolveTmuxBinary();
      if (tmuxBinary) {
        const autoSession = buildAutoTmuxSessionName(
          settings.tmuxSessionPrefix,
          input.workspaceId,
        );
        shell = tmuxBinary;
        args = ["new-session", "-A", "-s", autoSession];
        env = buildPtyEnv({ stripTmux: true });
        tmuxSession = autoSession;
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

    return sessionManager.createSession({
      workspaceId: input.workspaceId,
      cwd,
      shell,
      args,
      cols: input.cols,
      rows: input.rows,
      env,
      maxReplayBytes,
      tmuxSession,
    });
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
    return {
      ok: sessionManager.write(input.sessionId, input.data),
    };
  });

  server.handle(resizeSessionRpc, (input) => {
    return {
      ok: sessionManager.resize(input.sessionId, input.cols, input.rows),
    };
  });

  server.handle(closeSessionRpc, (input) => {
    return {
      ok: sessionManager.close(input.sessionId),
    };
  });

  // Returning synchronously (not a Promise) keeps Paseo subscriptions open until `signal` aborts.
  server.handle(sessionOutputSub, (input, { push, signal }) => {
    sessionManager.subscribeOutput(input.sessionId, {
      replay: input.replay,
      push,
      signal,
    });
  });

  server.handle(sessionStatusSub, (input, { push, signal }) => {
    sessionManager.subscribeStatus(input.sessionId, {
      push,
      signal,
    });
  });

  server.handle(listFontsRpc, async (input) => {
    const settings = await readCurrentSettings();
    const fonts = await fontDiscovery.listFonts({
      preferredFamily: input.preferredFamily ?? settings.fontFamily,
      customFontPath: input.customFontPath ?? settings.customFontPath,
    });
    return { fonts };
  });

  server.handle(readFontFileRpc, async (input) => {
    return fontDiscovery.readFontById(input.id);
  });

  server.handle(listTmuxSessionsRpc, async (input, { paseo }) => {
    const cwd = await resolveWorkspaceCwd(paseo, input.workspaceId);
    return listTmuxSessions(cwd);
  });

  return async () => {
    try {
      await unsubscribeSettings();
    } finally {
      sessionManager.disposeAll();
    }
  };
}
