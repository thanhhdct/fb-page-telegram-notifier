import axios from 'axios';
import { GRAPH_VERSION, PAGE_SCAN_CONCURRENCY } from './config.js';
import { getPages } from './facebook.js';
import {
  scheduleWindowBounds,
  vnYmd,
  formatTimeVN,
  formatDateVN,
} from './scheduleTime.js';

const FIELDS = 'id,message,scheduled_publish_time,created_time,permalink_url';
const PROMOTABLE_FIELDS = 'id,message,is_published,scheduled_publish_time,created_time,permalink_url';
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
 * Fallback 1: /{page}/promotable_posts?is_published=false
 * Đôi khi trả về scheduled_publish_time cho các bài không xuất hiện ở /scheduled_posts.
 */
async function fetchPromotableUnpublishedPostsForPage(page) {
  const posts = [];
  let url = `https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/promotable_posts`;
  let params = {
    is_published: false,
    fields: PROMOTABLE_FIELDS,
    limit: 100,
    access_token: page.access_token,
  };

  for (let guard = 0; guard < 20; guard++) {
    const res = await axios.get(url, { params, timeout: 30_000 });
    const batch = res.data?.data || [];
    for (const item of batch) {
      if (item.is_published === true) continue;
      if (item.scheduled_publish_time) posts.push(item);
    }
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
async function fetchUnpublishedVideosForPage(page, edge = 'videos', maxPages = 5) {
  const unpublished = [];
  const cutoffMs = Date.now() - VIDEO_LOOKBACK_MS;
  let url = `https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/${edge}`;
  let params = {
    fields: VIDEO_FIELDS,
    limit: 100,
    access_token: page.access_token,
  };

  for (let guard = 0; guard < maxPages; guard++) {
    const res = await axios.get(url, { params, timeout: 30_000 });
    const batch = res.data?.data || [];
    if (!batch.length) break;

    let oldestMs = Infinity;
    for (const v of batch) {
      const createdMs = v.created_time ? Date.parse(v.created_time) : NaN;
      if (Number.isFinite(createdMs) && createdMs < oldestMs) oldestMs = createdMs;
      const isScheduledReel = v.status?.publishing_phase?.publish_status === 'scheduled';
      if (v.published !== false && !isScheduledReel) continue;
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

const PUBLISHED_LOOKBACK_SEC = 14 * 24 * 60 * 60;

/**
 * Giờ đăng (unix giây) của các bài đã xuất bản gần đây — chỉ dùng để khử trùng
 * bài manual (MBS) đã lên sóng. Lỗi → [] (không ảnh hưởng đồng bộ chính).
 */
async function fetchRecentPublishedUnixForPage(page) {
  const times = [];
  let url = `https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/published_posts`;
  let params = {
    fields: 'created_time,scheduled_publish_time',
    since: Math.floor(Date.now() / 1000) - PUBLISHED_LOOKBACK_SEC,
    limit: 100,
    access_token: page.access_token,
  };

  for (let guard = 0; guard < 3; guard++) {
    const res = await axios.get(url, { params, timeout: 30_000 });
    for (const item of res.data?.data || []) {
      const created = item.created_time ? Math.floor(Date.parse(item.created_time) / 1000) : NaN;
      if (Number.isFinite(created)) times.push(created);
      const sched = Number(item.scheduled_publish_time);
      if (Number.isFinite(sched) && sched > 0) times.push(sched);
    }
    const next = res.data?.paging?.next;
    if (!next) break;
    url = next;
    params = {};
  }

  return times;
}

/**
 * Ngày (YYYY-MM-DD, giờ VN) của bài mới nhất từng đăng/lên lịch trên page — dùng để phân biệt
 * page "đã từng có lịch (hết lịch)" với page "chưa từng đăng gì". Lỗi → null.
 */
export async function fetchLastPostDayForPage(page) {
  const unix = await fetchLastPostUnixForPage(page);
  return unix > 0 ? vnYmd(new Date(unix * 1000)) : null;
}

/** Unix giây mới nhất của 1 item Graph (created_time / scheduled_publish_time). */
function latestUnixOfItem(item) {
  const created = item?.created_time ? Math.floor(Date.parse(item.created_time) / 1000) : NaN;
  const sched = Number(item?.scheduled_publish_time);
  return Math.max(Number.isFinite(created) ? created : 0, Number.isFinite(sched) ? sched : 0);
}

/**
 * Unix giây của bài mới nhất từng đăng trên page. Một edge có thể rỗng/lỗi với page chỉ đăng
 * video/reels hoặc đăng qua app khác, nên thử nhiều edge và lấy mốc mới nhất. 0 = không tìm thấy.
 */
async function fetchLastPostUnixForPage(page) {
  const edges = [
    ['published_posts', 'created_time,scheduled_publish_time'],
    ['posts', 'created_time,scheduled_publish_time'],
    ['feed', 'created_time'],
    ['videos', 'created_time'],
    ['video_reels', 'created_time'],
  ];
  const results = await Promise.allSettled(
    edges.map(([edge, fields]) =>
      axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/${edge}`, {
        params: { fields, limit: 1, access_token: page.access_token },
        timeout: 30_000,
      })
    )
  );
  let best = 0;
  let okCount = 0;
  let firstErr = null;
  for (const r of results) {
    if (r.status === 'fulfilled') {
      okCount++;
      best = Math.max(best, latestUnixOfItem((r.value.data?.data || [])[0]));
    } else if (!firstErr) {
      firstErr = r.reason;
    }
  }
  if (!best && !okCount && firstErr) throw firstErr;
  return best;
}

function fullPostIdFor(pageId, rawPostId) {
  if (!rawPostId) return null;
  const s = String(rawPostId);
  return s.includes('_') ? s : `${pageId}_${s}`;
}

/**
 * Fallback 2: Gọi trực tiếp GET /{page_id}_{post_id}?fields=...,scheduled_publish_time
 * theo batch (tối đa 50/request) cho các video chưa xuất bản có post_id.
 */
async function fetchPostScheduleDetailsForVideos(page, videos) {
  const map = new Map();
  const postIds = [];
  const seen = new Set();

  for (const v of videos) {
    const pid = fullPostIdFor(page.id, v.post_id);
    if (pid && !seen.has(pid)) {
      seen.add(pid);
      postIds.push(pid);
    }
  }
  if (!postIds.length) return map;

  for (let offset = 0; offset < postIds.length; offset += 50) {
    const chunk = postIds.slice(offset, offset + 50);
    const batch = chunk.map((id) => ({
      method: 'GET',
      relative_url: `${id}?fields=${PROMOTABLE_FIELDS}`,
    }));

    const res = await axios.post(`https://graph.facebook.com/${GRAPH_VERSION}/`, null, {
      params: {
        batch: JSON.stringify(batch),
        access_token: page.access_token,
      },
      timeout: 30_000,
    });

    const items = Array.isArray(res.data) ? res.data : [];
    for (let i = 0; i < chunk.length; i++) {
      if (items[i]?.code !== 200) continue;
      try {
        const body = JSON.parse(items[i].body || '{}');
        if (body.scheduled_publish_time && body.is_published !== true) {
          map.set(chunk[i], body);
        }
      } catch {
        /* ignore malformed batch item */
      }
    }
  }

  return map;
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

export function messagePreview(message) {
  const line = (message || '').trim().split('\n')[0] || '';
  if (line.length <= 120) return line;
  return `${line.slice(0, 117)}…`;
}

function registerPostIds(post, knownPostIds, knownVideoIds) {
  if (post.id) {
    const idStr = String(post.id);
    knownPostIds.add(idStr);
    const suffix = idStr.includes('_') ? idStr.split('_').pop() : null;
    if (suffix) knownPostIds.add(suffix);
  }
  const vid = extractVideoIdFromPermalink(post.permalink_url);
  if (vid) knownVideoIds.add(vid);
}

function isPostAlreadyKnown(post, knownPostIds, knownVideoIds) {
  if (post.id) {
    const idStr = String(post.id);
    if (knownPostIds.has(idStr)) return true;
    const suffix = idStr.includes('_') ? idStr.split('_').pop() : null;
    if (suffix && knownPostIds.has(suffix)) return true;
  }
  const vid = extractVideoIdFromPermalink(post.permalink_url);
  if (vid && knownVideoIds.has(vid)) return true;
  return false;
}

function dedupeVideos(videoLists) {
  const byId = new Map();
  for (const list of videoLists) {
    for (const v of list) {
      const vid = String(v.id);
      const prev = byId.get(vid);
      if (!prev || (!prev.post_id && v.post_id)) {
        byId.set(vid, v);
      }
    }
  }
  return [...byId.values()];
}

function buildPageSchedule(page, rawPosts, rawPromotablePosts, rawUnpubVideos, videoPostDetails, window) {
  const knownPostIds = new Set();
  const knownVideoIds = new Set();
  const combinedDated = [];

  for (const p of [...rawPosts, ...rawPromotablePosts]) {
    if (isPostAlreadyKnown(p, knownPostIds, knownVideoIds)) continue;
    registerPostIds(p, knownPostIds, knownVideoIds);
    combinedDated.push(p);
  }

  for (const v of rawUnpubVideos) {
    const vid = String(v.id);
    const postId = v.post_id ? String(v.post_id) : null;
    const fullPid = fullPostIdFor(page.id, postId);
    if (knownVideoIds.has(vid)) continue;
    if (postId && (knownPostIds.has(postId) || (fullPid && knownPostIds.has(fullPid)))) {
      continue;
    }

    const phase = v.status?.publishing_phase;
    const publishTimeMs = phase?.publish_time ? Date.parse(phase.publish_time) : NaN;
    if (phase?.publish_status === 'scheduled' && Number.isFinite(publishTimeMs)) {
      const entry = {
        id: fullPid || vid,
        message: v.description || v.title || '',
        scheduled_publish_time: Math.floor(publishTimeMs / 1000),
        permalink_url: normalizePermalink(v.permalink_url),
      };
      registerPostIds(entry, knownPostIds, knownVideoIds);
      knownVideoIds.add(vid);
      combinedDated.push(entry);
      continue;
    }

    const detail = fullPid ? videoPostDetails.get(fullPid) : null;
    if (detail?.scheduled_publish_time) {
      const entry = {
        id: String(detail.id || fullPid || vid),
        message: detail.message || v.description || v.title || '',
        scheduled_publish_time: Number(detail.scheduled_publish_time),
        permalink_url: normalizePermalink(detail.permalink_url || v.permalink_url),
      };
      registerPostIds(entry, knownPostIds, knownVideoIds);
      knownVideoIds.add(vid);
      combinedDated.push(entry);
      continue;
    }

    // Video chưa rõ giờ lên lịch (MBS): bỏ qua, không lưu.
  }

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

/** 0 = hết lịch nhưng từng đăng, 1 = chưa từng đăng gì, 2 = còn lịch, 3 = error */
function pageUrgencyRank(p) {
  if (p.error) return 3;
  if (p.lastScheduledDay && p.scheduledCount > 0) return 2;
  return p.lastPostDay ? 0 : 1;
}

/** Sort: hết lịch sớm nhất trước; page lỗi sau cùng; hòa theo tên. */
export function comparePagesByScheduleUrgency(a, b) {
  const ra = pageUrgencyRank(a);
  const rb = pageUrgencyRank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 2) {
    const dayCmp = String(a.lastScheduledDay).localeCompare(String(b.lastScheduledDay));
    if (dayCmp !== 0) return dayCmp;
  }
  return (a.pageName || '').localeCompare(b.pageName || '', 'vi');
}

export async function buildScheduleSnapshot() {
  const window = scheduleWindowBounds();
  const pages = await getPages();

  const pageRows = await pmap(pages, PAGE_SCAN_CONCURRENCY, (page) => buildPageRow(page, window));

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

/** Quét 1 page thành 1 dòng lịch (lỗi được gói vào row.error). */
export async function buildPageRow(page, window = scheduleWindowBounds()) {
  {
    try {
      const [rawPosts, recentPublishedUnix, rawPromotablePosts, rawUnpubVideos, rawUnpubReels, lastPostDay] =
        await Promise.all([
        fetchScheduledPostsForPage(page),
        fetchRecentPublishedUnixForPage(page).catch((err) => {
          const msg = err.response?.data?.error?.message || err.message;
          console.warn(`[Schedule published] ${page.name}:`, msg);
          return [];
        }),
        fetchPromotableUnpublishedPostsForPage(page).catch((err) => {
          const msg = err.response?.data?.error?.message || err.message;
          console.warn(`[Schedule promotable] ${page.name}:`, msg);
          return [];
        }),
        fetchUnpublishedVideosForPage(page, 'videos', 5).catch((err) => {
          const msg = err.response?.data?.error?.message || err.message;
          console.warn(`[Schedule videos] ${page.name}:`, msg);
          return [];
        }),
        fetchUnpublishedVideosForPage(page, 'video_reels', 3).catch((err) => {
          const msg = err.response?.data?.error?.message || err.message;
          console.warn(`[Schedule video_reels] ${page.name}:`, msg);
          return [];
        }),
        fetchLastPostDayForPage(page).catch((err) => {
          const msg = err.response?.data?.error?.message || err.message;
          console.warn(`[Schedule last-post] ${page.name}:`, msg);
          return null;
        }),
      ]);

      const mergedVideos = dedupeVideos([rawUnpubVideos, rawUnpubReels]);
      const knownPostIds = new Set();
      const knownVideoIds = new Set();
      for (const p of [...rawPosts, ...rawPromotablePosts]) {
        registerPostIds(p, knownPostIds, knownVideoIds);
      }
      const needPostLookup = mergedVideos.filter((v) => {
        const vid = String(v.id);
        const postId = v.post_id ? String(v.post_id) : null;
        const fullPid = fullPostIdFor(page.id, postId);
        if (!fullPid) return false;
        if (knownVideoIds.has(vid)) return false;
        if (knownPostIds.has(postId) || knownPostIds.has(fullPid)) return false;
        const phase = v.status?.publishing_phase;
        if (phase?.publish_status === 'scheduled' && phase?.publish_time) return false;
        return true;
      });

      const videoPostDetails = needPostLookup.length
        ? await fetchPostScheduleDetailsForVideos(page, needPostLookup).catch((err) => {
            const msg = err.response?.data?.error?.message || err.message;
            console.warn(`[Schedule post-details] ${page.name}:`, msg);
            return new Map();
          })
        : new Map();

      const row = buildPageSchedule(
        page,
        rawPosts,
        rawPromotablePosts,
        mergedVideos,
        videoPostDetails,
        window
      );
      // Chỉ dùng nội bộ để khử trùng bài manual; GET /api/schedule sẽ loại field này.
      row.recentPublishedUnix = recentPublishedUnix;
      // Ngày bài mới nhất từng đăng/lên lịch (kể cả bài cũ); null = page chưa từng đăng gì.
      const recentMax = Math.max(0, ...(recentPublishedUnix || []));
      const recentDay = recentMax > 0 ? vnYmd(new Date(recentMax * 1000)) : null;
      row.lastPostDay =
        [lastPostDay, recentDay, row.lastScheduledDay].filter(Boolean).sort().pop() || null;
      return row;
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
        lastPostDay: null,
        slots: [],
        postsByDay: {},
      };
    }
  }
}