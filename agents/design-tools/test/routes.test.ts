import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EvidenceEnvelopeSchema } from '@ai-tools/agent-kit';
import { afterEach, describe, expect, it } from 'vitest';
import { DesignAuditor } from '../src/core/auditor.js';
import type { HttpFetcher } from '../src/core/routes.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('route contract checker', () => {
  it('passes valid YAML manifest with healthy HTTP responses', async () => {
    const yamlPath = resolve('test/fixtures/routes.yaml');
    const fetcher: HttpFetcher = async (url) => ({
      url,
      status: 200,
      text: '<html><body>ok</body></html>',
      headers: {},
    });

    const auditor = new DesignAuditor({
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      fetcher,
    });

    const result = await auditor.auditRoutes(yamlPath);
    expect(result.exitCode).toBe(0);
    expect(result.envelope.status).toBe('pass');
    expect(result.envelope.findings).toHaveLength(0);
    expect(() => EvidenceEnvelopeSchema.parse(result.envelope)).not.toThrow();
  });

  it('flags identity in query string, filter in path, history contract mismatch and broken links', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'design-tools-routes-'));
    tempDirs.push(dir);
    const manifestPath = join(dir, 'routes.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        baseUrl: 'https://example.com',
        routes: [
          {
            path: '/emails?id=42',
            kind: 'content',
            history: 'replace',
            expectedStatus: 200,
          },
          {
            path: '/items/filter/active',
            kind: 'filter',
            history: 'push',
            expectedStatus: 200,
            links: ['/missing-page'],
          },
        ],
      }),
    );

    const fetcher: HttpFetcher = async (url) => {
      if (url.endsWith('/missing-page')) {
        return { url, status: 404, text: 'Not Found', headers: {} };
      }
      return { url, status: 200, text: '<html><body>ok</body></html>', headers: {} };
    };

    const auditor = new DesignAuditor({
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      fetcher,
    });

    const result = await auditor.auditRoutes(manifestPath);
    expect(result.exitCode).toBe(1);
    expect(result.envelope.status).toBe('fail');
    const ruleIds = result.envelope.findings.map((f) => f.ruleId);
    expect(ruleIds).toContain('routes.identity-in-query');
    expect(ruleIds).toContain('routes.filter-in-path');
    expect(ruleIds).toContain('routes.history-contract');
    expect(ruleIds).toContain('routes.broken-link');
    expect(() => EvidenceEnvelopeSchema.parse(result.envelope)).not.toThrow();
  });

  it('returns exit code 2 when manifest path does not exist or network fails', async () => {
    const auditor = new DesignAuditor({
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      fetcher: async () => {
        throw new Error('ECONNREFUSED');
      },
    });

    const missing = await auditor.auditRoutes('/nonexistent/manifest.json');
    expect(missing.exitCode).toBe(2);
    expect(missing.envelope.status).toBe('error');

    const netErr = await auditor.auditRoutes('https://example.com/articles/1');
    expect(netErr.exitCode).toBe(2);
    expect(netErr.envelope.status).toBe('error');
  });
});
