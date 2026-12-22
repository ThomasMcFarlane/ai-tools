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
  emitExit: (code: number | null, signal?: NodeJS.Signals | null) => void;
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
    emitExit(code: number | null, signal: NodeJS.Signals | null = null) {
      emitter.emit('exit', code, signal);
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

  it('sends SIGKILL immediately and destroys stdio when killGraceMs is 0', async () => {
    const fake = createFakeChild();
    const spawnImpl: SpawnImpl = () => {
      setTimeout(() => {
        fake.emitExit(null, 'SIGKILL');
      }, 30);
      return fake.process;
    };

    const result = await runCommand('hung', [], {
      timeoutMs: 10,
      killGraceMs: 0,
      spawnImpl,
    });

    expect(result.timedOut).toBe(true);
    expect(result.signal).toBe('SIGKILL');
    expect(fake.killedSignals).toEqual(['SIGKILL']);
    expect(fake.stdout.destroyed).toBe(true);
    expect(fake.stderr.destroyed).toBe(true);
  });

  it('handles maxOutputBytes: 0 and multi-chunk truncation cleanly', async () => {
    const zeroFake = createFakeChild();
    const zeroResult = await runCommand('noisy', [], {
      maxOutputBytes: 0,
      spawnImpl: () => {
        queueMicrotask(() => {
          zeroFake.stdout.write('hello');
          zeroFake.stderr.write('err');
          zeroFake.emitClose(0);
        });
        return zeroFake.process;
      },
    });

    expect(zeroResult.stdout).toBe('');
    expect(zeroResult.stderr).toBe('');
    expect(zeroResult.stdoutTruncated).toBe(true);
    expect(zeroResult.stderrTruncated).toBe(true);

    const multiFake = createFakeChild();
    const multiResult = await runCommand('chunked', [], {
      maxOutputBytes: 5,
      spawnImpl: () => {
        queueMicrotask(() => {
          multiFake.stdout.write('abc');
          multiFake.stdout.write('defgh');
          multiFake.stdout.write('ijk');
          multiFake.emitClose(0);
        });
        return multiFake.process;
      },
    });

    expect(multiResult.stdout).toBe('abcde');
    expect(multiResult.stdoutTruncated).toBe(true);
  });

  it('rejects when spawnImpl throws synchronously', async () => {
    const spawnImpl: SpawnImpl = () => {
      throw new Error('sync spawn failure');
    };

    await expect(runCommand('bad', [], { spawnImpl })).rejects.toThrow('sync spawn failure');
  });

  it('concatenates default and per-call extraRedactPatterns in createExecRunner', async () => {
    const fake = createFakeChild();
    const runner = createExecRunner({
      redact: true,
      extraRedactPatterns: [/DEFAULT-\d+/],
      spawnImpl: () => {
        queueMicrotask(() => {
          fake.stdout.write('a=DEFAULT-123 b=CALL-456');
          fake.emitClose(0);
        });
        return fake.process;
      },
    });

    const result = await runner.run('check', [], {
      extraRedactPatterns: [/CALL-\d+/],
    });
    expect(result.stdout).toBe('a=[REDACTED] b=[REDACTED]');
  });
});
