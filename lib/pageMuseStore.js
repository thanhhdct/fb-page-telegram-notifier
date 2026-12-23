import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getRedis } from './redis.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_FILE = path.join(__dirname, '..', 'page-muse.json');

export const PAGE_MUSE_SNAPSHOT_KEY = 'notifier:page-muse';

/** Manual page labels shown on /schedule (win / test / warning / fail). */
export const PAGE_STATUS_VALUES = ['win', 'test', 'warning', 'fail'];

function emptySnapshot() {
  return { updatedAt: null, items: [] };
}

export function normalizePageId(pageId) {
  return String(pageId ?? '').trim();
}

export function normalizeMuseValue(muse) {
  return String(muse ?? '').trim();
}

export function normalizePageSourceValue(source) {
  return String(source ?? '').trim();
}

export function normalizePageStatus(raw) {
  if (raw === undefined || raw === null) return undefined;
  const value = String(raw).trim().toLowerCase();
  if (!value) return '';
  if (!PAGE_STATUS_VALUES.includes(value)) {
    return { ok: false, error: `pageStatus phải là một trong: ${PAGE_STATUS_VALUES.join(', ')} (hoặc rỗng để xóa).` };
  }
  return { ok: true, value };
}

function museUpdatedMs(row) {
  const t = Date.parse(row?.updatedAt ?? '');
  return Number.isFinite(t) ? t : 0;
}

function sortItems(items) {
  return [...items].sort((a, b) => {
    const byTime = museUpdatedMs(b) - museUpdatedMs(a);
    if (byTime !== 0) return byTime;
    return normalizePageId(a.pageId).localeCompare(normalizePageId(b.pageId), 'vi');
  });
}

function normalizeSnapshot(snapshot) {
  const items = Array.isArray(snapshot?.items) ? snapshot.items : [];
  return {
    updatedAt: snapshot?.updatedAt ?? null,
    items: sortItems(
      items.map((row) => {
        const statusNorm = normalizePageStatus(row.pageStatus);
        const pageStatus =
          statusNorm && statusNorm.ok === false ? '' : statusNorm === undefined ? '' : statusNorm.value;
        return {
          pageId: normalizePageId(row.pageId),
          muse: normalizeMuseValue(row.muse),
          source: normalizePageSourceValue(row.source),
          pageStatus,
          pageName: row.pageName != null ? String(row.pageName) : undefined,
          updatedAt: row.updatedAt ?? null,
        };
      }).filter((row) => row.pageId)
    ),
  };
}

export function museMapFromSnapshot(snapshot) {
  const map = new Map();
  for (const row of snapshot?.items ?? []) {
    const id = normalizePageId(row.pageId);
    if (id) map.set(id, normalizeMuseValue(row.muse));
  }
  return map;
}

export function pageStatusMapFromSnapshot(snapshot) {
  const map = new Map();
  for (const row of snapshot?.items ?? []) {
    const id = normalizePageId(row.pageId);
    if (!id) continue;
    const statusNorm = normalizePageStatus(row.pageStatus);
    const pageStatus = statusNorm && statusNorm.ok === false ? '' : (statusNorm?.value ?? '');
    if (pageStatus) map.set(id, pageStatus);
  }
  return map;
}

export function pageSourceMapFromSnapshot(snapshot) {
  const map = new Map();
  for (const row of snapshot?.items ?? []) {
    const id = normalizePageId(row.pageId);
    if (!id) continue;
    const source = normalizePageSourceValue(row.source);
    if (source) map.set(id, source);
  }
  return map;
}

/** Gắn muse, source và pageStatus lên từng page trong snapshot lịch (theo pageId). */
export function attachMuseToPages(pages, snapshot) {
  const museMap = museMapFromSnapshot(snapshot);
  const statusMap = pageStatusMapFromSnapshot(snapshot);
  const sourceMap = pageSourceMapFromSnapshot(snapshot);
  return (pages || []).map((page) => {
    const pageId = normalizePageId(page.pageId);
    const muse = museMap.get(pageId) ?? '';
    const pageStatus = statusMap.get(pageId) ?? '';
    const source = sourceMap.get(pageId) ?? '';
    if (muse === '' && pageStatus === '' && source === '') return page;
    return {
      ...page,
      ...(muse !== '' ? { muse } : {}),
      ...(pageStatus !== '' ? { pageStatus } : {}),
      ...(source !== '' ? { source } : {}),
    };
  });
}

