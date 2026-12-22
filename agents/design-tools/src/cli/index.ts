import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LEARNING_KINDS, type LearningKind } from '@ai-tools/agent-kit';
import { Command, CommanderError } from 'commander';
import { DesignAuditor, type AuditorDependencies } from '../core/auditor.js';
import { LearningsStore } from '../core/learnings.js';
import { DEFAULT_VIEWPORTS, parseViewports } from '../core/viewport.js';
import { VERSION } from '../version.js';
import { formatEnvelopeHuman, formatLearningsHuman } from './format.js';

export interface CliDeps extends AuditorDependencies {
  print: (line: string) => void;
  printErr: (line: string) => void;
  env: NodeJS.ProcessEnv;
}

export interface CliCtx {
  deps: CliDeps;
  exitCode: number;
}

export function defaultDeps(): CliDeps {
  return {
    print: (line) => console.log(line),
    printErr: (line) => console.error(line),
    env: process.env,
  };
}

function makeAuditor(deps: CliDeps): DesignAuditor {
  const learnings =
    deps.learnings ?? new LearningsStore({ env: deps.env, ...(deps.now ? { now: deps.now } : {}) });
  return new DesignAuditor({
    learnings,
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...(deps.inspectorFactory !== undefined ? { inspectorFactory: deps.inspectorFactory } : {}),
    ...(deps.fetcher !== undefined ? { fetcher: deps.fetcher } : {}),
  });
}

function parseJsonValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function buildProgram(ctx: CliCtx): Command {
  const { deps } = ctx;
  const program = new Command();
  program.exitOverride().configureOutput({
    writeOut: (text) => deps.print(text.replace(/\n$/, '')),
    writeErr: (text) => deps.printErr(text.replace(/\n$/, '')),
    outputError: () => undefined,
  });

  program
    .name('design-tools')
    .description('Deterministic design, layout, accessibility and route contract auditor')
    .version(VERSION, '-V, --version', 'print the version');

  program
    .command('audit')
    .description('Audit a URL (viewport checks) or local path (static HTML/CSS lint)')
    .argument('<target>', 'target URL or local file/directory path')
    .option('--viewports <list>', 'comma-separated WxH viewports (e.g. 375x812,1280x800)')
    .option('--screenshots <dir>', 'directory to save viewport screenshots')
    .option('--json', 'print EvidenceEnvelope JSON')
    .action(
      async (
        target: string,
        opts: { viewports?: string; screenshots?: string; json?: boolean },
      ) => {
        const viewports =
          opts.viewports !== undefined ? parseViewports(opts.viewports) : DEFAULT_VIEWPORTS;
        const auditor = makeAuditor(deps);
        const result = await auditor.auditTarget(target, {
          viewports,
          ...(opts.screenshots !== undefined ? { screenshotsDir: opts.screenshots } : {}),
        });
        deps.print(
          opts.json === true
            ? JSON.stringify(result.envelope, null, 2)
            : formatEnvelopeHuman(result.envelope),
        );
        ctx.exitCode = result.exitCode;
      },
    );

  program
    .command('viewport')
    .description(
      'Run responsive viewport, overflow, touch target, focus and contrast checks on a URL',
    )
    .argument('<url>', 'target HTTP/HTTPS URL')
    .option(
      '--viewports <list>',
      'comma-separated WxH viewports (default: 375x812,768x1024,1280x800)',
    )
    .option('--screenshots <dir>', 'directory to save viewport screenshots')
    .option('--json', 'print EvidenceEnvelope JSON')
    .action(
      async (url: string, opts: { viewports?: string; screenshots?: string; json?: boolean }) => {
        const viewports =
          opts.viewports !== undefined ? parseViewports(opts.viewports) : DEFAULT_VIEWPORTS;
        const auditor = makeAuditor(deps);
        const result = await auditor.auditViewport(url, {
          viewports,
          ...(opts.screenshots !== undefined ? { screenshotsDir: opts.screenshots } : {}),
        });
        deps.print(
          opts.json === true
            ? JSON.stringify(result.envelope, null, 2)
            : formatEnvelopeHuman(result.envelope),
        );
        ctx.exitCode = result.exitCode;
      },
    );

  program
    .command('routes')
    .description('Validate URL conventions, history push/replace contracts and route reachability')
    .argument('<manifest-or-url>', 'path to JSON/YAML route manifest, or URL')
    .option('--check-links', 'also check <a href> links found in fetched HTML pages')
    .option('--json', 'print EvidenceEnvelope JSON')
    .action(async (manifestOrUrl: string, opts: { checkLinks?: boolean; json?: boolean }) => {
      const auditor = makeAuditor(deps);
      const result = await auditor.auditRoutes(manifestOrUrl, {
        ...(opts.checkLinks === true ? { checkLinks: true } : {}),
      });
      deps.print(
        opts.json === true
          ? JSON.stringify(result.envelope, null, 2)
          : formatEnvelopeHuman(result.envelope),
      );
      ctx.exitCode = result.exitCode;
    });

  program
    .command('contrast')
    .description(
      'Calculate deterministic WCAG 2.1 contrast ratio between foreground and background colours',
    )
    .argument('<fg>', 'foreground CSS colour (hex, rgb/rgba, or named)')
    .argument('<bg>', 'background CSS colour (hex, rgb/rgba, or named)')
    .option('--large', 'evaluate against WCAG large text thresholds (3.0:1 AA, 4.5:1 AAA)')
    .option('--json', 'print EvidenceEnvelope JSON')
    .action((fg: string, bg: string, opts: { large?: boolean; json?: boolean }) => {
      const auditor = makeAuditor(deps);
      const result = auditor.auditContrast(fg, bg, { large: opts.large === true });
      deps.print(
        opts.json === true
          ? JSON.stringify(result.envelope, null, 2)
          : formatEnvelopeHuman(result.envelope),
      );
      ctx.exitCode = result.exitCode;
    });

  const learningsCmd = program
    .command('learnings')
    .description('Inspect and record design-tools learnings');

  learningsCmd
    .command('list')
    .description('List recorded learnings')
    .option('--all', 'include expired and superseded learnings')
    .option('--json', 'print learnings as JSON')
    .action((opts: { all?: boolean; json?: boolean }) => {
      const auditor = makeAuditor(deps);
      const entries = auditor.learnings.list({ includeExpired: opts.all === true });
      deps.print(
        opts.json === true ? JSON.stringify(entries, null, 2) : formatLearningsHuman(entries),
      );
      ctx.exitCode = 0;
    });

  learningsCmd
    .command('add')
    .description('Append a learning entry')
    .requiredOption('--kind <kind>', `learning kind (${LEARNING_KINDS.join(', ')})`)
    .requiredOption('--key <key>', 'learning key')
    .requiredOption('--value <value>', 'learning value (JSON or plain string)')
    .option('--site <site>', 'optional site or host')
    .option('--evidence <text>', 'optional evidence summary')
    .option('--expires <duration>', 'optional expiry (e.g. 24h, 7d, or ISO timestamp)')
    .option('--json', 'print recorded learning as JSON')
    .action(
      (opts: {
        kind: string;
        key: string;
        value: string;
        site?: string;
        evidence?: string;
        expires?: string;
        json?: boolean;
      }) => {
        if (!LEARNING_KINDS.includes(opts.kind as LearningKind)) {
          throw new Error(
            `invalid kind "${opts.kind}": expected one of ${LEARNING_KINDS.join(', ')}`,
          );
        }
        const auditor = makeAuditor(deps);
        const recorded = auditor.learnings.addWithRelativeExpiry({
          kind: opts.kind as LearningKind,
          key: opts.key,
          value: parseJsonValue(opts.value),
          site: opts.site ?? null,
          evidence: opts.evidence ?? null,
          expiresIn: opts.expires ?? null,
        });
        deps.print(
          opts.json === true
            ? JSON.stringify(recorded, null, 2)
            : `Recorded learning [${recorded.kind}] ${recorded.key}`,
        );
        ctx.exitCode = 0;
      },
    );

  return program;
}

export async function run(argv: string[], overrides: Partial<CliDeps> = {}): Promise<number> {
  const deps: CliDeps = { ...defaultDeps(), ...overrides };
  const ctx: CliCtx = { deps, exitCode: 0 };
  try {
    await buildProgram(ctx).parseAsync(argv);
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.exitCode === 0) return 0;
      if (error.code === 'commander.help') return 2;
      deps.printErr(`error: ${error.message.replace(/^error: /, '')}`);
      return 2;
    }
    const message = error instanceof Error ? error.message : String(error);
    deps.printErr(`error: ${message}`);
    return 2;
  }
  return ctx.exitCode;
}

export function isEntryModule(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const selfPath = fileURLToPath(moduleUrl);
  try {
    return realpathSync(entry) === realpathSync(selfPath);
  } catch {
    return selfPath === entry;
  }
}

export async function main(): Promise<void> {
  process.exitCode = await run(process.argv);
}
