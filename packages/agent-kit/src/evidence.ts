import { z } from 'zod';
import { redactObject, redactSecrets } from './redact.js';

export const SeveritySchema = z.enum(['critical', 'high', 'medium', 'low', 'info']);
export type Severity = z.infer<typeof SeveritySchema>;

export const CheckStatusSchema = z.enum(['pass', 'fail', 'warn', 'skip', 'error']);
export type CheckStatus = z.infer<typeof CheckStatusSchema>;

export const EnvelopeStatusSchema = z.enum(['pass', 'fail', 'error']);
export type EnvelopeStatus = z.infer<typeof EnvelopeStatusSchema>;

export const EvidenceLocationSchema = z.object({
  path: z.string().min(1).optional(),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional(),
  url: z.string().min(1).optional(),
});
export type EvidenceLocation = z.infer<typeof EvidenceLocationSchema>;

export const EvidenceFindingSchema = z.object({
  id: z.string().min(1),
  ruleId: z.string().min(1),
  severity: SeveritySchema,
  title: z.string().min(1),
  message: z.string().min(1),
  location: EvidenceLocationSchema.optional(),
  snippet: z.string().optional(),
  remediation: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
});
export type EvidenceFinding = z.infer<typeof EvidenceFindingSchema>;

export const EvidenceCheckSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  status: CheckStatusSchema,
  durationMs: z.number().nonnegative().optional(),
  details: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
});
export type EvidenceCheck = z.infer<typeof EvidenceCheckSchema>;

export const EvidenceArtifactSchema = z.object({
  kind: z.string().min(1),
  path: z.string().min(1),
  sha256: z.string().min(1).optional(),
  description: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
});
export type EvidenceArtifact = z.infer<typeof EvidenceArtifactSchema>;

export const EvidenceEnvelopeSchema = z.object({
  schemaVersion: z.literal('1.0'),
  agent: z.string().min(1),
  agentVersion: z.string().min(1),
  command: z.string().min(1),
  target: z.string().min(1),
  revision: z.string().min(1).optional(),
  startedAt: z.string().datetime({ offset: true }),
  finishedAt: z.string().datetime({ offset: true }),
  status: EnvelopeStatusSchema,
  summary: z.string(),
  checks: z.array(EvidenceCheckSchema),
  findings: z.array(EvidenceFindingSchema),
  artifacts: z.array(EvidenceArtifactSchema),
  metadata: z.record(z.unknown()).optional(),
});
export type EvidenceEnvelope = z.infer<typeof EvidenceEnvelopeSchema>;

export interface CreateEvidenceEnvelopeInput {
  agent: string;
  agentVersion: string;
  command: string;
  target: string;
  revision?: string;
  startedAt: string;
  finishedAt: string;
  status?: EnvelopeStatus;
  summary: string;
  checks: EvidenceCheck[];
  findings: EvidenceFinding[];
  artifacts: EvidenceArtifact[];
  metadata?: Record<string, unknown>;
}

export interface CreateEvidenceEnvelopeOptions {
  redact?: boolean;
  extraRedactPatterns?: readonly RegExp[];
}

export function computeEvidenceStatus(
  checks: readonly EvidenceCheck[],
  findings: readonly EvidenceFinding[],
): EnvelopeStatus {
  if (checks.some((check) => check.status === 'error')) {
    return 'error';
  }
  if (
    checks.some((check) => check.status === 'fail') ||
    findings.some((finding) => finding.severity === 'critical' || finding.severity === 'high')
  ) {
    return 'fail';
  }
  return 'pass';
}

function redactLocation(
  location: EvidenceLocation,
  extraPatterns?: readonly RegExp[],
): EvidenceLocation {
  return {
    ...location,
    ...(location.path !== undefined ? { path: redactSecrets(location.path, extraPatterns) } : {}),
    ...(location.url !== undefined ? { url: redactSecrets(location.url, extraPatterns) } : {}),
  };
}

function redactFinding(
  finding: EvidenceFinding,
  extraPatterns?: readonly RegExp[],
): EvidenceFinding {
  return {
    ...finding,
    title: redactSecrets(finding.title, extraPatterns),
    message: redactSecrets(finding.message, extraPatterns),
    ...(finding.location !== undefined
      ? { location: redactLocation(finding.location, extraPatterns) }
      : {}),
    ...(finding.snippet !== undefined
      ? { snippet: redactSecrets(finding.snippet, extraPatterns) }
      : {}),
    ...(finding.remediation !== undefined
      ? { remediation: redactSecrets(finding.remediation, extraPatterns) }
      : {}),
    ...(finding.metadata !== undefined
      ? { metadata: redactObject(finding.metadata, extraPatterns) }
      : {}),
  };
}

function redactCheck(check: EvidenceCheck, extraPatterns?: readonly RegExp[]): EvidenceCheck {
  return {
    ...check,
    ...(check.details !== undefined
      ? { details: redactSecrets(check.details, extraPatterns) }
      : {}),
    ...(check.metadata !== undefined
      ? { metadata: redactObject(check.metadata, extraPatterns) }
      : {}),
  };
}

function redactArtifact(
  artifact: EvidenceArtifact,
  extraPatterns?: readonly RegExp[],
): EvidenceArtifact {
  return {
    ...artifact,
    ...(artifact.description !== undefined
      ? { description: redactSecrets(artifact.description, extraPatterns) }
      : {}),
    ...(artifact.metadata !== undefined
      ? { metadata: redactObject(artifact.metadata, extraPatterns) }
      : {}),
  };
}

export function createEvidenceEnvelope(
  input: CreateEvidenceEnvelopeInput,
  opts: CreateEvidenceEnvelopeOptions = {},
): EvidenceEnvelope {
  const shouldRedact = opts.redact ?? false;
  const extraPatterns = opts.extraRedactPatterns;
  const status = input.status ?? computeEvidenceStatus(input.checks, input.findings);

  const raw: EvidenceEnvelope = {
    schemaVersion: '1.0',
    agent: input.agent,
    agentVersion: input.agentVersion,
    command: shouldRedact ? redactSecrets(input.command, extraPatterns) : input.command,
    target: shouldRedact ? redactSecrets(input.target, extraPatterns) : input.target,
    ...(input.revision !== undefined ? { revision: input.revision } : {}),
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    status,
    summary: shouldRedact ? redactSecrets(input.summary, extraPatterns) : input.summary,
    checks: shouldRedact
      ? input.checks.map((check) => redactCheck(check, extraPatterns))
      : input.checks,
    findings: shouldRedact
      ? input.findings.map((finding) => redactFinding(finding, extraPatterns))
      : input.findings,
    artifacts: shouldRedact
      ? input.artifacts.map((artifact) => redactArtifact(artifact, extraPatterns))
      : input.artifacts,
    ...(input.metadata !== undefined
      ? {
          metadata: shouldRedact ? redactObject(input.metadata, extraPatterns) : input.metadata,
        }
      : {}),
  };

  return EvidenceEnvelopeSchema.parse(raw);
}

export function evidenceExitCode(envelope: Pick<EvidenceEnvelope, 'status'>): 0 | 1 | 2 {
  switch (envelope.status) {
    case 'pass':
      return 0;
    case 'fail':
      return 1;
    case 'error':
      return 2;
  }
}
