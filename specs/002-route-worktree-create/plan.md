# Plan 002

What already exists: `findWorktreeDir` (route.mjs) already knows the `<home>/worktrees/<hash>/<name>` layout; `recordHubWorktree` marks hub-owned paths; `drainSpool`/`archiveWorkspacesAt` (guards.mjs) do cleanup. Upstream Paseo has no option to skip its git queue, so a hub-side `git worktree add` is the smallest glue.

1. route.mjs: `localWorktree(o, {git, home})` - finds the project hash dir by scanning `<home>/worktrees/*/*/.git` whose gitdir points into `--cwd`'s common git dir (else a new `hub-<sha1(repo)[:8]>` dir), runs `git -C cwd worktree add -b name dir base` (timeout 60 s), returns `{name, branchName, worktreePath, own:true}`. `createWorktree` tries it first, falls back to the daemon call on error.
2. route.mjs: `wtcreate` max from `AGENT_HUB_WTCREATE_MAX` default 4 (both gate sites); the local add holds the gate only for its ~2 s.
3. route.mjs: spool job `wt: {name, path, own}`.
4. guards.mjs: `drainSpool` - for `wt.own` run `git worktree remove --force` and `branch -D` instead of `worktree archive`; one `workspace ls` snapshot shared by all jobs of the pass (`archiveWorkspacesAt(run, path, rows)`).
5. Tests: fake git runner; fallback when git fails; own cleanup; gate max; single ls per pass.
6. Live proof script in temp: 10 parallel routes, record `tAgentStart - tRouteStart`.
