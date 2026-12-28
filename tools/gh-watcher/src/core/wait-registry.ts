import { randomUUID } from 'node:crypto';
import { constants, readlinkSync, readFileSync } from 'node:fs';
import { mkdir, open, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, join } from 'node:path';
import { stateDir } from './store.js';
import {
  PR_EVENT_KINDS,
  type PrEventKind,
  type WaitEffectivePhase,
  type WaitMode,
  type WaitOutcomeKind,
  type WaitProcessIdentity,
  type WaitRecord,
  type WaitView,
  type WatchTarget,
} from './types.js';

export const WAITS_DIR = 'waits';
export const WAIT_RECORD_VERSION = 1 as const;
export const WAIT_HEARTBEAT_INTERVAL_MS = 10_000;
export const WAIT_STALE_AFTER_MS = 25_000;
export const WAIT_LEASE_TTL_MS = 45_000;
export const WAIT_RETENTION_TTL_MS = 15 * 60_000;
export const MAX_WAIT_RECORD_BYTES = 64 * 1024;
export const WAIT_IO_TIMEOUT_MS = 1_000;

const MAX_DATE_MS = 8_640_000_000_000_000;
const WAIT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PR_EVENT_KIND_SET = new Set<string>(PR_EVENT_KINDS);
const WAIT_OUTCOME_SET = new Set<string>([
  'success',
  'failure',
  'matched',
  'timeout',
  'cancelled',
  'error',
  'merged',
  'closed',
]);
const MATCHED_KIND_SET = new Set<string>([
  ...PR_EVENT_KINDS,
  'approved',
  'changes_requested',
  'commented',
  'dismissed',
]);

export type ProcessAliveProbe = (
  identity: WaitProcessIdentity,
  current: WaitProcessIdentity,
) => boolean;

export interface StartWaitInput {
  id?: string;
  mode: WaitMode;
  repo: string;
  target: WatchTarget;
  kinds?: 'any' | PrEventKind[];
  changesOnly?: boolean;
  since?: string;
  timeoutMs?: number;
}

export interface WaitRegistryOptions {
  /** Override the waits directory (defaults to `<stateDir>/waits`). */
  dir?: string;
  now?: () => number;
  heartbeatIntervalMs?: number;
  leaseTtlMs?: number;
  ioTimeoutMs?: number;
  processIdentity?: WaitProcessIdentity;
  /** Disable the automatic unref'd heartbeat interval (useful in deterministic tests). */
  autoHeartbeat?: boolean;
  /** Fire-and-forget prune of expired records on start (defaults to true). */
  pruneOnStart?: boolean;
  retentionMs?: number;
}

export interface ClassifyWaitOptions {
  now?: () => number;
  staleAfterMs?: number;
  currentIdentity?: WaitProcessIdentity;
  isProcessAlive?: ProcessAliveProbe;
}

export interface ReadWaitsOptions extends ClassifyWaitOptions {
  dir?: string;
}

export interface PruneWaitsOptions extends ClassifyWaitOptions {
  dir?: string;
  retentionMs?: number;
}

export interface ClassifiedWait {
  record: WaitRecord;
  phase: WaitEffectivePhase;
}

export interface WaitHandle {
  readonly id: string;
  heartbeat(): Promise<void>;
  finish(outcome: WaitOutcomeKind, extra?: { matchedKind?: string }): Promise<void>;
  dispose(): void;
}

export function waitsDir(overrideDir?: string): string {
  return overrideDir ?? join(stateDir(), WAITS_DIR);
}

function readProcPidNamespace(): string | undefined {
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return undefined;
  }
}

function readProcStartId(pid: number): string | undefined {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = raw.lastIndexOf(')');
    if (closeParen < 0) {
      return undefined;
    }
    const fields = raw.slice(closeParen + 2).split(' ');
    // Field 22 (1-based) in /proc/<pid>/stat is starttime; after `pid (comm) `, it is index 19.
    const startTime = fields[19];
    return startTime !== undefined && startTime.length > 0 ? startTime : undefined;
  } catch {
    return undefined;
  }
}

export function defaultProcessIdentity(): WaitProcessIdentity {
  const pid = process.pid;
  const pidNamespace = readProcPidNamespace();
  const processStartId = readProcStartId(pid);
  return {
    hostId: hostname(),
    ...(pidNamespace !== undefined ? { pidNamespace } : {}),
    pid,
    ...(processStartId !== undefined ? { processStartId } : {}),
  };
}

