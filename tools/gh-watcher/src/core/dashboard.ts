import { createHash, randomUUID } from 'node:crypto';
import { watch as fsWatch, type FSWatcher } from 'node:fs';
import {
  isAbortError,
  jobsByRun,
  RelayNotConfiguredError,
  RelaySession,
  snapshotToReport,
  type PrStatusResponse,
  type RelayMeta,
  type StatusResponse,
} from './relay.js';
import { loadState, stateDir as defaultStateDir } from './store.js';
import {
  targetKey,
  type CiWatchCard,
  type CiWatchCardSummary,
  type DashboardCheckCounts,
  type DashboardCheckItem,
  type DashboardCheckItemState,
  type DashboardCheckJob,
  type DashboardChecks,
  type DashboardChecksState,
  type DashboardCheckStep,
  type DashboardDelta,
  type DashboardMergeState,
  type DashboardMessage,
  type DashboardPrInfo,
  type DashboardPrLifecycle,
  type DashboardReview,
  type DashboardReviewDecision,
  type DashboardRow,
  type DashboardScope,
  type DashboardSnapshot,
  type DashboardWaitPhase,
  type ExternalCheck,
  type GhJobInfo,
  type GhRunInfo,
  type GhWatcherState,
  type SourceHealth,
  type WaitView,
  type WatchTarget,
} from './types.js';
import {
  readWaits as defaultReadWaits,
  toPublicWait,
  waitsDir as defaultWaitsDir,
  type ClassifiedWait,
} from './wait-registry.js';

export const DASHBOARD_SCHEMA_VERSION = 1 as const;
export const DASHBOARD_LONG_POLL_SECONDS = 25;
export const DASHBOARD_RECONCILE_INTERVAL_MS = 10_000;
export const DASHBOARD_DEBOUNCE_MS = 50;
export const DASHBOARD_DEBOUNCE_MAX_WAIT_MS = 250;
export const DASHBOARD_PROBE_TIMEOUT_MS = 5_000;
const LOOP_RETRY_BASE_MS = 1_000;
const LOOP_RETRY_MAX_MS = 30_000;

export interface DashboardRelayClient {
  status(
    target: WatchTarget,
    repo: string,
    after: number,
    waitSeconds: number,
    jobs: boolean,
  ): Promise<StatusResponse>;
  prStatus(
    repo: string,
    pr: { number: number } | { branch: string },
    after: number,
    waitSeconds: number,
    since?: string,
  ): Promise<PrStatusResponse>;
}

export interface DirectoryWatcherHandle {
  close(): void;
}

export type DirectoryWatchFn = (dir: string, onEvent: () => void) => DirectoryWatcherHandle;

export interface DashboardStreamOptions {
  eventsUrl?: string;
  repo?: string;
  scope?: DashboardScope;
  stateDir?: string;
  waitsDir?: string;
  now?: () => number;
  generation?: string;
  reconcileIntervalMs?: number;
  debounceMs?: number;
  debounceMaxWaitMs?: number;
  waitSeconds?: number;
  probeTimeoutMs?: number;
  loadState?: () => Promise<GhWatcherState>;
  readWaits?: (dir: string) => Promise<ClassifiedWait[]>;
  watchDir?: DirectoryWatchFn;
  createRelay?: (config: {
    baseUrl: string | undefined;
    signal: AbortSignal;
    deadline?: number;
    onError?: (error: unknown) => void;
  }) => DashboardRelayClient;
}

