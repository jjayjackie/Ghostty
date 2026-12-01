import type { PluginCleanup } from "@getpaseo/plugin";
import type {
  PluginButton,
  PluginButtonMenuEntry,
  PluginButtonRegistration,
  PluginClientContext,
  PluginSubscriptionHandle,
  PluginText,
} from "@getpaseo/plugin/client";
import { ghosttyMessages } from "./client/i18n";
import { GHOSTTY_PLUGIN_ICON } from "./client/icon";
import {
  GhosttySettingsScreen,
  getGhosttyLauncherSettingsSnapshot,
  publishPendingClientLaunch,
  requestToggleMinimalMode,
  requestTogglePaseoTakeover,
  subscribeGhosttyLauncherSettings,
} from "./client/settings-screen";
import { GhosttyTerminalPanel } from "./client/terminal-panel";
import {
  createSessionRpc,
  launchEventsSub,
  listTerminalProfilesRpc,
  type TerminalProfileInfo,
} from "./shared/contracts";

const PANEL_ID = "terminal";
const SETTINGS_ID = "settings";
const HEADER_BUTTON_ID = "ghostty-terminal-launcher";

interface WorkspaceDescriptorLike {
  readonly id?: string;
  readonly archivedAt?: string | null;
}

interface WorkspaceUpdateLike {
  readonly kind?: string;
  readonly id?: string;
  readonly workspace?: WorkspaceDescriptorLike | null;
  readonly workspaceId?: string;
}

