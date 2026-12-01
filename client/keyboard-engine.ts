/**
 * Universal Protocol-Level Terminal Keyboard Engine (zero DOM, zero `node:*`).
 *
 * Implements all three standard terminal keyboard protocols directly from
 * physical key events (`event.code`-first so macOS Option dead keys and
 * Alt-mutated characters never drop) and PTY output mode tracking:
 * 1. Kitty Keyboard Protocol (`CSI > flags u`, `CSI < n u`, `CSI = flags ; mode u`,
 *    flags 1/2/4/8/16, `keyup` release reporting when `flags & 2`).
 * 2. xterm `modifyOtherKeys` (`CSI > 4 ; 0/1/2 m`, live `CSI ? 4 m` query reply).
 * 3. Complete xterm Legacy Mode (full `Ctrl` table, `Ctrl+Alt`, `Alt`/`Option`
 *    meta, `DECCKM` `CSI ? 1 h/l`, modified Enter/Tab/Backspace/Escape/Nav/F1-F12).
 */

export type ModifyOtherKeysLevel = 0 | 1 | 2;

export interface TerminalModeState {
  readonly kittyStack: readonly number[];
  readonly kittyFlagsStack: readonly number[];
  readonly bracketedPaste: boolean;
  readonly modifyOtherKeys: ModifyOtherKeysLevel;
  readonly applicationCursorKeys: boolean;
  readonly pendingSeq: string;
}

export const INITIAL_TERMINAL_MODE_STATE: TerminalModeState = {
  kittyStack: [],
  kittyFlagsStack: [],
  bracketedPaste: false,
  modifyOtherKeys: 0,
  applicationCursorKeys: false,
  pendingSeq: "",
};

export interface TerminalKeyEventLike {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly key: string;
  readonly code: string;
  readonly keyCode?: number;
  readonly isComposing?: boolean;
  readonly repeat?: boolean;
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
const MAX_PENDING_SEQ_LEN = 64;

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
 * Tracks Kitty keyboard stack (`CSI > / < / = u`), xterm `modifyOtherKeys`
 * (`CSI > 4 ; 0/1/2 m` + `CSI ? 4 m` queries), `DECCKM` (`CSI ? 1 h/l`),
 * bracketed paste (`CSI ? 2004 h/l`), and RIS (`ESC c`) across arbitrary
 * chunk splits using a bounded trailing incomplete-sequence carry buffer.
 */
export function updateTerminalModeStateWithReplies(
  prev: TerminalModeState,
  chunk: string,
): TerminalModeUpdateResult {
  if (!chunk) {
    return { state: prev, replies: [] };
  }
  const text = prev.pendingSeq ? `${prev.pendingSeq}${chunk}` : chunk;
  let stack = [...prev.kittyStack];
  let bracketedPaste = prev.bracketedPaste;
  let modifyOtherKeys: ModifyOtherKeysLevel = prev.modifyOtherKeys;
  let applicationCursorKeys = prev.applicationCursorKeys;
  let pendingSeq = "";
  const replies: string[] = [];

  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch !== 0x1b) {
      i += 1;
      continue;
    }
    if (i + 1 >= len) {
      pendingSeq = "\x1b";
      break;
    }
    const next = text.charCodeAt(i + 1);
    if (next === 0x63) {
      // ESC c (RIS full terminal reset)
      stack = [];
      bracketedPaste = false;
      modifyOtherKeys = 0;
      applicationCursorKeys = false;
      i += 2;
      continue;
    }
    if (next !== 0x5b) {
      // Not CSI ('[')
      i += 2;
      continue;
    }

    // Scan CSI parameters/intermediates until final byte 0x40..0x7E
    let j = i + 2;
    let foundFinal = false;
    while (j < len) {
      const code = text.charCodeAt(j);
      if (code >= 0x40 && code <= 0x7e) {
        foundFinal = true;
        break;
      }
      // Valid CSI parameter/intermediate bytes are 0x20..0x3F
      if (code < 0x20 || code > 0x3f) {
        break;
      }
      j += 1;
    }

    if (!foundFinal) {
      if (j >= len && len - i <= MAX_PENDING_SEQ_LEN) {
        pendingSeq = text.slice(i);
        break;
      }
      // Malformed / oversized CSI — skip ESC [ and continue
      i += 2;
      continue;
    }

    const body = text.slice(i + 2, j);
    const finalChar = text.charAt(j);
    i = j + 1;

