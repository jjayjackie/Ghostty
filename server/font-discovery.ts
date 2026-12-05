import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  FontDescriptor,
  FontDiagnosticEntry,
  FontKind,
  FontMetrics,
  FontSourceFormat,
  StatFontTransferOutput,
} from "../shared/contracts";
import {
  BUNDLED_EMOJI_FONT_AVAILABLE,
  BUNDLED_EMOJI_FONT_ID,
  BUNDLED_EMOJI_FONT_NAME,
  BUNDLED_EMOJI_FONT_RAW_BYTES,
  BUNDLED_EMOJI_FONT_REVISION,
  BUNDLED_SYMBOLS2_FONT_AVAILABLE,
  BUNDLED_SYMBOLS2_FONT_ID,
  BUNDLED_SYMBOLS2_FONT_NAME,
  BUNDLED_SYMBOLS2_FONT_RAW_BYTES,
  BUNDLED_SYMBOLS2_FONT_REVISION,
  loadBundledEmojiFont,
  loadBundledSymbols2Font,
} from "./bundled-emoji-symbols-fonts";
import {
  BUNDLED_NERD_SYMBOLS_FONT_AVAILABLE,
  BUNDLED_NERD_SYMBOLS_FONT_ID,
  BUNDLED_NERD_SYMBOLS_FONT_NAME,
  BUNDLED_NERD_SYMBOLS_FONT_RAW_BYTES,
  BUNDLED_NERD_SYMBOLS_FONT_REVISION,
  loadBundledNerdSymbolsFont,
} from "./bundled-nerd-symbols-font";
import { resolveTrustedPythonBinary } from "./pty-adapter";
import {
  MONOSPACE_STYLE_SUFFIX,
  STREAMING_TTC_COPY_CHUNK_BYTES,
  extractSingleFaceFromTtcBatched,
  extractSingleFaceFromTtcHandle,
  extractSingleFaceFromTtcHandleToFileHandle,
  extractSingleFaceFromTtcToFileHandle,
  getMonospaceFamilyStem,
  inspectFontBatched,
  inspectFontHandle,
  matchesMonospaceFaceStyle,
  selectBestCjkBoldFace,
  selectBestCjkRegularFace,
  selectBestMonospaceFace,
  selectBestMonospaceStyledFace,
  type FontFaceMetadata,
  type FontFileInspection,
} from "./ttf-ttc";

export const ALLOWED_FONT_EXTENSIONS: ReadonlySet<string> = new Set([".ttf", ".otf", ".ttc"]);
export const MAX_FONT_FILE_BYTES = 256 * 1024 * 1024; // 256 MiB (supports PingFang.ttc 74 MiB, Songti.ttc 64 MiB, large CJK/super-TTC packs)
export const MAX_SINGLE_SHOT_FONT_BYTES = 24 * 1024 * 1024; // 24 MiB single-shot RPC cap (below Paseo's 32 MiB Relay cap)
export const MAX_FONT_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB max per readFontChunk call
export const CHUNKED_RECOMMENDED_THRESHOLD_BYTES = 4 * 1024 * 1024; // Recommend chunked transfer above 4 MiB
export const MAX_INFLIGHT_FONT_BYTES = 320 * 1024 * 1024; // 320 MiB aggregate in-flight read budget
export const MAX_EXTRACTED_CACHE_BYTES = 96 * 1024 * 1024; // 96 MiB bounded LRU cache for extracted TTC faces
export const MAX_EXTRACTED_ARTIFACT_DISK_BYTES = 320 * 1024 * 1024; // 320 MiB bounded on-disk LRU for >96 MiB extracted TTC faces
export const DEFAULT_ARTIFACT_TRANSFER_LEASE_TTL_MS = 60_000; // 60s active transfer lease preventing eviction mid-stream (R5-M8)
export const MAX_ACTIVE_TRANSFER_LEASES = 64; // Hard admission cap on concurrent client transferToken leases (R7-M6)
export const DEFAULT_PERSISTENT_FONT_READER_IDLE_MS = 5_000; // 5s idle close timeout for fallback streaming Python reader (R5-M9)
export const STREAMING_FONT_HASH_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB streaming chunk size for raw disk font SHA-256
export const EXTRACTED_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minute extracted-face cache TTL
export const MAX_CONCURRENT_FONT_HELPERS = 2; // Shared helper-process concurrency limit across scan/inspect/read (R6-M4)
export const MIN_FONT_FILE_BYTES = 12;
export const DEFAULT_MAX_SCANNED_ENTRIES = 4000;
export const DEFAULT_MAX_SCAN_DURATION_MS = 3000;
export const DEFAULT_SCAN_CACHE_TTL_MS = 15_000;

/**
 * Mirrors `restty@0.3.0`'s `WIDE_FONT_HINTS` pattern (`classification.ts:1489-1504`):
 * any CJK fallback font whose label fails to match gets `fontMaxCellSpan === 1`
 * instead of `2`, crushing wide Chinese glyphs down to ~74% width.
 */
export const WIDE_FONT_HINTS_PATTERN =
  /cjk|emoji|openmoji|source han|pingfang|hiragino|yu gothic|meiryo|yahei|ms gothic|simhei|simsun|nanum|apple sd gothic/i;

/**
 * Normalizes a CJK font descriptor label so `restty@0.3.0` always recognizes it as
 * a 2-cell wide CJK fallback (`WIDE_FONT_HINTS_PATTERN`) and (when `bold: true`)
 * matches `restty`'s `/\bbold\b/i` bold fallback matcher.
 */
export function normalizeCjkFontLabel(
  rawName: string,
  options?: { readonly bold?: boolean },
): string {
  let label = rawName.trim().replace(/^\.+/, "").trim();
  if (label.length === 0) {
    label = "CJK Font";
  }
  if (!WIDE_FONT_HINTS_PATTERN.test(label)) {
    label = `${label} CJK`;
  }
  if (options?.bold && !/\bbold\b/i.test(label)) {
    label = `${label} Bold`;
  }
  return label;
}

export function normalizePrimaryFontLabel(
  name: string,
  options?: { readonly bold?: boolean; readonly italic?: boolean },
): string {
  if (!options?.bold && !options?.italic) {
    return name;
  }
  const family = name.trim().replace(MONOSPACE_STYLE_SUFFIX, "");
  return [family, options.bold ? "Bold" : "", options.italic ? "Italic" : ""]
    .filter(Boolean)
    .join(" ");
}

const PRIMARY_STYLES = [
  { style: "bold", suffix: /^(?:bold|semibold|demibold)$/, bold: true, italic: false },
  {
    style: "italic",
    suffix: /^(?:regular|normal|book|roman|medium)?(?:italic|oblique)$/,
    bold: false,
    italic: true,
  },
  {
    style: "bold-italic",
    suffix: /^(?:bold|semibold|demibold)(?:italic|oblique)$/,
    bold: true,
    italic: true,
  },
] as const;

const DEFAULT_MAX_SCAN_DEPTH = 4;
const DEFAULT_MAX_ALLOWLIST_ENTRIES = 256;
const DEFAULT_FONT_DISPOSE_TIMEOUT_MS = 2000;
const HELPER_GROUP_SIGTERM_GRACE_MS = 250;
const HELPER_GROUP_POLL_INTERVAL_MS = 25;
const DEFAULT_QUARANTINE_POLL_INTERVAL_MS = 250;
const PYTHON_READ_TIMEOUT_MS = 15_000;
const PYTHON_SCAN_MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const FORBIDDEN_PATH_CHAR_PATTERN = /[\0\r\n]/;
const OPAQUE_FONT_ID_PATTERN = /^[a-f0-9]{24}$/;
const OPEN_NOFOLLOW_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);
const OPEN_DIR_NOFOLLOW_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_DIRECTORY ?? 0) |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

export type FontDescriptorBackend = "linux-proc-dirfd" | "posix-python-dirfd" | "bundled";
export type FontTraversalMode = "linux-proc-dirfd" | "posix-python-dirfd" | "unavailable";
export type FontHelperOperationKind = "scan" | "inspect" | "read";

export interface BundledNerdSymbolsFontSource {
  readonly available: boolean;
  readonly id: string;
  readonly name: string;
  readonly bytes: number;
  readonly revision: string;
  readonly load: () => Uint8Array | null;
}

export type BundledFontSource = BundledNerdSymbolsFontSource;

const DEFAULT_BUNDLED_NERD_SYMBOLS_FONT: BundledFontSource = {
  get available() {
    return BUNDLED_NERD_SYMBOLS_FONT_AVAILABLE;
  },
  id: BUNDLED_NERD_SYMBOLS_FONT_ID,
  name: BUNDLED_NERD_SYMBOLS_FONT_NAME,
  get bytes() {
    return BUNDLED_NERD_SYMBOLS_FONT_RAW_BYTES;
  },
  get revision() {
    return BUNDLED_NERD_SYMBOLS_FONT_REVISION;
  },
  load: loadBundledNerdSymbolsFont,
};

const DEFAULT_BUNDLED_EMOJI_FONT: BundledFontSource = {
  get available() {
    return BUNDLED_EMOJI_FONT_AVAILABLE;
  },
  id: BUNDLED_EMOJI_FONT_ID,
  name: BUNDLED_EMOJI_FONT_NAME,
  get bytes() {
    return BUNDLED_EMOJI_FONT_RAW_BYTES;
  },
  get revision() {
    return BUNDLED_EMOJI_FONT_REVISION;
  },
  load: loadBundledEmojiFont,
};

const DEFAULT_BUNDLED_SYMBOLS2_FONT: BundledFontSource = {
  get available() {
    return BUNDLED_SYMBOLS2_FONT_AVAILABLE;
  },
  id: BUNDLED_SYMBOLS2_FONT_ID,
  name: BUNDLED_SYMBOLS2_FONT_NAME,
  get bytes() {
    return BUNDLED_SYMBOLS2_FONT_RAW_BYTES;
  },
  get revision() {
    return BUNDLED_SYMBOLS2_FONT_REVISION;
  },
  load: loadBundledSymbols2Font,
};

interface BigIntFileStat {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeMs: bigint;
  readonly mtimeNs: bigint;
  isFile(): boolean;
  isDirectory(): boolean;
}

interface PinnedFontRoot {
  readonly canonicalRoot: string;
  readonly dev: number;
  readonly ino: number;
  readonly devStr: string;
  readonly inoStr: string;
}

interface ReadBudgetWaiter {
  readonly bytes: number;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
}

interface HelperSlotWaiter {
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
}

export interface FontDiscoveryOptions {
  fontDirs?: readonly string[];
  platform?: NodeJS.Platform;
  homeDir?: string;
  maxFontBytes?: number;
  maxSingleShotBytes?: number;
  maxExtractedCacheBytes?: number;
  maxExtractedArtifactDiskBytes?: number;
  artifactTransferLeaseTtlMs?: number;
  maxActiveTransferLeases?: number;
  persistentReaderIdleMs?: number;
  artifactBaseTmpDir?: string;
  /**
   * Optional test hook replacing `fs.unlink` for extracted TTC disk artifacts
   * (e.g. to deterministically test `R6-M9` & `R7-M5` byte retention on non-`ENOENT` unlink failure).
   */
  unlinkArtifact?: (filePath: string) => Promise<void>;
  /**
   * Optional test hook replacing recursive `fs.rm` for retired TTC artifact directories
   * (e.g. to deterministically test `R7-M5` byte retention across `invalidateCache()`).
   */
  removeArtifactDir?: (dirPath: string) => Promise<void>;
  maxInFlightReadBytes?: number;
  maxConcurrentHelpers?: number;
  maxScanDepth?: number;
  maxScannedEntries?: number;
  maxScanDurationMs?: number;
  scanCacheTtlMs?: number;
  maxAllowlistEntries?: number;
  now?: () => number;
  /**
   * Controls use of the trusted `python3 -I -S` `openat(dir_fd)` helper:
   * - `true`: force Python `dir_fd` backend (e.g. direct CI verification on Linux)
   * - `false`: disable Python `dir_fd` backend
   * - `undefined`: enabled automatically on macOS and as secondary descriptor-relative
   *   backend on Linux if `/proc/self/fd` is unavailable.
   */
  usePosixDirFdHelper?: boolean;
  /**
   * Controls use of the Linux `/proc/self/fd` descriptor-relative backend
   * (default: enabled on Linux; set `false` in tests to exercise unavailable behavior).
   */
  useLinuxProcDirFd?: boolean;
  /**
   * Optional trusted absolute `python3` binary override for tests.
   */
  pythonBinary?: string;
  /**
   * Optional test hook invoked after acquiring the aggregate read byte budget
   * and immediately before executing the underlying file read.
   */
  onBeforeFileRead?: (id: string) => Promise<void> | void;
  /**
   * Optional test hook invoked inside coalesced `validateCustomFontPath` execution.
   */
  onBeforeCustomInspect?: (expandedPath: string) => Promise<void> | void;
  /**
   * Optional test hook invoked inside coalesced per-file `inspectValidatedFont` execution.
   */
  onBeforeMetadataInspect?: (filePath: string) => Promise<void> | void;
  /**
   * Optional test hook invoked after acquiring a helper-process slot and
   * immediately before spawning a Python helper process.
   */
  onBeforeHelperSpawn?: (kind: FontHelperOperationKind) => Promise<void> | void;
  /**
   * Optional override for Python helper execution timeout (primarily for tests).
   */
  helperTimeoutMs?: number;
  /**
   * Optional override for process-group SIGTERM grace period before SIGKILL.
   */
  helperCleanupGraceMs?: number;
  /**
   * Optional override for process-group cleanup hard deadline after timeout/cap kills.
   */
  helperCleanupTimeoutMs?: number;
  /**
   * Optional override for quarantined process-group watcher poll interval (default 250ms).
   */
  quarantinePollIntervalMs?: number;
  /**
   * Optional bundled Nerd Symbols font source override (primarily for tests).
   */
  bundledNerdSymbols?: BundledFontSource;
  /**
   * Optional bundled Emoji font source override (primarily for tests).
   */
  bundledEmoji?: BundledFontSource;
  /**
   * Optional bundled Noto Sans Symbols 2 font source override (primarily for tests).
   */
  bundledSymbols2?: BundledFontSource;
  /**
   * Optional test hook replacing `terminateHelperGroup` for deterministic stuck-slot tests.
   */
  terminateHelperGroupOverride?: (
    pgid: number,
    graceMs: number,
    maxWaitMs: number,
  ) => Promise<boolean>;
}

export interface ListFontsOptions {
  preferredFamily?: string;
  preferredCjkFamily?: string;
  customFontPath?: string;
}

export interface ListFontsWithDiagnosticsResult {
  readonly fonts: FontDescriptor[];
  readonly diagnostics: FontDiagnosticEntry[];
}

export interface SkippedFontFile {
  readonly path: string;
  readonly name: string;
  readonly bytes: number;
  readonly reason: string;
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
  readonly devStr: string;
  readonly inoStr: string;
  readonly mtimeMs: number;
  readonly mtimeNs: string;
  readonly revision: string;
  readonly backend: FontDescriptorBackend;
  readonly rootPath: string | null;
  readonly rootDev: number | null;
  readonly rootIno: number | null;
  readonly rootDevStr: string | null;
  readonly rootInoStr: string | null;
  readonly relativeSegments: readonly string[];
}

interface RegisteredFont {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly kind: FontKind;
  /** Delivered byte size (standalone SFNT size for `ttc-extracted`, else on-disk file size). */
  readonly bytes: number;
  /** Original on-disk file size verified against `fstat.size`. */
  readonly fileBytes: number;
  readonly faceIndex: number;
  readonly faceName: string | null;
  readonly weight: number | null;
  readonly sourceFormat: FontSourceFormat;
  readonly metrics?: FontMetrics;
  readonly dev: number;
  readonly ino: number;
  readonly devStr: string;
  readonly inoStr: string;
  readonly mtimeMs: number;
  readonly mtimeNs: string;
  readonly revision: string;
  readonly backend: FontDescriptorBackend;
  readonly rootPath: string | null;
  readonly rootDev: number | null;
  readonly rootIno: number | null;
  readonly rootDevStr: string | null;
  readonly rootInoStr: string | null;
  readonly relativeSegments: readonly string[];
}

interface ExtractedMemoryFaceCacheEntry {
  readonly storage: "memory";
  readonly bytes: Uint8Array;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly expiresAt: number;
}

interface ExtractedDiskArtifactCacheEntry {
  readonly storage: "disk";
  readonly artifactPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly expiresAt: number;
  evicting: boolean;
}

type ExtractedFaceCacheEntry =
  | ExtractedMemoryFaceCacheEntry
  | ExtractedDiskArtifactCacheEntry;

interface RawFontShaCacheEntry {
  readonly sizeBytes: number;
  readonly sha256: string;
}

interface PythonScannedEntry {
  readonly rootPath: string;
  readonly rootDev: string;
  readonly rootIno: string;
  readonly relativePath: string;
  readonly relativeSegments: string[];
  readonly path: string;
  readonly name: string;
  readonly extension: string;
  readonly bytes: number;
  readonly dev: string;
  readonly ino: string;
  readonly mtimeNs: string;
  readonly mtimeMs: number;
  readonly magicVerified: boolean;
}

interface PythonSkippedOversizedEntry {
  readonly path: string;
  readonly name: string;
  readonly bytes: number;
}

interface PythonScanResponse {
  readonly scannedEntries: number;
  readonly files: PythonScannedEntry[];
  readonly skippedOversized?: PythonSkippedOversizedEntry[];
}

interface PythonInspectResponse {
  readonly ok: boolean;
  readonly relativeSegments?: string[];
  readonly path?: string;
  readonly name?: string;
  readonly extension?: string;
  readonly bytes?: number;
  readonly dev?: string;
  readonly ino?: string;
  readonly mtimeNs?: string;
  readonly mtimeMs?: number;
  readonly magicVerified?: boolean;
}

/**
 * Self-contained POSIX `openat(dir_fd)` font directory scanner executed under
 * `python3 -I -S -u -c` with `cwd: "/"`.
 *
 * Walks EVERY directory component from `'/'` down to each canonical root AND
 * every descendant directory/file strictly via `os.open(..., dir_fd=cur_fd)`
 * with `O_NOFOLLOW | O_NONBLOCK`, verifying regular file status, size bounds,
 * and 4-byte font magic headers on the exact opened file descriptor.
 */
export const PYTHON_FONT_SCAN_HELPER = [
  "import json, os, stat, sys, time",
  "MIN_BYTES = 12",
  "ALLOWED_EXTS = {'.ttf', '.otf', '.ttc'}",
  "MAGIC_HEADERS = (b'\\x00\\x01\\x00\\x00', b'OTTO', b'ttcf', b'true', b'typ1')",
  "DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NONBLOCK",
  "FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK",
  "max_font_bytes = max(MIN_BYTES, int(sys.argv[1]))",
  "max_depth = max(0, int(sys.argv[2]))",
  "max_entries = max(1, int(sys.argv[3]))",
  "max_duration_sec = max(0.001, int(sys.argv[4]) / 1000.0)",
  "font_dirs = sys.argv[5:]",
  "deadline = time.monotonic() + max_duration_sec",
  "scanned_entries = 0",
  "visited_dirs = set()",
  "seen_paths = set()",
  "discovered = []",
  "skipped_oversized = []",
  "def budget_exhausted():",
  "    return scanned_entries >= max_entries or time.monotonic() >= deadline",
  "def is_safe_segment(seg):",
  "    return bool(seg) and seg not in ('.', '..') and '/' not in seg and '\\x00' not in seg and '\\r' not in seg and '\\n' not in seg",
  "def read_exact_pread(fd, total):",
  "    buf = bytearray()",
  "    offset = 0",
  "    while offset < total:",
  "        chunk = os.pread(fd, min(65536, total - offset), offset)",
  "        if not chunk:",
  "            return None",
  "        buf.extend(chunk)",
  "        offset += len(chunk)",
  "    return buf",
  "def open_canonical_dir_nofollow(canonical_path):",
  "    if not canonical_path or not canonical_path.startswith('/') or '\\x00' in canonical_path or '\\r' in canonical_path or '\\n' in canonical_path:",
  "        raise OSError('invalid canonical path')",
  "    cur_fd = os.open('/', DIR_FLAGS)",
  "    try:",
  "        parts = [p for p in canonical_path.split('/') if p]",
  "        for seg in parts:",
  "            if not is_safe_segment(seg):",
  "                raise OSError('invalid path segment')",
  "            nxt_fd = os.open(seg, DIR_FLAGS, dir_fd=cur_fd)",
  "            os.close(cur_fd)",
  "            cur_fd = nxt_fd",
  "        st = os.fstat(cur_fd)",
  "        if not stat.S_ISDIR(st.st_mode):",
  "            raise OSError('not a directory')",
  "        return cur_fd, st",
  "    except Exception:",
  "        try:",
  "            os.close(cur_fd)",
  "        except OSError:",
  "            pass",
  "        raise",
  "def iter_dir_names(dir_fd):",
  "    if os.scandir in os.supports_fd:",
  "        with os.scandir(dir_fd) as it:",
  "            for entry in it:",
  "                yield entry.name",
  "    else:",
  "        for name in os.listdir(dir_fd):",
  "            yield name",
  "def walk(cur_fd, rel_segments, canonical_root, root_dev, root_ino, depth):",
  "    global scanned_entries",
  "    if depth > max_depth or budget_exhausted():",
  "        return",
  "    try:",
  "        cur_st = os.fstat(cur_fd)",
  "    except OSError:",
  "        return",
  "    if not stat.S_ISDIR(cur_st.st_mode):",
  "        return",
  "    dir_key = (cur_st.st_dev, cur_st.st_ino)",
  "    if dir_key in visited_dirs:",
  "        return",
  "    visited_dirs.add(dir_key)",
  "    child_dirs = []",
  "    try:",
  "        for name in iter_dir_names(cur_fd):",
  "            if budget_exhausted():",
  "                break",
  "            scanned_entries += 1",
  "            if not is_safe_segment(name) or name.startswith('.'):",
  "                continue",
  "            try:",
  "                st = os.stat(name, dir_fd=cur_fd, follow_symlinks=False)",
  "            except OSError:",
  "                continue",
  "            if stat.S_ISLNK(st.st_mode):",
  "                continue",
  "            if stat.S_ISDIR(st.st_mode):",
  "                child_dirs.append(name)",
  "                continue",
  "            if not stat.S_ISREG(st.st_mode):",
  "                continue",
  "            base, ext = os.path.splitext(name)",
  "            ext_l = ext.lower()",
  "            if ext_l not in ALLOWED_EXTS:",
  "                continue",
  "            try:",
  "                file_fd = os.open(name, FILE_FLAGS, dir_fd=cur_fd)",
  "            except OSError:",
  "                continue",
  "            try:",
  "                fst = os.fstat(file_fd)",
  "                if not stat.S_ISREG(fst.st_mode):",
  "                    continue",
  "                if fst.st_size < MIN_BYTES:",
  "                    continue",
  "                if fst.st_size > max_font_bytes:",
  "                    if len(skipped_oversized) < 64:",
  "                        rel_skip = rel_segments + [name]",
  "                        skipped_oversized.append({'path': os.path.join(canonical_root, *rel_skip), 'name': base, 'bytes': fst.st_size})",
  "                    continue",
  "                hdr = read_exact_pread(file_fd, MIN_BYTES)",
  "                if hdr is None or len(hdr) < MIN_BYTES or bytes(hdr[:4]) not in MAGIC_HEADERS:",
  "                    continue",
  "                rel_segs = rel_segments + [name]",
  "                full_path = os.path.join(canonical_root, *rel_segs)",
  "                if full_path in seen_paths:",
  "                    continue",
  "                seen_paths.add(full_path)",
  "                discovered.append({",
  "                    'rootPath': canonical_root,",
  "                    'rootDev': str(root_dev),",
  "                    'rootIno': str(root_ino),",
  "                    'relativePath': '/'.join(rel_segs),",
  "                    'relativeSegments': rel_segs,",
  "                    'path': full_path,",
  "                    'name': base,",
  "                    'extension': ext_l,",
  "                    'bytes': fst.st_size,",
  "                    'dev': str(fst.st_dev),",
  "                    'ino': str(fst.st_ino),",
  "                    'mtimeNs': str(fst.st_mtime_ns),",
  "                    'mtimeMs': int(fst.st_mtime_ns // 1000000),",
  "                    'magicVerified': True,",
  "                })",
  "            except OSError:",
  "                continue",
  "            finally:",
  "                try:",
  "                    os.close(file_fd)",
  "                except OSError:",
  "                    pass",
  "    except OSError:",
  "        pass",
  "    child_dirs.sort()",
  "    for child_name in child_dirs:",
  "        if budget_exhausted():",
  "            break",
  "        try:",
  "            child_fd = os.open(child_name, DIR_FLAGS, dir_fd=cur_fd)",
  "        except OSError:",
  "            continue",
  "        try:",
  "            walk(child_fd, rel_segments + [child_name], canonical_root, root_dev, root_ino, depth + 1)",
  "        finally:",
  "            try:",
  "                os.close(child_fd)",
  "            except OSError:",
  "                pass",
  "for raw_dir in font_dirs:",
  "    if budget_exhausted():",
  "        break",
  "    try:",
  "        canonical_root = os.path.realpath(raw_dir)",
  "        root_fd, root_st = open_canonical_dir_nofollow(canonical_root)",
  "    except OSError:",
  "        continue",
  "    try:",
  "        walk(root_fd, [], canonical_root, root_st.st_dev, root_st.st_ino, 0)",
  "    finally:",
  "        try:",
  "            os.close(root_fd)",
  "        except OSError:",
  "            pass",
  "sys.stdout.write(json.dumps({'scannedEntries': scanned_entries, 'files': discovered, 'skippedOversized': skipped_oversized}))",
  "sys.stdout.flush()",
].join("\n");

/**
 * Self-contained POSIX `openat(dir_fd)` single-file inspector for canonical
 * `customFontPath` validation under `python3 -I -S -u -c`.
 */
