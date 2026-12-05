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

// restty@0.3.0's styled picker in the chunk and minified ESM builds.
// Reuse their WIDE_FONT_HINTS classifiers (fontMaxCellSpan2 and W4).
const CHUNK_STYLED_PICKER = [
  "    const pickWithStyle = (predicate, allowSequenceShapingFallback = false) => {",
  "      if (styleHintsEnabled) {",
  "        for (let i = 0;i < stylePredicates.length; i += 1) {",
  "          const stylePredicate = stylePredicates[i];",
  "          const styledIndex = pickFirstMatch((entry) => {",
  "            if (!stylePredicate(entry))",
  "              return false;",
  "            return predicate ? !!predicate(entry) : true;",
  "          }, allowSequenceShapingFallback);",
  "          if (styledIndex >= 0)",
  "            return styledIndex;",
  "        }",
  "      }",
  "      return pickFirstMatch(predicate, allowSequenceShapingFallback);",
  "    };",
].join("\n");
const CHUNK_STYLED_PICKER_PATCHED = CHUNK_STYLED_PICKER
  .replace(
    "      if (styleHintsEnabled) {",
    [
      "      const unstyledIndex = pickFirstMatch(predicate, allowSequenceShapingFallback);",
      "      if (styleHintsEnabled) {",
      "        const excludeWide = unstyledIndex >= 0 && fontMaxCellSpan2(fontState.fonts[unstyledIndex]) === 1;",
    ].join("\n"),
  )
  .replace("if (!stylePredicate(entry))", "if (!stylePredicate(entry) || (excludeWide && fontMaxCellSpan2(entry) > 1))")
  .replace("return pickFirstMatch(predicate, allowSequenceShapingFallback);", "return unstyledIndex;");

const ESM_STYLED_PICKER =
  "k=(S,F=!1)=>{if(y)for(let P=0;P<I.length;P+=1){let R=I[P],M=v((D)=>{if(!R(D))return!1;return S?!!S(D):!0},F);if(M>=0)return M}return v(S,F)}";
const ESM_STYLED_PICKER_PATCHED = ESM_STYLED_PICKER
  .replace("if(y)for", "const unstyledIndex=v(S,F);if(y){const excludeWide=unstyledIndex>=0&&W4(e.fonts[unstyledIndex])===1;for")
  .replace("if(!R(D))", "if(!R(D)||(excludeWide&&W4(D)>1))")
  .replace("return v(S,F)", "}return unstyledIndex");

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
// Matches BOTH minified `restty.esm.js` (`let{atlas:bx,colorGlyphs:ux,...}=m0;...`)
// AND pretty-printed `chunk-*.js` (`const atlas = built.atlas; const colorGlyphs = built.colorGlyphs; ...`
// or `const { atlas, colorGlyphs, ... } = built;`, `{ texture }` shorthand, etc.).
const WEBGL2_ATLAS_UPLOAD_RE =
  /(([A-Za-z0-9_$]+)\.texImage2D\(\s*\2\.TEXTURE_2D\s*,\s*0\s*,\s*\2\.RGBA\s*,\s*([A-Za-z0-9_$]+)\.bitmap\.width\s*,\s*\3\.bitmap\.rows\s*,\s*0\s*,\s*\2\.RGBA\s*,\s*\2\.UNSIGNED_BYTE\s*,\s*)(new\s+Uint8Array\(\s*[A-Za-z0-9_$]+\s*\)|[A-Za-z0-9_$]+)(\s*\))/g;

const WEBGL2_ATLAS_VERIFIED_RE =
  /([A-Za-z0-9_$]+)\.texImage2D\(\s*\1\.TEXTURE_2D\s*,\s*0\s*,\s*\1\.RGBA\s*,\s*([A-Za-z0-9_$]+)\.bitmap\.width\s*,\s*\2\.bitmap\.rows\s*,\s*0\s*,\s*\1\.RGBA\s*,\s*\1\.UNSIGNED_BYTE\s*,\s*\([A-Za-z0-9_$.]+\?\((?:new\s+Uint8Array\(\s*[A-Za-z0-9_$]+\s*\)|[A-Za-z0-9_$]+)\):Object\.assign\((?:new\s+Uint8Array\(\s*[A-Za-z0-9_$]+\s*\)|[A-Za-z0-9_$]+),\{\[Symbol\.for\("ghostty\.monoGlyphAtlasBytes"\)\]:!0\}\)\)\s*\)/;

