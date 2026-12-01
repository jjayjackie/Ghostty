#!/usr/bin/env node

import { fork, spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";

const PASEO_VERSION = "0.18.2";
const EXPECTED_PLUGIN_ID = "ghostty-terminal";
const STEP_TIMEOUT_MS = 25_000;
const WORKER_TIMEOUT_MS = 15_000;
const MAX_WS_INBOUND_BYTES = 512 * 1024;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ALLOWED_RPC_METHODS = new Set([
  "ghostty.session.create",
  "ghostty.session.get",
  "ghostty.session.list",
  "ghostty.session.write",
  "ghostty.session.resize",
  "ghostty.session.close",
  "ghostty.session.ack-initial",
  "ghostty.session.confirm-handover",
  "ghostty.fonts.list",
  "ghostty.fonts.read",
  "ghostty.tmux.list",
]);

const ALLOWED_SUB_METHODS = new Set([
  "ghostty.session.output",
  "ghostty.session.status",
]);

function parseCliArgs(argv) {
  let targetDir = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target") {
      const next = argv[i + 1];
      if (!next) throw new Error("--target requires a directory path");
      targetDir = path.resolve(next);
      i += 1;
    } else if (arg.startsWith("--target=")) {
      targetDir = path.resolve(arg.slice("--target=".length));
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return { targetDir };
}

const { targetDir: TARGET_DIR } = parseCliArgs(process.argv.slice(2));

function pass(message) {
  console.log(`PASS: ${message}`);
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out after ${ms}ms waiting for ${label}`));
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    `Could not find an executable Chrome/Chromium binary (checked: ${candidates.join(", ")})`,
  );
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes an 8-bit RGB/RGBA PNG screenshot returned by CDP Page.captureScreenshot
 * and counts distinct rendered RGB colors (capped at 64) to prove non-blank WebGL2 output.
 */
function countDistinctPngRgbColors(pngBuf) {
  if (pngBuf.length < 33 || pngBuf.readUInt32BE(0) !== 0x89504e47) {
    throw new Error("Screenshot buffer is not a valid PNG");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];
  while (offset + 12 <= pngBuf.length) {
    const length = pngBuf.readUInt32BE(offset);
    const type = pngBuf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBuf.length) break;
    if (type === "IHDR") {
      width = pngBuf.readUInt32BE(dataStart);
      height = pngBuf.readUInt32BE(dataStart + 4);
      bitDepth = pngBuf[dataStart + 8];
      colorType = pngBuf[dataStart + 9];
    } else if (type === "IDAT") {
      idatChunks.push(pngBuf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  if (width <= 0 || height <= 0 || bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(
      `Unexpected screenshot PNG format (${width}x${height}, bitDepth=${bitDepth}, colorType=${colorType})`,
    );
  }
  const bpp = colorType === 6 ? 4 : 3;
  const rowBytes = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks), {
    maxOutputLength: height * (1 + rowBytes) + 16,
  });
  let prevRow = new Uint8Array(rowBytes);
  let currRow = new Uint8Array(rowBytes);
  const distinctColors = new Set();

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + rowBytes);
    const filter = inflated[rowStart];
    for (let x = 0; x < rowBytes; x += 1) {
      const raw = inflated[rowStart + 1 + x];
      const a = x >= bpp ? currRow[x - bpp] : 0;
      const b = prevRow[x];
      const c = x >= bpp ? prevRow[x - bpp] : 0;
      let val = raw;
      if (filter === 1) val = (raw + a) & 0xff;
      else if (filter === 2) val = (raw + b) & 0xff;
      else if (filter === 3) val = (raw + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
      currRow[x] = val;
    }
    for (let px = 0; px < width; px += 1) {
      const idx = px * bpp;
      const rgb = (currRow[idx] << 16) | (currRow[idx + 1] << 8) | currRow[idx + 2];
      distinctColors.add(rgb);
      if (distinctColors.size >= 64) {
        return { width, height, distinctColors: distinctColors.size };
      }
    }
    const tmp = prevRow;
    prevRow = currRow;
    currRow = tmp;
  }
  return { width, height, distinctColors: distinctColors.size };
}

/**
 * Browser harness mounting the compiled production `clientBundle` inside Paseo 0.18.2's
 * REAL production client providers:
 * - `@getpaseo/client/internal/daemon-client` (`DaemonClient` + `OwnedSubscriptions` + binary WS)
 * - `@getpaseo/plugin/client/host` (`PluginRpcProvider`, `PluginTranslationProvider`, `PluginClientStateProvider`)
 * - `@getpaseo/plugin/client` (`useRpc`, `useSubscription`, `useTabState`, `useWorkspace`, `defineTranslations`, `useTranslation`)
 */
function buildBrowserBootstrapScript(workspaceDir) {
  return `
(async () => {
  const activeSubEntries = new Set();
  let nextSubEntryId = 1;
  let activeDaemonClient = null;

  function findVisibleTerminalSurface() {
    const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
    return (
      surfaces.find((el) => {
        let cur = el;
        while (cur && cur !== document.body) {
          const cs = window.getComputedStyle(cur);
          if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
          cur = cur.parentElement;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      }) || null
    );
  }

  const E2E = {
    mounted: false,
    mountError: null,
    tabState: { sessionId: null, title: null, themeOverride: null },
    toasts: [],
    activeSubStates: Object.create(null),
    connectionStatuses: [],
    captureOriginalCanvas() {
      const surface = findVisibleTerminalSurface();
      const canvas = surface ? surface.querySelector("canvas") : null;
      if (!canvas) return null;
      window.__e2eOrigCanvas = canvas;
      const rect = canvas.getBoundingClientRect();
      return {
        width: canvas.width,
        height: canvas.height,
        rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      };
    },
    isSameCanvasAsOriginal() {
      const surface = findVisibleTerminalSurface();
      const canvas = surface ? surface.querySelector("canvas") : null;
      return Boolean(window.__e2eOrigCanvas && canvas && canvas === window.__e2eOrigCanvas);
    },
    getActiveOutputSubInfo() {
      const sessionId = E2E.tabState?.sessionId || null;
      const matches = [];
      for (const entry of activeSubEntries) {
        if (entry.method === "ghostty.session.output" && (!sessionId || entry.input?.sessionId === sessionId)) {
          matches.push(entry);
        }
      }
      const chosen = matches[matches.length - 1] || null;
      if (!chosen) return null;
      return {
        entryId: chosen.id,
        workerSubId: chosen.workerSubId,
        sessionId: chosen.input?.sessionId || null,
        fromOffset: chosen.input?.fromOffset ?? null,
        mode: chosen.input?.mode ?? null,
        viewerId: chosen.input?.viewerId ?? null,
        status: chosen.status,
      };
    },
    closeDaemonClient() {
      try {
        activeDaemonClient?.close();
      } catch {
        // ignore
      }
    },
  };
  window.__paseoE2E = E2E;

  try {
    const token = window.__PASEO_E2E_TOKEN__;
    if (typeof token !== "string" || token.length < 32) {
      throw new Error("Missing private capability token window.__PASEO_E2E_TOKEN__");
    }

    const deps = window.__PASEO_HOST_DEPS__;
    if (
      !deps ||
      !deps.React ||
      !deps.ReactDOMClient ||
      !deps.ReactJsxRuntime ||
      !deps.zod ||
      !deps.pluginShared ||
      !deps.pluginClient ||
      !deps.pluginClientHost ||
      !deps.DaemonClient
    ) {
      throw new Error("Missing window.__PASEO_HOST_DEPS__ Paseo 0.18.2 runtime modules");
    }

    const React = { ...(deps.React.default ?? {}), ...deps.React };
    const ReactDOMClient = { ...(deps.ReactDOMClient.default ?? {}), ...deps.ReactDOMClient };
    const ReactJsxRuntime = { ...(deps.ReactJsxRuntime.default ?? {}), ...deps.ReactJsxRuntime };
    const zod = { ...(deps.zod.default ?? {}), ...deps.zod };
    const pluginShared = { ...deps.pluginShared };
    const pluginClient = { ...deps.pluginClient };
    const pluginClientHost = { ...deps.pluginClientHost };
    const DaemonClient = deps.DaemonClient;

    function flattenRnStyle(input, base) {
      const merged = base ? { ...base } : {};
      const visit = (item) => {
        if (!item) return;
        if (Array.isArray(item)) {
          for (const child of item) visit(child);
          return;
        }
        if (typeof item !== "object") return;
        for (const [k, v] of Object.entries(item)) {
          if (v === undefined || v === null) continue;
          if (k === "paddingHorizontal") {
            merged.paddingLeft = v;
            merged.paddingRight = v;
          } else if (k === "paddingVertical") {
            merged.paddingTop = v;
            merged.paddingBottom = v;
          } else if (k === "marginHorizontal") {
            merged.marginLeft = v;
            merged.marginRight = v;
          } else if (k === "marginVertical") {
            merged.marginTop = v;
            merged.marginBottom = v;
          } else if (k === "lineHeight" && typeof v === "number") {
            merged.lineHeight = v + "px";
          } else {
            merged[k] = v;
          }
        }
      };
      visit(input);
      if (
        (merged.borderWidth || merged.borderTopWidth || merged.borderBottomWidth || merged.borderLeftWidth || merged.borderRightWidth) &&
        !merged.borderStyle
      ) {
        merged.borderStyle = "solid";
      }
      return merged;
    }

    const View = React.forwardRef(function View({ style, testID, pointerEvents, children }, ref) {
      const css = flattenRnStyle(style, {
        display: "flex",
        flexDirection: "column",
        boxSizing: "border-box",
        minWidth: 0,
        minHeight: 0,
      });
      if (pointerEvents) css.pointerEvents = pointerEvents;
      return React.createElement("div", { ref, "data-rn": "View", "data-testid": testID, style: css }, children);
    });

    const Text = React.forwardRef(function Text({ style, testID, children }, ref) {
      const css = flattenRnStyle(style);
      return React.createElement("span", { ref, "data-rn": "Text", "data-testid": testID, style: css }, children);
    });

    const Pressable = React.forwardRef(function Pressable(
      { style, testID, disabled, accessibilityLabel, onPress, children },
      ref,
    ) {
      const resolvedStyle = typeof style === "function" ? style({ pressed: false }) : style;
      const css = flattenRnStyle(resolvedStyle, {
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: disabled ? "default" : "pointer",
        border: "none",
        background: "transparent",
        font: "inherit",
        boxSizing: "border-box",
      });
      const content = typeof children === "function" ? children({ pressed: false }) : children;
      return React.createElement(
        "button",
        {
          ref,
          type: "button",
          disabled: Boolean(disabled),
          "aria-label": accessibilityLabel,
          "data-testid": testID,
          style: css,
          onClick: () => {
            if (!disabled && typeof onPress === "function") onPress();
          },
        },
        content,
      );
    });

    const workspaceSnapshot = Object.freeze({
      id: "ws-browser-e2e",
      name: "browser-e2e",
      title: "Browser E2E",
      directory: ${JSON.stringify(workspaceDir)},
      projectRootPath: ${JSON.stringify(workspaceDir)},
    });

    const clientStateSource = {
      subscribe: () => () => {},
      getWorkspace: (ref) => {
        const id = typeof ref === "string" ? ref : ref?.id;
        return id === "ws-browser-e2e" ? workspaceSnapshot : null;
      },
      getAgent: () => null,
      getProject: () => null,
      getTerminal: () => null,
      getSnapshot: () => ({
        workspaces: [workspaceSnapshot],
        agents: [],
        projects: [],
        terminals: [],
      }),
    };

    const settingsStateCache = new WeakMap();
    function useSettings(def) {
      let cached = settingsStateCache.get(def);
      if (!cached) {
        const defaults = def?.schema ? def.schema.parse({}) : {};
        cached = {
          status: "ready",
          values: defaults,
          revision: "e2e-rev-1",
          saving: false,
          saveError: null,
          save: async () => true,
          reset: async () => true,
          reload: async () => undefined,
        };
        settingsStateCache.set(def, cached);
      }
      return cached;
    }

    const toastApi = Object.freeze({
      show(message, options) {
        E2E.toasts.push({ kind: "show", message: String(message), options: options ?? null });
      },
      error(message) {
        E2E.toasts.push({ kind: "error", message: String(message) });
      },
    });

    // Connect real Paseo 0.18.2 DaemonClient over /ws using native localCredential auth.
    const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = wsProtocol + "//" + window.location.host + "/ws";
    const daemonClient = new DaemonClient({
      url: wsUrl,
      clientId: "browser-e2e",
      clientType: "browser",
      localCredential: () => token,
      livenessHeartbeat: false,
      reconnect: { enabled: true, baseDelayMs: 50, maxDelayMs: 250 },
    });
    activeDaemonClient = daemonClient;
    daemonClient.subscribeConnectionStatus((st) => {
      E2E.connectionStatuses.push(st?.status || String(st));
      if (E2E.connectionStatuses.length > 40) E2E.connectionStatuses.shift();
    });
    await daemonClient.connect();

    // Production Paseo 0.18.2 web-ui createPluginSubscribe adapter + passive telemetry.
    const pluginRpcInvoke = (method, input) =>
      daemonClient.invokePluginRpc(${JSON.stringify(EXPECTED_PLUGIN_ID)}, method, input);

    const pluginRpcSubscribe = (method, input, observer) => {
      const ac = new AbortController();
      const owned = daemonClient.observePluginRpc(${JSON.stringify(EXPECTED_PLUGIN_ID)}, method, input, {
        signal: ac.signal,
      });
      const subKey = method + ":" + (input?.sessionId || "");
      const entry = {
        id: nextSubEntryId++,
        method,
        input: input && typeof input === "object" ? { ...input } : input,
        get workerSubId() {
          return owned.subscriptionId;
        },
        status: "connecting",
      };
      activeSubEntries.add(entry);
      E2E.activeSubStates[subKey] = "connecting";

      owned.subscribe({
        snapshot: () => {
          entry.status = "live";
          E2E.activeSubStates[subKey] = "live";
        },
        update: (msg) => {
          if (msg.type === "plugin.rpc.event") {
            observer.event(msg.payload.event);
          } else if (msg.type === "plugin.rpc.closed") {
            const err =
              msg.payload.error === undefined ? undefined : new Error(msg.payload.error);
            entry.status = err ? "error:" + err.message : "closed";
            E2E.activeSubStates[subKey] = entry.status;
            ac.abort();
            observer.closed(err);
          }
        },
        binary: (bytes) => {
          // Deliver binary Uint8Array directly to real subscribePluginRpc without payload spying.
          observer.event(bytes);
        },
        error: (err) => {
          const errObj = err instanceof Error ? err : new Error(String(err));
          entry.status = "error:" + errObj.message;
          E2E.activeSubStates[subKey] = entry.status;
          ac.abort();
          observer.closed(errObj);
        },
      });

      const release = () => {
        activeSubEntries.delete(entry);
        ac.abort();
        return owned.release();
      };

      return Object.assign(
        () => {
          release().catch(() => {});
        },
        {
          ready: owned.ready.then(() => {
            if (entry.status === "connecting") {
              entry.status = "live";
              E2E.activeSubStates[subKey] = "live";
            }
          }),
          release,
        },
      );
    };

    const translationRuntime = new pluginClientHost.PluginTranslationRuntime({
      getLocale: () => "en",
      subscribe: () => () => {},
    });

    const clientModules = new Map([
      ["@getpaseo/plugin", pluginShared],
      // Real @getpaseo/plugin/client (useRpc, useSubscription, useTabState, useWorkspace, defineTranslations, useTranslation)
      // plus the host-supplied useSettings hook.
      ["@getpaseo/plugin/client", { ...pluginClient, useSettings }],
      [
        "@getpaseo/plugin/client/ui",
        {
          Icon: ({ name }) => React.createElement("span", { "data-rn-icon": name || "" }),
          Loading: () => React.createElement("span", { "data-rn-loading": "true" }, "Loading..."),
          ScrollView: View,
          SettingsAction: Pressable,
          SettingsCard: View,
          SettingsInput: () => null,
          SettingsRow: View,
          SettingsSection: View,
          SettingsSelect: () => null,
          SettingsSwitch: () => null,
          useToast: () => toastApi,
        },
      ],
      ["@getpaseo/plugin/client/react-native", {}],
      ["react", React],
      ["react/jsx-runtime", ReactJsxRuntime],
      [
        "react-native",
        {
          Platform: { OS: "web", select: (opts) => opts?.web ?? opts?.default },
          StyleSheet: { create: (styles) => styles },
          View,
          Text,
          Pressable,
        },
      ],
      ["@tanstack/react-query", {}],
      ["zod", zod],
    ]);

    function clientRequire(specifier) {
      if (!clientModules.has(specifier)) {
        throw new Error('Compiled clientBundle required disallowed module "' + specifier + '"');
      }
      return clientModules.get(specifier);
    }

    const bundleRes = await fetch("/client-bundle.js");
    if (!bundleRes.ok) {
      throw new Error("Failed to fetch /client-bundle.js: " + bundleRes.status);
    }
    const clientBundleText = await bundleRes.text();
    const factory = window.eval(clientBundleText);
    if (typeof factory !== "function") {
      throw new Error("Compiled clientBundle did not evaluate to a factory function");
    }
    const exportsObj = factory(clientRequire);
    const contribute = exportsObj && typeof exportsObj === "object" ? exportsObj.default : undefined;
    if (typeof contribute !== "function") {
      throw new Error("Compiled clientBundle default export is not a function");
    }

    let registeredPanel = null;
    const mockClient = {
      addWorkspacePanel(def) {
        if (def.id === "terminal") registeredPanel = def;
        return () => {};
      },
      addCommandCenterItem() {
        return () => {};
      },
      addSettingsScreen() {
        return () => {};
      },
    };
    contribute(mockClient);
    if (!registeredPanel || typeof registeredPanel.Component !== "function") {
      throw new Error('Compiled clientBundle did not register workspace panel "terminal"');
    }

    const darkTheme = {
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

    // Thin React host shell owning tabState for real @getpaseo/plugin/client useTabState().
    function E2EPanelHost({ PanelComponent }) {
      const [tabState, setTabStateInner] = React.useState(() => ({ ...E2E.tabState }));
      const setState = React.useCallback((next) => {
        E2E.tabState = next;
        setTabStateInner(next);
      }, []);
      const tab = React.useMemo(
        () => ({
          setModified() {},
          state: tabState,
          setState,
        }),
        [tabState, setState],
      );
      const panelProps = React.useMemo(
        () => ({
          context: "workspace",
          workspaceId: "ws-browser-e2e",
          params: {},
          revision: 1,
          tab,
          theme: darkTheme,
          host: { id: "host-browser-e2e", label: "CI Daemon" },
          layout: { compact: false, platform: "web" },
        }),
        [tab],
      );
      return React.createElement(PanelComponent, panelProps);
    }

    const rootEl = document.getElementById("root");
    const root = ReactDOMClient.createRoot(rootEl);
    root.render(
      React.createElement(
        "div",
        {
          id: "paseo-retained-panel-sim",
          style: {
            display: "flex",
            flexDirection: "column",
            flex: 1,
            width: "100%",
            height: "100%",
            minWidth: 0,
            minHeight: 0,
          },
        },
        React.createElement(
          pluginClientHost.PluginTranslationProvider,
          { runtime: translationRuntime },
          React.createElement(
            pluginClientHost.PluginClientStateProvider,
            { source: clientStateSource },
            React.createElement(
              pluginClientHost.PluginRpcProvider,
              { invoke: pluginRpcInvoke, subscribe: pluginRpcSubscribe },
              React.createElement(E2EPanelHost, { PanelComponent: registeredPanel.Component }),
            ),
          ),
        ),
      ),
    );
    E2E.mounted = true;
  } catch (err) {
    E2E.mountError = err instanceof Error ? (err.stack || err.message) : String(err);
    console.error("[E2E mount error]", E2E.mountError);
  }
})();
`;
}

/**
 * Private CDP client communicating over Chromium's anonymous --remote-debugging-pipe
 * (NUL-delimited JSON-RPC on fd 3 write / fd 4 read — zero localhost TCP port!).
 */
function createCdpPipeClient(pipeWrite, pipeRead) {
  let nextId = 1;
  let pageSessionId = null;
  let closed = false;
  let rxBuf = Buffer.alloc(0);
  const pending = new Map();
  const consoleLogs = [];
  const pageExceptions = [];

  function handleMessage(msg) {
    if (typeof msg.id === "number") {
      const req = pending.get(msg.id);
      if (req) {
        pending.delete(msg.id);
        if (msg.error) {
          req.reject(
            new Error(`CDP ${req.method} error: ${msg.error.message || JSON.stringify(msg.error)}`),
          );
        } else {
          req.resolve(msg.result);
        }
      }
      return;
    }
    if (msg.method === "Runtime.consoleAPICalled") {
      const text = (msg.params?.args || [])
        .map((arg) => arg.value ?? arg.description ?? "")
        .join(" ");
      consoleLogs.push(`[${msg.params?.type || "log"}] ${text}`);
      if (consoleLogs.length > 80) consoleLogs.shift();
    } else if (msg.method === "Runtime.exceptionThrown") {
      const details = msg.params?.exceptionDetails;
      const desc =
        details?.exception?.description || details?.text || JSON.stringify(details);
      pageExceptions.push(desc);
    }
  }

  pipeRead.on("data", (chunk) => {
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, bufChunk]) : bufChunk;
    let nulIdx;
    while ((nulIdx = rxBuf.indexOf(0)) !== -1) {
      const raw = rxBuf.subarray(0, nulIdx).toString("utf8");
      rxBuf = rxBuf.subarray(nulIdx + 1);
      if (!raw) continue;
      try {
        handleMessage(JSON.parse(raw));
      } catch {
        // ignore malformed partial frame
      }
    }
  });

  const failPending = (reason) => {
    closed = true;
    for (const req of pending.values()) {
      req.reject(new Error(`CDP pipe closed while awaiting ${req.method}: ${reason}`));
    }
    pending.clear();
  };

  pipeRead.on("close", () => failPending("fd 4 EOF"));
  pipeRead.on("error", (err) => failPending(err.message));
  pipeWrite.on("error", (err) => failPending(err.message));

  function sendRaw(method, params = {}, sessionId = undefined) {
    if (closed) {
      return Promise.reject(new Error(`CDP pipe is closed (cannot send ${method})`));
    }
    const id = nextId++;
    const payload = sessionId
      ? { id, sessionId, method, params }
      : { id, method, params };
    const promise = new Promise((resolve, reject) => {
      pending.set(id, { method, resolve, reject });
    });
    const framed = Buffer.concat([
      Buffer.from(JSON.stringify(payload), "utf8"),
      Buffer.from([0]),
    ]);
    pipeWrite.write(framed);
    return withTimeout(promise, 15_000, `CDP ${method}`);
  }

  function sendBrowser(method, params = {}) {
    return sendRaw(method, params, undefined);
  }

  function sendPage(method, params = {}) {
    if (!pageSessionId) {
      return Promise.reject(new Error(`CDP page session not attached before ${method}`));
    }
    return sendRaw(method, params, pageSessionId);
  }

  async function attachToPageTarget() {
    const { targetInfos } = await sendBrowser("Target.getTargets");
    let pageTarget = (targetInfos || []).find((t) => t.type === "page");
    if (!pageTarget) {
      const created = await sendBrowser("Target.createTarget", { url: "about:blank" });
      pageTarget = { targetId: created.targetId };
    }
    const attached = await sendBrowser("Target.attachToTarget", {
      targetId: pageTarget.targetId,
      flatten: true,
    });
    pageSessionId = attached.sessionId;
    return pageSessionId;
  }

  async function evaluate(expression) {
    const res = await sendPage("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        JSON.stringify(res.exceptionDetails);
      throw new Error(`Browser evaluate failed: ${desc}`);
    }
    return res?.result?.value;
  }

  return {
    sendBrowser,
    sendPage,
    attachToPageTarget,
    evaluate,
    consoleLogs,
    pageExceptions,
    close() {
      closed = true;
      try {
        pipeWrite.end();
      } catch {
        // ignore
      }
      try {
        pipeRead.destroy();
      } catch {
        // ignore
      }
    },
  };
}

async function waitFor(label, timeoutMs, predicate, describeOnTimeout) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(100);
  }
  const extra = describeOnTimeout ? await describeOnTimeout().catch(() => "") : "";
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${label}${lastError ? ` (lastError=${lastError.message})` : ""}${extra ? `\nDiagnostics: ${extra}` : ""}`,
  );
}

async function typeTerminalCommandViaCdp(cdp, command) {
  const target = await cdp.evaluate(`(() => {
    const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
    const visibleSurface = surfaces.find((el) => {
      let cur = el;
      while (cur && cur !== document.body) {
        const cs = window.getComputedStyle(cur);
        if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
        cur = cur.parentElement;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 10 && rect.height > 10;
    });
    if (!visibleSurface) return null;
    const canvas = visibleSurface.querySelector("canvas");
    const textarea = visibleSurface.querySelector("textarea.ghostty-ime-input, textarea");
    const rect = (canvas || visibleSurface).getBoundingClientRect();
    if (textarea) textarea.focus();
    return {
      cx: Math.round(rect.left + rect.width / 2),
      cy: Math.round(rect.top + rect.height / 2),
      hasCanvas: Boolean(canvas),
      hasTextarea: Boolean(textarea),
    };
  })()`);

  if (!target || !target.hasCanvas) {
    throw new Error(
      `Could not locate visible terminal surface canvas before typing (got ${JSON.stringify(target)})`,
    );
  }

  await cdp.sendPage("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: target.cx,
    y: target.cy,
    button: "left",
    clickCount: 1,
  });
  await cdp.sendPage("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: target.cx,
    y: target.cy,
    button: "left",
    clickCount: 1,
  });
  await sleep(50);

  await cdp.evaluate(`(() => {
    const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
    const visibleSurface = surfaces.find((el) => {
      let cur = el;
      while (cur && cur !== document.body) {
        const cs = window.getComputedStyle(cur);
        if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
        cur = cur.parentElement;
      }
      return true;
    });
    const textarea = visibleSurface?.querySelector("textarea.ghostty-ime-input, textarea");
    if (textarea && document.activeElement !== textarea) textarea.focus();
    return document.activeElement?.tagName || "";
  })()`);

  for (const ch of command) {
    if (ch === "\n") {
      await cdp.sendPage("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        text: "\r",
        unmodifiedText: "\r",
      });
      await cdp.sendPage("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
    } else {
      let code;
      let vk;
      if (ch >= "a" && ch <= "z") {
        code = `Key${ch.toUpperCase()}`;
        vk = ch.toUpperCase().charCodeAt(0);
      } else if (ch >= "A" && ch <= "Z") {
        code = `Key${ch}`;
        vk = ch.charCodeAt(0);
      } else if (ch >= "0" && ch <= "9") {
        code = `Digit${ch}`;
        vk = ch.charCodeAt(0);
      } else if (ch === " ") {
        code = "Space";
        vk = 32;
      } else if (ch === "-") {
        code = "Minus";
        vk = 189;
      } else if (ch === ".") {
        code = "Period";
        vk = 190;
      } else if (ch === ";") {
        code = "Semicolon";
        vk = 186;
      }
      await cdp.sendPage("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: ch,
        ...(code ? { code } : {}),
        ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
        text: ch,
        unmodifiedText: ch,
      });
      await cdp.sendPage("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: ch,
        ...(code ? { code } : {}),
        ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
      });
    }
  }
}

