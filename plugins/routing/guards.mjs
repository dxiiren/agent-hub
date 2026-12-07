// Hub throughput guards (08-11-2026, owner: "MAKE SURE IT DOESN'T HAPPEN AGAIN"). Root cause of the pile-up: ~90-115 active Paseo workspaces make every daemon git op take minutes, routes held their
// slot through the slow archive, and a stuck route held a slot for hours. Five guards, all pure functions with injected I/O so they are unit-tested without a daemon:
//   1 workspace cap (refuse new routes over WORKSPACE_CAP) + sweep of idle workspaces      2 cleanup spool: a route frees its slot when the agent answered; archive runs off-slot
//   3 stuck-route watchdog (no agent progress for STUCK_S)                                  4 healthLine() for `agent-hub doctor`
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { held } from "./entry-gate.mjs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { ageSeconds } from "./cleanup.mjs";

export const WORKSPACE_CAP = Number(process.env.AGENT_HUB_WORKSPACE_CAP) || 20;
export const STUCK_S = Number(process.env.AGENT_HUB_STUCK_S) || 25 * 60; // soak 08-11: a route queued behind the laptop budget waits 9-11 min before it has an agent, so 10 min reaped a healthy route
export const SWEEP_IDLE_S = 30 * 60;
const ARCHIVE_PARALLEL = 3;
const norm = (p) => String(p ?? "").split("\\").join("/").replace(/\/+$/, "").toLowerCase();
// Folders the sweeps never archive: path suffixes from AGENT_HUB_PERMANENT_WS (comma list) or "permanentWorkspaces" in the git-ignored config/hub.local.json.
// Never listed in tracked code: this repo is public and the owner's folder names are internal. Nothing configured = nothing is protected by name.
let permCfg = null;
const permList = () => {
  const e = process.env.AGENT_HUB_PERMANENT_WS; if (e !== undefined) return e.split(",").map(norm).filter(Boolean);
  if (!permCfg) { try { permCfg = (JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "config", "hub.local.json"), "utf8")).permanentWorkspaces ?? []).map(norm); } catch { permCfg = []; } }
  return permCfg;
};
export const PERMANENT = { test: (cwd) => permList().some((suffix) => norm(cwd).endsWith(suffix)) };
const FINISHED = /^(idle|closed|error|completed|stopped|failed)$/i;

// ---- 1. workspace cap
/** -> null when the daemon may take another route, else the refusal text with the count. `paseo` = sync CLI wrapper. A list that cannot be read never blocks (fail open: the cap protects, it must not take the hub down). */
export function workspaceCapError(paseo, cap = WORKSPACE_CAP) {
  const r = paseo(["workspace", "ls", "--json"]);
  if (!Array.isArray(r)) return null;
  return r.length > cap ? `WORKSPACE_CAP: ${r.length} active Paseo workspaces (limit ${cap}); every daemon git operation slows down with each one, so no new route starts. Run \`node plugins/routing/reaper.mjs --sweep --idle 5m\` (archives idle workspaces; dry run with --dry-run) and retry.` : null;
}

// NO git anywhere in this file (security review 08-11, three rounds): git run against a folder an agent could write to executes that folder's fsmonitor, hooks, filter drivers and submodule config. Idleness is read with lstat only.
const SKIP_DIRS = new Set([".git", "node_modules", ".devdb"]);
/** True when any regular file under `dir` (not .git/node_modules/.devdb) was modified after `sinceMs`. lstat only (a symlink is never followed), and it fails closed: a file/dir count over `cap`, a deadline overrun or any read error = true (treated as active). */
export function recentlyTouched(dir, sinceMs, { cap = 20000, deadlineMs = 15000, lstat = lstatSync, readdir = readdirSync, now = Date.now } = {}) {
  const t0 = now(); let seen = 0; const stack = [dir];
  try {
    while (stack.length) {
      const d = stack.pop();
      for (const e of readdir(d, { withFileTypes: true })) {
        if (++seen > cap || now() - t0 > deadlineMs) return true;
        if (e.isSymbolicLink()) continue;
        const f = join(d, e.name);
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) stack.push(f); continue; }
        if (e.isFile() && lstat(f).mtimeMs > sinceMs) return true;
      }
    }
    return false;
  } catch { return true; }
}
/** Worktrees this hub created (route-*): a record per path under <run>/hubwt, written when the route's worktree exists. Paseo deletes the FOLDER of a worktree it owns when archiving, so only these (provably ours) are ever archived there. */
export const hubWtDir = (runDir) => join(runDir, "hubwt");
const wtKey = (p) => norm(p).replace(/[^a-z0-9]+/g, "_").slice(-120);
export const recordHubWorktree = (runDir, path) => { try { mkdirSync(hubWtDir(runDir), { recursive: true }); writeFileSync(join(hubWtDir(runDir), wtKey(path) + ".json"), JSON.stringify({ path, at: Date.now() })); } catch { /* the reaper then treats it as unknown (kept) */ } };
export const isHubWorktree = (runDir, path) => existsSync(join(hubWtDir(runDir), wtKey(path) + ".json"));
export const forgetHubWorktree = (runDir, path) => { try { rmSync(join(hubWtDir(runDir), wtKey(path) + ".json"), { force: true }); } catch { /* gone */ } };
const paseoWorktreesRoot = () => norm(join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "worktrees")) + "/";

