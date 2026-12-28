import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  DashboardStream,
  makeRowKey,
  sanitizeExternalUrl,
  toCiWatchCard,
  type DashboardRelayClient,
} from '../src/core/dashboard.js';
import type { PrStatusResponse, StatusResponse } from '../src/core/relay.js';
import type { DashboardMessage, GhWatcherState, GhWatchSpec } from '../src/core/types.js';
import type { ClassifiedWait } from '../src/core/wait-registry.js';

const NOW_ISO = '2026-12-28T10:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

function makeWatch(overrides: Partial<GhWatchSpec> = {}): GhWatchSpec {
  return {
    name: 'ci-pr-17',
    repo: 'octo-org/hello-world',
    target: { kind: 'pr', number: 17 },
    triggers: { failure: true, success: true },
    hook: { kind: 'exec', command: 'echo secret-hook-command' },
    intervalSeconds: 30,
    createdAt: '2026-12-28T09:00:00.000Z',
    ...overrides,
  };
}

function makeClassifiedWait(
  overrides: Partial<ClassifiedWait['record']> = {},
  phase: ClassifiedWait['phase'] = 'active',
): ClassifiedWait {
  return {
    phase,
    record: {
      v: 1,
      id: 'wait-1',
      mode: 'checks',
      repo: 'octo-org/hello-world',
      target: { kind: 'pr', number: 17 },
      phase: phase === 'finished' ? 'finished' : 'active',
      startedAt: '2026-12-28T09:50:00.000Z',
      heartbeatAt: '2026-12-28T09:59:55.000Z',
      leaseExpiresAt: '2026-12-28T10:00:40.000Z',
      process: { hostId: 'secret-host.internal', pid: 42424, processStartId: '99999' },
      ...overrides,
    },
  };
}

function makePrResponse(overrides: Partial<PrStatusResponse> = {}): PrStatusResponse {
  return {
    rev: 1,
    changed: true,
    owner_mode: 'app',
    source: 'webhook',
    fetched_at: '2026-12-28T09:59:00.000Z',
    stale: false,
    error: null,
    pr: 17,
    state: 'open',
    draft: false,
    title: 'Add retry logic',
    url: 'https://github.com/octo-org/hello-world/pull/17',
    head_sha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
    head_ref: 'feat/retry',
    review_decision: 'APPROVED',
    comments: [],
    reviews: [
      {
        id: 'r1',
        author: 'alice',
        state: 'APPROVED',
        at: '2026-12-28T09:55:00.000Z',
        url: 'https://github.com/octo-org/hello-world/pull/17#pullrequestreview-1',
      },
      {
        id: 'r2',
        author: 'bob',
        state: 'COMMENTED',
        at: '2026-12-28T09:56:00.000Z',
        url: 'javascript:alert(1)',
      },
    ],
    review_comments: [],
    truncated: false,
    ...overrides,
  };
}

function makeStatusResponse(overrides: Partial<StatusResponse> = {}): StatusResponse {
  return {
    rev: 1,
    changed: true,
    owner_mode: 'app',
    source: 'webhook',
    fetched_at: '2026-12-28T09:59:30.000Z',
    stale: false,
    error: null,
    sha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
    runs: [
      {
        id: 101,
        name: 'CI',
        status: 'completed',
        conclusion: 'success',
        html_url: 'https://github.com/octo-org/hello-world/actions/runs/101',
        created_at: '2026-12-28T09:40:00.000Z',
      },
      {
        id: 102,
        name: 'Docs',
        status: 'completed',
        conclusion: 'skipped',
        html_url: 'http://insecure.example.com/run/102',
        created_at: '2026-12-28T09:41:00.000Z',
      },
      {
        id: 103,
        name: 'Advisory',
        status: 'completed',
        conclusion: 'neutral',
        html_url: 'https://github.com/octo-org/hello-world/actions/runs/103',
        created_at: '2026-12-28T09:42:00.000Z',
      },
    ],
    check_runs: [],
    statuses: [],
    ...overrides,
  };
}

function makeStaticRelay(status: StatusResponse, pr: PrStatusResponse): DashboardRelayClient {
  return {
    status: vi.fn(async () => status),
    prStatus: vi.fn(async () => pr),
  };
}

