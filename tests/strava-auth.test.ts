import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { KVStore, setKVStore } from '../lib/kv';
import connect from '../pages/api/strava/connect';
import callback from '../pages/api/strava/callback';
import status from '../pages/api/strava/status';
import disconnect from '../pages/api/strava/disconnect';
import upload from '../pages/api/strava/upload';
import uploadStatus from '../pages/api/strava/upload-status';
import { getTokens, saveTokens, getValidTokensForAthlete } from '../lib/strava-auth';

class MemoryKV implements KVStore {
  data = new Map<string, string>();
  fail = false;
  private chk() { if (this.fail) throw new Error('down'); }
  async get(k: string) { this.chk(); return this.data.get(k) ?? null; }
  async set(k: string, v: string, _t: number, nx = false) {
    this.chk();
    if (nx && this.data.has(k)) return false;
    this.data.set(k, v);
    return true;
  }
  async getdel(k: string) { this.chk(); const v = this.data.get(k) ?? null; this.data.delete(k); return v; }
  async del(k: string) { this.chk(); this.data.delete(k); }
  async delIfEquals(k: string, v: string) {
    this.chk();
    if (this.data.get(k) === v) { this.data.delete(k); return true; }
    return false;
  }
  async incrWithTtl(k: string) { this.chk(); const n = Number(this.data.get(k) || 0) + 1; this.data.set(k, String(n)); return n; }
}

let kv: MemoryKV;
let fetchCalls: { url: string; auth?: string; body?: any }[];
let athletes: Record<string, { id: number; firstname: string; lastname: string }>;
let nextCode: string;

function mockRes() {
  const headers: Record<string, any> = {};
  const r: any = {
    statusCode: 200, body: undefined, redirectTo: undefined,
    setHeader(k: string, v: any) { headers[k.toLowerCase()] = v; },
    getHeader(k: string) { return headers[k.toLowerCase()]; },
    status(c: number) { r.statusCode = c; return r; },
    json(b: any) { r.body = b; return r; },
    redirect(u: string) { r.statusCode = 302; r.redirectTo = u; return r; },
    headers,
  };
  return r;
}

/** A simulated browser with its own cookie jar. */
class Browser {
  jar: Record<string, string> = {};
  absorb(res: any) {
    const sc = res.headers['set-cookie'] || [];
    for (const c of sc) {
      const [pair, ...attrs] = c.split('; ');
      const [n, v] = pair.split('=');
      if (v === '' || attrs.some((a: string) => a === 'Max-Age=0')) delete this.jar[n]; else this.jar[n] = v;
    }
  }
  async call(handler: any, opts: { method?: string; query?: any; body?: any; origin?: string | null; cookies?: Record<string, string> } = {}) {
    const method = opts.method || 'GET';
    const jar = opts.cookies || this.jar;
    const req: any = {
      method, query: opts.query || {}, body: opts.body, url: '/x',
      headers: {
        host: 'localhost:3000',
        ...(opts.origin === null ? {} : method === 'GET' ? {} : { origin: opts.origin ?? 'http://localhost:3000' }),
        cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
      },
    };
    const res = mockRes();
    await handler(req, res);
    this.absorb(res);
    return res;
  }
  async login(athleteKey: string, scope = 'read,activity:write') {
    const c = await this.call(connect);
    const state = new URL(c.redirectTo).searchParams.get('state')!;
    nextCode = athleteKey;
    return this.call(callback, { query: { code: 'code', state, scope } });
  }
}

