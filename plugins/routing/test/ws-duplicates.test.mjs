import "./isolate-run-dir.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { archiveBusyCwdDuplicates } from "../guards.mjs";

process.env.AGENT_HUB_PERMANENT_WS = "/desktop/code/keep-me"; // hermetic: never read the real hub.local.json
const CWD = "C:/Users/u/Desktop/code/worktree/lane-1";
const rows = ["wks_old1", "wks_old2", "wks_live"].map((workspaceId) => ({ workspaceId, cwd: CWD, isolation: "worktree" }));
const reg = Object.fromEntries(rows.map((r) => [r.workspaceId, { workspaceId: r.workspaceId, isPaseoOwnedWorktree: false, createdAt: "2026-12-07T00:00:00Z" }]));
const now = () => Date.parse("2026-12-07T02:00:00Z");
const agents = [
  { id: "a1", workspaceId: "wks_old1", cwd: CWD, lastStatus: "idle" },
  { id: "a2", workspaceId: "wks_old2", cwd: CWD, lastStatus: "closed", archivedAt: "2026-12-07T01:00:00Z" },
  { id: "a3", workspaceId: "wks_live", cwd: CWD, lastStatus: "running" },
];
const mk = (calls, over = {}) => ({
  run: async (a) => { calls.push(a); return a[0] === "workspace" && a[1] === "ls" ? rows : a[0] === "ls" ? [{ status: "running", cwd: "C:/Users/u/Desktop/code/worktree/lane-1" }] : { status: "archived", removedDirectory: false }; },
  home: "x", now, exists: () => true, readAgents: () => agents, readRegistry: () => reg, ...over,
});
const archivedIds = (calls) => calls.filter((a) => a[1] === "archive").map((a) => a[2]);

test("a duplicate of a busy cwd whose agent is idle is archived; the folder is never removed", async () => {
  const calls = []; const r = await archiveBusyCwdDuplicates(mk(calls));
  assert.deepEqual(r.archived.sort(), ["wks_old1", "wks_old2"]);
  assert.deepEqual(archivedIds(calls).sort(), ["wks_old1", "wks_old2"]);
  assert.equal(r.failed, null);
});

test("the duplicate holding the running agent is kept, and nothing is archived when dry", async () => {
  const calls = []; const r = await archiveBusyCwdDuplicates(mk(calls));
  assert.deepEqual(r.kept, ["wks_live"]); assert.ok(!archivedIds(calls).includes("wks_live"));
  const dry = []; const d = await archiveBusyCwdDuplicates(mk(dry, { dry: true }));
  assert.equal(archivedIds(dry).length, 0); assert.equal(d.archived.length, 2);
});

test("an unreadable agent mapping, registry or list archives nothing (fail closed)", async () => {
  for (const over of [{ readAgents: () => { throw new Error("EACCES"); } }, { readRegistry: () => { throw new Error("bad json"); } }, { readAgents: () => "nope" }]) {
    const calls = []; const r = await archiveBusyCwdDuplicates(mk(calls, over));
    assert.equal(archivedIds(calls).length, 0); assert.match(r.failed, /fail closed/);
  }
  const calls = []; const r = await archiveBusyCwdDuplicates(mk(calls, { run: async (a) => (a[0] === "ls" ? { error: "down" } : rows) }));
  assert.deepEqual(r.archived, []); assert.match(r.failed, /fail closed/);
});

test("kept safety rules: a record not proven user-owned, a young record, and a group with no live record are never archived; removedDirectory stops the pass", async () => {
  const calls = []; const owned = { ...reg, wks_old1: { ...reg.wks_old1, isPaseoOwnedWorktree: true }, wks_old2: { ...reg.wks_old2, createdAt: "2026-12-07T01:59:30Z" } };
  const r = await archiveBusyCwdDuplicates(mk(calls, { readRegistry: () => owned }));
  assert.equal(archivedIds(calls).length, 0); assert.equal(r.skipped.length, 2);
  const none = []; const n = await archiveBusyCwdDuplicates(mk(none, { readAgents: () => agents.filter((a) => a.id !== "a3") }));
  assert.equal(archivedIds(none).length, 0); assert.match(n.skipped[0], /mapping unproven/);
  const rd = []; const bad = await archiveBusyCwdDuplicates(mk(rd, { run: async (a) => { rd.push(a); return a[1] === "ls" ? rows : a[0] === "ls" ? [{ status: "running", cwd: CWD }] : { removedDirectory: true }; } }));
  assert.equal(archivedIds(rd).length, 1); assert.match(bad.failed, /removedDirectory/);
});
