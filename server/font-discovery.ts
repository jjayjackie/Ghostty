import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FontDescriptor, FontKind } from "../shared/contracts";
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

export const ALLOWED_FONT_EXTENSIONS: ReadonlySet<string> = new Set([".ttf", ".otf", ".ttc"]);
export const MAX_FONT_FILE_BYTES = 24 * 1024 * 1024; // 24 MiB (below Paseo's 32 MiB Relay cap)
export const MAX_INFLIGHT_FONT_BYTES = 48 * 1024 * 1024; // 48 MiB aggregate in-flight read budget (R5-M5)
export const MAX_CONCURRENT_FONT_HELPERS = 2; // Shared helper-process concurrency limit across scan/inspect/read (R6-M4)
export const MIN_FONT_FILE_BYTES = 12;
export const DEFAULT_MAX_SCANNED_ENTRIES = 4000;
export const DEFAULT_MAX_SCAN_DURATION_MS = 3000;
export const DEFAULT_SCAN_CACHE_TTL_MS = 15_000;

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

interface PythonScanResponse {
  readonly scannedEntries: number;
  readonly files: PythonScannedEntry[];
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
  "                if fst.st_size < MIN_BYTES or fst.st_size > max_font_bytes:",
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
  "sys.stdout.write(json.dumps({'scannedEntries': scanned_entries, 'files': discovered}))",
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
  "    buf = bytearray()",
  "    offset = 0",
  "    while offset < expected_bytes:",
  "        chunk = os.pread(file_fd, min(65536, expected_bytes - offset), offset)",
  "        if not chunk:",
  "            fail(16, 'Registered font file was truncated during read')",
  "        buf.extend(chunk)",
  "        offset += len(chunk)",
  "    post = os.fstat(file_fd)",
  "    if not stat.S_ISREG(post.st_mode) or str(post.st_dev) != expected_dev or str(post.st_ino) != expected_ino or post.st_size != expected_bytes or str(post.st_mtime_ns) != expected_mtime_ns:",
  "        fail(17, 'Registered font file changed during read')",
  "    if len(buf) < MIN_BYTES or bytes(buf[:4]) not in MAGIC_HEADERS:",
  "        fail(18, 'Registered font file failed magic header validation')",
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

function createOpaqueFontId(canonicalPath: string): string {
  return crypto.createHash("sha256").update(canonicalPath, "utf8").digest("hex").slice(0, 24);
}

function createFontRevision(devStr: string, inoStr: string, size: number, mtimeNs: string): string {
  return crypto
    .createHash("sha256")
    .update(`${devStr}:${inoStr}:${size}:${mtimeNs}`, "utf8")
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

export class FontDiscoveryService {
  private readonly fontDirs: readonly string[];
  private readonly homeDir: string;
  private readonly maxFontBytes: number;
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
  private readonly inFlightCustomInspections = new Map<string, Promise<ValidatedFontFile | null>>();
  private readonly readBudgetQueue: ReadBudgetWaiter[] = [];
  private readonly helperSlotQueue: HelperSlotWaiter[] = [];
  private readonly activeHelpers = new Set<ChildProcess>();
  private readonly activeHelperGroups = new Set<number>();
  private readonly quarantinedHelperGroups = new Set<number>();
  private readonly helperExitPromises = new Map<ChildProcess, Promise<void>>();
  private quarantineWatchTimer: ReturnType<typeof setInterval> | null = null;
  private inflightScan: Promise<ValidatedFontFile[]> | null = null;
  private cachedScan: { readonly files: ValidatedFontFile[]; readonly expiresAt: number } | null =
    null;
  private inFlightReadBytes = 0;
  private activeHelperSlots = 0;
  private stuckHelperSlots = 0;
  private completedScans = 0;
  private completedReads = 0;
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
    this.cachedScan = null;
    this.allowlist.clear();
    this.stopQuarantineWatcher();
    const disposeErr = new Error("Font discovery service is disposed");
    this.rejectAllQueuedReads(disposeErr);
    this.rejectAllQueuedHelperSlots(disposeErr);

    const helpers = [...this.activeHelpers];
    const pgids = new Set<number>([
      ...this.activeHelperGroups,
      ...this.quarantinedHelperGroups,
    ]);
    this.quarantinedHelperGroups.clear();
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

      void Promise.all<unknown>([...groupPromises, ...exitPromises]).then(finish, finish);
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
    });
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
      if (!isProcessGroupAlive(pgid)) {
        this.releaseQuarantinedHelperGroup(pgid);
        continue;
      }
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        if (!isProcessGroupAlive(pgid)) {
          this.releaseQuarantinedHelperGroup(pgid);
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
   * Discovers local fonts across the four roles (`primary`, `symbol`, `cjk`,
   * `emoji`), registers them in the internal opaque-ID allowlist bound to
   * `(backend, dev, ino, size, mtimeNs, rootPath, relativeSegments, revision)`,
   * and returns their descriptors without exposing filesystem paths.
   */
  async listFonts(options?: ListFontsOptions): Promise<FontDescriptor[]> {
    if (this.disposed) {
      throw new Error("Font discovery service is disposed");
    }

    const candidates = await this.getScannedCandidates();
    const selectedPaths = new Set<string>();
    const descriptors: FontDescriptor[] = [];

    const register = (file: ValidatedFontFile, kind: FontKind, nameOverride?: string): void => {
      const displayName = nameOverride ?? file.name;
      selectedPaths.add(file.path);
      this.registerAllowlistEntry({
        id: file.id,
        path: file.path,
        name: displayName,
        kind,
        bytes: file.bytes,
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
      });
      descriptors.push({
        id: file.id,
        name: displayName,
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
      register(primary, "primary");
    }

    const registerBundled = (
      source: BundledFontSource,
      kind: FontKind,
      virtualPath: string,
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
      register(hostNerdSymbols, "symbol", BUNDLED_NERD_SYMBOLS_FONT_NAME);
    } else if (
      !registerBundled(
        this.bundledNerdSymbols,
        "symbol",
        "bundled://SymbolsNerdFont-Regular.ttf",
      )
    ) {
      const hostNerdFallback = selectBestCandidate(candidates, selectedPaths, (candidate) => {
        if (!isNerdPatchedFontName(candidate.name)) return null;
        return 500 + computeStyleScore(candidate.normalizedName, candidate.extension);
      });
      if (hostNerdFallback) {
        register(hostNerdFallback, "symbol");
      }
    }

    // 3. Emoji fallback (host <= 24 MiB preferred, else bundled SIL OFL 1.1 Noto Color Emoji)
    //    registered BEFORE giant CJK fonts so emoji never misses the client's 32 MiB cache
    //    and triggers restty@0.3.0's Canvas2D native Apple/Windows/Linux Color Emoji rendering.
    const emoji = selectBestCandidate(candidates, selectedPaths, (candidate) =>
      scorePriorityMatch(candidate, EMOJI_FAMILY_PRIORITIES),
    );
    if (emoji) {
      register(emoji, "emoji");
    } else {
      registerBundled(this.bundledEmoji, "emoji", "bundled://NotoEmoji[wght].ttf");
    }

    // 4. General host system symbol fallback (Apple Symbols, Noto Sans Symbols 2, etc.)
    const systemSymbol = selectBestCandidate(candidates, selectedPaths, (candidate) =>
      scorePriorityMatch(candidate, SYSTEM_SYMBOL_FAMILY_PRIORITIES),
    );
    if (systemSymbol) {
      register(
        systemSymbol,
        "symbol",
        systemSymbol.normalizedName.includes("notosanssymbols2")
          ? BUNDLED_SYMBOLS2_FONT_NAME
          : undefined,
      );
    }

    // 5. Noto Sans Symbols 2 fallback (covers technical, clock, dingbat, and geometric
    //    Unicode symbols absent from macOS Apple Symbols.ttf): if Step 4 did not already
    //    select Noto Sans Symbols 2 (e.g. because Apple Symbols won Step 4), first prefer
    //    a host-installed `notosanssymbols2` font; ONLY fall back to bundled SIL OFL 1.1
    //    Noto Sans Symbols 2 when no host `notosanssymbols2` exists.
    if (!systemSymbol || !systemSymbol.normalizedName.includes("notosanssymbols2")) {
      const hostSymbols2 = selectBestCandidate(candidates, selectedPaths, (candidate) => {
        if (!candidate.normalizedName.includes("notosanssymbols2")) return null;
        return 1000 + computeStyleScore(candidate.normalizedName, candidate.extension);
      });
      if (hostSymbols2) {
        register(hostSymbols2, "symbol", BUNDLED_SYMBOLS2_FONT_NAME);
      } else {
        registerBundled(
          this.bundledSymbols2,
          "symbol",
          "bundled://NotoSansSymbols2-Regular.ttf",
        );
      }
    }

    // 6. CJK fallback
    const cjk = selectBestCandidate(candidates, selectedPaths, (candidate) =>
      scorePriorityMatch(candidate, CJK_FAMILY_PRIORITIES),
    );
    if (cjk) {
      register(cjk, "cjk");
    }

    return descriptors;
  }

  /**
   * Reads raw font bytes strictly for a previously discovered, allowlisted
   * opaque font ID via the exact descriptor-relative backend that registered it
   * (NEVER falling back to pathname-based opening — R5-M4):
   * - coalesces concurrent reads by `${id}\0${expectedRevision ?? ""}` and returns
   *   a fresh `.slice()` copy to each caller (R5-M5)
   * - enforces an aggregate in-flight byte budget (`MAX_INFLIGHT_FONT_BYTES`)
   *   via a FIFO async queue around actual file reads (R5-M5)
   */
  async readFontById(id: string, expectedRevision?: string): Promise<Uint8Array> {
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
      this.allowlist.delete(id);
      throw new Error("Registered font has a disallowed extension");
    }

    const coalesceKey = `${id}\0${expectedRevision ?? ""}`;
    let sharedPromise = this.inFlightReads.get(coalesceKey);
    if (!sharedPromise) {
      const created = this.executeBudgetedRead(id, entry).finally(() => {
        if (this.inFlightReads.get(coalesceKey) === created) {
          this.inFlightReads.delete(coalesceKey);
        }
      });
      this.inFlightReads.set(coalesceKey, created);
      sharedPromise = created;
    }

    const bytes = await sharedPromise;
    return bytes.slice();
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
          this.allowlist.delete(id);
          throw new Error(`Bundled font ${entry.name} is unavailable`);
        }
        this.completedReads++;
        return bundledBytes;
      }

      if (entry.relativeSegments.length === 0) {
        this.allowlist.delete(id);
        throw new Error("Invalid registered font path segments");
      }

      let bytes: Uint8Array;
      if (entry.backend === "posix-python-dirfd") {
        const pythonBinary = this.tryResolvePythonBinary();
        if (!pythonBinary) {
          this.allowlist.delete(id);
          throw new Error("Descriptor-relative font reader is unavailable");
        }
        bytes = await this.readFontByIdViaPythonDirFd(pythonBinary, id, entry);
      } else {
        if (!(await this.isLinuxProcFdAvailable())) {
          this.allowlist.delete(id);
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
      expectedBytes: entry.bytes,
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
        maxStdoutBytes: entry.bytes,
        timeoutMs: PYTHON_READ_TIMEOUT_MS,
      });
    } catch (err) {
      this.allowlist.delete(id);
      throw err instanceof Error
        ? err
        : new Error("Registered font file is no longer accessible");
    }

