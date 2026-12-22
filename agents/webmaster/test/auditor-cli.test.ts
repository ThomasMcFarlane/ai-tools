import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EvidenceEnvelopeSchema } from '@ai-tools/agent-kit';
import { run, type CliDeps } from '../src/cli/index.js';
import type { DnsResolver } from '../src/core/dns.js';
import type { TlsProbe } from '../src/core/tls.js';
import type { HttpFetcher, HttpResponse } from '../src/core/types.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');

const HEALTHY_HTML = `<!doctype html>
<html lang="en">
<head>
  <title>Example Domain - Production Site</title>
  <meta name="description" content="Example Domain provides documentation and services for webmaster integration tests." />
  <link rel="canonical" href="https://example.com/" />
  <meta property="og:title" content="Example Domain" />
  <meta property="og:description" content="Example Domain description" />
  <meta property="og:image" content="https://example.com/img.png" />
  <meta property="og:url" content="https://example.com/" />
  <meta name="twitter:card" content="summary" />
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization"}</script>
</head>
<body><h1>Example Domain</h1></body>
</html>`;

function makeHealthyDeps(): Partial<CliDeps> {
  const dnsResolver: DnsResolver = {
    resolve4: async () => ['93.184.216.34'],
    resolve6: async () => ['2606:2800:220:1:248:1893:25c8:1946'],
    resolveCname: async () => [],
    resolveMx: async () => [{ exchange: 'mail.example.com', priority: 10 }],
    resolveTxt: async (host) =>
      host.startsWith('_dmarc.') ? [['v=DMARC1; p=reject']] : [['v=spf1 -all']],
    resolveCaa: async () => [{ critical: 0, issue: 'letsencrypt.org' }],
  };

  const tlsProbe: TlsProbe = async () => ({
    subjectCN: 'example.com',
    altNames: ['example.com'],
    issuer: 'Example CA',
    validFrom: '2026-01-01T00:00:00.000Z',
    validTo: '2026-12-01T00:00:00.000Z',
    protocol: 'TLSv1.3',
    authorized: true,
  });

  const fetcher: HttpFetcher = async (url): Promise<HttpResponse> => {
    if (url === 'http://example.com/') {
      return { url, status: 301, headers: { location: 'https://example.com/' }, body: '' };
    }
    if (url === 'https://www.example.com/') {
      return { url, status: 301, headers: { location: 'https://example.com/' }, body: '' };
    }
    if (url === 'https://example.com/') {
      return {
        url,
        status: 200,
        headers: {
          'strict-transport-security': 'max-age=31536000; includeSubDomains',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'self'",
          'referrer-policy': 'strict-origin-when-cross-origin',
        },
        body: HEALTHY_HTML,
      };
    }
    if (url === 'https://example.com/robots.txt') {
      return {
        url,
        status: 200,
        headers: {},
        body: 'User-agent: *\nSitemap: https://example.com/sitemap.xml\n',
      };
    }
    if (url === 'https://example.com/sitemap.xml') {
      return {
        url,
        status: 200,
        headers: {},
        body: '<urlset><url><loc>https://example.com/</loc></url></urlset>',
      };
    }
    throw new Error(`unexpected URL: ${url}`);
  };

  return {
    dnsResolver,
    tlsProbe,
    fetcher,
    now: () => NOW,
  };
}

