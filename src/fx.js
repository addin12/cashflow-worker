// Dollar accounts (an account whose currency is "USD", see vendor/core/fx.js). Once a day this job fetches the dollar rate and keeps the account's
// "Selisih kurs USD" adjustment rows up to date, so the account's rupiah value follows the exchange rate and nobody has to type it.
// The rows are written straight to D1, so the stored monthly sums of the touched pay months are worked out again here, as the unit of work does (src/unit.js).
import { fxPlan, rateFn } from '../vendor/core/fx.js';
import { placeKey } from '../vendor/core/insights.js';
import { FIXED_CATEGORIES, TABS } from '../vendor/core/schema.js';
import { priceFromGooglePage } from '../vendor/core/wealth.js';
import { defaultGet } from './prices.js';
import { alertOwner } from './push.js';
import { period28, periodBounds } from './unit.js';

export const DESCRIPTION = 'Selisih kurs USD';
const KEEP_DAYS = 150; // the rates kept in Config (they are read with every request: keep them small)
const MAX_CHANGES = 30; // a Worker request may make 50 D1 queries: the rest of a long back-fill follows on the next days
const RATE_URL = 'https://query1.finance.yahoo.com/v8/finance/chart/USDIDR=X?range=6mo&interval=1d';
const GOOGLE_URL = 'https://www.google.com/finance/quote/USD-IDR?hl=en';
const plausible = (v) => v > 5000 && v < 50000; // rupiah per dollar: anything else is a misread page

const json = (v, fallback) => { try { const x = JSON.parse(v); return x ?? fallback; } catch (e) { return fallback; } };
const put = (db, key, value) => db.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?1, ?2)').bind(key, String(value));
const stampOf = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const jakartaDay = (ms) => new Date(ms + 7 * 3600000).toISOString().slice(0, 10);
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
const configOf = async (db, keys) => Object.fromEntries((await db.prepare(`SELECT key, value FROM config WHERE key IN (${keys.map((_, i) => `?${i + 1}`).join(', ')})`).bind(...keys).all()).results.map((r) => [r.key, r.value]));

/** Rupiah per dollar by Jakarta date, from Yahoo's daily chart of USDIDR=X. */
export function ratesFromYahoo(chart) {
  const r = chart && chart.chart && chart.chart.result && chart.chart.result[0];
  const ts = (r && r.timestamp) || [];
  const close = (r && r.indicators && r.indicators.quote && r.indicators.quote[0] && r.indicators.quote[0].close) || [];
  const out = {};
  ts.forEach((t, i) => { const v = Number(close[i]); if (plausible(v)) out[new Date((t + 7 * 3600) * 1000).toISOString().slice(0, 10)] = Math.round(v * 100) / 100; });
  return out;
}

/** Rupiah per dollar by date, from the ECB's daily reference rates (api.frankfurter.dev). */
export function ratesFromFrankfurter(j) {
  const out = {};
  for (const [d, v] of Object.entries((j && j.rates) || {})) { const x = Number(v && v.IDR); if (plausible(x)) out[d] = Math.round(x * 100) / 100; }
  return out;
}

/** The accounts held in US dollars. */
export async function usdAccounts(db) {
  return (await db.prepare('SELECT json FROM tabs WHERE tab = ?1').bind(TABS.accounts).all()).results.map((r) => JSON.parse(r.json)).filter((a) => a.currency === 'USD');
}

/** Fetches the rates (Yahoo's chart, else Google's page for today) and keeps the last KEEP_DAYS of them in Config fx_rates. Returns how many dates it got. */
export async function refreshRates(db, { get = defaultGet, now = Date.now } = {}) {
  const problems = [];
  let got = {};
  const since = new Date(now() - KEEP_DAYS * 86400000).toISOString().slice(0, 10);
  // Free sources one after the other (Yahoo may answer "Too Many Requests"): the first that gives rates wins. The ECB series has the history too, Google's page only today.
  const sources = [
    ['yahoo', RATE_URL, (t) => ratesFromYahoo(JSON.parse(t))],
    ['yahoo2', RATE_URL.replace('query1', 'query2'), (t) => ratesFromYahoo(JSON.parse(t))],
    ['ecb', `https://api.frankfurter.dev/v1/${since}..?base=USD&symbols=IDR`, (t) => ratesFromFrankfurter(JSON.parse(t))],
    ['google', GOOGLE_URL, (page) => { const v = Number((String(page).match(/data-last-price="([\d.]+)"/) || [])[1]) || priceFromGooglePage(page); return plausible(v) ? { [jakartaDay(now())]: Math.round(v * 100) / 100 } : {}; }],
  ];
  for (const [name, url, parse] of sources) {
    try { got = parse(await get(url)); } catch (e) { problems.push(`${name}: ${String((e && e.message) || e).slice(0, 60)}`); }
    if (Object.keys(got).length) break;
  }
  if (!Object.keys(got).length) {
    await put(db, 'fx_status', `ERROR ${stampOf(now())}: ${problems.join(' | ') || 'no rate found'}`).run();
    return { updated: 0, problems };
  }
  const merged = { ...json((await configOf(db, ['fx_rates'])).fx_rates, {}), ...got };
  const days = Object.keys(merged).sort().slice(-KEEP_DAYS);
  const kept = Object.fromEntries(days.map((d) => [d, merged[d]]));
  await db.batch([put(db, 'fx_rates', JSON.stringify(kept)), put(db, 'fx_status', `ok ${stampOf(now())}: 1 USD = Rp${kept[days[days.length - 1]]} (${days[days.length - 1]})`)]);
  return { updated: Object.keys(got).length, problems };
}

