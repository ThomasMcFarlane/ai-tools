import { existsSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';
import {
  fetchText,
  type EvidenceCheck,
  type EvidenceFinding,
  type FetchTextOptions,
  type FetchTextResult,
} from '@ai-tools/agent-kit';
import { z } from 'zod';

export const RouteEntrySchema = z.object({
  path: z.string().min(1),
  kind: z.enum(['content', 'filter', 'collection', 'action']).optional(),
  history: z.enum(['push', 'replace']).optional(),
  expectedStatus: z.number().int().min(100).max(599).optional(),
  canonical: z.boolean().optional(),
  links: z.array(z.string().min(1)).optional(),
});

export type RouteEntry = z.infer<typeof RouteEntrySchema>;

export const RouteManifestSchema = z.object({
  baseUrl: z.string().url().optional(),
  routes: z.array(RouteEntrySchema).min(1),
});

export type RouteManifest = z.infer<typeof RouteManifestSchema>;

export type HttpFetcher = (url: string, opts?: FetchTextOptions) => Promise<FetchTextResult>;

export interface RouteAuditOptions {
  fetcher?: HttpFetcher;
  checkLinks?: boolean;
  timeoutMs?: number;
}

export interface RouteAuditResult {
  manifest: RouteManifest;
  checks: EvidenceCheck[];
  findings: EvidenceFinding[];
}

const IDENTITY_QUERY_KEYS = new Set([
  'id',
  'itemid',
  'emailid',
  'userid',
  'docid',
  'pageid',
  'postid',
  'productid',
  'slug',
  'entityid',
]);

const FILTER_PATH_SEGMENTS = new Set(['filter', 'sort', 'order', 'search']);

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseSimpleYamlManifest(text: string): unknown {
  const result: Record<string, unknown> = {};
  const routes: Array<Record<string, unknown>> = [];
  let inRoutes = false;
  let routeItemIndent: number | null = null;
  let currentRoute: Record<string, unknown> | null = null;
  let currentListKey: string | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const stripped = rawLine.replace(/\s+#.*$/, '');
    if (stripped.trim() === '' || stripped.trim().startsWith('#')) continue;

    const indent = stripped.length - stripped.trimStart().length;
    const line = stripped.trim();

    if (indent === 0 && !(inRoutes && line.startsWith('- '))) {
      inRoutes = false;
      routeItemIndent = null;
      currentRoute = null;
      currentListKey = null;
      if (line === 'routes:') {
        inRoutes = true;
        result.routes = routes;
        continue;
      }
      const sep = line.indexOf(':');
      if (sep !== -1) {
        const key = line.slice(0, sep).trim();
        const val = line.slice(sep + 1).trim();
        result[key] = parseScalar(val);
      }
      continue;
    }

    if (!inRoutes) continue;

    if (line.startsWith('- ')) {
      if (
        currentRoute !== null &&
        currentListKey !== null &&
        routeItemIndent !== null &&
        indent > routeItemIndent
      ) {
        const arr = (currentRoute[currentListKey] as unknown[]) ?? [];
        arr.push(parseScalar(line.slice(2).trim()));
        currentRoute[currentListKey] = arr;
        continue;
      }

      if (routeItemIndent === null) {
        routeItemIndent = indent;
      }

      if (indent === routeItemIndent) {
        currentListKey = null;
        const entryText = line.slice(2).trim();
        const entry: Record<string, unknown> = {};
        const sep = entryText.indexOf(':');
        if (sep !== -1) {
          const key = entryText.slice(0, sep).trim();
          const val = entryText.slice(sep + 1).trim();
          entry[key] = parseScalar(val);
        }
        routes.push(entry);
        currentRoute = entry;
        continue;
      }
    }

    if (currentRoute !== null) {
      const sep = line.indexOf(':');
      if (sep !== -1) {
        const key = line.slice(0, sep).trim();
        const val = line.slice(sep + 1).trim();
        if (val === '') {
          currentListKey = key;
          currentRoute[key] = [];
        } else {
          currentListKey = null;
          currentRoute[key] = parseScalar(val);
        }
      }
    }
  }

  return result;
}

export function loadRouteManifest(manifestOrUrl: string): RouteManifest {
  const trimmed = manifestOrUrl.trim();

  if (/^https?:\/\//i.test(trimmed)) {
    const urls = trimmed
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    const firstUrl = new URL(urls[0]!);
    const baseUrl = `${firstUrl.protocol}//${firstUrl.host}`;
    return RouteManifestSchema.parse({
      baseUrl,
      routes: urls.map((u) => {
        const parsed = new URL(u);
        return {
          path:
            parsed.origin === firstUrl.origin
              ? `${parsed.pathname}${parsed.search}`
              : parsed.toString(),
          canonical: true,
        };
      }),
    });
  }

  if (!existsSync(trimmed)) {
    throw new Error(`route manifest or URL not found: ${manifestOrUrl}`);
  }

  const rawText = readFileSync(trimmed, 'utf8');
  const ext = extname(trimmed).toLowerCase();
  let parsed: unknown;
  if (ext === '.yaml' || ext === '.yml') {
    parsed = parseSimpleYamlManifest(rawText);
  } else {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      const lines = rawText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== '' && !line.startsWith('#'));
      if (lines.length > 0 && lines.every((line) => /^https?:\/\//i.test(line))) {
        const first = new URL(lines[0]!);
        parsed = {
          baseUrl: `${first.protocol}//${first.host}`,
          routes: lines.map((line) => {
            const u = new URL(line);
            return {
              path: u.origin === first.origin ? `${u.pathname}${u.search}` : u.toString(),
              canonical: true,
            };
          }),
        };
      } else {
        throw new Error(`invalid JSON route manifest: ${manifestOrUrl}`);
      }
    }
  }

  return RouteManifestSchema.parse(parsed);
}

