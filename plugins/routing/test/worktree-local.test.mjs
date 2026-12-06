// spec 002: hub-side `git worktree add`, local cleanup, gate max, one workspace ls per drain pass
import "./isolate-run-dir.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createWorktree, localWorktree, projectWorktreeDir, wtCreateMax } from "../route.mjs";
import { removeOwnWorktree, drainSpool, spoolCleanup } from "../guards.mjs";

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
  const done = await drainSpool({ runDir, run, archiveAgent: async () => true });
  assert.equal(done.length, 3);
  assert.equal(calls.filter((a) => a[0] === "workspace" && a[1] === "ls").length, 1);
  assert.equal(calls.filter((a) => a[0] === "worktree").length, 0);
  for (const w of ws) assert.ok(!existsSync(w.worktreePath));
});

// ---- goal4 06-12: a finished agent's route never returned (gate cmd fixed at 120 s, no route deadline)
import { gateTimeoutMs, runGateCmd, gateCmdReason } from "../../gate/server/gate.mjs";
import { routeMaxS, timeoutResult } from "../route.mjs";
import { fileURLToPath } from "node:url";

test("gate command timeout is configurable (default 900 s) and a timeout is named as such", () => {
  assert.equal(gateTimeoutMs({}), 900_000); assert.equal(gateTimeoutMs({ AGENT_HUB_GATE_TIMEOUT_S: "1800" }), 1_800_000);
  const r = runGateCmd(`node -e "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20000)"`, tmpdir(), 1000);
  assert.equal(r.timedOut, true); assert.match(gateCmdReason(r), /timed out after 1 s/);
  const ok = runGateCmd(`node -e "process.exit(0)"`, tmpdir(), 20000); assert.equal(ok.status, 0); assert.equal(ok.timedOut, false);
});

test("route hard limit: default 5400 s, env override, result names the agents", () => {
  assert.equal(routeMaxS({}), 5400); assert.equal(routeMaxS({ AGENT_HUB_ROUTE_MAX_S: "60" }), 60);
  const t = timeoutResult(60, ["a1"]); assert.equal(t.status, "route-timeout"); assert.deepEqual(t.agents, ["a1"]); assert.match(t.error, /ROUTE_TIMEOUT/);
});

test("CLI: a route that hangs is answered with ROUTE_TIMEOUT at the limit, not after the hang", () => {
  const dir = mkdtempSync(join(tmpdir(), "wtl-hang-")); const fake = join(dir, "paseo.mjs"); writeFileSync(fake, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000)");
  const { d } = repo(); const t0 = Date.now();
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("../route.mjs", import.meta.url)), "summarise", "x", "--cwd", d], { encoding: "utf8", timeout: 25000, env: { ...process.env, PASEO_BIN: fake, AGENT_HUB_ROUTE_MAX_S: "4", AGENT_HUB_RUN_DIR: dir } });
  assert.match(r.stdout, /route-timeout/); assert.equal(r.status, 1); assert.ok(Date.now() - t0 < 15000, "returned at the limit");
});
