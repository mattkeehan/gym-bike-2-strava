import { NextApiRequest, NextApiResponse } from 'next';
import {
  deleteTokens,
  getUploadOwner,
  getValidTokensForAthlete,
  guardRequest,
  logEvent,
  requireAthlete,
  withinRateLimit,
} from '../../../lib/strava-auth';
import { checkUploadStatus } from '../../../lib/strava-api';

/**
 * Check Strava upload status for an upload initiated by the current athlete.
 * GET /api/strava/upload-status?uploadId=123456
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!guardRequest(req, res, 'GET')) return;

  const auth = await requireAthlete(req, res);
  if (!auth) return;
  const { athleteId } = auth;

  try {
    const { uploadId } = req.query;

    if (!uploadId || typeof uploadId !== 'string' || !/^[0-9]{1,18}$/.test(uploadId)) {
      return res.status(400).json({ error: 'Missing or invalid uploadId' });
    }

    if (!(await withinRateLimit('status', athleteId, 120, 60))) {
      return res.status(429).json({ error: 'Too many requests', code: 'RATE_LIMITED' });
    }

    // Ownership check before contacting Strava
    const owner = await getUploadOwner(uploadId);
    if (owner !== athleteId) {
      return res.status(403).json({ error: 'Upload not found for this account', code: 'FORBIDDEN' });
    }

    const result = await getValidTokensForAthlete(athleteId);
    if (!result.ok) {
      if (result.reason === 'REFRESH_FAILED') {
        return res.status(502).json({ error: 'Could not refresh Strava credentials', code: 'REFRESH_FAILED' });
      }
      return res.status(401).json({ error: 'Strava connection ended. Please reconnect.', code: 'NOT_CONNECTED' });
    }

    try {
      const status = await checkUploadStatus(result.tokens.access_token, parseInt(uploadId, 10));
      return res.status(200).json({ success: true, status });
    } catch (err: any) {
      if (err?.status === 401) {
        await deleteTokens(athleteId);
        return res.status(401).json({ error: 'Strava connection ended. Please reconnect.', code: 'NOT_CONNECTED' });
      }
      throw err;
    }
  } catch {
    logEvent('status_error', { athleteId });
    return res.status(500).json({ error: 'Failed to check upload status', code: 'STATUS_CHECK_FAILED' });
  }
}
