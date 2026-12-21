import { MAX_EVENT_WAIT_SECONDS } from './events.js';
import {
  isAbortError,
  RelaySession,
  snapshotToReport,
  type PrStatusResponse,
  type StatusResponse,
} from './relay.js';
import type { CheckReport, CheckState, PrEndedInfo, WatchTarget } from './types.js';

/** The state always comes from the relay. */
export type WaitSource = 'relay';

export interface WaitOptions {
  repo: string;
  target: WatchTarget;
  timeoutMs: number;
  /** Relay base URL; undefined makes the wait fail with `relay_unreachable` at the timeout. */
  eventsUrl?: string;
  /** Ask the relay for jobs of every run (follow). Failed runs always carry their jobs. */
  jobs?: boolean;
}

export interface WaitDeps {
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  now?: () => number;
  /** Called after each non-terminal snapshot that changed, for progress output. */
  onPending?: (report: CheckReport, snapshot: StatusResponse) => void | Promise<void>;
}

export type WaitResult =
  | { kind: 'terminal'; report: CheckReport; snapshot: StatusResponse; source: WaitSource }
  | { kind: 'pr_ended'; pr: PrEndedInfo; source: WaitSource }
  | {
      kind: 'timeout';
      source: WaitSource;
      state: CheckState;
      relaySource?: 'webhook' | 'relay-poll';
      warning?: string;
    };

/** After this long with no run, check or status at all, tell the user that no checks exist yet. */
export const NO_CHECKS_NOTICE_MS = 30_000;

/** Emit a stderr liveness line at least this often during quiet waits so harnesses know the watcher is alive. */
export const HEARTBEAT_INTERVAL_MS = 60_000;

