import { decodeVerifiedBundledFontPayload } from "./bundled-nerd-symbols-font";

export const BUNDLED_EMOJI_FONT_ID = "000000000000000000000002";
export const BUNDLED_EMOJI_FONT_NAME = "Noto Color Emoji";
export const BUNDLED_EMOJI_FONT_VERSION = "v3.002";
export const BUNDLED_EMOJI_FONT_LICENSE = "OFL-1.1";
export const BUNDLED_EMOJI_FONT_RAW_BYTES = 0;
export const BUNDLED_EMOJI_FONT_SHA256 = "";
export const BUNDLED_EMOJI_FONT_REVISION = "0000000000000000";
export const BUNDLED_EMOJI_FONT_GIT_BLOB_SHA1 =
  "c2c26ab612a88a8610ff9cfbb89299bf2aea6c7a";
export const BUNDLED_EMOJI_FONT_AVAILABLE = false;

// Populated strictly by `.github/workflows/sync-nerd-symbols-font.yml` with the
// Brotli-compressed SIL OFL 1.1 `NotoEmoji[wght].ttf` from
// `google/fonts@b979dba422e445492b0eb9951ac52ee0b4d648c3`
// (verified byte length, git blob SHA-1, SHA-256, and SFNT magic).
const BUNDLED_EMOJI_FONT_BROTLI_BASE64 = "";

export const BUNDLED_SYMBOLS2_FONT_ID = "000000000000000000000003";
export const BUNDLED_SYMBOLS2_FONT_NAME = "Noto Sans Symbols 2";
export const BUNDLED_SYMBOLS2_FONT_VERSION = "2021-11-02";
export const BUNDLED_SYMBOLS2_FONT_LICENSE = "OFL-1.1";
export const BUNDLED_SYMBOLS2_FONT_RAW_BYTES = 0;
export const BUNDLED_SYMBOLS2_FONT_SHA256 = "";
export const BUNDLED_SYMBOLS2_FONT_REVISION = "0000000000000000";
export const BUNDLED_SYMBOLS2_FONT_GIT_BLOB_SHA1 =
  "429a51d56ea70601c183464fd948307a8e5fdfff";
export const BUNDLED_SYMBOLS2_FONT_AVAILABLE = false;

// Populated strictly by `.github/workflows/sync-nerd-symbols-font.yml` with the
// Brotli-compressed SIL OFL 1.1 `NotoSansSymbols2-Regular.ttf` from
// `notofonts/noto-fonts@be555adc61c20b2240bce79203b1ab1459765171`
// (verified byte length, git blob SHA-1, SHA-256, and SFNT magic).
const BUNDLED_SYMBOLS2_FONT_BROTLI_BASE64 = "";

let cachedEmojiFontBytes: Uint8Array | null | undefined;
let cachedSymbols2FontBytes: Uint8Array | null | undefined;

export function loadBundledEmojiFont(): Uint8Array | null {
  if (cachedEmojiFontBytes !== undefined) {
    return cachedEmojiFontBytes ? cachedEmojiFontBytes.slice() : null;
  }
  if (!BUNDLED_EMOJI_FONT_AVAILABLE || !BUNDLED_EMOJI_FONT_BROTLI_BASE64) {
    cachedEmojiFontBytes = null;
    return null;
  }
  const decoded = decodeVerifiedBundledFontPayload({
    brotliBase64: BUNDLED_EMOJI_FONT_BROTLI_BASE64,
    expectedBytes: BUNDLED_EMOJI_FONT_RAW_BYTES,
    expectedSha256: BUNDLED_EMOJI_FONT_SHA256,
  });
  cachedEmojiFontBytes = decoded;
  return decoded ? decoded.slice() : null;
}

export function loadBundledSymbols2Font(): Uint8Array | null {
  if (cachedSymbols2FontBytes !== undefined) {
    return cachedSymbols2FontBytes ? cachedSymbols2FontBytes.slice() : null;
  }
  if (!BUNDLED_SYMBOLS2_FONT_AVAILABLE || !BUNDLED_SYMBOLS2_FONT_BROTLI_BASE64) {
    cachedSymbols2FontBytes = null;
    return null;
  }
  const decoded = decodeVerifiedBundledFontPayload({
    brotliBase64: BUNDLED_SYMBOLS2_FONT_BROTLI_BASE64,
    expectedBytes: BUNDLED_SYMBOLS2_FONT_RAW_BYTES,
    expectedSha256: BUNDLED_SYMBOLS2_FONT_SHA256,
  });
  cachedSymbols2FontBytes = decoded;
  return decoded ? decoded.slice() : null;
}