/**
 * Verifies that each marker exists in REAL restty@0.3.0's libghostty-vt WASM terminal grid
 * using the compiled panel's real Find button and restty's real built-in WASM search bar
 * (.restty-pane-search / .restty-pane-search-input / .restty-pane-search-status)
 * with zero pre-callback payload spying.
 */
async function assertMarkersInResttyWasmFind(cdp, markers, getDiagnostics) {
  const findVisibleSearchExpr = `(() => {
    const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
    const vis = surfaces.find((el) => {
      let cur = el;
      while (cur && cur !== document.body) {
        const cs = window.getComputedStyle(cur);
        if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
        cur = cur.parentElement;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 10 && rect.height > 10;
    });
    if (!vis) return null;
    const root = vis.querySelector(".restty-pane-search");
    const input = root?.querySelector("input.restty-pane-search-input") || vis.querySelector('input:not([type="hidden"])');
    const status = root?.querySelector(".restty-pane-search-status") || null;
    if (!root || !input) return null;
    return {
      open: root.dataset.open === "1",
      inputValue: input.value,
      statusText: (status?.textContent || "").trim(),
      statusActive: status?.dataset.active || "",
      statusComplete: status?.dataset.complete || "",
    };
  })()`;

  const openFindBar = async () => {
    const existing = await cdp.evaluate(findVisibleSearchExpr);
    if (existing?.open) return;

    const clicked = await cdp.evaluate(`(() => {
      const buttons = Array.from(document.querySelectorAll("button"));
      const btn = buttons.find((b) => {
        const aria = (b.getAttribute("aria-label") || "").trim();
        const txt = (b.textContent || "").trim();
        return aria === "Find" || txt === "Find";
      });
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    if (!clicked) {
      throw new Error(`Could not click Find button in toolbar\nDiagnostics: ${await getDiagnostics()}`);
    }

    await waitFor(
      "restty WASM Find search bar (.restty-pane-search[data-open='1']) to open",
      5_000,
      async () => {
        const state = await cdp.evaluate(findVisibleSearchExpr);
        return state?.open ? state : null;
      },
      getDiagnostics,
    );
  };

  const dispatchSearchKey = async (key, code, vk) => {
    await cdp.sendPage("Input.dispatchKeyEvent", {
      type: "keyDown",
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
    await cdp.sendPage("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
  };

  const closeFindBar = async () => {
    await cdp.evaluate(`(() => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const vis = surfaces.find((el) => {
        let cur = el;
        while (cur && cur !== document.body) {
          const cs = window.getComputedStyle(cur);
          if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
          cur = cur.parentElement;
        }
        return true;
      });
      const root = vis?.querySelector(".restty-pane-search");
      const clearBtn = Array.from(root?.querySelectorAll("button.restty-pane-search-button") || []).find(
        (b) => (b.textContent || "").trim() === "Clear",
      );
      if (clearBtn && !clearBtn.disabled) clearBtn.click();
      const input = root?.querySelector("input.restty-pane-search-input");
      if (input) input.focus();
    })()`);
    await dispatchSearchKey("Escape", "Escape", 27);
    await sleep(50);
  };

  await openFindBar();
  try {
    for (const marker of markers) {
      const setQueryViaInput = async (useInsertText) => {
        await cdp.evaluate(`(() => {
          const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
          const vis = surfaces.find((el) => {
            let cur = el;
            while (cur && cur !== document.body) {
              const cs = window.getComputedStyle(cur);
              if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
              cur = cur.parentElement;
            }
            return true;
          });
          const input = vis?.querySelector("input.restty-pane-search-input");
          if (!input) throw new Error("restty search input (.restty-pane-search-input) disappeared");
          input.focus();
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
          if (setter) setter.call(input, "");
          else input.value = "";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        if (useInsertText) {
          await cdp.sendPage("Input.insertText", { text: marker });
        }
      };

      await setQueryViaInput(true);
      let lastRescanAt = Date.now();
      let enterPressedForSelection = false;

      await waitFor(
        `restty WASM Find UI match "1/1" for marker ${JSON.stringify(marker)}`,
        STEP_TIMEOUT_MS,
        async () => {
          const state = await cdp.evaluate(findVisibleSearchExpr);
          if (!state || !state.open) return null;
          if (state.statusComplete === "1" && state.statusText === "1/1") {
            return state;
          }
          if (state.statusComplete === "1" && state.statusText === "1" && !enterPressedForSelection) {
            enterPressedForSelection = true;
            await cdp.evaluate(`(() => {
              const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
              const vis = surfaces.find((el) => {
                let cur = el;
                while (cur && cur !== document.body) {
                  const cs = window.getComputedStyle(cur);
                  if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
                  cur = cur.parentElement;
                }
                return true;
              });
              const input = vis?.querySelector("input.restty-pane-search-input");
              if (input) input.focus();
            })()`);
            await dispatchSearchKey("Enter", "Enter", 13);
            return null;
          }
          if (state.statusComplete === "1" && state.statusText === "0" && Date.now() - lastRescanAt >= 250) {
            lastRescanAt = Date.now();
            enterPressedForSelection = false;
            await setQueryViaInput(true);
          }
          return null;
        },
        async () => {
          const searchState = await cdp.evaluate(findVisibleSearchExpr).catch(() => null);
          return `searchState=${JSON.stringify(searchState)}\n${await getDiagnostics()}`;
        },
      );
    }
  } finally {
    await closeFindBar();
  }
}

