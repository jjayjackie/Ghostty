/**
 * Universal Protocol-Level Terminal Keyboard Engine (zero DOM, zero `node:*`).
 *
 * Implements all three standard terminal keyboard protocols directly from
 * physical key events (`event.code`-first for macOS Option/dead keys, layout-
 * first for AltGr & non-US layouts) and a true VT output state machine:
 * 1. Kitty Keyboard Protocol (`CSI > flags u`, `CSI < n u`, `CSI = flags ; mode u`,
 *    separate main/alternate screen stacks on `CSI ? 1049/1047/47 h/l`,
 *    flags 1/2/4/8/16, matched `keyup` release reporting when `flags & 2`,
 *    standalone modifier codes & distinct keypad codes when `flags & 8`).
 * 2. xterm `modifyOtherKeys` (`CSI > 4 ; 0/1/2 m`, `CSI > 4 n` reset, live `CSI ? 4 m` query reply).
 * 3. Complete xterm Legacy Mode (full `Ctrl` table, `Ctrl+Alt`, `Alt`/`Option`
 *    meta, `DECCKM` `CSI ? 1 h/l`, modified Enter/Tab/Backspace/Escape/Nav/F1-F12).
 */

export type ModifyOtherKeysLevel = 0 | 1 | 2;

export type VtParserState =
  | "ground"
  | "esc"
  | "csi"
  | "osc"
  | "dcs"
  | "sos_pm_apc"
  | "esc_in_string";

export interface TerminalModeState {
  readonly mainKittyStack: readonly number[];
  readonly altKittyStack: readonly number[];
  readonly inAltScreen: boolean;
  readonly kittyStack: readonly number[];
  readonly kittyFlagsStack: readonly number[];
  readonly bracketedPaste: boolean;
  readonly modifyOtherKeys: ModifyOtherKeysLevel;
  readonly applicationCursorKeys: boolean;
  readonly parserState: VtParserState;
  readonly stringParentState: "osc" | "dcs" | "sos_pm_apc" | null;
  readonly csiBuffer: string;
}

export const INITIAL_TERMINAL_MODE_STATE: TerminalModeState = {
  mainKittyStack: [],
  altKittyStack: [],
  inAltScreen: false,
  kittyStack: [],
  kittyFlagsStack: [],
  bracketedPaste: false,
  modifyOtherKeys: 0,
  applicationCursorKeys: false,
  parserState: "ground",
  stringParentState: null,
  csiBuffer: "",
};

export interface TerminalKeyEventLike {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly key: string;
  readonly code: string;
  readonly keyCode?: number;
  readonly which?: number;
  readonly isComposing?: boolean;
  readonly repeat?: boolean;
  readonly getModifierState?: (key: string) => boolean;
}

export interface ImeCompositionCheckOptions {
  readonly isMac?: boolean;
  readonly macOptionIsMeta?: boolean;
}

/**
 * Detects IME / dead-key composition keyboard events (`isComposing`, `keyCode === 229`,
 * `which === 229`, `key === "Process"`, or `key === "Dead"` — preserving macOS
 * `Option+<key>` dead-key Meta shortcuts when `isMac && macOptionIsMeta && altKey`).
 * Prevents Chinese/Japanese/Korean IME's initial `keydown` (`key: "Process"`,
 * `keyCode: 229`, `isComposing: false`) from leaking raw pinyin letters under
 * Kitty keyboard protocol!
 */
export function isImeCompositionKeyEvent(
  event: TerminalKeyEventLike,
  options?: ImeCompositionCheckOptions,
): boolean {
  if (
    event.isComposing === true ||
    event.keyCode === 229 ||
    event.which === 229 ||
    event.key === "Process"
  ) {
    return true;
  }
  if (event.key === "Dead") {
    if (options?.isMac === true && options?.macOptionIsMeta === true && event.altKey) {
      return false;
    }
    return true;
  }
  return false;
}

export interface EncodeTerminalKeyOptions {
  readonly isMac: boolean;
  readonly macOptionIsMeta: boolean;
  readonly eventType?: "keydown" | "keyup";
}

export interface TerminalModeUpdateResult {
  readonly state: TerminalModeState;
  readonly replies: readonly string[];
}

const MAX_KITTY_STACK_DEPTH = 32;
const MAX_CSI_BUFFER_LEN = 256;

function parseOptionalNonNegInt(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") {
    return null;
  }
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Real VT output state machine (`ground`, `esc`, `csi`, `osc`, `dcs`,
 * `sos_pm_apc`, `esc_in_string`) that strictly ignores CSI-like bytes embedded
 * inside OSC/DCS/APC/PM/SOS payloads, maintains separate main & alternate-screen
 * Kitty keyboard stacks (`CSI ? 1049/1047/47 h/l`), tracks `modifyOtherKeys`
 * (`CSI > 4 ; 0/1/2 m`, `CSI > 4 n`, `CSI ? 4 m`), `DECCKM` (`CSI ? 1 h/l`),
 * bracketed paste (`CSI ? 2004 h/l`), and RIS (`ESC c`) across arbitrary chunk splits.
 */