export const PYTHON_FONT_INSPECT_HELPER = [
  "import json, os, stat, sys",
  "MIN_BYTES = 12",
  "ALLOWED_EXTS = {'.ttf', '.otf', '.ttc'}",
  "MAGIC_HEADERS = (b'\\x00\\x01\\x00\\x00', b'OTTO', b'ttcf', b'true', b'typ1')",
  "DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NONBLOCK",
  "FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK",
  "def reject():",
  "    sys.stdout.write(json.dumps({'ok': False}))",
  "    sys.stdout.flush()",
  "    sys.exit(0)",
  "canonical_path = sys.argv[1]",
  "max_font_bytes = max(MIN_BYTES, int(sys.argv[2]))",
  "if not canonical_path or not canonical_path.startswith('/') or '\\x00' in canonical_path or '\\r' in canonical_path or '\\n' in canonical_path:",
  "    reject()",
  "parts = [p for p in canonical_path.split('/') if p]",
  "if not parts:",
  "    reject()",
  "for seg in parts:",
  "    if not seg or seg in ('.', '..') or '/' in seg or '\\x00' in seg:",
  "        reject()",
  "filename = parts[-1]",
  "base, ext = os.path.splitext(filename)",
  "ext_l = ext.lower()",
  "if ext_l not in ALLOWED_EXTS:",
  "    reject()",
  "cur_fd = -1",
  "file_fd = -1",
  "try:",
  "    cur_fd = os.open('/', DIR_FLAGS)",
  "    for seg in parts[:-1]:",
  "        nxt_fd = os.open(seg, DIR_FLAGS, dir_fd=cur_fd)",
  "        os.close(cur_fd)",
  "        cur_fd = nxt_fd",
  "    file_fd = os.open(filename, FILE_FLAGS, dir_fd=cur_fd)",
  "    os.close(cur_fd)",
  "    cur_fd = -1",
  "    fst = os.fstat(file_fd)",
  "    if not stat.S_ISREG(fst.st_mode):",
  "        reject()",
  "    if fst.st_size < MIN_BYTES or fst.st_size > max_font_bytes:",
  "        reject()",
  "    buf = bytearray()",
  "    offset = 0",
  "    while offset < MIN_BYTES:",
  "        chunk = os.pread(file_fd, MIN_BYTES - offset, offset)",
  "        if not chunk:",
  "            reject()",
  "        buf.extend(chunk)",
  "        offset += len(chunk)",
  "    if bytes(buf[:4]) not in MAGIC_HEADERS:",
  "        reject()",
  "    sys.stdout.write(json.dumps({",
  "        'ok': True,",
  "        'relativeSegments': parts,",
  "        'path': canonical_path,",
  "        'name': base,",
  "        'extension': ext_l,",
  "        'bytes': fst.st_size,",
  "        'dev': str(fst.st_dev),",
  "        'ino': str(fst.st_ino),",
  "        'mtimeNs': str(fst.st_mtime_ns),",
  "        'mtimeMs': int(fst.st_mtime_ns // 1000000),",
  "        'magicVerified': True,",
  "    }))",
  "    sys.stdout.flush()",
  "except OSError:",
  "    reject()",
  "finally:",
  "    for fd in (file_fd, cur_fd):",
  "        if fd >= 0:",
  "            try:",
  "                os.close(fd)",
  "            except OSError:",
  "                pass",
].join("\n");

/**
 * Self-contained POSIX `openat(dir_fd)` font reader executed under
 * `python3 -I -S -u -c` with `cwd: "/"`.
 *
 * Opens the pinned root (or `'/'` for custom paths) and walks EVERY path
 * component with `O_DIRECTORY | O_NOFOLLOW` + final `O_NOFOLLOW | O_NONBLOCK`,
 * verifies pre-read `fstat` matches `(dev, ino, size, mtime_ns)`, reads exact
 * bounded bytes, verifies post-read `fstat` and magic header, then writes raw
 * bytes to stdout.
 */
export const PYTHON_FONT_READ_HELPER = [
  "import json, os, stat, sys",
  "MIN_BYTES = 12",
  "ALLOWED_EXTS = {'.ttf', '.otf', '.ttc'}",
  "MAGIC_HEADERS = (b'\\x00\\x01\\x00\\x00', b'OTTO', b'ttcf', b'true', b'typ1')",
  "DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NONBLOCK",
  "FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK",
  "def fail(code, msg):",
  "    sys.stderr.write(f'ERR:{code}:{msg}\\n')",
  "    sys.stderr.flush()",
  "    sys.exit(code)",
  "def is_safe_segment(seg):",
  "    return isinstance(seg, str) and bool(seg) and seg not in ('.', '..') and '/' not in seg and '\\x00' not in seg and '\\r' not in seg and '\\n' not in seg",
  "def open_canonical_dir_nofollow(canonical_path):",
  "    if not isinstance(canonical_path, str) or not canonical_path.startswith('/') or '\\x00' in canonical_path or '\\r' in canonical_path or '\\n' in canonical_path:",
  "        raise OSError('invalid root path')",
  "    cur_fd = os.open('/', DIR_FLAGS)",
  "    try:",
  "        parts = [p for p in canonical_path.split('/') if p]",
  "        for seg in parts:",
  "            if not is_safe_segment(seg):",
  "                raise OSError('invalid root segment')",
  "            nxt_fd = os.open(seg, DIR_FLAGS, dir_fd=cur_fd)",
  "            os.close(cur_fd)",
  "            cur_fd = nxt_fd",
  "        st = os.fstat(cur_fd)",
  "        if not stat.S_ISDIR(st.st_mode):",
  "            raise OSError('root is not a directory')",
  "        return cur_fd, st",
  "    except Exception:",
  "        try:",
  "            os.close(cur_fd)",
  "        except OSError:",
  "            pass",
  "        raise",
  "req = json.loads(sys.argv[1])",
  "root_path = req.get('rootPath')",
  "root_dev = req.get('rootDev')",
  "root_ino = req.get('rootIno')",
  "rel_segments = req.get('relativeSegments')",
  "expected_dev = str(req['expectedDev'])",
  "expected_ino = str(req['expectedIno'])",
  "expected_bytes = int(req['expectedBytes'])",
  "expected_mtime_ns = str(req['expectedMtimeNs'])",
  "max_font_bytes = max(MIN_BYTES, int(req['maxFontBytes']))",
  "if not isinstance(rel_segments, list) or len(rel_segments) == 0:",
  "    fail(2, 'Invalid font path segments')",
  "for seg in rel_segments:",
  "    if not is_safe_segment(seg):",
  "        fail(2, 'Invalid font path segment')",
  "_, ext = os.path.splitext(rel_segments[-1])",
  "if ext.lower() not in ALLOWED_EXTS:",
  "    fail(3, 'Registered font has a disallowed extension')",
  "if expected_bytes < MIN_BYTES or expected_bytes > max_font_bytes:",
  "    fail(4, 'Registered font exceeds maximum allowed size')",
  "cur_fd = -1",
  "file_fd = -1",
  "try:",
  "    if root_path is not None:",
  "        try:",
  "            cur_fd, root_st = open_canonical_dir_nofollow(root_path)",
  "        except OSError:",
  "            fail(10, 'Registered font root is no longer accessible')",
  "        if str(root_st.st_dev) != str(root_dev) or str(root_st.st_ino) != str(root_ino):",
  "            fail(10, 'Registered font root changed after discovery')",
  "    else:",
  "        try:",
  "            cur_fd = os.open('/', DIR_FLAGS)",
  "        except OSError:",
  "            fail(10, 'Registered font root is no longer accessible')",
  "    for seg in rel_segments[:-1]:",
  "        try:",
  "            nxt_fd = os.open(seg, DIR_FLAGS, dir_fd=cur_fd)",
  "        except OSError:",
  "            fail(11, 'Registered font parent directory rejected or replaced by symlink')",
  "        os.close(cur_fd)",
  "        cur_fd = nxt_fd",
  "    try:",
  "        file_fd = os.open(rel_segments[-1], FILE_FLAGS, dir_fd=cur_fd)",
  "    except OSError:",
  "        fail(12, 'Registered font file is no longer accessible')",
  "    os.close(cur_fd)",
  "    cur_fd = -1",
  "    fst = os.fstat(file_fd)",
  "    if not stat.S_ISREG(fst.st_mode):",
  "        fail(13, 'Registered font is not a regular file')",
  "    if fst.st_size < MIN_BYTES or fst.st_size > max_font_bytes:",
  "        fail(14, 'Registered font exceeds maximum allowed size')",
  "    if str(fst.st_dev) != expected_dev or str(fst.st_ino) != expected_ino or fst.st_size != expected_bytes or str(fst.st_mtime_ns) != expected_mtime_ns:",
  "        fail(15, 'Registered font file changed after discovery')",
  "    hdr = bytearray()",
  "    while len(hdr) < MIN_BYTES:",
  "        part = os.pread(file_fd, MIN_BYTES - len(hdr), len(hdr))",
  "        if not part:",
  "            fail(16, 'Registered font file was truncated during read')",
  "        hdr.extend(part)",
  "    if len(hdr) < MIN_BYTES or bytes(hdr[:4]) not in MAGIC_HEADERS:",
  "        fail(18, 'Registered font file failed magic header validation')",
  "    req_ranges = req.get('ranges')",
  "    req_offset = req.get('offset')",
  "    req_length = req.get('length')",
  "    read_ranges = []",
  "    if req_ranges is not None:",
  "        if not isinstance(req_ranges, list) or len(req_ranges) > 512:",
  "            fail(19, 'Invalid font range list')",
  "        total_req = 0",
  "        for pair in req_ranges:",
  "            if not isinstance(pair, list) or len(pair) != 2:",
  "                fail(19, 'Invalid font range entry')",
  "            ro = int(pair[0])",
  "            rl = int(pair[1])",
  "            if ro < 0 or rl < 0 or ro + rl > expected_bytes:",
  "                fail(19, 'Font range out of bounds')",
  "            total_req += rl",
  "            if total_req > max_font_bytes:",
  "                fail(14, 'Requested font ranges exceed maximum allowed size')",
  "            read_ranges.append((ro, rl))",
  "    elif req_offset is not None or req_length is not None:",
  "        ro = int(req_offset if req_offset is not None else 0)",
  "        rl = int(req_length if req_length is not None else (expected_bytes - ro))",
  "        if ro < 0 or rl < 0 or ro + rl > expected_bytes:",
  "            fail(19, 'Font chunk range out of bounds')",
  "        read_ranges.append((ro, rl))",
  "    else:",
  "        read_ranges.append((0, expected_bytes))",
  "    buf = bytearray()",
  "    for ro, rl in read_ranges:",
  "        pos = 0",
  "        while pos < rl:",
  "            chunk = os.pread(file_fd, min(65536, rl - pos), ro + pos)",
  "            if not chunk:",
  "                fail(16, 'Registered font file was truncated during read')",
  "            buf.extend(chunk)",
  "            pos += len(chunk)",
  "    post = os.fstat(file_fd)",
  "    if not stat.S_ISREG(post.st_mode) or str(post.st_dev) != expected_dev or str(post.st_ino) != expected_ino or post.st_size != expected_bytes or str(post.st_mtime_ns) != expected_mtime_ns:",
  "        fail(17, 'Registered font file changed during read')",
  "    sys.stdout.buffer.write(buf)",
  "    sys.stdout.buffer.flush()",
  "finally:",
  "    for fd in (file_fd, cur_fd):",
  "        if fd >= 0:",
  "            try:",
  "                os.close(fd)",
  "            except OSError:",
  "                pass",
].join("\n");

/**
 * R5-M9: Persistent streaming POSIX `openat(dir_fd)` font reader executed under
 * `python3 -I -S -u -c` with `cwd: "/"`.
 *
 * Opens ONE verified `file_fd` via component-by-component `O_DIRECTORY | O_NOFOLLOW`
 * + final `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, checks pre-`fstat` & 12-byte magic
 * header, emits a framed `RDY` response, then serves bounded newline-delimited JSON
 * requests (`{"op":"ranges","ranges":[...]}`, `{"op":"sha256"}`, `{"op":"close"}`)
 * over stdin -> framed `[status:1B][length:4B BE][payload]` responses on stdout,
 * verifying post-read `fstat` on every request and exiting cleanly on EOF or close.
 */
export const PYTHON_FONT_STREAM_READ_HELPER = [
  "import hashlib, json, os, stat, struct, sys",
  "MIN_BYTES = 12",
  "ALLOWED_EXTS = {'.ttf', '.otf', '.ttc'}",
  "MAGIC_HEADERS = (b'\\x00\\x01\\x00\\x00', b'OTTO', b'ttcf', b'true', b'typ1')",
  "DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NONBLOCK",
  "FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK",
  "HASH_CHUNK_BYTES = 2097152",
  "def fail_startup(code, msg):",
  "    sys.stderr.write(f'ERR:{code}:{msg}\\n')",
  "    sys.stderr.flush()",
  "    sys.exit(code)",
  "def write_frame(status, payload):",
  "    sys.stdout.buffer.write(struct.pack('>BI', status, len(payload)))",
  "    if payload:",
  "        sys.stdout.buffer.write(payload)",
  "    sys.stdout.buffer.flush()",
  "def fail_request(msg):",
  "    data = msg.encode('utf-8', 'replace')",
  "    try:",
  "        write_frame(1, data)",
  "    except OSError:",
  "        pass",
  "    sys.exit(1)",
  "def is_safe_segment(seg):",
  "    return isinstance(seg, str) and bool(seg) and seg not in ('.', '..') and '/' not in seg and '\\x00' not in seg and '\\r' not in seg and '\\n' not in seg",
  "def open_canonical_dir_nofollow(canonical_path):",
  "    if not isinstance(canonical_path, str) or not canonical_path.startswith('/') or '\\x00' in canonical_path or '\\r' in canonical_path or '\\n' in canonical_path:",
  "        raise OSError('invalid root path')",
  "    cur_fd = os.open('/', DIR_FLAGS)",
  "    try:",
  "        parts = [p for p in canonical_path.split('/') if p]",
  "        for seg in parts:",
  "            if not is_safe_segment(seg):",
  "                raise OSError('invalid root segment')",
  "            nxt_fd = os.open(seg, DIR_FLAGS, dir_fd=cur_fd)",
  "            os.close(cur_fd)",
  "            cur_fd = nxt_fd",
  "        st = os.fstat(cur_fd)",
  "        if not stat.S_ISDIR(st.st_mode):",
  "            raise OSError('root is not a directory')",
  "        return cur_fd, st",
  "    except Exception:",
  "        try:",
  "            os.close(cur_fd)",
  "        except OSError:",
  "            pass",
  "        raise",
  "req = json.loads(sys.argv[1])",
  "root_path = req.get('rootPath')",
  "root_dev = req.get('rootDev')",
  "root_ino = req.get('rootIno')",
  "rel_segments = req.get('relativeSegments')",
  "expected_dev = str(req['expectedDev'])",
  "expected_ino = str(req['expectedIno'])",
  "expected_bytes = int(req['expectedBytes'])",
  "expected_mtime_ns = str(req['expectedMtimeNs'])",
  "max_font_bytes = max(MIN_BYTES, int(req['maxFontBytes']))",
  "if not isinstance(rel_segments, list) or len(rel_segments) == 0:",
  "    fail_startup(2, 'Invalid font path segments')",
  "for seg in rel_segments:",
  "    if not is_safe_segment(seg):",
  "        fail_startup(2, 'Invalid font path segment')",
  "_, ext = os.path.splitext(rel_segments[-1])",
  "if ext.lower() not in ALLOWED_EXTS:",
  "    fail_startup(3, 'Registered font has a disallowed extension')",
  "if expected_bytes < MIN_BYTES or expected_bytes > max_font_bytes:",
  "    fail_startup(4, 'Registered font exceeds maximum allowed size')",
  "cur_fd = -1",
  "file_fd = -1",
  "try:",
  "    if root_path is not None:",
  "        try:",
  "            cur_fd, root_st = open_canonical_dir_nofollow(root_path)",
  "        except OSError:",
  "            fail_startup(10, 'Registered font root is no longer accessible')",
  "        if str(root_st.st_dev) != str(root_dev) or str(root_st.st_ino) != str(root_ino):",
  "            fail_startup(10, 'Registered font root changed after discovery')",
  "    else:",
  "        try:",
  "            cur_fd = os.open('/', DIR_FLAGS)",
  "        except OSError:",
  "            fail_startup(10, 'Registered font root is no longer accessible')",
  "    for seg in rel_segments[:-1]:",
  "        try:",
  "            nxt_fd = os.open(seg, DIR_FLAGS, dir_fd=cur_fd)",
  "        except OSError:",
  "            fail_startup(11, 'Registered font parent directory rejected or replaced by symlink')",
  "        os.close(cur_fd)",
  "        cur_fd = nxt_fd",
  "    try:",
  "        file_fd = os.open(rel_segments[-1], FILE_FLAGS, dir_fd=cur_fd)",
  "    except OSError:",
  "        fail_startup(12, 'Registered font file is no longer accessible')",
  "    os.close(cur_fd)",
  "    cur_fd = -1",
  "    fst = os.fstat(file_fd)",
  "    if not stat.S_ISREG(fst.st_mode):",
  "        fail_startup(13, 'Registered font is not a regular file')",
  "    if fst.st_size < MIN_BYTES or fst.st_size > max_font_bytes:",
  "        fail_startup(14, 'Registered font exceeds maximum allowed size')",
  "    if str(fst.st_dev) != expected_dev or str(fst.st_ino) != expected_ino or fst.st_size != expected_bytes or str(fst.st_mtime_ns) != expected_mtime_ns:",
  "        fail_startup(15, 'Registered font file changed after discovery')",
  "    hdr = bytearray()",
  "    while len(hdr) < MIN_BYTES:",
  "        part = os.pread(file_fd, MIN_BYTES - len(hdr), len(hdr))",
  "        if not part:",
  "            fail_startup(16, 'Registered font file was truncated during read')",
  "        hdr.extend(part)",
  "    if len(hdr) < MIN_BYTES or bytes(hdr[:4]) not in MAGIC_HEADERS:",
  "        fail_startup(18, 'Registered font file failed magic header validation')",
  "    write_frame(0, b'RDY')",
  "    while True:",
  "        line = sys.stdin.buffer.readline(65536)",
  "        if not line:",
  "            break",
  "        if len(line) >= 65536 and not line.endswith(b'\\n'):",
  "            fail_request('Reader request line exceeded limit')",
  "        try:",
  "            cmd = json.loads(line.decode('utf-8'))",
  "        except Exception:",
  "            fail_request('Invalid reader request JSON')",
  "        op = cmd.get('op')",
  "        if op == 'close':",
  "            break",
  "        if op == 'sha256':",
  "            h = hashlib.sha256()",
  "            first_hdr = bytearray()",
  "            pos = 0",
  "            while pos < expected_bytes:",
  "                to_read = min(HASH_CHUNK_BYTES, expected_bytes - pos)",
  "                chunk = os.pread(file_fd, to_read, pos)",
  "                if not chunk:",
  "                    fail_request('Registered font file was truncated during stat')",
  "                if len(first_hdr) < MIN_BYTES:",
  "                    first_hdr.extend(chunk[:MIN_BYTES - len(first_hdr)])",
  "                h.update(chunk)",
  "                pos += len(chunk)",
  "            if len(first_hdr) < MIN_BYTES or bytes(first_hdr[:4]) not in MAGIC_HEADERS:",
  "                fail_request('Registered font file failed magic header validation')",
  "            post = os.fstat(file_fd)",
  "            if not stat.S_ISREG(post.st_mode) or str(post.st_dev) != expected_dev or str(post.st_ino) != expected_ino or post.st_size != expected_bytes or str(post.st_mtime_ns) != expected_mtime_ns:",
  "                fail_request('Registered font file changed during read')",
  "            write_frame(0, h.hexdigest().encode('ascii'))",
  "            continue",
  "        if op == 'ranges':",
  "            req_ranges = cmd.get('ranges')",
  "            if not isinstance(req_ranges, list) or len(req_ranges) > 512:",
  "                fail_request('Invalid font range list')",
  "            total_req = 0",
  "            parsed_ranges = []",
  "            for pair in req_ranges:",
  "                if not isinstance(pair, list) or len(pair) != 2:",
  "                    fail_request('Invalid font range entry')",
  "                ro = int(pair[0])",
  "                rl = int(pair[1])",
  "                if ro < 0 or rl < 0 or ro + rl > expected_bytes:",
  "                    fail_request('Font range out of bounds')",
  "                total_req += rl",
  "                if total_req > max_font_bytes:",
  "                    fail_request('Requested font ranges exceed maximum allowed size')",
  "                parsed_ranges.append((ro, rl))",
  "            buf = bytearray()",
  "            for ro, rl in parsed_ranges:",
  "                pos = 0",
  "                while pos < rl:",
  "                    chunk = os.pread(file_fd, min(65536, rl - pos), ro + pos)",
  "                    if not chunk:",
  "                        fail_request('Registered font file was truncated during read')",
  "                    buf.extend(chunk)",
  "                    pos += len(chunk)",
  "            post = os.fstat(file_fd)",
  "            if not stat.S_ISREG(post.st_mode) or str(post.st_dev) != expected_dev or str(post.st_ino) != expected_ino or post.st_size != expected_bytes or str(post.st_mtime_ns) != expected_mtime_ns:",
  "                fail_request('Registered font file changed during read')",
  "            write_frame(0, buf)",
  "            continue",
  "        fail_request('Unsupported reader operation')",
  "except BrokenPipeError:",
  "    pass",
  "finally:",
  "    for fd in (file_fd, cur_fd):",
  "        if fd >= 0:",
  "            try:",
  "                os.close(fd)",
  "            except OSError:",
  "                pass",
].join("\n");

const PRIMARY_FAMILY_PRIORITIES: readonly string[] = [
  "sfmono",
  "jetbrainsmono",
  "menlo",
  "firacode",
  "cascadiacode",
  "cascadiamono",
  "caskaydiacove",
  "caskaydiamono",
  "hack",
  "iosevka",
  "sfnsmono",
  "monaco",
  "meslo",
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

const SYSTEM_SYMBOL_FAMILY_PRIORITIES: readonly string[] = [
  "applesymbols",
  "notosanssymbols2",
  "notosanssymbols",
  "symbola",
  "dejavusans",
];

const NERD_PATCHED_WORD_PATTERN = /(?:nerd\s*fonts?|powerline)/i;
const NERD_PATCHED_SHORT_PATTERN = /(?:^|[\s_-]|[a-z])NF[MP]?(?:$|[\s_.-])/;

/**
 * Detects Nerd Font / Powerline patched font filenames using token-boundary rules
 * (matching `NerdFont`, `Nerd Font`, `Powerline`, and uppercase `NF`/`NFM`/`NFP`
 * without false positives on names like `Conf` or `Info`).
 */
export function isNerdPatchedFontName(rawName: string): boolean {
  const stem = rawName.replace(/\.(?:ttf|otf|ttc)$/i, "");
  return NERD_PATCHED_WORD_PATTERN.test(stem) || NERD_PATCHED_SHORT_PATTERN.test(stem);
}

/**
 * Identifies dedicated Nerd Fonts Symbols Only font files (e.g.
 * `SymbolsNerdFont-Regular.ttf`, `SymbolsNerdFontMono-Regular.ttf`).
 */
export function isDedicatedNerdSymbolsFont(
  candidate: Pick<ValidatedFontFile, "name" | "normalizedName">,
): boolean {
  return (
    candidate.normalizedName.includes("symbolsnerdfont") ||
    candidate.normalizedName.includes("nerdfontsymbols") ||
    candidate.normalizedName.includes("nerdfontssymbols")
  );
}

function computeNerdPrimaryBonus(candidate: ValidatedFontFile): number {
  if (!isNerdPatchedFontName(candidate.name)) {
    return 0;
  }
  const hasNonRegularStyle =
    candidate.normalizedName.includes("italic") ||
    candidate.normalizedName.includes("oblique") ||
    candidate.normalizedName.includes("bold") ||
    candidate.normalizedName.includes("black") ||
    candidate.normalizedName.includes("heavy") ||
    candidate.normalizedName.includes("semibold") ||
    candidate.normalizedName.includes("demibold") ||
    candidate.normalizedName.includes("extrabold") ||
    candidate.normalizedName.includes("light") ||
    candidate.normalizedName.includes("thin");
  return hasNonRegularStyle ? 0 : 60;
}

const CJK_FAMILY_PRIORITIES: readonly string[] = [
  "pingfangsc",
  "pingfang",
  "hiraginosansgb",
  "hiraginosans",
  "notosanscjksc",
  "notosanscjk",
  "notosansmonocjk",
  "sourcehansans",
  "sarasamonosc",
  "sarasamono",
  "sarasagothic",
  "lxgwwenkai",
  "microsoftyahei",
  "yahei",
  "msyh",
  "stheitimedium",
  "stheiti",
  "wenquanyi",
  "songti",
  "notosanssc",
  "hiraginokakugothic",
  "hiragino",
  "arialunicode",
];

// Apple Color Emoji.ttc (~180 MiB sbix bitmap TTC) is intentionally excluded here
// so macOS stays on our tiny bundled Noto Color Emoji (1.98 MiB), which activates
// restty's native Canvas2D Apple Color Emoji rendering without transferring 180 MiB.
const EMOJI_FAMILY_PRIORITIES: readonly string[] = [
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
      "/System/Applications/Utilities/Terminal.app/Contents/Resources/Fonts",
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

function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !FORBIDDEN_PATH_CHAR_PATTERN.test(segment)
  );
}

function splitPosixSegments(canonicalPath: string): string[] | null {
  if (!canonicalPath.startsWith("/") || FORBIDDEN_PATH_CHAR_PATTERN.test(canonicalPath)) {
    return null;
  }
  const parts = canonicalPath.split("/").filter((part) => part.length > 0);
  for (const part of parts) {
    if (!isSafePathSegment(part)) {
      return null;
    }
  }
  return parts;
}

function createOpaqueFontId(canonicalPath: string, faceIndex = 0): string {
  const key = faceIndex > 0 ? `${canonicalPath}#face=${faceIndex}` : canonicalPath;
  return crypto.createHash("sha256").update(key, "utf8").digest("hex").slice(0, 24);
}

function createFontRevision(
  devStr: string,
  inoStr: string,
  size: number,
  mtimeNs: string,
  faceIndex = 0,
): string {
  const key =
    faceIndex > 0
      ? `${devStr}:${inoStr}:${size}:${mtimeNs}:face=${faceIndex}`
      : `${devStr}:${inoStr}:${size}:${mtimeNs}`;
  return crypto.createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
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

function parseHelperErrorMessage(stderrText: string, fallback: string): string {
  for (const rawLine of stderrText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("ERR:")) {
      const firstColon = line.indexOf(":");
      const secondColon = line.indexOf(":", firstColon + 1);
      if (secondColon !== -1) {
        const msg = line.slice(secondColon + 1).trim();
        if (msg.length > 0) {
          return msg;
        }
      }
    }
  }
  return fallback;
}

function isProcessGroupAlive(pgid: number): boolean {
  if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 0) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

function terminateHelperChild(
  child: ChildProcess,
  signal: NodeJS.Signals,
  destroyPipes: boolean,
): void {
  if (destroyPipes) {
    try {
      child.stdout?.destroy();
    } catch {
      // Ignore
    }
    try {
      child.stderr?.destroy();
    } catch {
      // Ignore
    }
  }
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to direct child.kill below
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore if already exited
  }
}

class ReaderClosedBeforeRequestError extends Error {
  constructor() {
    super("Persistent font reader closed before request");
    this.name = "ReaderClosedBeforeRequestError";
  }
}

interface PendingReaderFrame {
  readonly maxPayloadBytes: number;
  readonly resolve: (frame: { readonly status: number; readonly payload: Uint8Array }) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

class PersistentPythonFontReader {
  // R6-M11: Two-stage O(N) frame parser — parses the 5-byte header ONCE into
  // `{ rxFrameStatus, rxExpectedBodyBytes }` and accumulates body slices in
  // `rxBodyChunks` for a SINGLE `Buffer.concat` upon completion.
  private readonly rxHeaderBuf = Buffer.alloc(5);
  private rxHeaderBytes = 0;
  private rxFrameStatus = 0;
  private rxExpectedBodyBytes = -1;
  private rxBodyChunks: Buffer[] = [];
  private rxBodyBytes = 0;
  private stderrBuf = "";
  private closed = false;
  private exited = false;
  private childClosed = false;
  private shutdownRequested = false;
  private activeRequests = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private requestChain: Promise<void> = Promise.resolve();
  private pendingFrame: PendingReaderFrame | null = null;
  private resolveExit!: () => void;
  readonly exitPromise: Promise<void>;

