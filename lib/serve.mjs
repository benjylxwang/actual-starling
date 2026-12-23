// Long-running mode: sync on a schedule and whenever Starling says something
// changed, and show how it is going.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fork } from 'node:child_process';
import { health } from './logic.mjs';
import { renderPage } from './page.mjs';
import { accountOf, isSigned } from './webhook.mjs';

const RUN_TIMEOUT_MS = 10 * 60_000;
const RETRY_MS = 15 * 60_000;
const WEBHOOK_PATH = '/hooks/starling/feed-item';
const EVERYTHING = '*';

export function recordRun(state, run) {
  const next = { ...state };
  // Quiet runs started by a webhook would push real news off the list.
  const changed = run.sources.some((s) => s.added || s.corrected || s.removed);
  if (!run.partial || changed || !run.ok) {
    next.runs = [run, ...(state.runs || [])].slice(0, 50);
  }
  next.lastRun = { at: run.at, ok: run.ok, dryRun: run.dryRun, error: run.error };
  // A run-level error means nothing reached the Actual server.
  if (!run.error) {
    const sources = run.partial ? { ...state.sources } : {};
    for (const s of run.sources) {
      const lastSuccess = s.ok && !run.dryRun ? run.at : state.sources?.[s.name]?.lastSuccess;
      sources[s.name] = { ...s, dryRun: run.dryRun, lastSuccess };
    }
    next.sources = sources;
  }
  if (run.dryRun) return next;
  if (!run.ok) next.failuresInARow = (state.failuresInARow || 0) + 1;
  else if (!run.partial) {
    next.failuresInARow = 0;
    next.lastSuccess = run.at;
  }
  return next;
}

export function startServer({
  dataDir, port, intervalMs, enabled, entry, webhookKeys = [], settleMs = 1000,
}) {
  const file = path.join(dataDir, 'status.json');
  fs.mkdirSync(dataDir, { recursive: true });
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`status.json unreadable: ${err.message}`);
  }
  const startedAt = Date.now();
  const waiting = new Set(); // accountUids to sync next, or EVERYTHING
  let child = null;
  let timer = null;
  let nextAt = null;

  function save() {
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(state));
      fs.renameSync(`${file}.tmp`, file);
    } catch (err) {
      console.error(`could not save status: ${err.message}`);
    }
  }

  function schedule(ms) {
    clearTimeout(timer);
    nextAt = new Date(Date.now() + ms).toISOString();
    timer = setTimeout(() => request(EVERYTHING), ms);
  }

  function request(what) {
    waiting.add(what);
    startNext();
  }

  // Each sync is its own process: the Actual API keeps global state, and a
  // crash or hang in it must not take the status page down.
  function startNext() {
    if (child || waiting.size === 0) return;
    let what = EVERYTHING;
    if (waiting.has(EVERYTHING)) waiting.clear();
    else {
      [what] = waiting;
      waiting.delete(what);
    }
    const all = what === EVERYTHING;
    if (all) clearTimeout(timer);
    const at = new Date().toISOString();
    let run = null;
    child = fork(entry, [
      'import',
      ...(all ? [] : [`--account=${what}`]),
      ...(enabled ? [] : ['--dry-run']),
    ]);
    const running = child;
    const killer = setTimeout(() => running.kill('SIGKILL'), RUN_TIMEOUT_MS);
    running.on('message', (m) => { run = m; });
    let finished = false;
    const finish = (why) => {
      if (finished) return;
      finished = true;
      clearTimeout(killer);
      child = null;
      run ??= {
        at, dryRun: !enabled, partial: !all, ok: false, sources: [],
        error: `Sync stopped unexpectedly (${why})`,
      };
      state = recordRun(state, run);
      save();
      if (!run.ok) schedule(Math.min(RETRY_MS, intervalMs));
      else if (all) schedule(intervalMs);
      startNext();
    };
    running.on('error', (err) => finish(err.message));
    running.on('exit', (code, signal) => finish(signal || `exit ${code}`));
  }

  function receiveWebhook(req, res) {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        res.writeHead(413).end();
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (!isSigned(body, req.headers['x-hook-signature'], webhookKeys)) {
        console.error('webhook refused: bad signature');
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200).end(); // Starling allows two seconds: answer first
      state = { ...state, lastWebhook: new Date().toISOString() };
      save();
      // One purchase can send several; let them land, then sync once.
      const account = accountOf(body) || EVERYTHING;
      setTimeout(() => request(account), settleMs);
    });
  }

  const check = () =>
    health(state, { enabled, intervalMs, startedAt, now: Date.now() });

  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname === '/api/health') {
      const h = check();
      res.writeHead(h.ok ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...h, lastSuccess: state.lastSuccess || null }));
    } else if (pathname === WEBHOOK_PATH && req.method === 'POST' && webhookKeys.length) {
      receiveWebhook(req, res);
    } else if (pathname === '/sync' && req.method === 'POST') {
      // Refuse posts made by other websites.
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') {
        res.writeHead(403).end();
        return;
      }
      request(EVERYTHING);
      res.writeHead(303, { Location: '/' }).end();
    } else if (pathname === '/' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(renderPage(state, {
        enabled, running: !!child, nextAt, healthy: check().ok, webhooks: webhookKeys.length > 0,
      }));
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(port, () => {
    console.log(
      `Status page on :${server.address().port} (${enabled ? 'syncing' : 'preview only'}, ` +
        `${webhookKeys.length} webhook keys)`,
    );
    request(EVERYTHING);
  });
  const stop = () => {
    child?.kill();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  return server;
}