/**
 * Node-side WebSocket security self-test helper (R7-M3 + R8-L1).
 */
async function runWsSecuritySelfTests(NodeWebSocket, wsUrl, bridgeToken) {
  const openRawWs = () =>
    withTimeout(
      new Promise((resolve, reject) => {
        const ws = new NodeWebSocket(wsUrl);
        ws.once("open", () => resolve(ws));
        ws.once("error", reject);
      }),
      5_000,
      "WS security test connect",
    );

  const expectRejectedHello = async (helloPayload, expectedReason) => {
    const ws = await openRawWs();
    try {
      const result = await withTimeout(
        new Promise((resolve, reject) => {
          let rejectedMsg = null;
          ws.on("message", (data, isBinary) => {
            if (!isBinary) {
              try {
                const parsed = JSON.parse(data.toString("utf8"));
                if (parsed.type === "hello.rejected") rejectedMsg = parsed;
              } catch {
                // ignore
              }
            }
          });
          ws.once("close", (code) => resolve({ code, rejectedMsg }));
          ws.once("error", reject);
          ws.send(JSON.stringify(helloPayload));
        }),
        5_000,
        `WS hello.rejected (${expectedReason})`,
      );
      if (
        result.code !== 4001 ||
        result.rejectedMsg?.type !== "hello.rejected" ||
        result.rejectedMsg?.reason !== expectedReason ||
        !Array.isArray(result.rejectedMsg?.accepts) ||
        !result.rejectedMsg.accepts.includes("password")
      ) {
        throw new Error(
          `Expected WS hello.rejected (${expectedReason}) + close 4001, got ${JSON.stringify(result)}`,
        );
      }
    } finally {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  };

  // (a) Unauthenticated hello -> hello.rejected (password_required) + close 4001
  await expectRejectedHello(
    { type: "hello", clientId: "sec-unauth", clientType: "browser", protocolVersion: 1 },
    "password_required",
  );

  // (b) Wrong token hello -> hello.rejected (incorrect_password) + close 4001
  await expectRejectedHello(
    {
      type: "hello",
      clientId: "sec-wrong",
      clientType: "browser",
      protocolVersion: 1,
      auth: { kind: "localCredential", token: "0".repeat(bridgeToken.length) },
    },
    "incorrect_password",
  );

  // (c) Authenticated disallowed RPC method -> rpc_error (access_denied)
  // (d) Authenticated >512 KiB inbound WS frame -> close 1009 (Message Too Big)
  const ws = await openRawWs();
  try {
    const serverInfoPromise = withTimeout(
      new Promise((resolve, reject) => {
        const onMsg = (data, isBinary) => {
          if (isBinary) return;
          const parsed = JSON.parse(data.toString("utf8"));
          if (parsed.type === "session" && parsed.message?.payload?.status === "server_info") {
            ws.off("message", onMsg);
            resolve(parsed);
          }
        };
        ws.on("message", onMsg);
        ws.once("error", reject);
      }),
      5_000,
      "WS security test server_info",
    );
    ws.send(
      JSON.stringify({
        type: "hello",
        clientId: "sec-auth",
        clientType: "browser",
        protocolVersion: 1,
        auth: { kind: "localCredential", token: bridgeToken },
      }),
    );
    await serverInfoPromise;

    const disallowedReqId = randomUUID();
    const disallowedErrPromise = withTimeout(
      new Promise((resolve, reject) => {
        const onMsg = (data, isBinary) => {
          if (isBinary) return;
          const parsed = JSON.parse(data.toString("utf8"));
          if (
            parsed.type === "session" &&
            parsed.message?.type === "rpc_error" &&
            parsed.message?.payload?.requestId === disallowedReqId
          ) {
            ws.off("message", onMsg);
            resolve(parsed.message.payload);
          }
        };
        ws.on("message", onMsg);
        ws.once("error", reject);
      }),
      5_000,
      "WS security test access_denied rpc_error",
    );
    ws.send(
      JSON.stringify({
        type: "session",
        message: {
          type: "plugin.rpc.invoke.request",
          requestId: disallowedReqId,
          pluginId: EXPECTED_PLUGIN_ID,
          method: "paseo.settings.write",
          input: {},
        },
      }),
    );
    const disallowedPayload = await disallowedErrPromise;
    if (disallowedPayload.code !== "access_denied") {
      throw new Error(
        `Expected disallowed RPC method to return rpc_error code="access_denied", got ${JSON.stringify(disallowedPayload)}`,
      );
    }

    const oversizedCloseCode = await withTimeout(
      new Promise((resolve) => {
        ws.once("close", (code) => resolve(code));
        ws.once("error", () => {});
        ws.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "plugin.rpc.invoke.request",
              requestId: randomUUID(),
              pluginId: EXPECTED_PLUGIN_ID,
              method: "ghostty.session.write",
              input: { sessionId: "x", data: "A".repeat(MAX_WS_INBOUND_BYTES + 1024) },
            },
          }),
        );
      }),
      5_000,
      "WS security test oversized frame close 1009",
    );
    if (oversizedCloseCode !== 1009) {
      throw new Error(
        `Expected >512 KiB inbound WS frame to close with 1009, got ${oversizedCloseCode}`,
      );
    }
  } finally {
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
}

