// Pure logic: no network, no Actual API, so it can be tested without either.

// The balance Starling's app shows is settled payments minus pending outgoing
// ones, so exactly those are imported. Pending money in is not counted yet.
const counts = (item) =>
  item.status === 'SETTLED' ||
  item.status === 'REFUNDED' ||
  (item.status === 'PENDING' && item.direction === 'OUT');

// A pending payment that ends up as one of these never took any money.
const DEAD_STATUSES = new Set(['DECLINED', 'REVERSED', 'UPCOMING_CANCELLED']);

// Decide which feed items to import, counting why the rest were dropped.
// `ownCategories`: this account's main category and its Spaces.
// `otherAccounts`: accountUids and categories of the token's other accounts.
export function selectFeedItems(
  items,
  { skipSources = null, otherAccounts = new Set(), ownCategories = new Set() } = {},
) {
  const kept = new Map();
  const dropped = { notCounted: 0, internal: 0, unknownInternal: 0 };
  for (const item of items) {
    // Zero-amount items are card checks.
    if (!counts(item) || !item.amount?.minorUnits) {
      dropped.notCounted++;
      continue;
    }
    if (skipSources) {
      // The user chose the list: follow it exactly.
      if (skipSources.includes(item.source)) {
        dropped.internal++;
        continue;
      }
    } else if (
      item.source === 'INTERNAL_TRANSFER' &&
      !otherAccounts.has(item.counterPartyUid)
    ) {
      // Moves between the account and its own Spaces cancel out. An unknown
      // counterparty is most likely a closed Space, so drop it but report it.
      dropped.internal++;
      if (!ownCategories.has(item.counterPartyUid)) dropped.unknownInternal++;
      continue;
    }
    kept.set(item.feedItemUid, item);
  }
  return { kept: [...kept.values()], dropped };
}

// START_DATE goes by when the payment was made, not when it settled: the
// previous importer may already have added it while it was pending. A plain
// date and a full UTC time both work, as both sort as text.
export function isBeforeStart(item, startDate) {
  const made = item.transactionTime || item.settlementTime || '';
  return !!startDate && made < startDate;
}

// Actual never corrects or removes a transaction it already has, so work out
// what must change in the ones it does have as pending payments settle, change
// amount or fall through. Only uncleared, unlocked rows are touched: anything
// cleared is finished, or the user has taken charge of it.
export function planCorrections(existing, items) {
  const byUid = new Map(items.map((item) => [item.feedItemUid, item]));
  const plan = { updates: [], deletes: [], needsAttention: 0 };
  for (const row of existing) {
    const item = byUid.get(row.imported_id);
    if (!item || row.cleared || row.reconciled || row.is_child) continue;
    if (DEAD_STATUSES.has(item.status)) {
      plan.deletes.push(row.id);
      continue;
    }
    if (!counts(item)) continue;
    const fields = {};
    const { amount } = feedItemToActual(item);
    if (amount !== row.amount) {
      if (row.is_parent || row.subtransactions?.length) {
        // The parts of a split must add up; only the user knows how.
        plan.needsAttention++;
        continue;
      }
      fields.amount = amount;
    }
    if (item.status !== 'PENDING') fields.cleared = true;
    if (Object.keys(fields).length) plan.updates.push({ id: row.id, fields });
  }
  return plan;
}

// The day in the user's time zone, as the Starling app shows it.
function localDate(iso, timeZone = process.env.TZ || 'Europe/London') {
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric', month: '2-digit', day: '2-digit', timeZone,
  }).format(new Date(iso));
}