export function updateTerminalModeStateWithReplies(
  prev: TerminalModeState,
  chunk: string,
): TerminalModeUpdateResult {
  if (!chunk) {
    return { state: prev, replies: [] };
  }

  let mainKittyStack = [...prev.mainKittyStack];
  let altKittyStack = [...prev.altKittyStack];
  let inAltScreen = prev.inAltScreen;
  let bracketedPaste = prev.bracketedPaste;
  let modifyOtherKeys: ModifyOtherKeysLevel = prev.modifyOtherKeys;
  let applicationCursorKeys = prev.applicationCursorKeys;
  let parserState: VtParserState = prev.parserState;
  let stringParentState: "osc" | "dcs" | "sos_pm_apc" | null =
    prev.stringParentState;
  let csiBuffer = prev.csiBuffer;
  const replies: string[] = [];

  const getActiveStack = (): number[] =>
    inAltScreen ? altKittyStack : mainKittyStack;

  const dispatchCsi = (body: string, finalChar: string) => {
    if (finalChar === "u") {
      const stack = getActiveStack();
      if (body.startsWith(">")) {
        const flags = parseOptionalNonNegInt(body.slice(1)) ?? 0;
        stack.push(flags);
        if (stack.length > MAX_KITTY_STACK_DEPTH) {
          stack.shift();
        }
      } else if (body.startsWith("<")) {
        const count = Math.max(1, parseOptionalNonNegInt(body.slice(1)) ?? 1);
        const removeCount = Math.min(count, stack.length);
        if (removeCount > 0) {
          stack.splice(stack.length - removeCount, removeCount);
        }
      } else if (body.startsWith("=")) {
        const parts = body.slice(1).split(";");
        const flags = parseOptionalNonNegInt(parts[0]) ?? 0;
        const mode = parseOptionalNonNegInt(parts[1]) ?? 1;
        if (stack.length === 0) {
          stack.push(mode === 3 ? 0 : flags);
        } else {
          const topIdx = stack.length - 1;
          const cur = stack[topIdx]!;
          if (mode === 1) {
            stack[topIdx] = flags;
          } else if (mode === 2) {
            stack[topIdx] = cur | flags;
          } else if (mode === 3) {
            stack[topIdx] = cur & ~flags;
          }
        }
      }
      return;
    }

    if (finalChar === "m") {
      if (body.startsWith(">")) {
        const rawParams = body.slice(1);
        if (rawParams === "") {
          // R5-L2: Parameterless `CSI > m` resets all XTMODKEYS resources including modifyOtherKeys
          modifyOtherKeys = 0;
        } else {
          const parts = rawParams.split(";");
          const key = parseOptionalNonNegInt(parts[0]);
          if (key === 4) {
            const rawLevel = parseOptionalNonNegInt(parts[1]);
            if (rawLevel === null || rawLevel === 0) {
              modifyOtherKeys = 0;
            } else if (rawLevel === 1) {
              modifyOtherKeys = 1;
            } else if (rawLevel >= 2) {
              modifyOtherKeys = 2;
            }
          }
        }
      } else if (body.startsWith("?")) {
        const parts = body.slice(1).split(";");
        const key = parseOptionalNonNegInt(parts[0]);
        if (key === 4) {
          replies.push(`\x1b[>4;${modifyOtherKeys}m`);
        }
      }
      return;
    }

    // R4-L2 / R5-L2: xterm `CSI > 4 n` and parameterless `CSI > n` reset modifyOtherKeys to 0
    if (finalChar === "n" && body.startsWith(">")) {
      const rawParams = body.slice(1);
      if (rawParams === "") {
        modifyOtherKeys = 0;
      } else {
        const parts = rawParams.split(";");
        const key = parseOptionalNonNegInt(parts[0]);
        if (key === 4) {
          modifyOtherKeys = 0;
        }
      }
      return;
    }

    // R5-L2: DECSTR (`CSI ! p` soft terminal reset) resets keyboard modes
    if (finalChar === "p" && body === "!") {
      mainKittyStack = [];
      altKittyStack = [];
      bracketedPaste = false;
      modifyOtherKeys = 0;
      applicationCursorKeys = false;
      return;
    }

    if ((finalChar === "h" || finalChar === "l") && body.startsWith("?")) {
      const enabled = finalChar === "h";
      const params = body.slice(1).split(";");
      for (const p of params) {
        const num = parseOptionalNonNegInt(p);
        if (num === 2004) {
          bracketedPaste = enabled;
        } else if (num === 1) {
          applicationCursorKeys = enabled;
        } else if (num === 1049 || num === 1047 || num === 47) {
          // Per Kitty keyboard spec, main and alternate screen maintain
          // separate stacks; entering or leaving alt screen clears alt stack.
          if (enabled) {
            if (!inAltScreen) {
              inAltScreen = true;
              altKittyStack = [];
            }
          } else if (inAltScreen) {
            inAltScreen = false;
            altKittyStack = [];
          }
        }
      }
    }
  };

  for (let i = 0; i < chunk.length; i += 1) {
    const ch = chunk.charCodeAt(i);

    // CAN (0x18) / SUB (0x1A) abort any active control sequence/string immediately
    if (ch === 0x18 || ch === 0x1a) {
      parserState = "ground";
      stringParentState = null;
      csiBuffer = "";
      continue;
    }

    switch (parserState) {
      case "ground": {
        if (ch === 0x1b) {
          parserState = "esc";
          csiBuffer = "";
        } else if (ch === 0x9b) {
          // 8-bit C1 CSI
          parserState = "csi";
          csiBuffer = "";
        } else if (ch === 0x9d) {
          parserState = "osc";
          stringParentState = "osc";
        } else if (ch === 0x90) {
          parserState = "dcs";
          stringParentState = "dcs";
        } else if (ch === 0x98 || ch === 0x9e || ch === 0x9f) {
          parserState = "sos_pm_apc";
          stringParentState = "sos_pm_apc";
        }
        break;
      }

      case "esc": {
        if (ch === 0x5b) {
          // ESC [ -> CSI
          parserState = "csi";
          csiBuffer = "";
        } else if (ch === 0x5d) {
          // ESC ] -> OSC
          parserState = "osc";
          stringParentState = "osc";
        } else if (ch === 0x50) {
          // ESC P -> DCS
          parserState = "dcs";
          stringParentState = "dcs";
        } else if (ch === 0x58 || ch === 0x5e || ch === 0x5f) {
          // ESC X (SOS), ESC ^ (PM), ESC _ (APC)
          parserState = "sos_pm_apc";
          stringParentState = "sos_pm_apc";
        } else if (ch === 0x63) {
          // ESC c -> RIS full terminal reset
          mainKittyStack = [];
          altKittyStack = [];
          inAltScreen = false;
          bracketedPaste = false;
          modifyOtherKeys = 0;
          applicationCursorKeys = false;
          parserState = "ground";
          stringParentState = null;
          csiBuffer = "";
        } else if (ch === 0x1b) {
          // Consecutive ESC stays in esc
          parserState = "esc";
        } else if (ch >= 0x20 && ch <= 0x2f) {
          // Intermediate bytes in ESC sequence — stay in esc briefly
        } else {
          parserState = "ground";
        }
        break;
      }

      case "csi": {
        if (ch === 0x1b) {
          parserState = "esc";
          csiBuffer = "";
        } else if (ch >= 0x40 && ch <= 0x7e) {
          dispatchCsi(csiBuffer, chunk.charAt(i));
          parserState = "ground";
          csiBuffer = "";
        } else if (ch >= 0x20 && ch <= 0x3f) {
          if (csiBuffer.length < MAX_CSI_BUFFER_LEN) {
            csiBuffer += chunk.charAt(i);
          } else {
            // Oversized CSI payload -> abort safely back to ground
            parserState = "ground";
            csiBuffer = "";
          }
        } else if (ch < 0x20) {
          // Embedded C0 controls inside CSI are ignored without dropping CSI
        } else {
          parserState = "ground";
          csiBuffer = "";
        }
        break;
      }

      case "osc": {
        if (ch === 0x07 || ch === 0x9c) {
          // BEL or 8-bit ST terminates OSC
          parserState = "ground";
          stringParentState = null;
        } else if (ch === 0x1b) {
          parserState = "esc_in_string";
          stringParentState = "osc";
        }
        break;
      }

      case "dcs":
      case "sos_pm_apc": {
        if (ch === 0x9c) {
          parserState = "ground";
          stringParentState = null;
        } else if (ch === 0x1b) {
          stringParentState = parserState;
          parserState = "esc_in_string";
        }
        break;
      }

      case "esc_in_string": {
        if (ch === 0x5c) {
          // ESC \ (ST) cleanly terminates OSC/DCS/SOS/PM/APC!
          parserState = "ground";
          stringParentState = null;
        } else if (ch === 0x1b) {
          // Stay in esc_in_string
        } else if (ch === 0x07 && stringParentState === "osc") {
          parserState = "ground";
          stringParentState = null;
        } else {
          parserState = stringParentState ?? "ground";
        }
        break;
      }
    }
  }

  const activeStack = inAltScreen ? altKittyStack : mainKittyStack;

  return {
    state: {
      mainKittyStack,
      altKittyStack,
      inAltScreen,
      kittyStack: activeStack,
      kittyFlagsStack: activeStack,
      bracketedPaste,
      modifyOtherKeys,
      applicationCursorKeys,
      parserState,
      stringParentState,
      csiBuffer,
    },
    replies,
  };
}

