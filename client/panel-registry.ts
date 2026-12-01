export interface MountedPanelRegistration {
  readonly instanceId: string;
  readonly workspaceId: string;
  readonly panelId: string;
  readonly isBusy: () => boolean;
  readonly wakeForLaunch: (requestId?: string) => void;
}

export interface AvailablePanelResult {
  readonly panelId: string;
  readonly alreadyMountedIdle: boolean;
  readonly wakeForLaunch?: (requestId?: string) => void;
}

interface TargetedLaunchEntry {
  readonly panelId: string;
  readonly createdAt: number;
}

const PRIMARY_PANEL_ID = "terminal";
const MAX_TARGETED_LAUNCHES = 64;
const TARGETED_LAUNCH_TTL_MS = 60_000;

const mountedPanels = new Map<string, MountedPanelRegistration>();
const launchTargetPanels = new Map<string, TargetedLaunchEntry>();

function pruneExpiredLaunchTargets(now: number): void {
  for (const [requestId, entry] of launchTargetPanels) {
    if (now - entry.createdAt >= TARGETED_LAUNCH_TTL_MS) {
      launchTargetPanels.delete(requestId);
    }
  }
}

export function registerMountedPanel(
  entry: MountedPanelRegistration,
): () => void {
  mountedPanels.set(entry.instanceId, entry);
  return () => {
    if (mountedPanels.get(entry.instanceId) === entry) {
      mountedPanels.delete(entry.instanceId);
    }
  };
}

/**
 * Finds an available panel slot for a new Ghostty terminal launch in `workspaceId`:
 * 1. An already-mounted idle/ended panel in `workspaceId` (preferring `"terminal"`).
 * 2. Primary `"terminal"` if no mounted panel in `workspaceId` currently owns `"terminal"`.
 * 3. `null` when `"terminal"` and all other mounted panels in `workspaceId` are busy
 *    with live sessions (signaling `index.client.tsx` to allocate an overflow Paseo tab).
 */
export function findAvailablePanelForWorkspace(
  workspaceId: string,
): AvailablePanelResult | null {
  let firstIdle: MountedPanelRegistration | null = null;
  let primaryMountedInWorkspace = false;

  for (const entry of mountedPanels.values()) {
    if (entry.workspaceId !== workspaceId) {
      continue;
    }
    if (entry.panelId === PRIMARY_PANEL_ID) {
      primaryMountedInWorkspace = true;
    }
    let busy = true;
    try {
      busy = entry.isBusy();
    } catch {
      busy = true;
    }
    if (!busy) {
      if (entry.panelId === PRIMARY_PANEL_ID) {
        return {
          panelId: entry.panelId,
          alreadyMountedIdle: true,
          wakeForLaunch: entry.wakeForLaunch,
        };
      }
      if (firstIdle === null) {
        firstIdle = entry;
      }
    }
  }

  if (firstIdle !== null) {
    return {
      panelId: firstIdle.panelId,
      alreadyMountedIdle: true,
      wakeForLaunch: firstIdle.wakeForLaunch,
    };
  }

  if (!primaryMountedInWorkspace) {
    return {
      panelId: PRIMARY_PANEL_ID,
      alreadyMountedIdle: false,
    };
  }

  return null;
}

export function isPanelIdMountedAnywhere(panelId: string): boolean {
  for (const entry of mountedPanels.values()) {
    if (entry.panelId === panelId) {
      return true;
    }
  }
  return false;
}

export function wakeMountedPanelForLaunch(
  workspaceId: string,
  panelId: string,
  requestId?: string,
): boolean {
  for (const entry of mountedPanels.values()) {
    if (entry.workspaceId !== workspaceId || entry.panelId !== panelId) {
      continue;
    }
    let busy = true;
    try {
      busy = entry.isBusy();
    } catch {
      busy = true;
    }
    if (!busy) {
      try {
        entry.wakeForLaunch(requestId);
      } catch {
        // Isolate panel wake errors.
      }
      return true;
    }
  }
  return false;
}

export function setLaunchTargetPanel(
  requestId: string,
  panelId: string,
  now: number = Date.now(),
): void {
  const trimmedReqId = requestId.trim();
  const trimmedPanelId = panelId.trim();
  if (!trimmedReqId || !trimmedPanelId) {
    return;
  }
  pruneExpiredLaunchTargets(now);
  launchTargetPanels.delete(trimmedReqId);
  launchTargetPanels.set(trimmedReqId, {
    panelId: trimmedPanelId,
    createdAt: now,
  });
  while (launchTargetPanels.size > MAX_TARGETED_LAUNCHES) {
    const oldestKey = launchTargetPanels.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    launchTargetPanels.delete(oldestKey);
  }
}

export function getLaunchTargetPanel(
  requestId: string,
  now: number = Date.now(),
): string | undefined {
  const entry = launchTargetPanels.get(requestId);
  if (!entry) {
    return undefined;
  }
  if (now - entry.createdAt >= TARGETED_LAUNCH_TTL_MS) {
    launchTargetPanels.delete(requestId);
    return undefined;
  }
  return entry.panelId;
}

export function clearLaunchTargetPanel(requestId: string): void {
  launchTargetPanels.delete(requestId);
}

export function resetPanelRegistryForTests(): void {
  mountedPanels.clear();
  launchTargetPanels.clear();
}
