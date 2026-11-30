// Fixes from the November 2026 code review of the Worker. Each test fails without its fix.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dueJobs } from '../src/daily.js';
import worker from '../src/index.js';
import { deliver } from '../src/push.js';
import { scan } from '../src/sync.js';
import { yearlyChunk } from '../src/yearly.js';
import { localD1 } from './d1shim.js';

const HOUR = 3600000;
const MIN = 60000;
const NOW = Date.UTC(2026, 10, 13, 12, 0);
let db;
const set = (k, v) => db.sqlite.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)').run(k, v);
const get = (k) => (db.sqlite.prepare('SELECT value FROM config WHERE key = ?').get(k) || {}).value;

beforeEach(() => {
  db = localD1();
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  set('owner_name', 'Me');
  set('mail_accounts', JSON.stringify([{ who: 'owner', gmail: 'a@example.com', owner: 'Me' }]));
  set('start_date', '2026-09-01');
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('the yearly scan', () => {
  const startJob = () => {
    set('yearly_subs', JSON.stringify([{ name: 'iCloud', by: 'Me' }]));
    set('yearly_job', JSON.stringify({ run: 'r1', by: 'Me', first: 'Me', scanKey: 'yearly_scan', total: 1, done: 0, read: 0, charges: [] }));
  };
  const msg = { run: 'r1', who: 'owner', ids: ['a', 'b', 'c'] };

  it('when the mail service does not answer, it stops and keeps the saved plans (it used to merge an empty read and delete them)', async () => {
    startJob();
    const mail = { fetch: async () => { throw new Error('mail service answered 500'); } };
    await expect(yearlyChunk(db, mail, msg)).rejects.toThrow('could not be fetched');
    expect(JSON.parse(get('yearly_subs'))).toEqual([{ name: 'iCloud', by: 'Me' }]);
    expect(get('yearly_scan')).toBeUndefined();
  });
  it('one e-mail that cannot be fetched among several is left out, the scan goes on', async () => {
    startJob();
    const mail = { fetch: async (who, id) => { if (id === 'a') throw new Error('gone'); return { id, stub: { status: 'skip' } }; } };
    await expect(yearlyChunk(db, mail, msg, { parse: (e) => e.stub })).resolves.toMatch(/yearly: done/);
  });
});

describe('the mail scan', () => {
  const down = { list: async () => { throw new Error('mail service answered 503'); }, fetch: async () => { throw new Error('none'); } };

  it('says "down" every minute the mail reader stays silent, although the alert is sent only once per 12 hours (the outside watchman reads this)', async () => {
    set('scan_ok', String(NOW - 5 * HOUR));
    set('scan_alerted', String(NOW - 1 * MIN)); // alerted a minute ago
    const r = await scan(db, down, { now: () => NOW });
    expect(r.stale).toBeNull(); // no second alert
    expect(r.down).toBe(true);
  });
  it('is not down for a short failure', async () => {
    set('scan_ok', String(NOW - 10 * MIN));
    expect((await scan(db, down, { now: () => NOW })).down).toBe(false);
  });
  it('reads from 00:00 Jakarta of the start date (it was 07:00: the first hours of that day were never read)', async () => {
    set('start_date', '2026-10-28');
    const queries = [];
    const spy = { list: async (who, q) => { queries.push(q); return []; }, fetch: async () => { throw new Error('none'); } };
    await scan(db, spy, { now: () => NOW, full: true });
    const epoch = Math.floor(Date.UTC(2026, 9, 27, 17, 0) / 1000); // 2026-10-28 00:00 at UTC+7
    expect(queries.join(' ')).toContain(String(epoch));
  });
});

describe('the daily jobs', () => {
  const sunday = (h, m = 0) => Date.UTC(2026, 10, 15, h, m);

  it('are due for 3 hours from their hour, once (a missed minute no longer loses the backup for a week)', async () => {
    expect((await dueJobs(db, sunday(19, 59))).messages).toEqual([]);
    expect((await dueJobs(db, sunday(22, 59))).messages).toHaveLength(7);
    expect((await dueJobs(db, sunday(23, 0))).messages).toEqual([]);
    const late = await dueJobs(db, sunday(22, 0));
    await late.done();
    expect((await dueJobs(db, sunday(22, 1))).messages).toEqual([]);
  });
  it('the scheduler: a failed mail send does not stop them, and the error is still thrown', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(sunday(20, 5));
    const sent = [];
    const mail = { fetch: async (url, init) => Response.json({ result: { content: [{ type: 'text', text: String(init.body).includes('_list') ? '["m1"]' : '{}' }] } }) };
    const SYNC_QUEUE = { sendBatch: async (msgs) => { if (msgs.some((m) => m.body.id)) throw new Error('mail queue down'); sent.push(...msgs.map((m) => m.body)); } };
    await expect(worker.scheduled({ cron: '* * * * *' }, { DB: db, MAIL: mail, MAIL_TOKEN: 'x', SYNC_QUEUE })).rejects.toThrow('mail queue down');
    expect(sent.filter((m) => m.backup)).toHaveLength(7);
    expect(JSON.parse(get('daily_done')).backup).toBe('2026-11-15');
  });
});

describe('push answers', () => {
  const SUB = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) }, owner: 'Me' };
  const cfg = { owner_name: 'Me', push_devices: JSON.stringify([SUB]) };
  const pushWith = (status) => ({ site: 'https://site.example', send: async (subs) => subs.map((s) => ({ endpoint: s.endpoint, status })) });

  it('a refused push (403) leaves a line in the logs; a normal one does not', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await deliver(db, cfg, pushWith(201), { title: 'T', body: 'B' });
    expect(log).not.toHaveBeenCalled();
    await deliver(db, cfg, pushWith(403), { title: 'T', body: 'B' });
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0][0])).toContain('fcm.googleapis.com answered 403');
    expect(String(log.mock.calls[0][0])).not.toContain('abc'); // the phone's own address is not written to the log
  });
});

