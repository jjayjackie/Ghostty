#!/usr/bin/env node

import { fork, spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";

const PASEO_VERSION = "0.18.2";
const EXPECTED_PLUGIN_ID = "ghostty-terminal";
const STEP_TIMEOUT_MS = 25_000;
const WORKER_TIMEOUT_MS = 15_000;
const MAX_WS_INBOUND_BYTES = 3 * 1024 * 1024;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ALLOWED_RPC_METHODS = new Set([
  "ghostty.session.create",
  "ghostty.session.get",
  "ghostty.session.list",
  "ghostty.session.write",
  "ghostty.session.resize",
  "ghostty.session.close",
  "ghostty.session.ack-initial",
  "ghostty.session.confirm-handover",
  "ghostty.fonts.list",
  "ghostty.fonts.read",
  "ghostty.fonts.read-chunk",
  "ghostty.fonts.stat",
  "ghostty.fonts.release-transfer",
  "ghostty.attachment.upload-chunk",
  "ghostty.attachment.abort-upload",
  "ghostty.attachment.verify-local",
  "ghostty.tmux.list",
  "ghostty.profiles.list",
  "ghostty.launch.claim",
  "ghostty.launch.ack",
  "ghostty.launcher.patch-settings",
  "ghostty.sessions.cleanup-detached",
  "ghostty.sessions.renew-ownership",
  "ghostty.sessions.release-ownership",
]);

const ALLOWED_SUB_METHODS = new Set([
  "ghostty.session.output",
  "ghostty.session.status",
  "ghostty.session.watch",
  "ghostty.launch.events",
  "ghostty.sessions.watch",
]);

const BUNDLED_NERD_SYMBOLS_FONT_ID = "000000000000000000000001";
const BUNDLED_NERD_SYMBOLS_FONT_NAME = "Symbols Nerd Font";
const BUNDLED_NERD_SYMBOLS_FONT_BYTES = 2440316;
const BUNDLED_EMOJI_FONT_ID = "000000000000000000000002";
const BUNDLED_EMOJI_FONT_NAME = "Noto Color Emoji";
const BUNDLED_EMOJI_FONT_BYTES = 1982596;
const BUNDLED_SYMBOLS2_FONT_ID = "000000000000000000000003";
const BUNDLED_SYMBOLS2_FONT_NAME = "Noto Sans Symbols 2";
const BUNDLED_SYMBOLS2_FONT_BYTES = 656828;

function isBundledNerdSymbolsFontEnabled(targetDir) {
  const fontModulePath = path.join(targetDir, "server", "bundled-nerd-symbols-font.ts");
  if (!fs.existsSync(fontModulePath)) return false;
  const content = fs.readFileSync(fontModulePath, "utf8");
  return /\bBUNDLED_NERD_SYMBOLS_FONT_AVAILABLE\s*=\s*true\b/.test(content);
}

function isBundledEmojiSymbolsEnabled(targetDir) {
  const fontModulePath = path.join(targetDir, "server", "bundled-emoji-symbols-fonts.ts");
  if (!fs.existsSync(fontModulePath)) return false;
  const content = fs.readFileSync(fontModulePath, "utf8");
  return (
    /\bBUNDLED_EMOJI_FONT_AVAILABLE\s*=\s*true\b/.test(content) &&
    /\bBUNDLED_SYMBOLS2_FONT_AVAILABLE\s*=\s*true\b/.test(content)
  );
}

function parseCliArgs(argv) {
  let targetDir = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target") {
      const next = argv[i + 1];
      if (!next) throw new Error("--target requires a directory path");
      targetDir = path.resolve(next);
      i += 1;
    } else if (arg.startsWith("--target=")) {
      targetDir = path.resolve(arg.slice("--target=".length));
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return { targetDir };
}

const { targetDir: TARGET_DIR } = parseCliArgs(process.argv.slice(2));

function pass(message) {
  console.log(`PASS: ${message}`);
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out after ${ms}ms waiting for ${label}`));
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    `Could not find an executable Chrome/Chromium binary (checked: ${candidates.join(", ")})`,
  );
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes an 8-bit RGB/RGBA PNG screenshot returned by CDP Page.captureScreenshot
 * into unfiltered RGB/RGBA pixel bytes.
 */
function decodePngPixels(pngBuf) {
  if (pngBuf.length < 33 || pngBuf.readUInt32BE(0) !== 0x89504e47) {
    throw new Error("Screenshot buffer is not a valid PNG");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];
  while (offset + 12 <= pngBuf.length) {
    const length = pngBuf.readUInt32BE(offset);
    const type = pngBuf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBuf.length) break;
    if (type === "IHDR") {
      width = pngBuf.readUInt32BE(dataStart);
      height = pngBuf.readUInt32BE(dataStart + 4);
      bitDepth = pngBuf[dataStart + 8];
      colorType = pngBuf[dataStart + 9];
    } else if (type === "IDAT") {
      idatChunks.push(pngBuf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  if (width <= 0 || height <= 0 || bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(
      `Unexpected screenshot PNG format (${width}x${height}, bitDepth=${bitDepth}, colorType=${colorType})`,
    );
  }
  const bpp = colorType === 6 ? 4 : 3;
  const rowBytes = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks), {
    maxOutputLength: height * (1 + rowBytes) + 16,
  });
  const pixels = new Uint8Array(height * rowBytes);
  let prevRow = new Uint8Array(rowBytes);

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + rowBytes);
    const filter = inflated[rowStart];
    const currRow = pixels.subarray(y * rowBytes, (y + 1) * rowBytes);
    for (let x = 0; x < rowBytes; x += 1) {
      const raw = inflated[rowStart + 1 + x];
      const a = x >= bpp ? currRow[x - bpp] : 0;
      const b = prevRow[x];
      const c = x >= bpp ? prevRow[x - bpp] : 0;
      let val = raw;
      if (filter === 1) val = (raw + a) & 0xff;
      else if (filter === 2) val = (raw + b) & 0xff;
      else if (filter === 3) val = (raw + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
      currRow[x] = val;
    }
    prevRow = currRow;
  }
  return { width, height, bpp, pixels };
}

/**
 * Counts distinct rendered RGB colors (capped at 64) to prove non-blank WebGL2 output.
 */
function countDistinctPngRgbColors(pngBuf) {
  const { width, height, bpp, pixels } = decodePngPixels(pngBuf);
  const distinctColors = new Set();
  for (let i = 0; i < pixels.length; i += bpp) {
    const rgb = (pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2];
    distinctColors.add(rgb);
    if (distinctColors.size >= 64) {
      return { width, height, distinctColors: distinctColors.size };
    }
  }
  return { width, height, distinctColors: distinctColors.size };
}

/**
 * Samples RGB at fractional (fx, fy) coordinates inside a decoded PNG clip.
 */
function samplePngRgbAt(pngBuf, fx = 0.5, fy = 0.5) {
  const { width, height, bpp, pixels } = decodePngPixels(pngBuf);
  const px = Math.min(width - 1, Math.max(0, Math.floor(width * fx)));
  const py = Math.min(height - 1, Math.max(0, Math.floor(height * fy)));
  const idx = (py * width + px) * bpp;
  return { r: pixels[idx], g: pixels[idx + 1], b: pixels[idx + 2], width, height };
}

/**
 * Segments horizontal foreground-ink bands from a composited terminal PNG clip
 * so Step A2 can verify Powerline separators & Nerd Font icons rendered visible,
 * geometrically distinct glyphs (neither blank nor uniform .notdef tofu boxes).
 */
function analyzeGlyphRowBands(pngBuf, bgRgb = { r: 17, g: 19, b: 24 }) {
  const { width, height, bpp, pixels } = decodePngPixels(pngBuf);
  const litMask = new Uint8Array(width * height);
  const rowLitCounts = new Uint32Array(height);

  for (let y = 0; y < height; y += 1) {
    let rowLit = 0;
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * bpp;
      const dr = Math.abs(pixels[idx] - bgRgb.r);
      const dg = Math.abs(pixels[idx + 1] - bgRgb.g);
      const db = Math.abs(pixels[idx + 2] - bgRgb.b);
      if (Math.max(dr, dg, db) > 25) {
        litMask[y * width + x] = 1;
        rowLit += 1;
      }
    }
    rowLitCounts[y] = rowLit;
  }

  // Merge tiny internal glyph gaps (<= 4 px at 2x DPR) while keeping blank terminal rows (~16-44 px) separate.
  const rawBands = [];
  let inBand = false;
  let bandStart = 0;
  let lastLitY = 0;
  for (let y = 0; y < height; y += 1) {
    if (rowLitCounts[y] > 0) {
      if (!inBand) {
        inBand = true;
        bandStart = y;
      }
      lastLitY = y;
    } else if (inBand && y - lastLitY > 4) {
      rawBands.push({ y0: bandStart, y1: lastLitY });
      inBand = false;
    }
  }
  if (inBand) {
    rawBands.push({ y0: bandStart, y1: lastLitY });
  }

  const bands = [];
  for (const raw of rawBands) {
    const bandHeight = raw.y1 - raw.y0 + 1;
    if (bandHeight < 4) continue;
    let minX = width;
    let maxX = -1;
    let litPixels = 0;
    for (let y = raw.y0; y <= raw.y1; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (litMask[y * width + x]) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          litPixels += 1;
        }
      }
    }
    if (litPixels < 20 || maxX < minX) continue;
    const bandWidth = maxX - minX + 1;
    const bitmap = new Uint8Array(bandWidth * bandHeight);
    const rgb = new Uint8Array(bandWidth * bandHeight * 3);
    for (let y = 0; y < bandHeight; y += 1) {
      for (let x = 0; x < bandWidth; x += 1) {
        const srcIdx = (raw.y0 + y) * width + (minX + x);
        const dstIdx = y * bandWidth + x;
        bitmap[dstIdx] = litMask[srcIdx];
        const pxIdx = srcIdx * bpp;
        rgb[dstIdx * 3] = pixels[pxIdx];
        rgb[dstIdx * 3 + 1] = pixels[pxIdx + 1];
        rgb[dstIdx * 3 + 2] = pixels[pxIdx + 2];
      }
    }
    bands.push({
      y0: raw.y0,
      y1: raw.y1,
      minX,
      maxX,
      width: bandWidth,
      height: bandHeight,
      litPixels,
      bitmap,
      rgb,
    });
  }
  return { width, height, bands };
}

function computeBitmapXorRatio(bandA, bandB) {
  const w = Math.max(bandA.width, bandB.width);
  const h = Math.max(bandA.height, bandB.height);
  let diff = 0;
  let union = 0;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const inA = y < bandA.height && x < bandA.width;
      const inB = y < bandB.height && x < bandB.width;
      const idxA = inA ? y * bandA.width + x : -1;
      const idxB = inB ? y * bandB.width + x : -1;
      const a = inA ? bandA.bitmap[idxA] : 0;
      const b = inB ? bandB.bitmap[idxB] : 0;
      if (a || b) {
        union += 1;
        if (a !== b) {
          diff += 1;
        } else {
          const dr = Math.abs(bandA.rgb[idxA * 3] - bandB.rgb[idxB * 3]);
          const dg = Math.abs(bandA.rgb[idxA * 3 + 1] - bandB.rgb[idxB * 3 + 1]);
          const db = Math.abs(bandA.rgb[idxA * 3 + 2] - bandB.rgb[idxB * 3 + 2]);
          if (Math.max(dr, dg, db) > 28) diff += 1;
        }
      }
    }
  }
  return union > 0 ? diff / union : 0;
}

/**
 * R2-L3: Extracts the tight foreground glyph bitmap & RGB pixels strictly inside
 * a specific 1-based terminal row's expected vertical window `[(row - 1.35) * cellH, (row + 0.35) * cellH]`.
 * Adjacent even rows (2, 4, 6, ..., 26, 28) are strictly disjoint by 0.30 * cellH, so a missing
 * or shifted glyph on row `k` ALWAYS fails immediately at row `k`.
 */
function extractExpectedRowGlyphBand(
  decodedPng,
  expectedRow1Based,
  cellHeightPng,
  bgRgb = { r: 17, g: 19, b: 24 },
) {
  const { width, height, bpp, pixels } = decodedPng;
  const winTop = Math.max(0, Math.floor((expectedRow1Based - 1.35) * cellHeightPng));
  const winBottom = Math.min(height - 1, Math.ceil((expectedRow1Based + 0.35) * cellHeightPng));
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  let litPixels = 0;

  for (let y = winTop; y <= winBottom; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * bpp;
      const dr = Math.abs(pixels[idx] - bgRgb.r);
      const dg = Math.abs(pixels[idx + 1] - bgRgb.g);
      const db = Math.abs(pixels[idx + 2] - bgRgb.b);
      if (Math.max(dr, dg, db) > 25) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        litPixels += 1;
      }
    }
  }

  if (litPixels === 0 || maxX < minX || maxY < minY) {
    return {
      row: expectedRow1Based,
      winTop,
      winBottom,
      y0: winTop,
      y1: winBottom,
      minX: 0,
      maxX: -1,
      width: 0,
      height: 0,
      litPixels: 0,
      bitmap: new Uint8Array(0),
      rgb: new Uint8Array(0),
    };
  }

  const bandWidth = maxX - minX + 1;
  const bandHeight = maxY - minY + 1;
  const bitmap = new Uint8Array(bandWidth * bandHeight);
  const rgb = new Uint8Array(bandWidth * bandHeight * 3);
  for (let y = 0; y < bandHeight; y += 1) {
    for (let x = 0; x < bandWidth; x += 1) {
      const srcY = minY + y;
      const srcX = minX + x;
      const pxIdx = (srcY * width + srcX) * bpp;
      const dr = Math.abs(pixels[pxIdx] - bgRgb.r);
      const dg = Math.abs(pixels[pxIdx + 1] - bgRgb.g);
      const db = Math.abs(pixels[pxIdx + 2] - bgRgb.b);
      const dstIdx = y * bandWidth + x;
      bitmap[dstIdx] = Math.max(dr, dg, db) > 25 ? 1 : 0;
      rgb[dstIdx * 3] = pixels[pxIdx];
      rgb[dstIdx * 3 + 1] = pixels[pxIdx + 1];
      rgb[dstIdx * 3 + 2] = pixels[pxIdx + 2];
    }
  }

  return {
    row: expectedRow1Based,
    winTop,
    winBottom,
    y0: minY,
    y1: maxY,
    minX,
    maxX,
    width: bandWidth,
    height: bandHeight,
    litPixels,
    bitmap,
    rgb,
  };
}

/**
 * Verifies that rendered uppercase 'M' glyphs (written as "M M M M M" on a dedicated row)
 * have bright left/right vertical outer stems, lower-center V apex ink, AND an open dark
 * hollow top-center V counter — catching text-shaper TrueType bytecode hinting corruption
 * (filled inverted white triangle in the top-center counter of 'M').
 */
function assertUppercaseMGlyphsHollowCounter(
  decodedPng,
  expectedRow1Based,
  cellHeightPng,
  label,
) {
  const band = extractExpectedRowGlyphBand(decodedPng, expectedRow1Based, cellHeightPng);
  if (band.litPixels < 60 || band.width < 40 || band.height < 10) {
    throw new Error(
      `${label}: uppercase 'M' probe row rendered blank or too small (lit=${band.litPixels}px, ${band.width}x${band.height})`,
    );
  }
  const colLit = new Uint8Array(band.width);
  for (let x = 0; x < band.width; x += 1) {
    for (let y = 0; y < band.height; y += 1) {
      if (band.bitmap[y * band.width + x]) {
        colLit[x] = 1;
        break;
      }
    }
  }
  // Segment horizontal glyph runs, merging <= 2px AA breaks while keeping full space cells separate.
  const runs = [];
  let inRun = false;
  let runStart = 0;
  let lastLitX = 0;
  for (let x = 0; x < band.width; x += 1) {
    if (colLit[x]) {
      if (!inRun) {
        inRun = true;
        runStart = x;
      }
      lastLitX = x;
    } else if (inRun && x - lastLitX > 2) {
      runs.push({ x0: runStart, x1: lastLitX });
      inRun = false;
    }
  }
  if (inRun) {
    runs.push({ x0: runStart, x1: lastLitX });
  }
  if (runs.length !== 5) {
    throw new Error(
      `${label}: expected 5 segmented uppercase 'M' glyphs from "M M M M M", found ${runs.length} (${JSON.stringify(runs)})`,
    );
  }

  const metrics = [];
  for (let idx = 0; idx < runs.length; idx += 1) {
    const { x0, x1 } = runs[idx];
    const w = x1 - x0 + 1;
    let gy0 = band.height;
    let gy1 = -1;
    for (let y = 0; y < band.height; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        if (band.bitmap[y * band.width + x]) {
          if (y < gy0) gy0 = y;
          if (y > gy1) gy1 = y;
        }
      }
    }
    const gh = gy1 - gy0 + 1;
    if (w < 6 || gh < 10) {
      throw new Error(`${label}: glyph #${idx + 1} box too small (${w}x${gh})`);
    }
    const regionFill = (rx0, rx1, ry0, ry1) => {
      let lit = 0;
      let total = 0;
      for (let y = gy0 + ry0; y <= gy0 + ry1; y += 1) {
        for (let x = x0 + rx0; x <= x0 + rx1; x += 1) {
          total += 1;
          if (band.bitmap[y * band.width + x]) lit += 1;
        }
      }
      return total > 0 ? lit / total : 0;
    };
    const leftStemFill = regionFill(0, Math.max(0, Math.floor((w - 1) * 0.22)), 0, gh - 1);
    const rightStemFill = regionFill(Math.min(w - 1, Math.ceil((w - 1) * 0.78)), w - 1, 0, gh - 1);
    const cx0 = Math.round((w - 1) * 0.38);
    const cx1 = Math.round((w - 1) * 0.62);
    const topCenterFill = regionFill(cx0, cx1, 0, Math.max(1, Math.floor((gh - 1) * 0.22)));
    const centerApexFill = regionFill(
      cx0,
      cx1,
      Math.floor((gh - 1) * 0.35),
      Math.ceil((gh - 1) * 0.85),
    );
    metrics.push({
      w,
      h: gh,
      leftStemFill: Number(leftStemFill.toFixed(2)),
      rightStemFill: Number(rightStemFill.toFixed(2)),
      topCenterFill: Number(topCenterFill.toFixed(2)),
      centerApexFill: Number(centerApexFill.toFixed(2)),
    });
    if (leftStemFill < 0.45 || rightStemFill < 0.45) {
      throw new Error(
        `${label}: uppercase 'M' #${idx + 1} missing bright outer vertical stems (${JSON.stringify(metrics[idx])})`,
      );
    }
    if (topCenterFill > 0.25) {
      throw new Error(
        `${label}: uppercase 'M' #${idx + 1} top-center V counter is FILLED (TrueType bytecode inverted-triangle regression! ${JSON.stringify(metrics[idx])})`,
      );
    }
    if (centerApexFill < 0.12 || centerApexFill <= topCenterFill) {
      throw new Error(
        `${label}: uppercase 'M' #${idx + 1} missing lower-center V apex ink (${JSON.stringify(metrics[idx])})`,
      );
    }
  }
  return metrics;
}

/**
 * Browser harness mounting the compiled production `clientBundle` inside Paseo 0.18.2's
 * REAL production client providers:
 * - `@getpaseo/client/internal/daemon-client` (`DaemonClient` + `OwnedSubscriptions` + binary WS)
 * - `@getpaseo/plugin/client/host` (`PluginRpcProvider`, `PluginTranslationProvider`, `PluginClientStateProvider`)
 * - `@getpaseo/plugin/client` (`useRpc`, `useSubscription`, `useTabState`, `useWorkspace`, `defineTranslations`, `useTranslation`)
 */
function buildBrowserBootstrapScript(workspaceDir) {
  return `
(async () => {
  const activeSubEntries = new Set();
  let nextSubEntryId = 1;
  let activeDaemonClient = null;

  function findVisibleTerminalSurface() {
    const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
    return (
      surfaces.find((el) => {
        let cur = el;
        while (cur && cur !== document.body) {
          const cs = window.getComputedStyle(cur);
          if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
          cur = cur.parentElement;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      }) || null
    );
  }

  const E2E = {
    mounted: false,
    mountError: null,
    tabState: { tabId: null, sessionId: null, sessionIds: [], title: null, themeOverride: null, initialized: false },
    toasts: [],
    openPanelCalls: [],
    activeSubStates: Object.create(null),
    connectionStatuses: [],
    captureOriginalCanvas() {
      const surface = findVisibleTerminalSurface();
      const canvas = surface ? surface.querySelector("canvas") : null;
      if (!canvas) return null;
      window.__e2eOrigCanvas = canvas;
      const rect = canvas.getBoundingClientRect();
      return {
        width: canvas.width,
        height: canvas.height,
        rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      };
    },
    isSameCanvasAsOriginal() {
      const surface = findVisibleTerminalSurface();
      const canvas = surface ? surface.querySelector("canvas") : null;
      return Boolean(window.__e2eOrigCanvas && canvas && canvas === window.__e2eOrigCanvas);
    },
    getActiveOutputSubInfo() {
      const sessionId = E2E.tabState?.sessionId || null;
      const matches = [];
      for (const entry of activeSubEntries) {
        if (entry.method === "ghostty.session.output" && (!sessionId || entry.input?.sessionId === sessionId)) {
          matches.push(entry);
        }
      }
      const chosen = matches[matches.length - 1] || null;
      if (!chosen) return null;
      return {
        entryId: chosen.id,
        workerSubId: chosen.workerSubId,
        sessionId: chosen.input?.sessionId || null,
        fromOffset: chosen.input?.fromOffset ?? null,
        mode: chosen.input?.mode ?? null,
        viewerId: chosen.input?.viewerId ?? null,
        status: chosen.status,
      };
    },
    closeDaemonClient() {
      try {
        activeDaemonClient?.close();
      } catch {
        // ignore
      }
    },
  };
  window.__paseoE2E = E2E;

  try {
    const token = window.__PASEO_E2E_TOKEN__;
    if (typeof token !== "string" || token.length < 32) {
      throw new Error("Missing private capability token window.__PASEO_E2E_TOKEN__");
    }

    const deps = window.__PASEO_HOST_DEPS__;
    if (
      !deps ||
      !deps.React ||
      !deps.ReactDOMClient ||
      !deps.ReactJsxRuntime ||
      !deps.zod ||
      !deps.pluginShared ||
      !deps.pluginClient ||
      !deps.pluginClientHost ||
      !deps.DaemonClient
    ) {
      throw new Error("Missing window.__PASEO_HOST_DEPS__ Paseo 0.18.2 runtime modules");
    }

    const React = { ...(deps.React.default ?? {}), ...deps.React };
    const ReactDOMClient = { ...(deps.ReactDOMClient.default ?? {}), ...deps.ReactDOMClient };
    const ReactJsxRuntime = { ...(deps.ReactJsxRuntime.default ?? {}), ...deps.ReactJsxRuntime };
    const zod = { ...(deps.zod.default ?? {}), ...deps.zod };
    const pluginShared = { ...deps.pluginShared };
    const pluginClient = { ...deps.pluginClient };
    const pluginClientHost = { ...deps.pluginClientHost };
    const DaemonClient = deps.DaemonClient;

    function flattenRnStyle(input, base) {
      const merged = base ? { ...base } : {};
      const visit = (item) => {
        if (!item) return;
        if (Array.isArray(item)) {
          for (const child of item) visit(child);
          return;
        }
        if (typeof item !== "object") return;
        for (const [k, v] of Object.entries(item)) {
          if (v === undefined || v === null) continue;
          if (k === "paddingHorizontal") {
            merged.paddingLeft = v;
            merged.paddingRight = v;
          } else if (k === "paddingVertical") {
            merged.paddingTop = v;
            merged.paddingBottom = v;
          } else if (k === "marginHorizontal") {
            merged.marginLeft = v;
            merged.marginRight = v;
          } else if (k === "marginVertical") {
            merged.marginTop = v;
            merged.marginBottom = v;
          } else if (k === "lineHeight" && typeof v === "number") {
            merged.lineHeight = v + "px";
          } else {
            merged[k] = v;
          }
        }
      };
      visit(input);
      if (
        (merged.borderWidth || merged.borderTopWidth || merged.borderBottomWidth || merged.borderLeftWidth || merged.borderRightWidth) &&
        !merged.borderStyle
      ) {
        merged.borderStyle = "solid";
      }
      return merged;
    }

    const View = React.forwardRef(function View(
      { style, testID, pointerEvents, accessibilityRole, onLayout, children },
      ref,
    ) {
      const innerRef = React.useRef(null);
      const onLayoutRef = React.useRef(onLayout);
      onLayoutRef.current = onLayout;
      const hasOnLayout = typeof onLayout === "function";

      const setRefs = React.useCallback(
        (node) => {
          innerRef.current = node;
          if (typeof ref === "function") ref(node);
          else if (ref && typeof ref === "object") ref.current = node;
        },
        [ref],
      );

      React.useEffect(() => {
        const node = innerRef.current;
        if (!node || !hasOnLayout) return;
        let lastW = -1;
        let lastH = -1;
        const emitLayout = () => {
          const rect = node.getBoundingClientRect();
          const w = Math.round(rect.width);
          const h = Math.round(rect.height);
          if (w === lastW && h === lastH) return;
          lastW = w;
          lastH = h;
          onLayoutRef.current?.({
            nativeEvent: {
              layout: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
            },
          });
        };
        emitLayout();
        const ro = typeof ResizeObserver === "function" ? new ResizeObserver(emitLayout) : null;
        ro?.observe(node);
        return () => ro?.disconnect();
      }, [hasOnLayout]);

      const css = flattenRnStyle(style, {
        display: "flex",
        flexDirection: "column",
        boxSizing: "border-box",
        minWidth: 0,
        minHeight: 0,
      });
      if (pointerEvents) css.pointerEvents = pointerEvents;
      return React.createElement(
        "div",
        {
          ref: setRefs,
          role: accessibilityRole,
          "data-rn": "View",
          "data-testid": testID,
          style: css,
        },
        children,
      );
    });

    const Text = React.forwardRef(function Text({ style, testID, children }, ref) {
      const css = flattenRnStyle(style);
      return React.createElement("span", { ref, "data-rn": "Text", "data-testid": testID, style: css }, children);
    });

    const Pressable = React.forwardRef(function Pressable(
      { style, testID, disabled, accessibilityRole, accessibilityLabel, accessibilityState, tabIndex, onKeyDown, onPress, children },
      ref,
    ) {
      const resolvedStyle = typeof style === "function" ? style({ pressed: false }) : style;
      const css = flattenRnStyle(resolvedStyle, {
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: disabled ? "default" : "pointer",
        border: "none",
        background: "transparent",
        font: "inherit",
        boxSizing: "border-box",
      });
      const content = typeof children === "function" ? children({ pressed: false }) : children;
      return React.createElement(
        "button",
        {
          ref,
          type: "button",
          role: accessibilityRole && accessibilityRole !== "button" ? accessibilityRole : undefined,
          disabled: Boolean(disabled),
          tabIndex: typeof tabIndex === "number" ? tabIndex : undefined,
          "aria-label": accessibilityLabel,
          "aria-selected":
            accessibilityState && typeof accessibilityState.selected === "boolean"
              ? String(accessibilityState.selected)
              : undefined,
          "data-testid": testID,
          style: css,
          onKeyDown: typeof onKeyDown === "function" ? onKeyDown : undefined,
          onClick: () => {
            if (!disabled && typeof onPress === "function") onPress();
          },
        },
        content,
      );
    });

    const workspaceSnapshot = Object.freeze({
      id: "ws-browser-e2e",
      name: "browser-e2e",
      title: "Browser E2E",
      directory: ${JSON.stringify(workspaceDir)},
      projectRootPath: ${JSON.stringify(workspaceDir)},
    });

    const clientStateSource = {
      subscribe: () => () => {},
      getWorkspace: (ref) => {
        const id = typeof ref === "string" ? ref : ref?.id;
        return id === "ws-browser-e2e" ? workspaceSnapshot : null;
      },
      getAgent: () => null,
      getProject: () => null,
      getTerminal: () => null,
      getSnapshot: () => ({
        workspaces: [workspaceSnapshot],
        agents: [],
        projects: [],
        terminals: [],
      }),
    };

    const settingsStoreListeners = new Set();
    const settingsStoreMap = new Map();
    let settingsRevCounter = 1;

    function getOrCreateSettingsEntry(def) {
      const id = def?.id || "__default__";
      let entry = settingsStoreMap.get(id);
      if (!entry) {
        const defaults = def?.schema ? def.schema.parse({}) : {};
        entry = {
          def,
          values: { ...defaults },
          revision: "e2e-rev-1",
        };
        settingsStoreMap.set(id, entry);
      }
      return entry;
    }

    function notifySettingsStore() {
      for (const listener of settingsStoreListeners) {
        try {
          listener();
        } catch {
          // ignore
        }
      }
    }

    E2E.setSettingsPatch = (patch) => {
      if (!patch || typeof patch !== "object") return null;
      let updated = null;
      for (const entry of settingsStoreMap.values()) {
        const merged = { ...entry.values, ...patch };
        entry.values = entry.def?.schema ? entry.def.schema.parse(merged) : merged;
        settingsRevCounter += 1;
        entry.revision = "e2e-rev-" + settingsRevCounter;
        updated = { values: entry.values, revision: entry.revision };
      }
      notifySettingsStore();
      return updated;
    };

    function useSettings(def) {
      const [, forceTick] = React.useState(0);
      React.useEffect(() => {
        const listener = () => forceTick((n) => n + 1);
        settingsStoreListeners.add(listener);
        return () => {
          settingsStoreListeners.delete(listener);
        };
      }, []);

      const entry = getOrCreateSettingsEntry(def);
      return React.useMemo(
        () => ({
          status: "ready",
          values: entry.values,
          revision: entry.revision,
          saving: false,
          saveError: null,
          save: async (nextValues) => {
            const parsed = def?.schema ? def.schema.parse(nextValues) : nextValues;
            entry.values = { ...parsed };
            settingsRevCounter += 1;
            entry.revision = "e2e-rev-" + settingsRevCounter;
            notifySettingsStore();
            return true;
          },
          reset: async () => {
            const defaults = def?.schema ? def.schema.parse({}) : {};
            entry.values = { ...defaults };
            settingsRevCounter += 1;
            entry.revision = "e2e-rev-" + settingsRevCounter;
            notifySettingsStore();
            return true;
          },
          reload: async () => undefined,
        }),
        [def, entry, entry.values, entry.revision],
      );
    }

    const toastApi = Object.freeze({
      show(message, options) {
        E2E.toasts.push({ kind: "show", message: String(message), options: options ?? null });
      },
      error(message) {
        E2E.toasts.push({ kind: "error", message: String(message) });
      },
    });

    // Connect real Paseo 0.18.2 DaemonClient over /ws using native localCredential auth.
    const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = wsProtocol + "//" + window.location.host + "/ws";
    const daemonClient = new DaemonClient({
      url: wsUrl,
      clientId: "browser-e2e",
      clientType: "browser",
      localCredential: () => token,
      livenessHeartbeat: false,
      reconnect: { enabled: true, baseDelayMs: 50, maxDelayMs: 250 },
    });
    activeDaemonClient = daemonClient;
    daemonClient.subscribeConnectionStatus((st) => {
      E2E.connectionStatuses.push(st?.status || String(st));
      if (E2E.connectionStatuses.length > 40) E2E.connectionStatuses.shift();
    });
    await daemonClient.connect();

    // Production Paseo 0.18.2 web-ui createPluginSubscribe adapter + passive telemetry.
    const pluginRpcInvoke = (method, input) =>
      daemonClient.invokePluginRpc(${JSON.stringify(EXPECTED_PLUGIN_ID)}, method, input);

    const pluginRpcSubscribe = (method, input, observer) => {
      const ac = new AbortController();
      const owned = daemonClient.observePluginRpc(${JSON.stringify(EXPECTED_PLUGIN_ID)}, method, input, {
        signal: ac.signal,
      });
      const subKey = method + ":" + (input?.sessionId || "");
      const entry = {
        id: nextSubEntryId++,
        method,
        input: input && typeof input === "object" ? { ...input } : input,
        get workerSubId() {
          return owned.subscriptionId;
        },
        status: "connecting",
      };
      activeSubEntries.add(entry);
      E2E.activeSubStates[subKey] = "connecting";

      owned.subscribe({
        snapshot: () => {
          entry.status = "live";
          E2E.activeSubStates[subKey] = "live";
        },
        update: (msg) => {
          if (msg.type === "plugin.rpc.event") {
            observer.event(msg.payload.event);
          } else if (msg.type === "plugin.rpc.closed") {
            const err =
              msg.payload.error === undefined ? undefined : new Error(msg.payload.error);
            entry.status = err ? "error:" + err.message : "closed";
            E2E.activeSubStates[subKey] = entry.status;
            ac.abort();
            observer.closed(err);
          }
        },
        binary: (bytes) => {
          // Deliver binary Uint8Array directly to real subscribePluginRpc without payload spying.
          observer.event(bytes);
        },
        error: (err) => {
          const errObj = err instanceof Error ? err : new Error(String(err));
          entry.status = "error:" + errObj.message;
          E2E.activeSubStates[subKey] = entry.status;
          ac.abort();
          observer.closed(errObj);
        },
      });

      const release = () => {
        activeSubEntries.delete(entry);
        ac.abort();
        return owned.release();
      };

      return Object.assign(
        () => {
          release().catch(() => {});
        },
        {
          ready: owned.ready.then(() => {
            if (entry.status === "connecting") {
              entry.status = "live";
              E2E.activeSubStates[subKey] = "live";
            }
          }),
          release,
        },
      );
    };

    const translationRuntime = new pluginClientHost.PluginTranslationRuntime({
      getLocale: () => "en",
      subscribe: () => () => {},
    });

    const clientModules = new Map([
      ["@getpaseo/plugin", pluginShared],
      // Real @getpaseo/plugin/client (useRpc, useSubscription, useTabState, useWorkspace, defineTranslations, useTranslation)
      // plus the host-supplied useSettings hook.
      ["@getpaseo/plugin/client", { ...pluginClient, useSettings }],
      [
        "@getpaseo/plugin/client/ui",
        {
          Icon: ({ name, size }) =>
            React.createElement("span", {
              "data-rn-icon": name || "",
              style: {
                display: "inline-block",
                width: (typeof size === "number" ? size : 14) + "px",
                height: (typeof size === "number" ? size : 14) + "px",
                flexShrink: 0,
              },
            }),
          Loading: () => React.createElement("span", { "data-rn-loading": "true" }, "Loading..."),
          ScrollView: View,
          SettingsAction: Pressable,
          SettingsCard: View,
          SettingsInput: () => null,
          SettingsRow: View,
          SettingsSection: View,
          SettingsSelect: () => null,
          SettingsSwitch: () => null,
          useToast: () => toastApi,
        },
      ],
      ["@getpaseo/plugin/client/react-native", {}],
      ["react", React],
      ["react/jsx-runtime", ReactJsxRuntime],
      [
        "react-native",
        {
          Platform: { OS: "web", select: (opts) => opts?.web ?? opts?.default },
          StyleSheet: { create: (styles) => styles },
          View,
          Text,
          Pressable,
        },
      ],
      ["@tanstack/react-query", {}],
      ["zod", zod],
    ]);

    function clientRequire(specifier) {
      if (!clientModules.has(specifier)) {
        throw new Error('Compiled clientBundle required disallowed module "' + specifier + '"');
      }
      return clientModules.get(specifier);
    }

    const bundleRes = await fetch("/client-bundle.js");
    if (!bundleRes.ok) {
      throw new Error("Failed to fetch /client-bundle.js: " + bundleRes.status);
    }
    const clientBundleText = await bundleRes.text();
    const factory = window.eval(clientBundleText);
    if (typeof factory !== "function") {
      throw new Error("Compiled clientBundle did not evaluate to a factory function");
    }
    const exportsObj = factory(clientRequire);
    const contribute = exportsObj && typeof exportsObj === "object" ? exportsObj.default : undefined;
    if (typeof contribute !== "function") {
      throw new Error("Compiled clientBundle default export is not a function");
    }

    let registeredPanel = null;
    const mockClient = {
      rpc(contract, input) {
        const method = typeof contract === "string" ? contract : contract?.name;
        return pluginRpcInvoke(method, input);
      },
      subscribe(contract, input, onEvent) {
        const method = typeof contract === "string" ? contract : contract?.name;
        const handle = pluginRpcSubscribe(method, input, {
          event: (evt) => {
            try {
              onEvent(evt);
            } catch {
              // ignore
            }
          },
          closed: () => {},
        });
        // Paseo's real PluginClientContext.subscribe() observes owned.ready internally
        // and returns a plain () => void cleanup handle; attach a rejection sink so
        // releasing a still-connecting subscription (e.g. make-before-break workspace sync)
        // never triggers a spurious unhandledrejection while keeping PluginRpcProvider intact.
        handle.ready.catch(() => {});
        return () => {
          handle();
        };
      },
      openPanel(panelId, opts) {
        E2E.openPanelCalls.push({
          panelId,
          workspaceId: opts?.workspaceId ?? null,
          ts: Date.now(),
        });
      },
      openSettings() {},
      addHeaderButton() {
        return {
          update() {},
          remove() {},
        };
      },
      addWorkspacePanel(def) {
        if (def.id === "terminal") registeredPanel = def;
        return () => {};
      },
      addCommandCenterItem() {
        return () => {};
      },
      addSettingsScreen() {
        return () => {};
      },
      paseo: {
        workspaces: {
          list: async () => ({
            entries: [{ id: "ws-browser-e2e", archivedAt: null }],
          }),
          subscribe: () => () => {},
        },
      },
    };
    contribute(mockClient);
    if (!registeredPanel || typeof registeredPanel.Component !== "function") {
      throw new Error('Compiled clientBundle did not register workspace panel "terminal"');
    }

    const darkTheme = {
      colors: {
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
      },
    };

    // Thin React host shell owning tabState for real @getpaseo/plugin/client useTabState().
    function E2EPanelHost({ PanelComponent }) {
      const [tabState, setTabStateInner] = React.useState(() => ({ ...E2E.tabState }));
      const setState = React.useCallback((next) => {
        E2E.tabState = next;
        setTabStateInner(next);
      }, []);
      const tab = React.useMemo(
        () => ({
          setModified() {},
          state: tabState,
          setState,
        }),
        [tabState, setState],
      );
      const panelProps = React.useMemo(
        () => ({
          context: "workspace",
          workspaceId: "ws-browser-e2e",
          params: {},
          revision: 1,
          tab,
          theme: darkTheme,
          host: { id: "host-browser-e2e", label: "CI Daemon" },
          layout: { compact: false, platform: "web" },
        }),
        [tab],
      );
      return React.createElement(PanelComponent, panelProps);
    }

    const rootEl = document.getElementById("root");
    const root = ReactDOMClient.createRoot(rootEl);
    root.render(
      React.createElement(
        "div",
        {
          id: "paseo-retained-panel-sim",
          style: {
            display: "flex",
            flexDirection: "column",
            flex: 1,
            width: "100%",
            height: "100%",
            minWidth: 0,
            minHeight: 0,
          },
        },
        React.createElement(
          pluginClientHost.PluginTranslationProvider,
          { runtime: translationRuntime },
          React.createElement(
            pluginClientHost.PluginClientStateProvider,
            { source: clientStateSource },
            React.createElement(
              pluginClientHost.PluginRpcProvider,
              { invoke: pluginRpcInvoke, subscribe: pluginRpcSubscribe },
              React.createElement(E2EPanelHost, { PanelComponent: registeredPanel.Component }),
            ),
          ),
        ),
      ),
    );
    E2E.mounted = true;
  } catch (err) {
    E2E.mountError = err instanceof Error ? (err.stack || err.message) : String(err);
    console.error("[E2E mount error]", E2E.mountError);
  }
})();
`;
}

