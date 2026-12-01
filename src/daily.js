// The jobs that run once a day, as the Apps Script app's daily and evening triggers do. The minute schedule starts them (a free Worker has only a few
// schedules): each job is due in its hour (UTC), is started once a day (Config daily_done), and runs as queue messages of its own, so each has its own CPU time.
//   feed     09:00 Jakarta  the calendar feeds (src/feed.js)
//   morning  08:00 Jakarta  planned transactions that are due; phone notifications for bills tomorrow, claims, warranties and payday
//   evening  21:00 Jakarta  "close the day" nudge, for whoever switched it on
//   backup   Sunday 20:00 UTC (Monday 03:00 Jakarta)  every table as SQL into the R2 bucket, the newest 8 weeks kept (src/backup.js)
//   fx       17:00 Jakarta  the dollar rate, and the exchange-rate adjustments of the accounts held in dollars (src/fx.js)
import { TABLES, backupTable, pruneBackups } from './backup.js';
import { runFx } from './fx.js';
import { yearlyChunk } from './yearly.js';
import { jakarta } from './clock.js';
import { isPayday } from '../vendor/core/payday.js';
import { billsNotice, claimsNotice, closeNotice, paydayNotice, warrantyNotice } from '../vendor/core/push.js';
import { cuts } from './app.js';
import { buildFeed, householdPeople } from './feed.js';
import { alertOwner, failedJobNotice, live, pushOn } from './push.js';
import { openUnit } from './unit.js';

export const JOBS = [
  { name: 'feed', hour: 2, messages: [{ feed: 'owner' }, { feed: 'partner' }] },
  { name: 'morning', hour: 1, messages: [{ job: 'plans' }, { job: 'alerts' }] },
  { name: 'evening', hour: 14, messages: [{ job: 'close', who: 'owner' }, { job: 'close', who: 'partner' }] },
  { name: 'backup', hour: 20, weekday: 0, messages: [...TABLES.map((t) => ({ backup: t })), { backup: 'prune' }] }, // weekday: UTC, 0 = Sunday
  { name: 'fx', hour: 10, messages: [{ job: 'fx' }] },
];

const CATCH_UP_HOURS = 3; // the evening nudge is for the same Jakarta day up to 3 hours after its hour (14:00 UTC = 21:00 Jakarta)

/**
 * The queue messages of the jobs due now that have not been done today, and `done()`, which marks them done. The caller marks them only after the
 * messages are on the queue: a send that failed leaves them due, and the next minute tries again (before, the mark came first and that day's job was lost).
 */
export async function dueJobs(db, nowMs) {
  const none = { messages: [], done: async () => {} };
  const t = new Date(nowMs);
  // A job is due from its hour for CATCH_UP_HOURS hours, so a failed or missed minute (an outage, a full queue) does not lose it for a day, or for a week (the backup).
  const hour = JOBS.filter((j) => t.getUTCHours() >= j.hour && t.getUTCHours() < j.hour + CATCH_UP_HOURS && (j.weekday === undefined || j.weekday === t.getUTCDay()));
  if (!hour.length) return none;
  const today = t.toISOString().slice(0, 10);
  const row = await db.prepare("SELECT value FROM config WHERE key = 'daily_done'").first();
  let marks = {};
  try { marks = JSON.parse((row && row.value) || '{}'); } catch (e) { marks = {}; }
  const due = hour.filter((j) => marks[j.name] !== today);
  if (!due.length) return none;
  return {
    messages: due.flatMap((j) => j.messages),
    done: async () => {
      for (const j of due) marks[j.name] = today;
      await db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('daily_done', ?1)").bind(JSON.stringify(marks)).run();
    },
  };
}

/** The first try plus max_retries (3, in wrangler.toml): after this one the queue drops the message. */
export const LAST_ATTEMPT = 4;

/**
 * A queue message failed. For a job (not an e-mail: the mail scan queues those again by itself) on its last try, tell the owner and stop.
 * Returns true when the message is given up (acknowledge it), false when the queue should try it again.
 */
