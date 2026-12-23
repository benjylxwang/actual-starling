// Starling API client. Read-only: every call is a GET.
const FEED_CHUNK_MS = 180 * 86_400_000;

export function createStarling(baseUrl, { retryMs = 1000, retries = 5, paceMs = 220 } = {}) {
  // Personal tokens are allowed 5 requests a second and 1,000 a day.
  let nextSlot = 0;
  async function pace() {
    const now = Date.now();
    const slot = Math.max(now, nextSlot);
    nextSlot = slot + paceMs;
    if (slot > now) await new Promise((done) => setTimeout(done, slot - now));
  }

  async function get(token, endpoint, attempt = 0) {
    await pace();
    const res = await fetch(`${baseUrl}${endpoint}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': 'actual-starling',
      },
      signal: AbortSignal.timeout(30_000),
    }).catch((err) => {
      throw new Error(`could not reach Starling (${err.cause?.code || err.name})`);
    });
    // Still over the limit (another run, perhaps): wait and carry on.
    if (res.status === 429 && attempt < retries) {
      const asked = Number(res.headers.get('retry-after')) * 1000 || 0;
      const wait = Math.min(Math.max(asked, retryMs * 2 ** attempt), 60_000);
      await new Promise((done) => setTimeout(done, wait));
      return get(token, endpoint, attempt + 1);
    }
    if (!res.ok) {
      const what = endpoint.split('?')[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '…');
      const hint =
        res.status === 401 || res.status === 403
          ? ' (token rejected, or missing a scope)'
          : '';
      throw new Error(`Starling ${what} returned ${res.status}${hint}`);
    }
    return res.json();
  }

  // Several sources can share a token, so ask for its accounts only once.
  const accountsByToken = new Map();
  async function accounts(token) {
    if (!accountsByToken.has(token)) {
      accountsByToken.set(token, (await get(token, '/api/v2/accounts')).accounts || []);
    }
    return accountsByToken.get(token);
  }

  const balance = (token, accountUid) =>
    get(token, `/api/v2/accounts/${accountUid}/balance`);

  // Savings goals and spending spaces, as one list of categories.
  async function spaces(token, accountUid) {
    const r = await get(token, `/api/v2/account/${accountUid}/spaces`);
    return [
      ...(r.spendingSpaces || []).map((s) => ({
        kind: 'spending', name: s.name, categoryUid: s.spaceUid,
      })),
      ...(r.savingsGoals || []).map((s) => ({
        kind: 'savings', name: s.name, categoryUid: s.savingsGoalUid,
      })),
    ];
  }

  // Starling refuses very long ranges, so a long backfill is read in pieces.
  // The edges touch: a payment on one may come back twice, with the same uid.
  async function feed(token, accountUid, categoryUid, minTs, maxTs) {
    const items = [];
    const end = Date.parse(maxTs);
    for (let from = Date.parse(minTs); from < end; from += FEED_CHUNK_MS) {
      const to = Math.min(from + FEED_CHUNK_MS, end);
      items.push(...(await feedChunk(
        token, accountUid, categoryUid, new Date(from).toISOString(), new Date(to).toISOString(),
      )));
    }
    return items;
  }

  async function feedChunk(token, accountUid, categoryUid, minTs, maxTs) {
    const qs = new URLSearchParams({
      minTransactionTimestamp: minTs,
      maxTransactionTimestamp: maxTs,
    });
    const r = await get(
      token,
      `/api/v2/feed/account/${accountUid}/category/${categoryUid}/transactions-between?${qs}`,
    );
    return r.feedItems || [];
  }

  // Every transaction on the account: its main feed plus each Space's own
  // feed. A Space that cannot be read fails the whole call, because carrying
  // on would silently miss spending.
  async function accountFeed(token, account, minTs, maxTs) {
    const list = await spaces(token, account.accountUid);
    const categories = [account.defaultCategory, ...list.map((s) => s.categoryUid)];
    const items = [];
    for (const uid of categories) {
      items.push(...(await feed(token, account.accountUid, uid, minTs, maxTs)));
    }
    return { items, categories };
  }

  return { accounts, balance, spaces, feed, accountFeed };
}
