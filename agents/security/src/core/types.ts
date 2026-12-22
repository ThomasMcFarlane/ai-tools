import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type { Severity } from '@ai-tools/agent-kit';

export const AGENT_NAME = 'security';

export const SEVERITY_ORDER: readonly Severity[] = ['info', 'low', 'medium', 'high', 'critical'];

export const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

export function isSeverity(value: string): value is Severity {
  return (SEVERITY_ORDER as readonly string[]).includes(value);
}

export function meetsSeverity(actual: Severity, threshold: Severity): boolean {
  return SEVERITY_RANK[actual] >= SEVERITY_RANK[threshold];
}

export class SecurityError extends Error {
  readonly exitCode: 1 | 2;

  constructor(message: string, exitCode: 1 | 2 = 2) {
    super(message);
    this.name = 'SecurityError';
    this.exitCode = exitCode;
  }
}

export const DEFAULT_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
]);

export const MAX_SCAN_FILE_BYTES = 1024 * 1024;
export const MAX_SCAN_LINE_CHARS = 8_192;

export interface ScannableFile {
  absPath: string;
  relPath: string;
  content: string;
}

export interface CollectFilesResult {
  files: ScannableFile[];
  skippedBinary: number;
  skippedLarge: number;
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 4_096);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function normaliseRelPath(filePath: string): string {
  return filePath.split('\\').join('/');
}

export function collectTargetFiles(
  targetPath: string,
  opts: { maxFileBytes?: number; ignoredDirs?: ReadonlySet<string>; baseDir?: string } = {},
): CollectFilesResult {
  if (!existsSync(targetPath)) {
    throw new SecurityError(`target path does not exist: ${targetPath}`, 2);
  }
  const maxFileBytes = opts.maxFileBytes ?? MAX_SCAN_FILE_BYTES;
  const ignoredDirs = opts.ignoredDirs ?? DEFAULT_IGNORED_DIRS;
  const files: ScannableFile[] = [];
  let skippedBinary = 0;
  let skippedLarge = 0;

  const stat = statSync(targetPath);
  if (stat.isFile()) {
    if (stat.size > maxFileBytes) {
      return { files: [], skippedBinary: 0, skippedLarge: 1 };
    }
    const raw = readFileSync(targetPath);
    if (isBinaryBuffer(raw)) {
      return { files: [], skippedBinary: 1, skippedLarge: 0 };
    }
    const baseDir = opts.baseDir ?? process.cwd();
    const rel = relative(baseDir, targetPath);
    const relPath =
      rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
        ? normaliseRelPath(rel)
        : normaliseRelPath(targetPath);
    return {
      files: [{ absPath: targetPath, relPath, content: raw.toString('utf8') }],
      skippedBinary: 0,
      skippedLarge: 0,
    };
  }

  if (!stat.isDirectory()) {
    throw new SecurityError(`target path is neither a file nor a directory: ${targetPath}`, 2);
  }

  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (ignoredDirs.has(entry.name)) continue;
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      let fileStat;
      try {
        fileStat = statSync(fullPath);
      } catch {
        continue;
      }
      if (fileStat.size > maxFileBytes) {
        skippedLarge += 1;
        continue;
      }
      let raw: Buffer;
      try {
        raw = readFileSync(fullPath);
      } catch {
        continue;
      }
      if (isBinaryBuffer(raw)) {
        skippedBinary += 1;
        continue;
      }
      files.push({
        absPath: fullPath,
        relPath: normaliseRelPath(relative(targetPath, fullPath)),
        content: raw.toString('utf8'),
      });
    }
  };

  walk(targetPath);
  return { files, skippedBinary, skippedLarge };
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function makeFindingId(
  ruleId: string,
  path: string | undefined,
  line: number | undefined,
  discriminator = '',
): string {
  const hash = createHash('sha256')
    .update(`${ruleId}\0${path ?? ''}\0${line ?? ''}\0${discriminator}`)
    .digest('hex')
    .slice(0, 12);
  return `${ruleId}:${hash}`;
}

export function trimSnippet(line: string, maxLength = 200): string {
  const cleaned = line.trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength - 3)}...`;
}
