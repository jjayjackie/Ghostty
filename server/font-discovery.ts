import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FontDescriptor, FontKind } from "../shared/contracts";

export const ALLOWED_FONT_EXTENSIONS: ReadonlySet<string> = new Set([".ttf", ".otf", ".ttc"]);
export const MAX_FONT_FILE_BYTES = 24 * 1024 * 1024; // 24 MiB (below Paseo's 32 MiB Relay cap)
export const MIN_FONT_FILE_BYTES = 12;
export const DEFAULT_MAX_SCANNED_ENTRIES = 4000;
export const DEFAULT_MAX_SCAN_DURATION_MS = 3000;
export const DEFAULT_SCAN_CACHE_TTL_MS = 15_000;

const DEFAULT_MAX_SCAN_DEPTH = 4;
const DEFAULT_MAX_ALLOWLIST_ENTRIES = 256;
const FORBIDDEN_PATH_CHAR_PATTERN = /[\0\r\n]/;
const OPAQUE_FONT_ID_PATTERN = /^[a-f0-9]{24}$/;
const OPEN_NOFOLLOW_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);
const OPEN_DIR_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_DIRECTORY ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

interface PinnedFontRoot {
  readonly canonicalRoot: string;
  readonly dev: number;
  readonly ino: number;
}

export interface FontDiscoveryOptions {
  fontDirs?: readonly string[];
  platform?: NodeJS.Platform;
  homeDir?: string;
  maxFontBytes?: number;
  maxScanDepth?: number;
  maxScannedEntries?: number;
  maxScanDurationMs?: number;
  scanCacheTtlMs?: number;
  maxAllowlistEntries?: number;
  now?: () => number;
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
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly revision: string;
}