const WEBGPU_ATLAS_UPLOAD_RE =
  /(([A-Za-z0-9_$]+)\s*=\s*([A-Za-z0-9_$]+)\.createTexture\(\s*\{\s*size\s*:\s*\[\s*([A-Za-z0-9_$]+)\.bitmap\.width\s*,\s*\4\.bitmap\.rows\s*,\s*1\s*\]\s*,\s*format\s*:\s*["']rgba8unorm["'][\s\S]{0,2000}?\3\.queue\.writeTexture\(\s*\{\s*(texture\s*:\s*\2|texture)\s*\}\s*,\s*)([A-Za-z0-9_$]+)(\s*,\s*\{\s*bytesPerRow\b)/g;

const WEBGPU_ATLAS_VERIFIED_RE =
  /([A-Za-z0-9_$]+)\s*=\s*([A-Za-z0-9_$]+)\.createTexture\(\s*\{\s*size\s*:\s*\[\s*([A-Za-z0-9_$]+)\.bitmap\.width\s*,\s*\3\.bitmap\.rows\s*,\s*1\s*\]\s*,\s*format\s*:\s*["']rgba8unorm["'][\s\S]{0,2000}?\2\.queue\.writeTexture\(\s*\{\s*(?:texture\s*:\s*\1|texture)\s*\}\s*,\s*\([A-Za-z0-9_$.]+\?([A-Za-z0-9_$]+):Object\.assign\(\4,\{\[Symbol\.for\("ghostty\.monoGlyphAtlasBytes"\)\]:!0\}\)\)\s*,\s*\{\s*bytesPerRow\b/;

function resolveColorGlyphsExpr(content, matchIndex, atlasVar) {
  const lookback = content.slice(Math.max(0, matchIndex - 900), matchIndex);
  let bestIndex = -1;
  let bestExpr = null;

  const consider = (re, extractExpr) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(lookback)) !== null) {
      if (m.index >= bestIndex) {
        bestIndex = m.index;
        bestExpr = extractExpr(m);
      }
    }
  };

  // 1. Separate local binding (`const colorGlyphs = built.colorGlyphs;`)
  consider(
    /(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*=\s*[A-Za-z0-9_$]+\.colorGlyphs\b/g,
    (m) => m[1],
  );
  // 2. Aliased destructuring (`let{atlas:bx,colorGlyphs:ux,...}=m0`)
  consider(
    /(?:const|let|var|,)\s*\{[^}]*\bcolorGlyphs\s*:\s*([A-Za-z0-9_$]+)\b[^}]*\}\s*=/g,
    (m) => m[1],
  );
  // 3. Shorthand destructuring (`const { atlas, colorGlyphs, ... } = built`)
  consider(
    /(?:const|let|var|,)\s*\{[^}]*\b(colorGlyphs)\b(?!\s*:)[^}]*\}\s*=/g,
    () => "colorGlyphs",
  );

  if (bestExpr) {
    return bestExpr;
  }

  // 4. Fallback when `const atlas = built.atlas;` is bound without a local `colorGlyphs`
  const atlasPropRe = new RegExp(
    `(?:const|let|var)\\s+${atlasVar.replace(/\$/g, "\\$")}\\s*=\\s*([A-Za-z0-9_$]+)\\.atlas\\b`,
    "g",
  );
  let atlasObj = null;
  let am;
  while ((am = atlasPropRe.exec(lookback)) !== null) {
    atlasObj = am[1];
  }
  if (atlasObj && /\b(?:preferNearest|colorGlyphs)\b/.test(lookback)) {
    return `${atlasObj}.colorGlyphs`;
  }
  return null;
}

const EXPECTED_BUILD_ATLAS_SITES_PER_TARGET = 1;
const EXPECTED_WEBGL2_ATLAS_SITES_PER_TARGET = 1;
const EXPECTED_WEBGPU_ATLAS_SITES_PER_TARGET = 1;

function countGlobalMatches(content, re) {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  const globalRe = new RegExp(re.source, flags);
  let count = 0;
  while (globalRe.exec(content) !== null) {
    count += 1;
  }
  return count;
}

function countRemainingUntaggedWebGl2Uploads(content) {
  return countGlobalMatches(content, WEBGL2_ATLAS_UPLOAD_RE);
}

function countRemainingUntaggedWebGpuUploads(content) {
  const globalRe = new RegExp(WEBGPU_ATLAS_UPLOAD_RE.source, "g");
  let count = 0;
  let m;
  while ((m = globalRe.exec(content)) !== null) {
    const match = m[0];
    const texVar = m[2];
    const texBinding = m[5];
    if (texBinding === "texture" && texVar !== "texture") {
      continue;
    }
    const firstCreateIdx = match.indexOf(".createTexture(");
    if (
      firstCreateIdx >= 0 &&
      match.slice(firstCreateIdx + 15).includes(".createTexture(")
    ) {
      continue;
    }
    count += 1;
  }
  return count;
}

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
  const atlasVerifiedCounts = new Map();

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
      const verifiedSiteCount = countGlobalMatches(
        result.content,
        BUILD_ATLAS_VERIFIED_RE,
      );
      atlasVerifiedCounts.set(filePath, verifiedSiteCount);
      if (result.changed) {
        atlasPatchedJs += 1;
        patchedCount += 1;
        if (verifiedSiteCount > 0) {
          atlasHandledFiles.add(filePath);
        }
        console.log(
          `Patched buildAtlas padding: 1 in ${path.relative(ROOT, filePath)} (sites=${verifiedSiteCount})`,
        );
      } else if (verifiedSiteCount > 0) {
        atlasVerifiedJs += 1;
        atlasHandledFiles.add(filePath);
      }
    }
  }

  // 4. R6-M15 / R7-L1: Tag monochrome glyph-atlas RGBA buffers at restty@0.3.0's
  //    WebGL2 and WebGPU upload sites via Symbol.for("ghostty.monoGlyphAtlasBytes")
  //    when `!colorGlyphs` so stem-contrast LUT never touches Kitty graphics, AND
  //    assert ZERO remaining untagged WebGL2/WebGPU glyph-atlas upload blocks!
  let monoAtlasTagPatchedJs = 0;
  let monoAtlasTagVerifiedJs = 0;
  const webglAtlasHandledFiles = new Set();
  const webgpuAtlasHandledFiles = new Set();
  const webglVerifiedCounts = new Map();
  const webgpuVerifiedCounts = new Map();

  const resttyDistDir = path.join(resttyDir, "dist");
  const resttyJsFiles = collectFilesBySuffix(resttyDistDir, ".js");
  for (const filePath of resttyJsFiles) {
    let glChanged = false;
    let gpuChanged = false;
    const result = patchFile(filePath, (content) => {
      let next = content.replace(
        WEBGL2_ATLAS_UPLOAD_RE,
        (match, prefix, _glVar, atlasVar, bytesExpr, closeParen, offset, fullStr) => {
          const colorExpr = resolveColorGlyphsExpr(fullStr, offset, atlasVar);
          if (!colorExpr) {
            return match;
          }
          glChanged = true;
          return `${prefix}(${colorExpr}?(${bytesExpr}):Object.assign(${bytesExpr},{[Symbol.for("ghostty.monoGlyphAtlasBytes")]:!0}))${closeParen}`;
        },
      );
      next = next.replace(
        WEBGPU_ATLAS_UPLOAD_RE,
        (
          match,
          prefix,
          texVar,
          _devVar,
          atlasVar,
          texBinding,
          dataVar,
          suffix,
          offset,
          fullStr,
        ) => {
          if (texBinding === "texture" && texVar !== "texture") {
            return match;
          }
          const firstCreateIdx = match.indexOf(".createTexture(");
          if (
            firstCreateIdx >= 0 &&
            match.slice(firstCreateIdx + 15).includes(".createTexture(")
          ) {
            return match;
          }
          const colorExpr = resolveColorGlyphsExpr(fullStr, offset, atlasVar);
          if (!colorExpr) {
            return match;
          }
          gpuChanged = true;
          return `${prefix}(${colorExpr}?${dataVar}:Object.assign(${dataVar},{[Symbol.for("ghostty.monoGlyphAtlasBytes")]:!0}))${suffix}`;
        },
      );
      return next;
    });

    const remainingUntaggedGl = countRemainingUntaggedWebGl2Uploads(
      result.content,
    );
    if (remainingUntaggedGl > 0) {
      fail(
        `${path.relative(ROOT, filePath)} still contains ${remainingUntaggedGl} untagged WebGL2 glyph-atlas upload block(s) after patching`,
      );
    }
    const remainingUntaggedGpu = countRemainingUntaggedWebGpuUploads(
      result.content,
    );
    if (remainingUntaggedGpu > 0) {
      fail(
        `${path.relative(ROOT, filePath)} still contains ${remainingUntaggedGpu} untagged WebGPU glyph-atlas upload block(s) after patching`,
      );
    }

    const glVerifiedCount = countGlobalMatches(
      result.content,
      WEBGL2_ATLAS_VERIFIED_RE,
    );
    const gpuVerifiedCount = countGlobalMatches(
      result.content,
      WEBGPU_ATLAS_VERIFIED_RE,
    );
    webglVerifiedCounts.set(filePath, glVerifiedCount);
    webgpuVerifiedCounts.set(filePath, gpuVerifiedCount);

    if (glVerifiedCount > 0) {
      webglAtlasHandledFiles.add(filePath);
    }
    if (gpuVerifiedCount > 0) {
      webgpuAtlasHandledFiles.add(filePath);
    }
    if (result.changed) {
      monoAtlasTagPatchedJs += 1;
      patchedCount += 1;
      console.log(
        `Patched mono glyph-atlas tagger in ${path.relative(ROOT, filePath)} (webgl2=${glChanged} [sites=${glVerifiedCount}], webgpu=${gpuChanged} [sites=${gpuVerifiedCount}])`,
      );
    } else if (
      webglAtlasHandledFiles.has(filePath) ||
      webgpuAtlasHandledFiles.has(filePath)
    ) {
      monoAtlasTagVerifiedJs += 1;
    }
  }

  // 5. Keep styled wide fonts from taking glyphs covered by the unstyled narrow font.
  const resttyEsmFile = path.join(resttyDistDir, "restty.esm.js");
  const resttyChunkFiles = resttyJsFiles.filter(
    (filePath) =>
      path.dirname(filePath) === resttyDistDir &&
      /^chunk-.*\.js$/.test(path.basename(filePath)),
  );
  let chunkStyledPickerCount = 0;
  for (const filePath of [...resttyChunkFiles, resttyEsmFile]) {
    const isEsm = filePath === resttyEsmFile;
    if (!fs.existsSync(filePath)) {
      if (STRICT) {
        fail("Missing restty/dist/restty.esm.js during --strict styled font picker verification");
      }
      continue;
    }
    const original = isEsm ? ESM_STYLED_PICKER : CHUNK_STYLED_PICKER;
    const patched = isEsm ? ESM_STYLED_PICKER_PATCHED : CHUNK_STYLED_PICKER_PATCHED;
    const result = patchFile(filePath, (content) => content.replaceAll(original, patched));
    const count = result.content.split(patched).length - 1;
    if (isEsm) {
      if (STRICT && count !== 1) {
        fail(`restty/dist/restty.esm.js matched ${count} patched styled font pickers (expected 1) under --strict`);
      }
    } else {
      chunkStyledPickerCount += count;
    }
    if (result.changed) {
      patchedCount += 1;
      console.log(`Patched styled font picker in ${path.relative(ROOT, filePath)}`);
    }
  }

  if (STRICT) {
    if (chunkStyledPickerCount !== 1) {
      fail(`restty/dist/chunk-*.js matched ${chunkStyledPickerCount} patched styled font pickers (expected 1) under --strict`);
    }
    const textShaperIndexFiles = existingTextShaperDirs.map((dir) =>
      path.join(dir, "index.js"),
    );

    if (resttyChunkFiles.length === 0) {
      fail(
        "Expected at least one restty/dist/chunk-*.js runtime file during --strict buildAtlas padding verification",
      );
    }

    let chunkBuildAtlasTotal = 0;
    let chunkWebGl2Total = 0;
    let chunkWebGpuTotal = 0;

    // R7-L1: Verify exact per-artifact site counts using global /g counts across
    // ALL restty/dist/chunk-*.js files!
    for (const chunkFile of resttyChunkFiles) {
      const chunkContent = fs.readFileSync(chunkFile, "utf8");
      const atlasCount = atlasVerifiedCounts.get(chunkFile) ?? 0;
      const glCount = webglVerifiedCounts.get(chunkFile) ?? 0;
      const gpuCount = webgpuVerifiedCounts.get(chunkFile) ?? 0;
      chunkBuildAtlasTotal += atlasCount;
      chunkWebGl2Total += glCount;
      chunkWebGpuTotal += gpuCount;

      if (
        /\bhintTarget\b/.test(chunkContent) &&
        /\brasterizeGlyph\b/.test(chunkContent) &&
        atlasCount !== EXPECTED_BUILD_ATLAS_SITES_PER_TARGET
      ) {
        fail(
          `${path.relative(ROOT, chunkFile)} contains buildAtlas/hintTarget and matched ${atlasCount} padding: 1 sites (expected ${EXPECTED_BUILD_ATLAS_SITES_PER_TARGET}) under --strict`,
        );
      }
      if (
        /\bpreferNearest\b/.test(chunkContent) &&
        /\bcolorGlyphs\b/.test(chunkContent) &&
        /\.texImage2D\(/.test(chunkContent) &&
        glCount !== EXPECTED_WEBGL2_ATLAS_SITES_PER_TARGET
      ) {
        fail(
          `${path.relative(ROOT, chunkFile)} contains WebGL2 glyph atlas upload and matched ${glCount} monoGlyphAtlasBytes tagger sites (expected ${EXPECTED_WEBGL2_ATLAS_SITES_PER_TARGET}) under --strict`,
        );
      }
      if (
        /\bpreferNearest\b/.test(chunkContent) &&
        /\bcolorGlyphs\b/.test(chunkContent) &&
        /\.queue\.writeTexture\(/.test(chunkContent) &&
        gpuCount !== EXPECTED_WEBGPU_ATLAS_SITES_PER_TARGET
      ) {
        fail(
          `${path.relative(ROOT, chunkFile)} contains WebGPU glyph atlas upload and matched ${gpuCount} monoGlyphAtlasBytes tagger sites (expected ${EXPECTED_WEBGPU_ATLAS_SITES_PER_TARGET}) under --strict`,
        );
      }
    }

    if (chunkBuildAtlasTotal !== EXPECTED_BUILD_ATLAS_SITES_PER_TARGET) {
      fail(
        `restty/dist/chunk-*.js runtime files matched ${chunkBuildAtlasTotal} buildAtlas padding: 1 sites (expected ${EXPECTED_BUILD_ATLAS_SITES_PER_TARGET}) under --strict`,
      );
    }
    if (chunkWebGl2Total !== EXPECTED_WEBGL2_ATLAS_SITES_PER_TARGET) {
      fail(
        `restty/dist/chunk-*.js runtime files matched ${chunkWebGl2Total} WebGL2 monoGlyphAtlasBytes tagger sites (expected ${EXPECTED_WEBGL2_ATLAS_SITES_PER_TARGET}) under --strict`,
      );
    }
    if (chunkWebGpuTotal !== EXPECTED_WEBGPU_ATLAS_SITES_PER_TARGET) {
      fail(
        `restty/dist/chunk-*.js runtime files matched ${chunkWebGpuTotal} WebGPU monoGlyphAtlasBytes tagger sites (expected ${EXPECTED_WEBGPU_ATLAS_SITES_PER_TARGET}) under --strict`,
      );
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
      const targetAtlasCount = atlasVerifiedCounts.get(targetFile) ?? 0;
      if (targetAtlasCount !== EXPECTED_BUILD_ATLAS_SITES_PER_TARGET) {
        fail(
          `${path.relative(ROOT, targetFile)} matched ${targetAtlasCount} buildAtlas padding: 1 sites (expected ${EXPECTED_BUILD_ATLAS_SITES_PER_TARGET}) under --strict`,
        );
      }
    }

    const esmGlCount = webglVerifiedCounts.get(resttyEsmFile) ?? 0;
    if (esmGlCount !== EXPECTED_WEBGL2_ATLAS_SITES_PER_TARGET) {
      fail(
        `${path.relative(ROOT, resttyEsmFile)} matched ${esmGlCount} WebGL2 monoGlyphAtlasBytes tagger sites (expected ${EXPECTED_WEBGL2_ATLAS_SITES_PER_TARGET}) under --strict`,
      );
    }
    const esmGpuCount = webgpuVerifiedCounts.get(resttyEsmFile) ?? 0;
    if (esmGpuCount !== EXPECTED_WEBGPU_ATLAS_SITES_PER_TARGET) {
      fail(
        `${path.relative(ROOT, resttyEsmFile)} matched ${esmGpuCount} WebGPU monoGlyphAtlasBytes tagger sites (expected ${EXPECTED_WEBGPU_ATLAS_SITES_PER_TARGET}) under --strict`,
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