/**
 * Private CDP client communicating over Chromium's anonymous --remote-debugging-pipe
 * (NUL-delimited JSON-RPC on fd 3 write / fd 4 read — zero localhost TCP port!).
 */
function createCdpPipeClient(pipeWrite, pipeRead) {
  let nextId = 1;
  let pageSessionId = null;
  let closed = false;
  let rxBuf = Buffer.alloc(0);
  const pending = new Map();
  const consoleLogs = [];
  const pageExceptions = [];

  function handleMessage(msg) {
    if (typeof msg.id === "number") {
      const req = pending.get(msg.id);
      if (req) {
        pending.delete(msg.id);
        if (msg.error) {
          req.reject(
            new Error(`CDP ${req.method} error: ${msg.error.message || JSON.stringify(msg.error)}`),
          );
        } else {
          req.resolve(msg.result);
        }
      }
      return;
    }
    if (msg.method === "Runtime.consoleAPICalled") {
      const text = (msg.params?.args || [])
        .map((arg) => arg.value ?? arg.description ?? "")
        .join(" ");
      consoleLogs.push(`[${msg.params?.type || "log"}] ${text}`);
      if (consoleLogs.length > 80) consoleLogs.shift();
    } else if (msg.method === "Runtime.exceptionThrown") {
      const details = msg.params?.exceptionDetails;
      const desc =
        details?.exception?.description || details?.text || JSON.stringify(details);
      pageExceptions.push(desc);
    }
  }

  pipeRead.on("data", (chunk) => {
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, bufChunk]) : bufChunk;
    let nulIdx;
    while ((nulIdx = rxBuf.indexOf(0)) !== -1) {
      const raw = rxBuf.subarray(0, nulIdx).toString("utf8");
      rxBuf = rxBuf.subarray(nulIdx + 1);
      if (!raw) continue;
      try {
        handleMessage(JSON.parse(raw));
      } catch {
        // ignore malformed partial frame
      }
    }
  });

  const failPending = (reason) => {
    closed = true;
    for (const req of pending.values()) {
      req.reject(new Error(`CDP pipe closed while awaiting ${req.method}: ${reason}`));
    }
    pending.clear();
  };

  pipeRead.on("close", () => failPending("fd 4 EOF"));
  pipeRead.on("error", (err) => failPending(err.message));
  pipeWrite.on("error", (err) => failPending(err.message));

  function sendRaw(method, params = {}, sessionId = undefined) {
    if (closed) {
      return Promise.reject(new Error(`CDP pipe is closed (cannot send ${method})`));
    }
    const id = nextId++;
    const payload = sessionId
      ? { id, sessionId, method, params }
      : { id, method, params };
    const promise = new Promise((resolve, reject) => {
      pending.set(id, { method, resolve, reject });
    });
    const framed = Buffer.concat([
      Buffer.from(JSON.stringify(payload), "utf8"),
      Buffer.from([0]),
    ]);
    pipeWrite.write(framed);
    return withTimeout(promise, 30_000, `CDP ${method}`);
  }

  function sendBrowser(method, params = {}) {
    return sendRaw(method, params, undefined);
  }

  function sendPage(method, params = {}) {
    if (!pageSessionId) {
      return Promise.reject(new Error(`CDP page session not attached before ${method}`));
    }
    return sendRaw(method, params, pageSessionId);
  }

  async function attachToPageTarget() {
    const { targetInfos } = await sendBrowser("Target.getTargets");
    let pageTarget = (targetInfos || []).find((t) => t.type === "page");
    if (!pageTarget) {
      const created = await sendBrowser("Target.createTarget", { url: "about:blank" });
      pageTarget = { targetId: created.targetId };
    }
    const attached = await sendBrowser("Target.attachToTarget", {
      targetId: pageTarget.targetId,
      flatten: true,
    });
    pageSessionId = attached.sessionId;
    return pageSessionId;
  }

  async function evaluate(expression) {
    const res = await sendPage("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        JSON.stringify(res.exceptionDetails);
      throw new Error(`Browser evaluate failed: ${desc}`);
    }
    return res?.result?.value;
  }

  return {
    sendBrowser,
    sendPage,
    attachToPageTarget,
    evaluate,
    consoleLogs,
    pageExceptions,
    close() {
      closed = true;
      try {
        pipeWrite.end();
      } catch {
        // ignore
      }
      try {
        pipeRead.destroy();
      } catch {
        // ignore
      }
    },
  };
}

