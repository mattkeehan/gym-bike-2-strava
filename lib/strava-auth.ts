import crypto from 'crypto';
import type { NextApiRequest, NextApiResponse } from 'next';
import { getKV } from './kv';

/**
 * Per-athlete Strava authentication.
 *
 * Redis schema (all keys versioned under `strava:v2:`):
 *   strava:v2:session:<sha256(sid)>       -> {athleteId, createdAt}      TTL SESSION_TTL_SECONDS
 *   strava:v2:tokens:<athleteId>          -> StravaTokens JSON           no expiry (revocable)
 *   strava:v2:oauth_state:<sha256(state)> -> sha256(browser binder)      TTL OAUTH_STATE_TTL_SECONDS
 *   strava:v2:upload:<uploadId>           -> athleteId                   TTL UPLOAD_OWNER_TTL_SECONDS
 *   strava:v2:lock:refresh:<athleteId>    -> lock token                  TTL REFRESH_LOCK_TTL_SECONDS
 *   strava:v2:rl:<scope>:<id>             -> counter                     rate limit window
 *
 * Identity is only ever derived from the Strava token exchange and the
 * server-side session lookup; client-supplied athlete IDs are never trusted.
 */

export interface StravaTokens {
  access_token: string;
  refresh_token: string;
  expires_at: number; // Unix timestamp in seconds
  athlete_id: string;
  scope: string;
  athlete_name?: string;
}

export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;
export const UPLOAD_OWNER_TTL_SECONDS = 24 * 60 * 60;
const REFRESH_LOCK_TTL_SECONDS = 15;
const REFRESH_LOCK_WAIT_MS = 10000;
const REQUIRED_SCOPE = 'activity:write';

const NS = 'strava:v2';
const SID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ATHLETE_ID_PATTERN = /^[0-9]{1,20}$/;

const isProd = () => process.env.NODE_ENV === 'production';
export const SESSION_COOKIE = () => (isProd() ? '__Host-p2s_sid' : 'p2s_sid');
export const STATE_COOKIE = () => (isProd() ? '__Host-p2s_oauth' : 'p2s_oauth');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Safe structured logging: never pass tokens, codes, query strings or workout data. */
export function logEvent(event: string, fields: Record<string, string | number | boolean | undefined> = {}) {
  console.log(JSON.stringify({ app: 'photo2strava', event, ...fields }));
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

const sha256 = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function parseCookies(req: NextApiRequest): Record<string, string> {
  const out: Record<string, string> = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    if (!(name in out)) out[name] = part.slice(idx + 1).trim();
  }
  return out;
}

function appendCookie(res: NextApiResponse, cookie: string) {
  const existing = res.getHeader('Set-Cookie');
  const list = Array.isArray(existing) ? existing : existing ? [String(existing)] : [];
  res.setHeader('Set-Cookie', [...list, cookie]);
}

function buildCookie(name: string, value: string, maxAge: number, path: string): string {
  const parts = [`${name}=${value}`, `Path=${path}`, `Max-Age=${maxAge}`, 'HttpOnly', 'SameSite=Lax'];
  if (maxAge > 0) {
    parts.push(`Expires=${new Date(Date.now() + maxAge * 1000).toUTCString()}`);
  } else {
    parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  }
  if (isProd()) parts.push('Secure');
  return parts.join('; ');
}

// __Host- cookies require Path=/ in production.
const statePath = () => (isProd() ? '/' : '/api/strava');

export function setNoStore(res: NextApiResponse) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
}

export function hasRequiredScopes(granted: string[], required: string[]): boolean {
  const grantedSet = new Set(granted.map(s => s.trim().toLowerCase()));
  return required.every(scope => grantedSet.has(scope.toLowerCase()));
}

const scopeOk = (scope: string | undefined) => hasRequiredScopes((scope || '').split(','), [REQUIRED_SCOPE]);

// ---------------------------------------------------------------------------
// CSRF / request validation
// ---------------------------------------------------------------------------

/**
 * Validate that a state-changing request originates from this site.
 * Requires an Origin header whose host matches the request host.
 */