/**
 * Archive idle Paseo workspaces (a record per workspace slows every daemon git queue). Skipped: the permanent NextGen folders, local (non-worktree) workspaces, anything with an unfinished agent in it, anything with a file touched
 * in the last `idleS`, and - inside Paseo's own worktree root, where Paseo's archive DELETES the folder - anything this hub cannot prove it created. Outside that root Paseo's archive only drops its record and leaves the folder
 * (proven live 08-11: a dirty worktree with an untracked file survived), so uncommitted work there is safe; the lstat scan only decides "someone is still working here".
 */
export async function sweepIdleWorkspaces({ run, runDir = null, now = Date.now, idleS = SWEEP_IDLE_S, max = 40, dry = false, exists = existsSync, touched = recentlyTouched, isHub = (cwd) => (runDir ? isHubWorktree(runDir, cwd) : false), paseoRoot = paseoWorktreesRoot(), log = () => {} }) {
  const safe = async (a) => { try { return await run(a); } catch (e) { return { error: String(e?.message ?? e) }; } };
  let rows = await safe(["workspace", "ls", "--json"]); if (!Array.isArray(rows)) rows = await safe(["workspace", "ls", "--json"]); // one retry: a busy daemon drops the first call
  if (!Array.isArray(rows)) return { archived: [], skipped: [], failed: rows?.error ? String(rows.error).slice(0, 120) : null };
  let agents = await safe(["ls"]); if (!Array.isArray(agents)) agents = await safe(["ls"]); // one retry
  if (!Array.isArray(agents)) { log("sweep skipped: the agent list could not be read, so a busy workspace cannot be told from an idle one (nothing archived)"); return { archived: [], skipped: [], failed: "agent list unreadable: sweep skipped (fail closed)" }; }
  const home = norm(process.env.USERPROFILE || process.env.HOME || "");
  const cwdKey = (c) => norm(c).replace(/^~(?=\/)/, home); // separators first, then ~: a Windows "~\x" cwd must match too
  const busy = new Set(agents.filter((a) => !FINISHED.test(String(a.status ?? ""))).map((a) => cwdKey(a.cwd ?? "")));
  const victims = [], skipped = [], seenCwd = new Set();
  for (const w of rows) {
    const cwd = String(w.cwd ?? ""), why = (m) => skipped.push({ id: w.workspaceId, cwd, why: m });
    if (!cwd || !w.workspaceId) continue;
    if (PERMANENT.test(norm(cwd))) { why("permanent folder"); continue; }
    // a second record for one folder outside Paseo's worktree root: archive drops only the record, the folder and its first record stay (09-11: 8 records of one r13 worktree)
    const dupKey = cwdKey(cwd), dup = seenCwd.has(dupKey); seenCwd.add(dupKey);
    if (dup && w.isolation === "worktree" && exists(cwd) && !norm(cwd).startsWith(paseoRoot) && !busy.has(dupKey)) { victims.push(w); continue; }
    if (!exists(cwd)) { if (exists(dirname(cwd))) victims.push(w); else why("parent missing (unmounted volume?)"); continue; }
    if (w.isolation !== "worktree") { why("not a worktree workspace"); continue; }
    if (busy.has(cwdKey(cwd))) { why("agent running"); continue; }
    if (norm(cwd).startsWith(paseoRoot) && !isHub(cwd)) { why("Paseo-owned folder not created by this hub (archive would delete it)"); continue; }
    if (touched(cwd, now() - idleS * 1000)) { why("a file changed in the last " + idleS / 60 + " min (or the scan could not finish)"); continue; }
    victims.push(w);
  }
  const archived = []; let failed = null; const todo = victims.slice(0, max);
  for (let i = 0; i < todo.length && !failed; i += ARCHIVE_PARALLEL) { // a few at a time: one archive takes 30-40 s on a loaded daemon (08-11), 40 in a row was 25 min
    await Promise.all(todo.slice(i, i + ARCHIVE_PARALLEL).map(async (w) => {
      if (dry) { archived.push(w.workspaceId); return; }
      const r = await safe(["workspace", "archive", w.workspaceId, "--json"]);
      if (r?.error && /timeout/i.test(JSON.stringify(r.error))) { archived.push(w.workspaceId); return; } // a loaded daemon answers after the CLI's 60 s but still archives (09-11): never stop the sweep on it
      if (r?.error && !/not found|archived/i.test(JSON.stringify(r.error))) { failed ??= JSON.stringify(r.error).slice(0, 160); return; }
      archived.push(w.workspaceId); if (runDir) forgetHubWorktree(runDir, w.cwd); log(`archived ${w.workspaceId} ${w.cwd}`);
    }));
  }
  return { archived, skipped, failed };
}

