import { describe, expect, it } from 'vitest';
import {
  CheckStatusSchema,
  EvidenceArtifactSchema,
  EvidenceCheckSchema,
  EvidenceEnvelopeSchema,
  EvidenceFindingSchema,
  SeveritySchema,
  computeEvidenceStatus,
  createEvidenceEnvelope,
  evidenceExitCode,
  type CreateEvidenceEnvelopeInput,
  type EvidenceCheck,
  type EvidenceFinding,
} from '../src/index.js';

function baseInput(
  overrides: Partial<CreateEvidenceEnvelopeInput> = {},
): CreateEvidenceEnvelopeInput {
  return {
    agent: 'audit-agent',
    agentVersion: '0.2.0',
    command: 'audit-agent scan https://example.com',
    target: 'https://example.com',
    revision: 'abc1234',
    startedAt: '2026-01-01T10:00:00.000Z',
    finishedAt: '2026-01-01T10:00:05.000Z',
    summary: 'Scan completed.',
    checks: [],
    findings: [],
    artifacts: [],
    ...overrides,
  };
}

describe('evidence schemas', () => {
  it('validates severity and check status enums', () => {
    expect(SeveritySchema.parse('critical')).toBe('critical');
    expect(SeveritySchema.parse('info')).toBe('info');
    expect(() => SeveritySchema.parse('urgent')).toThrow();

    expect(CheckStatusSchema.parse('pass')).toBe('pass');
    expect(CheckStatusSchema.parse('error')).toBe('error');
    expect(() => CheckStatusSchema.parse('unknown')).toThrow();
  });

  it('validates findings, checks and artifacts', () => {
    const finding = EvidenceFindingSchema.parse({
      id: 'f-1',
      ruleId: 'SEC-001',
      severity: 'high',
      title: 'Exposed token',
      message: 'Token found in config file.',
      location: { path: 'config.env', line: 12, column: 5 },
      snippet: 'API_KEY=redacted',
      remediation: 'Rotate the key.',
      metadata: { source: 'scanner' },
    });
    expect(finding.severity).toBe('high');

    const check = EvidenceCheckSchema.parse({
      id: 'c-1',
      name: 'secret-scan',
      status: 'fail',
      durationMs: 42,
      details: '1 finding',
    });
    expect(check.durationMs).toBe(42);

    const artifact = EvidenceArtifactSchema.parse({
      kind: 'report',
      path: 'reports/scan.json',
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      description: 'JSON evidence dump',
    });
    expect(artifact.kind).toBe('report');
  });
});