async function main() {
  console.log(`=== Paseo Ghostty Terminal Real Headless Browser E2E (target=${TARGET_DIR}) ===`);

  if (process.platform === "win32") {
    pass("Headless Chromium browser E2E skipped on win32");
    return;
  }

  const chromePath = findChromeBinary();
  const req = createRequire(import.meta.url);
  const serverEntry = req.resolve("@getpaseo/server");
  const pluginsDir = path.join(path.dirname(serverEntry), "plugins");
  const { WebSocketServer, WebSocket: NodeWebSocket } = req("ws");

  const { compileDirectoryPlugin } = await import(
    pathToFileURL(path.join(pluginsDir, "compiler-build.js")).href
  );
  const { loadEsbuild } = await import(
    pathToFileURL(path.join(pluginsDir, "compiler-esbuild.js")).href
  );
  const {
    PluginFrameOpcode,
    encodePluginEventFrame,
    encodePluginOutputFrame,
    decodePluginFrame,
  } = await import(pathToFileURL(req.resolve("@getpaseo/protocol/binary-frames/plugin")).href);

  // 1. Compile REAL production clientBundle & serverBundle for target directory.
  const compiled = await compileDirectoryPlugin(TARGET_DIR, PASEO_VERSION);
  const { manifest, clientBundle, serverBundle } = compiled;
  if (manifest?.id !== EXPECTED_PLUGIN_ID || !clientBundle || !serverBundle) {
    throw new Error(`compileDirectoryPlugin produced unexpected output for ${TARGET_DIR}`);
  }

  // 2. Bundle React 19 + ReactDOM + zod + REAL Paseo 0.18.2 client SDK, host providers, and DaemonClient
  //    in a SINGLE esbuild invocation so React and PluginRpcContext are singletons.
  const esbuild = loadEsbuild();
  const hostRuntimeBuild = await esbuild.build({
    stdin: {
      contents: [
        'import * as React from "react";',
        'import * as ReactDOMClient from "react-dom/client";',
        'import * as ReactJsxRuntime from "react/jsx-runtime";',
        'import * as zod from "zod";',
        'import * as pluginShared from "@getpaseo/plugin";',
        'import * as pluginClient from "@getpaseo/plugin/client";',
        'import * as pluginClientHost from "@getpaseo/plugin/client/host";',
        'import { DaemonClient } from "@getpaseo/client/internal/daemon-client";',
        'window.__PASEO_HOST_DEPS__ = { React, ReactDOMClient, ReactJsxRuntime, zod, pluginShared, pluginClient, pluginClientHost, DaemonClient };',
      ].join("\n"),
      resolveDir: REPO_ROOT,
      loader: "js",
    },
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    define: {
      "process.env.NODE_ENV": '"development"',
    },
    write: false,
  });
  const hostRuntimeJs = hostRuntimeBuild.outputFiles[0].text;

  // 3. Fork Paseo's ACTUAL plugin-process.js subprocess with compiled serverBundle.
  const workerPath = fs.realpathSync(path.join(pluginsDir, "plugin-process.js"));
  const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-browser-e2e-settings-"));
  const chromeProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-browser-e2e-chrome-"));
  const tmpWorkspaceDir = fs.realpathSync(os.tmpdir());

  const child = fork(workerPath, [], {
    serialization: "advanced",
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });

  let workerStderr = "";
  child.stderr?.on("data", (chunk) => {
    workerStderr = (workerStderr + chunk.toString("utf8")).slice(-4096);
  });

  const pendingRequests = new Map();
  const subscriptionListeners = new Map();
  let resolveWorkerReady;
  let rejectWorkerReady;
  const workerReadyPromise = new Promise((resolve, reject) => {
    resolveWorkerReady = resolve;
    rejectWorkerReady = reject;
  });
  const workerClosePromise = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  function sendSession(message) {
    if (!child.connected) return;
    child.send({
      type: "paseo_frame",
      isBinary: false,
      data: JSON.stringify({ type: "session", message }),
    });
  }

  child.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "paseo_frame" && !msg.isBinary && typeof msg.data === "string") {
      let frame;
      try {
        frame = JSON.parse(msg.data);
      } catch {
        return;
      }
      if (frame.type === "hello") {
        sendSession({
          type: "status",
          payload: {
            status: "server_info",
            serverId: "browser-e2e",
            version: PASEO_VERSION,
            features: { ownedSubscriptions: true, pluginSubscriptions: true },
          },
        });
      } else if (frame.type === "session" && frame.message?.type === "fetch_workspaces_request") {
        sendSession({
          type: "fetch_workspaces_response",
          payload: {
            requestId: frame.message.requestId,
            entries: [
              {
                id: "ws-browser-e2e",
                projectId: "proj-browser-e2e",
                projectDisplayName: "Browser E2E",
                projectRootPath: tmpWorkspaceDir,
                workspaceDirectory: tmpWorkspaceDir,
                projectKind: "directory",
                workspaceKind: "directory",
                name: "browser-e2e",
                status: "done",
                activityAt: null,
                scripts: [],
                gitRuntime: null,
                githubRuntime: null,
              },
            ],
            pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
          },
        });
      }
      return;
    }
    if (msg.type === "ready") {
      resolveWorkerReady(msg);
      return;
    }
    if (msg.type === "fatal") {
      const err = new Error(`Paseo plugin worker fatal: ${msg.error}`);
      rejectWorkerReady(err);
      for (const reqEntry of pendingRequests.values()) reqEntry.reject(err);
      pendingRequests.clear();
      return;
    }
    if (msg.type === "result" && typeof msg.requestId === "string") {
      const pending = pendingRequests.get(msg.requestId);
      if (pending) {
        pendingRequests.delete(msg.requestId);
        pending.resolve(msg.output);
      }
      return;
    }
    if (msg.type === "error" && typeof msg.requestId === "string") {
      const pending = pendingRequests.get(msg.requestId);
      if (pending) {
        pendingRequests.delete(msg.requestId);
        pending.reject(new Error(msg.error || "Unknown plugin worker RPC error"));
      }
      return;
    }
    if (msg.type === "subscription.event" && typeof msg.subscriptionId === "string") {
      const listener = subscriptionListeners.get(msg.subscriptionId);
      if (listener) listener.onEvent(msg.event);
      return;
    }
    if (msg.type === "subscription.closed" && typeof msg.subscriptionId === "string") {
      const listener = subscriptionListeners.get(msg.subscriptionId);
      if (listener) {
        subscriptionListeners.delete(msg.subscriptionId);
        listener.onClosed(msg.error);
      }
    }
  });

  child.once("exit", (code, signal) => {
    const err = new Error(
      `Paseo plugin worker exited unexpectedly (code=${code}, signal=${signal}, stderr=${workerStderr.trim()})`,
    );
    rejectWorkerReady(err);
    for (const reqEntry of pendingRequests.values()) reqEntry.reject(err);
    pendingRequests.clear();
  });

  function invokeWorkerRpc(method, input) {
    const requestId = randomUUID();
    const promise = new Promise((resolve, reject) => {
      pendingRequests.set(requestId, { resolve, reject });
    });
    child.send({ type: "invoke", requestId, method, input });
    return withTimeout(promise, WORKER_TIMEOUT_MS, `worker RPC ${method}`);
  }

  async function openWorkerSubscription(method, input, handlers) {
    const requestId = randomUUID();
    const subscriptionId = randomUUID();
    subscriptionListeners.set(subscriptionId, {
      onEvent: handlers.onEvent,
      onClosed: handlers.onClosed ?? (() => {}),
    });
    const ackPromise = new Promise((resolve, reject) => {
      pendingRequests.set(requestId, { resolve, reject });
    });
    child.send({ type: "subscribe", requestId, subscriptionId, method, input });
    try {
      await withTimeout(ackPromise, WORKER_TIMEOUT_MS, `worker subscribe ${method}`);
    } catch (err) {
      subscriptionListeners.delete(subscriptionId);
      throw err;
    }
    return {
      subscriptionId,
      unsubscribe() {
        subscriptionListeners.delete(subscriptionId);
        if (child.connected) {
          child.send({ type: "unsubscribe", subscriptionId });
        }
      },
    };
  }

  let httpServer = null;
  let wss = null;
  let chromeProc = null;
  let cdp = null;

  // Per-run random 256-bit capability token injected privately via CDP (never in HTML/URLs).
  const bridgeToken = randomBytes(32).toString("hex");
  const expectedTokenBuf = Buffer.from(bridgeToken, "utf8");

  function isAuthorizedToken(providedToken) {
    if (typeof providedToken !== "string") return false;
    const providedBuf = Buffer.from(providedToken, "utf8");
    if (providedBuf.length !== expectedTokenBuf.length) return false;
    return timingSafeEqual(providedBuf, expectedTokenBuf);
  }

  let wsConnectionCount = 0;
  let activeBrowserWs = null;
  let binaryOutputFrameCount = 0;
  let binaryEventFrameCount = 0;
  const createdSessionIds = [];
  const closedSessionIds = [];
  const writeSessionIds = [];
  const resizeRpcCalls = [];
  const ackInitialCalls = [];
  const confirmHandoverCalls = [];
  const loadedFonts = [];
  const offsetGapEvents = [];
  const continueSubEvents = [];
  const faultState = {
    rejectNextOutputSub: false,
    excludeSessionId: null,
    triggeredCount: 0,
  };

  function sendWsJson(ws, payload) {
    if (ws.readyState === NodeWebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function sendWsSessionMsg(ws, message) {
    sendWsJson(ws, { type: "session", message });
  }

  function sendWsRpcError(ws, requestId, requestType, error, code = "handler_error") {
    sendWsSessionMsg(ws, {
      type: "rpc_error",
      payload: { requestId, requestType, error, code },
    });
  }

  try {
    child.send({
      type: "initialize",
      pluginId: EXPECTED_PLUGIN_ID,
      bundle: serverBundle,
      appVersion: PASEO_VERSION,
      pluginDirectory: TARGET_DIR,
      settingsDirectory: settingsDir,
    });
    await withTimeout(workerReadyPromise, WORKER_TIMEOUT_MS, "plugin-process ready");

    // 4. Start minimal static HTTP server + REAL Paseo 0.18.2 JSON+binary WebSocket bridge on /ws.
    const bootstrapJs = buildBrowserBootstrapScript(tmpWorkspaceDir);
    const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Paseo Ghostty Terminal Browser E2E</title>
  <style>
    html, body, #root {
      margin: 0;
      padding: 0;
      width: 100vw;
      height: 100vh;
      overflow: hidden;
      background: #111318;
      color: #e6edf3;
      font-family: system-ui, -apple-system, sans-serif;
    }
    #root {
      display: flex;
      flex-direction: column;
    }
  </style>
</head>
<body>
  <div id="root"></div>
  <script src="/host-runtime.js"></script>
  <script src="/bootstrap.js"></script>
</body>
</html>`;

    httpServer = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && reqUrl.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(indexHtml);
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/host-runtime.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(hostRuntimeJs);
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/bootstrap.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(bootstrapJs);
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/client-bundle.js") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(clientBundle);
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
    });

    wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_INBOUND_BYTES });

    httpServer.on("upgrade", (req, socket, head) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (reqUrl.pathname !== "/ws") {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    });

    const handlePluginInvoke = async (ws, requestId, pluginId, method, input) => {
      if (pluginId !== EXPECTED_PLUGIN_ID || typeof method !== "string" || !ALLOWED_RPC_METHODS.has(method)) {
        sendWsRpcError(
          ws,
          requestId,
          "plugin.rpc.invoke.request",
          `Disallowed RPC method: ${String(pluginId)}.${String(method)}`,
          "access_denied",
        );
        return;
      }
      try {
        const output = await invokeWorkerRpc(method, input);
        if (method === "ghostty.session.create" && output?.sessionId) {
          createdSessionIds.push(output.sessionId);
        } else if (method === "ghostty.session.close" && input?.sessionId) {
          closedSessionIds.push(input.sessionId);
        } else if (method === "ghostty.session.write" && input?.sessionId) {
          writeSessionIds.push({ sessionId: input.sessionId, data: input.data, replyId: input.replyId ?? null });
        } else if (method === "ghostty.session.resize" && input?.sessionId) {
          resizeRpcCalls.push({
            sessionId: input.sessionId,
            cols: input.cols,
            rows: input.rows,
            ok: Boolean(output?.ok),
          });
        } else if (method === "ghostty.session.ack-initial" && input?.sessionId) {
          ackInitialCalls.push({
            sessionId: input.sessionId,
            streamGeneration: input.streamGeneration,
            appliedOffset: input.appliedOffset,
            ok: Boolean(output?.ok),
          });
        } else if (method === "ghostty.session.confirm-handover" && input?.sessionId) {
          confirmHandoverCalls.push({
            sessionId: input.sessionId,
            ok: Boolean(output?.ok),
            confirmed: Boolean(output?.confirmed),
            reason: output?.reason ?? null,
          });
        } else if (method === "ghostty.fonts.read" && output instanceof Uint8Array) {
          loadedFonts.push({ id: input?.id, bytes: output.byteLength });
        }

        if (ws.readyState !== NodeWebSocket.OPEN) return;
        if (output instanceof Uint8Array) {
          binaryOutputFrameCount += 1;
          ws.send(encodePluginOutputFrame(requestId, output));
        } else {
          sendWsSessionMsg(ws, {
            type: "plugin.rpc.invoke.response",
            payload: { requestId, output },
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sendWsRpcError(ws, requestId, "plugin.rpc.invoke.request", `Request failed: ${message}`, "handler_error");
      }
    };

    wss.on("connection", (ws) => {
      let authenticated = false;
      let isBrowserClient = false;
      const connSubs = new Map();

      // Prevent unhandled socket/maxPayload RangeError crashes during security tests.
      ws.on("error", () => {});

      const cleanupConnSubs = () => {
        for (const subEntry of connSubs.values()) {
          subEntry.cleanup();
        }
        connSubs.clear();
        if (activeBrowserWs === ws) {
          activeBrowserWs = null;
        }
      };
      ws.on("close", cleanupConnSubs);

      ws.on("message", async (rawData, isBinary) => {
        try {
          if (isBinary) {
            if (!authenticated) {
              sendWsJson(ws, {
                type: "hello.rejected",
                reason: "password_required",
                accepts: ["password"],
              });
              ws.close(4001, "Password required");
              return;
            }
            const bytes =
              rawData instanceof Uint8Array
                ? rawData
                : Array.isArray(rawData)
                  ? Buffer.concat(rawData)
                  : new Uint8Array(rawData);
            const frame = decodePluginFrame(bytes);
            if (frame?.opcode === PluginFrameOpcode.Input) {
              await handlePluginInvoke(ws, frame.requestId, frame.pluginId, frame.method, frame.payload);
            }
            return;
          }

          const envelope = JSON.parse(rawData.toString("utf8"));
          if (envelope.type === "ping") {
            sendWsJson(ws, { type: "pong" });
            return;
          }

          if (envelope.type === "hello") {
            const tokenOk =
              envelope.auth?.kind === "localCredential" &&
              isAuthorizedToken(envelope.auth.token);
            if (!tokenOk) {
              const hasAuth = Boolean(envelope.auth);
              sendWsJson(ws, {
                type: "hello.rejected",
                reason: hasAuth ? "incorrect_password" : "password_required",
                accepts: ["password"],
              });
              ws.close(4001, hasAuth ? "Incorrect password" : "Password required");
              return;
            }
            authenticated = true;
            if (envelope.clientId === "browser-e2e") {
              isBrowserClient = true;
              wsConnectionCount += 1;
              activeBrowserWs = ws;
            }
            sendWsSessionMsg(ws, {
              type: "status",
              payload: {
                status: "server_info",
                protocolVersion: 1,
                serverId: "browser-e2e",
                version: PASEO_VERSION,
                features: { ownedSubscriptions: true, pluginSubscriptions: true },
              },
            });
            return;
          }

          if (!authenticated) {
            sendWsJson(ws, {
              type: "hello.rejected",
              reason: "password_required",
              accepts: ["password"],
            });
            ws.close(4001, "Password required");
            return;
          }

          if (envelope.type !== "session" || !envelope.message || typeof envelope.message !== "object") {
            return;
          }

          const msg = envelope.message;
          if (msg.type === "plugin.rpc.invoke.request") {
            await handlePluginInvoke(ws, msg.requestId, msg.pluginId, msg.method, msg.input);
            return;
          }

          if (msg.type === "plugin.rpc.subscribe.request") {
            const { requestId, pluginId, method, input } = msg;
            if (
              pluginId !== EXPECTED_PLUGIN_ID ||
              typeof method !== "string" ||
              !ALLOWED_SUB_METHODS.has(method)
            ) {
              sendWsRpcError(
                ws,
                requestId,
                msg.type,
                `Disallowed subscription method: ${String(pluginId)}.${String(method)}`,
                "access_denied",
              );
              return;
            }

            // Fault injection for Step B (handover rollback on staging output subscription failure).
            if (
              faultState.rejectNextOutputSub &&
              method === "ghostty.session.output" &&
              input?.sessionId !== faultState.excludeSessionId
            ) {
              faultState.rejectNextOutputSub = false;
              faultState.triggeredCount += 1;
              sendWsRpcError(
                ws,
                requestId,
                msg.type,
                "Request failed: Injected E2E staging output subscription failure",
                "handler_error",
              );
              return;
            }

            let cleaned = false;
            let liveSent = false;
            let workerSub = null;
            let wireSubId = null;
            const bufferedEvents = [];

            const emitSubEvent = (event) => {
              if (cleaned || !wireSubId || ws.readyState !== NodeWebSocket.OPEN) return;
              if (event instanceof Uint8Array) {
                binaryEventFrameCount += 1;
                ws.send(encodePluginEventFrame(wireSubId, event));
              } else {
                sendWsSessionMsg(ws, {
                  type: "plugin.rpc.event",
                  payload: { subscriptionId: wireSubId, event },
                });
              }
            };

            const cleanup = () => {
              if (cleaned) return;
              cleaned = true;
              if (wireSubId) connSubs.delete(wireSubId);
              if (workerSub) {
                workerSub.unsubscribe();
                workerSub = null;
              }
            };

            try {
              workerSub = await openWorkerSubscription(method, input, {
                onEvent(event) {
                  if (cleaned) return;
                  if (!liveSent) {
                    bufferedEvents.push(event);
                    return;
                  }
                  emitSubEvent(event);
                },
                onClosed(error) {
                  if (cleaned) return;
                  if (!liveSent && wireSubId) {
                    liveSent = true;
                    for (const pendingEvt of bufferedEvents) emitSubEvent(pendingEvt);
                    bufferedEvents.length = 0;
                  }
                  if (wireSubId && ws.readyState === NodeWebSocket.OPEN) {
                    sendWsSessionMsg(ws, {
                      type: "plugin.rpc.closed",
                      payload: {
                        subscriptionId: wireSubId,
                        ...(error !== undefined ? { error } : {}),
                      },
                    });
                  }
                  cleaned = true;
                  if (wireSubId) connSubs.delete(wireSubId);
                  workerSub = null;
                },
              });

              if (cleaned || ws.readyState !== NodeWebSocket.OPEN) {
                workerSub.unsubscribe();
                workerSub = null;
                return;
              }

              wireSubId = workerSub.subscriptionId;
              connSubs.set(wireSubId, { cleanup });

              if (method === "ghostty.session.output" && input?.mode === "continue") {
                continueSubEvents.push({
                  sessionId: input.sessionId,
                  fromOffset: input.fromOffset,
                  subscriptionId: wireSubId,
                  wsConnectionCount,
                });
              }

              // Send plugin.rpc.subscribe.response BEFORE flushing any buffered events
              // (matches Paseo server/session.js:1993-2027).
              sendWsSessionMsg(ws, {
                type: "plugin.rpc.subscribe.response",
                payload: { requestId, subscriptionId: wireSubId },
              });
              liveSent = true;
              for (const pendingEvt of bufferedEvents) {
                emitSubEvent(pendingEvt);
              }
              bufferedEvents.length = 0;
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              if (method === "ghostty.session.output" && message.includes("ERR_OFFSET_GAP:")) {
                offsetGapEvents.push({
                  sessionId: input?.sessionId,
                  fromOffset: input?.fromOffset,
                  mode: input?.mode,
                  error: message,
                  wsConnectionCount,
                  isBrowserClient,
                });
              }
              sendWsRpcError(ws, requestId, msg.type, `Request failed: ${message}`, "handler_error");
              cleanup();
            }
            return;
          }

          if (msg.type === "subscription.release.request") {
            const subEntry = connSubs.get(msg.subscriptionId);
            if (subEntry) {
              subEntry.cleanup();
            }
            sendWsSessionMsg(ws, {
              type: "subscription.release.response",
              payload: { requestId: msg.requestId, subscriptionId: msg.subscriptionId },
            });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`[WS bridge error] ${message}`);
        }
      });
    });

    await new Promise((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;

    // === Security Self-Tests (R7-M3 + R8-L1): WS hello.rejected (4001), access_denied, >512 KiB (1009) ===
    await runWsSecuritySelfTests(NodeWebSocket, wsUrl, bridgeToken);

    // 5. Launch Headless Chrome strictly over private anonymous --remote-debugging-pipe (fds 3 & 4, ZERO TCP port!).
    const chromeArgs = [
      "--headless=new",
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-crash-reporter",
      "--disable-breakpad",
      "--mute-audio",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--enable-webgl",
      "--ignore-gpu-blocklist",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--window-size=1280,800",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
      "--remote-debugging-pipe",
      `--user-data-dir=${chromeProfileDir}`,
      "about:blank",
    ];
    console.log(`Launching headless browser via private --remote-debugging-pipe: ${chromePath}`);
    chromeProc = spawn(chromePath, chromeArgs, {
      stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    });

    let chromeStderr = "";
    chromeProc.stderr?.on("data", (chunk) => {
      chromeStderr = (chromeStderr + chunk.toString("utf8")).slice(-4096);
    });

    cdp = createCdpPipeClient(chromeProc.stdio[3], chromeProc.stdio[4]);
    try {
      await cdp.attachToPageTarget();
    } catch (err) {
      throw new Error(
        `Failed to attach to Chromium over --remote-debugging-pipe: ${err instanceof Error ? err.message : String(err)} (chromeStderr=${chromeStderr.trim()})`,
      );
    }
    await cdp.sendPage("Runtime.enable");
    await cdp.sendPage("Page.enable");
    // HiDPI (2x Retina) viewport reproducing macOS Desktop DPR scaling.
    await cdp.sendPage("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 2,
      mobile: false,
    });

    // Inject the 256-bit capability token PRIVATELY into Chromium before navigation (never in HTML/URLs!),
    // and simulate navigator.maxTouchPoints = 1 (reproducing macOS Sidecar/touch where restty skips nativeScrollHost).
    await cdp.sendPage("Page.addScriptToEvaluateOnNewDocument", {
      source: [
        `Object.defineProperty(window, "__PASEO_E2E_TOKEN__", { value: ${JSON.stringify(bridgeToken)}, writable: false, configurable: false, enumerable: false });`,
        `try { Object.defineProperty(Navigator.prototype, "maxTouchPoints", { get: () => 1, configurable: true }); } catch { try { Object.defineProperty(navigator, "maxTouchPoints", { get: () => 1, configurable: true }); } catch {} }`,
      ].join("\n"),
    });

    pass(
      "Browser E2E security gates verified (private --remote-debugging-pipe fds 3/4, 256-bit localCredential token via Page.addScriptToEvaluateOnNewDocument, WS hello.rejected -> 4001, disallowed RPC -> access_denied, >512 KiB WS -> 1009)",
    );

    const getDiagnostics = async () => {
      const pageState = await cdp
        .evaluate(`(() => ({
          mounted: window.__paseoE2E?.mounted,
          mountError: window.__paseoE2E?.mountError,
          tabState: window.__paseoE2E?.tabState,
          toasts: window.__paseoE2E?.toasts,
          connectionStatuses: window.__paseoE2E?.connectionStatuses,
          activeSubStates: window.__paseoE2E?.activeSubStates,
          activeOutputSub: window.__paseoE2E?.getActiveOutputSubInfo?.(),
          sameCanvas: window.__paseoE2E?.isSameCanvasAsOriginal?.(),
          bodyText: (document.body?.innerText || "").slice(0, 600),
          canvases: Array.from(document.querySelectorAll("canvas")).map((c) => ({
            w: c.width,
            h: c.height,
            rect: c.getBoundingClientRect().toJSON(),
          })),
        }))()`)
        .catch(() => null);
      const latestSessionId = pageState?.tabState?.sessionId || createdSessionIds[0] || null;
      const serverSessionInfo = latestSessionId
        ? await invokeWorkerRpc("ghostty.session.get", { sessionId: latestSessionId }).catch(() => null)
        : null;
      return JSON.stringify({
        pageState,
        serverSessionInfo,
        wsConnectionCount,
        binaryOutputFrameCount,
        binaryEventFrameCount,
        createdSessionIds,
        closedSessionIds,
        resizeRpcCalls,
        ackInitialCalls,
        confirmHandoverCalls,
        offsetGapEvents,
        continueSubEvents,
        loadedFontsCount: loadedFonts.length,
        faultState,
        pageExceptions: cdp.pageExceptions,
        consoleTail: cdp.consoleLogs.slice(-15),
        workerStderr: workerStderr.slice(-500),
        chromeStderr: chromeStderr.slice(-500),
      });
    };

    await cdp.sendPage("Page.navigate", { url: `${baseUrl}/` });

    // === Step A: Real Paseo 0.18.2 DaemonClient + PluginRpcProvider + binary WS (0x20/0x21) + real restty WASM ===
    const stepAReady = await waitFor(
      "Step A: mounted GhosttyTerminalPanel via real Paseo PluginRpcProvider + DaemonClient with WebGL2 canvas, binary WS fonts, live PTY, and ack-initial",
      STEP_TIMEOUT_MS,
      async () => {
        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          if (!e2e) return null;
          if (e2e.mountError) throw new Error("Browser mountError: " + e2e.mountError);
          const bodyText = document.body?.innerText || "";
          const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
          const visibleCanvas = surfaces
            .map((s) => s.querySelector("canvas"))
            .find((c) => c && c.width > 0 && c.height > 0 && c.getBoundingClientRect().width > 50 && c.getBoundingClientRect().height > 50);
          const sessionId = e2e.tabState?.sessionId || null;
          const backendMatch = /(WebGPU|WebGL2)/.exec(bodyText);
          const unavailable = bodyText.includes("GPU renderer unavailable");
          const outSub = e2e.getActiveOutputSubInfo();
          return {
            mounted: e2e.mounted,
            sessionId,
            backend: backendMatch ? backendMatch[1] : null,
            unavailable,
            outputLive: outSub?.status === "live",
            canvasWidth: visibleCanvas?.width || 0,
            canvasHeight: visibleCanvas?.height || 0,
          };
        })()`);
        if (snap?.unavailable) {
          throw new Error("Real restty@0.3.0 reported GPU renderer unavailable in headless Chrome");
        }
        const ackOk =
          snap?.sessionId &&
          ackInitialCalls.some((a) => a.sessionId === snap.sessionId && a.ok === true);
        if (
          snap &&
          snap.mounted &&
          snap.sessionId &&
          snap.backend &&
          snap.outputLive &&
          snap.canvasWidth > 0 &&
          snap.canvasHeight > 0 &&
          loadedFonts.length >= 1 &&
          binaryOutputFrameCount >= 1 &&
          binaryEventFrameCount >= 1 &&
          ackOk
        ) {
          return snap;
        }
        return null;
      },
      getDiagnostics,
    );

    const initialSessionId = stepAReady.sessionId;
    const totalFontBytes = loadedFonts.reduce((acc, f) => acc + f.bytes, 0);

    const inspectFullBleedLayout = () =>
      cdp.evaluate(`(() => {
        const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
        const surface = surfaces.find((el) => {
          let cur = el;
          while (cur && cur !== document.body) {
            const cs = window.getComputedStyle(cur);
            if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
            cur = cur.parentElement;
          }
          const rect = el.getBoundingClientRect();
          return rect.width > 10 && rect.height > 10;
        });
        if (!surface) return null;
        const pane = surface.querySelector(".pane");
        const canvas = surface.querySelector("canvas");
        const ime = surface.querySelector("textarea");
        const sRect = surface.getBoundingClientRect();
        const cRect = canvas ? canvas.getBoundingClientRect() : null;
        const bodyText = document.body?.innerText || "";
        const gridMatch = /(\\d+)\\s*[×x]\\s*(\\d+)/.exec(bodyText);
        return {
          dpr: window.devicePixelRatio,
          maxTouchPoints: navigator.maxTouchPoints,
          surfaceRect: { x: sRect.left, y: sRect.top, width: sRect.width, height: sRect.height },
          canvasRect: cRect ? { x: cRect.left, y: cRect.top, width: cRect.width, height: cRect.height } : null,
          canvasWidth: canvas?.width || 0,
          canvasHeight: canvas?.height || 0,
          canvasClasses: canvas ? Array.from(canvas.classList) : [],
          imeClasses: ime ? Array.from(ime.classList) : [],
          paneClasses: pane ? Array.from(pane.classList) : [],
          paneBackground: pane ? window.getComputedStyle(pane).backgroundColor : null,
          gridCols: gridMatch ? Number(gridMatch[1]) : 0,
          gridRows: gridMatch ? Number(gridMatch[2]) : 0,
          sameCanvas: window.__paseoE2E?.isSameCanvasAsOriginal?.() || false,
        };
      })()`);

    const assertCanvasNonBlankPixels = async (canvasRect, label) => {
      const shot = await cdp.sendPage("Page.captureScreenshot", {
        format: "png",
        clip: {
          x: Math.max(0, Math.floor(canvasRect.x)),
          y: Math.max(0, Math.floor(canvasRect.y)),
          width: Math.min(Math.floor(canvasRect.width), 640),
          height: Math.min(Math.floor(canvasRect.height), 360),
          scale: 1,
        },
      });
      const stats = countDistinctPngRgbColors(Buffer.from(shot.data, "base64"));
      if (stats.distinctColors < 4) {
        throw new Error(
          `${label}: rendered terminal canvas appears blank/solid (${stats.distinctColors} distinct RGB color(s) across ${stats.width}x${stats.height})`,
        );
      }
      return stats;
    };

    const assertFullBleedGeometry = (layout, label) => {
      if (!layout || !layout.canvasRect) {
        throw new Error(`${label}: missing visible terminal-surface or canvas (${JSON.stringify(layout)})`);
      }
      const widthDiff = Math.abs(layout.canvasRect.width - layout.surfaceRect.width);
      const heightDiff = Math.abs(layout.canvasRect.height - layout.surfaceRect.height);
      if (widthDiff > 2 || heightDiff > 2) {
        throw new Error(
          `${label}: canvas CSS box does not match terminal-surface within 2px (surface=${JSON.stringify(layout.surfaceRect)}, canvas=${JSON.stringify(layout.canvasRect)}, diff=${widthDiff}x${heightDiff})`,
        );
      }
      const expectedMinW = Math.floor(layout.canvasRect.width * 2) - 4;
      const expectedMinH = Math.floor(layout.canvasRect.height * 2) - 4;
      if (layout.canvasWidth < expectedMinW || layout.canvasHeight < expectedMinH) {
        throw new Error(
          `${label}: HiDPI (2x) canvas backing store too small (${layout.canvasWidth}x${layout.canvasHeight}, expected >= ${expectedMinW}x${expectedMinH} for CSS ${layout.canvasRect.width}x${layout.canvasRect.height})`,
        );
      }
    };

    // Record exact original <canvas> DOM node identity & active output subscription ID!
    const origCanvasInfo = await cdp.evaluate("window.__paseoE2E.captureOriginalCanvas()");
    const origSubInfo = await cdp.evaluate("window.__paseoE2E.getActiveOutputSubInfo()");
    if (!origCanvasInfo || !origSubInfo?.workerSubId) {
      throw new Error(
        `Failed to capture original canvas/sub identity (canvas=${JSON.stringify(origCanvasInfo)}, sub=${JSON.stringify(origSubInfo)})`,
      );
    }

    // Bug #1 Regression Gate: HiDPI (2x) + maxTouchPoints=1 full-bleed sizing, restty DOM classes, and themed .pane bg.
    const stepALayout = await waitFor(
      "Step A: HiDPI 2x full-bleed layout with pane-canvas & themed .pane",
      10_000,
      async () => {
        const l = await inspectFullBleedLayout();
        if (!l || !l.canvasRect) return null;
        const wDiff = Math.abs(l.canvasRect.width - l.surfaceRect.width);
        const hDiff = Math.abs(l.canvasRect.height - l.surfaceRect.height);
        const minW = Math.floor(l.canvasRect.width * 2) - 4;
        const minH = Math.floor(l.canvasRect.height * 2) - 4;
        if (wDiff <= 2 && hDiff <= 2 && l.canvasWidth >= minW && l.canvasHeight >= minH && l.gridCols >= 80 && l.gridRows >= 20) {
          return l;
        }
        return null;
      },
      getDiagnostics,
    );

    if (stepALayout.dpr !== 2 || stepALayout.maxTouchPoints < 1) {
      throw new Error(`Expected HiDPI dpr=2 and maxTouchPoints>=1, got ${JSON.stringify(stepALayout)}`);
    }
    if (!stepALayout.canvasClasses.includes("pane-canvas") || !stepALayout.canvasClasses.includes("ghostty-canvas")) {
      throw new Error(`Expected canvas to include BOTH "pane-canvas" and "ghostty-canvas", got ${JSON.stringify(stepALayout.canvasClasses)}`);
    }
    if (
      !stepALayout.imeClasses.includes("pane-ime-input") ||
      !stepALayout.imeClasses.includes("restty-pane-ime-input") ||
      !stepALayout.imeClasses.includes("ghostty-ime-input")
    ) {
      throw new Error(`Expected IME textarea to include restty + ghostty classes, got ${JSON.stringify(stepALayout.imeClasses)}`);
    }
    if (
      !stepALayout.paneBackground ||
      stepALayout.paneBackground === "rgb(0, 0, 0)" ||
      stepALayout.paneBackground === "rgba(0, 0, 0, 1)" ||
      stepALayout.paneBackground === "rgba(0, 0, 0, 0)"
    ) {
      throw new Error(`Expected themed .pane background (not #000), got ${JSON.stringify(stepALayout.paneBackground)}`);
    }
    assertFullBleedGeometry(stepALayout, "Step A HiDPI+touch full-bleed");

    // Type a real shell command via Chrome CDP keyboard events and verify via REAL restty@0.3.0 WASM Find UI (1/1)!
    await typeTerminalCommandViaCdp(cdp, "printf %s-%s browser e2e-ok\n");
    await assertMarkersInResttyWasmFind(cdp, ["browser-e2e-ok"], getDiagnostics);

    // Verify composited WebGL2 <canvas> screenshot contains non-blank rendered pixels (multiple RGB colors).
    const pixelStats = await assertCanvasNonBlankPixels(stepALayout.canvasRect, "Step A");

    const stepAWrites = writeSessionIds.filter((w) => w.sessionId === initialSessionId);
    if (stepAWrites.length === 0) {
      throw new Error(`Expected ghostty.session.write RPC calls for ${initialSessionId}`);
    }

    pass(
      `Browser E2E Step A passed (real Paseo 0.18.2 DaemonClient + PluginRpcProvider, backend=${stepAReady.backend}, dpr=${stepALayout.dpr}, maxTouchPoints=${stepALayout.maxTouchPoints}, full-bleed canvas=${stepALayout.canvasWidth}x${stepALayout.canvasHeight} / CSS ${Math.round(stepALayout.canvasRect.width)}x${Math.round(stepALayout.canvasRect.height)}, grid=${stepALayout.gridCols}x${stepALayout.gridRows}, paneBg=${stepALayout.paneBackground}, ${pixelStats.distinctColors}+ distinct composited RGB colors, ${loadedFonts.length} daemon font(s) / ${totalFontBytes} B over ${binaryOutputFrameCount} binary 0x21 WS frame(s), ${binaryEventFrameCount} binary 0x20 PTY frames, ack-initial ok, real restty WASM Find verified "browser-e2e-ok" 1/1, zero CDN)`,
    );

    // === Step B: Atomic handover rollback on staging output subscription rpc_error + canvas/sub identity survival ===
    faultState.excludeSessionId = initialSessionId;
    faultState.rejectNextOutputSub = true;
    const writesBeforeRestart = writeSessionIds.length;

    const clickedRestart = await cdp.evaluate(`(() => {
      const buttons = Array.from(document.querySelectorAll("button"));
      const btn = buttons.find((b) => {
        const aria = (b.getAttribute("aria-label") || "").trim();
        const txt = (b.textContent || "").trim();
        return aria === "Restart" || txt === "Restart";
      });
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    if (!clickedRestart) {
      throw new Error(`Could not click Restart button\nDiagnostics: ${await getDiagnostics()}`);
    }

    const rollbackState = await waitFor(
      "Step B: provisional session rejected via WS rpc_error, closed, and original canvas + subscription kept intact",
      STEP_TIMEOUT_MS,
      async () => {
        if (faultState.triggeredCount < 1) return null;
        const provisionalId = createdSessionIds.find((id) => id !== initialSessionId);
        if (!provisionalId) return null;
        if (!closedSessionIds.includes(provisionalId)) return null;

        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const toasts = e2e?.toasts || [];
          const hasSwitchFailedToast = toasts.some((t) =>
            String(t.message || "").includes("Could not start new session"),
          );
          const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
          const bodyText = document.body?.innerText || "";
          const activeSessionId = e2e?.tabState?.sessionId || null;
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          return {
            sessionId: activeSessionId,
            hasSwitchFailedToast,
            surfaceCount: surfaces.length,
            sameCanvas: e2e?.isSameCanvasAsOriginal?.() || false,
            outSub,
            healthy:
              outSub?.status === "live" &&
              /(WebGPU|WebGL2)/.test(bodyText) &&
              !bodyText.includes("Session ended") &&
              !bodyText.includes("Process exited") &&
              !bodyText.includes("GPU renderer unavailable"),
          };
        })()`);

        if (
          snap &&
          snap.sessionId === initialSessionId &&
          snap.hasSwitchFailedToast &&
          snap.surfaceCount === 1 &&
          snap.sameCanvas &&
          snap.healthy
        ) {
          return { provisionalId, ...snap };
        }
        return null;
      },
      getDiagnostics,
    );

    if (closedSessionIds.includes(initialSessionId)) {
      throw new Error(
        `Original session ${initialSessionId} was closed during failed handover rollback!`,
      );
    }
    if (
      rollbackState.outSub?.workerSubId !== origSubInfo.workerSubId ||
      rollbackState.outSub?.entryId !== origSubInfo.entryId
    ) {
      throw new Error(
        `Original active output subscription changed across failed handover rollback (before=${JSON.stringify(origSubInfo)}, after=${JSON.stringify(rollbackState.outSub)})`,
      );
    }

    await typeTerminalCommandViaCdp(cdp, "printf %s-%s still alive\n");
    await assertMarkersInResttyWasmFind(cdp, ["still-alive"], getDiagnostics);

    const postRollbackWrites = writeSessionIds.slice(writesBeforeRestart);
    if (
      postRollbackWrites.length === 0 ||
      postRollbackWrites.some((w) => w.sessionId !== initialSessionId)
    ) {
      throw new Error(
        `Expected post-rollback writes to target original session ${initialSessionId}, got ${JSON.stringify(postRollbackWrites)}`,
      );
    }

    pass(
      `Browser E2E Step B passed (handover rollback closed provisional ${rollbackState.provisionalId}, preserved exact original <canvas> DOM identity & output sub ${origSubInfo.workerSubId}, real restty WASM Find verified "still-alive" 1/1)`,
    );

    // === Step C (R8-L1 + R7-H1): Real Paseo 0.18.2 server-side WS disconnect + OwnedSubscriptions.restore() after 2 MiB ring wrap ===
    // Emit paced ~240 KiB batches over the single ordered WS until the server replay ring wraps
    // cleanly (replayStartOffset > 0) without bursting >512 subscriber queue chunks before the browser drains.
    let wrappedInfo = null;
    for (let batch = 0; batch < 14; batch += 1) {
      await typeTerminalCommandViaCdp(
        cdp,
        "seq -f wrap-0123456789abcdefghijklmnopqrstuvwxyz0123456789abcdefghij-%g 1 3600\n",
      );
      await sleep(250);
      const info = await invokeWorkerRpc("ghostty.session.get", { sessionId: initialSessionId });
      if (info?.exists && typeof info.replayStartOffset === "number" && info.replayStartOffset > 0) {
        wrappedInfo = info;
        break;
      }
    }

    if (!wrappedInfo) {
      wrappedInfo = await waitFor(
        "Step C: server replay ring to wrap (replayStartOffset > 0)",
        STEP_TIMEOUT_MS,
        async () => {
          const info = await invokeWorkerRpc("ghostty.session.get", { sessionId: initialSessionId });
          return info?.exists && typeof info.replayStartOffset === "number" && info.replayStartOffset > 0
            ? info
            : null;
        },
        getDiagnostics,
      );
    }

    await typeTerminalCommandViaCdp(cdp, "printf %s-%s pre-wrap marker\n");
    await assertMarkersInResttyWasmFind(cdp, ["pre-wrap-marker"], getDiagnostics);

    const preReconnectSub = await cdp.evaluate("window.__paseoE2E.getActiveOutputSubInfo()");
    if (
      !preReconnectSub ||
      typeof preReconnectSub.fromOffset !== "number" ||
      preReconnectSub.fromOffset >= wrappedInfo.replayStartOffset
    ) {
      throw new Error(
        `Expected active subscription original fromOffset to be stale (< replayStartOffset=${wrappedInfo.replayStartOffset}) before server-side WS close, got ${JSON.stringify(preReconnectSub)}`,
      );
    }

    if (!activeBrowserWs || activeBrowserWs.readyState !== NodeWebSocket.OPEN) {
      throw new Error("Expected an open browser DaemonClient WebSocket before triggering real Paseo reconnect");
    }

    const wsCountBefore = wsConnectionCount;
    const gapCountBefore = offsetGapEvents.length;
    const continueCountBefore = continueSubEvents.length;

    // Forcibly close the real server-side WebSocket — real DaemonClient reconnects and
    // real OwnedSubscriptions.restore() replays the original fromOffset:0, mode:"initial" subscribe request!
    activeBrowserWs.close(1012, "Simulated Paseo reconnect");

    const resumedState = await waitFor(
      "Step C: real DaemonClient WS reconnect + OwnedSubscriptions.restore() -> ERR_OFFSET_GAP -> seamless mode='continue' recovery",
      STEP_TIMEOUT_MS,
      async () => {
        if (wsConnectionCount < wsCountBefore + 1) return null;
        const newGap = offsetGapEvents
          .slice(gapCountBefore)
          .find((g) => g.sessionId === initialSessionId && g.fromOffset === 0);
        const newContinue = continueSubEvents
          .slice(continueCountBefore)
          .find(
            (c) =>
              c.sessionId === initialSessionId &&
              typeof c.fromOffset === "number" &&
              c.fromOffset >= wrappedInfo.replayStartOffset,
          );
        if (!newGap || !newContinue) return null;

        const subSnap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          const bodyText = document.body?.innerText || "";
          return {
            sameCanvas: e2e?.isSameCanvasAsOriginal?.() || false,
            outSub,
            hasHistoryGapBanner: bodyText.includes("Some terminal output was dropped"),
          };
        })()`);
        if (subSnap?.outSub?.status === "live" && subSnap.outSub.mode === "continue") {
          return { newGap, newContinue, ...subSnap };
        }
        return null;
      },
      getDiagnostics,
    );

    if (!resumedState.sameCanvas) {
      throw new Error("Expected exact same <canvas> DOM element to survive wrapped-ring Paseo WS reconnect without reset");
    }
    if (resumedState.hasHistoryGapBanner) {
      throw new Error("Unexpected historyGap banner appeared during gap-free R7-H1 wrapped-ring resume");
    }

    await typeTerminalCommandViaCdp(cdp, "printf %s-%s after wrap-ok\n");
    // Prove BOTH post-reconnect output AND pre-reconnect scrollback survived intact in restty's live WASM grid!
    await assertMarkersInResttyWasmFind(cdp, ["after-wrap-ok", "pre-wrap-marker"], getDiagnostics);

    if (cdp.pageExceptions.length > 0) {
      throw new Error(`Uncaught browser page exception(s): ${JSON.stringify(cdp.pageExceptions)}`);
    }

    pass(
      `Browser E2E Step C passed (REAL Paseo DaemonClient WS reconnect #${wsConnectionCount} + OwnedSubscriptions.restore(), wrapped ring replayStartOffset=${wrappedInfo.replayStartOffset}, stale fromOffset=0 triggered "${resumedState.newGap.error}", resumed seamlessly at mode="continue" fromOffset=${resumedState.newContinue.fromOffset} with same <canvas> & zero historyGap banner, real restty WASM Find verified BOTH "after-wrap-ok" 1/1 AND pre-reconnect "pre-wrap-marker" 1/1, 0 uncaught page exceptions)`,
    );

    // === Step C2 (Bug #2 Regression): Paseo <RetainedPanel display: none> Hide -> Background Output -> Visible Restore ===
    const preHideLayout = await inspectFullBleedLayout();
    if (!preHideLayout || preHideLayout.gridCols < 80 || preHideLayout.gridRows < 20 || !preHideLayout.sameCanvas) {
      throw new Error(`Step C2 pre-hide layout unexpected: ${JSON.stringify(preHideLayout)}`);
    }

    await cdp.evaluate(`(() => {
      const host = document.getElementById("paseo-retained-panel-sim");
      if (!host) throw new Error("Missing #paseo-retained-panel-sim container");
      host.style.display = "none";
    })()`);
    await sleep(200);

    // Deliver fresh PTY output while the RetainedPanel is hidden under display: none.
    const bgWrite = await invokeWorkerRpc("ghostty.session.write", {
      sessionId: initialSessionId,
      data: "printf '%s-%s\\n' background resume-ok\n",
    });
    if (!bgWrite?.ok) {
      throw new Error(`Step C2 background PTY write failed: ${JSON.stringify(bgWrite)}`);
    }
    await sleep(200);

    await cdp.evaluate(`(() => {
      const host = document.getElementById("paseo-retained-panel-sim");
      host.style.display = "flex";
    })()`);

    const restoredLayout = await waitFor(
      "Step C2: RetainedPanel restored from display:none with full-bleed canvas, full grid (>=80x20), and same <canvas>",
      STEP_TIMEOUT_MS,
      async () => {
        const l = await inspectFullBleedLayout();
        if (!l || !l.canvasRect) return null;
        const wDiff = Math.abs(l.canvasRect.width - l.surfaceRect.width);
        const hDiff = Math.abs(l.canvasRect.height - l.surfaceRect.height);
        const minW = Math.floor(l.canvasRect.width * 2) - 4;
        const minH = Math.floor(l.canvasRect.height * 2) - 4;
        if (
          wDiff <= 2 &&
          hDiff <= 2 &&
          l.canvasWidth >= minW &&
          l.canvasHeight >= minH &&
          l.gridCols >= 80 &&
          l.gridRows >= 20 &&
          l.sameCanvas
        ) {
          return l;
        }
        return null;
      },
      getDiagnostics,
    );

    const collapsedResizes = resizeRpcCalls.filter((r) => r.cols <= 10 || r.rows <= 4);
    if (collapsedResizes.length > 0) {
      throw new Error(
        `Step C2 regression: collapsed 10x4 resize RPC(s) emitted while hidden: ${JSON.stringify(collapsedResizes)}`,
      );
    }
    assertFullBleedGeometry(restoredLayout, "Step C2 restored");
    // Give unpaused renderer a couple frames to paint restored pixels before screenshot capture.
    await sleep(150);
    const restoredPixelStats = await assertCanvasNonBlankPixels(restoredLayout.canvasRect, "Step C2 restored");
    await assertMarkersInResttyWasmFind(cdp, ["background-resume-ok"], getDiagnostics);

    pass(
      `Browser E2E Step C2 passed (RetainedPanel display:none 400ms -> visible restore, 0 collapsed <=10x4 resize RPCs, grid=${restoredLayout.gridCols}x${restoredLayout.gridRows}, full-bleed canvas=${restoredLayout.canvasWidth}x${restoredLayout.canvasHeight} preserved exact DOM identity, ${restoredPixelStats.distinctColors}+ distinct composited RGB colors, real restty WASM Find verified "background-resume-ok" 1/1 without reload)`,
    );

    // === Step C3 (Bug #2 Regression): Automatic GPU Context-Loss Recovery Without Losing PTY Session ===
    const createdBeforeLoss = createdSessionIds.length;
    const closedBeforeLoss = closedSessionIds.length;

    const lossDispatch = await cdp.evaluate(`(() => {
      const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
      const surface = surfaces.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      const canvas = surface?.querySelector("canvas");
      if (!canvas) return { ok: false, defaultPrevented: false };
      window.__e2ePreLossCanvas = canvas;
      const evt = new Event("webglcontextlost", { cancelable: true });
      canvas.dispatchEvent(evt);
      return { ok: true, defaultPrevented: evt.defaultPrevented };
    })()`);
    if (!lossDispatch?.ok || !lossDispatch.defaultPrevented) {
      throw new Error(`Step C3: failed to dispatch handled webglcontextlost event (${JSON.stringify(lossDispatch)})`);
    }

    const recoveredState = await waitFor(
      "Step C3: automatic renderer recovery mounting a fresh full-bleed <canvas> on the SAME PTY session",
      STEP_TIMEOUT_MS,
      async () => {
        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__paseoE2E;
          const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
          const surface = surfaces.find((el) => {
            let cur = el;
            while (cur && cur !== document.body) {
              const cs = window.getComputedStyle(cur);
              if (cs.opacity === "0" || cs.pointerEvents === "none" || cs.display === "none") return false;
              cur = cur.parentElement;
            }
            const rect = el.getBoundingClientRect();
            return rect.width > 10 && rect.height > 10;
          });
          const canvas = surface?.querySelector("canvas") || null;
          const bodyText = document.body?.innerText || "";
          const outSub = e2e?.getActiveOutputSubInfo?.() || null;
          return {
            sessionId: e2e?.tabState?.sessionId || null,
            hasFreshCanvas: Boolean(canvas && window.__e2ePreLossCanvas && canvas !== window.__e2ePreLossCanvas),
            outputLive: outSub?.status === "live",
            unavailable: bodyText.includes("GPU renderer unavailable"),
            hasGpuBackend: /(WebGPU|WebGL2)/.test(bodyText),
          };
        })()`);
        if (snap?.unavailable) {
          throw new Error("Step C3: renderer settled on GPU renderer unavailable after webglcontextlost");
        }
        if (!snap || snap.sessionId !== initialSessionId || !snap.hasFreshCanvas || !snap.outputLive || !snap.hasGpuBackend) {
          return null;
        }
        const layout = await inspectFullBleedLayout();
        if (!layout || !layout.canvasRect) return null;
        const wDiff = Math.abs(layout.canvasRect.width - layout.surfaceRect.width);
        const hDiff = Math.abs(layout.canvasRect.height - layout.surfaceRect.height);
        const minW = Math.floor(layout.canvasRect.width * 2) - 4;
        const minH = Math.floor(layout.canvasRect.height * 2) - 4;
        if (wDiff <= 2 && hDiff <= 2 && layout.canvasWidth >= minW && layout.canvasHeight >= minH) {
          return { snap, layout };
        }
        return null;
      },
      getDiagnostics,
    );

    if (createdSessionIds.length !== createdBeforeLoss) {
      throw new Error(
        `Step C3 regression: GPU context-loss recovery created a new PTY session instead of reusing ${initialSessionId} (created=${JSON.stringify(createdSessionIds)})`,
      );
    }
    if (closedSessionIds.length !== closedBeforeLoss || closedSessionIds.includes(initialSessionId)) {
      throw new Error(
        `Step C3 regression: GPU context-loss recovery closed original PTY session ${initialSessionId} (closed=${JSON.stringify(closedSessionIds)})`,
      );
    }
    assertFullBleedGeometry(recoveredState.layout, "Step C3 recovered");

    // Verify earlier marker replayed from server 2 MiB ring into the freshly recovered GPU canvas!
    await assertMarkersInResttyWasmFind(cdp, ["background-resume-ok"], getDiagnostics);

    // Type new command into the SAME PTY after automatic GPU recovery and verify BOTH markers in WASM Find!
    await typeTerminalCommandViaCdp(cdp, "printf %s-%s after gpu-recover-ok\n");
    await assertMarkersInResttyWasmFind(cdp, ["after-gpu-recover-ok", "background-resume-ok"], getDiagnostics);

    const recoveredPixelStats = await assertCanvasNonBlankPixels(recoveredState.layout.canvasRect, "Step C3 recovered");

    if (cdp.pageExceptions.length > 0) {
      throw new Error(`Uncaught browser page exception(s) after Step C3: ${JSON.stringify(cdp.pageExceptions)}`);
    }

    pass(
      `Browser E2E Step C3 passed (webglcontextlost triggered automatic GPU recovery on SAME PTY ${initialSessionId}, fresh full-bleed canvas=${recoveredState.layout.canvasWidth}x${recoveredState.layout.canvasHeight}, ${recoveredPixelStats.distinctColors}+ distinct composited RGB colors, real restty WASM Find verified BOTH replayed "background-resume-ok" 1/1 AND new "after-gpu-recover-ok" 1/1, 0 uncaught page exceptions)`,
    );

    // === Step D: Clean DaemonClient + Chrome pipe close + graceful plugin-process.js shutdown (exit code 0) ===
    await cdp.evaluate("window.__paseoE2E?.closeDaemonClient?.()").catch(() => {});
    try {
      await cdp.sendBrowser("Browser.close");
    } catch {
      // ignore
    }
    cdp.close();
    cdp = null;

    await invokeWorkerRpc("ghostty.session.close", { sessionId: initialSessionId });
    child.send({ type: "shutdown" });
    const exitInfo = await withTimeout(workerClosePromise, 10_000, "plugin-process graceful shutdown");
    if (exitInfo.code !== 0) {
      throw new Error(
        `plugin-process.js exited with non-zero status (code=${exitInfo.code}, signal=${exitInfo.signal}, stderr=${workerStderr.trim()})`,
      );
    }

    pass("Browser E2E Step D passed (DaemonClient + Chrome closed cleanly via pipe, Paseo plugin-process.js shut down with exit code 0)");
    console.log("\nAll real headless browser E2E checks passed.");
  } finally {
    if (cdp) {
      try {
        await cdp.sendBrowser("Browser.close");
      } catch {
        // ignore
      }
      cdp.close();
    }
    if (chromeProc && chromeProc.exitCode === null && chromeProc.signalCode === null) {
      const chromeExitPromise = new Promise((resolve) => chromeProc.once("exit", () => resolve(true)));
      chromeProc.kill("SIGTERM");
      const chromeExited = await Promise.race([chromeExitPromise, sleep(2000).then(() => false)]);
      if (!chromeExited && chromeProc.exitCode === null && chromeProc.signalCode === null) {
        chromeProc.kill("SIGKILL");
        await Promise.race([chromeExitPromise, sleep(1000)]);
      }
    }
    if (wss) {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      wss.close();
    }
    if (httpServer) {
      httpServer.closeAllConnections?.();
      await new Promise((resolve) => httpServer.close(() => resolve()));
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        if (child.connected) child.send({ type: "shutdown" });
      } catch {
        // ignore
      }
      const workerExited = await Promise.race([
        workerClosePromise.then(() => true),
        sleep(2000).then(() => false),
      ]);
      if (!workerExited && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await workerClosePromise;
      }
    }
    try {
      fs.rmSync(chromeProfileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // ignore transient Chrome helper teardown locks on /tmp profile dir
    }
    try {
      fs.rmSync(settingsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore
    }
  }
}

await main();
