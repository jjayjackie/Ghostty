#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const ROOT = process.cwd();
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SVG_MAX_BYTES = 64 * 1024;
const MAX_PNG_DIMENSION = 16384;
const MAX_DECODED_PNG_BYTES = 64 * 1024 * 1024;
const EXTERNAL_HREF = /\s(?:href|xlink:href)\s*=\s*(?:(["'])(.*?)\1|([^\s>]+))/gi;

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

const ADAM7_PASSES = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

const failures = [];

function fail(message) {
  failures.push(message);
  console.error(`FAIL: ${message}`);
}

function pass(message) {
  console.log(`PASS: ${message}`);
}

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function isSafeRelativeAssetPath(assetPath) {
  return (
    typeof assetPath === "string" &&
    assetPath.length > 0 &&
    assetPath === assetPath.trim() &&
    !assetPath.startsWith("/") &&
    !/[\\:?#\p{Cc}]/u.test(assetPath) &&
    !assetPath.split("/").includes("..") &&
    !assetPath.endsWith("/") &&
    assetPath.split("/").at(-1) !== "."
  );
}

function getPngChannels(colorType, bitDepth) {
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

function expectedDecodedPngBytes(width, height, bitDepth, colorType, interlace) {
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

function validateScanlineFilters(inflated, width, height, bitDepth, colorType, interlace) {
  const channels = getPngChannels(colorType, bitDepth);
  if (interlace === 0) {
    const scanlineBytes = 1 + Math.ceil((width * channels * bitDepth) / 8);
    for (let y = 0; y < height; y += 1) {
      const filterType = inflated[y * scanlineBytes];
      if (filterType > 4) {
        throw new Error(`Invalid PNG scanline filter byte ${filterType} at row ${y}`);
      }
    }
    return;
  }

  let cursor = 0;
  for (let passIdx = 0; passIdx < ADAM7_PASSES.length; passIdx += 1) {
    const [x0, y0, dx, dy] = ADAM7_PASSES[passIdx];
    const passW = width > x0 ? Math.ceil((width - x0) / dx) : 0;
    const passH = height > y0 ? Math.ceil((height - y0) / dy) : 0;
    if (passW === 0 || passH === 0) {
      continue;
    }
    const scanlineBytes = 1 + Math.ceil((passW * channels * bitDepth) / 8);
    for (let y = 0; y < passH; y += 1) {
      const filterType = inflated[cursor + y * scanlineBytes];
      if (filterType > 4) {
        throw new Error(`Invalid PNG scanline filter byte ${filterType} at Adam7 pass ${passIdx} row ${y}`);
      }
    }
    cursor += passH * scanlineBytes;
  }
}

function readAndValidatePng(buf, checkIhdrDimensions) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }
  if (buf.length < 33) {
    throw new Error("Truncated PNG file (shorter than minimum valid PNG)");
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
  const idatChunks = [];

  while (offset < buf.length) {
    if (offset + 12 > buf.length) {
      throw new Error(`Truncated PNG chunk header at byte ${offset}`);
    }
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) {
      throw new Error(`Invalid PNG chunk type "${type}"`);
    }
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;
    if (crcEnd > buf.length) {
      throw new Error(`Truncated PNG chunk "${type}" (expected ${crcEnd} bytes, got ${buf.length})`);
    }

    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf.subarray(offset + 4, dataEnd));
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `CRC32 mismatch in PNG chunk "${type}" (expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)})`,
      );
    }

    const data = buf.subarray(dataStart, dataEnd);
    if (chunkCount === 0) {
      if (type !== "IHDR" || length !== 13) {
        throw new Error("First PNG chunk must be a 13-byte IHDR");
      }
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      const compression = data[10];
      const filter = data[11];
      interlace = data[12];
      if (width === 0 || height === 0) {
        throw new Error(`Invalid PNG dimensions ${width}x${height}`);
      }
      if (width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION) {
        throw new Error(`PNG dimensions ${width}x${height} exceed maximum ${MAX_PNG_DIMENSION}px`);
      }
      if (compression !== 0 || filter !== 0) {
        throw new Error(`Unsupported PNG compression/filter (${compression}/${filter})`);
      }
      // Enforce caller-specific dimension/aspect bounds and hard decoded byte ceiling BEFORE inflating IDAT.
      if (checkIhdrDimensions) {
        checkIhdrDimensions(width, height);
      }
      expectedBytes = expectedDecodedPngBytes(width, height, bitDepth, colorType, interlace);
      if (!Number.isSafeInteger(expectedBytes) || expectedBytes > MAX_DECODED_PNG_BYTES) {
        throw new Error(
          `Decoded PNG byte size ${expectedBytes} exceeds maximum ${MAX_DECODED_PNG_BYTES} bytes`,
        );
      }
      sawIhdr = true;
    } else if (type === "IHDR") {
      throw new Error("Duplicate IHDR chunk");
    } else if (type === "PLTE") {
      if (sawPlte) {
        throw new Error("Duplicate PLTE chunk");
      }
      if (sawIdat) {
        throw new Error("PLTE chunk must appear before IDAT");
      }
      if (colorType === 0 || colorType === 4) {
        throw new Error(`PLTE chunk is forbidden for grayscale PNG (colorType=${colorType})`);
      }
      if (length === 0 || length > 768 || length % 3 !== 0) {
        throw new Error(`Invalid PLTE chunk length ${length}`);
      }
      if (colorType === 3) {
        const entries = length / 3;
        const maxEntries = 1 << bitDepth;
        if (entries > maxEntries) {
          throw new Error(
            `PLTE chunk has ${entries} entries, exceeding maximum ${maxEntries} for ${bitDepth}-bit indexed PNG`,
          );
        }
      }
      sawPlte = true;
    } else if (type === "IDAT") {
      if (idatClosed) {
        throw new Error("Non-consecutive IDAT chunk");
      }
      sawIdat = true;
      idatChunks.push(data);
    } else if (type === "IEND") {
      if (sawIdat) {
        idatClosed = true;
      }
      if (length !== 0) {
        throw new Error(`IEND chunk must have length 0 (got ${length})`);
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

  if (!sawIhdr) throw new Error("Missing IHDR chunk");
  if (!sawIend) throw new Error("Missing IEND chunk");
  if (offset !== buf.length) {
    throw new Error(`Unexpected ${buf.length - offset} trailing byte(s) after IEND`);
  }
  if (colorType === 3 && !sawPlte) {
    throw new Error("Indexed PNG (colorType=3) is missing required PLTE chunk");
  }
  if (idatChunks.length === 0) throw new Error("Missing IDAT chunks");

  const inflated = zlib.inflateSync(Buffer.concat(idatChunks), {
    maxOutputLength: expectedBytes + 1,
  });
  if (inflated.length !== expectedBytes) {
    throw new Error(
      `Decoded IDAT length ${inflated.length} does not match expected ${expectedBytes} bytes for ${width}x${height} (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace})`,
    );
  }

  validateScanlineFilters(inflated, width, height, bitDepth, colorType, interlace);

  return {
    format: "png",
    width,
    height,
    bitDepth,
    colorType,
    chunkCount,
  };
}

function readJpegDimensions(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
    return null;
  }
  let offset = 2;
  while (offset < buf.length) {
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) break;
    const marker = buf[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > buf.length) break;
    const segmentLength = buf.readUInt16BE(offset);
    if (segmentLength < 2) throw new Error("Invalid JPEG: malformed segment length");
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (offset + 7 > buf.length) throw new Error("Invalid JPEG: truncated SOF segment");
      return {
        format: "jpeg",
        height: buf.readUInt16BE(offset + 3),
        width: buf.readUInt16BE(offset + 5),
      };
    }
    offset += segmentLength;
  }
  throw new Error("Invalid JPEG: SOF marker not found");
}

function readWebpDimensions(buf) {
  if (buf.length < 30 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") {
    return null;
  }
  const chunk = buf.toString("ascii", 12, 16);
  if (chunk === "VP8X") {
    return {
      format: "webp",
      width: 1 + buf.readUIntLE(24, 3),
      height: 1 + buf.readUIntLE(27, 3),
    };
  }
  if (chunk === "VP8 ") {
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) {
      throw new Error("Invalid WebP VP8 frame sync code");
    }
    return {
      format: "webp",
      width: buf.readUInt16LE(26) & 0x3fff,
      height: buf.readUInt16LE(28) & 0x3fff,
    };
  }
  if (chunk === "VP8L") {
    if (buf[20] !== 0x2f) {
      throw new Error("Invalid WebP VP8L signature byte");
    }
    const bits = buf.readUInt32LE(21);
    return {
      format: "webp",
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
    };
  }
  throw new Error(`Unsupported WebP chunk "${chunk}"`);
}