describe('computeEvidenceStatus and createEvidenceEnvelope', () => {
  it('computes pass when checks pass and no high/critical findings exist', () => {
    const checks: EvidenceCheck[] = [
      { id: 'c-1', name: 'lint', status: 'pass' },
      { id: 'c-2', name: 'optional', status: 'warn' },
      { id: 'c-3', name: 'slow', status: 'skip' },
    ];
    const findings: EvidenceFinding[] = [
      {
        id: 'f-1',
        ruleId: 'STYLE-1',
        severity: 'medium',
        title: 'Minor issue',
        message: 'Consider renaming.',
      },
    ];
    expect(computeEvidenceStatus(checks, findings)).toBe('pass');
    const envelope = createEvidenceEnvelope(baseInput({ checks, findings }));
    expect(envelope.schemaVersion).toBe('1.0');
    expect(envelope.status).toBe('pass');
    expect(evidenceExitCode(envelope)).toBe(0);
  });

  it('computes fail when any check fails', () => {
    const envelope = createEvidenceEnvelope(
      baseInput({
        checks: [{ id: 'c-1', name: 'unit-tests', status: 'fail' }],
      }),
    );
    expect(envelope.status).toBe('fail');
    expect(evidenceExitCode(envelope)).toBe(1);
  });

  it('computes fail when a high or critical finding is present', () => {
    const high = createEvidenceEnvelope(
      baseInput({
        checks: [{ id: 'c-1', name: 'scan', status: 'pass' }],
        findings: [
          {
            id: 'f-1',
            ruleId: 'R-1',
            severity: 'high',
            title: 'High issue',
            message: 'Fix this.',
          },
        ],
      }),
    );
    expect(high.status).toBe('fail');
    expect(evidenceExitCode(high)).toBe(1);

    const critical = createEvidenceEnvelope(
      baseInput({
        findings: [
          {
            id: 'f-2',
            ruleId: 'R-2',
            severity: 'critical',
            title: 'Critical issue',
            message: 'Fix immediately.',
          },
        ],
      }),
    );
    expect(critical.status).toBe('fail');
    expect(evidenceExitCode(critical)).toBe(1);
  });

  it('computes error when any check errors, taking precedence over fail', () => {
    const envelope = createEvidenceEnvelope(
      baseInput({
        checks: [
          { id: 'c-1', name: 'scan', status: 'fail' },
          { id: 'c-2', name: 'runner', status: 'error', details: 'binary missing' },
        ],
      }),
    );
    expect(envelope.status).toBe('error');
    expect(evidenceExitCode(envelope)).toBe(2);
  });

  it('allows overriding computed status explicitly', () => {
    const envelope = createEvidenceEnvelope(
      baseInput({
        checks: [{ id: 'c-1', name: 'scan', status: 'fail' }],
        status: 'pass',
      }),
    );
    expect(envelope.status).toBe('pass');
    expect(evidenceExitCode(envelope)).toBe(0);
  });

  it('redacts sensitive data across envelope fields when redact is enabled', () => {
    const secret = 'ghp_1234567890abcdefghij1234567890abcd';
    const envelope = createEvidenceEnvelope(
      baseInput({
        summary: `Found ${secret} in repo`,
        checks: [
          {
            id: 'c-1',
            name: 'scan',
            status: 'fail',
            details: `Authorization: Bearer ${secret}`,
            metadata: { apiKey: 'secret-value' },
          },
        ],
        findings: [
          {
            id: 'f-1',
            ruleId: 'SEC-1',
            severity: 'high',
            title: `Leaked ${secret}`,
            message: `Saw ${secret} on line 4`,
            snippet: `TOKEN=${secret}`,
            remediation: `Revoke ${secret}`,
            metadata: { password: 'raw-password', note: `ref ${secret}` },
          },
        ],
        artifacts: [
          {
            kind: 'log',
            path: 'out.log',
            description: `Captured ${secret}`,
            metadata: { token: 'abc' },
          },
        ],
        metadata: { secret: 'top-secret', safe: 'visible' },
      }),
      { redact: true },
    );

    expect(envelope.summary).toBe('Found [REDACTED] in repo');
    expect(envelope.checks[0]?.details).toBe('Authorization: Bearer [REDACTED]');
    expect(envelope.checks[0]?.metadata).toEqual({ apiKey: '[REDACTED]' });
    expect(envelope.findings[0]?.title).toBe('Leaked [REDACTED]');
    expect(envelope.findings[0]?.message).toBe('Saw [REDACTED] on line 4');
    expect(envelope.findings[0]?.snippet).toBe('TOKEN=[REDACTED]');
    expect(envelope.findings[0]?.remediation).toBe('Revoke [REDACTED]');
    expect(envelope.findings[0]?.metadata).toEqual({
      password: '[REDACTED]',
      note: 'ref [REDACTED]',
    });
    expect(envelope.artifacts[0]?.description).toBe('Captured [REDACTED]');
    expect(envelope.artifacts[0]?.metadata).toEqual({ token: '[REDACTED]' });
    expect(envelope.metadata).toEqual({ secret: '[REDACTED]', safe: 'visible' });
  });

  it('validates output strictly against EvidenceEnvelopeSchema', () => {
    expect(() =>
      createEvidenceEnvelope(
        baseInput({
          startedAt: 'not-a-timestamp',
        }),
      ),
    ).toThrow();

    const valid = createEvidenceEnvelope(baseInput());
    expect(EvidenceEnvelopeSchema.safeParse(valid).success).toBe(true);
  });
});
