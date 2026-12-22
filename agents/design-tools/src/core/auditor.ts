import {
  createEvidenceEnvelope,
  evidenceExitCode,
  type EvidenceArtifact,
  type EvidenceCheck,
  type EvidenceEnvelope,
  type EvidenceFinding,
} from '@ai-tools/agent-kit';
import { AGENT_NAME, VERSION } from '../version.js';
import { evaluateContrast } from './contrast.js';
import { LearningsStore } from './learnings.js';
import { loadRouteManifest, runRouteAudit, type HttpFetcher } from './routes.js';
import { runStaticAudit, type StaticAuditOptions } from './static-audit.js';
import {
  createBrowserPageInspector,
  DEFAULT_VIEWPORTS,
  runViewportAudit,
  type PageInspector,
  type ViewportAuditRules,
  type ViewportSpec,
} from './viewport.js';

export interface AuditorDependencies {
  now?: () => Date;
  inspectorFactory?: () => PageInspector;
  fetcher?: HttpFetcher;
  learnings?: LearningsStore;
}

export interface AuditRunResult {
  envelope: EvidenceEnvelope;
  exitCode: 0 | 1 | 2;
}

function isUrl(target: string): boolean {
  return /^https?:\/\//i.test(target.trim());
}

export class DesignAuditor {
  private readonly now: () => Date;
  private readonly inspectorFactory: () => PageInspector;
  private readonly fetcher?: HttpFetcher;
  readonly learnings: LearningsStore;

  constructor(deps: AuditorDependencies = {}) {
    this.now = deps.now ?? (() => new Date());
    this.inspectorFactory = deps.inspectorFactory ?? (() => createBrowserPageInspector());
    if (deps.fetcher !== undefined) this.fetcher = deps.fetcher;
    this.learnings = deps.learnings ?? new LearningsStore();
  }

  private buildEnvelope(params: {
    command: string;
    target: string;
    startedAt: string;
    checks: EvidenceCheck[];
    findings: EvidenceFinding[];
    artifacts: EvidenceArtifact[];
    summary: string;
    metadata?: Record<string, unknown>;
  }): AuditRunResult {
    const finishedAt = this.now().toISOString();
    const envelope = createEvidenceEnvelope(
      {
        agent: AGENT_NAME,
        agentVersion: VERSION,
        command: params.command,
        target: params.target,
        startedAt: params.startedAt,
        finishedAt,
        summary: params.summary,
        checks: params.checks,
        findings: params.findings,
        artifacts: params.artifacts,
        ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
      },
      { redact: true },
    );
    return {
      envelope,
      exitCode: evidenceExitCode(envelope),
    };
  }

