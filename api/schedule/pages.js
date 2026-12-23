import {
  clearPageMuseSnapshot,
  deletePageMuseItem,
  loadPageMuseSnapshot,
  upsertPageMuseItem,
} from '../../lib/pageMuseStore.js';

function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body.trim()) {
    try {
      return JSON.parse(req.body);
    } catch {
      return null;
    }
  }
  return null;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'GET') {
    const snapshot = await loadPageMuseSnapshot();
    return res.status(200).json({ ok: true, ...snapshot });
  }

  if (req.method === 'DELETE') {
    const queryId = req.query?.pageId;
    const bodyId = readJsonBody(req)?.pageId;
    const pageId = queryId ?? bodyId;
    if (pageId !== undefined && pageId !== null) {
      const result = await deletePageMuseItem(Array.isArray(pageId) ? pageId[0] : pageId);
      if (!result.ok) {
        return res.status(result.status || 400).json({ ok: false, error: result.error });
      }
      return res.status(200).json({ ok: true, deleted: true, ...result.snapshot });
    }
    const snapshot = await clearPageMuseSnapshot();
    return res.status(200).json({ ok: true, cleared: true, ...snapshot });
  }

  if (req.method === 'PATCH' || req.method === 'POST') {
    const body = readJsonBody(req);
    if (!body) {
      return res.status(400).json({
        ok: false,
        error: 'Body phải là JSON (pageId bắt buộc; tùy chọn muse, source, pageStatus: win|test|warning|fail).',
      });
    }
    const result = await upsertPageMuseItem(body);
    if (!result.ok) {
      return res.status(result.status || 400).json({ ok: false, error: result.error });
    }
    return res.status(200).json({
      ok: true,
      item: result.item,
      updatedAt: result.snapshot.updatedAt,
    });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}