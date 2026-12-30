import axios from 'axios';
import {
  GRAPH_VERSION,
  FB_LONG_USER_TOKEN,
  FB_BUSINESS_IDS,
  FB_BATCH_CHUNK_DELAY_MS,
} from './config.js';
import { sanitizeTelegramText } from './format.js';
import { getRedis } from './redis.js';

const PAGES_CACHE_KEY = 'notifier:pages';
const PAGES_TTL_SEC = 600;
const MESSENGER_NAME_CACHE_PREFIX = 'notifier:messenger-name';
const MESSENGER_NAME_TTL_SEC = 7 * 24 * 3600;

const REPORT_METRIC_FIELDS =
  'insights.metric(post_media_view,post_clicks),reactions.summary(total_count),comments.summary(true),shares';

function insightMetricValue(insights, metricName) {
  const data = insights?.data;
  if (!Array.isArray(data)) return undefined;
  const row = data.find((d) => d.name === metricName);
  const val = row?.values?.[0]?.value;
  return typeof val === 'number' ? val : undefined;
}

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

const PAGE_LIST_FIELDS = 'id,name,access_token';
const BUSINESS_PAGE_EDGES = ['owned_pages', 'client_pages'];

async function paginateGraphList(firstUrl, firstParams) {
  const rows = [];
  let url = firstUrl;
  let params = firstParams;

  for (let guard = 0; guard < 50; guard++) {
    let res;
    try {
      res = await withFbRateLimitRetry(() => axios.get(url, { params, timeout: 30_000 }));
    } catch (err) {
      const msg = err.response?.data?.error?.message || err.message;
      console.warn(`[FB] paginate ${url}:`, msg);
      break;
    }
    rows.push(...(res.data?.data || []));
    const next = res.data?.paging?.next;
    if (!next) break;
    url = next;
    params = {};
  }

  return rows;
}

function mergePageRow(into, row) {
  const id = String(row.id);
  const prev = into.get(id);
  if (!prev) {
    into.set(id, { id, name: row.name, access_token: row.access_token });
    return;
  }
  if (!prev.name && row.name) prev.name = row.name;
  if (!prev.access_token && row.access_token) prev.access_token = row.access_token;
}

async function fetchMeAccountPages() {
  if (!FB_LONG_USER_TOKEN) return [];
  return paginateGraphList(`https://graph.facebook.com/${GRAPH_VERSION}/me/accounts`, {
    fields: PAGE_LIST_FIELDS,
    limit: 100,
    access_token: FB_LONG_USER_TOKEN,
  });
}

async function listBusinessIds() {
  const ids = new Set(FB_BUSINESS_IDS.map(String));
  const fromMe = await paginateGraphList(
    `https://graph.facebook.com/${GRAPH_VERSION}/me/businesses`,
    {
      fields: 'id,name',
      limit: 100,
      access_token: FB_LONG_USER_TOKEN,
    }
  );
  for (const b of fromMe) {
    if (b?.id) ids.add(String(b.id));
  }
  return [...ids];
}

async function fetchBusinessManagerPages() {
  if (!FB_LONG_USER_TOKEN) return [];
  const businessIds = await listBusinessIds();
  if (!businessIds.length) return [];

  const rows = [];
  for (const businessId of businessIds) {
    for (const edge of BUSINESS_PAGE_EDGES) {
      const batch = await paginateGraphList(
        `https://graph.facebook.com/${GRAPH_VERSION}/${businessId}/${edge}`,
        {
          fields: PAGE_LIST_FIELDS,
          limit: 100,
          access_token: FB_LONG_USER_TOKEN,
        }
      );
      rows.push(...batch);
    }
  }
  return rows;
}

