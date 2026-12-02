import {
  clearVideoWarehouseSnapshot,
  deleteWarehouseItem,
  loadVideoWarehouseSnapshot,
  upsertWarehouseItem,
} from '../lib/videoWarehouseStore.js';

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
    const snapshot = await loadVideoWarehouseSnapshot();
    return res.status(200).json({ ok: true, ...snapshot });
  }

  if (req.method === 'DELETE') {
    const queryName = req.query?.name;
    const bodyName = readJsonBody(req)?.name;
    const name = queryName ?? bodyName;
    if (name !== undefined && name !== null) {
      const result = await deleteWarehouseItem(Array.isArray(name) ? name[0] : name);
      if (!result.ok) {
        return res.status(result.status || 400).json({ ok: false, error: result.error });
      }
      return res.status(200).json({ ok: true, deleted: true, ...result.snapshot });
    }
    const snapshot = await clearVideoWarehouseSnapshot();
    return res.status(200).json({ ok: true, cleared: true, ...snapshot });
  }

  if (req.method === 'PATCH' || req.method === 'POST') {
    const body = readJsonBody(req);
    if (!body) {
      return res.status(400).json({
        ok: false,
        error: 'Body phải là JSON (name bắt buộc).',
      });
    }
    const result = await upsertWarehouseItem(body);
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