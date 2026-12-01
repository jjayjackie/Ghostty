import { settingsRpc, type PluginCleanup } from "@getpaseo/plugin";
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
  publishGhosttyLauncherSettings,
  publishPendingClientLaunch,
  requestToggleMinimalMode,
  requestTogglePaseoTakeover,
  subscribeGhosttyLauncherSettings,
} from "./client/settings-screen";
import { GhosttyTerminalPanel } from "./client/terminal-panel";
import { isWebHost } from "./client/web";
import {
  GhosttySettingsSchema,
  createSessionRpc,
  ghosttySettings,
  launchEventsSub,
  listTerminalProfilesRpc,
  patchLauncherSettingsRpc,
  type PatchLauncherSettingsInput,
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

function normalizeIdFragment(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * H3: Produces a Paseo `0.18.2` `validateButton`-compliant menu item ID
 * strictly matching `/^[a-z][a-z0-9-]*$/` with deterministic collision-free
 * uniqueness across all menu items and separators.
 */
export function sanitizeButtonMenuId(
  prefix: string,
  rawId: string,
  usedIds: Set<string>,
): string {
  let cleanPrefix = normalizeIdFragment(prefix);
  if (!cleanPrefix || !/^[a-z]/.test(cleanPrefix)) {
    cleanPrefix = cleanPrefix ? `item-${cleanPrefix}` : "item";
  }
  const cleanRaw = normalizeIdFragment(rawId);
  const base = cleanRaw ? `${cleanPrefix}-${cleanRaw}` : cleanPrefix;

  let candidate = base;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

export default function contribute(client: PluginClientContext): PluginCleanup {
  let disposed = false;
  let cachedProfiles: readonly TerminalProfileInfo[] = [];
  const initialLauncherSettings = getGhosttyLauncherSettingsSnapshot();
  let useGhosttyForPaseoTerminal =
    initialLauncherSettings.useGhosttyForPaseoTerminal;
  let showHeaderLauncher = initialLauncherSettings.showHeaderLauncher;
  let minimalMode = initialLauncherSettings.minimalMode;
  // M6: Hold header buttons hidden until daemon launcher settings hydrate on
  // cold start so `showHeaderLauncher: false` never flashes visible.
  let settingsHydrated = typeof client.rpc !== "function";

  const headerButtons = new Map<string, PluginButtonRegistration<PluginText>>();

  const openSettingsSafe = () => {
    if (disposed || typeof client.openSettings !== "function") {
      return;
    }
    try {
      client.openSettings(SETTINGS_ID);
    } catch {
      // Ignore settings navigation errors on headless mocks.
    }
  };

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
      showHeaderLauncher = result.showHeaderLauncher ?? true;
      minimalMode = result.minimalMode ?? true;
      settingsHydrated = true;
      publishGhosttyLauncherSettings({
        useGhosttyForPaseoTerminal,
        showHeaderLauncher,
        minimalMode,
      });
      updateAllHeaderButtons();
    } catch {
      // Ignore transient daemon RPC failures during initial connect.
    }
  };

  const persistSettingsViaStoreRpc = async (
    patch: PatchLauncherSettingsInput,
  ): Promise<boolean> => {
    if (
      disposed ||
      typeof client.rpc !== "function" ||
      typeof settingsRpc !== "function"
    ) {
      return false;
    }
    try {
      const storeRpc = settingsRpc(ghosttySettings.id);
      const current = await client.rpc(storeRpc.read, {});
      if (disposed || current?.status !== "ready") {
        return false;
      }
      const existing = GhosttySettingsSchema.safeParse(current.values);
      if (!existing.success) {
        return false;
      }
      const next = GhosttySettingsSchema.safeParse({
        ...existing.data,
        ...patch,
      });
      if (!next.success) {
        return false;
      }
      const saved = await client.rpc(storeRpc.write, {
        revision: current.revision,
        values: { ...next.data },
      });
      if (!disposed && saved?.status === "saved") {
        useGhosttyForPaseoTerminal = next.data.useGhosttyForPaseoTerminal;
        showHeaderLauncher = next.data.showHeaderLauncher;
        minimalMode = next.data.minimalMode;
        settingsHydrated = true;
        publishGhosttyLauncherSettings({
          useGhosttyForPaseoTerminal,
          showHeaderLauncher,
          minimalMode,
        });
        updateAllHeaderButtons();
        return true;
      }
    } catch {
      // Headless mocks may not register Paseo's internal settings RPCs.
    }
    return false;
  };

  const applyLauncherSettingsPatch = async (
    patch: PatchLauncherSettingsInput,
    fallbackToggle: () => Promise<boolean>,
  ): Promise<boolean> => {
    if (disposed) {
      return false;
    }
    let patchedDaemon = false;
    if (typeof client.rpc === "function") {
      try {
        const result = await client.rpc(patchLauncherSettingsRpc, patch);
        if (disposed) {
          return false;
        }
        if (result?.ok) {
          patchedDaemon = true;
          useGhosttyForPaseoTerminal = result.useGhosttyForPaseoTerminal;
          showHeaderLauncher = result.showHeaderLauncher;
          minimalMode = result.minimalMode;
          settingsHydrated = true;
          publishGhosttyLauncherSettings({
            useGhosttyForPaseoTerminal,
            showHeaderLauncher,
            minimalMode,
          });
          updateAllHeaderButtons();
        }
      } catch {
        // Fall through to Paseo settings store RPC / mounted toggle fallback.
      }
      const persistedToStore = await persistSettingsViaStoreRpc(patch);
      if (patchedDaemon || persistedToStore) {
        return true;
      }
    }
    const handled = await fallbackToggle();
    if (!handled) {
      openSettingsSafe();
      return false;
    }
    void refreshProfiles();
    return true;
  };

  const handleToggleTakeover = async (): Promise<boolean> => {
    return applyLauncherSettingsPatch(
      { useGhosttyForPaseoTerminal: !useGhosttyForPaseoTerminal },
      requestTogglePaseoTakeover,
    );
  };

  const handleToggleMinimalMode = async (): Promise<boolean> => {
    return applyLauncherSettingsPatch(
      { minimalMode: !minimalMode },
      requestToggleMinimalMode,
    );
  };

  const buildHeaderButton = (workspaceId: string): PluginButton<PluginText> => {
    const usedIds = new Set<string>();
    const items: PluginButtonMenuEntry<PluginText>[] = [
      {
        kind: "item",
        id: sanitizeButtonMenuId("default", "shell", usedIds),
        title: ghosttyMessages.message("header.defaultShell"),
        icon: GHOSTTY_PLUGIN_ICON,
        behavior: {
          kind: "action",
          onPress: () => launchInGhostty(workspaceId),
        },
      },
    ];

    for (const profile of cachedProfiles) {
      const profileId = profile.id;
      items.push({
        kind: "item",
        id: sanitizeButtonMenuId("profile", profileId, usedIds),
        title: profile.name,
        icon: "Terminal",
        behavior: {
          kind: "action",
          onPress: () => launchInGhostty(workspaceId, profileId),
        },
      });
    }

    items.push(
      {
        kind: "separator",
        id: sanitizeButtonMenuId("ghostty", "settings-separator", usedIds),
      },
      {
        kind: "item",
        id: sanitizeButtonMenuId("toggle", "minimal-mode", usedIds),
        title: ghosttyMessages.message("header.toggleMinimalMode"),
        icon: minimalMode ? "Check" : "PanelTop",
        behavior: {
          kind: "action",
          onPress: async () => {
            await handleToggleMinimalMode();
          },
        },
      },
      {
        kind: "item",
        id: sanitizeButtonMenuId("toggle", "paseo-takeover", usedIds),
        title: ghosttyMessages.message(
          useGhosttyForPaseoTerminal
            ? "toolbar.paseoTakeoverOn"
            : "toolbar.paseoTakeoverOff",
        ),
        icon: useGhosttyForPaseoTerminal ? "Check" : "SquareTerminal",
        behavior: {
          kind: "action",
          onPress: async () => {
            await handleToggleTakeover();
          },
        },
      },
      {
        kind: "item",
        id: sanitizeButtonMenuId("open", "ghostty-settings", usedIds),
        title: ghosttyMessages.message("header.openSettings"),
        icon: "Settings",
        behavior: {
          kind: "action",
          onPress: () => {
            openSettingsSafe();
          },
        },
      },
    );

    return {
      title: ghosttyMessages.message("header.launchGhostty"),
      icon: GHOSTTY_PLUGIN_ICON,
      visible: settingsHydrated && showHeaderLauncher,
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

  const removePanel = client.addWorkspacePanel({
    id: PANEL_ID,
    title: ghosttyMessages.message("panel.title"),
    icon: GHOSTTY_PLUGIN_ICON,
    locations: ["workspace"],
    Component: GhosttyTerminalPanel,
  });

  const removeOpenCommand = client.addCommandCenterItem({
    id: "open-ghostty-terminal",
    title: ghosttyMessages.message("panel.openCommand"),
    icon: GHOSTTY_PLUGIN_ICON,
    keywords: ["ghostty", "terminal", "shell", "wasm", "gpu", "profiles"],
    context: "workspace",
    onSelect(ctx) {
      ctx.openPanel(PANEL_ID);
    },
  });

  const removeMinimalModeCommand = client.addCommandCenterItem({
    id: "toggle-ghostty-minimal-mode",
    title: ghosttyMessages.message("command.toggleMinimalMode"),
    icon: "PanelTop",
    keywords: ["ghostty", "minimal", "toolbar", "toggle", "hide"],
    context: "workspace",
    async onSelect() {
      await handleToggleMinimalMode();
    },
  });

  const removeTakeoverCommand = client.addCommandCenterItem({
    id: "toggle-paseo-terminal-ghostty",
    title: ghosttyMessages.message("command.togglePaseoTakeover"),
    icon: "SquareTerminal",
    keywords: ["ghostty", "paseo", "terminal", "takeover", "redirect"],
    context: "workspace",
    async onSelect() {
      await handleToggleTakeover();
    },
  });

  const removeOpenSettingsCommand = client.addCommandCenterItem({
    id: "open-ghostty-settings",
    title: ghosttyMessages.message("command.openSettings"),
    icon: "Settings",
    keywords: ["ghostty", "terminal", "settings", "preferences", "theme"],
    context: "workspace",
    onSelect(ctx) {
      ctx.openSettings(SETTINGS_ID);
    },
  });

  const removeSettings = client.addSettingsScreen({
    id: SETTINGS_ID,
    title: ghosttyMessages.message("panel.settingsTitle"),
    icon: GHOSTTY_PLUGIN_ICON,
    Component: GhosttySettingsScreen,
  });

  const unsubscribeLauncherSettings = subscribeGhosttyLauncherSettings(
    (snapshot) => {
      if (disposed) {
        return;
      }
      useGhosttyForPaseoTerminal = snapshot.useGhosttyForPaseoTerminal;
      showHeaderLauncher = snapshot.showHeaderLauncher;
      minimalMode = snapshot.minimalMode;
      settingsHydrated = true;
      updateAllHeaderButtons();
    },
  );

  let launchSubHandle: PluginSubscriptionHandle | null = null;
  if (typeof client.subscribe === "function") {
    const desktopWeb = isWebHost();
    try {
      launchSubHandle = client.subscribe(
        launchEventsSub,
        {
          clientPlatform: desktopWeb ? "web" : "native",
          desktopRenderer: desktopWeb,
        },
        (event) => {
          if (disposed || !event?.workspaceId) {
            return;
          }
          ensureHeaderButton(event.workspaceId);
          openWorkspaceGhosttyPanel(event.workspaceId);
        },
      );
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
  }

  // Hydrate daemon profiles & launcher settings immediately on cold start
  // (even when addHeaderButton isn't present, so Command Center toggles know
  // current server state immediately!).
  if (typeof client.rpc === "function") {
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
    void removeOpenSettingsCommand();
    void removeTakeoverCommand();
    void removeMinimalModeCommand();
    void removeOpenCommand();
    void removePanel();
  };
}
