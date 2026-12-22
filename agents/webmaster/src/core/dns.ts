import * as nodeDns from 'node:dns/promises';
import type { EvidenceCheck, EvidenceFinding } from '@ai-tools/agent-kit';
import { extractDomain, type AuditSectionResult } from './types.js';

export interface MxRecord {
  exchange: string;
  priority: number;
}

export interface CaaRecord {
  critical: number;
  issue?: string;
  issuewild?: string;
  iodef?: string;
}

export interface DnsResolver {
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
  resolveCname(hostname: string): Promise<string[]>;
  resolveMx(hostname: string): Promise<MxRecord[]>;
  resolveTxt(hostname: string): Promise<string[][]>;
  resolveCaa?(hostname: string): Promise<CaaRecord[]>;
}

export interface DnsAuditOptions {
  resolver?: DnsResolver;
}

export interface DnsAuditResult extends AuditSectionResult {
  domain: string;
  records: {
    a: string[];
    aaaa: string[];
    cname: string[];
    mx: MxRecord[];
    txt: string[];
    dmarcTxt: string[];
    caa: CaaRecord[];
  };
}

export const defaultDnsResolver: DnsResolver = {
  resolve4: (hostname) => nodeDns.resolve4(hostname),
  resolve6: (hostname) => nodeDns.resolve6(hostname),
  resolveCname: (hostname) => nodeDns.resolveCname(hostname),
  resolveMx: (hostname) => nodeDns.resolveMx(hostname),
  resolveTxt: (hostname) => nodeDns.resolveTxt(hostname),
  resolveCaa: (hostname) => nodeDns.resolveCaa(hostname),
};

const EMPTY_DNS_CODES = new Set(['ENODATA', 'ENOTFOUND', 'ENOENT']);

interface LookupOutcome<T> {
  value: T;
  error?: string;
}

async function safeLookup<T>(fn: () => Promise<T>, fallback: T): Promise<LookupOutcome<T>> {
  try {
    return { value: await fn() };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== undefined && EMPTY_DNS_CODES.has(code)) {
      return { value: fallback };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { value: fallback, error: message };
  }
}

