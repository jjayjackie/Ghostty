import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  UploadAttachmentChunkOutput,
  UploadAttachmentChunkPayload,
  VerifyLocalFileOutput,
} from "../shared/contracts";

export const MAX_ATTACHMENT_FILE_BYTES = 24 * 1024 * 1024; // 24 MiB
export const MAX_ATTACHMENT_TOTAL_BYTES = 128 * 1024 * 1024; // 128 MiB
export const MAX_CONCURRENT_ATTACHMENT_UPLOADS = 16;
export const DEFAULT_ATTACHMENT_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_INFLIGHT_UPLOAD_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_ATTACHMENT_CLEANUP_INTERVAL_MS = 60 * 1000; // 1 minute
export const DEFAULT_RECENT_PROTECTION_MS = 30 * 1000; // 30 seconds batch-sibling eviction protection
export const DEFAULT_BATCH_PIN_TTL_MS = 120 * 1000; // 120 seconds active-batch pin protection (R5-M6)
export const MAX_CONCURRENT_VERIFY_HASHES = 4; // R6-M7: bounded concurrency for streaming fullSha256 verify

const VALID_UPLOAD_ID_PATTERN = /^[a-zA-Z0-9_-]{8,128}$/;
const FORBIDDEN_PATH_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const SAFE_EXT_PATTERN = /^\.[a-z0-9]{1,12}$/i;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const MAX_VERIFY_SAMPLE_BYTES = 65536;
const VERIFY_FULL_HASH_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB streaming full-file SHA-256 buffer

const MIME_TO_EXTENSION: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "image/bmp": ".bmp",
  "image/tiff": ".tiff",
  "image/heic": ".heic",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/json": ".json",
};

export interface AttachmentStoreOptions {
  readonly baseTmpDir?: string;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxConcurrentUploads?: number;
  readonly ttlMs?: number;
  readonly inFlightTtlMs?: number;
  readonly cleanupIntervalMs?: number;
  readonly recentProtectionMs?: number;
  readonly batchPinTtlMs?: number;
  readonly maxConcurrentVerifyHashes?: number;
  readonly onBeforeFullVerifyHash?: (canonicalPath: string) => Promise<void> | void;
  readonly openStagingFile?: (
    filePath: string,
    flags: number,
    mode: number,
  ) => Promise<FileHandle>;
  readonly unlinkFile?: (filePath: string) => Promise<void>;
  readonly now?: () => number;
}

export interface VerifyLocalFileOptions {
  readonly sampleSha256?: string;
  readonly sampleBytes?: number;
  readonly fullSha256?: string;
}

interface InFlightUpload {
  readonly uploadId: string;
  readonly ownerToken: string | null;
  readonly batchId: string | null;
  partPath: string | null;
  readonly fileName: string;
  readonly mimeType: string;
  readonly totalSize: number;
  reservedBytes: number;
  handle: FileHandle | null;
  writtenBytes: number;
  firstChunkHeader: Uint8Array | null;
  lastActivityAt: number;
  busy: boolean;
  aborted: boolean;
  finalized: boolean;
  pendingOpenPromise: Promise<void> | null;
  cleanupPromise: Promise<void> | null;
}

interface StoredAttachmentEntry {
  readonly path: string;
  readonly sizeBytes: number;
  readonly batchId: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  evictionReserved: boolean;
  deleting: boolean;
  deletePromise: Promise<boolean> | null;
}

/**
 * Sniffs common image container magic bytes from the start of a file payload.
 */
export function sniffAttachmentImageExtension(header: Uint8Array | null): string | null {
  if (!header || header.byteLength < 4) {
    return null;
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    header.byteLength >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    return ".png";
  }
  // JPEG: FF D8 FF
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return ".jpg";
  }
  // GIF: GIF87a / GIF89a
  if (
    header.byteLength >= 6 &&
    header[0] === 0x47 &&
    header[1] === 0x49 &&
    header[2] === 0x46 &&
    header[3] === 0x38 &&
    (header[4] === 0x37 || header[4] === 0x39) &&
    header[5] === 0x61
  ) {
    return ".gif";
  }
  // WEBP: RIFF....WEBP
  if (
    header.byteLength >= 12 &&
    header[0] === 0x52 &&
    header[1] === 0x49 &&
    header[2] === 0x46 &&
    header[3] === 0x46 &&
    header[8] === 0x57 &&
    header[9] === 0x45 &&
    header[10] === 0x42 &&
    header[11] === 0x50
  ) {
    return ".webp";
  }
  return null;
}

/**
 * Sanitizes a client-supplied filename into a safe POSIX/Windows basename with
 * magic-byte/MIME extension sniffing when missing or generic.
 */
export function sanitizeAttachmentFileName(
  rawFileName: string,
  mimeType: string,
  headerBytes: Uint8Array | null,
): string {
  const cleanedRaw = rawFileName
    .replace(/[\0\r\n]/g, "")
    .replace(/[\\/]+/g, "/")
    .trim();
  const base = path.posix.basename(cleanedRaw);
  const rawExt = path.posix.extname(base);
  const rawStem = rawExt.length > 0 ? base.slice(0, -rawExt.length) : base;

  const safeStem = rawStem
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 64);

  const sniffedExt = sniffAttachmentImageExtension(headerBytes);
  const normalizedMime = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
  const mimeExt = MIME_TO_EXTENSION[normalizedMime] ?? null;

  let finalExt = "";
  const lowerRawExt = rawExt.toLowerCase();
  if (
    SAFE_EXT_PATTERN.test(lowerRawExt) &&
    lowerRawExt !== ".bin" &&
    lowerRawExt !== ".tmp" &&
    lowerRawExt !== ".part"
  ) {
    finalExt = lowerRawExt;
  } else if (sniffedExt !== null) {
    finalExt = sniffedExt;
  } else if (mimeExt !== null) {
    finalExt = mimeExt;
  } else if (SAFE_EXT_PATTERN.test(lowerRawExt)) {
    finalExt = lowerRawExt;
  }

  const finalStem = safeStem.length > 0 ? safeStem : sniffedExt ? "screenshot" : "attachment";
  return `${finalStem}${finalExt}`;
}

