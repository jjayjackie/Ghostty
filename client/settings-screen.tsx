import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  useRpc,
  useSettings,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_GHOSTTY_SETTINGS,
  GhosttySettingsSchema,
  ghosttySettings,
  listFontsRpc,
  type FontDescriptor,
  type FontDiagnosticEntry,
  type GhosttyRenderer,
  type GhosttySettings,
  type GhosttyThemeMode,
  type PtyBackend,
} from "../shared/contracts";
import { CURATED_GHOSTTY_THEMES } from "../shared/themes";
import { useGhosttyTranslation } from "./i18n";

export interface GhosttyLauncherSettingsSnapshot {
  readonly useGhosttyForPaseoTerminal: boolean;
  readonly showHeaderLauncher: boolean;
  readonly minimalMode: boolean;
}

export interface GhosttyPendingClientLaunch {
  readonly id?: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly title: string | null;
  readonly shell: string;
  readonly cwd: string;
  readonly backend: PtyBackend;
  readonly streamOffset: number;
  readonly targetPanelId?: string;
}

export interface LeasedPendingClientLaunch extends GhosttyPendingClientLaunch {
  readonly id: string;
}

export interface ClaimedPendingClientLaunch {
  readonly launch: LeasedPendingClientLaunch;
  readonly claimId: string;
}

interface PendingClientLaunchQueueEntry {
  readonly launch: LeasedPendingClientLaunch;
  activeClaimId: string | null;
  leasedAt: number;
  leaseExpiresAt: number;
}

interface SettledClientClaimEntry {
  readonly claimId: string;
  readonly workspaceId: string;
  readonly settledAt: number;
}

const MAX_PENDING_CLIENT_LAUNCHES_PER_WORKSPACE = 32;
const CLIENT_LAUNCH_LEASE_TTL_MS = 15_000;
const CLIENT_LAUNCH_CONFIRM_LEASE_TTL_MS = 30_000;
const MAX_SETTLED_CLIENT_CLAIMS = 64;
const SETTLED_CLIENT_CLAIM_TTL_MS = 60_000;

let nextPendingClientLaunchSeq = 1;
let nextClientClaimSeq = 1;
const settledClientClaims = new Map<string, SettledClientClaimEntry>();
let launcherSettingsSnapshot: GhosttyLauncherSettingsSnapshot = {
  useGhosttyForPaseoTerminal:
    DEFAULT_GHOSTTY_SETTINGS.useGhosttyForPaseoTerminal,
  showHeaderLauncher: DEFAULT_GHOSTTY_SETTINGS.showHeaderLauncher,
  minimalMode: DEFAULT_GHOSTTY_SETTINGS.minimalMode,
};
const takeoverToggleHandlers = new Set<() => Promise<boolean>>();
const minimalModeToggleHandlers = new Set<() => Promise<boolean>>();
const launcherSettingsListeners = new Set<
  (snapshot: GhosttyLauncherSettingsSnapshot) => void
>();
const pendingClientLaunchQueues = new Map<
  string,
  PendingClientLaunchQueueEntry[]
>();
const pendingClientLaunchListeners = new Map<
  string,
  Set<(launch: LeasedPendingClientLaunch) => void>
>();

export function getGhosttyLauncherSettingsSnapshot(): GhosttyLauncherSettingsSnapshot {
  return launcherSettingsSnapshot;
}

