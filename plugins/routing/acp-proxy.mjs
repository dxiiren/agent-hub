// ACP stdio proxy between Paseo and a Qwen Code process. Qwen fixes its deny rules when the process starts, so a per-session
// "read-only" mode cannot be a flag inside qwen. This proxy offers it anyway: it adds the mode "read-only" to the session's
// modes, and when Paseo selects it (session/set_mode, before the first prompt) it restarts qwen with the read-only settings,
// replays initialize + session/new, and keeps talking to Paseo under the original session id. One provider entry per endpoint.
import { createInterface } from 'node:readline';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { appendFileSync } from 'node:fs';
import { runDir, tryWriteState, readStateJson } from './runstate.mjs';
/** Run-dir file that maps the session id Paseo sees to the id of qwen's own session (they differ after the read-only restart). */
export const aliasFile = (outer) => `qwen-session-${String(outer).replace(/[^A-Za-z0-9-]/g, '_')}.json`;
export const innerSession = (outer) => { try { return readStateJson(join(runDir(), aliasFile(outer)))?.inner ?? null; } catch { return null; } };

export const RO_MODE = { id: 'read-only', name: 'Read-only', description: 'Reads files inside the task folder only: no edits, no shell, sensitive files refused by the agent itself.' };
/** Qwen's own model ids as the plain served id `<id>` (what the endpoint calls it): `$runtime|openai|<id>(openai)` (older qwen) and `<id>(openai)` (qwen >= 0.26: models AND configOptions). */
export const cleanModelId = (id) => { const m = /^(?:\$runtime\|[^|]*\|)?(.*?)\s*\([A-Za-z][\w-]*\)$/.exec(String(id ?? '')); return m && m[1] ? m[1] : String(id ?? ''); };
/**
 * A hub launcher starts qwen with exactly one model (--model). Qwen also lists every model of the user's own ~/.qwen/settings.json
 * (modelProviders) and shows the runtime id; advertise only the launched model under its plain id. `back` maps that id to qwen's own.
 */
export function cleanModels(models, back) {
  const list = models?.availableModels; if (!Array.isArray(list)) return models;
  const cur = list.find((x) => x?.modelId === models.currentModelId) ?? list[0]; if (!cur) return models;
  const id = cleanModelId(cur.modelId); back.set(id, cur.modelId);
  return { ...models, currentModelId: id, availableModels: [{ ...cur, modelId: id, name: id }] };
}
/** The same for the ACP `configOptions` model selector (qwen repeats its runtime id there; Paseo's pickers and agent profile read this one too). */
export function cleanConfigOptions(opts, back) {
  if (!Array.isArray(opts)) return opts;
  return opts.map((o) => {
    if (o?.id !== 'model' || !Array.isArray(o.options)) return o;
    const cur = o.options.find((x) => x?.value === o.currentValue) ?? o.options[0]; if (!cur) return o;
    const id = cleanModelId(cur.value); back.set(id, cur.value);
    return { ...o, currentValue: id, options: [{ ...cur, value: id, name: id }] };
  });
}
/** Streamed updates that carry the model again (config_option_update, current_model_update). */
export function cleanUpdate(u, back) {
  if (!u || typeof u !== 'object') return u;
  if (Array.isArray(u.configOptions)) u.configOptions = cleanConfigOptions(u.configOptions, back);
  for (const k of ['currentModelId', 'modelId']) if (typeof u[k] === 'string') { const id = cleanModelId(u[k]); if (id !== u[k]) back.set(id, u[k]); u[k] = id; }
  return u;
}
const NL = String.fromCharCode(10);
const lines = (stream, fn) => createInterface({ input: stream, crlfDelay: Infinity }).on('line', fn);

/** End a child and everything it spawned: Windows has no process groups, so walk the children by exact pid with Stop-Process (the pid is the agent this proxy started). */
export function killTree(c) {
  try {
    if (process.platform === 'win32') spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `function K($i){ Get-CimInstance Win32_Process -Filter "ParentProcessId=$i" | ForEach-Object { K $_.ProcessId }; Stop-Process -Id $i -Force -ErrorAction SilentlyContinue }; K ${Number(c.pid)}`], { windowsHide: true, timeout: 30000 });
    else c.kill('SIGKILL');
  } catch { /* gone */ }
}