export async function giveUp(db, push, msg, error) {
  const b = msg.body || {};
  const name = b.backup ? `backup ${b.backup}` : b.feed ? `feed ${b.feed}` : b.job;
  if (!name || (msg.attempts || 1) < LAST_ATTEMPT) return false;
  await alertOwner(db, push, failedJobNotice(name, error));
  return true;
}

const jakartaDay = (now) => { const w = new Date(now().getTime() + 7 * 3600000); return new Date(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate()); };

/** One queue message of a daily job. Returns a short note of what it did. */
export async function runJob(db, msg, { now = () => jakarta(), push = null, bucket = null, mail = null } = {}) {
  if (msg.job === 'fx') return runFx(db, { push });
  if (msg.job === 'yearly') return yearlyChunk(db, mail, msg); // a batch of e-mails of "Cari langganan tahunan" (src/yearly.js)
  if (msg.backup) return msg.backup === 'prune' ? pruneBackups(bucket) : backupTable(db, bucket, msg.backup);
  if (msg.feed) return `feed ${msg.feed}: ${await buildFeed(db, msg.feed, { now })} events`;
  const c = cuts(now());
  const cfgRows = (await db.prepare("SELECT key, value FROM config WHERE key IN ('owner_name','owner_email','partner_name','partner_email')").all()).results;
  const people = householdPeople(Object.fromEntries(cfgRows.map((r) => [r.key, r.value])));
  const owner = people.owner || { name: '', email: '', owner: true };
  if (msg.job === 'plans') {
    const unit = await openUnit(db, c.bills, { now, who: () => owner, push });
    const { result } = await unit.call('createDuePlanned', {});
    return `plans: ${result.created} created`;
  }
  if (msg.job === 'alerts') {
    const unit = await openUnit(db, c.bills, { now, who: () => owner, push });
    const cfg = unit.config();
    if (!live(cfg)) return 'alerts: off until cutover (Config worker_push)';
    const lang = String(cfg.language || 'id') === 'en' ? 'en' : 'id';
    const sent = [];
    const dash = unit.api.dashboard({ part: 'bills' });
    const tomorrow = (dash.bills || []).filter((b) => b.daysLeft === 1);
    const claims = (dash.claims || []).filter((x) => x.daysLeft >= 0 && x.daysLeft <= 3);
    const warranties = (dash.warranties || []).filter((x) => [30, 7, 1].includes(x.daysLeft));
    const jobs = [[tomorrow, billsNotice], [claims, claimsNotice], [warranties, warrantyNotice]];
    for (const [list, make] of jobs) if (list.length && pushOn(cfg, 'bills')) { await unit.notify(make(list, lang), { event: 'bills' }); sent.push(make.name); }
    for (const p of Object.entries(people)) {
      const [who, person] = p;
      const day = Number(cfg[who === 'owner' ? 'payday_day' : 'partner_payday_day']) || (who === 'owner' ? 28 : 0); // the partner has none until they set one
      if (day && isPayday(jakartaDay(now), day) && pushOn(cfg, 'payday', person.name)) { await unit.notify(paydayNotice(lang), { event: 'payday', only: person.name }); sent.push(`payday ${who}`); }
    }
    return `alerts: ${sent.join(', ') || 'none'}`;
  }
  if (msg.job === 'close') {
    const person = people[msg.who];
    if (!person) return 'close: no such person';
    const unit = await openUnit(db, c.main, { now, who: () => person, push });
    const cfg = unit.config();
    if (!live(cfg) || !pushOn(cfg, 'close', person.name)) return 'close: off';
    const day = unit.api.review().day;
    if (day.closed || day.byHand) return 'close: not needed';
    await unit.notify(closeNotice(String(cfg.language || 'id') === 'en' ? 'en' : 'id'), { event: 'close', only: person.name });
    return 'close: sent';
  }
  return 'unknown job';
}
