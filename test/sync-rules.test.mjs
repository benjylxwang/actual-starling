import crypto from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  health, isBeforeStart, findTransfers, mergeNote, parseSources, planCorrections, planTransferLink, selectFeedItems, statusLine,
} from '../lib/logic.mjs';
import { createStarling } from '../lib/starling.mjs';
import { recordRun } from '../lib/serve.mjs';
import { renderPage } from '../lib/page.mjs';
import { accountOf, isSigned, parseKeys } from '../lib/webhook.mjs';

const item = (feedItemUid, extra = {}) => ({
  feedItemUid, status: 'SETTLED', source: 'MASTER_CARD', direction: 'OUT',
  amount: { minorUnits: 100 }, transactionTime: '2026-12-20T12:00:00Z', ...extra,
});

test('what is kept adds up to the balance Starling shows', () => {
  const statuses = ['UPCOMING', 'UPCOMING_CANCELLED', 'PENDING', 'REVERSED', 'SETTLED',
    'DECLINED', 'REFUNDED', 'RETRYING', 'ACCOUNT_CHECK'];
  const { kept, dropped } = selectFeedItems(statuses.map((s) => item(s, { status: s })));
  assert.deepEqual(kept.map((i) => i.status), ['PENDING', 'SETTLED', 'REFUNDED']);
  assert.equal(dropped.notCounted, 6);
  const odd = [item('in', { status: 'PENDING', direction: 'IN' }), item('zero', { amount: { minorUnits: 0 } })];
  assert.equal(selectFeedItems(odd).kept.length, 0);
});

test('own Space moves are dropped, transfers to another account are kept', () => {
  const internal = (id, counterPartyUid) =>
    item(id, { source: 'INTERNAL_TRANSFER', counterPartyUid });
  const { kept, dropped } = selectFeedItems(
    [internal('a', 'space'), internal('b', 'saver'), internal('c', 'closed-space')],
    { ownCategories: new Set(['main', 'space']), otherAccounts: new Set(['saver']) },
  );
  assert.deepEqual(kept.map((i) => i.feedItemUid), ['b']);
  assert.deepEqual([dropped.internal, dropped.unknownInternal], [2, 1]);
});

test('an explicit skip list replaces the default rule', () => {
  const items = [item('a', { source: 'INTERNAL_TRANSFER' }), item('b')];
  assert.equal(selectFeedItems(items, { skipSources: [] }).kept.length, 2);
  assert.equal(selectFeedItems(items, { skipSources: ['MASTER_CARD'] }).kept.length, 1);
});

test('sources reuse the previous token and treat blank values as unset', () => {
  const s = parseSources({
    SOURCE_1_STARLING_TOKEN: 't1', SOURCE_1_ACTUAL_ACCOUNT_ID: 'a1', SOURCE_1_START_DATE: '',
    SOURCE_2_STARLING_TOKEN: '', SOURCE_2_ACTUAL_ACCOUNT_ID: 'a2',
    SOURCE_3_STARLING_TOKEN: '', SOURCE_3_ACTUAL_ACCOUNT_ID: '',
  });
  assert.deepEqual(s.map((x) => x.token), ['t1', 't1']);
  assert.equal(s[0].startDate, undefined);
  assert.deepEqual(s.map((x) => x.tokenReused), [false, true]);
});

test('the status note keeps the user\'s own text', () => {
  const at = '2026-12-23T16:40:00Z';
  const ok = statusLine({ ok: true }, at);
  assert.match(ok, /^Starling sync: OK, 23 Dec,? 16:40$/);
  const first = mergeNote('Bills go here', ok);
  assert.equal(first, `Bills go here\n\n${ok}`);
  const bad = statusLine({ ok: false, error: 'token\nrejected' }, at);
  assert.equal(mergeNote(`${first}\nmore`, bad), `Bills go here\n\n${bad}\nmore`);
  assert.equal(mergeNote(null, ok), ok);
});

test('health fails after two failures or a stale success, never in preview', () => {
  const h = 3_600_000;
  const base = { enabled: true, intervalMs: 4 * h, startedAt: 0, now: 100 * h };
  const fresh = new Date(99 * h).toISOString();
  assert.equal(health({ lastSuccess: fresh }, base).ok, true);
  assert.equal(health({ lastSuccess: fresh, failuresInARow: 1 }, base).ok, true);
  assert.equal(health({ lastSuccess: fresh, failuresInARow: 2 }, base).ok, false);
  assert.equal(health({ lastSuccess: new Date(90 * h).toISOString() }, base).ok, false);
  assert.equal(health({}, { ...base, enabled: false }).ok, true);
});

