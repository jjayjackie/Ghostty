import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_PNG_DIMENSION = 16384;
const MAX_DECODED_PNG_BYTES = 64 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

const ADAM7_PASSES: readonly (readonly [number, number, number, number])[] = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

interface PluginManifest {
  id: string;
  name?: string;
  description?: string;
  translations?: Record<string, Record<string, unknown>>;
  icon?: string;
  media?: string[];
  requirements?: Record<string, unknown>;
  build?: string[][];
}

interface PackageJson {
  name: string;
  version: string;
  private: boolean;
  license: string;
  description: string;
  files: string[];
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
}

interface DecodedPngInfo {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  chunkCount: number;
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildPngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function buildIhdrData(
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  interlace = 0,
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = interlace;
  return ihdr;
}

function getPngChannels(colorType: number, bitDepth: number): number {
  switch (colorType) {
    case 0:
      if (![1, 2, 4, 8, 16].includes(bitDepth)) {
        throw new Error(`Invalid bitDepth ${bitDepth} for grayscale PNG`);
      }
      return 1;
    case 2:
      if (![8, 16].includes(bitDepth)) {
        throw new Error(`Invalid bitDepth ${bitDepth} for RGB PNG`);
      }
      return 3;
    case 3:
      if (![1, 2, 4, 8].includes(bitDepth)) {
        throw new Error(`Invalid bitDepth ${bitDepth} for indexed PNG`);
      }
      return 1;
    case 4:
      if (![8, 16].includes(bitDepth)) {
        throw new Error(`Invalid bitDepth ${bitDepth} for grayscale+alpha PNG`);
      }
      return 2;
    case 6:
      if (![8, 16].includes(bitDepth)) {
        throw new Error(`Invalid bitDepth ${bitDepth} for RGBA PNG`);
      }
      return 4;
    default:
      throw new Error(`Unsupported PNG colorType ${colorType}`);
  }
}

function expectedDecodedPngBytes(
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  interlace: number,
): number {
  const channels = getPngChannels(colorType, bitDepth);
  if (interlace === 0) {
    return height * (1 + Math.ceil((width * channels * bitDepth) / 8));
  }
  if (interlace === 1) {
    let total = 0;
    for (const [x0, y0, dx, dy] of ADAM7_PASSES) {
      const passW = width > x0 ? Math.ceil((width - x0) / dx) : 0;
      const passH = height > y0 ? Math.ceil((height - y0) / dy) : 0;
      if (passW > 0 && passH > 0) {
        total += passH * (1 + Math.ceil((passW * channels * bitDepth) / 8));
      }
    }
    return total;
  }
  throw new Error(`Unsupported PNG interlace method ${interlace}`);
}

function validateScanlineFilters(
  inflated: Buffer,
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  interlace: number,
  label: string,
): void {
  const channels = getPngChannels(colorType, bitDepth);
  if (interlace === 0) {
    const scanlineBytes = 1 + Math.ceil((width * channels * bitDepth) / 8);
    for (let y = 0; y < height; y += 1) {
      const filterType = inflated[y * scanlineBytes];
      if (filterType > 4) {
        throw new Error(
          `${label}: invalid PNG scanline filter byte ${filterType} at row ${y}`,
        );
      }
    }
    return;
  }

  let cursor = 0;
  for (let pass = 0; pass < ADAM7_PASSES.length; pass += 1) {
    const [x0, y0, dx, dy] = ADAM7_PASSES[pass];
    const passW = width > x0 ? Math.ceil((width - x0) / dx) : 0;
    const passH = height > y0 ? Math.ceil((height - y0) / dy) : 0;
    if (passW === 0 || passH === 0) {
      continue;
    }
    const scanlineBytes = 1 + Math.ceil((passW * channels * bitDepth) / 8);
    for (let y = 0; y < passH; y += 1) {
      const filterType = inflated[cursor + y * scanlineBytes];
      if (filterType > 4) {
        throw new Error(
          `${label}: invalid PNG scanline filter byte ${filterType} at Adam7 pass ${pass} row ${y}`,
        );
      }
    }
    cursor += passH * scanlineBytes;
  }
}

function validatePngBuffer(buf: Buffer, label: string): DecodedPngInfo {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error(`${label}: missing or invalid PNG signature`);
  }

  let offset = 8;
  let chunkCount = 0;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let expectedBytes = 0;
  let sawIhdr = false;
  let sawPlte = false;
  let sawIdat = false;
  let idatClosed = false;
  let sawIend = false;
  const idatChunks: Buffer[] = [];

