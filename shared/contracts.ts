import {
  defineRpc,
  defineSettings,
  defineSubscription,
  type RpcInput,
  type RpcOutput,
  type SubscriptionEvent,
  type SubscriptionInput,
} from "@getpaseo/plugin";
import { z } from "zod";

export const STREAM_ERROR_OFFSET_GAP_PREFIX = "ERR_OFFSET_GAP:";
export const STREAM_ERROR_OVERFLOW_PREFIX = "ERR_BACKPRESSURE_OVERFLOW:";

export interface StreamRecoveryError {
  readonly kind: "offset_gap" | "overflow";
  readonly nextOffset: number;
}

export function formatStreamRecoveryError(
  kind: "offset_gap" | "overflow",
  nextOffset: number,
): string {
  const safeOffset =
    Number.isSafeInteger(nextOffset) && nextOffset >= 0 ? nextOffset : 0;
  const prefix =
    kind === "offset_gap"
      ? STREAM_ERROR_OFFSET_GAP_PREFIX
      : STREAM_ERROR_OVERFLOW_PREFIX;
  return `${prefix}${safeOffset}`;
}

export function parseStreamRecoveryError(
  message: string,
): StreamRecoveryError | null {
  const gapIndex = message.indexOf(STREAM_ERROR_OFFSET_GAP_PREFIX);
  const overflowIndex = message.indexOf(STREAM_ERROR_OVERFLOW_PREFIX);

  let kind: "offset_gap" | "overflow" | null = null;
  let rest = "";

  if (gapIndex !== -1 && (overflowIndex === -1 || gapIndex <= overflowIndex)) {
    kind = "offset_gap";
    rest = message.slice(gapIndex + STREAM_ERROR_OFFSET_GAP_PREFIX.length);
  } else if (overflowIndex !== -1) {
    kind = "overflow";
    rest = message.slice(overflowIndex + STREAM_ERROR_OVERFLOW_PREFIX.length);
  }

  if (!kind) {
    return null;
  }

  const match = /^\s*(\d+)(?![.\d])/.exec(rest);
  if (!match) {
    return null;
  }

  const nextOffset = Number(match[1]);
  if (!Number.isSafeInteger(nextOffset) || nextOffset < 0) {
    return null;
  }

  return { kind, nextOffset };
}

export const GhosttyRendererSchema = z.enum(["auto", "webgpu", "webgl2"]);
export type GhosttyRenderer = z.output<typeof GhosttyRendererSchema>;

export const GhosttyThemeModeSchema = z.enum(["paseo", "builtin", "custom"]);
export type GhosttyThemeMode = z.output<typeof GhosttyThemeModeSchema>;

export const PtyBackendSchema = z.enum(["node-pty", "python-pty"]);
export type PtyBackend = z.output<typeof PtyBackendSchema>;

export const FontKindSchema = z.enum(["primary", "symbol", "cjk", "emoji"]);
export type FontKind = z.output<typeof FontKindSchema>;

export const StreamSubscribeModeSchema = z.enum([
  "initial",
  "reconstruct",
  "continue",
]);
export type StreamSubscribeMode = z.output<typeof StreamSubscribeModeSchema>;

export const GhosttySettingsSchema = z.object({
  renderer: GhosttyRendererSchema.default("auto"),
  themeMode: GhosttyThemeModeSchema.default("paseo"),
  builtinTheme: z.string().default("TokyoNight"),
  customThemeText: z.string().max(16384).default(""),
  fontFamily: z.string().max(128).default("JetBrains Mono"),
  fontSize: z.number().int().min(8).max(36).default(14),
  customFontPath: z.string().max(512).default(""),
  cjkFontFamily: z.string().max(128).default(""),
  cjkFontScale: z.number().min(0.75).max(1.35).default(1.0),
  lineHeight: z.number().min(0.9).max(1.8).default(1.0),
  cellWidth: z.number().min(0.85).max(1.25).default(1.0),
  ligatures: z.boolean().default(true),
  fontHinting: z.boolean().default(false),
  scrollbackMb: z.number().int().min(1).max(100).default(10),
  defaultShell: z.string().max(256).default(""),
  tmuxAutoAttach: z.boolean().default(false),
  tmuxSessionPrefix: z.string().max(64).default("paseo"),
  macOptionIsMeta: z.boolean().default(true),
  showResizeOverlay: z.boolean().default(true),
  useGhosttyForPaseoTerminal: z.boolean().default(false),
  showHeaderLauncher: z.boolean().default(true),
  minimalMode: z.boolean().default(true),
});