beforeEach(() => {
  kv = new MemoryKV();
  setKVStore(kv);
  process.env.STRAVA_CLIENT_ID = 'cid';
  process.env.STRAVA_CLIENT_SECRET = 'secret';
  process.env.STRAVA_REDIRECT_URI = 'http://localhost:3000/api/strava/callback';
  fetchCalls = [];
  athletes = { A: { id: 111, firstname: 'Alice', lastname: 'Smith' }, B: { id: 222, firstname: 'Bob', lastname: 'Jones' } };
  (globalThis as any).fetch = async (url: string, init: any = {}) => {
    const body = typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : init.body;
    fetchCalls.push({ url, auth: init.headers?.Authorization, body });
    const json = (o: any, s = 200) => new Response(JSON.stringify(o), { status: s });
    if (url.endsWith('/oauth/token')) {
      if (body.grant_type === 'authorization_code') {
        if (body.code === 'bad') return json({}, 400);
        return json({ access_token: `at-${nextCode}`, refresh_token: `rt-${nextCode}`, expires_at: Math.floor(Date.now() / 1000) + 3600, athlete: athletes[nextCode] });
      }
      if (body.refresh_token.startsWith('revoked')) return json({}, 400);
      await new Promise(r => setTimeout(r, 30));
      return json({ access_token: `new-${body.refresh_token}`, refresh_token: `${body.refresh_token}+`, expires_at: Math.floor(Date.now() / 1000) + 3600 });
    }
    if (url.endsWith('/uploads')) return json({ id: init.headers.Authorization.includes('at-A') ? 1001 : 2002, status: 'processing', error: null, activity_id: null });
    if (url.includes('/uploads/')) return json({ id: 1, status: 'ok', error: null, activity_id: 9 });
    return json({});
  };
});

const tcx = { tcxContent: '<x/>', name: 'n' };

test('anonymous is disconnected and cannot upload or poll', async () => {
  const b = new Browser();
  assert.deepEqual((await b.call(status)).body, { connected: false });
  assert.equal((await b.call(upload, { method: 'POST', body: tcx })).statusCode, 401);
  assert.equal((await b.call(uploadStatus, { query: { uploadId: '1001' } })).statusCode, 401);
});

test('two browsers use only their own athlete tokens', async () => {
  const a = new Browser(), b = new Browser();
  assert.equal((await a.login('A')).redirectTo, '/?strava=connected');
  assert.equal((await b.login('B')).redirectTo, '/?strava=connected');
  assert.equal((await a.call(status)).body.athlete.name, 'Alice S.');
  assert.equal((await b.call(status)).body.athlete.name, 'Bob J.');
  fetchCalls = [];
  await a.call(upload, { method: 'POST', body: tcx });
  await b.call(upload, { method: 'POST', body: tcx });
  const ups = fetchCalls.filter(c => c.url.endsWith('/uploads'));
  assert.deepEqual(ups.map(u => u.auth), ['Bearer ' + 'at-A', 'Bearer ' + 'at-B']);
  const resp = await a.call(status);
  assert.ok(!JSON.stringify(resp.body).includes('at-A'));
  assert.equal(resp.headers['cache-control'], 'no-store, max-age=0');
});

test('fresh browser cannot inherit a connection; tampered and client-supplied ids fail', async () => {
  const a = new Browser();
  await a.login('A');
  assert.equal((await new Browser().call(status)).body.connected, false);
  const sid = Object.values(a.jar)[0];
  const tampered = { p2s_sid: sid.slice(0, -1) + (sid.endsWith('A') ? 'B' : 'A') };
  assert.equal((await a.call(upload, { method: 'POST', body: tcx, cookies: tampered })).statusCode, 401);
  assert.equal((await a.call(upload, { method: 'POST', body: { ...tcx, athleteId: '111' }, cookies: {} })).statusCode, 401);
  assert.equal((await a.call(upload, { method: 'POST', body: tcx, cookies: { p2s_sid: '111' } })).statusCode, 401);
});

test('expired sessions are rejected', async () => {
  const a = new Browser();
  await a.login('A');
  for (const k of Array.from(kv.data.keys())) if (k.includes(':session:')) kv.data.delete(k);
  assert.equal((await a.call(upload, { method: 'POST', body: tcx })).statusCode, 401);
});

