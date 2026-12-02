import {
  listManualItems,
  readJsonBody,
  upsertManualItems,
  validateUpsertBody,
} from '../../../lib/manualScheduleStore.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  try {
    if (req.method === 'GET') {
      const items = await listManualItems();
      return res.status(200).json({ ok: true, items });
    }

    if (req.method === 'POST') {
      const parsed = validateUpsertBody(readJsonBody(req));
      if (!parsed.ok) {
        return res.status(400).json({ ok: false, error: parsed.error });
      }
      const saved = await upsertManualItems(parsed);
      return res.status(200).json({ ok: true, saved });
    }
  } catch (err) {
    console.error('[Manual schedule]', err);
    return res.status(500).json({ ok: false, error: err.message || 'Internal error' });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
