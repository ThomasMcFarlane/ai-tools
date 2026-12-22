import { resolve } from 'node:path';
import {
  createEvidenceEnvelope,
  evidenceExitCode,
  type EnvelopeStatus,
  type EvidenceCheck,
  type EvidenceEnvelope,
  type EvidenceFinding,
  type ExecRunner,
  type Severity,
} from '@ai-tools/agent-kit';
import { VERSION } from '../version.js';
import { runDependencyChecks } from './deps.js';
import { scanDiff } from './diff.js';
import { scanFilesForSast } from './sast.js';
import { scanFilesForSecrets } from './secrets.js';
import { AGENT_NAME, collectTargetFiles, meetsSeverity } from './types.js';

export interface ScanExecutionResult {
  envelope: EvidenceEnvelope;
  exitCode: 0 | 1 | 2;
}

export interface ScanPathOptions {
  targetPath: string;
  cwd?: string;
  includeDeps?: boolean;
  failOn?: Severity;
  execRunner?: ExecRunner;
  now?: () => Date;
}

export interface ScanDiffEnvelopeOptions {
  cwd?: string;
  base?: string;
  head?: string;
  diffText?: string;
  failOn?: Severity;
  execRunner?: ExecRunner;
  now?: () => Date;
}

function checkStatusFromFindings(
  findings: readonly EvidenceFinding[],
  failOn: Severity,
): EvidenceCheck['status'] {
  if (findings.some((finding) => meetsSeverity(finding.severity, failOn))) {
    return 'fail';
  }
  return findings.length > 0 ? 'warn' : 'pass';
}

function computeStatusForThreshold(
  checks: readonly EvidenceCheck[],
  findings: readonly EvidenceFinding[],
  failOn: Severity,
): EnvelopeStatus {
  if (checks.some((check) => check.status === 'error')) {
    return 'error';
  }
  if (
    checks.some((check) => check.status === 'fail') ||
    findings.some((finding) => meetsSeverity(finding.severity, failOn))
  ) {
    return 'fail';
  }
  return 'pass';
}

function summariseFindings(findings: readonly EvidenceFinding[], failOn: Severity): string {
  if (findings.length === 0) {
    return 'No security findings detected.';
  }
  const failing = findings.filter((finding) => meetsSeverity(finding.severity, failOn)).length;
  return `${findings.length} finding(s) detected (${failing} at or above ${failOn}).`;
}

export async function runScan(opts: ScanPathOptions): Promise<ScanExecutionResult> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const failOn = opts.failOn ?? 'high';
  const targetAbs = resolve(opts.targetPath);

  const collected = collectTargetFiles(targetAbs, { baseDir: opts.cwd });
  const checks: EvidenceCheck[] = [];
  const findings: EvidenceFinding[] = [];

  const secretsStart = Date.now();
  const secretFindings = scanFilesForSecrets(collected.files);
  findings.push(...secretFindings);
  checks.push({
    id: 'security.secrets',
    name: 'Secret scan',
    status: checkStatusFromFindings(secretFindings, failOn),
    durationMs: Date.now() - secretsStart,
    details: `Scanned ${collected.files.length} file(s); ${secretFindings.length} secret finding(s).`,
  });

  const sastStart = Date.now();
  const sastFindings = scanFilesForSast(collected.files);
  findings.push(...sastFindings);
  checks.push({
    id: 'security.sast',
    name: 'Static pattern scan',
    status: checkStatusFromFindings(sastFindings, failOn),
    durationMs: Date.now() - sastStart,
    details: `Scanned ${collected.files.length} file(s); ${sastFindings.length} static finding(s).`,
  });

  if (opts.includeDeps === true) {
    const depsResult = await runDependencyChecks(targetAbs, {
      execRunner: opts.execRunner,
      failOn,
    });
    checks.push(...depsResult.checks);
    findings.push(...depsResult.findings);
  }

  const finishedAt = now().toISOString();
  const status = computeStatusForThreshold(checks, findings, failOn);
  const envelope = createEvidenceEnvelope(
    {
      agent: AGENT_NAME,
      agentVersion: VERSION,
      command: 'scan',
      target: targetAbs,
      startedAt,
      finishedAt,
      status,
      summary: summariseFindings(findings, failOn),
      checks,
      findings,
      artifacts: [],
      metadata: {
        failOn,
        filesScanned: collected.files.length,
        skippedBinary: collected.skippedBinary,
        skippedLarge: collected.skippedLarge,
      },
    },
    { redact: true },
  );

  return { envelope, exitCode: evidenceExitCode(envelope) };
}

