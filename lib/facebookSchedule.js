import axios from 'axios';
import { GRAPH_VERSION, PAGE_SCAN_CONCURRENCY } from './config.js';
import { getPages } from './facebook.js';
import {
  scheduleWindowBounds,
  vnYmd,
  formatTimeVN,
  formatDateVN,
} from './scheduleTime.js';

const FIELDS = 'id,message,scheduled_publish_time,permalink_url';

async function fetchScheduledPostsForPage(page) {
  const posts = [];
  let url = `https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/scheduled_posts`;
  let params = {
    fields: FIELDS,
    limit: 100,
    access_token: page.access_token,
  };

  for (let guard = 0; guard < 50; guard++) {
    const res = await axios.get(url, { params, timeout: 30_000 });
    const batch = res.data?.data || [];
    posts.push(...batch);
    const next = res.data?.paging?.next;
    if (!next) break;
    url = next;
    params = {};
  }

  return posts;
}

function messagePreview(message) {
  const line = (message || '').trim().split('\n')[0] || '';
  if (line.length <= 120) return line;
  return `${line.slice(0, 117)}…`;
}

function buildPageSchedule(page, rawPosts, window) {
  const inWindow = rawPosts.filter((p) => {
    const t = Number(p.scheduled_publish_time);
    return Number.isFinite(t) && t >= window.startUnix && t <= window.endUnix;
  });

  inWindow.sort((a, b) => a.scheduled_publish_time - b.scheduled_publish_time);

  const postsByDay = {};
  const timeSet = new Set();

  for (const p of inWindow) {
    const unix = Number(p.scheduled_publish_time);
    const day = vnYmd(new Date(unix * 1000));
    const time = formatTimeVN(unix);
    timeSet.add(time);

    if (!postsByDay[day]) postsByDay[day] = [];
    postsByDay[day].push({
      id: String(p.id),
      time,
      scheduledPublishTime: unix,
      messagePreview: messagePreview(p.message),
      permalink: p.permalink_url || null,
    });
  }

  const dayKeys = Object.keys(postsByDay).sort();
  const lastScheduledDay = dayKeys.length ? dayKeys[dayKeys.length - 1] : null;

  const slots = [...timeSet].sort((a, b) => {
    const [ah, am] = a.split(':').map(Number);
    const [bh, bm] = b.split(':').map(Number);
    return ah * 60 + am - (bh * 60 + bm);
  });

  return {
    pageId: String(page.id),
    pageName: page.name,
    error: null,
    scheduledCount: inWindow.length,
    lastScheduledDay,
    lastScheduledDayLabel: lastScheduledDay
      ? formatDateVN(ymdToNoonUnix(lastScheduledDay))
      : null,
    slots,
    postsByDay,
  };
}

function ymdToNoonUnix(ymd) {
  return Math.floor(new Date(`${ymd}T12:00:00+07:00`).getTime() / 1000);
}

async function pmap(items, concurrency, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const chunk = items.slice(i, i + concurrency);
    const settled = await Promise.allSettled(chunk.map(fn));
    for (const s of settled) {
      if (s.status === 'fulfilled' && s.value !== undefined) out.push(s.value);
    }
  }
  return out;
}

/** 0 = empty schedule (urgent), 1 = has lastScheduledDay, 2 = error */
function pageUrgencyRank(p) {
  if (p.error) return 2;
  if (!p.lastScheduledDay || !(p.scheduledCount > 0)) return 0;
  return 1;
}

/** Sort: hết lịch sớm nhất trước; page lỗi sau cùng; hòa theo tên. */
export function comparePagesByScheduleUrgency(a, b) {
  const ra = pageUrgencyRank(a);
  const rb = pageUrgencyRank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 1) {
    const dayCmp = String(a.lastScheduledDay).localeCompare(String(b.lastScheduledDay));
    if (dayCmp !== 0) return dayCmp;
  }
  return (a.pageName || '').localeCompare(b.pageName || '', 'vi');
}

export async function buildScheduleSnapshot() {
  const window = scheduleWindowBounds();
  const pages = await getPages();

  const pageRows = await pmap(pages, PAGE_SCAN_CONCURRENCY, async (page) => {
    try {
      const raw = await fetchScheduledPostsForPage(page);
      return buildPageSchedule(page, raw, window);
    } catch (err) {
      const msg = err.response?.data?.error?.message || err.message;
      console.warn(`[Schedule] ${page.name}:`, msg);
      return {
        pageId: String(page.id),
        pageName: page.name,
        error: msg,
        scheduledCount: 0,
        lastScheduledDay: null,
        lastScheduledDayLabel: null,
        slots: [],
        postsByDay: {},
      };
    }
  });

  pageRows.sort(comparePagesByScheduleUrgency);

  return {
    syncedAt: new Date().toISOString(),
    timezone: 'Asia/Ho_Chi_Minh',
    windowStart: window.startYmd,
    windowEnd: window.endYmd,
    pageCount: pageRows.length,
    pages: pageRows,
  };
}