  constructor(
    private readonly child: ChildProcess,
    readonly pgid: number | null,
    private readonly idleTimeoutMs: number,
    private readonly onClosed: (reader: PersistentPythonFontReader) => void,
    private readonly onUntrackChild: () => void,
    private readonly onProcessClosed: (reader: PersistentPythonFontReader) => void,
    private readonly onBecameIdle: () => void,
    private readonly onShutdownRequested: (
      reader: PersistentPythonFontReader,
      graceful: boolean,
    ) => void,
  ) {
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });

    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});

    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.closed) return;
      this.ingestStdoutChunk(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.stderrBuf = (this.stderrBuf + text).slice(-4096);
    });

    child.on("error", (err) => {
      this.markExited();
      this.finishClose(err instanceof Error ? err : new Error("Persistent font reader failed"));
      this.markChildClosed();
    });

    child.on("exit", () => {
      this.markExited();
    });

    child.on("close", (code) => {
      this.markExited();
      const message = parseHelperErrorMessage(
        this.stderrBuf,
        code === 0
          ? "Persistent font reader closed"
          : "Registered font file is no longer accessible",
      );
      this.finishClose(new Error(message));
      this.markChildClosed();
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get hasChildClosed(): boolean {
    return this.childClosed;
  }

  get hasActiveRequest(): boolean {
    return this.activeRequests > 0;
  }

  private markExited(): void {
    if (this.exited) return;
    this.exited = true;
    this.onUntrackChild();
  }

  private markChildClosed(): void {
    if (this.childClosed) return;
    this.childClosed = true;
    this.resolveExit();
    this.onProcessClosed(this);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.closed || this.activeRequests > 0 || this.idleTimeoutMs <= 0) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.close();
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private resetRxFrameState(): void {
    this.rxHeaderBytes = 0;
    this.rxFrameStatus = 0;
    this.rxExpectedBodyBytes = -1;
    this.rxBodyChunks = [];
    this.rxBodyBytes = 0;
  }

  private ingestStdoutChunk(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.byteLength && !this.closed) {
      const pending = this.pendingFrame;
      if (!pending) {
        this.terminateWithError(new Error("Unexpected output from persistent font reader"));
        return;
      }

      // Stage 1: parse the 5-byte frame header ONCE
      if (this.rxExpectedBodyBytes < 0) {
        const needHeader = 5 - this.rxHeaderBytes;
        const takeHeader = Math.min(needHeader, chunk.byteLength - offset);
        chunk.copy(this.rxHeaderBuf, this.rxHeaderBytes, offset, offset + takeHeader);
        this.rxHeaderBytes += takeHeader;
        offset += takeHeader;
        if (this.rxHeaderBytes < 5) {
          return;
        }
        const status = this.rxHeaderBuf[0] ?? 1;
        const expectedBodyBytes = this.rxHeaderBuf.readUInt32BE(1);
        const maxAllowed = status === 0 ? pending.maxPayloadBytes : 4096;
        if (expectedBodyBytes > maxAllowed) {
          this.terminateWithError(
            new Error("Font discovery helper output exceeded maximum size cap"),
          );
          return;
        }
        this.rxFrameStatus = status;
        this.rxExpectedBodyBytes = expectedBodyBytes;
        this.rxBodyChunks = [];
        this.rxBodyBytes = 0;
      }

      // Stage 2: accumulate body slices without intermediate Buffer.concat
      const remainingBody = this.rxExpectedBodyBytes - this.rxBodyBytes;
      if (remainingBody > 0 && offset < chunk.byteLength) {
        const takeBody = Math.min(remainingBody, chunk.byteLength - offset);
        const slice =
          offset === 0 && takeBody === chunk.byteLength
            ? chunk
            : chunk.subarray(offset, offset + takeBody);
        this.rxBodyChunks.push(slice);
        this.rxBodyBytes += takeBody;
        offset += takeBody;
      }

      // Stage 3: assemble complete body in ONE single allocation/concat
      if (this.rxBodyBytes === this.rxExpectedBodyBytes) {
        const status = this.rxFrameStatus;
        const expectedLen = this.rxExpectedBodyBytes;
        let payload: Uint8Array;
        if (expectedLen === 0) {
          payload = new Uint8Array(0);
        } else if (this.rxBodyChunks.length === 1) {
          payload = new Uint8Array(expectedLen);
          payload.set(this.rxBodyChunks[0], 0);
        } else {
          const merged = Buffer.concat(this.rxBodyChunks, expectedLen);
          payload = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
        }

        this.resetRxFrameState();
        clearTimeout(pending.timer);
        this.pendingFrame = null;
        pending.resolve({ status, payload });
      }
    }
  }

  private waitForNextFrame(
    maxPayloadBytes: number,
    timeoutMs: number,
  ): Promise<{ readonly status: number; readonly payload: Uint8Array }> {
    if (this.closed) {
      return Promise.reject(new Error("Persistent font reader is closed"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.terminateWithError(new Error("Font discovery helper timed out"));
      }, timeoutMs);
      timer.unref?.();
      this.pendingFrame = { maxPayloadBytes, resolve, reject, timer };
    });
  }

  async waitReady(timeoutMs: number): Promise<void> {
    this.activeRequests++;
    try {
      const frame = await this.waitForNextFrame(16, timeoutMs);
      if (
        frame.status !== 0 ||
        frame.payload.byteLength !== 3 ||
        frame.payload[0] !== 0x52 ||
        frame.payload[1] !== 0x44 ||
        frame.payload[2] !== 0x59
      ) {
        const msg =
          frame.status !== 0
            ? new TextDecoder("utf-8").decode(frame.payload) ||
              "Registered font file is no longer accessible"
            : "Persistent font reader failed readiness handshake";
        this.terminateWithError(new Error(msg));
        throw new Error(msg);
      }
    } finally {
      this.activeRequests = Math.max(0, this.activeRequests - 1);
      if (!this.closed && this.activeRequests === 0) {
        this.armIdleTimer();
        this.onBecameIdle();
      }
    }
  }

  sendCommand(commandJson: string, maxPayloadBytes: number, timeoutMs: number): Promise<Uint8Array> {
    const run = async (): Promise<Uint8Array> => {
      if (this.closed) {
        throw new ReaderClosedBeforeRequestError();
      }
      this.clearIdleTimer();
      this.activeRequests++;
      try {
        const stdin = this.child.stdin;
        if (!stdin || stdin.destroyed || !stdin.writable) {
          this.close();
          throw new ReaderClosedBeforeRequestError();
        }
        const framePromise = this.waitForNextFrame(maxPayloadBytes, timeoutMs);
        stdin.write(`${commandJson}\n`, "utf8", (writeErr) => {
          if (writeErr) {
            this.terminateWithError(
              writeErr instanceof Error ? writeErr : new Error("Persistent font reader write failed"),
            );
          }
        });
        const frame = await framePromise;
        if (frame.status !== 0) {
          const msg =
            new TextDecoder("utf-8").decode(frame.payload).trim() ||
            "Registered font file is no longer accessible";
          this.close(new Error(msg));
          throw new Error(msg);
        }
        return frame.payload;
      } finally {
        this.activeRequests = Math.max(0, this.activeRequests - 1);
        if (!this.closed && this.activeRequests === 0) {
          this.armIdleTimer();
          this.onBecameIdle();
        }
      }
    };

    const resultPromise = this.requestChain.then(run, run);
    this.requestChain = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  private finishClose(error: Error): void {
    const wasClosed = this.closed;
    this.closed = true;
    this.clearIdleTimer();
    this.resetRxFrameState();
    const pending = this.pendingFrame;
    this.pendingFrame = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    if (!wasClosed) {
      this.onClosed(this);
    }
  }

  private requestSupervisorShutdown(graceful: boolean): void {
    if (this.shutdownRequested) {
      // Allow escalating a graceful shutdown to immediate force-termination if needed
      if (!graceful) {
        this.onShutdownRequested(this, false);
      }
      return;
    }
    this.shutdownRequested = true;
    this.onShutdownRequested(this, graceful);
  }

  private terminateWithError(error: Error): void {
    this.finishClose(error);
    if (!this.exited) {
      terminateHelperChild(this.child, "SIGTERM", true);
    }
    this.requestSupervisorShutdown(false);
  }

  close(reason?: Error): void {
    const err = reason ?? new Error("Persistent font reader closed");
    const wasClosed = this.closed;
    this.finishClose(err);
    if (this.exited) {
      this.requestSupervisorShutdown(false);
      return;
    }
    if (!wasClosed) {
      const stdin = this.child.stdin;
      if (stdin && !stdin.destroyed && stdin.writable) {
        try {
          stdin.write('{"op":"close"}\n', "utf8");
          stdin.end();
        } catch {
          terminateHelperChild(this.child, "SIGTERM", true);
        }
      } else {
        terminateHelperChild(this.child, "SIGTERM", true);
      }
    }
    this.requestSupervisorShutdown(true);
  }

  forceTerminateChild(signal: NodeJS.Signals = "SIGTERM"): void {
    if (!this.exited) {
      terminateHelperChild(this.child, signal, true);
    }
  }
}

