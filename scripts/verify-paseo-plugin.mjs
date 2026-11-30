#!/usr/bin/env node

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PASEO_VERSION = "0.18.2";
const EXPECTED_PLUGIN_ID = "ghostty-terminal";
const RELAY_CAP_BYTES = 32 * 1024 * 1024;
const CLIENT_BUNDLE_BUDGET_BYTES = 24 * 1024 * 1024;
const RUNTIME_SMOKE_TIMEOUT_MS = 10_000;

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

async function runLiveBinaryPtySmoke(serverEntryFn) {
  if (process.platform === "win32") {
    pass("Runtime PTY smoke skipped on win32");
    return;
  }

  const handlers = new Map();
  let registeredSettingsId = null;

  const mockSettings = {
    renderer: "auto",
    themeMode: "paseo",
    builtinTheme: "TokyoNight",
    customThemeText: "",
    fontFamily: "JetBrains Mono",
    fontSize: 14,
    customFontPath: "",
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

  const abortController = new AbortController();
  let createdSessionId = null;

  try {
    if (registeredSettingsId !== "ghostty_terminal_settings") {
      throw new Error(`Expected registered settings id "ghostty_terminal_settings", got "${registeredSettingsId}"`);
    }

    const createEntry = handlers.get("ghostty.session.create");
    const outputEntry = handlers.get("ghostty.session.output");
    const writeEntry = handlers.get("ghostty.session.write");
    const closeEntry = handlers.get("ghostty.session.close");

    if (!createEntry || !outputEntry || !writeEntry || !closeEntry) {
      throw new Error("Compiled serverBundle is missing required session RPC/subscription handlers");
    }

    const createInput = createEntry.contract.input.parse({
      workspaceId: "ws-ci-smoke",
      cols: 80,
      rows: 24,
    });
    const created = await createEntry.handler(createInput, { paseo: mockPaseo });
    const parsedCreated = createEntry.contract.output.parse(created);
    createdSessionId = parsedCreated.sessionId;

    const decoder = new TextDecoder("utf-8", { fatal: false });
    let receivedText = "";
    let binaryChunkCount = 0;
    let totalBytes = 0;
    let resolveMarker;
    let rejectMarker;
    const markerSeen = new Promise((resolve, reject) => {
      resolveMarker = resolve;
      rejectMarker = reject;
    });

    const timeout = setTimeout(() => {
      rejectMarker(
        new Error(
          `Timed out after ${RUNTIME_SMOKE_TIMEOUT_MS}ms waiting for executed PTY marker "paseo-ci-ok" (chunks=${binaryChunkCount}, bytes=${totalBytes}, captured=${JSON.stringify(receivedText.slice(-240))})`,
        ),
      );
    }, RUNTIME_SMOKE_TIMEOUT_MS);

    try {
      const subInput = outputEntry.contract.input.parse({
        sessionId: createdSessionId,
        fromOffset: 0,
      });

      const subResult = outputEntry.handler(subInput, {
        paseo: mockPaseo,
        signal: abortController.signal,
        async push(chunk) {
          if (!(chunk instanceof Uint8Array)) {
            throw new Error(`Expected top-level Uint8Array output frame, got ${Object.prototype.toString.call(chunk)}`);
          }
          outputEntry.contract.event.parse(chunk);
          binaryChunkCount += 1;
          totalBytes += chunk.byteLength;
          receivedText += decoder.decode(chunk, { stream: true });
          if (receivedText.includes("paseo-ci-ok")) {
            resolveMarker();
          }
        },
      });

      if (subResult && typeof subResult.then === "function") {
        subResult.catch((err) => {
          if (!abortController.signal.aborted) {
            rejectMarker(err);
          }
        });
      }

      // Split the marker across printf arguments so TTY echo cannot satisfy the check;
      // only real shell execution produces "paseo-ci-ok".
      const writeInput = writeEntry.contract.input.parse({
        sessionId: createdSessionId,
        data: "printf '%s-%s\\n' paseo ci-ok\n",
      });
      const writeResult = writeEntry.contract.output.parse(
        await writeEntry.handler(writeInput, { paseo: mockPaseo }),
      );
      if (!writeResult.ok) {
        throw new Error(`writeInputRpc returned ok=false (error=${writeResult.error})`);
      }

      await markerSeen;
    } finally {
      clearTimeout(timeout);
    }

    abortController.abort();
    const closeInput = closeEntry.contract.input.parse({ sessionId: createdSessionId });
    const closeResult = closeEntry.contract.output.parse(
      await closeEntry.handler(closeInput, { paseo: mockPaseo }),
    );
    if (!closeResult.ok) {
      throw new Error("closeSessionRpc returned ok=false");
    }
    createdSessionId = null;

    pass(
      `Runtime smoke round-trip passed (${parsedCreated.backend}, ${binaryChunkCount} binary Uint8Array chunk(s), ${totalBytes} bytes, verified executed marker "paseo-ci-ok")`,
    );
  } finally {
    abortController.abort();
    if (createdSessionId) {
      const closeEntry = handlers.get("ghostty.session.close");
      if (closeEntry) {
        try {
          await closeEntry.handler({ sessionId: createdSessionId }, { paseo: mockPaseo });
        } catch {
          // Best-effort close before cleanup
        }
      }
    }
    await cleanup();
  }
}

async function verifyPaseoCompiler() {
  const req = createRequire(import.meta.url);
  const serverEntry = req.resolve("@getpaseo/server");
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
        await runLiveBinaryPtySmoke(serverEntryFn);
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
