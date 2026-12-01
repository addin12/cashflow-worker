// The daily job of the dollar accounts: it fetches the rate and keeps the "Selisih kurs USD" rows up to date, with the stored monthly sums in step.
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dueJobs, runJob } from '../src/daily.js';
import { adjustFx, ratesFromFrankfurter, ratesFromYahoo, refreshRates, runFx } from '../src/fx.js';
import { localD1 } from './d1shim.js';

const DEC2 = Date.UTC(2026, 11, 2, 3, 0); // 2 Dec 10:00 in Jakarta
const DEC3 = Date.UTC(2026, 11, 3, 3, 0);
const RATES = { '2026-11-30': 16000, '2026-12-01': 16100, '2026-12-02': 16200 };
let db;
const set = (k, v) => db.sqlite.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)').run(k, String(v));
const get = (k) => (db.sqlite.prepare('SELECT value FROM config WHERE key = ?').get(k) || {}).value;
const account = (o = {}) => db.sqlite.prepare("INSERT INTO tabs (tab, id, json) VALUES ('Accounts', ?, ?)").run(o.stream, JSON.stringify({ type: 'Saving', owner: 'Partner', institution: 'Jago', match_hint: '', opening_balance: 0, notes: '', ...o }));
const tx = (id, date, direction, amount, stream = 'Jago Partner') => db.sqlite.prepare("INSERT INTO transactions (id, date, time, owner, stream, direction, amount, category, description, details, source, sender, gmail, gmail_id, ref_no, status, transfer_id, rule_id, updated_by, updated_at, place_key, shared) VALUES (?, ?, '', 'Partner', ?, ?, ?, 'Transfer ke Bank Lain', 'Transfer', '', 'manual', '', '', '', '', 'approved', '', '', 'x', '', 'transfer', 0)").run(id, date, stream, direction, amount);
const fxRows = () => db.sqlite.prepare("SELECT id, date, direction, amount, owner, category, description, details FROM transactions WHERE source = 'fx' ORDER BY date").all();
const balance = (stream = 'Jago Partner') => db.sqlite.prepare("SELECT SUM(CASE WHEN direction = 'in' THEN amount ELSE -amount END) AS b FROM transactions WHERE stream = ? AND status = 'approved'").get(stream).b;

// what the stored monthly sums of the old history must equal (the same query as test/unit.test.js)
const MONTHS = "SELECT stream, CASE WHEN CAST(substr(date, 9, 2) AS INTEGER) >= 28 THEN strftime('%Y-%m', date(substr(date, 1, 7) || '-01', '+1 month')) ELSE substr(date, 1, 7) END AS month, SUM(CASE WHEN direction = 'in' THEN amount ELSE -amount END) AS net FROM transactions WHERE status = 'approved' AND shared = 0 AND category != COALESCE((SELECT value FROM config WHERE key = 'salary_category'), '') GROUP BY stream, month";
const expectedMonths = () => db.sqlite.prepare(MONTHS).all().map((r) => `${r.stream}|${r.month}|${Math.round(r.net)}`).sort();
const storedMonths = () => db.sqlite.prepare('SELECT stream, month, net FROM stream_months').all().map((r) => `${r.stream}|${r.month}|${Math.round(r.net)}`).sort();
const syncMonths = () => { db.sqlite.exec('DELETE FROM stream_months'); db.sqlite.prepare(`INSERT INTO stream_months (stream, month, net) SELECT stream, month, net FROM (${MONTHS})`).run(); };

const chart = (pairs) => ({ chart: { result: [{ timestamp: pairs.map(([d]) => Date.parse(`${d}T00:00:00Z`) / 1000), indicators: { quote: [{ close: pairs.map(([, v]) => v) }] } }] } });

beforeEach(() => {
  db = localD1();
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  set('owner_name', 'Me');
  account({ stream: 'Jago Partner', currency: 'USD' });
  tx('a', '2026-11-30', 'in', 7000000);
  tx('b', '2026-12-01', 'in', 7000000);
  tx('c', '2026-12-01', 'out', 4000000);
  set('fx_rates', JSON.stringify(RATES));
  syncMonths();
});

