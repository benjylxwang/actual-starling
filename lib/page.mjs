import { formatTime } from './logic.mjs';

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const money = (minor) => `£${(Math.abs(minor) / 100).toFixed(2)}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function changes(s, dryRun) {
  if (dryRun) return `would add ${s.added}`;
  const bits = [
    s.added && `${s.added} new`,
    s.corrected && `${s.corrected} settled or corrected`,
    s.removed && `${s.removed} cancelled`,
  ].filter(Boolean);
  return bits.join(', ') || 'nothing new';
}

function sourceRow([name, s]) {
  let detail;
  if (!s.ok) {
    detail = `<span class="bad">${esc(s.error)}</span>` +
      (s.lastSuccess ? `<br>Last worked ${formatTime(s.lastSuccess)}` : '');
  } else {
    const bits = [];
    if (s.drift === 0) bits.push('Balance matches Starling');
    else if (s.drift !== null && s.drift !== undefined) {
      bits.push(`Actual is ${money(s.drift)} ${s.drift > 0 ? 'above' : 'below'} Starling${s.dryRun ? ' before import' : ''}`);
    }
    bits.push(changes(s, s.dryRun));
    if (s.unknownInternal) {
      bits.push(`${plural(s.unknownInternal, 'unrecognised transfer')} skipped`);
    }
    if (s.needsAttention) {
      bits.push(`${plural(s.needsAttention, 'split payment')} changed amount: fix by hand`);
    }
    detail = bits.map(esc).join(' · ');
  }
  return `<li><i class="${s.ok ? 'ok' : 'no'}"></i><b>${esc(name)}</b><p>${detail}</p></li>`;
}

function runRow(r) {
  const failed = r.sources.filter((s) => !s.ok).map((s) => s.name);
  const total = { added: 0, corrected: 0, removed: 0 };
  for (const s of r.sources) for (const k in total) total[k] += s[k] || 0;
  const text = r.error || (failed.length
    ? `${failed.join(', ')} failed`
    : `${r.partial ? `${r.sources.map((s) => s.name).join(', ')}: ` : ''}${changes(total, r.dryRun)}`);
  return `<tr><td>${formatTime(r.at)}</td><td class="${r.ok ? '' : 'bad'}">${esc(text)}</td></tr>`;
}

export function renderPage(state, { enabled, running, nextAt, healthy, webhooks }) {
  const run = state.lastRun;
  const sources = Object.entries(state.sources || {});
  const bad = !!run && (!!run.error || sources.some(([, s]) => !s.ok));
  let headline = 'Waiting for the first run';
  if (running) headline = 'Syncing now';
  else if (bad) headline = 'Last run failed';
  else if (run && !enabled) headline = 'Preview only, nothing is written';
  else if (run) headline = healthy ? 'Up to date' : 'Out of date';
  const when = [
    run && `ran ${formatTime(run.at)}`,
    nextAt && !running && `next ${formatTime(nextAt)}`,
  ].filter(Boolean).join(' · ');
  let instant = 'Instant updates are not set up';
  if (webhooks) {
    instant = state.lastWebhook
      ? `Starling last sent an update ${formatTime(state.lastWebhook)}`
      : 'Instant updates are on, none received yet';
  }

  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="${running ? 5 : 60}">
<title>${bad ? '✕ ' : ''}Starling sync</title>
<style>
:root{color-scheme:light dark;--bg:#fbfaf7;--ink:#22262b;--dim:#6b7078;--line:#e4e1d9;--accent:#2f4b7c;--bad:#a8322a;--ok:#3d7a4e}
@media(prefers-color-scheme:dark){:root{--bg:#17191c;--ink:#e6e4df;--dim:#9a9ea5;--line:#2d3035;--accent:#9db7e4;--bad:#ee8b82;--ok:#7fbf90}}
body{margin:0 auto;max-width:34rem;padding:16px;background:var(--bg);color:var(--ink);font:15px/1.45 Inter,system-ui,sans-serif}
header{display:flex;align-items:center;gap:12px;padding-bottom:12px;border-bottom:1px solid var(--line)}
header div{flex:1}h1{margin:0;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--dim)}
p{margin:0;color:var(--dim);font-size:13px;overflow-wrap:anywhere}header p{color:var(--ink);font-size:15px}
small{color:var(--dim)}button{font:inherit;font-size:13px;padding:8px 12px;color:var(--accent);background:none;border:1px solid var(--line);border-radius:6px;cursor:pointer}
button:disabled{opacity:.5}ul{list-style:none;margin:0;padding:0}
li{display:grid;grid-template-columns:8px 1fr;column-gap:10px;align-items:center;padding:11px 0;border-bottom:1px solid var(--line)}
li p{grid-column:2}i{width:8px;height:8px;border-radius:50%}.ok{background:var(--ok)}.no{background:var(--bad)}.bad{color:var(--bad)}
b{font-weight:550}table{width:100%;margin-top:14px;font-size:13px;border-spacing:0;color:var(--dim)}td{padding:3px 0;vertical-align:top}td:first-child{width:8.5rem;white-space:nowrap}
</style>
<header><div><h1>Starling → Actual</h1><p class="${bad ? 'bad' : ''}">${headline}</p><small>${when}</small></div>
<form method="post" action="/sync"><button${running ? ' disabled' : ''}>${enabled ? 'Sync now' : 'Preview again'}</button></form></header>
${run?.error ? `<p class="bad" style="padding:11px 0">${esc(run.error)}</p>` : ''}
<ul>${sources.map(sourceRow).join('')}</ul>
<p style="padding-top:11px">${instant}</p>
<table>${(state.runs || []).slice(0, 12).map(runRow).join('')}</table></html>`;
}
