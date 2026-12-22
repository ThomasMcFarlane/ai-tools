import { spawn, type ChildProcess } from 'node:child_process';
import { redactSecrets } from './redact.js';

export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 60_000;

export type SpawnImpl = (
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    shell: false;
    stdio: ['pipe', 'pipe', 'pipe'];
  },
) => ChildProcess;

export interface RunCommandOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  stdin?: string | Buffer;
  maxOutputBytes?: number;
  redact?: boolean;
  extraRedactPatterns?: readonly RegExp[];
  spawnImpl?: SpawnImpl;
  killGraceMs?: number;
}

export interface ExecResult {
  command: string;
  args: string[];
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

export interface ExecRunner {
  run(cmd: string, args: readonly string[], opts?: RunCommandOptions): Promise<ExecResult>;
}

interface BoundedBuffer {
  push(chunk: Buffer): void;
  toString(): string;
  readonly truncated: boolean;
}

function createBoundedBuffer(maxBytes: number): BoundedBuffer {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let truncated = false;

  return {
    push(chunk: Buffer): void {
      if (maxBytes <= 0) {
        if (chunk.length > 0) {
          truncated = true;
        }
        return;
      }
      if (totalBytes >= maxBytes) {
        if (chunk.length > 0) {
          truncated = true;
        }
        return;
      }
      const remaining = maxBytes - totalBytes;
      if (chunk.length <= remaining) {
        chunks.push(chunk);
        totalBytes += chunk.length;
      } else {
        chunks.push(Buffer.from(chunk.subarray(0, remaining)));
        totalBytes += remaining;
        truncated = true;
      }
    },
    toString(): string {
      return Buffer.concat(chunks).toString('utf8');
    },
    get truncated(): boolean {
      return truncated;
    },
  };
}

export async function runCommand(
  cmd: string,
  args: readonly string[],
  opts: RunCommandOptions = {},
): Promise<ExecResult> {
  const spawnImpl: SpawnImpl = opts.spawnImpl ?? ((c, a, o) => spawn(c, [...a], o));
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const killGraceMs = opts.killGraceMs ?? 2_000;
  const shouldRedact = opts.redact ?? false;
  const startedAt = Date.now();

  return await new Promise<ExecResult>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let timeoutHandle: NodeJS.Timeout | undefined;
    let killHandle: NodeJS.Timeout | undefined;
    let exitFallbackHandle: NodeJS.Timeout | undefined;

    const stdoutBuf = createBoundedBuffer(maxOutputBytes);
    const stderrBuf = createBoundedBuffer(maxOutputBytes);

    let child: ChildProcess;
    try {
      child = spawnImpl(cmd, args, {
        cwd: opts.cwd,
        env: opts.env,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }

    const cleanupTimers = (): void => {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
      if (killHandle !== undefined) {
        clearTimeout(killHandle);
        killHandle = undefined;
      }
      if (exitFallbackHandle !== undefined) {
        clearTimeout(exitFallbackHandle);
        exitFallbackHandle = undefined;
      }
    };

    const finalize = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      const rawStdout = stdoutBuf.toString();
      const rawStderr = stderrBuf.toString();
      resolve({
        command: cmd,
        args: [...args],
        exitCode: code,
        signal,
        stdout: shouldRedact ? redactSecrets(rawStdout, opts.extraRedactPatterns) : rawStdout,
        stderr: shouldRedact ? redactSecrets(rawStderr, opts.extraRedactPatterns) : rawStderr,
        stdoutTruncated: stdoutBuf.truncated,
        stderrTruncated: stderrBuf.truncated,
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    };

    const destroyStdio = (): void => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const forceKill = (): void => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Process may have already exited.
      }
      destroyStdio();
    };

    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        if (killGraceMs <= 0) {
          forceKill();
          return;
        }
        try {
          child.kill('SIGTERM');
        } catch {
          // Process may have already exited.
        }
        killHandle = setTimeout(() => {
          forceKill();
        }, killGraceMs);
        killHandle.unref?.();
      }, timeoutMs);
      timeoutHandle.unref?.();
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutBuf.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrBuf.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });

    child.on('error', (error: Error) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(error);
    });

    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled || !timedOut) return;
      destroyStdio();
      exitFallbackHandle = setTimeout(() => {
        finalize(code, signal);
      }, 25);
      exitFallbackHandle.unref?.();
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      finalize(code, signal);
    });

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE if child closes stdin early.
      });
      if (opts.stdin !== undefined) {
        child.stdin.end(opts.stdin);
      } else {
        child.stdin.end();
      }
    }
  });
}

export function createExecRunner(defaultOpts: RunCommandOptions = {}): ExecRunner {
  return {
    run(cmd: string, args: readonly string[], opts: RunCommandOptions = {}): Promise<ExecResult> {
      const extraRedactPatterns =
        defaultOpts.extraRedactPatterns && opts.extraRedactPatterns
          ? [...defaultOpts.extraRedactPatterns, ...opts.extraRedactPatterns]
          : (opts.extraRedactPatterns ?? defaultOpts.extraRedactPatterns);
      return runCommand(cmd, args, {
        ...defaultOpts,
        ...opts,
        ...(extraRedactPatterns !== undefined ? { extraRedactPatterns } : {}),
      });
    },
  };
}
