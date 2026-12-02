import { jobsByRun, type StatusResponse } from './relay.js';
import { waitForTerminal, type WaitDeps, type WaitOptions, type WaitSource } from './wait.js';
import { targetKey } from './types.js';
import type {
  CheckReport,
  CheckState,
  ExternalCheck,
  FailedCheck,
  FailedRun,
  FailedStep,
  GhJobInfo,
  GhRunInfo,
  PrEndedState,
} from './types.js';

export interface FollowRun extends GhRunInfo {
  jobs: GhJobInfo[];
}

export interface FollowLine {
  repo: string;
  targetKey: string;
  state: CheckState | PrEndedState;
  runs: FollowRun[];
  checks: ExternalCheck[];
  failedRuns: FailedRun[];
  failedSteps: FailedStep[];
  failedChecks: FailedCheck[];
  source: WaitSource;
  relaySource?: 'webhook' | 'relay-poll';
  warning?: string;
  checkedAt: string;
  isFinal: boolean;
  timedOut?: boolean;
  pr?: number;
  url?: string;
  head_sha?: string;
  merged_at?: string | null;
  merged_by?: string | null;
  merge_commit_sha?: string | null;
  closed_at?: string | null;
}

export interface FollowDeps extends Omit<WaitDeps, 'onPending'> {
  emit: (line: FollowLine) => void;
}

export interface FollowResult {
  exitCode: 0 | 1 | 3 | 124;
}

function shapeJobs(jobs: GhJobInfo[]): GhJobInfo[] {
  return jobs.map((job) => ({
    name: job.name,
    status: job.status,
    conclusion: job.conclusion,
    url: job.url,
    steps: (job.steps ?? []).map((step) => ({
      name: step.name,
      number: step.number,
      status: step.status,
      conclusion: step.conclusion,
    })),
  }));
}

/** Follow a target through `waitForTerminal`, emitting one line per change (runs, jobs, steps) as the relay reports it. */
export async function followTarget(options: WaitOptions, deps: FollowDeps): Promise<FollowResult> {
  let last: FollowLine | undefined;

  const build = (report: CheckReport, snapshot: StatusResponse, isFinal: boolean): FollowLine => {
    const jobs = jobsByRun(snapshot);
    const runs: FollowRun[] = report.runs.map((run) => ({
      ...run,
      jobs: shapeJobs(jobs.get(run.databaseId) ?? []),
    }));
    const line: FollowLine = {
      repo: report.repo,
      targetKey: report.targetKey,
      state: report.state,
      runs,
      checks: report.checks,
      failedRuns: report.failedRuns,
      failedSteps: report.failedSteps,
      failedChecks: report.failedChecks,
      source: 'relay',
      checkedAt: report.checkedAt,
      isFinal,
    };
    if (report.relaySource !== undefined) {
      line.relaySource = report.relaySource;
    }
    if (report.warning !== undefined) {
      line.warning = report.warning;
    }
    return line;
  };

  const send = (line: FollowLine): void => {
    last = line;
    deps.emit(line);
  };

  const result = await waitForTerminal(
    { ...options, jobs: true },
    {
      ...deps,
      onPending: (report, snapshot) => {
        send(build(report, snapshot, false));
      },
    },
  );
  if (result.kind === 'terminal') {
    send(build(result.report, result.snapshot, true));
    return { exitCode: result.report.state === 'success' ? 0 : 1 };
  }
  if (result.kind === 'pr_ended') {
    const line: FollowLine = {
      repo: options.repo,
      targetKey: last?.targetKey ?? targetKey(options.target),
      state: result.pr.state,
      runs: last?.runs ?? [],
      checks: last?.checks ?? [],
      failedRuns: last?.failedRuns ?? [],
      failedSteps: last?.failedSteps ?? [],
      failedChecks: last?.failedChecks ?? [],
      source: result.source,
      checkedAt: result.pr.checkedAt,
      isFinal: true,
      pr: result.pr.pr,
      url: result.pr.url,
      head_sha: result.pr.head_sha,
      merged_at: result.pr.merged_at,
      merged_by: result.pr.merged_by,
      merge_commit_sha: result.pr.merge_commit_sha,
      closed_at: result.pr.closed_at,
    };
    if (result.pr.relaySource !== undefined) {
      line.relaySource = result.pr.relaySource;
    }
    if (result.pr.warning !== undefined) {
      line.warning = result.pr.warning;
    }
    send(line);
    return { exitCode: 3 };
  }
  const base: FollowLine = last ?? {
    repo: options.repo,
    targetKey: '',
    state: 'pending',
    runs: [],
    checks: [],
    failedRuns: [],
    failedSteps: [],
    failedChecks: [],
    source: 'relay',
    checkedAt: new Date().toISOString(),
    isFinal: false,
  };
  send({ ...base, isFinal: true, timedOut: true });
  return { exitCode: 124 };
}
