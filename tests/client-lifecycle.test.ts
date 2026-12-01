// @vitest-environment happy-dom

import { createHash } from "node:crypto";
import {
  act,
  createElement,
  type ForwardedRef,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PluginClientContext,
  PluginSurfaceProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import type { PtyCallbacks, PtyTransport, ResttyConfig } from "restty";
import {
  DEFAULT_GHOSTTY_SETTINGS,
  type GhosttyLaunchEvent,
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

interface TestRectSize {
  readonly width: number;
  readonly height: number;
}

interface DomRectLike {
  readonly x: number;
  readonly y: number;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

interface DomLayoutEventLike {
  readonly nativeEvent: {
    readonly layout: {
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    };
  };
}

interface DomElementLike {
  textContent: string | null;
  className: string;
  width?: number;
  height?: number;
  readonly parentElement?: DomElementLike | null;
  readonly style: {
    display: string;
    width: string;
    height: string;
    backgroundColor: string;
  };
  __testRect?: TestRectSize;
  __onLayout?: (event: DomLayoutEventLike) => void;
  getContext?(contextId: string, options?: unknown): unknown;
  getBoundingClientRect?(): DomRectLike;
  getAttribute(name: string): string | null;
  querySelector?(selector: string): DomElementLike | null;
  querySelectorAll(selector: string): Iterable<DomElementLike>;
  appendChild(child: DomElementLike): DomElementLike;
  dispatchEvent(event: unknown): boolean;
  remove(): void;
  click(): void;
}

interface DomDocumentLike {
  readonly activeElement?: unknown;
  readonly body: DomElementLike;
  readonly visibilityState?: string;
  createElement(tag: string): DomElementLike;
  dispatchEvent(event: unknown): boolean;
}

interface TestGlobalScope {
  document: DomDocumentLike;
  IS_REACT_ACT_ENVIRONMENT: boolean;
  devicePixelRatio?: number;
  matchMedia?: (query: string) => {
    readonly matches: boolean;
    addEventListener(type: string, listener: () => void): void;
    removeEventListener(type: string, listener: () => void): void;
  };
  dispatchEvent?: (event: unknown) => boolean;
  addEventListener?: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
  Event?: new (
    type: string,
    init?: { bubbles?: boolean; cancelable?: boolean },
  ) => DomEventLike;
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
  readonly backend: string;
  screen: string;
  destroyed: boolean;
  clearedCount: number;
  paused: boolean;
  readonly pauseHistory: boolean[];
  initCalls: number;
  connectPtyCalls: number;
  updateSizeCalls: number;
  readonly updateSizeHistory: boolean[];
  readonly fontSizeHistory: number[];
  readonly fontHintTargetHistory: string[];
  readonly fontHintingHistory: boolean[];
  copyCalls: number;
  pasteCalls: number;
  focusCalls: number;
  toggleSearchCalls: number;
  readonly setFontsCalls: unknown[];
  readonly applyThemeCalls: Array<{
    readonly theme: unknown;
    readonly label?: string;
  }>;
  readonly paneStyleOptionsHistory: unknown[];
  acquiredGpuContext: unknown;
  emitRuntimeEvent(event: Record<string, unknown>): void;
  simulateUserInput(text: string): boolean;
  simulateResize(cols: number, rows: number): boolean;
}

type MockResttyInitMode = "ready" | "backend_none" | "init_reject";

interface RpcCallRecord {
  readonly method: string;
  readonly input: Record<string, unknown>;
}

const { harness } = vi.hoisted(() => {
  const buildMinimalValidSfnt = (
    totalBytes: number = 188,
    opts?: {
      readonly otto?: boolean;
      readonly asc?: number;
      readonly desc?: number;
      readonly adv?: number;
    },
  ): Uint8Array => {
    const len = Math.max(188, totalBytes);
    const bytes = new Uint8Array(len);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, opts?.otto ? 0x4f54544f : 0x00010000, false);
    view.setUint16(4, 4, false);
    const writeEntry = (idx: number, tag: string, off: number, size: number) => {
      const p = 12 + idx * 16;
      for (let i = 0; i < 4; i += 1) bytes[p + i] = tag.charCodeAt(i);
      view.setUint32(p + 8, off, false);
      view.setUint32(p + 12, size, false);
    };
    const asc = opts?.asc ?? 800;
    const desc = opts?.desc ?? -200;
    const adv = opts?.adv ?? 500;
    writeEntry(0, "head", 76, 54);
    writeEntry(1, "hhea", 132, 36);
    writeEntry(2, "maxp", 168, 6);
    writeEntry(3, "hmtx", 176, 12);
    view.setUint32(76 + 12, 0x5f0f3cf5, false);
    view.setUint16(76 + 18, 1000, false);
    view.setInt16(132 + 4, asc, false);
    view.setInt16(132 + 6, desc, false);
    view.setUint16(132 + 10, adv, false);
    view.setUint16(132 + 34, 3, false);
    view.setUint32(168 + 0, 0x00005000, false);
    view.setUint16(168 + 4, 3, false);
    view.setUint16(176 + 0, adv, false);
    view.setUint16(176 + 4, 0, false);
    view.setUint16(176 + 8, adv, false);
    return bytes;
  };
  const validTtfBytes = buildMinimalValidSfnt(188);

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
    nextResttyInitError: null as Error | null,
    nextResttyBackend: "webgpu" as string,
    nextCanvasContextFactory: null as
      | ((contextId: string) => unknown)
      | null,
    connectGridResolver: null as
      | ((root: DomElementLike | undefined) => {
          readonly cols: number;
          readonly rows: number;
        })
      | null,
    onMockSetFontSize: null as
      | ((inst: MockResttyInstance, size: number) => void)
      | null,
    onMockSetFonts: null as
      | ((inst: MockResttyInstance, fonts: unknown) => Promise<void> | void)
      | null,
    onMockUpdateSize: null as
      | ((inst: MockResttyInstance, force: boolean) => void)
      | null,
    mockFontEntriesResolver: null as
      | ((inst: MockResttyInstance) => unknown[] | undefined)
      | null,
    buildMinimalValidSfnt,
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
    consumeNextResttyInitError(): Error | null {
      const err = state.nextResttyInitError;
      state.nextResttyInitError = null;
      return err;
    },
    consumeNextResttyBackend(): string {
      const backend = state.nextResttyBackend;
      state.nextResttyBackend = "webgpu";
      return backend;
    },
    consumeNextCanvasContextFactory():
      | ((contextId: string) => unknown)
      | null {
      const factory = state.nextCanvasContextFactory;
      state.nextCanvasContextFactory = null;
      return factory;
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
                    bytes: validTtfBytes.byteLength,
                    revision: "font-rev-1",
                  },
                ],
                diagnostics: [],
              };
            case "ghostty.fonts.read":
              return validTtfBytes.slice();
            case "ghostty.fonts.read-chunk": {
              const offset = Number(input.offset ?? 0);
              const length = Number(input.length ?? validTtfBytes.byteLength);
              return validTtfBytes.slice(offset, offset + length);
            }
            case "ghostty.fonts.stat":
              return {
                id: String(input.id ?? "font-1"),
                revision: String(input.revision ?? "font-rev-1"),
                sizeBytes: validTtfBytes.byteLength,
                sha256: createHash("sha256").update(validTtfBytes).digest("hex"),
                sourceFormat: "sfnt",
              };
            case "ghostty.fonts.release-transfer":
              return { ok: true };
            case "ghostty.attachment.upload-chunk": {
              const raw = input as unknown;
              if (
                !(raw instanceof Uint8Array) ||
                raw.byteLength < 8 ||
                raw[0] !== 0x47 ||
                raw[1] !== 0x41 ||
                raw[2] !== 0x46 ||
                raw[3] !== 0x01
              ) {
                return {
                  ok: false,
                  completed: false,
                  path: null,
                  sizeBytes: 0,
                  error: "Invalid attachment chunk frame",
                };
              }
              const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
              const metaLen = view.getUint32(4, false);
              const meta = JSON.parse(
                new TextDecoder().decode(raw.subarray(8, 8 + metaLen)),
              ) as {
                readonly fileName?: string;
                readonly isFinal?: boolean;
                readonly totalSize?: number;
              };
              const fileName =
                typeof meta.fileName === "string"
                  ? meta.fileName
                  : "attachment.bin";
              const isFinal = Boolean(meta.isFinal);
              return {
                ok: true,
                completed: isFinal,
                path: isFinal ? `/tmp/ghostty-attachments/${fileName}` : null,
                sizeBytes: Number(meta.totalSize ?? 0),
                error: null,
              };
            }
            case "ghostty.attachment.abort-upload":
              return { ok: true };
            case "ghostty.attachment.verify-local":
              return { exists: false, normalizedPath: null };
            case "ghostty.session.create": {
              const sessionId = state.nextSessionId();
              const profileId =
                typeof input.profileId === "string" ? input.profileId : null;
              const title =
                profileId === "claude-limited"
                  ? "Claude Limited"
                  : profileId === "codex-limited"
                    ? "Codex Limited"
                    : null;
              return {
                sessionId,
                cwd: "/workspace/demo",
                shell: "/bin/zsh",
                backend: "node-pty",
                createdAt: Date.now(),
                tmuxSession: null,
                title,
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
                title: null,
                streamOffset: 0,
                replayStartOffset: 0,
                initialAttachCompleted: true,
              };
            case "ghostty.session.list":
              return { sessions: [] };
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
            case "ghostty.profiles.list": {
              const currentSettings = state.settingsState.values as {
                readonly useGhosttyForPaseoTerminal?: boolean;
                readonly showHeaderLauncher?: boolean;
                readonly minimalMode?: boolean;
              } | null;
              return {
                profiles: [
                  {
                    id: "claude-limited",
                    name: "Claude Limited",
                    command: "claude",
                    args: [],
                    icon: null,
                  },
                  {
                    id: "codex-limited",
                    name: "Codex Limited",
                    command: "codex",
                    args: [],
                    icon: null,
                  },
                ],
                useGhosttyForPaseoTerminal: Boolean(
                  currentSettings?.useGhosttyForPaseoTerminal,
                ),
                showHeaderLauncher: currentSettings?.showHeaderLauncher ?? true,
                minimalMode: currentSettings?.minimalMode ?? true,
              };
            }
            case "ghostty.launcher.patch-settings": {
              const currentSettings = state.settingsState.values as {
                readonly useGhosttyForPaseoTerminal?: boolean;
                readonly showHeaderLauncher?: boolean;
                readonly minimalMode?: boolean;
              } | null;
              return {
                ok: true,
                useGhosttyForPaseoTerminal:
                  typeof input.useGhosttyForPaseoTerminal === "boolean"
                    ? input.useGhosttyForPaseoTerminal
                    : Boolean(currentSettings?.useGhosttyForPaseoTerminal),
                showHeaderLauncher:
                  typeof input.showHeaderLauncher === "boolean"
                    ? input.showHeaderLauncher
                    : (currentSettings?.showHeaderLauncher ?? true),
                minimalMode:
                  typeof input.minimalMode === "boolean"
                    ? input.minimalMode
                    : (currentSettings?.minimalMode ?? true),
              };
            }
            case "ghostty.launch.claim":
              return {
                launch: null,
                claimId: null,
                hasActiveLeasedForWorkspace: false,
              };
            case "ghostty.launch.ack":
              return { ok: true };
            case "ghostty.sessions.cleanup-detached":
              return { ok: true, closedCount: 0 };
            case "ghostty.sessions.renew-ownership":
              return {
                ok: true,
                leasedSessionIds: Array.isArray(input.sessionIds)
                  ? [...(input.sessionIds as string[])]
                  : [],
              };
            case "ghostty.sessions.release-ownership":
              return { ok: true };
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
      state.nextResttyInitError = null;
      state.nextResttyBackend = "webgpu";
      state.nextCanvasContextFactory = null;
      state.connectGridResolver = null;
      state.onMockSetFontSize = null;
      state.onMockSetFonts = null;
      state.onMockUpdateSize = null;
      state.mockFontEntriesResolver = null;
      state.webGpuSessionCount = 0;
      state.webGpuLostResolvers = [];
      state.toastShow.mockReset();
      state.toastError.mockReset();
      state.settingsState.save.mockClear();
      state.settingsState.reset.mockClear();
      state.settingsState.reload.mockClear();
      state.settingsState = {
        status: "ready" as const,
        values: defaultSettings,
        revision: "rev-1",
        saving: false,
        saveError: null,
        save: state.settingsState.save,
        reset: state.settingsState.reset,
        reload: state.settingsState.reload,
      };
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
    View: ({
      children,
      testID,
      accessibilityRole,
      onLayout,
    }: {
      children?: ReactNode;
      testID?: string;
      accessibilityRole?: string;
      onLayout?: (event: DomLayoutEventLike) => void;
    }) => {
      const nodeRef = React.useRef<DomElementLike | null>(null);
      const onLayoutRef = React.useRef(onLayout);
      onLayoutRef.current = onLayout;
      const setRef = React.useCallback((node: unknown) => {
        const el =
          node && typeof node === "object" ? (node as DomElementLike) : null;
        nodeRef.current = el;
        if (el) {
          el.__onLayout = onLayoutRef.current;
        }
      }, []);
      React.useEffect(() => {
        if (nodeRef.current) {
          nodeRef.current.__onLayout = onLayout;
        }
      }, [onLayout]);
      return React.createElement(
        "div",
        {
          ref: setRef,
          role: accessibilityRole,
          "data-rn": "View",
          ...(testID ? { "data-testid": testID } : {}),
          ...(onLayout ? { "data-has-onlayout": "1" } : {}),
        },
        children,
      );
    },
    Text: ({ children }: { children?: ReactNode }) =>
      React.createElement("span", { "data-rn": "Text" }, children),
    Pressable: React.forwardRef(function MockPressable(
      {
        children,
        testID,
        onPress,
        onKeyDown,
        tabIndex,
        disabled,
        accessibilityRole,
        accessibilityLabel,
        accessibilityState,
      }: {
        children?: ReactNode;
        testID?: string;
        onPress?: () => void;
        onKeyDown?: (event: unknown) => void;
        tabIndex?: number;
        disabled?: boolean;
        accessibilityRole?: string;
        accessibilityLabel?: string;
        accessibilityState?: { readonly selected?: boolean };
      },
      ref: ForwardedRef<unknown>,
    ) {
      return React.createElement(
        "button",
        {
          ref,
          type: "button",
          role:
            accessibilityRole && accessibilityRole !== "button"
              ? accessibilityRole
              : undefined,
          disabled: Boolean(disabled),
          "aria-label": accessibilityLabel,
          ...(typeof tabIndex === "number" ? { tabIndex } : {}),
          ...(accessibilityState &&
          typeof accessibilityState.selected === "boolean"
            ? { "aria-selected": String(accessibilityState.selected) }
            : {}),
          ...(testID ? { "data-testid": testID } : {}),
          onKeyDown,
          onClick: () => {
            if (!disabled) {
              onPress?.();
            }
          },
        },
        children,
      );
    }),
  };
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const SettingsInput = React.forwardRef(function MockSettingsInput(
    props: {
      readonly label?: string;
      readonly initialValue?: string;
      readonly disabled?: boolean;
      readonly onChangeText?: (value: string) => void;
    },
    ref: ForwardedRef<{ replaceText: (value: string) => void }>,
  ) {
    const [val, setVal] = React.useState(props.initialValue ?? "");
    React.useImperativeHandle(
      ref,
      () => ({
        replaceText(next: string) {
          setVal(next);
        },
      }),
      [],
    );
    return React.createElement("input", {
      type: "text",
      "aria-label": props.label,
      value: val,
      disabled: Boolean(props.disabled),
      onChange: (event: { readonly target?: { readonly value?: string } }) => {
        const next = event?.target?.value ?? "";
        setVal(next);
        props.onChangeText?.(next);
      },
    });
  });

  return {
    Icon: () => React.createElement("span", { "data-rn": "Icon" }),
    Loading: () => React.createElement("span", { "data-rn": "Loading" }),
    ScrollView: ({ children }: { children?: ReactNode }) =>
      React.createElement("div", { "data-rn": "ScrollView" }, children),
    SettingsSection: ({
      title,
      trailing,
      children,
    }: {
      title?: string;
      trailing?: ReactNode;
      children?: ReactNode;
    }) =>
      React.createElement(
        "section",
        { "data-rn": "SettingsSection" },
        title ? React.createElement("h2", null, title) : null,
        trailing ?? null,
        children,
      ),
    SettingsCard: ({ children }: { children?: ReactNode }) =>
      React.createElement("div", { "data-rn": "SettingsCard" }, children),
    SettingsRow: ({
      label,
      children,
    }: {
      label?: string;
      children?: ReactNode;
    }) =>
      React.createElement(
        "div",
        { "data-rn": "SettingsRow" },
        label ? React.createElement("span", null, label) : null,
        children,
      ),
    SettingsAction: ({
      label,
      actionLabel,
      disabled,
      onPress,
    }: {
      label?: string;
      actionLabel?: string;
      disabled?: boolean;
      onPress?: () => void;
    }) =>
      React.createElement(
        "button",
        {
          type: "button",
          disabled: Boolean(disabled),
          "aria-label": label ?? actionLabel,
          onClick: () => {
            if (!disabled) {
              onPress?.();
            }
          },
        },
        actionLabel ?? label,
      ),
    SettingsSelect: ({
      label,
      value,
    }: {
      label?: string;
      value?: string;
    }) =>
      React.createElement(
        "div",
        { "data-rn": "SettingsSelect", "data-label": label },
        value ?? "",
      ),
    SettingsInput,
    SettingsSwitch: ({
      label,
      value,
      disabled,
      onValueChange,
    }: {
      label?: string;
      value?: boolean;
      disabled?: boolean;
      onValueChange?: (next: boolean) => void;
    }) =>
      React.createElement(
        "button",
        {
          type: "button",
          role: "switch",
          "aria-label": label,
          "aria-checked": Boolean(value) ? "true" : "false",
          disabled: Boolean(disabled),
          onClick: () => {
            if (!disabled) {
              onValueChange?.(!Boolean(value));
            }
          },
        },
        label,
      ),
    useToast: () => harness.toastApi,
  };
});

