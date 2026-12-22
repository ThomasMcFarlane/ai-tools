# `@ai-tools/security` (`security-agent`)

Deterministic security scanning agent CLI for leaked secrets, static code and configuration patterns, git diffs and dependency audits.

Every scanning command returns a validated `EvidenceEnvelope` (schema version `1.0` from `@ai-tools/agent-kit`) with secrets redacted before output.

## Commands

```sh
security-agent scan [path] [--deps] [--fail-on <severity>] [--json]
security-agent diff [--base <ref>] [--head <ref>] [--fail-on <severity>] [--json]
security-agent secrets [path] [--fail-on <severity>] [--json]
security-agent deps [path] [--fail-on <severity>] [--json]
security-agent learnings list [--site <id>] [--state-dir <dir>] [--memory-dir <dir>] [--json]
security-agent learnings add --kind <kind> --key <key> --value <json> [--site <id>] [--expires <when>] [--evidence <text>] [--json]
```

## Examples

Scan a repository for secrets and static issues:

```sh
security-agent scan . --fail-on high --json
```

Scan only added lines in a pull request diff for `octo-org/hello-world`:

```sh
security-agent diff --base origin/main --head HEAD --json
```

Check lockfiles and run installed dependency audit tools (`npm audit`, `cargo audit`, `pip-audit`):

```sh
security-agent deps . --json
```

Record a repository-specific security learning:

```sh
security-agent learnings add \
  --kind note \
  --site octo-org/hello-world \
  --key docs.example-host \
  --value '"example.com fixtures are synthetic"' \
  --json
```

## Exit codes

- `0`: pass (no findings at or above `--fail-on`, default `high`).
- `1`: fail (one or more findings at or above `--fail-on`).
- `2`: error (invalid arguments, missing target path, or failed tool invocation).

## State directory

Learnings are stored under the XDG state directory (`ai-tools/agents/security`) and can be overridden with `AI_TOOLS_SECURITY_STATE_DIR` or `--state-dir`.
