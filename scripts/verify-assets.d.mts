export const MAX_PNG_DIMENSION: number;
export const MAX_DECODED_PNG_BYTES: number;

export interface PngValidationRules {
  label?: string;
  maxDimension?: number;
  maxDecodedBytes?: number;
  checkDimensions?: (width: number, height: number) => void;
}

export interface DecodedPngInfo {
  format: "png";
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  chunkCount: number;
}

export function validatePngBuffer(
  input: Buffer | Uint8Array,
  rules?: PngValidationRules | ((width: number, height: number) => void),
): DecodedPngInfo;