export function defaultIsProcessAlive(
  identity: WaitProcessIdentity,
  current: WaitProcessIdentity,
): boolean {
  if (identity.hostId !== current.hostId) {
    return true;
  }
  if (identity.pidNamespace !== current.pidNamespace) {
    return true;
  }
  try {
    process.kill(identity.pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') {
      return false;
    }
    if (code === 'EPERM') {
      return true;
    }
    return false;
  }
  if (identity.processStartId !== undefined) {
    const liveStartId = readProcStartId(identity.pid);
    if (liveStartId !== undefined && liveStartId !== identity.processStartId) {
      return false;
    }
  }
  return true;
}

function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

function toIsoSafe(ms: number): string | undefined {
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) {
    return undefined;
  }
  return new Date(ms).toISOString();
}

function parseMs(value: unknown): number {
  if (typeof value !== 'string') {
    return Number.NaN;
  }
  return Date.parse(value);
}

function isValidWaitId(value: unknown): value is string {
  return typeof value === 'string' && WAIT_ID_RE.test(value);
}

function isValidKinds(value: unknown): value is 'any' | PrEventKind[] {
  if (value === 'any') {
    return true;
  }
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === 'string' && PR_EVENT_KIND_SET.has(item))
  );
}

function isValidOutcome(value: unknown): value is WaitOutcomeKind {
  return typeof value === 'string' && WAIT_OUTCOME_SET.has(value);
}

function isValidMatchedKind(value: unknown): value is string {
  return typeof value === 'string' && MATCHED_KIND_SET.has(value);
}

function isRecord(value: unknown): value is WaitRecord {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const v = value as Record<string, unknown>;
  if (v['v'] !== WAIT_RECORD_VERSION) {
    return false;
  }
  if (!isValidWaitId(v['id'])) {
    return false;
  }
  if (v['mode'] !== 'checks' && v['mode'] !== 'pr') {
    return false;
  }
  if (typeof v['repo'] !== 'string' || v['repo'].length === 0) {
    return false;
  }
  if (v['target'] === null || typeof v['target'] !== 'object') {
    return false;
  }
  if (v['phase'] !== 'active' && v['phase'] !== 'finished') {
    return false;
  }
  if (
    typeof v['startedAt'] !== 'string' ||
    typeof v['heartbeatAt'] !== 'string' ||
    typeof v['leaseExpiresAt'] !== 'string'
  ) {
    return false;
  }
  if (v['endedAt'] !== undefined && typeof v['endedAt'] !== 'string') {
    return false;
  }
  if (v['deadlineAt'] !== undefined && typeof v['deadlineAt'] !== 'string') {
    return false;
  }
  if (
    v['since'] !== undefined &&
    (typeof v['since'] !== 'string' || Number.isNaN(parseMs(v['since'])))
  ) {
    return false;
  }
  if (v['changesOnly'] !== undefined && typeof v['changesOnly'] !== 'boolean') {
    return false;
  }
  if (v['kinds'] !== undefined && !isValidKinds(v['kinds'])) {
    return false;
  }
  if (v['outcome'] !== undefined && !isValidOutcome(v['outcome'])) {
    return false;
  }
  if (v['matchedKind'] !== undefined && !isValidMatchedKind(v['matchedKind'])) {
    return false;
  }
  const proc = v['process'];
  if (proc === null || typeof proc !== 'object') {
    return false;
  }
  const p = proc as Record<string, unknown>;
  return typeof p['hostId'] === 'string' && typeof p['pid'] === 'number';
}

function withIoTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise.catch(() => {});
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise.catch(() => {}), timeout]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  });
}

function noopWaitHandle(id: string): WaitHandle {
  return {
    id,
    heartbeat: () => Promise.resolve(),
    finish: () => Promise.resolve(),
    dispose: () => {},
  };
}

