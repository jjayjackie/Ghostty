import { describe, expect, it } from "vitest";
import {
  encodeTerminalKeyEvent,
  getActiveKittyKeyboardFlags,
  INITIAL_TERMINAL_MODE_STATE,
  isAltGrLayoutComposition,
  isImeCompositionKeyEvent,
  isKittyKeyboardProtocolActive,
  updateTerminalModeState,
  updateTerminalModeStateWithReplies,
  type EncodeTerminalKeyOptions,
  type TerminalKeyEventLike,
  type TerminalModeState,
} from "../client/keyboard-engine";

function keyEvt(
  overrides: Partial<TerminalKeyEventLike>,
): TerminalKeyEventLike {
  return {
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    key: "",
    code: "",
    isComposing: false,
    repeat: false,
    ...overrides,
  };
}

const MAC_OPTS: EncodeTerminalKeyOptions = {
  isMac: true,
  macOptionIsMeta: true,
  eventType: "keydown",
};

const WIN_OPTS: EncodeTerminalKeyOptions = {
  isMac: false,
  macOptionIsMeta: false,
  eventType: "keydown",
};

describe("Universal Terminal Keyboard Engine (client/keyboard-engine.ts)", () => {
  it("tracks Kitty stack, modifyOtherKeys, DECCKM, bracketed paste, split CSI chunks, live CSI ? 4 m replies, and RIS reset", () => {
    let state: TerminalModeState = INITIAL_TERMINAL_MODE_STATE;

    // 1. Live CSI ? 4 m query replies with current modifyOtherKeys level (0)
    let upd = updateTerminalModeStateWithReplies(state, "prompt\x1b[?4m");
    state = upd.state;
    expect(upd.replies).toEqual(["\x1b[>4;0m"]);
    expect(state.modifyOtherKeys).toBe(0);

    // 2. Split-chunk modifyOtherKeys=2 (\x1b[>4; + 2m) + split CSI ? 4 m query
    upd = updateTerminalModeStateWithReplies(state, "\x1b[>4;");
    state = upd.state;
    expect(state.modifyOtherKeys).toBe(0);
    upd = updateTerminalModeStateWithReplies(state, "2m\x1b[?4");
    state = upd.state;
    expect(state.modifyOtherKeys).toBe(2);
    expect(upd.replies).toEqual([]);
    upd = updateTerminalModeStateWithReplies(state, "m");
    state = upd.state;
    expect(upd.replies).toEqual(["\x1b[>4;2m"]);

    // 3. modifyOtherKeys=1 and reset (\x1b[>4m)
    state = updateTerminalModeState(state, "\x1b[>4;1m");
    expect(state.modifyOtherKeys).toBe(1);
    state = updateTerminalModeState(state, "\x1b[>4m");
    expect(state.modifyOtherKeys).toBe(0);

    // 4. Combined DEC private modes (?1;2004h) -> DECCKM + bracketed paste
    state = updateTerminalModeState(state, "\x1b[?1;2004h");
    expect(state.applicationCursorKeys).toBe(true);
    expect(state.bracketedPaste).toBe(true);
    state = updateTerminalModeState(state, "\x1b[?1l");
    expect(state.applicationCursorKeys).toBe(false);
    expect(state.bracketedPaste).toBe(true);

    // 5. Kitty keyboard stack push / pop / set (modes 1, 2, 3) + cap at 32
    state = updateTerminalModeState(state, "\x1b[>1u\x1b[>5u");
    expect(state.kittyStack).toEqual([1, 5]);
    expect(state.kittyFlagsStack).toEqual([1, 5]);
    expect(getActiveKittyKeyboardFlags(state)).toBe(5);
    expect(isKittyKeyboardProtocolActive(state)).toBe(true);

    state = updateTerminalModeState(state, "\x1b[<1u");
    expect(getActiveKittyKeyboardFlags(state)).toBe(1);
    state = updateTerminalModeState(state, "\x1b[=2;2u");
    expect(getActiveKittyKeyboardFlags(state)).toBe(3);
    state = updateTerminalModeState(state, "\x1b[=1;3u");
    expect(getActiveKittyKeyboardFlags(state)).toBe(2);

    // 6. RIS (\x1bc) resets all 4 modes cleanly
    state = updateTerminalModeState(state, "\x1b[>4;2m\x1b[?1h\x1bc");
    expect(state.kittyStack).toEqual([]);
    expect(state.modifyOtherKeys).toBe(0);
    expect(state.applicationCursorKeys).toBe(false);
    expect(state.bracketedPaste).toBe(false);
  });

  it("Mode A (Kitty Keyboard Protocol): encodes CSI u flags 1/2/4/8/16, macOS Option dead keys, keyup releases, and respects IME/unmodified typing", () => {
    const kitty1 = updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, "\x1b[>1u");

    // Unmodified printable & Enter/Tab/Backspace pass through when !(flags & 8)
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: "a", code: "KeyA" }), kitty1, MAC_OPTS),
    ).toBeNull();
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "A", code: "KeyA", shiftKey: true }),
        kitty1,
        MAC_OPTS,
      ),
    ).toBeNull();
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: "Enter", code: "Enter" }), kitty1, MAC_OPTS),
    ).toBeNull();

    // Disambiguated modified keys + Escape + macOS Option mutated/Dead keys
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Enter", code: "Enter", shiftKey: true }),
        kitty1,
        MAC_OPTS,
      ),
    ).toBe("\x1b[13;2u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Enter", code: "Enter", ctrlKey: true }),
        kitty1,
        WIN_OPTS,
      ),
    ).toBe("\x1b[13;5u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "µ", code: "KeyM", altKey: true }),
        kitty1,
        MAC_OPTS,
      ),
    ).toBe("\x1b[109;3u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Dead", code: "KeyE", altKey: true }),
        kitty1,
        MAC_OPTS,
      ),
    ).toBe("\x1b[101;3u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "P", code: "KeyP", ctrlKey: true, shiftKey: true }),
        kitty1,
        WIN_OPTS,
      ),
    ).toBe("\x1b[112;6u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "/", code: "Slash", ctrlKey: true }),
        kitty1,
        WIN_OPTS,
      ),
    ).toBe("\x1b[47;5u");
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: "Escape", code: "Escape" }), kitty1, WIN_OPTS),
    ).toBe("\x1b[27u");

    // keyup ignored when !(flags & 2)
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "m", code: "KeyM", altKey: true }),
        kitty1,
        { ...WIN_OPTS, eventType: "keyup" },
      ),
    ).toBeNull();

    // Flags 2 (report events): repeat -> :2, keyup -> :3
    const kitty3 = updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, "\x1b[>3u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "m", code: "KeyM", altKey: true, repeat: true }),
        kitty3,
        WIN_OPTS,
      ),
    ).toBe("\x1b[109;3:2u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "m", code: "KeyM", altKey: true }),
        kitty3,
        { ...WIN_OPTS, eventType: "keyup" },
      ),
    ).toBe("\x1b[109;3:3u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "ArrowRight", code: "ArrowRight", ctrlKey: true }),
        kitty3,
        { ...WIN_OPTS, eventType: "keyup" },
      ),
    ).toBe("\x1b[1;5:3C");

    // Flags 4 (alternate keys): shifted codepoint included
    const kitty5 = updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, "\x1b[>5u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "P", code: "KeyP", ctrlKey: true, shiftKey: true }),
        kitty5,
        WIN_OPTS,
      ),
    ).toBe("\x1b[112:80;6u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "_", code: "Minus", ctrlKey: true, shiftKey: true }),
        kitty5,
        WIN_OPTS,
      ),
    ).toBe("\x1b[45:95;6u");

    // Flags 8 (report all keys) + Flags 16 (associated text)
    const kitty8 = updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, "\x1b[>8u");
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: "a", code: "KeyA" }), kitty8, WIN_OPTS),
    ).toBe("\x1b[97u");
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: "Enter", code: "Enter" }), kitty8, WIN_OPTS),
    ).toBe("\x1b[13u");

    const kitty24 = updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, "\x1b[>24u");
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: "a", code: "KeyA" }), kitty24, WIN_OPTS),
    ).toBe("\x1b[97;1;97u");
  });

  it("Mode B (xterm modifyOtherKeys levels 1 & 2): encodes modified Enter/Tab/Backspace/punctuation/Ctrl+Shift cleanly", () => {
    const mok1 = updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, "\x1b[>4;1m");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Enter", code: "Enter", shiftKey: true }),
        mok1,
        WIN_OPTS,
      ),
    ).toBe("\x1b[27;2;13~");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Enter", code: "Enter", ctrlKey: true }),
        mok1,
        WIN_OPTS,
      ),
    ).toBe("\x1b[27;5;13~");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Tab", code: "Tab", shiftKey: true }),
        mok1,
        WIN_OPTS,
      ),
    ).toBe("\x1b[Z");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Tab", code: "Tab", ctrlKey: true }),
        mok1,
        WIN_OPTS,
      ),
    ).toBe("\x1b[27;5;9~");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "P", code: "KeyP", ctrlKey: true, shiftKey: true }),
        mok1,
        WIN_OPTS,
      ),
    ).toBe("\x1b[27;6;80~");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: ".", code: "Period", ctrlKey: true }),
        mok1,
        WIN_OPTS,
      ),
    ).toBe("\x1b[27;5;46~");
    // Level 1 keeps legacy Ctrl+C (\x03) and Alt+M (\x1bm)
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "c", code: "KeyC", ctrlKey: true }),
        mok1,
        WIN_OPTS,
      ),
    ).toBe("\x03");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "µ", code: "KeyM", altKey: true }),
        mok1,
        MAC_OPTS,
      ),
    ).toBe("\x1bm");

    // Level 2 encodes ALL modified printables as CSI 27;mod;code~ while keeping Shift+A normal typing
    const mok2 = updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, "\x1b[>4;2m");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "c", code: "KeyC", ctrlKey: true }),
        mok2,
        WIN_OPTS,
      ),
    ).toBe("\x1b[27;5;99~");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "µ", code: "KeyM", altKey: true }),
        mok2,
        MAC_OPTS,
      ),
    ).toBe("\x1b[27;3;109~");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Tab", code: "Tab", shiftKey: true }),
        mok2,
        WIN_OPTS,
      ),
    ).toBe("\x1b[27;2;9~");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "A", code: "KeyA", shiftKey: true }),
        mok2,
        WIN_OPTS,
      ),
    ).toBeNull();
  });

  it("Mode C (Complete xterm Legacy Mode): full Ctrl table, Ctrl+Alt, Alt/Option dead keys, DECCKM, modified nav/F1-F12, and IME bypass", () => {
    const legacy = INITIAL_TERMINAL_MODE_STATE;

    // Full Ctrl table
    expect(encodeTerminalKeyEvent(keyEvt({ key: "a", code: "KeyA", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x01");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "z", code: "KeyZ", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x1a");
    expect(encodeTerminalKeyEvent(keyEvt({ key: " ", code: "Space", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x00");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "2", code: "Digit2", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x00");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "[", code: "BracketLeft", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x1b");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "\\", code: "Backslash", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x1c");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "]", code: "BracketRight", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x1d");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "^", code: "Digit6", ctrlKey: true, shiftKey: true }), legacy, WIN_OPTS)).toBe("\x1e");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "/", code: "Slash", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x1f");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "-", code: "Minus", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x1f");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "_", code: "Minus", ctrlKey: true, shiftKey: true }), legacy, WIN_OPTS)).toBe("\x1f");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "8", code: "Digit8", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x7f");

    // Ctrl+Alt+<key> including macOS mutated/Dead keys
    expect(encodeTerminalKeyEvent(keyEvt({ key: "µ", code: "KeyM", ctrlKey: true, altKey: true }), legacy, MAC_OPTS)).toBe("\x1b\x0d");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Dead", code: "KeyE", ctrlKey: true, altKey: true }), legacy, MAC_OPTS)).toBe("\x1b\x05");

    // Ctrl+Shift+<letter> -> CSI 27;6;upper~
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Z", code: "KeyZ", ctrlKey: true, shiftKey: true }), legacy, WIN_OPTS)).toBe("\x1b[27;6;90~");

    // Alt/Option+<printable> (Windows always; macOS when macOptionIsMeta=true, including dead keys!)
    expect(encodeTerminalKeyEvent(keyEvt({ key: "m", code: "KeyM", altKey: true }), legacy, WIN_OPTS)).toBe("\x1bm");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "t", code: "KeyT", altKey: true }), legacy, WIN_OPTS)).toBe("\x1bt");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "p", code: "KeyP", altKey: true }), legacy, WIN_OPTS)).toBe("\x1bp");
    expect(encodeTerminalKeyEvent(keyEvt({ key: ".", code: "Period", altKey: true }), legacy, WIN_OPTS)).toBe("\x1b.");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Dead", code: "KeyE", altKey: true }), legacy, MAC_OPTS)).toBe("\x1be");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Dead", code: "KeyU", altKey: true }), legacy, MAC_OPTS)).toBe("\x1bu");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Π", code: "KeyP", altKey: true, shiftKey: true }), legacy, MAC_OPTS)).toBe("\x1bP");
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: "µ", code: "KeyM", altKey: true }), legacy, {
        ...MAC_OPTS,
        macOptionIsMeta: false,
      }),
    ).toBeNull();

    // Modified Enter / Tab / Backspace / Escape
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Enter", code: "Enter", shiftKey: true }), legacy, WIN_OPTS)).toBe("\x1b\r");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Enter", code: "Enter", altKey: true }), legacy, WIN_OPTS)).toBe("\x1b\r");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Enter", code: "Enter", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x1b[27;5;13~");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Tab", code: "Tab", shiftKey: true }), legacy, WIN_OPTS)).toBe("\x1b[Z");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Tab", code: "Tab", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x1b[27;5;9~");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true }), legacy, WIN_OPTS)).toBe("\x1b[27;6;9~");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Backspace", code: "Backspace", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x08");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Backspace", code: "Backspace", altKey: true }), legacy, WIN_OPTS)).toBe("\x1b\x7f");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Escape", code: "Escape", altKey: true }), legacy, WIN_OPTS)).toBe("\x1b\x1b");

    // DECCKM arrows & Home/End + Ctrl+ArrowLeft/Right (standard xterm \x1b[1;5D / C) + macOS Option+Arrow
    const decckm = updateTerminalModeState(legacy, "\x1b[?1h");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "ArrowUp", code: "ArrowUp" }), legacy, WIN_OPTS)).toBe("\x1b[A");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "ArrowUp", code: "ArrowUp" }), decckm, WIN_OPTS)).toBe("\x1bOA");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Home", code: "Home" }), decckm, WIN_OPTS)).toBe("\x1bOH");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "ArrowLeft", code: "ArrowLeft", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x1b[1;5D");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "ArrowRight", code: "ArrowRight", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x1b[1;5C");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "ArrowLeft", code: "ArrowLeft", altKey: true }), legacy, MAC_OPTS)).toBe("\x1bb");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "ArrowRight", code: "ArrowRight", altKey: true }), legacy, MAC_OPTS)).toBe("\x1bf");

    // Insert / Delete / PageUp / PageDown & F1..F12 with modifiers
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Delete", code: "Delete", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x1b[3;5~");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "PageUp", code: "PageUp", shiftKey: true }), legacy, WIN_OPTS)).toBe("\x1b[5;2~");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "F1", code: "F1" }), legacy, WIN_OPTS)).toBe("\x1bOP");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "F1", code: "F1", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x1b[1;5P");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "F5", code: "F5" }), legacy, WIN_OPTS)).toBe("\x1b[15~");
    expect(encodeTerminalKeyEvent(keyEvt({ key: "F12", code: "F12", ctrlKey: true }), legacy, WIN_OPTS)).toBe("\x1b[24;5~");

    // IME composition & modifier-only keys strictly bypassed
    expect(encodeTerminalKeyEvent(keyEvt({ key: "m", code: "KeyM", altKey: true, isComposing: true }), legacy, WIN_OPTS)).toBeNull();
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Process", code: "KeyM", keyCode: 229, altKey: true }), legacy, WIN_OPTS)).toBeNull();
    expect(encodeTerminalKeyEvent(keyEvt({ key: "Shift", code: "ShiftLeft", shiftKey: true }), legacy, WIN_OPTS)).toBeNull();
    expect(encodeTerminalKeyEvent(keyEvt({ key: "a", code: "KeyA" }), legacy, WIN_OPTS)).toBeNull();
  });

  it("R4-M7: allows AltGr / international layout composition to pass through and uses layout event.key + Kitty :base-layout-key when (flags & 4) is active", () => {
    const legacy = INITIAL_TERMINAL_MODE_STATE;
    const kitty1 = updateTerminalModeState(legacy, "\x1b[>1u");
    const kitty5 = updateTerminalModeState(legacy, "\x1b[>5u");

    // 1. Explicit AltGraph modifier state passes through cleanly on Windows/Linux
    const altGraphEvt = keyEvt({
      key: "@",
      code: "KeyQ",
      ctrlKey: true,
      altKey: true,
      getModifierState: (m) => m === "AltGraph",
    });
    expect(isAltGrLayoutComposition(altGraphEvt, false)).toBe(true);
    expect(encodeTerminalKeyEvent(altGraphEvt, legacy, WIN_OPTS)).toBeNull();
    expect(encodeTerminalKeyEvent(altGraphEvt, kitty1, WIN_OPTS)).toBeNull();

    // 2. German AltGr+Q -> '@' and AltGr+E -> '€' (ctrlKey && altKey without getModifierState)
    const germanAt = keyEvt({ key: "@", code: "KeyQ", ctrlKey: true, altKey: true });
    const germanEuro = keyEvt({ key: "€", code: "KeyE", ctrlKey: true, altKey: true });
    expect(isAltGrLayoutComposition(germanAt, false)).toBe(true);
    expect(isAltGrLayoutComposition(germanEuro, false)).toBe(true);
    expect(encodeTerminalKeyEvent(germanAt, legacy, WIN_OPTS)).toBeNull();
    expect(encodeTerminalKeyEvent(germanEuro, kitty5, WIN_OPTS)).toBeNull();

    // Plain US Ctrl+Alt+Q (key matches 'q') is NOT AltGr and still encodes!
    const usCtrlAltQ = keyEvt({ key: "q", code: "KeyQ", ctrlKey: true, altKey: true });
    expect(isAltGrLayoutComposition(usCtrlAltQ, false)).toBe(false);
    expect(encodeTerminalKeyEvent(usCtrlAltQ, legacy, WIN_OPTS)).toBe("\x1b\x11");

    // 3. Non-US AZERTY layout: physical KeyQ produces 'a' -> primary key is 'a' (97),
    // and Kitty flags & 4 emits physical US 'q' (113) as :base-layout-key!
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "a", code: "KeyQ", ctrlKey: true }),
        kitty1,
        WIN_OPTS,
      ),
    ).toBe("\x1b[97;5u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "a", code: "KeyQ", ctrlKey: true }),
        kitty5,
        WIN_OPTS,
      ),
    ).toBe("\x1b[97::113;5u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "A", code: "KeyQ", ctrlKey: true, shiftKey: true }),
        kitty5,
        WIN_OPTS,
      ),
    ).toBe("\x1b[97:65:113;6u");
    // Non-macOS Alt+<layout key> also preserves layout primary key + US base-layout-key
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "a", code: "KeyQ", altKey: true }),
        kitty5,
        WIN_OPTS,
      ),
    ).toBe("\x1b[97::113;3u");
  });

  it("R4-M8 & R4-L2: VT state machine ignores CSI inside OSC/DCS/APC/PM/SOS across splits, keeps separate main/alt Kitty stacks, and resets modifyOtherKeys on CSI > 4 n", () => {
    let state: TerminalModeState = INITIAL_TERMINAL_MODE_STATE;

    // 1. Embedded CSI-like sequences inside OSC (BEL & ST), DCS, APC, PM, SOS MUST be ignored!
    const embeddedStrings = [
      "\x1b]0;Title \x1b[>7u\x1b[?2004h\x1b[>4;2m\x1b[?4m\x07",
      "\x1b]52;c;\x1b[>3u\x1b\\",
      "\x1bP+q\x1b[>5u\x1b[?4m\x1b\\",
      "\x1b_Ga=T;\x1b[>9u\x1b[?2004h\x1b\\",
      "\x1b^PM\x1b[>4;2m\x1b\\",
      "\x1bXSOS\x1b[?1h\x1b\\",
    ];
    for (const seq of embeddedStrings) {
      // Feed byte-by-byte to verify arbitrary chunk split safety
      for (let i = 0; i < seq.length; i += 1) {
        const res = updateTerminalModeStateWithReplies(state, seq[i]!);
        state = res.state;
        expect(res.replies).toEqual([]);
      }
    }
    expect(state.kittyStack).toEqual([]);
    expect(state.bracketedPaste).toBe(false);
    expect(state.modifyOtherKeys).toBe(0);
    expect(state.applicationCursorKeys).toBe(false);
    expect(state.parserState).toBe("ground");

    // 2. Separate main & alt screen Kitty stacks on CSI ? 1049 / 1047 / 47 h/l
    state = updateTerminalModeState(state, "\x1b[>1u");
    expect(state.inAltScreen).toBe(false);
    expect(state.mainKittyStack).toEqual([1]);
    expect(state.altKittyStack).toEqual([]);
    expect(getActiveKittyKeyboardFlags(state)).toBe(1);

    // Enter alt screen -> fresh empty alt stack, main stack preserved
    state = updateTerminalModeState(state, "\x1b[?1049h");
    expect(state.inAltScreen).toBe(true);
    expect(state.altKittyStack).toEqual([]);
    expect(state.mainKittyStack).toEqual([1]);
    expect(getActiveKittyKeyboardFlags(state)).toBe(0);

    // Push Kitty flags inside alt screen
    state = updateTerminalModeState(state, "\x1b[>15u");
    expect(state.altKittyStack).toEqual([15]);
    expect(getActiveKittyKeyboardFlags(state)).toBe(15);

    // Exit alt screen -> alt stack cleared, main stack [1] restored cleanly!
    state = updateTerminalModeState(state, "\x1b[?1049l");
    expect(state.inAltScreen).toBe(false);
    expect(state.altKittyStack).toEqual([]);
    expect(state.mainKittyStack).toEqual([1]);
    expect(getActiveKittyKeyboardFlags(state)).toBe(1);

    // Same isolation for ?1047h/l and ?47h/l
    state = updateTerminalModeState(state, "\x1b[?1047h\x1b[>3u");
    expect(getActiveKittyKeyboardFlags(state)).toBe(3);
    state = updateTerminalModeState(state, "\x1b[?1047l");
    expect(getActiveKittyKeyboardFlags(state)).toBe(1);
    state = updateTerminalModeState(state, "\x1b[?47h\x1b[>7u");
    expect(getActiveKittyKeyboardFlags(state)).toBe(7);
    state = updateTerminalModeState(state, "\x1b[?47l");
    expect(getActiveKittyKeyboardFlags(state)).toBe(1);

    // 3. R4-L2: CSI > 4 n resets modifyOtherKeys back to 0!
    state = updateTerminalModeState(state, "\x1b[>4;2m");
    expect(state.modifyOtherKeys).toBe(2);
    state = updateTerminalModeState(state, "\x1b[>4n");
    expect(state.modifyOtherKeys).toBe(0);
    const queryAfterReset = updateTerminalModeStateWithReplies(state, "\x1b[?4m");
    expect(queryAfterReset.replies).toEqual(["\x1b[>4;0m"]);
  });

  it("R4-M9: encodes Kitty standalone modifier codes when (flags & 8) is active and distinct keypad keycodes", () => {
    const kitty1 = updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, "\x1b[>1u");
    const kitty8 = updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, "\x1b[>8u");
    const kitty10 = updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, "\x1b[>10u");

    // Standalone modifiers are NOT emitted under flags=1, ARE emitted under flags & 8!
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Shift", code: "ShiftLeft", shiftKey: true }),
        kitty1,
        WIN_OPTS,
      ),
    ).toBeNull();
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Shift", code: "ShiftLeft", shiftKey: true }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57441;2u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Control", code: "ControlLeft", ctrlKey: true }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57442;5u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Alt", code: "AltLeft", altKey: true }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57443;3u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Meta", code: "MetaLeft", metaKey: true }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57444;9u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Shift", code: "ShiftRight", shiftKey: true }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57447;2u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Control", code: "ControlRight", ctrlKey: true }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57448;5u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Alt", code: "AltRight", altKey: true }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57449;3u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Meta", code: "MetaRight", metaKey: true }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57450;9u");
    // Standalone modifier release under flags & (8 | 2)
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Shift", code: "ShiftLeft", shiftKey: false }),
        kitty10,
        { ...WIN_OPTS, eventType: "keyup" },
      ),
    ).toBe("\x1b[57441;1:3u");

    // Distinct keypad keycodes in Kitty flags & 8 (and modified Numpad under flags & 1)
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "0", code: "Numpad0" }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57399u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "9", code: "Numpad9" }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57408u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: ".", code: "NumpadDecimal" }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57409u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "/", code: "NumpadDivide" }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57410u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "*", code: "NumpadMultiply" }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57411u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "-", code: "NumpadSubtract" }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57412u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "+", code: "NumpadAdd" }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57413u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Enter", code: "NumpadEnter" }),
        kitty8,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57414u");
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Enter", code: "NumpadEnter", shiftKey: true }),
        kitty1,
        WIN_OPTS,
      ),
    ).toBe("\x1b[57414;2u");
    // Unmodified Numpad5 stays null under flags=1 so normal typing/numlock works
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "5", code: "Numpad5" }),
        kitty1,
        WIN_OPTS,
      ),
    ).toBeNull();
    // Legacy mode Shift+NumpadEnter -> ESC CR just like Shift+Enter
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "Enter", code: "NumpadEnter", shiftKey: true }),
        INITIAL_TERMINAL_MODE_STATE,
        WIN_OPTS,
      ),
    ).toBe("\x1b\r");
  });

  it("R5-M12: AZERTY/QWERTZ/Dvorak left Ctrl+Alt+<letter> is NEVER misclassified as AltGr while explicit AltGraph & non-letter symbols still pass through", () => {
    const legacy = INITIAL_TERMINAL_MODE_STATE;
    const kitty1 = updateTerminalModeState(legacy, "\x1b[>1u");

    // 1. AZERTY left Ctrl+Alt+A (physical KeyQ produces 'a') with getModifierState("AltGraph") === false
    const azertyLeftCtrlAltA = keyEvt({
      key: "a",
      code: "KeyQ",
      ctrlKey: true,
      altKey: true,
      getModifierState: (m) => m !== "AltGraph" && (m === "Control" || m === "Alt"),
    });
    expect(isAltGrLayoutComposition(azertyLeftCtrlAltA, false)).toBe(false);
    expect(encodeTerminalKeyEvent(azertyLeftCtrlAltA, legacy, WIN_OPTS)).toBe("\x1b\x01");
    expect(encodeTerminalKeyEvent(azertyLeftCtrlAltA, kitty1, WIN_OPTS)).toBe("\x1b[97;7u");

    // 2. Even without getModifierState, ASCII letters ('a'..'z', 'A'..'Z') on AZERTY/Dvorak are NOT AltGr!
    const azertyNoModState = keyEvt({
      key: "a",
      code: "KeyQ",
      ctrlKey: true,
      altKey: true,
    });
    expect(isAltGrLayoutComposition(azertyNoModState, false)).toBe(false);
    expect(encodeTerminalKeyEvent(azertyNoModState, legacy, WIN_OPTS)).toBe("\x1b\x01");

    // 3. Explicit getModifierState("AltGraph") === false overrides symbol heuristic too
    const explicitNonAltGrSymbol = keyEvt({
      key: "@",
      code: "KeyQ",
      ctrlKey: true,
      altKey: true,
      getModifierState: () => false,
    });
    expect(isAltGrLayoutComposition(explicitNonAltGrSymbol, false)).toBe(false);

    // 4. Explicit AltGraph, key === "AltGraph", isComposing, and non-ASCII Polish 'ą' without getModifierState -> true!
    expect(
      isAltGrLayoutComposition(
        keyEvt({ key: "AltGraph", code: "AltRight" }),
        false,
      ),
    ).toBe(true);
    expect(
      isAltGrLayoutComposition(
        keyEvt({ key: "ą", code: "KeyA", ctrlKey: true, altKey: true }),
        false,
      ),
    ).toBe(true);
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "ą", code: "KeyA", ctrlKey: true, altKey: true }),
        legacy,
        WIN_OPTS,
      ),
    ).toBeNull();
  });

  it("R5-M13: under Kitty report-event-types (flags & 2) WITHOUT report-all-keys (flags & 8), unmodified printable text & plain Enter/Tab/Space/Numpad stay null on BOTH press AND repeat", () => {
    const kitty3 = updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, "\x1b[>3u");
    const kitty10 = updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, "\x1b[>10u");

    // flags = 3 (disambiguate | report-event-types, NO report-all-keys):
    // Unmodified printable text & Shift+printable stay null on initial press AND repeat!
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: "a", code: "KeyA", repeat: false }), kitty3, WIN_OPTS),
    ).toBeNull();
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: "a", code: "KeyA", repeat: true }), kitty3, WIN_OPTS),
    ).toBeNull();
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "A", code: "KeyA", shiftKey: true, repeat: true }),
        kitty3,
        WIN_OPTS,
      ),
    ).toBeNull();
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: "Enter", code: "Enter", repeat: true }), kitty3, WIN_OPTS),
    ).toBeNull();
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: "Tab", code: "Tab", repeat: true }), kitty3, WIN_OPTS),
    ).toBeNull();
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: "Backspace", code: "Backspace", repeat: true }), kitty3, WIN_OPTS),
    ).toBeNull();
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: " ", code: "Space", repeat: true }), kitty3, WIN_OPTS),
    ).toBeNull();
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: "5", code: "Numpad5", repeat: true }), kitty3, WIN_OPTS),
    ).toBeNull();

    // Modified Ctrl+A still reports :2 repeat and :3 keyup under flags=3!
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "a", code: "KeyA", ctrlKey: true, repeat: true }),
        kitty3,
        WIN_OPTS,
      ),
    ).toBe("\x1b[97;5:2u");

    // flags = 10 (report-event-types | report-all-keys): unmodified 'a' DOES report press & :2 repeat!
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: "a", code: "KeyA", repeat: false }), kitty10, WIN_OPTS),
    ).toBe("\x1b[97u");
    expect(
      encodeTerminalKeyEvent(keyEvt({ key: "a", code: "KeyA", repeat: true }), kitty10, WIN_OPTS),
    ).toBe("\x1b[97;1:2u");
  });

  it("R5-L2: DECSTR (CSI ! p) resets DECCKM, modifyOtherKeys, main/alt Kitty stacks, and bracketed paste; parameterless CSI > m / CSI > 4 m / CSI > n reset modifyOtherKeys", () => {
    let state: TerminalModeState = INITIAL_TERMINAL_MODE_STATE;

    // Arm all keyboard modes across main & alt screens
    state = updateTerminalModeState(
      state,
      "\x1b[>5u\x1b[?1049h\x1b[>15u\x1b[?1;2004h\x1b[>4;2m",
    );
    expect(state.mainKittyStack).toEqual([5]);
    expect(state.altKittyStack).toEqual([15]);
    expect(state.applicationCursorKeys).toBe(true);
    expect(state.bracketedPaste).toBe(true);
    expect(state.modifyOtherKeys).toBe(2);

    // Split DECSTR (\x1b[ + ! + p) resets ALL keyboard modes cleanly!
    state = updateTerminalModeState(state, "\x1b[");
    state = updateTerminalModeState(state, "!");
    state = updateTerminalModeState(state, "p");
    expect(state.mainKittyStack).toEqual([]);
    expect(state.altKittyStack).toEqual([]);
    expect(state.kittyStack).toEqual([]);
    expect(state.applicationCursorKeys).toBe(false);
    expect(state.bracketedPaste).toBe(false);
    expect(state.modifyOtherKeys).toBe(0);

    // Parameterless CSI > m resets modifyOtherKeys, while CSI > 1 m does NOT touch modifyOtherKeys
    state = updateTerminalModeState(state, "\x1b[>4;2m");
    expect(state.modifyOtherKeys).toBe(2);
    state = updateTerminalModeState(state, "\x1b[>1m");
    expect(state.modifyOtherKeys).toBe(2);
    state = updateTerminalModeState(state, "\x1b[>m");
    expect(state.modifyOtherKeys).toBe(0);

    // Parameterless CSI > 4 m and CSI > n also reset modifyOtherKeys
    state = updateTerminalModeState(state, "\x1b[>4;1m");
    expect(state.modifyOtherKeys).toBe(1);
    state = updateTerminalModeState(state, "\x1b[>4m");
    expect(state.modifyOtherKeys).toBe(0);

    state = updateTerminalModeState(state, "\x1b[>4;2m");
    expect(state.modifyOtherKeys).toBe(2);
    state = updateTerminalModeState(state, "\x1b[>n");
    expect(state.modifyOtherKeys).toBe(0);
  });

  it("#420: isImeCompositionKeyEvent & encodeTerminalKeyEvent block Chinese/CJK IME Process/229/Dead events across Kitty flags 1/9/31 while preserving macOS Option+Dead shortcuts", () => {
    const kittyModes = [1, 9, 31].map((f) =>
      updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, `\x1b[>${f}u`),
    );

    const imeSamples: TerminalKeyEventLike[] = [
      keyEvt({ key: "Process", code: "KeyT", keyCode: 229, isComposing: false }),
      keyEvt({ key: "Process", code: "KeyY", isComposing: false }),
      keyEvt({ key: "s", code: "KeyS", keyCode: 229, isComposing: false }),
      keyEvt({ key: "t", code: "KeyT", which: 229, isComposing: false }),
      keyEvt({ key: "Dead", code: "Quote", isComposing: false }),
    ];

    for (const evt of imeSamples) {
      expect(isImeCompositionKeyEvent(evt)).toBe(true);
      expect(isImeCompositionKeyEvent(evt, WIN_OPTS)).toBe(true);
      for (const mode of kittyModes) {
        expect(encodeTerminalKeyEvent(evt, mode, WIN_OPTS)).toBeNull();
        expect(encodeTerminalKeyEvent(evt, mode, MAC_OPTS)).toBeNull();
      }
    }

    // macOS Option+E (`key: "Dead", altKey: true`) STILL encodes as Meta when macOptionIsMeta=true,
    // and is treated as dead-key composition when macOptionIsMeta=false!
    const macOptDead = keyEvt({ key: "Dead", code: "KeyE", altKey: true });
    expect(isImeCompositionKeyEvent(macOptDead, MAC_OPTS)).toBe(false);
    expect(
      isImeCompositionKeyEvent(macOptDead, { isMac: true, macOptionIsMeta: false }),
    ).toBe(true);
    expect(encodeTerminalKeyEvent(macOptDead, kittyModes[0]!, MAC_OPTS)).toBe(
      "\x1b[101;3u",
    );
  });

  it("R6-L2: under Kitty disambiguate (flags & 1) without report-all, NumLock-OFF keypad navigation keys emit dedicated Kitty codes (57417..57427) while NumLock-ON text keypad keys stay null", () => {
    const kitty1 = updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, "\x1b[>1u");
    const kitty3 = updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, "\x1b[>3u");
    const decckm = updateTerminalModeState(INITIAL_TERMINAL_MODE_STATE, "\x1b[?1h");
    const numLockOff = (k: string) => k === "NumLock" ? false : false;
    const numLockOn = (k: string) => k === "NumLock";

    const navCases: ReadonlyArray<readonly [string, string, number, string]> = [
      ["Numpad4", "ArrowLeft", 57417, "\x1b[D"],
      ["Numpad6", "ArrowRight", 57418, "\x1b[C"],
      ["Numpad8", "ArrowUp", 57419, "\x1b[A"],
      ["Numpad2", "ArrowDown", 57420, "\x1b[B"],
      ["Numpad9", "PageUp", 57421, "\x1b[5~"],
      ["Numpad3", "PageDown", 57422, "\x1b[6~"],
      ["Numpad7", "Home", 57423, "\x1b[H"],
      ["Numpad1", "End", 57424, "\x1b[F"],
      ["Numpad0", "Insert", 57425, "\x1b[2~"],
      ["NumpadDecimal", "Delete", 57426, "\x1b[3~"],
      ["Numpad5", "Clear", 57427, "\x1b[E"],
    ];

    for (const [code, key, cp, legacySeq] of navCases) {
      // Kitty disambiguate (flags = 1) -> dedicated Kitty KP_* functional codepoint!
      expect(
        encodeTerminalKeyEvent(
          keyEvt({ key, code, getModifierState: numLockOff }),
          kitty1,
          WIN_OPTS,
        ),
      ).toBe(`\x1b[${cp}u`);
      // Modified Ctrl+Nav under Kitty flags = 1
      expect(
        encodeTerminalKeyEvent(
          keyEvt({ key, code, ctrlKey: true, getModifierState: numLockOff }),
          kitty1,
          WIN_OPTS,
        ),
      ).toBe(`\x1b[${cp};5u`);
      // Legacy mode falls back to standard cursor / tilde sequence
      expect(
        encodeTerminalKeyEvent(
          keyEvt({ key, code, getModifierState: numLockOff }),
          INITIAL_TERMINAL_MODE_STATE,
          WIN_OPTS,
        ),
      ).toBe(legacySeq);
    }

    // Kitty flags = 3 (disambiguate | report-event-types): keyup emits :3
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "ArrowUp", code: "Numpad8", getModifierState: numLockOff }),
        kitty3,
        { ...WIN_OPTS, eventType: "keyup" },
      ),
    ).toBe("\x1b[57419;1:3u");
    // Legacy DECCKM maps NumLock-OFF Numpad8 -> \x1bOA
    expect(
      encodeTerminalKeyEvent(
        keyEvt({ key: "ArrowUp", code: "Numpad8", getModifierState: numLockOff }),
        decckm,
        WIN_OPTS,
      ),
    ).toBe("\x1bOA");

    // NumLock-ON text keypad keys (0-9 . + - * /) remain null under flags=1!
    for (const [code, key] of [
      ["Numpad0", "0"],
      ["Numpad8", "8"],
      ["NumpadDecimal", "."],
      ["NumpadAdd", "+"],
      ["NumpadSubtract", "-"],
      ["NumpadMultiply", "*"],
      ["NumpadDivide", "/"],
    ] as const) {
      expect(
        encodeTerminalKeyEvent(
          keyEvt({ key, code, getModifierState: numLockOn }),
          kitty1,
          WIN_OPTS,
        ),
      ).toBeNull();
    }
  });
});
