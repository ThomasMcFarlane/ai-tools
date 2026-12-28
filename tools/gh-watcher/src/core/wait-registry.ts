import { randomUUID } from 'node:crypto';
import { readlinkSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { stateDir } from './store.js';
import type {
  PrEventKind,
  WaitEffectivePhase,
  WaitMode,
  WaitOutcomeKind,
  WaitProcessIdentity,
  WaitRecord,
  WaitView,
  WatchTarget,
} from './types.js';

export const WAITS_DIR = 'waits';
export const WAIT_RECORD_VERSION = 1 as const;
export const WAIT_HEARTBEAT_INTERVAL_MS = 10_000;
export const WAIT_STALE_AFTER_MS = 25_000;
export const WAIT_LEASE_TTL_MS = 45_000;
export const WAIT_RETENTION_TTL_MS = 15 * 60_000;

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

function parseMs(value: string | undefined): number {
  if (value === undefined) {
    return Number.NaN;
  }
  return Date.parse(value);
}

function isRecord(value: unknown): value is WaitRecord {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const v = value as Record<string, unknown>;
  if (v['v'] !== WAIT_RECORD_VERSION) {
    return false;
  }
  if (typeof v['id'] !== 'string' || v['id'].length === 0) {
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
  const proc = v['process'];
  if (proc === null || typeof proc !== 'object') {
    return false;
  }
  const p = proc as Record<string, unknown>;
  return typeof p['hostId'] === 'string' && typeof p['pid'] === 'number';
}

async function writeRecordAtomic(dir: string, record: WaitRecord): Promise<void> {
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, `${record.id}.json`);
  const tmpPath = join(dir, `.${record.id}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmpPath, JSON.stringify(record), 'utf8');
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
  if (record.kinds !== undefined) {
    view.kinds = record.kinds;
  }
  if (record.changesOnly !== undefined) {
    view.changesOnly = record.changesOnly;
  }
  if (record.since !== undefined) {
    view.since = record.since;
  }
  if (record.deadlineAt !== undefined) {
    view.deadlineAt = record.deadlineAt;
  }
  if (record.endedAt !== undefined) {
    view.endedAt = record.endedAt;
  }
  if (record.outcome !== undefined) {
    view.outcome = record.outcome;
  }
  if (record.matchedKind !== undefined) {
    view.matchedKind = record.matchedKind;
  }
  return view;
}

export async function startWait(
  input: StartWaitInput,
  options: WaitRegistryOptions = {},
): Promise<WaitHandle> {
  const dir = waitsDir(options.dir);
  const now = options.now ?? Date.now;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? WAIT_HEARTBEAT_INTERVAL_MS;
  const leaseTtlMs = options.leaseTtlMs ?? WAIT_LEASE_TTL_MS;
  const id = input.id ?? randomUUID();
  const startMs = now();
  const identity = options.processIdentity ?? defaultProcessIdentity();

  let record: WaitRecord = {
    v: WAIT_RECORD_VERSION,
    id,
    mode: input.mode,
    repo: input.repo,
    target: input.target,
    ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
    ...(input.changesOnly !== undefined ? { changesOnly: input.changesOnly } : {}),
    ...(input.since !== undefined ? { since: input.since } : {}),
    phase: 'active',
    startedAt: toIso(startMs),
    ...(input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs)
      ? { deadlineAt: toIso(startMs + input.timeoutMs) }
      : {}),
    heartbeatAt: toIso(startMs),
    leaseExpiresAt: toIso(startMs + leaseTtlMs),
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
    });
  }

  await enqueueWrite(record);

  const heartbeat = (): Promise<void> => {
    if (finished) {
      return writeQueue;
    }
    const tickMs = now();
    record = {
      ...record,
      heartbeatAt: toIso(tickMs),
      leaseExpiresAt: toIso(tickMs + leaseTtlMs),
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
      return writeQueue;
    }
    finished = true;
    stopTimer();
    const endMs = now();
    const endIso = toIso(endMs);
    record = {
      ...record,
      phase: 'finished',
      heartbeatAt: endIso,
      leaseExpiresAt: endIso,
      endedAt: endIso,
      outcome,
      ...(extra?.matchedKind !== undefined ? { matchedKind: extra.matchedKind } : {}),
    };
    return enqueueWrite(record);
  };

  return {
    id,
    heartbeat,
    finish,
    dispose: stopTimer,
  };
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
    let raw: string;
    try {
      raw = await readFile(join(dir, name), 'utf8');
    } catch {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) {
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
    const filePath = join(dir, name);
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) {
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

/** Attach SIGINT/SIGTERM listeners for the duration of a wait so cancellation is recorded best-effort. */
export async function withWaitSignals<T>(handle: WaitHandle, task: () => Promise<T>): Promise<T> {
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
    void handle.finish('cancelled').finally(() => {
      process.kill(process.pid, signal);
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
