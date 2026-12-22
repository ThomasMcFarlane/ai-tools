import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import type { EvidenceCheck, EvidenceFinding } from '@ai-tools/agent-kit';

export interface StaticAuditOptions {
  fixedWidthThresholdPx?: number;
}

export interface StaticAuditResult {
  filesScanned: string[];
  checks: EvidenceCheck[];
  findings: EvidenceFinding[];
}

const HTML_EXTENSIONS = new Set(['.html', '.htm']);
const CSS_EXTENSIONS = new Set(['.css']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);

function lineNumberAt(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < content.length; i += 1) {
    if (content[i] === '\n') line += 1;
  }
  return line;
}

export function collectStaticFiles(targetPath: string): string[] {
  const fullPath = resolve(targetPath);
  if (!existsSync(fullPath)) {
    throw new Error(`target path does not exist: ${targetPath}`);
  }
  const stat = statSync(fullPath);
  if (stat.isFile()) {
    const ext = extname(fullPath).toLowerCase();
    return HTML_EXTENSIONS.has(ext) || CSS_EXTENSIONS.has(ext) ? [fullPath] : [];
  }
  if (!stat.isDirectory()) return [];

  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(join(dir, entry.name));
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (HTML_EXTENSIONS.has(ext) || CSS_EXTENSIONS.has(ext)) {
          found.push(join(dir, entry.name));
        }
      }
    }
  };
  walk(fullPath);
  return found.sort();
}