  while (offset < buf.length) {
    if (offset + 12 > buf.length) {
      throw new Error(`${label}: truncated PNG chunk header at byte ${offset}`);
    }
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) {
      throw new Error(`${label}: invalid PNG chunk type "${type}"`);
    }
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;
    if (crcEnd > buf.length) {
      throw new Error(
        `${label}: truncated PNG chunk "${type}" (expected ${crcEnd} bytes, got ${buf.length})`,
      );
    }

    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf.subarray(offset + 4, dataEnd));
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `${label}: CRC32 mismatch in chunk "${type}" (expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)})`,
      );
    }

    const data = buf.subarray(dataStart, dataEnd);
    if (chunkCount === 0) {
      if (type !== "IHDR" || length !== 13) {
        throw new Error(`${label}: first PNG chunk must be 13-byte IHDR`);
      }
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      const compression = data[10];
      const filter = data[11];
      interlace = data[12];
      if (width === 0 || height === 0) {
        throw new Error(`${label}: invalid PNG dimensions ${width}x${height}`);
      }
      if (width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION) {
        throw new Error(
          `${label}: PNG dimensions ${width}x${height} exceed maximum ${MAX_PNG_DIMENSION}px`,
        );
      }
      if (compression !== 0 || filter !== 0) {
        throw new Error(
          `${label}: unsupported PNG compression/filter (${compression}/${filter})`,
        );
      }
      // Validate IHDR colorType, bitDepth, interlace, and hard decoded byte ceiling BEFORE decompressing IDAT.
      expectedBytes = expectedDecodedPngBytes(
        width,
        height,
        bitDepth,
        colorType,
        interlace,
      );
      if (
        !Number.isSafeInteger(expectedBytes) ||
        expectedBytes > MAX_DECODED_PNG_BYTES
      ) {
        throw new Error(
          `${label}: decoded PNG byte size ${expectedBytes} exceeds maximum ${MAX_DECODED_PNG_BYTES} bytes`,
        );
      }
      sawIhdr = true;
    } else if (type === "IHDR") {
      throw new Error(`${label}: duplicate IHDR chunk`);
    } else if (type === "PLTE") {
      if (sawPlte) {
        throw new Error(`${label}: duplicate PLTE chunk`);
      }
      if (sawIdat) {
        throw new Error(`${label}: PLTE chunk must appear before IDAT`);
      }
      if (colorType === 0 || colorType === 4) {
        throw new Error(
          `${label}: PLTE chunk is forbidden for grayscale PNG (colorType=${colorType})`,
        );
      }
      if (length === 0 || length > 768 || length % 3 !== 0) {
        throw new Error(`${label}: invalid PLTE chunk length ${length}`);
      }
      if (colorType === 3) {
        const entries = length / 3;
        const maxEntries = 1 << bitDepth;
        if (entries > maxEntries) {
          throw new Error(
            `${label}: PLTE chunk has ${entries} entries, exceeding maximum ${maxEntries} for ${bitDepth}-bit indexed PNG`,
          );
        }
      }
      sawPlte = true;
    } else if (type === "IDAT") {
      if (idatClosed) {
        throw new Error(`${label}: non-consecutive IDAT chunk`);
      }
      sawIdat = true;
      idatChunks.push(data);
    } else if (type === "IEND") {
      if (sawIdat) {
        idatClosed = true;
      }
      if (length !== 0) {
        throw new Error(`${label}: IEND chunk must have length 0`);
      }
      sawIend = true;
      offset = crcEnd;
      chunkCount += 1;
      break;
    } else if (sawIdat) {
      idatClosed = true;
    }

    offset = crcEnd;
    chunkCount += 1;
  }

  if (!sawIhdr) {
    throw new Error(`${label}: missing IHDR chunk`);
  }
  if (!sawIend) {
    throw new Error(`${label}: missing IEND chunk`);
  }
  if (offset !== buf.length) {
    throw new Error(
      `${label}: unexpected ${buf.length - offset} trailing bytes after IEND`,
    );
  }
  if (colorType === 3 && !sawPlte) {
    throw new Error(
      `${label}: indexed PNG (colorType=3) is missing required PLTE chunk`,
    );
  }
  if (idatChunks.length === 0) {
    throw new Error(`${label}: missing IDAT chunks`);
  }

  const inflated = zlib.inflateSync(Buffer.concat(idatChunks), {
    maxOutputLength: expectedBytes + 1,
  });
  if (inflated.length !== expectedBytes) {
    throw new Error(
      `${label}: decoded IDAT length ${inflated.length} does not match expected ${expectedBytes} bytes for ${width}x${height} (depth=${bitDepth}, colorType=${colorType})`,
    );
  }

  validateScanlineFilters(
    inflated,
    width,
    height,
    bitDepth,
    colorType,
    interlace,
    label,
  );

  return { width, height, bitDepth, colorType, chunkCount };
}

