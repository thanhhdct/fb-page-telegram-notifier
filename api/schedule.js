import { loadScheduleSnapshot } from '../lib/scheduleStore.js';
import { listManualItems } from '../lib/manualScheduleStore.js';
import { mergeManualIntoSnapshot } from '../lib/manualScheduleMerge.js';
import { attachMuseToPages, loadPageMuseSnapshot } from '../lib/pageMuseStore.js';

function stripPendingVideos(snapshot) {
  return {
    ...snapshot,
    pages: (snapshot.pages || []).map(({ pendingVideos, pendingVideoCount, ...rest }) => rest),
  };
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const snapshot = await loadScheduleSnapshot();

  let manualItems = [];
  try {
    manualItems = await listManualItems();
  } catch (err) {
    console.warn('[Schedule] manual_schedule unavailable:', err.message);
  }

  if (!snapshot && !manualItems.length) {
    return res.status(404).json({
      ok: false,
      error: 'Chưa có dữ liệu lịch. Chưa có bài nào được ghi vào lịch.',
    });
  }

  const base = snapshot ? stripPendingVideos(snapshot) : {
    syncedAt: null,
    timezone: 'Asia/Ho_Chi_Minh',
    windowStart: null,
    windowEnd: null,
    pageCount: 0,
    pages: [],
  };

  let merged = mergeManualIntoSnapshot(base, manualItems);
  try {
    const museSnapshot = await loadPageMuseSnapshot();
    merged = {
      ...merged,
      pages: attachMuseToPages(merged.pages, museSnapshot),
    };
  } catch (err) {
    console.warn('[Schedule] page_muse unavailable:', err.message);
  }

  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ ok: true, ...merged });
}
