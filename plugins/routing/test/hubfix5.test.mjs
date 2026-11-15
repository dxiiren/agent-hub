import "./isolate-run-dir.mjs";
// HUBFIX5 (15-11-2026): faults A (gate folder), B (unreadable answer), C (uncommitted file / question without diff), E (git in a read-only lane), F (plan-only answer).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runRoute as runRouteReal, unusableAnswer, gitAskError, uncommittedNamed, asksQuestion, callerGate } from "../route.mjs";
import { runGate, scanFolder } from "../../gate/server/gate.mjs";

const runRoute = (o, ...a) => runRouteReal({ scan: () => false, ...o }, ...a);
const ALL = ["qwen", "codex"];
const priv = () => mkdtempSync(join(tmpdir(), "hf5-"));
const base = { prompt: "p", cwd: priv(), session: "S", dev: "d", client: "c", answerRetryMs: 0 };

test("A: a missing gate folder is named, not reported as 'cannot resolve folder .'", () => {
  const gone = join(priv(), "nope");
  const r = runGate(gone, { cmd: "echo x" });
  assert.equal(r.status, "FAIL"); assert.match(r.reasons[0], /gate folder does not exist: .*nope/);
  assert.match(scanFolder(gone)[0], /cannot resolve folder .*nope/);
});
test("A: callerGate uses the folder that exists when `paseo ls` names a spelling that does not", () => {
  const real = priv(); let seen;
  const paseo = (a) => (a[0] === "ls" ? [{ id: "A1", cwd: "~/not/visible/here" }] : {});
  const r = callerGate({ knownCwd: real, gate: "x" }, "A1", paseo, (cwd) => { seen = cwd; return { status: "PASS", reasons: [], files: 1, changed: 1 }; }, {});
  assert.equal(seen, real); assert.equal(r.status, "PASS");
});
test("B: a read-only answer whose logs stay unreadable is a failed entry that falls through, never completed-and-empty", () => {
  const rt = { readOnlyEnforced: ALL, readOnlyModes: { qwen: "read-only" }, slots: {}, routes: { summarise: ["qwen/a", "qwen/b"] } };
  let n = 0;
  const p = (a) => a[0] === "ls" ? [] : a[0] === "run" ? { status: "completed", agentId: "A" + ++n } : a[0] === "logs" ? (a[1] === "A1" ? { error: "logs call hung and was killed" } : { text: (a.includes("--filter") ? "" : "[User] q\n") + "the real answer\n" }) : {};
  const r = runRoute({ ...base, type: "summarise" }, p, rt);
  assert.equal(r.used, "qwen/b"); assert.equal(r.answer, "the real answer");
  assert.match(r.trace.find((t) => t.error).error, /could not be read.*next provider tried/);
  const all = (a) => a[0] === "ls" ? [] : a[0] === "run" ? { status: "completed", agentId: "Z" } : a[0] === "logs" ? { error: "x" } : {};
  const z = runRoute({ ...base, type: "summarise" }, all, rt);
  assert.equal(z.used, null); assert.equal(z.trace.filter((t) => t.error).length, 2);
});
test("F: plan-only replies (also a longer one ending in a colon) are unusable; a real list is not", () => {
  assert.match(unusableAnswer("I'll start by reading both markdown files in the specs folder and then list every line that mentions a size, grouping them by file and line number:"), /plan sentence/);
  assert.equal(unusableAnswer("I'll note the sizes:\n- a.md:2 10 MB\n- b.md:3 4096 bytes"), "");
});
test("E: a read-only task that needs git is refused up front with the file workaround; edits and --file are not", () => {
  assert.match(gitAskError("summarise", "Summarise the output of git log --oneline -20 for the PR body"), /cannot run git.*--file out\.txt/);
  assert.match(gitAskError("review", "review git diff origin/main"), /git diff/);
  assert.equal(gitAskError("code-edit", "run git log and fix"), ""); assert.equal(gitAskError("summarise", "summarise notes.md"), "");
});
test("C: a task naming a file that is only uncommitted in --cwd is flagged; committed/modified files and unnamed files are not", () => {
  const d = priv(); const g = (...a) => spawnSync("git", ["-C", d, "-c", "user.email=a@b.c", "-c", "user.name=x", ...a], { encoding: "utf8" });
  g("init", "-q"); writeFileSync(join(d, "old.py"), "1"); g("add", "."); g("commit", "-qm", "i");
  writeFileSync(join(d, "new_ref.md"), "x"); writeFileSync(join(d, "other.txt"), "y"); writeFileSync(join(d, "old.py"), "2");
  assert.deepEqual(uncommittedNamed("Port the option described in new_ref.md into old.py", d), ["new_ref.md"]);
  assert.deepEqual(uncommittedNamed("edit old.py", d), []);
});
test("C: an edit agent that only asks a question falls to the next provider; a real no-diff non-question does not", () => {
  const rt = { readOnlyEnforced: ALL, slots: {}, routes: { edit: ["qwen/a", "qwen/b"] } };
  const noDiff = { status: "FAIL", reasons: ["no diff produced: the agent changed nothing in /x"], attempts: 1 };
  const mk = (q) => { let n = 0; return (a) => a[0] === "ls" ? [] : a[0] === "worktree" ? { name: "w", worktreePath: "/w" } : a[0] === "run" ? { status: "completed", agentId: "A" + ++n } : a[0] === "logs" ? { text: "[assistant]\n" + (a[1] === "A1" ? q : "done") + "\n" } : {}; };
  const gate = (cwd) => ({ status: "PASS", reasons: [], files: 1, changed: 1 });
  let k = 0; const g2 = () => (++k <= 2 ? noDiff : { status: "PASS", reasons: [], files: 1, changed: 1 });
  const r = runRoute({ ...base, type: "edit", gate: "x", noAsk: true }, mk("Which file should I put the new function in?"), rt, g2);
  assert.equal(r.used, "qwen/b"); assert.match(r.trace.find((t) => t.error).error, /asked a question.*next provider tried/);
  assert.ok(asksQuestion("Should I proceed?")); assert.ok(!asksQuestion("Done. Added mul."));
});

