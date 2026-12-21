import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const SKILL_FILES = [
  'skills/claude-code/gh-watcher/SKILL.md',
  'skills/codex/gh-watcher.md',
  'skills/opencode/gh-watcher.md',
  'skills/generic/AGENTS.md.snippet.md',
];

const COMPETING_MONITOR_PATTERNS = [
  /watch_pull_request[^.\n]*\bcan supplement\b/i,
  /notifications?\s+can\s+supplement/i,
  /supplement\s+the\s+(?:command|wait)/i,
  /never\s+use\s+(?:a\s+notification|them)\s+(?:in\s+place\s+of|as\s+the\s+sole\s+trigger)/i,
];

describe('gh-watcher skill sole-tool guard', () => {
  for (const relPath of SKILL_FILES) {
    it(`${relPath} makes gh-watcher the sole PR monitoring tool and forbids competing monitors`, () => {
      const content = readFileSync(resolve(REPO_ROOT, relPath), 'utf8');
      expect(content).toMatch(
        /sole tool for pull request processing and monitoring, including checks, reviews, merges, closures and post-merge GitHub Actions runs/i,
      );
      expect(content).toMatch(
        /Do not use T3 `watch_pull_request`, T3 PR monitors, supplemental watches, other PR monitoring tools/i,
      );
      for (const pattern of COMPETING_MONITOR_PATTERNS) {
        expect(content).not.toMatch(pattern);
      }
    });
  }
});
