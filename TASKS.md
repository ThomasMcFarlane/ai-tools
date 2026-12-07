# Tasks

## 1. dns-checker
ETA: 2026-11-30 18:00 ICT

| ID | Task | Status | Owner | Branch | Depends | ETA | Notes |
|---|---|---|---|---|---|---|---|
| 1 | Worldwide resolver locations like dnschecker.org | done | claude | dns-checker-world-locations | | 2026-10-20 18:00 ICT | dns-checker `-r` only has the presets cloudflare, google, quad9, opendns, adguard and yandex (tools/dns-checker/src/core/resolvers.ts) plus literal IPs, with no geography. Add a location-tagged resolver set matching dnschecker.org's locations (public resolvers per country and city), a preset like `-r world`, and show the location in lookup, check, wait and watch output. Also follow NS delegations: today NS queries for a delegated zone return ENODATA, and `dig +norec` against the TLD servers was needed. Done in #45 (33 world resolvers, -r world, NS referral lookups); released as dns-checker-v0.2.0. Was DNS-1. |
| 2 | Comparison table and interactive world map for results | done | claude | dns-checker-results-view | 1.1 | 2026-10-20 18:00 ICT | Improve the dns-checker skill and the CLI and agent responses to render a proper table of results per location, highlighting matches and differences across the world (expected vs actual per resolver and location). Separately, build a UI app that renders the results on an interactive world map. Done in #44 (comparison table, map command); released as dns-checker-v0.2.0. Was DNS-2. |
| 3 | Retry timed-out resolvers and query in parallel | done | claude | dns-checker-retries | | 2026-10-20 18:00 ICT | World resolvers (uol-br, telefonica-cl, level3-jp, vnpt-vn and others) time out intermittently (UDP, 5000ms) and show as error, although they are alive. There is no retry option, and lookups query resolvers one at a time so every timeout adds its full wait. Add `--retries` with a shorter per-attempt timeout and query resolvers concurrently with a bound. Done in #47 (retries on timeout, SERVFAIL and refused/reset, default 3; 32 parallel queries; world NS lookup 39/39 in about 4s); released as dns-checker-v0.2.1. Was DNS-3. |
| 4 | Add --version | done | claude | dns-checker-retries | | 2026-10-20 18:00 ICT | `dns-checker --version` fails with `error: unknown option '--version'` in the 0.2.0 binary. Print the package version, including from the compiled binary. Done in #47; released as dns-checker-v0.2.1. Was DNS-4. |
| 5 | Normalise trailing dots before comparing | done | claude | dns-checker-retries | | 2026-10-20 18:00 ICT | DoH answers (cloudflare, google) end in a trailing dot, so identical NS and MX answers count as differ against UDP resolvers. Strip the trailing dot and lowercase names before comparing and displaying. Done in #47; released as dns-checker-v0.2.1. Was DNS-5. |
| 6 | Normalise TXT quoting before comparing | done | claude | dns-checker-txt-quotes | | 2026-10-20 18:00 ICT | Cloudflare DoH returns TXT strings wrapped in double quotes ("v=spf1 ...") while UDP resolvers and Google return them bare, so identical TXT answers count as differ (seen on phoenixcourt.vc TXT: cloudflare differs from google, quad9, opendns and the authoritative server with the same 5 values). Strip the wrapping quotes (and join split TXT chunks consistently) before comparing, like the trailing-dot fix in 1.5. Done in #48; released as dns-checker-v0.2.2. Was DNS-6. |

## 2. Housekeeping
ETA: 2026-10-21 18:00 ICT

