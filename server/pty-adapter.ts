import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Writable } from "node:stream";
import { execCommand } from "@getpaseo/plugin/server";
import type { PtyBackend, TmuxSessionInfo } from "../shared/contracts";

export interface PtyProcess {
  readonly backend: PtyBackend;
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: NodeJS.Signals): void;
  onData(cb: (chunk: Uint8Array) => void): () => void;
  onExit(cb: (exitCode: number) => void): () => void;
}

export interface SpawnPtyOptions {
  shell: string;
  args?: readonly string[];
  cwd: string;
  cols: number;
  rows: number;
  env?: NodeJS.ProcessEnv;
  preferredBackend?: PtyBackend | "auto";
}

export type PtySpawner = (options: SpawnPtyOptions) => PtyProcess;

export interface BuildPtyEnvOptions {
  baseEnv?: NodeJS.ProcessEnv;
  stripTmux?: boolean;
}

export interface TmuxSessionListResult {
  available: boolean;
  sessions: TmuxSessionInfo[];
}

export type ExecCommandLike = (
  command: string,
  args: string[],
  options?: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

interface NodePtyDisposable {
  dispose(): void;
}

interface NodePtyInstance {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string | Uint8Array) => void): NodePtyDisposable;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): NodePtyDisposable;
}

interface NodePtyModule {
  spawn(
    file: string,
    args: string[] | string,
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string | undefined>;
      encoding?: string | null;
    },
  ): NodePtyInstance;
}

const textEncoder = new TextEncoder();

const DEFAULT_SHELL_CANDIDATES = ["/bin/zsh", "/bin/bash", "/bin/sh"] as const;
const SIMPLE_COMMAND_NAME_PATTERN = /^[a-zA-Z0-9._-]+$/;
const TMUX_SESSION_NAME_PATTERN = /^[a-zA-Z0-9._-]+$/;
const MAX_TMUX_SESSION_NAME_LENGTH = 128;
const FORBIDDEN_PATH_CHAR_PATTERN = /[\0\r\n]/;

/**
 * Self-contained POSIX PTY bridge for environments where native `node-pty`
 * cannot be resolved (for example CI runners or stripped plugin sandboxes).
 *
 * File descriptor layout:
 * - fd 0 (stdin): raw user input forwarded to PTY master
 * - fd 1 (stdout): raw PTY output bytes streamed directly to Node
 * - fd 2 (stderr): Python diagnostics
 * - fd 3 (control): newline-delimited control commands (`R <cols> <rows>\n`)
 */
