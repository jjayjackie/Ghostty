import { settingsRpc, type PluginCleanup } from "@getpaseo/plugin";
import type {
  PluginButton,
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
import { isWebHost, probeWebGpuOrWebGl2Support } from "./client/web";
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
  let profileCommandCleanups: PluginCleanup[] = [];

  const clearProfileCommands = () => {
    const cleanups = profileCommandCleanups;
    profileCommandCleanups = [];
    for (const remove of cleanups) {
      try {
        void remove();
      } catch {
        // Ignore cleanup errors on already-removed command items.
      }
    }
  };

  const syncProfileCommands = () => {
    clearProfileCommands();
    if (disposed || typeof client.addCommandCenterItem !== "function") {
      return;
    }
    const usedIds = new Set<string>([
      "open-ghostty-terminal",
      "toggle-ghostty-minimal-mode",
      "toggle-paseo-terminal-ghostty",
      "open-ghostty-settings",
    ]);
    for (const profile of cachedProfiles) {
      const profileId = profile.id;
      const commandId = sanitizeButtonMenuId(
        "launch-profile",
        profileId,
        usedIds,
      );
      try {
        const remove = client.addCommandCenterItem({
          id: commandId,
          title: `Ghostty: ${profile.name}`,
          icon: "Terminal",
          keywords: ["ghostty", "terminal", "profile", profile.name, profileId],
          context: "workspace",
          onSelect(ctx) {
            const wsId = ctx?.workspace?.id;
            if (wsId) {
              return launchInGhostty(wsId, profileId);
            }
            ctx?.openPanel?.(PANEL_ID);
          },
        });
        profileCommandCleanups.push(remove);
      } catch {
        // Ignore duplicate or unsupported command center registrations.
      }
    }
  };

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
      syncProfileCommands();
      updateAllHeaderButtons();
    } catch {
      // Ignore transient daemon RPC failures during initial connect.
    }
  };

  type StorePersistResult = "saved" | "failed" | "unavailable";
  const MAX_SETTINGS_CONFLICT_RETRIES = 3;

  /**
   * R2-M7: Authoritative revisioned write to Paseo's disk-backed settings store
   * (`settingsRpc(ghosttySettings.id)`), retrying up to 3 times on revision
   * conflict by re-reading fresh `revision` + `values`. Returns `"unavailable"`
   * only when the host does not expose `settingsRpc` (e.g. unit mocks).
   */
  const persistSettingsViaStoreRpc = async (
    patch: PatchLauncherSettingsInput,
  ): Promise<StorePersistResult> => {
    if (
      disposed ||
      typeof client.rpc !== "function" ||
      typeof settingsRpc !== "function"
    ) {
      return "unavailable";
    }
    const storeRpc = settingsRpc(ghosttySettings.id);
    for (
      let attempt = 0;
      attempt < MAX_SETTINGS_CONFLICT_RETRIES;
      attempt += 1
    ) {
      try {
        const current = await client.rpc(storeRpc.read, {});
        if (disposed || current?.status !== "ready") {
          return "failed";
        }
        const existing = GhosttySettingsSchema.safeParse(current.values);
        if (!existing.success) {
          return "failed";
        }
        const next = GhosttySettingsSchema.safeParse({
          ...existing.data,
          ...patch,
        });
        if (!next.success) {
          return "failed";
        }
        const saved = await client.rpc(storeRpc.write, {
          revision: current.revision,
          values: { ...next.data },
        });
        if (disposed) {
          return "failed";
        }
        if (saved?.status === "saved") {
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
          return "saved";
        }
        if (saved?.status === "conflict") {
          continue;
        }
        return "failed";
      } catch {
        return attempt === 0 ? "unavailable" : "failed";
      }
    }
    return "failed";
  };

  const applyLauncherSettingsPatch = async (
    patch: PatchLauncherSettingsInput,
    fallbackToggle: () => Promise<boolean>,
  ): Promise<boolean> => {
    if (disposed) {
      return false;
    }
    if (typeof client.rpc === "function") {
      // R2-M7: Authoritative disk-backed settingsRpc write is primary; only
      // fall back to patchLauncherSettingsRpc when settingsRpc is unavailable.
      const storeOutcome = await persistSettingsViaStoreRpc(patch);
      if (storeOutcome === "saved") {
        return true;
      }
      if (storeOutcome === "failed") {
        return false;
      }
      try {
        const result = await client.rpc(patchLauncherSettingsRpc, patch);
        if (disposed) {
          return false;
        }
        if (result?.ok) {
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
          return true;
        }
      } catch {
        // Fall through to mounted panel/settings toggle below.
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

  /**
   * Bug #229: Uses direct `behavior.kind === "action"` instead of `"menu"` so
   * Paseo 0.18.2 renders a plain Pressable with zero `<MenuRoot>` overlay,
   * eliminating upstream duplicate dropdown menus at `(8, 8)` (paseo#7235/#8167).
   */
  const buildHeaderButton = (workspaceId: string): PluginButton<PluginText> => ({
    title: ghosttyMessages.message("header.launchGhostty"),
    icon: GHOSTTY_PLUGIN_ICON,
    visible: settingsHydrated && showHeaderLauncher,
    behavior: {
      kind: "action",
      onPress: () => {
        openWorkspaceGhosttyPanel(workspaceId);
      },
    },
  });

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

  const knownWorkspaceIds = new Set<string>();
  let launchSubHandle: PluginSubscriptionHandle | null = null;
  let launchSubKey = "";

  const syncLaunchSubscription = () => {
    if (disposed || typeof client.subscribe !== "function") {
      return;
    }
    const desktopWeb = isWebHost();
    const gpuSupported = desktopWeb ? probeWebGpuOrWebGl2Support() : false;
    const canOpenPanel = typeof client.openPanel === "function";
    const workspaceIds = [...knownWorkspaceIds].sort();
    const nextKey = `${desktopWeb ? "web" : "native"}|${gpuSupported ? "1" : "0"}|${canOpenPanel ? "1" : "0"}|${workspaceIds.join(",")}`;
    if (launchSubHandle && nextKey === launchSubKey) {
      return;
    }
    const prevHandle = launchSubHandle;
    launchSubHandle = null;
    if (prevHandle) {
      try {
        prevHandle();
      } catch {
        // Ignore teardown errors when re-subscribing with updated workspaces.
      }
    }
    launchSubKey = nextKey;
    try {
      launchSubHandle = client.subscribe(
        launchEventsSub,
        {
          clientPlatform: desktopWeb ? "web" : "native",
          desktopRenderer: desktopWeb,
          gpuSupported,
          canOpenPanel,
          workspaceIds,
        },
        (event) => {
          if (disposed || !event?.workspaceId) {
            return;
          }
          // Release wakeups only wake already-mounted workspace panels — never
          // re-open a Ghostty tab that the user intentionally closed.
          if (event.reason === "released") {
            return;
          }
          if (!knownWorkspaceIds.has(event.workspaceId)) {
            knownWorkspaceIds.add(event.workspaceId);
            ensureHeaderButton(event.workspaceId);
            syncLaunchSubscription();
          } else {
            ensureHeaderButton(event.workspaceId);
          }
          openWorkspaceGhosttyPanel(event.workspaceId);
        },
      );
    } catch {
      launchSubHandle = null;
      launchSubKey = "";
    }
  };

  syncLaunchSubscription();

  let unsubscribeWorkspaces: (() => void) | null = null;
  if (client.paseo?.workspaces) {
    if (typeof client.paseo.workspaces.list === "function") {
      void client.paseo.workspaces
        .list()
        .then((res) => {
          if (disposed || !Array.isArray(res?.entries)) {
            return;
          }
          let changed = false;
          for (const entry of res.entries) {
            const ws = entry as unknown as WorkspaceDescriptorLike;
            if (ws?.id && !ws.archivedAt) {
              if (!knownWorkspaceIds.has(ws.id)) {
                knownWorkspaceIds.add(ws.id);
                changed = true;
              }
              ensureHeaderButton(ws.id);
            }
          }
          if (changed) {
            syncLaunchSubscription();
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
            const removed = knownWorkspaceIds.delete(workspaceId);
            removeHeaderButton(workspaceId);
            if (removed) {
              syncLaunchSubscription();
            }
          } else {
            const added = !knownWorkspaceIds.has(workspaceId);
            if (added) {
              knownWorkspaceIds.add(workspaceId);
            }
            ensureHeaderButton(workspaceId);
            if (added) {
              syncLaunchSubscription();
            }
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
    clearProfileCommands();
    void removeSettings();
    void removeOpenSettingsCommand();
    void removeTakeoverCommand();
    void removeMinimalModeCommand();
    void removeOpenCommand();
    void removePanel();
  };
}