export function isSameOrigin(req: NextApiRequest): boolean {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin || typeof origin !== 'string' || !host) return false;
  try {
    const u = new URL(origin);
    if (isProd() && u.protocol !== 'https:') return false;
    return u.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

/** Enforce method + (for non-GET) same-origin. Returns true if the request may proceed. */
export function guardRequest(
  req: NextApiRequest,
  res: NextApiResponse,
  method: 'GET' | 'POST'
): boolean {
  setNoStore(res);
  if (req.method !== method) {
    res.setHeader('Allow', method);
    res.status(405).json({ error: 'Method not allowed' });
    return false;
  }
  if (method !== 'GET' && !isSameOrigin(req)) {
    logEvent('csrf_rejected', { path: (req.url || '').split('?')[0] });
    res.status(403).json({ error: 'Cross-origin request rejected', code: 'CSRF' });
    return false;
  }
  return true;
}

/** Returns true if the request is within the limit. Fails closed on storage errors (throws). */
export async function withinRateLimit(scope: string, id: string, limit: number, windowSeconds: number) {
  const kv = await getKV();
  const n = await kv.incrWithTtl(`${NS}:rl:${scope}:${id}`, windowSeconds);
  return n <= limit;
}

// ---------------------------------------------------------------------------
// Token storage (per athlete)
// ---------------------------------------------------------------------------

const tokensKey = (athleteId: string) => `${NS}:tokens:${athleteId}`;

export async function getTokens(athleteId: string): Promise<StravaTokens | null> {
  if (!ATHLETE_ID_PATTERN.test(athleteId)) return null;
  const kv = await getKV();
  const data = await kv.get(tokensKey(athleteId));
  if (!data) return null;
  try {
    const t = JSON.parse(data) as StravaTokens;
    return t.athlete_id === athleteId ? t : null;
  } catch {
    return null;
  }
}

export async function saveTokens(tokens: StravaTokens): Promise<void> {
  if (!ATHLETE_ID_PATTERN.test(tokens.athlete_id)) throw new Error('Invalid athlete id');
  const kv = await getKV();
  // Tokens persist until revoked/disconnected; set a very long TTL (1 year) to avoid orphaned data.
  await kv.set(tokensKey(tokens.athlete_id), JSON.stringify(tokens), 365 * 24 * 60 * 60);
}

export async function deleteTokens(athleteId: string): Promise<void> {
  const kv = await getKV();
  await kv.del(tokensKey(athleteId));
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

const sessionKey = (sid: string) => `${NS}:session:${sha256(sid)}`;

/** Create a fresh session for the athlete (rotating any existing session) and set the cookie. */
export async function establishSession(req: NextApiRequest, res: NextApiResponse, athleteId: string) {
  const kv = await getKV();
  const oldSid = parseCookies(req)[SESSION_COOKIE()];
  if (oldSid && SID_PATTERN.test(oldSid)) {
    await kv.del(sessionKey(oldSid));
  }
  const sid = randomToken(32);
  const ok = await kv.set(
    sessionKey(sid),
    JSON.stringify({ athleteId, createdAt: Date.now() }),
    SESSION_TTL_SECONDS,
    true
  );
  if (!ok) throw new Error('Session creation failed');
  appendCookie(res, buildCookie(SESSION_COOKIE(), sid, SESSION_TTL_SECONDS, '/'));
}

/** Resolve the athlete for the current request from the session cookie. Throws if storage fails. */
export async function getSessionAthleteId(req: NextApiRequest): Promise<string | null> {
  const sid = parseCookies(req)[SESSION_COOKIE()];
  if (!sid || !SID_PATTERN.test(sid)) return null;
  const kv = await getKV();
  const data = await kv.get(sessionKey(sid));
  if (!data) return null;
  try {
    const s = JSON.parse(data);
    return typeof s.athleteId === 'string' && ATHLETE_ID_PATTERN.test(s.athleteId) ? s.athleteId : null;
  } catch {
    return null;
  }
}

export function clearSessionCookie(res: NextApiResponse) {
  appendCookie(res, buildCookie(SESSION_COOKIE(), '', 0, '/'));
}

/** Invalidate the current browser session only (local sign-out). */
export async function destroySession(req: NextApiRequest, res: NextApiResponse) {
  const sid = parseCookies(req)[SESSION_COOKIE()];
  clearSessionCookie(res);
  if (sid && SID_PATTERN.test(sid)) {
    const kv = await getKV();
    await kv.del(sessionKey(sid));
  }
}

/**
 * Require an authenticated session whose athlete has stored credentials with activity:write.
 * Sends 401/403/503 and returns null when access is not allowed.
 */
export async function requireAthlete(
  req: NextApiRequest,
  res: NextApiResponse
): Promise<{ athleteId: string; tokens: StravaTokens } | null> {
  try {
    const athleteId = await getSessionAthleteId(req);
    if (!athleteId) {
      res.status(401).json({ error: 'Not connected to Strava', code: 'NOT_CONNECTED' });
      return null;
    }
    const tokens = await getTokens(athleteId);
    if (!tokens) {
      clearSessionCookie(res);
      res.status(401).json({ error: 'Strava connection ended. Please reconnect.', code: 'NOT_CONNECTED' });
      return null;
    }
    if (!scopeOk(tokens.scope)) {
      res.status(403).json({ error: 'Missing activity:write permission', code: 'INSUFFICIENT_SCOPE' });
      return null;
    }
    return { athleteId, tokens };
  } catch {
    logEvent('storage_unavailable');
    res.status(503).json({ error: 'Service temporarily unavailable', code: 'STORAGE_UNAVAILABLE' });
    return null;
  }
}

// ---------------------------------------------------------------------------
// OAuth state (bound to the initiating browser)
// ---------------------------------------------------------------------------

const stateKey = (state: string) => `${NS}:oauth_state:${sha256(state)}`;

export async function createOAuthState(res: NextApiResponse): Promise<string> {
  const kv = await getKV();
  const state = randomToken(32);
  const binder = randomToken(32);
  const ok = await kv.set(stateKey(state), sha256(binder), OAUTH_STATE_TTL_SECONDS, true);
  if (!ok) throw new Error('State creation failed');
  appendCookie(res, buildCookie(STATE_COOKIE(), binder, OAUTH_STATE_TTL_SECONDS, statePath()));
  return state;
}

/** Atomically consume a state value; true only if it exists, is unexpired and matches this browser. */
export async function consumeOAuthState(
  req: NextApiRequest,
  res: NextApiResponse,
  state: unknown
): Promise<boolean> {
  appendCookie(res, buildCookie(STATE_COOKIE(), '', 0, statePath()));
  if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(state)) return false;
  const kv = await getKV();
  const stored = await kv.getdel(stateKey(state)); // single use
  const binder = parseCookies(req)[STATE_COOKIE()];
  if (!stored || !binder) return false;
  return safeEqual(stored, sha256(binder));
}

// ---------------------------------------------------------------------------
// Token refresh (per athlete, locked)
// ---------------------------------------------------------------------------

export type TokenResult =
  | { ok: true; tokens: StravaTokens }
  | { ok: false; reason: 'NOT_CONNECTED' | 'RECONNECT_REQUIRED' | 'REFRESH_FAILED' };

const isFresh = (t: StravaTokens, buffer: number) => Math.floor(Date.now() / 1000) < t.expires_at - buffer;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function doRefresh(tokens: StravaTokens): Promise<TokenResult> {
  const clientId = process.env.STRAVA_CLIENT_ID;
  const clientSecret = process.env.STRAVA_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    logEvent('refresh_misconfigured');
    return { ok: false, reason: 'REFRESH_FAILED' };
  }

  let response: Response;
  try {
    response = await fetch('https://www.strava.com/api/v3/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
      }),
    });
  } catch {
    logEvent('refresh_network_error', { athleteId: tokens.athlete_id });
    return { ok: false, reason: 'REFRESH_FAILED' };
  }

  if (response.status === 400 || response.status === 401 || response.status === 403) {
    // Revoked or invalid credentials: require reconnection; never fall back to other credentials.
    await deleteTokens(tokens.athlete_id);
    logEvent('refresh_rejected', { athleteId: tokens.athlete_id, status: response.status });
    return { ok: false, reason: 'RECONNECT_REQUIRED' };
  }
  if (!response.ok) {
    logEvent('refresh_failed', { athleteId: tokens.athlete_id, status: response.status });
    return { ok: false, reason: 'REFRESH_FAILED' };
  }

  const data = await response.json();
  if (!data?.access_token || !data?.refresh_token || !data?.expires_at) {
    return { ok: false, reason: 'REFRESH_FAILED' };
  }
  // Refresh tokens rotate: always persist the newly issued refresh token.
  const refreshed: StravaTokens = {
    ...tokens,
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: data.expires_at,
  };
  await saveTokens(refreshed);
  logEvent('refresh_ok', { athleteId: tokens.athlete_id });
  return { ok: true, tokens: refreshed };
}

