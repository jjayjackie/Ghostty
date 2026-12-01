// @vitest-environment happy-dom

import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import type { PtyCallbacks, PtyTransport, ResttyConfig } from "restty";
import {
  DEFAULT_GHOSTTY_SETTINGS,
  type GhosttyTabState,
} from "../shared/contracts";
import {
  encodeStreamFrame,
  STREAM_FLAG_CATCHUP,
  STREAM_FLAG_INITIAL,
  STREAM_FLAG_PRIMARY_VIEWER,
  STREAM_FLAG_REPLAY,
  STREAM_FLAG_REPLAY_END,
  STREAM_FLAG_SESSION_ALIVE,
  STREAM_FLAG_SESSION_EXITED,
  STREAM_FLAG_STARTUP_PROBE,
} from "../shared/stream-frame";

interface DomEventLike {
  readonly defaultPrevented: boolean;
}

interface DomElementLike {
  textContent: string | null;
  className: string;
  readonly style: {
    display: string;
    width: string;
    height: string;
    backgroundColor: string;
  };
  getAttribute(name: string): string | null;
  querySelectorAll(selector: string): Iterable<DomElementLike>;
  appendChild(child: DomElementLike): DomElementLike;
  dispatchEvent(event: unknown): boolean;
  remove(): void;
  click(): void;
}

interface DomDocumentLike {
  readonly body: DomElementLike;
  readonly visibilityState?: string;
  createElement(tag: string): DomElementLike;
  dispatchEvent(event: unknown): boolean;
}

interface TestGlobalScope {
  document: DomDocumentLike;
  IS_REACT_ACT_ENVIRONMENT: boolean;
  dispatchEvent?: (event: unknown) => boolean;
  Event?: new (type: string, init?: { cancelable?: boolean }) => DomEventLike;
}

type SubscriptionStatusState =
  | { readonly status: "connecting" }
  | { readonly status: "live" }
  | { readonly status: "closed" }
  | { readonly status: "error"; readonly error: Error };

interface ActiveSubscriptionEntry {
  readonly id: number;
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly onEventRef: { current: (event: unknown) => void };
  readonly setState: (next: SubscriptionStatusState) => void;
  unmounted: boolean;
}

interface TimelineEvent {
  readonly kind:
    | "sub_mount"
    | "sub_unmount"
    | "restty_construct"
    | "restty_destroy";
  readonly name?: string;
  readonly sessionId?: string;
  readonly resttyId?: number;
}

interface MockResttyInstance {
  readonly id: number;
  readonly config: ResttyConfig;
  readonly transport: PtyTransport;
  readonly paneContainer: DomElementLike;
  readonly canvas: DomElementLike;
  screen: string;
  destroyed: boolean;
  clearedCount: number;
  paused: boolean;
  readonly pauseHistory: boolean[];
  updateSizeCalls: number;
  readonly paneStyleOptionsHistory: unknown[];
  simulateUserInput(text: string): boolean;
  simulateResize(cols: number, rows: number): boolean;
}

type MockResttyInitMode = "ready" | "backend_none" | "init_reject";

interface RpcCallRecord {
  readonly method: string;
  readonly input: Record<string, unknown>;
}

const { harness } = vi.hoisted(() => {
  const validTtfBytes = new Uint8Array(32);
  validTtfBytes[0] = 0x00;
  validTtfBytes[1] = 0x01;
  validTtfBytes[2] = 0x00;
  validTtfBytes[3] = 0x00;

  const resolveEnglishTemplate = (
    root: Readonly<Record<string, unknown>>,
    key: string,
    vars?: Record<string, unknown>,
  ): string => {
    let cursor: unknown = root;
    for (const part of key.split(".")) {
      if (cursor && typeof cursor === "object" && part in cursor) {
        cursor = (cursor as Record<string, unknown>)[part];
      } else {
        return key;
      }
    }
    if (typeof cursor !== "string") {
      return key;
    }
    if (!vars) {
      return cursor;
    }
    return cursor.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (_m, name: string) =>
      String(vars[name] ?? ""),
    );
  };

  let nextSubId = 1;
  let nextResttyId = 1;
  let nextSessionCounter = 1;

  const rpcFunctionCache = new Map<
    string,
    (input: Record<string, unknown>) => Promise<unknown>
  >();

  const state = {
    resttyInstances: [] as MockResttyInstance[],
    activeSubscriptions: [] as ActiveSubscriptionEntry[],
    allSubscriptions: [] as ActiveSubscriptionEntry[],
    timeline: [] as TimelineEvent[],
    rpcCalls: [] as RpcCallRecord[],
    toastShow: vi.fn(),
    toastError: vi.fn(),
    toastApi: null as unknown as {
      show: ReturnType<typeof vi.fn>;
      error: ReturnType<typeof vi.fn>;
    },
    settingsState: {
      status: "ready" as const,
      values: null as unknown,
      revision: "rev-1",
      saving: false,
      saveError: null,
      save: vi.fn(async () => true),
      reset: vi.fn(async () => true),
      reload: vi.fn(async () => undefined),
    },
    workspaceSnapshot: {
      id: "ws-1",
      name: "demo",
      title: "Demo Workspace",
      directory: "/workspace/demo",
      projectRootPath: "/workspace/demo",
    },
    customRpcHandlers: new Map<
      string,
      (input: Record<string, unknown>) => Promise<unknown> | unknown
    >(),
    nextResttyInitMode: "ready" as MockResttyInitMode,
    nextResttyInitGate: null as Promise<void> | null,
    webGpuSessionCount: 0,
    webGpuLostResolvers: [] as Array<
      (info: { reason?: string; message?: string }) => void
    >,
    consumeNextResttyInitMode(): MockResttyInitMode {
      const mode = state.nextResttyInitMode;
      state.nextResttyInitMode = "ready";
      return mode;
    },
    consumeNextResttyInitGate(): Promise<void> | null {
      const gate = state.nextResttyInitGate;
      state.nextResttyInitGate = null;
      return gate;
    },
    resolveTemplate: resolveEnglishTemplate,
    nextSubId: () => nextSubId++,
    nextResttyId: () => nextResttyId++,
    nextSessionId: () => `sess-${nextSessionCounter++}`,
    getRpcFn(method: string) {
      let fn = rpcFunctionCache.get(method);
      if (!fn) {
        fn = async (input: Record<string, unknown>) => {
          state.rpcCalls.push({ method, input });
          const override = state.customRpcHandlers.get(method);
          if (override) {
            return await override(input);
          }
          switch (method) {
            case "ghostty.fonts.list":
              return {
                fonts: [
                  {
                    id: "font-primary",
                    name: "MockMono.ttf",
                    kind: "primary",
                    bytes: 32,
                    revision: "font-rev-1",
                  },
                ],
              };
            case "ghostty.fonts.read":
              return validTtfBytes.slice();
            case "ghostty.session.create": {
              const sessionId = state.nextSessionId();
              return {
                sessionId,
                cwd: "/workspace/demo",
                shell: "/bin/zsh",
                backend: "node-pty",
                createdAt: Date.now(),
                tmuxSession: null,
                streamOffset: 0,
                ready: true,
              };
            }
            case "ghostty.session.get":
              return {
                exists: true,
                alive: true,
                exitCode: null,
                cwd: "/workspace/demo",
                shell: "/bin/zsh",
                cols: 120,
                rows: 36,
                backend: "node-pty",
                streamOffset: 0,
                replayStartOffset: 0,
              };
            case "ghostty.session.write":
              return { ok: true, error: null };
            case "ghostty.session.resize":
              return { ok: true, error: null };
            case "ghostty.session.close":
              return { ok: true };
            case "ghostty.session.ack-initial":
              return { ok: true };
            case "ghostty.session.confirm-handover":
              return { ok: true, confirmed: true, reason: null };
            case "ghostty.tmux.list":
              return { available: false, sessions: [] };
            default:
              throw new Error(`Unhandled mock RPC: ${method}`);
          }
        };
        rpcFunctionCache.set(method, fn);
      }
      return fn;
    },
    reset(defaultSettings: unknown) {
      nextSubId = 1;
      nextResttyId = 1;
      nextSessionCounter = 1;
      state.resttyInstances = [];
      state.activeSubscriptions = [];
      state.allSubscriptions = [];
      state.timeline = [];
      state.rpcCalls = [];
      state.customRpcHandlers.clear();
      state.nextResttyInitMode = "ready";
      state.nextResttyInitGate = null;
      state.webGpuSessionCount = 0;
      state.webGpuLostResolvers = [];
      state.toastShow.mockReset();
      state.toastError.mockReset();
      state.settingsState.values = defaultSettings;
    },
  };

  state.toastApi = {
    show: state.toastShow,
    error: state.toastError,
  };

  return { harness: state };
});

vi.mock("react-native", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    Platform: { OS: "web" },
    StyleSheet: {
      create: <T extends Record<string, unknown>>(styles: T): T => styles,
    },
    View: ({ children }: { children?: ReactNode }) =>
      React.createElement("div", { "data-rn": "View" }, children),
    Text: ({ children }: { children?: ReactNode }) =>
      React.createElement("span", { "data-rn": "Text" }, children),
    Pressable: ({
      children,
      onPress,
      disabled,
      accessibilityLabel,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      disabled?: boolean;
      accessibilityLabel?: string;
    }) =>
      React.createElement(
        "button",
        {
          type: "button",
          disabled: Boolean(disabled),
          "aria-label": accessibilityLabel,
          onClick: () => {
            if (!disabled) {
              onPress?.();
            }
          },
        },
        children,
      ),
  };
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    Icon: () => React.createElement("span", { "data-rn": "Icon" }),
    Loading: () => React.createElement("span", { "data-rn": "Loading" }),
    useToast: () => harness.toastApi,
  };
});

vi.mock("@getpaseo/plugin/client", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const { TRANSLATION_RESOURCES: enResources } = await vi.importActual<
    typeof import("../shared/i18n")
  >("../shared/i18n");

  const t = (key: string, vars?: Record<string, unknown>) =>
    harness.resolveTemplate(enResources.en, key, vars);
  const translationApi = { locale: "en", t };

  return {
    defineTranslations: (def: { resources: Record<string, unknown> }) => ({
      resources: def.resources,
      message: (key: string) => ({ key }),
    }),
    useTranslation: () => translationApi,
    useWorkspace: () => harness.workspaceSnapshot,
    useSettings: () => harness.settingsState,
    useRpc: (contract: { name: string }) => harness.getRpcFn(contract.name),
    useTabState: (
      tab: { state: unknown; setState: (next: unknown) => void },
      schema: { safeParse: (v: unknown) => { success: boolean; data?: unknown } },
      defaultState: unknown,
    ) => {
      const [localState, setLocalState] = React.useState(() => {
        const parsed = schema.safeParse(tab.state);
        return parsed.success ? parsed.data : defaultState;
      });
      const setState = React.useCallback(
        (next: unknown) => {
          tab.setState(next);
          setLocalState(next);
        },
        [tab],
      );
      return [localState, setState] as const;
    },
    useSubscription: (
      contract: { name: string },
      input: Record<string, unknown>,
      onEvent: (event: unknown) => void,
    ): SubscriptionStatusState => {
      const [subState, setSubState] = React.useState<SubscriptionStatusState>({
        status: "connecting",
      });
      const onEventRef = React.useRef(onEvent);
      onEventRef.current = onEvent;

      const serializedInput = JSON.stringify(input);
      const latestInputRef = React.useRef(input);
      latestInputRef.current = input;

      React.useEffect(() => {
        setSubState({ status: "connecting" });
        const capturedInput = { ...latestInputRef.current };
        const entry: ActiveSubscriptionEntry = {
          id: harness.nextSubId(),
          name: contract.name,
          input: capturedInput,
          onEventRef,
          setState: setSubState,
          unmounted: false,
        };
        harness.activeSubscriptions.push(entry);
        harness.allSubscriptions.push(entry);
        harness.timeline.push({
          kind: "sub_mount",
          name: contract.name,
          sessionId:
            typeof capturedInput.sessionId === "string"
              ? capturedInput.sessionId
              : undefined,
        });

        return () => {
          entry.unmounted = true;
          const idx = harness.activeSubscriptions.indexOf(entry);
          if (idx >= 0) {
            harness.activeSubscriptions.splice(idx, 1);
          }
          harness.timeline.push({
            kind: "sub_unmount",
            name: contract.name,
            sessionId:
              typeof capturedInput.sessionId === "string"
                ? capturedInput.sessionId
                : undefined,
          });
        };
      }, [contract.name, serializedInput]);

      return subState;
    },
  };
});