export function updateTerminalModeState(
  prev: TerminalModeState,
  chunk: string,
): TerminalModeState {
  return updateTerminalModeStateWithReplies(prev, chunk).state;
}

export function getActiveKittyKeyboardFlags(state: TerminalModeState): number {
  return state.kittyStack.length > 0
    ? state.kittyStack[state.kittyStack.length - 1]!
    : 0;
}

export function isKittyKeyboardProtocolActive(
  state: TerminalModeState,
): boolean {
  return getActiveKittyKeyboardFlags(state) > 0;
}

const STANDALONE_MODIFIER_KITTY_CODE: Readonly<Record<string, number>> = {
  ShiftLeft: 57441,
  ControlLeft: 57442,
  AltLeft: 57443,
  MetaLeft: 57444,
  ShiftRight: 57447,
  ControlRight: 57448,
  AltRight: 57449,
  MetaRight: 57450,
};

const MODIFIER_ONLY_KEYS = new Set<string>([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "AltGraph",
  "OS",
  "Super",
  "Hyper",
  "Fn",
  "FnLock",
]);

const KITTY_KEYPAD_CODE: Readonly<Record<string, { readonly codePoint: number; readonly text: string }>> =
  {
    Numpad0: { codePoint: 57399, text: "0" },
    Numpad1: { codePoint: 57400, text: "1" },
    Numpad2: { codePoint: 57401, text: "2" },
    Numpad3: { codePoint: 57402, text: "3" },
    Numpad4: { codePoint: 57403, text: "4" },
    Numpad5: { codePoint: 57404, text: "5" },
    Numpad6: { codePoint: 57405, text: "6" },
    Numpad7: { codePoint: 57406, text: "7" },
    Numpad8: { codePoint: 57407, text: "8" },
    Numpad9: { codePoint: 57408, text: "9" },
    NumpadDecimal: { codePoint: 57409, text: "." },
    NumpadDivide: { codePoint: 57410, text: "/" },
    NumpadMultiply: { codePoint: 57411, text: "*" },
    NumpadSubtract: { codePoint: 57412, text: "-" },
    NumpadAdd: { codePoint: 57413, text: "+" },
    NumpadEnter: { codePoint: 57414, text: "" },
    NumpadEqual: { codePoint: 57415, text: "=" },
    NumpadComma: { codePoint: 57416, text: "," },
  };

/**
 * R6-L2: Dedicated Kitty functional keypad codes for NumLock-OFF navigation
 * keys (`KP_LEFT`..`KP_BEGIN`: 57417..57427), plus legacy cursor/tilde mapping.
 */
const KITTY_KEYPAD_NAV_BY_KEY: Readonly<
  Record<
    string,
    {
      readonly codePoint: number;
      readonly legacyCursorFinal?: string;
      readonly legacyTildeNum?: number;
      readonly legacyName: string;
    }
  >
