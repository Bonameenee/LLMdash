#!/usr/bin/env node
// LLM-dash v0.3.0 - dashboard per il runner dell'agente.
// Nessuna dipendenza: solo moduli integrati di Node (>= 18).
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const VERSION = '0.3.0';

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

async function lmstudio() {
  const headers = API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {};
  const t0 = Date.now();
  try {
    const r = await fetch(`${API_BASE}/models`, { headers, signal: AbortSignal.timeout(4000) });
    const ms = Date.now() - t0;
    if (!r.ok) return { ok: false, ms, error: `HTTP ${r.status}` };
    const j = await r.json();
    const models = (j.data || []).map((m) => ({ id: m.id }));
    // API nativa di LM Studio: dice anche quali modelli sono caricati in memoria
    try {
      const nat = await fetch(API_BASE.replace(/\/v1$/, '/api/v0/models'), { headers, signal: AbortSignal.timeout(3000) });
      if (nat.ok) {
        const nj = await nat.json();
        // L'API nativa elenca tutti i modelli scaricati, con stato e dettagli: la usiamo come lista principale.
        const native = (nj.data || []).filter((m) => m.type !== 'embeddings').map((m) => ({
          id: m.id, state: m.state || null, arch: m.arch || null, quant: m.quantization || null,
          ctx: m.max_context_length || null, loadedCtx: m.loaded_context_length || null, publisher: m.publisher || null,
        }));
        if (native.length) return { ok: true, ms, models: native };
      }
    } catch { /* opzionale */ }
    return { ok: true, ms, models };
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
    if (req.method !== 'GET') return send(res, 405, { error: 'metodo non ammesso' });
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