/**
 * spawnAgent(readOnly) -> child process (stdin/stdout pipes). initialReadOnly = a legacy "-ro" twin entry: read-only from the start.
 * beforeForward(line) / onAgentLine(line): optional hooks (the laptop launcher starts its model server on the first prompt).
 * Returns { done } resolving with the agent's exit code.
 */
export function modeProxy({ spawnAgent, input = process.stdin, output = process.stdout, initialReadOnly = false, roBaseMode = 'plan', beforeForward, onAgentLine, timeoutMs = 60000, graceMs = 3000, mcp = null, allowRo = true, toolLog = null }) {
  let sessBase = null, agent = null, models = new Map(), known = new Set(), ro = false, gen = 0, prompted = false, init = null, sess = null, outer = null, inner = null, awaiting = null, hub = 0;
  const waits = new Map();
  let exit; const done = new Promise((r) => { exit = r; });
  const toAgent = (m) => agent.stdin.write(JSON.stringify(m) + NL);
  const toClient = (m) => output.write((typeof m === 'string' ? m : JSON.stringify(m)) + NL);
  const rpc = (method, params) => new Promise((res, rej) => {
    const id = `hub:${++hub}`; const t = setTimeout(() => { waits.delete(id); rej(new Error(`${method} timed out`)); }, timeoutMs);
    waits.set(id, (m) => { clearTimeout(t); m.error ? rej(new Error(m.error.message || method)) : res(m.result); });
    toAgent({ jsonrpc: '2.0', id, method, params });
  });
  const start = (readOnly) => {
    const g = ++gen; agent = spawnAgent(readOnly); ro = readOnly;
    lines(agent.stdout, (l) => fromAgent(l, g));
    agent.on('exit', (c) => { if (g === gen) exit(c ?? 1); });
    agent.stdin.on('error', () => {});
  };
  function fromAgent(l, g) {
    if (g !== gen) return;
    onAgentLine?.(l);
    let m; try { m = JSON.parse(l); } catch { return toClient(l); }
    if (typeof m.id === 'string' && m.id.startsWith('hub:') && !m.method) { const w = waits.get(m.id); waits.delete(m.id); return w?.(m); }
    if (awaiting !== null && m.id === awaiting && !m.method) { // answer to the client's session/new or session/load
      awaiting = null;
      if (m.result) {
        inner = m.result.sessionId ?? inner ?? sess.params?.sessionId; outer = inner;
        const a = m.result.modes?.availableModes; if (Array.isArray(a)) for (const x of a) known.add(x.id);
        if (allowRo && Array.isArray(a) && !a.some((x) => x.id === RO_MODE.id)) a.push(RO_MODE);
        if (ro && m.result.modes) m.result.modes.currentModeId = RO_MODE.id;
        if (m.result.models) m.result.models = cleanModels(m.result.models, models);
        if (m.result.configOptions) m.result.configOptions = cleanConfigOptions(m.result.configOptions, models);
      }
      return toClient(m);
    }
    if (m.params?.sessionId && m.params.sessionId === inner && inner !== outer) m.params.sessionId = outer;
    if (m.method === 'session/update') { cleanUpdate(m.params?.update, models); logTool(m.params?.update); }
    toClient(m);
  }
  async function restartReadOnly() {
    const old = agent; gen++; start(true); // the old agent's output and exit are ignored from here on
    try { old.stdin.end(); old.kill(); } catch { /* already gone */ }
    await rpc('initialize', init.params);
    const r = await rpc(sess.method, { ...(sessBase?.params ?? sess.params), ...(sess.method === 'session/load' ? { sessionId: inner } : {}) });
    inner = r?.sessionId ?? inner;
    if (inner !== outer) tryWriteState(join(runDir(), aliasFile(outer)), { inner }); // Paseo only knows `outer`; the usage hook finds qwen's own chat file (the token counts) through this
    await rpc('session/set_mode', { sessionId: inner, modeId: roBaseMode });
  }
  // granted MCP servers (names resolved by the hub's own allowlist, never from the caller) join the session's own list; a read-only session gets none
  // 06-12 (hubram): the daemon injects its own MCP servers (Paseo agents + browser tools, `injectIntoAgents`) into every session/new; qwen connects to each before it answers, and while the daemon is busy that took 40-95 s (> the 60 s start limit). A hub worker never needs them (no recursion): only the servers granted by `route --mcp` are passed.
  const grant = (m) => { m.params.mcpServers = mcp?.servers?.length && !ro ? [...mcp.servers] : []; };
  // per-call tool log (provider-side tool_call updates) so unsafe clicks of a free lane can be audited afterwards
  const logTool = (u) => { if (!toolLog || !u || (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update')) return; try { appendFileSync(toolLog, JSON.stringify({ t: new Date().toISOString(), kind: u.sessionUpdate, id: u.toolCallId, title: u.title, status: u.status, input: u.rawInput }) + NL); } catch { /* best effort */ } };
  const reply = (id, result) => toClient({ jsonrpc: '2.0', id, result });
  const fail = (id, message) => toClient({ jsonrpc: '2.0', id, error: { code: -32602, message } });
  async function fromClient(l) {
    let m; try { m = JSON.parse(l); } catch { m = null; }
    if (m && beforeForward) await beforeForward(l, m);
    if (!m) return agent.stdin.write(l + NL);
    if (m.method === 'initialize') init = m;
    else if (m.method === 'session/new' || m.method === 'session/load') { sessBase = structuredClone(m); grant(m); sess = m; awaiting = m.id; if (m.method === 'session/load') inner = outer = m.params?.sessionId; }
    else if (m.method === 'session/prompt') { if (!prompted && mcp?.preamble && !ro && Array.isArray(m.params?.prompt)) m.params.prompt = [{ type: 'text', text: mcp.preamble }, ...m.params.prompt]; prompted = true; }
    else if (m.method === 'session/set_mode' && allowRo) {
      // deny by default: read-only unless the client names a mode the agent itself offers (a missing or unknown mode id never reaches the agent as a normal mode)
      if (m.params?.modeId === RO_MODE.id || !known.has(m.params?.modeId)) {
        if (ro) return reply(m.id, {});
        if (prompted || !sess) return fail(m.id, 'read-only must be chosen before the first prompt');
        try { await restartReadOnly(); } catch (e) { return fail(m.id, `read-only restart failed: ${e.message}`); }
        return reply(m.id, {});
      }
      if (ro) return fail(m.id, 'this session is read-only: its mode cannot be changed');
    }
    if (m.params?.sessionId && m.params.sessionId === outer && inner !== outer) m.params.sessionId = inner;
    if (typeof m.params?.modelId === 'string' && models.has(m.params.modelId)) m.params.modelId = models.get(m.params.modelId); // the plain id we advertised -> qwen's runtime id
    if (m.params?.configId === 'model' && typeof m.params.value === 'string' && models.has(m.params.value)) m.params.value = models.get(m.params.value);
    toAgent(m);
  }
  start(initialReadOnly); // eager: Paseo's first message (initialize) arrives at once, and a launcher with no ACP client still runs its agent
  let chain = Promise.resolve();
  lines(input, (l) => { if (l.trim()) chain = chain.then(() => fromClient(l)).catch((e) => process.stderr.write(`acp-proxy: ${e.message}${NL}`)); });
  // 06-12 (hubram): the daemon archives an agent by closing the launcher's stdin; qwen (cli-entry -> cli.js -> cli.js) does not exit on stdin EOF, so every archived Qwen agent kept ~450 MB (launcher + 3 node
  // processes) until the daemon restarted (116 node.exe, 8.9 GB). After the EOF, give the agent `graceMs` to leave by itself, then end its whole process tree and finish.
  const finish = () => { const a = agent; if (!a || a.exitCode !== null) return; const t = setTimeout(() => { killTree(a); exit(0); }, graceMs); t.unref?.(); a.once('exit', () => clearTimeout(t)); };
  input.on('end', () => chain.then(() => { agent?.stdin.end(); finish(); }));
  input.on('close', () => chain.then(finish));
  return { done, kill: () => agent?.kill() };
}
