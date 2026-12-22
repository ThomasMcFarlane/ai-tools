import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { EvidenceCheck, EvidenceFinding } from '@ai-tools/agent-kit';

export class WebmasterError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = 'WebmasterError';
    this.exitCode = exitCode;
  }
}

export interface HttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  redirect?: 'follow' | 'manual';
  timeoutMs?: number;
  maxBytes?: number;
  allowPrivateTargets?: boolean;
}

export interface HttpResponse {
  url: string;
  status: number;
  headers: Record<string, string>;
  body: string;
}

export type HttpFetcher = (url: string, opts?: HttpRequestOptions) => Promise<HttpResponse>;

export interface AuditSectionResult {
  checks: EvidenceCheck[];
  findings: EvidenceFinding[];
  metadata?: Record<string, unknown>;
}

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (compatible; ai-tools-webmaster/0.1.0; +https://example.org/webmaster)';
export const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_FOLLOW_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function stripBrackets(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isPrivateIpv4Octets(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return isPrivateIpv4Octets(nums[0]!, nums[1]!);
}

function isPrivateIpv6(ip: string): boolean {
  const noZone = ip.split('%')[0]?.toLowerCase() ?? '';
  if (
    noZone === '::' ||
    noZone === '::1' ||
    noZone === '0:0:0:0:0:0:0:0' ||
    noZone === '0:0:0:0:0:0:0:1'
  ) {
    return true;
  }

  const mappedMatch = /^::ffff:(.+)$/i.exec(noZone);
  if (mappedMatch !== null) {
    const mapped = mappedMatch[1]!;
    if (mapped.includes('.')) {
      return isPrivateIpv4(mapped);
    }
    const hexParts = mapped.split(':');
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0]!, 16);
      const lo = parseInt(hexParts[1]!, 16);
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff);
      }
    }
  }

  const firstSegment = noZone.split(':')[0] ?? '';
  if (firstSegment !== '') {
    const firstHextet = parseInt(firstSegment, 16);
    if (!Number.isNaN(firstHextet)) {
      if (firstHextet >= 0xfc00 && firstHextet <= 0xfdff) return true;
      if (firstHextet >= 0xfe80 && firstHextet <= 0xfebf) return true;
      if (firstHextet >= 0xff00) return true;
    }
  }

  return false;
}

export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const bare = stripBrackets(hostname);
  if (bare === '') return true;
  if (bare === 'localhost' || bare.endsWith('.localhost') || bare === 'localhost.localdomain') {
    return true;
  }
  const ipVersion = isIP(bare);
  if (ipVersion === 4) return isPrivateIpv4(bare);
  if (ipVersion === 6) return isPrivateIpv6(bare);
  return false;
}

async function assertSafeHttpTarget(url: URL, allowPrivateTargets?: boolean): Promise<void> {
  if (allowPrivateTargets === true) return;
  if (isPrivateOrLoopbackHost(url.hostname)) {
    throw new WebmasterError(
      `blocked request to private, link-local or loopback host '${url.hostname}'`,
    );
  }
  const bare = stripBrackets(url.hostname);
  if (isIP(bare) === 0) {
    let addresses: Array<{ address: string }>;
    try {
      addresses = await lookup(bare, { all: true });
    } catch {
      return;
    }
    for (const entry of addresses) {
      if (isPrivateOrLoopbackHost(entry.address)) {
        throw new WebmasterError(
          `blocked request to '${url.hostname}' resolving to private or loopback address '${entry.address}'`,
        );
      }
    }
  }
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<string> {
  if (maxBytes <= 0) {
    await response.body?.cancel();
    return '';
  }
  if (response.body === null) {
    return '';
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let total = 0;
  let output = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;

      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          output += decoder.decode(value.subarray(0, remaining), { stream: true });
        }
        await reader.cancel();
        break;
      }

      output += decoder.decode(value, { stream: true });
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  output += decoder.decode();
  return output;
}

export async function defaultHttpFetcher(
  url: string,
  opts: HttpRequestOptions = {},
): Promise<HttpResponse> {
  const redirectMode = opts.redirect ?? 'follow';
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BODY_BYTES;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const allowPrivateTargets = opts.allowPrivateTargets ?? false;

  let currentUrl = normalizeUrl(url);
  let method = opts.method ?? 'GET';

  for (let hop = 0; hop <= MAX_FOLLOW_REDIRECTS; hop += 1) {
    await assertSafeHttpTarget(currentUrl, allowPrivateTargets);

    const response = await fetch(currentUrl.toString(), {
      method,
      redirect: 'manual',
      headers: {
        'user-agent': DEFAULT_USER_AGENT,
        ...opts.headers,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    const location = headers.location;
    if (
      redirectMode === 'follow' &&
      REDIRECT_STATUSES.has(response.status) &&
      location !== undefined &&
      location.trim() !== ''
    ) {
      await response.body?.cancel();
      if (hop === MAX_FOLLOW_REDIRECTS) {
        throw new WebmasterError(`exceeded maximum of ${MAX_FOLLOW_REDIRECTS} HTTP redirects`);
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl.toString());
      } catch {
        throw new WebmasterError(`invalid redirect Location header '${location}'`);
      }
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new WebmasterError(
          `unsupported redirect URL scheme '${nextUrl.protocol}': expected http or https`,
        );
      }
      if (response.status === 303 && method !== 'GET' && method !== 'HEAD') {
        method = 'GET';
      }
      currentUrl = nextUrl;
      continue;
    }

    const body = await readBoundedBody(response, maxBytes);
    return {
      url: response.url || currentUrl.toString(),
      status: response.status,
      headers,
      body,
    };
  }

  throw new WebmasterError(`exceeded maximum of ${MAX_FOLLOW_REDIRECTS} HTTP redirects`);
}

export function normalizeUrl(input: string): URL {
  const trimmed = input.trim();
  if (trimmed === '') {
    throw new WebmasterError('URL must not be empty');
  }
  const withScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new WebmasterError(`invalid URL: '${input}'`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebmasterError(`unsupported URL scheme '${parsed.protocol}': expected http or https`);
  }
  if (parsed.hostname === '') {
    throw new WebmasterError(`invalid URL: missing hostname in '${input}'`);
  }
  return parsed;
}

export function extractDomain(input: string): string {
  const trimmed = input.trim();
  if (trimmed === '') {
    throw new WebmasterError('domain must not be empty');
  }
  const url = normalizeUrl(trimmed);
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host === '' || !/^[a-z0-9.-]+$/.test(host)) {
    throw new WebmasterError(`invalid domain: '${input}'`);
  }
  return host;
}

export function getHeader(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}
