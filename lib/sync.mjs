// One sync run: Starling -> Actual. Returns a result object; never prints
// transaction details.
import fs from 'node:fs';
import * as api from '@actual-app/api';
import {
  feedItemToActual, isBeforeStart, mergeNote, selectFeedItems, statusLine,
} from './logic.mjs';

export async function withActual(actual, fn) {
  if (!actual.serverURL || !actual.password || !actual.syncId) {
    throw new Error('Missing ACTUAL_SERVER_URL / ACTUAL_PASSWORD / ACTUAL_SYNC_ID');
  }
  fs.mkdirSync(actual.dataDir, { recursive: true });
  // verbose off: Actual otherwise logs every transaction it reconciles.
  await api.init({
    dataDir: actual.dataDir,
    serverURL: actual.serverURL,
    password: actual.password,
    verbose: false,
  });
  try {
    await api.downloadBudget(
      actual.syncId,
      actual.e2ePassword ? { password: actual.e2ePassword } : {},
    );
    return await fn(api);
  } finally {
    await api.shutdown();
  }
}

export function pickAccount(accounts, source) {
  if (accounts.length === 0) throw new Error('Starling token returned no accounts');
  if (!source.accountUid) {
    // Guessing here could import one person's account into another's.
    if (source.tokenReused) {
      throw new Error(`no token of its own: set SOURCE_${source.index}_STARLING_TOKEN or SOURCE_${source.index}_ACCOUNT_UID`);
    }
    if (accounts.length > 1) {
      throw new Error(
        `token has ${accounts.length} Starling accounts: set SOURCE_${source.index}_ACCOUNT_UID (run discover)`,
      );
    }
    return accounts[0];
  }
  const match = accounts.find((a) => a.accountUid === source.accountUid);
  if (!match) throw new Error('ACCOUNT_UID not found on this Starling token');
  return match;
}

async function syncSource(source, { starling, lookbackDays, dryRun, now }) {
  if (!source.actualAccountId) {
    throw new Error(`missing SOURCE_${source.index}_ACTUAL_ACCOUNT_ID`);
  }
  if (source.startDate && !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}Z)?$/.test(source.startDate)) {
    throw new Error('START_DATE must be YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ');
  }
  const accounts = await starling.accounts(source.token);
  const account = pickAccount(accounts, source);
  const minTs = new Date(now - lookbackDays * 86_400_000).toISOString();
  const { items, categories } = await starling.accountFeed(
    source.token, account, minTs, new Date(now).toISOString(),
  );

  const { kept, dropped } = selectFeedItems(items, {
    skipSources: source.skipSources,
    ownCategories: new Set(categories),
    otherAccounts: new Set(
      accounts
        .filter((a) => a.accountUid !== account.accountUid)
        .flatMap((a) => [a.accountUid, a.defaultCategory]),
    ),
  });
  const wanted = kept.filter((item) => !isBeforeStart(item, source.startDate));
  const txns = wanted.map(feedItemToActual).filter((t) => t.date && t.imported_id);

  const res = await api.importTransactions(source.actualAccountId, txns, {
    defaultCleared: true,
    dryRun,
    // Without this, a transaction deleted in Actual would come straight back.
    reimportDeleted: false,
  });
  if (res.errors?.length) {
    throw new Error(`Actual refused the import: ${res.errors[0].message}`);
  }

  // Compare settled totals, Spaces included. Reported, never "corrected".
  const bal = await starling.balance(source.token, account.accountUid);
  const starlingTotal = (bal.totalClearedBalance || bal.clearedBalance)?.minorUnits;
  const actualTotal = await api.getAccountBalance(source.actualAccountId);

  return {
    added: res.added?.length ?? 0,
    updated: res.updated?.length ?? 0,
    considered: txns.length,
    beforeStart: kept.length - wanted.length,
    ...dropped,
    spaces: categories.length - 1,
    drift: starlingTotal === undefined ? null : actualTotal - starlingTotal,
  };
}

export async function runSync(config, { dryRun = false } = {}) {
  const now = Date.now();
  const at = new Date(now).toISOString();
  const { sources } = config;
  const run = { at, dryRun, ok: false, error: null, sources: [] };
  if (sources.length === 0) {
    run.error = 'No sources configured (SOURCE_1_STARLING_TOKEN)';
    return run;
  }
  try {
    await withActual(config.actual, async () => {
      for (const source of sources) {
        // One source failing never aborts the others.
        let result;
        try {
          result = { ok: true, ...(await syncSource(source, { ...config, dryRun, now })) };
        } catch (err) {
          result = { ok: false, error: err.message };
        }
        run.sources.push({ name: source.name, ...result });
      }
      if (dryRun) return;
      if (config.statusNote) {
        for (const [i, source] of sources.entries()) {
          if (!source.actualAccountId) continue;
          try {
            const id = `account-${source.actualAccountId}`;
            const existing = (await api.getNote(id))?.note;
            await api.updateNote(id, mergeNote(existing, statusLine(run.sources[i], at)));
          } catch (err) {
            console.error(`[${source.name}] could not write the status note: ${err.message}`);
          }
        }
      }
      // shutdown() swallows sync errors, so push explicitly: until this
      // resolves, nothing has reached the Actual server.
      await api.sync();
    });
    run.ok = run.sources.every((s) => s.ok);
  } catch (err) {
    run.error = err.message || String(err);
  }
  return run;
}

export function describeRun(run) {
  const lines = run.sources.map((s) =>
    s.ok
      ? `[${s.name}]${run.dryRun ? ' (dry-run)' : ''} ` +
        `${run.dryRun ? 'would-add' : 'added'}=${s.added} ` +
        `${run.dryRun ? 'would-update' : 'updated'}=${s.updated} ` +
        `considered=${s.considered} beforeStart=${s.beforeStart} notSettled=${s.notSettled} ` +
        `internal=${s.internal} unknownInternal=${s.unknownInternal} spaces=${s.spaces} ` +
        `actualMinusStarling=${s.drift === null ? '?' : (s.drift / 100).toFixed(2)}`
      : `[${s.name}] FAILED — ${s.error}`,
  );
  if (run.error) lines.push(`FAILED — ${run.error}`);
  return lines.join('\n');
}