describe('the pay month a row is counted in (cached monthly totals)', () => {
  // 28 Nov 2026 is a Saturday: that payday is paid on Friday 27 Nov.
  it('payday on the 28th: the 27th of a month whose 28th is a weekend already counts for the next pay month', async () => {
    const { payMonthLabels } = await import('../src/unit.js');
    expect(payMonthLabels('2026-11-27', 28)).toEqual(['2026-11', '2026-12']);
    expect(payMonthLabels('2026-11-26', 28)).toEqual(['2026-11']);
    expect(payMonthLabels('2026-10-28', 28)).toEqual(['2026-10', '2026-11']); // an ordinary payday: as before
    expect(payMonthLabels('2026-10-27', 28)).toEqual(['2026-10']);
  });
  it('payday on the 1st, paid on Friday 30 Oct (1 Nov is a Sunday): 30 Oct is already the period named 2026-12', async () => {
    const { payMonthLabels } = await import('../src/unit.js');
    expect(payMonthLabels('2026-10-30', 1)).toEqual(['2026-10', '2026-12']);
  });
});

describe('the push problem the owner sees', () => {
  const SUB = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) }, owner: 'Me' };
  const cfg = { owner_name: 'Me', push_devices: JSON.stringify([SUB]) };
  const pushWith = (status) => ({ site: 'https://site.example', send: async (subs) => subs.map((s) => ({ endpoint: s.endpoint, status })) });

  it('a refused push is written to Config push_status, and the next send that works clears it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await deliver(db, cfg, pushWith(403), { title: 'T', body: 'B' });
    expect(get('push_status')).toMatch(/fcm\.googleapis\.com 403$/);
    expect(get('push_status')).not.toContain('abc'); // the phone's own address is not stored
    await deliver(db, cfg, pushWith(201), { title: 'T', body: 'B' });
    expect(get('push_status')).toBe('');
  });
  it('a send that works and finds nothing to clear writes nothing', async () => {
    await deliver(db, cfg, pushWith(201), { title: 'T', body: 'B' });
    expect(get('push_status')).toBeUndefined();
  });
});
