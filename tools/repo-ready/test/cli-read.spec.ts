import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NextResult } from '../src/core/next.js';
import { appendEvent } from '../src/core/store.js';
import type { QuestionRecord } from '../src/core/types.js';
import {
  defaultFiles,
  holdLevel,
  LogBuilder,
  makeWorld,
  removeWorlds,
  runCli,
  type CliWorld,
} from './helpers.js';

afterEach(removeWorlds);

const ASK = ['--area', 'a', '--level', 'read', '--type', 'explain', '--file', 'prompt.txt'];

async function worldWithMap(mode: 'learn' | 'interview' | null = 'learn') {
  const world = await makeWorld({
    files: { ...defaultFiles(), 'prompt.txt': 'What does it do?', 'answer.txt': 'It does.' },
  });
  await runCli(['map', 'set', '--file', 'map.json'], world);
  if (mode !== null) await runCli(['session', 'start', '--mode', mode], world);
  return world;
}

async function stateDir(world: CliWorld): Promise<string> {
  return ((await runCli(['status', '--json'], world)).json() as { stateDir: string }).stateDir;
}

async function seed(world: CliWorld, log: LogBuilder): Promise<void> {
  const dir = await stateDir(world);
  for (const event of log.events) await appendEvent(dir, event);
}

describe('read commands', () => {
  it('next returns targets and session progress as JSON', async () => {
    const world = await worldWithMap();
    await runCli(['ask', ...ASK, '--evidence', 'src/a/x.ts:1'], world);
    const r = await runCli(['next', '--count', '2', '--json'], world);
    expect(r.code).toBe(0);
    const result = r.json() as NextResult;
    expect(result.targets).toHaveLength(2);
    expect(result.session).toEqual({ id: 's1', asked: 1, limit: 8, done: false });
    const first = result.targets[0];
    expect(first).toMatchObject({ level: 'read' });
    const only = (await runCli(['next', '--area', 'c', '--json'], world)).json() as NextResult;
    expect(only.targets.map((t) => t.areaId)).toEqual(['c']);
    const dflt = (await runCli(['next', '--json'], world)).json() as NextResult;
    expect(dflt.targets).toHaveLength(3);
  });

  it('next without an open session reports a null session id, and rejects bad input', async () => {
    const world = await worldWithMap(null);
    const r = (await runCli(['next', '--json'], world)).json() as NextResult;
    expect(r.session.id).toBeNull();
    expect((await runCli(['next', '--count', '0'], world)).code).toBe(2);
    expect((await runCli(['next', '--count', '1.5'], world)).code).toBe(2);
    expect((await runCli(['next', '--area', 'nope'], world)).code).toBe(2);
    expect((await runCli(['next'], await makeWorld())).code).toBe(1);
  });

  it('next prints readable text', async () => {
    const world = await worldWithMap();
    const r = await runCli(['next', '--count', '1'], world);
    expect(r.out).toContain('Area a');
    expect(r.out).toContain('Session s1: 0 of 8');
  });

  it('levels prints every label and the stale mark', async () => {
    const world = await worldWithMap();
    const log = new LogBuilder();
    holdLevel(log, 'a', 'maintain');
    holdLevel(log, 'b', 'read');
    log.raise('a');
    await seed(world, log);
    const r = await runCli(['levels'], world);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Ready to be interviewed on it');
    expect(r.out).toContain('stale (was maintain: Ready to work on it)');
    expect(r.out).toContain('untested');
    expect(r.out).toContain('Verdict:');
    const json = (await runCli(['levels', '--json'], world)).json() as {
      areas: { id: string; stale: boolean }[];
      verdict: { label: string };
    };
    expect(json.areas.find((a) => a.id === 'a')?.stale).toBe(true);
    expect(json.verdict.label).toBeTruthy();
  });

  it('history filters by area and session and exits 1 when empty', async () => {
    const world = await worldWithMap();
    expect((await runCli(['history'], world)).code).toBe(1);
    await runCli(['ask', ...ASK, '--evidence', 'src/a/x.ts:1'], world);
    await runCli(
      ['ask', ...ASK.map((v) => (v === 'a' ? 'b' : v)), '--evidence', 'src/b/x.ts:1'],
      world,
    );
    await runCli(['session', 'start', '--mode', 'learn'], world);
    await runCli(['ask', ...ASK, '--evidence', 'src/a/x.ts:1'], world);
    const all = (await runCli(['history', '--json'], world)).json() as (QuestionRecord & {
      retired: boolean;
    })[];
    expect(all.map((q) => q.id)).toEqual(['q3', 'q2', 'q1']);
    expect(all.every((q) => q.retired === false)).toBe(true);
    const ids = async (args: string[]) =>
      ((await runCli(['history', '--json', ...args], world)).json() as { id: string }[]).map(
        (q) => q.id,
      );
    expect(await ids(['--area', 'a'])).toEqual(['q3', 'q1']);
    expect(await ids(['--session', 's1'])).toEqual(['q2', 'q1']);
    expect(await ids(['--area', 'a', '--session', 's1'])).toEqual(['q1']);
    expect(await ids(['--limit', '1'])).toEqual(['q3']);
    expect((await runCli(['history', '--area', 'c'], world)).code).toBe(1);
    expect((await runCli(['history', '--area', 'zzz'], world)).code).toBe(2);
    expect((await runCli(['history', '--session', 's9'], world)).code).toBe(2);
    expect((await runCli(['history', '--limit', '0'], world)).code).toBe(2);
    expect((await runCli(['history', '--limit', 'x'], world)).code).toBe(2);
    const text = await runCli(['history'], world);
    expect(text.out).toContain('q3');
    expect(text.out).toContain('open');
  });

  it('history marks a retired area', async () => {
    const world = await worldWithMap();
    const log = new LogBuilder();
    log.session();
    log.q('gone', 'read', 4);
    await seed(world, log);
    const all = (await runCli(['history', '--json'], world)).json() as {
      areaId: string;
      retired: boolean;
    }[];
    expect(all[0]).toMatchObject({ areaId: 'gone', retired: true });
    expect((await runCli(['history', '--area', 'gone'], world)).out).toContain('retired');
  });

  it('export prints repo, map and events; reset needs --yes and then status exits 1', async () => {
    const world = await worldWithMap();
    await runCli(['ask', ...ASK, '--evidence', 'src/a/x.ts:1'], world);
    const exported = (await runCli(['export'], world)).json() as {
      repo: { key: string };
      map: { areas: unknown[] };
      events: { type: string }[];
    };
    expect(exported.repo.key).toBe('github.com/octo-org/hello-world');
    expect(exported.map.areas).toHaveLength(3);
    expect(exported.events.map((e) => e.type)).toEqual(['map_set', 'session_start', 'ask']);

    const refused = await runCli(['reset'], world);
    expect(refused.code).toBe(2);
    expect((await runCli(['status'], world)).code).toBe(0);
    expect((await runCli(['map', 'show'], world)).code).toBe(0);

    const done = await runCli(['reset', '--yes', '--json'], world);
    expect(done.json()).toEqual({ removed: true });
    expect((await runCli(['status'], world)).code).toBe(1);
    expect((await runCli(['reset', '--yes', '--json'], world)).json()).toEqual({ removed: false });
  });

  it('reset removes only this repository state folder', async () => {
    const world = await worldWithMap();
    const dir = await stateDir(world);
    const other = join(dir, '..', 'other-repo');
    const { mkdir, writeFile, stat } = await import('node:fs/promises');
    await mkdir(other, { recursive: true });
    await writeFile(join(other, 'events.jsonl'), '');
    await runCli(['reset', '--yes'], world);
    await expect(stat(other)).resolves.toBeTruthy();
    await expect(readFile(join(dir, 'map.json'), 'utf8')).rejects.toThrow();
  });

  it('export accepts --json as a no-op', async () => {
    const world = await worldWithMap();
    const plain = (await runCli(['export'], world)).out;
    const withFlag = await runCli(['export', '--json'], world);
    expect(withFlag.code).toBe(0);
    expect(withFlag.out).toBe(plain);
  });

  it('chart returns JSON data, text and html, and rejects unknown input', async () => {
    const world = await worldWithMap(null);
    const json = (await runCli(['chart', 'levels', '--format', 'json'], world)).json() as {
      kind: string;
      areas: unknown[];
    };
    expect(json.kind).toBe('levels');
    expect(json.areas).toHaveLength(3);
    const text = await runCli(['chart', 'accuracy'], world);
    expect(text.code).toBe(0);
    expect(text.out).toContain('No sessions yet.');
    const html = await runCli(['chart', 'types', '--format', 'html'], world);
    expect(html.out.startsWith('<!doctype html>')).toBe(true);
    expect(html.out.match(/<section/g)).toHaveLength(1);
    expect((await runCli(['chart', 'nope'], world)).code).toBe(2);
    expect((await runCli(['chart', 'levels', '--format', 'pdf'], world)).code).toBe(2);
    expect((await runCli(['chart', 'levels'], await makeWorld())).code).toBe(1);
    expect((await runCli(['report'], await makeWorld())).code).toBe(1);
  });

  it('report prints five text charts separated by blank lines', async () => {
    const world = await worldWithMap();
    const r = await runCli(['report', '--format', 'text'], world);
    expect(r.code).toBe(0);
    expect(r.out.split('\n\n').length).toBeGreaterThanOrEqual(5);
    expect(r.out).toContain('Levels');
    expect(r.out).toContain('Timeline');
    expect((await runCli(['report', '--format', 'json'], world)).code).toBe(2);
  });

  it('report --out writes a self-contained html file and prints its path', async () => {
    const world = await worldWithMap();
    const path = join(tmpdir(), 'repo-ready-example', 'report.html');
    const r = await runCli(['report', '--format', 'html', '--out', path], world);
    expect(r.code).toBe(0);
    expect(r.out).toContain(path);
    expect(world.written?.[path]?.startsWith('<!doctype html>')).toBe(true);
    const text = await runCli(['report', '--out', path, '--format', 'text'], world);
    expect(text.code).toBe(0);
    expect(world.written?.[path]).toContain('Levels');
  });

  it('report --out inside the studied repository is refused and writes nothing', async () => {
    const world = await worldWithMap();
    for (const out of ['/w/report.html', '/w/docs/../report.html', '/w']) {
      const r = await runCli(['report', '--format', 'html', '--out', out], world);
      expect(r.code).toBe(2);
      expect(r.error?.message).toContain('must not be written into the studied repository');
    }
    expect(Object.keys(world.written ?? {})).toEqual([]);
  });

  it('report --out treats a name starting with two dots inside the root as inside', async () => {
    const world = await worldWithMap();
    const r = await runCli(['report', '--format', 'html', '--out', '/w/..report.html'], world);
    expect(r.code).toBe(2);
    expect(r.error?.message).toContain('must not be written into the studied repository');
    expect(Object.keys(world.written ?? {})).toEqual([]);
    const ok = await runCli(['report', '--out', '/elsewhere/..report.html'], world);
    expect(ok.code).toBe(0);
    expect(Object.keys(world.written ?? {})).toEqual(['/elsewhere/..report.html']);
  });

  it('report --out refuses an outward symlink inside the repo and leaves its target intact', async () => {
    const base = await mkdtemp(join(tmpdir(), 'repo-ready-outward-'));
    try {
      const repoDir = join(base, 'repo');
      const victim = join(base, 'victim.txt');
      const link = join(repoDir, 'report.html');
      await mkdir(repoDir, { recursive: true });
      await writeFile(victim, 'original', 'utf8');
      await symlink(join('..', 'victim.txt'), link);
      const world = await worldWithMap();
      world.git.state.toplevel = repoDir;
      const r = await runCli(['report', '--format', 'html', '--out', link], world);
      expect(r.code).toBe(2);
      expect(r.error?.message).toContain('must not be written into the studied repository');
      expect(await readFile(victim, 'utf8')).toBe('original');
      expect(Object.keys(world.written ?? {})).toEqual([]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('report --out refuses a dangling symlink pointing inside the repo', async () => {
    const base = await mkdtemp(join(tmpdir(), 'repo-ready-dangling-'));
    try {
      const repoDir = join(base, 'repo');
      const outDir = join(base, 'out');
      const leaked = join(repoDir, 'leaked.html');
      const link = join(outDir, 'r.html');
      await mkdir(repoDir, { recursive: true });
      await mkdir(outDir, { recursive: true });
      await symlink(leaked, link);
      const world = await worldWithMap();
      world.git.state.toplevel = repoDir;
      const r = await runCli(['report', '--format', 'html', '--out', link], world);
      expect(r.code).toBe(2);
      expect(r.error?.message).toContain('must not be written into the studied repository');
      await expect(readFile(leaked, 'utf8')).rejects.toThrow();
      expect(Object.keys(world.written ?? {})).toEqual([]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('report --out refuses a dangling symlink loop', async () => {
    const base = await mkdtemp(join(tmpdir(), 'repo-ready-loop-'));
    try {
      const repoDir = join(base, 'repo');
      const a = join(base, 'a.html');
      const b = join(base, 'b.html');
      await mkdir(repoDir, { recursive: true });
      await symlink(b, a);
      await symlink(a, b);
      const world = await worldWithMap();
      world.git.state.toplevel = repoDir;
      const r = await runCli(['report', '--format', 'html', '--out', a], world);
      expect(r.code).toBe(2);
      expect(r.error?.message).toMatch(/too many (symbolic links|symlink levels)/i);
      expect(Object.keys(world.written ?? {})).toEqual([]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('defaultDeps.writeText replaces a leaf symlink instead of following it', async () => {
    const { lstat } = await import('node:fs/promises');
    const { defaultDeps } = await import('../src/core/deps.js');
    const base = await mkdtemp(join(tmpdir(), 'repo-ready-toctou-'));
    try {
      const target = join(base, 'target.txt');
      const link = join(base, 'report.html');
      await writeFile(target, 'untouched', 'utf8');
      await symlink(target, link);
      await defaultDeps().writeText(link, 'new-report');
      expect(await readFile(target, 'utf8')).toBe('untouched');
      expect(await readFile(link, 'utf8')).toBe('new-report');
      expect((await lstat(link)).isSymbolicLink()).toBe(false);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('defaultDeps.writeText preserves 0600 permissions when overwriting a regular file', async () => {
    const { chmod, lstat } = await import('node:fs/promises');
    const { defaultDeps } = await import('../src/core/deps.js');
    const base = await mkdtemp(join(tmpdir(), 'repo-ready-mode-'));
    try {
      const report = join(base, 'report.html');
      await writeFile(report, 'old-report', { encoding: 'utf8', mode: 0o600 });
      await chmod(report, 0o600);
      await defaultDeps().writeText(report, 'new-report');
      expect(await readFile(report, 'utf8')).toBe('new-report');
      expect((await lstat(report)).mode & 0o777).toBe(0o600);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('defaultDeps.writeText refuses a non-regular file without replacing it', async () => {
    const { lstat } = await import('node:fs/promises');
    const { defaultDeps } = await import('../src/core/deps.js');
    const base = await mkdtemp(join(tmpdir(), 'repo-ready-special-'));
    try {
      const dir = join(base, 'report-dir');
      await mkdir(dir);
      await expect(defaultDeps().writeText(dir, 'new-report')).rejects.toThrow(/non-regular file/i);
      expect((await lstat(dir)).isDirectory()).toBe(true);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('report --json returns all five charts in order, or writes them with --out', async () => {
    const world = await worldWithMap();
    const r = await runCli(['report', '--json'], world);
    expect(r.code).toBe(0);
    const json = r.json() as { charts: { kind: string }[] };
    expect(json.charts.map((c) => c.kind)).toEqual([
      'levels',
      'accuracy',
      'speed',
      'types',
      'timeline',
    ]);
    expect((await runCli(['report', '--format', 'json'], world)).code).toBe(2);
    await runCli(['report', '--json', '--out', '/elsewhere/r.json'], world);
    const written = JSON.parse(world.written?.['/elsewhere/r.json'] ?? '') as { charts: unknown[] };
    expect(written.charts).toHaveLength(5);
  });
});
