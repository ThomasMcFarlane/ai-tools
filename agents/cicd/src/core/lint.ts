import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { EvidenceCheck, EvidenceFinding } from '@ai-tools/agent-kit';
import { isSeq, type Node } from 'yaml';
import { CicdError } from './types.js';
import {
  findMapPair,
  getMapNode,
  getNodeLine,
  getPairLine,
  listWorkflowFiles,
  parseWorkflowFile,
  type ParsedWorkflow,
} from './yaml.js';

export interface LintOptions {
  noCron?: boolean;
  noDependabot?: boolean;
  requirePinSha?: boolean;
}

export interface LintResult {
  repoPath: string;
  workflowCount: number;
  checks: EvidenceCheck[];
  findings: EvidenceFinding[];
}

const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const VERSION_TAG_PATTERN = /^v?\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?$/;
const MUTABLE_REFS = new Set([
  'main',
  'master',
  'head',
  'latest',
  'dev',
  'develop',
  'next',
  'nightly',
  'canary',
  'edge',
  'trunk',
]);

const EXPRESSION_PATTERN = /\$\{\{([\s\S]*?)\}\}/g;
const UNTRUSTED_EVENT_PATTERN =
  /\b(?:github\.event\.[A-Za-z0-9_]+(?:(?:\.[A-Za-z0-9_-]+)|\[[^\]]+\])*|github\.head_ref\b)/;
const PATH_FILTER_ACTION_PATTERN =
  /(?:^|\/)(?:dorny\/paths-filter|tj-actions\/changed-files|paths-filter)(?:@|$)/i;
const FILTER_OUTPUT_REF_PATTERN = /\bneeds\.[A-Za-z0-9_-]+\.outputs\./;
const ALWAYS_GATE_PATTERN = /\b(?:always\(\)|!\s*cancelled\(\))/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function extractTriggers(onValue: unknown): string[] {
  if (typeof onValue === 'string') {
    return [onValue];
  }
  if (Array.isArray(onValue)) {
    return onValue.filter((item): item is string => typeof item === 'string');
  }
  if (isRecord(onValue)) {
    return Object.keys(onValue);
  }
  return [];
}

function normalizeNeeds(needsValue: unknown): string[] {
  if (typeof needsValue === 'string') {
    return [needsValue];
  }
  if (Array.isArray(needsValue)) {
    return needsValue.filter((item): item is string => typeof item === 'string');
  }
  return [];
}

function isPinnedAction(
  uses: string,
  requirePinSha: boolean,
): { ok: true } | { ok: false; reason: string } {
  const trimmed = uses.trim();
  if (trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return { ok: true };
  }
  if (trimmed.startsWith('docker://')) {
    if (requirePinSha) {
      if (/@sha256:[0-9a-f]{64}$/i.test(trimmed)) {
        return { ok: true };
      }
      return { ok: false, reason: 'Docker action must be pinned to a sha256 digest' };
    }
    const imageRef = trimmed.slice('docker://'.length);
    const lastSlash = imageRef.lastIndexOf('/');
    const finalSegment = lastSlash === -1 ? imageRef : imageRef.slice(lastSlash + 1);
    if (
      finalSegment === '' ||
      /:latest$/i.test(finalSegment) ||
      finalSegment.endsWith(':') ||
      finalSegment.endsWith('@') ||
      (!finalSegment.includes(':') && !finalSegment.includes('@'))
    ) {
      return { ok: false, reason: 'Docker action uses a mutable or missing tag' };
    }
    return { ok: true };
  }
  const atIndex = trimmed.lastIndexOf('@');
  if (atIndex === -1 || atIndex === trimmed.length - 1) {
    return { ok: false, reason: 'Action reference is missing a version or commit SHA' };
  }
  const ref = trimmed.slice(atIndex + 1);
  if (requirePinSha) {
    if (FULL_SHA_PATTERN.test(ref)) {
      return { ok: true };
    }
    return {
      ok: false,
      reason: `Action reference '@${ref}' is not pinned to a full 40-character commit SHA`,
    };
  }
  if (MUTABLE_REFS.has(ref.toLowerCase())) {
    return { ok: false, reason: `Action reference '@${ref}' points to a mutable branch or tag` };
  }
  if (FULL_SHA_PATTERN.test(ref) || VERSION_TAG_PATTERN.test(ref)) {
    return { ok: true };
  }
  return {
    ok: false,
    reason: `Action reference '@${ref}' is not a version tag or full commit SHA`,
  };
}