describe('reading the rates', () => {
  it('Yahoo\'s chart becomes rupiah per dollar by Jakarta date (empty and implausible values are left out)', () => {
    expect(ratesFromYahoo(chart([['2026-12-01', 16100.456], ['2026-12-02', null], ['2026-12-03', 3], ['2026-12-04', 16250]]))).toEqual({ '2026-12-01': 16100.46, '2026-12-04': 16250 });
    expect(ratesFromYahoo({})).toEqual({});
  });
  it('are stored with a status line, merged with the earlier ones, and only the last 150 days are kept', async () => {
    const old = Object.fromEntries(Array.from({ length: 160 }, (_, i) => [new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10), 15000 + i]));
    set('fx_rates', JSON.stringify(old));
    const r = await refreshRates(db, { get: async () => JSON.stringify(chart([['2026-12-02', 16200.5]])), now: () => DEC2 });
    expect(r.updated).toBe(1);
    const kept = JSON.parse(get('fx_rates'));
    expect(Object.keys(kept)).toHaveLength(150);
    expect(kept['2026-12-02']).toBe(16200.5);
    expect(get('fx_status')).toMatch(/^ok 2026-12-02 03:00: 1 USD = Rp16200.5 \(2026-12-02\)$/);
  });
  it('the ECB series is read too (rates for weekdays; anything that is not a plausible rate is left out)', () => {
    expect(ratesFromFrankfurter({ rates: { '2026-11-27': { IDR: 18378 }, '2026-11-28': { IDR: 12 }, '2026-11-30': { IDR: 18395.456 } } })).toEqual({ '2026-11-27': 18378, '2026-11-30': 18395.46 });
    expect(ratesFromFrankfurter(null)).toEqual({});
  });
  it('when Yahoo answers "Too Many Requests" on both servers, the ECB series gives the history', async () => {
    const urls = [];
    const r = await refreshRates(db, { get: async (url) => { urls.push(url); if (url.includes('yahoo')) return 'Too Many Requests'; return JSON.stringify({ rates: { '2026-12-01': { IDR: 16300 }, '2026-12-02': { IDR: 16400 } } }); }, now: () => DEC2 });
    expect(r.updated).toBe(2);
    expect(urls.filter((u) => u.includes('yahoo'))).toHaveLength(2); // both Yahoo servers were tried first
    expect(JSON.parse(get('fx_rates'))['2026-12-02']).toBe(16400);
  });
  it('when Yahoo does not answer, Google\'s page gives today\'s rate', async () => {
    const r = await refreshRates(db, { get: async (url) => { if (url.includes('yahoo')) throw new Error('HTTP 429'); return '<div data-last-price="16234.5">x</div>'; }, now: () => DEC2 });
    expect(r.updated).toBe(1);
    expect(JSON.parse(get('fx_rates'))['2026-12-02']).toBe(16234.5);
  });
  it('when nothing answers, the stored rates stay and the status says why', async () => {
    const r = await refreshRates(db, { get: async () => { throw new Error('offline'); }, now: () => DEC2 });
    expect(r.updated).toBe(0);
    expect(JSON.parse(get('fx_rates'))).toEqual(RATES);
    expect(get('fx_status')).toMatch(/^ERROR .*yahoo: offline.*google: offline/);
  });
});