const PYTHON_PTY_BRIDGE = [
  "import errno, fcntl, os, pty, select, signal, struct, sys, termios",
  "shell = sys.argv[1]",
  "cols = max(1, int(sys.argv[2]))",
  "rows = max(1, int(sys.argv[3]))",
  "extra_args = sys.argv[4:]",
  "master_fd, slave_fd = pty.openpty()",
  "def set_winsize(fd, r, c):",
  "    try:",
  "        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))",
  "    except OSError:",
  "        pass",
  "set_winsize(slave_fd, rows, cols)",
  "try:",
  "    attrs = termios.tcgetattr(slave_fd)",
  "    if hasattr(termios, 'IUTF8'):",
  "        attrs[0] |= termios.IUTF8",
  "    termios.tcsetattr(slave_fd, termios.TCSANOW, attrs)",
  "except Exception:",
  "    pass",
  "pid = os.fork()",
  "if pid == 0:",
  "    os.setsid()",
  "    try:",
  "        if hasattr(termios, 'TIOCSCTTY'):",
  "            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)",
  "    except OSError:",
  "        pass",
  "    os.close(master_fd)",
  "    try:",
  "        os.close(3)",
  "    except OSError:",
  "        pass",
  "    os.dup2(slave_fd, 0)",
  "    os.dup2(slave_fd, 1)",
  "    os.dup2(slave_fd, 2)",
  "    if slave_fd > 2:",
  "        os.close(slave_fd)",
  "    signal.signal(signal.SIGPIPE, signal.SIG_DFL)",
  "    try:",
  "        os.execvp(shell, [shell] + extra_args)",
  "    except OSError as exc:",
  "        sys.stderr.write(f'Failed to exec {shell}: {exc}\\n')",
  "        os._exit(127)",
  "os.close(slave_fd)",
  "def forward_signal(signum, _frame):",
  "    try:",
  "        os.killpg(pid, signum)",
  "    except OSError:",
  "        try:",
  "            os.kill(pid, signum)",
  "        except OSError:",
  "            pass",
  "for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):",
  "    signal.signal(sig, forward_signal)",
  "def set_nonblocking(fd):",
  "    try:",
  "        os.set_blocking(fd, False)",
  "        return True",
  "    except OSError:",
  "        return False",
  "set_nonblocking(master_fd)",
  "stdin_open = set_nonblocking(0)",
  "ctrl_open = set_nonblocking(3)",
  "ctrl_buf = b''",
  "def write_all(fd, data):",
  "    view = memoryview(data)",
  "    total = 0",
  "    while total < len(view):",
  "        try:",
  "            written = os.write(fd, view[total:])",
  "            if written <= 0:",
  "                return False",
  "            total += written",
  "        except BlockingIOError:",
  "            select.select([], [fd], [], 0.1)",
  "        except OSError:",
  "            return False",
  "    return True",
  "exit_status = None",
  "def poll_child():",
  "    global exit_status",
  "    if exit_status is not None:",
  "        return True",
  "    try:",
  "        waited_pid, status = os.waitpid(pid, os.WNOHANG)",
  "        if waited_pid == pid:",
  "            exit_status = status",
  "            return True",
  "    except ChildProcessError:",
  "        exit_status = 0",
  "        return True",
  "    return False",
  "while True:",
  "    read_fds = [master_fd]",
  "    if stdin_open:",
  "        read_fds.append(0)",
  "    if ctrl_open:",
  "        read_fds.append(3)",
  "    try:",
  "        ready, _, _ = select.select(read_fds, [], [], 0.15)",
  "    except InterruptedError:",
  "        continue",
  "    except OSError:",
  "        break",
  "    if master_fd in ready:",
  "        try:",
  "            chunk = os.read(master_fd, 65536)",
  "        except BlockingIOError:",
  "            chunk = None",
  "        except OSError as exc:",
  "            if exc.errno in (errno.EIO, errno.EBADF):",
  "                break",
  "            break",
  "        if chunk is not None:",
  "            if not chunk:",
  "                break",
  "            if not write_all(1, chunk):",
  "                break",
  "    if stdin_open and 0 in ready:",
  "        try:",
  "            data = os.read(0, 65536)",
  "        except BlockingIOError:",
  "            data = None",
  "        except OSError:",
  "            data = b''",
  "        if data is not None:",
  "            if not data:",
  "                stdin_open = False",
  "            else:",
  "                write_all(master_fd, data)",
  "    if ctrl_open and 3 in ready:",
  "        try:",
  "            ctrl = os.read(3, 4096)",
  "        except BlockingIOError:",
  "            ctrl = None",
  "        except OSError:",
  "            ctrl = b''",
  "        if ctrl is not None:",
  "            if not ctrl:",
  "                ctrl_open = False",
  "            else:",
  "                ctrl_buf += ctrl",
  "                while b'\\n' in ctrl_buf:",
  "                    line, ctrl_buf = ctrl_buf.split(b'\\n', 1)",
  "                    parts = line.strip().split()",
  "                    if len(parts) == 3 and parts[0] == b'R':",
  "                        try:",
  "                            new_cols = max(1, min(1000, int(parts[1])))",
  "                            new_rows = max(1, min(1000, int(parts[2])))",
  "                            set_winsize(master_fd, new_rows, new_cols)",
  "                        except ValueError:",
  "                            pass",
  "    if poll_child():",
  "        while True:",
  "            try:",
  "                drain_ready, _, _ = select.select([master_fd], [], [], 0.05)",
  "            except OSError:",
  "                break",
  "            if not drain_ready:",
  "                break",
  "            try:",
  "                tail = os.read(master_fd, 65536)",
  "            except OSError:",
  "                break",
  "            if not tail:",
  "                break",
  "            write_all(1, tail)",
  "        break",
  "try:",
  "    os.close(master_fd)",
  "except OSError:",
  "    pass",
  "if exit_status is None:",
  "    try:",
  "        _, exit_status = os.waitpid(pid, 0)",
  "    except ChildProcessError:",
  "        exit_status = 0",
  "if os.WIFEXITED(exit_status):",
  "    sys.exit(os.WEXITSTATUS(exit_status))",
  "elif os.WIFSIGNALED(exit_status):",
  "    sys.exit(128 + os.WTERMSIG(exit_status))",
  "else:",
  "    sys.exit(1)",
].join("\n");

