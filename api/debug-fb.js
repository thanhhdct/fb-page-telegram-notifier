import axios from 'axios';
import { GRAPH_VERSION } from '../lib/config.js';
import { getPages } from '../lib/facebook.js';

const SCHEDULED_FIELDS = 'id,message,is_published,scheduled_publish_time,created_time,permalink_url';
const VIDEO_FIELDS = 'id,title,description,published,created_time,permalink_url,status,post_id';

function toVnTime(unixSec) {
  const n = Number(unixSec);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toLocaleString('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour12: false,
  });
}

function annotateItem(item) {
  if (!item || typeof item !== 'object') return item;
  if (item.scheduled_publish_time) {
    return {
      ...item,
      _scheduled_vn: toVnTime(item.scheduled_publish_time),
    };
  }
  return item;
}

function safeError(err) {
  if (err?.response?.data?.error) {
    const e = err.response.data.error;
    return {
      message: e.message,
      type: e.type,
      code: e.code,
      error_subcode: e.error_subcode,
    };
  }
  return { message: err?.message || 'Unknown error' };
}

async function queryEdge(graphVersion, page, edge, params) {
  try {
    const res = await axios.get(
      `https://graph.facebook.com/${graphVersion}/${page.id}/${edge}`,
      {
        params: { ...params, access_token: page.access_token },
        timeout: 25_000,
      }
    );
    const data = Array.isArray(res.data?.data) ? res.data.data : [];
    return {
      ok: true,
      count: data.length,
      hasNextPage: Boolean(res.data?.paging?.next),
      data: data.map(annotateItem),
    };
  } catch (err) {
    return {
      ok: false,
      error: safeError(err),
    };
  }
}

