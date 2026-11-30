import { NextApiRequest, NextApiResponse } from 'next';
import {
  consumeOAuthState,
  establishSession,
  guardRequest,
  hasRequiredScopes,
  logEvent,
  saveTokens,
} from '../../../lib/strava-auth';

/**
 * Handle Strava OAuth callback.
 * The state is atomically consumed and validated against the initiating browser before the
 * code is exchanged. Athlete identity comes only from the token exchange response.
 * Never log the query string, authorization code or tokens.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!guardRequest(req, res, 'GET')) return;

  const { code, error, scope, state } = req.query;
  const fail = (message: string) => res.redirect(`/?strava=error&message=${message}`);

  try {
    if (!(await consumeOAuthState(req, res, state))) {
      logEvent('callback_invalid_state');
      return fail('invalid_state');
    }
  } catch {
    logEvent('storage_unavailable');
    return fail('storage_unavailable');
  }

  if (error) {
    logEvent('callback_denied');
    return fail('authorization_denied');
  }

  if (!code || typeof code !== 'string') {
    return fail('missing_code');
  }

  const scopeParam = Array.isArray(scope) ? scope[0] : scope;
  if (!scopeParam || typeof scopeParam !== 'string') {
    logEvent('callback_missing_scope');
    return fail('missing_scope');
  }
  const grantedScopes = scopeParam.split(',').map(s => s.trim()).filter(Boolean);
  if (!hasRequiredScopes(grantedScopes, ['activity:write'])) {
    logEvent('callback_missing_scope');
    return fail('missing_scope');
  }

  const clientId = process.env.STRAVA_CLIENT_ID;
  const clientSecret = process.env.STRAVA_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    logEvent('callback_misconfigured');
    return fail('server_config');
  }

  try {
    const tokenResponse = await fetch('https://www.strava.com/api/v3/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        grant_type: 'authorization_code',
      }),
    });

    if (!tokenResponse.ok) {
      logEvent('token_exchange_failed', { status: tokenResponse.status });
      return fail('token_exchange_failed');
    }

    const tokenData = await tokenResponse.json();
    const rawId = tokenData?.athlete?.id;
    const athleteId = typeof rawId === 'number' || typeof rawId === 'string' ? String(rawId) : '';

    if (
      !/^[0-9]{1,20}$/.test(athleteId) ||
      !tokenData.access_token ||
      !tokenData.refresh_token ||
      !tokenData.expires_at
    ) {
      logEvent('token_exchange_invalid');
      return fail('token_exchange_failed');
    }

    // If the token response includes a scope, it must also include activity:write.
    if (typeof tokenData.scope === 'string' && !hasRequiredScopes(tokenData.scope.split(','), ['activity:write'])) {
      return fail('missing_scope');
    }

    const first = typeof tokenData.athlete.firstname === 'string' ? tokenData.athlete.firstname : '';
    const last = typeof tokenData.athlete.lastname === 'string' ? tokenData.athlete.lastname : '';
    const athleteName = `${first} ${last ? last.charAt(0) + '.' : ''}`.trim().slice(0, 60);

    await saveTokens({
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token,
      expires_at: tokenData.expires_at,
      athlete_id: athleteId,
      scope: grantedScopes.join(','),
      athlete_name: athleteName || undefined,
    });
    await establishSession(req, res, athleteId);

    logEvent('connected', { athleteId });
    return res.redirect('/?strava=connected');
  } catch {
    logEvent('callback_error');
    return fail('unknown');
  }
}
