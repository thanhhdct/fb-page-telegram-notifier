import { loadScheduleSnapshot } from '../lib/scheduleStore.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const snapshot = await loadScheduleSnapshot();
  if (!snapshot) {
    return res.status(404).json({
      ok: false,
      error: 'Chưa có dữ liệu lịch. Gọi /dongbo_lich trên Telegram để đồng bộ.',
    });
  }

  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ ok: true, ...snapshot });
}