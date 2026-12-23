// One sync run: Starling -> Actual. Returns a result object; never prints
// transaction details.
import fs from 'node:fs';
import * as api from '@actual-app/api';
import {
  feedItemToActual, findTransfers, isBeforeStart, mergeNote, planCorrections,
  planTransferLink, selectFeedItems, statusLine,
} from './logic.mjs';

// Links are only made for recent transfers, so older ones stay as the user left them.
const LINK_WITHIN_MS = 2 * 86_400_000;
// A transfer this fresh means the other account needs syncing too.
const FRESH_MS = 2 * 60_000;

export async function withActual(actual, fn) {
  if (!actual.serverURL || !actual.password || !actual.syncId) {
    throw new Error('Missing ACTUAL_SERVER_URL / ACTUAL_PASSWORD / ACTUAL_SYNC_ID');
  }
  fs.mkdirSync(actual.dataDir, { recursive: true });
  // verbose off: Actual otherwise logs every transaction it reconciles.
  const { send } = await api.init({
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
    return await fn(api, send);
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

async function readSource(source, { starling, lookbackDays, now }) {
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
  return { source, account, items, categories, kept, wanted, dropped };
}

async function importSource(read, transferUids, { lookbackDays, dryRun, now }) {
  const { source, items, categories, kept, wanted, dropped } = read;
  const txns = wanted.map(feedItemToActual).filter((t) => t.date && t.imported_id);
  for (const txn of txns) {
    if (!transferUids.has(txn.imported_id)) continue;
    // Keep payee rules away from it: linkTransfers sets the payee.
    delete txn.payee_name;
    txn.imported_payee = 'Between synced Starling accounts';
  }

  // Rows are matched on Starling's own id, whichever importer added them.
  // Reach back further than the feed: a row can be dated before its item.
  const existing = await api.getTransactions(
    source.actualAccountId,
    new Date(now - (lookbackDays + 14) * 86_400_000).toISOString().slice(0, 10),
    '2999-12-31',
  );
  const plan = planCorrections(existing, items);
  if (!dryRun) {
    for (const { id, fields } of plan.updates) await api.updateTransaction(id, fields);
    for (const id of plan.deletes) await api.deleteTransaction(id);
  }

  const res = await api.importTransactions(source.actualAccountId, txns, {
    defaultCleared: true,
    dryRun,
    // Without this, a transaction deleted in Actual would come straight back.
    reimportDeleted: false,
  });
  if (res.errors?.length) {
    throw new Error(`Actual refused the import: ${res.errors[0].message}`);
  }

  return {
    added: res.added?.length ?? 0,
    corrected: plan.updates.length,
    removed: plan.deletes.length,
    needsAttention: plan.needsAttention,
    considered: txns.length,
    beforeStart: kept.length - wanted.length,
    ...dropped,
    spaces: categories.length - 1,
  };
}

async function linkTransfers(pairs, reads, send, now) {
  const recent = pairs.filter(({ out }) => now - Date.parse(out.at) < LINK_WITHIN_MS);
  if (recent.length === 0) return;
  const since = new Date(now - LINK_WITHIN_MS - 14 * 86_400_000).toISOString().slice(0, 10);
  const payees = await api.getPayees();
  const payeeOf = (accountId) => payees.find((p) => p.transfer_acct === accountId)?.id;
  for (const { out, into } of recent) {
    // Re-read each time: a link changes the rows.
    const rows = [];
    for (const account of await api.getAccounts()) {
      rows.push(...(await api.getTransactions(account.id, since, '2999-12-31')));
    }
    const rowOf = ({ source, uid }) => rows.find(
      (r) => r.imported_id === uid && r.account === reads[source].source.actualAccountId,
    );
    const [a, b] = [rowOf(out), rowOf(into)];
    if (!a || !b) continue;
    const plan = planTransferLink(a, b, rows, payeeOf);
    if (!plan) continue;
    // runTransfers off: Actual would otherwise delete the real row with its copy.
    await send('transactions-batch-update', {
      updated: plan.updates, deleted: plan.deletes, runTransfers: false,
    });
  }
}

// Compare with the balance the Starling app shows (settled, less pending
// payments), Spaces included. Reported, never forced.
async function measureDrift({ source, account }, starling) {
  const bal = await starling.balance(source.token, account.accountUid);
  const starlingTotal = (bal.totalEffectiveBalance || bal.effectiveBalance)?.minorUnits;
  const actualTotal = await api.getAccountBalance(source.actualAccountId);
  return starlingTotal === undefined ? null : actualTotal - starlingTotal;
}

// `onlyAccount`: sync just the sources on this Starling account.
export async function runSync(config, { dryRun = false, onlyAccount } = {}) {
  const now = Date.now();
  const at = new Date(now).toISOString();
  const matching = config.sources.filter((s) => s.accountUid === onlyAccount);
  let partial = !!onlyAccount && matching.length > 0;
  let sources = partial ? matching : config.sources;
  const run = { at, dryRun, partial, ok: false, error: null, sources: [] };
  if (sources.length === 0) {
    run.error = 'No sources configured (SOURCE_1_STARLING_TOKEN)';
    return run;
  }
  try {
    await withActual(config.actual, async (_, send) => {
      const context = { ...config, dryRun, now };
      // One source failing never aborts the others.
      const errors = new Map();
      const attempt = async (source, step) => {
        if (errors.has(source)) return undefined;
        try {
          return await step();
        } catch (err) {
          errors.set(source, err.message);
          return undefined;
        }
      };
      const readBySource = new Map();
      const readAll = async (list) => {
        for (const source of list) {
          readBySource.set(source, await attempt(source, () => readSource(source, context)));
        }
      };
      await readAll(sources);
      const fresh = (item) =>
        item.source === 'ON_US_PAY_ME' && now - Date.parse(item.transactionTime) < FRESH_MS;
      if (partial && sources.some((s) => readBySource.get(s)?.wanted.some(fresh))) {
        partial = false;
        run.partial = false;
        await readAll(config.sources.filter((s) => !sources.includes(s)));
        sources = config.sources;
      }

      const reads = sources.map((s) => readBySource.get(s)).filter(Boolean);
      const pairs = findTransfers(reads.map((r) => r.wanted));
      const transferUids = new Set(pairs.flatMap(({ out, into }) => [out.uid, into.uid]));
      const results = new Map();
      for (const read of reads) {
        results.set(read.source, await attempt(read.source, () =>
          importSource(read, transferUids, context)));
      }
      if (!dryRun) await linkTransfers(pairs, reads, send, now);
      for (const read of reads) {
        const drift = await attempt(read.source, () => measureDrift(read, config.starling));
        results.set(read.source, { ...results.get(read.source), drift });
      }
      for (const source of sources) {
        run.sources.push(errors.has(source)
          ? { name: source.name, ok: false, error: errors.get(source) }
          : { name: source.name, ok: true, ...results.get(source) });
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
        `corrected=${s.corrected} removed=${s.removed} ` +
        `considered=${s.considered} beforeStart=${s.beforeStart} notCounted=${s.notCounted} ` +
        `internal=${s.internal} unknownInternal=${s.unknownInternal} spaces=${s.spaces} ` +
        `actualMinusStarling=${s.drift === null ? '?' : (s.drift / 100).toFixed(2)}`
      : `[${s.name}] FAILED — ${s.error}`,
  );
  if (run.error) lines.push(`FAILED — ${run.error}`);
  return lines.join('\n');
}
