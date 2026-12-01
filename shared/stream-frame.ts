export const STREAM_FRAME_HEADER_BYTES = 24;

export const STREAM_FLAG_REPLAY = 1;
export const STREAM_FLAG_REPLAY_END = 2;
export const STREAM_FLAG_GAP_RESET = 4;
export const STREAM_FLAG_CATCHUP = 8;
export const STREAM_FLAG_SESSION_ALIVE = 16;
export const STREAM_FLAG_SESSION_EXITED = 32;
export const STREAM_FLAG_PRIMARY_VIEWER = 64;
export const STREAM_FLAG_INITIAL = 128;
export const STREAM_FLAG_STARTUP_PROBE = 256;

const MAGIC_0 = 0x47; // 'G'
const MAGIC_1 = 0x54; // 'T'
const MAGIC_2 = 0x46; // 'F'
const MAGIC_3 = 0x01; // version 1

const MAX_UINT32 = 0xffffffff;

export interface StreamFrameInput {
  readonly flags?: number;
  readonly offset: number;
  readonly streamGeneration: number;
  readonly payload: Uint8Array;
}

export interface DecodedStreamFrame {
  readonly flags: number;
  readonly isReplay: boolean;
  readonly isReplayEnd: boolean;
  readonly isGapReset: boolean;
  readonly isCatchup: boolean;
  readonly isSessionAlive: boolean;
  readonly isSessionExited: boolean;
  readonly isPrimaryViewer: boolean;
  readonly isInitial: boolean;
  readonly isStartupProbe: boolean;
  readonly offset: number;
  readonly streamGeneration: number;
  readonly payload: Uint8Array;
}

export type ReconciledStreamFrame =
  | { readonly kind: "duplicate" }
  | {
      readonly kind: "apply";
      readonly bytes: Uint8Array;
      readonly nextOffset: number;
      readonly isReplay: boolean;
      readonly isReplayEnd: boolean;
      readonly isCatchup: boolean;
      readonly isSessionAlive: boolean;
      readonly isSessionExited: boolean;
      readonly isPrimaryViewer: boolean;
      readonly isInitial: boolean;
      readonly isStartupProbe: boolean;
    }
  | {
      readonly kind: "gap";
      readonly expectedOffset: number;
      readonly actualOffset: number;
    };

export function encodeStreamFrame(frame: StreamFrameInput): Uint8Array {
  const flags = frame.flags ?? 0;
  if (!Number.isInteger(flags) || flags < 0 || flags > MAX_UINT32) {
    throw new RangeError(`Invalid stream frame flags: ${flags}`);
  }
  if (
    !Number.isSafeInteger(frame.offset) ||
    frame.offset < 0 ||
    Object.is(frame.offset, -0)
  ) {
    throw new RangeError(`Invalid stream frame offset: ${frame.offset}`);
  }
  if (
    !Number.isInteger(frame.streamGeneration) ||
    frame.streamGeneration < 0 ||
    frame.streamGeneration > MAX_UINT32
  ) {
    throw new RangeError(
      `Invalid stream frame generation: ${frame.streamGeneration}`,
    );
  }
  const payloadLength = frame.payload.byteLength;
  if (payloadLength > MAX_UINT32) {
    throw new RangeError(
      `Stream frame payload too large: ${payloadLength} bytes`,
    );
  }
  if (!Number.isSafeInteger(frame.offset + payloadLength)) {
    throw new RangeError(
      `Stream frame offset overflow: ${frame.offset} + ${payloadLength}`,
    );
  }

  const out = new Uint8Array(STREAM_FRAME_HEADER_BYTES + payloadLength);
  out[0] = MAGIC_0;
  out[1] = MAGIC_1;
  out[2] = MAGIC_2;
  out[3] = MAGIC_3;

  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(4, flags >>> 0, false);
  view.setFloat64(8, frame.offset, false);
  view.setUint32(16, frame.streamGeneration >>> 0, false);
  view.setUint32(20, payloadLength >>> 0, false);

  if (payloadLength > 0) {
    out.set(frame.payload, STREAM_FRAME_HEADER_BYTES);
  }

  return out;
}