/**
 * Bounded, private local temp file store for pasted screenshots and dropped files.
 *
 * Security & resource guarantees:
 * - Lazy exclusive `0o700` temp dir (`os.tmpdir()/paseo-ghostty-attach-<pid>-<rand>`)
 * - `0o600` files, atomic `.part` -> final rename
 * - Strict `uploadId` validation, sequential offset enforcement, 24 MiB file cap
 * - 128 MiB aggregate stored quota with oldest-first eviction + 16 concurrent upload cap
 * - 30-min TTL reaper (`.unref?.()`) and full recursive removal on `dispose()`
 */
export class AttachmentStore {
  private readonly baseTmpDir: string;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxConcurrentUploads: number;
  private readonly ttlMs: number;
  private readonly inFlightTtlMs: number;
  private readonly cleanupIntervalMs: number;
  private readonly recentProtectionMs: number;
  private readonly batchPinTtlMs: number;
  private readonly maxConcurrentVerifyHashes: number;
  private readonly onBeforeFullVerifyHash:
    | ((canonicalPath: string) => Promise<void> | void)
    | undefined;
  private readonly openStagingFile: (
    filePath: string,
    flags: number,
    mode: number,
  ) => Promise<FileHandle>;
  private readonly unlinkFile: (filePath: string) => Promise<void>;
  private readonly now: () => number;
  private readonly inFlight = new Map<string, InFlightUpload>();
  private readonly stored = new Map<string, StoredAttachmentEntry>();
  private readonly pinnedStoredPaths = new Map<string, number>();
  private readonly orphanedParts = new Map<string, number>();
  private readonly retryingOrphanParts = new Set<string>();
  private storedBytes = 0;
  private reservedInFlightBytes = 0;
  private orphanedPartBytes = 0;
  private activeVerifyHashes = 0;
  private rootDir: string | null = null;
  private initDirPromise: Promise<string> | null = null;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(options?: AttachmentStoreOptions) {
    this.baseTmpDir = options?.baseTmpDir ?? os.tmpdir();
    this.maxFileBytes = Math.max(
      1,
      Math.floor(options?.maxFileBytes ?? MAX_ATTACHMENT_FILE_BYTES),
    );
    this.maxTotalBytes = Math.max(
      this.maxFileBytes,
      Math.floor(options?.maxTotalBytes ?? MAX_ATTACHMENT_TOTAL_BYTES),
    );
    this.maxConcurrentUploads = Math.max(
      1,
      Math.floor(options?.maxConcurrentUploads ?? MAX_CONCURRENT_ATTACHMENT_UPLOADS),
    );
    this.ttlMs = Math.max(1, Math.floor(options?.ttlMs ?? DEFAULT_ATTACHMENT_TTL_MS));
    this.inFlightTtlMs = Math.max(
      1,
      Math.floor(options?.inFlightTtlMs ?? DEFAULT_INFLIGHT_UPLOAD_TTL_MS),
    );
    const rawCleanupIntervalMs =
      options?.cleanupIntervalMs ?? DEFAULT_ATTACHMENT_CLEANUP_INTERVAL_MS;
    this.cleanupIntervalMs =
      rawCleanupIntervalMs <= 0 ? 0 : Math.max(50, Math.floor(rawCleanupIntervalMs));
    const rawRecentProtectionMs =
      options?.recentProtectionMs ?? DEFAULT_RECENT_PROTECTION_MS;
    this.recentProtectionMs =
      rawRecentProtectionMs <= 0 ? 0 : Math.floor(rawRecentProtectionMs);
    const rawBatchPinTtlMs = options?.batchPinTtlMs ?? DEFAULT_BATCH_PIN_TTL_MS;
    this.batchPinTtlMs = rawBatchPinTtlMs <= 0 ? 0 : Math.floor(rawBatchPinTtlMs);
    this.maxConcurrentVerifyHashes = Math.max(
      1,
      Math.floor(options?.maxConcurrentVerifyHashes ?? MAX_CONCURRENT_VERIFY_HASHES),
    );
    this.onBeforeFullVerifyHash = options?.onBeforeFullVerifyHash;
    this.openStagingFile =
      options?.openStagingFile ??
      ((filePath, flags, mode) => fsp.open(filePath, flags, mode));
    this.unlinkFile = options?.unlinkFile ?? ((filePath) => fsp.unlink(filePath));
    this.now = options?.now ?? (() => Date.now());
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get tempDir(): string | null {
    return this.rootDir;
  }

  get activeUploadCount(): number {
    return this.inFlight.size;
  }

  get storedFileCount(): number {
    return this.stored.size;
  }

  get totalStoredBytes(): number {
    return this.storedBytes;
  }

  get totalReservedBytes(): number {
    return this.reservedInFlightBytes + this.orphanedPartBytes;
  }

  get orphanedPartCount(): number {
    return this.orphanedParts.size;
  }

  get activeVerifyHashCount(): number {
    return this.activeVerifyHashes;
  }

  async uploadChunk(input: UploadAttachmentChunkPayload): Promise<UploadAttachmentChunkOutput> {
    if (this.disposed) {
      return {
        ok: false,
        completed: false,
        path: null,
        sizeBytes: 0,
        error: "Attachment store is shutting down",
      };
    }

    if (!VALID_UPLOAD_ID_PATTERN.test(input.uploadId)) {
      return {
        ok: false,
        completed: false,
        path: null,
        sizeBytes: 0,
        error: "Invalid upload identifier",
      };
    }

    if (
      !Number.isInteger(input.totalSize) ||
      input.totalSize < 1 ||
      input.totalSize > this.maxFileBytes
    ) {
      return {
        ok: false,
        completed: false,
        path: null,
        sizeBytes: 0,
        error: `Attachment exceeds maximum allowed size (${Math.round(this.maxFileBytes / (1024 * 1024))} MiB)`,
      };
    }

    if (
      !Number.isInteger(input.offset) ||
      input.offset < 0 ||
      input.offset > input.totalSize
    ) {
      return {
        ok: false,
        completed: false,
        path: null,
        sizeBytes: 0,
        error: "Invalid upload chunk offset",
      };
    }

    const chunk = input.chunk;
    if (!(chunk instanceof Uint8Array)) {
      return {
        ok: false,
        completed: false,
        path: null,
        sizeBytes: 0,
        error: "Invalid upload chunk payload",
      };
    }

    if (input.offset + chunk.byteLength > input.totalSize) {
      return {
        ok: false,
        completed: false,
        path: null,
        sizeBytes: 0,
        error: "Chunk exceeds declared attachment size",
      };
    }

    // R4-H4, R5-M5 & R6-M6: Perform synchronous pre-await admission (pruning, duplicate-uploadId
    // check, concurrent cap check, and aggregate physical stored + reserved quota reservation)
    // BEFORE the very first `await` so parallel callers cannot race or exceed limits.
    const pendingAsyncCleanups: Array<Promise<void>> = [];
    const currentCallExpiredEntries: StoredAttachmentEntry[] = [];
    this.pruneExpiredSync(pendingAsyncCleanups, currentCallExpiredEntries);

    const existing = this.inFlight.get(input.uploadId);
    const normalizedMimeType = input.mimeType ?? "application/octet-stream";
    const normalizedOwnerToken =
      typeof input.ownerToken === "string" && input.ownerToken.length > 0
        ? input.ownerToken
        : null;
    const normalizedBatchId =
      typeof input.batchId === "string" && input.batchId.length > 0
        ? input.batchId
        : null;

    if (normalizedBatchId !== null) {
      this.refreshBatchPins(normalizedBatchId);
    }

    let upload: InFlightUpload;
    let needsStagingInit = false;
    let plannedEvictions: StoredAttachmentEntry[] = [];

    if (!existing) {
      if (input.offset !== 0) {
        if (pendingAsyncCleanups.length > 0) {
          await Promise.allSettled(pendingAsyncCleanups);
        }
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: 0,
          error: "Initial upload chunk must start at offset 0",
        };
      }
      if (this.inFlight.size >= this.maxConcurrentUploads) {
        if (pendingAsyncCleanups.length > 0) {
          await Promise.allSettled(pendingAsyncCleanups);
        }
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: 0,
          error: "Too many concurrent attachment uploads in progress",
        };
      }

      const plan = this.planQuotaEvictionSync(input.totalSize, currentCallExpiredEntries);
      if (plan === null) {
        if (pendingAsyncCleanups.length > 0) {
          await Promise.allSettled(pendingAsyncCleanups);
        }
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: 0,
          error: "Attachment store quota exceeded (recent uploads are protected)",
        };
      }
      plannedEvictions = plan;