test('previews never count as a success or a failure', () => {
  const s = recordRun({ failuresInARow: 1 }, { at: 'x', dryRun: true, ok: true, sources: [] });
  assert.equal(s.lastSuccess, undefined);
  assert.equal(s.failuresInARow, 1);
});

test('the page escapes text and shows a failure', () => {
  const state = recordRun({}, {
    at: '2026-12-23T16:40:00Z', ok: false, sources: [{ name: '<b>', ok: false, error: '<script>' }],
  });
  const html = renderPage(state, { enabled: true, running: false, nextAt: null, healthy: true });
  assert.ok(html.includes('Last run failed'));
  assert.ok(!html.includes('<script>'));
});

test('a one-account run leaves the others alone', () => {
  const full = { at: '1', ok: true, sources: [{ name: 'A', ok: true, drift: 0 }, { name: 'B', ok: false, error: 'x' }] };
  let s = recordRun({}, { ...full, ok: false });
  assert.equal(s.failuresInARow, 1);
  s = recordRun(s, { at: '2', ok: true, partial: true, sources: [{ name: 'A', ok: true, drift: 0 }] });
  assert.equal(s.sources.B.ok, false);
  assert.equal(s.sources.A.lastSuccess, '2');
  assert.equal(s.failuresInARow, 1);
  assert.equal(s.lastSuccess, undefined);
  assert.equal(s.runs.length, 1); // nothing changed, so not listed
});

test('pending rows settle, change amount or go; finished rows are left alone', () => {
  const row = (id, extra) => ({ id, imported_id: id, amount: -100, cleared: false, ...extra });
  const plan = planCorrections(
    [
      row('settled'), row('tip'), row('gone'), row('still'), row('split', { is_parent: true }),
      row('ticked', { cleared: true }), row('locked', { reconciled: true }), row('unknown'),
      row('manual', { imported_id: null }),
    ],
    [
      item('settled'), item('tip', { amount: { minorUnits: 120 } }),
      item('gone', { status: 'REVERSED', amount: { minorUnits: 0 } }),
      item('still', { status: 'PENDING' }), item('split', { amount: { minorUnits: 90 } }),
      item('ticked', { status: 'REVERSED' }), item('locked', { status: 'REVERSED' }),
    ],
  );
  assert.deepEqual(plan.updates, [
    { id: 'settled', fields: { cleared: true } },
    { id: 'tip', fields: { amount: -120, cleared: true } },
  ]);
  assert.deepEqual(plan.deletes, ['gone']);
  assert.equal(plan.needsAttention, 1);
});

test('only webhooks signed by a known key are accepted', () => {
  const pair = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const [a, b, stranger] = [pair(), pair(), pair()];
  const der = (k) => k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const pem = b.publicKey.export({ type: 'spki', format: 'pem' });
  const body = Buffer.from('{"content":{"accountUid":"54eb754c-d611-4bea-8bd7-0b3124f7e502"}}');
  const sign = (k) => crypto.sign('RSA-SHA512', body, k.privateKey).toString('base64');
  for (const text of [`${der(a)},${der(b)}`, `${der(a)} ${der(b)}`, `${der(a)},${pem}`, `${der(a)}, ${pem.replace(/\n/g, ' ')}`]) {
    const keys = parseKeys(text);
    assert.equal(keys.length, 2);
    assert.ok(isSigned(body, sign(a), keys) && isSigned(body, sign(b), keys));
    assert.ok(!isSigned(body, sign(stranger), keys));
    assert.ok(!isSigned(Buffer.concat([body, Buffer.from(' ')]), sign(a), keys));
    assert.ok(!isSigned(body, undefined, keys));
  }
  assert.deepEqual(parseKeys(undefined), []);
  assert.throws(() => parseKeys('nonsense'), /key 1/);
  assert.equal(accountOf(body), '54eb754c-d611-4bea-8bd7-0b3124f7e502');
  assert.equal(accountOf(Buffer.from('{}')), null);
});

