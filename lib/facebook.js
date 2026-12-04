import axios from 'axios';
import {
  GRAPH_VERSION,
  FB_LONG_USER_TOKEN,
  FB_BATCH_CHUNK_DELAY_MS,
} from './config.js';
import { sanitizeTelegramText } from './format.js';
import { getRedis } from './redis.js';

const PAGES_CACHE_KEY = 'notifier:pages';
const PAGES_TTL_SEC = 600;

const REPORT_METRIC_FIELDS =
  'insights.metric(post_media_view),reactions.summary(total_count),comments.summary(true),shares';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isAppRateLimit(err) {
  const e = err?.response?.data?.error;
  if (e) {
    if (e.code === 4 || e.error_subcode === 2446079) return true;
    if (/request limit reached/i.test(e.message || '')) return true;
  }
  return /request limit reached/i.test(err?.message || '');
}

async function withFbRateLimitRetry(fn, { attempts = 4, delays = [2500, 8000, 20000, 45000] } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isAppRateLimit(err) || i >= attempts - 1) throw err;
      const wait = delays[i] ?? 45_000;
      console.warn(
        `[FB] rate limit, retry in ${wait}ms:`,
        err.response?.data?.error?.message || err.message
      );
      await sleep(wait);
    }
  }
  throw lastErr;
}

async function runGraphBatch(batch, pageAccessToken) {
  return withFbRateLimitRetry(async () => {
    const res = await axios.post(`https://graph.facebook.com/${GRAPH_VERSION}/`, null, {
      params: {
        batch: JSON.stringify(batch),
        access_token: pageAccessToken,
      },
      timeout: 60_000,
    });
    return res.data;
  });
}

/** force=true: bỏ qua cache Redis (để lấy tên page mới đổi). */
export async function getPages({ force = false } = {}) {
  const redis = await getRedis();
  if (redis && !force) {
    const cached = await redis.get(PAGES_CACHE_KEY);
    if (cached?.length) return cached;
  }

  const res = await withFbRateLimitRetry(() =>
    axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/me/accounts`, {
      params: {
        fields: 'id,name,access_token',
        limit: 100,
        access_token: FB_LONG_USER_TOKEN,
      },
    })
  );
  const pages = res.data.data || [];

  if (redis && pages.length) {
    await redis.set(PAGES_CACHE_KEY, pages, { ex: PAGES_TTL_SEC });
  }

  return pages;
}

export function pageMap(pages) {
  return new Map(pages.map((p) => [String(p.id), p]));
}

/** Tên người nhắn Page (PSID) — cần Page access token, quyền pages_messaging. */
export async function getMessengerUserDisplayName(psid, pageAccessToken) {
  if (!psid || !pageAccessToken) return null;
  try {
    const res = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/${psid}`, {
      params: {
        fields: 'first_name,last_name,name',
        access_token: pageAccessToken,
      },
      timeout: 8000,
    });
    const { first_name, last_name, name } = res.data || {};
    const full = (name || '').trim();
    if (full) return full;
    const parts = [first_name, last_name].map((s) => (s || '').trim()).filter(Boolean);
    return parts.length ? parts.join(' ') : null;
  } catch (err) {
    console.warn(
      `[FB] messenger profile ${psid}:`,
      err.response?.data?.error?.message || err.message
    );
    return null;
  }
}