async function resolvePageAccessToken(page) {
  if (page.access_token) return page;
  try {
    const res = await withFbRateLimitRetry(() =>
      axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/${page.id}`, {
        params: {
          fields: 'name,access_token',
          access_token: FB_LONG_USER_TOKEN,
        },
        timeout: 15_000,
      })
    );
    const token = res.data?.access_token;
    if (!token) return null;
    return {
      id: String(page.id),
      name: page.name || res.data?.name,
      access_token: token,
    };
  } catch (err) {
    console.warn(
      `[FB] page token ${page.id}:`,
      err.response?.data?.error?.message || err.message
    );
    return null;
  }
}

/**
 * Gộp page từ /me/accounts (page cá nhân) và Business Manager (owned_pages + client_pages).
 * Page gắn Meta Business Suite thường chỉ xuất hiện khi token có quyền business_management.
 *
 * force=true: bỏ qua cache Redis (page mới / đổi tên).
 * cacheOnly=true: chỉ đọc Redis — không gọi Graph (webhook tin nhắn, tránh kẹt rate limit khi /check).
 */
export async function getPages({ force = false, cacheOnly = false } = {}) {
  const redis = await getRedis();
  if (redis && !force) {
    const cached = await redis.get(PAGES_CACHE_KEY);
    if (Array.isArray(cached) && cached.length) return cached;
    if (cacheOnly) return [];
  }
  if (cacheOnly) return [];

  const byId = new Map();
  for (const row of await fetchMeAccountPages()) {
    mergePageRow(byId, row);
  }
  for (const row of await fetchBusinessManagerPages()) {
    mergePageRow(byId, row);
  }

  const resolved = [];
  for (const stub of byId.values()) {
    const page = stub.access_token ? stub : await resolvePageAccessToken(stub);
    if (page?.access_token) resolved.push(page);
    else {
      console.warn(
        `[FB] bỏ qua page ${stub.id} (${stub.name || '?'}) — không lấy được access_token`
      );
    }
  }

  resolved.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'vi'));

  if (redis && resolved.length) {
    await redis.set(PAGES_CACHE_KEY, resolved, { ex: PAGES_TTL_SEC });
  }

  return resolved;
}

export function pageMap(pages) {
  return new Map(pages.map((p) => [String(p.id), p]));
}

function parseMessengerProfilePayload(data) {
  if (!data || typeof data !== 'object') return null;
  const { first_name, last_name, name } = data;
  const full = (name || '').trim();
  if (full) return full;
  const parts = [first_name, last_name].map((s) => (s || '').trim()).filter(Boolean);
  return parts.length ? parts.join(' ') : null;
}

function participantDisplayName(participant) {
  if (!participant) return null;
  const fromName = (participant.name || '').trim();
  if (fromName) return fromName;
  return parseMessengerProfilePayload(participant);
}

function logMessengerProfileError(psid, err, source) {
  const fbErr = err.response?.data?.error;
  const code = fbErr?.code;
  const subcode = fbErr?.error_subcode;
  const msg = fbErr?.message || err.message;
  console.warn(
    `[FB] messenger ${source} ${psid}:`,
    msg,
    code != null ? `(code ${code}${subcode != null ? ` sub ${subcode}` : ''})` : ''
  );
  if (code === 10 || code === 200 || /missing permissions|does not support this operation/i.test(msg)) {
    console.warn(
      '[FB] Live mode cần Advanced Access cho feature "Business Asset User Profile Access" ' +
        '(App Review → Permissions and Features) và Page Settings → Advanced Messaging → Info About People.'
    );
  }
}

/** Tên người nhắn Page (PSID) — Page token + pages_messaging + User Profile API (Advanced Access trên Live). */
export async function getMessengerUserDisplayName(psid, pageAccessToken, pageId) {
  if (!psid || !pageAccessToken) return null;

  const cacheKey =
    pageId != null ? `${MESSENGER_NAME_CACHE_PREFIX}:${pageId}:${psid}` : `${MESSENGER_NAME_CACHE_PREFIX}:${psid}`;
  const redis = await getRedis();
  if (redis) {
    try {
      const cached = await redis.get(cacheKey);
      if (typeof cached === 'string' && cached.trim()) return cached.trim();
    } catch (err) {
      console.warn('[FB] messenger name cache read:', err.message);
    }
  }

  let displayName = null;

  try {
    const res = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/${psid}`, {
      params: {
        fields: 'first_name,last_name,name',
        access_token: pageAccessToken,
      },
      timeout: 8000,
    });
    displayName = parseMessengerProfilePayload(res.data);
  } catch (err) {
    logMessengerProfileError(psid, err, 'profile');
  }

  if (!displayName && pageId) {
    try {
      const res = await axios.get(
        `https://graph.facebook.com/${GRAPH_VERSION}/${pageId}/conversations`,
        {
          params: {
            user_id: psid,
            platform: 'MESSENGER',
            fields: 'participants',
            access_token: pageAccessToken,
          },
          timeout: 8000,
        }
      );
      const thread = res.data?.data?.[0];
      const list = thread?.participants?.data ?? thread?.participants ?? [];
      const participants = Array.isArray(list) ? list : [];
      const match =
        participants.find((p) => String(p.id) === String(psid)) ||
        participants.find((p) => String(p.id) !== String(pageId));
      displayName = participantDisplayName(match);
    } catch (err) {
      logMessengerProfileError(psid, err, 'conversation');
    }
  }

  if (displayName && redis) {
    try {
      await redis.set(cacheKey, displayName, { ex: MESSENGER_NAME_TTL_SEC });
    } catch (err) {
      console.warn('[FB] messenger name cache write:', err.message);
    }
  }

  return displayName;
}