/** Brings the adjustment rows of every dollar account in line with the rates: new rows, changed rows, rows that are not needed any more. Returns what it did. */
export async function adjustFx(db, { now = Date.now } = {}) {
  const accounts = await usdAccounts(db);
  if (!accounts.length) return { accounts: 0, changed: 0 };
  const cfg = await configOf(db, ['fx_rates', 'salary_category']);
  const rates = json(cfg.fx_rates, {});
  const today = jakartaDay(now());
  const rate = rateFn(rates);
  const nowIso = new Date(now()).toISOString();
  const st = [];
  const labels = new Set();
  for (const a of accounts) {
    const rows = (await db.prepare("SELECT id, date, direction, amount, source FROM transactions WHERE stream = ?1 AND status = 'approved' ORDER BY date").bind(a.stream).all()).results;
    const plan = fxPlan({ flows: rows.filter((r) => r.source !== 'fx').map((r) => ({ date: r.date, amount: r.direction === 'in' ? r.amount : -r.amount })), opening: Number(a.opening_balance) || 0, rates, today });
    if (!plan) continue; // no rate known: nothing is changed on a guess
    const have = new Map(rows.filter((r) => r.source === 'fx').map((r) => [r.id, r]));
    const want = new Map(plan.rows.map((p) => [`fx_${slug(a.stream)}_${p.date}`, p]));
    for (const [id, p] of want) {
      const dir = p.amount >= 0 ? 'in' : 'out';
      const old = have.get(id);
      const date = id.slice(-10);
      if (!old) st.push(db.prepare('INSERT INTO transactions (id, date, time, owner, stream, direction, amount, category, description, details, source, sender, gmail, gmail_id, ref_no, status, transfer_id, rule_id, updated_by, updated_at, place_key, shared) VALUES (?1, ?2, \'\', ?3, ?4, ?5, ?6, ?7, ?8, ?9, \'fx\', \'\', \'\', \'\', \'\', \'approved\', \'\', \'\', \'sync\', ?10, ?11, 0)')
        .bind(id, date, a.owner || '', a.stream, dir, Math.abs(p.amount), FIXED_CATEGORIES.adjustment, DESCRIPTION, `1 USD = Rp${rate(date)}`, nowIso, placeKey(DESCRIPTION)));
      else if (old.direction !== dir || Math.abs(old.amount - Math.abs(p.amount)) > 0.5) st.push(db.prepare('UPDATE transactions SET direction = ?2, amount = ?3, details = ?4, updated_at = ?5 WHERE id = ?1').bind(id, dir, Math.abs(p.amount), `1 USD = Rp${rate(date)}`, nowIso));
      else continue;
      labels.add(period28(date));
    }
    for (const [id, old] of have) if (!want.has(id)) { st.push(db.prepare("DELETE FROM transactions WHERE id = ?1 AND source = 'fx'").bind(id)); labels.add(period28(old.date)); }
  }
  if (!st.length) return { accounts: accounts.length, changed: 0 };
  const capped = st.length > MAX_CHANGES;
  const batch = st.slice(0, MAX_CHANGES);
  // the months a capped batch did not reach are worked out again next time (the plan is the same every day)
  const touched = capped ? [...labels].sort().slice(0, 2) : [...labels];
  const sal = cfg.salary_category || '';
  for (const label of touched) {
    const [from, to] = periodBounds(label);
    batch.push(db.prepare('DELETE FROM stream_months WHERE month = ?1').bind(label));
    batch.push(db.prepare("INSERT INTO stream_months (stream, month, net) SELECT stream, ?1, SUM(CASE WHEN direction = 'in' THEN amount ELSE -amount END) FROM transactions WHERE date BETWEEN ?2 AND ?3 AND status = 'approved' AND shared = 0 AND category != ?4 GROUP BY stream").bind(label, from, to, sal));
  }
  batch.push(put(db, 'data_stamp', now()));
  await db.batch(batch);
  return { accounts: accounts.length, changed: Math.min(st.length, MAX_CHANGES), capped };
}

/** The daily job: nothing at all when no account is in dollars; else the rates, then the rows. A rate that cannot be read is told to the owner. */
export async function runFx(db, { push = null, get = defaultGet, now = Date.now } = {}) {
  if (!(await usdAccounts(db)).length) return 'fx: no dollar accounts';
  const r = await refreshRates(db, { get, now });
  if (!r.updated) await alertOwner(db, push, { title: 'Kurs dolar tidak terbaca', body: 'Rekening dolar belum disesuaikan hari ini. Dicoba lagi besok.', url: '/cek', tag: 'fx-rate' });
  const a = await adjustFx(db, { now });
  return `fx: ${a.changed} adjustment(s) for ${a.accounts} account(s), rates ${r.updated ? 'updated' : 'not updated'}`;
}
