import { resolve } from 'node:path';
import {
  createEvidenceEnvelope,
  evidenceExitCode,
  type EvidenceCheck,
  type EvidenceEnvelope,
  type EvidenceFinding,
  type ExecRunner,
} from '@ai-tools/agent-kit';
import { VERSION } from '../version.js';
import { lintRepository, type LintOptions, type LintResult } from './lint.js';
import { selectTargets, type SelectOptions, type SelectResult } from './select.js';
import { summarizeRepository, type RepoWorkflowSummary } from './summary.js';
import { AGENT_NAME, CicdError } from './types.js';

export interface RunnerDeps {
  now?: () => Date;
  execRunner?: ExecRunner;
}

export interface CommandRunResult<T> {
  envelope: EvidenceEnvelope;
  exitCode: 0 | 1 | 2;
  data?: T;
}

function buildErrorEnvelope(
  command: string,
  target: string,
  startedAt: string,
  finishedAt: string,
  error: unknown,
): CommandRunResult<never> {
  const message = error instanceof Error ? error.message : String(error);
  const check: EvidenceCheck = {
    id: `${command}-error`,
    name: `Execute ${command}`,
    status: 'error',
    details: message,
  };
  const finding: EvidenceFinding = {
    id: 'err-1',
    ruleId: 'cicd/runtime-error',
    severity: 'critical',
    title: `${command} failed with an error`,
    message,
  };
  const envelope = createEvidenceEnvelope(
    {
      agent: AGENT_NAME,
      agentVersion: VERSION,
      command,
      target,
      startedAt,
      finishedAt,
      status: 'error',
      summary: message,
      checks: [check],
      findings: [finding],
      artifacts: [],
    },
    { redact: true },
  );
  return {
    envelope,
    exitCode: evidenceExitCode(envelope),
  };
}

export function runLint(
  repoPath: string,
  options: LintOptions = {},
  deps: RunnerDeps = {},
): CommandRunResult<LintResult> {
  const now = deps.now ?? (() => new Date());
  const resolvedTarget = resolve(repoPath);
  const startedAt = now().toISOString();

  try {
    const result = lintRepository(resolvedTarget, options);
    const finishedAt = now().toISOString();
    const summary =
      result.findings.length === 0
        ? `Linted ${result.workflowCount} workflow(s) with no policy violations.`
        : `Linted ${result.workflowCount} workflow(s) and found ${result.findings.length} violation(s).`;

    const envelope = createEvidenceEnvelope(
      {
        agent: AGENT_NAME,
        agentVersion: VERSION,
        command: 'lint',
        target: resolvedTarget,
        startedAt,
        finishedAt,
        summary,
        checks: result.checks,
        findings: result.findings,
        artifacts: [],
        metadata: {
          workflowCount: result.workflowCount,
          options,
        },
      },
      { redact: true },
    );

    return {
      envelope,
      exitCode: evidenceExitCode(envelope),
      data: result,
    };
  } catch (error) {
    return buildErrorEnvelope('lint', resolvedTarget, startedAt, now().toISOString(), error);
  }
}

