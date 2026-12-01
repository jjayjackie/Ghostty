import { settingsRpc, type PluginCleanup } from "@getpaseo/plugin";
import type {
  PluginButton,
  PluginButtonRegistration,
  PluginClientContext,
  PluginSubscriptionHandle,
  PluginText,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { ghosttyMessages } from "./client/i18n";
import { GHOSTTY_PLUGIN_ICON } from "./client/icon";
import {
  findAvailablePanelForWorkspace,
  isPanelIdMountedAnywhere,
  setLaunchTargetPanel,
  wakeMountedPanelForLaunch,
  type AvailablePanelResult,
} from "./client/panel-registry";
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
import {
  isWebHost,
  loadPersistedOverflowPanels,
  probeWebGpuOrWebGl2Support,
  savePersistedOverflowPanels,
} from "./client/web";
import {
  GhosttySettingsSchema,
  createSessionRpc,
  ghosttySettings,
  launchEventsSub,
  listTerminalProfilesRpc,
  patchLauncherSettingsRpc,
  type PatchLauncherSettingsInput,
  type PtyBackend,
  type TerminalProfileInfo,
} from "./shared/contracts";

export { registerMountedPanel } from "./client/panel-registry";

const PANEL_ID = "terminal";
const SETTINGS_ID = "settings";
const HEADER_BUTTON_ID = "ghostty-terminal-launcher";
const MAX_OVERFLOW_PANELS = 8;
const OVERFLOW_PANEL_IDS: readonly string[] = Array.from(
  { length: MAX_OVERFLOW_PANELS },
  (_, index) => `terminal-${index + 2}`,
);
const DEFAULT_PERSISTED_PANEL_TITLE = "Ghostty Terminal";
const MAX_OVERFLOW_TITLE_LEN = 64;
const RECENT_OVERFLOW_ALLOCATION_GUARD_MS = 5_000;

interface RegisteredOverflowPanel {
  readonly id: string;
  readonly title: string;
  readonly workspaceId: string;
  readonly remove: PluginCleanup;
  readonly allocatedAt: number;
}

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
  const overflowPanels = new Map<string, RegisteredOverflowPanel>();
  const boundPanelComponents = new Map<
    string,
    (props: PluginWorkspacePanelProps) => ReturnType<typeof GhosttyTerminalPanel>
  >();
  let profileCommandCleanups: PluginCleanup[] = [];

  let launchInGhosttyRef: (
    workspaceId: string,
    profileId?: string,
  ) => Promise<void> = async () => undefined;

  const getBoundPanelComponent = (panelId: string) => {
    let Component = boundPanelComponents.get(panelId);
    if (!Component) {
      const BoundGhosttyTerminalPanel = (props: PluginWorkspacePanelProps) => (
        <GhosttyTerminalPanel
          {...props}
          panelId={panelId}
          onOpenNewTab={(wsId, profileId) =>
            launchInGhosttyRef(wsId, profileId)
          }
        />
      );
      BoundGhosttyTerminalPanel.displayName = `GhosttyTerminalPanel(${panelId})`;
      Component = BoundGhosttyTerminalPanel;
      boundPanelComponents.set(panelId, Component);
    }
    return Component;
  };

  const persistCurrentOverflowPanels = () => {
    savePersistedOverflowPanels(
      [...overflowPanels.values()].map((entry) => ({
        id: entry.id,
        title: entry.title,
        workspaceId: entry.workspaceId,
      })),
    );
  };

  const unregisterOverflowPanel = (
    slotId: string,
    persist: boolean = true,
  ) => {
    const existing = overflowPanels.get(slotId);
    if (!existing) {
      return;
    }
    overflowPanels.delete(slotId);
    try {
      void existing.remove();
    } catch {
      // Ignore cleanup errors on already-removed overflow panels.
    }
    if (persist) {
      persistCurrentOverflowPanels();
    }
  };

  const registerOverflowPanel = (
    slotId: string,
    workspaceId: string,
    title?: string | null,
    persist: boolean = true,
  ): boolean => {
    if (disposed || typeof client.addWorkspacePanel !== "function") {
      return false;
    }
    const trimmed =
      typeof title === "string"
        ? title.trim().slice(0, MAX_OVERFLOW_TITLE_LEN)
        : "";
    const isDefaultTitle =
      trimmed.length === 0 || trimmed === DEFAULT_PERSISTED_PANEL_TITLE;
    const panelTitle: PluginText = isDefaultTitle
      ? ghosttyMessages.message("panel.title")
      : trimmed;
    const persistedTitle = isDefaultTitle
      ? DEFAULT_PERSISTED_PANEL_TITLE
      : trimmed;

    try {
      const remove = client.addWorkspacePanel({
        id: slotId,
        title: panelTitle,
        icon: GHOSTTY_PLUGIN_ICON,
        locations: ["workspace"],
        Component: getBoundPanelComponent(slotId),
      });
      overflowPanels.set(slotId, {
        id: slotId,
        title: persistedTitle,
        workspaceId,
        remove,
        allocatedAt: Date.now(),
      });
      if (persist) {
        persistCurrentOverflowPanels();
      }
      return true;
    } catch {
      return false;
    }
  };

  /**
   * Resolves the Paseo top-level panel ID for a new Ghostty terminal tab or launch:
   * 1. Reuses an idle/ended mounted panel OR primary `"terminal"` when unmounted.
   * 2. Otherwise allocates the first unregistered overflow slot (`terminal-2`..`terminal-9`)
   *    so Paseo's `openPanel` (`intent: "reveal"`) opens a brand-new top-level tab.
   * 3. Only once all 8 overflow slots are registered, reuses the oldest unmounted slot.
   */
  const resolveTargetPanelForNewLaunch = (
    workspaceId: string,
    title?: string | null,
  ): AvailablePanelResult => {
    const available = findAvailablePanelForWorkspace(workspaceId);
    if (available) {
      return available;
    }

    for (const slotId of OVERFLOW_PANEL_IDS) {
      if (!overflowPanels.has(slotId) && !isPanelIdMountedAnywhere(slotId)) {
        if (registerOverflowPanel(slotId, workspaceId, title, true)) {
          return { panelId: slotId, alreadyMountedIdle: false };
        }
        return { panelId: PANEL_ID, alreadyMountedIdle: false };
      }
    }

    const now = Date.now();
    let candidate: RegisteredOverflowPanel | null = null;
    for (const entry of overflowPanels.values()) {
      if (isPanelIdMountedAnywhere(entry.id)) {
        continue;
      }
      if (now - entry.allocatedAt < RECENT_OVERFLOW_ALLOCATION_GUARD_MS) {
        continue;
      }
      if (
        candidate === null ||
        (entry.workspaceId === workspaceId &&
          candidate.workspaceId !== workspaceId) ||
        (entry.workspaceId === candidate.workspaceId &&
          entry.allocatedAt < candidate.allocatedAt)
      ) {
        candidate = entry;
      }
    }
    if (candidate) {
      unregisterOverflowPanel(candidate.id, false);
      if (registerOverflowPanel(candidate.id, workspaceId, title, true)) {
        return { panelId: candidate.id, alreadyMountedIdle: false };
      }
    }

    return { panelId: PANEL_ID, alreadyMountedIdle: false };
  };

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

  const openWorkspaceGhosttyPanel = (
    workspaceId: string,
    panelId: string = PANEL_ID,
  ) => {
    if (disposed || !workspaceId || typeof client.openPanel !== "function") {
      return;
    }
    try {
      client.openPanel(panelId, { workspaceId });
    } catch {
      // Ignore panel open errors if workspace closed concurrently.
    }
  };

  const openNewGhosttyTab = (
    workspaceId: string,
    title?: string | null,
  ) => {
    if (disposed || !workspaceId) {
      return;
    }
    const resolved = resolveTargetPanelForNewLaunch(workspaceId, title);
    openWorkspaceGhosttyPanel(workspaceId, resolved.panelId);
  };

  const launchInGhostty = async (workspaceId: string, profileId?: string) => {
    if (disposed || !workspaceId) {
      return;
    }
    const matchedProfile = profileId
      ? cachedProfiles.find((p) => p.id === profileId)
      : undefined;
    let resolvedTitle: string | null = matchedProfile?.name ?? null;
    let createdLaunch: {
      readonly sessionId: string;
      readonly title: string | null;
      readonly shell: string;
      readonly cwd: string;
      readonly backend: PtyBackend;
      readonly streamOffset: number;
    } | null = null;

    if (typeof client.rpc === "function") {
      try {
        const created = await client.rpc(createSessionRpc, {
          workspaceId,
          cols: 120,
          rows: 36,
          ...(profileId ? { profileId } : {}),
        });
        if (!disposed && created.ready) {
          resolvedTitle = created.title ?? resolvedTitle;
          createdLaunch = {
            sessionId: created.sessionId,
            title: resolvedTitle,
            shell: created.shell,
            cwd: created.cwd,
            backend: created.backend,
            streamOffset: created.streamOffset,
          };
        }
      } catch {
        // Still open the panel even if pre-creation fails so the user can retry.
      }
    }
    if (disposed) {
      return;
    }
    const resolved = resolveTargetPanelForNewLaunch(workspaceId, resolvedTitle);
    if (createdLaunch) {
      publishPendingClientLaunch({
        workspaceId,
        sessionId: createdLaunch.sessionId,
        title: createdLaunch.title,
        shell: createdLaunch.shell,
        cwd: createdLaunch.cwd,
        backend: createdLaunch.backend,
        streamOffset: createdLaunch.streamOffset,
        targetPanelId: resolved.panelId,
      });
    }
    if (resolved.alreadyMountedIdle) {
      if (resolved.wakeForLaunch) {
        resolved.wakeForLaunch();
      } else {
        wakeMountedPanelForLaunch(workspaceId, resolved.panelId);
      }
    }
    openWorkspaceGhosttyPanel(workspaceId, resolved.panelId);
  };
  launchInGhosttyRef = launchInGhostty;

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
        openNewGhosttyTab(workspaceId);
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
    Component: getBoundPanelComponent(PANEL_ID),
  });

  // Synchronously restore persisted overflow panel registrations so Cmd+R /
  // restart never renders "Plugin unavailable" for open overflow Ghostty tabs.
  for (const persisted of loadPersistedOverflowPanels()) {
    if (overflowPanels.size >= MAX_OVERFLOW_PANELS) {
      break;
    }
    registerOverflowPanel(
      persisted.id,
      persisted.workspaceId,
      persisted.title,
      false,
    );
  }

  const removeOpenCommand = client.addCommandCenterItem({
    id: "open-ghostty-terminal",
    title: ghosttyMessages.message("panel.openCommand"),
    icon: GHOSTTY_PLUGIN_ICON,
    keywords: ["ghostty", "terminal", "shell", "wasm", "gpu", "profiles"],
    context: "workspace",
    onSelect(ctx) {
      const wsId = ctx?.workspace?.id;
      if (wsId && typeof client.openPanel === "function") {
        openNewGhosttyTab(wsId);
        return;
      }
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
          const resolved = resolveTargetPanelForNewLaunch(
            event.workspaceId,
            event.title,
          );
          setLaunchTargetPanel(event.requestId, resolved.panelId);
          if (resolved.alreadyMountedIdle) {
            if (resolved.wakeForLaunch) {
              resolved.wakeForLaunch(event.requestId);
            } else {
              wakeMountedPanelForLaunch(
                event.workspaceId,
                resolved.panelId,
                event.requestId,
              );
            }
          }
          openWorkspaceGhosttyPanel(event.workspaceId, resolved.panelId);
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
            let overflowChanged = false;
            for (const [slotId, entry] of [...overflowPanels.entries()]) {
              if (entry.workspaceId === workspaceId) {
                unregisterOverflowPanel(slotId, false);
                overflowChanged = true;
              }
            }
            if (overflowChanged) {
              persistCurrentOverflowPanels();
            }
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
    for (const slotId of [...overflowPanels.keys()]) {
      unregisterOverflowPanel(slotId, false);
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