> = {
  ArrowLeft: { codePoint: 57417, legacyCursorFinal: "D", legacyName: "ArrowLeft" },
  ArrowRight: { codePoint: 57418, legacyCursorFinal: "C", legacyName: "ArrowRight" },
  ArrowUp: { codePoint: 57419, legacyCursorFinal: "A", legacyName: "ArrowUp" },
  ArrowDown: { codePoint: 57420, legacyCursorFinal: "B", legacyName: "ArrowDown" },
  PageUp: { codePoint: 57421, legacyTildeNum: 5, legacyName: "PageUp" },
  PageDown: { codePoint: 57422, legacyTildeNum: 6, legacyName: "PageDown" },
  Home: { codePoint: 57423, legacyCursorFinal: "H", legacyName: "Home" },
  End: { codePoint: 57424, legacyCursorFinal: "F", legacyName: "End" },
  Insert: { codePoint: 57425, legacyTildeNum: 2, legacyName: "Insert" },
  Delete: { codePoint: 57426, legacyTildeNum: 3, legacyName: "Delete" },
  Clear: { codePoint: 57427, legacyCursorFinal: "E", legacyName: "Clear" },
};

const KITTY_KEYPAD_NAV_KEY_BY_CODE: Readonly<Record<string, string>> = {
  Numpad0: "Insert",
  Numpad1: "End",
  Numpad2: "ArrowDown",
  Numpad3: "PageDown",
  Numpad4: "ArrowLeft",
  Numpad5: "Clear",
  Numpad6: "ArrowRight",
  Numpad7: "Home",
  Numpad8: "ArrowUp",
  Numpad9: "PageUp",
  NumpadDecimal: "Delete",
};

const CODE_TO_ASCII_PAIR: Readonly<Record<string, readonly [string, string]>> =
  {
    KeyA: ["a", "A"],
    KeyB: ["b", "B"],
    KeyC: ["c", "C"],
    KeyD: ["d", "D"],
    KeyE: ["e", "E"],
    KeyF: ["f", "F"],
    KeyG: ["g", "G"],
    KeyH: ["h", "H"],
    KeyI: ["i", "I"],
    KeyJ: ["j", "J"],
    KeyK: ["k", "K"],
    KeyL: ["l", "L"],
    KeyM: ["m", "M"],
    KeyN: ["n", "N"],
    KeyO: ["o", "O"],
    KeyP: ["p", "P"],
    KeyQ: ["q", "Q"],
    KeyR: ["r", "R"],
    KeyS: ["s", "S"],
    KeyT: ["t", "T"],
    KeyU: ["u", "U"],
    KeyV: ["v", "V"],
    KeyW: ["w", "W"],
    KeyX: ["x", "X"],
    KeyY: ["y", "Y"],
    KeyZ: ["z", "Z"],
    Digit0: ["0", ")"],
    Digit1: ["1", "!"],
    Digit2: ["2", "@"],
    Digit3: ["3", "#"],
    Digit4: ["4", "$"],
    Digit5: ["5", "%"],
    Digit6: ["6", "^"],
    Digit7: ["7", "&"],
    Digit8: ["8", "*"],
    Digit9: ["9", "("],
    Minus: ["-", "_"],
    Equal: ["=", "+"],
    BracketLeft: ["[", "{"],
    BracketRight: ["]", "}"],
    Backslash: ["\\", "|"],
    IntlBackslash: ["\\", "|"],
    Semicolon: [";", ":"],
    Quote: ["'", '"'],
    Backquote: ["`", "~"],
    Comma: [",", "<"],
    Period: [".", ">"],
    Slash: ["/", "?"],
  };

const LETTER_OR_ARROW_FINAL: Readonly<Record<string, string>> = {
  ArrowUp: "A",
  ArrowDown: "B",
  ArrowRight: "C",
  ArrowLeft: "D",
  Home: "H",
  End: "F",
};

const F1_TO_F4_FINAL: Readonly<Record<string, string>> = {
  F1: "P",
  F2: "Q",
  F3: "R",
  F4: "S",
};

const TILDE_KEY_NUM: Readonly<Record<string, number>> = {
  Insert: 2,
  Delete: 3,
  PageUp: 5,
  PageDown: 6,
  F5: 15,
  F6: 17,
  F7: 18,
  F8: 19,
  F9: 20,
  F10: 21,
  F11: 23,
  F12: 24,
};

type ResolvedKey =
  | { readonly kind: "modifier"; readonly codePoint: number }
  | { readonly kind: "keypad"; readonly codePoint: number; readonly text: string }
  | {
      readonly kind: "keypad_nav";
      readonly codePoint: number;
      readonly legacyCursorFinal?: string;
      readonly legacyTildeNum?: number;
      readonly legacyName: string;
    }
  | { readonly kind: "enter" }
  | { readonly kind: "tab" }
  | { readonly kind: "backspace" }
  | { readonly kind: "escape" }
  | { readonly kind: "space" }
  | { readonly kind: "cursor"; readonly name: string; readonly final: string }
  | { readonly kind: "f1_4"; readonly name: string; readonly final: string }
  | { readonly kind: "tilde"; readonly name: string; readonly num: number }
  | {
      readonly kind: "char";
      readonly unshifted: string;
      readonly shifted: string;
      readonly layoutChar: string | null;
      readonly baseUsChar: string | null;
      readonly code: string;
    };

/**
 * R4-M7 / R5-M12: Detects AltGr / international layout character composition on
 * Windows & Linux. Trusts explicit `getModifierState("AltGraph")`, `isComposing`,
 * and `key === "AltGraph"` — when `getModifierState("AltGraph") === false`,
 * left `Ctrl+Alt+<letter>` on AZERTY / QWERTZ / Dvorak is NEVER misclassified
 * as AltGr. Only falls back heuristically when `getModifierState` is absent AND
 * the produced key is a non-ASCII or layout-composed non-letter symbol.
 */