/**
 * Local (non-worktree) workspaces that own no agent at all, of any status: every `paseo run --cwd` makes a new one and nothing archived it (09-11: 10 copies of one cwd, HUB-HEALTH "workspaces 21 > 20").
 * Archive only drops the record of a local workspace, the folder stays. Never: isolation=worktree, the permanent NextGen folders, a cwd any agent (even finished, unarchived) still names, an unreadable agent list (fail closed).
 * `run(args)` -> parsed JSON, same shape as sweepIdleWorkspaces.
 */
export async function archiveIdleLocalWorkspaces({ run, dry = false, log = () => {} }) {
  const safe = async (a) => { try { return await run(a); } catch (e) { return { error: String(e?.message ?? e) }; } };
  let rows = await safe(["workspace", "ls", "--json"]); if (!Array.isArray(rows)) rows = await safe(["workspace", "ls", "--json"]);
  let agents = await safe(["ls"]); if (!Array.isArray(agents)) agents = await safe(["ls"]);
  if (!Array.isArray(rows) || !Array.isArray(agents)) return [];
  const home = norm(process.env.USERPROFILE || process.env.HOME || "");
  const cwdKey = (c) => norm(c).replace(/^~(?=\/)/, home);
  // a finished agent (idle/error/closed) older than 10 min no longer owns its workspace: 09:06 12-11, 102 local workspaces were all kept by finished agents and the 20-workspace cap refused every route
  const owned = new Set(agents.filter((a) => !FINISHED.test(String(a.status ?? "")) || ageSeconds(a.created) < 10 * 60).map((a) => cwdKey(a.cwd ?? "")));
  // 14-11: 25 local workspaces of ONE cwd survived together because young finished agents "owned" the cwd. Duplicates of an owned cwd are archived down to one, but never while an unfinished agent runs there (paseo ls has no workspace id, so the live agent's workspace cannot be told apart).
  const running = new Set(agents.filter((a) => !FINISHED.test(String(a.status ?? ""))).map((a) => cwdKey(a.cwd ?? "")));
  const out = [], kept = new Set();
  for (const w of rows) {
    if (!w.workspaceId || !w.cwd || w.isolation !== "local" || PERMANENT.test(norm(w.cwd))) continue;
    const k = cwdKey(w.cwd);
    if (owned.has(k)) { if (running.has(k) || !kept.has(k)) { kept.add(k); continue; } }
    if (!dry) { const r = await safe(["workspace", "archive", w.workspaceId, "--json"]); if (r?.error && !/not found|archived/i.test(JSON.stringify(r.error))) continue; }
    out.push(w.workspaceId); log(`archived local ${w.workspaceId} ${w.cwd}`);
  }
  return out;
}

/** The cap-refusal self-heal: local workspaces nobody owns, then idle (5 min) worktree workspaces. Never touches a workspace an unfinished agent names. -> {local, worktree} counts */
export async function healWorkspaces({ run, runDir = null, idleS = 5 * 60, log = () => {} }) {
  const local = await archiveIdleLocalWorkspaces({ run, log });
  const w = await sweepIdleWorkspaces({ run, runDir, idleS, log });
  const d = await archiveBusyCwdDuplicates({ run, log }).catch(() => ({ archived: [] }));
  return { local: local.length, worktree: w.archived.length + d.archived.length };
}

/**
 * Duplicate RECORDS of one permanent folder (13-11: 6 records of the staging folder, every cwd-bound agent start made another). Keeps ONE record (the oldest createdAt in the registry, else the first listed) and archives the rest,
 * one at a time. Only when Paseo does not own the worktree (registry isPaseoOwnedWorktree === false): then archive drops the record and never the folder. The folder is checked after every archive and the pass stops if it is gone.
 * -> { archived: [ids], kept: {cwd: id}, skipped: [why], failed }
 */
