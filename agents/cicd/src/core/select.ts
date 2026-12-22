import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, posix, relative, resolve } from 'node:path';
import { createExecRunner, type ExecRunner } from '@ai-tools/agent-kit';
import { z } from 'zod';
import { CicdError } from './types.js';

export const SelectTargetRuleSchema = z.object({
  name: z.string().min(1),
  paths: z.array(z.string().min(1)).min(1),
});
export type SelectTargetRule = z.infer<typeof SelectTargetRuleSchema>;

export const SelectRulesSchema = z.object({
  fullRebuildPatterns: z.array(z.string().min(1)).optional(),
  targets: z.array(SelectTargetRuleSchema).optional(),
});
export type SelectRules = z.infer<typeof SelectRulesSchema>;

export interface DiscoveredTarget {
  name: string;
  paths: string[];
  source: 'workspace' | 'rule';
}

export interface SelectedTarget {
  name: string;
  paths: string[];
  matchedFiles: string[];
}

export interface SelectOptions {
  base?: string;
  head?: string;
  files?: readonly string[];
  rules?: SelectRules;
  execRunner?: ExecRunner;
}

export interface SelectResult {
  repoPath: string;
  source: 'files' | 'git-diff';
  base?: string;
  head?: string;
  changedFiles: string[];
  mode: 'full' | 'targeted' | 'none';
  fullRebuild: boolean;
  fullRebuildReasons: string[];
  allTargets: DiscoveredTarget[];
  selectedTargets: SelectedTarget[];
  unmatchedFiles: string[];
}

export const DEFAULT_FULL_REBUILD_PATTERNS: readonly string[] = [
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'Cargo.lock',
  'go.sum',
  'tsconfig.json',
  'tsconfig.base.json',
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.ts',
  '.prettierrc',
  '.prettierrc.json',
  'vitest.config.ts',
  'vitest.config.js',
  '.github/workflows/**',
  '.github/actions/**',
];

export function normalizeRepoPath(filePath: string): string {
  const cleaned = filePath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return posix.normalize(cleaned);
}