export async function getRecentPosts(page, limit) {
  const res = await withFbRateLimitRetry(() =>
    axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/posts`, {
      params: {
        fields: 'id,message,permalink_url,created_time,scheduled_publish_time',
        limit,
        access_token: page.access_token,
      },
    })
  );
  return res.data.data || [];
}

const POST_PUBLISH_FIELDS = 'created_time,scheduled_publish_time';
const REEL_LIST_FIELDS =
  'id,title,description,permalink_url,post_id,created_time,status{publishing_phase}';

async function getPostPublishMetaMap(postIds, pageAccessToken) {
  const map = new Map();
  const ids = [...new Set(postIds.filter(isGraphPostObjectId))];
  if (!ids.length) return map;

  for (let offset = 0; offset < ids.length; offset += 50) {
    if (offset > 0) await sleep(FB_BATCH_CHUNK_DELAY_MS);
    const chunk = ids.slice(offset, offset + 50);
    const batch = chunk.map((id) => ({
      method: 'GET',
      relative_url: `${id}?fields=${POST_PUBLISH_FIELDS}`,
    }));

    let batchRows;
    try {
      batchRows = await runGraphBatch(batch, pageAccessToken);
    } catch (err) {
      console.warn(
        '[FB] post publish meta batch:',
        err.response?.data?.error?.message || err.message
      );
      continue;
    }

    for (let i = 0; i < chunk.length; i++) {
      let body = {};
      try {
        body = JSON.parse(batchRows[i]?.body || '{}');
      } catch {
        continue;
      }
      if (body.error?.message) continue;
      map.set(chunk[i], body);
    }
  }

  return map;
}

/** Post id đầy đủ `{pageId}_{postId}` — reel `post_id` đôi khi chỉ có phần số. */
export function fullPostIdFor(pageId, rawPostId) {
  if (!rawPostId) return null;
  const s = String(rawPostId);
  return s.includes('_') ? s : `${pageId}_${s}`;
}

function graphPostId(pageId, rawId) {
  if (!rawId) return '';
  const s = String(rawId);
  return s.includes('_') ? s : fullPostIdFor(pageId, s) || s;
}

/** Id dạng post (có `_`) mới gọi được insights view/reaction. */
function isGraphPostObjectId(id) {
  return String(id).includes('_');
}

function pickPublishUnix(a, b) {
  if (a.source === 'post' && b.source !== 'post') return a.publishedUnix;
  if (b.source === 'post' && a.source !== 'post') return b.publishedUnix;
  return a.publishedUnix >= b.publishedUnix ? a.publishedUnix : b.publishedUnix;
}

function unitePostRows(a, b) {
  const newer = a.publishedUnix >= b.publishedUnix ? a : b;
  const older = newer === a ? b : a;
  const titled =
    (a.source === 'reel' && a.title ? a : null) ||
    (b.source === 'reel' && b.title ? b : null) ||
    newer;

  let id = titled.id;
  if (!isGraphPostObjectId(id)) {
    if (isGraphPostObjectId(a.id)) id = a.id;
    else if (isGraphPostObjectId(b.id)) id = b.id;
  }

  return {
    ...titled,
    id,
    title: titled.title || older.title,
    permalink_url: titled.permalink_url || older.permalink_url,
    publishedUnix: pickPublishUnix(a, b),
  };
}

function dedupePostRows(rows) {
  if (!rows.length) return [];

  const byId = new Map();
  for (const row of rows) {
    const prev = byId.get(row.id);
    byId.set(row.id, prev ? unitePostRows(prev, row) : row);
  }

  const byContent = new Map();
  const noKey = [];
  for (const row of byId.values()) {
    const title = (row.title || '').trim().toLowerCase();
    if (!title) {
      noKey.push(row);
      continue;
    }
    const minute = Math.floor(row.publishedUnix / 60);
    const key = `${title}\0${minute}`;
    const prev = byContent.get(key);
    byContent.set(key, prev ? unitePostRows(prev, row) : row);
  }

  return [...byContent.values(), ...noKey].sort((a, b) => b.publishedUnix - a.publishedUnix);
}

function itemCreatedUnixSec(item) {
  const raw = item?.created_time;
  if (raw == null || raw === '') return NaN;
  if (typeof raw === 'number') {
    return Math.floor(raw > 1e12 ? raw / 1000 : raw);
  }
  const t = Date.parse(raw);
  return Number.isFinite(t) ? Math.floor(t / 1000) : NaN;
}

/** Unix giây giờ lên sóng — ưu tiên scheduled_publish_time (slot 7h/11h/19h), không max với giờ upload reel. */
function publishUnixOfItem(item) {
  if (!item) return 0;
  const sched = Number(item.scheduled_publish_time);
  if (Number.isFinite(sched) && sched > 0) return sched;

  const phase = item?.status?.publishing_phase;
  const pubMs = phase?.publish_time ? Date.parse(phase.publish_time) : NaN;
  if (Number.isFinite(pubMs) && pubMs > 0) return Math.floor(pubMs / 1000);

  const created = itemCreatedUnixSec(item);
  return Number.isFinite(created) ? created : 0;
}

function publishUnixForReelItem(item, pageId, postMeta) {
  const pid = fullPostIdFor(pageId, item?.post_id);
  const meta = pid && postMeta ? postMeta.get(pid) : null;
  if (meta) {
    const fromPost = publishUnixOfItem(meta);
    if (fromPost > 0) return fromPost;
  }
  return publishUnixOfItem(item);
}

function rowFromPostItem(item, pubUnix, pageId) {
  return {
    id: graphPostId(pageId, item.id),
    title: sanitizeTelegramText((item.message || '').trim().split('\n')[0] || ''),
    permalink_url: item.permalink_url,
    publishedUnix: pubUnix,
    source: 'post',
  };
}

function rowFromReelItem(item, pubUnix, pageId) {
  const postId = item.post_id ? fullPostIdFor(pageId, item.post_id) : null;
  return {
    id: postId || String(item.id),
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
            inWindow.push(rowFromPostItem(item, pubUnix, page.id));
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
    const reelItems = [];
    let url = `https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/video_reels`;
    let params = {
      fields: REEL_LIST_FIELDS,
      since: startUnix,
      until: endUnix,
      limit: 100,
      access_token: page.access_token,
    };

    for (let guard = 0; guard < 8; guard++) {
      const res = await axios.get(url, { params, timeout: 30_000 });
      reelItems.push(...(res.data?.data || []));
      const next = res.data?.paging?.next;
      if (!next) break;
      url = next;
      params = {};
    }

    const reelPostIds = reelItems
      .map((r) => fullPostIdFor(page.id, r.post_id))
      .filter(Boolean);
    const postMeta = await getPostPublishMetaMap(reelPostIds, page.access_token);
    for (const item of reelItems) {
      const pubUnix = publishUnixForReelItem(item, page.id, postMeta);
      if (pubUnix >= startUnix && pubUnix <= endUnix) {
        inWindow.push(rowFromReelItem(item, pubUnix, page.id));
      }
    }
  } catch (err) {
    const msg = err.response?.data?.error?.message || err.message;
    console.warn(`[FB] video_reels (${page.name}): ${msg}`);
  }

  if (!inWindow.length) return [];

  return dedupePostRows(inWindow);
}

function postRowsFromPosts(raw, pageId) {
  return raw.map((p) => {
    const publishedUnix = publishUnixOfItem(p);
    return {
      id: graphPostId(pageId, p.id),
      title: (p.message || '').trim().split('\n')[0] || '',
      permalink_url: p.permalink_url,
      created_time: publishedUnix * 1000,
      publishedUnix,
      source: 'post',
    };
  });
}

/** Reels + posts gần đây (dedupe theo post id, sort mới nhất, lấy limit). */
export async function getRecentReels(page, limit) {
  const fetchLimit = Math.max(limit, 10);
  let reelRows = [];

  try {
    const res = await withFbRateLimitRetry(() =>
      axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/video_reels`, {
        params: {
          fields: REEL_LIST_FIELDS,
          limit: fetchLimit,
          access_token: page.access_token,
        },
      })
    );
    const rawReels = res.data.data || [];
    const reelPostIds = rawReels.map((r) => fullPostIdFor(page.id, r.post_id)).filter(Boolean);
    const postMeta = await getPostPublishMetaMap(reelPostIds, page.access_token);
    reelRows = rawReels.map((item) => {
      const pubUnix = publishUnixForReelItem(item, page.id, postMeta);
      return rowFromReelItem(item, pubUnix, page.id);
    });
  } catch (err) {
    const msg = err.response?.data?.error?.message || err.message;
    console.warn(`[FB] video_reels (${page.name}): ${msg}`);
  }

  let postRows = [];
  try {
    const posts = await getRecentPosts(page, fetchLimit);
    postRows = postRowsFromPosts(posts, page.id);
  } catch (err) {
    const msg = err.response?.data?.error?.message || err.message;
    console.warn(`[FB] posts (${page.name}): ${msg}`);
  }

  const combined = [...reelRows, ...postRows];
  if (!combined.length) return [];

  const deduped = dedupePostRows(combined);

  return deduped.slice(0, limit).map(({ publishedUnix, ...row }) => ({
    ...row,
    created_time: publishedUnix * 1000,
  }));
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
        engagement[id] = { likes: 0, comments: 0, shares: 0, clicks: 0 };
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
        engagement[id] = { likes: 0, comments: 0, shares: 0, clicks: 0 };
        continue;
      }
      if (body.error?.message) {
        viewErrors[id] = body.error.message;
        views[id] = 0;
        engagement[id] = { likes: 0, comments: 0, shares: 0, clicks: 0 };
        if (isAppRateLimit({ response: { data: { error: body.error } } })) {
          rateLimited = true;
          return { views, viewErrors, engagement, rateLimited };
        }
        continue;
      }
      const val = insightMetricValue(body.insights, 'post_media_view');
      views[id] = typeof val === 'number' ? val : 0;
      if (views[id] === 0 && !body.insights?.data?.length) {
        viewErrors[id] = 'Insights không có dữ liệu';
      }
      const shares = body.shares?.count;
      const clickVal = insightMetricValue(body.insights, 'post_clicks');
      engagement[id] = {
        likes: readSummaryCount(body, 'reactions'),
        comments: readSummaryCount(body, 'comments'),
        shares: typeof shares === 'number' ? shares : 0,
        clicks: typeof clickVal === 'number' ? clickVal : 0,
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