export function isAltGrLayoutComposition(
  event: TerminalKeyEventLike,
  isMac: boolean,
): boolean {
  if (isMac) {
    return false;
  }
  if (event.isComposing || event.key === "AltGraph") {
    return true;
  }
  if (typeof event.getModifierState === "function") {
    try {
      return event.getModifierState("AltGraph") === true;
    } catch {
      // Ignore broken mock getModifierState and fall through to heuristic.
    }
  }
  if (
    event.ctrlKey &&
    event.altKey &&
    !event.metaKey &&
    event.key.length === 1
  ) {
    const keyChar = event.key;
    // Never classify ASCII letters (`a-z`, `A-Z`) as AltGr composition: on
    // AZERTY / QWERTZ / Dvorak, left `Ctrl+Alt+<letter>` yields an ASCII letter
    // differing from the physical US `event.code`.
    if (
      (keyChar >= "a" && keyChar <= "z") ||
      (keyChar >= "A" && keyChar <= "Z")
    ) {
      return false;
    }
    const codePair = CODE_TO_ASCII_PAIR[event.code ?? ""];
    if (codePair) {
      const matchesBaseCode =
        keyChar.toLowerCase() === codePair[0] || keyChar === codePair[1];
      if (!matchesBaseCode) {
        return true;
      }
    } else {
      const cp = keyChar.codePointAt(0) ?? 0;
      if (cp > 0x7f) {
        return true;
      }
    }
  }
  return false;
}

function isMacOptionMutatedKey(
  event: TerminalKeyEventLike,
  isMac: boolean,
): boolean {
  if (!isMac || !event.altKey) {
    return false;
  }
  if (event.key === "Dead") {
    return true;
  }
  if (event.key.length === 1) {
    const cp = event.key.codePointAt(0) ?? 0;
    if (cp > 0x7f) {
      return true;
    }
    const pair = CODE_TO_ASCII_PAIR[event.code ?? ""];
    if (
      pair &&
      event.key.toLowerCase() !== pair[0] &&
      event.key !== pair[1]
    ) {
      return true;
    }
  }
  return false;
}

function resolvePhysicalKey(
  event: TerminalKeyEventLike,
  isMac: boolean,
): ResolvedKey | null {
  const key = event.key ?? "";
  const code = event.code ?? "";

  if (MODIFIER_ONLY_KEYS.has(key) || code in STANDALONE_MODIFIER_KITTY_CODE) {
    const modCp = STANDALONE_MODIFIER_KITTY_CODE[code];
    if (modCp !== undefined) {
      return { kind: "modifier", codePoint: modCp };
    }
    return null;
  }

  // R4-M9 / R6-L2: Distinct keypad codes — distinguish NumLock-OFF navigation
  // keypad keys (`Home`/`End`/`Arrow*`/`PageUp`/`PageDown`/`Insert`/`Delete`/`Clear`
  // -> Kitty 57417..57427) from NumLock-ON text keypad keys (`0-9 . + - * /` -> 57399..57416)!
  const keypad = KITTY_KEYPAD_CODE[code];
  if (keypad) {
    const numLockExplicitlyOff =
      typeof event.getModifierState === "function" &&
      event.getModifierState("NumLock") === false;
    const navByEventKey = KITTY_KEYPAD_NAV_BY_KEY[key];
    const navFallbackKey =
      !navByEventKey &&
      (key === "Unidentified" || (numLockExplicitlyOff && key.length !== 1))
        ? KITTY_KEYPAD_NAV_KEY_BY_CODE[code]
        : undefined;
    const navEntry =
      navByEventKey ??
      (navFallbackKey ? KITTY_KEYPAD_NAV_BY_KEY[navFallbackKey] : undefined);
    if (navEntry) {
      return {
        kind: "keypad_nav",
        codePoint: navEntry.codePoint,
        legacyCursorFinal: navEntry.legacyCursorFinal,
        legacyTildeNum: navEntry.legacyTildeNum,
        legacyName: navEntry.legacyName,
      };
    }
    return { kind: "keypad", codePoint: keypad.codePoint, text: keypad.text };
  }

  if (key === "Enter" || code === "Enter") {
    return { kind: "enter" };
  }
  if (key === "Tab" || code === "Tab") {
    return { kind: "tab" };
  }
  if (key === "Backspace" || code === "Backspace") {
    return { kind: "backspace" };
  }
  if (key === "Escape" || code === "Escape") {
    return { kind: "escape" };
  }
  if (key === " " || code === "Space") {
    return { kind: "space" };
  }

  const cursorName =
    key in LETTER_OR_ARROW_FINAL
      ? key
      : code in LETTER_OR_ARROW_FINAL
        ? code
        : null;
  if (cursorName) {
    return {
      kind: "cursor",
      name: cursorName,
      final: LETTER_OR_ARROW_FINAL[cursorName]!,
    };
  }

  const f14Name =
    key in F1_TO_F4_FINAL ? key : code in F1_TO_F4_FINAL ? code : null;
  if (f14Name) {
    return { kind: "f1_4", name: f14Name, final: F1_TO_F4_FINAL[f14Name]! };
  }

  const tildeName =
    key in TILDE_KEY_NUM ? key : code in TILDE_KEY_NUM ? code : null;
  if (tildeName) {
    return { kind: "tilde", name: tildeName, num: TILDE_KEY_NUM[tildeName]! };
  }

  const codePair = CODE_TO_ASCII_PAIR[code];
  const optionMutated = isMacOptionMutatedKey(event, isMac);
  const printableLayoutChar =
    !optionMutated && key.length === 1 && key !== " " ? key : null;

  if (codePair) {
    // R4-M7: Preserve non-US keyboard layout printable `event.key` when not
    // mutated by macOS Option / Dead key (e.g. AZERTY / QWERTZ / Dvorak),
    // while retaining the US physical `codePair[0]` for Kitty's `:base-layout-key`!
    const useLayoutForChars =
      printableLayoutChar !== null &&
      printableLayoutChar.toLowerCase() !== codePair[0] &&
      printableLayoutChar !== codePair[1];
    if (useLayoutForChars) {
      const lower = printableLayoutChar.toLowerCase();
      const upper = printableLayoutChar.toUpperCase();
      return {
        kind: "char",
        unshifted: event.shiftKey && lower !== upper ? lower : printableLayoutChar,
        shifted: event.shiftKey ? printableLayoutChar : upper,
        layoutChar: printableLayoutChar,
        baseUsChar: codePair[0],
        code,
      };
    }
    return {
      kind: "char",
      unshifted: codePair[0],
      shifted: codePair[1],
      layoutChar: printableLayoutChar,
      baseUsChar: codePair[0],
      code,
    };
  }

  if (printableLayoutChar !== null) {
    const lower = printableLayoutChar.toLowerCase();
    const upper = printableLayoutChar.toUpperCase();
    return {
      kind: "char",
      unshifted: event.shiftKey && lower !== upper ? lower : printableLayoutChar,
      shifted: event.shiftKey ? printableLayoutChar : upper,
      layoutChar: printableLayoutChar,
      baseUsChar: null,
      code,
    };
  }

  return null;
}

