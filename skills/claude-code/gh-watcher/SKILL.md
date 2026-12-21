---
name: gh-watcher
description: Use gh-watcher as the sole tool for pull request processing and monitoring, including checks, reviews, merges, closures and post-merge GitHub Actions runs.
---

# gh-watcher

**Use `gh-watcher` as the sole tool for pull request processing and monitoring, including checks, reviews, merges, closures and post-merge GitHub Actions runs.**
Start each wait as a background command with `--json`. Continue independent work during the wait, then hand the wait to the harness so T3 shows **Waiting** instead of **Working**. Receive the command's JSON and exit code on wake, then act on the result.

Do not use T3 `watch_pull_request`, T3 PR monitors, supplemental watches, other PR monitoring tools, `gh run watch`, `gh pr checks --watch`, sleep loops, manual status polling or any polling fallback. Never use a harness notification or another watcher alongside or in place of `gh-watcher`.

### Waiting in T3 Code (all providers)

To show **Waiting** in T3 Code, mark the background command with `t3_background_wait` and **end the turn** once independent work is done. Keeping the turn open forces **Working**.

- **Claude Code.** Start Bash with `run_in_background: true`. Call `t3_background_wait` with the task ID (load it with `ToolSearch` if deferred), then end the turn. T3 shows **Waiting** and wakes the thread when the command exits.
- **Gemini / Antigravity.** Start `run_command` with a short `WaitMsBeforeAsync` (such as `500`) so it runs in the background. If `t3_background_wait` is present, call it with the task ID. End the turn without polling so the harness wakes the thread on exit.
- **OpenCode, Cursor and ACP agents (Kimi, Z.AI, OpenCode Go).** Start the wait as a background shell command. Call `t3_background_wait` with the shell ID (or PID where supported), then end the turn. T3 shows **Waiting** and wakes the thread on exit.
- **Codex.** Start the wait as a background command. If `t3_background_wait` is available and accepts the command session ID, end the turn so T3 shows **Waiting** and wakes on exit. If `t3_background_wait` is unavailable or returns unsupported, keep the turn open and keep reading the command session handle until `gh-watcher` exits. Ending the turn without `t3_background_wait` kills the active command session and stops the watcher.
- **Grok and other harnesses.** Start the wait in the background. If `t3_background_wait` is available, call it with the task or shell ID and end the turn. Otherwise, end the turn if the harness wakes automatically on exit, or hold the turn open until the command finishes.

### Never stop a quiet or slow watch

Keep every active `gh-watcher` wait running until the watched PR or workflow reaches a terminal state (exit `0`, `1`, `2` for an unrecoverable error, or `3`), or the user explicitly asks to stop.

- Never stop, cancel, shorten or abandon an active watch because it is quiet, produces little or no output, or runs longer than expected.
- Long-running CI jobs and release matrices stay quiet for tens of minutes. Quiet waiting is normal and does not mean the watcher is stuck.
- Never pass `--timeout` to shorten a wait, and never end a turn early on a harness without `t3_background_wait`.

## Relay configuration

Use gh-watcher 0.7.0 or later for relay-only waits, and 0.9.0 or later for immediate wake on PR merge or close during `wait` and `follow`. Set `GH_WATCHER_EVENTS_URL` or pass `--events-url <url>`. Use `--repo OWNER/NAME` or set `GH_REPO`.

The CLI reads state only from the relay, with no GitHub polling from the client. The relay shares GitHub webhook data across waiters. For owners without webhooks, the relay can poll GitHub and returns a `warning` in the result. The CLI needs no authenticated `gh` session.

A wait never times out. Never pass `--timeout` to `wait`, `follow`, `pr wait` or `pr follow`: the command waits until the target reaches the state you need, and it retries an unreachable relay without end. Omit the removed polling flags `--source`, `--interval` and `--fallback-interval` from waits. A missing relay configuration fails immediately. If the relay is unreachable, the CLI retries only the relay, with back-off, until it answers.

## Wait for checks before merging

```sh
gh-watcher wait --repo octo-org/hello-world --pr 17 --json
```

The PR target follows the current head and keeps the latest run of each workflow. The aggregate includes Actions runs, checks from other apps and commit statuses. A target with no checks stays in state `none` until checks appear or the pull request is merged or closed.

