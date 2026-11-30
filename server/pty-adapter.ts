import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Writable } from "node:stream";
import { execCommand } from "@getpaseo/plugin/server";
import type { PtyBackend, TmuxSessionInfo } from "../shared/contracts";

export const MAX_PENDING_INPUT_BYTES = 256 * 1024; // 256 KiB

export const TRUSTED_PYTHON_PATHS = [
  "/usr/bin/python3",
  "/opt/homebrew/bin/python3",
  "/usr/local/bin/python3",
  "/bin/python3",
] as const;

export interface PtyWriteResult {
  readonly ok: boolean;
  readonly error: string | null;
}

export interface PtyProcess {
  readonly backend: PtyBackend;
  readonly pid: number;
  write(data: string): PtyWriteResult;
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
  pythonBinary?: string;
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

export interface ListTmuxSessionsOptions {
  exec?: ExecCommandLike;
  tmuxBinary?: string | null;
  env?: NodeJS.ProcessEnv;
  checkExecutable?: (filePath: string) => boolean;
}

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
const TMUX_ATTACH_TARGET_PATTERN = /^(\$[0-9]+|[a-zA-Z0-9._-]+)$/;
const MAX_TMUX_SESSION_NAME_LENGTH = 128;
const FORBIDDEN_PATH_CHAR_PATTERN = /[\0\r\n]/;

/**
 * Self-contained POSIX PTY bridge launched strictly with `python3 -I -S -u -c`
 * and `cwd: "/"` so untrusted workspaces cannot hijack `sys.path[0]`, `site`,
 * or `PYTHON*` environment variables.
 *
 * File descriptor layout:
 * - fd 0 (stdin): raw user input multiplexed nonblocking into PTY master
 * - fd 1 (stdout): raw PTY output bytes streamed nonblocking to Node
 * - fd 2 (stderr): Python diagnostics
 * - fd 3 (control): newline-delimited resize commands (`R <cols> <rows>\n` or `<cols> <rows>\n`)
 *
 * argv layout:
 * - argv[1]: shell executable
 * - argv[2]: target working directory (applied via `os.chdir` ONLY inside the forked child)
 * - argv[3]: cols
 * - argv[4]: rows
 * - argv[5:]: shell arguments
 */
export const PYTHON_PTY_BRIDGE = [
  "import errno, fcntl, os, pty, select, signal, struct, sys, termios, time",
  "shell = sys.argv[1]",
  "target_cwd = sys.argv[2]",
  "cols = max(1, int(sys.argv[3]))",
  "rows = max(1, int(sys.argv[4]))",
  "extra_args = sys.argv[5:]",
  "MAX_PENDING_IN = 262144",
  "MAX_PENDING_OUT = 1048576",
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
  "        os.chdir(target_cwd)",
  "    except OSError as exc:",
  "        sys.stderr.write(f'Failed to chdir to {target_cwd}: {exc}\\n')",
  "        os._exit(126)",
  "    child_env = dict(os.environ)",
  "    child_env['PWD'] = target_cwd",
  "    try:",
  "        os.execvpe(shell, [shell] + extra_args, child_env)",
  "    except OSError as exc:",
  "        sys.stderr.write(f'Failed to exec {shell}: {exc}\\n')",
  "        os._exit(127)",
  "os.close(slave_fd)",
  "def kill_group(signum):",
  "    try:",
  "        os.killpg(pid, signum)",
  "    except OSError:",
  "        try:",
  "            os.kill(pid, signum)",
  "        except OSError:",
  "            pass",
  "def forward_signal(signum, _frame):",
  "    kill_group(signum)",
  "for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):",
  "    signal.signal(sig, forward_signal)",
  "def set_nonblocking(fd):",
  "    try:",
  "        os.set_blocking(fd, False)",
  "        return True",
  "    except OSError:",
  "        return False",
  "set_nonblocking(master_fd)",
  "set_nonblocking(1)",
  "stdin_open = set_nonblocking(0)",
  "ctrl_open = set_nonblocking(3)",
  "ctrl_buf = b''",
  "pending_in = bytearray()",
  "pending_out = bytearray()",
  "stdout_open = True",
  "master_open = True",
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
  "def terminate_and_reap():",
  "    global exit_status",
  "    if poll_child():",
  "        return",
  "    for sig, wait_sec in ((signal.SIGHUP, 0.3), (signal.SIGTERM, 0.3), (signal.SIGKILL, 0.5)):",
  "        kill_group(sig)",
  "        deadline = time.monotonic() + wait_sec",
  "        while time.monotonic() < deadline:",
  "            if poll_child():",
  "                return",
  "            time.sleep(0.02)",
  "    if exit_status is None:",
  "        try:",
  "            _, exit_status = os.waitpid(pid, 0)",
  "        except ChildProcessError:",
  "            exit_status = 0",
  "while master_open and stdout_open:",
  "    if not stdin_open and not ctrl_open:",
  "        terminate_and_reap()",
  "        break",
  "    rlist = []",
  "    wlist = []",
  "    if len(pending_out) < MAX_PENDING_OUT:",
  "        rlist.append(master_fd)",
  "    if stdin_open and (len(pending_in) < MAX_PENDING_IN or not ctrl_open):",
  "        rlist.append(0)",
  "    if ctrl_open:",
  "        rlist.append(3)",
  "    if pending_in:",
  "        wlist.append(master_fd)",
  "    if pending_out:",
  "        wlist.append(1)",
  "    try:",
  "        readable, writable, _ = select.select(rlist, wlist, [], 0.1)",
  "    except InterruptedError:",
  "        continue",
  "    except OSError:",
  "        break",
  "    if master_fd in readable:",
  "        try:",
  "            chunk = os.read(master_fd, 65536)",
  "        except BlockingIOError:",
  "            chunk = None",
  "        except OSError:",
  "            master_open = False",
  "            chunk = None",
  "        if chunk is not None:",
  "            if not chunk:",
  "                master_open = False",
  "            else:",
  "                pending_out.extend(chunk)",
  "    if 1 in writable and pending_out:",
  "        try:",
  "            written = os.write(1, pending_out[:65536])",
  "            if written <= 0:",
  "                stdout_open = False",
  "            else:",
  "                del pending_out[:written]",
  "        except BlockingIOError:",
  "            pass",
  "        except OSError:",
  "            stdout_open = False",
  "    if stdin_open and 0 in readable:",
  "        try:",
  "            avail = MAX_PENDING_IN - len(pending_in)",
  "            read_len = min(65536, avail) if avail > 0 else 4096",
  "            data = os.read(0, read_len)",
  "        except BlockingIOError:",
  "            data = None",
  "        except OSError:",
  "            data = b''",
  "        if data is not None:",
  "            if not data:",
  "                stdin_open = False",
  "            elif len(pending_in) < MAX_PENDING_IN:",
  "                pending_in.extend(data[:MAX_PENDING_IN - len(pending_in)])",
  "    if master_fd in writable and pending_in:",
  "        try:",
  "            written = os.write(master_fd, pending_in[:65536])",
  "            if written > 0:",
  "                del pending_in[:written]",
  "        except BlockingIOError:",
  "            pass",
  "        except OSError:",
  "            master_open = False",
  "    if ctrl_open and 3 in readable:",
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
  "                if len(ctrl_buf) > 16384:",
  "                    ctrl_buf = ctrl_buf[-4096:]",
  "                while b'\\n' in ctrl_buf:",
  "                    line, ctrl_buf = ctrl_buf.split(b'\\n', 1)",
  "                    parts = line.strip().split()",
  "                    if len(parts) == 3 and parts[0] == b'R':",
  "                        dim_parts = parts[1:3]",
  "                    elif len(parts) == 2:",
  "                        dim_parts = parts",
  "                    else:",
  "                        dim_parts = None",
  "                    if dim_parts is not None:",
  "                        try:",
  "                            new_cols = max(1, min(1000, int(dim_parts[0])))",
  "                            new_rows = max(1, min(1000, int(dim_parts[1])))",
  "                            set_winsize(master_fd, new_rows, new_cols)",
  "                        except ValueError:",
  "                            pass",
  "    if poll_child():",
  "        while master_open:",
  "            try:",
  "                drain_ready, _, _ = select.select([master_fd], [], [], 0.05)",
  "            except OSError:",
  "                break",
  "            if not drain_ready:",
  "                break",
  "            try:",
  "                tail = os.read(master_fd, 65536)",
  "            except BlockingIOError:",
  "                break",
  "            except OSError:",
  "                break",
  "            if not tail:",
  "                break",
  "            pending_out.extend(tail)",
  "        break",
  "flush_deadline = time.monotonic() + 1.0",
  "while stdout_open and pending_out and time.monotonic() < flush_deadline:",
  "    try:",
  "        _, writable, _ = select.select([], [1], [], 0.1)",
  "    except OSError:",
  "        break",
  "    if 1 in writable:",
  "        try:",
  "            written = os.write(1, pending_out[:65536])",
  "            if written <= 0:",
  "                break",
  "            del pending_out[:written]",
  "        except BlockingIOError:",
  "            pass",
  "        except OSError:",
  "            break",
  "try:",
  "    os.close(master_fd)",
  "except OSError:",
  "    pass",
  "if not stdout_open:",
  "    terminate_and_reap()",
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
 * Resolves `python3` strictly from trusted absolute system locations (never
 * searching untrusted `PATH` directories). Accepts an injectable override for tests.
 */
export function resolveTrustedPythonBinary(options?: {
  overridePath?: string;
  checkExecutable?: (filePath: string) => boolean;
}): string {
  const checkExecutable = options?.checkExecutable ?? isExecutableFile;

  if (options?.overridePath !== undefined) {
    const candidate = options.overridePath;
    if (
      FORBIDDEN_PATH_CHAR_PATTERN.test(candidate) ||
      !path.isAbsolute(candidate) ||
      !checkExecutable(candidate)
    ) {
      throw new Error(`Invalid trusted python3 override path: ${candidate}`);
    }
    return candidate;
  }

  for (const candidate of TRUSTED_PYTHON_PATHS) {
    if (checkExecutable(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `No trusted system python3 executable found in ${TRUSTED_PYTHON_PATHS.join(", ")}`,
  );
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
 * Builds a unified environment for tmux CLI queries and session attachment so
 * `listTmuxSessions` and `createSession` target the exact same tmux server socket.
 */
export function buildTmuxControlEnv(baseEnv?: NodeJS.ProcessEnv): Record<string, string> {
  return buildPtyEnv({ baseEnv, stripTmux: true });
}

/**
 * Validates a tmux session name against a strict allowlist to prevent
 * argument or shell injection when creating tmux sessions.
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
 * Validates an existing tmux attach target (strict tmux session ID like `$0`
 * or safe session name matching `/^[a-zA-Z0-9._-]+$/`).
 */
export function sanitizeTmuxAttachTarget(target: string): string | null {
  if (FORBIDDEN_PATH_CHAR_PATTERN.test(target)) {
    return null;
  }
  const trimmed = target.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_TMUX_SESSION_NAME_LENGTH ||
    !TMUX_ATTACH_TARGET_PATTERN.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Builds a deterministic, collision-resistant tmux session name for
 * `tmuxAutoAttach` by combining the sanitized prefix, a workspace slug,
 * and an 8-hex SHA-256 hash of the full `workspaceId`.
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

  const cleanPrefix = normalizeSegment(prefix, "paseo", 24);
  const cleanSlug = normalizeSegment(workspaceId, "ws", 24);
  const hash = crypto.createHash("sha256").update(workspaceId, "utf8").digest("hex").slice(0, 8);
  const combined = `${cleanPrefix}-${cleanSlug}-${hash}`.slice(0, 64);
  return sanitizeTmuxSessionName(combined) ?? `paseo-ws-${hash}`;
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

  const tryLoadWith = (
    loader: ((specifier: string) => unknown) & { resolve?: (specifier: string) => string },
  ): NodePtyModule | null => {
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
    // On POSIX, `encoding: null` preserves raw binary bytes without premature UTF-8 decoding.
    encoding: process.platform === "win32" ? "utf8" : null,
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
    write(data: string): PtyWriteResult {
      if (exited) {
        return { ok: false, error: "Session closed" };
      }
      if (data.length === 0) {
        return { ok: true, error: null };
      }
      const byteLen = Buffer.byteLength(data, "utf8");
      const internalStream = (
        instance as unknown as {
          _writeStream?: { writableLength?: number; destroyed?: boolean };
        }
      )._writeStream;
      if (internalStream?.destroyed) {
        return { ok: false, error: "PTY input stream closed" };
      }
      const queuedBytes = internalStream?.writableLength ?? 0;
      if (queuedBytes + byteLen > MAX_PENDING_INPUT_BYTES) {
        return { ok: false, error: "Input queue full" };
      }
      try {
        instance.write(data);
        return { ok: true, error: null };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Failed to write to PTY",
        };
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
  const pythonBinary = resolveTrustedPythonBinary({
    overridePath: options.pythonBinary,
  });

  const child: ChildProcess = spawn(
    pythonBinary,
    [
      "-I",
      "-S",
      "-u",
      "-c",
      PYTHON_PTY_BRIDGE,
      options.shell,
      options.cwd,
      String(cols),
      String(rows),
      ...args,
    ],
    {
      // NEVER spawn Python inside an untrusted workspace directory
      cwd: "/",
      env,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    },
  );

  const stdinStream = child.stdin;
  const stdoutStream = child.stdout;
  const stderrStream = child.stderr;
  const ctrlStream = (child.stdio[3] ?? null) as Writable | null;

  let pendingInputBytes = 0;
  let inputBroken = false;
  let inputError: string | null = null;

  stdinStream?.on("error", (err) => {
    inputBroken = true;
    inputError = err.message || "PTY input stream error";
  });
  stdinStream?.on("close", () => {
    inputBroken = true;
  });
  stdinStream?.on("drain", () => {
    pendingInputBytes = Math.min(pendingInputBytes, stdinStream.writableLength);
  });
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
    const text = typeof raw === "string" ? raw : raw.toString("utf8");
    if (text.trim().length > 0) {
      console.error(`[ghostty-terminal][python-pty] ${text.trim()}`);
    }
  });

  child.on("error", (err) => {
    console.error(`[ghostty-terminal][python-pty] spawn error: ${err.message}`);
    inputBroken = true;
    inputError = err.message;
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
    write(data: string): PtyWriteResult {
      if (exited) {
        return { ok: false, error: "Session closed" };
      }
      if (data.length === 0) {
        return { ok: true, error: null };
      }
      if (!stdinStream || stdinStream.destroyed || !stdinStream.writable || inputBroken) {
        return { ok: false, error: inputError ?? "PTY input stream closed" };
      }
      const byteLen = Buffer.byteLength(data, "utf8");
      const queuedBytes = Math.max(pendingInputBytes, stdinStream.writableLength);
      if (queuedBytes + byteLen > MAX_PENDING_INPUT_BYTES) {
        return { ok: false, error: "Input queue full" };
      }
      pendingInputBytes += byteLen;
      try {
        stdinStream.write(data, "utf8", (err) => {
          pendingInputBytes = Math.max(0, pendingInputBytes - byteLen);
          if (err) {
            inputBroken = true;
            inputError = err.message || "PTY input write failed";
          }
        });
        return { ok: true, error: null };
      } catch (err) {
        pendingInputBytes = Math.max(0, pendingInputBytes - byteLen);
        inputBroken = true;
        const message = err instanceof Error ? err.message : "PTY input write failed";
        inputError = message;
        return { ok: false, error: message };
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
 * transparently falling back to the hardened POSIX `python3` PTY bridge otherwise.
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
 * Lists active tmux sessions using the unified `resolveTmuxBinary()` and
 * `buildTmuxControlEnv()`, safely returning `{ available: false, sessions: [] }`
 * if `tmux` is not installed or no tmux server is currently running.
 */
export async function listTmuxSessions(
  cwd: string,
  options?: ListTmuxSessionsOptions,
): Promise<TmuxSessionListResult> {
  const exec = options?.exec ?? execCommand;
  const env = options?.env ?? process.env;
  const tmuxBinary =
    options?.tmuxBinary !== undefined
      ? options.tmuxBinary
      : resolveTmuxBinary({ env, checkExecutable: options?.checkExecutable });

  if (!tmuxBinary) {
    return { available: false, sessions: [] };
  }

  try {
    const { stdout } = await exec(
      tmuxBinary,
      [
        "list-sessions",
        "-F",
        "#{session_id}\t#{session_name}\t#{session_windows}\t#{session_attached}",
      ],
      { cwd, timeout: 3000, env: buildTmuxControlEnv(env) },
    );

    const sessions: TmuxSessionInfo[] = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      const parts = line.split("\t");
      if (parts.length < 4) continue;
      const id = parts[0].trim();
      const name = parts[1].trim();
      if (!id || !name) continue;
      const parsedWindows = Number.parseInt(parts[2], 10);
      const parsedAttached = Number.parseInt(parts[3], 10);
      sessions.push({
        id,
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
