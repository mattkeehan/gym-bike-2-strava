import { NextApiRequest, NextApiResponse } from 'next';
import {
  deleteTokens,
  destroySession,
  getSessionAthleteId,
  getValidTokensForAthlete,
  guardRequest,
  logEvent,
} from '../../../lib/strava-auth';

/**
 * Disconnect the current browser.
 * POST { revoke?: boolean }
 *  - default: local sign-out only (invalidates this session and clears its cookie)
 *  - revoke: true: also deauthorizes the app at Strava and deletes the athlete's stored
 *    credentials, so every browser session for that athlete must reconnect.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!guardRequest(req, res, 'POST')) return;

  try {
    const athleteId = await getSessionAthleteId(req);
    const revoke = req.body?.revoke === true;

    if (athleteId && revoke) {
      const result = await getValidTokensForAthlete(athleteId);
      if (result.ok) {
        try {
          await fetch('https://www.strava.com/oauth/deauthorize', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ access_token: result.tokens.access_token }).toString(),
          });
        } catch {
          logEvent('deauthorize_failed', { athleteId });
        }
      }
      await deleteTokens(athleteId);
      logEvent('revoked', { athleteId });
    } else if (athleteId) {
      logEvent('signed_out', { athleteId });
    }

    await destroySession(req, res);
    return res.status(200).json({ success: true, connected: false, revoked: !!(athleteId && revoke) });
  } catch {
    logEvent('storage_unavailable');
    return res.status(503).json({ error: 'Service temporarily unavailable', code: 'STORAGE_UNAVAILABLE' });
  }
}
