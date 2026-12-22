import { describe, expect, it } from 'vitest';
import { auditSeo, parseHtmlSeo, parseRobotsTxt, parseSitemapXml } from '../src/core/seo.js';
import type { HttpFetcher } from '../src/core/types.js';

const HEALTHY_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Example Site - Fast &amp; Reliable Hosting</title>
  <meta name="description" content="Example Site provides reliable static hosting and developer documentation for modern web projects." />
  <link rel="canonical" href="https://example.com/" />
  <meta name="robots" content="index, follow" />
  <meta property="og:title" content="Example Site" />
  <meta property="og:description" content="Reliable static hosting." />
  <meta property="og:image" content="https://example.com/og.png" />
  <meta property="og:url" content="https://example.com/" />
  <meta name="twitter:card" content="summary_large_image" />
  <script type="application/ld+json">
    { "@context": "https://schema.org", "@type": "WebSite", "url": "https://example.com/" }
  </script>
</head>
<body>
  <h1>Welcome to Example Site</h1>
</body>
</html>`;

describe('parseHtmlSeo', () => {
  it('extracts all metadata cleanly from valid HTML', () => {
    const report = parseHtmlSeo(HEALTHY_HTML);
    expect(report.lang).toBe('en');
    expect(report.title).toBe('Example Site - Fast & Reliable Hosting');
    expect(report.descriptionLength).toBeGreaterThanOrEqual(50);
    expect(report.canonical).toBe('https://example.com/');
    expect(report.noindex).toBe(false);
    expect(report.h1Count).toBe(1);
    expect(report.openGraph.title).toBe('Example Site');
    expect(report.twitter.card).toBe('summary_large_image');
    expect(report.jsonLd).toHaveLength(1);
    expect(report.jsonLd[0]?.valid).toBe(true);
  });

  it('detects missing title, noindex, multiple h1 and invalid JSON-LD', () => {
    const broken = `<html><head>
      <meta name="robots" content="noindex, nofollow">
      <script type="application/ld+json">{ bad json </script>
    </head><body><h1>One</h1><h1>Two</h1></body></html>`;
    const report = parseHtmlSeo(broken);
    expect(report.title).toBeNull();
    expect(report.noindex).toBe(true);
    expect(report.h1Count).toBe(2);
    expect(report.jsonLd[0]?.valid).toBe(false);
  });

  it('combines multiple meta robots tags and decodes &amp; last', () => {
    const html = `<html><head>
      <title>A &amp;lt; B &amp; C</title>
      <meta name="robots" content="follow">
      <meta name="robots" content="noindex">
    </head><body><h1>Heading</h1></body></html>`;
    const report = parseHtmlSeo(html);
    expect(report.title).toBe('A &lt; B & C');
    expect(report.robots).toBe('follow, noindex');
    expect(report.noindex).toBe(true);
  });

  it('handles repeated unclosed HTML comments and tags in linear time', () => {
    const adversarial = `${'<!-- '.repeat(20_000)}${'<title>'.repeat(20_000)}${'<h1>'.repeat(20_000)}`;
    const start = performance.now();
    const report = parseHtmlSeo(adversarial);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(200);
    expect(report.title).toBeNull();
    expect(report.h1Count).toBe(0);
  });
});

describe('parseRobotsTxt', () => {
  it('evaluates disallow and allow rules and collects sitemaps', () => {
    const robots = [
      '# Example robots.txt',
      'User-agent: *',
      'Disallow: /private/',
      'Allow: /private/public-page',
      'Sitemap: https://example.com/sitemap.xml',
    ].join('\n');

    const blocked = parseRobotsTxt(robots, '/private/secret');
    expect(blocked.disallowed).toBe(true);
    expect(blocked.sitemaps).toEqual(['https://example.com/sitemap.xml']);

    const allowed = parseRobotsTxt(robots, '/private/public-page');
    expect(allowed.disallowed).toBe(false);
  });

  it('preserves User-agent: * group across comment lines', () => {
    const robots = [
      'User-agent: *',
      '# Internal comment inside wildcard group',
      'Disallow: /secret/',
      '# Another comment',
      'Allow: /secret/public',
    ].join('\n');

    expect(parseRobotsTxt(robots, '/secret/data').disallowed).toBe(true);
    expect(parseRobotsTxt(robots, '/secret/public').disallowed).toBe(false);
  });

  it('matches adversarial wildcard-heavy rules in under 100ms', () => {
    const adversarialRule = `/${'a*'.repeat(30)}b$`;
    const robots = `User-agent: *\nDisallow: ${adversarialRule}\n`;
    const targetPath = `/${'a'.repeat(40)}c`;

    const start = performance.now();
    const result = parseRobotsTxt(robots, targetPath);
    const elapsedMs = performance.now() - start;

    expect(result.disallowed).toBe(false);
    expect(elapsedMs).toBeLessThan(100);

    const matchingPath = `/${'a'.repeat(40)}b`;
    expect(parseRobotsTxt(robots, matchingPath).disallowed).toBe(true);
  });
});

describe('parseSitemapXml', () => {
  it('parses urlset and sitemapindex documents', () => {
    const urlset = `<?xml version="1.0" encoding="UTF-8"?>
      <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <url><loc>https://example.com/</loc></url>
        <url><loc>https://example.com/docs</loc></url>
      </urlset>`;
    const parsedUrlset = parseSitemapXml(urlset);
    expect(parsedUrlset.valid).toBe(true);
    expect(parsedUrlset.kind).toBe('urlset');
    expect(parsedUrlset.urlCount).toBe(2);

    const index = `<sitemapindex><sitemap><loc>https://example.com/s1.xml</loc></sitemap></sitemapindex>`;
    const parsedIndex = parseSitemapXml(index);
    expect(parsedIndex.valid).toBe(true);
    expect(parsedIndex.kind).toBe('sitemapindex');
    expect(parsedIndex.urlCount).toBe(1);

    const broken = '<html>not xml sitemap</html>';
    expect(parseSitemapXml(broken).valid).toBe(false);
  });
});