function checkWorkflow(
  workflow: ParsedWorkflow,
  options: LintOptions,
  nextId: (prefix: string) => string,
): { findings: EvidenceFinding[]; parseFailed: boolean } {
  const findings: EvidenceFinding[] = [];
  if (workflow.parseErrors.length > 0 || !isRecord(workflow.data)) {
    const detail =
      workflow.parseErrors.length > 0
        ? workflow.parseErrors.join('; ')
        : 'Workflow file must contain a YAML mapping at the root';
    findings.push({
      id: nextId('yaml'),
      ruleId: 'cicd/invalid-yaml',
      severity: 'critical',
      title: 'Invalid workflow YAML',
      message: `${workflow.relativePath}: ${detail}`,
      location: { path: workflow.relativePath, line: 1 },
      remediation: 'Fix the YAML syntax errors so GitHub Actions can parse this workflow.',
    });
    return { findings, parseFailed: true };
  }

  const rootMap = getMapNode(workflow.doc.contents);
  const data = workflow.data;
  const onPair = findMapPair(rootMap, 'on');
  const onValue = data.on;
  const triggers = extractTriggers(onValue);
  const isPrWorkflow =
    triggers.includes('pull_request') || triggers.includes('pull_request_target');

  if (options.noCron === true && triggers.includes('schedule')) {
    const onMap = getMapNode(onPair?.value);
    const schedulePair = findMapPair(onMap, 'schedule');
    const line =
      getPairLine(schedulePair, workflow.lineCounter) ?? getPairLine(onPair, workflow.lineCounter);
    findings.push({
      id: nextId('cron'),
      ruleId: 'cicd/disallowed-cron',
      severity: 'high',
      title: 'Disallowed schedule trigger',
      message: `${workflow.relativePath} defines a 'schedule:' trigger, which is disallowed by policy.`,
      location: { path: workflow.relativePath, ...(line !== undefined ? { line } : {}) },
      remediation: 'Remove the schedule trigger or run without --no-cron.',
    });
  }

  const permissionsPair = findMapPair(rootMap, 'permissions');
  const topPermissions = data.permissions;
  const jobsPair = findMapPair(rootMap, 'jobs');
  const jobsMap = getMapNode(jobsPair?.value);
  const jobsData = isRecord(data.jobs) ? data.jobs : {};
  const jobEntries = Object.entries(jobsData);

  if (topPermissions === 'write-all') {
    const line = getPairLine(permissionsPair, workflow.lineCounter);
    findings.push({
      id: nextId('perm'),
      ruleId: 'cicd/overly-broad-permissions',
      severity: 'high',
      title: 'Overly broad workflow permissions',
      message: `${workflow.relativePath} grants 'permissions: write-all' at workflow level.`,
      location: { path: workflow.relativePath, ...(line !== undefined ? { line } : {}) },
      remediation: 'Grant only the minimal read/write scopes needed (for example, contents: read).',
    });
  } else if (topPermissions === undefined || topPermissions === null) {
    const allJobsDefinePermissions =
      jobEntries.length > 0 &&
      jobEntries.every(
        ([, jobVal]) =>
          isRecord(jobVal) && jobVal.permissions !== undefined && jobVal.permissions !== null,
      );
    if (!allJobsDefinePermissions) {
      findings.push({
        id: nextId('perm'),
        ruleId: 'cicd/missing-permissions',
        severity: 'high',
        title: 'Missing workflow permissions block',
        message: `${workflow.relativePath} does not declare a top-level 'permissions:' block.`,
        location: { path: workflow.relativePath, line: 1 },
        remediation: "Add an explicit top-level 'permissions: { contents: read }' block.",
      });
    }
  }

  if (isPrWorkflow) {
    const concurrencyPair = findMapPair(rootMap, 'concurrency');
    const concurrency = data.concurrency;
    if (concurrency === undefined) {
      findings.push({
        id: nextId('conc'),
        ruleId: 'cicd/missing-concurrency',
        severity: 'high',
        title: 'Missing concurrency cancellation on PR workflow',
        message: `${workflow.relativePath} runs on pull requests without a 'concurrency:' block.`,
        location: {
          path: workflow.relativePath,
          ...(getPairLine(onPair, workflow.lineCounter) !== undefined
            ? { line: getPairLine(onPair, workflow.lineCounter) }
            : {}),
        },
        remediation:
          'Add a concurrency group with cancel-in-progress: true to cancel superseded PR runs.',
      });
    } else if (isRecord(concurrency)) {
      const cancel = concurrency['cancel-in-progress'];
      const enabled =
        cancel === true || (typeof cancel === 'string' && cancel.trim().startsWith('${{'));
      if (!enabled) {
        const line = getPairLine(concurrencyPair, workflow.lineCounter);
        findings.push({
          id: nextId('conc'),
          ruleId: 'cicd/missing-concurrency',
          severity: 'high',
          title: 'PR workflow concurrency does not cancel in-progress runs',
          message: `${workflow.relativePath} defines 'concurrency:' without 'cancel-in-progress: true'.`,
          location: { path: workflow.relativePath, ...(line !== undefined ? { line } : {}) },
          remediation: 'Set cancel-in-progress: true in the concurrency block.',
        });
      }
    } else {
      const line = getPairLine(concurrencyPair, workflow.lineCounter);
      findings.push({
        id: nextId('conc'),
        ruleId: 'cicd/missing-concurrency',
        severity: 'high',
        title: 'PR workflow concurrency does not cancel in-progress runs',
        message: `${workflow.relativePath} uses shorthand 'concurrency:' without 'cancel-in-progress: true'.`,
        location: { path: workflow.relativePath, ...(line !== undefined ? { line } : {}) },
        remediation: 'Use the object form of concurrency with group and cancel-in-progress: true.',
      });
    }
  }

  let hasPathFilteredJobs = false;
  let hasAlwaysGateJob = false;

  for (const [jobId, jobValue] of jobEntries) {
    if (!isRecord(jobValue)) {
      continue;
    }
    const jobPair = findMapPair(jobsMap, jobId);
    const jobNode = getMapNode(jobPair?.value);

    if (jobValue.permissions === 'write-all') {
      const jobPermPair = findMapPair(jobNode, 'permissions');
      const line =
        getPairLine(jobPermPair, workflow.lineCounter) ??
        getPairLine(jobPair, workflow.lineCounter);
      findings.push({
        id: nextId('perm'),
        ruleId: 'cicd/overly-broad-permissions',
        severity: 'high',
        title: 'Overly broad job permissions',
        message: `${workflow.relativePath} job '${jobId}' grants 'permissions: write-all'.`,
        location: { path: workflow.relativePath, ...(line !== undefined ? { line } : {}) },
        remediation: 'Grant only the minimal permissions required for this job.',
      });
    }

    if (typeof jobValue.uses === 'string') {
      const check = isPinnedAction(jobValue.uses, options.requirePinSha === true);
      if (!check.ok) {
        const usesPair = findMapPair(jobNode, 'uses');
        const line =
          getPairLine(usesPair, workflow.lineCounter) ?? getPairLine(jobPair, workflow.lineCounter);
        findings.push({
          id: nextId('pin'),
          ruleId: 'cicd/unpinned-action',
          severity: 'high',
          title: 'Unpinned reusable workflow reference',
          message: `${workflow.relativePath} job '${jobId}' uses '${jobValue.uses}': ${check.reason}.`,
          location: { path: workflow.relativePath, ...(line !== undefined ? { line } : {}) },
          snippet: `uses: ${jobValue.uses}`,
          remediation:
            options.requirePinSha === true
              ? 'Pin the reference to a full 40-character commit SHA.'
              : 'Pin the reference to a version tag or full commit SHA.',
        });
      }
    }

    const jobIf = typeof jobValue.if === 'string' ? jobValue.if : undefined;
    const jobNeeds = normalizeNeeds(jobValue.needs);
    if (jobIf !== undefined) {
      if (FILTER_OUTPUT_REF_PATTERN.test(jobIf)) {
        hasPathFilteredJobs = true;
      }
      if (
        jobNeeds.length > 0 &&
        ALWAYS_GATE_PATTERN.test(jobIf) &&
        !FILTER_OUTPUT_REF_PATTERN.test(jobIf)
      ) {
        hasAlwaysGateJob = true;
      }
    }

    const stepsPair = findMapPair(jobNode, 'steps');
    const stepsSeq = isSeq(stepsPair?.value) ? stepsPair.value : undefined;
    const steps = Array.isArray(jobValue.steps) ? jobValue.steps : [];

    for (let idx = 0; idx < steps.length; idx += 1) {
      const step = steps[idx];
      if (!isRecord(step)) {
        continue;
      }
      const stepNode = getMapNode(stepsSeq?.items[idx]);

      if (typeof step.uses === 'string') {
        if (PATH_FILTER_ACTION_PATTERN.test(step.uses)) {
          hasPathFilteredJobs = true;
        }
        const check = isPinnedAction(step.uses, options.requirePinSha === true);
        if (!check.ok) {
          const usesPair = findMapPair(stepNode, 'uses');
          const line =
            getPairLine(usesPair, workflow.lineCounter) ??
            getNodeLine(stepNode as Node | undefined, workflow.lineCounter);
          findings.push({
            id: nextId('pin'),
            ruleId: 'cicd/unpinned-action',
            severity: 'high',
            title: 'Unpinned third-party action',
            message: `${workflow.relativePath} job '${jobId}' step ${idx + 1} uses '${step.uses}': ${check.reason}.`,
            location: { path: workflow.relativePath, ...(line !== undefined ? { line } : {}) },
            snippet: `uses: ${step.uses}`,
            remediation:
              options.requirePinSha === true
                ? 'Pin the action to a full 40-character commit SHA.'
                : 'Pin the action to a version tag (for example @v4) or a full 40-character commit SHA.',
          });
        }
      }

      if (typeof step.run === 'string') {
        EXPRESSION_PATTERN.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = EXPRESSION_PATTERN.exec(step.run)) !== null) {
          const expr = match[1] ?? '';
          const untrusted = UNTRUSTED_EVENT_PATTERN.exec(expr);
          if (untrusted !== null) {
            const runPair = findMapPair(stepNode, 'run');
            const line =
              getPairLine(runPair, workflow.lineCounter) ??
              getNodeLine(stepNode as Node | undefined, workflow.lineCounter);
            findings.push({
              id: nextId('interp'),
              ruleId: 'cicd/untrusted-interpolation',
              severity: 'critical',
              title: 'Untrusted expression interpolation in run script',
              message: `${workflow.relativePath} job '${jobId}' step ${idx + 1} interpolates '${untrusted[0]}' directly in a run script.`,
              location: { path: workflow.relativePath, ...(line !== undefined ? { line } : {}) },
              snippet: match[0],
              remediation:
                'Pass the GitHub expression via an environment variable in the step env block and quote it in the shell script.',
            });
          }
        }
      }
    }
  }

  if (isPrWorkflow) {
    let triggerHasPathFilter = false;
    if (isRecord(onValue)) {
      for (const triggerKey of ['pull_request', 'pull_request_target']) {
        const triggerCfg = onValue[triggerKey];
        if (isRecord(triggerCfg) && ('paths' in triggerCfg || 'paths-ignore' in triggerCfg)) {
          triggerHasPathFilter = true;
        }
      }
    }

    if (triggerHasPathFilter) {
      const line = getPairLine(onPair, workflow.lineCounter);
      findings.push({
        id: nextId('gate'),
        ruleId: 'cicd/missing-gate-job',
        severity: 'high',
        title: 'PR workflow uses trigger-level path filters without an always-running gate',
        message: `${workflow.relativePath} filters pull_request triggers with paths/paths-ignore, which skips the workflow on unmatched PRs.`,
        location: { path: workflow.relativePath, ...(line !== undefined ? { line } : {}) },
        remediation:
          'Remove paths/paths-ignore from on.pull_request, filter inside jobs, and add an always-running gate job with if: always().',
      });
    } else if (hasPathFilteredJobs && !hasAlwaysGateJob) {
      const line = getPairLine(jobsPair, workflow.lineCounter);
      findings.push({
        id: nextId('gate'),
        ruleId: 'cicd/missing-gate-job',
        severity: 'high',
        title: 'PR workflow with path-filtered jobs is missing an always-running gate job',
        message: `${workflow.relativePath} has path-filtered PR jobs but no gate job with needs and if: always().`,
        location: { path: workflow.relativePath, ...(line !== undefined ? { line } : {}) },
        remediation:
          'Add a final gate job that needs the filtered jobs and sets if: always() to report a stable required status check.',
      });
    }
  }

  return { findings, parseFailed: false };
}

