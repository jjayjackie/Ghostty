export const CURATED_GHOSTTY_THEMES = [
  "TokyoNight",
  "TokyoNight Storm",
  "Catppuccin Mocha",
  "Catppuccin Latte",
  "Gruvbox Dark",
  "Dracula",
  "Nord",
  "Solarized Dark Higher Contrast",
  "One Half Dark",
  "Rose Pine",
  "Kanagawa Wave",
] as const;

export type CuratedGhosttyTheme = (typeof CURATED_GHOSTTY_THEMES)[number];

export interface PaseoThemePaletteInput {
  readonly surface0: string;
  readonly surface1: string;
  readonly surface2: string;
  readonly border: string;
  readonly foreground: string;
  readonly foregroundMuted: string;
  readonly accent: string;
  readonly accentForeground: string;
  readonly statusSuccess: string;
  readonly statusWarning: string;
  readonly statusDanger: string;
}

export interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

const PURE_WHITE: RgbColor = { r: 255, g: 255, b: 255 };
const PURE_BLACK: RgbColor = { r: 0, g: 0, b: 0 };

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(255, Math.round(value)));
}

function parseRgbChannel(token: string): number | null {
  const trimmed = token.trim();
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)%?$/.test(trimmed)) {
    return null;
  }
  if (trimmed.endsWith("%")) {
    const pct = Number.parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(pct) ? clampByte((pct * 255) / 100) : null;
  }
  const num = Number.parseFloat(trimmed);
  return Number.isFinite(num) ? clampByte(num) : null;
}

export function parseCssColorToRgb(input: string): RgbColor | null {
  const value = input.trim();
  if (!value) return null;

  if (value.startsWith("#")) {
    const hex = value.slice(1);
    if (/^[0-9a-fA-F]{3}$/.test(hex) || /^[0-9a-fA-F]{4}$/.test(hex)) {
      const r = Number.parseInt(hex[0] + hex[0], 16);
      const g = Number.parseInt(hex[1] + hex[1], 16);
      const b = Number.parseInt(hex[2] + hex[2], 16);
      return { r, g, b };
    }
    if (/^[0-9a-fA-F]{6}$/.test(hex) || /^[0-9a-fA-F]{8}$/.test(hex)) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      return { r, g, b };
    }
    return null;
  }

  const fnMatch = /^rgba?\(\s*([^)]+)\s*\)$/i.exec(value);
  if (!fnMatch) return null;

  const body = fnMatch[1].trim();
  let channelTokens: string[];

  if (body.includes(",")) {
    const parts = body.split(",").map((part) => part.trim());
    if (parts.length !== 3 && parts.length !== 4) return null;
    channelTokens = parts.slice(0, 3);
  } else {
    const [rgbPart] = body.split("/");
    const parts = rgbPart.trim().split(/\s+/);
    if (parts.length !== 3 && parts.length !== 4) return null;
    channelTokens = parts.slice(0, 3);
  }

  const r = parseRgbChannel(channelTokens[0]);
  const g = parseRgbChannel(channelTokens[1]);
  const b = parseRgbChannel(channelTokens[2]);
  if (r === null || g === null || b === null) return null;
  return { r, g, b };
}

export function rgbToHex(color: RgbColor): string {
  const toHex = (channel: number): string =>
    clampByte(channel).toString(16).padStart(2, "0");
  return `#${toHex(color.r)}${toHex(color.g)}${toHex(color.b)}`;
}