export type GhosttySettings = z.output<typeof GhosttySettingsSchema>;

export const DEFAULT_GHOSTTY_SETTINGS: GhosttySettings = {
  renderer: "auto",
  themeMode: "paseo",
  builtinTheme: "TokyoNight",
  customThemeText: "",
  fontFamily: "JetBrains Mono",
  fontSize: 14,
  customFontPath: "",
  cjkFontFamily: "",
  cjkFontScale: 1.0,
  lineHeight: 1.0,
  cellWidth: 1.0,
  ligatures: true,
  fontHinting: false,
  scrollbackMb: 10,
  defaultShell: "",
  tmuxAutoAttach: false,
  tmuxSessionPrefix: "paseo",
  macOptionIsMeta: true,
  showResizeOverlay: true,
  useGhosttyForPaseoTerminal: false,
  showHeaderLauncher: true,
  minimalMode: true,
};

export const ghosttySettings = defineSettings({
  id: "ghostty_terminal_settings",
  scope: "host",
  version: 1,
  schema: GhosttySettingsSchema,
});

/**
 * Tab state persisted by Paseo's `useTabState(tab, schema, defaultState)`.
 * All fields resolve to non-undefined `JsonValue` types (`string | string[] | boolean | null`)
 * so `GhosttyTabState` satisfies Paseo's strict `T extends JsonValue` constraint.
 */
export const GhosttyTabStateSchema = z.object({
  tabId: z.string().min(1).max(128).nullable().default(null),
  sessionId: z.string().nullable().default(null),
  // R7-H1: Allow up to 16 persisted sessionIds (matching renewTabOwnershipRpc & sessionWatchSub)
  // so overflow eviction victims with in-flight/failed closeSessionRpc stay persisted until confirmed closed.
  sessionIds: z.array(z.string()).max(16).default([]),
  title: z.string().nullable().default(null),
  themeOverride: z.string().nullable().default(null),
  initialized: z.boolean().default(false),
});

export type GhosttyTabState = z.output<typeof GhosttyTabStateSchema>;

export const DEFAULT_GHOSTTY_TAB_STATE: GhosttyTabState = {
  tabId: null,
  sessionId: null,
  sessionIds: [],
  title: null,
  themeOverride: null,
  initialized: false,
};

export const SessionSummarySchema = z.object({
  sessionId: z.string(),
  workspaceId: z.string(),
  cwd: z.string(),
  shell: z.string(),
  alive: z.boolean(),
  exitCode: z.number().nullable(),
  createdAt: z.number(),
  title: z.string().nullable().default(null),
  ownerPanelId: z.string().nullable().optional(),
});

export type SessionSummary = z.output<typeof SessionSummarySchema>;

export const TerminalProfileInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  icon: z.string().nullable().default(null),
});

export type TerminalProfileInfo = z.output<typeof TerminalProfileInfoSchema>;

export const GhosttyLaunchEventSchema = z.object({
  requestId: z.string().min(1),
  workspaceId: z.string().min(1),
  sessionId: z.string().min(1),
  title: z.string().min(1),
  shell: z.string(),
  cwd: z.string(),
  backend: PtyBackendSchema,
  createdAt: z.number(),
  source: z.enum(["paseo-terminal", "profile-launcher"]),
  reason: z.enum(["launch", "released"]).optional(),
});

export type GhosttyLaunchEvent = z.output<typeof GhosttyLaunchEventSchema>;

