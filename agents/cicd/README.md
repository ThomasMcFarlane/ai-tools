# @ai-tools/cicd (`cicd-agent`)

Deterministic CI/CD workflow policy linter, diff-based workspace selector and workflow summary CLI.

## Commands

### `cicd-agent lint [repoPath]`

Lints `.github/workflows/*.{yml,yaml}` against reusable GitHub Actions hygiene rules:

- **Unpinned third-party actions** (`cicd/unpinned-action`): flags mutable branches (`@main`, `@master`, `@latest`) and, with `--require-pin-sha`, requires 40-character commit SHAs.
- **Permissions** (`cicd/missing-permissions`, `cicd/overly-broad-permissions`): requires explicit least-privilege `permissions:` blocks and rejects `write-all`.
- **PR concurrency** (`cicd/missing-concurrency`): requires `concurrency:` with `cancel-in-progress: true` on `pull_request` and `pull_request_target` workflows.
- **Untrusted interpolation** (`cicd/untrusted-interpolation`): flags `${{ github.event.* }}` and `${{ github.head_ref }}` expressions inside `run:` scripts.
- **Schedule and Dependabot policy** (`cicd/disallowed-cron`, `cicd/disallowed-dependabot`): optionally disallows `schedule:` triggers (`--no-cron`) and `.github/dependabot.yml` (`--no-dependabot`).
- **Always-running PR gate job** (`cicd/missing-gate-job`): requires a gate job with `needs:` and `if: always()` when pull request workflows use path-filtered jobs.

```sh
cicd-agent lint . --no-cron --no-dependabot --require-pin-sha --json
```

### `cicd-agent select [repoPath]`

Maps changed files (from `--files` or `git diff --name-only <base>...<head>`) to affected `package.json` workspaces or custom targets defined in `.cicd-agent.json`. Distinguishes full-rebuild triggers (root lockfiles, `tsconfig*.json`, workflow changes) from targeted workspace runs.

```sh
cicd-agent select . --base origin/main --head HEAD --json
cicd-agent select . --files packages/core/src/index.ts,docs/guide.md --json
```

Optional `.cicd-agent.json` ruleset:

```json
{
  "fullRebuildPatterns": ["scripts/build/**"],
  "targets": [{ "name": "docs-site", "paths": ["docs/**"] }]
}
```

### `cicd-agent summary [repoPath]`

Summarises workflow triggers, jobs, runners and matrix sizes for a repository.

```sh
cicd-agent summary . --json
```

### `cicd-agent learnings list|add`

Records and lists local learnings for the CI/CD agent. Override the local state directory with `AI_TOOLS_CICD_STATE_DIR`.

```sh
cicd-agent learnings add \
  --kind note \
  --site octo-org/hello-world \
  --key runner.cache \
  --value '"lockfile-hash"' \
  --evidence 'verified on example.com CI run' \
  --json

cicd-agent learnings list --json
```

## Exit codes

- `0`: success or all checks passed.
- `1`: policy violation or failed check.
- `2`: runtime error, invalid YAML or invalid arguments.
