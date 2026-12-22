import { createExecRunner, type EvidenceFinding, type ExecRunner } from '@ai-tools/agent-kit';
import { scanLinesForSast } from './sast.js';
import { scanLinesForSecrets, type NumberedLine } from './secrets.js';
import { SecurityError } from './types.js';

export interface DiffFileAdditions {
  path: string;
  addedLines: NumberedLine[];
}

const HUNK_HEADER_PATTERN = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function stripDiffPrefix(rawPath: string): string {
  const cleaned = rawPath.split('\t')[0]?.trim() ?? rawPath.trim();
  if (cleaned.startsWith('b/')) {
    return cleaned.slice(2);
  }
  return cleaned;
}

export function parseUnifiedDiff(diffText: string): DiffFileAdditions[] {
  const filesByPath = new Map<string, NumberedLine[]>();
  let currentPath: string | null = null;
  let currentNewLine = 0;
  let inHunk = false;

  const lines = diffText.split(/\r?\n/);
  for (const rawLine of lines) {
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
      currentNewLine = Number(hunkMatch[1]);
      inHunk = true;
      continue;
    }

    if (!inHunk || currentPath === null) {
      continue;
    }

    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      filesByPath.get(currentPath)?.push({
        line: currentNewLine,
        text: rawLine.slice(1),
      });
      currentNewLine += 1;
    } else if (rawLine.startsWith(' ')) {
      currentNewLine += 1;
    } else if (rawLine.startsWith('-') || rawLine.startsWith('\\')) {
      // Removed line or "\ No newline at end of file": do not advance new-file line counter.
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
    const args: string[] = ['diff', '--unified=0', '--no-color'];
    if (opts.base !== undefined && opts.head !== undefined) {
      args.push(`${opts.base}...${opts.head}`);
      targetLabel = `${opts.base}...${opts.head}`;
    } else if (opts.base !== undefined) {
      args.push(opts.base);
      targetLabel = `${opts.base}..WORKTREE`;
    } else if (opts.head !== undefined) {
      args.push(opts.head);
      targetLabel = opts.head;
    } else {
      targetLabel = 'working-tree';
    }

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
