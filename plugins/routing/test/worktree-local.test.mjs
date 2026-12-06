// spec 002: hub-side `git worktree add`, local cleanup, gate max, one workspace ls per drain pass
import "./isolate-run-dir.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createWorktree, localWorktree, projectWorktreeDir, wtCreateMax } from "../route.mjs";
import { drainSpool, spoolCleanup } from "../guards.mjs";
import { removeOwnWorktree } from "../own-worktree.mjs";

const sh = (cwd, ...a) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" });
const repo = () => { const d = mkdtempSync(join(tmpdir(), "wtl-")); sh(d, "init", "-q"); sh(d, "config", "user.email", "t@t"); sh(d, "config", "user.name", "t"); writeFileSync(join(d, "a.txt"), "x"); sh(d, "add", "."); sh(d, "commit", "-qm", "i"); return { d, base: sh(d, "rev-parse", "HEAD").stdout.trim() }; };

test("localWorktree adds a real worktree under <home>/worktrees/<hash>/<name> and removeOwnWorktree removes it with its branch", () => {
  const { d, base } = repo(), home = mkdtempSync(join(tmpdir(), "wtl-home-"));
  const w = localWorktree({ cwd: d, base, home }, "route-t1");
  assert.ok(w?.own && existsSync(join(w.worktreePath, ".git")) && existsSync(join(w.worktreePath, "a.txt")));
  assert.ok(w.worktreePath.includes("/worktrees/hub"), w.worktreePath);
  const w2 = localWorktree({ cwd: d, base, home }, "route-t2"); // same repo: same project folder
  assert.equal(join(w.worktreePath, ".."), join(w2.worktreePath, ".."));
  assert.equal(removeOwnWorktree(w.worktreePath, "route-t1", d), true);
  assert.ok(!existsSync(w.worktreePath));
  assert.ok(!/route-t1/.test(sh(d, "branch").stdout));
  removeOwnWorktree(w2.worktreePath, "route-t2", d);
});

test("createWorktree uses the local add and never calls the daemon", () => {
  let called = 0;
  const c = createWorktree(() => { called++; return {}; }, { cwd: "x", base: "y" }, { log: () => {}, local: (o, name) => ({ name, branchName: name, worktreePath: "C:/h/worktrees/hub1/" + name, own: true }) });
  assert.equal(called, 0); assert.equal(c.own, true);
});

test("a failed local add falls back to the daemon create unchanged", () => {
  const calls = [];
  const c = createWorktree((a) => { calls.push(a); return { worktreePath: "C:/d/w", name: "n" }; }, { cwd: "x", base: "y" }, { log: () => {}, local: () => null });
  assert.equal(calls.length, 1); assert.equal(calls[0][0], "worktree"); assert.equal(c.worktreePath, "C:/d/w"); assert.ok(!c.own);
});

test("localWorktree returns null (fallback) on a bad base and leaves no folder or branch", () => {
  const { d } = repo(), home = mkdtempSync(join(tmpdir(), "wtl-home-"));
  assert.equal(localWorktree({ cwd: d, base: "nope-not-a-ref", home }, "route-bad"), null);
  assert.ok(!/route-bad/.test(sh(d, "branch").stdout));
  assert.equal(localWorktree({ cwd: join(d, "missing"), base: "HEAD", home }, "route-x"), null);
});

test("gate default is 4 and AGENT_HUB_WTCREATE_MAX overrides", () => {
  assert.equal(wtCreateMax({}), 4); assert.equal(wtCreateMax({ AGENT_HUB_WTCREATE_MAX: "6" }), 6); assert.equal(wtCreateMax({ AGENT_HUB_WTCREATE_MAX: "0" }), 4);
});

test("drainSpool: one workspace ls for N jobs, own worktrees removed locally, no worktree archive call", async () => {
  const { d, base } = repo(), home = mkdtempSync(join(tmpdir(), "wtl-home-")), runDir = mkdtempSync(join(tmpdir(), "wtl-run-"));
  const ws = [1, 2, 3].map((i) => localWorktree({ cwd: d, base, home }, "route-d" + i));
  ws.forEach((w, i) => spoolCleanup(runDir, { agentId: "A" + i, wt: { name: w.name, path: w.worktreePath, own: true }, cwd: d }));
  const calls = [];
  const run = async (a) => { calls.push(a); return a[0] === "workspace" && a[1] === "ls" ? [] : {}; };
  const done = await drainSpool({ runDir, run, archiveAgent: async () => true, removeOwn: removeOwnWorktree });
  assert.equal(done.length, 3);
  assert.equal(calls.filter((a) => a[0] === "workspace" && a[1] === "ls").length, 1);
  assert.equal(calls.filter((a) => a[0] === "worktree").length, 0);
  for (const w of ws) assert.ok(!existsSync(w.worktreePath));
});