test('Space feeds are read, and an unreadable Space fails the account', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  let failSpace = false;
  globalThis.fetch = async (url) => {
    const p = new URL(url).pathname;
    if (p.endsWith('/spaces')) {
      return Response.json({ spendingSpaces: [{ spaceUid: 'sp', name: 'Bills' }], savingsGoals: [{ savingsGoalUid: 'sg', name: 'Trip' }] });
    }
    const category = p.split('/category/')[1].split('/')[0];
    if (failSpace && category === 'sp') return new Response('', { status: 403 });
    return Response.json({ feedItems: [item(category)] });
  };
  const s = createStarling('https://x.test');
  const account = { accountUid: 'acc', defaultCategory: 'main' };
  const { items } = await s.accountFeed('t', account, '2026-12-01T00:00:00Z', '2026-12-23T00:00:00Z');
  assert.deepEqual(items.map((i) => i.feedItemUid), ['main', 'sp', 'sg']);
  failSpace = true;
  await assert.rejects(s.accountFeed('t', account, '2026-12-01T00:00:00Z', '2026-12-23T00:00:00Z'), /403/);
});

test('START_DATE goes by purchase date, not settlement date', () => {
  const bought = { transactionTime: '2026-12-23T18:00:00Z', settlementTime: '2026-12-26T03:00:00Z' };
  assert.equal(isBeforeStart(bought, '2026-12-24'), true);
  assert.equal(isBeforeStart(bought, '2026-12-23'), false);
  assert.equal(isBeforeStart(bought, '2026-12-23T18:00:01Z'), true);
  assert.equal(isBeforeStart(bought, '2026-12-23T17:59:59Z'), false);
  assert.equal(isBeforeStart(bought, undefined), false);
});

test('a rate-limited call is retried, then given up on', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  let calls = 0;
  let limited = 2;
  globalThis.fetch = async () =>
    ++calls <= limited ? new Response('', { status: 429 }) : Response.json({ accounts: [{ accountUid: 'a' }] });
  const s = createStarling('https://x.test', { retryMs: 1, retries: 3, paceMs: 0 });
  assert.equal((await s.accounts('t')).length, 1);
  await s.accounts('t');
  assert.equal(calls, 3);
  limited = Infinity;
  await assert.rejects(s.accounts('other'), /429/);
});

test('a long range is read in touching pieces', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const ranges = [];
  globalThis.fetch = async (url) => {
    const q = new URL(url).searchParams;
    ranges.push([q.get('minTransactionTimestamp'), q.get('maxTransactionTimestamp')]);
    return Response.json({ feedItems: [] });
  };
  const from = '2025-04-10T00:00:00.000Z';
  const to = '2026-12-23T00:00:00.000Z';
  await createStarling('https://x.test').feed('t', 'acc', 'main', from, to);
  assert.equal(ranges.length, 4);
  assert.equal(ranges[0][0], from);
  assert.equal(ranges.at(-1)[1], to);
  for (let i = 1; i < ranges.length; i++) assert.equal(ranges[i][0], ranges[i - 1][1]);
});

test('transfers are matched only when it is clear which two items belong together', () => {
  const out = item('a', { transactionTime: 'T1' });
  const into = item('b', { transactionTime: 'T1', direction: 'IN' });
  const pairs = findTransfers([[out], [into, item('c', { transactionTime: 'T2' })]]);
  assert.deepEqual(pairs.map((p) => [p.out.uid, p.into.uid]), [['a', 'b']]);
  assert.equal(findTransfers([[out, into]]).length, 0); // same account
  assert.equal(findTransfers([[out], [into], [item('d', { transactionTime: 'T1', direction: 'IN' })]]).length, 0);
  assert.equal(findTransfers([[out], [item('b', { transactionTime: 'T1', direction: 'IN', amount: { minorUnits: 99 } })]]).length, 0);
});

test('linking joins the real rows and drops only a copy made by Actual', () => {
  const payeeOf = (account) => `to-${account}`;
  const a = { id: 'a', account: 'A', imported_id: 'ua', transfer_id: 'copy' };
  const b = { id: 'b', account: 'B', imported_id: 'ub', transfer_id: null };
  const plan = planTransferLink(a, b, [a, b, { id: 'copy', account: 'X', transfer_id: 'a' }], payeeOf);
  assert.deepEqual(plan.deletes, [{ id: 'copy' }]);
  assert.deepEqual(plan.updates, [
    { id: 'a', payee: 'to-B', transfer_id: 'b', category: null },
    { id: 'b', payee: 'to-A', transfer_id: 'a', category: null },
  ]);
  assert.equal(planTransferLink({ ...a, transfer_id: 'b' }, { ...b, transfer_id: 'a' }, [], payeeOf), null);
  assert.equal(planTransferLink(a, b, [{ id: 'copy', imported_id: 'real' }], payeeOf), null);
  assert.equal(planTransferLink({ ...a, reconciled: true }, b, [], payeeOf), null);
});