      upload = {
        uploadId: input.uploadId,
        ownerToken: normalizedOwnerToken,
        batchId: normalizedBatchId,
        partPath: null,
        fileName: input.fileName,
        mimeType: normalizedMimeType,
        totalSize: input.totalSize,
        reservedBytes: input.totalSize,
        handle: null,
        writtenBytes: 0,
        firstChunkHeader: null,
        lastActivityAt: this.now(),
        busy: true,
        aborted: false,
        finalized: false,
        pendingOpenPromise: null,
        cleanupPromise: null,
      };
      this.inFlight.set(input.uploadId, upload);
      this.reservedInFlightBytes += input.totalSize;
      needsStagingInit = true;
    } else {
      // R5-M5: Reject duplicate/mismatched frames WITHOUT aborting or mutating the active upload!
      if (input.offset === 0) {
        if (pendingAsyncCleanups.length > 0) {
          await Promise.allSettled(pendingAsyncCleanups);
        }
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: existing.writtenBytes,
          error: "Duplicate active uploadId is already in progress",
        };
      }
      if (existing.busy || existing.aborted) {
        if (pendingAsyncCleanups.length > 0) {
          await Promise.allSettled(pendingAsyncCleanups);
        }
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: existing.writtenBytes,
          error: "Concurrent chunk write for the same uploadId is not allowed",
        };
      }
      if (existing.ownerToken !== null && normalizedOwnerToken !== existing.ownerToken) {
        if (pendingAsyncCleanups.length > 0) {
          await Promise.allSettled(pendingAsyncCleanups);
        }
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: existing.writtenBytes,
          error: "Upload ownerToken mismatch",
        };
      }
      if (existing.totalSize !== input.totalSize) {
        if (pendingAsyncCleanups.length > 0) {
          await Promise.allSettled(pendingAsyncCleanups);
        }
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: existing.writtenBytes,
          error: "Upload totalSize mismatch",
        };
      }
      if (existing.fileName !== input.fileName || existing.mimeType !== normalizedMimeType) {
        if (pendingAsyncCleanups.length > 0) {
          await Promise.allSettled(pendingAsyncCleanups);
        }
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: existing.writtenBytes,
          error: "Upload metadata mismatch",
        };
      }
      if (input.offset !== existing.writtenBytes) {
        if (pendingAsyncCleanups.length > 0) {
          await Promise.allSettled(pendingAsyncCleanups);
        }
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: existing.writtenBytes,
          error: `Out-of-order upload chunk (expected offset ${existing.writtenBytes}, got ${input.offset})`,
        };
      }
      if (existing.batchId !== null) {
        this.refreshBatchPins(existing.batchId);
      }
      existing.busy = true;
      upload = existing;
    }

    let keepUpload = false;
    try {
      if (pendingAsyncCleanups.length > 0) {
        await Promise.allSettled(pendingAsyncCleanups);
      }
      if (plannedEvictions.length > 0) {
        await Promise.allSettled(
          plannedEvictions.map((entry) => this.confirmedDeleteStoredEntry(entry)),
        );
      }

      if (needsStagingInit) {
        // R6-M6: Confirm strict physical quota holds AFTER awaited unlinks — NEVER subtract
        // unfinished pending deletions from `storedBytes` or `orphanedPartBytes`!
        const physicalOccupied =
          this.storedBytes + this.reservedInFlightBytes + this.orphanedPartBytes;
        if (physicalOccupied > this.maxTotalBytes) {
          await this.cleanupUploadObject(upload);
          return {
            ok: false,
            completed: false,
            path: null,
            sizeBytes: 0,
            error: "Attachment store quota exceeded (eviction failed)",
          };
        }
        const dir = await this.ensureTempDir();
        if (this.disposed || upload.aborted) {
          await this.cleanupUploadObject(upload);
          return {
            ok: false,
            completed: false,
            path: null,
            sizeBytes: 0,
            error: "Attachment store is shutting down",
          };
        }

        const partPath = path.join(
          dir,
          `.part-${input.uploadId}-${crypto.randomBytes(6).toString("hex")}`,
        );
        const flags =
          fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          (fsConstants.O_NOFOLLOW ?? 0);
        // R7-M3: Track the in-flight open promise so concurrent abortUpload / dispose
        // NEVER finalizes cleanup or releases reservedBytes before `handle` & `partPath`
        // are published (preventing FD and `.part` file leaks on abort-during-open).
        let resolvePendingOpen!: () => void;
        upload.pendingOpenPromise = new Promise<void>((resolve) => {
          resolvePendingOpen = resolve;
        });
        let handle: FileHandle;
        try {
          handle = await this.openStagingFile(partPath, flags, 0o600);
          upload.partPath = partPath;
          upload.handle = handle;
        } finally {
          upload.pendingOpenPromise = null;
          resolvePendingOpen();
        }
        if (this.disposed || upload.aborted) {
          await this.cleanupUploadObject(upload);
          return {
            ok: false,
            completed: false,
            path: null,
            sizeBytes: 0,
            error: "Attachment store is shutting down",
          };
        }
        if (process.platform !== "win32") {
          await handle.chmod(0o600).catch(() => {});
        }
        if (this.disposed || upload.aborted) {
          await this.cleanupUploadObject(upload);
          return {
            ok: false,
            completed: false,
            path: null,
            sizeBytes: 0,
            error: "Attachment store is shutting down",
          };
        }
        this.ensureCleanupTimer();
      }

      if (this.disposed || upload.aborted || upload.handle === null || upload.partPath === null) {
        await this.cleanupUploadObject(upload);
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: 0,
          error: "Attachment store is shutting down",
        };
      }

      if (chunk.byteLength > 0) {
        if (upload.writtenBytes < 16) {
          const prev = upload.firstChunkHeader ?? new Uint8Array(0);
          const needed = Math.min(16 - prev.byteLength, chunk.byteLength);
          if (needed > 0) {
            const combined = new Uint8Array(prev.byteLength + needed);
            combined.set(prev, 0);
            combined.set(chunk.subarray(0, needed), prev.byteLength);
            upload.firstChunkHeader = combined;
          }
        }
        let writtenInChunk = 0;
        while (writtenInChunk < chunk.byteLength) {
          const { bytesWritten } = await upload.handle.write(
            chunk,
            writtenInChunk,
            chunk.byteLength - writtenInChunk,
            upload.writtenBytes + writtenInChunk,
          );
          if (bytesWritten <= 0) {
            throw new Error("Short write while staging attachment");
          }
          writtenInChunk += bytesWritten;
        }
        upload.writtenBytes += writtenInChunk;
      }
      upload.lastActivityAt = this.now();

      if (!input.isFinal) {
        if (upload.writtenBytes >= upload.totalSize) {
          await this.cleanupUploadObject(upload);
          return {
            ok: false,
            completed: false,
            path: null,
            sizeBytes: 0,
            error: "Final chunk must set isFinal=true",
          };
        }
        keepUpload = true;
        return {
          ok: true,
          completed: false,
          path: null,
          sizeBytes: upload.writtenBytes,
          error: null,
        };
      }

      if (upload.writtenBytes !== upload.totalSize) {
        await this.cleanupUploadObject(upload);
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: 0,
          error: `Incomplete attachment upload (expected ${input.totalSize} bytes, received ${upload.writtenBytes})`,
        };
      }

      const dir = this.rootDir;
      if (this.disposed || upload.aborted || dir === null) {
        await this.cleanupUploadObject(upload);
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: 0,
          error: "Attachment store is shutting down",
        };
      }

      const handleToClose = upload.handle;
      upload.handle = null;
      await handleToClose.close();

      if (this.disposed || upload.aborted) {
        await this.cleanupUploadObject(upload);
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: 0,
          error: "Attachment store is shutting down",
        };
      }

      const safeFileName = sanitizeAttachmentFileName(
        upload.fileName,
        upload.mimeType,
        upload.firstChunkHeader,
      );
      const uniquePrefix = `${this.now()}-${crypto.randomBytes(4).toString("hex")}`;
      const finalPath = path.join(dir, `${uniquePrefix}-${safeFileName}`);

      await fsp.rename(upload.partPath, finalPath);
      upload.finalized = true;
      upload.partPath = null;
      if (process.platform !== "win32") {
        await fsp.chmod(finalPath, 0o600).catch(() => {});
      }

      // Atomically transfer bytes from in-flight reservation into stored accounting
      if (this.inFlight.get(upload.uploadId) === upload) {
        this.inFlight.delete(upload.uploadId);
      }
      if (upload.reservedBytes > 0) {
        this.reservedInFlightBytes = Math.max(
          0,
          this.reservedInFlightBytes - upload.reservedBytes,
        );
        upload.reservedBytes = 0;
      }

      if (this.disposed || upload.aborted) {
        await fsp.rm(finalPath, { force: true }).catch(() => {});
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: 0,
          error: "Attachment store is shutting down",
        };
      }

      const createdAt = this.now();
      this.stored.set(finalPath, {
        path: finalPath,
        sizeBytes: upload.writtenBytes,
        batchId: upload.batchId,
        createdAt,
        expiresAt: createdAt + this.ttlMs,
        evictionReserved: false,
        deleting: false,
        deletePromise: null,
      });
      this.storedBytes += upload.writtenBytes;
      // R5-M6: Pin completed files that belong to an explicit batch or completed while sibling
      // uploads are still in-flight (120s TTL) so slow sibling uploads never evict earlier batch files.
      if (this.batchPinTtlMs > 0 && (upload.batchId !== null || this.inFlight.size > 0)) {
        this.pinnedStoredPaths.set(finalPath, createdAt + this.batchPinTtlMs);
      }
      this.ensureCleanupTimer();
      keepUpload = true;

      return {
        ok: true,
        completed: true,
        path: finalPath,
        sizeBytes: upload.writtenBytes,
        error: null,
      };
    } catch (err) {
      await this.cleanupUploadObject(upload);
      return {
        ok: false,
        completed: false,
        path: null,
        sizeBytes: 0,
        error: err instanceof Error ? err.message : "Failed to write attachment chunk",
      };
    } finally {
      upload.busy = false;
      if (!keepUpload && !upload.finalized) {
        await this.cleanupUploadObject(upload);
      }
    }
  }

  /**
   * R5-M5 & R5-M6: Explicitly aborts an in-flight upload (enforcing `ownerToken` if set
   * on the upload), closing its file descriptor, unlinking `.part`, and releasing reserved quota.
   */
  async abortUpload(uploadId: string, ownerToken?: string): Promise<boolean> {
    if (this.disposed || typeof uploadId !== "string" || !VALID_UPLOAD_ID_PATTERN.test(uploadId)) {
      return false;
    }
    const upload = this.inFlight.get(uploadId);
    if (!upload) {
      return false;
    }
    if (upload.ownerToken !== null && ownerToken !== upload.ownerToken) {
      return false;
    }
    await this.cleanupUploadObject(upload);
    return true;
  }

  /**
   * R5-M6: Pins a stored attachment path against quota eviction until `now + ttlMs`
   * (default `120_000` ms) or explicit release via `releaseStoredAttachments`.
   */
  pinStoredAttachment(filePath: string, ttlMs: number = this.batchPinTtlMs): boolean {
    if (this.disposed || !this.stored.has(filePath)) {
      return false;
    }
    const effectiveTtl = Math.max(0, Math.floor(ttlMs));
    if (effectiveTtl <= 0) {
      return false;
    }
    this.pinnedStoredPaths.set(filePath, this.now() + effectiveTtl);
    return true;
  }

  /**
   * R5-M6: Releases explicit eviction pins on one or more stored attachment paths.
   */
  releaseStoredAttachments(filePaths: readonly string[]): number {
    let released = 0;
    for (const filePath of filePaths) {
      if (this.pinnedStoredPaths.delete(filePath)) {
        released++;
      }
    }
    return released;
  }

  /**
   * R4-M4, R4-M5 & R5-M7: Verifies that a client-supplied local file path refers to a real,
   * readable regular file on the daemon host without `.trim()`-stripping trailing spaces,
   * using platform-native segment splitting (preserving POSIX filenames containing `\`),
   * re-validating the canonical `realpath` target against control characters, and optionally
   * verifying `expectedSize`, prefix `sampleSha256` (`sampleBytes`), and/or streaming `fullSha256`.
   */
  async verifyLocalFile(
    filePath: string,
    expectedSize?: number,
    options?: VerifyLocalFileOptions,
  ): Promise<VerifyLocalFileOutput> {
    if (
      this.disposed ||
      typeof filePath !== "string" ||
      filePath.length === 0 ||
      filePath.length > 4096 ||
      FORBIDDEN_PATH_CHAR_PATTERN.test(filePath) ||
      !path.isAbsolute(filePath)
    ) {
      return { exists: false, normalizedPath: null };
    }

    // Reject lexical `..` segments using daemon platform separator semantics so valid POSIX
    // basenames containing literal `\` are NOT falsely rejected (R5-M7 / R4-M5).
    const rawSegments =
      process.platform === "win32" ? filePath.split(/[\\/]+/) : filePath.split(/\/+/);
    if (rawSegments.includes("..")) {
      return { exists: false, normalizedPath: null };
    }

    const sampleSha256 = options?.sampleSha256;
    const sampleBytesOpt = options?.sampleBytes;
    const fullSha256 = options?.fullSha256;
    if (sampleSha256 !== undefined && !SHA256_HEX_PATTERN.test(sampleSha256)) {
      return { exists: false, normalizedPath: null };
    }
    if (fullSha256 !== undefined && !SHA256_HEX_PATTERN.test(fullSha256)) {
      return { exists: false, normalizedPath: null };
    }
    if (
      sampleBytesOpt !== undefined &&
      (!Number.isInteger(sampleBytesOpt) ||
        sampleBytesOpt < 1 ||
        sampleBytesOpt > MAX_VERIFY_SAMPLE_BYTES)
    ) {
      return { exists: false, normalizedPath: null };
    }

    const expectedSampleSha = sampleSha256?.toLowerCase();
    const expectedFullSha = fullSha256?.toLowerCase();

    let fh: FileHandle | null = null;
    try {
      fh = await fsp.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
      // R7-M4: Capture high-resolution bigint metadata (`dev`, `ino`, `size`, `mtimeNs`, `ctimeNs`)
      // before hashing so any same-length in-place overwrite during verification is detected!
      const stat = await fh.stat({ bigint: true });
      const fileSize = Number(stat.size);
      if (!stat.isFile() || !Number.isSafeInteger(fileSize) || fileSize < 0) {
        return { exists: false, normalizedPath: null };
      }
      if (
        expectedSize !== undefined &&
        Number.isFinite(expectedSize) &&
        fileSize !== expectedSize
      ) {
        return { exists: false, normalizedPath: null };
      }

      const canonicalPath = await fsp.realpath(filePath);
      if (
        canonicalPath.length === 0 ||
        canonicalPath.length > 4096 ||
        FORBIDDEN_PATH_CHAR_PATTERN.test(canonicalPath)
      ) {
        return { exists: false, normalizedPath: null };
      }

      const realStat = await fsp.stat(canonicalPath, { bigint: true });
      if (
        !realStat.isFile() ||
        realStat.dev !== stat.dev ||
        realStat.ino !== stat.ino ||
        realStat.size !== stat.size ||
        realStat.mtimeNs !== stat.mtimeNs ||
        realStat.ctimeNs !== stat.ctimeNs
      ) {
        return { exists: false, normalizedPath: null };
      }

      if (expectedSampleSha !== undefined) {
        const bytesToRead =
          sampleBytesOpt !== undefined
            ? sampleBytesOpt
            : Math.min(fileSize, MAX_VERIFY_SAMPLE_BYTES);
        if (fileSize < bytesToRead) {
          return { exists: false, normalizedPath: null };
        }
        const sampleBuf = new Uint8Array(bytesToRead);
        let readPos = 0;
        while (readPos < bytesToRead) {
          const { bytesRead } = await fh.read(
            sampleBuf,
            readPos,
            bytesToRead - readPos,
            readPos,
          );
          if (bytesRead <= 0) {
            return { exists: false, normalizedPath: null };
          }
          readPos += bytesRead;
        }
        const postSampleStat = await fh.stat({ bigint: true });
        if (
          !postSampleStat.isFile() ||
          postSampleStat.dev !== stat.dev ||
          postSampleStat.ino !== stat.ino ||
          postSampleStat.size !== stat.size ||
          postSampleStat.mtimeNs !== stat.mtimeNs ||
          postSampleStat.ctimeNs !== stat.ctimeNs
        ) {
          return { exists: false, normalizedPath: null };
        }
        const actualSha = crypto.createHash("sha256").update(sampleBuf).digest("hex");
        if (actualSha !== expectedSampleSha) {
          return { exists: false, normalizedPath: null };
        }
      }

      if (expectedFullSha !== undefined) {
        // R6-M7: Enforce maxFileBytes cap BEFORE streaming full-file SHA-256 even when expectedSize is omitted
        if (fileSize > this.maxFileBytes) {
          return { exists: false, normalizedPath: null };
        }
        // R6-M7: Enforce bounded concurrency cap on full-file SHA-256 streaming
        if (this.activeVerifyHashes >= this.maxConcurrentVerifyHashes) {
          return { exists: false, normalizedPath: null };
        }
        this.activeVerifyHashes++;
        try {
          if (this.onBeforeFullVerifyHash) {
            await this.onBeforeFullVerifyHash(canonicalPath);
          }
          if (this.disposed) {
            return { exists: false, normalizedPath: null };
          }
          const fullHash = crypto.createHash("sha256");
          const chunkLen = Math.min(VERIFY_FULL_HASH_CHUNK_BYTES, Math.max(1, fileSize));
          const chunkBuf = new Uint8Array(chunkLen);
          let pos = 0;
          while (pos < fileSize) {
            const toRead = Math.min(chunkBuf.byteLength, fileSize - pos);
            const { bytesRead } = await fh.read(chunkBuf, 0, toRead, pos);
            if (bytesRead <= 0) {
              return { exists: false, normalizedPath: null };
            }
            fullHash.update(chunkBuf.subarray(0, bytesRead));
            pos += bytesRead;
          }
          const postStat = await fh.stat({ bigint: true });
          if (
            !postStat.isFile() ||
            postStat.size !== stat.size ||
            postStat.dev !== stat.dev ||
            postStat.ino !== stat.ino ||
            postStat.mtimeNs !== stat.mtimeNs ||
            postStat.ctimeNs !== stat.ctimeNs
          ) {
            return { exists: false, normalizedPath: null };
          }
          // R6-M7 & R7-M4: Re-verify canonical realpath + path stat (dev, ino, size, mtimeNs, ctimeNs)
          // AFTER hashing finishes so concurrent renames OR same-length in-place overwrites are caught!
          const postRealPath = await fsp.realpath(filePath);
          if (
            postRealPath !== canonicalPath ||
            FORBIDDEN_PATH_CHAR_PATTERN.test(postRealPath)
          ) {
            return { exists: false, normalizedPath: null };
          }
          const postPathStat = await fsp.stat(postRealPath, { bigint: true });
          if (
            !postPathStat.isFile() ||
            postPathStat.dev !== stat.dev ||
            postPathStat.ino !== stat.ino ||
            postPathStat.size !== stat.size ||
            postPathStat.mtimeNs !== stat.mtimeNs ||
            postPathStat.ctimeNs !== stat.ctimeNs
          ) {
            return { exists: false, normalizedPath: null };
          }
          if (fullHash.digest("hex") !== expectedFullSha) {
            return { exists: false, normalizedPath: null };
          }
        } finally {
          this.activeVerifyHashes = Math.max(0, this.activeVerifyHashes - 1);
        }
      }

      return {
        exists: true,
        normalizedPath: canonicalPath,
      };
    } catch {
      return { exists: false, normalizedPath: null };
    } finally {
      if (fh !== null) {
        await fh.close().catch(() => {});
      }
    }
  }

  async pruneExpired(): Promise<void> {
    const cleanups: Array<Promise<void>> = [];
    this.pruneExpiredSync(cleanups);
    if (cleanups.length > 0) {
      await Promise.allSettled(cleanups);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.cleanupTimer !== null) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }

    for (const upload of [...this.inFlight.values()]) {
      await this.cleanupUploadObject(upload);
    }
    this.inFlight.clear();
    this.reservedInFlightBytes = 0;
    this.orphanedParts.clear();
    this.retryingOrphanParts.clear();
    this.orphanedPartBytes = 0;
    this.stored.clear();
    this.pinnedStoredPaths.clear();
    this.storedBytes = 0;

    if (this.initDirPromise !== null) {
      await this.initDirPromise.catch(() => undefined);
      this.initDirPromise = null;
    }

    const dir = this.rootDir;
    this.rootDir = null;
    if (dir !== null) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private refreshBatchPins(batchId: string): void {
    if (this.batchPinTtlMs <= 0) return;
    const expiry = this.now() + this.batchPinTtlMs;
    for (const entry of this.stored.values()) {
      if (entry.batchId === batchId) {
        this.pinnedStoredPaths.set(entry.path, expiry);
      }
    }
  }

  private isEntryPinned(entry: StoredAttachmentEntry, currentNow: number): boolean {
    const pinExpiry = this.pinnedStoredPaths.get(entry.path);
    if (pinExpiry === undefined) {
      return false;
    }
    if (currentNow >= pinExpiry) {
      this.pinnedStoredPaths.delete(entry.path);
      return false;
    }
    return true;
  }

  private async retryDeleteOrphanPart(partPath: string): Promise<void> {
    if (this.retryingOrphanParts.has(partPath)) {
      return;
    }
    const charged = this.orphanedParts.get(partPath);
    if (charged === undefined) {
      return;
    }
    this.retryingOrphanParts.add(partPath);
    try {
      await this.unlinkFile(partPath);
      if (this.orphanedParts.delete(partPath)) {
        this.orphanedPartBytes = Math.max(0, this.orphanedPartBytes - charged);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        if (this.orphanedParts.delete(partPath)) {
          this.orphanedPartBytes = Math.max(0, this.orphanedPartBytes - charged);
        }
      }
    } finally {
      this.retryingOrphanParts.delete(partPath);
    }
  }

  private pruneExpiredSync(
    pendingCleanups: Array<Promise<void>>,
    ownedExpiredEntries?: StoredAttachmentEntry[],
  ): void {
    const currentNow = this.now();

    for (const partPath of [...this.orphanedParts.keys()]) {
      if (!this.retryingOrphanParts.has(partPath)) {
        pendingCleanups.push(this.retryDeleteOrphanPart(partPath));
      }
    }

    for (const upload of [...this.inFlight.values()]) {
      if (!upload.busy && currentNow - upload.lastActivityAt >= this.inFlightTtlMs) {
        pendingCleanups.push(this.cleanupUploadObject(upload));
      }
    }

    for (const [pinnedPath, pinExpiry] of [...this.pinnedStoredPaths.entries()]) {
      if (currentNow >= pinExpiry || !this.stored.has(pinnedPath)) {
        this.pinnedStoredPaths.delete(pinnedPath);
      }
    }

    for (const entry of [...this.stored.values()]) {
      if (
        currentNow >= entry.expiresAt &&
        !entry.evictionReserved &&
        !entry.deleting &&
        !this.isEntryPinned(entry, currentNow)
      ) {
        entry.evictionReserved = true;
        ownedExpiredEntries?.push(entry);
        pendingCleanups.push(
          this.confirmedDeleteStoredEntry(entry).then(() => undefined),
        );
      }
    }
  }

  /**
   * R6-M6: Synchronously selects unprotected, unpinned, non-evicting stored files in FIFO order
   * to bring `physicalOccupied + neededBytes <= maxTotalBytes`.
   * NEVER subtracts unfinished pending deletions from OTHER callers — only entries whose unlink
   * THIS exact call will await before writing (`ownedExpiredEntries` + returned victims) are
   * projected, and physical quota is strictly re-verified AFTER all awaited unlinks complete!
   */
  private planQuotaEvictionSync(
    neededBytes: number,
    ownedExpiredEntries: readonly StoredAttachmentEntry[] = [],
  ): StoredAttachmentEntry[] | null {
    const physicalOccupied =
      this.storedBytes + this.reservedInFlightBytes + this.orphanedPartBytes;
    if (physicalOccupied + neededBytes <= this.maxTotalBytes) {
      return [];
    }

    const currentNow = this.now();
    const candidatesToEvict: StoredAttachmentEntry[] = [];
    let projectedBytes = physicalOccupied + neededBytes;
    for (const expired of ownedExpiredEntries) {
      projectedBytes -= expired.sizeBytes;
    }

    for (const entry of this.stored.values()) {
      if (projectedBytes <= this.maxTotalBytes) {
        break;
      }
      if (entry.evictionReserved || entry.deleting) {
        continue;
      }
      if (currentNow - entry.createdAt < this.recentProtectionMs) {
        continue;
      }
      if (this.isEntryPinned(entry, currentNow)) {
        continue;
      }
      candidatesToEvict.push(entry);
      projectedBytes -= entry.sizeBytes;
    }

    if (projectedBytes > this.maxTotalBytes) {
      return null;
    }

    for (const evicted of candidatesToEvict) {
      evicted.evictionReserved = true;
    }
    return candidatesToEvict;
  }

  /**
   * R5-M6 & R6-M6: Keeps bytes charged in `storedBytes` until filesystem deletion is confirmed
   * (`unlinkFile` succeeds or throws `ENOENT`). Non-`ENOENT` errors keep the entry and
   * its byte charge intact so quota accounting never under-counts live disk usage.
   */
  private async confirmedDeleteStoredEntry(entry: StoredAttachmentEntry): Promise<boolean> {
    if (this.stored.get(entry.path) !== entry) {
      entry.evictionReserved = false;
      return true;
    }
    if (entry.deletePromise !== null) {
      return entry.deletePromise;
    }
    entry.deleting = true;
    const run = (async (): Promise<boolean> => {
      try {
        await this.unlinkFile(entry.path);
        if (this.stored.get(entry.path) === entry) {
          this.stored.delete(entry.path);
          this.storedBytes = Math.max(0, this.storedBytes - entry.sizeBytes);
          this.pinnedStoredPaths.delete(entry.path);
        }
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT") {
          if (this.stored.get(entry.path) === entry) {
            this.stored.delete(entry.path);
            this.storedBytes = Math.max(0, this.storedBytes - entry.sizeBytes);
            this.pinnedStoredPaths.delete(entry.path);
          }
          return true;
        }
        return false;
      } finally {
        entry.deleting = false;
        entry.evictionReserved = false;
        entry.deletePromise = null;
      }
    })();
    entry.deletePromise = run;
    return run;
  }

  /**
   * R6-M6: Keeps `reservedBytes` charged until `.part` unlink is confirmed (`unlinkFile`
   * succeeds or returns `ENOENT`). On non-`ENOENT` unlink failure, transfers the byte
   * charge into `orphanedParts` (still charged in `totalReservedBytes` and quota checks!)
   * and retries deletion on subsequent `pruneExpired` / `uploadChunk` calls.
   */
  private cleanupUploadObject(upload: InFlightUpload): Promise<void> {
    if (upload.cleanupPromise !== null) {
      return upload.cleanupPromise;
    }
    upload.aborted = true;
    if (this.inFlight.get(upload.uploadId) === upload) {
      this.inFlight.delete(upload.uploadId);
    }

    const cleanup = (async (): Promise<void> => {
      // R7-M3: Wait for any in-flight `openStagingFile` to publish `upload.handle` and
      // `upload.partPath` (or fail) BEFORE closing, unlinking, and releasing `reservedBytes`!
      if (upload.pendingOpenPromise !== null) {
        await upload.pendingOpenPromise;
      }

      const handle = upload.handle;
      upload.handle = null;
      if (handle !== null) {
        await handle.close().catch(() => {});
      }

      const partPath = upload.partPath;
      upload.partPath = null;
      const heldBytes = upload.reservedBytes;

      const releaseHeldBytes = (): void => {
        if (upload.reservedBytes > 0) {
          this.reservedInFlightBytes = Math.max(
            0,
            this.reservedInFlightBytes - upload.reservedBytes,
          );
          upload.reservedBytes = 0;
        }
      };

      if (partPath === null || upload.finalized) {
        releaseHeldBytes();
        return;
      }

      try {
        await this.unlinkFile(partPath);
        releaseHeldBytes();
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT" || this.disposed) {
          releaseHeldBytes();
          return;
        }
        // Retain physical byte charge in orphanedParts & schedule retry until unlink succeeds!
        releaseHeldBytes();
        if (heldBytes > 0 && !this.orphanedParts.has(partPath)) {
          this.orphanedParts.set(partPath, heldBytes);
          this.orphanedPartBytes += heldBytes;
        }
      }
    })();

    upload.cleanupPromise = cleanup;
    return cleanup;
  }

  private async ensureTempDir(): Promise<string> {
    if (this.disposed) {
      throw new Error("Attachment store is shutting down");
    }
    if (this.rootDir !== null) {
      return this.rootDir;
    }
    if (this.initDirPromise !== null) {
      return this.initDirPromise;
    }

    const creating = (async (): Promise<string> => {
      const prefix = path.join(
        this.baseTmpDir,
        `paseo-ghostty-attach-${process.pid}-${crypto.randomBytes(4).toString("hex")}-`,
      );
      const dir = await fsp.mkdtemp(prefix);
      if (process.platform !== "win32") {
        await fsp.chmod(dir, 0o700);
      }
      if (this.disposed) {
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
        throw new Error("Attachment store is shutting down");
      }
      this.rootDir = dir;
      return dir;
    })();

    this.initDirPromise = creating;
    try {
      return await creating;
    } catch (err) {
      if (this.initDirPromise === creating) {
        this.initDirPromise = null;
      }
      throw err;
    }
  }

  private ensureCleanupTimer(): void {
    if (this.disposed || this.cleanupTimer !== null || this.cleanupIntervalMs <= 0) {
      return;
    }
    const timer = setInterval(() => {
      void this.pruneExpired();
    }, this.cleanupIntervalMs);
    timer.unref?.();
    this.cleanupTimer = timer;
  }
}
