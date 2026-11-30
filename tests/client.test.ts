import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findSvgIconProblem,
  PLUGIN_SVG_ICON_MAX_BYTES,
} from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";

const { mockPlatform } = vi.hoisted(() => ({
  mockPlatform: { OS: "ios" as "ios" | "android" | "web" },
}));

vi.mock("react-native", () => ({
  Platform: mockPlatform,
  Pressable: () => null,
  StyleSheet: {
    create: <T extends Record<string, unknown>>(styles: T): T => styles,
  },
  Text: () => null,
  View: () => null,
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: () => null,
  Loading: () => null,
  ScrollView: () => null,
  SettingsAction: () => null,
  SettingsCard: () => null,
  SettingsInput: () => null,
  SettingsRow: () => null,
  SettingsSection: () => null,
  SettingsSelect: () => null,
  SettingsSwitch: () => null,
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));

vi.mock("@getpaseo/plugin/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@getpaseo/plugin/client")>();
  return {
    ...actual,
    useSettings: vi.fn(),
  };
});

import contribute from "../index.client";
import { GHOSTTY_PLUGIN_ICON, GHOSTTY_SVG } from "../client/icon";
import {
  getAvailableBuiltinGhosttyThemes,
  isTerminalAutoReply,
  isTerminalKeyTarget,
  isWebHost,
  mapMacOptionKeyToMetaSequence,
  resolveGhosttyTheme,
  type WebElementLike,
  type WebEventTargetLike,
  type WebKeyboardEventLike,
} from "../client/web";
import { DEFAULT_GHOSTTY_SETTINGS } from "../shared/contracts";
import type { PaseoThemePaletteInput } from "../shared/themes";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const DARK_PASEO_PALETTE: PaseoThemePaletteInput = {
  surface0: "#111318",
  surface1: "#1a1e26",
  surface2: "#252b37",
  border: "#30363d",
  foreground: "#e6edf3",
  foregroundMuted: "#7d8590",
  accent: "#7aa2f7",
  accentForeground: "#111318",
  statusSuccess: "#9ece6a",
  statusWarning: "#e0af68",
  statusDanger: "#f7768e",
};

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx"]);

const FORBIDDEN_DOM_PATTERNS: readonly { label: string; regex: RegExp }[] = [
  { label: "document.", regex: /\bdocument\s*\./ },
  { label: "window.", regex: /\bwindow\s*\./ },
  { label: "localStorage", regex: /\blocalStorage\b/ },
  { label: "navigator.", regex: /\bnavigator\s*\./ },
  { label: "className=", regex: /\bclassName\s*=/ },
  { label: "onClick=", regex: /\bonClick\s*=/ },
];

const FORBIDDEN_NODE_PATTERNS: readonly { label: string; regex: RegExp }[] = [
  { label: 'from "node:*"', regex: /\bfrom\s*["']node:[^"']+["']/ },
  { label: 'import("node:*")', regex: /\bimport\s*\(\s*["']node:[^"']+["']\s*\)/ },
  { label: 'require("node:*")', regex: /\brequire\s*\(\s*["']node:[^"']+["']\s*\)/ },
  { label: 'import "node:*"', regex: /^\s*import\s+["']node:[^"']+["']/ },
];

function collectClientSourceFiles(): string[] {
  const files: string[] = [];
  const entryPath = path.join(ROOT, "index.client.tsx");
  if (fs.existsSync(entryPath)) {
    files.push(entryPath);
  }

  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.isFile() &&
        SOURCE_EXTENSIONS.has(path.extname(entry.name))
      ) {
        files.push(full);
      }
    }
  };

  walk(path.join(ROOT, "client"));
  return files.sort();
}

