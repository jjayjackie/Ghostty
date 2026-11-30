#!/usr/bin/env node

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
  if (frameLength === 0) {
    if (frame.isReplayEnd && frameStart === safeApplied) {
      return {
        kind: "apply",
        bytes: new Uint8Array(0),
        nextOffset: safeApplied,
        isReplay: frame.isReplay,
        isReplayEnd: true,
      };
    }
    return { kind: "duplicate" };
  }
  if (frameEnd <= safeApplied) {
    if (frame.isReplayEnd && frameEnd === safeApplied) {
      return {
        kind: "apply",
        bytes: new Uint8Array(0),
        nextOffset: safeApplied,
        isReplay: frame.isReplay,
        isReplayEnd: true,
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
    };
  }
  return {
    kind: "apply",
    bytes: frame.payload,
    nextOffset: frameEnd,
    isReplay: frame.isReplay,
    isReplayEnd: frame.isReplayEnd,
  };
}

function bytesEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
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

function verifyOverviewFile(relPath) {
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
    let validHttps = false;
    try {
      const parsed = new URL(firstToken);
      validHttps = parsed.protocol === "https:";
    } catch {
      validHttps = false;
    }
    if (!validHttps) {
      fail(`${relPath}:${lineNumberAt(prose, match.index)} has non-HTTPS or relative link target "${firstToken}"`);
      issues++;
    }
  }

  const refLinkRegex = /^\s*\[[^\]]+\]:\s*(\S+)/gm;
  for (const match of prose.matchAll(refLinkRegex)) {
    const target = match[1].trim().replace(/^<|>$/g, "");
    let validHttps = false;
    try {
      const parsed = new URL(target);
      validHttps = parsed.protocol === "https:";
    } catch {
      validHttps = false;
    }
    if (!validHttps) {
      fail(`${relPath}:${lineNumberAt(prose, match.index)} has non-HTTPS or relative reference link "${target}"`);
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
  };

  const mockPaseo = {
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
    let sawReplayEnd = false;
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
        outputEntry.contract.input.parse({ sessionId: created.sessionId, fromOffset: 0 }),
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
              if (reconciled.isReplayEnd) {
                sawReplayEnd = true;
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

    if (!sawReplayEnd || appliedOffset <= 0) {
      throw new Error(`Expected replay boundary and >0 applied bytes (sawReplayEnd=${sawReplayEnd}, appliedOffset=${appliedOffset})`);
    }
    sub1Abort.abort();

    pass(
      `Paseo binary Event + GTF\\x01 PTY round-trip passed (${created.backend}, ${framedEventCount} framed chunk(s), ${appliedOffset} payload bytes, marker "paseo-ci-ok")`,
    );

    // 3. Transparent reconnect deduplication: resubscribe at fromOffset=0 against appliedOffset.
    const sub2Abort = trackAbort();
    const preReconnectOffset = appliedOffset;
    let reconnectOffset = preReconnectOffset;
    let droppedOverlapBytes = 0;
    let sawReconnectReplayEnd = false;
    let reconnectLiveText = "";
    const decoder2 = new TextDecoder("utf-8", { fatal: false });
    let resolveReconnect;
    let rejectReconnect;
    const reconnectMarkerSeen = new Promise((resolve, reject) => {
      resolveReconnect = resolve;
      rejectReconnect = reject;
    });

    const timeout2 = setTimeout(() => {
      rejectReconnect(
        new Error(
          `Timed out waiting for reconnect marker "paseo-reconnect-ok" (droppedOverlapBytes=${droppedOverlapBytes}/${preReconnectOffset}, sawReplayEnd=${sawReconnectReplayEnd}, liveTail=${JSON.stringify(reconnectLiveText.slice(-160))})`,
        ),
      );
    }, RUNTIME_SMOKE_TIMEOUT_MS);

    try {
      const sub2Result = outputEntry.handler(
        outputEntry.contract.input.parse({ sessionId: created.sessionId, fromOffset: 0 }),
        {
          paseo: mockPaseo,
          signal: sub2Abort.signal,
          async push(rawFrame) {
            const gtf = decodeStreamFrame(rawFrame);
            if (!gtf) {
              throw new Error("Invalid GTF\\x01 frame during reconnect deduplication test");
            }
            const beforeOffset = reconnectOffset;
            const reconciled = reconcileStreamFrame(beforeOffset, gtf);
            if (reconciled.kind === "gap") {
              throw new Error(
                `Unexpected stream gap during reconnect: expected=${reconciled.expectedOffset}, actual=${reconciled.actualOffset}`,
              );
            }
            if (reconciled.kind === "duplicate") {
              droppedOverlapBytes += gtf.payload.byteLength;
              return;
            }
            if (gtf.offset < beforeOffset && gtf.payload.byteLength > 0) {
              droppedOverlapBytes += gtf.payload.byteLength - reconciled.bytes.byteLength;
            }
            reconnectOffset = reconciled.nextOffset;
            if (reconciled.isReplayEnd) {
              sawReconnectReplayEnd = true;
            }
            if (reconciled.bytes.byteLength > 0) {
              reconnectLiveText += decoder2.decode(reconciled.bytes, { stream: true });
              if (reconnectLiveText.includes("paseo-reconnect-ok")) {
                resolveReconnect();
              }
            }
          },
        },
      );
      if (sub2Result && typeof sub2Result.then === "function") {
        sub2Result.catch((err) => {
          if (!sub2Abort.signal.aborted) rejectReconnect(err);
        });
      }

      const write2 = writeEntry.contract.output.parse(
        await writeEntry.handler(
          writeEntry.contract.input.parse({
            sessionId: created.sessionId,
            data: "printf '%s-%s\\n' paseo reconnect-ok\n",
          }),
          { paseo: mockPaseo },
        ),
      );
      if (!write2.ok) {
        throw new Error(`writeInputRpc during reconnect failed: ${write2.error}`);
      }

      await reconnectMarkerSeen;
    } finally {
      clearTimeout(timeout2);
    }

    if (droppedOverlapBytes !== preReconnectOffset || !sawReconnectReplayEnd) {
      throw new Error(
        `Reconnect deduplication assertion failed (droppedOverlapBytes=${droppedOverlapBytes}, expected=${preReconnectOffset}, sawReconnectReplayEnd=${sawReconnectReplayEnd})`,
      );
    }
    sub2Abort.abort();

    pass(
      `Transparent reconnect deduplication verified (${droppedOverlapBytes}/${preReconnectOffset} prior bytes deduplicated, 0 duplicate bytes applied, live continuation ok)`,
    );

    // 4. Multi-viewer overflow isolation: stalled slow viewer rejects with ERR_BACKPRESSURE_OVERFLOW
    //    while fast viewer continues cleanly and sessionStatusSub receives ZERO error events.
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

    let fastOffset = reconnectOffset;
    let fastBytesReceived = 0;
    let fastTail = "";
    const fastDecoder = new TextDecoder("utf-8", { fatal: false });
    let resolveFastDone;
    let rejectFastDone;
    const fastDone = new Promise((resolve, reject) => {
      resolveFastDone = resolve;
      rejectFastDone = reject;
    });

    const fastResult = outputEntry.handler(
      outputEntry.contract.input.parse({ sessionId: created.sessionId, fromOffset: fastOffset }),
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
            if (reconciled.bytes.byteLength > 0) {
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

    // Slow viewer blocks indefinitely on its first push until slowAbort fires.
    let resolveSlowRejected;
    const slowRejected = new Promise((resolve) => {
      resolveSlowRejected = resolve;
    });
    const slowResult = outputEntry.handler(
      outputEntry.contract.input.parse({ sessionId: created.sessionId, fromOffset: fastOffset }),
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

    statusAbort.abort();
    fastAbort.abort();
    slowAbort.abort();

    pass(
      `Multi-viewer overflow isolation verified (slow rejected with "${slowOutcome.message}", fast received ${fastBytesReceived} uninterrupted bytes + "fast-viewer-alive", 0 status errors broadcast)`,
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
        await runLiveBinaryPtySmoke(serverEntryFn, protocolBinary);
      }
    }
  }
}

async function main() {
  console.log(`=== Paseo Ghostty Terminal Plugin Verification (target=${TARGET_DIR}) ===`);

  verifyMetadataConsistency();
  verifyClientStaticAudit();
  verifyOverviewFile("OVERVIEW.md");
  verifyOverviewFile("OVERVIEW.zh-CN.md");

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
