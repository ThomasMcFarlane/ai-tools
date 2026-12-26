import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { run } from '../src/cli/index.js';
import { fakeRelay, REPO, run as fakeRun, snapshot } from './relay-fakes.js';

let stateRoot: string;
let previousStateDir: string | undefined;
let previousRepo: string | undefined;
let previousExitCode: string | number | undefined;

beforeEach(async () => {
  stateRoot = await mkdtemp(join(tmpdir(), 'gh-watcher-cli-status-'));
  previousStateDir = process.env['AI_TOOLS_GH_WATCHER_STATE_DIR'];
  process.env['AI_TOOLS_GH_WATCHER_STATE_DIR'] = stateRoot;
  previousRepo = process.env['GH_REPO'];
  delete process.env['GH_REPO'];
  previousExitCode = process.exitCode;
  process.exitCode = undefined;
});

afterEach(async () => {
  if (previousStateDir === undefined) {
    delete process.env['AI_TOOLS_GH_WATCHER_STATE_DIR'];
  } else {
    process.env['AI_TOOLS_GH_WATCHER_STATE_DIR'] = previousStateDir;
  }
  if (previousRepo === undefined) {
    delete process.env['GH_REPO'];
  } else {
    process.env['GH_REPO'] = previousRepo;
  }
  process.exitCode = previousExitCode;
  await rm(stateRoot, { recursive: true, force: true });
});

describe('status pre-flight validation', () => {
  it('errors before any gh call with no target and no GH_REPO', async () => {
    await expect(run(['node', 'gh-watcher', 'status'])).rejects.toThrow(/no repository specified/);
  });

  it('errors when no target flag is given', async () => {
    await expect(
      run(['node', 'gh-watcher', 'status', '--repo', 'octo-org/hello-world']),
    ).rejects.toThrow(/no target option given/);
    expect(process.exitCode).toBe(2);
  });

  it('errors when multiple target flags are given', async () => {
    await expect(
      run([
        'node',
        'gh-watcher',
        'status',
        '--repo',
        'octo-org/hello-world',
        '--branch',
        'main',
        '--pr',
        '1',
      ]),
    ).rejects.toThrow(/multiple target options given/);
    expect(process.exitCode).toBe(2);
  });

  it('rejects a bad commit sha before any gh call', async () => {
    await expect(
      run(['node', 'gh-watcher', 'status', '--repo', 'octo-org/hello-world', '--commit', 'nope']),
    ).rejects.toThrow(/invalid commit/);
    expect(process.exitCode).toBe(2);
  });

  it('rejects a non-positive run id before any gh call', async () => {
    await expect(
      run(['node', 'gh-watcher', 'status', '--repo', 'octo-org/hello-world', '--run', '0']),
    ).rejects.toThrow(/invalid --run/);
  });
});

describe('wait pre-flight validation', () => {
  it('errors with no repo and no GH_REPO', async () => {
    const out: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: string) => out.push(line));
    await run(['node', 'gh-watcher', 'wait', '--branch', 'main', '--json']);
    log.mockRestore();
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(out.join(''))).toMatchObject({
      error: 'bad_arguments',
      message: expect.stringMatching(/no repository specified/),
    });
  });
});

describe('status and wait --run CLI output', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const mixedSnapshot = snapshot(
    1,
    [
      fakeRun(45865331004, 'completed', 'success', { name: 'CI' }),
      fakeRun(45865331092, 'completed', 'failure', {
        name: 'Release',
        jobs: [
          {
            id: 7,
            name: 'publish',
            status: 'completed',
            conclusion: 'failure',
            steps: [{ number: 1, name: 'Deploy', status: 'completed', conclusion: 'failure' }],
          },
        ],
      }),
    ],
    {
      statuses: [
        {
          id: 9,
          context: 'external',
          state: 'failure',
          target_url: 'https://example.com/s/9',
          updated_at: '2026-01-01T00:01:00Z',
        },
      ],
    },
  );

  it('status --run --json returns only the named run and exits 0', async () => {
    const relay = fakeRelay([mixedSnapshot]);
    vi.stubGlobal('fetch', relay.fetchFn);
    const out: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: string) => out.push(line));
    await run([
      'node',
      'gh-watcher',
      'status',
      '--repo',
      REPO,
      '--run',
      '45865331004',
      '--events-url',
      'http://relay.invalid',
      '--json',
    ]);
    log.mockRestore();
    expect(process.exitCode ?? 0).toBe(0);
    const parsed = JSON.parse(out.join('')) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      target: { kind: 'run', runId: 45865331004 },
      state: 'success',
      checks: [],
      failedRuns: [],
      failedSteps: [],
      failedChecks: [],
    });
    expect((parsed['runs'] as { databaseId: number }[]).map((r) => r.databaseId)).toEqual([
      45865331004,
    ]);
  });

  it('wait --run --json returns only the named run and exits 0 despite a failed sibling run', async () => {
    const relay = fakeRelay([mixedSnapshot]);
    vi.stubGlobal('fetch', relay.fetchFn);
    const out: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: string) => out.push(line));
    await run([
      'node',
      'gh-watcher',
      'wait',
      '--repo',
      REPO,
      '--run',
      '45865331004',
      '--events-url',
      'http://relay.invalid',
      '--json',
    ]);
    log.mockRestore();
    expect(process.exitCode).toBe(0);
    const parsed = JSON.parse(out.join('')) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      state: 'success',
      runsCount: 1,
      checksCount: 0,
    });
    expect((parsed['runs'] as { databaseId: number }[]).map((r) => r.databaseId)).toEqual([
      45865331004,
    ]);
    expect(parsed['failedSteps']).toBeUndefined();
    expect(parsed['failedRuns']).toBeUndefined();
    expect(parsed['failedChecks']).toBeUndefined();
  });

  it('wait --run --json exits 1 with only the named run failedSteps when the named run fails', async () => {
    const relay = fakeRelay([mixedSnapshot]);
    vi.stubGlobal('fetch', relay.fetchFn);
    const out: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: string) => out.push(line));
    await run([
      'node',
      'gh-watcher',
      'wait',
      '--repo',
      REPO,
      '--run',
      '45865331092',
      '--events-url',
      'http://relay.invalid',
      '--json',
    ]);
    log.mockRestore();
    expect(process.exitCode).toBe(1);
    const parsed = JSON.parse(out.join('')) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      state: 'failure',
      runsCount: 1,
      checksCount: 0,
      failedSteps: [
        {
          runId: 45865331092,
          workflowName: 'Release',
          jobName: 'publish',
          stepName: 'Deploy',
          stepNumber: 1,
        },
      ],
      failedChecks: [],
    });
    expect((parsed['runs'] as { databaseId: number }[]).map((r) => r.databaseId)).toEqual([
      45865331092,
    ]);
  });
});