export function decodeStreamFrame(
  bytes: Uint8Array,
): DecodedStreamFrame | null {
  if (bytes.byteLength < STREAM_FRAME_HEADER_BYTES) {
    return null;
  }
  if (
    bytes[0] !== MAGIC_0 ||
    bytes[1] !== MAGIC_1 ||
    bytes[2] !== MAGIC_2 ||
    bytes[3] !== MAGIC_3
  ) {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint32(4, false);
  const offset = view.getFloat64(8, false);
  const streamGeneration = view.getUint32(16, false);
  const payloadLength = view.getUint32(20, false);

  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    Object.is(offset, -0)
  ) {
    return null;
  }
  if (payloadLength !== bytes.byteLength - STREAM_FRAME_HEADER_BYTES) {
    return null;
  }
  if (!Number.isSafeInteger(offset + payloadLength)) {
    return null;
  }

  const payload =
    payloadLength > 0
      ? bytes.slice(STREAM_FRAME_HEADER_BYTES)
      : new Uint8Array(0);

  return {
    flags,
    isReplay: (flags & STREAM_FLAG_REPLAY) !== 0,
    isReplayEnd: (flags & STREAM_FLAG_REPLAY_END) !== 0,
    isGapReset: (flags & STREAM_FLAG_GAP_RESET) !== 0,
    isCatchup: (flags & STREAM_FLAG_CATCHUP) !== 0,
    isSessionAlive: (flags & STREAM_FLAG_SESSION_ALIVE) !== 0,
    isSessionExited: (flags & STREAM_FLAG_SESSION_EXITED) !== 0,
    isPrimaryViewer: (flags & STREAM_FLAG_PRIMARY_VIEWER) !== 0,
    isInitial: (flags & STREAM_FLAG_INITIAL) !== 0,
    isStartupProbe: (flags & STREAM_FLAG_STARTUP_PROBE) !== 0,
    offset,
    streamGeneration,
    payload,
  };
}

/**
 * Pure byte-offset deduplication and gap-detection reconciler shared between
 * the terminal panel client and unit tests.
 */
export function reconcileStreamFrame(
  appliedOffset: number,
  frame: DecodedStreamFrame,
): ReconciledStreamFrame {
  const safeApplied =
    Number.isSafeInteger(appliedOffset) && appliedOffset >= 0
      ? appliedOffset
      : 0;
  const frameStart = frame.offset;
  const frameLength = frame.payload.byteLength;
  const frameEnd = frameStart + frameLength;

  if (frameStart > safeApplied) {
    return {
      kind: "gap",
      expectedOffset: safeApplied,
      actualOffset: frameStart,
    };
  }

  if (frame.isStartupProbe) {
    return {
      kind: "apply",
      bytes: frame.payload,
      nextOffset: safeApplied,
      isReplay: frame.isReplay,
      isReplayEnd: frame.isReplayEnd,
      isCatchup: frame.isCatchup,
      isSessionAlive: frame.isSessionAlive,
      isSessionExited: frame.isSessionExited,
      isPrimaryViewer: frame.isPrimaryViewer,
      isInitial: frame.isInitial,
      isStartupProbe: true,
    };
  }

  if (frameLength === 0) {
    const hasControlSignal =
      frame.isReplayEnd ||
      frame.isSessionExited ||
      frame.isSessionAlive ||
      frame.isPrimaryViewer;
    if (hasControlSignal && frameStart === safeApplied) {
      return {
        kind: "apply",
        bytes: new Uint8Array(0),
        nextOffset: safeApplied,
        isReplay: frame.isReplay,
        isReplayEnd: frame.isReplayEnd,
        isCatchup: frame.isCatchup,
        isSessionAlive: frame.isSessionAlive,
        isSessionExited: frame.isSessionExited,
        isPrimaryViewer: frame.isPrimaryViewer,
        isInitial: frame.isInitial,
        isStartupProbe: false,
      };
    }
    return { kind: "duplicate" };
  }

  if (frameEnd <= safeApplied) {
    if (
      frameEnd === safeApplied &&
      (frame.isReplayEnd || frame.isSessionExited)
    ) {
      return {
        kind: "apply",
        bytes: new Uint8Array(0),
        nextOffset: safeApplied,
        isReplay: frame.isReplay,
        isReplayEnd: frame.isReplayEnd,
        isCatchup: frame.isCatchup,
        isSessionAlive: frame.isSessionAlive,
        isSessionExited: frame.isSessionExited,
        isPrimaryViewer: frame.isPrimaryViewer,
        isInitial: frame.isInitial,
        isStartupProbe: false,
      };
    }
    return { kind: "duplicate" };
  }

  if (frameStart < safeApplied) {
    const overlapBytes = safeApplied - frameStart;
    return {
      kind: "apply",
      bytes: frame.payload.slice(overlapBytes),
      nextOffset: frameEnd,
      isReplay: frame.isReplay,
      isReplayEnd: frame.isReplayEnd,
      isCatchup: frame.isCatchup,
      isSessionAlive: frame.isSessionAlive,
      isSessionExited: frame.isSessionExited,
      isPrimaryViewer: frame.isPrimaryViewer,
      isInitial: frame.isInitial,
      isStartupProbe: false,
    };
  }

  return {
    kind: "apply",
    bytes: frame.payload,
    nextOffset: frameEnd,
    isReplay: frame.isReplay,
    isReplayEnd: frame.isReplayEnd,
    isCatchup: frame.isCatchup,
    isSessionAlive: frame.isSessionAlive,
    isSessionExited: frame.isSessionExited,
    isPrimaryViewer: frame.isPrimaryViewer,
    isInitial: frame.isInitial,
    isStartupProbe: false,
  };
}

