import { formatTime } from './logic.mjs';

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const money = (minor) => `£${(Math.abs(minor) / 100).toFixed(2)}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function sourceRow(s, run, lastSuccess) {
  let detail;
  if (!s.ok) {
    detail = `<span class="bad">${esc(s.error)}</span>` +
      (lastSuccess ? `<br>Last worked ${formatTime(lastSuccess)}` : '');
  } else {
    const bits = [
      run.dryRun ? `would add ${s.added}` : s.added ? `${s.added} new` : 'nothing new',
    ];
    if (s.drift === 0) bits.push('balance matches Starling');
    else if (s.drift !== null) {
      bits.push(`Actual is ${money(s.drift)} ${s.drift > 0 ? 'above' : 'below'} Starling${run.dryRun ? ' before import' : ''}`);
    }
    if (s.unknownInternal) {
      bits.push(`${plural(s.unknownInternal, 'unrecognised transfer')} skipped`);
    }
    detail = bits.map(esc).join(' · ');
  }
  return `<li><i class="${s.ok ? 'ok' : 'no'}"></i><b>${esc(s.name)}</b><p>${detail}</p></li>`;
}

function runRow(r) {
  const added = r.sources.reduce((n, s) => n + (s.added || 0), 0);
  const failed = r.sources.filter((s) => !s.ok).map((s) => s.name);
  const text = r.error || (failed.length
    ? `${failed.join(', ')} failed`
    : `${r.dryRun ? 'preview, would add' : 'added'} ${added}`);
  return `<tr><td>${formatTime(r.at)}</td><td class="${r.ok ? '' : 'bad'}">${esc(text)}</td></tr>`;
}

export function renderPage(state, { enabled, running, nextAt, healthy }) {
  const run = state.runs?.[0];
  let headline = 'Waiting for the first run';
  if (running) headline = 'Syncing now';
  else if (run && !run.ok) headline = 'Last run failed';
  else if (run && !enabled) headline = 'Preview only, nothing is written';
  else if (run) headline = healthy ? 'Up to date' : 'Out of date';
  const when = [
    run && `ran ${formatTime(run.at)}`,
    nextAt && !running && `next ${formatTime(nextAt)}`,
  ].filter(Boolean).join(' · ');

  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="${running ? 5 : 60}">
<title>${run && !run.ok ? '✕ ' : ''}Starling sync</title>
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
<header><div><h1>Starling → Actual</h1><p class="${run && !run.ok ? 'bad' : ''}">${headline}</p><small>${when}</small></div>
<form method="post" action="/sync"><button${running ? ' disabled' : ''}>${enabled ? 'Sync now' : 'Preview again'}</button></form></header>
${run?.error ? `<p class="bad" style="padding:11px 0">${esc(run.error)}</p>` : ''}
<ul>${(run?.sources || []).map((s) => sourceRow(s, run, state.lastSuccessBySource?.[s.name])).join('')}</ul>
<table>${(state.runs || []).slice(0, 12).map(runRow).join('')}</table></html>`;
}