interface RegisteredFont {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly kind: FontKind;
  readonly bytes: number;
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly revision: string;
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

/**
 * Verifies the 4-byte font container magic header on a >= 12-byte buffer:
 * - `00 01 00 00` (TrueType sfnt)
 * - `OTTO` (OpenType CFF)
 * - `ttcf` (TrueType Collection)
 * - `true` or `typ1` (Apple TrueType / Type 1 sfnt)
 */
export function hasValidFontMagicHeader(header: Uint8Array): boolean {
  if (header.byteLength < MIN_FONT_FILE_BYTES) {
    return false;
  }
  const b0 = header[0];
  const b1 = header[1];
  const b2 = header[2];
  const b3 = header[3];

  // TrueType sfnt: 00 01 00 00
  if (b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) {
    return true;
  }
  // OpenType CFF: "OTTO"
  if (b0 === 0x4f && b1 === 0x54 && b2 === 0x54 && b3 === 0x4f) {
    return true;
  }
  // TrueType Collection: "ttcf"
  if (b0 === 0x74 && b1 === 0x74 && b2 === 0x63 && b3 === 0x66) {
    return true;
  }
  // Apple TrueType: "true"
  if (b0 === 0x74 && b1 === 0x72 && b2 === 0x75 && b3 === 0x65) {
    return true;
  }
  // Apple Type 1 sfnt: "typ1"
  if (b0 === 0x74 && b1 === 0x79 && b2 === 0x70 && b3 === 0x31) {
    return true;
  }

  return false;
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

function createFontRevision(dev: number, ino: number, size: number, mtimeMs: number): string {
  return crypto
    .createHash("sha256")
    .update(`${dev}:${ino}:${size}:${mtimeMs}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

function isPathInsideRoot(candidatePath: string, canonicalRoot: string): boolean {
  const rel = path.relative(canonicalRoot, candidatePath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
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
  private readonly maxScannedEntries: number;
  private readonly maxScanDurationMs: number;
  private readonly scanCacheTtlMs: number;
  private readonly maxAllowlistEntries: number;
  private readonly now: () => number;
  private readonly allowlist = new Map<string, RegisteredFont>();
  private inflightScan: Promise<ValidatedFontFile[]> | null = null;
  private cachedScan: { readonly files: ValidatedFontFile[]; readonly expiresAt: number } | null =
    null;
  private completedScans = 0;
  private lastScannedEntries = 0;

  constructor(options?: FontDiscoveryOptions) {
    this.homeDir = options?.homeDir ?? os.homedir();
    const platform = options?.platform ?? process.platform;
    this.fontDirs = options?.fontDirs
      ? [...options.fontDirs]
      : getDefaultFontDirectories(platform, this.homeDir);
    this.maxFontBytes = Math.max(
      MIN_FONT_FILE_BYTES,
      Math.floor(options?.maxFontBytes ?? MAX_FONT_FILE_BYTES),
    );
    this.maxScanDepth = Math.max(0, Math.floor(options?.maxScanDepth ?? DEFAULT_MAX_SCAN_DEPTH));
    this.maxScannedEntries = Math.max(
      1,
      Math.floor(options?.maxScannedEntries ?? DEFAULT_MAX_SCANNED_ENTRIES),
    );
    this.maxScanDurationMs = Math.max(
      1,
      Math.floor(options?.maxScanDurationMs ?? DEFAULT_MAX_SCAN_DURATION_MS),
    );
    this.scanCacheTtlMs = Math.max(
      0,
      Math.floor(options?.scanCacheTtlMs ?? DEFAULT_SCAN_CACHE_TTL_MS),
    );
    this.maxAllowlistEntries = Math.max(
      8,
      Math.floor(options?.maxAllowlistEntries ?? DEFAULT_MAX_ALLOWLIST_ENTRIES),
    );
    this.now = options?.now ?? (() => Date.now());
  }

  get allowlistSize(): number {
    return this.allowlist.size;
  }

  get completedScanCount(): number {
    return this.completedScans;
  }

  get lastScannedEntryCount(): number {
    return this.lastScannedEntries;
  }

  hasFontId(id: string): boolean {
    return this.allowlist.has(id);
  }

  clearAllowlist(): void {
    this.allowlist.clear();
  }

  invalidateCache(): void {
    this.cachedScan = null;
  }

  /**
   * Strictly validates a host-configured custom font path:
   * - rejects NUL/CR/LF before trimming
   * - rejects raw `..` segments before `path.join` normalization
   * - expands leading `~/` to homeDir
   * - requires an absolute path with `.ttf`/`.otf`/`.ttc` extension on both
   *   lexical path and resolved `realpath`
   * - opens with `O_RDONLY | O_NOFOLLOW`, checks `fstat().isFile()`, size cap,
   *   and real font magic header bytes (`00 01 00 00`, `OTTO`, `ttcf`, `true`, `typ1`)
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

    return this.inspectFontCandidate(expanded, null);
  }

  /**
   * Discovers local fonts across the four roles (`primary`, `symbol`, `cjk`,
   * `emoji`), registers them in the internal opaque-ID allowlist bound to
   * `(dev, ino, size, mtimeMs, revision)`, and returns their descriptors without
   * exposing filesystem paths.
   */
  async listFonts(options?: ListFontsOptions): Promise<FontDescriptor[]> {
    const candidates = await this.getScannedCandidates();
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
        dev: file.dev,
        ino: file.ino,
        mtimeMs: file.mtimeMs,
        revision: file.revision,
      });
      descriptors.push({
        id: file.id,
        name: file.name,
        kind,
        bytes: file.bytes,
        revision: file.revision,
      });
    };

    // 1. Primary monospace font (host custom path takes precedence, then preferredFamily, then built-in ranking)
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
   * opaque font ID via a single `O_RDONLY | O_NOFOLLOW` descriptor, verifying
   * `fstat()` identity `(dev, ino, size, mtimeMs)`, optional `expectedRevision`,
   * size cap, and font magic header on the exact same open file descriptor.
   */
  async readFontById(id: string, expectedRevision?: string): Promise<Uint8Array> {
    if (typeof id !== "string" || !OPAQUE_FONT_ID_PATTERN.test(id)) {
      throw new Error("Invalid font identifier");
    }

    const entry = this.allowlist.get(id);
    if (!entry) {
      throw new Error("Font identifier is not in the allowlist");
    }

    if (expectedRevision !== undefined && entry.revision !== expectedRevision) {
      throw new Error("Font revision mismatch");
    }

    const ext = path.extname(entry.path).toLowerCase();
    if (!ALLOWED_FONT_EXTENSIONS.has(ext)) {
      this.allowlist.delete(id);
      throw new Error("Registered font has a disallowed extension");
    }

    let handle: FileHandle;
    try {
      handle = await fs.open(entry.path, OPEN_NOFOLLOW_FLAGS);
    } catch {
      this.allowlist.delete(id);
      throw new Error("Registered font file is no longer accessible");
    }

    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        this.allowlist.delete(id);
        throw new Error("Registered font is not a regular file");
      }
      if (stat.size < MIN_FONT_FILE_BYTES || stat.size > this.maxFontBytes) {
        this.allowlist.delete(id);
        throw new Error("Registered font exceeds maximum allowed size");
      }

      const currentMtime = Math.trunc(stat.mtimeMs);
      if (
        stat.dev !== entry.dev ||
        stat.ino !== entry.ino ||
        stat.size !== entry.bytes ||
        currentMtime !== entry.mtimeMs
      ) {
        this.allowlist.delete(id);
        throw new Error("Registered font file changed after discovery");
      }

      const out = new Uint8Array(entry.bytes);
      let offset = 0;
      while (offset < entry.bytes) {
        const { bytesRead } = await handle.read(
          out,
          offset,
          entry.bytes - offset,
          offset,
        );
        if (bytesRead <= 0) {
          this.allowlist.delete(id);
          throw new Error("Registered font file was truncated during read");
        }
        offset += bytesRead;
      }

      // Post-read fstat check detects concurrent in-place overwrites during the read
      const postStat = await handle.stat();
      if (
        !postStat.isFile() ||
        postStat.dev !== entry.dev ||
        postStat.ino !== entry.ino ||
        postStat.size !== entry.bytes ||
        Math.trunc(postStat.mtimeMs) !== entry.mtimeMs
      ) {
        this.allowlist.delete(id);
        throw new Error("Registered font file changed during read");
      }

      if (!hasValidFontMagicHeader(out)) {
        this.allowlist.delete(id);
        throw new Error("Registered font file failed magic header validation");
      }

      return out;
    } finally {
      await handle.close();
    }
  }

  private async getScannedCandidates(): Promise<ValidatedFontFile[]> {
    const now = this.now();
    if (this.scanCacheTtlMs > 0 && this.cachedScan && now < this.cachedScan.expiresAt) {
      return this.cachedScan.files;
    }
    if (this.inflightScan !== null) {
      return this.inflightScan;
    }

    const scanPromise = this.scanFontDirectories()
      .then((files) => {
        this.completedScans++;
        if (this.scanCacheTtlMs > 0) {
          this.cachedScan = {
            files,
            expiresAt: this.now() + this.scanCacheTtlMs,
          };
        }
        return files;
      })
      .finally(() => {
        if (this.inflightScan === scanPromise) {
          this.inflightScan = null;
        }
      });

    this.inflightScan = scanPromise;
    return scanPromise;
  }

  private registerAllowlistEntry(entry: RegisteredFont): void {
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

  private async verifyStepwiseContainment(
    candidatePath: string,
    canonicalRoot: string,
  ): Promise<string | null> {
    const relative = path.relative(canonicalRoot, candidatePath);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      return null;
    }

    const parts = relative.split(path.sep).filter((part) => part.length > 0);
    let current = canonicalRoot;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part === "." || part === "..") return null;
      const next = path.join(current, part);
      const resolved = await fs.realpath(next).catch(() => null);
      if (!resolved || !isPathInsideRoot(resolved, canonicalRoot)) {
        return null;
      }
      current = resolved;
    }

    return current;
  }

  private async verifyOpenedFdContainment(
    handle: FileHandle,
    expectedRealPath: string,
    fdStat: { readonly dev: number; readonly ino: number },
    pinnedRoot: PinnedFontRoot,
  ): Promise<boolean> {
    if (!isPathInsideRoot(expectedRealPath, pinnedRoot.canonicalRoot)) {
      return false;
    }

    if (process.platform === "linux") {
      const procPath = await fs.readlink(`/proc/self/fd/${handle.fd}`).catch(() => null);
      if (procPath !== null) {
        if (
          procPath.endsWith(" (deleted)") ||
          procPath !== expectedRealPath ||
          !isPathInsideRoot(procPath, pinnedRoot.canonicalRoot)
        ) {
          return false;
        }
        const rootStat = await fs.lstat(pinnedRoot.canonicalRoot).catch(() => null);
        return (
          rootStat !== null &&
          rootStat.isDirectory() &&
          rootStat.dev === pinnedRoot.dev &&
          rootStat.ino === pinnedRoot.ino
        );
      }
    }

    // Walk every parent directory from file up to pinnedRoot verifying no symlink
    // replacement occurred and that canonicalRoot matches the pinned (dev, ino).
    let cur = path.dirname(expectedRealPath);
    while (true) {
      const st = await fs.lstat(cur).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) {
        return false;
      }
      if (cur === pinnedRoot.canonicalRoot) {
        if (st.dev !== pinnedRoot.dev || st.ino !== pinnedRoot.ino) {
          return false;
        }
        break;
      }
      const parent = path.dirname(cur);
      if (parent === cur || !isPathInsideRoot(cur, pinnedRoot.canonicalRoot)) {
        return false;
      }
      cur = parent;
    }

    const recheckedReal = await fs.realpath(expectedRealPath).catch(() => null);
    if (recheckedReal !== expectedRealPath) {
      return false;
    }
    const pathStat = await fs.lstat(expectedRealPath).catch(() => null);
    return (
      pathStat !== null &&
      !pathStat.isSymbolicLink() &&
      pathStat.isFile() &&
      pathStat.dev === fdStat.dev &&
      pathStat.ino === fdStat.ino
    );
  }

  private async inspectFontCandidate(
    candidatePath: string,
    pinnedRoot: PinnedFontRoot | null,
  ): Promise<ValidatedFontFile | null> {
    let realPath: string;
    if (pinnedRoot !== null) {
      const contained = await this.verifyStepwiseContainment(
        candidatePath,
        pinnedRoot.canonicalRoot,
      );
      if (!contained) {
        return null;
      }
      realPath = contained;
    } else {
      try {
        realPath = await fs.realpath(candidatePath);
      } catch {
        return null;
      }
    }

    const realExt = path.extname(realPath).toLowerCase();
    if (!ALLOWED_FONT_EXTENSIONS.has(realExt)) {
      return null;
    }

    let handle: FileHandle;
    try {
      handle = await fs.open(realPath, OPEN_NOFOLLOW_FLAGS);
    } catch {
      return null;
    }

    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size < MIN_FONT_FILE_BYTES || stat.size > this.maxFontBytes) {
        return null;
      }

      if (pinnedRoot !== null) {
        const verified = await this.verifyOpenedFdContainment(
          handle,
          realPath,
          stat,
          pinnedRoot,
        );
        if (!verified) {
          return null;
        }
      }

      const header = new Uint8Array(MIN_FONT_FILE_BYTES);
      const { bytesRead } = await handle.read(header, 0, MIN_FONT_FILE_BYTES, 0);
      if (bytesRead < MIN_FONT_FILE_BYTES || !hasValidFontMagicHeader(header)) {
        return null;
      }

      const baseName = path.basename(realPath, path.extname(realPath));
      const normalizedName = normalizeFontToken(baseName);
      if (normalizedName.length === 0) {
        return null;
      }

      const mtimeMs = Math.trunc(stat.mtimeMs);
      const revision = createFontRevision(stat.dev, stat.ino, stat.size, mtimeMs);

      return {
        id: createOpaqueFontId(realPath),
        path: realPath,
        name: baseName,
        normalizedName,
        extension: realExt,
        bytes: stat.size,
        dev: stat.dev,
        ino: stat.ino,
        mtimeMs,
        revision,
      };
    } catch {
      return null;
    } finally {
      await handle.close();
    }
  }

  private async scanFontDirectories(): Promise<ValidatedFontFile[]> {
    const startedAt = this.now();
    const visitedDirs = new Set<string>();
    const seenFiles = new Set<string>();
    const discovered: ValidatedFontFile[] = [];
    let scannedEntries = 0;

    const budgetExhausted = (): boolean =>
      scannedEntries >= this.maxScannedEntries ||
      this.now() - startedAt >= this.maxScanDurationMs;

    const walk = async (
      dirPath: string,
      pinnedRoot: PinnedFontRoot,
      depth: number,
    ): Promise<void> => {
      if (depth > this.maxScanDepth || budgetExhausted()) {
        return;
      }

      const canonicalRoot = pinnedRoot.canonicalRoot;
      let realDir: string;
      if (dirPath === canonicalRoot) {
        realDir = canonicalRoot;
      } else {
        const contained = await this.verifyStepwiseContainment(dirPath, canonicalRoot);
        if (!contained) {
          return;
        }
        realDir = contained;
      }

      if (visitedDirs.has(realDir)) {
        return;
      }
      visitedDirs.add(realDir);

      // Stream directory entries via `fs.opendir()` so `maxScannedEntries`
      // bounds enumeration itself without materializing massive directories.
      const dirHandle = await fs.opendir(realDir).catch(() => null);
      if (!dirHandle) {
        return;
      }

      const childDirs: string[] = [];
      try {
        for await (const entry of dirHandle) {
          if (budgetExhausted()) {
            break;
          }
          scannedEntries++;

          if (entry.name.startsWith(".")) continue;

          const fullPath = path.join(realDir, entry.name);

          // Never descend into symlinked directories.
          if (entry.isDirectory()) {
            childDirs.push(fullPath);
            continue;
          }

          if (entry.isSymbolicLink()) {
            const linkTarget = await this.verifyStepwiseContainment(fullPath, canonicalRoot);
            if (!linkTarget) {
              continue;
            }
            const targetStat = await fs.stat(linkTarget).catch(() => null);
            if (!targetStat || !targetStat.isFile()) {
              continue;
            }
          } else if (!entry.isFile()) {
            continue;
          }

          const ext = path.extname(entry.name).toLowerCase();
          if (!ALLOWED_FONT_EXTENSIONS.has(ext)) continue;

          const validated = await this.inspectFontCandidate(fullPath, pinnedRoot);
          if (!validated || seenFiles.has(validated.path)) continue;
          seenFiles.add(validated.path);
          discovered.push(validated);
        }
      } catch {
        // Ignore mid-scan permission or transient directory errors
      }

      childDirs.sort((a, b) => a.localeCompare(b));
      for (const subdir of childDirs) {
        if (budgetExhausted()) {
          break;
        }
        await walk(subdir, pinnedRoot, depth + 1);
      }
    };

    for (const dir of this.fontDirs) {
      if (budgetExhausted()) break;
      let canonicalRoot: string;
      try {
        canonicalRoot = await fs.realpath(dir);
      } catch {
        continue;
      }
      let rootHandle: FileHandle;
      try {
        rootHandle = await fs.open(canonicalRoot, OPEN_DIR_FLAGS);
      } catch {
        continue;
      }
      try {
        const rootStat = await rootHandle.stat();
        if (!rootStat.isDirectory()) {
          continue;
        }
        const pinnedRoot: PinnedFontRoot = {
          canonicalRoot,
          dev: rootStat.dev,
          ino: rootStat.ino,
        };
        await walk(canonicalRoot, pinnedRoot, 0);
      } finally {
        await rootHandle.close();
      }
    }

    this.lastScannedEntries = scannedEntries;
    return discovered;
  }
}
