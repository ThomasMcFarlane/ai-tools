import {
  createEvidenceEnvelope,
  evidenceExitCode,
  type EvidenceCheck,
  type EvidenceEnvelope,
  type EvidenceFinding,
} from '@ai-tools/agent-kit';
import { VERSION } from '../version.js';
import { auditDns, type DnsResolver } from './dns.js';
import { LearningsStore, WEBMASTER_AGENT } from './learnings.js';
import { auditRedirects } from './redirects.js';
import { auditSeo } from './seo.js';
import { auditTls, type TlsProbe } from './tls.js';
import type { HttpFetcher } from './types.js';

export { evidenceExitCode, LearningsStore };

export interface WebmasterAuditOptions {
  dnsResolver?: DnsResolver;
  tlsProbe?: TlsProbe;
  fetcher?: HttpFetcher;
  readFile?: (path: string) => string;
  isLocalFile?: boolean;
  allowPrivateTargets?: boolean;
  minDays?: number;
  warnDays?: number;
  maxHops?: number;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  memoryDir?: string;
}

function buildSummary(
  checks: readonly EvidenceCheck[],
  findings: readonly EvidenceFinding[],
): string {
  const passed = checks.filter((c) => c.status === 'pass').length;
  const warned = checks.filter((c) => c.status === 'warn').length;
  const failed = checks.filter((c) => c.status === 'fail').length;
  const errored = checks.filter((c) => c.status === 'error').length;
  const skipped = checks.filter((c) => c.status === 'skip').length;
  return `${checks.length} checks (${passed} pass, ${warned} warn, ${failed} fail, ${errored} error, ${skipped} skip); ${findings.length} finding(s)`;
}

function wrapEnvelope(
  command: string,
  target: string,
  startedAt: string,
  finishedAt: string,
  checks: EvidenceCheck[],
  findings: EvidenceFinding[],
  metadata?: Record<string, unknown>,
): EvidenceEnvelope {
  return createEvidenceEnvelope(
    {
      agent: WEBMASTER_AGENT,
      agentVersion: VERSION,
      command,
      target,
      startedAt,
      finishedAt,
      summary: buildSummary(checks, findings),
      checks,
      findings,
      artifacts: [],
      ...(metadata !== undefined ? { metadata } : {}),
    },
    { redact: true },
  );
}

export async function runDnsAudit(
  domain: string,
  opts: WebmasterAuditOptions = {},
): Promise<EvidenceEnvelope> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const result = await auditDns(domain, { resolver: opts.dnsResolver });
  const finishedAt = now().toISOString();
  return wrapEnvelope('dns', result.domain, startedAt, finishedAt, result.checks, result.findings, {
    dns: result.metadata,
  });
}

export async function runTlsAudit(
  url: string,
  opts: WebmasterAuditOptions = {},
): Promise<EvidenceEnvelope> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const result = await auditTls(url, {
    minDays: opts.minDays,
    warnDays: opts.warnDays,
    probe: opts.tlsProbe,
    fetcher: opts.fetcher,
    now,
    allowPrivateTargets: opts.allowPrivateTargets,
  });
  const finishedAt = now().toISOString();
  return wrapEnvelope('tls', result.url, startedAt, finishedAt, result.checks, result.findings, {
    tls: result.metadata,
  });
}

export async function runRedirectsAudit(
  url: string,
  opts: WebmasterAuditOptions = {},
): Promise<EvidenceEnvelope> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const result = await auditRedirects(url, {
    maxHops: opts.maxHops,
    fetcher: opts.fetcher,
    allowPrivateTargets: opts.allowPrivateTargets,
  });
  const finishedAt = now().toISOString();
  return wrapEnvelope(
    'redirects',
    result.startUrl,
    startedAt,
    finishedAt,
    result.checks,
    result.findings,
    { redirects: result.metadata },
  );
}

export async function runSeoAudit(
  urlOrFile: string,
  opts: WebmasterAuditOptions = {},
): Promise<EvidenceEnvelope> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const result = await auditSeo(urlOrFile, {
    fetcher: opts.fetcher,
    readFile: opts.readFile,
    isLocalFile: opts.isLocalFile,
    allowPrivateTargets: opts.allowPrivateTargets,
  });
  const finishedAt = now().toISOString();
  return wrapEnvelope('seo', result.target, startedAt, finishedAt, result.checks, result.findings, {
    seo: result.metadata,
  });
}

export async function runFullAudit(
  url: string,
  opts: WebmasterAuditOptions = {},
): Promise<EvidenceEnvelope> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();

  const [dns, tls, redirects, seo] = await Promise.all([
    auditDns(url, { resolver: opts.dnsResolver }),
    auditTls(url, {
      minDays: opts.minDays,
      warnDays: opts.warnDays,
      probe: opts.tlsProbe,
      fetcher: opts.fetcher,
      now,
      allowPrivateTargets: opts.allowPrivateTargets,
    }),
    auditRedirects(url, {
      maxHops: opts.maxHops,
      fetcher: opts.fetcher,
      allowPrivateTargets: opts.allowPrivateTargets,
    }),
    auditSeo(url, {
      fetcher: opts.fetcher,
      readFile: opts.readFile,
      isLocalFile: false,
      allowPrivateTargets: opts.allowPrivateTargets,
    }),
  ]);

  const checks = [...dns.checks, ...tls.checks, ...redirects.checks, ...seo.checks];
  const findings = [...dns.findings, ...tls.findings, ...redirects.findings, ...seo.findings];
  const finishedAt = now().toISOString();

  return wrapEnvelope('audit', redirects.startUrl, startedAt, finishedAt, checks, findings, {
    dns: dns.metadata,
    tls: tls.metadata,
    redirects: redirects.metadata,
    seo: seo.metadata,
  });
}