describe('webmaster CLI & EvidenceEnvelope', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 0 and emits a valid EvidenceEnvelope for a healthy audit', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(['node', 'webmaster', 'audit', 'https://example.com/', '--json'], {
      ...makeHealthyDeps(),
      print: (line) => out.push(line),
      printErr: (line) => err.push(line),
    });

    expect(code).toBe(0);
    expect(err).toHaveLength(0);
    const parsed = EvidenceEnvelopeSchema.parse(JSON.parse(out.join('\n')));
    expect(parsed.agent).toBe('webmaster');
    expect(parsed.command).toBe('audit');
    expect(parsed.status).toBe('pass');
    expect(parsed.checks.length).toBeGreaterThanOrEqual(15);
  });

  it('exits 1 when a check fails (expired TLS certificate)', async () => {
    const out: string[] = [];
    const code = await run(['node', 'webmaster', 'tls', 'https://example.com/', '--json'], {
      ...makeHealthyDeps(),
      tlsProbe: async () => ({
        subjectCN: 'example.com',
        altNames: ['example.com'],
        validFrom: '2025-01-01T00:00:00.000Z',
        validTo: '2026-05-01T00:00:00.000Z',
        protocol: 'TLSv1.3',
      }),
      print: (line) => out.push(line),
      printErr: () => undefined,
    });

    expect(code).toBe(1);
    const parsed = EvidenceEnvelopeSchema.parse(JSON.parse(out.join('\n')));
    expect(parsed.status).toBe('fail');
  });

  it('exits 2 when a probe errors or CLI arguments are invalid', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const errorCode = await run(['node', 'webmaster', 'tls', 'https://example.com/', '--json'], {
      ...makeHealthyDeps(),
      tlsProbe: async () => {
        throw new Error('handshake failed');
      },
      print: (line) => out.push(line),
      printErr: (line) => err.push(line),
    });
    expect(errorCode).toBe(2);
    const parsed = EvidenceEnvelopeSchema.parse(JSON.parse(out.join('\n')));
    expect(parsed.status).toBe('error');

    const badArgCode = await run(
      ['node', 'webmaster', 'tls', 'https://example.com/', '--min-days', '0'],
      {
        print: () => undefined,
        printErr: (line) => err.push(line),
      },
    );
    expect(badArgCode).toBe(2);
  });

  it('stores and lists learnings via AI_TOOLS_WEBMASTER_STATE_DIR', async () => {
    const base = mkdtempSync(join(tmpdir(), 'webmaster-test-'));
    tempDirs.push(base);
    const stateDir = join(base, 'state');
    const memoryDir = join(base, 'memory');
    const env = { ...process.env, AI_TOOLS_WEBMASTER_STATE_DIR: stateDir };

    const addOut: string[] = [];
    const addCode = await run(
      [
        'node',
        'webmaster',
        'learnings',
        'add',
        '--kind',
        'note',
        '--site',
        'example.com',
        '--key',
        'tls.provider',
        '--value',
        'edge-cdn',
        '--json',
      ],
      {
        env,
        memoryDir,
        now: () => NOW,
        print: (line) => addOut.push(line),
        printErr: () => undefined,
      },
    );
    expect(addCode).toBe(0);
    const added = JSON.parse(addOut.join('\n')) as { key: string; site: string; value: string };
    expect(added.key).toBe('tls.provider');
    expect(added.site).toBe('example.com');
    expect(added.value).toBe('edge-cdn');

    const listOut: string[] = [];
    const listCode = await run(
      ['node', 'webmaster', 'learnings', 'list', '--site', 'example.com', '--json'],
      {
        env,
        memoryDir,
        now: () => NOW,
        print: (line) => listOut.push(line),
        printErr: () => undefined,
      },
    );
    expect(listCode).toBe(0);
    const listed = JSON.parse(listOut.join('\n')) as Array<{ key: string }>;
    expect(listed).toHaveLength(1);
    expect(listed[0]?.key).toBe('tls.provider');
  });

  it('redacts secrets in EvidenceEnvelope output', async () => {
    const secretToken = 'ghp_1234567890abcdefghij1234567890abcd';
    const secretPassword = 'super-secret-password-value';
    const out: string[] = [];
    const code = await run(
      [
        'node',
        'webmaster',
        'seo',
        `https://user:${secretPassword}@example.com/?api_key=${secretToken}`,
        '--json',
      ],
      {
        ...makeHealthyDeps(),
        fetcher: async (url) => {
          if (url.includes('/robots.txt')) {
            return { url, status: 404, headers: {}, body: '' };
          }
          if (url.includes('/sitemap.xml')) {
            return { url, status: 404, headers: {}, body: '' };
          }
          return {
            url,
            status: 200,
            headers: {},
            body: `<html><head><title>Leaked ${secretToken}</title></head><body><h1>Home</h1></body></html>`,
          };
        },
        print: (line) => out.push(line),
        printErr: () => undefined,
      },
    );

    expect(code).toBe(0);
    const rawOutput = out.join('\n');
    expect(rawOutput).not.toContain(secretToken);
    expect(rawOutput).not.toContain(secretPassword);
    expect(rawOutput).toContain('[REDACTED]');
    const parsed = EvidenceEnvelopeSchema.parse(JSON.parse(rawOutput));
    expect(parsed.target).toContain('[REDACTED]');
  });
});
