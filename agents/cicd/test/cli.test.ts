import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvidenceEnvelopeSchema, type ExecRunner } from '@ai-tools/agent-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { run } from '../src/cli/index.js';
import { CICD_STATE_DIR_ENV } from '../src/core/learnings.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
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

describe('cicd-agent CLI', () => {
  it('runs lint --json with policy flags and validates EvidenceEnvelope', async () => {
    const repo = createTempDir('cicd-cli-');
    mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
    writeFileSync(
      join(repo, '.github', 'workflows', 'ci.yml'),
      `name: CI
on:
  schedule:
    - cron: '0 3 * * *'
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
`,
    );

    const out: string[] = [];
    const err: string[] = [];
    const passCode = await run(['node', 'cicd-agent', 'lint', repo, '--json'], {
      print: (t) => out.push(t),
      printErr: (t) => err.push(t),
      now: FIXED_NOW,
    });
    expect(passCode).toBe(0);
    expect(err).toHaveLength(0);
    const passEnvelope = EvidenceEnvelopeSchema.parse(JSON.parse(out.join('\n')));
    expect(passEnvelope.status).toBe('pass');

    const failOut: string[] = [];
    const failCode = await run(
      ['node', 'cicd-agent', 'lint', repo, '--no-cron', '--require-pin-sha', '--json'],
      {
        print: (t) => failOut.push(t),
        printErr: () => undefined,
        now: FIXED_NOW,
      },
    );
    expect(failCode).toBe(1);
    const failEnvelope = EvidenceEnvelopeSchema.parse(JSON.parse(failOut.join('\n')));
    expect(failEnvelope.status).toBe('fail');
    expect(failEnvelope.findings.map((f) => f.ruleId)).toEqual(
      expect.arrayContaining(['cicd/disallowed-cron', 'cicd/unpinned-action']),
    );
  });

  it('runs select --json with injected ExecRunner', async () => {
    const repo = createTempDir('cicd-cli-select-');
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
    );
    mkdirSync(join(repo, 'packages', 'alpha'), { recursive: true });
    writeFileSync(
      join(repo, 'packages', 'alpha', 'package.json'),
      JSON.stringify({ name: '@example/alpha' }),
    );

    const execRunner: ExecRunner = {
      run: vi.fn(async (cmd, args) => ({
        command: cmd,
        args: [...args],
        exitCode: 0,
        signal: null,
        stdout: 'packages/alpha/src/index.ts\n',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        durationMs: 3,
      })),
    };

    const out: string[] = [];
    const code = await run(
      ['node', 'cicd-agent', 'select', repo, '--base', 'main', '--head', 'HEAD', '--json'],
      {
        print: (t) => out.push(t),
        printErr: () => undefined,
        now: FIXED_NOW,
        execRunner,
      },
    );
    expect(code).toBe(0);
    const envelope = EvidenceEnvelopeSchema.parse(JSON.parse(out.join('\n')));
    expect(envelope.metadata?.mode).toBe('targeted');
  });

  it('runs summary --json and validates EvidenceEnvelope', async () => {
    const repo = createTempDir('cicd-cli-summary-');
    mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
    writeFileSync(
      join(repo, '.github', 'workflows', 'ci.yml'),
      `name: CI\non: [push]\npermissions:\n  contents: read\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n`,
    );

    const out: string[] = [];
    const code = await run(['node', 'cicd-agent', 'summary', repo, '--json'], {
      print: (t) => out.push(t),
      printErr: () => undefined,
      now: FIXED_NOW,
    });
    expect(code).toBe(0);
    const envelope = EvidenceEnvelopeSchema.parse(JSON.parse(out.join('\n')));
    expect(envelope.metadata?.workflowCount).toBe(1);
  });

  it('adds and lists learnings using AI_TOOLS_CICD_STATE_DIR', async () => {
    const stateDir = createTempDir('cicd-state-');
    const memoryDir = createTempDir('cicd-mem-');
    const env = { ...process.env, [CICD_STATE_DIR_ENV]: stateDir };

    const addOut: string[] = [];
    const addCode = await run(
      [
        'node',
        'cicd-agent',
        'learnings',
        'add',
        '--kind',
        'note',
        '--key',
        'runner.cache',
        '--value',
        '"use-lockfile-hash"',
        '--site',
        'octo-org/hello-world',
        '--evidence',
        'observed in CI run',
        '--memory-dir',
        memoryDir,
        '--json',
      ],
      {
        print: (t) => addOut.push(t),
        printErr: () => undefined,
        env,
        now: FIXED_NOW,
      },
    );
    expect(addCode).toBe(0);
    expect(JSON.parse(addOut.join('\n'))).toMatchObject({
      agent: 'cicd',
      kind: 'note',
      key: 'runner.cache',
      value: 'use-lockfile-hash',
      site: 'octo-org/hello-world',
    });

    const listOut: string[] = [];
    const listCode = await run(
      ['node', 'cicd-agent', 'learnings', 'list', '--memory-dir', memoryDir, '--json'],
      {
        print: (t) => listOut.push(t),
        printErr: () => undefined,
        env,
        now: FIXED_NOW,
      },
    );
    expect(listCode).toBe(0);
    const listed = JSON.parse(listOut.join('\n')) as Array<{ key: string }>;
    expect(listed).toHaveLength(1);
    expect(listed[0]?.key).toBe('runner.cache');
  });
});
