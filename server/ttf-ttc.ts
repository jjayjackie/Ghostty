import crypto from "node:crypto";
import fs, { type FileHandle } from "node:fs/promises";
import type { FontMetrics } from "../shared/contracts";

export const MAX_TTC_FACES = 64;
export const MAX_TTC_VALIDATION_FACES = 128;
export const MAX_SFNT_TABLES = 256;
export const MAX_NAME_TABLE_BYTES = 256 * 1024;
export const MAX_NAME_RECORDS = 512;
export const MAX_NAME_STRING_BYTES = 1024;
export const MAX_NAME_DECODED_BYTES = 64 * 1024;
export const STREAMING_TTC_COPY_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB (4-byte aligned)
export const DEFAULT_MAX_EXTRACTED_FACE_BYTES = 256 * 1024 * 1024;
export const REQUIRED_SFNT_TABLES = ["head", "maxp", "hhea", "hmtx"] as const;
const MIN_HEAD_TABLE_BYTES = 54;
const MIN_MAXP_TABLE_BYTES = 6;
const MIN_HHEA_TABLE_BYTES = 36;
const MIN_HMTX_TABLE_BYTES = 4;

export interface StreamedTtcExtractionResult {
  readonly sizeBytes: number;
  readonly sha256: string;
}

const SFNT_TRUE_TYPE_MAGIC = 0x00010000;
const SFNT_OTTO_MAGIC = 0x4f54544f; // "OTTO"
const SFNT_TRUE_MAGIC = 0x74727565; // "true"
const SFNT_TYP1_MAGIC = 0x74797031; // "typ1"
const TTC_MAGIC = 0x74746366; // "ttcf"
const WOFF2_MAGIC = 0x774f4632; // "wOF2"

const HEAD_CHECKSUM_MAGIC = 0xb1b0afba;

export type InspectedFontFormat = "sfnt" | "ttc" | "woff2" | "unknown";

export interface FontFaceMetadata {
  readonly faceIndex: number;
  readonly familyName: string;
  readonly subfamilyName: string;
  readonly fullName: string;
  readonly postScriptName: string;
  readonly weightClass: number | null;
  readonly isItalic: boolean;
  readonly isCff: boolean;
  readonly metrics: FontMetrics | null;
  readonly estimatedFaceBytes: number;
}

export interface FontFileInspection {
  readonly format: InspectedFontFormat;
  readonly fileSizeBytes: number;
  readonly faceCount: number;
  readonly faces: readonly FontFaceMetadata[];
}

export type AsyncByteRangeReader = (offset: number, length: number) => Promise<Uint8Array>;
export type AsyncByteRangeBatchReader = (
  ranges: ReadonlyArray<readonly [offset: number, length: number]>,
) => Promise<Uint8Array[]>;

interface RawTableRecord {
  readonly tag: string;
  readonly tagInt: number;
  readonly checkSum: number;
  readonly offset: number;
  readonly length: number;
}

interface ParsedSfntDirectory {
  readonly sfntVersion: number;
  readonly isCff: boolean;
  readonly tables: readonly RawTableRecord[];
  readonly estimatedFaceBytes: number;
}

function align4(value: number): number {
  return (value + 3) & ~3;
}

function isSupportedSfntMagic(magic: number): boolean {
  return (
    magic === SFNT_TRUE_TYPE_MAGIC ||
    magic === SFNT_OTTO_MAGIC ||
    magic === SFNT_TRUE_MAGIC ||
    magic === SFNT_TYP1_MAGIC
  );
}

function readUint16BE(buf: Uint8Array, offset: number): number {
  return ((buf[offset] << 8) | buf[offset + 1]) >>> 0;
}

function readInt16BE(buf: Uint8Array, offset: number): number {
  const val = (buf[offset] << 8) | buf[offset + 1];
  return val & 0x8000 ? val - 0x10000 : val;
}

function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

function writeUint16BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 8) & 0xff;
  buf[offset + 1] = value & 0xff;
}

function writeUint32BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function tagToString(tagInt: number): string {
  return String.fromCharCode(
    (tagInt >>> 24) & 0xff,
    (tagInt >>> 16) & 0xff,
    (tagInt >>> 8) & 0xff,
    tagInt & 0xff,
  );
}

function decodeUtf16BE(bytes: Uint8Array): string {
  const codeUnits: number[] = [];
  const limit = bytes.byteLength - (bytes.byteLength % 2);
  for (let i = 0; i < limit; i += 2) {
    const unit = (bytes[i] << 8) | bytes[i + 1];
    if (unit !== 0) {
      codeUnits.push(unit);
    }
  }
  let result = "";
  for (let i = 0; i < codeUnits.length; i += 4096) {
    result += String.fromCharCode(...codeUnits.slice(i, i + 4096));
  }
  return result.trim();
}

function decodeLatin1(bytes: Uint8Array): string {
  let result = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    const ch = bytes[i];
    if (ch !== 0) {
      result += String.fromCharCode(ch);
    }
  }
  return result.trim();
}

/**
 * Computes the standard OpenType uint32 BE table checksum across `[offset, offset + paddedLen)`.
 * Expects `offset` and `paddedLen` to be 4-byte aligned within `buf`.
 */
export function computeSfntChecksum(
  buf: Uint8Array,
  offset = 0,
  paddedLength: number = buf.byteLength - offset,
): number {
  let sum = 0;
  const end = Math.min(buf.byteLength, offset + paddedLength);
  let pos = offset;
  while (pos + 4 <= end) {
    sum = (sum + readUint32BE(buf, pos)) >>> 0;
    pos += 4;
  }
  if (pos < end) {
    let tail = 0;
    let shift = 24;
    while (pos < end) {
      tail |= buf[pos] << shift;
      shift -= 8;
      pos++;
    }
    sum = (sum + (tail >>> 0)) >>> 0;
  }
  return sum >>> 0;
}

async function readExactFromHandle(
  handle: FileHandle,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  if (length <= 0) {
    return new Uint8Array(0);
  }
  const out = new Uint8Array(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(
      out,
      totalRead,
      length - totalRead,
      offset + totalRead,
    );
    if (bytesRead <= 0) {
      return out.subarray(0, totalRead);
    }
    totalRead += bytesRead;
  }
  return out;
}

function parseSfntHeaderFromBytes(
  header: Uint8Array,
): { readonly sfntVersion: number; readonly numTables: number } | null {
  if (header.byteLength < 12) {
    return null;
  }
  const sfntVersion = readUint32BE(header, 0);
  if (!isSupportedSfntMagic(sfntVersion)) {
    return null;
  }
  const numTables = readUint16BE(header, 4);
  if (numTables === 0 || numTables > MAX_SFNT_TABLES) {
    return null;
  }
  return { sfntVersion, numTables };
}

interface SfntDirectoryValidationOptions {
  readonly faceOffset?: number;
  readonly reservedHeaderEnd?: number;
  readonly reservedRanges?: ReadonlyArray<readonly [start: number, end: number]>;
}

/**
 * R6-L1: Single shared strict SFNT table-directory validator used across font
 * inspection, buffered TTC extraction, and streaming TTC extraction.
 *
 * Enforces:
 * - all tables within `[minOffset, fileSize]`
 * - no table pointing into or overlapping the SFNT/TTC collection header, its own
 *   face table directory, or ANY sibling face's table directory (`reservedRanges`)
 * - no duplicate table tags and no overlapping non-empty table byte ranges
 */
