import { readFileSync, statSync } from 'node:fs';
import type { EvidenceCheck, EvidenceFinding } from '@ai-tools/agent-kit';
import {
  defaultHttpFetcher,
  isPrivateOrLoopbackHost,
  normalizeUrl,
  type AuditSectionResult,
  type HttpFetcher,
} from './types.js';

export interface JsonLdBlock {
  raw: string;
  valid: boolean;
  error?: string;
}

export interface HtmlSeoReport {
  lang: string | null;
  title: string | null;
  titleLength: number;
  description: string | null;
  descriptionLength: number;
  canonical: string | null;
  robots: string | null;
  noindex: boolean;
  h1Count: number;
  h1Texts: string[];
  openGraph: {
    title: string | null;
    description: string | null;
    image: string | null;
    url: string | null;
  };
  twitter: {
    card: string | null;
    title: string | null;
    description: string | null;
    image: string | null;
  };
  jsonLd: JsonLdBlock[];
}

export interface RobotsReport {
  disallowed: boolean;
  matchedRule: string | null;
  disallowRules: string[];
  allowRules: string[];
  sitemaps: string[];
}

export interface SitemapReport {
  kind: 'urlset' | 'sitemapindex' | 'unknown';
  valid: boolean;
  urls: string[];
  urlCount: number;
  error?: string;
}

export interface SeoAuditOptions {
  fetcher?: HttpFetcher;
  readFile?: (path: string) => string;
  isLocalFile?: boolean;
  allowPrivateTargets?: boolean;
}

export interface SeoAuditResult extends AuditSectionResult {
  target: string;
  source: 'url' | 'file';
  html: HtmlSeoReport;
  robots?: RobotsReport;
  sitemap?: SitemapReport;
}

function stripComments(html: string): string {
  const parts: string[] = [];
  let pos = 0;
  while (pos < html.length) {
    const start = html.indexOf('<!--', pos);
    if (start === -1) {
      parts.push(html.slice(pos));
      break;
    }
    parts.push(html.slice(pos, start));
    const end = html.indexOf('-->', start + 4);
    if (end === -1) {
      parts.push(html.slice(start));
      break;
    }
    pos = end + 3;
  }
  return parts.join('');
}

interface ExtractedElement {
  openTag: string;
  innerHtml: string;
}

function isTagNameBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === '>' || ch === '/' || /\s/.test(ch);
}

function extractElements(source: string, tagName: string): ExtractedElement[] {
  const results: ExtractedElement[] = [];
  const lower = source.toLowerCase();
  const openPrefix = `<${tagName.toLowerCase()}`;
  const closePrefix = `</${tagName.toLowerCase()}`;
  let pos = 0;

  while (pos < source.length) {
    const start = lower.indexOf(openPrefix, pos);
    if (start === -1) break;

    if (!isTagNameBoundary(lower[start + openPrefix.length])) {
      pos = start + openPrefix.length;
      continue;
    }

    const openEnd = source.indexOf('>', start + openPrefix.length);
    if (openEnd === -1) break;

    let closeSearch = openEnd + 1;
    let closeStart = -1;
    let closeEnd = -1;
    while (closeSearch < lower.length) {
      const idx = lower.indexOf(closePrefix, closeSearch);
      if (idx === -1) break;
      let after = idx + closePrefix.length;
      while (after < lower.length && /\s/.test(lower[after] ?? '')) {
        after += 1;
      }
      if (lower[after] === '>') {
        closeStart = idx;
        closeEnd = after;
        break;
      }
      closeSearch = idx + closePrefix.length;
    }

    if (closeStart === -1) break;

    results.push({
      openTag: source.slice(start, openEnd + 1),
      innerHtml: source.slice(openEnd + 1, closeStart),
    });
    pos = closeEnd + 1;
  }

  return results;
}