let cachedNodePty: NodePtyModule | null | undefined;

function toStandaloneUint8Array(data: string | Uint8Array): Uint8Array {
  if (typeof data === "string") {
    const encoded = textEncoder.encode(data);
    const out = new Uint8Array(encoded.byteLength);
    out.set(encoded);
    return out;
  }
  const out = new Uint8Array(data.byteLength);
  out.set(data);
  return out;
}

function clampDimension(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function isExecutableFile(candidate: string): boolean {
  if (!candidate || FORBIDDEN_PATH_CHAR_PATTERN.test(candidate)) {
    return false;
  }
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    const mode = process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK;
    fs.accessSync(candidate, mode);
    return true;
  } catch {
    return false;
  }
}

function resolveBinaryOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  checkExecutable: (filePath: string) => boolean,
): string | null {
  if (!SIMPLE_COMMAND_NAME_PATTERN.test(name)) {
    return null;
  }
  const rawPath = env.PATH ?? process.env.PATH ?? "";
  for (const dir of rawPath.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, name);
    if (checkExecutable(full)) {
      return full;
    }
  }
  return null;
}

function resolveValidatedExecutable(
  rawCandidate: string | undefined,
  env: NodeJS.ProcessEnv,
  checkExecutable: (filePath: string) => boolean,
): string | null {
  if (typeof rawCandidate !== "string" || FORBIDDEN_PATH_CHAR_PATTERN.test(rawCandidate)) {
    return null;
  }
  const trimmed = rawCandidate.trim();
  if (!trimmed) {
    return null;
  }
  if (path.isAbsolute(trimmed)) {
    return checkExecutable(trimmed) ? trimmed : null;
  }
  if (SIMPLE_COMMAND_NAME_PATTERN.test(trimmed)) {
    return resolveBinaryOnPath(trimmed, env, checkExecutable);
  }
  return null;
}

/**
 * Resolves a validated executable shell path.
 * Rejects control characters (NUL/CR/LF) and relative traversal paths,
 * falling back to `$SHELL`, `/bin/zsh`, `/bin/bash`, `/bin/sh`.
 */
export function resolveShell(
  preferredShell?: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    checkExecutable?: (filePath: string) => boolean;
  },
): string {
  const env = options?.env ?? process.env;
  const checkExecutable = options?.checkExecutable ?? isExecutableFile;

  const preferred = resolveValidatedExecutable(preferredShell, env, checkExecutable);
  if (preferred) return preferred;

  const envShell = resolveValidatedExecutable(env.SHELL, env, checkExecutable);
  if (envShell) return envShell;

  for (const candidate of DEFAULT_SHELL_CANDIDATES) {
    if (checkExecutable(candidate)) {
      return candidate;
    }
  }

  return "/bin/sh";
}

/**
 * Builds a clean terminal environment for spawned PTY children.
 */
export function buildPtyEnv(options?: BuildPtyEnvOptions): Record<string, string> {
  const source = options?.baseEnv ?? process.env;
  const env: Record<string, string> = {};

  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string") {
      env[key] = value;
    }
  }

  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = "ghostty";

  if (!env.LANG || env.LANG.trim().length === 0) {
    env.LANG = "en_US.UTF-8";
  }

  if (options?.stripTmux) {
    delete env.TMUX;
    delete env.TMUX_PANE;
    delete env.TMUX_PLUGIN_MANAGER_PATH;
  }

  return env;
}

/**
 * Validates a tmux session name against a strict allowlist to prevent
 * argument or shell injection when attaching or creating tmux sessions.
 */
export function sanitizeTmuxSessionName(name: string): string | null {
  if (FORBIDDEN_PATH_CHAR_PATTERN.test(name)) {
    return null;
  }
  const trimmed = name.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_TMUX_SESSION_NAME_LENGTH ||
    !TMUX_SESSION_NAME_PATTERN.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Builds a deterministic, strictly sanitized tmux session name from a user
 * prefix and workspace ID for `tmuxAutoAttach`.
 */
export function buildAutoTmuxSessionName(prefix: string, workspaceId: string): string {
  const normalizeSegment = (raw: string, fallback: string, maxLen: number): string => {
    const cleaned = raw
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, maxLen);
    return cleaned.length > 0 ? cleaned : fallback;
  };

  const cleanPrefix = normalizeSegment(prefix, "paseo", 32);
  const cleanWorkspace = normalizeSegment(workspaceId, "default", 32);
  const combined = `${cleanPrefix}-${cleanWorkspace}`.slice(0, 64);
  return sanitizeTmuxSessionName(combined) ?? "paseo-default";
}

