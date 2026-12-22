# `@ai-tools/design-tools`

Deterministic CLI agent for viewport layout audits, accessibility checks, WCAG contrast calculation, static HTML/CSS overflow linting and route contract verification.

## Commands

### `design-tools audit <target>`

Audits a URL with responsive viewport checks or a local file/directory with static HTML/CSS linting.

```sh
design-tools audit https://example.com --viewports 375x812,1280x800 --json
design-tools audit ./public --json
```

### `design-tools viewport <url>`

Inspects a URL across configurable viewports (default `375x812`, `768x1024`, `1280x800`) using a dedicated headless Chromium session from `@ai-tools/agent-kit`. Never touches the user's browser.

Checks performed per viewport:

- Horizontal overflow (`document.documentElement.scrollWidth > window.innerWidth` and overflowing elements)
- Mobile touch target minimum size (`44x44px` on mobile viewports)
- Focusability and accessible names (unlabelled buttons/links and `outline: none` without `:focus-visible`)
- WCAG 2.1 AA contrast ratios on rendered text elements
- Optional screenshot capture saved as `EvidenceArtifact` entries

```sh
design-tools viewport https://example.com --viewports 375x812,768x1024,1280x800 --screenshots ./shots --json
```

### `design-tools routes <manifest-or-url>`

Validates URL path/query conventions, history push/replace contracts and HTTP reachability from a JSON/YAML manifest or a URL.

```sh
design-tools routes https://example.com/articles/welcome --json
design-tools routes ./routes.json --check-links --json
```

Example manifest (`routes.json`):

```json
{
  "baseUrl": "https://example.com",
  "routes": [
    { "path": "/articles/welcome", "kind": "content", "history": "push", "expectedStatus": 200 },
    {
      "path": "/articles?sort=newest",
      "kind": "filter",
      "history": "replace",
      "expectedStatus": 200
    }
  ]
}
```

### `design-tools contrast <fg> <bg>`

Pure deterministic WCAG 2.1 sRGB contrast ratio check. Supports hex (`#rgb`, `#rrggbb`, `#rgba`, `#rrggbbaa`), `rgb()`/`rgba()` and standard named colours.

```sh
design-tools contrast "#111111" "#ffffff" --json
design-tools contrast "#767676" "#ffffff" --large --json
```

### `design-tools learnings list|add`

Reads and records agent learnings backed by `@ai-tools/agent-kit`. Override the state directory with `AI_TOOLS_DESIGN_TOOLS_STATE_DIR`.

```sh
design-tools learnings list --json
design-tools learnings add --kind note --key hero-breakpoint --value "768px" --site example.com --json
```

## Output and Exit Codes

Audit commands emit a validated `EvidenceEnvelope` (`schemaVersion: "1.0"`) with secret redaction enabled when `--json` is passed.

| Exit code | Meaning                                             |
| --------- | --------------------------------------------------- |
| `0`       | All checks passed                                   |
| `1`       | One or more checks or high-severity findings failed |
| `2`       | Runtime, network, browser, or argument error        |
