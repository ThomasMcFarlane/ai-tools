import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  followTarget,
  parseEventKinds,
  parsePrStatusResponse,
  prStatusToSnapshot,
  waitForPrEvent,
  waitForTerminal,
  type FollowLine,
  type WaitOptions,
} from '../src/index.js';
import { run as runCli } from '../src/cli/index.js';
import { fakeClock, prStatus, REPO, run, SHA, snapshot } from './relay-fakes.js';

const MERGE_SHA = 'b'.repeat(40);

function jsonResponse(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function pendingUntilAbort(
  signal: AbortSignal | null | undefined,
  onAbort?: () => void,
): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const abort = (): void => {
      onAbort?.();
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function routedRelay(handlers: {
  pr: (
    url: URL,
    signal: AbortSignal | null | undefined,
    call: number,
  ) => Promise<Response> | Response;
  status: (
    url: URL,
    signal: AbortSignal | null | undefined,
    call: number,
  ) => Promise<Response> | Response;
}): { fetchFn: typeof fetch; urls: URL[] } {
  const urls: URL[] = [];
  let prCalls = 0;
  let statusCalls = 0;
  const fetchFn = (async (input: URL | string, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    urls.push(url);
    if (url.pathname === '/api/pr-status') {
      prCalls += 1;
      return handlers.pr(url, init?.signal, prCalls);
    }
    if (url.pathname === '/api/status') {
      statusCalls += 1;
      return handlers.status(url, init?.signal, statusCalls);
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { fetchFn, urls };
}

describe('PR merge and close wake-up in waitForTerminal', () => {
  const baseOptions: Omit<WaitOptions, 'target'> = {
    repo: REPO,
    timeoutMs: 600_000,
    eventsUrl: 'http://relay.invalid',
  };

  it('wakes up with pr_ended when PR is merged while a CI run is queued and aborts the pending status poll', async () => {
    const clock = fakeClock();
    const logs: string[] = [];
    let statusAborted = false;
    const relay = routedRelay({
      pr: (_url, _signal, call) => {
        if (call === 1) {
          return jsonResponse(prStatus(1, { state: 'open' }));
        }
        return jsonResponse(
          prStatus(2, {
            state: 'merged',
            merged_at: '2026-01-01T00:05:00Z',
            merged_by: { login: 'alice' },
            merge_commit_sha: MERGE_SHA,
          }),
        );
      },
      status: (_url, signal, call) => {
        if (call === 1) {
          return jsonResponse(snapshot(1, [run(10, 'queued', null)]));
        }
        return pendingUntilAbort(signal, () => {
          statusAborted = true;
        });
      },
    });

    const result = await waitForTerminal(
      { ...baseOptions, target: { kind: 'pr', number: 7 } },
      {
        fetchFn: relay.fetchFn,
        now: clock.now,
        sleep: clock.sleep,
        log: (line) => logs.push(line),
      },
    );

    expect(result.kind).toBe('pr_ended');
    if (result.kind !== 'pr_ended') {
      return;
    }
    expect(result.source).toBe('relay');
    expect(result.pr).toMatchObject({
      state: 'merged',
      pr: 7,
      url: 'https://example.com/pull/7',
      head_sha: SHA,
      merged_at: '2026-01-01T00:05:00Z',
      merged_by: 'alice',
      merge_commit_sha: MERGE_SHA,
      closed_at: null,
      relaySource: 'webhook',
    });
    expect(statusAborted).toBe(true);
    expect(logs).toEqual([]);
  });

  it('wakes up with pr_ended when PR is closed without merging while a CI run is queued', async () => {
    const clock = fakeClock();
    const logs: string[] = [];
    const relay = routedRelay({
      pr: (_url, _signal, call) => {
        if (call === 1) {
          return jsonResponse(prStatus(1, { state: 'open' }));
        }
        return jsonResponse(
          prStatus(2, {
            state: 'closed',
            merged_at: null,
            closed_at: '2026-01-01T00:06:00Z',
          }),
        );
      },
      status: (_url, signal, call) => {
        if (call === 1) {
          return jsonResponse(snapshot(1, [run(10, 'queued', null)]));
        }
        return pendingUntilAbort(signal);
      },
    });

    const result = await waitForTerminal(
      { ...baseOptions, target: { kind: 'pr', number: 7 } },
      {
        fetchFn: relay.fetchFn,
        now: clock.now,
        sleep: clock.sleep,
        log: (line) => logs.push(line),
      },
    );

    expect(result.kind).toBe('pr_ended');
    if (result.kind !== 'pr_ended') {
      return;
    }
    expect(result.pr).toMatchObject({
      state: 'closed',
      pr: 7,
      url: 'https://example.com/pull/7',
      head_sha: SHA,
      merged_at: null,
      merged_by: null,
      merge_commit_sha: null,
      closed_at: '2026-01-01T00:06:00Z',
    });
    expect(logs).toEqual([]);
  });

  it('returns immediately on the first /api/pr-status call when PR is already merged without calling /api/status', async () => {
    const clock = fakeClock();
    const relay = routedRelay({
      pr: () =>
        jsonResponse(
          prStatus(3, {
            state: 'merged',
            merged_at: '2026-01-01T00:05:00Z',
            merged_by: 'alice',
            merge_sha: MERGE_SHA,
          }),
        ),
      status: () => {
        throw new Error('/api/status should not be called');
      },
    });

    const result = await waitForTerminal(
      { ...baseOptions, target: { kind: 'pr', number: 7 } },
      { fetchFn: relay.fetchFn, now: clock.now, sleep: clock.sleep },
    );

    expect(result.kind).toBe('pr_ended');
    if (result.kind === 'pr_ended') {
      expect(result.pr.state).toBe('merged');
      expect(result.pr.merged_by).toBe('alice');
      expect(result.pr.merge_commit_sha).toBe(MERGE_SHA);
    }
    expect(relay.urls.map((url) => url.pathname)).toEqual(['/api/pr-status']);
  });

  it('returns immediately when PR is already closed at start', async () => {
    const clock = fakeClock();
    const relay = routedRelay({
      pr: () =>
        jsonResponse(
          prStatus(3, {
            state: 'closed',
            closed_at: '2026-01-01T00:06:00Z',
            merge_commit_sha: MERGE_SHA,
          }),
        ),
      status: () => {
        throw new Error('/api/status should not be called');
      },
    });

    const result = await waitForTerminal(
      { ...baseOptions, target: { kind: 'pr', number: 7 } },
      { fetchFn: relay.fetchFn, now: clock.now, sleep: clock.sleep },
    );

    expect(result.kind).toBe('pr_ended');
    if (result.kind === 'pr_ended') {
      expect(result.pr.state).toBe('closed');
      expect(result.pr.closed_at).toBe('2026-01-01T00:06:00Z');
      expect(result.pr.merged_at).toBeNull();
      expect(result.pr.merged_by).toBeNull();
      expect(result.pr.merge_commit_sha).toBeNull();
    }
    expect(relay.urls.map((url) => url.pathname)).toEqual(['/api/pr-status']);
  });

  it('wakes up with pr_ended for --branch when the branch PR merges while a run is queued', async () => {
    const clock = fakeClock();
    const relay = routedRelay({
      pr: (url, _signal, call) => {
        expect(url.searchParams.get('branch')).toBe('feature');
        if (call === 1) {
          return jsonResponse(
            prStatus(1, { pr: 17, html_url: 'https://example.com/pull/17', state: 'open' }),
          );
        }
        return jsonResponse(
          prStatus(2, {
            pr: 17,
            html_url: 'https://example.com/pull/17',
            state: 'merged',
            merged_at: '2026-01-01T00:10:00Z',
            merged_by: 'alice',
            merge_commit_sha: MERGE_SHA,
          }),
        );
      },
      status: (_url, signal, call) => {
        if (call === 1) {
          return jsonResponse(snapshot(1, [run(11, 'queued', null)]));
        }
        return pendingUntilAbort(signal);
      },
    });

    const result = await waitForTerminal(
      { ...baseOptions, target: { kind: 'branch', branch: 'feature' } },
      { fetchFn: relay.fetchFn, now: clock.now, sleep: clock.sleep },
    );

    expect(result.kind).toBe('pr_ended');
    if (result.kind === 'pr_ended') {
      expect(result.pr.state).toBe('merged');
      expect(result.pr.pr).toBe(17);
      expect(result.pr.merged_by).toBe('alice');
    }
  });

  it('finishes with CI success for --branch when no PR exists (state: none)', async () => {
    const clock = fakeClock();
    const relay = routedRelay({
      pr: (_url, signal, call) => {
        if (call === 1) {
          return jsonResponse(prStatus(1, { pr: null, state: 'none' }));
        }
        return pendingUntilAbort(signal);
      },
      status: (_url, _signal, call) => {
        if (call === 1) {
          return jsonResponse(snapshot(1, [run(12, 'in_progress', null)]));
        }
        return jsonResponse(snapshot(2, [run(12, 'completed', 'success')]));
      },
    });

    const result = await waitForTerminal(
      { ...baseOptions, target: { kind: 'branch', branch: 'main' } },
      { fetchFn: relay.fetchFn, now: clock.now, sleep: clock.sleep },
    );

    expect(result.kind).toBe('terminal');
    if (result.kind === 'terminal') {
      expect(result.report.state).toBe('success');
    }
  });

  it('copies merged_by and merge_commit_sha into PrSnapshot', () => {
    const response = parsePrStatusResponse(
      prStatus(1, {
        state: 'merged',
        merged_at: '2026-01-01T00:05:00Z',
        merged_by: { login: 'alice' },
        merge_commit_sha: MERGE_SHA,
      }),
    );
    const snap = prStatusToSnapshot(response);
    expect(snap?.mergedBy).toBe('alice');
    expect(snap?.mergeCommitSha).toBe(MERGE_SHA);
  });
});

describe('CLI wait exit code 3 and output on PR merge or close', () => {
  let previousExitCode: string | number | undefined;
  let previousUrl: string | undefined;
  let previousRepo: string | undefined;

  beforeEach(() => {
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    previousUrl = process.env['GH_WATCHER_EVENTS_URL'];
    previousRepo = process.env['GH_REPO'];
    delete process.env['GH_WATCHER_EVENTS_URL'];
    delete process.env['GH_REPO'];
  });

  afterEach(() => {
    process.exitCode = previousExitCode;
    if (previousUrl !== undefined) {
      process.env['GH_WATCHER_EVENTS_URL'] = previousUrl;
    }
    if (previousRepo !== undefined) {
      process.env['GH_REPO'] = previousRepo;
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('exits 3 on merge with --json and prints merge metadata', async () => {
    const relay = routedRelay({
      pr: () =>
        jsonResponse(
          prStatus(2, {
            state: 'merged',
            merged_at: '2026-01-01T00:05:00Z',
            merged_by: 'alice',
            merge_commit_sha: MERGE_SHA,
          }),
        ),
      status: () => jsonResponse(snapshot(1, [run(1, 'queued', null)])),
    });
    vi.stubGlobal('fetch', relay.fetchFn);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => out.push(line));

    await runCli([
      'node',
      'gh-watcher',
      'wait',
      '--repo',
      REPO,
      '--pr',
      '7',
      '--events-url',
      'http://relay.invalid',
      '--json',
    ]);

    expect(process.exitCode).toBe(3);
    expect(JSON.parse(out.join('\n'))).toMatchObject({
      state: 'merged',
      pr: 7,
      url: 'https://example.com/pull/7',
      head_sha: SHA,
      merged_at: '2026-01-01T00:05:00Z',
      merged_by: 'alice',
      merge_commit_sha: MERGE_SHA,
      closed_at: null,
      source: 'relay',
    });
  });

  it('exits 3 on close with --json and prints closed state', async () => {
    const relay = routedRelay({
      pr: () =>
        jsonResponse(
          prStatus(2, {
            state: 'closed',
            closed_at: '2026-01-01T00:06:00Z',
          }),
        ),
      status: () => jsonResponse(snapshot(1, [run(1, 'queued', null)])),
    });
    vi.stubGlobal('fetch', relay.fetchFn);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => out.push(line));

    await runCli([
      'node',
      'gh-watcher',
      'wait',
      '--repo',
      REPO,
      '--pr',
      '7',
      '--events-url',
      'http://relay.invalid',
      '--json',
    ]);

    expect(process.exitCode).toBe(3);
    expect(JSON.parse(out.join('\n'))).toMatchObject({
      state: 'closed',
      pr: 7,
      merged_at: null,
      merged_by: null,
      merge_commit_sha: null,
      closed_at: '2026-01-01T00:06:00Z',
      source: 'relay',
    });
  });

  it('prints human summary lines for merged and closed PRs with exit 3', async () => {
    const mergedRelay = routedRelay({
      pr: () =>
        jsonResponse(
          prStatus(2, {
            state: 'merged',
            merged_at: '2026-01-01T00:05:00Z',
            merged_by: 'alice',
            merge_commit_sha: MERGE_SHA,
          }),
        ),
      status: () => jsonResponse(snapshot(1, [run(1, 'queued', null)])),
    });
    vi.stubGlobal('fetch', mergedRelay.fetchFn);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const mergedOut: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => mergedOut.push(line));

    await runCli([
      'node',
      'gh-watcher',
      'wait',
      '--repo',
      REPO,
      '--pr',
      '7',
      '--events-url',
      'http://relay.invalid',
    ]);
    expect(process.exitCode).toBe(3);
    expect(mergedOut.join('\n')).toContain(
      `merged: PR #7 was merged at 2026-01-01T00:05:00Z by alice (merge sha ${MERGE_SHA}) (https://example.com/pull/7)`,
    );

    process.exitCode = undefined;
    const closedRelay = routedRelay({
      pr: () => jsonResponse(prStatus(2, { state: 'closed', closed_at: '2026-01-01T00:06:00Z' })),
      status: () => jsonResponse(snapshot(1, [run(1, 'queued', null)])),
    });
    vi.stubGlobal('fetch', closedRelay.fetchFn);
    const closedOut: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => closedOut.push(line));

    await runCli([
      'node',
      'gh-watcher',
      'wait',
      '--repo',
      REPO,
      '--pr',
      '7',
      '--events-url',
      'http://relay.invalid',
    ]);
    expect(process.exitCode).toBe(3);
    expect(closedOut.join('\n')).toContain(
      'closed: PR #7 was closed without merging at 2026-01-01T00:06:00Z (https://example.com/pull/7)',
    );
  });
});

describe('followTarget on PR merge', () => {
  it('exits 3 and emits a final merged line when PR merges while a run is queued', async () => {
    const clock = fakeClock();
    const relay = routedRelay({
      pr: (_url, _signal, call) => {
        if (call === 1) {
          return jsonResponse(prStatus(1, { state: 'open' }));
        }
        return jsonResponse(
          prStatus(2, {
            state: 'merged',
            merged_at: '2026-01-01T00:05:00Z',
            merged_by: 'alice',
            merge_commit_sha: MERGE_SHA,
          }),
        );
      },
      status: (_url, signal, call) => {
        if (call === 1) {
          return jsonResponse(snapshot(1, [run(10, 'queued', null)]));
        }
        return pendingUntilAbort(signal);
      },
    });

    const lines: FollowLine[] = [];
    const result = await followTarget(
      {
        repo: REPO,
        target: { kind: 'pr', number: 7 },
        timeoutMs: 600_000,
        eventsUrl: 'http://relay.invalid',
      },
      {
        fetchFn: relay.fetchFn,
        now: clock.now,
        sleep: clock.sleep,
        emit: (line) => lines.push(line),
      },
    );

    expect(result.exitCode).toBe(3);
    expect(lines.at(-1)).toMatchObject({
      state: 'merged',
      isFinal: true,
      pr: 7,
      url: 'https://example.com/pull/7',
      head_sha: SHA,
      merged_at: '2026-01-01T00:05:00Z',
      merged_by: 'alice',
      merge_commit_sha: MERGE_SHA,
      closed_at: null,
      source: 'relay',
    });
  });
});

describe('waitForPrEvent with default --on any', () => {
  const { kinds, any } = parseEventKinds('any');

  it('matches merged and closed on transition using /api/pr-status only', async () => {
    const clock = fakeClock();
    const mergedRelay = routedRelay({
      pr: (_url, _signal, call) =>
        call === 1
          ? jsonResponse(prStatus(1, { state: 'open' }))
          : jsonResponse(prStatus(2, { state: 'merged', merged_at: '2026-01-01T00:05:00Z' })),
      status: () => {
        throw new Error('/api/status should not be called');
      },
    });

    const merged = await waitForPrEvent(
      {
        repo: REPO,
        target: { kind: 'pr', number: 7 },
        kinds,
        any,
        timeoutMs: 600_000,
        eventsUrl: 'http://relay.invalid',
      },
      { fetchFn: mergedRelay.fetchFn, now: clock.now, sleep: clock.sleep },
    );
    expect(merged.kind).toBe('matched');
    expect(merged.events.map((event) => event.kind)).toEqual(['merged']);
    expect(mergedRelay.urls.every((url) => url.pathname === '/api/pr-status')).toBe(true);

    const closedRelay = routedRelay({
      pr: (_url, _signal, call) =>
        call === 1
          ? jsonResponse(prStatus(1, { state: 'open' }))
          : jsonResponse(prStatus(2, { state: 'closed', closed_at: '2026-01-01T00:06:00Z' })),
      status: () => {
        throw new Error('/api/status should not be called');
      },
    });

    const closed = await waitForPrEvent(
      {
        repo: REPO,
        target: { kind: 'pr', number: 7 },
        kinds,
        any,
        timeoutMs: 600_000,
        eventsUrl: 'http://relay.invalid',
      },
      { fetchFn: closedRelay.fetchFn, now: clock.now, sleep: clock.sleep },
    );
    expect(closed.kind).toBe('matched');
    expect(closed.events.map((event) => event.kind)).toEqual(['closed']);
    expect(closedRelay.urls.every((url) => url.pathname === '/api/pr-status')).toBe(true);
  });

  it('matches already merged and already closed PRs immediately under --on any', async () => {
    const clock = fakeClock();
    const mergedRelay = routedRelay({
      pr: () => jsonResponse(prStatus(1, { state: 'merged', merged_at: '2026-01-01T00:05:00Z' })),
      status: () => {
        throw new Error('/api/status should not be called');
      },
    });

    const merged = await waitForPrEvent(
      {
        repo: REPO,
        target: { kind: 'pr', number: 7 },
        kinds,
        any,
        timeoutMs: 600_000,
        eventsUrl: 'http://relay.invalid',
      },
      { fetchFn: mergedRelay.fetchFn, now: clock.now, sleep: clock.sleep },
    );
    expect(merged.kind).toBe('matched');
    expect(merged.events[0]).toMatchObject({ kind: 'merged', initial: true });
    expect(mergedRelay.urls).toHaveLength(1);

    const closedRelay = routedRelay({
      pr: () => jsonResponse(prStatus(1, { state: 'closed', closed_at: '2026-01-01T00:06:00Z' })),
      status: () => {
        throw new Error('/api/status should not be called');
      },
    });

    const closed = await waitForPrEvent(
      {
        repo: REPO,
        target: { kind: 'pr', number: 7 },
        kinds,
        any,
        timeoutMs: 600_000,
        eventsUrl: 'http://relay.invalid',
      },
      { fetchFn: closedRelay.fetchFn, now: clock.now, sleep: clock.sleep },
    );
    expect(closed.kind).toBe('matched');
    expect(closed.events[0]).toMatchObject({ kind: 'closed', initial: true });
    expect(closedRelay.urls).toHaveLength(1);
  });
});