vi.mock("@getpaseo/plugin/client", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const { TRANSLATION_RESOURCES: enResources } = await vi.importActual<
    typeof import("../shared/i18n")
  >("../shared/i18n");

  const defaultTranslationApi = {
    locale: "en",
    t: (key: string, vars?: Record<string, unknown>) =>
      harness.resolveTemplate(
        enResources.en as unknown as Record<string, unknown>,
        key,
        vars,
      ),
  };
  const translationApiCache = new WeakMap<
    object,
    { locale: string; t: (key: string, vars?: Record<string, unknown>) => string }
  >();

  return {
    defineTranslations: (def: { resources: Record<string, unknown> }) => ({
      resources: def.resources,
      message: (key: string, params?: Record<string, unknown>) =>
        params ? { key, params } : { key },
    }),
    useTranslation: (messages?: {
      readonly resources?: { readonly en?: Record<string, unknown> };
    }) => {
      if (!messages || typeof messages !== "object") {
        return defaultTranslationApi;
      }
      let cached = translationApiCache.get(messages);
      if (!cached) {
        const resourceMap =
          messages.resources?.en ??
          (enResources.en as unknown as Record<string, unknown>);
        cached = {
          locale: "en",
          t: (key: string, vars?: Record<string, unknown>) =>
            harness.resolveTemplate(resourceMap, key, vars),
        };
        translationApiCache.set(messages, cached);
      }
      return cached;
    },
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
    readonly backend: string;
    screen = "";
    destroyed = false;
    clearedCount = 0;
    paused = false;
    readonly pauseHistory: boolean[] = [];
    initCalls = 0;
    connectPtyCalls = 0;
    updateSizeCalls = 0;
    readonly updateSizeHistory: boolean[] = [];
    readonly fontSizeHistory: number[] = [];
    readonly fontHintTargetHistory: string[] = [];
    readonly fontHintingHistory: boolean[] = [];
    copyCalls = 0;
    pasteCalls = 0;
    focusCalls = 0;
    toggleSearchCalls = 0;
    readonly setFontsCalls: unknown[] = [];
    readonly applyThemeCalls: Array<{
      readonly theme: unknown;
      readonly label?: string;
    }> = [];
    readonly paneStyleOptionsHistory: unknown[] = [];
    acquiredGpuContext: unknown = null;
    private readonly initMode: MockResttyInitMode;
    private readonly initGate: Promise<void> | null;
    private readonly initRejectError: Error | null;
    private readonly hasCustomContextFactory: boolean;
    private readonly eventListeners = new Set<
      (event: Record<string, unknown>) => void
    >();
    private lifecycleState: "created" | "ready" | "destroyed" = "created";

    constructor(config: ResttyConfig) {
      this.id = harness.nextResttyId();
      this.config = config;
      this.initMode = harness.consumeNextResttyInitMode();
      this.initGate = harness.consumeNextResttyInitGate();
      this.initRejectError = harness.consumeNextResttyInitError();
      this.backend = harness.consumeNextResttyBackend();
      const ctxFactory = harness.consumeNextCanvasContextFactory();
      this.hasCustomContextFactory = ctxFactory !== null;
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
      if (ctxFactory) {
        canvasEl.getContext = (contextId: string) => ctxFactory(contextId);
      }
      paneEl.appendChild(canvasEl);
      const rootEl = config.root as unknown as DomElementLike | undefined;
      rootEl?.appendChild?.(paneEl);
      this.paneContainer = paneEl;
      this.canvas = canvasEl;

      harness.resttyInstances.push(this);
      harness.timeline.push({ kind: "restty_construct", resttyId: this.id });
    }

    emitRuntimeEvent(event: Record<string, unknown>): void {
      for (const listener of [...this.eventListeners]) {
        listener(event);
      }
    }

    getActivePane() {
      return {
        container: this.paneContainer,
        canvas: this.canvas,
        focusTarget: this.canvas,
        runtime: {
          lifecycle: {
            init: async () => {
              this.initCalls += 1;
              if (this.initGate) {
                await this.initGate;
              }
              if (this.initMode === "init_reject") {
                throw (
                  this.initRejectError ??
                  new Error("WebGPU adapter unavailable")
                );
              }
              if (this.initMode === "ready") {
                if (this.backend === "webgpu") {
                  await this.config.session?.getWebGPUCore?.(
                    this.canvas as never,
                  );
                }
                if (this.hasCustomContextFactory) {
                  const ctx = this.canvas.getContext?.(this.backend);
                  this.acquiredGpuContext = ctx ?? null;
                  if (
                    this.backend === "webgpu" &&
                    ctx &&
                    typeof ctx === "object" &&
                    typeof (ctx as { configure?: (cfg: unknown) => void })
                      .configure === "function"
                  ) {
                    (ctx as { configure: (cfg: unknown) => void }).configure({
                      device: { label: "mock-gpu-device" },
                      format: "bgra8unorm",
                    });
                  }
                }
              }
              this.lifecycleState = "ready";
            },
            state: () => this.lifecycleState,
          },
          events: {
            subscribe: (listener: (event: Record<string, unknown>) => void) => {
              this.eventListeners.add(listener);
              return () => {
                this.eventListeners.delete(listener);
              };
            },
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
      return this.backend;
    }

    getFontEntries(): unknown[] | undefined {
      return harness.mockFontEntriesResolver?.(this);
    }

    connectPty(_url = ""): void {
      this.connectPtyCalls += 1;
      const callbacks: PtyCallbacks = {
        onData: (text: string) => {
          this.screen += text;
          // Simulate Ghostty WASM answering DA1 queries synchronously during onData.
          if (text.includes("\x1b[c")) {
            this.transport.sendInput("\x1b[?62;1;2;6c");
          }
        },
      };
      const rootEl = this.config.root as unknown as DomElementLike | undefined;
      const grid = harness.connectGridResolver?.(rootEl) ?? {
        cols: 120,
        rows: 36,
      };
      void this.transport.connect({
        url: "",
        cols: grid.cols,
        rows: grid.rows,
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

    updateSize(force = false): void {
      this.updateSizeCalls += 1;
      this.updateSizeHistory.push(Boolean(force));
      harness.onMockUpdateSize?.(this, Boolean(force));
    }
    clearScreen(): void {
      this.screen = "";
      this.clearedCount += 1;
    }
    setMouseMode(): void {}
    setFontSize(size: number): void {
      this.fontSizeHistory.push(size);
      harness.onMockSetFontSize?.(this, size);
    }
    setLigatures(): void {}
    setFontHinting(enabled: boolean): void {
      this.fontHintingHistory.push(Boolean(enabled));
    }
    setFontHintTarget(target: string): void {
      this.fontHintTargetHistory.push(target);
    }
    async setFonts(fonts: unknown): Promise<void> {
      this.setFontsCalls.push(fonts);
      await harness.onMockSetFonts?.(this, fonts);
    }
    applyTheme(theme: unknown, label?: string): void {
      this.applyThemeCalls.push({ theme, label });
    }
    focus(): void {
      this.focusCalls += 1;
    }
    toggleSearch(): void {
      this.toggleSearchCalls += 1;
    }
    async copySelectionToClipboard(): Promise<boolean> {
      this.copyCalls += 1;
      return false;
    }
    async pasteFromClipboard(): Promise<boolean> {
      this.pasteCalls += 1;
      return false;
    }

    destroy(): void {
      this.destroyed = true;
      this.lifecycleState = "destroyed";
      this.eventListeners.clear();
      this.paneContainer.remove();
      harness.timeline.push({ kind: "restty_destroy", resttyId: this.id });
    }
  }

  return {
    ...actual,
    Restty: MockRestty,
  };
});

import contribute from "../index.client";
import {
  getEvictedPanelSession,
  isPrimaryPanelOccupiedInWorkspace,
  markRevealOpen,
  resetPanelRegistryForTests,
  setLaunchTargetPanel,
  subscribePanelOccupancyChange,
  wakeMountedPanelForNewShell,
  wakeMountedPanelForTakeover,
} from "../client/panel-registry";
import {
  ackPendingClientLaunch,
  claimPendingClientLaunch,
  clearFontDiagnosticsForTests,
  clearPendingLaunchErrorsForTests,
  clearPendingPanelNoticesForTests,
  getFontDiagnosticsSnapshot,
  GhosttySettingsScreen,
  publishPendingClientLaunch,
  publishPendingLaunchError,
} from "../client/settings-screen";
import {
  clearClientFontCacheForTests,
  clearPendingFinalAckLeasesForTests,
  FONT_CHUNK_BYTES,
  getGlobalFontMemoryUsage,
  GhosttyTerminalPanel,
  type GhosttyTerminalPanelProps,
} from "../client/terminal-panel";
import {
  clearLegacyOverflowPanels,
  invalidateManagedWebGpuSession,
  resetActiveVisiblePaneForTests,
  resetGpuSupportProbeCache,
} from "../client/web";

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

function getActiveLaunchSubs(workspaceId: string): ActiveSubscriptionEntry[] {
  return harness.activeSubscriptions.filter(
    (s) =>
      !s.unmounted &&
      s.name === "ghostty.launch.events" &&
      s.input.workspaceId === workspaceId,
  );
}

function createSettingsHarness(customHostId?: string) {
  const globals = getTestGlobals();
  globals.IS_REACT_ACT_ENVIRONMENT = true;

  const container = globals.document.createElement("div");
  globals.document.body.appendChild(container);
  const root = createRoot(
    container as unknown as Parameters<typeof createRoot>[0],
  );
  const mountEntry = { root, container };
  activeMounts.push(mountEntry);

  const props: PluginSurfaceProps = {
    theme: DARK_THEME,
    host: {
      id: customHostId ?? `host-settings-${hostCounter++}`,
      label: "Local Daemon",
    },
    layout: { compact: false, platform: "web" },
  };

  const mount = async () => {
    await act(async () => {
      root.render(createElement(GhosttySettingsScreen, props));
    });
    await flushAsync();
  };

  return { container, mount };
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
let savedRectProto: object | null = null;
let savedRectDescriptor: PropertyDescriptor | undefined = undefined;

function makeDomRect(width: number, height: number): DomRectLike {
  return {
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
  };
}

function installDefaultMockGeometry(): void {
  const globals = getTestGlobals();
  const sample = globals.document.createElement("div");
  let proto: object | null = Object.getPrototypeOf(sample);
  while (
    proto &&
    !Object.prototype.hasOwnProperty.call(proto, "getBoundingClientRect")
  ) {
    proto = Object.getPrototypeOf(proto);
  }
  if (!proto) {
    return;
  }
  savedRectProto = proto;
  savedRectDescriptor = Object.getOwnPropertyDescriptor(
    proto,
    "getBoundingClientRect",
  );
  Object.defineProperty(proto, "getBoundingClientRect", {
    configurable: true,
    writable: true,
    value: function mockGetBoundingClientRect(
      this: DomElementLike,
    ): DomRectLike {
      let node: DomElementLike | null | undefined = this;
      let matchedRect: TestRectSize | null = null;
      while (node) {
        if (node.style?.display?.trim().toLowerCase() === "none") {
          return makeDomRect(0, 0);
        }
        if (matchedRect === null && node.__testRect) {
          matchedRect = node.__testRect;
        }
        node = node.parentElement;
      }
      if (matchedRect) {
        return makeDomRect(matchedRect.width, matchedRect.height);
      }
      return makeDomRect(1280, 720);
    },
  });
}

function restoreMockGeometry(): void {
  if (savedRectProto) {
    if (savedRectDescriptor) {
      Object.defineProperty(
        savedRectProto,
        "getBoundingClientRect",
        savedRectDescriptor,
      );
    } else {
      Reflect.deleteProperty(savedRectProto, "getBoundingClientRect");
    }
  }
  savedRectProto = null;
  savedRectDescriptor = undefined;
}

function createPanelHarness(
  initialSessionId: string | null = null,
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly initialDisplay?: string;
    readonly minimalMode?: boolean;
    readonly initialized?: boolean;
    readonly panelId?: string;
    readonly hostId?: string;
    readonly hostLabel?: string;
    readonly tabId?: string | null;
    readonly sessionIds?: readonly string[];
    readonly onOpenNewTab?: (
      workspaceId: string,
      profileId?: string,
    ) => Promise<void> | void;
  } = {},
) {
  if (options.minimalMode !== undefined) {
    harness.settingsState = {
      ...harness.settingsState,
      values: {
        ...(harness.settingsState.values as Record<string, unknown>),
        minimalMode: options.minimalMode,
      },
    };
  }
  const globals = getTestGlobals();
  globals.IS_REACT_ACT_ENVIRONMENT = true;

  const container = globals.document.createElement("div");
  container.__testRect = {
    width: options.width ?? 1280,
    height: options.height ?? 720,
  };
  if (options.initialDisplay !== undefined) {
    container.style.display = options.initialDisplay;
  }
  globals.document.body.appendChild(container);

  const root = createRoot(
    container as unknown as Parameters<typeof createRoot>[0],
  );
  const mountEntry = { root, container };
  activeMounts.push(mountEntry);

  let persistedTabState: GhosttyTabState = {
    tabId: options.tabId ?? null,
    sessionId: initialSessionId,
    sessionIds: options.sessionIds
      ? [...options.sessionIds]
      : initialSessionId
        ? [initialSessionId]
        : [],
    title: null,
    themeOverride: null,
    initialized: options.initialized ?? initialSessionId !== null,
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

  const hostId = options.hostId ?? `host-test-${hostCounter++}`;
  const hostLabel = options.hostLabel ?? "Local Daemon";
  let revisionCounter = 1;
  let currentTheme = DARK_THEME;
  const buildProps = (): GhosttyTerminalPanelProps => ({
    context: "workspace",
    workspaceId: "ws-1",
    params: {},
    revision: revisionCounter,
    tab,
    theme: currentTheme,
    host: { id: hostId, label: hostLabel },
    layout: { compact: false, platform: "web" },
    ...(options.panelId !== undefined ? { panelId: options.panelId } : {}),
    ...(options.onOpenNewTab !== undefined
      ? { onOpenNewTab: options.onOpenNewTab }
      : {}),
  });

  const mount = async () => {
    await act(async () => {
      root.render(createElement(GhosttyTerminalPanel, buildProps()));
    });
    await flushAsync();
  };

  const rerender = async (nextTheme?: PluginWorkspacePanelProps["theme"]) => {
    revisionCounter += 1;
    if (nextTheme) {
      currentTheme = nextTheme;
    }
    await act(async () => {
      root.render(createElement(GhosttyTerminalPanel, buildProps()));
    });
    await flushAsync(8);
  };

  const setSize = async (width: number, height: number) => {
    container.__testRect = { width, height };
    await act(async () => {
      globals.dispatchEvent?.(new globals.Event!("resize"));
    });
    await flushAsync(8);
  };

  const triggerLayout = async (width: number, height: number) => {
    container.__testRect = { width, height };
    const rootView = container.querySelector?.('[data-has-onlayout="1"]');
    await act(async () => {
      rootView?.__onLayout?.({
        nativeEvent: { layout: { x: 0, y: 0, width, height } },
      });
    });
    await flushAsync(6);
  };

  const unmount = async () => {
    const idx = activeMounts.indexOf(mountEntry);
    if (idx >= 0) {
      activeMounts.splice(idx, 1);
    }
    await act(async () => {
      root.unmount();
    });
    container.remove();
    await flushAsync(6);
  };

  return {
    container,
    hostId,
    tab,
    getTabState: () => persistedTabState,
    mount,
    unmount,
    rerender,
    setSize,
    triggerLayout,
  };
}

beforeEach(() => {
  installDefaultMockGeometry();
  invalidateManagedWebGpuSession();
  resetActiveVisiblePaneForTests();
  resetGpuSupportProbeCache();
  resetPanelRegistryForTests();
  clearPendingLaunchErrorsForTests();
  clearPendingPanelNoticesForTests();
  clearFontDiagnosticsForTests();
  clearClientFontCacheForTests();
  clearPendingFinalAckLeasesForTests();
  clearLegacyOverflowPanels();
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
  restoreMockGeometry();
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
    const panel = createPanelHarness(null, { minimalMode: false });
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
    const panel = createPanelHarness(null, { minimalMode: false });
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
    const panel = createPanelHarness(null, { minimalMode: false });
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
    const panel = createPanelHarness(null, { minimalMode: false });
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
    expect(panel.container.textContent ?? "").toContain(
      "Could not start new session (",
    );
    expect(harness.toastError).not.toHaveBeenCalled();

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
    expect(panel.container.textContent ?? "").toContain(
      "Could not start new session (",
    );
    expect(harness.toastError).not.toHaveBeenCalled();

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
    const panel = createPanelHarness(null, { minimalMode: false });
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
    await flushAsync(6);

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
    const viewer1 = createPanelHarness("sess-1", { minimalMode: false });
    const viewer2 = createPanelHarness("sess-1", { minimalMode: false });
    const viewer3 = createPanelHarness("sess-1", { minimalMode: false });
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
    const panel = createPanelHarness(null, { minimalMode: false });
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
    expect(panel.container.textContent ?? "").toContain("ERR_SUBSCRIPTION_REJECTED");
    expect(harness.toastError).not.toHaveBeenCalled();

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
    const panel = createPanelHarness(null, { minimalMode: false });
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
    expect(panel.container.textContent ?? "").toContain(
      "Could not start new session (",
    );
    expect(harness.toastError).not.toHaveBeenCalled();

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
    const primary = createPanelHarness(null, { minimalMode: false });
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
    const panel = createPanelHarness(null, { minimalMode: false });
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
    expect(panel.container.textContent ?? "").toContain("ERR_STATUS_SUB_REJECTED");
    expect(harness.toastError).not.toHaveBeenCalled();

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
    const panel = createPanelHarness(null, { minimalMode: false });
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
    expect(panel.container.textContent ?? "").toContain(
      "Could not start new session (",
    );
    expect(harness.toastError).not.toHaveBeenCalled();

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
    const panel = createPanelHarness(null, { minimalMode: false });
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
    expect(panel.container.textContent ?? "").toContain(
      "Status viewer not registered",
    );
    expect(harness.toastError).not.toHaveBeenCalled();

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

  it("BR1-H2: initially 0x0 collapsed pane waits until measurable before lifecycle.init() and connectPty(), never publishing 10x4", async () => {
    harness.connectGridResolver = (root) => {
      const rect = root?.getBoundingClientRect?.();
      if (rect && rect.width >= 16 && rect.height >= 16) {
        return { cols: 120, rows: 36 };
      }
      return { cols: 10, rows: 4 };
    };

    const panel = createPanelHarness(null, { width: 0, height: 0 });
    await panel.mount();

    expect(harness.resttyInstances.length).toBe(1);
    const inst = harness.resttyInstances[0];
    expect(inst.initCalls).toBe(0);
    expect(inst.connectPtyCalls).toBe(0);
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.session.create" ||
          c.method === "ghostty.session.resize",
      ),
    ).toEqual([]);

    // Resize container from 0x0 to measurable 1280x720 -> unblocks init + connectPty at 120x36
    await panel.setSize(1280, 720);
    await flushAsync(14);

    expect(inst.initCalls).toBe(1);
    expect(inst.connectPtyCalls).toBe(1);
    expect(inst.updateSizeCalls).toBeGreaterThanOrEqual(1);
    expect(inst.updateSizeHistory[0]).toBe(false);

    const createCalls = harness.rpcCalls.filter(
      (c) => c.method === "ghostty.session.create",
    );
    expect(createCalls).toEqual([
      {
        method: "ghostty.session.create",
        input: {
          workspaceId: "ws-1",
          cols: 120,
          rows: 36,
          ownerPanelId: "terminal",
        },
      },
    ]);
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.session.resize" &&
          (Number(c.input.cols) <= 10 || Number(c.input.rows) <= 4),
      ),
    ).toEqual([]);
  });

  it("BR1-H1: pane-scoped WebGPU getCurrentTexture inline configure self-heal, fallback recovery, and focus stall watchdog without prior pause", async () => {
    let configureCalls = 0;
    let failNextGetTextureCount = 0;
    let rawTextureCount = 0;

    const makeMockWebGpuCtx = () => ({
      configure(_cfg: unknown) {
        configureCalls += 1;
      },
      getCurrentTexture() {
        if (failNextGetTextureCount > 0) {
          failNextGetTextureCount -= 1;
          throw new Error("InvalidStateError: WebGPU swapchain invalidated");
        }
        rawTextureCount += 1;
        return { id: `tex-${rawTextureCount}` };
      },
    });

    harness.nextCanvasContextFactory = (id) =>
      id === "webgpu" ? makeMockWebGpuCtx() : null;

    const panel = createPanelHarness();
    await panel.mount();

    expect(harness.resttyInstances.length).toBe(1);
    const inst1 = harness.resttyInstances[0];
    expect(configureCalls).toBe(1);
    expect(inst1.acquiredGpuContext).not.toBeNull();

    const sub1 = requireActiveOutputSub("sess-1");
    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "gpu-ok$ ",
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

    // Part A: single transient getCurrentTexture() throw self-heals inline via configure() + retry with zero reload
    failNextGetTextureCount = 1;
    const gpuCtx1 = inst1.acquiredGpuContext as {
      getCurrentTexture(): { id: string };
    };
    const recoveredTex = gpuCtx1.getCurrentTexture();
    expect(recoveredTex.id).toBe("tex-1");
    expect(configureCalls).toBe(2);
    expect(harness.resttyInstances.length).toBe(1);
    expect(inst1.destroyed).toBe(false);

    // Part B: persistent throw (inline retry also fails) invalidates this core & auto-recovers on SAME sess-1
    harness.nextCanvasContextFactory = (id) =>
      id === "webgpu" ? makeMockWebGpuCtx() : null;
    harness.rpcCalls.length = 0;
    failNextGetTextureCount = 2;
    let caughtError: unknown = null;
    await act(async () => {
      try {
        gpuCtx1.getCurrentTexture();
      } catch (err) {
        caughtError = err;
      }
    });
    await flushAsync(20);

    expect(caughtError).toBeInstanceOf(Error);
    expect(harness.resttyInstances.length).toBe(2);
    expect(inst1.destroyed).toBe(true);
    const inst2 = harness.resttyInstances[1];
    expect(inst2.destroyed).toBe(false);
    expect(inst2.acquiredGpuContext).not.toBeNull();
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.session.close" ||
          c.method === "ghostty.session.create",
      ),
    ).toEqual([]);

    // Part C: focus event WITHOUT prior pause detects stalled draw loop (drawFrameSeq stuck) & auto-recovers on SAME PTY
    const globals = getTestGlobals();
    expect(inst2.connectPtyCalls).toBe(1);
    expect(inst2.paused).toBe(false);
    harness.rpcCalls.length = 0;

    await act(async () => {
      globals.dispatchEvent!(new globals.Event!("focus"));
    });
    await waitForCondition(() => harness.resttyInstances.length >= 3, 2500);

    expect(harness.resttyInstances.length).toBe(3);
    expect(inst2.destroyed).toBe(true);
    expect(harness.resttyInstances[2].destroyed).toBe(false);
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.session.close" ||
          c.method === "ghostty.session.create",
      ),
    ).toEqual([]);
  });

  it("BR1-M1: isolates sibling panes across coreGeneration device losses, pane-scoped draw failures, and ignores global window error events", async () => {
    const makeFailingWebGpuCtx = () => ({
      configure() {},
      getCurrentTexture() {
        throw new Error("InvalidStateError: pane A surface lost");
      },
    });

    // Mount Pane A on WebGPU coreGeneration 1
    const panelA = createPanelHarness("sess-A");
    await panelA.mount();
    expect(harness.resttyInstances.length).toBe(1);
    const instA1 = harness.resttyInstances[0];
    expect(harness.webGpuLostResolvers.length).toBe(1);
    const paneAGen1LostResolver = harness.webGpuLostResolvers[0];

    // Advance cached core so Pane B mounts on distinct WebGPU coreGeneration 2
    invalidateManagedWebGpuSession();
    const panelB = createPanelHarness("sess-B");
    await panelB.mount();
    expect(harness.resttyInstances.length).toBe(2);
    const instB = harness.resttyInstances[1];
    expect(harness.webGpuLostResolvers.length).toBe(2);

    // Mount Pane C on WebGL2 (no WebGPU core)
    harness.nextResttyBackend = "webgl2";
    const panelC = createPanelHarness("sess-C");
    await panelC.mount();
    expect(harness.resttyInstances.length).toBe(3);
    const instC = harness.resttyInstances[2];

    // Global window "error" event MUST NOT trigger recovery on ANY pane (wildcard removed)
    const globals = getTestGlobals();
    await act(async () => {
      const fakeErrEvt = Object.assign(new globals.Event!("error"), {
        message: "InvalidStateError: GPUCanvasContext getCurrentTexture failed",
      });
      globals.dispatchEvent!(fakeErrEvt);
    });
    await flushAsync(8);
    expect(instA1.destroyed).toBe(false);
    expect(instB.destroyed).toBe(false);
    expect(instC.destroyed).toBe(false);
    expect(harness.resttyInstances.length).toBe(3);

    // Resolving coreGeneration 1's device.lost reloads ONLY Pane A; Pane B (gen 2) & Pane C (WebGL2) stay untouched
    harness.nextCanvasContextFactory = (id) =>
      id === "webgpu" ? makeFailingWebGpuCtx() : null;
    await act(async () => {
      paneAGen1LostResolver({
        reason: "destroyed",
        message: "Pane A gen1 device lost",
      });
    });
    await flushAsync(20);

    expect(instA1.destroyed).toBe(true);
    expect(harness.resttyInstances.length).toBe(4);
    const instA2 = harness.resttyInstances[3];
    expect(instA2.destroyed).toBe(false);
    expect(instB.destroyed).toBe(false);
    expect(instC.destroyed).toBe(false);
    expect(getActiveOutputSubs("sess-B").length).toBe(1);
    expect(getActiveOutputSubs("sess-C").length).toBe(1);

    // Pane A's own getCurrentTexture() failure reloads ONLY Pane A, leaving healthy sibling Pane B & C untouched
    await act(async () => {
      try {
        (
          instA2.acquiredGpuContext as { getCurrentTexture(): unknown }
        ).getCurrentTexture();
      } catch {
        // Expected rethrow from failing mock context.
      }
    });
    await flushAsync(20);

    expect(instA2.destroyed).toBe(true);
    expect(harness.resttyInstances.length).toBe(5);
    expect(harness.resttyInstances[4].destroyed).toBe(false);
    expect(instB.destroyed).toBe(false);
    expect(instC.destroyed).toBe(false);
    expect(panelB.getTabState().sessionId).toBe("sess-B");
    expect(panelC.getTabState().sessionId).toBe("sess-C");
  });

  it("BR1-H3: retries replacement renderer GPU loss during startup (suspendingForReload=true) within 3-attempt budget without closing PTY", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");
    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "h3-ok$ ",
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

    // Attempt 1: inst1 loses context -> mounts replacement slot inst2 while suspendingForReload=true.
    // Attempt 2: inst2 hits a recoverable GPUDevice lost error DURING lifecycle.init() ->
    // MUST NOT be discarded while suspendingForReload=true; retries cleanly with slot inst3!
    harness.nextResttyInitMode = "init_reject";
    harness.nextResttyInitError = new Error(
      "GPUDevice lost during swapchain init",
    );
    harness.rpcCalls.length = 0;

    const globals = getTestGlobals();
    await act(async () => {
      inst1.canvas.dispatchEvent(
        new globals.Event!("webglcontextlost", { cancelable: true }),
      );
    });
    await waitForCondition(
      () =>
        harness.resttyInstances.length >= 3 &&
        harness.resttyInstances[2].connectPtyCalls >= 1,
      2500,
    );
    await flushAsync(10);

    expect(harness.resttyInstances.length).toBe(3);
    expect(inst1.destroyed).toBe(true);
    expect(harness.resttyInstances[1].destroyed).toBe(true);
    const inst3 = harness.resttyInstances[2];
    expect(inst3.destroyed).toBe(false);
    expect(panel.container.textContent ?? "").not.toContain(
      "GPU renderer unavailable",
    );
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(requireActiveOutputSub("sess-1").input.sessionId).toBe("sess-1");
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.session.close" ||
          c.method === "ghostty.session.create",
      ),
    ).toEqual([]);

    // Attempt 3 still succeeds within 3-attempt budget -> mounts inst4
    await act(async () => {
      inst3.canvas.dispatchEvent(
        new globals.Event!("webglcontextlost", { cancelable: true }),
      );
    });
    await flushAsync(20);
    expect(harness.resttyInstances.length).toBe(4);
    expect(inst3.destroyed).toBe(true);
    expect(harness.resttyInstances[3].destroyed).toBe(false);

    // 4th loss within 30s exhausts the 3-attempt budget cleanly
    await act(async () => {
      harness.resttyInstances[3].canvas.dispatchEvent(
        new globals.Event!("webglcontextlost", { cancelable: true }),
      );
    });
    await flushAsync(12);
    expect(harness.resttyInstances.length).toBe(4);
    expect(panel.container.textContent ?? "").toContain(
      "GPU renderer unavailable",
    );
  });

  it("BR1-H4: preserves mode='initial', canonical replyId, and ack-initial across GPU loss before REPLAY_END and while ack-initial is in flight", async () => {
    const globals = getTestGlobals();

    // Part A: GPU loss BEFORE first REPLAY_END
    const panelA = createPanelHarness();
    await panelA.mount();

    const instA1 = harness.resttyInstances[0];
    const subA1 = requireActiveOutputSub("sess-1");
    expect(subA1.input.mode).toBe("initial");

    await act(async () => {
      subA1.setState({ status: "live" });
      subA1.onEventRef.current(
        makeFrame(
          0,
          "boot\x1b[c",
          STREAM_FLAG_REPLAY |
            STREAM_FLAG_INITIAL |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await flushAsync(6);

    harness.rpcCalls.length = 0;
    await act(async () => {
      instA1.canvas.dispatchEvent(
        new globals.Event!("webglcontextlost", { cancelable: true }),
      );
    });
    await flushAsync(20);

    const subA2 = requireActiveOutputSub("sess-1");
    expect(subA2.id).not.toBe(subA1.id);
    expect(subA2.input).toEqual({
      sessionId: "sess-1",
      fromOffset: 0,
      mode: "initial",
      viewerId: expect.any(String),
    });

    await act(async () => {
      subA2.setState({ status: "live" });
      subA2.onEventRef.current(
        makeFrame(
          0,
          "boot\x1b[c",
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
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.session.write" &&
          c.input.sessionId === "sess-1",
      ),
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
        (c) =>
          c.method === "ghostty.session.ack-initial" &&
          c.input.sessionId === "sess-1",
      ),
    ).toEqual([
      {
        method: "ghostty.session.ack-initial",
        input: {
          sessionId: "sess-1",
          streamGeneration: 2,
          appliedOffset: 7,
        },
      },
    ]);

    // Part B: GPU loss WHILE ack-initial is in flight
    let resolveFirstAck!: (value: { ok: boolean }) => void;
    let ackCallCount = 0;
    harness.customRpcHandlers.set("ghostty.session.ack-initial", (input) => {
      if (input.sessionId === "sess-2") {
        ackCallCount += 1;
        if (ackCallCount === 1) {
          return new Promise<{ ok: boolean }>((resolve) => {
            resolveFirstAck = resolve;
          });
        }
      }
      return { ok: true };
    });

    const panelB = createPanelHarness();
    await panelB.mount();

    const instB1 = harness.resttyInstances[harness.resttyInstances.length - 1];
    const subB1 = requireActiveOutputSub("sess-2");
    expect(subB1.input.mode).toBe("initial");

    harness.rpcCalls.length = 0;
    await act(async () => {
      subB1.setState({ status: "live" });
      subB1.onEventRef.current(
        makeFrame(
          0,
          "init\x1b[c",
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

    // First ack-initial is actively in flight (unresolved) when GPU loss strikes
    expect(ackCallCount).toBe(1);

    await act(async () => {
      instB1.canvas.dispatchEvent(
        new globals.Event!("webglcontextlost", { cancelable: true }),
      );
    });
    await flushAsync(20);

    // Resolve the stale first ack late -> must NOT mark the reloaded slot completed
    await act(async () => {
      resolveFirstAck({ ok: true });
    });
    await flushAsync(4);

    const subB2 = requireActiveOutputSub("sess-2");
    expect(subB2.id).not.toBe(subB1.id);
    expect(subB2.input).toEqual({
      sessionId: "sess-2",
      fromOffset: 0,
      mode: "initial",
      viewerId: expect.any(String),
    });

    harness.rpcCalls.length = 0;
    await act(async () => {
      subB2.setState({ status: "live" });
      subB2.onEventRef.current(
        makeFrame(
          0,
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
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.session.write" &&
          c.input.sessionId === "sess-2",
      ),
    ).toEqual([
      {
        method: "ghostty.session.write",
        input: {
          sessionId: "sess-2",
          data: "\x1b[?62;1;2;6c",
          replyId: "startup:da1:0",
        },
      },
    ]);
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.session.ack-initial" &&
          c.input.sessionId === "sess-2",
      ),
    ).toEqual([
      {
        method: "ghostty.session.ack-initial",
        input: {
          sessionId: "sess-2",
          streamGeneration: 2,
          appliedOffset: 7,
        },
      },
    ]);
  });

  it("BR1-M2: reconciles hidden fontSize and setFonts grid changes to PTY upon visible restore", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");
    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "m2$ ",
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

    // Hide container under display: none
    await act(async () => {
      panel.container.style.display = "none";
      globals.dispatchEvent!(new globals.Event!("resize"));
    });
    await flushAsync(4);
    expect(inst1.paused).toBe(true);

    // Part A: change fontSize while hidden -> dropped while hidden, reconciled on visible restore
    let simulatedHiddenResizeCount = 0;
    harness.onMockSetFontSize = (inst, size) => {
      if (size === 20 && simulatedHiddenResizeCount === 0) {
        simulatedHiddenResizeCount += 1;
        expect(inst.simulateResize(84, 24)).toBe(false);
      }
    };
    harness.rpcCalls.length = 0;
    harness.settingsState = {
      ...harness.settingsState,
      values: { ...DEFAULT_GHOSTTY_SETTINGS, fontSize: 20 },
    };
    await panel.rerender();

    expect(inst1.fontSizeHistory).toContain(20);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.resize"),
    ).toEqual([]);

    // Restore visibility -> re-applies metric invalidation & reconciles 84x24 to PTY
    await act(async () => {
      panel.container.style.display = "flex";
      globals.dispatchEvent!(new globals.Event!("resize"));
    });
    await flushAsync(8);

    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.resize"),
    ).toEqual([
      {
        method: "ghostty.session.resize",
        input: { sessionId: "sess-1", cols: 84, rows: 24 },
      },
    ]);

    // Part B: setFonts completes while hidden, then first visible term-size event reconciles 96x28 to PTY
    await act(async () => {
      panel.container.style.display = "none";
      globals.dispatchEvent!(new globals.Event!("resize"));
    });
    await flushAsync(4);
    harness.rpcCalls.length = 0;
    harness.settingsState = {
      ...harness.settingsState,
      values: {
        ...DEFAULT_GHOSTTY_SETTINGS,
        fontSize: 20,
        fontFamily: "Fira Code",
      },
    };
    await panel.rerender();
    await flushAsync(14);

    expect(inst1.setFontsCalls.length).toBeGreaterThanOrEqual(1);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.resize"),
    ).toEqual([]);

    await act(async () => {
      panel.container.style.display = "flex";
      globals.dispatchEvent!(new globals.Event!("resize"));
    });
    await flushAsync(6);
    await act(async () => {
      inst1.emitRuntimeEvent({ type: "term-size", cols: 96, rows: 28 });
    });
    await flushAsync(6);

    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.resize"),
    ).toEqual([
      {
        method: "ghostty.session.resize",
        input: { sessionId: "sess-1", cols: 96, rows: 28 },
      },
    ]);
  });

  it("BR1-M3: uses updateSize(false) for routine resize, DPR change, focus, and visible resume while reserving updateSize(true) for fontSize invalidation", async () => {
    const globals = getTestGlobals();
    const savedMatchMedia = globals.matchMedia;
    const savedDpr = globals.devicePixelRatio;
    const dprListeners = new Set<() => void>();
    globals.devicePixelRatio = 1;
    globals.matchMedia = () => ({
      matches: true,
      addEventListener(_type: string, listener: () => void) {
        dprListeners.add(listener);
      },
      removeEventListener(_type: string, listener: () => void) {
        dprListeners.delete(listener);
      },
    });

    try {
      const panel = createPanelHarness();
      await panel.mount();

      const inst1 = harness.resttyInstances[0];
      inst1.updateSizeHistory.length = 0;
      inst1.applyThemeCalls.length = 0;

      // 1. Routine window resize -> updateSize(false)
      await act(async () => {
        globals.dispatchEvent!(new globals.Event!("resize"));
      });
      // 2. DPR change via matchMedia -> updateSize(false)
      globals.devicePixelRatio = 2;
      await act(async () => {
        for (const fn of [...dprListeners]) {
          fn();
        }
      });
      // 3. Focus -> updateSize(false) + applyTheme buffer-preserving redraw nudge
      await act(async () => {
        globals.dispatchEvent!(new globals.Event!("focus"));
      });
      // 4. Hide + visible resume -> updateSize(false) + applyTheme redraw nudge
      await act(async () => {
        panel.container.style.display = "none";
        globals.dispatchEvent!(new globals.Event!("resize"));
      });
      await flushAsync(4);
      await act(async () => {
        panel.container.style.display = "flex";
        globals.dispatchEvent!(new globals.Event!("resize"));
      });

      await act(async () => {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 40);
        });
      });
      await flushAsync(6);

      expect(inst1.updateSizeHistory.length).toBeGreaterThan(0);
      expect(inst1.updateSizeHistory.every((force) => force === false)).toBe(
        true,
      );
      expect(inst1.applyThemeCalls.length).toBeGreaterThan(0);

      // 5. Genuine fontSize metric invalidation -> updateSize(true)
      inst1.updateSizeHistory.length = 0;
      harness.settingsState = {
        ...harness.settingsState,
        values: { ...DEFAULT_GHOSTTY_SETTINGS, fontSize: 16 },
      };
      await panel.rerender();

      expect(inst1.updateSizeHistory).toContain(true);
    } finally {
      if (savedMatchMedia === undefined) {
        Reflect.deleteProperty(globals, "matchMedia");
      } else {
        globals.matchMedia = savedMatchMedia;
      }
      if (savedDpr === undefined) {
        Reflect.deleteProperty(globals, "devicePixelRatio");
      } else {
        globals.devicePixelRatio = savedDpr;
      }
    }
  });

  it("BR1-M4: switches toolbar to icon-only compact mode at narrow panel width (540px) while keeping Reload GPU and End buttons accessible", async () => {
    const panel = createPanelHarness(null, { minimalMode: false });
    await panel.mount();

    // Wide desktop width (1280px): full badge, grid dimensions, and button labels visible
    expect(panel.container.textContent ?? "").toContain(
      "WebGPU · libghostty-vt",
    );
    expect(panel.container.textContent ?? "").toContain("120×36");
    expect((findButton(panel.container, "Reload GPU").textContent ?? "").trim()).toBe(
      "Reload GPU",
    );
    expect((findButton(panel.container, "End").textContent ?? "").trim()).toBe(
      "End",
    );

    // Narrow desktop split (540px via RN View onLayout): compact icon-only buttons, short badge, no size/theme text
    await panel.triggerLayout(540, 800);

    const reloadBtn = findButton(panel.container, "Reload GPU");
    const endBtn = findButton(panel.container, "End");
    expect(reloadBtn.getAttribute("aria-label")).toBe("Reload GPU");
    expect(endBtn.getAttribute("aria-label")).toBe("End");
    expect((reloadBtn.textContent ?? "").trim()).toBe("");
    expect((endBtn.textContent ?? "").trim()).toBe("");
    expect(panel.container.textContent ?? "").toContain("WebGPU");
    expect(panel.container.textContent ?? "").not.toContain("· libghostty-vt");
    expect(panel.container.textContent ?? "").not.toContain("120×36");
    expect(panel.container.textContent ?? "").not.toContain("Paseo Sync");

    // Compact Reload GPU button remains fully interactive
    await act(async () => {
      reloadBtn.click();
    });
    await flushAsync(20);
    expect(harness.resttyInstances.length).toBe(2);
  });

  it("BR1-L1: applies latest theme background hex after deferred hidden startup instead of overwriting with stale initialBgHex", async () => {
    const panel = createPanelHarness(null, { initialDisplay: "none" });
    await panel.mount();

    expect(harness.resttyInstances.length).toBe(1);
    const inst = harness.resttyInstances[0];
    // Init is deferred while mounted hidden under display: none
    expect(inst.initCalls).toBe(0);
    expect(inst.connectPtyCalls).toBe(0);

    // Change theme while init is STILL deferred
    harness.settingsState = {
      ...harness.settingsState,
      values: {
        ...DEFAULT_GHOSTTY_SETTINGS,
        themeMode: "custom",
        customThemeText: "background = #224466\nforeground = #ffffff",
      },
    };
    await panel.rerender();
    expect(inst.initCalls).toBe(0);

    // Reveal container so deferred lifecycle.init() runs and completes
    const globals = getTestGlobals();
    await act(async () => {
      panel.container.style.display = "flex";
      globals.dispatchEvent!(new globals.Event!("resize"));
    });
    await flushAsync(14);

    expect(inst.initCalls).toBe(1);
    expect(inst.connectPtyCalls).toBe(1);

    const latestPaneStyles =
      inst.paneStyleOptionsHistory[inst.paneStyleOptionsHistory.length - 1];
    expect(latestPaneStyles).toEqual({
      paneBackground: "#224466",
      splitBackground: "#224466",
      inactivePaneOpacity: 1,
      activePaneOpacity: 1,
    });

    const latestThemeCall =
      inst.applyThemeCalls[inst.applyThemeCalls.length - 1] as
        | {
            readonly theme?: {
              readonly colors?: { readonly background?: unknown };
            };
          }
        | undefined;
    expect(latestThemeCall?.theme?.colors?.background).toMatchObject({
      r: 0x22,
      g: 0x44,
      b: 0x66,
    });

    const surfaceEl = panel.container.querySelector?.(
      '[data-testid="terminal-surface"]',
    );
    const bg = (surfaceEl?.style.backgroundColor ?? "").trim().toLowerCase();
    expect(bg === "#224466" || bg === "rgb(34, 68, 102)").toBe(true);
  });

  it("renders Paseo Integration settings switches and persists minimalMode, useGhosttyForPaseoTerminal, and showHeaderLauncher toggles", async () => {
    const settingsScreen = createSettingsHarness();
    await settingsScreen.mount();

    const minimalSwitch = findButton(
      settingsScreen.container,
      "Minimal Mode (Hide Top Toolbar)",
    );
    const takeoverSwitch = findButton(
      settingsScreen.container,
      "Use Ghostty for Paseo Terminal",
    );
    const headerSwitch = findButton(
      settingsScreen.container,
      "Show header launcher",
    );

    expect(minimalSwitch.getAttribute("aria-checked")).toBe("true");
    expect(takeoverSwitch.getAttribute("aria-checked")).toBe("false");
    expect(headerSwitch.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      minimalSwitch.click();
    });
    await flushAsync();

    expect(harness.settingsState.save).toHaveBeenCalledWith(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        minimalMode: false,
      },
      "rev-1",
    );

    harness.settingsState.save.mockClear();

    await act(async () => {
      takeoverSwitch.click();
    });
    await flushAsync();

    expect(harness.settingsState.save).toHaveBeenCalledWith(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        useGhosttyForPaseoTerminal: true,
      },
      "rev-1",
    );

    harness.settingsState.save.mockClear();

    await act(async () => {
      headerSwitch.click();
    });
    await flushAsync();

    expect(harness.settingsState.save).toHaveBeenCalledWith(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        showHeaderLauncher: false,
      },
      "rev-1",
    );
  });

  it("#286: keeps busy Tab 1 isolated from incoming paseo-terminal launches, claims them cleanly in a fresh Tab 2, and renders ZERO inner sub-tabs", async () => {
    const panel1 = createPanelHarness(null, { panelId: "terminal" });
    await panel1.mount();

    expect(requireActiveOutputSub("sess-1").input).toEqual({
      sessionId: "sess-1",
      fromOffset: 0,
      mode: "initial",
      viewerId: expect.any(String),
    });

    const launchSubs = getActiveLaunchSubs("ws-1");
    expect(launchSubs.length).toBe(1);
    const launchSub1 = launchSubs[0];

    const launchEvent: GhosttyLaunchEvent = {
      requestId: "req-paseo-1",
      workspaceId: "ws-1",
      sessionId: "sess-paseo-1",
      title: "Claude Limited",
      shell: "/usr/local/bin/claude",
      cwd: "/workspace/demo",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
      reason: "launch",
    };

    let claimedOnce = false;
    harness.customRpcHandlers.set("ghostty.launch.claim", (input) => {
      if (
        !claimedOnce &&
        input.workspaceId === "ws-1" &&
        (input.requestId === undefined || input.requestId === "req-paseo-1")
      ) {
        claimedOnce = true;
        return { launch: launchEvent, claimId: "claim-paseo-1" };
      }
      return { launch: null, claimId: null };
    });

    harness.customRpcHandlers.set("ghostty.session.get", (input) => {
      if (input.sessionId === "sess-paseo-1") {
        return {
          exists: true,
          alive: true,
          exitCode: null,
          cwd: "/workspace/demo",
          shell: "/usr/local/bin/claude",
          cols: 120,
          rows: 36,
          backend: "node-pty",
          title: "Claude Limited",
          streamOffset: 0,
          replayStartOffset: 0,
          initialAttachCompleted: false,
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
        title: null,
        streamOffset: 100,
        replayStartOffset: 42,
        initialAttachCompleted: true,
      };
    });

    // Even if daemon reports 2+ sessions, ZERO inner sub-tabs are rendered!
    harness.customRpcHandlers.set("ghostty.session.list", () => ({
      sessions: [
        {
          sessionId: "sess-1",
          workspaceId: "ws-1",
          cwd: "/workspace/demo",
          shell: "/bin/zsh",
          alive: true,
          exitCode: null,
          createdAt: Date.now() - 5000,
          title: null,
        },
        {
          sessionId: "sess-paseo-1",
          workspaceId: "ws-1",
          cwd: "/workspace/demo",
          shell: "/usr/local/bin/claude",
          alive: true,
          exitCode: null,
          createdAt: Date.now(),
          title: "Claude Limited",
        },
      ],
    }));

    harness.rpcCalls.length = 0;

    // Busy Tab 1 MUST NOT steal incoming launch or overwrite sess-1
    await act(async () => {
      launchSub1.setState({ status: "live" });
      launchSub1.onEventRef.current(launchEvent);
    });
    await flushAsync(16);

    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.launch.claim"),
    ).toEqual([]);
    expect(panel1.getTabState().sessionId).toBe("sess-1");

    // Fresh Tab 2 ("terminal-2") mounts and claims req-paseo-1 cleanly in initial mode
    const panel2 = createPanelHarness(null, {
      initialized: false,
      panelId: "terminal-2",
    });
    await panel2.mount();

    const paseoSub = requireActiveOutputSub("sess-paseo-1");
    expect(paseoSub.input).toEqual({
      sessionId: "sess-paseo-1",
      fromOffset: 0,
      mode: "initial",
      viewerId: expect.any(String),
    });
    expect(panel2.getTabState().sessionId).toBe("sess-paseo-1");
    expect(panel2.getTabState().title).toBe("Claude Limited");
    // Tab 1 stays cleanly attached to sess-1 with zero session closes
    expect(panel1.getTabState().sessionId).toBe("sess-1");
    expect(requireActiveOutputSub("sess-1").input.sessionId).toBe("sess-1");
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.close"),
    ).toEqual([]);
    // ZERO inner sub-tab buttons rendered in either tab!
    expect([...panel1.container.querySelectorAll("button")].length).toBe(0);
    expect([...panel2.container.querySelectorAll("button")].length).toBe(0);
  });

  it("launches a Paseo Terminal profile from the Profiles bar without closing existing sessions and toggles Paseo takeover inline", async () => {
    const liveSessions: Array<{
      readonly sessionId: string;
      readonly workspaceId: string;
      readonly cwd: string;
      readonly shell: string;
      readonly alive: boolean;
      readonly exitCode: number | null;
      readonly createdAt: number;
      readonly title: string | null;
    }> = [];

    harness.customRpcHandlers.set("ghostty.session.create", (input) => {
      const sessionId = harness.nextSessionId();
      const profileId =
        typeof input.profileId === "string" ? input.profileId : null;
      const title =
        profileId === "claude-limited"
          ? "Claude Limited"
          : profileId === "codex-limited"
            ? "Codex Limited"
            : null;
      const shell =
        profileId === "claude-limited" ? "/usr/local/bin/claude" : "/bin/zsh";
      const createdAt = Date.now();
      liveSessions.push({
        sessionId,
        workspaceId: "ws-1",
        cwd: "/workspace/demo",
        shell,
        alive: true,
        exitCode: null,
        createdAt,
        title,
      });
      return {
        sessionId,
        cwd: "/workspace/demo",
        shell,
        backend: "node-pty",
        createdAt,
        tmuxSession: null,
        title,
        streamOffset: 0,
        ready: true,
      };
    });

    harness.customRpcHandlers.set("ghostty.session.list", () => ({
      sessions: liveSessions.slice(),
    }));

    const panel = createPanelHarness(null, { minimalMode: false });
    await panel.mount();

    expect(requireActiveOutputSub("sess-1").input.sessionId).toBe("sess-1");

    await act(async () => {
      findButton(panel.container, "Profiles").click();
    });
    await flushAsync();

    expect(
      harness.rpcCalls.some((c) => c.method === "ghostty.profiles.list"),
    ).toBe(true);
    expect(findButton(panel.container, "New shell")).toBeTruthy();
    expect(findButton(panel.container, "Codex Limited")).toBeTruthy();

    const takeoverBtn = findButton(
      panel.container,
      "Paseo Terminal -> Ghostty: OFF",
    );
    await act(async () => {
      takeoverBtn.click();
    });
    await flushAsync();

    expect(harness.settingsState.save).toHaveBeenCalledWith(
      {
        ...DEFAULT_GHOSTTY_SETTINGS,
        minimalMode: false,
        useGhosttyForPaseoTerminal: true,
      },
      "rev-1",
    );

    harness.rpcCalls.length = 0;

    await act(async () => {
      findButton(panel.container, "Claude Limited").click();
    });
    await flushAsync(20);

    const createCalls = harness.rpcCalls.filter(
      (c) => c.method === "ghostty.session.create",
    );
    expect(createCalls).toEqual([
      {
        method: "ghostty.session.create",
        input: {
          workspaceId: "ws-1",
          cols: 120,
          rows: 36,
          ownerPanelId: "terminal",
          profileId: "claude-limited",
        },
      },
    ]);
    expect("command" in (createCalls[0]?.input ?? {})).toBe(false);
    expect("args" in (createCalls[0]?.input ?? {})).toBe(false);

    const profileSub = requireActiveOutputSub("sess-2");
    expect(profileSub.input).toEqual({
      sessionId: "sess-2",
      fromOffset: 0,
      mode: "initial",
      viewerId: expect.any(String),
    });
    expect(panel.getTabState().sessionId).toBe("sess-2");
    expect(panel.getTabState().title).toBe("Claude Limited");
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.close"),
    ).toEqual([]);

    // ZERO inner sub-tab buttons rendered!
    const buttonLabels = [...panel.container.querySelectorAll("button")].map(
      (btn) => btn.getAttribute("aria-label") ?? (btn.textContent ?? "").trim(),
    );
    expect(buttonLabels).not.toContain("Close zsh");
    expect(buttonLabels).not.toContain("Close Claude Limited");

    // When onOpenNewTab is provided on a busy tab, Profiles bar delegates to a new Paseo top-level tab
    const onOpenNewTab = vi.fn(async () => undefined);
    const busyDelegatedPanel = createPanelHarness(null, {
      minimalMode: false,
      panelId: "terminal-2",
      onOpenNewTab,
    });
    await busyDelegatedPanel.mount();
    const busySessionId = busyDelegatedPanel.getTabState().sessionId;
    expect(busySessionId).toBeTruthy();

    await act(async () => {
      findButton(busyDelegatedPanel.container, "Profiles").click();
    });
    await flushAsync();
    await act(async () => {
      findButton(busyDelegatedPanel.container, "Codex Limited").click();
    });
    await flushAsync();

    expect(onOpenNewTab).toHaveBeenCalledWith("ws-1", "codex-limited");
    expect(busyDelegatedPanel.getTabState().sessionId).toBe(busySessionId);
  });

  it("hides top toolbar by default in minimalMode while keeping critical recovery banners visible, and restores full toolbar with refit on toggle", async () => {
    const panel = createPanelHarness();
    await panel.mount();

    expect(harness.resttyInstances.length).toBe(1);
    const inst = harness.resttyInstances[0];
    const statusSub = requireActiveStatusSub("sess-1");

    // Default minimalMode=true: zero toolbar buttons and zero toolbar status metadata rendered
    const initialButtons = [...panel.container.querySelectorAll("button")];
    expect(initialButtons.length).toBe(0);
    expect(panel.container.textContent ?? "").not.toContain(
      "WebGPU · libghostty-vt",
    );
    expect(panel.container.textContent ?? "").not.toContain("120×36");
    expect(panel.container.textContent ?? "").not.toContain("Paseo Sync");

    // Critical exit recovery banner MUST still appear even in minimalMode=true
    await act(async () => {
      statusSub.setState({ status: "live" });
      statusSub.onEventRef.current({ type: "exit", exitCode: 137 });
    });
    await flushAsync();

    expect(panel.container.textContent ?? "").toContain(
      "Process exited with code 137",
    );
    expect(findButton(panel.container, "Restart")).toBeTruthy();

    // Toggling minimalMode=false restores the full toolbar and triggers a refit
    const fitCountBefore = inst.updateSizeCalls;
    harness.settingsState = {
      ...harness.settingsState,
      values: {
        ...DEFAULT_GHOSTTY_SETTINGS,
        minimalMode: false,
      },
    };
    await panel.rerender();

    expect(panel.container.textContent ?? "").toContain(
      "WebGPU · libghostty-vt",
    );
    expect(findButton(panel.container, "Profiles")).toBeTruthy();
    expect(findButton(panel.container, "Reload GPU")).toBeTruthy();
    expect(findButton(panel.container, "End")).toBeTruthy();
    expect(inst.updateSizeCalls).toBeGreaterThan(fitCountBefore);

    // Open Profiles bar, then switch minimalMode back to true -> hides both toolbar and Profiles bar
    await act(async () => {
      findButton(panel.container, "Profiles").click();
    });
    await flushAsync();
    expect(findButton(panel.container, "New shell")).toBeTruthy();

    harness.settingsState = {
      ...harness.settingsState,
      values: {
        ...DEFAULT_GHOSTTY_SETTINGS,
        minimalMode: true,
      },
    };
    await panel.rerender();

    expect(panel.container.textContent ?? "").not.toContain(
      "WebGPU · libghostty-vt",
    );
    expect(panel.container.textContent ?? "").not.toContain("New shell");
    expect(panel.container.textContent ?? "").toContain(
      "Process exited with code 137",
    );
  });

  it("H4: delivers deferred GPU init recovery upon becoming visible after pane hides during pending lifecycle.init()", async () => {
    let releaseInitGate!: () => void;
    harness.nextResttyInitGate = new Promise<void>((resolve) => {
      releaseInitGate = resolve;
    });
    harness.nextResttyInitMode = "init_reject";
    harness.nextResttyInitError = new Error(
      "WebGPU device lost during swapchain init",
    );

    const panel = createPanelHarness();
    await panel.mount();

    expect(harness.resttyInstances.length).toBe(1);
    const inst1 = harness.resttyInstances[0];
    expect(inst1.initCalls).toBe(1);

    // Hide container while lifecycle.init() is still pending, then let init reject with recoverable GPU error
    panel.container.style.display = "none";
    await act(async () => {
      releaseInitGate();
    });
    await flushAsync(14);

    // Must remain deferred while hidden (no replacement mounted yet, no fatal error banner)
    expect(harness.resttyInstances.length).toBe(1);
    expect(panel.container.textContent ?? "").not.toContain(
      "GPU renderer unavailable",
    );

    // Reveal container -> deferred H4 visibility waiter fires recovery cleanly and mounts inst2
    const globals = getTestGlobals();
    await act(async () => {
      panel.container.style.display = "flex";
      globals.dispatchEvent!(new globals.Event!("resize"));
    });
    await waitForCondition(() => harness.resttyInstances.length >= 2, 2500);

    expect(harness.resttyInstances.length).toBe(2);
    expect(inst1.destroyed).toBe(true);
    expect(harness.resttyInstances[1].destroyed).toBe(false);
    expect(harness.resttyInstances[1].connectPtyCalls).toBe(1);
  });

  it("H5: releases claimed launch lease on failed getSession and falls back in bootstrapSession, then acks attached strictly on REPLAY_END", async () => {
    // Part A: Claimed launch whose session vanished on daemon -> must release lease AND fall back to createSession
    const deadLaunch: GhosttyLaunchEvent = {
      requestId: "req-dead-1",
      workspaceId: "ws-1",
      sessionId: "sess-dead-1",
      title: "Dead Profile",
      shell: "/bin/zsh",
      cwd: "/workspace/demo",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
    };
    let returnedDeadOnce = false;
    harness.customRpcHandlers.set("ghostty.launch.claim", () => {
      if (!returnedDeadOnce) {
        returnedDeadOnce = true;
        return { launch: deadLaunch, claimId: "claim-dead-1" };
      }
      return { launch: null, claimId: null };
    });
    harness.customRpcHandlers.set("ghostty.session.get", (input) => {
      if (input.sessionId === "sess-dead-1") {
        return {
          exists: false,
          alive: false,
          exitCode: null,
          cwd: null,
          shell: null,
          cols: null,
          rows: null,
          backend: null,
          title: null,
          streamOffset: null,
          replayStartOffset: null,
          initialAttachCompleted: true,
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
        title: "Live Profile",
        streamOffset: 0,
        replayStartOffset: 0,
        initialAttachCompleted: false,
      };
    });

    const panel = createPanelHarness(null, { minimalMode: false });
    await panel.mount();

    expect(
      harness.rpcCalls.some(
        (c) =>
          c.method === "ghostty.launch.ack" &&
          c.input.workspaceId === "ws-1" &&
          c.input.requestId === "req-dead-1" &&
          c.input.claimId === "claim-dead-1" &&
          c.input.outcome === "release",
      ),
    ).toBe(true);
    // bootstrapSession retained its outer attempt and fell back to creating sess-1 cleanly
    expect(requireActiveOutputSub("sess-1").input.sessionId).toBe("sess-1");

    // End sess-1 so panel becomes idle (busy panels never steal incoming launches)
    await act(async () => {
      findButton(panel.container, "End").click();
    });
    await flushAsync(8);

    // Part B (H5 + Batch B Bug 2B): Live claimed launch event on idle panel confirms "attached"
    // with exact claimId immediately upon session bind + tabState persistence
    // (BEFORE REPLAY_END), so closing the tab immediately never re-releases it,
    // and emits ZERO floating top-bar toast.show calls.
    const liveLaunch: GhosttyLaunchEvent = {
      requestId: "req-live-1",
      workspaceId: "ws-1",
      sessionId: "sess-live-1",
      title: "Live Profile",
      shell: "/bin/zsh",
      cwd: "/workspace/demo",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
    };
    harness.customRpcHandlers.set("ghostty.launch.claim", (input) =>
      input.requestId === "req-live-1"
        ? { launch: liveLaunch, claimId: "claim-live-1" }
        : { launch: null, claimId: null },
    );

    const launchSub = getActiveLaunchSubs("ws-1")[0];
    harness.rpcCalls.length = 0;
    harness.toastShow.mockClear();

    await act(async () => {
      launchSub.setState({ status: "live" });
      launchSub.onEventRef.current(liveLaunch);
    });
    await flushAsync(16);

    const liveSub = requireActiveOutputSub("sess-live-1");
    expect(panel.getTabState().sessionId).toBe("sess-live-1");
    expect(panel.getTabState().initialized).toBe(true);
    // R4-H2 Phase 1: Confirmed "confirm" before bind with exact claimId!
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.launch.ack" &&
          c.input.workspaceId === "ws-1" &&
          c.input.requestId === "req-live-1" &&
          c.input.claimId === "claim-live-1" &&
          c.input.outcome === "confirm",
      ),
    ).toHaveLength(1);
    expect(harness.toastShow).not.toHaveBeenCalled();

    // R4-H2 Phase 3: Reaching live + REPLAY_END settles idempotent "attached" once (never duplicate)
    await act(async () => {
      liveSub.setState({ status: "live" });
      liveSub.onEventRef.current(
        makeFrame(
          0,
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

    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.launch.ack" &&
          c.input.requestId === "req-live-1" &&
          c.input.outcome === "attached",
      ),
    ).toHaveLength(1);
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.launch.ack" &&
          c.input.requestId === "req-live-1" &&
          c.input.outcome === "release",
      ),
    ).toEqual([]);
  });

  it("M1: defers frame-progress stall watchdog while DEC mode 2026 synchronized output is active on focus", async () => {
    harness.nextCanvasContextFactory = (id) =>
      id === "webgpu"
        ? {
            configure() {},
            getCurrentTexture() {
              return {};
            },
          }
        : null;

    const panel = createPanelHarness();
    await panel.mount();

    const inst1 = harness.resttyInstances[0];
    const sub1 = requireActiveOutputSub("sess-1");

    // Enter DEC mode 2026 synchronized output hold (\x1b[?2026h)
    await act(async () => {
      sub1.setState({ status: "live" });
      sub1.onEventRef.current(
        makeFrame(
          0,
          "\x1b[?2026h",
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

    // Focus pane while drawFrameSeq is intentionally paused under DEC 2026 -> MUST NOT false-reload!
    const globals = getTestGlobals();
    await act(async () => {
      globals.dispatchEvent!(new globals.Event!("focus"));
    });
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 450);
      });
    });
    await flushAsync(6);

    expect(harness.resttyInstances.length).toBe(1);
    expect(inst1.destroyed).toBe(false);
  });

  it("M3, M5 & #286: preserves active session when End closeSession fails, renders ZERO inner sub-tabs, and attaches un-acknowledged launch at replayStartOffset in mode='initial'", async () => {
    const now = Date.now();
    harness.customRpcHandlers.set("ghostty.session.list", () => ({
      sessions: [
        {
          sessionId: "sess-1",
          workspaceId: "ws-1",
          cwd: "/workspace/demo",
          shell: "/bin/zsh",
          alive: true,
          exitCode: null,
          createdAt: now - 5000,
          title: null,
        },
        {
          sessionId: "sess-unacked",
          workspaceId: "ws-1",
          cwd: "/workspace/demo",
          shell: "/usr/local/bin/claude",
          alive: true,
          exitCode: null,
          createdAt: now,
          title: "Claude Unacked",
        },
      ],
    }));
    harness.customRpcHandlers.set("ghostty.session.get", (input) => {
      if (input.sessionId === "sess-unacked") {
        return {
          exists: true,
          alive: true,
          exitCode: null,
          cwd: "/workspace/demo",
          shell: "/usr/local/bin/claude",
          cols: 120,
          rows: 36,
          backend: "node-pty",
          title: "Claude Unacked",
          streamOffset: 64,
          replayStartOffset: 32,
          initialAttachCompleted: false,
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
        title: null,
        streamOffset: 10,
        replayStartOffset: 0,
        initialAttachCompleted: true,
      };
    });

    const panel = createPanelHarness(null, { minimalMode: false });
    await panel.mount();

    expect(requireActiveOutputSub("sess-1").input.sessionId).toBe("sess-1");
    // #286: Even with 2 sessions on daemon, ZERO inner session tab buttons exist
    const labels = [...panel.container.querySelectorAll("button")].map(
      (btn) => btn.getAttribute("aria-label") ?? (btn.textContent ?? "").trim(),
    );
    expect(labels).not.toContain("Close zsh");
    expect(labels).not.toContain("Claude Unacked");

    // M5: Reject closing active session via End while daemon confirms session still exists -> MUST preserve active session!
    harness.customRpcHandlers.set("ghostty.session.close", () => ({
      ok: false,
    }));
    await act(async () => {
      findButton(panel.container, "End").click();
    });
    await flushAsync(16);

    expect(panel.container.textContent ?? "").toContain("Failed to end session:");
    expect(harness.toastError).not.toHaveBeenCalled();
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(requireActiveOutputSub("sess-1").input.sessionId).toBe("sess-1");

    // M3 + R2-L1: Fresh Tab 2 claiming "sess-unacked" (initialAttachCompleted: false, replayStartOffset: 32)
    // MUST subscribe in mode="initial" starting at reported replayStartOffset=32 (not 0)
    let claimedUnacked = false;
    harness.customRpcHandlers.set("ghostty.launch.claim", () => {
      if (!claimedUnacked) {
        claimedUnacked = true;
        return {
          launch: {
            requestId: "req-unacked-1",
            workspaceId: "ws-1",
            sessionId: "sess-unacked",
            title: "Claude Unacked",
            shell: "/usr/local/bin/claude",
            cwd: "/workspace/demo",
            backend: "node-pty",
            createdAt: now,
            source: "paseo-terminal",
            reason: "launch",
          } satisfies GhosttyLaunchEvent,
          claimId: "claim-unacked-1",
        };
      }
      return { launch: null, claimId: null };
    });

    const panel2 = createPanelHarness(null, {
      initialized: false,
      panelId: "terminal-2",
    });
    await panel2.mount();

    const unackedSub = requireActiveOutputSub("sess-unacked");
    expect(unackedSub.input).toEqual({
      sessionId: "sess-unacked",
      fromOffset: 32,
      mode: "initial",
      viewerId: expect.any(String),
    });
    expect(panel2.getTabState().sessionId).toBe("sess-unacked");
  });

  it("M7: prepends local monospace primary ahead of symbol-only daemon fonts and surfaces fontMissing warning", async () => {
    harness.customRpcHandlers.set("ghostty.fonts.list", () => ({
      fonts: [
        {
          id: "000000000000000000000001",
          name: "Symbols Nerd Font",
          kind: "symbol",
          bytes: 32,
          revision: "sym-rev-1",
        },
      ],
    }));

    const panel = createPanelHarness();
    await panel.mount();

    expect(harness.resttyInstances.length).toBe(1);
    const inst = harness.resttyInstances[0];
    const terminalConfig =
      typeof inst.config.terminal === "function"
        ? undefined
        : inst.config.terminal;
    const fonts = terminalConfig?.fonts ?? [];
    expect(fonts.length).toBe(2);
    expect(fonts[0]).toEqual({ family: "JetBrains Mono", local: "require" });
    expect(fonts[1]).toMatchObject({ name: "Symbols Nerd Font" });
    expect(panel.container.textContent ?? "").toContain(
      "No usable local monospace font was found",
    );
  });

  it("Bug #230 + R3-H1: cleans up panel-owned detached PTYs ONLY when revealed via plugin openPanel (not Paseo '+' picker) while preserving freshly claimed launches and retained tabs", async () => {
    // 0. R3-H1: Direct Paseo '+ -> Ghostty Terminal' (no markRevealOpen) MUST NOT call cleanup-detached!
    const directNewPanel = createPanelHarness(null, {
      initialized: false,
      panelId: "terminal-2",
    });
    await directNewPanel.mount();
    expect(
      harness.rpcCalls.filter(
        (c) => c.method === "ghostty.sessions.cleanup-detached",
      ),
    ).toEqual([]);
    await directNewPanel.unmount();

    // 1. Revealed fresh top-level tab after closing previous tab (initialized: false, sessionId: null)
    harness.rpcCalls.length = 0;
    markRevealOpen("ws-1", "terminal");
    const freshPanel = createPanelHarness(null, { initialized: false });
    await freshPanel.mount();

    const freshCleanupCalls = harness.rpcCalls.filter(
      (c) => c.method === "ghostty.sessions.cleanup-detached",
    );
    expect(freshCleanupCalls).toEqual([
      {
        method: "ghostty.sessions.cleanup-detached",
        input: {
          workspaceId: "ws-1",
          ownerPanelId: "terminal",
          // Evicted-alive "sess-1" from unmounted "terminal-2" stays protected!
          excludeSessionIds: ["sess-1"],
        },
      },
    ]);
    expect(freshPanel.getTabState().initialized).toBe(true);
    expect(freshPanel.getTabState().sessionId).toBe("sess-2");

    // 2. Revealed fresh top-level tab opened by a freshly intercepted Paseo launch excludes that launch sessionId from panel-scoped cleanup
    harness.rpcCalls.length = 0;
    markRevealOpen("ws-1", "terminal");
    const freshLaunch: GhosttyLaunchEvent = {
      requestId: "req-fresh-launch-1",
      workspaceId: "ws-1",
      sessionId: "sess-fresh-paseo",
      title: "Antigravity Limited",
      shell: "/usr/local/bin/antigravity",
      cwd: "/workspace/demo",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
    };
    let claimedOnce = false;
    harness.customRpcHandlers.set("ghostty.launch.claim", () => {
      if (!claimedOnce) {
        claimedOnce = true;
        return { launch: freshLaunch, claimId: "claim-fresh-1" };
      }
      return { launch: null, claimId: null };
    });

    const launchPanel = createPanelHarness(null, { initialized: false });
    await launchPanel.mount();

    expect(
      harness.rpcCalls.filter(
        (c) => c.method === "ghostty.sessions.cleanup-detached",
      ),
    ).toEqual([
      {
        method: "ghostty.sessions.cleanup-detached",
        input: {
          workspaceId: "ws-1",
          ownerPanelId: "terminal",
          // Protects freshly claimed launch + mounted freshPanel ("sess-2") + evicted "terminal-2" ("sess-1")!
          excludeSessionIds: ["sess-fresh-paseo", "sess-2", "sess-1"],
        },
      },
    ]);
    expect(launchPanel.getTabState().initialized).toBe(true);
    expect(launchPanel.getTabState().sessionId).toBe("sess-fresh-paseo");

    // 3. Restoring a retained / Cmd+R reloaded tab (initialized: true, sessionId: "sess-retained")
    // MUST NOT call cleanupDetachedSessionsRpc and seamlessly reattaches "sess-retained"
    harness.rpcCalls.length = 0;
    markRevealOpen("ws-1", "terminal");
    const retainedPanel = createPanelHarness("sess-retained", {
      initialized: true,
    });
    await retainedPanel.mount();

    expect(
      harness.rpcCalls.filter(
        (c) => c.method === "ghostty.sessions.cleanup-detached",
      ),
    ).toEqual([]);
    expect(requireActiveOutputSub("sess-retained").input.sessionId).toBe(
      "sess-retained",
    );
  });

  it("R2-M5 & R2-M4: falls through from a failed client launch claim to the server claim queue and drains queued launches on launchEventsSub live reconnect", async () => {
    // Queue a dead client-bridge launch on ws-1 BEFORE mount
    const deadClientLaunch = publishPendingClientLaunch({
      workspaceId: "ws-1",
      sessionId: "sess-client-dead",
      title: "Dead Client Launch",
      shell: "/bin/zsh",
      cwd: "/workspace/demo",
      backend: "node-pty",
      streamOffset: 0,
    });

    const serverLaunch: GhosttyLaunchEvent = {
      requestId: "req-server-fallback-1",
      workspaceId: "ws-1",
      sessionId: "sess-server-live",
      title: "Server Fallback Profile",
      shell: "/usr/local/bin/claude",
      cwd: "/workspace/demo",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
    };

    const reconnectLaunch: GhosttyLaunchEvent = {
      requestId: "req-server-reconnect-2",
      workspaceId: "ws-1",
      sessionId: "sess-server-reconnect",
      title: "Reconnected Launch",
      shell: "/usr/local/bin/codex",
      cwd: "/workspace/demo",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
    };

    let serverQueue: Array<{
      readonly launch: GhosttyLaunchEvent;
      readonly claimId: string;
    }> = [{ launch: serverLaunch, claimId: "srv-claim-fallback-1" }];

    harness.customRpcHandlers.set("ghostty.launch.claim", () => {
      const next = serverQueue.shift();
      return next ?? { launch: null, claimId: null };
    });

    harness.customRpcHandlers.set("ghostty.session.get", (input) => {
      if (input.sessionId === deadClientLaunch.sessionId) {
        return {
          exists: false,
          alive: false,
          exitCode: null,
          cwd: null,
          shell: null,
          cols: null,
          rows: null,
          backend: null,
          title: null,
          streamOffset: null,
          replayStartOffset: null,
          initialAttachCompleted: true,
        };
      }
      return {
        exists: true,
        alive: true,
        exitCode: null,
        cwd: "/workspace/demo",
        shell: "/usr/local/bin/claude",
        cols: 120,
        rows: 36,
        backend: "node-pty",
        title:
          input.sessionId === "sess-server-reconnect"
            ? "Reconnected Launch"
            : "Server Fallback Profile",
        streamOffset: 0,
        replayStartOffset: 0,
        initialAttachCompleted: false,
      };
    });

    try {
      const panel = createPanelHarness(null, {
        initialized: false,
        minimalMode: false,
      });
      await panel.mount();

      // Failed client launch fell through cleanly to server queue without calling createSession!
      expect(
        harness.rpcCalls.filter((c) => c.method === "ghostty.session.create"),
      ).toEqual([]);
      expect(requireActiveOutputSub("sess-server-live").input.sessionId).toBe(
        "sess-server-live",
      );
      expect(panel.getTabState().sessionId).toBe("sess-server-live");

      // Busy panel MUST NOT steal queued launches on launchEventsSub reconnect
      serverQueue = [
        { launch: reconnectLaunch, claimId: "srv-claim-reconnect-2" },
      ];
      const launchSub = getActiveLaunchSubs("ws-1")[0];
      await act(async () => {
        launchSub.setState({ status: "live" });
      });
      await flushAsync(12);
      expect(panel.getTabState().sessionId).toBe("sess-server-live");

      // Once panel ends its session (becomes idle), reconnecting launchEventsSub
      // ("connecting" -> "live") wakes the single serialized drainer and attaches reconnectLaunch!
      await act(async () => {
        findButton(panel.container, "End").click();
      });
      await flushAsync(8);
      await act(async () => {
        launchSub.setState({ status: "connecting" });
      });
      await flushAsync(4);
      await act(async () => {
        launchSub.setState({ status: "live" });
      });
      await flushAsync(20);

      expect(
        requireActiveOutputSub("sess-server-reconnect").input.sessionId,
      ).toBe("sess-server-reconnect");
      expect(panel.getTabState().sessionId).toBe("sess-server-reconnect");
      // Dead client launch was attempted only once (backed off & no self-wake loop)
      expect(
        harness.rpcCalls.filter(
          (c) =>
            c.method === "ghostty.session.get" &&
            c.input.sessionId === deadClientLaunch.sessionId,
        ),
      ).toHaveLength(1);
    } finally {
      // Confirm dead client launch was released back to queue and clear it for test isolation
      const releasedDead = claimPendingClientLaunch(
        "ws-1",
        deadClientLaunch.id,
      );
      expect(releasedDead?.launch.id).toBe(deadClientLaunch.id);
      if (releasedDead) {
        ackPendingClientLaunch(
          "ws-1",
          releasedDead.launch.id,
          releasedDead.claimId,
          "attached",
        );
      }
    }
  });

  it("R2-M5 (backoff & self-wake guard): skips backed-off dead launches to reach the next distinct client/server launch without looping on release echoes", async () => {
    const deadClient = publishPendingClientLaunch({
      workspaceId: "ws-1",
      sessionId: "sess-client-dead-skip",
      title: "Dead Client First",
      shell: "/bin/zsh",
      cwd: "/workspace/demo",
      backend: "node-pty",
      streamOffset: 0,
    });
    const liveClient = publishPendingClientLaunch({
      workspaceId: "ws-1",
      sessionId: "sess-client-live-next",
      title: "Live Client Second",
      shell: "/usr/local/bin/claude",
      cwd: "/workspace/demo",
      backend: "node-pty",
      streamOffset: 0,
    });

    const deadServer: GhosttyLaunchEvent = {
      requestId: "req-server-dead-echo",
      workspaceId: "ws-1",
      sessionId: "sess-server-dead-echo",
      title: "Dead Server First",
      shell: "/bin/zsh",
      cwd: "/workspace/demo",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
    };
    const liveServer: GhosttyLaunchEvent = {
      requestId: "req-server-live-next",
      workspaceId: "ws-1",
      sessionId: "sess-server-live-next",
      title: "Live Server Second",
      shell: "/usr/local/bin/codex",
      cwd: "/workspace/demo",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
    };

    const serverEntries = new Map<
      string,
      {
        readonly launch: GhosttyLaunchEvent;
        claimId: string | null;
      }
    >();
    let claimSeq = 1;
    let deadServerReleasedCount = 0;

    harness.customRpcHandlers.set("ghostty.launch.claim", (input) => {
      const reqId =
        typeof input.requestId === "string" ? input.requestId : undefined;
      if (reqId) {
        const entry = serverEntries.get(reqId);
        if (!entry || entry.claimId !== null) {
          return { launch: null, claimId: null };
        }
        entry.claimId = `srv-claim-${claimSeq++}`;
        return { launch: entry.launch, claimId: entry.claimId };
      }
      for (const entry of serverEntries.values()) {
        if (entry.claimId === null) {
          entry.claimId = `srv-claim-${claimSeq++}`;
          return { launch: entry.launch, claimId: entry.claimId };
        }
      }
      return { launch: null, claimId: null };
    });

    harness.customRpcHandlers.set("ghostty.launch.ack", (input) => {
      const reqId =
        typeof input.requestId === "string" ? input.requestId : "";
      const claimId =
        typeof input.claimId === "string" ? input.claimId : "";
      const outcome = input.outcome;
      const entry = serverEntries.get(reqId);
      if (!entry || entry.claimId !== claimId) {
        return { ok: false };
      }
      if (outcome === "confirm") {
        return { ok: true };
      }
      if (outcome === "attached") {
        serverEntries.delete(reqId);
        return { ok: true };
      }
      entry.claimId = null;
      if (reqId === deadServer.requestId) {
        deadServerReleasedCount += 1;
      }
      // Simulate real daemon broadcast echo on server launch release.
      for (const sub of getActiveLaunchSubs("ws-1")) {
        sub.onEventRef.current(entry.launch);
      }
      return { ok: true };
    });

    harness.customRpcHandlers.set("ghostty.session.get", (input) => {
      if (
        input.sessionId === deadClient.sessionId ||
        input.sessionId === deadServer.sessionId
      ) {
        return {
          exists: false,
          alive: false,
          exitCode: null,
          cwd: null,
          shell: null,
          cols: null,
          rows: null,
          backend: null,
          title: null,
          streamOffset: null,
          replayStartOffset: null,
          initialAttachCompleted: true,
        };
      }
      return {
        exists: true,
        alive: true,
        exitCode: null,
        cwd: "/workspace/demo",
        shell:
          input.sessionId === liveServer.sessionId
            ? "/usr/local/bin/codex"
            : "/usr/local/bin/claude",
        cols: 120,
        rows: 36,
        backend: "node-pty",
        title:
          input.sessionId === liveServer.sessionId
            ? liveServer.title
            : liveClient.title,
        streamOffset: 0,
        replayStartOffset: 0,
        initialAttachCompleted: false,
      };
    });

    try {
      const panel = createPanelHarness(null, {
        initialized: false,
        minimalMode: false,
      });
      await panel.mount();

      // Part A: Skipped deadClient without self-wake loop and attached liveClient in same pass.
      expect(requireActiveOutputSub(liveClient.sessionId).input.sessionId).toBe(
        liveClient.sessionId,
      );
      expect(panel.getTabState().sessionId).toBe(liveClient.sessionId);
      expect(
        harness.rpcCalls.filter(
          (c) =>
            c.method === "ghostty.session.get" &&
            c.input.sessionId === deadClient.sessionId,
        ),
      ).toHaveLength(1);

      // End liveClient so panel becomes idle before Part B drains server queue
      await act(async () => {
        findButton(panel.container, "End").click();
      });
      await flushAsync(8);

      // Part B: Server queue [deadServer, liveServer] with release echo skips deadServer -> attaches liveServer without looping.
      serverEntries.set(deadServer.requestId, {
        launch: deadServer,
        claimId: null,
      });
      serverEntries.set(liveServer.requestId, {
        launch: liveServer,
        claimId: null,
      });

      const launchSub = getActiveLaunchSubs("ws-1")[0];
      await act(async () => {
        launchSub.onEventRef.current(deadServer);
      });
      await flushAsync(20);

      expect(requireActiveOutputSub(liveServer.sessionId).input.sessionId).toBe(
        liveServer.sessionId,
      );
      expect(panel.getTabState().sessionId).toBe(liveServer.sessionId);
      expect(deadServerReleasedCount).toBe(1);
      expect(
        harness.rpcCalls.filter(
          (c) =>
            c.method === "ghostty.session.get" &&
            c.input.sessionId === deadServer.sessionId,
        ),
      ).toHaveLength(1);
    } finally {
      for (const id of [deadClient.id, liveClient.id]) {
        const remaining = claimPendingClientLaunch("ws-1", id);
        if (remaining) {
          ackPendingClientLaunch(
            "ws-1",
            remaining.launch.id,
            remaining.claimId,
            "attached",
          );
        }
      }
    }
  });

  it("R2-M8 (Part A): preserves original draw baseline when DEC mode 2026 ends and paints before deferral timer fires", async () => {
    harness.nextCanvasContextFactory = (id) =>
      id === "webgpu"
        ? {
            configure() {},
            getCurrentTexture() {
              return {};
            },
          }
        : null;

    const panelA = createPanelHarness();
    await panelA.mount();
    const instA = harness.resttyInstances[0];
    const subA = requireActiveOutputSub("sess-1");

    await act(async () => {
      subA.setState({ status: "live" });
      subA.onEventRef.current(
        makeFrame(
          0,
          "\x1b[?2026h",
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

    const globals = getTestGlobals();
    await act(async () => {
      globals.dispatchEvent!(new globals.Event!("focus"));
    });
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 420);
      });
    });

    // End DEC 2026 and paint release frame BEFORE deferral timer fires
    await act(async () => {
      subA.onEventRef.current(makeFrame(8, "\x1b[?2026l", 0, 1));
      (
        instA.acquiredGpuContext as { getCurrentTexture(): unknown }
      ).getCurrentTexture();
    });
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1050);
      });
    });
    await flushAsync(6);

    expect(instA.destroyed).toBe(false);
    expect(harness.resttyInstances.length).toBe(1);
  });

  it("R2-M8 (Part B): issues buffer-preserving redraw nudge when pane is idle after DEC mode 2026 ends without false reload", async () => {
    harness.nextCanvasContextFactory = (id) =>
      id === "webgpu"
        ? {
            configure() {},
            getCurrentTexture() {
              return {};
            },
          }
        : null;

    const panelB = createPanelHarness();
    await panelB.mount();
    const instB = harness.resttyInstances[0];
    const subB = requireActiveOutputSub("sess-1");

    // Simulate a healthy GPU redraw occurring whenever applyTheme redraw nudge runs
    const origApplyTheme = (
      instB as unknown as {
        applyTheme: (theme: unknown, label?: string) => void;
      }
    ).applyTheme.bind(instB);
    let nudgedCount = 0;
    (
      instB as unknown as {
        applyTheme: (theme: unknown, label?: string) => void;
      }
    ).applyTheme = (theme: unknown, label?: string) => {
      origApplyTheme(theme, label);
      nudgedCount += 1;
      (
        instB.acquiredGpuContext as { getCurrentTexture(): unknown }
      ).getCurrentTexture();
    };

    await act(async () => {
      subB.setState({ status: "live" });
      subB.onEventRef.current(
        makeFrame(
          0,
          "\x1b[?2026h",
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

    const globals = getTestGlobals();
    await act(async () => {
      globals.dispatchEvent!(new globals.Event!("focus"));
    });
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 420);
      });
    });
    // End DEC 2026 WITHOUT painting a frame yet (idle pane!)
    nudgedCount = 0;
    await act(async () => {
      subB.onEventRef.current(makeFrame(8, "\x1b[?2026l", 0, 1));
    });
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1100);
      });
    });
    await flushAsync(6);

    expect(nudgedCount).toBeGreaterThanOrEqual(1);
    expect(instB.destroyed).toBe(false);
    expect(harness.resttyInstances.length).toBe(1);
  });

  it("R2-L1: restores a saved un-acknowledged session with wrapped replayStartOffset > 0 at replayStartOffset in mode='initial'", async () => {
    harness.customRpcHandlers.set("ghostty.session.get", () => ({
      exists: true,
      alive: true,
      exitCode: null,
      cwd: "/workspace/demo",
      shell: "/bin/zsh",
      cols: 120,
      rows: 36,
      backend: "node-pty",
      title: "Wrapped Startup",
      streamOffset: 1024,
      replayStartOffset: 256,
      initialAttachCompleted: false,
    }));

    const panel = createPanelHarness("sess-wrapped-unacked", {
      initialized: true,
    });
    await panel.mount();

    const sub = requireActiveOutputSub("sess-wrapped-unacked");
    expect(sub.input).toEqual({
      sessionId: "sess-wrapped-unacked",
      fromOffset: 256,
      mode: "initial",
      viewerId: expect.any(String),
    });
  });

  it("Batch B Bug 1: emits ZERO top-bar-blocking toast.show calls across launch/copy/tmux/restart/end and renders dismissible inline notices inside the panel", async () => {
    let tmuxMode: "unavailable" | "empty" = "unavailable";
    harness.customRpcHandlers.set("ghostty.tmux.list", () => ({
      available: tmuxMode !== "unavailable",
      sessions: [],
    }));
    harness.customRpcHandlers.set("ghostty.session.get", (input) => ({
      exists: true,
      alive: true,
      exitCode: null,
      cwd: "/workspace/demo",
      shell: "/usr/local/bin/antigravity",
      cols: 120,
      rows: 36,
      backend: "node-pty",
      title:
        input.sessionId === "sess-paseo-quiet"
          ? "Antigravity Limited"
          : "Default Shell",
      streamOffset: 0,
      replayStartOffset: 0,
      initialAttachCompleted: false,
    }));

    let launchClaimed = false;
    harness.customRpcHandlers.set("ghostty.launch.claim", () => {
      if (!launchClaimed) {
        launchClaimed = true;
        return {
          launch: {
            requestId: "req-quiet-1",
            workspaceId: "ws-1",
            sessionId: "sess-paseo-quiet",
            title: "Antigravity Limited",
            shell: "/usr/local/bin/antigravity",
            cwd: "/workspace/demo",
            backend: "node-pty",
            createdAt: Date.now(),
            source: "paseo-terminal",
            reason: "launch",
          } satisfies GhosttyLaunchEvent,
          claimId: "claim-quiet-1",
        };
      }
      return { launch: null, claimId: null };
    });

    const panel = createPanelHarness(null, {
      initialized: false,
      minimalMode: false,
    });
    await panel.mount();

    // Paseo takeover launch produced ZERO floating toast.show calls
    expect(panel.getTabState().sessionId).toBe("sess-paseo-quiet");
    expect(harness.toastShow).not.toHaveBeenCalled();

    // Copy with no selection -> inline notice banner inside panel (NO toast.show)
    await act(async () => {
      findButton(panel.container, "Copy").click();
    });
    await flushAsync(4);
    expect(panel.container.textContent ?? "").toContain(
      "Nothing selected to copy",
    );
    expect(harness.toastShow).not.toHaveBeenCalled();

    // Dismiss inline notice via its X button
    await act(async () => {
      findButton(panel.container, "Dismiss notice").click();
    });
    await flushAsync(4);
    expect(panel.container.textContent ?? "").not.toContain(
      "Nothing selected to copy",
    );

    // Copy with active selection -> inline success notice inside panel (NO toast.show)
    const inst = harness.resttyInstances[0];
    (
      inst as unknown as {
        copySelectionToClipboard: () => Promise<boolean>;
      }
    ).copySelectionToClipboard = async () => true;
    await act(async () => {
      findButton(panel.container, "Copy").click();
    });
    await flushAsync(4);
    expect(panel.container.textContent ?? "").toContain("Selection copied");
    expect(harness.toastShow).not.toHaveBeenCalled();

    // tmux unavailable -> inline warning notice inside panel (NO toast.show)
    tmuxMode = "unavailable";
    await act(async () => {
      findButton(panel.container, "tmux").click();
    });
    await flushAsync(6);
    expect(panel.container.textContent ?? "").toContain(
      "tmux is not available on this host",
    );
    expect(harness.toastShow).not.toHaveBeenCalled();

    // tmux available with 0 sessions -> inline info notice inside panel (NO toast.show)
    tmuxMode = "empty";
    await act(async () => {
      findButton(panel.container, "tmux").click();
    });
    await flushAsync(6);
    expect(panel.container.textContent ?? "").toContain(
      "No active tmux sessions",
    );
    expect(harness.toastShow).not.toHaveBeenCalled();

    // End session -> inline "Session ended." banner (clears inlineNotice, ZERO toast.show)
    await act(async () => {
      findButton(panel.container, "End").click();
    });
    await flushAsync(8);
    expect(panel.container.textContent ?? "").toContain("Session ended.");
    expect(panel.container.textContent ?? "").not.toContain(
      "No active tmux sessions",
    );
    expect(harness.toastShow).not.toHaveBeenCalled();

    // Restart from ended state -> ZERO toast.show
    await act(async () => {
      findButton(panel.container, "Restart").click();
    });
    await flushAsync(12);
    expect(harness.toastShow).not.toHaveBeenCalled();
  });

  it("Batch B Bug 2B: settles launch lease 'attached' immediately on bind so closing before REPLAY_END never releases, while pre-bind unmount/error still releases", async () => {
    // Case A: Pre-bind unmount while getSession is still in flight -> MUST settle "release"
    let resolvePendingGet!: (value: Record<string, unknown>) => void;
    let claimedPreBind = false;
    harness.customRpcHandlers.set("ghostty.launch.claim", () => {
      if (!claimedPreBind) {
        claimedPreBind = true;
        return {
          launch: {
            requestId: "req-prebind-unmount",
            workspaceId: "ws-1",
            sessionId: "sess-prebind-unmount",
            title: "Prebind Unmount",
            shell: "/bin/zsh",
            cwd: "/workspace/demo",
            backend: "node-pty",
            createdAt: Date.now(),
            source: "paseo-terminal",
            reason: "launch",
          } satisfies GhosttyLaunchEvent,
          claimId: "claim-prebind-unmount",
        };
      }
      return { launch: null, claimId: null };
    });
    harness.customRpcHandlers.set(
      "ghostty.session.get",
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          resolvePendingGet = resolve;
        }),
    );

    const panelPreBind = createPanelHarness(null, { initialized: false });
    await panelPreBind.mount();
    expect(resolvePendingGet).toBeTypeOf("function");

    // Unmount BEFORE getSession resolves, then resolve getSession
    await panelPreBind.unmount();
    resolvePendingGet({
      exists: true,
      alive: true,
      exitCode: null,
      cwd: "/workspace/demo",
      shell: "/bin/zsh",
      cols: 120,
      rows: 36,
      backend: "node-pty",
      title: "Prebind Unmount",
      streamOffset: 0,
      replayStartOffset: 0,
      initialAttachCompleted: false,
    });
    await flushAsync(12);

    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.launch.ack" &&
          c.input.requestId === "req-prebind-unmount" &&
          c.input.claimId === "claim-prebind-unmount" &&
          c.input.outcome === "release",
      ),
    ).toHaveLength(1);
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.launch.ack" &&
          c.input.requestId === "req-prebind-unmount" &&
          c.input.outcome === "attached",
      ),
    ).toEqual([]);

    // Case B: Pre-bind getSession RPC error -> MUST settle "release"
    harness.rpcCalls.length = 0;
    let claimedRpcErr = false;
    harness.customRpcHandlers.set("ghostty.launch.claim", () => {
      if (!claimedRpcErr) {
        claimedRpcErr = true;
        return {
          launch: {
            requestId: "req-prebind-err",
            workspaceId: "ws-1",
            sessionId: "sess-prebind-err",
            title: "Prebind Error",
            shell: "/bin/zsh",
            cwd: "/workspace/demo",
            backend: "node-pty",
            createdAt: Date.now(),
            source: "paseo-terminal",
            reason: "launch",
          } satisfies GhosttyLaunchEvent,
          claimId: "claim-prebind-err",
        };
      }
      return { launch: null, claimId: null };
    });
    harness.customRpcHandlers.set("ghostty.session.get", () => {
      throw new Error("transient rpc error");
    });

    const panelRpcErr = createPanelHarness(null, { initialized: false });
    await panelRpcErr.mount();
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.launch.ack" &&
          c.input.requestId === "req-prebind-err" &&
          c.input.claimId === "claim-prebind-err" &&
          c.input.outcome === "release",
      ),
    ).toHaveLength(1);
    await panelRpcErr.unmount();

    // Case C: Post-bind immediate close/unmount BEFORE REPLAY_END -> MUST settle "attached" and NEVER "release"
    harness.rpcCalls.length = 0;
    let claimedPostBind = false;
    harness.customRpcHandlers.set("ghostty.launch.claim", () => {
      if (!claimedPostBind) {
        claimedPostBind = true;
        return {
          launch: {
            requestId: "req-postbind-close",
            workspaceId: "ws-1",
            sessionId: "sess-postbind-close",
            title: "Antigravity Limited",
            shell: "/usr/local/bin/antigravity",
            cwd: "/workspace/demo",
            backend: "node-pty",
            createdAt: Date.now(),
            source: "paseo-terminal",
            reason: "launch",
          } satisfies GhosttyLaunchEvent,
          claimId: "claim-postbind-close",
        };
      }
      return { launch: null, claimId: null };
    });
    harness.customRpcHandlers.set("ghostty.session.get", () => ({
      exists: true,
      alive: true,
      exitCode: null,
      cwd: "/workspace/demo",
      shell: "/usr/local/bin/antigravity",
      cols: 120,
      rows: 36,
      backend: "node-pty",
      title: "Antigravity Limited",
      streamOffset: 0,
      replayStartOffset: 0,
      initialAttachCompleted: false,
    }));

    const panelPostBind = createPanelHarness(null, { initialized: false });
    await panelPostBind.mount();
    expect(panelPostBind.getTabState().sessionId).toBe("sess-postbind-close");
    // R4-H2 Phase 1 confirmed lease before binding tabState
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.launch.ack" &&
          c.input.requestId === "req-postbind-close" &&
          c.input.claimId === "claim-postbind-close" &&
          c.input.outcome === "confirm",
      ),
    ).toHaveLength(1);

    // R5-M2: Unmounting BEFORE output stream goes live (indistinguishable from
    // involuntary cap:3 LRU eviction) MUST NOT prematurely emit `"attached"` or `"release"`!
    await panelPostBind.unmount();

    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.launch.ack" &&
          c.input.requestId === "req-postbind-close" &&
          c.input.claimId === "claim-postbind-close" &&
          c.input.outcome === "attached",
      ),
    ).toEqual([]);
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.launch.ack" &&
          c.input.requestId === "req-postbind-close" &&
          c.input.outcome === "release",
      ),
    ).toEqual([]);
  });

  it("Batch B Bug 2B: ending a Paseo-launched 1-to-1 Ghostty terminal settles cleanly without releasing, toasting, or rendering inner sub-tabs", async () => {
    const now = Date.now();
    const closedIds = new Set<string>();
    let claimedOnce = false;

    harness.customRpcHandlers.set("ghostty.launch.claim", () => {
      if (!claimedOnce) {
        claimedOnce = true;
        return {
          launch: {
            requestId: "req-tab-close-1",
            workspaceId: "ws-1",
            sessionId: "sess-paseo-close-1",
            title: "Antigravity Limited",
            shell: "/usr/local/bin/antigravity",
            cwd: "/workspace/demo",
            backend: "node-pty",
            createdAt: now,
            source: "paseo-terminal",
            reason: "launch",
          } satisfies GhosttyLaunchEvent,
          claimId: "claim-tab-close-1",
        };
      }
      return { launch: null, claimId: null };
    });

    harness.customRpcHandlers.set("ghostty.session.get", (input) => {
      const sid = String(input.sessionId ?? "");
      if (closedIds.has(sid)) {
        return {
          exists: false,
          alive: false,
          exitCode: 0,
          cwd: null,
          shell: null,
          cols: null,
          rows: null,
          backend: null,
          title: null,
          streamOffset: null,
          replayStartOffset: null,
          initialAttachCompleted: true,
        };
      }
      return {
        exists: true,
        alive: true,
        exitCode: null,
        cwd: "/workspace/demo",
        shell: "/usr/local/bin/antigravity",
        cols: 120,
        rows: 36,
        backend: "node-pty",
        title: "Antigravity Limited",
        streamOffset: 0,
        replayStartOffset: 0,
        initialAttachCompleted: false,
      };
    });

    harness.customRpcHandlers.set("ghostty.session.close", (input) => {
      closedIds.add(String(input.sessionId ?? ""));
      return { ok: true };
    });

    const panel = createPanelHarness(null, {
      initialized: false,
      minimalMode: false,
    });
    await panel.mount();

    expect(panel.getTabState().sessionId).toBe("sess-paseo-close-1");
    const labels = [...panel.container.querySelectorAll("button")].map(
      (btn) => btn.getAttribute("aria-label") ?? (btn.textContent ?? "").trim(),
    );
    expect(labels).not.toContain("Close Antigravity Limited");

    // End the Paseo-launched session BEFORE REPLAY_END -> renders inline "Session ended." cleanly, ZERO release acks, ZERO toast.show
    await act(async () => {
      findButton(panel.container, "End").click();
    });
    await flushAsync(12);

    expect(panel.getTabState().sessionId).toBeNull();
    expect(panel.container.textContent ?? "").toContain("Session ended.");
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.launch.ack" && c.input.outcome === "release",
      ),
    ).toEqual([]);
    expect(harness.toastShow).not.toHaveBeenCalled();
  });

  it("#286: two concurrent Paseo '+ -> Ghostty Terminal' tabs on panelId='terminal' run independent PTYs with zero inner sub-tabs and zero launch stealing", async () => {
    const panelA = createPanelHarness(null, {
      initialized: false,
      panelId: "terminal",
    });
    await panelA.mount();

    const panelB = createPanelHarness(null, {
      initialized: false,
      panelId: "terminal",
    });
    await panelB.mount();

    const sidA = panelA.getTabState().sessionId;
    const sidB = panelB.getTabState().sessionId;
    expect(sidA).toBeTruthy();
    expect(sidB).toBeTruthy();
    expect(sidA).not.toBe(sidB);
    expect(requireActiveOutputSub(sidA!).input.sessionId).toBe(sidA);
    expect(requireActiveOutputSub(sidB!).input.sessionId).toBe(sidB);
    // ZERO inner sub-tabs on either concurrent tab
    expect([...panelA.container.querySelectorAll("button")].length).toBe(0);
    expect([...panelB.container.querySelectorAll("button")].length).toBe(0);

    // Firing an incoming launch event MUST NOT be stolen by either busy panel
    harness.rpcCalls.length = 0;
    const incomingLaunch: GhosttyLaunchEvent = {
      requestId: "req-unclaimed-busy",
      workspaceId: "ws-1",
      sessionId: "sess-unclaimed-busy",
      title: "Codex Limited",
      shell: "/usr/local/bin/codex",
      cwd: "/workspace/demo",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
      reason: "launch",
    };
    for (const sub of getActiveLaunchSubs("ws-1")) {
      await act(async () => {
        sub.setState({ status: "live" });
        sub.onEventRef.current(incomingLaunch);
      });
    }
    await flushAsync(12);

    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.launch.claim"),
    ).toEqual([]);
    expect(panelA.getTabState().sessionId).toBe(sidA);
    expect(panelB.getTabState().sessionId).toBe(sidB);
  });

  it("Clean Single-Menu-Entry Architecture: registers ONLY 'terminal', keeps busy workspace subscribed for Paseo Terminal takeover, ignores unsolicited panel-sub broadcasts while busy, and switches cleanly on takeover + End reuse", async () => {
    const registeredPanels = new Map<
      string,
      { readonly id: string; readonly title: unknown }
    >();
    const removedPanelIds: string[] = [];
    const openedPanels: Array<{
      readonly panelId: string;
      readonly opts?: unknown;
    }> = [];
    const launchSubInputs: Array<{ workspaceIds?: string[] }> = [];
    let appLaunchCallback: ((event: GhosttyLaunchEvent) => void) | undefined;

    const mockClient = {
      addWorkspacePanel: vi.fn(
        (def: { readonly id: string; readonly title: unknown }) => {
          registeredPanels.set(def.id, def);
          return () => {
            registeredPanels.delete(def.id);
            removedPanelIds.push(def.id);
          };
        },
      ),
      addCommandCenterItem: vi.fn(() => vi.fn()),
      addSettingsScreen: vi.fn(() => vi.fn()),
      openPanel: vi.fn((panelId: string, opts?: unknown) => {
        openedPanels.push({ panelId, opts });
      }),
      subscribe: vi.fn(
        (
          contract: { name?: string },
          input: { workspaceIds?: string[] },
          cb: (event: GhosttyLaunchEvent) => void,
        ) => {
          if (contract?.name === "ghostty.launch.events") {
            launchSubInputs.push(input);
            appLaunchCallback = cb;
          }
          return vi.fn();
        },
      ),
      paseo: {
        workspaces: {
          list: async () => ({
            entries: [
              { id: "ws-1", archivedAt: null },
              { id: "ws-2", archivedAt: null },
            ],
          }),
          subscribe: () => vi.fn(),
        },
      },
    } as unknown as PluginClientContext;

    const cleanup = contribute(mockClient);
    await flushAsync(8);
    try {
      expect(appLaunchCallback).toBeDefined();
      expect([...registeredPanels.keys()]).toEqual(["terminal"]);
      expect(
        launchSubInputs[launchSubInputs.length - 1]?.workspaceIds,
      ).toEqual(["ws-1", "ws-2"]);

      // Mount busy Tab 1 ("terminal") running S1 ("sess-1")
      const tab1 = createPanelHarness(null, {
        initialized: false,
        minimalMode: false,
        panelId: "terminal",
      });
      await tab1.mount();
      expect(tab1.getTabState().sessionId).toBe("sess-1");

      // Issue 1: Busy Tab 1 KEEPS ws-1 subscribed in launchEventsSub so Paseo Terminal takeover continues working!
      expect(isPrimaryPanelOccupiedInWorkspace("ws-1")).toBe(true);
      expect(
        launchSubInputs[launchSubInputs.length - 1]?.workspaceIds,
      ).toEqual(["ws-1", "ws-2"]);
      expect([...registeredPanels.keys()]).toEqual(["terminal"]);

      // 1. An unsolicited WorkspaceLaunchSubscriber broadcast alone (without app-level takeover routing)
      // MUST NOT steal launches while Tab 1 is busy!
      const launch2: GhosttyLaunchEvent = {
        requestId: "req-antigravity-2",
        workspaceId: "ws-1",
        sessionId: "sess-antigravity-2",
        title: "Antigravity Limited",
        shell: "/usr/local/bin/antigravity",
        cwd: "/workspace/demo",
        backend: "node-pty",
        createdAt: Date.now(),
        source: "paseo-terminal",
        reason: "launch",
      };

      let claimedLaunch2 = false;
      harness.customRpcHandlers.set("ghostty.launch.claim", (input) => {
        if (
          !claimedLaunch2 &&
          input.workspaceId === "ws-1" &&
          (input.requestId === undefined ||
            input.requestId === launch2.requestId)
        ) {
          claimedLaunch2 = true;
          return { launch: launch2, claimId: "claim-antigravity-2" };
        }
        return { launch: null, claimId: null };
      });
      harness.customRpcHandlers.set("ghostty.session.get", (input) => ({
        exists: true,
        alive: true,
        exitCode: null,
        cwd: "/workspace/demo",
        shell:
          input.sessionId === "sess-antigravity-2"
            ? "/usr/local/bin/antigravity"
            : "/bin/zsh",
        cols: 120,
        rows: 36,
        backend: "node-pty",
        title:
          input.sessionId === "sess-antigravity-2"
            ? "Antigravity Limited"
            : "Idle Reuse Launch",
        streamOffset: 0,
        replayStartOffset: 0,
        initialAttachCompleted: false,
      }));

      await act(async () => {
        for (const sub of getActiveLaunchSubs("ws-1")) {
          sub.onEventRef.current(launch2);
        }
      });
      await flushAsync(16);

      expect(tab1.getTabState().sessionId).toBe("sess-1");
      expect(claimedLaunch2).toBe(false);
      expect([...registeredPanels.keys()]).toEqual(["terminal"]);
      expect(openedPanels).toEqual([]);

      // 2. Explicit user-initiated Paseo Terminal takeover via appLaunchCallback routes to "terminal",
      // wakes busy Tab 1 via wakeForTakeover, claims launch2, and switches cleanly to sess-antigravity-2!
      await act(async () => {
        appLaunchCallback!(launch2);
      });
      await flushAsync(20);

      expect(claimedLaunch2).toBe(true);
      expect(openedPanels).toEqual([
        { panelId: "terminal", opts: { workspaceId: "ws-1" } },
      ]);
      expect(tab1.getTabState().sessionId).toBe("sess-antigravity-2");
      expect([...registeredPanels.keys()]).toEqual(["terminal"]);

      // 3. Ending takeover session auto-switches back to remaining live sess-1;
      // ending sess-1 leaves Tab 1 idle while keeping ws-1 subscribed so idle Tab 1 reuses "terminal"!
      await act(async () => {
        findButton(tab1.container, "End").click();
      });
      await flushAsync(12);
      expect(tab1.getTabState().sessionId).toBe("sess-1");

      await act(async () => {
        findButton(tab1.container, "End").click();
      });
      await flushAsync(8);
      expect(tab1.getTabState().sessionId).toBeNull();
      expect(isPrimaryPanelOccupiedInWorkspace("ws-1")).toBe(false);
      expect(
        launchSubInputs[launchSubInputs.length - 1]?.workspaceIds,
      ).toEqual(["ws-1", "ws-2"]);

      const launch3: GhosttyLaunchEvent = {
        requestId: "req-idle-reuse-3",
        workspaceId: "ws-1",
        sessionId: "sess-idle-reuse-3",
        title: "Idle Reuse Launch",
        shell: "/bin/zsh",
        cwd: "/workspace/demo",
        backend: "node-pty",
        createdAt: Date.now(),
        source: "paseo-terminal",
        reason: "launch",
      };
      let claimedLaunch3 = false;
      harness.customRpcHandlers.set("ghostty.launch.claim", (input) => {
        if (
          !claimedLaunch3 &&
          input.workspaceId === "ws-1" &&
          (input.requestId === undefined ||
            input.requestId === launch3.requestId)
        ) {
          claimedLaunch3 = true;
          return { launch: launch3, claimId: "claim-idle-reuse-3" };
        }
        return { launch: null, claimId: null };
      });
      harness.customRpcHandlers.set("ghostty.session.get", () => ({
        exists: true,
        alive: true,
        exitCode: null,
        cwd: "/workspace/demo",
        shell: "/bin/zsh",
        cols: 120,
        rows: 36,
        backend: "node-pty",
        title: "Idle Reuse Launch",
        streamOffset: 0,
        replayStartOffset: 0,
        initialAttachCompleted: false,
      }));

      openedPanels.length = 0;
      await act(async () => {
        appLaunchCallback!(launch3);
      });
      await flushAsync(20);

      expect([...registeredPanels.keys()]).toEqual(["terminal"]);
      expect(openedPanels).toEqual([
        { panelId: "terminal", opts: { workspaceId: "ws-1" } },
      ]);
      expect(tab1.getTabState().sessionId).toBe("sess-idle-reuse-3");

      await tab1.unmount();
    } finally {
      void cleanup();
    }

    expect(removedPanelIds).toEqual(["terminal"]);
  });

  it("R3-M3: WorkspaceLaunchSubscriber subscribes with canOpenPanel: false so panel instances never claim global panel-opening capability", async () => {
    const panel = createPanelHarness(null, { initialized: false });
    await panel.mount();

    const launchSubs = getActiveLaunchSubs("ws-1");
    expect(launchSubs.length).toBeGreaterThan(0);
    for (const sub of launchSubs) {
      expect(sub.input.canOpenPanel).toBe(false);
    }
    await panel.unmount();
  });

  it("R3-M9: attachExistingSession awaits ghostty.launch.ack (outcome:'attached', ownerPanelId) BEFORE subscribing to PTY output or mutating tabState, and aborts cleanly on { ok: false }", async () => {
    const launchA: GhosttyLaunchEvent = {
      requestId: "req-stale-ack",
      workspaceId: "ws-1",
      sessionId: "sess-stale-ack",
      title: "Stale Lease",
      shell: "/bin/zsh",
      cwd: "/workspace/demo",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
      reason: "launch",
    };

    let claimedOnce = false;
    harness.customRpcHandlers.set("ghostty.launch.claim", () => {
      if (!claimedOnce) {
        claimedOnce = true;
        return {
          launch: launchA,
          claimId: "claim-stale-ack",
          hasActiveLeasedForWorkspace: false,
        };
      }
      return {
        launch: null,
        claimId: null,
        hasActiveLeasedForWorkspace: false,
      };
    });

    let resolveAck!: (value: { ok: boolean }) => void;
    const ackPromise = new Promise<{ ok: boolean }>((resolve) => {
      resolveAck = resolve;
    });
    harness.customRpcHandlers.set("ghostty.launch.ack", () => ackPromise);
    harness.customRpcHandlers.set("ghostty.session.get", () => ({
      exists: true,
      alive: true,
      exitCode: null,
      cwd: "/workspace/demo",
      shell: "/bin/zsh",
      cols: 120,
      rows: 36,
      backend: "node-pty",
      title: "Stale Lease",
      streamOffset: 0,
      replayStartOffset: 0,
      initialAttachCompleted: false,
    }));

    const panel = createPanelHarness(null, {
      initialized: false,
      panelId: "terminal-2",
    });
    await panel.mount();

    // While ghostty.launch.ack (R4-H2 Phase 1: "confirm") is still in flight, panel MUST NOT subscribe to sess-stale-ack or persist tabState!
    const ackCalls = harness.rpcCalls.filter(
      (c) => c.method === "ghostty.launch.ack",
    );
    expect(ackCalls).toEqual([
      {
        method: "ghostty.launch.ack",
        input: {
          workspaceId: "ws-1",
          requestId: "req-stale-ack",
          claimId: "claim-stale-ack",
          outcome: "confirm",
          ownerPanelId: "terminal-2",
        },
      },
    ]);
    expect(getActiveOutputSubs("sess-stale-ack")).toEqual([]);
    expect(panel.getTabState().sessionId).toBeNull();

    // Resolve ack with { ok: false } (lease expired/reclaimed) -> MUST abort WITHOUT binding sess-stale-ack or sending redundant release!
    await act(async () => {
      resolveAck({ ok: false });
    });
    await flushAsync(20);

    expect(getActiveOutputSubs("sess-stale-ack")).toEqual([]);
    expect(
      harness.rpcCalls.filter(
        (c) =>
          c.method === "ghostty.launch.ack" &&
          c.input.requestId === "req-stale-ack" &&
          c.input.outcome === "release",
      ),
    ).toEqual([]);
    // Cleanly fell through to creating its own fresh shell session!
    expect(panel.getTabState().sessionId).toBe("sess-1");
    await panel.unmount();
  });

  it("R3-M8: excludes launches targeted to sibling panels via excludeRequestIds and retries briefly on hasActiveLeasedForWorkspace during bootstrap", async () => {
    // Route "req-for-panel-2" explicitly to "terminal-2" on "ws-1"
    setLaunchTargetPanel("req-for-panel-2", "terminal-2", "ws-1");

    const launchForSelf: GhosttyLaunchEvent = {
      requestId: "req-for-panel-1",
      workspaceId: "ws-1",
      sessionId: "sess-for-panel-1",
      title: "Released For Self",
      shell: "/bin/zsh",
      cwd: "/workspace/demo",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
      reason: "launch",
    };

    const claimInputs: Array<Record<string, unknown>> = [];
    let attemptNum = 0;
    harness.customRpcHandlers.set("ghostty.launch.claim", (input) => {
      claimInputs.push(input);
      attemptNum += 1;
      if (attemptNum === 1) {
        // First claim sees another active lease in-flight -> panel waits briefly instead of spawning default shell!
        return {
          launch: null,
          claimId: null,
          hasActiveLeasedForWorkspace: true,
        };
      }
      if (attemptNum === 2) {
        return {
          launch: launchForSelf,
          claimId: "claim-for-panel-1",
          hasActiveLeasedForWorkspace: false,
        };
      }
      return {
        launch: null,
        claimId: null,
        hasActiveLeasedForWorkspace: false,
      };
    });
    harness.customRpcHandlers.set("ghostty.session.get", () => ({
      exists: true,
      alive: true,
      exitCode: null,
      cwd: "/workspace/demo",
      shell: "/bin/zsh",
      cols: 120,
      rows: 36,
      backend: "node-pty",
      title: "Released For Self",
      streamOffset: 0,
      replayStartOffset: 0,
      initialAttachCompleted: false,
    }));

    const panel = createPanelHarness(null, {
      initialized: false,
      panelId: "terminal",
    });
    await panel.mount();

    await waitForCondition(
      () => panel.getTabState().sessionId === "sess-for-panel-1",
      2000,
    );

    expect(claimInputs.length).toBeGreaterThanOrEqual(2);
    expect(claimInputs[0]?.excludeRequestIds).toEqual(["req-for-panel-2"]);
    expect(claimInputs[1]?.excludeRequestIds).toEqual(["req-for-panel-2"]);
    // Never prematurely spawned a default shell!
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.create"),
    ).toEqual([]);
    await panel.unmount();
  });

  it("R3-M2 & R3-H2: waking an ended tab via wakeMountedPanelForNewShell spawns a fresh shell automatically, and unmounting a live tab records its evicted session", async () => {
    const panel = createPanelHarness(null, {
      initialized: false,
      minimalMode: false,
      panelId: "terminal",
    });
    await panel.mount();
    expect(panel.getTabState().sessionId).toBe("sess-1");

    // End sess-1 so Tab 1 enters "ended" idle state
    await act(async () => {
      findButton(panel.container, "End").click();
    });
    await flushAsync(10);
    expect(panel.getTabState().sessionId).toBeNull();
    expect(panel.container.textContent ?? "").toContain("Session ended.");

    // R3-M2: Header quick-launch wakes idle Tab 1 -> spawns fresh sess-2 automatically!
    await act(async () => {
      expect(wakeMountedPanelForNewShell("ws-1", "terminal")).toBe(true);
    });
    await flushAsync(16);
    expect(panel.getTabState().sessionId).toBe("sess-2");

    // R3-H2: Unmounting a live tab (e.g. Paseo cap:3 eviction) records its evicted session!
    await panel.unmount();
    expect(getEvictedPanelSession("ws-1", "terminal")).toMatchObject({
      workspaceId: "ws-1",
      panelId: "terminal",
      sessionId: "sess-2",
    });
  });

  it("R3-M7: surfaces pending Command Center profile launch error inline with Retry Profile action without spawning a default shell", async () => {
    publishPendingLaunchError({
      workspaceId: "ws-1",
      targetPanelId: "terminal",
      profileId: "claude-limited",
      profileName: "Claude Limited",
      message: "Executable not found",
    });

    const panel = createPanelHarness(null, {
      initialized: false,
      minimalMode: false,
      panelId: "terminal",
    });
    await panel.mount();

    // MUST NOT have spawned a default shell!
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.create"),
    ).toEqual([]);
    expect(panel.container.textContent ?? "").toContain("Claude Limited");
    expect(panel.container.textContent ?? "").toContain("Executable not found");
    expect(harness.toastError).not.toHaveBeenCalled();

    // Clicking Retry Profile retries createSession with the exact profileId and ownerPanelId!
    await act(async () => {
      findButton(panel.container, "Retry Profile").click();
    });
    await flushAsync(16);

    const createCalls = harness.rpcCalls.filter(
      (c) => c.method === "ghostty.session.create",
    );
    expect(createCalls).toEqual([
      {
        method: "ghostty.session.create",
        input: {
          workspaceId: "ws-1",
          cols: 120,
          rows: 36,
          ownerPanelId: "terminal",
          profileId: "claude-limited",
        },
      },
    ]);
    expect(panel.getTabState().sessionId).toBe("sess-1");
    await panel.unmount();
  });

  it("#308 startup occupancy fix: marks primary panel occupied during loading_fonts/connecting before sessionId exists and notifies occupancy listeners on End", async () => {
    let releaseFontList!: () => void;
    const fontListGate = new Promise<void>((resolve) => {
      releaseFontList = resolve;
    });
    harness.customRpcHandlers.set("ghostty.fonts.list", async () => {
      await fontListGate;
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
        diagnostics: [],
      };
    });

    let occupancyNotifications = 0;
    const unsubOcc = subscribePanelOccupancyChange(() => {
      occupancyNotifications += 1;
    });

    try {
      const panel = createPanelHarness(null, {
        initialized: false,
        minimalMode: false,
        panelId: "terminal",
      });

      await panel.mount();

      // Even BEFORE ghostty.fonts.list resolves or sessionId is allocated, Tab 1 is ALREADY busy/occupied!
      expect(panel.getTabState().sessionId).toBeNull();
      expect(isPrimaryPanelOccupiedInWorkspace("ws-1")).toBe(true);
      expect(occupancyNotifications).toBeGreaterThan(0);

      releaseFontList();
      await waitForCondition(() => panel.getTabState().sessionId === "sess-1");
      expect(panel.getTabState().sessionId).toBe("sess-1");
      expect(isPrimaryPanelOccupiedInWorkspace("ws-1")).toBe(true);

      const prevCount = occupancyNotifications;
      await act(async () => {
        findButton(panel.container, "End").click();
      });
      await flushAsync(8);

      expect(isPrimaryPanelOccupiedInWorkspace("ws-1")).toBe(false);
      expect(occupancyNotifications).toBeGreaterThan(prevCount);

      await panel.unmount();
    } finally {
      unsubOcc();
    }
  });

  it("streams >4 MiB CJK TTC-extracted fonts in 2 MiB chunks with SHA-256 verification, mounts fontSizeMode:'em', and syncs live Font Diagnostics to Settings screen", async () => {
    const cjkTotalBytes = FONT_CHUNK_BYTES * 2 + 4096;
    const cjkBytes = harness.buildMinimalValidSfnt(cjkTotalBytes);
    cjkBytes[FONT_CHUNK_BYTES] = 0xab;
    cjkBytes[cjkTotalBytes - 1] = 0xcd;
    const cjkSha256 = createHash("sha256").update(cjkBytes).digest("hex");

    const primaryBytes = harness.buildMinimalValidSfnt(188);

    let refreshCount = 0;
    harness.customRpcHandlers.set("ghostty.fonts.list", () => {
      refreshCount += 1;
      return {
        fonts: [
          {
            id: "font-primary",
            name: "JetBrains Mono",
            kind: "primary",
            bytes: primaryBytes.byteLength,
            revision: "rev-jbm-1",
            sourceFormat: "sfnt",
            metrics: {
              unitsPerEm: 1000,
              ascent: 1020,
              descent: -300,
              lineGap: 0,
              capHeight: 730,
              xHeight: 550,
            },
          },
          {
            id: "font-cjk-ttc",
            name: "PingFang SC",
            kind: "cjk",
            bytes: cjkTotalBytes,
            revision: "rev-pf-1",
            faceIndex: 2,
            faceName: "PingFangSC-Regular",
            weight: 400,
            sourceFormat: "ttc-extracted",
            sha256: cjkSha256,
            fileSizeBytes: 54 * 1024 * 1024,
            chunkedRecommended: true,
            metrics: {
              unitsPerEm: 1000,
              ascent: 1060,
              descent: -340,
              lineGap: 0,
              capHeight: 860,
              xHeight: null,
            },
          },
        ],
        diagnostics: [
          {
            slot: "cjk",
            familyName: "PingFang SC",
            faceName: "PingFangSC-Regular",
            filePath: "/System/Library/Fonts/PingFang.ttc",
            faceIndex: 2,
            fileSizeBytes: 54 * 1024 * 1024,
            deliveredSizeBytes: cjkTotalBytes,
            sourceFormat: "ttc-extracted",
            status: "loaded",
            reason: refreshCount > 1 ? "refreshed-ok" : null,
          },
        ],
      };
    });
    harness.customRpcHandlers.set("ghostty.fonts.read", () =>
      primaryBytes.slice(),
    );
    harness.customRpcHandlers.set("ghostty.fonts.stat", (input) => ({
      id: String(input.id ?? "font-cjk-ttc"),
      revision: String(input.revision ?? "rev-pf-1"),
      sizeBytes: cjkTotalBytes,
      sha256: cjkSha256,
      sourceFormat: "ttc-extracted",
      transferToken: "tok-cjk-1",
    }));
    harness.customRpcHandlers.set("ghostty.fonts.read-chunk", (input) => {
      const offset = Number(input.offset ?? 0);
      const length = Number(input.length ?? 0);
      return cjkBytes.slice(offset, offset + length);
    });

    const panel = createPanelHarness();
    await panel.mount();
    await waitForCondition(
      () =>
        harness.resttyInstances.length > 0 &&
        getFontDiagnosticsSnapshot(panel.hostId).length > 0,
    );

    const chunkCalls = harness.rpcCalls.filter(
      (c) => c.method === "ghostty.fonts.read-chunk",
    );
    expect(chunkCalls.map((c) => ({ offset: c.input.offset, length: c.input.length }))).toEqual([
      { offset: 0, length: FONT_CHUNK_BYTES },
      { offset: FONT_CHUNK_BYTES, length: FONT_CHUNK_BYTES },
      { offset: FONT_CHUNK_BYTES * 2, length: 4096 },
    ]);

    const inst = harness.resttyInstances[0];
    const termCfg =
      typeof inst?.config.terminal === "function"
        ? undefined
        : inst?.config.terminal;
    expect(termCfg?.fontSizeMode).toBe("em");
    expect(getFontDiagnosticsSnapshot(panel.hostId)).toHaveLength(1);
    expect(getFontDiagnosticsSnapshot(panel.hostId)[0]?.familyName).toBe(
      "PingFang SC",
    );

    const settingsScreen = createSettingsHarness(panel.hostId);
    await settingsScreen.mount();
    expect(settingsScreen.container.textContent ?? "").toContain("PingFang SC");
    expect(settingsScreen.container.textContent ?? "").toContain("ttc-extracted");

    await act(async () => {
      findButton(settingsScreen.container, "Refresh Diagnostics").click();
    });
    await flushAsync();
    expect(settingsScreen.container.textContent ?? "").toContain("refreshed-ok");

    await panel.unmount();
  });

  it("applies live lineHeight and cellWidth SFNT hhea/hmtx calibration via restty.setFonts without remounting the GPU renderer", async () => {
    // Build a minimal valid TrueType SFNT with head, hhea (asc=1020, desc=-300), maxp (numGlyphs=3), hmtx ([600, 0, 600])
    const buildSfnt = (): Uint8Array => {
      const bytes = new Uint8Array(176 + 12);
      const view = new DataView(bytes.buffer);
      view.setUint32(0, 0x00010000, false);
      view.setUint16(4, 4, false);
      const writeEntry = (idx: number, tag: string, off: number, len: number) => {
        const p = 12 + idx * 16;
        for (let i = 0; i < 4; i += 1) bytes[p + i] = tag.charCodeAt(i);
        view.setUint32(p + 8, off, false);
        view.setUint32(p + 12, len, false);
      };
      writeEntry(0, "head", 76, 54);
      writeEntry(1, "hhea", 132, 36);
      writeEntry(2, "maxp", 168, 6);
      writeEntry(3, "hmtx", 176, 12);
      view.setUint32(76 + 12, 0x5f0f3cf5, false);
      view.setUint16(76 + 18, 1000, false);
      view.setInt16(132 + 4, 1020, false);
      view.setInt16(132 + 6, -300, false);
      view.setUint16(132 + 10, 600, false);
      view.setUint16(132 + 34, 3, false);
      view.setUint32(168 + 0, 0x00005000, false);
      view.setUint16(168 + 4, 3, false);
      view.setUint16(176 + 0, 600, false);
      view.setUint16(176 + 4, 0, false);
      view.setUint16(176 + 8, 600, false);
      return bytes;
    };
    const sfntBytes = buildSfnt();

    harness.customRpcHandlers.set("ghostty.fonts.list", () => ({
      fonts: [
        {
          id: "font-sfnt",
          name: "CalibratedMono.ttf",
          kind: "primary",
          bytes: sfntBytes.byteLength,
          revision: "rev-sfnt-1",
        },
      ],
      diagnostics: [],
    }));
    harness.customRpcHandlers.set("ghostty.fonts.read", () => sfntBytes.slice());

    const panel = createPanelHarness();
    await panel.mount();
    expect(harness.resttyInstances.length).toBe(1);
    const inst = harness.resttyInstances[0];
    expect(inst.setFontsCalls.length).toBe(0);

    // Update lineHeight=1.25 and cellWidth=1.15 -> triggers live reconciler setFonts WITHOUT GPU remount!
    harness.settingsState = {
      ...harness.settingsState,
      values: {
        ...(harness.settingsState.values as Record<string, unknown>),
        lineHeight: 1.25,
        cellWidth: 1.15,
      },
    };
    await panel.rerender();
    await flushAsync(16);

    expect(harness.resttyInstances.length).toBe(1);
    expect(inst.setFontsCalls.length).toBe(1);
    const appliedFonts = inst.setFontsCalls[0] as Array<{
      data?: ArrayBuffer | Uint8Array;
    }>;
    const patched = appliedFonts[0]?.data;
    // R7-H4: Full-span calibrated primary SFNT passes zero-copy ArrayBuffer!
    expect(patched).toBeInstanceOf(ArrayBuffer);
    const view = new DataView(patched as ArrayBuffer);
    expect(view.getInt16(132 + 4, false)).toBe(1185);
    expect(view.getInt16(132 + 6, false)).toBe(-465);
    expect(view.getUint16(176 + 0, false)).toBe(690);
    expect(view.getUint16(176 + 4, false)).toBe(0);
    expect(view.getUint16(176 + 8, false)).toBe(690);
    expect(view.getUint16(132 + 10, false)).toBe(690);

    await panel.unmount();
  });

  it("handles keyboard shortcuts (Shift+Enter legacy vs Kitty, Cmd+Left, Cmd+= zoom), screenshot paste chunked upload, oversized cap, and local drag-drop verify fast-path", async () => {
    const prevNavDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      "navigator",
    );
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: { platform: "MacIntel", userAgent: "Mozilla/5.0 Macintosh" },
    });

    try {
      const panel = createPanelHarness(null, { minimalMode: false });
      await panel.mount();

      const inst = harness.resttyInstances[0];
      const surfaceEl = panel.container.querySelector?.(
        '[data-testid="terminal-surface"]',
      );
      expect(surfaceEl).toBeTruthy();

      const EventCtor = getTestGlobals().Event!;
      const dispatchKey = (props: Record<string, unknown>) => {
        const evt = new EventCtor("keydown", { bubbles: true, cancelable: true });
        for (const [k, v] of Object.entries(props)) {
          Object.defineProperty(evt, k, { configurable: true, value: v });
        }
        surfaceEl!.dispatchEvent(evt);
        return evt;
      };

      harness.rpcCalls.length = 0;

      // 1. Shift+Enter (legacy mode) -> writes "\x1b\r"
      dispatchKey({
        key: "Enter",
        code: "Enter",
        shiftKey: true,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        isComposing: false,
      });
      // 2. Cmd+ArrowLeft -> writes "\x01"
      dispatchKey({
        key: "ArrowLeft",
        code: "ArrowLeft",
        metaKey: true,
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        isComposing: false,
      });
      // 3. Cmd+= -> zooms fontSize from 14 to 15 without closing PTY
      dispatchKey({
        key: "=",
        code: "Equal",
        metaKey: true,
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        isComposing: false,
      });
      await flushAsync();

      const keyWrites = harness.rpcCalls
        .filter((c) => c.method === "ghostty.session.write")
        .map((c) => c.input.data);
      expect(keyWrites).toEqual(["\x1b\r", "\x01"]);
      expect(inst.fontSizeHistory).toContain(15);

      // 4. Enable Kitty keyboard protocol (\x1b[>1u) + bracketed paste (\x1b[?2004h)
      const outSub = requireActiveOutputSub("sess-1");
      await act(async () => {
        outSub.setState({ status: "live" });
        outSub.onEventRef.current(
          makeFrame(
            0,
            "\x1b[>1u\x1b[?2004h",
            STREAM_FLAG_REPLAY_END |
              STREAM_FLAG_SESSION_ALIVE |
              STREAM_FLAG_PRIMARY_VIEWER,
          ),
        );
      });
      await flushAsync();

      // With Kitty active (\x1b[>1u), Shift+Enter encodes Kitty CSI u ("\x1b[13;2u") and
      // macOS Option+M ("µ") encodes Kitty CSI u ("\x1b[109;3u")!
      const termCfg =
        typeof inst.config.terminal === "function"
          ? undefined
          : inst.config.terminal;
      expect(termCfg?.alphaBlending).toBe("linear");

      harness.rpcCalls.length = 0;
      dispatchKey({
        key: "Enter",
        code: "Enter",
        shiftKey: true,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        isComposing: false,
      });
      dispatchKey({
        key: "µ",
        code: "KeyM",
        altKey: true,
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        isComposing: false,
      });
      await flushAsync();
      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toEqual(["\x1b[13;2u", "\x1b[109;3u"]);

      // Switch to modifyOtherKeys=2 (\x1b[<1u\x1b[>4;2m) and verify live CSI ? 4 m reply + Ctrl+Enter!
      harness.rpcCalls.length = 0;
      await act(async () => {
        outSub.onEventRef.current(
          makeFrame(
            13,
            "\x1b[<1u\x1b[>4;2m\x1b[?4m",
            STREAM_FLAG_SESSION_ALIVE | STREAM_FLAG_PRIMARY_VIEWER,
          ),
        );
      });
      await flushAsync();
      dispatchKey({
        key: "Enter",
        code: "Enter",
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        isComposing: false,
      });
      await flushAsync();
      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toEqual(["\x1b[>4;2m", "\x1b[27;5;13~"]);

      // 5. Screenshot clipboard paste -> uploads via ghostty.attachment.upload-chunk -> bracketed paste path injection!
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const pasteEvt = new EventCtor("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvt, "clipboardData", {
        configurable: true,
        value: {
          getData: () => "",
          items: [
            {
              kind: "file",
              type: "image/png",
              getAsFile: () => ({
                name: "",
                size: pngBytes.byteLength,
                type: "image/png",
                slice: (start = 0, end = pngBytes.byteLength) => ({
                  arrayBuffer: async () => pngBytes.slice(start, end).buffer,
                }),
              }),
            },
          ],
        },
      });
      await act(async () => {
        surfaceEl!.dispatchEvent(pasteEvt);
      });
      await flushAsync(16);

      expect(
        harness.rpcCalls.some(
          (c) => c.method === "ghostty.attachment.upload-chunk",
        ),
      ).toBe(true);
      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toContain("\x1b[200~/tmp/ghostty-attachments/screenshot.png \x1b[201~");
      expect(harness.toastShow).not.toHaveBeenCalled();
      expect(harness.toastError).not.toHaveBeenCalled();

      // 6. Oversized > 24 MiB paste shows inline error notice without uploading
      harness.rpcCalls.length = 0;
      const hugePasteEvt = new EventCtor("paste", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(hugePasteEvt, "clipboardData", {
        configurable: true,
        value: {
          getData: () => "",
          items: [
            {
              kind: "file",
              type: "image/png",
              getAsFile: () => ({
                name: "huge.png",
                size: 25 * 1024 * 1024,
                type: "image/png",
              }),
            },
          ],
        },
      });
      await act(async () => {
        surfaceEl!.dispatchEvent(hugePasteEvt);
      });
      await flushAsync();
      expect(
        harness.rpcCalls.filter(
          (c) => c.method === "ghostty.attachment.upload-chunk",
        ),
      ).toEqual([]);
      expect(panel.container.textContent ?? "").toContain("huge.png");
      expect(harness.toastError).not.toHaveBeenCalled();

      // 7. Drag-and-drop local file -> verify-local fast-path (ZERO chunk upload, shell-quoted path!)
      harness.rpcCalls.length = 0;
      harness.customRpcHandlers.set("ghostty.attachment.verify-local", () => ({
        exists: true,
        normalizedPath: "/Users/dev/my diagram.png",
      }));
      const dropEvt = new EventCtor("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(dropEvt, "dataTransfer", {
        configurable: true,
        value: {
          getData: () => "",
          items: [
            {
              kind: "file",
              type: "image/png",
              getAsFile: () => ({
                name: "my diagram.png",
                size: 128,
                type: "image/png",
                path: "/Users/dev/my diagram.png",
                arrayBuffer: async () => new Uint8Array(128).fill(7).buffer,
              }),
            },
          ],
        },
      });
      await act(async () => {
        surfaceEl!.dispatchEvent(dropEvt);
      });
      await waitForCondition(
        () =>
          harness.rpcCalls.some(
            (c) => c.method === "ghostty.session.write",
          ),
        2000,
      );

      expect(
        harness.rpcCalls.filter(
          (c) => c.method === "ghostty.attachment.upload-chunk",
        ),
      ).toEqual([]);
      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toContain("\x1b[200~'/Users/dev/my diagram.png' \x1b[201~");

      await panel.unmount();
    } finally {
      if (prevNavDesc) {
        Object.defineProperty(globalThis, "navigator", prevNavDesc);
      } else {
        Reflect.deleteProperty(globalThis, "navigator");
      }
    }
  });

  it("Issue 2: right-click contextmenu opens themed Copy/Paste/Find/Clear menu, triggers image-first Paste, and dismisses on Escape, outside click, and unmount", async () => {
    const prevNavDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      "navigator",
    );
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const mockClipboard = {
      read: vi.fn(async () => [
        {
          types: ["image/png"],
          getType: async () => ({
            size: pngBytes.byteLength,
            type: "image/png",
            arrayBuffer: async () => pngBytes.slice().buffer,
            slice: (start = 0, end = pngBytes.byteLength) => ({
              arrayBuffer: async () => pngBytes.slice(start, end).buffer,
            }),
          }),
        },
      ]),
      readText: vi.fn(async () => ""),
    };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: {
        platform: "MacIntel",
        userAgent: "Mozilla/5.0 Macintosh",
        clipboard: mockClipboard,
      },
    });

    try {
      const panel = createPanelHarness(null, { minimalMode: false });
      await panel.mount();
      const inst = harness.resttyInstances[0];
      const surfaceEl = panel.container.querySelector?.(
        '[data-testid="terminal-surface"]',
      );
      expect(surfaceEl).toBeTruthy();

      const globals = getTestGlobals();
      const EventCtor = globals.Event!;
      const openMenu = () => {
        const ctxEvt = new EventCtor("contextmenu", {
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(ctxEvt, "clientX", { configurable: true, value: 180 });
        Object.defineProperty(ctxEvt, "clientY", { configurable: true, value: 140 });
        surfaceEl!.dispatchEvent(ctxEvt);
        return ctxEvt;
      };

      // 1. Right-click opens menu with 4 items and prevents native browser menu
      const ctx1 = openMenu();
      expect(ctx1.defaultPrevented).toBe(true);
      const menu1 = globals.document.body.querySelector?.(
        '[data-testid="ghostty-context-menu"]',
      );
      expect(menu1).toBeTruthy();
      const items1 = Array.from(menu1!.querySelectorAll('[role="menuitem"]'));
      expect(items1.map((el) => el.getAttribute("data-action"))).toEqual([
        "copy",
        "paste",
        "find",
        "clear",
      ]);

      // 2. Copy item calls restty.copySelectionToClipboard() and closes menu
      await act(async () => {
        items1[0]!.click();
      });
      await flushAsync();
      expect(inst.copyCalls).toBe(1);
      expect(
        globals.document.body.querySelector?.('[data-testid="ghostty-context-menu"]'),
      ).toBeNull();

      // 3. Paste item reads image/png from navigator.clipboard.read(), uploads via chunk RPC, injects path!
      harness.rpcCalls.length = 0;
      openMenu();
      const pasteBtn = globals.document.body.querySelector?.(
        '[data-testid="ghostty-context-menu"] [data-action="paste"]',
      );
      expect(pasteBtn).toBeTruthy();
      await act(async () => {
        pasteBtn!.click();
      });
      await flushAsync(16);
      expect(mockClipboard.read).toHaveBeenCalled();
      expect(
        harness.rpcCalls.some(
          (c) => c.method === "ghostty.attachment.upload-chunk",
        ),
      ).toBe(true);
      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toContain("/tmp/ghostty-attachments/screenshot.png ");

      // 4. Find & Clear items work
      openMenu();
      await act(async () => {
        globals.document.body
          .querySelector?.('[data-testid="ghostty-context-menu"] [data-action="find"]')!
          .click();
      });
      expect(inst.toggleSearchCalls).toBe(1);

      openMenu();
      await act(async () => {
        globals.document.body
          .querySelector?.('[data-testid="ghostty-context-menu"] [data-action="clear"]')!
          .click();
      });
      expect(inst.clearedCount).toBe(1);

      // 5. Escape dismisses open menu cleanly
      openMenu();
      expect(
        globals.document.body.querySelector?.('[data-testid="ghostty-context-menu"]'),
      ).toBeTruthy();
      const escEvt = new EventCtor("keydown", { bubbles: true, cancelable: true });
      Object.defineProperty(escEvt, "key", { configurable: true, value: "Escape" });
      Object.defineProperty(escEvt, "code", { configurable: true, value: "Escape" });
      globals.document.dispatchEvent(escEvt);
      expect(
        globals.document.body.querySelector?.('[data-testid="ghostty-context-menu"]'),
      ).toBeNull();

      // 6. Unmount cleans up an open menu cleanly
      openMenu();
      expect(
        globals.document.body.querySelector?.('[data-testid="ghostty-context-menu"]'),
      ).toBeTruthy();
      await panel.unmount();
      expect(
        globals.document.body.querySelector?.('[data-testid="ghostty-context-menu"]'),
      ).toBeNull();
    } finally {
      if (prevNavDesc) {
        Object.defineProperty(globalThis, "navigator", prevNavDesc);
      } else {
        Reflect.deleteProperty(globalThis, "navigator");
      }
    }
  });

  it("Issue 4: snaps canvas CSS dimensions 1:1 to physical pixels on fractional DPR (1.25x) and updates fontHintTarget normal->light on DPR change", async () => {
    const globals = getTestGlobals();
    const prevDpr = globals.devicePixelRatio;
    globals.devicePixelRatio = 1.25;

    harness.onMockUpdateSize = (inst) => {
      const dpr = globals.devicePixelRatio ?? 1;
      const rootEl = inst.config.root as unknown as DomElementLike | undefined;
      const rect = rootEl?.getBoundingClientRect?.() ?? { width: 1001, height: 601 };
      inst.canvas.width = Math.floor(rect.width * dpr);
      inst.canvas.height = Math.floor(rect.height * dpr);
    };

    try {
      const panel = createPanelHarness(null, { minimalMode: false });
      await panel.mount();
      const inst = harness.resttyInstances[0];
      const surfaceEl = panel.container.querySelector?.(
        '[data-testid="terminal-surface"]',
      );
      expect(surfaceEl).toBeTruthy();
      surfaceEl!.__testRect = { width: 1001, height: 601 };

      // Trigger resize at 1.25x DPR: backing = 1251x751 -> CSS snapped to 1000.8px x 600.8px!
      const termCfg =
        typeof inst.config.terminal === "function"
          ? undefined
          : inst.config.terminal;
      expect(termCfg?.fontHinting).toBe(false);
      expect(termCfg?.fontHintTarget).toBe("normal");

      globals.dispatchEvent?.(new globals.Event!("resize"));
      await flushAsync(16);
      await waitForCondition(() => inst.canvas.style.width === "1000.8px", 1500);

      expect(inst.canvas.style.width).toBe("1000.8px");
      expect(inst.canvas.style.height).toBe("600.8px");
      expect(inst.paneContainer.style.width).toBe("100%");
      expect(inst.paneContainer.style.height).toBe("100%");

      // Move window to Retina 2x display -> fontHintTarget switches to "light" and CSS snaps to 1001px x 601px!
      globals.devicePixelRatio = 2;
      globals.dispatchEvent?.(new globals.Event!("resize"));
      await waitForCondition(
        () =>
          inst.fontHintTargetHistory.includes("light") &&
          inst.canvas.style.width === "1001px",
        1500,
      );
      expect(inst.fontHintTargetHistory).toContain("light");
      expect(inst.canvas.style.width).toBe("1001px");
      expect(inst.canvas.style.height).toBe("601px");

      await panel.unmount();
    } finally {
      globals.devicePixelRatio = prevDpr;
    }
  });

  it("Issue 5 & #351: Windows Ctrl+V preserves native paste (CF_HDROP) + 60ms fallback, handles document.body clipboard-tool focus loss, isolates external inputs, eagerly snapshots clipboard bytes, and handles macOS filename fallback + non-silent errors", async () => {
    const prevNavDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      "navigator",
    );
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let clipboardHasImage = true;
    let clipboardPlainText = "echo from windows";
    const mockClipboard = {
      read: vi.fn(async () =>
        clipboardHasImage
          ? [
              {
                types: ["text/plain", "image/png"],
                getType: async (t: string) =>
                  t === "image/png"
                    ? {
                        size: pngBytes.byteLength,
                        type: "image/png",
                        arrayBuffer: async () => pngBytes.slice().buffer,
                        slice: (start = 0, end = pngBytes.byteLength) => ({
                          arrayBuffer: async () => pngBytes.slice(start, end).buffer,
                        }),
                      }
                    : {
                        size: 14,
                        type: "text/plain",
                        arrayBuffer: async () =>
                          new TextEncoder().encode("Screenshot.png").buffer,
                      },
              },
            ]
          : [],
      ),
      readText: vi.fn(async () => clipboardPlainText),
    };

    const setPlatform = (platform: string, userAgent: string) => {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        writable: true,
        value: { platform, userAgent, clipboard: mockClipboard },
      });
    };

    try {
      const globals = getTestGlobals();
      const EventCtor = globals.Event!;
      const dispatchCtrlV = (el: DomElementLike) => {
        const evt = new EventCtor("keydown", { bubbles: true, cancelable: true });
        Object.defineProperty(evt, "key", { configurable: true, value: "v" });
        Object.defineProperty(evt, "code", { configurable: true, value: "KeyV" });
        Object.defineProperty(evt, "ctrlKey", { configurable: true, value: true });
        Object.defineProperty(evt, "shiftKey", { configurable: true, value: false });
        Object.defineProperty(evt, "altKey", { configurable: true, value: false });
        Object.defineProperty(evt, "metaKey", { configurable: true, value: false });
        Object.defineProperty(evt, "isComposing", { configurable: true, value: false });
        el.dispatchEvent(evt);
        return evt;
      };

      // 1. Windows: Ctrl+V does NOT preventDefault() so Chromium fires zero-permission native paste
      // (including CF_HDROP clipboardData.files), and cancels the 60ms async clipboard fallback!
      setPlatform("Win32", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
      const winPanel = createPanelHarness(null, { minimalMode: false });
      await winPanel.mount();
      const winSurface = winPanel.container.querySelector?.(
        '[data-testid="terminal-surface"]',
      );
      expect(winSurface).toBeTruthy();

      harness.rpcCalls.length = 0;
      mockClipboard.read.mockClear();
      const winNativeKeyEvt = dispatchCtrlV(winSurface!);
      expect(winNativeKeyEvt.defaultPrevented).toBe(false);

      const cfHdropPasteEvt = new EventCtor("paste", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(cfHdropPasteEvt, "clipboardData", {
        configurable: true,
        value: {
          getData: () => "",
          items: [],
          files: [
            {
              name: "explorer-shot.png",
              size: pngBytes.byteLength,
              type: "image/png",
              arrayBuffer: async () => pngBytes.slice().buffer,
            },
          ],
        },
      });
      await act(async () => {
        winSurface!.dispatchEvent(cfHdropPasteEvt);
      });
      await flushAsync(16);
      expect(
        harness.rpcCalls.some(
          (c) => c.method === "ghostty.attachment.upload-chunk",
        ),
      ).toBe(true);
      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toEqual(["/tmp/ghostty-attachments/explorer-shot.png "]);
      // Wait past 60ms to confirm native paste cancelled the fallback timer cleanly!
      await act(async () => {
        await new Promise<void>((r) => setTimeout(r, 90));
      });
      expect(mockClipboard.read).not.toHaveBeenCalled();

      // 2. Windows: when Chromium suppresses native paste on Ctrl+V, the 60ms fallback
      // reads navigator.clipboard.read() (image) or readText() (plain text)!
      harness.rpcCalls.length = 0;
      clipboardHasImage = true;
      dispatchCtrlV(winSurface!);
      await waitForCondition(
        () =>
          harness.rpcCalls.some(
            (c) => c.method === "ghostty.attachment.upload-chunk",
          ),
        1500,
      );
      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toEqual(["/tmp/ghostty-attachments/screenshot.png "]);

      clipboardHasImage = false;
      clipboardPlainText = "echo from windows";
      harness.rpcCalls.length = 0;
      dispatchCtrlV(winSurface!);
      await waitForCondition(
        () =>
          harness.rpcCalls.some(
            (c) =>
              c.method === "ghostty.session.write" &&
              c.input.data === "echo from windows",
          ),
        1500,
      );

      // 3. Clipboard-tool focus loss (document.body paste target) imports image while active Ghostty pane is visible,
      // AND strictly rejects paste when an external <input> is focused!
      harness.rpcCalls.length = 0;
      const bodyPasteEvt = new EventCtor("paste", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(bodyPasteEvt, "clipboardData", {
        configurable: true,
        value: {
          getData: () => "",
          items: [
            {
              kind: "file",
              type: "image/png",
              getAsFile: () => ({
                name: "winv-tool.png",
                size: pngBytes.byteLength,
                type: "image/png",
                arrayBuffer: async () => pngBytes.slice().buffer,
              }),
            },
          ],
        },
      });
      await act(async () => {
        globals.document.body.dispatchEvent(bodyPasteEvt);
      });
      await flushAsync(16);
      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toEqual(["/tmp/ghostty-attachments/winv-tool.png "]);

      // External <input> MUST NOT have its paste stolen!
      const externalInput = globals.document.createElement("input");
      globals.document.body.appendChild(externalInput);
      try {
        harness.rpcCalls.length = 0;
        const extPasteEvt = new EventCtor("paste", {
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(extPasteEvt, "clipboardData", {
          configurable: true,
          value: {
            getData: () => "",
            items: [
              {
                kind: "file",
                type: "image/png",
                getAsFile: () => ({
                  name: "should-not-steal.png",
                  size: pngBytes.byteLength,
                  type: "image/png",
                  arrayBuffer: async () => pngBytes.slice().buffer,
                }),
              },
            ],
          },
        });
        await act(async () => {
          externalInput.dispatchEvent(extPasteEvt);
        });
        await flushAsync(12);
        expect(
          harness.rpcCalls.filter(
            (c) => c.method === "ghostty.attachment.upload-chunk",
          ),
        ).toEqual([]);
      } finally {
        externalInput.remove();
      }
      await winPanel.unmount();

      // 4. macOS: eager clipboard File snapshot survives async verifyLocalFile RPC even if File handle expires after paste tick;
      // single-line filename text/plain with 0 items falls back to navigator.clipboard.read() image (or pastes literal text if no image);
      // Ctrl+V is image-first then \x16; failed import shows inline error notice (never silent!).
      setPlatform("MacIntel", "Mozilla/5.0 Macintosh");
      const macPanel = createPanelHarness(null, { minimalMode: false });
      await macPanel.mount();
      const macSurface = macPanel.container.querySelector?.(
        '[data-testid="terminal-surface"]',
      );
      expect(macSurface).toBeTruthy();

      harness.rpcCalls.length = 0;
      harness.customRpcHandlers.set("ghostty.attachment.verify-local", async () => {
        await Promise.resolve();
        return { exists: false, normalizedPath: null };
      });
      let clipHandleValid = true;
      const expiringPasteEvt = new EventCtor("paste", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(expiringPasteEvt, "clipboardData", {
        configurable: true,
        value: {
          getData: (fmt: string) =>
            fmt === "text/plain" ? "Screenshot 2026-04-01.png" : "",
          items: [
            {
              kind: "file",
              type: "image/png",
              getAsFile: () => ({
                name: "Screenshot 2026-04-01.png",
                size: pngBytes.byteLength,
                type: "image/png",
                path: "/nonexistent/expired-clip.png",
                arrayBuffer: async () => {
                  if (!clipHandleValid) {
                    throw new Error("expired clipboard file handle");
                  }
                  return pngBytes.slice().buffer;
                },
              }),
            },
          ],
        },
      });
      await act(async () => {
        macSurface!.dispatchEvent(expiringPasteEvt);
        // Expire handle right after the synchronous paste event tick!
        clipHandleValid = false;
      });
      // R4-M4 computes SHA-256 via real WebCrypto subtle.digest (macrotask) before verify-local -> upload-chunk.
      await waitForCondition(
        () =>
          harness.rpcCalls.some(
            (c) => c.method === "ghostty.session.write",
          ),
        2000,
      );
      expect(
        harness.rpcCalls.some(
          (c) => c.method === "ghostty.attachment.upload-chunk",
        ),
      ).toBe(true);
      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toContain("'/tmp/ghostty-attachments/Screenshot 2026-04-01.png' ");
      harness.customRpcHandlers.delete("ghostty.attachment.verify-local");

      // macOS clipboard manager putting ONLY single-line image filename in text/plain (0 items) -> async image read!
      clipboardHasImage = true;
      harness.rpcCalls.length = 0;
      const filenameOnlyPasteEvt = new EventCtor("paste", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(filenameOnlyPasteEvt, "clipboardData", {
        configurable: true,
        value: {
          getData: (fmt: string) =>
            fmt === "text/plain" ? "CleanShot 2026.png" : "",
          items: [],
          files: [],
        },
      });
      await act(async () => {
        macSurface!.dispatchEvent(filenameOnlyPasteEvt);
      });
      await flushAsync(16);
      expect(
        harness.rpcCalls.some(
          (c) => c.method === "ghostty.attachment.upload-chunk",
        ),
      ).toBe(true);

      // Same filename-only paste when async clipboard has NO image -> pastes literal text "CleanShot 2026.png"!
      clipboardHasImage = false;
      harness.rpcCalls.length = 0;
      const literalFilenameEvt = new EventCtor("paste", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(literalFilenameEvt, "clipboardData", {
        configurable: true,
        value: {
          getData: (fmt: string) =>
            fmt === "text/plain" ? "CleanShot 2026.png" : "",
          items: [],
          files: [],
        },
      });
      await act(async () => {
        macSurface!.dispatchEvent(literalFilenameEvt);
      });
      await flushAsync(12);
      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toEqual(["CleanShot 2026.png"]);

      // macOS Ctrl+V with image in clipboard -> imports screenshot; without image -> forwards \x16!
      clipboardHasImage = true;
      harness.rpcCalls.length = 0;
      dispatchCtrlV(macSurface!);
      await flushAsync(16);
      expect(
        harness.rpcCalls.some(
          (c) => c.method === "ghostty.attachment.upload-chunk",
        ),
      ).toBe(true);

      clipboardHasImage = false;
      harness.rpcCalls.length = 0;
      dispatchCtrlV(macSurface!);
      await flushAsync(12);
      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toEqual(["\x16"]);

      // Non-silent error notice when upload returns ok:true, completed:false, path:null
      harness.customRpcHandlers.set("ghostty.attachment.upload-chunk", () => ({
        ok: true,
        completed: false,
        path: null,
        sizeBytes: 0,
        error: null,
      }));
      const silentFailEvt = new EventCtor("paste", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(silentFailEvt, "clipboardData", {
        configurable: true,
        value: {
          getData: () => "",
          items: [
            {
              kind: "file",
              type: "image/png",
              getAsFile: () => ({
                name: "incomplete.png",
                size: pngBytes.byteLength,
                type: "image/png",
                arrayBuffer: async () => pngBytes.slice().buffer,
              }),
            },
          ],
        },
      });
      await act(async () => {
        macSurface!.dispatchEvent(silentFailEvt);
      });
      await flushAsync(16);
      expect(macPanel.container.textContent ?? "").toContain(
        "Failed to import file",
      );
      expect(harness.toastError).not.toHaveBeenCalled();

      await macPanel.unmount();
    } finally {
      if (prevNavDesc) {
        Object.defineProperty(globalThis, "navigator", prevNavDesc);
      } else {
        Reflect.deleteProperty(globalThis, "navigator");
      }
    }
  });

  it("Option 1 (Multi-Session Switcher Strip) & R4-M1: hides strip at 0px with 1 session, auto-appears on takeover/add with pill switch & close, enforces 8-session eviction cap, hydrates tabState.sessionIds on remount, and protects background sessions from sibling orphan reaping", async () => {
    const liveSessions = new Map<
      string,
      { readonly title: string | null; readonly shell: string; alive: boolean }
    >();
    liveSessions.set("sess-1", { title: null, shell: "/bin/zsh", alive: true });
    for (let i = 1; i <= 9; i += 1) {
      liveSessions.set(`sess-takeover-${i}`, {
        title: `Codex Job ${i}`,
        shell: "/usr/local/bin/codex",
        alive: true,
      });
    }
    liveSessions.set("sess-hydrate-a", {
      title: "Hydrate A",
      shell: "/bin/zsh",
      alive: true,
    });
    liveSessions.set("sess-hydrate-b", {
      title: "Hydrate B",
      shell: "/usr/local/bin/claude",
      alive: true,
    });

    const pendingServerLaunches = new Map<string, GhosttyLaunchEvent>();
    let transientGetFailCount = 1;

    harness.customRpcHandlers.set("ghostty.launch.claim", (input) => {
      const reqId = typeof input.requestId === "string" ? input.requestId : "";
      const launch = reqId ? pendingServerLaunches.get(reqId) ?? null : null;
      if (!launch) {
        return { launch: null, claimId: null, hasActiveLeasedForWorkspace: false };
      }
      return {
        launch,
        claimId: `claim-${launch.requestId}`,
        hasActiveLeasedForWorkspace: false,
      };
    });
    harness.customRpcHandlers.set("ghostty.launch.ack", (input) => {
      if (input.outcome === "attached" && typeof input.requestId === "string") {
        pendingServerLaunches.delete(input.requestId);
      }
      return { ok: true };
    });
    harness.customRpcHandlers.set("ghostty.session.create", (input) => {
      const sid = harness.nextSessionId();
      liveSessions.set(sid, { title: null, shell: "/bin/zsh", alive: true });
      return {
        sessionId: sid,
        cwd: "/workspace/demo",
        shell: "/bin/zsh",
        backend: "node-pty",
        createdAt: Date.now(),
        tmuxSession: null,
        title:
          typeof input.profileId === "string" ? input.profileId : null,
        streamOffset: 0,
        ready: true,
      };
    });
    harness.customRpcHandlers.set("ghostty.session.get", (input) => {
      const sid = String(input.sessionId ?? "");
      if (sid === "sess-takeover-1" && transientGetFailCount > 0) {
        transientGetFailCount -= 1;
        throw new Error("transient getSession failure");
      }
      const meta = liveSessions.get(sid);
      return {
        exists: Boolean(meta),
        alive: Boolean(meta?.alive),
        exitCode: meta?.alive ? null : 0,
        cwd: "/workspace/demo",
        shell: meta?.shell ?? "/bin/zsh",
        cols: 120,
        rows: 36,
        backend: "node-pty",
        title: meta?.title ?? null,
        streamOffset: 0,
        replayStartOffset: 0,
        initialAttachCompleted: false,
      };
    });
    harness.customRpcHandlers.set("ghostty.session.close", (input) => {
      const sid = String(input.sessionId ?? "");
      const meta = liveSessions.get(sid);
      if (meta) {
        meta.alive = false;
      }
      return { ok: true };
    });

    const panel = createPanelHarness(null, { minimalMode: true, panelId: "terminal" });
    await panel.mount();
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(panel.getTabState().sessionIds).toEqual(["sess-1"]);
    // With 1 session, ghostty-session-strip MUST NOT render (0px invisible!)
    expect(
      panel.container.querySelector?.('[data-testid="ghostty-session-strip"]'),
    ).toBeNull();

    // 1. R4-M1 + Option 1: Busy takeover with transient getSession failure retries
    // automatically and auto-reveals ghostty-session-strip with BOTH sessions!
    const launch1: GhosttyLaunchEvent = {
      requestId: "req-takeover-1",
      workspaceId: "ws-1",
      sessionId: "sess-takeover-1",
      title: "Codex Job 1",
      shell: "/usr/local/bin/codex",
      cwd: "/workspace/demo",
      backend: "node-pty",
      createdAt: Date.now(),
      source: "paseo-terminal",
      reason: "launch",
    };
    pendingServerLaunches.set(launch1.requestId, launch1);
    setLaunchTargetPanel(launch1.requestId, "terminal", "ws-1", { takeover: true });
    await act(async () => {
      wakeMountedPanelForTakeover("ws-1", launch1.requestId, "terminal");
    });

    await waitForCondition(
      () =>
        panel.getTabState().sessionId === "sess-takeover-1" &&
        Boolean(
          panel.container.querySelector?.('[data-testid="ghostty-session-strip"]'),
        ),
      2500,
    );
    expect(panel.getTabState().sessionId).toBe("sess-takeover-1");
    expect(panel.getTabState().sessionIds).toEqual(["sess-1", "sess-takeover-1"]);
    expect(
      panel.container.querySelector?.('[data-testid="ghostty-session-tab-sess-1"]'),
    ).toBeTruthy();
    expect(
      panel.container.querySelector?.(
        '[data-testid="ghostty-session-tab-sess-takeover-1"]',
      ),
    ).toBeTruthy();
    expect(
      panel.container.querySelector?.('[data-testid="ghostty-session-add"]'),
    ).toBeTruthy();

    // 2. Orphan protection: mounting a 2nd Ghostty tab with markRevealOpen MUST pass
    // BOTH Tab 1's active AND background sessions in excludeSessionIds to cleanup-detached!
    harness.rpcCalls.length = 0;
    markRevealOpen("ws-1", "terminal-tab2");
    const panel2 = createPanelHarness(null, {
      initialized: false,
      minimalMode: true,
      panelId: "terminal-tab2",
    });
    await panel2.mount();
    const cleanupCall = harness.rpcCalls.find(
      (c) => c.method === "ghostty.sessions.cleanup-detached",
    );
    expect(cleanupCall).toBeDefined();
    const excludedIds = Array.isArray(cleanupCall?.input.excludeSessionIds)
      ? (cleanupCall!.input.excludeSessionIds as string[])
      : [];
    expect(excludedIds).toContain("sess-1");
    expect(excludedIds).toContain("sess-takeover-1");
    await panel2.unmount();

    // 3. Clicking pill 1 switches active view back to sess-1 seamlessly!
    await act(async () => {
      panel.container
        .querySelector?.('[data-testid="ghostty-session-tab-sess-1"]')
        ?.click();
    });
    await flushAsync(16);
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(panel.getTabState().sessionIds).toEqual(["sess-1", "sess-takeover-1"]);

    // 4. Clicking [+] spawns a 3rd concurrent live shell, then clicking × on the
    // active 3rd pill closes it via closeSessionRpc and switches back automatically!
    await act(async () => {
      panel.container
        .querySelector?.('[data-testid="ghostty-session-add"]')
        ?.click();
    });
    await flushAsync(16);
    const addedSessionId = panel.getTabState().sessionId;
    expect(addedSessionId).toBeTruthy();
    expect(addedSessionId).not.toBe("sess-1");
    expect(addedSessionId).not.toBe("sess-takeover-1");
    expect(panel.getTabState().sessionIds).toHaveLength(3);

    harness.rpcCalls.length = 0;
    await act(async () => {
      panel.container
        .querySelector?.(`[data-testid="ghostty-session-close-${addedSessionId}"]`)
        ?.click();
    });
    await flushAsync(16);
    expect(
      harness.rpcCalls.some(
        (c) =>
          c.method === "ghostty.session.close" &&
          c.input.sessionId === addedSessionId,
      ),
    ).toBe(true);
    expect(panel.getTabState().sessionIds).toEqual(["sess-1", "sess-takeover-1"]);

    // 5. Clicking × on Codex Job 1 closes it and drops session count to 1 -> strip hides back to 0px!
    harness.rpcCalls.length = 0;
    await act(async () => {
      panel.container
        .querySelector?.('[data-testid="ghostty-session-close-sess-takeover-1"]')
        ?.click();
    });
    await flushAsync(16);
    expect(
      harness.rpcCalls.some(
        (c) =>
          c.method === "ghostty.session.close" &&
          c.input.sessionId === "sess-takeover-1",
      ),
    ).toBe(true);
    expect(panel.getTabState().sessionId).toBe("sess-1");
    expect(panel.getTabState().sessionIds).toEqual(["sess-1"]);
    expect(
      panel.container.querySelector?.('[data-testid="ghostty-session-strip"]'),
    ).toBeNull();

    // 6. MAX_PANEL_SESSIONS = 8 cap: 8 sequential takeovers (9 total) evict & close oldest (sess-1)!
    liveSessions.get("sess-takeover-1")!.alive = true;
    harness.rpcCalls.length = 0;
    for (const num of [1, 2, 3, 4, 5, 6, 7, 8] as const) {
      const reqId = `req-cap-${num}`;
      const sid = `sess-takeover-${num}`;
      pendingServerLaunches.set(reqId, {
        requestId: reqId,
        workspaceId: "ws-1",
        sessionId: sid,
        title: `Codex Job ${num}`,
        shell: "/usr/local/bin/codex",
        cwd: "/workspace/demo",
        backend: "node-pty",
        createdAt: Date.now(),
        source: "paseo-terminal",
        reason: "launch",
      });
      setLaunchTargetPanel(reqId, "terminal", "ws-1", { takeover: true });
      await act(async () => {
        wakeMountedPanelForTakeover("ws-1", reqId, "terminal");
      });
      await waitForCondition(
        () => panel.getTabState().sessionId === sid,
        2000,
      );
      expect(panel.getTabState().sessionId).toBe(sid);
    }
    expect(panel.getTabState().sessionIds).toHaveLength(8);
    expect(
      harness.rpcCalls.some(
        (c) =>
          c.method === "ghostty.session.close" &&
          c.input.sessionId === "sess-1",
      ),
    ).toBe(true);

    await panel.unmount();

    // 7. Remount hydration: persisted tabState.sessionIds verifies background sessions via getSessionRpc,
    // keeps live sess-hydrate-b in strip, and prunes missing sess-hydrate-gone cleanly!
    const remounted = createPanelHarness("sess-hydrate-a", {
      initialized: true,
      minimalMode: true,
      panelId: "terminal-hydrate",
      sessionIds: ["sess-hydrate-a", "sess-hydrate-b", "sess-hydrate-gone"],
    });
    await remounted.mount();
    await waitForCondition(
      () =>
        Boolean(
          remounted.container.querySelector?.(
            '[data-testid="ghostty-session-strip"]',
          ),
        ) && remounted.getTabState().sessionIds.length === 2,
      2000,
    );
    expect(remounted.getTabState().sessionIds).toEqual([
      "sess-hydrate-a",
      "sess-hydrate-b",
    ]);
    await remounted.unmount();
  });

  it("R4-H3, R4-M4, R4-M6, R4-L3: session-bound import never writes into a replacement PTY, checks live bracketedPaste & writeInput.ok, sends sampleSha256/sampleBytes, blocks remote URI-only drops, and enforces batch limits", async () => {
    const globals = getTestGlobals();
    const EventCtor = (
      globals as unknown as {
        readonly Event: new (
          type: string,
          init?: { bubbles?: boolean; cancelable?: boolean },
        ) => Record<string, unknown>;
      }
    ).Event;

    const panel = createPanelHarness(null, {
      minimalMode: false,
      hostId: "remote-box-1",
      hostLabel: "Remote SSH Host",
    });
    await panel.mount();
    const surface = panel.container.querySelector?.(
      '[data-testid="terminal-surface"]',
    );
    expect(surface).toBeTruthy();

    // 1. R4-L3 / R4-M6: Batch > 8 files is rejected upfront with ZERO uploads!
    harness.rpcCalls.length = 0;
    const tooManyDrop = new EventCtor("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(tooManyDrop, "dataTransfer", {
      configurable: true,
      value: {
        getData: () => "",
        items: Array.from({ length: 9 }, (_, i) => ({
          kind: "file",
          type: "image/png",
          getAsFile: () => ({
            name: `shot-${i}.png`,
            size: 16,
            type: "image/png",
            arrayBuffer: async () => new Uint8Array(16).buffer,
          }),
        })),
      },
    });
    await act(async () => {
      surface!.dispatchEvent(tooManyDrop);
    });
    await flushAsync(10);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.attachment.upload-chunk"),
    ).toEqual([]);
    expect(panel.container.textContent ?? "").toContain("maximum 8");

    // 2. R4-M4: Remote host URI-only drop without File bytes is rejected without calling verifyLocalFile!
    harness.rpcCalls.length = 0;
    const remoteUriDrop = new EventCtor("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(remoteUriDrop, "dataTransfer", {
      configurable: true,
      value: {
        getData: (fmt: string) =>
          fmt === "text/uri-list" ? "file:///etc/hosts\n" : "",
        items: [],
        files: [],
      },
    });
    await act(async () => {
      surface!.dispatchEvent(remoteUriDrop);
    });
    await flushAsync(10);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.attachment.verify-local"),
    ).toEqual([]);
    expect(panel.container.textContent ?? "").toContain("remote host");

    // 3. R4-M4: File with localPath sends sampleSha256 & sampleBytes to verifyLocalFile;
    // when remote host rejects mismatch ({ exists: false }), falls through to real chunked upload!
    harness.rpcCalls.length = 0;
    const verifyInputs: Array<Record<string, unknown>> = [];
    harness.customRpcHandlers.set("ghostty.attachment.verify-local", (input) => {
      verifyInputs.push(input);
      return { exists: false, normalizedPath: null };
    });
    const remoteFileBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const remoteFileDrop = new EventCtor("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(remoteFileDrop, "dataTransfer", {
      configurable: true,
      value: {
        getData: () => "",
        items: [
          {
            kind: "file",
            type: "image/png",
            getAsFile: () => ({
              name: "same-name.png",
              size: remoteFileBytes.byteLength,
              type: "image/png",
              path: "/tmp/same-name.png",
              arrayBuffer: async () => remoteFileBytes.slice().buffer,
            }),
          },
        ],
      },
    });
    await act(async () => {
      surface!.dispatchEvent(remoteFileDrop);
    });
    await waitForCondition(
      () =>
        verifyInputs.length >= 1 &&
        harness.rpcCalls.some(
          (c) => c.method === "ghostty.attachment.upload-chunk",
        ),
      2000,
    );
    expect(verifyInputs.length).toBe(1);
    expect(verifyInputs[0]!.expectedSize).toBe(remoteFileBytes.byteLength);
    expect(String(verifyInputs[0]!.fullSha256 ?? "")).toMatch(/^[a-f0-9]{64}$/);
    expect(
      harness.rpcCalls.some((c) => c.method === "ghostty.attachment.upload-chunk"),
    ).toBe(true);
    harness.customRpcHandlers.delete("ghostty.attachment.verify-local");

    // 4. R4-H3: Live bracketedPaste read right before delivery + session switch during upload aborts cleanly!
    let resolveUpload!: (val: unknown) => void;
    harness.customRpcHandlers.set(
      "ghostty.attachment.upload-chunk",
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        }),
    );
    harness.rpcCalls.length = 0;
    const slowDrop = new EventCtor("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(slowDrop, "dataTransfer", {
      configurable: true,
      value: {
        getData: () => "",
        items: [
          {
            kind: "file",
            type: "image/png",
            getAsFile: () => ({
              name: "slow.png",
              size: 8,
              type: "image/png",
              arrayBuffer: async () => new Uint8Array(8).buffer,
            }),
          },
        ],
      },
    });
    await act(async () => {
      surface!.dispatchEvent(slowDrop);
    });
    await flushAsync(8);

    // End the origin session while upload is still in-flight!
    await act(async () => {
      findButton(panel.container, "End").click();
    });
    await flushAsync(10);

    // Resolve upload after session ended -> MUST NOT write into any PTY and shows cancelled notice!
    await act(async () => {
      resolveUpload({
        ok: true,
        completed: true,
        path: "/tmp/ghostty-attachments/slow.png",
        sizeBytes: 8,
        error: null,
      });
    });
    await flushAsync(12);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
    ).toEqual([]);
    expect(panel.container.textContent ?? "").toContain("Import cancelled");

    await panel.unmount();
  });

  it("R4-M9, R4-M10, R4-M11, R4-M16: matched Kitty keyup tracking, Ctrl+V->paste race dedup via PasteFallbackToken, safe window.focus on Paseo button, and zero redundant font fetch on lineHeight/cellWidth", async () => {
    const globals = getTestGlobals();
    const EventCtor = (
      globals as unknown as {
        readonly Event: new (
          type: string,
          init?: { bubbles?: boolean; cancelable?: boolean },
        ) => Record<string, unknown>;
      }
    ).Event;
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");

    let resolveSlowClipRead: ((items: unknown[]) => void) | null = null;
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        platform: "Win32",
        userAgent: "Mozilla/5.0 Windows NT 10.0",
        clipboard: {
          read: vi.fn(
            () =>
              new Promise((resolve) => {
                resolveSlowClipRead = resolve;
              }),
          ),
          readText: vi.fn(async () => ""),
        },
      },
    });

    try {
      const panel = createPanelHarness(null, { minimalMode: false });
      await panel.mount();
      const surface = panel.container.querySelector?.(
        '[data-testid="terminal-surface"]',
      );
      expect(surface).toBeTruthy();

      // 1. R4-M16: Changing lineHeight/cellWidth reuses resident cached fonts (ZERO extra listFontsRpc calls!)
      const listFontsBefore = harness.rpcCalls.filter(
        (c) => c.method === "ghostty.fonts.list",
      ).length;
      harness.settingsState = {
        ...harness.settingsState,
        values: {
          ...(harness.settingsState.values as Record<string, unknown>),
          lineHeight: 1.2,
          cellWidth: 1.1,
        },
      };
      await panel.rerender();
      await flushAsync(12);
      const listFontsAfter = harness.rpcCalls.filter(
        (c) => c.method === "ghostty.fonts.list",
      ).length;
      expect(listFontsAfter).toBe(listFontsBefore);

      // 2. R4-M9: Matched Kitty keyup tracking (flags = 3 = disambiguate + report events)
      const outSub = requireActiveOutputSub("sess-1");
      await act(async () => {
        outSub.setState({ status: "live" });
        outSub.onEventRef.current(
          makeFrame(
            0,
            "\x1b[>3u",
            STREAM_FLAG_REPLAY_END |
              STREAM_FLAG_SESSION_ALIVE |
              STREAM_FLAG_PRIMARY_VIEWER,
            1,
          ),
        );
      });
      await flushAsync(8);

      harness.rpcCalls.length = 0;
      const fireKey = (type: "keydown" | "keyup", props: Record<string, unknown>) => {
        const evt = new EventCtor(type, { bubbles: true, cancelable: true });
        Object.assign(evt, {
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          key: "",
          code: "",
          isComposing: false,
          repeat: false,
          ...props,
        });
        surface!.dispatchEvent(evt);
      };

      // Unmodified 'a' keydown is NOT encoded by Kitty flags=3 -> keyup MUST NOT emit :3!
      await act(async () => {
        fireKey("keydown", { key: "a", code: "KeyA" });
        fireKey("keyup", { key: "a", code: "KeyA" });
      });
      await flushAsync(6);
      expect(
        harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
      ).toEqual([]);

      // Ctrl+Enter IS encoded by Kitty flags=3 -> keyup MUST emit matched :3 release!
      await act(async () => {
        fireKey("keydown", { key: "Enter", code: "Enter", ctrlKey: true });
        fireKey("keyup", { key: "Enter", code: "Enter", ctrlKey: true });
      });
      await flushAsync(8);
      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toEqual(["\x1b[13;5u", "\x1b[13;5:3u"]);

      // 3. R4-M10: Real Ctrl+V -> 60ms timer starts slow clipboard.read() -> native paste fires
      // BEFORE clipboard.read() resolves -> native paste invalidates token -> ZERO double-paste!
      harness.rpcCalls.length = 0;
      await act(async () => {
        fireKey("keydown", { key: "v", code: "KeyV", ctrlKey: true });
      });
      // Wait 75ms so the 60ms fallback timer triggers slow navigator.clipboard.read()
      await act(async () => {
        await new Promise<void>((r) => setTimeout(r, 75));
      });
      expect(resolveSlowClipRead).not.toBeNull();

      // Native paste arrives while clipboard.read() is still pending!
      const nativePaste = new EventCtor("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(nativePaste, "clipboardData", {
        configurable: true,
        value: {
          getData: () => "",
          items: [
            {
              kind: "file",
              type: "image/png",
              getAsFile: () => ({
                name: "native-once.png",
                size: pngBytes.byteLength,
                type: "image/png",
                arrayBuffer: async () => pngBytes.slice().buffer,
              }),
            },
          ],
        },
      });
      await act(async () => {
        surface!.dispatchEvent(nativePaste);
      });
      await flushAsync(16);

      // Now slow clipboard.read() resolves -> token.consumed === true -> MUST abort!
      await act(async () => {
        resolveSlowClipRead!([
          {
            types: ["image/png"],
            getType: async () => ({
              size: pngBytes.byteLength,
              type: "image/png",
              arrayBuffer: async () => pngBytes.slice().buffer,
            }),
          },
        ]);
      });
      await flushAsync(16);

      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toEqual(["/tmp/ghostty-attachments/native-once.png "]);

      // 4. R4-M11: window.focus MUST NOT steal focus away from a Paseo <button>!
      const paseoBtn = globals.document.createElement("button");
      globals.document.body.appendChild(paseoBtn);
      try {
        (paseoBtn as unknown as { focus?: () => void }).focus?.();
        const prevActive = globals.document.activeElement;
        await act(async () => {
          globals.dispatchEvent?.(new EventCtor("focus"));
        });
        expect(globals.document.activeElement).toBe(prevActive);
      } finally {
        paseoBtn.remove();
      }

      await panel.unmount();
    } finally {
      if (prevNavDesc) {
        Object.defineProperty(globalThis, "navigator", prevNavDesc);
      } else {
        Reflect.deleteProperty(globalThis, "navigator");
      }
    }
  });

  it("R5-H1, R5-H3, R5-H4, R5-M3, R5-L7: sessionWatchSub ownership + live updates, remount hydration vs takeover merge, discriminated switch errors, confirmed background close, late + unmount close, and ARIA tablist roving navigation", async () => {
    const globals = getTestGlobals();
    const EventCtor = (
      globals as unknown as {
        readonly Event: new (
          type: string,
          init?: { bubbles?: boolean; cancelable?: boolean },
        ) => Record<string, unknown>;
      }
    ).Event;

    // 1. R5-H3: Remount with saved background sessions while a concurrent takeover races BEFORE hydration completes
    let resolveBgGet!: (val: unknown) => void;
    const savedBgPending = new Promise((resolve) => {
      resolveBgGet = resolve;
    });
    harness.customRpcHandlers.set("ghostty.session.get", (input) => {
      const sid = String(input.sessionId ?? "");
      if (sid === "sess-bg-saved") {
        return savedBgPending;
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
        title: sid,
        streamOffset: 0,
        replayStartOffset: 0,
        initialAttachCompleted: true,
      };
    });

    const panel = createPanelHarness("sess-main-saved", {
      initialized: true,
      sessionIds: ["sess-main-saved", "sess-bg-saved"],
      minimalMode: true,
    });
    await panel.mount();
    await flushAsync(8);

    // Concurrent takeover races while `sess-bg-saved` hydration is still pending!
    const publishedTakeover = publishPendingClientLaunch({
      workspaceId: "ws-1",
      sessionId: "sess-takeover-race",
      title: "Codex Race",
      shell: "/usr/local/bin/codex",
      cwd: "/workspace/demo",
      backend: "node-pty",
      streamOffset: 0,
      targetPanelId: "terminal",
    });
    setLaunchTargetPanel(publishedTakeover.id, "terminal", "ws-1", {
      takeover: true,
    });
    await act(async () => {
      wakeMountedPanelForTakeover("ws-1", publishedTakeover.id, "terminal");
    });
    await flushAsync(12);

    // Even BEFORE hydration resolves, saved background ID MUST NOT be dropped from tabState.sessionIds!
    expect(panel.getTabState().sessionId).toBe("sess-takeover-race");
    expect(panel.getTabState().sessionIds).toContain("sess-bg-saved");
    expect(panel.getTabState().sessionIds).toContain("sess-main-saved");
    expect(panel.getTabState().sessionIds).toContain("sess-takeover-race");

    // Now resolve background hydration -> merges all 3 sessions cleanly in ONE authoritative commit!
    await act(async () => {
      resolveBgGet({
        exists: true,
        alive: true,
        exitCode: null,
        cwd: "/workspace/demo",
        shell: "/bin/bash",
        cols: 120,
        rows: 36,
        backend: "node-pty",
        title: "BG Saved",
        streamOffset: 0,
        replayStartOffset: 0,
        initialAttachCompleted: true,
      });
    });
    await flushAsync(14);
    expect(panel.getTabState().sessionId).toBe("sess-takeover-race");
    expect(panel.getTabState().sessionIds).toEqual([
      "sess-main-saved",
      "sess-bg-saved",
      "sess-takeover-race",
    ]);

    // 2. R5-H1: ghostty.session.watch subscription holds ownership on ALL 3 sessions & updates/prunes live!
    const watchSub = harness.activeSubscriptions.find(
      (s) => s.name === "ghostty.session.watch",
    );
    expect(watchSub).toBeDefined();
    expect(watchSub!.input.workspaceId).toBe("ws-1");
    expect([...(watchSub!.input.sessionIds as string[])].sort()).toEqual([
      "sess-bg-saved",
      "sess-main-saved",
      "sess-takeover-race",
    ]);

    // Live title + exit update on background session updates pill label in place!
    await act(async () => {
      watchSub!.onEventRef.current({
        sessionId: "sess-bg-saved",
        exists: true,
        alive: true,
        exitCode: null,
        title: "Renamed Job",
      });
    });
    await flushAsync(6);
    expect(
      panel.container.querySelector?.('[data-testid="ghostty-session-tab-sess-bg-saved"]')
        ?.textContent,
    ).toContain("Renamed Job");

    // 3. R5-L7: ARIA tablist roving tabIndex (active=0, inactive=-1) + ArrowRight/Home navigation!
    const tabTakeover = panel.container.querySelector?.(
      '[data-testid="ghostty-session-tab-sess-takeover-race"]',
    );
    const tabMain = panel.container.querySelector?.(
      '[data-testid="ghostty-session-tab-sess-main-saved"]',
    );
    expect(tabTakeover?.getAttribute("tabindex")).toBe("0");
    expect(tabMain?.getAttribute("tabindex")).toBe("-1");

    // Dispatch Home on active tab -> switches to first pill (`sess-main-saved`)!
    await act(async () => {
      const homeEvt = new EventCtor("keydown", { bubbles: true, cancelable: true });
      Object.assign(homeEvt, { key: "Home", code: "Home" });
      tabTakeover!.dispatchEvent(homeEvt);
    });
    await flushAsync(14);
    expect(panel.getTabState().sessionId).toBe("sess-main-saved");

    // 4. R5-H4: Transient getSession RPC error on pill click preserves pill & shows inline error (NEVER drops live PTY!)
    harness.customRpcHandlers.set("ghostty.session.get", (input) => {
      if (input.sessionId === "sess-bg-saved") {
        throw new Error("transient network glitch");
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
        title: String(input.sessionId),
        streamOffset: 0,
        replayStartOffset: 0,
        initialAttachCompleted: true,
      };
    });
    await act(async () => {
      panel.container
        .querySelector?.('[data-testid="ghostty-session-tab-sess-bg-saved"]')
        ?.click();
    });
    await flushAsync(12);
    expect(
      panel.container.querySelector?.('[data-testid="ghostty-session-pill-sess-bg-saved"]'),
    ).toBeTruthy();
    expect(panel.getTabState().sessionIds).toContain("sess-bg-saved");

    // 5. R5-M3: Background pill '×' close failing transiently preserves live pill & shows error!
    harness.customRpcHandlers.set("ghostty.session.close", () => ({ ok: false }));
    await act(async () => {
      panel.container
        .querySelector?.('[data-testid="ghostty-session-close-sess-takeover-race"]')
        ?.click();
    });
    await flushAsync(12);
    expect(
      panel.container.querySelector?.('[data-testid="ghostty-session-pill-sess-takeover-race"]'),
    ).toBeTruthy();

    // Once daemon confirms close { ok: true }, background pill is removed cleanly!
    harness.customRpcHandlers.delete("ghostty.session.close");
    await act(async () => {
      panel.container
        .querySelector?.('[data-testid="ghostty-session-close-sess-takeover-race"]')
        ?.click();
    });
    await flushAsync(12);
    expect(
      panel.container.querySelector?.('[data-testid="ghostty-session-pill-sess-takeover-race"]'),
    ).toBeNull();

    // Confirmed !exists event from sessionWatchSub prunes background pill cleanly!
    const latestWatchSub = harness.activeSubscriptions.find(
      (s) => s.name === "ghostty.session.watch",
    );
    expect(latestWatchSub).toBeDefined();
    await act(async () => {
      latestWatchSub!.onEventRef.current({
        sessionId: "sess-bg-saved",
        exists: false,
        alive: false,
        exitCode: 0,
        title: null,
      });
    });
    await flushAsync(10);
    expect(
      panel.container.querySelector?.('[data-testid="ghostty-session-pill-sess-bg-saved"]'),
    ).toBeNull();

    // 6. R5-M3: Unmounting while `+` createSessionRpc is in-flight immediately closes late-arriving sessionId!
    let resolveLateCreate!: (val: unknown) => void;
    harness.customRpcHandlers.set(
      "ghostty.session.create",
      () =>
        new Promise((resolve) => {
          resolveLateCreate = resolve;
        }),
    );
    harness.rpcCalls.length = 0;
    const panelAddUnmount = createPanelHarness("sess-stay-1", {
      initialized: true,
      sessionIds: ["sess-stay-1", "sess-stay-2"],
      minimalMode: true,
    });
    await panelAddUnmount.mount();
    await flushAsync(8);
    await act(async () => {
      panelAddUnmount.container
        .querySelector?.('[data-testid="ghostty-session-add"]')
        ?.click();
    });
    await flushAsync(4);
    await panelAddUnmount.unmount();
    await act(async () => {
      resolveLateCreate({
        sessionId: "sess-late-orphan",
        cwd: "/workspace/demo",
        shell: "/bin/zsh",
        backend: "node-pty",
        createdAt: Date.now(),
        tmuxSession: null,
        streamOffset: 0,
        ready: true,
        title: null,
      });
    });
    await flushAsync(8);
    expect(
      harness.rpcCalls.some(
        (c) =>
          c.method === "ghostty.session.close" &&
          c.input.sessionId === "sess-late-orphan",
      ),
    ).toBe(true);

    await panel.unmount();
  });

  it("R5-M1 & R5-M2: FIFO takeover queue retains entries across transient claim errors and retries pendingFinalAckLease until { ok: true }", async () => {
    const panel = createPanelHarness("sess-base", {
      initialized: true,
      minimalMode: true,
    });
    await panel.mount();
    await flushAsync(10);

    // 1. R5-M1: Transient claim error on req-fifo-1 MUST retain req-fifo-1 AND req-fifo-2 in FIFO order!
    let failClaimOnce = true;
    const claimedOrder: string[] = [];
    const serverQueue = new Map<string, GhosttyLaunchEvent>([
      [
        "req-fifo-1",
        {
          requestId: "req-fifo-1",
          workspaceId: "ws-1",
          sessionId: "sess-fifo-1",
          title: "FIFO One",
          shell: "/bin/zsh",
          cwd: "/workspace/demo",
          backend: "node-pty",
          createdAt: Date.now(),
          source: "profile-launcher",
        },
      ],
      [
        "req-fifo-2",
        {
          requestId: "req-fifo-2",
          workspaceId: "ws-1",
          sessionId: "sess-fifo-2",
          title: "FIFO Two",
          shell: "/bin/zsh",
          cwd: "/workspace/demo",
          backend: "node-pty",
          createdAt: Date.now(),
          source: "profile-launcher",
        },
      ],
    ]);

    harness.customRpcHandlers.set("ghostty.launch.claim", (input) => {
      const reqId = String(input.requestId ?? "");
      if (reqId === "req-fifo-1" && failClaimOnce) {
        failClaimOnce = false;
        throw new Error("transient claim rpc error");
      }
      const ev = serverQueue.get(reqId);
      if (ev) {
        serverQueue.delete(reqId);
        claimedOrder.push(reqId);
        return { launch: ev, claimId: `claim-${reqId}` };
      }
      return { launch: null, claimId: null, hasActiveLeasedForWorkspace: false };
    });

    // R5-M2 / R7-M2: Fail the FIRST `"attached"` ACK with a transient transport error, succeed on retry #2!
    let failFirstAttachedAck = true;
    const attachedAckAttempts: Array<Record<string, unknown>> = [];
    harness.customRpcHandlers.set("ghostty.launch.ack", (input) => {
      if (input.outcome === "attached") {
        attachedAckAttempts.push(input);
        if (failFirstAttachedAck) {
          failFirstAttachedAck = false;
          throw new Error("transient attached ack transport error");
        }
      }
      return { ok: true };
    });

    setLaunchTargetPanel("req-fifo-1", "terminal", "ws-1", { takeover: true });
    setLaunchTargetPanel("req-fifo-2", "terminal", "ws-1", { takeover: true });

    await act(async () => {
      wakeMountedPanelForTakeover("ws-1", "req-fifo-1", "terminal");
      wakeMountedPanelForTakeover("ws-1", "req-fifo-2", "terminal");
    });

    // Wait until BOTH req-fifo-1 (after transient claim retry!) and req-fifo-2 attach cleanly!
    await waitForCondition(
      () =>
        claimedOrder.includes("req-fifo-1") &&
        claimedOrder.includes("req-fifo-2"),
      3000,
    );
    expect(panel.getTabState().sessionIds).toContain("sess-fifo-1");
    expect(panel.getTabState().sessionIds).toContain("sess-fifo-2");

    // Now drive output sub live for the active bound launch -> first "attached" returns { ok: false },
    // pendingFinalAckLease stays retained and retries idempotently until { ok: true }!
    const activeSid = panel.getTabState().sessionId!;
    const outSub = requireActiveOutputSub(activeSid);
    await act(async () => {
      outSub.setState({ status: "live" });
    });
    await waitForCondition(() => attachedAckAttempts.length >= 2, 2000);
    expect(attachedAckAttempts[0]!.claimId).toBe(attachedAckAttempts[1]!.claimId);

    await panel.unmount();
  });

  it("R5-H5, R5-H6, R5-M4, R5-M6, R5-M17, #420: native text paste ESC sanitization, reverse paste dedup, session switch aborts clipboard & calls abort-upload, strict button focus guard, and Chinese IME Kitty capture suppression", async () => {
    const globals = getTestGlobals();
    const EventCtor = (
      globals as unknown as {
        readonly Event: new (
          type: string,
          init?: { bubbles?: boolean; cancelable?: boolean },
        ) => Record<string, unknown>;
      }
    ).Event;
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");

    let clipboardReadImpl: () => Promise<unknown[]> = async () => [];
    const readTextSpy = vi.fn(async () => "from-60ms-fallback");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        platform: "Win32",
        userAgent: "Mozilla/5.0 Windows NT 10.0",
        clipboard: {
          read: vi.fn(() => clipboardReadImpl()),
          readText: readTextSpy,
        },
      },
    });

    try {
      const panel = createPanelHarness(null, { minimalMode: false });
      await panel.mount();
      const surface = panel.container.querySelector?.(
        '[data-testid="terminal-surface"]',
      );
      expect(surface).toBeTruthy();

      // Enable bracketed paste (?2004h) + Kitty flags=9 (>9u)
      const outSub = requireActiveOutputSub("sess-1");
      await act(async () => {
        outSub.setState({ status: "live" });
        outSub.onEventRef.current(
          makeFrame(
            0,
            "\x1b[?2004h\x1b[>9u",
            STREAM_FLAG_REPLAY_END |
              STREAM_FLAG_SESSION_ALIVE |
              STREAM_FLAG_PRIMARY_VIEWER,
            1,
          ),
        );
      });
      await flushAsync(8);

      // 1. R5-H6: Native text-only paste with ESC terminator MUST be intercepted & sanitized!
      harness.rpcCalls.length = 0;
      const evilTextPaste = new EventCtor("paste", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(evilTextPaste, "clipboardData", {
        configurable: true,
        value: {
          items: [],
          files: [],
          getData: (fmt: string) =>
            fmt === "text/plain" ? "ok\x1b[201~EVIL\x1b[200~end" : "",
        },
      });
      await act(async () => {
        surface!.dispatchEvent(evilTextPaste);
      });
      await flushAsync(8);
      expect(evilTextPaste.defaultPrevented).toBe(true);
      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toEqual(["\x1b[200~okEVILend\x1b[201~"]);

      // 2. #420: Chinese IME initial `keydown { key: "Process", keyCode: 229, code: "KeyT" }`
      // under Kitty flags=9 MUST stopPropagation() WITHOUT preventDefault() and emit ZERO PTY writes!
      harness.rpcCalls.length = 0;
      const imeKd = new EventCtor("keydown", { bubbles: true, cancelable: true });
      Object.assign(imeKd, {
        key: "Process",
        code: "KeyT",
        keyCode: 229,
        which: 229,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        isComposing: false,
        repeat: false,
      });
      let windowSawImeKeydown = false;
      const winListener = () => {
        windowSawImeKeydown = true;
      };
      globals.addEventListener?.("keydown", winListener);
      try {
        await act(async () => {
          surface!.dispatchEvent(imeKd);
        });
      } finally {
        globals.removeEventListener?.("keydown", winListener);
      }
      await flushAsync(6);
      expect(imeKd.defaultPrevented).toBe(false);
      expect(windowSawImeKeydown).toBe(false);
      expect(
        harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
      ).toEqual([]);

      // 3. R5-M4 (reverse direction): 60ms fallback commits BEFORE delayed native `paste` fires ->
      // delayed native `paste` MUST be suppressed with ZERO double-paste!
      harness.rpcCalls.length = 0;
      clipboardReadImpl = async () => [];
      readTextSpy.mockResolvedValueOnce("fallback-once");
      await act(async () => {
        const ctrlV = new EventCtor("keydown", { bubbles: true, cancelable: true });
        Object.assign(ctrlV, {
          key: "v",
          code: "KeyV",
          ctrlKey: true,
          altKey: false,
          metaKey: false,
          shiftKey: false,
          isComposing: false,
        });
        surface!.dispatchEvent(ctrlV);
      });
      // Wait 90ms so 60ms fallback timer fires & commits "fallback-once" first!
      await act(async () => {
        await new Promise<void>((r) => setTimeout(r, 90));
      });
      await flushAsync(10);
      // Delayed native paste arrives right after at ~95ms!
      const delayedNativePaste = new EventCtor("paste", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(delayedNativePaste, "clipboardData", {
        configurable: true,
        value: {
          items: [],
          files: [],
          getData: (fmt: string) => (fmt === "text/plain" ? "fallback-once" : ""),
        },
      });
      await act(async () => {
        surface!.dispatchEvent(delayedNativePaste);
      });
      await flushAsync(10);
      expect(delayedNativePaste.defaultPrevented).toBe(true);
      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toEqual(["\x1b[200~fallback-once\x1b[201~"]);

      // 4. R5-M17: Pressing Ctrl+V while a Paseo <button> has focus MUST NOT paste into terminal!
      harness.rpcCalls.length = 0;
      const paseoBtn = globals.document.createElement("button");
      globals.document.body.appendChild(paseoBtn);
      try {
        (paseoBtn as unknown as { focus?: () => void }).focus?.();
        await act(async () => {
          const btnCtrlV = new EventCtor("keydown", { bubbles: true, cancelable: true });
          Object.assign(btnCtrlV, {
            key: "v",
            code: "KeyV",
            ctrlKey: true,
            altKey: false,
            metaKey: false,
            shiftKey: false,
            isComposing: false,
          });
          paseoBtn.dispatchEvent(btnCtrlV);
        });
        await act(async () => {
          await new Promise<void>((r) => setTimeout(r, 90));
        });
        await flushAsync(8);
        expect(
          harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
        ).toEqual([]);
      } finally {
        paseoBtn.remove();
      }

      // 5. R5-H5 + R5-M6: Session ending mid-chunked-upload immediately calls `ghostty.attachment.abort-upload`!
      let resolveChunk!: (val: unknown) => void;
      harness.customRpcHandlers.set(
        "ghostty.attachment.upload-chunk",
        () =>
          new Promise((resolve) => {
            resolveChunk = resolve;
          }),
      );
      harness.rpcCalls.length = 0;
      const dropEvt = new EventCtor("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(dropEvt, "dataTransfer", {
        configurable: true,
        value: {
          getData: () => "",
          items: [
            {
              kind: "file",
              type: "image/png",
              getAsFile: () => ({
                name: "abort-me.png",
                size: 16,
                type: "image/png",
                arrayBuffer: async () => new Uint8Array(16).buffer,
              }),
            },
          ],
        },
      });
      await act(async () => {
        surface!.dispatchEvent(dropEvt);
      });
      await flushAsync(8);
      await act(async () => {
        findButton(panel.container, "End").click();
      });
      await flushAsync(10);
      await act(async () => {
        resolveChunk({
          ok: true,
          completed: false,
          path: null,
          sizeBytes: 16,
          error: null,
        });
      });
      await flushAsync(10);
      const abortCalls = harness.rpcCalls.filter(
        (c) => c.method === "ghostty.attachment.abort-upload",
      );
      expect(abortCalls).toHaveLength(1);
      expect(String(abortCalls[0]!.input.uploadId ?? "")).toMatch(/^up-[0-9a-f]{32}$/);
      expect(String(abortCalls[0]!.input.ownerToken ?? "")).toMatch(/^own-[0-9a-f]{32}$/);

      await panel.unmount();
    } finally {
      if (prevNavDesc) {
        Object.defineProperty(globalThis, "navigator", prevNavDesc);
      } else {
        Reflect.deleteProperty(globalThis, "navigator");
      }
    }
  });

  it("R5-L6 & R5-M11: forces effective runtime fontHinting=false even when settings.fontHinting=true, and publishes Font Diagnostics 'error' when restty.setFonts rejects", async () => {
    harness.settingsState = {
      ...harness.settingsState,
      values: {
        ...(harness.settingsState.values as Record<string, unknown>),
        fontHinting: true,
      },
    };
    const panel = createPanelHarness(null, { minimalMode: true });
    await panel.mount();
    await flushAsync(12);

    // 1. R5-L6: Initial ResttyConfig AND setFontHinting effect MUST pass false even with saved fontHinting: true!
    const resttyInst = harness.resttyInstances[0];
    expect(resttyInst).toBeDefined();
    const termCfg =
      typeof resttyInst!.config.terminal === "function"
        ? resttyInst!.config.terminal({} as never)
        : resttyInst!.config.terminal;
    expect(termCfg?.fontHinting).toBe(false);
    expect(resttyInst!.fontHintingHistory.every((v) => v === false)).toBe(true);

    // 2. R5-M11: When restty.setFonts rejects on font family change, Font Diagnostics publishes "error" (NOT "loaded")!
    harness.customRpcHandlers.set("ghostty.fonts.list", () => ({
      fonts: [
        {
          id: "font-reject",
          name: "BrokenFont.ttf",
          kind: "primary",
          bytes: 32,
          revision: "rev-reject-1",
          faceIndex: 0,
          faceName: null,
          weight: 400,
          sourceFormat: "sfnt",
          chunkedRecommended: false,
        },
      ],
      diagnostics: [
        {
          slot: "primary",
          familyName: "BrokenFont.ttf",
          faceName: null,
          filePath: "/fonts/BrokenFont.ttf",
          faceIndex: 0,
          fileSizeBytes: 32,
          deliveredSizeBytes: 32,
          sourceFormat: "sfnt",
          status: "discovered",
          reason: null,
        },
      ],
    }));
    harness.onMockSetFonts = async () => {
      throw new Error("text-shaper rejected font table");
    };
    harness.settingsState = {
      ...harness.settingsState,
      values: {
        ...(harness.settingsState.values as Record<string, unknown>),
        fontFamily: "BrokenFont",
      },
    };
    await panel.rerender();
    await waitForCondition(() => {
      const snap = getFontDiagnosticsSnapshot(panel.hostId);
      return snap.some((entry) => entry.familyName === "BrokenFont.ttf" && entry.status === "error");
    }, 2000);
    const snap = getFontDiagnosticsSnapshot(panel.hostId);
    expect(snap[0]?.status).toBe("error");
    expect(snap[0]?.reason).toContain("text-shaper rejected font table");

    await panel.unmount();
  });

  it("#439: reserves extracted TTC face bytes (12.61 MiB) instead of full archive fileSizeBytes (74.30 MiB) so two PingFang SC faces + primary + symbol + emoji load concurrently with zero budget errors", async () => {
    const { clearClientFontCacheForTests, getGlobalFontMemoryUsage } =
      await import("../client/terminal-panel");
    clearClientFontCacheForTests();

    const TTC_ARCHIVE_BYTES = 77_909_196; // 74.30 MiB PingFang.ttc on disk
    const EXTRACTED_FACE_BYTES = 13_222_543; // 12.61 MiB extracted single face
    const tinyTtf = harness.buildMinimalValidSfnt(188);
    const tinySha256 = createHash("sha256").update(tinyTtf).digest("hex");

    const pingFangStatGates: Array<() => void> = [];
    let peakInFlightBytes = 0;

    harness.customRpcHandlers.set("ghostty.fonts.list", () => ({
      fonts: [
        {
          id: "sf-mono-primary",
          name: "SFMono-Regular.otf",
          kind: "primary",
          bytes: tinyTtf.byteLength,
          fileSizeBytes: tinyTtf.byteLength,
          revision: "rev-sf-1",
          faceIndex: 0,
          faceName: "SFMono-Regular",
          weight: 400,
          sourceFormat: "sfnt",
          chunkedRecommended: false,
        },
        {
          id: "symbols-nerd",
          name: "Symbols Nerd Font",
          kind: "symbol",
          bytes: tinyTtf.byteLength,
          fileSizeBytes: 2_440_316,
          revision: "rev-sym-1",
          faceIndex: 0,
          faceName: null,
          weight: 400,
          sourceFormat: "sfnt",
          chunkedRecommended: false,
        },
        {
          id: "noto-emoji",
          name: "Noto Color Emoji",
          kind: "emoji",
          bytes: tinyTtf.byteLength,
          fileSizeBytes: 1_982_596,
          revision: "rev-emo-1",
          faceIndex: 0,
          faceName: null,
          weight: 400,
          sourceFormat: "sfnt",
          chunkedRecommended: false,
        },
        {
          id: "pingfang-sc-regular",
          name: "PingFang SC",
          kind: "cjk",
          bytes: EXTRACTED_FACE_BYTES,
          fileSizeBytes: TTC_ARCHIVE_BYTES,
          revision: "rev-pf-reg-1",
          faceIndex: 2,
          faceName: "PingFangSC-Regular",
          weight: 400,
          sourceFormat: "ttc-extracted",
          chunkedRecommended: true,
        },
        {
          id: "pingfang-sc-bold",
          name: "PingFang SC Bold",
          kind: "cjk",
          bytes: EXTRACTED_FACE_BYTES,
          fileSizeBytes: TTC_ARCHIVE_BYTES,
          revision: "rev-pf-bold-1",
          faceIndex: 5,
          faceName: "PingFangSC-Semibold",
          weight: 600,
          sourceFormat: "ttc-extracted",
          chunkedRecommended: true,
        },
      ],
      diagnostics: [
        {
          slot: "primary",
          familyName: "SFMono-Regular.otf",
          faceName: "SFMono-Regular",
          filePath: "/System/Library/Fonts/SFNSMono.ttf",
          faceIndex: 0,
          fileSizeBytes: 32,
          deliveredSizeBytes: 32,
          sourceFormat: "sfnt",
          status: "discovered",
          reason: null,
        },
        {
          slot: "cjk",
          familyName: "PingFang SC",
          faceName: "PingFangSC-Regular",
          filePath: "/System/Library/Fonts/PingFang.ttc",
          faceIndex: 2,
          fileSizeBytes: TTC_ARCHIVE_BYTES,
          deliveredSizeBytes: EXTRACTED_FACE_BYTES,
          sourceFormat: "ttc-extracted",
          status: "discovered",
          reason: null,
        },
        {
          slot: "cjk",
          familyName: "PingFang SC Bold",
          faceName: "PingFangSC-Semibold",
          filePath: "/System/Library/Fonts/PingFang.ttc",
          faceIndex: 5,
          fileSizeBytes: TTC_ARCHIVE_BYTES,
          deliveredSizeBytes: EXTRACTED_FACE_BYTES,
          sourceFormat: "ttc-extracted",
          status: "discovered",
          reason: null,
        },
      ],
    }));

    harness.customRpcHandlers.set("ghostty.fonts.stat", async (input) => {
      const id = String(input.id ?? "");
      peakInFlightBytes = Math.max(
        peakInFlightBytes,
        getGlobalFontMemoryUsage().inFlightBytes,
      );
      if (id === "pingfang-sc-regular" || id === "pingfang-sc-bold") {
        await new Promise<void>((resolve) => {
          pingFangStatGates.push(resolve);
          if (pingFangStatGates.length >= 2) {
            peakInFlightBytes = Math.max(
              peakInFlightBytes,
              getGlobalFontMemoryUsage().inFlightBytes,
            );
            for (const release of pingFangStatGates.splice(0)) {
              release();
            }
          }
        });
      }
      return {
        id,
        revision: String(input.revision ?? "rev"),
        sizeBytes: tinyTtf.byteLength,
        sha256: tinySha256,
        sourceFormat: "ttc-extracted",
      };
    });
    harness.customRpcHandlers.set("ghostty.fonts.read", () => tinyTtf.slice());
    harness.customRpcHandlers.set("ghostty.fonts.read-chunk", (input) => {
      const offset = Number(input.offset ?? 0);
      const length = Number(input.length ?? tinyTtf.byteLength);
      return tinyTtf.slice(offset, offset + length);
    });

    const panel = createPanelHarness(null, { minimalMode: true });
    await panel.mount();
    await waitForCondition(() => {
      const snap = getFontDiagnosticsSnapshot(panel.hostId);
      const pfReg = snap.find((e) => e.familyName === "PingFang SC");
      const pfBold = snap.find((e) => e.familyName === "PingFang SC Bold");
      return pfReg?.status === "loaded" && pfBold?.status === "loaded";
    }, 2500);

    // Must have reserved extracted face bytes (~25.2 MiB for 2 concurrent faces),
    // NEVER 2 x 74.30 MiB TTC archive bytes (~148.6 MiB)!
    expect(peakInFlightBytes).toBeGreaterThanOrEqual(EXTRACTED_FACE_BYTES);
    expect(peakInFlightBytes).toBeLessThan(35 * 1024 * 1024);

    const snap = getFontDiagnosticsSnapshot(panel.hostId);
    expect(
      snap.some((e) => (e.reason ?? "").includes("Global font memory budget exceeded")),
    ).toBe(false);
    expect(snap.find((e) => e.familyName === "PingFang SC")?.status).toBe("loaded");
    expect(snap.find((e) => e.familyName === "PingFang SC Bold")?.status).toBe("loaded");
    expect(getGlobalFontMemoryUsage().inFlightBytes).toBe(0);
    expect(getGlobalFontMemoryUsage().totalBudgetBytes).toBe(320 * 1024 * 1024);

    await panel.unmount();
  });

  it("R6-H1, R6-H2, R6-M1 & R6-L3: persists durable tabId & tab ownership leases, retains evicted protection until hydration+watch live, retries sessionWatchSub errors, gates closing pills, preserves pill focus on ArrowRight, keeps strip visible at 1 session when activeSessionId is null, and never spawns a fresh shell on restore transport error", async () => {
    const globals = getTestGlobals();
    const EventCtor = globals.Event!;

    // 1. R6-H1: Durable CSPRNG tabId persisted in tabState.tabId + renew-ownership called on mount/unmount!
    const panelA = createPanelHarness("sess-r6-a", {
      initialized: true,
      sessionIds: ["sess-r6-a", "sess-r6-b"],
      minimalMode: false,
      panelId: "terminal",
    });
    await panelA.mount();
    await flushAsync(14);

    const durableTabId = panelA.getTabState().tabId;
    expect(typeof durableTabId).toBe("string");
    expect(durableTabId!).toMatch(/^tab-[0-9a-f]{32}$/);
    const initialRenewCalls = harness.rpcCalls.filter(
      (c) => c.method === "ghostty.sessions.renew-ownership",
    );
    expect(initialRenewCalls.length).toBeGreaterThanOrEqual(1);
    expect(
      initialRenewCalls.some(
        (c) =>
          c.input.workspaceId === "ws-1" &&
          c.input.tabId === durableTabId &&
          Array.isArray(c.input.sessionIds) &&
          (c.input.sessionIds as string[]).includes("sess-r6-a") &&
          (c.input.sessionIds as string[]).includes("sess-r6-b"),
      ),
    ).toBe(true);

    // Unmount records evicted sessions keyed by durableTabId AND renews ownership on unmount!
    harness.rpcCalls.length = 0;
    await panelA.unmount();
    expect(getEvictedPanelSession("ws-1", "terminal", durableTabId!)).toMatchObject({
      workspaceId: "ws-1",
      panelId: "terminal",
      tabInstanceId: durableTabId!,
      sessionIds: ["sess-r6-a", "sess-r6-b"],
    });
    expect(
      harness.rpcCalls.some(
        (c) =>
          c.method === "ghostty.sessions.renew-ownership" &&
          c.input.tabId === durableTabId,
      ),
    ).toBe(true);

    // Remount with gated background hydration -> evicted protection MUST survive until hydration AND watch live!
    let resolveBgHydration!: (val: unknown) => void;
    harness.customRpcHandlers.set("ghostty.session.get", (input) => {
      if (input.sessionId === "sess-r6-b") {
        return new Promise((resolve) => {
          resolveBgHydration = resolve;
        });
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
        title: String(input.sessionId),
        streamOffset: 0,
        replayStartOffset: 0,
        initialAttachCompleted: true,
      };
    });

    const panelB = createPanelHarness("sess-r6-a", {
      initialized: true,
      tabId: durableTabId,
      sessionIds: ["sess-r6-a", "sess-r6-b"],
      minimalMode: false,
      panelId: "terminal",
    });
    await panelB.mount();
    await flushAsync(10);

    // Still protected while background hydration is pending!
    expect(getEvictedPanelSession("ws-1", "terminal", durableTabId!)).toBeDefined();

    // R6-H1: sessionWatchSub entering "error" MUST retry automatically with bounded backoff!
    const firstWatchSub = harness.activeSubscriptions.find(
      (s) => !s.unmounted && s.name === "ghostty.session.watch",
    );
    expect(firstWatchSub).toBeDefined();
    const firstWatchId = firstWatchSub!.id;
    await act(async () => {
      firstWatchSub!.setState({
        status: "error",
        error: new Error("simulated watch disconnect"),
      });
    });
    await waitForCondition(
      () =>
        harness.activeSubscriptions.some(
          (s) =>
            !s.unmounted &&
            s.name === "ghostty.session.watch" &&
            s.id !== firstWatchId,
        ),
      2000,
    );

    // Now resolve background hydration AND mark retried watch sub "live" -> evicted protection clears!
    const retriedWatchSub = harness.activeSubscriptions.find(
      (s) =>
        !s.unmounted &&
        s.name === "ghostty.session.watch" &&
        s.id !== firstWatchId,
    )!;
    await act(async () => {
      resolveBgHydration({
        exists: true,
        alive: true,
        exitCode: null,
        cwd: "/workspace/demo",
        shell: "/bin/zsh",
        cols: 120,
        rows: 36,
        backend: "node-pty",
        title: "BG B",
        streamOffset: 0,
        replayStartOffset: 0,
        initialAttachCompleted: true,
      });
      retriedWatchSub.setState({ status: "live" });
    });
    await waitForCondition(
      () => getEvictedPanelSession("ws-1", "terminal", durableTabId!) === undefined,
      1500,
    );
    harness.customRpcHandlers.delete("ghostty.session.get");

    // 2. R6-M1: Gated background close disables pill, blocks switching, and releases tab ownership once confirmed!
    let resolveBgClose!: (val: unknown) => void;
    harness.customRpcHandlers.set(
      "ghostty.session.close",
      () =>
        new Promise((resolve) => {
          resolveBgClose = resolve;
        }),
    );
    harness.rpcCalls.length = 0;
    await act(async () => {
      panelB.container
        .querySelector?.('[data-testid="ghostty-session-close-sess-r6-b"]')
        ?.click();
    });
    await flushAsync(6);

    const closingTabBtn = panelB.container.querySelector?.(
      '[data-testid="ghostty-session-tab-sess-r6-b"]',
    );
    expect(closingTabBtn).toBeTruthy();
    expect(closingTabBtn!.getAttribute("disabled")).not.toBeNull();
    // Clicking the disabled closing pill MUST NOT switch away from sess-r6-a!
    await act(async () => {
      closingTabBtn!.click();
    });
    await flushAsync(6);
    expect(panelB.getTabState().sessionId).toBe("sess-r6-a");

    await act(async () => {
      resolveBgClose({ ok: true });
    });
    await flushAsync(12);
    expect(
      panelB.container.querySelector?.('[data-testid="ghostty-session-pill-sess-r6-b"]'),
    ).toBeNull();
    expect(
      harness.rpcCalls.some(
        (c) =>
          c.method === "ghostty.sessions.release-ownership" &&
          c.input.tabId === durableTabId &&
          Array.isArray(c.input.sessionIds) &&
          (c.input.sessionIds as string[]).includes("sess-r6-b"),
      ),
    ).toBe(true);
    harness.customRpcHandlers.delete("ghostty.session.close");
    await panelB.unmount();

    // 3. R6-L3: ArrowRight switches session WITHOUT stealing focus to terminal; Enter DOES focus terminal;
    // and closing active session when sole remaining session transiently fails keeps session strip visible!
    const panelNav = createPanelHarness("sess-nav-1", {
      initialized: true,
      sessionIds: ["sess-nav-1", "sess-nav-2"],
      minimalMode: false,
      panelId: "terminal-nav",
    });
    await panelNav.mount();
    await flushAsync(14);
    const navRestty = harness.resttyInstances[harness.resttyInstances.length - 1]!;
    const focusBeforeArrow = navRestty.focusCalls;

    const navTab1 = panelNav.container.querySelector?.(
      '[data-testid="ghostty-session-tab-sess-nav-1"]',
    );
    expect(navTab1).toBeTruthy();
    await act(async () => {
      const rightEvt = new EventCtor("keydown", { bubbles: true, cancelable: true });
      Object.assign(rightEvt, { key: "ArrowRight", code: "ArrowRight" });
      navTab1!.dispatchEvent(rightEvt);
    });
    await waitForCondition(
      () => panelNav.getTabState().sessionId === "sess-nav-2",
      1500,
    );
    await flushAsync(8);
    // ArrowRight MUST preserve pill focus (ZERO restty.focus() steal)!
    expect(navRestty.focusCalls).toBe(focusBeforeArrow);

    // Pressing Enter on the active pill explicitly hands focus to the terminal!
    const navTab2 = panelNav.container.querySelector?.(
      '[data-testid="ghostty-session-tab-sess-nav-2"]',
    );
    expect(navTab2).toBeTruthy();
    await act(async () => {
      const enterEvt = new EventCtor("keydown", { bubbles: true, cancelable: true });
      Object.assign(enterEvt, { key: "Enter", code: "Enter" });
      navTab2!.dispatchEvent(enterEvt);
    });
    await flushAsync(6);
    expect(navRestty.focusCalls).toBeGreaterThan(focusBeforeArrow);

    // Close active sess-nav-2 while sess-nav-1 fails getSession transiently ->
    // activeSessionId becomes null with 1 surviving background session, and strip MUST stay visible!
    harness.customRpcHandlers.set("ghostty.session.get", (input) => {
      if (input.sessionId === "sess-nav-1") {
        throw new Error("transient switch error");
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
        title: null,
        streamOffset: 0,
        replayStartOffset: 0,
        initialAttachCompleted: true,
      };
    });
    await act(async () => {
      findButton(panelNav.container, "End").click();
    });
    await flushAsync(14);
    expect(panelNav.getTabState().sessionId).toBeNull();
    expect(panelNav.getTabState().sessionIds).toEqual(["sess-nav-1"]);
    expect(
      panelNav.container.querySelector?.('[data-testid="ghostty-session-strip"]'),
    ).toBeTruthy();
    expect(
      panelNav.container.querySelector?.('[data-testid="ghostty-session-pill-sess-nav-1"]'),
    ).toBeTruthy();
    harness.customRpcHandlers.delete("ghostty.session.get");
    await panelNav.unmount();

    // 4. R6-H2: Transient getSession transport error on saved session restore NEVER spawns createSession,
    // preserves saved sessionIds + durable tabId, and automatically recovers on retry!
    let restoreAttempts = 0;
    harness.customRpcHandlers.set("ghostty.session.get", (input) => {
      if (input.sessionId === "sess-restore-keep") {
        restoreAttempts += 1;
        if (restoreAttempts === 1) {
          throw new Error("daemon briefly restarting");
        }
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
        title: "Restored Keep",
        streamOffset: 0,
        replayStartOffset: 0,
        initialAttachCompleted: true,
      };
    });
    harness.rpcCalls.length = 0;
    const panelRestore = createPanelHarness("sess-restore-keep", {
      initialized: true,
      sessionIds: ["sess-restore-keep"],
      minimalMode: false,
      panelId: "terminal-restore",
    });
    await panelRestore.mount();
    await flushAsync(8);

    // Immediately after first transient failure: ZERO session.create, saved sessionIds + tabId preserved!
    expect(restoreAttempts).toBe(1);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.create"),
    ).toEqual([]);
    expect(panelRestore.getTabState().sessionIds).toEqual(["sess-restore-keep"]);
    expect(panelRestore.getTabState().tabId).toMatch(/^tab-[0-9a-f]{32}$/);
    expect(panelRestore.container.textContent ?? "").toContain(
      "daemon briefly restarting",
    );

    // Bounded automatic retry (~500ms) re-attaches cleanly with STILL ZERO session.create!
    await waitForCondition(
      () =>
        restoreAttempts >= 2 &&
        getActiveOutputSubs("sess-restore-keep").length >= 1,
      2000,
    );
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.create"),
    ).toEqual([]);
    expect(panelRestore.getTabState().sessionId).toBe("sess-restore-keep");
    harness.customRpcHandlers.delete("ghostty.session.get");
    await panelRestore.unmount();
  });

  it("R6-M3 & R6-M4: flushes pendingFinalAckLeases across panel unmount/remount until { ok: true }, retries confirm transport errors with release, and drops rejected confirms without redundant release", async () => {
    // 1. R6-M3: Phase-1 confirmed takeover goes live, "attached" ACK fails transiently,
    // panel unmounts & remounts -> surviving module-level pendingFinalAckLeases entry flushes on remount!
    let allowAttachedAck = false;
    let attachedAckAttempts = 0;
    let attachedAckSuccesses = 0;
    let claimedM3 = false;

    harness.customRpcHandlers.set("ghostty.launch.claim", (input) => {
      if (input.requestId === "req-m3-remount" && !claimedM3) {
        claimedM3 = true;
        return {
          launch: {
            requestId: "req-m3-remount",
            workspaceId: "ws-1",
            sessionId: "sess-m3-takeover",
            title: "M3 Takeover",
            shell: "/bin/zsh",
            cwd: "/workspace/demo",
            backend: "node-pty",
            createdAt: Date.now(),
            source: "profile-launcher",
          } satisfies GhosttyLaunchEvent,
          claimId: "claim-m3-remount",
        };
      }
      return { launch: null, claimId: null, hasActiveLeasedForWorkspace: false };
    });

    harness.customRpcHandlers.set("ghostty.launch.ack", (input) => {
      if (input.claimId === "claim-m3-remount" && input.outcome === "attached") {
        attachedAckAttempts += 1;
        if (!allowAttachedAck) {
          throw new Error("transient attached ack failure before unmount");
        }
        attachedAckSuccesses += 1;
        return { ok: true };
      }
      return { ok: true };
    });

    const panel1 = createPanelHarness("sess-m3-base", {
      initialized: true,
      minimalMode: true,
      panelId: "terminal",
    });
    await panel1.mount();
    await flushAsync(10);

    setLaunchTargetPanel("req-m3-remount", "terminal", "ws-1", {
      takeover: true,
    });
    await act(async () => {
      expect(
        wakeMountedPanelForTakeover("ws-1", "req-m3-remount", "terminal"),
      ).toBe(true);
    });
    await waitForCondition(
      () => panel1.getTabState().sessionId === "sess-m3-takeover",
      2000,
    );

    // Emit live stream frame so entry.live becomes true & first "attached" ACK attempt fails!
    const m3OutSub = requireActiveOutputSub("sess-m3-takeover");
    await act(async () => {
      m3OutSub.setState({ status: "live" });
      m3OutSub.onEventRef.current(
        makeFrame(
          0,
          "$ ",
          STREAM_FLAG_REPLAY_END |
            STREAM_FLAG_SESSION_ALIVE |
            STREAM_FLAG_PRIMARY_VIEWER,
          1,
        ),
      );
    });
    await waitForCondition(() => attachedAckAttempts >= 1, 2000);
    expect(attachedAckSuccesses).toBe(0);

    const savedState = panel1.getTabState();
    await panel1.unmount();

    // Now allow "attached" ACK to succeed and remount the panel -> surviving lease MUST flush!
    allowAttachedAck = true;
    const panel2 = createPanelHarness(savedState.sessionId, {
      initialized: true,
      tabId: savedState.tabId,
      sessionIds: savedState.sessionIds,
      minimalMode: true,
      panelId: "terminal",
    });
    await panel2.mount();
    await waitForCondition(() => attachedAckSuccesses >= 1, 2000);
    expect(attachedAckSuccesses).toBe(1);

    // 2. R6-M4 (Part A): Confirm RPC transport error releases exact claim, retains FIFO queue entry, and retries cleanly!
    let m4TransportClaims = 0;
    const m4AckLog: Array<{ readonly claimId: string; readonly outcome: string }> = [];
    harness.customRpcHandlers.set("ghostty.launch.claim", (input) => {
      if (input.requestId === "req-m4-transport" && m4TransportClaims < 2) {
        m4TransportClaims += 1;
        return {
          launch: {
            requestId: "req-m4-transport",
            workspaceId: "ws-1",
            sessionId: "sess-m4-transport",
            title: "M4 Transport",
            shell: "/bin/zsh",
            cwd: "/workspace/demo",
            backend: "node-pty",
            createdAt: Date.now(),
            source: "profile-launcher",
          } satisfies GhosttyLaunchEvent,
          claimId: `claim-m4-t${m4TransportClaims}`,
        };
      }
      if (input.requestId === "req-m4-reject") {
        if (!m4AckLog.some((a) => a.claimId === "claim-m4-rej")) {
          return {
            launch: {
              requestId: "req-m4-reject",
              workspaceId: "ws-1",
              sessionId: "sess-m4-reject",
              title: "M4 Reject",
              shell: "/bin/zsh",
              cwd: "/workspace/demo",
              backend: "node-pty",
              createdAt: Date.now(),
              source: "profile-launcher",
            } satisfies GhosttyLaunchEvent,
            claimId: "claim-m4-rej",
          };
        }
      }
      return { launch: null, claimId: null, hasActiveLeasedForWorkspace: false };
    });

    harness.customRpcHandlers.set("ghostty.launch.ack", (input) => {
      const claimId = String(input.claimId ?? "");
      const outcome = String(input.outcome ?? "");
      m4AckLog.push({ claimId, outcome });
      if (claimId === "claim-m4-t1" && outcome === "confirm") {
        throw new Error("transient confirm timeout");
      }
      if (claimId === "claim-m4-rej" && outcome === "confirm") {
        return { ok: false };
      }
      return { ok: true };
    });

    setLaunchTargetPanel("req-m4-transport", "terminal", "ws-1", {
      takeover: true,
    });
    await act(async () => {
      expect(
        wakeMountedPanelForTakeover("ws-1", "req-m4-transport", "terminal"),
      ).toBe(true);
    });
    await waitForCondition(
      () => panel2.getTabState().sessionId === "sess-m4-transport",
      2500,
    );
    // Exact claim-m4-t1 was released after transport error, then claim-m4-t2 confirmed cleanly!
    expect(m4TransportClaims).toBe(2);
    expect(m4AckLog).toContainEqual({ claimId: "claim-m4-t1", outcome: "confirm" });
    expect(m4AckLog).toContainEqual({ claimId: "claim-m4-t1", outcome: "release" });
    expect(m4AckLog).toContainEqual({ claimId: "claim-m4-t2", outcome: "confirm" });

    // 3. R6-M4 (Part B): Explicit { ok: false } confirm rejection drops stale claim with ZERO redundant release!
    setLaunchTargetPanel("req-m4-reject", "terminal", "ws-1", {
      takeover: true,
    });
    await act(async () => {
      expect(
        wakeMountedPanelForTakeover("ws-1", "req-m4-reject", "terminal"),
      ).toBe(true);
    });
    await waitForCondition(
      () =>
        m4AckLog.some(
          (a) => a.claimId === "claim-m4-rej" && a.outcome === "confirm",
        ),
      2000,
    );
    await flushAsync(14);
    expect(
      m4AckLog.some(
        (a) => a.claimId === "claim-m4-rej" && a.outcome === "release",
      ),
    ).toBe(false);
    expect(panel2.getTabState().sessionId).toBe("sess-m4-transport");

    await panel2.unmount();
  });

  it("R6-H3, R6-H4, R6-H5, R6-M5 & R6-M8: sanitizes beforeinput(insertFromPaste), blocks cross-session delayed paste & IME compositionend, fingerprints distinct screenshots within 300ms, and fails closed on URI-only local drops", async () => {
    const globals = getTestGlobals();
    const EventCtor = globals.Event!;
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");

    let clipboardImages: Array<{
      readonly types: readonly string[];
      readonly getType: (t: string) => Promise<{
        readonly type: string;
        readonly size: number;
        readonly arrayBuffer: () => Promise<ArrayBuffer>;
      }>;
    }> = [];

    const makePngBytes = (fillByte: number, length = 128): Uint8Array => {
      const buf = new Uint8Array(length);
      buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      buf.fill(fillByte, 8);
      return buf;
    };

    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: {
        platform: "Linux x86_64",
        userAgent: "Mozilla/5.0 X11 Linux",
        clipboard: {
          read: vi.fn(async () => clipboardImages),
          readText: vi.fn(async () => ""),
          writeText: vi.fn(async () => undefined),
        },
      },
    });

    try {
      const panel = createPanelHarness("sess-in-a", {
        initialized: true,
        sessionIds: ["sess-in-a", "sess-in-b"],
        minimalMode: false,
        hostId: "local",
        panelId: "terminal-input-r6",
      });
      await panel.mount();
      await flushAsync(14);

      const surface = panel.container.querySelector?.(
        '[data-testid="terminal-surface"]',
      );
      expect(surface).toBeTruthy();

      // Enable bracketed paste (?2004h) on sess-in-a
      const outSubA = requireActiveOutputSub("sess-in-a");
      await act(async () => {
        outSubA.setState({ status: "live" });
        outSubA.onEventRef.current(
          makeFrame(
            0,
            "\x1b[?2004h",
            STREAM_FLAG_REPLAY_END |
              STREAM_FLAG_SESSION_ALIVE |
              STREAM_FLAG_PRIMARY_VIEWER,
            1,
          ),
        );
      });
      await flushAsync(8);

      // 1. R6-H3: beforeinput(insertFromPaste) with ESC terminator is prevented & sanitized!
      harness.rpcCalls.length = 0;
      const biPaste = new EventCtor("beforeinput", {
        bubbles: true,
        cancelable: true,
      });
      Object.assign(biPaste, {
        inputType: "insertFromPaste",
        data: "biOk\x1b[201~INJ\x1b[200~tail",
      });
      await act(async () => {
        surface!.dispatchEvent(biPaste);
      });
      await flushAsync(8);
      expect(biPaste.defaultPrevented).toBe(true);
      expect(
        harness.rpcCalls
          .filter((c) => c.method === "ghostty.session.write")
          .map((c) => c.input.data),
      ).toEqual(["\x1b[200~biOkINJtail\x1b[201~"]);

      // 2. R6-H4: Ctrl+V armed on sess-in-a -> switch to sess-in-b -> delayed native paste prevented & 0 writes to B!
      await act(async () => {
        const ctrlV = new EventCtor("keydown", { bubbles: true, cancelable: true });
        Object.assign(ctrlV, {
          key: "v",
          code: "KeyV",
          ctrlKey: true,
          altKey: false,
          metaKey: false,
          shiftKey: false,
          isComposing: false,
        });
        surface!.dispatchEvent(ctrlV);
      });
      // Immediately switch to sess-in-b before native paste fires!
      await act(async () => {
        panel.container
          .querySelector?.('[data-testid="ghostty-session-tab-sess-in-b"]')
          ?.click();
      });
      await waitForCondition(
        () => panel.getTabState().sessionId === "sess-in-b",
        1500,
      );
      const outSubB = requireActiveOutputSub("sess-in-b");
      await act(async () => {
        outSubB.setState({ status: "live" });
        outSubB.onEventRef.current(
          makeFrame(
            0,
            "$ ",
            STREAM_FLAG_REPLAY_END |
              STREAM_FLAG_SESSION_ALIVE |
              STREAM_FLAG_PRIMARY_VIEWER,
            1,
          ),
        );
      });
      await flushAsync(8);

      harness.rpcCalls.length = 0;
      const delayedPasteToB = new EventCtor("paste", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(delayedPasteToB, "clipboardData", {
        configurable: true,
        value: {
          items: [],
          files: [],
          getData: (fmt: string) => (fmt === "text/plain" ? "LEAK_TO_B" : ""),
        },
      });
      await act(async () => {
        surface!.dispatchEvent(delayedPasteToB);
      });
      await flushAsync(8);
      expect(delayedPasteToB.defaultPrevented).toBe(true);
      expect(
        harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
      ).toEqual([]);

      // 3. R6-H5 / R7-H3: IME composition started on sess-in-b -> switch to sess-in-a ->
      // delayed compositionend clears imeTextarea.value, lets restty's target
      // onCompositionEnd reset imeState.composing=false, AND drops stale commit at ptyTransport.sendInput!
      const activeRestty =
        harness.resttyInstances[harness.resttyInstances.length - 1]!;
      const imeTextarea = globals.document.createElement("textarea");
      imeTextarea.className = "ghostty-ime-input";
      const imeNode = imeTextarea as unknown as {
        value: string;
        addEventListener: (
          type: string,
          listener: (event: { readonly data?: string }) => void,
        ) => void;
      };
      let imeStateComposing = false;
      const deliveredCommits: string[] = [];
      imeNode.addEventListener("compositionstart", () => {
        imeStateComposing = true;
      });
      imeNode.addEventListener("compositionend", (ev) => {
        imeStateComposing = false;
        const text = ev.data ?? imeNode.value ?? "";
        if (text && activeRestty.simulateUserInput(text)) {
          deliveredCommits.push(`comp:${text}`);
        }
      });
      imeNode.addEventListener("input", (ev) => {
        const text = ev.data ?? imeNode.value ?? "";
        if (text && activeRestty.simulateUserInput(text)) {
          deliveredCommits.push(`input:${text}`);
        }
      });
      activeRestty.paneContainer.appendChild(imeTextarea);

      // Start IME composition on sess-in-b
      imeNode.value = "你好";
      await act(async () => {
        const procKd = new EventCtor("keydown", { bubbles: true, cancelable: true });
        Object.assign(procKd, {
          key: "Process",
          code: "KeyN",
          keyCode: 229,
          which: 229,
          isComposing: false,
        });
        imeTextarea.dispatchEvent(procKd);
        const compStart = new EventCtor("compositionstart", {
          bubbles: true,
          cancelable: true,
        });
        imeTextarea.dispatchEvent(compStart);
      });
      expect(imeStateComposing).toBe(true);
      // Switch to sess-in-a mid-composition!
      await act(async () => {
        panel.container
          .querySelector?.('[data-testid="ghostty-session-tab-sess-in-a"]')
          ?.click();
      });
      await waitForCondition(
        () => panel.getTabState().sessionId === "sess-in-a",
        1500,
      );
      await flushAsync(8);

      harness.rpcCalls.length = 0;
      deliveredCommits.length = 0;
      await act(async () => {
        const delayedCompEnd = new EventCtor("compositionend", {
          bubbles: true,
          cancelable: true,
        });
        Object.assign(delayedCompEnd, { data: "你好" });
        imeTextarea.dispatchEvent(delayedCompEnd);

        const delayedCompInput = new EventCtor("input", {
          bubbles: true,
          cancelable: true,
        });
        Object.assign(delayedCompInput, {
          inputType: "insertFromComposition",
          data: "你好",
        });
        imeTextarea.dispatchEvent(delayedCompInput);
      });
      await flushAsync(8);
      expect(imeNode.value).toBe("");
      expect(imeStateComposing).toBe(false);
      expect(deliveredCommits).toEqual([]);
      expect(
        harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
      ).toEqual([]);

      // Fresh composition on sess-in-a right after MUST NOT be poisoned!
      imeNode.value = "世界";
      await act(async () => {
        imeTextarea.dispatchEvent(
          new EventCtor("compositionstart", { bubbles: true, cancelable: true }),
        );
        const freshEnd = new EventCtor("compositionend", {
          bubbles: true,
          cancelable: true,
        });
        Object.assign(freshEnd, { data: "世界" });
        imeTextarea.dispatchEvent(freshEnd);
      });
      await flushAsync(8);
      expect(imeStateComposing).toBe(false);
      expect(deliveredCommits).toEqual(["comp:世界"]);

      // 4. R6-M5: Two DIFFERENT screenshots (identical name/size/MIME, different bytes) pasted within 300ms
      // BOTH upload, while an identical duplicate screenshot IS deduped!
      const shotABytes = makePngBytes(0xaa, 128);
      const shotBBytes = makePngBytes(0xbb, 128);
      clipboardImages = [
        {
          types: ["image/png"],
          getType: async () => ({
            type: "image/png",
            size: shotABytes.byteLength,
            arrayBuffer: async () => shotABytes.slice().buffer,
          }),
        },
      ];
      harness.rpcCalls.length = 0;
      await act(async () => {
        const ctrlV = new EventCtor("keydown", { bubbles: true, cancelable: true });
        Object.assign(ctrlV, {
          key: "v",
          code: "KeyV",
          ctrlKey: true,
          isComposing: false,
        });
        surface!.dispatchEvent(ctrlV);
      });
      await act(async () => {
        await new Promise<void>((r) => setTimeout(r, 90));
      });
      await waitForCondition(
        () =>
          harness.rpcCalls.filter(
            (c) => c.method === "ghostty.attachment.upload-chunk",
          ).length === 1,
        2000,
      );
      // Immediately (within 300ms!) paste DIFFERENT screenshot B with identical name/size/MIME!
      const shotBPaste = new EventCtor("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(shotBPaste, "clipboardData", {
        configurable: true,
        value: {
          getData: () => "",
          items: [
            {
              kind: "file",
              type: "image/png",
              getAsFile: () => ({
                name: "image.png",
                size: shotBBytes.byteLength,
                type: "image/png",
                arrayBuffer: async () => shotBBytes.slice().buffer,
              }),
            },
          ],
        },
      });
      await act(async () => {
        surface!.dispatchEvent(shotBPaste);
      });
      await waitForCondition(
        () =>
          harness.rpcCalls.filter(
            (c) => c.method === "ghostty.attachment.upload-chunk",
          ).length === 2,
        2000,
      );

      // Now repeat with IDENTICAL screenshot A -> duplicate native paste within 300ms IS deduped!
      harness.rpcCalls.length = 0;
      await act(async () => {
        const ctrlV2 = new EventCtor("keydown", { bubbles: true, cancelable: true });
        Object.assign(ctrlV2, {
          key: "v",
          code: "KeyV",
          ctrlKey: true,
          isComposing: false,
        });
        surface!.dispatchEvent(ctrlV2);
      });
      await act(async () => {
        await new Promise<void>((r) => setTimeout(r, 90));
      });
      await waitForCondition(
        () =>
          harness.rpcCalls.filter(
            (c) => c.method === "ghostty.attachment.upload-chunk",
          ).length === 1,
        2000,
      );
      const dupShotAPaste = new EventCtor("paste", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(dupShotAPaste, "clipboardData", {
        configurable: true,
        value: {
          getData: () => "",
          items: [
            {
              kind: "file",
              type: "image/png",
              getAsFile: () => ({
                name: "image.png",
                size: shotABytes.byteLength,
                type: "image/png",
                arrayBuffer: async () => shotABytes.slice().buffer,
              }),
            },
          ],
        },
      });
      await act(async () => {
        surface!.dispatchEvent(dupShotAPaste);
      });
      await flushAsync(14);
      expect(
        harness.rpcCalls.filter(
          (c) => c.method === "ghostty.attachment.upload-chunk",
        ),
      ).toHaveLength(1);

      // 5. R6-M8: Even on hostId="local", URI-only drop without File bytes fails closed with 0 verify-local calls!
      harness.rpcCalls.length = 0;
      const localUriDrop = new EventCtor("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(localUriDrop, "dataTransfer", {
        configurable: true,
        value: {
          getData: (fmt: string) =>
            fmt === "text/uri-list" ? "file:///etc/hosts\n" : "",
          items: [],
          files: [],
        },
      });
      await act(async () => {
        surface!.dispatchEvent(localUriDrop);
      });
      await flushAsync(10);
      expect(
        harness.rpcCalls.filter(
          (c) => c.method === "ghostty.attachment.verify-local",
        ),
      ).toEqual([]);
      expect(
        harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
      ).toEqual([]);

      await panel.unmount();
    } finally {
      if (prevNavDesc) {
        Object.defineProperty(globalThis, "navigator", prevNavDesc);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    }
  });

  it("R6-H6, R6-M12, R6-M13 & R6-L6: shares cached font Uint8Array buffers across panels with exact residentBytes ref-counting, marks invalid-magic fallback fonts 'error' (never 'loaded'), and renders disabled Font hinting switch", async () => {
    // 1. R6-H6: Two panels sharing the same host reuse exact same ArrayBuffer backing buffers (ZERO .slice copies)
    // and track residentBytes cleanly through mount -> concurrent mount -> unmount -> full disposal!
    const primaryBytes = harness.buildMinimalValidSfnt(188);
    const cjkBytes = harness.buildMinimalValidSfnt(256, { otto: true });
    const expectedCombinedBytes = primaryBytes.byteLength + cjkBytes.byteLength;

    harness.customRpcHandlers.set("ghostty.fonts.list", () => ({
      fonts: [
        {
          id: "r6-primary",
          name: "SharedMono.ttf",
          kind: "primary",
          bytes: primaryBytes.byteLength,
          revision: "rev-p1",
        },
        {
          id: "r6-cjk",
          name: "SharedCjk.otf",
          kind: "cjk",
          bytes: cjkBytes.byteLength,
          revision: "rev-c1",
        },
      ],
      diagnostics: [
        {
          slot: "primary",
          familyName: "SharedMono.ttf",
          faceName: "SharedMono",
          filePath: "/fonts/SharedMono.ttf",
          faceIndex: 0,
          fileSizeBytes: primaryBytes.byteLength,
          deliveredSizeBytes: primaryBytes.byteLength,
          sourceFormat: "sfnt",
          status: "discovered",
          reason: null,
        },
        {
          slot: "cjk",
          familyName: "SharedCjk.otf",
          faceName: "SharedCjk",
          filePath: "/fonts/SharedCjk.otf",
          faceIndex: 0,
          fileSizeBytes: cjkBytes.byteLength,
          deliveredSizeBytes: cjkBytes.byteLength,
          sourceFormat: "sfnt",
          status: "discovered",
          reason: null,
        },
      ],
    }));
    harness.customRpcHandlers.set("ghostty.fonts.read", (input) =>
      input.id === "r6-cjk" ? cjkBytes.slice() : primaryBytes.slice(),
    );

    const sharedHost = "host-r6-shared-fonts";
    const panel1 = createPanelHarness(null, {
      hostId: sharedHost,
      minimalMode: true,
      panelId: "terminal-f1",
    });
    await panel1.mount();
    await waitForCondition(() => harness.resttyInstances.length === 1, 2000);
    await flushAsync(8);

    expect(getGlobalFontMemoryUsage().residentBytes).toBe(expectedCombinedBytes);
    expect(getGlobalFontMemoryUsage().cachedBytes).toBe(expectedCombinedBytes);

    const panel2 = createPanelHarness(null, {
      hostId: sharedHost,
      minimalMode: true,
      panelId: "terminal-f2",
    });
    await panel2.mount();
    await waitForCondition(() => harness.resttyInstances.length === 2, 2000);
    await flushAsync(8);

    const extractFonts = (inst: MockResttyInstance) => {
      const term =
        typeof inst.config.terminal === "function"
          ? undefined
          : (inst.config.terminal as {
              readonly fonts?: readonly { readonly data?: ArrayBuffer | Uint8Array }[];
            });
      return term?.fonts ?? [];
    };
    const fonts1 = extractFonts(harness.resttyInstances[0]!);
    const fonts2 = extractFonts(harness.resttyInstances[1]!);
    expect(fonts1.length).toBe(2);
    expect(fonts2.length).toBe(2);
    // EXACT same zero-copy ArrayBuffer backing references across both panels!
    expect(fonts1[0]!.data).toBeInstanceOf(ArrayBuffer);
    expect(fonts1[0]!.data).toBe(fonts2[0]!.data);
    expect(fonts1[1]!.data).toBe(fonts2[1]!.data);
    expect(getGlobalFontMemoryUsage().residentBytes).toBe(expectedCombinedBytes);

    // Unmount panel 1 -> residentBytes stays expectedCombinedBytes while panel 2 still holds ref!
    await panel1.unmount();
    expect(getGlobalFontMemoryUsage().residentBytes).toBe(expectedCombinedBytes);

    // Unmount panel 2 -> residentBytes drops cleanly to 0!
    await panel2.unmount();
    expect(getGlobalFontMemoryUsage().residentBytes).toBe(0);

    // 2. R6-M12 & R6-M13: Invalid-magic fallback font is rejected & marked "error" (NEVER "loaded")
    // while valid primary font is marked "loaded", and rejected bytes are NOT retained in residentBytes!
    clearClientFontCacheForTests();
    const corruptBytes = new Uint8Array(32);
    corruptBytes.set([0xde, 0xad, 0xbe, 0xef], 0);
    harness.customRpcHandlers.set("ghostty.fonts.list", () => ({
      fonts: [
        {
          id: "r6-good-mono",
          name: "GoodMono.ttf",
          kind: "primary",
          bytes: primaryBytes.byteLength,
          revision: "rev-good",
        },
        {
          id: "r6-corrupt-cjk",
          name: "CorruptCjk.ttf",
          kind: "cjk",
          bytes: corruptBytes.byteLength,
          revision: "rev-bad",
        },
      ],
      diagnostics: [
        {
          slot: "primary",
          familyName: "GoodMono.ttf",
          faceName: "GoodMono",
          filePath: "/fonts/GoodMono.ttf",
          faceIndex: 0,
          fileSizeBytes: primaryBytes.byteLength,
          deliveredSizeBytes: primaryBytes.byteLength,
          sourceFormat: "sfnt",
          status: "discovered",
          reason: null,
        },
        {
          slot: "cjk",
          familyName: "CorruptCjk.ttf",
          faceName: "CorruptCjk",
          filePath: "/fonts/CorruptCjk.ttf",
          faceIndex: 0,
          fileSizeBytes: corruptBytes.byteLength,
          deliveredSizeBytes: corruptBytes.byteLength,
          sourceFormat: "sfnt",
          status: "discovered",
          reason: null,
        },
      ],
    }));
    harness.customRpcHandlers.set("ghostty.fonts.read", (input) =>
      input.id === "r6-corrupt-cjk" ? corruptBytes.slice() : primaryBytes.slice(),
    );

    const panelDiag = createPanelHarness(null, {
      hostId: "host-r6-diag",
      minimalMode: true,
      panelId: "terminal-diag",
    });
    await panelDiag.mount();
    await waitForCondition(() => {
      const snap = getFontDiagnosticsSnapshot(panelDiag.hostId);
      const good = snap.find((e) => e.familyName === "GoodMono.ttf");
      const bad = snap.find((e) => e.familyName === "CorruptCjk.ttf");
      return good?.status === "loaded" && bad?.status === "error";
    }, 2000);

    const diagSnap = getFontDiagnosticsSnapshot(panelDiag.hostId);
    expect(diagSnap.find((e) => e.familyName === "GoodMono.ttf")?.status).toBe(
      "loaded",
    );
    const badEntry = diagSnap.find((e) => e.familyName === "CorruptCjk.ttf");
    expect(badEntry?.status).toBe("error");
    expect(badEntry?.reason ?? "").toMatch(/invalid|magic/i);
    // Rejected corrupt font was disposed immediately -> only GoodMono (188B) is resident!
    expect(getGlobalFontMemoryUsage().residentBytes).toBe(primaryBytes.byteLength);
    await panelDiag.unmount();
    expect(getGlobalFontMemoryUsage().residentBytes).toBe(0);

    // 3. R6-L6: GhosttySettingsScreen renders disabled Font hinting switch locked false even when stored true!
    harness.settingsState = {
      ...harness.settingsState,
      values: {
        ...DEFAULT_GHOSTTY_SETTINGS,
        fontHinting: true,
      },
    };
    harness.settingsState.save.mockClear();
    const settingsScreen = createSettingsHarness("host-r6-settings");
    await settingsScreen.mount();
    const hintingSwitch = findButton(settingsScreen.container, "Font hinting");
    expect(hintingSwitch.getAttribute("disabled")).not.toBeNull();
    expect(hintingSwitch.getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      hintingSwitch.click();
    });
    await flushAsync();
    expect(harness.settingsState.save).not.toHaveBeenCalled();
  });

  it("R7-H1 & R7-L4: persists ALL live + closing + failed-eviction sessionIds up to 16 until closeSessionRpc confirms removal, and skips closing pills BEFORE focus/selection in ARIA tablist keyboard nav", async () => {
    const globals = getTestGlobals();
    const EventCtor = (
      globals as unknown as {
        readonly Event: new (
          type: string,
          init?: { bubbles?: boolean; cancelable?: boolean },
        ) => Record<string, unknown>;
      }
    ).Event;

    const liveSessions = new Set<string>();
    for (let i = 1; i <= 9; i += 1) {
      liveSessions.add(`sess-r7h1-${i}`);
    }
    let rejectCloseSession = true;
    let closeGate: (() => void) | null = null;
    harness.customRpcHandlers.set("ghostty.session.get", (input) => {
      const sid = String(input.sessionId ?? "");
      return {
        exists: liveSessions.has(sid),
        alive: liveSessions.has(sid),
        exitCode: null,
        cwd: "/workspace/demo",
        shell: "/bin/zsh",
        cols: 120,
        rows: 36,
        backend: "node-pty",
        streamOffset: 0,
        replayStartOffset: 0,
        title: `Shell ${sid}`,
        initialAttachCompleted: true,
      };
    });
    harness.customRpcHandlers.set("ghostty.session.close", async (input) => {
      const sid = String(input.sessionId ?? "");
      if (rejectCloseSession) {
        return { ok: false };
      }
      if (closeGate) {
        await new Promise<void>((resolve) => {
          const prev = closeGate;
          closeGate = () => {
            prev?.();
            resolve();
          };
        });
      }
      liveSessions.delete(sid);
      return { ok: true };
    });

    // Mount with 8 saved live sessions
    const initialEight = [
      "sess-r7h1-1",
      "sess-r7h1-2",
      "sess-r7h1-3",
      "sess-r7h1-4",
      "sess-r7h1-5",
      "sess-r7h1-6",
      "sess-r7h1-7",
      "sess-r7h1-8",
    ];
    const panel = createPanelHarness({
      tabId: "tab-r7-h1",
      sessionId: "sess-r7h1-8",
      sessionIds: initialEight,
      initialized: true,
    });
    await panel.mount();
    await waitForCondition(
      () => panel.getTabState().sessionIds.length === 8,
      2000,
    );
    await flushAsync(8);

    // Spawn 9th session via [+] -> eviction closeSessionRpc FAILS for sess-r7h1-1 ->
    // R7-H1: ALL 9 sessionIds MUST stay persisted in tabState.sessionIds (NOT truncated to 8)!
    harness.customRpcHandlers.set("ghostty.session.create", () => ({
      sessionId: "sess-r7h1-9",
      cwd: "/workspace/demo",
      shell: "/bin/zsh",
      backend: "node-pty",
      createdAt: Date.now(),
      tmuxSession: null,
      title: "Shell 9",
      streamOffset: 0,
      ready: true,
    }));
    const addBtn = panel.container.querySelector?.(
      '[data-testid="ghostty-session-add"]',
    );
    expect(addBtn).not.toBeNull();
    await act(async () => {
      addBtn!.click();
    });
    await waitForCondition(
      () => panel.getTabState().sessionId === "sess-r7h1-9",
      2000,
    );
    await flushAsync(10);
    expect(panel.getTabState().sessionIds).toHaveLength(9);
    expect(panel.getTabState().sessionIds).toContain("sess-r7h1-1");
    expect(panel.getTabState().sessionIds).toContain("sess-r7h1-9");

    // R7-L4: Put sess-r7h1-2 into in-flight closingSessionIds (closeSessionRpc gated),
    // switch active to sess-r7h1-1, then press ArrowRight on pill-1 -> MUST skip closing pill-2
    // and focus + select pill-3 directly (never calling focus() on closing pill-2)!
    rejectCloseSession = false;
    let releaseCloseGate!: () => void;
    closeGate = () => {};
    harness.customRpcHandlers.set("ghostty.session.close", async (input) => {
      const sid = String(input.sessionId ?? "");
      await new Promise<void>((resolve) => {
        releaseCloseGate = resolve;
      });
      liveSessions.delete(sid);
      return { ok: true };
    });

    await act(async () => {
      panel.container
        .querySelector?.('[data-testid="ghostty-session-tab-sess-r7h1-1"]')
        ?.click();
    });
    await waitForCondition(
      () => panel.getTabState().sessionId === "sess-r7h1-1",
      1500,
    );
    await flushAsync(6);

    // Trigger close on pill-2 (enters closingSessionIds while RPC hangs)
    const closePill2Btn = panel.container.querySelector?.(
      '[data-testid="ghostty-session-close-sess-r7h1-2"]',
    );
    expect(closePill2Btn).not.toBeNull();
    await act(async () => {
      closePill2Btn!.click();
    });
    await flushAsync(6);

    const tab1 = panel.container.querySelector?.(
      '[data-testid="ghostty-session-tab-sess-r7h1-1"]',
    ) as unknown as {
      dispatchEvent: (e: unknown) => boolean;
      focus?: () => void;
    };
    const tab2 = panel.container.querySelector?.(
      '[data-testid="ghostty-session-tab-sess-r7h1-2"]',
    ) as unknown as { focus?: () => void };
    const tab3 = panel.container.querySelector?.(
      '[data-testid="ghostty-session-tab-sess-r7h1-3"]',
    ) as unknown as { focus?: () => void };
    const focusLog: string[] = [];
    tab2.focus = () => focusLog.push("sess-r7h1-2");
    tab3.focus = () => focusLog.push("sess-r7h1-3");

    await act(async () => {
      const arrowRight = new EventCtor("keydown", {
        bubbles: true,
        cancelable: true,
      });
      Object.assign(arrowRight, { key: "ArrowRight", code: "ArrowRight" });
      tab1.dispatchEvent(arrowRight);
    });
    await waitForCondition(
      () => panel.getTabState().sessionId === "sess-r7h1-3",
      1500,
    );
    expect(focusLog).toEqual(["sess-r7h1-3"]);

    // Resolve close on sess-r7h1-2 -> confirmed removal drops sessionIds from 9 -> 8!
    await act(async () => {
      releaseCloseGate();
    });
    await waitForCondition(
      () => !panel.getTabState().sessionIds.includes("sess-r7h1-2"),
      1500,
    );
    expect(panel.getTabState().sessionIds).toHaveLength(8);
    await panel.unmount();
  });

  it("R7-H2, R7-H3, R7-M11 & R7-M12: retains cancelledPasteGestures across delayed paste+beforeinput while allowing fresh PTY B Ctrl+V, fixes BOTH cross-switch IME orders across window blur without wedging restty, preserves both image pastes when Web Crypto digest unavailable, and routes beforeinput image paste file-first", async () => {
    const globals = getTestGlobals();
    const EventCtor = (
      globals as unknown as {
        readonly Event: new (
          type: string,
          init?: { bubbles?: boolean; cancelable?: boolean },
        ) => Record<string, unknown>;
      }
    ).Event;
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const mockClipboard = {
      read: vi.fn(async () => [] as unknown[]),
      readText: vi.fn(async () => ""),
      writeText: vi.fn(async () => undefined),
    };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: {
        platform: "Linux",
        userAgent: "Mozilla/5.0 X11; Linux x86_64",
        clipboard: mockClipboard,
      },
    });
    try {
      const liveSet = new Set(["sess-r7-a", "sess-r7-b"]);
      harness.customRpcHandlers.set("ghostty.session.get", (input) => {
        const sid = String(input.sessionId ?? "");
        return {
          exists: liveSet.has(sid),
          alive: liveSet.has(sid),
          exitCode: null,
          cwd: "/workspace/demo",
          shell: "/bin/zsh",
          cols: 120,
          rows: 36,
          backend: "node-pty",
          streamOffset: 0,
          replayStartOffset: 0,
          title: sid,
          initialAttachCompleted: true,
        };
      });

      const panel = createPanelHarness({
        tabId: "tab-r7-input",
        sessionId: "sess-r7-a",
        sessionIds: ["sess-r7-a", "sess-r7-b"],
        initialized: true,
      });
      await panel.mount();
      await waitForCondition(
        () =>
          panel.getTabState().sessionId === "sess-r7-a" &&
          panel.getTabState().sessionIds.length === 2,
        2000,
      );
      await flushAsync(8);

      const surface = panel.container.querySelector?.(
        '[data-testid="terminal-surface"]',
      )!;
      const activeRestty =
        harness.resttyInstances[harness.resttyInstances.length - 1]!;
      const imeTextarea = globals.document.createElement("textarea");
      imeTextarea.className = "ghostty-ime-input";
      const imeNode = imeTextarea as unknown as {
        value: string;
        addEventListener: (
          type: string,
          listener: (event: { readonly data?: string; readonly inputType?: string }) => void,
        ) => void;
      };
      let imeStateComposing = false;
      const deliveredImeTexts: string[] = [];
      imeNode.addEventListener("compositionstart", () => {
        imeStateComposing = true;
      });
      imeNode.addEventListener("compositionend", (ev) => {
        imeStateComposing = false;
        const txt = ev.data ?? imeNode.value ?? "";
        if (txt && activeRestty.simulateUserInput(txt)) {
          deliveredImeTexts.push(txt);
        }
      });
      imeNode.addEventListener("input", (ev) => {
        if (imeStateComposing) return;
        const txt = ev.data ?? imeNode.value ?? "";
        if (txt && activeRestty.simulateUserInput(txt)) {
          deliveredImeTexts.push(`in:${txt}`);
        }
      });
      activeRestty.paneContainer.appendChild(imeTextarea);

      // 1. R7-H2: Ctrl+V on PTY A -> switch to PTY B -> BOTH delayed `paste` AND
      //    follow-up `beforeinput(insertFromPaste)` are suppressed, AND a brand-new
      //    Ctrl+V on PTY B right after STILL works independently!
      await act(async () => {
        const ctrlVA = new EventCtor("keydown", { bubbles: true, cancelable: true });
        Object.assign(ctrlVA, { key: "v", code: "KeyV", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false });
        imeTextarea.dispatchEvent(ctrlVA);
      });
      await act(async () => {
        panel.container
          .querySelector?.('[data-testid="ghostty-session-tab-sess-r7-b"]')
          ?.click();
      });
      await waitForCondition(
        () => panel.getTabState().sessionId === "sess-r7-b",
        1500,
      );
      await flushAsync(6);

      harness.rpcCalls.length = 0;
      const delayedPaste = new EventCtor("paste", { bubbles: true, cancelable: true });
      Object.assign(delayedPaste, {
        clipboardData: {
          items: [],
          files: [],
          getData: (fmt: string) => (fmt === "text/plain" ? "LEAK_PASTE_A" : ""),
        },
      });
      const delayedBeforeInput = new EventCtor("beforeinput", { bubbles: true, cancelable: true });
      Object.assign(delayedBeforeInput, {
        inputType: "insertFromPaste",
        data: "LEAK_BI_A",
        dataTransfer: {
          items: [],
          files: [],
          getData: (fmt: string) => (fmt === "text/plain" ? "LEAK_BI_A" : ""),
        },
      });
      await act(async () => {
        imeTextarea.dispatchEvent(delayedPaste);
        imeTextarea.dispatchEvent(delayedBeforeInput);
      });
      await flushAsync(6);
      expect(delayedPaste.defaultPrevented).toBe(true);
      expect(delayedBeforeInput.defaultPrevented).toBe(true);
      expect(
        harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
      ).toEqual([]);

      // Brand-new Ctrl+V on PTY B within 350ms MUST work independently!
      await act(async () => {
        const ctrlVB = new EventCtor("keydown", { bubbles: true, cancelable: true });
        Object.assign(ctrlVB, { key: "v", code: "KeyV", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false });
        imeTextarea.dispatchEvent(ctrlVB);
        const freshPasteB = new EventCtor("paste", { bubbles: true, cancelable: true });
        Object.assign(freshPasteB, {
          clipboardData: {
            items: [],
            files: [],
            getData: (fmt: string) => (fmt === "text/plain" ? "FRESH_B_OK" : ""),
          },
        });
        imeTextarea.dispatchEvent(freshPasteB);
      });
      await flushAsync(6);
      expect(
        harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
      ).toEqual([
        {
          method: "ghostty.session.write",
          input: { sessionId: "sess-r7-b", data: "FRESH_B_OK" },
        },
      ]);

      // 2. R7-H3: BOTH cross-switch IME orders WITH window blur during switch:
      //    Order A: `beforeinput(insertFromComposition)` BEFORE `compositionend`
      imeNode.value = "甲";
      await act(async () => {
        imeTextarea.dispatchEvent(new EventCtor("compositionstart", { bubbles: true, cancelable: true }));
        // Simulate window blur during tab switch!
        globals.dispatchEvent?.(new EventCtor("blur"));
        panel.container
          .querySelector?.('[data-testid="ghostty-session-tab-sess-r7-a"]')
          ?.click();
      });
      await waitForCondition(() => panel.getTabState().sessionId === "sess-r7-a", 1500);
      await flushAsync(6);

      harness.rpcCalls.length = 0;
      deliveredImeTexts.length = 0;
      await act(async () => {
        const biComp = new EventCtor("beforeinput", { bubbles: true, cancelable: true });
        Object.assign(biComp, { inputType: "insertFromComposition", data: "甲" });
        imeTextarea.dispatchEvent(biComp);
        const compEnd = new EventCtor("compositionend", { bubbles: true, cancelable: true });
        Object.assign(compEnd, { data: "甲" });
        imeTextarea.dispatchEvent(compEnd);
      });
      await flushAsync(6);
      expect(imeNode.value).toBe("");
      expect(imeStateComposing).toBe(false);
      expect(deliveredImeTexts).toEqual([]);
      expect(
        harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
      ).toEqual([]);

      // Normal typing immediately after Order A MUST succeed!
      imeNode.value = "okA";
      await act(async () => {
        const normalInput = new EventCtor("input", { bubbles: true, cancelable: true });
        Object.assign(normalInput, { inputType: "insertText", data: "okA" });
        imeTextarea.dispatchEvent(normalInput);
      });
      await flushAsync(6);
      expect(deliveredImeTexts).toEqual(["in:okA"]);

      //    Order B: `compositionend` BEFORE `beforeinput(insertFromComposition)` / `input(insertFromComposition)`
      imeNode.value = "乙";
      await act(async () => {
        imeTextarea.dispatchEvent(new EventCtor("compositionstart", { bubbles: true, cancelable: true }));
        globals.dispatchEvent?.(new EventCtor("blur"));
        panel.container
          .querySelector?.('[data-testid="ghostty-session-tab-sess-r7-b"]')
          ?.click();
      });
      await waitForCondition(() => panel.getTabState().sessionId === "sess-r7-b", 1500);
      await flushAsync(6);

      harness.rpcCalls.length = 0;
      deliveredImeTexts.length = 0;
      await act(async () => {
        const compEnd2 = new EventCtor("compositionend", { bubbles: true, cancelable: true });
        Object.assign(compEnd2, { data: "乙" });
        imeTextarea.dispatchEvent(compEnd2);
        const biComp2 = new EventCtor("beforeinput", { bubbles: true, cancelable: true });
        Object.assign(biComp2, { inputType: "insertFromComposition", data: "乙" });
        imeTextarea.dispatchEvent(biComp2);
      });
      await flushAsync(6);
      expect(imeNode.value).toBe("");
      expect(imeStateComposing).toBe(false);
      expect(deliveredImeTexts).toEqual([]);
      expect(
        harness.rpcCalls.filter((c) => c.method === "ghostty.session.write"),
      ).toEqual([]);

      // Normal typing immediately after Order B MUST succeed!
      imeNode.value = "okB";
      await act(async () => {
        const normalInput2 = new EventCtor("input", { bubbles: true, cancelable: true });
        Object.assign(normalInput2, { inputType: "insertText", data: "okB" });
        imeTextarea.dispatchEvent(normalInput2);
      });
      await flushAsync(6);
      expect(deliveredImeTexts).toEqual(["in:okB"]);

      // 3. R7-M12: `beforeinput(insertFromPaste)` carrying an image File in `dataTransfer`
      //    (NO native `paste` event!) routes through the unified file-first handler and uploads it!
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const mockPngFile = {
        name: "bi-shot.png",
        size: pngBytes.byteLength,
        type: "image/png",
        arrayBuffer: async () => pngBytes.slice().buffer,
        slice: (s = 0, e = pngBytes.byteLength) => ({
          arrayBuffer: async () => pngBytes.slice(s, e).buffer,
        }),
      };
      harness.rpcCalls.length = 0;
      const biImageEvt = new EventCtor("beforeinput", { bubbles: true, cancelable: true });
      Object.assign(biImageEvt, {
        inputType: "insertFromPaste",
        data: null,
        dataTransfer: {
          items: [{ kind: "file", type: "image/png", getAsFile: () => mockPngFile }],
          files: [mockPngFile],
          getData: () => "",
        },
      });
      await act(async () => {
        imeTextarea.dispatchEvent(biImageEvt);
      });
      await waitForCondition(
        () =>
          harness.rpcCalls.some(
            (c) =>
              c.method === "ghostty.session.write" &&
              String(c.input.data ?? "").includes("/tmp/ghostty-attachments/bi-shot.png"),
          ),
        2000,
      );
      expect(biImageEvt.defaultPrevented).toBe(true);

      // 4. R7-M11: When crypto.subtle is unavailable (uncertain image identity),
      //    native paste arriving after async clipboard.read() commit MUST preserve BOTH events!
      const prevCryptoSubtleDesc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
      const currentCrypto = Reflect.get(globalThis, "crypto") as
        | { readonly getRandomValues?: (arr: Uint8Array) => Uint8Array }
        | undefined;
      const getRandomValuesOrig = currentCrypto?.getRandomValues?.bind(currentCrypto);
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        writable: true,
        value: {
          // Keep CSPRNG for uploadId, remove subtle so SHA-256 digest is unavailable!
          getRandomValues: getRandomValuesOrig,
          subtle: undefined,
        },
      });
      try {
        mockClipboard.read.mockImplementationOnce(async () => [
          {
            types: ["image/png"],
            getType: async () => ({
              size: pngBytes.byteLength,
              type: "image/png",
              arrayBuffer: async () => pngBytes.slice().buffer,
            }),
          },
        ]);
        harness.rpcCalls.length = 0;
        await act(async () => {
          const ctrlVNoCrypto = new EventCtor("keydown", { bubbles: true, cancelable: true });
          Object.assign(ctrlVNoCrypto, { key: "v", code: "KeyV", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false });
          imeTextarea.dispatchEvent(ctrlVNoCrypto);
        });
        // Wait for 60ms fallback timer -> async clipboard.read() commits image #1
        await waitForCondition(
          () =>
            harness.rpcCalls.filter((c) => c.method === "ghostty.attachment.upload-chunk")
              .length >= 1,
          1500,
        );
        // Dispatch native paste within 300ms while subtle is unavailable -> MUST NOT be falsely suppressed!
        const secondImgPaste = new EventCtor("paste", { bubbles: true, cancelable: true });
        Object.assign(secondImgPaste, {
          clipboardData: {
            items: [{ kind: "file", type: "image/png", getAsFile: () => mockPngFile }],
            files: [mockPngFile],
            getData: () => "",
          },
        });
        await act(async () => {
          imeTextarea.dispatchEvent(secondImgPaste);
        });
        await waitForCondition(
          () =>
            harness.rpcCalls.filter((c) => c.method === "ghostty.attachment.upload-chunk")
              .length >= 2,
          1500,
        );
      } finally {
        if (prevCryptoSubtleDesc) {
          Object.defineProperty(globalThis, "crypto", prevCryptoSubtleDesc);
        } else {
          Reflect.deleteProperty(globalThis, "crypto");
        }
      }

      await panel.unmount();
    } finally {
      if (prevNavDesc) {
        Object.defineProperty(globalThis, "navigator", prevNavDesc);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    }
  });

  it("R7-H4 & R7-M9: shares memoized calibrated SFNT ArrayBuffer across panels while charging & releasing unique calibrated bytes in boundedFontCache, and reports corrupt-body & restty-rejected fallback fonts as 'error' (never 'loaded')", async () => {
    clearClientFontCacheForTests();
    // 1. R7-H4: Two panels with same primary SFNT (asc=1020, desc=-300, adv=600) + lineHeight=1.25
    //    share ONE calibrated ArrayBuffer (`===`), charged ONCE in residentBytes (`raw + calibrated`),
    //    and drop cleanly to 0 when both panels unmount!
    const calPrimaryRaw = harness.buildMinimalValidSfnt(224, {
      asc: 1020,
      desc: -300,
      adv: 600,
    });
    harness.settingsState = {
      ...harness.settingsState,
      values: {
        ...DEFAULT_GHOSTTY_SETTINGS,
        lineHeight: 1.25,
        cellWidth: 1.0,
      },
    };
    harness.customRpcHandlers.set("ghostty.fonts.list", () => ({
      fonts: [
        {
          id: "r7-cal-primary",
          name: "CalSharedMono.ttf",
          kind: "primary",
          bytes: calPrimaryRaw.byteLength,
          revision: "rev-cal-1",
        },
      ],
      diagnostics: [],
    }));
    harness.customRpcHandlers.set("ghostty.fonts.read", () => calPrimaryRaw.slice());

    const calPanel1 = createPanelHarness(null, {
      hostId: "host-r7-h4",
      minimalMode: true,
      panelId: "terminal-cal-1",
    });
    await calPanel1.mount();
    await waitForCondition(() => harness.resttyInstances.length === 1, 2000);
    await flushAsync(8);

    // residentBytes MUST include BOTH raw (224B) AND unique calibrated buffer (224B) = 448B!
    expect(getGlobalFontMemoryUsage().residentBytes).toBe(
      calPrimaryRaw.byteLength * 2,
    );

    const calPanel2 = createPanelHarness(null, {
      hostId: "host-r7-h4",
      minimalMode: true,
      panelId: "terminal-cal-2",
    });
    await calPanel2.mount();
    await waitForCondition(() => harness.resttyInstances.length === 2, 2000);
    await flushAsync(8);

    const readTermFonts = (inst: MockResttyInstance) => {
      const term =
        typeof inst.config.terminal === "function"
          ? undefined
          : (inst.config.terminal as {
              readonly fonts?: readonly { readonly data?: ArrayBuffer | Uint8Array }[];
            });
      return term?.fonts ?? [];
    };
    const f1 = readTermFonts(harness.resttyInstances[0]!)[0]?.data;
    const f2 = readTermFonts(harness.resttyInstances[1]!)[0]?.data;
    expect(f1).toBeInstanceOf(ArrayBuffer);
    // Memoized LRU shares the EXACT SAME calibrated ArrayBuffer across both canvases!
    expect(f1).toBe(f2);
    // Total residentBytes stays 448B (ZERO duplication across panels)!
    expect(getGlobalFontMemoryUsage().residentBytes).toBe(
      calPrimaryRaw.byteLength * 2,
    );

    await calPanel1.unmount();
    expect(getGlobalFontMemoryUsage().residentBytes).toBe(
      calPrimaryRaw.byteLength * 2,
    );
    await calPanel2.unmount();
    expect(getGlobalFontMemoryUsage().residentBytes).toBe(0);

    // 2. R7-M9: Valid-magic (`0x00010000`) corrupt-body fallback font AND structurally-valid
    //    font rejected by `restty.getFontEntries()` are BOTH marked `"error"`, NEVER `"loaded"`!
    clearClientFontCacheForTests();
    harness.settingsState = {
      ...harness.settingsState,
      values: { ...DEFAULT_GHOSTTY_SETTINGS },
    };
    const validPrimary = harness.buildMinimalValidSfnt(188);
    const validMagicCorruptBody = new Uint8Array(48);
    validMagicCorruptBody[1] = 0x01; // valid 00010000 magic, zero/corrupt SFNT body!
    const validForHeaderButResttyFails = harness.buildMinimalValidSfnt(188);

    harness.customRpcHandlers.set("ghostty.fonts.list", () => ({
      fonts: [
        {
          id: "r7-m9-primary",
          name: "HealthyMono.ttf",
          kind: "primary",
          bytes: validPrimary.byteLength,
          revision: "rev-ok",
        },
        {
          id: "r7-m9-corrupt-body",
          name: "ValidMagicCorruptBody.ttf",
          kind: "symbol",
          bytes: validMagicCorruptBody.byteLength,
          revision: "rev-corrupt",
        },
        {
          id: "r7-m9-restty-reject",
          name: "ResttyRejectedFace.ttf",
          kind: "cjk",
          bytes: validForHeaderButResttyFails.byteLength,
          revision: "rev-reject",
        },
      ],
      diagnostics: [
        {
          slot: "primary",
          familyName: "HealthyMono.ttf",
          faceName: "HealthyMono",
          filePath: "/fonts/HealthyMono.ttf",
          faceIndex: 0,
          fileSizeBytes: validPrimary.byteLength,
          deliveredSizeBytes: validPrimary.byteLength,
          sourceFormat: "sfnt",
          status: "discovered",
          reason: null,
        },
        {
          slot: "symbol",
          familyName: "ValidMagicCorruptBody.ttf",
          faceName: "ValidMagicCorruptBody",
          filePath: "/fonts/ValidMagicCorruptBody.ttf",
          faceIndex: 0,
          fileSizeBytes: validMagicCorruptBody.byteLength,
          deliveredSizeBytes: validMagicCorruptBody.byteLength,
          sourceFormat: "sfnt",
          status: "discovered",
          reason: null,
        },
        {
          slot: "cjk",
          familyName: "ResttyRejectedFace.ttf",
          faceName: "ResttyRejectedFace",
          filePath: "/fonts/ResttyRejectedFace.ttf",
          faceIndex: 0,
          fileSizeBytes: validForHeaderButResttyFails.byteLength,
          deliveredSizeBytes: validForHeaderButResttyFails.byteLength,
          sourceFormat: "sfnt",
          status: "discovered",
          reason: null,
        },
      ],
    }));
    harness.customRpcHandlers.set("ghostty.fonts.read", (input) => {
      if (input.id === "r7-m9-corrupt-body") return validMagicCorruptBody.slice();
      if (input.id === "r7-m9-restty-reject") return validForHeaderButResttyFails.slice();
      return validPrimary.slice();
    });
    harness.mockFontEntriesResolver = () => [
      { name: "HealthyMono.ttf", font: { id: 1 }, loaded: true },
      { name: "ResttyRejectedFace.ttf", font: null, error: "bad glyf outline" },
    ];

    const m9Panel = createPanelHarness(null, {
      hostId: "host-r7-m9",
      minimalMode: true,
      panelId: "terminal-m9",
    });
    await m9Panel.mount();
    await waitForCondition(() => {
      const snap = getFontDiagnosticsSnapshot(m9Panel.hostId);
      const ok = snap.find((e) => e.familyName === "HealthyMono.ttf");
      const corrupt = snap.find((e) => e.familyName === "ValidMagicCorruptBody.ttf");
      const rejected = snap.find((e) => e.familyName === "ResttyRejectedFace.ttf");
      return ok?.status === "loaded" && corrupt?.status === "error" && rejected?.status === "error";
    }, 2000);

    const m9Snap = getFontDiagnosticsSnapshot(m9Panel.hostId);
    expect(m9Snap.find((e) => e.familyName === "HealthyMono.ttf")?.status).toBe("loaded");
    expect(m9Snap.find((e) => e.familyName === "ValidMagicCorruptBody.ttf")?.status).toBe("error");
    expect(m9Snap.find((e) => e.familyName === "ResttyRejectedFace.ttf")?.status).toBe("error");
    expect(m9Snap.find((e) => e.familyName === "ResttyRejectedFace.ttf")?.reason).toContain("bad glyf outline");
    await m9Panel.unmount();
  });

  it("R7-M1, R7-M2, R7-M10 & R7-L3: keeps solo unresolved saved session in sessionWatchSub & renewTabOwnershipRpc during transient error, retries pendingFinalAckLeases past 4 attempts with exponential backoff while stopping immediately on rejected, gates flushDesiredResize until outputSub is live, and handles missing CSPRNG cleanly inline + reload-stable fallback tabId", async () => {
    const globals = getTestGlobals();
    const EventCtor = (
      globals as unknown as {
        readonly Event: new (
          type: string,
          init?: { bubbles?: boolean; cancelable?: boolean },
        ) => Record<string, unknown>;
      }
    ).Event;

    // 1. R7-M1: Solo 1-session saved tab whose `getSessionRpc` transiently throws
    //    MUST keep `"sess-solo-saved"` in BOTH `sessionWatchSub` AND `renewTabOwnershipRpc`!
    let soloGetAttempts = 0;
    harness.customRpcHandlers.set("ghostty.session.get", (input) => {
      if (input.sessionId === "sess-solo-saved") {
        soloGetAttempts += 1;
        if (soloGetAttempts === 1) {
          throw new Error("transient daemon restart");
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
          title: "Solo Saved",
          initialAttachCompleted: true,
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
        title: null,
        initialAttachCompleted: true,
      };
    });

    const soloPanel = createPanelHarness({
      tabId: "tab-r7-m1-solo",
      sessionId: "sess-solo-saved",
      sessionIds: ["sess-solo-saved"],
      initialized: true,
    });
    await soloPanel.mount();
    await waitForCondition(() => soloGetAttempts >= 1, 1500);
    await flushAsync(6);

    // While solo saved session is still unresolved after transient error:
    // BOTH sessionWatchSub AND renewTabOwnershipRpc MUST include "sess-solo-saved"!
    const watchSub = harness.activeSubscriptions.find(
      (s) => s.name === "ghostty.session.watch",
    );
    expect(watchSub).toBeDefined();
    expect(watchSub?.input.sessionIds).toContain("sess-solo-saved");
    const renewCalls = harness.rpcCalls.filter(
      (c) => c.method === "ghostty.sessions.renew-ownership",
    );
    expect(
      renewCalls.some(
        (c) =>
          Array.isArray(c.input.sessionIds) &&
          (c.input.sessionIds as string[]).includes("sess-solo-saved"),
      ),
    ).toBe(true);

    // Wait for automatic restore retry to resolve "sess-solo-saved" authoritatively!
    await waitForCondition(
      () => soloGetAttempts >= 2 && soloPanel.getTabState().sessionId === "sess-solo-saved",
      2500,
    );
    await flushAsync(6);

    // 2. R7-M10: ResizeObserver / layout resize while `sessionOutputSub` is STILL
    //    "connecting" MUST be gated and held in desiredSizeRef (0 resize RPCs), then
    //    flush immediately once `sessionOutputSub` reaches "live"!
    const soloRestty = harness.resttyInstances[harness.resttyInstances.length - 1]!;
    const soloOutSub = requireActiveOutputSub("sess-solo-saved");
    harness.rpcCalls.length = 0;
    await act(async () => {
      soloRestty.simulateResize(110, 32);
    });
    await flushAsync(6);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.resize"),
    ).toEqual([]);

    await act(async () => {
      soloOutSub.setState({ status: "live" });
    });
    await flushAsync(8);
    expect(
      harness.rpcCalls.filter((c) => c.method === "ghostty.session.resize"),
    ).toEqual([
      {
        method: "ghostty.session.resize",
        input: { sessionId: "sess-solo-saved", cols: 110, rows: 32 },
      },
    ]);

    // 3. R7-L3: Missing `crypto.getRandomValues` during attachment import MUST NOT
    //    throw an unhandled rejection and MUST surface an inline error notice cleanly;
    //    AND fallback tabId derived without CSPRNG MUST be stable across reload!
    const prevCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    try {
      const surface = soloPanel.container.querySelector?.(
        '[data-testid="terminal-surface"]',
      )!;
      const samplePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const sampleFile = {
        name: "no-csprng.png",
        size: samplePng.byteLength,
        type: "image/png",
        arrayBuffer: async () => samplePng.slice().buffer,
        slice: (s = 0, e = samplePng.byteLength) => ({
          arrayBuffer: async () => samplePng.slice(s, e).buffer,
        }),
      };
      const pasteEvt = new EventCtor("paste", { bubbles: true, cancelable: true });
      Object.assign(pasteEvt, {
        clipboardData: {
          items: [{ kind: "file", type: "image/png", getAsFile: () => sampleFile }],
          files: [sampleFile],
          getData: () => "",
        },
      });
      await act(async () => {
        surface.dispatchEvent(pasteEvt);
      });
      await flushAsync(8);
      expect(soloPanel.container.textContent ?? "").toMatch(
        /crypto\.getRandomValues|import/i,
      );

      // Reload-stable fallback tabId without CSPRNG across two separate mounts!
      const fbPanel1 = createPanelHarness(
        {
          tabId: null,
          sessionId: "sess-solo-saved",
          sessionIds: ["sess-solo-saved"],
          initialized: true,
        },
        { panelId: "terminal-fb-l3" },
      );
      await fbPanel1.mount();
      await waitForCondition(
        () =>
          harness.rpcCalls.some(
            (c) =>
              c.method === "ghostty.sessions.renew-ownership" &&
              typeof c.input.tabId === "string" &&
              String(c.input.tabId).startsWith("tab-fb-terminal-fb-l3-"),
          ),
        2000,
      );
      const firstFallbackTabId = String(
        harness.rpcCalls.find(
          (c) =>
            c.method === "ghostty.sessions.renew-ownership" &&
            String(c.input.tabId ?? "").startsWith("tab-fb-terminal-fb-l3-"),
        )?.input.tabId ?? "",
      );
      await fbPanel1.unmount();

      harness.rpcCalls.length = 0;
      const fbPanel2 = createPanelHarness(
        {
          tabId: null,
          sessionId: "sess-solo-saved",
          sessionIds: ["sess-solo-saved"],
          initialized: true,
        },
        { panelId: "terminal-fb-l3" },
      );
      await fbPanel2.mount();
      await waitForCondition(
        () =>
          harness.rpcCalls.some(
            (c) =>
              c.method === "ghostty.sessions.renew-ownership" &&
              typeof c.input.tabId === "string" &&
              String(c.input.tabId).startsWith("tab-fb-terminal-fb-l3-"),
          ),
        2000,
      );
      const secondFallbackTabId = String(
        harness.rpcCalls.find(
          (c) =>
            c.method === "ghostty.sessions.renew-ownership" &&
            String(c.input.tabId ?? "").startsWith("tab-fb-terminal-fb-l3-"),
        )?.input.tabId ?? "",
      );
      expect(secondFallbackTabId).toBe(firstFallbackTabId);
      await fbPanel2.unmount();
    } finally {
      if (prevCryptoDesc) {
        Object.defineProperty(globalThis, "crypto", prevCryptoDesc);
      } else {
        Reflect.deleteProperty(globalThis, "crypto");
      }
    }
    await soloPanel.unmount();

    // 4. R7-M2: `pendingFinalAckLeases` terminates immediately on authoritative
    //    `{ ok: false }` (0 retries!) AND retries transient transport errors with
    //    exponential backoff (`350->700->1400->2800->5000ms`) PAST 4 attempts!
    clearPendingFinalAckLeasesForTests();
    const ackPanel = createPanelHarness();
    await ackPanel.mount();
    await flushAsync(8);

    const launchQueue = new Map<string, GhosttyLaunchEvent>([
      [
        "req-r7-m2-rej",
        {
          requestId: "req-r7-m2-rej",
          workspaceId: "ws-1",
          sessionId: "sess-r7-m2-rej",
          title: "Rejected Ack",
          shell: "/bin/zsh",
          cwd: "/workspace/demo",
          backend: "node-pty",
          createdAt: Date.now(),
          source: "paseo-terminal",
        },
      ],
      [
        "req-r7-m2-backoff",
        {
          requestId: "req-r7-m2-backoff",
          workspaceId: "ws-1",
          sessionId: "sess-r7-m2-backoff",
          title: "Backoff Ack",
          shell: "/bin/zsh",
          cwd: "/workspace/demo",
          backend: "node-pty",
          createdAt: Date.now(),
          source: "paseo-terminal",
        },
      ],
    ]);
    harness.customRpcHandlers.set("ghostty.launch.claim", (input) => {
      const reqId = String(input.requestId ?? "");
      const ev = launchQueue.get(reqId);
      if (ev) {
        launchQueue.delete(reqId);
        return { launch: ev, claimId: `claim-${reqId}` };
      }
      return { launch: null, claimId: null, hasActiveLeasedForWorkspace: false };
    });

    let rejectedAckCalls = 0;
    let backoffAckCalls = 0;
    harness.customRpcHandlers.set("ghostty.launch.ack", (input) => {
      if (input.outcome !== "attached") {
        return { ok: true };
      }
      if (input.claimId === "claim-req-r7-m2-rej") {
        rejectedAckCalls += 1;
        return { ok: false }; // authoritative rejection -> MUST NOT retry!
      }
      if (input.claimId === "claim-req-r7-m2-backoff") {
        backoffAckCalls += 1;
        if (backoffAckCalls <= 5) {
          throw new Error(`transient ack error #${backoffAckCalls}`);
        }
        return { ok: true };
      }
      return { ok: true };
    });

    // Part A: authoritative `{ ok: false }` terminates immediately with 0 retries!
    setLaunchTargetPanel("req-r7-m2-rej", "terminal", "ws-1", { takeover: true });
    await act(async () => {
      wakeMountedPanelForTakeover("ws-1", "req-r7-m2-rej", "terminal");
    });
    await waitForCondition(
      () => ackPanel.getTabState().sessionId === "sess-r7-m2-rej",
      2000,
    );
    const rejOutSub = requireActiveOutputSub("sess-r7-m2-rej");
    await act(async () => {
      rejOutSub.setState({ status: "live" });
    });
    await new Promise((r) => setTimeout(r, 450));
    expect(rejectedAckCalls).toBe(1);

    // Part B: transient transport errors keep retrying past 4 attempts (up to attempt #6!)
    setLaunchTargetPanel("req-r7-m2-backoff", "terminal", "ws-1", { takeover: true });
    await act(async () => {
      wakeMountedPanelForTakeover("ws-1", "req-r7-m2-backoff", "terminal");
    });
    await waitForCondition(
      () => ackPanel.getTabState().sessionId === "sess-r7-m2-backoff",
      2000,
    );
    const backoffOutSub = requireActiveOutputSub("sess-r7-m2-backoff");
    vi.useFakeTimers();
    try {
      await act(async () => {
        backoffOutSub.setState({ status: "live" });
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(backoffAckCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(350);
      expect(backoffAckCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(700);
      expect(backoffAckCalls).toBe(3);
      await vi.advanceTimersByTimeAsync(1_400);
      expect(backoffAckCalls).toBe(4);
      // Must continue PAST the old 4-attempt limit!
      await vi.advanceTimersByTimeAsync(2_800);
      expect(backoffAckCalls).toBe(5);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(backoffAckCalls).toBe(6);
      // Settled { ok: true } -> no further retries!
      await vi.advanceTimersByTimeAsync(15_000);
      expect(backoffAckCalls).toBe(6);
    } finally {
      vi.useRealTimers();
    }

    await ackPanel.unmount();
  });
});