function computeModifierBits(event: TerminalKeyEventLike): number {
  return (
    (event.shiftKey ? 1 : 0) |
    (event.altKey ? 2 : 0) |
    (event.ctrlKey ? 4 : 0) |
    (event.metaKey ? 8 : 0)
  );
}

function encodeLegacyCtrlByte(resolved: ResolvedKey, shiftKey: boolean): string | null {
  if (resolved.kind === "space") {
    return "\x00";
  }
  if (resolved.kind !== "char") {
    return null;
  }
  const base = resolved.unshifted;
  const shifted = resolved.shifted;

  if (base >= "a" && base <= "z") {
    return String.fromCharCode(base.charCodeAt(0) - 0x60);
  }
  if (base === "@" || shifted === "@" || (base === "2" && !shiftKey)) {
    return "\x00";
  }
  if (base === "[" || (base === "3" && !shiftKey)) {
    return "\x1b";
  }
  if (base === "\\" || (base === "4" && !shiftKey)) {
    return "\x1c";
  }
  if (base === "]" || (base === "5" && !shiftKey)) {
    return "\x1d";
  }
  if (base === "^" || shifted === "^" || (base === "6" && !shiftKey)) {
    return "\x1e";
  }
  if (
    base === "/" ||
    base === "-" ||
    base === "_" ||
    shifted === "_" ||
    (base === "7" && !shiftKey)
  ) {
    return "\x1f";
  }
  if (base === "?" || (shifted === "?" && shiftKey) || (base === "8" && !shiftKey)) {
    return "\x7f";
  }
  return null;
}

function encodeKittyKey(
  resolved: ResolvedKey,
  event: TerminalKeyEventLike,
  modeState: TerminalModeState,
  kittyFlags: number,
  options: EncodeTerminalKeyOptions,
): string | null {
  const eventType = options.eventType ?? "keydown";
  const reportEvents = (kittyFlags & 2) !== 0;
  const reportAlternates = (kittyFlags & 4) !== 0;
  const reportAllKeys = (kittyFlags & 8) !== 0;
  const reportText = (kittyFlags & 16) !== 0;

  if (eventType === "keyup" && !reportEvents) {
    return null;
  }

  const bits = computeModifierBits(event);
  const modParam = 1 + bits;
  const eventSuffix =
    reportEvents && eventType === "keyup"
      ? ":3"
      : reportEvents && event.repeat
        ? ":2"
        : "";

  // R4-M9: Standalone modifier keys encode ONLY when (flags & 8) is active!
  if (resolved.kind === "modifier") {
    if (!reportAllKeys) {
      return null;
    }
    if (bits === 0 && !eventSuffix) {
      return `\x1b[${resolved.codePoint}u`;
    }
    return `\x1b[${resolved.codePoint};${modParam}${eventSuffix}u`;
  }

  // R6-L2: NumLock-OFF keypad navigation keys emit dedicated Kitty KP_* codes
  // (`57417..57427`) even under `disambiguate` (`flags & 1`) without `report-all` (`flags & 8`)!
  if (resolved.kind === "keypad_nav") {
    if (bits === 0 && !eventSuffix) {
      return `\x1b[${resolved.codePoint}u`;
    }
    return `\x1b[${resolved.codePoint};${modParam}${eventSuffix}u`;
  }

  // R4-M9 / R5-M13: Distinct keypad keycodes when (flags & 8) is active or modified;
  // without report-all-keys, unmodified text keypad keys stay on the plain-text path on press AND repeat.
  if (resolved.kind === "keypad") {
    if (!reportAllKeys && bits === 0 && eventType === "keydown") {
      return null;
    }
    const textSuffix =
      reportText &&
      eventType === "keydown" &&
      resolved.text.length === 1 &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
        ? `;${resolved.text.codePointAt(0)}`
        : "";
    if (bits === 0 && !eventSuffix && !textSuffix) {
      return `\x1b[${resolved.codePoint}u`;
    }
    return `\x1b[${resolved.codePoint};${modParam}${eventSuffix}${textSuffix}u`;
  }

  if (resolved.kind === "cursor") {
    if (bits === 0 && !eventSuffix && !reportAllKeys) {
      return modeState.applicationCursorKeys
        ? `\x1bO${resolved.final}`
        : `\x1b[${resolved.final}`;
    }
    return `\x1b[1;${modParam}${eventSuffix}${resolved.final}`;
  }

  if (resolved.kind === "f1_4") {
    if (bits === 0 && !eventSuffix && !reportAllKeys) {
      return `\x1bO${resolved.final}`;
    }
    return `\x1b[1;${modParam}${eventSuffix}${resolved.final}`;
  }

  if (resolved.kind === "tilde") {
    if (bits === 0 && !eventSuffix) {
      return `\x1b[${resolved.num}~`;
    }
    return `\x1b[${resolved.num};${modParam}${eventSuffix}~`;
  }

  // R5-M13: Without `report-all-keys` (`flags & 8`), unmodified printable text and
  // plain Enter/Tab/Backspace/Space MUST stay on the plain-text path on BOTH press
  // AND `event.repeat` (never emitting CSI-u `:2` repeats for plain typing!).
  if (eventType === "keydown" && !reportAllKeys) {
    if (
      bits === 0 &&
      (resolved.kind === "enter" ||
        resolved.kind === "tab" ||
        resolved.kind === "backspace" ||
        resolved.kind === "space")
    ) {
      return null;
    }
    if (resolved.kind === "char" && (bits === 0 || bits === 1)) {
      return null;
    }
  }

  if (
    resolved.kind === "char" &&
    options.isMac &&
    !options.macOptionIsMeta &&
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !reportAllKeys
  ) {
    return null;
  }

  let baseCp: number;
  let shiftedCp: number | null = null;
  let baseLayoutCp: number | null = null;
  let associatedCp: number | null = null;

  if (resolved.kind === "enter") {
    baseCp = 13;
  } else if (resolved.kind === "tab") {
    baseCp = 9;
  } else if (resolved.kind === "backspace") {
    baseCp = 127;
  } else if (resolved.kind === "escape") {
    baseCp = 27;
  } else if (resolved.kind === "space") {
    baseCp = 32;
    if (
      reportText &&
      eventType === "keydown" &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
    ) {
      associatedCp = 32;
    }
  } else {
    baseCp = resolved.unshifted.codePointAt(0) ?? 0;
    if (baseCp === 0) {
      return null;
    }
    if (event.shiftKey && resolved.shifted !== resolved.unshifted) {
      shiftedCp = resolved.shifted.codePointAt(0) ?? null;
    }
    // R4-M7: Emit optional `:base-layout-key` (physical US key codepoint) when
    // keyboard layout key differs from physical US code and `(flags & 4)` is active!
    if (resolved.baseUsChar) {
      const usCp = resolved.baseUsChar.codePointAt(0) ?? 0;
      if (usCp > 0 && usCp !== baseCp) {
        baseLayoutCp = usCp;
      }
    }
    if (
      reportText &&
      eventType === "keydown" &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
    ) {
      const ch = event.shiftKey ? resolved.shifted : resolved.unshifted;
      associatedCp = ch.codePointAt(0) ?? null;
    }
  }

  let keyField = `${baseCp}`;
  if (reportAlternates) {
    const hasShifted = shiftedCp !== null && shiftedCp !== baseCp;
    const hasBaseLayout = baseLayoutCp !== null && baseLayoutCp !== baseCp;
    if (hasShifted && hasBaseLayout) {
      keyField = `${baseCp}:${shiftedCp}:${baseLayoutCp}`;
    } else if (hasShifted) {
      keyField = `${baseCp}:${shiftedCp}`;
    } else if (hasBaseLayout) {
      keyField = `${baseCp}::${baseLayoutCp}`;
    }
  }

  const textSuffix = associatedCp !== null ? `;${associatedCp}` : "";

  if (bits === 0 && !eventSuffix && !textSuffix) {
    return `\x1b[${keyField}u`;
  }
  return `\x1b[${keyField};${modParam}${eventSuffix}${textSuffix}u`;
}

