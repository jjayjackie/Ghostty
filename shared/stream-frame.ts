export const STREAM_FRAME_HEADER_BYTES = 24;

export const STREAM_FLAG_REPLAY = 1;
export const STREAM_FLAG_REPLAY_END = 2;
export const STREAM_FLAG_GAP_RESET = 4;
export const STREAM_FLAG_CATCHUP = 8;
export const STREAM_FLAG_SESSION_ALIVE = 16;
export const STREAM_FLAG_SESSION_EXITED = 32;
export const STREAM_FLAG_PRIMARY_VIEWER = 64;
export const STREAM_FLAG_INITIAL = 128;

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
  };
}
