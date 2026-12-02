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
const VIDEO_FIELDS = 'id,title,description,published,created_time,permalink_url,status,post_id';
const VIDEO_LOOKBACK_MS = 60 * 24 * 60 * 60 * 1000;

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

/**
 * Reels/video lên lịch qua Meta Business Suite thường không xuất hiện trong
 * /{page}/scheduled_posts mà nằm trong /{page}/videos với published=false.
 */
async function fetchUnpublishedVideosForPage(page) {
  const unpublished = [];
  const cutoffMs = Date.now() - VIDEO_LOOKBACK_MS;
  let url = `https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/videos`;
  let params = {
    fields: VIDEO_FIELDS,
    limit: 100,
    access_token: page.access_token,
  };

  for (let guard = 0; guard < 5; guard++) {
    const res = await axios.get(url, { params, timeout: 30_000 });
    const batch = res.data?.data || [];
    if (!batch.length) break;

    let oldestMs = Infinity;
    for (const v of batch) {
      const createdMs = v.created_time ? Date.parse(v.created_time) : NaN;
      if (Number.isFinite(createdMs) && createdMs < oldestMs) oldestMs = createdMs;
      if (v.published !== false) continue;
      if (v.status?.video_status === 'error') continue;
      if (v.status?.uploading_phase?.status === 'error') continue;
      unpublished.push(v);
    }

    if (oldestMs < cutoffMs) break;
    const next = res.data?.paging?.next;
    if (!next) break;
    url = next;
    params = {};
  }

  return unpublished;
}

function normalizePermalink(permalink) {
  if (!permalink) return null;
  if (permalink.startsWith('http://') || permalink.startsWith('https://')) {
    return permalink;
  }
  return `https://www.facebook.com${permalink.startsWith('/') ? '' : '/'}${permalink}`;
}

function extractVideoIdFromPermalink(permalink) {
  if (!permalink || typeof permalink !== 'string') return null;
  const m = permalink.match(/\/(?:reel|videos)\/(\d+)/);
  return m ? m[1] : null;
}

function messagePreview(message) {
  const line = (message || '').trim().split('\n')[0] || '';
  if (line.length <= 120) return line;
  return `${line.slice(0, 117)}…`;
}

function buildPageSchedule(page, rawPosts, rawUnpubVideos, window) {
  const knownPostIds = new Set();
  const knownVideoIds = new Set();

  for (const p of rawPosts) {
    if (p.id) {
      const idStr = String(p.id);
      knownPostIds.add(idStr);
      const suffix = idStr.includes('_') ? idStr.split('_').pop() : null;
      if (suffix) knownPostIds.add(suffix);
    }
    const vid = extractVideoIdFromPermalink(p.permalink_url);
    if (vid) knownVideoIds.add(vid);
  }

  const combinedDated = [...rawPosts];
  const pendingVideos = [];

  for (const v of rawUnpubVideos) {
    const vid = String(v.id);
    const postId = v.post_id ? String(v.post_id) : null;
    if (knownVideoIds.has(vid)) continue;
    if (postId && (knownPostIds.has(postId) || knownPostIds.has(`${page.id}_${postId}`))) {
      continue;
    }

    const phase = v.status?.publishing_phase;
    const publishTimeMs = phase?.publish_time ? Date.parse(phase.publish_time) : NaN;
    if (phase?.publish_status === 'scheduled' && Number.isFinite(publishTimeMs)) {
      combinedDated.push({
        id: postId ? `${page.id}_${postId}` : vid,
        message: v.description || v.title || '',
        scheduled_publish_time: Math.floor(publishTimeMs / 1000),
        permalink_url: normalizePermalink(v.permalink_url),
      });
      continue;
    }

    pendingVideos.push({
      id: vid,
      createdTime: v.created_time || null,
      messagePreview: messagePreview(v.description || v.title || ''),
      permalink: normalizePermalink(v.permalink_url),
    });
  }

  pendingVideos.sort((a, b) => String(b.createdTime || '').localeCompare(String(a.createdTime || '')));

  const inWindow = combinedDated.filter((p) => {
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
      permalink: normalizePermalink(p.permalink_url),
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
    pendingVideoCount: pendingVideos.length,
    pendingVideos,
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

/** 0 = truly empty (urgent), 1 = has lastScheduledDay, 2 = only MBS pending videos, 3 = error */
function pageUrgencyRank(p) {
  if (p.error) return 3;
  if (p.lastScheduledDay && p.scheduledCount > 0) return 1;
  if (p.pendingVideoCount > 0) return 2;
  return 0;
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
      const [rawPosts, rawUnpubVideos] = await Promise.all([
        fetchScheduledPostsForPage(page),
        fetchUnpublishedVideosForPage(page).catch((err) => {
          const msg = err.response?.data?.error?.message || err.message;
          console.warn(`[Schedule videos] ${page.name}:`, msg);
          return [];
        }),
      ]);
      return buildPageSchedule(page, rawPosts, rawUnpubVideos, window);
    } catch (err) {
      const msg = err.response?.data?.error?.message || err.message;
      console.warn(`[Schedule] ${page.name}:`, msg);
      return {
        pageId: String(page.id),
        pageName: page.name,
        error: msg,
        scheduledCount: 0,
        pendingVideoCount: 0,
        pendingVideos: [],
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