vi.mock("restty/internal/runtime", () => {
  const shared = {
    getWasm: vi.fn(async () => ({})),
    getWebGPUCore: vi.fn(async () => null),
    getFontResourceStore: vi.fn(() => ({})),
    addWasmLogListener: vi.fn(),
    removeWasmLogListener: vi.fn(),
  };

  return {
    createResttyRuntimeSession: vi.fn(() => {
      harness.webGpuSessionCount += 1;
      let corePromise: Promise<{
        device: { lost: Promise<{ reason?: string; message?: string }> };
      }> | null = null;
      return {
        getWasm: shared.getWasm,
        getFontResourceStore: shared.getFontResourceStore,
        addWasmLogListener: shared.addWasmLogListener,
        removeWasmLogListener: shared.removeWasmLogListener,
        getWebGPUCore: vi.fn(() => {
          if (!corePromise) {
            const lost = new Promise<{ reason?: string; message?: string }>(
              (resolve) => {
                harness.webGpuLostResolvers.push(resolve);
              },
            );
            corePromise = Promise.resolve({ device: { lost } });
          }
          return corePromise;
        }),
      };
    }),
    getDefaultResttyRuntimeSession: vi.fn(() => shared),
  };
});

vi.mock("restty", async (importOriginal) => {
  const actual = await importOriginal<typeof import("restty")>();

  class MockRestty implements MockResttyInstance {
    readonly id: number;
    readonly config: ResttyConfig;
    readonly transport: PtyTransport;
    readonly paneContainer: DomElementLike;
    readonly canvas: DomElementLike;
    screen = "";
    destroyed = false;
    clearedCount = 0;
    paused = false;
    readonly pauseHistory: boolean[] = [];
    updateSizeCalls = 0;
    readonly paneStyleOptionsHistory: unknown[] = [];
    private readonly initMode: MockResttyInitMode;
    private readonly initGate: Promise<void> | null;
    private lifecycleState: "created" | "ready" | "destroyed" = "created";

    constructor(config: ResttyConfig) {
      this.id = harness.nextResttyId();
      this.config = config;
      this.initMode = harness.consumeNextResttyInitMode();
      this.initGate = harness.consumeNextResttyInitGate();
      const services =
        typeof config.services === "function"
          ? config.services({} as never)
          : config.services;
      if (!services?.ptyTransport) {
        throw new Error("MockRestty requires services.ptyTransport");
      }
      this.transport = services.ptyTransport;

      const doc = (globalThis as unknown as TestGlobalScope).document;
      const paneEl = doc.createElement("div");
      paneEl.className = config.surface?.paneDom?.paneClassName ?? "pane";
      const canvasEl = doc.createElement("canvas");
      canvasEl.className =
        config.surface?.paneDom?.canvasClassName ?? "pane-canvas";
      paneEl.appendChild(canvasEl);
      const rootEl = config.root as unknown as DomElementLike | undefined;
      rootEl?.appendChild?.(paneEl);
      this.paneContainer = paneEl;
      this.canvas = canvasEl;

      harness.resttyInstances.push(this);
      harness.timeline.push({ kind: "restty_construct", resttyId: this.id });
    }

    getActivePane() {
      return {
        container: this.paneContainer,
        canvas: this.canvas,
        focusTarget: this.canvas,
        runtime: {
          lifecycle: {
            init: async () => {
              if (this.initGate) {
                await this.initGate;
              }
              if (this.initMode === "init_reject") {
                throw new Error("WebGPU adapter unavailable");
              }
              if (this.initMode === "ready") {
                await this.config.session?.getWebGPUCore?.(
                  this.canvas as never,
                );
              }
              this.lifecycleState = "ready";
            },
            state: () => this.lifecycleState,
          },
          events: {
            subscribe: () => () => {},
          },
        },
      };
    }

    getBackend(): string {
      if (
        this.initMode === "backend_none" ||
        this.initMode === "init_reject"
      ) {
        return "none";
      }
      return "webgpu";
    }

    connectPty(_url = ""): void {
      const callbacks: PtyCallbacks = {
        onData: (text: string) => {
          this.screen += text;
          // Simulate Ghostty WASM answering DA1 queries synchronously during onData.
          if (text.includes("\x1b[c")) {
            this.transport.sendInput("\x1b[?62;1;2;6c");
          }
        },
      };
      void this.transport.connect({
        url: "",
        cols: 120,
        rows: 36,
        callbacks,
      });
    }

    disconnectPty(): void {
      this.transport.disconnect();
    }

    simulateUserInput(text: string): boolean {
      return this.transport.sendInput(text);
    }

    simulateResize(cols: number, rows: number): boolean {
      return this.transport.resize(cols, rows);
    }

    setPaused(value: boolean): void {
      this.paused = Boolean(value);
      this.pauseHistory.push(this.paused);
    }

    setPaneStyleOptions(options: unknown): void {
      this.paneStyleOptionsHistory.push(options);
    }

    updateSize(): void {
      this.updateSizeCalls += 1;
    }
    clearScreen(): void {
      this.screen = "";
      this.clearedCount += 1;
    }
    setMouseMode(): void {}
    setFontSize(): void {}
    setLigatures(): void {}
    setFontHinting(): void {}
    async setFonts(): Promise<void> {}
    applyTheme(): void {}
    focus(): void {}
    toggleSearch(): void {}
    async copySelectionToClipboard(): Promise<boolean> {
      return false;
    }
    async pasteFromClipboard(): Promise<boolean> {
      return false;
    }

    destroy(): void {
      this.destroyed = true;
      this.lifecycleState = "destroyed";
      this.paneContainer.remove();
      harness.timeline.push({ kind: "restty_destroy", resttyId: this.id });
    }
  }

  return {
    ...actual,
    Restty: MockRestty,
  };
});

import { GhosttyTerminalPanel } from "../client/terminal-panel";
import { invalidateManagedWebGpuSession } from "../client/web";

function getTestGlobals(): TestGlobalScope {
  return globalThis as unknown as TestGlobalScope;
}

const DARK_THEME: PluginWorkspacePanelProps["theme"] = {
  colors: {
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
  },
};

async function flushAsync(ticks = 14): Promise<void> {
  const rounds = Math.max(3, Math.ceil(ticks / 4));
  for (let round = 0; round < rounds; round += 1) {
    await act(async () => {
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    });
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2500,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await flushAsync(4);
    if (predicate()) {
      return;
    }
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 15);
      });
    });
  }
  await flushAsync(4);
}

function findButton(
  container: DomElementLike,
  matcher: string,
): DomElementLike {
  for (const button of container.querySelectorAll("button")) {
    const aria = button.getAttribute("aria-label") ?? "";
    const text = (button.textContent ?? "").trim();
    if (aria === matcher || text === matcher) {
      return button;
    }
  }
  throw new Error(`Button "${matcher}" not found in rendered DOM`);
}

function getActiveOutputSubs(sessionId: string): ActiveSubscriptionEntry[] {
  return harness.activeSubscriptions.filter(
    (s) =>
      !s.unmounted &&
      s.name === "ghostty.session.output" &&
      s.input.sessionId === sessionId,
  );
}

function requireActiveOutputSub(sessionId: string): ActiveSubscriptionEntry {
  const subs = getActiveOutputSubs(sessionId);
  expect(
    subs.length,
    `expected active output subscription for ${sessionId}`,
  ).toBeGreaterThanOrEqual(1);
  return subs[subs.length - 1];
}

function getActiveStatusSubs(sessionId: string): ActiveSubscriptionEntry[] {
  return harness.activeSubscriptions.filter(
    (s) =>
      !s.unmounted &&
      s.name === "ghostty.session.status" &&
      s.input.sessionId === sessionId,
  );
}

function requireActiveStatusSub(sessionId: string): ActiveSubscriptionEntry {
  const subs = getActiveStatusSubs(sessionId);
  expect(
    subs.length,
    `expected active status subscription for ${sessionId}`,
  ).toBeGreaterThanOrEqual(1);
  return subs[subs.length - 1];
}

function makeFrame(
  offset: number,
  payload: Uint8Array | string,
  flags: number,
  streamGeneration = 1,
): Uint8Array {
  const bytes =
    typeof payload === "string" ? new TextEncoder().encode(payload) : payload;
  return encodeStreamFrame({
    offset,
    payload: bytes,
    flags,
    streamGeneration,
  });
}

const activeMounts: Array<{ root: Root; container: DomElementLike }> = [];
let hostCounter = 1;

function createPanelHarness(initialSessionId: string | null = null) {
  const globals = getTestGlobals();
  globals.IS_REACT_ACT_ENVIRONMENT = true;

  const container = globals.document.createElement("div");
  globals.document.body.appendChild(container);

  const root = createRoot(
    container as unknown as Parameters<typeof createRoot>[0],
  );
  activeMounts.push({ root, container });

  let persistedTabState: GhosttyTabState = {
    sessionId: initialSessionId,
    title: null,
    themeOverride: null,
  };

  const tab: PluginWorkspacePanelProps["tab"] = {
    setModified: vi.fn(),
    get state() {
      return persistedTabState;
    },
    setState: vi.fn((next: unknown) => {
      persistedTabState = next as GhosttyTabState;
    }),
  };

  const hostId = `host-test-${hostCounter++}`;
  const props: PluginWorkspacePanelProps = {
    context: "workspace",
    workspaceId: "ws-1",
    params: {},
    revision: 1,
    tab,
    theme: DARK_THEME,
    host: { id: hostId, label: "Local Daemon" },
    layout: { compact: false, platform: "web" },
  };

  const mount = async () => {
    await act(async () => {
      root.render(createElement(GhosttyTerminalPanel, props));
    });
    await flushAsync();
  };

  return {
    container,
    tab,
    getTabState: () => persistedTabState,
    mount,
  };
}

beforeEach(() => {
  invalidateManagedWebGpuSession();
  harness.reset(DEFAULT_GHOSTTY_SETTINGS);
});

afterEach(async () => {
  while (activeMounts.length > 0) {
    const mountEntry = activeMounts.pop();
    if (!mountEntry) {
      break;
    }
    await act(async () => {
      mountEntry.root.unmount();
    });
    mountEntry.container.remove();
  }
});

