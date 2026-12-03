import { refreshSchedulePages } from '../../lib/scheduleSync.js';

export const config = {
  maxDuration: 30,
};

/** Đồng bộ nhanh danh sách page (tên mới / page đã bỏ) — gọi khi bấm "Tải lại" trên /schedule. */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const result = await refreshSchedulePages();
    return res.status(200).json({ ok: true, ...result });
  } catch (err) {
    const msg = err.response?.data?.error?.message || err.message || 'Internal error';
    console.error('[Schedule refresh-pages]', msg);
    return res.status(500).json({ ok: false, error: msg });
  }
}
