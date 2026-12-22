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

export async function defaultHttpFetcher(
  url: string,
  opts: HttpRequestOptions = {},
): Promise<HttpResponse> {
  const response = await fetch(url, {
    method: opts.method ?? 'GET',
    redirect: opts.redirect ?? 'follow',
    headers: {
      'user-agent': DEFAULT_USER_AGENT,
      ...opts.headers,
    },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
  });

  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });

  const body = await response.text();
  return {
    url: response.url || url,
    status: response.status,
    headers,
    body,
  };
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