export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
  }
  return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`;
}

/** Terminal only for a finished, non-empty set: `none` and `pending` never end a wait. */
export function isTerminal(report: CheckReport): boolean {
  return (
    (report.state === 'success' && (report.runs.length > 0 || report.checks.length > 0)) ||
    report.state === 'failure'
  );
}

function toPrEndedInfo(
  response: PrStatusResponse,
  target: { kind: 'pr'; number: number } | { kind: 'branch'; branch: string },
  now: () => Date = () => new Date(),
): PrEndedInfo {
  const merged = response.state === 'merged';
  const info: PrEndedInfo = {
    state: merged ? 'merged' : 'closed',
    pr: response.pr ?? (target.kind === 'pr' ? target.number : 0),
    url: response.url,
    head_sha: response.head_sha,
    merged_at: merged ? (response.merged_at ?? null) : null,
    merged_by: merged ? (response.merged_by ?? null) : null,
    merge_commit_sha: merged ? (response.merge_commit_sha ?? null) : null,
    closed_at: response.closed_at ?? null,
    checkedAt: response.fetched_at ?? now().toISOString(),
    relaySource: response.source,
  };
  if (response.warning !== undefined) {
    info.warning = response.warning;
  }
  return info;
}

/** Wait for a terminal state by long-polling the relay. No call to GitHub is made. */
export async function waitForTerminal(
  options: WaitOptions,
  deps: WaitDeps = {},
): Promise<WaitResult> {
  const clock = deps.now ?? Date.now;
  const deadline = clock() + options.timeoutMs;
  const log = deps.log ?? ((line: string) => process.stderr.write(`${line}\n`));

  if (options.target.kind === 'commit' || options.target.kind === 'run') {
    const session = new RelaySession({
      baseUrl: options.eventsUrl,
      fetchFn: deps.fetchFn,
      sleep: deps.sleep,
      log: deps.log,
      now: deps.now,
      deadline,
    });
    const startedAt = clock();
    let lastHeartbeatAt = startedAt;
    let noticed = false;
    let after = 0;
    let last: CheckReport | undefined;
    for (;;) {
      const remaining = deadline - clock();
      if (remaining <= 0 && last !== undefined) {
        return timeout(last);
      }
      const waitSeconds =
        last === undefined
          ? 0
          : Math.min(MAX_EVENT_WAIT_SECONDS, Math.max(1, Math.ceil(remaining / 1000)));
      const snapshot = await session.status(
        options.target,
        options.repo,
        after,
        waitSeconds,
        options.jobs === true,
      );
      const report = snapshotToReport(options.repo, options.target, snapshot);
      const first = last === undefined;
      last = report;
      if (isTerminal(report)) {
        return { kind: 'terminal', report, snapshot, source: 'relay' };
      }
      if (report.state === 'none' && !noticed && clock() - startedAt >= NO_CHECKS_NOTICE_MS) {
        noticed = true;
        log('gh-watcher: no checks exist yet for this target; still waiting');
      }
      if (clock() - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
        lastHeartbeatAt = clock();
        log(
          `gh-watcher: still waiting on ${options.repo} ${report.targetKey} (state=${report.state}, elapsed=${formatElapsed(clock() - startedAt)})`,
        );
      }
      if (snapshot.rev < after || snapshot.changed || snapshot.bootChanged === true || first) {
        await deps.onPending?.(report, snapshot);
      }
      // A new boot means the relay restarted: its revisions start again, so never keep the old `after`.
      after = snapshot.bootChanged === true ? 0 : snapshot.rev;
      if (deadline - clock() <= 0) {
        return timeout(report);
      }
    }
  }

  const target = options.target;
  const prTarget = target.kind === 'pr' ? { number: target.number } : { branch: target.branch };
  const abortController = new AbortController();
  const seenNotices = new Set<string>();
  const sharedLog = (line: string): void => {
    if (
      line.startsWith('gh-watcher: warning:') ||
      line.startsWith('gh-watcher: relay data is stale')
    ) {
      if (seenNotices.has(line)) {
        return;
      }
      seenNotices.add(line);
    }
    log(line);
  };
  const prSession = new RelaySession({
    baseUrl: options.eventsUrl,
    fetchFn: deps.fetchFn,
    sleep: deps.sleep,
    log: sharedLog,
    now: deps.now,
    deadline,
    signal: abortController.signal,
  });
  const statusSession = new RelaySession({
    baseUrl: options.eventsUrl,
    fetchFn: deps.fetchFn,
    sleep: deps.sleep,
    log: sharedLog,
    now: deps.now,
    deadline,
    signal: abortController.signal,
  });

  const startedAt = clock();
  let lastHeartbeatAt = startedAt;
  let noticed = false;

  // Step 1: Probe /api/pr-status first so an already merged or closed PR ends immediately.
  const prProbe = await prSession.prStatus(options.repo, prTarget, 0, 0);
  if (prProbe.state === 'merged' || prProbe.state === 'closed') {
    return { kind: 'pr_ended', pr: toPrEndedInfo(prProbe, target), source: 'relay' };
  }
  let prAfter = prProbe.bootChanged === true ? 0 : prProbe.rev;

  // Step 2: Probe /api/status.
  const statusProbe = await statusSession.status(target, options.repo, 0, 0, options.jobs === true);
  const firstReport = snapshotToReport(options.repo, target, statusProbe);
  if (isTerminal(firstReport)) {
    return { kind: 'terminal', report: firstReport, snapshot: statusProbe, source: 'relay' };
  }
  if (firstReport.state === 'none' && !noticed && clock() - startedAt >= NO_CHECKS_NOTICE_MS) {
    noticed = true;
    log('gh-watcher: no checks exist yet for this target; still waiting');
  }
  await deps.onPending?.(firstReport, statusProbe);
  let statusAfter = statusProbe.bootChanged === true ? 0 : statusProbe.rev;
  if (deadline - clock() <= 0) {
    return timeout(firstReport);
  }

  // Step 3: Long-poll /api/status and /api/pr-status concurrently.
  let lastStatusReport = firstReport;
  let settled = false;
  let winner: { ok: true; value: WaitResult } | { ok: false; error: unknown } | undefined;

  const finish = (
    outcome: { ok: true; value: WaitResult } | { ok: false; error: unknown },
  ): void => {
    if (settled) {
      return;
    }
    settled = true;
    winner = outcome;
    abortController.abort();
  };

  const runStatusLoop = async (): Promise<WaitResult> => {
    for (;;) {
      const remaining = deadline - clock();
      if (remaining <= 0) {
        return timeout(lastStatusReport);
      }
      const waitSeconds = Math.min(
        MAX_EVENT_WAIT_SECONDS,
        Math.max(1, Math.ceil(remaining / 1000)),
      );
      const snapshot = await statusSession.status(
        target,
        options.repo,
        statusAfter,
        waitSeconds,
        options.jobs === true,
      );
      if (abortController.signal.aborted) {
        return timeout(lastStatusReport);
      }
      const report = snapshotToReport(options.repo, target, snapshot);
      lastStatusReport = report;
      if (isTerminal(report)) {
        return { kind: 'terminal', report, snapshot, source: 'relay' };
      }
      if (report.state === 'none' && !noticed && clock() - startedAt >= NO_CHECKS_NOTICE_MS) {
        noticed = true;
        log('gh-watcher: no checks exist yet for this target; still waiting');
      }
      if (clock() - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
        lastHeartbeatAt = clock();
        sharedLog(
          `gh-watcher: still waiting on ${options.repo} ${report.targetKey} (state=${report.state}, elapsed=${formatElapsed(clock() - startedAt)})`,
        );
      }
      if (snapshot.rev < statusAfter || snapshot.changed || snapshot.bootChanged === true) {
        await deps.onPending?.(report, snapshot);
      }
      statusAfter = snapshot.bootChanged === true ? 0 : snapshot.rev;
      if (deadline - clock() <= 0) {
        return timeout(report);
      }
    }
  };

  const runPrLoop = async (): Promise<WaitResult> => {
    for (;;) {
      const remaining = deadline - clock();
      if (remaining <= 0) {
        return timeout(lastStatusReport);
      }
      const waitSeconds = Math.min(
        MAX_EVENT_WAIT_SECONDS,
        Math.max(1, Math.ceil(remaining / 1000)),
      );
      const prResponse = await prSession.prStatus(options.repo, prTarget, prAfter, waitSeconds);
      if (prResponse.state === 'merged' || prResponse.state === 'closed') {
        return { kind: 'pr_ended', pr: toPrEndedInfo(prResponse, target), source: 'relay' };
      }
      prAfter = prResponse.bootChanged === true ? 0 : prResponse.rev;
      if (deadline - clock() <= 0) {
        return timeout(lastStatusReport);
      }
    }
  };

  const runLoop = async (fn: () => Promise<WaitResult>): Promise<void> => {
    try {
      const value = await fn();
      finish({ ok: true, value });
    } catch (error) {
      if (abortController.signal.aborted && isAbortError(error)) {
        return;
      }
      finish({ ok: false, error });
    }
  };

  await Promise.all([runLoop(runStatusLoop), runLoop(runPrLoop)]);
  if (winner === undefined) {
    throw new Error('wait loop ended without a result');
  }
  if (!winner.ok) {
    throw winner.error;
  }
  return winner.value;
}

function timeout(report: CheckReport): WaitResult {
  const result: WaitResult = {
    kind: 'timeout',
    source: 'relay',
    state: report.state === 'none' ? 'none' : 'pending',
  };
  if (report.relaySource !== undefined) {
    result.relaySource = report.relaySource;
  }
  if (report.warning !== undefined) {
    result.warning = report.warning;
  }
  return result;
}

/** One non-blocking read of the relay snapshot. */
export async function readStatus(
  options: Pick<WaitOptions, 'repo' | 'target' | 'timeoutMs' | 'eventsUrl'>,
  deps: Omit<WaitDeps, 'onPending'> = {},
): Promise<CheckReport> {
  const clock = deps.now ?? Date.now;
  const session = new RelaySession({
    baseUrl: options.eventsUrl,
    fetchFn: deps.fetchFn,
    sleep: deps.sleep,
    log: deps.log,
    now: deps.now,
    deadline: clock() + options.timeoutMs,
  });
  const snapshot = await session.status(options.target, options.repo, 0, 0, false);
  return snapshotToReport(options.repo, options.target, snapshot);
}
