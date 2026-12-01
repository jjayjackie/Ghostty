export interface MountedPanelRegistration {
  readonly instanceId: string;
  readonly workspaceId: string;
  readonly panelId: string;
  readonly isBusy: () => boolean;
  readonly isVisible?: () => boolean;
  readonly getActiveSessionId?: () => string | null;
  readonly getOwnedSessionIds?: () => readonly string[];
  readonly wakeForLaunch: (requestId?: string) => void;
  readonly wakeForTakeover?: (requestId: string) => void;
  readonly wakeForNewShell?: () => void;
  readonly wakeForNewSession?: () => void;
}

export interface AvailablePanelResult {
  readonly panelId: string;
  readonly alreadyMountedIdle: boolean;
  readonly wakeForLaunch?: (requestId?: string) => void;
  readonly wakeForNewShell?: () => void;
}

export interface EvictedPanelSessionEntry {
  readonly workspaceId: string;
  readonly panelId: string;
  readonly sessionId: string;
  readonly sessionIds?: readonly string[];
  readonly evictedAt: number;
}

interface SlotReservationEntry {
  readonly reservationId: string;
  readonly workspaceId: string;
  readonly panelId: string;
  readonly expiresAt: number;
}

interface RevealOpenEntry {
  readonly expiresAt: number;
}

interface TargetedLaunchEntry {
  readonly panelId: string;
  readonly workspaceId: string;
  readonly createdAt: number;
  readonly takeover: boolean;
}

const PRIMARY_PANEL_ID = "terminal";
const MAX_TARGETED_LAUNCHES = 64;
const TARGETED_LAUNCH_TTL_MS = 60_000;
const DEFAULT_SLOT_RESERVATION_TTL_MS = 15_000;
const DEFAULT_REVEAL_OPEN_TTL_MS = 5_000;

let nextReservationSeq = 1;

const mountedPanels = new Map<string, MountedPanelRegistration>();
const evictedAlivePanels = new Map<string, EvictedPanelSessionEntry>();
const slotReservations = new Map<string, SlotReservationEntry>();
const revealOpenMarkers = new Map<string, RevealOpenEntry>();
const launchTargetPanels = new Map<string, TargetedLaunchEntry>();
const occupancyChangeListeners = new Set<() => void>();

function notifyPanelOccupancyChange(): void {
  for (const listener of [...occupancyChangeListeners]) {
    try {
      listener();
    } catch {
      // Isolate listener errors.
    }
  }
}

export function subscribePanelOccupancyChange(
  listener: () => void,
): () => void {
  occupancyChangeListeners.add(listener);
  return () => {
    occupancyChangeListeners.delete(listener);
  };
}

export function notifyPanelBusyStateChanged(): void {
  notifyPanelOccupancyChange();
}

function slotKey(workspaceId: string, panelId: string): string {
  return `${workspaceId}\0${panelId}`;
}

function pruneExpiredReservations(now: number): void {
  for (const [id, entry] of slotReservations) {
    if (entry.expiresAt <= now) {
      slotReservations.delete(id);
    }
  }
}

function pruneExpiredRevealMarkers(now: number): void {
  for (const [key, entry] of revealOpenMarkers) {
    if (entry.expiresAt <= now) {
      revealOpenMarkers.delete(key);
    }
  }
}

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
  evictedAlivePanels.delete(slotKey(entry.workspaceId, entry.panelId));
  notifyPanelOccupancyChange();
  return () => {
    if (mountedPanels.get(entry.instanceId) === entry) {
      mountedPanels.delete(entry.instanceId);
      notifyPanelOccupancyChange();
    }
  };
}

/**
 * R3-H2: Records a live session belonging to a panel that unmounted (e.g. Paseo
 * `cap: 3` tab retention eviction) so overflow allocation never recycles that
 * slot while the evicted tab's PTY is still alive.
 */
