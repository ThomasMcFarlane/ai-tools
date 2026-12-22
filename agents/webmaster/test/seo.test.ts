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
});
