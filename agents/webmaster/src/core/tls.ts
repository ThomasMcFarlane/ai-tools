import * as nodeTls from 'node:tls';
import type { EvidenceCheck, EvidenceFinding } from '@ai-tools/agent-kit';
import {
  defaultHttpFetcher,
  getHeader,
  normalizeUrl,
  type AuditSectionResult,
  type HttpFetcher,
} from './types.js';

export interface TlsCertInfo {
  subjectCN?: string;
  altNames?: string[];
  issuer?: string;
  validFrom: string;
  validTo: string;
  protocol: string | null;
  authorized?: boolean;
  authorizationError?: string;
}

export type TlsProbe = (hostname: string, port: number) => Promise<TlsCertInfo>;

export interface TlsAuditOptions {
  minDays?: number;
  warnDays?: number;
  probe?: TlsProbe;
  fetcher?: HttpFetcher;
  now?: () => Date;
  allowPrivateTargets?: boolean;
}

export interface TlsAuditResult extends AuditSectionResult {
  url: string;
  hostname: string;
  port: number;
  cert?: TlsCertInfo;
  daysRemaining?: number;
}

const MS_PER_DAY = 86_400_000;
const ALLOWED_PROTOCOLS = new Set(['TLSv1.2', 'TLSv1.3']);

function parseSubjectAltNames(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => /^DNS:/i.test(entry))
    .map((entry) => entry.slice(4).trim().toLowerCase())
    .filter((name) => name !== '');
}

export function defaultTlsProbe(hostname: string, port: number): Promise<TlsCertInfo> {
  return new Promise((resolve, reject) => {
    const socket = nodeTls.connect(
      {
        host: hostname,
        port,
        servername: hostname,
        rejectUnauthorized: false,
        timeout: 10_000,
      },
      () => {
        try {
          const peer = socket.getPeerCertificate();
          const protocol = socket.getProtocol();
          const authorized = socket.authorized;
          const authErr = socket.authorizationError;
          socket.end();

          if (!peer || Object.keys(peer).length === 0) {
            reject(new Error(`no peer certificate presented by ${hostname}:${port}`));
            return;
          }

          const subjectCN = Array.isArray(peer.subject?.CN) ? peer.subject.CN[0] : peer.subject?.CN;
          const issuerCN = Array.isArray(peer.issuer?.CN) ? peer.issuer.CN[0] : peer.issuer?.CN;

          resolve({
            subjectCN,
            altNames: parseSubjectAltNames(peer.subjectaltname),
            issuer: issuerCN,
            validFrom: peer.valid_from,
            validTo: peer.valid_to,
            protocol,
            authorized,
            authorizationError: authErr ? String(authErr) : undefined,
          });
        } catch (error) {
          socket.destroy();
          reject(error);
        }
      },
    );

    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error(`TLS handshake timed out for ${hostname}:${port}`));
    });
    socket.on('error', (error) => {
      socket.destroy();
      reject(error);
    });
  });
}

export function matchesCertHostname(hostname: string, cert: TlsCertInfo): boolean {
  const target = hostname.toLowerCase().replace(/\.$/, '');
  const candidates: string[] = [];
  if (cert.altNames !== undefined && cert.altNames.length > 0) {
    candidates.push(...cert.altNames.map((name) => name.toLowerCase().replace(/\.$/, '')));
  } else if (cert.subjectCN !== undefined && cert.subjectCN.trim() !== '') {
    candidates.push(cert.subjectCN.trim().toLowerCase().replace(/\.$/, ''));
  }

  for (const pattern of candidates) {
    if (pattern === target) return true;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      const targetParts = target.split('.');
      const suffixParts = suffix.split('.');
      if (targetParts.length === suffixParts.length + 1 && target.endsWith(`.${suffix}`)) {
        return true;
      }
    }
  }
  return false;
}