export function recordEvictedPanelSession(
  workspaceId: string,
  panelId: string,
  sessionId: string,
  nowOrOptions:
    | number
    | {
        readonly now?: number;
        readonly sessionIds?: readonly string[];
      } = Date.now(),
): void {
  const ws = workspaceId.trim();
  const pid = panelId.trim();
  const sid = sessionId.trim();
  if (!ws || !pid || !sid) {
    return;
  }
  const now =
    typeof nowOrOptions === "number"
      ? nowOrOptions
      : (nowOrOptions.now ?? Date.now());
  const extraIds =
    typeof nowOrOptions === "object" && nowOrOptions !== null
      ? (nowOrOptions.sessionIds ?? [])
      : [];
  const dedupedIds: string[] = [sid];
  const seen = new Set<string>([sid]);
  for (const candidate of extraIds) {
    const trimmed = typeof candidate === "string" ? candidate.trim() : "";
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      dedupedIds.push(trimmed);
    }
  }
  evictedAlivePanels.set(slotKey(ws, pid), {
    workspaceId: ws,
    panelId: pid,
    sessionId: sid,
    sessionIds: dedupedIds,
    evictedAt: now,
  });
  notifyPanelOccupancyChange();
}

export function clearEvictedPanelSession(
  workspaceId: string,
  panelId: string,
  expectedSessionId?: string,
): void {
  const key = slotKey(workspaceId, panelId);
  const existing = evictedAlivePanels.get(key);
  if (!existing) {
    return;
  }
  if (
    expectedSessionId !== undefined &&
    existing.sessionId !== expectedSessionId
  ) {
    return;
  }
  evictedAlivePanels.delete(key);
  notifyPanelOccupancyChange();
}

export function getEvictedPanelSession(
  workspaceId: string,
  panelId: string,
): EvictedPanelSessionEntry | undefined {
  return evictedAlivePanels.get(slotKey(workspaceId, panelId));
}

export function listEvictedPanelSessionsForWorkspace(
  workspaceId: string,
): readonly EvictedPanelSessionEntry[] {
  const out: EvictedPanelSessionEntry[] = [];
  for (const entry of evictedAlivePanels.values()) {
    if (entry.workspaceId === workspaceId) {
      out.push(entry);
    }
  }
  return out;
}

/**
 * Returns ALL session IDs currently owned by mounted panels OR evicted panels
 * in `workspaceId` so orphan reaping on another tab NEVER closes a concurrent
 * background session belonging to another Ghostty tab.
 */
export function getProtectedSessionIdsForWorkspace(
  workspaceId: string,
  excludeInstanceId?: string,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const addId = (raw: string | null | undefined) => {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  };
  for (const entry of mountedPanels.values()) {
    if (entry.workspaceId !== workspaceId) {
      continue;
    }
    if (excludeInstanceId && entry.instanceId === excludeInstanceId) {
      continue;
    }
    try {
      const active = entry.getActiveSessionId?.();
      addId(active);
    } catch {
      // Isolate panel getter errors.
    }
    try {
      const owned = entry.getOwnedSessionIds?.();
      if (Array.isArray(owned)) {
        for (const id of owned) {
          addId(id);
        }
      }
    } catch {
      // Isolate panel getter errors.
    }
  }
  for (const entry of evictedAlivePanels.values()) {
    if (entry.workspaceId !== workspaceId) {
      continue;
    }
    addId(entry.sessionId);
    if (Array.isArray(entry.sessionIds)) {
      for (const id of entry.sessionIds) {
        addId(id);
      }
    }
  }
  return out;
}

export function isMountedPanelVisibleInWorkspace(
  workspaceId: string,
  panelId: string = PRIMARY_PANEL_ID,
): boolean {
  for (const entry of mountedPanels.values()) {
    if (entry.workspaceId !== workspaceId || entry.panelId !== panelId) {
      continue;
    }
    if (typeof entry.isVisible !== "function") {
      continue;
    }
    try {
      if (entry.isVisible()) {
        return true;
      }
    } catch {
      // Isolate visibility check errors.
    }
  }
  return false;
}

