import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvidenceEnvelopeSchema, type ExecResult, type ExecRunner } from '@ai-tools/agent-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runSelect } from '../src/core/runner.js';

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
      ['diff', '--name-only', 'main...HEAD'],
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
  });
});
