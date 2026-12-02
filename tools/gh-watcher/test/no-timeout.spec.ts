import { describe, expect, it } from 'vitest';
import { followTarget, waitForPrEvent, waitForTerminal, type WaitOptions } from '../src/index.js';
import { parseDuration, parseWaitTimeout } from '../src/cli/duration.js';
import { program } from '../src/cli/index.js';
import { fakeClock, fakeRelay, prStatus, REPO, run, SHA, snapshot } from './relay-fakes.js';

const NO_LIMIT = Number.POSITIVE_INFINITY;
const options: WaitOptions = {
  repo: REPO,
  target: { kind: 'commit', sha: SHA },
  timeoutMs: NO_LIMIT,
  eventsUrl: 'http://relay.invalid',
};
const LONG_POLL_MS = 25_000;
const POLLS = 400;

function pendingThenDone(clock: ReturnType<typeof fakeClock>): ReturnType<typeof fakeRelay> {
  const replies = Array.from({ length: POLLS }, (_, i) => snapshot(i + 1, [run(1, 'in_progress', null)]));
  replies.push(snapshot(POLLS + 1, [run(1, 'completed', 'success')]));
  return fakeRelay(replies, () => {
    void clock.sleep(LONG_POLL_MS);
  });
}

describe('wait without a timeout', () => {
  it('parseWaitTimeout has no limit when the flag is absent and honours an explicit value', () => {
    expect(parseWaitTimeout(undefined)).toBe(NO_LIMIT);
    expect(parseWaitTimeout('45m')).toBe(parseDuration('45m'));
  });

  it('keeps long-polling past 30 minutes and 24 hours until the runs finish', async () => {
    const clock = fakeClock();
    const relay = pendingThenDone(clock);
    const start = clock.now();
    const result = await waitForTerminal(options, { fetchFn: relay.fetchFn, now: clock.now, sleep: clock.sleep, log: () => undefined });
    expect(result.kind).toBe('terminal');
    expect(clock.now() - start).toBeGreaterThan(2 * 3_600_000);
    expect(relay.urls.at(-1)?.searchParams.get('wait')).toBe('25');
  });

  it('follow keeps going past 24 hours and exits 0 on success', async () => {
    const clock = fakeClock();
    const relay = pendingThenDone(clock);
    const result = await followTarget(options, { fetchFn: relay.fetchFn, now: clock.now, sleep: clock.sleep, emit: () => undefined });
    expect(result.exitCode).toBe(0);
  });

  it('never gives up on an unreachable relay, and recovers when it returns', async () => {
    const clock = fakeClock();
    const down = Array.from({ length: 200 }, () => new Error('down'));
    const relay = fakeRelay([...down, snapshot(1, [run(1, 'completed', 'success')])]);
    const start = clock.now();
    const result = await waitForTerminal(options, { fetchFn: relay.fetchFn, now: clock.now, sleep: clock.sleep, log: () => undefined });
    expect(result.kind).toBe('terminal');
    expect(clock.now() - start).toBeGreaterThan(3_600_000);
  });

  it('pr wait keeps polling past 24 hours until the event arrives', async () => {
    const clock = fakeClock();
    const replies = Array.from({ length: POLLS }, (_, i) => prStatus(i + 1));
    replies.push(prStatus(POLLS + 1, { state: 'merged', merged_at: '2026-01-01T05:00:00Z' }));
    const relay = fakeRelay(replies, () => {
      void clock.sleep(LONG_POLL_MS);
    });
    const start = clock.now();
    const result = await waitForPrEvent(
      { repo: REPO, target: { kind: 'pr', number: 7 }, kinds: ['merged'], changesOnly: true, timeoutMs: NO_LIMIT, eventsUrl: 'http://relay.invalid' },
      { fetchFn: relay.fetchFn, now: clock.now, sleep: clock.sleep, log: () => undefined },
    );
    expect(result.kind).toBe('matched');
    expect(clock.now() - start).toBeGreaterThan(2 * 3_600_000);
  });

  it('the wait commands document no default timeout', () => {
    const commands = [program.commands.find((c) => c.name() === 'wait'), program.commands.find((c) => c.name() === 'follow')];
    const pr = program.commands.find((c) => c.name() === 'pr');
    commands.push(pr?.commands.find((c) => c.name() === 'wait'), pr?.commands.find((c) => c.name() === 'follow'));
    for (const command of commands) {
      const option = command?.options.find((o) => o.long === '--timeout');
      expect(option?.defaultValue).toBeUndefined();
      expect(option?.description).toContain('never times out');
    }
  });
});