export function wakeMountedPanelForNewSession(
  workspaceId: string,
  panelId: string = PRIMARY_PANEL_ID,
): boolean {
  let fallbackCandidate: MountedPanelRegistration | null = null;
  for (const entry of mountedPanels.values()) {
    if (entry.workspaceId !== workspaceId || entry.panelId !== panelId) {
      continue;
    }
    let visible = false;
    try {
      visible = typeof entry.isVisible === "function" && entry.isVisible();
    } catch {
      visible = false;
    }
    if (visible && typeof entry.wakeForNewSession === "function") {
      try {
        entry.wakeForNewSession();
      } catch {
        // Isolate panel wake errors.
      }
      return true;
    }
    if (
      fallbackCandidate === null &&
      typeof entry.wakeForNewSession === "function"
    ) {
      fallbackCandidate = entry;
    }
  }
  if (fallbackCandidate?.wakeForNewSession) {
    try {
      fallbackCandidate.wakeForNewSession();
    } catch {
      // Isolate panel wake errors.
    }
    return true;
  }
  return false;
}

/**
 * R3-M6: Clears per-workspace local occupancy, eviction, reservation, reveal,
 * and launch-routing state on workspace removal/archive WITHOUT globally
 * unregistering shared overflow slot definitions used by other workspaces.
 */
export function clearWorkspacePanelState(workspaceId: string): void {
  let changed = false;
  for (const [key, entry] of evictedAlivePanels) {
    if (entry.workspaceId === workspaceId) {
      evictedAlivePanels.delete(key);
      changed = true;
    }
  }
  for (const [id, entry] of slotReservations) {
    if (entry.workspaceId === workspaceId) {
      slotReservations.delete(id);
      changed = true;
    }
  }
  const prefix = `${workspaceId}\0`;
  for (const key of revealOpenMarkers.keys()) {
    if (key.startsWith(prefix)) {
      revealOpenMarkers.delete(key);
    }
  }
  for (const [reqId, entry] of launchTargetPanels) {
    if (entry.workspaceId === workspaceId) {
      launchTargetPanels.delete(reqId);
    }
  }
  if (changed) {
    notifyPanelOccupancyChange();
  }
}

/**
 * R3-M1: Synchronously reserves `(workspaceId, panelId)` before async RPCs or
 * React mount complete so rapid double-clicks / concurrent launches never
 * collide on the same top-level Paseo tab slot.
 */
export function reservePanelSlot(
  workspaceId: string,
  panelId: string,
  ttlMs: number = DEFAULT_SLOT_RESERVATION_TTL_MS,
  now: number = Date.now(),
): string {
  pruneExpiredReservations(now);
  const reservationId = `slot-res-${nextReservationSeq++}`;
  slotReservations.set(reservationId, {
    reservationId,
    workspaceId,
    panelId,
    expiresAt: now + Math.max(100, ttlMs),
  });
  notifyPanelOccupancyChange();
  return reservationId;
}

export function releasePanelSlotReservation(reservationId: string): void {
  if (!reservationId) {
    return;
  }
  if (slotReservations.delete(reservationId)) {
    notifyPanelOccupancyChange();
  }
}

export function clearPanelSlotReservationForPanel(
  workspaceId: string,
  panelId: string,
): void {
  let changed = false;
  for (const [id, entry] of slotReservations) {
    if (entry.workspaceId === workspaceId && entry.panelId === panelId) {
      slotReservations.delete(id);
      changed = true;
    }
  }
  if (changed) {
    notifyPanelOccupancyChange();
  }
}

export function isPanelSlotReserved(
  workspaceId: string,
  panelId: string,
  now: number = Date.now(),
): boolean {
  pruneExpiredReservations(now);
  for (const entry of slotReservations.values()) {
    if (entry.workspaceId === workspaceId && entry.panelId === panelId) {
      return true;
    }
  }
  return false;
}

/**
 * R3-H1: Marks that `index.client.tsx` is opening `(workspaceId, panelId)` via
 * Paseo's `client.openPanel` (`intent: "reveal"`). If Paseo mounts a brand-new
 * uninitialized tab (`!tabState.initialized && !tabState.sessionId`), consuming
 * this marker proves no existing/evicted tab for `panelId` remained open, so
 * detached-orphan cleanup scoped strictly to `ownerPanelId: panelId` is safe.
 * Tabs opened via `+ -> Ghostty Terminal` (`intent: "new"`) do NOT set this
 * marker and therefore never reap an evicted `"terminal"` tab's live PTY.
 */
