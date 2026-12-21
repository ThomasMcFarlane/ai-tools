import { describe, expect, it } from 'vitest';
import {
  formatElapsed,
  HEARTBEAT_INTERVAL_MS,
  waitForPrEvent,
  waitForTerminal,
  type WaitOptions,
} from '../src/index.js';
import { fakeClock, fakeRelay, prStatus, REPO, run, SHA, snapshot } from './relay-fakes.js';

const NO_LIMIT = Number.POSITIVE_INFINITY;
const LONG_POLL_MS = 25_000;

describe('quiet wait liveness heartbeat', () => {
  it('formats elapsed durations concisely', () => {
    expect(formatElapsed(0)).toBe('0s');
    expect(formatElapsed(45_000)).toBe('45s');
    expect(formatElapsed(60_000)).toBe('1m');
    expect(formatElapsed(75_000)).toBe('1m15s');
    expect(formatElapsed(3_600_000)).toBe('1h');
    expect(formatElapsed(5_400_000)).toBe('1h30m');
  });

  it('emits periodic liveness lines during a quiet commit/run wait without terminating early', async () => {
    const clock = fakeClock();
    const logs: string[] = [];
    // 6 quiet long-polls of 25 s each = 150 s total, then success.
    const replies = [
      snapshot(1, [run(1, 'in_progress', null)]),
      snapshot(1, [run(1, 'in_progress', null)], { changed: false }),
      snapshot(1, [run(1, 'in_progress', null)], { changed: false }),
      snapshot(1, [run(1, 'in_progress', null)], { changed: false }),
      snapshot(1, [run(1, 'in_progress', null)], { changed: false }),
      snapshot(1, [run(1, 'in_progress', null)], { changed: false }),
      snapshot(2, [run(1, 'completed', 'success')]),
    ];
    const relay = fakeRelay(replies, () => {
      void clock.sleep(LONG_POLL_MS);
    });
    const options: WaitOptions = {
      repo: REPO,
      target: { kind: 'commit', sha: SHA },
      timeoutMs: NO_LIMIT,
      eventsUrl: 'http://relay.invalid',
    };
    const result = await waitForTerminal(options, {
      fetchFn: relay.fetchFn,
      now: clock.now,
      sleep: clock.sleep,
      log: (line) => logs.push(line),
    });
    expect(result.kind).toBe('terminal');
    expect(HEARTBEAT_INTERVAL_MS).toBe(60_000);
    expect(logs.length).toBeGreaterThanOrEqual(2);
    expect(logs[0]).toMatch(
      /^gh-watcher: still waiting on octo-org\/hello-world commit:[a-f0-9]{40} \(state=pending, elapsed=1m15s\)$/,
    );
    expect(logs[1]).toMatch(
      /^gh-watcher: still waiting on octo-org\/hello-world commit:[a-f0-9]{40} \(state=pending, elapsed=2m30s\)$/,
    );
  });

  it('emits periodic liveness lines during a quiet pr wait', async () => {
    const clock = fakeClock();
    const logs: string[] = [];
    const replies = [
      prStatus(1),
      prStatus(1, { changed: false }),
      prStatus(1, { changed: false }),
      prStatus(1, { changed: false }),
      prStatus(2, { state: 'merged', merged_at: '2026-01-01T00:05:00Z' }),
    ];
    const relay = fakeRelay(replies, () => {
      void clock.sleep(LONG_POLL_MS);
    });
    const result = await waitForPrEvent(
      {
        repo: REPO,
        target: { kind: 'pr', number: 17 },
        kinds: ['merged'],
        changesOnly: true,
        timeoutMs: NO_LIMIT,
        eventsUrl: 'http://relay.invalid',
      },
      {
        fetchFn: relay.fetchFn,
        now: clock.now,
        sleep: clock.sleep,
        log: (line) => logs.push(line),
      },
    );
    expect(result.kind).toBe('matched');
    expect(logs.length).toBeGreaterThanOrEqual(1);
    expect(logs[0]).toBe(
      'gh-watcher: still waiting on octo-org/hello-world pr:17 (pr=open, elapsed=1m15s)',
    );
  });
});
