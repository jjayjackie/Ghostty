import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Writable } from "node:stream";
import { execCommand } from "@getpaseo/plugin/server";
import type { PtyBackend, TmuxSessionInfo } from "../shared/contracts";

export const MAX_PENDING_INPUT_BYTES = 256 * 1024; // 256 KiB
export const PYTHON_CLOSE_WATCHDOG_MS = 3000;
export const PYTHON_FORCE_CLOSE_WATCHDOG_MS = 2000;
export const PASEO_TMUX_WORKSPACE_OPTION = "@paseo_workspace_id";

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

export interface PtyResizeResult {
  readonly ok: boolean;
  readonly error: string | null;
}

export interface PtyProcess {
  readonly backend: PtyBackend;
  readonly pid: number;
  write(data: string): PtyWriteResult;
  resize(cols: number, rows: number): PtyResizeResult;
  kill(signal?: NodeJS.Signals): void;
  onData(cb: (chunk: Uint8Array) => void): () => void;
  onExit(cb: (exitCode: number) => void): () => void;
  waitReady?(timeoutMs?: number): Promise<void>;
}

export interface SpawnPtyOptions {
  shell: string;
  command?: string;
  args?: readonly string[];
  cwd: string;
  cols: number;
  rows: number;
  env?: NodeJS.ProcessEnv;
  extraEnv?: Readonly<Record<string, string>>;
  /**
   * R2-H2: Authoritative complete process environment (e.g. captured after all
   * Paseo `terminal.create.before` hooks have executed). When provided, `buildPtyEnv`
   * starts strictly from this map rather than inheriting daemon `process.env`,
   * preserving variable removals and resets made by later policy hooks.
   */
  authoritativeEnv?: Readonly<Record<string, string>>;
  preferredBackend?: PtyBackend | "auto";
  pythonBinary?: string;
}

export type PtySpawner = (options: SpawnPtyOptions) => PtyProcess;

export interface BuildPtyEnvOptions {
  baseEnv?: NodeJS.ProcessEnv;
  extraEnv?: Readonly<Record<string, string>>;
  authoritativeEnv?: Readonly<Record<string, string>>;
  stripTmux?: boolean;
}

export interface TmuxSessionListResult {
  available: boolean;
  sessions: TmuxSessionInfo[];
}

export type AutoTmuxSessionAction =
  | {
      readonly mode: "attach";
      readonly sessionId: string;
      readonly sessionName: string;
    }
  | {
      readonly mode: "create";
      readonly sessionName: string;
    };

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
  destroy?(): void;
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
const TMUX_SESSION_NAME_INPUT_PATTERN = /^[a-zA-Z0-9._:-]+$/;
const TMUX_SESSION_ID_PATTERN = /^\$[0-9]+$/;
const TMUX_ATTACH_TARGET_PATTERN = /^(\$[0-9]+|[a-zA-Z0-9._-]+)$/;
const TMUX_OPTION_NAME_PATTERN = /^@?[a-zA-Z0-9_-]+$/;
const SUFFIXED_TMUX_INDEX_PATTERN = /^-([2-9]|[1-9][0-9]+)$/;
const MAX_TMUX_SESSION_NAME_LENGTH = 128;
const FORBIDDEN_PATH_CHAR_PATTERN = /[\0\r\n]/;

const PYTHON_READY_MARKER = "__GHOSTTY_PTY_READY__";
const PYTHON_ERROR_PREFIX = "__GHOSTTY_PTY_ERR__:";
const PYTHON_PRESERVE_AUTHORITATIVE_ENV_FLAG = "__PASEO_GHOSTTY_PRESERVE_AUTHORITATIVE_ENV__";