export default function contribute(client: PluginClientContext): PluginCleanup {
  let disposed = false;
  let cachedProfiles: readonly TerminalProfileInfo[] = [];
  const initialLauncherSettings = getGhosttyLauncherSettingsSnapshot();
  let useGhosttyForPaseoTerminal =
    initialLauncherSettings.useGhosttyForPaseoTerminal;
  let showHeaderLauncher = initialLauncherSettings.showHeaderLauncher;
  let minimalMode = initialLauncherSettings.minimalMode;

  const headerButtons = new Map<string, PluginButtonRegistration<PluginText>>();

  const removePanel = client.addWorkspacePanel({
    id: PANEL_ID,
    title: ghosttyMessages.message("panel.title"),
    icon: GHOSTTY_PLUGIN_ICON,
    locations: ["workspace"],
    Component: GhosttyTerminalPanel,
  });

  const removeCommand = client.addCommandCenterItem({
    id: "open-ghostty-terminal",
    title: ghosttyMessages.message("panel.openCommand"),
    icon: GHOSTTY_PLUGIN_ICON,
    keywords: ["ghostty", "terminal", "shell", "wasm", "gpu", "profiles"],
    context: "workspace",
    onSelect(ctx) {
      ctx.openPanel(PANEL_ID);
    },
  });

  const removeSettings = client.addSettingsScreen({
    id: SETTINGS_ID,
    title: ghosttyMessages.message("panel.settingsTitle"),
    icon: GHOSTTY_PLUGIN_ICON,
    Component: GhosttySettingsScreen,
  });

  const openWorkspaceGhosttyPanel = (workspaceId: string) => {
    if (disposed || !workspaceId || typeof client.openPanel !== "function") {
      return;
    }
    try {
      client.openPanel(PANEL_ID, { workspaceId });
    } catch {
      // Ignore panel open errors if workspace closed concurrently.
    }
  };

  const launchInGhostty = async (workspaceId: string, profileId?: string) => {
    if (disposed || !workspaceId) {
      return;
    }
    if (typeof client.rpc === "function") {
      try {
        const created = await client.rpc(createSessionRpc, {
          workspaceId,
          cols: 120,
          rows: 36,
          ...(profileId ? { profileId } : {}),
        });
        if (!disposed && created.ready) {
          publishPendingClientLaunch({
            workspaceId,
            sessionId: created.sessionId,
            title: created.title ?? null,
            shell: created.shell,
            cwd: created.cwd,
            backend: created.backend,
            streamOffset: created.streamOffset,
          });
        }
      } catch {
        // Still open the panel even if pre-creation fails so the user can retry.
      }
    }
    openWorkspaceGhosttyPanel(workspaceId);
  };

  const handleHeaderToggleTakeover = async () => {
    if (disposed) {
      return;
    }
    const handled = await requestTogglePaseoTakeover();
    if (!handled) {
      if (typeof client.openSettings === "function") {
        try {
          client.openSettings(SETTINGS_ID);
        } catch {
          // Ignore settings navigation errors on headless mocks.
        }
      }
      return;
    }
    void refreshProfiles();
  };

  const handleHeaderToggleMinimalMode = async () => {
    if (disposed) {
      return;
    }
    const handled = await requestToggleMinimalMode();
    if (!handled && typeof client.openSettings === "function") {
      try {
        client.openSettings(SETTINGS_ID);
      } catch {
        // Ignore settings navigation errors on headless mocks.
      }
    }
  };

  const buildHeaderButton = (workspaceId: string): PluginButton<PluginText> => {
    const items: PluginButtonMenuEntry<PluginText>[] = [
      {
        kind: "item",
        id: "default-shell",
        title: ghosttyMessages.message("header.defaultShell"),
        icon: GHOSTTY_PLUGIN_ICON,
        behavior: {
          kind: "action",
          onPress: () => launchInGhostty(workspaceId),
        },
      },
    ];

    for (const profile of cachedProfiles) {
      items.push({
        kind: "item",
        id: `profile:${profile.id}`,
        title: profile.name,
        icon: "Terminal",
        behavior: {
          kind: "action",
          onPress: () => launchInGhostty(workspaceId, profile.id),
        },
      });
    }

    items.push(
      {
        kind: "separator",
        id: "ghostty-settings-separator",
      },
      {
        kind: "item",
        id: "toggle-minimal-mode",
        title: ghosttyMessages.message("header.toggleMinimalMode"),
        icon: minimalMode ? "Check" : "PanelTop",
        behavior: {
          kind: "action",
          onPress: () => handleHeaderToggleMinimalMode(),
        },
      },
      {
        kind: "item",
        id: "toggle-paseo-takeover",
        title: ghosttyMessages.message(
          useGhosttyForPaseoTerminal
            ? "toolbar.paseoTakeoverOn"
            : "toolbar.paseoTakeoverOff",
        ),
        icon: useGhosttyForPaseoTerminal ? "Check" : "SquareTerminal",
        behavior: {
          kind: "action",
          onPress: () => handleHeaderToggleTakeover(),
        },
      },
      {
        kind: "item",
        id: "open-ghostty-settings",
        title: ghosttyMessages.message("header.openSettings"),
        icon: "Settings",
        behavior: {
          kind: "action",
          onPress: () => {
            if (typeof client.openSettings === "function") {
              client.openSettings(SETTINGS_ID);
            }
          },
        },
      },
    );

    return {
      title: ghosttyMessages.message("header.launchGhostty"),
      icon: GHOSTTY_PLUGIN_ICON,
      visible: showHeaderLauncher,
      behavior: {
        kind: "menu",
        items,
      },
    };
  };

  const removeHeaderButton = (workspaceId: string) => {
    const existing = headerButtons.get(workspaceId);
    if (!existing) {
      return;
    }
    headerButtons.delete(workspaceId);
    try {
      existing.remove();
    } catch {
      // Ignore cleanup errors on already-removed header buttons.
    }
  };

  const ensureHeaderButton = (workspaceId: string) => {
    if (
      disposed ||
      !workspaceId ||
      typeof client.addHeaderButton !== "function"
    ) {
      return;
    }
    const existing = headerButtons.get(workspaceId);
    if (existing) {
      try {
        existing.update(buildHeaderButton(workspaceId));
      } catch {
        // Ignore transient update errors.
      }
      return;
    }
    try {
      const reg = client.addHeaderButton({
        id: HEADER_BUTTON_ID,
        workspaceId,
        button: buildHeaderButton(workspaceId),
      });
      headerButtons.set(workspaceId, reg);
    } catch {
      // Ignore duplicate or unsupported workspace button registrations.
    }
  };

  const updateAllHeaderButtons = () => {
    if (disposed) {
      return;
    }
    for (const [workspaceId, reg] of headerButtons) {
      try {
        reg.update(buildHeaderButton(workspaceId));
      } catch {
        // Ignore transient update errors.
      }
    }
  };

  const refreshProfiles = async () => {
    if (disposed || typeof client.rpc !== "function") {
      return;
    }
    try {
      const result = await client.rpc(listTerminalProfilesRpc, {});
      if (disposed) {
        return;
      }
      cachedProfiles = result.profiles;
      useGhosttyForPaseoTerminal = result.useGhosttyForPaseoTerminal;
      updateAllHeaderButtons();
    } catch {
      // Ignore transient daemon RPC failures during initial connect.
    }
  };

  const unsubscribeLauncherSettings = subscribeGhosttyLauncherSettings(
    (snapshot) => {
      if (disposed) {
        return;
      }
      useGhosttyForPaseoTerminal = snapshot.useGhosttyForPaseoTerminal;
      showHeaderLauncher = snapshot.showHeaderLauncher;
      minimalMode = snapshot.minimalMode;
      updateAllHeaderButtons();
      void refreshProfiles();
    },
  );

  let launchSubHandle: PluginSubscriptionHandle | null = null;
  if (typeof client.subscribe === "function") {
    try {
      launchSubHandle = client.subscribe(launchEventsSub, {}, (event) => {
        if (disposed || !event?.workspaceId) {
          return;
        }
        ensureHeaderButton(event.workspaceId);
        openWorkspaceGhosttyPanel(event.workspaceId);
      });
    } catch {
      launchSubHandle = null;
    }
  }

  let unsubscribeWorkspaces: (() => void) | null = null;
  if (
    typeof client.addHeaderButton === "function" &&
    client.paseo?.workspaces
  ) {
    if (typeof client.paseo.workspaces.list === "function") {
      void client.paseo.workspaces
        .list()
        .then((res) => {
          if (disposed || !Array.isArray(res?.entries)) {
            return;
          }
          for (const entry of res.entries) {
            const ws = entry as unknown as WorkspaceDescriptorLike;
            if (ws?.id && !ws.archivedAt) {
              ensureHeaderButton(ws.id);
            }
          }
        })
        .catch(() => undefined);
    }
    if (typeof client.paseo.workspaces.subscribe === "function") {
      try {
        unsubscribeWorkspaces = client.paseo.workspaces.subscribe((update) => {
          if (disposed) {
            return;
          }
          const payload = update as unknown as WorkspaceUpdateLike | null;
          const ws = payload?.workspace;
          const workspaceId = ws?.id ?? payload?.id ?? payload?.workspaceId;
          if (!workspaceId) {
            return;
          }
          if (payload?.kind === "remove" || ws?.archivedAt) {
            removeHeaderButton(workspaceId);
          } else {
            ensureHeaderButton(workspaceId);
          }
        });
      } catch {
        unsubscribeWorkspaces = null;
      }
    }
    void refreshProfiles();
  }

  return () => {
    disposed = true;
    unsubscribeLauncherSettings();
    if (unsubscribeWorkspaces) {
      try {
        unsubscribeWorkspaces();
      } catch {
        // Ignore unsubscribe errors on teardown.
      }
      unsubscribeWorkspaces = null;
    }
    if (launchSubHandle) {
      try {
        launchSubHandle();
      } catch {
        // Ignore subscription release errors on teardown.
      }
      launchSubHandle = null;
    }
    for (const workspaceId of [...headerButtons.keys()]) {
      removeHeaderButton(workspaceId);
    }
    void removeSettings();
    void removeCommand();
    void removePanel();
  };
}
