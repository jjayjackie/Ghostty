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
  clearLaunchTargetPanel,
  clearWorkspacePanelState,
  findAvailablePanelForWorkspace,
  getLaunchTargetPanel,
  isMountedPanelVisibleInWorkspace,
  isPanelIdMountedAnywhere,
  isPanelIdMountedInWorkspace,
  listEvictedPanelSessionsForWorkspace,
  markRevealOpen,
  pruneDeadEvictedPanelSessionIds,
  releasePanelSlotReservation,
  reservePanelSlot,
  setLaunchTargetPanel,
  subscribePanelOccupancyChange,
  wakeMountedPanelForLaunch,
  wakeMountedPanelForNewSession,
  wakeMountedPanelForNewShell,
  wakeMountedPanelForTakeover,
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
  publishPendingPanelNotice,
  requestToggleMinimalMode,
  requestTogglePaseoTakeover,
  subscribeGhosttyLauncherSettings,
} from "./client/settings-screen";
import { GhosttyTerminalPanel } from "./client/terminal-panel";
import {
  clearLegacyOverflowPanels,
  isWebHost,
  probeWebGpuAdapterAsync,
  probeWebGpuOrWebGl2Support,
  readLegacyOverflowPanelIds,
  retainLegacyOverflowPanelIds,
  subscribeGpuSupportChange,
} from "./client/web";
import {
  GhosttySettingsSchema,
  closeSessionRpc,
  createSessionRpc,
  getSessionRpc,
  ghosttySettings,
  launchEventsSub,
  listSessionsRpc,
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
const MAX_LAUNCH_SUB_WORKSPACES = 128;
const LEGACY_COMPAT_OWNER_PANEL_ID_RE = /^terminal-(?:[2-9]|[1-9]\d+)$/;

interface ResolvedTargetSlot extends AvailablePanelResult {
  readonly reservationId: string;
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

  // R6-M16 / R7-M8: Obtain authoritative daemonNamespace from listSessionsRpc /
  // listTerminalProfilesRpc (retaining initialHostNamespace so upgrading from
  // v2:<hostId> -> v2:<daemonNamespace> migrates & cleans BOTH keys without
  // touching unscoped v1 or any other daemon's keys!), and derive legacy
  // `terminal-N` compatibility routes directly from live authoritative sessions!
  const initialHostNamespace = resolveClientPersistenceNamespace(client);
  let activeDaemonNamespace = initialHostNamespace;
  let legacyReconciledFromRpc = false;
  const legacyCompatPanels = new Map<string, PluginCleanup>();
  let legacyReconcileInFlight = false;
  let unsubscribeLegacyOccupancy: (() => void) | null = null;

  const disposeLegacyCompatPanel = (legacyId: string) => {
    const remove = legacyCompatPanels.get(legacyId);
    if (!remove) {
      return;
    }
    legacyCompatPanels.delete(legacyId);
    try {
      void remove();
    } catch {
      // Ignore cleanup errors on already-removed legacy routes.
    }
  };

  const registerLegacyCompatPanel = (legacyId: string) => {
    if (disposed || legacyCompatPanels.has(legacyId)) {
      return;
    }
    const match = /^terminal-(\d+)$/.exec(legacyId);
    const slotNum = match ? match[1] : legacyId;
    const BoundLegacyPanel = (props: PluginWorkspacePanelProps) => (
      <GhosttyTerminalPanel {...props} panelId={legacyId} />
    );
    BoundLegacyPanel.displayName = `GhosttyTerminalPanel(${legacyId})`;
    try {
      const remove = client.addWorkspacePanel({
        id: legacyId,
        title: ghosttyMessages.message("panel.slotTitle", { slot: slotNum }),
        icon: GHOSTTY_PLUGIN_ICON,
        locations: ["workspace"],
        Component: BoundLegacyPanel,
      });
      legacyCompatPanels.set(legacyId, remove);
    } catch {
      // Ignore duplicate or unsupported legacy compatibility registrations.
    }
  };

  const syncLegacyOverflowStorage = (
    liveIds: readonly string[],
    authoritativeNs: string | undefined,
  ) => {
    if (!authoritativeNs) {
      return;
    }
    if (liveIds.length > 0) {
      retainLegacyOverflowPanelIds(liveIds, authoritativeNs);
    } else {
      clearLegacyOverflowPanels(authoritativeNs);
    }
    // R7-M8: Once reconciled against authoritative daemonNamespace, migrate
    // away from and clean any stale host-scoped `v2:<hostId>` key too (never
    // touching unscoped v1 or unrelated daemons' keys!).
    if (initialHostNamespace && initialHostNamespace !== authoritativeNs) {
      clearLegacyOverflowPanels(initialHostNamespace);
    }
  };

  const pruneClosedLegacyCompatPanels = async () => {
    if (
      disposed ||
      legacyReconcileInFlight ||
      legacyCompatPanels.size === 0 ||
      typeof client.rpc !== "function"
    ) {
      return;
    }
    legacyReconcileInFlight = true;
    try {
      const listed = await client.rpc(listSessionsRpc, {});
      if (disposed) {
        return;
      }
      if (
        typeof listed?.daemonNamespace === "string" &&
        listed.daemonNamespace.trim()
      ) {
        activeDaemonNamespace = listed.daemonNamespace.trim();
      }
      const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
      const liveLegacyOwners = new Set<string>();
      for (const s of sessions) {
        if (
          s?.alive &&
          typeof s.ownerPanelId === "string" &&
          (legacyCompatPanels.has(s.ownerPanelId) ||
            LEGACY_COMPAT_OWNER_PANEL_ID_RE.test(s.ownerPanelId))
        ) {
          liveLegacyOwners.add(s.ownerPanelId);
        }
      }
      let removedAny = false;
      for (const legacyId of [...legacyCompatPanels.keys()]) {
        if (!liveLegacyOwners.has(legacyId) && !isPanelIdMountedAnywhere(legacyId)) {
          disposeLegacyCompatPanel(legacyId);
          removedAny = true;
        }
      }
      if (removedAny && activeDaemonNamespace) {
        syncLegacyOverflowStorage(
          [...legacyCompatPanels.keys()],
          activeDaemonNamespace,
        );
        if (legacyCompatPanels.size === 0 && unsubscribeLegacyOccupancy) {
          unsubscribeLegacyOccupancy();
          unsubscribeLegacyOccupancy = null;
        }
      }
    } catch {
      // Keep temporary routes intact on transient RPC errors.
    } finally {
      legacyReconcileInFlight = false;
    }
  };

  const reconcileLegacyOverflowFromSessions = (
    listed:
      | {
          readonly sessions?: readonly {
            readonly alive?: boolean;
            readonly ownerPanelId?: string | null;
          }[];
          readonly daemonNamespace?: string;
        }
      | null
      | undefined,
  ) => {
    if (disposed) {
      return;
    }
    const authoritativeNs =
      typeof listed?.daemonNamespace === "string" &&
      listed.daemonNamespace.trim()
        ? listed.daemonNamespace.trim()
        : activeDaemonNamespace;
    if (authoritativeNs) {
      activeDaemonNamespace = authoritativeNs;
    }

    // R7-M8: Derive legacy `terminal-N` compatibility routes DIRECTLY from
    // authoritative live `listSessionsRpc` sessions whose `ownerPanelId`
    // matches `/^terminal-(?:[2-9]|[1-9]\d+)$/` (never stranding a live
    // upgraded `terminal-2` session just because localStorage used `v2:<hostId>`
    // instead of `v2:<daemonNamespace>`!).
    const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
    const liveLegacyIds: string[] = [];
    const seenLive = new Set<string>();
    for (const s of sessions) {
      if (
        s?.alive &&
        typeof s.ownerPanelId === "string" &&
        LEGACY_COMPAT_OWNER_PANEL_ID_RE.test(s.ownerPanelId) &&
        !seenLive.has(s.ownerPanelId)
      ) {
        seenLive.add(s.ownerPanelId);
        liveLegacyIds.push(s.ownerPanelId);
      }
    }

    for (const legacyId of liveLegacyIds) {
      registerLegacyCompatPanel(legacyId);
    }
    for (const legacyId of [...legacyCompatPanels.keys()]) {
      if (!seenLive.has(legacyId) && !isPanelIdMountedAnywhere(legacyId)) {
        disposeLegacyCompatPanel(legacyId);
      }
    }

    if (liveLegacyIds.length > 0 && !unsubscribeLegacyOccupancy) {
      unsubscribeLegacyOccupancy = subscribePanelOccupancyChange(() => {
        void pruneClosedLegacyCompatPanels();
      });
    } else if (legacyCompatPanels.size === 0 && unsubscribeLegacyOccupancy) {
      unsubscribeLegacyOccupancy();
      unsubscribeLegacyOccupancy = null;
    }

    // R6-M16: Without a daemon-scoped namespace, never clear unscoped v1 keys!
    if (!authoritativeNs) {
      return;
    }
    legacyReconciledFromRpc = true;
    syncLegacyOverflowStorage(
      liveLegacyIds.length > 0 ? liveLegacyIds : [...legacyCompatPanels.keys()],
      authoritativeNs,
    );
  };

  const initialScopedLegacyIds = activeDaemonNamespace
    ? readLegacyOverflowPanelIds(activeDaemonNamespace)
    : [];

  if (typeof client.rpc !== "function") {
    // R5-M16 / R6-M16: Without an RPC channel to verify live PTYs, preserve
    // any daemon-scoped legacy routes & storage keys without wiping anything.
    for (const legacyId of initialScopedLegacyIds) {
      registerLegacyCompatPanel(legacyId);
    }
  } else {
    void client
      .rpc(listSessionsRpc, {})
      .then((listed) => {
        reconcileLegacyOverflowFromSessions(listed);
      })
      .catch(() => {
        // R5-M16 / R6-M16: Preserve legacy overflow panel routes & storage keys
        // on transient listSessionsRpc failure (never wiping them on error!).
        if (disposed) {
          return;
        }
        for (const legacyId of initialScopedLegacyIds) {
          registerLegacyCompatPanel(legacyId);
        }
        if (initialScopedLegacyIds.length > 0 && !unsubscribeLegacyOccupancy) {
          unsubscribeLegacyOccupancy = subscribePanelOccupancyChange(() => {
            void pruneClosedLegacyCompatPanels();
          });
        }
      });
  }

  const headerButtons = new Map<string, PluginButtonRegistration<PluginText>>();
  let profileCommandCleanups: PluginCleanup[] = [];

  const BoundGhosttyTerminalPanel = (props: PluginWorkspacePanelProps) => (
    <GhosttyTerminalPanel {...props} panelId={PANEL_ID} />
  );
  BoundGhosttyTerminalPanel.displayName = `GhosttyTerminalPanel(${PANEL_ID})`;

  /**
   * R3-H2 / R5-H2: Verifies EVERY evicted session in each evicted tab entry for
   * `workspaceId` via `getSessionRpc`, pruning only confirmed-dead session IDs
   * and deleting an evicted entry ONLY when all its sessions are dead!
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
      const idsToCheck =
        entry.sessionIds.length > 0 ? entry.sessionIds : [entry.sessionId];
      const deadIds: string[] = [];
      for (const sid of idsToCheck) {
        if (disposed) {
          return;
        }
        try {
          const info = await client.rpc(getSessionRpc, {
            sessionId: sid,
          });
          if (!info?.exists || !info.alive) {
            deadIds.push(sid);
          }
        } catch {
          // Keep conservative evicted protection if daemon liveness probe fails.
        }
      }
      if (!disposed && deadIds.length > 0) {
        pruneDeadEvictedPanelSessionIds(
          workspaceId,
          entry.panelId,
          entry.tabInstanceId,
          deadIds,
        );
      }
    }
  };

  /**
   * Clean Single-Menu-Entry Architecture: Synchronously resolves AND reserves
   * `"terminal"` when free/idle in `workspaceId`; returns `null` when
   * `"terminal"` is already busy, reserved, or evicted-alive in `workspaceId`.
   */
  const resolvePrimaryTargetForLaunch = (
    workspaceId: string,
  ): ResolvedTargetSlot | null => {
    const available = findAvailablePanelForWorkspace(workspaceId);
    if (!available) {
      return null;
    }
    const reservationId = reservePanelSlot(workspaceId, available.panelId);
    return { ...available, reservationId };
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

  const focusWorkspaceGhosttyPanel = (workspaceId: string): boolean => {
    if (disposed || !workspaceId || typeof client.openPanel !== "function") {
      return false;
    }
    try {
      client.openPanel(PANEL_ID, { workspaceId });
      return true;
    } catch {
      return false;
    }
  };

  const openWorkspaceGhosttyPanel = (
    workspaceId: string,
    panelId: string = PANEL_ID,
    targetTabId?: string,
  ): boolean => {
    if (disposed || !workspaceId || typeof client.openPanel !== "function") {
      return false;
    }
    // R3-H1 / R6-M2: Tie reveal cleanup strictly to the verified open target!
    // If any evicted tab still has protected live sessions for `(workspaceId,
    // panelId)` and no explicit `targetTabId` was provided, do NOT arm an
    // unscoped reveal marker that a fresh sibling tab could consume to reap them.
    const evictedForSlot = listEvictedPanelSessionsForWorkspace(
      workspaceId,
    ).filter((e) => e.panelId === panelId && e.sessionIds.length > 0);
    if (targetTabId) {
      markRevealOpen(workspaceId, panelId, undefined, undefined, targetTabId);
    } else if (evictedForSlot.length === 0) {
      markRevealOpen(workspaceId, panelId);
    } else if (evictedForSlot.length === 1) {
      markRevealOpen(
        workspaceId,
        panelId,
        undefined,
        undefined,
        evictedForSlot[0]!.tabInstanceId,
      );
    }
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

  /**
   * Clean Single-Menu-Entry Architecture: Opens or focuses `"terminal"` in
   * `workspaceId`; if an already-mounted `"terminal"` tab is ended/exited
   * (`!isBusy()`), wakes it to spawn a fresh shell immediately.
   */
  const openOrFocusGhosttyPanel = (workspaceId: string) => {
    if (disposed || !workspaceId) {
      return;
    }
    const resolved = resolvePrimaryTargetForLaunch(workspaceId);
    if (resolved) {
      openResolvedSlotForNewShell(workspaceId, resolved);
      return;
    }
    // Option 1 (Multi-Session Strip): If Ghostty is ALREADY mounted, busy, and
    // currently VISIBLE (user is already looking at Ghostty and clicked the
    // top-bar Quick-Launch button), spawn a new concurrent shell session right
    // inside Ghostty (auto-revealing the 28px session strip). If Ghostty is
    // hidden (e.g. user is on Agent/Diff tab) or evicted, simply focus it!
    if (
      isPanelIdMountedInWorkspace(workspaceId, PANEL_ID) &&
      isMountedPanelVisibleInWorkspace(workspaceId, PANEL_ID)
    ) {
      if (wakeMountedPanelForNewSession(workspaceId, PANEL_ID)) {
        return;
      }
    }
    focusWorkspaceGhosttyPanel(workspaceId);
    if (
      listEvictedPanelSessionsForWorkspace(workspaceId).length > 0 &&
      typeof client.rpc === "function"
    ) {
      void pruneDeadEvictedSessionsForWorkspace(workspaceId);
    }
  };

  const launchInGhostty = async (
    workspaceId: string,
    profileId?: string,
  ) => {
    if (disposed || !workspaceId) {
      return;
    }
    let resolved = resolvePrimaryTargetForLaunch(workspaceId);
    if (!resolved) {
      await pruneDeadEvictedSessionsForWorkspace(workspaceId);
      if (disposed) {
        return;
      }
      resolved = resolvePrimaryTargetForLaunch(workspaceId);
    }
    const mountedBusyTakeover =
      !resolved && isPanelIdMountedInWorkspace(workspaceId, PANEL_ID);
    if (!resolved && !mountedBusyTakeover) {
      // Primary "terminal" is evicted-alive or reserved in-flight: focus it and
      // display a non-blocking inline hint without spawning an orphan PTY.
      publishPendingPanelNotice({
        workspaceId,
        targetPanelId: PANEL_ID,
        messageKey: "panel.busyProfileHint",
        variant: "info",
      });
      focusWorkspaceGhosttyPanel(workspaceId);
      return;
    }
    const targetPanelId = resolved ? resolved.panelId : PANEL_ID;
    const reservationId = resolved ? resolved.reservationId : "";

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
          ownerPanelId: targetPanelId,
          ...(profileId ? { profileId } : {}),
        });
        if (disposed) {
          if (created?.sessionId) {
            void client
              .rpc(closeSessionRpc, { sessionId: created.sessionId })
              .catch(() => undefined);
          }
          if (reservationId) {
            releasePanelSlotReservation(reservationId);
          }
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
        if (reservationId) {
          releasePanelSlotReservation(reservationId);
        }
        // R3-M7: Never silently fall back to opening a default shell when a
        // Command Center profile launch fails; surface the exact error inline
        // inside the target panel with a Retry Profile action.
        const message = err instanceof Error ? err.message : String(err);
        publishPendingLaunchError({
          workspaceId,
          targetPanelId,
          profileId,
          profileName: matchedProfile?.name ?? null,
          message,
        });
        if (mountedBusyTakeover) {
          focusWorkspaceGhosttyPanel(workspaceId);
        } else {
          openWorkspaceGhosttyPanel(workspaceId, targetPanelId);
        }
        return;
      }
    }
    if (disposed) {
      if (createdLaunch && typeof client.rpc === "function") {
        void client
          .rpc(closeSessionRpc, { sessionId: createdLaunch.sessionId })
          .catch(() => undefined);
      }
      if (reservationId) {
        releasePanelSlotReservation(reservationId);
      }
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
        targetPanelId,
      });
      publishedClientLaunchId = published.id;
      if (mountedBusyTakeover) {
        setLaunchTargetPanel(published.id, targetPanelId, workspaceId, {
          takeover: true,
        });
      }
    }
    const opened = mountedBusyTakeover
      ? focusWorkspaceGhosttyPanel(workspaceId)
      : openWorkspaceGhosttyPanel(workspaceId, targetPanelId);
    if (!opened) {
      if (reservationId) {
        releasePanelSlotReservation(reservationId);
      }
      if (publishedClientLaunchId) {
        clearLaunchTargetPanel(publishedClientLaunchId);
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
      return;
    }
    if (mountedBusyTakeover) {
      if (publishedClientLaunchId) {
        wakeMountedPanelForTakeover(
          workspaceId,
          publishedClientLaunchId,
          targetPanelId,
        );
      } else {
        wakeMountedPanelForNewSession(workspaceId, targetPanelId);
      }
    } else if (resolved?.alreadyMountedIdle) {
      if (resolved.wakeForLaunch) {
        resolved.wakeForLaunch(publishedClientLaunchId ?? undefined);
      } else {
        wakeMountedPanelForLaunch(
          workspaceId,
          resolved.panelId,
          publishedClientLaunchId ?? undefined,
        );
      }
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
      if (
        typeof result.daemonNamespace === "string" &&
        result.daemonNamespace.trim()
      ) {
        const nextNs = result.daemonNamespace.trim();
        const prevNs = activeDaemonNamespace;
        activeDaemonNamespace = nextNs;
        if (!legacyReconciledFromRpc || prevNs !== nextNs) {
          void client
            .rpc(listSessionsRpc, {})
            .then((listed) => {
              reconcileLegacyOverflowFromSessions({
                ...listed,
                daemonNamespace: listed?.daemonNamespace ?? nextNs,
              });
            })
            .catch(() => undefined);
        }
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
        openOrFocusGhosttyPanel(workspaceId);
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
    Component: BoundGhosttyTerminalPanel,
  });

  const removeOpenCommand = client.addCommandCenterItem({
    id: "open-ghostty-terminal",
    title: ghosttyMessages.message("panel.openCommand"),
    icon: GHOSTTY_PLUGIN_ICON,
    keywords: ["ghostty", "terminal", "shell", "wasm", "gpu", "profiles"],
    context: "workspace",
    onSelect(ctx) {
      const wsId = ctx?.workspace?.id;
      if (wsId && typeof client.openPanel === "function") {
        openOrFocusGhosttyPanel(wsId);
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
   * R3-M10 & R3-M4 & Single-Menu-Entry Architecture (Issue 1 Fix):
   * Chunked (<= 128 workspaces per subscription) make-before-break
   * `launchEventsSub` reconciliation. Always advertises ALL active
   * `knownWorkspaceIds` — never dropping a workspace just because `"terminal"`
   * is open/busy — so `useGhosttyForPaseoTerminal` takeover continues routing
   * user-initiated Paseo Terminal / Profile launches cleanly to the single
   * `"terminal"` panel without falling back to built-in Paseo Terminal or
   * adding overflow `+` menu entries.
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
            // routed to a target slot, wake it if mounted instead of double-routing.
            const existingTargetPanel = getLaunchTargetPanel(event.requestId);
            if (existingTargetPanel) {
              if (
                isPanelIdMountedInWorkspace(
                  event.workspaceId,
                  existingTargetPanel,
                )
              ) {
                if (
                  !wakeMountedPanelForLaunch(
                    event.workspaceId,
                    existingTargetPanel,
                    event.requestId,
                  )
                ) {
                  wakeMountedPanelForTakeover(
                    event.workspaceId,
                    event.requestId,
                    existingTargetPanel,
                  );
                }
              }
              return;
            }
            const routeEventToResolvedSlot = (resolved: ResolvedTargetSlot) => {
              setLaunchTargetPanel(
                event.requestId,
                resolved.panelId,
                event.workspaceId,
                { takeover: true },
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

            const resolved = resolvePrimaryTargetForLaunch(event.workspaceId);
            if (resolved) {
              routeEventToResolvedSlot(resolved);
              return;
            }

            // Issue 1: Primary "terminal" is already open & busy (or evicted-alive) —
            // reveal "terminal" and explicitly wake it for takeover so the user's
            // Paseo Terminal / Profile launch attaches in Ghostty immediately.
            setLaunchTargetPanel(
              event.requestId,
              PANEL_ID,
              event.workspaceId,
              { takeover: true },
            );
            const opened = openWorkspaceGhosttyPanel(
              event.workspaceId,
              PANEL_ID,
            );
            if (!opened) {
              clearLaunchTargetPanel(event.requestId);
              return;
            }
            wakeMountedPanelForTakeover(
              event.workspaceId,
              event.requestId,
              PANEL_ID,
            );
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
    if (unsubscribeLegacyOccupancy) {
      unsubscribeLegacyOccupancy();
      unsubscribeLegacyOccupancy = null;
    }
    for (const legacyId of [...legacyCompatPanels.keys()]) {
      disposeLegacyCompatPanel(legacyId);
    }
    unsubscribeLauncherSettings();
    unsubscribeGpuSupport();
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
    clearProfileCommands();
    void removeSettings();
    void removeOpenSettingsCommand();
    void removeTakeoverCommand();
    void removeMinimalModeCommand();
    void removeOpenCommand();
    void removePanel();
  };
}
