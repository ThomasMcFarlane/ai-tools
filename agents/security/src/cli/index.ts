import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError } from 'commander';
import {
  LEARNING_KINDS,
  createExecRunner,
  parseExpiry,
  type ExecRunner,
  type LearningKind,
  type Severity,
} from '@ai-tools/agent-kit';
import { LearningsStore } from '../core/learnings.js';
import { runDepsScan, runDiffScan, runScan, runSecretsScan } from '../core/scanner.js';
import { SEVERITY_ORDER, SecurityError, isSeverity } from '../core/types.js';
import { VERSION } from '../version.js';
import { formatEnvelopeText, formatLearningsText } from './format.js';

export interface CliDeps {
  print: (text: string) => void;
  printErr: (text: string) => void;
  execRunner: ExecRunner;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
  now: () => Date;
}

export interface CliContext {
  deps: CliDeps;
  exitCode: number;
}

export function defaultDeps(): CliDeps {
  return {
    print: (text) => console.log(text),
    printErr: (text) => console.error(text),
    execRunner: createExecRunner(),
    env: process.env,
    cwd: () => process.cwd(),
    now: () => new Date(),
  };
}

function parseFailOn(raw: string | undefined): Severity {
  const value = (raw ?? 'high').toLowerCase();
  if (!isSeverity(value)) {
    throw new SecurityError(
      `invalid --fail-on severity '${raw}': use ${SEVERITY_ORDER.join(', ')}`,
      2,
    );
  }
  return value;
}

