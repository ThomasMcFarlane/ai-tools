import { existsSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { extractTriggers } from './lint.js';
import { CicdError } from './types.js';
import { listWorkflowFiles, parseWorkflowFile } from './yaml.js';

export interface JobSummary {
  id: string;
  name: string;
  runsOn: string[];
  needs: string[];
  matrixSize: number;
  uses?: string;
}

export interface WorkflowSummary {
  file: string;
  name: string;
  triggers: string[];
  hasConcurrency: boolean;
  hasTopLevelPermissions: boolean;
  jobs: JobSummary[];
  totalJobs: number;
  totalMatrixJobs: number;
}

export interface WorkflowParseFailure {
  file: string;
  errors: string[];
}

export interface RepoWorkflowSummary {
  repoPath: string;
  workflowCount: number;
  totalJobs: number;
  totalMatrixJobs: number;
  uniqueRunners: string[];
  uniqueTriggers: string[];
  workflows: WorkflowSummary[];
  parseFailures: WorkflowParseFailure[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeStringList(value: unknown): string[] {
  if (typeof value === 'string') {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.map((item) => String(item));
  }
  if (isRecord(value)) {
    const group = typeof value.group === 'string' ? value.group : undefined;
    const labels = normalizeStringList(value.labels);
    return [...(group !== undefined ? [`group:${group}`] : []), ...labels];
  }
  return [];
}

const MAX_EXPANDED_MATRIX = 10_000;

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => valuesEqual(item, b[idx]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length && keysA.every((key) => key in b && valuesEqual(a[key], b[key]))
    );
  }
  return false;
}

function expandAxisCombinations(
  axes: ReadonlyArray<[string, unknown[]]>,
): Array<Record<string, unknown>> {
  let combos: Array<Record<string, unknown>> = [{}];
  for (const [key, values] of axes) {
    const next: Array<Record<string, unknown>> = [];
    for (const combo of combos) {
      for (const value of values) {
        next.push({ ...combo, [key]: value });
      }
    }
    combos = next;
  }
  return combos;
}

export function computeMatrixSize(strategy: unknown): number {
  if (!isRecord(strategy) || !isRecord(strategy.matrix)) {
    return 1;
  }
  const matrix = strategy.matrix;
  const axes: Array<[string, unknown[]]> = [];
  for (const [key, value] of Object.entries(matrix)) {
    if (key === 'include' || key === 'exclude') {
      continue;
    }
    if (Array.isArray(value)) {
      axes.push([key, value]);
    }
  }

  const excludeRecords = (Array.isArray(matrix.exclude) ? matrix.exclude : []).filter(isRecord);
  const includeRecords = (Array.isArray(matrix.include) ? matrix.include : []).filter(isRecord);

  let baseCount = 0;
  if (axes.length > 0) {
    baseCount = axes.reduce((acc, [, values]) => acc * values.length, 1);
  }

  if (axes.length === 0) {
    const total = includeRecords.length;
    return total > 0 ? total : 1;
  }

  if (baseCount <= MAX_EXPANDED_MATRIX) {
    const axisKeys = new Set(axes.map(([key]) => key));
    const combinations = baseCount > 0 ? expandAxisCombinations(axes) : [];
    const surviving = combinations.filter(
      (combo) =>
        !excludeRecords.some((excl) => {
          const entries = Object.entries(excl);
          return (
            entries.length > 0 && entries.every(([k, v]) => k in combo && valuesEqual(combo[k], v))
          );
        }),
    );

    let addedByInclude = 0;
    for (const item of includeRecords) {
      const sharedAxisEntries = Object.entries(item).filter(([key]) => axisKeys.has(key));
      const matchesSurviving = surviving.some((combo) =>
        sharedAxisEntries.every(([k, v]) => valuesEqual(combo[k], v)),
      );
      if (!matchesSurviving) {
        addedByInclude += 1;
      }
    }

    return surviving.length + addedByInclude;
  }

  let remaining = baseCount;
  if (remaining > 0 && excludeRecords.length > 0) {
    remaining = Math.max(0, remaining - excludeRecords.length);
  }

  let addedByInclude = 0;
  for (const item of includeRecords) {
    const matchesExistingAxes = axes.every(([axisKey, axisValues]) => {
      if (!(axisKey in item)) {
        return true;
      }
      return axisValues.some((v) => valuesEqual(v, item[axisKey]));
    });
    if (!matchesExistingAxes) {
      addedByInclude += 1;
    }
  }

  return remaining + addedByInclude;
}

export function summarizeRepository(repoPath: string): RepoWorkflowSummary {
  if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) {
    throw new CicdError(`repository path does not exist or is not a directory: ${repoPath}`, 2);
  }

  const files = listWorkflowFiles(repoPath);
  const workflows: WorkflowSummary[] = [];
  const parseFailures: WorkflowParseFailure[] = [];
  const runnerSet = new Set<string>();
  const triggerSet = new Set<string>();

  for (const filePath of files) {
    const parsed = parseWorkflowFile(repoPath, filePath);
    if (parsed.parseErrors.length > 0 || !isRecord(parsed.data)) {
      parseFailures.push({
        file: parsed.relativePath,
        errors:
          parsed.parseErrors.length > 0
            ? parsed.parseErrors
            : ['Workflow file must contain a YAML mapping at the root'],
      });
      continue;
    }

    const data = parsed.data;
    const triggers = extractTriggers(data.on).sort();
    for (const trigger of triggers) {
      triggerSet.add(trigger);
    }

    const jobsData = isRecord(data.jobs) ? data.jobs : {};
    const jobs: JobSummary[] = [];
    for (const [jobId, jobValue] of Object.entries(jobsData)) {
      if (!isRecord(jobValue)) {
        continue;
      }
      const runsOn = normalizeStringList(jobValue['runs-on']);
      for (const runner of runsOn) {
        runnerSet.add(runner);
      }
      const needs = normalizeStringList(jobValue.needs);
      const matrixSize = computeMatrixSize(jobValue.strategy);
      const jobSummary: JobSummary = {
        id: jobId,
        name:
          typeof jobValue.name === 'string' && jobValue.name.trim() !== '' ? jobValue.name : jobId,
        runsOn,
        needs,
        matrixSize,
        ...(typeof jobValue.uses === 'string' ? { uses: jobValue.uses } : {}),
      };
      jobs.push(jobSummary);
    }

    const totalMatrixJobs = jobs.reduce((sum, job) => sum + job.matrixSize, 0);
    workflows.push({
      file: parsed.relativePath,
      name:
        typeof data.name === 'string' && data.name.trim() !== ''
          ? data.name
          : basename(parsed.relativePath),
      triggers,
      hasConcurrency: data.concurrency !== undefined,
      hasTopLevelPermissions: data.permissions !== undefined,
      jobs,
      totalJobs: jobs.length,
      totalMatrixJobs,
    });
  }

  return {
    repoPath,
    workflowCount: workflows.length,
    totalJobs: workflows.reduce((sum, w) => sum + w.totalJobs, 0),
    totalMatrixJobs: workflows.reduce((sum, w) => sum + w.totalMatrixJobs, 0),
    uniqueRunners: [...runnerSet].sort(),
    uniqueTriggers: [...triggerSet].sort(),
    workflows,
    parseFailures,
  };
}