/**
 * Locates the `tmux` executable on PATH (or standard Homebrew/POSIX locations).
 */
export function resolveTmuxBinary(
  options?: {
    env?: NodeJS.ProcessEnv;
    checkExecutable?: (filePath: string) => boolean;
  },
): string | null {
  const env = options?.env ?? process.env;
  const checkExecutable = options?.checkExecutable ?? isExecutableFile;

  const fromPath = resolveBinaryOnPath("tmux", env, checkExecutable);
  if (fromPath) return fromPath;

  for (const fallback of ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"]) {
    if (checkExecutable(fallback)) {
      return fallback;
    }
  }
  return null;
}

function isNodePtyModule(value: unknown): value is NodePtyModule {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "spawn") === "function"
  );
}

function getSafeImportMetaUrl(): string | null {
  try {
    // When Paseo's esbuild bundles index.server.ts to CommonJS, `import.meta`
    // evaluates to `{}` so `import.meta.url` is undefined.
    const url: unknown = import.meta.url;
    return typeof url === "string" && url.length > 0 ? url : null;
  } catch {
    return null;
  }
}

/**
 * Dynamically resolves `node-pty` at runtime without using any static string
 * literal so Paseo's esbuild server bundler never tries to bundle native `.node`
 * addons. Checks Paseo's bundled `runtimeRequire`, the plugin's module context,
 * and `@getpaseo/server`'s `node_modules` tree.
 */
export function loadNodePty(): NodePtyModule | null {
  if (cachedNodePty !== undefined) {
    return cachedNodePty;
  }

  const pkgName = ["node", "pty"].join("-");
  const serverPkgName = ["@getpaseo", "server"].join("/");

  const tryLoadWith = (loader: ((specifier: string) => unknown) & { resolve?: (specifier: string) => string }): NodePtyModule | null => {
    try {
      const mod = loader(pkgName);
      if (isNodePtyModule(mod)) return mod;
    } catch {
      // Try @getpaseo/server resolution next
    }

    if (typeof loader.resolve === "function") {
      try {
        const serverEntry = loader.resolve(serverPkgName);
        const serverReq = createRequire(serverEntry);
        const mod: unknown = serverReq(pkgName);
        if (isNodePtyModule(mod)) return mod;
      } catch {
        // Not resolvable via @getpaseo/server
      }
    }

    return null;
  };

  // 1. Paseo's bundle-evaluator wraps server bundles in `(function(require) { ... })`
  // where `require` delegates to `@getpaseo/server`'s host `createRequire`.
  const hostRequire =
    typeof require === "function"
      ? (require as ((specifier: string) => unknown) & { resolve?: (specifier: string) => string })
      : null;
  if (hostRequire) {
    const loaded = tryLoadWith(hostRequire);
    if (loaded) {
      cachedNodePty = loaded;
      return loaded;
    }
  }

  // 2. Direct ESM / Vitest module context (`createRequire(import.meta.url)`).
  const metaUrl = getSafeImportMetaUrl();
  if (metaUrl) {
    try {
      const loaded = tryLoadWith(createRequire(metaUrl));
      if (loaded) {
        cachedNodePty = loaded;
        return loaded;
      }
    } catch {
      // Ignore invalid URL contexts
    }
  }

  // 3. Working-directory fallback (useful when running outside bundled contexts).
  try {
    const cwdReq = createRequire(path.join(process.cwd(), "package.json"));
    const loaded = tryLoadWith(cwdReq);
    if (loaded) {
      cachedNodePty = loaded;
      return loaded;
    }
  } catch {
    // Ignore
  }

  cachedNodePty = null;
  return null;
}