function stripComments(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === "\\") {
          if (i < len) {
            out += source[i];
            i += 1;
          }
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function makeKeyEvent(
  overrides: Partial<WebKeyboardEventLike> = {},
): WebKeyboardEventLike {
  return {
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    key: "b",
    code: "KeyB",
    isComposing: false,
    target: null,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...overrides,
  };
}

afterEach(() => {
  mockPlatform.OS = "ios";
  if ("document" in globalThis) {
    Reflect.deleteProperty(globalThis, "document");
  }
});

describe("client/icon.ts", () => {
  it("exports a safe Paseo inline SVG icon", () => {
    expect(GHOSTTY_PLUGIN_ICON.svg).toBe(GHOSTTY_SVG);
    expect(findSvgIconProblem(GHOSTTY_SVG)).toBeNull();

    const byteLength = Buffer.byteLength(GHOSTTY_SVG, "utf8");
    expect(byteLength).toBeGreaterThan(0);
    expect(byteLength).toBeLessThanOrEqual(PLUGIN_SVG_ICON_MAX_BYTES);

    expect(GHOSTTY_SVG.trim()).toMatch(/^<svg(?:\s|>)/i);
    expect(GHOSTTY_SVG.trim()).toMatch(/<\/svg>$/i);
    expect(GHOSTTY_SVG).not.toMatch(/<script(?:\s|>)/i);
    expect(GHOSTTY_SVG).not.toMatch(/<style(?:\s|>)/i);
    expect(GHOSTTY_SVG).not.toMatch(/<foreignObject(?:\s|>)/i);
    expect(GHOSTTY_SVG).not.toMatch(/\son[a-z0-9_-]*\s*=/i);
    expect(GHOSTTY_SVG).not.toMatch(/javascript\s*:/i);

    for (const match of GHOSTTY_SVG.matchAll(
      /\s(?:href|xlink:href)\s*=\s*(?:(["'])(.*?)\1|([^\s>]+))/gi,
    )) {
      const href = match[2] ?? match[3] ?? "";
      expect(href.startsWith("#")).toBe(true);
    }
  });
});

describe("client static DOM, Node isolation, and safety invariants", () => {
  it("contains zero node:* imports across all client files and isolates DOM globals to client/web.ts", () => {
    const clientFiles = collectClientSourceFiles();
    expect(clientFiles.length).toBeGreaterThanOrEqual(4);

    for (const filePath of clientFiles) {
      const rel = path.relative(ROOT, filePath).split(path.sep).join("/");
      const cleaned = stripComments(fs.readFileSync(filePath, "utf8"));
      const lines = cleaned.split(/\r?\n/);

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const loc = `${rel}:${i + 1}`;

        for (const pattern of FORBIDDEN_NODE_PATTERNS) {
          expect(
            pattern.regex.test(line),
            `${loc} must not import Node builtins (${pattern.label})`,
          ).toBe(false);
        }

        if (rel !== "client/web.ts") {
          for (const pattern of FORBIDDEN_DOM_PATTERNS) {
            expect(
              pattern.regex.test(line),
              `${loc} must not reference raw DOM (${pattern.label}) outside client/web.ts`,
            ).toBe(false);
          }
        }
      }
    }
  });

  it("disables Restty default context menu, avoids live setRenderer calls, and never sends customFontPath in listFonts", () => {
    const webSource = stripComments(
      fs.readFileSync(path.join(ROOT, "client/web.ts"), "utf8"),
    );
    expect(webSource).toMatch(/\bdefaultContextMenu\s*:\s*false\b/);
    expect(webSource).toMatch(/\bcontextMenu\s*:\s*null\b/);
    expect(webSource).not.toMatch(/\.setRenderer\s*\(/);
    expect(webSource).not.toMatch(/\.sendInput\s*\(/);

    const panelSource = stripComments(
      fs.readFileSync(path.join(ROOT, "client/terminal-panel.tsx"), "utf8"),
    );
    expect(panelSource).not.toMatch(
      /\blistFonts\s*\(\s*\{[^}]*\bcustomFontPath\b/s,
    );
    expect(panelSource).toMatch(/\breadFontFile\s*\(\s*\{[^}]*\brevision\b/s);
  });
});

describe("client/web.ts pure helpers", () => {
  it("detects web host only when Platform.OS is web and document exists", () => {
    mockPlatform.OS = "ios";
    expect(isWebHost()).toBe(false);

    mockPlatform.OS = "android";
    expect(isWebHost()).toBe(false);

    mockPlatform.OS = "web";
    expect(isWebHost()).toBe(false);

    Reflect.set(globalThis, "document", {});
    expect(isWebHost()).toBe(true);
  });

  it("scopes terminal keyboard target detection strictly to terminal IME/canvas elements", () => {
    const insideSet = new Set<WebEventTargetLike>();
    const container: WebElementLike = {
      tagName: "DIV",
      className: "xterm ghostty-terminal-surface",
      contains(node) {
        return node === container || (node != null && insideSet.has(node));
      },
    };

    const imeTextarea: WebEventTargetLike = {
      tagName: "TEXTAREA",
      className: "ghostty-ime-input",
      closest: () => null,
    };
    const canvas: WebEventTargetLike = {
      tagName: "CANVAS",
      className: "ghostty-canvas",
      closest: () => null,
    };
    const pane: WebEventTargetLike = {
      tagName: "DIV",
      className: "ghostty-pane xterm",
      closest: () => null,
    };
    const searchInput: WebEventTargetLike = {
      tagName: "INPUT",
      className: "restty-search-input",
      closest: () => ({ tagName: "DIV" }),
    };
    const searchContainerTarget: WebEventTargetLike = {
      tagName: "DIV",
      className: "ghostty-pane",
      closest: () => ({ tagName: "DIV" }),
    };
    const plainTextarea: WebEventTargetLike = {
      tagName: "TEXTAREA",
      className: "notes-editor",
      closest: () => null,
    };
    const buttonTarget: WebEventTargetLike = {
      tagName: "BUTTON",
      className: "ghostty-pane",
      closest: () => null,
    };
    const contentEditableDiv: WebEventTargetLike = {
      tagName: "DIV",
      className: "ghostty-pane",
      isContentEditable: true,
      closest: () => null,
    };
    const outsideCanvas: WebEventTargetLike = {
      tagName: "CANVAS",
      className: "ghostty-canvas",
      closest: () => null,
    };

    for (const el of [
      imeTextarea,
      canvas,
      pane,
      searchInput,
      searchContainerTarget,
      plainTextarea,
      buttonTarget,
      contentEditableDiv,
    ]) {
      insideSet.add(el);
    }

    expect(isTerminalKeyTarget(container, container)).toBe(true);
    expect(isTerminalKeyTarget(imeTextarea, container)).toBe(true);
    expect(isTerminalKeyTarget(canvas, container)).toBe(true);
    expect(isTerminalKeyTarget(pane, container)).toBe(true);

    expect(isTerminalKeyTarget(null, container)).toBe(false);
    expect(isTerminalKeyTarget(undefined, container)).toBe(false);
    expect(isTerminalKeyTarget(outsideCanvas, container)).toBe(false);
    expect(isTerminalKeyTarget(searchInput, container)).toBe(false);
    expect(isTerminalKeyTarget(searchContainerTarget, container)).toBe(false);
    expect(isTerminalKeyTarget(plainTextarea, container)).toBe(false);
    expect(isTerminalKeyTarget(buttonTarget, container)).toBe(false);
    expect(isTerminalKeyTarget(contentEditableDiv, container)).toBe(false);
  });

  it("maps macOS Option key combinations to Escape-prefixed Meta sequences", () => {
    expect(mapMacOptionKeyToMetaSequence(makeKeyEvent({ code: "KeyB" }))).toBe(
      "\x1bb",
    );
    expect(
      mapMacOptionKeyToMetaSequence(
        makeKeyEvent({ code: "KeyB", shiftKey: true }),
      ),
    ).toBe("\x1bB");
    expect(
      mapMacOptionKeyToMetaSequence(makeKeyEvent({ code: "Digit1" })),
    ).toBe("\x1b1");
    expect(
      mapMacOptionKeyToMetaSequence(
        makeKeyEvent({ code: "Digit1", shiftKey: true }),
      ),
    ).toBe("\x1b!");
    expect(
      mapMacOptionKeyToMetaSequence(makeKeyEvent({ code: "Backspace" })),
    ).toBe("\x1b\x7f");
    expect(
      mapMacOptionKeyToMetaSequence(
        makeKeyEvent({ code: "Period", shiftKey: true }),
      ),
    ).toBe("\x1b>");

    expect(
      mapMacOptionKeyToMetaSequence(makeKeyEvent({ isComposing: true })),
    ).toBeNull();
    expect(
      mapMacOptionKeyToMetaSequence(makeKeyEvent({ altKey: false })),
    ).toBeNull();
    expect(
      mapMacOptionKeyToMetaSequence(makeKeyEvent({ ctrlKey: true })),
    ).toBeNull();
    expect(
      mapMacOptionKeyToMetaSequence(makeKeyEvent({ metaKey: true })),
    ).toBeNull();
    expect(
      mapMacOptionKeyToMetaSequence(makeKeyEvent({ code: "F1" })),
    ).toBeNull();
  });

  it("identifies terminal auto-reply escape sequences without blocking normal user input", () => {
    expect(isTerminalAutoReply("\x1b[?62;1;2;6c")).toBe(true);
    expect(isTerminalAutoReply("\x1b[>1;10;0c")).toBe(true);
    expect(isTerminalAutoReply("\x1b[12;34R")).toBe(true);
    expect(isTerminalAutoReply("\x1b[?2004;2$y")).toBe(true);
    expect(isTerminalAutoReply("\x1b[?0u")).toBe(true);
    expect(isTerminalAutoReply("\x1b]10;rgb:ffff/ffff/ffff\x1b\\")).toBe(true);
    expect(isTerminalAutoReply("\x1bP1+r544e\x1b\\")).toBe(true);
    expect(isTerminalAutoReply("\x1b_Gi=1;OK\x1b\\")).toBe(true);

    expect(isTerminalAutoReply("")).toBe(false);
    expect(isTerminalAutoReply("ls -la\n")).toBe(false);
    expect(isTerminalAutoReply("\x1b[A")).toBe(false);
    expect(isTerminalAutoReply("\x1bb")).toBe(false);
    expect(isTerminalAutoReply("\x1b[200~hello\x1b[201~")).toBe(false);
  });

  it("lists built-in Ghostty themes from restty", () => {
    const themes = getAvailableBuiltinGhosttyThemes();
    expect(themes.length).toBeGreaterThan(10);
    expect(themes).toContain("TokyoNight");
    expect(themes).toContain("Dracula");
  });

  it("resolves Paseo-synced, built-in, custom, override, and fallback Ghostty themes", () => {
    const paseoSynced = resolveGhosttyTheme(
      { ...DEFAULT_GHOSTTY_SETTINGS, themeMode: "paseo" },
      DARK_PASEO_PALETTE,
    );
    expect(paseoSynced.colors.background).toMatchObject({
      r: 17,
      g: 19,
      b: 24,
    });
    expect(paseoSynced.colors.foreground).toMatchObject({
      r: 230,
      g: 237,
      b: 243,
    });
    for (let i = 0; i < 16; i += 1) {
      expect(paseoSynced.colors.palette[i]).toBeDefined();
    }

    const builtin = resolveGhosttyTheme(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        themeMode: "builtin",
        builtinTheme: "TokyoNight",
      },
      DARK_PASEO_PALETTE,
    );
    expect(builtin.colors.background).toBeDefined();
    expect(builtin.colors.foreground).toBeDefined();
    expect(builtin.colors.background).not.toMatchObject({
      r: 17,
      g: 19,
      b: 24,
    });

    const unknownBuiltinFallback = resolveGhosttyTheme(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        themeMode: "builtin",
        builtinTheme: "Nonexistent Ghostty Theme 99999",
      },
      DARK_PASEO_PALETTE,
    );
    expect(unknownBuiltinFallback.colors.background).toMatchObject({
      r: 17,
      g: 19,
      b: 24,
    });

    const custom = resolveGhosttyTheme(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        themeMode: "custom",
        customThemeText:
          "background = #123456\nforeground = #abcdef\npalette = 0=#010203",
      },
      DARK_PASEO_PALETTE,
    );
    expect(custom.colors.background).toMatchObject({
      r: 0x12,
      g: 0x34,
      b: 0x56,
    });
    expect(custom.colors.foreground).toMatchObject({
      r: 0xab,
      g: 0xcd,
      b: 0xef,
    });
    expect(custom.colors.palette[0]).toMatchObject({ r: 1, g: 2, b: 3 });

    const override = resolveGhosttyTheme(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        themeMode: "custom",
        customThemeText: "background = #123456",
      },
      DARK_PASEO_PALETTE,
      "Dracula",
    );
    expect(override.colors.background).toBeDefined();
    expect(override.colors.background).not.toMatchObject({
      r: 0x12,
      g: 0x34,
      b: 0x56,
    });

    const emptyCustomFallback = resolveGhosttyTheme(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        themeMode: "custom",
        customThemeText: "   \n  ",
      },
      DARK_PASEO_PALETTE,
    );
    expect(emptyCustomFallback.colors.background).toMatchObject({
      r: 17,
      g: 19,
      b: 24,
    });

    const malformedCustom = resolveGhosttyTheme(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        themeMode: "custom",
        customThemeText: "not valid ghostty config\nbackground = ???",
      },
      DARK_PASEO_PALETTE,
    );
    expect(malformedCustom).toBeDefined();
    expect(Array.isArray(malformedCustom.colors.palette)).toBe(true);
  });
});

describe("index.client.tsx registration contract", () => {
  it("registers workspace panel, command center item, and settings screen, and unregisters all on cleanup", () => {
    const removePanel = vi.fn();
    const removeCommand = vi.fn();
    const removeSettings = vi.fn();

    const addWorkspacePanel = vi.fn(() => removePanel);
    const addCommandCenterItem = vi.fn(() => removeCommand);
    const addSettingsScreen = vi.fn(() => removeSettings);

    const mockClient = {
      addWorkspacePanel,
      addCommandCenterItem,
      addSettingsScreen,
    } as unknown as PluginClientContext;

    const cleanup = contribute(mockClient);
    expect(typeof cleanup).toBe("function");

    expect(addWorkspacePanel).toHaveBeenCalledTimes(1);
    const panelRegistration = (
      addWorkspacePanel.mock.calls as unknown[][]
    )[0][0] as {
      id: string;
      title: unknown;
      icon: unknown;
      locations?: readonly string[];
      Component: unknown;
    };
    expect(panelRegistration.id).toBe("terminal");
    expect(panelRegistration.title).toBeDefined();
    expect(panelRegistration.icon).toBe(GHOSTTY_PLUGIN_ICON);
    expect(panelRegistration.locations).toEqual(["workspace"]);
    expect(typeof panelRegistration.Component).toBe("function");

    expect(addCommandCenterItem).toHaveBeenCalledTimes(1);
    const commandRegistration = (
      addCommandCenterItem.mock.calls as unknown[][]
    )[0][0] as {
      id: string;
      title: unknown;
      icon: unknown;
      context: string;
      onSelect: (ctx: { openPanel: (id: string) => void }) => void;
    };
    expect(commandRegistration.id).toBe("open-ghostty-terminal");
    expect(commandRegistration.title).toBeDefined();
    expect(commandRegistration.icon).toBe(GHOSTTY_PLUGIN_ICON);
    expect(commandRegistration.context).toBe("workspace");

    const openPanel = vi.fn();
    commandRegistration.onSelect({ openPanel });
    expect(openPanel).toHaveBeenCalledWith("terminal");

    expect(addSettingsScreen).toHaveBeenCalledTimes(1);
    const settingsRegistration = (
      addSettingsScreen.mock.calls as unknown[][]
    )[0][0] as {
      id: string;
      title: unknown;
      icon: unknown;
      Component: unknown;
    };
    expect(settingsRegistration.id).toBe("settings");
    expect(settingsRegistration.title).toBeDefined();
    expect(settingsRegistration.icon).toBe(GHOSTTY_PLUGIN_ICON);
    expect(typeof settingsRegistration.Component).toBe("function");

    expect(removePanel).not.toHaveBeenCalled();
    expect(removeCommand).not.toHaveBeenCalled();
    expect(removeSettings).not.toHaveBeenCalled();

    void cleanup();

    expect(removePanel).toHaveBeenCalledTimes(1);
    expect(removeCommand).toHaveBeenCalledTimes(1);
    expect(removeSettings).toHaveBeenCalledTimes(1);
  });
});
