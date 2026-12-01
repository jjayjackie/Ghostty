import {
  UploadAttachmentChunkMetaSchema,
  type UploadAttachmentChunkMeta,
  type UploadAttachmentChunkMetaInput,
} from "./contracts";

export const ATTACHMENT_FRAME_HEADER_BYTES = 8;
export const MAX_ATTACHMENT_FRAME_META_BYTES = 16 * 1024;

const MAGIC_0 = 0x47; // 'G'
const MAGIC_1 = 0x41; // 'A'
const MAGIC_2 = 0x46; // 'F'
const MAGIC_3 = 0x01; // version 1

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export interface DecodedAttachmentChunkFrame {
  readonly meta: UploadAttachmentChunkMeta;
  readonly chunk: Uint8Array;
}

/**
 * Encodes an attachment upload chunk into a Paseo-compatible top-level binary
 * wire frame (`"GAF\x01"` + `uint32 BE metaLen` + UTF-8 JSON metadata + raw chunk bytes).
 */
export function encodeAttachmentChunkFrame(
  meta: UploadAttachmentChunkMetaInput,
  chunk: Uint8Array,
): Uint8Array {
  if (!(chunk instanceof Uint8Array)) {
    throw new TypeError("Attachment chunk payload must be a Uint8Array");
  }
  const parsedMeta = UploadAttachmentChunkMetaSchema.parse(meta);
  const metaBytes = textEncoder.encode(JSON.stringify(parsedMeta));
  if (
    metaBytes.byteLength < 2 ||
    metaBytes.byteLength > MAX_ATTACHMENT_FRAME_META_BYTES
  ) {
    throw new RangeError(
      `Attachment frame metadata length out of bounds: ${metaBytes.byteLength} bytes`,
    );
  }

  const out = new Uint8Array(
    ATTACHMENT_FRAME_HEADER_BYTES + metaBytes.byteLength + chunk.byteLength,
  );
  out[0] = MAGIC_0;
  out[1] = MAGIC_1;
  out[2] = MAGIC_2;
  out[3] = MAGIC_3;

  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(4, metaBytes.byteLength >>> 0, false);

  out.set(metaBytes, ATTACHMENT_FRAME_HEADER_BYTES);
  if (chunk.byteLength > 0) {
    out.set(chunk, ATTACHMENT_FRAME_HEADER_BYTES + metaBytes.byteLength);
  }

  return out;
}

/**
 * Decodes a `"GAF\x01"` attachment upload frame into validated metadata and a
 * zero-copy `Uint8Array` subarray for the chunk bytes. Returns `null` on any
 * malformed header, invalid UTF-8/JSON, or metadata schema violation.
 */
export function decodeAttachmentChunkFrame(
  frame: Uint8Array,
): DecodedAttachmentChunkFrame | null {
  if (
    !(frame instanceof Uint8Array) ||
    frame.byteLength < ATTACHMENT_FRAME_HEADER_BYTES
  ) {
    return null;
  }
  if (
    frame[0] !== MAGIC_0 ||
    frame[1] !== MAGIC_1 ||
    frame[2] !== MAGIC_2 ||
    frame[3] !== MAGIC_3
  ) {
    return null;
  }

  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const metaLen = view.getUint32(4, false);
  if (
    metaLen < 2 ||
    metaLen > MAX_ATTACHMENT_FRAME_META_BYTES ||
    ATTACHMENT_FRAME_HEADER_BYTES + metaLen > frame.byteLength
  ) {
    return null;
  }

  let rawJson: unknown;
  try {
    const metaSlice = frame.subarray(
      ATTACHMENT_FRAME_HEADER_BYTES,
      ATTACHMENT_FRAME_HEADER_BYTES + metaLen,
    );
    rawJson = JSON.parse(textDecoder.decode(metaSlice));
  } catch {
    return null;
  }

  const parsed = UploadAttachmentChunkMetaSchema.safeParse(rawJson);
  if (!parsed.success) {
    return null;
  }

  const chunk = frame.subarray(ATTACHMENT_FRAME_HEADER_BYTES + metaLen);
  return {
    meta: parsed.data,
    chunk,
  };
}
