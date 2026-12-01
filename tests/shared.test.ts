import { describe, expect, it } from "vitest";
import {
  ackInitialAttachRpc,
  closeSessionRpc,
  createSessionRpc,
  DEFAULT_GHOSTTY_SETTINGS,
  DEFAULT_GHOSTTY_TAB_STATE,
  formatStreamRecoveryError,
  getSessionRpc,
  ghosttySettings,
  GhosttySettingsSchema,
  GhosttyTabStateSchema,
  listFontsRpc,
  listSessionsRpc,
  listTmuxSessionsRpc,
  parseStreamRecoveryError,
  readFontFileRpc,
  resizeSessionRpc,
  sessionOutputSub,
  sessionStatusSub,
  STREAM_ERROR_OFFSET_GAP_PREFIX,
  STREAM_ERROR_OVERFLOW_PREFIX,
  writeInputRpc,
} from "../shared/contracts";
import { TRANSLATION_RESOURCES } from "../shared/i18n";
import {
  decodeStreamFrame,
  encodeStreamFrame,
  reconcileStreamFrame,
  STREAM_FLAG_CATCHUP,
  STREAM_FLAG_GAP_RESET,
  STREAM_FLAG_INITIAL,
  STREAM_FLAG_PRIMARY_VIEWER,
  STREAM_FLAG_REPLAY,
  STREAM_FLAG_REPLAY_END,
  STREAM_FLAG_SESSION_ALIVE,
  STREAM_FLAG_SESSION_EXITED,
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
  });

  it("validates GhosttyTabState as strict JSON-compatible tab state", () => {
    const emptyParsed = GhosttyTabStateSchema.parse({});
    expect(emptyParsed).toEqual(DEFAULT_GHOSTTY_TAB_STATE);

    const partialParsed = GhosttyTabStateSchema.parse({
      sessionId: "sess-123",
    });
    expect(partialParsed).toEqual({
      sessionId: "sess-123",
      title: null,
      themeOverride: null,
    });

    const roundTripped: unknown = JSON.parse(JSON.stringify(partialParsed));
    expect(roundTripped).toEqual(partialParsed);
    for (const value of Object.values(partialParsed)) {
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
      sessionOutputSub,
      sessionStatusSub,
      listFontsRpc,
      readFontFileRpc,
      listTmuxSessionsRpc,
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
      }),
    ).toEqual({
      workspaceId: "ws-1",
      cols: 120,
      rows: 36,
      tmuxAttachTarget: "$0",
      replaceSessionId: "old-session",
    });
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
      }),
    ).toEqual({
      sessionId: "s-1",
      fromOffset: 2048,
      mode: "continue",
    });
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
    const flags =
      STREAM_FLAG_REPLAY |
      STREAM_FLAG_REPLAY_END |
      STREAM_FLAG_GAP_RESET |
      STREAM_FLAG_CATCHUP |
      STREAM_FLAG_SESSION_ALIVE |
      STREAM_FLAG_SESSION_EXITED |
      STREAM_FLAG_PRIMARY_VIEWER |
      STREAM_FLAG_INITIAL;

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
  });
});