describe('the adjustment rows', () => {
  it('are written for the days the dollars moved in value, and the balance is the dollars at the day\'s rate', async () => {
    const r = await adjustFx(db, { now: () => DEC2 });
    expect(r).toMatchObject({ accounts: 1, changed: 2 });
    const units = 7000000 / 16000 + 3000000 / 16100;
    const rows = fxRows();
    expect(rows.map((x) => x.date)).toEqual(['2026-12-01', '2026-12-02']);
    expect(rows[0]).toMatchObject({ id: 'fx_jago_partner_2026-12-01', direction: 'in', amount: 43750, owner: 'Partner', category: 'Penyesuaian', description: 'Selisih kurs USD', details: '1 USD = Rp16100' });
    expect(balance()).toBe(Math.round(units * 16200)); // 10,000,000 plus the adjustments
  });
  it('the stored monthly sums stay equal to the rows (they are worked out again for the months touched)', async () => {
    await adjustFx(db, { now: () => DEC2 });
    expect(storedMonths()).toEqual(expectedMonths());
  });
  it('running again changes nothing', async () => {
    await adjustFx(db, { now: () => DEC2 });
    const before = JSON.stringify(fxRows());
    db.newRequest();
    expect(await adjustFx(db, { now: () => DEC2 })).toMatchObject({ changed: 0 });
    expect(JSON.stringify(fxRows())).toBe(before);
  });
  it('a new day with a new rate adds one row; a changed rate for a day changes that row, not adds one', async () => {
    await adjustFx(db, { now: () => DEC2 });
    set('fx_rates', JSON.stringify({ ...RATES, '2026-12-03': 16000 }));
    db.newRequest();
    expect(await adjustFx(db, { now: () => DEC3 })).toMatchObject({ changed: 1 });
    expect(fxRows()).toHaveLength(3);
    set('fx_rates', JSON.stringify({ ...RATES, '2026-12-03': 16050 }));
    db.newRequest();
    expect(await adjustFx(db, { now: () => DEC3 })).toMatchObject({ changed: 1 });
    expect(fxRows()).toHaveLength(3);
    expect(storedMonths()).toEqual(expectedMonths());
  });
  it('a transfer removed afterwards: the rows are worked out again, and a row that is not needed any more is removed', async () => {
    await adjustFx(db, { now: () => DEC2 });
    expect(fxRows().map((r) => r.date)).toEqual(['2026-12-01', '2026-12-02']);
    db.sqlite.prepare("DELETE FROM transactions WHERE id = 'a'").run(); // the 30 Nov deposit goes
    syncMonths(); // the app would have done this for the removed row
    db.newRequest();
    const r = await adjustFx(db, { now: () => DEC2 });
    // what is left: 3,000,000 net bought on 1 Dec at 16100: nothing to adjust that day, and 186.27 dollars at 16200 on 2 Dec
    expect(r.changed).toBe(2); // the 1 Dec row removed, the 2 Dec row changed
    expect(fxRows().map((x) => [x.date, x.direction, x.amount])).toEqual([['2026-12-02', 'in', Math.round(3000000 / 16100 * 16200) - 3000000]]);
    expect(storedMonths()).toEqual(expectedMonths());
  });
  it('an account in rupiah is left alone, and no rate known changes nothing', async () => {
    account({ stream: 'BCA', owner: 'Me', type: 'Spending' });
    tx('d', '2026-12-01', 'in', 1000000, 'BCA');
    await adjustFx(db, { now: () => DEC2 });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM transactions WHERE stream = 'BCA' AND source = 'fx'").get().n).toBe(0);
    set('fx_rates', '{}');
    db.sqlite.exec("DELETE FROM transactions WHERE source = 'fx'");
    db.newRequest();
    expect(await adjustFx(db, { now: () => DEC2 })).toMatchObject({ changed: 0 });
    expect(fxRows()).toEqual([]);
  });
  it('a long back-fill is cut at 30 changes a day (a Worker request may make 50 D1 queries) and goes on the next day', async () => {
    db.sqlite.exec("DELETE FROM transactions; DELETE FROM stream_months");
    tx('first', '2026-10-01', 'in', 7000000);
    const rates = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [new Date(Date.UTC(2026, 9, 1) + i * 86400000).toISOString().slice(0, 10), 16000 + i * 10]));
    set('fx_rates', JSON.stringify(rates));
    syncMonths();
    const r = await adjustFx(db, { now: () => Date.UTC(2026, 11, 9, 3, 0) });
    expect(r).toMatchObject({ changed: 30, capped: true });
    expect(fxRows()).toHaveLength(30);
    db.newRequest();
    await adjustFx(db, { now: () => Date.UTC(2026, 11, 9, 3, 0) });
    expect(fxRows().length).toBeGreaterThan(30);
  });
});

describe('the daily job', () => {
  const sent = [];
  const push = { site: 'https://site.example', send: async (subs, notice) => { sent.push(notice); return subs.map((s) => ({ endpoint: s.endpoint, status: 201 })); } };
  const DEVICE = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) }, owner: 'Me' };

  it('does nothing and fetches nothing when no account is in dollars', async () => {
    db.sqlite.exec("UPDATE tabs SET json = json_remove(json, '$.currency') WHERE tab = 'Accounts'");
    const get2 = vi.fn();
    expect(await runFx(db, { get: get2, now: () => DEC2 })).toBe('fx: no dollar accounts');
    expect(get2).not.toHaveBeenCalled();
  });
  it('fetches the rate, writes the rows and says what it did', async () => {
    const note = await runFx(db, { get: async () => JSON.stringify(chart([['2026-12-02', 16200]])), now: () => DEC2 });
    expect(note).toBe('fx: 2 adjustment(s) for 1 account(s), rates updated');
    expect(fxRows()).toHaveLength(2);
  });
  it('a rate that cannot be read is told to the owner, and the rows still follow the rates already stored', async () => {
    set('push_devices', JSON.stringify([DEVICE]));
    sent.length = 0;
    const note = await runFx(db, { push, get: async () => { throw new Error('offline'); }, now: () => DEC2 });
    expect(note).toMatch(/rates not updated/);
    expect(sent.map((n) => n.title)).toEqual(['Kurs dolar tidak terbaca']);
    expect(fxRows()).toHaveLength(2);
  });
  it('is started once a day at 17:00 Jakarta, through the job runner', async () => {
    const due = await dueJobs(db, Date.UTC(2026, 11, 2, 10, 5));
    expect(due.messages).toEqual([{ job: 'fx' }]);
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(chart([['2026-12-02', 16200]]))));
    try { expect(await runJob(db, { job: 'fx' })).toMatch(/^fx: /); } finally { vi.unstubAllGlobals(); }
  });
});
