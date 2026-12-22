import { describe, expect, it } from 'vitest';
import { auditTls, matchesCertHostname, type TlsCertInfo, type TlsProbe } from '../src/core/tls.js';
import type { HttpFetcher } from '../src/core/types.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');

function daysFromNow(days: number): string {
  return new Date(NOW.getTime() + days * 86_400_000).toISOString();
}

const fullSecurityHeadersFetcher: HttpFetcher = async (url) => ({
  url,
  status: 200,
  headers: {
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'self'",
    'referrer-policy': 'strict-origin-when-cross-origin',
  },
  body: '<html></html>',
});

function makeCert(overrides: Partial<TlsCertInfo> = {}): TlsCertInfo {
  return {
    subjectCN: 'example.com',
    altNames: ['example.com', '*.example.com'],
    issuer: 'Example CA',
    validFrom: daysFromNow(-30),
    validTo: daysFromNow(60),
    protocol: 'TLSv1.3',
    authorized: true,
    ...overrides,
  };
}

describe('matchesCertHostname', () => {
  it('matches exact and single-level wildcard SANs', () => {
    const cert = makeCert({ altNames: ['example.com', '*.example.com'] });
    expect(matchesCertHostname('example.com', cert)).toBe(true);
    expect(matchesCertHostname('www.example.com', cert)).toBe(true);
    expect(matchesCertHostname('a.b.example.com', cert)).toBe(false);
    expect(matchesCertHostname('example.org', cert)).toBe(false);
  });
});

