# @ai-tools/webmaster

Deterministic site health, DNS, TLS, redirect chain and SEO crawlability audit CLI.

## Commands

```sh
webmaster audit https://example.com --json
webmaster dns example.com --json
webmaster tls https://example.com --min-days 14 --json
webmaster redirects http://example.com --max-hops 10 --json
webmaster seo https://example.com --json
webmaster seo ./index.html --json
webmaster learnings list --json
webmaster learnings add --kind note --site example.com --key tls.cdn --value "edge-terminated" --json
```

Every result-printing command supports `--json` and returns a validated `@ai-tools/agent-kit` `EvidenceEnvelope` with secret redaction enabled.

## Checks

- **DNS (`dns`)**: A, AAAA and CNAME resolution, MX records, SPF (`v=spf1`) TXT validation, DMARC (`_dmarc.<domain>`) policy checks and CAA records.
- **TLS & security headers (`tls`)**: Certificate expiry thresholds (warns below 30 days, fails below `--min-days`, default 7, or when expired), hostname SAN/CN matching, TLS protocol version (`TLSv1.2` / `TLSv1.3`), `Strict-Transport-Security`, `X-Content-Type-Options`, `Content-Security-Policy` and `Referrer-Policy`.
- **Redirects (`redirects`)**: Step-by-step manual redirect tracing with loop detection, hop limit enforcement (`--max-hops`), final HTTP 200 verification, HTTP-to-HTTPS upgrade verification and apex/`www` consistency checks.
- **SEO & crawlability (`seo`)**: `<title>` presence and length, `<meta name="description">`, `<link rel="canonical">`, `meta robots` (`noindex`), `<html lang>`, single `<h1>`, Open Graph (`og:title`, `og:description`, `og:image`, `og:url`), Twitter Card tags, JSON-LD syntax validation, `robots.txt` disallow and `Sitemap:` checks, and `sitemap.xml` (`<urlset>` / `<sitemapindex>`) validation.

## Exit codes

| Code | Meaning                                                           |
| ---- | ----------------------------------------------------------------- |
| `0`  | All checks passed (warnings allowed)                              |
| `1`  | One or more checks failed or high/critical findings were reported |
| `2`  | Runtime error, network error or invalid CLI usage                 |

## State directory

Learnings are stored under the `@ai-tools/agent-kit` state directory (`$XDG_STATE_HOME/ai-tools/agents/webmaster`). Set `AI_TOOLS_WEBMASTER_STATE_DIR` to override the state directory for `webmaster`.

## Development

```sh
npm run build -w @ai-tools/webmaster
npm run typecheck -w @ai-tools/webmaster
npm run test -w @ai-tools/webmaster
```