/** Get valid tokens for exactly this athlete, refreshing under a per-athlete lock if needed. */
export async function getValidTokensForAthlete(
  athleteId: string,
  bufferSeconds = 300
): Promise<TokenResult> {
  const current = await getTokens(athleteId);
  if (!current) return { ok: false, reason: 'NOT_CONNECTED' };
  if (isFresh(current, bufferSeconds)) return { ok: true, tokens: current };

  const kv = await getKV();
  const lockKey = `${NS}:lock:refresh:${athleteId}`;
  const lockVal = randomToken(16);
  const deadline = Date.now() + REFRESH_LOCK_WAIT_MS;
  let acquired = false;

  while (!acquired && Date.now() < deadline) {
    acquired = await kv.set(lockKey, lockVal, REFRESH_LOCK_TTL_SECONDS, true);
    if (acquired) break;
    await sleep(100);
    const latest = await getTokens(athleteId);
    if (!latest) return { ok: false, reason: 'NOT_CONNECTED' };
    if (isFresh(latest, bufferSeconds)) return { ok: true, tokens: latest };
  }
  if (!acquired) return { ok: false, reason: 'REFRESH_FAILED' };

  try {
    // Re-read after acquiring the lock: another request may have refreshed already.
    const latest = await getTokens(athleteId);
    if (!latest) return { ok: false, reason: 'NOT_CONNECTED' };
    if (isFresh(latest, bufferSeconds)) return { ok: true, tokens: latest };
    return await doRefresh(latest);
  } finally {
    await kv.delIfEquals(lockKey, lockVal).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Upload ownership
// ---------------------------------------------------------------------------

const uploadKey = (uploadId: number | string) => `${NS}:upload:${uploadId}`;

export async function recordUploadOwner(uploadId: number | string, athleteId: string) {
  const kv = await getKV();
  await kv.set(uploadKey(uploadId), athleteId, UPLOAD_OWNER_TTL_SECONDS);
}

export async function getUploadOwner(uploadId: number | string): Promise<string | null> {
  const kv = await getKV();
  return kv.get(uploadKey(uploadId));
}