export async function getRecentPosts(page, limit) {
  const res = await withFbRateLimitRetry(() =>
    axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/posts`, {
      params: {
        fields: 'id,message,permalink_url,created_time',
        limit,
        access_token: page.access_token,
      },
    })
  );
  return res.data.data || [];
}

function parseGraphTime(iso) {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/** Unix giây thời điểm bài lên sóng (created_time hoặc scheduled_publish_time). */
function publishUnixOfItem(item) {
  const created = item?.created_time ? Math.floor(Date.parse(item.created_time) / 1000) : NaN;
  const sched = Number(item?.scheduled_publish_time);
  return Math.max(
    Number.isFinite(created) ? created : 0,
    Number.isFinite(sched) && sched > 0 ? sched : 0
  );
}

function rowFromPostItem(item, pubUnix) {
  return {
    id: String(item.id),
    title: sanitizeTelegramText((item.message || '').trim().split('\n')[0] || ''),
    permalink_url: item.permalink_url,
    publishedUnix: pubUnix,
    source: 'post',
  };
}

function rowFromReelItem(item, pubUnix) {
  return {
    id: String(item.post_id || item.id),
    title: sanitizeTelegramText(
      (item.title || item.description || '').trim().split('\n')[0] || ''
    ),
    permalink_url: item.permalink_url,
    publishedUnix: pubUnix,
    source: 'reel',
  };
}

/**
 * Bài đã đăng trong [startUnix, endUnix] (giây, inclusive) — gộp published_posts, posts, video_reels.
 */
export async function fetchPostsPublishedInUnixWindow(page, startUnix, endUnix) {
  const inWindow = [];
  const postEdges = [
    ['published_posts', 'id,message,permalink_url,created_time,scheduled_publish_time'],
  ];

  for (const [edge, fields] of postEdges) {
    let url = `https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/${edge}`;
    let params = {
      fields,
      since: startUnix,
      until: endUnix,
      limit: 100,
      access_token: page.access_token,
    };

    try {
      for (let guard = 0; guard < 8; guard++) {
        const res = await axios.get(url, { params, timeout: 30_000 });
        for (const item of res.data?.data || []) {
          const pubUnix = publishUnixOfItem(item);
          if (pubUnix >= startUnix && pubUnix <= endUnix) {
            inWindow.push(rowFromPostItem(item, pubUnix));
          }
        }
        const next = res.data?.paging?.next;
        if (!next) break;
        url = next;
        params = {};
      }
    } catch (err) {
      const msg = err.response?.data?.error?.message || err.message;
      console.warn(`[FB] ${edge} (${page.name}): ${msg}`);
    }
  }

  try {
    let url = `https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/video_reels`;
    let params = {
      fields: 'id,title,description,permalink_url,post_id,created_time',
      since: startUnix,
      until: endUnix,
      limit: 100,
      access_token: page.access_token,
    };

    for (let guard = 0; guard < 8; guard++) {
      const res = await axios.get(url, { params, timeout: 30_000 });
      for (const item of res.data?.data || []) {
        const pubUnix = publishUnixOfItem(item);
        if (pubUnix >= startUnix && pubUnix <= endUnix) {
          inWindow.push(rowFromReelItem(item, pubUnix));
        }
      }
      const next = res.data?.paging?.next;
      if (!next) break;
      url = next;
      params = {};
    }
  } catch (err) {
    const msg = err.response?.data?.error?.message || err.message;
    console.warn(`[FB] video_reels (${page.name}): ${msg}`);
  }

  if (!inWindow.length) return [];

  const byId = new Map();
  for (const row of inWindow) {
    const prev = byId.get(row.id);
    if (!prev) {
      byId.set(row.id, row);
      continue;
    }
    const prefer =
      row.source === 'reel' && row.title
        ? row
        : prev.source === 'reel' && prev.title
          ? prev
          : row.publishedUnix >= prev.publishedUnix
            ? { ...row, title: row.title || prev.title }
            : { ...prev, title: prev.title || row.title };
    byId.set(row.id, prefer);
  }

  return [...byId.values()].sort((a, b) => b.publishedUnix - a.publishedUnix);
}

function postRowsFromReels(raw) {
  return raw.map((r) => ({
    id: String(r.post_id || r.id),
    title: (r.title || r.description || '').trim(),
    permalink_url: r.permalink_url,
    created_time: parseGraphTime(r.created_time),
    source: 'reel',
  }));
}

function postRowsFromPosts(raw) {
  return raw.map((p) => ({
    id: String(p.id),
    title: (p.message || '').trim().split('\n')[0] || '',
    permalink_url: p.permalink_url,
    created_time: parseGraphTime(p.created_time),
    source: 'post',
  }));
}

/** Reels + posts gần đây (dedupe theo post id, sort mới nhất, lấy limit). */
export async function getRecentReels(page, limit) {
  const fetchLimit = Math.max(limit, 10);
  let reelRows = [];

  try {
    const res = await withFbRateLimitRetry(() =>
      axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/video_reels`, {
        params: {
          fields: 'id,title,description,permalink_url,post_id,created_time',
          limit: fetchLimit,
          access_token: page.access_token,
        },
      })
    );
    reelRows = postRowsFromReels(res.data.data || []);
  } catch (err) {
    const msg = err.response?.data?.error?.message || err.message;
    console.warn(`[FB] video_reels (${page.name}): ${msg}`);
  }

  let postRows = [];
  try {
    const posts = await getRecentPosts(page, fetchLimit);
    postRows = postRowsFromPosts(posts);
  } catch (err) {
    const msg = err.response?.data?.error?.message || err.message;
    console.warn(`[FB] posts (${page.name}): ${msg}`);
  }

  const combined = [...reelRows, ...postRows];
  if (!combined.length) return [];

  const byId = new Map();
  for (const row of combined) {
    const prev = byId.get(row.id);
    if (!prev) {
      byId.set(row.id, row);
      continue;
    }
    const prefer =
      row.source === 'reel' && row.title
        ? row
        : prev.source === 'reel' && prev.title
          ? prev
          : row.created_time >= prev.created_time
            ? { ...row, title: row.title || prev.title }
            : { ...prev, title: prev.title || row.title };
    byId.set(row.id, prefer);
  }

  return [...byId.values()]
    .sort((a, b) => b.created_time - a.created_time)
    .slice(0, limit);
}