function readImageDimensions(buf, checkIhdrDimensions) {
  return readAndValidatePng(buf, checkIhdrDimensions) ?? readJpegDimensions(buf) ?? readWebpDimensions(buf);
}

function fallbackFindSvgIconProblem(svg) {
  if (Buffer.byteLength(svg, "utf8") > SVG_MAX_BYTES) {
    return "exceeds 64 KiB";
  }
  if (!/^\s*<svg(?:\s|>)/i.test(svg)) return "not an SVG document";
  if (/<script(?:\s|>)/i.test(svg)) return "script elements are not allowed";
  if (/<foreignObject(?:\s|>)/i.test(svg)) return "foreignObject elements are not allowed";
  if (/<style(?:\s|>)/i.test(svg)) return "style elements are not allowed";
  if (/\son[a-z0-9_-]*\s*=/i.test(svg)) return "event-handler attributes are not allowed";
  if (/javascript\s*:/i.test(svg)) return "javascript URLs are not allowed";
  for (const match of svg.matchAll(EXTERNAL_HREF)) {
    const href = match[2] ?? match[3] ?? "";
    if (!href.startsWith("#")) return "external href references are not allowed";
  }
  return null;
}

async function loadSvgValidator() {
  try {
    const mod = await import("@getpaseo/plugin");
    if (typeof mod.findSvgIconProblem === "function") {
      return mod.findSvgIconProblem;
    }
  } catch {
    // Fall back to exact built-in validator when run without node_modules.
  }
  return fallbackFindSvgIconProblem;
}

