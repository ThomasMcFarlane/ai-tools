import { createExecRunner, type EvidenceFinding, type ExecRunner } from '@ai-tools/agent-kit';
import { scanLinesForSast } from './sast.js';
import { scanLinesForSecrets, type NumberedLine } from './secrets.js';
import { SecurityError } from './types.js';

export interface DiffFileAdditions {
  path: string;
  addedLines: NumberedLine[];
}

const HUNK_HEADER_PATTERN = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function stripDiffPrefix(rawPath: string): string {
  const cleaned = rawPath.split('\t')[0]?.trim() ?? rawPath.trim();
  if (cleaned.startsWith('b/')) {
    return cleaned.slice(2);
  }
  return cleaned;
}

function validateGitRef(label: 'base' | 'head', ref: string): string {
  if (ref.trim().length === 0 || /\s/.test(ref)) {
    throw new SecurityError(
      `invalid git ${label} ref: ref must not be empty or contain whitespace`,
      2,
    );
  }
  for (let i = 0; i < ref.length; i += 1) {
    const code = ref.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new SecurityError(
        `invalid git ${label} ref: ref must not contain control characters`,
        2,
      );
    }
  }
  if (ref.startsWith('-')) {
    throw new SecurityError(`invalid git ${label} ref '${ref}': ref must not start with '-'`, 2);
  }
  return ref;
}

export function parseUnifiedDiff(diffText: string): DiffFileAdditions[] {
  const filesByPath = new Map<string, NumberedLine[]>();
  let currentPath: string | null = null;
  let currentNewLine = 0;
  let remainingOld = 0;
  let remainingNew = 0;
  let inHunk = false;

  const lines = diffText.split(/\r?\n/);
  for (const rawLine of lines) {
    if (inHunk) {
      if (rawLine.startsWith('+')) {
        if (currentPath !== null) {
          filesByPath.get(currentPath)?.push({
            line: currentNewLine,
            text: rawLine.slice(1),
          });
        }
        currentNewLine += 1;
        if (remainingNew > 0) remainingNew -= 1;
        if (remainingOld === 0 && remainingNew === 0) {
          inHunk = false;
        }
        continue;
      }
      if (rawLine.startsWith('-')) {
        if (remainingOld > 0) remainingOld -= 1;
        if (remainingOld === 0 && remainingNew === 0) {
          inHunk = false;
        }
        continue;
      }
      if (rawLine.startsWith(' ')) {
        currentNewLine += 1;
        if (remainingOld > 0) remainingOld -= 1;
        if (remainingNew > 0) remainingNew -= 1;
        if (remainingOld === 0 && remainingNew === 0) {
          inHunk = false;
        }
        continue;
      }
      if (rawLine.startsWith('\\')) {
        continue;
      }
      inHunk = false;
    }

    if (rawLine.startsWith('diff --git ')) {
      currentPath = null;
      inHunk = false;
      continue;
    }

    if (rawLine.startsWith('+++ ')) {
      const target = rawLine.slice(4).trim();
      if (target === '/dev/null') {
        currentPath = null;
      } else {
        currentPath = stripDiffPrefix(target);
        if (!filesByPath.has(currentPath)) {
          filesByPath.set(currentPath, []);
        }
      }
      inHunk = false;
      continue;
    }

    if (rawLine.startsWith('--- ')) {
      continue;
    }

    const hunkMatch = HUNK_HEADER_PATTERN.exec(rawLine);
    if (hunkMatch !== null) {
      remainingOld = hunkMatch[1] !== undefined ? Number(hunkMatch[1]) : 1;
      currentNewLine = Number(hunkMatch[2]);
      remainingNew = hunkMatch[3] !== undefined ? Number(hunkMatch[3]) : 1;
      inHunk = remainingOld > 0 || remainingNew > 0;
      continue;
    }
  }

  const out: DiffFileAdditions[] = [];
  for (const [path, addedLines] of filesByPath.entries()) {
    if (addedLines.length > 0) {
      out.push({ path, addedLines });
    }
  }
  return out;
}

export interface ScanDiffOptions {
  cwd?: string;
  base?: string;
  head?: string;
  diffText?: string;
  execRunner?: ExecRunner;
  timeoutMs?: number;
}

export interface ScanDiffResult {
  filesScanned: number;
  addedLineCount: number;
  secretFindings: EvidenceFinding[];
  sastFindings: EvidenceFinding[];
  targetLabel: string;
}

export async function scanDiff(opts: ScanDiffOptions = {}): Promise<ScanDiffResult> {
  let diffText = opts.diffText;
  let targetLabel = 'diff';

  if (diffText === undefined) {
    const execRunner = opts.execRunner ?? createExecRunner();
    const args: string[] = [
      'diff',
      '--unified=0',
      '--no-color',
      '--no-ext-diff',
      '--end-of-options',
    ];
    const baseRef = opts.base !== undefined ? validateGitRef('base', opts.base) : undefined;
    const headRef = opts.head !== undefined ? validateGitRef('head', opts.head) : undefined;
    if (baseRef !== undefined && headRef !== undefined) {
      args.push(`${baseRef}...${headRef}`);
      targetLabel = `${baseRef}...${headRef}`;
    } else if (baseRef !== undefined) {
      args.push(baseRef);
      targetLabel = `${baseRef}..WORKTREE`;
    } else if (headRef !== undefined) {
      args.push(headRef);
      targetLabel = headRef;
    } else {
      targetLabel = 'working-tree';
    }
    args.push('--');

    let result;
    try {
      result = await execRunner.run('git', args, {
        cwd: opts.cwd,
        timeoutMs: opts.timeoutMs,
        redact: false,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new SecurityError(`failed to execute git diff: ${msg}`, 2);
    }

    if (result.timedOut) {
      throw new SecurityError('git diff timed out', 2);
    }

    if (result.exitCode !== 0) {
      const detail = result.stderr.trim();
      throw new SecurityError(
        `git diff failed with exit code ${result.exitCode ?? 'unknown'}${detail ? `: ${detail}` : ''}`,
        2,
      );
    }

    diffText = result.stdout;
  }

  const parsedFiles = parseUnifiedDiff(diffText);
  const secretFindings: EvidenceFinding[] = [];
  const sastFindings: EvidenceFinding[] = [];
  let addedLineCount = 0;

  for (const file of parsedFiles) {
    addedLineCount += file.addedLines.length;
    secretFindings.push(...scanLinesForSecrets(file.path, file.addedLines));
    sastFindings.push(...scanLinesForSast(file.path, file.addedLines));
  }

  return {
    filesScanned: parsedFiles.length,
    addedLineCount,
    secretFindings,
    sastFindings,
    targetLabel,
  };
}
