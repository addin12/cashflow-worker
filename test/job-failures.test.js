// Two ways a daily job used to be lost without a sound: (1) the scheduler marked a job "done" before it was on the queue, so one failed send lost that
// day's job (a week, for the backup); (2) a job that failed on its last queue try was dropped and nobody was told.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dueJobs, giveUp, LAST_ATTEMPT } from '../src/daily.js';
import worker from '../src/index.js';
import { localD1 } from './d1shim.js';

const SUNDAY_BACKUP = Date.UTC(2026, 10, 15, 20, 5);
const key = (c) => c.repeat(90).slice(0, 87);
const DEVICE = (n, owner) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: { p256dh: key('B'), auth: 'a'.repeat(22) }, owner, label: n });
let db;
const set = (k, v) => db.sqlite.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)').run(k, v);
const get = (k) => (db.sqlite.prepare('SELECT value FROM config WHERE key = ?').get(k) || {}).value;
// a mail reader that has nothing new, so the scheduler's mail scan finds no e-mail
const quietMail = { fetch: async () => Response.json({ result: { content: [{ type: 'text', text: '[]' }] } }) };

beforeEach(() => {
  db = localD1();
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  set('owner_name', 'Me');
  set('owner_email', 'a@example.com');
});
afterEach(() => vi.useRealTimers());

describe('a daily job is marked done only after it is on the queue', () => {
  it('stays due until done() is called', async () => {
    const first = await dueJobs(db, SUNDAY_BACKUP);
    expect(first.messages).toHaveLength(7);
    expect((await dueJobs(db, SUNDAY_BACKUP + 60000)).messages).toHaveLength(7); // nothing was marked: still due
    await first.done();
    expect((await dueJobs(db, SUNDAY_BACKUP + 120000)).messages).toEqual([]);
  });
  it('the scheduler: a failed send leaves the jobs due and the next minute sends them', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(SUNDAY_BACKUP);
    const sent = [];
    const env = { DB: db, MAIL: quietMail, MAIL_TOKEN: 'x', SYNC_QUEUE: { sendBatch: async () => { throw new Error('queue down'); } } };
    await expect(worker.scheduled({ cron: '* * * * *' }, env)).rejects.toThrow('queue down');
    expect(get('daily_done')).toBeUndefined();
    env.SYNC_QUEUE = { sendBatch: async (msgs) => { sent.push(...msgs.map((m) => m.body)); } };
    vi.setSystemTime(SUNDAY_BACKUP + 60000);
    await worker.scheduled({ cron: '* * * * *' }, env);
    expect(sent.filter((m) => m.backup)).toHaveLength(7);
    expect(JSON.parse(get('daily_done')).backup).toBe('2026-11-15');
    sent.length = 0;
    vi.setSystemTime(SUNDAY_BACKUP + 120000);
    await worker.scheduled({ cron: '* * * * *' }, env);
    expect(sent.filter((m) => m.backup)).toEqual([]); // once sent, not sent again
  });
});

describe('a job that fails on its last try tells the owner', () => {
  const failing = { put: async () => { throw new Error('r2 is down'); }, list: async () => ({ objects: [], truncated: false }), delete: async () => {} };
  const message = (body, attempts) => { const m = { body, attempts, acked: false, retried: false }; m.ack = () => { m.acked = true; }; m.retry = () => { m.retried = true; }; return m; };

  it('giveUp: only a job, only from the last try, and only the owner hears it', async () => {
    set('push_devices', JSON.stringify([DEVICE('me-phone', 'Me'), DEVICE('dewi-phone', 'Dewi')]));
    const calls = [];
    const push = { site: 'https://site.example', send: async (subs, notice) => { calls.push({ subs, notice }); return subs.map((s) => ({ endpoint: s.endpoint, status: 201 })); } };
    expect(await giveUp(db, push, message({ backup: 'config' }, LAST_ATTEMPT - 1), new Error('r2 is down'))).toBe(false);
    expect(calls).toEqual([]);
    expect(await giveUp(db, push, message({ who: 'owner', id: 'm1' }, LAST_ATTEMPT), new Error('x'))).toBe(false); // an e-mail: the scan queues it again itself
    expect(calls).toEqual([]);
    expect(await giveUp(db, push, message({ backup: 'config' }, LAST_ATTEMPT), new Error('r2 is down'))).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].subs.map((s) => s.endpoint)).toEqual([DEVICE('me-phone').endpoint]);
    expect(calls[0].notice.body).toContain('backup config');
    expect(calls[0].notice.body).toContain('r2 is down');
    expect(calls[0].notice.url).toBe('/cek');
  });
  it('the queue handler: retried before the last try, acknowledged on it', async () => {
    const env = { DB: db, BACKUP: failing, MAIL: quietMail, MAIL_TOKEN: 'x' };
    const early = message({ backup: 'config' }, 2);
    const last = message({ backup: 'config' }, LAST_ATTEMPT);
    await worker.queue({ messages: [early, last] }, env);
    expect([early.retried, early.acked]).toEqual([true, false]);
    expect([last.retried, last.acked]).toEqual([false, true]);
  });
  it('an e-mail that keeps failing is still retried (the queue drops it; the scan queues it again)', async () => {
    const env = { DB: db, MAIL: { fetch: async () => { throw new Error('mail down'); } }, MAIL_TOKEN: 'x' };
    const mail = message({ who: 'owner', id: 'm1' }, LAST_ATTEMPT);
    await worker.queue({ messages: [mail] }, env);
    expect([mail.retried, mail.acked]).toEqual([true, false]);
  });
});