function spawnWithNodePty(nodePty: NodePtyModule, options: SpawnPtyOptions): PtyProcess {
  const cols = clampDimension(options.cols, 10, 500, 120);
  const rows = clampDimension(options.rows, 4, 200, 36);
  const env = buildPtyEnv({ baseEnv: options.env });
  const args = options.args ? [...options.args] : [];

  const instance = nodePty.spawn(options.shell, args, {
    name: env.TERM ?? "xterm-256color",
    cols,
    rows,
    cwd: options.cwd,
    env,
    encoding: "utf8",
  });

  const dataListeners = new Set<(chunk: Uint8Array) => void>();
  const exitListeners = new Set<(exitCode: number) => void>();
  let exited = false;
  let finalExitCode: number | null = null;

  const dataDisp = instance.onData((raw) => {
    const chunk = toStandaloneUint8Array(raw);
    if (chunk.byteLength === 0) return;
    for (const listener of [...dataListeners]) {
      try {
        listener(chunk);
      } catch {
        // Isolate listener failures
      }
    }
  });

  const exitDisp = instance.onExit(({ exitCode, signal }) => {
    if (exited) return;
    exited = true;
    const resolvedCode =
      typeof exitCode === "number" && Number.isFinite(exitCode)
        ? exitCode
        : typeof signal === "number" && signal > 0
          ? 128 + signal
          : 0;
    finalExitCode = resolvedCode;
    dataDisp.dispose();
    exitDisp.dispose();
    for (const listener of [...exitListeners]) {
      try {
        listener(resolvedCode);
      } catch {
        // Isolate listener failures
      }
    }
    dataListeners.clear();
    exitListeners.clear();
  });

  return {
    backend: "node-pty",
    pid: instance.pid,
    write(data: string) {
      if (exited || data.length === 0) return;
      try {
        instance.write(data);
      } catch {
        // Ignore writes racing with process exit
      }
    },
    resize(nextCols: number, nextRows: number) {
      if (exited) return;
      const safeCols = clampDimension(nextCols, 10, 500, cols);
      const safeRows = clampDimension(nextRows, 4, 200, rows);
      try {
        instance.resize(safeCols, safeRows);
      } catch {
        // Ignore resize racing with process exit
      }
    },
    kill(signal?: NodeJS.Signals) {
      if (exited) return;
      try {
        if (process.platform === "win32") {
          instance.kill();
        } else {
          instance.kill(signal);
        }
      } catch {
        // Process may already have exited
      }
    },
    onData(cb: (chunk: Uint8Array) => void) {
      if (exited) return () => {};
      dataListeners.add(cb);
      return () => {
        dataListeners.delete(cb);
      };
    },
    onExit(cb: (exitCode: number) => void) {
      if (exited && finalExitCode !== null) {
        const code = finalExitCode;
        queueMicrotask(() => cb(code));
        return () => {};
      }
      exitListeners.add(cb);
      return () => {
        exitListeners.delete(cb);
      };
    },
  };
}