export function auditHtmlContent(
  filePath: string,
  content: string,
  opts: StaticAuditOptions = {},
): EvidenceFinding[] {
  const findings: EvidenceFinding[] = [];
  const threshold = opts.fixedWidthThresholdPx ?? 360;
  let seq = 0;
  const nextId = (prefix: string): string => {
    seq += 1;
    return `${prefix}-${seq}`;
  };

  const isDocument = /<html[\s>]|<head[\s>]|<!doctype\s+html/i.test(content);
  if (isDocument) {
    const viewportMetaMatch = /<meta\b[^>]*\bname\s*=\s*["']?viewport["']?[^>]*>/i.exec(content);
    if (viewportMetaMatch === null) {
      findings.push({
        id: nextId('static-viewport-meta'),
        ruleId: 'html.missing-viewport-meta',
        severity: 'high',
        title: 'Missing viewport meta tag',
        message: 'HTML document does not declare a <meta name="viewport"> tag.',
        location: { path: filePath, line: 1 },
        remediation:
          'Add <meta name="viewport" content="width=device-width, initial-scale=1"> inside <head>.',
      });
    } else {
      const tag = viewportMetaMatch[0];
      if (
        /user-scalable\s*=\s*(?:no|0)\b/i.test(tag) ||
        /maximum-scale\s*=\s*1(?:\.0+)?\b/i.test(tag)
      ) {
        findings.push({
          id: nextId('static-zoom-disabled'),
          ruleId: 'html.zoom-disabled',
          severity: 'high',
          title: 'Viewport meta disables user zoom',
          message:
            'Viewport meta tag prevents pinch-to-zoom with user-scalable=no or maximum-scale=1.',
          location: { path: filePath, line: lineNumberAt(content, viewportMetaMatch.index) },
          snippet: tag,
          remediation: 'Remove user-scalable=no and allow maximum-scale >= 2.',
        });
      }
    }
  }

  const imgRegex = /<img\b[^>]*>/gi;
  let imgMatch: RegExpExecArray | null;
  while ((imgMatch = imgRegex.exec(content)) !== null) {
    const tag = imgMatch[0];
    if (!/\balt\s*=/i.test(tag)) {
      findings.push({
        id: nextId('static-img-alt'),
        ruleId: 'html.img-missing-alt',
        severity: 'high',
        title: 'Image missing alt attribute',
        message: '<img> element does not provide an alt attribute.',
        location: { path: filePath, line: lineNumberAt(content, imgMatch.index) },
        snippet: tag,
        remediation: 'Add a descriptive alt attribute, or alt="" for decorative images.',
      });
    }
  }

  const interactiveRegex = /<(button|a)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let intMatch: RegExpExecArray | null;
  while ((intMatch = interactiveRegex.exec(content)) !== null) {
    const tag = intMatch[1]!.toLowerCase();
    const attrs = intMatch[2] ?? '';
    const inner = intMatch[3] ?? '';
    if (tag === 'a' && !/\bhref\s*=/i.test(attrs)) continue;
    const hasAriaLabel =
      /\baria-label\s*=\s*["'][^"']+["']/i.test(attrs) ||
      /\baria-labelledby\s*=\s*["'][^"']+["']/i.test(attrs) ||
      /\btitle\s*=\s*["'][^"']+["']/i.test(attrs);
    const hasImgAlt = /<img\b[^>]*\balt\s*=\s*["'][^"']+["'][^>]*>/i.test(inner);
    const textContent = inner.replace(/<[^>]*>/g, '').trim();
    if (!hasAriaLabel && !hasImgAlt && textContent === '') {
      findings.push({
        id: nextId('static-empty-interactive'),
        ruleId: 'html.empty-interactive-name',
        severity: 'high',
        title: `Interactive <${tag}> has no accessible name`,
        message: `<${tag}> element has no visible text, aria-label, or labelled child image.`,
        location: { path: filePath, line: lineNumberAt(content, intMatch.index) },
        snippet: intMatch[0].slice(0, 120),
        remediation: 'Add visible label text or an aria-label attribute.',
      });
    }
  }

  const inlineStyleRegex = /\bstyle\s*=\s*(["'])([\s\S]*?)\1/gi;
  let styleAttrMatch: RegExpExecArray | null;
  while ((styleAttrMatch = inlineStyleRegex.exec(content)) !== null) {
    const styleBody = styleAttrMatch[2] ?? '';
    const widthMatch = /(?:^|[;\s])width\s*:\s*(\d+(?:\.\d+)?)px\b/i.exec(styleBody);
    const hasMaxWidth = /\bmax-width\s*:/i.test(styleBody);
    if (widthMatch !== null && !hasMaxWidth) {
      const px = Number(widthMatch[1]);
      if (px > threshold) {
        findings.push({
          id: nextId('static-inline-width'),
          ruleId: 'css.fixed-width-overflow',
          severity: 'medium',
          title: 'Inline fixed pixel width exceeds mobile viewport',
          message: `Inline style sets width: ${px}px (> ${threshold}px) without max-width: 100%.`,
          location: { path: filePath, line: lineNumberAt(content, styleAttrMatch.index) },
          snippet: styleAttrMatch[0].slice(0, 120),
          remediation: 'Pair fixed widths with max-width: 100% or use fluid sizing.',
        });
      }
    }
  }

  const styleBlockRegex = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let styleBlock: RegExpExecArray | null;
  while ((styleBlock = styleBlockRegex.exec(content)) !== null) {
    const cssText = styleBlock[1] ?? '';
    const baseLine = lineNumberAt(content, styleBlock.index) - 1;
    const cssFindings = auditCssContent(filePath, cssText, opts);
    for (const finding of cssFindings) {
      findings.push({
        ...finding,
        id: nextId('static-embedded-css'),
        location:
          finding.location !== undefined
            ? {
                ...finding.location,
                line: (finding.location.line ?? 1) + baseLine,
              }
            : { path: filePath, line: baseLine + 1 },
      });
    }
  }

  return findings;
}

export function auditCssContent(
  filePath: string,
  content: string,
  opts: StaticAuditOptions = {},
): EvidenceFinding[] {
  const findings: EvidenceFinding[] = [];
  const threshold = opts.fixedWidthThresholdPx ?? 360;
  let seq = 0;
  const nextId = (prefix: string): string => {
    seq += 1;
    return `${prefix}-${seq}`;
  };

  const withoutComments = content.replace(/\/\*[\s\S]*?\*\//g, (match) =>
    match.replace(/[^\n]/g, ' '),
  );
  const hasFocusVisible = /:focus-visible\b/i.test(withoutComments);

  const blockRegex = /([^{}]+)\{([^{}]*)\}/g;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = blockRegex.exec(withoutComments)) !== null) {
    const selector = (blockMatch[1] ?? '').trim();
    const declarations = blockMatch[2] ?? '';
    const blockStart = blockMatch.index;

    const outlineNoneMatch = /\boutline\s*:\s*(?:none|0(?:px)?)\b/i.exec(declarations);
    if (outlineNoneMatch !== null && !hasFocusVisible && !/:focus-visible\b/i.test(selector)) {
      findings.push({
        id: nextId('static-outline-none'),
        ruleId: 'css.outline-none-trap',
        severity: 'high',
        title: 'outline: none without :focus-visible fallback',
        message: `Selector "${selector}" removes focus outline without a :focus-visible rule in the stylesheet.`,
        location: { path: filePath, line: lineNumberAt(content, blockStart) },
        snippet: `${selector} { ${outlineNoneMatch[0]} }`.slice(0, 120),
        remediation: 'Provide a visible :focus-visible outline or ring indicator.',
      });
    }

    const widthMatch = /(?:^|[;\s])width\s*:\s*(\d+(?:\.\d+)?)px\b/i.exec(declarations);
    if (widthMatch !== null) {
      const px = Number(widthMatch[1]);
      const hasMaxWidth = /\bmax-width\s*:/i.test(declarations);
      if (px > threshold && !hasMaxWidth) {
        findings.push({
          id: nextId('static-fixed-width'),
          ruleId: 'css.fixed-width-overflow',
          severity: 'medium',
          title: 'Fixed pixel width exceeds mobile viewport',
          message: `Selector "${selector}" sets width: ${px}px (> ${threshold}px) without max-width: 100%.`,
          location: { path: filePath, line: lineNumberAt(content, blockStart) },
          snippet: `${selector} { ${widthMatch[0].trim()} }`.slice(0, 120),
          remediation: 'Add max-width: 100% or use responsive units.',
        });
      }
    }
  }

  return findings;
}

export function runStaticAudit(
  targetPath: string,
  opts: StaticAuditOptions = {},
): StaticAuditResult {
  const started = Date.now();
  const files = collectStaticFiles(targetPath);
  const findings: EvidenceFinding[] = [];

  for (const file of files) {
    const ext = extname(file).toLowerCase();
    const content = readFileSync(file, 'utf8');
    if (HTML_EXTENSIONS.has(ext)) {
      findings.push(...auditHtmlContent(file, content, opts));
    } else if (CSS_EXTENSIONS.has(ext)) {
      findings.push(...auditCssContent(file, content, opts));
    }
  }

  const hasViolations = findings.length > 0;
  const checks: EvidenceCheck[] = [
    {
      id: 'static-audit',
      name: 'Static HTML and CSS overflow and accessibility lint',
      status: hasViolations ? 'fail' : 'pass',
      durationMs: Date.now() - started,
      details:
        files.length === 0
          ? 'No HTML or CSS files found to scan.'
          : `Scanned ${files.length} file(s); found ${findings.length} issue(s).`,
      metadata: {
        filesScanned: files.length,
        findingsCount: findings.length,
      },
    },
  ];

  return { filesScanned: files, checks, findings };
}
