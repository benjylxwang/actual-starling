// Long-running mode: sync on a schedule and show how it is going.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fork } from 'node:child_process';
import { health } from './logic.mjs';
import { renderPage } from './page.mjs';

const RUN_TIMEOUT_MS = 10 * 60_000;
const RETRY_MS = 15 * 60_000;

export function recordRun(state, run) {
  const next = { ...state, runs: [run, ...(state.runs || [])].slice(0, 50) };
  if (run.dryRun) return next;
  next.failuresInARow = run.ok ? 0 : (state.failuresInARow || 0) + 1;
  if (run.ok) next.lastSuccess = run.at;
  // A run-level error means nothing reached the Actual server.
  if (!run.error) {
    next.lastSuccessBySource = { ...state.lastSuccessBySource };
    for (const s of run.sources) if (s.ok) next.lastSuccessBySource[s.name] = run.at;
  }
  return next;
}

export function startServer({ dataDir, port, intervalMs, enabled, entry }) {
  const file = path.join(dataDir, 'status.json');
  fs.mkdirSync(dataDir, { recursive: true });
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`status.json unreadable: ${err.message}`);
  }
  const startedAt = Date.now();
  let child = null;
  let timer = null;
  let nextAt = null;

  function schedule(ms) {
    clearTimeout(timer);
    nextAt = new Date(Date.now() + ms).toISOString();
    timer = setTimeout(sync, ms);
  }

  // Each sync is its own process: the Actual API keeps global state, and a
  // crash or hang in it must not take the status page down.
  function sync() {
    if (child) return;
    clearTimeout(timer);
    const at = new Date().toISOString();
    let run = null;
    child = fork(entry, ['import', ...(enabled ? [] : ['--dry-run'])]);
    const killer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);
    child.on('message', (m) => { run = m; });
    let finished = false;
    const finish = (why) => {
      if (finished) return;
      finished = true;
      clearTimeout(killer);
      child = null;
      run ??= { at, dryRun: !enabled, ok: false, sources: [], error: `Sync stopped unexpectedly (${why})` };
      state = recordRun(state, run);
      try {
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(state));
        fs.renameSync(`${file}.tmp`, file);
      } catch (err) {
        console.error(`could not save status: ${err.message}`);
      }
      schedule(run.ok ? intervalMs : Math.min(RETRY_MS, intervalMs));
    };
    child.on('error', (err) => finish(err.message));
    child.on('exit', (code, signal) => finish(signal || `exit ${code}`));
  }

  const check = () =>
    health(state, { enabled, intervalMs, startedAt, now: Date.now() });

  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname === '/api/health') {
      const h = check();
      res.writeHead(h.ok ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...h, lastSuccess: state.lastSuccess || null }));
    } else if (pathname === '/sync' && req.method === 'POST') {
      // Refuse posts made by other websites.
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') {
        res.writeHead(403).end();
        return;
      }
      sync();
      res.writeHead(303, { Location: '/' }).end();
    } else if (pathname === '/' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(renderPage(state, { enabled, running: !!child, nextAt, healthy: check().ok }));
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(port, () => {
    console.log(`Status page on :${server.address().port} (${enabled ? 'syncing' : 'preview only'})`);
    sync();
  });
  const stop = () => {
    child?.kill();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  return server;
}