For `--pr N`, and for `--branch B` when it resolves to a pull request, `wait` and `follow` watch both `/api/status` and `/api/pr-status` through the relay. If the pull request is merged or closed while checks are still pending, `wait` and `follow` end at once with exit code `3`. They also exit `3` at once if the pull request is already merged or closed at start. They never report exit `0` (CI success).

On exit `3`, the JSON output sets `state` to `"merged"` or `"closed"`. It also includes `pr`, `url`, `head_sha`, `merged_at`, `merged_by`, `merge_commit_sha`, `closed_at`, `checkedAt`, `source: "relay"`, and optional `relaySource` and `warning`. Absent merge fields, and merge fields on a pull request closed without merge, are `null`.

## Follow each Actions run to completion

For CI or releases you own, wait for each exact Actions run, including post-merge publication, release, promotion and deployment.

```sh
gh-watcher status --repo octo-org/hello-world --commit "$SHA" --json
gh-watcher wait --repo octo-org/hello-world --run 123456789 --json
```

Use the full 40-character SHA of the commit that triggers the workflow. Read `runs[].databaseId`, `workflowName` and `url` from the status report. Start a wait for each relevant run ID. The `status` command returns exit `0` for any report, so read its `state`.

If no run exists yet, start a wait on the full SHA.

```sh
gh-watcher wait --repo octo-org/hello-world --commit "$SHA" --json
```

After that wait resolves, use `status --commit` to identify the runs and wait for each exact ID. The commit wait can finish when other checks finish. Keep any expected workflow pending until you confirm its run result. Report each outcome with the run link. For deployments, separately verify the live version and service health at the deployed endpoint.

## Wait for pull request lifecycle events

```sh
gh-watcher pr wait --repo octo-org/hello-world --pr 17 --on merged,closed --json
gh-watcher pr wait --repo octo-org/hello-world --pr 17 --on review,comment --since "$ACTED_AT" --json
gh-watcher pr wait --repo octo-org/hello-world --branch feature/example --on opened --json
```

- Use one of `--pr` and `--branch`. To read a single snapshot, use `gh-watcher pr status` with the same target and `--json`.
- Separate event kinds with commas. The kinds are `opened`, `reopened`, `closed`, `merged`, `draft`, `ready`, `comment`, `review`, `review_comment`, `push` and `review_decision`. The default `--on` is `any`, which includes `merged` and `closed`.
- Unless `--changes-only` is set, `pr wait` returns at once when the pull request is already merged or closed, including with `--on any`. Other initial states match only when named explicitly. All requests go through the relay with no GitHub polling from the client.
- Set `--since` to the ISO 8601 time before you act to include comments and reviews that arrive before the wait starts.
- Read `events` and `pr` from the JSON. Check the event kind and review state before acting.

## Act on the wait result

| Exit  | Meaning                                                                    | Action                                                                                                                                                              |
| ----- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`   | Checks succeeded or a requested PR event matched                           | Read the JSON and continue.                                                                                                                                         |
| `1`   | A check failed (`wait`)                                                    | Read `failedSteps` and `failedChecks`. Report the failure and fix it if you own it.                                                                                 |
| `2`   | Command or relay error                                                     | Read the JSON error or stderr. Correct invalid arguments or report the relay defect.                                                                                |
| `3`   | Pull request merged or closed before checks finished (`wait` and `follow`) | Read `state`, `merged_at`, `merged_by` and `merge_commit_sha` (or `closed_at`). Stop waiting on PR checks. If merged, follow post-merge runs on `merge_commit_sha`. |
| `124` | Only with an explicit `--timeout`: the limit ended first                   | Do not pass `--timeout`. Start the wait again without it.                                                                                                           |

## Persistent watches

For monitoring beyond one session, `gh-watcher watch add` registers a persistent watch. Its `--interval` option sets how often the daemon reads the relay. A `notify:*` hook launches a separate agent session and requires a request for that follow-up. Stop the watch daemon and remove the watch when its work ends.

See the command and hook reference in [the gh-watcher README](https://github.com/ThomasMcFarlane/ai-tools/blob/main/tools/gh-watcher/README.md).
