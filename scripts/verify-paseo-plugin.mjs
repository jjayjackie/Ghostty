#!/usr/bin/env node

import { fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PASEO_VERSION = "0.18.2";
const EXPECTED_PLUGIN_ID = "ghostty-terminal";
const RELAY_CAP_BYTES = 32 * 1024 * 1024;
const CLIENT_BUNDLE_BUDGET_BYTES = 24 * 1024 * 1024;
const RUNTIME_SMOKE_TIMEOUT_MS = 15_000;

const STREAM_FRAME_HEADER_BYTES = 24;
const STREAM_FLAG_REPLAY = 1;
const STREAM_FLAG_REPLAY_END = 2;
const STREAM_FLAG_GAP_RESET = 4;
const STREAM_FLAG_CATCHUP = 8;
const STREAM_FLAG_SESSION_ALIVE = 16;
const STREAM_FLAG_SESSION_EXITED = 32;
const STREAM_FLAG_PRIMARY_VIEWER = 64;
const STREAM_FLAG_INITIAL = 128;
const STREAM_FLAG_STARTUP_PROBE = 256;

const EXPECTED_RPC_METHODS = [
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
];

const EXPECTED_SUBSCRIPTIONS = [
  "ghostty.session.output",
  "ghostty.session.status",
  "ghostty.session.watch",
  "ghostty.launch.events",
  "ghostty.sessions.watch",
];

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

function hasValidSfntMagic(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12) return false;
  const [b0, b1, b2, b3] = bytes;
  if (b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) return true; // TrueType
  if (b0 === 0x4f && b1 === 0x54 && b2 === 0x54 && b3 === 0x4f) return true; // OTTO
  if (b0 === 0x74 && b1 === 0x74 && b2 === 0x63 && b3 === 0x66) return true; // ttcf
  if (b0 === 0x74 && b1 === 0x72 && b2 === 0x75 && b3 === 0x65) return true; // true
  if (b0 === 0x74 && b1 === 0x79 && b2 === 0x70 && b3 === 0x31) return true; // typ1
  return false;
}

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

const FORBIDDEN_DOM_PATTERNS = [
  { label: "document.", regex: /\bdocument\s*\./ },
  { label: "window.", regex: /\bwindow\s*\./ },
  { label: "localStorage", regex: /\blocalStorage\b/ },
  { label: "navigator.", regex: /\bnavigator\s*\./ },
  { label: "className=", regex: /\bclassName\s*=/ },
  { label: "onClick=", regex: /\bonClick\s*=/ },
];

const FORBIDDEN_NODE_IMPORT_PATTERNS = [
  { label: 'from "node:*"', regex: /\bfrom\s*["']node:[^"']+["']/ },
  { label: 'import("node:*")', regex: /\bimport\s*\(\s*["']node:[^"']+["']\s*\)/ },
  { label: 'require("node:*")', regex: /\brequire\s*\(\s*["']node:[^"']+["']\s*\)/ },
  { label: 'import "node:*"', regex: /^\s*import\s+["']node:[^"']+["']/ },
];

const FORBIDDEN_OVERVIEW_INSTALL_PATTERNS = [
  { label: "paseo plugin add/install", regex: /\bpaseo\s+plugin\s+(?:add|install)\b/i },
  { label: "npm install / npm i", regex: /\bnpm\s+(?:install|i)\b/i },
  { label: "pnpm/yarn/bun add/install", regex: /\b(?:pnpm|yarn|bun)\s+(?:add|install)\b/i },
];

function parseCliArgs(argv) {
  let targetDir = process.cwd();
  let runtimeSmoke = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--runtime-smoke") {
      runtimeSmoke = true;
    } else if (arg === "--target") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--target requires a directory path");
      }
      targetDir = path.resolve(next);
      i += 1;
    } else if (arg.startsWith("--target=")) {
      targetDir = path.resolve(arg.slice("--target=".length));
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return { targetDir, runtimeSmoke };
}

const { targetDir: TARGET_DIR, runtimeSmoke: RUN_RUNTIME_SMOKE } = parseCliArgs(process.argv.slice(2));
const failures = [];

function fail(message) {
  failures.push(message);
  console.error(`FAIL: ${message}`);
}

function pass(message) {
  console.log(`PASS: ${message}`);
}

function toPosix(filePath) {
  return filePath.split(path.sep).join("/");
}

function collectSourceFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      results.push(full);
    }
  }
  return results.sort();
}

/**
 * Strip JS/TS comments while preserving string literals and line numbers.
 */
function stripComments(source) {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = source[i];
        out += c;
        i++;
        if (c === "\\") {
          if (i < len) {
            out += source[i];
            i++;
          }
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Replace fenced code blocks and inline code spans with spaces while preserving newlines.
 */
function stripMarkdownCode(markdown) {
  const withoutFences = markdown.replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2[ \t]*(?=\n|$)/g, (block) =>
    block.replace(/[^\n]/g, " "),
  );
  return withoutFences.replace(/`[^`\n]+`/g, (span) => " ".repeat(span.length));
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

/**
 * Mirrors shared/stream-frame.ts decodeStreamFrame() byte-for-byte.
 */
function decodeStreamFrame(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < STREAM_FRAME_HEADER_BYTES) {
    return null;
  }
  if (bytes[0] !== 0x47 || bytes[1] !== 0x54 || bytes[2] !== 0x46 || bytes[3] !== 0x01) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint32(4, false);
  const offset = view.getFloat64(8, false);
  const streamGeneration = view.getUint32(16, false);
  const payloadLength = view.getUint32(20, false);

  if (!Number.isSafeInteger(offset) || offset < 0 || Object.is(offset, -0)) {
    return null;
  }
  if (payloadLength !== bytes.byteLength - STREAM_FRAME_HEADER_BYTES) {
    return null;
  }
  if (!Number.isSafeInteger(offset + payloadLength)) {
    return null;
  }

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
    payload: payloadLength > 0 ? bytes.slice(STREAM_FRAME_HEADER_BYTES) : new Uint8Array(0),
  };
}

/**
 * Mirrors shared/stream-frame.ts reconcileStreamFrame() byte-for-byte.
 */
function reconcileStreamFrame(appliedOffset, frame) {
  const safeApplied = Number.isSafeInteger(appliedOffset) && appliedOffset >= 0 ? appliedOffset : 0;
  const frameStart = frame.offset;
  const frameLength = frame.payload.byteLength;
  const frameEnd = frameStart + frameLength;

  if (frameStart > safeApplied) {
    return { kind: "gap", expectedOffset: safeApplied, actualOffset: frameStart };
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
    if (frameEnd === safeApplied && (frame.isReplayEnd || frame.isSessionExited)) {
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
    return {
      kind: "apply",
      bytes: frame.payload.slice(safeApplied - frameStart),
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

function bytesEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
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

function verifyClientStaticAudit() {
  const clientDir = path.join(TARGET_DIR, "client");
  const files = collectSourceFiles(clientDir);

  for (const candidate of ["index.client.tsx", "index.client.ts"]) {
    const full = path.join(TARGET_DIR, candidate);
    if (fs.existsSync(full)) files.unshift(full);
  }

  if (files.length === 0) {
    fail("No client source files found under client/ or index.client.tsx");
    return;
  }

  let issues = 0;

  for (const filePath of files) {
    const rel = toPosix(path.relative(TARGET_DIR, filePath));
    const raw = fs.readFileSync(filePath, "utf8");
    const cleaned = stripComments(raw);
    const lines = cleaned.split(/\r?\n/);

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      const lineNo = idx + 1;

      for (const pattern of FORBIDDEN_NODE_IMPORT_PATTERNS) {
        if (pattern.regex.test(line)) {
          fail(`${rel}:${lineNo} contains forbidden Node builtin import (${pattern.label})`);
          issues++;
        }
      }

      if (rel !== "client/web.ts") {
        for (const pattern of FORBIDDEN_DOM_PATTERNS) {
          if (pattern.regex.test(line)) {
            fail(`${rel}:${lineNo} contains raw DOM reference outside client/web.ts (${pattern.label})`);
            issues++;
          }
        }
      }
    }
  }

  if (issues === 0) {
    pass(`Client static audit clean across ${files.length} files (DOM isolated to client/web.ts, zero node:* imports)`);
  }
}

function fallbackPluginOverviewUrl(value) {
  if (!value || !/^https:\/\/[^/?#]/i.test(value) || /[\u0000-\u0020\u007f\\]/.test(value)) {
    return undefined;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password) {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

async function loadPaseoOverviewUrlValidator() {
  try {
    const req = createRequire(import.meta.url);
    const serverEntry = req.resolve("@getpaseo/server");
    const serverReq = createRequire(serverEntry);
    const modPath = serverReq.resolve("@getpaseo/protocol/plugin-overview");
    const mod = await import(pathToFileURL(modPath).href);
    if (typeof mod.pluginOverviewUrl === "function") {
      return { validateUrl: mod.pluginOverviewUrl, source: "@getpaseo/protocol/plugin-overview" };
    }
  } catch {
    // Fall back to exact 1:1 mirror below.
  }
  return { validateUrl: fallbackPluginOverviewUrl, source: "builtin-parity" };
}

function verifyOverviewFile(relPath, validateOverviewUrl = fallbackPluginOverviewUrl) {
  const fullPath = path.join(TARGET_DIR, relPath);
  if (!fs.existsSync(fullPath)) {
    fail(`${relPath} is missing`);
    return;
  }

  const content = fs.readFileSync(fullPath, "utf8");
  if (content.trim().length === 0) {
    fail(`${relPath} is empty`);
    return;
  }

  let issues = 0;

  const emDashMatch = /\u2014/.exec(content);
  if (emDashMatch) {
    fail(`${relPath}:${lineNumberAt(content, emDashMatch.index)} contains an em dash (—), forbidden by overview policy`);
    issues++;
  }

  for (const pattern of FORBIDDEN_OVERVIEW_INSTALL_PATTERNS) {
    const match = pattern.regex.exec(content);
    if (match) {
      fail(`${relPath}:${lineNumberAt(content, match.index)} contains forbidden install command (${pattern.label})`);
      issues++;
    }
  }

  const prose = stripMarkdownCode(content);

  const htmlCommentMatch = /<!--/.exec(prose);
  if (htmlCommentMatch) {
    fail(`${relPath}:${lineNumberAt(prose, htmlCommentMatch.index)} contains a raw HTML comment`);
    issues++;
  }

  // Validate autolinks (<https://...>) using Paseo's exact pluginOverviewUrl rules before stripping.
  for (const match of prose.matchAll(/<(https?:\/\/[^>\s]+)>/gi)) {
    const target = match[1];
    if (!validateOverviewUrl(target)) {
      fail(`${relPath}:${lineNumberAt(prose, match.index)} has invalid Paseo overview autolink "${target}"`);
      issues++;
    }
  }

  const proseWithoutAutolinks = prose.replace(/<https:\/\/[^>\s]+>/g, (m) => " ".repeat(m.length));
  const rawHtmlMatch = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>]*)?\/?>/.exec(proseWithoutAutolinks);
  if (rawHtmlMatch) {
    fail(`${relPath}:${lineNumberAt(proseWithoutAutolinks, rawHtmlMatch.index)} contains raw HTML tag "${rawHtmlMatch[0]}"`);
    issues++;
  }

  const insecureHttpMatch = /\bhttp:\/\//i.exec(prose);
  if (insecureHttpMatch) {
    fail(`${relPath}:${lineNumberAt(prose, insecureHttpMatch.index)} contains a non-HTTPS http:// link`);
    issues++;
  }

  const inlineLinkRegex = /!?\[[^\]]*\]\(([^)]+)\)/g;
  for (const match of prose.matchAll(inlineLinkRegex)) {
    const rawTarget = match[1].trim();
    const firstToken = rawTarget.split(/\s+/)[0].replace(/^<|>$/g, "");
    if (!validateOverviewUrl(firstToken)) {
      fail(`${relPath}:${lineNumberAt(prose, match.index)} has invalid Paseo overview link target "${firstToken}"`);
      issues++;
    }
  }

  const refLinkRegex = /^\s*\[[^\]]+\]:\s*(\S+)/gm;
  for (const match of prose.matchAll(refLinkRegex)) {
    const target = match[1].trim().replace(/^<|>$/g, "");
    if (!validateOverviewUrl(target)) {
      fail(`${relPath}:${lineNumberAt(prose, match.index)} has invalid Paseo overview reference link "${target}"`);
      issues++;
    }
  }

  if (issues === 0) {
    pass(`${relPath} passes Paseo pluginOverviewPolicy`);
  }
}

function verifyMetadataConsistency() {
  const manifestPath = path.join(TARGET_DIR, "paseo-plugin.json");
  const packagePath = path.join(TARGET_DIR, "package.json");

  if (!fs.existsSync(manifestPath)) {
    fail("paseo-plugin.json is missing");
    return;
  }
  if (!fs.existsSync(packagePath)) {
    fail("package.json is missing");
    return;
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const pkg = JSON.parse(fs.readFileSync(packagePath, "utf8"));

  if (manifest.description !== pkg.description) {
    fail(`Description mismatch between paseo-plugin.json ("${manifest.description}") and package.json ("${pkg.description}")`);
  } else {
    pass("paseo-plugin.json and package.json descriptions match");
  }

  if (pkg.private !== true) {
    fail(`package.json#private must be true for Git-distributed Paseo plugins with build=["npm","ci",...] (got ${JSON.stringify(pkg.private)})`);
  } else {
    pass("package.json#private is true (safe for Git distribution)");
  }

  if (manifest.translations !== undefined) {
    if (typeof manifest.translations !== "object" || manifest.translations === null || Array.isArray(manifest.translations)) {
      fail("paseo-plugin.json translations must be a plain object");
    } else {
      let transIssues = 0;
      for (const [locale, entry] of Object.entries(manifest.translations)) {
        if (locale.toLowerCase() === "en") {
          fail('paseo-plugin.json translations must not include "en"');
          transIssues++;
          continue;
        }
        let canonical = null;
        try {
          canonical = Intl.getCanonicalLocales(locale)[0];
        } catch {
          canonical = null;
        }
        if (canonical !== locale) {
          fail(`paseo-plugin.json translation locale "${locale}" is not canonical BCP-47 (expected "${canonical ?? "valid tag"}")`);
          transIssues++;
        }
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
          fail(`paseo-plugin.json translations["${locale}"] must be an object`);
          transIssues++;
          continue;
        }
        for (const key of Object.keys(entry)) {
          if (key !== "name" && key !== "description") {
            fail(`paseo-plugin.json translations["${locale}"] has unsupported field "${key}"`);
            transIssues++;
          }
        }
      }
      if (transIssues === 0) {
        pass(`paseo-plugin.json translations valid (${Object.keys(manifest.translations).join(", ")})`);
      }
    }
  }

  // L1 & Bug #231: Verify THIRD_PARTY_LICENSES.md ships alongside bundled server fonts.
  const nerdBundled = isBundledNerdSymbolsFontEnabled(TARGET_DIR);
  const emojiSymbolsBundled = isBundledEmojiSymbolsEnabled(TARGET_DIR);
  if (nerdBundled || emojiSymbolsBundled) {
    const thirdPartyPath = path.join(TARGET_DIR, "THIRD_PARTY_LICENSES.md");
    if (!fs.existsSync(thirdPartyPath)) {
      fail("THIRD_PARTY_LICENSES.md is missing while bundled server font(s) are enabled");
    } else {
      const licContent = fs.readFileSync(thirdPartyPath, "utf8");
      let licIssues = 0;
      if (nerdBundled && (!licContent.includes("The MIT License (MIT)") || !licContent.includes("SymbolsNerdFont-Regular.ttf"))) {
        fail("THIRD_PARTY_LICENSES.md is missing MIT License attribution for SymbolsNerdFont-Regular.ttf");
        licIssues++;
      }
      if (
        emojiSymbolsBundled &&
        (!licContent.includes("SIL OPEN FONT LICENSE Version 1.1") ||
          !licContent.includes("NotoEmoji[wght].ttf") ||
          !licContent.includes("NotoSansSymbols2-Regular.ttf"))
      ) {
        fail(
          "THIRD_PARTY_LICENSES.md is missing SIL OFL 1.1 attribution for NotoEmoji[wght].ttf and/or NotoSansSymbols2-Regular.ttf",
        );
        licIssues++;
      }
      if (!Array.isArray(pkg.files) || !pkg.files.includes("THIRD_PARTY_LICENSES.md")) {
        fail('package.json#files must include "THIRD_PARTY_LICENSES.md" when bundled fonts are enabled');
        licIssues++;
      }
      if (licIssues === 0) {
        pass(
          `THIRD_PARTY_LICENSES.md present alongside bundled server fonts (nerd=${nerdBundled}, emoji+symbols2=${emojiSymbolsBundled}) and included in package.json#files`,
        );
      }
    }
  }
}

/**
 * Forks Paseo's ACTUAL plugin-process.js subprocess over real Node advanced IPC,
 * exercising initialize, RPC invoke, Uint8Array subscriptions, GTF\x01 framing,
 * split multi-byte UTF-8 reconnect & STREAM_FLAG_CATCHUP, idempotent close, and clean shutdown.
 */
