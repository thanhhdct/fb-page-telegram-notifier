import { comparePagesByScheduleUrgency, messagePreview } from './facebookSchedule.js';
import { formatDateVN, formatTimeVN, vnYmd } from './scheduleTime.js';

/** Khử trùng với bài Facebook: lệch không quá ±10 phút (cùng page). */
export const MANUAL_DEDUPE_WINDOW_SEC = 10 * 60;

function emptyPageRow(pageId, pageName) {
  return {
    pageId: String(pageId),
    pageName: pageName || String(pageId),
    error: null,
    scheduledCount: 0,
    lastScheduledDay: null,
    lastScheduledDayLabel: null,
    lastPostDay: null,
    slots: [],
    postsByDay: {},
  };
}

function ymdToNoonUnix(ymd) {
  return Math.floor(new Date(`${ymd}T12:00:00+07:00`).getTime() / 1000);
}

function facebookTimesOf(page) {
  const times = [];
  for (const day of Object.keys(page.postsByDay || {})) {
    for (const post of page.postsByDay[day] || []) {
      const t = Number(post.scheduledPublishTime);
      if (Number.isFinite(t)) times.push(t);
    }
  }
  for (const t of page.recentPublishedUnix || []) {
    const n = Number(t);
    if (Number.isFinite(n)) times.push(n);
  }
  return times;
}

function sortSlots(slots) {
  return [...slots].sort((a, b) => {
    const [ah, am] = a.split(':').map(Number);
    const [bh, bm] = b.split(':').map(Number);
    return ah * 60 + am - (bh * 60 + bm);
  });
}

/**
 * Gộp bài manual (MBS) vào snapshot FB. Không mutate input.
 * - Khử trùng ±10 phút theo pageId + scheduledAt với bài FB (scheduled hoặc published).
 * - Không lọc theo cửa sổ 30 ngày; bài quá khứ không khớp FB vẫn được giữ.
 */
export function mergeManualIntoSnapshot(snapshot, manualItems) {
  const pages = (snapshot.pages || []).map((p) => ({
    ...p,
    postsByDay: Object.fromEntries(
      Object.entries(p.postsByDay || {}).map(([day, posts]) => [day, [...posts]])
    ),
  }));

  const byPageId = new Map(pages.map((p) => [String(p.pageId), p]));
  const manualByPage = new Map();
  for (const item of manualItems || []) {
    const pid = String(item.pageId);
    if (!manualByPage.has(pid)) manualByPage.set(pid, []);
    manualByPage.get(pid).push(item);
  }

  for (const [pid, items] of manualByPage) {
    let page = byPageId.get(pid);
    if (!page) {
      const named = items.find((i) => i.pageName);
      page = emptyPageRow(pid, named?.pageName);
      pages.push(page);
      byPageId.set(pid, page);
    }

    const fbTimes = facebookTimesOf(page);
    let added = 0;

    for (const item of items) {
      const at = Number(item.scheduledAt);
      if (!Number.isFinite(at)) continue;
      if (fbTimes.some((t) => Math.abs(t - at) <= MANUAL_DEDUPE_WINDOW_SEC)) continue;

      const day = vnYmd(new Date(at * 1000));
      if (!page.postsByDay[day]) page.postsByDay[day] = [];
      page.postsByDay[day].push({
        id: String(item.key),
        time: formatTimeVN(at),
        scheduledPublishTime: at,
        messagePreview: messagePreview(item.caption),
        permalink: null,
        source: 'mbs',
      });
      added++;
    }

    if (!added) continue;

    const times = new Set();
    for (const day of Object.keys(page.postsByDay)) {
      page.postsByDay[day].sort((a, b) => a.scheduledPublishTime - b.scheduledPublishTime);
      for (const post of page.postsByDay[day]) times.add(post.time);
    }
    const dayKeys = Object.keys(page.postsByDay).sort();
    page.scheduledCount = (page.scheduledCount || 0) + added;
    page.lastScheduledDay = dayKeys.length ? dayKeys[dayKeys.length - 1] : null;
    page.lastScheduledDayLabel = page.lastScheduledDay
      ? formatDateVN(ymdToNoonUnix(page.lastScheduledDay))
      : null;
    page.slots = sortSlots([...times]);
    // Có bài manual (kể cả quá khứ) → page đã từng đăng.
    const lastDay = dayKeys[dayKeys.length - 1];
    if (lastDay && (!page.lastPostDay || lastDay > page.lastPostDay)) page.lastPostDay = lastDay;
  }

  for (const p of pages) delete p.recentPublishedUnix;
  pages.sort(comparePagesByScheduleUrgency);

  return { ...snapshot, pageCount: pages.length, pages };
}