  async auditViewport(
    url: string,
    opts: {
      viewports?: readonly ViewportSpec[];
      screenshotsDir?: string;
      rules?: ViewportAuditRules;
      timeoutMs?: number;
    } = {},
  ): Promise<AuditRunResult> {
    const startedAt = this.now().toISOString();
    const viewports = opts.viewports ?? DEFAULT_VIEWPORTS;

    try {
      const inspector = this.inspectorFactory();
      const result = await runViewportAudit(url, inspector, {
        viewports,
        ...(opts.screenshotsDir !== undefined ? { screenshotsDir: opts.screenshotsDir } : {}),
        ...(opts.rules !== undefined ? { rules: opts.rules } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      });
      const failedChecks = result.checks.filter((c) => c.status === 'fail').length;
      const summary =
        result.findings.length === 0
          ? `Viewport audit passed across ${viewports.length} viewport(s).`
          : `Viewport audit found ${result.findings.length} finding(s) across ${failedChecks} failing check(s).`;

      return this.buildEnvelope({
        command: 'viewport',
        target: url,
        startedAt,
        checks: result.checks,
        findings: result.findings,
        artifacts: result.artifacts,
        summary,
        metadata: { viewports: viewports.map((v) => `${v.width}x${v.height}`) },
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return this.buildEnvelope({
        command: 'viewport',
        target: url,
        startedAt,
        checks: [
          {
            id: 'viewport-runtime',
            name: 'Viewport inspection runtime',
            status: 'error',
            details: reason,
          },
        ],
        findings: [],
        artifacts: [],
        summary: `Viewport audit errored: ${reason}`,
      });
    }
  }

  async auditTarget(
    target: string,
    opts: {
      viewports?: readonly ViewportSpec[];
      screenshotsDir?: string;
      rules?: ViewportAuditRules;
      staticOpts?: StaticAuditOptions;
      timeoutMs?: number;
    } = {},
  ): Promise<AuditRunResult> {
    const startedAt = this.now().toISOString();

    if (isUrl(target)) {
      const vp = await this.auditViewport(target, opts);
      return this.buildEnvelope({
        command: 'audit',
        target,
        startedAt,
        checks: vp.envelope.checks,
        findings: vp.envelope.findings,
        artifacts: vp.envelope.artifacts,
        summary: vp.envelope.summary,
        ...(vp.envelope.metadata !== undefined ? { metadata: vp.envelope.metadata } : {}),
      });
    }

    try {
      const staticRes = runStaticAudit(target, opts.staticOpts);
      const summary =
        staticRes.findings.length === 0
          ? `Static audit passed for ${staticRes.filesScanned.length} file(s).`
          : `Static audit found ${staticRes.findings.length} finding(s) across ${staticRes.filesScanned.length} file(s).`;

      return this.buildEnvelope({
        command: 'audit',
        target,
        startedAt,
        checks: staticRes.checks,
        findings: staticRes.findings,
        artifacts: [],
        summary,
        metadata: { filesScanned: staticRes.filesScanned.length },
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return this.buildEnvelope({
        command: 'audit',
        target,
        startedAt,
        checks: [
          {
            id: 'static-audit',
            name: 'Static HTML and CSS audit',
            status: 'error',
            details: reason,
          },
        ],
        findings: [],
        artifacts: [],
        summary: `Audit errored: ${reason}`,
      });
    }
  }

  async auditRoutes(
    manifestOrUrl: string,
    opts: { checkLinks?: boolean; timeoutMs?: number } = {},
  ): Promise<AuditRunResult> {
    const startedAt = this.now().toISOString();

    try {
      const manifest = loadRouteManifest(manifestOrUrl);
      const result = await runRouteAudit(manifest, {
        ...(this.fetcher !== undefined ? { fetcher: this.fetcher } : {}),
        ...(opts.checkLinks !== undefined ? { checkLinks: opts.checkLinks } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      });
      const summary =
        result.findings.length === 0
          ? `Route contract audit passed for ${manifest.routes.length} route(s).`
          : `Route contract audit found ${result.findings.length} finding(s).`;

      return this.buildEnvelope({
        command: 'routes',
        target: manifestOrUrl,
        startedAt,
        checks: result.checks,
        findings: result.findings,
        artifacts: [],
        summary,
        metadata: { routeCount: manifest.routes.length },
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return this.buildEnvelope({
        command: 'routes',
        target: manifestOrUrl,
        startedAt,
        checks: [
          {
            id: 'routes-manifest',
            name: 'Route manifest validation',
            status: 'error',
            details: reason,
          },
        ],
        findings: [],
        artifacts: [],
        summary: `Route audit errored: ${reason}`,
      });
    }
  }

  auditContrast(
    foreground: string,
    background: string,
    opts: { large?: boolean } = {},
  ): AuditRunResult {
    const startedAt = this.now().toISOString();
    const target = `${foreground} on ${background}`;

    try {
      const result = evaluateContrast(foreground, background, opts);
      const findings: EvidenceFinding[] = result.passAA
        ? []
        : [
            {
              id: 'contrast-aa-fail',
              ruleId: 'a11y.contrast-aa',
              severity: 'high',
              title: `Contrast ratio ${result.ratio}:1 fails WCAG AA`,
              message: `${foreground} on ${background} has contrast ratio ${result.ratio}:1, below the ${result.threshold}:1 threshold for ${result.largeText ? 'large' : 'normal'} text.`,
              remediation: `Adjust foreground or background colour to reach at least ${result.threshold}:1.`,
              metadata: { ...result },
            },
          ];

      const checks: EvidenceCheck[] = [
        {
          id: 'wcag-contrast-aa',
          name: `WCAG AA contrast (${result.largeText ? 'large' : 'normal'} text)`,
          status: result.passAA ? 'pass' : 'fail',
          details: `Ratio ${result.ratio}:1 (required >= ${result.threshold}:1; AAA ${result.passAAA ? 'pass' : 'fail'}).`,
          metadata: { ...result },
        },
      ];

      return this.buildEnvelope({
        command: 'contrast',
        target,
        startedAt,
        checks,
        findings,
        artifacts: [],
        summary: result.passAA
          ? `Contrast ratio ${result.ratio}:1 passes WCAG AA${result.passAAA ? ' and AAA' : ''}.`
          : `Contrast ratio ${result.ratio}:1 fails WCAG AA (minimum ${result.threshold}:1).`,
        metadata: { ...result },
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return this.buildEnvelope({
        command: 'contrast',
        target,
        startedAt,
        checks: [
          {
            id: 'wcag-contrast-parse',
            name: 'Colour parsing',
            status: 'error',
            details: reason,
          },
        ],
        findings: [],
        artifacts: [],
        summary: `Contrast check errored: ${reason}`,
      });
    }
  }
}
