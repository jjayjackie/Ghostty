#!/usr/bin/env node

import { fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PASEO_VERSION = "0.18.2";
const EXPECTED_PLUGIN_ID = "ghostty-terminal";
const STEP_TIMEOUT_MS = 25_000;
const WORKER_TIMEOUT_MS = 15_000;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function buildBrowserBootstrapScript(workspaceDir) {
  return `
(async () => {
  const E2E = {
    mounted: false,
    mountError: null,
    tabState: { sessionId: null, title: null, themeOverride: null },
    rpcLog: [],
    toasts: [],
    decodedOutputBySession: Object.create(null),
    replayEndAliveBySession: Object.create(null),
    activeSubStates: Object.create(null),
  };
  window.__E2E__ = E2E;

  try {
    const deps = window.__PASEO_HOST_DEPS__;
    if (!deps || !deps.React || !deps.ReactDOMClient || !deps.ReactJsxRuntime || !deps.zod || !deps.pluginShared) {
      throw new Error("Missing window.__PASEO_HOST_DEPS__");
    }

    const React = { ...(deps.React.default ?? {}), ...deps.React };
    const ReactDOMClient = { ...(deps.ReactDOMClient.default ?? {}), ...deps.ReactDOMClient };
    const ReactJsxRuntime = { ...(deps.ReactJsxRuntime.default ?? {}), ...deps.ReactJsxRuntime };
    const zod = { ...(deps.zod.default ?? {}), ...deps.zod };
    const pluginShared = { ...deps.pluginShared };

    function base64ToUint8Array(b64) {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        out[i] = bin.charCodeAt(i);
      }
      return out;
    }

    const decodersBySession = new Map();
    function recordStreamFrameForE2E(sessionId, bytes) {
      if (!(bytes instanceof Uint8Array) || bytes.byteLength < 24) return;
      if (bytes[0] !== 0x47 || bytes[1] !== 0x54 || bytes[2] !== 0x46 || bytes[3] !== 0x01) return;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const flags = view.getUint32(4, false);
      const payloadLength = view.getUint32(20, false);
      const isReplayEnd = (flags & 2) !== 0;
      const isSessionAlive = (flags & 16) !== 0;
      const isSessionExited = (flags & 32) !== 0;
      if (isReplayEnd && isSessionAlive && !isSessionExited) {
        E2E.replayEndAliveBySession[sessionId] = true;
      }
      if (payloadLength > 0 && 24 + payloadLength === bytes.byteLength) {
        let dec = decodersBySession.get(sessionId);
        if (!dec) {
          dec = new TextDecoder("utf-8", { fatal: false });
          decodersBySession.set(sessionId, dec);
        }
        const chunkText = dec.decode(bytes.subarray(24), { stream: true });
        E2E.decodedOutputBySession[sessionId] = (E2E.decodedOutputBySession[sessionId] || "") + chunkText;
      }
    }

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

    function resolveEnglishTemplate(root, key, vars) {
      let cursor = root;
      for (const part of String(key).split(".")) {
        if (cursor && typeof cursor === "object" && part in cursor) {
          cursor = cursor[part];
        } else {
          return String(key);
        }
      }
      if (typeof cursor !== "string") return String(key);
      if (!vars) return cursor;
      return cursor.replace(/\\{\\{\\s*([^}\\s]+)\\s*\\}\\}/g, (_m, name) => String(vars[name] ?? ""));
    }

    const translationApiCache = new WeakMap();
    const rpcFnCache = new Map();
    const workspaceSnapshot = Object.freeze({
      id: "ws-browser-e2e",
      name: "browser-e2e",
      title: "Browser E2E",
      directory: ${JSON.stringify(workspaceDir)},
      projectRootPath: ${JSON.stringify(workspaceDir)},
    });
    const settingsStateCache = new WeakMap();
    const toastApi = Object.freeze({
      show(message, options) {
        E2E.toasts.push({ kind: "show", message: String(message), options: options ?? null });
      },
      error(message) {
        E2E.toasts.push({ kind: "error", message: String(message) });
      },
    });

    const paseoClientSdk = {
      defineTranslations(definition) {
        const en = definition?.resources?.en;
        if (!en || typeof en !== "object" || Array.isArray(en)) {
          throw new Error("defineTranslations requires an English resource object");
        }
        return {
          resources: definition.resources,
          message(key) {
            return Object.freeze({ __paseoMessageKey: key });
          },
        };
      },
      useTranslation(messages) {
        let cached = translationApiCache.get(messages);
        if (!cached) {
          const enRoot = messages?.resources?.en ?? {};
          cached = Object.freeze({
            locale: "en",
            t(key, vars) {
              return resolveEnglishTemplate(enRoot, key, vars);
            },
          });
          translationApiCache.set(messages, cached);
        }
        return cached;
      },
      useWorkspace() {
        return workspaceSnapshot;
      },
      useSettings(def) {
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
      },
      useRpc(contract) {
        const method = contract.name;
        let fn = rpcFnCache.get(method);
        if (!fn) {
          fn = async (input) => {
            const res = await fetch("/rpc", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ method, input }),
            });
            const data = await res.json();
            if (!data.ok) {
              E2E.rpcLog.push({ method, ok: false, error: data.error });
              throw new Error(data.error || ("RPC failed: " + method));
            }
            const output =
              typeof data.binaryBase64 === "string"
                ? base64ToUint8Array(data.binaryBase64)
                : data.output;
            E2E.rpcLog.push({
              method,
              ok: true,
              bytes: output instanceof Uint8Array ? output.byteLength : null,
            });
            return output;
          };
          rpcFnCache.set(method, fn);
        }
        return fn;
      },
      useTabState(tab, schema, defaultState) {
        const [localState, setLocalState] = React.useState(() => {
          const parsed = schema.safeParse(tab.state);
          return parsed.success ? parsed.data : defaultState;
        });
        const setState = React.useCallback(
          (next) => {
            tab.setState(next);
            setLocalState(next);
          },
          [tab],
        );
        return [localState, setState];
      },
      useSubscription(contract, input, onEvent) {
        const [subState, setSubState] = React.useState({ status: "connecting" });
        const onEventRef = React.useRef(onEvent);
        onEventRef.current = onEvent;
        const serializedInput = JSON.stringify(input);
        const latestInputRef = React.useRef(input);
        latestInputRef.current = input;

        React.useEffect(() => {
          let cancelled = false;
          const abortController = new AbortController();
          const capturedInput = { ...latestInputRef.current };
          const subKey = contract.name + ":" + (capturedInput.sessionId || "");
          setSubState({ status: "connecting" });
          E2E.activeSubStates[subKey] = "connecting";

          (async () => {
            try {
              const response = await fetch("/subscribe", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ method: contract.name, input: capturedInput }),
                signal: abortController.signal,
              });
              if (!response.ok || !response.body) {
                throw new Error("Subscribe HTTP error " + response.status);
              }
              const reader = response.body.getReader();
              const decoder = new TextDecoder("utf-8");
              let buffer = "";

              while (!cancelled) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });

                let sepIndex;
                while ((sepIndex = buffer.indexOf("\\n\\n")) !== -1) {
                  const block = buffer.slice(0, sepIndex);
                  buffer = buffer.slice(sepIndex + 2);
                  if (!block.trim()) continue;

                  let eventName = "message";
                  const dataLines = [];
                  for (const line of block.split("\\n")) {
                    if (line.startsWith("event:")) {
                      eventName = line.slice(6).trim();
                    } else if (line.startsWith("data:")) {
                      dataLines.push(line.slice(5).trimStart());
                    }
                  }
                  const dataStr = dataLines.join("\\n");
                  if (cancelled) break;

                  if (eventName === "live") {
                    E2E.activeSubStates[subKey] = "live";
                    setSubState({ status: "live" });
                  } else if (eventName === "bin") {
                    const bytes = base64ToUint8Array(dataStr);
                    if (contract.name === "ghostty.session.output" && typeof capturedInput.sessionId === "string") {
                      recordStreamFrameForE2E(capturedInput.sessionId, bytes);
                    }
                    onEventRef.current(bytes);
                  } else if (eventName === "json") {
                    onEventRef.current(JSON.parse(dataStr));
                  } else if (eventName === "closed") {
                    const info = dataStr ? JSON.parse(dataStr) : {};
                    if (info.error) {
                      E2E.activeSubStates[subKey] = "error:" + info.error;
                      setSubState({ status: "error", error: new Error(info.error) });
                    } else {
                      E2E.activeSubStates[subKey] = "closed";
                      setSubState({ status: "closed" });
                    }
                    return;
                  }
                }
              }
              if (!cancelled) {
                E2E.activeSubStates[subKey] = "closed";
                setSubState({ status: "closed" });
              }
            } catch (err) {
              if (cancelled || abortController.signal.aborted) return;
              const errorObj = err instanceof Error ? err : new Error(String(err));
              E2E.activeSubStates[subKey] = "error:" + errorObj.message;
              setSubState({ status: "error", error: errorObj });
            }
          })();

          return () => {
            cancelled = true;
            abortController.abort();
          };
        }, [contract.name, serializedInput]);

        return subState;
      },
    };

    const clientModules = new Map([
      ["@getpaseo/plugin", pluginShared],
      ["@getpaseo/plugin/client", paseoClientSdk],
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

    const tab = {
      setModified() {},
      get state() {
        return E2E.tabState;
      },
      setState(next) {
        E2E.tabState = next;
      },
    };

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

    const panelProps = {
      context: "workspace",
      workspaceId: "ws-browser-e2e",
      params: {},
      revision: 1,
      tab,
      theme: darkTheme,
      host: { id: "host-browser-e2e", label: "CI Daemon" },
      layout: { compact: false, platform: "web" },
    };

    const rootEl = document.getElementById("root");
    const root = ReactDOMClient.createRoot(rootEl);
    root.render(React.createElement(registeredPanel.Component, panelProps));
    E2E.mounted = true;
  } catch (err) {
    E2E.mountError = err instanceof Error ? (err.stack || err.message) : String(err);
    console.error("[E2E mount error]", E2E.mountError);
  }
})();
`;
}

async function createCdpConnection(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await withTimeout(
    new Promise((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", (ev) => reject(new Error(`CDP WebSocket error: ${ev?.message || "connect failed"}`)), { once: true });
    }),
    10_000,
    "CDP WebSocket open",
  );

  let nextId = 1;
  const pending = new Map();
  const consoleLogs = [];
  const pageExceptions = [];

  ws.addEventListener("message", (event) => {
    let msg;
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const req = pending.get(msg.id);
      if (req) {
        pending.delete(msg.id);
        if (msg.error) {
          req.reject(new Error(`CDP ${req.method} error: ${msg.error.message || JSON.stringify(msg.error)}`));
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
        details?.exception?.description ||
        details?.text ||
        JSON.stringify(details);
      pageExceptions.push(desc);
    }
  });

  ws.addEventListener("close", () => {
    for (const req of pending.values()) {
      req.reject(new Error(`CDP WebSocket closed while awaiting ${req.method}`));
    }
    pending.clear();
  });

  function send(method, params = {}) {
    const id = nextId++;
    const promise = new Promise((resolve, reject) => {
      pending.set(id, { method, resolve, reject });
    });
    ws.send(JSON.stringify({ id, method, params }));
    return withTimeout(promise, 15_000, `CDP ${method}`);
  }

  async function evaluate(expression) {
    const res = await send("Runtime.evaluate", {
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
    ws,
    send,
    evaluate,
    consoleLogs,
    pageExceptions,
    close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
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
    throw new Error(`Could not locate visible terminal surface canvas before typing (got ${JSON.stringify(target)})`);
  }

  // Real mouse click on the terminal canvas so restty activates & focuses its pane natively.
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: target.cx,
    y: target.cy,
    button: "left",
    clickCount: 1,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: target.cx,
    y: target.cy,
    button: "left",
    clickCount: 1,
  });
  await sleep(60);

  // Ensure the visible terminal's IME textarea has DOM focus before dispatching key events.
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
      await cdp.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        text: "\r",
        unmodifiedText: "\r",
      });
      await cdp.send("Input.dispatchKeyEvent", {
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
      }
      await cdp.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: ch,
        ...(code ? { code } : {}),
        ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
        text: ch,
        unmodifiedText: ch,
      });
      await cdp.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: ch,
        ...(code ? { code } : {}),
        ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
      });
    }
  }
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

  const { compileDirectoryPlugin } = await import(
    pathToFileURL(path.join(pluginsDir, "compiler-build.js")).href
  );
  const { loadEsbuild } = await import(
    pathToFileURL(path.join(pluginsDir, "compiler-esbuild.js")).href
  );

  // 1. Compile REAL production clientBundle & serverBundle for target directory.
  const compiled = await compileDirectoryPlugin(TARGET_DIR, PASEO_VERSION);
  const { manifest, clientBundle, serverBundle } = compiled;
  if (manifest?.id !== EXPECTED_PLUGIN_ID || !clientBundle || !serverBundle) {
    throw new Error(`compileDirectoryPlugin produced unexpected output for ${TARGET_DIR}`);
  }

  // 2. Bundle React 19 + ReactDOM + zod + @getpaseo/plugin host runtime in memory using esbuild.
  const esbuild = loadEsbuild();
  const hostRuntimeBuild = await esbuild.build({
    stdin: {
      contents: [
        'import * as React from "react";',
        'import * as ReactDOMClient from "react-dom/client";',
        'import * as ReactJsxRuntime from "react/jsx-runtime";',
        'import * as zod from "zod";',
        'import * as pluginShared from "@getpaseo/plugin";',
        'window.__PASEO_HOST_DEPS__ = { React, ReactDOMClient, ReactJsxRuntime, zod, pluginShared };',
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
            features: { ownedSubscriptions: true },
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
  let chromeProc = null;
  let cdp = null;

  const nodeRpcLog = [];
  const createdSessionIds = [];
  const closedSessionIds = [];
  const writeSessionIds = [];
  const loadedFonts = [];
  const faultState = {
    rejectNextOutputSub: false,
    excludeSessionId: null,
    triggeredCount: 0,
  };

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

    // 4. Start lightweight local HTTP + SSE bridge wired directly to the real plugin-process.js worker.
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

    httpServer = http.createServer(async (req, res) => {
      try {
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

        if (req.method === "POST" && reqUrl.pathname === "/rpc") {
          const bodyText = await readRequestBody(req);
          const { method, input } = JSON.parse(bodyText);
          try {
            const output = await invokeWorkerRpc(method, input);
            nodeRpcLog.push({ method, ok: true });
            if (method === "ghostty.session.create" && output?.sessionId) {
              createdSessionIds.push(output.sessionId);
            } else if (method === "ghostty.session.close" && input?.sessionId) {
              closedSessionIds.push(input.sessionId);
            } else if (method === "ghostty.session.write" && input?.sessionId) {
              writeSessionIds.push({ sessionId: input.sessionId, data: input.data });
            } else if (method === "ghostty.fonts.read" && output instanceof Uint8Array) {
              loadedFonts.push({ id: input?.id, bytes: output.byteLength });
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            if (output instanceof Uint8Array) {
              res.end(JSON.stringify({ ok: true, binaryBase64: Buffer.from(output).toString("base64") }));
            } else {
              res.end(JSON.stringify({ ok: true, output }));
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            nodeRpcLog.push({ method, ok: false, error: message });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: message }));
          }
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/subscribe") {
          const bodyText = await readRequestBody(req);
          const { method, input } = JSON.parse(bodyText);

          req.socket?.setNoDelay?.(true);
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          res.flushHeaders?.();

          // Fault injection for Step B (handover rollback on staging output subscription rejection).
          if (
            faultState.rejectNextOutputSub &&
            method === "ghostty.session.output" &&
            input?.sessionId !== faultState.excludeSessionId
          ) {
            faultState.rejectNextOutputSub = false;
            faultState.triggeredCount += 1;
            res.write(
              `event: closed\ndata: ${JSON.stringify({ error: "Injected E2E staging output subscription failure" })}\n\n`,
            );
            res.end();
            return;
          }

          let cleaned = false;
          let liveSent = false;
          let workerSub = null;
          const bufferedEvents = [];

          const sendSseEvent = (event) => {
            if (cleaned || res.destroyed || res.writableEnded) return;
            if (event instanceof Uint8Array) {
              res.write(`event: bin\ndata: ${Buffer.from(event).toString("base64")}\n\n`);
            } else {
              res.write(`event: json\ndata: ${JSON.stringify(event)}\n\n`);
            }
          };

          const cleanupSub = () => {
            if (cleaned) return;
            cleaned = true;
            if (workerSub) {
              workerSub.unsubscribe();
              workerSub = null;
            }
          };
          // Use res.on("close") only (in Node 16+, req emits "close" as soon as POST body finishes).
          res.on("close", cleanupSub);

          try {
            workerSub = await openWorkerSubscription(method, input, {
              onEvent(event) {
                if (cleaned) return;
                if (!liveSent) {
                  bufferedEvents.push(event);
                  return;
                }
                sendSseEvent(event);
              },
              onClosed(error) {
                if (cleaned || res.destroyed || res.writableEnded) return;
                if (!liveSent) {
                  liveSent = true;
                  for (const pendingEvt of bufferedEvents) sendSseEvent(pendingEvt);
                  bufferedEvents.length = 0;
                }
                res.write(`event: closed\ndata: ${JSON.stringify(error ? { error } : {})}\n\n`);
                res.end();
                cleaned = true;
                workerSub = null;
              },
            });

            if (cleaned || res.destroyed || res.writableEnded) {
              workerSub.unsubscribe();
              workerSub = null;
              return;
            }

            liveSent = true;
            res.write(`event: live\ndata: ${JSON.stringify({ subscriptionId: workerSub.subscriptionId })}\n\n`);
            for (const pendingEvt of bufferedEvents) {
              sendSseEvent(pendingEvt);
            }
            bufferedEvents.length = 0;
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (!res.destroyed && !res.writableEnded) {
              res.write(`event: closed\ndata: ${JSON.stringify({ error: message })}\n\n`);
              res.end();
            }
            cleanupSub();
          }
          return;
        }

        res.writeHead(404);
        res.end("Not found");
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain" });
        }
        if (!res.writableEnded) {
          res.end(err instanceof Error ? err.message : String(err));
        }
      }
    });

    await new Promise((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 5. Launch pre-installed Headless Chrome with WebGL2 SwiftShader + strict localhost-only DNS (zero CDN!).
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
      "--window-size=1280,720",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
      "--remote-allow-origins=*",
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      `--user-data-dir=${chromeProfileDir}`,
      "about:blank",
    ];
    console.log(`Launching headless browser: ${chromePath}`);
    chromeProc = spawn(chromePath, chromeArgs, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let chromeStdout = "";
    let chromeStderr = "";
    let chromeExited = null;
    chromeProc.stdout?.on("data", (chunk) => {
      chromeStdout = (chromeStdout + chunk.toString("utf8")).slice(-2048);
    });
    chromeProc.stderr?.on("data", (chunk) => {
      chromeStderr = (chromeStderr + chunk.toString("utf8")).slice(-4096);
    });
    chromeProc.once("exit", (code, signal) => {
      chromeExited = { code, signal };
    });

    const devToolsPortFile = path.join(chromeProfileDir, "DevToolsActivePort");
    const devtoolsPort = await waitFor(
      "Chrome DevTools listening port",
      15_000,
      async () => {
        if (chromeExited) {
          throw new Error(
            `Chrome exited before DevTools ready (code=${chromeExited.code}, signal=${chromeExited.signal}, stderr=${chromeStderr.trim()})`,
          );
        }
        const stderrMatch = /DevTools listening on ws:\/\/[^/\s]+:(\d+)\//.exec(chromeStderr);
        if (stderrMatch) return Number(stderrMatch[1]);
        if (fs.existsSync(devToolsPortFile)) {
          const lines = fs.readFileSync(devToolsPortFile, "utf8").trim().split(/\r?\n/);
          const parsed = Number(lines[0]);
          if (Number.isInteger(parsed) && parsed > 0) return parsed;
        }
        return null;
      },
      async () =>
        JSON.stringify({
          chromePath,
          chromeExited,
          portFileExists: fs.existsSync(devToolsPortFile),
          chromeStderr: chromeStderr.slice(-1500),
          chromeStdout: chromeStdout.slice(-500),
        }),
    );

    const targetsRes = await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`);
    const targets = await targetsRes.json();
    let pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!pageTarget) {
      const createdTargetRes = await fetch(`http://127.0.0.1:${devtoolsPort}/json/new?about:blank`, {
        method: "PUT",
      });
      pageTarget = await createdTargetRes.json();
    }
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error(`Could not obtain Chrome CDP page target (targets=${JSON.stringify(targets)})`);
    }

    cdp = await createCdpConnection(pageTarget.webSocketDebuggerUrl);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const getDiagnostics = async () => {
      const pageState = await cdp
        .evaluate(`(() => ({
          mounted: window.__E2E__?.mounted,
          mountError: window.__E2E__?.mountError,
          tabState: window.__E2E__?.tabState,
          toasts: window.__E2E__?.toasts,
          activeSubStates: window.__E2E__?.activeSubStates,
          replayEndAlive: window.__E2E__?.replayEndAliveBySession,
          bodyText: (document.body?.innerText || "").slice(0, 600),
          canvases: Array.from(document.querySelectorAll("canvas")).map((c) => ({
            w: c.width,
            h: c.height,
            rect: c.getBoundingClientRect().toJSON(),
          })),
        }))()`)
        .catch(() => null);
      return JSON.stringify({
        pageState,
        createdSessionIds,
        closedSessionIds,
        loadedFontsCount: loadedFonts.length,
        faultState,
        pageExceptions: cdp.pageExceptions,
        consoleTail: cdp.consoleLogs.slice(-15),
        workerStderr: workerStderr.slice(-500),
      });
    };

    await cdp.send("Page.navigate", { url: `${baseUrl}/` });

    // === Step A: Compiled clientBundle + REAL restty@0.3.0 (WebGL2 SwiftShader) + real Linux host font + real PTY ===
    const stepAReady = await waitFor(
      "Step A: mounted GhosttyTerminalPanel with WebGL2/WebGPU canvas, loaded host font, and live PTY session",
      STEP_TIMEOUT_MS,
      async () => {
        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__E2E__;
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
          const connected = Boolean(sessionId && e2e.replayEndAliveBySession?.[sessionId]);
          return {
            mounted: e2e.mounted,
            sessionId,
            backend: backendMatch ? backendMatch[1] : null,
            unavailable,
            connected,
            canvasWidth: visibleCanvas?.width || 0,
            canvasHeight: visibleCanvas?.height || 0,
          };
        })()`);
        if (snap?.unavailable) {
          throw new Error("Real restty@0.3.0 reported GPU renderer unavailable in headless Chrome");
        }
        if (
          snap &&
          snap.mounted &&
          snap.sessionId &&
          snap.backend &&
          snap.connected &&
          snap.canvasWidth > 0 &&
          snap.canvasHeight > 0 &&
          loadedFonts.length >= 1
        ) {
          return snap;
        }
        return null;
      },
      getDiagnostics,
    );

    const initialSessionId = stepAReady.sessionId;
    const totalFontBytes = loadedFonts.reduce((acc, f) => acc + f.bytes, 0);

    // Type a real shell command via Chrome CDP keyboard events into restty's focused IME input!
    await typeTerminalCommandViaCdp(cdp, "printf %s-%s browser e2e-ok\n");

    await waitFor(
      'Step A: real PTY output containing "browser-e2e-ok"',
      STEP_TIMEOUT_MS,
      async () => {
        const out = await cdp.evaluate(
          `window.__E2E__?.decodedOutputBySession?.[${JSON.stringify(initialSessionId)}] || ""`,
        );
        return typeof out === "string" && out.includes("browser-e2e-ok") ? out : null;
      },
      getDiagnostics,
    );

    const stepAWrites = writeSessionIds.filter((w) => w.sessionId === initialSessionId);
    if (stepAWrites.length === 0) {
      throw new Error(`Expected ghostty.session.write RPC calls for ${initialSessionId} via Chrome keyboard input`);
    }

    pass(
      `Browser E2E Step A passed (Chrome headless WebGL2/WASM restty@0.3.0 backend=${stepAReady.backend}, canvas=${stepAReady.canvasWidth}x${stepAReady.canvasHeight}, ${loadedFonts.length} daemon local font(s) / ${totalFontBytes} bytes, real PTY marker "browser-e2e-ok" via CDP keyboard input, zero external CDN requests)`,
    );

    // === Step B: Atomic handover rollback on staging output subscription failure ===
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
      throw new Error(`Could not click Restart button in rendered panel\nDiagnostics: ${await getDiagnostics()}`);
    }

    const rollbackState = await waitFor(
      "Step B: provisional session rejected, closed, and original active session kept mounted & connected",
      STEP_TIMEOUT_MS,
      async () => {
        if (faultState.triggeredCount < 1) return null;
        const provisionalId = createdSessionIds.find((id) => id !== initialSessionId);
        if (!provisionalId) return null;
        if (!closedSessionIds.includes(provisionalId)) return null;

        const snap = await cdp.evaluate(`(() => {
          const e2e = window.__E2E__;
          const toasts = e2e?.toasts || [];
          const hasSwitchFailedToast = toasts.some((t) =>
            String(t.message || "").includes("Could not start new session"),
          );
          const surfaces = Array.from(document.querySelectorAll('[data-testid="terminal-surface"]'));
          const bodyText = document.body?.innerText || "";
          const activeSessionId = e2e?.tabState?.sessionId || null;
          const outputLive =
            Boolean(activeSessionId) &&
            e2e?.activeSubStates?.["ghostty.session.output:" + activeSessionId] === "live";
          return {
            sessionId: activeSessionId,
            hasSwitchFailedToast,
            surfaceCount: surfaces.length,
            stillConnected:
              outputLive &&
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
          snap.stillConnected
        ) {
          return { provisionalId, ...snap };
        }
        return null;
      },
      getDiagnostics,
    );

    if (closedSessionIds.includes(initialSessionId)) {
      throw new Error(
        `Original session ${initialSessionId} was closed during failed handover rollback! closedSessionIds=${JSON.stringify(closedSessionIds)}`,
      );
    }

    // Type a second real shell command and confirm it executes on the ORIGINAL intact PTY!
    await typeTerminalCommandViaCdp(cdp, "printf %s-%s still alive\n");

    await waitFor(
      'Step B: original PTY output containing "still-alive" after handover rollback',
      STEP_TIMEOUT_MS,
      async () => {
        const out = await cdp.evaluate(
          `window.__E2E__?.decodedOutputBySession?.[${JSON.stringify(initialSessionId)}] || ""`,
        );
        return typeof out === "string" && out.includes("still-alive") ? out : null;
      },
      getDiagnostics,
    );

    const postRollbackWrites = writeSessionIds.slice(writesBeforeRestart);
    if (
      postRollbackWrites.length === 0 ||
      postRollbackWrites.some((w) => w.sessionId !== initialSessionId)
    ) {
      throw new Error(
        `Expected all post-rollback input writes to route to original session ${initialSessionId}, got ${JSON.stringify(postRollbackWrites)}`,
      );
    }

    if (cdp.pageExceptions.length > 0) {
      throw new Error(`Uncaught browser page exception(s): ${JSON.stringify(cdp.pageExceptions)}`);
    }

    pass(
      `Browser E2E Step B passed (handover rollback closed provisional ${rollbackState.provisionalId}, preserved original ${initialSessionId} mounted & connected, executed "still-alive" on original PTY, 0 uncaught page exceptions)`,
    );

    // === Step C: Clean Chrome close + graceful plugin-process.js shutdown (exit code 0) ===
    try {
      await cdp.send("Browser.close");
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

    pass("Browser E2E Step C passed (Chrome closed, Paseo plugin-process.js shut down cleanly with exit code 0)");
    console.log("\nAll real headless browser E2E checks passed.");
  } finally {
    if (cdp) {
      try {
        await cdp.send("Browser.close");
      } catch {
        // ignore
      }
      cdp.close();
    }
    if (chromeProc && chromeProc.exitCode === null && chromeProc.signalCode === null) {
      chromeProc.kill("SIGTERM");
      const chromeExited = await Promise.race([
        new Promise((resolve) => chromeProc.once("exit", () => resolve(true))),
        sleep(2000).then(() => false),
      ]);
      if (!chromeExited && chromeProc.exitCode === null && chromeProc.signalCode === null) {
        chromeProc.kill("SIGKILL");
      }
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
    fs.rmSync(chromeProfileDir, { recursive: true, force: true });
    fs.rmSync(settingsDir, { recursive: true, force: true });
  }
}

await main();
