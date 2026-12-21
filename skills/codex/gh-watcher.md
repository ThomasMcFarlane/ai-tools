# gh-watcher

**Use `gh-watcher` as the sole tool for pull request processing and monitoring, including checks, reviews, merges, closures and post-merge GitHub Actions runs.**
Start each wait as a background command with `--json`. Continue independent work during the wait, then receive the command's JSON and exit code before you act on the result.

Do not use T3 `watch_pull_request`, T3 PR monitors, supplemental watches, other PR monitoring tools, `gh run watch`, `gh pr checks --watch`, sleep loops, manual status polling or any polling fallback. Never use a harness notification or another watcher alongside or in place of `gh-watcher`.

In T3 Code, start the wait as a background command. If `t3_background_wait` is available and accepts the command session ID, call it and **end the turn** so T3 shows **Waiting** and wakes the thread when the command exits. If `t3_background_wait` is unavailable or returns unsupported, keep the turn open and keep reading the command session handle until `gh-watcher` exits. Ending the turn without `t3_background_wait` kills the active command session and stops the watcher.

**Never stop, cancel, shorten or abandon an active watch because it is quiet, produces little or no output, or runs slowly.** Long-running CI jobs and release matrices stay quiet for tens of minutes. Keep every active watch running until the watched PR or workflow reaches a terminal state (exit `0`, `1`, `2` unrecoverable, or `3`), or the user explicitly asks to stop. Never pass `--timeout`.

Use gh-watcher 0.7.0 or later for relay-only waits, and 0.9.0 or later for immediate wake on PR merge or close during `wait` and `follow`. Configure the relay with `GH_WATCHER_EVENTS_URL` or `--events-url <url>`. All requests go through the relay with no GitHub polling from the client.

## Commands

Wait for PR checks before merging. For `--pr N`, and for `--branch B` when it resolves to a pull request, `wait` and `follow` watch both `/api/status` and `/api/pr-status` through the relay. If the pull request is merged or closed while checks are pending, they end at once with exit `3`. They also exit `3` at once if the pull request is already merged or closed at start. They never report exit `0`.

```sh
gh-watcher wait --repo octo-org/hello-world --pr 17 --json
```

For each Actions run you own, including post-merge publication, release, promotion and deployment, find its ID in `runs[].databaseId`. Use the full 40-character SHA of the triggering commit.

```sh
gh-watcher status --repo octo-org/hello-world --commit "$SHA" --json
gh-watcher wait --repo octo-org/hello-world --run 123456789 --json
```

If no run exists yet, start a commit wait. After it resolves, identify and wait for each exact run. Report each result with its run link. Verify the live deployment separately when applicable.

```sh
gh-watcher wait --repo octo-org/hello-world --commit "$SHA" --json
```

For lifecycle events, use `pr wait`. The default `--on` is `any`, which includes `merged` and `closed`. Unless `--changes-only` is set, `pr wait` returns at once when the pull request is already merged or closed. Use `--since` with an ISO 8601 time to include reviews and comments since you acted.

```sh
gh-watcher pr wait --repo octo-org/hello-world --pr 17 --on merged,closed --json
gh-watcher pr wait --repo octo-org/hello-world --pr 17 --on review,comment --since "$ACTED_AT" --json
gh-watcher pr wait --repo octo-org/hello-world --branch feature/example --on opened --json
```

## Results

- `0`: checks succeeded or the PR event matched. Read the JSON and continue.
- `1`: a check failed. Read `failedSteps` and `failedChecks`, then fix the failure if you own it.
- `2`: command or relay error. Correct invalid arguments or report the relay defect.
- `3`: pull request was merged or closed before checks finished (never reported as `0`). JSON has `state` (`"merged"` or `"closed"`), `pr`, `url`, `head_sha`, `merged_at`, `merged_by`, `merge_commit_sha`, `closed_at`, `checkedAt`, `source: "relay"`, and optional `relaySource` and `warning`. Absent merge fields, and merge fields when closed without merge, are `null`. Read `state`, `merged_at`, `merged_by` and `merge_commit_sha` (or `closed_at`), and stop waiting on PR checks. If merged, follow post-merge runs on `merge_commit_sha` if needed.
- `124`: only with an explicit `--timeout`. Never pass `--timeout`: a wait never times out. Start the wait again without it.

`status` exits `0` for any report. Read its `state`. A persistent watch can send notifications, but the active session must receive its background wait result.

See the [canonical gh-watcher skill](https://github.com/ThomasMcFarlane/ai-tools/blob/main/skills/claude-code/gh-watcher/SKILL.md) for event kinds and persistent watches.