export async function auditTls(
  urlInput: string,
  opts: TlsAuditOptions = {},
): Promise<TlsAuditResult> {
  const parsed = normalizeUrl(urlInput);
  const httpsUrl = new URL(parsed.toString());
  httpsUrl.protocol = 'https:';
  const hostname = httpsUrl.hostname;
  const port = httpsUrl.port !== '' ? Number(httpsUrl.port) : 443;

  const minDays = opts.minDays ?? 7;
  const warnDays = Math.max(opts.warnDays ?? 30, minDays);
  const probe = opts.probe ?? defaultTlsProbe;
  const fetcher = opts.fetcher ?? defaultHttpFetcher;
  const now = (opts.now ?? (() => new Date()))();

  const checks: EvidenceCheck[] = [];
  const findings: EvidenceFinding[] = [];

  let cert: TlsCertInfo;
  try {
    cert = await probe(hostname, port);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    checks.push({
      id: 'tls.connection',
      name: 'TLS connection',
      status: 'error',
      details: message,
    });
    findings.push({
      id: 'tls-connection-error',
      ruleId: 'tls.connection-error',
      severity: 'high',
      title: 'TLS connection failed',
      message: `Unable to complete TLS handshake with ${hostname}:${port}: ${message}`,
      location: { url: httpsUrl.toString() },
      remediation: 'Verify that port 443 is reachable and serves a valid TLS configuration.',
    });
    return { url: httpsUrl.toString(), hostname, port, checks, findings };
  }

  if (cert.authorized === false) {
    const reason =
      cert.authorizationError !== undefined && cert.authorizationError.trim() !== ''
        ? cert.authorizationError
        : 'untrusted certificate chain';
    checks.push({
      id: 'tls.cert-trust',
      name: 'TLS certificate trust',
      status: 'fail',
      details: `Certificate is not trusted (${reason})`,
      metadata: { authorized: false, authorizationError: reason },
    });
    findings.push({
      id: 'tls-cert-untrusted',
      ruleId: 'tls.cert-untrusted',
      severity: 'high',
      title: 'Untrusted TLS certificate',
      message: `Certificate for ${hostname} failed trust verification: ${reason}.`,
      location: { url: httpsUrl.toString() },
      remediation: 'Install a certificate issued by a trusted CA with the full intermediate chain.',
    });
  } else if (cert.authorized === true) {
    checks.push({
      id: 'tls.cert-trust',
      name: 'TLS certificate trust',
      status: 'pass',
      details:
        cert.issuer !== undefined && cert.issuer !== ''
          ? `Trusted certificate chain (issuer: ${cert.issuer})`
          : 'Trusted certificate chain',
    });
  }

  const validFromMs = Date.parse(cert.validFrom);
  const validToMs = Date.parse(cert.validTo);
  let daysRemaining: number | undefined;

  if (!Number.isNaN(validFromMs) && validFromMs > now.getTime()) {
    if (!Number.isNaN(validToMs)) {
      daysRemaining = Math.floor((validToMs - now.getTime()) / MS_PER_DAY);
    }
    checks.push({
      id: 'tls.cert-expiry',
      name: 'TLS certificate expiry',
      status: 'fail',
      details: `Certificate is not yet valid (validFrom: ${cert.validFrom})`,
      metadata: {
        validFrom: cert.validFrom,
        validTo: cert.validTo,
        ...(daysRemaining !== undefined ? { daysRemaining } : {}),
      },
    });
    findings.push({
      id: 'tls-cert-not-yet-valid',
      ruleId: 'tls.cert-not-yet-valid',
      severity: 'high',
      title: 'TLS certificate is not yet valid',
      message: `Certificate for ${hostname} is not valid until ${cert.validFrom}.`,
      location: { url: httpsUrl.toString() },
      remediation:
        'Verify server clock synchronisation and deploy a currently valid TLS certificate.',
    });
  } else if (Number.isNaN(validToMs)) {
    checks.push({
      id: 'tls.cert-expiry',
      name: 'TLS certificate expiry',
      status: 'error',
      details: `Unable to parse certificate validTo date '${cert.validTo}'`,
    });
  } else {
    const exactDays = (validToMs - now.getTime()) / MS_PER_DAY;
    daysRemaining = Math.floor(exactDays);

    if (exactDays <= 0) {
      checks.push({
        id: 'tls.cert-expiry',
        name: 'TLS certificate expiry',
        status: 'fail',
        details: `Certificate expired on ${cert.validTo}`,
        metadata: { daysRemaining, validTo: cert.validTo },
      });
      findings.push({
        id: 'tls-cert-expired',
        ruleId: 'tls.cert-expired',
        severity: 'critical',
        title: 'TLS certificate has expired',
        message: `Certificate for ${hostname} expired on ${cert.validTo}.`,
        location: { url: httpsUrl.toString() },
        remediation: 'Renew and deploy a valid TLS certificate immediately.',
      });
    } else if (exactDays < minDays) {
      checks.push({
        id: 'tls.cert-expiry',
        name: 'TLS certificate expiry',
        status: 'fail',
        details: `Certificate expires in ${daysRemaining} day(s) (threshold: ${minDays}d)`,
        metadata: { daysRemaining, validTo: cert.validTo },
      });
      findings.push({
        id: 'tls-cert-expiring-soon',
        ruleId: 'tls.cert-expiring-soon',
        severity: 'high',
        title: 'TLS certificate expires soon',
        message: `Certificate for ${hostname} expires in ${daysRemaining} day(s) (minimum required: ${minDays} days).`,
        location: { url: httpsUrl.toString() },
        remediation: 'Renew the TLS certificate and check automated renewal jobs.',
      });
    } else if (exactDays < warnDays) {
      checks.push({
        id: 'tls.cert-expiry',
        name: 'TLS certificate expiry',
        status: 'warn',
        details: `Certificate expires in ${daysRemaining} day(s) (warning threshold: ${warnDays}d)`,
        metadata: { daysRemaining, validTo: cert.validTo },
      });
      findings.push({
        id: 'tls-cert-expiry-warning',
        ruleId: 'tls.cert-expiry-warning',
        severity: 'medium',
        title: `TLS certificate expiring within ${warnDays} days`,
        message: `Certificate for ${hostname} expires in ${daysRemaining} day(s).`,
        location: { url: httpsUrl.toString() },
        remediation: 'Schedule certificate renewal before expiry.',
      });
    } else {
      checks.push({
        id: 'tls.cert-expiry',
        name: 'TLS certificate expiry',
        status: 'pass',
        details: `Valid for ${daysRemaining} day(s) until ${cert.validTo}`,
        metadata: { daysRemaining, validTo: cert.validTo },
      });
    }
  }

  if (matchesCertHostname(hostname, cert)) {
    checks.push({
      id: 'tls.hostname-match',
      name: 'TLS hostname match',
      status: 'pass',
      details: `${hostname} matches certificate identity`,
    });
  } else {
    checks.push({
      id: 'tls.hostname-match',
      name: 'TLS hostname match',
      status: 'fail',
      details: `${hostname} does not match certificate SANs or CN`,
    });
    findings.push({
      id: 'tls-hostname-mismatch',
      ruleId: 'tls.hostname-mismatch',
      severity: 'high',
      title: 'TLS certificate hostname mismatch',
      message: `Certificate does not match hostname ${hostname}.`,
      location: { url: httpsUrl.toString() },
      remediation: `Issue a certificate whose Subject Alternative Names include ${hostname}.`,
    });
  }

  if (cert.protocol === null || cert.protocol === '') {
    checks.push({
      id: 'tls.protocol',
      name: 'TLS protocol version',
      status: 'warn',
      details: 'TLS protocol version was not reported',
    });
  } else if (ALLOWED_PROTOCOLS.has(cert.protocol)) {
    checks.push({
      id: 'tls.protocol',
      name: 'TLS protocol version',
      status: 'pass',
      details: cert.protocol,
    });
  } else {
    checks.push({
      id: 'tls.protocol',
      name: 'TLS protocol version',
      status: 'fail',
      details: `Unsupported or weak protocol: ${cert.protocol}`,
    });
    findings.push({
      id: 'tls-weak-protocol',
      ruleId: 'tls.weak-protocol',
      severity: 'high',
      title: 'Weak TLS protocol version',
      message: `Server negotiated ${cert.protocol}; require TLSv1.2 or TLSv1.3.`,
      location: { url: httpsUrl.toString() },
      remediation: 'Disable legacy SSL/TLS protocols and enable TLSv1.2 and TLSv1.3.',
    });
  }

  try {
    const response = await fetcher(httpsUrl.toString(), {
      redirect: 'follow',
      maxBytes: 0,
      ...(opts.allowPrivateTargets ? { allowPrivateTargets: true } : {}),
    });
    const hsts = getHeader(response.headers, 'strict-transport-security');
    const xcto = getHeader(response.headers, 'x-content-type-options');
    const csp = getHeader(response.headers, 'content-security-policy');
    const referrerPolicy = getHeader(response.headers, 'referrer-policy');

    const hstsMatch = hsts !== undefined ? /max-age\s*=\s*"?(\d+)"?/i.exec(hsts) : null;
    if (hsts !== undefined && hstsMatch !== null) {
      const maxAge = Number(hstsMatch[1] ?? '0');
      if (maxAge >= 15_552_000) {
        checks.push({
          id: 'tls.header-hsts',
          name: 'Strict-Transport-Security header',
          status: 'pass',
          details: hsts,
        });
      } else {
        checks.push({
          id: 'tls.header-hsts',
          name: 'Strict-Transport-Security header',
          status: 'warn',
          details: `HSTS max-age is low (${maxAge}s): ${hsts}`,
        });
        findings.push({
          id: 'tls-hsts-low-max-age',
          ruleId: 'tls.hsts-low-max-age',
          severity: 'low',
          title: 'HSTS max-age below 180 days',
          message: `Strict-Transport-Security max-age is ${maxAge} seconds.`,
          location: { url: httpsUrl.toString() },
          remediation: 'Set Strict-Transport-Security max-age to at least 15552000 (180 days).',
        });
      }
    } else {
      checks.push({
        id: 'tls.header-hsts',
        name: 'Strict-Transport-Security header',
        status: 'warn',
        details: 'Header missing',
      });
      findings.push({
        id: 'tls-missing-hsts',
        ruleId: 'tls.missing-hsts',
        severity: 'medium',
        title: 'Missing Strict-Transport-Security header',
        message: `${httpsUrl.toString()} does not return a Strict-Transport-Security header.`,
        location: { url: httpsUrl.toString() },
        remediation: 'Add Strict-Transport-Security: max-age=31536000; includeSubDomains.',
      });
    }

    if (xcto !== undefined && xcto.trim().toLowerCase() === 'nosniff') {
      checks.push({
        id: 'tls.header-x-content-type-options',
        name: 'X-Content-Type-Options header',
        status: 'pass',
        details: xcto,
      });
    } else {
      checks.push({
        id: 'tls.header-x-content-type-options',
        name: 'X-Content-Type-Options header',
        status: 'warn',
        details: xcto === undefined ? 'Header missing' : `Unexpected value '${xcto}'`,
      });
      findings.push({
        id: 'tls-missing-x-content-type-options',
        ruleId: 'tls.missing-x-content-type-options',
        severity: 'medium',
        title: 'Missing or invalid X-Content-Type-Options header',
        message: 'Expected X-Content-Type-Options: nosniff.',
        location: { url: httpsUrl.toString() },
        remediation: 'Send X-Content-Type-Options: nosniff on all responses.',
      });
    }

    if (csp !== undefined && csp.trim() !== '') {
      checks.push({
        id: 'tls.header-csp',
        name: 'Content-Security-Policy header',
        status: 'pass',
        details: 'Present',
      });
    } else {
      checks.push({
        id: 'tls.header-csp',
        name: 'Content-Security-Policy header',
        status: 'warn',
        details: 'Header missing',
      });
      findings.push({
        id: 'tls-missing-csp',
        ruleId: 'tls.missing-csp',
        severity: 'medium',
        title: 'Missing Content-Security-Policy header',
        message: `${httpsUrl.toString()} does not return a Content-Security-Policy header.`,
        location: { url: httpsUrl.toString() },
        remediation:
          'Define a Content-Security-Policy header restricting script and frame sources.',
      });
    }

    if (referrerPolicy !== undefined && referrerPolicy.trim() !== '') {
      checks.push({
        id: 'tls.header-referrer-policy',
        name: 'Referrer-Policy header',
        status: 'pass',
        details: referrerPolicy,
      });
    } else {
      checks.push({
        id: 'tls.header-referrer-policy',
        name: 'Referrer-Policy header',
        status: 'warn',
        details: 'Header missing',
      });
      findings.push({
        id: 'tls-missing-referrer-policy',
        ruleId: 'tls.missing-referrer-policy',
        severity: 'low',
        title: 'Missing Referrer-Policy header',
        message: `${httpsUrl.toString()} does not return a Referrer-Policy header.`,
        location: { url: httpsUrl.toString() },
        remediation: 'Send Referrer-Policy: strict-origin-when-cross-origin.',
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    checks.push({
      id: 'tls.security-headers',
      name: 'HTTP security headers',
      status: 'error',
      details: `Failed to fetch headers: ${message}`,
    });
  }

  return {
    url: httpsUrl.toString(),
    hostname,
    port,
    cert,
    daysRemaining,
    checks,
    findings,
    metadata: {
      hostname,
      port,
      protocol: cert.protocol,
      validTo: cert.validTo,
      daysRemaining,
    },
  };
}