export async function auditDns(
  domainOrUrl: string,
  opts: DnsAuditOptions = {},
): Promise<DnsAuditResult> {
  const domain = extractDomain(domainOrUrl);
  const resolver = opts.resolver ?? defaultDnsResolver;

  const checks: EvidenceCheck[] = [];
  const findings: EvidenceFinding[] = [];

  const [aRes, aaaaRes, cnameRes, mxRes, txtRes, dmarcRes] = await Promise.all([
    safeLookup(() => resolver.resolve4(domain), []),
    safeLookup(() => resolver.resolve6(domain), []),
    safeLookup(() => resolver.resolveCname(domain), []),
    safeLookup(() => resolver.resolveMx(domain), []),
    safeLookup(() => resolver.resolveTxt(domain), []),
    safeLookup(() => resolver.resolveTxt(`_dmarc.${domain}`), []),
  ]);

  const a = aRes.value;
  const aaaa = aaaaRes.value;
  const cname = cnameRes.value;
  const mx = mxRes.value;
  const txt = txtRes.value.map((chunks) => chunks.join(''));
  const dmarcTxt = dmarcRes.value.map((chunks) => chunks.join(''));

  const resolutionErrors = [aRes.error, aaaaRes.error, cnameRes.error].filter(
    (item): item is string => item !== undefined,
  );

  if (a.length > 0 || aaaa.length > 0 || cname.length > 0) {
    checks.push({
      id: 'dns.resolution',
      name: 'DNS address resolution',
      status: 'pass',
      details: `A=${a.length}, AAAA=${aaaa.length}, CNAME=${cname.length}`,
      metadata: { a, aaaa, cname },
    });
  } else if (resolutionErrors.length > 0) {
    checks.push({
      id: 'dns.resolution',
      name: 'DNS address resolution',
      status: 'error',
      details: resolutionErrors[0],
    });
    findings.push({
      id: 'dns-lookup-error',
      ruleId: 'dns.lookup-error',
      severity: 'high',
      title: 'DNS lookup failed',
      message: `DNS resolution for ${domain} failed: ${resolutionErrors[0]}`,
      location: { url: `dns://${domain}` },
      remediation: 'Verify nameserver reachability and domain delegation.',
    });
  } else {
    checks.push({
      id: 'dns.resolution',
      name: 'DNS address resolution',
      status: 'fail',
      details: `No A, AAAA or CNAME records found for ${domain}`,
    });
    findings.push({
      id: 'dns-no-address-records',
      ruleId: 'dns.no-address-records',
      severity: 'high',
      title: 'No DNS address records found',
      message: `Domain ${domain} has no A, AAAA or CNAME records.`,
      location: { url: `dns://${domain}` },
      remediation: 'Publish at least one A, AAAA or CNAME record for the hostname.',
    });
  }

  checks.push({
    id: 'dns.mx',
    name: 'DNS MX records',
    status: mxRes.error !== undefined ? 'error' : 'pass',
    details:
      mxRes.error !== undefined
        ? mxRes.error
        : mx.length > 0
          ? `${mx.length} MX record(s) found`
          : 'No MX records found',
    metadata: { mx },
  });

  const spfRecords = txt.filter((record) => /^v=spf1(\s|$)/i.test(record.trim()));
  if (txtRes.error !== undefined) {
    checks.push({
      id: 'dns.spf',
      name: 'DNS SPF record',
      status: 'error',
      details: txtRes.error,
    });
  } else if (spfRecords.length === 1) {
    checks.push({
      id: 'dns.spf',
      name: 'DNS SPF record',
      status: 'pass',
      details: spfRecords[0],
    });
  } else if (spfRecords.length > 1) {
    checks.push({
      id: 'dns.spf',
      name: 'DNS SPF record',
      status: 'fail',
      details: `Found ${spfRecords.length} SPF records (RFC 7208 permits at most one)`,
    });
    findings.push({
      id: 'dns-spf-multiple',
      ruleId: 'dns.spf-multiple',
      severity: 'high',
      title: 'Multiple SPF records published',
      message: `Domain ${domain} publishes ${spfRecords.length} TXT records starting with v=spf1.`,
      location: { url: `dns://${domain}` },
      remediation: 'Merge all SPF mechanisms into a single v=spf1 TXT record.',
    });
  } else {
    checks.push({
      id: 'dns.spf',
      name: 'DNS SPF record',
      status: 'warn',
      details: 'No v=spf1 TXT record found',
    });
    findings.push({
      id: 'dns-spf-missing',
      ruleId: 'dns.spf-missing',
      severity: 'medium',
      title: 'Missing SPF record',
      message: `Domain ${domain} does not publish a v=spf1 TXT record.`,
      location: { url: `dns://${domain}` },
      remediation: 'Publish a v=spf1 TXT record (for example "v=spf1 -all" if no mail is sent).',
    });
  }

  const dmarcRecords = dmarcTxt.filter((record) => /^v=DMARC1(\s*;|\s|$)/i.test(record.trim()));
  if (dmarcRes.error !== undefined) {
    checks.push({
      id: 'dns.dmarc',
      name: 'DNS DMARC record',
      status: 'error',
      details: dmarcRes.error,
    });
  } else if (dmarcRecords.length === 0) {
    checks.push({
      id: 'dns.dmarc',
      name: 'DNS DMARC record',
      status: 'warn',
      details: `No v=DMARC1 TXT record at _dmarc.${domain}`,
    });
    findings.push({
      id: 'dns-dmarc-missing',
      ruleId: 'dns.dmarc-missing',
      severity: 'medium',
      title: 'Missing DMARC record',
      message: `No v=DMARC1 TXT record found at _dmarc.${domain}.`,
      location: { url: `dns://_dmarc.${domain}` },
      remediation: 'Publish a DMARC TXT record at _dmarc.<domain> with an explicit policy.',
    });
  } else if (dmarcRecords.length > 1) {
    checks.push({
      id: 'dns.dmarc',
      name: 'DNS DMARC record',
      status: 'fail',
      details: `Found ${dmarcRecords.length} DMARC records at _dmarc.${domain} (RFC 7489 permits at most one)`,
    });
    findings.push({
      id: 'dns-dmarc-multiple',
      ruleId: 'dns.dmarc-multiple',
      severity: 'high',
      title: 'Multiple DMARC records published',
      message: `_dmarc.${domain} publishes ${dmarcRecords.length} v=DMARC1 TXT records.`,
      location: { url: `dns://_dmarc.${domain}` },
      remediation: 'Publish a single v=DMARC1 TXT record at _dmarc.<domain>.',
    });
  } else {
    const primary = dmarcRecords[0] ?? '';
    let policy: string | undefined;
    for (const part of primary.split(';')) {
      const trimmedPart = part.trim();
      if (trimmedPart === '') continue;
      const eqIdx = trimmedPart.indexOf('=');
      if (eqIdx === -1) continue;
      const tag = trimmedPart.slice(0, eqIdx).trim().toLowerCase();
      if (tag === 'p') {
        const val = trimmedPart
          .slice(eqIdx + 1)
          .trim()
          .toLowerCase();
        if (val === 'none' || val === 'quarantine' || val === 'reject') {
          policy = val;
        }
        break;
      }
    }
    if (policy === 'quarantine' || policy === 'reject') {
      checks.push({
        id: 'dns.dmarc',
        name: 'DNS DMARC record',
        status: 'pass',
        details: primary,
      });
    } else if (policy === 'none') {
      checks.push({
        id: 'dns.dmarc',
        name: 'DNS DMARC record',
        status: 'warn',
        details: `DMARC policy is p=none (monitoring only): ${primary}`,
      });
      findings.push({
        id: 'dns-dmarc-monitoring-only',
        ruleId: 'dns.dmarc-monitoring-only',
        severity: 'low',
        title: 'DMARC policy is monitoring only',
        message: `_dmarc.${domain} sets p=none, which does not enforce rejection or quarantine.`,
        location: { url: `dns://_dmarc.${domain}` },
        remediation: 'Raise the DMARC policy to p=quarantine or p=reject once reports are clean.',
      });
    } else {
      checks.push({
        id: 'dns.dmarc',
        name: 'DNS DMARC record',
        status: 'fail',
        details: `DMARC record lacks a valid p= policy: ${primary}`,
      });
      findings.push({
        id: 'dns-dmarc-invalid',
        ruleId: 'dns.dmarc-invalid',
        severity: 'high',
        title: 'Invalid DMARC policy',
        message: `_dmarc.${domain} does not specify a valid p=none|quarantine|reject tag.`,
        location: { url: `dns://_dmarc.${domain}` },
        remediation: 'Fix the DMARC TXT record to include a valid p= policy tag.',
      });
    }
  }

  let caa: CaaRecord[] = [];
  if (resolver.resolveCaa !== undefined) {
    const caaRes = await safeLookup(() => resolver.resolveCaa!(domain), []);
    caa = caaRes.value;
    if (caaRes.error !== undefined) {
      checks.push({
        id: 'dns.caa',
        name: 'DNS CAA records',
        status: 'error',
        details: caaRes.error,
      });
    } else if (caa.length > 0) {
      checks.push({
        id: 'dns.caa',
        name: 'DNS CAA records',
        status: 'pass',
        details: `${caa.length} CAA record(s) found`,
        metadata: { caa },
      });
    } else {
      checks.push({
        id: 'dns.caa',
        name: 'DNS CAA records',
        status: 'warn',
        details: 'No CAA records found',
      });
      findings.push({
        id: 'dns-caa-missing',
        ruleId: 'dns.caa-missing',
        severity: 'low',
        title: 'Missing CAA record',
        message: `Domain ${domain} does not publish CAA records restricting certificate issuance.`,
        location: { url: `dns://${domain}` },
        remediation: 'Publish CAA records authorising only your chosen certificate authorities.',
      });
    }
  } else {
    checks.push({
      id: 'dns.caa',
      name: 'DNS CAA records',
      status: 'skip',
      details: 'CAA lookup not supported by configured resolver',
    });
  }

  return {
    domain,
    records: { a, aaaa, cname, mx, txt, dmarcTxt, caa },
    checks,
    findings,
    metadata: {
      domain,
      counts: {
        a: a.length,
        aaaa: aaaa.length,
        cname: cname.length,
        mx: mx.length,
        txt: txt.length,
        caa: caa.length,
      },
    },
  };
}