async function runRealPluginWorkerIpcSmoke(pluginsDir, serverBundle, protocolBinary) {
  if (process.platform === "win32") {
    pass("Real Paseo plugin-process.js worker IPC smoke skipped on win32");
    return;
  }

  const {
    PluginFrameOpcode,
    encodePluginEventFrame,
    encodePluginOutputFrame,
    decodePluginFrame,
    assertPluginWireValue,
  } = protocolBinary;

  const workerPath = fs.realpathSync(path.join(pluginsDir, "plugin-process.js"));
  const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-plugin-settings-"));
  const tmpWorkspaceDir = fs.realpathSync(os.tmpdir());

  const child = fork(workerPath, [], {
    serialization: "advanced",
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });

  let stderrBuf = "";
  child.stderr?.on("data", (chunk) => {
    stderrBuf = (stderrBuf + chunk.toString("utf8")).slice(-4096);
  });

  const pendingRequests = new Map();
  const subscriptionListeners = new Map();

  let resolveReady;
  let rejectReady;
  const readyPromise = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const closePromise = new Promise((resolve) => {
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

  const seenSessionTypes = [];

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
            serverId: "ci-smoke",
            version: PASEO_VERSION,
            features: { ownedSubscriptions: true },
          },
        });
      } else if (frame.type === "session" && frame.message?.type === "fetch_workspaces_request") {
        seenSessionTypes.push("fetch_workspaces_request");
        sendSession({
          type: "fetch_workspaces_response",
          payload: {
            requestId: frame.message.requestId,
            entries: [
              {
                id: "ws-ipc-smoke",
                projectId: "proj-ipc-smoke",
                projectDisplayName: "CI Smoke",
                projectRootPath: tmpWorkspaceDir,
                workspaceDirectory: tmpWorkspaceDir,
                projectKind: "directory",
                workspaceKind: "directory",
                name: "ci-smoke",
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
        seenSessionTypes.push("get_daemon_config_request");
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
                  args: ["-c", "printf '%s-%s\\n' profile claude-ok; exec /bin/sh"],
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
      } else if (frame.type === "session" && typeof frame.message?.type === "string") {
        seenSessionTypes.push(frame.message.type);
      }
      return;
    }

    if (msg.type === "ready") {
      resolveReady(msg);
      return;
    }

    if (msg.type === "fatal") {
      const err = new Error(`Paseo plugin worker fatal: ${msg.error}`);
      rejectReady(err);
      for (const req of pendingRequests.values()) req.reject(err);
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
      `Paseo plugin worker exited unexpectedly (code=${code}, signal=${signal}, stderr=${stderrBuf.trim()})`,
    );
    rejectReady(err);
    for (const req of pendingRequests.values()) req.reject(err);
    pendingRequests.clear();
  });

  function invokeRpc(method, input) {
    const requestId = randomUUID();
    const promise = new Promise((resolve, reject) => {
      pendingRequests.set(requestId, { resolve, reject });
    });
    child.send({ type: "invoke", requestId, method, input });
    return withTimeout(
      promise,
      RUNTIME_SMOKE_TIMEOUT_MS,
      `worker RPC ${method} (seenSessionTypes=${JSON.stringify(seenSessionTypes)}, stderr=${JSON.stringify(stderrBuf.trim())})`,
    );
  }

  async function openSubscription(method, input, handlersObj) {
    const requestId = randomUUID();
    const subscriptionId = randomUUID();
    subscriptionListeners.set(subscriptionId, {
      onEvent: handlersObj.onEvent,
      onClosed: handlersObj.onClosed ?? (() => {}),
    });
    const ackPromise = new Promise((resolve, reject) => {
      pendingRequests.set(requestId, { resolve, reject });
    });
    child.send({ type: "subscribe", requestId, subscriptionId, method, input });
    try {
      await withTimeout(ackPromise, RUNTIME_SMOKE_TIMEOUT_MS, `worker subscribe ${method}`);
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

  try {
    child.send({
      type: "initialize",
      pluginId: EXPECTED_PLUGIN_ID,
      bundle: serverBundle,
      appVersion: PASEO_VERSION,
      pluginDirectory: TARGET_DIR,
      settingsDirectory: settingsDir,
    });

    const readyMsg = await withTimeout(readyPromise, RUNTIME_SMOKE_TIMEOUT_MS, "plugin-process ready");
    for (const method of EXPECTED_RPC_METHODS) {
      if (!Array.isArray(readyMsg.methods) || !readyMsg.methods.includes(method)) {
        throw new Error(`plugin-process ready missing expected RPC method "${method}"`);
      }
    }
    for (const sub of EXPECTED_SUBSCRIPTIONS) {
      if (!Array.isArray(readyMsg.subscriptions) || !readyMsg.subscriptions.includes(sub)) {
        throw new Error(`plugin-process ready missing expected subscription "${sub}"`);
      }
    }
    if (Array.isArray(readyMsg.hooks) && !readyMsg.hooks.includes("terminal.create.before")) {
      throw new Error(
        `plugin-process ready hooks missing "terminal.create.before" (got ${JSON.stringify(readyMsg.hooks)})`,
      );
    }

    // 0a. Verify Paseo Terminal profiles RPC (ghostty.profiles.list), honest non-persistent
    //     launcher patch on Paseo 0.18.2 read-only server PluginSettings (R2-M7), empty launch
    //     claim returning { launch: null, claimId: null } (R2-M4), and claimId-checked launch ack.
    const profilesRes = await invokeRpc("ghostty.profiles.list", {});
    if (
      !profilesRes ||
      !Array.isArray(profilesRes.profiles) ||
      profilesRes.useGhosttyForPaseoTerminal !== false ||
      profilesRes.showHeaderLauncher !== true ||
      profilesRes.minimalMode !== true
    ) {
      throw new Error(`Unexpected worker ghostty.profiles.list output: ${JSON.stringify(profilesRes)}`);
    }
    const claudeProfile = profilesRes.profiles.find(
      (p) => p?.id === "claude-limited" && p?.name === "Claude Limited",
    );
    const codexProfile = profilesRes.profiles.find(
      (p) => p?.id === "codex-limited" && p?.name === "Codex Limited",
    );
    if (!claudeProfile || !codexProfile) {
      throw new Error(
        `Worker ghostty.profiles.list missing expected daemon Terminal profiles (got ${JSON.stringify(profilesRes.profiles)})`,
      );
    }

    // R2-M7: Paseo 0.18.2 worker exposes read-only server PluginSettings (no .set()), so
    // ghostty.launcher.patch-settings MUST honestly return ok: false without creating a phantom overlay.
    const patchOff = await invokeRpc("ghostty.launcher.patch-settings", { minimalMode: false });
    if (!patchOff || patchOff.ok !== false || patchOff.minimalMode !== true) {
      throw new Error(
        `Expected read-only worker ghostty.launcher.patch-settings to return { ok: false, minimalMode: true } (R2-M7), got ${JSON.stringify(patchOff)}`,
      );
    }
    const profilesAfterPatch = await invokeRpc("ghostty.profiles.list", {});
    if (profilesAfterPatch?.minimalMode !== true) {
      throw new Error(
        `Expected ghostty.profiles.list to preserve persistent minimalMode=true with no phantom overlay (R2-M7), got ${JSON.stringify(profilesAfterPatch)}`,
      );
    }

    const emptyClaim = await invokeRpc("ghostty.launch.claim", { workspaceId: "ws-ipc-smoke" });
    if (!emptyClaim || emptyClaim.launch !== null || emptyClaim.claimId !== null) {
      throw new Error(
        `Expected empty worker ghostty.launch.claim to return { launch: null, claimId: null } (R2-M4), got ${JSON.stringify(emptyClaim)}`,
      );
    }
    const missingAck = await invokeRpc("ghostty.launch.ack", {
      workspaceId: "ws-ipc-smoke",
      requestId: "nonexistent-launch-req",
      claimId: "stale-claim-id",
      outcome: "release",
    });
    if (!missingAck || missingAck.ok !== false) {
      throw new Error(`Expected unknown worker ghostty.launch.ack to return { ok: false }, got ${JSON.stringify(missingAck)}`);
    }

    // 0a-2 (Bug #230 + R2-H3): Verify ghostty.sessions.cleanup-detached protects watcher-pinned
    //       workspaces and newly created (15s reserved) sessions, while reaping truly detached
    //       (previously attached, 0-viewer) orphans and honoring excludeSessionIds.
    const emptyCleanup = await invokeRpc("ghostty.sessions.cleanup-detached", {
      workspaceId: "ws-ipc-smoke",
    });
    if (!emptyCleanup || emptyCleanup.ok !== true || emptyCleanup.closedCount !== 0) {
      throw new Error(
        `Expected empty worker ghostty.sessions.cleanup-detached to return { ok: true, closedCount: 0 }, got ${JSON.stringify(emptyCleanup)}`,
      );
    }
    const orphanToReap = await invokeRpc("ghostty.session.create", {
      workspaceId: "ws-ipc-smoke",
      cols: 80,
      rows: 24,
    });
    const orphanExcluded = await invokeRpc("ghostty.session.create", {
      workspaceId: "ws-ipc-smoke",
      cols: 80,
      rows: 24,
    });
    const reservedNew = await invokeRpc("ghostty.session.create", {
      workspaceId: "ws-ipc-smoke",
      cols: 80,
      rows: 24,
    });
    if (!orphanToReap?.ready || !orphanExcluded?.ready || !reservedNew?.ready) {
      throw new Error("Failed to spawn test sessions for cleanup-detached smoke");
    }

    // Attach + detach once on orphanToReap and orphanExcluded to clear their 15s initial reservation,
    // leaving reservedNew untouched (never attached -> protected by R2-H3 reservation!).
    const attachThenDetach = async (sessionId) => {
      let resolveFirstFrame;
      const firstFrame = new Promise((resolve) => {
        resolveFirstFrame = resolve;
      });
      const tmpSub = await openSubscription(
        "ghostty.session.output",
        { sessionId, fromOffset: 0, mode: "initial" },
        {
          onEvent() {
            resolveFirstFrame();
          },
          onClosed() {
            resolveFirstFrame();
          },
        },
      );
      await withTimeout(firstFrame, RUNTIME_SMOKE_TIMEOUT_MS, `initial attach clear-reservation for ${sessionId}`);
      tmpSub.unsubscribe();
      await new Promise((resolve) => setTimeout(resolve, 25));
    };
    await attachThenDetach(orphanToReap.sessionId);
    await attachThenDetach(orphanExcluded.sessionId);

    // R2-H3: Active workspaceSessionsSub watcher MUST prevent cleanup-detached from closing inactive tabs.
    const guardWatchSub = await openSubscription(
      "ghostty.sessions.watch",
      { workspaceId: "ws-ipc-smoke" },
      { onEvent() {}, onClosed() {} },
    );
    const watcherProtectedCleanup = await invokeRpc("ghostty.sessions.cleanup-detached", {
      workspaceId: "ws-ipc-smoke",
    });
    guardWatchSub.unsubscribe();
    await new Promise((resolve) => setTimeout(resolve, 25));
    if (!watcherProtectedCleanup || watcherProtectedCleanup.ok !== true || watcherProtectedCleanup.closedCount !== 0) {
      throw new Error(
        `Expected watcher-pinned workspace cleanup-detached to return closedCount=0 (R2-H3), got ${JSON.stringify(watcherProtectedCleanup)}`,
      );
    }

    // With 0 watchers: orphanToReap is reaped (1), while orphanExcluded (excluded) and reservedNew (15s reserved) survive!
    const selectiveCleanup = await invokeRpc("ghostty.sessions.cleanup-detached", {
      workspaceId: "ws-ipc-smoke",
      excludeSessionIds: [orphanExcluded.sessionId],
    });
    if (!selectiveCleanup || selectiveCleanup.ok !== true || selectiveCleanup.closedCount !== 1) {
      throw new Error(
        `Expected selective worker ghostty.sessions.cleanup-detached to close exactly 1 unreserved orphan (R2-H3), got ${JSON.stringify(selectiveCleanup)}`,
      );
    }
    const reapedCheck = await invokeRpc("ghostty.session.get", { sessionId: orphanToReap.sessionId });
    const excludedCheck = await invokeRpc("ghostty.session.get", { sessionId: orphanExcluded.sessionId });
    const reservedCheck = await invokeRpc("ghostty.session.get", { sessionId: reservedNew.sessionId });
    if (
      reapedCheck?.alive !== false ||
      !excludedCheck?.exists ||
      excludedCheck?.alive !== true ||
      !reservedCheck?.exists ||
      reservedCheck?.alive !== true
    ) {
      throw new Error(
        `Worker cleanup-detached R2-H3 state mismatch (reaped=${JSON.stringify(reapedCheck)}, excluded=${JSON.stringify(excludedCheck)}, reserved=${JSON.stringify(reservedCheck)})`,
      );
    }
    const closeReserved = await invokeRpc("ghostty.session.close", { sessionId: reservedNew.sessionId });
    const finalOrphanCleanup = await invokeRpc("ghostty.sessions.cleanup-detached", {
      workspaceId: "ws-ipc-smoke",
    });
    if (!closeReserved?.ok || !finalOrphanCleanup || finalOrphanCleanup.ok !== true || finalOrphanCleanup.closedCount !== 1) {
      throw new Error(
        `Expected final cleanup of reservedNew + orphanExcluded to succeed, got closeReserved=${JSON.stringify(closeReserved)}, finalCleanup=${JSON.stringify(finalOrphanCleanup)}`,
      );
    }

    // 0b. Verify ghostty.fonts.list / ghostty.fonts.read returning "Symbols Nerd Font" (2,440,316 B),
    //     Emoji fallback ("Noto Color Emoji" 1,982,596 B bundled or host NotoColorEmoji),
    //     and "Noto Sans Symbols 2" (656,828 B bundled) over Paseo binary Output frames!
    const nerdBundled = isBundledNerdSymbolsFontEnabled(TARGET_DIR);
    const emojiSymbolsBundled = isBundledEmojiSymbolsEnabled(TARGET_DIR);
    const workerFontsRes = await invokeRpc("ghostty.fonts.list", {
      preferredFamily: "JetBrains Mono",
    });
    if (!workerFontsRes || !Array.isArray(workerFontsRes.fonts)) {
      throw new Error(`Unexpected worker ghostty.fonts.list output: ${JSON.stringify(workerFontsRes)}`);
    }

    const verifyWorkerFontBinaryRead = async (desc, label, bundledExpectedId, bundledExpectedBytes) => {
      if (desc.id === bundledExpectedId && desc.bytes !== bundledExpectedBytes) {
        throw new Error(
          `Expected bundled ${label} descriptor bytes=${bundledExpectedBytes}, got ${JSON.stringify(desc)}`,
        );
      }
      const bytes = await invokeRpc("ghostty.fonts.read", {
        id: desc.id,
        revision: desc.revision,
      });
      if (!(bytes instanceof Uint8Array)) {
        throw new Error(
          `Worker ghostty.fonts.read for ${label} did not return Uint8Array: ${Object.prototype.toString.call(bytes)}`,
        );
      }
      assertPluginWireValue(bytes, `worker ghostty.fonts.read ${label}`);
      const wire = encodePluginOutputFrame(`worker-font-${desc.id}`, bytes);
      const decoded = decodePluginFrame(wire);
      if (!decoded || decoded.opcode !== PluginFrameOpcode.Output || !bytesEqual(decoded.payload, bytes)) {
        throw new Error(`Paseo binary Output frame round-trip failed for worker ${label}`);
      }
      if (!hasValidSfntMagic(bytes)) {
        throw new Error(
          `Worker ${label} failed SFNT magic validation: ${Buffer.from(bytes.subarray(0, 4)).toString("hex")}`,
        );
      }
      if (desc.id === bundledExpectedId) {
        if (
          bytes.byteLength !== bundledExpectedBytes ||
          bytes[0] !== 0x00 ||
          bytes[1] !== 0x01 ||
          bytes[2] !== 0x00 ||
          bytes[3] !== 0x00
        ) {
          throw new Error(
            `Bundled ${label} bytes/magic mismatch (bytes=${bytes.byteLength}, magic=${Buffer.from(bytes.subarray(0, 4)).toString("hex")})`,
          );
        }
      }
      return bytes;
    };

    const nerdDesc = workerFontsRes.fonts.find(
      (f) => f?.kind === "symbol" && f?.name === BUNDLED_NERD_SYMBOLS_FONT_NAME,
    );
    let nerdFontSummary = "Symbols Nerd Font pending sync";
    if (nerdBundled) {
      if (!nerdDesc) {
        throw new Error(
          `Expected "${BUNDLED_NERD_SYMBOLS_FONT_NAME}" in worker ghostty.fonts.list when bundled (got ${JSON.stringify(workerFontsRes.fonts)})`,
        );
      }
      const nerdBytes = await verifyWorkerFontBinaryRead(
        nerdDesc,
        BUNDLED_NERD_SYMBOLS_FONT_NAME,
        BUNDLED_NERD_SYMBOLS_FONT_ID,
        BUNDLED_NERD_SYMBOLS_FONT_BYTES,
      );
      nerdFontSummary = `${BUNDLED_NERD_SYMBOLS_FONT_NAME} ${nerdBytes.byteLength} B valid TTF ok`;
    } else if (nerdDesc) {
      const nerdBytes = await verifyWorkerFontBinaryRead(
        nerdDesc,
        BUNDLED_NERD_SYMBOLS_FONT_NAME,
        BUNDLED_NERD_SYMBOLS_FONT_ID,
        BUNDLED_NERD_SYMBOLS_FONT_BYTES,
      );
      nerdFontSummary = `host ${BUNDLED_NERD_SYMBOLS_FONT_NAME} ${nerdBytes.byteLength} B valid SFNT ok`;
    }

    const emojiDesc = workerFontsRes.fonts.find((f) => f?.kind === "emoji");
    const symbols2Desc = workerFontsRes.fonts.find(
      (f) => f?.kind === "symbol" && f?.name === BUNDLED_SYMBOLS2_FONT_NAME,
    );
    let emojiSymbolsSummary = "Emoji+Symbols2 pending sync";
    if (emojiSymbolsBundled) {
      if (!emojiDesc) {
        throw new Error(
          `Expected an emoji font descriptor in worker ghostty.fonts.list when bundled (got ${JSON.stringify(workerFontsRes.fonts)})`,
        );
      }
      if (!symbols2Desc) {
        throw new Error(
          `Expected "${BUNDLED_SYMBOLS2_FONT_NAME}" in worker ghostty.fonts.list when bundled (got ${JSON.stringify(workerFontsRes.fonts)})`,
        );
      }
      const emojiBytes = await verifyWorkerFontBinaryRead(
        emojiDesc,
        BUNDLED_EMOJI_FONT_NAME,
        BUNDLED_EMOJI_FONT_ID,
        BUNDLED_EMOJI_FONT_BYTES,
      );
      const symbols2Bytes = await verifyWorkerFontBinaryRead(
        symbols2Desc,
        BUNDLED_SYMBOLS2_FONT_NAME,
        BUNDLED_SYMBOLS2_FONT_ID,
        BUNDLED_SYMBOLS2_FONT_BYTES,
      );
      emojiSymbolsSummary = `emoji(${emojiDesc.name}) ${emojiBytes.byteLength} B + ${BUNDLED_SYMBOLS2_FONT_NAME} ${symbols2Bytes.byteLength} B ok`;
    } else if (emojiDesc) {
      const emojiBytes = await verifyWorkerFontBinaryRead(
        emojiDesc,
        BUNDLED_EMOJI_FONT_NAME,
        BUNDLED_EMOJI_FONT_ID,
        BUNDLED_EMOJI_FONT_BYTES,
      );
      emojiSymbolsSummary = `host emoji(${emojiDesc.name}) ${emojiBytes.byteLength} B ok, Symbols2 pending sync`;
    }

    // 0c. Subscribe to ghostty.sessions.watch (M4) and verify live empty -> created updates.
    let watchedInitialEmpty = false;
    const watchedSessionIds = new Set();
    let resolveWatchInitial;
    let rejectWatchSub;
    const watchInitialPromise = new Promise((resolve, reject) => {
      resolveWatchInitial = resolve;
      rejectWatchSub = reject;
    });
    let expectedCreatedSessionId = null;
    let resolveWatchCreated;
    const watchCreatedPromise = new Promise((resolve, reject) => {
      resolveWatchCreated = resolve;
      const prevReject = rejectWatchSub;
      rejectWatchSub = (err) => {
        prevReject(err);
        reject(err);
      };
    });
    const subWatchSessions = await openSubscription(
      "ghostty.sessions.watch",
      { workspaceId: "ws-ipc-smoke" },
      {
        onEvent(event) {
          try {
            if (!event || !Array.isArray(event.sessions)) {
              throw new Error(`Unexpected ghostty.sessions.watch event: ${JSON.stringify(event)}`);
            }
            if (!watchedInitialEmpty && event.sessions.length === 0) {
              watchedInitialEmpty = true;
              resolveWatchInitial();
            }
            for (const s of event.sessions) {
              if (s?.sessionId && s?.alive === true) {
                watchedSessionIds.add(s.sessionId);
              }
            }
            if (expectedCreatedSessionId && watchedSessionIds.has(expectedCreatedSessionId)) {
              resolveWatchCreated();
            }
          } catch (err) {
            rejectWatchSub(err);
          }
        },
        onClosed(error) {
          if (error) rejectWatchSub(new Error(`Worker ghostty.sessions.watch closed with error: ${error}`));
        },
      },
    );
    await withTimeout(watchInitialPromise, RUNTIME_SMOKE_TIMEOUT_MS, "worker IPC ghostty.sessions.watch initial empty list");

    // 1. Real worker IPC create -> first attach with mode: "initial" -> verify
    //    INITIAL | REPLAY_END | SESSION_ALIVE | PRIMARY_VIEWER boundary -> write ASCII & UTF-8 markers.
    const created = await invokeRpc("ghostty.session.create", {
      workspaceId: "ws-ipc-smoke",
      cols: 80,
      rows: 24,
    });
    if (!created?.ready || created.streamOffset !== 0 || created.cwd !== tmpWorkspaceDir) {
      subWatchSessions.unsubscribe();
      throw new Error(
        `Unexpected worker createSession output: ${JSON.stringify(created)} (expected cwd=${tmpWorkspaceDir})`,
      );
    }
    expectedCreatedSessionId = created.sessionId;
    if (watchedSessionIds.has(expectedCreatedSessionId)) {
      resolveWatchCreated();
    }
    await withTimeout(watchCreatedPromise, RUNTIME_SMOKE_TIMEOUT_MS, "worker IPC ghostty.sessions.watch live session create update");
    subWatchSessions.unsubscribe();

    // M3: Before ack-initial, ghostty.session.get MUST report initialAttachCompleted=false.
    const sessionBeforeAck = await invokeRpc("ghostty.session.get", { sessionId: created.sessionId });
    if (!sessionBeforeAck?.exists || sessionBeforeAck.initialAttachCompleted !== false) {
      throw new Error(
        `Expected ghostty.session.get before ack-initial to report initialAttachCompleted=false, got ${JSON.stringify(sessionBeforeAck)}`,
      );
    }

    let appliedOffset = 0;
    let sub1Boundary = null;
    let ipcFrames = 0;
    let decodedText = "";
    const rawDeliveredChunks = [];
    const decoder1 = new TextDecoder("utf-8", { fatal: false });
    let resolveAsciiMarker;
    let resolveUtf8Marker;
    let resolveDedupSentinel;
    let rejectSub1;
    const asciiMarkerPromise = new Promise((resolve, reject) => {
      resolveAsciiMarker = resolve;
      rejectSub1 = reject;
    });
    const utf8MarkerPromise = new Promise((resolve, reject) => {
      resolveUtf8Marker = resolve;
      const prevReject = rejectSub1;
      rejectSub1 = (err) => {
        prevReject(err);
        reject(err);
      };
    });
    const dedupSentinelPromise = new Promise((resolve, reject) => {
      resolveDedupSentinel = resolve;
      const prevReject = rejectSub1;
      rejectSub1 = (err) => {
        prevReject(err);
        reject(err);
      };
    });

    const sub1 = await openSubscription(
      "ghostty.session.output",
      { sessionId: created.sessionId, fromOffset: 0, mode: "initial" },
      {
        onEvent(event) {
          try {
            if (!(event instanceof Uint8Array)) {
              throw new Error(`Worker IPC subscription.event is not Uint8Array: ${Object.prototype.toString.call(event)}`);
            }
            assertPluginWireValue(event, "worker subscription.event");
            const wire = encodePluginEventFrame("worker-sub-1", event);
            const wireDecoded = decodePluginFrame(wire);
            if (!wireDecoded || wireDecoded.opcode !== PluginFrameOpcode.Event || !bytesEqual(wireDecoded.payload, event)) {
              throw new Error("Paseo binary Event frame mismatch on worker IPC event");
            }
            const gtf = decodeStreamFrame(event);
            if (!gtf) {
              throw new Error("Worker IPC event failed GTF\\x01 decoding");
            }
            const reconciled = reconcileStreamFrame(appliedOffset, gtf);
            if (reconciled.kind === "gap") {
              throw new Error(`Unexpected gap on worker IPC sub1: expected=${reconciled.expectedOffset}, actual=${reconciled.actualOffset}`);
            }
            ipcFrames += 1;
            if (reconciled.kind === "apply") {
              appliedOffset = reconciled.nextOffset;
              if (reconciled.isReplayEnd && !sub1Boundary) {
                sub1Boundary = {
                  isInitial: reconciled.isInitial,
                  isReplay: reconciled.isReplay,
                  isCatchup: reconciled.isCatchup,
                  isReplayEnd: reconciled.isReplayEnd,
                  isSessionAlive: reconciled.isSessionAlive,
                  isSessionExited: reconciled.isSessionExited,
                  isPrimaryViewer: reconciled.isPrimaryViewer,
                };
              }
              if (reconciled.bytes.byteLength > 0) {
                rawDeliveredChunks.push(Buffer.from(reconciled.bytes));
                decodedText += decoder1.decode(reconciled.bytes, { stream: true });
                if (decodedText.includes("paseo-worker-ipc-ok")) resolveAsciiMarker();
                if (decodedText.includes("中文🚀-utf8-ok")) resolveUtf8Marker();
                if (decodedText.includes("reply-dedup-after")) resolveDedupSentinel();
              }
            }
          } catch (err) {
            rejectSub1(err);
          }
        },
        onClosed(error) {
          if (error) rejectSub1(new Error(`Worker sub1 closed with error: ${error}`));
        },
      },
    );

    const write1 = await invokeRpc("ghostty.session.write", {
      sessionId: created.sessionId,
      data: "printf '%s-%s\\n' paseo worker-ipc-ok\n",
    });
    if (!write1?.ok) {
      throw new Error(`Worker write1 failed: ${JSON.stringify(write1)}`);
    }
    await withTimeout(asciiMarkerPromise, RUNTIME_SMOKE_TIMEOUT_MS, 'worker IPC marker "paseo-worker-ipc-ok"');

    const writeUtf8 = await invokeRpc("ghostty.session.write", {
      sessionId: created.sessionId,
      data: "printf '%s-%s\\n' '中文🚀' utf8-ok\n",
    });
    if (!writeUtf8?.ok) {
      throw new Error(`Worker writeUtf8 failed: ${JSON.stringify(writeUtf8)}`);
    }
    await withTimeout(utf8MarkerPromise, RUNTIME_SMOKE_TIMEOUT_MS, 'worker IPC marker "中文🚀-utf8-ok"');

    // 1a-r8 (R8-H1 + R8-M4): Verify duplicate replyId write dedup & structured resize result.
    const dedupWrite1 = await invokeRpc("ghostty.session.write", {
      sessionId: created.sessionId,
      data: "printf '%s-%s\\n' reply-dedup once\n",
      replyId: "startup:smoke-dedup:0",
    });
    const dedupWrite2 = await invokeRpc("ghostty.session.write", {
      sessionId: created.sessionId,
      data: "printf '%s-%s\\n' reply-dedup DUPLICATE\n",
      replyId: "startup:smoke-dedup:0",
    });
    const dedupSentinelWrite = await invokeRpc("ghostty.session.write", {
      sessionId: created.sessionId,
      data: "printf '%s-%s\\n' reply-dedup after\n",
    });
    if (!dedupWrite1?.ok || !dedupWrite2?.ok || !dedupSentinelWrite?.ok) {
      throw new Error(
        `Worker replyId dedup writes failed: w1=${JSON.stringify(dedupWrite1)}, w2=${JSON.stringify(dedupWrite2)}, sentinel=${JSON.stringify(dedupSentinelWrite)}`,
      );
    }
    await withTimeout(dedupSentinelPromise, RUNTIME_SMOKE_TIMEOUT_MS, 'worker IPC dedup sentinel "reply-dedup-after"');
    if (!decodedText.includes("reply-dedup-once") || decodedText.includes("reply-dedup-DUPLICATE")) {
      throw new Error(
        `Worker replyId deduplication failed (hasOnce=${decodedText.includes("reply-dedup-once")}, hasDup=${decodedText.includes("reply-dedup-DUPLICATE")})`,
      );
    }

    const resizeOk = await invokeRpc("ghostty.session.resize", {
      sessionId: created.sessionId,
      cols: 100,
      rows: 30,
    });
    if (resizeOk?.ok !== true || resizeOk?.error !== null) {
      throw new Error(`Expected ghostty.session.resize to return { ok: true, error: null }, got ${JSON.stringify(resizeOk)}`);
    }
    const resizeMissing = await invokeRpc("ghostty.session.resize", {
      sessionId: "nonexistent-session-id",
      cols: 100,
      rows: 30,
    });
    if (resizeMissing?.ok !== false || typeof resizeMissing?.error !== "string" || resizeMissing.error.length === 0) {
      throw new Error(`Expected ghostty.session.resize on missing session to return { ok: false, error: <string> }, got ${JSON.stringify(resizeMissing)}`);
    }

    if (
      !sub1Boundary ||
      !sub1Boundary.isInitial ||
      sub1Boundary.isReplay ||
      sub1Boundary.isCatchup ||
      !sub1Boundary.isReplayEnd ||
      !sub1Boundary.isSessionAlive ||
      sub1Boundary.isSessionExited ||
      !sub1Boundary.isPrimaryViewer ||
      appliedOffset <= 0
    ) {
      throw new Error(
        `Worker sub1 initial boundary mismatch (boundary=${JSON.stringify(sub1Boundary)}, appliedOffset=${appliedOffset})`,
      );
    }

    // 1b. Multi-viewer STREAM_FLAG_PRIMARY_VIEWER designation & promotion over real worker IPC:
    //     attach viewer 2 while viewer 1 (sub1) is active -> verify viewer 2 is NOT primary ->
    //     unsubscribe viewer 1 -> verify viewer 2 receives STREAM_FLAG_PRIMARY_VIEWER promotion.
    const secondaryStartOffset = appliedOffset;
    let secondaryOffset = secondaryStartOffset;
    let secondaryBoundary = null;
    let sawPrimaryBeforeUnsub = false;
    let unsubscribedPrimary = false;
    let secondaryPromoted = false;
    let secondaryPromotedWithStartupProbe = false;
    let startupProbePreservedOffset = false;
    let resolveSecondaryBoundary;
    let rejectSecondaryBoundary;
    const secondaryBoundaryPromise = new Promise((resolve, reject) => {
      resolveSecondaryBoundary = resolve;
      rejectSecondaryBoundary = reject;
    });
    let resolveSecondaryPromoted;
    let rejectSecondaryPromoted;
    const secondaryPromotedPromise = new Promise((resolve, reject) => {
      resolveSecondaryPromoted = resolve;
      rejectSecondaryPromoted = reject;
    });

    const subSecondary = await openSubscription(
      "ghostty.session.output",
      { sessionId: created.sessionId, fromOffset: secondaryStartOffset, mode: "continue" },
      {
        onEvent(event) {
          try {
            if (!(event instanceof Uint8Array)) {
              throw new Error(`Worker secondary event is not Uint8Array: ${Object.prototype.toString.call(event)}`);
            }
            const gtf = decodeStreamFrame(event);
            if (!gtf) throw new Error("Worker secondary event failed GTF\\x01 decoding");
            const reconciled = reconcileStreamFrame(secondaryOffset, gtf);
            if (reconciled.kind === "gap") {
              throw new Error(
                `Unexpected gap on worker secondary viewer: expected=${reconciled.expectedOffset}, actual=${reconciled.actualOffset}`,
              );
            }
            if (reconciled.kind === "apply") {
              const prevSecondaryOffset = secondaryOffset;
              secondaryOffset = reconciled.nextOffset;
              if (!unsubscribedPrimary && reconciled.isPrimaryViewer) {
                sawPrimaryBeforeUnsub = true;
              }
              if (reconciled.isReplayEnd && !secondaryBoundary) {
                secondaryBoundary = {
                  isReplayEnd: reconciled.isReplayEnd,
                  isSessionAlive: reconciled.isSessionAlive,
                  isSessionExited: reconciled.isSessionExited,
                  isPrimaryViewer: reconciled.isPrimaryViewer,
                };
                resolveSecondaryBoundary();
              }
              if (unsubscribedPrimary && reconciled.isPrimaryViewer) {
                secondaryPromoted = true;
                if (reconciled.isStartupProbe && reconciled.isInitial) {
                  secondaryPromotedWithStartupProbe = true;
                  startupProbePreservedOffset = reconciled.nextOffset === prevSecondaryOffset;
                }
                resolveSecondaryPromoted();
              }
            }
          } catch (err) {
            rejectSecondaryBoundary(err);
            rejectSecondaryPromoted(err);
          }
        },
        onClosed(error) {
          if (error) {
            const err = new Error(`Worker subSecondary closed with error: ${error}`);
            rejectSecondaryBoundary(err);
            rejectSecondaryPromoted(err);
          }
        },
      },
    );

    await withTimeout(secondaryBoundaryPromise, RUNTIME_SMOKE_TIMEOUT_MS, "worker IPC secondary viewer boundary");
    if (
      !secondaryBoundary ||
      !secondaryBoundary.isReplayEnd ||
      !secondaryBoundary.isSessionAlive ||
      secondaryBoundary.isSessionExited ||
      secondaryBoundary.isPrimaryViewer ||
      sawPrimaryBeforeUnsub
    ) {
      throw new Error(
        `Worker secondary viewer boundary mismatch (boundary=${JSON.stringify(secondaryBoundary)}, sawPrimaryBeforeUnsub=${sawPrimaryBeforeUnsub})`,
      );
    }

    unsubscribedPrimary = true;
    const preReconnectOffset = appliedOffset;
    sub1.unsubscribe();
    await withTimeout(secondaryPromotedPromise, RUNTIME_SMOKE_TIMEOUT_MS, "worker IPC secondary viewer primary promotion");
    if (!secondaryPromoted || !secondaryPromotedWithStartupProbe || !startupProbePreservedOffset) {
      throw new Error(
        `Worker secondary viewer unacked promotion mismatch (promoted=${secondaryPromoted}, startupProbe=${secondaryPromotedWithStartupProbe}, preservedOffset=${startupProbePreservedOffset}, offset=${secondaryOffset}/${secondaryStartOffset})`,
      );
    }
    subSecondary.unsubscribe();

    // 2a-pre (R7-M1 + R8-M2): Before calling ghostty.session.ack-initial, a retry with mode: "initial"
    //                         MUST still receive STREAM_FLAG_INITIAL, and confirm-handover MUST reject
    //                         when a viewerId is missing or initial attach is still unacked.
    let preAckOffset = preReconnectOffset;
    let preAckDroppedOverlapBytes = 0;
    let sawPreAckInitialFlag = false;
    let sawPreAckReplayFlag = false;
    let preAckBoundary = null;
    let preAckBoundaryStreamGen = 0;
    let preAckBoundaryOffset = 0;
    let resolvePreAckDone;
    let rejectPreAckDone;
    const preAckDone = new Promise((resolve, reject) => {
      resolvePreAckDone = resolve;
      rejectPreAckDone = reject;
    });

    const preAckOutViewerId = "worker-out-viewer-1";
    const preAckStatusViewerId = "worker-status-viewer-1";
    const subPreAckStatus = await openSubscription(
      "ghostty.session.status",
      { sessionId: created.sessionId, viewerId: preAckStatusViewerId },
      {
        onEvent() {},
        onClosed() {},
      },
    );
    const subPreAck = await openSubscription(
      "ghostty.session.output",
      { sessionId: created.sessionId, fromOffset: 0, mode: "initial", viewerId: preAckOutViewerId },
      {
        onEvent(event) {
          try {
            const gtf = decodeStreamFrame(event);
            if (!gtf) throw new Error("Worker pre-ack initial retry event failed GTF\\x01 decoding");
            if (gtf.isInitial) sawPreAckInitialFlag = true;
            if (gtf.isReplay) sawPreAckReplayFlag = true;
            const before = preAckOffset;
            const reconciled = reconcileStreamFrame(before, gtf);
            if (reconciled.kind === "gap") {
              throw new Error(`Unexpected gap on worker pre-ack retry: expected=${reconciled.expectedOffset}, actual=${reconciled.actualOffset}`);
            }
            if (reconciled.kind === "duplicate") {
              preAckDroppedOverlapBytes += gtf.payload.byteLength;
              return;
            }
            if (gtf.offset < before && gtf.payload.byteLength > 0) {
              preAckDroppedOverlapBytes += gtf.payload.byteLength - reconciled.bytes.byteLength;
            }
            preAckOffset = reconciled.nextOffset;
            if (reconciled.isReplayEnd) {
              preAckBoundaryStreamGen = gtf.streamGeneration;
              preAckBoundaryOffset = reconciled.nextOffset;
              preAckBoundary = {
                isInitial: reconciled.isInitial,
                isReplay: reconciled.isReplay,
                isReplayEnd: reconciled.isReplayEnd,
                isSessionAlive: reconciled.isSessionAlive,
                isSessionExited: reconciled.isSessionExited,
                isPrimaryViewer: reconciled.isPrimaryViewer,
              };
              resolvePreAckDone();
            }
          } catch (err) {
            rejectPreAckDone(err);
          }
        },
        onClosed(error) {
          if (error) rejectPreAckDone(new Error(`Worker subPreAck closed with error: ${error}`));
        },
      },
    );
    await withTimeout(preAckDone, RUNTIME_SMOKE_TIMEOUT_MS, "worker IPC pre-ack initial retry boundary");

    if (
      preAckDroppedOverlapBytes !== preReconnectOffset ||
      !sawPreAckInitialFlag ||
      sawPreAckReplayFlag ||
      !preAckBoundary?.isInitial ||
      preAckBoundary.isReplay ||
      !preAckBoundary.isSessionAlive ||
      preAckBoundary.isSessionExited ||
      !preAckBoundary.isPrimaryViewer ||
      preAckBoundaryStreamGen < 1
    ) {
      subPreAck.unsubscribe();
      subPreAckStatus.unsubscribe();
      throw new Error(
        `Worker pre-ack initial retry failed (dropped=${preAckDroppedOverlapBytes}/${preReconnectOffset}, isInitial=${sawPreAckInitialFlag}, isReplay=${sawPreAckReplayFlag}, gen=${preAckBoundaryStreamGen}, boundary=${JSON.stringify(preAckBoundary)})`,
      );
    }

    // R8-M2: confirm-handover MUST return confirmed=false when unacked or missing viewerIds.
    const confirmUnacked = await invokeRpc("ghostty.session.confirm-handover", {
      sessionId: created.sessionId,
      outputViewerId: preAckOutViewerId,
      statusViewerId: preAckStatusViewerId,
      requireInitialAck: true,
    });
    const confirmMissingOut = await invokeRpc("ghostty.session.confirm-handover", {
      sessionId: created.sessionId,
      outputViewerId: "missing-out-viewer",
      statusViewerId: preAckStatusViewerId,
      requireInitialAck: false,
    });
    const confirmMissingStatus = await invokeRpc("ghostty.session.confirm-handover", {
      sessionId: created.sessionId,
      outputViewerId: preAckOutViewerId,
      statusViewerId: "missing-status-viewer",
      requireInitialAck: false,
    });
    if (
      confirmUnacked?.ok !== true ||
      confirmUnacked?.confirmed !== false ||
      confirmMissingOut?.ok !== true ||
      confirmMissingOut?.confirmed !== false ||
      confirmMissingStatus?.ok !== true ||
      confirmMissingStatus?.confirmed !== false
    ) {
      subPreAck.unsubscribe();
      subPreAckStatus.unsubscribe();
      throw new Error(
        `Worker confirm-handover pre-ack/missing-viewer checks failed (unacked=${JSON.stringify(confirmUnacked)}, missingOut=${JSON.stringify(confirmMissingOut)}, missingStatus=${JSON.stringify(confirmMissingStatus)})`,
      );
    }

    // Reject bogus generation ack, then send valid client-confirmed ack-initial before confirming handover.
    const badAck = await invokeRpc("ghostty.session.ack-initial", {
      sessionId: created.sessionId,
      streamGeneration: preAckBoundaryStreamGen + 9999,
      appliedOffset: preAckBoundaryOffset,
    });
    if (badAck?.ok !== false) {
      subPreAck.unsubscribe();
      subPreAckStatus.unsubscribe();
      throw new Error(`Expected ghostty.session.ack-initial with bogus streamGeneration to return ok=false, got ${JSON.stringify(badAck)}`);
    }
    const validAck = await invokeRpc("ghostty.session.ack-initial", {
      sessionId: created.sessionId,
      streamGeneration: preAckBoundaryStreamGen,
      appliedOffset: preAckBoundaryOffset,
    });
    if (validAck?.ok !== true) {
      subPreAck.unsubscribe();
      subPreAckStatus.unsubscribe();
      throw new Error(`Expected valid ghostty.session.ack-initial to return ok=true, got ${JSON.stringify(validAck)}`);
    }

    // M3: After ack-initial, ghostty.session.get MUST report initialAttachCompleted=true.
    const sessionAfterAck = await invokeRpc("ghostty.session.get", { sessionId: created.sessionId });
    if (!sessionAfterAck?.exists || sessionAfterAck.initialAttachCompleted !== true) {
      subPreAck.unsubscribe();
      subPreAckStatus.unsubscribe();
      throw new Error(
        `Expected ghostty.session.get after ack-initial to report initialAttachCompleted=true, got ${JSON.stringify(sessionAfterAck)}`,
      );
    }

    const confirmReady = await invokeRpc("ghostty.session.confirm-handover", {
      sessionId: created.sessionId,
      outputViewerId: preAckOutViewerId,
      statusViewerId: preAckStatusViewerId,
      requireInitialAck: true,
    });
    subPreAck.unsubscribe();
    subPreAckStatus.unsubscribe();
    if (confirmReady?.ok !== true || confirmReady?.confirmed !== true || confirmReady?.reason !== null) {
      throw new Error(
        `Expected ghostty.session.confirm-handover after ack-initial with active output+status viewerIds to return { ok: true, confirmed: true, reason: null }, got ${JSON.stringify(confirmReady)}`,
      );
    }

    // 2a-post (R7-M1): AFTER ghostty.session.ack-initial, a subsequent mode: "initial" attach
    //                  MUST downgrade safely to STREAM_FLAG_REPLAY while deduplicating overlaps.
    const postAckBaseOffset = preAckOffset;
    let reconnectOffset = postAckBaseOffset;
    let droppedOverlapBytes = 0;
    let sawReconnectReplayFlag = false;
    let sawReconnectInitialFlag = false;
    let sawReconnectCatchupFlag = false;
    let reconnectBoundary = null;
    let resolveReconnectDone;
    let rejectReconnectDone;
    const reconnectDone = new Promise((resolve, reject) => {
      resolveReconnectDone = resolve;
      rejectReconnectDone = reject;
    });

    const sub2 = await openSubscription(
      "ghostty.session.output",
      { sessionId: created.sessionId, fromOffset: 0, mode: "initial" },
      {
        onEvent(event) {
          try {
            const gtf = decodeStreamFrame(event);
            if (!gtf) throw new Error("Worker reconnect event failed GTF\\x01 decoding");
            if (gtf.isReplay) sawReconnectReplayFlag = true;
            if (gtf.isInitial) sawReconnectInitialFlag = true;
            if (gtf.isCatchup) sawReconnectCatchupFlag = true;
            const before = reconnectOffset;
            const reconciled = reconcileStreamFrame(before, gtf);
            if (reconciled.kind === "gap") {
              throw new Error(`Unexpected gap on worker reconnect: expected=${reconciled.expectedOffset}, actual=${reconciled.actualOffset}`);
            }
            if (reconciled.kind === "duplicate") {
              droppedOverlapBytes += gtf.payload.byteLength;
              return;
            }
            if (gtf.offset < before && gtf.payload.byteLength > 0) {
              droppedOverlapBytes += gtf.payload.byteLength - reconciled.bytes.byteLength;
            }
            reconnectOffset = reconciled.nextOffset;
            if (reconciled.isReplayEnd) {
              reconnectBoundary = {
                isInitial: reconciled.isInitial,
                isReplay: reconciled.isReplay,
                isReplayEnd: reconciled.isReplayEnd,
                isSessionAlive: reconciled.isSessionAlive,
                isSessionExited: reconciled.isSessionExited,
                isPrimaryViewer: reconciled.isPrimaryViewer,
              };
              resolveReconnectDone();
            }
          } catch (err) {
            rejectReconnectDone(err);
          }
        },
        onClosed(error) {
          if (error) rejectReconnectDone(new Error(`Worker sub2 closed with error: ${error}`));
        },
      },
    );
    await withTimeout(reconnectDone, RUNTIME_SMOKE_TIMEOUT_MS, "worker IPC post-ack reconnect replay boundary");
    sub2.unsubscribe();

    if (
      droppedOverlapBytes !== postAckBaseOffset ||
      !sawReconnectReplayFlag ||
      sawReconnectInitialFlag ||
      sawReconnectCatchupFlag ||
      !reconnectBoundary?.isReplay ||
      reconnectBoundary.isInitial ||
      !reconnectBoundary.isSessionAlive ||
      reconnectBoundary.isSessionExited ||
      !reconnectBoundary.isPrimaryViewer
    ) {
      throw new Error(
        `Worker post-ack initial downgrade & reconnect dedup failed (droppedOverlapBytes=${droppedOverlapBytes}/${postAckBaseOffset}, isReplay=${sawReconnectReplayFlag}, isInitial=${sawReconnectInitialFlag}, isCatchup=${sawReconnectCatchupFlag}, boundary=${JSON.stringify(reconnectBoundary)})`,
      );
    }

    // 2b. Split multi-byte UTF-8 catch-up (fromOffset > 0, mode: "continue") verifying STREAM_FLAG_CATCHUP (8)
    //     and unbroken streaming TextDecoder assembly across a split 3-byte CJK character.
    const allDelivered = Buffer.concat(rawDeliveredChunks);
    const utf8MarkerBuf = Buffer.from("中文🚀-utf8-ok", "utf8");
    const markerByteOffset = allDelivered.indexOf(utf8MarkerBuf);
    if (markerByteOffset < 0) {
      throw new Error("Could not locate UTF-8 marker bytes in worker delivered stream");
    }
    const splitOffset = markerByteOffset + 5; // Cuts directly inside 3-byte '文' (E6 96 | 87) before 4-byte '🚀'
    const catchupDecoder = new TextDecoder("utf-8", { fatal: false });
    let reassembledUtf8 = catchupDecoder.decode(allDelivered.subarray(markerByteOffset, splitOffset), {
      stream: true,
    });
    let catchupCursor = splitOffset;
    let sawCatchupFlag = false;
    let sawCatchupReplayFlag = false;
    let catchupBoundary = null;
    let resolveCatchupDone;
    let rejectCatchupDone;
    const catchupDone = new Promise((resolve, reject) => {
      resolveCatchupDone = resolve;
      rejectCatchupDone = reject;
    });

    const sub3 = await openSubscription(
      "ghostty.session.output",
      { sessionId: created.sessionId, fromOffset: splitOffset, mode: "continue" },
      {
        onEvent(event) {
          try {
            const gtf = decodeStreamFrame(event);
            if (!gtf) throw new Error("Worker catch-up event failed GTF\\x01 decoding");
            if (gtf.isCatchup) sawCatchupFlag = true;
            if (gtf.isReplay) sawCatchupReplayFlag = true;
            const reconciled = reconcileStreamFrame(catchupCursor, gtf);
            if (reconciled.kind === "gap") {
              throw new Error(`Unexpected gap on worker catch-up: expected=${reconciled.expectedOffset}, actual=${reconciled.actualOffset}`);
            }
            if (reconciled.kind === "apply") {
              catchupCursor = reconciled.nextOffset;
              if (reconciled.bytes.byteLength > 0) {
                reassembledUtf8 += catchupDecoder.decode(reconciled.bytes, { stream: true });
              }
              if (reconciled.isReplayEnd) {
                catchupBoundary = {
                  isReplayEnd: reconciled.isReplayEnd,
                  isSessionAlive: reconciled.isSessionAlive,
                  isSessionExited: reconciled.isSessionExited,
                  isPrimaryViewer: reconciled.isPrimaryViewer,
                };
                resolveCatchupDone();
              }
            }
          } catch (err) {
            rejectCatchupDone(err);
          }
        },
        onClosed(error) {
          if (error) rejectCatchupDone(new Error(`Worker sub3 closed with error: ${error}`));
        },
      },
    );
    await withTimeout(catchupDone, RUNTIME_SMOKE_TIMEOUT_MS, "worker IPC STREAM_FLAG_CATCHUP boundary");
    sub3.unsubscribe();
    reassembledUtf8 += catchupDecoder.decode();

    if (
      !sawCatchupFlag ||
      sawCatchupReplayFlag ||
      !catchupBoundary?.isSessionAlive ||
      catchupBoundary.isSessionExited ||
      !catchupBoundary.isPrimaryViewer ||
      !reassembledUtf8.includes("中文🚀-utf8-ok") ||
      reassembledUtf8.includes("\uFFFD")
    ) {
      throw new Error(
        `Worker UTF-8 catch-up failed (isCatchup=${sawCatchupFlag}, isReplay=${sawCatchupReplayFlag}, boundary=${JSON.stringify(catchupBoundary)}, text=${JSON.stringify(reassembledUtf8.slice(0, 120))})`,
      );
    }

    // 2c. Ordered STREAM_FLAG_SESSION_EXITED on live PTY exit + post-exit boundary over real worker IPC.
    let exitCursor = catchupCursor;
    let exitBoundary = null;
    let exitText = "";
    let sawFinalMarker = false;
    let sawFinalMarkerBeforeExitFlag = false;
    let sawExitedFlag = false;
    const exitDecoder = new TextDecoder("utf-8", { fatal: false });
    let resolveExitBoundary;
    let rejectExitBoundary;
    const exitBoundaryPromise = new Promise((resolve, reject) => {
      resolveExitBoundary = resolve;
      rejectExitBoundary = reject;
    });
    let resolveExitFlag;
    let rejectExitFlag;
    const exitFlagPromise = new Promise((resolve, reject) => {
      resolveExitFlag = resolve;
      rejectExitFlag = reject;
    });

    const subExit = await openSubscription(
      "ghostty.session.output",
      { sessionId: created.sessionId, fromOffset: catchupCursor, mode: "continue" },
      {
        onEvent(event) {
          try {
            const gtf = decodeStreamFrame(event);
            if (!gtf) throw new Error("Worker exit-watch event failed GTF\\x01 decoding");
            const reconciled = reconcileStreamFrame(exitCursor, gtf);
            if (reconciled.kind === "gap") {
              throw new Error(
                `Unexpected gap on worker exit-watch: expected=${reconciled.expectedOffset}, actual=${reconciled.actualOffset}`,
              );
            }
            if (reconciled.kind === "apply") {
              exitCursor = reconciled.nextOffset;
              if (reconciled.isReplayEnd && !exitBoundary) {
                exitBoundary = {
                  isReplayEnd: reconciled.isReplayEnd,
                  isSessionAlive: reconciled.isSessionAlive,
                  isSessionExited: reconciled.isSessionExited,
                  isPrimaryViewer: reconciled.isPrimaryViewer,
                };
                resolveExitBoundary();
              }
              if (reconciled.bytes.byteLength > 0) {
                exitText += exitDecoder.decode(reconciled.bytes, { stream: true });
                if (exitText.includes("worker-final-exit-ok")) {
                  sawFinalMarker = true;
                }
              }
              if (reconciled.isSessionExited) {
                sawExitedFlag = true;
                sawFinalMarkerBeforeExitFlag = sawFinalMarker;
                resolveExitFlag();
              }
            }
          } catch (err) {
            rejectExitBoundary(err);
            rejectExitFlag(err);
          }
        },
        onClosed(error) {
          if (error) {
            const err = new Error(`Worker subExit closed with error: ${error}`);
            rejectExitBoundary(err);
            rejectExitFlag(err);
          }
        },
      },
    );
    await withTimeout(exitBoundaryPromise, RUNTIME_SMOKE_TIMEOUT_MS, "worker IPC exit-watch live boundary");
    if (
      !exitBoundary?.isReplayEnd ||
      !exitBoundary.isSessionAlive ||
      exitBoundary.isSessionExited ||
      !exitBoundary.isPrimaryViewer
    ) {
      throw new Error(`Worker exit-watch boundary mismatch: ${JSON.stringify(exitBoundary)}`);
    }

    const writeExit = await invokeRpc("ghostty.session.write", {
      sessionId: created.sessionId,
      data: "printf '%s-%s\\n' worker-final exit-ok; exit 0\n",
    });
    if (!writeExit?.ok) {
      throw new Error(`Worker writeExit failed: ${JSON.stringify(writeExit)}`);
    }
    await withTimeout(exitFlagPromise, RUNTIME_SMOKE_TIMEOUT_MS, "worker IPC ordered STREAM_FLAG_SESSION_EXITED");
    subExit.unsubscribe();

    if (!sawExitedFlag || !sawFinalMarkerBeforeExitFlag) {
      throw new Error(
        `Worker ordered exit frame check failed (sawExitedFlag=${sawExitedFlag}, sawFinalMarkerBeforeExitFlag=${sawFinalMarkerBeforeExitFlag}, exitText=${JSON.stringify(exitText.slice(-160))})`,
      );
    }

    // Verify subscribing after exit delivers REPLAY_END | SESSION_EXITED (not SESSION_ALIVE).
    let postExitCursor = 0;
    let postExitBoundary = null;
    let resolvePostExitBoundary;
    let rejectPostExitBoundary;
    const postExitBoundaryPromise = new Promise((resolve, reject) => {
      resolvePostExitBoundary = resolve;
      rejectPostExitBoundary = reject;
    });
    const subPostExit = await openSubscription(
      "ghostty.session.output",
      { sessionId: created.sessionId, fromOffset: 0, mode: "reconstruct" },
      {
        onEvent(event) {
          try {
            const gtf = decodeStreamFrame(event);
            if (!gtf) throw new Error("Worker post-exit event failed GTF\\x01 decoding");
            const reconciled = reconcileStreamFrame(postExitCursor, gtf);
            if (reconciled.kind === "gap") {
              throw new Error(
                `Unexpected gap on worker post-exit sub: expected=${reconciled.expectedOffset}, actual=${reconciled.actualOffset}`,
              );
            }
            if (reconciled.kind === "apply") {
              postExitCursor = reconciled.nextOffset;
              if (reconciled.isReplayEnd) {
                postExitBoundary = {
                  isReplayEnd: reconciled.isReplayEnd,
                  isSessionAlive: reconciled.isSessionAlive,
                  isSessionExited: reconciled.isSessionExited,
                  isPrimaryViewer: reconciled.isPrimaryViewer,
                };
                resolvePostExitBoundary();
              }
            }
          } catch (err) {
            rejectPostExitBoundary(err);
          }
        },
        onClosed(error) {
          if (error) rejectPostExitBoundary(new Error(`Worker subPostExit closed with error: ${error}`));
        },
      },
    );
    await withTimeout(postExitBoundaryPromise, RUNTIME_SMOKE_TIMEOUT_MS, "worker IPC post-exit boundary");
    subPostExit.unsubscribe();
    if (
      !postExitBoundary?.isReplayEnd ||
      postExitBoundary.isSessionAlive ||
      !postExitBoundary.isSessionExited ||
      !postExitBoundary.isPrimaryViewer
    ) {
      throw new Error(`Worker post-exit boundary mismatch: ${JSON.stringify(postExitBoundary)}`);
    }

    // 3. Explicit shared-PTY close delivers ordered STREAM_FLAG_SESSION_EXITED to BOTH viewers (R5-M3)
    //    AND emits { type: "exit" } followed automatically by subscription.closed on ghostty.session.status
    //    WITHOUT sending unsubscribe (R6-M3).
    const sharedCreated = await invokeRpc("ghostty.session.create", {
      workspaceId: "ws-ipc-smoke",
      cols: 80,
      rows: 24,
    });
    if (!sharedCreated?.ready) {
      throw new Error(`Unexpected worker sharedCreated output: ${JSON.stringify(sharedCreated)}`);
    }

    let sawStatusConnected = false;
    let sawStatusExit = false;
    let sawStatusClosedWithoutUnsub = false;
    let statusExitBeforeClosed = false;
    let resolveStatusConnected;
    let rejectStatusSub;
    const statusConnectedPromise = new Promise((resolve, reject) => {
      resolveStatusConnected = resolve;
      rejectStatusSub = reject;
    });
    let resolveStatusAutoClosed;
    const statusAutoClosedPromise = new Promise((resolve, reject) => {
      resolveStatusAutoClosed = resolve;
      const prevReject = rejectStatusSub;
      rejectStatusSub = (err) => {
        prevReject(err);
        reject(err);
      };
    });

    await openSubscription(
      "ghostty.session.status",
      { sessionId: sharedCreated.sessionId },
      {
        onEvent(event) {
          try {
            if (!event || typeof event !== "object") {
              throw new Error(`Unexpected status event: ${JSON.stringify(event)}`);
            }
            if (event.type === "connected") {
              sawStatusConnected = true;
              resolveStatusConnected();
            } else if (event.type === "exit") {
              sawStatusExit = true;
            } else if (event.type === "error") {
              throw new Error(`Unexpected status error event: ${event.message}`);
            }
          } catch (err) {
            rejectStatusSub(err);
          }
        },
        onClosed(error) {
          if (error) {
            rejectStatusSub(new Error(`Worker sharedStatusSub closed with error: ${error}`));
            return;
          }
          sawStatusClosedWithoutUnsub = true;
          statusExitBeforeClosed = sawStatusExit;
          resolveStatusAutoClosed();
        },
      },
    );

    let sharedACursor = 0;
    let sharedABoundary = null;
    let sharedASawExited = false;
    let resolveSharedABoundary;
    let rejectSharedA;
    const sharedABoundaryPromise = new Promise((resolve, reject) => {
      resolveSharedABoundary = resolve;
      rejectSharedA = reject;
    });
    let resolveSharedAExited;
    const sharedAExitedPromise = new Promise((resolve, reject) => {
      resolveSharedAExited = resolve;
      const prevReject = rejectSharedA;
      rejectSharedA = (err) => {
        prevReject(err);
        reject(err);
      };
    });

    const sharedSubA = await openSubscription(
      "ghostty.session.output",
      { sessionId: sharedCreated.sessionId, fromOffset: 0, mode: "initial" },
      {
        onEvent(event) {
          try {
            const gtf = decodeStreamFrame(event);
            if (!gtf) throw new Error("Worker sharedSubA event failed GTF\\x01 decoding");
            const reconciled = reconcileStreamFrame(sharedACursor, gtf);
            if (reconciled.kind === "gap") {
              throw new Error(`Unexpected gap on sharedSubA: expected=${reconciled.expectedOffset}, actual=${reconciled.actualOffset}`);
            }
            if (reconciled.kind === "apply") {
              sharedACursor = reconciled.nextOffset;
              if (reconciled.isReplayEnd && !sharedABoundary) {
                sharedABoundary = {
                  isInitial: reconciled.isInitial,
                  isReplayEnd: reconciled.isReplayEnd,
                  isSessionAlive: reconciled.isSessionAlive,
                  isSessionExited: reconciled.isSessionExited,
                  isPrimaryViewer: reconciled.isPrimaryViewer,
                };
                resolveSharedABoundary();
              }
              if (reconciled.isSessionExited) {
                sharedASawExited = true;
                resolveSharedAExited();
              }
            }
          } catch (err) {
            rejectSharedA(err);
          }
        },
        onClosed(error) {
          if (error) rejectSharedA(new Error(`Worker sharedSubA closed with error: ${error}`));
        },
      },
    );

    let sharedBCursor = 0;
    let sharedBBoundary = null;
    let sharedBSawExited = false;
    let resolveSharedBBoundary;
    let rejectSharedB;
    const sharedBBoundaryPromise = new Promise((resolve, reject) => {
      resolveSharedBBoundary = resolve;
      rejectSharedB = reject;
    });
    let resolveSharedBExited;
    const sharedBExitedPromise = new Promise((resolve, reject) => {
      resolveSharedBExited = resolve;
      const prevReject = rejectSharedB;
      rejectSharedB = (err) => {
        prevReject(err);
        reject(err);
      };
    });

    const sharedSubB = await openSubscription(
      "ghostty.session.output",
      { sessionId: sharedCreated.sessionId, fromOffset: 0, mode: "reconstruct" },
      {
        onEvent(event) {
          try {
            const gtf = decodeStreamFrame(event);
            if (!gtf) throw new Error("Worker sharedSubB event failed GTF\\x01 decoding");
            const reconciled = reconcileStreamFrame(sharedBCursor, gtf);
            if (reconciled.kind === "gap") {
              throw new Error(`Unexpected gap on sharedSubB: expected=${reconciled.expectedOffset}, actual=${reconciled.actualOffset}`);
            }
            if (reconciled.kind === "apply") {
              sharedBCursor = reconciled.nextOffset;
              if (reconciled.isReplayEnd && !sharedBBoundary) {
                sharedBBoundary = {
                  isInitial: reconciled.isInitial,
                  isReplay: reconciled.isReplay,
                  isReplayEnd: reconciled.isReplayEnd,
                  isSessionAlive: reconciled.isSessionAlive,
                  isSessionExited: reconciled.isSessionExited,
                  isPrimaryViewer: reconciled.isPrimaryViewer,
                };
                resolveSharedBBoundary();
              }
              if (reconciled.isSessionExited) {
                sharedBSawExited = true;
                resolveSharedBExited();
              }
            }
          } catch (err) {
            rejectSharedB(err);
          }
        },
        onClosed(error) {
          if (error) rejectSharedB(new Error(`Worker sharedSubB closed with error: ${error}`));
        },
      },
    );

    await withTimeout(
      Promise.all([statusConnectedPromise, sharedABoundaryPromise, sharedBBoundaryPromise]),
      RUNTIME_SMOKE_TIMEOUT_MS,
      "worker IPC shared-PTY dual viewer + status boundaries",
    );
    if (
      !sawStatusConnected ||
      !sharedABoundary?.isInitial ||
      !sharedABoundary.isSessionAlive ||
      !sharedABoundary.isPrimaryViewer ||
      !sharedBBoundary?.isReplay ||
      sharedBBoundary.isInitial ||
      !sharedBBoundary.isSessionAlive ||
      sharedBBoundary.isPrimaryViewer
    ) {
      throw new Error(
        `Worker shared-PTY dual viewer boundary mismatch (statusConnected=${sawStatusConnected}, A=${JSON.stringify(sharedABoundary)}, B=${JSON.stringify(sharedBBoundary)})`,
      );
    }

    const sharedClose1 = await invokeRpc("ghostty.session.close", { sessionId: sharedCreated.sessionId });
    await withTimeout(
      Promise.all([sharedAExitedPromise, sharedBExitedPromise, statusAutoClosedPromise]),
      RUNTIME_SMOKE_TIMEOUT_MS,
      "worker IPC explicit close STREAM_FLAG_SESSION_EXITED on both viewers + automatic status subscription.closed",
    );
    sharedSubA.unsubscribe();
    sharedSubB.unsubscribe();

    const sharedClose2 = await invokeRpc("ghostty.session.close", { sessionId: sharedCreated.sessionId });
    if (
      !sharedClose1?.ok ||
      !sharedClose2?.ok ||
      !sharedASawExited ||
      !sharedBSawExited ||
      !sawStatusExit ||
      !sawStatusClosedWithoutUnsub ||
      !statusExitBeforeClosed
    ) {
      throw new Error(
        `Worker shared-PTY explicit close check failed (close1=${JSON.stringify(sharedClose1)}, close2=${JSON.stringify(sharedClose2)}, A=${sharedASawExited}, B=${sharedBSawExited}, statusExit=${sawStatusExit}, statusAutoClosed=${sawStatusClosedWithoutUnsub}, exitBeforeClosed=${statusExitBeforeClosed})`,
      );
    }

    // 4. Idempotent close on first session (R3-L1) + clean worker shutdown with exit code 0.
    const close1 = await invokeRpc("ghostty.session.close", { sessionId: created.sessionId });
    const close2 = await invokeRpc("ghostty.session.close", { sessionId: created.sessionId });
    if (!close1?.ok || !close2?.ok) {
      throw new Error(`Expected idempotent closeSessionRpc { ok: true }, got close1=${JSON.stringify(close1)}, close2=${JSON.stringify(close2)}`);
    }

    child.send({ type: "shutdown" });
    const exitInfo = await withTimeout(closePromise, 10_000, "plugin-process graceful shutdown");
    if (exitInfo.code !== 0) {
      throw new Error(
        `plugin-process.js exited with non-zero status (code=${exitInfo.code}, signal=${exitInfo.signal}, stderr=${stderrBuf.trim()})`,
      );
    }

    pass(
      `Real Paseo plugin-process.js worker IPC smoke passed (${created.backend}, profiles.list ${profilesRes.profiles.length} ok, R2-M7 read-only launcher.patch-settings honest ok=false ok, R2-M4 launch.claim/ack claimId ok, R2-H3 sessions.cleanup-detached watcher+reserved protection ok, sessions.watch ok, getSession.initialAttachCompleted false->true ok, ${nerdFontSummary}, ${emojiSymbolsSummary}, ${ipcFrames} frames, replyId dedup ok, resize ok/error ok, unacked startup-probe promotion ok, pre-ack initial retry + confirm-handover + ack-initial + post-ack downgrade ok, ${droppedOverlapBytes}/${postAckBaseOffset} reconnect bytes deduplicated, split UTF-8 "中文🚀-utf8-ok" STREAM_FLAG_CATCHUP ok, natural & shared-PTY explicit close STREAM_FLAG_SESSION_EXITED + status exit/auto-closed ok, idempotent close ok, exit code 0)`,
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        if (child.connected) child.send({ type: "shutdown" });
      } catch {
        // ignore
      }
      const settled = await Promise.race([
        closePromise.then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
      ]);
      if (!settled && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await closePromise;
      }
    }
    fs.rmSync(settingsDir, { recursive: true, force: true });
  }
}

async function runLiveBinaryPtySmoke(serverEntryFn, protocolBinary) {
  if (process.platform === "win32") {
    pass("Runtime PTY smoke skipped on win32");
    return;
  }

  const {
    PluginFrameOpcode,
    encodePluginEventFrame,
    encodePluginOutputFrame,
    decodePluginFrame,
    assertPluginWireValue,
  } = protocolBinary;

  // Create a deterministic, canonical custom font fixture in os.tmpdir() so readFontFileRpc
  // binary-frame transport is always exercised regardless of host system fonts.
  const rawTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-smoke-font-"));
  const tmpFontDir = fs.realpathSync(rawTmpDir);
  const tmpFontPath = path.join(tmpFontDir, "SmokeMono.otf");
  const fakeOtf = Buffer.alloc(64);
  fakeOtf.write("OTTO", 0, "ascii");
  fakeOtf.writeUInt16BE(1, 4);
  fs.writeFileSync(tmpFontPath, fakeOtf);

  const handlers = new Map();
  const hooks = new Map();
  let registeredSettingsId = null;

  const mockSettings = {
    renderer: "auto",
    themeMode: "paseo",
    builtinTheme: "TokyoNight",
    customThemeText: "",
    fontFamily: "SmokeMono",
    fontSize: 14,
    customFontPath: tmpFontPath,
    ligatures: true,
    fontHinting: false,
    scrollbackMb: 10,
    defaultShell: "/bin/sh",
    tmuxAutoAttach: false,
    tmuxSessionPrefix: "paseo",
    macOptionIsMeta: true,
    showResizeOverlay: true,
    useGhosttyForPaseoTerminal: false,
    showHeaderLauncher: true,
    minimalMode: true,
  };

  const mockPaseo = {
    config: {
      async get() {
        return {
          config: {
            terminalProfiles: [
              { id: "claude-limited", name: "Claude Limited", command: "/bin/sh", args: [] },
            ],
          },
        };
      },
    },
    workspaces: {
      ref(workspaceId) {
        return {
          async refresh() {
            return {
              id: workspaceId,
              workspaceDirectory: TARGET_DIR,
              projectRootPath: TARGET_DIR,
            };
          },
        };
      },
    },
  };

  const mockServer = {
    registerSettings(def) {
      registeredSettingsId = def?.id ?? null;
      return {
        async read() {
          return { status: "ready", revision: "ci-smoke-rev-1", values: mockSettings };
        },
        subscribe() {
          return () => {};
        },
      };
    },
    handle(contract, handler) {
      handlers.set(contract.name, { contract, handler });
    },
    addHook(hookName, handler) {
      hooks.set(hookName, handler);
      return () => {
        if (hooks.get(hookName) === handler) hooks.delete(hookName);
      };
    },
  };

  const cleanup = await serverEntryFn(mockServer);
  if (typeof cleanup !== "function") {
    throw new Error(`contribute(server) returned ${typeof cleanup}, expected cleanup function`);
  }

  const openSessionIds = new Set();
  const activeAbortControllers = [];

  function trackAbort() {
    const controller = new AbortController();
    activeAbortControllers.push(controller);
    return controller;
  }

  try {
    if (registeredSettingsId !== "ghostty_terminal_settings") {
      throw new Error(`Expected registered settings id "ghostty_terminal_settings", got "${registeredSettingsId}"`);
    }

    const createEntry = handlers.get("ghostty.session.create");
    const outputEntry = handlers.get("ghostty.session.output");
    const statusEntry = handlers.get("ghostty.session.status");
    const writeEntry = handlers.get("ghostty.session.write");
    const closeEntry = handlers.get("ghostty.session.close");
    const listFontsEntry = handlers.get("ghostty.fonts.list");
    const readFontEntry = handlers.get("ghostty.fonts.read");

    if (
      !createEntry ||
      !outputEntry ||
      !statusEntry ||
      !writeEntry ||
      !closeEntry ||
      !listFontsEntry ||
      !readFontEntry
    ) {
      throw new Error("Compiled serverBundle is missing required RPC/subscription handlers");
    }

    // 1. Verify readFontFileRpc top-level Uint8Array round-trip through Paseo binary Output frame.
    const fontsListed = listFontsEntry.contract.output.parse(
      await listFontsEntry.handler(
        listFontsEntry.contract.input.parse({ preferredFamily: "SmokeMono" }),
        { paseo: mockPaseo },
      ),
    );
    const smokeFont = fontsListed.fonts.find((f) => f.name.toLowerCase().includes("smokemono"));
    if (!smokeFont) {
      throw new Error("Expected custom SmokeMono font descriptor in ghostty.fonts.list output");
    }
    const fontBytes = readFontEntry.contract.output.parse(
      await readFontEntry.handler(
        readFontEntry.contract.input.parse({ id: smokeFont.id, revision: smokeFont.revision }),
        { paseo: mockPaseo },
      ),
    );
    assertPluginWireValue(fontBytes, "ghostty.fonts.read output");
    const fontWire = encodePluginOutputFrame("req-font-smoke", fontBytes);
    const fontDecoded = decodePluginFrame(fontWire);
    if (
      !fontDecoded ||
      fontDecoded.opcode !== PluginFrameOpcode.Output ||
      fontDecoded.requestId !== "req-font-smoke" ||
      !bytesEqual(fontDecoded.payload, fontBytes)
    ) {
      throw new Error("Paseo binary Output frame round-trip failed for ghostty.fonts.read");
    }
    pass(
      `Paseo binary Output frame verified for ghostty.fonts.read (${fontBytes.byteLength} bytes, revision=${smokeFont.revision})`,
    );

    // 2. Live /bin/sh PTY round-trip + Paseo Event binary frame + GTF\x01 stream framing.
    const created = createEntry.contract.output.parse(
      await createEntry.handler(
        createEntry.contract.input.parse({ workspaceId: "ws-ci-smoke", cols: 80, rows: 24 }),
        { paseo: mockPaseo },
      ),
    );
    if (!created.ready) {
      throw new Error("createSessionRpc returned ready=false");
    }
    openSessionIds.add(created.sessionId);

    const sub1Abort = trackAbort();
    const decoder1 = new TextDecoder("utf-8", { fatal: false });
    let appliedOffset = 0;
    let receivedText = "";
    let framedEventCount = 0;
    let sub1Boundary = null;
    let resolveMarker;
    let rejectMarker;
    const markerSeen = new Promise((resolve, reject) => {
      resolveMarker = resolve;
      rejectMarker = reject;
    });

    const timeout1 = setTimeout(() => {
      rejectMarker(
        new Error(
          `Timed out waiting for PTY marker "paseo-ci-ok" (frames=${framedEventCount}, appliedOffset=${appliedOffset}, captured=${JSON.stringify(receivedText.slice(-240))})`,
        ),
      );
    }, RUNTIME_SMOKE_TIMEOUT_MS);

    try {
      const sub1Result = outputEntry.handler(
        outputEntry.contract.input.parse({
          sessionId: created.sessionId,
          fromOffset: 0,
          mode: "reconstruct",
        }),
        {
          paseo: mockPaseo,
          signal: sub1Abort.signal,
          async push(rawFrame) {
            if (!(rawFrame instanceof Uint8Array)) {
              throw new Error(`Expected top-level Uint8Array event, got ${Object.prototype.toString.call(rawFrame)}`);
            }
            outputEntry.contract.event.parse(rawFrame);
            assertPluginWireValue(rawFrame, "ghostty.session.output event");

            // Round-trip through Paseo's real wire binary Event frame.
            const wire = encodePluginEventFrame("sub-smoke-1", rawFrame);
            const wireDecoded = decodePluginFrame(wire);
            if (
              !wireDecoded ||
              wireDecoded.opcode !== PluginFrameOpcode.Event ||
              wireDecoded.subscriptionId !== "sub-smoke-1" ||
              !bytesEqual(wireDecoded.payload, rawFrame)
            ) {
              throw new Error("Paseo binary Event frame round-trip failed for ghostty.session.output");
            }

            const gtf = decodeStreamFrame(wireDecoded.payload);
            if (!gtf) {
              throw new Error("Expected valid 24-byte GTF\\x01 binary stream frame header");
            }
            const reconciled = reconcileStreamFrame(appliedOffset, gtf);
            if (reconciled.kind === "gap") {
              throw new Error(
                `Unexpected stream gap on initial PTY round-trip: expected=${reconciled.expectedOffset}, actual=${reconciled.actualOffset}`,
              );
            }
            framedEventCount += 1;
            if (reconciled.kind === "apply") {
              appliedOffset = reconciled.nextOffset;
              if (reconciled.isReplayEnd && !sub1Boundary) {
                sub1Boundary = {
                  isReplayEnd: reconciled.isReplayEnd,
                  isSessionAlive: reconciled.isSessionAlive,
                  isSessionExited: reconciled.isSessionExited,
                  isPrimaryViewer: reconciled.isPrimaryViewer,
                };
              }
              if (reconciled.bytes.byteLength > 0) {
                receivedText += decoder1.decode(reconciled.bytes, { stream: true });
                if (receivedText.includes("paseo-ci-ok")) {
                  resolveMarker();
                }
              }
            }
          },
        },
      );
      if (sub1Result && typeof sub1Result.then === "function") {
        sub1Result.catch((err) => {
          if (!sub1Abort.signal.aborted) rejectMarker(err);
        });
      }

      // Split marker across printf arguments so TTY echo cannot satisfy the check.
      const writeResult = writeEntry.contract.output.parse(
        await writeEntry.handler(
          writeEntry.contract.input.parse({
            sessionId: created.sessionId,
            data: "printf '%s-%s\\n' paseo ci-ok\n",
          }),
          { paseo: mockPaseo },
        ),
      );
      if (!writeResult.ok) {
        throw new Error(`writeInputRpc returned ok=false (error=${writeResult.error})`);
      }

      await markerSeen;
    } finally {
      clearTimeout(timeout1);
    }

    if (
      !sub1Boundary?.isReplayEnd ||
      !sub1Boundary.isSessionAlive ||
      sub1Boundary.isSessionExited ||
      !sub1Boundary.isPrimaryViewer ||
      appliedOffset <= 0
    ) {
      throw new Error(
        `Expected REPLAY_END|SESSION_ALIVE|PRIMARY_VIEWER boundary and >0 applied bytes (boundary=${JSON.stringify(sub1Boundary)}, appliedOffset=${appliedOffset})`,
      );
    }
    sub1Abort.abort();

    pass(
      `Paseo binary Event + GTF\\x01 PTY round-trip passed (${created.backend}, ${framedEventCount} framed chunk(s), ${appliedOffset} payload bytes, marker "paseo-ci-ok")`,
    );

    // 3. Multi-viewer overflow isolation & overflow-triggered primary promotion:
    //    attach slow viewer FIRST (primary) and fast viewer SECOND (secondary),
    //    burst >3 MiB so slow viewer rejects with ERR_BACKPRESSURE_OVERFLOW while
    //    fast viewer is promoted to primary, continues cleanly, and sessionStatusSub receives ZERO errors.
    const statusAbort = trackAbort();
    const fastAbort = trackAbort();
    const slowAbort = trackAbort();
    const statusErrors = [];

    const statusResult = statusEntry.handler(
      statusEntry.contract.input.parse({ sessionId: created.sessionId }),
      {
        paseo: mockPaseo,
        signal: statusAbort.signal,
        async push(evt) {
          const parsed = statusEntry.contract.event.parse(evt);
          if (parsed.type === "error") {
            statusErrors.push(parsed.message);
          }
        },
      },
    );
    if (statusResult && typeof statusResult.then === "function") {
      statusResult.catch(() => {});
    }

    let fastOffset = appliedOffset;
    let fastBytesReceived = 0;
    let fastTail = "";
    let fastBoundary = null;
    let fastPromotedToPrimary = false;
    const fastDecoder = new TextDecoder("utf-8", { fatal: false });
    let resolveFastDone;
    let rejectFastDone;
    const fastDone = new Promise((resolve, reject) => {
      resolveFastDone = resolve;
      rejectFastDone = reject;
    });

    // Attach slow viewer FIRST (primary) — blocks indefinitely on its first push until slowAbort fires.
    let resolveSlowRejected;
    const slowRejected = new Promise((resolve) => {
      resolveSlowRejected = resolve;
    });
    const slowResult = outputEntry.handler(
      outputEntry.contract.input.parse({
        sessionId: created.sessionId,
        fromOffset: fastOffset,
        mode: "continue",
      }),
      {
        paseo: mockPaseo,
        signal: slowAbort.signal,
        push() {
          return new Promise((resolve) => {
            if (slowAbort.signal.aborted) {
              resolve();
              return;
            }
            slowAbort.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      },
    );
    if (!slowResult || typeof slowResult.then !== "function") {
      throw new Error("Expected sessionOutputSub handler to return a lifecycle Promise for overflow reporting");
    }
    slowResult.then(
      () => resolveSlowRejected({ rejected: false, message: "resolved unexpectedly" }),
      (err) => resolveSlowRejected({ rejected: true, message: err instanceof Error ? err.message : String(err) }),
    );

    // Attach fast viewer SECOND (starts secondary; gets promoted to primary when slow viewer overflows).
    const fastResult = outputEntry.handler(
      outputEntry.contract.input.parse({
        sessionId: created.sessionId,
        fromOffset: fastOffset,
        mode: "continue",
      }),
      {
        paseo: mockPaseo,
        signal: fastAbort.signal,
        async push(rawFrame) {
          const gtf = decodeStreamFrame(rawFrame);
          if (!gtf) {
            throw new Error("Invalid GTF\\x01 frame on fast viewer during overflow test");
          }
          const reconciled = reconcileStreamFrame(fastOffset, gtf);
          if (reconciled.kind === "gap") {
            throw new Error(
              `Fast viewer hit unexpected gap: expected=${reconciled.expectedOffset}, actual=${reconciled.actualOffset}`,
            );
          }
          if (reconciled.kind === "apply") {
            fastOffset = reconciled.nextOffset;
            if (reconciled.isReplayEnd && !fastBoundary) {
              fastBoundary = {
                isReplayEnd: reconciled.isReplayEnd,
                isSessionAlive: reconciled.isSessionAlive,
                isSessionExited: reconciled.isSessionExited,
                isPrimaryViewer: reconciled.isPrimaryViewer,
              };
            }
            if (reconciled.isPrimaryViewer) {
              fastPromotedToPrimary = true;
            }
            if (!reconciled.isStartupProbe && reconciled.bytes.byteLength > 0) {
              fastBytesReceived += reconciled.bytes.byteLength;
              fastTail = (fastTail + fastDecoder.decode(reconciled.bytes, { stream: true })).slice(-256);
              if (fastTail.includes("fast-viewer-alive")) {
                resolveFastDone();
              }
            }
          }
        },
      },
    );
    if (fastResult && typeof fastResult.then === "function") {
      fastResult.catch((err) => {
        if (!fastAbort.signal.aborted) rejectFastDone(err);
      });
    }

    // Emit >3 MiB of ASCII output (exceeding the 2 MiB per-subscriber queue cap) followed by marker.
    const burstWrite = writeEntry.contract.output.parse(
      await writeEntry.handler(
        writeEntry.contract.input.parse({
          sessionId: created.sessionId,
          data: "dd if=/dev/zero bs=4096 count=768 2>/dev/null | tr '\\000' 'A'; printf '\\n%s-%s\\n' fast-viewer alive\n",
        }),
        { paseo: mockPaseo },
      ),
    );
    if (!burstWrite.ok) {
      throw new Error(`writeInputRpc for overflow burst failed: ${burstWrite.error}`);
    }

    const overflowTimeout = setTimeout(() => {
      rejectFastDone(
        new Error(
          `Timed out waiting for multi-viewer overflow isolation check (fastBytes=${fastBytesReceived}, fastTail=${JSON.stringify(fastTail)})`,
        ),
      );
    }, RUNTIME_SMOKE_TIMEOUT_MS);

    let slowOutcome;
    try {
      [slowOutcome] = await Promise.all([slowRejected, fastDone]);
    } finally {
      clearTimeout(overflowTimeout);
    }

    if (!slowOutcome.rejected || !/^ERR_BACKPRESSURE_OVERFLOW:\d+$/.test(slowOutcome.message)) {
      throw new Error(
        `Expected slow viewer to reject with ERR_BACKPRESSURE_OVERFLOW:<offset>, got ${JSON.stringify(slowOutcome)}`,
      );
    }
    if (statusErrors.length > 0) {
      throw new Error(
        `Slow viewer overflow leaked status error(s) to sessionStatusSub: ${JSON.stringify(statusErrors)}`,
      );
    }
    if (
      !fastBoundary?.isReplayEnd ||
      !fastBoundary.isSessionAlive ||
      fastBoundary.isPrimaryViewer ||
      !fastPromotedToPrimary
    ) {
      throw new Error(
        `Expected fast viewer to start secondary and be promoted on slow-viewer overflow (boundary=${JSON.stringify(fastBoundary)}, promoted=${fastPromotedToPrimary})`,
      );
    }

    statusAbort.abort();
    fastAbort.abort();
    slowAbort.abort();

    pass(
      `Multi-viewer overflow isolation & primary promotion verified (slow rejected with "${slowOutcome.message}", fast promoted to primary and received ${fastBytesReceived} uninterrupted bytes + "fast-viewer-alive", 0 status errors broadcast)`,
    );

    const closeResult = closeEntry.contract.output.parse(
      await closeEntry.handler(
        closeEntry.contract.input.parse({ sessionId: created.sessionId }),
        { paseo: mockPaseo },
      ),
    );
    if (!closeResult.ok) {
      throw new Error("closeSessionRpc returned ok=false");
    }
    openSessionIds.delete(created.sessionId);

    // 4. R2-H1 / R2-H2 / R2-M2 / R2-M4: Verify compiled serverBundle's real terminal.create.before
    //    2-phase IPC takeover hook -> wrapper exit 0 (0x06 ACK) -> launchEventsSub delivery ->
    //    claimLaunchRequestRpc { launch, claimId } -> stale claimId rejected -> active claimId settled!
    const terminalHook = hooks.get("terminal.create.before");
    const launchEventsEntry = handlers.get("ghostty.launch.events");
    const claimLaunchEntry = handlers.get("ghostty.launch.claim");
    const ackLaunchEntry = handlers.get("ghostty.launch.ack");
    if (!terminalHook || !launchEventsEntry || !claimLaunchEntry || !ackLaunchEntry) {
      throw new Error("Compiled serverBundle is missing terminal.create.before hook or launch RPC/subscription handlers");
    }

    const prevTakeoverSetting = mockSettings.useGhosttyForPaseoTerminal;
    const launchSubAbort = trackAbort();
    let resolveHookLaunchEvent;
    let rejectHookLaunchEvent;
    const hookLaunchEventPromise = new Promise((resolve, reject) => {
      resolveHookLaunchEvent = resolve;
      rejectHookLaunchEvent = reject;
    });
    try {
      mockSettings.useGhosttyForPaseoTerminal = true;
      const launchSubResult = launchEventsEntry.handler(
        launchEventsEntry.contract.input.parse({
          clientPlatform: "web",
          desktopRenderer: true,
          gpuSupported: true,
          canOpenPanel: true,
          workspaceIds: ["ws-ci-smoke"],
        }),
        {
          paseo: mockPaseo,
          signal: launchSubAbort.signal,
          async push(evt) {
            const parsed = launchEventsEntry.contract.event.parse(evt);
            resolveHookLaunchEvent(parsed);
          },
        },
      );
      if (launchSubResult && typeof launchSubResult.then === "function") {
        launchSubResult.catch((err) => {
          if (!launchSubAbort.signal.aborted) rejectHookLaunchEvent(err);
        });
      }

      const hookResult = await terminalHook(
        {
          request: {
            source: "client",
            workspaceId: "ws-ci-smoke",
            command: "",
            args: [],
            input: "",
            env: {},
            wrap: [],
            cols: 80,
            rows: 24,
          },
        },
        { paseo: mockPaseo },
      );
      if (!hookResult || !Array.isArray(hookResult.wrap) || hookResult.wrap.length < 4) {
        throw new Error(`Expected terminal.create.before to return 2-phase wrap command, got ${JSON.stringify(hookResult)}`);
      }

      const wrapOutcome = await withTimeout(
        new Promise((resolve, reject) => {
          const wrapProc = spawn(hookResult.wrap[0], hookResult.wrap.slice(1), {
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, PASEO_SMOKE_LATER_HOOK_VAR: "verified-authoritative" },
          });
          let wrapStderr = "";
          wrapProc.stderr?.on("data", (d) => {
            wrapStderr += d.toString("utf8");
          });
          wrapProc.once("error", reject);
          wrapProc.once("close", (code, signal) => resolve({ code, signal, stderr: wrapStderr }));
        }),
        RUNTIME_SMOKE_TIMEOUT_MS,
        "2-phase takeover commit wrapper exit",
      );
      if (wrapOutcome.code !== 0) {
        throw new Error(
          `Expected 2-phase takeover wrapper to receive 0x06 ACK and exit 0, got ${JSON.stringify(wrapOutcome)}`,
        );
      }

      const launchEvt = await withTimeout(
        hookLaunchEventPromise,
        RUNTIME_SMOKE_TIMEOUT_MS,
        "GhosttyLaunchEvent after 2-phase takeover commit",
      );
      openSessionIds.add(launchEvt.sessionId);

      const claimed = claimLaunchEntry.contract.output.parse(
        await claimLaunchEntry.handler(
          claimLaunchEntry.contract.input.parse({ workspaceId: "ws-ci-smoke" }),
          { paseo: mockPaseo },
        ),
      );
      if (
        !claimed.launch ||
        claimed.launch.sessionId !== launchEvt.sessionId ||
        typeof claimed.claimId !== "string" ||
        claimed.claimId.length === 0
      ) {
        throw new Error(`Expected claimLaunchRequestRpc to return { launch, claimId }, got ${JSON.stringify(claimed)}`);
      }

      const staleAck = ackLaunchEntry.contract.output.parse(
        await ackLaunchEntry.handler(
          ackLaunchEntry.contract.input.parse({
            workspaceId: "ws-ci-smoke",
            requestId: claimed.launch.requestId,
            claimId: "stale-claim-id-mismatch",
            outcome: "attached",
          }),
          { paseo: mockPaseo },
        ),
      );
      if (staleAck.ok !== false) {
        throw new Error(`Expected stale claimId ack to return { ok: false } (R2-M4), got ${JSON.stringify(staleAck)}`);
      }

      const validAck = ackLaunchEntry.contract.output.parse(
        await ackLaunchEntry.handler(
          ackLaunchEntry.contract.input.parse({
            workspaceId: "ws-ci-smoke",
            requestId: claimed.launch.requestId,
            claimId: claimed.claimId,
            outcome: "attached",
          }),
          { paseo: mockPaseo },
        ),
      );
      if (validAck.ok !== true) {
        throw new Error(`Expected active claimId ack to return { ok: true } (R2-M4), got ${JSON.stringify(validAck)}`);
      }

      const emptyAfterAck = claimLaunchEntry.contract.output.parse(
        await claimLaunchEntry.handler(
          claimLaunchEntry.contract.input.parse({ workspaceId: "ws-ci-smoke" }),
          { paseo: mockPaseo },
        ),
      );
      if (emptyAfterAck.launch !== null || emptyAfterAck.claimId !== null) {
        throw new Error(`Expected empty launch queue after ack, got ${JSON.stringify(emptyAfterAck)}`);
      }

      await closeEntry.handler(
        closeEntry.contract.input.parse({ sessionId: launchEvt.sessionId }),
        { paseo: mockPaseo },
      );
      openSessionIds.delete(launchEvt.sessionId);
      pass(
        `Compiled serverBundle 2-phase terminal.create.before takeover + 0x06 ACK + claimId settlement verified (stale claimId rejected, active claimId="${claimed.claimId.slice(0, 8)}..." settled)`,
      );
    } finally {
      mockSettings.useGhosttyForPaseoTerminal = prevTakeoverSetting;
      launchSubAbort.abort();
    }
  } finally {
    for (const controller of activeAbortControllers) {
      controller.abort();
    }
    const closeEntry = handlers.get("ghostty.session.close");
    if (closeEntry) {
      for (const sessionId of openSessionIds) {
        try {
          await closeEntry.handler({ sessionId }, { paseo: mockPaseo });
        } catch {
          // Best-effort close before cleanup
        }
      }
    }
    try {
      await cleanup();
    } finally {
      fs.rmSync(rawTmpDir, { recursive: true, force: true });
    }
  }
}

/**
 * R2-L2 + R2-M9: Verifies FontDiscoveryService with an EMPTY host font directory serves
 * ALL 3 exact bundled server fonts (000000000000000000000001 Symbols Nerd Font 2,440,316 B,
 * 000000000000000000000002 Noto Color Emoji 1,982,596 B, 000000000000000000000003 Noto Sans Symbols 2 656,828 B)
 * on EVERY runner (including Ubuntu where host NotoColorEmoji.ttf normally overrides slot 3),
 * and verifies host-only NotoSansSymbols2-Regular.ttf normalizes to exact "Noto Sans Symbols 2" (R2-M9).
 */
async function runEmptyHostBundledFontsSmoke(pluginsDir, req, serverReq) {
  if (process.platform === "win32") {
    pass("Empty-host bundled font discovery smoke skipped on win32");
    return;
  }

  const nerdBundled = isBundledNerdSymbolsFontEnabled(TARGET_DIR);
  const emojiSymbolsBundled = isBundledEmojiSymbolsEnabled(TARGET_DIR);
  if (!nerdBundled || !emojiSymbolsBundled) {
    pass("Empty-host bundled font discovery smoke skipped (bundled fonts not yet synced)");
    return;
  }

  const { loadEsbuild } = await import(
    pathToFileURL(path.join(pluginsDir, "compiler-esbuild.js")).href
  );
  const esbuild = loadEsbuild();
  const buildRes = await esbuild.build({
    entryPoints: [path.join(TARGET_DIR, "server", "font-discovery.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node20",
    external: ["@getpaseo/plugin", "zod"],
    write: false,
  });
  const cjsCode = buildRes.outputFiles[0].text;
  const modObj = { exports: {} };
  const combinedReq = (specifier) => {
    try {
      return serverReq(specifier);
    } catch {
      return req(specifier);
    }
  };
  const fn = new Function("require", "exports", "module", cjsCode);
  fn(combinedReq, modObj.exports, modObj);
  const { FontDiscoveryService } = modObj.exports;
  if (typeof FontDiscoveryService !== "function") {
    throw new Error("Could not load FontDiscoveryService for empty-host bundled font check");
  }

  const emptyDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "paseo-empty-fonts-")));
  const hostSym2Dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "paseo-host-sym2-")));
  const emptySvc = new FontDiscoveryService({ fontDirs: [emptyDir] });
  const hostSym2Svc = new FontDiscoveryService({ fontDirs: [hostSym2Dir] });

  try {
    const emptyListed = await emptySvc.listFonts({ preferredFamily: "JetBrains Mono" });
    const expectedBundled = [
      { id: BUNDLED_NERD_SYMBOLS_FONT_ID, name: BUNDLED_NERD_SYMBOLS_FONT_NAME, kind: "symbol", bytes: BUNDLED_NERD_SYMBOLS_FONT_BYTES },
      { id: BUNDLED_EMOJI_FONT_ID, name: BUNDLED_EMOJI_FONT_NAME, kind: "emoji", bytes: BUNDLED_EMOJI_FONT_BYTES },
      { id: BUNDLED_SYMBOLS2_FONT_ID, name: BUNDLED_SYMBOLS2_FONT_NAME, kind: "symbol", bytes: BUNDLED_SYMBOLS2_FONT_BYTES },
    ];
    for (const exp of expectedBundled) {
      const desc = emptyListed.find((f) => f.id === exp.id);
      if (!desc || desc.name !== exp.name || desc.kind !== exp.kind || desc.bytes !== exp.bytes) {
        throw new Error(
          `Empty-host FontDiscoveryService missing expected bundled font ${JSON.stringify(exp)} (listed=${JSON.stringify(emptyListed)})`,
        );
      }
      const bytes = await emptySvc.readFontById(desc.id, desc.revision);
      if (
        !(bytes instanceof Uint8Array) ||
        bytes.byteLength !== exp.bytes ||
        bytes[0] !== 0x00 ||
        bytes[1] !== 0x01 ||
        bytes[2] !== 0x00 ||
        bytes[3] !== 0x00
      ) {
        throw new Error(
          `Empty-host readFontById failed for ${exp.name} (id=${exp.id}, len=${bytes?.byteLength}, magic=${bytes ? Buffer.from(bytes.subarray(0, 4)).toString("hex") : "none"})`,
        );
      }
    }

    // R2-M9: Host-only NotoSansSymbols2-Regular.ttf (without AppleSymbols) MUST normalize to "Noto Sans Symbols 2".
    const fakeTtf = Buffer.alloc(64);
    fakeTtf[0] = 0x00;
    fakeTtf[1] = 0x01;
    fakeTtf[2] = 0x00;
    fakeTtf[3] = 0x00;
    fs.writeFileSync(path.join(hostSym2Dir, "NotoSansSymbols2-Regular.ttf"), fakeTtf);
    const hostSym2Listed = await hostSym2Svc.listFonts({ preferredFamily: "JetBrains Mono" });
    const hostSym2Desc = hostSym2Listed.find(
      (f) => f.kind === "symbol" && f.name === BUNDLED_SYMBOLS2_FONT_NAME,
    );
    if (!hostSym2Desc || hostSym2Desc.id === BUNDLED_SYMBOLS2_FONT_ID) {
      throw new Error(
        `R2-M9: Expected host-only NotoSansSymbols2-Regular.ttf to register as non-bundled "${BUNDLED_SYMBOLS2_FONT_NAME}", got ${JSON.stringify(hostSym2Listed)}`,
      );
    }

    pass(
      `Empty-host FontDiscoveryService verified ALL 3 exact bundled server font IDs (0000...0001 2440316 B, 0000...0002 1982596 B, 0000...0003 656828 B, TrueType 00010000) + R2-M9 host-only NotoSansSymbols2 normalization ok`,
    );
  } finally {
    await emptySvc.dispose().catch(() => {});
    await hostSym2Svc.dispose().catch(() => {});
    fs.rmSync(emptyDir, { recursive: true, force: true });
    fs.rmSync(hostSym2Dir, { recursive: true, force: true });
  }
}