export function markRevealOpen(
  workspaceId: string,
  panelId: string,
  ttlMs: number = DEFAULT_REVEAL_OPEN_TTL_MS,
  now: number = Date.now(),
): void {
  pruneExpiredRevealMarkers(now);
  revealOpenMarkers.set(slotKey(workspaceId, panelId), {
    expiresAt: now + Math.max(100, ttlMs),
  });
}

export function consumeRevealOpen(
  workspaceId: string,
  panelId: string,
  now: number = Date.now(),
): boolean {
  pruneExpiredRevealMarkers(now);
  const key = slotKey(workspaceId, panelId);
  const entry = revealOpenMarkers.get(key);
  if (!entry) {
    return false;
  }
  revealOpenMarkers.delete(key);
  return entry.expiresAt > now;
}

/**
 * Finds an available panel slot for a new Ghostty terminal launch in `workspaceId`:
 * 1. An already-mounted idle/ended panel in `workspaceId` that is NOT reserved
 *    (preferring `"terminal"`).
 * 2. Primary `"terminal"` if no mounted panel in `workspaceId` currently owns
 *    `"terminal"`, it is NOT reserved, and it has NO evicted-alive session.
 * 3. `null` otherwise (caller checks overflow slots / evicted liveness).
 */
export function findAvailablePanelForWorkspace(
  workspaceId: string,
  now: number = Date.now(),
): AvailablePanelResult | null {
  pruneExpiredReservations(now);
  let firstIdle: MountedPanelRegistration | null = null;
  let primaryMountedInWorkspace = false;

  for (const entry of mountedPanels.values()) {
    if (entry.workspaceId !== workspaceId) {
      continue;
    }
    if (entry.panelId === PRIMARY_PANEL_ID) {
      primaryMountedInWorkspace = true;
    }
    if (isPanelSlotReserved(workspaceId, entry.panelId, now)) {
      continue;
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
          wakeForNewShell: entry.wakeForNewShell,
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
      wakeForNewShell: firstIdle.wakeForNewShell,
    };
  }

  if (
    !primaryMountedInWorkspace &&
    !isPanelSlotReserved(workspaceId, PRIMARY_PANEL_ID, now) &&
    !evictedAlivePanels.has(slotKey(workspaceId, PRIMARY_PANEL_ID))
  ) {
    return {
      panelId: PRIMARY_PANEL_ID,
      alreadyMountedIdle: false,
    };
  }

  return null;
}

export function isPanelIdMountedInWorkspace(
  workspaceId: string,
  panelId: string,
): boolean {
  for (const entry of mountedPanels.values()) {
    if (entry.workspaceId === workspaceId && entry.panelId === panelId) {
      return true;
    }
  }
  return false;
}

export function isPanelIdOccupiedInWorkspace(
  workspaceId: string,
  panelId: string,
  now: number = Date.now(),
): boolean {
  if (isPanelSlotReserved(workspaceId, panelId, now)) {
    return true;
  }
  if (evictedAlivePanels.has(slotKey(workspaceId, panelId))) {
    return true;
  }
  for (const entry of mountedPanels.values()) {
    if (entry.workspaceId === workspaceId && entry.panelId === panelId) {
      let busy = true;
      try {
        busy = entry.isBusy();
      } catch {
        busy = true;
      }
      if (busy) {
        return true;
      }
    }
  }
  return false;
}

