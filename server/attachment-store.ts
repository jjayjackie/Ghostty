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

const VALID_UPLOAD_ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;
const FORBIDDEN_PATH_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const SAFE_EXT_PATTERN = /^\.[a-z0-9]{1,12}$/i;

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
  readonly now?: () => number;
}

interface InFlightUpload {
  readonly uploadId: string;
  readonly partPath: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly totalSize: number;
  readonly handle: FileHandle;
  writtenBytes: number;
  firstChunkHeader: Uint8Array | null;
  lastActivityAt: number;
  busy: boolean;
}

interface StoredAttachmentEntry {
  readonly path: string;
  readonly sizeBytes: number;
  readonly createdAt: number;
  readonly expiresAt: number;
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
  private readonly now: () => number;
  private readonly inFlight = new Map<string, InFlightUpload>();
  private readonly stored = new Map<string, StoredAttachmentEntry>();
  private storedBytes = 0;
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

    await this.pruneExpired();

    let upload = this.inFlight.get(input.uploadId);
    if (!upload) {
      if (input.offset !== 0) {
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: 0,
          error: "Initial upload chunk must start at offset 0",
        };
      }
      if (this.inFlight.size >= this.maxConcurrentUploads) {
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: 0,
          error: "Too many concurrent attachment uploads in progress",
        };
      }

      let dir: string;
      try {
        dir = await this.ensureTempDir();
      } catch (err) {
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: 0,
          error: err instanceof Error ? err.message : "Failed to initialize attachment directory",
        };
      }

      if (this.disposed) {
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
      let handle: FileHandle;
      try {
        const flags =
          fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          (fsConstants.O_NOFOLLOW ?? 0);
        handle = await fsp.open(partPath, flags, 0o600);
        if (process.platform !== "win32") {
          await handle.chmod(0o600).catch(() => {});
        }
      } catch (err) {
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: 0,
          error: err instanceof Error ? err.message : "Failed to create attachment staging file",
        };
      }

      upload = {
        uploadId: input.uploadId,
        partPath,
        fileName: input.fileName,
        mimeType: input.mimeType ?? "application/octet-stream",
        totalSize: input.totalSize,
        handle,
        writtenBytes: 0,
        firstChunkHeader: null,
        lastActivityAt: this.now(),
        busy: false,
      };
      this.inFlight.set(input.uploadId, upload);
      this.ensureCleanupTimer();
    } else {
      if (upload.busy) {
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: upload.writtenBytes,
          error: "Concurrent chunk write for the same uploadId is not allowed",
        };
      }
      if (upload.totalSize !== input.totalSize) {
        await this.abortUpload(upload.uploadId);
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: 0,
          error: "Upload totalSize mismatch",
        };
      }
      if (input.offset !== upload.writtenBytes) {
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: upload.writtenBytes,
          error: `Out-of-order upload chunk (expected offset ${upload.writtenBytes}, got ${input.offset})`,
        };
      }
    }

    upload.busy = true;
    try {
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
          await this.abortUpload(upload.uploadId);
          return {
            ok: false,
            completed: false,
            path: null,
            sizeBytes: 0,
            error: "Final chunk must set isFinal=true",
          };
        }
        return {
          ok: true,
          completed: false,
          path: null,
          sizeBytes: upload.writtenBytes,
          error: null,
        };
      }

      if (upload.writtenBytes !== upload.totalSize) {
        await this.abortUpload(upload.uploadId);
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: 0,
          error: `Incomplete attachment upload (expected ${input.totalSize} bytes, received ${upload.writtenBytes})`,
        };
      }

      const dir = this.rootDir;
      if (this.disposed || dir === null) {
        await this.abortUpload(upload.uploadId);
        return {
          ok: false,
          completed: false,
          path: null,
          sizeBytes: 0,
          error: "Attachment store is shutting down",
        };
      }

      this.inFlight.delete(upload.uploadId);
      await upload.handle.close();

      const safeFileName = sanitizeAttachmentFileName(
        upload.fileName,
        upload.mimeType,
        upload.firstChunkHeader,
      );
      const uniquePrefix = `${this.now()}-${crypto.randomBytes(4).toString("hex")}`;
      const finalPath = path.join(dir, `${uniquePrefix}-${safeFileName}`);

      await fsp.rename(upload.partPath, finalPath);
      if (process.platform !== "win32") {
        await fsp.chmod(finalPath, 0o600).catch(() => {});
      }

      const createdAt = this.now();
      this.stored.set(finalPath, {
        path: finalPath,
        sizeBytes: upload.writtenBytes,
        createdAt,
        expiresAt: createdAt + this.ttlMs,
      });
      this.storedBytes += upload.writtenBytes;
      await this.enforceQuota(finalPath);
      this.ensureCleanupTimer();

      return {
        ok: true,
        completed: true,
        path: finalPath,
        sizeBytes: upload.writtenBytes,
        error: null,
      };
    } catch (err) {
      await this.abortUpload(upload.uploadId);
      return {
        ok: false,
        completed: false,
        path: null,
        sizeBytes: 0,
        error: err instanceof Error ? err.message : "Failed to write attachment chunk",
      };
    } finally {
      upload.busy = false;
    }
  }

  /**
   * Verifies that a client-supplied local file path refers to a real, readable
   * regular file on the daemon host (and optionally matches `expectedSize`),
   * returning its canonical normalized path without reading or leaking file contents.
   */
  async verifyLocalFile(
    filePath: string,
    expectedSize?: number,
  ): Promise<VerifyLocalFileOutput> {
    if (
      this.disposed ||
      typeof filePath !== "string" ||
      FORBIDDEN_PATH_CHAR_PATTERN.test(filePath)
    ) {
      return { exists: false, normalizedPath: null };
    }

    const trimmed = filePath.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > 4096 ||
      !path.isAbsolute(trimmed)
    ) {
      return { exists: false, normalizedPath: null };
    }

    // Reject lexical `..` segments to prevent path traversal ambiguity
    const rawSegments = trimmed.split(/[\\/]+/);
    if (rawSegments.includes("..")) {
      return { exists: false, normalizedPath: null };
    }

    try {
      const canonicalPath = await fsp.realpath(trimmed);
      const stat = await fsp.stat(canonicalPath);
      if (!stat.isFile()) {
        return { exists: false, normalizedPath: null };
      }
      if (expectedSize !== undefined && Number.isFinite(expectedSize) && stat.size !== expectedSize) {
        return { exists: false, normalizedPath: null };
      }
      return {
        exists: true,
        normalizedPath: canonicalPath,
      };
    } catch {
      return { exists: false, normalizedPath: null };
    }
  }

  async pruneExpired(): Promise<void> {
    const currentNow = this.now();

    for (const [uploadId, upload] of [...this.inFlight.entries()]) {
      if (!upload.busy && currentNow - upload.lastActivityAt >= this.inFlightTtlMs) {
        await this.abortUpload(uploadId);
      }
    }

    for (const [filePath, entry] of [...this.stored.entries()]) {
      if (currentNow >= entry.expiresAt) {
        this.stored.delete(filePath);
        this.storedBytes = Math.max(0, this.storedBytes - entry.sizeBytes);
        await fsp.rm(filePath, { force: true }).catch(() => {});
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.cleanupTimer !== null) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }

    for (const uploadId of [...this.inFlight.keys()]) {
      await this.abortUpload(uploadId);
    }
    this.stored.clear();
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

  private async abortUpload(uploadId: string): Promise<void> {
    const upload = this.inFlight.get(uploadId);
    if (!upload) return;
    this.inFlight.delete(uploadId);
    await upload.handle.close().catch(() => {});
    await fsp.rm(upload.partPath, { force: true }).catch(() => {});
  }

  private async enforceQuota(protectedPath: string): Promise<void> {
    if (this.storedBytes <= this.maxTotalBytes) {
      return;
    }
    for (const [filePath, entry] of [...this.stored.entries()]) {
      if (this.storedBytes <= this.maxTotalBytes) {
        break;
      }
      if (filePath === protectedPath) {
        continue;
      }
      this.stored.delete(filePath);
      this.storedBytes = Math.max(0, this.storedBytes - entry.sizeBytes);
      await fsp.rm(filePath, { force: true }).catch(() => {});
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