export async function archivePermanentDuplicates({ run, home = process.env.PASEO_HOME || join(homedir(), ".paseo"), dry = false, exists = existsSync, readRegistry = () => JSON.parse(readFileSync(join(home, "projects", "workspaces.json"), "utf8")), log = () => {} }) {
  const out = { archived: [], kept: {}, skipped: [], failed: null };
  const rows = await run(["workspace", "ls", "--json"]).catch(() => null); if (!Array.isArray(rows)) { out.failed = "workspace list unreadable"; return out; }
  let reg = {}; try { const r = readRegistry(); const it = Array.isArray(r) ? r : Object.values(r.workspaces ?? r); for (const w of it) if (w?.workspaceId) reg[w.workspaceId] = w; } catch { /* no registry: nothing is proven owned by the user, so nothing is archived */ }
  const agents = await run(["ls"]).catch(() => null); const busy = new Set((Array.isArray(agents) ? agents : []).filter((a) => !FINISHED.test(String(a.status ?? ""))).map((a) => norm(a.cwd ?? "")));
  const groups = new Map();
  for (const w of rows) if (w.workspaceId && w.cwd && PERMANENT.test(norm(w.cwd))) { const k = norm(w.cwd); (groups.get(k) ?? groups.set(k, []).get(k)).push(w); }
  for (const [k, list] of groups) {
    if (list.length < 2) continue;
    if (!Array.isArray(agents) || busy.has(norm(list[0].cwd))) { out.skipped.push(`${k}: agent running or agent list unreadable`); continue; } // an agent may be bound to any record: leave the group alone
    list.sort((a, b) => String(reg[a.workspaceId]?.createdAt ?? "9").localeCompare(String(reg[b.workspaceId]?.createdAt ?? "9")));
    out.kept[k] = list[0].workspaceId;
    for (const w of list.slice(1)) {
      const r = reg[w.workspaceId];
      if (!r || r.isPaseoOwnedWorktree !== false) { out.skipped.push(`${w.workspaceId}: not proven user-owned`); continue; }
      if (!exists(w.cwd)) { out.skipped.push(`${w.workspaceId}: folder missing`); continue; }
      if (dry) { out.archived.push(w.workspaceId); continue; }
      const a = await run(["workspace", "archive", w.workspaceId, "--json"]);
      if (a?.error && !/not found|archived/i.test(JSON.stringify(a.error))) { out.failed = JSON.stringify(a.error).slice(0, 160); break; }
      out.archived.push(w.workspaceId); log(`archived duplicate record ${w.workspaceId} of ${w.cwd}`);
      if (!exists(w.cwd)) { out.failed = "FOLDER GONE after archive: stopped " + w.cwd; break; }
    }
    if (out.failed) break;
  }
  return out;
}

/**
 * Stale duplicate records of a BUSY cwd (07-12-2026: lane folders had 6 records each, only one held the running agent; sweepIdleWorkspaces skips a cwd with a running agent and the dup branch needs a non-busy cwd, so the
 * duplicates piled up to WORKSPACE_CAP). The agent -> workspace mapping is read from <home>/agents/<cwd-slug>/<agentId>.json (workspaceId, archivedAt, lastStatus). For a cwd with 2+ records, every record that holds NO live
 * (unarchived, unfinished) agent is archived and the record(s) that do are kept. Never: a permanent folder, a record the registry does not prove user-owned (isPaseoOwnedWorktree === false: archive then drops only the record),
 * a record younger than `minAgeS`, a group whose live agent names a record that is not listed. Fail closed: unreadable agent mapping / registry / lists = nothing archived. A result that says removedDirectory:true, or a folder
 * that vanished, stops the pass. -> { archived: [ids], kept: [ids], skipped: [why], failed }
 */