async function queryBatchPosts(graphVersion, page, videos) {
  const postIds = [];
  const seen = new Set();
  for (const v of videos) {
    if (!v?.post_id) continue;
    const raw = String(v.post_id);
    const full = raw.includes('_') ? raw : `${page.id}_${raw}`;
    if (!seen.has(full)) {
      seen.add(full);
      postIds.push(full);
    }
  }
  if (!postIds.length) {
    return { ok: true, count: 0, results: [] };
  }

  const chunk = postIds.slice(0, 50);
  const batch = chunk.map((id) => ({
    method: 'GET',
    relative_url: `${id}?fields=${SCHEDULED_FIELDS}`,
  }));

  try {
    const res = await axios.post(`https://graph.facebook.com/${graphVersion}/`, null, {
      params: {
        batch: JSON.stringify(batch),
        access_token: page.access_token,
      },
      timeout: 25_000,
    });
    const items = Array.isArray(res.data) ? res.data : [];
    const results = chunk.map((id, i) => {
      const code = items[i]?.code ?? null;
      let body = null;
      try {
        body = items[i]?.body ? JSON.parse(items[i].body) : null;
      } catch {
        body = items[i]?.body || null;
      }
      return {
        postId: id,
        code,
        body: body && typeof body === 'object' ? annotateItem(body) : body,
      };
    });
    return { ok: true, count: results.length, results };
  } catch (err) {
    return { ok: false, error: safeError(err) };
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  res.setHeader('Cache-Control', 'no-store');

  try {
    const pages = await getPages();
    const pageQuery = String(req.query.pageId || req.query.page || '').trim();
    const graphVersion = String(req.query.version || GRAPH_VERSION).trim();
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));

    if (!pageQuery) {
      return res.status(200).json({
        ok: true,
        graphVersion,
        usage: {
          inspectPage: '/api/debug-fb?pageId=<PAGE_ID>',
          inspectByName: '/api/debug-fb?page=<TEN_PAGE>',
          inspectSinglePost: '/api/debug-fb?pageId=<PAGE_ID>&postId=<POST_ID>',
          inspectCustomEdge: '/api/debug-fb?pageId=<PAGE_ID>&edge=scheduled_posts&fields=id,message,scheduled_publish_time',
          options: 'limit=25 (max 100), allVideos=1 (gồm cả video đã đăng), version=v26.0',
        },
        pageCount: pages.length,
        pages: pages.map((p) => ({
          pageId: String(p.id),
          pageName: p.name,
          testUrl: `/api/debug-fb?pageId=${encodeURIComponent(p.id)}`,
        })),
      });
    }

    const qLower = pageQuery.toLowerCase();
    const page =
      pages.find((p) => String(p.id) === pageQuery) ||
      pages.find((p) => (p.name || '').toLowerCase().includes(qLower));

    if (!page) {
      return res.status(404).json({
        ok: false,
        error: `Không tìm thấy page khớp "${pageQuery}"`,
        availablePages: pages.map((p) => ({ pageId: String(p.id), pageName: p.name })),
      });
    }

    // Mode 1: Inspect a single post/video node directly
    if (req.query.postId) {
      const postId = String(req.query.postId).trim();
      const fields = String(req.query.fields || SCHEDULED_FIELDS).trim();
      try {
        const r = await axios.get(`https://graph.facebook.com/${graphVersion}/${postId}`, {
          params: { fields, access_token: page.access_token },
          timeout: 25_000,
        });
        return res.status(200).json({
          ok: true,
          graphVersion,
          page: { pageId: String(page.id), pageName: page.name },
          postId,
          fields,
          data: annotateItem(r.data),
        });
      } catch (err) {
        return res.status(200).json({
          ok: false,
          graphVersion,
          page: { pageId: String(page.id), pageName: page.name },
          postId,
          fields,
          error: safeError(err),
        });
      }
    }

    // Mode 2: Inspect a custom edge on the page
    if (req.query.edge) {
      const edge = String(req.query.edge).trim().replace(/^\/+/, '');
      const fields = String(req.query.fields || SCHEDULED_FIELDS).trim();
      const extraParams = { fields, limit };
      if (req.query.is_published !== undefined) {
        extraParams.is_published = req.query.is_published;
      }
      const result = await queryEdge(graphVersion, page, edge, extraParams);
      return res.status(200).json({
        ok: result.ok,
        graphVersion,
        page: { pageId: String(page.id), pageName: page.name },
        edge,
        fields,
        result,
      });
    }

    // Mode 3 (default): Inspect all schedule-related edges for this page
    const includeAllVideos = req.query.allVideos === '1' || req.query.allVideos === 'true';

    const [scheduledPosts, promotablePosts, videosRaw, videoReelsRaw] = await Promise.all([
      queryEdge(graphVersion, page, 'scheduled_posts', {
        fields: SCHEDULED_FIELDS,
        limit,
      }),
      queryEdge(graphVersion, page, 'promotable_posts', {
        is_published: false,
        fields: SCHEDULED_FIELDS,
        limit,
      }),
      queryEdge(graphVersion, page, 'videos', {
        fields: VIDEO_FIELDS,
        limit,
      }),
      queryEdge(graphVersion, page, 'video_reels', {
        fields: VIDEO_FIELDS,
        limit,
      }),
    ]);

    const filterVideos = (resObj) => {
      if (!resObj.ok) return resObj;
      if (includeAllVideos) return resObj;
      const filtered = resObj.data.filter(
        (v) => v.published === false || v.status?.publishing_phase?.publish_status === 'scheduled'
      );
      return {
        ok: true,
        totalFetched: resObj.count,
        unpublishedCount: filtered.length,
        hasNextPage: resObj.hasNextPage,
        data: filtered,
      };
    };

    const videos = filterVideos(videosRaw);
    const videoReels = filterVideos(videoReelsRaw);

    const unpubCandidates = [
      ...(videos.ok ? videos.data : []),
      ...(videoReels.ok ? videoReels.data : []),
    ];
    const postBatchLookup = await queryBatchPosts(graphVersion, page, unpubCandidates);

    return res.status(200).json({
      ok: true,
      testedAt: new Date().toISOString(),
      graphVersion,
      page: { pageId: String(page.id), pageName: page.name },
      limit,
      endpoints: {
        scheduled_posts: scheduledPosts,
        promotable_posts_unpublished: promotablePosts,
        videos: videos,
        video_reels: videoReels,
        post_batch_lookup_from_videos: postBatchLookup,
      },
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: safeError(err),
    });
  }
}
