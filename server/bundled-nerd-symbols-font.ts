import crypto from "node:crypto";
import zlib from "node:zlib";

export const BUNDLED_NERD_SYMBOLS_FONT_ID = "000000000000000000000001";
export const BUNDLED_NERD_SYMBOLS_FONT_NAME = "Symbols Nerd Font";
export const BUNDLED_NERD_SYMBOLS_FONT_VERSION = "v3.4.0";
export const BUNDLED_NERD_SYMBOLS_FONT_LICENSE = "MIT";
export const BUNDLED_NERD_SYMBOLS_FONT_RAW_BYTES = 0;
export const BUNDLED_NERD_SYMBOLS_FONT_SHA256 = "";
export const BUNDLED_NERD_SYMBOLS_FONT_REVISION = "0000000000000000";
export const BUNDLED_NERD_SYMBOLS_FONT_GIT_BLOB_SHA1 =
  "38c24fbbac296e834655a2888017d027684ff6d8";
export const BUNDLED_NERD_SYMBOLS_FONT_AVAILABLE = false;

// Populated strictly by `.github/workflows/sync-nerd-symbols-font.yml` with the
// Brotli-compressed MIT-licensed `SymbolsNerdFont-Regular.ttf` from
// `ryanoasis/nerd-fonts@v3.4.0` (verified byte length, git blob SHA-1, SFNT magic).
const BUNDLED_NERD_SYMBOLS_FONT_BROTLI_BASE64 = "";

const MIN_SFNT_BYTES = 12;

function hasValidSfntMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < MIN_SFNT_BYTES) {
    return false;
  }
  const b0 = bytes[0];
  const b1 = bytes[1];
  const b2 = bytes[2];
  const b3 = bytes[3];
  if (b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) return true; // TrueType
  if (b0 === 0x4f && b1 === 0x54 && b2 === 0x54 && b3 === 0x4f) return true; // OTTO
  if (b0 === 0x74 && b1 === 0x74 && b2 === 0x63 && b3 === 0x66) return true; // ttcf
  if (b0 === 0x74 && b1 === 0x72 && b2 === 0x75 && b3 === 0x65) return true; // true
  if (b0 === 0x74 && b1 === 0x79 && b2 === 0x70 && b3 === 0x31) return true; // typ1
  return false;
}

export interface BundledFontPayloadSpec {
  readonly brotliBase64: string;
  readonly expectedBytes: number;
  readonly expectedSha256: string;
}

/**
 * Decompresses and strictly verifies a Brotli-encoded SFNT font payload against
 * its expected byte length, SHA-256 digest, and SFNT magic header.
 */
export function decodeVerifiedBundledFontPayload(
  spec: BundledFontPayloadSpec,
): Uint8Array | null {
  if (
    !spec.brotliBase64 ||
    !Number.isInteger(spec.expectedBytes) ||
    spec.expectedBytes < MIN_SFNT_BYTES ||
    !/^[a-f0-9]{64}$/i.test(spec.expectedSha256)
  ) {
    return null;
  }
  try {
    const compressed = Buffer.from(spec.brotliBase64, "base64");
    const raw = zlib.brotliDecompressSync(compressed, {
      maxOutputLength: spec.expectedBytes + 1,
    });
    if (raw.byteLength !== spec.expectedBytes) {
      return null;
    }
    const bytes = new Uint8Array(raw.byteLength);
    bytes.set(raw);
    if (!hasValidSfntMagic(bytes)) {
      return null;
    }
    const digest = crypto.createHash("sha256").update(bytes).digest("hex");
    if (digest !== spec.expectedSha256.toLowerCase()) {
      return null;
    }
    return bytes;
  } catch {
    return null;
  }
}

let cachedFontBytes: Uint8Array | null | undefined;

export function loadBundledNerdSymbolsFont(): Uint8Array | null {
  if (cachedFontBytes !== undefined) {
    return cachedFontBytes ? cachedFontBytes.slice() : null;
  }
  if (!BUNDLED_NERD_SYMBOLS_FONT_AVAILABLE || !BUNDLED_NERD_SYMBOLS_FONT_BROTLI_BASE64) {
    cachedFontBytes = null;
    return null;
  }
  const decoded = decodeVerifiedBundledFontPayload({
    brotliBase64: BUNDLED_NERD_SYMBOLS_FONT_BROTLI_BASE64,
    expectedBytes: BUNDLED_NERD_SYMBOLS_FONT_RAW_BYTES,
    expectedSha256: BUNDLED_NERD_SYMBOLS_FONT_SHA256,
  });
  cachedFontBytes = decoded;
  return decoded ? decoded.slice() : null;
}