export async function archiveBusyCwdDuplicates({ run, home = process.env.PASEO_HOME || join(homedir(), ".paseo"), dry = false, now = Date.now, minAgeS = 120, exists = existsSync,
  readAgents = () => { const d = join(home, "agents"), out = []; for (const slug of readdirSync(d)) { let fs; try { fs = readdirSync(join(d, slug)); } catch { continue; } for (const f of fs) if (f.endsWith(".json")) out.push(JSON.parse(readFileSync(join(d, slug, f), "utf8"))); } return out; },
  readRegistry = () => JSON.parse(readFileSync(join(home, "projects", "workspaces.json"), "utf8")), log = () => {} }) {
  const out = { archived: [], kept: [], skipped: [], failed: null };
  const safe = async (a) => { try { return await run(a); } catch (e) { return { error: String(e?.message ?? e) }; } };
  const rows = await safe(["workspace", "ls", "--json"]); if (!Array.isArray(rows)) { out.failed = "workspace list unreadable"; return out; }
  const daemonAgents = await safe(["ls"]); if (!Array.isArray(daemonAgents)) { out.failed = "agent list unreadable (fail closed)"; return out; }
  let agents; try { agents = readAgents(); if (!Array.isArray(agents)) throw new Error("not a list"); } catch (e) { out.failed = "agent mapping unreadable (fail closed): " + String(e?.message ?? e).slice(0, 80); return out; }
  const reg = {}; try { const r = readRegistry(); for (const w of Array.isArray(r) ? r : Object.values(r.workspaces ?? r)) if (w?.workspaceId) reg[w.workspaceId] = w; } catch { out.failed = "registry unreadable (fail closed)"; return out; }
  const home_ = norm(process.env.USERPROFILE || process.env.HOME || ""), cwdKey = (c) => norm(c).replace(/^~(?=\/)/, home_);
  const busyCwd = new Set(daemonAgents.filter((a) => !FINISHED.test(String(a.status ?? ""))).map((a) => cwdKey(a.cwd ?? "")));
  const live = new Set(agents.filter((a) => a?.workspaceId && !a.archivedAt && !FINISHED.test(String(a.lastStatus ?? "closed"))).map((a) => a.workspaceId));
  const groups = new Map();
  for (const w of rows) if (w.workspaceId && w.cwd) { const k = cwdKey(w.cwd); (groups.get(k) ?? groups.set(k, []).get(k)).push(w); }
  for (const [k, list] of groups) {
    if (list.length < 2 || !busyCwd.has(k)) continue;
    const cwd = String(list[0].cwd);
    if (PERMANENT.test(k)) { out.skipped.push(`${k}: permanent folder`); continue; }
    const keep = list.filter((w) => live.has(w.workspaceId));
    if (!keep.length) { out.skipped.push(`${k}: a running agent exists but no listed record holds one (mapping unproven)`); continue; }
    if ([...live].some((id) => !list.some((w) => w.workspaceId === id) && agents.some((a) => a.workspaceId === id && cwdKey(a.cwd ?? "") === k))) { out.skipped.push(`${k}: a live agent names an unlisted record`); continue; }
    for (const w of keep) out.kept.push(w.workspaceId);
    for (const w of list) {
      if (live.has(w.workspaceId)) continue;
      const r = reg[w.workspaceId];
      if (!r || r.isPaseoOwnedWorktree !== false) { out.skipped.push(`${w.workspaceId}: not proven user-owned`); continue; }
      const age = (now() - Date.parse(r.createdAt)) / 1000; if (!(age >= minAgeS)) { out.skipped.push(`${w.workspaceId}: too young or age unknown`); continue; }
      if (!exists(w.cwd)) { out.skipped.push(`${w.workspaceId}: folder missing`); continue; }
      if (dry) { out.archived.push(w.workspaceId); continue; }
      const a = await safe(["workspace", "archive", w.workspaceId, "--json"]);
      if (a?.error && !/not found|archived|timeout/i.test(JSON.stringify(a.error))) { out.failed = JSON.stringify(a.error).slice(0, 160); return out; }
      out.archived.push(w.workspaceId); log(`archived duplicate record ${w.workspaceId} of busy cwd ${cwd}`);
      if (/"removedDirectory"\s*:\s*true/.test(JSON.stringify(a ?? "")) || !exists(cwd)) { out.failed = "FOLDER GONE or removedDirectory after archive: stopped " + cwd; return out; }
    }
  }
  return out;
}

/**
 * Paseo takes a provider snapshot at boot and never re-probes it: an office Qwen that was unreachable for 4 s after a restart stayed `error` although it answered (09-11 HUNG-ROUTES, again live 13-11: .110 error until a hand `paseo provider diagnostic`).
 * `provider diagnostic` is read-only and forces the refresh. Runs it for every ENABLED provider in `error` (max `max` per pass; a host that is really off just stays error). -> [ids probed]
 */
export async function reprobeErrorProviders({ run, max = 3, log = () => {} }) {
  const rows = await run(["provider", "ls"]); const bad = (Array.isArray(rows) ? rows : []).filter((p) => /^error$/i.test(String(p.status ?? "")) && /^enabled$/i.test(String(p.enabled ?? ""))).slice(0, max).map((p) => p.provider);
  for (const id of bad) { await run(["provider", "diagnostic", id]); log(`re-probed provider ${id}`); }
  return bad;
}

/** Archive every workspace record whose cwd is `path` (async `run`). `paseo run --cwd <worktree>` makes its own record next to the one `worktree create` made, and only the route's own id was ever archived: 09-11, 2 records per finished route. */
export async function archiveWorkspacesAt(run, path, snapshot = null) {
  const rows = snapshot ?? await run(["workspace", "ls", "--json"]).catch(() => null); let ok = true; // spec 002 R5: a drain pass passes one shared snapshot instead of one `ls` per job
  for (const w of Array.isArray(rows) ? rows : []) if (w.workspaceId && norm(w.cwd) === norm(path)) { const r = await run(["workspace", "archive", w.workspaceId, "--json"]); if (r?.error && !/not found|archived/i.test(String(r.error))) ok = false; }
  return ok;
}

