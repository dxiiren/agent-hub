// goal4 06-12: a finished agent's route never returned (gate cmd fixed at 120 s, no route deadline)
import "./isolate-run-dir.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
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
  const d = mkdtempSync(join(tmpdir(), "wtl-cwd-")); spawnSync("git", ["-C", d, "init", "-q"]); const t0 = Date.now();
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("../route.mjs", import.meta.url)), "summarise", "x", "--cwd", d], { encoding: "utf8", timeout: 25000, env: { ...process.env, PASEO_BIN: fake, AGENT_HUB_ROUTE_MAX_S: "4", AGENT_HUB_RUN_DIR: dir } });
  assert.match(r.stdout, /route-timeout/); assert.equal(r.status, 1); assert.ok(Date.now() - t0 < 15000, "returned at the limit");
});