function matchSegment(text: string, pattern: string): boolean {
  let ti = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (ti < text.length) {
    if (pi < pattern.length && pattern[pi] === text[ti]) {
      ti += 1;
      pi += 1;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < pattern.length && pattern[pi] === '*') {
    pi += 1;
  }
  return pi === pattern.length;
}

function matchSegments(
  fileSegments: readonly string[],
  patternSegments: readonly string[],
): boolean {
  let fi = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (fi < fileSegments.length) {
    if (pi < patternSegments.length && patternSegments[pi] === '**') {
      starIdx = pi;
      matchIdx = fi;
      pi += 1;
    } else if (
      pi < patternSegments.length &&
      matchSegment(fileSegments[fi] ?? '', patternSegments[pi] ?? '')
    ) {
      fi += 1;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      fi = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < patternSegments.length && patternSegments[pi] === '**') {
    pi += 1;
  }
  return pi === patternSegments.length;
}

export function matchPattern(filePath: string, pattern: string): boolean {
  const normFile = normalizeRepoPath(filePath);
  const normPattern = normalizeRepoPath(pattern);
  if (normPattern === '' || normPattern === '.') {
    return false;
  }
  if (!normPattern.includes('*')) {
    return normFile === normPattern || normFile.startsWith(`${normPattern}/`);
  }
  return matchSegments(normFile.split('/'), normPattern.split('/'));
}

function readPackageName(dirPath: string, fallback: string): string {
  const pkgFile = join(dirPath, 'package.json');
  if (!existsSync(pkgFile)) {
    return fallback;
  }
  try {
    const parsed = JSON.parse(readFileSync(pkgFile, 'utf8')) as { name?: unknown };
    return typeof parsed.name === 'string' && parsed.name.trim() !== ''
      ? parsed.name.trim()
      : fallback;
  } catch {
    return fallback;
  }
}

function isWithinRepo(repoRoot: string, absDir: string): boolean {
  const rel = relative(repoRoot, absDir);
  return !rel.startsWith('..') && !isAbsolute(rel);
}

function walkWorkspaceDirs(rootDir: string, relPrefix: string, results: string[]): void {
  const absDir = resolve(rootDir, relPrefix);
  if (!isWithinRepo(rootDir, absDir) || !existsSync(absDir) || !statSync(absDir).isDirectory()) {
    return;
  }
  if (existsSync(join(absDir, 'package.json'))) {
    results.push(relPrefix);
  }
  for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name === '.git') {
      continue;
    }
    const childRel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`;
    walkWorkspaceDirs(rootDir, childRel, results);
  }
}

function expandWorkspacePattern(repoPath: string, pattern: string): string[] {
  const trimmed = pattern.trim().replace(/\\/g, '/');
  if (trimmed === '' || trimmed.startsWith('/')) {
    return [];
  }
  const clean = normalizeRepoPath(trimmed);
  if (clean === '' || clean === '.' || clean.startsWith('..') || clean.startsWith('/')) {
    return [];
  }
  const repoRoot = resolve(repoPath);

  if (clean.endsWith('/**')) {
    const prefix = clean.slice(0, -3);
    const absDir = resolve(repoRoot, prefix);
    if (!isWithinRepo(repoRoot, absDir)) {
      return [];
    }
    const found: string[] = [];
    walkWorkspaceDirs(repoRoot, prefix, found);
    return found;
  }
  if (clean.endsWith('/*')) {
    const prefix = clean.slice(0, -2);
    const parentDir = resolve(repoRoot, prefix);
    if (
      !isWithinRepo(repoRoot, parentDir) ||
      !existsSync(parentDir) ||
      !statSync(parentDir).isDirectory()
    ) {
      return [];
    }
    const found: string[] = [];
    for (const entry of readdirSync(parentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name === '.git') {
        continue;
      }
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (existsSync(join(repoRoot, rel, 'package.json'))) {
        found.push(rel);
      }
    }
    return found;
  }
  const absDir = resolve(repoRoot, clean);
  if (!isWithinRepo(repoRoot, absDir)) {
    return [];
  }
  if (
    existsSync(absDir) &&
    statSync(absDir).isDirectory() &&
    existsSync(join(absDir, 'package.json'))
  ) {
    return [clean];
  }
  return [];
}

export function discoverTargets(repoPath: string, rules?: SelectRules): DiscoveredTarget[] {
  const byName = new Map<string, DiscoveredTarget>();
  const rootPkgPath = join(repoPath, 'package.json');

  if (existsSync(rootPkgPath)) {
    let parsed: { workspaces?: unknown };
    try {
      parsed = JSON.parse(readFileSync(rootPkgPath, 'utf8')) as { workspaces?: unknown };
    } catch (error) {
      throw new CicdError(
        `failed to parse ${rootPkgPath}: ${error instanceof Error ? error.message : String(error)}`,
        2,
      );
    }

    let workspacePatterns: string[] = [];
    if (Array.isArray(parsed.workspaces)) {
      workspacePatterns = parsed.workspaces.filter(
        (item): item is string => typeof item === 'string',
      );
    } else if (
      typeof parsed.workspaces === 'object' &&
      parsed.workspaces !== null &&
      Array.isArray((parsed.workspaces as { packages?: unknown }).packages)
    ) {
      workspacePatterns = (parsed.workspaces as { packages: unknown[] }).packages.filter(
        (item): item is string => typeof item === 'string',
      );
    }

    const includedDirs: string[] = [];
    const excludedPatterns: string[] = [];

    for (const pattern of workspacePatterns) {
      if (pattern.startsWith('!')) {
        const negated = pattern.slice(1).trim();
        if (negated !== '') {
          excludedPatterns.push(negated);
        }
        continue;
      }
      includedDirs.push(...expandWorkspacePattern(repoPath, pattern));
    }

    for (const relDir of includedDirs) {
      if (excludedPatterns.some((pattern) => matchPattern(relDir, pattern))) {
        continue;
      }
      const name = readPackageName(join(repoPath, relDir), relDir);
      if (!byName.has(name)) {
        byName.set(name, { name, paths: [relDir], source: 'workspace' });
      }
    }
  }

  if (rules?.targets !== undefined) {
    for (const target of rules.targets) {
      byName.set(target.name, {
        name: target.name,
        paths: target.paths.map(normalizeRepoPath),
        source: 'rule',
      });
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function loadRepoRules(repoPath: string, explicitRules?: SelectRules): SelectRules | undefined {
  if (explicitRules !== undefined) {
    return SelectRulesSchema.parse(explicitRules);
  }
  const rulesPath = join(repoPath, '.cicd-agent.json');
  if (!existsSync(rulesPath)) {
    return undefined;
  }
  try {
    const raw = JSON.parse(readFileSync(rulesPath, 'utf8')) as unknown;
    return SelectRulesSchema.parse(raw);
  } catch (error) {
    throw new CicdError(
      `invalid ${rulesPath}: ${error instanceof Error ? error.message : String(error)}`,
      2,
    );
  }
}

function validateGitRef(label: 'base' | 'head', value: string): void {
  if (value === '' || value.startsWith('-') || /[\s\0]/.test(value)) {
    throw new CicdError(`invalid git ${label} ref: ${JSON.stringify(value)}`, 2);
  }
}

export async function selectTargets(
  repoPath: string,
  options: SelectOptions = {},
): Promise<SelectResult> {
  if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) {
    throw new CicdError(`repository path does not exist or is not a directory: ${repoPath}`, 2);
  }

  const rules = loadRepoRules(repoPath, options.rules);
  const fullRebuildPatterns = [
    ...DEFAULT_FULL_REBUILD_PATTERNS,
    ...(rules?.fullRebuildPatterns ?? []),
  ];

  let changedFiles: string[];
  let source: 'files' | 'git-diff';
  const base = options.base ?? 'origin/main';
  const head = options.head ?? 'HEAD';

  if (options.files !== undefined) {
    source = 'files';
    changedFiles = [
      ...new Set(options.files.map(normalizeRepoPath).filter((f) => f !== '' && f !== '.')),
    ].sort();
  } else {
    source = 'git-diff';
    validateGitRef('base', base);
    validateGitRef('head', head);
    const execRunner = options.execRunner ?? createExecRunner();
    const diffRange = `${base}...${head}`;
    const result = await execRunner.run(
      'git',
      ['-c', 'core.quotepath=false', 'diff', '--name-only', '--end-of-options', diffRange, '--'],
      {
        cwd: repoPath,
        redact: true,
      },
    );
    if (result.timedOut) {
      throw new CicdError(`git diff timed out for range '${diffRange}'`, 2);
    }
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || `exit code ${String(result.exitCode)}`;
      throw new CicdError(`git diff failed for range '${diffRange}': ${detail}`, 2);
    }
    if (result.stdoutTruncated) {
      throw new CicdError(`git diff output was truncated for range '${diffRange}'`, 2);
    }
    changedFiles = [
      ...new Set(
        result.stdout
          .split(/\r?\n/)
          .map(normalizeRepoPath)
          .filter((f) => f !== '' && f !== '.'),
      ),
    ].sort();
  }

  const allTargets = discoverTargets(repoPath, rules);
  const fullRebuildReasons: string[] = [];
  const matchedByTarget = new Map<string, string[]>();
  const unmatchedFiles: string[] = [];

  for (const file of changedFiles) {
    const isFullTrigger = fullRebuildPatterns.some((pattern) => matchPattern(file, pattern));
    if (isFullTrigger) {
      fullRebuildReasons.push(file);
    }

    let matchedAnyTarget = false;
    for (const target of allTargets) {
      if (target.paths.some((targetPath) => matchPattern(file, targetPath))) {
        const list = matchedByTarget.get(target.name) ?? [];
        list.push(file);
        matchedByTarget.set(target.name, list);
        matchedAnyTarget = true;
      }
    }

    if (!isFullTrigger && !matchedAnyTarget) {
      unmatchedFiles.push(file);
    }
  }

  const fullRebuild = fullRebuildReasons.length > 0;
  let selectedTargets: SelectedTarget[];
  let mode: 'full' | 'targeted' | 'none';

  if (changedFiles.length === 0) {
    mode = 'none';
    selectedTargets = [];
  } else if (fullRebuild) {
    mode = 'full';
    selectedTargets = allTargets.map((target) => ({
      name: target.name,
      paths: target.paths,
      matchedFiles: matchedByTarget.get(target.name) ?? [],
    }));
  } else if (matchedByTarget.size > 0) {
    mode = 'targeted';
    selectedTargets = allTargets
      .filter((target) => matchedByTarget.has(target.name))
      .map((target) => ({
        name: target.name,
        paths: target.paths,
        matchedFiles: matchedByTarget.get(target.name) ?? [],
      }));
  } else {
    mode = 'none';
    selectedTargets = [];
  }

  return {
    repoPath,
    source,
    ...(source === 'git-diff' ? { base, head } : {}),
    changedFiles,
    mode,
    fullRebuild,
    fullRebuildReasons,
    allTargets,
    selectedTargets,
    unmatchedFiles,
  };
}