function parseJsonOrString(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export function buildProgram(ctx: CliContext): Command {
  const { deps } = ctx;
  const program = new Command();
  program.exitOverride().configureOutput({
    writeOut: (text) => deps.print(text.replace(/\n$/, '')),
    writeErr: (text) => deps.printErr(text.replace(/\n$/, '')),
    outputError: () => undefined,
  });

  program
    .name('security-agent')
    .description(
      'Deterministic security scanner for secrets, static code patterns, diffs and dependencies',
    )
    .version(VERSION, '-V, --version', 'print the version');

  program
    .command('scan')
    .description('scan a path for secrets, static patterns and optionally dependency issues')
    .argument('[path]', 'directory or file to scan', '.')
    .option('--deps', 'also run dependency and lockfile checks', false)
    .option(
      '--fail-on <severity>',
      `minimum severity that fails the scan (${SEVERITY_ORDER.join(', ')})`,
      'high',
    )
    .option('--json', 'print EvidenceEnvelope JSON', false)
    .action(
      async (targetArg: string, flags: { deps?: boolean; failOn?: string; json?: boolean }) => {
        const failOn = parseFailOn(flags.failOn);
        const result = await runScan({
          targetPath: resolve(deps.cwd(), targetArg),
          cwd: deps.cwd(),
          includeDeps: flags.deps === true,
          failOn,
          execRunner: deps.execRunner,
          now: deps.now,
        });
        deps.print(
          flags.json === true
            ? JSON.stringify(result.envelope, null, 2)
            : formatEnvelopeText(result.envelope),
        );
        ctx.exitCode = result.exitCode;
      },
    );

  program
    .command('diff')
    .description('scan only added lines in a git diff for secrets and static patterns')
    .option('--base <ref>', 'base git ref (for example origin/main)')
    .option('--head <ref>', 'head git ref (for example HEAD)')
    .option(
      '--fail-on <severity>',
      `minimum severity that fails the scan (${SEVERITY_ORDER.join(', ')})`,
      'high',
    )
    .option('--json', 'print EvidenceEnvelope JSON', false)
    .action(async (flags: { base?: string; head?: string; failOn?: string; json?: boolean }) => {
      const failOn = parseFailOn(flags.failOn);
      const result = await runDiffScan({
        cwd: deps.cwd(),
        base: flags.base,
        head: flags.head,
        failOn,
        execRunner: deps.execRunner,
        now: deps.now,
      });
      deps.print(
        flags.json === true
          ? JSON.stringify(result.envelope, null, 2)
          : formatEnvelopeText(result.envelope),
      );
      ctx.exitCode = result.exitCode;
    });

  program
    .command('secrets')
    .description('scan a path for leaked secrets and high-entropy credentials')
    .argument('[path]', 'directory or file to scan', '.')
    .option(
      '--fail-on <severity>',
      `minimum severity that fails the scan (${SEVERITY_ORDER.join(', ')})`,
      'high',
    )
    .option('--json', 'print EvidenceEnvelope JSON', false)
    .action((targetArg: string, flags: { failOn?: string; json?: boolean }) => {
      const failOn = parseFailOn(flags.failOn);
      const result = runSecretsScan({
        targetPath: resolve(deps.cwd(), targetArg),
        cwd: deps.cwd(),
        failOn,
        now: deps.now,
      });
      deps.print(
        flags.json === true
          ? JSON.stringify(result.envelope, null, 2)
          : formatEnvelopeText(result.envelope),
      );
      ctx.exitCode = result.exitCode;
    });

  program
    .command('deps')
    .description('check lockfiles and run available dependency audit tools')
    .argument('[path]', 'directory to check', '.')
    .option(
      '--fail-on <severity>',
      `minimum severity that fails the check (${SEVERITY_ORDER.join(', ')})`,
      'high',
    )
    .option('--json', 'print EvidenceEnvelope JSON', false)
    .action(async (targetArg: string, flags: { failOn?: string; json?: boolean }) => {
      const failOn = parseFailOn(flags.failOn);
      const result = await runDepsScan({
        targetPath: resolve(deps.cwd(), targetArg),
        failOn,
        execRunner: deps.execRunner,
        now: deps.now,
      });
      deps.print(
        flags.json === true
          ? JSON.stringify(result.envelope, null, 2)
          : formatEnvelopeText(result.envelope),
      );
      ctx.exitCode = result.exitCode;
    });

  const learnings = program
    .command('learnings')
    .description('list or add security learnings in the local journal');

  learnings
    .command('list')
    .description('list effective learnings')
    .option('--site <id>', 'filter by site or repository scope')
    .option('--state-dir <dir>', 'state directory override')
    .option('--memory-dir <dir>', 'memory directory override')
    .option('--json', 'print JSON', false)
    .action((flags: { site?: string; stateDir?: string; memoryDir?: string; json?: boolean }) => {
      const store = new LearningsStore({
        stateDir: flags.stateDir,
        memoryDir: flags.memoryDir,
        env: deps.env,
        now: deps.now,
      });
      const entries = store.list(flags.site);
      deps.print(
        flags.json === true ? JSON.stringify(entries, null, 2) : formatLearningsText(entries),
      );
    });

  learnings
    .command('add')
    .description('append a learning to the local journal')
    .requiredOption('--kind <kind>', `one of ${LEARNING_KINDS.join(', ')}`)
    .requiredOption('--key <key>', 'learning key, for example secret.allowlist')
    .requiredOption('--value <json>', 'JSON value (plain text is stored as a string)')
    .option('--site <id>', 'site or repository scope')
    .option('--expires <when>', 'relative expiry such as 24h, 7d or an ISO date')
    .option('--evidence <text>', 'short proof')
    .option('--state-dir <dir>', 'state directory override')
    .option('--memory-dir <dir>', 'memory directory override')
    .option('--json', 'print JSON', false)
    .action(
      (flags: {
        kind: string;
        key: string;
        value: string;
        site?: string;
        expires?: string;
        evidence?: string;
        stateDir?: string;
        memoryDir?: string;
        json?: boolean;
      }) => {
        if (!(LEARNING_KINDS as readonly string[]).includes(flags.kind)) {
          throw new SecurityError(
            `unknown kind '${flags.kind}': use ${LEARNING_KINDS.join(', ')}`,
            2,
          );
        }
        const store = new LearningsStore({
          stateDir: flags.stateDir,
          memoryDir: flags.memoryDir,
          env: deps.env,
          now: deps.now,
        });
        const entry = store.add({
          kind: flags.kind as LearningKind,
          site: flags.site ?? null,
          key: flags.key,
          value: parseJsonOrString(flags.value),
          expires: flags.expires === undefined ? null : parseExpiry(flags.expires, deps.now()),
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
  const deps: CliDeps = { ...defaultDeps(), ...overrides };
  const ctx: CliContext = { deps, exitCode: 0 };
  try {
    await buildProgram(ctx).parseAsync(argv);
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.exitCode === 0) return 0;
      if (error.code === 'commander.help') return 2;
      deps.printErr(`error: ${error.message.replace(/^error: /, '')}`);
      return 2;
    }
    if (error instanceof SecurityError) {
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
