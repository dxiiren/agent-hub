# Spec 002: fast route worktree creation

Owner pre-approval: "dont want to waste any time and resources" (06-12-2026), no approval wait.

## Problem (measured 06-12-2026, daemon log, n=84)
- Raw `git worktree add` in a 1121-file repo: 2.3 s.
- Daemon `create_paseo_worktree_request`: median 10.6 s, p90 25.6 s, max 75.8 s; `workspace.create` avg 15 s (max 103 s); `archive_workspace` 352 calls avg 13.7 s.
- Route-side `wtcreate` gate allows 2 concurrent creates, so ~13 parallel routes wait 1-3 min before the agent create starts.
- Cause: the daemon is saturated by create/archive/list requests; git itself is cheap.

## Requirements
- R1 (FR): a route with `--new-workspace worktree` creates the git worktree itself (`git worktree add -b <route-name> <dir> <base>`) outside the daemon queue, under `<paseo home>/worktrees/<project-hash>/<route-name>` (the folder layout Paseo uses), then lets `paseo run --cwd <dir>` register the workspace on that existing folder.
- R2: on any failure of the local add (no git, bad base, timeout) the route falls back to the old `paseo worktree create` path; behaviour of the fallback is unchanged.
- R3: the `wtcreate` gate default rises from 2 to 4 (env `AGENT_HUB_WTCREATE_MAX` overrides).
- R4: cleanup of a hub-made worktree does not call the daemon: the spooled job carries `wt.own = true` and the drain runs `git worktree remove --force` + `git branch -D` locally; the workspace records at that path are archived in one batch (R5).
- R5: `archive_workspace` calls of one drain pass are batched: one `workspace ls` per pass (not per job) and the archives for all jobs run with the pass's concurrency, instead of one `ls` + N archives per job.
- R6: the fallback and the existing safety rules (pinned base commit, gate request registered before the agent runs, ledger `recordHubWorktree`) are unchanged.

## Non-goals
Changing the daemon (upstream Paseo), in-place lanes, provider start timeouts (task 3 below).

## Acceptance
- node test suite green, new unit tests for R1-R5.
- Live: 10 parallel `code-edit-easy` routes on a scratch repo; time-to-agent-start median and p90 before vs after; every worktree and workspace gone after cleanup.