function validateSfntTableDirectory(
  sfntVersion: number,
  numTables: number,
  dirBuf: Uint8Array,
  fileSize: number,
  options?: SfntDirectoryValidationOptions,
): ParsedSfntDirectory | null {
  const faceOffset = options?.faceOffset ?? 0;
  const reservedHeaderEnd = options?.reservedHeaderEnd ?? 12;
  const reservedRanges = options?.reservedRanges;

  const dirBytes = numTables * 16;
  if (dirBuf.byteLength < dirBytes) {
    return null;
  }
  const faceDirEnd = faceOffset + 12 + dirBytes;
  if (faceOffset < 0 || faceDirEnd > fileSize) {
    return null;
  }
  // R5-L1 & R6-L1: Standalone SFNT tables must start after the SFNT header + table directory.
  // TTC face tables must start after the TTC collection header and must never point
  // into or overlap the face's own directory or any sibling face's table directory.
  const minOffset =
    faceOffset === 0 ? Math.max(reservedHeaderEnd, faceDirEnd) : Math.max(12, reservedHeaderEnd);

  const tables: RawTableRecord[] = [];
  const seenTags = new Set<number>();
  let bodyBytes = 0;

  for (let i = 0; i < numTables; i++) {
    const recOff = i * 16;
    const tagInt = readUint32BE(dirBuf, recOff);
    const checkSum = readUint32BE(dirBuf, recOff + 4);
    const offset = readUint32BE(dirBuf, recOff + 8);
    const length = readUint32BE(dirBuf, recOff + 12);

    if (
      offset < minOffset ||
      offset > fileSize ||
      length > fileSize ||
      offset + length > fileSize
    ) {
      return null;
    }
    if (
      (offset >= faceOffset && offset < faceDirEnd) ||
      (length > 0 && offset < faceDirEnd && offset + length > faceOffset)
    ) {
      return null;
    }
    if (reservedRanges) {
      for (const [rStart, rEnd] of reservedRanges) {
        if (
          (offset >= rStart && offset < rEnd) ||
          (length > 0 && offset < rEnd && offset + length > rStart)
        ) {
          return null;
        }
      }
    }
    // R4-M15: Reject duplicate table tags in a single face directory
    if (seenTags.has(tagInt)) {
      return null;
    }
    seenTags.add(tagInt);
    tables.push({
      tag: tagToString(tagInt),
      tagInt,
      checkSum,
      offset,
      length,
    });
    bodyBytes += align4(length);
  }

  if (tables.length === 0) {
    return null;
  }

  // R4-M15: Reject overlapping non-empty table byte ranges within the same face
  const nonEmptyByOffset = tables
    .filter((t) => t.length > 0)
    .sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < nonEmptyByOffset.length; i++) {
    const prev = nonEmptyByOffset[i - 1];
    const curr = nonEmptyByOffset[i];
    if (prev.offset + prev.length > curr.offset) {
      return null;
    }
  }

  const estimatedFaceBytes = 12 + tables.length * 16 + bodyBytes;
  return {
    sfntVersion,
    isCff: sfntVersion === SFNT_OTTO_MAGIC,
    tables,
    estimatedFaceBytes,
  };
}

function getMinimumRequiredTableBytes(tag: (typeof REQUIRED_SFNT_TABLES)[number]): number {
  switch (tag) {
    case "head":
      return MIN_HEAD_TABLE_BYTES;
    case "maxp":
      return MIN_MAXP_TABLE_BYTES;
    case "hhea":
      return MIN_HHEA_TABLE_BYTES;
    case "hmtx":
      return MIN_HMTX_TABLE_BYTES;
  }
}

function getMissingRequiredSfntTables(directory: ParsedSfntDirectory): string[] {
  const byTag = new Map<string, RawTableRecord>();
  for (const table of directory.tables) {
    byTag.set(table.tag, table);
  }
  const missing: string[] = [];
  for (const tag of REQUIRED_SFNT_TABLES) {
    const rec = byTag.get(tag);
    if (!rec || rec.length < getMinimumRequiredTableBytes(tag)) {
      missing.push(tag);
    }
  }
  return missing;
}

/**
 * R6-L1: Validates minimum required OpenType structural invariants across
 * `head` (>= 54B), `maxp` (>= 6B, `numGlyphs > 0`), `hhea` (>= 36B,
 * `0 < numberOfHMetrics <= numGlyphs`), and `hmtx`
 * (`>= numberOfHMetrics * 4 + (numGlyphs - numberOfHMetrics) * 2`).
 * Returns `null` when valid, or a descriptive validation error message.
 */
function validateRequiredSfntTableStructures(
  directory: ParsedSfntDirectory,
  headBytes: Uint8Array | null,
  hheaBytes: Uint8Array | null,
  maxpBytes: Uint8Array | null,
): string | null {
  const byTag = new Map<string, RawTableRecord>();
  for (const table of directory.tables) {
    byTag.set(table.tag, table);
  }

  const headRec = byTag.get("head");
  const maxpRec = byTag.get("maxp");
  const hheaRec = byTag.get("hhea");
  const hmtxRec = byTag.get("hmtx");

  if (!headRec || headRec.length < MIN_HEAD_TABLE_BYTES || !headBytes || headBytes.byteLength < MIN_HEAD_TABLE_BYTES) {
    return "Invalid SFNT head table: requires at least 54 bytes";
  }
  if (!maxpRec || maxpRec.length < MIN_MAXP_TABLE_BYTES || !maxpBytes || maxpBytes.byteLength < MIN_MAXP_TABLE_BYTES) {
    return "Invalid SFNT maxp table: requires at least 6 bytes";
  }
  const numGlyphs = readUint16BE(maxpBytes, 4);
  if (numGlyphs <= 0) {
    return "Invalid SFNT maxp table: numGlyphs must be > 0";
  }
  if (!hheaRec || hheaRec.length < MIN_HHEA_TABLE_BYTES || !hheaBytes || hheaBytes.byteLength < MIN_HHEA_TABLE_BYTES) {
    return "Invalid SFNT hhea table: requires at least 36 bytes";
  }
  const numberOfHMetrics = readUint16BE(hheaBytes, 34);
  if (numberOfHMetrics <= 0 || numberOfHMetrics > numGlyphs) {
    return `Invalid SFNT hhea table: numberOfHMetrics (${numberOfHMetrics}) out of bounds for numGlyphs (${numGlyphs})`;
  }
  const minHmtxBytes = numberOfHMetrics * 4 + (numGlyphs - numberOfHMetrics) * 2;
  if (!hmtxRec || hmtxRec.length < minHmtxBytes) {
    return `Invalid SFNT hmtx table: length (${hmtxRec?.length ?? 0}) smaller than required ${minHmtxBytes} bytes`;
  }
  return null;
}

/**
 * R6-L1: Shared TTC face directory + sibling reserved-range + structural validator
 * used identically by both buffered (`extractSingleFaceFromTtcBatched`) and
 * streaming (`extractSingleFaceFromTtcToFileHandle`) TTC extractors.
 */
