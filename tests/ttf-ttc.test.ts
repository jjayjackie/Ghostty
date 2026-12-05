import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FontDescriptorSchema,
  listFontsRpc,
  statFontTransferRpc,
} from "../shared/contracts";
import {
  BUNDLED_EMOJI_FONT_ID,
  BUNDLED_EMOJI_FONT_NAME,
} from "../server/bundled-emoji-symbols-fonts";
import {
  DEFAULT_ARTIFACT_TRANSFER_LEASE_TTL_MS,
  DEFAULT_PERSISTENT_FONT_READER_IDLE_MS,
  FontDiscoveryService,
  MAX_ACTIVE_TRANSFER_LEASES,
  MAX_EXTRACTED_ARTIFACT_DISK_BYTES,
  MAX_EXTRACTED_CACHE_BYTES,
  MAX_FONT_FILE_BYTES,
  MAX_INFLIGHT_FONT_BYTES,
  MAX_SINGLE_SHOT_FONT_BYTES,
  WIDE_FONT_HINTS_PATTERN,
  getDefaultFontDirectories,
  normalizeCjkFontLabel,
  normalizePrimaryFontLabel,
} from "../server/font-discovery";
import { resolveTrustedPythonBinary } from "../server/pty-adapter";
import {
  MAX_NAME_RECORDS,
  MAX_NAME_STRING_BYTES,
  MAX_TTC_VALIDATION_FACES,
  REQUIRED_SFNT_TABLES,
  STREAMING_TTC_COPY_CHUNK_BYTES,
  computeSfntChecksum,
  extractSingleFaceFromTtc,
  extractSingleFaceFromTtcBuffer,
  extractSingleFaceFromTtcToFileHandle,
  inspectFontBatched,
  inspectFontBuffer,
  inspectFontFile,
  selectBestCjkBoldFace,
  selectBestCjkRegularFace,
  selectBestMonospaceFace,
  selectBestMonospaceStyledFace,
} from "../server/ttf-ttc";

interface SyntheticFaceSpec {
  readonly sfntVersion?: number; // 0x00010000 (TrueType) or 0x4f54544f (OTTO)
  readonly familyName: string;
  readonly subfamilyName?: string;
  readonly fullName?: string;
  readonly postScriptName?: string;
  readonly typoFamilyName?: string;
  readonly typoSubfamilyName?: string;
  readonly useMacRomanOnly?: boolean;
  readonly unitsPerEm?: number;
  readonly ascent?: number;
  readonly descent?: number;
  readonly lineGap?: number;
  readonly weightClass?: number;
  readonly isItalic?: boolean;
  readonly xHeight?: number;
  readonly capHeight?: number;
  readonly payloadTag?: string;
  readonly payloadBytes?: Uint8Array;
  readonly omitTables?: readonly string[];
}

interface BuiltTable {
  readonly tag: string;
  readonly tagInt: number;
  readonly data: Uint8Array;
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

function stringToTagInt(tag: string): number {
  return (
    ((tag.charCodeAt(0) & 0xff) << 24) |
    ((tag.charCodeAt(1) & 0xff) << 16) |
    ((tag.charCodeAt(2) & 0xff) << 8) |
    (tag.charCodeAt(3) & 0xff)
  ) >>> 0;
}

function encodeUtf16Be(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < text.length; i++) {
    view.setUint16(i * 2, text.charCodeAt(i), false);
  }
  return out;
}

function encodeMacRoman(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    out[i] = text.charCodeAt(i) & 0x7f;
  }
  return out;
}

function buildHeadTable(unitsPerEm: number): Uint8Array {
  const buf = new Uint8Array(54);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0x00010000, false); // major/minor version
  view.setUint32(4, 0x00010000, false); // fontRevision
  view.setUint32(8, 0, false); // checkSumAdjustment (filled later)
  view.setUint32(12, 0x5f0f3cf5, false); // magicNumber
  view.setUint16(16, 0x000b, false); // flags
  view.setUint16(18, unitsPerEm, false);
  return buf;
}

function buildHheaTable(ascent: number, descent: number, lineGap: number): Uint8Array {
  const buf = new Uint8Array(36);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0x00010000, false);
  view.setInt16(4, ascent, false);
  view.setInt16(6, descent, false);
  view.setInt16(8, lineGap, false);
  view.setUint16(34, 1, false); // numberOfHMetrics
  return buf;
}

function buildOs2Table(spec: {
  weightClass: number;
  isItalic: boolean;
  ascent: number;
  descent: number;
  lineGap: number;
  xHeight: number;
  capHeight: number;
}): Uint8Array {
  const buf = new Uint8Array(96);
  const view = new DataView(buf.buffer);
  view.setUint16(0, 4, false); // version 4 (includes sxHeight + sCapHeight)
  view.setUint16(4, spec.weightClass, false);
  view.setUint16(6, 5, false); // usWidthClass = medium
  view.setUint16(62, spec.isItalic ? 0x0001 : 0x0040, false); // fsSelection
  view.setInt16(68, spec.ascent, false);
  view.setInt16(70, spec.descent, false);
  view.setInt16(72, spec.lineGap, false);
  view.setInt16(86, spec.xHeight, false);
  view.setInt16(88, spec.capHeight, false);
  return buf;
}

function buildNameTable(spec: SyntheticFaceSpec): Uint8Array {
  const entries: Array<{ nameId: number; value: string }> = [
    { nameId: 1, value: spec.familyName },
    { nameId: 2, value: spec.subfamilyName ?? "Regular" },
    {
      nameId: 4,
      value: spec.fullName ?? `${spec.familyName} ${spec.subfamilyName ?? "Regular"}`,
    },
    {
      nameId: 6,
      value:
        spec.postScriptName ??
        `${spec.familyName.replace(/\s+/g, "")}-${(spec.subfamilyName ?? "Regular").replace(/\s+/g, "")}`,
    },
  ];
  if (spec.typoFamilyName) {
    entries.push({ nameId: 16, value: spec.typoFamilyName });
  }
  if (spec.typoSubfamilyName) {
    entries.push({ nameId: 17, value: spec.typoSubfamilyName });
  }

  const encoded = entries.map((entry) => ({
    nameId: entry.nameId,
    platformId: spec.useMacRomanOnly ? 1 : 3,
    encodingId: spec.useMacRomanOnly ? 0 : 1,
    languageId: spec.useMacRomanOnly ? 0 : 0x0409,
    bytes: spec.useMacRomanOnly ? encodeMacRoman(entry.value) : encodeUtf16Be(entry.value),
  }));

  const headerAndRecordsBytes = 6 + encoded.length * 12;
  const stringBytes = encoded.reduce((sum, item) => sum + item.bytes.byteLength, 0);
  const buf = new Uint8Array(headerAndRecordsBytes + stringBytes);
  const view = new DataView(buf.buffer);
  view.setUint16(0, 0, false); // format 0
  view.setUint16(2, encoded.length, false);
  view.setUint16(4, headerAndRecordsBytes, false);

  let strOffset = 0;
  for (let i = 0; i < encoded.length; i++) {
    const rec = encoded[i];
    const recPos = 6 + i * 12;
    view.setUint16(recPos, rec.platformId, false);
    view.setUint16(recPos + 2, rec.encodingId, false);
    view.setUint16(recPos + 4, rec.languageId, false);
    view.setUint16(recPos + 6, rec.nameId, false);
    view.setUint16(recPos + 8, rec.bytes.byteLength, false);
    view.setUint16(recPos + 10, strOffset, false);
    buf.set(rec.bytes, headerAndRecordsBytes + strOffset);
    strOffset += rec.bytes.byteLength;
  }

  return buf;
}

function buildMaxpTable(isCff: boolean): Uint8Array {
  const buf = new Uint8Array(isCff ? 6 : 32);
  const view = new DataView(buf.buffer);
  view.setUint32(0, isCff ? 0x00005000 : 0x00010000, false); // version 0.5 (CFF) or 1.0 (TT)
  view.setUint16(4, 1, false); // numGlyphs = 1
  return buf;
}

function buildHmtxTable(): Uint8Array {
  const buf = new Uint8Array(4);
  const view = new DataView(buf.buffer);
  view.setUint16(0, 600, false); // advanceWidth
  view.setInt16(2, 0, false); // lsb
  return buf;
}

function buildFaceTables(spec: SyntheticFaceSpec): BuiltTable[] {
  const unitsPerEm = spec.unitsPerEm ?? 1000;
  const ascent = spec.ascent ?? 880;
  const descent = spec.descent ?? -120;
  const lineGap = spec.lineGap ?? 0;
  const isCff = spec.sfntVersion === 0x4f54544f;
  const payloadTag = spec.payloadTag ?? (isCff ? "CFF " : "glyf");
  const payloadBytes =
    spec.payloadBytes ??
    new TextEncoder().encode(`payload:${spec.familyName}:${spec.postScriptName ?? "default"}:pad37`);
  const omitted = new Set(spec.omitTables ?? []);

  const tables: BuiltTable[] = [
    { tag: "head", tagInt: stringToTagInt("head"), data: buildHeadTable(unitsPerEm) },
    { tag: "hhea", tagInt: stringToTagInt("hhea"), data: buildHheaTable(ascent, descent, lineGap) },
    { tag: "maxp", tagInt: stringToTagInt("maxp"), data: buildMaxpTable(isCff) },
    { tag: "hmtx", tagInt: stringToTagInt("hmtx"), data: buildHmtxTable() },
    {
      tag: "OS/2",
      tagInt: stringToTagInt("OS/2"),
      data: buildOs2Table({
        weightClass: spec.weightClass ?? 400,
        isItalic: spec.isItalic ?? false,
        ascent,
        descent,
        lineGap,
        xHeight: spec.xHeight ?? 520,
        capHeight: spec.capHeight ?? 740,
      }),
    },
    { tag: "name", tagInt: stringToTagInt("name"), data: buildNameTable(spec) },
    { tag: payloadTag, tagInt: stringToTagInt(payloadTag), data: payloadBytes },
  ].filter((t) => !omitted.has(t.tag));

  tables.sort((a, b) => a.tagInt - b.tagInt);
  return tables;
}

function buildSyntheticSfnt(spec: SyntheticFaceSpec): Uint8Array {
  const sfntVersion = spec.sfntVersion ?? 0x00010000;
  const tables = buildFaceTables(spec);
  const numTables = tables.length;

  let maxPow2 = 1;
  let entrySelector = 0;
  while (maxPow2 * 2 <= numTables) {
    maxPow2 *= 2;
    entrySelector += 1;
  }
  const searchRange = maxPow2 * 16;
  const rangeShift = numTables * 16 - searchRange;

  const headerSize = 12 + numTables * 16;
  let totalSize = headerSize;
  for (const t of tables) {
    totalSize += align4(t.data.byteLength);
  }

  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);
  view.setUint32(0, sfntVersion, false);
  view.setUint16(4, numTables, false);
  view.setUint16(6, searchRange, false);
  view.setUint16(8, entrySelector, false);
  view.setUint16(10, rangeShift, false);

  let dataOffset = headerSize;
  let headOffset = -1;
  for (let i = 0; i < numTables; i++) {
    const t = tables[i];
    out.set(t.data, dataOffset);
    if (t.tag === "head") {
      headOffset = dataOffset;
    }
    const recOff = 12 + i * 16;
    view.setUint32(recOff, t.tagInt, false);
    view.setUint32(recOff + 4, computeSfntChecksum(t.data), false);
    view.setUint32(recOff + 8, dataOffset, false);
    view.setUint32(recOff + 12, t.data.byteLength, false);
    dataOffset += align4(t.data.byteLength);
  }

  if (headOffset >= 0) {
    const wholeSum = computeSfntChecksum(out);
    view.setUint32(headOffset + 8, (0xb1b0afba - wholeSum) >>> 0, false);
  }

  return out;
}

function buildSyntheticTtc(
  faces: readonly SyntheticFaceSpec[],
  options?: { readonly version?: 1 | 2; readonly sharedCmapBytes?: Uint8Array },
): Uint8Array {
  const version = options?.version ?? 1;
  const sharedCmap = options?.sharedCmapBytes ?? null;

  const ttcHeaderSize = (version === 2 ? 24 : 12) + faces.length * 4;
  const builtFaces = faces.map((spec) => {
    const tables = buildFaceTables(spec);
    if (sharedCmap) {
      tables.push({
        tag: "cmap",
        tagInt: stringToTagInt("cmap"),
        data: sharedCmap,
      });
      tables.sort((a, b) => a.tagInt - b.tagInt);
    }
    return {
      sfntVersion: spec.sfntVersion ?? 0x00010000,
      tables,
    };
  });

  // Layout: [TTC Header][Face 0 dir][Face 1 dir]...[shared cmap][unique face tables...]
  let cursor = align4(ttcHeaderSize);
  const faceOffsets: number[] = [];
  for (const face of builtFaces) {
    faceOffsets.push(cursor);
    cursor += align4(12 + face.tables.length * 16);
  }

  let sharedCmapOffset = -1;
  if (sharedCmap) {
    sharedCmapOffset = cursor;
    cursor += align4(sharedCmap.byteLength);
  }

  const faceTableOffsets: number[][] = [];
  for (const face of builtFaces) {
    const offsets: number[] = [];
    for (const t of face.tables) {
      if (sharedCmap && t.tag === "cmap") {
        offsets.push(sharedCmapOffset);
      } else {
        offsets.push(cursor);
        cursor += align4(t.data.byteLength);
      }
    }
    faceTableOffsets.push(offsets);
  }

  const out = new Uint8Array(cursor);
  const view = new DataView(out.buffer);
  // TTC tag 'ttcf'
  view.setUint32(0, 0x74746366, false);
  view.setUint32(4, version === 2 ? 0x00020000 : 0x00010000, false);
  view.setUint32(8, builtFaces.length, false);
  for (let i = 0; i < faceOffsets.length; i++) {
    view.setUint32(12 + i * 4, faceOffsets[i], false);
  }
  if (version === 2) {
    const dsigBase = 12 + faceOffsets.length * 4;
    view.setUint32(dsigBase, 0, false);
    view.setUint32(dsigBase + 4, 0, false);
    view.setUint32(dsigBase + 8, 0, false);
  }

  if (sharedCmap && sharedCmapOffset >= 0) {
    out.set(sharedCmap, sharedCmapOffset);
  }

  for (let fi = 0; fi < builtFaces.length; fi++) {
    const face = builtFaces[fi];
    const dirOff = faceOffsets[fi];
    const numTables = face.tables.length;
    let maxPow2 = 1;
    let entrySelector = 0;
    while (maxPow2 * 2 <= numTables) {
      maxPow2 *= 2;
      entrySelector += 1;
    }
    const searchRange = maxPow2 * 16;
    const rangeShift = numTables * 16 - searchRange;

    view.setUint32(dirOff, face.sfntVersion, false);
    view.setUint16(dirOff + 4, numTables, false);
    view.setUint16(dirOff + 6, searchRange, false);
    view.setUint16(dirOff + 8, entrySelector, false);
    view.setUint16(dirOff + 10, rangeShift, false);

    for (let ti = 0; ti < numTables; ti++) {
      const t = face.tables[ti];
      const tblOff = faceTableOffsets[fi][ti];
      if (!(sharedCmap && t.tag === "cmap")) {
        out.set(t.data, tblOff);
      }
      const recOff = dirOff + 12 + ti * 16;
      view.setUint32(recOff, t.tagInt, false);
      view.setUint32(recOff + 4, computeSfntChecksum(t.data), false);
      view.setUint32(recOff + 8, tblOff, false);
      view.setUint32(recOff + 12, t.data.byteLength, false);
    }
  }

  return out;
}