test('OAuth state: missing, mismatched, replayed and expired are rejected before code exchange', async () => {
  const a = new Browser();
  const c = await a.call(connect);
  const state = new URL(c.redirectTo).searchParams.get('state')!;
  fetchCalls = [];
  assert.match((await a.call(callback, { query: { code: 'c', scope: 'activity:write' } })).redirectTo, /invalid_state/);
  // the missing-state attempt cleared the binder cookie; start over for mismatch tests
  const c2 = await a.call(connect);
  const state2 = new URL(c2.redirectTo).searchParams.get('state')!;
  const other = new Browser(); // different browser, no binder cookie
  assert.match((await other.call(callback, { query: { code: 'c', state: state2, scope: 'activity:write' } })).redirectTo, /invalid_state/);
  // state was consumed by the failed attempt: replay by the right browser also fails
  assert.match((await a.call(callback, { query: { code: 'c', state: state2, scope: 'activity:write' } })).redirectTo, /invalid_state/);
  // expired
  const c3 = await a.call(connect);
  const state3 = new URL(c3.redirectTo).searchParams.get('state')!;
  for (const k of Array.from(kv.data.keys())) if (k.includes(':oauth_state:')) kv.data.delete(k);
  assert.match((await a.call(callback, { query: { code: 'c', state: state3, scope: 'activity:write' } })).redirectTo, /invalid_state/);
  assert.equal(fetchCalls.length, 0);
  void state;
  // replay after success
  const good = new Browser();
  const gc = await good.call(connect);
  const gs = new URL(gc.redirectTo).searchParams.get('state')!;
  nextCode = 'A';
  const savedCookies = { ...good.jar };
  assert.equal((await good.call(callback, { query: { code: 'c', state: gs, scope: 'activity:write' } })).redirectTo, '/?strava=connected');
  assert.match((await good.call(callback, { query: { code: 'c', state: gs, scope: 'activity:write' }, cookies: savedCookies })).redirectTo, /invalid_state/);
});

test('denied consent and missing scope do not create sessions', async () => {
  const a = new Browser();
  let c = await a.call(connect);
  let state = new URL(c.redirectTo).searchParams.get('state')!;
  let r = await a.call(callback, { query: { error: 'access_denied', state } });
  assert.match(r.redirectTo, /authorization_denied/);
  c = await a.call(connect);
  state = new URL(c.redirectTo).searchParams.get('state')!;
  r = await a.call(callback, { query: { code: 'c', state, scope: 'read' } });
  assert.match(r.redirectTo, /missing_scope/);
  assert.equal((await a.call(status)).body.connected, false);
  assert.ok(!Array.from(kv.data.keys()).some(k => k.includes(':session:') || k.includes(':tokens:')));
});

test('session id rotates on login', async () => {
  const a = new Browser();
  await a.login('A');
  const first = a.jar.p2s_sid;
  await a.login('A');
  assert.notEqual(a.jar.p2s_sid, first);
  assert.equal((await a.call(status, { cookies: { p2s_sid: first } })).body.connected, false);
});

test('athlete A cannot poll athlete B uploads; B connecting does not affect A', async () => {
  const a = new Browser(), b = new Browser();
  await a.login('A');
  await b.login('B');
  const up = await b.call(upload, { method: 'POST', body: tcx });
  const id = String(up.body.upload.id);
  assert.equal((await a.call(uploadStatus, { query: { uploadId: id } })).statusCode, 403);
  assert.equal((await b.call(uploadStatus, { query: { uploadId: id } })).statusCode, 200);
  assert.equal((await a.call(status)).body.athlete.id, '111');
});

test('disconnect is isolated; revoke removes credentials', async () => {
  const a = new Browser(), b = new Browser();
  await a.login('A');
  await b.login('B');
  await a.call(disconnect, { method: 'POST', body: {} });
  assert.equal((await a.call(status)).body.connected, false);
  assert.equal((await b.call(status)).body.connected, true);
  assert.ok(await getTokens('111'));
  const a2 = new Browser();
  await a2.login('A');
  await a2.call(disconnect, { method: 'POST', body: { revoke: true } });
  assert.equal(await getTokens('111'), null);
  assert.ok(fetchCalls.some(c => c.url.endsWith('/deauthorize')));
});

