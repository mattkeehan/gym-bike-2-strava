import { NextApiRequest, NextApiResponse } from 'next';
import {
  deleteTokens,
  getValidTokensForAthlete,
  guardRequest,
  logEvent,
  recordUploadOwner,
  requireAthlete,
  withinRateLimit,
} from '../../../lib/strava-auth';
import { uploadToStrava } from '../../../lib/strava-api';

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '2mb',
    },
  },
};

const MAX_TCX_CHARS = 1_500_000;
const UPLOADS_PER_MINUTE = 10;

/**
 * Upload TCX file to Strava as the athlete bound to the current session.
 * POST /api/strava/upload
 * Body: { tcxContent: string, name?: string, description?: string }
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!guardRequest(req, res, 'POST')) return;

  const auth = await requireAthlete(req, res);
  if (!auth) return;
  const { athleteId } = auth;

  try {
    if (!(await withinRateLimit('upload', athleteId, UPLOADS_PER_MINUTE, 60))) {
      return res.status(429).json({ error: 'Too many uploads. Please wait a minute.', code: 'RATE_LIMITED' });
    }

    const { tcxContent, name, description } = req.body || {};

    if (!tcxContent || typeof tcxContent !== 'string' || tcxContent.length > MAX_TCX_CHARS) {
      return res.status(400).json({ error: 'Missing or invalid tcxContent' });
    }
    if (
      (name !== undefined && (typeof name !== 'string' || name.length > 200)) ||
      (description !== undefined && (typeof description !== 'string' || description.length > 2000))
    ) {
      return res.status(400).json({ error: 'Invalid name or description' });
    }

    const result = await getValidTokensForAthlete(athleteId);
    if (!result.ok) {
      if (result.reason === 'REFRESH_FAILED') {
        return res.status(502).json({ error: 'Could not refresh Strava credentials', code: 'REFRESH_FAILED' });
      }
      return res.status(401).json({ error: 'Strava connection ended. Please reconnect.', code: 'NOT_CONNECTED' });
    }

    let uploadResult;
    try {
      uploadResult = await uploadToStrava(result.tokens.access_token, tcxContent, name, description);
    } catch (err: any) {
      if (err?.status === 401) {
        await deleteTokens(athleteId);
        logEvent('upload_unauthorized', { athleteId });
        return res.status(401).json({ error: 'Strava connection ended. Please reconnect.', code: 'NOT_CONNECTED' });
      }
      throw err;
    }

    await recordUploadOwner(uploadResult.id, athleteId);
    logEvent('upload_started', { athleteId, uploadId: uploadResult.id });

    return res.status(200).json({ success: true, upload: uploadResult });
  } catch {
    logEvent('upload_error', { athleteId });
    return res.status(500).json({ error: 'Failed to upload to Strava', code: 'UPLOAD_FAILED' });
  }
}
