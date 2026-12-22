import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvidenceEnvelopeSchema } from '@ai-tools/agent-kit';
import { afterEach, describe, expect, it } from 'vitest';
import { DesignAuditor } from '../src/core/auditor.js';
import {
  createBrowserPageInspector,
  evaluateViewportSnapshot,
  parseViewports,
  type PageInspector,
  type ViewportSnapshot,
} from '../src/core/viewport.js';
import type { BrowserSession } from '@ai-tools/agent-kit';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makePassingSnapshot(url: string, width: number, height: number): ViewportSnapshot {
  return {
    url,
    viewport: { width, height, mobile: width <= 480 },
    innerWidth: width,
    scrollWidth: width,
    overflowElements: [],
    touchTargets: [
      { selector: 'button.primary', tag: 'button', width: 48, height: 48, label: 'Submit' },
    ],
    focusableElements: [
      {
        selector: 'button.primary',
        tag: 'button',
        accessibleName: 'Submit',
        outlineStyle: 'solid',
        outlineWidth: '2px',
        hasFocusVisibleRule: true,
      },
    ],
    contrastSamples: [
      {
        selector: 'p.lead',
        text: 'Hello world',
        foreground: '#111111',
        background: '#ffffff',
        fontSizePx: 16,
        fontWeight: 400,
      },
    ],
  };
}

describe('viewport audit engine', () => {
  it('parses comma-separated viewport lists and rejects malformed input', () => {
    const parsed = parseViewports('375x812, 1280x800');
    expect(parsed).toEqual([
      { width: 375, height: 812, mobile: true },
      { width: 1280, height: 800, mobile: false },
    ]);
    expect(() => parseViewports('wide')).toThrow(/invalid viewport/);
  });

  it('passes clean snapshots across mobile and desktop viewports and attaches screenshots', async () => {
    const shotsDir = mkdtempSync(join(tmpdir(), 'design-tools-shots-'));
    tempDirs.push(shotsDir);
    let closed = false;

    const inspector: PageInspector = {
      async inspect(url, viewport, opts) {
        if (opts?.screenshotPath !== undefined) {
          writeFileSync(opts.screenshotPath, Buffer.from('fake-png-bytes'));
        }
        return {
          ...makePassingSnapshot(url, viewport.width, viewport.height),
          ...(opts?.screenshotPath !== undefined ? { screenshotPath: opts.screenshotPath } : {}),
        };
      },
      async close() {
        closed = true;
      },
    };

    const auditor = new DesignAuditor({
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      inspectorFactory: () => inspector,
    });

    const result = await auditor.auditViewport('https://example.com', {
      viewports: parseViewports('375x812,1280x800'),
      screenshotsDir: shotsDir,
    });

    expect(closed).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.envelope.status).toBe('pass');
    expect(result.envelope.findings).toHaveLength(0);
    expect(result.envelope.artifacts).toHaveLength(2);
    expect(result.envelope.artifacts[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(() => EvidenceEnvelopeSchema.parse(result.envelope)).not.toThrow();
  });

  it('detects horizontal overflow, undersized mobile touch targets, missing names, outline traps and low contrast', () => {
    const snapshot: ViewportSnapshot = {
      url: 'https://example.com/app',
      viewport: { width: 375, height: 812, mobile: true },
      innerWidth: 375,
      scrollWidth: 440,
      overflowElements: [
        { selector: '.wide-table', right: 440, width: 420, overflowPx: 65, tag: 'table' },
      ],
      touchTargets: [
        { selector: 'button.icon-only', tag: 'button', width: 28, height: 28, label: '' },
      ],
      focusableElements: [
        {
          selector: 'button.icon-only',
          tag: 'button',
          accessibleName: '',
          outlineStyle: 'none',
          outlineWidth: '0px',
          focusOutlineSuppressed: true,
          hasFocusVisibleRule: false,
        },
      ],
      contrastSamples: [
        {
          selector: 'span.muted',
          text: 'Faint caption',
          foreground: '#bbbbbb',
          background: '#ffffff',
          fontSizePx: 14,
          fontWeight: 400,
        },
      ],
    };

    const evaluated = evaluateViewportSnapshot(snapshot);
    const ruleIds = evaluated.findings.map((f) => f.ruleId);

    expect(ruleIds).toContain('viewport.horizontal-overflow');
    expect(ruleIds).toContain('viewport.overflow-element');
    expect(ruleIds).toContain('viewport.touch-target-size');
    expect(ruleIds).toContain('a11y.missing-accessible-name');
    expect(ruleIds).toContain('a11y.focus-outline-none');
    expect(ruleIds).toContain('a11y.contrast-aa');
    expect(evaluated.checks.every((c) => c.status === 'fail')).toBe(true);
  });

  it('returns exit code 2 when the browser inspector throws a runtime error', async () => {
    const failingInspector: PageInspector = {
      async inspect() {
        throw new Error('no Chromium found');
      },
    };
    const auditor = new DesignAuditor({
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      inspectorFactory: () => failingInspector,
    });

    const result = await auditor.auditViewport('https://example.com');
    expect(result.exitCode).toBe(2);
    expect(result.envelope.status).toBe('error');
    expect(() => EvidenceEnvelopeSchema.parse(result.envelope)).not.toThrow();
  });

  it('does not flag unfocused elements with outlineStyle none when focus is not suppressed', () => {
    const snapshot: ViewportSnapshot = {
      ...makePassingSnapshot('https://example.com', 375, 812),
      focusableElements: [
        {
          selector: 'button.default',
          tag: 'button',
          accessibleName: 'Save',
          outlineStyle: 'none',
          outlineWidth: '0px',
          focusOutlineSuppressed: false,
          hasFocusVisibleRule: false,
        },
      ],
    };

    const evaluated = evaluateViewportSnapshot(snapshot);
    expect(evaluated.findings.map((f) => f.ruleId)).not.toContain('a11y.focus-outline-none');
  });

  it('closes target when Target.attachToTarget fails and retries after launch failure', async () => {
    const sentMethods: string[] = [];
    let launchAttempts = 0;

    const fakeSession = {
      client: {
        async send<T = unknown>(method: string): Promise<T> {
          sentMethods.push(method);
          if (method === 'Target.createTarget') {
            return { targetId: 'target-1' } as T;
          }
          if (method === 'Target.attachToTarget') {
            throw new Error('attach failed');
          }
          return {} as T;
        },
        async waitFor() {
          return {};
        },
        on() {
          return () => undefined;
        },
        async close() {
          return undefined;
        },
      },
      async close() {
        return undefined;
      },
    } as unknown as BrowserSession;

    const inspector = createBrowserPageInspector({}, async () => {
      launchAttempts += 1;
      if (launchAttempts === 1) {
        throw new Error('transient launch error');
      }
      return fakeSession;
    });

    await expect(
      inspector.inspect('https://example.com', { width: 375, height: 812, mobile: true }),
    ).rejects.toThrow(/transient launch error/);

    await expect(
      inspector.inspect('https://example.com', { width: 375, height: 812, mobile: true }),
    ).rejects.toThrow(/attach failed/);

    expect(launchAttempts).toBe(2);
    expect(sentMethods).toEqual([
      'Target.createTarget',
      'Target.attachToTarget',
      'Target.closeTarget',
    ]);

    await inspector.close?.();
  });
});
