import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { createExecRunner, runCommand, type SpawnImpl } from '../src/index.js';

interface FakeChild {
  process: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  stdinChunks: Buffer[];
  killedSignals: Array<NodeJS.Signals | number | undefined>;
  emitClose: (code: number | null, signal?: NodeJS.Signals | null) => void;
  emitError: (error: Error) => void;
}

function createFakeChild(): FakeChild {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const stdinChunks: Buffer[] = [];
  const killedSignals: Array<NodeJS.Signals | number | undefined> = [];

  stdin.on('data', (chunk: Buffer) => {
    stdinChunks.push(chunk);
  });

  const proc = Object.assign(emitter, {
    stdout,
    stderr,
    stdin,
    kill(signal?: NodeJS.Signals | number): boolean {
      killedSignals.push(signal);
      return true;
    },
  }) as unknown as ChildProcess;

  return {
    process: proc,
    stdout,
    stderr,
    stdinChunks,
    killedSignals,
    emitClose(code: number | null, signal: NodeJS.Signals | null = null) {
      stdout.end();
      stderr.end();
      emitter.emit('close', code, signal);
    },
    emitError(error: Error) {
      emitter.emit('error', error);
    },
  };
}

describe('runCommand', () => {
  it('invokes spawn with shell: false and captures stdout, stderr and stdin', async () => {
    const fake = createFakeChild();
    let seenCmd = '';
    let seenArgs: readonly string[] = [];
    let seenShell: boolean | undefined;

    const spawnImpl: SpawnImpl = (cmd, args, opts) => {
      seenCmd = cmd;
      seenArgs = args;
      seenShell = opts.shell;
      queueMicrotask(() => {
        fake.stdout.write('hello world\n');
        fake.stderr.write('minor warning\n');
        fake.emitClose(0);
      });
      return fake.process;
    };

    const result = await runCommand('echo', ['hello; rm -rf /'], {
      stdin: 'input payload',
      spawnImpl,
    });

    expect(seenCmd).toBe('echo');
    expect(seenArgs).toEqual(['hello; rm -rf /']);
    expect(seenShell).toBe(false);
    expect(Buffer.concat(fake.stdinChunks).toString('utf8')).toBe('input payload');
    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stdout).toBe('hello world\n');
    expect(result.stderr).toBe('minor warning\n');
    expect(result.stdoutTruncated).toBe(false);
    expect(result.stderrTruncated).toBe(false);
    expect(result.timedOut).toBe(false);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('bounds stdout and stderr output to maxOutputBytes', async () => {
    const fake = createFakeChild();
    const spawnImpl: SpawnImpl = () => {
      queueMicrotask(() => {
        fake.stdout.write('abcdefghij');
        fake.stderr.write('1234567890');
        fake.emitClose(0);
      });
      return fake.process;
    };

    const result = await runCommand('gen', [], {
      maxOutputBytes: 4,
      spawnImpl,
    });

    expect(result.stdout).toBe('abcd');
    expect(result.stderr).toBe('1234');
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stderrTruncated).toBe(true);
  });

  it('redacts captured stdout and stderr when redact is enabled', async () => {
    const fake = createFakeChild();
    const spawnImpl: SpawnImpl = () => {
      queueMicrotask(() => {
        fake.stdout.write('token=ghp_1234567890abcdefghij1234567890abcd\n');
        fake.stderr.write('Authorization: Bearer superSecretToken12345\n');
        fake.emitClose(1);
      });
      return fake.process;
    };

    const result = await runCommand('tool', [], {
      redact: true,
      spawnImpl,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe('token=[REDACTED]\n');
    expect(result.stderr).toBe('Authorization: Bearer [REDACTED]\n');
  });

  it('marks timedOut and sends SIGTERM then SIGKILL on timeout', async () => {
    const fake = createFakeChild();
    const spawnImpl: SpawnImpl = () => {
      setTimeout(() => {
        fake.emitClose(null, 'SIGKILL');
      }, 60);
      return fake.process;
    };

    const result = await runCommand('slow', [], {
      timeoutMs: 15,
      killGraceMs: 15,
      spawnImpl,
    });

    expect(result.timedOut).toBe(true);
    expect(result.signal).toBe('SIGKILL');
    expect(fake.killedSignals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('rejects when child emits an error event', async () => {
    const fake = createFakeChild();
    const spawnImpl: SpawnImpl = () => {
      queueMicrotask(() => {
        fake.emitError(new Error('ENOENT'));
      });
      return fake.process;
    };

    await expect(runCommand('missing-bin', [], { spawnImpl })).rejects.toThrow('ENOENT');
  });

  it('supports dependency injection via createExecRunner', async () => {
    const fake = createFakeChild();
    const runner = createExecRunner({
      redact: true,
      spawnImpl: () => {
        queueMicrotask(() => {
          fake.stdout.write('AKIAIOSFODNN7EXAMPLE');
          fake.emitClose(0);
        });
        return fake.process;
      },
    });

    const result = await runner.run('check', ['--all']);
    expect(result.command).toBe('check');
    expect(result.args).toEqual(['--all']);
    expect(result.stdout).toBe('[REDACTED]');
  });
});
