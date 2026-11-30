import { NextApiRequest, NextApiResponse } from 'next';
import { createOAuthState, guardRequest, logEvent } from '../../../lib/strava-auth';

/**
 * Initiate Strava OAuth flow
 * Generates a random, short-lived state bound to this browser (cookie) and redirects to Strava.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!guardRequest(req, res, 'GET')) return;

  const clientId = process.env.STRAVA_CLIENT_ID;
  const redirectUri = process.env.STRAVA_REDIRECT_URI;

  if (!clientId || !redirectUri) {
    logEvent('connect_misconfigured');
    return res.redirect('/?strava=error&message=server_config');
  }

  try {
    const state = await createOAuthState(res);
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      approval_prompt: 'force',
      scope: 'activity:write',
      state,
    });
    logEvent('connect_started');
    return res.redirect(`https://www.strava.com/oauth/authorize?${params.toString()}`);
  } catch {
    logEvent('storage_unavailable');
    return res.redirect('/?strava=error&message=storage_unavailable');
  }
}