function readSummaryCount(body, field) {
  const n = body?.[field]?.summary?.total_count;
  return typeof n === 'number' ? n : 0;
}

/** View + like/comment/share trong một batch / post (giảm ~50% call cho /report). */
export async function getPostReportMetricsMap(postIds, pageAccessToken) {
  const views = {};
  const viewErrors = {};
  const engagement = {};
  if (!postIds.length) return { views, viewErrors, engagement, rateLimited: false };

  let rateLimited = false;

  for (let offset = 0; offset < postIds.length; offset += 50) {
    if (offset > 0) await sleep(FB_BATCH_CHUNK_DELAY_MS);
    const chunk = postIds.slice(offset, offset + 50);
    const batch = chunk.map((id) => ({
      method: 'GET',
      relative_url: `${id}?fields=${REPORT_METRIC_FIELDS}`,
    }));

    let batchRows;
    try {
      batchRows = await runGraphBatch(batch, pageAccessToken);
    } catch (err) {
      const msg = err.response?.data?.error?.message || err.message;
      console.warn('[FB] report metrics batch:', msg);
      for (const id of chunk) {
        views[id] = 0;
        viewErrors[id] = msg;
        engagement[id] = { likes: 0, comments: 0, shares: 0 };
      }
      if (isAppRateLimit(err)) {
        rateLimited = true;
        return { views, viewErrors, engagement, rateLimited };
      }
      continue;
    }

    for (let i = 0; i < chunk.length; i++) {
      const id = chunk[i];
      let body = {};
      try {
        body = JSON.parse(batchRows[i]?.body || '{}');
      } catch {
        viewErrors[id] = 'Không parse được metrics';
        views[id] = 0;
        engagement[id] = { likes: 0, comments: 0, shares: 0 };
        continue;
      }
      if (body.error?.message) {
        viewErrors[id] = body.error.message;
        views[id] = 0;
        engagement[id] = { likes: 0, comments: 0, shares: 0 };
        if (isAppRateLimit({ response: { data: { error: body.error } } })) {
          rateLimited = true;
          return { views, viewErrors, engagement, rateLimited };
        }
        continue;
      }
      const val = body.insights?.data?.[0]?.values?.[0]?.value;
      views[id] = typeof val === 'number' ? val : 0;
      if (views[id] === 0 && !body.insights?.data?.length) {
        viewErrors[id] = 'Insights không có dữ liệu';
      }
      const shares = body.shares?.count;
      engagement[id] = {
        likes: readSummaryCount(body, 'reactions'),
        comments: readSummaryCount(body, 'comments'),
        shares: typeof shares === 'number' ? shares : 0,
      };
    }
  }

  return { views, viewErrors, engagement, rateLimited };
}

