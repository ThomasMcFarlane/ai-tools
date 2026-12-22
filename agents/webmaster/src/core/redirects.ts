import type { EvidenceCheck, EvidenceFinding } from '@ai-tools/agent-kit';
import {
  defaultHttpFetcher,
  getHeader,
  isPrivateOrLoopbackHost,
  normalizeUrl,
  WebmasterError,
  type AuditSectionResult,
  type HttpFetcher,
} from './types.js';

export interface RedirectHop {
  url: string;
  status: number;
  location?: string;
}

export interface RedirectAuditOptions {
  maxHops?: number;
  fetcher?: HttpFetcher;
  allowPrivateTargets?: boolean;
}

export interface RedirectAuditResult extends AuditSectionResult {
  startUrl: string;
  finalUrl: string;
  finalStatus: number | null;
  hops: RedirectHop[];
  loopDetected: boolean;
  maxHopsExceeded: boolean;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

interface TraceResult {
  hops: RedirectHop[];
  finalUrl: string;
  finalStatus: number | null;
  loopDetected: boolean;
  maxHopsExceeded: boolean;
  error?: string;
}

async function traceChain(
  startUrl: string,
  maxHops: number,
  fetcher: HttpFetcher,
  allowPrivateTargets = false,
): Promise<TraceResult> {
  const hops: RedirectHop[] = [];
  const visited = new Set<string>();
  let currentUrl = startUrl;

  for (let step = 0; step <= maxHops; step += 1) {
    visited.add(currentUrl);
    let response;
    try {
      response = await fetcher(currentUrl, {
        redirect: 'manual',
        maxBytes: 0,
        ...(allowPrivateTargets ? { allowPrivateTargets: true } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        hops,
        finalUrl: currentUrl,
        finalStatus: null,
        loopDetected: false,
        maxHopsExceeded: false,
        error: message,
      };
    }

    const location = getHeader(response.headers, 'location');
    hops.push({
      url: currentUrl,
      status: response.status,
      ...(location !== undefined ? { location } : {}),
    });

    if (
      !REDIRECT_STATUSES.has(response.status) ||
      location === undefined ||
      location.trim() === ''
    ) {
      return {
        hops,
        finalUrl: currentUrl,
        finalStatus: response.status,
        loopDetected: false,
        maxHopsExceeded: false,
      };
    }

    let resolved: URL;
    try {
      resolved = new URL(location, currentUrl);
    } catch {
      return {
        hops,
        finalUrl: currentUrl,
        finalStatus: response.status,
        loopDetected: false,
        maxHopsExceeded: false,
        error: `invalid redirect Location header '${location}'`,
      };
    }

    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return {
        hops,
        finalUrl: currentUrl,
        finalStatus: response.status,
        loopDetected: false,
        maxHopsExceeded: false,
        error: `unsupported redirect Location scheme '${resolved.protocol}'`,
      };
    }

    if (!allowPrivateTargets && isPrivateOrLoopbackHost(resolved.hostname)) {
      return {
        hops,
        finalUrl: currentUrl,
        finalStatus: response.status,
        loopDetected: false,
        maxHopsExceeded: false,
        error: `blocked redirect to private, link-local or loopback host '${resolved.hostname}'`,
      };
    }

    const nextUrl = resolved.toString();

    if (visited.has(nextUrl)) {
      return {
        hops,
        finalUrl: nextUrl,
        finalStatus: response.status,
        loopDetected: true,
        maxHopsExceeded: false,
      };
    }

    if (step === maxHops) {
      return {
        hops,
        finalUrl: nextUrl,
        finalStatus: response.status,
        loopDetected: false,
        maxHopsExceeded: true,
      };
    }

    currentUrl = nextUrl;
  }

  return {
    hops,
    finalUrl: currentUrl,
    finalStatus: null,
    loopDetected: false,
    maxHopsExceeded: true,
  };
}

function counterpartHost(hostname: string): string {
  const lower = hostname.toLowerCase();
  return lower.startsWith('www.') ? lower.slice(4) : `www.${lower}`;
}

export async function auditRedirects(
  urlInput: string,
  opts: RedirectAuditOptions = {},
): Promise<RedirectAuditResult> {
  const maxHops = opts.maxHops ?? 10;
  if (!Number.isInteger(maxHops) || maxHops < 1) {
    throw new WebmasterError(`invalid max-hops '${maxHops}': must be a positive integer`);
  }

  const parsed = normalizeUrl(urlInput);
  const startUrl = parsed.toString();
  const fetcher = opts.fetcher ?? defaultHttpFetcher;

  const allowPrivateTargets = opts.allowPrivateTargets ?? false;
  const checks: EvidenceCheck[] = [];
  const findings: EvidenceFinding[] = [];

  const trace = await traceChain(startUrl, maxHops, fetcher, allowPrivateTargets);

  if (trace.error !== undefined) {
    checks.push({
      id: 'redirects.fetch',
      name: 'Redirect chain fetch',
      status: 'error',
      details: trace.error,
    });
    findings.push({
      id: 'redirects-fetch-error',
      ruleId: 'redirects.fetch-error',
      severity: 'high',
      title: 'Failed to follow redirect chain',
      message: `Error while requesting ${trace.finalUrl}: ${trace.error}`,
      location: { url: trace.finalUrl },
    });
    return {
      startUrl,
      finalUrl: trace.finalUrl,
      finalStatus: trace.finalStatus,
      hops: trace.hops,
      loopDetected: false,
      maxHopsExceeded: false,
      checks,
      findings,
    };
  }

  if (trace.loopDetected) {
    checks.push({
      id: 'redirects.no-loop',
      name: 'No redirect loops',
      status: 'fail',
      details: `Redirect loop detected returning to ${trace.finalUrl}`,
    });
    findings.push({
      id: 'redirects-loop-detected',
      ruleId: 'redirects.loop-detected',
      severity: 'high',
      title: 'Redirect loop detected',
      message: `Redirect chain from ${startUrl} loops back to ${trace.finalUrl}.`,
      location: { url: trace.finalUrl },
      remediation: 'Review rewrite rules and CDN redirect settings to break the cycle.',
    });
  } else {
    checks.push({
      id: 'redirects.no-loop',
      name: 'No redirect loops',
      status: 'pass',
      details: `${Math.max(0, trace.hops.length - 1)} redirect hop(s)`,
    });
  }

  if (trace.maxHopsExceeded) {
    checks.push({
      id: 'redirects.hop-count',
      name: 'Redirect hop limit',
      status: 'fail',
      details: `Exceeded maximum of ${maxHops} redirect hops`,
    });
    findings.push({
      id: 'redirects-max-hops-exceeded',
      ruleId: 'redirects.max-hops-exceeded',
      severity: 'high',
      title: 'Redirect chain too long',
      message: `Redirect chain from ${startUrl} exceeded ${maxHops} hops.`,
      location: { url: startUrl },
      remediation: 'Collapse intermediate redirects directly to the canonical URL.',
    });
  } else {
    const hopCount = Math.max(0, trace.hops.length - 1);
    checks.push({
      id: 'redirects.hop-count',
      name: 'Redirect hop limit',
      status: hopCount > 3 ? 'warn' : 'pass',
      details: `${hopCount} hop(s) (limit ${maxHops})`,
    });
  }

  if (trace.finalStatus === 200 && !trace.loopDetected && !trace.maxHopsExceeded) {
    checks.push({
      id: 'redirects.final-status',
      name: 'Final HTTP status',
      status: 'pass',
      details: `200 OK at ${trace.finalUrl}`,
    });
  } else {
    checks.push({
      id: 'redirects.final-status',
      name: 'Final HTTP status',
      status: 'fail',
      details: `Expected final status 200, received ${trace.finalStatus ?? 'none'} at ${trace.finalUrl}`,
    });
    findings.push({
      id: 'redirects-non-200-final',
      ruleId: 'redirects.non-200-final',
      severity: 'high',
      title: 'Final URL did not return HTTP 200',
      message: `Redirect chain ended with status ${trace.finalStatus ?? 'none'} at ${trace.finalUrl}.`,
      location: { url: trace.finalUrl },
      remediation: 'Ensure the canonical destination responds with HTTP 200.',
    });
  }

  const finalParsed = new URL(trace.finalUrl);
  if (parsed.protocol === 'http:') {
    if (!trace.loopDetected && !trace.maxHopsExceeded && finalParsed.protocol === 'https:') {
      checks.push({
        id: 'redirects.https-upgrade',
        name: 'HTTP to HTTPS upgrade',
        status: 'pass',
        details: `${startUrl} upgraded to ${trace.finalUrl}`,
      });
    } else {
      checks.push({
        id: 'redirects.https-upgrade',
        name: 'HTTP to HTTPS upgrade',
        status: 'fail',
        details: `${startUrl} did not redirect to HTTPS (final: ${trace.finalUrl})`,
      });
      findings.push({
        id: 'redirects-no-https-upgrade',
        ruleId: 'redirects.no-https-upgrade',
        severity: 'high',
        title: 'HTTP does not upgrade to HTTPS',
        message: `Plain HTTP URL ${startUrl} ended at ${trace.finalUrl} without upgrading to HTTPS.`,
        location: { url: startUrl },
        remediation: 'Redirect all HTTP requests to HTTPS with status 301 or 308.',
      });
    }
  } else {
    const httpProbeUrl = new URL(startUrl);
    httpProbeUrl.protocol = 'http:';
    const httpTrace = await traceChain(
      httpProbeUrl.toString(),
      maxHops,
      fetcher,
      allowPrivateTargets,
    );
    if (httpTrace.error !== undefined) {
      checks.push({
        id: 'redirects.https-upgrade',
        name: 'HTTP to HTTPS upgrade',
        status: 'skip',
        details: `HTTP probe unavailable (${httpTrace.error})`,
      });
    } else if (
      !httpTrace.loopDetected &&
      !httpTrace.maxHopsExceeded &&
      new URL(httpTrace.finalUrl).protocol === 'https:'
    ) {
      checks.push({
        id: 'redirects.https-upgrade',
        name: 'HTTP to HTTPS upgrade',
        status: 'pass',
        details: `${httpProbeUrl.toString()} upgraded to ${httpTrace.finalUrl}`,
      });
    } else {
      checks.push({
        id: 'redirects.https-upgrade',
        name: 'HTTP to HTTPS upgrade',
        status: 'fail',
        details: `${httpProbeUrl.toString()} served over HTTP (${httpTrace.finalStatus})`,
      });
      findings.push({
        id: 'redirects-no-https-upgrade',
        ruleId: 'redirects.no-https-upgrade',
        severity: 'high',
        title: 'HTTP does not upgrade to HTTPS',
        message: `Plain HTTP URL ${httpProbeUrl.toString()} did not redirect to HTTPS.`,
        location: { url: httpProbeUrl.toString() },
        remediation: 'Redirect all HTTP requests to HTTPS with status 301 or 308.',
      });
    }
  }

  const altHost = counterpartHost(finalParsed.hostname);
  const altUrl = new URL(trace.finalUrl);
  altUrl.hostname = altHost;
  const altTrace = await traceChain(altUrl.toString(), maxHops, fetcher, allowPrivateTargets);
  if (altTrace.error !== undefined) {
    checks.push({
      id: 'redirects.apex-www',
      name: 'Apex and www consistency',
      status: 'skip',
      details: `Counterpart host ${altHost} not reachable (${altTrace.error})`,
    });
  } else {
    const altFinalHost = new URL(altTrace.finalUrl).hostname.toLowerCase();
    const canonicalHost = finalParsed.hostname.toLowerCase();
    if (altFinalHost === canonicalHost && altTrace.finalStatus === 200) {
      checks.push({
        id: 'redirects.apex-www',
        name: 'Apex and www consistency',
        status: 'pass',
        details: `${altHost} resolves to canonical host ${canonicalHost}`,
      });
    } else {
      checks.push({
        id: 'redirects.apex-www',
        name: 'Apex and www consistency',
        status: 'warn',
        details: `${altHost} resolved to ${altFinalHost} (${altTrace.finalStatus ?? 'none'}) instead of ${canonicalHost}`,
      });
      findings.push({
        id: 'redirects-apex-www-inconsistent',
        ruleId: 'redirects.apex-www-inconsistent',
        severity: 'medium',
        title: 'Apex and www hosts are not canonicalised',
        message: `${altUrl.toString()} ended at ${altTrace.finalUrl} instead of ${canonicalHost}.`,
        location: { url: altUrl.toString() },
        remediation: `Redirect ${altHost} to ${canonicalHost} with HTTP 301.`,
      });
    }
  }

  return {
    startUrl,
    finalUrl: trace.finalUrl,
    finalStatus: trace.finalStatus,
    hops: trace.hops,
    loopDetected: trace.loopDetected,
    maxHopsExceeded: trace.maxHopsExceeded,
    checks,
    findings,
    metadata: {
      startUrl,
      finalUrl: trace.finalUrl,
      finalStatus: trace.finalStatus,
      hops: trace.hops,
    },
  };
}