export async function loadPageMuseSnapshot() {
  const redis = await getRedis();
  if (redis) {
    const data = await redis.get(PAGE_MUSE_SNAPSHOT_KEY);
    if (!data) return emptySnapshot();
    if (typeof data === 'string') {
      try {
        return normalizeSnapshot(JSON.parse(data));
      } catch {
        return emptySnapshot();
      }
    }
    return normalizeSnapshot(data);
  }
  if (!fs.existsSync(SNAPSHOT_FILE)) return emptySnapshot();
  try {
    return normalizeSnapshot(JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8')));
  } catch {
    return emptySnapshot();
  }
}

export async function savePageMuseSnapshot(snapshot) {
  const redis = await getRedis();
  if (redis) {
    await redis.set(PAGE_MUSE_SNAPSHOT_KEY, snapshot);
    return;
  }
  fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(snapshot, null, 2));
}

export async function clearPageMuseSnapshot() {
  const next = emptySnapshot();
  await savePageMuseSnapshot(next);
  return next;
}

export async function deletePageMuseItem(rawPageId) {
  const pageId = normalizePageId(rawPageId);
  if (!pageId) {
    return { ok: false, status: 400, error: 'Thiếu pageId cần xóa.' };
  }
  const snapshot = await loadPageMuseSnapshot();
  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  const next = items.filter((row) => normalizePageId(row.pageId) !== pageId);
  if (next.length === items.length) {
    return { ok: false, status: 404, error: `Không tìm thấy pageId "${pageId}".` };
  }
  const saved = { updatedAt: new Date().toISOString(), items: sortItems(next) };
  await savePageMuseSnapshot(saved);
  return { ok: true, snapshot: saved };
}

export async function upsertPageMuseItem(patch) {
  const pageId = normalizePageId(patch?.pageId);
  if (!pageId) {
    return { ok: false, status: 400, error: 'Thiếu hoặc rỗng trường pageId.' };
  }

  let muse;
  if (patch.muse !== undefined && patch.muse !== null) {
    muse = normalizeMuseValue(patch.muse);
  }

  let source;
  if (patch.source !== undefined && patch.source !== null) {
    source = normalizePageSourceValue(patch.source);
  }

  let pageStatus;
  if (patch.pageStatus !== undefined && patch.pageStatus !== null) {
    const statusNorm = normalizePageStatus(patch.pageStatus);
    if (statusNorm && statusNorm.ok === false) {
      return { ok: false, status: 400, error: statusNorm.error };
    }
    pageStatus = statusNorm.value;
  }

  let pageName;
  if (patch.pageName !== undefined && patch.pageName !== null) {
    pageName = String(patch.pageName).trim();
  }

  const snapshot = await loadPageMuseSnapshot();
  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  const now = new Date().toISOString();

  const idx = items.findIndex((row) => normalizePageId(row.pageId) === pageId);
  let item;
  if (idx >= 0) {
    const prev = items[idx];
    item = {
      pageId,
      muse: muse !== undefined ? muse : normalizeMuseValue(prev.muse),
      source: source !== undefined ? source : normalizePageSourceValue(prev.source),
      pageStatus: pageStatus !== undefined ? pageStatus : (prev.pageStatus ?? ''),
      pageName: pageName !== undefined ? pageName : prev.pageName,
      updatedAt: now,
    };
    items[idx] = item;
  } else {
    item = {
      pageId,
      muse: muse !== undefined ? muse : '',
      source: source !== undefined ? source : '',
      pageStatus: pageStatus !== undefined ? pageStatus : '',
      pageName: pageName !== undefined ? pageName : undefined,
      updatedAt: now,
    };
    items.push(item);
  }

  const next = {
    updatedAt: now,
    items: sortItems(items),
  };
  await savePageMuseSnapshot(next);
  return { ok: true, item, snapshot: next };
}