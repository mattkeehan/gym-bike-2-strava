import { NextApiRequest, NextApiResponse } from 'next';
import { clearSessionCookie, getSessionAthleteId, getTokens, guardRequest, logEvent } from '../../../lib/strava-auth';

/**
 * Connection status for the current browser session only.
 * Never returns tokens. Anonymous users are reported as disconnected.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!guardRequest(req, res, 'GET')) return;

  try {
    const athleteId = await getSessionAthleteId(req);
    if (!athleteId) return res.status(200).json({ connected: false });

    const tokens = await getTokens(athleteId);
    if (!tokens || !(tokens.scope || '').toLowerCase().split(',').includes('activity:write')) {
      clearSessionCookie(res);
      return res.status(200).json({ connected: false });
    }
    return res.status(200).json({
      connected: true,
      athlete: { id: athleteId, name: tokens.athlete_name || `Athlete ${athleteId}` },
    });
  } catch {
    logEvent('storage_unavailable');
    return res.status(503).json({ connected: false, code: 'STORAGE_UNAVAILABLE' });
  }
}