export interface StartupQueryReplyOptions {
  readonly cols?: number;
  readonly rows?: number;
  readonly fgHex?: string;
  readonly bgHex?: string;
  readonly cursorHex?: string;
}

export interface StartupQueryReply {
  readonly reply: string;
  readonly replyId: string;
}

const DEFAULT_STARTUP_FG_HEX = "#e6edf3";
const DEFAULT_STARTUP_BG_HEX = "#111318";
const MAX_CSI_SCAN_BYTES = 64;
const MAX_OSC_SCAN_BYTES = 256;

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function classifyStartupReplyKind(reply: string): string {
  if (/^\x1b\[\?[0-9;]*c$/.test(reply)) {
    return "da1";
  }
  if (/^\x1b\[>[0-9;]*c$/.test(reply)) {
    return "da2";
  }
  if (/^\x1b\[[03]n$/.test(reply)) {
    return "dsr";
  }
  if (/^\x1b\[\??\d+;\d+R$/.test(reply)) {
    return "cpr";
  }
  const oscMatch = /^\x1b\](1[012]);rgb:/i.exec(reply);
  if (oscMatch) {
    return `osc${oscMatch[1]}`;
  }
  if (reply.startsWith("\x1bP>|")) {
    return "xtversion";
  }
  if (/^\x1b\[\?\d+u$/.test(reply)) {
    return "kitty-kbd";
  }
  if (/^\x1b\[>4;\d+m$/.test(reply)) {
    return "mok";
  }
  return `raw-${fnv1a32Hex(reply)}`;
}

/**
 * R8-H1 + R8-M1: Normalizes standard terminal emulator query replies into
 * deterministic canonical `replyId` keys (`startup:<kind>:<occurrenceIndex>`)
 * so retries and promoted-secondary startup probe replies deduplicate cleanly
 * against replies already accepted from a prior primary viewer.
 */
export function computeStartupReplyKey(
  reply: string,
  occurrenceIndex: number,
): string {
  const safeIndex =
    Number.isSafeInteger(occurrenceIndex) && occurrenceIndex >= 0
      ? occurrenceIndex
      : 0;
  return `startup:${classifyStartupReplyKind(reply)}:${safeIndex}`;
}

function formatHexToOscRgb(
  hex: string | undefined,
  fallbackHex: string,
): string {
  const parse = (raw: string | undefined): string | null => {
    if (!raw) {
      return null;
    }
    const trimmed = raw.trim();
    const match = /^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(trimmed);
    if (!match) {
      return null;
    }
    const digits = match[1].toLowerCase();
    if (digits.length === 3) {
      return `rgb:${digits[0].repeat(4)}/${digits[1].repeat(4)}/${digits[2].repeat(4)}`;
    }
    const r = digits.slice(0, 2).repeat(2);
    const g = digits.slice(2, 4).repeat(2);
    const b = digits.slice(4, 6).repeat(2);
    return `rgb:${r}/${g}/${b}`;
  };
  return parse(hex) ?? parse(fallbackHex) ?? "rgb:e6e6/eded/f3f3";
}

/**
 * R8-H1 + R8-M1: Pure zero-DOM VT startup query parser for out-of-band
 * startup probe payloads (`STREAM_FLAG_STARTUP_PROBE`). Extracts standard
 * terminal queries (DA1, DA2, DSR, CPR, XTVERSION, Kitty keyboard, xterm
 * `modifyOtherKeys`, OSC 10/11/12) and tags each synthesized reply with its
 * canonical `computeStartupReplyKey`.
 */
export function extractStartupQueryReplies(
  bytes: Uint8Array,
  options?: StartupQueryReplyOptions,
): ReadonlyArray<StartupQueryReply> {
  if (bytes.byteLength === 0) {
    return [];
  }

  const replies: StartupQueryReply[] = [];
  const kindCounts = new Map<string, number>();

  const pushReply = (reply: string): void => {
    const kind = classifyStartupReplyKind(reply);
    const count = kindCounts.get(kind) ?? 0;
    kindCounts.set(kind, count + 1);
    replies.push({
      reply,
      replyId: computeStartupReplyKey(reply, count),
    });
  };

  const len = bytes.byteLength;
  let i = 0;

  while (i < len) {
    if (bytes[i] !== 0x1b || i + 1 >= len) {
      i += 1;
      continue;
    }

    const intro = bytes[i + 1];

    // CSI sequence: ESC [ <params 0x30..0x3F>* <intermediates 0x20..0x2F>* <final 0x40..0x7E>
    if (intro === 0x5b) {
      let j = i + 2;
      const limit = Math.min(len, i + 2 + MAX_CSI_SCAN_BYTES);
      let params = "";
      let intermediates = "";
      let finalChar = "";
      let interruptedByEsc = false;

      while (j < limit) {
        const b = bytes[j];
        if (b >= 0x30 && b <= 0x3f) {
          if (intermediates.length > 0) {
            break;
          }
          params += String.fromCharCode(b);
          j += 1;
          continue;
        }
        if (b >= 0x20 && b <= 0x2f) {
          intermediates += String.fromCharCode(b);
          j += 1;
          continue;
        }
        if (b >= 0x40 && b <= 0x7e) {
          finalChar = String.fromCharCode(b);
          j += 1;
          break;
        }
        if (b === 0x1b) {
          interruptedByEsc = true;
        }
        break;
      }

      if (finalChar && intermediates.length === 0) {
        if (finalChar === "c") {
          if (params === "" || /^0+$/.test(params)) {
            pushReply("\x1b[?62;22c");
          } else if (params === ">" || /^>0+$/.test(params)) {
            pushReply("\x1b[>0;10;1c");
          }
        } else if (finalChar === "n") {
          if (params === "5") {
            pushReply("\x1b[0n");
          } else if (params === "6") {
            pushReply("\x1b[1;1R");
          }
        } else if (finalChar === "q") {
          if (params === ">" || /^>0+$/.test(params)) {
            pushReply("\x1bP>|ghostty-terminal\x1b\\");
          }
        } else if (finalChar === "u") {
          if (params === "?") {
            pushReply("\x1b[?0u");
          }
        } else if (finalChar === "m") {
          if (params === "?4" || /^\?4(?:;[0-9;]*)?$/.test(params)) {
            pushReply("\x1b[>4;0m");
          }
        }
      }

      i = interruptedByEsc ? j : Math.max(i + 2, j);
      continue;
    }

    // OSC sequence: ESC ] <body> (BEL 0x07 | ST 0x1B 0x5C)
    if (intro === 0x5d) {
      let j = i + 2;
      const limit = Math.min(len, i + 2 + MAX_OSC_SCAN_BYTES);
      let body = "";
      let terminated = false;
      let nextIndex = i + 2;
      let interruptedByEsc = false;

      while (j < limit) {
        const b = bytes[j];
        if (b === 0x07) {
          terminated = true;
          nextIndex = j + 1;
          break;
        }
        if (b === 0x1b) {
          if (j + 1 < len && bytes[j + 1] === 0x5c) {
            terminated = true;
            nextIndex = j + 2;
          } else {
            interruptedByEsc = true;
            nextIndex = j;
          }
          break;
        }
        body += String.fromCharCode(b);
        j += 1;
      }

      if (terminated) {
        const oscMatch = /^(1[012]);\?$/.exec(body);
        if (oscMatch) {
          const code = oscMatch[1];
          if (code === "10") {
            const rgb = formatHexToOscRgb(
              options?.fgHex,
              DEFAULT_STARTUP_FG_HEX,
            );
            pushReply(`\x1b]10;${rgb}\x1b\\`);
          } else if (code === "11") {
            const rgb = formatHexToOscRgb(
              options?.bgHex,
              DEFAULT_STARTUP_BG_HEX,
            );
            pushReply(`\x1b]11;${rgb}\x1b\\`);
          } else if (code === "12") {
            const rgb = formatHexToOscRgb(
              options?.cursorHex ?? options?.fgHex,
              DEFAULT_STARTUP_FG_HEX,
            );
            pushReply(`\x1b]12;${rgb}\x1b\\`);
          }
        }
        i = nextIndex;
      } else {
        i = interruptedByEsc ? nextIndex : Math.max(i + 2, j);
      }
      continue;
    }

    i += 1;
  }

  return replies;
}
