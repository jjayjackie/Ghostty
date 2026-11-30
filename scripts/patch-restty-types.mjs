#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();

const RESTTY_PANES_TYPES_REL = path.join("node_modules", "restty", "dist", "surface", "panes", "types.d.ts");
const BROKEN_PANES_IMPORT_RE = /(\b(?:from\s+|import\s*\(\s*)(["']))\.\.\/runtime\/core\/api(?:\.[cm]?[jt]s)?\2/g;
const RELATIVE_TS_SPECIFIER_RE =
  /(\b(?:from\s+|import\s+|import\s*\(\s*|require\s*\(\s*)(["']))(\.\.?\/[^"']+?)(?<!\.d)\.(?:ts|tsx)\2/g;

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
    return true;
  }
  return false;
}

function main() {
  let patchedCount = 0;

  // 1. Fix broken relative import in restty@0.3.0 dist/surface/panes/types.d.ts
  //    ("../runtime/core/api" -> "../../runtime/core/api").
  const panesTypesPath = path.join(ROOT, RESTTY_PANES_TYPES_REL);
  if (fs.existsSync(panesTypesPath)) {
    const changed = patchFile(panesTypesPath, (content) =>
      content.replace(BROKEN_PANES_IMPORT_RE, "$1../../runtime/core/api$2"),
    );
    if (changed) {
      patchedCount++;
      console.log(`Patched ${path.relative(ROOT, panesTypesPath)}`);
    }
  }

  // 2. Strip relative .ts/.tsx extensions from declaration files in restty and text-shaper
  //    so TypeScript's ts.resolveModuleName (used by Paseo's compileDirectoryPlugin) resolves
  //    them cleanly without allowImportingTsExtensions.
  const dtsDirs = [
    path.join(ROOT, "node_modules", "restty", "dist"),
    path.join(ROOT, "node_modules", "text-shaper", "dist"),
    path.join(ROOT, "node_modules", "restty", "node_modules", "text-shaper", "dist"),
  ];

  for (const dir of dtsDirs) {
    for (const filePath of collectDtsFiles(dir)) {
      const changed = patchFile(filePath, (content) =>
        content.replace(RELATIVE_TS_SPECIFIER_RE, "$1$3$2"),
      );
      if (changed) {
        patchedCount++;
        console.log(`Patched ${path.relative(ROOT, filePath)}`);
      }
    }
  }

  console.log(`patch-restty-types: completed (${patchedCount} file(s) updated).`);
}

main();
