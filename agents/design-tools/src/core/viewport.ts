import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  launchBrowser,
  type BrowserSession,
  type EvidenceArtifact,
  type EvidenceCheck,
  type EvidenceFinding,
  type LaunchOptions,
} from '@ai-tools/agent-kit';
import { evaluateContrast, isLargeText } from './contrast.js';

export interface ViewportSpec {
  width: number;
  height: number;
  label?: string;
  mobile?: boolean;
}

export const DEFAULT_VIEWPORTS: readonly ViewportSpec[] = [
  { width: 375, height: 812, label: 'mobile', mobile: true },
  { width: 768, height: 1024, label: 'tablet', mobile: false },
  { width: 1280, height: 800, label: 'desktop', mobile: false },
];

export const DEFAULT_MIN_TOUCH_TARGET_PX = 44;

export interface OverflowElement {
  selector: string;
  right: number;
  width: number;
  overflowPx: number;
  tag?: string;
}

export interface TouchTargetElement {
  selector: string;
  tag: string;
  width: number;
  height: number;
  label?: string;
}

export interface FocusableElement {
  selector: string;
  tag: string;
  accessibleName: string;
  outlineStyle: string;
  outlineWidth: string;
  focusOutlineSuppressed?: boolean;
  hasFocusVisibleRule?: boolean;
}

export interface ContrastSample {
  selector: string;
  text: string;
  foreground: string;
  background: string;
  fontSizePx: number;
  fontWeight: number;
}

export interface ViewportSnapshot {
  url: string;
  viewport: ViewportSpec;
  innerWidth: number;
  scrollWidth: number;
  overflowElements: OverflowElement[];
  touchTargets: TouchTargetElement[];
  focusableElements: FocusableElement[];
  contrastSamples: ContrastSample[];
  screenshotPath?: string;
}

export interface InspectViewportOptions {
  screenshotPath?: string;
  timeoutMs?: number;
}

export interface PageInspector {
  inspect(
    url: string,
    viewport: ViewportSpec,
    opts?: InspectViewportOptions,
  ): Promise<ViewportSnapshot>;
  close?(): Promise<void>;
}

export interface ViewportAuditRules {
  minTouchTargetPx?: number;
}

export interface ViewportAuditResult {
  snapshots: ViewportSnapshot[];
  checks: EvidenceCheck[];
  findings: EvidenceFinding[];
  artifacts: EvidenceArtifact[];
}

export function formatViewportKey(viewport: ViewportSpec): string {
  return `${viewport.width}x${viewport.height}`;
}

export function parseViewport(spec: string): ViewportSpec {
  const match = /^(\d+)x(\d+)$/i.exec(spec.trim());
  if (match === null) {
    throw new Error(`invalid viewport "${spec}": expected <width>x<height> (e.g. 375x812)`);
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`invalid viewport dimensions "${spec}": width and height must be positive`);
  }
  return {
    width,
    height,
    mobile: width <= 480,
  };
}

export function parseViewports(list: string): ViewportSpec[] {
  const items = list
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (items.length === 0) {
    throw new Error('viewport list cannot be empty');
  }
  return items.map(parseViewport);
}

