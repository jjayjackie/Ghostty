import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  validatePngBuffer,
  type DecodedPngInfo,
} from "../scripts/verify-assets.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildRawPngChunk(typeBytes: Buffer, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([lenBuf, typeBytes, data, crcBuf]);
}

function buildPngChunk(type: string, data: Buffer): Buffer {
  return buildRawPngChunk(Buffer.from(type, "ascii"), data);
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
  return validatePngBuffer(buf, { label: relativePath });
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

  it("rejects malformed PNGs via production validatePngBuffer (critical chunks, raw type bytes, PLTE, IDAT, filters, bombs)", () => {
    const iconPath = path.join(ROOT, manifest.icon as string);
    const valid = fs.readFileSync(iconPath);

    // Non-PNG signature must be rejected.
    expect(() =>
      validatePngBuffer(
        Buffer.from("not-a-valid-png-file-payload-1234567890"),
        { label: "bad-sig.png" },
      ),
    ).toThrow(/missing or invalid PNG signature/i);

    const truncated = valid.subarray(0, valid.length - 16);
    expect(() =>
      validatePngBuffer(truncated, { label: "truncated.png" }),
    ).toThrow(/truncated|missing IEND/i);

    const corrupted = Buffer.from(valid);
    corrupted[16] ^= 0x01;
    expect(() =>
      validatePngBuffer(corrupted, { label: "corrupted.png" }),
    ).toThrow(/CRC32 mismatch/i);

    const rgbIhdr = buildPngChunk("IHDR", buildIhdrData(1, 1, 8, 2));
    const validRgbIdat = buildPngChunk(
      "IDAT",
      zlib.deflateSync(Buffer.from([0, 0x10, 0x20, 0x30])),
    );
    const iend = buildPngChunk("IEND", Buffer.alloc(0));

    // Ancillary chunk (lowercase first byte: tEXt) with valid CRC is permitted before IDAT.
    const validWithAncillary = Buffer.concat([
      PNG_SIGNATURE,
      rgbIhdr,
      buildPngChunk("tEXt", Buffer.from("Comment\0ok", "ascii")),
      validRgbIdat,
      iend,
    ]);
    expect(
      validatePngBuffer(validWithAncillary, { label: "ancillary-ok.png" }),
    ).toMatchObject({
      format: "png",
      width: 1,
      height: 1,
      bitDepth: 8,
      colorType: 2,
      chunkCount: 4,
    });

    // Unknown critical chunk (bit 5 of byte 0 == 0, e.g. FAKE / ABCD) with valid CRC MUST be rejected.
    const unknownCriticalBeforeIdat = Buffer.concat([
      PNG_SIGNATURE,
      rgbIhdr,
      buildPngChunk("FAKE", Buffer.from([1, 2, 3, 4])),
      validRgbIdat,
      iend,
    ]);
    expect(() =>
      validatePngBuffer(unknownCriticalBeforeIdat, {
        label: "unknown-critical-fake.png",
      }),
    ).toThrow(/unknown critical PNG chunk "FAKE"/i);

    const unknownCriticalAfterIdat = Buffer.concat([
      PNG_SIGNATURE,
      rgbIhdr,
      validRgbIdat,
      buildPngChunk("ABCD", Buffer.alloc(0)),
      iend,
    ]);
    expect(() =>
      validatePngBuffer(unknownCriticalAfterIdat, {
        label: "unknown-critical-abcd.png",
      }),
    ).toThrow(/unknown critical PNG chunk "ABCD"/i);

    // Invalid raw chunk type bytes (ASCII digit 0x31 -> "A1BC") with valid CRC MUST be rejected.
    const digitTypeChunkPng = Buffer.concat([
      PNG_SIGNATURE,
      rgbIhdr,
      buildRawPngChunk(Buffer.from([0x41, 0x31, 0x42, 0x43]), Buffer.alloc(0)),
      validRgbIdat,
      iend,
    ]);
    expect(() =>
      validatePngBuffer(digitTypeChunkPng, { label: "digit-chunk-type.png" }),
    ).toThrow(/invalid PNG chunk type bytes/i);

    // Non-ASCII high-bit chunk type byte (0xC1 would become 'A' under Buffer.toString("ascii")) MUST be rejected.
    const nonAsciiTypeChunkPng = Buffer.concat([
      PNG_SIGNATURE,
      rgbIhdr,
      buildRawPngChunk(Buffer.from([0xc1, 0x42, 0x43, 0x44]), Buffer.alloc(0)),
      validRgbIdat,
      iend,
    ]);
    expect(() =>
      validatePngBuffer(nonAsciiTypeChunkPng, {
        label: "non-ascii-chunk-type.png",
      }),
    ).toThrow(/invalid PNG chunk type bytes/i);

    // Indexed PNG (colorType=3) missing PLTE must be rejected.
    const indexedIdat = buildPngChunk(
      "IDAT",
      zlib.deflateSync(Buffer.from([0, 0])),
    );
    const indexedIhdr = buildPngChunk("IHDR", buildIhdrData(1, 1, 8, 3));
    const indexedMissingPlte = Buffer.concat([
      PNG_SIGNATURE,
      indexedIhdr,
      indexedIdat,
      iend,
    ]);
    expect(() =>
      validatePngBuffer(indexedMissingPlte, { label: "indexed-no-plte.png" }),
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
    expect(
      validatePngBuffer(indexedValid, { label: "indexed-valid.png" }),
    ).toMatchObject({
      format: "png",
      width: 1,
      height: 1,
      bitDepth: 8,
      colorType: 3,
    });

    // RGB PNG with valid CRC and exact inflated byte count, but invalid scanline filter byte 5.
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
    expect(() =>
      validatePngBuffer(badFilterPng, { label: "bad-filter.png" }),
    ).toThrow(/invalid PNG scanline filter byte 5/i);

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
      validatePngBuffer(duplicatePltePng, { label: "duplicate-plte.png" }),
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
    expect(() =>
      validatePngBuffer(grayPltePng, { label: "gray-plte.png" }),
    ).toThrow(/forbidden for grayscale/i);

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
      validatePngBuffer(indexedOversizedPltePng, {
        label: "indexed-oversized-plte.png",
      }),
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
      validatePngBuffer(nonConsecutiveIdatPng, {
        label: "non-consecutive-idat.png",
      }),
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
      validatePngBuffer(dimensionBombPng, { label: "dimension-bomb.png" }),
    ).toThrow(/exceeds maximum/i);

    // Caller checkDimensions rule must enforce geometry before decompressing invalid IDAT.
    const corruptIdatAfterBadDims = Buffer.concat([
      PNG_SIGNATURE,
      rgbIhdr,
      buildPngChunk("IDAT", Buffer.from([0xff, 0xff, 0xff, 0xff])),
      iend,
    ]);
    expect(() =>
      validatePngBuffer(corruptIdatAfterBadDims, {
        label: "bad-dims-pre-inflate.png",
        checkDimensions(w, h) {
          if (w < 256 || h < 256) {
            throw new Error(`custom dimension rule failed (${w}x${h})`);
          }
        },
      }),
    ).toThrow(/custom dimension rule failed \(1x1\)/i);
  });

  it("unfilters indexed PNG scanlines (non-interlaced & Adam7) and rejects out-of-range palette indices", () => {
    const iend = buildPngChunk("IEND", Buffer.alloc(0));
    const plte1 = buildPngChunk("PLTE", Buffer.from([0xff, 0x00, 0x00])); // 1 entry: index 0 only
    const plte2 = buildPngChunk(
      "PLTE",
      Buffer.from([0xff, 0x00, 0x00, 0x00, 0xff, 0x00]),
    ); // 2 entries: indices 0..1

    // 1. Non-interlaced 8-bit indexed PNG with 1-entry PLTE and pixel index 1 -> rejected.
    const indexed8OutOfRange = Buffer.concat([
      PNG_SIGNATURE,
      buildPngChunk("IHDR", buildIhdrData(1, 1, 8, 3, 0)),
      plte1,
      buildPngChunk("IDAT", zlib.deflateSync(Buffer.from([0, 1]))),
      iend,
    ]);
    expect(() =>
      validatePngBuffer(indexed8OutOfRange, { label: "indexed-8-oob.png" }),
    ).toThrow(/out-of-range palette index 1/i);

    // 2. Sub-filtered 8-bit indexed PNG (2x1, 2-entry PLTE): raw bytes [1, 1] are < 2,
    //    but unfiltered bytes become [1, 2] -> index 2 exceeds palette size 2!
    const indexedSubOob = Buffer.concat([
      PNG_SIGNATURE,
      buildPngChunk("IHDR", buildIhdrData(2, 1, 8, 3, 0)),
      plte2,
      buildPngChunk("IDAT", zlib.deflateSync(Buffer.from([1, 1, 1]))),
      iend,
    ]);
    expect(() =>
      validatePngBuffer(indexedSubOob, { label: "indexed-sub-oob.png" }),
    ).toThrow(/out-of-range palette index 2/i);

    // 3. Up-filtered 4-bit packed indexed PNG (3x2, 2-entry PLTE):
    //    row 0 (None): [0x10, 0x1f] -> pixels 1, 0, 1 (trailing pad nibble 0xf ignored)
    //    row 1 (Up):   [0x10, 0x00] -> unfiltered byte 0 is 0x20 -> col 0 pixel index 2 >= 2!
    const indexed4BitUpOob = Buffer.concat([
      PNG_SIGNATURE,
      buildPngChunk("IHDR", buildIhdrData(3, 2, 4, 3, 0)),
      plte2,
      buildPngChunk(
        "IDAT",
        zlib.deflateSync(Buffer.from([0, 0x10, 0x1f, 2, 0x10, 0x00])),
      ),
      iend,
    ]);
    expect(() =>
      validatePngBuffer(indexed4BitUpOob, { label: "indexed-4bit-up-oob.png" }),
    ).toThrow(/row 1 col 0.*out-of-range palette index 2/i);

    // 4. Valid 4-bit packed indexed PNG with non-zero trailing pad nibble (0xf) -> accepted!
    const indexed4BitValid = Buffer.concat([
      PNG_SIGNATURE,
      buildPngChunk("IHDR", buildIhdrData(3, 1, 4, 3, 0)),
      plte2,
      buildPngChunk("IDAT", zlib.deflateSync(Buffer.from([0, 0x01, 0x1f]))),
      iend,
    ]);
    expect(
      validatePngBuffer(indexed4BitValid, { label: "indexed-4bit-valid.png" }),
    ).toMatchObject({ width: 3, height: 1, bitDepth: 4, colorType: 3 });

    // 5. Valid 1-bit packed indexed PNG (1x1, 1-entry PLTE) with MSB=0 and 7 trailing 1 pad bits (0x7f) -> accepted,
    //    while MSB=1 (0x80) -> rejected!
    const indexed1BitValid = Buffer.concat([
      PNG_SIGNATURE,
      buildPngChunk("IHDR", buildIhdrData(1, 1, 1, 3, 0)),
      plte1,
      buildPngChunk("IDAT", zlib.deflateSync(Buffer.from([0, 0x7f]))),
      iend,
    ]);
    expect(
      validatePngBuffer(indexed1BitValid, { label: "indexed-1bit-valid.png" }),
    ).toMatchObject({ width: 1, height: 1, bitDepth: 1, colorType: 3 });

    const indexed1BitOob = Buffer.concat([
      PNG_SIGNATURE,
      buildPngChunk("IHDR", buildIhdrData(1, 1, 1, 3, 0)),
      plte1,
      buildPngChunk("IDAT", zlib.deflateSync(Buffer.from([0, 0x80]))),
      iend,
    ]);
    expect(() =>
      validatePngBuffer(indexed1BitOob, { label: "indexed-1bit-oob.png" }),
    ).toThrow(/out-of-range palette index 1/i);

    // 6. Adam7 interlaced 2x2 8-bit indexed PNG (passes 0: 1x1, 5: 1x1, 6: 2x1; 2-entry PLTE):
    //    valid passes -> accepted; Sub-filtered out-of-range pixel in pass 6 -> rejected!
    const adam7Valid = Buffer.concat([
      PNG_SIGNATURE,
      buildPngChunk("IHDR", buildIhdrData(2, 2, 8, 3, 1)),
      plte2,
      buildPngChunk(
        "IDAT",
        zlib.deflateSync(Buffer.from([0, 0, 0, 1, 0, 1, 0])),
      ),
      iend,
    ]);
    expect(
      validatePngBuffer(adam7Valid, { label: "adam7-valid.png" }),
    ).toMatchObject({ width: 2, height: 2, bitDepth: 8, colorType: 3 });

    const adam7Oob = Buffer.concat([
      PNG_SIGNATURE,
      buildPngChunk("IHDR", buildIhdrData(2, 2, 8, 3, 1)),
      plte2,
      buildPngChunk(
        "IDAT",
        zlib.deflateSync(Buffer.from([0, 0, 0, 1, 1, 1, 1])),
      ),
      iend,
    ]);
    expect(() =>
      validatePngBuffer(adam7Oob, { label: "adam7-oob.png" }),
    ).toThrow(/Adam7 pass 6.*out-of-range palette index 2/i);
  });
});