test('cross-origin and wrong-method requests are rejected', async () => {
  const a = new Browser();
  await a.login('A');
  assert.equal((await a.call(upload, { method: 'POST', body: tcx, origin: 'https://evil.example' })).statusCode, 403);
  assert.equal((await a.call(upload, { method: 'POST', body: tcx, origin: null })).statusCode, 403);
  assert.equal((await a.call(disconnect, { method: 'POST', body: {}, origin: 'https://evil.example' })).statusCode, 403);
  assert.equal((await a.call(upload, { method: 'GET' })).statusCode, 405);
  assert.equal((await a.call(status)).body.connected, true);
});

test('legacy credentials cannot authenticate', async () => {
  kv.data.set('strava_tokens', JSON.stringify({ access_token: 'legacy', refresh_token: 'x', expires_at: 9999999999, scope: 'activity:write' }));
  const b = new Browser();
  assert.equal((await b.call(upload, { method: 'POST', body: tcx })).statusCode, 401);
  assert.equal((await b.call(status)).body.connected, false);
});

test('storage failure fails closed', async () => {
  const a = new Browser();
  await a.login('A');
  kv.fail = true;
  assert.equal((await a.call(upload, { method: 'POST', body: tcx })).statusCode, 503);
  assert.equal((await a.call(status)).statusCode, 503);
  assert.match((await new Browser().call(connect)).redirectTo!, /storage_unavailable/);
});

test('concurrent refreshes keep latest rotated credentials and are per athlete', async () => {
  const exp = Math.floor(Date.now() / 1000) - 10;
  await saveTokens({ access_token: 'old', refresh_token: 'rt-A', expires_at: exp, athlete_id: '111', scope: 'activity:write' });
  await saveTokens({ access_token: 'oldB', refresh_token: 'rt-B', expires_at: exp + 100000, athlete_id: '222', scope: 'activity:write' });
  fetchCalls = [];
  const results = await Promise.all([1, 2, 3].map(() => getValidTokensForAthlete('111')));
  assert.equal(fetchCalls.filter(c => c.body?.grant_type === 'refresh_token').length, 1);
  for (const r of results) assert.ok(r.ok && r.tokens.refresh_token === 'rt-A+');
  assert.equal((await getTokens('111'))!.refresh_token, 'rt-A+');
  assert.equal((await getTokens('222'))!.access_token, 'oldB');
});

test('revoked credentials require reconnection', async () => {
  const a = new Browser();
  await a.login('A');
  await saveTokens({ access_token: 'x', refresh_token: 'revoked', expires_at: 1, athlete_id: '111', scope: 'activity:write' });
  const r = await a.call(upload, { method: 'POST', body: tcx });
  assert.equal(r.statusCode, 401);
  assert.equal(await getTokens('111'), null);
});

test('logs never contain credentials', async () => {
  const logs: string[] = [];
  const orig = console.log;
  console.log = (...args: any[]) => logs.push(args.join(' '));
  try {
    const a = new Browser();
    await a.login('A');
    await a.call(upload, { method: 'POST', body: tcx });
  } finally {
    console.log = orig;
  }
  const all = logs.join('\n');
  assert.ok(!/at-A|rt-A|code=|secret/.test(all));
});

test('cookie attributes', async () => {
  const a = new Browser();
  const r = await a.login('A');
  const sc: string[] = r.headers['set-cookie'];
  const sess = sc.find(c => c.startsWith('p2s_sid='))!;
  assert.match(sess, /HttpOnly/);
  assert.match(sess, /SameSite=Lax/);
  assert.match(sess, /Path=\//);
  assert.match(sess, /Expires=/);
});