function encodeLegacyFunctionalKey(
  resolved: ResolvedKey,
  event: TerminalKeyEventLike,
  modeState: TerminalModeState,
  options: EncodeTerminalKeyOptions,
): string | null {
  const bits = computeModifierBits(event);
  const modParam = 1 + bits;

  if (resolved.kind === "cursor") {
    if (bits === 0) {
      return modeState.applicationCursorKeys
        ? `\x1bO${resolved.final}`
        : `\x1b[${resolved.final}`;
    }
    if (
      options.isMac &&
      options.macOptionIsMeta &&
      event.altKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.metaKey
    ) {
      if (resolved.name === "ArrowLeft") {
        return "\x1bb";
      }
      if (resolved.name === "ArrowRight") {
        return "\x1bf";
      }
    }
    return `\x1b[1;${modParam}${resolved.final}`;
  }

  if (resolved.kind === "f1_4") {
    if (bits === 0) {
      return `\x1bO${resolved.final}`;
    }
    return `\x1b[1;${modParam}${resolved.final}`;
  }

  if (resolved.kind === "tilde") {
    if (bits === 0) {
      return `\x1b[${resolved.num}~`;
    }
    return `\x1b[${resolved.num};${modParam}~`;
  }

  if (resolved.kind === "keypad_nav") {
    if (resolved.legacyCursorFinal) {
      return encodeLegacyFunctionalKey(
        { kind: "cursor", name: resolved.legacyName, final: resolved.legacyCursorFinal },
        event,
        modeState,
        options,
      );
    }
    if (resolved.legacyTildeNum !== undefined) {
      return encodeLegacyFunctionalKey(
        { kind: "tilde", name: resolved.legacyName, num: resolved.legacyTildeNum },
        event,
        modeState,
        options,
      );
    }
    return null;
  }

  return null;
}

function encodeModifyOtherKeys(
  resolved: ResolvedKey,
  event: TerminalKeyEventLike,
  modeState: TerminalModeState,
  level: 1 | 2,
  options: EncodeTerminalKeyOptions,
): string | null {
  if (resolved.kind === "modifier") {
    return null;
  }
  if (resolved.kind === "keypad") {
    if (resolved.codePoint === 57414) {
      // NumpadEnter behaves like Enter in modifyOtherKeys
      const bits = computeModifierBits(event);
      return bits === 0 ? null : `\x1b[27;${1 + bits};13~`;
    }
    return null;
  }

  const functional = encodeLegacyFunctionalKey(
    resolved,
    event,
    modeState,
    options,
  );
  if (functional !== null) {
    return functional;
  }

  const bits = computeModifierBits(event);
  if (bits === 0) {
    return null;
  }
  const modParam = 1 + bits;

  if (resolved.kind === "enter") {
    return `\x1b[27;${modParam};13~`;
  }
  if (resolved.kind === "tab") {
    if (level === 1 && bits === 1) {
      return "\x1b[Z";
    }
    return `\x1b[27;${modParam};9~`;
  }
  if (resolved.kind === "backspace") {
    return `\x1b[27;${modParam};127~`;
  }
  if (resolved.kind === "escape") {
    return `\x1b[27;${modParam};27~`;
  }
  if (resolved.kind === "space") {
    if (level === 2 || event.shiftKey || event.altKey) {
      return `\x1b[27;${modParam};32~`;
    }
    return "\x00";
  }

  if (resolved.kind === "char") {
    if (bits === 1) {
      return null;
    }
    if (
      options.isMac &&
      !options.macOptionIsMeta &&
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      return null;
    }

    const ch = event.shiftKey ? resolved.shifted : resolved.unshifted;
    const codePoint = ch.codePointAt(0) ?? 0;
    if (codePoint === 0) {
      return null;
    }

    if (level === 2) {
      return `\x1b[27;${modParam};${codePoint}~`;
    }

    const isLetter = resolved.unshifted >= "a" && resolved.unshifted <= "z";
    if (event.ctrlKey && event.shiftKey && isLetter) {
      return `\x1b[27;${modParam};${codePoint}~`;
    }
    if (event.ctrlKey) {
      const legacyCtrl = encodeLegacyCtrlByte(resolved, event.shiftKey);
      if (legacyCtrl === null) {
        return `\x1b[27;${modParam};${codePoint}~`;
      }
      return event.altKey ? `\x1b${legacyCtrl}` : legacyCtrl;
    }
    if (event.altKey && !event.metaKey) {
      return `\x1b${ch}`;
    }
    return `\x1b[27;${modParam};${codePoint}~`;
  }

  return null;
}

