import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvidenceEnvelopeSchema } from '@ai-tools/agent-kit';
import { afterEach, describe, expect, it } from 'vitest';
import { runLint } from '../src/core/runner.js';

const tempDirs: string[] = [];

function createFixtureRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'cicd-lint-'));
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

describe('workflow policy linter', () => {
  it('passes a compliant PR workflow with exit code 0 and valid EvidenceEnvelope', () => {
    const repo = createFixtureRepo({
      '.github/workflows/ci.yml': `name: CI
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  changes:
    runs-on: ubuntu-latest
    outputs:
      pkg: \${{ steps.filter.outputs.pkg }}
    steps:
      - uses: actions/checkout@v4
      - id: filter
        uses: dorny/paths-filter@v3
        with:
          filters: |
            pkg:
              - 'packages/**'
  test:
    needs: changes
    if: needs.changes.outputs.pkg == 'true'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: ./actions/local-helper
      - env:
          PR_TITLE: \${{ github.event.pull_request.title }}
        run: echo "$PR_TITLE"
  gate:
    needs: [changes, test]
    if: always()
    runs-on: ubuntu-latest
    steps:
      - run: echo "gate ok"
`,
    });

    const result = runLint(repo, {}, { now: FIXED_NOW });
    expect(result.exitCode).toBe(0);
    expect(result.envelope.status).toBe('pass');
    expect(result.envelope.findings).toHaveLength(0);
    expect(() => EvidenceEnvelopeSchema.parse(result.envelope)).not.toThrow();
  });

  it('flags unpinned third-party actions and enforces --require-pin-sha', () => {
    const repo = createFixtureRepo({
      '.github/workflows/ci.yml': `name: CI
on: [push]
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@main
      - uses: octo-org/hello-world@v2
      - uses: docker://alpine:latest
`,
    });

    const defaultResult = runLint(repo, {}, { now: FIXED_NOW });
    expect(defaultResult.exitCode).toBe(1);
    const unpinned = defaultResult.envelope.findings.filter(
      (f) => f.ruleId === 'cicd/unpinned-action',
    );
    expect(unpinned).toHaveLength(2);

    const shaResult = runLint(repo, { requirePinSha: true }, { now: FIXED_NOW });
    expect(shaResult.exitCode).toBe(1);
    const shaUnpinned = shaResult.envelope.findings.filter(
      (f) => f.ruleId === 'cicd/unpinned-action',
    );
    expect(shaUnpinned).toHaveLength(3);

    const pinnedRepo = createFixtureRepo({
      '.github/workflows/ci.yml': `name: CI
on: [push]
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683
`,
    });
    const pinnedResult = runLint(pinnedRepo, { requirePinSha: true }, { now: FIXED_NOW });
    expect(pinnedResult.exitCode).toBe(0);
  });

  it('flags missing permissions and overly broad write-all permissions', () => {
    const missingPermRepo = createFixtureRepo({
      '.github/workflows/missing.yml': `name: Missing
on: [push]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
`,
    });
    const missingRes = runLint(missingPermRepo, {}, { now: FIXED_NOW });
    expect(missingRes.exitCode).toBe(1);
    expect(missingRes.envelope.findings.some((f) => f.ruleId === 'cicd/missing-permissions')).toBe(
      true,
    );

    const writeAllRepo = createFixtureRepo({
      '.github/workflows/broad.yml': `name: Broad
on: [push]
permissions: write-all
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
`,
    });
    const broadRes = runLint(writeAllRepo, {}, { now: FIXED_NOW });
    expect(broadRes.exitCode).toBe(1);
    expect(
      broadRes.envelope.findings.some((f) => f.ruleId === 'cicd/overly-broad-permissions'),
    ).toBe(true);
  });

  it('flags missing concurrency cancellation on PR workflows', () => {
    const repo = createFixtureRepo({
      '.github/workflows/pr.yml': `name: PR
on: [pull_request]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
`,
    });
    const result = runLint(repo, {}, { now: FIXED_NOW });
    expect(result.exitCode).toBe(1);
    expect(result.envelope.findings.some((f) => f.ruleId === 'cicd/missing-concurrency')).toBe(
      true,
    );
  });

  it('flags untrusted github.event.* interpolation in run scripts', () => {
    const repo = createFixtureRepo({
      '.github/workflows/inject.yml': `name: Inject
on: [pull_request]
permissions:
  contents: read
concurrency:
  group: pr-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  greet:
    runs-on: ubuntu-latest
    steps:
      - run: echo "Title is \${{ github.event.pull_request.title }}"
`,
    });
    const result = runLint(repo, {}, { now: FIXED_NOW });
    expect(result.exitCode).toBe(1);
    const finding = result.envelope.findings.find(
      (f) => f.ruleId === 'cicd/untrusted-interpolation',
    );
    expect(finding).toBeDefined();
    expect(finding?.severity).toBe('critical');
    expect(finding?.location?.line).toBeGreaterThan(0);
  });

  it('enforces --no-cron and --no-dependabot policy flags', () => {
    const repo = createFixtureRepo({
      '.github/dependabot.yml': `version: 2
updates: []
`,
      '.github/workflows/nightly.yml': `name: Nightly
on:
  schedule:
    - cron: '0 2 * * *'
permissions:
  contents: read
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
    });

    const allowed = runLint(repo, {}, { now: FIXED_NOW });
    expect(allowed.exitCode).toBe(0);

    const restricted = runLint(repo, { noCron: true, noDependabot: true }, { now: FIXED_NOW });
    expect(restricted.exitCode).toBe(1);
    expect(restricted.envelope.findings.some((f) => f.ruleId === 'cicd/disallowed-cron')).toBe(
      true,
    );
    expect(
      restricted.envelope.findings.some((f) => f.ruleId === 'cicd/disallowed-dependabot'),
    ).toBe(true);
  });

  it('flags missing gate job on path-filtered PR workflows', () => {
    const triggerFilteredRepo = createFixtureRepo({
      '.github/workflows/filtered.yml': `name: Filtered
on:
  pull_request:
    paths:
      - 'packages/**'
permissions:
  contents: read
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: echo test
`,
    });
    const triggerRes = runLint(triggerFilteredRepo, {}, { now: FIXED_NOW });
    expect(triggerRes.exitCode).toBe(1);
    expect(triggerRes.envelope.findings.some((f) => f.ruleId === 'cicd/missing-gate-job')).toBe(
      true,
    );

    const jobFilteredRepo = createFixtureRepo({
      '.github/workflows/filtered-jobs.yml': `name: Filtered Jobs
on: [pull_request]
permissions:
  contents: read
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  changes:
    runs-on: ubuntu-latest
    steps:
      - uses: dorny/paths-filter@v3
  test:
    needs: changes
    if: needs.changes.outputs.app == 'true'
    runs-on: ubuntu-latest
    steps:
      - run: echo test
`,
    });
    const jobRes = runLint(jobFilteredRepo, {}, { now: FIXED_NOW });
    expect(jobRes.exitCode).toBe(1);
    expect(jobRes.envelope.findings.some((f) => f.ruleId === 'cicd/missing-gate-job')).toBe(true);
  });

  it('returns exit code 2 on invalid YAML or missing repository path', () => {
    const badYamlRepo = createFixtureRepo({
      '.github/workflows/broken.yml': `name: Broken\non: [push\njobs:\n  test:\n`,
    });
    const badRes = runLint(badYamlRepo, {}, { now: FIXED_NOW });
    expect(badRes.exitCode).toBe(2);
    expect(badRes.envelope.status).toBe('error');
    expect(() => EvidenceEnvelopeSchema.parse(badRes.envelope)).not.toThrow();

    const missingRes = runLint(join(badYamlRepo, 'does-not-exist'), {}, { now: FIXED_NOW });
    expect(missingRes.exitCode).toBe(2);
    expect(missingRes.envelope.status).toBe('error');
    expect(() => EvidenceEnvelopeSchema.parse(missingRes.envelope)).not.toThrow();
  });

  it('flags untagged docker:// actions including registries with host ports', () => {
    const repo = createFixtureRepo({
      '.github/workflows/docker.yml': `name: Docker
on: [push]
permissions:
  contents: read
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - uses: docker://alpine
      - uses: docker://ghcr.io:5000/org/app
      - uses: docker://ghcr.io:5000/org/app:latest
      - uses: docker://ghcr.io:5000/org/app:1.2.3
`,
    });

    const result = runLint(repo, {}, { now: FIXED_NOW });
    expect(result.exitCode).toBe(1);
    const unpinned = result.envelope.findings.filter((f) => f.ruleId === 'cicd/unpinned-action');
    expect(unpinned).toHaveLength(3);
    expect(unpinned.map((f) => f.snippet)).toEqual([
      'uses: docker://alpine',
      'uses: docker://ghcr.io:5000/org/app',
      'uses: docker://ghcr.io:5000/org/app:latest',
    ]);
  });

  it('treats null permissions as missing and preserves bracketed untrusted expressions', () => {
    const repo = createFixtureRepo({
      '.github/workflows/edge.yml': `name: Edge
on: [push]
permissions:
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: echo "\${{ github.event.commits[0] }}"
`,
    });
    mkdirSync(join(repo, '.github', 'workflows', 'subdir.yml'), { recursive: true });

    const result = runLint(repo, {}, { now: FIXED_NOW });
    expect(result.exitCode).toBe(1);
    expect(result.envelope.findings.some((f) => f.ruleId === 'cicd/missing-permissions')).toBe(
      true,
    );
    const interp = result.envelope.findings.find(
      (f) => f.ruleId === 'cicd/untrusted-interpolation',
    );
    expect(interp?.message).toContain("'github.event.commits[0]'");
  });
});
