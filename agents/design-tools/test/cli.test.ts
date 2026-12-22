import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EvidenceEnvelopeSchema } from '@ai-tools/agent-kit';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/cli/index.js';
import type { PageInspector } from '../src/core/viewport.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('design-tools CLI', () => {
  it('runs contrast --json and returns exit codes 0, 1, and 2', async () => {
    const out0: string[] = [];
    const code0 = await run(['node', 'design-tools', 'contrast', '#000000', '#ffffff', '--json'], {
      print: (line) => out0.push(line),
      printErr: () => undefined,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(code0).toBe(0);
    const env0 = EvidenceEnvelopeSchema.parse(JSON.parse(out0.join('\n')));
    expect(env0.status).toBe('pass');

    const out1: string[] = [];
    const code1 = await run(['node', 'design-tools', 'contrast', '#aaaaaa', '#ffffff', '--json'], {
      print: (line) => out1.push(line),
      printErr: () => undefined,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(code1).toBe(1);
    const env1 = EvidenceEnvelopeSchema.parse(JSON.parse(out1.join('\n')));
    expect(env1.status).toBe('fail');

    const out2: string[] = [];
    const code2 = await run(['node', 'design-tools', 'contrast', 'bogus', '#ffffff', '--json'], {
      print: (line) => out2.push(line),
      printErr: () => undefined,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(code2).toBe(2);
    const env2 = EvidenceEnvelopeSchema.parse(JSON.parse(out2.join('\n')));
    expect(env2.status).toBe('error');
  });

  it('runs audit on local fixtures and URL with redaction enabled', async () => {
    const outLocal: string[] = [];
    const codeLocal = await run(
      ['node', 'design-tools', 'audit', resolve('test/fixtures/good'), '--json'],
      {
        print: (line) => outLocal.push(line),
        printErr: () => undefined,
        now: () => new Date('2026-01-01T00:00:00.000Z'),
      },
    );
    expect(codeLocal).toBe(0);
    expect(EvidenceEnvelopeSchema.parse(JSON.parse(outLocal.join('\n'))).status).toBe('pass');

    const inspector: PageInspector = {
      async inspect(url, viewport) {
        return {
          url,
          viewport,
          innerWidth: viewport.width,
          scrollWidth: viewport.width,
          overflowElements: [],
          touchTargets: [],
          focusableElements: [],
          contrastSamples: [],
        };
      },
    };
    const outUrl: string[] = [];
    const codeUrl = await run(
      [
        'node',
        'design-tools',
        'viewport',
        'https://example.com/?token=ghp_1234567890abcdefghijklmnopqrstuvwxyz1234',
        '--viewports',
        '375x812',
        '--json',
      ],
      {
        print: (line) => outUrl.push(line),
        printErr: () => undefined,
        now: () => new Date('2026-01-01T00:00:00.000Z'),
        inspectorFactory: () => inspector,
      },
    );
    expect(codeUrl).toBe(0);
    const parsed = EvidenceEnvelopeSchema.parse(JSON.parse(outUrl.join('\n')));
    expect(parsed.target).not.toContain('ghp_1234567890abcdefghijklmnopqrstuvwxyz1234');
  });

  it('adds and lists learnings using AI_TOOLS_DESIGN_TOOLS_STATE_DIR', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'design-tools-state-'));
    const memoryDir = mkdtempSync(join(tmpdir(), 'design-tools-mem-'));
    tempDirs.push(stateDir, memoryDir);
    const env: NodeJS.ProcessEnv = {
      AI_TOOLS_DESIGN_TOOLS_STATE_DIR: stateDir,
      AGENTS_MEMORY_DIR: memoryDir,
    };

    const addOut: string[] = [];
    const addCode = await run(
      [
        'node',
        'design-tools',
        'learnings',
        'add',
        '--kind',
        'note',
        '--key',
        'header-height',
        '--value',
        '64px',
        '--site',
        'example.com',
        '--json',
      ],
      {
        env,
        print: (line) => addOut.push(line),
        printErr: () => undefined,
        now: () => new Date('2026-01-01T00:00:00.000Z'),
      },
    );
    expect(addCode).toBe(0);
    expect(JSON.parse(addOut.join('\n')).key).toBe('header-height');

    const listOut: string[] = [];
    const listCode = await run(['node', 'design-tools', 'learnings', 'list', '--json'], {
      env,
      print: (line) => listOut.push(line),
      printErr: () => undefined,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(listCode).toBe(0);
    const listed = JSON.parse(listOut.join('\n')) as Array<{ key: string; value: unknown }>;
    expect(listed).toHaveLength(1);
    expect(listed[0]?.key).toBe('header-height');
    expect(listed[0]?.value).toBe('64px');
  });
});
