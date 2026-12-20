#!/usr/bin/env node
// LLM-dash v0.6.1 - dashboard per il runner dell'agente.
// Nessuna dipendenza: solo moduli integrati di Node (>= 18).
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const VERSION = '0.6.1';

const PORT = Number(process.env.DASH_PORT) || 8081;
const HOST = process.env.DASH_HOST || '0.0.0.0';
const USER = process.env.DASH_USER || 'admin';
const PASS = process.env.DASH_PASS || '';
const API_BASE = (process.env.AGENT_API_BASE || 'http://192.168.88.254:1234/v1').replace(/\/$/, '');
const API_KEY = process.env.AGENT_API_KEY || '';
const LOG = process.env.DASH_AIDER_LOG || '/home/runner/actions-runner/_work/_temp/paddock-agent/aider.log';
const HISTORY = process.env.DASH_HISTORY || '/home/runner/agent-history';
// Cartella di stato dell'aggiornamento: STATE è di root (sola lettura per noi),
// STATE/req è scrivibile da runner e contiene solo il file di richiesta.
const STATE = process.env.DASH_STATE || '/var/lib/llm-dash';
// Progetti selezionabili (owner/repo, separati da virgola) e token GitHub fine-grained con solo Issues in scrittura.
const REPOS = (process.env.DASH_REPOS || 'Bonameenee/paddock-draft').split(',').map((r) => r.trim()).filter(Boolean);
const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const GH_API = process.env.GITHUB_API || 'https://api.github.com';
// Le uniche label che la dashboard può mettere o togliere, per tipo di oggetto.
const LABELS = { issue: ['agent'], pr: ['claude-review', 'agent-fix', 'claude-fix'] };
// Merge dalla dashboard: spento di default, serve anche Contents in scrittura sul token.
const ALLOW_MERGE = process.env.DASH_ALLOW_MERGE === '1';
const MERGE_METHOD = ['merge', 'squash', 'rebase'].includes(process.env.DASH_MERGE_METHOD) ? process.env.DASH_MERGE_METHOD : 'merge';

if (!PASS) {
  console.error('DASH_PASS non impostata: mi rifiuto di partire senza password.');
  process.exit(1);
}

const INDEX = await fs.readFile(new URL('./index.html', import.meta.url), 'utf8');