async function loadValidatedTtcFaceDirectory(
  readBatch: AsyncByteRangeBatchReader,
  fileSize: number,
  faceIndex: number,
): Promise<ParsedSfntDirectory> {
  if (!Number.isInteger(faceIndex) || faceIndex < 0 || faceIndex >= MAX_TTC_VALIDATION_FACES) {
    throw new Error(`Invalid TTC faceIndex: ${faceIndex}`);
  }
  if (!Number.isFinite(fileSize) || fileSize < 16) {
    throw new Error("TTC file is too small");
  }

  const offsetEntryPos = 12 + faceIndex * 4;
  if (offsetEntryPos + 4 > fileSize) {
    throw new Error("TTC offset table truncated");
  }

  const [ttcHdr] = await readBatch([[0, 12]]);
  if (!ttcHdr || ttcHdr.byteLength < 12) {
    throw new Error("Failed to read TTC header");
  }

  const magic = readUint32BE(ttcHdr, 0);
  if (magic !== TTC_MAGIC) {
    throw new Error("Source font is not a TrueType Collection (ttcf)");
  }

  const majorVersion = readUint16BE(ttcHdr, 4);
  const numFonts = readUint32BE(ttcHdr, 8);
  if ((majorVersion !== 1 && majorVersion !== 2) || numFonts === 0) {
    throw new Error("Invalid TTC header version or face count");
  }
  // R7-L2: Reject malformed TTC collections declaring more than MAX_TTC_VALIDATION_FACES
  // so every sibling face directory in a valid collection is validated against table overlap.
  if (numFonts > MAX_TTC_VALIDATION_FACES) {
    throw new Error(
      `TTC declares too many faces (${numFonts} > ${MAX_TTC_VALIDATION_FACES})`,
    );
  }
  if (faceIndex >= numFonts) {
    throw new Error(`TTC faceIndex ${faceIndex} out of range (numFonts=${numFonts})`);
  }
  const ttcHeaderEnd = (majorVersion === 2 ? 24 : 12) + numFonts * 4;
  const offsetTableLen = numFonts * 4;
  if (12 + offsetTableLen > fileSize || ttcHeaderEnd > fileSize) {
    throw new Error("TTC header truncated");
  }

  const [offsetBuf] = await readBatch([[12, offsetTableLen]]);
  if (!offsetBuf || offsetBuf.byteLength < offsetTableLen) {
    throw new Error("Failed to read TTC offset table");
  }

  const faceOffsets: number[] = [];
  const validFaceHeaders: Array<{ readonly faceIdx: number; readonly faceOffset: number }> = [];
  const headerRanges: Array<readonly [number, number]> = [];
  for (let i = 0; i < numFonts; i++) {
    const fOff = readUint32BE(offsetBuf, i * 4);
    faceOffsets.push(fOff);
    if (fOff >= ttcHeaderEnd && fOff + 12 <= fileSize) {
      validFaceHeaders.push({ faceIdx: i, faceOffset: fOff });
      headerRanges.push([fOff, 12]);
    }
  }

  const targetFaceOffset = faceOffsets[faceIndex];
  if (
    targetFaceOffset === undefined ||
    targetFaceOffset < ttcHeaderEnd ||
    targetFaceOffset + 12 > fileSize
  ) {
    throw new Error(`Invalid SFNT table directory for TTC faceIndex=${faceIndex}`);
  }

  const headerBufs = headerRanges.length > 0 ? await readBatch(headerRanges) : [];
  const reservedRanges: Array<readonly [number, number]> = [[0, ttcHeaderEnd]];
  let targetHeader: { readonly sfntVersion: number; readonly numTables: number } | null = null;

  for (let i = 0; i < validFaceHeaders.length; i++) {
    const entry = validFaceHeaders[i];
    const parsedHeader = parseSfntHeaderFromBytes(headerBufs[i] ?? new Uint8Array(0));
    if (!parsedHeader) {
      continue;
    }
    const dirEnd = entry.faceOffset + 12 + parsedHeader.numTables * 16;
    if (dirEnd <= fileSize) {
      reservedRanges.push([entry.faceOffset, dirEnd]);
    }
    if (entry.faceIdx === faceIndex) {
      targetHeader = parsedHeader;
    }
  }

  if (!targetHeader) {
    throw new Error(`Invalid SFNT table directory for TTC faceIndex=${faceIndex}`);
  }

  const targetDirBytes = targetHeader.numTables * 16;
  if (targetFaceOffset + 12 + targetDirBytes > fileSize) {
    throw new Error(`Invalid SFNT table directory for TTC faceIndex=${faceIndex}`);
  }

  const [dirBuf] = await readBatch([[targetFaceOffset + 12, targetDirBytes]]);
  const directory = validateSfntTableDirectory(
    targetHeader.sfntVersion,
    targetHeader.numTables,
    dirBuf ?? new Uint8Array(0),
    fileSize,
    {
      faceOffset: targetFaceOffset,
      reservedHeaderEnd: ttcHeaderEnd,
      reservedRanges,
    },
  );
  if (!directory) {
    throw new Error(`Invalid SFNT table directory for TTC faceIndex=${faceIndex}`);
  }

  const missingTables = getMissingRequiredSfntTables(directory);
  if (missingTables.length > 0) {
    throw new Error(
      `TTC faceIndex=${faceIndex} is missing required SFNT tables: ${missingTables.join(", ")}`,
    );
  }

  // Validate minimum structural contents of head (54B), hhea (36B), maxp (6B), and hmtx
  const byTag = new Map<string, RawTableRecord>();
  for (const table of directory.tables) {
    byTag.set(table.tag, table);
  }
  const headRec = byTag.get("head")!;
  const hheaRec = byTag.get("hhea")!;
  const maxpRec = byTag.get("maxp")!;
  const [headHdr, hheaHdr, maxpHdr] = await readBatch([
    [headRec.offset, MIN_HEAD_TABLE_BYTES],
    [hheaRec.offset, MIN_HHEA_TABLE_BYTES],
    [maxpRec.offset, MIN_MAXP_TABLE_BYTES],
  ]);
  const structureErr = validateRequiredSfntTableStructures(
    directory,
    headHdr ?? null,
    hheaHdr ?? null,
    maxpHdr ?? null,
  );
  if (structureErr !== null) {
    throw new Error(`TTC faceIndex=${faceIndex} failed SFNT structure validation: ${structureErr}`);
  }

  return directory;
}

function parseNameTable(nameBytes: Uint8Array): {
  readonly familyName: string;
  readonly subfamilyName: string;
  readonly fullName: string;
  readonly postScriptName: string;
} {
  if (nameBytes.byteLength < 6) {
    return { familyName: "", subfamilyName: "", fullName: "", postScriptName: "" };
  }

  const count = readUint16BE(nameBytes, 2);
  const stringOffset = readUint16BE(nameBytes, 4);
  if (stringOffset > nameBytes.byteLength) {
    return { familyName: "", subfamilyName: "", fullName: "", postScriptName: "" };
  }

  const bestById = new Map<number, { priority: number; value: string }>();
  const maxRecords = Math.min(
    count,
    MAX_NAME_RECORDS,
    Math.floor((nameBytes.byteLength - 6) / 12),
  );
  let totalDecodedBytes = 0;

  for (let i = 0; i < maxRecords; i++) {
    const recOff = 6 + i * 12;
    const platformId = readUint16BE(nameBytes, recOff);
    const encodingId = readUint16BE(nameBytes, recOff + 2);
    const languageId = readUint16BE(nameBytes, recOff + 4);
    const nameId = readUint16BE(nameBytes, recOff + 6);
    const length = readUint16BE(nameBytes, recOff + 8);
    const offset = readUint16BE(nameBytes, recOff + 10);

    if (
      nameId !== 1 &&
      nameId !== 2 &&
      nameId !== 4 &&
      nameId !== 6 &&
      nameId !== 16 &&
      nameId !== 17
    ) {
      continue;
    }

    const strStart = stringOffset + offset;
    const strEnd = strStart + length;
    if (
      length === 0 ||
      length > MAX_NAME_STRING_BYTES ||
      strEnd > nameBytes.byteLength
    ) {
      continue;
    }

    let priority = 0;
    let encoding: "utf16be" | "latin1" | null = null;

    if (platformId === 3 && (encodingId === 1 || encodingId === 10 || encodingId === 0)) {
      priority = languageId === 0x0409 ? 100 : 40;
      encoding = "utf16be";
    } else if (platformId === 0) {
      priority = 80;
      encoding = "utf16be";
    } else if (platformId === 1 && encodingId === 0) {
      priority = languageId === 0 ? 70 : 20;
      encoding = "latin1";
    } else {
      continue;
    }

    // R4-M15: Check priority BEFORE decoding string bytes to avoid wasted CPU on dominated records
    const existing = bestById.get(nameId);
    if (existing && priority <= existing.priority) {
      continue;
    }

    if (totalDecodedBytes + length > MAX_NAME_DECODED_BYTES) {
      break;
    }
    totalDecodedBytes += length;

    const slice = nameBytes.subarray(strStart, strEnd);
    const decoded = encoding === "utf16be" ? decodeUtf16BE(slice) : decodeLatin1(slice);
    if (decoded.length === 0) {
      continue;
    }

    bestById.set(nameId, { priority, value: decoded });
  }

  const familyName = bestById.get(16)?.value ?? bestById.get(1)?.value ?? "";
  const subfamilyName = bestById.get(17)?.value ?? bestById.get(2)?.value ?? "";
  const fullName = bestById.get(4)?.value ?? (familyName && subfamilyName ? `${familyName} ${subfamilyName}` : familyName);
  const postScriptName = bestById.get(6)?.value ?? "";

  return { familyName, subfamilyName, fullName, postScriptName };
}

