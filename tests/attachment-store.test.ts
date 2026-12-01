import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AttachmentStore,
  DEFAULT_ATTACHMENT_TTL_MS,
  DEFAULT_BATCH_PIN_TTL_MS,
  DEFAULT_RECENT_PROTECTION_MS,
  MAX_ATTACHMENT_FILE_BYTES,
  MAX_ATTACHMENT_TOTAL_BYTES,
  MAX_CONCURRENT_ATTACHMENT_UPLOADS,
  MAX_CONCURRENT_VERIFY_HASHES,
  sanitizeAttachmentFileName,
  sniffAttachmentImageExtension,
} from "../server/attachment-store";

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG_HEADER = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const GIF87A_HEADER = new TextEncoder().encode("GIF87a012345");
const GIF89A_HEADER = new TextEncoder().encode("GIF89a012345");
const WEBP_HEADER = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, // RIFF
  0x24, 0x00, 0x00, 0x00, // size
  0x57, 0x45, 0x42, 0x50, // WEBP
  0x56, 0x50, 0x38, 0x20, // VP8
]);

describe("server/attachment-store helpers", () => {
  it("sniffs PNG, JPEG, GIF87a/89a, and WEBP magic headers", () => {
    expect(sniffAttachmentImageExtension(PNG_HEADER)).toBe(".png");
    expect(sniffAttachmentImageExtension(JPEG_HEADER)).toBe(".jpg");
    expect(sniffAttachmentImageExtension(GIF87A_HEADER)).toBe(".gif");
    expect(sniffAttachmentImageExtension(GIF89A_HEADER)).toBe(".gif");
    expect(sniffAttachmentImageExtension(WEBP_HEADER)).toBe(".webp");
    expect(sniffAttachmentImageExtension(new Uint8Array([0x01, 0x02, 0x03]))).toBeNull();
    expect(sniffAttachmentImageExtension(new TextEncoder().encode("plain text file"))).toBeNull();
    expect(sniffAttachmentImageExtension(null)).toBeNull();
  });

  it("sanitizes filenames against traversal/control chars and applies magic-byte & MIME extension sniffing", () => {
    expect(
      sanitizeAttachmentFileName("../../evil/path/screen shot (1).png", "image/png", PNG_HEADER),
    ).toBe("screen-shot-1.png");
    expect(
      sanitizeAttachmentFileName("C:\\Users\\dev\\clip\0\n.bin", "application/octet-stream", JPEG_HEADER),
    ).toBe("clip.jpg");
    expect(
      sanitizeAttachmentFileName("pasted-image", "application/octet-stream", WEBP_HEADER),
    ).toBe("pasted-image.webp");
    expect(
      sanitizeAttachmentFileName("clipboard.tmp", "image/png", null),
    ).toBe("clipboard.png");
    expect(
      sanitizeAttachmentFileName("report", "application/pdf; charset=binary", null),
    ).toBe("report.pdf");
    expect(
      sanitizeAttachmentFileName("...", "application/octet-stream", PNG_HEADER),
    ).toBe("screenshot.png");
    expect(
      sanitizeAttachmentFileName("///", "application/octet-stream", null),
    ).toBe("attachment");
  });
});