function sha256OfFile(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined;
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function evaluateViewportSnapshot(
  snapshot: ViewportSnapshot,
  rules: ViewportAuditRules = {},
): {
  checks: EvidenceCheck[];
  findings: EvidenceFinding[];
  artifacts: EvidenceArtifact[];
} {
  const vpKey = formatViewportKey(snapshot.viewport);
  const minTouchPx = rules.minTouchTargetPx ?? DEFAULT_MIN_TOUCH_TARGET_PX;
  const isMobile = snapshot.viewport.mobile ?? snapshot.viewport.width <= 480;

  const checks: EvidenceCheck[] = [];
  const findings: EvidenceFinding[] = [];
  const artifacts: EvidenceArtifact[] = [];

  // 1. Horizontal overflow
  const overflowPx = Math.max(0, Math.round(snapshot.scrollWidth - snapshot.innerWidth));
  const hasDocOverflow = overflowPx > 0;
  const hasElementOverflow = snapshot.overflowElements.length > 0;

  if (hasDocOverflow) {
    findings.push({
      id: `viewport-${vpKey}-overflow-doc`,
      ruleId: 'viewport.horizontal-overflow',
      severity: 'high',
      title: `Horizontal overflow at ${vpKey}`,
      message: `Document scrollWidth (${snapshot.scrollWidth}px) exceeds innerWidth (${snapshot.innerWidth}px) by ${overflowPx}px.`,
      location: { url: snapshot.url },
      remediation:
        'Constrain wide children with max-width: 100%, min-width: 0, or overflow-x: clip.',
      metadata: {
        viewport: vpKey,
        innerWidth: snapshot.innerWidth,
        scrollWidth: snapshot.scrollWidth,
        overflowPx,
      },
    });
  }

  snapshot.overflowElements.forEach((el, idx) => {
    findings.push({
      id: `viewport-${vpKey}-overflow-el-${idx + 1}`,
      ruleId: 'viewport.overflow-element',
      severity: 'high',
      title: `Element overflows viewport at ${vpKey}`,
      message: `Element "${el.selector}" extends ${Math.round(el.overflowPx)}px past the ${snapshot.innerWidth}px viewport (right=${Math.round(el.right)}px, width=${Math.round(el.width)}px).`,
      location: { url: snapshot.url },
      snippet: el.selector,
      remediation:
        'Apply min-width: 0, wrapping, or max-width: 100% to prevent horizontal overflow.',
      metadata: { viewport: vpKey, ...el },
    });
  });

  checks.push({
    id: `viewport-${vpKey}-overflow`,
    name: `Horizontal overflow (${vpKey})`,
    status: hasDocOverflow || hasElementOverflow ? 'fail' : 'pass',
    details:
      hasDocOverflow || hasElementOverflow
        ? `Overflow of ${overflowPx}px detected with ${snapshot.overflowElements.length} offending element(s).`
        : `No horizontal overflow (scrollWidth=${snapshot.scrollWidth}px, innerWidth=${snapshot.innerWidth}px).`,
    metadata: {
      viewport: vpKey,
      scrollWidth: snapshot.scrollWidth,
      innerWidth: snapshot.innerWidth,
    },
  });

  // 2. Touch targets (mobile viewports)
  if (isMobile) {
    const smallTargets = snapshot.touchTargets.filter(
      (target) => target.width < minTouchPx || target.height < minTouchPx,
    );
    smallTargets.forEach((target, idx) => {
      findings.push({
        id: `viewport-${vpKey}-touch-${idx + 1}`,
        ruleId: 'viewport.touch-target-size',
        severity: 'medium',
        title: `Touch target below ${minTouchPx}x${minTouchPx}px at ${vpKey}`,
        message: `Interactive element "${target.selector}" measures ${Math.round(target.width)}x${Math.round(target.height)}px, below the ${minTouchPx}x${minTouchPx}px minimum.`,
        location: { url: snapshot.url },
        snippet: target.selector,
        remediation: `Increase padding or minimum dimensions to at least ${minTouchPx}x${minTouchPx}px.`,
        metadata: { viewport: vpKey, ...target },
      });
    });

    checks.push({
      id: `viewport-${vpKey}-touch-targets`,
      name: `Touch target sizes (${vpKey})`,
      status: smallTargets.length > 0 ? 'fail' : 'pass',
      details:
        smallTargets.length > 0
          ? `${smallTargets.length} interactive element(s) smaller than ${minTouchPx}x${minTouchPx}px.`
          : `All ${snapshot.touchTargets.length} touch target(s) meet the ${minTouchPx}x${minTouchPx}px minimum.`,
      metadata: {
        viewport: vpKey,
        checked: snapshot.touchTargets.length,
        failed: smallTargets.length,
      },
    });
  } else {
    checks.push({
      id: `viewport-${vpKey}-touch-targets`,
      name: `Touch target sizes (${vpKey})`,
      status: 'skip',
      details: 'Touch target size check applies to mobile viewports only.',
      metadata: { viewport: vpKey },
    });
  }

  // 3. Focusability & accessible name
  let focusIssues = 0;
  snapshot.focusableElements.forEach((el, idx) => {
    if (el.accessibleName.trim() === '') {
      focusIssues += 1;
      findings.push({
        id: `viewport-${vpKey}-a11y-name-${idx + 1}`,
        ruleId: 'a11y.missing-accessible-name',
        severity: 'high',
        title: `Interactive <${el.tag}> lacks accessible name at ${vpKey}`,
        message: `Element "${el.selector}" has no visible text or aria-label.`,
        location: { url: snapshot.url },
        snippet: el.selector,
        remediation: 'Add visible text or an aria-label attribute to the element.',
        metadata: { viewport: vpKey, selector: el.selector, tag: el.tag },
      });
    }

    if (el.focusOutlineSuppressed === true && el.hasFocusVisibleRule !== true) {
      focusIssues += 1;
      findings.push({
        id: `viewport-${vpKey}-focus-trap-${idx + 1}`,
        ruleId: 'a11y.focus-outline-none',
        severity: 'high',
        title: `Focus indicator suppressed on "${el.selector}" at ${vpKey}`,
        message: `Element "${el.selector}" suppresses its :focus outline without an applicable :focus-visible style.`,
        location: { url: snapshot.url },
        snippet: el.selector,
        remediation: 'Define a visible :focus-visible outline or focus ring.',
        metadata: { viewport: vpKey, selector: el.selector },
      });
    }
  });

  checks.push({
    id: `viewport-${vpKey}-focusability`,
    name: `Focusability and accessible names (${vpKey})`,
    status: focusIssues > 0 ? 'fail' : 'pass',
    details:
      focusIssues > 0
        ? `${focusIssues} focusability or accessible name issue(s) found.`
        : `Checked ${snapshot.focusableElements.length} focusable element(s); all passed.`,
    metadata: { viewport: vpKey, checked: snapshot.focusableElements.length, issues: focusIssues },
  });

  // 4. WCAG Contrast
  let contrastFailures = 0;
  snapshot.contrastSamples.forEach((sample, idx) => {
    try {
      const large = isLargeText(sample.fontSizePx, sample.fontWeight);
      const result = evaluateContrast(sample.foreground, sample.background, { large });
      if (!result.passAA) {
        contrastFailures += 1;
        findings.push({
          id: `viewport-${vpKey}-contrast-${idx + 1}`,
          ruleId: 'a11y.contrast-aa',
          severity: 'high',
          title: `Insufficient WCAG AA contrast (${result.ratio}:1) at ${vpKey}`,
          message: `Element "${sample.selector}" has contrast ${result.ratio}:1 (${sample.foreground} on ${sample.background}), below ${result.threshold}:1 for ${large ? 'large' : 'normal'} text.`,
          location: { url: snapshot.url },
          snippet: sample.text.slice(0, 80),
          remediation: `Adjust foreground or background colour to reach at least ${result.threshold}:1.`,
          metadata: { viewport: vpKey, ...result, selector: sample.selector },
        });
      }
    } catch {
      // Unparseable computed colour values are ignored rather than crashing the snapshot audit.
    }
  });

  checks.push({
    id: `viewport-${vpKey}-contrast`,
    name: `WCAG contrast (${vpKey})`,
    status: contrastFailures > 0 ? 'fail' : 'pass',
    details:
      contrastFailures > 0
        ? `${contrastFailures} contrast failure(s) out of ${snapshot.contrastSamples.length} sample(s).`
        : `All ${snapshot.contrastSamples.length} contrast sample(s) meet WCAG AA.`,
    metadata: {
      viewport: vpKey,
      checked: snapshot.contrastSamples.length,
      failed: contrastFailures,
    },
  });

  if (snapshot.screenshotPath !== undefined && snapshot.screenshotPath !== '') {
    const sha256 = sha256OfFile(snapshot.screenshotPath);
    artifacts.push({
      kind: 'screenshot',
      path: snapshot.screenshotPath,
      ...(sha256 !== undefined ? { sha256 } : {}),
      description: `Viewport screenshot of ${snapshot.url} at ${vpKey}`,
      metadata: { viewport: vpKey, url: snapshot.url },
    });
  }

  return { checks, findings, artifacts };
}

export async function runViewportAudit(
  url: string,
  inspector: PageInspector,
  opts: {
    viewports?: readonly ViewportSpec[];
    screenshotsDir?: string;
    rules?: ViewportAuditRules;
    timeoutMs?: number;
  } = {},
): Promise<ViewportAuditResult> {
  const viewports = opts.viewports ?? DEFAULT_VIEWPORTS;
  const snapshots: ViewportSnapshot[] = [];
  const checks: EvidenceCheck[] = [];
  const findings: EvidenceFinding[] = [];
  const artifacts: EvidenceArtifact[] = [];

  try {
    for (const viewport of viewports) {
      const vpKey = formatViewportKey(viewport);
      const screenshotPath =
        opts.screenshotsDir !== undefined && opts.screenshotsDir !== ''
          ? join(opts.screenshotsDir, `viewport-${vpKey}.png`)
          : undefined;

      const snapshot = await inspector.inspect(url, viewport, {
        ...(screenshotPath !== undefined ? { screenshotPath } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      });
      snapshots.push(snapshot);

      const evaluated = evaluateViewportSnapshot(snapshot, opts.rules);
      checks.push(...evaluated.checks);
      findings.push(...evaluated.findings);
      artifacts.push(...evaluated.artifacts);
    }
  } finally {
    if (inspector.close !== undefined) {
      await inspector.close();
    }
  }

  return { snapshots, checks, findings, artifacts };
}

const DOM_INSPECTION_SCRIPT = `(() => {
  const selectorFor = (el) => {
    if (el.id) return '#' + el.id;
    const tag = el.tagName.toLowerCase();
    const cls = typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.')
      : '';
    return tag + cls;
  };

  const focusSuppressSelectors = [];
  const focusVisibleSelectors = [];
  const collectStyleRules = (ruleList) => {
    for (const rule of Array.from(ruleList || [])) {
      if (rule.type === 1 && rule.selectorText) {
        const style = rule.style;
        const suppressesOutline =
          Boolean(style) &&
          (style.outlineStyle === 'none' ||
            style.outline === 'none' ||
            style.outline === '0' ||
            style.outline === '0px' ||
            style.outlineWidth === '0px' ||
            style.outlineWidth === '0');
        const hasVisibleIndicator =
          Boolean(style) &&
          ((Boolean(style.outlineStyle) && style.outlineStyle !== 'none') ||
            (Boolean(style.outlineWidth) &&
              style.outlineWidth !== '0px' &&
              style.outlineWidth !== '0') ||
            (Boolean(style.boxShadow) && style.boxShadow !== 'none') ||
            Boolean(style.borderColor));

        for (const rawSel of rule.selectorText.split(',')) {
          const sel = rawSel.trim();
          if (!sel) continue;
          const excludesFocusVisible = /:not\\(\\s*:focus-visible\\s*\\)/.test(sel);
          if (/:focus-visible\\b/.test(sel) && !excludesFocusVisible) {
            if (hasVisibleIndicator) {
              const baseSel = sel.replace(/:focus-visible\\b/g, '').trim() || '*';
              focusVisibleSelectors.push(baseSel);
            }
          } else if (
            /:focus\\b/.test(sel) &&
            !/:focus-within\\b/.test(sel) &&
            !excludesFocusVisible
          ) {
            if (suppressesOutline && !hasVisibleIndicator) {
              const baseSel = sel.replace(/:focus\\b/g, '').trim() || '*';
              focusSuppressSelectors.push(baseSel);
            }
          }
        }
      } else if (rule.cssRules) {
        if (rule.media && typeof window.matchMedia === 'function') {
          if (!window.matchMedia(rule.media.mediaText).matches) continue;
        }
        collectStyleRules(rule.cssRules);
      }
    }
  };
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      collectStyleRules(sheet.cssRules);
    } catch {
      // Cross-origin stylesheets cannot be read.
    }
  }

  const matchesAnySelector = (el, selectors) => {
    for (const candidate of selectors) {
      try {
        if (el.matches(candidate)) return true;
      } catch {
        // Ignore selectors that cannot be evaluated via Element.matches.
      }
    }
    return false;
  };

  const computeAccessibleName = (el) => {
    const labelledBy = (el.getAttribute('aria-labelledby') || '').trim();
    if (labelledBy) {
      const labelledText = labelledBy
        .split(/\\s+/)
        .map((id) => {
          const target = document.getElementById(id);
          return target ? (target.textContent || '').trim() : '';
        })
        .filter(Boolean)
        .join(' ')
        .trim();
      if (labelledText) return labelledText;
    }

    const ariaLabel = (el.getAttribute('aria-label') || '').trim();
    if (ariaLabel) return ariaLabel;

    if (el.labels && el.labels.length > 0) {
      const labelText = Array.from(el.labels)
        .map((label) => (label.textContent || '').trim())
        .filter(Boolean)
        .join(' ')
        .trim();
      if (labelText) return labelText;
    }

    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const inputType = (el.getAttribute('type') || 'text').toLowerCase();
      if (inputType === 'submit' || inputType === 'button' || inputType === 'reset') {
        const val = (el.value || el.getAttribute('value') || '').trim();
        if (val) return val;
      }
      if (inputType === 'image') {
        const alt = (el.getAttribute('alt') || '').trim();
        if (alt) return alt;
      }
    }

    const imgAlt = (el.querySelector('img[alt]')?.getAttribute('alt') || '').trim();
    if (imgAlt) return imgAlt;

    const text = (el.textContent || '').trim();
    if (text) return text;

    return (el.getAttribute('title') || '').trim();
  };

  const innerWidth = window.innerWidth;
  const scrollWidth = document.documentElement.scrollWidth;
  const overflowElements = [];
  for (const el of Array.from(document.querySelectorAll('body *')).slice(0, 500)) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && rect.right > innerWidth + 1) {
      overflowElements.push({
        selector: selectorFor(el),
        right: rect.right,
        width: rect.width,
        overflowPx: rect.right - innerWidth,
        tag: el.tagName.toLowerCase(),
      });
      if (overflowElements.length >= 25) break;
    }
  }

  const interactiveSelector = 'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"]';
  const touchTargets = [];
  const focusableElements = [];
  for (const el of Array.from(document.querySelectorAll(interactiveSelector)).slice(0, 200)) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    const tag = el.tagName.toLowerCase();
    const sel = selectorFor(el);
    const accessibleName = computeAccessibleName(el);
    const focusOutlineSuppressed = matchesAnySelector(el, focusSuppressSelectors);
    const elHasFocusVisible = matchesAnySelector(el, focusVisibleSelectors);
    touchTargets.push({
      selector: sel,
      tag,
      width: rect.width,
      height: rect.height,
      label: accessibleName.slice(0, 60),
    });
    focusableElements.push({
      selector: sel,
      tag,
      accessibleName,
      outlineStyle: style.outlineStyle || '',
      outlineWidth: style.outlineWidth || '',
      focusOutlineSuppressed,
      hasFocusVisibleRule: elHasFocusVisible,
    });
  }

  const resolveBg = (el) => {
    let cur = el;
    while (cur) {
      const bg = window.getComputedStyle(cur).backgroundColor;
      if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') return bg;
      cur = cur.parentElement;
    }
    return 'rgb(255, 255, 255)';
  };

  const contrastSamples = [];
  const textCandidates = document.querySelectorAll('h1, h2, h3, h4, p, a, button, label, li, span');
  for (const el of Array.from(textCandidates).slice(0, 150)) {
    const text = (el.textContent || '').trim();
    if (!text) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    contrastSamples.push({
      selector: selectorFor(el),
      text: text.slice(0, 80),
      foreground: style.color,
      background: resolveBg(el),
      fontSizePx: parseFloat(style.fontSize) || 16,
      fontWeight: parseInt(style.fontWeight, 10) || 400,
    });
    if (contrastSamples.length >= 50) break;
  }

  return {
    innerWidth,
    scrollWidth,
    overflowElements,
    touchTargets,
    focusableElements,
    contrastSamples,
  };
})()`;

export function createBrowserPageInspector(
  launchOpts: LaunchOptions = {},
  launcher: (opts?: LaunchOptions) => Promise<BrowserSession> = launchBrowser,
): PageInspector {
  let sessionPromise: Promise<BrowserSession> | null = null;

  const getSession = (): Promise<BrowserSession> => {
    if (sessionPromise === null) {
      sessionPromise = launcher(launchOpts).catch((error) => {
        sessionPromise = null;
        throw error;
      });
    }
    return sessionPromise;
  };

  return {
    async inspect(
      url: string,
      viewport: ViewportSpec,
      opts: InspectViewportOptions = {},
    ): Promise<ViewportSnapshot> {
      const session = await getSession();
      const { targetId } = await session.client.send<{ targetId: string }>('Target.createTarget', {
        url: 'about:blank',
      });

      try {
        const { sessionId } = await session.client.send<{ sessionId: string }>(
          'Target.attachToTarget',
          { targetId, flatten: true },
        );
        await session.client.send('Page.enable', {}, sessionId);
        await session.client.send(
          'Emulation.setDeviceMetricsOverride',
          {
            width: viewport.width,
            height: viewport.height,
            deviceScaleFactor: 1,
            mobile: viewport.mobile ?? viewport.width <= 480,
          },
          sessionId,
        );

        const loaded = session.client
          .waitFor('Page.loadEventFired', {
            sessionId,
            timeoutMs: opts.timeoutMs ?? 30_000,
          })
          .catch(() => undefined);

        const nav = await session.client.send<{ errorText?: string }>(
          'Page.navigate',
          { url },
          sessionId,
        );
        if (nav.errorText !== undefined) {
          throw new Error(`navigation failed for ${url}: ${nav.errorText}`);
        }
        await loaded;
        await new Promise<void>((resolve) => setTimeout(resolve, 500));

        const evalResult = await session.client.send<{
          result: {
            value?: Omit<ViewportSnapshot, 'url' | 'viewport' | 'screenshotPath'>;
          };
          exceptionDetails?: { text?: string };
        }>(
          'Runtime.evaluate',
          {
            expression: DOM_INSPECTION_SCRIPT,
            returnByValue: true,
            awaitPromise: true,
          },
          sessionId,
        );

        if (evalResult.exceptionDetails !== undefined || evalResult.result.value === undefined) {
          throw new Error(
            `DOM inspection failed: ${evalResult.exceptionDetails?.text ?? 'no value returned'}`,
          );
        }

        let savedScreenshot: string | undefined;
        if (opts.screenshotPath !== undefined && opts.screenshotPath !== '') {
          const capture = await session.client.send<{ data: string }>(
            'Page.captureScreenshot',
            { format: 'png' },
            sessionId,
          );
          mkdirSync(dirname(opts.screenshotPath), { recursive: true });
          writeFileSync(opts.screenshotPath, Buffer.from(capture.data, 'base64'));
          savedScreenshot = opts.screenshotPath;
        }

        return {
          url,
          viewport,
          ...evalResult.result.value,
          ...(savedScreenshot !== undefined ? { screenshotPath: savedScreenshot } : {}),
        };
      } finally {
        await session.client.send('Target.closeTarget', { targetId }).catch(() => undefined);
      }
    },

    async close(): Promise<void> {
      if (sessionPromise === null) return;
      const session = await sessionPromise.catch(() => null);
      sessionPromise = null;
      if (session !== null) {
        await session.close();
      }
    },
  };
}