function createPingFangMockSpecs(): SyntheticFaceSpec[] {
  return [
    {
      sfntVersion: 0x4f54544f,
      familyName: "PingFang HK",
      subfamilyName: "Regular",
      fullName: "PingFang HK Regular",
      postScriptName: "PingFangHK-Regular",
      weightClass: 400,
      unitsPerEm: 1000,
      ascent: 1060,
      descent: -340,
      capHeight: 860,
      xHeight: 600,
    },
    {
      sfntVersion: 0x4f54544f,
      familyName: "PingFang TC",
      subfamilyName: "Regular",
      fullName: "PingFang TC Regular",
      postScriptName: "PingFangTC-Regular",
      weightClass: 400,
      unitsPerEm: 1000,
      ascent: 1060,
      descent: -340,
      capHeight: 860,
      xHeight: 600,
    },
    {
      sfntVersion: 0x4f54544f,
      familyName: "PingFang SC",
      subfamilyName: "Regular",
      fullName: "PingFang SC Regular",
      postScriptName: "PingFangSC-Regular",
      weightClass: 400,
      unitsPerEm: 1000,
      ascent: 1060,
      descent: -340,
      lineGap: 0,
      capHeight: 860,
      xHeight: 600,
      payloadBytes: new Uint8Array(153).fill(0x2a),
    },
    {
      sfntVersion: 0x4f54544f,
      familyName: "PingFang SC",
      subfamilyName: "Medium",
      fullName: "PingFang SC Medium",
      postScriptName: "PingFangSC-Medium",
      weightClass: 500,
      unitsPerEm: 1000,
      ascent: 1060,
      descent: -340,
      capHeight: 860,
      xHeight: 600,
    },
    {
      sfntVersion: 0x4f54544f,
      familyName: "PingFang SC",
      subfamilyName: "Semibold",
      fullName: "PingFang SC Semibold",
      postScriptName: "PingFangSC-Semibold",
      weightClass: 600,
      unitsPerEm: 1000,
      ascent: 1060,
      descent: -340,
      capHeight: 860,
      xHeight: 600,
      payloadBytes: new Uint8Array(177).fill(0x5b),
    },
    {
      sfntVersion: 0x4f54544f,
      familyName: ".PingFang SC",
      subfamilyName: "Regular",
      fullName: ".PingFang SC Regular",
      postScriptName: ".PingFangSC-Regular",
      weightClass: 400,
      unitsPerEm: 1000,
      ascent: 1060,
      descent: -340,
    },
    {
      sfntVersion: 0x4f54544f,
      familyName: "PingFang SC",
      subfamilyName: "Black",
      fullName: "PingFang SC Black",
      postScriptName: "PingFangSC-Black",
      weightClass: 900,
      unitsPerEm: 1000,
      ascent: 1060,
      descent: -340,
    },
  ];
}

describe("server/ttf-ttc", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ghostty-ttf-ttc-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("inspects SFNT (TrueType & OTTO CFF), Mac-Roman names, WOFF2, and invalid buffers", async () => {
    const jbMono = buildSyntheticSfnt({
      familyName: "JetBrains Mono",
      subfamilyName: "Regular",
      postScriptName: "JetBrainsMono-Regular",
      unitsPerEm: 1000,
      ascent: 1020,
      descent: -300,
      lineGap: 0,
      weightClass: 400,
      xHeight: 550,
      capHeight: 730,
    });

    const sfntInfo = await inspectFontBuffer(jbMono);
    expect(sfntInfo.format).toBe("sfnt");
    expect(sfntInfo.faceCount).toBe(1);
    expect(sfntInfo.faces[0]).toMatchObject({
      faceIndex: 0,
      familyName: "JetBrains Mono",
      subfamilyName: "Regular",
      postScriptName: "JetBrainsMono-Regular",
      weightClass: 400,
      isItalic: false,
      isCff: false,
      metrics: {
        unitsPerEm: 1000,
        ascent: 1020,
        descent: -300,
        lineGap: 0,
        capHeight: 730,
        xHeight: 550,
      },
      estimatedFaceBytes: jbMono.byteLength,
    });

    const macRomanFont = buildSyntheticSfnt({
      sfntVersion: 0x4f54544f,
      familyName: "Hiragino Sans GB",
      subfamilyName: "W3",
      postScriptName: "HiraginoSansGB-W3",
      useMacRomanOnly: true,
      weightClass: 300,
    });
    const macInfo = await inspectFontBuffer(macRomanFont);
    expect(macInfo.format).toBe("sfnt");
    expect(macInfo.faces[0]?.isCff).toBe(true);
    expect(macInfo.faces[0]?.familyName).toBe("Hiragino Sans GB");
    expect(macInfo.faces[0]?.postScriptName).toBe("HiraginoSansGB-W3");

    const woff2Header = new Uint8Array(64);
    woff2Header.set([0x77, 0x4f, 0x46, 0x32], 0); // 'wOF2'
    const woff2Info = await inspectFontBuffer(woff2Header);
    expect(woff2Info).toEqual({
      format: "woff2",
      fileSizeBytes: 64,
      faceCount: 1,
      faces: [],
    });

    const badInfo = await inspectFontBuffer(new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0, 1, 2, 3, 4, 5, 6, 7]));
    expect(badInfo.format).toBe("unknown");
    expect(badInfo.faces).toEqual([]);

    const shortInfo = await inspectFontBuffer(new Uint8Array([0x00, 0x01]));
    expect(shortInfo.format).toBe("unknown");
  });

  it("inspects multi-face PingFang.ttc in <= 5 batched range reads and selects deterministic CJK Regular/Bold & Monospace faces", async () => {
    const pingFangTtc = buildSyntheticTtc(createPingFangMockSpecs(), {
      version: 2,
      sharedCmapBytes: new Uint8Array(256).fill(0x7c),
    });

    let batchCalls = 0;
    let totalBytesRead = 0;
    const info = await inspectFontBatched(async (ranges) => {
      batchCalls += 1;
      return ranges.map(([offset, length]) => {
        const slice = pingFangTtc.subarray(offset, Math.min(pingFangTtc.byteLength, offset + length));
        totalBytesRead += slice.byteLength;
        return slice;
      });
    }, pingFangTtc.byteLength);

    expect(info.format).toBe("ttc");
    expect(info.faceCount).toBe(7);
    expect(batchCalls).toBeLessThanOrEqual(5);
    expect(totalBytesRead).toBeLessThan(pingFangTtc.byteLength);

    const regular = selectBestCjkRegularFace(info.faces, "PingFang SC");
    expect(regular?.faceIndex).toBe(2);
    expect(regular?.postScriptName).toBe("PingFangSC-Regular");

    const bold = selectBestCjkBoldFace(info.faces, regular!);
    expect(bold?.faceIndex).toBe(4);
    expect(bold?.postScriptName).toBe("PingFangSC-Semibold");
    expect(bold?.weightClass).toBe(600);

    // STHeiti Medium.ttc: prefers SC over TC
    const stHeitiTtc = buildSyntheticTtc([
      { familyName: "STHeiti", subfamilyName: "Medium", postScriptName: "STHeitiTC-Medium", weightClass: 500 },
      { familyName: "STHeiti", subfamilyName: "Medium", postScriptName: "STHeitiSC-Medium", weightClass: 500 },
    ]);
    const stHeitiInfo = await inspectFontBuffer(stHeitiTtc);
    expect(selectBestCjkRegularFace(stHeitiInfo.faces)?.faceIndex).toBe(1);

    // Songti.ttc: prefers SC Regular over TC / Light / Bold
    const songtiTtc = buildSyntheticTtc([
      { familyName: "Songti TC", subfamilyName: "Regular", postScriptName: "STSongti-TC-Regular", weightClass: 400 },
      { familyName: "Songti SC", subfamilyName: "Light", postScriptName: "STSongti-SC-Light", weightClass: 300 },
      { familyName: "Songti SC", subfamilyName: "Bold", postScriptName: "STSongti-SC-Bold", weightClass: 700 },
      { familyName: "Songti SC", subfamilyName: "Regular", postScriptName: "STSongti-SC-Regular", weightClass: 400 },
    ]);
    const songtiInfo = await inspectFontBuffer(songtiTtc);
    const songtiReg = selectBestCjkRegularFace(songtiInfo.faces);
    expect(songtiReg?.faceIndex).toBe(3);
    expect(selectBestCjkBoldFace(songtiInfo.faces, songtiReg!)?.faceIndex).toBe(2);

    // Menlo.ttc: selects Regular non-italic face [0]
    const menloTtc = buildSyntheticTtc([
      { familyName: "Menlo", subfamilyName: "Regular", postScriptName: "Menlo-Regular", weightClass: 400 },
      { familyName: "Menlo", subfamilyName: "Bold", postScriptName: "Menlo-Bold", weightClass: 700 },
      { familyName: "Menlo", subfamilyName: "Italic", postScriptName: "Menlo-Italic", weightClass: 400, isItalic: true },
      { familyName: "Menlo", subfamilyName: "Bold Italic", postScriptName: "Menlo-BoldItalic", weightClass: 700, isItalic: true },
    ]);
    const menloInfo = await inspectFontBuffer(menloTtc);
    const menloRegular = selectBestMonospaceFace(menloInfo.faces, "Menlo");
    expect(menloRegular?.faceIndex).toBe(0);
    expect(menloRegular?.postScriptName).toBe("Menlo-Regular");
  });

  it("extracts standalone valid SFNT from multi-face TTC v2 with sorted tags, exact header searchRange, and valid head.checkSumAdjustment", async () => {
    const sharedCmap = new Uint8Array(67);
    for (let i = 0; i < sharedCmap.byteLength; i++) {
      sharedCmap[i] = (i * 13 + 7) & 0xff;
    }

    const ttcBytes = buildSyntheticTtc(createPingFangMockSpecs(), {
      version: 2,
      sharedCmapBytes: sharedCmap,
    });
    const ttcPath = path.join(tmpDir, "PingFang.ttc");
    await fs.writeFile(ttcPath, ttcBytes);

    const fileInfo = await inspectFontFile(ttcPath);
    expect(fileInfo.format).toBe("ttc");
    expect(fileInfo.faceCount).toBe(7);

    const extractedRegular = await extractSingleFaceFromTtc(ttcPath, 2);
    const extractedFromBuf = await extractSingleFaceFromTtcBuffer(ttcBytes, 2);
    expect(Array.from(extractedRegular)).toEqual(Array.from(extractedFromBuf));
    expect(extractedRegular.byteLength).toBe(fileInfo.faces[2]?.estimatedFaceBytes);

    // Validate OpenType SFNT header fields & table ordering
    const view = new DataView(
      extractedRegular.buffer,
      extractedRegular.byteOffset,
      extractedRegular.byteLength,
    );
    expect(view.getUint32(0, false)).toBe(0x4f54544f); // OTTO
    const numTables = view.getUint16(4, false);
    expect(numTables).toBe(8); // CFF , OS/2, cmap, head, hhea, hmtx, maxp, name
    expect(view.getUint16(6, false)).toBe(128); // searchRange = 8 * 16
    expect(view.getUint16(8, false)).toBe(3); // entrySelector = log2(8)
    expect(view.getUint16(10, false)).toBe(0); // rangeShift = 8*16 - 128

    let prevTag = -1;
    let foundSharedCmap = false;
    for (let i = 0; i < numTables; i++) {
      const recOff = 12 + i * 16;
      const tagInt = view.getUint32(recOff, false);
      const checkSum = view.getUint32(recOff + 4, false);
      const offset = view.getUint32(recOff + 8, false);
      const length = view.getUint32(recOff + 12, false);
      expect(tagInt).toBeGreaterThan(prevTag);
      prevTag = tagInt;
      expect(offset % 4).toBe(0);
      expect(offset + length).toBeLessThanOrEqual(extractedRegular.byteLength);

      const tagStr = String.fromCharCode(
        (tagInt >>> 24) & 0xff,
        (tagInt >>> 16) & 0xff,
        (tagInt >>> 8) & 0xff,
        tagInt & 0xff,
      );
      const slice = extractedRegular.subarray(offset, offset + length);
      if (tagStr === "head") {
        const zeroedHead = new Uint8Array(slice);
        new DataView(zeroedHead.buffer).setUint32(8, 0, false);
        expect(checkSum).toBe(computeSfntChecksum(zeroedHead));
      } else {
        expect(checkSum).toBe(computeSfntChecksum(slice));
      }
      if (tagStr === "cmap") {
        expect(Array.from(slice)).toEqual(Array.from(sharedCmap));
        foundSharedCmap = true;
      }
    }
    expect(foundSharedCmap).toBe(true);

    // Whole-file OpenType checksum invariant: sum === 0xB1B0AFBA
    expect(computeSfntChecksum(extractedRegular)).toBe(0xb1b0afba >>> 0);

    // Re-inspecting extracted standalone SFNT yields exact face metadata
    const reInspected = await inspectFontBuffer(extractedRegular);
    expect(reInspected.format).toBe("sfnt");
    expect(reInspected.faceCount).toBe(1);
    expect(reInspected.faces[0]).toMatchObject({
      familyName: "PingFang SC",
      postScriptName: "PingFangSC-Regular",
      weightClass: 400,
      metrics: {
        unitsPerEm: 1000,
        ascent: 1060,
        descent: -340,
        lineGap: 0,
        capHeight: 860,
        xHeight: 600,
      },
    });

    // Error handling: out-of-range face index, non-TTC buffer, maxOutputBytes overflow
    await expect(extractSingleFaceFromTtcBuffer(ttcBytes, -1)).rejects.toThrow(/invalid ttc faceindex/i);
    await expect(extractSingleFaceFromTtcBuffer(ttcBytes, 10)).rejects.toThrow(/out of range/i);
    await expect(extractSingleFaceFromTtcBuffer(extractedRegular, 0)).rejects.toThrow(
      /not a truetype collection/i,
    );
    await expect(extractSingleFaceFromTtcBuffer(ttcBytes, 2, 64)).rejects.toThrow(
      /exceeds maximum/i,
    );
  });
});

