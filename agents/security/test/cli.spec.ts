import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EvidenceEnvelopeSchema, type ExecRunner } from '@ai-tools/agent-kit';
import { run } from '../src/cli/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'security-cli-'));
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

describe('security-agent CLI', () => {
  it('returns exit 0 and valid EvidenceEnvelope JSON on a clean directory', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'index.ts'), 'export const greeting = "hello world";\n');

    const out: string[] = [];
    const err: string[] = [];
    const code = await run(['node', 'security-agent', 'scan', dir, '--json'], {
      print: (t) => out.push(t),
      printErr: (t) => err.push(t),
      now: () => new Date('2026-01-15T10:00:00.000Z'),
    });

    expect(code).toBe(0);
    expect(err).toHaveLength(0);
    const parsed = EvidenceEnvelopeSchema.parse(JSON.parse(out.join('\n')));
    expect(parsed.status).toBe('pass');
    expect(parsed.agent).toBe('security');
    expect(parsed.command).toBe('scan');
    expect(parsed.findings).toHaveLength(0);
  });

  it('returns exit 1 and redacts secrets in --json output when findings meet --fail-on', async () => {
    const dir = makeTempDir();
    const secret = ['AKIA', '1A2B3C4D5E6F7G8H'].join('');
    writeFileSync(join(dir, 'leak.ts'), `export const key = "${secret}";\n`);

    const out: string[] = [];
    const code = await run(['node', 'security-agent', 'secrets', dir, '--json'], {
      print: (t) => out.push(t),
      printErr: () => undefined,
    });

    expect(code).toBe(1);
    const rawJson = out.join('\n');
    expect(rawJson).not.toContain(secret);
    const parsed = EvidenceEnvelopeSchema.parse(JSON.parse(rawJson));
    expect(parsed.status).toBe('fail');
    expect(parsed.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('honours --fail-on severity threshold', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'bind.ts'), 'server.listen(3000, "0.0.0.0");\n');

    const highOut: string[] = [];
    const highCode = await run(
      ['node', 'security-agent', 'scan', dir, '--fail-on', 'high', '--json'],
      { print: (t) => highOut.push(t), printErr: () => undefined },
    );
    expect(highCode).toBe(0);
    expect(EvidenceEnvelopeSchema.parse(JSON.parse(highOut.join('\n'))).status).toBe('pass');

    const medOut: string[] = [];
    const medCode = await run(
      ['node', 'security-agent', 'scan', dir, '--fail-on', 'medium', '--json'],
      { print: (t) => medOut.push(t), printErr: () => undefined },
    );
    expect(medCode).toBe(1);
    expect(EvidenceEnvelopeSchema.parse(JSON.parse(medOut.join('\n'))).status).toBe('fail');
  });

  it('returns exit 2 for missing paths, invalid --fail-on and git diff errors', async () => {
    const err1: string[] = [];
    const code1 = await run(['node', 'security-agent', 'scan', '/nonexistent/path/xyz'], {
      print: () => undefined,
      printErr: (t) => err1.push(t),
    });
    expect(code1).toBe(2);
    expect(err1.join('\n')).toContain('does not exist');

    const err2: string[] = [];
    const code2 = await run(['node', 'security-agent', 'scan', '.', '--fail-on', 'bogus'], {
      print: () => undefined,
      printErr: (t) => err2.push(t),
    });
    expect(code2).toBe(2);
    expect(err2.join('\n')).toContain('invalid --fail-on');

    const failingGit: ExecRunner = {
      async run(cmd, args) {
        return {
          command: cmd,
          args: [...args],
          exitCode: 128,
          signal: null,
          stdout: '',
          stderr: 'fatal: not a git repository',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          durationMs: 2,
        };
      },
    };
    const err3: string[] = [];
    const code3 = await run(['node', 'security-agent', 'diff', '--json'], {
      print: () => undefined,
      printErr: (t) => err3.push(t),
      execRunner: failingGit,
    });
    expect(code3).toBe(2);
    expect(err3.join('\n')).toContain('not a git repository');
  });

  it('supports diff and deps commands with injected ExecRunner', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(join(dir, 'package-lock.json'), '{}');

    const runner: ExecRunner = {
      async run(cmd, args) {
        if (cmd === 'git') {
          return {
            command: cmd,
            args: [...args],
            exitCode: 0,
            signal: null,
            stdout: [
              'diff --git a/src/run.ts b/src/run.ts',
              '--- a/src/run.ts',
              '+++ b/src/run.ts',
              '@@ -1,0 +1,1 @@',
              '+eval(userInput);',
            ].join('\n'),
            stderr: '',
            stdoutTruncated: false,
            stderrTruncated: false,
            timedOut: false,
            durationMs: 4,
          };
        }
        return {
          command: cmd,
          args: [...args],
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({ vulnerabilities: {} }),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          durationMs: 4,
        };
      },
    };

    const diffOut: string[] = [];
    const diffCode = await run(
      ['node', 'security-agent', 'diff', '--base', 'origin/main', '--head', 'HEAD', '--json'],
      { print: (t) => diffOut.push(t), printErr: () => undefined, execRunner: runner },
    );
    expect(diffCode).toBe(1);
    const diffEnv = EvidenceEnvelopeSchema.parse(JSON.parse(diffOut.join('\n')));
    expect(diffEnv.findings[0]?.location).toEqual({ path: 'src/run.ts', line: 1, column: 1 });

    const depsOut: string[] = [];
    const depsCode = await run(['node', 'security-agent', 'deps', dir, '--json'], {
      print: (t) => depsOut.push(t),
      printErr: () => undefined,
      execRunner: runner,
    });
    expect(depsCode).toBe(0);
    const depsEnv = EvidenceEnvelopeSchema.parse(JSON.parse(depsOut.join('\n')));
    expect(depsEnv.status).toBe('pass');
  });

  it('adds and lists learnings using AI_TOOLS_SECURITY_STATE_DIR', async () => {
    const stateDir = makeTempDir();
    const memoryDir = makeTempDir();
    const env = { ...process.env, AI_TOOLS_SECURITY_STATE_DIR: stateDir };

    const addOut: string[] = [];
    const addCode = await run(
      [
        'node',
        'security-agent',
        'learnings',
        'add',
        '--kind',
        'note',
        '--site',
        'octo-org/hello-world',
        '--key',
        'secret.false-positive',
        '--value',
        '"test fixture token"',
        '--memory-dir',
        memoryDir,
        '--json',
      ],
      {
        print: (t) => addOut.push(t),
        printErr: () => undefined,
        env,
        now: () => new Date('2026-01-15T12:00:00.000Z'),
      },
    );
    expect(addCode).toBe(0);
    const added = JSON.parse(addOut.join('\n')) as { key: string; agent: string };
    expect(added.agent).toBe('security');
    expect(added.key).toBe('secret.false-positive');

    const listOut: string[] = [];
    const listCode = await run(
      [
        'node',
        'security-agent',
        'learnings',
        'list',
        '--site',
        'octo-org/hello-world',
        '--memory-dir',
        memoryDir,
        '--json',
      ],
      {
        print: (t) => listOut.push(t),
        printErr: () => undefined,
        env,
        now: () => new Date('2026-01-15T12:05:00.000Z'),
      },
    );
    expect(listCode).toBe(0);
    const listed = JSON.parse(listOut.join('\n')) as Array<{ key: string }>;
    expect(listed).toHaveLength(1);
    expect(listed[0]?.key).toBe('secret.false-positive');
  });

  it('resolves relative CLI paths against injected deps.cwd() and preserves workflow path matching for single files', async () => {
    const dir = makeTempDir();
    const workflowsDir = join(dir, '.github', 'workflows');
    mkdirSync(workflowsDir, { recursive: true });
    writeFileSync(
      join(workflowsDir, 'ci.yml'),
      [
        'name: CI',
        'on: [pull_request]',
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: echo "${{ github.event.pull_request.title }}"',
      ].join('\n'),
    );

    const out: string[] = [];
    const err: string[] = [];
    const code = await run(
      ['node', 'security-agent', 'scan', '.github/workflows/ci.yml', '--json'],
      {
        cwd: () => dir,
        print: (t) => out.push(t),
        printErr: (t) => err.push(t),
      },
    );

    expect(code).toBe(1);
    expect(err).toHaveLength(0);
    const parsed = EvidenceEnvelopeSchema.parse(JSON.parse(out.join('\n')));
    expect(parsed.findings.some((f) => f.ruleId === 'sast.gha-script-injection')).toBe(true);
    expect(parsed.findings[0]?.location?.path).toBe('.github/workflows/ci.yml');
  });
});