function readJson<T>(relativePath: string): T {
  const fullPath = path.join(ROOT, relativePath);
  return JSON.parse(fs.readFileSync(fullPath, "utf8")) as T;
}

function isSafeRelativeAssetPath(assetPath: string): boolean {
  return (
    assetPath.length > 0 &&
    assetPath === assetPath.trim() &&
    !assetPath.startsWith("/") &&
    !/[\\:?#\p{Cc}]/u.test(assetPath) &&
    !assetPath.split("/").includes("..") &&
    !assetPath.endsWith("/") &&
    assetPath.split("/").at(-1) !== "."
  );
}

function readPngInfo(relativePath: string): DecodedPngInfo {
  const fullPath = path.join(ROOT, relativePath);
  expect(fs.existsSync(fullPath), `${relativePath} exists`).toBe(true);
  const buf = fs.readFileSync(fullPath);
  return validatePngBuffer(buf, relativePath);
}

function stripMarkdownCode(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]+`/g, "");
}

describe("paseo-plugin.json and package.json", () => {
  const manifest = readJson<PluginManifest>("paseo-plugin.json");
  const pkg = readJson<PackageJson>("package.json");

  it("validates Paseo manifest schema, strict requirements, and build argv", () => {
    expect(manifest.id).toMatch(/^[a-z][a-z0-9-]*$/);
    expect(manifest.id).toBe("ghostty-terminal");
    expect(manifest.name?.trim().length).toBeGreaterThan(0);
    expect(manifest.description?.trim().length).toBeGreaterThan(0);

    expect(manifest.requirements).toBeDefined();
    expect(Object.keys(manifest.requirements ?? {})).toEqual(["paseo"]);
    expect(manifest.requirements?.paseo).toBe(">=0.18.0");

    expect(typeof manifest.icon).toBe("string");
    expect(isSafeRelativeAssetPath(manifest.icon ?? "")).toBe(true);
    expect(manifest.icon).toMatch(/\.png$/i);

    expect(Array.isArray(manifest.media)).toBe(true);
    expect(manifest.media?.length).toBeGreaterThanOrEqual(1);
    for (const entry of manifest.media ?? []) {
      const isHttps = entry.startsWith("https://");
      expect(isHttps || isSafeRelativeAssetPath(entry)).toBe(true);
      expect(entry).toMatch(/\.(?:png|jpe?g|webp|gif|mp4|webm)$/i);
    }

    expect(Array.isArray(manifest.build)).toBe(true);
    expect(manifest.build?.length).toBeGreaterThanOrEqual(1);
    for (const argv of manifest.build ?? []) {
      expect(Array.isArray(argv)).toBe(true);
      expect(argv.length).toBeGreaterThanOrEqual(1);
      for (const arg of argv) {
        expect(typeof arg).toBe("string");
        expect(arg.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("validates manifest translations use canonical BCP-47 tags without en", () => {
    expect(manifest.translations).toBeDefined();
    const entries = Object.entries(manifest.translations ?? {});
    expect(entries.length).toBeGreaterThanOrEqual(1);
    expect(manifest.translations).not.toHaveProperty("en");

    for (const [locale, fields] of entries) {
      expect(Intl.getCanonicalLocales(locale)[0]).toBe(locale);
      const keys = Object.keys(fields);
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) {
        expect(["name", "description"]).toContain(key);
        const value = fields[key];
        expect(typeof value).toBe("string");
        expect((value as string).trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("keeps package.json metadata, files, and pinned deps synchronized", () => {
    expect(pkg.description).toBe(manifest.description);
    expect(pkg.private).toBe(true);
    expect(pkg.license).toBe("MIT");
    expect(pkg.dependencies.restty).toBe("0.3.0");
    expect(pkg.devDependencies["@getpaseo/plugin"]).toBe("0.18.2");
    expect(pkg.devDependencies["@getpaseo/server"]).toBe("0.18.2");

    for (const requiredFile of [
      "paseo-plugin.json",
      "OVERVIEW.md",
      "OVERVIEW.*.md",
      "README.md",
      "LICENSE",
      "assets/",
      "index.client.tsx",
      "index.server.ts",
      "client/",
      "server/",
      "shared/",
      "scripts/patch-restty-types.mjs",
    ]) {
      expect(pkg.files).toContain(requiredFile);
    }

    expect(pkg.scripts.typecheck).toBe("tsc --noEmit");
    expect(pkg.scripts.test).toBe("vitest run");
    expect(pkg.scripts["verify:paseo"]).toBeTruthy();
    expect(pkg.scripts["verify:assets"]).toBeTruthy();
  });
});

describe("OVERVIEW.md and OVERVIEW.zh-CN.md policy compliance", () => {
  for (const filename of ["OVERVIEW.md", "OVERVIEW.zh-CN.md"]) {
    it(`${filename} obeys Paseo overview rules`, () => {
      const fullPath = path.join(ROOT, filename);
      expect(fs.existsSync(fullPath), `${filename} exists`).toBe(true);
      const content = fs.readFileSync(fullPath, "utf8");
      expect(content.trim().length).toBeGreaterThan(100);

      // No install commands
      expect(content).not.toMatch(/\bpaseo\s+plugin\s+(?:add|install)\b/i);
      expect(content).not.toMatch(/\bnpm\s+(?:install|i)\b/i);
      expect(content).not.toMatch(/\b(?:pnpm|yarn|bun)\s+(?:add|install)\b/i);

      // No em dashes
      expect(content).not.toContain("\u2014");

      // No raw HTML tags outside code spans
      const prose = stripMarkdownCode(content);
      expect(prose).not.toMatch(/<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?\/?>/i);

      // Only https:// links and no relative URLs in Markdown links/images
      for (const match of prose.matchAll(
        /!?\[[^\]]*\]\(([^)\s]+)(?:\s[^)]*)?\)/g,
      )) {
        const url = match[1];
        expect(url, `HTTPS-only URL in ${filename}: ${url}`).toMatch(
          /^https:\/\//,
        );
      }
    });
  }
});

describe("assets PNG integrity, CRC32, IDAT decode, filters, and dimensions", () => {
  const manifest = readJson<PluginManifest>("paseo-plugin.json");

  it("validates icon PNG chunks, CRC32, decoded scanlines, filter bytes, and square 1:1 dimensions", () => {
    const icon = manifest.icon;
    expect(icon).toBeDefined();
    const { width, height, chunkCount } = readPngInfo(icon as string);
    expect(chunkCount).toBeGreaterThanOrEqual(3);
    expect(width).toBe(height);
    expect(width).toBeGreaterThanOrEqual(256);
    expect(width).toBeLessThanOrEqual(1024);
  });

  it("validates media screenshots chunks, CRC32, decoded scanlines, filter bytes, and widescreen dimensions", () => {
    const localMedia = (manifest.media ?? []).filter(
      (entry) => !entry.startsWith("https://"),
    );
    expect(localMedia.length).toBeGreaterThanOrEqual(1);

    for (const mediaPath of localMedia) {
      const { width, height, chunkCount } = readPngInfo(mediaPath);
      const aspectRatio = width / height;
      expect(chunkCount).toBeGreaterThanOrEqual(3);
      expect(width).toBeGreaterThanOrEqual(1024);
      expect(aspectRatio).toBeGreaterThanOrEqual(1.4);
      expect(aspectRatio).toBeLessThanOrEqual(1.9);
    }
  });

  it("rejects truncated, CRC-corrupted, missing-PLTE indexed, and invalid-filter PNG buffers", () => {
    const iconPath = path.join(ROOT, manifest.icon as string);
    const valid = fs.readFileSync(iconPath);

    const truncated = valid.subarray(0, valid.length - 16);
    expect(() => validatePngBuffer(truncated, "truncated.png")).toThrow(
      /truncated|missing IEND/i,
    );

    const corrupted = Buffer.from(valid);
    corrupted[16] ^= 0x01;
    expect(() => validatePngBuffer(corrupted, "corrupted.png")).toThrow(
      /CRC32 mismatch/i,
    );

    // Indexed PNG (colorType=3) missing PLTE must be rejected.
    const indexedIdat = buildPngChunk(
      "IDAT",
      zlib.deflateSync(Buffer.from([0, 0])),
    );
    const indexedIhdr = buildPngChunk("IHDR", buildIhdrData(1, 1, 8, 3));
    const iend = buildPngChunk("IEND", Buffer.alloc(0));
    const indexedMissingPlte = Buffer.concat([
      PNG_SIGNATURE,
      indexedIhdr,
      indexedIdat,
      iend,
    ]);
    expect(() =>
      validatePngBuffer(indexedMissingPlte, "indexed-no-plte.png"),
    ).toThrow(/missing required PLTE/i);

    // Adding a valid 3-byte PLTE chunk before IDAT makes the exact same indexed PNG pass.
    const validPlte = buildPngChunk("PLTE", Buffer.from([0xff, 0x00, 0x00]));
    const indexedValid = Buffer.concat([
      PNG_SIGNATURE,
      indexedIhdr,
      validPlte,
      indexedIdat,
      iend,
    ]);
    expect(validatePngBuffer(indexedValid, "indexed-valid.png")).toMatchObject({
      width: 1,
      height: 1,
      bitDepth: 8,
      colorType: 3,
    });

    // RGB PNG with valid CRC and exact inflated byte count, but invalid scanline filter byte 5.
    const rgbIhdr = buildPngChunk("IHDR", buildIhdrData(1, 1, 8, 2));
    const badFilterIdat = buildPngChunk(
      "IDAT",
      zlib.deflateSync(Buffer.from([5, 0x10, 0x20, 0x30])),
    );
    const badFilterPng = Buffer.concat([
      PNG_SIGNATURE,
      rgbIhdr,
      badFilterIdat,
      iend,
    ]);
    expect(() => validatePngBuffer(badFilterPng, "bad-filter.png")).toThrow(
      /invalid PNG scanline filter byte 5/i,
    );

    // Duplicate PLTE chunk must be rejected.
    const duplicatePltePng = Buffer.concat([
      PNG_SIGNATURE,
      indexedIhdr,
      validPlte,
      validPlte,
      indexedIdat,
      iend,
    ]);
    expect(() =>
      validatePngBuffer(duplicatePltePng, "duplicate-plte.png"),
    ).toThrow(/duplicate PLTE/i);

    // PLTE is forbidden for grayscale PNGs (colorType=0).
    const grayIhdr = buildPngChunk("IHDR", buildIhdrData(1, 1, 8, 0));
    const grayPltePng = Buffer.concat([
      PNG_SIGNATURE,
      grayIhdr,
      validPlte,
      indexedIdat,
      iend,
    ]);
    expect(() => validatePngBuffer(grayPltePng, "gray-plte.png")).toThrow(
      /forbidden for grayscale/i,
    );

    // Indexed PNG PLTE with more entries than 1 << bitDepth must be rejected (2-bit max 4 entries).
    const indexed2BitIhdr = buildPngChunk("IHDR", buildIhdrData(1, 1, 2, 3));
    const oversizedPlte = buildPngChunk("PLTE", Buffer.alloc(15)); // 5 entries > 4
    const indexedOversizedPltePng = Buffer.concat([
      PNG_SIGNATURE,
      indexed2BitIhdr,
      oversizedPlte,
      indexedIdat,
      iend,
    ]);
    expect(() =>
      validatePngBuffer(indexedOversizedPltePng, "indexed-oversized-plte.png"),
    ).toThrow(/exceeding maximum 4/i);

    // Non-consecutive IDAT chunks separated by a tEXt chunk must be rejected.
    const rawRgbZlib = zlib.deflateSync(Buffer.from([0, 0x10, 0x20, 0x30]));
    const splitAt = Math.max(1, Math.floor(rawRgbZlib.length / 2));
    const nonConsecutiveIdatPng = Buffer.concat([
      PNG_SIGNATURE,
      rgbIhdr,
      buildPngChunk("IDAT", rawRgbZlib.subarray(0, splitAt)),
      buildPngChunk("tEXt", Buffer.from("Comment\0interleaved", "ascii")),
      buildPngChunk("IDAT", rawRgbZlib.subarray(splitAt)),
      iend,
    ]);
    expect(() =>
      validatePngBuffer(nonConsecutiveIdatPng, "non-consecutive-idat.png"),
    ).toThrow(/non-consecutive IDAT/i);

    // Oversized IHDR dimension bomb must be rejected BEFORE calling zlib.inflateSync.
    const bombIhdr = buildPngChunk("IHDR", buildIhdrData(10000, 10000, 8, 6));
    const tinyIdat = buildPngChunk("IDAT", zlib.deflateSync(Buffer.alloc(0)));
    const dimensionBombPng = Buffer.concat([
      PNG_SIGNATURE,
      bombIhdr,
      tinyIdat,
      iend,
    ]);
    expect(() =>
      validatePngBuffer(dimensionBombPng, "dimension-bomb.png"),
    ).toThrow(/exceeds maximum/i);
  });
});
