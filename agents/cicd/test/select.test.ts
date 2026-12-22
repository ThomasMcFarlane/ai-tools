import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvidenceEnvelopeSchema, type ExecResult, type ExecRunner } from '@ai-tools/agent-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runSelect } from '../src/core/runner.js';
import { discoverTargets, matchPattern } from '../src/core/select.js';

const tempDirs: string[] = [];

function createWorkspaceRepo(extraFiles: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'cicd-select-'));
  tempDirs.push(dir);
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'example-monorepo',
      private: true,
      workspaces: ['packages/*', 'agents/*'],
    }),
    'packages/core/package.json': JSON.stringify({ name: '@example/core' }),
    'packages/ui/package.json': JSON.stringify({ name: '@example/ui' }),
    'agents/worker/package.json': JSON.stringify({ name: '@example/worker' }),
    ...extraFiles,
  };
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const FIXED_NOW = () => new Date('2026-01-15T12:00:00.000Z');

function mockExecRunner(result: Partial<ExecResult>): ExecRunner {
  return {
    run: vi.fn(async (cmd, args) => ({
      command: cmd,
      args: [...args],
      exitCode: 0,
      signal: null,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      durationMs: 5,
      ...result,
    })),
  };
}

describe('diff-based workspace selector', () => {
  it('selects only affected workspaces for targeted changes', async () => {
    const repo = createWorkspaceRepo();
    const result = await runSelect(
      repo,
      { files: ['packages/core/src/index.ts', 'docs/guide.md'] },
      { now: FIXED_NOW },
    );

    expect(result.exitCode).toBe(0);
    expect(result.data?.mode).toBe('targeted');
    expect(result.data?.fullRebuild).toBe(false);
    expect(result.data?.selectedTargets.map((t) => t.name)).toEqual(['@example/core']);
    expect(result.data?.unmatchedFiles).toEqual(['docs/guide.md']);
    expect(() => EvidenceEnvelopeSchema.parse(result.envelope)).not.toThrow();
  });

  it('triggers a full rebuild when lockfile, tsconfig or workflow changes', async () => {
    const repo = createWorkspaceRepo();
    const result = await runSelect(
      repo,
      { files: ['package-lock.json', 'packages/ui/src/button.ts'] },
      { now: FIXED_NOW },
    );

    expect(result.exitCode).toBe(0);
    expect(result.data?.mode).toBe('full');
    expect(result.data?.fullRebuild).toBe(true);
    expect(result.data?.fullRebuildReasons).toEqual(['package-lock.json']);
    expect(result.data?.selectedTargets.map((t) => t.name)).toEqual([
      '@example/core',
      '@example/ui',
      '@example/worker',
    ]);
  });

  it('supports custom .cicd-agent.json rulesets', async () => {
    const repo = createWorkspaceRepo({
      '.cicd-agent.json': JSON.stringify({
        fullRebuildPatterns: ['scripts/build/**'],
        targets: [{ name: 'infra', paths: ['deploy/**'] }],
      }),
    });

    const targeted = await runSelect(repo, { files: ['deploy/k8s.yaml'] }, { now: FIXED_NOW });
    expect(targeted.data?.mode).toBe('targeted');
    expect(targeted.data?.selectedTargets.map((t) => t.name)).toEqual(['infra']);

    const full = await runSelect(
      repo,
      { files: ['scripts/build/compile.mjs'] },
      { now: FIXED_NOW },
    );
    expect(full.data?.mode).toBe('full');
    expect(full.data?.fullRebuildReasons).toEqual(['scripts/build/compile.mjs']);
  });

  it('uses injected ExecRunner for git diff when --files is omitted', async () => {
    const repo = createWorkspaceRepo();
    const runner = mockExecRunner({
      stdout: 'agents/worker/src/cli.ts\npackages/ui/src/view.ts\n',
    });

    const result = await runSelect(
      repo,
      { base: 'main', head: 'HEAD' },
      { now: FIXED_NOW, execRunner: runner },
    );

    expect(runner.run).toHaveBeenCalledWith(
      'git',
      [
        '-c',
        'core.quotepath=false',
        'diff',
        '--name-only',
        '--end-of-options',
        'main...HEAD',
        '--',
      ],
      expect.objectContaining({ cwd: repo, redact: true }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.data?.source).toBe('git-diff');
    expect(result.data?.selectedTargets.map((t) => t.name)).toEqual([
      '@example/ui',
      '@example/worker',
    ]);
  });

  it('returns exit code 2 when git diff fails or times out', async () => {
    const repo = createWorkspaceRepo();
    const failingRunner = mockExecRunner({
      exitCode: 128,
      stderr: 'fatal: bad revision',
    });

    const failed = await runSelect(repo, {}, { now: FIXED_NOW, execRunner: failingRunner });
    expect(failed.exitCode).toBe(2);
    expect(failed.envelope.status).toBe('error');
    expect(() => EvidenceEnvelopeSchema.parse(failed.envelope)).not.toThrow();

    const timeoutRunner = mockExecRunner({ timedOut: true, exitCode: null });
    const timedOut = await runSelect(repo, {}, { now: FIXED_NOW, execRunner: timeoutRunner });
    expect(timedOut.exitCode).toBe(2);
    expect(timedOut.envelope.status).toBe('error');

    const truncatedRunner = mockExecRunner({
      stdout: 'packages/core/src/index.ts\n',
      stdoutTruncated: true,
    });
    const truncated = await runSelect(repo, {}, { now: FIXED_NOW, execRunner: truncatedRunner });
    expect(truncated.exitCode).toBe(2);
    expect(truncated.envelope.status).toBe('error');
  });

  it('rejects git ref option injection attempts before invoking git', async () => {
    const repo = createWorkspaceRepo();
    const cases: Array<{ base?: string; head?: string }> = [
      { base: '--output=/tmp/pwn', head: 'HEAD' },
      { base: 'main', head: '-p' },
      { base: '', head: 'HEAD' },
      { base: 'main', head: '' },
      { base: 'main --stat', head: 'HEAD' },
      { base: 'main', head: 'HEAD\0extra' },
    ];

    for (const opts of cases) {
      const runner = mockExecRunner({ stdout: '' });
      const result = await runSelect(repo, opts, { now: FIXED_NOW, execRunner: runner });
      expect(result.exitCode).toBe(2);
      expect(result.envelope.status).toBe('error');
      expect(runner.run).not.toHaveBeenCalled();
    }
  });

  it('ignores workspace patterns that traverse outside the repository or start with /', () => {
    const parent = mkdtempSync(join(tmpdir(), 'cicd-traversal-'));
    tempDirs.push(parent);
    const outsidePkgDir = join(parent, 'outside', 'secret');
    mkdirSync(outsidePkgDir, { recursive: true });
    writeFileSync(
      join(outsidePkgDir, 'package.json'),
      JSON.stringify({ name: '@outside/secret' }),
      'utf8',
    );

    const repo = join(parent, 'repo');
    mkdirSync(join(repo, 'packages', 'core'), { recursive: true });
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({
        name: 'repo',
        private: true,
        workspaces: [
          'packages/*',
          '../outside/*',
          '../outside/secret',
          'packages/../../outside/*',
          outsidePkgDir,
          '/etc/*',
        ],
      }),
      'utf8',
    );
    writeFileSync(
      join(repo, 'packages', 'core', 'package.json'),
      JSON.stringify({ name: '@example/core' }),
      'utf8',
    );

    const targets = discoverTargets(repo);
    expect(targets.map((t) => t.name)).toEqual(['@example/core']);
  });

  it('excludes directories matched by negated workspace patterns', () => {
    const repo = createWorkspaceRepo({
      'package.json': JSON.stringify({
        name: 'example-monorepo',
        private: true,
        workspaces: ['packages/*', '!packages/ignored'],
      }),
      'packages/ignored/package.json': JSON.stringify({ name: '@example/ignored' }),
    });

    const targets = discoverTargets(repo);
    expect(targets.map((t) => t.name)).toEqual(['@example/core', '@example/ui']);
  });

  it('supports /**/ zero-segment matching and avoids ReDoS on adversarial patterns', () => {
    expect(matchPattern('packages/index.ts', 'packages/**/index.ts')).toBe(true);
    expect(matchPattern('packages/a/b/index.ts', 'packages/**/index.ts')).toBe(true);
    expect(matchPattern('packages/other.ts', 'packages/**/index.ts')).toBe(false);

    const adversarialPattern = `${'a*'.repeat(30)}b`;
    const start = Date.now();
    expect(matchPattern('a'.repeat(50), adversarialPattern)).toBe(false);
    expect(Date.now() - start).toBeLessThan(100);
  });
});
