import type { Command } from 'commander';
import { DashboardStream, toCiWatchCard } from '../core/dashboard.js';
import {
  DEFAULT_DASHBOARD_HOST,
  DEFAULT_DASHBOARD_PORT,
  DEFAULT_DASHBOARD_TOKEN_ENV,
  startDashboardServer,
} from '../core/dashboard-server.js';
import { resolveEventsUrl } from '../core/events.js';
import type { DashboardScope, DashboardSnapshot } from '../core/types.js';
import { printJson, printTable } from './output.js';

interface DashboardFlags {
  json?: boolean;
  stream?: boolean;
  card?: boolean;
  repo?: string;
  eventsUrl?: string;
  scopeLabel?: string;
}

interface DashboardServeFlags {
  host?: string;
  port?: string;
  tokenEnv?: string;
  corsOrigin?: string;
  repo?: string;
  eventsUrl?: string;
  scopeLabel?: string;
}

function resolveScope(scopeLabel: string | undefined): DashboardScope {
  if (scopeLabel !== undefined && scopeLabel.length > 0) {
    return { kind: 'local', label: scopeLabel };
  }
  return { kind: 'local' };
}

function printSnapshotHuman(snapshot: DashboardSnapshot): void {
  if (snapshot.rows.length === 0) {
    console.log('No watched targets.');
    return;
  }
  const rows: string[][] = [['target', 'saved', 'lifecycle', 'checks', 'review', 'merge', 'wait']];
  for (const row of snapshot.rows) {
    const label = `${row.target.repo} ${row.target.kind}:${row.target.ref}`;
    const c = row.github.checks.counts;
    const checksText =
      row.github.checks.state === 'unverified'
        ? 'unverified'
        : row.github.checks.state === 'none'
          ? 'none'
          : [
              c.failed > 0 ? `${c.failed} failed` : '',
              c.pending > 0 ? `${c.pending} pending` : '',
              c.passed > 0 ? `${c.passed} passed` : '',
              c.skipped > 0 ? `${c.skipped} skipped` : '',
              c.neutral > 0 ? `${c.neutral} neutral` : '',
            ]
              .filter((part) => part.length > 0)
              .join(', ');
    rows.push([
      label,
      row.target.saved ? 'yes' : 'no',
      row.github.lifecycle,
      checksText,
      row.github.reviewDecision ?? '-',
      row.github.mergeState,
      row.wait.activeCount > 0 ? `${row.wait.phase} (${row.wait.activeCount})` : row.wait.phase,
    ]);
  }
  printTable(rows);
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_DASHBOARD_PORT;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid port "${raw}": expected an integer between 0 and 65535`);
  }
  return parsed;
}

async function waitForShutdownSignal(): Promise<void> {
  await new Promise<void>((resolve) => {
    const done = (): void => {
      process.removeListener('SIGINT', done);
      process.removeListener('SIGTERM', done);
      resolve();
    };
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
}

async function dashboardAction(flags: DashboardFlags): Promise<void> {
  const eventsUrl = resolveEventsUrl(flags.eventsUrl);
  const stream = new DashboardStream({
    eventsUrl,
    repo: flags.repo,
    scope: resolveScope(flags.scopeLabel),
  });

  if (flags.stream) {
    let initialWritten = false;
    const pending: string[] = [];
    const unsubscribe = stream.subscribe((message) => {
      const line = `${JSON.stringify(message)}\n`;
      if (!initialWritten) {
        pending.push(line);
        return;
      }
      process.stdout.write(line);
    });
    const initial = await stream.start();
    process.stdout.write(`${JSON.stringify(initial)}\n`);
    initialWritten = true;
    for (const line of pending) {
      process.stdout.write(line);
    }
    pending.length = 0;
    await waitForShutdownSignal();
    unsubscribe();
    await stream.stop();
    return;
  }

  const snapshot = await stream.readOnce();
  if (flags.card) {
    printJson(toCiWatchCard(snapshot));
    return;
  }
  if (flags.json) {
    printJson(snapshot);
    return;
  }
  printSnapshotHuman(snapshot);
}

async function dashboardServeAction(flags: DashboardServeFlags): Promise<void> {
  const host = flags.host ?? DEFAULT_DASHBOARD_HOST;
  const port = parsePort(flags.port);
  const explicitTokenEnv = flags.tokenEnv;
  const tokenEnv = explicitTokenEnv ?? DEFAULT_DASHBOARD_TOKEN_ENV;
  const rawToken = process.env[tokenEnv];
  if (explicitTokenEnv !== undefined && (rawToken === undefined || rawToken.trim().length === 0)) {
    process.stderr.write(
      `error: environment variable "${explicitTokenEnv}" specified by --token-env is unset or empty\n`,
    );
    process.exitCode = 2;
    return;
  }
  const authToken = rawToken !== undefined && rawToken.trim().length > 0 ? rawToken : undefined;
  const eventsUrl = resolveEventsUrl(flags.eventsUrl);

  const stream = new DashboardStream({
    eventsUrl,
    repo: flags.repo,
    scope: resolveScope(flags.scopeLabel),
  });

  const running = await startDashboardServer(stream, {
    host,
    port,
    authToken,
    corsOrigin: flags.corsOrigin,
  });

  process.stderr.write(`gh-watcher dashboard SSE server listening on ${running.url}\n`);
  await waitForShutdownSignal();
  await running.close();
}

export function registerDashboardCommands(program: Command): void {
  const dashboard = program
    .command('dashboard')
    .description('Read-only live dashboard stream of watched targets, PR status, checks, and waits')
    .option('--json', 'emit a one-shot snapshot as JSON', false)
    .option('--stream', 'stream NDJSON snapshot and delta messages until SIGINT/SIGTERM', false)
    .option('--card', 'emit a t3.card.v1 (ci_watch) JSON snapshot', false)
    .option('--repo <owner/name>', 'filter to a single repository in OWNER/NAME form')
    .option('--events-url <url>', 'relay base URL (defaults to GH_WATCHER_EVENTS_URL)')
    .option('--scope-label <label>', 'optional human label for the local stream scope')
    .action(async (opts) => {
      await dashboardAction(opts as DashboardFlags);
    });

  dashboard
    .command('serve')
    .description('Run a read-only SSE HTTP server exposing the live dashboard stream')
    .option('--host <host>', 'bind host (non-loopback requires auth token)', DEFAULT_DASHBOARD_HOST)
    .option('--port <port>', 'bind port', String(DEFAULT_DASHBOARD_PORT))
    .option(
      '--token-env <name>',
      `environment variable holding an optional Bearer auth token (defaults to ${DEFAULT_DASHBOARD_TOKEN_ENV})`,
    )
    .option('--cors-origin <origin>', 'exact allowed CORS origin (never "*" with auth)')
    .option('--repo <owner/name>', 'filter to a single repository in OWNER/NAME form')
    .option('--events-url <url>', 'relay base URL (defaults to GH_WATCHER_EVENTS_URL)')
    .option('--scope-label <label>', 'optional human label for the local stream scope')
    .action(async (opts) => {
      await dashboardServeAction(opts as DashboardServeFlags);
    });
}