// ---- 2. cleanup spool: the route frees its slot as soon as the agent answered; this runs afterwards
export const SPOOL_GIVEUP_S = 24 * 3600;
export const spoolDir = (runDir) => join(runDir, "cleanup");
export function spoolCleanup(runDir, job) {
  const d = spoolDir(runDir); mkdirSync(d, { recursive: true });
  const f = join(d, `${job.agentId ?? "wt-" + (job.wt?.name ?? Date.now())}.json`);
  writeFileSync(f, JSON.stringify({ ...job, at: Date.now() })); return f;
}
/** Archive what the spooled jobs name (agent, then its worktree + workspace). A failed job stays for the next pass. -> ids done. */
export async function drainSpool({ runDir, run, archiveAgent, concurrency = 2, stopAgent = null, stopConcurrency = 4, removeOwn = null }) {
  const d = spoolDir(runDir); let files = []; try { files = readdirSync(d).filter((f) => f.endsWith(".json")); } catch { return []; }
  const done = []; let i = 0;
  let snapP = null; const snap = () => (snapP ??= run(["workspace", "ls", "--json"]).catch(() => null)); // one `workspace ls` per pass (spec 002 R5)
  // HUBFIX3 phase 1: STOP every spooled agent first (fast, frees its provider process and RAM at once); the slow daemon archive (40-55 s each) follows in phase 2
  if (stopAgent) { let k = 0; const ids = []; for (const f of files) { try { const j = JSON.parse(readFileSync(join(d, f), "utf8")); if (j.agentId) ids.push(j.agentId); } catch { /* bad job: phase 2 drops it */ } }
    await Promise.all(Array.from({ length: Math.min(stopConcurrency, ids.length) }, async () => { while (k < ids.length) { try { await stopAgent(run, ids[k++]); } catch { /* the archive below retries */ } } })); }
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, async () => {
    while (i < files.length) {
      const f = join(d, files[i++]); let job; try { job = JSON.parse(readFileSync(f, "utf8")); } catch { rmSync(f, { force: true }); continue; }
      let ok = true;
      if (job.agentId) ok = await archiveAgent(run, job.agentId);
      if (ok && job.workspaceId) { const r = await run(["workspace", "archive", job.workspaceId, "--json"]); if (r?.error && !/not found|archived/i.test(String(r.error))) ok = false; } // the route's own workspace, only after its agent is gone
      if (ok && job.wt?.path) ok = await archiveWorkspacesAt(run, job.wt.path, await snap()); // every record of the route's worktree, before the worktree itself
      if (ok && job.wt?.own && job.wt.path && removeOwn) { ok = removeOwn(job.wt.path, job.wt.name, job.cwd); } // removal helper is injected by the reaper (own-worktree.mjs)
      else if (ok && job.wt?.name) { const r = await run(["worktree", "archive", job.wt.name, ...(job.cwd ? ["--cwd", job.cwd] : [])]); if (r?.error && !/not found|archived|no such|requires a git repository/i.test(String(r.error))) ok = false; }
      // 06-12: a job whose repo folder is gone fails "requires a git repository" for ever (3 jobs sat 21 days, `reaper --spool` looped on them for its whole 10 min): past SPOOL_GIVEUP_S it is dropped
      if (!ok && Date.now() - (Number(job.at) || 0) > SPOOL_GIVEUP_S * 1000) ok = true;
      if (ok) { rmSync(f, { force: true }); done.push(job.agentId ?? job.wt?.name); }
    }
  }));
  return done;
}

// ---- 3. stuck-route watchdog
// EPERM = the pid was reused by another account's process (14-11: a dead route's pid became an svchost and held HUB-HEALTH at FAIL); our routes always run as us.
export const alive = (pid, kill = process.kill) => { try { kill(pid, 0); return true; } catch { return false; } };
/**
 * A slot whose route is alive but whose agents made no progress for `stuckS` (agent UpdatedAt) - or that has no agent at all and is older than `stuckS` - is released: slot file removed, the route's own agents
 * (from its ledger agents-<pid>.json, i.e. hub-created only) archived by id, and the route process ended by its exact pid. Never touches an agent that is not in a route ledger.
 */
export async function reapStuckRoutes({ runDir, run, archiveAgent, now = Date.now, stuckS = STUCK_S, isAlive = alive, kill = (pid) => process.kill(pid), dry = false }) {
  const inflight = join(runDir, "inflight"); let slots = []; try { slots = readdirSync(inflight).filter((f) => /^slot-\d+\.json$/.test(f)); } catch { return []; }
  const out = [];
  for (const s of slots) {
    let slot; try { slot = JSON.parse(readFileSync(join(inflight, s), "utf8")); } catch { continue; }
    if (!Number.isInteger(slot?.pid) || !isAlive(slot.pid)) continue; // dead owners are reclaimed by the entry gate itself
    let led = null; try { led = JSON.parse(readFileSync(join(runDir, `agents-${slot.pid}.json`), "utf8")); } catch { /* no agent yet */ }
    const ids = (led?.agents ?? []).map((a) => a.id).filter(Boolean);
    let last = slot.at ?? 0;
    for (const id of ids) { const r = await run(["inspect", id, "--json"]); const u = Date.parse(r?.UpdatedAt ?? ""); if (Number.isFinite(u)) last = Math.max(last, u); else if (r?.error && !/not found/i.test(String(r.error))) last = now(); /* unreadable = alive */ }
    if (now() - last < stuckS * 1000) continue;
    out.push({ slot: s, pid: slot.pid, agents: ids, idleS: Math.round((now() - last) / 1000) });
    if (dry) continue;
    rmSync(join(inflight, s), { force: true });
    for (const id of ids) await archiveAgent(run, id);
    try { kill(slot.pid); } catch { /* gone */ }
  }
  return out;
}

