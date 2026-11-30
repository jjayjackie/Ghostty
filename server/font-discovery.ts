import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FontDescriptor, FontKind } from "../shared/contracts";

export const ALLOWED_FONT_EXTENSIONS: ReadonlySet<string> = new Set([".ttf", ".otf", ".ttc"]);
export const MAX_FONT_FILE_BYTES = 24 * 1024 * 1024; // 24 MiB (below Paseo's 32 MiB Relay cap)
const DEFAULT_MAX_SCAN_DEPTH = 4;
const DEFAULT_MAX_SCANNED_FILES = 4000;
const DEFAULT_MAX_ALLOWLIST_ENTRIES = 256;
const FORBIDDEN_PATH_CHAR_PATTERN = /[\0\r\n]/;
const OPAQUE_FONT_ID_PATTERN = /^[a-f0-9]{24}$/;

export interface FontDiscoveryOptions {
  fontDirs?: readonly string[];
  platform?: NodeJS.Platform;
  homeDir?: string;
  maxFontBytes?: number;
  maxScanDepth?: number;
  maxScannedFiles?: number;
  maxAllowlistEntries?: number;
}

export interface ListFontsOptions {
  preferredFamily?: string;
  customFontPath?: string;
}

export interface ValidatedFontFile {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly normalizedName: string;
  readonly extension: string;
  readonly bytes: number;
}

interface RegisteredFont {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly kind: FontKind;
  readonly bytes: number;
}

const PRIMARY_FAMILY_PRIORITIES: readonly string[] = [
  "jetbrainsmono",
  "sfmono",
  "menlo",
  "monaco",
  "firacode",
  "cascadiacode",
  "cascadiamono",
  "caskaydiacove",
  "caskaydiamono",
  "hack",
  "meslo",
  "iosevka",
  "sourcecodepro",
  "ibmplexmono",
  "ubuntumono",
  "dejavusansmono",
  "liberationmono",
  "notosansmono",
  "inconsolata",
  "robotomono",
  "couriernew",
  "andalemono",
];

const SYMBOL_FAMILY_PRIORITIES: readonly string[] = [
  "symbolsnerdfontmono",
  "symbolsnerdfont",
  "nerdfontsymbols",
  "nerdfontmono",
  "nerdfont",
  "applesymbols",
  "notosanssymbols2",
  "notosanssymbols",
  "symbola",
  "dejavusans",
];

const CJK_FAMILY_PRIORITIES: readonly string[] = [
  "pingfang",
  "hiraginosansgb",
  "hiraginosans",
  "hiraginokakugothic",
  "hiragino",
  "notosanscjksc",
  "notosanscjk",
  "notosansmonocjk",
  "notosanssc",
  "sourcehansans",
  "sarasagothic",
  "sarasamono",
  "wenquanyi",
  "stheiti",
  "songti",
  "arialunicode",
];

const EMOJI_FAMILY_PRIORITIES: readonly string[] = [
  "applecoloremoji",
  "notocoloremoji",
  "twemojicolor",
  "twemoji",
  "joypixels",
  "openmoji",
  "segoeuiemoji",
];

const ICON_ONLY_EXCLUSIONS: readonly string[] = [
  "symbolsnerdfont",
  "nerdfontsymbols",
  "applesymbols",
  "notosanssymbols",
  "coloremoji",
  "twemoji",
  "openmoji",
];

