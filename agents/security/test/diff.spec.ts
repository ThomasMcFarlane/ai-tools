import { describe, expect, it } from 'vitest';
import type { ExecRunner } from '@ai-tools/agent-kit';
import { parseUnifiedDiff, scanDiff } from '../src/core/diff.js';

describe('diff scanner', () => {
  it('attributes findings to exact added file paths and line numbers while ignoring removed lines', async () => {
    const fakeToken = ['ghp_', 'z9Y8x7W6v5U4t3S2r1Q0p9O8n7M6l5K4j3I2'].join('');
    const diffText = [
      'diff --git a/src/auth.ts b/src/auth.ts',
      'index 1111111..2222222 100644',
      '--- a/src/auth.ts',
      '+++ b/src/auth.ts',
      '@@ -10,2 +10,3 @@ export function auth() {',
      '-const old = eval(removedInput);',
      ' const keep = true;',
      `+const token = "${fakeToken}";`,
      '@@ -40,0 +42,2 @@ export function run() {',
      '+const ok = 1;',
      '+const bad = eval(dynamicCode);',
      'diff --git a/src/deleted.ts b/src/deleted.ts',
      '--- a/src/deleted.ts',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-const gone = eval(x);',
    ].join('\n');

    const parsed = parseUnifiedDiff(diffText);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.path).toBe('src/auth.ts');
    expect(parsed[0]?.addedLines.map((l) => l.line)).toEqual([11, 42, 43]);

    const result = await scanDiff({ diffText });
    expect(result.filesScanned).toBe(1);
    expect(result.addedLineCount).toBe(3);

    expect(result.secretFindings).toHaveLength(1);
    expect(result.secretFindings[0]?.location?.path).toBe('src/auth.ts');
    expect(result.secretFindings[0]?.location?.line).toBe(11);
    expect(JSON.stringify(result.secretFindings)).not.toContain(fakeToken);

    expect(result.sastFindings).toHaveLength(1);
    expect(result.sastFindings[0]?.ruleId).toBe('sast.eval-injection');
    expect(result.sastFindings[0]?.location?.path).toBe('src/auth.ts');
    expect(result.sastFindings[0]?.location?.line).toBe(43);
  });

  it('invokes git diff via injected ExecRunner with base and head refs', async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const runner: ExecRunner = {
      async run(cmd, args) {
        calls.push({ cmd, args });
        return {
          command: cmd,
          args: [...args],
          exitCode: 0,
          signal: null,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          durationMs: 3,
        };
      },
    };

    const result = await scanDiff({
      cwd: '/tmp',
      base: 'origin/main',
      head: 'HEAD',
      execRunner: runner,
    });
    expect(calls).toEqual([
      {
        cmd: 'git',
        args: [
          'diff',
          '--unified=0',
          '--no-color',
          '--no-ext-diff',
          '--end-of-options',
          'origin/main...HEAD',
          '--',
        ],
      },
    ]);
    expect(result.targetLabel).toBe('origin/main...HEAD');
    expect(result.filesScanned).toBe(0);
  });

  it('rejects git refs that start with a dash, are empty/whitespace or contain control characters', async () => {
    const runner: ExecRunner = {
      async run() {
        throw new Error('git must not be executed for invalid refs');
      },
    };

    await expect(scanDiff({ base: '--output=/tmp/pwn', execRunner: runner })).rejects.toMatchObject(
      {
        exitCode: 2,
      },
    );
    await expect(scanDiff({ head: '-u', execRunner: runner })).rejects.toMatchObject({
      exitCode: 2,
    });
    await expect(scanDiff({ base: '   ', execRunner: runner })).rejects.toMatchObject({
      exitCode: 2,
    });
    await expect(scanDiff({ base: 'main\n--ext-diff', execRunner: runner })).rejects.toMatchObject({
      exitCode: 2,
    });
  });

  it('preserves added lines starting with ++ and does not treat hunk lines as file headers', () => {
    const diffText = [
      'diff --git a/src/counter.ts b/src/counter.ts',
      '--- a/src/counter.ts',
      '+++ b/src/counter.ts',
      '@@ -1,1 +1,3 @@',
      '--- old comment',
      '+++i;',
      '+++ header-like text',
      '+const done = true;',
    ].join('\n');

    const parsed = parseUnifiedDiff(diffText);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.path).toBe('src/counter.ts');
    expect(parsed[0]?.addedLines).toEqual([
      { line: 1, text: '++i;' },
      { line: 2, text: '++ header-like text' },
      { line: 3, text: 'const done = true;' },
    ]);
  });
});