/** Reaction (like) / comment / share theo post id (batch ≤50). */
export async function getPostEngagementMap(postIds, pageAccessToken) {
  const map = {};
  if (!postIds.length) return map;

  // v26+: Post không còn field `likes`; dùng reactions.summary(total_count).
  const engagementFields = 'reactions.summary(total_count),comments.summary(true),shares';

  for (let offset = 0; offset < postIds.length; offset += 50) {
    if (offset > 0) await sleep(FB_BATCH_CHUNK_DELAY_MS);
    const chunk = postIds.slice(offset, offset + 50);
    const batch = chunk.map((id) => ({
      method: 'GET',
      relative_url: `${id}?fields=${engagementFields}`,
    }));

    let batchRows;
    try {
      batchRows = await runGraphBatch(batch, pageAccessToken);
    } catch (err) {
      const msg = err.response?.data?.error?.message || err.message;
      console.warn('[FB] engagement batch:', msg);
      continue;
    }

    for (let i = 0; i < chunk.length; i++) {
      let body = {};
      try {
        body = JSON.parse(batchRows[i]?.body || '{}');
      } catch {
        /* ignore */
      }
      if (body.error?.message) {
        console.warn(`[FB] engagement ${chunk[i]}:`, body.error.message);
        map[chunk[i]] = { likes: 0, comments: 0, shares: 0 };
        continue;
      }
      const shares = body.shares?.count;
      map[chunk[i]] = {
        likes: readSummaryCount(body, 'reactions'),
        comments: readSummaryCount(body, 'comments'),
        shares: typeof shares === 'number' ? shares : 0,
      };
    }
  }

  return map;
}

/** Một request batch cho nhiều bài (tối đa 50 sub-request / lần). */
export async function getPostViewsMap(postIds, pageAccessToken) {
  const views = {};
  const viewErrors = {};
  if (!postIds.length) return { views, viewErrors };

  for (let offset = 0; offset < postIds.length; offset += 50) {
    if (offset > 0) await sleep(FB_BATCH_CHUNK_DELAY_MS);
    const chunk = postIds.slice(offset, offset + 50);
    const batch = chunk.map((id) => ({
      method: 'GET',
      relative_url: `${id}/insights?metric=post_media_view`,
    }));

    let batchRows;
    try {
      batchRows = await runGraphBatch(batch, pageAccessToken);
    } catch (err) {
      const msg = err.response?.data?.error?.message || err.message;
      console.warn('[FB] views batch:', msg);
      for (const id of chunk) {
        viewErrors[id] = msg;
        views[id] = 0;
      }
      continue;
    }

    for (let i = 0; i < chunk.length; i++) {
      const id = chunk[i];
      let body = {};
      try {
        body = JSON.parse(batchRows[i]?.body || '{}');
      } catch {
        viewErrors[id] = 'Không parse được insights';
        views[id] = 0;
        continue;
      }
      const batchErr = body.error?.message;
      if (batchErr) {
        viewErrors[id] = batchErr;
        views[id] = 0;
        continue;
      }
      const val = body.data?.[0]?.values?.[0]?.value;
      views[id] = typeof val === 'number' ? val : 0;
      if (views[id] === 0 && !body.data?.length) {
        viewErrors[id] = 'Insights không có dữ liệu';
      }
    }
  }

  return { views, viewErrors };
}