describe("FontDiscoveryService Feature A (TTC extraction, CJK labels, chunked reads, diagnostics)", () => {
  let tmpDir: string;
  let fontsDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ghostty-font-feat-a-"));
    fontsDir = path.join(tmpDir, "fonts");
    await fs.mkdir(fontsDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("normalizes CJK font labels to satisfy restty WIDE_FONT_HINTS and bold pairing", () => {
    expect(WIDE_FONT_HINTS_PATTERN.test(normalizeCjkFontLabel("Arial Unicode"))).toBe(true);
    expect(normalizeCjkFontLabel("Arial Unicode")).toBe("Arial Unicode CJK");
    expect(normalizeCjkFontLabel("STHeitiSC")).toBe("STHeitiSC CJK");
    expect(normalizeCjkFontLabel("PingFang SC")).toBe("PingFang SC");
    expect(normalizeCjkFontLabel("Hiragino Sans GB")).toBe("Hiragino Sans GB");
    expect(normalizeCjkFontLabel("PingFang SC", { bold: true })).toBe("PingFang SC Bold");
    expect(normalizeCjkFontLabel("Arial Unicode", { bold: true })).toBe("Arial Unicode CJK Bold");
    expect(normalizeCjkFontLabel("Source Han Sans Bold", { bold: true })).toBe(
      "Source Han Sans Bold",
    );
  });

  it("discovers TTC CJK Regular + Bold faces, extracts standalone SFNTs via readFontChunk, populates LRU cache & sha256, and validates schemas", async () => {
    const jbBytes = buildSyntheticSfnt({
      familyName: "JetBrains Mono",
      subfamilyName: "Regular",
      postScriptName: "JetBrainsMono-Regular",
      unitsPerEm: 1000,
      ascent: 1020,
      descent: -300,
      capHeight: 730,
      xHeight: 550,
    });
    const pingFangBytes = buildSyntheticTtc(createPingFangMockSpecs(), {
      version: 2,
      sharedCmapBytes: new Uint8Array(128).fill(0x33),
    });
    const hiraginoBytes = buildSyntheticTtc([
      {
        sfntVersion: 0x4f54544f,
        familyName: "Hiragino Sans GB",
        subfamilyName: "W3",
        postScriptName: "HiraginoSansGB-W3",
        weightClass: 300,
        unitsPerEm: 1000,
        ascent: 880,
        descent: -120,
      },
      {
        sfntVersion: 0x4f54544f,
        familyName: "Hiragino Sans GB",
        subfamilyName: "W6",
        postScriptName: "HiraginoSansGB-W6",
        weightClass: 600,
        unitsPerEm: 1000,
        ascent: 880,
        descent: -120,
      },
    ]);

    await fs.writeFile(path.join(fontsDir, "JetBrainsMono-Regular.ttf"), jbBytes);
    await fs.writeFile(path.join(fontsDir, "PingFang.ttc"), pingFangBytes);
    await fs.writeFile(path.join(fontsDir, "Hiragino Sans GB.ttc"), hiraginoBytes);

    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir: tmpDir,
      scanCacheTtlMs: 0,
    });

    try {
      const res = await service.listFontsWithDiagnostics({
        preferredFamily: "JetBrains Mono",
        preferredCjkFamily: "PingFang SC",
      });

      // Output strictly conforms to listFontsRpc Zod output schema
      const parsedRpcOut = listFontsRpc.output.parse(res);
      expect(parsedRpcOut.fonts.length).toBeGreaterThanOrEqual(3);

      const primary = res.fonts.find((f) => f.kind === "primary");
      expect(primary).toBeDefined();
      expect(primary?.metrics?.unitsPerEm).toBe(1000);
      expect(primary?.sourceFormat).toBe("sfnt");

      const cjkFonts = res.fonts.filter((f) => f.kind === "cjk");
      expect(cjkFonts.length).toBe(2);
      const [cjkRegular, cjkBold] = cjkFonts;
      expect(cjkRegular?.name).toBe("PingFang SC");
      expect(cjkRegular?.faceIndex).toBe(2);
      expect(cjkRegular?.weight).toBe(400);
      expect(cjkRegular?.sourceFormat).toBe("ttc-extracted");
      expect(cjkRegular?.fileSizeBytes).toBe(pingFangBytes.byteLength);

      expect(cjkBold?.name).toBe("PingFang SC Bold");
      expect(cjkBold?.faceIndex).toBe(4);
      expect(cjkBold?.weight).toBe(600);
      expect(cjkBold?.sourceFormat).toBe("ttc-extracted");
      expect(cjkBold?.id).not.toBe(cjkRegular?.id);

      // Chunked assembly of TTC extracted Regular face matches direct extractSingleFaceFromTtcBuffer
      const expectedRegular = await extractSingleFaceFromTtcBuffer(pingFangBytes, 2);
      const assembledChunks: Uint8Array[] = [];
      for (let off = 0; off < cjkRegular!.bytes; off += 128) {
        const chunk = await service.readFontChunk(cjkRegular!.id, cjkRegular!.revision, off, 128);
        assembledChunks.push(chunk);
      }
      const assembled = Buffer.concat(assembledChunks);
      expect(Array.from(assembled)).toEqual(Array.from(expectedRegular));

      // Past-EOF offset safely returns empty Uint8Array
      const eofChunk = await service.readFontChunk(
        cjkRegular!.id,
        cjkRegular!.revision,
        cjkRegular!.bytes + 100,
        64,
      );
      expect(eofChunk.byteLength).toBe(0);

      // Second listFontsWithDiagnostics surfaces cached sha256 on the extracted face
      const expectedSha = crypto.createHash("sha256").update(expectedRegular).digest("hex");
      const resCached = await service.listFontsWithDiagnostics({
        preferredFamily: "JetBrains Mono",
        preferredCjkFamily: "PingFang SC",
      });
      const cachedCjk = resCached.fonts.find((f) => f.id === cjkRegular!.id);
      expect(cachedCjk?.sha256).toBe(expectedSha);

      // Read Bold face via single-shot readFontById as well
      const expectedBold = await extractSingleFaceFromTtcBuffer(pingFangBytes, 4);
      const readBold = await service.readFontById(cjkBold!.id, cjkBold!.revision);
      expect(Array.from(readBold)).toEqual(Array.from(expectedBold));

      // Switching preferredCjkFamily selects Hiragino Sans GB Regular + Bold
      const hiraginoRes = await service.listFontsWithDiagnostics({
        preferredFamily: "JetBrains Mono",
        preferredCjkFamily: "Hiragino Sans GB",
      });
      const hiraginoCjk = hiraginoRes.fonts.filter((f) => f.kind === "cjk");
      expect(hiraginoCjk[0]?.name).toBe("Hiragino Sans GB");
      expect(hiraginoCjk[0]?.faceIndex).toBe(0);
      expect(hiraginoCjk[1]?.name).toBe("Hiragino Sans GB Bold");
      expect(hiraginoCjk[1]?.faceIndex).toBe(1);

      expect(
        res.diagnostics.some(
          (d) =>
            d.slot === "cjk" &&
            d.sourceFormat === "ttc-extracted" &&
            d.status === "discovered",
        ),
      ).toBe(true);
      expect(
        res.diagnostics.some(
          (d) =>
            d.slot === "cjk-bold" &&
            d.sourceFormat === "ttc-extracted" &&
            d.status === "discovered",
        ),
      ).toBe(true);
    } finally {
      await service.dispose();
    }
  });

  it("sanitizes legacy out-of-range OS/2 weightClass, enforces maxSingleShotBytes vs chunked reads, and reports oversized skipped fonts in diagnostics", async () => {
    // 1. Legacy font with quirky OS/2 usWeightClass = 5 (out of Zod 100..1000 range)
    const quirkyWeightFont = buildSyntheticSfnt({
      familyName: "QuirkyMono",
      weightClass: 5,
      payloadBytes: new Uint8Array(64).fill(0x11),
    });
    // 2. Medium font (4 KiB): exceeds maxSingleShotBytes (2 KiB) but <= maxFontBytes (8 KiB)
    const mediumFont = buildSyntheticSfnt({
      familyName: "ChunkedMono",
      weightClass: 400,
      payloadBytes: new Uint8Array(4000).fill(0x42),
    });
    // 3. Oversized font (12 KiB): exceeds maxFontBytes (8 KiB) -> skipped & reported in diagnostics
    const oversizedFont = buildSyntheticSfnt({
      familyName: "GiantCjkFont",
      weightClass: 400,
      payloadBytes: new Uint8Array(12_000).fill(0x99),
    });

    await fs.writeFile(path.join(fontsDir, "QuirkyMono-Regular.ttf"), quirkyWeightFont);
    await fs.writeFile(path.join(fontsDir, "ChunkedMono-Regular.ttf"), mediumFont);
    await fs.writeFile(path.join(fontsDir, "GiantCjkFont.ttf"), oversizedFont);

    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir: tmpDir,
      scanCacheTtlMs: 0,
      maxSingleShotBytes: 2048,
      maxFontBytes: 8192,
    });

    try {
      const quirkyRes = await service.listFontsWithDiagnostics({ preferredFamily: "QuirkyMono" });
      const quirkyPrimary = quirkyRes.fonts.find((f) => f.kind === "primary")!;
      // Legacy 1..9 OS/2 weightClass (5) normalizes cleanly to 500 and satisfies Zod 100..1000
      expect(quirkyPrimary.weight).toBe(500);
      expect(() => FontDescriptorSchema.parse(quirkyPrimary)).not.toThrow();

      // Oversized font is reported in diagnostics as skipped
      expect(
        quirkyRes.diagnostics.some(
          (d) =>
            d.slot === "skipped-oversized" &&
            d.familyName === "GiantCjkFont" &&
            d.status === "skipped",
        ),
      ).toBe(true);

      // Medium font rejects single-shot readFontById but succeeds via readFontChunk
      const chunkedRes = await service.listFontsWithDiagnostics({ preferredFamily: "ChunkedMono" });
      const chunkedPrimary = chunkedRes.fonts.find((f) => f.kind === "primary")!;
      await expect(
        service.readFontById(chunkedPrimary.id, chunkedPrimary.revision),
      ).rejects.toThrow(/readFontChunk/i);

      const parts: Uint8Array[] = [];
      for (let off = 0; off < chunkedPrimary.bytes; off += 1024) {
        parts.push(await service.readFontChunk(chunkedPrimary.id, chunkedPrimary.revision, off, 1024));
      }
      expect(Array.from(Buffer.concat(parts))).toEqual(Array.from(mediumFont));
    } finally {
      await service.dispose();
    }
  });

  it.skipIf(process.platform === "win32")(
    "supports positional readFontChunk and TTC single-face extraction over the Python dir_fd helper backend",
    async () => {
      const monoBytes = buildSyntheticSfnt({
        familyName: "PyHelperMono",
        payloadBytes: new Uint8Array(1500).fill(0x6d),
      });
      const ttcBytes = buildSyntheticTtc(createPingFangMockSpecs(), {
        version: 1,
        sharedCmapBytes: new Uint8Array(96).fill(0x55),
      });
      await fs.writeFile(path.join(fontsDir, "PyHelperMono-Regular.ttf"), monoBytes);
      await fs.writeFile(path.join(fontsDir, "PingFang.ttc"), ttcBytes);

      const service = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir: tmpDir,
        scanCacheTtlMs: 0,
        usePosixDirFdHelper: true,
        useLinuxProcDirFd: false,
      });

      try {
        const res = await service.listFontsWithDiagnostics({
          preferredFamily: "PyHelperMono",
          preferredCjkFamily: "PingFang SC",
        });

        const primary = res.fonts.find((f) => f.kind === "primary")!;
        const cjk = res.fonts.find((f) => f.kind === "cjk")!;
        expect(primary.name).toBe("PyHelperMono-Regular");
        expect(cjk.name).toBe("PingFang SC");
        expect(cjk.sourceFormat).toBe("ttc-extracted");
        expect(cjk.faceIndex).toBe(2);

        // Positional chunk reads via Python helper for non-TTC SFNT + statFontTransfer (R4-M13)
        const expectedMonoSha = crypto.createHash("sha256").update(monoBytes).digest("hex");
        const pyRawStat = await service.statFontTransfer(primary.id, primary.revision);
        expect(pyRawStat).toEqual({
          id: primary.id,
          revision: primary.revision,
          sizeBytes: monoBytes.byteLength,
          sha256: expectedMonoSha,
          sourceFormat: "sfnt",
        });
        const p1 = await service.readFontChunk(primary.id, primary.revision, 0, 512);
        const p2 = await service.readFontChunk(primary.id, primary.revision, 512, 4096);
        expect(Array.from(Buffer.concat([p1, p2]))).toEqual(Array.from(monoBytes));

        // TTC single-face extraction via Python helper batched range reads + statFontTransfer
        const expectedTtcFace = await extractSingleFaceFromTtcBuffer(ttcBytes, 2);
        const expectedTtcSha = crypto.createHash("sha256").update(expectedTtcFace).digest("hex");
        const pyTtcStat = await service.statFontTransfer(cjk.id, cjk.revision);
        expect(pyTtcStat).toEqual({
          id: cjk.id,
          revision: cjk.revision,
          sizeBytes: expectedTtcFace.byteLength,
          sha256: expectedTtcSha,
          sourceFormat: "ttc-extracted",
        });
        const c1 = await service.readFontChunk(cjk.id, cjk.revision, 0, 256);
        const c2 = await service.readFontChunk(cjk.id, cjk.revision, 256, 8192);
        expect(Array.from(Buffer.concat([c1, c2]))).toEqual(Array.from(expectedTtcFace));
      } finally {
        await service.dispose();
      }
    },
    15_000,
  );

  it("enforces 256 MiB limits, includes Terminal.app SF-Mono root on darwin, prefers SF-Mono-Regular over Menlo, and skips Apple Color Emoji.ttc in favor of bundled Noto Color Emoji", async () => {
    expect(MAX_FONT_FILE_BYTES).toBe(256 * 1024 * 1024);
    expect(MAX_SINGLE_SHOT_FONT_BYTES).toBe(24 * 1024 * 1024);
    expect(MAX_INFLIGHT_FONT_BYTES).toBe(320 * 1024 * 1024);
    expect(MAX_EXTRACTED_CACHE_BYTES).toBe(96 * 1024 * 1024);
    expect(getDefaultFontDirectories("darwin", "/Users/dev")).toContain(
      "/System/Applications/Utilities/Terminal.app/Contents/Resources/Fonts",
    );

    const sfMonoReg = buildSyntheticSfnt({
      sfntVersion: 0x4f54544f,
      familyName: "SF Mono",
      subfamilyName: "Regular",
      postScriptName: "SFMono-Regular",
      weightClass: 400,
      unitsPerEm: 2048,
      ascent: 1950,
      descent: -494,
    });
    const sfMonoBold = buildSyntheticSfnt({
      sfntVersion: 0x4f54544f,
      familyName: "SF Mono",
      subfamilyName: "Bold",
      postScriptName: "SFMono-Bold",
      weightClass: 700,
    });
    const menloTtc = buildSyntheticTtc([
      { familyName: "Menlo", subfamilyName: "Regular", postScriptName: "Menlo-Regular", weightClass: 400 },
    ]);
    const appleEmojiTtc = buildSyntheticTtc([
      { familyName: "Apple Color Emoji", subfamilyName: "Regular", postScriptName: "AppleColorEmoji", weightClass: 400 },
    ]);
    const bundledEmojiMock = buildSyntheticSfnt({
      familyName: "Noto Color Emoji",
      subfamilyName: "Regular",
      postScriptName: "NotoColorEmoji",
      weightClass: 400,
    });

    await fs.writeFile(path.join(fontsDir, "SF-Mono-Regular.otf"), sfMonoReg);
    await fs.writeFile(path.join(fontsDir, "SF-Mono-Bold.otf"), sfMonoBold);
    await fs.writeFile(path.join(fontsDir, "Menlo.ttc"), menloTtc);
    await fs.writeFile(path.join(fontsDir, "Apple Color Emoji.ttc"), appleEmojiTtc);

    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir: tmpDir,
      scanCacheTtlMs: 0,
      bundledEmoji: {
        available: true,
        id: BUNDLED_EMOJI_FONT_ID,
        name: BUNDLED_EMOJI_FONT_NAME,
        bytes: bundledEmojiMock.byteLength,
        revision: "0123456789abcdef",
        load: () => bundledEmojiMock.slice(),
      },
    });

    try {
      const res = await service.listFontsWithDiagnostics({
        preferredFamily: "JetBrains Mono", // absent -> built-in ranking picks SF-Mono-Regular first!
      });
      const primary = res.fonts.find((f) => f.kind === "primary");
      expect(primary?.name).toBe("SF-Mono-Regular");
      expect(primary?.weight).toBe(400);

      // Apple Color Emoji.ttc MUST NOT displace bundled Noto Color Emoji!
      const emoji = res.fonts.find((f) => f.kind === "emoji");
      expect(emoji?.id).toBe(BUNDLED_EMOJI_FONT_ID);
      expect(emoji?.name).toBe(BUNDLED_EMOJI_FONT_NAME);
      expect(res.fonts.some((f) => f.name.toLowerCase().includes("apple color emoji"))).toBe(false);
    } finally {
      await service.dispose();
    }
  });

  it("rejects duplicate tags, overlapping ranges, and out-of-bounds table directories, and bounds priority-first name table scanning (R4-M15)", async () => {
    const validSfnt = buildSyntheticSfnt({
      familyName: "CleanMono",
      subfamilyName: "Regular",
      postScriptName: "CleanMono-Regular",
    });

    // 1. Duplicate table tag in SFNT directory -> rejected
    const dupTagSfnt = validSfnt.slice();
    const dupView = new DataView(dupTagSfnt.buffer, dupTagSfnt.byteOffset, dupTagSfnt.byteLength);
    // Copy record 0's tag into record 1
    dupView.setUint32(12 + 16, dupView.getUint32(12, false), false);
    const dupInfo = await inspectFontBuffer(dupTagSfnt);
    expect(dupInfo.faces).toEqual([]);

    // 2. Overlapping table byte ranges in SFNT directory -> rejected
    const overlapSfnt = validSfnt.slice();
    const overlapView = new DataView(
      overlapSfnt.buffer,
      overlapSfnt.byteOffset,
      overlapSfnt.byteLength,
    );
    const rec0Off = overlapView.getUint32(12 + 8, false);
    // Point record 1 inside record 0's byte range
    overlapView.setUint32(12 + 16 + 8, rec0Off + 4, false);
    const overlapInfo = await inspectFontBuffer(overlapSfnt);
    expect(overlapInfo.faces).toEqual([]);

    // 3. Out-of-bounds offset (< 12) -> rejected
    const lowOffSfnt = validSfnt.slice();
    new DataView(lowOffSfnt.buffer).setUint32(12 + 8, 4, false);
    const lowOffInfo = await inspectFontBuffer(lowOffSfnt);
    expect(lowOffInfo.faces).toEqual([]);

    // 4. Overlapping tables inside a TTC face -> extraction MUST reject before returning bytes
    const corruptTtc = buildSyntheticTtc(createPingFangMockSpecs());
    const ttcView = new DataView(corruptTtc.buffer, corruptTtc.byteOffset, corruptTtc.byteLength);
    const face2Offset = ttcView.getUint32(12 + 2 * 4, false);
    const face2FirstTblOff = ttcView.getUint32(face2Offset + 12 + 8, false);
    ttcView.setUint32(face2Offset + 12 + 16 + 8, face2FirstTblOff + 4, false);
    await expect(extractSingleFaceFromTtcBuffer(corruptTtc, 2)).rejects.toThrow(
      /invalid sfnt table directory/i,
    );

    // 5. Bounded name table with > MAX_NAME_RECORDS records, oversized strings (> MAX_NAME_STRING_BYTES),
    //    and dominated lower-priority records after Win32 English (0x0409) record
    const winEnBytes = encodeUtf16Be("BoundedMono");
    const dominatedBytes = encodeMacRoman("DominatedLowerPriority");
    const oversizedBytes = encodeMacRoman("X".repeat(MAX_NAME_STRING_BYTES + 64));
    const tailBytes = encodeUtf16Be("PastRecordLimit");
    const totalRecords = MAX_NAME_RECORDS + 10;
    const strBase = 6 + totalRecords * 12;
    const nameBuf = new Uint8Array(
      strBase +
        winEnBytes.byteLength +
        dominatedBytes.byteLength +
        oversizedBytes.byteLength +
        tailBytes.byteLength,
    );
    const nameView = new DataView(nameBuf.buffer);
    nameView.setUint16(0, 0, false);
    nameView.setUint16(2, totalRecords, false);
    nameView.setUint16(4, strBase, false);

    const winOff = 0;
    const domOff = winEnBytes.byteLength;
    const overOff = domOff + dominatedBytes.byteLength;
    const tailOff = overOff + oversizedBytes.byteLength;
    nameBuf.set(winEnBytes, strBase + winOff);
    nameBuf.set(dominatedBytes, strBase + domOff);
    nameBuf.set(oversizedBytes, strBase + overOff);
    nameBuf.set(tailBytes, strBase + tailOff);

    const writeNameRec = (
      idx: number,
      platformId: number,
      encodingId: number,
      languageId: number,
      nameId: number,
      len: number,
      off: number,
    ): void => {
      const p = 6 + idx * 12;
      nameView.setUint16(p, platformId, false);
      nameView.setUint16(p + 2, encodingId, false);
      nameView.setUint16(p + 4, languageId, false);
      nameView.setUint16(p + 6, nameId, false);
      nameView.setUint16(p + 8, len, false);
      nameView.setUint16(p + 10, off, false);
    };

    // Record 0: high-priority Win32 en-US family name
    writeNameRec(0, 3, 1, 0x0409, 1, winEnBytes.byteLength, winOff);
    // Record 1: oversized string for nameId=16 (> MAX_NAME_STRING_BYTES) -> MUST be skipped
    writeNameRec(1, 1, 0, 0, 16, oversizedBytes.byteLength, overOff);
    // Records 2..MAX_NAME_RECORDS-1: dominated Mac-Roman records for nameId=1 -> MUST NOT overwrite
    for (let i = 2; i < MAX_NAME_RECORDS; i++) {
      writeNameRec(i, 1, 0, 0, 1, dominatedBytes.byteLength, domOff);
    }
    // Records >= MAX_NAME_RECORDS: beyond MAX_NAME_RECORDS cap for nameId=16 -> MUST NOT be scanned
    for (let i = MAX_NAME_RECORDS; i < totalRecords; i++) {
      writeNameRec(i, 3, 1, 0x0409, 16, tailBytes.byteLength, tailOff);
    }

    // Build minimal SFNT containing head + name
    const headTbl = buildHeadTable(1000);
    const hheaTbl = buildHheaTable(800, -200, 0);
    const tables: BuiltTable[] = [
      { tag: "head", tagInt: stringToTagInt("head"), data: headTbl },
      { tag: "hhea", tagInt: stringToTagInt("hhea"), data: hheaTbl },
      { tag: "name", tagInt: stringToTagInt("name"), data: nameBuf },
    ].sort((a, b) => a.tagInt - b.tagInt);
    const hdrSize = 12 + tables.length * 16;
    const totalSz = hdrSize + tables.reduce((s, t) => s + align4(t.data.byteLength), 0);
    const customSfnt = new Uint8Array(totalSz);
    const cv = new DataView(customSfnt.buffer);
    cv.setUint32(0, 0x00010000, false);
    cv.setUint16(4, tables.length, false);
    cv.setUint16(6, 32, false);
    cv.setUint16(8, 1, false);
    cv.setUint16(10, 16, false);
    let curOff = hdrSize;
    for (let i = 0; i < tables.length; i++) {
      customSfnt.set(tables[i].data, curOff);
      const rOff = 12 + i * 16;
      cv.setUint32(rOff, tables[i].tagInt, false);
      cv.setUint32(rOff + 4, computeSfntChecksum(tables[i].data), false);
      cv.setUint32(rOff + 8, curOff, false);
      cv.setUint32(rOff + 12, tables[i].data.byteLength, false);
      curOff += align4(tables[i].data.byteLength);
    }

    const boundedInfo = await inspectFontBuffer(customSfnt);
    expect(boundedInfo.faces).toHaveLength(1);
    expect(boundedInfo.faces[0]?.familyName).toBe("BoundedMono");
  });

  it("streams >maxExtractedCacheBytes TTC faces ONCE into a private temp artifact, serves all chunks from disk, supports statFontTransfer, enforces disk LRU, and cleans up on invalidateCache & dispose (R4-H5 & R4-M13)", async () => {
    expect(MAX_EXTRACTED_ARTIFACT_DISK_BYTES).toBe(320 * 1024 * 1024);

    const pingFangBytes = buildSyntheticTtc(createPingFangMockSpecs(), {
      version: 2,
      sharedCmapBytes: new Uint8Array(256).fill(0x4a),
    });
    const jbBytes = buildSyntheticSfnt({
      familyName: "JetBrains Mono",
      subfamilyName: "Regular",
      postScriptName: "JetBrainsMono-Regular",
      payloadBytes: new Uint8Array(2048).fill(0x5c),
    });

    // 1. Direct extractSingleFaceFromTtcToFileHandle parity with in-memory extractor
    const expectedFace2 = await extractSingleFaceFromTtcBuffer(pingFangBytes, 2);
    const expectedFace2Sha = crypto.createHash("sha256").update(expectedFace2).digest("hex");
    const streamedFile = path.join(tmpDir, "direct-streamed.sfnt");
    const outFh = await fs.open(
      streamedFile,
      fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    try {
      const streamedMeta = await extractSingleFaceFromTtcToFileHandle(
        async (ranges) =>
          ranges.map(([off, len]) => pingFangBytes.subarray(off, Math.min(pingFangBytes.byteLength, off + len))),
        pingFangBytes.byteLength,
        2,
        outFh,
      );
      expect(streamedMeta).toEqual({
        sizeBytes: expectedFace2.byteLength,
        sha256: expectedFace2Sha,
      });
    } finally {
      await outFh.close();
    }
    const streamedDiskBytes = await fs.readFile(streamedFile);
    expect(Array.from(streamedDiskBytes)).toEqual(Array.from(expectedFace2));
    expect(computeSfntChecksum(streamedDiskBytes)).toBe(0xb1b0afba >>> 0);

    // 2. End-to-end FontDiscoveryService: force disk artifact path via low maxExtractedCacheBytes
    await fs.writeFile(path.join(fontsDir, "JetBrainsMono-Regular.ttf"), jbBytes);
    await fs.writeFile(path.join(fontsDir, "PingFang.ttc"), pingFangBytes);

    const observedInFlightBudgets: number[] = [];
    const expectedFace4 = await extractSingleFaceFromTtcBuffer(pingFangBytes, 4);
    const expectedFace4Sha = crypto.createHash("sha256").update(expectedFace4).digest("hex");
    const expectedJbSha = crypto.createHash("sha256").update(jbBytes).digest("hex");
    const bundledEmojiMock = buildSyntheticSfnt({
      familyName: "Noto Color Emoji",
      subfamilyName: "Regular",
      postScriptName: "NotoColorEmoji",
      weightClass: 400,
    });

    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir: tmpDir,
      scanCacheTtlMs: 0,
      maxSingleShotBytes: 1024, // force raw primary font > single-shot while bundledEmojiMock stays < 1024
      maxExtractedCacheBytes: 128, // force TTC faces (~1 KiB) into disk artifact path!
      maxExtractedArtifactDiskBytes: Math.max(expectedFace2.byteLength, expectedFace4.byteLength) + 64,
      artifactBaseTmpDir: tmpDir,
      bundledEmoji: {
        available: true,
        id: BUNDLED_EMOJI_FONT_ID,
        name: BUNDLED_EMOJI_FONT_NAME,
        bytes: bundledEmojiMock.byteLength,
        revision: "0123456789abcdef",
        load: () => bundledEmojiMock.slice(),
      },
      onBeforeFileRead: () => {
        observedInFlightBudgets.push(service.activeInFlightReadBytes);
      },
    });

    try {
      const listed = await service.listFontsWithDiagnostics({
        preferredFamily: "JetBrains Mono",
        preferredCjkFamily: "PingFang SC",
      });
      const primary = listed.fonts.find((f) => f.kind === "primary")!;
      const cjkFonts = listed.fonts.filter((f) => f.kind === "cjk");
      const cjkReg = cjkFonts[0]!;
      const cjkBold = cjkFonts[1]!;
      const bundledEmoji = listed.fonts.find((f) => f.kind === "emoji")!;

      // R4-L4: Host fonts emit "discovered", bundled fonts emit "bundled"
      expect(
        listed.diagnostics.some((d) => d.slot === "primary" && d.status === "discovered"),
      ).toBe(true);
      expect(
        listed.diagnostics.some((d) => d.slot === "emoji" && d.status === "bundled"),
      ).toBe(true);

      // R4-M13 & R6-M9: statFontTransfer on cold TTC face extracts ONCE into disk artifact and returns authoritative sha256 + transferToken
      const cjkRegStat = await service.statFontTransfer(cjkReg.id, cjkReg.revision);
      expect(statFontTransferRpc.output.parse(cjkRegStat)).toEqual({
        id: cjkReg.id,
        revision: cjkReg.revision,
        sizeBytes: expectedFace2.byteLength,
        sha256: expectedFace2Sha,
        sourceFormat: "ttc-extracted",
        transferToken: expect.stringMatching(/^[a-f0-9]{32}$/),
      });
      expect(service.completedTtcExtractionCount).toBe(1);
      expect(service.extractedFaceCacheBytes).toBe(0);
      expect(service.extractedArtifactCacheBytes).toBe(expectedFace2.byteLength);
      const artifactDir = service.extractedArtifactDirectory;
      expect(artifactDir).toBeTruthy();

      if (process.platform !== "win32") {
        const dirStat = await fs.stat(artifactDir!);
        expect(dirStat.mode & 0o777).toBe(0o700);
        const filesInDir = await fs.readdir(artifactDir!);
        expect(filesInDir).toHaveLength(1);
        const fileStat = await fs.stat(path.join(artifactDir!, filesInDir[0]!));
        expect(fileStat.mode & 0o777).toBe(0o600);
      }

      // Honest streaming budget (never > 4 MiB)
      expect(observedInFlightBudgets[0]).toBeLessThanOrEqual(STREAMING_TTC_COPY_CHUNK_BYTES * 2);

      // Read entire face in 20+ tiny chunks passing transferToken -> ZERO additional extractions & releases lease on EOF!
      const chunks: Uint8Array[] = [];
      for (let off = 0; off < cjkRegStat.sizeBytes; off += 64) {
        chunks.push(
          await service.readFontChunk(cjkReg.id, cjkReg.revision, off, 64, cjkRegStat.transferToken),
        );
      }
      expect(Array.from(Buffer.concat(chunks))).toEqual(Array.from(expectedFace2));
      expect(service.completedTtcExtractionCount).toBe(1);

      // Disk LRU eviction: extracting Bold face exceeds disk cap for 2 faces -> evicts Regular artifact
      const cjkBoldStat = await service.statFontTransfer(cjkBold.id, cjkBold.revision);
      expect(cjkBoldStat.sha256).toBe(expectedFace4Sha);
      expect(service.completedTtcExtractionCount).toBe(2);
      expect(service.extractedArtifactCacheBytes).toBe(expectedFace4.byteLength);

      // R4-M13: statFontTransfer on raw disk font (> maxSingleShotBytes) streams without full-file buffer
      const rawStat = await service.statFontTransfer(primary.id, primary.revision);
      expect(statFontTransferRpc.output.parse(rawStat)).toEqual({
        id: primary.id,
        revision: primary.revision,
        sizeBytes: jbBytes.byteLength,
        sha256: expectedJbSha,
        sourceFormat: "sfnt",
      });

      // R4-M13: statFontTransfer on bundled font returns exact bundled sha256 & sizeBytes
      const bundledStat = await service.statFontTransfer(bundledEmoji.id, bundledEmoji.revision);
      const bundledRaw = await service.readFontById(bundledEmoji.id, bundledEmoji.revision);
      const expectedBundledSha = crypto.createHash("sha256").update(bundledRaw).digest("hex");
      expect(bundledStat).toEqual({
        id: bundledEmoji.id,
        revision: bundledEmoji.revision,
        sizeBytes: bundledRaw.byteLength,
        sha256: expectedBundledSha,
        sourceFormat: "bundled",
      });

      // R7-M5: invalidateCache() retires artifactDir & keeps disk bytes charged until deletion confirms!
      service.invalidateCache();
      expect(service.extractedArtifactDirectory).toBeNull();
      expect(service.extractedArtifactCacheBytes).toBe(expectedFace4.byteLength);
      await service.waitForRetiredArtifactCleanups();
      expect(service.extractedArtifactCacheBytes).toBe(0);
      expect(service.retiredArtifactDirCount).toBe(0);
    } finally {
      await service.dispose();
    }

    // After dispose(), no artifact temp directories remain under tmpDir
    const remainingEntries = await fs.readdir(tmpDir);
    expect(remainingEntries.some((e) => e.startsWith("paseo-ghostty-font-ttc-"))).toBe(false);
  });

  it("coalesces concurrent per-file metadata inspections, keys in-flight reads by resolved revision, and preserves newer allowlist entries on stale read failure (R4-M14 & R4-M15)", async () => {
    const fontV1 = buildSyntheticSfnt({
      familyName: "RaceMono",
      subfamilyName: "Regular",
      postScriptName: "RaceMono-Regular",
      payloadBytes: new Uint8Array(128).fill(0x11),
    });
    const fontV2 = buildSyntheticSfnt({
      familyName: "RaceMono",
      subfamilyName: "Regular",
      postScriptName: "RaceMono-Regular",
      payloadBytes: new Uint8Array(256).fill(0x22),
    });
    const fontPath = path.join(fontsDir, "RaceMono-Regular.ttf");
    await fs.writeFile(fontPath, fontV1);

    // 1. Coalesced per-file inspectValidatedFont across concurrent listFontsWithDiagnostics calls (R4-M15)
    let releaseInspect!: () => void;
    const inspectGate = new Promise<void>((resolve) => {
      releaseInspect = resolve;
    });
    let signalInspectEntered!: () => void;
    const inspectEntered = new Promise<void>((resolve) => {
      signalInspectEntered = resolve;
    });
    let inspectHookCalls = 0;
    const coalesceInspectService = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir: tmpDir,
      scanCacheTtlMs: 60_000,
      onBeforeMetadataInspect: async () => {
        inspectHookCalls++;
        if (inspectHookCalls === 1) {
          signalInspectEntered();
          await inspectGate;
        }
      },
    });
    try {
      const concurrentLists = Promise.all([
        coalesceInspectService.listFontsWithDiagnostics({ preferredFamily: "RaceMono" }),
        coalesceInspectService.listFontsWithDiagnostics({ preferredFamily: "RaceMono" }),
        coalesceInspectService.listFontsWithDiagnostics({ preferredFamily: "RaceMono" }),
        coalesceInspectService.listFontsWithDiagnostics({ preferredFamily: "RaceMono" }),
      ]);
      await inspectEntered;
      await Promise.resolve();
      releaseInspect();
      const results = await concurrentLists;
      expect(results).toHaveLength(4);
      expect(coalesceInspectService.completedMetadataInspectionCount).toBe(1);
    } finally {
      await coalesceInspectService.dispose();
    }

    // 2. Revision-safe inFlightReads + identity-checked allowlist eviction (R4-M14)
    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((resolve) => {
      releaseFirstRead = resolve;
    });
    let signalFirstReadEntered!: () => void;
    const firstReadEntered = new Promise<void>((resolve) => {
      signalFirstReadEntered = resolve;
    });
    let readHookCount = 0;
    const revService = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir: tmpDir,
      scanCacheTtlMs: 0,
      onBeforeFileRead: async () => {
        readHookCount++;
        if (readHookCount === 1) {
          signalFirstReadEntered();
          await firstReadGate;
        }
      },
    });

    try {
      const listV1 = await revService.listFonts({ preferredFamily: "RaceMono" });
      const descV1 = listV1.find((f) => f.kind === "primary")!;
      expect(descV1.bytes).toBe(fontV1.byteLength);

      // Start read of revision V1 WITHOUT passing revision (paused inside onBeforeFileRead)
      const staleReadPromise = revService.readFontById(descV1.id).then(
        () => ({ ok: true as const }),
        (err: Error) => ({ ok: false as const, message: err.message }),
      );
      await firstReadEntered;

      // Atomically replace font on disk with V2 (different size & mtime) and rediscover!
      const tmpReplace = path.join(tmpDir, "RaceMono-v2.ttf");
      await fs.writeFile(tmpReplace, fontV2);
      await fs.rename(tmpReplace, fontPath);

      const listV2 = await revService.listFonts({ preferredFamily: "RaceMono" });
      const descV2 = listV2.find((f) => f.kind === "primary")!;
      expect(descV2.id).toBe(descV1.id);
      expect(descV2.revision).not.toBe(descV1.revision);

      // Call readFontById(id) WITHOUT passing revision -> MUST use resolved revV2 key,
      // NOT coalesce onto stale in-flight revV1 promise!
      const bytesV2 = await revService.readFontById(descV2.id);
      expect(Array.from(bytesV2)).toEqual(Array.from(fontV2));

      // Now release stale V1 read -> it MUST fail because disk file changed,
      // yet MUST NOT evict V2 from allowlist!
      releaseFirstRead();
      const staleOutcome = await staleReadPromise;
      expect(staleOutcome.ok).toBe(false);
      expect(revService.hasFontId(descV2.id)).toBe(true);

      // Subsequent read for V2 STILL succeeds!
      const bytesV2Again = await revService.readFontById(descV2.id, descV2.revision);
      expect(Array.from(bytesV2Again)).toEqual(Array.from(fontV2));
    } finally {
      await revService.dispose();
    }
  });

  it("rejects tables pointing into reserved header/directory regions and requires essential tables before emitting/extracting TTC faces (R5-L1)", async () => {
    expect(REQUIRED_SFNT_TABLES).toEqual(["head", "maxp", "hhea", "hmtx"]);

    // 1. Standalone SFNT whose table offset points inside its own table directory (offset < 12 + numTables*16)
    const validSfnt = buildSyntheticSfnt({
      familyName: "DirGuardMono",
      subfamilyName: "Regular",
    });
    const dirOverlapSfnt = validSfnt.slice();
    const sfntView = new DataView(
      dirOverlapSfnt.buffer,
      dirOverlapSfnt.byteOffset,
      dirOverlapSfnt.byteLength,
    );
    // Point record 0 inside table directory at offset 20 (reservedEnd = 12 + 7*16 = 124)
    sfntView.setUint32(12 + 8, 20, false);
    const sfntDirOverlapInfo = await inspectFontBuffer(dirOverlapSfnt);
    expect(sfntDirOverlapInfo.faces).toEqual([]);

    // 2. TTC v2 whose table offset points inside TTC collection header (< 24 + numFonts*4)
    const validTtc = buildSyntheticTtc(createPingFangMockSpecs(), { version: 2 });
    const ttcHeaderPoint = validTtc.slice();
    const ttcHdrView = new DataView(
      ttcHeaderPoint.buffer,
      ttcHeaderPoint.byteOffset,
      ttcHeaderPoint.byteLength,
    );
    const face2Off = ttcHdrView.getUint32(12 + 2 * 4, false);
    ttcHdrView.setUint32(face2Off + 12 + 8, 16, false); // inside TTC offset table (< 52)
    const hdrPointInfo = await inspectFontBuffer(ttcHeaderPoint);
    expect(hdrPointInfo.faces.some((f) => f.faceIndex === 2)).toBe(false);
    await expect(extractSingleFaceFromTtcBuffer(ttcHeaderPoint, 2)).rejects.toThrow(
      /invalid sfnt table directory/i,
    );

    // 3. TTC whose table offset points inside its own face directory [faceOffset, faceDirEnd)
    const ttcFaceDirPoint = validTtc.slice();
    const ttcFaceView = new DataView(
      ttcFaceDirPoint.buffer,
      ttcFaceDirPoint.byteOffset,
      ttcFaceDirPoint.byteLength,
    );
    ttcFaceView.setUint32(face2Off + 12 + 8, face2Off + 24, false);
    const faceDirInfo = await inspectFontBuffer(ttcFaceDirPoint);
    expect(faceDirInfo.faces.some((f) => f.faceIndex === 2)).toBe(false);
    await expect(extractSingleFaceFromTtcBuffer(ttcFaceDirPoint, 2)).rejects.toThrow(
      /invalid sfnt table directory/i,
    );

    // 4. TTC face missing essential table (`maxp` or `hmtx`) is omitted from inspection and rejected on extraction
    for (const missingTag of ["maxp", "hmtx", "head", "hhea"] as const) {
      const incompleteTtc = buildSyntheticTtc([
        {
          sfntVersion: 0x4f54544f,
          familyName: "PingFang SC",
          subfamilyName: "Regular",
          postScriptName: "PingFangSC-Regular",
          weightClass: 400,
          omitTables: [missingTag],
        },
        {
          sfntVersion: 0x4f54544f,
          familyName: "PingFang SC",
          subfamilyName: "Semibold",
          postScriptName: "PingFangSC-Semibold",
          weightClass: 600,
        },
      ]);
      const info = await inspectFontBuffer(incompleteTtc);
      expect(info.format).toBe("ttc");
      expect(info.faces.map((f) => f.faceIndex)).toEqual([1]);

      await expect(extractSingleFaceFromTtcBuffer(incompleteTtc, 0)).rejects.toThrow(
        new RegExp(`missing required sfnt tables.*${missingTag}`, "i"),
      );

      const outPath = path.join(tmpDir, `missing-${missingTag}.sfnt`);
      const outFh = await fs.open(
        outPath,
        fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600,
      );
      try {
        await expect(
          extractSingleFaceFromTtcToFileHandle(
            async (ranges) =>
              ranges.map(([off, len]) =>
                incompleteTtc.subarray(off, Math.min(incompleteTtc.byteLength, off + len)),
              ),
            incompleteTtc.byteLength,
            0,
            outFh,
          ),
        ).rejects.toThrow(new RegExp(`missing required sfnt tables.*${missingTag}`, "i"));
      } finally {
        await outFh.close();
      }
    }
  });

  it("reserves staging disk bytes before .part creation and protects actively streamed artifacts with transfer leases (R5-M8)", async () => {
    expect(DEFAULT_ARTIFACT_TRANSFER_LEASE_TTL_MS).toBe(60_000);

    const pingFangBytes = buildSyntheticTtc(createPingFangMockSpecs(), {
      version: 2,
      sharedCmapBytes: new Uint8Array(256).fill(0x4a),
    });
    const expectedFace2 = await extractSingleFaceFromTtcBuffer(pingFangBytes, 2);
    const expectedFace4 = await extractSingleFaceFromTtcBuffer(pingFangBytes, 4);
    await fs.writeFile(path.join(fontsDir, "PingFang.ttc"), pingFangBytes);

    // Part A: Staging reservation prevents concurrent extractions from exceeding disk cap
    let releaseFirstExtract!: () => void;
    const firstExtractGate = new Promise<void>((resolve) => {
      releaseFirstExtract = resolve;
    });
    let signalFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      signalFirstEntered = resolve;
    });
    let firstPauseArmed = true;
    let fakeNow = 100_000;
    const diskCap = Math.max(expectedFace2.byteLength, expectedFace4.byteLength) + 64;

    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir: tmpDir,
      scanCacheTtlMs: 0,
      maxExtractedCacheBytes: 128, // force disk artifact path
      maxExtractedArtifactDiskBytes: diskCap,
      artifactTransferLeaseTtlMs: 60_000,
      artifactBaseTmpDir: tmpDir,
      now: () => fakeNow,
      onBeforeFileRead: async () => {
        if (firstPauseArmed) {
          firstPauseArmed = false;
          signalFirstEntered();
          await firstExtractGate;
        }
      },
    });

    try {
      const listed = await service.listFontsWithDiagnostics({
        preferredCjkFamily: "PingFang SC",
      });
      const cjkFonts = listed.fonts.filter((f) => f.kind === "cjk");
      const cjkReg = cjkFonts[0]!;
      const cjkBold = cjkFonts[1]!;

      // Start extracting cjkReg -> pauses in onBeforeFileRead AFTER reserving staging disk bytes!
      const regStatPromise = service.statFontTransfer(cjkReg.id, cjkReg.revision);
      await firstEntered;

      expect(service.reservedArtifactDiskBytes).toBe(expectedFace2.byteLength);
      expect(
        service.extractedArtifactCacheBytes + service.reservedArtifactDiskBytes,
      ).toBeLessThanOrEqual(diskCap);

      // Concurrent extraction of cjkBold MUST reject cleanly because disk cap is already reserved!
      await expect(service.statFontTransfer(cjkBold.id, cjkBold.revision)).rejects.toThrow(
        /disk cache is full/i,
      );
      expect(service.reservedArtifactDiskBytes).toBe(expectedFace2.byteLength);

      // Release cjkReg -> reservation transfers atomically into extractedArtifactCacheBytes,
      // and cjkReg is now pinned by an active transferToken lease!
      releaseFirstExtract();
      const regStat = await regStatPromise;
      expect(regStat.sizeBytes).toBe(expectedFace2.byteLength);
      expect(regStat.transferToken).toMatch(/^[a-f0-9]{32}$/);
      expect(service.reservedArtifactDiskBytes).toBe(0);
      expect(service.extractedArtifactCacheBytes).toBe(expectedFace2.byteLength);
      expect(service.isArtifactPinned(cjkReg.id, cjkReg.revision)).toBe(true);
      expect(service.pinnedArtifactCount).toBe(1);

      // Part B: While cjkReg is actively streaming (partial chunks read), eviction MUST refuse to delete it!
      const chunk0 = await service.readFontChunk(
        cjkReg.id,
        cjkReg.revision,
        0,
        128,
        regStat.transferToken,
      );
      expect(chunk0.byteLength).toBe(128);
      // Advance 40s and read chunk 1 -> refreshes 60s lease TTL!
      fakeNow += 40_000;
      const chunk1 = await service.readFontChunk(
        cjkReg.id,
        cjkReg.revision,
        128,
        128,
        regStat.transferToken,
      );
      expect(chunk1.byteLength).toBe(128);
      // Advance another 40s (80s total since stat, only 40s since chunk1 refresh) -> STILL pinned!
      fakeNow += 40_000;
      expect(service.isArtifactPinned(cjkReg.id, cjkReg.revision)).toBe(true);
      await expect(service.statFontTransfer(cjkBold.id, cjkBold.revision)).rejects.toThrow(
        /disk cache is full/i,
      );

      // Finish reading the rest of cjkReg through EOF -> final chunk releases transfer lease!
      const remaining = await service.readFontChunk(
        cjkReg.id,
        cjkReg.revision,
        256,
        regStat.sizeBytes - 256,
        regStat.transferToken,
      );
      expect(Array.from(Buffer.concat([chunk0, chunk1, remaining]))).toEqual(
        Array.from(expectedFace2),
      );
      expect(service.isArtifactPinned(cjkReg.id, cjkReg.revision)).toBe(false);
      expect(service.pinnedArtifactCount).toBe(0);

      // Now cjkBold succeeds and evicts unpinned cjkReg cleanly!
      const boldStat = await service.statFontTransfer(cjkBold.id, cjkBold.revision);
      expect(boldStat.sizeBytes).toBe(expectedFace4.byteLength);
      expect(boldStat.transferToken).toMatch(/^[a-f0-9]{32}$/);
      expect(boldStat.transferToken).not.toBe(regStat.transferToken);
      expect(service.isArtifactPinned(cjkBold.id, cjkBold.revision)).toBe(true);
      expect(service.extractedArtifactCacheBytes).toBe(expectedFace4.byteLength);

      // Part C: If client abandons cjkBold mid-stream, 60s lease expiry allows eviction cleanly!
      fakeNow += 60_001;
      expect(service.isArtifactPinned(cjkBold.id, cjkBold.revision)).toBe(false);
      const regAgain = await service.statFontTransfer(cjkReg.id, cjkReg.revision);
      expect(regAgain.sizeBytes).toBe(expectedFace2.byteLength);
      expect(service.extractedArtifactCacheBytes).toBe(expectedFace2.byteLength);
    } finally {
      await service.dispose();
    }
  });

  it("rejects TTC tables overlapping sibling face directories and structurally invalid head/maxp/hhea/hmtx across inspection, buffered, and streaming extraction (R6-L1)", async () => {
    const validTtc = buildSyntheticTtc(createPingFangMockSpecs(), { version: 2 });

    // Helper to assert ALL 3 paths reject a corrupted TTC face
    const assertAllPathsRejectFace = async (
      corruptTtc: Uint8Array,
      faceIndex: number,
      errorPattern: RegExp,
      label: string,
    ): Promise<void> => {
      const info = await inspectFontBuffer(corruptTtc);
      expect(info.faces.some((f) => f.faceIndex === faceIndex)).toBe(false);

      await expect(extractSingleFaceFromTtcBuffer(corruptTtc, faceIndex)).rejects.toThrow(
        errorPattern,
      );

      const outPath = path.join(tmpDir, `r6-l1-${label}.sfnt`);
      const outFh = await fs.open(
        outPath,
        fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600,
      );
      try {
        await expect(
          extractSingleFaceFromTtcToFileHandle(
            async (ranges) =>
              ranges.map(([off, len]) =>
                corruptTtc.subarray(off, Math.min(corruptTtc.byteLength, off + len)),
              ),
            corruptTtc.byteLength,
            faceIndex,
            outFh,
          ),
        ).rejects.toThrow(errorPattern);
      } finally {
        await outFh.close();
      }
    };

    // 1. Face 2 table points directly into SIBLING face 0's table directory!
    const siblingOverlapTtc = validTtc.slice();
    const sibView = new DataView(
      siblingOverlapTtc.buffer,
      siblingOverlapTtc.byteOffset,
      siblingOverlapTtc.byteLength,
    );
    const face0Off = sibView.getUint32(12, false);
    const face2Off = sibView.getUint32(12 + 2 * 4, false);
    sibView.setUint32(face2Off + 12 + 8, face0Off + 20, false);
    await assertAllPathsRejectFace(
      siblingOverlapTtc,
      2,
      /invalid sfnt table directory/i,
      "sibling-dir-overlap",
    );

    // Helper to locate a specific tag record inside face 2's directory in validTtc
    const findFaceTableRecord = (
      ttc: Uint8Array,
      faceIdx: number,
      targetTag: string,
    ): { recordOff: number; tableOff: number; tableLen: number } => {
      const v = new DataView(ttc.buffer, ttc.byteOffset, ttc.byteLength);
      const fOff = v.getUint32(12 + faceIdx * 4, false);
      const numTables = v.getUint16(fOff + 4, false);
      for (let i = 0; i < numTables; i++) {
        const recOff = fOff + 12 + i * 16;
        const tag = String.fromCharCode(
          ttc[recOff]!,
          ttc[recOff + 1]!,
          ttc[recOff + 2]!,
          ttc[recOff + 3]!,
        );
        if (tag === targetTag) {
          return {
            recordOff: recOff,
            tableOff: v.getUint32(recOff + 8, false),
            tableLen: v.getUint32(recOff + 12, false),
          };
        }
      }
      throw new Error(`Tag ${targetTag} not found in face ${faceIdx}`);
    };

    // 2. maxp.numGlyphs === 0 -> rejected across inspection, buffered, and streaming extraction
    const zeroGlyphsTtc = validTtc.slice();
    const maxpRec = findFaceTableRecord(zeroGlyphsTtc, 2, "maxp");
    new DataView(zeroGlyphsTtc.buffer).setUint16(maxpRec.tableOff + 4, 0, false);
    await assertAllPathsRejectFace(
      zeroGlyphsTtc,
      2,
      /structure validation.*numGlyphs/i,
      "maxp-zero-glyphs",
    );

    // 3. hhea.numberOfHMetrics === 0 -> rejected across all 3 paths
    const zeroHMetricsTtc = validTtc.slice();
    const hheaRecZero = findFaceTableRecord(zeroHMetricsTtc, 2, "hhea");
    new DataView(zeroHMetricsTtc.buffer).setUint16(hheaRecZero.tableOff + 34, 0, false);
    await assertAllPathsRejectFace(
      zeroHMetricsTtc,
      2,
      /structure validation.*numberOfHMetrics/i,
      "hhea-zero-hmetrics",
    );

    // 4. hhea.numberOfHMetrics > maxp.numGlyphs -> rejected across all 3 paths
    const overflowHMetricsTtc = validTtc.slice();
    const hheaRecOver = findFaceTableRecord(overflowHMetricsTtc, 2, "hhea");
    new DataView(overflowHMetricsTtc.buffer).setUint16(hheaRecOver.tableOff + 34, 5, false);
    await assertAllPathsRejectFace(
      overflowHMetricsTtc,
      2,
      /structure validation.*numberOfHMetrics/i,
      "hhea-overflow-hmetrics",
    );

    // 5. hmtx too short for numberOfHMetrics=1, numGlyphs=10 (requires 1*4 + 9*2 = 22 bytes, has 4 bytes)
    const shortHmtxTtc = validTtc.slice();
    const maxpRecShort = findFaceTableRecord(shortHmtxTtc, 2, "maxp");
    new DataView(shortHmtxTtc.buffer).setUint16(maxpRecShort.tableOff + 4, 10, false);
    await assertAllPathsRejectFace(
      shortHmtxTtc,
      2,
      /structure validation.*hmtx/i,
      "hmtx-too-short",
    );
  });

  it("isolates concurrent per-transfer transferTokens on cold+warm artifacts and retains bytes until unlink confirms (R6-M9)", async () => {
    const pingFangBytes = buildSyntheticTtc(createPingFangMockSpecs(), {
      version: 2,
      sharedCmapBytes: new Uint8Array(256).fill(0x4b),
    });
    const expectedFace2 = await extractSingleFaceFromTtcBuffer(pingFangBytes, 2);
    const expectedFace4 = await extractSingleFaceFromTtcBuffer(pingFangBytes, 4);
    await fs.writeFile(path.join(fontsDir, "PingFang.ttc"), pingFangBytes);

    const diskCap = Math.max(expectedFace2.byteLength, expectedFace4.byteLength) + 64;
    let unlinkMode: "real" | "eacces" | "enoent" = "real";
    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir: tmpDir,
      scanCacheTtlMs: 0,
      maxExtractedCacheBytes: 128, // force disk artifact path
      maxExtractedArtifactDiskBytes: diskCap,
      artifactTransferLeaseTtlMs: 60_000,
      artifactBaseTmpDir: tmpDir,
      unlinkArtifact: async (filePath) => {
        if (unlinkMode === "eacces") {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        }
        if (unlinkMode === "enoent") {
          await fs.unlink(filePath).catch(() => {});
          throw Object.assign(new Error("not found"), { code: "ENOENT" });
        }
        await fs.unlink(filePath);
      },
    });

    try {
      const listed = await service.listFontsWithDiagnostics({
        preferredCjkFamily: "PingFang SC",
      });
      const cjkFonts = listed.fonts.filter((f) => f.kind === "cjk");
      const cjkReg = cjkFonts[0]!;
      const cjkBold = cjkFonts[1]!;

      // 1. Cold + warm statFontTransfer BOTH issue distinct CSPRNG transferTokens
      const statA = await service.statFontTransfer(cjkReg.id, cjkReg.revision);
      const statB = await service.statFontTransfer(cjkReg.id, cjkReg.revision);
      expect(statA.transferToken).toMatch(/^[a-f0-9]{32}$/);
      expect(statB.transferToken).toMatch(/^[a-f0-9]{32}$/);
      expect(statB.transferToken).not.toBe(statA.transferToken);
      expect(service.completedTtcExtractionCount).toBe(1);
      expect(service.activeTransferLeaseCount).toBe(2);
      expect(service.pinnedArtifactCount).toBe(1);

      // 2. Transfer B finishing through EOF releases ONLY tokenB — tokenA MUST stay pinned!
      const allB = await service.readFontChunk(
        cjkReg.id,
        cjkReg.revision,
        0,
        statB.sizeBytes,
        statB.transferToken,
      );
      expect(allB.byteLength).toBe(expectedFace2.byteLength);
      expect(service.activeTransferLeaseCount).toBe(1);
      expect(service.isArtifactPinned(cjkReg.id, cjkReg.revision)).toBe(true);
      await expect(service.statFontTransfer(cjkBold.id, cjkBold.revision)).rejects.toThrow(
        /disk cache is full/i,
      );

      // Untokenized EOF read ALSO MUST NOT release tokenA!
      await service.readFontChunk(cjkReg.id, cjkReg.revision, 0, statA.sizeBytes);
      expect(service.activeTransferLeaseCount).toBe(1);
      expect(service.isArtifactPinned(cjkReg.id, cjkReg.revision)).toBe(true);

      // Explicit releaseFontTransfer(tokenA) releases tokenA cleanly (idempotent on 2nd call)
      expect(service.releaseFontTransfer(statA.transferToken!)).toBe(true);
      expect(service.releaseFontTransfer(statA.transferToken!)).toBe(false);
      expect(service.activeTransferLeaseCount).toBe(0);
      expect(service.pinnedArtifactCount).toBe(0);

      // 3. Failed eviction unlink (EACCES) MUST keep artifact bytes charged & reject new extraction!
      unlinkMode = "eacces";
      await expect(service.statFontTransfer(cjkBold.id, cjkBold.revision)).rejects.toThrow(
        /disk cache is full/i,
      );
      expect(service.extractedArtifactCacheBytes).toBe(expectedFace2.byteLength);
      expect(service.orphanedArtifactCount).toBe(1);

      // Once retry unlink confirms ENOENT, bytes are freed and cjkBold commits cleanly!
      unlinkMode = "enoent";
      const boldStat = await service.statFontTransfer(cjkBold.id, cjkBold.revision);
      expect(boldStat.sizeBytes).toBe(expectedFace4.byteLength);
      expect(boldStat.transferToken).toMatch(/^[a-f0-9]{32}$/);
      expect(service.orphanedArtifactCount).toBe(0);
      expect(service.extractedArtifactCacheBytes).toBe(expectedFace4.byteLength);
    } finally {
      unlinkMode = "real";
      await service.dispose();
    }
  });

  it.skipIf(process.platform === "win32")(
    "routes POSIX font reads strictly via dir_fd PersistentPythonFontReader, awaits evicted reader exit before spawning at cap, and assembles multi-chunk frames O(N) (R6-M10 & R6-M11)",
    async () => {
      expect(DEFAULT_PERSISTENT_FONT_READER_IDLE_MS).toBe(5_000);

      // Build a ~320 KiB SFNT so framed stdout responses span multiple OS pipe chunks (O(N) assembly)
      const largePayload = new Uint8Array(320 * 1024);
      for (let i = 0; i < largePayload.byteLength; i++) {
        largePayload[i] = (i * 31 + 7) & 0xff;
      }
      const monoBytes = buildSyntheticSfnt({
        familyName: "StreamMono",
        payloadBytes: largePayload,
      });
      const ttcBytes = buildSyntheticTtc(createPingFangMockSpecs(), {
        version: 2,
        sharedCmapBytes: new Uint8Array(256).fill(0x3a),
      });
      const expectedFace2 = await extractSingleFaceFromTtcBuffer(ttcBytes, 2);
      const expectedMonoSha = crypto.createHash("sha256").update(monoBytes).digest("hex");
      const expectedFace2Sha = crypto.createHash("sha256").update(expectedFace2).digest("hex");

      await fs.writeFile(path.join(fontsDir, "StreamMono-Regular.ttf"), monoBytes);
      await fs.writeFile(path.join(fontsDir, "PingFang.ttc"), ttcBytes);

      // 1. R6-M10: posix-python-dirfd routes ALL reads (metadata + stat + chunks + TTC extraction)
      //    strictly through PersistentPythonFontReader with <= 1 reader per file & clean idle close!
      let dirFdReadSpawns = 0;
      const dirFdService = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir: tmpDir,
        scanCacheTtlMs: 0,
        usePosixDirFdHelper: true,
        useLinuxProcDirFd: false,
        maxConcurrentHelpers: 2,
        persistentReaderIdleMs: 1_000,
        maxExtractedCacheBytes: 128, // force disk artifact TTC streaming path
        artifactBaseTmpDir: tmpDir,
        onBeforeHelperSpawn: (kind) => {
          if (kind === "read") dirFdReadSpawns++;
        },
      });
      try {
        const listed = await dirFdService.listFonts({
          preferredFamily: "StreamMono",
          preferredCjkFamily: "PingFang SC",
        });
        const primary = listed.find((f) => f.kind === "primary")!;
        const cjk = listed.find((f) => f.kind === "cjk")!;

        // Raw SFNT: statFontTransfer + multi-chunk readFontChunk reuses existing persistent reader!
        const rawStat = await dirFdService.statFontTransfer(primary.id, primary.revision);
        expect(rawStat.sha256).toBe(expectedMonoSha);
        // Single large chunk spans multiple 64 KiB OS pipe reads -> verifies O(N) Buffer[] frame assembly
        const fullRaw = await dirFdService.readFontChunk(
          primary.id,
          primary.revision,
          0,
          rawStat.sizeBytes,
        );
        expect(fullRaw.byteLength).toBe(monoBytes.byteLength);
        expect(crypto.createHash("sha256").update(fullRaw).digest("hex")).toBe(expectedMonoSha);

        // TTC disk extraction + chunk reads reuses existing persistent reader for PingFang.ttc!
        const ttcStat = await dirFdService.statFontTransfer(cjk.id, cjk.revision);
        expect(ttcStat.sha256).toBe(expectedFace2Sha);
        const ttcParts: Uint8Array[] = [];
        for (let off = 0; off < ttcStat.sizeBytes; off += 256) {
          ttcParts.push(
            await dirFdService.readFontChunk(cjk.id, cjk.revision, off, 256, ttcStat.transferToken),
          );
        }
        expect(Array.from(Buffer.concat(ttcParts))).toEqual(Array.from(expectedFace2));

        // AT MOST 1 persistent reader per file across discovery metadata + stat + chunks + extraction!
        expect(dirFdReadSpawns).toBe(2);
        expect(dirFdService.activePersistentReaderCount).toBe(2);
        expect(dirFdService.activeHelperSlotCount).toBe(2);

        // Wait past persistentReaderIdleMs (1000ms) -> readers auto-close & release all helper slots!
        const idleDeadline = Date.now() + 4_000;
        while (
          (dirFdService.activePersistentReaderCount > 0 ||
            dirFdService.closingPersistentReaderCount > 0 ||
            dirFdService.activeHelperCount > 0 ||
            dirFdService.activeHelperSlotCount > 0) &&
          Date.now() < idleDeadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        expect(dirFdService.activePersistentReaderCount).toBe(0);
        expect(dirFdService.closingPersistentReaderCount).toBe(0);
        expect(dirFdService.activeHelperCount).toBe(0);
        expect(dirFdService.activeHelperSlotCount).toBe(0);
      } finally {
        await dirFdService.dispose();
      }

      // 2. R6-M11: With maxConcurrentHelpers=1, switching to a 2nd font MUST evict the idle
      //    persistent reader AND await its exit BEFORE spawning the next helper (live helpers <= 1)!
      let maxObservedLiveHelpersAtSpawn = 0;
      let maxObservedClosingAtSpawn = 0;
      const singleSlotService = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir: tmpDir,
        scanCacheTtlMs: 0,
        usePosixDirFdHelper: true,
        useLinuxProcDirFd: false,
        maxConcurrentHelpers: 1,
        persistentReaderIdleMs: 5_000,
        maxExtractedCacheBytes: 128,
        artifactBaseTmpDir: tmpDir,
        onBeforeHelperSpawn: () => {
          maxObservedLiveHelpersAtSpawn = Math.max(
            maxObservedLiveHelpersAtSpawn,
            singleSlotService.activeHelperCount,
          );
          maxObservedClosingAtSpawn = Math.max(
            maxObservedClosingAtSpawn,
            singleSlotService.closingPersistentReaderCount,
          );
        },
      });
      try {
        const listed = await singleSlotService.listFonts({
          preferredFamily: "StreamMono",
          preferredCjkFamily: "PingFang SC",
        });
        const primary = listed.find((f) => f.kind === "primary")!;
        const cjk = listed.find((f) => f.kind === "cjk")!;

        const rawStat = await singleSlotService.statFontTransfer(primary.id, primary.revision);
        expect(rawStat.sha256).toBe(expectedMonoSha);
        expect(singleSlotService.activePersistentReaderCount).toBe(1);
        expect(singleSlotService.activeHelperSlotCount).toBe(1);

        // Now stat TTC -> must evict StreamMono reader & await its exit BEFORE spawning PingFang reader!
        const ttcStat = await singleSlotService.statFontTransfer(cjk.id, cjk.revision);
        expect(ttcStat.sha256).toBe(expectedFace2Sha);
        expect(singleSlotService.activePersistentReaderCount).toBe(1);
        expect(singleSlotService.activeHelperSlotCount).toBe(1);

        // Before EVERY spawn, prior evicted helper had ALREADY exited (0 live, 0 closing)!
        expect(maxObservedLiveHelpersAtSpawn).toBe(0);
        expect(maxObservedClosingAtSpawn).toBe(0);
      } finally {
        await singleSlotService.dispose();
        expect(singleSlotService.activeHelperCount).toBe(0);
        expect(singleSlotService.activeHelperSlotCount).toBe(0);
      }
    },
    20_000,
  );

  it("retains disk artifact bytes across invalidateCache() until unlink/rm confirms (R7-M5)", async () => {
    const pingFangBytes = buildSyntheticTtc(createPingFangMockSpecs(), {
      version: 2,
      sharedCmapBytes: new Uint8Array(256).fill(0x52),
    });
    const expectedFace2 = await extractSingleFaceFromTtcBuffer(pingFangBytes, 2);
    const expectedFace4 = await extractSingleFaceFromTtcBuffer(pingFangBytes, 4);
    await fs.writeFile(path.join(fontsDir, "PingFang.ttc"), pingFangBytes);

    const diskCap = Math.max(expectedFace2.byteLength, expectedFace4.byteLength) + 64;
    let rmDirMode: "real" | "eacces" | "enoent" = "real";
    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir: tmpDir,
      scanCacheTtlMs: 0,
      maxExtractedCacheBytes: 128,
      maxExtractedArtifactDiskBytes: diskCap,
      artifactBaseTmpDir: tmpDir,
      removeArtifactDir: async (dirPath) => {
        if (rmDirMode === "eacces") {
          throw Object.assign(new Error("permission denied removing dir"), { code: "EACCES" });
        }
        if (rmDirMode === "enoent") {
          await fs.rm(dirPath, { recursive: true, force: true }).catch(() => {});
          throw Object.assign(new Error("dir gone"), { code: "ENOENT" });
        }
        await fs.rm(dirPath, { recursive: true, force: true });
      },
    });

    try {
      const listed = await service.listFonts({ preferredCjkFamily: "PingFang SC" });
      const cjkFonts = listed.filter((f) => f.kind === "cjk");
      const cjkReg = cjkFonts[0]!;
      const cjkBold = cjkFonts[1]!;

      const regStat = await service.statFontTransfer(cjkReg.id, cjkReg.revision);
      expect(service.extractedArtifactCacheBytes).toBe(expectedFace2.byteLength);
      service.releaseFontTransfer(regStat.transferToken!);

      // Fail retired directory removal with EACCES -> invalidateCache() MUST keep bytes charged!
      rmDirMode = "eacces";
      service.invalidateCache();
      await service.waitForRetiredArtifactCleanups();
      expect(service.extractedArtifactDirectory).toBeNull();
      expect(service.retiredArtifactDirCount).toBe(1);
      expect(service.extractedArtifactCacheBytes).toBe(expectedFace2.byteLength);

      // Re-discover and try extracting cjkBold -> MUST reject while retired dir bytes are still charged!
      await service.listFonts({ preferredCjkFamily: "PingFang SC" });
      await expect(service.statFontTransfer(cjkBold.id, cjkBold.revision)).rejects.toThrow(
        /disk cache is full/i,
      );
      expect(service.extractedArtifactCacheBytes).toBe(expectedFace2.byteLength);

      // Once directory removal confirms ENOENT, bytes are freed and new extraction succeeds!
      rmDirMode = "enoent";
      const boldStat = await service.statFontTransfer(cjkBold.id, cjkBold.revision);
      expect(boldStat.sizeBytes).toBe(expectedFace4.byteLength);
      expect(service.retiredArtifactDirCount).toBe(0);
      expect(service.extractedArtifactCacheBytes).toBe(expectedFace4.byteLength);
    } finally {
      rmDirMode = "real";
      await service.dispose();
    }
  });

  it("enforces MAX_ACTIVE_TRANSFER_LEASES cap and separates extractionPins from post-extraction transferToken TTL (R7-M6)", async () => {
    expect(MAX_ACTIVE_TRANSFER_LEASES).toBe(64);
    const pingFangBytes = buildSyntheticTtc(createPingFangMockSpecs(), {
      version: 2,
      sharedCmapBytes: new Uint8Array(256).fill(0x53),
    });
    const expectedFace2 = await extractSingleFaceFromTtcBuffer(pingFangBytes, 2);
    await fs.writeFile(path.join(fontsDir, "PingFang.ttc"), pingFangBytes);

    let fakeNow = 500_000;
    let releaseExtract!: () => void;
    const extractGate = new Promise<void>((resolve) => {
      releaseExtract = resolve;
    });
    let signalExtractEntered!: () => void;
    const extractEntered = new Promise<void>((resolve) => {
      signalExtractEntered = resolve;
    });
    let pauseFirstExtract = true;

    const service = new FontDiscoveryService({
      fontDirs: [fontsDir],
      homeDir: tmpDir,
      scanCacheTtlMs: 0,
      maxExtractedCacheBytes: 128,
      maxExtractedArtifactDiskBytes: expectedFace2.byteLength * 2 + 128,
      artifactTransferLeaseTtlMs: 60_000,
      maxActiveTransferLeases: 2,
      artifactBaseTmpDir: tmpDir,
      now: () => fakeNow,
      onBeforeFileRead: async () => {
        if (pauseFirstExtract) {
          pauseFirstExtract = false;
          signalExtractEntered();
          await extractGate;
        }
      },
    });

    try {
      const listed = await service.listFonts({ preferredCjkFamily: "PingFang SC" });
      const cjkReg = listed.find((f) => f.kind === "cjk")!;

      // 1. Start slow extraction -> extractionPin holds pin, activeTransferLeaseCount is STILL 0!
      const stat1Promise = service.statFontTransfer(cjkReg.id, cjkReg.revision);
      await extractEntered;
      expect(service.isArtifactPinned(cjkReg.id, cjkReg.revision)).toBe(true);
      expect(service.pinnedArtifactCount).toBe(1);
      expect(service.activeTransferLeaseCount).toBe(0);

      // Advance clock 50s DURING extraction -> transferToken TTL MUST start AFTER extraction completes!
      fakeNow += 50_000;
      releaseExtract();
      const stat1 = await stat1Promise;
      expect(stat1.transferToken).toMatch(/^[a-f0-9]{32}$/);
      expect(service.activeTransferLeaseCount).toBe(1);

      // Advance 50s AFTER extraction -> 100s since call start, only 50s since completion -> STILL active!
      fakeNow += 50_000;
      expect(service.activeTransferLeaseCount).toBe(1);
      expect(service.isArtifactPinned(cjkReg.id, cjkReg.revision)).toBe(true);

      // 2. Hard cap maxActiveTransferLeases=2: 2nd warm stat succeeds, 3rd rejects cleanly!
      const stat2 = await service.statFontTransfer(cjkReg.id, cjkReg.revision);
      expect(stat2.transferToken).toMatch(/^[a-f0-9]{32}$/);
      expect(stat2.transferToken).not.toBe(stat1.transferToken);
      expect(service.activeTransferLeaseCount).toBe(2);

      await expect(service.statFontTransfer(cjkReg.id, cjkReg.revision)).rejects.toThrow(
        /too many active font transfer leases/i,
      );

      // Advance 10_001ms -> stat1 expires (60_001ms after extraction), stat2 still active (10_001ms)!
      // Pruning expired stat1 immediately allows a 3rd stat to succeed!
      fakeNow += 10_001;
      const stat3 = await service.statFontTransfer(cjkReg.id, cjkReg.revision);
      expect(stat3.transferToken).toMatch(/^[a-f0-9]{32}$/);
      expect(service.activeTransferLeaseCount).toBe(2);
    } finally {
      await service.dispose();
    }
  });

  it.skipIf(process.platform === "win32")(
    "quarantines unresponsive PersistentPythonFontReader slots under one bounded supervisor, unblocks healthy slots, and reclaims on child close (R7-M7)",
    async () => {
      const monoBytes = buildSyntheticSfnt({
        familyName: "QuarantineMono",
        payloadBytes: new Uint8Array(512).fill(0x61),
      });
      await fs.writeFile(path.join(fontsDir, "QuarantineMono-Regular.ttf"), monoBytes);

      const realPython = resolveTrustedPythonBinary();
      const armFile = path.join(tmpDir, "r7-m7-hang.arm");
      const wrapperPath = path.join(tmpDir, "r7-m7-wrapper.sh");
      const escArm = armFile.replace(/'/g, "'\\''");
      const escPy = realPython.replace(/'/g, "'\\''");
      await fs.writeFile(
        wrapperPath,
        [
          "#!/bin/sh",
          `if [ -f '${escArm}' ]; then`,
          `  rm -f '${escArm}'`,
          "  trap '' TERM",
          "  sleep 30",
          "  exit 0",
          "fi",
          `exec '${escPy}' "$@"`,
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      await fs.chmod(wrapperPath, 0o755);

      const waitForCondition = async (
        predicate: () => boolean,
        timeoutMs = 5_000,
      ): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (!predicate()) {
          if (Date.now() > deadline) {
            throw new Error("Timed out waiting for R7-M7 quarantine condition");
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };

      // Part A (maxConcurrentHelpers=1): stuck reader quarantines, caller & queued waiter reject
      // cleanly without hanging, and quarantine watcher reclaims slot on confirmed child close!
      const service1 = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir: tmpDir,
        scanCacheTtlMs: 0,
        usePosixDirFdHelper: true,
        useLinuxProcDirFd: false,
        pythonBinary: wrapperPath,
        maxConcurrentHelpers: 1,
        helperTimeoutMs: 200,
        helperCleanupGraceMs: 50,
        helperCleanupTimeoutMs: 150,
        quarantinePollIntervalMs: 80,
        persistentReaderIdleMs: 50,
        terminateHelperGroupOverride: async () => {
          // Simulate uninterruptible I/O surviving inline cleanup deadline
          await new Promise((r) => setTimeout(r, 20));
          return false;
        },
      });
      try {
        const listed = await service1.listFonts({ preferredFamily: "QuarantineMono" });
        const primary = listed.find((f) => f.kind === "primary")!;
        // Wait for metadata reader idle close so slot is free before arming hang
        await waitForCondition(
          () =>
            service1.activePersistentReaderCount === 0 &&
            service1.activeHelperSlotCount === 0,
        );

        await fs.writeFile(armFile, "1");
        const stuckStat = service1.statFontTransfer(primary.id, primary.revision).then(
          () => ({ ok: true as const, msg: "" }),
          (err: Error) => ({ ok: false as const, msg: err.message }),
        );
        await waitForCondition(() => service1.activeHelperCount === 1);

        // Queue a scan while the hung reader occupies the only slot
        const queuedScan = service1.discoverFonts().then(
          () => ({ ok: true as const, msg: "" }),
          (err: Error) => ({ ok: false as const, msg: err.message }),
        );
        await waitForCondition(() => service1.queuedHelperSlotCount === 1);

        const [statRes, scanRes] = await Promise.all([stuckStat, queuedScan]);
        expect(statRes.ok).toBe(false);
        expect(statRes.msg).toMatch(/timed out/i);
        expect(scanRes.ok).toBe(false);
        expect(scanRes.msg).toMatch(/helper slots are exhausted/i);
        expect(service1.quarantinedPersistentReaderCount).toBe(1);
        expect(service1.stuckHelperSlotCount).toBe(1);
        expect(service1.closingPersistentReaderCount).toBe(0);

        // Quarantine watcher SIGKILLs stuck pgid -> child closes -> slot reclaimed!
        await waitForCondition(
          () =>
            service1.quarantinedPersistentReaderCount === 0 &&
            service1.stuckHelperSlotCount === 0 &&
            service1.activeHelperSlotCount === 0,
        );
        const recovered = await service1.discoverFonts();
        expect(recovered.length).toBeGreaterThanOrEqual(1);
      } finally {
        await service1.dispose(1000);
      }

      // Part B (maxConcurrentHelpers=2): quarantining 1 stuck reader MUST NOT block the 2nd healthy slot!
      const service2 = new FontDiscoveryService({
        fontDirs: [fontsDir],
        homeDir: tmpDir,
        scanCacheTtlMs: 0,
        usePosixDirFdHelper: true,
        useLinuxProcDirFd: false,
        pythonBinary: wrapperPath,
        maxConcurrentHelpers: 2,
        helperTimeoutMs: 200,
        helperCleanupGraceMs: 50,
        helperCleanupTimeoutMs: 150,
        quarantinePollIntervalMs: 500, // keep quarantined long enough to test slot 2 while slot 1 is quarantined!
        persistentReaderIdleMs: 50,
        terminateHelperGroupOverride: async () => {
          await new Promise((r) => setTimeout(r, 20));
          return false;
        },
      });
      try {
        const listed = await service2.listFonts({ preferredFamily: "QuarantineMono" });
        const primary = listed.find((f) => f.kind === "primary")!;
        await waitForCondition(
          () =>
            service2.activePersistentReaderCount === 0 &&
            service2.activeHelperSlotCount === 0,
        );

        await fs.writeFile(armFile, "1");
        await expect(service2.statFontTransfer(primary.id, primary.revision)).rejects.toThrow(
          /timed out/i,
        );
        expect(service2.quarantinedPersistentReaderCount).toBe(1);
        expect(service2.stuckHelperSlotCount).toBe(1);
        expect(service2.activeHelperSlotCount).toBe(1);

        // While Slot 1 is quarantined, Slot 2 MUST still execute discoverFonts() immediately!
        const healthyScan = await service2.discoverFonts();
        expect(healthyScan.length).toBeGreaterThanOrEqual(1);

        // Wait for watcher to SIGKILL & reclaim Slot 1 back to 0!
        await waitForCondition(
          () =>
            service2.quarantinedPersistentReaderCount === 0 &&
            service2.stuckHelperSlotCount === 0 &&
            service2.activeHelperSlotCount === 0,
        );
      } finally {
        await service2.dispose(1000);
      }
    },
    20_000,
  );

  it("validates ALL sibling face directories up to 128 and rejects >128-face TTC collections across inspection & extraction (R7-L2)", async () => {
    expect(MAX_TTC_VALIDATION_FACES).toBe(128);

    // 1. Build a 65-face TTC (> MAX_TTC_FACES=64, <= MAX_TTC_VALIDATION_FACES=128) where
    //    face 0 has a table pointing directly into sibling face 64's table directory!
    const specs65: SyntheticFaceSpec[] = Array.from({ length: 65 }, (_, idx) => ({
      sfntVersion: 0x00010000,
      familyName: "ManyFaceMono",
      subfamilyName: idx === 0 ? "Regular" : `Style${idx}`,
      postScriptName: `ManyFaceMono-${idx}`,
      weightClass: 400,
    }));
    const valid65Ttc = buildSyntheticTtc(specs65, { version: 2 });

    // Baseline: clean 65-face TTC inspects (64 capped emitted faces, faceCount=65) and extracts face 0 cleanly
    const clean65Info = await inspectFontBuffer(valid65Ttc);
    expect(clean65Info.format).toBe("ttc");
    expect(clean65Info.faceCount).toBe(65);
    expect(clean65Info.faces.some((f) => f.faceIndex === 0)).toBe(true);
    const cleanFace0 = await extractSingleFaceFromTtcBuffer(valid65Ttc, 0);
    expect(cleanFace0.byteLength).toBeGreaterThan(64);

    // Corrupt face 0 so its first table points inside face 64's table directory!
    const overlap64Ttc = valid65Ttc.slice();
    const v65 = new DataView(overlap64Ttc.buffer, overlap64Ttc.byteOffset, overlap64Ttc.byteLength);
    const face0Off = v65.getUint32(12 + 0 * 4, false);
    const face64Off = v65.getUint32(12 + 64 * 4, false);
    v65.setUint32(face0Off + 12 + 8, face64Off + 16, false);

    // ALL THREE paths (inspection, buffered extraction, streaming extraction) MUST reject face 0!
    const corrupt65Info = await inspectFontBuffer(overlap64Ttc);
    expect(corrupt65Info.faces.some((f) => f.faceIndex === 0)).toBe(false);
    await expect(extractSingleFaceFromTtcBuffer(overlap64Ttc, 0)).rejects.toThrow(
      /invalid sfnt table directory/i,
    );
    const out65Path = path.join(tmpDir, "r7-l2-overlap64.sfnt");
    const out65Fh = await fs.open(
      out65Path,
      fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    try {
      await expect(
        extractSingleFaceFromTtcToFileHandle(
          async (ranges) =>
            ranges.map(([off, len]) =>
              overlap64Ttc.subarray(off, Math.min(overlap64Ttc.byteLength, off + len)),
            ),
          overlap64Ttc.byteLength,
          0,
          out65Fh,
        ),
      ).rejects.toThrow(/invalid sfnt table directory/i);
    } finally {
      await out65Fh.close();
    }

    // 2. Malformed TTC declaring numFonts = 129 (> MAX_TTC_VALIDATION_FACES=128) is explicitly
    //    rejected by discovery/inspection AND both extraction paths!
    const oversized129 = new Uint8Array(12 + 129 * 4 + 128);
    const v129 = new DataView(oversized129.buffer);
    oversized129.set([0x74, 0x74, 0x63, 0x66], 0); // "ttcf"
    v129.setUint16(4, 1, false);
    v129.setUint16(6, 0, false);
    v129.setUint32(8, 129, false);

    const info129 = await inspectFontBuffer(oversized129);
    expect(info129).toEqual({
      format: "unknown",
      fileSizeBytes: oversized129.byteLength,
      faceCount: 0,
      faces: [],
    });
    await expect(extractSingleFaceFromTtcBuffer(oversized129, 0)).rejects.toThrow(
      /declares too many faces/i,
    );
    const out129Path = path.join(tmpDir, "r7-l2-129faces.sfnt");
    const out129Fh = await fs.open(
      out129Path,
      fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    try {
      await expect(
        extractSingleFaceFromTtcToFileHandle(
          async (ranges) =>
            ranges.map(([off, len]) =>
              oversized129.subarray(off, Math.min(oversized129.byteLength, off + len)),
            ),
          oversized129.byteLength,
          0,
          out129Fh,
        ),
      ).rejects.toThrow(/declares too many faces/i);
    } finally {
      await out129Fh.close();
    }
  });

  it("discovers primary-bold, primary-italic, and primary-bold-italic with word-bounded labels and no cross-family pairing (Issue #1)", async () => {
    expect(normalizePrimaryFontLabel("HackNerdFontMono-Regular")).toBe("HackNerdFontMono-Regular");
    expect(normalizePrimaryFontLabel("HackNerdFontMono-BoldItalic", { bold: true, italic: true })).toBe("HackNerdFontMono Bold Italic");
    expect(normalizePrimaryFontLabel("SF-Mono-RegularItalic", { italic: true })).toBe("SF-Mono Italic");
    expect(normalizePrimaryFontLabel("JetBrainsMono_Bold", { bold: true })).toBe("JetBrainsMono Bold");
    expect(normalizePrimaryFontLabel("SF-Mono-Semibold", { bold: true })).toBe("SF-Mono Bold");

    const fontsDir = path.join(tmpDir, "issue1-fonts");
    await fs.mkdir(fontsDir, { recursive: true });
    const writeSfnt = (file: string, spec: SyntheticFaceSpec) =>
      fs.writeFile(path.join(fontsDir, file), buildSyntheticSfnt(spec));

    // HackNerdFontMono + non-Mono / Propo decoys
    await writeSfnt("HackNerdFontMono-Regular.ttf", { familyName: "Hack Nerd Font Mono", subfamilyName: "Regular", postScriptName: "HackNFM-Regular", weightClass: 400 });
    await writeSfnt("HackNerdFontMono-Bold.ttf", { familyName: "Hack Nerd Font Mono", subfamilyName: "Bold", postScriptName: "HackNFM-Bold", weightClass: 700 });
    await writeSfnt("HackNerdFontMono-Italic.ttf", { familyName: "Hack Nerd Font Mono", subfamilyName: "Italic", postScriptName: "HackNFM-Italic", weightClass: 400, isItalic: true });
    await writeSfnt("HackNerdFontMono-BoldItalic.ttf", { familyName: "Hack Nerd Font Mono", subfamilyName: "Bold Italic", postScriptName: "HackNFM-BoldItalic", weightClass: 700, isItalic: true });
    await writeSfnt("HackNerdFont-Bold.ttf", { familyName: "Hack Nerd Font", subfamilyName: "Bold", postScriptName: "HackNF-Bold", weightClass: 700 });
    await writeSfnt("HackNerdFontPropo-Bold.ttf", { familyName: "Hack Nerd Font Propo", subfamilyName: "Bold", postScriptName: "HackNFP-Bold", weightClass: 700 });

    // JetBrainsMono Regular + NL / NerdFont decoys (must NOT cross-pair)
    await writeSfnt("JetBrainsMono-Regular.ttf", { familyName: "JetBrains Mono", subfamilyName: "Regular", postScriptName: "JetBrainsMono-Regular", weightClass: 400 });
    await writeSfnt("JetBrainsMonoNL-Bold.ttf", { familyName: "JetBrains Mono NL", subfamilyName: "Bold", postScriptName: "JetBrainsMonoNL-Bold", weightClass: 700 });
    await writeSfnt("JetBrainsMonoNerdFont-Bold.ttf", { familyName: "JetBrainsMono Nerd Font", subfamilyName: "Bold", postScriptName: "JetBrainsMonoNF-Bold", weightClass: 700 });

    // SF-Mono with MediumItalic (alphabetically before RegularItalic!) + Heavy
    await writeSfnt("SF-Mono-Regular.otf", { sfntVersion: 0x4f54544f, familyName: "SF Mono", subfamilyName: "Regular", postScriptName: "SFMono-Regular", weightClass: 400 });
    await writeSfnt("SF-Mono-Bold.otf", { sfntVersion: 0x4f54544f, familyName: "SF Mono", subfamilyName: "Bold", postScriptName: "SFMono-Bold", weightClass: 700 });
    await writeSfnt("SF-Mono-MediumItalic.otf", { sfntVersion: 0x4f54544f, familyName: "SF Mono", subfamilyName: "Medium Italic", postScriptName: "SFMono-MediumItalic", weightClass: 500, isItalic: true });
    await writeSfnt("SF-Mono-RegularItalic.otf", { sfntVersion: 0x4f54544f, familyName: "SF Mono", subfamilyName: "Regular Italic", postScriptName: "SFMono-RegularItalic", weightClass: 400, isItalic: true });
    await writeSfnt("SF-Mono-BoldItalic.otf", { sfntVersion: 0x4f54544f, familyName: "SF Mono", subfamilyName: "Bold Italic", postScriptName: "SFMono-BoldItalic", weightClass: 700, isItalic: true });
    await writeSfnt("SF-Mono-Heavy.otf", { sfntVersion: 0x4f54544f, familyName: "SF Mono", subfamilyName: "Heavy", postScriptName: "SFMono-Heavy", weightClass: 800 });

    // Menlo.ttc multi-face primary collection
    await fs.writeFile(
      path.join(fontsDir, "Menlo.ttc"),
      buildSyntheticTtc([
        { familyName: "Menlo", subfamilyName: "Regular", postScriptName: "Menlo-Regular", weightClass: 400 },
        { familyName: "Menlo", subfamilyName: "Bold", postScriptName: "Menlo-Bold", weightClass: 700 },
        { familyName: "Menlo", subfamilyName: "Italic", postScriptName: "Menlo-Italic", weightClass: 400, isItalic: true },
        { familyName: "Menlo", subfamilyName: "Bold Italic", postScriptName: "Menlo-BoldItalic", weightClass: 700, isItalic: true },
      ]),
    );

    const svc = new FontDiscoveryService({ fontDirs: [fontsDir], homeDir: tmpDir, scanCacheTtlMs: 0 });
    try {
      const hack = await svc.listFontsWithDiagnostics({ preferredFamily: "HackNerdFontMono-Regular" });
      expect(hack.diagnostics.slice(0, 4).map((d) => [d.slot, path.basename(d.filePath)])).toEqual([
        ["primary", "HackNerdFontMono-Regular.ttf"],
        ["primary-bold", "HackNerdFontMono-Bold.ttf"],
        ["primary-italic", "HackNerdFontMono-Italic.ttf"],
        ["primary-bold-italic", "HackNerdFontMono-BoldItalic.ttf"],
      ]);
      expect(hack.fonts.slice(0, 4).map((f) => [f.kind, f.name])).toEqual([
        ["primary", "HackNerdFontMono-Regular"],
        ["primary", "HackNerdFontMono Bold"],
        ["primary", "HackNerdFontMono Italic"],
        ["primary", "HackNerdFontMono Bold Italic"],
      ]);
      expect(/\bbold\b/i.test(hack.fonts[1]!.name) && !/\b(italic|oblique)\b/i.test(hack.fonts[1]!.name)).toBe(true);
      expect(/\b(italic|oblique)\b/i.test(hack.fonts[2]!.name) && !/\bbold\b/i.test(hack.fonts[2]!.name)).toBe(true);
      expect(/\bbold\b/i.test(hack.fonts[3]!.name) && /\b(italic|oblique)\b/i.test(hack.fonts[3]!.name)).toBe(true);

      // Already-bold primary skips primary-bold while still resolving primary-bold-italic
      const hackBold = await svc.listFontsWithDiagnostics({ preferredFamily: "HackNerdFontMono-Bold" });
      const hackBoldSlots = hackBold.diagnostics.filter((d) => d.slot.startsWith("primary")).map((d) => d.slot);
      expect(hackBoldSlots).not.toContain("primary-bold");
      expect(hackBoldSlots).toContain("primary-bold-italic");

      // JetBrainsMono does not cross-pair with NL or NerdFont Bold
      const jb = await svc.listFontsWithDiagnostics({ preferredFamily: "JetBrainsMono-Regular" });
      expect(jb.diagnostics.filter((d) => d.slot.startsWith("primary")).map((d) => d.slot)).toEqual(["primary"]);

      // SF-Mono picks RegularItalic (wt=400), NOT alphabetically earlier MediumItalic (wt=500)
      const sf = await svc.listFontsWithDiagnostics({ preferredFamily: "SF-Mono-Regular" });
      expect(sf.diagnostics.slice(0, 4).map((d) => [d.slot, path.basename(d.filePath)])).toEqual([
        ["primary", "SF-Mono-Regular.otf"],
        ["primary-bold", "SF-Mono-Bold.otf"],
        ["primary-italic", "SF-Mono-RegularItalic.otf"],
        ["primary-bold-italic", "SF-Mono-BoldItalic.otf"],
      ]);

      // Menlo.ttc extracts distinct faces 0..3
      const menlo = await svc.listFontsWithDiagnostics({ preferredFamily: "Menlo" });
      expect(menlo.diagnostics.slice(0, 4).map((d) => [d.slot, d.faceIndex, d.sourceFormat, d.familyName])).toEqual([
        ["primary", 0, "ttc-extracted", "Menlo"],
        ["primary-bold", 1, "ttc-extracted", "Menlo Bold"],
        ["primary-italic", 2, "ttc-extracted", "Menlo Italic"],
        ["primary-bold-italic", 3, "ttc-extracted", "Menlo Bold Italic"],
      ]);
    } finally {
      await svc.dispose();
    }

    // selectBestMonospaceStyledFace skips private dot-prefixed and condensed TTC faces when public normal Bold exists
    const ttcInfo = await inspectFontBuffer(
      buildSyntheticTtc([
        { familyName: ".Menlo", subfamilyName: "Bold", postScriptName: ".Menlo-Bold", weightClass: 700 },
        { familyName: "Menlo", subfamilyName: "Regular", postScriptName: "Menlo-Regular", weightClass: 400 },
        { familyName: "Menlo", subfamilyName: "Condensed Bold", postScriptName: "Menlo-CondensedBold", weightClass: 700 },
        { familyName: "Menlo", subfamilyName: "Bold", postScriptName: "Menlo-Bold", weightClass: 700 },
      ]),
    );
    const regFace = selectBestMonospaceFace(ttcInfo.faces, "Menlo")!;
    expect(selectBestMonospaceStyledFace(ttcInfo.faces, regFace, "bold")?.faceIndex).toBe(3);
  });
});
