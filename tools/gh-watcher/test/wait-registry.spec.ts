import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { run } from '../src/cli/index.js';
import {
  WAIT_LEASE_TTL_MS,
  WAIT_RETENTION_TTL_MS,
  WAIT_STALE_AFTER_MS,
  classifyWaitRecord,
  pruneWaits,
  readWaits,
  startWait,
  toPublicWait,
  waitsDir,
  withWaitSignals,
  type WaitHandle,
  type WaitProcessIdentity,
  type WaitRecord,
} from '../src/index.js';
import { fakeRelay, prStatus, REPO, run as runJson, SHA, snapshot } from './relay-fakes.js';

const execFileAsync = promisify(execFile);

let stateRoot: string;
let previousStateDir: string | undefined;
let previousExitCode: string | number | undefined;
let previousEventsUrl: string | undefined;
let previousRepo: string | undefined;

const HOST_A: WaitProcessIdentity = {
  hostId: 'host-a',
  pidNamespace: 'pid:[4026531836]',
  pid: 4242,
  processStartId: '1000',
};

const HOST_B: WaitProcessIdentity = {
  hostId: 'host-b',
  pidNamespace: 'pid:[4026531836]',
  pid: 4242,
  processStartId: '1000',
};

beforeEach(async () => {
  stateRoot = await mkdtemp(join(tmpdir(), 'gh-watcher-waits-'));
  previousStateDir = process.env['AI_TOOLS_GH_WATCHER_STATE_DIR'];
  previousExitCode = process.exitCode;
  previousEventsUrl = process.env['GH_WATCHER_EVENTS_URL'];
  previousRepo = process.env['GH_REPO'];
  process.env['AI_TOOLS_GH_WATCHER_STATE_DIR'] = stateRoot;
  process.exitCode = undefined;
  delete process.env['GH_WATCHER_EVENTS_URL'];
  delete process.env['GH_REPO'];
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.exitCode = previousExitCode;
  if (previousStateDir === undefined) {
    delete process.env['AI_TOOLS_GH_WATCHER_STATE_DIR'];
  } else {
    process.env['AI_TOOLS_GH_WATCHER_STATE_DIR'] = previousStateDir;
  }
  if (previousEventsUrl === undefined) {
    delete process.env['GH_WATCHER_EVENTS_URL'];
  } else {
    process.env['GH_WATCHER_EVENTS_URL'] = previousEventsUrl;
  }
  if (previousRepo === undefined) {
    delete process.env['GH_REPO'];
  } else {
    process.env['GH_REPO'] = previousRepo;
  }
  await rm(stateRoot, { recursive: true, force: true });
});

