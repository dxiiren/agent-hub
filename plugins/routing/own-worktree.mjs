// Spec 002 R4: remove a worktree the hub itself made with `git worktree add` (no daemon call). Kept out of guards.mjs on purpose: that file never spawns git.
// Git only ever runs with -C <the user's repo> (never inside the worktree, whose config an agent could have planted); if the repo is gone the folder is just deleted.
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
const defaultGit = (c, a) => spawnSync("git", ["-C", c, "-c", "core.fsmonitor=false", ...a], { encoding: "utf8", timeout: 60000, windowsHide: true });
/** True when the worktree folder is gone. */
export function removeOwnWorktree(path, name, cwd, git = defaultGit) {
  const repo = cwd && existsSync(cwd) ? cwd : null;
  if (repo) git(repo, ["worktree", "remove", "--force", path]);
  if (existsSync(path)) { try { rmSync(path, { recursive: true, force: true }); } catch { return false; } if (repo) git(repo, ["worktree", "prune"]); }
  if (repo && name) git(repo, ["branch", "-D", name]);
  return !existsSync(path);
}