    if (result.exitCode !== 0) {
      this.allowlist.delete(id);
      throw new Error(
        parseHelperErrorMessage(
          result.stderr,
          "Registered font file is no longer accessible",
        ),
      );
    }

    if (result.stdout.byteLength !== entry.bytes) {
      this.allowlist.delete(id);
      throw new Error("Registered font file was truncated during read");
    }

    if (!hasValidFontMagicHeader(result.stdout)) {
      this.allowlist.delete(id);
      throw new Error("Registered font file failed magic header validation");
    }

    return result.stdout;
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
            if (
              !fileStat.isFile() ||
              size < MIN_FONT_FILE_BYTES ||
              size > this.maxFontBytes
            ) {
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
    return discovered;
  }

  private async readFontByIdViaLinuxProcFd(
    id: string,
    entry: RegisteredFont,
  ): Promise<Uint8Array> {
    if (
      entry.relativeSegments.length === 0 ||
      !entry.relativeSegments.every((seg) => isSafePathSegment(seg))
    ) {
      this.allowlist.delete(id);
      throw new Error("Invalid registered font path segments");
    }

    let curHandle: FileHandle;
    if (entry.rootPath !== null) {
      const openedRoot = await this.openCanonicalDirViaLinuxProcFd(entry.rootPath);
      if (!openedRoot) {
        this.allowlist.delete(id);
        throw new Error("Registered font root is no longer accessible");
      }
      if (
        openedRoot.stat.dev.toString() !== entry.rootDevStr ||
        openedRoot.stat.ino.toString() !== entry.rootInoStr
      ) {
        await openedRoot.handle.close().catch(() => {});
        this.allowlist.delete(id);
        throw new Error("Registered font root changed after discovery");
      }
      curHandle = openedRoot.handle;
    } else {
      try {
        curHandle = await fs.open("/", OPEN_DIR_NOFOLLOW_FLAGS);
      } catch {
        this.allowlist.delete(id);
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
          this.allowlist.delete(id);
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
        this.allowlist.delete(id);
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
          this.allowlist.delete(id);
          throw new Error("Registered font escaped its root directory");
        }
      }

      return await this.readVerifiedFileHandle(id, entry, fileHandle);
    } finally {
      if (fileHandle !== null) {
        await fileHandle.close().catch(() => {});
      } else {
        await curHandle.close().catch(() => {});
      }
    }
  }

  private async readVerifiedFileHandle(
    id: string,
    entry: RegisteredFont,
    handle: FileHandle,
  ): Promise<Uint8Array> {
    const stat = await handle.stat({ bigint: true });
    const size = Number(stat.size);
    if (!stat.isFile()) {
      this.allowlist.delete(id);
      throw new Error("Registered font is not a regular file");
    }
    if (size < MIN_FONT_FILE_BYTES || size > this.maxFontBytes) {
      this.allowlist.delete(id);
      throw new Error("Registered font exceeds maximum allowed size");
    }

    if (
      stat.dev.toString() !== entry.devStr ||
      stat.ino.toString() !== entry.inoStr ||
      size !== entry.bytes ||
      stat.mtimeNs.toString() !== entry.mtimeNs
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
    const postStat = await handle.stat({ bigint: true });
    if (
      !postStat.isFile() ||
      postStat.dev.toString() !== entry.devStr ||
      postStat.ino.toString() !== entry.inoStr ||
      Number(postStat.size) !== entry.bytes ||
      postStat.mtimeNs.toString() !== entry.mtimeNs
    ) {
      this.allowlist.delete(id);
      throw new Error("Registered font file changed during read");
    }

    if (!hasValidFontMagicHeader(out)) {
      this.allowlist.delete(id);
      throw new Error("Registered font file failed magic header validation");
    }

    return out;
  }
}
