import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

interface PluginManifest {
  id: string;
  name?: string;
  description?: string;
  translations?: Record<string, Record<string, unknown>>;
  icon?: string;
  media?: string[];
  requirements?: Record<string, unknown>;
  build?: string[][];
}

interface PackageJson {
  name: string;
  version: string;
  private: boolean;
  license: string;
  description: string;
  files: string[];
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
}

function readJson<T>(relativePath: string): T {
  const fullPath = path.join(ROOT, relativePath);
  return JSON.parse(fs.readFileSync(fullPath, "utf8")) as T;
}

function isSafeRelativeAssetPath(assetPath: string): boolean {
  return (
    assetPath.length > 0 &&
    assetPath === assetPath.trim() &&
    !assetPath.startsWith("/") &&
    !/[\\:?#\p{Cc}]/u.test(assetPath) &&
    !assetPath.split("/").includes("..") &&
    !assetPath.endsWith("/") &&
    assetPath.split("/").at(-1) !== "."
  );
}

function readPngInfo(relativePath: string): { width: number; height: number } {
  const fullPath = path.join(ROOT, relativePath);
  expect(fs.existsSync(fullPath), `${relativePath} exists`).toBe(true);
  const buf = fs.readFileSync(fullPath);
  expect(buf.length, `${relativePath} minimum PNG size`).toBeGreaterThanOrEqual(
    24,
  );
  expect(
    buf.subarray(0, 8).equals(PNG_SIGNATURE),
    `${relativePath} PNG signature`,
  ).toBe(true);
  expect(
    buf.toString("ascii", 12, 16),
    `${relativePath} IHDR chunk`,
  ).toBe("IHDR");
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function stripMarkdownCode(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]+`/g, "");
}

describe("paseo-plugin.json and package.json", () => {
  const manifest = readJson<PluginManifest>("paseo-plugin.json");
  const pkg = readJson<PackageJson>("package.json");

  it("validates Paseo manifest schema, strict requirements, and build argv", () => {
    expect(manifest.id).toMatch(/^[a-z][a-z0-9-]*$/);
    expect(manifest.id).toBe("ghostty-terminal");
    expect(manifest.name?.trim().length).toBeGreaterThan(0);
    expect(manifest.description?.trim().length).toBeGreaterThan(0);

    expect(manifest.requirements).toBeDefined();
    expect(Object.keys(manifest.requirements ?? {})).toEqual(["paseo"]);
    expect(manifest.requirements?.paseo).toBe(">=0.18.0");

    expect(typeof manifest.icon).toBe("string");
    expect(isSafeRelativeAssetPath(manifest.icon ?? "")).toBe(true);
    expect(manifest.icon).toMatch(/\.png$/i);

    expect(Array.isArray(manifest.media)).toBe(true);
    expect(manifest.media?.length).toBeGreaterThanOrEqual(1);
    for (const entry of manifest.media ?? []) {
      const isHttps = entry.startsWith("https://");
      expect(isHttps || isSafeRelativeAssetPath(entry)).toBe(true);
      expect(entry).toMatch(/\.(?:png|jpe?g|webp|gif|mp4|webm)$/i);
    }

    expect(Array.isArray(manifest.build)).toBe(true);
    expect(manifest.build?.length).toBeGreaterThanOrEqual(1);
    for (const argv of manifest.build ?? []) {
      expect(Array.isArray(argv)).toBe(true);
      expect(argv.length).toBeGreaterThanOrEqual(1);
      for (const arg of argv) {
        expect(typeof arg).toBe("string");
        expect(arg.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("validates manifest translations use canonical BCP-47 tags without en", () => {
    expect(manifest.translations).toBeDefined();
    const entries = Object.entries(manifest.translations ?? {});
    expect(entries.length).toBeGreaterThanOrEqual(1);
    expect(manifest.translations).not.toHaveProperty("en");

    for (const [locale, fields] of entries) {
      expect(Intl.getCanonicalLocales(locale)[0]).toBe(locale);
      const keys = Object.keys(fields);
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) {
        expect(["name", "description"]).toContain(key);
        const value = fields[key];
        expect(typeof value).toBe("string");
        expect((value as string).trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("keeps package.json metadata, files, and pinned deps synchronized", () => {
    expect(pkg.description).toBe(manifest.description);
    expect(pkg.private).toBe(false);
    expect(pkg.license).toBe("MIT");
    expect(pkg.dependencies.restty).toBe("0.3.0");
    expect(pkg.devDependencies["@getpaseo/plugin"]).toBe("0.18.2");
    expect(pkg.devDependencies["@getpaseo/server"]).toBe("0.18.2");

    for (const requiredFile of [
      "paseo-plugin.json",
      "OVERVIEW.md",
      "OVERVIEW.*.md",
      "README.md",
      "LICENSE",
      "assets/",
      "index.client.tsx",
      "index.server.ts",
      "client/",
      "server/",
      "shared/",
      "scripts/patch-restty-types.mjs",
    ]) {
      expect(pkg.files).toContain(requiredFile);
    }

    expect(pkg.scripts.typecheck).toBe("tsc --noEmit");
    expect(pkg.scripts.test).toBe("vitest run");
    expect(pkg.scripts["verify:paseo"]).toBeTruthy();
    expect(pkg.scripts["verify:assets"]).toBeTruthy();
  });
});

describe("OVERVIEW.md and OVERVIEW.zh-CN.md policy compliance", () => {
  for (const filename of ["OVERVIEW.md", "OVERVIEW.zh-CN.md"]) {
    it(`${filename} obeys Paseo overview rules`, () => {
      const fullPath = path.join(ROOT, filename);
      expect(fs.existsSync(fullPath), `${filename} exists`).toBe(true);
      const content = fs.readFileSync(fullPath, "utf8");
      expect(content.trim().length).toBeGreaterThan(100);

      // No install commands
      expect(content).not.toMatch(/\bpaseo\s+plugin\s+(?:add|install)\b/i);
      expect(content).not.toMatch(/\bnpm\s+(?:install|i)\b/i);
      expect(content).not.toMatch(/\b(?:pnpm|yarn|bun)\s+(?:add|install)\b/i);

      // No em dashes
      expect(content).not.toContain("\u2014");

      // No raw HTML tags outside code spans
      const prose = stripMarkdownCode(content);
      expect(prose).not.toMatch(/<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?\/?>/i);

      // Only https:// links and no relative URLs in Markdown links/images
      for (const match of prose.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s[^)]*)?\)/g)) {
        const url = match[1];
        expect(url, `HTTPS-only URL in ${filename}: ${url}`).toMatch(
          /^https:\/\//,
        );
      }
    });
  }
});

describe("assets PNG magic bytes and dimensions", () => {
  const manifest = readJson<PluginManifest>("paseo-plugin.json");

  it("validates icon PNG is square 1:1 between 256 and 1024 px", () => {
    const icon = manifest.icon;
    expect(icon).toBeDefined();
    const { width, height } = readPngInfo(icon as string);
    expect(width).toBe(height);
    expect(width).toBeGreaterThanOrEqual(256);
    expect(width).toBeLessThanOrEqual(1024);
  });

  it("validates media screenshots are widescreen PNGs >= 1024px wide", () => {
    const localMedia = (manifest.media ?? []).filter(
      (entry) => !entry.startsWith("https://"),
    );
    expect(localMedia.length).toBeGreaterThanOrEqual(1);

    for (const mediaPath of localMedia) {
      const { width, height } = readPngInfo(mediaPath);
      const aspectRatio = width / height;
      expect(width).toBeGreaterThanOrEqual(1024);
      expect(aspectRatio).toBeGreaterThanOrEqual(1.4);
      expect(aspectRatio).toBeLessThanOrEqual(1.9);
    }
  });
});