describe("AttachmentStore", () => {
  let tmpBase: string;

  beforeEach(async () => {
    tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "ghostty-attach-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpBase, { recursive: true, force: true });
  });

  it("exports expected production limits", () => {
    expect(MAX_ATTACHMENT_FILE_BYTES).toBe(24 * 1024 * 1024);
    expect(MAX_ATTACHMENT_TOTAL_BYTES).toBe(128 * 1024 * 1024);
    expect(MAX_CONCURRENT_ATTACHMENT_UPLOADS).toBe(16);
    expect(DEFAULT_ATTACHMENT_TTL_MS).toBe(30 * 60 * 1000);
  });

  it("lazily creates a 0o700 temp dir, streams multi-chunk uploads atomically with 0o600 permissions, and cleans up on dispose", async () => {
    const store = new AttachmentStore({ baseTmpDir: tmpBase, cleanupIntervalMs: 0 });
    expect(store.tempDir).toBeNull();
    expect(store.activeUploadCount).toBe(0);
    expect(store.storedFileCount).toBe(0);

    // Split WEBP payload across 3 small chunks (first chunk only 4 bytes -> verifies header accumulation!)
    const payload = new Uint8Array(64);
    payload.set(WEBP_HEADER, 0);
    for (let i = WEBP_HEADER.byteLength; i < payload.byteLength; i++) {
      payload[i] = i & 0xff;
    }

    const r1 = await store.uploadChunk({
      uploadId: "webp_upload_001",
      fileName: "pasted.bin",
      mimeType: "application/octet-stream",
      totalSize: payload.byteLength,
      offset: 0,
      chunk: payload.slice(0, 4),
      isFinal: false,
    });
    expect(r1).toEqual({ ok: true, completed: false, path: null, sizeBytes: 4, error: null });
    expect(store.activeUploadCount).toBe(1);
    expect(store.tempDir).toBeTruthy();

    const r2 = await store.uploadChunk({
      uploadId: "webp_upload_001",
      fileName: "pasted.bin",
      mimeType: "application/octet-stream",
      totalSize: payload.byteLength,
      offset: 4,
      chunk: payload.slice(4, 24),
      isFinal: false,
    });
    expect(r2).toEqual({ ok: true, completed: false, path: null, sizeBytes: 24, error: null });

    const r3 = await store.uploadChunk({
      uploadId: "webp_upload_001",
      fileName: "pasted.bin",
      mimeType: "application/octet-stream",
      totalSize: payload.byteLength,
      offset: 24,
      chunk: payload.slice(24),
      isFinal: true,
    });
    expect(r3.ok).toBe(true);
    expect(r3.completed).toBe(true);
    expect(r3.sizeBytes).toBe(payload.byteLength);
    expect(r3.error).toBeNull();
    expect(r3.path).toMatch(/pasted\.webp$/);
    expect(store.activeUploadCount).toBe(0);
    expect(store.storedFileCount).toBe(1);
    expect(store.totalStoredBytes).toBe(payload.byteLength);

    // Exact file contents & zero leftover .part files
    const onDisk = await fs.readFile(r3.path!);
    expect(Array.from(onDisk)).toEqual(Array.from(payload));
    const dirEntries = await fs.readdir(store.tempDir!);
    expect(dirEntries.some((entry) => entry.endsWith(".part"))).toBe(false);

    if (process.platform !== "win32") {
      const dirStat = await fs.stat(store.tempDir!);
      const fileStat = await fs.stat(r3.path!);
      expect(dirStat.mode & 0o777).toBe(0o700);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    const dirBeforeDispose = store.tempDir!;
    await store.dispose();
    expect(store.isDisposed).toBe(true);
    expect(store.storedFileCount).toBe(0);
    expect(store.totalStoredBytes).toBe(0);
    await expect(fs.stat(dirBeforeDispose)).rejects.toThrow();

    // Post-dispose uploads are rejected cleanly
    const postDispose = await store.uploadChunk({
      uploadId: "after_dispose_1",
      fileName: "a.png",
      mimeType: "image/png",
      totalSize: PNG_HEADER.byteLength,
      offset: 0,
      chunk: PNG_HEADER,
      isFinal: true,
    });
    expect(postDispose.ok).toBe(false);
    expect(postDispose.error).toMatch(/shutting down/i);
  });

  it("enforces uploadId, size caps, sequential offsets, totalSize consistency, finalization, and concurrent upload caps", async () => {
    const store = new AttachmentStore({
      baseTmpDir: tmpBase,
      maxFileBytes: 64,
      maxConcurrentUploads: 2,
      cleanupIntervalMs: 0,
    });

    try {
      // Invalid uploadId
      const badId = await store.uploadChunk({
        uploadId: "../bad",
        fileName: "a.png",
        mimeType: "image/png",
        totalSize: 12,
        offset: 0,
        chunk: PNG_HEADER,
        isFinal: true,
      });
      expect(badId.ok).toBe(false);
      expect(badId.error).toMatch(/invalid upload identifier/i);

      // Exceeds maxFileBytes
      const tooBig = await store.uploadChunk({
        uploadId: "too_big_upload1",
        fileName: "big.png",
        mimeType: "image/png",
        totalSize: 128,
        offset: 0,
        chunk: PNG_HEADER,
        isFinal: false,
      });
      expect(tooBig.ok).toBe(false);
      expect(tooBig.error).toMatch(/exceeds maximum/i);

      // Non-zero initial offset
      const badStart = await store.uploadChunk({
        uploadId: "nonzero_start_1",
        fileName: "a.png",
        mimeType: "image/png",
        totalSize: 20,
        offset: 4,
        chunk: PNG_HEADER,
        isFinal: false,
      });
      expect(badStart.ok).toBe(false);
      expect(badStart.error).toMatch(/start at offset 0/i);

      // Start valid partial upload -> out-of-order offset -> incomplete final chunk aborts cleanly
      const startOk = await store.uploadChunk({
        uploadId: "seq_check_0001",
        fileName: "seq.png",
        mimeType: "image/png",
        totalSize: 24,
        offset: 0,
        chunk: PNG_HEADER,
        isFinal: false,
      });
      expect(startOk.ok).toBe(true);

      const outOfOrder = await store.uploadChunk({
        uploadId: "seq_check_0001",
        fileName: "seq.png",
        mimeType: "image/png",
        totalSize: 24,
        offset: 16,
        chunk: new Uint8Array(4),
        isFinal: false,
      });
      expect(outOfOrder.ok).toBe(false);
      expect(outOfOrder.error).toMatch(/out-of-order/i);

      const incompleteFinal = await store.uploadChunk({
        uploadId: "seq_check_0001",
        fileName: "seq.png",
        mimeType: "image/png",
        totalSize: 24,
        offset: 12,
        chunk: new Uint8Array(4),
        isFinal: true,
      });
      expect(incompleteFinal.ok).toBe(false);
      expect(incompleteFinal.error).toMatch(/incomplete/i);
      expect(store.activeUploadCount).toBe(0);

      // R5-M5: totalSize mismatch across chunks rejects WITHOUT aborting the active upload;
      // explicit abortUpload cleans it up deterministically.
      await store.uploadChunk({
        uploadId: "size_mismatch_1",
        fileName: "a.png",
        mimeType: "image/png",
        totalSize: 24,
        offset: 0,
        chunk: PNG_HEADER,
        isFinal: false,
      });
      const mismatch = await store.uploadChunk({
        uploadId: "size_mismatch_1",
        fileName: "a.png",
        mimeType: "image/png",
        totalSize: 32,
        offset: 12,
        chunk: PNG_HEADER,
        isFinal: false,
      });
      expect(mismatch.ok).toBe(false);
      expect(mismatch.error).toMatch(/totalSize mismatch/i);
      expect(store.activeUploadCount).toBe(1);
      expect(await store.abortUpload("size_mismatch_1")).toBe(true);
      expect(store.activeUploadCount).toBe(0);

      // Reaching totalSize with isFinal=false rejects & aborts handle
      const missingFinalFlag = await store.uploadChunk({
        uploadId: "missing_final_1",
        fileName: "a.png",
        mimeType: "image/png",
        totalSize: PNG_HEADER.byteLength,
        offset: 0,
        chunk: PNG_HEADER,
        isFinal: false,
      });
      expect(missingFinalFlag.ok).toBe(false);
      expect(missingFinalFlag.error).toMatch(/isFinal=true/i);
      expect(store.activeUploadCount).toBe(0);

      // Concurrent upload cap (maxConcurrentUploads = 2)
      await store.uploadChunk({
        uploadId: "conc_upload_001",
        fileName: "1.png",
        mimeType: "image/png",
        totalSize: 24,
        offset: 0,
        chunk: PNG_HEADER,
        isFinal: false,
      });
      await store.uploadChunk({
        uploadId: "conc_upload_002",
        fileName: "2.png",
        mimeType: "image/png",
        totalSize: 24,
        offset: 0,
        chunk: PNG_HEADER,
        isFinal: false,
      });
      const concOverflow = await store.uploadChunk({
        uploadId: "conc_upload_003",
        fileName: "3.png",
        mimeType: "image/png",
        totalSize: 24,
        offset: 0,
        chunk: PNG_HEADER,
        isFinal: false,
      });
      expect(concOverflow.ok).toBe(false);
      expect(concOverflow.error).toMatch(/too many concurrent/i);
    } finally {
      await store.dispose();
    }
  });

  it("evicts oldest stored files on maxTotalBytes quota overflow and prunes expired stored + stale in-flight uploads", async () => {
    let fakeNow = 10_000;
    const store = new AttachmentStore({
      baseTmpDir: tmpBase,
      maxFileBytes: 64,
      maxTotalBytes: 100,
      ttlMs: 5_000,
      inFlightTtlMs: 2_000,
      recentProtectionMs: 50,
      cleanupIntervalMs: 0,
      now: () => fakeNow,
    });

    try {
      const makePayload = (size: number, fill: number): Uint8Array => {
        const out = new Uint8Array(size).fill(fill);
        out.set(PNG_HEADER, 0);
        return out;
      };

      const f1 = await store.uploadChunk({
        uploadId: "quota_file_0001",
        fileName: "first.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(60, 1),
        isFinal: true,
      });
      expect(f1.ok).toBe(true);

      fakeNow += 100;
      const f2 = await store.uploadChunk({
        uploadId: "quota_file_0002",
        fileName: "second.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(60, 2),
        isFinal: true,
      });
      expect(f2.ok).toBe(true);

      // Total 120 > 100 -> f1 must have been evicted, f2 preserved!
      expect(store.storedFileCount).toBe(1);
      expect(store.totalStoredBytes).toBe(60);
      await expect(fs.stat(f1.path!)).rejects.toThrow();
      await expect(fs.stat(f2.path!)).resolves.toBeDefined();

      // Start an abandoned in-flight upload that fits alongside f2 within maxTotalBytes (60 + 40 <= 100)
      const partial = await store.uploadChunk({
        uploadId: "abandoned_00001",
        fileName: "stale.png",
        mimeType: "image/png",
        totalSize: 40,
        offset: 0,
        chunk: PNG_HEADER,
        isFinal: false,
      });
      expect(partial.ok).toBe(true);
      expect(store.activeUploadCount).toBe(1);
      expect(store.totalReservedBytes).toBe(40);

      // Advance past inFlightTtlMs (2_000ms) -> abandoned upload aborted, f2 still alive
      fakeNow += 2_500;
      await store.pruneExpired();
      expect(store.activeUploadCount).toBe(0);
      expect(store.totalReservedBytes).toBe(0);
      expect(store.storedFileCount).toBe(1);

      // Advance past f2 ttlMs (5_000ms) -> f2 deleted
      fakeNow += 3_000;
      await store.pruneExpired();
      expect(store.storedFileCount).toBe(0);
      expect(store.totalStoredBytes).toBe(0);
      await expect(fs.stat(f2.path!)).rejects.toThrow();
    } finally {
      await store.dispose();
    }
  });

  it("verifies existing local files safely and rejects traversal, relative paths, control chars, directories, and size mismatches", async () => {
    const store = new AttachmentStore({ baseTmpDir: tmpBase, cleanupIntervalMs: 0 });
    try {
      const sampleFile = path.join(tmpBase, "photo with spaces.png");
      await fs.writeFile(sampleFile, PNG_HEADER);
      const canonicalSample = await fs.realpath(sampleFile);

      expect(await store.verifyLocalFile(sampleFile)).toEqual({
        exists: true,
        normalizedPath: canonicalSample,
      });
      expect(await store.verifyLocalFile(sampleFile, PNG_HEADER.byteLength)).toEqual({
        exists: true,
        normalizedPath: canonicalSample,
      });
      expect(await store.verifyLocalFile(sampleFile, PNG_HEADER.byteLength + 1)).toEqual({
        exists: false,
        normalizedPath: null,
      });

      // Directory, missing file, relative path, lexical `..`, NUL/newline control chars
      expect(await store.verifyLocalFile(tmpBase)).toEqual({
        exists: false,
        normalizedPath: null,
      });
      expect(await store.verifyLocalFile(path.join(tmpBase, "nope.png"))).toEqual({
        exists: false,
        normalizedPath: null,
      });
      expect(await store.verifyLocalFile("relative/path.png")).toEqual({
        exists: false,
        normalizedPath: null,
      });
      expect(
        await store.verifyLocalFile(
          `${tmpBase}${path.sep}sub${path.sep}..${path.sep}photo with spaces.png`,
        ),
      ).toEqual({
        exists: false,
        normalizedPath: null,
      });
      expect(await store.verifyLocalFile(`${sampleFile}\0`)).toEqual({
        exists: false,
        normalizedPath: null,
      });
      expect(await store.verifyLocalFile(`${sampleFile}\n`)).toEqual({
        exists: false,
        normalizedPath: null,
      });
    } finally {
      await store.dispose();
    }

    // Disposed store always returns exists: false
    expect(await store.verifyLocalFile(tmpBase)).toEqual({
      exists: false,
      normalizedPath: null,
    });
  });

  it("enforces atomic pre-await admission for parallel first chunks, duplicate uploadIds, and in-flight quota reservation (R4-H4)", async () => {
    const store = new AttachmentStore({
      baseTmpDir: tmpBase,
      maxFileBytes: 64,
      maxTotalBytes: 160,
      maxConcurrentUploads: 4,
      cleanupIntervalMs: 0,
    });

    try {
      // 1. Fire 12 parallel first chunks against maxConcurrentUploads = 4
      const burstResults = await Promise.all(
        Array.from({ length: 12 }, (_, idx) =>
          store.uploadChunk({
            uploadId: `burst_cap_${String(idx).padStart(4, "0")}`,
            fileName: `shot-${idx}.png`,
            mimeType: "image/png",
            totalSize: 24,
            offset: 0,
            chunk: PNG_HEADER,
            isFinal: false,
          }),
        ),
      );
      const accepted = burstResults.filter((r) => r.ok);
      const rejected = burstResults.filter((r) => !r.ok);
      expect(accepted).toHaveLength(4);
      expect(rejected).toHaveLength(8);
      expect(rejected.every((r) => /too many concurrent/i.test(r.error ?? ""))).toBe(true);
      expect(store.activeUploadCount).toBe(4);
      expect(store.totalReservedBytes).toBe(4 * 24);
    } finally {
      await store.dispose();
    }

    // 2. Parallel duplicate uploadId at offset 0 NEVER overwrites or aborts the active entry
    const dupStore = new AttachmentStore({
      baseTmpDir: tmpBase,
      maxFileBytes: 64,
      maxTotalBytes: 128,
      cleanupIntervalMs: 0,
    });
    try {
      const payloadA = new Uint8Array(24).fill(0xaa);
      payloadA.set(PNG_HEADER, 0);
      const payloadB = new Uint8Array(24).fill(0xbb);
      payloadB.set(PNG_HEADER, 0);

      const [rA, rB] = await Promise.all([
        dupStore.uploadChunk({
          uploadId: "dup_upload_race_1",
          fileName: "first.png",
          mimeType: "image/png",
          totalSize: 24,
          offset: 0,
          chunk: payloadA.slice(0, 12),
          isFinal: false,
        }),
        dupStore.uploadChunk({
          uploadId: "dup_upload_race_1",
          fileName: "second.png",
          mimeType: "image/png",
          totalSize: 24,
          offset: 0,
          chunk: payloadB.slice(0, 12),
          isFinal: false,
        }),
      ]);
      expect([rA.ok, rB.ok].filter(Boolean)).toHaveLength(1);
      const dupErr = (rA.ok ? rB.error : rA.error) ?? "";
      expect(dupErr).toMatch(/duplicate active uploadid/i);
      expect(dupStore.activeUploadCount).toBe(1);
      expect(dupStore.totalReservedBytes).toBe(24);

      // Sequential duplicate offset=0 with mismatched totalSize also rejects WITHOUT aborting active upload!
      const seqDup = await dupStore.uploadChunk({
        uploadId: "dup_upload_race_1",
        fileName: "evil.png",
        mimeType: "image/png",
        totalSize: 48,
        offset: 0,
        chunk: PNG_HEADER,
        isFinal: false,
      });
      expect(seqDup.ok).toBe(false);
      expect(seqDup.error).toMatch(/duplicate active uploadid/i);
      expect(dupStore.activeUploadCount).toBe(1);

      // Original upload completes intact
      const winnerPayload = rA.ok ? payloadA : payloadB;
      const winnerFileName = rA.ok ? "first.png" : "second.png";
      const done = await dupStore.uploadChunk({
        uploadId: "dup_upload_race_1",
        fileName: winnerFileName,
        mimeType: "image/png",
        totalSize: 24,
        offset: 12,
        chunk: winnerPayload.slice(12),
        isFinal: true,
      });
      expect(done.ok).toBe(true);
      expect(done.completed).toBe(true);
      expect(dupStore.totalReservedBytes).toBe(0);
      expect(dupStore.totalStoredBytes).toBe(24);
      const written = await fs.readFile(done.path!);
      expect(Array.from(written)).toEqual(Array.from(winnerPayload));
    } finally {
      await dupStore.dispose();
    }

    // 3. Parallel uploads reserve totalSize synchronously against maxTotalBytes
    const quotaStore = new AttachmentStore({
      baseTmpDir: tmpBase,
      maxFileBytes: 50,
      maxTotalBytes: 100,
      maxConcurrentUploads: 8,
      cleanupIntervalMs: 0,
    });
    try {
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          quotaStore.uploadChunk({
            uploadId: `quota_res_${String(idx).padStart(4, "0")}`,
            fileName: `q-${idx}.png`,
            mimeType: "image/png",
            totalSize: 40,
            offset: 0,
            chunk: PNG_HEADER,
            isFinal: false,
          }),
        ),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(2);
      expect(results.filter((r) => !r.ok)).toHaveLength(3);
      expect(quotaStore.totalReservedBytes).toBe(80);
      expect(quotaStore.totalReservedBytes + quotaStore.totalStoredBytes).toBeLessThanOrEqual(100);
    } finally {
      await quotaStore.dispose();
    }
  });

  it("protects recently completed batch siblings from eviction for 30s and releases reservations on error (R4-M6)", async () => {
    expect(DEFAULT_RECENT_PROTECTION_MS).toBe(30_000);
    let fakeNow = 100_000;
    const store = new AttachmentStore({
      baseTmpDir: tmpBase,
      maxFileBytes: 64,
      maxTotalBytes: 100,
      ttlMs: 120_000,
      cleanupIntervalMs: 0,
      now: () => fakeNow,
    });

    try {
      const makePayload = (size: number, fill: number): Uint8Array => {
        const buf = new Uint8Array(size).fill(fill);
        buf.set(PNG_HEADER, 0);
        return buf;
      };

      const first = await store.uploadChunk({
        uploadId: "batch_file_0001",
        fileName: "batch1.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(60, 0x11),
        isFinal: true,
      });
      expect(first.ok).toBe(true);
      expect(store.totalStoredBytes).toBe(60);
      expect(store.totalReservedBytes).toBe(0);

      // Within 30s protection window: sibling exceeding remaining quota MUST reject cleanly
      // instead of silently evicting the batch's first file!
      fakeNow += 10_000;
      const blockedSibling = await store.uploadChunk({
        uploadId: "batch_file_0002",
        fileName: "batch2.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(60, 0x22),
        isFinal: true,
      });
      expect(blockedSibling.ok).toBe(false);
      expect(blockedSibling.error).toMatch(/quota/i);
      expect(store.storedFileCount).toBe(1);
      expect(store.totalStoredBytes).toBe(60);
      expect(store.totalReservedBytes).toBe(0);
      await expect(fs.stat(first.path!)).resolves.toBeDefined();

      // Once 30s protection window elapses, eviction is permitted and new upload succeeds
      fakeNow += 20_001;
      const afterWindow = await store.uploadChunk({
        uploadId: "batch_file_0003",
        fileName: "batch3.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(60, 0x33),
        isFinal: true,
      });
      expect(afterWindow.ok).toBe(true);
      expect(store.storedFileCount).toBe(1);
      expect(store.totalStoredBytes).toBe(60);
      await expect(fs.stat(first.path!)).rejects.toThrow();
      await expect(fs.stat(afterWindow.path!)).resolves.toBeDefined();
    } finally {
      await store.dispose();
    }
  });

  it("preserves trailing spaces in verifyLocalFile, checks sampleSha256/sampleBytes, and rejects symlinks targeting control-char paths (R4-M4 & R4-M5)", async () => {
    const store = new AttachmentStore({ baseTmpDir: tmpBase, cleanupIntervalMs: 0 });
    try {
      const content = new Uint8Array(128);
      content.set(PNG_HEADER, 0);
      for (let i = PNG_HEADER.byteLength; i < content.byteLength; i++) {
        content[i] = (i * 7 + 3) & 0xff;
      }

      // R4-M5: Valid POSIX filename ending with trailing space MUST NOT be trimmed
      const trailingSpaceFile = path.join(tmpBase, "screenshot trailing space ");
      await fs.writeFile(trailingSpaceFile, content);
      const canonicalTrailing = await fs.realpath(trailingSpaceFile);

      expect(await store.verifyLocalFile(trailingSpaceFile, content.byteLength)).toEqual({
        exists: true,
        normalizedPath: canonicalTrailing,
      });

      // R4-M4: sampleSha256 + sampleBytes match vs mismatch
      const sampleLen = 32;
      const goodSampleSha = crypto
        .createHash("sha256")
        .update(content.subarray(0, sampleLen))
        .digest("hex");
      const wrongSampleSha = crypto
        .createHash("sha256")
        .update(new Uint8Array(sampleLen).fill(0xff))
        .digest("hex");

      expect(
        await store.verifyLocalFile(trailingSpaceFile, content.byteLength, {
          sampleSha256: goodSampleSha,
          sampleBytes: sampleLen,
        }),
      ).toEqual({
        exists: true,
        normalizedPath: canonicalTrailing,
      });

      // Same path & size but mismatched prefix hash -> MUST return exists: false!
      expect(
        await store.verifyLocalFile(trailingSpaceFile, content.byteLength, {
          sampleSha256: wrongSampleSha,
          sampleBytes: sampleLen,
        }),
      ).toEqual({
        exists: false,
        normalizedPath: null,
      });

      // sampleBytes larger than file size -> MUST return exists: false
      expect(
        await store.verifyLocalFile(trailingSpaceFile, content.byteLength, {
          sampleSha256: goodSampleSha,
          sampleBytes: content.byteLength + 1,
        }),
      ).toEqual({
        exists: false,
        normalizedPath: null,
      });

      // R4-M5: Symlink whose canonical realpath contains a newline control char MUST be rejected
      if (process.platform !== "win32") {
        const evilTarget = path.join(tmpBase, "evil\ninjected.png");
        await fs.writeFile(evilTarget, content);
        const benignLink = path.join(tmpBase, "innocent-link.png");
        await fs.symlink(evilTarget, benignLink);

        expect(await store.verifyLocalFile(benignLink, content.byteLength)).toEqual({
          exists: false,
          normalizedPath: null,
        });
      }
    } finally {
      await store.dispose();
    }
  });

  it("preserves active uploads on duplicate/mismatched frames and enforces ownerToken on abortUpload (R5-M5)", async () => {
    const store = new AttachmentStore({
      baseTmpDir: tmpBase,
      maxFileBytes: 128,
      maxTotalBytes: 256,
      cleanupIntervalMs: 0,
    });
    try {
      const fullPayload = new Uint8Array(24).fill(0x5a);
      fullPayload.set(PNG_HEADER, 0);

      const started = await store.uploadChunk({
        uploadId: "owner_upload_001",
        ownerToken: "owner-secret-A",
        fileName: "owned.png",
        mimeType: "image/png",
        totalSize: 24,
        offset: 0,
        chunk: fullPayload.slice(0, 12),
        isFinal: false,
      });
      expect(started.ok).toBe(true);
      expect(store.activeUploadCount).toBe(1);
      expect(store.totalReservedBytes).toBe(24);

      // Mismatched ownerToken, fileName, mimeType, totalSize, out-of-order offset, and duplicate offset=0
      // MUST ALL reject WITHOUT aborting or mutating the active upload!
      const badOwner = await store.uploadChunk({
        uploadId: "owner_upload_001",
        ownerToken: "owner-secret-B",
        fileName: "owned.png",
        mimeType: "image/png",
        totalSize: 24,
        offset: 12,
        chunk: fullPayload.slice(12),
        isFinal: true,
      });
      expect(badOwner.ok).toBe(false);
      expect(badOwner.error).toMatch(/ownertoken/i);

      const badName = await store.uploadChunk({
        uploadId: "owner_upload_001",
        ownerToken: "owner-secret-A",
        fileName: "spoofed.png",
        mimeType: "image/png",
        totalSize: 24,
        offset: 12,
        chunk: fullPayload.slice(12),
        isFinal: true,
      });
      expect(badName.ok).toBe(false);
      expect(badName.error).toMatch(/metadata mismatch/i);

      const badMime = await store.uploadChunk({
        uploadId: "owner_upload_001",
        ownerToken: "owner-secret-A",
        fileName: "owned.png",
        mimeType: "image/jpeg",
        totalSize: 24,
        offset: 12,
        chunk: fullPayload.slice(12),
        isFinal: true,
      });
      expect(badMime.ok).toBe(false);
      expect(badMime.error).toMatch(/metadata mismatch/i);

      const badOffset = await store.uploadChunk({
        uploadId: "owner_upload_001",
        ownerToken: "owner-secret-A",
        fileName: "owned.png",
        mimeType: "image/png",
        totalSize: 24,
        offset: 16,
        chunk: fullPayload.slice(16),
        isFinal: true,
      });
      expect(badOffset.ok).toBe(false);
      expect(badOffset.error).toMatch(/out-of-order/i);

      // Wrong ownerToken on abortUpload MUST fail and preserve the upload
      expect(await store.abortUpload("owner_upload_001", "owner-secret-B")).toBe(false);
      expect(store.activeUploadCount).toBe(1);
      expect(store.totalReservedBytes).toBe(24);

      // Legitimate owner finishes cleanly
      const finished = await store.uploadChunk({
        uploadId: "owner_upload_001",
        ownerToken: "owner-secret-A",
        fileName: "owned.png",
        mimeType: "image/png",
        totalSize: 24,
        offset: 12,
        chunk: fullPayload.slice(12),
        isFinal: true,
      });
      expect(finished.ok).toBe(true);
      expect(finished.completed).toBe(true);
      expect(Array.from(await fs.readFile(finished.path!))).toEqual(Array.from(fullPayload));

      // Explicit abort with matching ownerToken removes staging .part and releases reservation
      await store.uploadChunk({
        uploadId: "owner_upload_002",
        ownerToken: "owner-secret-C",
        fileName: "cancelme.png",
        mimeType: "image/png",
        totalSize: 24,
        offset: 0,
        chunk: fullPayload.slice(0, 12),
        isFinal: false,
      });
      expect(store.activeUploadCount).toBe(1);
      expect(store.totalReservedBytes).toBe(24);
      expect(await store.abortUpload("owner_upload_002", "owner-secret-C")).toBe(true);
      expect(store.activeUploadCount).toBe(0);
      expect(store.totalReservedBytes).toBe(0);
      expect(await store.abortUpload("owner_upload_002", "owner-secret-C")).toBe(false);
      const entries = await fs.readdir(store.tempDir!);
      expect(entries.some((e) => e.endsWith(".part"))).toBe(false);
    } finally {
      await store.dispose();
    }
  });

  it("keeps quota charged on failed unlink, releases on ENOENT, and protects batch siblings for 120s until released (R5-M6)", async () => {
    expect(DEFAULT_BATCH_PIN_TTL_MS).toBe(120_000);
    let fakeNow = 50_000;
    let unlinkMode: "real" | "eacces" | "enoent" = "real";
    const store = new AttachmentStore({
      baseTmpDir: tmpBase,
      maxFileBytes: 64,
      maxTotalBytes: 100,
      ttlMs: 10_000,
      recentProtectionMs: 50,
      cleanupIntervalMs: 0,
      now: () => fakeNow,
      unlinkFile: async (filePath) => {
        if (unlinkMode === "eacces") {
          const err = Object.assign(new Error("permission denied"), { code: "EACCES" });
          throw err;
        }
        if (unlinkMode === "enoent") {
          await fs.unlink(filePath).catch(() => {});
          const err = Object.assign(new Error("no such file"), { code: "ENOENT" });
          throw err;
        }
        await fs.unlink(filePath);
      },
    });

    try {
      const makePayload = (size: number, fill: number): Uint8Array => {
        const buf = new Uint8Array(size).fill(fill);
        buf.set(PNG_HEADER, 0);
        return buf;
      };

      // 1. Failed unlink (EACCES) during eviction keeps old file & bytes charged and rejects new upload!
      const f1 = await store.uploadChunk({
        uploadId: "unlink_fail_0001",
        fileName: "locked.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(60, 0x10),
        isFinal: true,
      });
      expect(f1.ok).toBe(true);
      expect(store.totalStoredBytes).toBe(60);

      fakeNow += 1_000; // past 50ms recentProtectionMs
      unlinkMode = "eacces";
      const blockedByUnlinkFailure = await store.uploadChunk({
        uploadId: "unlink_fail_0002",
        fileName: "blocked.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(60, 0x20),
        isFinal: true,
      });
      expect(blockedByUnlinkFailure.ok).toBe(false);
      expect(blockedByUnlinkFailure.error).toMatch(/quota|eviction/i);
      expect(store.storedFileCount).toBe(1);
      expect(store.totalStoredBytes).toBe(60);
      expect(store.totalReservedBytes).toBe(0);

      // Expired prune with EACCES ALSO keeps bytes charged until unlink succeeds or ENOENT!
      fakeNow += 20_000;
      await store.pruneExpired();
      expect(store.storedFileCount).toBe(1);
      expect(store.totalStoredBytes).toBe(60);

      // ENOENT confirms file is already gone -> releases quota cleanly
      unlinkMode = "enoent";
      await store.pruneExpired();
      expect(store.storedFileCount).toBe(0);
      expect(store.totalStoredBytes).toBe(0);

      // 2. 120s batch pinning via batchId protects completed sibling past 30s recentProtectionMs
      unlinkMode = "real";
      const batch1 = await store.uploadChunk({
        uploadId: "batch_pin_00001",
        batchId: "drop-batch-42",
        fileName: "first-in-batch.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(60, 0x30),
        isFinal: true,
      });
      expect(batch1.ok).toBe(true);

      // Advance 60s (past 30s recentProtectionMs & 10s ttlMs, but inside 120s batch pin!)
      fakeNow += 60_000;
      const blockedWhilePinned = await store.uploadChunk({
        uploadId: "other_upload_01",
        fileName: "evictor.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(60, 0x40),
        isFinal: true,
      });
      expect(blockedWhilePinned.ok).toBe(false);
      expect(blockedWhilePinned.error).toMatch(/quota/i);
      expect(store.storedFileCount).toBe(1);
      await expect(fs.stat(batch1.path!)).resolves.toBeDefined();

      // Releasing pin allows immediate eviction
      store.releaseStoredAttachments([batch1.path!]);
      const afterRelease = await store.uploadChunk({
        uploadId: "other_upload_02",
        fileName: "after-release.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(60, 0x50),
        isFinal: true,
      });
      expect(afterRelease.ok).toBe(true);
      expect(store.storedFileCount).toBe(1);
      await expect(fs.stat(batch1.path!)).rejects.toThrow();

      // Explicit pinStoredAttachment protects until TTL expires
      store.pinStoredAttachment(afterRelease.path!, 120_000);
      fakeNow += 120_001;
      const afterPinExpiry = await store.uploadChunk({
        uploadId: "other_upload_03",
        fileName: "after-expiry.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(60, 0x60),
        isFinal: true,
      });
      expect(afterPinExpiry.ok).toBe(true);
      await expect(fs.stat(afterRelease.path!)).rejects.toThrow();
    } finally {
      await store.dispose();
    }
  });

  it("verifies fullSha256 past the 64 KiB sample prefix and permits literal backslashes on POSIX (R5-M7)", async () => {
    const store = new AttachmentStore({ baseTmpDir: tmpBase, cleanupIntervalMs: 0 });
    try {
      const largeBuf = new Uint8Array(80 * 1024);
      largeBuf.set(PNG_HEADER, 0);
      for (let i = PNG_HEADER.byteLength; i < largeBuf.byteLength; i++) {
        largeBuf[i] = (i * 17 + 5) & 0xff;
      }
      const largeFile = path.join(tmpBase, "large-check.png");
      await fs.writeFile(largeFile, largeBuf);
      const canonicalLarge = await fs.realpath(largeFile);

      const sampleSha = crypto
        .createHash("sha256")
        .update(largeBuf.subarray(0, 65_536))
        .digest("hex");
      const exactFullSha = crypto.createHash("sha256").update(largeBuf).digest("hex");

      // Mutate a byte PAST 64 KiB -> sampleSha256 still matches, fullSha256 catches the mismatch!
      const alteredBuf = largeBuf.slice();
      alteredBuf[70_000] ^= 0xff;
      const wrongFullSha = crypto.createHash("sha256").update(alteredBuf).digest("hex");
      expect(wrongFullSha).not.toBe(exactFullSha);

      expect(
        await store.verifyLocalFile(largeFile, largeBuf.byteLength, {
          sampleSha256: sampleSha,
          sampleBytes: 65_536,
          fullSha256: exactFullSha.toUpperCase(),
        }),
      ).toEqual({
        exists: true,
        normalizedPath: canonicalLarge,
      });

      expect(
        await store.verifyLocalFile(largeFile, largeBuf.byteLength, {
          sampleSha256: sampleSha,
          sampleBytes: 65_536,
          fullSha256: wrongFullSha,
        }),
      ).toEqual({
        exists: false,
        normalizedPath: null,
      });

      // On POSIX, a filename containing a literal `\` is NOT a path separator
      if (process.platform !== "win32") {
        const backslashFile = path.join(tmpBase, "photo\\with\\backslash.png");
        await fs.writeFile(backslashFile, PNG_HEADER);
        const canonicalBackslash = await fs.realpath(backslashFile);
        expect(await store.verifyLocalFile(backslashFile, PNG_HEADER.byteLength)).toEqual({
          exists: true,
          normalizedPath: canonicalBackslash,
        });
      }
    } finally {
      await store.dispose();
    }
  });

  it("never subtracts pending eviction unlinks before unlink completes and retains failed .part unlink charges until cleaned (R6-M6)", async () => {
    let fakeNow = 200_000;
    let releaseEvictUnlink!: () => void;
    const evictUnlinkGate = new Promise<void>((resolve) => {
      releaseEvictUnlink = resolve;
    });
    let signalEvictUnlinkEntered!: () => void;
    const evictUnlinkEntered = new Promise<void>((resolve) => {
      signalEvictUnlinkEntered = resolve;
    });
    let pauseFirstUnlink = false;
    let failPartUnlinkMode: "real" | "eacces" | "enoent" = "real";

    const store = new AttachmentStore({
      baseTmpDir: tmpBase,
      maxFileBytes: 64,
      maxTotalBytes: 100,
      ttlMs: 10_000,
      recentProtectionMs: 50,
      cleanupIntervalMs: 0,
      now: () => fakeNow,
      unlinkFile: async (filePath) => {
        if (path.basename(filePath).startsWith(".part-")) {
          if (failPartUnlinkMode === "eacces") {
            throw Object.assign(new Error("permission denied on part"), { code: "EACCES" });
          }
          if (failPartUnlinkMode === "enoent") {
            await fs.unlink(filePath).catch(() => {});
            throw Object.assign(new Error("part gone"), { code: "ENOENT" });
          }
          await fs.unlink(filePath);
          return;
        }
        if (pauseFirstUnlink) {
          pauseFirstUnlink = false;
          signalEvictUnlinkEntered();
          await evictUnlinkGate;
        }
        await fs.unlink(filePath);
      },
    });

    try {
      const makePayload = (size: number, fill: number): Uint8Array => {
        const buf = new Uint8Array(size).fill(fill);
        buf.set(PNG_HEADER, 0);
        return buf;
      };

      // 1. Seed 1 completed file of 60 bytes (quota = 100 bytes)
      const seed = await store.uploadChunk({
        uploadId: "r6m6_seed_00001",
        fileName: "seed.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(60, 0x11),
        isFinal: true,
      });
      expect(seed.ok).toBe(true);
      expect(store.totalStoredBytes).toBe(60);

      // Advance past recentProtectionMs so seed is eligible for eviction, and pause inside unlink
      fakeNow += 1_000;
      pauseFirstUnlink = true;

      const uploadAPromise = store.uploadChunk({
        uploadId: "r6m6_upload_001",
        fileName: "a.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(60, 0x22),
        isFinal: true,
      });
      await evictUnlinkEntered;

      // While upload A is mid-unlink of seed: seed's 60 physical bytes MUST STILL be charged
      // in totalStoredBytes, AND upload A holds 60 reserved bytes. Even a 40-byte upload B
      // (which would fit once seed is gone: 60+40=100) MUST NOT see fake freed space before
      // unlink finishes!
      expect(store.totalStoredBytes).toBe(60);
      expect(store.totalReservedBytes).toBe(60);

      const uploadB = await store.uploadChunk({
        uploadId: "r6m6_upload_002",
        fileName: "b.png",
        mimeType: "image/png",
        totalSize: 40,
        offset: 0,
        chunk: makePayload(40, 0x33),
        isFinal: true,
      });
      expect(uploadB.ok).toBe(false);
      expect(uploadB.error).toMatch(/quota/i);

      releaseEvictUnlink();
      const uploadA = await uploadAPromise;
      expect(uploadA.ok).toBe(true);
      expect(store.totalStoredBytes).toBe(60);
      expect(store.totalReservedBytes).toBe(0);

      // Now that seed's unlink confirmed, the 40-byte upload fits strictly within 100-byte quota!
      const uploadBAfter = await store.uploadChunk({
        uploadId: "r6m6_upload_003",
        fileName: "b-after.png",
        mimeType: "image/png",
        totalSize: 40,
        offset: 0,
        chunk: makePayload(40, 0x34),
        isFinal: true,
      });
      expect(uploadBAfter.ok).toBe(true);
      expect(store.totalStoredBytes).toBe(100);

      // Clean out stored files so quota is 0/100 for Part 2
      fakeNow += 20_000;
      await store.pruneExpired();
      expect(store.totalStoredBytes).toBe(0);

      // 2. Failed .part unlink (EACCES) during abortUpload MUST keep bytes charged in
      //    totalReservedBytes + orphanedPartCount until retry succeeds or sees ENOENT!
      const partial = await store.uploadChunk({
        uploadId: "r6m6_part_00001",
        ownerToken: "tok-1",
        fileName: "partial.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(20, 0x44),
        isFinal: false,
      });
      expect(partial.ok).toBe(true);
      expect(store.totalReservedBytes).toBe(60);

      failPartUnlinkMode = "eacces";
      expect(await store.abortUpload("r6m6_part_00001", "tok-1")).toBe(true);
      expect(store.activeUploadCount).toBe(0);
      expect(store.orphanedPartCount).toBe(1);
      expect(store.totalReservedBytes).toBe(60);

      // New 60-byte upload MUST be rejected while orphaned 60-byte .part still occupies quota!
      const blockedByOrphan = await store.uploadChunk({
        uploadId: "r6m6_after_0001",
        fileName: "after.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(60, 0x55),
        isFinal: true,
      });
      expect(blockedByOrphan.ok).toBe(false);
      expect(blockedByOrphan.error).toMatch(/quota/i);
      expect(store.orphanedPartCount).toBe(1);
      expect(store.totalReservedBytes).toBe(60);

      // Once retry unlink sees ENOENT (or succeeds), orphan charge is released and upload succeeds!
      failPartUnlinkMode = "enoent";
      await store.pruneExpired();
      expect(store.orphanedPartCount).toBe(0);
      expect(store.totalReservedBytes).toBe(0);

      failPartUnlinkMode = "real";
      const admitted = await store.uploadChunk({
        uploadId: "r6m6_after_0002",
        fileName: "admitted.png",
        mimeType: "image/png",
        totalSize: 60,
        offset: 0,
        chunk: makePayload(60, 0x66),
        isFinal: true,
      });
      expect(admitted.ok).toBe(true);
      expect(store.totalStoredBytes).toBe(60);
    } finally {
      failPartUnlinkMode = "real";
      await store.dispose();
    }
  });

  it("enforces maxFileBytes before fullSha256 without expectedSize, caps concurrent full hashes, and catches mid-hash file renames (R6-M7)", async () => {
    expect(MAX_CONCURRENT_VERIFY_HASHES).toBe(4);

    // 1. File exceeding maxFileBytes with fullSha256 and NO expectedSize rejects BEFORE hashing
    let oversizedHashHookCalled = false;
    const boundedStore = new AttachmentStore({
      baseTmpDir: tmpBase,
      maxFileBytes: 128,
      maxTotalBytes: 1024,
      maxConcurrentVerifyHashes: 2,
      cleanupIntervalMs: 0,
      onBeforeFullVerifyHash: () => {
        oversizedHashHookCalled = true;
      },
    });
    try {
      const tooBigBuf = new Uint8Array(256).fill(0xab);
      tooBigBuf.set(PNG_HEADER, 0);
      const tooBigPath = path.join(tmpBase, "too-big-verify.png");
      await fs.writeFile(tooBigPath, tooBigBuf);
      const tooBigSha = crypto.createHash("sha256").update(tooBigBuf).digest("hex");

      expect(
        await boundedStore.verifyLocalFile(tooBigPath, undefined, {
          fullSha256: tooBigSha,
        }),
      ).toEqual({
        exists: false,
        normalizedPath: null,
      });
      expect(oversizedHashHookCalled).toBe(false);
    } finally {
      await boundedStore.dispose();
    }

    // 2. Bounded concurrency cap (maxConcurrentVerifyHashes: 2) rejects 3rd concurrent full hash
    const validBuf = new Uint8Array(96).fill(0x55);
    validBuf.set(PNG_HEADER, 0);
    const validPath = path.join(tmpBase, "concurrent-hash.png");
    await fs.writeFile(validPath, validBuf);
    const validCanonical = await fs.realpath(validPath);
    const validSha = crypto.createHash("sha256").update(validBuf).digest("hex");

    const hashReleases: Array<() => void> = [];
    const capStore = new AttachmentStore({
      baseTmpDir: tmpBase,
      maxFileBytes: 256,
      maxConcurrentVerifyHashes: 2,
      cleanupIntervalMs: 0,
      onBeforeFullVerifyHash: async () => {
        await new Promise<void>((resolve) => {
          hashReleases.push(resolve);
        });
      },
    });
    try {
      const h1 = capStore.verifyLocalFile(validPath, validBuf.byteLength, { fullSha256: validSha });
      const h2 = capStore.verifyLocalFile(validPath, validBuf.byteLength, { fullSha256: validSha });
      const deadline = Date.now() + 2000;
      while (hashReleases.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(hashReleases).toHaveLength(2);
      expect(capStore.activeVerifyHashCount).toBe(2);

      // 3rd concurrent full-file hash fails fast cleanly without exceeding cap
      const h3 = await capStore.verifyLocalFile(validPath, validBuf.byteLength, {
        fullSha256: validSha,
      });
      expect(h3).toEqual({ exists: false, normalizedPath: null });
      expect(capStore.activeVerifyHashCount).toBe(2);

      hashReleases[0]!();
      hashReleases[1]!();
      expect(await h1).toEqual({ exists: true, normalizedPath: validCanonical });
      expect(await h2).toEqual({ exists: true, normalizedPath: validCanonical });
      expect(capStore.activeVerifyHashCount).toBe(0);
    } finally {
      for (const rel of hashReleases) rel();
      await capStore.dispose();
    }

    // 3. Mid-hash atomic rename (swapping filePath to a different inode while hashing fd)
    //    MUST be caught by post-hash realpath + stat (dev, ino) verification!
    const swapTargetPath = path.join(tmpBase, "swap-target.png");
    const swapReplacementPath = path.join(tmpBase, "swap-replacement.png");
    const replacementBuf = new Uint8Array(96).fill(0x99);
    replacementBuf.set(PNG_HEADER, 0);
    await fs.writeFile(swapTargetPath, validBuf);
    await fs.writeFile(swapReplacementPath, replacementBuf);

    let performedSwap = false;
    const swapStore = new AttachmentStore({
      baseTmpDir: tmpBase,
      maxFileBytes: 256,
      cleanupIntervalMs: 0,
      onBeforeFullVerifyHash: async () => {
        if (!performedSwap) {
          performedSwap = true;
          await fs.rename(swapReplacementPath, swapTargetPath);
        }
      },
    });
    try {
      expect(
        await swapStore.verifyLocalFile(swapTargetPath, validBuf.byteLength, {
          fullSha256: validSha,
        }),
      ).toEqual({
        exists: false,
        normalizedPath: null,
      });
      expect(performedSwap).toBe(true);
      expect(swapStore.activeVerifyHashCount).toBe(0);
    } finally {
      await swapStore.dispose();
    }
  });

  it("closes late-opened FD and confirm-unlinks .part on abortUpload during pending fsp.open (R7-M3)", async () => {
    const makePayload = (size: number, fill: number): Uint8Array => {
      const buf = new Uint8Array(size).fill(fill);
      buf.set(PNG_HEADER, 0);
      return buf;
    };

    let releaseOpen!: () => void;
    let openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    let signalOpenEntered!: () => void;
    let openEntered = new Promise<void>((resolve) => {
      signalOpenEntered = resolve;
    });
    let failPartUnlink: "real" | "eacces" | "enoent" = "real";
    const closedPaths: string[] = [];
    const openedPartPaths: string[] = [];

    const store = new AttachmentStore({
      baseTmpDir: tmpBase,
      maxFileBytes: 128,
      maxTotalBytes: 128,
      cleanupIntervalMs: 0,
      openStagingFile: async (filePath, flags, mode) => {
        openedPartPaths.push(filePath);
        signalOpenEntered();
        await openGate;
        const realHandle = await fs.open(filePath, flags, mode);
        const origClose = realHandle.close.bind(realHandle);
        realHandle.close = async () => {
          closedPaths.push(filePath);
          return origClose();
        };
        return realHandle;
      },
      unlinkFile: async (filePath) => {
        if (path.basename(filePath).startsWith(".part-")) {
          if (failPartUnlink === "eacces") {
            throw Object.assign(new Error("permission denied"), { code: "EACCES" });
          }
          if (failPartUnlink === "enoent") {
            await fs.unlink(filePath).catch(() => {});
            throw Object.assign(new Error("missing"), { code: "ENOENT" });
          }
        }
        await fs.unlink(filePath);
      },
    });

    try {
      // 1. Abort while openStagingFile is pending (real unlink succeeds)
      const up1 = store.uploadChunk({
        uploadId: "r7m3_open_abort_1",
        ownerToken: "tok-r7m3-1",
        fileName: "late-open-1.png",
        mimeType: "image/png",
        totalSize: 64,
        offset: 0,
        chunk: makePayload(32, 0x11),
        isFinal: false,
      });
      await openEntered;
      expect(store.totalReservedBytes).toBe(64);

      const abort1 = store.abortUpload("r7m3_open_abort_1", "tok-r7m3-1");
      await new Promise((r) => setTimeout(r, 20));
      // Cleanup MUST NOT have released reservedBytes before pending open resolves!
      expect(store.totalReservedBytes).toBe(64);

      releaseOpen();
      const [aborted1, res1] = await Promise.all([abort1, up1]);
      expect(aborted1).toBe(true);
      expect(res1.ok).toBe(false);
      expect(closedPaths).toEqual([openedPartPaths[0]]);
      await expect(fs.stat(openedPartPaths[0]!)).rejects.toThrow();
      expect(store.totalReservedBytes).toBe(0);
      expect(store.orphanedPartCount).toBe(0);

      // 2. Abort while openStagingFile is pending AND unlink fails with EACCES ->
      //    late-opened FD is STILL explicitly closed AND bytes stay charged in orphanedParts!
      openGate = new Promise<void>((resolve) => {
        releaseOpen = resolve;
      });
      openEntered = new Promise<void>((resolve) => {
        signalOpenEntered = resolve;
      });
      failPartUnlink = "eacces";

      const up2 = store.uploadChunk({
        uploadId: "r7m3_open_abort_2",
        ownerToken: "tok-r7m3-2",
        fileName: "late-open-2.png",
        mimeType: "image/png",
        totalSize: 64,
        offset: 0,
        chunk: makePayload(32, 0x22),
        isFinal: false,
      });
      await openEntered;
      const abort2 = store.abortUpload("r7m3_open_abort_2", "tok-r7m3-2");
      await new Promise((r) => setTimeout(r, 20));
      expect(store.totalReservedBytes).toBe(64);

      releaseOpen();
      const [aborted2, res2] = await Promise.all([abort2, up2]);
      expect(aborted2).toBe(true);
      expect(res2.ok).toBe(false);
      expect(closedPaths).toHaveLength(2);
      expect(closedPaths[1]).toBe(openedPartPaths[1]);
      expect(store.orphanedPartCount).toBe(1);
      expect(store.totalReservedBytes).toBe(64);

      // Retrying prune with ENOENT releases the orphaned charge cleanly
      failPartUnlink = "enoent";
      await store.pruneExpired();
      expect(store.orphanedPartCount).toBe(0);
      expect(store.totalReservedBytes).toBe(0);
    } finally {
      failPartUnlink = "real";
      await store.dispose();
    }
  });

  it("rejects same-length in-place overwrites during verifyLocalFile via bigint mtimeNs/ctimeNs checks (R7-M4)", async () => {
    const filePath = path.join(tmpBase, "r7m4-inplace-overwrite.png");
    const buf = new Uint8Array(96).fill(0x42);
    buf.set(PNG_HEADER, 0);
    await fs.writeFile(filePath, buf);
    const exactSha = crypto.createHash("sha256").update(buf).digest("hex");

    let overwroteInPlace = false;
    const store = new AttachmentStore({
      baseTmpDir: tmpBase,
      maxFileBytes: 256,
      cleanupIntervalMs: 0,
      onBeforeFullVerifyHash: async () => {
        if (!overwroteInPlace) {
          overwroteInPlace = true;
          // Overwrite the EXACT SAME inode with identical length & bytes + bumped mtime
          // so (dev, ino, size, fullSha256) all still match while mtimeNs/ctimeNs changed!
          const w = await fs.open(filePath, "r+");
          try {
            await w.write(buf, 0, buf.byteLength, 0);
          } finally {
            await w.close();
          }
          const bumped = new Date(Date.now() + 5_000);
          await fs.utimes(filePath, bumped, bumped);
        }
      },
    });
    try {
      expect(
        await store.verifyLocalFile(filePath, buf.byteLength, {
          fullSha256: exactSha,
        }),
      ).toEqual({
        exists: false,
        normalizedPath: null,
      });
      expect(overwroteInPlace).toBe(true);
      expect(store.activeVerifyHashCount).toBe(0);

      // Without concurrent modification, the exact same file now verifies cleanly
      const canonical = await fs.realpath(filePath);
      expect(
        await store.verifyLocalFile(filePath, buf.byteLength, {
          fullSha256: exactSha,
        }),
      ).toEqual({
        exists: true,
        normalizedPath: canonical,
      });
    } finally {
      await store.dispose();
    }
  });
});
