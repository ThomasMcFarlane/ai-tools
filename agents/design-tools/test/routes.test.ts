import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EvidenceEnvelopeSchema } from '@ai-tools/agent-kit';
import { afterEach, describe, expect, it } from 'vitest';
import { DesignAuditor } from '../src/core/auditor.js';
import {
  loadRouteManifest,
  parseSimpleYamlManifest,
  runRouteAudit,
  type HttpFetcher,
} from '../src/core/routes.js';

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

  it('parses YAML manifests with nested links and zero-indented route items', () => {
    const indentedYaml = [
      'baseUrl: https://example.com',
      'routes:',
      '  - path: /docs',
      '    kind: collection',
      '    links:',
      '      - /docs/getting-started',
      '      - /docs/api',
      '  - path: /about',
    ].join('\n');

    const parsedIndented = parseSimpleYamlManifest(indentedYaml) as {
      baseUrl: string;
      routes: Array<{ path: string; links?: string[] }>;
    };
    expect(parsedIndented.routes).toHaveLength(2);
    expect(parsedIndented.routes[0]?.links).toEqual(['/docs/getting-started', '/docs/api']);
    expect(parsedIndented.routes[1]?.path).toBe('/about');

    const zeroIndentedYaml = [
      'baseUrl: https://example.com',
      'routes:',
      '- path: /home',
      '  links:',
      '  - /pricing',
      '- path: /contact',
    ].join('\n');

    const parsedZero = parseSimpleYamlManifest(zeroIndentedYaml) as {
      routes: Array<{ path: string; links?: string[] }>;
    };
    expect(parsedZero.routes).toHaveLength(2);
    expect(parsedZero.routes[0]?.links).toEqual(['/pricing']);
    expect(parsedZero.routes[1]?.path).toBe('/contact');
  });

  it('preserves full URL for cross-origin entries in URL lists', () => {
    const manifest = loadRouteManifest(
      'https://example.com/docs, https://api.example.org/v1/health',
    );
    expect(manifest.baseUrl).toBe('https://example.com');
    expect(manifest.routes[0]?.path).toBe('/docs');
    expect(manifest.routes[1]?.path).toBe('https://api.example.org/v1/health');
  });

  it('extracts HTML links with --check-links case-insensitively and strips fragments', async () => {
    const fetched: string[] = [];
    const fetcher: HttpFetcher = async (url) => {
      fetched.push(url);
      if (url === 'https://example.com/home') {
        return {
          url,
          status: 200,
          text: [
            '<A HREF="/guide#install">Guide</A>',
            '<a href="https://example.com/broken#top">Broken</a>',
            '<a href="#local-only">Skip</a>',
            '<a href="mailto:test@example.com">Mail</a>',
          ].join(''),
          headers: {},
        };
      }
      if (url === 'https://example.com/broken') {
        return { url, status: 404, text: 'Not Found', headers: {} };
      }
      return { url, status: 200, text: 'ok', headers: {} };
    };

    const result = await runRouteAudit(
      { baseUrl: 'https://example.com', routes: [{ path: '/home' }] },
      { fetcher, checkLinks: true },
    );

    expect(fetched).toEqual([
      'https://example.com/home',
      'https://example.com/guide',
      'https://example.com/broken',
    ]);
    expect(result.findings.map((f) => f.ruleId)).toContain('routes.broken-link');
  });
});