export const SessionStatusEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("connected"),
    shell: z.string(),
    cwd: z.string(),
    backend: PtyBackendSchema,
  }),
  z.object({
    type: z.literal("exit"),
    exitCode: z.number(),
  }),
  z.object({
    type: z.literal("error"),
    message: z.string(),
  }),
]);

export type SessionStatusEvent = z.output<typeof SessionStatusEventSchema>;

export const SessionWatchEventSchema = z.object({
  sessionId: z.string(),
  exists: z.boolean(),
  alive: z.boolean(),
  exitCode: z.number().int().nullable(),
  title: z.string().nullable().default(null),
});

export type SessionWatchEvent = z.output<typeof SessionWatchEventSchema>;

export const FontMetricsSchema = z.object({
  unitsPerEm: z.number().int().positive(),
  ascent: z.number().int(),
  descent: z.number().int(),
  lineGap: z.number().int(),
  capHeight: z.number().int().nullable().default(null),
  xHeight: z.number().int().nullable().default(null),
});

export type FontMetrics = z.output<typeof FontMetricsSchema>;

export const FontSourceFormatSchema = z.enum([
  "sfnt",
  "ttc-extracted",
  "ttc-raw",
  "woff2",
  "bundled",
]);

export type FontSourceFormat = z.output<typeof FontSourceFormatSchema>;

export const FontDescriptorSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: FontKindSchema,
  bytes: z.number().int(),
  revision: z.string().min(1),
  faceIndex: z.number().int().min(0).max(255).default(0),
  faceName: z.string().nullable().default(null),
  weight: z.number().int().min(100).max(1000).nullable().default(null),
  sourceFormat: FontSourceFormatSchema.default("sfnt"),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  fileSizeBytes: z.number().int().min(0).optional(),
  chunkedRecommended: z.boolean().default(false),
  metrics: FontMetricsSchema.optional(),
});

export type FontDescriptor = z.output<typeof FontDescriptorSchema>;

export const FontDiagnosticEntrySchema = z.object({
  slot: z.string(),
  familyName: z.string(),
  faceName: z.string().nullable().default(null),
  filePath: z.string(),
  faceIndex: z.number().int().min(0).default(0),
  fileSizeBytes: z.number().int().min(0).default(0),
  deliveredSizeBytes: z.number().int().min(0).default(0),
  sourceFormat: z
    .enum(["sfnt", "ttc-extracted", "ttc-raw", "woff2", "bundled", "none"])
    .default("none"),
  status: z.enum(["discovered", "loaded", "bundled", "skipped", "fallback", "error"]),
  reason: z.string().nullable().default(null),
});

export type FontDiagnosticEntry = z.output<typeof FontDiagnosticEntrySchema>;

export const TmuxSessionInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  windows: z.number().int(),
  attached: z.boolean(),
});

export type TmuxSessionInfo = z.output<typeof TmuxSessionInfoSchema>;

export const createSessionRpc = defineRpc({
  name: "ghostty.session.create",
  input: z.object({
    workspaceId: z.string().min(1),
    cols: z.number().int().min(10).max(500).default(120),
    rows: z.number().int().min(4).max(200).default(36),
    tmuxAttachTarget: z.string().min(1).max(128).optional(),
    replaceSessionId: z.string().min(1).optional(),
    profileId: z.string().min(1).max(128).optional(),
    ownerPanelId: z.string().min(1).max(64).optional(),
  }),
  output: z.object({
    sessionId: z.string(),
    cwd: z.string(),
    shell: z.string(),
    backend: PtyBackendSchema,
    createdAt: z.number(),
    tmuxSession: z.string().nullable(),
    streamOffset: z.number().int().min(0),
    ready: z.boolean(),
    title: z.string().nullable().default(null),
  }),
});

export const getSessionRpc = defineRpc({
  name: "ghostty.session.get",
  input: z.object({
    sessionId: z.string().min(1),
  }),
  output: z.object({
    exists: z.boolean(),
    alive: z.boolean(),
    exitCode: z.number().nullable(),
    cwd: z.string().nullable(),
    shell: z.string().nullable(),
    cols: z.number().int().nullable(),
    rows: z.number().int().nullable(),
    backend: PtyBackendSchema.nullable(),
    streamOffset: z.number().int().min(0).nullable(),
    replayStartOffset: z.number().int().min(0).nullable(),
    title: z.string().nullable().default(null),
    initialAttachCompleted: z.boolean().default(true),
  }),
});