describe('sanitizeExternalUrl', () => {
  it('allows only https://github.com/ URLs without credentials and rejects all others', () => {
    expect(sanitizeExternalUrl('https://github.com/octo-org/hello-world/pull/1')).toBe(
      'https://github.com/octo-org/hello-world/pull/1',
    );
    expect(sanitizeExternalUrl('https://GITHUB.COM/octo-org/hello-world/pull/17')).toBe(
      'https://github.com/octo-org/hello-world/pull/17',
    );
    expect(sanitizeExternalUrl('https://jenkins.corp.internal/job/42')).toBeUndefined();
    expect(
      sanitizeExternalUrl('https://user:pass@github.com/octo-org/hello-world/pull/1'),
    ).toBeUndefined();
    expect(
      sanitizeExternalUrl('https://user@github.com/octo-org/hello-world/pull/1'),
    ).toBeUndefined();
    expect(sanitizeExternalUrl('http://github.com/octo-org/hello-world/pull/1')).toBeUndefined();
    expect(sanitizeExternalUrl('http://example.com/run/1')).toBeUndefined();
    expect(sanitizeExternalUrl('javascript:alert(1)')).toBeUndefined();
    expect(sanitizeExternalUrl('data:text/html,<script>x</script>')).toBeUndefined();
    expect(sanitizeExternalUrl('not-a-url')).toBeUndefined();
    expect(sanitizeExternalUrl(undefined)).toBeUndefined();
  });
});

