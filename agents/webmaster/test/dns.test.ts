import { describe, expect, it } from 'vitest';
import { auditDns, type DnsResolver } from '../src/core/dns.js';

function makeNoDataError(): NodeJS.ErrnoException {
  const err = new Error('query ENODATA') as NodeJS.ErrnoException;
  err.code = 'ENODATA';
  return err;
}

function makeHealthyResolver(): DnsResolver {
  return {
    resolve4: async () => ['93.184.216.34'],
    resolve6: async () => ['2606:2800:220:1:248:1893:25c8:1946'],
    resolveCname: async () => {
      throw makeNoDataError();
    },
    resolveMx: async () => [{ exchange: 'mail.example.com', priority: 10 }],
    resolveTxt: async (hostname) => {
      if (hostname === '_dmarc.example.com') {
        return [['v=DMARC1; p=reject; rua=mailto:dmarc@example.com']];
      }
      return [['v=spf1 include:_spf.example.com -all']];
    },
    resolveCaa: async () => [{ critical: 0, issue: 'letsencrypt.org' }],
  };
}

describe('auditDns', () => {
  it('passes all checks for a healthy domain', async () => {
    const result = await auditDns('https://example.com/about', {
      resolver: makeHealthyResolver(),
    });
    expect(result.domain).toBe('example.com');
    expect(result.findings).toHaveLength(0);
    expect(result.checks.every((check) => check.status === 'pass')).toBe(true);
  });

  it('fails when no A, AAAA or CNAME records exist', async () => {
    const resolver: DnsResolver = {
      ...makeHealthyResolver(),
      resolve4: async () => [],
      resolve6: async () => [],
      resolveCname: async () => [],
    };
    const result = await auditDns('example.org', { resolver });
    const resCheck = result.checks.find((c) => c.id === 'dns.resolution');
    expect(resCheck?.status).toBe('fail');
    expect(result.findings.some((f) => f.ruleId === 'dns.no-address-records')).toBe(true);
  });

  it('fails on multiple SPF records and warns on p=none DMARC and missing CAA', async () => {
    const resolver: DnsResolver = {
      ...makeHealthyResolver(),
      resolveTxt: async (hostname) => {
        if (hostname === '_dmarc.example.com') {
          return [['v=DMARC1; p=none']];
        }
        return [['v=spf1 -all'], ['v=spf1 include:_spf.example.org ~all']];
      },
      resolveCaa: async () => [],
    };
    const result = await auditDns('example.com', { resolver });
    expect(result.checks.find((c) => c.id === 'dns.spf')?.status).toBe('fail');
    expect(result.checks.find((c) => c.id === 'dns.dmarc')?.status).toBe('warn');
    expect(result.checks.find((c) => c.id === 'dns.caa')?.status).toBe('warn');
    expect(result.findings.map((f) => f.ruleId)).toEqual(
      expect.arrayContaining(['dns.spf-multiple', 'dns.dmarc-monitoring-only', 'dns.caa-missing']),
    );
  });

  it('warns when SPF and DMARC are missing and skips CAA when resolver omits resolveCaa', async () => {
    const resolver: DnsResolver = {
      resolve4: async () => ['93.184.216.34'],
      resolve6: async () => [],
      resolveCname: async () => [],
      resolveMx: async () => [],
      resolveTxt: async () => [],
    };
    const result = await auditDns('example.org', { resolver });
    expect(result.checks.find((c) => c.id === 'dns.spf')?.status).toBe('warn');
    expect(result.checks.find((c) => c.id === 'dns.dmarc')?.status).toBe('warn');
    expect(result.checks.find((c) => c.id === 'dns.caa')?.status).toBe('skip');
  });

  it('reports error status when DNS resolver throws unexpected errors', async () => {
    const resolver: DnsResolver = {
      resolve4: async () => {
        throw new Error('SERVFAIL');
      },
      resolve6: async () => {
        throw new Error('SERVFAIL');
      },
      resolveCname: async () => {
        throw new Error('SERVFAIL');
      },
      resolveMx: async () => [],
      resolveTxt: async () => [],
    };
    const result = await auditDns('example.com', { resolver });
    expect(result.checks.find((c) => c.id === 'dns.resolution')?.status).toBe('error');
    expect(result.findings.some((f) => f.ruleId === 'dns.lookup-error')).toBe(true);
  });

  it('reports error status on partial DNS SERVFAIL when no address records are returned', async () => {
    const resolver: DnsResolver = {
      resolve4: async () => {
        throw new Error('queryA SERVFAIL example.com');
      },
      resolve6: async () => {
        throw makeNoDataError();
      },
      resolveCname: async () => {
        throw makeNoDataError();
      },
      resolveMx: async () => [],
      resolveTxt: async () => [],
    };
    const result = await auditDns('example.com', { resolver });
    expect(result.checks.find((c) => c.id === 'dns.resolution')?.status).toBe('error');
    expect(result.findings.some((f) => f.ruleId === 'dns.lookup-error')).toBe(true);
  });

  it('fails when multiple DMARC records exist and parses semicolon-delimited p= tag', async () => {
    const multiDmarcResolver: DnsResolver = {
      ...makeHealthyResolver(),
      resolveTxt: async (hostname) => {
        if (hostname === '_dmarc.example.com') {
          return [['v=DMARC1; p=reject'], ['v=DMARC1; p=quarantine']];
        }
        return [['v=spf1 -all']];
      },
    };
    const multiResult = await auditDns('example.com', { resolver: multiDmarcResolver });
    expect(multiResult.checks.find((c) => c.id === 'dns.dmarc')?.status).toBe('fail');
    expect(multiResult.findings.some((f) => f.ruleId === 'dns.dmarc-multiple')).toBe(true);

    const spOnlyResolver: DnsResolver = {
      ...makeHealthyResolver(),
      resolveTxt: async (hostname) => {
        if (hostname === '_dmarc.example.com') {
          return [['v=DMARC1; sp=reject; rua=mailto:dmarc@example.com']];
        }
        return [['v=spf1 -all']];
      },
    };
    const spOnlyResult = await auditDns('example.com', { resolver: spOnlyResolver });
    expect(spOnlyResult.checks.find((c) => c.id === 'dns.dmarc')?.status).toBe('fail');
    expect(spOnlyResult.findings.some((f) => f.ruleId === 'dns.dmarc-invalid')).toBe(true);
  });
});
