import { describe, expect, it } from 'vitest';
import { auditRedirects } from '../src/core/redirects.js';
import type { HttpFetcher, HttpResponse } from '../src/core/types.js';

describe('auditRedirects', () => {
  it('passes on HTTP->HTTPS upgrade with consistent apex and www', async () => {
    const fetcher: HttpFetcher = async (url): Promise<HttpResponse> => {
      if (url === 'http://example.com/') {
        return {
          url,
          status: 301,
          headers: { location: 'https://example.com/' },
          body: '',
        };
      }
      if (url === 'https://www.example.com/') {
        return {
          url,
          status: 301,
          headers: { location: 'https://example.com/' },
          body: '',
        };
      }
      if (url === 'https://example.com/') {
        return { url, status: 200, headers: {}, body: 'ok' };
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const result = await auditRedirects('http://example.com/', { fetcher });
    expect(result.finalUrl).toBe('https://example.com/');
    expect(result.finalStatus).toBe(200);
    expect(result.hops).toHaveLength(2);
    expect(result.findings).toHaveLength(0);
    expect(result.checks.every((c) => c.status === 'pass')).toBe(true);
  });

  it('detects redirect loops', async () => {
    const fetcher: HttpFetcher = async (url) => {
      if (url === 'https://example.com/a') {
        return { url, status: 302, headers: { location: '/b' }, body: '' };
      }
      if (url === 'https://example.com/b') {
        return { url, status: 302, headers: { location: '/a' }, body: '' };
      }
      throw new Error('unreachable');
    };

    const result = await auditRedirects('https://example.com/a', { fetcher });
    expect(result.loopDetected).toBe(true);
    expect(result.checks.find((c) => c.id === 'redirects.no-loop')?.status).toBe('fail');
    expect(result.findings.some((f) => f.ruleId === 'redirects.loop-detected')).toBe(true);
  });

  it('enforces maxHops limit', async () => {
    const fetcher: HttpFetcher = async (url) => {
      const match = /\/step(\d+)$/.exec(url);
      if (match !== null) {
        const next = Number(match[1]) + 1;
        return {
          url,
          status: 302,
          headers: { location: `https://example.com/step${next}` },
          body: '',
        };
      }
      throw new Error('unreachable');
    };

    const result = await auditRedirects('https://example.com/step1', { maxHops: 2, fetcher });
    expect(result.maxHopsExceeded).toBe(true);
    expect(result.checks.find((c) => c.id === 'redirects.hop-count')?.status).toBe('fail');
    expect(result.findings.some((f) => f.ruleId === 'redirects.max-hops-exceeded')).toBe(true);
  });

  it('fails when plain HTTP does not upgrade to HTTPS and final status is not 200', async () => {
    const fetcher: HttpFetcher = async (url) => {
      if (url === 'http://example.org/') {
        return { url, status: 404, headers: {}, body: 'not found' };
      }
      throw new Error('unreachable');
    };

    const result = await auditRedirects('http://example.org/', { fetcher });
    expect(result.checks.find((c) => c.id === 'redirects.https-upgrade')?.status).toBe('fail');
    expect(result.checks.find((c) => c.id === 'redirects.final-status')?.status).toBe('fail');
    expect(result.findings.map((f) => f.ruleId)).toEqual(
      expect.arrayContaining(['redirects.no-https-upgrade', 'redirects.non-200-final']),
    );
  });

  it('rejects non-HTTP(S) redirect Location headers', async () => {
    const fetcher: HttpFetcher = async (url) => ({
      url,
      status: 302,
      headers: { location: 'file:///etc/passwd' },
      body: '',
    });

    const result = await auditRedirects('https://example.com/', { fetcher });
    const fetchCheck = result.checks.find((c) => c.id === 'redirects.fetch');
    expect(fetchCheck?.status).toBe('error');
    expect(fetchCheck?.details).toContain("unsupported redirect Location scheme 'file:'");
  });

  it('blocks redirects to loopback and private IP targets by default', async () => {
    const fetcher: HttpFetcher = async (url) => ({
      url,
      status: 302,
      headers: { location: 'http://127.0.0.1/admin' },
      body: '',
    });

    const result = await auditRedirects('https://example.com/', { fetcher });
    const fetchCheck = result.checks.find((c) => c.id === 'redirects.fetch');
    expect(fetchCheck?.status).toBe('error');
    expect(fetchCheck?.details).toContain('127.0.0.1');
  });
});