export function runSecretsScan(
  opts: Omit<ScanPathOptions, 'includeDeps' | 'execRunner'>,
): ScanExecutionResult {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const failOn = opts.failOn ?? 'high';
  const targetAbs = resolve(opts.targetPath);

  const collected = collectTargetFiles(targetAbs, { baseDir: opts.cwd });
  const secretsStart = Date.now();
  const secretFindings = scanFilesForSecrets(collected.files);

  const checks: EvidenceCheck[] = [
    {
      id: 'security.secrets',
      name: 'Secret scan',
      status: checkStatusFromFindings(secretFindings, failOn),
      durationMs: Date.now() - secretsStart,
      details: `Scanned ${collected.files.length} file(s); ${secretFindings.length} secret finding(s).`,
    },
  ];

  const finishedAt = now().toISOString();
  const status = computeStatusForThreshold(checks, secretFindings, failOn);
  const envelope = createEvidenceEnvelope(
    {
      agent: AGENT_NAME,
      agentVersion: VERSION,
      command: 'secrets',
      target: targetAbs,
      startedAt,
      finishedAt,
      status,
      summary: summariseFindings(secretFindings, failOn),
      checks,
      findings: secretFindings,
      artifacts: [],
      metadata: {
        failOn,
        filesScanned: collected.files.length,
        skippedBinary: collected.skippedBinary,
        skippedLarge: collected.skippedLarge,
      },
    },
    { redact: true },
  );

  return { envelope, exitCode: evidenceExitCode(envelope) };
}

export async function runDepsScan(
  opts: Omit<ScanPathOptions, 'includeDeps'>,
): Promise<ScanExecutionResult> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const failOn = opts.failOn ?? 'high';
  const targetAbs = resolve(opts.targetPath);

  const depsResult = await runDependencyChecks(targetAbs, {
    execRunner: opts.execRunner,
    failOn,
  });

  const finishedAt = now().toISOString();
  const status = computeStatusForThreshold(depsResult.checks, depsResult.findings, failOn);
  const envelope = createEvidenceEnvelope(
    {
      agent: AGENT_NAME,
      agentVersion: VERSION,
      command: 'deps',
      target: targetAbs,
      startedAt,
      finishedAt,
      status,
      summary: summariseFindings(depsResult.findings, failOn),
      checks: depsResult.checks,
      findings: depsResult.findings,
      artifacts: [],
      metadata: {
        failOn,
      },
    },
    { redact: true },
  );

  return { envelope, exitCode: evidenceExitCode(envelope) };
}

export async function runDiffScan(
  opts: ScanDiffEnvelopeOptions = {},
): Promise<ScanExecutionResult> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const failOn = opts.failOn ?? 'high';

  const scanStart = Date.now();
  const diffResult = await scanDiff({
    cwd: opts.cwd,
    base: opts.base,
    head: opts.head,
    diffText: opts.diffText,
    execRunner: opts.execRunner,
  });
  const scanDuration = Date.now() - scanStart;

  const findings: EvidenceFinding[] = [...diffResult.secretFindings, ...diffResult.sastFindings];
  const checks: EvidenceCheck[] = [
    {
      id: 'security.diff.secrets',
      name: 'Diff secret scan',
      status: checkStatusFromFindings(diffResult.secretFindings, failOn),
      durationMs: scanDuration,
      details: `Scanned ${diffResult.addedLineCount} added line(s) across ${diffResult.filesScanned} file(s); ${diffResult.secretFindings.length} secret finding(s).`,
    },
    {
      id: 'security.diff.sast',
      name: 'Diff static pattern scan',
      status: checkStatusFromFindings(diffResult.sastFindings, failOn),
      durationMs: scanDuration,
      details: `Scanned ${diffResult.addedLineCount} added line(s) across ${diffResult.filesScanned} file(s); ${diffResult.sastFindings.length} static finding(s).`,
    },
  ];

  const finishedAt = now().toISOString();
  const status = computeStatusForThreshold(checks, findings, failOn);
  const envelope = createEvidenceEnvelope(
    {
      agent: AGENT_NAME,
      agentVersion: VERSION,
      command: 'diff',
      target: diffResult.targetLabel,
      startedAt,
      finishedAt,
      status,
      summary: summariseFindings(findings, failOn),
      checks,
      findings,
      artifacts: [],
      metadata: {
        failOn,
        filesScanned: diffResult.filesScanned,
        addedLines: diffResult.addedLineCount,
      },
    },
    { redact: true },
  );

  return { envelope, exitCode: evidenceExitCode(envelope) };
}
