import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  createExecRunner,
  type EvidenceCheck,
  type EvidenceFinding,
  type ExecResult,
  type ExecRunner,
  type Severity,
} from '@ai-tools/agent-kit';
import { SecurityError, makeFindingId, meetsSeverity } from './types.js';

export interface DependencyCheckOptions {
  execRunner?: ExecRunner;
  failOn?: Severity;
  timeoutMs?: number;
}

export interface DependencyCheckResult {
  checks: EvidenceCheck[];
  findings: EvidenceFinding[];
}

function normaliseSeverity(raw: unknown): Severity {
  if (typeof raw !== 'string') return 'medium';
  switch (raw.toLowerCase()) {
    case 'critical':
      return 'critical';
    case 'high':
      return 'high';
    case 'moderate':
    case 'medium':
      return 'medium';
    case 'low':
      return 'low';
    case 'info':
    case 'informational':
      return 'info';
    default:
      return 'medium';
  }
}

function isMissingToolError(error: unknown): boolean {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return true;
    if (/\bENOENT\b/.test(error.message)) return true;
  }
  return false;
}

async function runAuditTool(
  execRunner: ExecRunner,
  cmd: string,
  args: readonly string[],
  cwd: string,
  timeoutMs?: number,
): Promise<
  | { status: 'ok'; result: ExecResult }
  | { status: 'missing' }
  | { status: 'error'; message: string }
