import {
  normalizeRemoveKeys,
  readJsonBody,
  removeManualItems,
} from '../../../lib/manualScheduleStore.js';

/** Chỉ xóa theo key. Cố ý KHÔNG có chế độ xóa toàn bộ collection. */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const keys = normalizeRemoveKeys(readJsonBody(req));
  if (!keys) {
    return res.status(400).json({
      ok: false,
      error: 'Cần body { "key": string } hoặc { "keys": [string] } (không rỗng).',
    });
  }

  try {
    const removed = await removeManualItems(keys);
    return res.status(200).json({ ok: true, removed });
  } catch (err) {
    console.error('[Manual schedule remove]', err);
    return res.status(500).json({ ok: false, error: err.message || 'Internal error' });
  }
}
