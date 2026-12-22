import { resolve } from 'node:path';
import { EvidenceEnvelopeSchema } from '@ai-tools/agent-kit';
import { describe, expect, it } from 'vitest';
import { DesignAuditor } from '../src/core/auditor.js';
import { auditHtmlContent, runStaticAudit } from '../src/core/static-audit.js';

describe('static HTML and CSS audit', () => {
  it('passes clean fixture directory with exit code 0', async () => {
    const goodDir = resolve('test/fixtures/good');
    const auditor = new DesignAuditor({ now: () => new Date('2026-01-01T00:00:00.000Z') });
    const result = await auditor.auditTarget(goodDir);

    expect(result.exitCode).toBe(0);
    expect(result.envelope.status).toBe('pass');
    expect(result.envelope.findings).toHaveLength(0);
    expect(() => EvidenceEnvelopeSchema.parse(result.envelope)).not.toThrow();
  });

  it('flags zoom disabled, missing img alt, empty button, outline: none trap and fixed width overflow', async () => {
    const badDir = resolve('test/fixtures/bad');
    const auditor = new DesignAuditor({ now: () => new Date('2026-01-01T00:00:00.000Z') });
    const result = await auditor.auditTarget(badDir);

    expect(result.exitCode).toBe(1);
    expect(result.envelope.status).toBe('fail');
    const ruleIds = result.envelope.findings.map((f) => f.ruleId);
    expect(ruleIds).toContain('html.zoom-disabled');
    expect(ruleIds).toContain('html.img-missing-alt');
    expect(ruleIds).toContain('html.empty-interactive-name');
    expect(ruleIds).toContain('css.outline-none-trap');
    expect(ruleIds).toContain('css.fixed-width-overflow');
    expect(() => EvidenceEnvelopeSchema.parse(result.envelope)).not.toThrow();
  });

  it('detects missing viewport meta tag in HTML documents', () => {
    const findings = auditHtmlContent(
      'page.html',
      '<!doctype html><html><head><title>No meta</title></head><body></body></html>',
    );
    expect(findings.map((f) => f.ruleId)).toContain('html.missing-viewport-meta');
  });

  it('returns exit code 2 when target path does not exist', async () => {
    const auditor = new DesignAuditor({ now: () => new Date('2026-01-01T00:00:00.000Z') });
    const result = await auditor.auditTarget('/path/that/does/not/exist');
    expect(result.exitCode).toBe(2);
    expect(result.envelope.status).toBe('error');
    expect(() => runStaticAudit('/path/that/does/not/exist')).toThrow(/does not exist/);
  });
});