describe('wait-registry core', () => {
  it('writes atomic records under <stateDir>/waits and leaves no temp files', async () => {
    let clock = Date.parse('2026-12-28T10:00:00.000Z');
    const handle = await startWait(
      {
        id: 'wait-1',
        mode: 'checks',
        repo: REPO,
        target: { kind: 'pr', number: 17 },
        timeoutMs: 60_000,
      },
      {
        now: () => clock,
        processIdentity: HOST_A,
        autoHeartbeat: false,
      },
    );

    const files = await readdir(waitsDir());
    expect(files).toEqual(['wait-1.json']);

    const active = await readWaits({
      now: () => clock,
      currentIdentity: HOST_A,
      isProcessAlive: () => true,
    });
    expect(active).toHaveLength(1);
    expect(active[0]?.phase).toBe('active');
    expect(active[0]?.record.v).toBe(1);
    expect(active[0]?.record.startedAt).toBe('2026-12-28T10:00:00.000Z');
    expect(active[0]?.record.deadlineAt).toBe('2026-12-28T10:01:00.000Z');
    expect(active[0]?.record.leaseExpiresAt).toBe(
      new Date(clock + WAIT_LEASE_TTL_MS).toISOString(),
    );

    clock += 15_000;
    await handle.heartbeat();
    const afterBeat = await readWaits({
      now: () => clock,
      currentIdentity: HOST_A,
      isProcessAlive: () => true,
    });
    expect(afterBeat[0]?.record.heartbeatAt).toBe('2026-12-28T10:00:15.000Z');
    expect(afterBeat[0]?.record.leaseExpiresAt).toBe(
      new Date(clock + WAIT_LEASE_TTL_MS).toISOString(),
    );

    clock += 5_000;
    await handle.finish('success');
    const afterFinish = await readWaits({
      now: () => clock,
      currentIdentity: HOST_A,
      isProcessAlive: () => true,
    });
    expect(afterFinish[0]?.phase).toBe('finished');
    expect(afterFinish[0]?.record.outcome).toBe('success');
    expect(afterFinish[0]?.record.endedAt).toBe('2026-12-28T10:00:20.000Z');
    expect(await readdir(waitsDir())).toEqual(['wait-1.json']);
  });

  it('ignores .tmp files and corrupt JSON on read', async () => {
    const dir = waitsDir();
    await startWait(
      { id: 'good', mode: 'checks', repo: REPO, target: { kind: 'commit', sha: SHA } },
      { processIdentity: HOST_A, autoHeartbeat: false },
    );
    await writeFile(join(dir, '.partial.tmp'), '{"v":1', 'utf8');
    await writeFile(join(dir, 'corrupt.json'), '{not json', 'utf8');

    const waits = await readWaits({
      currentIdentity: HOST_A,
      isProcessAlive: () => true,
    });
    expect(waits.map((entry) => entry.record.id)).toEqual(['good']);
  });

  it('transitions active -> stale -> unknown and never reports a lost lease as success/finished', async () => {
    const start = Date.parse('2026-12-28T10:00:00.000Z');
    const handle = await startWait(
      { id: 'lease-test', mode: 'checks', repo: REPO, target: { kind: 'pr', number: 9 } },
      { now: () => start, processIdentity: HOST_A, autoHeartbeat: false },
    );
    handle.dispose();

    const [entry] = await readWaits({
      now: () => start,
      currentIdentity: HOST_A,
      isProcessAlive: () => true,
    });
    expect(entry?.phase).toBe('active');

    const record = entry!.record;
    expect(
      classifyWaitRecord(record, {
        now: () => start + WAIT_STALE_AFTER_MS - 1,
        currentIdentity: HOST_A,
        isProcessAlive: () => true,
      }),
    ).toBe('active');

    expect(
      classifyWaitRecord(record, {
        now: () => start + WAIT_STALE_AFTER_MS,
        currentIdentity: HOST_A,
        isProcessAlive: () => true,
      }),
    ).toBe('stale');

    const unknownPhase = classifyWaitRecord(record, {
      now: () => start + WAIT_LEASE_TTL_MS,
      currentIdentity: HOST_A,
      isProcessAlive: () => true,
    });
    expect(unknownPhase).toBe('unknown');
    expect(unknownPhase).not.toBe('finished');
    expect(record.outcome).toBeUndefined();
  });

  it('marks same-host dead PID as unknown while leaving other-host waits to lease expiry', async () => {
    const start = Date.parse('2026-12-28T10:00:00.000Z');
    const handle = await startWait(
      { id: 'pid-test', mode: 'checks', repo: REPO, target: { kind: 'pr', number: 12 } },
      { now: () => start, processIdentity: HOST_A, autoHeartbeat: false },
    );
    handle.dispose();

    const [entry] = await readWaits({
      now: () => start,
      currentIdentity: HOST_A,
      isProcessAlive: (identity, current) =>
        identity.hostId === current.hostId && identity.pidNamespace === current.pidNamespace
          ? false
          : true,
    });
    expect(entry?.phase).toBe('unknown');

    const [otherHost] = await readWaits({
      now: () => start,
      currentIdentity: HOST_B,
      isProcessAlive: (identity, current) =>
        identity.hostId === current.hostId && identity.pidNamespace === current.pidNamespace
          ? false
          : true,
    });
    expect(otherHost?.phase).toBe('active');
  });

  it('prunes expired finished and unknown records while keeping active records', async () => {
    const start = Date.parse('2026-12-28T10:00:00.000Z');
    const finishedOld = await startWait(
      { id: 'finished-old', mode: 'checks', repo: REPO, target: { kind: 'pr', number: 1 } },
      { now: () => start, processIdentity: HOST_A, autoHeartbeat: false, pruneOnStart: false },
    );
    await finishedOld.finish('success');

    const unknownOld = await startWait(
      { id: 'unknown-old', mode: 'checks', repo: REPO, target: { kind: 'pr', number: 2 } },
      { now: () => start, processIdentity: HOST_A, autoHeartbeat: false, pruneOnStart: false },
    );
    unknownOld.dispose();

    const activeNow = start + WAIT_RETENTION_TTL_MS + WAIT_LEASE_TTL_MS + 1_000;
    const activeFresh = await startWait(
      { id: 'active-fresh', mode: 'checks', repo: REPO, target: { kind: 'pr', number: 3 } },
      { now: () => activeNow, processIdentity: HOST_A, autoHeartbeat: false, pruneOnStart: false },
    );
    activeFresh.dispose();

    const removed = await pruneWaits({
      now: () => activeNow,
      currentIdentity: HOST_A,
      isProcessAlive: () => true,
    });
    expect(removed).toBe(2);
    expect(await readdir(waitsDir())).toEqual(['active-fresh.json']);
  });

  it('never exposes process identity, lease internals, hook commands, env vars, error strings, or relay URLs', async () => {
    const handle = await startWait(
      {
        id: 'privacy-test',
        mode: 'pr',
        repo: REPO,
        target: { kind: 'pr', number: 17 },
        kinds: ['review', 'merged'],
        changesOnly: true,
        since: '2026-12-28T09:00:00.000Z',
      },
      { processIdentity: HOST_A, autoHeartbeat: false },
    );
    await handle.finish('matched', { matchedKind: 'changes_requested' });

    const raw = await readFile(join(waitsDir(), 'privacy-test.json'), 'utf8');
    const parsed = JSON.parse(raw) as WaitRecord;
    expect(parsed).not.toHaveProperty('hook');
    expect(parsed).not.toHaveProperty('env');
    expect(parsed).not.toHaveProperty('error');
    expect(parsed).not.toHaveProperty('eventsUrl');
    expect(parsed).not.toHaveProperty('relayUrl');

    const view = toPublicWait(parsed, 'finished');
    expect(view).not.toHaveProperty('process');
    expect(view).not.toHaveProperty('leaseExpiresAt');
    expect(view).not.toHaveProperty('repo');
    expect(view).not.toHaveProperty('target');
    expect(view.matchedKind).toBe('changes_requested');
    expect(view.kinds).toEqual(['review', 'merged']);
  });

  it('skips records with malformed optional fields in readWaits and pruneWaits without crashing', async () => {
    const start = Date.parse('2026-12-28T10:00:00.000Z');
    const dir = waitsDir();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const badRecord = {
      v: 1,
      id: 'bad-optional',
      mode: 'checks',
      repo: REPO,
      target: { kind: 'pr', number: 1 },
      phase: 'finished',
      startedAt: '2026-12-28T10:00:00.000Z',
      heartbeatAt: '2026-12-28T10:00:00.000Z',
      leaseExpiresAt: '2026-12-28T10:00:00.000Z',
      endedAt: { toString: 1, valueOf: 1 },
      outcome: 'success',
      process: HOST_A,
    };
    await writeFile(join(dir, 'bad-optional.json'), JSON.stringify(badRecord), 'utf8');

    const waits = await readWaits({
      now: () => start,
      currentIdentity: HOST_A,
      isProcessAlive: () => true,
    });
    expect(waits).toEqual([]);

    const removed = await pruneWaits({
      now: () => start + WAIT_RETENTION_TTL_MS + 1_000,
      currentIdentity: HOST_A,
      isProcessAlive: () => true,
    });
    expect(removed).toBe(0);
  });

  it('skips symlinks and FIFOs without hanging', async () => {
    const dir = waitsDir();
    const handle = await startWait(
      { id: 'regular', mode: 'checks', repo: REPO, target: { kind: 'pr', number: 5 } },
      { processIdentity: HOST_A, autoHeartbeat: false, pruneOnStart: false },
    );
    handle.dispose();

    const outside = join(stateRoot, 'outside.json');
    await writeFile(
      outside,
      JSON.stringify({
        v: 1,
        id: 'linked',
        mode: 'checks',
        repo: REPO,
        target: { kind: 'pr', number: 6 },
        phase: 'active',
        startedAt: '2026-12-28T10:00:00.000Z',
        heartbeatAt: '2026-12-28T10:00:00.000Z',
        leaseExpiresAt: '2099-12-28T10:00:00.000Z',
        process: HOST_A,
      }),
      'utf8',
    );
    await symlink(outside, join(dir, 'linked.json'));

    try {
      await execFileAsync('mkfifo', [join(dir, 'fifo.json')]);
    } catch {
      // mkfifo may be unavailable on non-POSIX hosts.
    }

    const waits = await readWaits({
      currentIdentity: HOST_A,
      isProcessAlive: () => true,
    });
    expect(waits.map((entry) => entry.record.id)).toEqual(['regular']);
    expect(await pruneWaits({ currentIdentity: HOST_A, isProcessAlive: () => true })).toBe(0);
  });

  it('omits deadlineAt for out-of-range timeoutMs instead of throwing', async () => {
    const start = Date.parse('2026-12-28T10:00:00.000Z');
    const handle = await startWait(
      {
        id: 'huge-timeout',
        mode: 'checks',
        repo: REPO,
        target: { kind: 'pr', number: 19 },
        timeoutMs: 9_999_999_999_999 * 3_600_000,
      },
      { now: () => start, processIdentity: HOST_A, autoHeartbeat: false, pruneOnStart: false },
    );
    handle.dispose();

    const waits = await readWaits({
      now: () => start,
      currentIdentity: HOST_A,
      isProcessAlive: () => true,
    });
    expect(waits).toHaveLength(1);
    expect(waits[0]?.record.deadlineAt).toBeUndefined();
  });

  it('rejects path traversal ids and ignores mismatched filename/id on read', async () => {
    const dir = waitsDir();
    const escaped = await startWait(
      {
        id: '../../escaped',
        mode: 'checks',
        repo: REPO,
        target: { kind: 'pr', number: 20 },
      },
      { processIdentity: HOST_A, autoHeartbeat: false, pruneOnStart: false },
    );
    await escaped.finish('success');
    expect(await readdir(stateRoot)).not.toContain('escaped.json');

    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(dir, 'actual-name.json'),
      JSON.stringify({
        v: 1,
        id: 'different-id',
        mode: 'checks',
        repo: REPO,
        target: { kind: 'pr', number: 21 },
        phase: 'active',
        startedAt: '2026-12-28T10:00:00.000Z',
        heartbeatAt: '2026-12-28T10:00:00.000Z',
        leaseExpiresAt: '2099-12-28T10:00:00.000Z',
        process: HOST_A,
      }),
      'utf8',
    );
    const waits = await readWaits({
      currentIdentity: HOST_A,
      isProcessAlive: () => true,
    });
    expect(waits).toEqual([]);
  });

  it('normalises since to UTC ISO and drops invalid kinds, outcome, and matchedKind in WaitView', () => {
    const base: WaitRecord = {
      v: 1,
      id: 'view-sanitise',
      mode: 'pr',
      repo: REPO,
      target: { kind: 'pr', number: 22 },
      phase: 'finished',
      startedAt: '2026-12-28T10:00:00.000Z',
      heartbeatAt: '2026-12-28T10:00:00.000Z',
      leaseExpiresAt: '2026-12-28T10:00:00.000Z',
      since: '2026-12-28T12:00:00+02:00',
      kinds: ['bogus' as never],
      outcome: 'bogus' as never,
      matchedKind: 'evil_kind',
      process: HOST_A,
    };
    const view = toPublicWait(base, 'finished');
    expect(view.since).toBe('2026-12-28T10:00:00.000Z');
    expect(view.kinds).toBeUndefined();
    expect(view.outcome).toBeUndefined();
    expect(view.matchedKind).toBeUndefined();
  });

  it('caps stalled finish() inside withWaitSignals and still re-raises the signal', async () => {
    const stalledHandle: WaitHandle = {
      id: 'stalled',
      heartbeat: () => Promise.resolve(),
      finish: () => new Promise<void>(() => {}),
      dispose: () => {},
    };
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    let resolveSignal!: (signal: NodeJS.Signals) => void;
    const signalDelivered = new Promise<NodeJS.Signals>((resolve) => {
      resolveSignal = resolve;
    });
    killSpy.mockImplementation((_pid, signal) => {
      resolveSignal(signal as NodeJS.Signals);
      return true;
    });

    const start = Date.now();
    await withWaitSignals(
      stalledHandle,
      async () => {
        process.emit('SIGTERM', 'SIGTERM');
        const delivered = await signalDelivered;
        expect(delivered).toBe('SIGTERM');
      },
      { timeoutMs: 50 },
    );
    expect(Date.now() - start).toBeLessThan(1_000);
  });
});

