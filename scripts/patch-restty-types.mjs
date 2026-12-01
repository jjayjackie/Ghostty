#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const STRICT = process.argv.includes("--strict");

const RESTTY_DIR_REL = path.join("node_modules", "restty");
const RESTTY_PANES_TYPES_REL = path.join(RESTTY_DIR_REL, "dist", "surface", "panes", "types.d.ts");

const BROKEN_PANES_IMPORT_RE =
  /(\b(?:from\s+|import\s*\(\s*)(["']))\.\.\/runtime\/core\/api(?:\.[cm]?[jt]s)?\2/g;
const BROKEN_PANES_IMPORT_CHECK_RE =
  /\b(?:from\s+|import\s*\(\s*)["']\.\.\/runtime\/core\/api(?:\.[cm]?[jt]s)?["']/;
const FIXED_PANES_IMPORT_CHECK_RE =
  /\b(?:from\s+|import\s*\(\s*)["']\.\.\/\.\.\/runtime\/core\/api["']/;

const RELATIVE_TS_SPECIFIER_RE =
  /(\b(?:from\s+|import\s+|import\s*\(\s*|require\s*\(\s*)(["']))(\.\.?\/[^"']+?)(?<!\.d)\.(?:ts|tsx)\2/g;
const RELATIVE_TS_SPECIFIER_CHECK_RE =
  /\b(?:from\s+|import\s+|import\s*\(\s*|require\s*\(\s*)["']\.\.?\/[^"']+?(?<!\.d)\.(?:ts|tsx)["']/;

function fail(message) {
  console.error(`patch-restty-types ERROR: ${message}`);
  process.exit(1);
}

function collectDtsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectDtsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".d.ts")) {
      results.push(full);
    }
  }
  return results.sort();
}

function patchFile(filePath, transform) {
  const original = fs.readFileSync(filePath, "utf8");
  const updated = transform(original);
  if (updated !== original) {
    fs.writeFileSync(filePath, updated, "utf8");
    return { changed: true, content: updated };
  }
  return { changed: false, content: original };
}

function main() {
  const resttyDir = path.join(ROOT, RESTTY_DIR_REL);
  if (!fs.existsSync(resttyDir)) {
    fail(`Missing required dependency directory: ${RESTTY_DIR_REL}. Run npm ci first.`);
  }

  let patchedCount = 0;
  let verifiedCount = 0;

  // 1. Fix broken relative import in restty@0.3.0 dist/surface/panes/types.d.ts
  //    ("../runtime/core/api" -> "../../runtime/core/api").
  const panesTypesPath = path.join(ROOT, RESTTY_PANES_TYPES_REL);
  if (!fs.existsSync(panesTypesPath)) {
    fail(`Missing expected declaration file: ${RESTTY_PANES_TYPES_REL}`);
  }

  const panesResult = patchFile(panesTypesPath, (content) =>
    content.replace(BROKEN_PANES_IMPORT_RE, "$1../../runtime/core/api$2"),
  );
  if (panesResult.changed) {
    patchedCount += 1;
    console.log(`Patched ${path.relative(ROOT, panesTypesPath)}`);
  }

  if (BROKEN_PANES_IMPORT_CHECK_RE.test(panesResult.content)) {
    fail(`${RESTTY_PANES_TYPES_REL} still contains broken "../runtime/core/api" import after patching`);
  }
  if (!FIXED_PANES_IMPORT_CHECK_RE.test(panesResult.content)) {
    fail(`${RESTTY_PANES_TYPES_REL} does not contain expected "../../runtime/core/api" import`);
  }

  // 2. Strip relative .ts/.tsx extensions from declaration files in restty and text-shaper
  //    so TypeScript's ts.resolveModuleName (used by Paseo's compileDirectoryPlugin) resolves
  //    them cleanly without allowImportingTsExtensions.
  //
  //    NOTE: Intentionally do NOT patch `buildAtlas` in restty/text-shaper runtime JS to
  //    forward `options.hinting` into `rasterizeGlyph`. text-shaper@0.1.28's JS TrueType
  //    bytecode hinting VM misprojects diagonal-stem SDPVTL/SPVTL/MIRP instructions on
  //    uppercase `M` (filling its inner V counter with an inverted white triangle). Leaving
  //    runtime JS untouched guarantees bytecode hinting never activates even for users who
  //    previously persisted `fontHinting: true`, while our 4-stage crispness pipeline
  //    (integer-advance NEAREST snapping, 1:1 physical-pixel snapping, mono-glyph stem
  //    contrast LUT, and WebGPU linear alpha blending) keeps all glyphs sharp cleanly.
  const textShaperCandidates = [
    path.join(ROOT, "node_modules", "text-shaper", "dist"),
    path.join(ROOT, "node_modules", "restty", "node_modules", "text-shaper", "dist"),
  ];
  const existingTextShaperDirs = textShaperCandidates.filter((dir) => fs.existsSync(dir));

  if (existingTextShaperDirs.length === 0) {
    fail("Missing text-shaper/dist declaration directory under node_modules");
  }

  const dtsDirs = [path.join(resttyDir, "dist"), ...existingTextShaperDirs];
  let textShaperDtsCount = 0;

  for (const dir of dtsDirs) {
    const isTextShaper = existingTextShaperDirs.includes(dir);
    for (const filePath of collectDtsFiles(dir)) {
      const result = patchFile(filePath, (content) =>
        content.replace(RELATIVE_TS_SPECIFIER_RE, "$1$3$2"),
      );
      verifiedCount += 1;
      if (isTextShaper) {
        textShaperDtsCount += 1;
      }
      if (result.changed) {
        patchedCount += 1;
        console.log(`Patched ${path.relative(ROOT, filePath)}`);
      }
      if (RELATIVE_TS_SPECIFIER_CHECK_RE.test(result.content)) {
        fail(`${path.relative(ROOT, filePath)} still contains relative .ts/.tsx specifier after patching`);
      }
    }
  }

  if (STRICT && textShaperDtsCount === 0) {
    fail("Expected at least one .d.ts file in text-shaper/dist during --strict verification");
  }

  console.log(
    `patch-restty-types: completed (${patchedCount} file(s) updated, ${verifiedCount} declaration file(s) verified, strict=${STRICT}).`,
  );
}

main();