export function isPrimaryPanelOccupiedInWorkspace(
  workspaceId: string,
  now: number = Date.now(),
): boolean {
  return isPanelIdOccupiedInWorkspace(workspaceId, PRIMARY_PANEL_ID, now);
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

/**
 * Explicitly wakes a mounted Ghostty panel in `workspaceId` to attach a
 * user-initiated Paseo Terminal takeover launch (`requestId`), preferring an
 * idle slot when present and otherwise waking the mounted busy `"terminal"`
 * panel via `wakeForTakeover` so takeover never silently falls back to built-in
 * Paseo Terminal.
 */
export function wakeMountedPanelForTakeover(
  workspaceId: string,
  requestId: string,
  panelId: string = PRIMARY_PANEL_ID,
): boolean {
  let busyCandidate: MountedPanelRegistration | null = null;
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
        if (typeof entry.wakeForTakeover === "function") {
          entry.wakeForTakeover(requestId);
        } else {
          entry.wakeForLaunch(requestId);
        }
      } catch {
        // Isolate panel wake errors.
      }
      return true;
    }
    if (busyCandidate === null && typeof entry.wakeForTakeover === "function") {
      busyCandidate = entry;
    }
  }
  if (busyCandidate?.wakeForTakeover) {
    try {
      busyCandidate.wakeForTakeover(requestId);
    } catch {
      // Isolate panel wake errors.
    }
    return true;
  }
  return false;
}

export function wakeMountedPanelForNewShell(
  workspaceId: string,
  panelId: string,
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
    if (!busy && typeof entry.wakeForNewShell === "function") {
      try {
        entry.wakeForNewShell();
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
  workspaceId: string = "",
  nowOrOpts: number | { readonly now?: number; readonly takeover?: boolean } = Date.now(),
): void {
  const trimmedReqId = requestId.trim();
  const trimmedPanelId = panelId.trim();
  if (!trimmedReqId || !trimmedPanelId) {
    return;
  }
  const now =
    typeof nowOrOpts === "number" ? nowOrOpts : (nowOrOpts.now ?? Date.now());
  const takeover =
    typeof nowOrOpts === "object" && nowOrOpts !== null
      ? Boolean(nowOrOpts.takeover)
      : false;
  pruneExpiredLaunchTargets(now);
  launchTargetPanels.delete(trimmedReqId);
  launchTargetPanels.set(trimmedReqId, {
    panelId: trimmedPanelId,
    workspaceId: workspaceId.trim(),
    createdAt: now,
    takeover,
  });
  while (launchTargetPanels.size > MAX_TARGETED_LAUNCHES) {
    const oldestKey = launchTargetPanels.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    launchTargetPanels.delete(oldestKey);
  }
}

export function getTakeoverRequestIdsForPanel(
  workspaceId: string,
  panelId: string,
  now: number = Date.now(),
): string[] {
  pruneExpiredLaunchTargets(now);
  const out: string[] = [];
  for (const [requestId, entry] of launchTargetPanels) {
    if (
      entry.takeover &&
      entry.panelId === panelId &&
      (entry.workspaceId === "" || entry.workspaceId === workspaceId)
    ) {
      out.push(requestId);
    }
  }
  return out;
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

export function getTargetedRequestIdsForPanel(
  workspaceId: string,
  panelId: string,
  now: number = Date.now(),
): string[] {
  pruneExpiredLaunchTargets(now);
  const out: string[] = [];
  for (const [requestId, entry] of launchTargetPanels) {
    if (
      entry.panelId === panelId &&
      (entry.workspaceId === "" || entry.workspaceId === workspaceId)
    ) {
      out.push(requestId);
    }
  }
  return out;
}

export function getRequestIdsTargetedToOtherPanels(
  workspaceId: string,
  panelId: string,
  now: number = Date.now(),
): string[] {
  pruneExpiredLaunchTargets(now);
  const out: string[] = [];
  for (const [requestId, entry] of launchTargetPanels) {
    if (
      entry.panelId !== panelId &&
      (entry.workspaceId === "" || entry.workspaceId === workspaceId)
    ) {
      out.push(requestId);
    }
  }
  return out;
}

export function clearLaunchTargetPanel(requestId: string): void {
  launchTargetPanels.delete(requestId);
}

export function resetPanelRegistryForTests(): void {
  mountedPanels.clear();
  evictedAlivePanels.clear();
  slotReservations.clear();
  revealOpenMarkers.clear();
  launchTargetPanels.clear();
  occupancyChangeListeners.clear();
  nextReservationSeq = 1;
}