/**
 * Smoke-evaluates the compiled production clientBundle inside a strict sandbox
 * matching Paseo's 9-module client external allowlist, invokes contribute(client),
 * asserts registration of "terminal", "open-ghostty-terminal", and "settings",
 * verifies command selection + inline SVG icon validity, and confirms clean disposal.
 */
async function runClientBundleSmoke(clientBundle, req, serverReq) {
  const pluginSharedNs = await import(pathToFileURL(req.resolve("@getpaseo/plugin")).href);
  const zodNs = await import(pathToFileURL(serverReq.resolve("zod")).href);
  const reactMod = req("react");
  const reactJsxRuntimeMod = req("react/jsx-runtime");

  const clientModules = new Map([
    ["@getpaseo/plugin", { ...pluginSharedNs }],
    [
      "@getpaseo/plugin/client",
      {
        defineTranslations(definition) {
          const en = definition?.resources?.en;
          if (!en || typeof en !== "object" || Array.isArray(en)) {
            throw new Error("defineTranslations requires an English resource object");
          }
          const flatKeys = new Set();
          const walk = (obj, prefix) => {
            for (const [k, v] of Object.entries(obj)) {
              const key = prefix ? `${prefix}.${k}` : k;
              if (typeof v === "string") {
                flatKeys.add(key);
              } else if (v && typeof v === "object" && !Array.isArray(v)) {
                walk(v, key);
              }
            }
          };
          walk(en, "");
          return {
            resources: definition.resources,
            message(key) {
              if (!flatKeys.has(key)) {
                throw new Error(`Unknown translation message key: "${key}"`);
              }
              return Object.freeze({ __paseoMessageKey: key });
            },
          };
        },
        useTranslation() {
          return { locale: "en", t: (key) => String(key) };
        },
        useRpc() {
          throw new Error("useRpc invoked outside React render");
        },
        useSettings() {
          throw new Error("useSettings invoked outside React render");
        },
        useSubscription() {
          throw new Error("useSubscription invoked outside React render");
        },
        useTabState() {
          throw new Error("useTabState invoked outside React render");
        },
        useWorkspace() {
          throw new Error("useWorkspace invoked outside React render");
        },
      },
    ],
    [
      "@getpaseo/plugin/client/ui",
      {
        Icon: () => null,
        Loading: () => null,
        ScrollView: () => null,
        SettingsAction: () => null,
        SettingsCard: () => null,
        SettingsInput: () => null,
        SettingsRow: () => null,
        SettingsSection: () => null,
        SettingsSelect: () => null,
        SettingsSwitch: () => null,
        useToast: () => ({ show: () => {} }),
      },
    ],
    ["@getpaseo/plugin/client/react-native", {}],
    ["react", reactMod],
    ["react/jsx-runtime", reactJsxRuntimeMod],
    [
      "react-native",
      {
        Platform: { OS: "web", select: (opts) => opts?.web ?? opts?.default },
        StyleSheet: { create: (styles) => styles },
        Pressable: () => null,
        Text: () => null,
        View: () => null,
      },
    ],
    ["@tanstack/react-query", {}],
    ["zod", { ...(zodNs.default ?? {}), ...zodNs }],
  ]);

  const requiredSpecifiers = new Set();
  function clientRequire(specifier) {
    if (!clientModules.has(specifier)) {
      throw new Error(
        `Compiled clientBundle required disallowed external module "${specifier}" (outside Paseo 9-module client allowlist)`,
      );
    }
    requiredSpecifiers.add(specifier);
    return clientModules.get(specifier);
  }

  const evaluate = globalThis.eval;
  const factory = evaluate(clientBundle);
  if (typeof factory !== "function") {
    throw new Error("Compiled clientBundle did not evaluate to a factory function");
  }
  const exportsObj = factory(clientRequire);
  const contribute =
    exportsObj !== null && typeof exportsObj === "object"
      ? Reflect.get(exportsObj, "default")
      : undefined;
  if (typeof contribute !== "function") {
    throw new Error(`Compiled clientBundle default export is ${typeof contribute}, expected function`);
  }

  const panels = new Map();
  const commands = new Map();
  const settingsScreens = new Map();
  const headerButtons = new Map();
  const removedPanels = [];
  const removedCommands = [];
  const removedSettings = [];
  const removedHeaderButtons = [];
  const openedPanelsByClient = [];
  const openedSettingsByClient = [];
  let workspaceSubCallback = null;
  let workspaceSubRemoved = false;
  let launchSubCallback = null;
  let launchSubInput = null;
  let launchSubRemoved = false;

  // M8: Real Paseo 0.18.2 strict button & menu validation (mod 4009: ^[a-z][a-z0-9-]*$ + duplicate ID rejection).
  const PASEO_BUTTON_ID_RE = /^[a-z][a-z0-9-]*$/;
  const isValidPluginText = (value) =>
    (typeof value === "string" && value.trim().length > 0) ||
    Boolean(value && typeof value === "object" && typeof value.__paseoMessageKey === "string");
  const validateMenuEntries = (items, contextLabel) => {
    if (!Array.isArray(items)) {
      throw new Error(`${contextLabel}: menu items must be an array`);
    }
    const seenIds = new Set();
    for (const entry of items) {
      if (!entry || typeof entry !== "object") {
        throw new Error(`${contextLabel}: menu entry must be an object`);
      }
      if (entry.kind !== "item" && entry.kind !== "separator") {
        throw new Error(`${contextLabel}: invalid menu entry kind "${String(entry.kind)}"`);
      }
      if (typeof entry.id !== "string" || !PASEO_BUTTON_ID_RE.test(entry.id)) {
        throw new Error(
          `${contextLabel}: invalid Paseo button menu item id "${String(entry.id)}" (must match ${PASEO_BUTTON_ID_RE})`,
        );
      }
      if (seenIds.has(entry.id)) {
        throw new Error(`Duplicate plugin button menu item: ${entry.id}`);
      }
      seenIds.add(entry.id);
      if (entry.kind === "item") {
        if (!isValidPluginText(entry.title)) {
          throw new Error(`${contextLabel}: menu item "${entry.id}" has invalid title`);
        }
        if (entry.behavior?.kind === "menu") {
          validateMenuEntries(entry.behavior.items, `${contextLabel}/${entry.id}`);
        }
      }
    }
  };
  const validatePaseoButton = (button, contextLabel) => {
    if (!button || typeof button !== "object") {
      throw new Error(`${contextLabel}: button definition must be an object`);
    }
    if (!isValidPluginText(button.title)) {
      throw new Error(`${contextLabel}: button.title must be a non-empty string or PluginMessage`);
    }
    if (button.visible !== undefined && typeof button.visible !== "boolean") {
      throw new Error(`${contextLabel}: button.visible must be boolean`);
    }
    if (button.disabled !== undefined && typeof button.disabled !== "boolean") {
      throw new Error(`${contextLabel}: button.disabled must be boolean`);
    }
    if (button.icon && typeof button.icon === "object" && typeof pluginSharedNs.findSvgIconProblem === "function") {
      const problem = pluginSharedNs.findSvgIconProblem(button.icon.svg ?? "");
      if (problem) {
        throw new Error(`${contextLabel}: button.icon failed findSvgIconProblem: ${problem}`);
      }
    }
    if (button.behavior?.kind === "menu") {
      validateMenuEntries(button.behavior.items, contextLabel);
    }
  };

  let mockLauncherState = {
    useGhosttyForPaseoTerminal: false,
    showHeaderLauncher: true,
    minimalMode: true,
  };
  const activeCommandIds = new Set();
  const sandboxCreateCalls = [];
  let activeLaunchSubs = 0;
  const launchSubHistory = [];

  // R2-M7: Real Paseo settingsRpc read/write contracts for authoritative conflict-retry test!
  const storeRpc =
    typeof pluginSharedNs.settingsRpc === "function"
      ? pluginSharedNs.settingsRpc("ghostty_terminal_settings")
      : null;
  let storeRevisionCounter = 1;
  let storeReadCount = 0;
  let storeWriteAttempts = 0;
  let patchRpcFallbackCalls = 0;

  // R2-M2 + R3-M5: Provide temporary mock document.createElement("canvas").getContext("webgl2")
  // and daemon-namespaced localStorage so GPU probe & overflow persistence execute cleanly in Node sandbox.
  const prevDocumentDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const prevLocalStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const sandboxStorageMap = new Map([
    ["paseo.ghostty.overflowPanels.v1", JSON.stringify([{ id: "terminal-2", title: "Legacy", workspaceId: "ws-sandbox-2" }])],
    ["paseo.ghostty.overflowPanels.v2:sandbox-daemon-1", JSON.stringify([{ id: "terminal-3", title: "Legacy", workspaceId: "ws-sandbox-2" }])],
  ]);
  let webglLoseContextCalled = false;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      get length() {
        return sandboxStorageMap.size;
      },
      key(index) {
        return [...sandboxStorageMap.keys()][index] ?? null;
      },
      getItem(key) {
        return sandboxStorageMap.has(String(key)) ? sandboxStorageMap.get(String(key)) : null;
      },
      setItem(key, value) {
        sandboxStorageMap.set(String(key), String(value));
      },
      removeItem(key) {
        sandboxStorageMap.delete(String(key));
      },
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: {
      createElement(tag) {
        if (String(tag).toLowerCase() === "canvas") {
          return {
            getContext(type) {
              if (type === "webgl2") {
                return {
                  getExtension(ext) {
                    if (ext === "WEBGL_lose_context") {
                      return {
                        loseContext() {
                          webglLoseContextCalled = true;
                        },
                      };
                    }
                    return null;
                  },
                };
              }
              return null;
            },
          };
        }
        return {};
      },
    },
  });

  try {
  const mockClient = {
    host: { id: "sandbox-daemon-1" },
    addWorkspacePanel(def) {
      panels.set(def.id, def);
      return () => {
        removedPanels.push(def.id);
      };
    },
    addCommandCenterItem(def) {
      if (!def || typeof def.id !== "string" || !PASEO_BUTTON_ID_RE.test(def.id)) {
        throw new Error(`Invalid Paseo command center id "${String(def?.id)}" (must match ${PASEO_BUTTON_ID_RE})`);
      }
      if (activeCommandIds.has(def.id)) {
        throw new Error(`Duplicate Paseo command center item id: ${def.id}`);
      }
      activeCommandIds.add(def.id);
      commands.set(def.id, def);
      return () => {
        activeCommandIds.delete(def.id);
        removedCommands.push(def.id);
      };
    },
    addSettingsScreen(def) {
      settingsScreens.set(def.id, def);
      return () => {
        removedSettings.push(def.id);
      };
    },
    addHeaderButton(def) {
      if (!def || typeof def.id !== "string" || !PASEO_BUTTON_ID_RE.test(def.id)) {
        throw new Error(`Invalid Paseo header button id "${String(def?.id)}" (must match ${PASEO_BUTTON_ID_RE})`);
      }
      if (typeof def.workspaceId !== "string" || def.workspaceId.trim().length === 0) {
        throw new Error("Plugin button needs a workspace");
      }
      const key = `${def.id}:${def.workspaceId}`;
      if (headerButtons.has(key)) {
        throw new Error(`Duplicate header button registration: ${key}`);
      }
      validatePaseoButton(def.button, `headerButton(${key})`);
      let current = { ...def.button };
      headerButtons.set(key, { workspaceId: def.workspaceId, id: def.id, get button() { return current; } });
      return {
        update(patch) {
          current = { ...current, ...patch };
          validatePaseoButton(current, `headerButton.update(${key})`);
        },
        remove() {
          headerButtons.delete(key);
          removedHeaderButtons.push(key);
        },
      };
    },
    openPanel(panelId, opts) {
      openedPanelsByClient.push({ panelId, opts: opts ?? null });
    },
    openSettings(settingsId) {
      openedSettingsByClient.push(settingsId);
    },
    async rpc(contract, input) {
      if (storeRpc && contract?.name === storeRpc.read.name) {
        storeReadCount += 1;
        return {
          status: "ready",
          revision: `sandbox-rev-${storeRevisionCounter}`,
          values: {
            renderer: "auto",
            themeMode: "paseo",
            builtinTheme: "TokyoNight",
            customThemeText: "",
            fontFamily: "JetBrains Mono",
            fontSize: 14,
            customFontPath: "",
            ligatures: true,
            fontHinting: true,
            scrollbackMb: 10,
            defaultShell: "",
            tmuxAutoAttach: false,
            tmuxSessionPrefix: "paseo",
            macOptionIsMeta: true,
            showResizeOverlay: true,
            ...mockLauncherState,
          },
        };
      }
      if (storeRpc && contract?.name === storeRpc.write.name) {
        storeWriteAttempts += 1;
        if (storeWriteAttempts === 1) {
          // Simulate optimistic-concurrency conflict on attempt 1 so R2-M7 conflict-retry loop is verified!
          storeRevisionCounter += 1;
          return { status: "conflict", revision: `sandbox-rev-${storeRevisionCounter}` };
        }
        const expectedRev = `sandbox-rev-${storeRevisionCounter}`;
        if (input?.revision !== expectedRev) {
          return { status: "conflict", revision: expectedRev };
        }
        if (input?.values && typeof input.values === "object") {
          mockLauncherState = {
            ...mockLauncherState,
            useGhosttyForPaseoTerminal: Boolean(input.values.useGhosttyForPaseoTerminal),
            showHeaderLauncher: Boolean(input.values.showHeaderLauncher),
            minimalMode: Boolean(input.values.minimalMode),
          };
        }
        storeRevisionCounter += 1;
        return {
          status: "saved",
          revision: `sandbox-rev-${storeRevisionCounter}`,
          values: input?.values,
        };
      }
      if (contract?.name === "ghostty.profiles.list") {
        return {
          profiles: [
            { id: "Claude:Limited", name: "Claude Limited", command: "claude", args: [], icon: null },
            { id: "codex_limited", name: "Codex Limited", command: "codex", args: [], icon: null },
            { id: "codex-limited", name: "Codex Duplicate Slug", command: "codex", args: [], icon: null },
            { id: "123", name: "Numeric Profile", command: "/bin/sh", args: [], icon: null },
          ],
          ...mockLauncherState,
          daemonNamespace: "sandbox-daemon-1",
        };
      }
      if (contract?.name === "ghostty.session.list") {
        return {
          sessions: [],
          daemonNamespace: "sandbox-daemon-1",
        };
      }
      if (contract?.name === "ghostty.session.create") {
        sandboxCreateCalls.push(input ?? null);
        return {
          sessionId: `sess-sandbox-${sandboxCreateCalls.length}`,
          cwd: "/tmp",
          shell: "/bin/sh",
          backend: "node-pty",
          createdAt: Date.now(),
          tmuxSession: null,
          streamOffset: 0,
          ready: true,
          title: input?.profileId ?? null,
        };
      }
      if (contract?.name === "ghostty.session.close") {
        return { ok: true };
      }
      if (contract?.name === "ghostty.session.get") {
        return {
          exists: true,
          alive: true,
          exitCode: null,
          cwd: "/tmp",
          shell: "/bin/sh",
          cols: 120,
          rows: 36,
          backend: "node-pty",
          streamOffset: 0,
          replayStartOffset: 0,
          title: null,
          initialAttachCompleted: true,
        };
      }
      if (contract?.name === "ghostty.launcher.patch-settings") {
        patchRpcFallbackCalls += 1;
        return { ok: false, ...mockLauncherState };
      }
      throw new Error(`Unexpected clientBundle sandbox RPC call: ${String(contract?.name)}`);
    },
    subscribe(contract, input, onEvent) {
      let cleaned = false;
      if (contract?.name === "ghostty.launch.events") {
        activeLaunchSubs += 1;
        launchSubInput = input;
        launchSubHistory.push(input);
        launchSubCallback = onEvent;
      }
      return () => {
        if (cleaned) return;
        cleaned = true;
        if (contract?.name === "ghostty.launch.events") {
          activeLaunchSubs = Math.max(0, activeLaunchSubs - 1);
          launchSubRemoved = activeLaunchSubs === 0;
          if (launchSubCallback === onEvent) {
            launchSubCallback = null;
          }
        }
      };
    },
    paseo: {
      workspaces: {
        async list() {
          return {
            entries: [
              { id: "ws-sandbox-1", archivedAt: null },
              { id: "ws-sandbox-2", archivedAt: null },
            ],
          };
        },
        subscribe(cb) {
          workspaceSubCallback = cb;
          return () => {
            workspaceSubRemoved = true;
            workspaceSubCallback = null;
          };
        },
      },
    },
  };

  const cleanup = contribute(mockClient);
  if (typeof cleanup !== "function") {
    throw new Error(`Compiled clientBundle contribute(client) returned ${typeof cleanup}, expected cleanup function`);
  }

  // Wait for cold-start async hydration (listTerminalProfilesRpc + paseo.workspaces.list + R2-M2 launchEventsSub).
  const expectedProfileCmdIds = [
    "launch-profile-claude-limited",
    "launch-profile-codex-limited",
    "launch-profile-codex-limited-2",
    "launch-profile-123",
  ];
  for (let i = 0; i < 30; i += 1) {
    const allButtonsVisible =
      headerButtons.size === 2 &&
      [...headerButtons.values()].every((entry) => entry.button.visible === true);
    const allProfileCmdsPresent = expectedProfileCmdIds.every((id) => commands.has(id));
    const hasWorkspaceScopedSub =
      Array.isArray(launchSubInput?.workspaceIds) &&
      launchSubInput.workspaceIds.includes("ws-sandbox-1") &&
      launchSubInput.workspaceIds.includes("ws-sandbox-2");
    const legacyReconciled = !sandboxStorageMap.has(
      "paseo.ghostty.overflowPanels.v2:sandbox-daemon-1",
    );
    if (allButtonsVisible && allProfileCmdsPresent && hasWorkspaceScopedSub && legacyReconciled) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (headerButtons.size !== 2) {
    throw new Error(
      `Expected compiled clientBundle to register 2 validated workspace header buttons, got ${headerButtons.size} (${JSON.stringify([...headerButtons.keys()])})`,
    );
  }
  // R2-M2: Verify launchEventsSub negotiates per-workspace desktop GPU & panel-open capability!
  if (
    !launchSubInput ||
    launchSubInput.clientPlatform !== "web" ||
    launchSubInput.desktopRenderer !== true ||
    launchSubInput.gpuSupported !== true ||
    launchSubInput.canOpenPanel !== true ||
    !Array.isArray(launchSubInput.workspaceIds) ||
    !launchSubInput.workspaceIds.includes("ws-sandbox-1") ||
    !launchSubInput.workspaceIds.includes("ws-sandbox-2") ||
    activeLaunchSubs !== 1
  ) {
    throw new Error(
      `R2-M2: Compiled clientBundle launchEventsSub capability input mismatch (latest=${JSON.stringify(launchSubInput)}, activeLaunchSubs=${activeLaunchSubs}, history=${JSON.stringify(launchSubHistory)})`,
    );
  }
  // Bug #229: Every header button MUST use direct behavior.kind === "action" (NOT "menu") so Paseo 0.18.2
  // renders a plain Pressable with zero duplicate dropdown menu overlay.
  for (const [key, entry] of headerButtons) {
    if (
      entry.button.visible !== true ||
      entry.button.behavior?.kind !== "action" ||
      typeof entry.button.behavior?.onPress !== "function"
    ) {
      throw new Error(
        `Header button ${key} must use visible action behavior (Bug #229), got ${JSON.stringify(entry.button)}`,
      );
    }
  }
  // Bug #229: Per-profile launchers live in Command Center with strictly sanitized unique IDs.
  for (const cmdId of expectedProfileCmdIds) {
    const cmd = commands.get(cmdId);
    if (!cmd || typeof cmd.onSelect !== "function") {
      throw new Error(
        `Compiled clientBundle missing sanitized Command Center profile launcher "${cmdId}" (registered=${JSON.stringify([...commands.keys()])})`,
      );
    }
  }

  // R2-M7: Command Center minimalMode toggle MUST use authoritative settingsRpc write and retry on conflict!
  const toggleMinimalCmd = commands.get("toggle-ghostty-minimal-mode");
  if (!toggleMinimalCmd || typeof toggleMinimalCmd.onSelect !== "function") {
    throw new Error('Compiled clientBundle missing "toggle-ghostty-minimal-mode" command');
  }
  await toggleMinimalCmd.onSelect({});
  if (
    storeRpc &&
    (storeReadCount < 2 || storeWriteAttempts !== 2 || mockLauncherState.minimalMode !== false || patchRpcFallbackCalls !== 0)
  ) {
    throw new Error(
      `R2-M7: settingsRpc conflict-retry failed on toggle-ghostty-minimal-mode (reads=${storeReadCount}, writes=${storeWriteAttempts}, minimalMode=${mockLauncherState.minimalMode}, patchFallback=${patchRpcFallbackCalls})`,
    );
  }

  // Clean Single-Menu-Entry Architecture + R5-M16:
  // 1. Daemon's own legacy overflow key MUST be cleared from localStorage on startup
  //    (while preserving unscoped v1 / other-daemon keys) and ZERO terminal-2..9 registered!
  if (
    !sandboxStorageMap.has("paseo.ghostty.overflowPanels.v1") ||
    sandboxStorageMap.has("paseo.ghostty.overflowPanels.v2:sandbox-daemon-1") ||
    panels.size !== 1 ||
    !panels.has("terminal")
  ) {
    throw new Error(
      `Single-Menu-Entry: legacy overflow keys not scoped/cleared or extra panels registered (panels=${JSON.stringify([...panels.keys()])}, storage=${JSON.stringify([...sandboxStorageMap.keys()])})`,
    );
  }

  // 2 (Issue 1). Pressing ws-sandbox-2's header action button opens "terminal" directly for ws-sandbox-2
  //    while KEEPING ws-sandbox-2 subscribed in launchEventsSub so Paseo Terminal takeover stays active!
  const ws2Button = headerButtons.get("ghostty-terminal-launcher:ws-sandbox-2");
  ws2Button.button.behavior.onPress();
  if (
    openedPanelsByClient.length !== 1 ||
    openedPanelsByClient[0].panelId !== "terminal" ||
    openedPanelsByClient[0].opts?.workspaceId !== "ws-sandbox-2" ||
    panels.size !== 1 ||
    !Array.isArray(launchSubInput?.workspaceIds) ||
    !launchSubInput.workspaceIds.includes("ws-sandbox-2")
  ) {
    throw new Error(
      `Single-Menu-Entry: header button did not open "terminal" while keeping ws-sandbox-2 subscribed (opened=${JSON.stringify(openedPanelsByClient)}, panels=${JSON.stringify([...panels.keys()])}, sub=${JSON.stringify(launchSubInput)})`,
    );
  }

  // 3. Pressing header button again while "terminal" is already occupied focuses "terminal" without registering terminal-2!
  ws2Button.button.behavior.onPress();
  if (
    openedPanelsByClient.length !== 2 ||
    openedPanelsByClient[1].panelId !== "terminal" ||
    panels.size !== 1
  ) {
    throw new Error(
      `Single-Menu-Entry: second header press registered overflow panel or failed to focus "terminal" (opened=${JSON.stringify(openedPanelsByClient)}, panels=${JSON.stringify([...panels.keys()])})`,
    );
  }

  // 4. Invoking a Command Center profile launcher while "terminal" is busy on ws-sandbox-2 focuses "terminal"
  //    with ZERO orphan createSession calls; on free ws-sandbox-1 it creates a profile session + opens "terminal"!
  await commands.get("launch-profile-claude-limited").onSelect({
    workspace: { id: "ws-sandbox-2" },
    openPanel(panelId) {
      openedPanelsByClient.push({ panelId, opts: null });
    },
  });
  if (sandboxCreateCalls.length !== 0 || openedPanelsByClient.length !== 3 || openedPanelsByClient[2].panelId !== "terminal") {
    throw new Error(
      `Single-Menu-Entry: Command Center profile launch while busy spawned orphan session (creates=${JSON.stringify(sandboxCreateCalls)}, opened=${JSON.stringify(openedPanelsByClient)})`,
    );
  }

  await commands.get("launch-profile-claude-limited").onSelect({
    workspace: { id: "ws-sandbox-1" },
    openPanel(panelId) {
      openedPanelsByClient.push({ panelId, opts: null });
    },
  });
  if (
    sandboxCreateCalls.length !== 1 ||
    sandboxCreateCalls[0]?.workspaceId !== "ws-sandbox-1" ||
    sandboxCreateCalls[0]?.profileId !== "Claude:Limited" ||
    sandboxCreateCalls[0]?.ownerPanelId !== "terminal" ||
    openedPanelsByClient.length !== 4 ||
    openedPanelsByClient[3].panelId !== "terminal" ||
    openedPanelsByClient[3].opts?.workspaceId !== "ws-sandbox-1" ||
    panels.size !== 1
  ) {
    throw new Error(
      `Single-Menu-Entry: Command Center profile launcher on free ws-sandbox-1 failed (creates=${JSON.stringify(sandboxCreateCalls)}, opened=${JSON.stringify(openedPanelsByClient)})`,
    );
  }

  // 5. Workspace removal must remove ws-sandbox-1's button AND keep only ws-sandbox-2 cleanly!
  if (typeof workspaceSubCallback !== "function") {
    throw new Error("Compiled clientBundle did not subscribe to paseo.workspaces");
  }
  workspaceSubCallback({ kind: "remove", workspace: { id: "ws-sandbox-1" } });
  if (headerButtons.size !== 1 || !headerButtons.has("ghostty-terminal-launcher:ws-sandbox-2")) {
    throw new Error(
      `Workspace removal did not update header buttons cleanly (remaining=${JSON.stringify([...headerButtons.keys()])})`,
    );
  }

  // 6. Mounting an idle "terminal" on ws-sandbox-2 (cleared reservation) re-enables ws-sandbox-2 in launchEventsSub;
  //    Batch B Bug 2A reason="released" MUST NOT open a panel, while fresh reason="launch" wakes idle "terminal" and opens it!
  const registerMountedPanelFn = Reflect.get(exportsObj, "registerMountedPanel");
  if (typeof registerMountedPanelFn !== "function") {
    throw new Error("Compiled clientBundle did not export registerMountedPanel");
  }
  // Clear ws-sandbox-2's reservation via workspace remove + re-add so panel occupancy reflects mounted idle/busy state cleanly.
  workspaceSubCallback({ kind: "remove", workspace: { id: "ws-sandbox-2" } });
  workspaceSubCallback({ kind: "upsert", workspace: { id: "ws-sandbox-2", archivedAt: null } });

  let mountedBusy = true;
  let wokeLaunchReqId = null;
  let wokeTakeoverReqId = null;
  let wokeNewShellCount = 0;
  const unregMounted = registerMountedPanelFn({
    instanceId: "sandbox-panel-ws2",
    workspaceId: "ws-sandbox-2",
    panelId: "terminal",
    isBusy: () => mountedBusy,
    wakeForLaunch: (reqId) => {
      wokeLaunchReqId = reqId ?? "generic";
    },
    wakeForTakeover: (reqId) => {
      wokeTakeoverReqId = reqId;
    },
    wakeForNewShell: () => {
      wokeNewShellCount += 1;
    },
  });
  try {
    // Issue 1: While mounted & busy -> ws-sandbox-2 STAYS subscribed in launchEventsSub,
    // and a fresh user-initiated Paseo Terminal takeover routes cleanly to "terminal" via wakeForTakeover!
    if (!launchSubInput?.workspaceIds?.includes("ws-sandbox-2")) {
      throw new Error(
        `Single-Menu-Entry: busy ws-sandbox-2 was unexpectedly dropped from launchEventsSub (sub=${JSON.stringify(launchSubInput)})`,
      );
    }
    if (typeof launchSubCallback !== "function") {
      throw new Error("Compiled clientBundle did not subscribe to ghostty.launch.events");
    }
    const openedBeforeBusyTakeover = openedPanelsByClient.length;
    launchSubCallback({
      requestId: "req-sandbox-busy-takeover",
      workspaceId: "ws-sandbox-2",
      sessionId: "sess-sandbox-busy-takeover",
      title: "Busy Takeover Launch",
      shell: "/bin/sh",
      cwd: "/tmp",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
      reason: "launch",
    });
    if (
      wokeTakeoverReqId !== "req-sandbox-busy-takeover" ||
      wokeLaunchReqId !== null ||
      openedPanelsByClient.length !== openedBeforeBusyTakeover + 1 ||
      openedPanelsByClient[openedPanelsByClient.length - 1]?.panelId !== "terminal" ||
      panels.size !== 1
    ) {
      throw new Error(
        `Issue 1: busy takeover did not route to "terminal" via wakeForTakeover (wokeTakeover=${wokeTakeoverReqId}, wokeLaunch=${wokeLaunchReqId}, panels=${JSON.stringify([...panels.keys()])})`,
      );
    }
  } finally {
    unregMounted();
  }
  if (!launchSubInput?.workspaceIds?.includes("ws-sandbox-2")) {
    throw new Error(
      `Single-Menu-Entry: ws-sandbox-2 did not remain subscribed in launchEventsSub after panel unmount (sub=${JSON.stringify(launchSubInput)})`,
    );
  }

  mountedBusy = false;
  const unregIdle = registerMountedPanelFn({
    instanceId: "sandbox-panel-ws2-idle",
    workspaceId: "ws-sandbox-2",
    panelId: "terminal",
    isBusy: () => mountedBusy,
    wakeForLaunch: (reqId) => {
      wokeLaunchReqId = reqId ?? "generic";
    },
    wakeForNewShell: () => {
      wokeNewShellCount += 1;
    },
  });
  try {
    if (!launchSubInput?.workspaceIds?.includes("ws-sandbox-2")) {
      throw new Error(
        `Single-Menu-Entry: idle ws-sandbox-2 should remain eligible in launchEventsSub (sub=${JSON.stringify(launchSubInput)})`,
      );
    }
    if (typeof launchSubCallback !== "function") {
      throw new Error("Compiled clientBundle did not subscribe to ghostty.launch.events");
    }
    const openedBeforeReleased = openedPanelsByClient.length;
    launchSubCallback({
      requestId: "req-sandbox-released",
      workspaceId: "ws-sandbox-2",
      sessionId: "sess-sandbox-released",
      title: "Released Launch",
      shell: "/bin/sh",
      cwd: "/tmp",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
      reason: "released",
    });
    if (openedPanelsByClient.length !== openedBeforeReleased) {
      throw new Error(
        `Batch B Bug 2A: launchEventsSub opened panel on reason="released" (opened=${JSON.stringify(openedPanelsByClient)})`,
      );
    }
    launchSubCallback({
      requestId: "req-sandbox-idle-launch",
      workspaceId: "ws-sandbox-2",
      sessionId: "sess-sandbox-idle-launch",
      title: "Antigravity Limited",
      shell: "/bin/sh",
      cwd: "/tmp",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
      reason: "launch",
    });
    if (
      wokeLaunchReqId !== "req-sandbox-idle-launch" ||
      openedPanelsByClient.length !== openedBeforeReleased + 1 ||
      panels.size !== 1
    ) {
      throw new Error(
        `Single-Menu-Entry: fresh launch did not wake idle "terminal" without overflow panels (woke=${wokeLaunchReqId}, panels=${JSON.stringify([...panels.keys()])})`,
      );
    }
  } finally {
    unregIdle();
  }

  // Verify header button wakes an idle mounted "terminal" for a new shell!
  workspaceSubCallback({ kind: "remove", workspace: { id: "ws-sandbox-2" } });
  workspaceSubCallback({ kind: "upsert", workspace: { id: "ws-sandbox-2", archivedAt: null } });
  const unregIdle2 = registerMountedPanelFn({
    instanceId: "sandbox-panel-ws2-idle2",
    workspaceId: "ws-sandbox-2",
    panelId: "terminal",
    isBusy: () => false,
    wakeForLaunch: () => {},
    wakeForNewShell: () => {
      wokeNewShellCount += 1;
    },
  });
  try {
    headerButtons.get("ghostty-terminal-launcher:ws-sandbox-2").button.behavior.onPress();
    if (wokeNewShellCount !== 1 || panels.size !== 1) {
      throw new Error(
        `Single-Menu-Entry: header button did not wake idle "terminal" for new shell (wokeNewShellCount=${wokeNewShellCount}, panels=${JSON.stringify([...panels.keys()])})`,
      );
    }
  } finally {
    unregIdle2();
  }

  const terminalPanel = panels.get("terminal");
  if (!terminalPanel || typeof terminalPanel.Component !== "function") {
    throw new Error('Compiled clientBundle did not register workspace panel "terminal" with a Component');
  }
  if (!Array.isArray(terminalPanel.locations) || !terminalPanel.locations.includes("workspace")) {
    throw new Error(`Workspace panel "terminal" has unexpected locations: ${JSON.stringify(terminalPanel.locations)}`);
  }
  if (typeof pluginSharedNs.findSvgIconProblem === "function") {
    const svgProblem = pluginSharedNs.findSvgIconProblem(terminalPanel.icon?.svg ?? "");
    if (svgProblem) {
      throw new Error(`Registered panel icon failed Paseo findSvgIconProblem: ${svgProblem}`);
    }
  }

  const openCommand = commands.get("open-ghostty-terminal");
  if (!openCommand || typeof openCommand.onSelect !== "function") {
    throw new Error('Compiled clientBundle did not register command "open-ghostty-terminal" with onSelect()');
  }
  const openedPanels = [];
  openCommand.onSelect({
    openPanel(id) {
      openedPanels.push(id);
    },
  });
  if (openedPanels.length !== 1 || openedPanels[0] !== "terminal") {
    throw new Error(
      `Command "open-ghostty-terminal" opened unexpected panel(s): ${JSON.stringify(openedPanels)}`,
    );
  }

  const settingsScreen = settingsScreens.get("settings");
  if (!settingsScreen || typeof settingsScreen.Component !== "function") {
    throw new Error('Compiled clientBundle did not register settings screen "settings" with a Component');
  }

  await cleanup();
  if (
    removedPanels.length !== 1 ||
    removedPanels[0] !== "terminal" ||
    !removedCommands.includes("open-ghostty-terminal") ||
    !expectedProfileCmdIds.every((id) => removedCommands.includes(id)) ||
    activeCommandIds.size !== 0 ||
    !removedSettings.includes("settings") ||
    headerButtons.size !== 0 ||
    !workspaceSubRemoved ||
    activeLaunchSubs !== 0 ||
    !launchSubRemoved
  ) {
    throw new Error(
      `Compiled clientBundle cleanup did not dispose all contributions (panels=${JSON.stringify(removedPanels)}, commands=${JSON.stringify(removedCommands)}, activeCommands=${JSON.stringify([...activeCommandIds])}, settings=${JSON.stringify(removedSettings)}, remainingHeaderButtons=${headerButtons.size}, wsSubRemoved=${workspaceSubRemoved}, activeLaunchSubs=${activeLaunchSubs}, launchSubRemoved=${launchSubRemoved})`,
    );
  }

  pass(
    `Compiled clientBundle evaluated cleanly in 9-module Paseo sandbox (${requiredSpecifiers.size} allowlisted modules required, single-menu-entry "terminal" only + legacy overflow storage cleared, ${commands.size} command(s) incl. 4 sanitized profile launchers ^[a-z][a-z0-9-]*$, "settings", Bug #229 direct action header buttons, R2-M2 GPU probe [loseContext=${webglLoseContextCalled}] & reactive busy/idle launchEventsSub ok, R2-M7 settingsRpc conflict-retry [2 attempts] ok, cleanup ok)`,
  );
  } finally {
    if (prevLocalStorageDesc) {
      Object.defineProperty(globalThis, "localStorage", prevLocalStorageDesc);
    } else {
      delete globalThis.localStorage;
    }
    if (prevDocumentDesc) {
      Object.defineProperty(globalThis, "document", prevDocumentDesc);
    } else {
      delete globalThis.document;
    }
  }
}