describe('DashboardStream', () => {
  it('merges saved watches and waits, strips private fields, sanitises URLs, and never derives mergeable', async () => {
    const state: GhWatcherState = { watchers: [makeWatch()], lastFired: {} };
    const waits: ClassifiedWait[] = [
      makeClassifiedWait({ id: 'w-active' }, 'active'),
      makeClassifiedWait({ id: 'w-stale', heartbeatAt: '2026-12-28T09:50:00.000Z' }, 'stale'),
    ];
    const stream = new DashboardStream({
      eventsUrl: 'http://relay.internal:9999',
      generation: 'gen-1',
      now: () => NOW_MS,
      stateDir: '/virtual/state',
      waitsDir: '/virtual/state/waits',
      loadState: async () => state,
      readWaits: async () => waits,
      watchDir: () => ({ close: () => {} }),
      createRelay: () => makeStaticRelay(makeStatusResponse(), makePrResponse()),
    });

    const snapshot = await stream.readOnce();
    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.type).toBe('snapshot');
    expect(snapshot.generation).toBe('gen-1');
    expect(snapshot.sequence).toBe(1);
    expect(snapshot.rows).toHaveLength(1);

    const row = snapshot.rows[0]!;
    expect(row.rowKey).toBe('octo-org/hello-world#pr:17');
    expect(row.target.saved).toBe(true);
    expect(row.target.watchNames).toEqual(['ci-pr-17']);
    expect(row.github.lifecycle).toBe('open');
    expect(row.github.reviewDecision).toBe('approved');
    // Passing CI + APPROVED must NEVER yield mergeable without explicit relay field.
    expect(row.github.mergeState).toBe('unknown');
    expect(row.github.checks.state).toBe('passing');
    expect(row.github.checks.verifiedSha).toBe('aaaa1111bbbb2222cccc3333dddd4444eeee5555');
    // Skipped and neutral are counted separately from passed.
    expect(row.github.checks.counts).toEqual({
      failed: 0,
      pending: 0,
      passed: 1,
      skipped: 1,
      neutral: 1,
    });
    // Non-https URLs must be stripped.
    expect(row.github.pr?.reviews[1]?.url).toBeUndefined();
    const docsItem = row.github.checks.items.find((item) => item.name === 'Docs');
    expect(docsItem?.url).toBeUndefined();

    // Wait lane phase priority: active > stale > unknown > finished > idle.
    expect(row.wait.phase).toBe('active');
    expect(row.wait.activeCount).toBe(1);
    expect(row.wait.items).toHaveLength(2);

    // Privacy invariant: no hook command, host ID, PID, or internal relay URL anywhere.
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('secret-hook-command');
    expect(serialized).not.toContain('secret-host.internal');
    expect(serialized).not.toContain('42424');
    expect(serialized).not.toContain('relay.internal');
  });

  it('marks checks unverified and clears counts when status sha does not match PR headSha', async () => {
    const stream = new DashboardStream({
      eventsUrl: 'https://relay.example.com',
      now: () => NOW_MS,
      loadState: async () => ({ watchers: [makeWatch()], lastFired: {} }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
      createRelay: () =>
        makeStaticRelay(
          makeStatusResponse({ sha: 'deadbeef00001111222233334444555566667777' }),
          makePrResponse({ head_sha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555' }),
        ),
    });

    const snapshot = await stream.readOnce();
    const checks = snapshot.rows[0]!.github.checks;
    expect(checks.state).toBe('unverified');
    expect(checks.verifiedSha).toBeUndefined();
    expect(checks.counts).toEqual({ failed: 0, pending: 0, passed: 0, skipped: 0, neutral: 0 });
    expect(checks.items).toEqual([]);
  });

  it('uses explicit relay mergeable/merge_state_status when supplied and merged for merged PRs', async () => {
    const stream = new DashboardStream({
      eventsUrl: 'https://relay.example.com',
      now: () => NOW_MS,
      loadState: async () => ({
        watchers: [
          makeWatch({ name: 'w1', target: { kind: 'pr', number: 1 } }),
          makeWatch({ name: 'w2', target: { kind: 'pr', number: 2 } }),
          makeWatch({ name: 'w3', target: { kind: 'pr', number: 3 } }),
        ],
        lastFired: {},
      }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
      createRelay: () => ({
        status: async () => makeStatusResponse(),
        prStatus: async (_repo, pr) => {
          const num = 'number' in pr ? pr.number : 0;
          if (num === 1) {
            return makePrResponse({ pr: 1, mergeable: 'MERGEABLE', merge_state_status: 'CLEAN' });
          }
          if (num === 2) {
            return makePrResponse({ pr: 2, mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' });
          }
          return makePrResponse({
            pr: 3,
            state: 'merged',
            merged_at: '2026-12-28T09:50:00.000Z',
            merged_by: 'alice',
            merge_commit_sha: '9999888877776666555544443333222211110000',
          });
        },
      }),
    });

    const snapshot = await stream.readOnce();
    const byNum = new Map(snapshot.rows.map((r) => [r.target.ref, r]));
    expect(byNum.get('1')?.github.mergeState).toBe('mergeable');
    expect(byNum.get('2')?.github.mergeState).toBe('conflicting');
    expect(byNum.get('3')?.github.mergeState).toBe('merged');
    expect(byNum.get('3')?.github.lifecycle).toBe('merged');
  });

  it('watches directories before initial scan, keeps saved rows, and removes unsaved rows when waits end', async () => {
    const events: string[] = [];
    let currentState: GhWatcherState = { watchers: [makeWatch()], lastFired: {} };
    let currentWaits: ClassifiedWait[] = [
      makeClassifiedWait(
        {
          id: 'unsaved-wait',
          target: { kind: 'commit', sha: '1111222233334444555566667777888899990000' },
        },
        'active',
      ),
    ];
    const messages: DashboardMessage[] = [];
    const stream = new DashboardStream({
      generation: 'gen-seq',
      now: () => NOW_MS,
      reconcileIntervalMs: 0,
      debounceMs: 0,
      stateDir: '/virtual/state',
      waitsDir: '/virtual/state/waits',
      loadState: async () => {
        events.push('loadState');
        return currentState;
      },
      readWaits: async () => {
        events.push('readWaits');
        return currentWaits;
      },
      watchDir: (dir) => {
        events.push(`watch:${dir}`);
        return { close: () => events.push(`close:${dir}`) };
      },
    });

    stream.subscribe((msg) => messages.push(msg));
    const initial = await stream.start();
    expect(events[0]).toBe('watch:/virtual/state');
    expect(events[1]).toBe('watch:/virtual/state/waits');
    expect(initial.sequence).toBe(1);
    expect(initial.rows.map((r) => r.rowKey)).toEqual([
      makeRowKey('octo-org/hello-world', {
        kind: 'commit',
        sha: '1111222233334444555566667777888899990000',
      }),
      makeRowKey('octo-org/hello-world', { kind: 'pr', number: 17 }),
    ]);

    // Remove the unsaved wait: commit row must emit `remove`, saved PR row stays.
    currentWaits = [];
    await stream.syncNow();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      schemaVersion: 1,
      type: 'remove',
      generation: 'gen-seq',
      sequence: 2,
      rowKey: 'octo-org/hello-world#commit:1111222233334444555566667777888899990000',
    });

    // Clear saved watch too.
    currentState = { watchers: [], lastFired: {} };
    await stream.syncNow();
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      type: 'remove',
      sequence: 3,
      rowKey: 'octo-org/hello-world#pr:17',
    });

    await stream.stop();
    expect(events).toContain('close:/virtual/state');
    expect(events).toContain('close:/virtual/state/waits');
  });

  it('projects a DashboardSnapshot into a t3.card.v1 ci_watch card', async () => {
    const stream = new DashboardStream({
      eventsUrl: 'https://relay.example.com',
      now: () => NOW_MS,
      loadState: async () => ({ watchers: [makeWatch()], lastFired: {} }),
      readWaits: async () => [makeClassifiedWait({ id: 'w1' }, 'active')],
      watchDir: () => ({ close: () => {} }),
      createRelay: () => makeStaticRelay(makeStatusResponse(), makePrResponse()),
    });

    const snapshot = await stream.readOnce();
    const card = toCiWatchCard(snapshot);
    expect(card.schema).toBe('t3.card.v1');
    expect(card.kind).toBe('ci_watch');
    expect(card.observedAt).toBe(NOW_ISO);
    expect(card.summary).toEqual({
      totalRows: 1,
      activeWaits: 1,
      failingRows: 0,
      pendingRows: 0,
      passingRows: 1,
      unverifiedRows: 0,
      noneRows: 0,
    });
    expect(card.rows).toHaveLength(1);
  });

  it('never leaks internal hostnames from https or http commit status URLs into rows or t3.card.v1', async () => {
    const stream = new DashboardStream({
      eventsUrl: 'https://relay.example.com',
      now: () => NOW_MS,
      loadState: async () => ({ watchers: [makeWatch()], lastFired: {} }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
      createRelay: () =>
        makeStaticRelay(
          makeStatusResponse({
            runs: [],
            statuses: [
              {
                id: 9,
                context: 'ci/jenkins',
                state: 'success',
                target_url: 'https://jenkins.corp.internal/job/42',
                updated_at: '2026-12-28T09:58:00.000Z',
              },
              {
                id: 10,
                context: 'ci/github',
                state: 'success',
                target_url: 'https://github.com/octo-org/hello-world/pull/1',
                updated_at: '2026-12-28T09:58:00.000Z',
              },
            ],
          }),
          makePrResponse(),
        ),
    });

    const snapshot = await stream.readOnce();
    const card = toCiWatchCard(snapshot);
    const serializedSnapshot = JSON.stringify(snapshot);
    const serializedCard = JSON.stringify(card);
    expect(serializedSnapshot).not.toContain('jenkins.corp.internal');
    expect(serializedCard).not.toContain('jenkins.corp.internal');
    const jenkinsItem = snapshot.rows[0]!.github.checks.items.find((i) => i.name === 'ci/jenkins');
    expect(jenkinsItem?.url).toBeUndefined();
    expect(jenkinsItem?.id).toMatch(/^status:ci\/jenkins:[0-9a-f]{12}$/);
    const githubItem = snapshot.rows[0]!.github.checks.items.find((i) => i.name === 'ci/github');
    expect(githubItem?.url).toBe('https://github.com/octo-org/hello-world/pull/1');
  });

  it('handles malformed relay payloads (null run entries and job html_url: null) without crashing', async () => {
    const stream = new DashboardStream({
      eventsUrl: 'https://relay.example.com',
      now: () => NOW_MS,
      reconcileIntervalMs: 0,
      loadState: async () => ({ watchers: [makeWatch()], lastFired: {} }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
      createRelay: () =>
        makeStaticRelay(
          makeStatusResponse({
            runs: [
              null as unknown as StatusResponse['runs'][number],
              {
                id: 201,
                name: 'Build',
                status: 'completed',
                conclusion: 'success',
                html_url: null as unknown as string,
                jobs: [
                  null as unknown as Record<string, unknown>,
                  {
                    name: 'compile',
                    status: 'completed',
                    conclusion: 'success',
                    html_url: null,
                    steps: [null],
                  },
                ],
              } as unknown as StatusResponse['runs'][number],
            ],
          }),
          makePrResponse(),
        ),
    });

    const snapshot = await stream.readOnce();
    expect(snapshot.rows).toHaveLength(1);
    expect(snapshot.rows[0]!.github.checks.items).toHaveLength(1);
    expect(snapshot.rows[0]!.github.checks.items[0]?.name).toBe('Build');
    expect(snapshot.rows[0]!.github.checks.items[0]?.jobs?.[0]?.name).toBe('compile');
    expect(snapshot.rows[0]!.github.checks.items[0]?.jobs?.[0]?.url).toBeUndefined();
  });

  it('reads watchers.json from options.stateDir and skips malformed entries silently', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gh-watcher-dash-'));
    try {
      await writeFile(
        join(dir, 'watchers.json'),
        JSON.stringify({
          watchers: [
            null,
            { name: 'missing-target', repo: 'octo-org/hello-world' },
            makeWatch({ name: 'valid-watch' }),
          ],
          lastFired: {},
        }),
        'utf8',
      );
      const stream = new DashboardStream({
        stateDir: dir,
        waitsDir: join(dir, 'waits'),
        now: () => NOW_MS,
        reconcileIntervalMs: 0,
        watchDir: () => ({ close: () => {} }),
      });

      const snapshot = await stream.start();
      expect(snapshot.rows).toHaveLength(1);
      expect(snapshot.rows[0]!.target.watchNames).toEqual(['valid-watch']);
      await stream.syncNow();
      await stream.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports source.state error with warning relay-unreachable on relay outage', async () => {
    let reportRelayError: ((error: unknown) => void) | undefined;
    const stream = new DashboardStream({
      eventsUrl: 'https://relay.example.com',
      now: () => NOW_MS,
      reconcileIntervalMs: 0,
      loadState: async () => ({ watchers: [makeWatch()], lastFired: {} }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
      createRelay: ({ onError }) => {
        reportRelayError = onError;
        return {
          status: () => new Promise<StatusResponse>(() => {}),
          prStatus: () => new Promise<PrStatusResponse>(() => {}),
        };
      },
    });

    const initial = await stream.start();
    expect(initial.source.state).toBe('live');

    expect(reportRelayError).toBeDefined();
    reportRelayError!(new Error('ECONNREFUSED'));

    const after = stream.snapshot();
    expect(after.source).toEqual({ state: 'error', warning: 'relay-unreachable' });
    expect(after.rows[0]!.source).toEqual({ state: 'error', warning: 'relay-unreachable' });
    await stream.stop();
  });

  it('triggers debounced sync within max-wait cap under continuous watch events', async () => {
    vi.useFakeTimers();
    try {
      let onWatchEvent: (() => void) | undefined;
      let loadCount = 0;
      const stream = new DashboardStream({
        now: () => NOW_MS,
        reconcileIntervalMs: 0,
        debounceMs: 50,
        debounceMaxWaitMs: 120,
        loadState: async () => {
          loadCount += 1;
          return { watchers: [], lastFired: {} };
        },
        readWaits: async () => [],
        watchDir: (_dir, cb) => {
          if (onWatchEvent === undefined) {
            onWatchEvent = cb;
          }
          return { close: () => {} };
        },
      });

      await stream.start();
      expect(loadCount).toBe(1);

      // Fire events every 20ms for 160ms; without max-wait cap, debounceMs=50 would starve forever.
      for (let t = 0; t < 8; t += 1) {
        onWatchEvent!();
        await vi.advanceTimersByTimeAsync(20);
      }

      expect(loadCount).toBeGreaterThanOrEqual(2);
      await stream.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('completes readOnce promptly and marks source error when relay hangs past probeTimeoutMs', async () => {
    const stream = new DashboardStream({
      eventsUrl: 'https://relay.example.com',
      now: () => NOW_MS,
      probeTimeoutMs: 50,
      reconcileIntervalMs: 0,
      loadState: async () => ({ watchers: [makeWatch()], lastFired: {} }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
      createRelay: ({ signal }) => ({
        status: () =>
          new Promise<StatusResponse>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }),
        prStatus: () =>
          new Promise<PrStatusResponse>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }),
      }),
    });

    const start = Date.now();
    const snapshot = await stream.readOnce();
    expect(Date.now() - start).toBeLessThan(1000);
    expect(snapshot.source).toEqual({ state: 'error', warning: 'relay-unreachable' });
    expect(snapshot.rows[0]!.source).toEqual({ state: 'error', warning: 'relay-unreachable' });
  });

  it('keeps row source error when status succeeds and pr-status fails with HTTP 500', async () => {
    let statusCalls = 0;
    let prCalls = 0;
    let resolveSecondStatus!: (value: StatusResponse) => void;
    let resolveSecondPr!: (value: PrStatusResponse) => void;
    const stream = new DashboardStream({
      eventsUrl: 'https://relay.example.com',
      now: () => NOW_MS,
      reconcileIntervalMs: 0,
      loadState: async () => ({ watchers: [makeWatch()], lastFired: {} }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
      createRelay: ({ onError }) => ({
        status: async () => {
          statusCalls += 1;
          if (statusCalls === 1) {
            return makeStatusResponse({ rev: 1, changed: true });
          }
          if (statusCalls === 2) {
            return await new Promise<StatusResponse>((resolve) => {
              resolveSecondStatus = resolve;
            });
          }
          return await new Promise<StatusResponse>(() => {});
        },
        prStatus: async () => {
          prCalls += 1;
          if (prCalls === 1) {
            onError?.(new Error('HTTP 500'));
            throw new Error('HTTP 500');
          }
          return await new Promise<PrStatusResponse>((resolve) => {
            resolveSecondPr = resolve;
          });
        },
      }),
    });

    await stream.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stream.snapshot().rows[0]!.source).toMatchObject({
      state: 'error',
      warning: 'relay-unreachable',
    });

    // A succeeding status poll must NOT clear prFailed.
    resolveSecondStatus(makeStatusResponse({ rev: 2, changed: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stream.snapshot().rows[0]!.source).toMatchObject({
      state: 'error',
      warning: 'relay-unreachable',
    });

    void resolveSecondPr;
    await stream.stop();
  });

  it('updates row source health on changed: false replies for stale and relay-restarted recovery', async () => {
    let statusCall = 0;
    let prCall = 0;
    let sendStatus!: (res: StatusResponse) => void;
    const stream = new DashboardStream({
      eventsUrl: 'https://relay.example.com',
      now: () => NOW_MS,
      reconcileIntervalMs: 0,
      loadState: async () => ({ watchers: [makeWatch()], lastFired: {} }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
      createRelay: () => ({
        status: async () => {
          statusCall += 1;
          if (statusCall === 1) {
            return makeStatusResponse({ rev: 1, changed: true, stale: false, bootChanged: false });
          }
          return await new Promise<StatusResponse>((resolve) => {
            sendStatus = resolve;
          });
        },
        prStatus: async () => {
          prCall += 1;
          if (prCall === 1) {
            return makePrResponse({ rev: 1, changed: true, stale: false, bootChanged: false });
          }
          return await new Promise<PrStatusResponse>(() => {});
        },
      }),
    });

    await stream.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stream.snapshot().rows[0]!.source.state).toBe('live');

    // changed: false with stale: true transitions row to stale.
    sendStatus(makeStatusResponse({ rev: 1, changed: false, stale: true, error: null }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stream.snapshot().rows[0]!.source).toMatchObject({
      state: 'stale',
      warning: 'snapshot-stale',
    });

    // changed: false with bootChanged: true transitions row to relay-restarted.
    sendStatus(
      makeStatusResponse({ rev: 0, changed: false, stale: false, error: null, bootChanged: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stream.snapshot().rows[0]!.source).toMatchObject({
      state: 'stale',
      warning: 'relay-restarted',
    });

    // Subsequent healthy changed: false clears relay-restarted back to live.
    sendStatus(
      makeStatusResponse({ rev: 0, changed: false, stale: false, error: null, bootChanged: false }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stream.snapshot().rows[0]!.source.state).toBe('live');
    expect(stream.snapshot().rows[0]!.source.warning).toBeUndefined();

    await stream.stop();
  });
});
