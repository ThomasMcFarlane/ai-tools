import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError } from 'commander';
import {
  LEARNING_KINDS,
  type EvidenceEnvelope,
  type ExecRunner,
  type LearningKind,
} from '@ai-tools/agent-kit';
import { LearningsStore } from '../core/learnings.js';
import { runLint, runSelect, runSummary } from '../core/runner.js';
import type { SelectResult } from '../core/select.js';
import type { RepoWorkflowSummary } from '../core/summary.js';
import { CicdError } from '../core/types.js';
import { VERSION } from '../version.js';

export interface CliDeps {
  print: (text: string) => void;
  printErr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
  home?: string;
  now: () => Date;
  execRunner?: ExecRunner;
}

export function defaultDeps(): CliDeps {
  return {
    print: (text) => console.log(text),
    printErr: (text) => console.error(text),
    env: process.env,
    cwd: () => process.cwd(),
    now: () => new Date(),
  };
}

interface CliContext {
  deps: CliDeps;
  exitCode: number;
}

function parseJsonOrString(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function formatLintHuman(envelope: EvidenceEnvelope): string {
  const lines: string[] = [`[${envelope.status.toUpperCase()}] ${envelope.summary}`];
  for (const finding of envelope.findings) {
    const loc = finding.location?.path
      ? `${finding.location.path}${finding.location.line !== undefined ? `:${finding.location.line}` : ''}`
      : '';
    lines.push(
      `  - (${finding.severity}) ${finding.ruleId}${loc !== '' ? ` [${loc}]` : ''}: ${finding.message}`,
    );
  }
  return lines.join('\n');
}

function formatSelectHuman(envelope: EvidenceEnvelope, data?: SelectResult): string {
  const lines: string[] = [`[${envelope.status.toUpperCase()}] ${envelope.summary}`];
  if (data !== undefined) {
    lines.push(`  mode: ${data.mode}`);
    if (data.fullRebuildReasons.length > 0) {
      lines.push(`  full-rebuild triggers: ${data.fullRebuildReasons.join(', ')}`);
    }
    if (data.selectedTargets.length > 0) {
      lines.push('  targets:');
      for (const target of data.selectedTargets) {
        const files = target.matchedFiles.length > 0 ? ` (${target.matchedFiles.join(', ')})` : '';
        lines.push(`    - ${target.name}${files}`);
      }
    }
  }
  return lines.join('\n');
}

function formatSummaryHuman(envelope: EvidenceEnvelope, data?: RepoWorkflowSummary): string {
  const lines: string[] = [`[${envelope.status.toUpperCase()}] ${envelope.summary}`];
  if (data !== undefined) {
    for (const wf of data.workflows) {
      lines.push(
        `  - ${wf.file} (${wf.name}): triggers=[${wf.triggers.join(', ')}] jobs=${wf.totalJobs} matrixJobs=${wf.totalMatrixJobs}`,
      );
    }
  }
  return lines.join('\n');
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
    .name('cicd-agent')
    .description('CI/CD workflow policy linter, diff-based target selector and summary agent')
    .version(VERSION, '-V, --version', 'print the version');

  program
    .command('lint')
    .description('lint GitHub Actions workflows against CI hygiene policies')
    .argument('[repoPath]', 'repository path (defaults to current working directory)')
    .option('--no-cron', 'disallow schedule/cron triggers in workflows')
    .option('--no-dependabot', 'disallow .github/dependabot.yml')
    .option('--require-pin-sha', 'require third-party actions to be pinned to full commit SHAs')
    .option('--json', 'print validated EvidenceEnvelope JSON')
    .action(
      (
        repoPath: string | undefined,
        flags: { cron?: boolean; dependabot?: boolean; requirePinSha?: boolean; json?: boolean },
      ) => {
        const target = repoPath ?? deps.cwd();
        const result = runLint(
          target,
          {
            noCron: flags.cron === false,
            noDependabot: flags.dependabot === false,
            requirePinSha: flags.requirePinSha === true,
          },
          { now: deps.now },
        );
        ctx.exitCode = result.exitCode;
        deps.print(
          flags.json === true
            ? JSON.stringify(result.envelope, null, 2)
            : formatLintHuman(result.envelope),
        );
      },
    );

  program
    .command('select')
    .description('select affected workspaces or targets from changed files or git diff')
    .argument('[repoPath]', 'repository path (defaults to current working directory)')
    .option('--base <ref>', 'base git ref for diff', 'origin/main')
    .option('--head <ref>', 'head git ref for diff', 'HEAD')
    .option('--files <csv>', 'comma-separated list of changed file paths (skips git diff)')
    .option('--json', 'print validated EvidenceEnvelope JSON')
    .action(
      async (
        repoPath: string | undefined,
        flags: { base?: string; head?: string; files?: string; json?: boolean },
      ) => {
        const target = repoPath ?? deps.cwd();
        const parsedFiles =
          flags.files !== undefined
            ? flags.files
                .split(',')
                .map((item) => item.trim())
                .filter((item) => item !== '')
            : undefined;
        const result = await runSelect(
          target,
          {
            ...(flags.base !== undefined ? { base: flags.base } : {}),
            ...(flags.head !== undefined ? { head: flags.head } : {}),
            ...(parsedFiles !== undefined ? { files: parsedFiles } : {}),
          },
          { now: deps.now, execRunner: deps.execRunner },
        );
        ctx.exitCode = result.exitCode;
        deps.print(
          flags.json === true
            ? JSON.stringify(result.envelope, null, 2)
            : formatSelectHuman(result.envelope, result.data),
        );
      },
    );

  program
    .command('summary')
    .description('summarise GitHub Actions workflows, triggers, jobs, runners and matrix size')
    .argument('[repoPath]', 'repository path (defaults to current working directory)')
    .option('--json', 'print validated EvidenceEnvelope JSON')
    .action((repoPath: string | undefined, flags: { json?: boolean }) => {
      const target = repoPath ?? deps.cwd();
      const result = runSummary(target, { now: deps.now });
      ctx.exitCode = result.exitCode;
      deps.print(
        flags.json === true
          ? JSON.stringify(result.envelope, null, 2)
          : formatSummaryHuman(result.envelope, result.data),
      );
    });

  const learnings = program
    .command('learnings')
    .description('list or record CI/CD agent learnings');

  learnings
    .command('list')
    .description('list effective learnings')
    .option('--kind <kind>', `filter by kind (${LEARNING_KINDS.join(', ')})`)
    .option('--site <site>', 'filter by site or repository identifier')
    .option('--memory-dir <dir>', 'override durable memory directory')
    .option('--state-dir <dir>', 'override local state directory')
    .option('--json', 'print JSON')
    .action(
      (flags: {
        kind?: string;
        site?: string;
        memoryDir?: string;
        stateDir?: string;
        json?: boolean;
      }) => {
        if (
          flags.kind !== undefined &&
          !(LEARNING_KINDS as readonly string[]).includes(flags.kind)
        ) {
          throw new CicdError(`unknown kind '${flags.kind}': use ${LEARNING_KINDS.join(', ')}`, 2);
        }
        const store = new LearningsStore({
          env: deps.env,
          ...(deps.home !== undefined ? { home: deps.home } : {}),
          ...(flags.memoryDir !== undefined ? { memoryDir: flags.memoryDir } : {}),
          ...(flags.stateDir !== undefined ? { stateDir: flags.stateDir } : {}),
          now: deps.now,
        });
        const entries = store.list({
          ...(flags.kind !== undefined ? { kind: flags.kind as LearningKind } : {}),
          ...(flags.site !== undefined ? { site: flags.site } : {}),
        });
        if (flags.json === true) {
          deps.print(JSON.stringify(entries, null, 2));
          return;
        }
        if (entries.length === 0) {
          deps.print('no learnings');
          return;
        }
        for (const entry of entries) {
          deps.print(
            `${entry.kind} ${entry.site ?? '-'} ${entry.key}=${JSON.stringify(entry.value)}`,
          );
        }
      },
    );

  learnings
    .command('add')
    .description('append a learning to the local journal')
    .requiredOption('--kind <kind>', `one of ${LEARNING_KINDS.join(', ')}`)
    .requiredOption('--key <key>', 'learning key, for example runner.timeout')
    .requiredOption('--value <value>', 'JSON value (plain text is stored as a string)')
    .option('--site <site>', 'repository or workflow identifier')
    .option('--expires <when>', 'relative duration (24h, 7d) or ISO date')
    .option('--evidence <text>', 'short evidence note')
    .option('--memory-dir <dir>', 'override durable memory directory')
    .option('--state-dir <dir>', 'override local state directory')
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
        stateDir?: string;
        json?: boolean;
      }) => {
        if (!(LEARNING_KINDS as readonly string[]).includes(flags.kind)) {
          throw new CicdError(`unknown kind '${flags.kind}': use ${LEARNING_KINDS.join(', ')}`, 2);
        }
        const store = new LearningsStore({
          env: deps.env,
          ...(deps.home !== undefined ? { home: deps.home } : {}),
          ...(flags.memoryDir !== undefined ? { memoryDir: flags.memoryDir } : {}),
          ...(flags.stateDir !== undefined ? { stateDir: flags.stateDir } : {}),
          now: deps.now,
        });
        const entry = store.add({
          kind: flags.kind as LearningKind,
          key: flags.key,
          value: parseJsonOrString(flags.value),
          site: flags.site ?? null,
          expires: flags.expires ?? null,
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
    if (error instanceof CicdError) {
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