function buildFaceMetadataFromTables(
  directory: ParsedSfntDirectory,
  faceIndex: number,
  headBytes: Uint8Array | null,
  hheaBytes: Uint8Array | null,
  os2Bytes: Uint8Array | null,
  nameBytes: Uint8Array | null,
): FontFaceMetadata {
  let unitsPerEm: number | null = null;
  let headItalic = false;
  let headBold = false;
  if (headBytes && headBytes.byteLength >= 54) {
    const upm = readUint16BE(headBytes, 18);
    if (upm > 0) {
      unitsPerEm = upm;
    }
    const macStyle = readUint16BE(headBytes, 44);
    headBold = (macStyle & 0x0001) !== 0;
    headItalic = (macStyle & 0x0002) !== 0;
  }

  let ascent: number | null = null;
  let descent: number | null = null;
  let lineGap = 0;
  if (hheaBytes && hheaBytes.byteLength >= 10) {
    ascent = readInt16BE(hheaBytes, 4);
    descent = readInt16BE(hheaBytes, 6);
    lineGap = readInt16BE(hheaBytes, 8);
  }

  let weightClass: number | null = null;
  let os2Italic = false;
  let capHeight: number | null = null;
  let xHeight: number | null = null;

  if (os2Bytes && os2Bytes.byteLength >= 68) {
    const version = readUint16BE(os2Bytes, 0);
    const rawWeight = readUint16BE(os2Bytes, 4);
    if (rawWeight >= 100 && rawWeight <= 1000) {
      weightClass = rawWeight;
    } else if (rawWeight > 0 && rawWeight < 10) {
      // Legacy 1..9 weight encoding -> 100..900
      weightClass = rawWeight * 100;
    }
    const fsSelection = readUint16BE(os2Bytes, 62);
    os2Italic = (fsSelection & 0x0001) !== 0 || (fsSelection & 0x0200) !== 0;

    if (ascent === null && os2Bytes.byteLength >= 74) {
      ascent = readInt16BE(os2Bytes, 68);
      descent = readInt16BE(os2Bytes, 70);
      lineGap = readInt16BE(os2Bytes, 72);
    }
    if (version >= 2 && os2Bytes.byteLength >= 90) {
      const rawXHeight = readInt16BE(os2Bytes, 86);
      const rawCapHeight = readInt16BE(os2Bytes, 88);
      if (rawXHeight > 0) {
        xHeight = rawXHeight;
      }
      if (rawCapHeight > 0) {
        capHeight = rawCapHeight;
      }
    }
  }

  const parsedNames = nameBytes
    ? parseNameTable(nameBytes)
    : { familyName: "", subfamilyName: "", fullName: "", postScriptName: "" };

  const combinedNameLower = `${parsedNames.subfamilyName} ${parsedNames.fullName} ${parsedNames.postScriptName}`.toLowerCase();
  const isItalic =
    os2Italic ||
    headItalic ||
    /\b(?:italic|oblique)\b/i.test(parsedNames.subfamilyName) ||
    /(?:italic|oblique)/i.test(parsedNames.postScriptName);

  if (weightClass === null) {
    if (/(?:ultralight|extralight|hairline)/i.test(combinedNameLower)) {
      weightClass = 200;
    } else if (/\bthin\b/i.test(combinedNameLower)) {
      weightClass = 100;
    } else if (/\blight\b|w3\b/i.test(combinedNameLower)) {
      weightClass = 300;
    } else if (/\b(?:black|heavy|ultrabold)\b/i.test(combinedNameLower)) {
      weightClass = 900;
    } else if (/\b(?:semibold|demibold)\b|w6\b/i.test(combinedNameLower)) {
      weightClass = 600;
    } else if (headBold || /\bbold\b/i.test(combinedNameLower)) {
      weightClass = 700;
    } else if (/\bmedium\b/i.test(combinedNameLower)) {
      weightClass = 500;
    } else {
      weightClass = 400;
    }
  }

  const metrics: FontMetrics | null =
    unitsPerEm !== null && ascent !== null && descent !== null
      ? {
          unitsPerEm,
          ascent,
          descent,
          lineGap,
          capHeight,
          xHeight,
        }
      : null;

  return {
    faceIndex,
    familyName: parsedNames.familyName,
    subfamilyName: parsedNames.subfamilyName,
    fullName: parsedNames.fullName,
    postScriptName: parsedNames.postScriptName,
    weightClass,
    isItalic,
    isCff: directory.isCff,
    metrics,
    estimatedFaceBytes: directory.estimatedFaceBytes,
  };
}

/**
 * Batched range-reader font inspector. Inspects ALL faces of a 75–128 MiB TTC
 * in at most 5 batched range reads (~20–80 KiB total), making it fast even over
 * subprocess-backed dirfd readers on macOS.
 */