export function publishGhosttyLauncherSettings(
  snapshot: GhosttyLauncherSettingsSnapshot,
  toggleTakeover?: () => Promise<boolean>,
  toggleMinimalMode?: () => Promise<boolean>,
): void {
  if (toggleTakeover) {
    takeoverToggleHandlers.delete(toggleTakeover);
    takeoverToggleHandlers.add(toggleTakeover);
  }
  if (toggleMinimalMode) {
    minimalModeToggleHandlers.delete(toggleMinimalMode);
    minimalModeToggleHandlers.add(toggleMinimalMode);
  }
  const changed =
    launcherSettingsSnapshot.useGhosttyForPaseoTerminal !==
      snapshot.useGhosttyForPaseoTerminal ||
    launcherSettingsSnapshot.showHeaderLauncher !==
      snapshot.showHeaderLauncher ||
    launcherSettingsSnapshot.minimalMode !== snapshot.minimalMode;
  launcherSettingsSnapshot = {
    useGhosttyForPaseoTerminal: snapshot.useGhosttyForPaseoTerminal,
    showHeaderLauncher: snapshot.showHeaderLauncher,
    minimalMode: snapshot.minimalMode,
  };
  if (changed) {
    for (const listener of [...launcherSettingsListeners]) {
      try {
        listener(launcherSettingsSnapshot);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}

export function unregisterTakeoverToggle(
  toggleTakeover: () => Promise<boolean>,
): void {
  takeoverToggleHandlers.delete(toggleTakeover);
}

export function unregisterMinimalModeToggle(
  toggleMinimalMode: () => Promise<boolean>,
): void {
  minimalModeToggleHandlers.delete(toggleMinimalMode);
}

async function invokeRegisteredToggle(
  handlers: Set<() => Promise<boolean>>,
): Promise<boolean> {
  const ordered = [...handlers].reverse();
  for (const handler of ordered) {
    try {
      const ok = await handler();
      if (ok) {
        return true;
      }
    } catch {
      // Try next still-mounted handler.
    }
  }
  return false;
}

export async function requestTogglePaseoTakeover(): Promise<boolean> {
  return invokeRegisteredToggle(takeoverToggleHandlers);
}

export async function requestToggleMinimalMode(): Promise<boolean> {
  return invokeRegisteredToggle(minimalModeToggleHandlers);
}

export function subscribeGhosttyLauncherSettings(
  listener: (snapshot: GhosttyLauncherSettingsSnapshot) => void,
): () => void {
  launcherSettingsListeners.add(listener);
  return () => {
    launcherSettingsListeners.delete(listener);
  };
}

function expireStaleClientLaunchLeases(
  queue: PendingClientLaunchQueueEntry[],
  now: number,
): void {
  for (const entry of queue) {
    if (
      entry.activeClaimId !== null &&
      now >= entry.leaseExpiresAt
    ) {
      entry.activeClaimId = null;
      entry.leasedAt = 0;
      entry.leaseExpiresAt = 0;
    }
  }
}

function pruneSettledClientClaims(now: number): void {
  for (const [key, entry] of settledClientClaims) {
    if (now - entry.settledAt >= SETTLED_CLIENT_CLAIM_TTL_MS) {
      settledClientClaims.delete(key);
    }
  }
  while (settledClientClaims.size > MAX_SETTLED_CLIENT_CLAIMS) {
    const oldest = settledClientClaims.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    settledClientClaims.delete(oldest);
  }
}

function notifyPendingClientLaunchListeners(
  workspaceId: string,
  launch: LeasedPendingClientLaunch,
): void {
  const listeners = pendingClientLaunchListeners.get(workspaceId);
  if (!listeners || listeners.size === 0) {
    return;
  }
  for (const listener of [...listeners]) {
    try {
      listener(launch);
    } catch {
      // Isolate subscriber errors; entry stays queued for claim.
    }
  }
}

export function publishPendingClientLaunch(
  launch: GhosttyPendingClientLaunch,
): LeasedPendingClientLaunch {
  const leasedLaunch: LeasedPendingClientLaunch = {
    ...launch,
    id: launch.id ?? `client-launch-${nextPendingClientLaunchSeq++}`,
  };
  let queue = pendingClientLaunchQueues.get(launch.workspaceId);
  if (!queue) {
    queue = [];
    pendingClientLaunchQueues.set(launch.workspaceId, queue);
  }
  while (queue.length >= MAX_PENDING_CLIENT_LAUNCHES_PER_WORKSPACE) {
    queue.shift();
  }
  queue.push({
    launch: leasedLaunch,
    activeClaimId: null,
    leasedAt: 0,
    leaseExpiresAt: 0,
  });

  notifyPendingClientLaunchListeners(launch.workspaceId, leasedLaunch);
  return leasedLaunch;
}

export function claimPendingClientLaunch(
  workspaceId: string,
  launchId?: string,
  excludeIds?: ReadonlySet<string>,
  panelId?: string,
): ClaimedPendingClientLaunch | null {
  const queue = pendingClientLaunchQueues.get(workspaceId);
  if (!queue || queue.length === 0) {
    return null;
  }
  const now = Date.now();
  expireStaleClientLaunchLeases(queue, now);
  const entry = queue.find(
    (item) =>
      item.activeClaimId === null &&
      (launchId === undefined || item.launch.id === launchId) &&
      (panelId === undefined ||
        item.launch.targetPanelId === undefined ||
        item.launch.targetPanelId === panelId) &&
      (!excludeIds ||
        (!excludeIds.has(item.launch.id) &&
          !excludeIds.has(item.launch.sessionId))),
  );
  if (!entry) {
    return null;
  }
  const claimId = `client-claim-${nextClientClaimSeq++}`;
  entry.activeClaimId = claimId;
  entry.leasedAt = now;
  entry.leaseExpiresAt = now + CLIENT_LAUNCH_LEASE_TTL_MS;
  return { launch: entry.launch, claimId };
}

/**
 * R2-M4, R2-M5 & R4-H2: Settles a claimed client launch ONLY when `claimId`
 * matches the active lease:
 * - `"confirm"`: validates active `claimId` and extends lease to 30s WITHOUT
 *   removing the entry from the queue (crash-recoverable!).
 * - `"attached"`: idempotently settles & removes the entry (recording in
 *   `settledClientClaims` so retries succeed).
 * - `"release"`: releases the lease and wakes waiting workspace listeners.
 */
export function ackPendingClientLaunch(
  workspaceId: string,
  launchIdOrSessionId: string,
  claimId: string,
  outcome: "confirm" | "attached" | "release",
): boolean {
  if (!claimId) {
    return false;
  }
  const now = Date.now();
  pruneSettledClientClaims(now);
  const queue = pendingClientLaunchQueues.get(workspaceId);
  if (!queue || queue.length === 0) {
    if (outcome === "attached") {
      const settled = settledClientClaims.get(launchIdOrSessionId);
      if (
        settled &&
        settled.workspaceId === workspaceId &&
        settled.claimId === claimId
      ) {
        return true;
      }
    }
    return false;
  }
  expireStaleClientLaunchLeases(queue, now);
  const idx = queue.findIndex(
    (item) =>
      item.launch.id === launchIdOrSessionId ||
      item.launch.sessionId === launchIdOrSessionId,
  );
  if (idx < 0) {
    if (outcome === "attached") {
      const settled = settledClientClaims.get(launchIdOrSessionId);
      if (
        settled &&
        settled.workspaceId === workspaceId &&
        settled.claimId === claimId
      ) {
        return true;
      }
    }
    return false;
  }
  const entry = queue[idx]!;
  if (entry.activeClaimId !== claimId) {
    return false;
  }
  if (outcome === "confirm") {
    entry.leaseExpiresAt = Math.max(
      entry.leaseExpiresAt,
      now + CLIENT_LAUNCH_CONFIRM_LEASE_TTL_MS,
    );
    return true;
  }
  if (outcome === "attached") {
    settledClientClaims.set(entry.launch.id, {
      claimId,
      workspaceId,
      settledAt: now,
    });
    settledClientClaims.set(entry.launch.sessionId, {
      claimId,
      workspaceId,
      settledAt: now,
    });
    pruneSettledClientClaims(now);
    queue.splice(idx, 1);
    if (queue.length === 0) {
      pendingClientLaunchQueues.delete(workspaceId);
    }
    return true;
  }
  entry.activeClaimId = null;
  entry.leasedAt = 0;
  entry.leaseExpiresAt = 0;
  notifyPendingClientLaunchListeners(workspaceId, entry.launch);
  return true;
}

export function consumePendingClientLaunch(
  workspaceId: string,
): LeasedPendingClientLaunch | null {
  const claimed = claimPendingClientLaunch(workspaceId);
  if (!claimed) {
    return null;
  }
  ackPendingClientLaunch(
    workspaceId,
    claimed.launch.id,
    claimed.claimId,
    "attached",
  );
  return claimed.launch;
}

export interface GhosttyPendingLaunchError {
  readonly workspaceId: string;
  readonly targetPanelId: string;
  readonly profileId?: string;
  readonly profileName?: string | null;
  readonly message: string;
  readonly createdAt: number;
}

const PENDING_LAUNCH_ERROR_TTL_MS = 60_000;
const pendingLaunchErrors = new Map<string, GhosttyPendingLaunchError>();
const pendingLaunchErrorListeners = new Map<
  string,
  Set<(error: GhosttyPendingLaunchError) => void>
>();

function launchErrorKey(workspaceId: string, targetPanelId: string): string {
  return `${workspaceId}\0${targetPanelId}`;
}

function pruneExpiredLaunchErrors(now: number): void {
  for (const [key, entry] of pendingLaunchErrors) {
    if (now - entry.createdAt >= PENDING_LAUNCH_ERROR_TTL_MS) {
      pendingLaunchErrors.delete(key);
    }
  }
}

export function publishPendingLaunchError(
  error: Omit<GhosttyPendingLaunchError, "createdAt">,
): GhosttyPendingLaunchError {
  const now = Date.now();
  pruneExpiredLaunchErrors(now);
  const entry: GhosttyPendingLaunchError = {
    ...error,
    createdAt: now,
  };
  pendingLaunchErrors.set(
    launchErrorKey(entry.workspaceId, entry.targetPanelId),
    entry,
  );
  const listeners = pendingLaunchErrorListeners.get(entry.workspaceId);
  if (listeners) {
    for (const listener of [...listeners]) {
      try {
        listener(entry);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
  return entry;
}

export function consumePendingLaunchError(
  workspaceId: string,
  targetPanelId: string,
): GhosttyPendingLaunchError | null {
  const now = Date.now();
  pruneExpiredLaunchErrors(now);
  const key = launchErrorKey(workspaceId, targetPanelId);
  const entry = pendingLaunchErrors.get(key);
  if (!entry) {
    return null;
  }
  pendingLaunchErrors.delete(key);
  return entry;
}

export function subscribePendingLaunchError(
  workspaceId: string,
  listener: (error: GhosttyPendingLaunchError) => void,
): () => void {
  let set = pendingLaunchErrorListeners.get(workspaceId);
  if (!set) {
    set = new Set<(error: GhosttyPendingLaunchError) => void>();
    pendingLaunchErrorListeners.set(workspaceId, set);
  }
  set.add(listener);
  return () => {
    const current = pendingLaunchErrorListeners.get(workspaceId);
    if (!current) {
      return;
    }
    current.delete(listener);
    if (current.size === 0) {
      pendingLaunchErrorListeners.delete(workspaceId);
    }
  };
}

export function clearPendingLaunchErrorsForTests(): void {
  pendingLaunchErrors.clear();
  pendingLaunchErrorListeners.clear();
}

export interface GhosttyPendingPanelNotice {
  readonly workspaceId: string;
  readonly targetPanelId: string;
  readonly messageKey: string;
  readonly variant: "info" | "warning" | "error";
  readonly createdAt: number;
}

const PENDING_PANEL_NOTICE_TTL_MS = 30_000;
const pendingPanelNotices = new Map<string, GhosttyPendingPanelNotice>();
const pendingPanelNoticeListeners = new Map<
  string,
  Set<(notice: GhosttyPendingPanelNotice) => void>
>();

export function publishPendingPanelNotice(
  notice: Omit<GhosttyPendingPanelNotice, "createdAt">,
): GhosttyPendingPanelNotice {
  const now = Date.now();
  for (const [key, existing] of pendingPanelNotices) {
    if (now - existing.createdAt >= PENDING_PANEL_NOTICE_TTL_MS) {
      pendingPanelNotices.delete(key);
    }
  }
  const entry: GhosttyPendingPanelNotice = {
    ...notice,
    createdAt: now,
  };
  pendingPanelNotices.set(
    launchErrorKey(entry.workspaceId, entry.targetPanelId),
    entry,
  );
  const listeners = pendingPanelNoticeListeners.get(entry.workspaceId);
  if (listeners) {
    for (const listener of [...listeners]) {
      try {
        listener(entry);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
  return entry;
}

export function consumePendingPanelNotice(
  workspaceId: string,
  targetPanelId: string,
): GhosttyPendingPanelNotice | null {
  const now = Date.now();
  const key = launchErrorKey(workspaceId, targetPanelId);
  const entry = pendingPanelNotices.get(key);
  if (!entry) {
    return null;
  }
  pendingPanelNotices.delete(key);
  if (now - entry.createdAt >= PENDING_PANEL_NOTICE_TTL_MS) {
    return null;
  }
  return entry;
}

export function subscribePendingPanelNotice(
  workspaceId: string,
  listener: (notice: GhosttyPendingPanelNotice) => void,
): () => void {
  let set = pendingPanelNoticeListeners.get(workspaceId);
  if (!set) {
    set = new Set<(notice: GhosttyPendingPanelNotice) => void>();
    pendingPanelNoticeListeners.set(workspaceId, set);
  }
  set.add(listener);
  return () => {
    const current = pendingPanelNoticeListeners.get(workspaceId);
    if (!current) {
      return;
    }
    current.delete(listener);
    if (current.size === 0) {
      pendingPanelNoticeListeners.delete(workspaceId);
    }
  };
}

export function clearPendingPanelNoticesForTests(): void {
  pendingPanelNotices.clear();
  pendingPanelNoticeListeners.clear();
}

export interface FontDiagnosticDisplayEntry {
  readonly slot: string;
  readonly familyName: string;
  readonly faceName: string | null;
  readonly filePath: string;
  readonly faceIndex: number;
  readonly fileSizeBytes: number;
  readonly deliveredSizeBytes: number;
  readonly sourceFormat:
    | "sfnt"
    | "ttc-extracted"
    | "ttc-raw"
    | "woff2"
    | "bundled"
    | "none";
  readonly status: FontDiagnosticEntry["status"];
  readonly reason: string | null;
}

export interface ClientFontRendererStatusRecord {
  readonly id: string;
  readonly revision: string;
  readonly familyName: string;
  readonly faceName: string | null;
  readonly faceIndex: number;
  readonly kind?: string;
  readonly status: "loaded" | "fallback" | "error";
  readonly reason: string | null;
}

const MAX_CLIENT_FONT_STATUSES_PER_HOST = 64;
const clientFontStatusesByHost = new Map<
  string,
  Map<string, ClientFontRendererStatusRecord>
>();
const fontDiagnosticsByHost = new Map<
  string,
  readonly FontDiagnosticDisplayEntry[]
>();
const fontDiagnosticsListeners = new Set<
  (entries: readonly FontDiagnosticDisplayEntry[], hostId: string) => void
>();
let latestFontDiagnosticsHostId = "";

function clientFontStatusKey(id: string, revision: string): string {
  return `${id}\0${revision}`;
}

/**
 * R4-L4: Records client renderer transfer/load outcomes keyed by `(id, revision)`
 * so Refresh Diagnostics preserves sticky errors/warnings for the same revision
 * until that revision actually loads cleanly!
 */
export function recordClientFontRendererStatuses(
  hostId: string,
  records: readonly ClientFontRendererStatusRecord[],
): void {
  const normalizedHostId = hostId.trim() || "default";
  let map = clientFontStatusesByHost.get(normalizedHostId);
  if (!map) {
    map = new Map<string, ClientFontRendererStatusRecord>();
    clientFontStatusesByHost.set(normalizedHostId, map);
  }
  for (const record of records) {
    const key = clientFontStatusKey(record.id, record.revision);
    map.delete(key);
    map.set(key, { ...record });
  }
  while (map.size > MAX_CLIENT_FONT_STATUSES_PER_HOST) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
}

function findMatchingFontDescriptor(
  entry: FontDiagnosticDisplayEntry,
  descriptors: readonly Pick<
    FontDescriptor,
    "id" | "revision" | "name" | "faceName" | "faceIndex" | "kind"
  >[],
):
  | Pick<
      FontDescriptor,
      "id" | "revision" | "name" | "faceName" | "faceIndex" | "kind"
    >
  | undefined {
  const exact = descriptors.find(
    (d) =>
      d.faceIndex === entry.faceIndex &&
      (d.name === entry.familyName ||
        (entry.faceName !== null && d.faceName === entry.faceName) ||
        (entry.faceName !== null && d.name === entry.faceName)),
  );
  if (exact) {
    return exact;
  }
  return descriptors.find(
    (d) =>
      d.name === entry.familyName ||
      (entry.faceName !== null &&
        (d.name === entry.faceName || d.faceName === entry.faceName)),
  );
}

/**
 * R4-L4: Merges server discovery diagnostics (`"discovered"` / `"bundled"` /
 * `"skipped"` / `"fallback"` / `"error"`) with recorded client renderer load
 * statuses keyed by `(id, revision)`, preserving sticky client errors/fallbacks
 * across Refresh Diagnostics until that exact `(id, revision)` actually loads!
 */
export function mergeFontDiagnosticsWithClientStatus(
  hostId: string,
  discoveryEntries: readonly FontDiagnosticDisplayEntry[],
  descriptors: readonly Pick<
    FontDescriptor,
    "id" | "revision" | "name" | "faceName" | "faceIndex" | "kind"
  >[] = [],
): FontDiagnosticDisplayEntry[] {
  const normalizedHostId = hostId.trim() || "default";
  const clientMap = clientFontStatusesByHost.get(normalizedHostId);
  if (!clientMap || clientMap.size === 0) {
    return discoveryEntries.map((item) => ({ ...item }));
  }

  const matchedClientKeys = new Set<string>();
  const merged = discoveryEntries.map((entry): FontDiagnosticDisplayEntry => {
    if (entry.status === "error" || entry.status === "skipped") {
      return { ...entry };
    }
    const descriptor = findMatchingFontDescriptor(entry, descriptors);
    if (!descriptor) {
      return { ...entry };
    }
    const key = clientFontStatusKey(descriptor.id, descriptor.revision);
    const clientRec = clientMap.get(key);
    if (!clientRec) {
      return { ...entry };
    }
    matchedClientKeys.add(key);
    return {
      ...entry,
      status: clientRec.status,
      reason: clientRec.reason ?? entry.reason,
    };
  });

  // Surface any sticky client load errors for active descriptors that didn't
  // match a server diagnostic row directly.
  for (const descriptor of descriptors) {
    const key = clientFontStatusKey(descriptor.id, descriptor.revision);
    if (matchedClientKeys.has(key)) {
      continue;
    }
    const clientRec = clientMap.get(key);
    if (clientRec && (clientRec.status === "error" || clientRec.status === "fallback")) {
      merged.push({
        slot: descriptor.kind ?? "client",
        familyName: descriptor.name,
        faceName: descriptor.faceName,
        filePath: "",
        faceIndex: descriptor.faceIndex,
        fileSizeBytes: 0,
        deliveredSizeBytes: 0,
        sourceFormat: "none",
        status: clientRec.status,
        reason: clientRec.reason,
      });
    }
  }
  return merged;
}

export function publishFontDiagnostics(
  hostId: string,
  entries: readonly FontDiagnosticDisplayEntry[],
  descriptors?: readonly Pick<
    FontDescriptor,
    "id" | "revision" | "name" | "faceName" | "faceIndex" | "kind"
  >[],
): void {
  const normalizedHostId = hostId.trim() || "default";
  const snapshot =
    descriptors !== undefined
      ? mergeFontDiagnosticsWithClientStatus(
          normalizedHostId,
          entries,
          descriptors,
        )
      : entries.map((item) => ({ ...item }));
  fontDiagnosticsByHost.set(normalizedHostId, snapshot);
  latestFontDiagnosticsHostId = normalizedHostId;
  for (const listener of [...fontDiagnosticsListeners]) {
    try {
      listener(snapshot, normalizedHostId);
    } catch {
      // Isolate diagnostics subscriber errors.
    }
  }
}

export function getFontDiagnosticsSnapshot(
  hostId?: string,
): readonly FontDiagnosticDisplayEntry[] {
  const key = (hostId ?? latestFontDiagnosticsHostId).trim() || "default";
  return fontDiagnosticsByHost.get(key) ?? [];
}

export function subscribeFontDiagnostics(
  listener: (
    entries: readonly FontDiagnosticDisplayEntry[],
    hostId: string,
  ) => void,
): () => void {
  fontDiagnosticsListeners.add(listener);
  return () => {
    fontDiagnosticsListeners.delete(listener);
  };
}

export function clearFontDiagnosticsForTests(): void {
  fontDiagnosticsByHost.clear();
  clientFontStatusesByHost.clear();
  fontDiagnosticsListeners.clear();
  latestFontDiagnosticsHostId = "";
}

export function subscribePendingClientLaunch(
  workspaceId: string,
  listener: (launch: LeasedPendingClientLaunch) => void,
): () => void {
  let set = pendingClientLaunchListeners.get(workspaceId);
  if (!set) {
    set = new Set<(launch: LeasedPendingClientLaunch) => void>();
    pendingClientLaunchListeners.set(workspaceId, set);
  }
  set.add(listener);
  return () => {
    const current = pendingClientLaunchListeners.get(workspaceId);
    if (!current) {
      return;
    }
    current.delete(listener);
    if (current.size === 0) {
      pendingClientLaunchListeners.delete(workspaceId);
    }
  };
}

export type DraftFieldKey =
  | "scrollbackMb"
  | "customThemeText"
  | "fontFamily"
  | "fontSize"
  | "customFontPath"
  | "cjkFontFamily"
  | "defaultShell"
  | "tmuxSessionPrefix";

export type DirtyFieldBases = Partial<Record<DraftFieldKey, string>>;
export type ConflictedFields = Partial<Record<DraftFieldKey, string>>;

const DRAFT_FIELD_KEYS: readonly DraftFieldKey[] = [
  "scrollbackMb",
  "customThemeText",
  "fontFamily",
  "fontSize",
  "customFontPath",
  "cjkFontFamily",
  "defaultShell",
  "tmuxSessionPrefix",
];

export interface SettingsTextDraft {
  readonly scrollbackMb: string;
  readonly customThemeText: string;
  readonly fontFamily: string;
  readonly fontSize: string;
  readonly customFontPath: string;
  readonly cjkFontFamily: string;
  readonly defaultShell: string;
  readonly tmuxSessionPrefix: string;
}

export type SettingsSnapshotLike =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: string }
  | {
      readonly status: "invalid";
      readonly error: string;
      readonly revision: string;
    }
  | {
      readonly status: "ready";
      readonly values: GhosttySettings;
      readonly revision: string;
    };

export type ReloadEffectDecision =
  | { readonly action: "noop" }
  | {
      readonly action: "apply_reload";
      readonly values: GhosttySettings;
      readonly revision: string;
    }
  | { readonly action: "reload_failed" };

export interface ReloadCoordinator {
  beginReload(): void;
  markReloadResolved(): number;
  markReloadRejected(): void;
  isReloading(): boolean;
  consumePostReloadEffect(
    completedGen: number,
    state: SettingsSnapshotLike,
  ): ReloadEffectDecision;
}

/**
 * R3-M6: Post-resolve reload coordinator.
 * Never arms draft clearing before settings.reload() settles (preventing premature
 * draft wipe while Paseo's useSettings keeps cached status === "ready" visible during
 * fetch). Only consumes a post-resolve token after reload() resolves: applies fresh
 * ready values (even on identical revision) or reports failure while preserving drafts.
 */
export function createReloadCoordinator(): ReloadCoordinator {
  let reloading = false;
  let completedGen = 0;
  let appliedGen = 0;

  return {
    beginReload(): void {
      reloading = true;
    },
    markReloadResolved(): number {
      reloading = false;
      completedGen += 1;
      return completedGen;
    },
    markReloadRejected(): void {
      reloading = false;
    },
    isReloading(): boolean {
      return reloading;
    },
    consumePostReloadEffect(
      targetGen: number,
      state: SettingsSnapshotLike,
    ): ReloadEffectDecision {
      if (reloading || targetGen <= appliedGen) {
        return { action: "noop" };
      }
      if (state.status === "loading") {
        return { action: "noop" };
      }
      appliedGen = targetGen;
      if (state.status === "ready") {
        return {
          action: "apply_reload",
          values: state.values,
          revision: state.revision,
        };
      }
      return { action: "reload_failed" };
    },
  };
}

export function createTextDraft(values: GhosttySettings): SettingsTextDraft {
  return {
    scrollbackMb: String(values.scrollbackMb),
    customThemeText: values.customThemeText,
    fontFamily: values.fontFamily,
    fontSize: String(values.fontSize),
    customFontPath: values.customFontPath,
    cjkFontFamily: values.cjkFontFamily,
    defaultShell: values.defaultShell,
    tmuxSessionPrefix: values.tmuxSessionPrefix,
  };
}

/**
 * Pure field-level conflict detector: compares each dirty field's original
 * server base value against the incoming remote server draft.
 */
export function detectSettingsFieldConflicts(
  dirtyFieldBases: DirtyFieldBases,
  serverDraft: SettingsTextDraft,
): ConflictedFields {
  const conflicts: ConflictedFields = {};
  for (const field of DRAFT_FIELD_KEYS) {
    const baseValue = dirtyFieldBases[field];
    if (baseValue !== undefined && serverDraft[field] !== baseValue) {
      conflicts[field] = serverDraft[field];
    }
  }
  return conflicts;
}

function isFieldDifferentFromServer(
  field: DraftFieldKey,
  draftValue: string,
  serverDraft: SettingsTextDraft,
): boolean {
  if (field === "scrollbackMb" || field === "fontSize") {
    return draftValue.trim() !== serverDraft[field];
  }
  return draftValue !== serverDraft[field];
}

function parseBoundedInt(
  raw: string,
  min: number,
  max: number,
): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return null;
  }
  return parsed;
}

function formatCompactByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${Math.round(bytes)} B`;
}

export function GhosttySettingsScreen({ host, theme }: PluginSurfaceProps) {
  const { locale, t } = useGhosttyTranslation();
  const settings = useSettings(ghosttySettings);
  const listFonts = useRpc(listFontsRpc);
  const hostId = host?.id ?? "default";

  const latestSettingsRef = useRef<SettingsSnapshotLike>(settings);
  latestSettingsRef.current = settings;

  const readyValues = settings.status === "ready" ? settings.values : null;
  const readyRevision = settings.status === "ready" ? settings.revision : null;

  const [draft, setDraft] = useState<SettingsTextDraft>(() =>
    createTextDraft(readyValues ?? DEFAULT_GHOSTTY_SETTINGS),
  );
  const [dirtyFieldBases, setDirtyFieldBases] = useState<DirtyFieldBases>({});
  const dirtyFieldBasesRef = useRef<DirtyFieldBases>(dirtyFieldBases);
  dirtyFieldBasesRef.current = dirtyFieldBases;

  const [conflictedFields, setConflictedFields] = useState<ConflictedFields>(
    {},
  );
  const conflictedFieldsRef = useRef<ConflictedFields>(conflictedFields);
  conflictedFieldsRef.current = conflictedFields;

  const [acknowledgedConflictRevision, setAcknowledgedConflictRevision] =
    useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [reloading, setReloading] = useState<boolean>(false);
  const [reloadCompletedGen, setReloadCompletedGen] = useState<number>(0);
  const [fontDiagnostics, setFontDiagnostics] = useState<
    readonly FontDiagnosticDisplayEntry[]
  >(() => getFontDiagnosticsSnapshot(hostId));
  const [refreshingDiagnostics, setRefreshingDiagnostics] =
    useState<boolean>(false);

  const reloadCoordinatorRef = useRef<ReloadCoordinator>(
    createReloadCoordinator(),
  );

  const scrollbackInputRef = useRef<SettingsInputHandle | null>(null);
  const customThemeInputRef = useRef<SettingsInputHandle | null>(null);
  const fontFamilyInputRef = useRef<SettingsInputHandle | null>(null);
  const fontSizeInputRef = useRef<SettingsInputHandle | null>(null);
  const customFontPathInputRef = useRef<SettingsInputHandle | null>(null);
  const cjkFontFamilyInputRef = useRef<SettingsInputHandle | null>(null);
  const defaultShellInputRef = useRef<SettingsInputHandle | null>(null);
  const tmuxPrefixInputRef = useRef<SettingsInputHandle | null>(null);

  const baseRevisionRef = useRef<string | null>(null);
  const lastSaveErrorRef = useRef<string | null>(null);

  useEffect(() => {
    setFontDiagnostics(getFontDiagnosticsSnapshot(hostId));
    return subscribeFontDiagnostics((entries, updatedHostId) => {
      if (updatedHostId === hostId || hostId === "default") {
        setFontDiagnostics(entries);
      }
    });
  }, [hostId]);

  const getInputHandle = useCallback(
    (field: DraftFieldKey): SettingsInputHandle | null => {
      switch (field) {
        case "scrollbackMb":
          return scrollbackInputRef.current;
        case "customThemeText":
          return customThemeInputRef.current;
        case "fontFamily":
          return fontFamilyInputRef.current;
        case "fontSize":
          return fontSizeInputRef.current;
        case "customFontPath":
          return customFontPathInputRef.current;
        case "cjkFontFamily":
          return cjkFontFamilyInputRef.current;
        case "defaultShell":
          return defaultShellInputRef.current;
        case "tmuxSessionPrefix":
          return tmuxPrefixInputRef.current;
      }
    },
    [],
  );

  const syncAllInputsToDraft = useCallback(
    (nextDraft: SettingsTextDraft) => {
      setDraft(nextDraft);
      for (const field of DRAFT_FIELD_KEYS) {
        getInputHandle(field)?.replaceText(nextDraft[field]);
      }
    },
    [getInputHandle],
  );

  const clearDirtyAndConflicts = useCallback(() => {
    dirtyFieldBasesRef.current = {};
    conflictedFieldsRef.current = {};
    setDirtyFieldBases({});
    setConflictedFields({});
    setAcknowledgedConflictRevision(null);
  }, []);

  /**
   * R3-M6 + R2-M7: Post-resolve reload commit + remote revision conflict sync.
   * - While settings.reload() is in flight, cached status === "ready" renders
   *   NEVER clear drafts because reloadCompletedGen only increments AFTER reload() resolves.
   * - After reload() resolves, applies fresh ready values (even on identical revision)
   *   and clears dirty/conflict state, or keeps drafts intact on error/invalid.
   * - On remote revision changes, syncs non-dirty fields and flags per-field conflicts.
   */
  useEffect(() => {
    const reloadDecision =
      reloadCoordinatorRef.current.consumePostReloadEffect(
        reloadCompletedGen,
        latestSettingsRef.current,
      );

    if (reloadDecision.action === "apply_reload") {
      baseRevisionRef.current = reloadDecision.revision;
      setErrorMessage(null);
      clearDirtyAndConflicts();
      syncAllInputsToDraft(createTextDraft(reloadDecision.values));
      return;
    }

    if (reloadDecision.action === "reload_failed") {
      setErrorMessage(t("settings.reloadFailed"));
      return;
    }

    if (reloadCoordinatorRef.current.isReloading()) {
      return;
    }

    if (!readyValues || !readyRevision) {
      return;
    }
    if (baseRevisionRef.current === readyRevision) {
      return;
    }
    baseRevisionRef.current = readyRevision;
    setAcknowledgedConflictRevision(null);

    const serverDraft = createTextDraft(readyValues);
    const currentDirtyBases = dirtyFieldBasesRef.current;
    const nextConflicts = detectSettingsFieldConflicts(
      currentDirtyBases,
      serverDraft,
    );
    conflictedFieldsRef.current = nextConflicts;
    setConflictedFields(nextConflicts);

    setDraft((prev) => ({
      scrollbackMb:
        currentDirtyBases.scrollbackMb !== undefined
          ? prev.scrollbackMb
          : serverDraft.scrollbackMb,
      customThemeText:
        currentDirtyBases.customThemeText !== undefined
          ? prev.customThemeText
          : serverDraft.customThemeText,
      fontFamily:
        currentDirtyBases.fontFamily !== undefined
          ? prev.fontFamily
          : serverDraft.fontFamily,
      fontSize:
        currentDirtyBases.fontSize !== undefined
          ? prev.fontSize
          : serverDraft.fontSize,
      customFontPath:
        currentDirtyBases.customFontPath !== undefined
          ? prev.customFontPath
          : serverDraft.customFontPath,
      cjkFontFamily:
        currentDirtyBases.cjkFontFamily !== undefined
          ? prev.cjkFontFamily
          : serverDraft.cjkFontFamily,
      defaultShell:
        currentDirtyBases.defaultShell !== undefined
          ? prev.defaultShell
          : serverDraft.defaultShell,
      tmuxSessionPrefix:
        currentDirtyBases.tmuxSessionPrefix !== undefined
          ? prev.tmuxSessionPrefix
          : serverDraft.tmuxSessionPrefix,
    }));

    for (const field of DRAFT_FIELD_KEYS) {
      if (currentDirtyBases[field] === undefined) {
        getInputHandle(field)?.replaceText(serverDraft[field]);
      }
    }
  }, [
    clearDirtyAndConflicts,
    getInputHandle,
    readyRevision,
    readyValues,
    reloadCompletedGen,
    settings.status,
    syncAllInputsToDraft,
    t,
  ]);

  useEffect(() => {
    if (settings.saveError && settings.saveError !== lastSaveErrorRef.current) {
      lastSaveErrorRef.current = settings.saveError;
      setErrorMessage(t("settings.saveFailed", { error: settings.saveError }));
    } else if (!settings.saveError) {
      lastSaveErrorRef.current = null;
    }
  }, [settings.saveError, t]);

  const handleDraftChange = useCallback(
    (field: DraftFieldKey, text: string) => {
      setDraft((prev) => ({ ...prev, [field]: text }));
      setAcknowledgedConflictRevision(null);

      const serverDraft = readyValues ? createTextDraft(readyValues) : null;
      const nextBases: DirtyFieldBases = { ...dirtyFieldBasesRef.current };
      const nextConflicts: ConflictedFields = {
        ...conflictedFieldsRef.current,
      };

      if (
        serverDraft &&
        !isFieldDifferentFromServer(field, text, serverDraft)
      ) {
        delete nextBases[field];
        delete nextConflicts[field];
      } else if (nextBases[field] === undefined) {
        nextBases[field] = serverDraft ? serverDraft[field] : "";
      }

      dirtyFieldBasesRef.current = nextBases;
      conflictedFieldsRef.current = nextConflicts;
      setDirtyFieldBases(nextBases);
      setConflictedFields(nextConflicts);
    },
    [readyValues],
  );

  const parsedScrollbackMb = useMemo(
    () => parseBoundedInt(draft.scrollbackMb, 1, 100),
    [draft.scrollbackMb],
  );
  const parsedFontSize = useMemo(
    () => parseBoundedInt(draft.fontSize, 8, 36),
    [draft.fontSize],
  );

  const scrollbackValidationError =
    parsedScrollbackMb === null
      ? t("settings.fields.scrollbackMb.hint")
      : null;
  const fontSizeValidationError =
    parsedFontSize === null ? t("settings.fields.fontSize.hint") : null;
  const hasValidationErrors =
    scrollbackValidationError !== null || fontSizeValidationError !== null;

  const dirtyKeys = Object.keys(dirtyFieldBases) as DraftFieldKey[];
  const isDirty = dirtyKeys.length > 0;
  const conflictKeys = Object.keys(conflictedFields) as DraftFieldKey[];
  const hasConflicts = conflictKeys.length > 0;
  const conflictAcknowledged =
    hasConflicts &&
    readyRevision !== null &&
    acknowledgedConflictRevision === readyRevision;

  const getFieldError = (
    field: DraftFieldKey,
    validationError?: string | null,
  ): string | null => {
    if (validationError) {
      return validationError;
    }
    const conflictServerValue = conflictedFields[field];
    if (conflictServerValue !== undefined) {
      return t("settings.fieldConflict", { serverValue: conflictServerValue });
    }
    return null;
  };

  const rendererOptions = useMemo(
    () =>
      [
        {
          value: "auto" as const,
          label: t("settings.fields.renderer.auto"),
        },
        {
          value: "webgpu" as const,
          label: t("settings.fields.renderer.webgpu"),
        },
        {
          value: "webgl2" as const,
          label: t("settings.fields.renderer.webgl2"),
        },
      ] as const,
    [t],
  );

  const themeModeOptions = useMemo(
    () =>
      [
        {
          value: "paseo" as const,
          label: t("settings.fields.themeMode.paseo"),
        },
        {
          value: "builtin" as const,
          label: t("settings.fields.themeMode.builtin"),
        },
        {
          value: "custom" as const,
          label: t("settings.fields.themeMode.custom"),
        },
      ] as const,
    [t],
  );

  const builtinThemeOptions = useMemo(() => {
    const base = CURATED_GHOSTTY_THEMES.map((name) => ({
      value: name as string,
      label: name as string,
    }));
    if (
      readyValues &&
      readyValues.builtinTheme &&
      !base.some((option) => option.value === readyValues.builtinTheme)
    ) {
      base.push({
        value: readyValues.builtinTheme,
        label: readyValues.builtinTheme,
      });
    }
    return base;
  }, [readyValues]);

  const persistValidated = useCallback(
    async (candidate: GhosttySettings): Promise<GhosttySettings | null> => {
      if (!readyRevision) {
        return null;
      }
      const parsed = GhosttySettingsSchema.safeParse(candidate);
      if (!parsed.success) {
        const message =
          parsed.error.issues[0]?.message ?? t("settings.validationError");
        setErrorMessage(t("settings.saveFailed", { error: message }));
        return null;
      }
      setErrorMessage(null);
      const ok = await settings.save(parsed.data, readyRevision);
      if (!ok) {
        return null;
      }
      return parsed.data;
    },
    [readyRevision, settings, t],
  );

  const handlePatchImmediate = useCallback(
    (patch: Partial<GhosttySettings>) => {
      if (!readyValues || settings.saving || reloading) {
        return;
      }
      void persistValidated({
        ...readyValues,
        ...patch,
      });
    },
    [persistValidated, readyValues, reloading, settings.saving],
  );

  const handleToggleTakeoverFromHost = useCallback(async (): Promise<boolean> => {
    if (!readyValues || settings.saving || reloading) {
      return false;
    }
    const saved = await persistValidated({
      ...readyValues,
      useGhosttyForPaseoTerminal: !readyValues.useGhosttyForPaseoTerminal,
    });
    return saved !== null;
  }, [persistValidated, readyValues, reloading, settings.saving]);

  const handleToggleMinimalModeFromHost =
    useCallback(async (): Promise<boolean> => {
      if (!readyValues || settings.saving || reloading) {
        return false;
      }
      const saved = await persistValidated({
        ...readyValues,
        minimalMode: !readyValues.minimalMode,
      });
      return saved !== null;
    }, [persistValidated, readyValues, reloading, settings.saving]);

  useEffect(() => {
    if (!readyValues) {
      return;
    }
    publishGhosttyLauncherSettings(
      {
        useGhosttyForPaseoTerminal: readyValues.useGhosttyForPaseoTerminal,
        showHeaderLauncher: readyValues.showHeaderLauncher,
        minimalMode: readyValues.minimalMode,
      },
      handleToggleTakeoverFromHost,
      handleToggleMinimalModeFromHost,
    );
    return () => {
      unregisterTakeoverToggle(handleToggleTakeoverFromHost);
      unregisterMinimalModeToggle(handleToggleMinimalModeFromHost);
    };
  }, [
    handleToggleMinimalModeFromHost,
    handleToggleTakeoverFromHost,
    readyValues,
  ]);

  const handleSaveDrafts = useCallback(() => {
    const activeDirtyBases = dirtyFieldBasesRef.current;
    const activeDirtyKeys = Object.keys(activeDirtyBases) as DraftFieldKey[];
    if (
      !readyValues ||
      !readyRevision ||
      settings.saving ||
      reloading ||
      activeDirtyKeys.length === 0
    ) {
      return;
    }

    if (hasValidationErrors) {
      setErrorMessage(t("settings.validationError"));
      return;
    }

    const activeConflicts = conflictedFieldsRef.current;
    const activeConflictKeys = Object.keys(activeConflicts) as DraftFieldKey[];
    if (
      activeConflictKeys.length > 0 &&
      acknowledgedConflictRevision !== readyRevision
    ) {
      setAcknowledgedConflictRevision(readyRevision);
      return;
    }

    const candidate: GhosttySettings = {
      ...readyValues,
      ...(activeDirtyBases.scrollbackMb !== undefined &&
      parsedScrollbackMb !== null
        ? { scrollbackMb: parsedScrollbackMb }
        : {}),
      ...(activeDirtyBases.customThemeText !== undefined
        ? { customThemeText: draft.customThemeText }
        : {}),
      ...(activeDirtyBases.fontFamily !== undefined
        ? { fontFamily: draft.fontFamily }
        : {}),
      ...(activeDirtyBases.fontSize !== undefined && parsedFontSize !== null
        ? { fontSize: parsedFontSize }
        : {}),
      ...(activeDirtyBases.customFontPath !== undefined
        ? { customFontPath: draft.customFontPath }
        : {}),
      ...(activeDirtyBases.cjkFontFamily !== undefined
        ? { cjkFontFamily: draft.cjkFontFamily }
        : {}),
      ...(activeDirtyBases.defaultShell !== undefined
        ? { defaultShell: draft.defaultShell }
        : {}),
      ...(activeDirtyBases.tmuxSessionPrefix !== undefined
        ? { tmuxSessionPrefix: draft.tmuxSessionPrefix }
        : {}),
    };

    void persistValidated(candidate).then((saved) => {
      if (!saved) {
        return;
      }
      clearDirtyAndConflicts();
      syncAllInputsToDraft(createTextDraft(saved));
    });
  }, [
    acknowledgedConflictRevision,
    clearDirtyAndConflicts,
    draft,
    hasValidationErrors,
    parsedFontSize,
    parsedScrollbackMb,
    persistValidated,
    readyRevision,
    readyValues,
    reloading,
    settings.saving,
    syncAllInputsToDraft,
    t,
  ]);

  const handleReset = useCallback(async () => {
    if (settings.saving || reloading) {
      return;
    }
    setErrorMessage(null);
    const ok = await settings.reset();
    if (ok) {
      clearDirtyAndConflicts();
      syncAllInputsToDraft(createTextDraft(DEFAULT_GHOSTTY_SETTINGS));
    }
  }, [clearDirtyAndConflicts, reloading, settings, syncAllInputsToDraft]);

  /**
   * R3-M6: Safe Reload. Never arms draft clearing before settings.reload() resolves;
   * only increments reloadCompletedGen AFTER await settings.reload() finishes so the
   * post-fetch commit effect applies fresh ready values or preserves drafts on failure.
   */
  const handleReload = useCallback(async () => {
    if (reloading || settings.saving) {
      return;
    }
    reloadCoordinatorRef.current.beginReload();
    setReloading(true);
    try {
      await settings.reload();
      const nextCompletedGen =
        reloadCoordinatorRef.current.markReloadResolved();
      setReloadCompletedGen(nextCompletedGen);
    } catch {
      reloadCoordinatorRef.current.markReloadRejected();
      setErrorMessage(t("settings.reloadFailed"));
    } finally {
      setReloading(false);
    }
  }, [reloading, settings, t]);

  const handleRefreshDiagnostics = useCallback(async () => {
    if (refreshingDiagnostics) {
      return;
    }
    setRefreshingDiagnostics(true);
    setErrorMessage(null);
    try {
      const current = readyValues ?? DEFAULT_GHOSTTY_SETTINGS;
      const result = await listFonts({
        preferredFamily: current.fontFamily.trim() || undefined,
        preferredCjkFamily: current.cjkFontFamily.trim() || undefined,
      });
      const entries: readonly FontDiagnosticEntry[] = Array.isArray(
        result?.diagnostics,
      )
        ? result.diagnostics
        : [];
      const descriptors: readonly FontDescriptor[] = Array.isArray(
        result?.fonts,
      )
        ? result.fonts
        : [];
      const merged = mergeFontDiagnosticsWithClientStatus(
        hostId,
        entries,
        descriptors,
      );
      publishFontDiagnostics(hostId, entries, descriptors);
      setFontDiagnostics(merged);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setErrorMessage(message);
    } finally {
      setRefreshingDiagnostics(false);
    }
  }, [hostId, listFonts, readyValues, refreshingDiagnostics]);

  const cjkFontScaleOptions = useMemo(
    () => [
      { value: "0.90", label: "0.90" },
      { value: "0.95", label: "0.95" },
      { value: "1.00", label: t("settings.cjkFontScaleAuto") },
      { value: "1.05", label: "1.05" },
      { value: "1.10", label: "1.10" },
      { value: "1.15", label: "1.15" },
    ],
    [t],
  );

  const lineHeightOptions = useMemo(
    () => [
      { value: "1.00", label: "1.00" },
      { value: "1.05", label: "1.05" },
      { value: "1.10", label: "1.10" },
      { value: "1.15", label: "1.15" },
      { value: "1.20", label: "1.20" },
      { value: "1.30", label: "1.30" },
    ],
    [],
  );

  const cellWidthOptions = useMemo(
    () => [
      { value: "0.95", label: "0.95" },
      { value: "1.00", label: "1.00" },
      { value: "1.05", label: "1.05" },
      { value: "1.10", label: "1.10" },
    ],
    [],
  );

  const isChineseLocale = locale.toLowerCase().startsWith("zh");
  const saveActionLabel = conflictAcknowledged
    ? isChineseLocale
      ? "确认覆盖保存"
      : "Overwrite & save"
    : isChineseLocale
      ? "保存更改"
      : "Save changes";
  const saveCompactLabel = isChineseLocale ? "保存" : "Save";
  const unsavedNoticeLabel = isChineseLocale
    ? "文本或数值项有未保存的更改"
    : "Unsaved changes in text fields";

  if (settings.status === "loading") {
    return (
      <View
        style={[
          styles.loadingWrap,
          { backgroundColor: theme.colors.surface0 },
        ]}
      >
        <Loading />
      </View>
    );
  }

  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <ScrollView
        style={[styles.scroll, { backgroundColor: theme.colors.surface0 }]}
        contentContainerStyle={styles.contentContainer}
      >
        <SettingsSection title={t("settings.sections.rendering")}>
          <SettingsCard>
            <SettingsRow
              label={t("settings.fields.reload.label")}
              error={t("settings.loadError", { error: settings.error })}
            />
            <SettingsAction
              label={t("settings.fields.reload.label")}
              actionLabel={t("settings.fields.reload.action")}
              disabled={settings.saving || reloading}
              onPress={() => {
                void handleReload();
              }}
            />
            {settings.status === "invalid" ? (
              <SettingsAction
                label={t("settings.fields.reset.label")}
                hint={t("settings.fields.reset.hint")}
                actionLabel={t("settings.fields.reset.action")}
                disabled={settings.saving || reloading}
                onPress={() => {
                  void handleReset();
                }}
              />
            ) : null}
          </SettingsCard>
        </SettingsSection>
      </ScrollView>
    );
  }

  const values = settings.values;
  const appliesNextSessionHint = t("settings.appliesNextSessionHint");
  const showWarningState = hasValidationErrors || hasConflicts;
  const firstConflictServerValue = hasConflicts
    ? (conflictedFields[conflictKeys[0]] ?? "")
    : "";

  const saveTrailingPill = isDirty ? (
    <Pressable
      accessibilityRole="button"
      disabled={settings.saving || reloading}
      onPress={handleSaveDrafts}
      style={({ pressed }) => [
        styles.savePill,
        {
          backgroundColor: showWarningState
            ? theme.colors.statusWarning
            : theme.colors.accent,
          opacity: settings.saving || reloading ? 0.45 : pressed ? 0.85 : 1,
        },
      ]}
    >
      <Text
        style={[
          styles.savePillText,
          { color: theme.colors.accentForeground },
        ]}
      >
        {saveCompactLabel}
      </Text>
    </Pressable>
  ) : undefined;

  return (
    <ScrollView
      style={[styles.scroll, { backgroundColor: theme.colors.surface0 }]}
      contentContainerStyle={styles.contentContainer}
      keyboardShouldPersistTaps="handled"
    >
      {settings.saveError ? (
        <SettingsCard>
          <SettingsAction
            label={t("settings.fields.reload.label")}
            error={t("settings.saveFailed", { error: settings.saveError })}
            actionLabel={t("settings.fields.reload.action")}
            disabled={settings.saving || reloading}
            onPress={() => {
              void handleReload();
            }}
          />
        </SettingsCard>
      ) : errorMessage ? (
        <View
          style={[
            styles.saveBar,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.statusDanger,
            },
          ]}
        >
          <Text
            style={[
              styles.saveBarText,
              { color: theme.colors.statusDanger },
            ]}
          >
            {errorMessage}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss error"
            onPress={() => setErrorMessage(null)}
            style={({ pressed }) => [
              styles.saveBarSecondaryButton,
              {
                borderColor: theme.colors.border,
                backgroundColor: pressed
                  ? theme.colors.surface0
                  : theme.colors.surface2,
              },
            ]}
          >
            <Text
              style={[
                styles.saveBarButtonText,
                { color: theme.colors.foreground },
              ]}
            >
              ×
            </Text>
          </Pressable>
        </View>
      ) : null}

      <SettingsSection
        title={isChineseLocale ? "Paseo 集成" : "Paseo Integration"}
        trailing={saveTrailingPill}
      >
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.minimalMode")}
            hint={t("settings.minimalModeDesc")}
            value={values.minimalMode}
            disabled={settings.saving || reloading}
            onValueChange={(minimalMode) =>
              handlePatchImmediate({ minimalMode })
            }
          />
          <SettingsSwitch
            label={t("settings.useGhosttyForPaseoTerminal")}
            hint={t("settings.useGhosttyForPaseoTerminalDesc")}
            value={values.useGhosttyForPaseoTerminal}
            disabled={settings.saving || reloading}
            onValueChange={(useGhosttyForPaseoTerminal) =>
              handlePatchImmediate({ useGhosttyForPaseoTerminal })
            }
          />
          <SettingsSwitch
            label={t("settings.showHeaderLauncher")}
            hint={t("settings.showHeaderLauncherDesc")}
            value={values.showHeaderLauncher}
            disabled={settings.saving || reloading}
            onValueChange={(showHeaderLauncher) =>
              handlePatchImmediate({ showHeaderLauncher })
            }
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sections.rendering")}>
        <SettingsCard>
          <SettingsSelect<GhosttyRenderer>
            label={t("settings.fields.renderer.label")}
            hint={`${t("settings.fields.renderer.hint")} ${appliesNextSessionHint}`}
            value={values.renderer}
            options={rendererOptions}
            disabled={settings.saving || reloading}
            onValueChange={(renderer) => handlePatchImmediate({ renderer })}
          />
          <SettingsSwitch
            label={t("settings.fields.ligatures.label")}
            hint={t("settings.fields.ligatures.hint")}
            value={values.ligatures}
            disabled={settings.saving || reloading}
            onValueChange={(ligatures) => handlePatchImmediate({ ligatures })}
          />
          <SettingsSwitch
            label={t("settings.fields.fontHinting.label")}
            hint={t("settings.fields.fontHinting.hint")}
            value={values.fontHinting}
            disabled={settings.saving || reloading}
            onValueChange={(fontHinting) =>
              handlePatchImmediate({ fontHinting })
            }
          />
          <SettingsSwitch
            label={t("settings.fields.showResizeOverlay.label")}
            hint={`${t("settings.fields.showResizeOverlay.hint")} ${appliesNextSessionHint}`}
            value={values.showResizeOverlay}
            disabled={settings.saving || reloading}
            onValueChange={(showResizeOverlay) =>
              handlePatchImmediate({ showResizeOverlay })
            }
          />
          <SettingsInput
            ref={scrollbackInputRef}
            label={t("settings.fields.scrollbackMb.label")}
            hint={`${t("settings.fields.scrollbackMb.hint")} ${appliesNextSessionHint}`}
            error={getFieldError("scrollbackMb", scrollbackValidationError)}
            initialValue={draft.scrollbackMb}
            placeholder="10"
            disabled={settings.saving || reloading}
            onChangeText={(text) => handleDraftChange("scrollbackMb", text)}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sections.appearance")}>
        <SettingsCard>
          <SettingsSelect<GhosttyThemeMode>
            label={t("settings.fields.themeMode.label")}
            hint={t("settings.fields.themeMode.hint")}
            value={values.themeMode}
            options={themeModeOptions}
            disabled={settings.saving || reloading}
            onValueChange={(themeMode) => handlePatchImmediate({ themeMode })}
          />
          <SettingsSelect<string>
            label={t("settings.fields.builtinTheme.label")}
            hint={t("settings.fields.builtinTheme.hint")}
            value={values.builtinTheme}
            options={builtinThemeOptions}
            disabled={
              settings.saving || reloading || values.themeMode !== "builtin"
            }
            onValueChange={(builtinTheme) =>
              handlePatchImmediate({ builtinTheme })
            }
          />
          {values.themeMode === "custom" ? (
            <SettingsInput
              ref={customThemeInputRef}
              label={t("settings.fields.customThemeText.label")}
              hint={t("settings.fields.customThemeText.hint")}
              error={getFieldError("customThemeText")}
              initialValue={draft.customThemeText}
              placeholder={t("settings.fields.customThemeText.placeholder")}
              disabled={settings.saving || reloading}
              onChangeText={(text) =>
                handleDraftChange("customThemeText", text)
              }
            />
          ) : null}
          <SettingsInput
            ref={fontFamilyInputRef}
            label={t("settings.fields.fontFamily.label")}
            hint={t("settings.fields.fontFamily.hint")}
            error={getFieldError("fontFamily")}
            initialValue={draft.fontFamily}
            placeholder={t("settings.fields.fontFamily.placeholder")}
            disabled={settings.saving || reloading}
            onChangeText={(text) => handleDraftChange("fontFamily", text)}
          />
          <SettingsInput
            ref={fontSizeInputRef}
            label={t("settings.fields.fontSize.label")}
            hint={t("settings.fields.fontSize.hint")}
            error={getFieldError("fontSize", fontSizeValidationError)}
            initialValue={draft.fontSize}
            placeholder="14"
            disabled={settings.saving || reloading}
            onChangeText={(text) => handleDraftChange("fontSize", text)}
          />
          <SettingsInput
            ref={customFontPathInputRef}
            label={t("settings.fields.customFontPath.label")}
            hint={t("settings.fields.customFontPath.hint")}
            error={getFieldError("customFontPath")}
            initialValue={draft.customFontPath}
            placeholder={t("settings.fields.customFontPath.placeholder")}
            disabled={settings.saving || reloading}
            onChangeText={(text) => handleDraftChange("customFontPath", text)}
          />
          <SettingsInput
            ref={cjkFontFamilyInputRef}
            label={t("settings.cjkFontFamily")}
            hint={t("settings.cjkFontFamilyHint")}
            error={getFieldError("cjkFontFamily")}
            initialValue={draft.cjkFontFamily}
            placeholder={t("settings.cjkFontFamilyPlaceholder")}
            disabled={settings.saving || reloading}
            onChangeText={(text) => handleDraftChange("cjkFontFamily", text)}
          />
          <SettingsSelect<string>
            label={t("settings.cjkFontScale")}
            hint={appliesNextSessionHint}
            value={values.cjkFontScale.toFixed(2)}
            options={cjkFontScaleOptions}
            disabled={settings.saving || reloading}
            onValueChange={(next) => {
              const parsed = Number.parseFloat(next);
              if (Number.isFinite(parsed)) {
                handlePatchImmediate({ cjkFontScale: parsed });
              }
            }}
          />
          <SettingsSelect<string>
            label={t("settings.lineHeight")}
            value={values.lineHeight.toFixed(2)}
            options={lineHeightOptions}
            disabled={settings.saving || reloading}
            onValueChange={(next) => {
              const parsed = Number.parseFloat(next);
              if (Number.isFinite(parsed)) {
                handlePatchImmediate({ lineHeight: parsed });
              }
            }}
          />
          <SettingsSelect<string>
            label={t("settings.cellWidth")}
            value={values.cellWidth.toFixed(2)}
            options={cellWidthOptions}
            disabled={settings.saving || reloading}
            onValueChange={(next) => {
              const parsed = Number.parseFloat(next);
              if (Number.isFinite(parsed)) {
                handlePatchImmediate({ cellWidth: parsed });
              }
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.fontDiagnosticsTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("settings.fontDiagnosticsTitle")}
            hint={t("settings.fontDiagnosticsDescription")}
            actionLabel={t("settings.fontDiagnosticsRefresh")}
            disabled={refreshingDiagnostics}
            onPress={() => {
              void handleRefreshDiagnostics();
            }}
          />
          {fontDiagnostics.length === 0 ? (
            <View style={styles.diagEmptyRow}>
              <Text
                style={[
                  styles.diagMetaText,
                  { color: theme.colors.foregroundMuted },
                ]}
              >
                {t("settings.fontDiagnosticsEmpty")}
              </Text>
            </View>
          ) : (
            <View style={styles.diagList}>
              {fontDiagnostics.map((entry, idx) => {
                const statusColor =
                  entry.status === "loaded" || entry.status === "bundled"
                    ? theme.colors.statusSuccess
                    : entry.status === "discovered"
                      ? theme.colors.accent
                      : entry.status === "error"
                        ? theme.colors.statusDanger
                        : theme.colors.statusWarning;
                const faceLabel = entry.faceName
                  ? `${entry.familyName} (${entry.faceName} #${entry.faceIndex})`
                  : `${entry.familyName} (#${entry.faceIndex})`;
                const sizeLabel =
                  entry.fileSizeBytes > 0 &&
                  entry.deliveredSizeBytes > 0 &&
                  entry.fileSizeBytes !== entry.deliveredSizeBytes
                    ? `${formatCompactByteSize(entry.fileSizeBytes)} -> ${formatCompactByteSize(entry.deliveredSizeBytes)}`
                    : formatCompactByteSize(
                        entry.deliveredSizeBytes || entry.fileSizeBytes,
                      );
                return (
                  <View
                    key={`${entry.slot}-${entry.familyName}-${entry.faceIndex}-${idx}`}
                    style={[
                      styles.diagItem,
                      { borderTopColor: theme.colors.border },
                    ]}
                  >
                    <View style={styles.diagHeaderRow}>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.diagTitleText,
                          { color: theme.colors.foreground },
                        ]}
                      >
                        {`${entry.slot}: ${faceLabel}`}
                      </Text>
                      <Text
                        style={[styles.diagStatusBadge, { color: statusColor }]}
                      >
                        {`${entry.status} · ${entry.sourceFormat}`}
                      </Text>
                    </View>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.diagMetaText,
                        { color: theme.colors.foregroundMuted },
                      ]}
                    >
                      {`${t("settings.fontDiagnosticsSize")}: ${sizeLabel}${entry.filePath ? ` · ${entry.filePath}` : ""}`}
                    </Text>
                    {entry.reason ? (
                      <Text
                        numberOfLines={2}
                        style={[
                          styles.diagMetaText,
                          {
                            color:
                              entry.status === "error"
                                ? theme.colors.statusDanger
                                : theme.colors.foregroundMuted,
                          },
                        ]}
                      >
                        {entry.reason}
                      </Text>
                    ) : null}
                  </View>
                );
              })}
            </View>
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sections.shell")}>
        <SettingsCard>
          <SettingsInput
            ref={defaultShellInputRef}
            label={t("settings.fields.defaultShell.label")}
            hint={t("settings.fields.defaultShell.hint")}
            error={getFieldError("defaultShell")}
            initialValue={draft.defaultShell}
            placeholder={t("settings.fields.defaultShell.placeholder")}
            disabled={settings.saving || reloading}
            onChangeText={(text) => handleDraftChange("defaultShell", text)}
          />
          <SettingsSwitch
            label={t("settings.fields.tmuxAutoAttach.label")}
            hint={t("settings.fields.tmuxAutoAttach.hint")}
            value={values.tmuxAutoAttach}
            disabled={settings.saving || reloading}
            onValueChange={(tmuxAutoAttach) =>
              handlePatchImmediate({ tmuxAutoAttach })
            }
          />
          <SettingsInput
            ref={tmuxPrefixInputRef}
            label={t("settings.fields.tmuxSessionPrefix.label")}
            hint={t("settings.fields.tmuxSessionPrefix.hint")}
            error={getFieldError("tmuxSessionPrefix")}
            initialValue={draft.tmuxSessionPrefix}
            placeholder={t("settings.fields.tmuxSessionPrefix.placeholder")}
            disabled={settings.saving || reloading}
            onChangeText={(text) =>
              handleDraftChange("tmuxSessionPrefix", text)
            }
          />
          <SettingsSwitch
            label={t("settings.fields.macOptionIsMeta.label")}
            hint={t("settings.fields.macOptionIsMeta.hint")}
            value={values.macOptionIsMeta}
            disabled={settings.saving || reloading}
            onValueChange={(macOptionIsMeta) =>
              handlePatchImmediate({ macOptionIsMeta })
            }
          />
          <SettingsAction
            label={t("settings.fields.reset.label")}
            hint={t("settings.fields.reset.hint")}
            actionLabel={t("settings.fields.reset.action")}
            disabled={settings.saving || reloading}
            onPress={() => {
              void handleReset();
            }}
          />
        </SettingsCard>
      </SettingsSection>

      {isDirty ? (
        <View
          style={[
            styles.saveBar,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: showWarningState
                ? theme.colors.statusWarning
                : theme.colors.border,
            },
          ]}
        >
          <Text
            style={[
              styles.saveBarText,
              {
                color: showWarningState
                  ? theme.colors.statusWarning
                  : theme.colors.foregroundMuted,
              },
            ]}
          >
            {hasValidationErrors
              ? t("settings.validationError")
              : hasConflicts
                ? t("settings.fieldConflict", {
                    serverValue: firstConflictServerValue,
                  })
                : unsavedNoticeLabel}
          </Text>
          <View style={styles.saveBarActions}>
            {hasConflicts ? (
              <Pressable
                accessibilityRole="button"
                disabled={settings.saving || reloading}
                onPress={() => {
                  void handleReload();
                }}
                style={({ pressed }) => [
                  styles.saveBarSecondaryButton,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: pressed
                      ? theme.colors.surface0
                      : theme.colors.surface2,
                    opacity: settings.saving || reloading ? 0.45 : 1,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.saveBarButtonText,
                    { color: theme.colors.foreground },
                  ]}
                >
                  {t("settings.fields.reload.action")}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              disabled={settings.saving || reloading}
              onPress={handleSaveDrafts}
              style={({ pressed }) => [
                styles.saveBarButton,
                {
                  backgroundColor: showWarningState
                    ? theme.colors.statusWarning
                    : theme.colors.accent,
                  opacity:
                    settings.saving || reloading ? 0.45 : pressed ? 0.85 : 1,
                },
              ]}
            >
              <Text
                style={[
                  styles.saveBarButtonText,
                  { color: theme.colors.accentForeground },
                ]}
              >
                {saveActionLabel}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  loadingWrap: {
    flex: 1,
  },
  scroll: {
    flex: 1,
  },
  contentContainer: {
    padding: 16,
    gap: 20,
    paddingBottom: 32,
  },
  savePill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  savePillText: {
    fontSize: 12,
    fontWeight: "600",
  },
  saveBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  saveBarText: {
    fontSize: 12,
    flex: 1,
  },
  saveBarActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  saveBarSecondaryButton: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 7,
    borderWidth: 1,
  },
  saveBarButton: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 7,
  },
  saveBarButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  diagEmptyRow: {
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  diagList: {
    paddingBottom: 6,
  },
  diagItem: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderTopWidth: 1,
    gap: 3,
  },
  diagHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  diagTitleText: {
    fontSize: 12,
    fontWeight: "600",
    fontFamily: "monospace",
    flex: 1,
  },
  diagStatusBadge: {
    fontSize: 11,
    fontWeight: "600",
    fontFamily: "monospace",
  },
  diagMetaText: {
    fontSize: 11,
    fontFamily: "monospace",
  },
});