| ID | Task | Status | Owner | Branch | Depends | ETA | Notes |
|---|---|---|---|---|---|---|---|
| 7 | CLUSTER-287 hq0 disk cleanup for this repository | done | claude | cluster-287-cleanup | | 2026-10-21 18:00 ICT | Finished the merged task worktrees board-owner-gate-explicit (#12), fix-action-bundle (#14) and epic-eta-lint (#40); removed downloaded resolver lists and vendored type copies from .data scratch. Kept scripts, notes, results and the tasks-board plugin config. Was OPS-1. |

## 3. jev-compaction
ETA: 2026-12-04 18:00 ICT

| ID | Task | Status | Owner | Branch | Depends | ETA | Notes |
|---|---|---|---|---|---|---|---|
| 8 | Shorten dropped-call notes | done | claude | jev-note-collapse | | 2026-10-23 14:00 ICT | Each dropped tool call left `[jev-compaction dropped <tool> call: <raw JSON head>; re-run if needed]` in history, one transcript row per call (about 40 to 45 tokens each). Now `[jev dropped <tool>: <readable head>]` (Bash command, else path, pattern, URL, query or prompt; 80-char cap), roughly half the tokens; old format still recognised so compacted text is never cut twice. Done in #50; version 0.2.2. Was JEV-1. |
| 9 | Collapse runs of dropped-call notes into one expandable row | dropped | claude | jev-note-collapse | | | Dropped: the engine gives `AssistantMessage` render props no `isExpanded` and no view of neighbouring rows, so a run cannot be merged into one row with a ctrl+o expand; owner chose the shorter note (3.8) instead, 2026-10-23. Was JEV-2. |
| 10 | Run Jev compaction in T3 Code (stream-json) sessions | done | claude | jev-compaction-stream-json | | 2026-11-16 15:15 ICT | The host refuses `$.session.compact()` in SDK/stream-json sessions, so the periodic trigger never ran in T3 threads (a filedeck thread reached 350k). The mod now runs the host's `/compact` via `$.command.run` from `turn.complete` there and judges it as periodic; one-shot `-p` stays excluded; rotation stays interactive only. Version 0.5.0. Done in #91 (0.5.0), installed in all 9 identities; live proof in a T3-flag stream-json session with the installed plugin: 233,036 -> 22,184 tokens. |
| 11 | Rotation in stream-json sessions and an accurate post-compaction size estimate | done | claude | jev-rotation-stream-json | | 2026-11-16 15:50 ICT | Rotation was interactive-only; the estimate read ~6k against a real 50k. 0.6.0: rotation via plugin prompt + host /compact in stream sessions (sdk prompts count in the ledger); estimate = fixed part + messages x kept share x learnt scale, measured at the first main request after the compaction. Done in #93 (0.6.0), installed in all 9 identities. T3 thread proof: /jev-compact rotate, handover written, rotation 25,922 -> 12,647, next turn answered from the handover. Estimate 45,978 vs measured 52,576. |
| 28 | Stop the rotation command skipping when rows before the end changed | todo | | | | 2026-12-04 18:00 ICT | Open case of #103: rows change before the end while the command waits, and the rebuilt list lies in the cap band (4000 to 4096 rows).<br>The rebuild skips inside `/compact` and the host prints "Not compacted".<br>Needs a design choice: apply the pre-built result when only the tail differs, or let the host summary run in that one case.<br>Not seen on any known host path. |
| 31 | Merge drop notes across short narration rows | done | claude | jev-note-merge-short-text | | 2026-12-07 19:30 ICT | Runs of drop notes now fold across short narration rows into one note, `[jev dropped 20 calls: Bash ×20; 19 short notes omitted]`. Config `mergeShortNarration` (true), `narrationMaxChars` (400, at most 2000). Version 0.7.0.<br>done (#113): https://github.com/ThomasMcFarlane/ai-tools/pull/113 |
| 32 | Fold narration rows that carry a dropped call | in_review | claude | thomas/feat/jev-fold-text-plus-call | 3.31 | 2026-12-08 08:00 ICT | A drop note sits in the same row as short narration, so it broke every run of 0.7.0. Such a row now counts as a note in the run, its narration is removed, and the first row of a run keeps its text. Version 0.8.0.<br>in_review (#115): https://github.com/ThomasMcFarlane/ai-tools/pull/115 |

## 4. tasks-board
ETA: 2026-10-25 03:30 ICT

| ID | Task | Status | Owner | Branch | Depends | ETA | Notes |
|---|---|---|---|---|---|---|---|
| 24 | Numeric board IDs, <epic>.<task> references, cleanup PR self-merge | done | claude | board-numeric-ids | | 2026-10-24 23:00 ICT | Lint rule numeric-id, renumbering in the format agent prompt, agent merges the cleanup PR when CI is green; ships as tasks-board-check-v3 and tasks-board 0.7.0. Done in #51 (642c550); tagged tasks-board-check-v3.0.0, tasks-board-check-v3 and tasks-board-v0.7.0; skill docs in ThomasMcFarlane/.ais#82. Was 10. |
| 25 | Board quality rules: descriptive epic names, concise rows, cell-count fixer | done | claude | | | | Done in #54 (13ac1fe); tags tasks-board-check-v4.0.0, tasks-board-check-v4, tasks-board-v0.8.0; skill in ThomasMcFarlane/.ais#83; 31 boards migrated.<br>Was 11. |
| 12 | Fix the failing pane-label target test | done | claude | pane-label-test | | 2026-10-25 03:30 ICT | Test stale since #41 (42a78a5): pane auto-opens only after a render reports the sidebar layout<br>Test-only fix: mount AbovePrompt with isFullscreen before asserting<br>claude plugin test 111 pass, 0 fail |
| 13 | Fix fixer edge cases: trailing prose tables, empty surplus cells, short rows | done | claude | fixboard-edges | | 2026-10-25 03:00 ICT | Done in #55 (6846c92)<br>Tags tasks-board-check-v4.0.1, tasks-board-check-v4, tasks-board-v0.8.1 |

## 5. gh-watcher GitHub rate-limit resilience
ETA: 2026-11-01 19:30 ICT

| ID | Task | Status | Owner | Branch | Depends | ETA | Notes |
|---|---|---|---|---|---|---|---|
| 14 | Shared deduped GitHub queue, event-payload state, rate-limit backoff | done | claude | gh-watcher-shared-queue | | 2026-11-01 18:30 ICT | Merged in https://github.com/ThomasMcFarlane/ai-tools/pull/75 (be79eef).<br>136 tests; 8 concurrent status runs made 1 gh call; wait verified in poll and event modes. |
| 15 | Release gh-watcher 0.3.0 and install it on hq0 | done | claude | | 5.14 | 2026-11-01 18:15 ICT | Released gh-watcher-v0.3.0 (run 41291079274); checksum OK.<br>Installed on hq0 behind ~/.local/bin/gh-watcher; 0.2.0 kept as gh-watcher.v0.2.0 for rollback. |

## 6. image-view
ETA: 2026-11-02 01:58 ICT

| ID | Task | Status | Owner | Branch | Depends | ETA | Notes |
|---|---|---|---|---|---|---|---|
| 16 | Inline image viewer mod | done | claude | image-view | | 2026-11-02 01:58 ICT | New mod mods/image-view: a docked pane for the latest image plus a chat item per image<br>Shows images Claude reads (png, jpg, jpeg, gif, webp) and `/image <path>`<br>PNG goes to Image as is; other formats via ffmpeg or ImageMagick<br>validate passes; claude plugin test 10 pass; Live draw proven in plain kitty over SSH; blank inside herdr 0.9.5 (Unicode placeholders, herdr bug) |

## 7. gh-watcher pull request events
ETA: 2026-11-05 22:00 ICT

| ID | Task | Status | Owner | Branch | Depends | ETA | Notes |
|---|---|---|---|---|---|---|---|
| 17 | Watch PR events: draft/ready, merged, closed, opened, comments, reviews | done | claude | gh-watcher-pr-events |  | 2026-11-05 21:00 ICT | Merged in https://github.com/ThomasMcFarlane/ai-tools/pull/80 (0e51843)<br>238 tests; event mode via relay /api/prs with poll fallback<br>Wake gh-watcher PR waits when a PR merges or closes. Merged into main. https://github.com/ThomasMcFarlane/ai-tools/pull/111 |
| 18 | Release gh-watcher 0.4.0 and install it on hq0 | done | claude | | 7.17 | 2026-11-05 16:00 ICT | Released gh-watcher-v0.4.0 (run 41996787995); checksum OK<br>Installed on hq0; 0.3.0 kept as gh-watcher.v0.3.0<br>Live pr wait matched via relay events (source events) |
| 30 | Remove the default timeout from gh-watcher waits | done |  |  |  |  | Merged into main. https://github.com/ThomasMcFarlane/ai-tools/pull/110 |

## 8. gh-watcher tracks every check and status
ETA: 2026-11-06 18:30 ICT

| ID | Task | Status | Owner | Branch | Depends | ETA | Notes |
|---|---|---|---|---|---|---|---|
| 19 | Track all check runs and commit statuses, not only Actions runs | done | claude | gh-watcher-all-checks | | 2026-11-06 18:20 ICT | Merged in https://github.com/ThomasMcFarlane/ai-tools/pull/83 (8bcac13)<br>262 tests; live wait on a Terraform-Cloud-only PR returned success |
| 20 | Release gh-watcher 0.5.0, install on hq0, update skill doc | done | claude | | 8.19 | 2026-11-06 18:30 ICT | Released gh-watcher-v0.5.0 (run 42209707033); checksum OK<br>Installed on hq0; 0.4.0 kept as gh-watcher.v0.4.0<br>Skill doc updated in ThomasMcFarlane/.ais |

## 9. repo-ready readiness quiz tool and skills
ETA: 2026-12-15 18:00 ICT

A CLI plus Claude Code, Codex and OpenCode skills that teach and quiz a person on a repository's design, track every answer, and report a readiness level per design area.

| ID | Task | Status | Owner | Branch | Depends | ETA | Notes |
|---|---|---|---|---|---|---|---|
| 21 | repo-ready CLI and skills for Claude Code, Codex and OpenCode | done | claude | repo-ready | | 2026-11-12 12:00 ICT | Merged in https://github.com/ThomasMcFarlane/ai-tools/pull/89 (cf946bc)<br>262 tests; whole-branch review; a fresh agent ran three sessions from the skill alone<br>Design and plan in docs/superpowers (specs, plans) |
| 22 | Release repo-ready 0.1.0 | done | claude | | 9.21 | 2026-11-12 01:00 ICT | Released repo-ready-v0.1.0 (run 43072568860); checksum OK<br>Installed on hq0 at ~/.local/bin/repo-ready<br>Skill added to shared-skills in ThomasMcFarlane/.ais#95 |
| 23 | Close the remaining map-edit and identity gaps in repo-ready | todo | | | 9.21 | | From the final review; each needs a deliberate map edit or a rare setup<br>Paths moved onto an active folder let an area be dropped later<br>"Files gone" reads the git index, not committed files<br>An older-key history is hidden once another checkout starts a higher-priority one<br>State-folder guard does not follow symlinks |

## 10. Shopper agent

ETA: 2026-11-21 18:00 ICT



A price comparison agent CLI (`agents/shopper`) on a shared `@ai-tools/agent-kit`, with site adapters, scheduled watches and skills.



| ID | Task | Status | Owner | Branch | Depends | ETA | Notes |
|---|---|---|---|---|---|---|---|
| 26 | Shopper agent, adapters, watches and skill | done | claude | shopper-agent | | 2026-11-21 03:30 ICT | Merged in https://github.com/ThomasMcFarlane/ai-tools/pull/95 and #96 (threshold fix)<br>Released shopper-v0.1.0 and v0.1.1, installed on hq0<br>Skill in shared-skills 0.3.2 (ThomasMcFarlane/.ais#131), all identities updated<br>bnn and shopee-th need the user browser; AliExpress item pages block headless<br>Facebook Marketplace adapter in https://github.com/ThomasMcFarlane/ai-tools/pull/97, released shopper-v0.2.0, skill in shared-skills 0.3.3 |

## 11. gh-watcher run-scoped waits
ETA: 2026-12-04 18:00 ICT

| ID | Task | Status | Owner | Branch | Depends | ETA | Notes |
|---|---|---|---|---|---|---|---|
| 27 | Make `wait --run` and `status --run` report only the named run | todo | | | | 2026-12-04 18:00 ICT | 27 Nov: `wait --run 45865331004` (DynacomSolutions/.cluster image build, green) exited 1 with failedSteps of Validate run 45865331092 on the same commit.<br>`status --run` returns target kind run but every run of the commit and their aggregate state.<br>The AIS rule tells agents to follow post-merge runs with `--run`, so this gives false failures. |
| 29 | gh-watcher wait reports success while a re-run is in progress | todo | | | | 2026-12-04 18:00 ICT | [Task 11.29 details](#task-11-29-details). |

## Historical task details

### Task 11.29 details

30 Nov 06:26 ICT: rerun-failed-jobs on a run of the cluster repo (run 46321879530, attempt 2).<br>`wait --run` returned success at once (runsCount 1, checksCount 0, source relay, relaySource webhook).<br>`wait --commit` also returned success with runs [].<br>REST read at 06:27 ICT: Helm lint job in_progress; it passed about 06:47 ICT.<br>Likely cause: relay keeps attempt 1 completion and ignores run_attempt.<br>Expected: wait for the newest attempt.
