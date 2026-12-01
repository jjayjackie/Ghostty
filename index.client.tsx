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
  clearEvictedPanelSession,
  clearLaunchTargetPanel,
  clearWorkspacePanelState,
  findAvailablePanelForWorkspace,
  getLaunchTargetPanel,
  isPanelIdMountedInWorkspace,
  isPanelIdOccupiedInWorkspace,
  listEvictedPanelSessionsForWorkspace,
  markRevealOpen,
  releasePanelSlotReservation,
  reservePanelSlot,
  setLaunchTargetPanel,
  wakeMountedPanelForLaunch,
  wakeMountedPanelForNewShell,
  type AvailablePanelResult,
} from "./client/panel-registry";
import {
  GhosttySettingsScreen,
  ackPendingClientLaunch,
  claimPendingClientLaunch,
  getGhosttyLauncherSettingsSnapshot,
  publishGhosttyLauncherSettings,
  publishPendingClientLaunch,
  publishPendingLaunchError,
  requestToggleMinimalMode,
  requestTogglePaseoTakeover,
  subscribeGhosttyLauncherSettings,
} from "./client/settings-screen";
import { GhosttyTerminalPanel } from "./client/terminal-panel";
import {
  isWebHost,
  loadPersistedOverflowPanels,
  probeWebGpuAdapterAsync,
  probeWebGpuOrWebGl2Support,
  savePersistedOverflowPanels,
  subscribeGpuSupportChange,
  subscribeOverflowPanelsStorage,
} from "./client/web";
import {
  GhosttySettingsSchema,
  closeSessionRpc,
  createSessionRpc,
  getSessionRpc,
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
const MAX_TOTAL_TABS_PER_WORKSPACE = 1 + MAX_OVERFLOW_PANELS;
const MAX_LAUNCH_SUB_WORKSPACES = 128;
const OVERFLOW_PANEL_IDS: readonly string[] = Array.from(
  { length: MAX_OVERFLOW_PANELS },
  (_, index) => `terminal-${index + 2}`,
);

interface RegisteredOverflowPanel {
  readonly id: string;
  readonly slotNumber: number;
  readonly title: string;
  readonly workspaceId: string;
  readonly remove: PluginCleanup;
}

interface ResolvedTargetSlot extends AvailablePanelResult {
  readonly reservationId: string;
}

function parseOverflowSlotNumber(slotId: string): number | null {
  if (!/^terminal-[2-9]\d*$/.test(slotId)) {
    return null;
  }
  const num = Number.parseInt(slotId.slice("terminal-".length), 10);
  return Number.isSafeInteger(num) && num >= 2 ? num : null;
}

function resolveClientPersistenceNamespace(
  client: PluginClientContext,
): string | undefined {
  const candidate = client as unknown as {
    readonly host?: { readonly id?: string };
    readonly daemonId?: string;
  };
  if (typeof candidate?.host?.id === "string" && candidate.host.id.trim()) {
    return candidate.host.id.trim();
  }
  if (typeof candidate?.daemonId === "string" && candidate.daemonId.trim()) {
    return candidate.daemonId.trim();
  }
  return undefined;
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

  const persistenceNamespace = resolveClientPersistenceNamespace(client);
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
    options?: { readonly propagateError?: boolean },
  ) => Promise<void> = async () => undefined;

  const getBoundPanelComponent = (panelId: string) => {
    let Component = boundPanelComponents.get(panelId);
    if (!Component) {
      const BoundGhosttyTerminalPanel = (props: PluginWorkspacePanelProps) => (
        <GhosttyTerminalPanel
          {...props}
          panelId={panelId}
          onOpenNewTab={(wsId, profileId) =>
            launchInGhosttyRef(wsId, profileId, { propagateError: true })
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
      persistenceNamespace,
    );
  };

  const unregisterOverflowPanel = (slotId: string) => {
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
  };

  /**
   * R3-L1: Registers an overflow slot (`terminal-2`..`terminal-9`) with a
   * deterministic localized label (`Ghostty Terminal 2`..`9` / `Ghostty 终端 2`..`9`)
   * so reusable slots never freeze a transient profile name onto Paseo's `+` menu
   * or tab bar.
   */
  const registerOverflowPanel = (
    slotId: string,
    workspaceId: string,
    persist: boolean = true,
  ): boolean => {
    if (disposed || typeof client.addWorkspacePanel !== "function") {
      return false;
    }
    if (overflowPanels.has(slotId)) {
      return true;
    }
    const slotNumber = parseOverflowSlotNumber(slotId);
    if (slotNumber === null) {
      return false;
    }
    const persistedTitle = `Ghostty Terminal ${slotNumber}`;
    const panelTitle: PluginText = ghosttyMessages.message("panel.slotTitle", {
      slot: slotNumber,
    });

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
        slotNumber,
        title: persistedTitle,
        workspaceId,
        remove,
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
   * R3-H2: Verifies evicted-alive sessions for `workspaceId` via `getSessionRpc`
   * and clears any whose PTY already exited so their slot can be reused cleanly.
   */
  const pruneDeadEvictedSessionsForWorkspace = async (
    workspaceId: string,
  ): Promise<void> => {
    if (disposed || typeof client.rpc !== "function") {
      return;
    }
    const evicted = listEvictedPanelSessionsForWorkspace(workspaceId);
    if (evicted.length === 0) {
      return;
    }
    for (const entry of evicted) {
      if (disposed) {
        return;
      }
      try {
        const info = await client.rpc(getSessionRpc, {
          sessionId: entry.sessionId,
        });
        if (!info?.exists || !info.alive) {
          clearEvictedPanelSession(workspaceId, entry.panelId, entry.sessionId);
        }
      } catch {
        // Keep conservative evicted protection if daemon liveness probe fails.
      }
    }
  };

  /**
   * R3-H2 & R3-M1: Synchronously resolves AND reserves the target Paseo
   * top-level panel slot for a new Ghostty terminal tab or launch:
   * 1. Reuses an idle unreserved mounted panel OR free non-evicted `"terminal"`.
   * 2. Otherwise selects the first overflow slot (`terminal-2`..`terminal-9`)
   *    that is neither busy, reserved, nor evicted-alive in `workspaceId`,
   *    registering it if not already registered.
   * 3. Returns `null` when all 9 slots are occupied/evicted-alive/reserved in
   *    `workspaceId` (preventing orphan PTYs or clobbering live evicted tabs).
   */
  const resolveTargetPanelForNewLaunch = (
    workspaceId: string,
  ): ResolvedTargetSlot | null => {
    const available = findAvailablePanelForWorkspace(workspaceId);
    if (available) {
      const reservationId = reservePanelSlot(workspaceId, available.panelId);
      return { ...available, reservationId };
    }

    for (const slotId of OVERFLOW_PANEL_IDS) {
      if (isPanelIdOccupiedInWorkspace(workspaceId, slotId)) {
        continue;
      }
      if (!overflowPanels.has(slotId)) {
        if (!registerOverflowPanel(slotId, workspaceId, true)) {
          return null;
        }
      }
      const reservationId = reservePanelSlot(workspaceId, slotId);
      return {
        panelId: slotId,
        alreadyMountedIdle: false,
        reservationId,
      };
    }

    return null;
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
  ): boolean => {
    if (disposed || !workspaceId || typeof client.openPanel !== "function") {
      return false;
    }
    // R3-H1: Mark explicit intent:"reveal" open so a fresh uninitialized tab
    // knows no evicted tab of `panelId` existed and may reap detached orphans
    // owned strictly by `panelId`.
    markRevealOpen(workspaceId, panelId);
    try {
      client.openPanel(panelId, { workspaceId });
      return true;
    } catch {
      return false;
    }
  };

  const openResolvedSlotForNewShell = (
    workspaceId: string,
    resolved: ResolvedTargetSlot,
  ) => {
    const opened = openWorkspaceGhosttyPanel(workspaceId, resolved.panelId);
    if (!opened) {
      releasePanelSlotReservation(resolved.reservationId);
      return;
    }
    // R3-M2: When reusing an already-mounted ended/exited tab, explicitly wake
    // it to bootstrap a fresh shell instead of leaving it stranded on the ended banner.
    if (resolved.alreadyMountedIdle) {
      if (resolved.wakeForNewShell) {
        resolved.wakeForNewShell();
      } else {
        wakeMountedPanelForNewShell(workspaceId, resolved.panelId);
      }
    }
  };

  const openNewGhosttyTab = (workspaceId: string) => {
    if (disposed || !workspaceId) {
      return;
    }
    const resolved = resolveTargetPanelForNewLaunch(workspaceId);
    if (resolved) {
      openResolvedSlotForNewShell(workspaceId, resolved);
      return;
    }
    // All 9 slots occupied or evicted-alive: asynchronously prune any dead
    // evicted sessions via getSessionRpc and retry once.
    if (
      listEvictedPanelSessionsForWorkspace(workspaceId).length > 0 &&
      typeof client.rpc === "function"
    ) {
      void pruneDeadEvictedSessionsForWorkspace(workspaceId).then(() => {
        if (disposed) {
          return;
        }
        const retryResolved = resolveTargetPanelForNewLaunch(workspaceId);
        if (retryResolved) {
          openResolvedSlotForNewShell(workspaceId, retryResolved);
        }
      });
    }
  };

  const launchInGhostty = async (
    workspaceId: string,
    profileId?: string,
    options?: { readonly propagateError?: boolean },
  ) => {
    if (disposed || !workspaceId) {
      return;
    }
    let resolved = resolveTargetPanelForNewLaunch(workspaceId);
    if (!resolved) {
      await pruneDeadEvictedSessionsForWorkspace(workspaceId);
      if (disposed) {
        return;
      }
      resolved = resolveTargetPanelForNewLaunch(workspaceId);
    }
    if (!resolved) {
      if (options?.propagateError) {
        throw new Error(
          `Maximum Ghostty tabs (${MAX_TOTAL_TABS_PER_WORKSPACE}) are open in this workspace.`,
        );
      }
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
          ownerPanelId: resolved.panelId,
          ...(profileId ? { profileId } : {}),
        });
        if (disposed) {
          if (created?.sessionId) {
            void client
              .rpc(closeSessionRpc, { sessionId: created.sessionId })
              .catch(() => undefined);
          }
          releasePanelSlotReservation(resolved.reservationId);
          return;
        }
        if (!created.ready) {
          if (created.sessionId) {
            void client
              .rpc(closeSessionRpc, { sessionId: created.sessionId })
              .catch(() => undefined);
          }
          throw new Error("Session did not pass startup readiness check");
        }
        resolvedTitle = created.title ?? resolvedTitle;
        createdLaunch = {
          sessionId: created.sessionId,
          title: resolvedTitle,
          shell: created.shell,
          cwd: created.cwd,
          backend: created.backend,
          streamOffset: created.streamOffset,
        };
      } catch (err) {
        releasePanelSlotReservation(resolved.reservationId);
        if (options?.propagateError) {
          throw err;
        }
        // R3-M7: Never silently fall back to opening a default shell when a
        // Command Center profile launch fails; surface the exact error inline
        // inside the target panel with a Retry Profile action.
        const message = err instanceof Error ? err.message : String(err);
        publishPendingLaunchError({
          workspaceId,
          targetPanelId: resolved.panelId,
          profileId,
          profileName: matchedProfile?.name ?? null,
          message,
        });
        openWorkspaceGhosttyPanel(workspaceId, resolved.panelId);
        return;
      }
    }
    if (disposed) {
      if (createdLaunch && typeof client.rpc === "function") {
        void client
          .rpc(closeSessionRpc, { sessionId: createdLaunch.sessionId })
          .catch(() => undefined);
      }
      releasePanelSlotReservation(resolved.reservationId);
      return;
    }

    let publishedClientLaunchId: string | null = null;
    if (createdLaunch) {
      const published = publishPendingClientLaunch({
        workspaceId,
        sessionId: createdLaunch.sessionId,
        title: createdLaunch.title,
        shell: createdLaunch.shell,
        cwd: createdLaunch.cwd,
        backend: createdLaunch.backend,
        streamOffset: createdLaunch.streamOffset,
        targetPanelId: resolved.panelId,
      });
      publishedClientLaunchId = published.id;
    }
    const opened = openWorkspaceGhosttyPanel(workspaceId, resolved.panelId);
    if (!opened) {
      releasePanelSlotReservation(resolved.reservationId);
      if (publishedClientLaunchId) {
        const unclaimed = claimPendingClientLaunch(
          workspaceId,
          publishedClientLaunchId,
        );
        if (unclaimed) {
          ackPendingClientLaunch(
            workspaceId,
            unclaimed.launch.id,
            unclaimed.claimId,
            "attached",
          );
        }
      }
      if (createdLaunch && typeof client.rpc === "function") {
        void client
          .rpc(closeSessionRpc, { sessionId: createdLaunch.sessionId })
          .catch(() => undefined);
      }
      if (options?.propagateError) {
        throw new Error("Failed to open Ghostty panel");
      }
      return;
    }
    if (resolved.alreadyMountedIdle) {
      if (resolved.wakeForLaunch) {
        resolved.wakeForLaunch();
      } else {
        wakeMountedPanelForLaunch(workspaceId, resolved.panelId);
      }
    }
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
  for (const persisted of loadPersistedOverflowPanels(persistenceNamespace)) {
    if (overflowPanels.size >= MAX_OVERFLOW_PANELS) {
      break;
    }
    registerOverflowPanel(persisted.id, persisted.workspaceId, false);
  }

  // R3-M5: Synchronize overflow slots registered by sibling same-origin windows.
  const unsubscribeOverflowStorage = subscribeOverflowPanelsStorage(
    persistenceNamespace,
    (entries) => {
      if (disposed) {
        return;
      }
      for (const entry of entries) {
        if (overflowPanels.size >= MAX_OVERFLOW_PANELS) {
          break;
        }
        if (!overflowPanels.has(entry.id)) {
          registerOverflowPanel(entry.id, entry.workspaceId, false);
        }
      }
    },
  );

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
  let launchSubHandles: PluginSubscriptionHandle[] = [];
  let launchSubKey = "";

  const releaseSubscriptionHandles = (
    handles: readonly PluginSubscriptionHandle[],
  ) => {
    for (const handle of handles) {
      try {
        handle();
      } catch {
        // Ignore teardown errors on superseded subscriptions.
      }
    }
  };

  /**
   * R3-M10 & R3-M4: Chunked (<= 128 workspaces per subscription) make-before-break
   * `launchEventsSub` reconciliation. Subscribes all replacement chunks BEFORE
   * releasing old handles so workspace updates never leave a zero-subscriber
   * gap, and reacts immediately to WebGPU adapter confirmation / runtime revocation.
   */
  const syncLaunchSubscription = () => {
    if (disposed || typeof client.subscribe !== "function") {
      return;
    }
    const desktopWeb = isWebHost();
    const gpuSupported = desktopWeb ? probeWebGpuOrWebGl2Support() : false;
    const canOpenPanel = typeof client.openPanel === "function";
    const workspaceIds = [...knownWorkspaceIds].sort();
    const nextKey = `${desktopWeb ? "web" : "native"}|${gpuSupported ? "1" : "0"}|${canOpenPanel ? "1" : "0"}|${workspaceIds.join(",")}`;
    if (launchSubHandles.length > 0 && nextKey === launchSubKey) {
      return;
    }

    const chunks: string[][] = [];
    if (workspaceIds.length === 0) {
      chunks.push([]);
    } else {
      for (
        let offset = 0;
        offset < workspaceIds.length;
        offset += MAX_LAUNCH_SUB_WORKSPACES
      ) {
        chunks.push(
          workspaceIds.slice(offset, offset + MAX_LAUNCH_SUB_WORKSPACES),
        );
      }
    }

    const nextHandles: PluginSubscriptionHandle[] = [];
    try {
      for (const chunkIds of chunks) {
        const handle = client.subscribe(
          launchEventsSub,
          {
            clientPlatform: desktopWeb ? "web" : "native",
            desktopRenderer: desktopWeb,
            gpuSupported,
            canOpenPanel,
            workspaceIds: chunkIds,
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
            // R3-H3 + R3-M10: Reconnecting make-before-break subscriptions
            // replay unexpired unleased launches; if this requestId is already
            // routed to a target slot, wake it if mounted instead of allocating
            // a duplicate Ghostty tab.
            const existingTargetPanel = getLaunchTargetPanel(event.requestId);
            if (existingTargetPanel) {
              if (
                isPanelIdMountedInWorkspace(
                  event.workspaceId,
                  existingTargetPanel,
                )
              ) {
                wakeMountedPanelForLaunch(
                  event.workspaceId,
                  existingTargetPanel,
                  event.requestId,
                );
              }
              return;
            }
            const routeEventToResolvedSlot = (resolved: ResolvedTargetSlot) => {
              setLaunchTargetPanel(
                event.requestId,
                resolved.panelId,
                event.workspaceId,
              );
              const opened = openWorkspaceGhosttyPanel(
                event.workspaceId,
                resolved.panelId,
              );
              if (!opened) {
                clearLaunchTargetPanel(event.requestId);
                releasePanelSlotReservation(resolved.reservationId);
                return;
              }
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
            };

            const resolved = resolveTargetPanelForNewLaunch(event.workspaceId);
            if (resolved) {
              routeEventToResolvedSlot(resolved);
              return;
            }
            if (
              listEvictedPanelSessionsForWorkspace(event.workspaceId).length >
                0 &&
              typeof client.rpc === "function"
            ) {
              void pruneDeadEvictedSessionsForWorkspace(event.workspaceId).then(
                () => {
                  if (disposed) {
                    return;
                  }
                  const retryResolved = resolveTargetPanelForNewLaunch(
                    event.workspaceId,
                  );
                  if (retryResolved) {
                    routeEventToResolvedSlot(retryResolved);
                  }
                },
              );
            }
          },
        );
        nextHandles.push(handle);
      }
    } catch {
      releaseSubscriptionHandles(nextHandles);
      return;
    }

    const prevHandles = launchSubHandles;
    launchSubHandles = nextHandles;
    launchSubKey = nextKey;
    releaseSubscriptionHandles(prevHandles);
  };

  syncLaunchSubscription();

  const unsubscribeGpuSupport = subscribeGpuSupportChange(() => {
    if (!disposed) {
      syncLaunchSubscription();
    }
  });
  if (isWebHost()) {
    void probeWebGpuAdapterAsync();
  }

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
            // R3-M6: Clear per-workspace occupancy/eviction state ONLY; never
            // globally unregister shared overflow slot definitions while other
            // workspaces may still have active tabs in those slots.
            clearWorkspacePanelState(workspaceId);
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
    unsubscribeGpuSupport();
    unsubscribeOverflowStorage();
    if (unsubscribeWorkspaces) {
      try {
        unsubscribeWorkspaces();
      } catch {
        // Ignore unsubscribe errors on teardown.
      }
      unsubscribeWorkspaces = null;
    }
    if (launchSubHandles.length > 0) {
      const handles = launchSubHandles;
      launchSubHandles = [];
      releaseSubscriptionHandles(handles);
    }
    for (const workspaceId of [...headerButtons.keys()]) {
      removeHeaderButton(workspaceId);
    }
    for (const slotId of [...overflowPanels.keys()]) {
      unregisterOverflowPanel(slotId);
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