export class FontDiscoveryService {
  private readonly fontDirs: readonly string[];
  private readonly homeDir: string;
  private readonly maxFontBytes: number;
  private readonly maxSingleShotBytes: number;
  private readonly maxExtractedCacheBytes: number;
  private readonly maxExtractedArtifactDiskBytes: number;
  private readonly artifactTransferLeaseTtlMs: number;
  private readonly maxActiveTransferLeases: number;
  private readonly persistentReaderIdleMs: number;
  private readonly artifactBaseTmpDir: string;
  private readonly unlinkArtifact: (filePath: string) => Promise<void>;
  private readonly removeArtifactDir: (dirPath: string) => Promise<void>;
  private readonly maxInFlightReadBytes: number;
  private readonly maxConcurrentHelpers: number;
  private readonly maxScanDepth: number;
  private readonly maxScannedEntries: number;
  private readonly maxScanDurationMs: number;
  private readonly scanCacheTtlMs: number;
  private readonly maxAllowlistEntries: number;
  private readonly now: () => number;
  private readonly usePosixDirFdHelperOption: boolean | undefined;
  private readonly useLinuxProcDirFdOption: boolean | undefined;
  private readonly pythonBinaryOverride: string | undefined;
  private readonly onBeforeFileRead: ((id: string) => Promise<void> | void) | undefined;
  private readonly onBeforeCustomInspect:
    | ((expandedPath: string) => Promise<void> | void)
    | undefined;
  private readonly onBeforeMetadataInspect:
    | ((filePath: string) => Promise<void> | void)
    | undefined;
  private readonly onBeforeHelperSpawn:
    | ((kind: FontHelperOperationKind) => Promise<void> | void)
    | undefined;
  private readonly helperTimeoutMsOverride: number | undefined;
  private readonly helperCleanupGraceMs: number;
  private readonly helperCleanupTimeoutMs: number;
  private readonly quarantinePollIntervalMs: number;
  private readonly bundledNerdSymbols: BundledFontSource;
  private readonly bundledEmoji: BundledFontSource;
  private readonly bundledSymbols2: BundledFontSource;
  private readonly bundledSourcesById: ReadonlyMap<string, BundledFontSource>;
  private readonly terminateHelperGroupOverride:
    | ((pgid: number, graceMs: number, maxWaitMs: number) => Promise<boolean>)
    | undefined;
  private readonly allowlist = new Map<string, RegisteredFont>();
  private readonly inFlightReads = new Map<string, Promise<Uint8Array>>();
  private readonly inFlightExtractions = new Map<string, Promise<ExtractedFaceCacheEntry>>();
  private readonly inFlightStats = new Map<string, Promise<RawFontShaCacheEntry>>();
  private readonly inFlightInspections = new Map<string, Promise<FontFileInspection | null>>();
  private readonly extractedFaceCache = new Map<string, ExtractedMemoryFaceCacheEntry>();
  private readonly extractedArtifactCache = new Map<string, ExtractedDiskArtifactCacheEntry>();
  private readonly rawFontShaCache = new Map<string, RawFontShaCacheEntry>();
  private readonly metadataInspectionCache = new Map<string, FontFileInspection | null>();
  private readonly inFlightCustomInspections = new Map<string, Promise<ValidatedFontFile | null>>();
  private readonly activeArtifactReads = new Map<string, number>();
  private readonly orphanedArtifacts = new Map<string, number>();
  private readonly retiredArtifactDirs = new Map<string, number>();
  private readonly pendingArtifactDirRemovals = new Set<Promise<void>>();
  private readonly extractionPins = new Map<string, number>();
  private readonly transferLeases = new Map<
    string,
    { readonly cacheKey: string; expiresAt: number }
  >();
  private readonly persistentReaders = new Map<string, PersistentPythonFontReader>();
  private readonly closingPersistentReaders = new Set<PersistentPythonFontReader>();
  private readonly quarantinedReaders = new Set<PersistentPythonFontReader>();
  private readonly quarantinedReaderByPgid = new Map<
    number,
    { readonly reader: PersistentPythonFontReader; readonly reclaim: () => void }
  >();
  private readonly persistentReaderCleanupPromises = new Map<
    PersistentPythonFontReader,
    Promise<void>
  >();
  private readonly inFlightReaderStarts = new Map<string, Promise<PersistentPythonFontReader>>();
  private diskQuotaChain: Promise<void> = Promise.resolve();
  private readonly readBudgetQueue: ReadBudgetWaiter[] = [];
  private readonly helperSlotQueue: HelperSlotWaiter[] = [];
  private readonly activeHelpers = new Set<ChildProcess>();
  private readonly activeHelperGroups = new Set<number>();
  private readonly quarantinedHelperGroups = new Set<number>();
  private readonly helperExitPromises = new Map<ChildProcess, Promise<void>>();
  private quarantineWatchTimer: ReturnType<typeof setInterval> | null = null;
  private inflightScan: Promise<ValidatedFontFile[]> | null = null;
  private extractedArtifactDir: string | null = null;
  private initArtifactDirPromise: Promise<string> | null = null;
  private cachedScan: {
    readonly files: ValidatedFontFile[];
    readonly skippedOversized: readonly SkippedFontFile[];
    readonly expiresAt: number;
  } | null = null;
  private lastSkippedOversized: SkippedFontFile[] = [];
  private lastDiagnostics: FontDiagnosticEntry[] = [];
  private extractedCacheBytes = 0;
  private extractedArtifactBytes = 0;
  private reservedDiskBytes = 0;
  private cacheEpoch = 0;
  private inFlightReadBytes = 0;
  private activeHelperSlots = 0;
  private stuckHelperSlots = 0;
  private completedScans = 0;
  private completedReads = 0;
  private completedTtcExtractions = 0;
  private completedMetadataInspections = 0;
  private completedCustomInspections = 0;
  private lastScannedEntries = 0;
  private lastMode: FontTraversalMode | null = null;
  private disposed = false;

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
    this.maxSingleShotBytes = Math.max(
      MIN_FONT_FILE_BYTES,
      Math.floor(options?.maxSingleShotBytes ?? MAX_SINGLE_SHOT_FONT_BYTES),
    );
    this.maxExtractedCacheBytes = Math.max(
      0,
      Math.floor(options?.maxExtractedCacheBytes ?? MAX_EXTRACTED_CACHE_BYTES),
    );
    this.maxExtractedArtifactDiskBytes = Math.max(
      0,
      Math.floor(options?.maxExtractedArtifactDiskBytes ?? MAX_EXTRACTED_ARTIFACT_DISK_BYTES),
    );
    this.artifactTransferLeaseTtlMs = Math.max(
      1,
      Math.floor(options?.artifactTransferLeaseTtlMs ?? DEFAULT_ARTIFACT_TRANSFER_LEASE_TTL_MS),
    );
    this.maxActiveTransferLeases = Math.max(
      1,
      Math.floor(options?.maxActiveTransferLeases ?? MAX_ACTIVE_TRANSFER_LEASES),
    );
    this.persistentReaderIdleMs = Math.max(
      0,
      Math.floor(options?.persistentReaderIdleMs ?? DEFAULT_PERSISTENT_FONT_READER_IDLE_MS),
    );
    this.artifactBaseTmpDir = options?.artifactBaseTmpDir ?? os.tmpdir();
    this.unlinkArtifact = options?.unlinkArtifact ?? ((filePath) => fs.unlink(filePath));
    this.removeArtifactDir =
      options?.removeArtifactDir ??
      ((dirPath) => fs.rm(dirPath, { recursive: true, force: true }));
    this.maxInFlightReadBytes = Math.max(
      1,
      Math.floor(options?.maxInFlightReadBytes ?? MAX_INFLIGHT_FONT_BYTES),
    );
    this.maxConcurrentHelpers = Math.max(
      1,
      Math.floor(options?.maxConcurrentHelpers ?? MAX_CONCURRENT_FONT_HELPERS),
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
    this.usePosixDirFdHelperOption = options?.usePosixDirFdHelper;
    this.useLinuxProcDirFdOption = options?.useLinuxProcDirFd;
    this.pythonBinaryOverride = options?.pythonBinary;
    this.onBeforeFileRead = options?.onBeforeFileRead;
    this.onBeforeCustomInspect = options?.onBeforeCustomInspect;
    this.onBeforeMetadataInspect = options?.onBeforeMetadataInspect;
    this.onBeforeHelperSpawn = options?.onBeforeHelperSpawn;
    this.helperTimeoutMsOverride =
      options?.helperTimeoutMs !== undefined && Number.isFinite(options.helperTimeoutMs)
        ? Math.max(50, Math.floor(options.helperTimeoutMs))
        : undefined;
    this.helperCleanupGraceMs =
      options?.helperCleanupGraceMs !== undefined && Number.isFinite(options.helperCleanupGraceMs)
        ? Math.max(0, Math.floor(options.helperCleanupGraceMs))
        : HELPER_GROUP_SIGTERM_GRACE_MS;
    this.helperCleanupTimeoutMs =
      options?.helperCleanupTimeoutMs !== undefined &&
      Number.isFinite(options.helperCleanupTimeoutMs)
        ? Math.max(50, Math.floor(options.helperCleanupTimeoutMs))
        : 1000;
    this.quarantinePollIntervalMs =
      options?.quarantinePollIntervalMs !== undefined &&
      Number.isFinite(options.quarantinePollIntervalMs)
        ? Math.max(10, Math.floor(options.quarantinePollIntervalMs))
        : DEFAULT_QUARANTINE_POLL_INTERVAL_MS;
    this.bundledNerdSymbols = options?.bundledNerdSymbols ?? DEFAULT_BUNDLED_NERD_SYMBOLS_FONT;
    this.bundledEmoji = options?.bundledEmoji ?? DEFAULT_BUNDLED_EMOJI_FONT;
    this.bundledSymbols2 = options?.bundledSymbols2 ?? DEFAULT_BUNDLED_SYMBOLS2_FONT;
    this.bundledSourcesById = new Map<string, BundledFontSource>([
      [this.bundledNerdSymbols.id, this.bundledNerdSymbols],
      [this.bundledEmoji.id, this.bundledEmoji],
      [this.bundledSymbols2.id, this.bundledSymbols2],
    ]);
    this.terminateHelperGroupOverride = options?.terminateHelperGroupOverride;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get allowlistSize(): number {
    return this.allowlist.size;
  }

  get completedScanCount(): number {
    return this.completedScans;
  }

  get completedReadCount(): number {
    return this.completedReads;
  }

  get completedCustomInspectionCount(): number {
    return this.completedCustomInspections;
  }

  get activeInFlightReadBytes(): number {
    return this.inFlightReadBytes;
  }

  get queuedReadCount(): number {
    return this.readBudgetQueue.length;
  }

  get activeHelperSlotCount(): number {
    return this.activeHelperSlots;
  }

  get stuckHelperSlotCount(): number {
    return this.stuckHelperSlots;
  }

  get queuedHelperSlotCount(): number {
    return this.helperSlotQueue.length;
  }

  get activeHelperCount(): number {
    return this.activeHelpers.size;
  }

  get activeHelperGroupCount(): number {
    return this.activeHelperGroups.size;
  }

  get quarantinedHelperGroupCount(): number {
    return this.quarantinedHelperGroups.size;
  }

  get hasActiveQuarantineWatcher(): boolean {
    return this.quarantineWatchTimer !== null;
  }

  get lastScannedEntryCount(): number {
    return this.lastScannedEntries;
  }

  get lastTraversalMode(): FontTraversalMode | null {
    return this.lastMode;
  }

  get extractedFaceCacheBytes(): number {
    return this.extractedCacheBytes;
  }

  get extractedArtifactCacheBytes(): number {
    return this.extractedArtifactBytes;
  }

  get reservedArtifactDiskBytes(): number {
    return this.reservedDiskBytes;
  }

  get pinnedArtifactCount(): number {
    this.pruneExpiredTransferLeases();
    const keys = new Set<string>();
    for (const [key, count] of this.extractionPins) {
      if (count > 0) {
        keys.add(key);
      }
    }
    for (const lease of this.transferLeases.values()) {
      keys.add(lease.cacheKey);
    }
    return keys.size;
  }

  get activeTransferLeaseCount(): number {
    this.pruneExpiredTransferLeases();
    return this.transferLeases.size;
  }

  get orphanedArtifactCount(): number {
    return this.orphanedArtifacts.size;
  }

  get retiredArtifactDirCount(): number {
    return this.retiredArtifactDirs.size;
  }

  isArtifactPinned(id: string, revision: string): boolean {
    return this.isArtifactCacheKeyPinned(`${id}\0${revision}`);
  }

  /**
   * R6-M9: Explicitly releases ONLY the caller's exact per-transfer `transferToken`
   * lease without affecting any other concurrent transfer of the same artifact.
   */
  releaseFontTransfer(transferToken: string): boolean {
    if (typeof transferToken !== "string" || transferToken.length === 0) {
      return false;
    }
    this.pruneExpiredTransferLeases();
    return this.releaseArtifactTransferLease(transferToken);
  }

  get activePersistentReaderCount(): number {
    return this.persistentReaders.size;
  }

  get closingPersistentReaderCount(): number {
    return this.closingPersistentReaders.size;
  }

  get quarantinedPersistentReaderCount(): number {
    return this.quarantinedReaders.size;
  }

  /**
   * R7-M5: Awaits currently queued retired artifact/directory deletions on the
   * serialized disk-quota ledger (useful for deterministic teardown & tests).
   */
  async waitForRetiredArtifactCleanups(): Promise<void> {
    await this.diskQuotaChain;
    if (this.pendingArtifactDirRemovals.size > 0) {
      await Promise.allSettled([...this.pendingArtifactDirRemovals]);
    }
  }

  get extractedArtifactDirectory(): string | null {
    return this.extractedArtifactDir;
  }

  get completedTtcExtractionCount(): number {
    return this.completedTtcExtractions;
  }

  get completedMetadataInspectionCount(): number {
    return this.completedMetadataInspections;
  }

  get lastFontDiagnostics(): readonly FontDiagnosticEntry[] {
    return this.lastDiagnostics;
  }

  hasFontId(id: string): boolean {
    return this.allowlist.has(id);
  }

  clearAllowlist(): void {
    this.allowlist.clear();
  }

  invalidateCache(): void {
    this.cacheEpoch++;
    this.cachedScan = null;
    this.metadataInspectionCache.clear();
    this.rawFontShaCache.clear();
    this.extractedFaceCache.clear();
    this.extractedCacheBytes = 0;
    this.extractionPins.clear();
    this.transferLeases.clear();
    this.closeAllPersistentReaders();

    // R7-M5: NEVER clear artifact disk byte accounting before deletion confirms!
    // Move retired artifacts & directory into the serialized quota ledger so their
    // physical bytes remain charged until unlink/rm confirms success or ENOENT.
    for (const artifact of this.extractedArtifactCache.values()) {
      artifact.evicting = true;
      if (!this.orphanedArtifacts.has(artifact.artifactPath)) {
        this.orphanedArtifacts.set(artifact.artifactPath, artifact.sizeBytes);
      }
    }
    this.extractedArtifactCache.clear();

    const artifactDir = this.extractedArtifactDir;
    this.extractedArtifactDir = null;
    this.initArtifactDirPromise = null;
    if (artifactDir !== null && !this.retiredArtifactDirs.has(artifactDir)) {
      this.retiredArtifactDirs.set(artifactDir, 0);
    }

    if (this.orphanedArtifacts.size > 0 || this.retiredArtifactDirs.size > 0) {
      const cleanup = this.runSerializedDiskQuota(() =>
        this.cleanupRetiredArtifactsAndDirs(),
      ).catch(() => {});
      this.pendingArtifactDirRemovals.add(cleanup);
      void cleanup.finally(() => {
        this.pendingArtifactDirRemovals.delete(cleanup);
      });
    }
  }

  /**
   * R6-L1 & R7-M4: Supervises a POSIX helper process group through SIGTERM -> 25ms poll
   * up to `graceMs` -> SIGKILL -> poll until `ESRCH` even if the group leader exited
   * early while a SIGTERM-ignoring grandchild remained alive.
   *
   * Returns `true` when `ESRCH` confirms the entire process group is dead, or `false`
   * if the cleanup deadline expired with processes still alive.
   */
  private async terminateHelperGroup(
    pgid: number,
    graceMs: number = HELPER_GROUP_SIGTERM_GRACE_MS,
    maxWaitMs: number = DEFAULT_FONT_DISPOSE_TIMEOUT_MS,
  ): Promise<boolean> {
    if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 0) {
      this.activeHelperGroups.delete(pgid);
      return true;
    }

    if (this.terminateHelperGroupOverride) {
      const ok = await this.terminateHelperGroupOverride(pgid, graceMs, maxWaitMs);
      if (ok) {
        this.activeHelperGroups.delete(pgid);
      }
      return ok;
    }

    const start = Date.now();
    const boundedGrace = Math.max(0, Math.floor(graceMs));
    const hardDeadline = start + Math.max(boundedGrace + 100, Math.floor(maxWaitMs));

    const sleepPoll = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
      });

    if (!isProcessGroupAlive(pgid)) {
      this.activeHelperGroups.delete(pgid);
      return true;
    }

    try {
      process.kill(-pgid, "SIGTERM");
    } catch {
      if (!isProcessGroupAlive(pgid)) {
        this.activeHelperGroups.delete(pgid);
        return true;
      }
    }

    const graceDeadline = Math.min(hardDeadline, Date.now() + boundedGrace);
    while (Date.now() < graceDeadline) {
      if (!isProcessGroupAlive(pgid)) {
        this.activeHelperGroups.delete(pgid);
        return true;
      }
      await sleepPoll(
        Math.min(HELPER_GROUP_POLL_INTERVAL_MS, Math.max(1, graceDeadline - Date.now())),
      );
    }

    if (!isProcessGroupAlive(pgid)) {
      this.activeHelperGroups.delete(pgid);
      return true;
    }

    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // Ignore ESRCH
    }

    while (Date.now() < hardDeadline) {
      if (!isProcessGroupAlive(pgid)) {
        this.activeHelperGroups.delete(pgid);
        return true;
      }
      await sleepPoll(
        Math.min(HELPER_GROUP_POLL_INTERVAL_MS, Math.max(1, hardDeadline - Date.now())),
      );
    }

    if (!isProcessGroupAlive(pgid)) {
      this.activeHelperGroups.delete(pgid);
      return true;
    }

    return false;
  }

  /**
   * R5-M5 & R6-L1: Synchronously marks the service disposed (rejecting new/queued
   * reads and helper slots), supervises every active helper AND surviving helper
   * process group through SIGTERM -> grace -> SIGKILL -> ESRCH verification, and
   * awaits completion up to `timeoutMs`.
   */
  async dispose(timeoutMs: number = DEFAULT_FONT_DISPOSE_TIMEOUT_MS): Promise<void> {
    this.disposed = true;
    this.cacheEpoch++;
    this.cachedScan = null;
    this.allowlist.clear();
    this.metadataInspectionCache.clear();
    this.rawFontShaCache.clear();
    this.extractedFaceCache.clear();
    this.extractedCacheBytes = 0;
    this.extractionPins.clear();
    this.transferLeases.clear();
    this.extractedArtifactCache.clear();
    this.orphanedArtifacts.clear();
    const retiredDirsToRemove = [...this.retiredArtifactDirs.keys()];
    this.retiredArtifactDirs.clear();
    this.extractedArtifactBytes = 0;
    this.stopQuarantineWatcher();
    const disposeErr = new Error("Font discovery service is disposed");
    this.closeAllPersistentReaders(disposeErr);
    this.rejectAllQueuedReads(disposeErr);
    this.rejectAllQueuedHelperSlots(disposeErr);

    const pendingInitDir = this.initArtifactDirPromise;
    this.initArtifactDirPromise = null;
    if (pendingInitDir !== null) {
      await pendingInitDir.catch(() => undefined);
    }
    const artifactDir = this.extractedArtifactDir;
    this.extractedArtifactDir = null;
    if (artifactDir !== null) {
      retiredDirsToRemove.push(artifactDir);
    }
    if (retiredDirsToRemove.length > 0) {
      await Promise.allSettled(
        retiredDirsToRemove.map((dir) => this.removeArtifactDir(dir).catch(() => {})),
      );
    }
    if (this.pendingArtifactDirRemovals.size > 0) {
      await Promise.allSettled([...this.pendingArtifactDirRemovals]);
    }

    const helpers = [...this.activeHelpers];
    const pgids = new Set<number>([
      ...this.activeHelperGroups,
      ...this.quarantinedHelperGroups,
    ]);
    this.quarantinedHelperGroups.clear();
    this.quarantinedReaders.clear();
    this.quarantinedReaderByPgid.clear();
    for (const helper of helpers) {
      if (process.platform !== "win32" && typeof helper.pid === "number" && helper.pid > 0) {
        pgids.add(helper.pid);
      }
    }

    if (helpers.length === 0 && pgids.size === 0) {
      return;
    }

    const exitPromises: Promise<void>[] = [];
    for (const helper of helpers) {
      const exitPromise = this.helperExitPromises.get(helper);
      if (exitPromise) {
        exitPromises.push(exitPromise);
      }
      terminateHelperChild(helper, "SIGTERM", true);
    }

    const boundedMs = Math.max(0, Math.floor(timeoutMs));
    const graceMs = Math.min(HELPER_GROUP_SIGTERM_GRACE_MS, Math.max(50, Math.floor(boundedMs / 2)));

    const groupPromises: Promise<boolean>[] = [];
    for (const pgid of pgids) {
      groupPromises.push(this.terminateHelperGroup(pgid, graceMs, boundedMs));
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      let hardTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (graceTimer !== null) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
        if (hardTimer !== null) {
          clearTimeout(hardTimer);
          hardTimer = null;
        }
        resolve();
      };

      graceTimer = setTimeout(() => {
        graceTimer = null;
        for (const helper of helpers) {
          if (this.activeHelpers.has(helper)) {
            terminateHelperChild(helper, "SIGKILL", true);
          }
        }
      }, graceMs);
      graceTimer.unref?.();

      hardTimer = setTimeout(finish, boundedMs);
      hardTimer.unref?.();

      void Promise.all<unknown>([
        ...groupPromises,
        ...exitPromises,
        ...this.persistentReaderCleanupPromises.values(),
      ]).then(finish, finish);
    });
  }

  private tryResolvePythonBinary(): string | null {
    if (process.platform === "win32" || this.usePosixDirFdHelperOption === false) {
      return null;
    }
    try {
      return resolveTrustedPythonBinary({
        overridePath: this.pythonBinaryOverride,
      });
    } catch {
      return null;
    }
  }

  private shouldPreferPosixPythonDirFd(): string | null {
    if (this.usePosixDirFdHelperOption === false) {
      return null;
    }
    if (this.usePosixDirFdHelperOption === true || process.platform === "darwin") {
      return this.tryResolvePythonBinary();
    }
    return null;
  }

  private async isLinuxProcFdAvailable(): Promise<boolean> {
    if (process.platform !== "linux" || this.useLinuxProcDirFdOption === false) {
      return false;
    }
    return fs
      .access("/proc/self/fd", fsConstants.R_OK)
      .then(() => true)
      .catch(() => false);
  }

  private acquireHelperSlot(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error("Font discovery service is disposed"));
    }
    if (this.stuckHelperSlots >= this.maxConcurrentHelpers) {
      return Promise.reject(
        new Error("All font discovery helper slots are exhausted by unresponsive process groups"),
      );
    }
    if (this.helperSlotQueue.length === 0 && this.activeHelperSlots < this.maxConcurrentHelpers) {
      this.activeHelperSlots++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.helperSlotQueue.push({ resolve, reject });
      // R6-M11: Reclaim idle persistent readers BEFORE spawning a new helper; the waiter
      // remains queued until the evicted reader's child exit & ESRCH release its slot.
      this.tryEvictIdlePersistentReadersForQueue();
    });
  }

  private tryEvictIdlePersistentReadersForQueue(): void {
    if (this.disposed || this.helperSlotQueue.length === 0) {
      return;
    }
    let needed = Math.max(0, this.helperSlotQueue.length - this.closingPersistentReaders.size);
    while (needed > 0) {
      let victimKey: string | undefined;
      for (const [key, reader] of this.persistentReaders) {
        if (!reader.hasActiveRequest) {
          victimKey = key;
          break;
        }
      }
      if (victimKey === undefined) {
        break;
      }
      const victim = this.persistentReaders.get(victimKey);
      this.persistentReaders.delete(victimKey);
      if (victim) {
        this.closingPersistentReaders.add(victim);
        victim.close(new Error("Evicted idle persistent font reader for helper capacity"));
      }
      needed--;
    }
  }

  private releaseHelperSlot(): void {
    this.activeHelperSlots = Math.max(this.stuckHelperSlots, this.activeHelperSlots - 1);
    if (this.disposed) {
      this.rejectAllQueuedHelperSlots(new Error("Font discovery service is disposed"));
      return;
    }
    if (this.stuckHelperSlots >= this.maxConcurrentHelpers) {
      this.rejectAllQueuedHelperSlots(
        new Error("All font discovery helper slots are exhausted by unresponsive process groups"),
      );
      return;
    }
    while (
      this.helperSlotQueue.length > 0 &&
      this.activeHelperSlots < this.maxConcurrentHelpers
    ) {
      const next = this.helperSlotQueue.shift();
      if (!next) break;
      this.activeHelperSlots++;
      next.resolve();
    }
  }

  private quarantineHelperGroup(pgid: number): boolean {
    if (this.disposed || this.quarantinedHelperGroups.has(pgid)) {
      return false;
    }
    this.quarantinedHelperGroups.add(pgid);
    this.activeHelperGroups.add(pgid);
    this.stuckHelperSlots++;
    if (this.stuckHelperSlots >= this.maxConcurrentHelpers) {
      this.rejectAllQueuedHelperSlots(
        new Error("All font discovery helper slots are exhausted by unresponsive process groups"),
      );
    }
    this.ensureQuarantineWatcher();
    return true;
  }

  private ensureQuarantineWatcher(): void {
    if (this.disposed || this.quarantineWatchTimer !== null || this.quarantinedHelperGroups.size === 0) {
      return;
    }
    const timer = setInterval(() => {
      this.pollQuarantinedHelperGroups();
    }, this.quarantinePollIntervalMs);
    timer.unref?.();
    this.quarantineWatchTimer = timer;
  }

  private stopQuarantineWatcher(): void {
    if (this.quarantineWatchTimer !== null) {
      clearInterval(this.quarantineWatchTimer);
      this.quarantineWatchTimer = null;
    }
  }

  private releaseQuarantinedHelperGroup(pgid: number): void {
    if (!this.quarantinedHelperGroups.delete(pgid)) {
      return;
    }
    this.activeHelperGroups.delete(pgid);
    this.stuckHelperSlots = Math.max(0, this.stuckHelperSlots - 1);
    this.releaseHelperSlot();
  }

  private pollQuarantinedHelperGroups(): void {
    if (this.disposed || this.quarantinedHelperGroups.size === 0) {
      this.stopQuarantineWatcher();
      return;
    }
    for (const pgid of [...this.quarantinedHelperGroups]) {
      const quarantinedReader = this.quarantinedReaderByPgid.get(pgid);
      if (!isProcessGroupAlive(pgid)) {
        if (quarantinedReader) {
          // R7-M7: Wait for confirmed child `close` before reclaiming a quarantined persistent reader slot
          if (quarantinedReader.reader.hasChildClosed) {
            quarantinedReader.reclaim();
          }
        } else {
          this.releaseQuarantinedHelperGroup(pgid);
        }
        continue;
      }
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        if (!isProcessGroupAlive(pgid)) {
          if (quarantinedReader) {
            if (quarantinedReader.reader.hasChildClosed) {
              quarantinedReader.reclaim();
            }
          } else {
            this.releaseQuarantinedHelperGroup(pgid);
          }
        }
      }
    }
    if (this.quarantinedHelperGroups.size === 0) {
      this.stopQuarantineWatcher();
    }
  }

  private rejectAllQueuedHelperSlots(error: Error): void {
    const queued = this.helperSlotQueue.splice(0, this.helperSlotQueue.length);
    for (const waiter of queued) {
      waiter.reject(error);
    }
  }

  private canGrantReadBudget(bytes: number): boolean {
    if (this.inFlightReadBytes + bytes <= this.maxInFlightReadBytes) {
      return true;
    }
    // Guarantee forward progress once all prior reads drain if a single file exceeds a tight cap.
    return this.inFlightReadBytes === 0;
  }

  private acquireReadBudget(bytes: number): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error("Font discovery service is disposed"));
    }
    const reserveBytes = Math.max(1, bytes);
    if (this.readBudgetQueue.length === 0 && this.canGrantReadBudget(reserveBytes)) {
      this.inFlightReadBytes += reserveBytes;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.readBudgetQueue.push({ bytes: reserveBytes, resolve, reject });
    });
  }

  private releaseReadBudget(bytes: number): void {
    const reserveBytes = Math.max(1, bytes);
    this.inFlightReadBytes = Math.max(0, this.inFlightReadBytes - reserveBytes);
    this.pumpReadBudgetQueue();
  }

  private pumpReadBudgetQueue(): void {
    if (this.disposed) {
      this.rejectAllQueuedReads(new Error("Font discovery service is disposed"));
      return;
    }
    while (this.readBudgetQueue.length > 0) {
      const next = this.readBudgetQueue[0];
      if (!this.canGrantReadBudget(next.bytes)) {
        break;
      }
      this.readBudgetQueue.shift();
      this.inFlightReadBytes += next.bytes;
      next.resolve();
    }
  }

  private rejectAllQueuedReads(error: Error): void {
    const queued = this.readBudgetQueue.splice(0, this.readBudgetQueue.length);
    for (const waiter of queued) {
      waiter.reject(error);
    }
  }

  private async runTrackedPythonHelper(options: {
    kind: FontHelperOperationKind;
    pythonBinary: string;
    script: string;
    args: readonly string[];
    maxStdoutBytes: number;
    timeoutMs: number;
  }): Promise<{ readonly stdout: Uint8Array; readonly stderr: string; readonly exitCode: number }> {
    if (this.disposed) {
      throw new Error("Font discovery service is disposed");
    }

    await this.acquireHelperSlot();
    const runState: {
      child: ChildProcess | null;
      pgid: number | null;
      requiresGroupTermination: boolean;
    } = {
      child: null,
      pgid: null,
      requiresGroupTermination: false,
    };
    let slotQuarantined = false;

    try {
      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }

      if (this.onBeforeHelperSpawn) {
        await this.onBeforeHelperSpawn(options.kind);
      }

      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }

      const effectiveTimeoutMs =
        this.helperTimeoutMsOverride !== undefined
          ? this.helperTimeoutMsOverride
          : Math.max(250, options.timeoutMs);

      const helperResult = await new Promise<{
        readonly stdout: Uint8Array;
        readonly stderr: string;
        readonly exitCode: number;
      }>((resolve, reject) => {
        const child = spawn(
          options.pythonBinary,
          ["-I", "-S", "-u", "-c", options.script, ...options.args],
          {
            cwd: "/",
            detached: process.platform !== "win32",
            env: {
              PATH: "/usr/bin:/bin",
              LANG:
                process.env.LANG && process.env.LANG.trim().length > 0
                  ? process.env.LANG
                  : "en_US.UTF-8",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        runState.child = child;
        child.stdout?.on("error", () => {});
        child.stderr?.on("error", () => {});

        const pgid =
          process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0
            ? child.pid
            : null;
        runState.pgid = pgid;
        if (pgid !== null) {
          if (this.activeHelperGroups.size > 0) {
            for (const existingPgid of [...this.activeHelperGroups]) {
              if (!this.quarantinedHelperGroups.has(existingPgid) && !isProcessGroupAlive(existingPgid)) {
                this.activeHelperGroups.delete(existingPgid);
              }
            }
          }
          this.activeHelperGroups.add(pgid);
        }

        let resolveExit!: () => void;
        const exitPromise = new Promise<void>((res) => {
          resolveExit = res;
        });
        this.activeHelpers.add(child);
        this.helperExitPromises.set(child, exitPromise);

        const untrackChild = (): void => {
          this.activeHelpers.delete(child);
          this.helperExitPromises.delete(child);
          if (
            pgid !== null &&
            !this.disposed &&
            !this.quarantinedHelperGroups.has(pgid) &&
            !isProcessGroupAlive(pgid)
          ) {
            this.activeHelperGroups.delete(pgid);
          }
          resolveExit();
        };

        const stdoutChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBuf = "";
        let settled = false;
        let exceededCap = false;

        const finishReject = (err: Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        };

        const finishResolve = (exitCode: number): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const out = new Uint8Array(stdoutBytes);
          let offset = 0;
          for (const chunk of stdoutChunks) {
            out.set(chunk, offset);
            offset += chunk.byteLength;
          }
          resolve({ stdout: out, stderr: stderrBuf, exitCode });
        };

        const timer = setTimeout(() => {
          runState.requiresGroupTermination = true;
          terminateHelperChild(child, "SIGTERM", true);
          finishReject(new Error("Font discovery helper timed out"));
        }, effectiveTimeoutMs);
        timer.unref?.();

        child.stdout?.on("data", (chunk: Buffer) => {
          if (settled || exceededCap) return;
          stdoutBytes += chunk.byteLength;
          if (stdoutBytes > options.maxStdoutBytes) {
            exceededCap = true;
            runState.requiresGroupTermination = true;
            terminateHelperChild(child, "SIGTERM", true);
            finishReject(new Error("Font discovery helper output exceeded maximum size cap"));
            return;
          }
          stdoutChunks.push(chunk);
        });

        child.stderr?.on("data", (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          stderrBuf = (stderrBuf + text).slice(-4096);
        });

        child.on("error", (err) => {
          untrackChild();
          finishReject(err);
        });

        child.on("exit", () => {
          untrackChild();
          if (this.disposed) {
            try {
              child.stdout?.destroy();
            } catch {
              // Ignore
            }
            try {
              child.stderr?.destroy();
            } catch {
              // Ignore
            }
            finishReject(new Error("Font discovery service is disposed"));
          }
        });

        child.on("close", (code) => {
          untrackChild();
          if (this.disposed) {
            finishReject(new Error("Font discovery service is disposed"));
            return;
          }
          finishResolve(typeof code === "number" ? code : 1);
        });
      });

      // R8-M5: On normal leader completion (`close` with code 0 or non-zero), verify
      // no descendant survived in the spawned process group before releasing the slot.
      // Reap any surviving descendants inline, or quarantine the pgid & slot if it
      // survives past the inline cleanup deadline.
      if (runState.pgid !== null) {
        if (isProcessGroupAlive(runState.pgid)) {
          const terminated = await this.terminateHelperGroup(
            runState.pgid,
            this.helperCleanupGraceMs,
            this.helperCleanupTimeoutMs,
          );
          if (!terminated) {
            slotQuarantined = this.quarantineHelperGroup(runState.pgid);
          }
        } else {
          this.activeHelperGroups.delete(runState.pgid);
        }
      }

      return helperResult;
    } catch (err) {
      // R7-M4 & R8-M5: Hold the helper semaphore slot across ALL error paths
      // (timeout, output cap, spawn error, dispose) until process-group termination
      // is confirmed via ESRCH, or quarantine pgid & slot if the deadline expires.
      if (!this.disposed) {
        if (runState.pgid !== null) {
          const mustTerminate =
            runState.requiresGroupTermination || isProcessGroupAlive(runState.pgid);
          if (mustTerminate) {
            const terminated = await this.terminateHelperGroup(
              runState.pgid,
              this.helperCleanupGraceMs,
              this.helperCleanupTimeoutMs,
            );
            if (!terminated) {
              slotQuarantined = this.quarantineHelperGroup(runState.pgid);
            }
          } else {
            this.activeHelperGroups.delete(runState.pgid);
          }
        } else if (runState.requiresGroupTermination && runState.child !== null) {
          terminateHelperChild(runState.child, "SIGKILL", true);
        }
      }
      throw err;
    } finally {
      if (!slotQuarantined) {
        this.releaseHelperSlot();
      }
    }
  }

  /**
   * Discovers validated host font files strictly via a descriptor-relative
   * backend (Linux `/proc/self/fd` or POSIX `python3 -I -S` `openat(dir_fd)`).
   * Returns `[]` if neither descriptor-relative backend is available (R5-M4).
   */
  async discoverFonts(): Promise<ValidatedFontFile[]> {
    if (this.disposed) {
      throw new Error("Font discovery service is disposed");
    }
    return this.getScannedCandidates();
  }

  /**
   * Strictly validates a host-configured custom font path using a true
   * descriptor-relative backend (`O_DIRECTORY | O_NOFOLLOW` on every parent
   * component + `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` on the file), coalescing
   * concurrent inspections of the same normalized path (R6-M4).
   */
  async validateCustomFontPath(rawPath: string): Promise<ValidatedFontFile | null> {
    if (this.disposed) {
      return null;
    }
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

    const coalesceKey = path.normalize(expanded);
    let pending = this.inFlightCustomInspections.get(coalesceKey);
    if (!pending) {
      const created = this.performCustomFontInspection(expanded).finally(() => {
        if (this.inFlightCustomInspections.get(coalesceKey) === created) {
          this.inFlightCustomInspections.delete(coalesceKey);
        }
      });
      this.inFlightCustomInspections.set(coalesceKey, created);
      pending = created;
    }

    return pending;
  }

  private async performCustomFontInspection(expanded: string): Promise<ValidatedFontFile | null> {
    if (this.disposed) {
      return null;
    }
    if (this.onBeforeCustomInspect) {
      await this.onBeforeCustomInspect(expanded);
    }
    if (this.disposed) {
      return null;
    }

    let canonicalPath: string;
    try {
      canonicalPath = await fs.realpath(expanded);
    } catch {
      return null;
    }

    const realExt = path.extname(canonicalPath).toLowerCase();
    if (!ALLOWED_FONT_EXTENSIONS.has(realExt)) {
      return null;
    }

    let validated: ValidatedFontFile | null = null;
    const preferredPython = this.shouldPreferPosixPythonDirFd();
    if (preferredPython) {
      validated = await this.inspectCustomFontViaPythonDirFd(preferredPython, canonicalPath);
    } else if (await this.isLinuxProcFdAvailable()) {
      validated = await this.inspectCustomFontViaLinuxProcFd(canonicalPath);
    } else {
      const secondaryPython = this.tryResolvePythonBinary();
      if (secondaryPython) {
        validated = await this.inspectCustomFontViaPythonDirFd(secondaryPython, canonicalPath);
      }
    }

    this.completedCustomInspections++;
    return validated;
  }

  /**
   * Inspects SFNT/TTC headers + `head`/`hhea`/`OS/2`/`name` tables (~20–60 KiB)
   * on an already-validated font candidate, pinned strictly to `(dev, ino, size, mtimeNs)`
   * with `O_NOFOLLOW`, cached by `(path, revision)`, and coalesced across concurrent
   * callers via `inFlightInspections` (R4-M15). Never spawns an extra helper process.
   */
  private async inspectValidatedFont(file: ValidatedFontFile): Promise<FontFileInspection | null> {
    if (this.disposed || file.backend === "bundled") {
      return null;
    }
    const cacheKey = `${file.path}\0${file.revision}`;
    if (this.metadataInspectionCache.has(cacheKey)) {
      return this.metadataInspectionCache.get(cacheKey) ?? null;
    }

    let pending = this.inFlightInspections.get(cacheKey);
    if (!pending) {
      const epoch = this.cacheEpoch;
      const created = this.performMetadataInspection(file, cacheKey, epoch).finally(() => {
        if (this.inFlightInspections.get(cacheKey) === created) {
          this.inFlightInspections.delete(cacheKey);
        }
      });
      this.inFlightInspections.set(cacheKey, created);
      pending = created;
    }

    return pending;
  }

  private buildMetadataRegisteredView(file: ValidatedFontFile): RegisteredFont {
    return {
      id: file.id,
      path: file.path,
      name: file.name,
      kind: "primary",
      bytes: file.bytes,
      fileBytes: file.bytes,
      faceIndex: 0,
      faceName: null,
      weight: null,
      sourceFormat: file.extension === ".ttc" ? "ttc-raw" : "sfnt",
      dev: file.dev,
      ino: file.ino,
      devStr: file.devStr,
      inoStr: file.inoStr,
      mtimeMs: file.mtimeMs,
      mtimeNs: file.mtimeNs,
      revision: file.revision,
      backend: file.backend,
      rootPath: file.rootPath,
      rootDev: file.rootDev,
      rootIno: file.rootIno,
      rootDevStr: file.rootDevStr,
      rootInoStr: file.rootInoStr,
      relativeSegments: file.relativeSegments,
    };
  }

  private async performMetadataInspection(
    file: ValidatedFontFile,
    cacheKey: string,
    epoch: number,
  ): Promise<FontFileInspection | null> {
    if (this.disposed) {
      return null;
    }
    if (this.onBeforeMetadataInspect) {
      await this.onBeforeMetadataInspect(file.path);
    }
    if (this.disposed) {
      return null;
    }

    let inspection: FontFileInspection | null = null;
    const metaEntry = this.buildMetadataRegisteredView(file);
    try {
      // R6-M10: Strictly route POSIX metadata reads through descriptor-relative
      // `dir_fd` traversal (Linux `/proc/self/fd` or `PersistentPythonFontReader`)
      // rather than racy path-based `fs.promises.open`.
      if (file.backend === "posix-python-dirfd") {
        const pythonBinary = this.tryResolvePythonBinary();
        if (pythonBinary) {
          inspection = await inspectFontBatched(
            (ranges) =>
              this.readRangesViaPersistentPythonReader(pythonBinary, file.id, metaEntry, ranges, {
                evictAllowlistOnError: false,
              }),
            file.bytes,
          );
        }
      } else if (file.backend === "linux-proc-dirfd") {
        if (await this.isLinuxProcFdAvailable()) {
          const handle = await this.openVerifiedFileHandleViaLinuxProcFd(file.id, metaEntry);
          try {
            const parsed = await inspectFontHandle(handle, file.bytes);
            await this.assertFileHandleUnchanged(file.id, metaEntry, handle);
            inspection = parsed;
          } finally {
            await handle.close().catch(() => {});
          }
        }
      }
    } catch {
      inspection = null;
    }

    this.completedMetadataInspections++;

    if (!this.disposed && this.cacheEpoch === epoch) {
      if (this.metadataInspectionCache.size >= 128) {
        const oldest = this.metadataInspectionCache.keys().next().value;
        if (oldest !== undefined) {
          this.metadataInspectionCache.delete(oldest);
        }
      }
      this.metadataInspectionCache.set(cacheKey, inspection);
    }
    return inspection;
  }

  private runSerializedDiskQuota<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.diskQuotaChain.then(fn, fn);
    this.diskQuotaChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * R6-M9: Confirms physical unlink completion (`true` ONLY on success or `ENOENT`).
   * Any non-`ENOENT` error returns `false` so bytes remain charged until deletion succeeds.
   */
  private async tryUnlinkArtifactConfirmed(artifactPath: string): Promise<boolean> {
    try {
      await this.unlinkArtifact(artifactPath);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      return code === "ENOENT";
    }
  }

  /**
   * R7-M5: Confirms physical retired-directory removal (`true` ONLY on success or `ENOENT`).
   */
  private async tryRemoveArtifactDirConfirmed(dirPath: string): Promise<boolean> {
    try {
      await this.removeArtifactDir(dirPath);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      return code === "ENOENT";
    }
  }

  private findRetiredParentDir(artifactPath: string): string | null {
    for (const dirPath of this.retiredArtifactDirs.keys()) {
      if (artifactPath.startsWith(`${dirPath}${path.sep}`)) {
        return dirPath;
      }
    }
    return null;
  }

  private async cleanupRetiredArtifactsAndDirs(): Promise<void> {
    // 1. Confirm-unlink any orphaned/retired artifact files with 0 active readers
    for (const [artifactPath, sizeBytes] of [...this.orphanedArtifacts]) {
      if ((this.activeArtifactReads.get(artifactPath) ?? 0) > 0) {
        continue;
      }
      const unlinked = await this.tryUnlinkArtifactConfirmed(artifactPath);
      if (unlinked && this.orphanedArtifacts.delete(artifactPath)) {
        const retiredDir = this.findRetiredParentDir(artifactPath);
        if (retiredDir !== null) {
          // Hold bytes on the retired directory ledger until directory removal also confirms
          this.retiredArtifactDirs.set(
            retiredDir,
            (this.retiredArtifactDirs.get(retiredDir) ?? 0) + sizeBytes,
          );
        } else {
          this.extractedArtifactBytes = Math.max(0, this.extractedArtifactBytes - sizeBytes);
        }
      }
    }

    // 2. Confirm-remove any retired artifact directories that have no remaining files or active reads
    for (const [dirPath, heldBytes] of [...this.retiredArtifactDirs]) {
      const prefix = `${dirPath}${path.sep}`;
      let stillReferenced = false;
      for (const orphanPath of this.orphanedArtifacts.keys()) {
        if (orphanPath.startsWith(prefix)) {
          stillReferenced = true;
          break;
        }
      }
      if (!stillReferenced) {
        for (const [readPath, count] of this.activeArtifactReads) {
          if (count > 0 && readPath.startsWith(prefix)) {
            stillReferenced = true;
            break;
          }
        }
      }
      if (stillReferenced) {
        continue;
      }
      const removed = await this.tryRemoveArtifactDirConfirmed(dirPath);
      if (removed && this.retiredArtifactDirs.delete(dirPath)) {
        this.extractedArtifactBytes = Math.max(0, this.extractedArtifactBytes - heldBytes);
      }
    }
  }

  private retryOrphanedArtifactDeletions(): Promise<void> {
    return this.cleanupRetiredArtifactsAndDirs();
  }

  private async confirmedDeleteCachedArtifact(
    cacheKey: string,
    entry: ExtractedDiskArtifactCacheEntry,
  ): Promise<boolean> {
    entry.evicting = true;
    if ((this.activeArtifactReads.get(entry.artifactPath) ?? 0) > 0) {
      if (this.extractedArtifactCache.get(cacheKey) === entry) {
        this.extractedArtifactCache.delete(cacheKey);
        // Keep physical bytes charged in `extractedArtifactBytes` until unlink succeeds!
        this.orphanedArtifacts.set(entry.artifactPath, entry.sizeBytes);
      }
      return false;
    }

    const unlinked = await this.tryUnlinkArtifactConfirmed(entry.artifactPath);
    const wasInCache = this.extractedArtifactCache.get(cacheKey) === entry;
    if (wasInCache) {
      this.extractedArtifactCache.delete(cacheKey);
    }
    if (unlinked) {
      if (wasInCache) {
        this.extractedArtifactBytes = Math.max(0, this.extractedArtifactBytes - entry.sizeBytes);
      }
      return true;
    }
    if (wasInCache) {
      // Non-ENOENT unlink failure: retain byte charge in `extractedArtifactBytes` & retry later
      this.orphanedArtifacts.set(entry.artifactPath, entry.sizeBytes);
    }
    return false;
  }

  private async ensureExtractedArtifactDir(): Promise<string> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }
      if (this.extractedArtifactDir !== null) {
        return this.extractedArtifactDir;
      }
      if (this.initArtifactDirPromise !== null) {
        const dir = await this.initArtifactDirPromise;
        if (this.extractedArtifactDir === dir && !this.disposed) {
          return dir;
        }
        continue;
      }

      const epoch = this.cacheEpoch;
      const creating = (async (): Promise<string> => {
        const prefix = path.join(
          this.artifactBaseTmpDir,
          `paseo-ghostty-font-ttc-${process.pid}-${crypto.randomBytes(4).toString("hex")}-`,
        );
        const dir = await fs.mkdtemp(prefix);
        if (process.platform !== "win32") {
          await fs.chmod(dir, 0o700);
        }
        if (this.disposed || this.cacheEpoch !== epoch) {
          await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
          if (this.disposed) {
            throw new Error("Font discovery service is disposed");
          }
          return "";
        }
        this.extractedArtifactDir = dir;
        return dir;
      })();

      this.initArtifactDirPromise = creating;
      try {
        const dir = await creating;
        if (dir.length > 0 && !this.disposed && this.extractedArtifactDir === dir) {
          return dir;
        }
      } finally {
        if (this.initArtifactDirPromise === creating) {
          this.initArtifactDirPromise = null;
        }
      }
    }
    throw new Error("Unable to initialize TTC artifact directory");
  }

  private pruneExpiredTransferLeases(): void {
    const now = this.now();
    for (const [token, lease] of this.transferLeases) {
      if (now >= lease.expiresAt) {
        this.transferLeases.delete(token);
      }
    }
  }

  private isArtifactCacheKeyPinned(cacheKey: string): boolean {
    if ((this.extractionPins.get(cacheKey) ?? 0) > 0) {
      return true;
    }
    this.pruneExpiredTransferLeases();
    for (const lease of this.transferLeases.values()) {
      if (lease.cacheKey === cacheKey) {
        return true;
      }
    }
    return false;
  }

  private acquireExtractionPin(cacheKey: string): void {
    this.extractionPins.set(cacheKey, (this.extractionPins.get(cacheKey) ?? 0) + 1);
  }

  private releaseExtractionPin(cacheKey: string): void {
    const next = (this.extractionPins.get(cacheKey) ?? 0) - 1;
    if (next <= 0) {
      this.extractionPins.delete(cacheKey);
    } else {
      this.extractionPins.set(cacheKey, next);
    }
  }

  private assertTransferLeaseCapacity(): void {
    this.pruneExpiredTransferLeases();
    if (this.transferLeases.size >= this.maxActiveTransferLeases) {
      throw new Error(
        `Too many active font transfer leases (limit ${this.maxActiveTransferLeases})`,
      );
    }
  }

  private acquireArtifactTransferLease(cacheKey: string): string {
    if (this.disposed) {
      throw new Error("Font discovery service is disposed");
    }
    this.assertTransferLeaseCapacity();
    const token = crypto.randomBytes(16).toString("hex");
    this.transferLeases.set(token, {
      cacheKey,
      expiresAt: this.now() + this.artifactTransferLeaseTtlMs,
    });
    return token;
  }

  private refreshArtifactTransferLease(transferToken: string, expectedCacheKey: string): void {
    if (this.disposed) return;
    const lease = this.transferLeases.get(transferToken);
    if (!lease || lease.cacheKey !== expectedCacheKey) return;
    const now = this.now();
    if (now >= lease.expiresAt) {
      this.transferLeases.delete(transferToken);
      return;
    }
    lease.expiresAt = now + this.artifactTransferLeaseTtlMs;
  }

  private releaseArtifactTransferLease(
    transferToken: string,
    expectedCacheKey?: string,
  ): boolean {
    const lease = this.transferLeases.get(transferToken);
    if (!lease) return false;
    if (expectedCacheKey !== undefined && lease.cacheKey !== expectedCacheKey) {
      return false;
    }
    this.transferLeases.delete(transferToken);
    return true;
  }

  private async evictUnpinnedDiskArtifactsFor(
    neededBytes: number,
    excludeCacheKey?: string,
  ): Promise<boolean> {
    await this.retryOrphanedArtifactDeletions();
    this.pruneExpiredTransferLeases();
    const now = this.now();

    // First confirm-unlink any expired, unpinned disk artifacts
    for (const [key, artifact] of [...this.extractedArtifactCache]) {
      if (key === excludeCacheKey || artifact.evicting) continue;
      if (now >= artifact.expiresAt && !this.isArtifactCacheKeyPinned(key)) {
        await this.confirmedDeleteCachedArtifact(key, artifact);
      }
    }

    // Evict oldest unpinned artifacts in LRU order, awaiting confirmed unlink before
    // subtracting bytes so physical disk usage can never exceed quota (R6-M9)
    while (
      this.extractedArtifactBytes + this.reservedDiskBytes + neededBytes >
      this.maxExtractedArtifactDiskBytes
    ) {
      let victimKey: string | undefined;
      let victimEntry: ExtractedDiskArtifactCacheEntry | undefined;
      for (const [key, entry] of this.extractedArtifactCache) {
        if (key === excludeCacheKey || entry.evicting) continue;
        if (
          !this.isArtifactCacheKeyPinned(key) &&
          (this.activeArtifactReads.get(entry.artifactPath) ?? 0) === 0
        ) {
          victimKey = key;
          victimEntry = entry;
          break;
        }
      }
      if (victimKey === undefined || victimEntry === undefined) {
        break;
      }
      await this.confirmedDeleteCachedArtifact(victimKey, victimEntry);
    }

    return (
      this.extractedArtifactBytes + this.reservedDiskBytes + neededBytes <=
      this.maxExtractedArtifactDiskBytes
    );
  }

  /**
   * R5-M8 & R6-M9: Serialized staging disk reservation BEFORE `.part` creation:
   * awaits confirmed unlinks of any evicted artifacts before admitting `reserveBytes`
   * so physical `extractedArtifactBytes + reservedDiskBytes <= maxExtractedArtifactDiskBytes`
   * strictly holds across concurrent extractions and failed unlinks.
   */
  private reserveDiskArtifactBytes(estimatedBytes: number, cacheKey: string): Promise<number> {
    const reserveBytes = Math.max(
      MIN_FONT_FILE_BYTES,
      Math.min(this.maxFontBytes, Math.floor(estimatedBytes)),
    );
    if (reserveBytes > this.maxExtractedArtifactDiskBytes) {
      return Promise.reject(
        new Error(
          `Extracted TTC face (${reserveBytes} bytes) exceeds disk artifact cache limit (${this.maxExtractedArtifactDiskBytes} bytes)`,
        ),
      );
    }
    return this.runSerializedDiskQuota(async () => {
      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }
      if (!(await this.evictUnpinnedDiskArtifactsFor(reserveBytes, cacheKey))) {
        throw new Error("TTC extracted artifact disk cache is full with active transfers");
      }
      if (
        this.extractedArtifactBytes + this.reservedDiskBytes + reserveBytes >
        this.maxExtractedArtifactDiskBytes
      ) {
        throw new Error("TTC extracted artifact disk cache is full with active transfers");
      }
      this.reservedDiskBytes += reserveBytes;
      return reserveBytes;
    });
  }

  private getCachedExtractedFace(cacheKey: string): ExtractedFaceCacheEntry | null {
    const memCached = this.extractedFaceCache.get(cacheKey);
    if (memCached) {
      if (this.now() >= memCached.expiresAt) {
        this.extractedFaceCache.delete(cacheKey);
        this.extractedCacheBytes = Math.max(0, this.extractedCacheBytes - memCached.sizeBytes);
      } else {
        // Refresh LRU order
        this.extractedFaceCache.delete(cacheKey);
        this.extractedFaceCache.set(cacheKey, memCached);
        return memCached;
      }
    }

    const diskCached = this.extractedArtifactCache.get(cacheKey);
    if (diskCached && !diskCached.evicting) {
      if (this.now() >= diskCached.expiresAt && !this.isArtifactCacheKeyPinned(cacheKey)) {
        // R6-M9: Keep physical bytes charged until confirmed unlink finishes
        diskCached.evicting = true;
        void this.runSerializedDiskQuota(() =>
          this.confirmedDeleteCachedArtifact(cacheKey, diskCached),
        );
      } else {
        // Refresh LRU order
        this.extractedArtifactCache.delete(cacheKey);
        this.extractedArtifactCache.set(cacheKey, diskCached);
        return diskCached;
      }
    }

    return null;
  }

  private putCachedExtractedFace(
    cacheKey: string,
    bytes: Uint8Array,
    sha256: string,
    epoch: number,
  ): ExtractedMemoryFaceCacheEntry {
    const entry: ExtractedMemoryFaceCacheEntry = {
      storage: "memory",
      bytes,
      sizeBytes: bytes.byteLength,
      sha256,
      expiresAt: this.now() + EXTRACTED_CACHE_TTL_MS,
    };
    if (
      this.disposed ||
      this.cacheEpoch !== epoch ||
      this.maxExtractedCacheBytes <= 0 ||
      bytes.byteLength > this.maxExtractedCacheBytes
    ) {
      return entry;
    }

    const existing = this.extractedFaceCache.get(cacheKey);
    if (existing) {
      this.extractedFaceCache.delete(cacheKey);
      this.extractedCacheBytes = Math.max(0, this.extractedCacheBytes - existing.sizeBytes);
    }

    while (
      this.extractedFaceCache.size > 0 &&
      this.extractedCacheBytes + bytes.byteLength > this.maxExtractedCacheBytes
    ) {
      const oldestKey = this.extractedFaceCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.extractedFaceCache.get(oldestKey);
      this.extractedFaceCache.delete(oldestKey);
      if (oldest) {
        this.extractedCacheBytes = Math.max(0, this.extractedCacheBytes - oldest.sizeBytes);
      }
    }

    this.extractedFaceCache.set(cacheKey, entry);
    this.extractedCacheBytes += bytes.byteLength;
    return entry;
  }

  private async commitExtractedArtifact(
    cacheKey: string,
    partPath: string,
    finalPath: string,
    sizeBytes: number,
    sha256: string,
    epoch: number,
    reservedHeld: number,
    onReservationConsumed: () => void,
    onRenamed: () => void,
  ): Promise<ExtractedDiskArtifactCacheEntry> {
    return this.runSerializedDiskQuota(async () => {
      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }
      if (this.cacheEpoch !== epoch) {
        throw new Error("Font cache was invalidated during extraction");
      }
      if (sizeBytes > this.maxExtractedArtifactDiskBytes) {
        throw new Error(
          `Extracted TTC face (${sizeBytes} bytes) exceeds disk artifact cache limit (${this.maxExtractedArtifactDiskBytes} bytes)`,
        );
      }

      const existing = this.extractedArtifactCache.get(cacheKey);
      if (existing && existing.artifactPath !== finalPath && !existing.evicting) {
        await this.confirmedDeleteCachedArtifact(cacheKey, existing);
      }

      const extraNeeded = Math.max(0, sizeBytes - reservedHeld);
      if (
        this.extractedArtifactBytes + Math.max(0, this.reservedDiskBytes - reservedHeld) + sizeBytes >
        this.maxExtractedArtifactDiskBytes
      ) {
        await this.evictUnpinnedDiskArtifactsFor(extraNeeded, cacheKey);
      }

      if (
        this.extractedArtifactBytes + Math.max(0, this.reservedDiskBytes - reservedHeld) + sizeBytes >
        this.maxExtractedArtifactDiskBytes
      ) {
        throw new Error("TTC extracted artifact disk cache is full with active transfers");
      }

      await fs.rename(partPath, finalPath);
      onRenamed();
      if (process.platform !== "win32") {
        await fs.chmod(finalPath, 0o600).catch(() => {});
      }

      // Atomically transfer the staging reservation into committed disk cache accounting
      if (reservedHeld > 0) {
        this.reservedDiskBytes = Math.max(0, this.reservedDiskBytes - reservedHeld);
        onReservationConsumed();
      }

      const entry: ExtractedDiskArtifactCacheEntry = {
        storage: "disk",
        artifactPath: finalPath,
        sizeBytes,
        sha256,
        expiresAt: this.now() + EXTRACTED_CACHE_TTL_MS,
        evicting: false,
      };
      this.extractedArtifactCache.set(cacheKey, entry);
      this.extractedArtifactBytes += sizeBytes;
      return entry;
    });
  }

  private putCachedRawFontSha(
    cacheKey: string,
    sizeBytes: number,
    sha256: string,
    epoch: number,
  ): void {
    if (this.disposed || this.cacheEpoch !== epoch) {
      return;
    }
    if (this.rawFontShaCache.has(cacheKey)) {
      this.rawFontShaCache.delete(cacheKey);
    }
    while (this.rawFontShaCache.size >= 128) {
      const oldestKey = this.rawFontShaCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.rawFontShaCache.delete(oldestKey);
    }
    this.rawFontShaCache.set(cacheKey, { sizeBytes, sha256 });
  }

  private async readRangeFromArtifact(
    artifactPath: string,
    offset: number,
    length: number,
  ): Promise<Uint8Array> {
    if (length <= 0) {
      return new Uint8Array(0);
    }
    this.activeArtifactReads.set(
      artifactPath,
      (this.activeArtifactReads.get(artifactPath) ?? 0) + 1,
    );
    let handle: FileHandle | null = null;
    try {
      handle = await fs.open(artifactPath, OPEN_NOFOLLOW_FLAGS);
      const out = new Uint8Array(length);
      let readPos = 0;
      while (readPos < length) {
        const { bytesRead } = await handle.read(
          out,
          readPos,
          length - readPos,
          offset + readPos,
        );
        if (bytesRead <= 0) {
          return out.subarray(0, readPos);
        }
        readPos += bytesRead;
      }
      return out;
    } finally {
      if (handle !== null) {
        await handle.close().catch(() => {});
      }
      const remaining = (this.activeArtifactReads.get(artifactPath) ?? 1) - 1;
      if (remaining <= 0) {
        this.activeArtifactReads.delete(artifactPath);
        if (this.orphanedArtifacts.has(artifactPath)) {
          void this.runSerializedDiskQuota(() => this.retryOrphanedArtifactDeletions());
        }
      } else {
        this.activeArtifactReads.set(artifactPath, remaining);
      }
    }
  }

  /**
   * Discovers local fonts across primary, symbol, emoji, and CJK roles (including
   * TTC single-face selection/extraction metadata and font diagnostics), registers
   * opaque IDs in the internal allowlist, and returns `{ fonts, diagnostics }`.
   */
  async listFontsWithDiagnostics(
    options?: ListFontsOptions,
  ): Promise<ListFontsWithDiagnosticsResult> {
    if (this.disposed) {
      throw new Error("Font discovery service is disposed");
    }

    const candidates = await this.getScannedCandidates();
    const selectedPaths = new Set<string>();
    const descriptors: FontDescriptor[] = [];
    const diagnostics: FontDiagnosticEntry[] = [];

    const registerFileDescriptor = (params: {
      readonly slot: string;
      readonly file: ValidatedFontFile;
      readonly kind: FontKind;
      readonly displayName: string;
      readonly faceIndex: number;
      readonly faceName: string | null;
      readonly weight: number | null;
      readonly sourceFormat: FontSourceFormat;
      readonly deliveredBytes: number;
      readonly metrics?: FontMetrics;
      readonly status?: "discovered" | "fallback";
      readonly reason?: string | null;
      readonly markPathSelected?: boolean;
    }): void => {
      const {
        slot,
        file,
        kind,
        displayName,
        faceIndex,
        faceName,
        weight,
        sourceFormat,
        deliveredBytes,
        metrics,
        status = "discovered",
        reason = null,
        markPathSelected = true,
      } = params;

      if (markPathSelected) {
        selectedPaths.add(file.path);
      }

      const id = createOpaqueFontId(file.path, faceIndex);
      const revision = createFontRevision(
        file.devStr,
        file.inoStr,
        file.bytes,
        file.mtimeNs,
        faceIndex,
      );
      const cacheKey = `${id}\0${revision}`;
      const cachedExtracted =
        sourceFormat === "ttc-extracted"
          ? this.getCachedExtractedFace(cacheKey)
          : null;
      const cachedRawSha =
        sourceFormat !== "ttc-extracted" ? (this.rawFontShaCache.get(cacheKey) ?? null) : null;
      const knownSha256 = cachedExtracted?.sha256 ?? cachedRawSha?.sha256;

      const normalizedWeight =
        weight !== null &&
        Number.isInteger(weight) &&
        weight >= 100 &&
        weight <= 1000
          ? weight
          : null;
      const effectiveDeliveredBytes =
        cachedExtracted !== null ? cachedExtracted.sizeBytes : deliveredBytes;

      this.registerAllowlistEntry({
        id,
        path: file.path,
        name: displayName,
        kind,
        bytes: effectiveDeliveredBytes,
        fileBytes: file.bytes,
        faceIndex,
        faceName,
        weight: normalizedWeight,
        sourceFormat,
        metrics,
        dev: file.dev,
        ino: file.ino,
        devStr: file.devStr,
        inoStr: file.inoStr,
        mtimeMs: file.mtimeMs,
        mtimeNs: file.mtimeNs,
        revision,
        backend: file.backend,
        rootPath: file.rootPath,
        rootDev: file.rootDev,
        rootIno: file.rootIno,
        rootDevStr: file.rootDevStr,
        rootInoStr: file.rootInoStr,
        relativeSegments: file.relativeSegments,
      });

      descriptors.push({
        id,
        name: displayName,
        kind,
        bytes: effectiveDeliveredBytes,
        revision,
        faceIndex,
        faceName,
        weight: normalizedWeight,
        sourceFormat,
        ...(knownSha256 ? { sha256: knownSha256 } : {}),
        fileSizeBytes: file.bytes,
        chunkedRecommended:
          effectiveDeliveredBytes > CHUNKED_RECOMMENDED_THRESHOLD_BYTES,
        ...(metrics ? { metrics } : {}),
      });

      diagnostics.push({
        slot,
        familyName: displayName,
        faceName,
        filePath: file.path,
        faceIndex,
        fileSizeBytes: file.bytes,
        deliveredSizeBytes: effectiveDeliveredBytes,
        sourceFormat,
        status,
        reason,
      });
    };

    const registerSimple = (
      slot: string,
      file: ValidatedFontFile,
      kind: FontKind,
      nameOverride?: string,
    ): void => {
      registerFileDescriptor({
        slot,
        file,
        kind,
        displayName: nameOverride ?? file.name,
        faceIndex: 0,
        faceName: null,
        weight: null,
        sourceFormat: file.extension === ".ttc" ? "ttc-raw" : "sfnt",
        deliveredBytes: file.bytes,
      });
    };

    // 1. Primary monospace font (host custom path takes precedence, then preferredFamily, then built-in ranking)
    let primary: ValidatedFontFile | null = null;
    if (options?.customFontPath && options.customFontPath.trim().length > 0) {
      primary = await this.validateCustomFontPath(options.customFontPath);
      if (!primary) {
        diagnostics.push({
          slot: "primary-custom",
          familyName: options.customFontPath.trim(),
          faceName: null,
          filePath: options.customFontPath.trim(),
          faceIndex: 0,
          fileSizeBytes: 0,
          deliveredSizeBytes: 0,
          sourceFormat: "none",
          status: "skipped",
          reason: "Custom font path was invalid, unreadable, or exceeded size limits",
        });
      }
    }

    if (!primary && options?.preferredFamily && options.preferredFamily.trim().length > 0) {
      const preferredToken = normalizeFontToken(options.preferredFamily);
      if (preferredToken.length > 0) {
        primary = selectBestCandidate(candidates, selectedPaths, (candidate) => {
          if (isIconOrEmojiOnly(candidate.normalizedName)) return null;
          if (!candidate.normalizedName.includes(preferredToken)) return null;
          const prefixBonus = candidate.normalizedName.startsWith(preferredToken) ? 500 : 0;
          const exactBonus = candidate.normalizedName === preferredToken ? 1000 : 0;
          return (
            10000 +
            exactBonus +
            prefixBonus +
            computeNerdPrimaryBonus(candidate) +
            computeStyleScore(candidate.normalizedName, candidate.extension)
          );
        });
      }
    }

    if (!primary) {
      primary = selectBestCandidate(candidates, selectedPaths, (candidate) => {
        if (isIconOrEmojiOnly(candidate.normalizedName)) return null;
        const baseScore = scorePriorityMatch(candidate, PRIMARY_FAMILY_PRIORITIES);
        return baseScore === null ? null : baseScore + computeNerdPrimaryBonus(candidate);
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
          return (
            100 +
            computeNerdPrimaryBonus(candidate) +
            computeStyleScore(candidate.normalizedName, candidate.extension)
          );
        }
        return null;
      });
    }

    if (primary) {
      const primaryInspection = await this.inspectValidatedFont(primary);
      const collectionFaces = primaryInspection?.format === "ttc" ? primaryInspection.faces : [];
      const monoFace = selectBestMonospaceFace(collectionFaces, options?.preferredFamily);
      const extractedFace =
        monoFace && monoFace.estimatedFaceBytes <= this.maxFontBytes ? monoFace : null;
      const primaryFace =
        extractedFace ??
        (primaryInspection?.format === "sfnt" ? primaryInspection.faces[0] : null);
      const regularWeight = primaryFace?.weightClass ?? 400;
      const nameStyle = MONOSPACE_STYLE_SUFFIX.exec(primary.name);
      const primaryBold = primaryFace?.weightClass != null
        ? regularWeight >= 550
        : /bold|black|heavy/i.test(nameStyle?.[1] ?? "");
      const primaryItalic = primaryFace?.isItalic ?? Boolean(nameStyle?.[2]);
      registerFileDescriptor({
        slot: "primary",
        file: primary,
        kind: "primary",
        displayName: normalizePrimaryFontLabel(primary.name, {
          bold: primaryBold,
          italic: primaryItalic,
        }),
        faceIndex: primaryFace?.faceIndex ?? 0,
        faceName:
          primaryFace?.fullName || primaryFace?.postScriptName || extractedFace?.familyName || null,
        weight: primaryFace?.weightClass ?? null,
        sourceFormat: extractedFace ? "ttc-extracted" : primary.extension === ".ttc" ? "ttc-raw" : "sfnt",
        deliveredBytes: extractedFace?.estimatedFaceBytes ?? primary.bytes,
        metrics: primaryFace?.metrics ?? undefined,
      });

      const eligibleCollectionFaces = collectionFaces.filter(
        (face) => face.estimatedFaceBytes <= this.maxFontBytes,
      );
      const baseFamilyStem = getMonospaceFamilyStem(primary.name);
      const metadataFamilyStem = getMonospaceFamilyStem(primaryFace?.familyName ?? "");
      const primaryDirectory = path.dirname(primary.path);
      const checkedPaths = new Set(selectedPaths);

      for (const styled of PRIMARY_STYLES) {
        if (styled.bold === primaryBold && styled.italic === primaryItalic) {
          continue;
        }
        const slot = "primary-" + styled.style;
        const styledFace = extractedFace
          ? selectBestMonospaceStyledFace(eligibleCollectionFaces, extractedFace, styled.style)
          : null;
        if (styledFace) {
          registerFileDescriptor({
            slot,
            file: primary,
            kind: "primary",
            displayName: normalizePrimaryFontLabel(primary.name, styled),
            faceIndex: styledFace.faceIndex,
            faceName: styledFace.fullName || styledFace.postScriptName || styledFace.familyName || null,
            weight: styledFace.weightClass,
            sourceFormat: "ttc-extracted",
            deliveredBytes: styledFace.estimatedFaceBytes,
            metrics: styledFace.metrics ?? undefined,
          });
          continue;
        }
        if (!baseFamilyStem) {
          continue;
        }

        // Retry lower-ranked filenames when parsed metadata rules out a sibling.
        const scoreSibling = (candidate: ValidatedFontFile): number | null => {
          if (candidate.extension === ".ttc" || !candidate.normalizedName.startsWith(baseFamilyStem)) {
            return null;
          }
          const suffix = candidate.normalizedName.slice(baseFamilyStem.length);
          if (!styled.suffix.test(suffix)) {
            return null;
          }
          const sameDirectory = path.dirname(candidate.path) === primaryDirectory;
          const sameExtension = candidate.extension === primary.extension;
          const locationScore = (sameDirectory ? 8 : 0) + (sameExtension ? 4 : 0);
          if (styled.style === "italic") {
            const matchesWeight = suffix.startsWith("medium") === (regularWeight >= 450);
            return locationScore + (matchesWeight ? 2 : 0) + (suffix.endsWith("italic") ? 1 : 0);
          }
          return locationScore + (suffix.startsWith("bold") ? 1 : 0);
        };
        while (true) {
          const sibling = selectBestCandidate(candidates, checkedPaths, scoreSibling);
          if (!sibling) {
            break;
          }
          checkedPaths.add(sibling.path);
          const inspection = await this.inspectValidatedFont(sibling);
          if (inspection?.format === "ttc") {
            continue;
          }
          const face = inspection?.faces[0];
          const siblingFamilyStem = getMonospaceFamilyStem(face?.familyName ?? "");
          if (
            face &&
            (!matchesMonospaceFaceStyle(face, regularWeight, styled.style) ||
              (metadataFamilyStem && siblingFamilyStem && metadataFamilyStem !== siblingFamilyStem))
          ) {
            continue;
          }

          const suffix = sibling.normalizedName.slice(baseFamilyStem.length);
          const fallbackWeight = styled.bold ? (suffix.startsWith("bold") ? 700 : 600) : regularWeight;
          registerFileDescriptor({
            slot,
            file: sibling,
            kind: "primary",
            displayName: normalizePrimaryFontLabel(sibling.name, styled),
            faceIndex: 0,
            faceName: face?.fullName || face?.postScriptName || null,
            weight: face?.weightClass ?? fallbackWeight,
            sourceFormat: "sfnt",
            deliveredBytes: sibling.bytes,
            metrics: face?.metrics ?? undefined,
          });
          break;
        }
      }
    }

    const registerBundled = (
      slot: string,
      source: BundledFontSource,
      kind: FontKind,
      virtualPath: string,
      reason: string | null = null,
    ): boolean => {
      if (
        !source.available ||
        source.bytes < MIN_FONT_FILE_BYTES ||
        source.bytes > this.maxFontBytes
      ) {
        return false;
      }
      this.registerAllowlistEntry({
        id: source.id,
        path: virtualPath,
        name: source.name,
        kind,
        bytes: source.bytes,
        fileBytes: source.bytes,
        faceIndex: 0,
        faceName: source.name,
        weight: 400,
        sourceFormat: "bundled",
        dev: 0,
        ino: 0,
        devStr: "0",
        inoStr: "0",
        mtimeMs: 0,
        mtimeNs: "0",
        revision: source.revision,
        backend: "bundled",
        rootPath: null,
        rootDev: null,
        rootIno: null,
        rootDevStr: null,
        rootInoStr: null,
        relativeSegments: [],
      });
      descriptors.push({
        id: source.id,
        name: source.name,
        kind,
        bytes: source.bytes,
        revision: source.revision,
        faceIndex: 0,
        faceName: source.name,
        weight: 400,
        sourceFormat: "bundled",
        fileSizeBytes: source.bytes,
        chunkedRecommended: source.bytes > CHUNKED_RECOMMENDED_THRESHOLD_BYTES,
      });
      diagnostics.push({
        slot,
        familyName: source.name,
        faceName: source.name,
        filePath: virtualPath,
        faceIndex: 0,
        fileSizeBytes: source.bytes,
        deliveredSizeBytes: source.bytes,
        sourceFormat: "bundled",
        status: "bundled",
        reason,
      });
      return true;
    };

    // 2. Dedicated Nerd Symbols font (host preferred, else bundled MIT Symbols Nerd Font,
    //    else host Nerd-patched fallback) labeled "Symbols Nerd Font" so restty@0.3.0
    //    activates Ghostty's NERD_CONSTRAINTS & Powerline rendering.
    const hostNerdSymbols = selectBestCandidate(candidates, selectedPaths, (candidate) => {
      if (!isDedicatedNerdSymbolsFont(candidate)) return null;
      const nonMonoBonus = candidate.normalizedName.includes("mono") ? 0 : 50;
      return 1000 + nonMonoBonus + computeStyleScore(candidate.normalizedName, candidate.extension);
    });
    if (hostNerdSymbols) {
      registerSimple("symbol-nerd", hostNerdSymbols, "symbol", BUNDLED_NERD_SYMBOLS_FONT_NAME);
    } else if (
      !registerBundled(
        "symbol-nerd",
        this.bundledNerdSymbols,
        "symbol",
        "bundled://SymbolsNerdFont-Regular.ttf",
        "Using bundled Symbols Nerd Font",
      )
    ) {
      const hostNerdFallback = selectBestCandidate(candidates, selectedPaths, (candidate) => {
        if (!isNerdPatchedFontName(candidate.name)) return null;
        return 500 + computeStyleScore(candidate.normalizedName, candidate.extension);
      });
      if (hostNerdFallback) {
        registerSimple("symbol-nerd", hostNerdFallback, "symbol");
      }
    }

    // 3. Emoji fallback (compact non-sbix host emoji preferred, else bundled SIL OFL 1.1 Noto Color Emoji)
    //    registered BEFORE giant CJK fonts so emoji never misses cache and triggers restty's
    //    Canvas2D native Apple/Windows/Linux Color Emoji rendering without shipping 180 MiB Apple Color Emoji.ttc.
    const emoji = selectBestCandidate(candidates, selectedPaths, (candidate) => {
      if (candidate.normalizedName.includes("applecoloremoji")) {
        return null;
      }
      if (this.bundledEmoji.available && candidate.bytes > this.maxSingleShotBytes) {
        return null;
      }
      return scorePriorityMatch(candidate, EMOJI_FAMILY_PRIORITIES);
    });
    if (emoji) {
      registerSimple("emoji", emoji, "emoji");
    } else {
      registerBundled(
        "emoji",
        this.bundledEmoji,
        "emoji",
        "bundled://NotoEmoji[wght].ttf",
        "Using bundled Noto Color Emoji (host emoji unavailable, Apple sbix TTC skipped, or > 24 MiB)",
      );
    }

    // 4. General host system symbol fallback (Apple Symbols, Noto Sans Symbols 2, etc.)
    const systemSymbol = selectBestCandidate(candidates, selectedPaths, (candidate) =>
      scorePriorityMatch(candidate, SYSTEM_SYMBOL_FAMILY_PRIORITIES),
    );
    if (systemSymbol) {
      registerSimple(
        "symbol-system",
        systemSymbol,
        "symbol",
        systemSymbol.normalizedName.includes("notosanssymbols2")
          ? BUNDLED_SYMBOLS2_FONT_NAME
          : undefined,
      );
    }

    // 5. Noto Sans Symbols 2 fallback (covers technical, clock, dingbat, and geometric
    //    Unicode symbols absent from macOS Apple Symbols.ttf)
    if (!systemSymbol || !systemSymbol.normalizedName.includes("notosanssymbols2")) {
      const hostSymbols2 = selectBestCandidate(candidates, selectedPaths, (candidate) => {
        if (!candidate.normalizedName.includes("notosanssymbols2")) return null;
        return 1000 + computeStyleScore(candidate.normalizedName, candidate.extension);
      });
      if (hostSymbols2) {
        registerSimple("symbol-symbols2", hostSymbols2, "symbol", BUNDLED_SYMBOLS2_FONT_NAME);
      } else {
        registerBundled(
          "symbol-symbols2",
          this.bundledSymbols2,
          "symbol",
          "bundled://NotoSansSymbols2-Regular.ttf",
          "Using bundled Noto Sans Symbols 2",
        );
      }
    }

    // 6. CJK Regular (+ optional CJK Bold) fallback with TTC face selection & WIDE_FONT_HINTS label
    let cjk: ValidatedFontFile | null = null;
    if (options?.preferredCjkFamily && options.preferredCjkFamily.trim().length > 0) {
      const preferredCjkToken = normalizeFontToken(options.preferredCjkFamily);
      if (preferredCjkToken.length > 0) {
        cjk = selectBestCandidate(candidates, selectedPaths, (candidate) => {
          if (isIconOrEmojiOnly(candidate.normalizedName)) return null;
          if (!candidate.normalizedName.includes(preferredCjkToken)) return null;
          const prefixBonus = candidate.normalizedName.startsWith(preferredCjkToken) ? 500 : 0;
          const exactBonus = candidate.normalizedName === preferredCjkToken ? 1000 : 0;
          return (
            10000 +
            exactBonus +
            prefixBonus +
            computeStyleScore(candidate.normalizedName, candidate.extension)
          );
        });
      }
    }

    if (!cjk) {
      cjk = selectBestCandidate(candidates, selectedPaths, (candidate) => {
        const base = scorePriorityMatch(candidate, CJK_FAMILY_PRIORITIES);
        if (base === null) return null;
        const scBonus = candidate.normalizedName.includes("sc") ? 100 : 0;
        const mediumOverLightBonus =
          candidate.normalizedName.includes("stheiti") && candidate.normalizedName.includes("medium")
            ? 120
            : 0;
        return base + scBonus + mediumOverLightBonus;
      });
    }

    if (cjk) {
      const cjkInspection = await this.inspectValidatedFont(cjk);
      if (cjkInspection?.format === "ttc" && cjkInspection.faces.length > 0) {
        const regularFace = selectBestCjkRegularFace(
          cjkInspection.faces,
          options?.preferredCjkFamily,
        );
        if (regularFace && regularFace.estimatedFaceBytes <= this.maxFontBytes) {
          const regularBaseName = regularFace.familyName || cjk.name;
          const regularLabel = normalizeCjkFontLabel(regularBaseName);
          registerFileDescriptor({
            slot: "cjk",
            file: cjk,
            kind: "cjk",
            displayName: regularLabel,
            faceIndex: regularFace.faceIndex,
            faceName:
              regularFace.fullName ||
              regularFace.postScriptName ||
              regularFace.familyName ||
              null,
            weight: regularFace.weightClass,
            sourceFormat: "ttc-extracted",
            deliveredBytes: regularFace.estimatedFaceBytes,
            metrics: regularFace.metrics ?? undefined,
          });

          // Optional Slot 6b: CJK Bold / Semibold face from the same TTC (e.g. PingFang SC Face [8])
          const boldFace = selectBestCjkBoldFace(cjkInspection.faces, regularFace);
          if (boldFace && boldFace.estimatedFaceBytes <= this.maxFontBytes) {
            const boldBaseName = boldFace.familyName || regularFace.familyName || cjk.name;
            const boldLabel = normalizeCjkFontLabel(boldBaseName, { bold: true });
            registerFileDescriptor({
              slot: "cjk-bold",
              file: cjk,
              kind: "cjk",
              displayName: boldLabel,
              faceIndex: boldFace.faceIndex,
              faceName:
                boldFace.fullName || boldFace.postScriptName || boldFace.familyName || null,
              weight: boldFace.weightClass,
              sourceFormat: "ttc-extracted",
              deliveredBytes: boldFace.estimatedFaceBytes,
              metrics: boldFace.metrics ?? undefined,
              markPathSelected: false,
            });
          }
        } else {
          registerFileDescriptor({
            slot: "cjk",
            file: cjk,
            kind: "cjk",
            displayName: normalizeCjkFontLabel(cjk.name),
            faceIndex: 0,
            faceName: null,
            weight: null,
            sourceFormat: "ttc-raw",
            deliveredBytes: cjk.bytes,
          });
        }
      } else {
        const sfntFace: FontFaceMetadata | null = cjkInspection?.faces[0] ?? null;
        const regularLabel = normalizeCjkFontLabel(sfntFace?.familyName || cjk.name);
        registerFileDescriptor({
          slot: "cjk",
          file: cjk,
          kind: "cjk",
          displayName: regularLabel,
          faceIndex: 0,
          faceName: sfntFace ? sfntFace.fullName || sfntFace.postScriptName || null : null,
          weight: sfntFace?.weightClass ?? null,
          sourceFormat: cjk.extension === ".ttc" ? "ttc-raw" : "sfnt",
          deliveredBytes: cjk.bytes,
          metrics: sfntFace?.metrics ?? undefined,
        });

        // Optional sibling Bold non-TTC CJK font (e.g., NotoSansCJKsc-Bold.otf alongside Regular)
        const baseFamilyStem = cjk.normalizedName.replace(
          /(?:regular|normal|book|medium|light)$/i,
          "",
        );
        if (baseFamilyStem.length >= 4) {
          const siblingBold = selectBestCandidate(candidates, selectedPaths, (candidate) => {
            if (isIconOrEmojiOnly(candidate.normalizedName)) return null;
            if (!candidate.normalizedName.startsWith(baseFamilyStem)) return null;
            if (
              candidate.normalizedName.includes("italic") ||
              candidate.normalizedName.includes("oblique") ||
              candidate.normalizedName.includes("black") ||
              candidate.normalizedName.includes("heavy")
            ) {
              return null;
            }
            if (
              candidate.normalizedName.includes("bold") ||
              candidate.normalizedName.includes("semibold") ||
              candidate.normalizedName.includes("demibold")
            ) {
              return candidate.normalizedName.includes("bold") ? 2000 : 1800;
            }
            return null;
          });
          if (siblingBold) {
            const boldInspection = await this.inspectValidatedFont(siblingBold);
            const boldFace = boldInspection?.faces[0] ?? null;
            const boldLabel = normalizeCjkFontLabel(
              boldFace?.familyName || sfntFace?.familyName || cjk.name,
              { bold: true },
            );
            registerFileDescriptor({
              slot: "cjk-bold",
              file: siblingBold,
              kind: "cjk",
              displayName: boldLabel,
              faceIndex: 0,
              faceName: boldFace ? boldFace.fullName || boldFace.postScriptName || null : null,
              weight: boldFace?.weightClass ?? 700,
              sourceFormat: siblingBold.extension === ".ttc" ? "ttc-raw" : "sfnt",
              deliveredBytes: siblingBold.bytes,
              metrics: boldFace?.metrics ?? undefined,
            });
          }
        }
      }
    }

    // Append skipped oversized host fonts (> maxFontBytes) to diagnostics for transparency
    for (const skipped of this.lastSkippedOversized) {
      diagnostics.push({
        slot: "skipped-oversized",
        familyName: skipped.name,
        faceName: null,
        filePath: skipped.path,
        faceIndex: 0,
        fileSizeBytes: skipped.bytes,
        deliveredSizeBytes: 0,
        sourceFormat: skipped.path.toLowerCase().endsWith(".ttc") ? "ttc-raw" : "sfnt",
        status: "skipped",
        reason: skipped.reason,
      });
    }

    this.lastDiagnostics = diagnostics;
    return { fonts: descriptors, diagnostics };
  }

  /**
   * Discovers local fonts across primary, symbol, emoji, and CJK roles,
   * returning descriptors without exposing filesystem paths.
   */
  async listFonts(options?: ListFontsOptions): Promise<FontDescriptor[]> {
    const result = await this.listFontsWithDiagnostics(options);
    return result.fonts;
  }

  private deleteAllowlistEntryIfSame(id: string, entry: RegisteredFont): void {
    if (this.allowlist.get(id) === entry) {
      this.allowlist.delete(id);
    }
  }

  private validateAllowlistLookup(id: string, expectedRevision?: string): RegisteredFont {
    if (this.disposed) {
      throw new Error("Font discovery service is disposed");
    }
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
      this.deleteAllowlistEntryIfSame(id, entry);
      throw new Error("Registered font has a disallowed extension");
    }

    return entry;
  }

  private readCoalescedFullFont(entry: RegisteredFont): Promise<Uint8Array> {
    // R4-M14: Key in-flight reads strictly by resolved `${entry.id}\0${entry.revision}`
    // even when callers omit `revision`, preventing cross-revision coalescing races.
    const coalesceKey = `${entry.id}\0${entry.revision}`;
    let sharedPromise = this.inFlightReads.get(coalesceKey);
    if (!sharedPromise) {
      const created = this.executeBudgetedRead(entry.id, entry).finally(() => {
        if (this.inFlightReads.get(coalesceKey) === created) {
          this.inFlightReads.delete(coalesceKey);
        }
      });
      this.inFlightReads.set(coalesceKey, created);
      sharedPromise = created;
    }
    return sharedPromise;
  }

  /**
   * Reads raw font bytes strictly for a previously discovered, allowlisted
   * opaque font ID via the exact descriptor-relative backend that registered it
   * (NEVER falling back to pathname-based opening — R5-M4):
   * - rejects delivered fonts `> MAX_SINGLE_SHOT_FONT_BYTES` (24 MiB), instructing
   *   callers to stream via `readFontChunk`
   * - extracts standalone single-face SFNT buffers for `ttc-extracted` descriptors
   *   backed by the 96 MiB in-memory LRU or 320 MiB streaming disk artifact cache
   * - coalesces concurrent reads by `${entry.id}\0${entry.revision}` (R4-M14) and returns
   *   a fresh `.slice()` copy to each caller (R5-M5)
   */
  async readFontById(id: string, expectedRevision?: string): Promise<Uint8Array> {
    const entry = this.validateAllowlistLookup(id, expectedRevision);

    if (entry.bytes > this.maxSingleShotBytes) {
      throw new Error(
        `Registered font exceeds ${Math.round(this.maxSingleShotBytes / (1024 * 1024))} MiB single-shot limit; use readFontChunk instead`,
      );
    }

    if (entry.sourceFormat === "ttc-extracted") {
      const extracted = await this.getOrExtractTtcFace(entry.id, entry);
      if (extracted.storage === "memory") {
        return extracted.bytes.slice();
      }
      return this.readExtractedArtifactChunk(entry.id, entry, extracted, 0, extracted.sizeBytes);
    }

    const bytes = await this.readCoalescedFullFont(entry);
    return bytes.slice();
  }

  /**
   * Reads a bounded byte chunk `[offset, offset + length)` (up to 4 MiB) for an
   * allowlisted font up to 256 MiB:
   * - bundled fonts: slices cleanly
   * - `ttc-extracted` faces: extracts standalone SFNT ONCE into either the 96 MiB
   *   in-memory LRU (`<= maxExtractedCacheBytes`) or a private 0o600 streaming disk
   *   artifact (`> maxExtractedCacheBytes`, R4-H5) and reads exact `[offset, offset + len)`
   * - raw SFNT / non-TTC files: performs direct positional `pread` via the exact
   *   descriptor-relative backend with ZERO full-file buffering in RAM!
   */
  async readFontChunk(
    id: string,
    expectedRevision: string | undefined,
    offset: number,
    length: number,
    transferToken?: string,
  ): Promise<Uint8Array> {
    const entry = this.validateAllowlistLookup(id, expectedRevision);

    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > this.maxFontBytes
    ) {
      throw new Error("Invalid font chunk offset");
    }
    if (
      !Number.isInteger(length) ||
      length < 1 ||
      length > MAX_FONT_CHUNK_BYTES
    ) {
      throw new Error(`Invalid font chunk length (expected 1..${MAX_FONT_CHUNK_BYTES})`);
    }

    const cacheKey = `${entry.id}\0${entry.revision}`;

    if (offset >= entry.bytes) {
      if (entry.sourceFormat === "ttc-extracted" && transferToken) {
        this.releaseArtifactTransferLease(transferToken, cacheKey);
      }
      return new Uint8Array(0);
    }

    const clampedLength = Math.min(length, entry.bytes - offset);

    if (entry.backend === "bundled") {
      const fullBytes = await this.readCoalescedFullFont(entry);
      return fullBytes.slice(offset, offset + clampedLength);
    }

    if (entry.sourceFormat === "ttc-extracted") {
      const extracted = await this.getOrExtractTtcFace(entry.id, entry);
      if (offset >= extracted.sizeBytes) {
        if (extracted.storage === "disk" && transferToken) {
          this.releaseArtifactTransferLease(transferToken, cacheKey);
        }
        return new Uint8Array(0);
      }
      const sliceLen = Math.min(clampedLength, extracted.sizeBytes - offset);
      if (extracted.storage === "memory") {
        return extracted.bytes.slice(offset, offset + sliceLen);
      }
      if (transferToken) {
        this.refreshArtifactTransferLease(transferToken, cacheKey);
      }
      const chunk = await this.readExtractedArtifactChunk(
        entry.id,
        entry,
        extracted,
        offset,
        sliceLen,
      );
      if (transferToken && offset + chunk.byteLength >= extracted.sizeBytes) {
        this.releaseArtifactTransferLease(transferToken, cacheKey);
      }
      return chunk;
    }

    return this.executeBudgetedRangeRead(entry.id, entry, offset, clampedLength);
  }

  /**
   * R4-M13, R5-M8 & R6-M9: Returns authoritative `{ id, revision, sizeBytes, sha256, sourceFormat, transferToken? }`
   * BEFORE chunked transfer begins:
   * - bundled fonts: exact bundled `sizeBytes` + `sha256`
   * - `ttc-extracted` faces: ensures single extraction (memory LRU or streaming temp
   *   artifact), issues a unique CSPRNG `transferToken` for BOTH cold and warm disk
   *   artifacts so concurrent transfers have isolated leases, and returns exact `sizeBytes` + `sha256`
   * - raw disk fonts: streams in bounded 2 MiB chunks strictly via descriptor-relative
   *   `dir_fd` traversal (Linux `/proc/self/fd` or `PersistentPythonFontReader` on POSIX)
   *   with ZERO full-file RAM buffer and caches `(id, revision) -> sha256`.
   */
  async statFontTransfer(
    id: string,
    expectedRevision?: string,
  ): Promise<StatFontTransferOutput> {
    const entry = this.validateAllowlistLookup(id, expectedRevision);
    const cacheKey = `${entry.id}\0${entry.revision}`;
    const epoch = this.cacheEpoch;

    if (entry.backend === "bundled") {
      const cached = this.rawFontShaCache.get(cacheKey);
      if (cached) {
        return {
          id: entry.id,
          revision: entry.revision,
          sizeBytes: cached.sizeBytes,
          sha256: cached.sha256,
          sourceFormat: entry.sourceFormat,
        };
      }
      const bytes = await this.readCoalescedFullFont(entry);
      const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
      this.putCachedRawFontSha(cacheKey, bytes.byteLength, sha256, epoch);
      return {
        id: entry.id,
        revision: entry.revision,
        sizeBytes: bytes.byteLength,
        sha256,
        sourceFormat: entry.sourceFormat,
      };
    }

    if (entry.sourceFormat === "ttc-extracted") {
      // R7-M6: Reject early before disk extraction if transferLeases is already at hard cap,
      // hold a separate internal `extractionPins` pin in try/finally during extraction, and
      // allocate the client `transferToken` + start its 60s TTL AFTER extraction completes!
      const expectsDiskArtifact =
        entry.bytes > this.maxExtractedCacheBytes && this.maxExtractedArtifactDiskBytes > 0;
      if (expectsDiskArtifact) {
        this.assertTransferLeaseCapacity();
      }
      this.acquireExtractionPin(cacheKey);
      try {
        const extracted = await this.getOrExtractTtcFace(entry.id, entry);
        if (extracted.storage === "disk") {
          const transferToken = this.acquireArtifactTransferLease(cacheKey);
          return {
            id: entry.id,
            revision: entry.revision,
            sizeBytes: extracted.sizeBytes,
            sha256: extracted.sha256,
            sourceFormat: entry.sourceFormat,
            transferToken,
          };
        }
        return {
          id: entry.id,
          revision: entry.revision,
          sizeBytes: extracted.sizeBytes,
          sha256: extracted.sha256,
          sourceFormat: entry.sourceFormat,
        };
      } finally {
        this.releaseExtractionPin(cacheKey);
      }
    }

    const cachedRaw = this.rawFontShaCache.get(cacheKey);
    if (cachedRaw) {
      return {
        id: entry.id,
        revision: entry.revision,
        sizeBytes: cachedRaw.sizeBytes,
        sha256: cachedRaw.sha256,
        sourceFormat: entry.sourceFormat,
      };
    }

    let pending = this.inFlightStats.get(cacheKey);
    if (!pending) {
      const created = this.computeRawDiskFontSha256(entry.id, entry, cacheKey, epoch).finally(() => {
        if (this.inFlightStats.get(cacheKey) === created) {
          this.inFlightStats.delete(cacheKey);
        }
      });
      this.inFlightStats.set(cacheKey, created);
      pending = created;
    }

    const resolved = await pending;
    return {
      id: entry.id,
      revision: entry.revision,
      sizeBytes: resolved.sizeBytes,
      sha256: resolved.sha256,
      sourceFormat: entry.sourceFormat,
    };
  }

  private async readExtractedArtifactChunk(
    id: string,
    entry: RegisteredFont,
    initialArtifact: ExtractedDiskArtifactCacheEntry,
    offset: number,
    length: number,
  ): Promise<Uint8Array> {
    const cacheKey = `${id}\0${entry.revision}`;
    const budgetBytes = Math.max(1, length);
    await this.acquireReadBudget(budgetBytes);
    try {
      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }
      try {
        return await this.readRangeFromArtifact(initialArtifact.artifactPath, offset, length);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT" || this.disposed) {
          throw err;
        }
        // Artifact was concurrently evicted or unlinked externally (confirmed ENOENT) -> remove stale entry & retry once
        if (this.extractedArtifactCache.get(cacheKey) === initialArtifact) {
          initialArtifact.evicting = true;
          this.extractedArtifactCache.delete(cacheKey);
          this.extractedArtifactBytes = Math.max(
            0,
            this.extractedArtifactBytes - initialArtifact.sizeBytes,
          );
        }
      }
    } finally {
      this.releaseReadBudget(budgetBytes);
    }

    const refreshed = await this.getOrExtractTtcFace(id, entry);
    if (offset >= refreshed.sizeBytes) {
      return new Uint8Array(0);
    }
    const clampedLen = Math.min(length, refreshed.sizeBytes - offset);
    if (refreshed.storage === "memory") {
      return refreshed.bytes.slice(offset, offset + clampedLen);
    }
    await this.acquireReadBudget(Math.max(1, clampedLen));
    try {
      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }
      return await this.readRangeFromArtifact(refreshed.artifactPath, offset, clampedLen);
    } finally {
      this.releaseReadBudget(Math.max(1, clampedLen));
    }
  }

  private async hashVerifiedFileHandle(
    id: string,
    entry: RegisteredFont,
    handle: FileHandle,
    totalBytes: number,
  ): Promise<string> {
    const hash = crypto.createHash("sha256");
    const bufSize = Math.min(
      STREAMING_FONT_HASH_CHUNK_BYTES,
      Math.max(MIN_FONT_FILE_BYTES, totalBytes),
    );
    const buf = new Uint8Array(bufSize);
    let offset = 0;
    while (offset < totalBytes) {
      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }
      const toRead = Math.min(buf.byteLength, totalBytes - offset);
      let filled = 0;
      while (filled < toRead) {
        const { bytesRead } = await handle.read(
          buf,
          filled,
          toRead - filled,
          offset + filled,
        );
        if (bytesRead <= 0) {
          this.deleteAllowlistEntryIfSame(id, entry);
          throw new Error("Registered font file was truncated during stat");
        }
        filled += bytesRead;
      }
      const slice = buf.subarray(0, filled);
      if (offset === 0 && !hasValidFontMagicHeader(slice)) {
        this.deleteAllowlistEntryIfSame(id, entry);
        throw new Error("Registered font file failed magic header validation");
      }
      hash.update(slice);
      offset += filled;
    }
    await this.assertFileHandleUnchanged(id, entry, handle);
    return hash.digest("hex");
  }

  private async computeRawDiskFontSha256(
    id: string,
    entry: RegisteredFont,
    cacheKey: string,
    epoch: number,
  ): Promise<RawFontShaCacheEntry> {
    const budgetBytes = Math.min(
      this.maxFontBytes,
      Math.max(MIN_FONT_FILE_BYTES, Math.min(entry.fileBytes, STREAMING_FONT_HASH_CHUNK_BYTES)),
    );
    await this.acquireReadBudget(budgetBytes);
    try {
      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }
      if (entry.relativeSegments.length === 0) {
        this.deleteAllowlistEntryIfSame(id, entry);
        throw new Error("Invalid registered font path segments");
      }

      const totalBytes = entry.fileBytes;
      let sha256: string;

      if (entry.backend === "posix-python-dirfd") {
        // R6-M10: Strictly route POSIX reads through component-by-component
        // `O_DIRECTORY | O_NOFOLLOW` `openat(dir_fd)` inside PersistentPythonFontReader.
        const pythonBinary = this.tryResolvePythonBinary();
        if (!pythonBinary) {
          this.deleteAllowlistEntryIfSame(id, entry);
          throw new Error("Descriptor-relative font reader is unavailable");
        }
        sha256 = await this.computeSha256ViaPersistentPythonReader(pythonBinary, id, entry);
      } else {
        if (!(await this.isLinuxProcFdAvailable())) {
          this.deleteAllowlistEntryIfSame(id, entry);
          throw new Error("Descriptor-relative font reader is unavailable");
        }
        const handle = await this.openVerifiedFileHandleViaLinuxProcFd(id, entry);
        try {
          sha256 = await this.hashVerifiedFileHandle(id, entry, handle, totalBytes);
        } finally {
          await handle.close().catch(() => {});
        }
      }

      this.putCachedRawFontSha(cacheKey, totalBytes, sha256, epoch);
      return { sizeBytes: totalBytes, sha256 };
    } finally {
      this.releaseReadBudget(budgetBytes);
    }
  }

  private async getOrExtractTtcFace(
    id: string,
    entry: RegisteredFont,
  ): Promise<ExtractedFaceCacheEntry> {
    const cacheKey = `${id}\0${entry.revision}`;
    const cached = this.getCachedExtractedFace(cacheKey);
    if (cached) {
      return cached;
    }

    let pending = this.inFlightExtractions.get(cacheKey);
    if (!pending) {
      const epoch = this.cacheEpoch;
      const created = this.executeBudgetedTtcExtraction(id, entry, cacheKey, epoch).finally(() => {
        if (this.inFlightExtractions.get(cacheKey) === created) {
          this.inFlightExtractions.delete(cacheKey);
        }
      });
      this.inFlightExtractions.set(cacheKey, created);
      pending = created;
    }

    return pending;
  }

  private async executeBudgetedTtcExtraction(
    id: string,
    entry: RegisteredFont,
    cacheKey: string,
    epoch: number,
  ): Promise<ExtractedFaceCacheEntry> {
    // R4-H5 & R5-M8: For TTC faces exceeding the in-memory LRU limit (`maxExtractedCacheBytes`, 96 MiB),
    // reserve staging disk bytes BEFORE `.part` creation and stream ONCE in 2 MiB chunks into a
    // private 0o700/0o600 temp artifact (~4 MiB peak RAM!).
    // For smaller faces, reserve honest 2x peak RAM (`fetchedTables + output`) during extraction.
    const useDiskArtifact =
      entry.bytes > this.maxExtractedCacheBytes && this.maxExtractedArtifactDiskBytes > 0;
    const budgetBytes = useDiskArtifact
      ? Math.min(
          this.maxFontBytes,
          Math.max(MIN_FONT_FILE_BYTES, Math.min(entry.bytes, STREAMING_TTC_COPY_CHUNK_BYTES * 2)),
        )
      : Math.max(MIN_FONT_FILE_BYTES, entry.bytes * 2);

    await this.acquireReadBudget(budgetBytes);
    let reservedDiskHeld = 0;
    try {
      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }
      if (entry.relativeSegments.length === 0) {
        this.deleteAllowlistEntryIfSame(id, entry);
        throw new Error("Invalid registered font path segments");
      }
      if (useDiskArtifact) {
        // R5-M8 & R6-M9: Reserve staging disk bytes BEFORE any `.part` creation,
        // awaiting confirmed unlinks of any evicted artifacts before admitting bytes.
        reservedDiskHeld = await this.reserveDiskArtifactBytes(entry.bytes, cacheKey);
      }
      if (this.onBeforeFileRead) {
        await this.onBeforeFileRead(id);
      }
      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }

      if (useDiskArtifact) {
        return await this.extractTtcFaceToDiskArtifact(
          id,
          entry,
          cacheKey,
          epoch,
          reservedDiskHeld,
          () => {
            reservedDiskHeld = 0;
          },
        );
      }

      let extractedBytes: Uint8Array;
      if (entry.backend === "posix-python-dirfd") {
        // R6-M10: Strictly use descriptor-relative PersistentPythonFontReader on POSIX.
        const pythonBinary = this.tryResolvePythonBinary();
        if (!pythonBinary) {
          this.deleteAllowlistEntryIfSame(id, entry);
          throw new Error("Descriptor-relative font reader is unavailable");
        }
        extractedBytes = await extractSingleFaceFromTtcBatched(
          (ranges) => this.readRangesViaPersistentPythonReader(pythonBinary, id, entry, ranges),
          entry.fileBytes,
          entry.faceIndex,
          this.maxFontBytes,
        );
      } else {
        if (!(await this.isLinuxProcFdAvailable())) {
          this.deleteAllowlistEntryIfSame(id, entry);
          throw new Error("Descriptor-relative font reader is unavailable");
        }
        const handle = await this.openVerifiedFileHandleViaLinuxProcFd(id, entry);
        try {
          extractedBytes = await extractSingleFaceFromTtcHandle(
            handle,
            entry.fileBytes,
            entry.faceIndex,
            this.maxFontBytes,
          );
          await this.assertFileHandleUnchanged(id, entry, handle);
        } finally {
          await handle.close().catch(() => {});
        }
      }

      if (!hasValidFontMagicHeader(extractedBytes)) {
        this.deleteAllowlistEntryIfSame(id, entry);
        throw new Error("Extracted TTC face failed magic header validation");
      }

      const sha256 = crypto.createHash("sha256").update(extractedBytes).digest("hex");
      this.completedReads++;
      this.completedTtcExtractions++;
      return this.putCachedExtractedFace(cacheKey, extractedBytes, sha256, epoch);
    } finally {
      if (reservedDiskHeld > 0) {
        this.reservedDiskBytes = Math.max(0, this.reservedDiskBytes - reservedDiskHeld);
        reservedDiskHeld = 0;
      }
      this.releaseReadBudget(budgetBytes);
    }
  }

  private async extractTtcFaceToDiskArtifact(
    id: string,
    entry: RegisteredFont,
    cacheKey: string,
    epoch: number,
    reservedHeld: number,
    onReservationConsumed: () => void,
  ): Promise<ExtractedDiskArtifactCacheEntry> {
    const dir = await this.ensureExtractedArtifactDir();
    const partPath = path.join(dir, `.ttc-${crypto.randomBytes(8).toString("hex")}.part`);
    const openFlags =
      fsConstants.O_RDWR |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW ?? 0);

    let outHandle: FileHandle | null = null;
    let renamed = false;
    try {
      outHandle = await fs.open(partPath, openFlags, 0o600);
      if (process.platform !== "win32") {
        await outHandle.chmod(0o600).catch(() => {});
      }

      let streamed: { readonly sizeBytes: number; readonly sha256: string };
      if (entry.backend === "posix-python-dirfd") {
        // R6-M10: Strictly use descriptor-relative PersistentPythonFontReader on POSIX.
        const pythonBinary = this.tryResolvePythonBinary();
        if (!pythonBinary) {
          this.deleteAllowlistEntryIfSame(id, entry);
          throw new Error("Descriptor-relative font reader is unavailable");
        }
        streamed = await extractSingleFaceFromTtcToFileHandle(
          (ranges) => this.readRangesViaPersistentPythonReader(pythonBinary, id, entry, ranges),
          entry.fileBytes,
          entry.faceIndex,
          outHandle,
          this.maxFontBytes,
        );
      } else {
        if (!(await this.isLinuxProcFdAvailable())) {
          this.deleteAllowlistEntryIfSame(id, entry);
          throw new Error("Descriptor-relative font reader is unavailable");
        }
        const srcHandle = await this.openVerifiedFileHandleViaLinuxProcFd(id, entry);
        try {
          streamed = await extractSingleFaceFromTtcHandleToFileHandle(
            srcHandle,
            entry.fileBytes,
            entry.faceIndex,
            outHandle,
            this.maxFontBytes,
          );
          await this.assertFileHandleUnchanged(id, entry, srcHandle);
        } finally {
          await srcHandle.close().catch(() => {});
        }
      }

      // Verify magic header on the finalized artifact file before committing
      const header = new Uint8Array(MIN_FONT_FILE_BYTES);
      const { bytesRead } = await outHandle.read(header, 0, MIN_FONT_FILE_BYTES, 0);
      if (bytesRead < MIN_FONT_FILE_BYTES || !hasValidFontMagicHeader(header)) {
        this.deleteAllowlistEntryIfSame(id, entry);
        throw new Error("Extracted TTC face failed magic header validation");
      }

      const handleToClose = outHandle;
      outHandle = null;
      await handleToClose.close();

      const finalPath = path.join(
        dir,
        `face-${id}-${entry.revision}-${crypto.randomBytes(4).toString("hex")}.sfnt`,
      );
      const committed = await this.commitExtractedArtifact(
        cacheKey,
        partPath,
        finalPath,
        streamed.sizeBytes,
        streamed.sha256,
        epoch,
        reservedHeld,
        onReservationConsumed,
        () => {
          renamed = true;
        },
      );
      this.completedReads++;
      this.completedTtcExtractions++;
      return committed;
    } finally {
      if (outHandle !== null) {
        await outHandle.close().catch(() => {});
      }
      if (!renamed) {
        const unlinked = await this.tryUnlinkArtifactConfirmed(partPath);
        if (!unlinked && !this.disposed) {
          let orphanSize = reservedHeld;
          try {
            const st = await fs.lstat(partPath);
            if (st.size > 0) {
              orphanSize = Math.max(orphanSize, st.size);
            }
          } catch {
            // Fall back to reservedHeld
          }
          if (orphanSize > 0 && !this.orphanedArtifacts.has(partPath)) {
            this.orphanedArtifacts.set(partPath, orphanSize);
            this.extractedArtifactBytes += orphanSize;
          }
        }
      }
    }
  }

  private async executeBudgetedRangeRead(
    id: string,
    entry: RegisteredFont,
    offset: number,
    length: number,
  ): Promise<Uint8Array> {
    await this.acquireReadBudget(length);
    try {
      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }
      if (this.onBeforeFileRead) {
        await this.onBeforeFileRead(id);
      }
      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }
      if (entry.relativeSegments.length === 0) {
        this.deleteAllowlistEntryIfSame(id, entry);
        throw new Error("Invalid registered font path segments");
      }

      let chunk: Uint8Array;
      if (entry.backend === "posix-python-dirfd") {
        // R6-M10: Strictly use descriptor-relative PersistentPythonFontReader on POSIX.
        const pythonBinary = this.tryResolvePythonBinary();
        if (!pythonBinary) {
          this.deleteAllowlistEntryIfSame(id, entry);
          throw new Error("Descriptor-relative font reader is unavailable");
        }
        const [slice] = await this.readRangesViaPersistentPythonReader(pythonBinary, id, entry, [
          [offset, length],
        ]);
        chunk = slice ?? new Uint8Array(0);
      } else {
        if (!(await this.isLinuxProcFdAvailable())) {
          this.deleteAllowlistEntryIfSame(id, entry);
          throw new Error("Descriptor-relative font reader is unavailable");
        }
        const handle = await this.openVerifiedFileHandleViaLinuxProcFd(id, entry);
        try {
          chunk = await this.readVerifiedFileHandleRange(id, entry, handle, offset, length);
        } finally {
          await handle.close().catch(() => {});
        }
      }

      this.completedReads++;
      return chunk;
    } finally {
      this.releaseReadBudget(length);
    }
  }

  private async executeBudgetedRead(id: string, entry: RegisteredFont): Promise<Uint8Array> {
    await this.acquireReadBudget(entry.bytes);
    try {
      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }

      if (this.onBeforeFileRead) {
        await this.onBeforeFileRead(id);
      }

      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }

      if (entry.backend === "bundled") {
        const bundledSource = this.bundledSourcesById.get(id);
        const bundledBytes = bundledSource?.load() ?? null;
        if (!bundledBytes) {
          this.deleteAllowlistEntryIfSame(id, entry);
          throw new Error(`Bundled font ${entry.name} is unavailable`);
        }
        this.completedReads++;
        return bundledBytes;
      }

      if (entry.relativeSegments.length === 0) {
        this.deleteAllowlistEntryIfSame(id, entry);
        throw new Error("Invalid registered font path segments");
      }

      let bytes: Uint8Array;
      if (entry.backend === "posix-python-dirfd") {
        // R6-M10: Strictly use descriptor-relative `openat(dir_fd)` Python reader on POSIX.
        const pythonBinary = this.tryResolvePythonBinary();
        if (!pythonBinary) {
          this.deleteAllowlistEntryIfSame(id, entry);
          throw new Error("Descriptor-relative font reader is unavailable");
        }
        bytes = await this.readFontByIdViaPythonDirFd(pythonBinary, id, entry);
      } else {
        if (!(await this.isLinuxProcFdAvailable())) {
          this.deleteAllowlistEntryIfSame(id, entry);
          throw new Error("Descriptor-relative font reader is unavailable");
        }
        bytes = await this.readFontByIdViaLinuxProcFd(id, entry);
      }

      this.completedReads++;
      return bytes;
    } finally {
      this.releaseReadBudget(entry.bytes);
    }
  }

  private async getScannedCandidates(): Promise<ValidatedFontFile[]> {
    if (this.disposed) {
      throw new Error("Font discovery service is disposed");
    }
    const now = this.now();
    if (this.scanCacheTtlMs > 0 && this.cachedScan && now < this.cachedScan.expiresAt) {
      this.lastSkippedOversized = [...this.cachedScan.skippedOversized];
      return this.cachedScan.files;
    }
    if (this.inflightScan !== null) {
      return this.inflightScan;
    }

    const scanPromise = this.scanFontDirectories()
      .then((files) => {
        if (!this.disposed) {
          this.completedScans++;
          if (this.scanCacheTtlMs > 0) {
            this.cachedScan = {
              files,
              skippedOversized: [...this.lastSkippedOversized],
              expiresAt: this.now() + this.scanCacheTtlMs,
            };
          }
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
    if (this.disposed) return;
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

  /**
   * R5-M4: Strictly requires a true descriptor-relative backend (Linux `/proc/self/fd`
   * or POSIX `python3 -I -S` `openat(dir_fd)`). If neither is available or the scan
   * fails, returns `[]` rather than falling back to racy pathname traversal.
   */
  private async scanFontDirectories(): Promise<ValidatedFontFile[]> {
    if (this.disposed) {
      throw new Error("Font discovery service is disposed");
    }

    const preferredPython = this.shouldPreferPosixPythonDirFd();
    if (preferredPython) {
      try {
        const result = await this.scanFontDirectoriesViaPythonDirFd(preferredPython);
        this.lastMode = "posix-python-dirfd";
        return result;
      } catch (err) {
        if (this.disposed || this.stuckHelperSlots >= this.maxConcurrentHelpers) {
          throw err;
        }
        this.lastMode = "unavailable";
        this.lastScannedEntries = 0;
        return [];
      }
    }

    if (await this.isLinuxProcFdAvailable()) {
      try {
        const result = await this.scanFontDirectoriesViaLinuxProcFd();
        this.lastMode = "linux-proc-dirfd";
        return result;
      } catch (err) {
        if (this.disposed) {
          throw err;
        }
        this.lastMode = "unavailable";
        this.lastScannedEntries = 0;
        return [];
      }
    }

    const secondaryPython = this.tryResolvePythonBinary();
    if (secondaryPython) {
      try {
        const result = await this.scanFontDirectoriesViaPythonDirFd(secondaryPython);
        this.lastMode = "posix-python-dirfd";
        return result;
      } catch (err) {
        if (this.disposed || this.stuckHelperSlots >= this.maxConcurrentHelpers) {
          throw err;
        }
        this.lastMode = "unavailable";
        this.lastScannedEntries = 0;
        return [];
      }
    }

    this.lastMode = "unavailable";
    this.lastScannedEntries = 0;
    return [];
  }

  private async scanFontDirectoriesViaPythonDirFd(
    pythonBinary: string,
  ): Promise<ValidatedFontFile[]> {
    const result = await this.runTrackedPythonHelper({
      kind: "scan",
      pythonBinary,
      script: PYTHON_FONT_SCAN_HELPER,
      args: [
        String(this.maxFontBytes),
        String(this.maxScanDepth),
        String(this.maxScannedEntries),
        String(this.maxScanDurationMs),
        ...this.fontDirs,
      ],
      maxStdoutBytes: PYTHON_SCAN_MAX_STDOUT_BYTES,
      timeoutMs: this.maxScanDurationMs + 5000,
    });

    if (result.exitCode !== 0) {
      throw new Error(
        `Python dirfd font scanner failed (code=${result.exitCode}): ${result.stderr.trim()}`,
      );
    }

    const parsed = JSON.parse(
      new TextDecoder("utf-8").decode(result.stdout),
    ) as PythonScanResponse;

    this.lastScannedEntries =
      typeof parsed.scannedEntries === "number" && Number.isFinite(parsed.scannedEntries)
        ? parsed.scannedEntries
        : 0;

    const skippedList: SkippedFontFile[] = [];
    const maxMbLabel = `${Math.round(this.maxFontBytes / (1024 * 1024))} MiB`;
    if (Array.isArray(parsed.skippedOversized)) {
      for (const skipped of parsed.skippedOversized) {
        if (
          skipped &&
          typeof skipped.path === "string" &&
          typeof skipped.name === "string" &&
          typeof skipped.bytes === "number"
        ) {
          skippedList.push({
            path: skipped.path,
            name: skipped.name,
            bytes: skipped.bytes,
            reason: `Exceeds ${maxMbLabel} maximum font file size limit`,
          });
        }
      }
    }
    this.lastSkippedOversized = skippedList;

    const discovered: ValidatedFontFile[] = [];
    const seenPaths = new Set<string>();
    const rawFiles = Array.isArray(parsed.files) ? parsed.files : [];

    for (const item of rawFiles) {
      if (
        !item ||
        !item.magicVerified ||
        typeof item.path !== "string" ||
        typeof item.rootPath !== "string" ||
        typeof item.name !== "string" ||
        typeof item.extension !== "string" ||
        !ALLOWED_FONT_EXTENSIONS.has(item.extension.toLowerCase()) ||
        !Array.isArray(item.relativeSegments) ||
        item.relativeSegments.length === 0 ||
        !item.relativeSegments.every((seg) => typeof seg === "string" && isSafePathSegment(seg))
      ) {
        continue;
      }

      if (
        typeof item.bytes !== "number" ||
        item.bytes < MIN_FONT_FILE_BYTES ||
        item.bytes > this.maxFontBytes
      ) {
        continue;
      }

      const normalizedName = normalizeFontToken(item.name);
      if (normalizedName.length === 0 || seenPaths.has(item.path)) {
        continue;
      }
      seenPaths.add(item.path);

      const devStr = String(item.dev);
      const inoStr = String(item.ino);
      const mtimeNs = String(item.mtimeNs);
      const rootDevStr = String(item.rootDev);
      const rootInoStr = String(item.rootIno);

      discovered.push({
        id: createOpaqueFontId(item.path),
        path: item.path,
        name: item.name,
        normalizedName,
        extension: item.extension.toLowerCase(),
        bytes: item.bytes,
        dev: Number(devStr),
        ino: Number(inoStr),
        devStr,
        inoStr,
        mtimeMs: Math.trunc(item.mtimeMs),
        mtimeNs,
        revision: createFontRevision(devStr, inoStr, item.bytes, mtimeNs),
        backend: "posix-python-dirfd",
        rootPath: item.rootPath,
        rootDev: Number(rootDevStr),
        rootIno: Number(rootInoStr),
        rootDevStr,
        rootInoStr,
        relativeSegments: [...item.relativeSegments],
      });
    }

    return discovered;
  }

  private async inspectCustomFontViaPythonDirFd(
    pythonBinary: string,
    canonicalPath: string,
  ): Promise<ValidatedFontFile | null> {
    try {
      const result = await this.runTrackedPythonHelper({
        kind: "inspect",
        pythonBinary,
        script: PYTHON_FONT_INSPECT_HELPER,
        args: [canonicalPath, String(this.maxFontBytes)],
        maxStdoutBytes: 64 * 1024,
        timeoutMs: 5000,
      });

      if (result.exitCode !== 0) {
        return null;
      }

      const parsed = JSON.parse(
        new TextDecoder("utf-8").decode(result.stdout),
      ) as PythonInspectResponse;

      if (
        !parsed.ok ||
        !parsed.magicVerified ||
        typeof parsed.path !== "string" ||
        typeof parsed.name !== "string" ||
        typeof parsed.extension !== "string" ||
        typeof parsed.bytes !== "number" ||
        !Array.isArray(parsed.relativeSegments) ||
        parsed.relativeSegments.length === 0
      ) {
        return null;
      }

      const normalizedName = normalizeFontToken(parsed.name);
      if (normalizedName.length === 0) {
        return null;
      }

      const devStr = String(parsed.dev);
      const inoStr = String(parsed.ino);
      const mtimeNs = String(parsed.mtimeNs);

      return {
        id: createOpaqueFontId(parsed.path),
        path: parsed.path,
        name: parsed.name,
        normalizedName,
        extension: parsed.extension.toLowerCase(),
        bytes: parsed.bytes,
        dev: Number(devStr),
        ino: Number(inoStr),
        devStr,
        inoStr,
        mtimeMs: Math.trunc(parsed.mtimeMs ?? 0),
        mtimeNs,
        revision: createFontRevision(devStr, inoStr, parsed.bytes, mtimeNs),
        backend: "posix-python-dirfd",
        rootPath: null,
        rootDev: null,
        rootIno: null,
        rootDevStr: null,
        rootInoStr: null,
        relativeSegments: [...parsed.relativeSegments],
      };
    } catch (err) {
      if (!this.disposed && this.stuckHelperSlots >= this.maxConcurrentHelpers) {
        throw err;
      }
      return null;
    }
  }

  private async readFontByIdViaPythonDirFd(
    pythonBinary: string,
    id: string,
    entry: RegisteredFont,
  ): Promise<Uint8Array> {
    const requestPayload = JSON.stringify({
      rootPath: entry.rootPath,
      rootDev: entry.rootDevStr,
      rootIno: entry.rootInoStr,
      relativeSegments: entry.relativeSegments,
      expectedDev: entry.devStr,
      expectedIno: entry.inoStr,
      expectedBytes: entry.fileBytes,
      expectedMtimeNs: entry.mtimeNs,
      maxFontBytes: this.maxFontBytes,
    });

    let result: { readonly stdout: Uint8Array; readonly stderr: string; readonly exitCode: number };
    try {
      result = await this.runTrackedPythonHelper({
        kind: "read",
        pythonBinary,
        script: PYTHON_FONT_READ_HELPER,
        args: [requestPayload],
        maxStdoutBytes: entry.fileBytes,
        timeoutMs: PYTHON_READ_TIMEOUT_MS,
      });
    } catch (err) {
      this.deleteAllowlistEntryIfSame(id, entry);
      throw err instanceof Error
        ? err
        : new Error("Registered font file is no longer accessible");
    }

    if (result.exitCode !== 0) {
      this.deleteAllowlistEntryIfSame(id, entry);
      throw new Error(
        parseHelperErrorMessage(
          result.stderr,
          "Registered font file is no longer accessible",
        ),
      );
    }

    if (result.stdout.byteLength !== entry.fileBytes) {
      this.deleteAllowlistEntryIfSame(id, entry);
      throw new Error("Registered font file was truncated during read");
    }

    if (!hasValidFontMagicHeader(result.stdout)) {
      this.deleteAllowlistEntryIfSame(id, entry);
      throw new Error("Registered font file failed magic header validation");
    }

    return result.stdout;
  }

  private closeAllPersistentReaders(reason?: Error): void {
    const readers = [...this.persistentReaders.values()];
    this.persistentReaders.clear();
    for (const reader of readers) {
      this.closingPersistentReaders.add(reader);
      reader.close(reason);
    }
  }

  private buildPersistentReaderKey(entry: RegisteredFont): string {
    return `${entry.rootPath ?? ""}\0${entry.path}\0${entry.devStr}:${entry.inoStr}:${entry.fileBytes}:${entry.mtimeNs}`;
  }

  private async spawnPersistentPythonReader(
    pythonBinary: string,
    entry: RegisteredFont,
    readerKey: string,
    epoch: number,
  ): Promise<PersistentPythonFontReader> {
    if (this.disposed) {
      throw new Error("Font discovery service is disposed");
    }

    // R6-M11: Acquire a shared helper slot BEFORE spawning (evicting & awaiting exit of
    // any idle persistent reader at cap so total live + closing helpers never exceed limit).
    await this.acquireHelperSlot();
    let slotOwnedByReader = false;
    let spawnedReader: PersistentPythonFontReader | null = null;

    try {
      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }
      if (this.onBeforeHelperSpawn) {
        await this.onBeforeHelperSpawn("read");
      }
      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }

      const openPayload = JSON.stringify({
        rootPath: entry.rootPath,
        rootDev: entry.rootDevStr,
        rootIno: entry.rootInoStr,
        relativeSegments: entry.relativeSegments,
        expectedDev: entry.devStr,
        expectedIno: entry.inoStr,
        expectedBytes: entry.fileBytes,
        expectedMtimeNs: entry.mtimeNs,
        maxFontBytes: this.maxFontBytes,
      });

      const effectiveTimeoutMs =
        this.helperTimeoutMsOverride !== undefined
          ? this.helperTimeoutMsOverride
          : PYTHON_READ_TIMEOUT_MS;

      const child = spawn(
        pythonBinary,
        ["-I", "-S", "-u", "-c", PYTHON_FONT_STREAM_READ_HELPER, openPayload],
        {
          cwd: "/",
          detached: process.platform !== "win32",
          env: {
            PATH: "/usr/bin:/bin",
            LANG:
              process.env.LANG && process.env.LANG.trim().length > 0
                ? process.env.LANG
                : "en_US.UTF-8",
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      slotOwnedByReader = true;

      const pgid =
        process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0
          ? child.pid
          : null;
      if (pgid !== null) {
        this.activeHelperGroups.add(pgid);
      }

      let resolveExit!: () => void;
      const exitPromise = new Promise<void>((res) => {
        resolveExit = res;
      });
      this.activeHelpers.add(child);
      this.helperExitPromises.set(child, exitPromise);

      let resolveCleanup!: () => void;
      const cleanupPromise = new Promise<void>((res) => {
        resolveCleanup = res;
      });
      let slotReleased = false;
      let isQuarantined = false;
      let supervisorPromise: Promise<void> | null = null;
      let escalateForceResolve: (() => void) | null = null;

      const reclaimQuarantinedSlot = (readerRef: PersistentPythonFontReader): void => {
        if (slotReleased) return;
        slotReleased = true;
        this.closingPersistentReaders.delete(readerRef);
        this.quarantinedReaders.delete(readerRef);
        this.persistentReaderCleanupPromises.delete(readerRef);
        if (pgid !== null) {
          this.quarantinedReaderByPgid.delete(pgid);
          this.quarantinedHelperGroups.delete(pgid);
          this.activeHelperGroups.delete(pgid);
        }
        if (isQuarantined) {
          isQuarantined = false;
          this.stuckHelperSlots = Math.max(0, this.stuckHelperSlots - 1);
          if (this.quarantinedHelperGroups.size === 0) {
            this.stopQuarantineWatcher();
          }
        }
        this.releaseHelperSlot();
        resolveCleanup();
      };

      // R7-M7: Single unified bounded shutdown supervisor owning graceful idle close,
      // error/timeout termination, child close handling, and stuck-reader quarantine.
      const superviseShutdown = (
        readerRef: PersistentPythonFontReader,
        graceful: boolean,
      ): Promise<void> => {
        if (!graceful && escalateForceResolve !== null) {
          escalateForceResolve();
        }
        if (supervisorPromise !== null) {
          return supervisorPromise;
        }
        supervisorPromise = (async (): Promise<void> => {
          try {
            if (graceful && !readerRef.hasChildClosed && !this.disposed) {
              const gracefulMs = Math.min(250, Math.max(25, this.helperCleanupGraceMs));
              await new Promise<void>((resolve) => {
                let done = false;
                const finish = (): void => {
                  if (done) return;
                  done = true;
                  clearTimeout(timer);
                  if (escalateForceResolve === finish) {
                    escalateForceResolve = null;
                  }
                  resolve();
                };
                escalateForceResolve = finish;
                const timer = setTimeout(finish, gracefulMs);
                timer.unref?.();
                void readerRef.exitPromise.then(finish, finish);
              });
            }

            let groupConfirmedDead = pgid === null || !isProcessGroupAlive(pgid);
            if (!this.disposed && (!readerRef.hasChildClosed || !groupConfirmedDead)) {
              if (!readerRef.hasChildClosed) {
                readerRef.forceTerminateChild("SIGTERM");
              }
              if (pgid !== null) {
                groupConfirmedDead = await this.terminateHelperGroup(
                  pgid,
                  this.helperCleanupGraceMs,
                  this.helperCleanupTimeoutMs,
                );
              }
              if (groupConfirmedDead && !readerRef.hasChildClosed) {
                await new Promise<void>((resolve) => {
                  let done = false;
                  const finish = (): void => {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    resolve();
                  };
                  const timer = setTimeout(finish, 100);
                  timer.unref?.();
                  void readerRef.exitPromise.then(finish, finish);
                });
              }
            }

            if (slotReleased) {
              return;
            }

            if (this.disposed || (readerRef.hasChildClosed && groupConfirmedDead)) {
              reclaimQuarantinedSlot(readerRef);
              return;
            }

            // Cleanup deadline expired with child/group still alive -> quarantine this slot!
            this.closingPersistentReaders.delete(readerRef);
            this.quarantinedReaders.add(readerRef);
            isQuarantined = true;
            this.stuckHelperSlots++;
            if (pgid !== null) {
              this.quarantinedReaderByPgid.set(pgid, {
                reader: readerRef,
                reclaim: () => reclaimQuarantinedSlot(readerRef),
              });
              this.quarantinedHelperGroups.add(pgid);
              this.activeHelperGroups.add(pgid);
              this.ensureQuarantineWatcher();
            }

            if (this.stuckHelperSlots >= this.maxConcurrentHelpers) {
              this.rejectAllQueuedHelperSlots(
                new Error(
                  "All font discovery helper slots are exhausted by unresponsive process groups",
                ),
              );
            } else {
              this.tryEvictIdlePersistentReadersForQueue();
            }
          } finally {
            resolveCleanup();
          }
        })();
        return supervisorPromise;
      };

      const reader = new PersistentPythonFontReader(
        child,
        pgid,
        this.persistentReaderIdleMs,
        (closedReader) => {
          if (this.persistentReaders.get(readerKey) === closedReader) {
            this.persistentReaders.delete(readerKey);
          }
          if (!slotReleased && !isQuarantined) {
            this.closingPersistentReaders.add(closedReader);
          }
        },
        () => {
          this.activeHelpers.delete(child);
          this.helperExitPromises.delete(child);
          if (
            pgid !== null &&
            !this.disposed &&
            !this.quarantinedHelperGroups.has(pgid) &&
            !isProcessGroupAlive(pgid)
          ) {
            this.activeHelperGroups.delete(pgid);
          }
          resolveExit();
        },
        (exitedReader) => {
          if (isQuarantined) {
            if (pgid === null || !isProcessGroupAlive(pgid)) {
              reclaimQuarantinedSlot(exitedReader);
            }
            return;
          }
          void superviseShutdown(exitedReader, false);
        },
        () => {
          this.tryEvictIdlePersistentReadersForQueue();
        },
        (readerRef, graceful) => {
          void superviseShutdown(readerRef, graceful);
        },
      );
      spawnedReader = reader;
      this.persistentReaderCleanupPromises.set(reader, cleanupPromise);

      await reader.waitReady(effectiveTimeoutMs);

      if (this.disposed) {
        throw new Error("Font discovery service is disposed");
      }
      if (this.cacheEpoch !== epoch) {
        throw new Error("Font cache invalidated");
      }
      if (reader.isClosed) {
        throw new Error("Persistent font reader closed during startup");
      }

      this.persistentReaders.set(readerKey, reader);
      return reader;
    } catch (err) {
      if (spawnedReader !== null) {
        if (!spawnedReader.hasChildClosed && !this.quarantinedReaders.has(spawnedReader)) {
          this.closingPersistentReaders.add(spawnedReader);
        }
        spawnedReader.close(err instanceof Error ? err : undefined);
        const cleanup = this.persistentReaderCleanupPromises.get(spawnedReader);
        if (cleanup) {
          await cleanup;
        }
      }
      throw err;
    } finally {
      if (!slotOwnedByReader) {
        this.releaseHelperSlot();
      }
    }
  }

  private async getOrCreatePersistentPythonReader(
    pythonBinary: string,
    entry: RegisteredFont,
  ): Promise<PersistentPythonFontReader> {
    const readerKey = this.buildPersistentReaderKey(entry);
    const existing = this.persistentReaders.get(readerKey);
    if (existing && !existing.isClosed) {
      // Refresh LRU position
      this.persistentReaders.delete(readerKey);
      this.persistentReaders.set(readerKey, existing);
      return existing;
    }

    let pending = this.inFlightReaderStarts.get(readerKey);
    if (!pending) {
      const epoch = this.cacheEpoch;
      const created = this.spawnPersistentPythonReader(
        pythonBinary,
        entry,
        readerKey,
        epoch,
      ).finally(() => {
        if (this.inFlightReaderStarts.get(readerKey) === created) {
          this.inFlightReaderStarts.delete(readerKey);
        }
      });
      this.inFlightReaderStarts.set(readerKey, created);
      pending = created;
    }
    return pending;
  }

  private async runPersistentReaderCommand(
    pythonBinary: string,
    id: string,
    entry: RegisteredFont,
    commandJson: string,
    maxPayloadBytes: number,
    options?: { readonly evictAllowlistOnError?: boolean },
  ): Promise<Uint8Array> {
    const evictAllowlistOnError = options?.evictAllowlistOnError ?? true;
    const effectiveTimeoutMs =
      this.helperTimeoutMsOverride !== undefined
        ? this.helperTimeoutMsOverride
        : PYTHON_READ_TIMEOUT_MS;

    for (let attempt = 0; attempt < 2; attempt++) {
      let reader: PersistentPythonFontReader;
      try {
        reader = await this.getOrCreatePersistentPythonReader(pythonBinary, entry);
      } catch (err) {
        if (!this.disposed && evictAllowlistOnError) {
          this.deleteAllowlistEntryIfSame(id, entry);
        }
        throw err instanceof Error
          ? err
          : new Error("Registered font file is no longer accessible");
      }

      try {
        // R6-M11: The persistent reader already holds its helper slot until child exit.
        return await reader.sendCommand(commandJson, maxPayloadBytes, effectiveTimeoutMs);
      } catch (err) {
        if (err instanceof ReaderClosedBeforeRequestError && attempt === 0 && !this.disposed) {
          continue;
        }
        if (!this.disposed && evictAllowlistOnError) {
          this.deleteAllowlistEntryIfSame(id, entry);
        }
        throw err instanceof Error
          ? err
          : new Error("Registered font file is no longer accessible");
      }
    }

    throw new Error("Registered font file is no longer accessible");
  }

  private async computeSha256ViaPersistentPythonReader(
    pythonBinary: string,
    id: string,
    entry: RegisteredFont,
  ): Promise<string> {
    const payload = await this.runPersistentReaderCommand(
      pythonBinary,
      id,
      entry,
      '{"op":"sha256"}',
      64,
    );
    const sha256 = new TextDecoder("utf-8").decode(payload).trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      this.deleteAllowlistEntryIfSame(id, entry);
      throw new Error("Persistent font reader returned invalid SHA-256 digest");
    }
    return sha256;
  }

  private async readRangesViaPersistentPythonReader(
    pythonBinary: string,
    id: string,
    entry: RegisteredFont,
    ranges: ReadonlyArray<readonly [offset: number, length: number]>,
    options?: { readonly evictAllowlistOnError?: boolean },
  ): Promise<Uint8Array[]> {
    const evictAllowlistOnError = options?.evictAllowlistOnError ?? true;
    if (ranges.length === 0) {
      return [];
    }
    let totalExpectedBytes = 0;
    const serializedRanges: Array<[number, number]> = [];
    for (const [offset, length] of ranges) {
      if (offset < 0 || length < 0 || offset + length > entry.fileBytes) {
        throw new Error("Requested font byte range is out of bounds");
      }
      totalExpectedBytes += length;
      serializedRanges.push([offset, length]);
    }
    if (totalExpectedBytes > this.maxFontBytes) {
      throw new Error("Requested font byte ranges exceed maximum allowed size");
    }

    const combined = await this.runPersistentReaderCommand(
      pythonBinary,
      id,
      entry,
      JSON.stringify({ op: "ranges", ranges: serializedRanges }),
      Math.max(1, totalExpectedBytes),
      { evictAllowlistOnError },
    );

    if (combined.byteLength !== totalExpectedBytes) {
      if (evictAllowlistOnError) {
        this.deleteAllowlistEntryIfSame(id, entry);
      }
      throw new Error("Registered font file was truncated during range read");
    }

    const slices: Uint8Array[] = [];
    let cursor = 0;
    for (const [, length] of ranges) {
      slices.push(combined.slice(cursor, cursor + length));
      cursor += length;
    }
    return slices;
  }

  private async openCanonicalDirViaLinuxProcFd(
    canonicalPath: string,
  ): Promise<{ readonly handle: FileHandle; readonly stat: BigIntFileStat } | null> {
    const segments = splitPosixSegments(canonicalPath);
    if (segments === null) {
      return null;
    }

    let curHandle: FileHandle;
    try {
      curHandle = await fs.open("/", OPEN_DIR_NOFOLLOW_FLAGS);
    } catch {
      return null;
    }

    try {
      for (const seg of segments) {
        const nextHandle = await fs.open(
          `/proc/self/fd/${curHandle.fd}/${seg}`,
          OPEN_DIR_NOFOLLOW_FLAGS,
        );
        const prev = curHandle;
        curHandle = nextHandle;
        await prev.close().catch(() => {});
      }

      const stat = await curHandle.stat({ bigint: true });
      if (!stat.isDirectory()) {
        await curHandle.close().catch(() => {});
        return null;
      }

      const resolvedProcPath = await fs
        .readlink(`/proc/self/fd/${curHandle.fd}`)
        .catch(() => null);
      if (resolvedProcPath === null || resolvedProcPath !== canonicalPath) {
        await curHandle.close().catch(() => {});
        return null;
      }

      return { handle: curHandle, stat };
    } catch {
      await curHandle.close().catch(() => {});
      return null;
    }
  }

  private async inspectCustomFontViaLinuxProcFd(
    canonicalPath: string,
  ): Promise<ValidatedFontFile | null> {
    const segments = splitPosixSegments(canonicalPath);
    if (segments === null || segments.length === 0) {
      return null;
    }

    let curHandle: FileHandle;
    try {
      curHandle = await fs.open("/", OPEN_DIR_NOFOLLOW_FLAGS);
    } catch {
      return null;
    }

    let fileHandle: FileHandle | null = null;
    try {
      for (let i = 0; i < segments.length - 1; i++) {
        const nextHandle = await fs.open(
          `/proc/self/fd/${curHandle.fd}/${segments[i]}`,
          OPEN_DIR_NOFOLLOW_FLAGS,
        );
        const prev = curHandle;
        curHandle = nextHandle;
        await prev.close().catch(() => {});
      }

      const filename = segments[segments.length - 1];
      fileHandle = await fs.open(`/proc/self/fd/${curHandle.fd}/${filename}`, OPEN_NOFOLLOW_FLAGS);
      const prevDir = curHandle;
      curHandle = fileHandle;
      await prevDir.close().catch(() => {});

      const stat = await fileHandle.stat({ bigint: true });
      const size = Number(stat.size);
      if (!stat.isFile() || size < MIN_FONT_FILE_BYTES || size > this.maxFontBytes) {
        return null;
      }

      const header = new Uint8Array(MIN_FONT_FILE_BYTES);
      const { bytesRead } = await fileHandle.read(header, 0, MIN_FONT_FILE_BYTES, 0);
      if (bytesRead < MIN_FONT_FILE_BYTES || !hasValidFontMagicHeader(header)) {
        return null;
      }

      const ext = path.extname(filename).toLowerCase();
      const baseName = path.basename(filename, path.extname(filename));
      const normalizedName = normalizeFontToken(baseName);
      if (normalizedName.length === 0) {
        return null;
      }

      const devStr = stat.dev.toString();
      const inoStr = stat.ino.toString();
      const mtimeNs = stat.mtimeNs.toString();
      const mtimeMs = Number(stat.mtimeMs);

      return {
        id: createOpaqueFontId(canonicalPath),
        path: canonicalPath,
        name: baseName,
        normalizedName,
        extension: ext,
        bytes: size,
        dev: Number(stat.dev),
        ino: Number(stat.ino),
        devStr,
        inoStr,
        mtimeMs,
        mtimeNs,
        revision: createFontRevision(devStr, inoStr, size, mtimeNs),
        backend: "linux-proc-dirfd",
        rootPath: null,
        rootDev: null,
        rootIno: null,
        rootDevStr: null,
        rootInoStr: null,
        relativeSegments: segments,
      };
    } catch {
      return null;
    } finally {
      if (fileHandle !== null) {
        await fileHandle.close().catch(() => {});
      } else {
        await curHandle.close().catch(() => {});
      }
    }
  }

  private async scanFontDirectoriesViaLinuxProcFd(): Promise<ValidatedFontFile[]> {
    const startedAt = this.now();
    const visitedDirs = new Set<string>();
    const seenFiles = new Set<string>();
    const discovered: ValidatedFontFile[] = [];
    const skippedOversized: SkippedFontFile[] = [];
    const maxMbLabel = `${Math.round(this.maxFontBytes / (1024 * 1024))} MiB`;
    let scannedEntries = 0;

    const budgetExhausted = (): boolean =>
      this.disposed ||
      scannedEntries >= this.maxScannedEntries ||
      this.now() - startedAt >= this.maxScanDurationMs;

    const walk = async (
      dirHandle: FileHandle,
      relativeSegments: readonly string[],
      pinnedRoot: PinnedFontRoot,
      depth: number,
    ): Promise<void> => {
      if (depth > this.maxScanDepth || budgetExhausted()) {
        return;
      }

      const dirStat = await dirHandle.stat({ bigint: true }).catch(() => null);
      if (!dirStat || !dirStat.isDirectory()) {
        return;
      }

      const dirKey = `${dirStat.dev.toString()}:${dirStat.ino.toString()}`;
      if (visitedDirs.has(dirKey)) {
        return;
      }
      visitedDirs.add(dirKey);

      const dirStream = await fs.opendir(`/proc/self/fd/${dirHandle.fd}`).catch(() => null);
      if (!dirStream) {
        return;
      }

      const childDirNames: string[] = [];
      try {
        for await (const entry of dirStream) {
          if (budgetExhausted()) {
            break;
          }
          scannedEntries++;

          if (entry.name.startsWith(".") || !isSafePathSegment(entry.name)) {
            continue;
          }

          if (entry.isSymbolicLink()) {
            continue;
          }

          if (entry.isDirectory()) {
            childDirNames.push(entry.name);
            continue;
          }

          if (!entry.isFile()) {
            const lst = await fs
              .lstat(`/proc/self/fd/${dirHandle.fd}/${entry.name}`)
              .catch(() => null);
            if (!lst || lst.isSymbolicLink()) {
              continue;
            }
            if (lst.isDirectory()) {
              childDirNames.push(entry.name);
              continue;
            }
            if (!lst.isFile()) {
              continue;
            }
          }

          const ext = path.extname(entry.name).toLowerCase();
          if (!ALLOWED_FONT_EXTENSIONS.has(ext)) {
            continue;
          }

          const fileHandle = await fs
            .open(`/proc/self/fd/${dirHandle.fd}/${entry.name}`, OPEN_NOFOLLOW_FLAGS)
            .catch(() => null);
          if (!fileHandle) {
            continue;
          }

          try {
            const fileStat = await fileHandle.stat({ bigint: true });
            const size = Number(fileStat.size);
            if (!fileStat.isFile() || size < MIN_FONT_FILE_BYTES) {
              continue;
            }
            if (size > this.maxFontBytes) {
              if (skippedOversized.length < 64) {
                const skipPath = path.join(pinnedRoot.canonicalRoot, ...relativeSegments, entry.name);
                const skipBase = path.basename(entry.name, path.extname(entry.name));
                skippedOversized.push({
                  path: skipPath,
                  name: skipBase,
                  bytes: size,
                  reason: `Exceeds ${maxMbLabel} maximum font file size limit`,
                });
              }
              continue;
            }

            // Verify the opened descriptor's kernel path remains strictly under canonicalRoot.
            const procPath = await fs
              .readlink(`/proc/self/fd/${fileHandle.fd}`)
              .catch(() => null);
            if (
              procPath === null ||
              procPath.endsWith(" (deleted)") ||
              !isPathInsideRoot(procPath, pinnedRoot.canonicalRoot)
            ) {
              continue;
            }

            const header = new Uint8Array(MIN_FONT_FILE_BYTES);
            const { bytesRead } = await fileHandle.read(header, 0, MIN_FONT_FILE_BYTES, 0);
            if (bytesRead < MIN_FONT_FILE_BYTES || !hasValidFontMagicHeader(header)) {
              continue;
            }

            const relSegs = [...relativeSegments, entry.name];
            const canonicalPath = path.join(pinnedRoot.canonicalRoot, ...relSegs);
            if (seenFiles.has(canonicalPath)) {
              continue;
            }

            const baseName = path.basename(entry.name, path.extname(entry.name));
            const normalizedName = normalizeFontToken(baseName);
            if (normalizedName.length === 0) {
              continue;
            }

            const devStr = fileStat.dev.toString();
            const inoStr = fileStat.ino.toString();
            const mtimeNs = fileStat.mtimeNs.toString();
            const mtimeMs = Number(fileStat.mtimeMs);

            seenFiles.add(canonicalPath);
            discovered.push({
              id: createOpaqueFontId(canonicalPath),
              path: canonicalPath,
              name: baseName,
              normalizedName,
              extension: ext,
              bytes: size,
              dev: Number(fileStat.dev),
              ino: Number(fileStat.ino),
              devStr,
              inoStr,
              mtimeMs,
              mtimeNs,
              revision: createFontRevision(devStr, inoStr, size, mtimeNs),
              backend: "linux-proc-dirfd",
              rootPath: pinnedRoot.canonicalRoot,
              rootDev: pinnedRoot.dev,
              rootIno: pinnedRoot.ino,
              rootDevStr: pinnedRoot.devStr,
              rootInoStr: pinnedRoot.inoStr,
              relativeSegments: relSegs,
            });
          } catch {
            // Ignore transient per-file errors
          } finally {
            await fileHandle.close().catch(() => {});
          }
        }
      } catch {
        // Ignore mid-scan permission or transient directory errors
      }

      childDirNames.sort((a, b) => a.localeCompare(b));
      for (const childName of childDirNames) {
        if (budgetExhausted()) {
          break;
        }
        const childHandle = await fs
          .open(`/proc/self/fd/${dirHandle.fd}/${childName}`, OPEN_DIR_NOFOLLOW_FLAGS)
          .catch(() => null);
        if (!childHandle) {
          continue;
        }
        try {
          await walk(childHandle, [...relativeSegments, childName], pinnedRoot, depth + 1);
        } finally {
          await childHandle.close().catch(() => {});
        }
      }
    };

    for (const dir of this.fontDirs) {
      if (budgetExhausted()) break;
      const canonicalRoot = await fs.realpath(dir).catch(() => null);
      if (!canonicalRoot) continue;
      const openedRoot = await this.openCanonicalDirViaLinuxProcFd(canonicalRoot);
      if (!openedRoot) continue;

      try {
        const pinnedRoot: PinnedFontRoot = {
          canonicalRoot,
          dev: Number(openedRoot.stat.dev),
          ino: Number(openedRoot.stat.ino),
          devStr: openedRoot.stat.dev.toString(),
          inoStr: openedRoot.stat.ino.toString(),
        };
        await walk(openedRoot.handle, [], pinnedRoot, 0);
      } finally {
        await openedRoot.handle.close().catch(() => {});
      }
    }

    if (this.disposed) {
      throw new Error("Font discovery service is disposed");
    }

    this.lastScannedEntries = scannedEntries;
    this.lastSkippedOversized = skippedOversized;
    return discovered;
  }

  private async openVerifiedFileHandleViaLinuxProcFd(
    id: string,
    entry: RegisteredFont,
  ): Promise<FileHandle> {
    if (
      entry.relativeSegments.length === 0 ||
      !entry.relativeSegments.every((seg) => isSafePathSegment(seg))
    ) {
      this.deleteAllowlistEntryIfSame(id, entry);
      throw new Error("Invalid registered font path segments");
    }

    let curHandle: FileHandle;
    if (entry.rootPath !== null) {
      const openedRoot = await this.openCanonicalDirViaLinuxProcFd(entry.rootPath);
      if (!openedRoot) {
        this.deleteAllowlistEntryIfSame(id, entry);
        throw new Error("Registered font root is no longer accessible");
      }
      if (
        openedRoot.stat.dev.toString() !== entry.rootDevStr ||
        openedRoot.stat.ino.toString() !== entry.rootInoStr
      ) {
        await openedRoot.handle.close().catch(() => {});
        this.deleteAllowlistEntryIfSame(id, entry);
        throw new Error("Registered font root changed after discovery");
      }
      curHandle = openedRoot.handle;
    } else {
      try {
        curHandle = await fs.open("/", OPEN_DIR_NOFOLLOW_FLAGS);
      } catch {
        this.deleteAllowlistEntryIfSame(id, entry);
        throw new Error("Registered font root is no longer accessible");
      }
    }

    let fileHandle: FileHandle | null = null;
    try {
      for (let i = 0; i < entry.relativeSegments.length - 1; i++) {
        const seg = entry.relativeSegments[i];
        let nextHandle: FileHandle;
        try {
          nextHandle = await fs.open(
            `/proc/self/fd/${curHandle.fd}/${seg}`,
            OPEN_DIR_NOFOLLOW_FLAGS,
          );
        } catch {
          this.deleteAllowlistEntryIfSame(id, entry);
          throw new Error("Registered font parent directory rejected or replaced by symlink");
        }
        const prev = curHandle;
        curHandle = nextHandle;
        await prev.close().catch(() => {});
      }

      const filename = entry.relativeSegments[entry.relativeSegments.length - 1];
      try {
        fileHandle = await fs.open(
          `/proc/self/fd/${curHandle.fd}/${filename}`,
          OPEN_NOFOLLOW_FLAGS,
        );
      } catch {
        this.deleteAllowlistEntryIfSame(id, entry);
        throw new Error("Registered font file is no longer accessible");
      }
      const prevDir = curHandle;
      curHandle = fileHandle;
      await prevDir.close().catch(() => {});

      if (entry.rootPath !== null) {
        const procPath = await fs
          .readlink(`/proc/self/fd/${fileHandle.fd}`)
          .catch(() => null);
        if (
          procPath === null ||
          procPath.endsWith(" (deleted)") ||
          !isPathInsideRoot(procPath, entry.rootPath)
        ) {
          this.deleteAllowlistEntryIfSame(id, entry);
          throw new Error("Registered font escaped its root directory");
        }
      }

      await this.assertFileHandleUnchanged(id, entry, fileHandle);
      const verified = fileHandle;
      fileHandle = null;
      return verified;
    } catch (err) {
      if (fileHandle !== null) {
        await fileHandle.close().catch(() => {});
      } else {
        await curHandle.close().catch(() => {});
      }
      throw err;
    }
  }

  private async assertFileHandleUnchanged(
    id: string,
    entry: RegisteredFont,
    handle: FileHandle,
  ): Promise<void> {
    const stat = await handle.stat({ bigint: true });
    const size = Number(stat.size);
    if (!stat.isFile()) {
      this.deleteAllowlistEntryIfSame(id, entry);
      throw new Error("Registered font is not a regular file");
    }
    if (size < MIN_FONT_FILE_BYTES || size > this.maxFontBytes) {
      this.deleteAllowlistEntryIfSame(id, entry);
      throw new Error("Registered font exceeds maximum allowed size");
    }
    if (
      stat.dev.toString() !== entry.devStr ||
      stat.ino.toString() !== entry.inoStr ||
      size !== entry.fileBytes ||
      stat.mtimeNs.toString() !== entry.mtimeNs
    ) {
      this.deleteAllowlistEntryIfSame(id, entry);
      throw new Error("Registered font file changed after discovery");
    }
  }

  private async readFontByIdViaLinuxProcFd(
    id: string,
    entry: RegisteredFont,
  ): Promise<Uint8Array> {
    const handle = await this.openVerifiedFileHandleViaLinuxProcFd(id, entry);
    try {
      return await this.readVerifiedFileHandleRange(id, entry, handle, 0, entry.fileBytes);
    } finally {
      await handle.close().catch(() => {});
    }
  }

  private async readVerifiedFileHandleRange(
    id: string,
    entry: RegisteredFont,
    handle: FileHandle,
    offset: number,
    length: number,
  ): Promise<Uint8Array> {
    if (offset < 0 || length < 0 || offset + length > entry.fileBytes) {
      throw new Error("Requested font byte range is out of bounds");
    }

    // Verify font magic header on the exact opened descriptor before slicing
    const header = new Uint8Array(MIN_FONT_FILE_BYTES);
    let hdrRead = 0;
    while (hdrRead < MIN_FONT_FILE_BYTES) {
      const { bytesRead } = await handle.read(
        header,
        hdrRead,
        MIN_FONT_FILE_BYTES - hdrRead,
        hdrRead,
      );
      if (bytesRead <= 0) {
        this.deleteAllowlistEntryIfSame(id, entry);
        throw new Error("Registered font file was truncated during read");
      }
      hdrRead += bytesRead;
    }
    if (!hasValidFontMagicHeader(header)) {
      this.deleteAllowlistEntryIfSame(id, entry);
      throw new Error("Registered font file failed magic header validation");
    }

    const out = new Uint8Array(length);
    let readPos = 0;
    while (readPos < length) {
      const { bytesRead } = await handle.read(
        out,
        readPos,
        length - readPos,
        offset + readPos,
      );
      if (bytesRead <= 0) {
        this.deleteAllowlistEntryIfSame(id, entry);
        throw new Error("Registered font file was truncated during read");
      }
      readPos += bytesRead;
    }

    // Post-read fstat check detects concurrent in-place overwrites during the read
    const postStat = await handle.stat({ bigint: true });
    if (
      !postStat.isFile() ||
      postStat.dev.toString() !== entry.devStr ||
      postStat.ino.toString() !== entry.inoStr ||
      Number(postStat.size) !== entry.fileBytes ||
      postStat.mtimeNs.toString() !== entry.mtimeNs
    ) {
      this.deleteAllowlistEntryIfSame(id, entry);
      throw new Error("Registered font file changed during read");
    }

    return out;
  }
}