> {
  try {
    const result = await execRunner.run(cmd, args, {
      cwd,
      timeoutMs,
      redact: true,
    });
    if (result.exitCode === 127) {
      return { status: 'missing' };
    }
    if (result.timedOut) {
      return { status: 'error', message: `${cmd} timed out` };
    }
    return { status: 'ok', result };
  } catch (error) {
    if (isMissingToolError(error)) {
      return { status: 'missing' };
    }
    return {
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function parseNpmAuditJson(stdout: string): EvidenceFinding[] {
  const parsed = JSON.parse(stdout) as {
    vulnerabilities?: Record<
      string,
      {
        name?: string;
        severity?: string;
        via?: Array<string | { title?: string; url?: string; source?: number; severity?: string }>;
        fixAvailable?: boolean | { name?: string; version?: string };
      }
    >;
    advisories?: Record<
      string,
      {
        id?: number;
        module_name?: string;
        title?: string;
        severity?: string;
        recommendation?: string;
      }
    >;
  };

  const findings: EvidenceFinding[] = [];

  if (parsed.vulnerabilities && typeof parsed.vulnerabilities === 'object') {
    for (const [pkgKey, entry] of Object.entries(parsed.vulnerabilities)) {
      if (!entry || typeof entry !== 'object') continue;
      const pkgName = entry.name ?? pkgKey;
      const severity = normaliseSeverity(entry.severity);
      const viaObjects = Array.isArray(entry.via)
        ? entry.via.filter(
            (v): v is { title?: string; url?: string; source?: number } =>
              typeof v === 'object' && v !== null,
          )
        : [];
      const title =
        viaObjects[0]?.title !== undefined
          ? `${pkgName}: ${viaObjects[0].title}`
          : `Vulnerable npm dependency: ${pkgName}`;
      const remediation =
        entry.fixAvailable === true
          ? 'Run npm audit fix or upgrade to a patched version.'
          : typeof entry.fixAvailable === 'object' && entry.fixAvailable !== null
            ? `Upgrade ${entry.fixAvailable.name ?? pkgName} to ${entry.fixAvailable.version ?? 'a patched version'}.`
            : 'Review the advisory and upgrade or replace the affected dependency.';
      findings.push({
        id: makeFindingId('deps.npm-audit', 'package-lock.json', undefined, pkgName),
        ruleId: 'deps.npm-audit',
        severity,
        title,
        message: `npm audit reported a ${severity} vulnerability in package ${pkgName}.`,
        location: { path: 'package-lock.json' },
        remediation,
        metadata: {
          ecosystem: 'npm',
          package: pkgName,
        },
      });
    }
  } else if (parsed.advisories && typeof parsed.advisories === 'object') {
    for (const [advId, adv] of Object.entries(parsed.advisories)) {
      const pkgName = adv.module_name ?? 'unknown';
      const severity = normaliseSeverity(adv.severity);
      findings.push({
        id: makeFindingId('deps.npm-audit', 'package-lock.json', undefined, advId),
        ruleId: 'deps.npm-audit',
        severity,
        title: `${pkgName}: ${adv.title ?? 'Vulnerable dependency'}`,
        message: `npm audit reported a ${severity} advisory (${advId}) in ${pkgName}.`,
        location: { path: 'package-lock.json' },
        remediation: adv.recommendation ?? 'Upgrade to a patched version.',
        metadata: {
          ecosystem: 'npm',
          package: pkgName,
          advisoryId: advId,
        },
      });
    }
  }

  return findings;
}

function severityFromCvss(cvss: unknown): Severity {
  if (typeof cvss !== 'string') return 'high';
  const withoutVersion = cvss.replace(/\bCVSS:\d+(?:\.\d+)?\b/i, '');
  const match = /\b(\d+(?:\.\d+)?)\b/.exec(withoutVersion);
  if (match === null) return 'high';
  const score = Number(match[1]);
  if (score >= 9.0) return 'critical';
  if (score >= 7.0) return 'high';
  if (score >= 4.0) return 'medium';
  return 'low';
}

function parseCargoAuditJson(stdout: string): EvidenceFinding[] {
  const parsed = JSON.parse(stdout) as {
    vulnerabilities?: {
      list?: Array<{
        advisory?: {
          id?: string;
          title?: string;
          package?: string;
          cvss?: string | null;
          url?: string | null;
        };
        versions?: {
          patched?: string[];
        };
      }>;
    };
  };

  const list = parsed.vulnerabilities?.list ?? [];
  return list.map((item, idx) => {
    const adv = item.advisory ?? {};
    const pkg = adv.package ?? 'unknown';
    const advId = adv.id ?? `cargo-${idx}`;
    const severity = severityFromCvss(adv.cvss);
    const patched = item.versions?.patched?.join(', ');
    return {
      id: makeFindingId('deps.cargo-audit', 'Cargo.lock', undefined, `${pkg}:${advId}`),
      ruleId: 'deps.cargo-audit',
      severity,
      title: `${pkg}: ${adv.title ?? advId}`,
      message: `cargo audit reported ${advId} in crate ${pkg}.`,
      location: { path: 'Cargo.lock' },
      remediation:
        patched !== undefined && patched !== ''
          ? `Upgrade ${pkg} to patched version (${patched}).`
          : `Upgrade ${pkg} or evaluate mitigations for ${advId}.`,
      metadata: {
        ecosystem: 'cargo',
        package: pkg,
        advisoryId: advId,
      },
    };
  });
}

function parsePipAuditJson(stdout: string): EvidenceFinding[] {
  const parsed = JSON.parse(stdout) as
    | {
        dependencies?: Array<{
          name?: string;
          version?: string;
          vulns?: Array<{
            id?: string;
            description?: string;
            fix_versions?: string[];
          }>;
        }>;
      }
    | Array<{
        name?: string;
        version?: string;
        vulns?: Array<{
          id?: string;
          description?: string;
          fix_versions?: string[];
        }>;
      }>;

  const deps = Array.isArray(parsed) ? parsed : (parsed.dependencies ?? []);
  const findings: EvidenceFinding[] = [];
  for (const dep of deps) {
    const pkg = dep.name ?? 'unknown';
    for (const vuln of dep.vulns ?? []) {
      const vulnId = vuln.id ?? 'unknown';
      const fixVersions = vuln.fix_versions?.join(', ');
      findings.push({
        id: makeFindingId('deps.pip-audit', 'requirements.txt', undefined, `${pkg}:${vulnId}`),
        ruleId: 'deps.pip-audit',
        severity: 'high',
        title: `${pkg}: ${vulnId}`,
        message: `pip-audit reported ${vulnId} in Python package ${pkg}${dep.version ? ` (${dep.version})` : ''}.`,
        location: { path: 'requirements.txt' },
        remediation:
          fixVersions !== undefined && fixVersions !== ''
            ? `Upgrade ${pkg} to ${fixVersions}.`
            : `Upgrade ${pkg} to a non-vulnerable release.`,
        metadata: {
          ecosystem: 'python',
          package: pkg,
          advisoryId: vulnId,
        },
      });
    }
  }
  return findings;
}

function checkStatusForFindings(
  findings: readonly EvidenceFinding[],
  failOn: Severity,
): EvidenceCheck['status'] {
  if (findings.some((finding) => meetsSeverity(finding.severity, failOn))) {
    return 'fail';
  }
  return findings.length > 0 ? 'warn' : 'pass';
}

export async function runDependencyChecks(
  targetDir: string,
  opts: DependencyCheckOptions = {},
): Promise<DependencyCheckResult> {
  if (!existsSync(targetDir)) {
    throw new SecurityError(`target path does not exist: ${targetDir}`, 2);
  }

  const execRunner = opts.execRunner ?? createExecRunner();
  const failOn = opts.failOn ?? 'high';
  const checks: EvidenceCheck[] = [];
  const findings: EvidenceFinding[] = [];

  const hasPackageJson = existsSync(join(targetDir, 'package.json'));
  const hasNpmLock =
    existsSync(join(targetDir, 'package-lock.json')) ||
    existsSync(join(targetDir, 'npm-shrinkwrap.json'));
  const hasAnyNodeLock =
    hasNpmLock ||
    existsSync(join(targetDir, 'pnpm-lock.yaml')) ||
    existsSync(join(targetDir, 'yarn.lock'));

  const hasCargoToml = existsSync(join(targetDir, 'Cargo.toml'));
  const hasCargoLock = existsSync(join(targetDir, 'Cargo.lock'));

  const hasPyproject = existsSync(join(targetDir, 'pyproject.toml'));
  const hasRequirements = existsSync(join(targetDir, 'requirements.txt'));
  const hasPipfile = existsSync(join(targetDir, 'Pipfile'));
  const hasPythonManifest = hasPyproject || hasRequirements || hasPipfile;
  const hasPythonLock =
    existsSync(join(targetDir, 'poetry.lock')) ||
    existsSync(join(targetDir, 'uv.lock')) ||
    existsSync(join(targetDir, 'Pipfile.lock')) ||
    existsSync(join(targetDir, 'requirements.lock'));

  const detectedAny = hasPackageJson || hasCargoToml || hasPythonManifest;

  if (!detectedAny) {
    checks.push({
      id: 'deps.detect',
      name: 'Dependency manifest detection',
      status: 'skip',
      details: 'No supported dependency manifests found in target directory.',
    });
    return { checks, findings };
  }

  const lockfileFindings: EvidenceFinding[] = [];
  if (hasPackageJson && !hasAnyNodeLock) {
    lockfileFindings.push({
      id: makeFindingId('deps.missing-lockfile', 'package.json', undefined, 'node'),
      ruleId: 'deps.missing-lockfile',
      severity: 'medium',
      title: 'Missing Node.js lockfile',
      message: 'package.json is present without package-lock.json, pnpm-lock.yaml or yarn.lock.',
      location: { path: 'package.json' },
      remediation:
        'Generate and commit a lockfile (for example via npm install --package-lock-only).',
      metadata: { ecosystem: 'npm' },
    });
  }
  if (hasCargoToml && !hasCargoLock) {
    lockfileFindings.push({
      id: makeFindingId('deps.missing-lockfile', 'Cargo.toml', undefined, 'cargo'),
      ruleId: 'deps.missing-lockfile',
      severity: 'medium',
      title: 'Missing Cargo.lock file',
      message: 'Cargo.toml is present without Cargo.lock.',
      location: { path: 'Cargo.toml' },
      remediation: 'Generate and commit Cargo.lock for reproducible dependency resolution.',
      metadata: { ecosystem: 'cargo' },
    });
  }
  if ((hasPyproject || hasPipfile) && !hasPythonLock && !hasRequirements) {
    const manifest = hasPyproject ? 'pyproject.toml' : 'Pipfile';
    lockfileFindings.push({
      id: makeFindingId('deps.missing-lockfile', manifest, undefined, 'python'),
      ruleId: 'deps.missing-lockfile',
      severity: 'medium',
      title: 'Missing Python lockfile',
      message: `${manifest} is present without uv.lock, poetry.lock or Pipfile.lock.`,
      location: { path: manifest },
      remediation: 'Generate and commit a lockfile for deterministic Python builds.',
      metadata: { ecosystem: 'python' },
    });
  }

  findings.push(...lockfileFindings);
  checks.push({
    id: 'deps.lockfiles',
    name: 'Lockfile presence check',
    status: checkStatusForFindings(lockfileFindings, failOn),
    details:
      lockfileFindings.length === 0
        ? 'All detected ecosystems have lockfiles.'
        : `${lockfileFindings.length} ecosystem(s) missing a lockfile.`,
  });

  if (hasNpmLock) {
    const started = Date.now();
    const res = await runAuditTool(
      execRunner,
      'npm',
      ['audit', '--json'],
      targetDir,
      opts.timeoutMs,
    );
    if (res.status === 'missing') {
      checks.push({
        id: 'deps.npm-audit',
        name: 'npm audit',
        status: 'skip',
        durationMs: Date.now() - started,
        details: 'npm is not available; skipped npm audit.',
      });
    } else if (res.status === 'error') {
      checks.push({
        id: 'deps.npm-audit',
        name: 'npm audit',
        status: 'error',
        durationMs: Date.now() - started,
        details: res.message,
      });
    } else {
      try {
        const npmFindings =
          res.result.stdout.trim() === '' ? [] : parseNpmAuditJson(res.result.stdout);
        findings.push(...npmFindings);
        checks.push({
          id: 'deps.npm-audit',
          name: 'npm audit',
          status: checkStatusForFindings(npmFindings, failOn),
          durationMs: res.result.durationMs,
          details:
            npmFindings.length === 0
              ? 'No npm vulnerabilities reported.'
              : `${npmFindings.length} npm vulnerability finding(s) reported.`,
        });
      } catch {
        checks.push({
          id: 'deps.npm-audit',
          name: 'npm audit',
          status: 'warn',
          durationMs: res.result.durationMs,
          details: 'Could not parse npm audit JSON output.',
        });
      }
    }
  }

  if (hasCargoLock) {
    const started = Date.now();
    const res = await runAuditTool(
      execRunner,
      'cargo',
      ['audit', '--json'],
      targetDir,
      opts.timeoutMs,
    );
    if (res.status === 'missing') {
      checks.push({
        id: 'deps.cargo-audit',
        name: 'cargo audit',
        status: 'skip',
        durationMs: Date.now() - started,
        details: 'cargo-audit is not available; skipped cargo audit.',
      });
    } else if (res.status === 'error') {
      checks.push({
        id: 'deps.cargo-audit',
        name: 'cargo audit',
        status: 'error',
        durationMs: Date.now() - started,
        details: res.message,
      });
    } else if (
      res.result.exitCode !== 0 &&
      res.result.stdout.trim() === '' &&
      /no such command/i.test(res.result.stderr)
    ) {
      checks.push({
        id: 'deps.cargo-audit',
        name: 'cargo audit',
        status: 'skip',
        durationMs: res.result.durationMs,
        details: 'cargo-audit subcommand is not installed; skipped.',
      });
    } else {
      try {
        const cargoFindings =
          res.result.stdout.trim() === '' ? [] : parseCargoAuditJson(res.result.stdout);
        findings.push(...cargoFindings);
        checks.push({
          id: 'deps.cargo-audit',
          name: 'cargo audit',
          status: checkStatusForFindings(cargoFindings, failOn),
          durationMs: res.result.durationMs,
          details:
            cargoFindings.length === 0
              ? 'No Cargo vulnerabilities reported.'
              : `${cargoFindings.length} Cargo vulnerability finding(s) reported.`,
        });
      } catch {
        checks.push({
          id: 'deps.cargo-audit',
          name: 'cargo audit',
          status: 'warn',
          durationMs: res.result.durationMs,
          details: 'Could not parse cargo audit JSON output.',
        });
      }
    }
  }

  if (hasPythonManifest) {
    const started = Date.now();
    const pipArgs = hasRequirements ? ['-f', 'json', '-r', 'requirements.txt'] : ['-f', 'json'];
    const res = await runAuditTool(execRunner, 'pip-audit', pipArgs, targetDir, opts.timeoutMs);
    if (res.status === 'missing') {
      checks.push({
        id: 'deps.pip-audit',
        name: 'pip-audit',
        status: 'skip',
        durationMs: Date.now() - started,
        details: 'pip-audit is not available; skipped Python dependency audit.',
      });
    } else if (res.status === 'error') {
      checks.push({
        id: 'deps.pip-audit',
        name: 'pip-audit',
        status: 'error',
        durationMs: Date.now() - started,
        details: res.message,
      });
    } else {
      try {
        const pipFindings =
          res.result.stdout.trim() === '' ? [] : parsePipAuditJson(res.result.stdout);
        findings.push(...pipFindings);
        checks.push({
          id: 'deps.pip-audit',
          name: 'pip-audit',
          status: checkStatusForFindings(pipFindings, failOn),
          durationMs: res.result.durationMs,
          details:
            pipFindings.length === 0
              ? 'No Python vulnerabilities reported.'
              : `${pipFindings.length} Python vulnerability finding(s) reported.`,
        });
      } catch {
        checks.push({
          id: 'deps.pip-audit',
          name: 'pip-audit',
          status: 'warn',
          durationMs: res.result.durationMs,
          details: 'Could not parse pip-audit JSON output.',
        });
      }
    }
  }

  return { checks, findings };
}