export async function inspectFontBatched(
  readBatch: AsyncByteRangeBatchReader,
  fileSizeBytes: number,
): Promise<FontFileInspection> {
  if (!Number.isFinite(fileSizeBytes) || fileSizeBytes < 12) {
    return {
      format: "unknown",
      fileSizeBytes: Math.max(0, Math.floor(fileSizeBytes || 0)),
      faceCount: 0,
      faces: [],
    };
  }

  const [magicBuf] = await readBatch([[0, 12]]);
  if (!magicBuf || magicBuf.byteLength < 12) {
    return { format: "unknown", fileSizeBytes, faceCount: 0, faces: [] };
  }

  const magic = readUint32BE(magicBuf, 0);

  if (magic === WOFF2_MAGIC) {
    return {
      format: "woff2",
      fileSizeBytes,
      faceCount: 1,
      faces: [],
    };
  }

  let format: InspectedFontFormat;
  let faceCount = 0;
  let faceOffsets: number[] = [];
  let reservedHeaderEnd = 12;

  if (isSupportedSfntMagic(magic)) {
    format = "sfnt";
    faceCount = 1;
    faceOffsets = [0];
    reservedHeaderEnd = 12;
  } else if (magic === TTC_MAGIC) {
    const majorVersion = readUint16BE(magicBuf, 4);
    const numFontsRaw = readUint32BE(magicBuf, 8);
    // R7-L2: Reject malformed TTC collections declaring > MAX_TTC_VALIDATION_FACES
    // and read ALL `numFontsRaw` face headers so every sibling directory is protected.
    if (
      (majorVersion !== 1 && majorVersion !== 2) ||
      numFontsRaw === 0 ||
      numFontsRaw > MAX_TTC_VALIDATION_FACES
    ) {
      return { format: "unknown", fileSizeBytes, faceCount: 0, faces: [] };
    }
    const ttcHeaderEnd = (majorVersion === 2 ? 24 : 12) + numFontsRaw * 4;
    const offsetTableLen = numFontsRaw * 4;
    if (12 + offsetTableLen > fileSizeBytes || ttcHeaderEnd > fileSizeBytes) {
      return { format: "unknown", fileSizeBytes, faceCount: 0, faces: [] };
    }
    const [offsetBuf] = await readBatch([[12, offsetTableLen]]);
    if (!offsetBuf || offsetBuf.byteLength < offsetTableLen) {
      return { format: "unknown", fileSizeBytes, faceCount: 0, faces: [] };
    }
    format = "ttc";
    faceCount = numFontsRaw;
    reservedHeaderEnd = ttcHeaderEnd;
    for (let i = 0; i < numFontsRaw; i++) {
      faceOffsets.push(readUint32BE(offsetBuf, i * 4));
    }
  } else {
    return { format: "unknown", fileSizeBytes, faceCount: 0, faces: [] };
  }

  // Batch 1: read ALL face 12-byte SFNT headers (up to MAX_TTC_VALIDATION_FACES = 128)
  const validFaceEntries: Array<{ faceIndex: number; faceOffset: number }> = [];
  const headerRanges: Array<readonly [number, number]> = [];
  for (let i = 0; i < faceOffsets.length; i++) {
    const faceOffset = faceOffsets[i];
    const minFaceOffset = format === "ttc" ? reservedHeaderEnd : 0;
    if (faceOffset >= minFaceOffset && faceOffset + 12 <= fileSizeBytes) {
      validFaceEntries.push({ faceIndex: i, faceOffset });
      headerRanges.push([faceOffset, 12]);
    }
  }
  if (headerRanges.length === 0) {
    return { format, fileSizeBytes, faceCount, faces: [] };
  }

  const headerBufs = await readBatch(headerRanges);

  // Batch 2: collect reserved directory ranges for ALL valid faces (0..numFonts-1),
  // and read full table directories for inspected faces (0..MAX_TTC_FACES-1).
  const allFaceDirRanges: Array<readonly [number, number]> =
    format === "ttc" ? [[0, reservedHeaderEnd]] : [];
  const dirRequests: Array<{
    faceIndex: number;
    faceOffset: number;
    sfntVersion: number;
    numTables: number;
  }> = [];
  const dirRanges: Array<readonly [number, number]> = [];
  for (let i = 0; i < validFaceEntries.length; i++) {
    const parsedHeader = parseSfntHeaderFromBytes(headerBufs[i] ?? new Uint8Array(0));
    if (!parsedHeader) continue;
    const dirBytes = parsedHeader.numTables * 16;
    const dirStart = validFaceEntries[i].faceOffset + 12;
    if (dirStart + dirBytes > fileSizeBytes) continue;
    if (format === "ttc") {
      allFaceDirRanges.push([validFaceEntries[i].faceOffset, dirStart + dirBytes]);
    }
    if (validFaceEntries[i].faceIndex >= MAX_TTC_FACES) {
      continue;
    }
    dirRequests.push({
      faceIndex: validFaceEntries[i].faceIndex,
      faceOffset: validFaceEntries[i].faceOffset,
      sfntVersion: parsedHeader.sfntVersion,
      numTables: parsedHeader.numTables,
    });
    dirRanges.push([dirStart, dirBytes]);
  }
  if (dirRanges.length === 0) {
    return { format, fileSizeBytes, faceCount, faces: [] };
  }

  const dirBufs = await readBatch(dirRanges);

  // Batch 3: collect all unique (offset, length) metadata table slices across all faces!
  const directories: Array<{ faceIndex: number; dir: ParsedSfntDirectory }> = [];
  const uniqueRanges = new Map<string, number>();
  const metaRanges: Array<readonly [number, number]> = [];
  const faceTableRefs: Array<{
    headIdx: number;
    hheaIdx: number;
    maxpIdx: number;
    os2Idx: number;
    nameIdx: number;
  }> = [];

  const registerTableSlice = (
    byTag: Map<string, RawTableRecord>,
    tag: string,
    maxLen: number,
    readPrefixOnly = false,
  ): number => {
    const rec = byTag.get(tag);
    if (!rec || rec.length === 0) {
      return -1;
    }
    if (!readPrefixOnly && rec.length > maxLen) {
      return -1;
    }
    const readLen = readPrefixOnly ? Math.min(rec.length, maxLen) : rec.length;
    const key = `${rec.offset}:${readLen}`;
    const existing = uniqueRanges.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const idx = metaRanges.length;
    uniqueRanges.set(key, idx);
    metaRanges.push([rec.offset, readLen]);
    return idx;
  };

  for (let i = 0; i < dirRequests.length; i++) {
    const req = dirRequests[i];
    const dir = validateSfntTableDirectory(
      req.sfntVersion,
      req.numTables,
      dirBufs[i] ?? new Uint8Array(0),
      fileSizeBytes,
      {
        faceOffset: req.faceOffset,
        reservedHeaderEnd,
        reservedRanges: allFaceDirRanges.length > 0 ? allFaceDirRanges : undefined,
      },
    );
    if (!dir) continue;
    // R5-L1 & R6-L1: Require essential SFNT tables (head, maxp, hhea, hmtx) before emitting a TTC face
    if (format === "ttc" && getMissingRequiredSfntTables(dir).length > 0) {
      continue;
    }
    const byTag = new Map<string, RawTableRecord>();
    for (const t of dir.tables) {
      byTag.set(t.tag, t);
    }
    directories.push({ faceIndex: req.faceIndex, dir });
    faceTableRefs.push({
      headIdx: registerTableSlice(byTag, "head", MIN_HEAD_TABLE_BYTES, true),
      hheaIdx: registerTableSlice(byTag, "hhea", MIN_HHEA_TABLE_BYTES, true),
      maxpIdx: registerTableSlice(byTag, "maxp", MIN_MAXP_TABLE_BYTES, true),
      os2Idx: registerTableSlice(byTag, "OS/2", 96, true),
      nameIdx: registerTableSlice(byTag, "name", MAX_NAME_TABLE_BYTES),
    });
  }

  const metaBufs = metaRanges.length > 0 ? await readBatch(metaRanges) : [];
  const getMeta = (idx: number): Uint8Array | null => {
    if (idx < 0 || idx >= metaBufs.length) return null;
    const expectedLen = metaRanges[idx][1];
    const buf = metaBufs[idx];
    return buf && buf.byteLength === expectedLen ? buf : null;
  };

  const faces: FontFaceMetadata[] = [];
  for (let i = 0; i < directories.length; i++) {
    const refs = faceTableRefs[i];
    const headBytes = getMeta(refs.headIdx);
    const hheaBytes = getMeta(refs.hheaIdx);
    const maxpBytes = getMeta(refs.maxpIdx);
    // R6-L1: Validate head/maxp/hhea/hmtx structural invariants for all TTC faces
    // and for standalone SFNTs that declare all 4 required tables.
    if (
      format === "ttc" ||
      getMissingRequiredSfntTables(directories[i].dir).length === 0
    ) {
      if (
        validateRequiredSfntTableStructures(
          directories[i].dir,
          headBytes,
          hheaBytes,
          maxpBytes,
        ) !== null
      ) {
        continue;
      }
    }
    faces.push(
      buildFaceMetadataFromTables(
        directories[i].dir,
        directories[i].faceIndex,
        headBytes,
        hheaBytes,
        getMeta(refs.os2Idx),
        getMeta(refs.nameIdx),
      ),
    );
  }

  return {
    format,
    fileSizeBytes,
    faceCount,
    faces,
  };
}

/**
 * Streaming range-reader font inspector. Reads ONLY headers, table directories,
 * and `head`/`hhea`/`OS/2`/`name` tables (~20–60 KiB even for a 75–128 MiB TTC).
 */
export async function inspectFontReader(
  readAt: AsyncByteRangeReader,
  fileSizeBytes: number,
): Promise<FontFileInspection> {
  return inspectFontBatched(
    (ranges) => Promise.all(ranges.map(([offset, length]) => readAt(offset, length))),
    fileSizeBytes,
  );
}

export async function inspectFontHandle(
  handle: FileHandle,
  fileSizeBytes?: number,
): Promise<FontFileInspection> {
  const size =
    fileSizeBytes !== undefined ? fileSizeBytes : Number((await handle.stat({ bigint: true })).size);
  return inspectFontReader((offset, length) => readExactFromHandle(handle, offset, length), size);
}

/**
 * Inspects a font file on disk reading ONLY header + metadata tables via `FileHandle`.
 */
