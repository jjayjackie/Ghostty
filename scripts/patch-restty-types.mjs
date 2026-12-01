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

// Forward `hinting` option in text-shaper@0.1.28's `buildAtlas` (and restty's
// inlined `dist/chunk-*.js` and `dist/restty.esm.js` copies) down into
// `rasterizeGlyph` so `fontHinting: true` activates real TrueType grid-fitted
// hinting. Under `--strict` (`R4-L5`), EVERY targeted runtime file must be
// patched OR verified as already forwarding `hinting` (exit non-zero if 0
// sites matched!).
const BUILD_ATLAS_HINTING_RE =
  /(function\s+[A-Za-z0-9_$]+\s*\(\s*[A-Za-z0-9_$]+\s*,\s*[A-Za-z0-9_$]+\s*,\s*([A-Za-z0-9_$]+)\s*\)\s*\{\s*let\s*\{\s*fontSize\s*:[^}]*\bhintTarget\s*:\s*([A-Za-z0-9_$]+)\s*=\s*["']auto["']\s*\}\s*=\s*\2[\s\S]{0,320}?\{\s*padding\s*:\s*0\s*,\s*pixelMode\s*:\s*[A-Za-z0-9_$]+\s*,\s*)(hintTarget\s*:\s*\3\s*,\s*sizeMode\s*:\s*[A-Za-z0-9_$]+\s*\})/g;

const BUILD_ATLAS_ALREADY_HINTING_RE =
  /function\s+[A-Za-z0-9_$]+\s*\(\s*[A-Za-z0-9_$]+\s*,\s*[A-Za-z0-9_$]+\s*,\s*([A-Za-z0-9_$]+)\s*\)\s*\{\s*let\s*\{\s*fontSize\s*:[^}]*\bhintTarget\s*:\s*([A-Za-z0-9_$]+)\s*=\s*["']auto["']\s*\}\s*=\s*\1[\s\S]{0,360}?\{[^}]*\bhinting\s*:[^}]*\bhintTarget\s*:\s*\2[^}]*\}/;

function fail(message) {
  console.error(`patch-restty-types ERROR: ${message}`);
  process.exit(1);
}

function collectFilesBySuffix(dir, suffix) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesBySuffix(full, suffix));
    } else if (entry.isFile() && entry.name.endsWith(suffix)) {
      results.push(full);
    }
  }
  return results.sort();
}

function collectDtsFiles(dir) {
  return collectFilesBySuffix(dir, ".d.ts");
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

  // 3. Patch text-shaper@0.1.28 `buildAtlas` (and restty@0.3.0's inlined dist JS)
  //    to forward `options.hinting` into `rasterizeGlyph`.
  //    R4-L5: Under `--strict`, require EVERY targeted runtime file
  //    (`restty/dist/chunk-*.js`, `restty/dist/restty.esm.js`,
  //    `text-shaper/dist/index.js`) to be patched OR verified as already
  //    forwarding `hinting` (exit non-zero if 0 sites matched!).
  let hintingPatchedJs = 0;
  let hintingVerifiedJs = 0;
  const hintingHandledFiles = new Set();

  for (const dir of dtsDirs) {
    for (const filePath of collectFilesBySuffix(dir, ".js")) {
      const result = patchFile(filePath, (content) =>
        content.replace(
          BUILD_ATLAS_HINTING_RE,
          "$1hinting: Boolean($2?.hinting), $4",
        ),
      );
      if (result.changed) {
        hintingPatchedJs += 1;
        patchedCount += 1;
        hintingHandledFiles.add(filePath);
        console.log(
          `Patched buildAtlas hinting forwarding in ${path.relative(ROOT, filePath)}`,
        );
      } else if (BUILD_ATLAS_ALREADY_HINTING_RE.test(result.content)) {
        hintingVerifiedJs += 1;
        hintingHandledFiles.add(filePath);
      }
    }
  }

  if (STRICT) {
    const resttyDistDir = path.join(resttyDir, "dist");
    const resttyEsmFile = path.join(resttyDistDir, "restty.esm.js");
    const resttyChunkFiles = collectFilesBySuffix(resttyDistDir, ".js").filter(
      (filePath) =>
        path.dirname(filePath) === resttyDistDir &&
        /^chunk-.*\.js$/.test(path.basename(filePath)),
    );
    const textShaperIndexFiles = existingTextShaperDirs.map((dir) =>
      path.join(dir, "index.js"),
    );

    if (resttyChunkFiles.length === 0) {
      fail(
        "Expected at least one restty/dist/chunk-*.js runtime file during --strict buildAtlas hinting verification",
      );
    }

    const handledChunkFiles = resttyChunkFiles.filter((filePath) =>
      hintingHandledFiles.has(filePath),
    );
    if (handledChunkFiles.length === 0) {
      fail(
        "0 restty/dist/chunk-*.js runtime files matched buildAtlas hinting forwarding under --strict",
      );
    }

    // Any chunk file mentioning `hintTarget` or `rasterizeGlyph` must be patched/verified too.
    for (const chunkFile of resttyChunkFiles) {
      if (hintingHandledFiles.has(chunkFile)) {
        continue;
      }
      const chunkContent = fs.readFileSync(chunkFile, "utf8");
      if (/\bhintTarget\b/.test(chunkContent) && /\brasterizeGlyph\b/.test(chunkContent)) {
        fail(
          `${path.relative(ROOT, chunkFile)} contains buildAtlas/hintTarget but matched 0 hinting forwarding sites under --strict`,
        );
      }
    }

    const requiredTargets = [
      resttyEsmFile,
      ...textShaperIndexFiles,
    ];
    for (const targetFile of requiredTargets) {
      if (!fs.existsSync(targetFile)) {
        fail(
          `Missing expected runtime file for --strict buildAtlas hinting verification: ${path.relative(ROOT, targetFile)}`,
        );
      }
      if (!hintingHandledFiles.has(targetFile)) {
        fail(
          `${path.relative(ROOT, targetFile)} matched 0 buildAtlas hinting sites (neither patched nor already forwarding hinting) under --strict`,
        );
      }
    }

    if (hintingPatchedJs + hintingVerifiedJs === 0) {
      fail(
        "0 buildAtlas hinting sites matched across restty/text-shaper runtime files under --strict",
      );
    }
  }

  console.log(
    `patch-restty-types: completed (${patchedCount} file(s) updated, ${verifiedCount} declaration file(s) verified, ${hintingPatchedJs} buildAtlas hinting patch(es), ${hintingVerifiedJs} already verified, strict=${STRICT}).`,
  );
}

main();