// Money moved between two synced accounts shows up in both feeds, at the same
// instant and for the same amount. `feeds` is one list of items per source.
export function findTransfers(feeds) {
  const groups = new Map();
  feeds.forEach((items, source) => {
    for (const item of items) {
      if (!item.transactionTime || !item.amount?.minorUnits) continue;
      const key = `${item.transactionTime} ${item.amount.minorUnits}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ source, uid: item.feedItemUid, direction: item.direction, at: item.transactionTime });
    }
  });
  const pairs = [];
  for (const group of groups.values()) {
    const out = group.find((side) => side.direction === 'OUT');
    const into = group.find((side) => side.direction === 'IN');
    // Anything but one of each, in different accounts, is not a clear match.
    if (group.length === 2 && out && into && out.source !== into.source) {
      pairs.push({ out, into });
    }
  }
  return pairs;
}

// Payee rules in Actual can turn one side into a transfer, which writes a copy
// of it into the other account although Starling's own item is there too. Join
// the two real rows, and drop any such copy.
export function planTransferLink(out, into, copies, payeeOf) {
  const rows = [out, into];
  if (rows.some((row) => row.reconciled || row.is_parent || row.is_child)) return null;
  if (out.transfer_id === into.id && into.transfer_id === out.id) return null;
  const deletes = [];
  for (const row of rows) {
    const other = row === out ? into : out;
    if (!row.transfer_id || row.transfer_id === other.id) continue;
    const copy = copies.find((c) => c.id === row.transfer_id);
    // Joined to something that is not a plain copy: the user's business.
    if (!copy || copy.imported_id || copy.reconciled) return null;
    deletes.push({ id: copy.id });
  }
  return {
    updates: [
      { id: out.id, payee: payeeOf(into.account), transfer_id: into.id, category: null },
      { id: into.id, payee: payeeOf(out.account), transfer_id: out.id, category: null },
    ],
    deletes,
  };
}

// Starling minorUnits + direction -> Actual signed integer (OUT = negative).
export function feedItemToActual(item) {
  const minor = item.amount?.minorUnits ?? 0;
  const signed = item.direction === 'OUT' ? -minor : minor;
  // The day it was made, so it does not depend on whether it had settled yet.
  const when = item.transactionTime || item.settlementTime || item.updatedAt;
  const date = when ? localDate(when) : undefined; // YYYY-MM-DD
  const payee =
    item.counterPartyName ||
    item.source ||
    (item.direction === 'OUT' ? 'Payment' : 'Credit');
  const noteBits = [item.reference, item.spendingCategory].filter(Boolean);
  return {
    date,
    amount: signed,
    payee_name: payee,
    imported_id: item.feedItemUid, // dedupe key — re-pulls never duplicate
    notes: noteBits.join(' · ') || undefined,
    cleared: item.status !== 'PENDING',
  };
}

// Sources are numbered: SOURCE_1_*, SOURCE_2_*, ...
// A source without its own token reuses the previous source's token.
export function parseSources(env) {
  const sources = [];
  for (let i = 1; ; i++) {
    const get = (key) => env[`SOURCE_${i}_${key}`]?.trim() || undefined;
    const token = get('STARLING_TOKEN') || sources.at(-1)?.token;
    if (!get('STARLING_TOKEN') && !get('ACTUAL_ACCOUNT_ID')) break;
    const skipRaw = env[`SOURCE_${i}_SKIP_SOURCES`];
    sources.push({
      index: i,
      name: get('NAME') || `source-${i}`,
      token,
      tokenReused: !get('STARLING_TOKEN'),
      actualAccountId: get('ACTUAL_ACCOUNT_ID'),
      accountUid: get('ACCOUNT_UID'),
      startDate: get('START_DATE') || env.IMPORT_START_DATE?.trim() || undefined,
      // null = the default rule in selectFeedItems.
      skipSources:
        skipRaw === undefined
          ? null
          : skipRaw.split(',').map((s) => s.trim()).filter(Boolean),
    });
  }
  return sources;
}

// --- Status line in the Actual account note -------------------------------
const NOTE_PREFIX = 'Starling sync:';

export function formatTime(iso, timeZone = process.env.TZ || 'Europe/London') {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone,
  }).format(new Date(iso));
}

export function statusLine(result, when) {
  const text = result.ok
    ? `OK, ${formatTime(when)}`
    : `FAILED, ${formatTime(when)}: ${result.error}`;
  return `${NOTE_PREFIX} ${text.replace(/\s+/g, ' ').slice(0, 160)}`;
}

// Replace only our own line; everything else in the note is the user's.
export function mergeNote(existing, line) {
  const lines = (existing || '').split('\n');
  const at = lines.findIndex((l) => l.startsWith(NOTE_PREFIX));
  if (at !== -1) {
    lines[at] = line;
    return lines.join('\n');
  }
  return existing?.trim() ? `${existing.trimEnd()}\n\n${line}` : line;
}

// --- Health ---------------------------------------------------------------
// One failed run is retried soon and does not count yet; two in a row, or no
// success for over two intervals, does.
export function health(state, { enabled, intervalMs, startedAt, now }) {
  if (!enabled) return { ok: true, reason: 'preview only' };
  if ((state.failuresInARow || 0) >= 2) {
    return { ok: false, reason: 'the last syncs failed' };
  }
  const last = Math.max(Date.parse(state.lastSuccess || 0) || 0, startedAt);
  if (now - last > 2 * intervalMs + 30 * 60_000) {
    return { ok: false, reason: 'no successful sync recently' };
  }
  return { ok: true, reason: 'syncing' };
}