export function sanitizeExternalUrl(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.length === 0) {
    return undefined;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') {
      return undefined;
    }
    if (parsed.hostname.toLowerCase() !== 'github.com') {
      return undefined;
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidWatchTarget(value: unknown): value is WatchTarget {
  if (!isPlainObject(value)) {
    return false;
  }
  switch (value['kind']) {
    case 'pr':
      return typeof value['number'] === 'number' && Number.isFinite(value['number']);
    case 'branch':
      return typeof value['branch'] === 'string' && value['branch'].length > 0;
    case 'commit':
      return typeof value['sha'] === 'string' && value['sha'].length > 0;
    case 'run':
      return typeof value['runId'] === 'number' && Number.isFinite(value['runId']);
    default:
      return false;
  }
}

function isValidWatchSpec(value: unknown): boolean {
  if (!isPlainObject(value)) {
    return false;
  }
  return (
    typeof value['repo'] === 'string' &&
    value['repo'].length > 0 &&
    typeof value['name'] === 'string' &&
    value['name'].length > 0 &&
    isValidWatchTarget(value['target'])
  );
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function makeRowKey(repo: string, target: WatchTarget): string {
  return `${repo}#${targetKey(target)}`;
}

function targetRef(target: WatchTarget): string {
  switch (target.kind) {
    case 'pr':
      return String(target.number);
    case 'branch':
      return target.branch;
    case 'commit':
      return target.sha;
    case 'run':
      return String(target.runId);
  }
}

function normalizeReviewDecision(raw: string | null | undefined): DashboardReviewDecision {
  if (raw === null || raw === undefined) {
    return null;
  }
  const upper = raw.toUpperCase();
  if (upper === 'APPROVED') {
    return 'approved';
  }
  if (upper === 'CHANGES_REQUESTED') {
    return 'changes_requested';
  }
  if (upper === 'REVIEW_REQUIRED') {
    return 'review_required';
  }
  return null;
}

function normalizeReviewState(raw: string | undefined): DashboardReview['state'] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const upper = raw.toUpperCase();
  if (upper === 'APPROVED') {
    return 'approved';
  }
  if (upper === 'CHANGES_REQUESTED') {
    return 'changes_requested';
  }
  if (upper === 'COMMENTED') {
    return 'commented';
  }
  if (upper === 'DISMISSED') {
    return 'dismissed';
  }
  return undefined;
}

function computeLifecycle(pr: PrStatusResponse | undefined): DashboardPrLifecycle {
  if (pr === undefined || pr.state === 'none' || pr.pr === undefined) {
    return 'none';
  }
  if (pr.state === 'merged') {
    return 'merged';
  }
  if (pr.state === 'closed') {
    return 'closed';
  }
  return pr.draft ? 'draft' : 'open';
}

function computeMergeState(pr: PrStatusResponse | undefined): DashboardMergeState {
  if (pr === undefined || pr.state === 'none' || pr.pr === undefined) {
    return 'unknown';
  }
  if (pr.state === 'merged') {
    return 'merged';
  }
  if (pr.state === 'closed') {
    return 'unknown';
  }
  const mergeable = pr.mergeable?.toUpperCase();
  const status = pr.merge_state_status?.toUpperCase();
  if (mergeable === 'CONFLICTING' || status === 'DIRTY') {
    return 'conflicting';
  }
  if (status === 'BLOCKED' || status === 'BEHIND' || status === 'UNSTABLE') {
    return 'blocked';
  }
  if (
    mergeable === 'MERGEABLE' &&
    (status === undefined || status === 'CLEAN' || status === 'HAS_HOOKS')
  ) {
    return 'mergeable';
  }
  return 'unknown';
}

function classifyCheckItemState(
  status: string,
  conclusion: string | null,
): DashboardCheckItemState {
  if (status !== 'completed') {
    return 'pending';
  }
  if (conclusion === null) {
    return 'pending';
  }
  if (conclusion === 'success') {
    return 'passed';
  }
  if (conclusion === 'skipped') {
    return 'skipped';
  }
  if (conclusion === 'neutral') {
    return 'neutral';
  }
  return 'failed';
}

function classifyExternalCheckItemState(check: ExternalCheck): DashboardCheckItemState {
  if (check.status === 'pending') {
    return 'pending';
  }
  if (check.status === 'success') {
    if (check.conclusion === 'skipped') {
      return 'skipped';
    }
    if (check.conclusion === 'neutral') {
      return 'neutral';
    }
    return 'passed';
  }
  return 'failed';
}

function mapJobs(jobs: GhJobInfo[] | undefined): DashboardCheckJob[] | undefined {
  if (!Array.isArray(jobs) || jobs.length === 0) {
    return undefined;
  }
  const result: DashboardCheckJob[] = [];
  for (let idx = 0; idx < jobs.length; idx += 1) {
    const job = jobs[idx];
    if (!isPlainObject(job) || typeof job.name !== 'string') {
      continue;
    }
    const status = typeof job.status === 'string' ? job.status : 'completed';
    const conclusion = typeof job.conclusion === 'string' ? job.conclusion : null;
    const state = classifyCheckItemState(status, conclusion);
    const url = typeof job.url === 'string' ? sanitizeExternalUrl(job.url) : undefined;
    const steps: DashboardCheckStep[] = [];
    if (Array.isArray(job.steps)) {
      for (const step of job.steps) {
        if (!isPlainObject(step) || typeof step.name !== 'string') {
          continue;
        }
        steps.push({
          name: step.name,
          state: classifyCheckItemState(
            typeof step.status === 'string' ? step.status : 'completed',
            typeof step.conclusion === 'string' ? step.conclusion : null,
          ),
        });
      }
    }
    const item: DashboardCheckJob = {
      id: `${idx}:${job.name}`,
      name: job.name,
      state,
    };
    if (conclusion !== null) {
      item.conclusion = conclusion;
    }
    if (url !== undefined) {
      item.url = url;
    }
    if (steps.length > 0) {
      item.steps = steps;
    }
    result.push(item);
  }
  return result.length > 0 ? result : undefined;
}

function emptyCounts(): DashboardCheckCounts {
  return { failed: 0, pending: 0, passed: 0, skipped: 0, neutral: 0 };
}

function severityRank(state: DashboardCheckItemState): number {
  switch (state) {
    case 'failed':
      return 0;
    case 'pending':
      return 1;
    case 'passed':
      return 2;
    case 'skipped':
      return 3;
    case 'neutral':
      return 4;
  }
}

function aggregateChecksState(counts: DashboardCheckCounts, total: number): DashboardChecksState {
  if (total === 0) {
    return 'none';
  }
  if (counts.failed > 0) {
    return 'failing';
  }
  if (counts.pending > 0) {
    return 'pending';
  }
  return 'passing';
}

function buildPrInfo(pr: PrStatusResponse | undefined): DashboardPrInfo | null {
  if (pr === undefined || !isPlainObject(pr) || pr.state === 'none' || pr.pr === undefined) {
    return null;
  }
  const reviews: DashboardReview[] = [];
  if (Array.isArray(pr.reviews)) {
    for (const raw of pr.reviews) {
      if (!isPlainObject(raw)) {
        continue;
      }
      const state = normalizeReviewState(typeof raw.state === 'string' ? raw.state : undefined);
      if (state === undefined) {
        continue;
      }
      const review: DashboardReview = {
        author: typeof raw.author === 'string' ? raw.author : '',
        state,
      };
      if (typeof raw.at === 'string' && raw.at.length > 0) {
        review.submittedAt = raw.at;
      }
      const url = typeof raw.url === 'string' ? sanitizeExternalUrl(raw.url) : undefined;
      if (url !== undefined) {
        review.url = url;
      }
      reviews.push(review);
    }
  }
  const info: DashboardPrInfo = {
    number: pr.pr,
    reviewDecision: normalizeReviewDecision(
      typeof pr.review_decision === 'string' ? pr.review_decision : null,
    ),
    reviews,
  };
  if (typeof pr.title === 'string' && pr.title.length > 0) {
    info.title = pr.title;
  }
  const url = typeof pr.url === 'string' ? sanitizeExternalUrl(pr.url) : undefined;
  if (url !== undefined) {
    info.url = url;
  }
  if (typeof pr.head_ref === 'string' && pr.head_ref.length > 0) {
    info.headRef = pr.head_ref;
  }
  if (typeof pr.head_sha === 'string' && pr.head_sha.length > 0) {
    info.headSha = pr.head_sha;
  }
  if (pr.truncated === true) {
    info.reviewsTruncated = true;
  }
  if (pr.state === 'merged' && typeof pr.merged_at === 'string' && pr.merged_at.length > 0) {
    const merged: NonNullable<DashboardPrInfo['merged']> = { at: pr.merged_at };
    if (typeof pr.merge_commit_sha === 'string' && pr.merge_commit_sha.length > 0) {
      merged.sha = pr.merge_commit_sha;
    }
    if (typeof pr.merged_by === 'string' && pr.merged_by.length > 0) {
      merged.by = pr.merged_by;
    }
    info.merged = merged;
  }
  return info;
}

function buildChecks(
  repo: string,
  target: WatchTarget,
  pr: PrStatusResponse | undefined,
  status: StatusResponse | undefined,
  now: () => number,
): DashboardChecks {
  const prHeadSha =
    pr !== undefined &&
    pr.state !== 'none' &&
    typeof pr.head_sha === 'string' &&
    pr.head_sha.length > 0
      ? pr.head_sha.toLowerCase()
      : undefined;
  if (status === undefined) {
    if (prHeadSha !== undefined) {
      return {
        state: 'unverified',
        counts: emptyCounts(),
        items: [],
      };
    }
    return {
      state: 'none',
      counts: emptyCounts(),
      items: [],
    };
  }

  const statusSha =
    typeof status.sha === 'string' && status.sha.length > 0 ? status.sha.toLowerCase() : undefined;
  if (prHeadSha !== undefined && statusSha !== prHeadSha) {
    return {
      state: 'unverified',
      counts: emptyCounts(),
      items: [],
    };
  }

  const report = snapshotToReport(repo, target, status, () => new Date(now()));
  const jobMap = jobsByRun(status);
  const items: DashboardCheckItem[] = [];

  for (const run of report.runs) {
    const runItem = toWorkflowCheckItem(run, jobMap.get(run.databaseId));
    items.push(runItem);
  }
  for (const check of report.checks) {
    items.push(toExternalCheckItem(check));
  }

  items.sort((left, right) => {
    const rankDiff = severityRank(left.state) - severityRank(right.state);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    return left.name.localeCompare(right.name);
  });

  const counts = emptyCounts();
  for (const item of items) {
    counts[item.state] += 1;
  }

  const checks: DashboardChecks = {
    state: aggregateChecksState(counts, items.length),
    counts,
    items,
  };
  const verified = status.sha ?? pr?.head_sha;
  if (verified !== undefined && verified.length > 0) {
    checks.verifiedSha = verified;
  }
  return checks;
}

function toWorkflowCheckItem(run: GhRunInfo, jobs: GhJobInfo[] | undefined): DashboardCheckItem {
  const state = classifyCheckItemState(run.status, run.conclusion);
  const item: DashboardCheckItem = {
    id: `run:${run.databaseId}`,
    kind: 'workflow',
    name: run.workflowName,
    state,
  };
  if (run.conclusion !== null) {
    item.conclusion = run.conclusion;
  }
  const url = sanitizeExternalUrl(run.url);
  if (url !== undefined) {
    item.url = url;
  }
  const mappedJobs = mapJobs(jobs);
  if (mappedJobs !== undefined) {
    item.jobs = mappedJobs;
  }
  return item;
}

function toExternalCheckItem(check: ExternalCheck): DashboardCheckItem {
  const state = classifyExternalCheckItemState(check);
  const sourceHash =
    check.source.length > 0
      ? createHash('sha256').update(check.source, 'utf8').digest('hex').slice(0, 12)
      : 'unknown';
  const item: DashboardCheckItem = {
    id: `${check.kind}:${check.name}:${sourceHash}`,
    kind: check.kind === 'status' ? 'status' : 'check',
    name: check.name,
    state,
  };
  if (check.conclusion !== null) {
    item.conclusion = check.conclusion;
  }
  const url = sanitizeExternalUrl(check.url);
  if (url !== undefined) {
    item.url = url;
  }
  return item;
}

function computeWaitPhase(items: WaitView[]): DashboardWaitPhase {
  if (items.length === 0) {
    return 'idle';
  }
  if (items.some((w) => w.phase === 'active')) {
    return 'active';
  }
  if (items.some((w) => w.phase === 'stale')) {
    return 'stale';
  }
  if (items.some((w) => w.phase === 'unknown')) {
    return 'unknown';
  }
  return 'finished';
}

function healthFromMeta(meta: RelayMeta | undefined, failed: boolean): SourceHealth {
  if (failed) {
    const health: SourceHealth = { state: 'error', warning: 'relay-unreachable' };
    if (meta?.fetched_at !== undefined) {
      health.fetchedAt = meta.fetched_at;
    }
    return health;
  }
  if (meta === undefined) {
    return { state: 'live' };
  }
  if (meta.bootChanged === true) {
    const health: SourceHealth = { state: 'stale', warning: 'relay-restarted' };
    if (meta.fetched_at !== undefined) {
      health.fetchedAt = meta.fetched_at;
    }
    return health;
  }
  if (meta.stale || meta.pending === true || meta.error !== null) {
    const health: SourceHealth = { state: 'stale', warning: 'snapshot-stale' };
    if (meta.fetched_at !== undefined) {
      health.fetchedAt = meta.fetched_at;
    }
    return health;
  }
  const health: SourceHealth = { state: 'live' };
  if (meta.fetched_at !== undefined) {
    health.fetchedAt = meta.fetched_at;
  }
  return health;
}

function mergeSourceHealth(a: SourceHealth, b: SourceHealth): SourceHealth {
  const rank = (state: SourceHealth['state']): number =>
    state === 'error' ? 2 : state === 'stale' ? 1 : 0;
  const primary = rank(a.state) >= rank(b.state) ? a : b;
  const fetchedAt =
    a.fetchedAt !== undefined && b.fetchedAt !== undefined
      ? a.fetchedAt >= b.fetchedAt
        ? a.fetchedAt
        : b.fetchedAt
      : (primary.fetchedAt ?? a.fetchedAt ?? b.fetchedAt);
  const merged: SourceHealth = { state: primary.state };
  if (fetchedAt !== undefined) {
    merged.fetchedAt = fetchedAt;
  }
  if (primary.warning !== undefined) {
    merged.warning = primary.warning;
  }
  return merged;
}

function applyUnchangedMeta<T extends RelayMeta>(current: T, next: RelayMeta): T {
  const updated: T = {
    ...current,
    stale: next.stale,
    error: next.error,
    bootChanged: next.bootChanged,
  };
  if (next.fetched_at !== undefined) {
    updated.fetched_at = next.fetched_at;
  } else {
    delete updated.fetched_at;
  }
  if (next.pending !== undefined) {
    updated.pending = next.pending;
  } else {
    delete updated.pending;
  }
  if (next.warning !== undefined) {
    updated.warning = next.warning;
  } else {
    delete updated.warning;
  }
  if (next.boot !== undefined) {
    updated.boot = next.boot;
  } else {
    delete updated.boot;
  }
  return updated;
}

function sameSourceHealth(a: SourceHealth, b: SourceHealth): boolean {
  return a.state === b.state && a.fetchedAt === b.fetchedAt && a.warning === b.warning;
}

function defaultWatchDir(dir: string, onEvent: () => void): DirectoryWatcherHandle {
  let watcher: FSWatcher | undefined;
  try {
    watcher = fsWatch(dir, { persistent: false }, () => {
      onEvent();
    });
    watcher.on('error', () => {
      // Directory may not exist yet or watcher may fail on some filesystems; reconcile timer recovers.
    });
  } catch {
    return { close: () => {} };
  }
  return {
    close: () => {
      try {
        watcher?.close();
      } catch {
        // Ignore close errors.
      }
    },
  };
}

interface RowEntry {
  rowKey: string;
  repo: string;
  target: WatchTarget;
  saved: boolean;
  watchNames: string[];
  waits: WaitView[];
  status?: StatusResponse;
  statusFailed: boolean;
  pr?: PrStatusResponse;
  prFailed: boolean;
  lastRowJson?: string;
  controller?: AbortController;
}

function hasPrChannel(target: WatchTarget): boolean {
  return target.kind === 'pr' || target.kind === 'branch';
}

function prTargetOf(target: WatchTarget): { number: number } | { branch: string } | undefined {
  if (target.kind === 'pr') {
    return { number: target.number };
  }
  if (target.kind === 'branch') {
    return { branch: target.branch };
  }
  return undefined;
}

export class DashboardStream {
  readonly generation: string;
  private sequence = 0;
  private readonly scope: DashboardScope;
  private readonly repoFilter: string | undefined;
  private readonly eventsUrl: string | undefined;
  private readonly stateDirPath: string;
  private readonly waitsDirPath: string;
  private readonly now: () => number;
  private readonly reconcileIntervalMs: number;
  private readonly debounceMs: number;
  private readonly debounceMaxWaitMs: number;
  private readonly waitSeconds: number;
  private readonly probeTimeoutMs: number;
  private readonly loadStateFn: () => Promise<GhWatcherState>;
  private readonly readWaitsFn: (dir: string) => Promise<ClassifiedWait[]>;
  private readonly watchDirFn: DirectoryWatchFn;
  private readonly createRelayFn: (config: {
    baseUrl: string | undefined;
    signal: AbortSignal;
    deadline?: number;
    onError?: (error: unknown) => void;
  }) => DashboardRelayClient;

  private readonly entries = new Map<string, RowEntry>();
  private readonly listeners = new Set<(message: DashboardMessage) => void>();
  private readonly watchers: DirectoryWatcherHandle[] = [];
  private reconcileTimer: ReturnType<typeof setInterval> | undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private debounceMaxTimer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private stopped = false;
  private syncPromise: Promise<void> | undefined;
  private syncPending = false;
  private lastGlobalSource: SourceHealth = { state: 'live' };

  constructor(options: DashboardStreamOptions = {}) {
    this.generation = options.generation ?? randomUUID();
    this.scope = options.scope ?? { kind: 'local' };
    this.repoFilter = options.repo;
    this.eventsUrl = options.eventsUrl;
    this.stateDirPath = options.stateDir ?? defaultStateDir();
    this.waitsDirPath = options.waitsDir ?? defaultWaitsDir();
    this.now = options.now ?? Date.now;
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? DASHBOARD_RECONCILE_INTERVAL_MS;
    this.debounceMs = options.debounceMs ?? DASHBOARD_DEBOUNCE_MS;
    this.debounceMaxWaitMs = options.debounceMaxWaitMs ?? DASHBOARD_DEBOUNCE_MAX_WAIT_MS;
    this.waitSeconds = options.waitSeconds ?? DASHBOARD_LONG_POLL_SECONDS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DASHBOARD_PROBE_TIMEOUT_MS;
    this.loadStateFn = options.loadState ?? (() => loadState(this.stateDirPath));
    this.readWaitsFn = options.readWaits ?? ((dir) => defaultReadWaits({ dir, now: this.now }));
    this.watchDirFn = options.watchDir ?? defaultWatchDir;
    this.createRelayFn =
      options.createRelay ??
      (({ baseUrl, signal, deadline, onError }) =>
        new RelaySession({
          baseUrl,
          signal,
          onError,
          now: this.now,
          deadline: deadline ?? Number.POSITIVE_INFINITY,
          log: () => {
            // Suppress relay stderr logs inside dashboard stream to keep stdout/stderr clean.
          },
        }));
  }

  subscribe(listener: (message: DashboardMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(): DashboardSnapshot {
    const rows = this.buildAllRows();
    const source = this.computeGlobalSource(rows);
    return {
      schemaVersion: DASHBOARD_SCHEMA_VERSION,
      type: 'snapshot',
      generation: this.generation,
      sequence: this.sequence,
      observedAt: new Date(this.now()).toISOString(),
      scope: this.scope,
      source,
      rows,
    };
  }

  async start(): Promise<DashboardSnapshot> {
    if (!this.started) {
      this.started = true;
      this.stopped = false;
      // Watch parent directories BEFORE initial scan so no change is missed in the race window.
      this.watchers.push(this.watchDirFn(this.stateDirPath, () => this.scheduleSync()));
      if (this.waitsDirPath !== this.stateDirPath) {
        this.watchers.push(this.watchDirFn(this.waitsDirPath, () => this.scheduleSync()));
      }
      if (this.reconcileIntervalMs > 0) {
        this.reconcileTimer = setInterval(() => {
          this.scheduleSync();
        }, this.reconcileIntervalMs);
        this.reconcileTimer.unref?.();
      }
    }
    await this.syncLocalState(false);
    this.sequence = Math.max(1, this.sequence);
    const snap = this.snapshot();
    this.lastGlobalSource = snap.source;
    return snap;
  }

  /** Perform a one-shot local + single-probe relay snapshot without starting background watchers. */
  async readOnce(): Promise<DashboardSnapshot> {
    await this.syncLocalState(false, false);
    const probes: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      if (this.eventsUrl !== undefined && this.eventsUrl.length > 0) {
        probes.push(this.probeEntryOnce(entry));
      }
    }
    await Promise.all(probes);
    this.sequence += 1;
    const snap = this.snapshot();
    this.lastGlobalSource = snap.source;
    return snap;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconcileTimer !== undefined) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.debounceMaxTimer !== undefined) {
      clearTimeout(this.debounceMaxTimer);
      this.debounceMaxTimer = undefined;
    }
    for (const watcher of this.watchers) {
      watcher.close();
    }
    this.watchers.length = 0;
    for (const entry of this.entries.values()) {
      entry.controller?.abort();
      entry.controller = undefined;
    }
    this.entries.clear();
  }

  /** Exposed for deterministic unit tests to trigger a rescan without waiting for debounce. */
  async syncNow(): Promise<void> {
    await this.syncLocalState(true);
  }

  private flushScheduledSync(): void {
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.debounceMaxTimer !== undefined) {
      clearTimeout(this.debounceMaxTimer);
      this.debounceMaxTimer = undefined;
    }
    if (this.stopped) {
      return;
    }
    void this.syncLocalState(true).catch(() => {
      // Errors are isolated inside syncLocalState; guard against unhandled rejections.
    });
  }

  private scheduleSync(): void {
    if (this.stopped) {
      return;
    }
    if (this.debounceMs <= 0) {
      void this.syncLocalState(true).catch(() => {
        // Guard against unhandled rejections during background sync.
      });
      return;
    }
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.flushScheduledSync();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
    if (this.debounceMaxWaitMs > 0 && this.debounceMaxTimer === undefined) {
      this.debounceMaxTimer = setTimeout(() => {
        this.flushScheduledSync();
      }, this.debounceMaxWaitMs);
      this.debounceMaxTimer.unref?.();
    }
  }

  private async syncLocalState(emitDeltas: boolean, startSubscriptions = true): Promise<void> {
    if (this.syncPromise !== undefined) {
      this.syncPending = true;
      await this.syncPromise;
      return;
    }
    this.syncPromise = (async () => {
      do {
        this.syncPending = false;
        await this.doSyncLocalState(emitDeltas, startSubscriptions);
      } while (this.syncPending && !this.stopped);
    })();
    try {
      await this.syncPromise;
    } finally {
      this.syncPromise = undefined;
    }
  }

  private async doSyncLocalState(emitDeltas: boolean, startSubscriptions: boolean): Promise<void> {
    const [state, waits] = await Promise.all([
      this.loadStateFn().catch((): GhWatcherState => ({ watchers: [], lastFired: {} })),
      this.readWaitsFn(this.waitsDirPath).catch((): ClassifiedWait[] => []),
    ]);
    if (this.stopped) {
      return;
    }

    const merged = new Map<
      string,
      { repo: string; target: WatchTarget; saved: boolean; watchNames: string[]; waits: WaitView[] }
    >();

    if (Array.isArray(state?.watchers)) {
      for (const spec of state.watchers) {
        if (!isValidWatchSpec(spec)) {
          continue;
        }
        if (this.repoFilter !== undefined && spec.repo !== this.repoFilter) {
          continue;
        }
        const key = makeRowKey(spec.repo, spec.target);
        const existing = merged.get(key);
        if (existing === undefined) {
          merged.set(key, {
            repo: spec.repo,
            target: spec.target,
            saved: true,
            watchNames: [spec.name],
            waits: [],
          });
        } else {
          existing.saved = true;
          if (!existing.watchNames.includes(spec.name)) {
            existing.watchNames.push(spec.name);
          }
        }
      }
    }

    for (const classified of waits) {
      if (
        !isPlainObject(classified) ||
        !isPlainObject(classified.record) ||
        typeof classified.record.repo !== 'string' ||
        classified.record.repo.length === 0 ||
        !isValidWatchTarget(classified.record.target)
      ) {
        continue;
      }
      const { record, phase } = classified;
      if (this.repoFilter !== undefined && record.repo !== this.repoFilter) {
        continue;
      }
      const key = makeRowKey(record.repo, record.target);
      const view = toPublicWait(record, phase);
      const existing = merged.get(key);
      if (existing === undefined) {
        merged.set(key, {
          repo: record.repo,
          target: record.target,
          saved: false,
          watchNames: [],
          waits: [view],
        });
      } else {
        existing.waits.push(view);
      }
    }

    // Remove entries that are no longer saved and have no waits.
    for (const [key, entry] of this.entries) {
      if (!merged.has(key)) {
        entry.controller?.abort();
        entry.controller = undefined;
        this.entries.delete(key);
        if (emitDeltas) {
          this.emitRemove(key);
        }
      }
    }

    // Upsert remaining entries.
    for (const [key, next] of merged) {
      next.watchNames.sort();
      next.waits.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
      let entry = this.entries.get(key);
      const isNew = entry === undefined;
      if (entry === undefined) {
        entry = {
          rowKey: key,
          repo: next.repo,
          target: next.target,
          saved: next.saved,
          watchNames: next.watchNames,
          waits: next.waits,
          statusFailed: false,
          prFailed: false,
        };
        this.entries.set(key, entry);
      } else {
        entry.saved = next.saved;
        entry.watchNames = next.watchNames;
        entry.waits = next.waits;
      }

      if (emitDeltas) {
        this.emitIfChanged(entry);
      } else {
        entry.lastRowJson = JSON.stringify(this.buildRow(entry));
      }

      if (
        isNew &&
        startSubscriptions &&
        this.eventsUrl !== undefined &&
        this.eventsUrl.length > 0
      ) {
        this.startEntrySubscription(entry);
      }
    }
  }

  private async probeEntryOnce(entry: RowEntry): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.probeTimeoutMs);
    timer.unref?.();
    const relay = this.createRelayFn({
      baseUrl: this.eventsUrl,
      signal: controller.signal,
      deadline: this.now(),
    });
    const tasks: Promise<void>[] = [];
    tasks.push(
      relay
        .status(entry.target, entry.repo, 0, 0, true)
        .then((res) => {
          entry.status = res;
          entry.statusFailed = false;
        })
        .catch(() => {
          entry.statusFailed = true;
        }),
    );
    const prTarget = prTargetOf(entry.target);
    if (prTarget !== undefined) {
      tasks.push(
        relay
          .prStatus(entry.repo, prTarget, 0, 0)
          .then((res) => {
            entry.pr = res;
            entry.prFailed = false;
          })
          .catch(() => {
            entry.prFailed = true;
          }),
      );
    }
    try {
      await Promise.all(tasks);
    } finally {
      clearTimeout(timer);
    }
  }

  private startEntrySubscription(entry: RowEntry): void {
    const controller = new AbortController();
    entry.controller = controller;
    const isActive = (): boolean =>
      !controller.signal.aborted && !this.stopped && this.entries.get(entry.rowKey) === entry;
    const statusRelay = this.createRelayFn({
      baseUrl: this.eventsUrl,
      signal: controller.signal,
      onError: () => {
        if (!isActive()) {
          return;
        }
        entry.statusFailed = true;
        this.safeEmitIfChanged(entry);
      },
    });
    void this.runStatusLoop(entry, statusRelay, controller.signal).catch(() => {
      // Errors are isolated inside the loop.
    });
    if (hasPrChannel(entry.target)) {
      const prRelay = this.createRelayFn({
        baseUrl: this.eventsUrl,
        signal: controller.signal,
        onError: () => {
          if (!isActive()) {
            return;
          }
          entry.prFailed = true;
          this.safeEmitIfChanged(entry);
        },
      });
      void this.runPrLoop(entry, prRelay, controller.signal).catch(() => {
        // Errors are isolated inside the loop.
      });
    }
  }

  private async runStatusLoop(
    entry: RowEntry,
    relay: DashboardRelayClient,
    signal: AbortSignal,
  ): Promise<void> {
    let after = 0;
    let first = true;
    let retryDelayMs = LOOP_RETRY_BASE_MS;
    while (!signal.aborted && !this.stopped && this.entries.get(entry.rowKey) === entry) {
      try {
        const res = await relay.status(
          entry.target,
          entry.repo,
          after,
          first ? 0 : this.waitSeconds,
          true,
        );
        if (signal.aborted || this.stopped || this.entries.get(entry.rowKey) !== entry) {
          return;
        }
        first = false;
        retryDelayMs = LOOP_RETRY_BASE_MS;
        if (res.bootChanged === true || res.rev < after) {
          after = 0;
        }
        const unchanged = res.changed === false && res.rev === after && entry.status !== undefined;
        if (!unchanged) {
          const candidate: RowEntry = { ...entry, status: res, statusFailed: false };
          this.buildRow(candidate);
          entry.status = res;
          entry.statusFailed = false;
          after = res.rev;
          this.safeEmitIfChanged(entry);
        } else {
          entry.status = applyUnchangedMeta(entry.status!, res);
          entry.statusFailed = false;
          this.safeEmitIfChanged(entry);
        }
      } catch (error) {
        if (signal.aborted || this.stopped || isAbortError(error)) {
          return;
        }
        entry.statusFailed = true;
        this.safeEmitIfChanged(entry);
        if (error instanceof RelayNotConfiguredError) {
          return;
        }
        await abortableSleep(retryDelayMs, signal);
        retryDelayMs = Math.min(retryDelayMs * 2, LOOP_RETRY_MAX_MS);
      }
    }
  }

  private async runPrLoop(
    entry: RowEntry,
    relay: DashboardRelayClient,
    signal: AbortSignal,
  ): Promise<void> {
    const prTarget =
      entry.target.kind === 'pr'
        ? { number: entry.target.number }
        : { branch: (entry.target as { kind: 'branch'; branch: string }).branch };
    let after = 0;
    let first = true;
    let retryDelayMs = LOOP_RETRY_BASE_MS;
    while (!signal.aborted && !this.stopped && this.entries.get(entry.rowKey) === entry) {
      try {
        const res = await relay.prStatus(entry.repo, prTarget, after, first ? 0 : this.waitSeconds);
        if (signal.aborted || this.stopped || this.entries.get(entry.rowKey) !== entry) {
          return;
        }
        first = false;
        retryDelayMs = LOOP_RETRY_BASE_MS;
        if (res.bootChanged === true || res.rev < after) {
          after = 0;
        }
        const unchanged = res.changed === false && res.rev === after && entry.pr !== undefined;
        if (!unchanged) {
          const candidate: RowEntry = { ...entry, pr: res, prFailed: false };
          this.buildRow(candidate);
          entry.pr = res;
          entry.prFailed = false;
          after = res.rev;
          this.safeEmitIfChanged(entry);
        } else {
          entry.pr = applyUnchangedMeta(entry.pr!, res);
          entry.prFailed = false;
          this.safeEmitIfChanged(entry);
        }
      } catch (error) {
        if (signal.aborted || this.stopped || isAbortError(error)) {
          return;
        }
        entry.prFailed = true;
        this.safeEmitIfChanged(entry);
        if (error instanceof RelayNotConfiguredError) {
          return;
        }
        await abortableSleep(retryDelayMs, signal);
        retryDelayMs = Math.min(retryDelayMs * 2, LOOP_RETRY_MAX_MS);
      }
    }
  }

  private buildRow(entry: RowEntry): DashboardRow {
    const prInfo = buildPrInfo(entry.pr);
    const checks = buildChecks(entry.repo, entry.target, entry.pr, entry.status, this.now);
    const lifecycle = computeLifecycle(entry.pr);
    const reviewDecision = prInfo?.reviewDecision ?? null;
    const mergeState = computeMergeState(entry.pr);
    const statusHealth = healthFromMeta(entry.status, entry.statusFailed);
    const rowSource = hasPrChannel(entry.target)
      ? mergeSourceHealth(statusHealth, healthFromMeta(entry.pr, entry.prFailed))
      : statusHealth;
    const waitPhase = computeWaitPhase(entry.waits);
    const activeCount = entry.waits.filter((w) => w.phase === 'active').length;

    const target: DashboardRow['target'] = {
      repo: entry.repo,
      kind: entry.target.kind,
      ref: targetRef(entry.target),
      saved: entry.saved,
    };
    if (entry.watchNames.length > 0) {
      target.watchNames = [...entry.watchNames];
    }

    return {
      rowKey: entry.rowKey,
      target,
      github: {
        lifecycle,
        pr: prInfo,
        checks,
        reviewDecision,
        mergeState,
      },
      wait: {
        phase: waitPhase,
        activeCount,
        items: entry.waits,
      },
      source: rowSource,
    };
  }

  private buildAllRows(): DashboardRow[] {
    const rows = [...this.entries.values()].map((entry) => this.buildRow(entry));
    rows.sort((a, b) => a.rowKey.localeCompare(b.rowKey));
    return rows;
  }

  private computeGlobalSource(rows: DashboardRow[]): SourceHealth {
    if (this.eventsUrl === undefined || this.eventsUrl.length === 0) {
      return { state: 'stale', warning: 'partial-data' };
    }
    if (rows.length === 0) {
      return { state: 'live' };
    }
    let acc = rows[0]!.source;
    for (let i = 1; i < rows.length; i += 1) {
      acc = mergeSourceHealth(acc, rows[i]!.source);
    }
    return acc;
  }

  private safeEmitIfChanged(entry: RowEntry): void {
    try {
      this.emitIfChanged(entry);
    } catch {
      // Never allow background emit errors to become unhandled rejections.
    }
  }

  private emitIfChanged(entry: RowEntry): void {
    const row = this.buildRow(entry);
    const serialized = JSON.stringify(row);
    if (serialized === entry.lastRowJson) {
      return;
    }
    entry.lastRowJson = serialized;
    const globalSource = this.computeGlobalSource(this.buildAllRows());
    const sourceChanged = !sameSourceHealth(globalSource, this.lastGlobalSource);
    if (sourceChanged) {
      this.lastGlobalSource = globalSource;
    }
    this.sequence += 1;
    const message: DashboardDelta = {
      schemaVersion: DASHBOARD_SCHEMA_VERSION,
      type: 'upsert',
      generation: this.generation,
      sequence: this.sequence,
      observedAt: new Date(this.now()).toISOString(),
      rowKey: entry.rowKey,
      row,
      ...(sourceChanged ? { source: globalSource } : {}),
    };
    this.broadcast(message);
  }

  private emitRemove(rowKey: string): void {
    const globalSource = this.computeGlobalSource(this.buildAllRows());
    const sourceChanged = !sameSourceHealth(globalSource, this.lastGlobalSource);
    if (sourceChanged) {
      this.lastGlobalSource = globalSource;
    }
    this.sequence += 1;
    const message: DashboardDelta = {
      schemaVersion: DASHBOARD_SCHEMA_VERSION,
      type: 'remove',
      generation: this.generation,
      sequence: this.sequence,
      observedAt: new Date(this.now()).toISOString(),
      rowKey,
      ...(sourceChanged ? { source: globalSource } : {}),
    };
    this.broadcast(message);
  }

  private broadcast(message: DashboardMessage): void {
    for (const listener of this.listeners) {
      try {
        listener(message);
      } catch {
        // Isolate listener failures.
      }
    }
  }
}

export function toCiWatchCard(snapshot: DashboardSnapshot): CiWatchCard {
  const summary: CiWatchCardSummary = {
    totalRows: snapshot.rows.length,
    activeWaits: 0,
    failingRows: 0,
    pendingRows: 0,
    passingRows: 0,
    unverifiedRows: 0,
    noneRows: 0,
  };
  for (const row of snapshot.rows) {
    summary.activeWaits += row.wait.activeCount;
    switch (row.github.checks.state) {
      case 'failing':
        summary.failingRows += 1;
        break;
      case 'pending':
        summary.pendingRows += 1;
        break;
      case 'passing':
        summary.passingRows += 1;
        break;
      case 'unverified':
        summary.unverifiedRows += 1;
        break;
      case 'none':
        summary.noneRows += 1;
        break;
    }
  }
  return {
    schema: 't3.card.v1',
    kind: 'ci_watch',
    observedAt: snapshot.observedAt,
    scope: snapshot.scope,
    source: snapshot.source,
    summary,
    rows: snapshot.rows,
  };
}
