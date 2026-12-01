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
const MAX_HTTP_BODY_BYTES = 512 * 1024;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ALLOWED_RPC_METHODS = new Set([
  "ghostty.session.create",
  "ghostty.session.get",
  "ghostty.session.list",
  "ghostty.session.write",
  "ghostty.session.resize",
  "ghostty.session.close",
  "ghostty.session.ack-initial",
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

class PayloadTooLargeError extends Error {
  constructor(limitBytes) {
    super(`HTTP request body exceeds maximum ${limitBytes} bytes`);
    this.code = "PAYLOAD_TOO_LARGE";
  }
}

function readRequestBody(req, maxBytes = MAX_HTTP_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        fail(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", fail);
  });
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

function buildBrowserBootstrapScript(workspaceDir) {
  return `
(async () => {
  const activeSubEntries = new Set();
  let nextSubEntryId = 1;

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
      for (const entry of activeSubEntries) {
        if (entry.method === "ghostty.session.output" && (!sessionId || entry.originalInput.sessionId === sessionId)) {
          return {
            entryId: entry.id,
            workerSubId: entry.workerSubId,
            sessionId: entry.originalInput.sessionId || null,
            fromOffset: entry.originalInput.fromOffset ?? null,
            mode: entry.originalInput.mode ?? null,
            status: entry.status,
            reconnectCount: entry.reconnectCount,
          };
        }
      }
      return null;
    },
    simulatePaseoReconnect() {
      const sessionId = E2E.tabState?.sessionId || null;
      for (const entry of activeSubEntries) {
        if (entry.method === "ghostty.session.output" && (!sessionId || entry.originalInput.sessionId === sessionId)) {
          entry.simulateReconnect();
          return {
            ok: true,
            entryId: entry.id,
            originalInput: entry.originalInput,
            reconnectCount: entry.reconnectCount,
          };
        }
      }
      return { ok: false, error: "No active ghostty.session.output subscription found" };
    },
  };
  window.__paseoE2E = E2E;

  try {
    const token = window.__PASEO_E2E_TOKEN__;
    if (typeof token !== "string" || token.length < 32) {
      throw new Error("Missing private capability token window.__PASEO_E2E_TOKEN__");
    }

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
    // Faithfully mirrors Paseo's single FIFO WebSocket ordering for PTY input writes
    // so rapid character-by-character CDP keystrokes cannot race across HTTP/1.1 sockets.
    let writeRpcQueue = Promise.resolve();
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
          const runRpc = async (input) => {
            const res = await fetch("/rpc", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-Bridge-Token": token,
              },
              body: JSON.stringify({ method, input }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) {
              throw new Error(data.error || ("RPC failed: " + method + " (" + res.status + ")"));
            }
            return typeof data.binaryBase64 === "string"
              ? base64ToUint8Array(data.binaryBase64)
              : data.output;
          };
          fn =
            method === "ghostty.session.write"
              ? (input) => {
                  const next = writeRpcQueue.then(() => runRpc(input));
                  writeRpcQueue = next.catch(() => {});
                  return next;
                }
              : runRpc;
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
          let unmounted = false;
          let streamGen = 0;
          let currentAbort = null;
          const capturedInput = { ...latestInputRef.current };
          const subKey = contract.name + ":" + (capturedInput.sessionId || "");

          const entry = {
            id: nextSubEntryId++,
            method: contract.name,
            originalInput: capturedInput,
            workerSubId: null,
            status: "connecting",
            reconnectCount: 0,
            simulateReconnect() {
              if (unmounted) return;
              entry.reconnectCount += 1;
              if (currentAbort) {
                currentAbort.abort();
                currentAbort = null;
              }
              // Faithfully mirrors Paseo 0.18.2 OwnedSubscription reconnect:
              // transparently resubscribes using the ORIGINAL mounted input.
              startStream(entry.originalInput);
            },
          };
          activeSubEntries.add(entry);

          function updateState(next) {
            entry.status = next.status === "error" ? "error:" + next.error.message : next.status;
            E2E.activeSubStates[subKey] = entry.status;
            setSubState(next);
          }

          function startStream(subInput) {
            const myGen = ++streamGen;
            const abortController = new AbortController();
            currentAbort = abortController;
            updateState({ status: "connecting" });

            (async () => {
              try {
                const response = await fetch("/subscribe", {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    "X-Bridge-Token": token,
                  },
                  body: JSON.stringify({ method: contract.name, input: subInput }),
                  signal: abortController.signal,
                });
                if (!response.ok || !response.body) {
                  throw new Error("Subscribe HTTP error " + response.status);
                }
                const reader = response.body.getReader();
                const decoder = new TextDecoder("utf-8");
                let buffer = "";

                while (!unmounted && myGen === streamGen) {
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
                    if (unmounted || myGen !== streamGen) break;

                    if (eventName === "live") {
                      const liveInfo = dataStr ? JSON.parse(dataStr) : {};
                      entry.workerSubId = liveInfo.subscriptionId || null;
                      updateState({ status: "live" });
                    } else if (eventName === "bin") {
                      // Deliver bytes directly to the compiled clientBundle without pre-callback spying!
                      const bytes = base64ToUint8Array(dataStr);
                      onEventRef.current(bytes);
                    } else if (eventName === "json") {
                      onEventRef.current(JSON.parse(dataStr));
                    } else if (eventName === "closed") {
                      const info = dataStr ? JSON.parse(dataStr) : {};
                      if (info.error) {
                        updateState({ status: "error", error: new Error(info.error) });
                      } else {
                        updateState({ status: "closed" });
                      }
                      return;
                    }
                  }
                }
                if (!unmounted && myGen === streamGen) {
                  updateState({ status: "closed" });
                }
              } catch (err) {
                if (unmounted || myGen !== streamGen || abortController.signal.aborted) return;
                const errorObj = err instanceof Error ? err : new Error(String(err));
                updateState({ status: "error", error: errorObj });
              }
            })();
          }

          startStream(entry.originalInput);

          return () => {
            unmounted = true;
            streamGen += 1;
            activeSubEntries.delete(entry);
            if (currentAbort) {
              currentAbort.abort();
              currentAbort = null;
            }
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
          // Exact 1/1 match confirmed by restty's WASM search status formatter.
          if (state.statusComplete === "1" && state.statusText === "1/1") {
            return state;
          }
          // restty's defaultStatusFormatter shows "${total}" ("1") until a match is selected via Enter.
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
          // If PTY output is still draining and search completed with "0", periodically rescan.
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

  // R7-M3: Per-run random 256-bit capability token injected privately via CDP (never in HTML/URLs).
  const bridgeToken = randomBytes(32).toString("hex");
  const expectedTokenBuf = Buffer.from(bridgeToken, "utf8");

  function isAuthorizedRequest(req) {
    const providedHeader = req.headers["x-bridge-token"];
    if (typeof providedHeader !== "string") return false;
    const providedBuf = Buffer.from(providedHeader, "utf8");
    if (providedBuf.length !== expectedTokenBuf.length) return false;
    return timingSafeEqual(providedBuf, expectedTokenBuf);
  }

  const createdSessionIds = [];
  const closedSessionIds = [];
  const writeSessionIds = [];
  const ackInitialCalls = [];
  const loadedFonts = [];
  const offsetGapEvents = [];
  const continueSubEvents = [];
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

    // 4. Start authenticated local HTTP + SSE bridge wired to the real plugin-process.js worker.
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

        // All mutating / daemon-bridging endpoints require the per-run X-Bridge-Token (timingSafeEqual).
        if (
          req.method === "POST" &&
          (reqUrl.pathname === "/rpc" ||
            reqUrl.pathname === "/subscribe" ||
            reqUrl.pathname.startsWith("/fault/"))
        ) {
          if (!isAuthorizedRequest(req)) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Forbidden: missing or invalid X-Bridge-Token" }));
            return;
          }
        }

        if (req.method === "POST" && reqUrl.pathname === "/rpc") {
          let bodyText;
          try {
            bodyText = await readRequestBody(req, MAX_HTTP_BODY_BYTES);
          } catch (err) {
            if (err?.code === "PAYLOAD_TOO_LARGE") {
              res.writeHead(413, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: err.message }));
              return;
            }
            throw err;
          }
          const { method, input } = JSON.parse(bodyText);
          if (typeof method !== "string" || !ALLOWED_RPC_METHODS.has(method)) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: `Disallowed RPC method: ${String(method)}` }));
            return;
          }
          try {
            const output = await invokeWorkerRpc(method, input);
            if (method === "ghostty.session.create" && output?.sessionId) {
              createdSessionIds.push(output.sessionId);
            } else if (method === "ghostty.session.close" && input?.sessionId) {
              closedSessionIds.push(input.sessionId);
            } else if (method === "ghostty.session.write" && input?.sessionId) {
              writeSessionIds.push({ sessionId: input.sessionId, data: input.data });
            } else if (method === "ghostty.session.ack-initial" && input?.sessionId) {
              ackInitialCalls.push({
                sessionId: input.sessionId,
                streamGeneration: input.streamGeneration,
                appliedOffset: input.appliedOffset,
                ok: Boolean(output?.ok),
              });
            } else if (method === "ghostty.fonts.read" && output instanceof Uint8Array) {
              loadedFonts.push({ id: input?.id, bytes: output.byteLength });
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            if (output instanceof Uint8Array) {
              res.end(
                JSON.stringify({ ok: true, binaryBase64: Buffer.from(output).toString("base64") }),
              );
            } else {
              res.end(JSON.stringify({ ok: true, output }));
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: message }));
          }
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/subscribe") {
          let bodyText;
          try {
            bodyText = await readRequestBody(req, MAX_HTTP_BODY_BYTES);
          } catch (err) {
            if (err?.code === "PAYLOAD_TOO_LARGE") {
              res.writeHead(413, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: err.message }));
              return;
            }
            throw err;
          }
          const { method, input } = JSON.parse(bodyText);
          if (typeof method !== "string" || !ALLOWED_SUB_METHODS.has(method)) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: `Disallowed subscription method: ${String(method)}` }));
            return;
          }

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

            if (method === "ghostty.session.output" && input?.mode === "continue") {
              continueSubEvents.push({
                sessionId: input.sessionId,
                fromOffset: input.fromOffset,
                subscriptionId: workerSub.subscriptionId,
              });
            }

            liveSent = true;
            res.write(`event: live\ndata: ${JSON.stringify({ subscriptionId: workerSub.subscriptionId })}\n\n`);
            for (const pendingEvt of bufferedEvents) {
              sendSseEvent(pendingEvt);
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
              });
            }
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

    // === Security Self-Test (R7-M3): verify unauthenticated / wrong-token / disallowed-method / >512 KiB gates ===
    const unauthRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: "ghostty.session.list", input: {} }),
    });
    if (unauthRes.status !== 403) {
      throw new Error(`Expected unauthenticated POST /rpc to return 403, got ${unauthRes.status}`);
    }
    const wrongTokRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bridge-Token": "0".repeat(bridgeToken.length),
      },
      body: JSON.stringify({ method: "ghostty.session.list", input: {} }),
    });
    if (wrongTokRes.status !== 403) {
      throw new Error(`Expected wrong-token POST /rpc to return 403, got ${wrongTokRes.status}`);
    }
    const disallowedRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bridge-Token": bridgeToken,
      },
      body: JSON.stringify({ method: "paseo.settings.write", input: {} }),
    });
    if (disallowedRes.status !== 403) {
      throw new Error(`Expected disallowed RPC method to return 403, got ${disallowedRes.status}`);
    }
    const oversizedRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bridge-Token": bridgeToken,
      },
      body: JSON.stringify({
        method: "ghostty.session.write",
        input: { sessionId: "x", data: "A".repeat(MAX_HTTP_BODY_BYTES + 1024) },
      }),
    });
    if (oversizedRes.status !== 413) {
      throw new Error(`Expected oversized >512 KiB POST /rpc to return 413, got ${oversizedRes.status}`);
    }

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
      "--window-size=1280,720",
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
    await cdp.sendPage("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // Inject the 256-bit capability token PRIVATELY into Chromium before navigation (never in HTML/URLs!).
    await cdp.sendPage("Page.addScriptToEvaluateOnNewDocument", {
      source: `Object.defineProperty(window, "__PASEO_E2E_TOKEN__", { value: ${JSON.stringify(bridgeToken)}, writable: false, configurable: false, enumerable: false });`,
    });

    pass(
      "Browser E2E security gates verified (private --remote-debugging-pipe fds 3/4, 256-bit capability token via Page.addScriptToEvaluateOnNewDocument, unauth/wrong-token/disallowed-method -> 403, >512 KiB -> 413)",
    );

    const getDiagnostics = async () => {
      const pageState = await cdp
        .evaluate(`(() => ({
          mounted: window.__paseoE2E?.mounted,
          mountError: window.__paseoE2E?.mountError,
          tabState: window.__paseoE2E?.tabState,
          toasts: window.__paseoE2E?.toasts,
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
        createdSessionIds,
        closedSessionIds,
        ackInitialCalls,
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

    // === Step A: Compiled clientBundle + REAL restty@0.3.0 (WebGL2 SwiftShader) + real host fonts + ack-initial + WASM Find + pixel check ===
    const stepAReady = await waitFor(
      "Step A: mounted GhosttyTerminalPanel with WebGL2/WebGPU canvas, loaded host font, live PTY, and ack-initial",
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

    // Record exact original <canvas> DOM node identity & active output subscription ID!
    const origCanvasInfo = await cdp.evaluate("window.__paseoE2E.captureOriginalCanvas()");
    const origSubInfo = await cdp.evaluate("window.__paseoE2E.getActiveOutputSubInfo()");
    if (!origCanvasInfo || !origSubInfo?.workerSubId) {
      throw new Error(
        `Failed to capture original canvas/sub identity (canvas=${JSON.stringify(origCanvasInfo)}, sub=${JSON.stringify(origSubInfo)})`,
      );
    }

    // Type a real shell command via Chrome CDP keyboard events and verify via REAL restty@0.3.0 WASM Find UI (1/1)!
    await typeTerminalCommandViaCdp(cdp, "printf %s-%s browser e2e-ok\n");
    await assertMarkersInResttyWasmFind(cdp, ["browser-e2e-ok"], getDiagnostics);

    // Verify composited WebGL2 <canvas> screenshot contains non-blank rendered pixels (multiple RGB colors).
    const shot = await cdp.sendPage("Page.captureScreenshot", {
      format: "png",
      clip: {
        x: Math.max(0, Math.floor(origCanvasInfo.rect.x)),
        y: Math.max(0, Math.floor(origCanvasInfo.rect.y)),
        width: Math.min(Math.floor(origCanvasInfo.rect.width), 640),
        height: Math.min(Math.floor(origCanvasInfo.rect.height), 360),
        scale: 1,
      },
    });
    const pixelStats = countDistinctPngRgbColors(Buffer.from(shot.data, "base64"));
    if (pixelStats.distinctColors < 4) {
      throw new Error(
        `Rendered terminal canvas appears blank/solid (${pixelStats.distinctColors} distinct RGB color(s) across ${pixelStats.width}x${pixelStats.height})`,
      );
    }

    const stepAWrites = writeSessionIds.filter((w) => w.sessionId === initialSessionId);
    if (stepAWrites.length === 0) {
      throw new Error(`Expected ghostty.session.write RPC calls for ${initialSessionId}`);
    }

    pass(
      `Browser E2E Step A passed (backend=${stepAReady.backend}, canvas=${stepAReady.canvasWidth}x${stepAReady.canvasHeight}, ${pixelStats.distinctColors}+ distinct composited RGB colors, ${loadedFonts.length} daemon font(s) / ${totalFontBytes} B, ack-initial ok, real restty WASM Find verified "browser-e2e-ok" 1/1, zero CDN)`,
    );

    // === Step B: Atomic handover rollback on staging output subscription failure + canvas/subscription identity survival ===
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
      "Step B: provisional session rejected, closed, and original canvas + subscription kept intact",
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

    // === Step C (R7-L1 + R7-H1): Wrapped-ring (>2 MiB configured replay cap) transparent Paseo reconnect continuity ===
    // Emit paced ~240 KiB batches via simple `seq` commands until the server replay ring wraps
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
        `Expected active subscription original fromOffset to be stale (< replayStartOffset=${wrappedInfo.replayStartOffset}) before simulating Paseo reconnect, got ${JSON.stringify(preReconnectSub)}`,
      );
    }

    const gapCountBefore = offsetGapEvents.length;
    const continueCountBefore = continueSubEvents.length;

    const reconnTrigger = await cdp.evaluate("window.__paseoE2E.simulatePaseoReconnect()");
    if (!reconnTrigger?.ok) {
      throw new Error(`simulatePaseoReconnect failed: ${JSON.stringify(reconnTrigger)}`);
    }

    const resumedState = await waitFor(
      "Step C: wrapped-ring ERR_OFFSET_GAP rejected stale fromOffset:0 and panel resumed seamlessly with mode='continue'",
      STEP_TIMEOUT_MS,
      async () => {
        const newGap = offsetGapEvents
          .slice(gapCountBefore)
          .find((g) => g.sessionId === initialSessionId);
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
      throw new Error("Expected exact same <canvas> DOM element to survive wrapped-ring reconnect without reset");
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
      `Browser E2E Step C passed (wrapped ring replayStartOffset=${wrappedInfo.replayStartOffset}, stale fromOffset=0 triggered "${resumedState.newGap.error}", resumed seamlessly at mode="continue" fromOffset=${resumedState.newContinue.fromOffset} with same <canvas> & zero historyGap banner, real restty WASM Find verified BOTH "after-wrap-ok" 1/1 AND pre-reconnect "pre-wrap-marker" 1/1, 0 uncaught page exceptions)`,
    );

    // === Step D: Clean Chrome close + graceful plugin-process.js shutdown (exit code 0) ===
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

    pass("Browser E2E Step D passed (Chrome closed via pipe, Paseo plugin-process.js shut down cleanly with exit code 0)");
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