export function normalizeFontToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function getDefaultFontDirectories(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string[] {
  if (platform === "darwin") {
    return [
      path.join(homeDir, "Library", "Fonts"),
      "/Library/Fonts",
      "/System/Library/Fonts",
      "/System/Library/Fonts/Supplemental",
    ];
  }

  if (platform === "win32") {
    const winDir = process.env.WINDIR ?? "C:\\Windows";
    return [
      path.join(homeDir, "AppData", "Local", "Microsoft", "Windows", "Fonts"),
      path.join(winDir, "Fonts"),
    ];
  }

  return [
    path.join(homeDir, ".local", "share", "fonts"),
    path.join(homeDir, ".fonts"),
    "/usr/local/share/fonts",
    "/usr/share/fonts",
  ];
}

function createOpaqueFontId(canonicalPath: string): string {
  return crypto.createHash("sha256").update(canonicalPath, "utf8").digest("hex").slice(0, 24);
}

function computeStyleScore(normalizedName: string, extension: string): number {
  let score = 0;

  const hasItalic =
    normalizedName.includes("italic") || normalizedName.includes("oblique");
  const hasHeavyWeight =
    normalizedName.includes("bold") ||
    normalizedName.includes("black") ||
    normalizedName.includes("heavy") ||
    normalizedName.includes("semibold") ||
    normalizedName.includes("demibold") ||
    normalizedName.includes("extrabold");
  const hasLightOrCondensed =
    normalizedName.includes("thin") ||
    normalizedName.includes("extralight") ||
    normalizedName.includes("ultralight") ||
    normalizedName.includes("light") ||
    normalizedName.includes("condensed") ||
    normalizedName.includes("narrow");

  if (!hasItalic && !hasHeavyWeight && !hasLightOrCondensed) {
    score += 20;
  }
  if (
    normalizedName.includes("regular") ||
    normalizedName.includes("book") ||
    normalizedName.includes("roman")
  ) {
    score += 18;
  } else if (normalizedName.includes("medium") && !hasItalic) {
    score += 8;
  }

  if (hasItalic) score -= 50;
  if (hasHeavyWeight) score -= 35;
  if (hasLightOrCondensed) score -= 18;

  // Prefer standalone TTF/OTF over TTC collections when otherwise tied
  if (extension === ".ttf" || extension === ".otf") {
    score += 4;
  }

  return score;
}

function isIconOrEmojiOnly(normalizedName: string): boolean {
  return ICON_ONLY_EXCLUSIONS.some((token) => normalizedName.includes(token));
}

function scorePriorityMatch(
  candidate: ValidatedFontFile,
  priorities: readonly string[],
): number | null {
  for (let i = 0; i < priorities.length; i++) {
    const token = priorities[i];
    if (candidate.normalizedName.includes(token)) {
      const rankScore = (priorities.length - i) * 1000;
      const prefixBonus = candidate.normalizedName.startsWith(token) ? 150 : 0;
      return rankScore + prefixBonus + computeStyleScore(candidate.normalizedName, candidate.extension);
    }
  }
  return null;
}

function selectBestCandidate(
  candidates: readonly ValidatedFontFile[],
  excludedPaths: ReadonlySet<string>,
  scorer: (candidate: ValidatedFontFile) => number | null,
): ValidatedFontFile | null {
  let best: ValidatedFontFile | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const candidate of candidates) {
    if (excludedPaths.has(candidate.path)) continue;
    const score = scorer(candidate);
    if (score === null) continue;
    if (
      score > bestScore ||
      (score === bestScore && best !== null && candidate.name.localeCompare(best.name) < 0)
    ) {
      best = candidate;
      bestScore = score;
    }
  }

  return best;
}

export class FontDiscoveryService {
  private readonly fontDirs: readonly string[];
  private readonly homeDir: string;
  private readonly maxFontBytes: number;
  private readonly maxScanDepth: number;
  private readonly maxScannedFiles: number;
  private readonly maxAllowlistEntries: number;
  private readonly allowlist = new Map<string, RegisteredFont>();

  constructor(options?: FontDiscoveryOptions) {
    this.homeDir = options?.homeDir ?? os.homedir();
    const platform = options?.platform ?? process.platform;
    this.fontDirs = options?.fontDirs
      ? [...options.fontDirs]
      : getDefaultFontDirectories(platform, this.homeDir);
    this.maxFontBytes = Math.max(
      1,
      Math.floor(options?.maxFontBytes ?? MAX_FONT_FILE_BYTES),
    );
    this.maxScanDepth = Math.max(0, Math.floor(options?.maxScanDepth ?? DEFAULT_MAX_SCAN_DEPTH));
    this.maxScannedFiles = Math.max(
      1,
      Math.floor(options?.maxScannedFiles ?? DEFAULT_MAX_SCANNED_FILES),
    );
    this.maxAllowlistEntries = Math.max(
      8,
      Math.floor(options?.maxAllowlistEntries ?? DEFAULT_MAX_ALLOWLIST_ENTRIES),
    );
  }

  get allowlistSize(): number {
    return this.allowlist.size;
  }

  hasFontId(id: string): boolean {
    return this.allowlist.has(id);
  }

  clearAllowlist(): void {
    this.allowlist.clear();
  }

  /**
   * Strictly validates a user-provided custom font path:
   * - rejects NUL/CR/LF and `..` segments
   * - expands leading `~/` to homeDir
   * - requires an absolute path with `.ttf`/`.otf`/`.ttc` extension on both
   *   lexical path and resolved `realpath`
   * - requires an existing regular file within `maxFontBytes`
   */
  async validateCustomFontPath(rawPath: string): Promise<ValidatedFontFile | null> {
    if (typeof rawPath !== "string" || FORBIDDEN_PATH_CHAR_PATTERN.test(rawPath)) {
      return null;
    }
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) {
      return null;
    }

