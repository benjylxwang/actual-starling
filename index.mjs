#!/usr/bin/env node
// actual-starling — unofficial Starling Bank -> Actual Budget importer.
// Uses a Starling personal access token (read-only) and the official
// @actual-app/api package. Not affiliated with Starling or Actual.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSources } from './lib/logic.mjs';
import { createStarling } from './lib/starling.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- Tiny .env loader (no dependency) -------------------------------------
// Loads KEY=VALUE lines from .env in the project root into process.env,
// without overwriting variables already set in the real environment.
function loadDotEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  const text = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadDotEnv();

// --- Config ---------------------------------------------------------------
const flag = (value) => /^(1|true|yes)$/i.test(value || '');

const config = {
  starling: createStarling(
    (process.env.STARLING_BASE_URL || 'https://api.starlingbank.com').replace(/\/$/, ''),
  ),
  sources: parseSources(process.env),
  lookbackDays: Number(process.env.LOOKBACK_DAYS || 30),
  statusNote: flag(process.env.ACTUAL_STATUS_NOTE),
  actual: {
    serverURL: process.env.ACTUAL_SERVER_URL,
    password: process.env.ACTUAL_PASSWORD,
    syncId: process.env.ACTUAL_SYNC_ID,
    e2ePassword: process.env.ACTUAL_E2E_PASSWORD || undefined,
    dataDir: process.env.ACTUAL_DATA_DIR || path.join(__dirname, '.actual-cache'),
  },
};

// --- Modes ----------------------------------------------------------------
async function runDiscover() {
  const { sources, starling } = config;
  if (sources.length === 0) {
    console.log('No SOURCE_n_STARLING_TOKEN configured. Nothing to discover.');
    return;
  }
  // One token may appear once per real account; dedupe by token value.
  const seen = new Set();
  const maxTs = new Date().toISOString();
  const minTs = new Date(Date.now() - config.lookbackDays * 86_400_000).toISOString();

  for (const source of sources) {
    if (seen.has(source.token)) continue;
    seen.add(source.token);
    console.log(`\n=== Token for ${source.name} (SOURCE_${source.index}) ===`);

    let accounts = [];
    try {
      accounts = await starling.accounts(source.token);
    } catch (err) {
      console.log(`  accounts: FAILED — ${err.message}`);
      continue;
    }

    for (const acc of accounts) {
      console.log(`\n  Account: ${acc.name || '(unnamed)'}`);
      console.log(`    accountUid:      ${acc.accountUid}`);
      console.log(`    accountType:     ${acc.accountType}`);
      console.log(`    defaultCategory: ${acc.defaultCategory}`);
      console.log(`    currency:        ${acc.currency}`);

      try {
        const bal = await starling.balance(source.token, acc.accountUid);
        const eff = bal.effectiveBalance;
        if (eff) {
          console.log(
            `    balance:         ${eff.minorUnits} (${eff.currency}, minor units)`,
          );
        }
      } catch (err) {
        console.log(`    balance:         unavailable (${err.message})`);
      }

      try {
        const spaces = await starling.spaces(source.token, acc.accountUid);
        if (spaces.length) console.log('    spaces:');
        for (const s of spaces) {
          console.log(`      - [${s.kind}] ${s.name} [${s.categoryUid}]`);
        }
      } catch (err) {
        console.log(`    spaces:          FAILED, import needs these (${err.message})`);
      }

      // Sample raw feed items so the user can confirm how Space transfers tag.
      try {
        const feed = await starling.feed(
          source.token,
          acc.accountUid,
          acc.defaultCategory,
          minTs,
          maxTs,
        );
        console.log(`    sample feed items (${feed.length} in window):`);
        for (const item of feed.slice(0, 3)) {
          console.log(
            `      - ${item.direction} ${item.amount?.minorUnits} ` +
              `source=${item.source} counterPartyType=${item.counterPartyType} ` +
              `name=${item.counterPartyName || ''} status=${item.status}`,
          );
        }
      } catch (err) {
        console.log(`    feed:            unavailable (${err.message})`);
      }
    }
  }
}

async function runListAccounts() {
  const { withActual } = await import('./lib/sync.mjs');
  await withActual(config.actual, async (api) => {
    console.log('Actual accounts:');
    for (const a of await api.getAccounts()) {
      const flags = [a.offbudget ? 'off-budget' : null, a.closed ? 'closed' : null]
        .filter(Boolean)
        .join(', ');
      // The newest transaction tells you which START_DATE to use.
      const txns = await api.getTransactions(a.id, '1970-01-01', '2999-12-31');
      const newest = txns.map((t) => t.date).sort().at(-1) || 'none';
      console.log(`  ${a.id}  ${a.name}${flags ? `  (${flags})` : ''}  newest: ${newest}`);
    }
  });
}

async function runImport(dryRun) {
  const { runSync, describeRun } = await import('./lib/sync.mjs');
  if (dryRun) {
    console.log('DRY RUN — computing changes only, nothing will be written.');
  }
  const onlyAccount = argv.find((a) => a.startsWith('--account='))?.slice(10);
  const run = await runSync(config, { dryRun, onlyAccount });
  console.log(describeRun(run));
  if (process.send) await new Promise((done) => process.send(run, done));
  // Explicit: Actual can leave handles open, and cron needs the exit code.
  process.exit(run.ok ? 0 : 1);
}

async function runServe() {
  const { startServer } = await import('./lib/serve.mjs');
  const { parseKeys } = await import('./lib/webhook.mjs');
  const minutes = Number(process.env.SYNC_INTERVAL_MINUTES || 60);
  if (!(minutes >= 5)) throw new Error('SYNC_INTERVAL_MINUTES must be 5 or more');
  startServer({
    dataDir: process.env.DATA_DIR || path.join(__dirname, '.actual-cache'),
    port: Number(process.env.PORT || 3011),
    intervalMs: minutes * 60_000,
    // Off by default, so a new install previews before it writes anything.
    enabled: flag(process.env.SYNC_ENABLED),
    webhookKeys: parseKeys(process.env.STARLING_WEBHOOK_PUBLIC_KEYS),
    entry: fileURLToPath(import.meta.url),
  });
}

// --- Entry point ----------------------------------------------------------
const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run') || flag(process.env.DRY_RUN);
const mode = argv.find((a) => !a.startsWith('-')) || 'import';

const modes = {
  import: () => runImport(dryRun),
  discover: runDiscover,
  'list-accounts': runListAccounts,
  serve: runServe,
};

const handler = modes[mode];
if (!handler) {
  console.error(`Unknown mode "${mode}". Use: import | serve | discover | list-accounts`);
  console.error('Flags: --dry-run (import only)');
  process.exit(1);
}

handler().catch((err) => {
  console.error(err);
  process.exit(1);
});