/**
 * Self-contained POSIX PTY bridge launched strictly with `python3 -I -S -u -c`
 * and `cwd: "/"` so untrusted workspaces cannot hijack `sys.path[0]`, `site`,
 * or `PYTHON*` environment variables.
 *
 * Startup handshake (via private `O_CLOEXEC` exec pipe + bridge-owned stderr):
 * - If `os.chdir` or `os.execvpe` fails in the forked child, writes
 *   `__GHOSTTY_PTY_ERR__:<reason>` to stderr, reaps child, and exits 126/127.
 * - Once `os.execvpe` succeeds, writes `__GHOSTTY_PTY_READY__` to stderr.
 *
 * File descriptor layout:
 * - fd 0 (stdin): raw user input multiplexed nonblocking into PTY master
 * - fd 1 (stdout): raw PTY output bytes streamed nonblocking to Node
 * - fd 2 (stderr): Python bridge readiness sentinel & diagnostics ONLY
 * - fd 3 (control): newline-delimited commands (`R <cols> <rows>`, `<cols> <rows>`, `CLOSE`)
 *
 * Shutdown & post-exit draining:
 * - On `CLOSE` on fd 3, parent EOF (both fd 0 and fd 3 closed), or broken stdout,
 *   Python drives bounded process-group escalation (`SIGHUP` -> 0.8s -> `SIGTERM`
 *   -> 0.8s -> `SIGKILL`) and reaps with `os.waitpid(pid, os.WNOHANG)` inside the
 *   main `select` loop.
 * - Post-exit PTY draining runs strictly inside the main `select` loop bounded by
 *   both `65536` bytes AND `0.25s`.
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
  "POST_EXIT_DRAIN_MAX_BYTES = 65536",
  "POST_EXIT_DRAIN_MAX_SEC = 0.25",
  "SHUTDOWN_SIGHUP_SEC = 0.8",
  "SHUTDOWN_SIGTERM_SEC = 0.8",
  "FORCE_SIGTERM_SEC = 0.4",
  "SHUTDOWN_SIGKILL_SEC = 0.5",
  "master_fd, slave_fd = pty.openpty()",
  "err_r, err_w = os.pipe()",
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
  "    os.close(err_r)",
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
  "    def report_child_err(msg, code):",
  "        data = msg.encode('utf-8', 'replace')",
  "        try:",
  "            view = memoryview(data)",
  "            written = 0",
  "            while written < len(data):",
  "                n = os.write(err_w, view[written:])",
  "                if n <= 0:",
  "                    break",
  "                written += n",
  "        except OSError:",
  "            pass",
  "        os._exit(code)",
  "    try:",
  "        os.chdir(target_cwd)",
  "    except OSError as exc:",
  "        report_child_err(f'Failed to chdir to {target_cwd}: {exc}', 126)",
  "    child_env = dict(os.environ)",
  "    preserve_auth_env = child_env.pop('__PASEO_GHOSTTY_PRESERVE_AUTHORITATIVE_ENV__', None) == '1'",
  "    if not preserve_auth_env:",
  "        child_env['PWD'] = target_cwd",
  "    try:",
  "        os.execvpe(shell, [shell] + extra_args, child_env)",
  "    except OSError as exc:",
  "        report_child_err(f'Failed to exec {shell}: {exc}', 127)",
  "os.close(slave_fd)",
  "os.close(err_w)",
  "exec_err = b''",
  "while True:",
  "    try:",
  "        chunk = os.read(err_r, 4096)",
  "    except InterruptedError:",
  "        continue",
  "    except OSError:",
  "        break",
  "    if not chunk:",
  "        break",
  "    exec_err += chunk",
  "os.close(err_r)",
  "if exec_err:",
  "    msg = exec_err.decode('utf-8', 'replace').strip()",
  "    sys.stderr.write(f'__GHOSTTY_PTY_ERR__:{msg}\\n')",
  "    sys.stderr.flush()",
  "    code = 127",
  "    while True:",
  "        try:",
  "            _, st = os.waitpid(pid, 0)",
  "            code = os.WEXITSTATUS(st) if os.WIFEXITED(st) else 127",
  "            break",
  "        except InterruptedError:",
  "            continue",
  "        except ChildProcessError:",
  "            code = 127",
  "            break",
  "    try:",
  "        os.close(master_fd)",
  "    except OSError:",
  "        pass",
  "    sys.exit(code)",
  "sys.stderr.write('__GHOSTTY_PTY_READY__\\n')",
  "sys.stderr.flush()",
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
  "child_exited = False",
  "drain_deadline = 0.0",
  "drain_bytes_left = POST_EXIT_DRAIN_MAX_BYTES",
  "shutdown_stage = 0",
  "shutdown_deadline = 0.0",
  "def poll_child():",
  "    global exit_status, child_exited, drain_deadline",
  "    if child_exited:",
  "        return True",
  "    try:",
  "        waited_pid, status = os.waitpid(pid, os.WNOHANG)",
  "        if waited_pid == pid:",
  "            exit_status = status",
  "            child_exited = True",
  "            drain_deadline = time.monotonic() + POST_EXIT_DRAIN_MAX_SEC",
  "            return True",
  "    except ChildProcessError:",
  "        exit_status = 0",
  "        child_exited = True",
  "        drain_deadline = time.monotonic() + POST_EXIT_DRAIN_MAX_SEC",
  "        return True",
  "    return False",
  "def start_shutdown():",
  "    global shutdown_stage, shutdown_deadline",
  "    if shutdown_stage == 0 and not poll_child():",
  "        shutdown_stage = 1",
  "        kill_group(signal.SIGHUP)",
  "        shutdown_deadline = time.monotonic() + SHUTDOWN_SIGHUP_SEC",
  "def start_force_shutdown():",
  "    global shutdown_stage, shutdown_deadline",
  "    if shutdown_stage < 2 and not poll_child():",
  "        shutdown_stage = 2",
  "        kill_group(signal.SIGTERM)",
  "        shutdown_deadline = time.monotonic() + FORCE_SIGTERM_SEC",
  "def step_shutdown():",
  "    global shutdown_stage, shutdown_deadline",
  "    if shutdown_stage == 0 or poll_child():",
  "        return",
  "    now = time.monotonic()",
  "    if now < shutdown_deadline:",
  "        return",
  "    if shutdown_stage == 1:",
  "        shutdown_stage = 2",
  "        kill_group(signal.SIGTERM)",
  "        shutdown_deadline = now + SHUTDOWN_SIGTERM_SEC",
  "    elif shutdown_stage == 2:",
  "        shutdown_stage = 3",
  "        kill_group(signal.SIGKILL)",
  "        shutdown_deadline = now + SHUTDOWN_SIGKILL_SEC",
  "while True:",
  "    poll_child()",
  "    if (not stdin_open and not ctrl_open) or not stdout_open:",
  "        start_shutdown()",
  "    step_shutdown()",
  "    now = time.monotonic()",
  "    if child_exited:",
  "        can_drain_master = master_open and drain_bytes_left > 0 and now < drain_deadline and stdout_open",
  "        can_flush_out = stdout_open and len(pending_out) > 0 and now < drain_deadline",
  "        if not can_drain_master and not can_flush_out:",
  "            break",
  "    elif shutdown_stage == 3 and now >= shutdown_deadline:",
  "        break",
  "    elif not master_open and (not stdout_open or len(pending_out) == 0):",
  "        if shutdown_stage == 0:",
  "            break",
  "    rlist = []",
  "    wlist = []",
  "    if master_open and len(pending_out) < MAX_PENDING_OUT:",
  "        if not child_exited or (drain_bytes_left > 0 and now < drain_deadline):",
  "            rlist.append(master_fd)",
  "    if not child_exited and shutdown_stage == 0:",
  "        if stdin_open and (len(pending_in) < MAX_PENDING_IN or not ctrl_open):",
  "            rlist.append(0)",
  "        if ctrl_open:",
  "            rlist.append(3)",
  "        if pending_in and master_open:",
  "            wlist.append(master_fd)",
  "    elif ctrl_open and not child_exited:",
  "        rlist.append(3)",
  "    if stdout_open and pending_out:",
  "        wlist.append(1)",
  "    timeout = 0.03 if (shutdown_stage > 0 or child_exited) else 0.1",
  "    try:",
  "        readable, writable, _ = select.select(rlist, wlist, [], timeout)",
  "    except InterruptedError:",
  "        continue",
  "    except OSError:",
  "        break",
  "    if master_fd in readable:",
  "        read_cap = min(65536, drain_bytes_left) if child_exited else 65536",
  "        try:",
  "            chunk = os.read(master_fd, max(1, read_cap))",
  "        except BlockingIOError:",
  "            chunk = None",
  "        except OSError:",
  "            master_open = False",
  "            chunk = None",
  "        if chunk is not None:",
  "            if not chunk:",
  "                master_open = False",
  "            else:",
  "                if child_exited:",
  "                    drain_bytes_left = max(0, drain_bytes_left - len(chunk))",
  "                if stdout_open:",
  "                    pending_out.extend(chunk)",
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
  "                    if len(parts) == 1 and parts[0] == b'CLOSE':",
  "                        start_shutdown()",
  "                        continue",
  "                    if len(parts) == 1 and parts[0] == b'FORCE_CLOSE':",
  "                        start_force_shutdown()",
  "                        continue",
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
  "try:",
  "    os.close(master_fd)",
  "except OSError:",
  "    pass",
  "if not child_exited:",
  "    if shutdown_stage == 0:",
  "        start_shutdown()",
  "    while not poll_child():",
  "        step_shutdown()",
  "        if shutdown_stage >= 3 and time.monotonic() >= shutdown_deadline:",
  "            kill_group(signal.SIGKILL)",
  "            try:",
  "                _, exit_status = os.waitpid(pid, 0)",
  "            except ChildProcessError:",
  "                exit_status = 0",
  "            break",
  "        time.sleep(0.02)",
  "if exit_status is None:",
  "    exit_status = 0",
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

/**
 * Defensively calculates real pending write-queue bytes for `node-pty`
 * (`UnixTerminal._writeStream._writeQueue`, with fallback to `writableLength`),
 * returning `0` cleanly for unknown future layouts.
 */