describe("GhosttyTerminalPanel component lifecycle (happy-dom)", () => {
  it("deduplicates transparent reconnect + split multi-byte UTF-8 and gates auto-replies by primary-viewer ownership", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    expect(harness.resttyInstances.length).toBe(1);
    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");
    expect(sub1.input).toEqual({
      sessionId: "sess-1",
      fromOffset: 0,
      mode: "initial",
      viewerId: expect.any(String),
    });

    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "init>",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
      sub1.onEventRef.current(
        makeFrame(
          5,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    expect(inst1.screen).toBe("init>");

    // Simulate Paseo transparent reconnect re-sending from offset 0, then split UTF-8 "中文🚀" + DA1 query "\x1b[c"
    const utf8Bytes = new TextEncoder().encode("中文🚀"); // 10 bytes: 3 + 3 + 4
    const da1Bytes = new TextEncoder().encode("\x1b[c"); // 3 bytes
    const tailWithQuery = new Uint8Array(2 + da1Bytes.byteLength);
    tailWithQuery.set(utf8Bytes.subarray(8, 10), 0);
    tailWithQuery.set(da1Bytes, 2);

    await act(async () => {
      // Duplicate prefix from transparent reconnect -> must be dropped with zero duplication
      sub1.onEventRef.current(
        makeFrame(0, "init>", STREAM_FLAG_REPLAY | STREAM_FLAG_PRIMARY_VIEWER, 2),
      );
      // Split "文" mid-codepoint (offsets 5..9)
      sub1.onEventRef.current(
        makeFrame(
          5,
          utf8Bytes.subarray(0, 4),
          STREAM_FLAG_CATCHUP | STREAM_FLAG_PRIMARY_VIEWER,
          2,
        ),
      );
      // Complete "文" and split "🚀" mid-codepoint (offsets 9..13)
      sub1.onEventRef.current(
        makeFrame(
          9,
          utf8Bytes.subarray(4, 8),
          STREAM_FLAG_CATCHUP | STREAM_FLAG_PRIMARY_VIEWER,
          2,
        ),
      );
      sub1.onEventRef.current(
        makeFrame(
          13,
          "",
          STREAM_FLAG_CATCHUP |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          2,
        ),
      );
      // Live tail completing "🚀" + DA1 query (offsets 13..18) while primary viewer
      sub1.onEventRef.current(
        makeFrame(13, tailWithQuery, STREAM_FLAG_PRIMARY_VIEWER, 2),
      );
    });
    await flushAsync(4);

    expect(inst1.screen).toBe("init>中文🚀\x1b[c");
    expect(inst1.screen).not.toContain("\uFFFD");

    const primaryReplies = harness.rpcCalls.filter(
      (c) =>
        c.method === "ghostty.session.write" &&
        c.input.sessionId === "sess-1" &&
        c.input.data === "\x1b[?62;1;2;6c",
    );
    expect(primaryReplies.length).toBe(1);

    // Non-primary (secondary) viewer frame carrying a DA1 query MUST suppress auto-reply,
    // while real user input still forwards to the PTY.
    harness.rpcCalls.length = 0;
    await act(async () => {
      sub1.onEventRef.current(makeFrame(18, "\x1b[c", 0, 2));
    });
    await flushAsync(4);

    const secondaryAutoReplies = harness.rpcCalls.filter(
      (c) => c.method === "ghostty.session.write",
    );
    expect(secondaryAutoReplies).toEqual([]);

    await act(async () => {
      expect(inst1.simulateUserInput("pwd\n")).toBe(true);
    });
    await flushAsync(4);

    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: { sessionId: "sess-1", data: "pwd\n" },
      },
    ]);
  });

  it("aborts failed provisional replacement on SESSION_EXITED while preserving the live active session, screen, and input routing", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");

    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "active-shell$ ",
          STREAM_FLAG_REPLAY | STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
      sub1.onEventRef.current(
        makeFrame(
          14,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    expect(inst1.screen).toBe("active-shell$ ");

    // Click Restart -> spawns provisional sess-2 + off-screen staging slot while keeping sess-1 active
    await act(async () => {
      findButton(panel.container, "Restart").click();
    });
    await flushAsync();

    const sub2 = requireActiveOutputSub("sess-2");
    expect(sub2.input).toEqual({
      sessionId: "sess-2",
      fromOffset: 0,
      mode: "initial",
      viewerId: expect.any(String),
    });
    expect(getActiveOutputSubs("sess-1").length).toBe(1);
    expect(harness.resttyInstances.length).toBe(2);
    const inst2 = harness.resttyInstances[1];
    expect(inst1.destroyed).toBe(false);
    expect(inst2.destroyed).toBe(false);

    // Provisional sess-2 exits immediately on its ordered output stream
    await act(async () => {
      sub2.setState({ status: "live" });
      sub2.onEventRef.current(
        makeFrame(
          0,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_EXITED,
          1,
        ),
      );
    });
    await flushAsync();

    // Old PTY + emulator stay intact; off-screen staging slot is torn down and only provisional sess-2 is closed
    expect(harness.resttyInstances.length).toBe(2);
    expect(inst2.destroyed).toBe(true);
    expect(inst1.destroyed).toBe(false);
    expect(inst1.screen).toBe("active-shell$ ");
    expect(getActiveOutputSubs("sess-1").length).toBe(1);
    expect(getActiveOutputSubs("sess-2").length).toBe(0);

    const closedIds = harness.rpcCalls
      .filter((c) => c.method === "ghostty.session.close")
      .map((c) => c.input.sessionId);
    expect(closedIds).toEqual(["sess-2"]);

    // User typing still routes to sess-1
    harness.rpcCalls.length = 0;
    await act(async () => {
      expect(inst1.simulateUserInput("echo alive\n")).toBe(true);
    });
    await flushAsync(4);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: { sessionId: "sess-1", data: "echo alive\n" },
      },
    ]);
  });

  it("commits successful handover into a fresh Restty instance, flushes staged output, and closes old PTY only after commit", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");

    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "old-shell$ ",
          STREAM_FLAG_REPLAY | STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
      sub1.onEventRef.current(
        makeFrame(
          11,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });

    await act(async () => {
      findButton(panel.container, "Restart").click();
    });
    await flushAsync();

    // Off-screen staging slot + provisional subscriber mount immediately on Restart
    const sub2 = requireActiveOutputSub("sess-2");
    expect(sub2.input).toEqual({
      sessionId: "sess-2",
      fromOffset: 0,
      mode: "initial",
      viewerId: expect.any(String),
    });
    expect(harness.resttyInstances.length).toBe(2);
    const inst2 = harness.resttyInstances[1];
    expect(inst1.destroyed).toBe(false);
    expect(inst2.destroyed).toBe(false);

    // Stage bytes on provisional sess-2 BEFORE REPLAY_END | SESSION_ALIVE -> old PTY must NOT close yet,
    // while the already-ready off-screen staging canvas drains incoming bytes immediately (R6-M1)
    await act(async () => {
      sub2.onEventRef.current(
        makeFrame(
          0,
          "new-shell$ ",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.close"),
    ).toEqual([]);
    expect(inst1.destroyed).toBe(false);
    expect(inst1.screen).toBe("old-shell$ ");
    expect(inst2.screen).toBe("new-shell$ ");

    // Commit requires BOTH staging output (live + REPLAY_END | SESSION_ALIVE) AND staging status live (R7-M2)
    const statusSub2 = requireActiveStatusSub("sess-2");
    await act(async () => {
      sub2.setState({ status: "live" });
      sub2.onEventRef.current(
        makeFrame(
          11,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync(8);

    // Output boundary alone must NOT commit before staging status subscription reaches "live"
    expect(inst1.destroyed).toBe(false);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.close"),
    ).toEqual([]);

    // Once staging status subscription ALSO reaches "live", atomic promotion commits seamlessly
    await act(async () => {
      statusSub2.setState({ status: "live" });
    });
    await flushAsync(20);

    // Off-screen staging slot AND its live output+status subscriptions promoted in place with the SAME React keys
    // (zero 3rd Restty, zero resubscription gap), old slot destroyed, old PTY closed after commit
    expect(harness.resttyInstances.length).toBe(2);
    expect(inst1.destroyed).toBe(true);
    expect(inst2.destroyed).toBe(false);
    expect(inst2.screen).toBe("new-shell$ ");

    const closedIds = harness.rpcCalls
      .filter((c) => c.method === "ghostty.session.close")
      .map((c) => c.input.sessionId);
    expect(closedIds).toEqual(["sess-1"]);
    expect(panel.getTabState().sessionId).toBe("sess-2");

    const allSess2OutputSubs = harness.allSubscriptions.filter(
      (s) =>
        s.name === "ghostty.session.output" && s.input.sessionId === "sess-2",
    );
    expect(allSess2OutputSubs.length).toBe(1);

    const allSess2StatusSubs = harness.allSubscriptions.filter(
      (s) =>
        s.name === "ghostty.session.status" && s.input.sessionId === "sess-2",
    );
    expect(allSess2StatusSubs.length).toBe(1);

    const promotedSub = requireActiveOutputSub("sess-2");
    expect(promotedSub.id).toBe(sub2.id);
    expect(sub2.unmounted).toBe(false);
    expect(promotedSub.input).toEqual({
      sessionId: "sess-2",
      fromOffset: 0,
      mode: "initial",
      viewerId: sub2.input.viewerId,
    });

    const promotedStatusSub = requireActiveStatusSub("sess-2");
    expect(promotedStatusSub.id).toBe(statusSub2.id);
    expect(statusSub2.unmounted).toBe(false);
    expect(promotedStatusSub.input).toEqual({
      sessionId: "sess-2",
      viewerId: statusSub2.input.viewerId,
    });

    // Subsequent live output on the SAME continuous subscription renders into promoted inst2
    await act(async () => {
      promotedSub.onEventRef.current(
        makeFrame(11, "live-ok\n", STREAM_FLAG_PRIMARY_VIEWER, 1),
      );
    });
    await flushAsync(4);
    expect(inst2.screen).toBe("new-shell$ live-ok\n");
  });

  it("unmounts subscriptions before remounting Restty on Reload GPU, suppresses replies during nonzero-offset replay, and resumes live input after REPLAY_END", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");

    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "before-reload>",
          STREAM_FLAG_REPLAY | STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
      sub1.onEventRef.current(
        makeFrame(
          14,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });

    // Simulate server ring buffer having rolled forward to nonzero replayStartOffset=200
    harness.customRpcHandlers.set("ghostty.session.get", () => ({
      exists: true,
      alive: true,
      exitCode: null,
      cwd: "/workspace/demo",
      shell: "/bin/zsh",
      cols: 120,
      rows: 36,
      backend: "node-pty",
      streamOffset: 500,
      replayStartOffset: 200,
    }));

    harness.timeline.length = 0;
    harness.rpcCalls.length = 0;

    await act(async () => {
      findButton(panel.container, "Reload GPU").click();
    });
    await flushAsync(20);

    // Verify old output subscription unmounted STRICTLY BEFORE the new Restty was constructed
    const subUnmountIdx = harness.timeline.findIndex(
      (e) =>
        e.kind === "sub_unmount" &&
        e.name === "ghostty.session.output" &&
        e.sessionId === "sess-1",
    );
    const newResttyIdx = harness.timeline.findIndex(
      (e) => e.kind === "restty_construct" && e.resttyId === 2,
    );
    expect(subUnmountIdx).toBeGreaterThanOrEqual(0);
    expect(newResttyIdx).toBeGreaterThan(subUnmountIdx);

    expect(harness.resttyInstances.length).toBe(2);
    expect(inst1.destroyed).toBe(true);
    const inst2 = harness.resttyInstances[1];
    expect(inst2.destroyed).toBe(false);

    // Fresh subscription resumes from nonzero replayStartOffset=200 with explicit mode="reconstruct"
    const subReloaded = requireActiveOutputSub("sess-1");
    expect(subReloaded.input).toEqual({
      sessionId: "sess-1",
      fromOffset: 200,
      mode: "reconstruct",
      viewerId: expect.any(String),
    });

    // Historical DA1 query during nonzero-offset replay MUST suppress auto-reply
    harness.rpcCalls.length = 0;
    await act(async () => {
      subReloaded.setState({ status: "live" });
      subReloaded.onEventRef.current(
        makeFrame(
          200,
          "history\x1b[c",
          STREAM_FLAG_REPLAY | STREAM_FLAG_PRIMARY_VIEWER,
          2,
        ),
      );
    });
    await flushAsync(4);

    expect(inst2.screen).toBe("history\x1b[c");
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([]);

    // After REPLAY_END, live DA1 replies and live user input both work normally
    await act(async () => {
      subReloaded.onEventRef.current(
        makeFrame(
          210,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          2,
        ),
      );
      subReloaded.onEventRef.current(
        makeFrame(210, "\x1b[c", STREAM_FLAG_PRIMARY_VIEWER, 2),
      );
      expect(inst2.simulateUserInput("whoami\n")).toBe(true);
    });
    await flushAsync(4);

    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: { sessionId: "sess-1", data: "\x1b[?62;1;2;6c" },
      },
      {
        method: "ghostty.session.write",
        input: { sessionId: "sess-1", data: "whoami\n" },
      },
    ]);
  });

  it("exhausts advancing ERR_OFFSET_GAP retries without looping and surfaces manual Retry error state", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const countOutputSubs = () =>
      harness.allSubscriptions.filter(
        (s) => s.name === "ghostty.session.output",
      ).length;

    expect(countOutputSubs()).toBe(1);

    // Fail 5 times with advancing offsets and zero delivered bytes -> triggers 5 bounded resyncs
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const currentSub = requireActiveOutputSub("sess-1");
      const nextOffset = attempt * 100;
      await act(async () => {
        currentSub.setState({
          status: "error",
          error: new Error(`ERR_OFFSET_GAP:${nextOffset}`),
        });
      });
      await flushAsync(4);

      const resub = requireActiveOutputSub("sess-1");
      expect(resub.id).not.toBe(currentSub.id);
      expect(resub.input).toEqual({
        sessionId: "sess-1",
        fromOffset: nextOffset,
        mode: "initial",
        viewerId: expect.any(String),
      });
    }

    const subsBeforeExhaustion = countOutputSubs();
    expect(subsBeforeExhaustion).toBe(6);

    // 6th advancing gap exhausts retry budget cleanly instead of looping infinitely
    const finalSub = requireActiveOutputSub("sess-1");
    await act(async () => {
      finalSub.setState({
        status: "error",
        error: new Error("ERR_OFFSET_GAP:600"),
      });
    });
    await flushAsync(4);

    expect(countOutputSubs()).toBe(subsBeforeExhaustion);
    const renderedText = panel.container.textContent ?? "";
    expect(renderedText).toContain("Terminal error: ERR_OFFSET_GAP:600");
    expect(renderedText).not.toContain("Resyncing terminal stream...");
    expect(findButton(panel.container, "Retry")).toBeDefined();
  });

  it("R5-H1: keeps active canvas and PTY untouched when off-screen replacement renderer init rejects or reports backend 'none'", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");

    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "live-session$ ",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
      sub1.onEventRef.current(
        makeFrame(
          14,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    expect(inst1.screen).toBe("live-session$ ");

    // Path A: Provisional staging Restty lifecycle.init() rejects
    harness.nextResttyInitMode = "init_reject";
    harness.rpcCalls.length = 0;
    harness.toastError.mockClear();

    await act(async () => {
      findButton(panel.container, "Restart").click();
    });
    await flushAsync(20);

    expect(harness.resttyInstances.length).toBe(2);
    expect(inst1.destroyed).toBe(false);
    expect(inst1.screen).toBe("live-session$ ");
    expect(harness.resttyInstances[1].destroyed).toBe(true);
    expect(getActiveOutputSubs("sess-1").length).toBe(1);
    expect(getActiveOutputSubs("sess-2").length).toBe(0);
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(panel.container.textContent ?? "").not.toContain(
      "GPU renderer unavailable",
    );
    expect(harness.toastError).toHaveBeenCalledTimes(1);

    const closedAfterReject = harness.rpcCalls
      .filter((c) => c.method === "ghostty.session.close")
      .map((c) => c.input.sessionId);
    expect(closedAfterReject).toEqual(["sess-2"]);

    // User typing continues routing cleanly to original sess-1
    harness.rpcCalls.length = 0;
    await act(async () => {
      expect(inst1.simulateUserInput("still-alive-1\n")).toBe(true);
    });
    await flushAsync(4);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: { sessionId: "sess-1", data: "still-alive-1\n" },
      },
    ]);

    // Path B: Provisional staging Restty resolves init() with backend "none"
    harness.nextResttyInitMode = "backend_none";
    harness.rpcCalls.length = 0;
    harness.toastError.mockClear();

    await act(async () => {
      findButton(panel.container, "Restart").click();
    });
    await flushAsync(20);

    expect(harness.resttyInstances.length).toBe(3);
    expect(inst1.destroyed).toBe(false);
    expect(inst1.screen).toBe("live-session$ ");
    expect(harness.resttyInstances[2].destroyed).toBe(true);
    expect(getActiveOutputSubs("sess-1").length).toBe(1);
    expect(getActiveOutputSubs("sess-3").length).toBe(0);
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(panel.container.textContent ?? "").not.toContain(
      "GPU renderer unavailable",
    );
    expect(harness.toastError).toHaveBeenCalledTimes(1);

    const closedAfterBackendNone = harness.rpcCalls
      .filter((c) => c.method === "ghostty.session.close")
      .map((c) => c.input.sessionId);
    expect(closedAfterBackendNone).toEqual(["sess-3"]);

    // User typing still routes to original sess-1 after second failed restart
    harness.rpcCalls.length = 0;
    await act(async () => {
      expect(inst1.simulateUserInput("still-alive-2\n")).toBe(true);
    });
    await flushAsync(4);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: { sessionId: "sess-1", data: "still-alive-2\n" },
      },
    ]);
  });

  it("R5-M1: answers buffered startup DA1 queries immediately on initial first attach, then suppresses historical DA1 replay on Reload GPU", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");
    expect(sub1.input).toEqual({
      sessionId: "sess-1",
      fromOffset: 0,
      mode: "initial",
      viewerId: expect.any(String),
    });

    // Startup program emitted DA1 query BEFORE first subscription attached (delivered before REPLAY_END)
    harness.rpcCalls.length = 0;
    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "nvim-boot\x1b[c",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync(4);

    // Primary viewer answers startup query immediately without stalling for REPLAY_END
    expect(inst1.screen).toBe("nvim-boot\x1b[c");
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: {
          sessionId: "sess-1",
          data: "\x1b[?62;1;2;6c",
          replyId: "startup:da1:0",
        },
      },
    ]);

    // Finish initial attach boundary
    await act(async () => {
      sub1.onEventRef.current(
        makeFrame(
          12,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });

    // Trigger Reload GPU -> reattaches in mode="reconstruct" (historical replay without STREAM_FLAG_INITIAL)
    await act(async () => {
      findButton(panel.container, "Reload GPU").click();
    });
    await flushAsync(20);

    const inst2 = harness.resttyInstances[1];
    const subReloaded = requireActiveOutputSub("sess-1");
    expect(subReloaded.input).toEqual({
      sessionId: "sess-1",
      fromOffset: 0,
      mode: "reconstruct",
      viewerId: expect.any(String),
    });

    harness.rpcCalls.length = 0;
    await act(async () => {
      subReloaded.setState({ status: "live" });
      subReloaded.onEventRef.current(
        makeFrame(
          0,
          "nvim-boot\x1b[c",
          STREAM_FLAG_REPLAY | STREAM_FLAG_PRIMARY_VIEWER,
          2,
        ),
      );
    });
    await flushAsync(4);

    // Historical DA1 query during Reload GPU reconstruction MUST be suppressed
    expect(inst2.screen).toBe("nvim-boot\x1b[c");
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([]);
  });

  it("R5-M2: suppresses output-processing DA1 auto-replies on secondary viewer while forwarding user ESC ] / ESC P / ESC _ input untouched", async () => {
    const panel = createPanelHarness("sess-existing");
    await panel.mount();

    const inst = harness.resttyInstances[0];
    const sub = requireActiveOutputSub("sess-existing");
    expect(sub.input).toEqual({
      sessionId: "sess-existing",
      fromOffset: 0,
      mode: "reconstruct",
      viewerId: expect.any(String),
    });

    // Attach as a NON-PRIMARY (secondary) viewer (no STREAM_FLAG_PRIMARY_VIEWER)
    await act(async () => {
      sub.setState({ status: "live" });
      sub.onEventRef.current(makeFrame(0, "ready$", STREAM_FLAG_REPLAY, 1));
      sub.onEventRef.current(
        makeFrame(
          6,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE,
          1,
        ),
      );
    });

    // Output-driven DA1 query on secondary viewer MUST be suppressed
    harness.rpcCalls.length = 0;
    await act(async () => {
      sub.onEventRef.current(makeFrame(6, "probe\x1b[c", 0, 1));
    });
    await flushAsync(4);

    expect(inst.screen).toBe("ready$probe\x1b[c");
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([]);

    // User typing / paste carrying OSC (ESC ]), DCS (ESC P), and APC (ESC _) prefixes MUST pass through untouched
    await act(async () => {
      expect(inst.simulateUserInput("\x1b]custom-paste\x07")).toBe(true);
      expect(inst.simulateUserInput("\x1bPdcs-paste")).toBe(true);
      expect(inst.simulateUserInput("\x1b_apc-paste")).toBe(true);
    });
    await flushAsync(4);

    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: { sessionId: "sess-existing", data: "\x1b]custom-paste\x07" },
      },
      {
        method: "ghostty.session.write",
        input: { sessionId: "sess-existing", data: "\x1bPdcs-paste" },
      },
      {
        method: "ghostty.session.write",
        input: { sessionId: "sess-existing", data: "\x1b_apc-paste" },
      },
    ]);
  });

  it("R5-M3: clears tabState, exits connected state, and stops input on peer viewers when a shared PTY is explicitly closed", async () => {
    let sharedSessionExists = true;
    harness.customRpcHandlers.set("ghostty.session.get", (input) => {
      if (input.sessionId === "sess-1" && !sharedSessionExists) {
        return {
          exists: false,
          alive: false,
          exitCode: null,
          cwd: null,
          shell: null,
          cols: null,
          rows: null,
          backend: null,
          streamOffset: null,
          replayStartOffset: null,
        };
      }
      return {
        exists: true,
        alive: true,
        exitCode: null,
        cwd: "/workspace/demo",
        shell: "/bin/zsh",
        cols: 120,
        rows: 36,
        backend: "node-pty",
        streamOffset: 0,
        replayStartOffset: 0,
      };
    });
    harness.customRpcHandlers.set("ghostty.session.close", (input) => {
      if (input.sessionId === "sess-1") {
        sharedSessionExists = false;
      }
      return { ok: true };
    });

    // Mount Viewer 1 (primary), Viewer 2 (ordered SESSION_EXITED path), and Viewer 3 (clean close + !exists path)
    const viewer1 = createPanelHarness("sess-1");
    const viewer2 = createPanelHarness("sess-1");
    const viewer3 = createPanelHarness("sess-1");
    await viewer1.mount();
    await viewer2.mount();
    await viewer3.mount();

    expect(harness.resttyInstances.length).toBe(3);
    const instV2 = harness.resttyInstances[1];
    const instV3 = harness.resttyInstances[2];

    const sharedSubs = getActiveOutputSubs("sess-1");
    expect(sharedSubs.length).toBe(3);
    const [subV1, subV2, subV3] = sharedSubs;

    await act(async () => {
      subV1.setState({ status: "live" });
      subV1.onEventRef.current(
        makeFrame(0, "shared$ ", STREAM_FLAG_REPLAY | STREAM_FLAG_PRIMARY_VIEWER, 1),
      );
      subV1.onEventRef.current(
        makeFrame(
          8,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );

      subV2.setState({ status: "live" });
      subV2.onEventRef.current(makeFrame(0, "shared$ ", STREAM_FLAG_REPLAY, 1));
      subV2.onEventRef.current(
        makeFrame(
          8,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE,
          1,
        ),
      );

      subV3.setState({ status: "live" });
      subV3.onEventRef.current(makeFrame(0, "shared$ ", STREAM_FLAG_REPLAY, 1));
      subV3.onEventRef.current(
        makeFrame(
          8,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE,
          1,
        ),
      );
    });

    // Viewer 1 explicitly closes the shared PTY
    await act(async () => {
      findButton(viewer1.container, "End").click();
    });
    await flushAsync();

    expect(sharedSessionExists).toBe(false);
    expect(viewer1.getTabState().sessionId).toBeNull();
    expect(viewer1.container.textContent ?? "").toContain("Session ended.");

    // Path A: Viewer 2 receives ordered STREAM_FLAG_SESSION_EXITED on its output stream
    await act(async () => {
      subV2.onEventRef.current(
        makeFrame(8, "", STREAM_FLAG_SESSION_EXITED, 1),
      );
    });
    await flushAsync(4);

    expect(viewer2.getTabState().sessionId).toBeNull();
    expect(viewer2.container.textContent ?? "").toContain(
      "Process exited with code 0",
    );

    harness.rpcCalls.length = 0;
    await act(async () => {
      expect(instV2.simulateUserInput("v2-after-exit\n")).toBe(false);
    });
    await flushAsync(4);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([]);

    // Path B: Viewer 3's output subscription closes cleanly and getSession reports { exists: false }
    await act(async () => {
      subV3.setState({ status: "closed" });
    });
    await flushAsync();

    expect(viewer3.getTabState().sessionId).toBeNull();
    expect(viewer3.container.textContent ?? "").toContain("Session ended.");
    expect(
      getActiveOutputSubs("sess-1").filter((s) => s.id === subV3.id),
    ).toEqual([]);

    harness.rpcCalls.length = 0;
    await act(async () => {
      expect(instV3.simulateUserInput("v3-after-end\n")).toBe(false);
    });
    await flushAsync(4);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([]);
  });

  it("R6-H1: aborts handover cleanly when staging output subscription errors AFTER staging renderer init succeeds", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");

    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "active-before-r6h1$ ",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
      sub1.onEventRef.current(
        makeFrame(
          20,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    expect(inst1.screen).toBe("active-before-r6h1$ ");

    // Click Restart -> staging canvas mounts AND finishes lifecycle.init() cleanly
    await act(async () => {
      findButton(panel.container, "Restart").click();
    });
    await flushAsync();

    expect(harness.resttyInstances.length).toBe(2);
    const inst2 = harness.resttyInstances[1];
    expect(inst1.destroyed).toBe(false);
    expect(inst2.destroyed).toBe(false);
    expect(inst2.transport.isConnected()).toBe(true);

    const sub2 = requireActiveOutputSub("sess-2");
    expect(sub2.input).toEqual({
      sessionId: "sess-2",
      fromOffset: 0,
      mode: "initial",
      viewerId: expect.any(String),
    });

    // Now reject the staging output subscription with an error AFTER staging renderer is ready
    harness.rpcCalls.length = 0;
    harness.toastError.mockClear();
    await act(async () => {
      sub2.setState({
        status: "error",
        error: new Error("ERR_SUBSCRIPTION_REJECTED"),
      });
    });
    await flushAsync();

    // Handover aborts: staging slot & subscription tear down, ONLY sess-2 closes, sess-1 remains live
    expect(inst2.destroyed).toBe(true);
    expect(sub2.unmounted).toBe(true);
    expect(inst1.destroyed).toBe(false);
    expect(inst1.screen).toBe("active-before-r6h1$ ");
    expect(getActiveOutputSubs("sess-1").length).toBe(1);
    expect(getActiveOutputSubs("sess-2").length).toBe(0);
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(harness.toastError).toHaveBeenCalledTimes(1);

    const closedIds = harness.rpcCalls
      .filter((c) => c.method === "ghostty.session.close")
      .map((c) => c.input.sessionId);
    expect(closedIds).toEqual(["sess-2"]);

    // User typing continues routing untouched to original sess-1
    harness.rpcCalls.length = 0;
    await act(async () => {
      expect(inst1.simulateUserInput("still-on-sess-1\n")).toBe(true);
    });
    await flushAsync(4);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: { sessionId: "sess-1", data: "still-on-sess-1\n" },
      },
    ]);
  });

  it("R6-M1: aborts handover immediately when staging buffer exceeds 512 KiB before staging renderer finishes init", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");

    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "active-before-overflow$ ",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
      sub1.onEventRef.current(
        makeFrame(
          24,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    expect(inst1.screen).toBe("active-before-overflow$ ");

    // Hold staging Restty lifecycle.init() pending while provisional output overflows 512 KiB
    let releaseStagingInit!: () => void;
    const stagingInitGate = new Promise<void>((resolve) => {
      releaseStagingInit = resolve;
    });
    harness.nextResttyInitGate = stagingInitGate;

    await act(async () => {
      findButton(panel.container, "Restart").click();
    });
    await flushAsync();

    expect(harness.resttyInstances.length).toBe(2);
    const inst2 = harness.resttyInstances[1];
    expect(inst2.destroyed).toBe(false);
    expect(inst2.transport.isConnected()).toBe(false);

    const sub2 = requireActiveOutputSub("sess-2");

    harness.rpcCalls.length = 0;
    harness.toastError.mockClear();

    const chunk300k = new Uint8Array(300 * 1024);
    chunk300k.fill(0x41);
    await act(async () => {
      sub2.setState({ status: "live" });
      sub2.onEventRef.current(
        makeFrame(
          0,
          chunk300k,
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
      sub2.onEventRef.current(
        makeFrame(
          chunk300k.byteLength,
          chunk300k,
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync();

    // Release the pending init gate late -> disposed staging canvas must never promote a blank terminal
    releaseStagingInit();
    await flushAsync(4);

    expect(inst2.destroyed).toBe(true);
    expect(sub2.unmounted).toBe(true);
    expect(inst1.destroyed).toBe(false);
    expect(inst1.screen).toBe("active-before-overflow$ ");
    expect(getActiveOutputSubs("sess-1").length).toBe(1);
    expect(getActiveOutputSubs("sess-2").length).toBe(0);
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(harness.toastError).toHaveBeenCalledTimes(1);

    const closedIds = harness.rpcCalls
      .filter((c) => c.method === "ghostty.session.close")
      .map((c) => c.input.sessionId);
    expect(closedIds).toEqual(["sess-2"]);

    // Original active session continues accepting user input
    harness.rpcCalls.length = 0;
    await act(async () => {
      expect(inst1.simulateUserInput("still-intact\n")).toBe(true);
    });
    await flushAsync(4);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: { sessionId: "sess-1", data: "still-intact\n" },
      },
    ]);
  });

  it("R6-M2: preserves mode='initial' across retries before REPLAY_END (both before frame 0 and after partial offset > 0) and answers unseen startup DA1 query", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");
    expect(sub1.input).toEqual({
      sessionId: "sess-1",
      fromOffset: 0,
      mode: "initial",
      viewerId: expect.any(String),
    });

    // Case 1: Initial subscription errors BEFORE frame 0 (appliedOffset === 0, before REPLAY_END)
    await act(async () => {
      sub1.setState({
        status: "error",
        error: new Error("ERR_BACKPRESSURE_OVERFLOW:0"),
      });
    });
    await flushAsync();

    const sub2 = requireActiveOutputSub("sess-1");
    expect(sub2.id).not.toBe(sub1.id);
    expect(sub2.input).toEqual({
      sessionId: "sess-1",
      fromOffset: 0,
      mode: "initial",
      viewerId: expect.any(String),
    });

    // Case 2: Partial startup output delivered (offset 0..6, NO REPLAY_END yet), then clean disconnect
    await act(async () => {
      sub2.setState({ status: "live" });
      sub2.onEventRef.current(
        makeFrame(
          0,
          "boot: ",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    expect(inst1.screen).toBe("boot: ");

    await act(async () => {
      sub2.setState({ status: "closed" });
    });
    await flushAsync();

    // Retry preserves mode="initial" from appliedOffset=6 because REPLAY_END has not been applied yet
    const sub3 = requireActiveOutputSub("sess-1");
    expect(sub3.id).not.toBe(sub2.id);
    expect(sub3.input).toEqual({
      sessionId: "sess-1",
      fromOffset: 6,
      mode: "initial",
      viewerId: expect.any(String),
    });

    // Remaining unseen startup bytes carry a DA1 query -> primary viewer answers immediately
    harness.rpcCalls.length = 0;
    await act(async () => {
      sub3.setState({ status: "live" });
      sub3.onEventRef.current(
        makeFrame(
          6,
          "probe\x1b[c",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_PRIMARY_VIEWER,
          2,
        ),
      );
      sub3.onEventRef.current(
        makeFrame(
          14,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          2,
        ),
      );
    });
    await flushAsync(8);

    expect(inst1.screen).toBe("boot: probe\x1b[c");
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: {
          sessionId: "sess-1",
          data: "\x1b[?62;1;2;6c",
          replyId: "startup:da1:0",
        },
      },
    ]);

    // Once REPLAY_END has been applied, subsequent reconnect switches to mode="continue" (not "initial")
    await act(async () => {
      sub3.setState({ status: "closed" });
    });
    await flushAsync();

    const sub4 = requireActiveOutputSub("sess-1");
    expect(sub4.id).not.toBe(sub3.id);
    expect(sub4.input).toEqual({
      sessionId: "sess-1",
      fromOffset: 14,
      mode: "continue",
      viewerId: expect.any(String),
    });
  });

  it("R7-H1: resumes wrapped-ring stale reconnects in continue mode from appliedOffset without resetting emulator or showing historyGap", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");

    // Complete initial startup and advance live appliedOffset to 2000 (past wrapped ringStartOffset=500)
    const body1992 = "X".repeat(1992);
    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "prompt$ ",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
      sub1.onEventRef.current(
        makeFrame(8, body1992, STREAM_FLAG_PRIMARY_VIEWER, 1),
      );
    });
    await flushAsync(4);

    const screenBeforeReconnect = inst1.screen;
    expect(screenBeforeReconnect.length).toBe(2000);
    expect(inst1.clearedCount).toBe(0);

    // Paseo reconnect re-sends stale initial input (fromOffset: 0) after ring wrapped to 500 -> ERR_OFFSET_GAP:500
    await act(async () => {
      sub1.setState({
        status: "error",
        error: new Error("ERR_OFFSET_GAP:500"),
      });
    });
    await flushAsync();

    // Must NOT reset/clear emulator or surface historyGap; must resume seamlessly at appliedOffset=2000 in "continue" mode
    const subResumed = requireActiveOutputSub("sess-1");
    expect(subResumed.id).not.toBe(sub1.id);
    expect(subResumed.input).toEqual({
      sessionId: "sess-1",
      fromOffset: 2000,
      mode: "continue",
      viewerId: expect.any(String),
    });
    expect(inst1.clearedCount).toBe(0);
    expect(inst1.screen).toBe(screenBeforeReconnect);
    expect(panel.container.textContent ?? "").not.toContain(
      "Some terminal output was dropped",
    );

    // Post-reconnect live output appends cleanly right after offset 2000
    await act(async () => {
      subResumed.setState({ status: "live" });
      subResumed.onEventRef.current(
        makeFrame(2000, "-post-reconnect\n", STREAM_FLAG_PRIMARY_VIEWER, 2),
      );
    });
    await flushAsync(4);

    expect(inst1.clearedCount).toBe(0);
    expect(inst1.screen).toBe(`${screenBeforeReconnect}-post-reconnect\n`);
  });

  it("R7-M1: sends ghostty.session.ack-initial ONLY after primary processes startup boundary and DA1 replies, never on secondary or aborted staging slots", async () => {
    const primary = createPanelHarness();
    await primary.mount();

    const subPrimary = requireActiveOutputSub("sess-1");
    harness.rpcCalls.length = 0;

    // Buffered startup DA1 query BEFORE REPLAY_END -> answers DA1 immediately, does NOT ack initial yet
    await act(async () => {
      subPrimary.setState({ status: "live" });
      subPrimary.onEventRef.current(
        makeFrame(
          0,
          "boot\x1b[c",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_PRIMARY_VIEWER,
          3,
        ),
      );
    });
    await flushAsync(4);

    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: {
          sessionId: "sess-1",
          data: "\x1b[?62;1;2;6c",
          replyId: "startup:da1:0",
        },
      },
    ]);
    expect(
      harness.rpcCalls.filter(
        (c) => c.method === "ghostty.session.ack-initial",
      ),
    ).toEqual([]);

    // Final startup frame carrying another DA1 query + REPLAY_END -> DA1 writeInput MUST precede ack-initial
    harness.rpcCalls.length = 0;
    await act(async () => {
      subPrimary.onEventRef.current(
        makeFrame(
          7,
          "end\x1b[c",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          3,
        ),
      );
    });
    await flushAsync(8);

    const writeIdx = harness.rpcCalls.findIndex(
      (c) =>
        c.method === "ghostty.session.write" &&
        c.input.sessionId === "sess-1" &&
        c.input.data === "\x1b[?62;1;2;6c" &&
        c.input.replyId === "startup:da1:1",
    );
    const ackIdx = harness.rpcCalls.findIndex(
      (c) => c.method === "ghostty.session.ack-initial",
    );
    expect(writeIdx).toBeGreaterThanOrEqual(0);
    expect(ackIdx).toBeGreaterThan(writeIdx);
    expect(
      harness.rpcCalls.filter(
        (c) => c.method === "ghostty.session.ack-initial",
      ),
    ).toEqual([
      {
        method: "ghostty.session.ack-initial",
        input: {
          sessionId: "sess-1",
          streamGeneration: 3,
          appliedOffset: 13,
        },
      },
    ]);

    // Secondary viewer receiving REPLAY_END | INITIAL without PRIMARY_VIEWER MUST NOT ack initial
    const secondary = createPanelHarness("sess-1");
    await secondary.mount();
    const sharedSubs = getActiveOutputSubs("sess-1");
    expect(sharedSubs.length).toBe(2);
    const subSecondary = sharedSubs[1];

    harness.rpcCalls.length = 0;
    await act(async () => {
      subSecondary.setState({ status: "live" });
      subSecondary.onEventRef.current(
        makeFrame(
          0,
          "boot",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE,
          4,
        ),
      );
    });
    await flushAsync(4);

    expect(
      harness.rpcCalls.filter(
        (c) => c.method === "ghostty.session.ack-initial",
      ),
    ).toEqual([]);

    // Aborted pre-ready staging slot MUST NEVER send ack-initial even if boundary arrived before abort
    let releaseStagingInit!: () => void;
    const stagingGate = new Promise<void>((resolve) => {
      releaseStagingInit = resolve;
    });
    harness.nextResttyInitGate = stagingGate;

    await act(async () => {
      findButton(primary.container, "Restart").click();
    });
    await flushAsync();

    const subStaging = requireActiveOutputSub("sess-2");
    harness.rpcCalls.length = 0;
    await act(async () => {
      subStaging.setState({ status: "live" });
      subStaging.onEventRef.current(
        makeFrame(
          0,
          "provisional\x1b[c",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
      subStaging.setState({
        status: "error",
        error: new Error("ERR_STAGING_ABORTED"),
      });
    });
    await flushAsync();

    releaseStagingInit();
    await flushAsync(4);

    expect(
      harness.rpcCalls.filter(
        (c) => c.method === "ghostty.session.ack-initial",
      ),
    ).toEqual([]);
  });

  it("R7-M2: aborts staging handover on status error after output boundary, and isolates active status errors without disrupting live output", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");
    const statusSub1 = requireActiveStatusSub("sess-1");

    await act(async () => {
      sub1.setState({ status: "live" });
      statusSub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "active-r7m2$ ",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync(4);
    expect(inst1.screen).toBe("active-r7m2$ ");

    // Part A (Staging): staging renderer ready + staging output delivers REPLAY_END | SESSION_ALIVE,
    // THEN staging status subscription rejects -> MUST abort handover and keep sess-1 live
    await act(async () => {
      findButton(panel.container, "Restart").click();
    });
    await flushAsync();

    expect(harness.resttyInstances.length).toBe(2);
    const inst2 = harness.resttyInstances[1];
    expect(inst2.transport.isConnected()).toBe(true);

    const sub2 = requireActiveOutputSub("sess-2");
    const statusSub2 = requireActiveStatusSub("sess-2");

    harness.rpcCalls.length = 0;
    harness.toastError.mockClear();

    await act(async () => {
      sub2.setState({ status: "live" });
      sub2.onEventRef.current(
        makeFrame(
          0,
          "staged$ ",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync(8);

    // Still gated on statusSub2 -> original sess-1 untouched
    expect(inst1.destroyed).toBe(false);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.close"),
    ).toEqual([]);

    // Reject staging status subscription
    await act(async () => {
      statusSub2.setState({
        status: "error",
        error: new Error("ERR_STATUS_SUB_REJECTED"),
      });
    });
    await flushAsync();

    expect(inst2.destroyed).toBe(true);
    expect(sub2.unmounted).toBe(true);
    expect(statusSub2.unmounted).toBe(true);
    expect(inst1.destroyed).toBe(false);
    expect(inst1.screen).toBe("active-r7m2$ ");
    expect(getActiveOutputSubs("sess-1").length).toBe(1);
    expect(getActiveOutputSubs("sess-2").length).toBe(0);
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(harness.toastError).toHaveBeenCalledTimes(1);

    const closedIds = harness.rpcCalls
      .filter((c) => c.method === "ghostty.session.close")
      .map((c) => c.input.sessionId);
    expect(closedIds).toEqual(["sess-2"]);

    // User typing still routes cleanly to sess-1
    harness.rpcCalls.length = 0;
    await act(async () => {
      expect(inst1.simulateUserInput("after-staging-status-fail\n")).toBe(true);
    });
    await flushAsync(4);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: { sessionId: "sess-1", data: "after-staging-status-fail\n" },
      },
    ]);

    // Part B (Active): status subscription errors while output subscription stays "live" ->
    // panel stays connected, retries ONLY status subscription, and keeps output + input uninterrupted
    const activeOutputIdBefore = sub1.id;
    const activeStatusBefore = requireActiveStatusSub("sess-1");
    expect(activeStatusBefore.id).toBe(statusSub1.id);

    await act(async () => {
      activeStatusBefore.setState({
        status: "error",
        error: new Error("transient status channel failure"),
      });
    });
    await flushAsync();

    const activeOutputAfter = requireActiveOutputSub("sess-1");
    expect(activeOutputAfter.id).toBe(activeOutputIdBefore);
    expect(sub1.unmounted).toBe(false);

    const retriedStatusSub = requireActiveStatusSub("sess-1");
    expect(retriedStatusSub.id).not.toBe(activeStatusBefore.id);
    expect(activeStatusBefore.unmounted).toBe(true);
    expect(panel.container.textContent ?? "").not.toContain("Terminal error:");

    // Live output rendering AND user input continue uninterrupted on sess-1
    harness.rpcCalls.length = 0;
    await act(async () => {
      sub1.onEventRef.current(
        makeFrame(13, "still-streaming\n", STREAM_FLAG_PRIMARY_VIEWER, 1),
      );
      expect(inst1.simulateUserInput("echo healthy\n")).toBe(true);
      retriedStatusSub.setState({ status: "live" });
    });
    await flushAsync(4);

    expect(inst1.screen).toBe("active-r7m2$ still-streaming\n");
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: { sessionId: "sess-1", data: "echo healthy\n" },
      },
    ]);
  });

  it("R8-H1: retries transient staging startup replies with identical replyId before ack-initial/promotion, and aborts handover on permanent reply failure", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");
    const statusSub1 = requireActiveStatusSub("sess-1");

    await act(async () => {
      sub1.setState({ status: "live" });
      statusSub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "active-r8h1$ ",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync(8);

    // Part A: sess-2 startup DA1 reply fails once with { ok: false }, then succeeds on retry with SAME replyId
    let sess2WriteAttempts = 0;
    harness.customRpcHandlers.set("ghostty.session.write", (input) => {
      if (input.sessionId === "sess-2") {
        sess2WriteAttempts += 1;
        if (sess2WriteAttempts === 1) {
          return { ok: false, error: "transient write backpressure" };
        }
      }
      if (input.sessionId === "sess-3") {
        return { ok: false, error: "permanent pty write failure" };
      }
      return { ok: true, error: null };
    });

    await act(async () => {
      findButton(panel.container, "Restart").click();
    });
    await flushAsync();

    const inst2 = harness.resttyInstances[1];
    const sub2 = requireActiveOutputSub("sess-2");
    const statusSub2 = requireActiveStatusSub("sess-2");

    harness.rpcCalls.length = 0;
    await act(async () => {
      sub2.setState({ status: "live" });
      statusSub2.setState({ status: "live" });
      sub2.onEventRef.current(
        makeFrame(
          0,
          "boot2\x1b[c",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync(4);

    // After first failed write (before 50ms retry), ack-initial & confirm-handover MUST NOT have fired yet
    expect(sess2WriteAttempts).toBe(1);
    expect(inst1.destroyed).toBe(false);
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.session.ack-initial" ||
          c.method === "ghostty.session.confirm-handover",
      ),
    ).toEqual([]);

    // Wait for backoff retry -> accepted write -> ack-initial -> confirm-handover -> promotion
    await waitForCondition(() => inst1.destroyed);

    expect(inst1.destroyed).toBe(true);
    expect(inst2.destroyed).toBe(false);
    expect(panel.getTabState().sessionId).toBe("sess-2");

    const sess2Writes = harness.rpcCalls.filter(
      (c) =>
        c.method === "ghostty.session.write" && c.input.sessionId === "sess-2",
    );
    expect(sess2Writes).toEqual([
      {
        method: "ghostty.session.write",
        input: {
          sessionId: "sess-2",
          data: "\x1b[?62;1;2;6c",
          replyId: "startup:da1:0",
        },
      },
      {
        method: "ghostty.session.write",
        input: {
          sessionId: "sess-2",
          data: "\x1b[?62;1;2;6c",
          replyId: "startup:da1:0",
        },
      },
    ]);

    const secondWriteIdx = harness.rpcCalls.lastIndexOf(sess2Writes[1]);
    const ackIdx = harness.rpcCalls.findIndex(
      (c) =>
        c.method === "ghostty.session.ack-initial" &&
        c.input.sessionId === "sess-2",
    );
    const confirmIdx = harness.rpcCalls.findIndex(
      (c) =>
        c.method === "ghostty.session.confirm-handover" &&
        c.input.sessionId === "sess-2",
    );
    const closeOldIdx = harness.rpcCalls.findIndex(
      (c) =>
        c.method === "ghostty.session.close" && c.input.sessionId === "sess-1",
    );
    expect(ackIdx).toBeGreaterThan(secondWriteIdx);
    expect(confirmIdx).toBeGreaterThan(ackIdx);
    expect(closeOldIdx).toBeGreaterThan(confirmIdx);

    // Part B: permanent startup reply failure on sess-3 exhausts retries, aborts handover,
    // never calls ack-initial or confirm-handover, and keeps sess-2 alive
    harness.rpcCalls.length = 0;
    harness.toastError.mockClear();

    await act(async () => {
      findButton(panel.container, "Restart").click();
    });
    await flushAsync();

    const inst3 = harness.resttyInstances[2];
    const sub3 = requireActiveOutputSub("sess-3");
    const statusSub3 = requireActiveStatusSub("sess-3");

    await act(async () => {
      sub3.setState({ status: "live" });
      statusSub3.setState({ status: "live" });
      sub3.onEventRef.current(
        makeFrame(
          0,
          "boot3\x1b[c",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });

    await waitForCondition(() => inst3.destroyed);

    const sess3Writes = harness.rpcCalls.filter(
      (c) =>
        c.method === "ghostty.session.write" && c.input.sessionId === "sess-3",
    );
    expect(sess3Writes.length).toBe(4);
    expect(sess3Writes.every((w) => w.input.replyId === "startup:da1:0")).toBe(
      true,
    );
    expect(
      harness.rpcCalls.filter(
        (c) =>
          (c.method === "ghostty.session.ack-initial" ||
            c.method === "ghostty.session.confirm-handover") &&
          c.input.sessionId === "sess-3",
      ),
    ).toEqual([]);
    expect(
      harness.rpcCalls
        .filter((c) => c.method === "ghostty.session.close")
        .map((c) => c.input.sessionId),
    ).toEqual(["sess-3"]);
    expect(inst2.destroyed).toBe(false);
    expect(panel.getTabState().sessionId).toBe("sess-2");
    expect(harness.toastError).toHaveBeenCalledTimes(1);

    // Original sess-2 continues accepting user input untouched
    harness.rpcCalls.length = 0;
    await act(async () => {
      expect(inst2.simulateUserInput("still-sess-2\n")).toBe(true);
    });
    await flushAsync(4);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: { sessionId: "sess-2", data: "still-sess-2\n" },
      },
    ]);
  });

  it("R8-M1: handles out-of-band STREAM_FLAG_STARTUP_PROBE on promoted secondary without mutating canvas or appliedOffset, then sends ack-initial", async () => {
    const panel = createPanelHarness("sess-shared");
    await panel.mount();

    const inst = harness.resttyInstances[0];
    const sub = requireActiveOutputSub("sess-shared");

    // Attach initially as a secondary viewer (no STREAM_FLAG_PRIMARY_VIEWER)
    await act(async () => {
      sub.setState({ status: "live" });
      sub.onEventRef.current(makeFrame(0, "banner$", STREAM_FLAG_REPLAY, 2));
      sub.onEventRef.current(
        makeFrame(
          7,
          "",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE,
          2,
        ),
      );
    });
    await flushAsync(4);
    expect(inst.screen).toBe("banner$");

    // Server promotes this secondary viewer while initial attach is unacked by sending STREAM_FLAG_STARTUP_PROBE
    harness.rpcCalls.length = 0;
    await act(async () => {
      sub.onEventRef.current(
        makeFrame(
          7,
          "ignored-probe-text\x1b[c\x1b[5n",
          STREAM_FLAG_PRIMARY_VIEWER |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_STARTUP_PROBE |
            STREAM_FLAG_SESSION_ALIVE,
          5,
        ),
      );
    });
    await flushAsync(8);

    // Probe payload MUST NOT be fed to the emulator canvas
    expect(inst.screen).toBe("banner$");

    const probeWrites = harness.rpcCalls.filter(
      (c) => c.method === "ghostty.session.write",
    );
    expect(probeWrites).toEqual([
      {
        method: "ghostty.session.write",
        input: {
          sessionId: "sess-shared",
          data: "\x1b[?62;22c",
          replyId: "startup:da1:0",
        },
      },
      {
        method: "ghostty.session.write",
        input: {
          sessionId: "sess-shared",
          data: "\x1b[0n",
          replyId: "startup:dsr:0",
        },
      },
    ]);

    const lastWriteIdx = harness.rpcCalls.lastIndexOf(probeWrites[1]);
    const ackIdx = harness.rpcCalls.findIndex(
      (c) => c.method === "ghostty.session.ack-initial",
    );
    expect(ackIdx).toBeGreaterThan(lastWriteIdx);
    expect(
      harness.rpcCalls.filter(
        (c) => c.method === "ghostty.session.ack-initial",
      ),
    ).toEqual([
      {
        method: "ghostty.session.ack-initial",
        input: {
          sessionId: "sess-shared",
          streamGeneration: 5,
          appliedOffset: 7,
        },
      },
    ]);

    // Subsequent live output at offset 7 appends cleanly proving appliedOffset was NOT mutated by the probe
    await act(async () => {
      sub.onEventRef.current(
        makeFrame(7, "after-probe\n", STREAM_FLAG_PRIMARY_VIEWER, 5),
      );
    });
    await flushAsync(4);
    expect(inst.screen).toBe("banner$after-probe\n");
  });

  it("R8-M2: gates handover promotion on fresh confirm-handover RPC and aborts on confirmed:false or offline readiness revocation", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");
    const statusSub1 = requireActiveStatusSub("sess-1");

    await act(async () => {
      sub1.setState({ status: "live" });
      statusSub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "active-r8m2$ ",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync(8);

    // Part A: confirm-handover stays pending, then returns { ok: true, confirmed: false }
    let resolveConfirmA!: (value: {
      ok: boolean;
      confirmed: boolean;
      reason: string | null;
    }) => void;
    harness.customRpcHandlers.set(
      "ghostty.session.confirm-handover",
      () =>
        new Promise((resolve) => {
          resolveConfirmA = resolve;
        }),
    );

    await act(async () => {
      findButton(panel.container, "Restart").click();
    });
    await flushAsync();

    const inst2 = harness.resttyInstances[1];
    const sub2 = requireActiveOutputSub("sess-2");
    const statusSub2 = requireActiveStatusSub("sess-2");

    harness.rpcCalls.length = 0;
    harness.toastError.mockClear();

    await act(async () => {
      sub2.setState({ status: "live" });
      statusSub2.setState({ status: "live" });
      sub2.onEventRef.current(
        makeFrame(
          0,
          "staged2$ ",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync(12);

    // While confirm-handover is in flight, original sess-1 stays active and unclosed
    const confirmCallsA = harness.rpcCalls.filter(
      (c) => c.method === "ghostty.session.confirm-handover",
    );
    expect(confirmCallsA).toEqual([
      {
        method: "ghostty.session.confirm-handover",
        input: {
          sessionId: "sess-2",
          outputViewerId: sub2.input.viewerId,
          statusViewerId: statusSub2.input.viewerId,
          requireInitialAck: true,
        },
      },
    ]);
    expect(inst1.destroyed).toBe(false);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.close"),
    ).toEqual([]);

    // Reject confirmation -> handover aborts, ONLY sess-2 closes, sess-1 remains live
    await act(async () => {
      resolveConfirmA({
        ok: true,
        confirmed: false,
        reason: "Status viewer not registered",
      });
    });
    await flushAsync(8);

    expect(inst2.destroyed).toBe(true);
    expect(inst1.destroyed).toBe(false);
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(
      harness.rpcCalls
        .filter((c) => c.method === "ghostty.session.close")
        .map((c) => c.input.sessionId),
    ).toEqual(["sess-2"]);
    expect(harness.toastError).toHaveBeenCalledTimes(1);

    // Part B: browser "offline" event fires while confirm-handover is in flight -> revokes readiness
    let resolveConfirmB!: (value: {
      ok: boolean;
      confirmed: boolean;
      reason: string | null;
    }) => void;
    harness.customRpcHandlers.set(
      "ghostty.session.confirm-handover",
      () =>
        new Promise((resolve) => {
          resolveConfirmB = resolve;
        }),
    );

    await act(async () => {
      findButton(panel.container, "Restart").click();
    });
    await flushAsync();

    const inst3 = harness.resttyInstances[2];
    const sub3 = requireActiveOutputSub("sess-3");
    const statusSub3 = requireActiveStatusSub("sess-3");

    harness.rpcCalls.length = 0;
    harness.toastError.mockClear();

    await act(async () => {
      sub3.setState({ status: "live" });
      statusSub3.setState({ status: "live" });
      sub3.onEventRef.current(
        makeFrame(
          0,
          "staged3$ ",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync(12);

    // Verify confirm-handover is actively in flight before dispatching "offline"
    expect(
      harness.rpcCalls.filter(
        (c) => c.method === "ghostty.session.confirm-handover",
      ).length,
    ).toBe(1);

    // Dispatch browser "offline" while confirm-handover is pending, then resolve confirmed: true
    await act(async () => {
      const globals = getTestGlobals();
      expect(typeof globals.dispatchEvent).toBe("function");
      expect(typeof globals.Event).toBe("function");
      globals.dispatchEvent!(new globals.Event!("offline"));
      resolveConfirmB({ ok: true, confirmed: true, reason: null });
    });
    await flushAsync(8);

    expect(inst3.destroyed).toBe(true);
    expect(inst1.destroyed).toBe(false);
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(
      harness.rpcCalls
        .filter((c) => c.method === "ghostty.session.close")
        .map((c) => c.input.sessionId),
    ).toEqual(["sess-3"]);
  });

  it("R8-M3: preserves canvas and subscribe mode on ERR_OFFSET_GAP when appliedOffset >= ringStartOffset during partial reconstruction and pending initial attach", async () => {
    // Part A: Partial reconstruction (mode="reconstruct", NO REPLAY_END yet)
    const reconstructPanel = createPanelHarness("sess-reconstruct");
    await reconstructPanel.mount();

    const instRec = harness.resttyInstances[0];
    const subRec1 = requireActiveOutputSub("sess-reconstruct");
    expect(subRec1.input).toEqual({
      sessionId: "sess-reconstruct",
      fromOffset: 0,
      mode: "reconstruct",
      viewerId: expect.any(String),
    });

    const partial1000 = "R".repeat(1000);
    await act(async () => {
      subRec1.setState({ status: "live" });
      subRec1.onEventRef.current(
        makeFrame(
          0,
          partial1000,
          STREAM_FLAG_REPLAY | STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync(4);
    expect(instRec.screen.length).toBe(1000);
    expect(instRec.clearedCount).toBe(0);

    // Ring wrapped to 500 while partial reconstruction is already at 1000 -> MUST preserve canvas & stay in "reconstruct"
    await act(async () => {
      subRec1.setState({
        status: "error",
        error: new Error("ERR_OFFSET_GAP:500"),
      });
    });
    await flushAsync();

    const subRec2 = requireActiveOutputSub("sess-reconstruct");
    expect(subRec2.id).not.toBe(subRec1.id);
    expect(subRec2.input).toEqual({
      sessionId: "sess-reconstruct",
      fromOffset: 1000,
      mode: "reconstruct",
      viewerId: expect.any(String),
    });
    expect(instRec.clearedCount).toBe(0);
    expect(instRec.screen).toBe(partial1000);

    // Historical DA1 query in remaining reconstruction stream MUST STILL be suppressed
    harness.rpcCalls.length = 0;
    await act(async () => {
      subRec2.setState({ status: "live" });
      subRec2.onEventRef.current(
        makeFrame(
          1000,
          "hist\x1b[c",
          STREAM_FLAG_REPLAY | STREAM_FLAG_PRIMARY_VIEWER,
          2,
        ),
      );
    });
    await flushAsync(4);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([]);

    // Part B: Pending initial attach (mode="initial", NO REPLAY_END yet)
    const initialPanel = createPanelHarness();
    await initialPanel.mount();

    const instInit = harness.resttyInstances[1];
    const subInit1 = requireActiveOutputSub("sess-1");
    expect(subInit1.input).toEqual({
      sessionId: "sess-1",
      fromOffset: 0,
      mode: "initial",
      viewerId: expect.any(String),
    });

    const boot1000 = "B".repeat(1000);
    await act(async () => {
      subInit1.setState({ status: "live" });
      subInit1.onEventRef.current(
        makeFrame(
          0,
          boot1000,
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync(4);
    expect(instInit.clearedCount).toBe(0);

    // ERR_OFFSET_GAP:500 while appliedOffset=1000 and initial attach is pending -> preserve canvas & keep mode="initial"
    await act(async () => {
      subInit1.setState({
        status: "error",
        error: new Error("ERR_OFFSET_GAP:500"),
      });
    });
    await flushAsync();

    const subInit2 = requireActiveOutputSub("sess-1");
    expect(subInit2.id).not.toBe(subInit1.id);
    expect(subInit2.input).toEqual({
      sessionId: "sess-1",
      fromOffset: 1000,
      mode: "initial",
      viewerId: expect.any(String),
    });
    expect(instInit.clearedCount).toBe(0);
    expect(instInit.screen).toBe(boot1000);

    // Remaining initial startup frame carrying DA1 + REPLAY_END still answers DA1 and acknowledges initial attach
    harness.rpcCalls.length = 0;
    await act(async () => {
      subInit2.setState({ status: "live" });
      subInit2.onEventRef.current(
        makeFrame(
          1000,
          "init\x1b[c",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          2,
        ),
      );
    });
    await flushAsync(8);

    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: {
          sessionId: "sess-1",
          data: "\x1b[?62;1;2;6c",
          replyId: "startup:da1:0",
        },
      },
    ]);
    expect(
      harness.rpcCalls.filter(
        (c) => c.method === "ghostty.session.ack-initial",
      ),
    ).toEqual([
      {
        method: "ghostty.session.ack-initial",
        input: {
          sessionId: "sess-1",
          streamGeneration: 2,
          appliedOffset: 1007,
        },
      },
    ]);
  });

  it("R8-M4: retries failed resizes without suppressing identical dimensions, flushes desired size on recovery, and coalesces newer in-flight sizes", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");

    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "resize-ready$ ",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync(8);

    // Fail resize RPCs initially so (100, 30) is NOT cached as acknowledged
    let allowResizeSuccess = false;
    harness.customRpcHandlers.set("ghostty.session.resize", () => {
      if (!allowResizeSuccess) {
        return { ok: false, error: "PTY control stream closed" };
      }
      return { ok: true, error: null };
    });

    harness.rpcCalls.length = 0;
    await act(async () => {
      inst1.simulateResize(100, 30);
    });
    await flushAsync(4);

    // Re-requesting the EXACT same (100, 30) after failure MUST NOT be suppressed
    await act(async () => {
      inst1.simulateResize(100, 30);
    });
    await flushAsync(4);

    const failedResizeCalls = harness.rpcCalls.filter(
      (c) => c.method === "ghostty.session.resize",
    );
    expect(failedResizeCalls).toEqual([
      {
        method: "ghostty.session.resize",
        input: { sessionId: "sess-1", cols: 100, rows: 30 },
      },
      {
        method: "ghostty.session.resize",
        input: { sessionId: "sess-1", cols: 100, rows: 30 },
      },
    ]);

    // Once transport recovers (live reconnect), desired (100, 30) flushes immediately and becomes acknowledged
    allowResizeSuccess = true;
    harness.rpcCalls.length = 0;
    await act(async () => {
      sub1.setState({ status: "connecting" });
    });
    await flushAsync(2);
    await act(async () => {
      sub1.setState({ status: "live" });
    });
    await flushAsync(6);

    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.resize"),
    ).toEqual([
      {
        method: "ghostty.session.resize",
        input: { sessionId: "sess-1", cols: 100, rows: 30 },
      },
    ]);

    // Now that (100, 30) IS acknowledged, identical (100, 30) IS deduplicated
    harness.rpcCalls.length = 0;
    await act(async () => {
      inst1.simulateResize(100, 30);
    });
    await flushAsync(4);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.resize"),
    ).toEqual([]);

    // Automatic bounded timer retry: first attempt for (105, 31) fails, timer retries and succeeds
    let autoRetryAttempts = 0;
    harness.customRpcHandlers.set("ghostty.session.resize", () => {
      autoRetryAttempts += 1;
      if (autoRetryAttempts === 1) {
        return { ok: false, error: "transient resize failure" };
      }
      return { ok: true, error: null };
    });

    harness.rpcCalls.length = 0;
    await act(async () => {
      inst1.simulateResize(105, 31);
    });
    await flushAsync(4);
    expect(autoRetryAttempts).toBe(1);

    await waitForCondition(() => autoRetryAttempts >= 2);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.resize"),
    ).toEqual([
      {
        method: "ghostty.session.resize",
        input: { sessionId: "sess-1", cols: 105, rows: 31 },
      },
      {
        method: "ghostty.session.resize",
        input: { sessionId: "sess-1", cols: 105, rows: 31 },
      },
    ]);

    // In-flight coalescing: resize(90, 28) is held in flight while resize(140, 42) arrives ->
    // (140, 42) flushes immediately once (90, 28) resolves
    let resolveInFlightResize!: (value: { ok: boolean; error: null }) => void;
    let resizeCallNum = 0;
    harness.customRpcHandlers.set("ghostty.session.resize", () => {
      resizeCallNum += 1;
      if (resizeCallNum === 1) {
        return new Promise((resolve) => {
          resolveInFlightResize = resolve;
        });
      }
      return { ok: true, error: null };
    });

    harness.rpcCalls.length = 0;
    await act(async () => {
      inst1.simulateResize(90, 28);
    });
    await flushAsync(2);
    await act(async () => {
      inst1.simulateResize(140, 42);
    });
    await flushAsync(2);

    // Only (90, 28) sent while in flight
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.resize"),
    ).toEqual([
      {
        method: "ghostty.session.resize",
        input: { sessionId: "sess-1", cols: 90, rows: 28 },
      },
    ]);

    // Resolving (90, 28) immediately flushes latest desired (140, 42)
    await act(async () => {
      resolveInFlightResize({ ok: true, error: null });
    });
    await flushAsync(8);

    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.resize"),
    ).toEqual([
      {
        method: "ghostty.session.resize",
        input: { sessionId: "sess-1", cols: 90, rows: 28 },
      },
      {
        method: "ghostty.session.resize",
        input: { sessionId: "sess-1", cols: 140, rows: 42 },
      },
    ]);
  });

  it("Bug #1 regression: preserves restty paneDom classes, applies theme-matched paneStyles, enforces full-bleed styles, and disables autoResize", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    expect(harness.resttyInstances.length).toBe(1);
    const inst = harness.resttyInstances[0];

    expect(inst.config.surface?.paneDom).toEqual({
      paneClassName: "pane ghostty-pane xterm",
      canvasClassName: "pane-canvas ghostty-canvas",
      imeInputClassName:
        "pane-ime-input restty-pane-ime-input ghostty-ime-input",
    });
    expect(inst.config.surface?.paneStyles).toEqual({
      paneBackground: "#111318",
      splitBackground: "#111318",
      inactivePaneOpacity: 1,
      activePaneOpacity: 1,
    });
    const terminalConfig =
      typeof inst.config.terminal === "function"
        ? inst.config.terminal({} as never)
        : inst.config.terminal;
    expect(terminalConfig?.autoResize).toBe(false);

    expect(inst.paneContainer.className).toBe("pane ghostty-pane xterm");
    expect(inst.canvas.className).toBe("pane-canvas ghostty-canvas");
    expect(inst.paneContainer.style.width).toBe("100%");
    expect(inst.paneContainer.style.height).toBe("100%");
    expect(inst.canvas.style.width).toBe("100%");
    expect(inst.canvas.style.height).toBe("100%");
    expect(inst.canvas.style.display).toBe("block");
  });

  it("Bug #2 regression (visibility & resize guard): pauses restty, skips updateSize, and drops 10x4 resize while hidden under display:none or visibilityState:hidden, then resumes & refits on restore", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");
    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "vis-ok$ ",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync(6);

    const globals = getTestGlobals();
    expect(typeof globals.dispatchEvent).toBe("function");
    expect(typeof globals.Event).toBe("function");

    // Path A: Paseo <RetainedPanel> toggles ancestor display: "none"
    expect(inst1.paused).toBe(false);
    harness.rpcCalls.length = 0;

    await act(async () => {
      panel.container.style.display = "none";
      globals.dispatchEvent!(new globals.Event!("resize"));
    });
    await flushAsync(4);

    expect(inst1.paused).toBe(true);
    const updateCallsWhileHidden = inst1.updateSizeCalls;

    // Further resize events and 1x1 PTY shrink while hidden MUST be ignored (no 10x4 sent!)
    await act(async () => {
      globals.dispatchEvent!(new globals.Event!("resize"));
      expect(inst1.simulateResize(1, 1)).toBe(false);
    });
    await flushAsync(4);

    expect(inst1.updateSizeCalls).toBe(updateCallsWhileHidden);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.resize"),
    ).toEqual([]);
    expect(panel.container.textContent ?? "").not.toContain("10×4");

    // Restore display: "flex" -> unpauses and refits immediately
    await act(async () => {
      panel.container.style.display = "flex";
      globals.dispatchEvent!(new globals.Event!("resize"));
    });
    await flushAsync(6);

    expect(inst1.paused).toBe(false);
    expect(inst1.updateSizeCalls).toBeGreaterThan(updateCallsWhileHidden);

    // Path B: document.visibilityState = "hidden" -> pauses & drops resize, then resumes on "visible"
    let mockVisibilityState = "hidden";
    Object.defineProperty(globals.document, "visibilityState", {
      configurable: true,
      get: () => mockVisibilityState,
    });
    try {
      harness.rpcCalls.length = 0;
      await act(async () => {
        globals.document.dispatchEvent(new globals.Event!("visibilitychange"));
      });
      await flushAsync(4);

      expect(inst1.paused).toBe(true);
      const callsAtDocHidden = inst1.updateSizeCalls;
      await act(async () => {
        expect(inst1.simulateResize(1, 1)).toBe(false);
      });
      expect(
        harness.rpcCalls.filter((c) => c.method === "ghostty.session.resize"),
      ).toEqual([]);

      mockVisibilityState = "visible";
      await act(async () => {
        globals.document.dispatchEvent(new globals.Event!("visibilitychange"));
      });
      await flushAsync(6);

      expect(inst1.paused).toBe(false);
      expect(inst1.updateSizeCalls).toBeGreaterThan(callsAtDocHidden);
    } finally {
      Reflect.deleteProperty(globals.document, "visibilityState");
    }
  });

  it("Bug #2 regression (GPU recovery): auto-recovers on webglcontextlost and GPUDevice.lost without closing PTY, deferring recovery while hidden", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");
    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "before-loss$ ",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync(6);

    const globals = getTestGlobals();
    expect(typeof globals.Event).toBe("function");

    // Part A: webglcontextlost on active canvas -> calls preventDefault() & reloads renderer on SAME sess-1
    harness.rpcCalls.length = 0;
    const lostEvent = new globals.Event!("webglcontextlost", {
      cancelable: true,
    });
    await act(async () => {
      inst1.canvas.dispatchEvent(lostEvent);
    });
    await flushAsync(20);

    expect(lostEvent.defaultPrevented).toBe(true);
    expect(harness.resttyInstances.length).toBe(2);
    expect(inst1.destroyed).toBe(true);
    const inst2 = harness.resttyInstances[1];
    expect(inst2.destroyed).toBe(false);
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.session.close" ||
          c.method === "ghostty.session.create",
      ),
    ).toEqual([]);

    const subAfterWebGl = requireActiveOutputSub("sess-1");
    expect(subAfterWebGl.input).toEqual({
      sessionId: "sess-1",
      fromOffset: 0,
      mode: "reconstruct",
      viewerId: expect.any(String),
    });

    // Part B: GPUDevice.lost while container is hidden -> deferred until container becomes visible again
    const sessionsBeforeGpuLoss = harness.webGpuSessionCount;
    expect(harness.webGpuLostResolvers.length).toBeGreaterThanOrEqual(1);

    await act(async () => {
      panel.container.style.display = "none";
      globals.dispatchEvent!(new globals.Event!("resize"));
    });
    await flushAsync(4);
    expect(inst2.paused).toBe(true);

    harness.rpcCalls.length = 0;
    const latestLostResolver =
      harness.webGpuLostResolvers[harness.webGpuLostResolvers.length - 1];
    await act(async () => {
      latestLostResolver({ reason: "destroyed", message: "Metal GPU reset" });
    });
    await flushAsync(12);

    // Still hidden -> recovery MUST be deferred (no 3rd Restty mounted while display:none)
    expect(harness.resttyInstances.length).toBe(2);
    expect(inst2.destroyed).toBe(false);

    // Restoring visibility triggers deferred recovery, acquires a fresh WebGPU session, and preserves sess-1
    await act(async () => {
      panel.container.style.display = "flex";
      globals.dispatchEvent!(new globals.Event!("resize"));
    });
    await flushAsync(20);

    expect(harness.resttyInstances.length).toBe(3);
    expect(inst2.destroyed).toBe(true);
    expect(harness.resttyInstances[2].destroyed).toBe(false);
    expect(harness.webGpuSessionCount).toBeGreaterThan(sessionsBeforeGpuLoss);
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.session.close" ||
          c.method === "ghostty.session.create",
      ),
    ).toEqual([]);
  });

  it("Bug #2 regression (bounded auto-recovery): stops auto-reloading after 3 rapid context losses and surfaces manual Reload banner without closing PTY", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const globals = getTestGlobals();
    expect(typeof globals.Event).toBe("function");

    // 3 rapid context losses within 30s auto-recover cleanly (inst1 -> inst2 -> inst3 -> inst4)
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const current = harness.resttyInstances[harness.resttyInstances.length - 1];
      await act(async () => {
        current.canvas.dispatchEvent(
          new globals.Event!("webglcontextlost", { cancelable: true }),
        );
      });
      await flushAsync(20);
      expect(harness.resttyInstances.length).toBe(attempt + 1);
      expect(current.destroyed).toBe(true);
    }

    // 4th rapid context loss exhausts the sliding-window budget -> surfaces error banner instead of looping
    harness.rpcCalls.length = 0;
    const fourthInst =
      harness.resttyInstances[harness.resttyInstances.length - 1];
    await act(async () => {
      fourthInst.canvas.dispatchEvent(
        new globals.Event!("webglcontextlost", { cancelable: true }),
      );
    });
    await flushAsync(12);

    expect(harness.resttyInstances.length).toBe(4);
    expect(panel.container.textContent ?? "").toContain(
      "GPU renderer unavailable",
    );
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.close"),
    ).toEqual([]);
  });
});
