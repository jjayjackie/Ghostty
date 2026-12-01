import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AttachmentStore,
  DEFAULT_ATTACHMENT_TTL_MS,
  DEFAULT_RECENT_PROTECTION_MS,
  MAX_ATTACHMENT_FILE_BYTES,
  MAX_ATTACHMENT_TOTAL_BYTES,
  MAX_CONCURRENT_ATTACHMENT_UPLOADS,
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

      // totalSize mismatch across chunks aborts cleanly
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
      const done = await dupStore.uploadChunk({
        uploadId: "dup_upload_race_1",
        fileName: "first.png",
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
});
