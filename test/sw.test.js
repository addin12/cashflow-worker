// The service worker keeps the app's page for a start without signal. It must never keep a sign-in redirect, a page with a state in the address,
// or anything that is not the page; online the page always comes from the network.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { beforeEach, describe, expect, it } from 'vitest';

const source = readFileSync(new URL('../assets-src/sw.js', import.meta.url), 'utf8');

/** Runs sw.js against a fake browser: a cache that is a Map, a fetch that is a function, and the handlers it registers. */
function boot({ fetchImpl, cacheFails = false } = {}) {
  const handlers = {};
  const store = new Map();
  const deleted = [];
  const caches = {
    open: async () => ({
      add: async (url) => { if (cacheFails) throw new Error('not signed in'); store.set(url, new Response('<html>shell</html>')); },
      put: async (url, res) => { store.set(url, res); },
    }),
    match: async (url) => store.get(url),
    keys: async () => ['page-v1', 'old-cache'],
    delete: async (k) => { deleted.push(k); return true; },
  };
  const self = { addEventListener: (type, fn) => { handlers[type] = fn; }, skipWaiting: () => {}, clients: { claim: async () => {} }, registration: {}, location: { origin: 'https://cashflow.example' } };
  vm.runInNewContext(source, { self, caches, fetch: (...a) => fetchImpl(...a), Response, URL });
  const ask = async (request) => {
    let answered; const waits = [];
    handlers.fetch({ request, respondWith: (p) => { answered = p; }, waitUntil: (p) => waits.push(p) });
    const res = answered ? await answered : undefined;
    await Promise.all(waits);
    return res;
  };
  return { handlers, store, deleted, ask };
}
const nav = (path = '/') => ({ mode: 'navigate', method: 'GET', url: `https://cashflow.example${path}` });
/** What the network gives back: a plain object, because a real Response cannot be told it was redirected. */
class Fake {
  constructor(body, { status = 200, type = 'basic', redirected = false } = {}) { Object.assign(this, { body, status, type, redirected, ok: status >= 200 && status < 300 }); }
  clone() { return new Fake(this.body, this); }
  async text() { return this.body; }
}
const page = (o) => new Fake('<html>fresh</html>', o);
const text = (r) => r.text();

describe('the page for a start without signal', () => {
  let net;
  beforeEach(() => { net = { calls: 0, fail: false, res: page }; });
  const make = (opts = {}) => boot({ fetchImpl: async () => { net.calls += 1; if (net.fail) throw new TypeError('Failed to fetch'); return net.res(); }, ...opts });

  it('online, the page comes from the network and a copy is kept', async () => {
    const sw = make();
    const res = await sw.ask(nav());
    expect(await text(res)).toBe('<html>fresh</html>');
    expect(await text(sw.store.get('/'))).toBe('<html>fresh</html>');
  });

  it('without signal the kept page opens; with none kept the browser shows its own error', async () => {
    const sw = make();
    await sw.ask(nav()); // kept
    net.fail = true;
    expect(await text(await sw.ask(nav()))).toBe('<html>fresh</html>');
    const empty = make();
    net.fail = true;
    const res = await empty.ask(nav());
    expect(res.type).toBe('error');
  });

  it('keeps no sign-in redirect and no failed answer, so a stale or broken page never replaces the good copy', async () => {
    const sw = make();
    await sw.ask(nav());
    net.res = () => new Fake('login page', { redirected: true });
    await sw.ask(nav());
    net.res = () => new Fake('nope', { status: 502 });
    await sw.ask(nav());
    expect(await text(sw.store.get('/'))).toBe('<html>fresh</html>');
  });

  it('keeps no variant of the page (a phone joining notifications, a screen in the address)', async () => {
    const sw = make();
    await sw.ask(nav('/?push=abc'));
    await sw.ask(nav('/?tab=review'));
    expect(sw.store.has('/')).toBe(false);
  });

  it('leaves everything else alone: the data calls, other pages, other methods', async () => {
    const sw = make();
    expect(await sw.ask({ mode: 'cors', method: 'POST', url: 'https://cashflow.example/api/list' })).toBeUndefined();
    expect(await sw.ask(nav('/notifikasi.html'))).toBeUndefined();
    expect(await sw.ask({ mode: 'navigate', method: 'POST', url: 'https://cashflow.example/' })).toBeUndefined();
    expect(net.calls).toBe(0);
  });

  it('at install it tries to keep the page at once, and a failed try (not signed in yet) is not an error', async () => {
    const sw = make();
    await new Promise((ok) => sw.handlers.install({ waitUntil: (p) => p.then(ok) }));
    expect(sw.store.has('/')).toBe(true);
    const out = make({ cacheFails: true });
    await expect(new Promise((ok, fail) => out.handlers.install({ waitUntil: (p) => p.then(ok, fail) }))).resolves.toBeUndefined();
  });

  it('when a new version starts it drops the caches it does not know', async () => {
    const sw = make();
    await new Promise((ok) => sw.handlers.activate({ waitUntil: (p) => p.then(ok) }));
    expect(sw.deleted).toEqual(['old-cache']);
  });
});