export async function inspectFontFile(filePath: string): Promise<FontFileInspection> {
  const handle = await fs.open(filePath, "r");
  try {
    return await inspectFontHandle(handle);
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Inspects an in-memory SFNT/TTC/WOFF2 buffer (ideal for deterministic unit tests).
 */
export async function inspectFontBuffer(buffer: Uint8Array): Promise<FontFileInspection> {
  return inspectFontReader(async (offset, length) => {
    if (offset >= buffer.byteLength || length <= 0) {
      return new Uint8Array(0);
    }
    const end = Math.min(buffer.byteLength, offset + length);
    return buffer.subarray(offset, end);
  }, buffer.byteLength);
}

function normalizeMatchToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export type MonospaceFontStyle = "bold" | "italic" | "bold-italic";

export const MONOSPACE_STYLE_SUFFIX =
  /[\s_-]*(?:(regular|normal|book|roman|medium|(?:extra[\s_-]*|ultra[\s_-]*)?light|thin|(?:(?:semi|demi|extra|ultra)[\s_-]*)?bold|black|heavy)[\s_-]*)?(italic|oblique)?$/i;

export function getMonospaceFamilyStem(name: string): string {
  return normalizeMatchToken(name.replace(MONOSPACE_STYLE_SUFFIX, ""));
}

export function matchesMonospaceFaceStyle(
  face: FontFaceMetadata,
  regularWeight: number,
  style: MonospaceFontStyle,
): boolean {
  if (face.isItalic !== (style !== "bold")) {
    return false;
  }
  const hasHeavyStyle = [face.subfamilyName, face.fullName, face.postScriptName].some(
    (name) => /(?:black|heavy|extrabold|ultrabold)(?:italic|oblique)?$/.test(normalizeMatchToken(name)),
  );
  if (hasHeavyStyle) {
    return false;
  }
  const weight = face.weightClass ?? 400;
  if (style === "italic") {
    return weight < 550 && Math.abs(weight - regularWeight) <= 100;
  }
  return (
    weight >= 550 &&
    weight <= 750 &&
    (weight > regularWeight || (style === "bold-italic" && weight === regularWeight))
  );
}

function isPrivateSystemFace(face: FontFaceMetadata): boolean {
  return (
    face.familyName.startsWith(".") ||
    face.fullName.startsWith(".") ||
    face.postScriptName.startsWith(".")
  );
}

function getFaceSearchText(face: FontFaceMetadata): string {
  return `${face.familyName} ${face.subfamilyName} ${face.fullName} ${face.postScriptName}`;
}

function isExplicitSimplifiedChineseFace(face: FontFaceMetadata): boolean {
  const text = getFaceSearchText(face);
  const norm = normalizeMatchToken(text);
  return (
    /\bsc\b/i.test(text) ||
    norm.includes("pingfangsc") ||
    norm.includes("stheitisc") ||
    norm.includes("stsongtisc") ||
    norm.includes("notosanscjksc") ||
    norm.includes("notosansmonocjksc") ||
    norm.includes("notosanssc") ||
    norm.includes("sourcehansanssc") ||
    norm.includes("sourcehansanscn") ||
    norm.includes("hiraginosansgb") ||
    norm.includes("sarasagothicsc") ||
    norm.includes("sarasamonosc") ||
    norm.includes("yahei") ||
    norm.includes("simhei") ||
    norm.includes("simsun") ||
    norm.includes("wenquanyi") ||
    norm.includes("lxgwwenkai")
  );
}

function isNonSimplifiedCjkVariantFace(face: FontFaceMetadata): boolean {
  const text = getFaceSearchText(face);
  const norm = normalizeMatchToken(text);
  return (
    /\b(?:hk|tc|jp|kr|tw|mo)\b/i.test(text) ||
    norm.includes("pingfanghk") ||
    norm.includes("pingfangtc") ||
    norm.includes("pingfangmo") ||
    norm.includes("stheititc") ||
    norm.includes("stsongtitc") ||
    norm.includes("notosanscjktc") ||
    norm.includes("notosanscjkjp") ||
    norm.includes("notosanscjkkr") ||
    norm.includes("notosanscjkhk") ||
    norm.includes("sourcehansanstc") ||
    norm.includes("sourcehansansjp") ||
    norm.includes("sourcehansanskr") ||
    norm.includes("sourcehansanshk")
  );
}

/**
 * Deterministically selects the best Regular monospace face from a font collection
 * (e.g. `Menlo.ttc` Face `[0]` `Menlo-Regular`, `wt=400`, non-italic).
 */
export function selectBestMonospaceFace(
  faces: readonly FontFaceMetadata[],
  preferredFamily?: string,
): FontFaceMetadata | null {
  if (faces.length === 0) {
    return null;
  }

  const preferredNorm = preferredFamily ? normalizeMatchToken(preferredFamily) : "";
  let best: FontFaceMetadata | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const face of faces) {
    let score = 0;
    const text = getFaceSearchText(face);
    const norm = normalizeMatchToken(text);
    const familyNorm = normalizeMatchToken(face.familyName);

    if (preferredNorm.length > 0) {
      if (familyNorm === preferredNorm) {
        score += 10_000;
      } else if (norm.includes(preferredNorm)) {
        score += 5_000;
      }
    }

    if (isPrivateSystemFace(face)) {
      score -= 400;
    }

    score += face.isItalic ? -2_000 : 2_000;

    const wt = face.weightClass ?? 400;
    score += 1_000 - Math.abs(wt - 400) * 2;
    if (wt === 400) {
      score += 300;
    }
    if (/\b(?:regular|normal|book)\b/i.test(face.subfamilyName) || /regular$/i.test(face.postScriptName)) {
      score += 300;
    }
    if (/\b(?:condensed|narrow|compressed)\b/i.test(text)) {
      score -= 500;
    }

    if (score > bestScore || (score === bestScore && best && face.faceIndex < best.faceIndex)) {
      bestScore = score;
      best = face;
    }
  }

  return best;
}

export function selectBestMonospaceStyledFace(
  faces: readonly FontFaceMetadata[],
  regularFace: FontFaceMetadata,
  style: MonospaceFontStyle,
): FontFaceMetadata | null {
  const family = getMonospaceFamilyStem(regularFace.familyName);
  if (!family) {
    return null;
  }
  const regularWeight = regularFace.weightClass ?? 400;
  const preferredWeight = style === "italic" ? regularWeight : 700;
  const regularIsPrivate = isPrivateSystemFace(regularFace);
  const widthPattern = /\b(condensed|narrow|compressed)\b/i;
  const getWidthQualifier = (face: FontFaceMetadata) => {
    const text = getFaceSearchText(face).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ");
    return widthPattern.exec(text)?.[1]?.toLowerCase();
  };
  const regularWidth = getWidthQualifier(regularFace);
  let best: FontFaceMetadata | null = null;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const face of faces) {
    if (
      face.faceIndex === regularFace.faceIndex ||
      getMonospaceFamilyStem(face.familyName) !== family ||
      !matchesMonospaceFaceStyle(face, regularWeight, style)
    ) {
      continue;
    }
    const privatePenalty = !regularIsPrivate && isPrivateSystemFace(face) ? 2 : 0;
    const widthPenalty = getWidthQualifier(face) !== regularWidth ? 1 : 0;
    const penalty = privatePenalty + widthPenalty;
    const distance = Math.abs((face.weightClass ?? 400) - preferredWeight);
    if (
      !best ||
      penalty < bestPenalty ||
      (penalty === bestPenalty &&
        (distance < bestDistance ||
          (distance === bestDistance && face.faceIndex < best.faceIndex)))
    ) {
      best = face;
      bestPenalty = penalty;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * Deterministically selects the best Simplified Chinese Regular CJK face:
 * strongly prefers SC region + weight ~400 + public (non-dot) Regular face
 * (verified on `PingFang.ttc` -> Face `[2]` `PingFangSC-Regular`, `STHeiti Medium.ttc`
 * -> Face `[1]` `STHeitiSC-Medium`, `Songti.ttc` -> Face `[6]` `STSongti-SC-Regular`,
 * `Hiragino Sans GB.ttc` -> Face `[0]` `HiraginoSansGB-W3`).
 */
export function selectBestCjkRegularFace(
  faces: readonly FontFaceMetadata[],
  preferredFamily?: string,
): FontFaceMetadata | null {
  if (faces.length === 0) {
    return null;
  }

  const preferredNorm = preferredFamily ? normalizeMatchToken(preferredFamily) : "";
  let best: FontFaceMetadata | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const face of faces) {
    let score = 0;
    const text = getFaceSearchText(face);
    const norm = normalizeMatchToken(text);
    const familyNorm = normalizeMatchToken(face.familyName);

    if (preferredNorm.length > 0) {
      if (familyNorm === preferredNorm) {
        score += 10_000;
      } else if (norm.includes(preferredNorm)) {
        score += 5_000;
      }
    }

    if (isExplicitSimplifiedChineseFace(face)) {
      score += 4_000;
    } else if (isNonSimplifiedCjkVariantFace(face)) {
      score -= 3_000;
    }

    if (isPrivateSystemFace(face)) {
      score -= 800;
    }

    score += face.isItalic ? -2_500 : 2_500;

    const wt = face.weightClass ?? 400;
    if (wt === 400) {
      score += 2_000;
    } else if (wt > 400 && wt <= 550) {
      score += 1_400;
    } else if (wt >= 280 && wt < 400) {
      score += 900;
    } else if (wt > 550) {
      score -= 1_500 + (wt - 550) * 2;
    } else {
      score -= 2_000 + (280 - wt) * 3;
    }

    if (/\b(?:regular|normal|book)\b/i.test(face.subfamilyName) || /regular$/i.test(face.postScriptName)) {
      score += 400;
    }
    if (/(?:ultralight|extralight|hairline|\bthin\b)/i.test(text)) {
      score -= 1_200;
    }
    if (/(?:\bblack\b|\bheavy\b|ultrabold|extrabold)/i.test(text)) {
      score -= 1_500;
    }
    if (/(?:\bbold\b|semibold|demibold)/i.test(text)) {
      score -= 900;
    }
    if (/(?:italic|oblique)/i.test(text)) {
      score -= 1_500;
    }

    if (score > bestScore || (score === bestScore && best && face.faceIndex < best.faceIndex)) {
      bestScore = score;
      best = face;
    }
  }

  return best;
}

/**
 * Deterministically selects a matching Bold/Semibold CJK face (`weightClass` in `[550, 750]`,
 * non-italic, distinct from `regularFace`) such as `PingFang.ttc` Face `[8]` (`PingFangSC-Semibold`),
 * `Hiragino Sans GB.ttc` Face `[2]` (`HiraginoSansGB-W6`), or `NotoSansCJKsc-Bold` (`wt=700`).
 */
export function selectBestCjkBoldFace(
  faces: readonly FontFaceMetadata[],
  regularFace: FontFaceMetadata,
): FontFaceMetadata | null {
  const regularIsSc = isExplicitSimplifiedChineseFace(regularFace);
  const regularIsPrivate = isPrivateSystemFace(regularFace);
  const regularWeight = regularFace.weightClass ?? 400;

  let best: FontFaceMetadata | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const face of faces) {
    if (face.faceIndex === regularFace.faceIndex) continue;
    if (face.isItalic) continue;

    const text = getFaceSearchText(face);
    if (/(?:\bblack\b|\bheavy\b|ultrabold|extrabold)/i.test(text)) {
      continue;
    }

    const wt = face.weightClass ?? 400;
    const isBoldNamed = /(?:\bbold\b|semibold|demibold|\bw6\b)/i.test(text);
    const inBoldWeightRange = wt >= 600 && wt <= 750;
    if (!inBoldWeightRange && !(isBoldNamed && wt >= 550 && wt <= 750)) {
      continue;
    }
    if (wt <= regularWeight) {
      continue;
    }

    let score = 0;
    if (regularIsSc) {
      if (isExplicitSimplifiedChineseFace(face)) {
        score += 4_000;
      } else if (isNonSimplifiedCjkVariantFace(face)) {
        // Never cross-pair an SC Regular face with an HK/TC/JP/KR Bold face
        continue;
      }
    }

    if (!regularIsPrivate && isPrivateSystemFace(face)) {
      score -= 1_000;
    }

    // Prefer 600 (Semibold) and 700 (Bold) equally near 650
    score += 1_500 - Math.abs(wt - 650) * 3;
    if (isBoldNamed) {
      score += 400;
    }
    if (
      face.familyName.length > 0 &&
      regularFace.familyName.length > 0 &&
      normalizeMatchToken(face.familyName) === normalizeMatchToken(regularFace.familyName)
    ) {
      score += 1_000;
    }

    if (score > bestScore || (score === bestScore && best && face.faceIndex < best.faceIndex)) {
      bestScore = score;
      best = face;
    }
  }

  return best;
}

/**
 * Batched single-face TTC extractor. Extracts ONLY `faceIndex`'s table directory
 * and referenced tables (at most 3 batched range reads, NEVER reading unrelated
 * faces) into a strictly valid standalone SFNT (`0x00010000` or `OTTO`).
 */
export async function extractSingleFaceFromTtcBatched(
  readBatch: AsyncByteRangeBatchReader,
  fileSize: number,
  faceIndex: number,
  maxOutputBytes: number = DEFAULT_MAX_EXTRACTED_FACE_BYTES,
): Promise<Uint8Array> {
  const directory = await loadValidatedTtcFaceDirectory(readBatch, fileSize, faceIndex);

  // Sort tables strictly ascending by 4-byte unsigned tag per OpenType spec
  const sortedTables = [...directory.tables].sort((a, b) => a.tagInt - b.tagInt);
  const numTables = sortedTables.length;
  const sfntHeaderSize = 12 + numTables * 16;

  let totalOutputBytes = sfntHeaderSize;
  for (const table of sortedTables) {
    const padded = align4(table.length);
    if (padded < table.length || totalOutputBytes + padded > maxOutputBytes) {
      throw new Error(
        `Extracted TTC face ${faceIndex} exceeds maximum allowed size (${maxOutputBytes} bytes)`,
      );
    }
    totalOutputBytes += padded;
  }

  const nonEmptyIndices: number[] = [];
  const tableRanges: Array<readonly [number, number]> = [];
  for (let i = 0; i < sortedTables.length; i++) {
    if (sortedTables[i].length > 0) {
      nonEmptyIndices.push(i);
      tableRanges.push([sortedTables[i].offset, sortedTables[i].length]);
    }
  }
  const fetchedTables = tableRanges.length > 0 ? await readBatch(tableRanges) : [];
  const tableBytesByIndex = new Map<number, Uint8Array>();
  for (let k = 0; k < nonEmptyIndices.length; k++) {
    tableBytesByIndex.set(nonEmptyIndices[k], fetchedTables[k] ?? new Uint8Array(0));
  }

  const output = new Uint8Array(totalOutputBytes);

  // Write SFNT offset table
  const entrySelector = Math.floor(Math.log2(numTables));
  const searchRange = (1 << entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;

  writeUint32BE(output, 0, directory.sfntVersion);
  writeUint16BE(output, 4, numTables);
  writeUint16BE(output, 6, searchRange);
  writeUint16BE(output, 8, entrySelector);
  writeUint16BE(output, 10, rangeShift);

  let destOffset = sfntHeaderSize;
  let headDestOffset: number | null = null;
  let headTableLength = 0;

  for (let i = 0; i < numTables; i++) {
    const table = sortedTables[i];
    const tableBytes = table.length > 0 ? (tableBytesByIndex.get(i) ?? new Uint8Array(0)) : new Uint8Array(0);
    if (tableBytes.byteLength !== table.length) {
      throw new Error(`TTC table "${table.tag}" truncated during extraction`);
    }

    output.set(tableBytes, destOffset);

    if (table.tag === "head" && table.length >= 12) {
      headDestOffset = destOffset;
      headTableLength = table.length;
      // Zero head.checkSumAdjustment before computing table & whole-file checksums
      writeUint32BE(output, destOffset + 8, 0);
    }

    const paddedLen = align4(table.length);
    const tableCheckSum = computeSfntChecksum(output, destOffset, paddedLen);

    const recordOff = 12 + i * 16;
    writeUint32BE(output, recordOff, table.tagInt);
    writeUint32BE(output, recordOff + 4, tableCheckSum);
    writeUint32BE(output, recordOff + 8, destOffset);
    writeUint32BE(output, recordOff + 12, table.length);

    destOffset += paddedLen;
  }

  if (headDestOffset !== null && headTableLength >= 12) {
    const wholeFileSum = computeSfntChecksum(output, 0, totalOutputBytes);
    const adjustment = (HEAD_CHECKSUM_MAGIC - wholeFileSum) >>> 0;
    writeUint32BE(output, headDestOffset + 8, adjustment);
  }

  return output;
}

/**
 * Extracts a single face `faceIndex` from a TrueType Collection (`ttcf`) via an
 * arbitrary range reader into a strictly valid standalone SFNT (`0x00010000` or `OTTO`).
 */
export async function extractSingleFaceFromTtcReader(
  readAt: AsyncByteRangeReader,
  fileSize: number,
  faceIndex: number,
  maxOutputBytes: number = DEFAULT_MAX_EXTRACTED_FACE_BYTES,
): Promise<Uint8Array> {
  return extractSingleFaceFromTtcBatched(
    (ranges) => Promise.all(ranges.map(([offset, length]) => readAt(offset, length))),
    fileSize,
    faceIndex,
    maxOutputBytes,
  );
}

export async function extractSingleFaceFromTtcHandle(
  handle: FileHandle,
  fileSize: number,
  faceIndex: number,
  maxOutputBytes: number = DEFAULT_MAX_EXTRACTED_FACE_BYTES,
): Promise<Uint8Array> {
  return extractSingleFaceFromTtcReader(
    (offset, length) => readExactFromHandle(handle, offset, length),
    fileSize,
    faceIndex,
    maxOutputBytes,
  );
}

/**
 * Extracts a single face `faceIndex` from a TTC file on disk into a standalone SFNT buffer
 * without loading unrelated faces into RAM.
 */
export async function extractSingleFaceFromTtc(
  filePath: string,
  faceIndex: number,
  maxOutputBytes: number = DEFAULT_MAX_EXTRACTED_FACE_BYTES,
): Promise<Uint8Array> {
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat({ bigint: true });
    return await extractSingleFaceFromTtcHandle(
      handle,
      Number(stat.size),
      faceIndex,
      maxOutputBytes,
    );
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Extracts a single face `faceIndex` from an in-memory TTC buffer into a standalone SFNT buffer.
 */
export async function extractSingleFaceFromTtcBuffer(
  buffer: Uint8Array,
  faceIndex: number,
  maxOutputBytes: number = DEFAULT_MAX_EXTRACTED_FACE_BYTES,
): Promise<Uint8Array> {
  return extractSingleFaceFromTtcReader(
    async (offset, length) => {
      if (offset >= buffer.byteLength || length <= 0) {
        return new Uint8Array(0);
      }
      const end = Math.min(buffer.byteLength, offset + length);
      return buffer.subarray(offset, end);
    },
    buffer.byteLength,
    faceIndex,
    maxOutputBytes,
  );
}

async function writeExactToHandle(
  handle: FileHandle,
  bytes: Uint8Array,
  position: number,
): Promise<void> {
  let written = 0;
  while (written < bytes.byteLength) {
    const { bytesWritten } = await handle.write(
      bytes,
      written,
      bytes.byteLength - written,
      position + written,
    );
    if (bytesWritten <= 0) {
      throw new Error("Short write while streaming extracted TTC face");
    }
    written += bytesWritten;
  }
}

/**
 * R4-H5: Streams a single face `faceIndex` from a TrueType Collection (`ttcf`)
 * directly into an output `FileHandle` in bounded `<= 2 MiB` 4-byte-aligned chunks
 * (~4 MiB peak RAM even for 100–256 MiB TTC faces!) with exact OpenType SFNT
 * header/table checksums and `head.checkSumAdjustment`, returning `{ sizeBytes, sha256 }`.
 */
export async function extractSingleFaceFromTtcToFileHandle(
  readBatch: AsyncByteRangeBatchReader,
  fileSize: number,
  faceIndex: number,
  outHandle: FileHandle,
  maxOutputBytes: number = DEFAULT_MAX_EXTRACTED_FACE_BYTES,
): Promise<StreamedTtcExtractionResult> {
  const directory = await loadValidatedTtcFaceDirectory(readBatch, fileSize, faceIndex);

  const sortedTables = [...directory.tables].sort((a, b) => a.tagInt - b.tagInt);
  const numTables = sortedTables.length;
  const sfntHeaderSize = 12 + numTables * 16;

  let totalOutputBytes = sfntHeaderSize;
  for (const table of sortedTables) {
    const padded = align4(table.length);
    if (padded < table.length || totalOutputBytes + padded > maxOutputBytes) {
      throw new Error(
        `Extracted TTC face ${faceIndex} exceeds maximum allowed size (${maxOutputBytes} bytes)`,
      );
    }
    totalOutputBytes += padded;
  }

  const headerBuf = new Uint8Array(sfntHeaderSize);
  const entrySelector = Math.floor(Math.log2(numTables));
  const searchRange = (1 << entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;

  writeUint32BE(headerBuf, 0, directory.sfntVersion);
  writeUint16BE(headerBuf, 4, numTables);
  writeUint16BE(headerBuf, 6, searchRange);
  writeUint16BE(headerBuf, 8, entrySelector);
  writeUint16BE(headerBuf, 10, rangeShift);

  let destOffset = sfntHeaderSize;
  let headDestOffset: number | null = null;
  let headTableLength = 0;
  let bodyCheckSum = 0;

  for (let i = 0; i < numTables; i++) {
    const table = sortedTables[i];
    let tableCheckSum = 0;

    if (table.tag === "head" && table.length >= 12) {
      headDestOffset = destOffset;
      headTableLength = table.length;
    }

    let copied = 0;
    while (copied < table.length) {
      const chunkLen = Math.min(STREAMING_TTC_COPY_CHUNK_BYTES, table.length - copied);
      const [chunkRaw] = await readBatch([[table.offset + copied, chunkLen]]);
      if (!chunkRaw || chunkRaw.byteLength !== chunkLen) {
        throw new Error(`TTC table "${table.tag}" truncated during streaming extraction`);
      }

      const isFinalChunk = copied + chunkLen === table.length;
      const paddedChunkLen = isFinalChunk ? align4(chunkLen) : chunkLen;
      const needsCopy =
        paddedChunkLen !== chunkLen ||
        (table.tag === "head" && table.length >= 12 && copied < 12);

      const writeBuf = needsCopy ? new Uint8Array(paddedChunkLen) : chunkRaw;
      if (needsCopy) {
        writeBuf.set(chunkRaw, 0);
        if (table.tag === "head" && table.length >= 12 && copied < 12) {
          for (let hPos = 8; hPos < 12; hPos++) {
            const rel = hPos - copied;
            if (rel >= 0 && rel < chunkLen) {
              writeBuf[rel] = 0;
            }
          }
        }
      }

      await writeExactToHandle(outHandle, writeBuf, destOffset + copied);
      const chunkSum = computeSfntChecksum(writeBuf, 0, paddedChunkLen);
      tableCheckSum = (tableCheckSum + chunkSum) >>> 0;
      bodyCheckSum = (bodyCheckSum + chunkSum) >>> 0;
      copied += chunkLen;
    }

    const recordOff = 12 + i * 16;
    writeUint32BE(headerBuf, recordOff, table.tagInt);
    writeUint32BE(headerBuf, recordOff + 4, tableCheckSum);
    writeUint32BE(headerBuf, recordOff + 8, destOffset);
    writeUint32BE(headerBuf, recordOff + 12, table.length);

    destOffset += align4(table.length);
  }

  await writeExactToHandle(outHandle, headerBuf, 0);

  if (headDestOffset !== null && headTableLength >= 12) {
    const headerSum = computeSfntChecksum(headerBuf, 0, sfntHeaderSize);
    const wholeFileSum = (headerSum + bodyCheckSum) >>> 0;
    const adjustment = (HEAD_CHECKSUM_MAGIC - wholeFileSum) >>> 0;
    const adjBuf = new Uint8Array(4);
    writeUint32BE(adjBuf, 0, adjustment);
    await writeExactToHandle(outHandle, adjBuf, headDestOffset + 8);
  }

  // Stream sequentially in 2 MiB chunks to compute authoritative SHA-256 of final SFNT
  const hash = crypto.createHash("sha256");
  const hashChunkBuf = new Uint8Array(
    Math.min(STREAMING_TTC_COPY_CHUNK_BYTES, Math.max(1, totalOutputBytes)),
  );
  let hashed = 0;
  while (hashed < totalOutputBytes) {
    const toRead = Math.min(hashChunkBuf.byteLength, totalOutputBytes - hashed);
    const { bytesRead } = await outHandle.read(hashChunkBuf, 0, toRead, hashed);
    if (bytesRead <= 0) {
      throw new Error("Extracted TTC artifact truncated while computing SHA-256");
    }
    hash.update(hashChunkBuf.subarray(0, bytesRead));
    hashed += bytesRead;
  }

  return {
    sizeBytes: totalOutputBytes,
    sha256: hash.digest("hex"),
  };
}

export async function extractSingleFaceFromTtcHandleToFileHandle(
  srcHandle: FileHandle,
  fileSize: number,
  faceIndex: number,
  outHandle: FileHandle,
  maxOutputBytes: number = DEFAULT_MAX_EXTRACTED_FACE_BYTES,
): Promise<StreamedTtcExtractionResult> {
  return extractSingleFaceFromTtcToFileHandle(
    (ranges) =>
      Promise.all(ranges.map(([offset, length]) => readExactFromHandle(srcHandle, offset, length))),
    fileSize,
    faceIndex,
    outHandle,
    maxOutputBytes,
  );
}
