// An account held in US dollars (Config: the account's currency is "USD"). The app counts rupiah, so the dollars are worked out from the account's own
// transfers: every rupiah that goes in buys dollars at that day's market rate, every rupiah that goes out sells them. The value of those dollars at today's
// rate is what the account is worth; the difference from the rupiah the transfers add up to is recorded as small "Selisih kurs USD" adjustment rows.
// Nothing to type: the Worker fetches the rate each day and keeps these rows up to date (cashflow-worker src/fx.js).
//
// shortcut: the market rate is used for every transfer, the bank's own rate has a margin, so the value can differ a little from the bank's app.

const DAY = 86400000;
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** The rate of a day: the latest known rate on or before it. A day before the first known rate takes the first one. 0 when no rate is known. */
export function rateFn(rates) {
  const days = Object.keys(rates || {}).filter((d) => Number(rates[d]) > 0).sort();
  return (date) => {
    if (!days.length) return 0;
    let hit = days[0];
    for (const d of days) { if (d <= date) hit = d; else break; }
    return Number(rates[hit]);
  };
}

/**
 * @param {{date: string, amount: number}[]} p.flows  the account's rupiah movements (not the adjustments): money in is positive, out is negative
 * @param {number} p.opening  the account's opening balance in rupiah
 * @param {Object<string, number>} p.rates  rupiah per dollar by date (YYYY-MM-DD)
 * @param {string} p.today  YYYY-MM-DD (Jakarta)
 * @returns {{rows: {date: string, amount: number}[], units: number, value: number, rate: number} | null}  null when no rate is known.
 *   rows: one adjustment per day on which the value moved (positive = the dollars are worth more), so the balance on every day is units x that day's rate.
 */
export function fxPlan({ flows, opening = 0, rates, today }) {
  const rate = rateFn(rates);
  if (!rate(today)) return null;
  const sorted = [...flows].filter((f) => f.date <= today && Number.isFinite(f.amount)).sort((a, b) => a.date.localeCompare(b.date));
  const start = sorted.length ? sorted[0].date : today;
  let units = Number(opening) ? Number(opening) / rate(start) : 0;
  let balance = Number(opening) || 0;
  let applied = 0; // the adjustments written so far (cumulative)
  const rows = [];
  let i = 0;
  for (let d = start; d <= today; d = addDays(d, 1)) {
    while (i < sorted.length && sorted[i].date === d) { units += sorted[i].amount / rate(d); balance += sorted[i].amount; i += 1; }
    const needed = Math.round(units * rate(d) - balance);
    if (needed !== applied) { rows.push({ date: d, amount: needed - applied }); applied = needed; }
  }
  return { rows, units, value: Math.round(units * rate(today)), rate: rate(today) };
}