// ---- 4. health line
/** One stable line for `agent-hub doctor` and peer reports. FAIL: every slot busy while fewer than 4 tasks finished in 30 min, or workspaces over the cap. */
export function healthLine({ inflight, max, done30m, workspaces, cap = WORKSPACE_CAP, creating = 0 }) {
  const jam = max > 0 && inflight >= max && done30m < 4, over = workspaces > cap, hung = creating > 0;
  const why = [jam ? `${inflight}/${max} slots busy but only ${done30m} done in 30 min` : "", over ? `workspaces ${workspaces} > ${cap}` : "", hung ? `${creating} route(s) stuck creating the worktree/agent over ${Math.round(STUCK_S / 60)} min` : ""].filter(Boolean).join("; ");
  return { ok: !jam && !over && !hung, line: `HUB-HEALTH: slots ${inflight}/${max}, done30m ${done30m}, workspaces ${workspaces} -> ${why ? "FAIL (" + why + ")" : "OK"}` };
}
/** Live routes that hold a slot for over STUCK_S and never got an agent (hung while creating the worktree): HUB-HEALTH FAILs on them. */
export function stuckCreating(runDir, { now = Date.now, stuckS = STUCK_S, isAlive = alive } = {}) {
  let n = 0; const dir = join(runDir, "inflight");
  let slots = []; try { slots = readdirSync(dir).filter((f) => /^slot-\d+\.json$/.test(f)); } catch { return 0; }
  for (const f of slots) {
    let slot; try { slot = JSON.parse(readFileSync(join(dir, f), "utf8")); } catch { continue; }
    if (!Number.isInteger(slot?.pid) || !isAlive(slot.pid) || now() - (slot.at ?? now()) < stuckS * 1000) continue;
    let led = null; try { led = JSON.parse(readFileSync(join(runDir, `agents-${slot.pid}.json`), "utf8")); } catch { /* none */ }
    if (!(led?.agents ?? []).some((a) => a?.id)) n++;
  }
  return n;
}
/** Tasks finished in the last 30 min, from ~/.paseo/usage/usage.jsonl (one line per finished agent turn; distinct agent ids). */
export function doneInWindow(usageFile, now = Date.now(), windowS = 30 * 60) {
  try { const ids = new Set(); for (const l of readFileSync(usageFile, "utf8").split("\n").slice(-4000)) { if (!l) continue; try { const j = JSON.parse(l); if (now - Date.parse(j.ts) <= windowS * 1000) ids.add(j.agent); } catch { /* torn line */ } } return ids.size; } catch { return 0; }
}
export const slotsHeld = (runDir) => held(join(runDir, "inflight"));

/**
 * Archive idle workspaces straight in Paseo's registry file while the daemon is STOPPED (a daemon with ~90 active workspaces needed 12+ min to boot on 08-11, so it cannot be asked to archive them). Same rules as the live sweep
 * (permanent folders, recent files, fail closed), no agent is running with the daemon down, and an offline edit deletes nothing on disk: a workspace is only marked archivedAt, exactly what Paseo's own archive writes.
 * The file is backed up first; refuses to run when anything answers on the daemon port (caller checks) or the file is unreadable.
 */
export async function sweepRegistryOffline({ file, now = Date.now, backup = true, write = writeFileSync, read = readFileSync, ...opts }) {
  const text = read(file, "utf8"), recs = JSON.parse(text.replace(/^﻿/, "")); if (!Array.isArray(recs)) throw new Error("workspaces.json is not a list");
  const active = recs.filter((r) => !r.archivedAt), seen = new Set();
  const rows = active.filter((r) => r.workspaceId && !seen.has(r.workspaceId) && seen.add(r.workspaceId)).map((r) => ({ workspaceId: r.workspaceId, cwd: r.cwd, isolation: r.kind === "worktree" || r.kind === "directory" ? "worktree" : r.kind }));
  const ids = new Set();
  const run = async (a) => (a[0] === "workspace" && a[1] === "ls" ? rows : a[0] === "ls" ? [] : (ids.add(a[2]), { status: "archived" }));
  const r = await sweepIdleWorkspaces({ ...opts, run, now, max: 100000 });
  if (ids.size && !opts.dry) { if (backup) write(file + ".bak-sweep-" + now(), text); const at = new Date(now()).toISOString(); for (const x of recs) if (ids.has(x.workspaceId) && !x.archivedAt) { x.archivedAt = at; x.updatedAt = at; } write(file, JSON.stringify(recs, null, 2)); }
  return r;
}