export function lintRepository(repoPath: string, options: LintOptions = {}): LintResult {
  if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) {
    throw new CicdError(`repository path does not exist or is not a directory: ${repoPath}`, 2);
  }

  let counter = 0;
  const nextId = (prefix: string): string => {
    counter += 1;
    return `${prefix}-${counter}`;
  };

  const findings: EvidenceFinding[] = [];
  const workflowFiles = listWorkflowFiles(repoPath);
  let anyParseFailed = false;

  if (options.noDependabot === true) {
    for (const candidate of ['.github/dependabot.yml', '.github/dependabot.yaml']) {
      if (existsSync(join(repoPath, candidate))) {
        findings.push({
          id: nextId('dep'),
          ruleId: 'cicd/disallowed-dependabot',
          severity: 'high',
          title: 'Disallowed Dependabot configuration',
          message: `${candidate} exists, which is disallowed by --no-dependabot policy.`,
          location: { path: candidate, line: 1 },
          remediation: 'Remove the Dependabot configuration file or run without --no-dependabot.',
        });
      }
    }
  }

  for (const filePath of workflowFiles) {
    const parsed = parseWorkflowFile(repoPath, filePath);
    const result = checkWorkflow(parsed, options, nextId);
    if (result.parseFailed) {
      anyParseFailed = true;
    }
    findings.push(...result.findings);
  }

  const countByRules = (...ruleIds: string[]): number =>
    findings.filter((f) => ruleIds.includes(f.ruleId)).length;

  const checks: EvidenceCheck[] = [
    {
      id: 'yaml-syntax',
      name: 'Workflow YAML syntax',
      status: anyParseFailed ? 'error' : 'pass',
      details: anyParseFailed
        ? `${countByRules('cicd/invalid-yaml')} workflow file(s) failed YAML parsing`
        : `Parsed ${workflowFiles.length} workflow file(s)`,
    },
    {
      id: 'unpinned-actions',
      name: 'Pinned action references',
      status: countByRules('cicd/unpinned-action') > 0 ? 'fail' : 'pass',
      details: `${countByRules('cicd/unpinned-action')} violation(s)`,
    },
    {
      id: 'permissions',
      name: 'Explicit least-privilege permissions',
      status:
        countByRules('cicd/missing-permissions', 'cicd/overly-broad-permissions') > 0
          ? 'fail'
          : 'pass',
      details: `${countByRules('cicd/missing-permissions', 'cicd/overly-broad-permissions')} violation(s)`,
    },
    {
      id: 'concurrency',
      name: 'PR concurrency cancellation',
      status: countByRules('cicd/missing-concurrency') > 0 ? 'fail' : 'pass',
      details: `${countByRules('cicd/missing-concurrency')} violation(s)`,
    },
    {
      id: 'untrusted-interpolation',
      name: 'Safe expression interpolation in run scripts',
      status: countByRules('cicd/untrusted-interpolation') > 0 ? 'fail' : 'pass',
      details: `${countByRules('cicd/untrusted-interpolation')} violation(s)`,
    },
    {
      id: 'gate-jobs',
      name: 'Always-running gate job for path-filtered PR workflows',
      status: countByRules('cicd/missing-gate-job') > 0 ? 'fail' : 'pass',
      details: `${countByRules('cicd/missing-gate-job')} violation(s)`,
    },
  ];

  if (options.noCron === true) {
    checks.push({
      id: 'cron-policy',
      name: 'Disallowed schedule triggers',
      status: countByRules('cicd/disallowed-cron') > 0 ? 'fail' : 'pass',
      details: `${countByRules('cicd/disallowed-cron')} violation(s)`,
    });
  }

  if (options.noDependabot === true) {
    checks.push({
      id: 'dependabot-policy',
      name: 'Disallowed Dependabot config',
      status: countByRules('cicd/disallowed-dependabot') > 0 ? 'fail' : 'pass',
      details: `${countByRules('cicd/disallowed-dependabot')} violation(s)`,
    });
  }

  return {
    repoPath,
    workflowCount: workflowFiles.length,
    checks,
    findings,
  };
}