function encodeLegacyKey(
  resolved: ResolvedKey,
  event: TerminalKeyEventLike,
  modeState: TerminalModeState,
  options: EncodeTerminalKeyOptions,
): string | null {
  if (resolved.kind === "modifier") {
    return null;
  }
  if (resolved.kind === "keypad") {
    if (resolved.codePoint === 57414) {
      // NumpadEnter behaves like Enter in legacy mode
      return encodeLegacyKey({ kind: "enter" }, event, modeState, options);
    }
    return null;
  }

  const functional = encodeLegacyFunctionalKey(
    resolved,
    event,
    modeState,
    options,
  );
  if (functional !== null) {
    return functional;
  }

  const bits = computeModifierBits(event);
  const modParam = 1 + bits;

  if (resolved.kind === "enter") {
    if (bits === 0) {
      return null;
    }
    if (
      (event.shiftKey || event.altKey) &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      return "\x1b\r";
    }
    return `\x1b[27;${modParam};13~`;
  }

  if (resolved.kind === "tab") {
    if (bits === 0) {
      return null;
    }
    if (bits === 1) {
      return "\x1b[Z";
    }
    if (event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey) {
      return "\x1b\t";
    }
    return `\x1b[27;${modParam};9~`;
  }

  if (resolved.kind === "backspace") {
    if (bits === 0) {
      return null;
    }
    if (event.ctrlKey && event.altKey && !event.metaKey) {
      return "\x1b\x08";
    }
    if (event.ctrlKey && !event.altKey && !event.metaKey) {
      return "\x08";
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      return "\x1b\x7f";
    }
    return `\x1b[27;${modParam};127~`;
  }

  if (resolved.kind === "escape") {
    if (bits === 0) {
      return null;
    }
    if (event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey) {
      return "\x1b\x1b";
    }
    return `\x1b[27;${modParam};27~`;
  }

  if (resolved.kind === "space") {
    if (event.ctrlKey && event.altKey && !event.metaKey) {
      return "\x1b\x00";
    }
    if (event.ctrlKey && !event.altKey && !event.metaKey) {
      return "\x00";
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      if (!options.isMac || options.macOptionIsMeta) {
        return "\x1b ";
      }
    }
    return null;
  }

  if (resolved.kind === "char") {
    if (!event.ctrlKey && !event.altKey && !event.metaKey) {
      return null;
    }
    if (event.metaKey) {
      return null;
    }

    if (event.ctrlKey) {
      const isLetter = resolved.unshifted >= "a" && resolved.unshifted <= "z";
      if (event.shiftKey && !event.altKey && isLetter) {
        const upperCp = resolved.shifted.codePointAt(0)!;
        return `\x1b[27;6;${upperCp}~`;
      }
      const ctrlByte = encodeLegacyCtrlByte(resolved, event.shiftKey);
      if (ctrlByte !== null) {
        return event.altKey ? `\x1b${ctrlByte}` : ctrlByte;
      }
      const ch = event.shiftKey ? resolved.shifted : resolved.unshifted;
      const cp = ch.codePointAt(0) ?? 0;
      if (cp > 0) {
        return `\x1b[27;${modParam};${cp}~`;
      }
      return null;
    }

    if (event.altKey) {
      if (options.isMac && !options.macOptionIsMeta) {
        return null;
      }
      const ch = event.shiftKey ? resolved.shifted : resolved.unshifted;
      return `\x1b${ch}`;
    }
  }

  return null;
}

/**
 * Universal 3-mode terminal keyboard encoder:
 * - Returns `null` for IME composition (`isComposing || keyCode === 229`),
 *   AltGr international layout composition (`R4-M7`), modifier-only presses
 *   (unless Kitty `flags & 8`), and unmodified printable text (leaving typing
 *   & CJK IME cleanly to the browser's `imeInput`).
 */
export function encodeTerminalKeyEvent(
  event: TerminalKeyEventLike,
  modeState: TerminalModeState,
  options: EncodeTerminalKeyOptions,
): string | null {
  if (isImeCompositionKeyEvent(event, options)) {
    return null;
  }
  if (isAltGrLayoutComposition(event, options.isMac)) {
    return null;
  }

  const resolved = resolvePhysicalKey(event, options.isMac);
  if (!resolved) {
    return null;
  }

  const kittyFlags = getActiveKittyKeyboardFlags(modeState);
  if (kittyFlags > 0) {
    return encodeKittyKey(resolved, event, modeState, kittyFlags, options);
  }

  if ((options.eventType ?? "keydown") === "keyup") {
    return null;
  }

  if (modeState.modifyOtherKeys === 1 || modeState.modifyOtherKeys === 2) {
    return encodeModifyOtherKeys(
      resolved,
      event,
      modeState,
      modeState.modifyOtherKeys,
      options,
    );
  }

  return encodeLegacyKey(resolved, event, modeState, options);
}