    if (finalChar === "u") {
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
    } else if (finalChar === "m") {
      if (body.startsWith(">")) {
        const parts = body.slice(1).split(";");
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
      } else if (body.startsWith("?")) {
        const parts = body.slice(1).split(";");
        const key = parseOptionalNonNegInt(parts[0]);
        if (key === 4) {
          replies.push(`\x1b[>4;${modifyOtherKeys}m`);
        }
      }
    } else if (
      (finalChar === "h" || finalChar === "l") &&
      body.startsWith("?")
    ) {
      const enabled = finalChar === "h";
      const params = body.slice(1).split(";");
      for (const p of params) {
        const num = parseOptionalNonNegInt(p);
        if (num === 2004) {
          bracketedPaste = enabled;
        } else if (num === 1) {
          applicationCursorKeys = enabled;
        }
      }
    }
  }

  return {
    state: {
      kittyStack: stack,
      kittyFlagsStack: stack,
      bracketedPaste,
      modifyOtherKeys,
      applicationCursorKeys,
      pendingSeq,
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
      readonly code: string;
    };

function resolvePhysicalKey(event: TerminalKeyEventLike): ResolvedKey | null {
  const key = event.key ?? "";
  const code = event.code ?? "";

  if (MODIFIER_ONLY_KEYS.has(key)) {
    return null;
  }

  if (key === "Enter" || code === "Enter" || code === "NumpadEnter") {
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

  // Resolve physical key via `event.code` FIRST whenever Alt/Ctrl/Meta is held
  // or `event.key` was mutated to `"Dead"` / non-ASCII Option composition!
  const codePair = CODE_TO_ASCII_PAIR[code];
  if (codePair) {
    return {
      kind: "char",
      unshifted: codePair[0],
      shifted: codePair[1],
      code,
    };
  }

  // Fallback for non-US / numpad single-character printable keys
  if (key.length === 1 && key !== " ") {
    const lower = key.toLowerCase();
    const upper = key.toUpperCase();
    return {
      kind: "char",
      unshifted: event.shiftKey && lower !== upper ? lower : key,
      shifted: event.shiftKey ? key : upper,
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

  // Letters A..Z -> 0x01..0x1A
  if (base >= "a" && base <= "z") {
    return String.fromCharCode(base.charCodeAt(0) - 0x60);
  }
  // Standard xterm/ASCII control punctuation & digit aliases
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

  // Functional cursor/Home/End keys: CSI 1 ; mod[:type] A..F
  if (resolved.kind === "cursor") {
    if (bits === 0 && !eventSuffix && !reportAllKeys) {
      return modeState.applicationCursorKeys
        ? `\x1bO${resolved.final}`
        : `\x1b[${resolved.final}`;
    }
    return `\x1b[1;${modParam}${eventSuffix}${resolved.final}`;
  }

  // F1..F4: CSI 1 ; mod[:type] P..S
  if (resolved.kind === "f1_4") {
    if (bits === 0 && !eventSuffix && !reportAllKeys) {
      return `\x1bO${resolved.final}`;
    }
    return `\x1b[1;${modParam}${eventSuffix}${resolved.final}`;
  }

  // Insert/Delete/PgUp/PgDn/F5..F12: CSI num ; mod[:type] ~
  if (resolved.kind === "tilde") {
    if (bits === 0 && !eventSuffix) {
      return `\x1b[${resolved.num}~`;
    }
    return `\x1b[${resolved.num};${modParam}${eventSuffix}~`;
  }

  // Unmodified Enter/Tab/Backspace/Space/printable when !(flags & 8) and no eventSuffix:
  // let normal typing / IME / legacy Enter/Tab flow cleanly!
  if (eventType === "keydown" && !eventSuffix && !reportAllKeys) {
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

  // On macOS with macOptionIsMeta === false, Alt-only printable keys should
  // produce native OS accented/symbol text rather than Meta CSI u!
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
    if (reportText && eventType === "keydown" && !event.ctrlKey && !event.altKey && !event.metaKey) {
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

  const keyField =
    reportAlternates && shiftedCp !== null && shiftedCp !== baseCp
      ? `${baseCp}:${shiftedCp}`
      : `${baseCp}`;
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
    // Preserve macOS Option+Left/Right readline word motion (\x1bb / \x1bf) in legacy mode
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

  return null;
}

function encodeModifyOtherKeys(
  resolved: ResolvedKey,
  event: TerminalKeyEventLike,
  modeState: TerminalModeState,
  level: 1 | 2,
  options: EncodeTerminalKeyOptions,
): string | null {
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
    // Level 1 bare Ctrl+Space stays legacy NUL (\x00)
    return "\x00";
  }

  if (resolved.kind === "char") {
    // Plain Shift+<printable> produces normal shifted character via IME/typing!
    if (bits === 1) {
      return null;
    }
    // On macOS with macOptionIsMeta === false, Alt-only printable stays native OS text.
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

    // Level 1: encode Ctrl+Shift+<letter>, Ctrl+<non-legacy punctuation/digits>,
    // and multi-modifier combos that lack unambiguous legacy representations.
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
    // Level 1 Alt+<char> falls through to standard ESC+<char> meta!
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
    // Shift+Enter or Alt+Enter -> ESC CR (Claude Code / Codex / agy / zsh multiline newline!)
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

  // Printable char with Ctrl / Alt / Ctrl+Alt
  if (resolved.kind === "char") {
    if (!event.ctrlKey && !event.altKey && !event.metaKey) {
      return null;
    }
    if (event.metaKey) {
      return null;
    }

    if (event.ctrlKey) {
      const isLetter = resolved.unshifted >= "a" && resolved.unshifted <= "z";
      // Ctrl+Shift+<letter> (non-chrome, e.g. Ctrl+Shift+Z/P/G) -> CSI 27;6;upper~
      // so modern TUIs distinguish it from bare Ctrl+<letter> even in legacy mode!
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

    // Alt/Option+<printable> (Windows/Linux always; macOS when macOptionIsMeta is true)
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
 *   modifier-only presses, and unmodified printable text (leaving typing &
 *   CJK IME cleanly to the browser's `imeInput`).
 * - Otherwise produces the exact spec-compliant VT sequence for Mode A (Kitty
 *   Keyboard Protocol), Mode B (xterm `modifyOtherKeys` 1/2), or Mode C
 *   (Complete xterm Legacy Mode).
 */
export function encodeTerminalKeyEvent(
  event: TerminalKeyEventLike,
  modeState: TerminalModeState,
  options: EncodeTerminalKeyOptions,
): string | null {
  if (event.isComposing || event.keyCode === 229) {
    return null;
  }
  const resolved = resolvePhysicalKey(event);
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
