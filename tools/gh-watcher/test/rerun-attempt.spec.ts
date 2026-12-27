import { describe, expect, it } from 'vitest';
import { isNewer, latestPerRun, latestPerWorkflow, sameRunsKey } from '../src/core/check-state.js';
import { jobsByRun, parseStatusResponse, snapshotToReport } from '../src/core/relay.js';
import type { GhRunInfo, WatchTarget } from '../src/core/types.js';
import { REPO, run, SHA, snapshot } from './relay-fakes.js';

function info(over: Partial<GhRunInfo>): GhRunInfo {
  return {
    databaseId: 1001,
    workflowName: 'CI',
    displayTitle: 'build',
    status: 'completed',
    conclusion: 'success',
    url: 'https://example.com/run/1001',
    headSha: SHA,
    createdAt: '2026-01-01T00:00:00Z',
    ...over,
  };
}

function job(name: string, conclusion: string | null, stepName = 'Run tests') {
  return {
    name,
    status: conclusion === null ? 'in_progress' : 'completed',
    conclusion,
    html_url: `https://example.com/job/${name}`,
    steps:
      conclusion === 'failure'
        ? [{ number: 2, name: stepName, status: 'completed', conclusion: 'failure' }]
        : [],
  };
}

describe('isNewer with run_attempt', () => {
  it('prefers higher attempt when createdAt and databaseId are equal', () => {
    const attempt1 = info({ attempt: 1 });
    const attempt2 = info({ attempt: 2 });
    expect(isNewer(attempt2, attempt1)).toBe(true);
    expect(isNewer(attempt1, attempt2)).toBe(false);
  });

  it('treats missing attempt as 0', () => {
    const missing = info({ attempt: undefined });
    const attempt1 = info({ attempt: 1 });
    expect(isNewer(attempt1, missing)).toBe(true);
    expect(isNewer(missing, attempt1)).toBe(false);
  });

  it('prefers higher attempt for the same databaseId even when createdAt is missing on the higher attempt', () => {
    const attempt1 = info({ attempt: 1, createdAt: '2026-01-01T00:00:00Z' });
    const attempt2 = info({ attempt: 2, createdAt: undefined });
    expect(isNewer(attempt2, attempt1)).toBe(true);
    expect(isNewer(attempt1, attempt2)).toBe(false);
  });

  it('deduplicates latestPerRun and latestPerWorkflow using attempt', () => {
    const a1 = info({ attempt: 1, status: 'completed', conclusion: 'success' });
    const a2 = info({ attempt: 2, status: 'in_progress', conclusion: null });
    expect(latestPerRun([a1, a2])).toEqual([a2]);
    expect(latestPerRun([a2, a1])).toEqual([a2]);
    expect(latestPerWorkflow([a1, a2])).toEqual([a2]);
    expect(latestPerWorkflow([a2, a1])).toEqual([a2]);
  });
});

describe('sameRunsKey with run_attempt', () => {
  it('treats an incremented attempt as a new edge', () => {
    expect(sameRunsKey('1001', '1001#2')).toBe(false);
    expect(sameRunsKey('1001', '1001#2|check_run:ci:lint=success')).toBe(false);
    expect(sameRunsKey('1001#2', '1001#2|check_run:ci:lint=success')).toBe(true);
  });
});

describe('snapshotToReport re-run deduplication', () => {
  const targets: { label: string; target: WatchTarget }[] = [
    { label: 'commit', target: { kind: 'commit', sha: SHA } },
    { label: 'branch', target: { kind: 'branch', branch: 'main' } },
    { label: 'pr', target: { kind: 'pr', number: 42 } },
    { label: 'run', target: { kind: 'run', runId: 1001 } },
  ];

  for (const { label, target } of targets) {
    for (const order of ['attempt1-first', 'attempt2-first'] as const) {
      it(`selects active attempt 2 over completed attempt 1 for ${label} (${order})`, () => {
        const attempt1 = run(1001, 'completed', 'success', {
          name: 'CI',
          run_attempt: 1,
          created_at: '2026-01-01T00:00:00Z',
        });
        const attempt2 = run(1001, 'in_progress', null, {
          name: 'CI',
          run_attempt: 2,
          created_at: '2026-01-01T00:00:00Z',
        });
        const entries = order === 'attempt1-first' ? [attempt1, attempt2] : [attempt2, attempt1];
        const report = snapshotToReport(REPO, target, parseStatusResponse(snapshot(1, entries)));

        expect(report.state).toBe('pending');
        expect(report.runs).toHaveLength(1);
        expect(report.runs[0]?.databaseId).toBe(1001);
        expect(report.runs[0]?.attempt).toBe(2);
      });
    }
  }

  for (const { label, target } of [
    { label: 'commit', target: { kind: 'commit' as const, sha: SHA } },
    { label: 'run', target: { kind: 'run' as const, runId: 1001 } },
  ]) {
    for (const order of ['attempt1-first', 'attempt2-first'] as const) {
      it(`selects active attempt 2 without created_at over completed attempt 1 with created_at for ${label} (${order})`, () => {
        const attempt1 = run(1001, 'completed', 'success', {
          name: 'CI',
          run_attempt: 1,
          created_at: '2026-01-01T00:00:00Z',
        });
        const attempt2 = run(1001, 'in_progress', null, {
          name: 'CI',
          run_attempt: 2,
        });
        delete attempt2.created_at;
        const entries = order === 'attempt1-first' ? [attempt1, attempt2] : [attempt2, attempt1];
        const report = snapshotToReport(REPO, target, parseStatusResponse(snapshot(1, entries)));

        expect(report.state).toBe('pending');
        expect(report.runs).toHaveLength(1);
        expect(report.runs[0]?.databaseId).toBe(1001);
        expect(report.runs[0]?.attempt).toBe(2);
      });
    }
  }
});

describe('jobsByRun and failedStepsOf with run_attempt', () => {
  it('picks jobs from the highest run_attempt regardless of array order', () => {
    const attempt1 = run(1002, 'completed', 'failure', {
      name: 'CI',
      run_attempt: 1,
      jobs: [job('build-attempt-1', 'failure', 'Old step')],
    });
    const attempt2 = run(1002, 'completed', 'failure', {
      name: 'CI',
      run_attempt: 2,
      jobs: [job('build-attempt-2', 'failure', 'New step')],
    });

    for (const entries of [
      [attempt1, attempt2],
      [attempt2, attempt1],
    ]) {
      const parsed = parseStatusResponse(snapshot(1, entries));
      const byRun = jobsByRun(parsed);
      expect(byRun.get(1002)?.map((j) => j.name)).toEqual(['build-attempt-2']);

      const report = snapshotToReport(REPO, { kind: 'run', runId: 1002 }, parsed);
      expect(report.state).toBe('failure');
      expect(report.failedSteps).toEqual([
        {
          runId: 1002,
          workflowName: 'CI',
          jobName: 'build-attempt-2',
          stepName: 'New step',
          stepNumber: 2,
        },
      ]);
    }
  });
});
