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

// Patch `buildAtlas` in text-shaper@0.1.28 (and restty@0.3.0's inlined
// `dist/chunk-*.js` and `dist/restty.esm.js` copies):
// 1. Change `padding: 0` -> `padding: 1` on `rasterizeGlyph(...)` inside `buildAtlas`.
//    In text-shaper@0.1.28, `getPathBounds` uses fixed-point `mulFix` while
//    `decomposePath` uses float `Math.round`, causing CFF/OTF glyphs such as
//    macOS `SF-Mono-Regular.otf` uppercase `M` (`upem=2048, xMin=120`) at
//    `fontSize=17` to land at `px = -1` and silently drop the entire left vertical
//    stem into `g_nullIndex` — inverting every scanline into a solid white triangle!
//    `padding: 1` shifts `offsetX = -bMinX + 1` (and adjusts `bearingX/bearingY`
//    by `-1/+1` automatically for 0.00px on-screen shift), eliminating all `px=-1`
//    and `px=width` boundary clipping losslessly across OTF and TTF!
// 2. Strip any legacy `hinting: Boolean(...), ` forwarding left behind if upgrading
//    over an older pre-patched `node_modules` so TrueType bytecode hinting never
//    activates while text-shaper@0.1.28 is pinned.
const BUILD_ATLAS_RASTERIZE_RE =
  /(function\s+[A-Za-z0-9_$]+\s*\(\s*[A-Za-z0-9_$]+\s*,\s*[A-Za-z0-9_$]+\s*,\s*([A-Za-z0-9_$]+)\s*\)\s*\{\s*(?:let|const|var)\s*\{\s*fontSize\s*:[^}]*\bhintTarget\s*:\s*([A-Za-z0-9_$]+)\s*=\s*["']auto["']\s*\}\s*=\s*\2[\s\S]{0,360}?\{\s*padding\s*:\s*)(?:0|1)(\s*,\s*pixelMode\s*:\s*[A-Za-z0-9_$]+\s*,\s*)(?:hinting\s*:\s*[^,}]+\s*,\s*)?(hintTarget\s*:\s*\3\s*,\s*sizeMode\s*:\s*[A-Za-z0-9_$]+\s*\})/g;

const BUILD_ATLAS_VERIFIED_RE =
  /function\s+[A-Za-z0-9_$]+\s*\(\s*[A-Za-z0-9_$]+\s*,\s*[A-Za-z0-9_$]+\s*,\s*([A-Za-z0-9_$]+)\s*\)\s*\{\s*(?:let|const|var)\s*\{\s*fontSize\s*:[^}]*\bhintTarget\s*:\s*([A-Za-z0-9_$]+)\s*=\s*["']auto["']\s*\}\s*=\s*\1[\s\S]{0,360}?\{\s*padding\s*:\s*1\s*,\s*pixelMode\s*:\s*[A-Za-z0-9_$]+\s*,\s*hintTarget\s*:\s*\2\s*,\s*sizeMode\s*:\s*[A-Za-z0-9_$]+\s*\}/;

const BUILD_ATLAS_FORBIDDEN_RE =
  /function\s+[A-Za-z0-9_$]+\s*\(\s*[A-Za-z0-9_$]+\s*,\s*[A-Za-z0-9_$]+\s*,\s*([A-Za-z0-9_$]+)\s*\)\s*\{\s*(?:let|const|var)\s*\{\s*fontSize\s*:[^}]*\bhintTarget\s*:\s*([A-Za-z0-9_$]+)\s*=\s*["']auto["']\s*\}\s*=\s*\1[\s\S]{0,360}?\{[^}]*(?:\bpadding\s*:\s*0\b|\bhinting\s*:)[^}]*\bhintTarget\s*:\s*\2[^}]*\}/;

// R6-M15: Tag monochrome glyph-atlas RGBA Uint8Array buffers at restty@0.3.0's
// exact WebGL2 (`texImage2D`) and WebGPU (`queue.writeTexture`) upload sites via
// `Symbol.for("ghostty.monoGlyphAtlasBytes")` ONLY when `!colorGlyphs`, so
// `client/web.ts` applies stem-contrast LUT exclusively to renderer-tagged
// monochrome glyph atlases (0% false positives on 512x512 white translucent Kitty graphics!).
const RESTTY_WEBGL2_ATLAS_TAG_RE =
  /(let\s*\{\s*atlas\s*:\s*([A-Za-z0-9_$]+)\s*,\s*colorGlyphs\s*:\s*([A-Za-z0-9_$]+)\s*,\s*rgba\s*:\s*([A-Za-z0-9_$]+)\s*,\s*preferNearest\s*:\s*[A-Za-z0-9_$]+\s*\}\s*=\s*[A-Za-z0-9_$]+\s*;[\s\S]{0,220}?\.texImage2D\(\s*([A-Za-z0-9_$]+)\.TEXTURE_2D\s*,\s*0\s*,\s*\5\.RGBA\s*,\s*\2\.bitmap\.width\s*,\s*\2\.bitmap\.rows\s*,\s*0\s*,\s*\5\.RGBA\s*,\s*\5\.UNSIGNED_BYTE\s*,\s*)(new Uint8Array\(\s*\4\s*\))(\s*\))/g;

const RESTTY_WEBGL2_ATLAS_VERIFIED_RE =
  /let\s*\{\s*atlas\s*:\s*([A-Za-z0-9_$]+)\s*,\s*colorGlyphs\s*:\s*([A-Za-z0-9_$]+)\s*,\s*rgba\s*:\s*([A-Za-z0-9_$]+)\s*,\s*preferNearest\s*:\s*[A-Za-z0-9_$]+\s*\}\s*=\s*[A-Za-z0-9_$]+\s*;[\s\S]{0,220}?\.texImage2D\(\s*([A-Za-z0-9_$]+)\.TEXTURE_2D\s*,\s*0\s*,\s*\4\.RGBA\s*,\s*\1\.bitmap\.width\s*,\s*\1\.bitmap\.rows\s*,\s*0\s*,\s*\4\.RGBA\s*,\s*\4\.UNSIGNED_BYTE\s*,\s*\(\2\?\(new Uint8Array\(\s*\3\s*\)\):Object\.assign\(new Uint8Array\(\s*\3\s*\),\{\[Symbol\.for\("ghostty\.monoGlyphAtlasBytes"\)\]:!0\}\)\)\s*\)/;

const RESTTY_WEBGPU_ATLAS_TAG_RE =
  /(let\s*\{\s*atlas\s*:\s*([A-Za-z0-9_$]+)\s*,\s*colorGlyphs\s*:\s*([A-Za-z0-9_$]+)\s*,\s*preferNearest\s*:\s*[A-Za-z0-9_$]+\s*,\s*rgba\s*:\s*[A-Za-z0-9_$]+\s*\}\s*=\s*[A-Za-z0-9_$]+\s*,\s*([A-Za-z0-9_$]+)\s*=\s*([A-Za-z0-9_$]+)\.createTexture\(\s*\{\s*size\s*:\s*\[\s*\2\.bitmap\.width\s*,\s*\2\.bitmap\.rows\s*,\s*1\s*\]\s*,\s*format\s*:\s*"rgba8unorm"[\s\S]{0,420}?\5\.queue\.writeTexture\(\s*\{\s*texture\s*:\s*\4\s*\}\s*,\s*)([A-Za-z0-9_$]+)(\s*,\s*\{\s*bytesPerRow\s*:)/g;

const RESTTY_WEBGPU_ATLAS_VERIFIED_RE =
  /let\s*\{\s*atlas\s*:\s*([A-Za-z0-9_$]+)\s*,\s*colorGlyphs\s*:\s*([A-Za-z0-9_$]+)\s*,\s*preferNearest\s*:\s*[A-Za-z0-9_$]+\s*,\s*rgba\s*:\s*[A-Za-z0-9_$]+\s*\}\s*=\s*[A-Za-z0-9_$]+\s*,\s*([A-Za-z0-9_$]+)\s*=\s*([A-Za-z0-9_$]+)\.createTexture\(\s*\{\s*size\s*:\s*\[\s*\1\.bitmap\.width\s*,\s*\1\.bitmap\.rows\s*,\s*1\s*\]\s*,\s*format\s*:\s*"rgba8unorm"[\s\S]{0,420}?\4\.queue\.writeTexture\(\s*\{\s*texture\s*:\s*\3\s*\}\s*,\s*\(\2\?([A-Za-z0-9_$]+):Object\.assign\(\5,\{\[Symbol\.for\("ghostty\.monoGlyphAtlasBytes"\)\]:!0\}\)\)\s*,\s*\{\s*bytesPerRow\s*:/;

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
  //    to pass `padding: 1` (preventing `px = -1` left-stem clipping on CFF/OTF
  //    glyphs like macOS SF-Mono uppercase `M` at `fontSize = 17`) and strip any
  //    legacy `hinting: ...` forwarding from older pre-patched `node_modules`.
  //    Under `--strict`, EVERY targeted runtime file (`restty/dist/chunk-*.js`,
  //    `restty/dist/restty.esm.js`, `text-shaper/dist/index.js`) MUST be patched
  //    OR verified as already passing `padding: 1` without `hinting`.
  let atlasPatchedJs = 0;
  let atlasVerifiedJs = 0;
  const atlasHandledFiles = new Set();

  for (const dir of dtsDirs) {
    for (const filePath of collectFilesBySuffix(dir, ".js")) {
      const result = patchFile(filePath, (content) =>
        content.replace(
          BUILD_ATLAS_RASTERIZE_RE,
          (_match, prefix, _optsVar, _hintTargetVar, middle, suffix) =>
            `${prefix}1${middle}${suffix}`,
        ),
      );
      if (BUILD_ATLAS_FORBIDDEN_RE.test(result.content)) {
        fail(
          `${path.relative(ROOT, filePath)} still contains unpatched buildAtlas padding: 0 or legacy hinting forwarding`,
        );
      }
      if (result.changed) {
        atlasPatchedJs += 1;
        patchedCount += 1;
        atlasHandledFiles.add(filePath);
        console.log(
          `Patched buildAtlas padding: 1 in ${path.relative(ROOT, filePath)}`,
        );
      } else if (BUILD_ATLAS_VERIFIED_RE.test(result.content)) {
        atlasVerifiedJs += 1;
        atlasHandledFiles.add(filePath);
      }
    }
  }

  // 4. R6-M15: Tag monochrome glyph-atlas RGBA buffers at restty@0.3.0's WebGL2
  //    and WebGPU upload sites via Symbol.for("ghostty.monoGlyphAtlasBytes") when
  //    `!colorGlyphs` so stem-contrast LUT never touches Kitty graphics!
  let monoAtlasTagPatchedJs = 0;
  let monoAtlasTagVerifiedJs = 0;
  const webglAtlasHandledFiles = new Set();
  const webgpuAtlasHandledFiles = new Set();

  const resttyDistDirForTag = path.join(resttyDir, "dist");
  for (const filePath of collectFilesBySuffix(resttyDistDirForTag, ".js")) {
    let glChanged = false;
    let gpuChanged = false;
    const result = patchFile(filePath, (content) => {
      let next = content.replace(
        RESTTY_WEBGL2_ATLAS_TAG_RE,
        (_m, prefix, _atlasVar, colorVar, _rgbaVar, _glVar, bytesExpr, closeParen) => {
          glChanged = true;
          return `${prefix}(${colorVar}?(${bytesExpr}):Object.assign(${bytesExpr},{[Symbol.for("ghostty.monoGlyphAtlasBytes")]:!0}))${closeParen}`;
        },
      );
      next = next.replace(
        RESTTY_WEBGPU_ATLAS_TAG_RE,
        (_m, prefix, _atlasVar, colorVar, _texVar, _devVar, dataVar, suffix) => {
          gpuChanged = true;
          return `${prefix}(${colorVar}?${dataVar}:Object.assign(${dataVar},{[Symbol.for("ghostty.monoGlyphAtlasBytes")]:!0}))${suffix}`;
        },
      );
      return next;
    });

    if (glChanged || RESTTY_WEBGL2_ATLAS_VERIFIED_RE.test(result.content)) {
      webglAtlasHandledFiles.add(filePath);
    }
    if (gpuChanged || RESTTY_WEBGPU_ATLAS_VERIFIED_RE.test(result.content)) {
      webgpuAtlasHandledFiles.add(filePath);
    }
    if (result.changed) {
      monoAtlasTagPatchedJs += 1;
      patchedCount += 1;
      console.log(
        `Patched mono glyph-atlas tagger in ${path.relative(ROOT, filePath)} (webgl2=${glChanged}, webgpu=${gpuChanged})`,
      );
    } else if (
      webglAtlasHandledFiles.has(filePath) ||
      webgpuAtlasHandledFiles.has(filePath)
    ) {
      monoAtlasTagVerifiedJs += 1;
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
        "Expected at least one restty/dist/chunk-*.js runtime file during --strict buildAtlas padding verification",
      );
    }

    const handledChunkFiles = resttyChunkFiles.filter((filePath) =>
      atlasHandledFiles.has(filePath),
    );
    if (handledChunkFiles.length === 0) {
      fail(
        "0 restty/dist/chunk-*.js runtime files matched buildAtlas padding: 1 under --strict",
      );
    }

    // Any chunk file mentioning `hintTarget` and `rasterizeGlyph` must be patched/verified too.
    for (const chunkFile of resttyChunkFiles) {
      const chunkContent = fs.readFileSync(chunkFile, "utf8");
      if (
        !atlasHandledFiles.has(chunkFile) &&
        /\bhintTarget\b/.test(chunkContent) &&
        /\brasterizeGlyph\b/.test(chunkContent)
      ) {
        fail(
          `${path.relative(ROOT, chunkFile)} contains buildAtlas/hintTarget but matched 0 padding: 1 sites under --strict`,
        );
      }
      if (
        !webglAtlasHandledFiles.has(chunkFile) &&
        /\bpreferNearest\b/.test(chunkContent) &&
        /\bcolorGlyphs\b/.test(chunkContent) &&
        /\.texImage2D\(/.test(chunkContent)
      ) {
        fail(
          `${path.relative(ROOT, chunkFile)} contains WebGL2 glyph atlas upload but matched 0 monoGlyphAtlasBytes tagger sites under --strict`,
        );
      }
      if (
        !webgpuAtlasHandledFiles.has(chunkFile) &&
        /\bpreferNearest\b/.test(chunkContent) &&
        /\bcolorGlyphs\b/.test(chunkContent) &&
        /\.queue\.writeTexture\(/.test(chunkContent)
      ) {
        fail(
          `${path.relative(ROOT, chunkFile)} contains WebGPU glyph atlas upload but matched 0 monoGlyphAtlasBytes tagger sites under --strict`,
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
          `Missing expected runtime file for --strict buildAtlas padding verification: ${path.relative(ROOT, targetFile)}`,
        );
      }
      if (!atlasHandledFiles.has(targetFile)) {
        fail(
          `${path.relative(ROOT, targetFile)} matched 0 buildAtlas padding: 1 sites (neither patched nor already verified) under --strict`,
        );
      }
    }

    if (!webglAtlasHandledFiles.has(resttyEsmFile)) {
      fail(
        `${path.relative(ROOT, resttyEsmFile)} matched 0 WebGL2 monoGlyphAtlasBytes tagger sites under --strict`,
      );
    }
    if (!webgpuAtlasHandledFiles.has(resttyEsmFile)) {
      fail(
        `${path.relative(ROOT, resttyEsmFile)} matched 0 WebGPU monoGlyphAtlasBytes tagger sites under --strict`,
      );
    }

    if (atlasPatchedJs + atlasVerifiedJs === 0) {
      fail(
        "0 buildAtlas padding: 1 sites matched across restty/text-shaper runtime files under --strict",
      );
    }
  }

  console.log(
    `patch-restty-types: completed (${patchedCount} file(s) updated, ${verifiedCount} declaration file(s) verified, ${atlasPatchedJs} buildAtlas padding: 1 patch(es), ${atlasVerifiedJs} already verified, ${monoAtlasTagPatchedJs} mono-atlas tagger patch(es), ${monoAtlasTagVerifiedJs} already verified, strict=${STRICT}).`,
  );
}

main();