async function writeRecordAtomic(dir: string, record: WaitRecord): Promise<void> {
  if (!isValidWaitId(record.id)) {
    throw new Error(`invalid wait id: ${record.id}`);
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const filePath = join(dir, `${record.id}.json`);
  const tmpPath = join(dir, `.${record.id}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmpPath, JSON.stringify(record), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    await rename(tmpPath, filePath);
  } catch (error) {
    try {
      await unlink(tmpPath);
    } catch {
      // Best-effort cleanup only.
    }
    throw error;
  }
}

async function readRecordFile(
  filePath: string,
  expectedId: string,
): Promise<WaitRecord | undefined> {
  if (!isValidWaitId(expectedId)) {
    return undefined;
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let raw: string;
  try {
    handle = await open(filePath, flags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_WAIT_RECORD_BYTES) {
      return undefined;
    }
    raw = await handle.readFile({ encoding: 'utf8' });
  } catch {
    return undefined;
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Best-effort close only.
      }
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.id !== expectedId) {
    return undefined;
  }
  return parsed;
}

export function classifyWaitRecord(
  record: WaitRecord,
  options: ClassifyWaitOptions = {},
): WaitEffectivePhase {
  if (record.phase === 'finished') {
    return 'finished';
  }
  const now = (options.now ?? Date.now)();
  const staleAfterMs = options.staleAfterMs ?? WAIT_STALE_AFTER_MS;
  const leaseExpiresMs = parseMs(record.leaseExpiresAt);
  const heartbeatMs = parseMs(record.heartbeatAt);

  if (!Number.isFinite(leaseExpiresMs) || now >= leaseExpiresMs) {
    return 'unknown';
  }

  const currentIdentity = options.currentIdentity ?? defaultProcessIdentity();
  const isAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  if (!isAlive(record.process, currentIdentity)) {
    return 'unknown';
  }

  if (!Number.isFinite(heartbeatMs) || now - heartbeatMs >= staleAfterMs) {
    return 'stale';
  }

  return 'active';
}

export function toPublicWait(record: WaitRecord, phase: WaitEffectivePhase): WaitView {
  const view: WaitView = {
    id: record.id,
    mode: record.mode,
    phase,
    startedAt: record.startedAt,
    heartbeatAt: record.heartbeatAt,
  };
  if (record.kinds !== undefined && isValidKinds(record.kinds)) {
    view.kinds = record.kinds;
  }
  if (record.changesOnly !== undefined) {
    view.changesOnly = record.changesOnly;
  }
  if (record.since !== undefined) {
    const sinceMs = parseMs(record.since);
    const sinceIso = toIsoSafe(sinceMs);
    if (sinceIso !== undefined) {
      view.since = sinceIso;
    }
  }
  if (record.deadlineAt !== undefined) {
    view.deadlineAt = record.deadlineAt;
  }
  if (record.endedAt !== undefined) {
    view.endedAt = record.endedAt;
  }
  if (record.outcome !== undefined && isValidOutcome(record.outcome)) {
    view.outcome = record.outcome;
  }
  if (record.matchedKind !== undefined && isValidMatchedKind(record.matchedKind)) {
    view.matchedKind = record.matchedKind;
  }
  return view;
}

export async function startWait(
  input: StartWaitInput,
  options: WaitRegistryOptions = {},
): Promise<WaitHandle> {
  const id = input.id ?? randomUUID();
  if (!isValidWaitId(id)) {
    return noopWaitHandle(id);
  }
  try {
    const dir = waitsDir(options.dir);
    const now = options.now ?? Date.now;
    const heartbeatIntervalMs = options.heartbeatIntervalMs ?? WAIT_HEARTBEAT_INTERVAL_MS;
    const leaseTtlMs = options.leaseTtlMs ?? WAIT_LEASE_TTL_MS;
    const ioTimeoutMs = options.ioTimeoutMs ?? WAIT_IO_TIMEOUT_MS;
    const startMs = now();
    const startIso = toIsoSafe(startMs) ?? toIso(Date.now());
    const deadlineIso =
      input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs)
        ? toIsoSafe(startMs + input.timeoutMs)
        : undefined;
    const leaseExpiresIso = toIsoSafe(startMs + leaseTtlMs) ?? startIso;
    const identity = options.processIdentity ?? defaultProcessIdentity();

    let record: WaitRecord = {
      v: WAIT_RECORD_VERSION,
      id,
      mode: input.mode,
      repo: input.repo,
      target: input.target,
      ...(input.kinds !== undefined && isValidKinds(input.kinds) ? { kinds: input.kinds } : {}),
      ...(input.changesOnly !== undefined ? { changesOnly: input.changesOnly } : {}),
      ...(input.since !== undefined ? { since: input.since } : {}),
      phase: 'active',
      startedAt: startIso,
      ...(deadlineIso !== undefined ? { deadlineAt: deadlineIso } : {}),
      heartbeatAt: startIso,
      leaseExpiresAt: leaseExpiresIso,
      process: identity,
    };

    let finished = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let writeQueue: Promise<void> = Promise.resolve();

    const enqueueWrite = (next: WaitRecord): Promise<void> => {
      const task = writeQueue.then(async () => {
        try {
          await writeRecordAtomic(dir, next);
        } catch {
          // Fault isolation: registry failures must never affect the wait command.
        }
      });
      writeQueue = task;
      return task;
    };

    const stopTimer = (): void => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };

    if (options.pruneOnStart !== false) {
      void pruneWaits({
        dir,
        now,
        retentionMs: options.retentionMs,
        currentIdentity: identity,
      }).catch(() => {});
    }

    await withIoTimeout(enqueueWrite(record), ioTimeoutMs);

    const heartbeat = (): Promise<void> => {
      if (finished) {
        return writeQueue;
      }
      const tickMs = now();
      const tickIso = toIsoSafe(tickMs) ?? toIso(Date.now());
      record = {
        ...record,
        heartbeatAt: tickIso,
        leaseExpiresAt: toIsoSafe(tickMs + leaseTtlMs) ?? tickIso,
      };
      return enqueueWrite(record);
    };

    if (options.autoHeartbeat !== false && heartbeatIntervalMs > 0) {
      timer = setInterval(() => {
        void heartbeat();
      }, heartbeatIntervalMs);
      timer.unref?.();
    }

    const finish = (outcome: WaitOutcomeKind, extra?: { matchedKind?: string }): Promise<void> => {
      if (finished) {
        return withIoTimeout(writeQueue, ioTimeoutMs);
      }
      finished = true;
      stopTimer();
      const endMs = now();
      const endIso = toIsoSafe(endMs) ?? toIso(Date.now());
      const matchedKind =
        extra?.matchedKind !== undefined && isValidMatchedKind(extra.matchedKind)
          ? extra.matchedKind
          : undefined;
      record = {
        ...record,
        phase: 'finished',
        heartbeatAt: endIso,
        leaseExpiresAt: endIso,
        endedAt: endIso,
        outcome,
        ...(matchedKind !== undefined ? { matchedKind } : {}),
      };
      return withIoTimeout(enqueueWrite(record), ioTimeoutMs);
    };

    return {
      id,
      heartbeat,
      finish,
      dispose: stopTimer,
    };
  } catch {
    return noopWaitHandle(id);
  }
}

export async function readWaits(options: ReadWaitsOptions = {}): Promise<ClassifiedWait[]> {
  const dir = waitsDir(options.dir);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const results: ClassifiedWait[] = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) {
      continue;
    }
    const expectedId = basename(name, '.json');
    const parsed = await readRecordFile(join(dir, name), expectedId);
    if (parsed === undefined) {
      continue;
    }
    results.push({
      record: parsed,
      phase: classifyWaitRecord(parsed, options),
    });
  }
  return results;
}

export async function pruneWaits(options: PruneWaitsOptions = {}): Promise<number> {
  const dir = waitsDir(options.dir);
  const now = (options.now ?? Date.now)();
  const retentionMs = options.retentionMs ?? WAIT_RETENTION_TTL_MS;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    if (!name.endsWith('.json')) {
      continue;
    }
    const expectedId = basename(name, '.json');
    const filePath = join(dir, name);
    const parsed = await readRecordFile(filePath, expectedId);
    if (parsed === undefined) {
      continue;
    }
    const phase = classifyWaitRecord(parsed, { ...options, now: () => now });
    const referenceMs =
      phase === 'finished'
        ? parseMs(parsed.endedAt ?? parsed.heartbeatAt)
        : phase === 'unknown'
          ? parseMs(parsed.leaseExpiresAt)
          : Number.NaN;
    if (Number.isFinite(referenceMs) && now - referenceMs >= retentionMs) {
      try {
        await unlink(filePath);
        removed += 1;
      } catch {
        // Best-effort pruning only.
      }
    }
  }
  return removed;
}

export interface WaitSignalOptions {
  timeoutMs?: number;
}

/** Attach SIGINT/SIGTERM listeners for the duration of a wait so cancellation is recorded best-effort. */
export async function withWaitSignals<T>(
  handle: WaitHandle,
  task: () => Promise<T>,
  options: WaitSignalOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? WAIT_IO_TIMEOUT_MS;
  let handlingSignal = false;
  const cleanup = (): void => {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    if (handlingSignal) {
      return;
    }
    handlingSignal = true;
    cleanup();
    const exitCode = 128 + (signal === 'SIGINT' ? 2 : 15);
    void withIoTimeout(handle.finish('cancelled'), timeoutMs).finally(() => {
      if (process.pid === 1) {
        process.exit(exitCode);
      }
      process.kill(process.pid, signal);
      const fallback = setTimeout(() => {
        process.exit(exitCode);
      }, 100);
      fallback.unref?.();
    });
  };
  const onSigint = (): void => onSignal('SIGINT');
  const onSigterm = (): void => onSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  try {
    return await task();
  } finally {
    cleanup();
    handle.dispose();
  }
}