async function waitFor(label, timeoutMs, predicate, describeOnTimeout) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(100);
  }
  const extra = describeOnTimeout ? await describeOnTimeout().catch(() => "") : "";
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${label}${lastError ? ` (lastError=${lastError.message})` : ""}${extra ? `\nDiagnostics: ${extra}` : ""}`,
  );
}

async function typeTerminalCommandViaCdp(cdp, command) {
  const target = await cdp.evaluate(`(() => {
    const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
    const visibleSurface = surfaces.find((el) => {
      let cur = el;
      while (cur && cur !== document.body) {
        const cs = window.getComputedStyle(cur);
        if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
        cur = cur.parentElement;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 10 && rect.height > 10;
    });
    if (!visibleSurface) return null;
    const canvas = visibleSurface.querySelector("canvas");
    const textarea = visibleSurface.querySelector("textarea.ghostty-ime-input, textarea");
    const rect = (canvas || visibleSurface).getBoundingClientRect();
    if (textarea) textarea.focus();
    return {
      cx: Math.round(rect.left + rect.width / 2),
      cy: Math.round(rect.top + rect.height / 2),
      hasCanvas: Boolean(canvas),
      hasTextarea: Boolean(textarea),
    };
  })()`);

  if (!target || !target.hasCanvas) {
    throw new Error(
      `Could not locate visible terminal surface canvas before typing (got ${JSON.stringify(target)})`,
    );
  }

  await cdp.sendPage("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: target.cx,
    y: target.cy,
    button: "left",
    clickCount: 1,
  });
  await cdp.sendPage("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: target.cx,
    y: target.cy,
    button: "left",
    clickCount: 1,
  });
  await sleep(50);

  await cdp.evaluate(`(() => {
    const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
    const visibleSurface = surfaces.find((el) => {
      let cur = el;
      while (cur && cur !== document.body) {
        const cs = window.getComputedStyle(cur);
        if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
        cur = cur.parentElement;
      }
      return true;
    });
    const textarea = visibleSurface?.querySelector("textarea.ghostty-ime-input, textarea");
    if (textarea && document.activeElement !== textarea) textarea.focus();
    return document.activeElement?.tagName || "";
  })()`);

  for (const ch of command) {
    if (ch === "\n") {
      await cdp.sendPage("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        text: "\r",
        unmodifiedText: "\r",
      });
      await cdp.sendPage("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
    } else {
      let code;
      let vk;
      if (ch >= "a" && ch <= "z") {
        code = `Key${ch.toUpperCase()}`;
        vk = ch.toUpperCase().charCodeAt(0);
      } else if (ch >= "A" && ch <= "Z") {
        code = `Key${ch}`;
        vk = ch.charCodeAt(0);
      } else if (ch >= "0" && ch <= "9") {
        code = `Digit${ch}`;
        vk = ch.charCodeAt(0);
      } else if (ch === " ") {
        code = "Space";
        vk = 32;
      } else if (ch === "-") {
        code = "Minus";
        vk = 189;
      } else if (ch === ".") {
        code = "Period";
        vk = 190;
      } else if (ch === ";") {
        code = "Semicolon";
        vk = 186;
      }
      await cdp.sendPage("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: ch,
        ...(code ? { code } : {}),
        ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
        text: ch,
        unmodifiedText: ch,
      });
      await cdp.sendPage("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: ch,
        ...(code ? { code } : {}),
        ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
      });
    }
  }
}

/**
 * Verifies that each marker exists in REAL restty@0.3.0's libghostty-vt WASM terminal grid
 * using the compiled panel's real Find button and restty's real built-in WASM search bar
 * (.restty-pane-search / .restty-pane-search-input / .restty-pane-search-status)
 * with zero pre-callback payload spying.
 */
async function assertMarkersInResttyWasmFind(cdp, markers, getDiagnostics) {
  const findVisibleSearchExpr = `(() => {
    const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
    const vis = surfaces.find((el) => {
      let cur = el;
      while (cur && cur !== document.body) {
        const cs = window.getComputedStyle(cur);
        if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
        cur = cur.parentElement;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 10 && rect.height > 10;
    });
    if (!vis) return null;
    const root = vis.querySelector(".restty-pane-search");
    const input = root?.querySelector("input.restty-pane-search-input") || vis.querySelector('input:not([type="hidden"])');
    const status = root?.querySelector(".restty-pane-search-status") || null;
    if (!root || !input) return null;
    return {
      open: root.dataset.open === "1",
      inputValue: input.value,
      statusText: (status?.textContent || "").trim(),
      statusActive: status?.dataset.active || "",
      statusComplete: status?.dataset.complete || "",
    };
  })()`;

  const openFindBar = async () => {
    const existing = await cdp.evaluate(findVisibleSearchExpr);
    if (existing?.open) return;

    const clicked = await cdp.evaluate(`(() => {
      const buttons = Array.from(document.querySelectorAll("button"));
      const btn = buttons.find((b) => {
        const aria = (b.getAttribute("aria-label") || "").trim();
        const txt = (b.textContent || "").trim();
        return aria === "Find" || txt === "Find";
      });
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    if (!clicked) {
      // Minimal mode (default): top toolbar is hidden, so open restty's built-in WASM search bar
      // via real keyboard shortcut (Ctrl+F on Linux/Windows, Cmd+F on macOS) with terminal IME focused.
      const shortcutMeta = await cdp.evaluate(`(() => {
        const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
        const vis = surfaces.find((el) => {
          let cur = el;
          while (cur && cur !== document.body) {
            const cs = window.getComputedStyle(cur);
            if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
            cur = cur.parentElement;
          }
          const rect = el.getBoundingClientRect();
          return rect.width > 10 && rect.height > 10;
        });
        const textarea = vis?.querySelector("textarea.ghostty-ime-input, textarea");
        if (textarea) textarea.focus();
        return {
          focused: Boolean(textarea),
          isMac: typeof navigator !== "undefined" && /mac/i.test(navigator.platform || ""),
        };
      })()`);
      if (!shortcutMeta?.focused) {
        throw new Error(`Could not click Find button or focus terminal IME for Find shortcut\nDiagnostics: ${await getDiagnostics()}`);
      }
      // CDP modifiers bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8.
      // macOS: Cmd+F (4); Linux/Windows: Ctrl+Shift+F (2 | 8) so bare Ctrl+F stays free for shell!
      const modifiers = shortcutMeta.isMac ? 4 : 2 | 8;
      const keyChar = shortcutMeta.isMac ? "f" : "F";
      await cdp.sendPage("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: keyChar,
        code: "KeyF",
        modifiers,
        windowsVirtualKeyCode: 70,
        nativeVirtualKeyCode: 70,
      });
      await cdp.sendPage("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: keyChar,
        code: "KeyF",
        modifiers,
        windowsVirtualKeyCode: 70,
        nativeVirtualKeyCode: 70,
      });
    }

    await waitFor(
      "restty WASM Find search bar (.restty-pane-search[data-open='1']) to open",
      5_000,
      async () => {
        const state = await cdp.evaluate(findVisibleSearchExpr);
        return state?.open ? state : null;
      },
      getDiagnostics,
    );
  };

  const dispatchSearchKey = async (key, code, vk) => {
    await cdp.sendPage("Input.dispatchKeyEvent", {
      type: "keyDown",
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
    await cdp.sendPage("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
  };

  const closeFindBar = async () => {
    await cdp.evaluate(`(() => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const vis = surfaces.find((el) => {
        let cur = el;
        while (cur && cur !== document.body) {
          const cs = window.getComputedStyle(cur);
          if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
          cur = cur.parentElement;
        }
        return true;
      });
      const root = vis?.querySelector(".restty-pane-search");
      const clearBtn = Array.from(root?.querySelectorAll("button.restty-pane-search-button") || []).find(
        (b) => (b.textContent || "").trim() === "Clear",
      );
      if (clearBtn && !clearBtn.disabled) clearBtn.click();
      const input = root?.querySelector("input.restty-pane-search-input");
      if (input) input.focus();
    })()`);
    await dispatchSearchKey("Escape", "Escape", 27);
    await sleep(50);
  };

  await openFindBar();
  try {
    for (const marker of markers) {
      const setQueryViaInput = async (useInsertText) => {
        await cdp.evaluate(`(() => {
          const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
          const vis = surfaces.find((el) => {
            let cur = el;
            while (cur && cur !== document.body) {
              const cs = window.getComputedStyle(cur);
              if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
              cur = cur.parentElement;
            }
            return true;
          });
          const input = vis?.querySelector("input.restty-pane-search-input");
          if (!input) throw new Error("restty search input (.restty-pane-search-input) disappeared");
          input.focus();
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
          if (setter) setter.call(input, "");
          else input.value = "";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        if (useInsertText) {
          await cdp.sendPage("Input.insertText", { text: marker });
        }
      };

      await setQueryViaInput(true);
      let lastRescanAt = Date.now();
      let enterPressedForSelection = false;

      await waitFor(
        `restty WASM Find UI match "1/1" for marker ${JSON.stringify(marker)}`,
        STEP_TIMEOUT_MS,
        async () => {
          const state = await cdp.evaluate(findVisibleSearchExpr);
          if (!state || !state.open) return null;
          if (state.statusComplete === "1" && state.statusText === "1/1") {
            return state;
          }
          if (state.statusComplete === "1" && state.statusText === "1" && !enterPressedForSelection) {
            enterPressedForSelection = true;
            await cdp.evaluate(`(() => {
              const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
              const vis = surfaces.find((el) => {
                let cur = el;
                while (cur && cur !== document.body) {
                  const cs = window.getComputedStyle(cur);
                  if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
                  cur = cur.parentElement;
                }
                return true;
              });
              const input = vis?.querySelector("input.restty-pane-search-input");
              if (input) input.focus();
            })()`);
            await dispatchSearchKey("Enter", "Enter", 13);
            return null;
          }
          if (state.statusComplete === "1" && state.statusText === "0" && Date.now() - lastRescanAt >= 250) {
            lastRescanAt = Date.now();
            enterPressedForSelection = false;
            await setQueryViaInput(true);
          }
          return null;
        },
        async () => {
          const searchState = await cdp.evaluate(findVisibleSearchExpr).catch(() => null);
          return `searchState=${JSON.stringify(searchState)}\n${await getDiagnostics()}`;
        },
      );
    }
  } finally {
    await closeFindBar();
  }
}

/**
 * Node-side WebSocket security self-test helper (R7-M3 + R8-L1).
 */
async function runWsSecuritySelfTests(NodeWebSocket, wsUrl, bridgeToken) {
  const openRawWs = () =>
    withTimeout(
      new Promise((resolve, reject) => {
        const ws = new NodeWebSocket(wsUrl);
        ws.once("open", () => resolve(ws));
        ws.once("error", reject);
      }),
      5_000,
      "WS security test connect",
    );

  const expectRejectedHello = async (helloPayload, expectedReason) => {
    const ws = await openRawWs();
    try {
      const result = await withTimeout(
        new Promise((resolve, reject) => {
          let rejectedMsg = null;
          ws.on("message", (data, isBinary) => {
            if (!isBinary) {
              try {
                const parsed = JSON.parse(data.toString("utf8"));
                if (parsed.type === "hello.rejected") rejectedMsg = parsed;
              } catch {
                // ignore
              }
            }
          });
          ws.once("close", (code) => resolve({ code, rejectedMsg }));
          ws.once("error", reject);
          ws.send(JSON.stringify(helloPayload));
        }),
        5_000,
        `WS hello.rejected (${expectedReason})`,
      );
      if (
        result.code !== 4001 ||
        result.rejectedMsg?.type !== "hello.rejected" ||
        result.rejectedMsg?.reason !== expectedReason ||
        !Array.isArray(result.rejectedMsg?.accepts) ||
        !result.rejectedMsg.accepts.includes("password")
      ) {
        throw new Error(
          `Expected WS hello.rejected (${expectedReason}) + close 4001, got ${JSON.stringify(result)}`,
        );
      }
    } finally {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  };

  // (a) Unauthenticated hello -> hello.rejected (password_required) + close 4001
  await expectRejectedHello(
    { type: "hello", clientId: "sec-unauth", clientType: "browser", protocolVersion: 1 },
    "password_required",
  );

  // (b) Wrong token hello -> hello.rejected (incorrect_password) + close 4001
  await expectRejectedHello(
    {
      type: "hello",
      clientId: "sec-wrong",
      clientType: "browser",
      protocolVersion: 1,
      auth: { kind: "localCredential", token: "0".repeat(bridgeToken.length) },
    },
    "incorrect_password",
  );

  // (c) Authenticated disallowed RPC method -> rpc_error (access_denied)
  // (d) Authenticated >512 KiB inbound WS frame -> close 1009 (Message Too Big)
  const ws = await openRawWs();
  try {
    const serverInfoPromise = withTimeout(
      new Promise((resolve, reject) => {
        const onMsg = (data, isBinary) => {
          if (isBinary) return;
          const parsed = JSON.parse(data.toString("utf8"));
          if (parsed.type === "session" && parsed.message?.payload?.status === "server_info") {
            ws.off("message", onMsg);
            resolve(parsed);
          }
        };
        ws.on("message", onMsg);
        ws.once("error", reject);
      }),
      5_000,
      "WS security test server_info",
    );
    ws.send(
      JSON.stringify({
        type: "hello",
        clientId: "sec-auth",
        clientType: "browser",
        protocolVersion: 1,
        auth: { kind: "localCredential", token: bridgeToken },
      }),
    );
    await serverInfoPromise;

    const disallowedReqId = randomUUID();
    const disallowedErrPromise = withTimeout(
      new Promise((resolve, reject) => {
        const onMsg = (data, isBinary) => {
          if (isBinary) return;
          const parsed = JSON.parse(data.toString("utf8"));
          if (
            parsed.type === "session" &&
            parsed.message?.type === "rpc_error" &&
            parsed.message?.payload?.requestId === disallowedReqId
          ) {
            ws.off("message", onMsg);
            resolve(parsed.message.payload);
          }
        };
        ws.on("message", onMsg);
        ws.once("error", reject);
      }),
      5_000,
      "WS security test access_denied rpc_error",
    );
    ws.send(
      JSON.stringify({
        type: "session",
        message: {
          type: "plugin.rpc.invoke.request",
          requestId: disallowedReqId,
          pluginId: EXPECTED_PLUGIN_ID,
          method: "paseo.settings.write",
          input: {},
        },
      }),
    );
    const disallowedPayload = await disallowedErrPromise;
    if (disallowedPayload.code !== "access_denied") {
      throw new Error(
        `Expected disallowed RPC method to return rpc_error code="access_denied", got ${JSON.stringify(disallowedPayload)}`,
      );
    }

    const oversizedCloseCode = await withTimeout(
      new Promise((resolve) => {
        ws.once("close", (code) => resolve(code));
        ws.once("error", () => {});
        ws.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "plugin.rpc.invoke.request",
              requestId: randomUUID(),
              pluginId: EXPECTED_PLUGIN_ID,
              method: "ghostty.session.write",
              input: { sessionId: "x", data: "A".repeat(MAX_WS_INBOUND_BYTES + 1024) },
            },
          }),
        );
      }),
      5_000,
      "WS security test oversized frame close 1009",
    );
    if (oversizedCloseCode !== 1009) {
      throw new Error(
        `Expected >${MAX_WS_INBOUND_BYTES} B inbound WS frame to close with 1009, got ${oversizedCloseCode}`,
      );
    }
  } finally {
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
}

async function main() {
  console.log(`=== Paseo Ghostty Terminal Real Headless Browser E2E (target=${TARGET_DIR}) ===`);

  if (process.platform === "win32") {
    pass("Headless Chromium browser E2E skipped on win32");
    return;
  }

  const chromePath = findChromeBinary();
  const req = createRequire(import.meta.url);
  const serverEntry = req.resolve("@getpaseo/server");
  const pluginsDir = path.join(path.dirname(serverEntry), "plugins");
  const { WebSocketServer, WebSocket: NodeWebSocket } = req("ws");

  const { compileDirectoryPlugin } = await import(
    pathToFileURL(path.join(pluginsDir, "compiler-build.js")).href
  );
  const { loadEsbuild } = await import(
    pathToFileURL(path.join(pluginsDir, "compiler-esbuild.js")).href
  );
  const {
    PluginFrameOpcode,
    encodePluginEventFrame,
    encodePluginOutputFrame,
    decodePluginFrame,
  } = await import(pathToFileURL(req.resolve("@getpaseo/protocol/binary-frames/plugin")).href);

  // 1. Compile REAL production clientBundle & serverBundle for target directory.
  const compiled = await compileDirectoryPlugin(TARGET_DIR, PASEO_VERSION);
  const { manifest, clientBundle, serverBundle } = compiled;
  if (manifest?.id !== EXPECTED_PLUGIN_ID || !clientBundle || !serverBundle) {
    throw new Error(`compileDirectoryPlugin produced unexpected output for ${TARGET_DIR}`);
  }

  // 2. Bundle React 19 + ReactDOM + zod + REAL Paseo 0.18.2 client SDK, host providers, and DaemonClient
  //    in a SINGLE esbuild invocation so React and PluginRpcContext are singletons.
  const esbuild = loadEsbuild();
  const hostRuntimeBuild = await esbuild.build({
    stdin: {
      contents: [
        'import * as React from "react";',
        'import * as ReactDOMClient from "react-dom/client";',
        'import * as ReactJsxRuntime from "react/jsx-runtime";',
        'import * as zod from "zod";',
        'import * as pluginShared from "@getpaseo/plugin";',
        'import * as pluginClient from "@getpaseo/plugin/client";',
        'import * as pluginClientHost from "@getpaseo/plugin/client/host";',
        'import { DaemonClient } from "@getpaseo/client/internal/daemon-client";',
        'window.__PASEO_HOST_DEPS__ = { React, ReactDOMClient, ReactJsxRuntime, zod, pluginShared, pluginClient, pluginClientHost, DaemonClient };',
      ].join("\n"),
      resolveDir: REPO_ROOT,
      loader: "js",
    },
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    define: {
      "process.env.NODE_ENV": '"development"',
    },
    write: false,
  });
  const hostRuntimeJs = hostRuntimeBuild.outputFiles[0].text;

  // 3. Fork Paseo's ACTUAL plugin-process.js subprocess with compiled serverBundle.
  const workerPath = fs.realpathSync(path.join(pluginsDir, "plugin-process.js"));
  const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-browser-e2e-settings-"));
  const chromeProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-browser-e2e-chrome-"));
  const tmpWorkspaceDir = fs.realpathSync(os.tmpdir());

  const child = fork(workerPath, [], {
    serialization: "advanced",
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });

  let workerStderr = "";
  child.stderr?.on("data", (chunk) => {
    workerStderr = (workerStderr + chunk.toString("utf8")).slice(-4096);
  });

  const pendingRequests = new Map();
  const subscriptionListeners = new Map();
  let resolveWorkerReady;
  let rejectWorkerReady;
  const workerReadyPromise = new Promise((resolve, reject) => {
    resolveWorkerReady = resolve;
    rejectWorkerReady = reject;
  });
  const workerClosePromise = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  function sendSession(message) {
    if (!child.connected) return;
    child.send({
      type: "paseo_frame",
      isBinary: false,
      data: JSON.stringify({ type: "session", message }),
    });
  }

  child.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "paseo_frame" && !msg.isBinary && typeof msg.data === "string") {
      let frame;
      try {
        frame = JSON.parse(msg.data);
      } catch {
        return;
      }
      if (frame.type === "hello") {
        sendSession({
          type: "status",
          payload: {
            status: "server_info",
            serverId: "browser-e2e",
            version: PASEO_VERSION,
            features: { ownedSubscriptions: true, pluginSubscriptions: true },
          },
        });
      } else if (frame.type === "session" && frame.message?.type === "fetch_workspaces_request") {
        sendSession({
          type: "fetch_workspaces_response",
          payload: {
            requestId: frame.message.requestId,
            entries: [
              {
                id: "ws-browser-e2e",
                projectId: "proj-browser-e2e",
                projectDisplayName: "Browser E2E",
                projectRootPath: tmpWorkspaceDir,
                workspaceDirectory: tmpWorkspaceDir,
                projectKind: "directory",
                workspaceKind: "directory",
                name: "browser-e2e",
                status: "done",
                activityAt: null,
                scripts: [],
                gitRuntime: null,
                githubRuntime: null,
              },
            ],
            pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
          },
        });
      } else if (frame.type === "session" && frame.message?.type === "get_daemon_config_request") {
        sendSession({
          type: "get_daemon_config_response",
          payload: {
            requestId: frame.message.requestId,
            config: {
              mcp: { enabled: false, injectIntoAgents: false },
              browserTools: { enabled: false },
              providers: {},
              metadataGeneration: { providers: [] },
              autoArchiveAfterMerge: false,
              enableTerminalAgentHooks: false,
              appendSystemPrompt: "",
              terminalProfiles: [
                {
                  id: "claude-limited",
                  name: "Claude Limited",
                  command: "/bin/sh",
                  args: [],
                },
                {
                  id: "codex-limited",
                  name: "Codex Limited",
                  command: "/bin/sh",
                  args: [],
                },
              ],
            },
          },
        });
      }
      return;
    }
    if (msg.type === "ready") {
      resolveWorkerReady(msg);
      return;
    }
    if (msg.type === "fatal") {
      const err = new Error(`Paseo plugin worker fatal: ${msg.error}`);
      rejectWorkerReady(err);
      for (const reqEntry of pendingRequests.values()) reqEntry.reject(err);
      pendingRequests.clear();
      return;
    }
    if (msg.type === "result" && typeof msg.requestId === "string") {
      const pending = pendingRequests.get(msg.requestId);
      if (pending) {
        pendingRequests.delete(msg.requestId);
        pending.resolve(msg.output);
      }
      return;
    }
    if (msg.type === "error" && typeof msg.requestId === "string") {
      const pending = pendingRequests.get(msg.requestId);
      if (pending) {
        pendingRequests.delete(msg.requestId);
        pending.reject(new Error(msg.error || "Unknown plugin worker RPC error"));
      }
      return;
    }
    if (msg.type === "subscription.event" && typeof msg.subscriptionId === "string") {
      const listener = subscriptionListeners.get(msg.subscriptionId);
      if (listener) listener.onEvent(msg.event);
      return;
    }
    if (msg.type === "subscription.closed" && typeof msg.subscriptionId === "string") {
      const listener = subscriptionListeners.get(msg.subscriptionId);
      if (listener) {
        subscriptionListeners.delete(msg.subscriptionId);
        listener.onClosed(msg.error);
      }
    }
  });

  child.once("exit", (code, signal) => {
    const err = new Error(
      `Paseo plugin worker exited unexpectedly (code=${code}, signal=${signal}, stderr=${workerStderr.trim()})`,
    );
    rejectWorkerReady(err);
    for (const reqEntry of pendingRequests.values()) reqEntry.reject(err);
    pendingRequests.clear();
  });

  function invokeWorkerRpc(method, input) {
    const requestId = randomUUID();
    const promise = new Promise((resolve, reject) => {
      pendingRequests.set(requestId, { resolve, reject });
    });
    child.send({ type: "invoke", requestId, method, input });
    return withTimeout(promise, WORKER_TIMEOUT_MS, `worker RPC ${method}`);
  }

  async function openWorkerSubscription(method, input, handlers) {
    const requestId = randomUUID();
    const subscriptionId = randomUUID();
    subscriptionListeners.set(subscriptionId, {
      onEvent: handlers.onEvent,
      onClosed: handlers.onClosed ?? (() => {}),
    });
    const ackPromise = new Promise((resolve, reject) => {
      pendingRequests.set(requestId, { resolve, reject });
    });
    child.send({ type: "subscribe", requestId, subscriptionId, method, input });
    try {
      await withTimeout(ackPromise, WORKER_TIMEOUT_MS, `worker subscribe ${method}`);
    } catch (err) {
      subscriptionListeners.delete(subscriptionId);
      throw err;
    }
    return {
      subscriptionId,
      unsubscribe() {
        subscriptionListeners.delete(subscriptionId);
        if (child.connected) {
          child.send({ type: "unsubscribe", subscriptionId });
        }
      },
    };
  }

  let httpServer = null;
  let wss = null;
  let chromeProc = null;
  let cdp = null;

  // Per-run random 256-bit capability token injected privately via CDP (never in HTML/URLs).
  const bridgeToken = randomBytes(32).toString("hex");
  const expectedTokenBuf = Buffer.from(bridgeToken, "utf8");

  function isAuthorizedToken(providedToken) {
    if (typeof providedToken !== "string") return false;
    const providedBuf = Buffer.from(providedToken, "utf8");
    if (providedBuf.length !== expectedTokenBuf.length) return false;
    return timingSafeEqual(providedBuf, expectedTokenBuf);
  }

  let wsConnectionCount = 0;
  let activeBrowserWs = null;
  let binaryOutputFrameCount = 0;
  let binaryEventFrameCount = 0;
  let binaryInputFrameCount = 0;
  let rawBinaryInboundCount = 0;
  const rawBinaryInboundDetails = [];
  let chunkedFontReadCount = 0;
  let fontReadRpcCount = 0;
  let fontStatRpcCount = 0;
  const binaryOutputFrames = [];
  const createdSessionIds = [];
  const closedSessionIds = [];
  const writeSessionIds = [];
  const resizeRpcCalls = [];
  const ackInitialCalls = [];
  const confirmHandoverCalls = [];
  const launchSubEmitters = new Set();
  let e2ePendingTakeover = null;
  let e2eOverrideCffMFont = null;
  let e2eCffMFontReads = 0;
  let e2ePostCffRestoreLists = 0;
  let e2eTrackPostCffRestore = false;
  const listedFontsById = new Map();
  const chunkedFontStateById = new Map();
  const loadedFonts = [];
  const uploadedAttachments = [];
  const offsetGapEvents = [];
  const continueSubEvents = [];
  const faultState = {
    rejectNextOutputSub: false,
    excludeSessionId: null,
    triggeredCount: 0,
  };

  function sendWsJson(ws, payload) {
    if (ws.readyState === NodeWebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function sendWsSessionMsg(ws, message) {
    sendWsJson(ws, { type: "session", message });
  }

  function sendWsRpcError(ws, requestId, requestType, error, code = "handler_error") {
    sendWsSessionMsg(ws, {
      type: "rpc_error",
      payload: { requestId, requestType, error, code },
    });
  }

  try {
    child.send({
      type: "initialize",
      pluginId: EXPECTED_PLUGIN_ID,
      bundle: serverBundle,
      appVersion: PASEO_VERSION,
      pluginDirectory: TARGET_DIR,
      settingsDirectory: settingsDir,
    });
    await withTimeout(workerReadyPromise, WORKER_TIMEOUT_MS, "plugin-process ready");

    // 4. Start minimal static HTTP server + REAL Paseo 0.18.2 JSON+binary WebSocket bridge on /ws.
    const bootstrapJs = buildBrowserBootstrapScript(tmpWorkspaceDir);
    const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Paseo Ghostty Terminal Browser E2E</title>
  <style>
    html, body, #root {
      margin: 0;
      padding: 0;
      width: 100vw;
      height: 100vh;
      overflow: hidden;
      background: #111318;
      color: #e6edf3;
      font-family: system-ui, -apple-system, sans-serif;
    }
    #root {
      display: flex;
      flex-direction: column;
    }
  </style>
</head>
<body>
  <div id="root"></div>
  <script src="/host-runtime.js"></script>
  <script src="/bootstrap.js"></script>
</body>
</html>`;

    httpServer = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && reqUrl.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(indexHtml);
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/host-runtime.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(hostRuntimeJs);
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/bootstrap.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(bootstrapJs);
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/client-bundle.js") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(clientBundle);
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
    });

    wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_INBOUND_BYTES });

    httpServer.on("upgrade", (req, socket, head) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (reqUrl.pathname !== "/ws") {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    });

    const handlePluginInvoke = async (ws, requestId, pluginId, method, input) => {
      if (pluginId !== EXPECTED_PLUGIN_ID || typeof method !== "string" || !ALLOWED_RPC_METHODS.has(method)) {
        sendWsRpcError(
          ws,
          requestId,
          "plugin.rpc.invoke.request",
          `Disallowed RPC method: ${String(pluginId)}.${String(method)}`,
          "access_denied",
        );
        return;
      }
      try {
        let output;
        if (
          method === "ghostty.launch.claim" &&
          e2ePendingTakeover &&
          !e2ePendingTakeover.settled &&
          input?.workspaceId === e2ePendingTakeover.event.workspaceId &&
          (!input?.requestId || input.requestId === e2ePendingTakeover.event.requestId) &&
          !(Array.isArray(input?.excludeRequestIds) && input.excludeRequestIds.includes(e2ePendingTakeover.event.requestId))
        ) {
          if (!e2ePendingTakeover.claimId) {
            e2ePendingTakeover.claimId = `e2e-claim-${randomUUID()}`;
            output = {
              launch: e2ePendingTakeover.event,
              claimId: e2ePendingTakeover.claimId,
              hasActiveLeasedForWorkspace: false,
            };
          } else {
            output = {
              launch: null,
              claimId: null,
              hasActiveLeasedForWorkspace: true,
            };
          }
        } else if (
          method === "ghostty.launch.ack" &&
          e2ePendingTakeover &&
          input?.workspaceId === e2ePendingTakeover.event.workspaceId &&
          input?.requestId === e2ePendingTakeover.event.requestId
        ) {
          const matchedClaim = Boolean(
            e2ePendingTakeover.claimId && input?.claimId === e2ePendingTakeover.claimId,
          );
          if (matchedClaim) {
            e2ePendingTakeover.acks.push({
              outcome: input.outcome,
              claimId: input.claimId,
              ownerPanelId: input.ownerPanelId ?? null,
            });
            if (input.outcome === "confirm") {
              e2ePendingTakeover.confirmed = true;
            } else if (input.outcome === "attached") {
              e2ePendingTakeover.settled = true;
            } else if (input.outcome === "release") {
              e2ePendingTakeover.claimId = null;
              e2ePendingTakeover.confirmed = false;
            }
            output = { ok: true };
          } else {
            output = { ok: false };
          }
        } else if (
          method === "ghostty.fonts.list" &&
          e2eOverrideCffMFont &&
          input?.preferredFamily === "E2ECffMono"
        ) {
          output = {
            fonts: [
              {
                id: "e2e-otto-cff-m",
                name: "E2ECffMono",
                kind: "primary",
                bytes: e2eOverrideCffMFont.byteLength,
                revision: "e2e-otto-cff-m-v1",
                faceIndex: 0,
                faceName: "E2ECffMono",
                weight: 400,
                sourceFormat: "sfnt",
                chunkedRecommended: false,
                metrics: { unitsPerEm: 2048, ascent: 1600, descent: -448, lineGap: 0 },
              },
            ],
            diagnostics: [],
          };
        } else if (
          method === "ghostty.fonts.read" &&
          e2eOverrideCffMFont &&
          input?.id === "e2e-otto-cff-m"
        ) {
          e2eCffMFontReads += 1;
          output = e2eOverrideCffMFont;
        } else {
          output = await invokeWorkerRpc(method, input);
          if (
            method === "ghostty.fonts.list" &&
            e2eTrackPostCffRestore &&
            input?.preferredFamily !== "E2ECffMono"
          ) {
            e2ePostCffRestoreLists += 1;
          }
        }
        if (method === "ghostty.session.create" && output?.sessionId) {
          createdSessionIds.push(output.sessionId);
        } else if (method === "ghostty.session.close" && input?.sessionId) {
          closedSessionIds.push(input.sessionId);
        } else if (method === "ghostty.session.write" && input?.sessionId) {
          writeSessionIds.push({ sessionId: input.sessionId, data: input.data, replyId: input.replyId ?? null });
        } else if (method === "ghostty.session.resize" && input?.sessionId) {
          resizeRpcCalls.push({
            sessionId: input.sessionId,
            cols: input.cols,
            rows: input.rows,
            ok: Boolean(output?.ok),
          });
        } else if (method === "ghostty.session.ack-initial" && input?.sessionId) {
          ackInitialCalls.push({
            sessionId: input.sessionId,
            streamGeneration: input.streamGeneration,
            appliedOffset: input.appliedOffset,
            ok: Boolean(output?.ok),
          });
        } else if (method === "ghostty.session.confirm-handover" && input?.sessionId) {
          confirmHandoverCalls.push({
            sessionId: input.sessionId,
            ok: Boolean(output?.ok),
            confirmed: Boolean(output?.confirmed),
            reason: output?.reason ?? null,
          });
        } else if (method === "ghostty.fonts.list" && Array.isArray(output?.fonts)) {
          for (const fontDesc of output.fonts) {
            if (fontDesc && typeof fontDesc.id === "string") {
              listedFontsById.set(fontDesc.id, {
                id: fontDesc.id,
                name: fontDesc.name ?? null,
                kind: fontDesc.kind ?? null,
                bytes: fontDesc.bytes ?? null,
                revision: fontDesc.revision ?? null,
              });
            }
          }
        } else if (method === "ghostty.fonts.stat") {
          fontStatRpcCount += 1;
        } else if (
          method === "ghostty.fonts.read" &&
          output instanceof Uint8Array &&
          input?.id !== "e2e-otto-cff-m"
        ) {
          fontReadRpcCount += 1;
          const desc = listedFontsById.get(input?.id);
          loadedFonts.push({
            requestId,
            id: input?.id,
            name: desc?.name ?? null,
            kind: desc?.kind ?? null,
            bytes: output.byteLength,
            magicHex: Buffer.from(output.subarray(0, 4)).toString("hex"),
            chunked: false,
          });
        } else if (method === "ghostty.fonts.read-chunk" && output instanceof Uint8Array) {
          fontReadRpcCount += 1;
          chunkedFontReadCount += 1;
          const fontId = input?.id;
          const desc = listedFontsById.get(fontId);
          let entry = chunkedFontStateById.get(fontId);
          if (!entry || input?.offset === 0) {
            entry = {
              requestId,
              bytes: 0,
              magicHex: Buffer.from(output.subarray(0, 4)).toString("hex"),
              completed: false,
            };
            chunkedFontStateById.set(fontId, entry);
          }
          entry.bytes += output.byteLength;
          const expectedBytes = typeof desc?.bytes === "number" ? desc.bytes : entry.bytes;
          if (!entry.completed && entry.bytes >= expectedBytes) {
            entry.completed = true;
            loadedFonts.push({
              requestId: entry.requestId,
              id: fontId,
              name: desc?.name ?? null,
              kind: desc?.kind ?? null,
              bytes: entry.bytes,
              magicHex: entry.magicHex,
              chunked: true,
            });
          }
        } else if (
          method === "ghostty.attachment.upload-chunk" &&
          output?.ok === true &&
          output?.completed === true &&
          typeof output?.path === "string"
        ) {
          uploadedAttachments.push({
            path: output.path,
            sizeBytes: output.sizeBytes ?? 0,
          });
        }

        if (ws.readyState !== NodeWebSocket.OPEN) return;
        if (output instanceof Uint8Array) {
          binaryOutputFrameCount += 1;
          const wireFrame = encodePluginOutputFrame(requestId, output);
          const decodedWire = decodePluginFrame(wireFrame);
          if (
            !decodedWire ||
            decodedWire.opcode !== PluginFrameOpcode.Output ||
            decodedWire.requestId !== requestId ||
            decodedWire.payload.byteLength !== output.byteLength
          ) {
            throw new Error(
              `Binary 0x21 Output frame encoding verification failed for requestId=${requestId} method=${method}`,
            );
          }
          const desc =
            method === "ghostty.fonts.read" || method === "ghostty.fonts.read-chunk"
              ? listedFontsById.get(input?.id)
              : null;
          binaryOutputFrames.push({
            requestId: decodedWire.requestId,
            opcode: decodedWire.opcode,
            method,
            id: input?.id ?? null,
            name: desc?.name ?? null,
            bytes: decodedWire.payload.byteLength,
            magicHex: Buffer.from(decodedWire.payload.subarray(0, 4)).toString("hex"),
          });
          ws.send(wireFrame);
        } else {
          sendWsSessionMsg(ws, {
            type: "plugin.rpc.invoke.response",
            payload: { requestId, output },
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sendWsRpcError(ws, requestId, "plugin.rpc.invoke.request", `Request failed: ${message}`, "handler_error");
      }
    };

    wss.on("connection", (ws) => {
      let authenticated = false;
      let isBrowserClient = false;
      const connSubs = new Map();

      // Prevent unhandled socket/maxPayload RangeError crashes during security tests.
      ws.on("error", () => {});

      const cleanupConnSubs = () => {
        for (const subEntry of connSubs.values()) {
          subEntry.cleanup();
        }
        connSubs.clear();
        if (activeBrowserWs === ws) {
          activeBrowserWs = null;
        }
      };
      ws.on("close", cleanupConnSubs);

      ws.on("message", async (rawData, isBinary) => {
        try {
          if (isBinary) {
            if (!authenticated) {
              sendWsJson(ws, {
                type: "hello.rejected",
                reason: "password_required",
                accepts: ["password"],
              });
              ws.close(4001, "Password required");
              return;
            }
            const bytes =
              rawData instanceof Uint8Array
                ? rawData
                : Array.isArray(rawData)
                  ? Buffer.concat(rawData)
                  : new Uint8Array(rawData);
            rawBinaryInboundCount += 1;
            const frame = decodePluginFrame(bytes);
            if (rawBinaryInboundDetails.length < 8) {
              rawBinaryInboundDetails.push({
                byteLen: bytes.byteLength,
                firstByte: bytes[0] ?? null,
                opcode: frame?.opcode ?? null,
                method: frame?.method ?? null,
                payloadLen: frame?.payload?.byteLength ?? null,
              });
            }
            if (frame?.opcode === PluginFrameOpcode.Input) {
              binaryInputFrameCount += 1;
              await handlePluginInvoke(
                ws,
                frame.requestId,
                frame.pluginId,
                frame.method,
                new Uint8Array(frame.payload),
              );
            }
            return;
          }

          const envelope = JSON.parse(rawData.toString("utf8"));
          if (envelope.type === "ping") {
            sendWsJson(ws, { type: "pong" });
            return;
          }

          if (envelope.type === "hello") {
            const tokenOk =
              envelope.auth?.kind === "localCredential" &&
              isAuthorizedToken(envelope.auth.token);
            if (!tokenOk) {
              const hasAuth = Boolean(envelope.auth);
              sendWsJson(ws, {
                type: "hello.rejected",
                reason: hasAuth ? "incorrect_password" : "password_required",
                accepts: ["password"],
              });
              ws.close(4001, hasAuth ? "Incorrect password" : "Password required");
              return;
            }
            authenticated = true;
            if (envelope.clientId === "browser-e2e") {
              isBrowserClient = true;
              wsConnectionCount += 1;
              activeBrowserWs = ws;
            }
            sendWsSessionMsg(ws, {
              type: "status",
              payload: {
                status: "server_info",
                protocolVersion: 1,
                serverId: "browser-e2e",
                version: PASEO_VERSION,
                features: { ownedSubscriptions: true, pluginSubscriptions: true },
              },
            });
            return;
          }

          if (!authenticated) {
            sendWsJson(ws, {
              type: "hello.rejected",
              reason: "password_required",
              accepts: ["password"],
            });
            ws.close(4001, "Password required");
            return;
          }

          if (envelope.type !== "session" || !envelope.message || typeof envelope.message !== "object") {
            return;
          }

          const msg = envelope.message;
          if (msg.type === "plugin.rpc.invoke.request") {
            await handlePluginInvoke(ws, msg.requestId, msg.pluginId, msg.method, msg.input);
            return;
          }

          if (msg.type === "plugin.rpc.subscribe.request") {
            const { requestId, pluginId, method, input } = msg;
            if (
              pluginId !== EXPECTED_PLUGIN_ID ||
              typeof method !== "string" ||
              !ALLOWED_SUB_METHODS.has(method)
            ) {
              sendWsRpcError(
                ws,
                requestId,
                msg.type,
                `Disallowed subscription method: ${String(pluginId)}.${String(method)}`,
                "access_denied",
              );
              return;
            }

            // Fault injection for Step B (handover rollback on staging output subscription failure).
            if (
              faultState.rejectNextOutputSub &&
              method === "ghostty.session.output" &&
              input?.sessionId !== faultState.excludeSessionId
            ) {
              faultState.rejectNextOutputSub = false;
              faultState.triggeredCount += 1;
              sendWsRpcError(
                ws,
                requestId,
                msg.type,
                "Request failed: Injected E2E staging output subscription failure",
                "handler_error",
              );
              return;
            }

            let cleaned = false;
            let liveSent = false;
            let workerSub = null;
            let wireSubId = null;
            const bufferedEvents = [];

            const emitSubEvent = (event) => {
              if (cleaned || !wireSubId || ws.readyState !== NodeWebSocket.OPEN) return;
              if (event instanceof Uint8Array) {
                binaryEventFrameCount += 1;
                ws.send(encodePluginEventFrame(wireSubId, event));
              } else {
                sendWsSessionMsg(ws, {
                  type: "plugin.rpc.event",
                  payload: { subscriptionId: wireSubId, event },
                });
              }
            };

            let launchSubEntry = null;
            const cleanup = () => {
              if (cleaned) return;
              cleaned = true;
              if (launchSubEntry) {
                launchSubEmitters.delete(launchSubEntry);
                launchSubEntry = null;
              }
              if (wireSubId) connSubs.delete(wireSubId);
              if (workerSub) {
                workerSub.unsubscribe();
                workerSub = null;
              }
            };

            try {
              workerSub = await openWorkerSubscription(method, input, {
                onEvent(event) {
                  if (cleaned) return;
                  if (!liveSent) {
                    bufferedEvents.push(event);
                    return;
                  }
                  emitSubEvent(event);
                },
                onClosed(error) {
                  if (cleaned) return;
                  if (!liveSent && wireSubId) {
                    liveSent = true;
                    for (const pendingEvt of bufferedEvents) emitSubEvent(pendingEvt);
                    bufferedEvents.length = 0;
                  }
                  if (wireSubId && ws.readyState === NodeWebSocket.OPEN) {
                    sendWsSessionMsg(ws, {
                      type: "plugin.rpc.closed",
                      payload: {
                        subscriptionId: wireSubId,
                        ...(error !== undefined ? { error } : {}),
                      },
                    });
                  }
                  cleaned = true;
                  if (launchSubEntry) {
                    launchSubEmitters.delete(launchSubEntry);
                    launchSubEntry = null;
                  }
                  if (wireSubId) connSubs.delete(wireSubId);
                  workerSub = null;
                },
              });

              if (cleaned || ws.readyState !== NodeWebSocket.OPEN) {
                workerSub.unsubscribe();
                workerSub = null;
                return;
              }

              wireSubId = workerSub.subscriptionId;
              connSubs.set(wireSubId, { cleanup });
              if (method === "ghostty.launch.events") {
                launchSubEntry = { emitSubEvent, input };
                launchSubEmitters.add(launchSubEntry);
              }

              if (method === "ghostty.session.output" && input?.mode === "continue") {
                continueSubEvents.push({
                  sessionId: input.sessionId,
                  fromOffset: input.fromOffset,
                  subscriptionId: wireSubId,
                  wsConnectionCount,
                });
              }

              // Send plugin.rpc.subscribe.response BEFORE flushing any buffered events
              // (matches Paseo server/session.js:1993-2027).
              sendWsSessionMsg(ws, {
                type: "plugin.rpc.subscribe.response",
                payload: { requestId, subscriptionId: wireSubId },
              });
              liveSent = true;
              for (const pendingEvt of bufferedEvents) {
                emitSubEvent(pendingEvt);
              }
              bufferedEvents.length = 0;
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              if (method === "ghostty.session.output" && message.includes("ERR_OFFSET_GAP:")) {
                offsetGapEvents.push({
                  sessionId: input?.sessionId,
                  fromOffset: input?.fromOffset,
                  mode: input?.mode,
                  error: message,
                  wsConnectionCount,
                  isBrowserClient,
                });
              }
              sendWsRpcError(ws, requestId, msg.type, `Request failed: ${message}`, "handler_error");
              cleanup();
            }
            return;
          }

          if (msg.type === "subscription.release.request") {
            const subEntry = connSubs.get(msg.subscriptionId);
            if (subEntry) {
              subEntry.cleanup();
            }
            sendWsSessionMsg(ws, {
              type: "subscription.release.response",
              payload: { requestId: msg.requestId, subscriptionId: msg.subscriptionId },
            });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`[WS bridge error] ${message}`);
        }
      });
    });

    await new Promise((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;

    // === Security Self-Tests (R7-M3 + R8-L1): WS hello.rejected (4001), access_denied, >512 KiB (1009) ===
    await runWsSecuritySelfTests(NodeWebSocket, wsUrl, bridgeToken);

    // 5. Launch Headless Chrome strictly over private anonymous --remote-debugging-pipe (fds 3 & 4, ZERO TCP port!).
    const chromeArgs = [
      "--headless=new",
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-crash-reporter",
      "--disable-breakpad",
      "--mute-audio",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--enable-webgl",
      "--ignore-gpu-blocklist",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--window-size=1280,800",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
      "--remote-debugging-pipe",
      `--user-data-dir=${chromeProfileDir}`,
      "about:blank",
    ];
    console.log(`Launching headless browser via private --remote-debugging-pipe: ${chromePath}`);
    chromeProc = spawn(chromePath, chromeArgs, {
      stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    });

    let chromeStderr = "";
    chromeProc.stderr?.on("data", (chunk) => {
      chromeStderr = (chromeStderr + chunk.toString("utf8")).slice(-4096);
    });

    cdp = createCdpPipeClient(chromeProc.stdio[3], chromeProc.stdio[4]);
    try {
      await cdp.attachToPageTarget();
    } catch (err) {
      throw new Error(
        `Failed to attach to Chromium over --remote-debugging-pipe: ${err instanceof Error ? err.message : String(err)} (chromeStderr=${chromeStderr.trim()})`,
      );
    }
    await cdp.sendPage("Runtime.enable");
    await cdp.sendPage("Page.enable");
    // Start at 1280x800 @ 1x DPR so Step A exercises full 1x -> 2x -> 1x bidirectional DPR transitions (BR1-M6).
    await cdp.sendPage("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // Inject the 256-bit capability token PRIVATELY into Chromium before navigation (never in HTML/URLs!),
    // and simulate navigator.maxTouchPoints = 1 (reproducing macOS Sidecar/touch where restty skips nativeScrollHost).
    await cdp.sendPage("Page.addScriptToEvaluateOnNewDocument", {
      source: [
        `Object.defineProperty(window, "__PASEO_E2E_TOKEN__", { value: ${JSON.stringify(bridgeToken)}, writable: false, configurable: false, enumerable: false });`,
        `try { Object.defineProperty(Navigator.prototype, "maxTouchPoints", { get: () => 1, configurable: true }); } catch { try { Object.defineProperty(navigator, "maxTouchPoints", { get: () => 1, configurable: true }); } catch {} }`,
      ].join("\n"),
    });

    pass(
      `Browser E2E security gates verified (private --remote-debugging-pipe fds 3/4, 256-bit localCredential token via Page.addScriptToEvaluateOnNewDocument, WS hello.rejected -> 4001, disallowed RPC -> access_denied, >${Math.round(MAX_WS_INBOUND_BYTES / (1024 * 1024))} MiB WS -> 1009)`,
    );

    const getDiagnostics = async () => {
      const pageState = await cdp
        .evaluate(`(() => ({
          mounted: window.__paseoE2E?.mounted,
          mountError: window.__paseoE2E?.mountError,
          dpr: window.devicePixelRatio,
          tabState: window.__paseoE2E?.tabState,
          toasts: window.__paseoE2E?.toasts,
          openPanelCalls: window.__paseoE2E?.openPanelCalls,
          connectionStatuses: window.__paseoE2E?.connectionStatuses,
          activeSubStates: window.__paseoE2E?.activeSubStates,
          activeOutputSub: window.__paseoE2E?.getActiveOutputSubInfo?.(),
          sameCanvas: window.__paseoE2E?.isSameCanvasAsOriginal?.(),
          bodyText: (document.body?.innerText || "").slice(0, 600),
          canvases: Array.from(document.querySelectorAll("canvas")).map((c) => ({
            w: c.width,
            h: c.height,
            rect: c.getBoundingClientRect().toJSON(),
          })),
        }))()`)
        .catch(() => null);
      const latestSessionId = pageState?.tabState?.sessionId || createdSessionIds[0] || null;
      const serverSessionInfo = latestSessionId
        ? await invokeWorkerRpc("ghostty.session.get", { sessionId: latestSessionId }).catch(() => null)
        : null;
      return JSON.stringify({
        pageState,
        serverSessionInfo,
        wsConnectionCount,
        binaryOutputFrameCount,
        binaryEventFrameCount,
        binaryInputFrameCount,
        rawBinaryInboundCount,
        rawBinaryInboundDetails,
        chunkedFontReadCount,
        fontReadRpcCount,
        fontStatRpcCount,
        launchSubCount: launchSubEmitters.size,
        e2ePendingTakeover,
        uploadedAttachments,
        recentWrites: writeSessionIds.slice(-32),
        createdSessionIds,
        closedSessionIds,
        resizeRpcCalls,
        ackInitialCalls,
        confirmHandoverCalls,
        offsetGapEvents,
        continueSubEvents,
        listedFonts: Array.from(listedFontsById.values()),
        loadedFonts,
        faultState,
        pageExceptions: cdp.pageExceptions,
        consoleTail: cdp.consoleLogs.slice(-15),
        workerStderr: workerStderr.slice(-500),
        chromeStderr: chromeStderr.slice(-500),
      });
    };

    await cdp.sendPage("Page.navigate", { url: `${baseUrl}/` });

    // === Step A: Real Paseo 0.18.2 DaemonClient + PluginRpcProvider + binary WS (0x20/0x21) + Default Minimal Mode ===
    const stepAReady = await waitFor(
      "Step A (default minimalMode=true): mounted GhosttyTerminalPanel via real Paseo PluginRpcProvider + DaemonClient with WebGL2 canvas, binary WS fonts, live PTY, and ack-initial",
      STEP_TIMEOUT_MS,
      async () => {
        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          if (!e2e) return null;
          if (e2e.mountError) throw new Error("Browser mountError: " + e2e.mountError);
          const bodyText = document.body?.innerText || "";
          const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
          const visibleCanvas = surfaces
            .map((s) => s.querySelector("canvas"))
            .find((c) => c && c.width > 0 && c.height > 0 && c.getBoundingClientRect().width > 50 && c.getBoundingClientRect().height > 50);
          const sessionId = e2e.tabState?.sessionId || null;
          const unavailable = bodyText.includes("GPU renderer unavailable");
          const outSub = e2e.getActiveOutputSubInfo();
          return {
            mounted: e2e.mounted,
            sessionId,
            unavailable,
            outputLive: outSub?.status === "live",
            canvasWidth: visibleCanvas?.width || 0,
            canvasHeight: visibleCanvas?.height || 0,
          };
        })()`);
        if (snap?.unavailable) {
          throw new Error("Real restty@0.3.0 reported GPU renderer unavailable in headless Chrome");
        }
        const ackOk =
          snap?.sessionId &&
          ackInitialCalls.some((a) => a.sessionId === snap.sessionId && a.ok === true);
        if (
          snap &&
          snap.mounted &&
          snap.sessionId &&
          snap.outputLive &&
          snap.canvasWidth > 0 &&
          snap.canvasHeight > 0 &&
          loadedFonts.length >= 1 &&
          binaryOutputFrameCount >= 1 &&
          binaryEventFrameCount >= 1 &&
          ackOk
        ) {
          return snap;
        }
        return null;
      },
      getDiagnostics,
    );

    const initialSessionId = stepAReady.sessionId;
    const totalFontBytes = loadedFonts.reduce((acc, f) => acc + f.bytes, 0);

    const inspectFullBleedLayout = () =>
      cdp.evaluate(`(() => {
        const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
        const surface = surfaces.find((el) => {
          let cur = el;
          while (cur && cur !== document.body) {
            const cs = window.getComputedStyle(cur);
            if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
            cur = cur.parentElement;
          }
          const rect = el.getBoundingClientRect();
          return rect.width > 10 && rect.height > 10;
        });
        if (!surface) return null;
        const pane = surface.querySelector(".pane");
        const canvas = surface.querySelector("canvas");
        const ime = surface.querySelector("textarea");
        const sRect = surface.getBoundingClientRect();
        const cRect = canvas ? canvas.getBoundingClientRect() : null;
        const surfaceHost = surface.parentElement?.parentElement || null;
        const toolbarEl = surfaceHost?.previousElementSibling || null;
        const toolbarRect = toolbarEl ? toolbarEl.getBoundingClientRect() : null;
        const toolbarPresent = Boolean(toolbarEl && toolbarRect && toolbarRect.height > 0);
        const toolbarHeight = toolbarRect ? toolbarRect.height : 0;
        const toolbarBottom = toolbarRect ? toolbarRect.bottom : 0;
        const bodyText = document.body?.innerText || "";
        const backendMatch = /(WebGPU|WebGL2)/.exec(bodyText);
        const gridMatch = /(\\d+)\\s*[×x]\\s*(\\d+)/.exec(bodyText);
        return {
          dpr: window.devicePixelRatio,
          maxTouchPoints: navigator.maxTouchPoints,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          toolbarPresent,
          toolbarHeight,
          toolbarBottom,
          backendLabel: backendMatch ? backendMatch[1] : null,
          surfaceRect: {
            left: sRect.left,
            top: sRect.top,
            right: sRect.right,
            bottom: sRect.bottom,
            x: sRect.left,
            y: sRect.top,
            width: sRect.width,
            height: sRect.height,
          },
          canvasRect: cRect
            ? {
                left: cRect.left,
                top: cRect.top,
                right: cRect.right,
                bottom: cRect.bottom,
                x: cRect.left,
                y: cRect.top,
                width: cRect.width,
                height: cRect.height,
              }
            : null,
          canvasWidth: canvas?.width || 0,
          canvasHeight: canvas?.height || 0,
          canvasClasses: canvas ? Array.from(canvas.classList) : [],
          imeClasses: ime ? Array.from(ime.classList) : [],
          paneClasses: pane ? Array.from(pane.classList) : [],
          paneBackground: pane ? window.getComputedStyle(pane).backgroundColor : null,
          gridCols: gridMatch ? Number(gridMatch[1]) : 0,
          gridRows: gridMatch ? Number(gridMatch[2]) : 0,
          sameCanvas: window.__paseoE2E?.isSameCanvasAsOriginal?.() || false,
        };
      })()`);

    const assertCanvasNonBlankPixels = async (canvasRect, label) => {
      const shot = await cdp.sendPage("Page.captureScreenshot", {
        format: "png",
        clip: {
          x: Math.max(0, Math.floor(canvasRect.x)),
          y: Math.max(0, Math.floor(canvasRect.y)),
          width: Math.min(Math.floor(canvasRect.width), 640),
          height: Math.min(Math.floor(canvasRect.height), 360),
          scale: 1,
        },
      });
      const stats = countDistinctPngRgbColors(Buffer.from(shot.data, "base64"));
      if (stats.distinctColors < 4) {
        throw new Error(
          `${label}: rendered terminal canvas appears blank/solid (${stats.distinctColors} distinct RGB color(s) across ${stats.width}x${stats.height})`,
        );
      }
      return stats;
    };

    /**
     * BR1-M6: Samples right edge (x = viewportWidth - 6) and bottom edge (y = viewportHeight - 6)
     * in composited screenshots to verify full-bleed theme background (not pure #000 black margins).
     */
    const assertRightAndBottomEdgeThemePixels = async (layout, label) => {
      const rightShot = await cdp.sendPage("Page.captureScreenshot", {
        format: "png",
        clip: {
          x: Math.max(0, Math.floor(layout.viewportWidth - 10)),
          y: Math.max(0, Math.floor(layout.canvasRect.top + layout.canvasRect.height / 2 - 5)),
          width: 10,
          height: 10,
          scale: 1,
        },
      });
      const rightRgb = samplePngRgbAt(Buffer.from(rightShot.data, "base64"), 0.4, 0.5);

      const bottomShot = await cdp.sendPage("Page.captureScreenshot", {
        format: "png",
        clip: {
          x: Math.max(0, Math.floor(layout.viewportWidth / 2 - 5)),
          y: Math.max(0, Math.floor(layout.viewportHeight - 10)),
          width: 10,
          height: 10,
          scale: 1,
        },
      });
      const bottomRgb = samplePngRgbAt(Buffer.from(bottomShot.data, "base64"), 0.5, 0.4);

      const checkEdge = (edgeName, rgb) => {
        if (rgb.r === 0 && rgb.g === 0 && rgb.b === 0) {
          throw new Error(
            `${label}: ${edgeName} edge pixel is pure black #000 (expected active dark theme rgb(17,19,24))`,
          );
        }
        // Active dark theme surface0 is #111318 -> rgb(17, 19, 24).
        if (Math.abs(rgb.r - 17) > 20 || Math.abs(rgb.g - 19) > 20 || Math.abs(rgb.b - 24) > 20) {
          throw new Error(
            `${label}: ${edgeName} edge pixel rgb(${rgb.r},${rgb.g},${rgb.b}) deviates from active dark theme rgb(17,19,24)`,
          );
        }
      };
      checkEdge("right", rightRgb);
      checkEdge("bottom", bottomRgb);
      return { rightRgb, bottomRgb };
    };

    const matchesFullBleedGeometry = (
      layout,
      expectedDpr,
      expectedViewportW,
      expectedViewportH,
      { minimalMode = false } = {},
    ) => {
      if (!layout || !layout.canvasRect) return false;
      const c = layout.canvasRect;
      const s = layout.surfaceRect;
      const edgesVsSurface =
        Math.abs(c.left - s.left) <= 2 &&
        Math.abs(c.top - s.top) <= 2 &&
        Math.abs(c.right - s.right) <= 2 &&
        Math.abs(c.bottom - s.bottom) <= 2;
      const topOk = minimalMode
        ? !layout.toolbarPresent && c.top <= 2
        : layout.toolbarPresent &&
          layout.toolbarHeight > 20 &&
          Math.abs(c.top - layout.toolbarBottom) <= 2 &&
          c.top > 20 &&
          c.top < 120;
      const edgesVsViewport =
        c.left <= 2 &&
        Math.abs(c.right - expectedViewportW) <= 2 &&
        Math.abs(c.bottom - expectedViewportH) <= 2 &&
        topOk;
      const expectedW = Math.floor(c.width * expectedDpr);
      const expectedH = Math.floor(c.height * expectedDpr);
      const backingExact =
        Math.abs(layout.canvasWidth - expectedW) <= 4 &&
        Math.abs(layout.canvasHeight - expectedH) <= 4;
      return layout.dpr === expectedDpr && edgesVsSurface && edgesVsViewport && backingExact;
    };

    const assertFullBleedGeometry = (
      layout,
      expectedDpr,
      expectedViewportW,
      expectedViewportH,
      label,
      options = {},
    ) => {
      if (!matchesFullBleedGeometry(layout, expectedDpr, expectedViewportW, expectedViewportH, options)) {
        const c = layout?.canvasRect;
        const expectedW = c ? Math.floor(c.width * expectedDpr) : 0;
        const expectedH = c ? Math.floor(c.height * expectedDpr) : 0;
        throw new Error(
          `${label}: 4-edge full-bleed / bidirectional ${expectedDpr}x backing check failed (minimalMode=${Boolean(options.minimalMode)}, expected viewport=${expectedViewportW}x${expectedViewportH}, expectedBacking≈${expectedW}x${expectedH}, got=${JSON.stringify(layout)})`,
        );
      }
    };

    // Record exact original <canvas> DOM node identity & active output subscription ID!
    const origCanvasInfo = await cdp.evaluate("window.__paseoE2E.captureOriginalCanvas()");
    const origSubInfo = await cdp.evaluate("window.__paseoE2E.getActiveOutputSubInfo()");
    if (!origCanvasInfo || !origSubInfo?.workerSubId) {
      throw new Error(
        `Failed to capture original canvas/sub identity (canvas=${JSON.stringify(origCanvasInfo)}, sub=${JSON.stringify(origSubInfo)})`,
      );
    }

    // Step A (Default Minimal Mode + Bug #1 + BR1-M6): toolbar NOT rendered, 100% edge-to-edge top<=2..bottom=800!
    const stepA1xLayout = await waitFor(
      "Step A (default minimalMode=true @ 1x): toolbar absent, 100% edge-to-edge viewport (top<=2..bottom=800), PTY cols>=80 & rows>=20",
      10_000,
      async () => {
        const l = await inspectFullBleedLayout();
        if (!matchesFullBleedGeometry(l, 1, 1280, 800, { minimalMode: true })) return null;
        const sessionInfo = await invokeWorkerRpc("ghostty.session.get", { sessionId: initialSessionId });
        return sessionInfo?.cols >= 80 && sessionInfo?.rows >= 20 ? { ...l, ptyCols: sessionInfo.cols, ptyRows: sessionInfo.rows } : null;
      },
      getDiagnostics,
    );

    if (stepA1xLayout.toolbarPresent) {
      throw new Error(`Expected top toolbar to be hidden by default (minimalMode=true), got ${JSON.stringify(stepA1xLayout)}`);
    }
    if (stepA1xLayout.maxTouchPoints < 1) {
      throw new Error(`Expected maxTouchPoints>=1, got ${JSON.stringify(stepA1xLayout)}`);
    }
    if (!stepA1xLayout.canvasClasses.includes("pane-canvas") || !stepA1xLayout.canvasClasses.includes("ghostty-canvas")) {
      throw new Error(`Expected canvas to include BOTH "pane-canvas" and "ghostty-canvas", got ${JSON.stringify(stepA1xLayout.canvasClasses)}`);
    }
    if (
      !stepA1xLayout.imeClasses.includes("pane-ime-input") ||
      !stepA1xLayout.imeClasses.includes("restty-pane-ime-input") ||
      !stepA1xLayout.imeClasses.includes("ghostty-ime-input")
    ) {
      throw new Error(`Expected IME textarea to include restty + ghostty classes, got ${JSON.stringify(stepA1xLayout.imeClasses)}`);
    }
    if (
      !stepA1xLayout.paneBackground ||
      stepA1xLayout.paneBackground === "rgb(0, 0, 0)" ||
      stepA1xLayout.paneBackground === "rgba(0, 0, 0, 1)" ||
      stepA1xLayout.paneBackground === "rgba(0, 0, 0, 0)"
    ) {
      throw new Error(`Expected themed .pane background (not #000), got ${JSON.stringify(stepA1xLayout.paneBackground)}`);
    }
    assertFullBleedGeometry(stepA1xLayout, 1, 1280, 800, "Step A 1x minimalMode", { minimalMode: true });

    // Type a real shell command via Chrome CDP keyboard events and verify via REAL restty@0.3.0 keyboard-shortcut WASM Find UI (1/1)!
    await typeTerminalCommandViaCdp(cdp, "printf %s-%s browser e2e-ok\n");
    await assertMarkersInResttyWasmFind(cdp, ["browser-e2e-ok"], getDiagnostics);

    // Verify composited top-left pixels AND right/bottom edge theme pixels at 1x!
    const pixelStats = await assertCanvasNonBlankPixels(stepA1xLayout.canvasRect, "Step A 1x minimalMode");
    const edgePixels1x = await assertRightAndBottomEdgeThemePixels(stepA1xLayout, "Step A 1x minimalMode");

    // BR1-M6: Bidirectional DPR transition 1x -> 2x -> 1x -> 2x in edge-to-edge default minimal mode!
    await cdp.sendPage("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const stepA2xLayout = await waitFor(
      "Step A (minimalMode 1x -> 2x): exact 2x Retina backing store & edge-to-edge viewport",
      10_000,
      async () => {
        const l = await inspectFullBleedLayout();
        return matchesFullBleedGeometry(l, 2, 1280, 800, { minimalMode: true }) ? l : null;
      },
      getDiagnostics,
    );
    await sleep(100);
    await assertRightAndBottomEdgeThemePixels(stepA2xLayout, "Step A 2x minimalMode");

    await cdp.sendPage("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const stepABack1xLayout = await waitFor(
      "Step A (minimalMode 2x -> 1x): exact 1x backing store scale-down (no stale Retina buffer)",
      10_000,
      async () => {
        const l = await inspectFullBleedLayout();
        return matchesFullBleedGeometry(l, 1, 1280, 800, { minimalMode: true }) ? l : null;
      },
      getDiagnostics,
    );

    await cdp.sendPage("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const stepAMinimal2x = await waitFor(
      "Step A (minimalMode 1x -> 2x): ready at 1280x800 @ 2x for Step A2 Powerline/Nerd check",
      10_000,
      async () => {
        const l = await inspectFullBleedLayout();
        return matchesFullBleedGeometry(l, 2, 1280, 800, { minimalMode: true }) && l.sameCanvas ? l : null;
      },
      getDiagnostics,
    );

    const stepAWrites = writeSessionIds.filter((w) => w.sessionId === initialSessionId);
    if (stepAWrites.length === 0) {
      throw new Error(`Expected ghostty.session.write RPC calls for ${initialSessionId}`);
    }

    pass(
      `Browser E2E Step A passed (default minimalMode=true toolbar hidden, edge-to-edge top=${stepA1xLayout.canvasRect.top}px..bottom=${stepA1xLayout.canvasRect.bottom}px, PTY=${stepA1xLayout.ptyCols}x${stepA1xLayout.ptyRows}, maxTouchPoints=${stepA1xLayout.maxTouchPoints}, 4-edge full-bleed DPR 1x=${stepA1xLayout.canvasWidth}x${stepA1xLayout.canvasHeight} -> 2x=${stepA2xLayout.canvasWidth}x${stepA2xLayout.canvasHeight} -> 1x=${stepABack1xLayout.canvasWidth}x${stepABack1xLayout.canvasHeight} -> 2x=${stepAMinimal2x.canvasWidth}x${stepAMinimal2x.canvasHeight}, rightEdge=rgb(${edgePixels1x.rightRgb.r},${edgePixels1x.rightRgb.g},${edgePixels1x.rightRgb.b}), bottomEdge=rgb(${edgePixels1x.bottomRgb.r},${edgePixels1x.bottomRgb.g},${edgePixels1x.bottomRgb.b}), ${pixelStats.distinctColors}+ RGB colors, ${loadedFonts.length} font(s) / ${totalFontBytes} B over ${binaryOutputFrameCount} binary 0x21 WS frame(s), ${binaryEventFrameCount} binary 0x20 PTY frames, ack-initial ok, keyboard-shortcut WASM Find "browser-e2e-ok" 1/1, zero CDN)`,
    );

    // === Step A2 (L3 + Bug #231): Powerline, Nerd Icons, Emoji & Unicode Symbols — Exact requestId 0x21 Correlation + All 13 Individual Glyphs ===
    const nerdBundled = isBundledNerdSymbolsFontEnabled(TARGET_DIR);
    const emojiSymbolsBundled = isBundledEmojiSymbolsEnabled(TARGET_DIR);
    let nerdLoaded = null;
    let nerdBinaryFrame = null;
    let emojiLoaded = null;
    let emojiBinaryFrame = null;
    let symbols2Loaded = null;
    let symbols2BinaryFrame = null;

    const findCorrelatedBinaryFrame = (loaded) => {
      if (!loaded) return null;
      return (
        binaryOutputFrames.find(
          (frame) =>
            frame.requestId === loaded.requestId &&
            frame.opcode === PluginFrameOpcode.Output &&
            (frame.method === "ghostty.fonts.read" || frame.method === "ghostty.fonts.read-chunk") &&
            frame.id === loaded.id &&
            (loaded.chunked ? frame.bytes > 0 : frame.bytes === loaded.bytes) &&
            frame.magicHex === loaded.magicHex,
        ) || null
      );
    };

    if (nerdBundled || emojiSymbolsBundled) {
      const correlated = await waitFor(
        'Step A2 (L3 + Bug #231): exact requestId -> binary 0x21 WS frames for bundled "Symbols Nerd Font" + Emoji + "Noto Sans Symbols 2" (zero CDN)',
        STEP_TIMEOUT_MS,
        async () => {
          const foundNerd = loadedFonts.find(
            (f) =>
              f.name === BUNDLED_NERD_SYMBOLS_FONT_NAME &&
              f.id === BUNDLED_NERD_SYMBOLS_FONT_ID &&
              f.bytes === BUNDLED_NERD_SYMBOLS_FONT_BYTES &&
              f.magicHex === "00010000",
          );
          const nerdFrame = findCorrelatedBinaryFrame(foundNerd);
          if (nerdBundled && (!foundNerd || !nerdFrame)) return null;

          const foundEmoji = loadedFonts.find(
            (f) =>
              f.kind === "emoji" &&
              (f.id !== BUNDLED_EMOJI_FONT_ID ||
                (f.bytes === BUNDLED_EMOJI_FONT_BYTES && f.magicHex === "00010000")),
          );
          const emojiFrame = findCorrelatedBinaryFrame(foundEmoji);
          if (emojiSymbolsBundled && (!foundEmoji || !emojiFrame)) return null;

          const foundSymbols2 = loadedFonts.find(
            (f) =>
              f.name === BUNDLED_SYMBOLS2_FONT_NAME &&
              f.id === BUNDLED_SYMBOLS2_FONT_ID &&
              f.bytes === BUNDLED_SYMBOLS2_FONT_BYTES &&
              f.magicHex === "00010000",
          );
          const symbols2Frame = findCorrelatedBinaryFrame(foundSymbols2);
          if (emojiSymbolsBundled && (!foundSymbols2 || !symbols2Frame)) return null;

          // Wait until client font fetch finishes all listed descriptors so setFonts() commits cleanly.
          if (listedFontsById.size > 0 && loadedFonts.length < listedFontsById.size) {
            return null;
          }
          return {
            foundNerd,
            nerdFrame,
            foundEmoji,
            emojiFrame,
            foundSymbols2,
            symbols2Frame,
          };
        },
        getDiagnostics,
      );
      nerdLoaded = correlated.foundNerd;
      nerdBinaryFrame = correlated.nerdFrame;
      emojiLoaded = correlated.foundEmoji;
      emojiBinaryFrame = correlated.emojiFrame;
      symbols2Loaded = correlated.foundSymbols2;
      symbols2BinaryFrame = correlated.symbols2Frame;
      // Allow restty's serialized setFonts() queue to commit all loaded font buffers into the text shaper.
      await sleep(350);
    } else {
      nerdLoaded =
        loadedFonts.find((f) => f.name === BUNDLED_NERD_SYMBOLS_FONT_NAME) || null;
      nerdBinaryFrame = findCorrelatedBinaryFrame(nerdLoaded);
      emojiLoaded = loadedFonts.find((f) => f.kind === "emoji") || null;
      emojiBinaryFrame = findCorrelatedBinaryFrame(emojiLoaded);
      symbols2Loaded =
        loadedFonts.find((f) => f.name === BUNDLED_SYMBOLS2_FONT_NAME) || null;
      symbols2BinaryFrame = findCorrelatedBinaryFrame(symbols2Loaded);
    }

    // L3 + Bug #231: Render ALL 13 individual target codepoints on separate even terminal rows (2..26)
    // plus a combined statusline on row 28, parking the cursor & shell prompt safely below row 30.
    const stepA2SessionInfo = await invokeWorkerRpc("ghostty.session.get", {
      sessionId: initialSessionId,
    });
    const stepA2PtyRows =
      typeof stepA2SessionInfo?.rows === "number" && stepA2SessionInfo.rows >= 32
        ? stepA2SessionInfo.rows
        : 40;
    const promptRow = Math.max(32, Math.min(stepA2PtyRows - 2, 36));

    const rowLeftPill = "\uE0B6 \uE0B6 \uE0B6 \uE0B6";
    const rowRightPill = "\uE0B4 \uE0B4 \uE0B4 \uE0B4";
    const rowRightTri = "\uE0B0 \uE0B0 \uE0B0 \uE0B0";
    const rowLeftTri = "\uE0B2 \uE0B2 \uE0B2 \uE0B2";
    const rowBmpGithub = "\uF09B \uF09B \uF09B \uF09B";
    const rowBmpBranch = "\uE725 \uE725 \uE725 \uE725";
    const rowSmpFolder = "\u{F024B} \u{F024B} \u{F024B} \u{F024B}";
    const rowEmojiRobot = "\u{1F916} \u{1F916} \u{1F916} \u{1F916}";
    const rowEmojiFire = "\u{1F525} \u{1F525} \u{1F525} \u{1F525}";
    const rowEmojiChart = "\u{1F4CA} \u{1F4CA} \u{1F4CA} \u{1F4CA}";
    const rowEmojiHourglass = "\u23F3 \u23F3 \u23F3 \u23F3";
    const rowEmojiSparkles = "\u2728 \u2728 \u2728 \u2728";
    const rowSymbolStopwatch = "\u23F1 \u23F1 \u23F1 \u23F1";
    const rowCombinedPrefix =
      "\uE0B6 \uF09B \uE725 \u{F024B} \u{1F916} \u{1F525} \u{1F4CA} \u23F3 \u2728 \u23F1 \uE0B0 \uE0B2 \uE0B4";

    const powerlineProbeWrite = await invokeWorkerRpc("ghostty.session.write", {
      sessionId: initialSessionId,
      data: `printf '\\033[2J\\033[2;1H${rowLeftPill}\\033[4;1H${rowRightPill}\\033[6;1H${rowRightTri}\\033[8;1H${rowLeftTri}\\033[10;1H${rowBmpGithub}\\033[12;1H${rowBmpBranch}\\033[14;1H${rowSmpFolder}\\033[16;1H${rowEmojiRobot}\\033[18;1H${rowEmojiFire}\\033[20;1H${rowEmojiChart}\\033[22;1H${rowEmojiHourglass}\\033[24;1H${rowEmojiSparkles}\\033[26;1H${rowSymbolStopwatch}\\033[28;1H${rowCombinedPrefix} %s-%s\\033[${promptRow};1H' pl-nerd ok\n`,
    });
    if (!powerlineProbeWrite?.ok) {
      throw new Error(`Step A2 Powerline/Nerd/Emoji probe write failed: ${JSON.stringify(powerlineProbeWrite)}`);
    }

    // Prove real restty WASM parsed the entire UTF-8 Powerline + Nerd + Emoji + Symbols statusline cleanly.
    await assertMarkersInResttyWasmFind(cdp, ["pl-nerd-ok"], getDiagnostics);
    // Allow 2+ clean WebGL2 frames after closing the Find bar before capturing glyph pixels.
    await sleep(250);

    const stepA2Layout = await inspectFullBleedLayout();
    if (!stepA2Layout?.canvasRect) {
      throw new Error(`Step A2: failed to inspect active canvas rect (${JSON.stringify(stepA2Layout)})`);
    }
    const cellHeightCss = stepA2Layout.canvasRect.height / Math.max(20, stepA2PtyRows);
    const clipHeightCss = Math.min(
      Math.floor(stepA2Layout.canvasRect.height),
      Math.ceil(29.5 * cellHeightCss),
    );
    const glyphClipShot = await cdp.sendPage("Page.captureScreenshot", {
      format: "png",
      clip: {
        x: Math.max(0, Math.floor(stepA2Layout.canvasRect.x)),
        y: Math.max(0, Math.floor(stepA2Layout.canvasRect.y)),
        width: Math.min(Math.floor(stepA2Layout.canvasRect.width), 380),
        height: clipHeightCss,
        scale: 1,
      },
    });
    const glyphClipBuf = Buffer.from(glyphClipShot.data, "base64");
    const glyphColorStats = countDistinctPngRgbColors(glyphClipBuf);
    if (glyphColorStats.distinctColors < 4) {
      throw new Error(
        `Step A2: Powerline/Nerd/Emoji statusline clip appears blank (${glyphColorStats.distinctColors} RGB color(s))`,
      );
    }

    if (nerdBundled || nerdLoaded) {
      const decodedGlyphClip = decodePngPixels(glyphClipBuf);
      const pngScaleY = decodedGlyphClip.height / Math.max(1, clipHeightCss);
      const cellHeightPng = cellHeightCss * pngScaleY;
      const checkAll13 = Boolean(emojiSymbolsBundled && emojiLoaded && symbols2Loaded);

      // R2-L3: Verify ink & pairwise distinctness strictly inside EACH codepoint's expected
      // cell-row vertical window (rows 2, 4, ..., 26 + combined row 28) — never relying on
      // arbitrary band array order so a missing or shifted glyph on row k fails at row k!
      const targetRowSpecs = [
        { row: 2, name: "U+E0B6-left-pill" },
        { row: 4, name: "U+E0B4-right-pill" },
        { row: 6, name: "U+E0B0-right-tri" },
        { row: 8, name: "U+E0B2-left-tri" },
        { row: 10, name: "U+F09B-github" },
        { row: 12, name: "U+E725-branch" },
        { row: 14, name: "U+F024B-folder" },
        ...(checkAll13
          ? [
              { row: 16, name: "U+1F916-robot" },
              { row: 18, name: "U+1F525-fire" },
              { row: 20, name: "U+1F4CA-chart" },
              { row: 22, name: "U+23F3-hourglass" },
              { row: 24, name: "U+2728-sparkles" },
              { row: 26, name: "U+23F1-stopwatch" },
            ]
          : []),
      ];

      const individualGlyphBands = targetRowSpecs.map((spec) => ({
        row: spec.row,
        name: spec.name,
        band: extractExpectedRowGlyphBand(decodedGlyphClip, spec.row, cellHeightPng),
      }));
      const combinedRowBand = extractExpectedRowGlyphBand(decodedGlyphClip, 28, cellHeightPng);
      if (combinedRowBand.litPixels < 40) {
        throw new Error(
          `Step A2 (R2-L3): combined statusline expected on row 28 (window y=${combinedRowBand.winTop}..${combinedRowBand.winBottom}) rendered too few foreground pixels (${combinedRowBand.litPixels} < 40, cellHeightPng=${cellHeightPng.toFixed(2)})`,
        );
      }

      for (let idx = 0; idx < individualGlyphBands.length; idx += 1) {
        const entry = individualGlyphBands[idx];
        if (entry.band.litPixels < 40) {
          throw new Error(
            `Step A2 (R2-L3): expected codepoint ${entry.name} at exact row ${entry.row} (window y=${entry.band.winTop}..${entry.band.winBottom}) rendered too few foreground pixels (${entry.band.litPixels} < 40, cellHeightPng=${cellHeightPng.toFixed(2)})`,
          );
        }
        if (idx > 0 && entry.band.y0 <= individualGlyphBands[idx - 1].band.y1) {
          throw new Error(
            `Step A2 (R2-L3): glyph ${entry.name} (row ${entry.row}) overlapped previous row band vertically`,
          );
        }
      }

      let minXorDiff = 1;
      const xorPairs = [];
      for (let i = 0; i < individualGlyphBands.length; i += 1) {
        for (let j = i + 1; j < individualGlyphBands.length; j += 1) {
          const ratio = computeBitmapXorRatio(
            individualGlyphBands[i].band,
            individualGlyphBands[j].band,
          );
          if (ratio < minXorDiff) minXorDiff = ratio;
          xorPairs.push(`${individualGlyphBands[i].name}/${individualGlyphBands[j].name}=${ratio.toFixed(2)}`);
        }
      }
      const totalPairs = (individualGlyphBands.length * (individualGlyphBands.length - 1)) / 2;
      if (minXorDiff < 0.12) {
        throw new Error(
          `Step A2 (R2-L3): individual glyph rows appear visually identical across ${totalPairs} pairs (possible .notdef tofu fallback! minXorDiff=${minXorDiff.toFixed(3)}, pairs=[${xorPairs.join(", ")}])`,
        );
      }
      const emojiSymbolsDetail = checkAll13
        ? ` + emoji("${emojiLoaded.name}" id=${emojiLoaded.id} ${emojiLoaded.bytes} B req=${emojiBinaryFrame?.requestId ?? "n/a"}) + "${symbols2Loaded.name}" (id=${symbols2Loaded.id} ${symbols2Loaded.bytes} B req=${symbols2BinaryFrame?.requestId ?? "n/a"}); ALL 13 individual codepoints verified at exact rows 2..26 (+ combined row 28)`
        : " (Emoji+Symbols2 pre-sync; ALL 7 Powerline/Nerd codepoints verified at exact rows 2..14 + combined row 28)";
      pass(
        `Browser E2E Step A2 passed (R2-L3 + Bug #231: exact requestId=${nerdBinaryFrame?.requestId ?? "n/a"} -> binary 0x21 WS frame for "${nerdLoaded.name}" id=${nerdLoaded.id} ${nerdLoaded.bytes} B zero-CDN${emojiSymbolsDetail}, minPairwiseDiff=${minXorDiff.toFixed(2)} across all ${totalPairs} pairs proving every glyph is non-blank & distinct in its exact row window, ${glyphColorStats.distinctColors}+ RGB colors, WASM Find "pl-nerd-ok" 1/1)`,
      );
    } else {
      pass(
        `Browser E2E Step A2 passed (pre-sync: BUNDLED_NERD_SYMBOLS_FONT_AVAILABLE=false, Powerline+Nerd+Emoji probe parsed with ${glyphColorStats.distinctColors}+ RGB colors and WASM Find "pl-nerd-ok" 1/1; strict binary 0x21 + 13-codepoint glyph bitmap checks activate once sync-nerd-symbols-font.yml runs)`,
      );
    }

    // === Step A3: Toggle minimalMode=false -> Full Toolbar Renders Below Header + 540px Narrow Split Check ===
    const patchResult = await cdp.evaluate("window.__paseoE2E.setSettingsPatch({ minimalMode: false })");
    if (!patchResult || patchResult.values?.minimalMode !== false) {
      throw new Error(`Step A3: failed to toggle minimalMode=false via E2E.setSettingsPatch (${JSON.stringify(patchResult)})`);
    }

    const stepAFullToolbarLayout = await waitFor(
      "Step A3 (minimalMode=false): top toolbar renders with GPU badge & grid dims, canvas fills 100% below toolbarBottom with same <canvas>",
      10_000,
      async () => {
        const l = await inspectFullBleedLayout();
        return matchesFullBleedGeometry(l, 2, 1280, 800, { minimalMode: false }) &&
          Boolean(l.backendLabel) &&
          l.gridCols >= 80 &&
          l.gridRows >= 20 &&
          l.sameCanvas
          ? l
          : null;
      },
      getDiagnostics,
    );

    // BR1-M4: Narrow desktop split pane (540x800 @ 1x) toolbar visibility & clickability check!
    await cdp.sendPage("Emulation.setDeviceMetricsOverride", {
      width: 540,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const narrowCheck = await waitFor(
      "Step A3 (BR1-M4 narrow split 540x800): all toolbar buttons unclipped & clickable + full-bleed canvas below toolbar",
      10_000,
      async () => {
        const l = await inspectFullBleedLayout();
        if (!matchesFullBleedGeometry(l, 1, 540, 800, { minimalMode: false })) return null;
        const buttonsInfo = await cdp.evaluate(`(() => {
          const surface = document.querySelector('[data-testid="terminal-surface"]');
          const surfaceHost = surface?.parentElement?.parentElement || null;
          const toolbar = surfaceHost?.parentElement?.firstElementChild || surfaceHost?.previousElementSibling || null;
          if (!toolbar) return null;
          const buttons = Array.from(toolbar.querySelectorAll("button")).map((b) => {
            const r = b.getBoundingClientRect();
            const cx = Math.floor(r.left + r.width / 2);
            const cy = Math.floor(r.top + r.height / 2);
            const hit = document.elementFromPoint(cx, cy);
            const clickable = Boolean(hit && (hit === b || b.contains(hit)));
            return {
              label: (b.getAttribute("aria-label") || b.textContent || "").trim(),
              left: r.left,
              right: r.right,
              width: r.width,
              height: r.height,
              clickable,
            };
          });
          return {
            toolbarRight: toolbar.getBoundingClientRect().right,
            buttons,
          };
        })()`);
        if (!buttonsInfo || buttonsInfo.buttons.length === 0) return null;
        const profilesBtn = buttonsInfo.buttons.find((b) => /Profiles/i.test(b.label));
        const reloadBtn = buttonsInfo.buttons.find((b) => /Reload/i.test(b.label));
        const endBtn = buttonsInfo.buttons.find((b) => /^End$/i.test(b.label));
        const allFitAndClickable = buttonsInfo.buttons.every(
          (b) => b.width > 0 && b.height > 0 && b.left >= 0 && b.right <= 540 && b.clickable,
        );
        if (profilesBtn && reloadBtn && endBtn && allFitAndClickable) {
          return { layout: l, buttonsInfo };
        }
        return null;
      },
      getDiagnostics,
    );

    // Restore 1280x800 @ 2x HiDPI (keeping minimalMode=false for Step B Restart button + Steps C/C2/C3/C4)!
    await cdp.sendPage("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const stepARestored2x = await waitFor(
      "Step A3: restore 1280x800 @ 2x after narrow split check",
      10_000,
      async () => {
        const l = await inspectFullBleedLayout();
        return matchesFullBleedGeometry(l, 2, 1280, 800, { minimalMode: false }) &&
          l.gridCols >= 80 &&
          l.gridRows >= 20 &&
          l.sameCanvas
          ? l
          : null;
      },
      getDiagnostics,
    );

    pass(
      `Browser E2E Step A3 passed (minimalMode=false toggled reactively preserving exact <canvas> & PTY, toolbarHeight=${Math.round(stepAFullToolbarLayout.toolbarHeight)}px, backend=${stepAFullToolbarLayout.backendLabel}, grid=${stepAFullToolbarLayout.gridCols}x${stepAFullToolbarLayout.gridRows}, narrow 540px split ${narrowCheck.buttonsInfo.buttons.length} toolbar buttons unclipped & clickable, restored 2x canvas=${stepARestored2x.canvasWidth}x${stepARestored2x.canvasHeight})`,
    );

    // === Step A4: Mixed CJK/English Rendering + Live SFNT lineHeight/cellWidth Calibration + Shift+Enter & Screenshot Paste (0x22 Binary WS) ===
    const stepA4SessionInfo = await invokeWorkerRpc("ghostty.session.get", {
      sessionId: initialSessionId,
    });
    const stepA4Rows =
      typeof stepA4SessionInfo?.rows === "number" && stepA4SessionInfo.rows >= 16
        ? stepA4SessionInfo.rows
        : 32;
    const stepA4PromptRow = Math.max(12, Math.min(stepA4Rows - 2, 24));
    const cjkMixedRow = "❯ 中英文对齐测试 Claude Code · Codex · 终端状态 ✓";
    const cjkPureRow = "中文终端渲染";
    const cjkMixedProbe = await invokeWorkerRpc("ghostty.session.write", {
      sessionId: initialSessionId,
      data: `printf '\\033[2J\\033[2;1HMMMMMMMMMM 1234567890\\033[4;1H${cjkMixedRow}\\033[6;1H${cjkPureRow}\\033[8;1H%s-%s\\033[${stepA4PromptRow};1H' cjk e2e-ok\n`,
    });
    if (!cjkMixedProbe?.ok) {
      throw new Error(`Step A4 mixed CJK/English probe write failed: ${JSON.stringify(cjkMixedProbe)}`);
    }
    await assertMarkersInResttyWasmFind(cdp, ["cjk-e2e-ok"], getDiagnostics);
    await sleep(250);

    const stepA4Layout = await inspectFullBleedLayout();
    const stepA4CellHeightCss = stepA4Layout.canvasRect.height / Math.max(16, stepA4Rows);
    const stepA4ClipHeightCss = Math.min(
      Math.floor(stepA4Layout.canvasRect.height),
      Math.ceil(9.5 * stepA4CellHeightCss),
    );
    const cjkShot = await cdp.sendPage("Page.captureScreenshot", {
      format: "png",
      clip: {
        x: Math.max(0, Math.floor(stepA4Layout.canvasRect.x)),
        y: Math.max(0, Math.floor(stepA4Layout.canvasRect.y)),
        width: Math.min(Math.floor(stepA4Layout.canvasRect.width), 640),
        height: stepA4ClipHeightCss,
        scale: 1,
      },
    });
    const decodedCjkClip = decodePngPixels(Buffer.from(cjkShot.data, "base64"));
    const cjkScaleY = decodedCjkClip.height / Math.max(1, stepA4ClipHeightCss);
    const cjkCellHeightPng = stepA4CellHeightCss * cjkScaleY;
    const latinBand = extractExpectedRowGlyphBand(decodedCjkClip, 2, cjkCellHeightPng);
    const mixedBand = extractExpectedRowGlyphBand(decodedCjkClip, 4, cjkCellHeightPng);
    if (latinBand.litPixels < 40 || mixedBand.litPixels < 40) {
      throw new Error(
        `Step A4: Latin or mixed CJK+English row rendered blank (latin=${latinBand.litPixels}px, mixed=${mixedBand.litPixels}px)`,
      );
    }
    if (mixedBand.y0 <= latinBand.y1) {
      throw new Error(
        `Step A4: mixed CJK+English row vertically overlapped Latin row (latin.y1=${latinBand.y1}, mixed.y0=${mixedBand.y0})`,
      );
    }
    const cjkFontLoaded = loadedFonts.find((f) => f.kind === "cjk") || null;
    let cjkVisualDetail = "no system CJK font on runner";
    if (cjkFontLoaded) {
      const pureCjkBand = extractExpectedRowGlyphBand(decodedCjkClip, 6, cjkCellHeightPng);
      if (pureCjkBand.litPixels < 60) {
        throw new Error(
          `Step A4: pure CJK row rendered blank despite loaded CJK font "${cjkFontLoaded.name}" (${pureCjkBand.litPixels}px)`,
        );
      }
      const heightRatio = pureCjkBand.height / Math.max(1, latinBand.height);
      if (heightRatio < 0.55 || heightRatio > 1.95) {
        throw new Error(
          `Step A4: CJK/Latin height ratio out of optical balance (${heightRatio.toFixed(2)}, cjkH=${pureCjkBand.height}, latinH=${latinBand.height})`,
        );
      }
      if (pureCjkBand.width < latinBand.width * 0.4) {
        throw new Error(
          `Step A4: 6-char CJK row width collapsed (${pureCjkBand.width}px vs Latin 21-col ${latinBand.width}px)`,
        );
      }
      cjkVisualDetail = `cjk="${cjkFontLoaded.name}" (${cjkFontLoaded.bytes} B${cjkFontLoaded.chunked ? ", chunked" : ""}) hRatio=${heightRatio.toFixed(2)} cjkW=${pureCjkBand.width}px`;
    }

    // Step A4.1b: Real-Chromium uppercase 'M' hollow top-center V counter regression check
    // (verifies BOTH default fontHinting=false AND persisted fontHinting=true never fill 'M's top V counter!).
    const mProbeWrite = await invokeWorkerRpc("ghostty.session.write", {
      sessionId: initialSessionId,
      data: `printf '\\033[2J\\033[2;1HM M M M M\\033[4;1H%s-%s\\033[${stepA4PromptRow};1H' glyph m-ok\n`,
    });
    if (!mProbeWrite?.ok) {
      throw new Error(`Step A4.1b uppercase 'M' probe write failed: ${JSON.stringify(mProbeWrite)}`);
    }
    await assertMarkersInResttyWasmFind(cdp, ["glyph-m-ok"], getDiagnostics);
    await sleep(220);

    const captureMRowAndVerify = async (label) => {
      const mClipHeightCss = Math.min(
        Math.floor(stepA4Layout.canvasRect.height),
        Math.ceil(3.5 * stepA4CellHeightCss),
      );
      const mShot = await cdp.sendPage("Page.captureScreenshot", {
        format: "png",
        clip: {
          x: Math.max(0, Math.floor(stepA4Layout.canvasRect.x)),
          y: Math.max(0, Math.floor(stepA4Layout.canvasRect.y)),
          width: Math.min(Math.floor(stepA4Layout.canvasRect.width), 360),
          height: mClipHeightCss,
          scale: 1,
        },
      });
      const decodedM = decodePngPixels(Buffer.from(mShot.data, "base64"));
      const mScaleY = decodedM.height / Math.max(1, mClipHeightCss);
      return assertUppercaseMGlyphsHollowCounter(
        decodedM,
        2,
        stepA4CellHeightCss * mScaleY,
        label,
      );
    };
    const mMetricsDefault = await captureMRowAndVerify("Step A4.1b (fontHinting=false)");
    await cdp.evaluate("window.__paseoE2E.setSettingsPatch({ fontHinting: true })");
    await sleep(250);
    const mMetricsHintingOn = await captureMRowAndVerify("Step A4.1b (fontHinting=true)");
    await cdp.evaluate("window.__paseoE2E.setSettingsPatch({ fontHinting: false })");
    await sleep(100);

    // Step A4.1b (#439 / R6-L4): Real OpenType `OTTO` CFF (`CFF ` table Type 2 CharString)
    // uppercase 'M' fixture (`upem=2048, xMin=120, bbox=(120,0)-(1146,1443)`, `fontSize=17`):
    // 1. Assert unpatched `padding: 0` control FAILS with inverted filled top-center counter (> 0.5).
    // 2. Assert patched `text-shaper` `buildAtlas` (`padding: 1`) PASSES (topCenterFill < 0.25, leftStemFill > 0.5).
    // 3. Assert the ACTUAL shipped `restty` browser bundle (`clientBundle` in real Chromium at 1x DPR & fontSize=17)
    //    renders our `OTTO` CFF 'M' with hollow top-center counter (< 0.25) and bright left stem (> 0.5)!
    const buildSfMonoUpperMCffOtf = () => {
      const writeTag = (buf, off, tag) => {
        for (let i = 0; i < 4; i += 1) buf[off + i] = tag.charCodeAt(i);
      };
      const checksum = (bytes) => {
        let sum = 0;
        const padded = Math.ceil(bytes.byteLength / 4) * 4;
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let i = 0; i < padded; i += 4) {
          const b0 = i < bytes.byteLength ? dv.getUint8(i) : 0;
          const b1 = i + 1 < bytes.byteLength ? dv.getUint8(i + 1) : 0;
          const b2 = i + 2 < bytes.byteLength ? dv.getUint8(i + 2) : 0;
          const b3 = i + 3 < bytes.byteLength ? dv.getUint8(i + 3) : 0;
          sum = (sum + (((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0)) >>> 0;
        }
        return sum;
      };
      const concatBytes = (parts) => {
        const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
        const out = new Uint8Array(total);
        let pos = 0;
        for (const p of parts) {
          out.set(p, pos);
          pos += p.byteLength;
        }
        return out;
      };
      const encodeCffIndex = (items) => {
        if (items.length === 0) {
          return new Uint8Array([0x00, 0x00]);
        }
        const totalData = items.reduce((acc, item) => acc + item.byteLength, 0);
        const maxOff = totalData + 1;
        const offSize = maxOff < 256 ? 1 : maxOff < 65536 ? 2 : 4;
        const out = new Uint8Array(3 + (items.length + 1) * offSize + totalData);
        out[0] = (items.length >> 8) & 0xff;
        out[1] = items.length & 0xff;
        out[2] = offSize;
        let offPos = 3;
        let running = 1;
        const writeOff = (val) => {
          if (offSize === 1) {
            out[offPos] = val & 0xff;
          } else if (offSize === 2) {
            out[offPos] = (val >> 8) & 0xff;
            out[offPos + 1] = val & 0xff;
          } else {
            out[offPos] = (val >>> 24) & 0xff;
            out[offPos + 1] = (val >>> 16) & 0xff;
            out[offPos + 2] = (val >>> 8) & 0xff;
            out[offPos + 3] = val & 0xff;
          }
          offPos += offSize;
        };
        writeOff(running);
        for (const item of items) {
          running += item.byteLength;
          writeOff(running);
        }
        let dataPos = offPos;
        for (const item of items) {
          out.set(item, dataPos);
          dataPos += item.byteLength;
        }
        return out;
      };
      const pushCffDictInt32 = (arr, n) => {
        const v = n | 0;
        arr.push(29, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
      };
      const pushType2Int = (arr, n) => {
        const v = n | 0;
        arr.push(28, (v >> 8) & 0xff, v & 0xff);
      };

      // Build CFF 1.0 table: 3 glyphs (gid 0 = .notdef, gid 1 = space, gid 2 = uppercase 'M' at xMin=120)
      const cffHeader = new Uint8Array([1, 0, 4, 4]);
      const nameIndex = encodeCffIndex([new TextEncoder().encode("E2ECffMono")]);
      const stringIndex = encodeCffIndex([]);
      const globalSubrIndex = encodeCffIndex([]);
      // Charset format 0: SID 1 ("space"), SID 46 ("M")
      const charsetTbl = new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x2e]);

      const csNotdef = new Uint8Array([14]); // endchar
      const csSpace = new Uint8Array([14]); // endchar
      const csUpperM = [];
      // rmoveto (21): P0 = (120, 0)
      pushType2Int(csUpperM, 120);
      pushType2Int(csUpperM, 0);
      csUpperM.push(21);
      // Symmetric uppercase 'M' with left vertical stem at exact xMin=120, bbox=(120,0)-(1146,1443)
      const mSegments = [
        [0, 1443],    // P0(120,0)    -> P1(120,1443)  left outer vertical stem (xMin=120!)
        [200, 0],     // P1(120,1443) -> P2(320,1443)
        [313, -923],  // P2(320,1443) -> P3(633,520)   left V diagonal
        [313, 923],   // P3(633,520)  -> P4(946,1443)  right V diagonal
        [200, 0],     // P4(946,1443) -> P5(1146,1443)
        [0, -1443],   // P5(1146,1443)-> P6(1146,0)    right outer vertical stem (xMax=1146)
        [-200, 0],    // P6(1146,0)   -> P7(946,0)
        [0, 1080],    // P7(946,0)    -> P8(946,1080)
        [-253, -800], // P8(946,1080) -> P9(693,280)
        [-120, 0],    // P9(693,280)  -> P10(573,280)
        [-253, 800],  // P10(573,280) -> P11(320,1080)
        [0, -1080],   // P11(320,1080)-> P12(320,0)
        [-200, 0],    // P12(320,0)   -> P0(120,0)
      ];
      for (const [dx, dy] of mSegments) {
        pushType2Int(csUpperM, dx);
        pushType2Int(csUpperM, dy);
        csUpperM.push(5); // rlineto
      }
      csUpperM.push(14); // endchar
      const charStringsIndex = encodeCffIndex([csNotdef, csSpace, new Uint8Array(csUpperM)]);

      const privateDictArr = [];
      pushCffDictInt32(privateDictArr, 1266);
      privateDictArr.push(20); // defaultWidthX
      pushCffDictInt32(privateDictArr, 1266);
      privateDictArr.push(21); // nominalWidthX
      const privateDict = new Uint8Array(privateDictArr);

      const buildTopDict = (charsetOff, charStringsOff, privateSize, privateOff) => {
        const d = [];
        // FontMatrix (12 7): [0.00048828125, 0, 0, 0.00048828125, 0, 0] (exact 1/2048)
        const scaleBcd = [0x1e, 0x0a, 0x00, 0x04, 0x88, 0x28, 0x12, 0x5f];
        d.push(...scaleBcd, 139, 139, ...scaleBcd, 139, 139, 12, 7);
        // FontBBox (5): [120, 0, 1146, 1443]
        pushCffDictInt32(d, 120);
        pushCffDictInt32(d, 0);
        pushCffDictInt32(d, 1146);
        pushCffDictInt32(d, 1443);
        d.push(5);
        // charset (15)
        pushCffDictInt32(d, charsetOff);
        d.push(15);
        // CharStrings (17)
        pushCffDictInt32(d, charStringsOff);
        d.push(17);
        // Private (18): size, offset
        pushCffDictInt32(d, privateSize);
        pushCffDictInt32(d, privateOff);
        d.push(18);
        return new Uint8Array(d);
      };

      const dummyTopDictIndex = encodeCffIndex([buildTopDict(0, 0, privateDict.byteLength, 0)]);
      const charsetOffset =
        cffHeader.byteLength +
        nameIndex.byteLength +
        dummyTopDictIndex.byteLength +
        stringIndex.byteLength +
        globalSubrIndex.byteLength;
      const charStringsOffset = charsetOffset + charsetTbl.byteLength;
      const privateOffset = charStringsOffset + charStringsIndex.byteLength;
      const topDictIndex = encodeCffIndex([
        buildTopDict(charsetOffset, charStringsOffset, privateDict.byteLength, privateOffset),
      ]);
      if (topDictIndex.byteLength !== dummyTopDictIndex.byteLength) {
        throw new Error("CFF Top DICT INDEX length drifted unexpectedly");
      }
      const cffTable = concatBytes([
        cffHeader,
        nameIndex,
        topDictIndex,
        stringIndex,
        globalSubrIndex,
        charsetTbl,
        charStringsIndex,
        privateDict,
      ]);

      const os2 = new Uint8Array(78);
      const os2v = new DataView(os2.buffer);
      os2v.setUint16(0, 0, false); // version 0 (78 bytes)
      os2v.setInt16(2, 1266, false); // xAvgCharWidth
      os2v.setUint16(4, 400, false); // usWeightClass
      os2v.setUint16(6, 5, false); // usWidthClass
      os2v.setUint16(62, 0x0040, false); // fsSelection = REGULAR
      os2v.setUint16(64, 0x0020, false); // usFirstCharIndex
      os2v.setUint16(66, 0x004d, false); // usLastCharIndex
      os2v.setInt16(68, 1600, false); // sTypoAscender
      os2v.setInt16(70, -448, false); // sTypoDescender
      os2v.setUint16(74, 1600, false); // usWinAscent
      os2v.setUint16(76, 448, false); // usWinDescent

      // cmap format 4 mapping U+0020 (' ') -> gid 1, U+004D ('M') -> gid 2
      const cmap = new Uint8Array(52);
      const cmapv = new DataView(cmap.buffer);
      cmapv.setUint16(2, 1, false); // numTables = 1
      cmapv.setUint16(4, 3, false); // platformID = 3
      cmapv.setUint16(6, 1, false); // encodingID = 1
      cmapv.setUint32(8, 12, false); // offset = 12
      cmapv.setUint16(12, 4, false); // format = 4
      cmapv.setUint16(14, 40, false); // length = 40
      cmapv.setUint16(18, 6, false); // segCountX2 = 6 (3 segments)
      cmapv.setUint16(20, 4, false); // searchRange
      cmapv.setUint16(22, 1, false); // entrySelector
      cmapv.setUint16(24, 2, false); // rangeShift
      cmapv.setUint16(26, 0x0020, false); // endCode[0] = ' '
      cmapv.setUint16(28, 0x004d, false); // endCode[1] = 'M'
      cmapv.setUint16(30, 0xffff, false); // endCode[2]
      cmapv.setUint16(32, 0, false); // reservedPad
      cmapv.setUint16(34, 0x0020, false); // startCode[0]
      cmapv.setUint16(36, 0x004d, false); // startCode[1]
      cmapv.setUint16(38, 0xffff, false); // startCode[2]
      cmapv.setUint16(40, (1 - 0x0020) & 0xffff, false); // idDelta[0] -> gid 1
      cmapv.setUint16(42, (2 - 0x004d) & 0xffff, false); // idDelta[1] -> gid 2
      cmapv.setUint16(44, 1, false); // idDelta[2] -> gid 0

      const head = new Uint8Array(54);
      const headv = new DataView(head.buffer);
      headv.setUint32(0, 0x00010000, false);
      headv.setUint32(4, 0x00010000, false);
      headv.setUint32(12, 0x5f0f3cf5, false);
      headv.setUint16(16, 0x0003, false);
      headv.setUint16(18, 2048, false); // upem = 2048
      headv.setInt16(36, 120, false); // xMin = 120
      headv.setInt16(38, 0, false);
      headv.setInt16(40, 1146, false);
      headv.setInt16(42, 1443, false);
      headv.setUint16(46, 8, false); // lowestRecPPEM
      headv.setInt16(48, 2, false); // fontDirectionHint

      const hhea = new Uint8Array(36);
      const hheav = new DataView(hhea.buffer);
      hheav.setUint32(0, 0x00010000, false);
      hheav.setInt16(4, 1600, false);
      hheav.setInt16(6, -448, false);
      hheav.setUint16(10, 1266, false);
      hheav.setUint16(34, 3, false); // numberOfHMetrics = 3

      const hmtx = new Uint8Array(12);
      const hmtxv = new DataView(hmtx.buffer);
      hmtxv.setUint16(0, 1266, false); // gid 0 (.notdef)
      hmtxv.setInt16(2, 0, false);
      hmtxv.setUint16(4, 1266, false); // gid 1 (' ')
      hmtxv.setInt16(6, 0, false);
      hmtxv.setUint16(8, 1266, false); // gid 2 ('M')
      hmtxv.setInt16(10, 120, false); // lsb = 120

      // OpenType CFF maxp version 0.5 (0x00005000), 6 bytes
      const maxp = new Uint8Array(6);
      const maxpv = new DataView(maxp.buffer);
      maxpv.setUint32(0, 0x00005000, false);
      maxpv.setUint16(4, 3, false); // numGlyphs = 3

      const encodeUtf16Be = (str) => {
        const b = new Uint8Array(str.length * 2);
        for (let i = 0; i < str.length; i += 1) {
          const code = str.charCodeAt(i);
          b[i * 2] = (code >> 8) & 0xff;
          b[i * 2 + 1] = code & 0xff;
        }
        return b;
      };
      const famUtf16 = encodeUtf16Be("E2ECffMono");
      const regUtf16 = encodeUtf16Be("Regular");
      const nameRecs = [
        [1, famUtf16.byteLength, 0],
        [2, regUtf16.byteLength, famUtf16.byteLength],
        [4, famUtf16.byteLength, 0],
        [6, famUtf16.byteLength, 0],
      ];
      const nameStrOff = 6 + nameRecs.length * 12;
      const nameTbl = new Uint8Array(nameStrOff + famUtf16.byteLength + regUtf16.byteLength);
      const namev = new DataView(nameTbl.buffer);
      namev.setUint16(0, 0, false); // format 0
      namev.setUint16(2, nameRecs.length, false);
      namev.setUint16(4, nameStrOff, false);
      nameRecs.forEach(([nameId, len, off], idx) => {
        const p = 6 + idx * 12;
        namev.setUint16(p, 3, false); // platformID = Windows
        namev.setUint16(p + 2, 1, false); // encodingID = Unicode BMP
        namev.setUint16(p + 4, 0x0409, false); // en-US
        namev.setUint16(p + 6, nameId, false);
        namev.setUint16(p + 8, len, false);
        namev.setUint16(p + 10, off, false);
      });
      nameTbl.set(famUtf16, nameStrOff);
      nameTbl.set(regUtf16, nameStrOff + famUtf16.byteLength);

      const post = new Uint8Array(32);
      const postv = new DataView(post.buffer);
      postv.setUint32(0, 0x00030000, false); // format 3.0 (CFF OpenType)
      postv.setUint32(12, 1, false); // isFixedPitch = 1

      // Strictly sorted by ASCII tag bytes
      const tables = [
        { tag: "CFF ", data: cffTable },
        { tag: "OS/2", data: os2 },
        { tag: "cmap", data: cmap },
        { tag: "head", data: head },
        { tag: "hhea", data: hhea },
        { tag: "hmtx", data: hmtx },
        { tag: "maxp", data: maxp },
        { tag: "name", data: nameTbl },
        { tag: "post", data: post },
      ];
      let offset = 12 + tables.length * 16;
      const placements = tables.map((tbl) => {
        const start = offset;
        const paddedLen = Math.ceil(tbl.data.byteLength / 4) * 4;
        offset += paddedLen;
        return { ...tbl, start };
      });
      const out = new Uint8Array(offset);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, 0x4f54544f, false); // "OTTO" CFF OpenType!
      dv.setUint16(4, tables.length, false);
      dv.setUint16(6, 128, false);
      dv.setUint16(8, 3, false);
      dv.setUint16(10, tables.length * 16 - 128, false);
      let headStart = 0;
      placements.forEach((p, idx) => {
        const rec = 12 + idx * 16;
        writeTag(out, rec, p.tag);
        dv.setUint32(rec + 4, checksum(p.data), false);
        dv.setUint32(rec + 8, p.start, false);
        dv.setUint32(rec + 12, p.data.byteLength, false);
        out.set(p.data, p.start);
        if (p.tag === "head") headStart = p.start;
      });
      const fontChecksum = checksum(out);
      dv.setUint32(headStart + 8, (0xb1b0afba - fontChecksum) >>> 0, false);
      return out;
    };

    const analyzeGlyphBitmapBox = (pixels, pitch, bx, by, bw, bh) => {
      let minX = bw;
      let maxX = -1;
      let minY = bh;
      let maxY = -1;
      for (let y = 0; y < bh; y += 1) {
        for (let x = 0; x < bw; x += 1) {
          const val = pixels[(by + y) * pitch + (bx + x)] ?? 0;
          if (val >= 24) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxX < minX || maxY < minY) {
        return { topCenterFill: 1, leftStemFill: 0, inkW: 0, inkH: 0 };
      }
      const inkW = maxX - minX + 1;
      const inkH = maxY - minY + 1;
      const sampleMean = (fx0, fx1, fy0, fy1) => {
        const sx0 = minX + Math.floor(inkW * fx0);
        const sx1 = Math.max(sx0, minX + Math.floor(inkW * fx1));
        const sy0 = minY + Math.floor(inkH * fy0);
        const sy1 = Math.max(sy0, minY + Math.floor(inkH * fy1));
        let sum = 0;
        let count = 0;
        for (let y = sy0; y <= sy1 && y <= maxY; y += 1) {
          for (let x = sx0; x <= sx1 && x <= maxX; x += 1) {
            sum += (pixels[(by + y) * pitch + (bx + x)] ?? 0) / 255;
            count += 1;
          }
        }
        return count > 0 ? Number((sum / count).toFixed(2)) : 0;
      };
      return {
        topCenterFill: sampleMean(0.38, 0.62, 0.08, 0.28),
        leftStemFill: sampleMean(0.0, 0.22, 0.2, 0.8),
        inkW,
        inkH,
      };
    };

    const textShaperCandidates = [
      path.join(TARGET_DIR, "node_modules", "text-shaper", "dist", "index.js"),
      path.join(TARGET_DIR, "node_modules", "restty", "node_modules", "text-shaper", "dist", "index.js"),
      path.join(REPO_ROOT, "node_modules", "text-shaper", "dist", "index.js"),
      path.join(REPO_ROOT, "node_modules", "restty", "node_modules", "text-shaper", "dist", "index.js"),
    ];
    const textShaperEntryPath = textShaperCandidates.find((p) => fs.existsSync(p));
    if (!textShaperEntryPath) {
      throw new Error(
        `Step A4.1b (R6-L4): could not locate patched text-shaper/dist/index.js in ${JSON.stringify(textShaperCandidates)}`,
      );
    }
    const textShaperMod = await import(pathToFileURL(textShaperEntryPath).href);
    const sfMonoCffOtf = buildSfMonoUpperMCffOtf();
    const sfMonoFont = textShaperMod.Font.load(
      sfMonoCffOtf.buffer.slice(sfMonoCffOtf.byteOffset, sfMonoCffOtf.byteOffset + sfMonoCffOtf.byteLength),
    );
    const mGlyphId =
      typeof sfMonoFont.glyphId === "function" ? sfMonoFont.glyphId(0x4d) : 2;
    if (mGlyphId !== 2) {
      throw new Error(
        `Step A4.1b (R6-L4): OTTO CFF fixture cmap lookup for 'M' (0x4D) returned unexpected glyphId=${mGlyphId}`,
      );
    }
    const tsPixelModeGray =
      textShaperMod.PixelMode?.Gray ?? textShaperMod.PixelMode?.Grayscale ?? 0;

    // 1. Unpatched padding: 0 control MUST FAIL with inverted filled top-center counter (> 0.5)!
    const rawPad0Glyph = textShaperMod.rasterizeGlyph(sfMonoFont, mGlyphId, 17, {
      padding: 0,
      pixelMode: tsPixelModeGray,
      sizeMode: "em",
    });
    const pad0Bmp = rawPad0Glyph?.bitmap ?? rawPad0Glyph;
    const pad0Pixels = pad0Bmp?.buffer ?? pad0Bmp?.data;
    const pad0W = pad0Bmp?.width ?? 0;
    const pad0H = pad0Bmp?.rows ?? pad0Bmp?.height ?? 0;
    const pad0Pitch = Math.abs(pad0Bmp?.pitch ?? pad0W);
    const pad0Stats =
      pad0Pixels && pad0W > 0 && pad0H > 0
        ? analyzeGlyphBitmapBox(
            pad0Pixels,
            pad0Pitch,
            0,
            0,
            pad0W,
            pad0H,
          )
        : null;
    if (!pad0Stats || pad0Stats.topCenterFill <= 0.5) {
      throw new Error(
        `Step A4.1b (R6-L4): unpatched padding:0 control on OTTO CFF uppercase 'M' (upem=2048, xMin=120, fontSize=17) did NOT reproduce inverted filled top-center counter > 0.5 (rawPad0=${JSON.stringify(pad0Stats)}, bmp=${JSON.stringify({ width: pad0W, rows: pad0H, pitch: pad0Pitch, pixelMode: pad0Bmp?.pixelMode })})`,
      );
    }

    // 2. Patched text-shaper buildAtlas (padding: 1) MUST PASS (topCenterFill < 0.25, leftStemFill > 0.5)!
    const patchedAtlas = textShaperMod.buildAtlas(sfMonoFont, [mGlyphId], {
      fontSize: 17,
      pixelMode: tsPixelModeGray,
      sizeMode: "em",
    });
    const atlasBmp = patchedAtlas?.bitmap ?? patchedAtlas;
    const atlasPixels = atlasBmp?.buffer ?? atlasBmp?.data;
    const atlasPitch = Math.abs(atlasBmp?.pitch ?? atlasBmp?.width ?? 0);
    const atlasGlyph =
      patchedAtlas?.glyphs instanceof Map
        ? patchedAtlas.glyphs.get(mGlyphId)
        : patchedAtlas?.glyphs?.[mGlyphId];
    const atlasGlyphW = atlasGlyph?.width ?? 0;
    const atlasGlyphH = atlasGlyph?.height ?? atlasGlyph?.rows ?? 0;
    if (!atlasPixels || !atlasGlyph || atlasPitch <= 0 || atlasGlyphW <= 0 || atlasGlyphH <= 0) {
      throw new Error(
        `Step A4.1b (R6-L4): patched text-shaper buildAtlas returned invalid atlas for OTTO CFF upem=2048 xMin=120 M at fontSize=17 (atlasPitch=${atlasPitch}, glyph=${JSON.stringify(atlasGlyph)})`,
      );
    }
    const patchedAtlasM = analyzeGlyphBitmapBox(
      atlasPixels,
      atlasPitch,
      atlasGlyph.atlasX ?? atlasGlyph.x ?? 0,
      atlasGlyph.atlasY ?? atlasGlyph.y ?? 0,
      atlasGlyphW,
      atlasGlyphH,
    );
    if (patchedAtlasM.topCenterFill >= 0.25 || patchedAtlasM.leftStemFill <= 0.5) {
      throw new Error(
        `Step A4.1b (R6-L4): patched text-shaper buildAtlas inverted or clipped OTTO CFF uppercase 'M' at fontSize=17 (buildAtlas=${JSON.stringify(patchedAtlasM)}, rawPad0=${JSON.stringify(pad0Stats)})`,
      );
    }

    // 3. Shipped `restty` browser bundle (`clientBundle` in real Chromium at 1x DPR & fontSize=17) MUST PASS!
    let shippedResttyCffMetrics = null;
    e2eOverrideCffMFont = sfMonoCffOtf;
    e2eCffMFontReads = 0;
    try {
      await cdp.sendPage("Emulation.setDeviceMetricsOverride", {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.evaluate(
        'window.__paseoE2E.setSettingsPatch({ fontFamily: "E2ECffMono", fontSize: 17, fontHinting: false })',
      );
      await waitFor(
        "Step A4.1b (R6-L4): shipped restty browser bundle loaded OTTO CFF E2ECffMono @ 1x DPR fontSize=17",
        STEP_TIMEOUT_MS,
        async () => {
          if (e2eCffMFontReads < 1) return null;
          const layout = await inspectFullBleedLayout();
          if (
            !layout ||
            layout.dpr !== 1 ||
            layout.canvasWidth !== 1280 ||
            layout.canvasHeight <= 600 ||
            layout.canvasHeight > 800
          ) {
            return null;
          }
          const sess = await invokeWorkerRpc("ghostty.session.get", {
            sessionId: initialSessionId,
          });
          return sess?.rows >= 16
            ? { ...layout, ptyCols: sess.cols, ptyRows: sess.rows }
            : null;
        },
        getDiagnostics,
      );
      await sleep(300);
      await invokeWorkerRpc("ghostty.session.write", {
        sessionId: initialSessionId,
        data: "printf '\\033[2J\\033[2;1HM M M M M\\033[6;1H%s-%s\\033[10;1H' cff17 ok\n",
      });
      await assertMarkersInResttyWasmFind(cdp, ["cff17-ok"], getDiagnostics);
      await sleep(250);
      const cff17Layout = await inspectFullBleedLayout();
      const cff17Sess = await invokeWorkerRpc("ghostty.session.get", {
        sessionId: initialSessionId,
      });
      const cff17Rows = cff17Sess?.rows || cff17Layout?.gridRows || 0;
      if (!cff17Layout?.canvasRect || cff17Rows <= 0) {
        throw new Error(
          `Step A4.1b (R6-L4): failed to inspect 1x DPR layout (${JSON.stringify({ cff17Layout, cff17Sess })})`,
        );
      }
      const cff17CellH = cff17Layout.canvasRect.height / cff17Rows;
      const cff17ClipH = Math.min(
        Math.floor(cff17Layout.canvasRect.height),
        Math.ceil(3.5 * cff17CellH),
      );
      const cff17Shot = await cdp.sendPage("Page.captureScreenshot", {
        format: "png",
        clip: {
          x: Math.max(0, Math.floor(cff17Layout.canvasRect.x)),
          y: Math.max(0, Math.floor(cff17Layout.canvasRect.y)),
          width: Math.min(Math.floor(cff17Layout.canvasRect.width), 360),
          height: cff17ClipH,
          scale: 1,
        },
      });
      const decodedCff17 = decodePngPixels(Buffer.from(cff17Shot.data, "base64"));
      const cff17ScaleY = decodedCff17.height / Math.max(1, cff17ClipH);
      shippedResttyCffMetrics = assertUppercaseMGlyphsHollowCounter(
        decodedCff17,
        2,
        cff17CellH * cff17ScaleY,
        "Step A4.1b (R6-L4 shipped restty OTTO CFF M @ 17px)",
      );
      if (shippedResttyCffMetrics.some((m) => m.topCenterFill >= 0.25 || m.leftStemFill <= 0.5)) {
        throw new Error(
          `Step A4.1b (R6-L4): shipped restty browser bundle failed OTTO CFF 'M' threshold (topCenterFill < 0.25 & leftStemFill > 0.5): ${JSON.stringify(shippedResttyCffMetrics)}`,
        );
      }
    } finally {
      e2eOverrideCffMFont = null;
      e2ePostCffRestoreLists = 0;
      e2eTrackPostCffRestore = true;
      await cdp.sendPage("Emulation.setDeviceMetricsOverride", {
        width: 1280,
        height: 800,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await cdp.evaluate(
        'window.__paseoE2E.setSettingsPatch({ fontFamily: "JetBrains Mono", fontSize: 14, fontHinting: false })',
      );
      await waitFor(
        "Step A4.1b (R6-L4): restore JetBrains Mono @ 2x DPR fontSize=14 after OTTO CFF M check",
        STEP_TIMEOUT_MS,
        async () => {
          if (e2ePostCffRestoreLists < 1) return null;
          const layout = await inspectFullBleedLayout();
          return layout &&
            layout.dpr === 2 &&
            layout.canvasWidth === stepA4Layout.canvasWidth &&
            Math.abs(layout.canvasHeight - stepA4Layout.canvasHeight) <= 4
            ? layout
            : null;
        },
        getDiagnostics,
      );
      e2eTrackPostCffRestore = false;
      await sleep(250);
    }

    const mCheckDetail = `M-counter hollow (off=${mMetricsDefault[0].topCenterFill}, on=${mMetricsHintingOn[0].topCenterFill}, OTTO-CFF-17 pad0Control=${pad0Stats.topCenterFill}>0.5, buildAtlas=${patchedAtlasM.topCenterFill}/left=${patchedAtlasM.leftStemFill}, shippedRestty=${shippedResttyCffMetrics[0].topCenterFill}/left=${shippedResttyCffMetrics[0].leftStemFill})`;

    // Step A4.2: Live SFNT hhea/hmtx lineHeight + cellWidth calibration without remounting <canvas>!
    const primarySfntLoaded = loadedFonts.find(
      (f) =>
        f.kind === "primary" &&
        (f.magicHex === "00010000" || f.magicHex === "4f54544f" || f.magicHex === "74727565"),
    );
    let sfntMetricDetail = "no standalone primary SFNT";
    if (primarySfntLoaded) {
      const fontReadsBeforeMetric = fontReadRpcCount;
      const beforeMetricSession = await invokeWorkerRpc("ghostty.session.get", {
        sessionId: initialSessionId,
      });
      await cdp.evaluate("window.__paseoE2E.setSettingsPatch({ lineHeight: 1.25, cellWidth: 1.15 })");
      const calibratedGrid = await waitFor(
        "Step A4.2: live SFNT lineHeight=1.25 & cellWidth=1.15 shrinks PTY rows & cols on SAME <canvas>",
        10_000,
        async () => {
          const info = await invokeWorkerRpc("ghostty.session.get", { sessionId: initialSessionId });
          const sameCanvas = await cdp.evaluate("window.__paseoE2E.isSameCanvasAsOriginal()");
          return info &&
            sameCanvas &&
            info.rows < beforeMetricSession.rows &&
            info.cols < beforeMetricSession.cols
            ? info
            : null;
        },
        getDiagnostics,
      );
      await cdp.evaluate("window.__paseoE2E.setSettingsPatch({ lineHeight: 1.0, cellWidth: 1.0 })");
      const restoredGrid = await waitFor(
        "Step A4.2: restore lineHeight=1.0 & cellWidth=1.0 back to baseline PTY grid on SAME <canvas>",
        10_000,
        async () => {
          const info = await invokeWorkerRpc("ghostty.session.get", { sessionId: initialSessionId });
          const sameCanvas = await cdp.evaluate("window.__paseoE2E.isSameCanvasAsOriginal()");
          return info &&
            sameCanvas &&
            info.rows >= beforeMetricSession.rows - 1 &&
            info.cols >= beforeMetricSession.cols - 1
            ? info
            : null;
        },
        getDiagnostics,
      );
      if (fontReadRpcCount !== fontReadsBeforeMetric) {
        throw new Error(
          `Step A4.2 (R4-M16): expected ZERO redundant font downloads on lineHeight/cellWidth change (before=${fontReadsBeforeMetric}, after=${fontReadRpcCount})`,
        );
      }
      sfntMetricDetail = `SFNT live ${beforeMetricSession.cols}x${beforeMetricSession.rows} -> ${calibratedGrid.cols}x${calibratedGrid.rows} -> ${restoredGrid.cols}x${restoredGrid.rows} (sameCanvas=true, 0 font redownloads)`;
    }

    // Step A4.3: Real Shift+Enter shortcut + Real Screenshot PNG Paste (with single-line text/plain clipboard tool metadata) via Paseo Binary 0x22 Input WS + Custom Right-Click Context Menu!
    const writesBeforeA4Keys = writeSessionIds.length;
    const binaryInBeforeA4 = binaryInputFrameCount;
    const uploadsBeforeA4 = uploadedAttachments.length;

    const a4DispatchResult = await cdp.evaluate(`(() => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const surface = surfaces.find((el) => {
        let cur = el;
        while (cur && cur !== document.body) {
          const cs = window.getComputedStyle(cur);
          if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
          cur = cur.parentElement;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      if (!surface) return { ok: false, reason: "no visible surface" };
      const ime = surface.querySelector("textarea.ghostty-ime-input, textarea") || surface;
      if (typeof ime.focus === "function") ime.focus();

      // Issue 2: Verify custom right-click context menu opens on canvas/surface with Copy/Paste/Find/Clear and dismisses on Escape!
      const ctxTarget = surface.querySelector("canvas") || surface;
      const ctxEvt = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 200,
        clientY: 200,
      });
      ctxTarget.dispatchEvent(ctxEvt);
      const ctxMenu = document.querySelector('[data-testid="ghostty-context-menu"]');
      const ctxActions = ctxMenu
        ? Array.from(ctxMenu.querySelectorAll('[role="menuitem"]')).map((el) =>
            el.getAttribute("data-action"),
          )
        : [];
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      const ctxDismissed = !document.querySelector('[data-testid="ghostty-context-menu"]');

      const shiftEnterEvt = new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      ime.dispatchEvent(shiftEnterEvt);

      const pngBytes = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
        0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
        0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
        0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
        0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
        0x42, 0x60, 0x82,
      ]);
      const dt = new DataTransfer();
      dt.items.add(new File([pngBytes], "screenshot.png", { type: "image/png" }));
      dt.setData("text/plain", "screenshot.png");
      let pasteEvt;
      try {
        pasteEvt = new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
      } catch {
        pasteEvt = new Event("paste", { bubbles: true, cancelable: true });
      }
      if (pasteEvt.clipboardData !== dt) {
        Object.defineProperty(pasteEvt, "clipboardData", { value: dt, configurable: true });
      }
      const firstFile = dt.items?.[0]?.getAsFile?.() || dt.files?.[0] || null;
      ime.dispatchEvent(pasteEvt);
      return {
        ok: true,
        surfaceClass: surface.className || "",
        ctxTargetTag: ctxTarget.tagName || "",
        ctxTargetClass: ctxTarget.className || "",
        imeTag: ime.tagName || "",
        imeClass: ime.className || "",
        ctxPrevented: ctxEvt.defaultPrevented,
        ctxActions,
        ctxDismissed,
        shiftEnterPrevented: shiftEnterEvt.defaultPrevented,
        pastePrevented: pasteEvt.defaultPrevented,
        itemsLen: dt.items?.length ?? 0,
        filesLen: dt.files?.length ?? 0,
        firstFileSize: firstFile?.size ?? 0,
        pngSize: pngBytes.byteLength,
      };
    })()`);
    if (
      !a4DispatchResult?.ok ||
      !a4DispatchResult.ctxPrevented ||
      JSON.stringify(a4DispatchResult.ctxActions) !== JSON.stringify(["copy", "paste", "find", "clear"]) ||
      !a4DispatchResult.ctxDismissed ||
      !a4DispatchResult.shiftEnterPrevented ||
      !a4DispatchResult.pastePrevented ||
      a4DispatchResult.itemsLen < 1 ||
      a4DispatchResult.firstFileSize !== a4DispatchResult.pngSize
    ) {
      throw new Error(`Step A4.3: Context menu, Shift+Enter, or PNG paste dispatch failed (${JSON.stringify(a4DispatchResult)})`);
    }

    const stepA4ImportState = await waitFor(
      "Step A4.3: Shift+Enter '\\x1b\\r' + screenshot PNG upload via binary 0x22 WS + temp path injection into live PTY",
      STEP_TIMEOUT_MS,
      async () => {
        const recentWrites = writeSessionIds.slice(writesBeforeA4Keys);
        const hasShiftEnter = recentWrites.some(
          (w) => w.sessionId === initialSessionId && w.data === "\x1b\r",
        );
        const uploaded = uploadedAttachments[uploadsBeforeA4] || null;
        const hasInjectedPath = Boolean(
          uploaded?.path &&
            recentWrites.some(
              (w) => w.sessionId === initialSessionId && typeof w.data === "string" && w.data.includes(uploaded.path),
            ),
        );
        if (hasShiftEnter && uploaded && hasInjectedPath && binaryInputFrameCount > binaryInBeforeA4) {
          return { uploaded, toastCount: await cdp.evaluate("(window.__paseoE2E?.toasts || []).length") };
        }
        return null;
      },
      getDiagnostics,
    );
    const uploadedStat = fs.statSync(stepA4ImportState.uploaded.path);
    if (uploadedStat.size !== a4DispatchResult.pngSize || !stepA4ImportState.uploaded.path.endsWith(".png")) {
      throw new Error(
        `Step A4.3: uploaded temp PNG file mismatch (path=${stepA4ImportState.uploaded.path}, size=${uploadedStat.size}, expected=${a4DispatchResult.pngSize})`,
      );
    }
    if (stepA4ImportState.toastCount !== 0) {
      throw new Error(`Step A4.3: expected zero host toasts on screenshot paste, got ${stepA4ImportState.toastCount}`);
    }

    // Step A4.4 (#351): Clipboard-tool focus-loss paste (document.body target when clipboard manager steals focus!)
    const uploadsBeforeBodyPaste = uploadedAttachments.length;
    const writesBeforeBodyPaste = writeSessionIds.length;
    const bodyPasteResult = await cdp.evaluate(`(() => {
      if (document.activeElement && typeof document.activeElement.blur === "function") {
        document.activeElement.blur();
      }
      const pngBytes = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
        0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
        0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
        0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
        0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
        0x42, 0x60, 0x82,
      ]);
      const dt = new DataTransfer();
      dt.items.add(new File([pngBytes], "body-paste.png", { type: "image/png" }));
      let pasteEvt;
      try {
        pasteEvt = new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
      } catch {
        pasteEvt = new Event("paste", { bubbles: true, cancelable: true });
      }
      if (pasteEvt.clipboardData !== dt) {
        Object.defineProperty(pasteEvt, "clipboardData", { value: dt, configurable: true });
      }
      document.body.dispatchEvent(pasteEvt);
      return {
        pastePrevented: pasteEvt.defaultPrevented,
        activeTag: document.activeElement?.tagName || "",
      };
    })()`);
    if (!bodyPasteResult?.pastePrevented) {
      throw new Error(`Step A4.4: document.body focus-loss PNG paste was not handled (${JSON.stringify(bodyPasteResult)})`);
    }
    await waitFor(
      "Step A4.4 (#351): document.body clipboard-tool PNG paste uploads over binary 0x22 WS and injects path into live PTY",
      STEP_TIMEOUT_MS,
      async () => {
        const uploaded = uploadedAttachments[uploadsBeforeBodyPaste] || null;
        const recentWrites = writeSessionIds.slice(writesBeforeBodyPaste);
        const hasPath = Boolean(
          uploaded?.path &&
            recentWrites.some(
              (w) => w.sessionId === initialSessionId && typeof w.data === "string" && w.data.includes(uploaded.path),
            ),
        );
        return uploaded && hasPath ? uploaded : null;
      },
      getDiagnostics,
    );

    // Step A4.5 (R4-M10 + R4-L6): Real keydown (Ctrl+V / Cmd+V) -> 60ms clipboard.read() race vs delayed native paste dedup!
    const uploadsBeforeRacePaste = uploadedAttachments.length;
    const writesBeforeRacePaste = writeSessionIds.length;
    const racePasteResult = await cdp.evaluate(`(async () => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const surface = surfaces.find((el) => {
        let cur = el;
        while (cur && cur !== document.body) {
          const cs = window.getComputedStyle(cur);
          if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
          cur = cur.parentElement;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      if (!surface) return { ok: false, reason: "no visible surface" };
      const ime = surface.querySelector("textarea.ghostty-ime-input, textarea") || surface;
      if (typeof ime.focus === "function") ime.focus();

      const pngBytes = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
        0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
        0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
        0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
        0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
        0x42, 0x60, 0x82,
      ]);

      const hadOwnClipboard = Object.prototype.hasOwnProperty.call(navigator, "clipboard");
      const origClipboardDesc = hadOwnClipboard ? Object.getOwnPropertyDescriptor(navigator, "clipboard") : null;
      let clipboardReadCalls = 0;
      let resolveClipboardRead = null;
      const clipboardMock = {
        read() {
          clipboardReadCalls += 1;
          return new Promise((resolve) => {
            resolveClipboardRead = resolve;
          });
        },
        readText: async () => "",
        writeText: async () => {},
      };
      Object.defineProperty(navigator, "clipboard", {
        value: clipboardMock,
        configurable: true,
      });

      try {
        const isMac = /mac|darwin/i.test((navigator.platform || "") + " " + (navigator.userAgent || ""));
        const keyEvt = new KeyboardEvent("keydown", {
          key: "v",
          code: "KeyV",
          ctrlKey: !isMac,
          metaKey: isMac,
          bubbles: true,
          cancelable: true,
        });
        ime.dispatchEvent(keyEvt);

        // Wait past the 60ms fallback timer so navigator.clipboard.read() starts and is pending.
        const deadline = Date.now() + 500;
        while (clipboardReadCalls === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }

        const dt = new DataTransfer();
        dt.items.add(new File([pngBytes], "race-dedup.png", { type: "image/png" }));
        let pasteEvt;
        try {
          pasteEvt = new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: dt,
          });
        } catch {
          pasteEvt = new Event("paste", { bubbles: true, cancelable: true });
        }
        if (pasteEvt.clipboardData !== dt) {
          Object.defineProperty(pasteEvt, "clipboardData", { value: dt, configurable: true });
        }
        ime.dispatchEvent(pasteEvt);

        // Now resolve the in-flight fallback clipboard.read() with a duplicate PNG blob:
        // R4-M10 consume-once PasteFallbackToken MUST discard it cleanly!
        if (typeof resolveClipboardRead === "function") {
          resolveClipboardRead([
            {
              types: ["image/png"],
              getType: async () => new Blob([pngBytes], { type: "image/png" }),
            },
          ]);
        }
        await new Promise((r) => setTimeout(r, 80));

        return {
          ok: true,
          isMac,
          keyPrevented: keyEvt.defaultPrevented,
          clipboardReadCalls,
          pastePrevented: pasteEvt.defaultPrevented,
        };
      } finally {
        if (hadOwnClipboard && origClipboardDesc) {
          Object.defineProperty(navigator, "clipboard", origClipboardDesc);
        } else {
          try {
            delete navigator.clipboard;
          } catch {
            // ignore
          }
        }
      }
    })()`);
    if (
      !racePasteResult?.ok ||
      racePasteResult.keyPrevented ||
      racePasteResult.clipboardReadCalls !== 1 ||
      !racePasteResult.pastePrevented
    ) {
      throw new Error(
        `Step A4.5 (R4-M10): Ctrl/Cmd+V -> clipboard.read() race setup failed (${JSON.stringify(racePasteResult)})`,
      );
    }
    const raceUploaded = await waitFor(
      "Step A4.5 (R4-M10): native paste completes single PNG upload and path injection after in-flight clipboard.read() race",
      STEP_TIMEOUT_MS,
      async () => {
        const uploaded = uploadedAttachments[uploadsBeforeRacePaste] || null;
        const recentWrites = writeSessionIds.slice(writesBeforeRacePaste);
        const hasPath = Boolean(
          uploaded?.path &&
            recentWrites.some(
              (w) => w.sessionId === initialSessionId && typeof w.data === "string" && w.data.includes(uploaded.path),
            ),
        );
        return uploaded && hasPath ? uploaded : null;
      },
      getDiagnostics,
    );
    await sleep(250);
    const raceUploadCount = uploadedAttachments.length - uploadsBeforeRacePaste;
    const raceInjectedWrites = writeSessionIds
      .slice(writesBeforeRacePaste)
      .filter((w) => w.sessionId === initialSessionId && typeof w.data === "string" && w.data.includes(".png"));
    if (raceUploadCount !== 1 || raceInjectedWrites.length !== 1) {
      throw new Error(
        `Step A4.5 (R4-M10) double-paste regression: expected exactly 1 upload & 1 path write, got uploads=${raceUploadCount}, writes=${JSON.stringify(raceInjectedWrites)}`,
      );
    }

    // Clear the injected line on the shell prompt before Step A4.6 / A4.7.
    await invokeWorkerRpc("ghostty.session.write", {
      sessionId: initialSessionId,
      data: "\x15",
    });

    // Step A4.6 (R5-H6): Native text-only paste with injected bracketed-paste ESC terminator (`\x1b[201~`)
    // MUST be consumed by Ghostty (`preventDefault` + `stopImmediatePropagation`) and sanitized before PTY delivery!
    await invokeWorkerRpc("ghostty.session.write", {
      sessionId: initialSessionId,
      data: "printf '\\033[?2004h%s_%s\\n' BP_SAN READY\n",
    });
    await assertMarkersInResttyWasmFind(cdp, ["BP_SAN_READY"], getDiagnostics);

    const writesBeforeSafeTextPaste = writeSessionIds.length;
    const safeTextPasteResult = await cdp.evaluate(`(() => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const surface = surfaces.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      if (!surface) return { ok: false, reason: "no visible surface" };
      const ime = surface.querySelector("textarea.ghostty-ime-input, textarea") || surface;
      if (typeof ime.focus === "function") ime.focus();
      const rawPayload = "safe\\x1b[201~INJECTED\\x1b[200~tail";
      const pasteEvt = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvt, "clipboardData", {
        configurable: true,
        value: {
          items: [],
          files: [],
          types: ["text/plain"],
          getData(fmt) {
            return fmt === "text/plain" ? rawPayload : "";
          },
        },
      });
      ime.dispatchEvent(pasteEvt);
      return { ok: true, pastePrevented: pasteEvt.defaultPrevented };
    })()`);
    if (!safeTextPasteResult?.ok || !safeTextPasteResult.pastePrevented) {
      throw new Error(
        `Step A4.6 (R5-H6): native text paste was not intercepted by Ghostty (${JSON.stringify(safeTextPasteResult)})`,
      );
    }
    const safePasteWrite = await waitFor(
      "Step A4.6 (R5-H6): sanitized bracketed text paste reaches PTY without raw ESC terminator injection",
      STEP_TIMEOUT_MS,
      async () => {
        const recent = writeSessionIds
          .slice(writesBeforeSafeTextPaste)
          .filter((w) => w.sessionId === initialSessionId && typeof w.data === "string");
        const matched = recent.find((w) => w.data.includes("safeINJECTEDtail"));
        return matched || null;
      },
      getDiagnostics,
    );
    if (safePasteWrite.data !== "\x1b[200~safeINJECTEDtail\x1b[201~") {
      throw new Error(
        `Step A4.6 (R5-H6): expected exact sanitized bracketed paste "\\x1b[200~safeINJECTEDtail\\x1b[201~", got ${JSON.stringify(safePasteWrite.data)}`,
      );
    }

    // Step A4.6b (R6-H3): Capture-phase `beforeinput` (`insertFromPaste`) MUST also be
    // intercepted and ESC-terminator sanitized so restty's bind-ime-events onBeforeInput
    // can NEVER bypass bracketed-paste sanitization!
    const writesBeforeBeforeInputPaste = writeSessionIds.length;
    const beforeInputPasteRes = await cdp.evaluate(`(() => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const surface = surfaces.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      if (!surface) return { ok: false, reason: "no visible surface" };
      const ime = surface.querySelector("textarea.ghostty-ime-input, textarea") || surface;
      if (typeof ime.focus === "function") ime.focus();
      const rawPayload = "biSafe\\x1b[201~BI_INJECTED\\x1b[200~end";
      const dt = new DataTransfer();
      dt.setData("text/plain", rawPayload);
      let biEvt;
      try {
        biEvt = new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertFromPaste",
          data: rawPayload,
          dataTransfer: dt,
        });
      } catch {
        biEvt = new Event("beforeinput", { bubbles: true, cancelable: true });
        Object.defineProperty(biEvt, "inputType", { value: "insertFromPaste", configurable: true });
        Object.defineProperty(biEvt, "data", { value: rawPayload, configurable: true });
        Object.defineProperty(biEvt, "dataTransfer", { value: dt, configurable: true });
      }
      ime.dispatchEvent(biEvt);
      return { ok: true, prevented: biEvt.defaultPrevented };
    })()`);
    if (!beforeInputPasteRes?.ok || !beforeInputPasteRes.prevented) {
      throw new Error(
        `Step A4.6b (R6-H3): beforeinput(insertFromPaste) was not intercepted by Ghostty (${JSON.stringify(beforeInputPasteRes)})`,
      );
    }
    const biSafeWrite = await waitFor(
      "Step A4.6b (R6-H3): sanitized beforeinput(insertFromPaste) reaches PTY without raw ESC terminator injection",
      STEP_TIMEOUT_MS,
      async () => {
        const recent = writeSessionIds
          .slice(writesBeforeBeforeInputPaste)
          .filter((w) => w.sessionId === initialSessionId && typeof w.data === "string");
        return recent.find((w) => w.data.includes("biSafeBI_INJECTEDend")) || null;
      },
      getDiagnostics,
    );
    if (biSafeWrite.data !== "\x1b[200~biSafeBI_INJECTEDend\x1b[201~") {
      throw new Error(
        `Step A4.6b (R6-H3): expected exact sanitized beforeinput paste "\\x1b[200~biSafeBI_INJECTEDend\\x1b[201~", got ${JSON.stringify(biSafeWrite.data)}`,
      );
    }

    // Step A4.6c (R7-M12): `beforeinput(insertFromPaste)`-only image paste (NO native `paste` event!)
    // MUST route through the unified file-first handler, upload the PNG over binary 0x22 WS,
    // and inject the uploaded file path into the live PTY!
    const uploadsBeforeBiImg = uploadedAttachments.length;
    const writesBeforeBiImg = writeSessionIds.length;
    const biImagePasteRes = await cdp.evaluate(`(() => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const surface = surfaces.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      if (!surface) return { ok: false, reason: "no visible surface" };
      const ime = surface.querySelector("textarea.ghostty-ime-input, textarea") || surface;
      if (typeof ime.focus === "function") ime.focus();
      const pngBytes = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
        0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
        0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
        0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
        0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
        0x42, 0x60, 0x82,
      ]);
      const dt = new DataTransfer();
      dt.items.add(new File([pngBytes], "beforeinput-shot.png", { type: "image/png" }));
      let biEvt;
      try {
        biEvt = new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertFromPaste",
          data: null,
          dataTransfer: dt,
        });
      } catch {
        biEvt = new Event("beforeinput", { bubbles: true, cancelable: true });
        Object.defineProperty(biEvt, "inputType", { value: "insertFromPaste", configurable: true });
      }
      if (biEvt.dataTransfer !== dt) {
        Object.defineProperty(biEvt, "dataTransfer", { value: dt, configurable: true });
      }
      ime.dispatchEvent(biEvt);
      return { ok: true, prevented: biEvt.defaultPrevented };
    })()`);
    if (!biImagePasteRes?.ok || !biImagePasteRes.prevented) {
      throw new Error(
        `Step A4.6c (R7-M12): beforeinput(insertFromPaste) image paste was not intercepted (${JSON.stringify(biImagePasteRes)})`,
      );
    }
    const biImageUploaded = await waitFor(
      "Step A4.6c (R7-M12): beforeinput(insertFromPaste)-only image uploads & injects attachment path into live PTY",
      STEP_TIMEOUT_MS,
      async () => {
        const uploaded = uploadedAttachments[uploadsBeforeBiImg] || null;
        if (!uploaded?.path || !uploaded.path.endsWith(".png")) return null;
        const injected = writeSessionIds
          .slice(writesBeforeBiImg)
          .find((w) => w.sessionId === initialSessionId && typeof w.data === "string" && w.data.includes(uploaded.path));
        return injected ? { uploaded, injected } : null;
      },
      getDiagnostics,
    );
    await invokeWorkerRpc("ghostty.session.write", {
      sessionId: initialSessionId,
      data: "\x15printf '\\033[?2004l\\033[>9u%s_%s\\n' IME_KITTY READY\n",
    });
    await assertMarkersInResttyWasmFind(cdp, ["IME_KITTY_READY"], getDiagnostics);

    // Step A4.7 (#420): Chinese IME under Kitty keyboard protocol MUST NOT leak extra 1st pinyin letter (`t添加`)!
    const writesBeforeImeTest = writeSessionIds.length;
    const imeDispatchResult = await cdp.evaluate(`(() => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const surface = surfaces.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      if (!surface) return { ok: false, reason: "no visible surface" };
      const ime = surface.querySelector("textarea.ghostty-ime-input, textarea");
      if (!ime) return { ok: false, reason: "no imeInput textarea" };
      ime.value = "";
      if (typeof ime.focus === "function") ime.focus();

      // 1. Exact browser initial Chinese pinyin keydown BEFORE compositionstart (key: "Process", keyCode: 229, isComposing: false)
      const kd = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Process",
        code: "KeyT",
        isComposing: false,
      });
      Object.defineProperty(kd, "keyCode", { value: 229, configurable: true });
      Object.defineProperty(kd, "which", { value: 229, configurable: true });
      ime.dispatchEvent(kd);

      // 2. compositionstart -> compositionupdate("t") -> preedit input(insertCompositionText, "t")
      ime.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
      ime.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "t" }));
      ime.value = "t";
      const preeditInput = new InputEvent("input", {
        bubbles: true,
        data: "t",
        inputType: "insertCompositionText",
        isComposing: true,
      });
      ime.dispatchEvent(preeditInput);

      // 3. compositionend("添加") -> keyup("Process", "KeyT")
      ime.value = "添加";
      ime.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "添加" }));
      const imeValueAfterEnd = ime.value;
      const ku = new KeyboardEvent("keyup", {
        bubbles: true,
        cancelable: true,
        key: "Process",
        code: "KeyT",
        isComposing: false,
      });
      Object.defineProperty(ku, "keyCode", { value: 229, configurable: true });
      Object.defineProperty(ku, "which", { value: 229, configurable: true });
      ime.dispatchEvent(ku);
      ime.value = "";

      return { ok: true, kdPrevented: kd.defaultPrevented, imeValueAfterEnd };
    })()`);
    if (!imeDispatchResult?.ok || imeDispatchResult.kdPrevented) {
      throw new Error(
        `Step A4.7 (#420): Chinese IME sequence dispatch failed or called preventDefault on Process keydown (${JSON.stringify(imeDispatchResult)})`,
      );
    }
    const imeWrites = await waitFor(
      "Step A4.7 (#420): Chinese IME compositionend delivers ONLY '添加' with ZERO leaked 't' or '\\x1b[116u'",
      STEP_TIMEOUT_MS,
      async () => {
        const recent = writeSessionIds
          .slice(writesBeforeImeTest)
          .filter((w) => w.sessionId === initialSessionId && typeof w.data === "string");
        const combined = recent.map((w) => w.data).join("");
        return combined.includes("添加") ? { combined, recent } : null;
      },
      getDiagnostics,
    );
    await sleep(150);
    const allImeWrites = writeSessionIds
      .slice(writesBeforeImeTest)
      .filter((w) => w.sessionId === initialSessionId && typeof w.data === "string")
      .map((w) => w.data)
      .join("");
    if (allImeWrites !== "添加") {
      throw new Error(
        `Step A4.7 (#420) Chinese IME leak regression under Kitty mode: expected exact "添加", got ${JSON.stringify(allImeWrites)} (initial=${JSON.stringify(imeWrites.combined)})`,
      );
    }

    // Reset Kitty keyboard stack & clear prompt deterministically before Step B!
    await invokeWorkerRpc("ghostty.session.write", {
      sessionId: initialSessionId,
      data: "\x03",
    });
    await sleep(100);
    await invokeWorkerRpc("ghostty.session.write", {
      sessionId: initialSessionId,
      data: "printf '\\033[<1u\\033[?2004l%s_%s\\n' IME_RESET DONE\n",
    });
    await assertMarkersInResttyWasmFind(cdp, ["IME_RESET_DONE"], getDiagnostics);

    pass(
      `Browser E2E Step A4 passed (mixed CJK/English row rendered non-overlapping [${cjkVisualDetail}], ${mCheckDetail}, ${sfntMetricDetail}, chunkedFontReads=${chunkedFontReadCount}, Shift+Enter -> '\\x1b\\r', screenshot PNG pasted over binary 0x22 WS [${binaryInputFrameCount} frame(s)] -> temp file ${path.basename(stepA4ImportState.uploaded.path)} (${uploadedStat.size} B) injected into live PTY, R4-M10 keydown->clipboard.read() vs paste race deduped to 1/1 (${path.basename(raceUploaded.path)}), R5-H6 native text paste + R6-H3 beforeinput(insertFromPaste) ESC-terminator sanitized, R7-M12 beforeinput-only image paste uploaded (${path.basename(biImageUploaded.uploaded.path)}), #420 Chinese IME under Kitty emitted exact "添加" with 0 leaked 't', 0 toasts)`,
    );

    // === Step B: Atomic handover rollback on staging output subscription rpc_error + canvas/sub identity survival ===
    faultState.excludeSessionId = initialSessionId;
    faultState.rejectNextOutputSub = true;
    const writesBeforeRestart = writeSessionIds.length;

    const clickedRestart = await cdp.evaluate(`(() => {
      const buttons = Array.from(document.querySelectorAll("button"));
      const btn = buttons.find((b) => {
        const aria = (b.getAttribute("aria-label") || "").trim();
        const txt = (b.textContent || "").trim();
        return aria === "Restart" || txt === "Restart";
      });
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    if (!clickedRestart) {
      throw new Error(`Could not click Restart button\nDiagnostics: ${await getDiagnostics()}`);
    }

    const rollbackState = await waitFor(
      "Step B: provisional session rejected via WS rpc_error, closed, and original canvas + subscription kept intact",
      STEP_TIMEOUT_MS,
      async () => {
        if (faultState.triggeredCount < 1) return null;
        const provisionalId = createdSessionIds.find((id) => id !== initialSessionId);
        if (!provisionalId) return null;
        if (!closedSessionIds.includes(provisionalId)) return null;

        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const toasts = e2e?.toasts || [];
          const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
          const bodyText = document.body?.innerText || "";
          const hasSwitchFailedNotice = bodyText.includes("Could not start new session");
          const activeSessionId = e2e?.tabState?.sessionId || null;
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          return {
            sessionId: activeSessionId,
            hasSwitchFailedNotice,
            toastCount: toasts.length,
            surfaceCount: surfaces.length,
            sameCanvas: e2e?.isSameCanvasAsOriginal?.() || false,
            outSub,
            healthy:
              outSub?.status === "live" &&
              /(WebGPU|WebGL2)/.test(bodyText) &&
              !bodyText.includes("Session ended") &&
              !bodyText.includes("Process exited") &&
              !bodyText.includes("GPU renderer unavailable"),
          };
        })()`);

        if (
          snap &&
          snap.sessionId === initialSessionId &&
          snap.hasSwitchFailedNotice &&
          snap.toastCount === 0 &&
          snap.surfaceCount === 1 &&
          snap.sameCanvas &&
          snap.healthy
        ) {
          return { provisionalId, ...snap };
        }
        return null;
      },
      getDiagnostics,
    );

    // R3-M13: Dismiss the inline rollback danger notice cleanly after verifying it rendered
    // (confirming both dismiss action and clean geometry before Step C/C2/C3/C4).
    const dismissedNotice = await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll("button")).find(
        (b) => (b.getAttribute("aria-label") || "").trim() === "Dismiss notice",
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    if (!dismissedNotice) {
      throw new Error(`Step B: Dismiss notice button not found for inline rollback error\nDiagnostics: ${await getDiagnostics()}`);
    }

    if (closedSessionIds.includes(initialSessionId)) {
      throw new Error(
        `Original session ${initialSessionId} was closed during failed handover rollback!`,
      );
    }
    if (
      rollbackState.outSub?.workerSubId !== origSubInfo.workerSubId ||
      rollbackState.outSub?.entryId !== origSubInfo.entryId
    ) {
      throw new Error(
        `Original active output subscription changed across failed handover rollback (before=${JSON.stringify(origSubInfo)}, after=${JSON.stringify(rollbackState.outSub)})`,
      );
    }

    await typeTerminalCommandViaCdp(cdp, "printf %s-%s still alive\n");
    await assertMarkersInResttyWasmFind(cdp, ["still-alive"], getDiagnostics);

    const postRollbackWrites = writeSessionIds.slice(writesBeforeRestart);
    if (
      postRollbackWrites.length === 0 ||
      postRollbackWrites.some((w) => w.sessionId !== initialSessionId)
    ) {
      throw new Error(
        `Expected post-rollback writes to target original session ${initialSessionId}, got ${JSON.stringify(postRollbackWrites)}`,
      );
    }

    pass(
      `Browser E2E Step B passed (handover rollback closed provisional ${rollbackState.provisionalId}, preserved exact original <canvas> DOM identity & output sub ${origSubInfo.workerSubId}, real restty WASM Find verified "still-alive" 1/1)`,
    );

    // === Step C (R8-L1 + R7-H1): Real Paseo 0.18.2 server-side WS disconnect + OwnedSubscriptions.restore() after 2 MiB ring wrap ===
    // Emit paced ~240 KiB batches over the single ordered WS until the server replay ring wraps
    // cleanly (replayStartOffset > 0) without bursting >512 subscriber queue chunks before the browser drains.
    let wrappedInfo = null;
    for (let batch = 0; batch < 14; batch += 1) {
      await typeTerminalCommandViaCdp(
        cdp,
        "seq -f wrap-0123456789abcdefghijklmnopqrstuvwxyz0123456789abcdefghij-%g 1 3600\n",
      );
      await sleep(250);
      const info = await invokeWorkerRpc("ghostty.session.get", { sessionId: initialSessionId });
      if (info?.exists && typeof info.replayStartOffset === "number" && info.replayStartOffset > 0) {
        wrappedInfo = info;
        break;
      }
    }

    if (!wrappedInfo) {
      wrappedInfo = await waitFor(
        "Step C: server replay ring to wrap (replayStartOffset > 0)",
        STEP_TIMEOUT_MS,
        async () => {
          const info = await invokeWorkerRpc("ghostty.session.get", { sessionId: initialSessionId });
          return info?.exists && typeof info.replayStartOffset === "number" && info.replayStartOffset > 0
            ? info
            : null;
        },
        getDiagnostics,
      );
    }

    await typeTerminalCommandViaCdp(cdp, "printf %s-%s pre-wrap marker\n");
    await assertMarkersInResttyWasmFind(cdp, ["pre-wrap-marker"], getDiagnostics);

    const preReconnectSub = await cdp.evaluate("window.__paseoE2E.getActiveOutputSubInfo()");
    if (
      !preReconnectSub ||
      typeof preReconnectSub.fromOffset !== "number" ||
      preReconnectSub.fromOffset >= wrappedInfo.replayStartOffset
    ) {
      throw new Error(
        `Expected active subscription original fromOffset to be stale (< replayStartOffset=${wrappedInfo.replayStartOffset}) before server-side WS close, got ${JSON.stringify(preReconnectSub)}`,
      );
    }

    if (!activeBrowserWs || activeBrowserWs.readyState !== NodeWebSocket.OPEN) {
      throw new Error("Expected an open browser DaemonClient WebSocket before triggering real Paseo reconnect");
    }

    const wsCountBefore = wsConnectionCount;
    const gapCountBefore = offsetGapEvents.length;
    const continueCountBefore = continueSubEvents.length;

    // Forcibly close the real server-side WebSocket — real DaemonClient reconnects and
    // real OwnedSubscriptions.restore() replays the original fromOffset:0, mode:"initial" subscribe request!
    activeBrowserWs.close(1012, "Simulated Paseo reconnect");

    const resumedState = await waitFor(
      "Step C: real DaemonClient WS reconnect + OwnedSubscriptions.restore() -> ERR_OFFSET_GAP -> seamless mode='continue' recovery",
      STEP_TIMEOUT_MS,
      async () => {
        if (wsConnectionCount < wsCountBefore + 1) return null;
        const newGap = offsetGapEvents
          .slice(gapCountBefore)
          .find((g) => g.sessionId === initialSessionId && g.fromOffset === 0);
        const newContinue = continueSubEvents
          .slice(continueCountBefore)
          .find(
            (c) =>
              c.sessionId === initialSessionId &&
              typeof c.fromOffset === "number" &&
              c.fromOffset >= wrappedInfo.replayStartOffset,
          );
        if (!newGap || !newContinue) return null;

        const subSnap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          const bodyText = document.body?.innerText || "";
          return {
            sameCanvas: e2e?.isSameCanvasAsOriginal?.() || false,
            outSub,
            hasHistoryGapBanner: bodyText.includes("Some terminal output was dropped"),
          };
        })()`);
        if (subSnap?.outSub?.status === "live" && subSnap.outSub.mode === "continue") {
          return { newGap, newContinue, ...subSnap };
        }
        return null;
      },
      getDiagnostics,
    );

    if (!resumedState.sameCanvas) {
      throw new Error("Expected exact same <canvas> DOM element to survive wrapped-ring Paseo WS reconnect without reset");
    }
    if (resumedState.hasHistoryGapBanner) {
      throw new Error("Unexpected historyGap banner appeared during gap-free R7-H1 wrapped-ring resume");
    }

    await typeTerminalCommandViaCdp(cdp, "printf %s-%s after wrap-ok\n");
    // Prove BOTH post-reconnect output AND pre-reconnect scrollback survived intact in restty's live WASM grid!
    await assertMarkersInResttyWasmFind(cdp, ["after-wrap-ok", "pre-wrap-marker"], getDiagnostics);

    if (cdp.pageExceptions.length > 0) {
      throw new Error(`Uncaught browser page exception(s): ${JSON.stringify(cdp.pageExceptions)}`);
    }

    pass(
      `Browser E2E Step C passed (REAL Paseo DaemonClient WS reconnect #${wsConnectionCount} + OwnedSubscriptions.restore(), wrapped ring replayStartOffset=${wrappedInfo.replayStartOffset}, stale fromOffset=0 triggered "${resumedState.newGap.error}", resumed seamlessly at mode="continue" fromOffset=${resumedState.newContinue.fromOffset} with same <canvas> & zero historyGap banner, real restty WASM Find verified BOTH "after-wrap-ok" 1/1 AND pre-reconnect "pre-wrap-marker" 1/1, 0 uncaught page exceptions)`,
    );

    // === Step C2 (Bug #2 Regression): Paseo <RetainedPanel display: none> Hide -> Background Output -> Visible Restore ===
    const preHideLayout = await inspectFullBleedLayout();
    if (!preHideLayout || preHideLayout.gridCols < 80 || preHideLayout.gridRows < 20 || !preHideLayout.sameCanvas) {
      throw new Error(`Step C2 pre-hide layout unexpected: ${JSON.stringify(preHideLayout)}`);
    }

    await cdp.evaluate(`(() => {
      const host = document.getElementById("paseo-retained-panel-sim");
      if (!host) throw new Error("Missing #paseo-retained-panel-sim container");
      host.style.display = "none";
    })()`);
    await sleep(200);

    // Deliver fresh PTY output while the RetainedPanel is hidden under display: none.
    const bgWrite = await invokeWorkerRpc("ghostty.session.write", {
      sessionId: initialSessionId,
      data: "printf '%s-%s\\n' background resume-ok\n",
    });
    if (!bgWrite?.ok) {
      throw new Error(`Step C2 background PTY write failed: ${JSON.stringify(bgWrite)}`);
    }
    await sleep(200);

    await cdp.evaluate(`(() => {
      const host = document.getElementById("paseo-retained-panel-sim");
      host.style.display = "flex";
    })()`);

    const restoredLayout = await waitFor(
      "Step C2: RetainedPanel restored from display:none with 4-edge full-bleed 2x canvas, full grid (>=80x20), and same <canvas>",
      STEP_TIMEOUT_MS,
      async () => {
        const l = await inspectFullBleedLayout();
        return matchesFullBleedGeometry(l, 2, 1280, 800) && l.gridCols >= 80 && l.gridRows >= 20 && l.sameCanvas ? l : null;
      },
      getDiagnostics,
    );

    const collapsedResizes = resizeRpcCalls.filter((r) => r.cols <= 10 || r.rows <= 4);
    if (collapsedResizes.length > 0) {
      throw new Error(
        `Step C2 regression: collapsed 10x4 resize RPC(s) emitted while hidden: ${JSON.stringify(collapsedResizes)}`,
      );
    }
    assertFullBleedGeometry(restoredLayout, 2, 1280, 800, "Step C2 restored");
    // Give unpaused renderer a couple frames to paint restored pixels before screenshot capture.
    await sleep(150);
    const restoredPixelStats = await assertCanvasNonBlankPixels(restoredLayout.canvasRect, "Step C2 restored");
    await assertRightAndBottomEdgeThemePixels(restoredLayout, "Step C2 restored");
    await assertMarkersInResttyWasmFind(cdp, ["background-resume-ok"], getDiagnostics);

    pass(
      `Browser E2E Step C2 passed (RetainedPanel display:none 400ms -> visible restore, 0 collapsed <=10x4 resize RPCs, grid=${restoredLayout.gridCols}x${restoredLayout.gridRows}, 4-edge full-bleed canvas=${restoredLayout.canvasWidth}x${restoredLayout.canvasHeight} preserved exact DOM identity, ${restoredPixelStats.distinctColors}+ distinct composited RGB colors, right/bottom edges themed, real restty WASM Find verified "background-resume-ok" 1/1 without reload)`,
    );

    // === Step C3 (Bug #2 Regression): Automatic GPU Context-Loss Recovery Without Losing PTY Session ===
    const createdBeforeLoss = createdSessionIds.length;
    const closedBeforeLoss = closedSessionIds.length;

    const lossDispatch = await cdp.evaluate(`(() => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const surface = surfaces.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      const canvas = surface?.querySelector("canvas");
      if (!canvas) return { ok: false, defaultPrevented: false };
      window.__e2ePreLossCanvas = canvas;
      const evt = new Event("webglcontextlost", { cancelable: true });
      canvas.dispatchEvent(evt);
      return { ok: true, defaultPrevented: evt.defaultPrevented };
    })()`);
    if (!lossDispatch?.ok || !lossDispatch.defaultPrevented) {
      throw new Error(`Step C3: failed to dispatch handled webglcontextlost event (${JSON.stringify(lossDispatch)})`);
    }

    const recoveredState = await waitFor(
      "Step C3: automatic renderer recovery mounting a fresh full-bleed 2x <canvas> on the SAME PTY session",
      STEP_TIMEOUT_MS,
      async () => {
        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
          const surface = surfaces.find((el) => {
            let cur = el;
            while (cur && cur !== document.body) {
              const cs = window.getComputedStyle(cur);
              if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
              cur = cur.parentElement;
            }
            const rect = el.getBoundingClientRect();
            return rect.width > 10 && rect.height > 10;
          });
          const canvas = surface?.querySelector("canvas") || null;
          const bodyText = document.body?.innerText || "";
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          return {
            sessionId: e2e?.tabState?.sessionId || null,
            hasFreshCanvas: Boolean(canvas && window.__e2ePreLossCanvas && canvas !== window.__e2ePreLossCanvas),
            outputLive: outSub?.status === "live",
            unavailable: bodyText.includes("GPU renderer unavailable"),
            hasGpuBackend: /(WebGPU|WebGL2)/.test(bodyText),
          };
        })()`);
        if (snap?.unavailable) {
          throw new Error("Step C3: renderer settled on GPU renderer unavailable after webglcontextlost");
        }
        if (!snap || snap.sessionId !== initialSessionId || !snap.hasFreshCanvas || !snap.outputLive || !snap.hasGpuBackend) {
          return null;
        }
        const layout = await inspectFullBleedLayout();
        return matchesFullBleedGeometry(layout, 2, 1280, 800) ? { snap, layout } : null;
      },
      getDiagnostics,
    );

    if (createdSessionIds.length !== createdBeforeLoss) {
      throw new Error(
        `Step C3 regression: GPU context-loss recovery created a new PTY session instead of reusing ${initialSessionId} (created=${JSON.stringify(createdSessionIds)})`,
      );
    }
    if (closedSessionIds.length !== closedBeforeLoss || closedSessionIds.includes(initialSessionId)) {
      throw new Error(
        `Step C3 regression: GPU context-loss recovery closed original PTY session ${initialSessionId} (closed=${JSON.stringify(closedSessionIds)})`,
      );
    }
    assertFullBleedGeometry(recoveredState.layout, 2, 1280, 800, "Step C3 recovered");

    // Verify earlier marker replayed from server 2 MiB ring into the freshly recovered GPU canvas!
    await assertMarkersInResttyWasmFind(cdp, ["background-resume-ok"], getDiagnostics);

    // Type new command into the SAME PTY after automatic GPU recovery and verify BOTH markers in WASM Find!
    await typeTerminalCommandViaCdp(cdp, "printf %s-%s after gpu-recover-ok\n");
    await assertMarkersInResttyWasmFind(cdp, ["after-gpu-recover-ok", "background-resume-ok"], getDiagnostics);

    const recoveredPixelStats = await assertCanvasNonBlankPixels(recoveredState.layout.canvasRect, "Step C3 recovered");

    if (cdp.pageExceptions.length > 0) {
      throw new Error(`Uncaught browser page exception(s) after Step C3: ${JSON.stringify(cdp.pageExceptions)}`);
    }

    pass(
      `Browser E2E Step C3 passed (webglcontextlost triggered automatic GPU recovery on SAME PTY ${initialSessionId}, fresh 4-edge full-bleed canvas=${recoveredState.layout.canvasWidth}x${recoveredState.layout.canvasHeight}, ${recoveredPixelStats.distinctColors}+ distinct composited RGB colors, real restty WASM Find verified BOTH replayed "background-resume-ok" 1/1 AND new "after-gpu-recover-ok" 1/1, 0 uncaught page exceptions)`,
    );

    // === Step C4 (BR1-M5 + BR1-H1): WebGPU adapter probe + real stalled WebGL2 draw-loop watchdog recovery ===
    const webgpuAdapterInfo = await cdp.evaluate(`(async () => {
      if (!navigator.gpu || typeof navigator.gpu.requestAdapter !== "function") {
        return { available: false, reason: "navigator.gpu unavailable" };
      }
      try {
        const adapter = await navigator.gpu.requestAdapter();
        return { available: Boolean(adapter), reason: adapter ? "adapter acquired" : "requestAdapter() returned null" };
      } catch (err) {
        return { available: false, reason: String(err) };
      }
    })()`);

    const createdBeforeStall = createdSessionIds.length;
    const closedBeforeStall = closedSessionIds.length;

    // Silence draw/clear calls ONLY on the currently active WebGL2RenderingContext instance (never touching
    // HTMLCanvasElement.prototype.getContext), then hide -> emit output -> restore so the pane-scoped
    // frame-progress watchdog detects a full-size stalled/black resume and auto-recovers on the SAME PTY!
    const stallInjected = await cdp.evaluate(`(() => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const surface = surfaces.find((el) => {
        let cur = el;
        while (cur && cur !== document.body) {
          const cs = window.getComputedStyle(cur);
          if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
          cur = cur.parentElement;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      const canvas = surface?.querySelector("canvas");
      if (!canvas) return { ok: false, reason: "no active canvas" };
      window.__e2ePreStallCanvas = canvas;
      const gl = canvas.getContext("webgl2");
      if (!gl) return { ok: false, reason: "canvas is not webgl2" };
      const noop = () => {};
      gl.clear = noop;
      gl.drawArrays = noop;
      gl.drawElements = noop;
      gl.drawArraysInstanced = noop;
      gl.drawElementsInstanced = noop;
      return { ok: true };
    })()`);
    if (!stallInjected?.ok) {
      throw new Error(`Step C4: failed to silence active WebGL2 draw context (${JSON.stringify(stallInjected)})`);
    }

    await cdp.evaluate(`(() => {
      const host = document.getElementById("paseo-retained-panel-sim");
      host.style.display = "none";
    })()`);
    await sleep(250);
    const stallWrite = await invokeWorkerRpc("ghostty.session.write", {
      sessionId: initialSessionId,
      data: "printf '%s-%s\\n' after stall-recover-ok\n",
    });
    if (!stallWrite?.ok) {
      throw new Error(`Step C4 background write failed: ${JSON.stringify(stallWrite)}`);
    }
    await cdp.evaluate(`(() => {
      const host = document.getElementById("paseo-retained-panel-sim");
      host.style.display = "flex";
    })()`);

    const stallRecovered = await waitFor(
      "Step C4: pane-scoped frame-progress watchdog detects stalled WebGL2 resume and auto-recovers fresh <canvas> on SAME PTY",
      STEP_TIMEOUT_MS,
      async () => {
        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
          const surface = surfaces.find((el) => {
            let cur = el;
            while (cur && cur !== document.body) {
              const cs = window.getComputedStyle(cur);
              if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
              cur = cur.parentElement;
            }
            const rect = el.getBoundingClientRect();
            return rect.width > 10 && rect.height > 10;
          });
          const canvas = surface?.querySelector("canvas") || null;
          const bodyText = document.body?.innerText || "";
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          return {
            sessionId: e2e?.tabState?.sessionId || null,
            hasFreshCanvas: Boolean(canvas && window.__e2ePreStallCanvas && canvas !== window.__e2ePreStallCanvas),
            outputLive: outSub?.status === "live",
            unavailable: bodyText.includes("GPU renderer unavailable"),
            hasGpuBackend: /(WebGPU|WebGL2)/.test(bodyText),
          };
        })()`);
        if (snap?.unavailable) {
          throw new Error("Step C4: renderer settled on GPU renderer unavailable after draw-loop stall");
        }
        if (!snap || snap.sessionId !== initialSessionId || !snap.hasFreshCanvas || !snap.outputLive || !snap.hasGpuBackend) {
          return null;
        }
        const layout = await inspectFullBleedLayout();
        return matchesFullBleedGeometry(layout, 2, 1280, 800) ? { snap, layout } : null;
      },
      getDiagnostics,
    );

    if (createdSessionIds.length !== createdBeforeStall || closedSessionIds.length !== closedBeforeStall || closedSessionIds.includes(initialSessionId)) {
      throw new Error(
        `Step C4 regression: stall recovery replaced or closed PTY ${initialSessionId} (created=${JSON.stringify(createdSessionIds)}, closed=${JSON.stringify(closedSessionIds)})`,
      );
    }

    await assertMarkersInResttyWasmFind(cdp, ["after-stall-recover-ok", "after-gpu-recover-ok"], getDiagnostics);
    const stallPixelStats = await assertCanvasNonBlankPixels(stallRecovered.layout.canvasRect, "Step C4 stall recovered");
    await assertRightAndBottomEdgeThemePixels(stallRecovered.layout, "Step C4 stall recovered");

    if (cdp.pageExceptions.length > 0) {
      throw new Error(`Uncaught browser page exception(s) after Step C4: ${JSON.stringify(cdp.pageExceptions)}`);
    }

    pass(
      `Browser E2E Step C4 passed (WebGPU probe: available=${webgpuAdapterInfo.available} [${webgpuAdapterInfo.reason}]; real stalled WebGL2 draw-loop on resume detected by pane-scoped frame-progress watchdog -> auto-recovered fresh 4-edge full-bleed canvas=${stallRecovered.layout.canvasWidth}x${stallRecovered.layout.canvasHeight} on SAME PTY ${initialSessionId}, ${stallPixelStats.distinctColors}+ RGB colors, right/bottom edges themed, WASM Find verified BOTH "after-stall-recover-ok" 1/1 AND "after-gpu-recover-ok" 1/1, 0 uncaught page exceptions)`,
    );

    // === Step C5 (Option 1 Multi-Session Strip + R4-L6 + R4-H2): 0px Hidden Single-Session -> Host-Backed openPanel/subscribe Takeover -> 2-Phase Lease ACK -> Auto-Appearing 28px Session Strip Switch / Add / Close -> Auto-Hide 0px ===
    await waitFor(
      "Step C5: contribute(mockClient) registered host-backed ghostty.launch.events subscription with canOpenPanel=true for ws-browser-e2e",
      STEP_TIMEOUT_MS,
      async () => {
        for (const sub of launchSubEmitters) {
          if (
            sub.input?.canOpenPanel === true &&
            Array.isArray(sub.input?.workspaceIds) &&
            sub.input.workspaceIds.includes("ws-browser-e2e")
          ) {
            return sub;
          }
        }
        return null;
      },
      getDiagnostics,
    );

    // 1. With 1 active session, ghostty-session-strip MUST NOT render (0px completely invisible!)
    const preStripExists = await cdp.evaluate(
      `Boolean(document.querySelector('[data-testid="ghostty-session-strip"]'))`,
    );
    if (preStripExists) {
      throw new Error(`Step C5: expected ghostty-session-strip to be hidden (0px) with 1 session\nDiagnostics: ${await getDiagnostics()}`);
    }

    const takeoverCreated = await invokeWorkerRpc("ghostty.session.create", {
      workspaceId: "ws-browser-e2e",
      cols: 120,
      rows: 32,
      profileId: "codex-limited",
    });
    if (!takeoverCreated?.sessionId || !takeoverCreated.ready) {
      throw new Error(`Step C5: failed to spawn real takeover PTY session (${JSON.stringify(takeoverCreated)})`);
    }
    const takeoverSessionId = takeoverCreated.sessionId;
    const takeoverRequestId = `e2e-takeover-${randomUUID()}`;
    const openPanelBeforeTakeover = await cdp.evaluate("(window.__paseoE2E?.openPanelCalls || []).length");

    e2ePendingTakeover = {
      event: {
        requestId: takeoverRequestId,
        workspaceId: "ws-browser-e2e",
        sessionId: takeoverSessionId,
        title: takeoverCreated.title || "Codex Limited",
        shell: takeoverCreated.shell,
        cwd: takeoverCreated.cwd,
        backend: takeoverCreated.backend,
        createdAt: takeoverCreated.createdAt || Date.now(),
        source: "paseo-terminal",
        reason: "launch",
      },
      claimId: null,
      confirmed: false,
      settled: false,
      acks: [],
    };

    for (const sub of launchSubEmitters) {
      const matchesWs =
        sub.input?.workspaceId === "ws-browser-e2e" ||
        (Array.isArray(sub.input?.workspaceIds) && sub.input.workspaceIds.includes("ws-browser-e2e"));
      if (matchesWs) {
        sub.emitSubEvent(e2ePendingTakeover.event);
      }
    }

    const takeoverAttached = await waitFor(
      "Step C5: host-backed subscribe -> openPanel('terminal') -> 2-phase confirm/attached ACK -> auto-appearing 28px ghostty-session-strip",
      STEP_TIMEOUT_MS,
      async () => {
        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          const strip = document.querySelector('[data-testid="ghostty-session-strip"]');
          const origTab = document.querySelector('[data-testid="ghostty-session-tab-${initialSessionId}"]');
          const takeoverTab = document.querySelector('[data-testid="ghostty-session-tab-${takeoverSessionId}"]');
          const addBtn = document.querySelector('[data-testid="ghostty-session-add"]');
          return {
            sessionId: e2e?.tabState?.sessionId || null,
            sessionIds: e2e?.tabState?.sessionIds || [],
            outputLive: outSub?.status === "live" && outSub?.sessionId === ${JSON.stringify(takeoverSessionId)},
            openPanelCalls: (e2e?.openPanelCalls || []).slice(${openPanelBeforeTakeover}),
            stripRole: strip ? strip.getAttribute("role") : null,
            stripHeight: strip ? Math.round(strip.getBoundingClientRect().height) : 0,
            hasOrigTab: Boolean(origTab),
            hasTakeoverTab: Boolean(takeoverTab),
            takeoverSelected: takeoverTab ? takeoverTab.getAttribute("aria-selected") === "true" : false,
            hasAddBtn: Boolean(addBtn),
          };
        })()`);
        const ackOutcomes = e2ePendingTakeover.acks.map((a) => a.outcome);
        if (
          snap &&
          snap.sessionId === takeoverSessionId &&
          snap.outputLive &&
          snap.openPanelCalls.some((c) => c.panelId === "terminal" && c.workspaceId === "ws-browser-e2e") &&
          snap.stripRole === "tablist" &&
          snap.stripHeight >= 24 &&
          snap.stripHeight <= 34 &&
          snap.hasOrigTab &&
          snap.hasTakeoverTab &&
          snap.takeoverSelected &&
          snap.hasAddBtn &&
          ackOutcomes.includes("confirm") &&
          ackOutcomes.includes("attached")
        ) {
          return { ...snap, acks: [...e2ePendingTakeover.acks] };
        }
        return null;
      },
      getDiagnostics,
    );

    const ackOutcomes = takeoverAttached.acks.map((a) => a.outcome);
    if (
      ackOutcomes[0] !== "confirm" ||
      ackOutcomes[1] !== "attached" ||
      takeoverAttached.acks.some((a) => a.ownerPanelId !== "terminal")
    ) {
      throw new Error(
        `Step C5 (R4-H2): expected 2-phase ['confirm', 'attached'] ACK sequence owned by 'terminal', got ${JSON.stringify(takeoverAttached.acks)}`,
      );
    }
    if (closedSessionIds.includes(initialSessionId)) {
      throw new Error(
        `Step C5: busy takeover closed previous live session ${initialSessionId} instead of keeping it alive in ghostty-session-strip!`,
      );
    }
    if (
      !takeoverAttached.sessionIds.includes(initialSessionId) ||
      !takeoverAttached.sessionIds.includes(takeoverSessionId)
    ) {
      throw new Error(
        `Step C5: expected tabState.sessionIds to persist both sessions, got ${JSON.stringify(takeoverAttached.sessionIds)}`,
      );
    }

    await typeTerminalCommandViaCdp(cdp, "printf %s-%s takeover live-ok; echo\n");
    await assertMarkersInResttyWasmFind(cdp, ["takeover-live-ok"], getDiagnostics);

    // 2. Click original session pill in ghostty-session-strip to switch back to original live PTY!
    const clickedOrigPill = await cdp.evaluate(`(() => {
      const btn = document.querySelector('[data-testid="ghostty-session-tab-${initialSessionId}"]');
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    if (!clickedOrigPill) {
      throw new Error(`Step C5: original session pill not clickable\nDiagnostics: ${await getDiagnostics()}`);
    }

    await waitFor(
      "Step C5: clicking original session pill switches active view back to original live PTY",
      STEP_TIMEOUT_MS,
      async () => {
        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          const origTab = document.querySelector('[data-testid="ghostty-session-tab-${initialSessionId}"]');
          return {
            sessionId: e2e?.tabState?.sessionId || null,
            outputLive: outSub?.status === "live" && outSub?.sessionId === ${JSON.stringify(initialSessionId)},
            origSelected: origTab ? origTab.getAttribute("aria-selected") === "true" : false,
          };
        })()`);
        return snap?.sessionId === initialSessionId && snap.outputLive && snap.origSelected ? snap : null;
      },
      getDiagnostics,
    );
    await sleep(150);

    await typeTerminalCommandViaCdp(cdp, "printf %s-%s return orig-ok; echo\n");
    await assertMarkersInResttyWasmFind(cdp, ["return-orig-ok"], getDiagnostics);

    // 2b. R5-L7: Verify ARIA tablist roving tabIndex (active=0, inactive=-1) and ArrowRight keyboard navigation!
    const rovingNavRes = await cdp.evaluate(`(() => {
      const origTab = document.querySelector('[data-testid="ghostty-session-tab-${initialSessionId}"]');
      const takeoverTab = document.querySelector('[data-testid="ghostty-session-tab-${takeoverSessionId}"]');
      const closeBtn = document.querySelector('[data-testid="ghostty-session-close-${initialSessionId}"]');
      const addBtn = document.querySelector('[data-testid="ghostty-session-add"]');
      if (!origTab || !takeoverTab || !closeBtn || !addBtn) {
        return { ok: false, reason: "missing strip buttons" };
      }
      const origTabIdx = origTab.tabIndex;
      const takeoverTabIdx = takeoverTab.tabIndex;
      const closeTabIdx = closeBtn.tabIndex;
      const addTabIdx = addBtn.tabIndex;
      origTab.focus();
      const arrowRight = new KeyboardEvent("keydown", {
        key: "ArrowRight",
        bubbles: true,
        cancelable: true,
      });
      origTab.dispatchEvent(arrowRight);
      return {
        ok: true,
        origTabIdx,
        takeoverTabIdx,
        closeTabIdx,
        addTabIdx,
        arrowPrevented: arrowRight.defaultPrevented,
        focusedTakeover: document.activeElement === takeoverTab,
      };
    })()`);
    if (
      !rovingNavRes?.ok ||
      rovingNavRes.origTabIdx !== 0 ||
      rovingNavRes.takeoverTabIdx !== -1 ||
      rovingNavRes.closeTabIdx !== 0 ||
      rovingNavRes.addTabIdx !== 0 ||
      !rovingNavRes.arrowPrevented ||
      !rovingNavRes.focusedTakeover
    ) {
      throw new Error(
        `Step C5 (R5-L7): ARIA tablist roving keyboard navigation failed (${JSON.stringify(rovingNavRes)})`,
      );
    }
    await waitFor(
      "Step C5 (R5-L7): ArrowRight roving tablist navigation switches active session back to takeover PTY",
      STEP_TIMEOUT_MS,
      async () => {
        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          const takeoverTab = document.querySelector('[data-testid="ghostty-session-tab-${takeoverSessionId}"]');
          return {
            sessionId: e2e?.tabState?.sessionId || null,
            outputLive: outSub?.status === "live" && outSub?.sessionId === ${JSON.stringify(takeoverSessionId)},
            takeoverSelected: takeoverTab ? takeoverTab.getAttribute("aria-selected") === "true" : false,
          };
        })()`);
        return snap?.sessionId === takeoverSessionId && snap.outputLive && snap.takeoverSelected ? snap : null;
      },
      getDiagnostics,
    );

    // 2b-ii. R6-L3: ArrowRight roving nav MUST preserve keyboard focus on the newly selected pill
    // (NOT steal focus to the terminal canvas!), while Enter on the pill returns focus to the terminal!
    await sleep(80);
    const rovingFocusRes = await cdp.evaluate(`(() => {
      const takeoverTab = document.querySelector('[data-testid="ghostty-session-tab-${takeoverSessionId}"]');
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const surface = surfaces.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      const preservedPillFocus = Boolean(takeoverTab && document.activeElement === takeoverTab);
      let enterPrevented = false;
      let movedToTerminalOnEnter = false;
      if (takeoverTab) {
        const enterEvt = new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        });
        takeoverTab.dispatchEvent(enterEvt);
        enterPrevented = enterEvt.defaultPrevented;
        movedToTerminalOnEnter = Boolean(
          document.activeElement &&
          document.activeElement !== takeoverTab &&
          surface &&
          surface.contains(document.activeElement),
        );
      }
      return {
        preservedPillFocus,
        enterPrevented,
        movedToTerminalOnEnter,
        activeTag: document.activeElement?.tagName || "",
      };
    })()`);
    if (
      !rovingFocusRes?.preservedPillFocus ||
      !rovingFocusRes.enterPrevented ||
      !rovingFocusRes.movedToTerminalOnEnter
    ) {
      throw new Error(
        `Step C5 (R6-L3): roving tablist nav did not preserve pill focus until Enter (${JSON.stringify(rovingFocusRes)})`,
      );
    }

    // 2c. R6-H4 / R7-H2: BOTH delayed native `paste` AND follow-up `beforeinput(insertFromPaste)`
    // from pre-switch Ctrl/Cmd+V MUST be suppressed cleanly after session switch, while a brand-new
    // Ctrl/Cmd+V on replacement PTY B within the expiry window STILL works independently!
    const writesBeforeCrossSwitchPaste = writeSessionIds.length;
    const crossSwitchPasteRes = await cdp.evaluate(`(async () => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const surface = surfaces.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      const origTab = document.querySelector('[data-testid="ghostty-session-tab-${initialSessionId}"]');
      if (!surface || !origTab) return { ok: false, reason: "missing surface or origTab" };
      const ime = surface.querySelector("textarea.ghostty-ime-input, textarea") || surface;
      if (typeof ime.focus === "function") ime.focus();

      const hadOwnClipboard = Object.prototype.hasOwnProperty.call(navigator, "clipboard");
      const origClipboardDesc = hadOwnClipboard ? Object.getOwnPropertyDescriptor(navigator, "clipboard") : null;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          read: () => new Promise(() => {}),
          readText: () => new Promise(() => {}),
          writeText: async () => {},
        },
      });
      try {
        const isMac = /mac|darwin/i.test((navigator.platform || "") + " " + (navigator.userAgent || ""));
        const t0 = Date.now();
        ime.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "v",
            code: "KeyV",
            ctrlKey: !isMac,
            metaKey: isMac,
            bubbles: true,
            cancelable: true,
          }),
        );
        origTab.click();
        const deadline = t0 + 450;
        while (window.__paseoE2E?.tabState?.sessionId !== ${JSON.stringify(initialSessionId)} && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 5));
        }
        const switched = window.__paseoE2E?.tabState?.sessionId === ${JSON.stringify(initialSessionId)};
        const switchedInMs = Date.now() - t0;

        // 1st delayed event: native paste -> MUST be dropped AND retain cancelledPasteGestures entry!
        const delayedPaste = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(delayedPaste, "clipboardData", {
          configurable: true,
          value: {
            items: [],
            files: [],
            types: ["text/plain"],
            getData: (fmt) => (fmt === "text/plain" ? "r6-h4-cross-switch-leak" : ""),
          },
        });
        ime.dispatchEvent(delayedPaste);

        // 2nd delayed event: follow-up beforeinput(insertFromPaste) -> MUST ALSO be dropped!
        const biDt = new DataTransfer();
        biDt.setData("text/plain", "r7-h2-beforeinput-leak");
        let delayedBi;
        try {
          delayedBi = new InputEvent("beforeinput", {
            bubbles: true,
            cancelable: true,
            inputType: "insertFromPaste",
            data: "r7-h2-beforeinput-leak",
            dataTransfer: biDt,
          });
        } catch {
          delayedBi = new Event("beforeinput", { bubbles: true, cancelable: true });
          Object.defineProperty(delayedBi, "inputType", { value: "insertFromPaste", configurable: true });
          Object.defineProperty(delayedBi, "data", { value: "r7-h2-beforeinput-leak", configurable: true });
          Object.defineProperty(delayedBi, "dataTransfer", { value: biDt, configurable: true });
        }
        ime.dispatchEvent(delayedBi);

        // Brand-new Ctrl/Cmd+V + paste on replacement PTY within expiry window -> MUST succeed!
        ime.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "v",
            code: "KeyV",
            ctrlKey: !isMac,
            metaKey: isMac,
            bubbles: true,
            cancelable: true,
          }),
        );
        const freshPaste = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(freshPaste, "clipboardData", {
          configurable: true,
          value: {
            items: [],
            files: [],
            types: ["text/plain"],
            getData: (fmt) => (fmt === "text/plain" ? "r7-h2-fresh-pty-ok" : ""),
          },
        });
        ime.dispatchEvent(freshPaste);

        return {
          ok: true,
          switched,
          switchedInMs,
          pastePrevented: delayedPaste.defaultPrevented,
          beforeInputPrevented: delayedBi.defaultPrevented,
          freshPrevented: freshPaste.defaultPrevented,
        };
      } finally {
        if (hadOwnClipboard && origClipboardDesc) {
          Object.defineProperty(navigator, "clipboard", origClipboardDesc);
        } else {
          try {
            delete navigator.clipboard;
          } catch {
            // ignore
          }
        }
      }
    })()`);
    if (
      !crossSwitchPasteRes?.ok ||
      !crossSwitchPasteRes.switched ||
      !crossSwitchPasteRes.pastePrevented ||
      !crossSwitchPasteRes.beforeInputPrevented
    ) {
      throw new Error(
        `Step C5 (R7-H2): pre-switch paste + beforeinput suppression setup failed (${JSON.stringify(crossSwitchPasteRes)})`,
      );
    }
    await waitFor(
      "Step C5 (R7-H2): brand-new Ctrl/Cmd+V on replacement PTY still delivers cleanly within cancelled window",
      STEP_TIMEOUT_MS,
      async () =>
        writeSessionIds
          .slice(writesBeforeCrossSwitchPaste)
          .find(
            (w) =>
              w.sessionId === initialSessionId &&
              typeof w.data === "string" &&
              w.data.includes("r7-h2-fresh-pty-ok"),
          ) || null,
      getDiagnostics,
    );
    const leakedCrossSwitchPaste = writeSessionIds
      .slice(writesBeforeCrossSwitchPaste)
      .filter(
        (w) =>
          typeof w.data === "string" &&
          (w.data.includes("r6-h4-cross-switch-leak") ||
            w.data.includes("r7-h2-beforeinput-leak")),
      );
    if (leakedCrossSwitchPaste.length > 0) {
      throw new Error(
        `Step C5 (R7-H2): delayed native paste or beforeinput leaked across session switch (${JSON.stringify(leakedCrossSwitchPaste)})`,
      );
    }

    // 2d. R6-H5 / R7-H3: Test BOTH cross-switch IME orders (compositionend-first AND
    // beforeinput(insertFromComposition)-first) against real restty@0.3.0:
    // stale commits MUST be dropped AND real restty MUST remain able to type normally afterward!
    await waitFor(
      "Step C5 (R7-H3): initialSessionId live before starting cross-switch IME Order 1",
      STEP_TIMEOUT_MS,
      async () => {
        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          return e2e?.tabState?.sessionId === ${JSON.stringify(initialSessionId)} &&
            outSub?.status === "live" &&
            outSub?.sessionId === ${JSON.stringify(initialSessionId)};
        })()`);
        return snap ? true : null;
      },
      getDiagnostics,
    );
    const writesBeforeCrossSwitchIme1 = writeSessionIds.length;
    const crossSwitchImeStart1 = await cdp.evaluate(`(() => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const surface = surfaces.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      const takeoverTab = document.querySelector('[data-testid="ghostty-session-tab-${takeoverSessionId}"]');
      if (!surface || !takeoverTab) return { ok: false, reason: "missing surface or takeoverTab" };
      const ime = surface.querySelector("textarea.ghostty-ime-input, textarea");
      if (!ime) return { ok: false, reason: "missing ime textarea" };
      ime.value = "";
      ime.focus();
      const kd = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Process",
        code: "KeyZ",
        isComposing: false,
      });
      Object.defineProperty(kd, "keyCode", { value: 229, configurable: true });
      Object.defineProperty(kd, "which", { value: 229, configurable: true });
      ime.dispatchEvent(kd);
      ime.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
      ime.value = "z";
      ime.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "z" }));
      takeoverTab.click();
      return { ok: true };
    })()`);
    if (!crossSwitchImeStart1?.ok) {
      throw new Error(
        `Step C5 (R7-H3 Order 1): cross-switch IME start failed (${JSON.stringify(crossSwitchImeStart1)})`,
      );
    }
    await waitFor(
      "Step C5 (R7-H3 Order 1): switched to takeover PTY while IME composition from PTY A was open",
      STEP_TIMEOUT_MS,
      async () => {
        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          return e2e?.tabState?.sessionId === ${JSON.stringify(takeoverSessionId)} &&
            outSub?.status === "live" &&
            outSub?.sessionId === ${JSON.stringify(takeoverSessionId)};
        })()`);
        return snap ? true : null;
      },
      getDiagnostics,
    );
    // Order 1: compositionend BEFORE input(insertFromComposition), followed by normal typing "Q"
    const crossSwitchImeEnd1 = await cdp.evaluate(`(async () => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const surface = surfaces.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      const ime = surface?.querySelector("textarea.ghostty-ime-input, textarea");
      if (!ime) return { ok: false, reason: "missing ime textarea after switch" };
      ime.value = "跨会话顺序一";
      ime.dispatchEvent(new CompositionEvent("compositionend", {
        bubbles: true,
        cancelable: true,
        data: "跨会话顺序一",
      }));
      const afterEndVal = ime.value;
      const followUpInput = new InputEvent("input", {
        bubbles: true,
        data: "跨会话顺序一",
        inputType: "insertFromComposition",
        isComposing: false,
      });
      // Blink strips Safari's Level-2 `insertFromComposition` to `""` in InputEvent's
      // constructor; preserve it via an own property so we genuinely exercise that path!
      if (followUpInput.inputType !== "insertFromComposition") {
        Object.defineProperty(followUpInput, "inputType", {
          value: "insertFromComposition",
          configurable: true,
        });
      }
      ime.dispatchEvent(followUpInput);
      const finalVal = ime.value;
      await new Promise((r) => setTimeout(r, 20));
      // Verify real restty@0.3.0 did NOT stay wedged with imeState.composing=true!
      ime.focus();
      const biNorm = new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: "Q",
      });
      ime.dispatchEvent(biNorm);
      if (!biNorm.defaultPrevented) {
        ime.value = "Q";
        ime.dispatchEvent(new InputEvent("input", {
          bubbles: true,
          inputType: "insertText",
          data: "Q",
          isComposing: false,
        }));
      }
      return { ok: true, afterEndVal, finalVal };
    })()`);
    if (
      !crossSwitchImeEnd1?.ok ||
      crossSwitchImeEnd1.afterEndVal !== "" ||
      crossSwitchImeEnd1.finalVal !== ""
    ) {
      throw new Error(
        `Step C5 (R7-H3 Order 1): cross-switch IME compositionend did not clear imeInput (${JSON.stringify(crossSwitchImeEnd1)})`,
      );
    }
    await waitFor(
      "Step C5 (R7-H3 Order 1): real restty accepts normal typing 'Q' immediately after cross-switch compositionend",
      STEP_TIMEOUT_MS,
      async () =>
        writeSessionIds
          .slice(writesBeforeCrossSwitchIme1)
          .find((w) => w.sessionId === takeoverSessionId && w.data === "Q") || null,
      getDiagnostics,
    );
    const leakedCrossSwitchIme1 = writeSessionIds
      .slice(writesBeforeCrossSwitchIme1)
      .filter(
        (w) =>
          w.sessionId === takeoverSessionId &&
          typeof w.data === "string" &&
          w.data.includes("跨会话顺序一"),
      );
    if (leakedCrossSwitchIme1.length > 0) {
      throw new Error(
        `Step C5 (R7-H3 Order 1): stale IME compositionend leaked into replacement PTY ${takeoverSessionId} (${JSON.stringify(leakedCrossSwitchIme1)})`,
      );
    }

    // Order 2: beforeinput(insertFromComposition) BEFORE compositionend, followed by normal typing "W"
    const writesBeforeCrossSwitchIme2 = writeSessionIds.length;
    const crossSwitchImeStart2 = await cdp.evaluate(`(() => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const surface = surfaces.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      const origTab = document.querySelector('[data-testid="ghostty-session-tab-${initialSessionId}"]');
      if (!surface || !origTab) return { ok: false, reason: "missing surface or origTab" };
      const ime = surface.querySelector("textarea.ghostty-ime-input, textarea");
      if (!ime) return { ok: false, reason: "missing ime textarea" };
      ime.value = "";
      ime.focus();
      ime.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
      ime.value = "w";
      ime.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "w" }));
      origTab.click();
      return { ok: true };
    })()`);
    if (!crossSwitchImeStart2?.ok) {
      throw new Error(
        `Step C5 (R7-H3 Order 2): cross-switch IME start failed (${JSON.stringify(crossSwitchImeStart2)})`,
      );
    }
    await waitFor(
      "Step C5 (R7-H3 Order 2): switched back to initial PTY while IME composition was open",
      STEP_TIMEOUT_MS,
      async () => {
        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          return e2e?.tabState?.sessionId === ${JSON.stringify(initialSessionId)} &&
            outSub?.status === "live" &&
            outSub?.sessionId === ${JSON.stringify(initialSessionId)};
        })()`);
        return snap ? true : null;
      },
      getDiagnostics,
    );
    const crossSwitchImeEnd2 = await cdp.evaluate(`(async () => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const surface = surfaces.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      const ime = surface?.querySelector("textarea.ghostty-ime-input, textarea");
      if (!ime) return { ok: false, reason: "missing ime textarea after Order 2 switch" };
      ime.value = "跨会话顺序二";
      // Verify Safari/WebKit-style beforeinput(insertFromComposition) before compositionend:
      // Blink normalizes unknown `insertFromComposition` to `""` in InputEvent's constructor,
      // so restore the exact `inputType` string when running on Chromium!
      const safariBiEvt = new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: "insertFromComposition",
        data: "跨会话顺序二",
      });
      if (safariBiEvt.inputType !== "insertFromComposition") {
        Object.defineProperty(safariBiEvt, "inputType", {
          value: "insertFromComposition",
          configurable: true,
        });
      }
      ime.dispatchEvent(safariBiEvt);
      const afterBiVal = ime.value;
      const safariBiPrevented = safariBiEvt.defaultPrevented;
      // Also verify Chromium/Electron-native beforeinput(insertCompositionText) before compositionend!
      ime.value = "跨会话顺序二";
      const chromeBiEvt = new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: "insertCompositionText",
        data: "跨会话顺序二",
        isComposing: true,
      });
      ime.dispatchEvent(chromeBiEvt);
      const afterChromeBiVal = ime.value;
      const chromeBiCancelable = chromeBiEvt.cancelable;
      const chromeBiPrevented = chromeBiEvt.defaultPrevented;
      ime.dispatchEvent(new CompositionEvent("compositionend", {
        bubbles: true,
        cancelable: true,
        data: "跨会话顺序二",
      }));
      const finalVal = ime.value;
      await new Promise((r) => setTimeout(r, 20));
      ime.focus();
      const biNorm = new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: "W",
      });
      ime.dispatchEvent(biNorm);
      if (!biNorm.defaultPrevented) {
        ime.value = "W";
        ime.dispatchEvent(new InputEvent("input", {
          bubbles: true,
          inputType: "insertText",
          data: "W",
          isComposing: false,
        }));
      }
      return {
        ok: true,
        afterBiVal,
        safariBiPrevented,
        afterChromeBiVal,
        chromeBiCancelable,
        chromeBiPrevented,
        finalVal,
      };
    })()`);
    if (
      !crossSwitchImeEnd2?.ok ||
      crossSwitchImeEnd2.afterBiVal !== "" ||
      !crossSwitchImeEnd2.safariBiPrevented ||
      crossSwitchImeEnd2.afterChromeBiVal !== "" ||
      (crossSwitchImeEnd2.chromeBiCancelable && !crossSwitchImeEnd2.chromeBiPrevented) ||
      crossSwitchImeEnd2.finalVal !== ""
    ) {
      throw new Error(
        `Step C5 (R7-H3 Order 2): cross-switch beforeinput->compositionend did not clear imeInput (${JSON.stringify(crossSwitchImeEnd2)})`,
      );
    }
    await waitFor(
      "Step C5 (R7-H3 Order 2): real restty accepts normal typing 'W' immediately after beforeinput(insertFromComposition)->compositionend",
      STEP_TIMEOUT_MS,
      async () =>
        writeSessionIds
          .slice(writesBeforeCrossSwitchIme2)
          .find((w) => w.sessionId === initialSessionId && w.data === "W") || null,
      getDiagnostics,
    );
    const leakedCrossSwitchIme2 = writeSessionIds
      .slice(writesBeforeCrossSwitchIme2)
      .filter(
        (w) =>
          w.sessionId === initialSessionId &&
          typeof w.data === "string" &&
          w.data.includes("跨会话顺序二"),
      );
    if (leakedCrossSwitchIme2.length > 0) {
      throw new Error(
        `Step C5 (R7-H3 Order 2): stale beforeinput->compositionend leaked into replacement PTY ${initialSessionId} (${JSON.stringify(leakedCrossSwitchIme2)})`,
      );
    }

    // 3. Click trailing [+] button on ghostty-session-strip to spawn a 3rd concurrent live shell!
    const createdBeforeAdd = createdSessionIds.length;
    const clickedAddBtn = await cdp.evaluate(`(() => {
      const btn = document.querySelector('[data-testid="ghostty-session-add"]');
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    if (!clickedAddBtn) {
      throw new Error(`Step C5: ghostty-session-add [+] button not clickable\nDiagnostics: ${await getDiagnostics()}`);
    }

    const addedThirdSession = await waitFor(
      "Step C5: clicking [+] spawns a 3rd concurrent live shell in ghostty-session-strip",
      STEP_TIMEOUT_MS,
      async () => {
        if (createdSessionIds.length <= createdBeforeAdd) return null;
        const addedId = createdSessionIds[createdSessionIds.length - 1];
        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          const pills = document.querySelectorAll('[data-testid^="ghostty-session-pill-"]').length;
          return {
            sessionId: e2e?.tabState?.sessionId || null,
            outputLive: outSub?.status === "live" && outSub?.sessionId === ${JSON.stringify(addedId)},
            pills,
          };
        })()`);
        return snap?.sessionId === addedId && snap.outputLive && snap.pills === 3 ? { addedId, ...snap } : null;
      },
      getDiagnostics,
    );

    // 4. Close ACTIVE 3rd session via pill '×' -> closes PTY and auto-switches to an adjacent remaining session!
    const clickedCloseThird = await cdp.evaluate(`(() => {
      const btn = document.querySelector('[data-testid="ghostty-session-close-${addedThirdSession.addedId}"]');
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    if (!clickedCloseThird) {
      throw new Error(`Step C5: close button on 3rd pill not clickable\nDiagnostics: ${await getDiagnostics()}`);
    }
    await waitFor(
      "Step C5: closing active 3rd pill calls closeSessionRpc and auto-switches to remaining session",
      STEP_TIMEOUT_MS,
      async () => {
        if (!closedSessionIds.includes(addedThirdSession.addedId)) return null;
        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          const pills = document.querySelectorAll('[data-testid^="ghostty-session-pill-"]').length;
          const sid = e2e?.tabState?.sessionId || null;
          const closeTakeoverBtn = document.querySelector('[data-testid="ghostty-session-close-${takeoverSessionId}"]');
          return {
            sessionId: sid,
            outputLive: outSub?.status === "live" && outSub?.sessionId === sid,
            pills,
            closeTakeoverEnabled: Boolean(closeTakeoverBtn && !closeTakeoverBtn.disabled),
          };
        })()`);
        return snap &&
          (snap.sessionId === initialSessionId || snap.sessionId === takeoverSessionId) &&
          snap.outputLive &&
          snap.pills === 2 &&
          snap.closeTakeoverEnabled
          ? snap
          : null;
      },
      getDiagnostics,
    );

    // 5. Close takeover session via pill '×' -> closes PTY, ensures original PTY active, and auto-hides strip back to 0px!
    const clickedCloseTakeover = await cdp.evaluate(`(() => {
      const btn = document.querySelector('[data-testid="ghostty-session-close-${takeoverSessionId}"]');
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    if (!clickedCloseTakeover) {
      throw new Error(`Step C5: close button on takeover pill not clickable\nDiagnostics: ${await getDiagnostics()}`);
    }

    await waitFor(
      "Step C5: closing takeover pill drops count to 1 -> auto-hides ghostty-session-strip cleanly back to 0px with original PTY active",
      STEP_TIMEOUT_MS,
      async () => {
        if (!closedSessionIds.includes(takeoverSessionId)) return null;
        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          const strip = document.querySelector('[data-testid="ghostty-session-strip"]');
          return {
            sessionId: e2e?.tabState?.sessionId || null,
            outputLive: outSub?.status === "live" && outSub?.sessionId === ${JSON.stringify(initialSessionId)},
            stripGone: !strip,
          };
        })()`);
        return snap?.sessionId === initialSessionId && snap.outputLive && snap.stripGone ? snap : null;
      },
      getDiagnostics,
    );
    e2ePendingTakeover = null;

    if (cdp.pageExceptions.length > 0) {
      throw new Error(`Uncaught browser page exception(s) after Step C5: ${JSON.stringify(cdp.pageExceptions)}`);
    }

    pass(
      `Browser E2E Step C5 passed (1 session -> 0px hidden strip; host-backed subscribe -> openPanel('terminal') takeover attached real PTY ${takeoverSessionId}, 2-phase lease ACK=${JSON.stringify(ackOutcomes)}, 28px ghostty-session-strip auto-appeared with 2 pills + [+] -> verified "takeover-live-ok" 1/1 -> pill switch restored ${initialSessionId} & verified "return-orig-ok" 1/1 -> R6-L3 ArrowRight preserved pill focus until Enter -> R7-H2 delayed paste + beforeinput BOTH suppressed across switch while fresh PTY Ctrl+V succeeded -> R7-H3 BOTH cross-switch IME orders suppressed & verified real restty normal typing 'Q'/'W' right after -> [+] spawned 3rd live PTY ${addedThirdSession.addedId} -> pill × closed active 3rd & background takeover PTYs -> strip auto-hid cleanly to 0px, 0 uncaught page exceptions)`,
    );

    // === Step D: Clean DaemonClient + Chrome pipe close + graceful plugin-process.js shutdown (exit code 0) ===
    await cdp.evaluate("window.__paseoE2E?.closeDaemonClient?.()").catch(() => {});
    try {
      await cdp.sendBrowser("Browser.close");
    } catch {
      // ignore
    }
    cdp.close();
    cdp = null;

    await invokeWorkerRpc("ghostty.session.close", { sessionId: initialSessionId });
    child.send({ type: "shutdown" });
    const exitInfo = await withTimeout(workerClosePromise, 10_000, "plugin-process graceful shutdown");
    if (exitInfo.code !== 0) {
      throw new Error(
        `plugin-process.js exited with non-zero status (code=${exitInfo.code}, signal=${exitInfo.signal}, stderr=${workerStderr.trim()})`,
      );
    }

    pass("Browser E2E Step D passed (DaemonClient + Chrome closed cleanly via pipe, Paseo plugin-process.js shut down with exit code 0)");
    console.log("\nAll real headless browser E2E checks passed.");
  } finally {
    if (cdp) {
      try {
        await cdp.sendBrowser("Browser.close");
      } catch {
        // ignore
      }
      cdp.close();
    }
    if (chromeProc && chromeProc.exitCode === null && chromeProc.signalCode === null) {
      const chromeExitPromise = new Promise((resolve) => chromeProc.once("exit", () => resolve(true)));
      chromeProc.kill("SIGTERM");
      const chromeExited = await Promise.race([chromeExitPromise, sleep(2000).then(() => false)]);
      if (!chromeExited && chromeProc.exitCode === null && chromeProc.signalCode === null) {
        chromeProc.kill("SIGKILL");
        await Promise.race([chromeExitPromise, sleep(1000)]);
      }
    }
    if (wss) {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      wss.close();
    }
    if (httpServer) {
      httpServer.closeAllConnections?.();
      await new Promise((resolve) => httpServer.close(() => resolve()));
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        if (child.connected) child.send({ type: "shutdown" });
      } catch {
        // ignore
      }
      const workerExited = await Promise.race([
        workerClosePromise.then(() => true),
        sleep(2000).then(() => false),
      ]);
      if (!workerExited && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await workerClosePromise;
      }
    }
    try {
      fs.rmSync(chromeProfileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // ignore transient Chrome helper teardown locks on /tmp profile dir
    }
    try {
      fs.rmSync(settingsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore
    }
  }
}

await main();
