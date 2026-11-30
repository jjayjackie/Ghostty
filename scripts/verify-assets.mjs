#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SVG_MAX_BYTES = 64 * 1024;
const EXTERNAL_HREF = /\s(?:href|xlink:href)\s*=\s*(?:(["'])(.*?)\1|([^\s>]+))/gi;

const failures = [];

function fail(message) {
  failures.push(message);
  console.error(`FAIL: ${message}`);
}

function pass(message) {
  console.log(`PASS: ${message}`);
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

function readPngDimensions(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }
  if (buf.toString("ascii", 12, 16) !== "IHDR") {
    throw new Error("Invalid PNG: first chunk is not IHDR");
  }
  return {
    format: "png",
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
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

function readImageDimensions(buf) {
  return readPngDimensions(buf) ?? readJpegDimensions(buf) ?? readWebpDimensions(buf);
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
    dims = readPngDimensions(buf);
  } catch (err) {
    fail(`${iconRel}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  if (!dims) {
    fail(`${iconRel} does not have valid PNG magic bytes`);
    return;
  }

  if (dims.width !== dims.height) {
    fail(`${iconRel} must be 1:1 square (got ${dims.width}x${dims.height})`);
    return;
  }

  if (dims.width < 256 || dims.width > 1024) {
    fail(`${iconRel} dimensions must be between 256x256 and 1024x1024 (got ${dims.width}x${dims.height})`);
    return;
  }

  pass(`${iconRel}: valid PNG ${dims.width}x${dims.height} (${(buf.length / 1024).toFixed(1)} KiB)`);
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
      dims = readImageDimensions(buf);
    } catch (err) {
      fail(`${entry}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    if (!dims) {
      fail(`${entry} does not have valid PNG, JPEG, or WebP magic bytes`);
      continue;
    }

    const ratio = dims.width / dims.height;
    if (dims.width < 1024) {
      fail(`${entry} width must be >= 1024px (got ${dims.width}x${dims.height})`);
      continue;
    }
    if (ratio < 1.4 || ratio > 1.9) {
      fail(`${entry} aspect ratio must be between 1.4 and 1.9 (got ${ratio.toFixed(3)} for ${dims.width}x${dims.height})`);
      continue;
    }

    pass(
      `${entry}: valid ${dims.format.toUpperCase()} ${dims.width}x${dims.height} (ratio ${ratio.toFixed(3)}, ${(buf.length / 1024).toFixed(1)} KiB)`,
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