function decodeBasicEntities(text: string): string {
  return text
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function parseAttributes(tagOpen: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  const inner = tagOpen.replace(/^<\s*[a-zA-Z0-9-]+\s*/, '').replace(/\/?\s*>$/, '');
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(inner)) !== null) {
    const name = match[1]?.toLowerCase();
    if (name === undefined || name === '') continue;
    const rawVal = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[name] = decodeBasicEntities(rawVal.trim());
  }
  return attrs;
}

function stripInnerTags(html: string): string {
  return decodeBasicEntities(
    html
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

export function parseHtmlSeo(rawHtml: string): HtmlSeoReport {
  const html = stripComments(rawHtml);

  const htmlTagMatch = /<html\b[^>]*>/i.exec(html);
  const htmlAttrs = htmlTagMatch !== null ? parseAttributes(htmlTagMatch[0]) : {};
  const lang = htmlAttrs.lang !== undefined && htmlAttrs.lang !== '' ? htmlAttrs.lang : null;

  const titleElements = extractElements(html, 'title');
  const titleText =
    titleElements.length > 0 ? stripInnerTags(titleElements[0]?.innerHtml ?? '') : '';
  const title = titleText !== '' ? titleText : null;

  let description: string | null = null;
  const robotsValues: string[] = [];
  const openGraph: HtmlSeoReport['openGraph'] = {
    title: null,
    description: null,
    image: null,
    url: null,
  };
  const twitter: HtmlSeoReport['twitter'] = {
    card: null,
    title: null,
    description: null,
    image: null,
  };

  const metaRegex = /<meta\b[^>]*>/gi;
  let metaMatch: RegExpExecArray | null;
  while ((metaMatch = metaRegex.exec(html)) !== null) {
    const attrs = parseAttributes(metaMatch[0]);
    const name = attrs.name?.toLowerCase();
    const property = attrs.property?.toLowerCase();
    const content = attrs.content ?? '';

    if (name === 'description' && description === null && content !== '') {
      description = content;
    } else if (name === 'robots' && content !== '') {
      robotsValues.push(content);
    }

    const ogKey = property ?? name;
    if (ogKey === 'og:title' && content !== '') openGraph.title = content;
    if (ogKey === 'og:description' && content !== '') openGraph.description = content;
    if (ogKey === 'og:image' && content !== '') openGraph.image = content;
    if (ogKey === 'og:url' && content !== '') openGraph.url = content;

    const twKey = name ?? property;
    if (twKey === 'twitter:card' && content !== '') twitter.card = content;
    if (twKey === 'twitter:title' && content !== '') twitter.title = content;
    if (twKey === 'twitter:description' && content !== '') twitter.description = content;
    if (twKey === 'twitter:image' && content !== '') twitter.image = content;
  }

  let canonical: string | null = null;
  const linkRegex = /<link\b[^>]*>/gi;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = linkRegex.exec(html)) !== null) {
    const attrs = parseAttributes(linkMatch[0]);
    const rel = attrs.rel?.toLowerCase().split(/\s+/) ?? [];
    if (rel.includes('canonical') && attrs.href !== undefined && attrs.href !== '') {
      canonical = attrs.href;
      break;
    }
  }

  const robots = robotsValues.length > 0 ? robotsValues.join(', ') : null;

  const h1Texts: string[] = [];
  for (const el of extractElements(html, 'h1')) {
    h1Texts.push(stripInnerTags(el.innerHtml));
  }

  const jsonLd: JsonLdBlock[] = [];
  for (const el of extractElements(html, 'script')) {
    const attrs = parseAttributes(el.openTag);
    const type = attrs.type?.toLowerCase().split(';')[0]?.trim();
    if (type !== 'application/ld+json') continue;
    const raw = el.innerHtml.trim();
    try {
      JSON.parse(raw);
      jsonLd.push({ raw, valid: true });
    } catch (error) {
      jsonLd.push({
        raw,
        valid: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const noindex =
    robots !== null &&
    robots
      .toLowerCase()
      .split(/[\s,]+/)
      .includes('noindex');

  return {
    lang,
    title,
    titleLength: title?.length ?? 0,
    description,
    descriptionLength: description?.length ?? 0,
    canonical,
    robots,
    noindex,
    h1Count: h1Texts.length,
    h1Texts,
    openGraph,
    twitter,
    jsonLd,
  };
}

function robotsRuleMatches(rule: string, targetPath: string): boolean {
  if (rule === '') return false;
  if (rule === '/') return true;

  const endAnchored = rule.endsWith('$');
  const pattern = endAnchored ? rule.slice(0, -1) : rule;
  if (pattern === '') {
    return endAnchored ? targetPath === '' : true;
  }

  const parts = pattern.split('*');
  if (parts.length === 1) {
    return endAnchored ? targetPath === pattern : targetPath.startsWith(pattern);
  }

  const first = parts[0] ?? '';
  if (!targetPath.startsWith(first)) return false;

  let pos = first.length;
  let endLimit = targetPath.length;
  let middleEnd = parts.length;

  if (endAnchored) {
    const last = parts[parts.length - 1] ?? '';
    if (!targetPath.endsWith(last)) return false;
    endLimit = targetPath.length - last.length;
    if (endLimit < pos) return false;
    middleEnd = parts.length - 1;
  }

  for (let i = 1; i < middleEnd; i += 1) {
    const chunk = parts[i] ?? '';
    if (chunk === '') continue;
    const idx = targetPath.indexOf(chunk, pos);
    if (idx === -1 || idx + chunk.length > endLimit) return false;
    pos = idx + chunk.length;
  }

  return true;
}

export function parseRobotsTxt(text: string, targetPath = '/'): RobotsReport {
  const disallowRules: string[] = [];
  const allowRules: string[] = [];
  const sitemaps: string[] = [];

  let inWildcardGroup = false;
  let seenDirectiveInGroup = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const withoutComment = rawLine.replace(/#.*$/, '').trim();
    if (withoutComment === '') continue;
    const colonIndex = withoutComment.indexOf(':');
    if (colonIndex === -1) continue;
    const directive = withoutComment.slice(0, colonIndex).trim().toLowerCase();
    const value = withoutComment.slice(colonIndex + 1).trim();

    if (directive === 'sitemap') {
      if (value !== '') sitemaps.push(value);
      continue;
    }

    if (directive === 'user-agent') {
      if (seenDirectiveInGroup) {
        inWildcardGroup = false;
        seenDirectiveInGroup = false;
      }
      if (value === '*') {
        inWildcardGroup = true;
      }
      continue;
    }

    seenDirectiveInGroup = true;
    if (!inWildcardGroup) continue;

    if (directive === 'disallow' && value !== '') {
      disallowRules.push(value);
    } else if (directive === 'allow' && value !== '') {
      allowRules.push(value);
    }
  }

  let bestDisallow: string | null = null;
  for (const rule of disallowRules) {
    if (robotsRuleMatches(rule, targetPath)) {
      if (bestDisallow === null || rule.length > bestDisallow.length) {
        bestDisallow = rule;
      }
    }
  }

  let bestAllow: string | null = null;
  for (const rule of allowRules) {
    if (robotsRuleMatches(rule, targetPath)) {
      if (bestAllow === null || rule.length > bestAllow.length) {
        bestAllow = rule;
      }
    }
  }

  const disallowed =
    bestDisallow !== null && (bestAllow === null || bestDisallow.length > bestAllow.length);

  return {
    disallowed,
    matchedRule: disallowed ? bestDisallow : bestAllow,
    disallowRules,
    allowRules,
    sitemaps,
  };
}

export function parseSitemapXml(xml: string): SitemapReport {
  const trimmed = xml.trim();
  if (trimmed === '') {
    return {
      kind: 'unknown',
      valid: false,
      urls: [],
      urlCount: 0,
      error: 'sitemap XML is empty',
    };
  }

  const hasUrlsetOpen = /<urlset\b[^>]*>/i.test(trimmed);
  const hasUrlsetClose = /<\/urlset\s*>/i.test(trimmed);
  const hasIndexOpen = /<sitemapindex\b[^>]*>/i.test(trimmed);
  const hasIndexClose = /<\/sitemapindex\s*>/i.test(trimmed);

  let kind: SitemapReport['kind'] = 'unknown';
  if (hasUrlsetOpen && hasUrlsetClose) {
    kind = 'urlset';
  } else if (hasIndexOpen && hasIndexClose) {
    kind = 'sitemapindex';
  } else {
    return {
      kind: 'unknown',
      valid: false,
      urls: [],
      urlCount: 0,
      error: 'missing valid <urlset> or <sitemapindex> root element',
    };
  }

  const urls: string[] = [];
  for (const el of extractElements(trimmed, 'loc')) {
    const loc = decodeBasicEntities(el.innerHtml.trim());
    if (loc !== '') urls.push(loc);
  }

  return {
    kind,
    valid: urls.length > 0,
    urls,
    urlCount: urls.length,
    ...(urls.length === 0 ? { error: 'sitemap contains zero <loc> entries' } : {}),
  };
}

function buildHtmlChecks(
  report: HtmlSeoReport,
  location: { url?: string; path?: string },
): { checks: EvidenceCheck[]; findings: EvidenceFinding[] } {
  const checks: EvidenceCheck[] = [];
  const findings: EvidenceFinding[] = [];

  if (report.title === null) {
    checks.push({
      id: 'seo.title',
      name: 'HTML title tag',
      status: 'fail',
      details: 'Missing or empty <title> element',
    });
    findings.push({
      id: 'seo-title-missing',
      ruleId: 'seo.title-missing',
      severity: 'high',
      title: 'Missing page title',
      message: 'Document does not contain a non-empty <title> element.',
      location,
      remediation: 'Add a concise, descriptive <title> element (10-60 characters).',
    });
  } else if (report.titleLength < 10 || report.titleLength > 60) {
    checks.push({
      id: 'seo.title',
      name: 'HTML title tag',
      status: 'warn',
      details: `Title length is ${report.titleLength} characters (recommended 10-60)`,
    });
    findings.push({
      id: 'seo-title-length',
      ruleId: 'seo.title-length',
      severity: 'low',
      title: 'Page title length outside recommended range',
      message: `Title length is ${report.titleLength} characters; recommended range is 10-60.`,
      location,
      remediation: 'Adjust the <title> text to between 10 and 60 characters.',
    });
  } else {
    checks.push({
      id: 'seo.title',
      name: 'HTML title tag',
      status: 'pass',
      details: `${report.titleLength} characters`,
    });
  }

  if (report.description === null) {
    checks.push({
      id: 'seo.meta-description',
      name: 'Meta description',
      status: 'warn',
      details: 'Missing <meta name="description">',
    });
    findings.push({
      id: 'seo-description-missing',
      ruleId: 'seo.description-missing',
      severity: 'medium',
      title: 'Missing meta description',
      message: 'Document does not contain a <meta name="description"> tag.',
      location,
      remediation: 'Add a unique <meta name="description"> between 50 and 160 characters.',
    });
  } else if (report.descriptionLength < 50 || report.descriptionLength > 160) {
    checks.push({
      id: 'seo.meta-description',
      name: 'Meta description',
      status: 'warn',
      details: `Meta description length is ${report.descriptionLength} characters (recommended 50-160)`,
    });
    findings.push({
      id: 'seo-description-length',
      ruleId: 'seo.description-length',
      severity: 'low',
      title: 'Meta description length outside recommended range',
      message: `Meta description is ${report.descriptionLength} characters; recommended range is 50-160.`,
      location,
    });
  } else {
    checks.push({
      id: 'seo.meta-description',
      name: 'Meta description',
      status: 'pass',
      details: `${report.descriptionLength} characters`,
    });
  }

  if (report.canonical !== null) {
    checks.push({
      id: 'seo.canonical',
      name: 'Canonical link',
      status: 'pass',
      details: report.canonical,
    });
  } else {
    checks.push({
      id: 'seo.canonical',
      name: 'Canonical link',
      status: 'warn',
      details: 'Missing <link rel="canonical">',
    });
    findings.push({
      id: 'seo-canonical-missing',
      ruleId: 'seo.canonical-missing',
      severity: 'medium',
      title: 'Missing canonical link',
      message: 'Document does not declare a <link rel="canonical"> URL.',
      location,
      remediation: 'Add <link rel="canonical" href="https://example.com/..."> in <head>.',
    });
  }

  if (report.noindex) {
    checks.push({
      id: 'seo.meta-robots',
      name: 'Meta robots indexability',
      status: 'fail',
      details: `Page contains noindex directive (${report.robots})`,
    });
    findings.push({
      id: 'seo-meta-noindex',
      ruleId: 'seo.meta-noindex',
      severity: 'high',
      title: 'Page is marked noindex',
      message: `<meta name="robots" content="${report.robots}"> prevents search engines from indexing this page.`,
      location,
      remediation: 'Remove noindex if this page should appear in search results.',
    });
  } else {
    checks.push({
      id: 'seo.meta-robots',
      name: 'Meta robots indexability',
      status: 'pass',
      details: report.robots ?? 'indexable (no meta robots restriction)',
    });
  }

  if (report.lang !== null) {
    checks.push({
      id: 'seo.html-lang',
      name: 'HTML lang attribute',
      status: 'pass',
      details: `lang="${report.lang}"`,
    });
  } else {
    checks.push({
      id: 'seo.html-lang',
      name: 'HTML lang attribute',
      status: 'warn',
      details: 'Missing lang attribute on <html>',
    });
    findings.push({
      id: 'seo-lang-missing',
      ruleId: 'seo.lang-missing',
      severity: 'low',
      title: 'Missing HTML lang attribute',
      message: 'The <html> element does not specify a lang attribute.',
      location,
      remediation: 'Set <html lang="en"> (or the appropriate BCP 47 language tag).',
    });
  }

  if (report.h1Count === 1) {
    checks.push({
      id: 'seo.h1',
      name: 'Single H1 heading',
      status: 'pass',
      details: report.h1Texts[0] ?? '1 H1 element',
    });
  } else if (report.h1Count === 0) {
    checks.push({
      id: 'seo.h1',
      name: 'Single H1 heading',
      status: 'warn',
      details: 'No <h1> element found',
    });
    findings.push({
      id: 'seo-h1-missing',
      ruleId: 'seo.h1-missing',
      severity: 'medium',
      title: 'Missing H1 heading',
      message: 'Document does not contain an <h1> heading.',
      location,
      remediation: 'Add a single primary <h1> heading describing the page topic.',
    });
  } else {
    checks.push({
      id: 'seo.h1',
      name: 'Single H1 heading',
      status: 'warn',
      details: `Found ${report.h1Count} <h1> elements (expected 1)`,
    });
    findings.push({
      id: 'seo-h1-multiple',
      ruleId: 'seo.h1-multiple',
      severity: 'low',
      title: 'Multiple H1 headings',
      message: `Document contains ${report.h1Count} <h1> elements; prefer a single primary <h1>.`,
      location,
      remediation: 'Use one <h1> for the main title and <h2>-<h6> for subheadings.',
    });
  }

  const missingOg: string[] = [];
  if (report.openGraph.title === null) missingOg.push('og:title');
  if (report.openGraph.description === null) missingOg.push('og:description');
  if (report.openGraph.image === null) missingOg.push('og:image');
  if (report.openGraph.url === null) missingOg.push('og:url');

  if (missingOg.length === 0) {
    checks.push({
      id: 'seo.open-graph',
      name: 'Open Graph metadata',
      status: 'pass',
      details: 'og:title, og:description, og:image and og:url present',
    });
  } else {
    checks.push({
      id: 'seo.open-graph',
      name: 'Open Graph metadata',
      status: 'warn',
      details: `Missing ${missingOg.join(', ')}`,
    });
    findings.push({
      id: 'seo-og-incomplete',
      ruleId: 'seo.og-incomplete',
      severity: 'low',
      title: 'Incomplete Open Graph tags',
      message: `Missing Open Graph tags: ${missingOg.join(', ')}.`,
      location,
      remediation: 'Add og:title, og:description, og:image and og:url meta tags.',
    });
  }

  if (report.twitter.card !== null) {
    checks.push({
      id: 'seo.twitter-card',
      name: 'Twitter Card metadata',
      status: 'pass',
      details: `twitter:card="${report.twitter.card}"`,
    });
  } else {
    checks.push({
      id: 'seo.twitter-card',
      name: 'Twitter Card metadata',
      status: 'warn',
      details: 'Missing twitter:card meta tag',
    });
    findings.push({
      id: 'seo-twitter-card-missing',
      ruleId: 'seo.twitter-card-missing',
      severity: 'low',
      title: 'Missing Twitter Card metadata',
      message: 'Document does not contain a twitter:card meta tag.',
      location,
      remediation: 'Add <meta name="twitter:card" content="summary_large_image">.',
    });
  }

  const invalidJsonLd = report.jsonLd.filter((block) => !block.valid);
  if (invalidJsonLd.length > 0) {
    checks.push({
      id: 'seo.json-ld',
      name: 'JSON-LD structured data',
      status: 'fail',
      details: `${invalidJsonLd.length} of ${report.jsonLd.length} JSON-LD block(s) have syntax errors`,
    });
    for (let i = 0; i < invalidJsonLd.length; i += 1) {
      const block = invalidJsonLd[i];
      findings.push({
        id: `seo-jsonld-invalid-${i + 1}`,
        ruleId: 'seo.jsonld-invalid',
        severity: 'high',
        title: 'Invalid JSON-LD syntax',
        message: `JSON-LD script block failed to parse: ${block?.error ?? 'invalid JSON'}`,
        location,
        remediation: 'Fix the JSON syntax inside <script type="application/ld+json">.',
      });
    }
  } else if (report.jsonLd.length > 0) {
    checks.push({
      id: 'seo.json-ld',
      name: 'JSON-LD structured data',
      status: 'pass',
      details: `${report.jsonLd.length} valid JSON-LD block(s)`,
    });
  } else {
    checks.push({
      id: 'seo.json-ld',
      name: 'JSON-LD structured data',
      status: 'pass',
      details: 'No JSON-LD blocks present',
    });
  }

  return { checks, findings };
}

function isUrlTarget(target: string, isLocalFile?: boolean): boolean {
  if (isLocalFile === true) return false;
  if (isLocalFile === false) return true;
  if (/^https?:\/\//i.test(target.trim())) return true;
  try {
    return !statSync(target).isFile();
  } catch {
    return true;
  }
}

export async function auditSeo(
  target: string,
  opts: SeoAuditOptions = {},
): Promise<SeoAuditResult> {
  const readFile = opts.readFile ?? ((filePath: string) => readFileSync(filePath, 'utf8'));

  if (!isUrlTarget(target, opts.isLocalFile)) {
    const htmlContent = readFile(target);
    const html = parseHtmlSeo(htmlContent);
    const { checks, findings } = buildHtmlChecks(html, { path: target });
    checks.push(
      {
        id: 'seo.robots-txt',
        name: 'robots.txt crawlability',
        status: 'skip',
        details: 'Skipped for local HTML file',
      },
      {
        id: 'seo.sitemap-xml',
        name: 'sitemap.xml validation',
        status: 'skip',
        details: 'Skipped for local HTML file',
      },
    );
    return {
      target,
      source: 'file',
      html,
      checks,
      findings,
      metadata: { source: 'file', html },
    };
  }

  const parsed = normalizeUrl(target);
  const fetcher = opts.fetcher ?? defaultHttpFetcher;
  const checks: EvidenceCheck[] = [];
  const findings: EvidenceFinding[] = [];

  const fetchOpts = {
    redirect: 'follow' as const,
    ...(opts.allowPrivateTargets ? { allowPrivateTargets: true } : {}),
  };

  let pageHtml = '';
  try {
    const pageRes = await fetcher(parsed.toString(), fetchOpts);
    if (pageRes.status >= 400) {
      checks.push({
        id: 'seo.fetch',
        name: 'HTML page fetch',
        status: 'fail',
        details: `Received HTTP ${pageRes.status} for ${parsed.toString()}`,
      });
      findings.push({
        id: 'seo-fetch-status',
        ruleId: 'seo.fetch-status',
        severity: 'high',
        title: 'Page returned HTTP error status',
        message: `Fetching ${parsed.toString()} returned HTTP ${pageRes.status}.`,
        location: { url: parsed.toString() },
      });
    }
    pageHtml = pageRes.body;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    checks.push({
      id: 'seo.fetch',
      name: 'HTML page fetch',
      status: 'error',
      details: message,
    });
    findings.push({
      id: 'seo-fetch-error',
      ruleId: 'seo.fetch-error',
      severity: 'high',
      title: 'Failed to fetch HTML page',
      message: `Unable to fetch ${parsed.toString()}: ${message}`,
      location: { url: parsed.toString() },
    });
    return {
      target: parsed.toString(),
      source: 'url',
      html: parseHtmlSeo(''),
      checks,
      findings,
    };
  }

  const html = parseHtmlSeo(pageHtml);
  const htmlOutcome = buildHtmlChecks(html, { url: parsed.toString() });
  checks.push(...htmlOutcome.checks);
  findings.push(...htmlOutcome.findings);

  const robotsUrl = `${parsed.origin}/robots.txt`;
  const targetPath = `${parsed.pathname || '/'}${parsed.search}`;
  let robots: RobotsReport | undefined;
  try {
    const robotsRes = await fetcher(robotsUrl, fetchOpts);
    if (robotsRes.status === 200) {
      robots = parseRobotsTxt(robotsRes.body, targetPath);
      if (robots.disallowed) {
        checks.push({
          id: 'seo.robots-txt',
          name: 'robots.txt crawlability',
          status: 'fail',
          details: `Path ${targetPath} is disallowed by rule '${robots.matchedRule}'`,
        });
        findings.push({
          id: 'seo-robots-disallowed',
          ruleId: 'seo.robots-disallowed',
          severity: 'high',
          title: 'Target path disallowed by robots.txt',
          message: `${robotsUrl} disallows '${targetPath}' via '${robots.matchedRule}'.`,
          location: { url: robotsUrl },
          remediation: 'Update robots.txt if search crawlers should index this path.',
        });
      } else {
        checks.push({
          id: 'seo.robots-txt',
          name: 'robots.txt crawlability',
          status: 'pass',
          details:
            robots.sitemaps.length > 0
              ? `Allowed; ${robots.sitemaps.length} Sitemap directive(s)`
              : 'Allowed; no Sitemap directive',
        });
      }
    } else {
      checks.push({
        id: 'seo.robots-txt',
        name: 'robots.txt crawlability',
        status: 'warn',
        details: `robots.txt returned HTTP ${robotsRes.status}`,
      });
      findings.push({
        id: 'seo-robots-missing',
        ruleId: 'seo.robots-missing',
        severity: 'low',
        title: 'robots.txt unavailable',
        message: `${robotsUrl} returned HTTP ${robotsRes.status}.`,
        location: { url: robotsUrl },
        remediation: 'Publish a valid /robots.txt file referencing your sitemap.',
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    checks.push({
      id: 'seo.robots-txt',
      name: 'robots.txt crawlability',
      status: 'warn',
      details: `Unable to fetch robots.txt: ${message}`,
    });
  }

  const rawSitemapUrl = robots?.sitemaps[0];
  let sitemapUrl = `${parsed.origin}/sitemap.xml`;
  let invalidSitemapError: string | undefined;
  if (rawSitemapUrl !== undefined) {
    try {
      const parsedSitemap = new URL(rawSitemapUrl);
      if (parsedSitemap.protocol !== 'http:' && parsedSitemap.protocol !== 'https:') {
        invalidSitemapError = `unsupported sitemap URL scheme '${parsedSitemap.protocol}'`;
      } else if (!opts.allowPrivateTargets && isPrivateOrLoopbackHost(parsedSitemap.hostname)) {
        invalidSitemapError = `blocked sitemap URL targeting private or loopback host '${parsedSitemap.hostname}'`;
      } else {
        sitemapUrl = parsedSitemap.toString();
      }
    } catch {
      invalidSitemapError = `invalid sitemap URL '${rawSitemapUrl}'`;
    }
  }

  let sitemap: SitemapReport | undefined;
  if (invalidSitemapError !== undefined) {
    checks.push({
      id: 'seo.sitemap-xml',
      name: 'sitemap.xml validation',
      status: 'warn',
      details: `Unable to fetch sitemap: ${invalidSitemapError}`,
    });
  } else {
    try {
      const sitemapRes = await fetcher(sitemapUrl, fetchOpts);
      if (sitemapRes.status === 200) {
        sitemap = parseSitemapXml(sitemapRes.body);
        if (sitemap.valid) {
          checks.push({
            id: 'seo.sitemap-xml',
            name: 'sitemap.xml validation',
            status: 'pass',
            details: `Valid ${sitemap.kind} with ${sitemap.urlCount} entry(ies)`,
          });
        } else {
          checks.push({
            id: 'seo.sitemap-xml',
            name: 'sitemap.xml validation',
            status: 'fail',
            details: sitemap.error ?? 'Invalid sitemap XML',
          });
          findings.push({
            id: 'seo-sitemap-invalid',
            ruleId: 'seo.sitemap-invalid',
            severity: 'high',
            title: 'Invalid sitemap.xml',
            message: `${sitemapUrl} is not a valid sitemap: ${sitemap.error ?? 'parse failed'}.`,
            location: { url: sitemapUrl },
            remediation: 'Serve a valid XML <urlset> or <sitemapindex> with at least one <loc>.',
          });
        }
      } else {
        checks.push({
          id: 'seo.sitemap-xml',
          name: 'sitemap.xml validation',
          status: 'warn',
          details: `Sitemap ${sitemapUrl} returned HTTP ${sitemapRes.status}`,
        });
        findings.push({
          id: 'seo-sitemap-missing',
          ruleId: 'seo.sitemap-missing',
          severity: 'low',
          title: 'Sitemap unavailable',
          message: `${sitemapUrl} returned HTTP ${sitemapRes.status}.`,
          location: { url: sitemapUrl },
          remediation: 'Publish an XML sitemap at /sitemap.xml and declare it in robots.txt.',
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      checks.push({
        id: 'seo.sitemap-xml',
        name: 'sitemap.xml validation',
        status: 'warn',
        details: `Unable to fetch sitemap: ${message}`,
      });
    }
  }

  return {
    target: parsed.toString(),
    source: 'url',
    html,
    robots,
    sitemap,
    checks,
    findings,
    metadata: {
      source: 'url',
      html,
      robots,
      sitemap,
    },
  };
}
