import { describe, expect, it } from "vitest";
import {
  abortAttachmentUploadRpc,
  ackInitialAttachRpc,
  ackLaunchRequestRpc,
  claimLaunchRequestRpc,
  cleanupDetachedSessionsRpc,
  closeSessionRpc,
  confirmHandoverRpc,
  createSessionRpc,
  DEFAULT_GHOSTTY_SETTINGS,
  DEFAULT_GHOSTTY_TAB_STATE,
  FontDescriptorSchema,
  FontDiagnosticEntrySchema,
  FontMetricsSchema,
  formatStreamRecoveryError,
  getSessionRpc,
  GhosttyLaunchEventSchema,
  ghosttySettings,
  GhosttySettingsSchema,
  GhosttyTabStateSchema,
  launchEventsSub,
  listFontsRpc,
  listSessionsRpc,
  listTerminalProfilesRpc,
  listTmuxSessionsRpc,
  parseStreamRecoveryError,
  patchLauncherSettingsRpc,
  readFontChunkRpc,
  readFontFileRpc,
  releaseFontTransferRpc,
  releaseTabOwnershipRpc,
  renewTabOwnershipRpc,
  resizeSessionRpc,
  sessionOutputSub,
  sessionStatusSub,
  SessionWatchEventSchema,
  sessionWatchSub,
  statFontTransferRpc,
  STREAM_ERROR_OFFSET_GAP_PREFIX,
  STREAM_ERROR_OVERFLOW_PREFIX,
  TerminalProfileInfoSchema,
  UploadAttachmentChunkMetaSchema,
  uploadAttachmentChunkRpc,
  verifyLocalFileRpc,
  workspaceSessionsSub,
  writeInputRpc,
} from "../shared/contracts";
import {
  ATTACHMENT_FRAME_HEADER_BYTES,
  decodeAttachmentChunkFrame,
  encodeAttachmentChunkFrame,
} from "../shared/attachment-frame";
import { TRANSLATION_RESOURCES } from "../shared/i18n";
import {
  computeStartupReplyKey,
  decodeStreamFrame,
  encodeStreamFrame,
  extractStartupQueryReplies,
  reconcileStreamFrame,
  STREAM_FLAG_CATCHUP,
  STREAM_FLAG_GAP_RESET,
  STREAM_FLAG_INITIAL,
  STREAM_FLAG_PRIMARY_VIEWER,
  STREAM_FLAG_REPLAY,
  STREAM_FLAG_REPLAY_END,
  STREAM_FLAG_SESSION_ALIVE,
  STREAM_FLAG_SESSION_EXITED,
  STREAM_FLAG_STARTUP_PROBE,
  STREAM_FRAME_HEADER_BYTES,
} from "../shared/stream-frame";
import {
  buildPaseoGhosttyThemeText,
  CURATED_GHOSTTY_THEMES,
  isLightColor,
  mixRgb,
  parseCssColorToRgb,
  relativeLuminance,
  rgbToHex,
  type PaseoThemePaletteInput,
} from "../shared/themes";

const RPC_NAME_PATTERN = /^[a-z][a-z0-9._-]*$/;
const SETTINGS_ID_PATTERN = /^[a-z][a-z0-9_-]*$/;

function flattenTranslations(
  node: Readonly<Record<string, unknown>>,
  prefix = "",
): Map<string, string> {
  const result = new Map<string, string>();
  for (const [key, value] of Object.entries(node)) {
    expect(key.length).toBeGreaterThan(0);
    expect(key).not.toContain(".");
    expect(["__proto__", "constructor", "prototype"]).not.toContain(key);
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      result.set(fullKey, value);
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [nestedKey, nestedValue] of flattenTranslations(
        value as Readonly<Record<string, unknown>>,
        fullKey,
      )) {
        result.set(nestedKey, nestedValue);
      }
    } else {
      throw new Error(`Unexpected translation value at ${fullKey}`);
    }
  }
  return result;
}

function extractPlaceholders(template: string): string[] {
  const names = new Set<string>();
  for (const match of template.matchAll(/{{-?\s*([^},\s]+)(?:[^}]*)}}/g)) {
    if (match[1]) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
}