export function getNodePtyQueuedWriteBytes(instance: unknown): number {
  if (typeof instance !== "object" || instance === null) {
    return 0;
  }
  const writeStream = Reflect.get(instance, "_writeStream");
  if (typeof writeStream === "object" && writeStream !== null) {
    const queue = Reflect.get(writeStream, "_writeQueue");
    if (Array.isArray(queue)) {
      let total = 0;
      for (const entry of queue) {
        if (typeof entry !== "object" || entry === null) continue;
        const buf = Reflect.get(entry, "buffer");
        const offset = Reflect.get(entry, "offset");
        if (
          buf instanceof Uint8Array &&
          typeof offset === "number" &&
          Number.isFinite(offset)
        ) {
          total += Math.max(0, buf.byteLength - Math.max(0, offset));
        }
      }
      return total;
    }
    const writableLength = Reflect.get(writeStream, "writableLength");
    if (typeof writableLength === "number" && Number.isFinite(writableLength)) {
      return Math.max(0, writableLength);
    }
  }
  const socket = Reflect.get(instance, "_socket");
  if (typeof socket === "object" && socket !== null) {
    const writableLength = Reflect.get(socket, "writableLength");
    if (typeof writableLength === "number" && Number.isFinite(writableLength)) {
      return Math.max(0, writableLength);
    }
  }
  return 0;
}

