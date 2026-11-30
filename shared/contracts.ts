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

export const GhosttyRendererSchema = z.enum(["auto", "webgpu", "webgl2"]);
export type GhosttyRenderer = z.output<typeof GhosttyRendererSchema>;

export const GhosttyThemeModeSchema = z.enum(["paseo", "builtin", "custom"]);
export type GhosttyThemeMode = z.output<typeof GhosttyThemeModeSchema>;

export const PtyBackendSchema = z.enum(["node-pty", "python-pty"]);
export type PtyBackend = z.output<typeof PtyBackendSchema>;

export const FontKindSchema = z.enum(["primary", "symbol", "cjk", "emoji"]);
export type FontKind = z.output<typeof FontKindSchema>;

export const GhosttySettingsSchema = z.object({
  renderer: GhosttyRendererSchema.default("auto"),
  themeMode: GhosttyThemeModeSchema.default("paseo"),
  builtinTheme: z.string().default("TokyoNight"),
  customThemeText: z.string().max(16384).default(""),
  fontFamily: z.string().max(128).default("JetBrains Mono"),
  fontSize: z.number().int().min(8).max(36).default(14),
  customFontPath: z.string().max(512).default(""),
  ligatures: z.boolean().default(true),
  fontHinting: z.boolean().default(false),
  scrollbackMb: z.number().int().min(1).max(100).default(10),
  defaultShell: z.string().max(256).default(""),
  tmuxAutoAttach: z.boolean().default(false),
  tmuxSessionPrefix: z.string().max(64).default("paseo"),
  macOptionIsMeta: z.boolean().default(true),
  showResizeOverlay: z.boolean().default(true),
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
  ligatures: true,
  fontHinting: false,
  scrollbackMb: 10,
  defaultShell: "",
  tmuxAutoAttach: false,
  tmuxSessionPrefix: "paseo",
  macOptionIsMeta: true,
  showResizeOverlay: true,
};

export const ghosttySettings = defineSettings({
  id: "ghostty_terminal_settings",
  scope: "host",
  version: 1,
  schema: GhosttySettingsSchema,
});

/**
 * Tab state persisted by Paseo's `useTabState(tab, schema, defaultState)`.
 * All fields resolve to non-undefined `JsonValue` types (`string | null`) so
 * `GhosttyTabState` satisfies Paseo's strict `T extends JsonValue` constraint.
 */
export const GhosttyTabStateSchema = z.object({
  sessionId: z.string().nullable().default(null),
  title: z.string().nullable().default(null),
  themeOverride: z.string().nullable().default(null),
});

export type GhosttyTabState = z.output<typeof GhosttyTabStateSchema>;

export const DEFAULT_GHOSTTY_TAB_STATE: GhosttyTabState = {
  sessionId: null,
  title: null,
  themeOverride: null,
};

export const SessionSummarySchema = z.object({
  sessionId: z.string(),
  workspaceId: z.string(),
  cwd: z.string(),
  shell: z.string(),
  alive: z.boolean(),
  exitCode: z.number().nullable(),
  createdAt: z.number(),
});

export type SessionSummary = z.output<typeof SessionSummarySchema>;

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

export const FontDescriptorSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: FontKindSchema,
  bytes: z.number().int(),
});

export type FontDescriptor = z.output<typeof FontDescriptorSchema>;

export const TmuxSessionInfoSchema = z.object({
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
    tmuxSession: z.string().max(128).optional(),
  }),
  output: z.object({
    sessionId: z.string(),
    cwd: z.string(),
    shell: z.string(),
    backend: PtyBackendSchema,
    createdAt: z.number(),
    tmuxSession: z.string().nullable(),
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
  }),
});

export const listSessionsRpc = defineRpc({
  name: "ghostty.session.list",
  input: z.object({
    workspaceId: z.string().optional(),
  }),
  output: z.object({
    sessions: z.array(SessionSummarySchema),
  }),
});

export const writeInputRpc = defineRpc({
  name: "ghostty.session.write",
  input: z.object({
    sessionId: z.string().min(1),
    data: z.string().max(262144),
  }),
  output: z.object({
    ok: z.boolean(),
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

export const sessionOutputSub = defineSubscription({
  name: "ghostty.session.output",
  input: z.object({
    sessionId: z.string().min(1),
    replay: z.boolean().default(true),
  }),
  event: z.instanceof(Uint8Array),
});

export const sessionStatusSub = defineSubscription({
  name: "ghostty.session.status",
  input: z.object({
    sessionId: z.string().min(1),
  }),
  event: SessionStatusEventSchema,
});

export const listFontsRpc = defineRpc({
  name: "ghostty.fonts.list",
  input: z.object({
    preferredFamily: z.string().max(128).optional(),
    customFontPath: z.string().max(512).optional(),
  }),
  output: z.object({
    fonts: z.array(FontDescriptorSchema),
  }),
});

export const readFontFileRpc = defineRpc({
  name: "ghostty.fonts.read",
  input: z.object({
    id: z.string().min(1),
  }),
  output: z.instanceof(Uint8Array),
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
export type SessionOutputInput = SubscriptionInput<typeof sessionOutputSub>;
export type SessionOutputEvent = SubscriptionEvent<typeof sessionOutputSub>;
export type SessionStatusInput = SubscriptionInput<typeof sessionStatusSub>;
export type ListFontsInput = RpcInput<typeof listFontsRpc>;
export type ListFontsOutput = RpcOutput<typeof listFontsRpc>;
export type ReadFontFileInput = RpcInput<typeof readFontFileRpc>;
export type ReadFontFileOutput = RpcOutput<typeof readFontFileRpc>;
export type ListTmuxSessionsInput = RpcInput<typeof listTmuxSessionsRpc>;
export type ListTmuxSessionsOutput = RpcOutput<typeof listTmuxSessionsRpc>;