// ---------- autenticazione Basic ----------
function authorized(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const given = Buffer.from(h.slice(6), 'base64');
  const want = Buffer.from(`${USER}:${PASS}`);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

// ---------- raccolta dati ----------
async function system() {
  const st = await fs.statfs('/').catch(() => null);
  return {
    hostname: os.hostname(),
    uptime: os.uptime(),
    load: os.loadavg(),
    cpus: os.cpus().length,
    memTotal: os.totalmem(),
    memFree: os.freemem(),
    diskTotal: st ? st.blocks * st.bsize : null,
    diskFree: st ? st.bavail * st.bsize : null,
  };
}

async function runnerService() {
  try {
    const { stdout } = await run('systemctl', ['list-units', 'actions.runner.*', '--all', '--no-legend', '--plain']);
    return stdout.trim().split('\n').filter(Boolean).map((l) => {
      const [unit, load, active, sub] = l.trim().split(/\s+/);
      return { unit, load, active, sub };
    });
  } catch (e) {
    return [{ unit: 'errore', active: String(e.message).slice(0, 120) }];
  }
}

async function agentProcesses() {
  try {
    const { stdout } = await run('ps', ['-eo', 'pid,etimes,args', '--no-headers']);
    return stdout.split('\n')
      .map((l) => l.trim())
      .filter((l) => /aider|run\.mjs/.test(l) && !l.includes('server.mjs'))
      .map((l) => {
        const m = l.match(/^(\d+)\s+(\d+)\s+(.*)$/);
        return m ? { pid: +m[1], seconds: +m[2], cmd: m[3].slice(0, 160) } : null;
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

// LM Studio viene interrogato al massimo una volta ogni 30 s, qualunque sia il numero di schede aperte,
// con una sola richiesta (API nativa); /v1/models solo se quella non risponde.
const LM_TTL = Number(process.env.DASH_LM_TTL || 30) * 1000;
let lmCache = null, lmPending = null;
async function lmstudio() {
  if (lmCache && Date.now() - lmCache.at < LM_TTL) return lmCache.data;
  if (!lmPending) lmPending = lmstudioFetch().then((data) => { lmCache = { at: Date.now(), data }; return data; }).finally(() => { lmPending = null; });
  return lmPending;
}
async function lmstudioFetch() {
  const headers = API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {};
  const t0 = Date.now();
  try {
    const nat = await fetch(API_BASE.replace(/\/v1$/, '/api/v0/models'), { headers, signal: AbortSignal.timeout(4000) });
    if (nat.ok) {
      const nj = await nat.json();
      const models = (nj.data || []).filter((m) => m.type !== 'embeddings').map((m) => ({
        id: m.id, state: m.state || null, arch: m.arch || null, quant: m.quantization || null,
        ctx: m.max_context_length || null, loadedCtx: m.loaded_context_length || null, publisher: m.publisher || null,
      }));
      return { ok: true, ms: Date.now() - t0, models };
    }
  } catch { /* si prova /v1/models */ }
  try {
    const r = await fetch(`${API_BASE}/models`, { headers, signal: AbortSignal.timeout(4000) });
    const ms = Date.now() - t0;
    if (!r.ok) return { ok: false, ms, error: `HTTP ${r.status}` };
    const j = await r.json();
    return { ok: true, ms, models: (j.data || []).map((m) => ({ id: m.id })) };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: e.name === 'TimeoutError' ? 'timeout 4s' : e.message };
  }
}

async function history(limit = 20) {
  let names;
  try { names = await fs.readdir(HISTORY); } catch { return []; }
  const items = await Promise.all(names.map(async (name) => {
    const dir = `${HISTORY}/${name}`;
    const st = await fs.stat(dir).catch(() => null);
    if (!st || !st.isDirectory()) return null;
    let result = null;
    try { result = JSON.parse(await fs.readFile(`${dir}/result.json`, 'utf8')); } catch { /* manca o non valido */ }
    return { name, mtime: st.mtimeMs, result };
  }));
  return items.filter(Boolean).sort((a, b) => b.mtime - a.mtime).slice(0, limit);
}

async function tailLog(maxBytes = 64 * 1024) {
  let fh;
  try {
    fh = await fs.open(LOG, 'r');
    const { size, mtimeMs } = await fh.stat();
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const text = buf.toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    return { exists: true, size, mtime: mtimeMs, text: start > 0 ? text.slice(text.indexOf('\n') + 1) : text };
  } catch {
    return { exists: false, text: '' };
  } finally {
    await fh?.close();
  }
}

async function updateInfo() {
  const read = (f) => fs.readFile(`${STATE}/${f}`, 'utf8').catch(() => '');
  const [log, commit] = await Promise.all([read('update.log'), read('commit')]);
  const pending = await fs.stat(`${STATE}/req/update-request`).then(() => true, () => false);
  return { commit: commit.trim(), pending, log: log.split('\n').slice(-40).join('\n') };
}

async function requestUpdate() {
  await fs.writeFile(`${STATE}/req/update-request`, `${new Date().toISOString()}\n`);
}

// ---------- GitHub ----------
async function gh(path, opts = {}) {
  if (!GH_TOKEN) throw new Error('GITHUB_TOKEN non impostato');
  const r = await fetch(`${GH_API}${path}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'llm-dash', ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
    signal: AbortSignal.timeout(10000),
  });
  if (r.status === 204) return null;
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`GitHub ${r.status}: ${j?.message || 'errore'}`);
  return j;
}

const issueCache = new Map(); // repo -> { at, data }
async function issues(repo, force = false) {
  const c = issueCache.get(repo);
  if (!force && c && Date.now() - c.at < 30000) return c.data;
  const all = [];
  for (let page = 1; page <= 5; page++) {
    const batch = await gh(`/repos/${repo}/issues?state=open&per_page=100&page=${page}`);
    all.push(...batch);
    if (batch.length < 100) break;
  }
  const data = all.filter((i) => !i.pull_request).map((i) => ({
    number: i.number, title: i.title, url: i.html_url, updated: i.updated_at,
    labels: i.labels.map((l) => (typeof l === 'string' ? l : l.name)),
  }));
  issueCache.set(repo, { at: Date.now(), data });
  return data;
}

// Esecuzioni recenti delle Actions (servono anche per lo stato dei controlli delle PR)
const runCache = new Map();
async function runs(repo, force = false) {
  const c = runCache.get(repo);
  if (!force && c && Date.now() - c.at < 15000) return c.data;
  const j = await gh(`/repos/${repo}/actions/runs?per_page=60`);
  const data = (j.workflow_runs || []).map((r) => ({
    id: r.id, name: r.name, title: r.display_title, event: r.event, status: r.status, conclusion: r.conclusion,
    branch: r.head_branch, sha: r.head_sha, number: r.run_number, url: r.html_url, created: r.created_at, updated: r.updated_at,
  }));
  runCache.set(repo, { at: Date.now(), data });
  return data;
}

// Riassunto dei controlli su un commit: l'ultima esecuzione di ogni workflow conta.
function checksFor(allRuns, sha) {
  const latest = new Map();
  for (const r of allRuns.filter((x) => x.sha === sha)) if (!latest.has(r.name)) latest.set(r.name, r);
  const list = [...latest.values()];
  if (!list.length) return { state: 'none', list };
  if (list.some((r) => r.status !== 'completed')) return { state: 'running', list };
  if (list.some((r) => !['success', 'skipped', 'neutral'].includes(r.conclusion))) return { state: 'failure', list };
  return { state: 'success', list };
}

function verdictOf(body) {
  const t = (body || '').toLowerCase();
  if (/do not merge/.test(t)) return 'do-not-merge';
  if (/fix first/.test(t)) return 'fix-first';
  if (/\bmerge\b/.test(t)) return 'merge';
  return 'unknown';
}

const prCache = new Map();
async function prs(repo, force = false) {
  const c = prCache.get(repo);
  if (!force && c && Date.now() - c.at < 30000) return c.data;
  const [list, allRuns] = await Promise.all([gh(`/repos/${repo}/pulls?state=open&per_page=50`), runs(repo, force).catch(() => null)]);
  const data = await Promise.all(list.map(async (p) => {
    let review = null;
    try {
      const comments = await gh(`/repos/${repo}/issues/${p.number}/comments?per_page=100`);
      const last = comments.filter((cm) => cm.user && cm.user.type === 'Bot' && /claude/i.test(cm.user.login)).pop();
      if (last) review = { verdict: verdictOf(last.body), at: last.created_at, url: last.html_url };
    } catch { /* commenti non leggibili: niente verdetto */ }
    return {
      number: p.number, title: p.title, url: p.html_url, draft: p.draft, branch: p.head.ref, sha: p.head.sha,
      labels: p.labels.map((l) => l.name), author: p.user && p.user.login, updated: p.updated_at,
      checks: allRuns ? checksFor(allRuns, p.head.sha).state : 'unknown', review,
    };
  }));
  prCache.set(repo, { at: Date.now(), data });
  return data;
}

async function mergePr(repo, number) {
  let pr = await gh(`/repos/${repo}/pulls/${number}`);
  if (pr.mergeable === null) { await new Promise((r) => setTimeout(r, 2000)); pr = await gh(`/repos/${repo}/pulls/${number}`); }
  if (pr.state !== 'open') throw new Error('PR non aperta');
  if (pr.draft) throw new Error('PR in bozza');
  if (pr.mergeable !== true) throw new Error('PR non mergeable (conflitti o stato non calcolato): allineala con main');
  if (pr.labels.some((l) => l.name === 'agent-failed')) throw new Error('PR con agent-failed');
  const ck = checksFor(await runs(repo, true), pr.head.sha);
  if (ck.state !== 'success') throw new Error(`controlli non verdi (${ck.state})`);
  await gh(`/repos/${repo}/pulls/${number}/merge`, { method: 'PUT', body: JSON.stringify({ merge_method: MERGE_METHOD, sha: pr.head.sha }) });
  prCache.delete(repo); issueCache.delete(repo); runCache.delete(repo);
}

// kind: issue | pr. action: add | remove | restart (togli e rimetti: i workflow partono solo sull'evento "labeled")
async function setLabel(repo, number, label, action, kind) {
  const base = `/repos/${repo}/issues/${number}/labels`;
  if (action !== 'remove') {
    const issue = await gh(`/repos/${repo}/issues/${number}`);
    const names = issue.labels.map((l) => (typeof l === 'string' ? l : l.name));
    if (kind === 'issue' && issue.pull_request) throw new Error('è una PR, non una issue');
    if (kind === 'pr' && !issue.pull_request) throw new Error('è una issue, non una PR');
    if (issue.state !== 'open') throw new Error('chiusa');
    if (kind === 'issue' && names.includes('protected')) throw new Error('issue protected: non è per l\'agente');
  }
  if (action === 'remove' || action === 'restart') {
    await gh(`${base}/${encodeURIComponent(label)}`, { method: 'DELETE' }).catch((e) => { if (!/404/.test(e.message)) throw e; });
  }
  if (action === 'add' || action === 'restart') {
    await gh(base, { method: 'POST', body: JSON.stringify({ labels: [label] }) });
  }
  issueCache.delete(repo); prCache.delete(repo);
}

async function readJson(req, max = 4096) {
  let body = '';
  for await (const chunk of req) { body += chunk; if (body.length > max) throw new Error('richiesta troppo grande'); }
  return JSON.parse(body || '{}');
}

// ---------- server ----------
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

http.createServer(async (req, res) => {
  if (!authorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="paddock-dash"' });
    return res.end('Autenticazione richiesta');
  }
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/update' && req.method === 'POST') {
      // Header personalizzato obbligatorio: un altro sito non può inviarlo senza CORS (protezione CSRF).
      if (req.headers['x-dash'] !== '1') return send(res, 403, { error: 'header mancante' });
      await requestUpdate();
      return send(res, 202, { ok: true });
    }
    if (url.pathname === '/api/label' && req.method === 'POST') {
      if (req.headers['x-dash'] !== '1') return send(res, 403, { error: 'header mancante' });
      const { repo, number, label, action, kind = 'issue' } = await readJson(req);
      if (!REPOS.includes(repo)) return send(res, 400, { error: 'progetto non in DASH_REPOS' });
      if (!Number.isInteger(number) || number < 1) return send(res, 400, { error: 'numero non valido' });
      if (!LABELS[kind] || !LABELS[kind].includes(label)) return send(res, 400, { error: 'label non ammessa' });
      if (!['add', 'remove', 'restart'].includes(action)) return send(res, 400, { error: 'azione non valida' });
      try { await setLabel(repo, number, label, action, kind); } catch (e) { return send(res, 409, { error: e.message }); }
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/merge' && req.method === 'POST') {
      if (req.headers['x-dash'] !== '1') return send(res, 403, { error: 'header mancante' });
      if (!ALLOW_MERGE) return send(res, 403, { error: 'merge disattivato (DASH_ALLOW_MERGE)' });
      const { repo, number } = await readJson(req);
      if (!REPOS.includes(repo)) return send(res, 400, { error: 'progetto non in DASH_REPOS' });
      if (!Number.isInteger(number) || number < 1) return send(res, 400, { error: 'numero non valido' });
      try { await mergePr(repo, number); } catch (e) { return send(res, 409, { error: e.message }); }
      return send(res, 200, { ok: true });
    }
    if (req.method !== 'GET') return send(res, 405, { error: 'metodo non ammesso' });
    if (url.pathname === '/api/projects') return send(res, 200, { repos: REPOS, token: !!GH_TOKEN, allowMerge: ALLOW_MERGE, mergeMethod: MERGE_METHOD });
    if (url.pathname === '/api/prs' || url.pathname === '/api/runs') {
      const repo = url.searchParams.get('repo');
      if (!REPOS.includes(repo)) return send(res, 400, { error: 'progetto non in DASH_REPOS' });
      const force = url.searchParams.get('force') === '1';
      try { return send(res, 200, url.pathname === '/api/prs' ? await prs(repo, force) : (await runs(repo, force)).slice(0, 25)); }
      catch (e) { return send(res, 502, { error: e.message }); }
    }
    if (url.pathname === '/api/issues') {
      const repo = url.searchParams.get('repo');
      if (!REPOS.includes(repo)) return send(res, 400, { error: 'progetto non in DASH_REPOS' });
      try { return send(res, 200, await issues(repo, url.searchParams.get('force') === '1')); }
      catch (e) { return send(res, 502, { error: e.message }); }
    }
    if (url.pathname === '/api/update') return send(res, 200, await updateInfo());
    if (url.pathname === '/') return send(res, 200, INDEX.replace('__VERSION__', VERSION), 'text/html');
    if (url.pathname === '/api/status') {
      const [sys, svc, procs, lm] = await Promise.all([system(), runnerService(), agentProcesses(), lmstudio()]);
      return send(res, 200, { version: VERSION, now: Date.now(), system: sys, runner: svc, agent: procs, lmstudio: lm });
    }
    if (url.pathname === '/api/history') return send(res, 200, await history());
    if (url.pathname === '/api/log') return send(res, 200, await tailLog());
    return send(res, 404, { error: 'non trovato' });
  } catch (e) {
    return send(res, 500, { error: e.message });
  }
}).listen(PORT, HOST, () => console.log(`LLM-dash v${VERSION} su http://${HOST}:${PORT}`));