/**
 * Drops archived records from Paseo's registry while the daemon is STOPPED. 08-11: 2664 of 2669 records were archived, and the daemon's workspace-reconciliation ran `git status` in every one whose folder still
 * existed (1391, NextGen worktrees among them): it saturated git/disk, provider ACP starts timed out and HTTP stopped answering. Backup first; keeps every active or pinned record and the newest `keep` archived ones.
 * Deletes no folder. -> {before, after}
 */
export function pruneArchivedOffline({ file, keep = 50, backup = true, now = Date.now, read = readFileSync, write = writeFileSync }) {
  const text = read(file, "utf8"), recs = JSON.parse(text.replace(/^﻿/, "")); if (!Array.isArray(recs)) throw new Error("workspaces.json is not a list");
  const arch = recs.filter((r) => r.archivedAt && !r.pinnedAt).sort((a, b) => String(b.archivedAt).localeCompare(String(a.archivedAt)));
  const drop = new Set(arch.slice(keep));
  if (!drop.size) return { before: recs.length, after: recs.length };
  if (backup) write(file + ".bak-prune-" + now(), text);
  const out = recs.filter((r) => !drop.has(r)); write(file, JSON.stringify(out, null, 2));
  return { before: recs.length, after: out.length };
}

/** Registered Paseo projects load the daemon's git queue (HUBFIX3: 135 projects, 4 with no folder, p50 queue wait 5-23 s). { warn, line }: warn above `max` projects or when any folder is gone. */
export const PROJECT_WARN = 100;
export function projectsLine(projects, { max = PROJECT_WARN, exists = (p) => true } = {}) {
  const n = projects.length, gone = projects.filter((p) => p?.path && !exists(p.path)).length;
  const warn = n > max || gone > 0;
  return { warn, line: `registered Paseo projects: ${n} (${gone} with no folder on disk)${warn ? `: above ${max} or dangling projects slow every daemon git call; list them with \`paseo project ls\` and remove dead ones with \`paseo project delete <id>\` (restore: \`paseo project create <path>\`)` : ""}` };
}

/** Pending cleanup jobs: how many and how old the oldest is (HUBFIX3: doctor shows it; a job older than STALE_SPOOL_S means no drain ran). */
export const STALE_SPOOL_S = 300;
export function spoolStats(runDir, now = Date.now()) {
  const d = spoolDir(runDir); let files = []; try { files = readdirSync(d).filter((f) => f.endsWith(".json")); } catch { return { count: 0, oldestS: 0, stale: 0 }; }
  let oldest = 0, stale = 0;
  for (const f of files) { let at = now; try { at = JSON.parse(readFileSync(join(d, f), "utf8")).at ?? statSync(join(d, f)).mtimeMs; } catch { try { at = statSync(join(d, f)).mtimeMs; } catch { /* gone */ } } const age = Math.round((now - at) / 1000); oldest = Math.max(oldest, age); if (age > STALE_SPOOL_S) stale++; }
  return { count: files.length, oldestS: oldest, stale };
}
/** One line for doctor: WARN when any job is stale, FAIL at 20 or more pending. */
export function spoolLine(st) { const level = st.count >= 20 ? "fail" : st.stale > 0 ? "warn" : "ok"; return { level, line: `cleanup spool: ${st.count} pending, ${st.stale} older than ${STALE_SPOOL_S} s (oldest ${st.oldestS} s)${level === "ok" ? "" : "; drain now: node plugins/routing/reaper.mjs --spool"}` }; }

/** Last git-queue numbers from the daemon log text (ws_runtime_metrics): { pending, peak, p50Ms } or null. WARN at 5 s median wait, FAIL at 30 s. */
export function gitQueueFromLog(text) {
  let last = null; for (const l of String(text).split("\n")) { if (!l.includes("ws_runtime_metrics")) continue; try { const d = JSON.parse(l); if (d.msg === "ws_runtime_metrics" && d.git) last = d.git; } catch { /* partial line */ } }
  if (!last) return null; const c = last.commands ?? last; return { pending: c.pending ?? 0, peak: c.peakPending ?? 0, p50Ms: c.queueWaitMs?.p50Ms ?? 0 };
}
export const gitQueueLine = (q) => q ? { level: q.p50Ms >= 30000 ? "fail" : q.p50Ms >= 5000 ? "warn" : "ok", line: `daemon git queue: ${q.pending} pending now (peak ${q.peak}), median wait ${Math.round(q.p50Ms / 100) / 10} s` } : { level: "ok", line: "daemon git queue: no metrics in the log yet" };
/** Idle agents older than graceS that nobody parked: a finished route's agent still holds its provider process (Qoder 500-900 MB). `paseo ls` gives no labels, so this can include an interactive agent of yours: doctor words it as a WARN, never kills. */
export function leakedIdleAgents(agents, { graceS = 300, parked = () => false } = {}) {
  return (Array.isArray(agents) ? agents : []).filter((a) => String(a.status).toLowerCase() === "idle" && ageSeconds(a.created) > graceS && !parked(a.id));
}