describe('CLI wait instrumentation', () => {
  it('records gh-watcher wait completion without altering JSON output or exit code', async () => {
    const relay = fakeRelay([snapshot(1, [runJson(1, 'completed', 'success')])]);
    vi.stubGlobal('fetch', relay.fetchFn);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => out.push(line));

    await run([
      'node',
      'gh-watcher',
      'wait',
      '--repo',
      REPO,
      '--commit',
      SHA,
      '--events-url',
      'http://relay.invalid',
      '--json',
    ]);

    expect(process.exitCode).toBe(0);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ state: 'success', source: 'relay' });
    const waits = await readWaits({ isProcessAlive: () => true });
    expect(waits).toHaveLength(1);
    expect(waits[0]?.phase).toBe('finished');
    expect(waits[0]?.record.mode).toBe('checks');
    expect(waits[0]?.record.outcome).toBe('success');
  });

  it('records gh-watcher pr wait completion with matched kind and flags', async () => {
    const relay = fakeRelay([
      prStatus(1, {
        state: 'open',
        latest_review: {
          id: 'r1',
          state: 'CHANGES_REQUESTED',
          submitted_at: '2026-12-28T10:00:00Z',
          user: { login: 'alice' },
        },
      }),
    ]);
    vi.stubGlobal('fetch', relay.fetchFn);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => out.push(line));

    await run([
      'node',
      'gh-watcher',
      'pr',
      'wait',
      '--repo',
      REPO,
      '--pr',
      '7',
      '--on',
      'review',
      '--since',
      '2026-12-28T09:00:00Z',
      '--changes-only',
      '--events-url',
      'http://relay.invalid',
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(out.join('\n'))).toMatchObject({ matched: true });
    const waits = await readWaits({ isProcessAlive: () => true });
    expect(waits).toHaveLength(1);
    expect(waits[0]?.phase).toBe('finished');
    expect(waits[0]?.record.mode).toBe('pr');
    expect(waits[0]?.record.kinds).toEqual(['review']);
    expect(waits[0]?.record.changesOnly).toBe(true);
    expect(waits[0]?.record.since).toBe('2026-12-28T09:00:00Z');
    expect(waits[0]?.record.outcome).toBe('matched');
    expect(waits[0]?.record.matchedKind).toBe('changes_requested');
  });

  it('does NOT create wait records for gh-watcher follow', async () => {
    const relay = fakeRelay([snapshot(1, [runJson(1, 'completed', 'success')])]);
    vi.stubGlobal('fetch', relay.fetchFn);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await run([
      'node',
      'gh-watcher',
      'follow',
      '--repo',
      REPO,
      '--commit',
      SHA,
      '--events-url',
      'http://relay.invalid',
    ]);

    expect(process.exitCode).toBe(0);
    expect(await readWaits()).toEqual([]);
  });

  it('continues wait and pr wait normally when the state directory is not writable', async () => {
    // Point AI_TOOLS_GH_WATCHER_STATE_DIR at a regular file so mkdir(waits/) fails with EEXIST/ENOTDIR.
    const blockerFile = join(stateRoot, 'not-a-directory');
    await writeFile(blockerFile, 'x', 'utf8');
    process.env['AI_TOOLS_GH_WATCHER_STATE_DIR'] = blockerFile;

    const checksRelay = fakeRelay([snapshot(1, [runJson(1, 'completed', 'success')])]);
    vi.stubGlobal('fetch', checksRelay.fetchFn);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const checksOut: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => checksOut.push(line));

    await run([
      'node',
      'gh-watcher',
      'wait',
      '--repo',
      REPO,
      '--commit',
      SHA,
      '--events-url',
      'http://relay.invalid',
      '--json',
    ]);

    expect(process.exitCode).toBe(0);
    expect(JSON.parse(checksOut.join('\n'))).toMatchObject({ state: 'success' });

    process.exitCode = undefined;
    const prRelay = fakeRelay([
      prStatus(1, { state: 'merged', merged_at: '2026-12-28T10:00:00Z' }),
    ]);
    vi.stubGlobal('fetch', prRelay.fetchFn);
    const prOut: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => prOut.push(line));

    await run([
      'node',
      'gh-watcher',
      'pr',
      'wait',
      '--repo',
      REPO,
      '--pr',
      '7',
      '--on',
      'merged',
      '--events-url',
      'http://relay.invalid',
      '--json',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(prOut.join('\n'))).toMatchObject({ matched: true });
  });
});