function isNodePtyWriteStreamClosed(instance: unknown): boolean {
  if (typeof instance !== "object" || instance === null) {
    return false;
  }
  const writeStream = Reflect.get(instance, "_writeStream");
  if (typeof writeStream === "object" && writeStream !== null) {
    if (Reflect.get(writeStream, "destroyed") === true) return true;
    if (Reflect.get(writeStream, "_disposed") === true) return true;
  }
  return false;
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
 * Resolves a trusted daemon command (absolute executable path or bare command
 * name on PATH) without using a shell. Rejects NUL/CR/LF and relative traversal.
 */
export function resolveCommandExecutable(
  command: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    checkExecutable?: (filePath: string) => boolean;
  },
): string | null {
  if (typeof command !== "string" || FORBIDDEN_PATH_CHAR_PATTERN.test(command)) {
    return null;
  }
  const env = options?.env ?? process.env;
  const checkExecutable = options?.checkExecutable ?? isExecutableFile;
  const resolved = resolveValidatedExecutable(command, env, checkExecutable);
  if (resolved) {
    return resolved;
  }
  const trimmed = command.trim();
  if (options?.env === undefined && SIMPLE_COMMAND_NAME_PATTERN.test(trimmed)) {
    for (const dir of ["/opt/homebrew/bin", "/usr/local/bin"]) {
      const candidate = path.join(dir, trimmed);
      if (checkExecutable(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Builds a clean terminal environment for spawned PTY children.
 */
export function buildPtyEnv(options?: BuildPtyEnvOptions): Record<string, string> {
  const env: Record<string, string> = {};

  if (options?.authoritativeEnv !== undefined) {
    // R2-H2: Authoritative post-hook environment — NEVER inherit daemon `process.env`
    // or `baseEnv`, so removals and baseline resets by policy hooks are preserved 100%.
    for (const [key, value] of Object.entries(options.authoritativeEnv)) {
      if (
        typeof key === "string" &&
        key.length > 0 &&
        !key.includes("=") &&
        !FORBIDDEN_PATH_CHAR_PATTERN.test(key) &&
        typeof value === "string" &&
        !value.includes("\0")
      ) {
        env[key] = value;
      }
    }
  } else {
    const source = options?.baseEnv ?? process.env;
    for (const [key, value] of Object.entries(source)) {
      if (typeof value === "string") {
        env[key] = value;
      }
    }

    if (options?.extraEnv) {
      for (const [key, value] of Object.entries(options.extraEnv)) {
        if (
          typeof key === "string" &&
          key.length > 0 &&
          !key.includes("=") &&
          !FORBIDDEN_PATH_CHAR_PATTERN.test(key) &&
          typeof value === "string" &&
          !value.includes("\0")
        ) {
          env[key] = value;
        }
      }
    }
  }

  if (options?.authoritativeEnv !== undefined) {
    // R3-M12: Preserve explicit policy hook values (including explicit empty strings ""
    // for LANG, TERM, COLORTERM, TERM_PROGRAM); only fill defaults when keys are absent.
    if (!Object.prototype.hasOwnProperty.call(env, "TERM")) {
      env.TERM = "xterm-256color";
    }
    if (!Object.prototype.hasOwnProperty.call(env, "COLORTERM")) {
      env.COLORTERM = "truecolor";
    }
    if (!Object.prototype.hasOwnProperty.call(env, "TERM_PROGRAM")) {
      env.TERM_PROGRAM = "ghostty";
      delete env.TERM_PROGRAM_VERSION;
    }
    if (!Object.prototype.hasOwnProperty.call(env, "LANG")) {
      env.LANG = "en_US.UTF-8";
    }
  } else {
    env.TERM = "xterm-256color";
    env.COLORTERM = "truecolor";
    env.TERM_PROGRAM = "ghostty";
    delete env.TERM_PROGRAM_VERSION;

    if (!env.LANG || env.LANG.trim().length === 0) {
      env.LANG = "en_US.UTF-8";
    }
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
 * `listTmuxSessions`, `hasTmuxSession`, and `createSession` target the exact
 * same tmux server socket.
 */
export function buildTmuxControlEnv(baseEnv?: NodeJS.ProcessEnv): Record<string, string> {
  return buildPtyEnv({ baseEnv, stripTmux: true });
}

/**
 * Derives a stable key identifying the target tmux server socket under
 * `buildTmuxControlEnv` (which strips `TMUX`, leaving `TMUX_TMPDIR` or the
 * host default socket directory).
 */
export function getTmuxSocketKey(env: NodeJS.ProcessEnv = process.env): string {
  const raw = typeof env.TMUX_TMPDIR === "string" ? env.TMUX_TMPDIR.trim() : "";
  if (raw.length === 0) {
    return "default";
  }
  if (path.isAbsolute(raw)) {
    const normalized = path.normalize(raw);
    return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
  }
  return raw;
}

/**
 * Builds the serialization lock key `${workspaceId}\0${tmuxSocketKey}` used to
 * serialize auto-tmux lookup + creation per workspace and tmux server socket.
 */
export function buildAutoTmuxLockKey(
  workspaceId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `${workspaceId}\0${getTmuxSocketKey(env)}`;
}

/**
 * Serializes async work in FIFO order per string key without blocking unrelated keys.
 */
export async function withKeyedAsyncLock<T>(
  locks: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  locks.set(key, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === tail) {
      locks.delete(key);
    }
  }
}

/**
 * Canonicalizes a tmux session name by replacing `.` and `:` with `_`
 * (matching tmux's own `session.c` normalization so created names match
 * `list-sessions` output verbatim).
 */
export function canonicalizeTmuxSessionName(name: string): string {
  return name.replace(/[.:]/g, "_");
}

/**
 * Validates and canonicalizes a tmux session name against a strict allowlist
 * (replacing `.` and `:` with `_`) to prevent argument/shell injection and
 * tmux name-normalization drift when creating or matching tmux sessions.
 */
export function sanitizeTmuxSessionName(name: string): string | null {
  if (FORBIDDEN_PATH_CHAR_PATTERN.test(name)) {
    return null;
  }
  const trimmed = name.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_TMUX_SESSION_NAME_LENGTH ||
    !TMUX_SESSION_NAME_INPUT_PATTERN.test(trimmed)
  ) {
    return null;
  }
  return canonicalizeTmuxSessionName(trimmed);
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

function normalizeTmuxSegment(raw: string, fallback: string, maxLen: number): string {
  const cleaned = canonicalizeTmuxSessionName(raw.trim())
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Legacy unhashed auto-attach tmux session name format used prior to hashed
 * workspace suffixes, preserved for seamless migration of existing sessions.
 */
export function buildLegacyAutoTmuxSessionName(prefix: string, workspaceId: string): string {
  const cleanPrefix = normalizeTmuxSegment(prefix, "paseo", 32);
  const cleanWorkspace = normalizeTmuxSegment(workspaceId, "default", 32);
  const combined = `${cleanPrefix}-${cleanWorkspace}`.slice(0, 64);
  return sanitizeTmuxSessionName(combined) ?? "paseo-default";
}

/**
 * Builds a deterministic, collision-resistant tmux session name for
 * `tmuxAutoAttach` by combining the canonicalized prefix, a workspace slug,
 * and an 8-hex SHA-256 hash of the full `workspaceId`.
 */
export function buildAutoTmuxSessionName(prefix: string, workspaceId: string): string {
  const cleanPrefix = normalizeTmuxSegment(prefix, "paseo", 24);
  const cleanSlug = normalizeTmuxSegment(workspaceId, "ws", 24);
  const hash = crypto.createHash("sha256").update(workspaceId, "utf8").digest("hex").slice(0, 8);
  const combined = `${cleanPrefix}-${cleanSlug}-${hash}`.slice(0, 64);
  return sanitizeTmuxSessionName(combined) ?? `paseo-ws-${hash}`;
}

/**
 * Formats a canonical suffixed tmux session name (`<base>-<index>`, `index >= 2`)
 * respecting `MAX_TMUX_SESSION_NAME_LENGTH`. Shared by both name allocation and
 * candidate matching so `-2`..`-9`, `-10`..`-19`, `-100`, etc. stay 100% consistent.
 */
export function formatSuffixedTmuxName(baseName: string, index: number): string {
  if (!Number.isSafeInteger(index) || index < 2) {
    throw new RangeError(`Suffixed tmux session index must be an integer >= 2, got ${index}`);
  }
  const canonicalBase = canonicalizeTmuxSessionName(baseName);
  const suffixText = `-${index}`;
  const truncatedBase = canonicalBase.slice(
    0,
    Math.max(1, MAX_TMUX_SESSION_NAME_LENGTH - suffixText.length),
  );
  return `${truncatedBase}${suffixText}`;
}

/**
 * Parses a candidate tmux session name against `baseName` using `/^-([2-9]|[1-9][0-9]+)$/`
 * and exact `formatSuffixedTmuxName` round-trip verification. Returns the suffix
 * integer (`>= 2`) or `null` if it does not match.
 */
export function parseSuffixedTmuxNameIndex(
  candidateName: string,
  baseName: string,
): number | null {
  const canonicalCandidate = canonicalizeTmuxSessionName(candidateName);
  const canonicalBase = canonicalizeTmuxSessionName(baseName);
  const dashIdx = canonicalCandidate.lastIndexOf("-");
  if (dashIdx <= 0) {
    return null;
  }
  const suffixPart = canonicalCandidate.slice(dashIdx);
  const match = SUFFIXED_TMUX_INDEX_PATTERN.exec(suffixPart);
  if (!match) {
    return null;
  }
  const index = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(index) || index < 2) {
    return null;
  }
  return formatSuffixedTmuxName(canonicalBase, index) === canonicalCandidate ? index : null;
}

export function matchesSuffixedTmuxName(candidateName: string, baseName: string): boolean {
  return parseSuffixedTmuxNameIndex(candidateName, baseName) !== null;
}

/**
 * Builds tmux argv for an auto-tmux action resolved by `resolveAutoTmuxSession`:
 * - `"attach"` attaches strictly by immutable `$N` session ID (`attach-session -t $N`)
 *   without mutating or retagging the session.
 * - `"create"` launches create-only `new-session -s <canonicalName>` (NO `-A` flag!)
 *   and sets session-local `@paseo_workspace_id`, preventing silent attachment or
 *   retagging of a colliding foreign session.
 */
export function buildAutoTmuxLaunchArgs(
  action: AutoTmuxSessionAction,
  workspaceId: string,
): string[] {
  if (FORBIDDEN_PATH_CHAR_PATTERN.test(workspaceId) || workspaceId.trim().length === 0) {
    throw new Error("Invalid workspaceId for tmux session tagging");
  }

  if (action.mode === "attach") {
    if (!TMUX_SESSION_ID_PATTERN.test(action.sessionId)) {
      throw new Error(
        `Invalid verified tmux session ID for attach: ${action.sessionId}`,
      );
    }
    return ["attach-session", "-t", action.sessionId];
  }

  const sanitizedName = sanitizeTmuxSessionName(action.sessionName);
  if (!sanitizedName) {
    throw new Error(`Invalid tmux session name for create: ${action.sessionName}`);
  }

  return [
    "new-session",
    "-s",
    sanitizedName,
    ";",
    "set-option",
    "-q",
    PASEO_TMUX_WORKSPACE_OPTION,
    workspaceId,
  ];
}

interface RankedAutoTmuxCandidate {
  readonly session: TmuxSessionInfo;
  readonly priority: number;
  readonly suffixNum: number;
}

function getAutoTmuxCandidates(
  hashedName: string,
  legacyName: string,
  existingSessions: readonly TmuxSessionInfo[],
): RankedAutoTmuxCandidate[] {
  const candidates: RankedAutoTmuxCandidate[] = [];
  const canonicalHashed = canonicalizeTmuxSessionName(hashedName);
  const canonicalLegacy = canonicalizeTmuxSessionName(legacyName);

  for (const session of existingSessions) {
    if (!TMUX_SESSION_ID_PATTERN.test(session.id)) {
      continue;
    }
    const canonicalName = canonicalizeTmuxSessionName(session.name);
    if (canonicalName === canonicalHashed) {
      candidates.push({ session, priority: 0, suffixNum: 1 });
      continue;
    }
    const suffixNum = parseSuffixedTmuxNameIndex(canonicalName, canonicalHashed);
    if (suffixNum !== null) {
      candidates.push({ session, priority: 1, suffixNum });
      continue;
    }
    if (canonicalLegacy !== canonicalHashed && canonicalName === canonicalLegacy) {
      candidates.push({ session, priority: 2, suffixNum: 0 });
    }
  }

  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.suffixNum !== b.suffixNum) return a.suffixNum - b.suffixNum;
    return a.session.id.localeCompare(b.session.id);
  });

  return candidates;
}

function pickAvailableAutoTmuxSessionName(
  hashedName: string,
  existingSessions: readonly TmuxSessionInfo[],
): string {
  const canonicalHashed = canonicalizeTmuxSessionName(hashedName);
  const usedNames = new Set(
    existingSessions.map((session) => canonicalizeTmuxSessionName(session.name)),
  );
  if (!usedNames.has(canonicalHashed)) {
    return canonicalHashed;
  }

  for (let suffix = 2; suffix < 10_000; suffix++) {
    const candidate = formatSuffixedTmuxName(canonicalHashed, suffix);
    if (!usedNames.has(candidate)) {
      return candidate;
    }
  }

  const fallbackSuffix = `-${crypto.randomBytes(4).toString("hex")}`;
  return `${canonicalHashed.slice(0, Math.max(1, MAX_TMUX_SESSION_NAME_LENGTH - fallbackSuffix.length))}${fallbackSuffix}`;
}

/**
 * Pure decision function for auto-tmux ownership:
 * 1. Inspects all existing sessions matching the canonical hashed name, suffixed
 *    hashed names (`<hashed>-2`, ..., `<hashed>-10`, ...), or legacy unhashed name.
 * 2. If any candidate's session-local `@paseo_workspace_id` matches `workspaceId`
 *    exactly, returns `{ mode: "attach", sessionId, sessionName }` (immutable `$N` ID).
 * 3. Otherwise picks the first unused canonical session name (`<hashed>`,
 *    `<hashed>-2`, ...) and returns `{ mode: "create", sessionName }` for create-only launch.
 */
export function selectAutoTmuxSession(
  prefix: string,
  workspaceId: string,
  existingSessions: readonly TmuxSessionInfo[],
  ownerWorkspaceBySessionId:
    | ReadonlyMap<string, string | null>
    | Readonly<Record<string, string | null | undefined>>,
): AutoTmuxSessionAction {
  const hashedName = buildAutoTmuxSessionName(prefix, workspaceId);
  const legacyName = buildLegacyAutoTmuxSessionName(prefix, workspaceId);
  const candidates = getAutoTmuxCandidates(hashedName, legacyName, existingSessions);

  const lookupOwner = (sessionId: string): string | null => {
    if (ownerWorkspaceBySessionId instanceof Map) {
      return (ownerWorkspaceBySessionId as ReadonlyMap<string, string | null>).get(sessionId) ?? null;
    }
    const record = ownerWorkspaceBySessionId as Readonly<
      Record<string, string | null | undefined>
    >;
    return record[sessionId] ?? null;
  };

  for (const candidate of candidates) {
    if (lookupOwner(candidate.session.id) === workspaceId) {
      return {
        mode: "attach",
        sessionId: candidate.session.id,
        sessionName: candidate.session.name,
      };
    }
  }

  return {
    mode: "create",
    sessionName: pickAvailableAutoTmuxSessionName(hashedName, existingSessions),
  };
}

/**
 * Queries a strict session-local tmux option (e.g. `@paseo_workspace_id`) via
 * `tmux show-options -qv -t <id> <optionName>` (WITHOUT `-A` and WITHOUT `-g`
 * so inherited global/window options are NEVER returned).
 * Treats non-zero exit or empty output cleanly as `null` (untagged).
 */
export async function getTmuxSessionOption(
  target: string,
  optionName: string,
  cwd: string,
  options?: ListTmuxSessionsOptions,
): Promise<string | null> {
  const sanitized = sanitizeTmuxAttachTarget(target);
  if (!sanitized || !TMUX_OPTION_NAME_PATTERN.test(optionName)) {
    return null;
  }

  const exec = options?.exec ?? execCommand;
  const env = options?.env ?? process.env;
  const tmuxBinary =
    options?.tmuxBinary !== undefined
      ? options.tmuxBinary
      : resolveTmuxBinary({ env, checkExecutable: options?.checkExecutable });

  if (!tmuxBinary) {
    return null;
  }

  try {
    const { stdout } = await exec(
      tmuxBinary,
      ["show-options", "-qv", "-t", sanitized, optionName],
      { cwd, timeout: 3000, env: buildTmuxControlEnv(env) },
    );
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the auto-tmux action by verifying `@paseo_workspace_id` ownership on
 * BOTH hashed (including suffixed) AND legacy candidate sessions:
 * - Returns `{ mode: "attach", sessionId, sessionName }` strictly by verified
 *   `$N` session ID when an existing session is owned by `workspaceId`.
 * - Returns `{ mode: "create", sessionName }` with a non-colliding session name
 *   when no existing session owns `workspaceId`.
 */
export async function resolveAutoTmuxSession(
  prefix: string,
  workspaceId: string,
  cwd: string,
  existingSessions: readonly TmuxSessionInfo[],
  options?: ListTmuxSessionsOptions,
): Promise<AutoTmuxSessionAction> {
  const hashedName = buildAutoTmuxSessionName(prefix, workspaceId);
  const legacyName = buildLegacyAutoTmuxSessionName(prefix, workspaceId);
  const candidates = getAutoTmuxCandidates(hashedName, legacyName, existingSessions);
  const ownerMap = new Map<string, string | null>();

  for (const candidate of candidates) {
    const ownerId = await getTmuxSessionOption(
      candidate.session.id,
      PASEO_TMUX_WORKSPACE_OPTION,
      cwd,
      options,
    );
    ownerMap.set(candidate.session.id, ownerId);
    if (ownerId === workspaceId) {
      return {
        mode: "attach",
        sessionId: candidate.session.id,
        sessionName: candidate.session.name,
      };
    }
  }

  return selectAutoTmuxSession(prefix, workspaceId, existingSessions, ownerMap);
}

const TMUX_DUPLICATE_SESSION_ERROR_PATTERN = /duplicate session/i;
const TMUX_EARLY_EXIT_ERROR_PATTERN =
  /^Failed to (?:create|attach) tmux session .+ \(exit code [1-9]\d*\)/i;

export function isTmuxDuplicateSessionError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return TMUX_DUPLICATE_SESSION_ERROR_PATTERN.test(message);
}

export function isTmuxEarlyExitError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return TMUX_EARLY_EXIT_ERROR_PATTERN.test(message);
}

export interface ExecuteAutoTmuxCreateOptions<T> {
  readonly locks: Map<string, Promise<void>>;
  readonly workspaceId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly assertNotDisposed?: () => void;
  readonly listSessions: () => Promise<TmuxSessionListResult>;
  readonly resolveAction: (
    sessions: readonly TmuxSessionInfo[],
  ) => Promise<AutoTmuxSessionAction>;
  readonly createWithAction: (action: AutoTmuxSessionAction) => Promise<T>;
}

/**
 * Serializes auto-tmux session lookup + creation per `${workspaceId}\0${tmuxSocketKey}`
 * and performs ONE bounded recovery retry when a create-only `tmux new-session`
 * loses an external duplicate-session race (re-listing, rechecking `@paseo_workspace_id`
 * ownership to attach by `$N` if owned, or picking the next unused suffix).
 */
export async function executeAutoTmuxCreate<T>(
  options: ExecuteAutoTmuxCreateOptions<T>,
): Promise<T> {
  const lockKey = buildAutoTmuxLockKey(options.workspaceId, options.env);
  const checkAlive = (): void => {
    options.assertNotDisposed?.();
  };

  return withKeyedAsyncLock(options.locks, lockKey, async () => {
    checkAlive();
    const listed = await options.listSessions();
    checkAlive();
    const action = await options.resolveAction(listed.sessions);
    checkAlive();

    try {
      return await options.createWithAction(action);
    } catch (err) {
      checkAlive();
      if (action.mode !== "create") {
        throw err;
      }

      const explicitDuplicate = isTmuxDuplicateSessionError(err);
      if (!explicitDuplicate && !isTmuxEarlyExitError(err)) {
        throw err;
      }

      const relisted = await options.listSessions();
      checkAlive();
      const targetCanonical = canonicalizeTmuxSessionName(action.sessionName);
      const collidedInRelist = relisted.sessions.some(
        (session) => canonicalizeTmuxSessionName(session.name) === targetCanonical,
      );

      if (!explicitDuplicate && !collidedInRelist) {
        throw err;
      }

      const retryAction = await options.resolveAction(relisted.sessions);
      checkAlive();
      return await options.createWithAction(retryAction);
    }
  });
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
  const env = buildPtyEnv({
    baseEnv: options.env,
    extraEnv: options.extraEnv,
    authoritativeEnv: options.authoritativeEnv,
  });
  const args = options.args ? [...options.args] : [];
  const executable = options.command ?? options.shell;

  const instance = nodePty.spawn(executable, args, {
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
    try {
      instance.destroy?.();
    } catch {
      // Ignore teardown races
    }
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
      if (isNodePtyWriteStreamClosed(instance)) {
        return { ok: false, error: "PTY input stream closed" };
      }
      const byteLen = Buffer.byteLength(data, "utf8");
      const queuedBytes = getNodePtyQueuedWriteBytes(instance);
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
    resize(nextCols: number, nextRows: number): PtyResizeResult {
      if (exited) {
        return { ok: false, error: "Session closed" };
      }
      const safeCols = clampDimension(nextCols, 10, 500, cols);
      const safeRows = clampDimension(nextRows, 4, 200, rows);
      try {
        instance.resize(safeCols, safeRows);
        return { ok: true, error: null };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Failed to resize PTY",
        };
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
    waitReady(): Promise<void> {
      return Promise.resolve();
    },
  };
}

export function spawnPythonPty(options: SpawnPtyOptions): PtyProcess {
  const cols = clampDimension(options.cols, 10, 500, 120);
  const rows = clampDimension(options.rows, 4, 200, 36);
  const env = buildPtyEnv({
    baseEnv: options.env,
    extraEnv: options.extraEnv,
    authoritativeEnv: options.authoritativeEnv,
  });
  // R5-L5: When spawning with an authoritative post-hook environment, instruct
  // PYTHON_PTY_BRIDGE (via an internal sentinel popped before execvpe) NOT to
  // overwrite an explicitly supplied or intentionally unset `PWD`.
  const bridgeEnv: Record<string, string> = { ...env };
  if (options.authoritativeEnv !== undefined) {
    bridgeEnv[PYTHON_PRESERVE_AUTHORITATIVE_ENV_FLAG] = "1";
  } else {
    delete bridgeEnv[PYTHON_PRESERVE_AUTHORITATIVE_ENV_FLAG];
  }
  const args = options.args ? [...options.args] : [];
  const executable = options.command ?? options.shell;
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
      executable,
      options.cwd,
      String(cols),
      String(rows),
      ...args,
    ],
    {
      // NEVER spawn Python inside an untrusted workspace directory
      cwd: "/",
      env: bridgeEnv,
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
  let ctrlBroken = false;
  let ctrlError: string | null = null;
  let closeSent = false;
  let forceCloseSent = false;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;

  let readySettled = false;
  let startupErrorMessage: string | null = null;
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // Prevent unhandled rejection when callers do not explicitly invoke waitReady()
  readyPromise.catch(() => {});

  const settleReadyOk = (): void => {
    if (readySettled) return;
    readySettled = true;
    resolveReady();
  };

  const settleReadyError = (message: string): void => {
    if (readySettled) return;
    readySettled = true;
    startupErrorMessage = message;
    rejectReady(new Error(message));
  };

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
  ctrlStream?.on("error", (err) => {
    ctrlBroken = true;
    ctrlError = err.message || "PTY control stream error";
  });
  ctrlStream?.on("close", () => {
    ctrlBroken = true;
  });

  const dataListeners = new Set<(chunk: Uint8Array) => void>();
  const exitListeners = new Set<(exitCode: number) => void>();
  let exited = false;
  let finalExitCode: number | null = null;
  let stderrBuffer = "";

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
    if (watchdogTimer !== null) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
    if (!readySettled) {
      settleReadyError(
        startupErrorMessage ?? `Python PTY bridge exited before ready (code ${code})`,
      );
    }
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
    stderrBuffer += typeof raw === "string" ? raw : raw.toString("utf8");
    let newlineIndex = stderrBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = stderrBuffer.slice(0, newlineIndex).trim();
      stderrBuffer = stderrBuffer.slice(newlineIndex + 1);
      if (line === PYTHON_READY_MARKER) {
        settleReadyOk();
      } else if (line.startsWith(PYTHON_ERROR_PREFIX)) {
        const msg = line.slice(PYTHON_ERROR_PREFIX.length).trim() || "PTY startup failed";
        settleReadyError(msg);
      } else if (line.length > 0) {
        console.error(`[ghostty-terminal][python-pty] ${line}`);
      }
      newlineIndex = stderrBuffer.indexOf("\n");
    }
  });

  child.on("error", (err) => {
    console.error(`[ghostty-terminal][python-pty] spawn error: ${err.message}`);
    inputBroken = true;
    inputError = err.message;
    ctrlBroken = true;
    ctrlError = err.message;
    settleReadyError(`Failed to spawn python3 PTY bridge: ${err.message}`);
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

  const requestBridgeClose = (force: boolean): boolean => {
    if (!ctrlStream || ctrlStream.destroyed || !ctrlStream.writable) {
      return false;
    }
    if (force) {
      if (!forceCloseSent) {
        forceCloseSent = true;
        closeSent = true;
        try {
          ctrlStream.write("FORCE_CLOSE\n", "ascii");
        } catch {
          return false;
        }
      }
      if (watchdogTimer !== null) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
      }
      if (!exited) {
        watchdogTimer = setTimeout(() => {
          watchdogTimer = null;
          if (!exited) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore
            }
          }
        }, PYTHON_FORCE_CLOSE_WATCHDOG_MS);
        watchdogTimer.unref?.();
      }
      return true;
    }

    if (!closeSent) {
      closeSent = true;
      try {
        ctrlStream.write("CLOSE\n", "ascii");
      } catch {
        return false;
      }
    }
    if (watchdogTimer === null && !exited) {
      watchdogTimer = setTimeout(() => {
        watchdogTimer = null;
        if (!exited) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore
          }
        }
      }, PYTHON_CLOSE_WATCHDOG_MS);
      watchdogTimer.unref?.();
    }
    return true;
  };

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
    resize(nextCols: number, nextRows: number): PtyResizeResult {
      if (exited) {
        return { ok: false, error: "Session closed" };
      }
      if (!ctrlStream || ctrlStream.destroyed || !ctrlStream.writable || ctrlBroken) {
        return { ok: false, error: ctrlError ?? "PTY control stream closed" };
      }
      const safeCols = clampDimension(nextCols, 10, 500, cols);
      const safeRows = clampDimension(nextRows, 4, 200, rows);
      try {
        ctrlStream.write(`R ${safeCols} ${safeRows}\n`, "ascii", (err) => {
          if (err) {
            ctrlBroken = true;
            ctrlError = err.message || "PTY resize write failed";
          }
        });
        return { ok: true, error: null };
      } catch (err) {
        ctrlBroken = true;
        const message = err instanceof Error ? err.message : "PTY resize write failed";
        ctrlError = message;
        return { ok: false, error: message };
      }
    },
    kill(signal: NodeJS.Signals = "SIGHUP") {
      if (exited) return;
      if (signal === "SIGKILL") {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore
        }
        return;
      }
      // Delegate child-group escalation & reaping to Python bridge via `FORCE_CLOSE\n`
      // (for SIGTERM/forced disposal) or `CLOSE\n` (for graceful SIGHUP); only fall back
      // to direct signal delivery if fd 3 is unavailable.
      const sent = requestBridgeClose(signal === "SIGTERM");
      if (!sent) {
        try {
          child.kill(signal);
        } catch {
          // Ignore
        }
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
    waitReady(timeoutMs = 3000): Promise<void> {
      if (readySettled) {
        return readyPromise;
      }
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("Timed out waiting for Python PTY bridge startup"));
        }, Math.max(50, timeoutMs));
        timer.unref?.();
        readyPromise.then(
          () => {
            clearTimeout(timer);
            resolve();
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          },
        );
      });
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
        console.error(
          `[ghostty-terminal] node-pty spawn failed, falling back to python-pty: ${message}`,
        );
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
 * Checks whether a specific tmux attach target currently exists on the host's
 * tmux server using the unified `resolveTmuxBinary()` and `buildTmuxControlEnv()`.
 */
export async function hasTmuxSession(
  target: string,
  cwd: string,
  options?: ListTmuxSessionsOptions,
): Promise<boolean> {
  const sanitized = sanitizeTmuxAttachTarget(target);
  if (!sanitized) return false;

  const exec = options?.exec ?? execCommand;
  const env = options?.env ?? process.env;
  const tmuxBinary =
    options?.tmuxBinary !== undefined
      ? options.tmuxBinary
      : resolveTmuxBinary({ env, checkExecutable: options?.checkExecutable });

  if (!tmuxBinary) {
    return false;
  }

  try {
    await exec(tmuxBinary, ["has-session", "-t", sanitized], {
      cwd,
      timeout: 3000,
      env: buildTmuxControlEnv(env),
    });
    return true;
  } catch {
    return false;
  }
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
