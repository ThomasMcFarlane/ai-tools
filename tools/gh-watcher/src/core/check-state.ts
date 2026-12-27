import type {
  CheckState,
  ExternalCheck,
  FailedCheck,
  FailedRun,
  GhRunInfo,
  RunSummary,
} from './types.js';

export const FAILURE_CONCLUSIONS: readonly string[] = [
  'failure',
  'cancelled',
  'timed_out',
  'startup_failure',
  'action_required',
];

export const SUCCESS_CONCLUSIONS: readonly string[] = ['success', 'neutral', 'skipped'];

export function isFailureish(conclusion: string | null): boolean {
  return conclusion !== null && FAILURE_CONCLUSIONS.includes(conclusion);
}

export function isNewer(candidate: GhRunInfo, current: GhRunInfo): boolean {
  if (candidate.databaseId === current.databaseId) {
    const candidateAttempt = candidate.attempt ?? 0;
    const currentAttempt = current.attempt ?? 0;
    if (candidateAttempt !== currentAttempt) {
      return candidateAttempt > currentAttempt;
    }
  }
  const left = candidate.createdAt ?? '';
  const right = current.createdAt ?? '';
  if (left !== right) {
    return left > right;
  }
  return candidate.databaseId > current.databaseId;
}

/** Keep the newest attempt of each run id, so a re-run supersedes an earlier attempt of the same run. */
export function latestPerRun(runs: GhRunInfo[]): GhRunInfo[] {
  const latest = new Map<number, GhRunInfo>();
  for (const run of runs) {
    const current = latest.get(run.databaseId);
    if (current === undefined || isNewer(run, current)) {
      latest.set(run.databaseId, run);
    }
  }
  return runs.filter((run) => latest.get(run.databaseId) === run);
}

/** Keep the newest run of each workflow, so a successful re-run supersedes a failed attempt. */
export function latestPerWorkflow(runs: GhRunInfo[]): GhRunInfo[] {
  const latest = new Map<string, GhRunInfo>();
  for (const run of runs) {
    const current = latest.get(run.workflowName);
    if (current === undefined || isNewer(run, current)) {
      latest.set(run.workflowName, run);
    }
  }
  return runs.filter((run) => latest.get(run.workflowName) === run);
}

/** True when a saved change key is the same edge: equal, or an old-format (run ids only) key matching the ids of the new one. */
export function sameRunsKey(saved: string, key: string): boolean {
  if (saved === key) {
    return true;
  }
  return !saved.includes('|') && key.includes('|') && key.slice(0, key.indexOf('|')) === saved;
}

function isGreenRun(run: GhRunInfo): boolean {
  return (
    run.status === 'completed' &&
    run.conclusion !== null &&
    SUCCESS_CONCLUSIONS.includes(run.conclusion)
  );
}

/** A run that is not finished, or finished without a conclusion yet: keep waiting. */
function isOpenRun(run: GhRunInfo): boolean {
  return run.status !== 'completed' || run.conclusion === null;
}

/**
 * `success` only when there is at least one item and every run, check run and status is finished
 * and green. Any open item is `pending`. Any finished item that is not green (including an
 * unrecognised conclusion) is `failure`, reported once nothing is open. No items is `none`.
 */
export function aggregateState(runs: GhRunInfo[], checks: ExternalCheck[] = []): CheckState {
  if (runs.length === 0 && checks.length === 0) {
    return 'none';
  }
  if (runs.some(isOpenRun) || checks.some((check) => check.status === 'pending')) {
    return 'pending';
  }
  if (runs.every(isGreenRun) && checks.every((check) => check.status === 'success')) {
    return 'success';
  }
  return 'failure';
}

export function summariseRun(run: GhRunInfo): RunSummary {
  return {
    databaseId: run.databaseId,
    workflowName: run.workflowName,
    status: run.status,
    conclusion: run.conclusion,
    url: run.url,
  };
}

export function failedRunsOf(runs: GhRunInfo[]): FailedRun[] {
  return runs.filter((run) => !isOpenRun(run) && !isGreenRun(run)).map(summariseRun);
}

export function failedChecksOf(checks: ExternalCheck[]): FailedCheck[] {
  return checks
    .filter((check) => check.status === 'failure')
    .map((check) => ({ kind: check.kind, name: check.name, source: check.source, url: check.url }));
}

/**
 * Change-detection key: the run ids, then (when there are external checks) each check with its
 * status, so any status change of any check changes the key.
 */
export function runsKey(runs: GhRunInfo[], checks: ExternalCheck[] = []): string {
  const ids = [...runs]
    .sort((left, right) => {
      if (left.databaseId !== right.databaseId) {
        return left.databaseId - right.databaseId;
      }
      return (left.attempt ?? 0) - (right.attempt ?? 0);
    })
    .map((run) =>
      run.attempt !== undefined && run.attempt > 1
        ? `${run.databaseId}#${run.attempt}`
        : String(run.databaseId),
    )
    .join(',');
  if (checks.length === 0) {
    return ids;
  }
  const parts = checks
    .map((check) => `${check.kind}:${check.source}:${check.name}=${check.status}`)
    .sort();
  return `${ids}|${parts.join(',')}`;
}