export async function runSelect(
  repoPath: string,
  options: SelectOptions = {},
  deps: RunnerDeps = {},
): Promise<CommandRunResult<SelectResult>> {
  const now = deps.now ?? (() => new Date());
  const resolvedTarget = resolve(repoPath);
  const startedAt = now().toISOString();

  try {
    const result = await selectTargets(resolvedTarget, {
      ...options,
      ...(deps.execRunner !== undefined ? { execRunner: deps.execRunner } : {}),
    });
    const finishedAt = now().toISOString();
    const summary =
      result.mode === 'full'
        ? `Full rebuild triggered by ${result.fullRebuildReasons.length} file(s); selected ${result.selectedTargets.length} target(s).`
        : result.mode === 'targeted'
          ? `Selected ${result.selectedTargets.length} affected target(s) from ${result.changedFiles.length} changed file(s).`
          : `No targets affected by ${result.changedFiles.length} changed file(s).`;

    const checks: EvidenceCheck[] = [
      {
        id: 'diff-selection',
        name: 'Diff-based workspace selection',
        status: 'pass',
        details: summary,
      },
    ];

    const envelope = createEvidenceEnvelope(
      {
        agent: AGENT_NAME,
        agentVersion: VERSION,
        command: 'select',
        target: resolvedTarget,
        startedAt,
        finishedAt,
        summary,
        checks,
        findings: [],
        artifacts: [],
        metadata: {
          source: result.source,
          ...(result.base !== undefined ? { base: result.base } : {}),
          ...(result.head !== undefined ? { head: result.head } : {}),
          mode: result.mode,
          fullRebuild: result.fullRebuild,
          fullRebuildReasons: result.fullRebuildReasons,
          changedFiles: result.changedFiles,
          selectedTargets: result.selectedTargets,
          unmatchedFiles: result.unmatchedFiles,
        },
      },
      { redact: true },
    );

    return {
      envelope,
      exitCode: evidenceExitCode(envelope),
      data: result,
    };
  } catch (error) {
    if (error instanceof CicdError && error.exitCode === 1) {
      const finishedAt = now().toISOString();
      const envelope = createEvidenceEnvelope(
        {
          agent: AGENT_NAME,
          agentVersion: VERSION,
          command: 'select',
          target: resolvedTarget,
          startedAt,
          finishedAt,
          status: 'fail',
          summary: error.message,
          checks: [
            {
              id: 'diff-selection',
              name: 'Diff-based workspace selection',
              status: 'fail',
              details: error.message,
            },
          ],
          findings: [],
          artifacts: [],
        },
        { redact: true },
      );
      return { envelope, exitCode: evidenceExitCode(envelope) };
    }
    return buildErrorEnvelope('select', resolvedTarget, startedAt, now().toISOString(), error);
  }
}

export function runSummary(
  repoPath: string,
  deps: RunnerDeps = {},
): CommandRunResult<RepoWorkflowSummary> {
  const now = deps.now ?? (() => new Date());
  const resolvedTarget = resolve(repoPath);
  const startedAt = now().toISOString();

  try {
    const result = summarizeRepository(resolvedTarget);
    const finishedAt = now().toISOString();
    const hasParseErrors = result.parseFailures.length > 0;
    const summary = hasParseErrors
      ? `Summarised ${result.workflowCount} workflow(s) with ${result.parseFailures.length} parse error(s).`
      : `Summarised ${result.workflowCount} workflow(s), ${result.totalJobs} job(s), ${result.totalMatrixJobs} matrix job(s).`;

    const checks: EvidenceCheck[] = [
      {
        id: 'workflow-summary',
        name: 'Workflow summary extraction',
        status: hasParseErrors ? 'error' : 'pass',
        details: summary,
      },
    ];

    const findings: EvidenceFinding[] = result.parseFailures.map((failure, index) => ({
      id: `parse-${index + 1}`,
      ruleId: 'cicd/invalid-yaml',
      severity: 'critical',
      title: 'Invalid workflow YAML',
      message: `${failure.file}: ${failure.errors.join('; ')}`,
      location: { path: failure.file, line: 1 },
    }));

    const envelope = createEvidenceEnvelope(
      {
        agent: AGENT_NAME,
        agentVersion: VERSION,
        command: 'summary',
        target: resolvedTarget,
        startedAt,
        finishedAt,
        summary,
        checks,
        findings,
        artifacts: [],
        metadata: {
          workflowCount: result.workflowCount,
          totalJobs: result.totalJobs,
          totalMatrixJobs: result.totalMatrixJobs,
          uniqueRunners: result.uniqueRunners,
          uniqueTriggers: result.uniqueTriggers,
          workflows: result.workflows,
        },
      },
      { redact: true },
    );

    return {
      envelope,
      exitCode: evidenceExitCode(envelope),
      data: result,
    };
  } catch (error) {
    return buildErrorEnvelope('summary', resolvedTarget, startedAt, now().toISOString(), error);
  }
}