async function verifyPaseoCompiler() {
  const req = createRequire(import.meta.url);
  const serverEntry = req.resolve("@getpaseo/server");
  const serverReq = createRequire(serverEntry);
  const pluginsDir = path.join(path.dirname(serverEntry), "plugins");

  const { compileDirectoryPlugin } = await import(
    pathToFileURL(path.join(pluginsDir, "compiler-build.js")).href
  );
  const { evaluateBundle } = await import(
    pathToFileURL(path.join(pluginsDir, "bundle-evaluator.js")).href
  );

  const compiled = await compileDirectoryPlugin(TARGET_DIR, PASEO_VERSION);
  const { manifest, clientBundle, serverBundle } = compiled;

  if (manifest?.id !== EXPECTED_PLUGIN_ID) {
    fail(`Compiled manifest.id is "${manifest?.id}", expected "${EXPECTED_PLUGIN_ID}"`);
  } else {
    pass(`compileDirectoryPlugin succeeded for manifest.id="${manifest.id}" (Paseo ${PASEO_VERSION}, target=${TARGET_DIR})`);
  }

  if (typeof clientBundle !== "string" || clientBundle.length === 0) {
    fail("clientBundle is empty or missing");
  } else {
    const clientBytes = Buffer.byteLength(clientBundle, "utf8");
    const clientMiB = (clientBytes / (1024 * 1024)).toFixed(2);
    if (clientBytes >= RELAY_CAP_BYTES) {
      fail(`clientBundle is ${clientMiB} MiB (${clientBytes} bytes), exceeding 32 MiB Relay cap`);
    } else if (clientBytes > CLIENT_BUNDLE_BUDGET_BYTES) {
      fail(`clientBundle is ${clientMiB} MiB (${clientBytes} bytes), exceeding 24 MiB safety budget (Relay cap: 32 MiB)`);
    } else {
      pass(`clientBundle compiled cleanly: ${clientMiB} MiB (${clientBytes} bytes, Relay cap: 32.00 MiB)`);
      if (RUN_RUNTIME_SMOKE) {
        await runClientBundleSmoke(clientBundle, req, serverReq);
      }
    }
  }

  if (typeof serverBundle !== "string" || serverBundle.length === 0) {
    fail("serverBundle is empty or missing");
  } else {
    const serverBytes = Buffer.byteLength(serverBundle, "utf8");
    const serverKiB = (serverBytes / 1024).toFixed(1);
    const serverEntryFn = evaluateBundle(serverBundle);
    if (typeof serverEntryFn !== "function") {
      fail(`evaluateBundle(serverBundle) returned ${typeof serverEntryFn}, expected function`);
    } else {
      pass(`serverBundle compiled & smoke-evaluated cleanly: ${serverKiB} KiB (${serverBytes} bytes, default export is function)`);
      if (RUN_RUNTIME_SMOKE) {
        const protocolBinaryPath = serverReq.resolve("@getpaseo/protocol/binary-frames/plugin");
        const protocolBinary = await import(pathToFileURL(protocolBinaryPath).href);
        await runEmptyHostBundledFontsSmoke(pluginsDir, req, serverReq);
        await runLiveBinaryPtySmoke(serverEntryFn, protocolBinary);
        await runRealPluginWorkerIpcSmoke(pluginsDir, serverBundle, protocolBinary);
      }
    }
  }
}

async function main() {
  console.log(`=== Paseo Ghostty Terminal Plugin Verification (target=${TARGET_DIR}) ===`);

  const { validateUrl: validateOverviewUrl } = await loadPaseoOverviewUrlValidator();
  verifyMetadataConsistency();
  verifyClientStaticAudit();
  verifyOverviewFile("OVERVIEW.md", validateOverviewUrl);
  verifyOverviewFile("OVERVIEW.zh-CN.md", validateOverviewUrl);

  try {
    await verifyPaseoCompiler();
  } catch (err) {
    fail(`Paseo compiler/evaluator threw: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }

  if (failures.length > 0) {
    console.error(`\nVerification failed with ${failures.length} error(s).`);
    process.exit(1);
  }

  console.log("\nAll Paseo plugin verification checks passed.");
}

await main();