describe('auditTls', () => {
  it('passes when certificate, protocol and security headers are healthy', async () => {
    const probe: TlsProbe = async () => makeCert();
    const result = await auditTls('https://example.com', {
      probe,
      fetcher: fullSecurityHeadersFetcher,
      now: () => NOW,
    });
    expect(result.findings).toHaveLength(0);
    expect(result.checks.every((c) => c.status === 'pass')).toBe(true);
    expect(result.daysRemaining).toBe(60);
  });

  it('warns when certificate expires in less than 30 days', async () => {
    const probe: TlsProbe = async () => makeCert({ validTo: daysFromNow(20) });
    const result = await auditTls('https://example.com', {
      probe,
      fetcher: fullSecurityHeadersFetcher,
      now: () => NOW,
    });
    expect(result.checks.find((c) => c.id === 'tls.cert-expiry')?.status).toBe('warn');
    expect(result.findings.some((f) => f.ruleId === 'tls.cert-expiry-warning')).toBe(true);
  });

  it('fails when certificate expires in less than 7 days or custom minDays', async () => {
    const probe: TlsProbe = async () => makeCert({ validTo: daysFromNow(5) });
    const result = await auditTls('https://example.com', {
      probe,
      fetcher: fullSecurityHeadersFetcher,
      now: () => NOW,
    });
    expect(result.checks.find((c) => c.id === 'tls.cert-expiry')?.status).toBe('fail');
    expect(result.findings.some((f) => f.ruleId === 'tls.cert-expiring-soon')).toBe(true);

    const customProbe: TlsProbe = async () => makeCert({ validTo: daysFromNow(12) });
    const customRes = await auditTls('https://example.com', {
      minDays: 14,
      probe: customProbe,
      fetcher: fullSecurityHeadersFetcher,
      now: () => NOW,
    });
    expect(customRes.checks.find((c) => c.id === 'tls.cert-expiry')?.status).toBe('fail');
  });

  it('fails with critical finding when certificate is expired', async () => {
    const probe: TlsProbe = async () => makeCert({ validTo: daysFromNow(-2) });
    const result = await auditTls('https://example.com', {
      probe,
      fetcher: fullSecurityHeadersFetcher,
      now: () => NOW,
    });
    expect(result.checks.find((c) => c.id === 'tls.cert-expiry')?.status).toBe('fail');
    expect(result.findings.find((f) => f.ruleId === 'tls.cert-expired')?.severity).toBe('critical');
  });

  it('fails on hostname mismatch and weak protocol, warns on missing headers', async () => {
    const probe: TlsProbe = async () =>
      makeCert({
        subjectCN: 'other.example.org',
        altNames: ['other.example.org'],
        protocol: 'TLSv1.1',
      });
    const bareFetcher: HttpFetcher = async (url) => ({
      url,
      status: 200,
      headers: {},
      body: '',
    });
    const result = await auditTls('https://example.com', {
      probe,
      fetcher: bareFetcher,
      now: () => NOW,
    });
    expect(result.checks.find((c) => c.id === 'tls.hostname-match')?.status).toBe('fail');
    expect(result.checks.find((c) => c.id === 'tls.protocol')?.status).toBe('fail');
    expect(result.checks.find((c) => c.id === 'tls.header-hsts')?.status).toBe('warn');
    expect(result.checks.find((c) => c.id === 'tls.header-x-content-type-options')?.status).toBe(
      'warn',
    );
    expect(result.checks.find((c) => c.id === 'tls.header-csp')?.status).toBe('warn');
    expect(result.checks.find((c) => c.id === 'tls.header-referrer-policy')?.status).toBe('warn');
  });

  it('returns error check when TLS probe throws', async () => {
    const probe: TlsProbe = async () => {
      throw new Error('ECONNREFUSED');
    };
    const result = await auditTls('https://example.com', { probe, now: () => NOW });
    expect(result.checks.find((c) => c.id === 'tls.connection')?.status).toBe('error');
  });

  it('fails tls.cert-trust with high finding when certificate is untrusted', async () => {
    const probe: TlsProbe = async () =>
      makeCert({
        authorized: false,
        authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT',
      });
    const result = await auditTls('https://example.com', {
      probe,
      fetcher: fullSecurityHeadersFetcher,
      now: () => NOW,
    });
    const trustCheck = result.checks.find((c) => c.id === 'tls.cert-trust');
    expect(trustCheck?.status).toBe('fail');
    expect(trustCheck?.details).toContain('DEPTH_ZERO_SELF_SIGNED_CERT');
    const trustFinding = result.findings.find((f) => f.ruleId === 'tls.cert-untrusted');
    expect(trustFinding?.severity).toBe('high');
    expect(trustFinding?.message).toContain('DEPTH_ZERO_SELF_SIGNED_CERT');
  });

  it('fails when certificate validFrom is in the future', async () => {
    const probe: TlsProbe = async () =>
      makeCert({
        validFrom: daysFromNow(5),
        validTo: daysFromNow(90),
      });
    const result = await auditTls('https://example.com', {
      probe,
      fetcher: fullSecurityHeadersFetcher,
      now: () => NOW,
    });
    expect(result.checks.find((c) => c.id === 'tls.cert-expiry')?.status).toBe('fail');
    expect(result.findings.find((f) => f.ruleId === 'tls.cert-not-yet-valid')?.severity).toBe(
      'high',
    );
  });

  it('accepts quoted HSTS max-age values and uses custom warnDays in expiry warning title', async () => {
    const probe: TlsProbe = async () => makeCert({ validTo: daysFromNow(40) });
    const quotedHstsFetcher: HttpFetcher = async (url) => ({
      url,
      status: 200,
      headers: {
        'strict-transport-security': 'max-age="31536000"; includeSubDomains',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'self'",
        'referrer-policy': 'strict-origin-when-cross-origin',
      },
      body: '',
    });
    const result = await auditTls('https://example.com', {
      warnDays: 45,
      probe,
      fetcher: quotedHstsFetcher,
      now: () => NOW,
    });
    expect(result.checks.find((c) => c.id === 'tls.header-hsts')?.status).toBe('pass');
    expect(result.findings.find((f) => f.ruleId === 'tls.cert-expiry-warning')?.title).toBe(
      'TLS certificate expiring within 45 days',
    );
  });
});