function unescapeQuotedJsString(str) {
  return str
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, "\\");
}

function extractInlineSvg(source) {
  const templateMatch = /`(\s*<svg[\s\S]*?<\/svg>\s*)`/i.exec(source);
  if (templateMatch) return templateMatch[1].trim();

  const doubleQuotedMatch = /"(\s*<svg[\s\S]*?<\/svg>\s*)"/i.exec(source);
  if (doubleQuotedMatch) return unescapeQuotedJsString(doubleQuotedMatch[1]).trim();

  const singleQuotedMatch = /'(\s*<svg[\s\S]*?<\/svg>\s*)'/i.exec(source);
  if (singleQuotedMatch) return unescapeQuotedJsString(singleQuotedMatch[1]).trim();

  const rawRangeMatch = /<svg[\s\S]*?<\/svg>/i.exec(source);
  if (rawRangeMatch) {
    const collapsed = rawRangeMatch[0].replace(/["']\s*(?:\+|,)\s*["']/g, "");
    return unescapeQuotedJsString(collapsed).trim();
  }

  return null;
}

function assertIconDimensions(width, height) {
  if (width !== height) {
    throw new Error(`must be 1:1 square (got ${width}x${height})`);
  }
  if (width < 256 || width > 1024) {
    throw new Error(`dimensions must be between 256x256 and 1024x1024 (got ${width}x${height})`);
  }
}

function assertMediaDimensions(width, height) {
  const ratio = width / height;
  if (width < 1024) {
    throw new Error(`width must be >= 1024px (got ${width}x${height})`);
  }
  if (ratio < 1.4 || ratio > 1.9) {
    throw new Error(`aspect ratio must be between 1.4 and 1.9 (got ${ratio.toFixed(3)} for ${width}x${height})`);
  }
}

function verifyIconAsset(manifest) {
  const iconRel = manifest.icon;
  if (!isSafeRelativeAssetPath(iconRel) || !/\.png$/i.test(iconRel)) {
    fail(`manifest.icon must be a relative .png path (got "${iconRel}")`);
    return;
  }

  const iconPath = path.join(ROOT, iconRel);
  if (!fs.existsSync(iconPath)) {
    fail(`manifest.icon file does not exist: ${iconRel}`);
    return;
  }

  const buf = fs.readFileSync(iconPath);
  let dims;
  try {
    dims = readAndValidatePng(buf, assertIconDimensions);
  } catch (err) {
    fail(`${iconRel}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  if (!dims) {
    fail(`${iconRel} does not have valid PNG magic bytes`);
    return;
  }

  pass(
    `${iconRel}: valid PNG ${dims.width}x${dims.height} (${dims.chunkCount} CRC-verified chunks, strict layout + bounded IDAT + scanline filters verified, ${(buf.length / 1024).toFixed(1)} KiB)`,
  );
}

function verifyMediaAssets(manifest) {
  if (!Array.isArray(manifest.media) || manifest.media.length === 0) {
    fail("manifest.media must contain at least one screenshot entry");
    return;
  }

  for (const entry of manifest.media) {
    if (typeof entry !== "string" || entry.length === 0) {
      fail(`manifest.media contains invalid entry: ${JSON.stringify(entry)}`);
      continue;
    }
    if (entry.startsWith("https://")) {
      pass(`media remote URL skipped for local check: ${entry}`);
      continue;
    }
    if (!isSafeRelativeAssetPath(entry)) {
      fail(`manifest.media entry is not a safe relative path: "${entry}"`);
      continue;
    }

    const mediaPath = path.join(ROOT, entry);
    if (!fs.existsSync(mediaPath)) {
      fail(`manifest.media file does not exist: ${entry}`);
      continue;
    }

    const buf = fs.readFileSync(mediaPath);
    let dims;
    try {
      dims = readImageDimensions(buf, assertMediaDimensions);
      if (dims && dims.format !== "png") {
        assertMediaDimensions(dims.width, dims.height);
      }
    } catch (err) {
      fail(`${entry}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    if (!dims) {
      fail(`${entry} does not have valid PNG, JPEG, or WebP magic bytes`);
      continue;
    }

    const ratio = dims.width / dims.height;
    const pngExtra =
      dims.format === "png"
        ? `${dims.chunkCount} CRC-verified chunks, strict layout + bounded IDAT + scanline filters verified, `
        : "";
    pass(
      `${entry}: valid ${dims.format.toUpperCase()} ${dims.width}x${dims.height} (ratio ${ratio.toFixed(3)}, ${pngExtra}${(buf.length / 1024).toFixed(1)} KiB)`,
    );
  }
}

async function verifyInlineSvgIcon() {
  const iconModuleRel = "client/icon.ts";
  const iconModulePath = path.join(ROOT, iconModuleRel);

  if (!fs.existsSync(iconModulePath)) {
    fail(`${iconModuleRel} is missing`);
    return;
  }

  const source = fs.readFileSync(iconModulePath, "utf8");
  const svg = extractInlineSvg(source);
  if (!svg) {
    fail(`${iconModuleRel} does not contain a parseable inline <svg>...</svg> string`);
    return;
  }

  if (!/<\/svg>\s*$/i.test(svg)) {
    fail(`${iconModuleRel} inline SVG is missing a closing </svg> tag`);
    return;
  }

  const findSvgIconProblem = await loadSvgValidator();
  const problem = findSvgIconProblem(svg);
  if (problem) {
    fail(`${iconModuleRel} inline SVG failed Paseo validation: ${problem}`);
    return;
  }

  const bytes = Buffer.byteLength(svg, "utf8");
  pass(`${iconModuleRel}: valid inline SVG (${bytes} bytes, limit ${SVG_MAX_BYTES} bytes)`);
}

async function main() {
  console.log("=== Paseo Ghostty Terminal Asset Verification ===");

  const manifestPath = path.join(ROOT, "paseo-plugin.json");
  if (!fs.existsSync(manifestPath)) {
    fail("paseo-plugin.json is missing");
    process.exit(1);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  verifyIconAsset(manifest);
  verifyMediaAssets(manifest);
  await verifyInlineSvgIcon();

  if (failures.length > 0) {
    console.error(`\nAsset verification failed with ${failures.length} error(s).`);
    process.exit(1);
  }

  console.log("\nAll asset verification checks passed.");
}

await main();
