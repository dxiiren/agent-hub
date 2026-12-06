import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boundedPaseo, runStatus } from "../route.mjs";

test("boundedPaseo caps each call, never retries, and refuses calls after the deadline", () => {
  let t = 0; const seen = [];
  const b = boundedPaseo((a, o) => { seen.push(o); t += 6000; return { error: "no answer" }; }, { deadlineMs: 15000, callMs: 7000, now: () => t });
  b(["inspect", "x"]); b(["ls"]);
  assert.deepEqual(seen.map((o) => o.timeoutMs), [7000, 7000]);
  assert.ok(seen.every((o) => o.noRetry === true));
  const r = b(["logs", "x"]); // 12 s used, 3 s left: still allowed, capped to the time left
  assert.equal(seen[2].timeoutMs, 3000);
  const late = b(["logs", "x"]); // 18 s: past the deadline
  assert.match(late.error, /status deadline/); assert.equal(seen.length, 3);
});

test("runStatus with skipGate does not run the gate or read the request, and answers", () => {
  const p = (a) => a[0] === "inspect" ? { Status: "idle", Cwd: "C:/x" } : a[0] === "logs" ? { text: "hello" } : [];
  const r = runStatus("agent-A1-0001", p, mkdtempSync(join(tmpdir(), "st-")), () => { throw new Error("gate ran"); }, {}, { skipGate: true, answerRetryMs: 0 });
  assert.equal(r.status, "completed"); assert.ok(r.gateNotRun);
});
