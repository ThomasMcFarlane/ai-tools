import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Command } from 'commander';
import type { Deps } from '../core/deps.js';
import { dirNameFor, readRepoState, type RepoState } from '../core/identity.js';
import { buildModel } from '../core/model.js';
import { appendEvent, readMap, repoDir } from '../core/store.js';
import { NotFoundError, type LogEvent, type SessionRecord, type StoredMap } from '../core/types.js';
import { printJson } from './output.js';

export interface HistoryRef {
  key: string;
  dir: string;
}

export interface Ctx {
  deps: Deps;
  repo: RepoState;
  dir: string;
  json: boolean;
  otherHistories: HistoryRef[];
}

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
export type EventBody = DistributiveOmit<
  LogEvent,
  'at' | 'sessionId' | 'mode' | 'branch' | 'commit' | 'dirty' | 'mapCommit'
>;

const MAX_SYMLINK_HOPS = 40;

function resolveRealPath(target: string, hops = 0): string {
  if (hops >= MAX_SYMLINK_HOPS) {
    throw new Error(`too many symlink levels while resolving ${target}`);
  }
  const abs = resolve(target);
  const suffix: string[] = [];
  let current = abs;
  while (true) {
    try {
      const real = realpathSync(current);
      return suffix.length === 0 ? real : join(real, ...suffix);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error;
      }
      let isLink = false;
      try {
        isLink = lstatSync(current).isSymbolicLink();
      } catch (statError) {
        const statCode = (statError as NodeJS.ErrnoException).code;
        if (statCode !== 'ENOENT' && statCode !== 'ENOTDIR') {
          throw statError;
        }
      }
      if (isLink) {
        const linkTarget = readlinkSync(current);
        const realParent = resolveRealPath(dirname(current), hops + 1);
        const resolved = resolve(realParent, linkTarget);
        const next = suffix.length === 0 ? resolved : join(resolved, ...suffix);
        return resolveRealPath(next, hops + 1);
      }
      const parent = dirname(current);
      if (parent === current) {
        return abs;
      }
      suffix.unshift(basename(current));
      current = parent;
    }
  }
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function insideRoot(root: string, path: string): boolean {
  return (
    isWithin(resolve(root), resolve(path)) || isWithin(resolveRealPath(root), resolveRealPath(path))
  );
}

async function hasHistory(deps: Deps, dir: string): Promise<boolean> {
  return (
    (await deps.fileExists(join(dir, 'map.json'))) ||
    (await deps.fileExists(join(dir, 'events.jsonl')))
  );
}

export async function openRepo(
  deps: Deps,
  repoPath: string | undefined,
  json: boolean,
): Promise<Ctx> {
  const found = await readRepoState(resolve(repoPath ?? process.cwd()), deps.git);
  const stateRoot = resolve(deps.stateRoot());
  if (insideRoot(found.root, stateRoot)) {
    throw new Error(
      `the state folder ${stateRoot} is inside the studied repository (${found.root}); set AI_TOOLS_REPO_READY_STATE_DIR or XDG_STATE_HOME to a folder outside it`,
    );
  }
  const withHistory: { key: string; dirName: string; dir: string }[] = [];
  const existingDirs: { key: string; dirName: string; dir: string }[] = [];
  for (const key of found.candidates) {
    const dirName = dirNameFor(key);
    const dir = repoDir(stateRoot, dirName);
    if (await deps.fileExists(dir)) {
      const entry = { key, dirName, dir };
      existingDirs.push(entry);
      if (await hasHistory(deps, dir)) {
        withHistory.push(entry);
      }
    }
  }
  const chosen = withHistory[0] ?? existingDirs[0] ?? null;
  const repo = chosen === null ? found : { ...found, key: chosen.key, dirName: chosen.dirName };
  const dir = chosen === null ? repoDir(stateRoot, repo.dirName) : chosen.dir;
  if (insideRoot(found.root, dir)) {
    throw new Error(
      `the state folder ${dir} is inside the studied repository (${found.root}); set AI_TOOLS_REPO_READY_STATE_DIR or XDG_STATE_HOME to a folder outside it`,
    );
  }
  const otherHistories = withHistory
    .filter((entry) => entry.key !== repo.key)
    .map(({ key, dir: otherDir }) => ({ key, dir: otherDir }));
  return { deps, repo, dir, json, otherHistories };
}

export function openFromCommand(deps: Deps, command: Command): Promise<Ctx> {
  const opts = command.optsWithGlobals<{ repo?: string; json?: boolean }>();
  return openRepo(deps, opts.repo, opts.json === true);
}

export async function requireMap(ctx: Ctx): Promise<StoredMap> {
  const map = await readMap(ctx.dir);
  if (map === null) {
    throw new NotFoundError('no map yet; build one with: repo-ready map set --file <path>');
  }
  return map;
}

export function openSession(events: LogEvent[]): SessionRecord | null {
  const open = buildModel({ areas: [] }, events).sessions.filter((s) => s.endedAt === null);
  return open[open.length - 1] ?? null;
}

export async function record(
  ctx: Ctx,
  map: StoredMap | null,
  session: SessionRecord | null,
  body: EventBody,
): Promise<LogEvent> {
  const event = {
    at: ctx.deps.now().toISOString(),
    sessionId: session?.id ?? null,
    mode: session?.mode ?? null,
    branch: ctx.repo.branch,
    commit: ctx.repo.commit,
    dirty: ctx.repo.dirty,
    mapCommit: map?.commit ?? null,
    ...body,
  } as LogEvent;
  await appendEvent(ctx.dir, event);
  return event;
}

export function emit(ctx: Ctx, data: unknown, text: () => string): void {
  if (ctx.json) printJson(ctx.deps.print, data);
  else ctx.deps.print(text());
}

export function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}
