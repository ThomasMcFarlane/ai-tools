import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError } from 'commander';
import {
  LEARNING_KINDS,
  parseExpiry,
  type EvidenceEnvelope,
  type LearningKind,
} from '@ai-tools/agent-kit';
import {
  evidenceExitCode,
  LearningsStore,
  runDnsAudit,
  runFullAudit,
  runRedirectsAudit,
  runSeoAudit,
  runTlsAudit,
  type WebmasterAuditOptions,
} from '../core/auditor.js';
import { WebmasterError } from '../core/types.js';
import { VERSION } from '../version.js';
import { formatEnvelope, formatLearnings } from './format.js';

export interface CliDeps extends WebmasterAuditOptions {
  print: (text: string) => void;
  printErr: (text: string) => void;
}

interface CliCtx {
  deps: CliDeps;
  exitCode: number;
}

export function defaultCliDeps(): CliDeps {
  return {
    now: () => new Date(),
    env: process.env,
    print: (text) => console.log(text),
    printErr: (text) => console.error(text),
  };
}

function parsePositiveInt(raw: string, flagName: string): number {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1) {
    throw new WebmasterError(`invalid ${flagName} '${raw}': must be a positive integer`);
  }
  return num;
}

function parseLearningValue(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function emitEnvelope(ctx: CliCtx, envelope: EvidenceEnvelope, asJson: boolean): void {
  ctx.deps.print(asJson ? JSON.stringify(envelope, null, 2) : formatEnvelope(envelope));
  ctx.exitCode = evidenceExitCode(envelope);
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
    .name('webmaster')
    .description('Audit website DNS, TLS, redirect chains, security headers and SEO crawlability')
    .version(VERSION, '-V, --version', 'print the version');

  program
    .command('audit')
    .description('run full DNS, TLS, redirect and SEO audit against a URL')
    .argument('<url>', 'target URL to audit')
    .option('--min-days <n>', 'minimum acceptable TLS certificate days remaining', '7')
    .option('--max-hops <n>', 'maximum redirect hops to follow', '10')
    .option('--json', 'print JSON evidence envelope')
    .action(async (url: string, flags: { minDays: string; maxHops: string; json?: boolean }) => {
      const minDays = parsePositiveInt(flags.minDays, '--min-days');
      const maxHops = parsePositiveInt(flags.maxHops, '--max-hops');
      const envelope = await runFullAudit(url, { ...deps, minDays, maxHops });
      emitEnvelope(ctx, envelope, flags.json === true);
    });

  program
    .command('dns')
    .description('check DNS A/AAAA/CNAME, MX, SPF, DMARC and CAA records')
    .argument('<domain>', 'domain name or URL to inspect')
    .option('--json', 'print JSON evidence envelope')
    .action(async (domain: string, flags: { json?: boolean }) => {
      const envelope = await runDnsAudit(domain, deps);
      emitEnvelope(ctx, envelope, flags.json === true);
    });

  program
    .command('tls')
    .description('check TLS certificate expiry, hostname match, protocol and security headers')
    .argument('<url>', 'HTTPS URL to inspect')
    .option('--min-days <n>', 'minimum acceptable certificate days remaining', '7')
    .option('--json', 'print JSON evidence envelope')
    .action(async (url: string, flags: { minDays: string; json?: boolean }) => {
      const minDays = parsePositiveInt(flags.minDays, '--min-days');
      const envelope = await runTlsAudit(url, { ...deps, minDays });
      emitEnvelope(ctx, envelope, flags.json === true);
    });

  program
    .command('redirects')
    .description('follow redirect chains and check HTTP->HTTPS upgrade and apex/www consistency')
    .argument('<url>', 'starting URL to trace')
    .option('--max-hops <n>', 'maximum redirect hops to follow', '10')
    .option('--json', 'print JSON evidence envelope')
    .action(async (url: string, flags: { maxHops: string; json?: boolean }) => {
      const maxHops = parsePositiveInt(flags.maxHops, '--max-hops');
      const envelope = await runRedirectsAudit(url, { ...deps, maxHops });
      emitEnvelope(ctx, envelope, flags.json === true);
    });

  program
    .command('seo')
    .description('audit HTML metadata, Open Graph, JSON-LD, robots.txt and sitemap.xml')
    .argument('<url-or-file>', 'target URL or local HTML file path')
    .option('--json', 'print JSON evidence envelope')
    .action(async (urlOrFile: string, flags: { json?: boolean }) => {
      const envelope = await runSeoAudit(urlOrFile, deps);
      emitEnvelope(ctx, envelope, flags.json === true);
    });

  const learnings = program.command('learnings').description('list and record webmaster learnings');

  learnings
    .command('list')
    .description('list effective learnings')
    .option('--site <domain>', 'filter by site or domain')
    .option('--memory-dir <dir>', 'memory directory')
    .option('--json', 'print JSON')
    .action((flags: { site?: string; memoryDir?: string; json?: boolean }) => {
      const store = new LearningsStore({
        env: deps.env,
        now: deps.now,
        stateDir: deps.stateDir,
        memoryDir: flags.memoryDir ?? deps.memoryDir,
      });
      const entries = store.list({ site: flags.site });
      deps.print(flags.json === true ? JSON.stringify(entries, null, 2) : formatLearnings(entries));
    });

  learnings
    .command('add')
    .description('append a learning to the local journal')
    .requiredOption('--kind <kind>', `one of ${LEARNING_KINDS.join(', ')}`)
    .requiredOption('--key <key>', 'learning key, for example tls.cdn-header')
    .requiredOption('--value <value>', 'JSON value (plain text is stored as a string)')
    .option('--site <domain>', 'site or domain the learning applies to')
    .option('--expires <when>', 'expiry duration (24h, 7d) or ISO date')
    .option('--evidence <text>', 'short proof or reference')
    .option('--memory-dir <dir>', 'memory directory')
    .option('--json', 'print JSON')
    .action(
      (flags: {
        kind: string;
        key: string;
        value: string;
        site?: string;
        expires?: string;
        evidence?: string;
        memoryDir?: string;
        json?: boolean;
      }) => {
        if (!(LEARNING_KINDS as readonly string[]).includes(flags.kind)) {
          throw new WebmasterError(
            `unknown kind '${flags.kind}': use ${LEARNING_KINDS.join(', ')}`,
          );
        }
        const now = (deps.now ?? (() => new Date()))();
        const store = new LearningsStore({
          env: deps.env,
          now: () => now,
          stateDir: deps.stateDir,
          memoryDir: flags.memoryDir ?? deps.memoryDir,
        });
        const entry = store.add({
          kind: flags.kind as LearningKind,
          site: flags.site ?? null,
          key: flags.key,
          value: parseLearningValue(flags.value),
          expires: flags.expires === undefined ? null : parseExpiry(flags.expires, now),
          evidence: flags.evidence ?? null,
        });
        deps.print(
          flags.json === true
            ? JSON.stringify(entry, null, 2)
            : `recorded ${entry.kind} ${entry.key}`,
        );
      },
    );

  return program;
}

export async function run(argv: string[], overrides: Partial<CliDeps> = {}): Promise<number> {
  const deps: CliDeps = { ...defaultCliDeps(), ...overrides };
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
    if (error instanceof WebmasterError) {
      deps.printErr(`error: ${error.message}`);
      return error.exitCode;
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
