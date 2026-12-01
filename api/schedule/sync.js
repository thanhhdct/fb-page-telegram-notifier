import { syncScheduleSnapshot } from '../../lib/scheduleSync.js';

export const config = {
  maxDuration: 60,
};

function authorized(req) {
  const secret = (process.env.CRON_SECRET || '').trim();
  if (!secret) return false;
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  return bearer === secret;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!authorized(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const result = await syncScheduleSnapshot();
  if (result.skipped) {
    return res.status(409).json({ ok: false, error: 'Sync already in progress' });
  }

  return res.status(200).json({ ok: true, syncedAt: result.snapshot?.syncedAt });
}