describe("shared/contracts", () => {
  it("parses default settings matching DEFAULT_GHOSTTY_SETTINGS", () => {
    const parsed = GhosttySettingsSchema.parse({});
    expect(parsed).toEqual(DEFAULT_GHOSTTY_SETTINGS);
    expect(parsed.fontHinting).toBe(false);
    expect(DEFAULT_GHOSTTY_SETTINGS.fontHinting).toBe(false);
    expect(GhosttySettingsSchema.parse({ fontHinting: true }).fontHinting).toBe(
      true,
    );
    expect(ghosttySettings.id).toMatch(SETTINGS_ID_PATTERN);
    expect(ghosttySettings.scope).toBe("host");
    expect(ghosttySettings.version).toBe(1);
    expect(ghosttySettings.schema).toBe(GhosttySettingsSchema);
  });

  it("enforces settings bounds and rejects invalid values", () => {
    expect(
      GhosttySettingsSchema.safeParse({ fontSize: 8, scrollbackMb: 1 }).success,
    ).toBe(true);
    expect(
      GhosttySettingsSchema.safeParse({ fontSize: 36, scrollbackMb: 100 })
        .success,
    ).toBe(true);

    expect(GhosttySettingsSchema.safeParse({ fontSize: 7 }).success).toBe(
      false,
    );
    expect(GhosttySettingsSchema.safeParse({ fontSize: 37 }).success).toBe(
      false,
    );
    expect(GhosttySettingsSchema.safeParse({ fontSize: 14.5 }).success).toBe(
      false,
    );
    expect(GhosttySettingsSchema.safeParse({ scrollbackMb: 0 }).success).toBe(
      false,
    );
    expect(GhosttySettingsSchema.safeParse({ scrollbackMb: 101 }).success).toBe(
      false,
    );
    expect(
      GhosttySettingsSchema.safeParse({ renderer: "canvas2d" }).success,
    ).toBe(false);
    expect(
      GhosttySettingsSchema.safeParse({ themeMode: "system" }).success,
    ).toBe(false);
    expect(
      GhosttySettingsSchema.safeParse({
        customThemeText: "a".repeat(16385),
      }).success,
    ).toBe(false);
    expect(
      GhosttySettingsSchema.safeParse({
        fontFamily: "x".repeat(129),
      }).success,
    ).toBe(false);
    expect(
      GhosttySettingsSchema.safeParse({
        customFontPath: "/".repeat(513),
      }).success,
    ).toBe(false);
    expect(
      GhosttySettingsSchema.safeParse({
        defaultShell: "/".repeat(257),
      }).success,
    ).toBe(false);
    expect(
      GhosttySettingsSchema.safeParse({
        tmuxSessionPrefix: "p".repeat(65),
      }).success,
    ).toBe(false);

    // Feature A: CJK font & typography layout bounds
    expect(
      GhosttySettingsSchema.safeParse({
        cjkFontFamily: "PingFang SC",
        cjkFontScale: 0.75,
        lineHeight: 0.9,
        cellWidth: 0.85,
      }).success,
    ).toBe(true);
    expect(
      GhosttySettingsSchema.safeParse({
        cjkFontFamily: "Hiragino Sans GB",
        cjkFontScale: 1.35,
        lineHeight: 1.8,
        cellWidth: 1.25,
      }).success,
    ).toBe(true);
    expect(
      GhosttySettingsSchema.safeParse({
        cjkFontFamily: "c".repeat(129),
      }).success,
    ).toBe(false);
    expect(
      GhosttySettingsSchema.safeParse({ cjkFontScale: 0.74 }).success,
    ).toBe(false);
    expect(
      GhosttySettingsSchema.safeParse({ cjkFontScale: 1.36 }).success,
    ).toBe(false);
    expect(
      GhosttySettingsSchema.safeParse({ lineHeight: 0.89 }).success,
    ).toBe(false);
    expect(
      GhosttySettingsSchema.safeParse({ lineHeight: 1.81 }).success,
    ).toBe(false);
    expect(
      GhosttySettingsSchema.safeParse({ cellWidth: 0.84 }).success,
    ).toBe(false);
    expect(
      GhosttySettingsSchema.safeParse({ cellWidth: 1.26 }).success,
    ).toBe(false);
  });

  it("validates GhosttyTabState as strict JSON-compatible tab state", () => {
    const emptyParsed = GhosttyTabStateSchema.parse({});
    expect(emptyParsed).toEqual(DEFAULT_GHOSTTY_TAB_STATE);
    expect(emptyParsed.initialized).toBe(false);
    expect(emptyParsed.sessionIds).toEqual([]);

    // Backwards-compatible parse of legacy persisted tab state without sessionIds or tabId
    const partialParsed = GhosttyTabStateSchema.parse({
      sessionId: "sess-123",
    });
    expect(partialParsed).toEqual({
      tabId: null,
      sessionId: "sess-123",
      sessionIds: [],
      title: null,
      themeOverride: null,
      initialized: false,
    });

    const initializedParsed = GhosttyTabStateSchema.parse({
      tabId: "tab-abc-123",
      sessionId: "sess-123",
      sessionIds: ["sess-123", "sess-456"],
      initialized: true,
    });
    expect(initializedParsed.tabId).toBe("tab-abc-123");
    expect(initializedParsed.initialized).toBe(true);
    expect(initializedParsed.sessionIds).toEqual(["sess-123", "sess-456"]);

    expect(GhosttyTabStateSchema.safeParse({ tabId: "" }).success).toBe(false);
    expect(GhosttyTabStateSchema.safeParse({ tabId: "t".repeat(129) }).success).toBe(false);

    // R7-H1: GhosttyTabStateSchema.sessionIds supports up to 16 IDs (matching renewTabOwnershipRpc & sessionWatchSub)
    expect(
      GhosttyTabStateSchema.safeParse({
        sessionIds: Array.from({ length: 16 }, (_, i) => `sess-${i}`),
      }).success,
    ).toBe(true);
    expect(
      GhosttyTabStateSchema.safeParse({
        sessionIds: Array.from({ length: 17 }, (_, i) => `sess-${i}`),
      }).success,
    ).toBe(false);

    const roundTripped: unknown = JSON.parse(JSON.stringify(initializedParsed));
    expect(roundTripped).toEqual(initializedParsed);
    for (const value of Object.values(initializedParsed)) {
      expect(value).not.toBeUndefined();
    }
  });

  it("registers valid, unique Paseo RPC and subscription names", () => {
    const contracts = [
      createSessionRpc,
      getSessionRpc,
      listSessionsRpc,
      writeInputRpc,
      resizeSessionRpc,
      closeSessionRpc,
      ackInitialAttachRpc,
      confirmHandoverRpc,
      sessionOutputSub,
      sessionStatusSub,
      sessionWatchSub,
      listFontsRpc,
      readFontFileRpc,
      readFontChunkRpc,
      statFontTransferRpc,
      releaseFontTransferRpc,
      uploadAttachmentChunkRpc,
      abortAttachmentUploadRpc,
      verifyLocalFileRpc,
      listTmuxSessionsRpc,
      listTerminalProfilesRpc,
      patchLauncherSettingsRpc,
      claimLaunchRequestRpc,
      ackLaunchRequestRpc,
      launchEventsSub,
      workspaceSessionsSub,
      cleanupDetachedSessionsRpc,
      renewTabOwnershipRpc,
      releaseTabOwnershipRpc,
    ];

    const names = contracts.map((contract) => contract.name);
    for (const name of names) {
      expect(name).toMatch(RPC_NAME_PATTERN);
    }
    expect(new Set(names).size).toBe(names.length);
  });

  it("validates session RPC inputs and outputs", () => {
    const createdInput = createSessionRpc.input.parse({
      workspaceId: "ws-1",
    });
    expect(createdInput).toEqual({
      workspaceId: "ws-1",
      cols: 120,
      rows: 36,
    });
    expect(
      createSessionRpc.input.parse({
        workspaceId: "ws-1",
        tmuxAttachTarget: "$0",
        replaceSessionId: "old-session",
        profileId: "claude-limited",
        command: "/bin/evil",
        args: ["-c", "id"],
      } as Record<string, unknown>),
    ).toEqual({
      workspaceId: "ws-1",
      cols: 120,
      rows: 36,
      tmuxAttachTarget: "$0",
      replaceSessionId: "old-session",
      profileId: "claude-limited",
    });
    expect(
      createSessionRpc.input.parse({
        workspaceId: "ws-1",
        ownerPanelId: "terminal-2",
      }),
    ).toEqual({
      workspaceId: "ws-1",
      cols: 120,
      rows: 36,
      ownerPanelId: "terminal-2",
    });
    expect(
      createSessionRpc.input.safeParse({
        workspaceId: "ws-1",
        ownerPanelId: "",
      }).success,
    ).toBe(false);
    expect(
      createSessionRpc.input.safeParse({
        workspaceId: "ws-1",
        ownerPanelId: "p".repeat(65),
      }).success,
    ).toBe(false);
    expect(
      createSessionRpc.input.safeParse({
        workspaceId: "ws-1",
        profileId: "",
      }).success,
    ).toBe(false);
    expect(
      createSessionRpc.input.safeParse({
        workspaceId: "ws-1",
        profileId: "p".repeat(129),
      }).success,
    ).toBe(false);
    expect(
      createSessionRpc.input.safeParse({ workspaceId: "" }).success,
    ).toBe(false);
    expect(
      createSessionRpc.input.safeParse({
        workspaceId: "ws-1",
        tmuxAttachTarget: "",
      }).success,
    ).toBe(false);
    expect(
      createSessionRpc.input.safeParse({
        workspaceId: "ws-1",
        replaceSessionId: "",
      }).success,
    ).toBe(false);
    expect(
      createSessionRpc.input.safeParse({ workspaceId: "ws-1", cols: 9 })
        .success,
    ).toBe(false);
    expect(
      createSessionRpc.input.safeParse({ workspaceId: "ws-1", rows: 201 })
        .success,
    ).toBe(false);

    expect(
      createSessionRpc.output.safeParse({
        sessionId: "s-1",
        cwd: "/tmp",
        shell: "/bin/zsh",
        backend: "node-pty",
        createdAt: 1_700_000_000_000,
        tmuxSession: null,
        streamOffset: 0,
        ready: true,
      }).success,
    ).toBe(true);
    expect(
      createSessionRpc.output.safeParse({
        sessionId: "s-1",
        cwd: "/tmp",
        shell: "/bin/zsh",
        backend: "node-pty",
        createdAt: 1_700_000_000_000,
        tmuxSession: null,
        streamOffset: 0,
      }).success,
    ).toBe(false);
    expect(
      createSessionRpc.output.safeParse({
        sessionId: "s-1",
        cwd: "/tmp",
        shell: "/bin/zsh",
        backend: "node-pty",
        createdAt: 1_700_000_000_000,
        tmuxSession: null,
        streamOffset: -1,
        ready: true,
      }).success,
    ).toBe(false);

    expect(
      getSessionRpc.output.safeParse({
        exists: false,
        alive: false,
        exitCode: null,
        cwd: null,
        shell: null,
        cols: null,
        rows: null,
        backend: null,
        streamOffset: null,
        replayStartOffset: null,
      }).success,
    ).toBe(true);
    expect(
      getSessionRpc.output.safeParse({
        exists: true,
        alive: true,
        exitCode: null,
        cwd: "/tmp",
        shell: "/bin/zsh",
        cols: 120,
        rows: 36,
        backend: "node-pty",
        streamOffset: 4096,
        replayStartOffset: 1024,
      }).success,
    ).toBe(true);

    expect(
      listSessionsRpc.output.safeParse({
        sessions: [
          {
            sessionId: "s-1",
            workspaceId: "ws-1",
            cwd: "/tmp",
            shell: "/bin/bash",
            alive: true,
            exitCode: null,
            createdAt: 1_700_000_000_000,
          },
        ],
      }).success,
    ).toBe(true);

    expect(
      writeInputRpc.input.safeParse({ sessionId: "s-1", data: "ls\n" }).success,
    ).toBe(true);
    expect(
      writeInputRpc.input.parse({
        sessionId: "s-1",
        data: "\x1b[?62;22c",
        replyId: "startup:da1:0",
      }),
    ).toEqual({
      sessionId: "s-1",
      data: "\x1b[?62;22c",
      replyId: "startup:da1:0",
    });
    expect(
      writeInputRpc.input.safeParse({
        sessionId: "s-1",
        data: "x",
        replyId: "",
      }).success,
    ).toBe(false);
    expect(
      writeInputRpc.input.safeParse({
        sessionId: "s-1",
        data: "x",
        replyId: "r".repeat(129),
      }).success,
    ).toBe(false);
    expect(
      writeInputRpc.input.safeParse({
        sessionId: "s-1",
        data: "a".repeat(262145),
      }).success,
    ).toBe(false);
    expect(writeInputRpc.output.parse({ ok: true })).toEqual({
      ok: true,
      error: null,
    });
    expect(
      writeInputRpc.output.parse({ ok: false, error: "PTY write stalled" }),
    ).toEqual({
      ok: false,
      error: "PTY write stalled",
    });

    expect(
      resizeSessionRpc.input.safeParse({
        sessionId: "s-1",
        cols: 80,
        rows: 24,
      }).success,
    ).toBe(true);
    expect(
      resizeSessionRpc.input.safeParse({
        sessionId: "s-1",
        cols: 501,
        rows: 24,
      }).success,
    ).toBe(false);
    expect(resizeSessionRpc.output.parse({ ok: true })).toEqual({
      ok: true,
      error: null,
    });
    expect(
      resizeSessionRpc.output.parse({ ok: false, error: "PTY resize failed" }),
    ).toEqual({
      ok: false,
      error: "PTY resize failed",
    });

    expect(
      closeSessionRpc.input.safeParse({ sessionId: "s-1" }).success,
    ).toBe(true);

    expect(ackInitialAttachRpc.name).toBe("ghostty.session.ack-initial");
    expect(
      ackInitialAttachRpc.input.parse({
        sessionId: "s-1",
        streamGeneration: 1,
        appliedOffset: 0,
      }),
    ).toEqual({
      sessionId: "s-1",
      streamGeneration: 1,
      appliedOffset: 0,
    });
    expect(
      ackInitialAttachRpc.input.safeParse({
        sessionId: "s-1",
        streamGeneration: 3,
        appliedOffset: 4096,
      }).success,
    ).toBe(true);
    expect(
      ackInitialAttachRpc.input.safeParse({
        sessionId: "",
        streamGeneration: 1,
        appliedOffset: 0,
      }).success,
    ).toBe(false);
    expect(
      ackInitialAttachRpc.input.safeParse({
        sessionId: "s-1",
        streamGeneration: 0,
        appliedOffset: 0,
      }).success,
    ).toBe(false);
    expect(
      ackInitialAttachRpc.input.safeParse({
        sessionId: "s-1",
        streamGeneration: -1,
        appliedOffset: 0,
      }).success,
    ).toBe(false);
    expect(
      ackInitialAttachRpc.input.safeParse({
        sessionId: "s-1",
        streamGeneration: 1.5,
        appliedOffset: 0,
      }).success,
    ).toBe(false);
    expect(
      ackInitialAttachRpc.input.safeParse({
        sessionId: "s-1",
        streamGeneration: 1,
        appliedOffset: -1,
      }).success,
    ).toBe(false);
    expect(
      ackInitialAttachRpc.input.safeParse({
        sessionId: "s-1",
        streamGeneration: 1,
        appliedOffset: 12.5,
      }).success,
    ).toBe(false);
    expect(ackInitialAttachRpc.output.parse({ ok: true })).toEqual({
      ok: true,
    });
    expect(ackInitialAttachRpc.output.safeParse({ ok: "yes" }).success).toBe(
      false,
    );

    expect(confirmHandoverRpc.name).toBe("ghostty.session.confirm-handover");
    expect(
      confirmHandoverRpc.input.parse({
        sessionId: "s-2",
        outputViewerId: "out-v1",
        statusViewerId: "stat-v1",
      }),
    ).toEqual({
      sessionId: "s-2",
      outputViewerId: "out-v1",
      statusViewerId: "stat-v1",
      requireInitialAck: true,
    });
    expect(
      confirmHandoverRpc.input.parse({
        sessionId: "s-2",
        outputViewerId: "out-v1",
        statusViewerId: "stat-v1",
        requireInitialAck: false,
      }),
    ).toEqual({
      sessionId: "s-2",
      outputViewerId: "out-v1",
      statusViewerId: "stat-v1",
      requireInitialAck: false,
    });
    expect(
      confirmHandoverRpc.input.safeParse({
        sessionId: "s-2",
        outputViewerId: "",
        statusViewerId: "stat-v1",
      }).success,
    ).toBe(false);
    expect(
      confirmHandoverRpc.input.safeParse({
        sessionId: "s-2",
        outputViewerId: "out-v1",
        statusViewerId: "s".repeat(65),
      }).success,
    ).toBe(false);
    expect(
      confirmHandoverRpc.output.parse({ ok: true, confirmed: true }),
    ).toEqual({
      ok: true,
      confirmed: true,
      reason: null,
    });
    expect(
      confirmHandoverRpc.output.parse({
        ok: true,
        confirmed: false,
        reason: "status subscriber disconnected",
      }),
    ).toEqual({
      ok: true,
      confirmed: false,
      reason: "status subscriber disconnected",
    });
    expect(
      listTmuxSessionsRpc.output.safeParse({
        available: true,
        sessions: [
          { id: "$0", name: "paseo-ws", windows: 2, attached: false },
        ],
      }).success,
    ).toBe(true);
    expect(
      listTmuxSessionsRpc.output.safeParse({
        available: true,
        sessions: [{ name: "paseo-ws", windows: 2, attached: false }],
      }).success,
    ).toBe(false);

    // Settings launcher & minimal mode defaults
    expect(DEFAULT_GHOSTTY_SETTINGS.useGhosttyForPaseoTerminal).toBe(false);
    expect(DEFAULT_GHOSTTY_SETTINGS.showHeaderLauncher).toBe(true);
    expect(DEFAULT_GHOSTTY_SETTINGS.minimalMode).toBe(true);
    expect(GhosttySettingsSchema.parse({}).minimalMode).toBe(true);
    expect(
      GhosttySettingsSchema.parse({ minimalMode: false }).minimalMode,
    ).toBe(false);

    // Session title defaults to null and accepts string titles
    expect(
      createSessionRpc.output.parse({
        sessionId: "s-1",
        cwd: "/tmp",
        shell: "/bin/zsh",
        backend: "node-pty",
        createdAt: 1_700_000_000_000,
        tmuxSession: null,
        streamOffset: 0,
        ready: true,
      }).title,
    ).toBeNull();
    expect(
      createSessionRpc.output.parse({
        sessionId: "s-2",
        cwd: "/tmp",
        shell: "/bin/zsh",
        backend: "node-pty",
        createdAt: 1_700_000_000_000,
        tmuxSession: null,
        streamOffset: 0,
        ready: true,
        title: "Claude Limited",
      }).title,
    ).toBe("Claude Limited");
    const parsedGetSessionDefault = getSessionRpc.output.parse({
      exists: true,
      alive: true,
      exitCode: null,
      cwd: "/tmp",
      shell: "/bin/zsh",
      cols: 120,
      rows: 36,
      backend: "node-pty",
      streamOffset: 0,
      replayStartOffset: 0,
    });
    expect(parsedGetSessionDefault.title).toBeNull();
    expect(parsedGetSessionDefault.initialAttachCompleted).toBe(true);
    expect(
      getSessionRpc.output.parse({
        ...parsedGetSessionDefault,
        initialAttachCompleted: false,
      }).initialAttachCompleted,
    ).toBe(false);
    expect(
      listSessionsRpc.output.parse({
        sessions: [
          {
            sessionId: "s-1",
            workspaceId: "ws-1",
            cwd: "/tmp",
            shell: "/bin/zsh",
            alive: true,
            exitCode: null,
            createdAt: 1_700_000_000_000,
          },
        ],
      }).sessions[0].title,
    ).toBeNull();

    // Terminal profiles, launcher settings patch, workspace sessions watch & Paseo launch handover contracts
    expect(listTerminalProfilesRpc.name).toBe("ghostty.profiles.list");
    expect(patchLauncherSettingsRpc.name).toBe(
      "ghostty.launcher.patch-settings",
    );
    expect(claimLaunchRequestRpc.name).toBe("ghostty.launch.claim");
    expect(ackLaunchRequestRpc.name).toBe("ghostty.launch.ack");
    expect(launchEventsSub.name).toBe("ghostty.launch.events");
    expect(workspaceSessionsSub.name).toBe("ghostty.sessions.watch");

    const parsedProfile = TerminalProfileInfoSchema.parse({
      id: "claude-limited",
      name: "Claude Limited",
      command: "claude",
    });
    expect(parsedProfile).toEqual({
      id: "claude-limited",
      name: "Claude Limited",
      command: "claude",
      args: [],
      icon: null,
    });
    expect(
      TerminalProfileInfoSchema.safeParse({
        id: "",
        name: "Bad",
        command: "sh",
      }).success,
    ).toBe(false);

    expect(
      listTerminalProfilesRpc.output.parse({
        profiles: [parsedProfile],
        useGhosttyForPaseoTerminal: true,
      }),
    ).toEqual({
      profiles: [parsedProfile],
      useGhosttyForPaseoTerminal: true,
      showHeaderLauncher: true,
      minimalMode: true,
    });
    expect(
      listTerminalProfilesRpc.output.parse({
        profiles: [parsedProfile],
        useGhosttyForPaseoTerminal: false,
        showHeaderLauncher: false,
        minimalMode: false,
      }),
    ).toEqual({
      profiles: [parsedProfile],
      useGhosttyForPaseoTerminal: false,
      showHeaderLauncher: false,
      minimalMode: false,
    });

    expect(patchLauncherSettingsRpc.input.parse({})).toEqual({});
    expect(
      patchLauncherSettingsRpc.input.parse({
        minimalMode: false,
        useGhosttyForPaseoTerminal: true,
      }),
    ).toEqual({
      minimalMode: false,
      useGhosttyForPaseoTerminal: true,
    });
    expect(
      patchLauncherSettingsRpc.input.safeParse({ minimalMode: "yes" }).success,
    ).toBe(false);
    expect(
      patchLauncherSettingsRpc.output.parse({
        ok: true,
        useGhosttyForPaseoTerminal: true,
        showHeaderLauncher: true,
        minimalMode: false,
      }),
    ).toEqual({
      ok: true,
      useGhosttyForPaseoTerminal: true,
      showHeaderLauncher: true,
      minimalMode: false,
    });

    const sampleLaunch = GhosttyLaunchEventSchema.parse({
      requestId: "req-1",
      workspaceId: "ws-1",
      sessionId: "sess-9",
      title: "Codex Limited",
      shell: "/bin/zsh",
      cwd: "/workspace/demo",
      backend: "node-pty",
      createdAt: 1_700_000_000_000,
      source: "paseo-terminal",
    });
    expect(sampleLaunch.source).toBe("paseo-terminal");
    expect(sampleLaunch.reason).toBeUndefined();
    expect(
      GhosttyLaunchEventSchema.parse({
        ...sampleLaunch,
        reason: "launch",
      }).reason,
    ).toBe("launch");
    expect(
      GhosttyLaunchEventSchema.parse({
        ...sampleLaunch,
        reason: "released",
      }).reason,
    ).toBe("released");
    expect(
      GhosttyLaunchEventSchema.safeParse({
        ...sampleLaunch,
        reason: "invalid-reason",
      }).success,
    ).toBe(false);
    expect(
      GhosttyLaunchEventSchema.safeParse({
        ...sampleLaunch,
        source: "unknown-source",
      }).success,
    ).toBe(false);

    expect(
      claimLaunchRequestRpc.input.parse({ workspaceId: "ws-1" }),
    ).toEqual({ workspaceId: "ws-1" });
    expect(
      claimLaunchRequestRpc.input.parse({
        workspaceId: "ws-1",
        requestId: "req-1",
        excludeRequestIds: ["req-other-1", "req-other-2"],
      }),
    ).toEqual({
      workspaceId: "ws-1",
      requestId: "req-1",
      excludeRequestIds: ["req-other-1", "req-other-2"],
    });
    expect(
      claimLaunchRequestRpc.input.safeParse({
        workspaceId: "ws-1",
        excludeRequestIds: [""],
      }).success,
    ).toBe(false);
    expect(
      claimLaunchRequestRpc.input.safeParse({ workspaceId: "" }).success,
    ).toBe(false);
    expect(claimLaunchRequestRpc.output.parse({ launch: null })).toEqual({
      launch: null,
      claimId: null,
      hasActiveLeasedForWorkspace: false,
    });
    expect(
      claimLaunchRequestRpc.output.parse({
        launch: null,
        claimId: null,
        hasActiveLeasedForWorkspace: true,
      }),
    ).toEqual({
      launch: null,
      claimId: null,
      hasActiveLeasedForWorkspace: true,
    });
    expect(
      claimLaunchRequestRpc.output.parse({
        launch: sampleLaunch,
        claimId: "claim-abc",
      }),
    ).toEqual({
      launch: sampleLaunch,
      claimId: "claim-abc",
      hasActiveLeasedForWorkspace: false,
    });
    expect(
      claimLaunchRequestRpc.output.safeParse({
        launch: sampleLaunch,
        claimId: "",
      }).success,
    ).toBe(false);

    expect(
      ackLaunchRequestRpc.input.parse({
        workspaceId: "ws-1",
        requestId: "req-1",
        claimId: "claim-abc",
        outcome: "attached",
        ownerPanelId: "terminal-3",
      }),
    ).toEqual({
      workspaceId: "ws-1",
      requestId: "req-1",
      claimId: "claim-abc",
      outcome: "attached",
      ownerPanelId: "terminal-3",
    });
    expect(
      ackLaunchRequestRpc.input.safeParse({
        workspaceId: "ws-1",
        requestId: "req-1",
        claimId: "claim-abc",
        outcome: "attached",
        ownerPanelId: "",
      }).success,
    ).toBe(false);
    expect(
      ackLaunchRequestRpc.input.parse({
        workspaceId: "ws-1",
        requestId: "req-1",
        claimId: "claim-abc",
        outcome: "confirm",
      }),
    ).toEqual({
      workspaceId: "ws-1",
      requestId: "req-1",
      claimId: "claim-abc",
      outcome: "confirm",
    });
    expect(
      ackLaunchRequestRpc.input.parse({
        workspaceId: "ws-1",
        requestId: "req-1",
        claimId: "claim-abc",
        outcome: "release",
      }),
    ).toEqual({
      workspaceId: "ws-1",
      requestId: "req-1",
      claimId: "claim-abc",
      outcome: "release",
    });
    expect(
      ackLaunchRequestRpc.input.safeParse({
        workspaceId: "ws-1",
        requestId: "req-1",
        outcome: "attached",
      }).success,
    ).toBe(false);
    expect(
      ackLaunchRequestRpc.input.safeParse({
        workspaceId: "ws-1",
        requestId: "req-1",
        claimId: "",
        outcome: "attached",
      }).success,
    ).toBe(false);
    expect(
      ackLaunchRequestRpc.input.safeParse({
        workspaceId: "ws-1",
        requestId: "req-1",
        claimId: "claim-abc",
        outcome: "dropped",
      }).success,
    ).toBe(false);
    expect(
      ackLaunchRequestRpc.input.safeParse({
        workspaceId: "",
        requestId: "req-1",
        claimId: "claim-abc",
        outcome: "attached",
      }).success,
    ).toBe(false);
    expect(ackLaunchRequestRpc.output.parse({ ok: true })).toEqual({
      ok: true,
    });

    expect(launchEventsSub.input.parse({})).toEqual({
      clientPlatform: "unknown",
      desktopRenderer: false,
      gpuSupported: false,
      canOpenPanel: false,
    });
    expect(
      launchEventsSub.input.parse({
        workspaceId: "ws-1",
        workspaceIds: ["ws-1", "ws-2"],
        clientPlatform: "web",
        desktopRenderer: true,
        gpuSupported: true,
        canOpenPanel: true,
      }),
    ).toEqual({
      workspaceId: "ws-1",
      workspaceIds: ["ws-1", "ws-2"],
      clientPlatform: "web",
      desktopRenderer: true,
      gpuSupported: true,
      canOpenPanel: true,
    });
    expect(
      launchEventsSub.input.parse({
        clientPlatform: "native",
        desktopRenderer: false,
      }),
    ).toEqual({
      clientPlatform: "native",
      desktopRenderer: false,
      gpuSupported: false,
      canOpenPanel: false,
    });
    expect(launchEventsSub.input.safeParse({ workspaceId: "" }).success).toBe(
      false,
    );
    expect(
      launchEventsSub.input.safeParse({ workspaceIds: [""] }).success,
    ).toBe(false);
    expect(
      launchEventsSub.input.safeParse({
        workspaceIds: Array.from({ length: 129 }, (_, i) => `ws-${i}`),
      }).success,
    ).toBe(false);
    expect(
      launchEventsSub.input.safeParse({ clientPlatform: "ios" }).success,
    ).toBe(false);
    expect(launchEventsSub.event.parse(sampleLaunch)).toEqual(sampleLaunch);

    expect(
      workspaceSessionsSub.input.parse({ workspaceId: "ws-1" }),
    ).toEqual({ workspaceId: "ws-1" });
    expect(
      workspaceSessionsSub.input.safeParse({ workspaceId: "" }).success,
    ).toBe(false);
    expect(
      workspaceSessionsSub.event.parse({
        sessions: [
          {
            sessionId: "s-1",
            workspaceId: "ws-1",
            cwd: "/tmp",
            shell: "/bin/zsh",
            alive: true,
            exitCode: null,
            createdAt: 1_700_000_000_000,
          },
        ],
      }),
    ).toEqual({
      sessions: [
        {
          sessionId: "s-1",
          workspaceId: "ws-1",
          cwd: "/tmp",
          shell: "/bin/zsh",
          alive: true,
          exitCode: null,
          createdAt: 1_700_000_000_000,
          title: null,
        },
      ],
    });
    expect(
      listSessionsRpc.output.parse({
        sessions: [
          {
            sessionId: "s-2",
            workspaceId: "ws-1",
            cwd: "/tmp",
            shell: "/bin/zsh",
            alive: true,
            exitCode: null,
            createdAt: 1_700_000_000_000,
            ownerPanelId: "terminal-legacy-2",
          },
        ],
      }).sessions[0]?.ownerPanelId,
    ).toBe("terminal-legacy-2");

    expect(cleanupDetachedSessionsRpc.name).toBe(
      "ghostty.sessions.cleanup-detached",
    );
    expect(
      cleanupDetachedSessionsRpc.input.parse({ workspaceId: "ws-1" }),
    ).toEqual({
      workspaceId: "ws-1",
      excludeSessionIds: [],
    });
    expect(
      cleanupDetachedSessionsRpc.input.parse({
        workspaceId: "ws-1",
        excludeSessionIds: ["s-keep-1", "s-keep-2"],
        ownerPanelId: "panel-1",
      }),
    ).toEqual({
      workspaceId: "ws-1",
      excludeSessionIds: ["s-keep-1", "s-keep-2"],
      ownerPanelId: "panel-1",
    });
    expect(
      cleanupDetachedSessionsRpc.input.safeParse({
        workspaceId: "ws-1",
        ownerPanelId: "",
      }).success,
    ).toBe(false);
    expect(
      cleanupDetachedSessionsRpc.input.safeParse({
        workspaceId: "ws-1",
        ownerPanelId: "p".repeat(65),
      }).success,
    ).toBe(false);
    expect(
      cleanupDetachedSessionsRpc.input.safeParse({ workspaceId: "" }).success,
    ).toBe(false);
    expect(
      cleanupDetachedSessionsRpc.input.safeParse({
        workspaceId: "ws-1",
        excludeSessionIds: [""],
      }).success,
    ).toBe(false);
    expect(
      cleanupDetachedSessionsRpc.input.safeParse({
        workspaceId: "ws-1",
        excludeSessionIds: Array.from({ length: 33 }, (_, i) => `s-${i}`),
      }).success,
    ).toBe(false);
    expect(
      cleanupDetachedSessionsRpc.output.parse({ ok: true, closedCount: 2 }),
    ).toEqual({
      ok: true,
      closedCount: 2,
    });
    expect(
      cleanupDetachedSessionsRpc.output.safeParse({
        ok: true,
        closedCount: -1,
      }).success,
    ).toBe(false);
    expect(
      cleanupDetachedSessionsRpc.output.safeParse({
        ok: true,
        closedCount: 1.5,
      }).success,
    ).toBe(false);

    // R6-H1: Tab ownership lease RPCs
    expect(renewTabOwnershipRpc.name).toBe("ghostty.sessions.renew-ownership");
    expect(releaseTabOwnershipRpc.name).toBe("ghostty.sessions.release-ownership");
    expect(
      renewTabOwnershipRpc.input.parse({
        workspaceId: "ws-1",
        tabId: "tab-1",
        sessionIds: ["s-1", "s-2"],
        ttlMs: 900_000,
      }),
    ).toEqual({
      workspaceId: "ws-1",
      tabId: "tab-1",
      sessionIds: ["s-1", "s-2"],
      ttlMs: 900_000,
    });
    expect(
      renewTabOwnershipRpc.input.safeParse({
        workspaceId: "ws-1",
        tabId: "tab-1",
        sessionIds: ["s-1"],
        ttlMs: 9_999,
      }).success,
    ).toBe(false);
    expect(
      renewTabOwnershipRpc.input.safeParse({
        workspaceId: "ws-1",
        tabId: "tab-1",
        sessionIds: Array.from({ length: 17 }, (_, i) => `s-${i}`),
      }).success,
    ).toBe(false);
    expect(
      renewTabOwnershipRpc.output.parse({ ok: true, leasedSessionIds: ["s-1"] }),
    ).toEqual({ ok: true, leasedSessionIds: ["s-1"] });
    expect(
      releaseTabOwnershipRpc.input.parse({ workspaceId: "ws-1", tabId: "tab-1" }),
    ).toEqual({ workspaceId: "ws-1", tabId: "tab-1" });
    expect(
      releaseTabOwnershipRpc.input.parse({
        workspaceId: "ws-1",
        tabId: "tab-1",
        sessionIds: ["s-1"],
      }),
    ).toEqual({ workspaceId: "ws-1", tabId: "tab-1", sessionIds: ["s-1"] });
    expect(releaseTabOwnershipRpc.output.parse({ ok: true })).toEqual({ ok: true });

    // R6-M16: daemonNamespace on listSessionsRpc & listTerminalProfilesRpc
    expect(
      listSessionsRpc.output.parse({
        sessions: [],
        daemonNamespace: "0123456789abcdef",
      }).daemonNamespace,
    ).toBe("0123456789abcdef");
    expect(
      listTerminalProfilesRpc.output.parse({
        profiles: [],
        useGhosttyForPaseoTerminal: true,
        showHeaderLauncher: true,
        minimalMode: true,
        daemonNamespace: "0123456789abcdef",
      }).daemonNamespace,
    ).toBe("0123456789abcdef");

    // R6-M9: transferToken on statFontTransferRpc / readFontChunkRpc & releaseFontTransferRpc
    expect(releaseFontTransferRpc.name).toBe("ghostty.fonts.release-transfer");
    expect(
      statFontTransferRpc.output.parse({
        id: "font-1",
        revision: "0123456789abcdef",
        sizeBytes: 1024,
        sha256: "a".repeat(64),
        sourceFormat: "ttc-extracted",
        transferToken: "0123456789abcdef0123456789abcdef",
      }).transferToken,
    ).toBe("0123456789abcdef0123456789abcdef");
    expect(
      readFontChunkRpc.input.parse({
        id: "font-1",
        offset: 0,
        length: 1024,
        transferToken: "0123456789abcdef0123456789abcdef",
      }).transferToken,
    ).toBe("0123456789abcdef0123456789abcdef");
    expect(
      releaseFontTransferRpc.input.parse({
        transferToken: "0123456789abcdef0123456789abcdef",
      }),
    ).toEqual({ transferToken: "0123456789abcdef0123456789abcdef" });
    expect(releaseFontTransferRpc.input.safeParse({ transferToken: "" }).success).toBe(false);
    expect(releaseFontTransferRpc.output.parse({ ok: true })).toEqual({ ok: true });

    // R6-L6: locked-off fontHinting hint clearly mentions text-shaper@0.1.28 in both locales
    expect(TRANSLATION_RESOURCES.en.settings.fields.fontHinting.hint).toMatch(
      /locked off|disabled/i,
    );
    expect(TRANSLATION_RESOURCES.en.settings.fields.fontHinting.hint).toMatch(
      /text-shaper@0\.1\.28/,
    );
    expect(TRANSLATION_RESOURCES["zh-CN"].settings.fields.fontHinting.hint).toMatch(
      /text-shaper@0\.1\.28/,
    );
  });

  it("validates font metrics, chunked font transfer, diagnostics, and attachment RPC contracts", () => {
    expect(readFontChunkRpc.name).toBe("ghostty.fonts.read-chunk");
    expect(uploadAttachmentChunkRpc.name).toBe("ghostty.attachment.upload-chunk");
    expect(verifyLocalFileRpc.name).toBe("ghostty.attachment.verify-local");

    // FontMetricsSchema
    expect(
      FontMetricsSchema.parse({
        unitsPerEm: 1000,
        ascent: 860,
        descent: -140,
        lineGap: 0,
      }),
    ).toEqual({
      unitsPerEm: 1000,
      ascent: 860,
      descent: -140,
      lineGap: 0,
      capHeight: null,
      xHeight: null,
    });
    expect(
      FontMetricsSchema.safeParse({
        unitsPerEm: 0,
        ascent: 800,
        descent: -200,
        lineGap: 0,
      }).success,
    ).toBe(false);

    // FontDescriptorSchema backward-compatible defaults + full metadata
    expect(
      FontDescriptorSchema.parse({
        id: "font-1",
        name: "PingFang SC",
        kind: "cjk",
        bytes: 12_345_678,
        revision: "0123456789abcdef",
      }),
    ).toEqual({
      id: "font-1",
      name: "PingFang SC",
      kind: "cjk",
      bytes: 12_345_678,
      revision: "0123456789abcdef",
      faceIndex: 0,
      faceName: null,
      weight: null,
      sourceFormat: "sfnt",
      chunkedRecommended: false,
    });
    const fullDesc = FontDescriptorSchema.parse({
      id: "font-ttc-2",
      name: "PingFang SC",
      kind: "cjk",
      bytes: 8_400_000,
      revision: "fedcba9876543210",
      faceIndex: 2,
      faceName: "PingFangSC-Regular",
      weight: 400,
      sourceFormat: "ttc-extracted",
      sha256: "a".repeat(64),
      fileSizeBytes: 75_000_000,
      chunkedRecommended: true,
      metrics: {
        unitsPerEm: 1000,
        ascent: 1060,
        descent: -340,
        lineGap: 0,
        capHeight: 860,
        xHeight: 600,
      },
    });
    expect(fullDesc.sourceFormat).toBe("ttc-extracted");
    expect(fullDesc.faceIndex).toBe(2);
    expect(fullDesc.metrics?.capHeight).toBe(860);
    expect(
      FontDescriptorSchema.safeParse({
        id: "bad-sha",
        name: "Test",
        kind: "primary",
        bytes: 100,
        revision: "abcdef0123456789",
        sha256: "not-hex",
      }).success,
    ).toBe(false);
    expect(
      FontDescriptorSchema.safeParse({
        id: "bad-weight",
        name: "Test",
        kind: "primary",
        bytes: 100,
        revision: "abcdef0123456789",
        weight: 50,
      }).success,
    ).toBe(false);

    // FontDiagnosticEntrySchema & listFontsRpc
    const diagDiscovered = FontDiagnosticEntrySchema.parse({
      slot: "primary",
      familyName: "JetBrains Mono",
      filePath: "/Library/Fonts/JetBrainsMono.ttf",
      status: "discovered",
    });
    expect(diagDiscovered.status).toBe("discovered");
    const diag = FontDiagnosticEntrySchema.parse({
      slot: "cjk",
      familyName: "PingFang SC",
      filePath: "/System/Library/Fonts/PingFang.ttc",
      status: "loaded",
    });
    expect(diag).toEqual({
      slot: "cjk",
      familyName: "PingFang SC",
      faceName: null,
      filePath: "/System/Library/Fonts/PingFang.ttc",
      faceIndex: 0,
      fileSizeBytes: 0,
      deliveredSizeBytes: 0,
      sourceFormat: "none",
      status: "loaded",
      reason: null,
    });
    expect(
      listFontsRpc.input.parse({
        preferredFamily: "JetBrains Mono",
        preferredCjkFamily: "PingFang SC",
      }),
    ).toEqual({
      preferredFamily: "JetBrains Mono",
      preferredCjkFamily: "PingFang SC",
    });
    expect(listFontsRpc.output.parse({ fonts: [fullDesc] })).toEqual({
      fonts: [fullDesc],
      diagnostics: [],
    });

    // readFontChunkRpc bounds
    expect(
      readFontChunkRpc.input.parse({
        id: "font-1",
        revision: "0123456789abcdef",
        offset: 0,
        length: 2 * 1024 * 1024,
      }),
    ).toEqual({
      id: "font-1",
      revision: "0123456789abcdef",
      offset: 0,
      length: 2 * 1024 * 1024,
    });
    expect(
      readFontChunkRpc.input.safeParse({
        id: "font-1",
        offset: -1,
        length: 1024,
      }).success,
    ).toBe(false);
    expect(
      readFontChunkRpc.input.safeParse({
        id: "font-1",
        offset: 256 * 1024 * 1024,
        length: 1024,
      }).success,
    ).toBe(true);
    expect(
      readFontChunkRpc.input.safeParse({
        id: "font-1",
        offset: 256 * 1024 * 1024 + 1,
        length: 1024,
      }).success,
    ).toBe(false);
    expect(
      readFontChunkRpc.input.safeParse({
        id: "font-1",
        offset: 0,
        length: 0,
      }).success,
    ).toBe(false);
    expect(
      readFontChunkRpc.input.safeParse({
        id: "font-1",
        offset: 0,
        length: 4 * 1024 * 1024 + 1,
      }).success,
    ).toBe(false);
    expect(readFontChunkRpc.output.safeParse(new Uint8Array([1, 2, 3])).success).toBe(
      true,
    );

    // statFontTransferRpc bounds (R4-M13)
    expect(statFontTransferRpc.name).toBe("ghostty.fonts.stat");
    expect(
      statFontTransferRpc.input.parse({
        id: "font-1",
        revision: "0123456789abcdef",
      }),
    ).toEqual({
      id: "font-1",
      revision: "0123456789abcdef",
    });
    expect(statFontTransferRpc.input.parse({ id: "font-1" })).toEqual({
      id: "font-1",
    });
    expect(statFontTransferRpc.input.safeParse({ id: "" }).success).toBe(false);
    expect(
      statFontTransferRpc.input.safeParse({ id: "font-1", revision: "" }).success,
    ).toBe(false);
    expect(
      statFontTransferRpc.output.parse({
        id: "font-1",
        revision: "0123456789abcdef",
        sizeBytes: 12_345_678,
        sha256: "b".repeat(64),
        sourceFormat: "ttc-extracted",
      }),
    ).toEqual({
      id: "font-1",
      revision: "0123456789abcdef",
      sizeBytes: 12_345_678,
      sha256: "b".repeat(64),
      sourceFormat: "ttc-extracted",
    });
    expect(
      statFontTransferRpc.output.safeParse({
        id: "font-1",
        revision: "0123456789abcdef",
        sizeBytes: 128,
        sha256: "NOT-VALID-SHA",
        sourceFormat: "sfnt",
      }).success,
    ).toBe(false);
    expect(
      statFontTransferRpc.output.safeParse({
        id: "font-1",
        revision: "0123456789abcdef",
        sizeBytes: -1,
        sha256: "a".repeat(64),
        sourceFormat: "sfnt",
      }).success,
    ).toBe(false);

    // uploadAttachmentChunkRpc top-level Uint8Array wire contract + GAF\x01 framing
    const sampleChunk = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    expect(
      UploadAttachmentChunkMetaSchema.parse({
        uploadId: "upload_12345678",
        fileName: "screenshot.png",
        totalSize: 4,
        offset: 0,
        isFinal: true,
      }),
    ).toEqual({
      uploadId: "upload_12345678",
      fileName: "screenshot.png",
      mimeType: "application/octet-stream",
      totalSize: 4,
      offset: 0,
      isFinal: true,
    });
    expect(
      UploadAttachmentChunkMetaSchema.safeParse({
        uploadId: "short",
        fileName: "a.png",
        totalSize: 4,
        offset: 0,
        isFinal: true,
      }).success,
    ).toBe(false);
    expect(
      UploadAttachmentChunkMetaSchema.safeParse({
        uploadId: "upload_12345678",
        fileName: "a.png",
        totalSize: 24 * 1024 * 1024 + 1,
        offset: 0,
        isFinal: true,
      }).success,
    ).toBe(false);

    const encodedFrame = encodeAttachmentChunkFrame(
      {
        uploadId: "upload_12345678",
        fileName: "screenshot.png",
        totalSize: 4,
        offset: 0,
        isFinal: true,
      },
      sampleChunk,
    );
    expect(uploadAttachmentChunkRpc.input.safeParse(encodedFrame).success).toBe(
      true,
    );
    // Rejects plain JSON objects (Paseo requires top-level Uint8Array for binary frames)
    expect(
      uploadAttachmentChunkRpc.input.safeParse({
        uploadId: "upload_12345678",
        chunk: sampleChunk,
      }).success,
    ).toBe(false);

    expect(encodedFrame.byteLength).toBeGreaterThan(
      ATTACHMENT_FRAME_HEADER_BYTES + sampleChunk.byteLength,
    );
    const decodedFrame = decodeAttachmentChunkFrame(encodedFrame);
    expect(decodedFrame).not.toBeNull();
    expect(decodedFrame?.meta).toEqual({
      uploadId: "upload_12345678",
      fileName: "screenshot.png",
      mimeType: "application/octet-stream",
      totalSize: 4,
      offset: 0,
      isFinal: true,
    });
    expect(Array.from(decodedFrame!.chunk)).toEqual(Array.from(sampleChunk));

    // Corrupt / truncated / invalid-meta frames decode cleanly to null
    expect(decodeAttachmentChunkFrame(new Uint8Array([0x47, 0x41, 0x46]))).toBeNull();
    const badMagic = encodedFrame.slice();
    badMagic[0] = 0x58;
    expect(decodeAttachmentChunkFrame(badMagic)).toBeNull();
    const truncatedMeta = encodedFrame.slice(0, ATTACHMENT_FRAME_HEADER_BYTES + 4);
    expect(decodeAttachmentChunkFrame(truncatedMeta)).toBeNull();
    const badJsonFrame = new Uint8Array(ATTACHMENT_FRAME_HEADER_BYTES + 4);
    badJsonFrame.set([0x47, 0x41, 0x46, 0x01, 0, 0, 0, 4, 0x7b, 0x7b, 0x7b, 0x7b]);
    expect(decodeAttachmentChunkFrame(badJsonFrame)).toBeNull();

    expect(
      uploadAttachmentChunkRpc.output.parse({
        ok: true,
        completed: true,
        path: "/tmp/paseo-ghostty-attachments-abc/pasted.png",
        sizeBytes: 4,
      }),
    ).toEqual({
      ok: true,
      completed: true,
      path: "/tmp/paseo-ghostty-attachments-abc/pasted.png",
      sizeBytes: 4,
      error: null,
    });

    // verifyLocalFileRpc bounds (including R4-M4 sampleSha256 & sampleBytes)
    expect(
      verifyLocalFileRpc.input.parse({
        filePath: "/Users/dev/Desktop/shot.png",
        expectedSize: 1024,
        sampleSha256: "c".repeat(64),
        sampleBytes: 65536,
      }),
    ).toEqual({
      filePath: "/Users/dev/Desktop/shot.png",
      expectedSize: 1024,
      sampleSha256: "c".repeat(64),
      sampleBytes: 65536,
    });
    expect(
      verifyLocalFileRpc.input.safeParse({
        filePath: "/Users/dev/Desktop/shot.png",
        sampleSha256: "C".repeat(64),
      }).success,
    ).toBe(false);
    expect(
      verifyLocalFileRpc.input.safeParse({
        filePath: "/Users/dev/Desktop/shot.png",
        sampleBytes: 0,
      }).success,
    ).toBe(false);
    expect(
      verifyLocalFileRpc.input.safeParse({
        filePath: "/Users/dev/Desktop/shot.png",
        sampleBytes: 65537,
      }).success,
    ).toBe(false);
    // R5-M7: fullSha256 validation
    expect(
      verifyLocalFileRpc.input.parse({
        filePath: "/Users/dev/Desktop/shot.png",
        expectedSize: 1024,
        fullSha256: "d".repeat(64),
      }),
    ).toEqual({
      filePath: "/Users/dev/Desktop/shot.png",
      expectedSize: 1024,
      fullSha256: "d".repeat(64),
    });
    expect(
      verifyLocalFileRpc.input.safeParse({
        filePath: "/Users/dev/Desktop/shot.png",
        fullSha256: "D".repeat(64),
      }).success,
    ).toBe(true);
    expect(
      verifyLocalFileRpc.input.safeParse({
        filePath: "/Users/dev/Desktop/shot.png",
        fullSha256: "not-a-sha256",
      }).success,
    ).toBe(false);

    // R5-M5 / R5-M6: 128-char uploadId, ownerToken, batchId & abortAttachmentUploadRpc
    expect(abortAttachmentUploadRpc.name).toBe("ghostty.attachment.abort-upload");
    const longUploadId = `u_${"a".repeat(126)}`;
    expect(
      UploadAttachmentChunkMetaSchema.parse({
        uploadId: longUploadId,
        fileName: "batch-item.png",
        totalSize: 4,
        offset: 0,
        isFinal: true,
        ownerToken: "owner-tok-123",
        batchId: "batch-001",
      }),
    ).toEqual({
      uploadId: longUploadId,
      fileName: "batch-item.png",
      mimeType: "application/octet-stream",
      totalSize: 4,
      offset: 0,
      isFinal: true,
      ownerToken: "owner-tok-123",
      batchId: "batch-001",
    });
    expect(
      UploadAttachmentChunkMetaSchema.safeParse({
        uploadId: "x".repeat(129),
        fileName: "a.png",
        totalSize: 4,
        offset: 0,
        isFinal: true,
      }).success,
    ).toBe(false);
    const taggedFrame = encodeAttachmentChunkFrame(
      {
        uploadId: longUploadId,
        fileName: "batch-item.png",
        totalSize: 4,
        offset: 0,
        isFinal: true,
        ownerToken: "owner-tok-123",
        batchId: "batch-001",
      },
      sampleChunk,
    );
    expect(decodeAttachmentChunkFrame(taggedFrame)?.meta).toEqual({
      uploadId: longUploadId,
      fileName: "batch-item.png",
      mimeType: "application/octet-stream",
      totalSize: 4,
      offset: 0,
      isFinal: true,
      ownerToken: "owner-tok-123",
      batchId: "batch-001",
    });
    expect(
      abortAttachmentUploadRpc.input.parse({
        uploadId: longUploadId,
        ownerToken: "owner-tok-123",
      }),
    ).toEqual({
      uploadId: longUploadId,
      ownerToken: "owner-tok-123",
    });
    expect(abortAttachmentUploadRpc.input.safeParse({ uploadId: "" }).success).toBe(false);
    expect(abortAttachmentUploadRpc.input.safeParse({ uploadId: "x".repeat(129) }).success).toBe(
      false,
    );
    expect(abortAttachmentUploadRpc.output.parse({ ok: true })).toEqual({ ok: true });

    // R5-H1: sessionWatchSub ("ghostty.session.watch") bounds & schema
    expect(sessionWatchSub.name).toBe("ghostty.session.watch");
    expect(sessionWatchSub.name).not.toBe(workspaceSessionsSub.name);
    expect(
      sessionWatchSub.input.parse({
        workspaceId: "ws-1",
        sessionIds: ["sess-1", "sess-2"],
      }),
    ).toEqual({
      workspaceId: "ws-1",
      sessionIds: ["sess-1", "sess-2"],
    });
    expect(
      sessionWatchSub.input.safeParse({ workspaceId: "ws-1", sessionIds: [] }).success,
    ).toBe(true);
    expect(
      sessionWatchSub.input.safeParse({ workspaceId: "ws-1", sessionIds: [""] }).success,
    ).toBe(false);
    expect(
      sessionWatchSub.input.safeParse({
        workspaceId: "ws-1",
        sessionIds: Array.from({ length: 17 }, (_, i) => `s-${i}`),
      }).success,
    ).toBe(false);
    expect(
      SessionWatchEventSchema.parse({
        sessionId: "sess-1",
        exists: true,
        alive: true,
        exitCode: null,
        title: "Build",
      }),
    ).toEqual({
      sessionId: "sess-1",
      exists: true,
      alive: true,
      exitCode: null,
      title: "Build",
    });
    expect(
      sessionWatchSub.event.parse({
        sessionId: "sess-1",
        exists: false,
        alive: false,
        exitCode: 0,
      }),
    ).toEqual({
      sessionId: "sess-1",
      exists: false,
      alive: false,
      exitCode: 0,
      title: null,
    });
    expect(
      verifyLocalFileRpc.input.safeParse({ filePath: "" }).success,
    ).toBe(false);
    expect(
      verifyLocalFileRpc.output.parse({ exists: false }),
    ).toEqual({
      exists: false,
      normalizedPath: null,
    });
  });

  it("enforces top-level Uint8Array wire contracts, offset resume, and host-owned font settings", () => {
    expect(sessionOutputSub.input.parse({ sessionId: "s-1" })).toEqual({
      sessionId: "s-1",
      fromOffset: 0,
      mode: "reconstruct",
    });
    expect(
      sessionOutputSub.input.parse({
        sessionId: "s-1",
        fromOffset: 0,
        mode: "initial",
      }),
    ).toEqual({
      sessionId: "s-1",
      fromOffset: 0,
      mode: "initial",
    });
    expect(
      sessionOutputSub.input.parse({
        sessionId: "s-1",
        fromOffset: 2048,
        mode: "continue",
        viewerId: "viewer-out-1",
      }),
    ).toEqual({
      sessionId: "s-1",
      fromOffset: 2048,
      mode: "continue",
      viewerId: "viewer-out-1",
    });
    expect(
      sessionOutputSub.input.safeParse({ sessionId: "s-1", viewerId: "" })
        .success,
    ).toBe(false);
    expect(
      sessionOutputSub.input.safeParse({
        sessionId: "s-1",
        viewerId: "v".repeat(65),
      }).success,
    ).toBe(false);
    expect(
      sessionStatusSub.input.parse({
        sessionId: "s-1",
        viewerId: "viewer-status-1",
      }),
    ).toEqual({
      sessionId: "s-1",
      viewerId: "viewer-status-1",
    });
    expect(
      sessionStatusSub.input.safeParse({ sessionId: "s-1", viewerId: "" })
        .success,
    ).toBe(false);
    expect(
      sessionStatusSub.input.safeParse({
        sessionId: "s-1",
        viewerId: "v".repeat(65),
      }).success,
    ).toBe(false);
    expect(
      sessionOutputSub.input.safeParse({ sessionId: "s-1", mode: "unknown" })
        .success,
    ).toBe(false);
    expect(
      sessionOutputSub.input.safeParse({ sessionId: "s-1", fromOffset: -1 })
        .success,
    ).toBe(false);

    const bytes = new Uint8Array([0x1b, 0x5b, 0x33, 0x32, 0x6d]);
    expect(sessionOutputSub.event.safeParse(bytes).success).toBe(true);
    expect(
      sessionOutputSub.event.safeParse(Buffer.from("hello", "utf8")).success,
    ).toBe(true);
    expect(sessionOutputSub.event.safeParse({ data: bytes }).success).toBe(
      false,
    );
    expect(sessionOutputSub.event.safeParse("plain text").success).toBe(false);

    const parsedFontsInput = listFontsRpc.input.parse({
      preferredFamily: "Menlo",
      customFontPath: "/etc/passwd",
    } as Record<string, unknown>);
    expect(parsedFontsInput).toEqual({ preferredFamily: "Menlo" });
    expect("customFontPath" in parsedFontsInput).toBe(false);

    expect(
      listFontsRpc.output.safeParse({
        fonts: [
          {
            id: "font-0",
            name: "JetBrainsMono-Regular.ttf",
            kind: "primary",
            bytes: 123_456,
            revision: "rev-1234",
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      listFontsRpc.output.safeParse({
        fonts: [
          {
            id: "font-0",
            name: "JetBrainsMono-Regular.ttf",
            kind: "primary",
            bytes: 123_456,
          },
        ],
      }).success,
    ).toBe(false);

    expect(readFontFileRpc.input.safeParse({ id: "font-0" }).success).toBe(
      true,
    );
    expect(
      readFontFileRpc.input.safeParse({ id: "font-0", revision: "rev-1234" })
        .success,
    ).toBe(true);
    expect(
      readFontFileRpc.input.safeParse({ id: "font-0", revision: "" }).success,
    ).toBe(false);
    expect(readFontFileRpc.input.safeParse({ id: "" }).success).toBe(false);
    expect(readFontFileRpc.output.safeParse(bytes).success).toBe(true);
    expect(readFontFileRpc.output.safeParse({ bytes }).success).toBe(false);
    expect(readFontFileRpc.output.safeParse("base64").success).toBe(false);
  });

  it("formats and parses stream offset-gap and overflow recovery errors", () => {
    expect(STREAM_ERROR_OFFSET_GAP_PREFIX).toBe("ERR_OFFSET_GAP:");
    expect(STREAM_ERROR_OVERFLOW_PREFIX).toBe("ERR_BACKPRESSURE_OVERFLOW:");

    expect(
      parseStreamRecoveryError(formatStreamRecoveryError("offset_gap", 4096)),
    ).toEqual({ kind: "offset_gap", nextOffset: 4096 });
    expect(
      parseStreamRecoveryError(formatStreamRecoveryError("overflow", 16384)),
    ).toEqual({ kind: "overflow", nextOffset: 16384 });
    expect(
      parseStreamRecoveryError("Subscription closed: ERR_OFFSET_GAP:0"),
    ).toEqual({ kind: "offset_gap", nextOffset: 0 });
    expect(
      parseStreamRecoveryError(
        "ERR_BACKPRESSURE_OVERFLOW:8192 subscriber lagged",
      ),
    ).toEqual({ kind: "overflow", nextOffset: 8192 });

    expect(parseStreamRecoveryError("ERR_OFFSET_GAP:-1")).toBeNull();
    expect(parseStreamRecoveryError("ERR_OFFSET_GAP:12.5")).toBeNull();
    expect(parseStreamRecoveryError("ERR_OFFSET_GAP:notanumber")).toBeNull();
    expect(parseStreamRecoveryError("generic error")).toBeNull();
  });

  it("validates session status discriminated union events", () => {
    expect(
      sessionStatusSub.event.safeParse({
        type: "connected",
        shell: "/bin/zsh",
        cwd: "/tmp",
        backend: "python-pty",
      }).success,
    ).toBe(true);
    expect(
      sessionStatusSub.event.safeParse({ type: "exit", exitCode: 0 }).success,
    ).toBe(true);
    expect(
      sessionStatusSub.event.safeParse({
        type: "error",
        message: "PTY failed",
      }).success,
    ).toBe(true);
    expect(
      sessionStatusSub.event.safeParse({ type: "unknown" }).success,
    ).toBe(false);
  });
});

describe("shared/stream-frame", () => {
  it("encodes and decodes binary stream frames with exact 24-byte headers and subarray safety", () => {
    const payload = new Uint8Array([0x1b, 0x5b, 0x33, 0x32, 0x6d, 0x4f, 0x4b]);
    const largeOffset = Number.MAX_SAFE_INTEGER - 1024;
    expect(STREAM_FLAG_STARTUP_PROBE).toBe(256);
    const flags =
      STREAM_FLAG_REPLAY |
      STREAM_FLAG_REPLAY_END |
      STREAM_FLAG_GAP_RESET |
      STREAM_FLAG_CATCHUP |
      STREAM_FLAG_SESSION_ALIVE |
      STREAM_FLAG_SESSION_EXITED |
      STREAM_FLAG_PRIMARY_VIEWER |
      STREAM_FLAG_INITIAL |
      STREAM_FLAG_STARTUP_PROBE;

    const encoded = encodeStreamFrame({
      flags,
      offset: largeOffset,
      streamGeneration: 42,
      payload,
    });
    expect(encoded.byteLength).toBe(
      STREAM_FRAME_HEADER_BYTES + payload.byteLength,
    );
    expect(Array.from(encoded.subarray(0, 4))).toEqual([
      0x47, 0x54, 0x46, 0x01,
    ]);

    // Verify decoding from a subarray with non-zero byteOffset works identically.
    const padded = new Uint8Array(encoded.byteLength + 6);
    padded.set(encoded, 3);
    const viewSlice = padded.subarray(3, 3 + encoded.byteLength);

    const decoded = decodeStreamFrame(viewSlice);
    expect(decoded).not.toBeNull();
    expect(decoded?.flags).toBe(flags);
    expect(decoded?.isReplay).toBe(true);
    expect(decoded?.isReplayEnd).toBe(true);
    expect(decoded?.isGapReset).toBe(true);
    expect(decoded?.isCatchup).toBe(true);
    expect(decoded?.isSessionAlive).toBe(true);
    expect(decoded?.isSessionExited).toBe(true);
    expect(decoded?.isPrimaryViewer).toBe(true);
    expect(decoded?.isInitial).toBe(true);
    expect(decoded?.isStartupProbe).toBe(true);
    expect(decoded?.offset).toBe(largeOffset);
    expect(decoded?.streamGeneration).toBe(42);
    expect(Array.from(decoded?.payload ?? [])).toEqual(Array.from(payload));

    // Decoded payload must be isolated from mutating the source buffer.
    viewSlice[STREAM_FRAME_HEADER_BYTES] = 0x00;
    expect(decoded?.payload[0]).toBe(0x1b);
  });

  it("rejects invalid encode inputs and corrupt or truncated binary frames", () => {
    const empty = new Uint8Array(0);
    expect(() =>
      encodeStreamFrame({ offset: -1, streamGeneration: 1, payload: empty }),
    ).toThrow(RangeError);
    expect(() =>
      encodeStreamFrame({ offset: 1.5, streamGeneration: 1, payload: empty }),
    ).toThrow(RangeError);
    expect(() =>
      encodeStreamFrame({
        offset: Number.MAX_SAFE_INTEGER,
        streamGeneration: 1,
        payload: new Uint8Array([1]),
      }),
    ).toThrow(RangeError);
    expect(() =>
      encodeStreamFrame({ offset: 0, streamGeneration: -1, payload: empty }),
    ).toThrow(RangeError);
    expect(() =>
      encodeStreamFrame({
        flags: -1,
        offset: 0,
        streamGeneration: 1,
        payload: empty,
      }),
    ).toThrow(RangeError);

    expect(decodeStreamFrame(new Uint8Array(23))).toBeNull();

    const valid = encodeStreamFrame({
      offset: 100,
      streamGeneration: 7,
      payload: new Uint8Array([1, 2, 3]),
    });

    const badMagic = valid.slice();
    badMagic[0] = 0x00;
    expect(decodeStreamFrame(badMagic)).toBeNull();

    const badLength = valid.slice();
    new DataView(badLength.buffer).setUint32(20, 99, false);
    expect(decodeStreamFrame(badLength)).toBeNull();

    const truncatedPayload = valid.subarray(0, valid.byteLength - 1);
    expect(decodeStreamFrame(truncatedPayload)).toBeNull();

    const nanOffset = valid.slice();
    new DataView(nanOffset.buffer).setFloat64(8, Number.NaN, false);
    expect(decodeStreamFrame(nanOffset)).toBeNull();

    const negativeOffset = valid.slice();
    new DataView(negativeOffset.buffer).setFloat64(8, -10, false);
    expect(decodeStreamFrame(negativeOffset)).toBeNull();

    const negZeroOffset = valid.slice();
    new DataView(negZeroOffset.buffer).setFloat64(8, -0, false);
    expect(decodeStreamFrame(negZeroOffset)).toBeNull();

    const fractionalOffset = valid.slice();
    new DataView(fractionalOffset.buffer).setFloat64(8, 12.25, false);
    expect(decodeStreamFrame(fractionalOffset)).toBeNull();

    const overflowOffset = valid.slice();
    new DataView(overflowOffset.buffer).setFloat64(
      8,
      Number.MAX_SAFE_INTEGER,
      false,
    );
    expect(decodeStreamFrame(overflowOffset)).toBeNull();
  });

  it("reconciles exact continuation, transparent-reconnect duplicates, partial overlap, forward gaps, and zero-byte REPLAY_END", () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const makeDecoded = (
      offset: number,
      text: string,
      flags = 0,
      streamGeneration = 1,
    ) => {
      const decoded = decodeStreamFrame(
        encodeStreamFrame({
          offset,
          flags,
          streamGeneration,
          payload: encoder.encode(text),
        }),
      );
      if (!decoded) {
        throw new Error("Expected valid frame");
      }
      return decoded;
    };

    // Exact continuation from 0 -> 5 (initial startup output with STREAM_FLAG_INITIAL)
    const r1 = reconcileStreamFrame(
      0,
      makeDecoded(0, "hello", STREAM_FLAG_INITIAL | STREAM_FLAG_PRIMARY_VIEWER),
    );
    expect(r1.kind).toBe("apply");
    if (r1.kind === "apply") {
      expect(decoder.decode(r1.bytes)).toBe("hello");
      expect(r1.nextOffset).toBe(5);
      expect(r1.isReplay).toBe(false);
      expect(r1.isReplayEnd).toBe(false);
      expect(r1.isCatchup).toBe(false);
      expect(r1.isInitial).toBe(true);
      expect(r1.isPrimaryViewer).toBe(true);
    }

    // Full duplicate (e.g. transparent reconnect re-sending 0..5)
    const rDup = reconcileStreamFrame(
      5,
      makeDecoded(0, "hello", STREAM_FLAG_REPLAY, 2),
    );
    expect(rDup).toEqual({ kind: "duplicate" });

    // Partial overlap (client at 5, server sends 2..9 -> only suffix "5678" applied)
    const rOverlap = reconcileStreamFrame(
      5,
      makeDecoded(2, "2345678", STREAM_FLAG_REPLAY, 2),
    );
    expect(rOverlap.kind).toBe("apply");
    if (rOverlap.kind === "apply") {
      expect(decoder.decode(rOverlap.bytes)).toBe("5678");
      expect(rOverlap.nextOffset).toBe(9);
      expect(rOverlap.isReplay).toBe(true);
      expect(rOverlap.isReplayEnd).toBe(false);
      expect(rOverlap.isCatchup).toBe(false);
    }

    // Catch-up continuation preserves isCatchup=true while keeping isReplay=false
    const rCatchup = reconcileStreamFrame(
      9,
      makeDecoded(9, "sync", STREAM_FLAG_CATCHUP, 2),
    );
    expect(rCatchup.kind).toBe("apply");
    if (rCatchup.kind === "apply") {
      expect(decoder.decode(rCatchup.bytes)).toBe("sync");
      expect(rCatchup.nextOffset).toBe(13);
      expect(rCatchup.isReplay).toBe(false);
      expect(rCatchup.isReplayEnd).toBe(false);
      expect(rCatchup.isCatchup).toBe(true);
    }

    // Zero-byte STREAM_FLAG_REPLAY_END boundary carrying ALIVE + PRIMARY_VIEWER flags at exact appliedOffset (13)
    const rReplayEnd = reconcileStreamFrame(
      13,
      makeDecoded(
        13,
        "",
        STREAM_FLAG_CATCHUP |
          STREAM_FLAG_REPLAY_END |
          STREAM_FLAG_SESSION_ALIVE |
          STREAM_FLAG_PRIMARY_VIEWER,
        2,
      ),
    );
    expect(rReplayEnd.kind).toBe("apply");
    if (rReplayEnd.kind === "apply") {
      expect(rReplayEnd.bytes.byteLength).toBe(0);
      expect(rReplayEnd.nextOffset).toBe(13);
      expect(rReplayEnd.isReplay).toBe(false);
      expect(rReplayEnd.isReplayEnd).toBe(true);
      expect(rReplayEnd.isCatchup).toBe(true);
      expect(rReplayEnd.isSessionAlive).toBe(true);
      expect(rReplayEnd.isSessionExited).toBe(false);
      expect(rReplayEnd.isPrimaryViewer).toBe(true);
    }

    // Zero-byte ordered STREAM_FLAG_SESSION_EXITED control frame at exact appliedOffset (13)
    const rExited = reconcileStreamFrame(
      13,
      makeDecoded(13, "", STREAM_FLAG_SESSION_EXITED, 2),
    );
    expect(rExited.kind).toBe("apply");
    if (rExited.kind === "apply") {
      expect(rExited.bytes.byteLength).toBe(0);
      expect(rExited.nextOffset).toBe(13);
      expect(rExited.isSessionExited).toBe(true);
      expect(rExited.isSessionAlive).toBe(false);
      expect(rExited.isPrimaryViewer).toBe(false);
    }

    // Zero-byte mid-stream primary-viewer promotion frame propagates cleanly
    const rPrimary = reconcileStreamFrame(
      13,
      makeDecoded(
        13,
        "",
        STREAM_FLAG_SESSION_ALIVE | STREAM_FLAG_PRIMARY_VIEWER,
        2,
      ),
    );
    expect(rPrimary.kind).toBe("apply");
    if (rPrimary.kind === "apply") {
      expect(rPrimary.bytes.byteLength).toBe(0);
      expect(rPrimary.nextOffset).toBe(13);
      expect(rPrimary.isSessionAlive).toBe(true);
      expect(rPrimary.isPrimaryViewer).toBe(true);
    }

    // Zero-byte frame without control flags is ignored as duplicate
    expect(reconcileStreamFrame(13, makeDecoded(13, "", 0, 2))).toEqual({
      kind: "duplicate",
    });

    // Replayed duplicate payload frame carrying ALIVE+PRIMARY_VIEWER (without REPLAY_END/EXITED) stays deduplicated
    expect(
      reconcileStreamFrame(
        13,
        makeDecoded(
          9,
          "sync",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          3,
        ),
      ),
    ).toEqual({ kind: "duplicate" });

    // Combined replay+end covering exact cursor boundary delivers 0 duplicate bytes while signaling isReplayEnd + flags
    const rDupEnd = reconcileStreamFrame(
      13,
      makeDecoded(
        9,
        "sync",
        STREAM_FLAG_REPLAY |
          STREAM_FLAG_REPLAY_END |
          STREAM_FLAG_SESSION_ALIVE |
          STREAM_FLAG_PRIMARY_VIEWER,
        3,
      ),
    );
    expect(rDupEnd.kind).toBe("apply");
    if (rDupEnd.kind === "apply") {
      expect(rDupEnd.bytes.byteLength).toBe(0);
      expect(rDupEnd.nextOffset).toBe(13);
      expect(rDupEnd.isReplay).toBe(true);
      expect(rDupEnd.isReplayEnd).toBe(true);
      expect(rDupEnd.isCatchup).toBe(false);
      expect(rDupEnd.isSessionAlive).toBe(true);
      expect(rDupEnd.isSessionExited).toBe(false);
      expect(rDupEnd.isPrimaryViewer).toBe(true);
    }

    // Confirmed forward gap (client at 13, frame starts at 20)
    const rGap = reconcileStreamFrame(13, makeDecoded(20, "after-gap", 0, 3));
    expect(rGap).toEqual({
      kind: "gap",
      expectedOffset: 13,
      actualOffset: 20,
    });
  });

  it("reconciles STREAM_FLAG_STARTUP_PROBE without advancing nextOffset while preserving gap detection (R8-H1/R8-M1)", () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const makeProbe = (offset: number, text: string, extraFlags = 0) => {
      const decoded = decodeStreamFrame(
        encodeStreamFrame({
          offset,
          flags:
            STREAM_FLAG_STARTUP_PROBE |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_PRIMARY_VIEWER |
            extraFlags,
          streamGeneration: 5,
          payload: encoder.encode(text),
        }),
      );
      if (!decoded) {
        throw new Error("Expected valid startup probe frame");
      }
      return decoded;
    };

    // Historical startup probe (offset 0..11) on promoted secondary already at appliedOffset=50:
    // MUST apply full payload out-of-band (not dropped as duplicate) AND leave nextOffset unchanged at 50
    const rProbePast = reconcileStreamFrame(50, makeProbe(0, "boot\x1b[c\x1b[6n"));
    expect(rProbePast.kind).toBe("apply");
    if (rProbePast.kind === "apply") {
      expect(decoder.decode(rProbePast.bytes)).toBe("boot\x1b[c\x1b[6n");
      expect(rProbePast.nextOffset).toBe(50);
      expect(rProbePast.isStartupProbe).toBe(true);
      expect(rProbePast.isInitial).toBe(true);
      expect(rProbePast.isPrimaryViewer).toBe(true);
    }

    // Startup probe whose payload extends past appliedOffset (offset 45..60, appliedOffset=50):
    // MUST still leave nextOffset untouched at 50
    const rProbeCross = reconcileStreamFrame(
      50,
      makeProbe(45, "0123456789abcde", STREAM_FLAG_REPLAY_END),
    );
    expect(rProbeCross.kind).toBe("apply");
    if (rProbeCross.kind === "apply") {
      expect(decoder.decode(rProbeCross.bytes)).toBe("0123456789abcde");
      expect(rProbeCross.nextOffset).toBe(50);
      expect(rProbeCross.isStartupProbe).toBe(true);
      expect(rProbeCross.isReplayEnd).toBe(true);
    }

    // Startup probe starting AFTER appliedOffset (offset 60 > 50) still detects gap
    const rProbeGap = reconcileStreamFrame(50, makeProbe(60, "\x1b[c"));
    expect(rProbeGap).toEqual({
      kind: "gap",
      expectedOffset: 50,
      actualOffset: 60,
    });
  });

  it("normalizes startup query replies into canonical deduplication keys via computeStartupReplyKey (R8-H1/R8-M1)", () => {
    // Different emulator DA1 variants map to identical canonical keys
    expect(computeStartupReplyKey("\x1b[?62;22c", 0)).toBe("startup:da1:0");
    expect(computeStartupReplyKey("\x1b[?62;1;2;6c", 0)).toBe("startup:da1:0");
    expect(computeStartupReplyKey("\x1b[?64;1;2;6;9;15;18;21;22c", 2)).toBe(
      "startup:da1:2",
    );

    // DA2 variants
    expect(computeStartupReplyKey("\x1b[>0;10;1c", 0)).toBe("startup:da2:0");
    expect(computeStartupReplyKey("\x1b[>1;10;0c", 1)).toBe("startup:da2:1");

    // DSR & CPR
    expect(computeStartupReplyKey("\x1b[0n", 0)).toBe("startup:dsr:0");
    expect(computeStartupReplyKey("\x1b[1;1R", 0)).toBe("startup:cpr:0");
    expect(computeStartupReplyKey("\x1b[12;34R", 0)).toBe("startup:cpr:0");

    // OSC 10/11/12 regardless of RGB value or BEL vs ST terminator
    expect(
      computeStartupReplyKey("\x1b]10;rgb:e6e6/eded/f3f3\x1b\\", 0),
    ).toBe("startup:osc10:0");
    expect(computeStartupReplyKey("\x1b]10;rgb:ffff/ffff/ffff\x07", 0)).toBe(
      "startup:osc10:0",
    );
    expect(
      computeStartupReplyKey("\x1b]11;rgb:1111/1313/1818\x1b\\", 0),
    ).toBe("startup:osc11:0");
    expect(computeStartupReplyKey("\x1b]12;rgb:7a7a/a2a2/f7f7\x07", 1)).toBe(
      "startup:osc12:1",
    );

    // XTVERSION & Kitty keyboard
    expect(computeStartupReplyKey("\x1bP>|ghostty-terminal\x1b\\", 0)).toBe(
      "startup:xtversion:0",
    );
    expect(computeStartupReplyKey("\x1bP>|ghostty 1.1.0\x1b\\", 0)).toBe(
      "startup:xtversion:0",
    );
    expect(computeStartupReplyKey("\x1b[?0u", 0)).toBe("startup:kitty-kbd:0");
    expect(computeStartupReplyKey("\x1b[?1u", 1)).toBe("startup:kitty-kbd:1");
    expect(computeStartupReplyKey("\x1b[>4;0m", 0)).toBe("startup:mok:0");
    expect(computeStartupReplyKey("\x1b[>4;2m", 1)).toBe("startup:mok:1");

    // Fallback FNV-1a hex is deterministic and clamps invalid occurrenceIndex to 0
    const fallbackA = computeStartupReplyKey("\x1b[?2004;2$y", 0);
    const fallbackB = computeStartupReplyKey("\x1b[?2004;2$y", -3);
    expect(fallbackA).toMatch(/^startup:raw-[0-9a-f]{8}:0$/);
    expect(fallbackB).toBe(fallbackA);
    expect(computeStartupReplyKey("\x1b[?2004;2$y", 2)).toMatch(
      /^startup:raw-[0-9a-f]{8}:2$/,
    );
  });

  it("extracts standard VT startup queries and canonical replyIds via extractStartupQueryReplies (R8-H1/R8-M1)", () => {
    const encoder = new TextEncoder();

    expect(extractStartupQueryReplies(new Uint8Array(0))).toEqual([]);
    expect(
      extractStartupQueryReplies(
        encoder.encode("hello \x1b[32mgreen 中文🚀\x1b[0m\r\n"),
      ),
    ).toEqual([]);

    // Mixed text, UTF-8, ANSI SGR, duplicate DA1, DA2, DSR, CPR, XTVERSION, Kitty, and OSC 10/11/12 (BEL + ST)
    const startupPayload = [
      "nvim-boot \x1b[38;5;214m中文🚀\x1b[0m",
      "\x1b[c", // DA1 #0
      "\x1b[>0c", // DA2 #0
      "\x1b[5n", // DSR #0
      "\x1b[6n", // CPR #0
      "\x1b[>q", // XTVERSION #0
      "\x1b[?u", // Kitty #0
      "\x1b]10;?\x07", // OSC 10 (BEL)
      "\x1b]11;?\x1b\\", // OSC 11 (ST)
      "\x1b]12;?\x07", // OSC 12 (BEL)
      "\x1b]0;Window Title\x07", // non-query OSC title -> ignored
      "\x1b]10;?", // unclosed OSC immediately interrupted by DA1 #1 -> ignored, DA1 parsed!
      "\x1b[0c", // DA1 #1
      "\x1b[>c", // DA2 #1
      "\x1b[>0q", // XTVERSION #1
    ].join("");

    const extracted = extractStartupQueryReplies(
      encoder.encode(startupPayload),
      {
        cols: 120,
        rows: 36,
        fgHex: "#abc",
        bgHex: "#123456",
        cursorHex: "#ff00aa",
      },
    );

    expect(extracted).toEqual([
      { reply: "\x1b[?62;22c", replyId: "startup:da1:0" },
      { reply: "\x1b[>0;10;1c", replyId: "startup:da2:0" },
      { reply: "\x1b[0n", replyId: "startup:dsr:0" },
      { reply: "\x1b[1;1R", replyId: "startup:cpr:0" },
      { reply: "\x1bP>|ghostty-terminal\x1b\\", replyId: "startup:xtversion:0" },
      { reply: "\x1b[?0u", replyId: "startup:kitty-kbd:0" },
      { reply: "\x1b]10;rgb:aaaa/bbbb/cccc\x1b\\", replyId: "startup:osc10:0" },
      { reply: "\x1b]11;rgb:1212/3434/5656\x1b\\", replyId: "startup:osc11:0" },
      { reply: "\x1b]12;rgb:ffff/0000/aaaa\x1b\\", replyId: "startup:osc12:0" },
      { reply: "\x1b[?62;22c", replyId: "startup:da1:1" },
      { reply: "\x1b[>0;10;1c", replyId: "startup:da2:1" },
      { reply: "\x1bP>|ghostty-terminal\x1b\\", replyId: "startup:xtversion:1" },
    ]);

    // Verify canonical replyId equivalence against live emulator replies
    expect(extracted[0].replyId).toBe(
      computeStartupReplyKey("\x1b[?62;1;2;6c", 0),
    );
    expect(extracted[6].replyId).toBe(
      computeStartupReplyKey("\x1b]10;rgb:ffff/ffff/ffff\x07", 0),
    );

    // Defaults when options are omitted or invalid hex is passed
    const defaultOsc = extractStartupQueryReplies(
      encoder.encode("\x1b]10;?\x07\x1b]11;?\x1b\\\x1b]12;?\x07"),
      { fgHex: "not-a-hex", bgHex: "" },
    );
    expect(defaultOsc).toEqual([
      { reply: "\x1b]10;rgb:e6e6/eded/f3f3\x1b\\", replyId: "startup:osc10:0" },
      { reply: "\x1b]11;rgb:1111/1313/1818\x1b\\", replyId: "startup:osc11:0" },
      { reply: "\x1b]12;rgb:e6e6/eded/f3f3\x1b\\", replyId: "startup:osc12:0" },
    ]);

    // xterm modifyOtherKeys query (ESC [ ? 4 m) -> ESC [ > 4 ; 0 m (ignoring normal SGR & unrelated ?40m)
    const mokExtracted = extractStartupQueryReplies(
      encoder.encode(
        "\x1b[4munderline\x1b[0m\x1b[>4;2m\x1b[?40m\x1b[?4m\x1b[?4;0m",
      ),
    );
    expect(mokExtracted).toEqual([
      { reply: "\x1b[>4;0m", replyId: "startup:mok:0" },
      { reply: "\x1b[>4;0m", replyId: "startup:mok:1" },
    ]);
  });
});

describe("shared/themes", () => {
  it("exports curated Ghostty themes including TokyoNight", () => {
    expect(CURATED_GHOSTTY_THEMES.length).toBeGreaterThanOrEqual(10);
    expect(CURATED_GHOSTTY_THEMES).toContain("TokyoNight");
    expect(CURATED_GHOSTTY_THEMES).toContain("Catppuccin Mocha");
  });

  it("parses hex, rgb, rgba, and CSS Color 4 strings into RGB", () => {
    expect(parseCssColorToRgb("#0af")).toEqual({ r: 0, g: 170, b: 255 });
    expect(parseCssColorToRgb("#0af8")).toEqual({ r: 0, g: 170, b: 255 });
    expect(parseCssColorToRgb("#1a1b26")).toEqual({ r: 26, g: 27, b: 38 });
    expect(parseCssColorToRgb("#1a1b26cc")).toEqual({ r: 26, g: 27, b: 38 });
    expect(parseCssColorToRgb("rgb(17, 24, 39)")).toEqual({
      r: 17,
      g: 24,
      b: 39,
    });
    expect(parseCssColorToRgb("rgba(255, 128, 0, 0.5)")).toEqual({
      r: 255,
      g: 128,
      b: 0,
    });
    expect(parseCssColorToRgb("rgb(100% 50% 0% / 0.8)")).toEqual({
      r: 255,
      g: 128,
      b: 0,
    });

    expect(parseCssColorToRgb("")).toBeNull();
    expect(parseCssColorToRgb("#12")).toBeNull();
    expect(parseCssColorToRgb("#gggggg")).toBeNull();
    expect(parseCssColorToRgb("rgb(foo, 0, 0)")).toBeNull();
    expect(parseCssColorToRgb("hsl(210, 50%, 50%)")).toBeNull();
  });

  it("computes luminance, light/dark detection, hex conversion, and mixing", () => {
    expect(rgbToHex({ r: 26, g: 27, b: 38 })).toBe("#1a1b26");
    expect(relativeLuminance({ r: 0, g: 0, b: 0 })).toBe(0);
    expect(relativeLuminance({ r: 255, g: 255, b: 255 })).toBeCloseTo(1, 5);
    expect(isLightColor("#111318")).toBe(false);
    expect(isLightColor("rgb(24, 24, 37)")).toBe(false);
    expect(isLightColor("#f8fafc")).toBe(true);
    expect(isLightColor("rgba(250, 250, 250, 0.95)")).toBe(true);
    expect(isLightColor("not-a-color")).toBe(false);

    expect(
      mixRgb({ r: 0, g: 0, b: 0 }, { r: 200, g: 100, b: 50 }, 0.5),
    ).toEqual({ r: 100, g: 50, b: 25 });
  });

  it("builds valid Ghostty theme text for dark and light Paseo themes", () => {
    const darkPalette: PaseoThemePaletteInput = {
      surface0: "#111318",
      surface1: "#1a1e26",
      surface2: "#252b37",
      border: "#30363d",
      foreground: "#e6edf3",
      foregroundMuted: "#7d8590",
      accent: "#7aa2f7",
      accentForeground: "#111318",
      statusSuccess: "#9ece6a",
      statusWarning: "#e0af68",
      statusDanger: "#f7768e",
    };

    const lightPalette: PaseoThemePaletteInput = {
      surface0: "rgb(248, 250, 252)",
      surface1: "#f1f5f9",
      surface2: "#e2e8f0",
      border: "#cbd5e1",
      foreground: "#18181b",
      foregroundMuted: "#64748b",
      accent: "#2563eb",
      accentForeground: "#ffffff",
      statusSuccess: "#15803d",
      statusWarning: "#b45309",
      statusDanger: "#dc2626",
    };

    const expectedKeys = [
      "background",
      "foreground",
      "cursor-color",
      "cursor-text",
      "selection-background",
      "selection-foreground",
      "search-background",
      "search-foreground",
      "search-selected-background",
      "search-selected-foreground",
    ];

    for (const [label, palette, expectedBg] of [
      ["dark", darkPalette, "#111318"],
      ["light", lightPalette, "#f8fafc"],
    ] as const) {
      const text = buildPaseoGhosttyThemeText(palette);
      const lines = text.split("\n");
      expect(lines.length, `${label} theme line count`).toBe(26);

      const kv = new Map<string, string>();
      const ansi = new Map<number, string>();

      for (const line of lines) {
        if (line.startsWith("palette = ")) {
          const match = /^palette = (\d+)=(#[0-9a-f]{6})$/.exec(line);
          expect(match, `valid palette line: ${line}`).not.toBeNull();
          if (match) {
            ansi.set(Number(match[1]), match[2]);
          }
        } else {
          const match = /^([a-z-]+) = (#[0-9a-f]{6})$/.exec(line);
          expect(match, `valid key-value line: ${line}`).not.toBeNull();
          if (match) {
            kv.set(match[1], match[2]);
          }
        }
      }

      for (const key of expectedKeys) {
        expect(kv.has(key), `${label} has key ${key}`).toBe(true);
      }
      expect(kv.get("background")).toBe(expectedBg);

      expect(ansi.size).toBe(16);
      for (let i = 0; i < 16; i += 1) {
        expect(ansi.has(i), `${label} has palette index ${i}`).toBe(true);
      }
    }
  });
});

describe("shared/i18n", () => {
  it("uses canonical BCP-47 locale keys and includes en and zh-CN", () => {
    const locales = Object.keys(TRANSLATION_RESOURCES);
    expect(locales).toContain("en");
    expect(locales).toContain("zh-CN");

    for (const locale of locales) {
      expect(Intl.getCanonicalLocales(locale)[0]).toBe(locale);
    }
  });

  it("maintains exact key parity and placeholder parity between en and zh-CN", () => {
    const enFlat = flattenTranslations(TRANSLATION_RESOURCES.en);
    const zhFlat = flattenTranslations(TRANSLATION_RESOURCES["zh-CN"]);

    expect(enFlat.size).toBeGreaterThan(0);
    expect([...zhFlat.keys()].sort()).toEqual([...enFlat.keys()].sort());

    for (const [key, enText] of enFlat) {
      const zhText = zhFlat.get(key);
      expect(enText.trim().length, `en.${key} non-empty`).toBeGreaterThan(0);
      expect(zhText?.trim().length, `zh-CN.${key} non-empty`).toBeGreaterThan(
        0,
      );
      expect(
        extractPlaceholders(zhText ?? ""),
        `placeholder parity for ${key}`,
      ).toEqual(extractPlaceholders(enText));
    }

    const requiredLaunchKeys = [
      "settings.useGhosttyForPaseoTerminal",
      "settings.useGhosttyForPaseoTerminalDesc",
      "settings.showHeaderLauncher",
      "settings.showHeaderLauncherDesc",
      "settings.minimalMode",
      "settings.minimalModeDesc",
      "toolbar.profiles",
      "toolbar.newShell",
      "toolbar.sessions",
      "toolbar.paseoTakeoverOn",
      "toolbar.paseoTakeoverOff",
      "header.launchGhostty",
      "header.defaultShell",
      "header.togglePaseoTakeover",
      "header.toggleMinimalMode",
      "header.openSettings",
      "status.launchedFromPaseo",
      "status.profileLaunched",
      "command.openGhostty",
      "command.launchDefaultShell",
      "command.toggleMinimalMode",
      "command.togglePaseoTakeover",
      "command.endActiveSession",
      "command.openSettings",
    ];
    for (const key of requiredLaunchKeys) {
      expect(enFlat.has(key), `en has ${key}`).toBe(true);
      expect(zhFlat.has(key), `zh-CN has ${key}`).toBe(true);
    }
    expect(
      enFlat.get("settings.useGhosttyForPaseoTerminalDesc"),
    ).toContain("PASEO_GHOSTTY_BYPASS=1");
    expect(
      zhFlat.get("settings.useGhosttyForPaseoTerminalDesc"),
    ).toContain("PASEO_GHOSTTY_BYPASS=1");
    expect(extractPlaceholders(enFlat.get("status.launchedFromPaseo") ?? "")).toEqual([
      "name",
    ]);
    expect(extractPlaceholders(enFlat.get("status.profileLaunched") ?? "")).toEqual([
      "name",
    ]);
  });
});