export function relativeLuminance(color: RgbColor): number {
  const linearize = (channel: number): number => {
    const normalized = clampByte(channel) / 255;
    return normalized <= 0.03928
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  return (
    0.2126 * linearize(color.r) +
    0.7152 * linearize(color.g) +
    0.0722 * linearize(color.b)
  );
}

export function isLightColor(color: string): boolean {
  const rgb = parseCssColorToRgb(color);
  if (!rgb) return false;
  return relativeLuminance(rgb) > 0.35;
}

export function mixRgb(a: RgbColor, b: RgbColor, weightB: number): RgbColor {
  const t = Math.max(0, Math.min(1, weightB));
  const inv = 1 - t;
  return {
    r: clampByte(a.r * inv + b.r * t),
    g: clampByte(a.g * inv + b.g * t),
    b: clampByte(a.b * inv + b.b * t),
  };
}

function resolveRgb(input: string, fallbackHex: string): RgbColor {
  return (
    parseCssColorToRgb(input) ??
    parseCssColorToRgb(fallbackHex) ??
    PURE_BLACK
  );
}

/**
 * Generates Ghostty theme configuration text (`key = #rrggbb` + 16-color ANSI
 * `palette = N=#rrggbb` lines) derived from Paseo's active theme tokens.
 * Output can be passed directly to `parseGhosttyTheme(...)` in `restty`.
 */
export function buildPaseoGhosttyThemeText(
  colors: PaseoThemePaletteInput,
): string {
  const light = isLightColor(colors.surface0);

  const bg = resolveRgb(colors.surface0, light ? "#f8fafc" : "#111318");
  const surface1 = resolveRgb(colors.surface1, light ? "#f1f5f9" : "#1a1e26");
  const surface2 = resolveRgb(colors.surface2, light ? "#e2e8f0" : "#252b37");
  const fg = resolveRgb(colors.foreground, light ? "#18181b" : "#e6edf3");
  const fgMuted = resolveRgb(
    colors.foregroundMuted,
    light ? "#64748b" : "#7d8590",
  );
  const accent = resolveRgb(colors.accent, light ? "#2563eb" : "#7aa2f7");
  const accentFg = resolveRgb(
    colors.accentForeground,
    light ? "#ffffff" : "#111318",
  );
  const success = resolveRgb(
    colors.statusSuccess,
    light ? "#15803d" : "#9ece6a",
  );
  const warning = resolveRgb(
    colors.statusWarning,
    light ? "#b45309" : "#e0af68",
  );
  const danger = resolveRgb(
    colors.statusDanger,
    light ? "#dc2626" : "#f7768e",
  );

  const selectionBg = mixRgb(bg, accent, light ? 0.24 : 0.34);
  const searchBg = mixRgb(bg, warning, light ? 0.32 : 0.38);
  const searchSelectedFg =
    relativeLuminance(warning) > 0.35
      ? { r: 17, g: 19, b: 24 }
      : PURE_WHITE;

  const palette: readonly RgbColor[] = light
    ? [
        fg, // 0: black
        danger, // 1: red
        success, // 2: green
        warning, // 3: yellow
        accent, // 4: blue
        { r: 126, g: 34, b: 206 }, // 5: magenta
        { r: 14, g: 116, b: 144 }, // 6: cyan
        surface2, // 7: white
        fgMuted, // 8: bright black
        mixRgb(danger, PURE_BLACK, 0.14), // 9: bright red
        mixRgb(success, PURE_BLACK, 0.14), // 10: bright green
        mixRgb(warning, PURE_BLACK, 0.14), // 11: bright yellow
        mixRgb(accent, PURE_BLACK, 0.14), // 12: bright blue
        { r: 147, g: 51, b: 234 }, // 13: bright magenta
        { r: 8, g: 145, b: 178 }, // 14: bright cyan
        surface1, // 15: bright white
      ]
    : [
        mixRgb(surface1, bg, 0.25), // 0: black
        danger, // 1: red
        success, // 2: green
        warning, // 3: yellow
        accent, // 4: blue
        { r: 187, g: 154, b: 247 }, // 5: magenta
        { r: 125, g: 207, b: 255 }, // 6: cyan
        mixRgb(fg, bg, 0.16), // 7: white
        fgMuted, // 8: bright black
        mixRgb(danger, PURE_WHITE, 0.22), // 9: bright red
        mixRgb(success, PURE_WHITE, 0.22), // 10: bright green
        mixRgb(warning, PURE_WHITE, 0.22), // 11: bright yellow
        mixRgb(accent, PURE_WHITE, 0.22), // 12: bright blue
        { r: 208, g: 182, b: 252 }, // 13: bright magenta
        { r: 162, g: 226, b: 255 }, // 14: bright cyan
        fg, // 15: bright white
      ];

  const lines: string[] = [
    `background = ${rgbToHex(bg)}`,
    `foreground = ${rgbToHex(fg)}`,
    `cursor-color = ${rgbToHex(accent)}`,
    `cursor-text = ${rgbToHex(accentFg)}`,
    `selection-background = ${rgbToHex(selectionBg)}`,
    `selection-foreground = ${rgbToHex(fg)}`,
    `search-background = ${rgbToHex(searchBg)}`,
    `search-foreground = ${rgbToHex(fg)}`,
    `search-selected-background = ${rgbToHex(warning)}`,
    `search-selected-foreground = ${rgbToHex(searchSelectedFg)}`,
    ...palette.map((color, index) => `palette = ${index}=${rgbToHex(color)}`),
  ];

  return lines.join("\n");
}