export function spawnPythonPty(options: SpawnPtyOptions): PtyProcess {
  const cols = clampDimension(options.cols, 10, 500, 120);
  const rows = clampDimension(options.rows, 4, 200, 36);
  const env = buildPtyEnv({ baseEnv: options.env });
  const args = options.args ? [...options.args] : [];

  const child: ChildProcess = spawn(
    "python3",
    ["-u", "-c", PYTHON_PTY_BRIDGE, options.shell, String(cols), String(rows), ...args],
    {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    },
  );

  const stdinStream = child.stdin;
  const stdoutStream = child.stdout;
  const stderrStream = child.stderr;
  const ctrlStream = (child.stdio[3] ?? null) as Writable | null;

  stdinStream?.on("error", () => {});
  ctrlStream?.on("error", () => {});

  const dataListeners = new Set<(chunk: Uint8Array) => void>();
  const exitListeners = new Set<(exitCode: number) => void>();
  let exited = false;
  let finalExitCode: number | null = null;

  const emitData = (raw: Buffer | string) => {
    const chunk = toStandaloneUint8Array(raw);
    if (chunk.byteLength === 0) return;
    for (const listener of [...dataListeners]) {
      try {
        listener(chunk);
      } catch {
        // Isolate listener failures
      }
    }
  };

  const emitExit = (code: number) => {
    if (exited) return;
    exited = true;
    finalExitCode = code;
    for (const listener of [...exitListeners]) {
      try {
        listener(code);
      } catch {
        // Isolate listener failures
      }
    }
    dataListeners.clear();
    exitListeners.clear();
  };

  stdoutStream?.on("data", emitData);
  stderrStream?.on("data", (raw: Buffer | string) => {
    // Only forward bridge diagnostic output if python itself fails before exec
    const text = typeof raw === "string" ? raw : raw.toString("utf8");
    if (text.trim().length > 0) {
      console.error(`[ghostty-terminal][python-pty] ${text.trim()}`);
    }
  });

  child.on("error", (err) => {
    console.error(`[ghostty-terminal][python-pty] spawn error: ${err.message}`);
    emitExit(127);
  });

  child.on("close", (code, signal) => {
    const resolved =
      typeof code === "number"
        ? code
        : signal
          ? 128
          : 0;
    emitExit(resolved);
  });

  return {
    backend: "python-pty",
    pid: child.pid ?? -1,
    write(data: string) {
      if (exited || data.length === 0 || !stdinStream || stdinStream.destroyed || !stdinStream.writable) {
        return;
      }
      try {
        stdinStream.write(data, "utf8");
      } catch {
        // Ignore EPIPE racing with exit
      }
    },
    resize(nextCols: number, nextRows: number) {
      if (exited || !ctrlStream || ctrlStream.destroyed || !ctrlStream.writable) {
        return;
      }
      const safeCols = clampDimension(nextCols, 10, 500, cols);
      const safeRows = clampDimension(nextRows, 4, 200, rows);
      try {
        ctrlStream.write(`R ${safeCols} ${safeRows}\n`, "ascii");
      } catch {
        // Ignore EPIPE racing with exit
      }
    },
    kill(signal: NodeJS.Signals = "SIGHUP") {
      if (exited) return;
      try {
        child.kill(signal);
      } catch {
        // Ignore if already dead
      }
    },
    onData(cb: (chunk: Uint8Array) => void) {
      if (exited) return () => {};
      dataListeners.add(cb);
      return () => {
        dataListeners.delete(cb);
      };
    },
    onExit(cb: (exitCode: number) => void) {
      if (exited && finalExitCode !== null) {
        const code = finalExitCode;
        queueMicrotask(() => cb(code));
        return () => {};
      }
      exitListeners.add(cb);
      return () => {
        exitListeners.delete(cb);
      };
    },
  };
}

/**
 * Spawns a real PTY using dynamically loaded `node-pty` when available,
 * transparently falling back to the POSIX `python3` PTY bridge otherwise.
 */
export function spawnPty(options: SpawnPtyOptions): PtyProcess {
  const preference = options.preferredBackend ?? "auto";

  if (preference !== "python-pty") {
    const nodePty = loadNodePty();
    if (nodePty) {
      try {
        return spawnWithNodePty(nodePty, options);
      } catch (err) {
        if (preference === "node-pty") {
          throw err;
        }
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[ghostty-terminal] node-pty spawn failed, falling back to python-pty: ${message}`);
      }
    } else if (preference === "node-pty") {
      throw new Error("node-pty backend was requested but could not be loaded");
    }
  }

  if (process.platform === "win32") {
    throw new Error("Neither node-pty nor a POSIX PTY fallback is available on Windows");
  }

  return spawnPythonPty(options);
}

/**
 * Lists active tmux sessions via Paseo's `execCommand`, safely returning
 * `{ available: false, sessions: [] }` if `tmux` is not installed or no
 * tmux server is currently running.
 */
export async function listTmuxSessions(
  cwd: string,
  exec: ExecCommandLike = execCommand,
): Promise<TmuxSessionListResult> {
  try {
    const { stdout } = await exec(
      "tmux",
      ["list-sessions", "-F", "#{session_name}\t#{session_windows}\t#{session_attached}"],
      { cwd, timeout: 3000 },
    );

    const sessions: TmuxSessionInfo[] = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const name = parts[0].trim();
      if (!name) continue;
      const parsedWindows = Number.parseInt(parts[1], 10);
      const parsedAttached = Number.parseInt(parts[2], 10);
      sessions.push({
        name,
        windows: Number.isFinite(parsedWindows) && parsedWindows >= 0 ? parsedWindows : 1,
        attached: Number.isFinite(parsedAttached) && parsedAttached > 0,
      });
    }

    return { available: true, sessions };
  } catch {
    return { available: false, sessions: [] };
  }
}