// Coordinator 13:05: good answers must never be failed by the B/C/F heuristics.
test("false positives: short real answers, a question after real content, a one-line summary all PASS", () => {
  for (const good of [
    "No sizes are mentioned in either file.",
    "Both files describe the same retry loop; a.txt caps it at 3 tries and b.txt at 5. Should the cap be shared?",
    "The patch renames the flag and updates two callers.",
    "I will note that neither file lists a size, so the totals cannot be compared.",
    "I'll summarise: the gate scans every file, the route retries twice, and the reaper archives dead routes.",
  ]) assert.equal(unusableAnswer(good), "", good);
  assert.match(unusableAnswer("I will read the files and report back."), /plan sentence/);
  assert.match(unusableAnswer("Let me check both files..."), /plan sentence/);
  assert.match(unusableAnswer(""), /empty/);
});
test("false positive: a read-only route whose answer ends in a question still completes", () => {
  const d = mkdtempSync(join(tmpdir(), "fp-"));
  const rt = { readOnlyEnforced: ["qwen"], readOnlyModes: { qwen: "read-only" }, slots: {}, routes: { summarise: ["qwen/a"] } };
  const p = (a) => (a[0] === "ls" ? [] : a[0] === "logs" ? { text: "[User] q\nBoth files agree on the retry count of 3.\nDo you want the diff too?\n" } : a[0] === "run" ? { status: "completed", agentId: "A" } : {});
  const r = runRoute({ type: "summarise", prompt: "p", cwd: d, session: "s", answerRetryMs: 0 }, p, rt);
  assert.equal(r.status, "completed"); assert.match(r.answer, /retry count of 3/);
});