export const listSessionsRpc = defineRpc({
  name: "ghostty.session.list",
  input: z.object({
    workspaceId: z.string().optional(),
  }),
  output: z.object({
    sessions: z.array(SessionSummarySchema),
    daemonNamespace: z.string().min(1).max(128).optional(),
  }),
});

export const writeInputRpc = defineRpc({
  name: "ghostty.session.write",
  input: z.object({
    sessionId: z.string().min(1),
    data: z.string().max(262144),
    replyId: z.string().min(1).max(128).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().nullable().default(null),
  }),
});

export const resizeSessionRpc = defineRpc({
  name: "ghostty.session.resize",
  input: z.object({
    sessionId: z.string().min(1),
    cols: z.number().int().min(10).max(500),
    rows: z.number().int().min(4).max(200),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().nullable().default(null),
  }),
});

export const closeSessionRpc = defineRpc({
  name: "ghostty.session.close",
  input: z.object({
    sessionId: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const ackInitialAttachRpc = defineRpc({
  name: "ghostty.session.ack-initial",
  input: z.object({
    sessionId: z.string().min(1),
    streamGeneration: z.number().int().min(1),
    appliedOffset: z.number().int().min(0),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const confirmHandoverRpc = defineRpc({
  name: "ghostty.session.confirm-handover",
  input: z.object({
    sessionId: z.string().min(1),
    outputViewerId: z.string().min(1).max(64),
    statusViewerId: z.string().min(1).max(64),
    requireInitialAck: z.boolean().default(true),
  }),
  output: z.object({
    ok: z.boolean(),
    confirmed: z.boolean(),
    reason: z.string().nullable().default(null),
  }),
});

export const sessionOutputSub = defineSubscription({
  name: "ghostty.session.output",
  input: z.object({
    sessionId: z.string().min(1),
    fromOffset: z.number().int().min(0).default(0),
    mode: StreamSubscribeModeSchema.default("reconstruct"),
    viewerId: z.string().min(1).max(64).optional(),
  }),
  event: z.instanceof(Uint8Array),
});

export const sessionStatusSub = defineSubscription({
  name: "ghostty.session.status",
  input: z.object({
    sessionId: z.string().min(1),
    viewerId: z.string().min(1).max(64).optional(),
  }),
  event: SessionStatusEventSchema,
});

export const sessionWatchSub = defineSubscription({
  name: "ghostty.session.watch",
  input: z.object({
    workspaceId: z.string().min(1),
    sessionIds: z.array(z.string().min(1)).max(16),
  }),
  event: SessionWatchEventSchema,
});

export const listFontsRpc = defineRpc({
  name: "ghostty.fonts.list",
  input: z.object({
    preferredFamily: z.string().max(128).optional(),
    preferredCjkFamily: z.string().max(128).optional(),
  }),
  output: z.object({
    fonts: z.array(FontDescriptorSchema),
    diagnostics: z.array(FontDiagnosticEntrySchema).default([]),
  }),
});

export const readFontFileRpc = defineRpc({
  name: "ghostty.fonts.read",
  input: z.object({
    id: z.string().min(1),
    revision: z.string().min(1).optional(),
  }),
  output: z.instanceof(Uint8Array),
});

export const readFontChunkRpc = defineRpc({
  name: "ghostty.fonts.read-chunk",
  input: z.object({
    id: z.string().min(1),
    revision: z.string().min(1).optional(),
    offset: z.number().int().min(0).max(256 * 1024 * 1024),
    length: z.number().int().min(1).max(4 * 1024 * 1024),
    transferToken: z.string().min(1).max(128).optional(),
  }),
  output: z.instanceof(Uint8Array),
});

export const statFontTransferRpc = defineRpc({
  name: "ghostty.fonts.stat",
  input: z.object({
    id: z.string().min(1),
    revision: z.string().min(1).optional(),
  }),
  output: z.object({
    id: z.string(),
    revision: z.string(),
    sizeBytes: z.number().int().min(0),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    sourceFormat: FontSourceFormatSchema,
    transferToken: z.string().min(1).max(128).optional(),
  }),
});

export const releaseFontTransferRpc = defineRpc({
  name: "ghostty.fonts.release-transfer",
  input: z.object({
    transferToken: z.string().min(1).max(128),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const UploadAttachmentChunkMetaSchema = z.object({
  uploadId: z.string().min(8).max(128),
  fileName: z.string().min(1).max(255),
  mimeType: z.string().max(128).default("application/octet-stream"),
  totalSize: z.number().int().min(1).max(24 * 1024 * 1024),
  offset: z.number().int().min(0).max(24 * 1024 * 1024),
  isFinal: z.boolean(),
  ownerToken: z.string().min(1).max(128).optional(),
  batchId: z.string().min(1).max(128).optional(),
});

export type UploadAttachmentChunkMeta = z.output<
  typeof UploadAttachmentChunkMetaSchema
>;
export type UploadAttachmentChunkMetaInput = z.input<
  typeof UploadAttachmentChunkMetaSchema
>;

export interface UploadAttachmentChunkPayload extends UploadAttachmentChunkMeta {
  readonly chunk: Uint8Array;
}

/**
 * Paseo's wire protocol (`PluginFrameOpcode.Input`) transmits binary payloads
 * ONLY as top-level `Uint8Array` (nested `Uint8Array` inside JSON objects is
 * rejected by `assertPluginWireValue`). Each chunk is framed via
 * `encodeAttachmentChunkFrame` (`GAF\x01` + uint32 BE metaLen + UTF-8 JSON meta + chunk).
 */
export const uploadAttachmentChunkRpc = defineRpc({
  name: "ghostty.attachment.upload-chunk",
  input: z.instanceof(Uint8Array),
  output: z.object({
    ok: z.boolean(),
    completed: z.boolean(),
    path: z.string().nullable().default(null),
    sizeBytes: z.number().int().min(0).default(0),
    error: z.string().nullable().default(null),
  }),
});

export const abortAttachmentUploadRpc = defineRpc({
  name: "ghostty.attachment.abort-upload",
  input: z.object({
    uploadId: z.string().min(1).max(128),
    ownerToken: z.string().min(1).max(128).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const verifyLocalFileRpc = defineRpc({
  name: "ghostty.attachment.verify-local",
  input: z.object({
    filePath: z.string().min(1).max(4096),
    expectedSize: z.number().int().min(0).optional(),
    sampleSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    sampleBytes: z.number().int().min(1).max(65536).optional(),
    fullSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  }),
  output: z.object({
    exists: z.boolean(),
    normalizedPath: z.string().nullable().default(null),
  }),
});

export const listTmuxSessionsRpc = defineRpc({
  name: "ghostty.tmux.list",
  input: z.object({
    workspaceId: z.string().min(1),
  }),
  output: z.object({
    available: z.boolean(),
    sessions: z.array(TmuxSessionInfoSchema),
  }),
});

export const listTerminalProfilesRpc = defineRpc({
  name: "ghostty.profiles.list",
  input: z.object({}),
  output: z.object({
    profiles: z.array(TerminalProfileInfoSchema),
    useGhosttyForPaseoTerminal: z.boolean(),
    showHeaderLauncher: z.boolean().default(true),
    minimalMode: z.boolean().default(true),
    daemonNamespace: z.string().min(1).max(128).optional(),
  }),
});

export const patchLauncherSettingsRpc = defineRpc({
  name: "ghostty.launcher.patch-settings",
  input: z.object({
    useGhosttyForPaseoTerminal: z.boolean().optional(),
    showHeaderLauncher: z.boolean().optional(),
    minimalMode: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    useGhosttyForPaseoTerminal: z.boolean(),
    showHeaderLauncher: z.boolean(),
    minimalMode: z.boolean(),
  }),
});

export const claimLaunchRequestRpc = defineRpc({
  name: "ghostty.launch.claim",
  input: z.object({
    workspaceId: z.string().min(1),
    requestId: z.string().min(1).optional(),
    excludeRequestIds: z.array(z.string().min(1)).max(64).optional(),
  }),
  output: z.object({
    launch: GhosttyLaunchEventSchema.nullable(),
    claimId: z.string().min(1).nullable().default(null),
    hasActiveLeasedForWorkspace: z.boolean().default(false),
  }),
});

export const ackLaunchRequestRpc = defineRpc({
  name: "ghostty.launch.ack",
  input: z.object({
    workspaceId: z.string().min(1),
    requestId: z.string().min(1),
    claimId: z.string().min(1),
    outcome: z.enum(["confirm", "attached", "release"]),
    ownerPanelId: z.string().min(1).max(64).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const launchEventsSub = defineSubscription({
  name: "ghostty.launch.events",
  input: z.object({
    workspaceId: z.string().min(1).optional(),
    workspaceIds: z.array(z.string().min(1)).max(128).optional(),
    clientPlatform: z.enum(["web", "native", "unknown"]).default("unknown"),
    desktopRenderer: z.boolean().default(false),
    gpuSupported: z.boolean().default(false),
    canOpenPanel: z.boolean().default(false),
  }),
  event: GhosttyLaunchEventSchema,
});

export const workspaceSessionsSub = defineSubscription({
  name: "ghostty.sessions.watch",
  input: z.object({
    workspaceId: z.string().min(1),
  }),
  event: z.object({
    sessions: z.array(SessionSummarySchema),
  }),
});

export const cleanupDetachedSessionsRpc = defineRpc({
  name: "ghostty.sessions.cleanup-detached",
  input: z.object({
    workspaceId: z.string().min(1),
    excludeSessionIds: z.array(z.string().min(1)).max(32).default([]),
    ownerPanelId: z.string().min(1).max(64).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    closedCount: z.number().int().min(0),
  }),
});

export const renewTabOwnershipRpc = defineRpc({
  name: "ghostty.sessions.renew-ownership",
  input: z.object({
    workspaceId: z.string().min(1),
    tabId: z.string().min(1).max(128),
    sessionIds: z.array(z.string().min(1)).max(16),
    ttlMs: z.number().int().min(10_000).max(3_600_000).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    leasedSessionIds: z.array(z.string()),
  }),
});

export const releaseTabOwnershipRpc = defineRpc({
  name: "ghostty.sessions.release-ownership",
  input: z.object({
    workspaceId: z.string().min(1),
    tabId: z.string().min(1).max(128),
    sessionIds: z.array(z.string().min(1)).max(16).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export type CreateSessionInput = RpcInput<typeof createSessionRpc>;
export type CreateSessionOutput = RpcOutput<typeof createSessionRpc>;
export type GetSessionInput = RpcInput<typeof getSessionRpc>;
export type GetSessionOutput = RpcOutput<typeof getSessionRpc>;
export type ListSessionsInput = RpcInput<typeof listSessionsRpc>;
export type ListSessionsOutput = RpcOutput<typeof listSessionsRpc>;
export type WriteInputInput = RpcInput<typeof writeInputRpc>;
export type WriteInputOutput = RpcOutput<typeof writeInputRpc>;
export type ResizeSessionInput = RpcInput<typeof resizeSessionRpc>;
export type ResizeSessionOutput = RpcOutput<typeof resizeSessionRpc>;
export type CloseSessionInput = RpcInput<typeof closeSessionRpc>;
export type CloseSessionOutput = RpcOutput<typeof closeSessionRpc>;
export type AckInitialAttachInput = RpcInput<typeof ackInitialAttachRpc>;
export type AckInitialAttachOutput = RpcOutput<typeof ackInitialAttachRpc>;
export type ConfirmHandoverInput = RpcInput<typeof confirmHandoverRpc>;
export type ConfirmHandoverOutput = RpcOutput<typeof confirmHandoverRpc>;
export type SessionOutputInput = SubscriptionInput<typeof sessionOutputSub>;
export type SessionOutputEvent = SubscriptionEvent<typeof sessionOutputSub>;
export type SessionStatusInput = SubscriptionInput<typeof sessionStatusSub>;
export type SessionWatchInput = SubscriptionInput<typeof sessionWatchSub>;
export type ListFontsInput = RpcInput<typeof listFontsRpc>;
export type ListFontsOutput = RpcOutput<typeof listFontsRpc>;
export type ReadFontFileInput = RpcInput<typeof readFontFileRpc>;
export type ReadFontFileOutput = RpcOutput<typeof readFontFileRpc>;
export type ReadFontChunkInput = RpcInput<typeof readFontChunkRpc>;
export type ReadFontChunkOutput = RpcOutput<typeof readFontChunkRpc>;
export type StatFontTransferInput = RpcInput<typeof statFontTransferRpc>;
export type StatFontTransferOutput = RpcOutput<typeof statFontTransferRpc>;
export type ReleaseFontTransferInput = RpcInput<typeof releaseFontTransferRpc>;
export type ReleaseFontTransferOutput = RpcOutput<typeof releaseFontTransferRpc>;
export type UploadAttachmentChunkInput = RpcInput<typeof uploadAttachmentChunkRpc>;
export type UploadAttachmentChunkOutput = RpcOutput<typeof uploadAttachmentChunkRpc>;
export type AbortAttachmentUploadInput = RpcInput<typeof abortAttachmentUploadRpc>;
export type AbortAttachmentUploadOutput = RpcOutput<typeof abortAttachmentUploadRpc>;
export type VerifyLocalFileInput = RpcInput<typeof verifyLocalFileRpc>;
export type VerifyLocalFileOutput = RpcOutput<typeof verifyLocalFileRpc>;
export type ListTmuxSessionsInput = RpcInput<typeof listTmuxSessionsRpc>;
export type ListTmuxSessionsOutput = RpcOutput<typeof listTmuxSessionsRpc>;
export type ListTerminalProfilesInput = RpcInput<
  typeof listTerminalProfilesRpc
>;
export type ListTerminalProfilesOutput = RpcOutput<
  typeof listTerminalProfilesRpc
>;
export type PatchLauncherSettingsInput = RpcInput<
  typeof patchLauncherSettingsRpc
>;
export type PatchLauncherSettingsOutput = RpcOutput<
  typeof patchLauncherSettingsRpc
>;
export type ClaimLaunchRequestInput = RpcInput<typeof claimLaunchRequestRpc>;
export type ClaimLaunchRequestOutput = RpcOutput<typeof claimLaunchRequestRpc>;
export type AckLaunchRequestInput = RpcInput<typeof ackLaunchRequestRpc>;
export type AckLaunchRequestOutput = RpcOutput<typeof ackLaunchRequestRpc>;
export type LaunchEventsInput = SubscriptionInput<typeof launchEventsSub>;
export type LaunchEventsEvent = SubscriptionEvent<typeof launchEventsSub>;
export type WorkspaceSessionsInput = SubscriptionInput<
  typeof workspaceSessionsSub
>;
export type WorkspaceSessionsEvent = SubscriptionEvent<
  typeof workspaceSessionsSub
>;
export type CleanupDetachedSessionsInput = RpcInput<
  typeof cleanupDetachedSessionsRpc
>;
export type CleanupDetachedSessionsOutput = RpcOutput<
  typeof cleanupDetachedSessionsRpc
>;
export type RenewTabOwnershipInput = RpcInput<typeof renewTabOwnershipRpc>;
export type RenewTabOwnershipOutput = RpcOutput<typeof renewTabOwnershipRpc>;
export type ReleaseTabOwnershipInput = RpcInput<typeof releaseTabOwnershipRpc>;
export type ReleaseTabOwnershipOutput = RpcOutput<
  typeof releaseTabOwnershipRpc
>;
