import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecResult, ExecRunner } from '@ai-tools/agent-kit';
import { runDependencyChecks } from '../src/core/deps.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'security-deps-'));
  tempDirs.push(dir);
  return dir;
}

function okResult(cmd: string, args: readonly string[], stdout: string, exitCode = 0): ExecResult {
  return {
    command: cmd,
    args: [...args],
    exitCode,
    signal: null,
    stdout,
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    durationMs: 5,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('dependency and lockfile checks', () => {
  it('skips cleanly when no manifests exist', async () => {
    const dir = makeTempDir();
    const runner: ExecRunner = {
      async run() {
        throw new Error('should not be called');
      },
    };

    const result = await runDependencyChecks(dir, { execRunner: runner });
    expect(result.findings).toHaveLength(0);
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]?.status).toBe('skip');
  });

  it('reports missing lockfile when package.json has no lockfile', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }));

    const runner: ExecRunner = {
      async run() {
        throw new Error('should not be called without lockfile');
      },
    };

    const result = await runDependencyChecks(dir, { execRunner: runner, failOn: 'medium' });
    expect(result.findings.some((f) => f.ruleId === 'deps.missing-lockfile')).toBe(true);
    expect(result.checks.find((c) => c.id === 'deps.lockfiles')?.status).toBe('fail');
  });

  it('parses npm audit, cargo audit and pip-audit JSON outputs offline', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(join(dir, 'package-lock.json'), '{}');
    writeFileSync(join(dir, 'Cargo.toml'), '[package]\nname = "demo"\n');
    writeFileSync(join(dir, 'Cargo.lock'), '# lock\n');
    writeFileSync(join(dir, 'requirements.txt'), 'requests==2.19.0\n');

    const runner: ExecRunner = {
      async run(cmd, args) {
        if (cmd === 'npm') {
          return okResult(
            cmd,
            args,
            JSON.stringify({
              vulnerabilities: {
                lodash: {
                  name: 'lodash',
                  severity: 'high',
                  via: [{ title: 'Prototype Pollution' }],
                  fixAvailable: true,
                },
              },
            }),
            1,
          );
        }
        if (cmd === 'cargo') {
          return okResult(
            cmd,
            args,
            JSON.stringify({
              vulnerabilities: {
                list: [
                  {
                    advisory: {
                      id: 'RUSTSEC-2024-0001',
                      title: 'Memory safety issue',
                      package: 'example-crate',
                      cvss: 'CVSS:3.1/AV:N/AC:L 9.8',
                    },
                    versions: { patched: ['>=1.2.3'] },
                  },
                ],
              },
            }),
            1,
          );
        }
        if (cmd === 'pip-audit') {
          return okResult(
            cmd,
            args,
            JSON.stringify({
              dependencies: [
                {
                  name: 'requests',
                  version: '2.19.0',
                  vulns: [{ id: 'PYSEC-2018-28', fix_versions: ['2.20.0'] }],
                },
              ],
            }),
            1,
          );
        }
        throw new Error(`unexpected command ${cmd}`);
      },
    };

    const result = await runDependencyChecks(dir, { execRunner: runner, failOn: 'high' });
    expect(result.findings).toHaveLength(3);
    expect(result.findings.map((f) => f.ruleId).sort()).toEqual([
      'deps.cargo-audit',
      'deps.npm-audit',
      'deps.pip-audit',
    ]);
    expect(result.checks.find((c) => c.id === 'deps.npm-audit')?.status).toBe('fail');
    expect(result.checks.find((c) => c.id === 'deps.cargo-audit')?.status).toBe('fail');
    expect(result.checks.find((c) => c.id === 'deps.pip-audit')?.status).toBe('fail');
  });

  it('skips cleanly when an audit tool is not installed (ENOENT)', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(join(dir, 'package-lock.json'), '{}');

    const runner: ExecRunner = {
      async run() {
        const err = new Error('spawn npm ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      },
    };

    const result = await runDependencyChecks(dir, { execRunner: runner });
    expect(result.findings).toHaveLength(0);
    expect(result.checks.find((c) => c.id === 'deps.npm-audit')?.status).toBe('skip');
  });
});
