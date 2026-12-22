import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvidenceEnvelopeSchema } from '@ai-tools/agent-kit';
import { afterEach, describe, expect, it } from 'vitest';
import { runSummary } from '../src/core/runner.js';

const tempDirs: string[] = [];

function createFixtureRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'cicd-summary-'));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const FIXED_NOW = () => new Date('2026-01-15T12:00:00.000Z');

describe('workflow summary extractor', () => {
  it('summarises triggers, jobs, runners and matrix sizes accurately', () => {
    const repo = createFixtureRepo({
      '.github/workflows/ci.yml': `name: CI
on:
  push:
    branches: [main]
  pull_request:
permissions:
  contents: read
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: npm run lint
  test:
    needs: lint
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
        node: [20, 22]
        exclude:
          - os: macos-latest
            node: 20
        include:
          - os: windows-latest
            node: 22
    steps:
      - run: npm test
`,
      '.github/workflows/release.yaml': `name: Release
on: workflow_dispatch
jobs:
  publish:
    runs-on: [self-hosted, linux]
    steps:
      - run: echo release
`,
    });

    const result = runSummary(repo, { now: FIXED_NOW });
    expect(result.exitCode).toBe(0);
    expect(result.envelope.status).toBe('pass');
    expect(() => EvidenceEnvelopeSchema.parse(result.envelope)).not.toThrow();

    expect(result.data?.workflowCount).toBe(2);
    expect(result.data?.totalJobs).toBe(3);
    // lint (1) + test (2*2 - 1 + 1 = 4) + publish (1) = 6
    expect(result.data?.totalMatrixJobs).toBe(6);
    expect(result.data?.uniqueTriggers).toEqual(['pull_request', 'push', 'workflow_dispatch']);
    expect(result.data?.uniqueRunners).toContain('ubuntu-latest');
    expect(result.data?.uniqueRunners).toContain('self-hosted');
  });

  it('returns exit code 2 when a workflow contains invalid YAML', () => {
    const repo = createFixtureRepo({
      '.github/workflows/bad.yml': `name: Bad\non: [push\n`,
    });
    const result = runSummary(repo, { now: FIXED_NOW });
    expect(result.exitCode).toBe(2);
    expect(result.envelope.status).toBe('error');
    expect(() => EvidenceEnvelopeSchema.parse(result.envelope)).not.toThrow();
  });

  it('evaluates partial matrix excludes and post-exclude re-includes accurately', () => {
    const repo = createFixtureRepo({
      '.github/workflows/matrix.yml': `name: Matrix
on: [push]
jobs:
  test:
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
        node: [20, 22, 24]
        exclude:
          - os: macos-latest
        include:
          - os: macos-latest
            node: 22
          - os: ubuntu-latest
            node: 20
            experimental: true
    steps:
      - run: npm test
`,
    });

    const result = runSummary(repo, { now: FIXED_NOW });
    expect(result.exitCode).toBe(0);
    // 2*3 = 6 base, exclude all 3 macos-latest -> 3, re-include (macos-latest, 22) -> 4,
    // augmenting existing (ubuntu-latest, 20) adds 0 -> total 4
    expect(result.data?.totalMatrixJobs).toBe(4);
  });
});