function resolveRouteUrl(routePath: string, baseUrl?: string): URL {
  if (/^https?:\/\//i.test(routePath)) {
    return new URL(routePath);
  }
  return new URL(routePath, baseUrl ?? 'https://example.com');
}

function extractHtmlLinks(html: string, pageUrl: URL): string[] {
  const links: string[] = [];
  const hrefRegex = /<a\b[^<>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let match: RegExpExecArray | null;
  while ((match = hrefRegex.exec(html)) !== null) {
    const rawHref = (match[1] ?? match[2] ?? '').trim();
    if (
      rawHref === '' ||
      rawHref.startsWith('#') ||
      rawHref.startsWith('mailto:') ||
      rawHref.startsWith('tel:') ||
      rawHref.startsWith('javascript:')
    ) {
      continue;
    }
    try {
      const resolved = new URL(rawHref, pageUrl);
      resolved.hash = '';
      if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
        links.push(resolved.toString());
      }
    } catch {
      continue;
    }
  }
  return [...new Set(links)];
}

export async function runRouteAudit(
  manifest: RouteManifest,
  opts: RouteAuditOptions = {},
): Promise<RouteAuditResult> {
  const fetcher: HttpFetcher = opts.fetcher ?? fetchText;
  const checks: EvidenceCheck[] = [];
  const findings: EvidenceFinding[] = [];
  let seq = 0;
  const nextId = (prefix: string): string => {
    seq += 1;
    return `${prefix}-${seq}`;
  };

  let conventionFailures = 0;
  let historyFailures = 0;
  let reachabilityFailures = 0;
  let reachabilityErrors = 0;

  for (const route of manifest.routes) {
    const resolved = resolveRouteUrl(route.path, manifest.baseUrl);
    const fullUrl = resolved.toString();

    // 1. URL path vs query contract
    for (const [key] of resolved.searchParams.entries()) {
      if (IDENTITY_QUERY_KEYS.has(key.toLowerCase())) {
        conventionFailures += 1;
        findings.push({
          id: nextId('route-identity-query'),
          ruleId: 'routes.identity-in-query',
          severity: 'high',
          title: 'Content identity placed in query string',
          message: `Route "${route.path}" puts identity parameter "${key}" in the query string instead of a path segment.`,
          location: { url: fullUrl },
          remediation: `Move "${key}" into a path segment (for example /items/<id>).`,
        });
      }
    }

    const segments = resolved.pathname
      .split('/')
      .map((seg) => seg.toLowerCase())
      .filter(Boolean);
    for (const seg of segments) {
      if (FILTER_PATH_SEGMENTS.has(seg)) {
        conventionFailures += 1;
        findings.push({
          id: nextId('route-filter-path'),
          ruleId: 'routes.filter-in-path',
          severity: 'medium',
          title: 'Filter or sort state placed in path segment',
          message: `Route "${route.path}" uses path segment "/${seg}/" instead of query string parameters.`,
          location: { url: fullUrl },
          remediation: 'Represent filters, search queries and sorting in the query string.',
        });
      }
    }

    // 2. History push/replace contract
    if (route.kind === 'content' && route.history === 'replace') {
      historyFailures += 1;
      findings.push({
        id: nextId('route-history-content'),
        ruleId: 'routes.history-contract',
        severity: 'high',
        title: 'Content route uses history replace instead of push',
        message: `Content route "${route.path}" declares history="replace"; content navigation must push history.`,
        location: { url: fullUrl },
        remediation: 'Use history push for content identity navigation.',
      });
    }

    if (route.kind === 'filter' && route.history === 'push') {
      historyFailures += 1;
      findings.push({
        id: nextId('route-history-filter'),
        ruleId: 'routes.history-contract',
        severity: 'medium',
        title: 'Filter route uses history push instead of replace',
        message: `Filter route "${route.path}" declares history="push"; filter transitions should replace history.`,
        location: { url: fullUrl },
        remediation: 'Use history replace for filter and query-string updates.',
      });
    }

    // 3. Reachability & broken links (when baseUrl or absolute URL is provided)
    const canFetch = manifest.baseUrl !== undefined || /^https?:\/\//i.test(route.path);
    if (canFetch) {
      try {
        const res = await fetcher(fullUrl, {
          retries: 0,
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        });
        const expected = route.expectedStatus;
        const ok =
          expected !== undefined ? res.status === expected : res.status >= 200 && res.status < 400;
        if (!ok) {
          reachabilityFailures += 1;
          findings.push({
            id: nextId('route-status'),
            ruleId: 'routes.broken-route',
            severity: 'high',
            title: `Route returned HTTP ${res.status}`,
            message:
              expected !== undefined
                ? `Route "${fullUrl}" returned HTTP ${res.status}, expected ${expected}.`
                : `Route "${fullUrl}" returned error status HTTP ${res.status}.`,
            location: { url: fullUrl },
            remediation: 'Fix the route handler or update the route manifest.',
            metadata: { status: res.status, expectedStatus: expected },
          });
        }

        const linksToCheck: string[] = [];
        if (route.links !== undefined) {
          for (const link of route.links) {
            const resolvedLink = resolveRouteUrl(link, fullUrl);
            resolvedLink.hash = '';
            linksToCheck.push(resolvedLink.toString());
          }
        }
        if (opts.checkLinks === true && /<a\b/i.test(res.text)) {
          linksToCheck.push(...extractHtmlLinks(res.text, resolved));
        }

        for (const linkUrl of [...new Set(linksToCheck)]) {
          try {
            const linkRes = await fetcher(linkUrl, {
              retries: 0,
              ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
            });
            if (linkRes.status >= 400) {
              reachabilityFailures += 1;
              findings.push({
                id: nextId('route-broken-link'),
                ruleId: 'routes.broken-link',
                severity: 'high',
                title: `Broken link returned HTTP ${linkRes.status}`,
                message: `Link "${linkUrl}" from "${fullUrl}" returned HTTP ${linkRes.status}.`,
                location: { url: linkUrl },
                remediation: 'Update or remove the broken link.',
                metadata: { status: linkRes.status, sourceUrl: fullUrl },
              });
            }
          } catch (error) {
            reachabilityErrors += 1;
            const reason = error instanceof Error ? error.message : String(error);
            findings.push({
              id: nextId('route-link-error'),
              ruleId: 'routes.link-unreachable',
              severity: 'high',
              title: 'Linked URL unreachable',
              message: `Failed to fetch linked URL "${linkUrl}": ${reason}`,
              location: { url: linkUrl },
            });
          }
        }
      } catch (error) {
        reachabilityErrors += 1;
        const reason = error instanceof Error ? error.message : String(error);
        findings.push({
          id: nextId('route-fetch-error'),
          ruleId: 'routes.unreachable',
          severity: 'high',
          title: 'Route unreachable',
          message: `Failed to reach "${fullUrl}": ${reason}`,
          location: { url: fullUrl },
        });
      }
    }
  }

  checks.push({
    id: 'routes-url-conventions',
    name: 'URL path and query conventions',
    status: conventionFailures > 0 ? 'fail' : 'pass',
    details:
      conventionFailures > 0
        ? `${conventionFailures} URL convention violation(s) found.`
        : `All ${manifest.routes.length} route(s) follow path/query conventions.`,
  });

  checks.push({
    id: 'routes-history-contract',
    name: 'History push/replace contract',
    status: historyFailures > 0 ? 'fail' : 'pass',
    details:
      historyFailures > 0
        ? `${historyFailures} history contract violation(s) found.`
        : 'History push/replace declarations match route kinds.',
  });

  const anyFetchable =
    manifest.baseUrl !== undefined || manifest.routes.some((r) => /^https?:\/\//i.test(r.path));
  checks.push({
    id: 'routes-reachability',
    name: 'Canonical route and link reachability',
    status: !anyFetchable
      ? 'skip'
      : reachabilityErrors > 0
        ? 'error'
        : reachabilityFailures > 0
          ? 'fail'
          : 'pass',
    details: !anyFetchable
      ? 'Skipped reachability check because no baseUrl or absolute URL was provided.'
      : reachabilityErrors > 0
        ? `${reachabilityErrors} network error(s) and ${reachabilityFailures} HTTP failure(s).`
        : reachabilityFailures > 0
          ? `${reachabilityFailures} broken route(s) or link(s) detected.`
          : `All ${manifest.routes.length} route(s) returned healthy HTTP responses.`,
  });

  return { manifest, checks, findings };
}