describe('auditSeo', () => {
  it('audits URL HTML, robots.txt and sitemap.xml end to end offline', async () => {
    const fetcher: HttpFetcher = async (url) => {
      if (url === 'https://example.com/') {
        return { url, status: 200, headers: {}, body: HEALTHY_HTML };
      }
      if (url === 'https://example.com/robots.txt') {
        return {
          url,
          status: 200,
          headers: {},
          body: 'User-agent: *\nDisallow: /admin/\nSitemap: https://example.com/sitemap.xml\n',
        };
      }
      if (url === 'https://example.com/sitemap.xml') {
        return {
          url,
          status: 200,
          headers: {},
          body: '<urlset><url><loc>https://example.com/</loc></url></urlset>',
        };
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const result = await auditSeo('https://example.com/', { fetcher });
    expect(result.findings).toHaveLength(0);
    expect(result.checks.every((c) => c.status === 'pass')).toBe(true);
  });

  it('audits a local HTML file and skips robots.txt and sitemap.xml', async () => {
    const result = await auditSeo('/virtual/index.html', {
      isLocalFile: true,
      readFile: () => HEALTHY_HTML,
    });
    expect(result.source).toBe('file');
    expect(result.checks.find((c) => c.id === 'seo.robots-txt')?.status).toBe('skip');
    expect(result.checks.find((c) => c.id === 'seo.sitemap-xml')?.status).toBe('skip');
    expect(result.findings).toHaveLength(0);
  });

  it('rejects non-HTTP(S) sitemap URLs from robots.txt and includes query strings in robots checks', async () => {
    const fetchedUrls: string[] = [];
    const fetcher: HttpFetcher = async (url) => {
      fetchedUrls.push(url);
      if (url === 'https://example.com/search?private=1') {
        return { url, status: 200, headers: {}, body: HEALTHY_HTML };
      }
      if (url === 'https://example.com/robots.txt') {
        return {
          url,
          status: 200,
          headers: {},
          body: 'User-agent: *\nDisallow: /search?private=1\nSitemap: file:///etc/passwd\n',
        };
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const result = await auditSeo('https://example.com/search?private=1', { fetcher });
    expect(fetchedUrls).not.toContain('file:///etc/passwd');
    expect(result.checks.find((c) => c.id === 'seo.robots-txt')?.status).toBe('fail');
    expect(result.checks.find((c) => c.id === 'seo.sitemap-xml')?.status).toBe('warn');
  });
});