    let expanded = trimmed;
    if (expanded === "~") {
      return null;
    }
    // Check for raw traversal segments BEFORE `path.join` normalizes them away.
    if (expanded.split(/[\\/]/).includes("..")) {
      return null;
    }
    if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
      expanded = path.join(this.homeDir, expanded.slice(2));
    }

    if (!path.isAbsolute(expanded)) {
      return null;
    }

    const segments = expanded.split(/[\\/]/);
    if (segments.includes("..")) {
      return null;
    }

    const lexicalExt = path.extname(expanded).toLowerCase();
    if (!ALLOWED_FONT_EXTENSIONS.has(lexicalExt)) {
      return null;
    }

    return this.inspectFontCandidate(expanded);
  }

  /**
   * Discovers local fonts across the four roles (`primary`, `symbol`, `cjk`,
   * `emoji`), registers them in the internal opaque-ID allowlist, and returns
   * their descriptors without exposing filesystem paths.
   */
  async listFonts(options?: ListFontsOptions): Promise<FontDescriptor[]> {
    const candidates = await this.scanFontDirectories();
    const selectedPaths = new Set<string>();
    const descriptors: FontDescriptor[] = [];

    const register = (file: ValidatedFontFile, kind: FontKind): void => {
      selectedPaths.add(file.path);
      this.registerAllowlistEntry({
        id: file.id,
        path: file.path,
        name: file.name,
        kind,
        bytes: file.bytes,
      });
      descriptors.push({
        id: file.id,
        name: file.name,
        kind,
        bytes: file.bytes,
      });
    };

    // 1. Primary monospace font (custom path takes precedence, then preferredFamily, then built-in ranking)
    let primary: ValidatedFontFile | null = null;
    if (options?.customFontPath && options.customFontPath.trim().length > 0) {
      primary = await this.validateCustomFontPath(options.customFontPath);
    }

    if (!primary && options?.preferredFamily && options.preferredFamily.trim().length > 0) {
      const preferredToken = normalizeFontToken(options.preferredFamily);
      if (preferredToken.length > 0) {
        primary = selectBestCandidate(candidates, selectedPaths, (candidate) => {
          if (isIconOrEmojiOnly(candidate.normalizedName)) return null;
          if (!candidate.normalizedName.includes(preferredToken)) return null;
          const prefixBonus = candidate.normalizedName.startsWith(preferredToken) ? 500 : 0;
          const exactBonus = candidate.normalizedName === preferredToken ? 1000 : 0;
          return 10000 + exactBonus + prefixBonus + computeStyleScore(candidate.normalizedName, candidate.extension);
        });
      }
    }

    if (!primary) {
      primary = selectBestCandidate(candidates, selectedPaths, (candidate) => {
        if (isIconOrEmojiOnly(candidate.normalizedName)) return null;
        return scorePriorityMatch(candidate, PRIMARY_FAMILY_PRIORITIES);
      });
    }

    if (!primary) {
      primary = selectBestCandidate(candidates, selectedPaths, (candidate) => {
        if (isIconOrEmojiOnly(candidate.normalizedName)) return null;
        if (
          candidate.normalizedName.includes("mono") ||
          candidate.normalizedName.includes("code") ||
          candidate.normalizedName.includes("console")
        ) {
          return 100 + computeStyleScore(candidate.normalizedName, candidate.extension);
        }
        return null;
      });
    }

    if (primary) {
      register(primary, "primary");
    }

    // 2. Symbol / Nerd Font glyphs
    const symbol = selectBestCandidate(candidates, selectedPaths, (candidate) =>
      scorePriorityMatch(candidate, SYMBOL_FAMILY_PRIORITIES),
    );
    if (symbol) {
      register(symbol, "symbol");
    }

    // 3. CJK fallback
    const cjk = selectBestCandidate(candidates, selectedPaths, (candidate) =>
      scorePriorityMatch(candidate, CJK_FAMILY_PRIORITIES),
    );
    if (cjk) {
      register(cjk, "cjk");
    }

    // 4. Emoji fallback
    const emoji = selectBestCandidate(candidates, selectedPaths, (candidate) =>
      scorePriorityMatch(candidate, EMOJI_FAMILY_PRIORITIES),
    );
    if (emoji) {
      register(emoji, "emoji");
    }

    return descriptors;
  }

  /**
   * Reads raw font bytes strictly for a previously discovered, allowlisted
   * opaque font ID, re-verifying regular-file status, realpath stability,
   * allowed extension, and size cap before reading.
   */
  async readFontById(id: string): Promise<Uint8Array> {
    if (typeof id !== "string" || !OPAQUE_FONT_ID_PATTERN.test(id)) {
      throw new Error("Invalid font identifier");
    }

    const entry = this.allowlist.get(id);
    if (!entry) {
      throw new Error("Font identifier is not in the allowlist");
    }

    let realPath: string;
    try {
      realPath = await fs.realpath(entry.path);
    } catch {
      this.allowlist.delete(id);
      throw new Error("Registered font file is no longer accessible");
    }

    if (realPath !== entry.path) {
      this.allowlist.delete(id);
      throw new Error("Registered font path changed unexpectedly");
    }

    const ext = path.extname(realPath).toLowerCase();
    if (!ALLOWED_FONT_EXTENSIONS.has(ext)) {
      this.allowlist.delete(id);
      throw new Error("Registered font has a disallowed extension");
    }

    const stat = await fs.stat(realPath);
    if (!stat.isFile()) {
      this.allowlist.delete(id);
      throw new Error("Registered font is not a regular file");
    }
    if (stat.size <= 0 || stat.size > this.maxFontBytes) {
      throw new Error("Registered font exceeds maximum allowed size");
    }

    const raw = await fs.readFile(realPath);
    if (raw.byteLength === 0 || raw.byteLength > this.maxFontBytes) {
      throw new Error("Registered font content exceeds maximum allowed size");
    }

    const out = new Uint8Array(raw.byteLength);
    out.set(raw);
    return out;
  }

  private registerAllowlistEntry(entry: RegisteredFont): void {
    // Refresh insertion order for simple FIFO/LRU eviction when cap is exceeded
    if (this.allowlist.has(entry.id)) {
      this.allowlist.delete(entry.id);
    }
    this.allowlist.set(entry.id, entry);

    while (this.allowlist.size > this.maxAllowlistEntries) {
      const oldestKey = this.allowlist.keys().next().value;
      if (oldestKey === undefined) break;
      this.allowlist.delete(oldestKey);
    }
  }

  private async inspectFontCandidate(candidatePath: string): Promise<ValidatedFontFile | null> {
    let realPath: string;
    try {
      realPath = await fs.realpath(candidatePath);
    } catch {
      return null;
    }

    const realExt = path.extname(realPath).toLowerCase();
    if (!ALLOWED_FONT_EXTENSIONS.has(realExt)) {
      return null;
    }

    const stat = await fs.stat(realPath).catch(() => null);
    if (!stat || !stat.isFile() || stat.size <= 0 || stat.size > this.maxFontBytes) {
      return null;
    }

    const baseName = path.basename(realPath, path.extname(realPath));
    const normalizedName = normalizeFontToken(baseName);
    if (normalizedName.length === 0) {
      return null;
    }

    return {
      id: createOpaqueFontId(realPath),
      path: realPath,
      name: baseName,
      normalizedName,
      extension: realExt,
      bytes: stat.size,
    };
  }

  private async scanFontDirectories(): Promise<ValidatedFontFile[]> {
    const visitedDirs = new Set<string>();
    const seenFiles = new Set<string>();
    const discovered: ValidatedFontFile[] = [];

    const walk = async (dirPath: string, depth: number): Promise<void> => {
      if (depth > this.maxScanDepth || discovered.length >= this.maxScannedFiles) {
        return;
      }

      let realDir: string;
      try {
        realDir = await fs.realpath(dirPath);
      } catch {
        return;
      }

      if (visitedDirs.has(realDir)) {
        return;
      }
      visitedDirs.add(realDir);

      const entries = await fs.readdir(realDir, { withFileTypes: true }).catch(() => null);
      if (!entries) {
        return;
      }

      // Deterministic traversal order across filesystems
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (discovered.length >= this.maxScannedFiles) {
          return;
        }
        if (entry.name.startsWith(".")) continue;

        const fullPath = path.join(realDir, entry.name);

        if (entry.isDirectory()) {
          await walk(fullPath, depth + 1);
          continue;
        }

        if (entry.isSymbolicLink()) {
          const targetStat = await fs.stat(fullPath).catch(() => null);
          if (!targetStat) {
            continue;
          }
          if (targetStat.isDirectory()) {
            await walk(fullPath, depth + 1);
            continue;
          }
          if (!targetStat.isFile()) {
            continue;
          }
        } else if (!entry.isFile()) {
          continue;
        }

        const ext = path.extname(entry.name).toLowerCase();
        if (!ALLOWED_FONT_EXTENSIONS.has(ext)) continue;

        const validated = await this.inspectFontCandidate(fullPath);
        if (!validated || seenFiles.has(validated.path)) continue;
        seenFiles.add(validated.path);
        discovered.push(validated);
      }
    };

    for (const dir of this.fontDirs) {
      if (discovered.length >= this.maxScannedFiles) break;
      await walk(dir, 0);
    }

    return discovered;
  }
}
