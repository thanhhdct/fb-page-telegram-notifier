import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getRedis } from './redis.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_FILE = path.join(__dirname, '..', 'video-warehouses.json');

export const VIDEO_WAREHOUSE_SNAPSHOT_KEY = 'notifier:video-warehouses';

function emptySnapshot() {
  return { updatedAt: null, items: [] };
}

export function normalizeWarehouseName(name) {
  return String(name ?? '').trim();
}

function parseNonNegInt(value, fieldName) {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
    return { ok: false, error: `${fieldName} phải là số nguyên >= 0` };
  }
  return { ok: true, value: n };
}

export function warehouseTotalCount(editedCount, uneditedCount) {
  return (Number(editedCount) || 0) + (Number(uneditedCount) || 0);
}

function normalizeWarehouseItem(row) {
  const editedCount = Number(row?.editedCount) || 0;
  const uneditedCount = Number(row?.uneditedCount) || 0;
  return {
    ...row,
    editedCount,
    uneditedCount,
    totalCount: warehouseTotalCount(editedCount, uneditedCount),
  };
}

function warehouseUpdatedMs(row) {
  const t = Date.parse(row?.updatedAt ?? '');
  return Number.isFinite(t) ? t : 0;
}

function sortItems(items) {
  return [...items].sort((a, b) => {
    const byTime = warehouseUpdatedMs(b) - warehouseUpdatedMs(a);
    if (byTime !== 0) return byTime;
    return normalizeWarehouseName(a.name).localeCompare(normalizeWarehouseName(b.name), 'vi');
  });
}

function normalizeSnapshot(snapshot) {
  const items = Array.isArray(snapshot?.items) ? snapshot.items.map(normalizeWarehouseItem) : [];
  return {
    updatedAt: snapshot?.updatedAt ?? null,
    items: sortItems(items),
  };
}

export async function loadVideoWarehouseSnapshot() {
  const redis = await getRedis();
  if (redis) {
    const data = await redis.get(VIDEO_WAREHOUSE_SNAPSHOT_KEY);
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

export async function saveVideoWarehouseSnapshot(snapshot) {
  const redis = await getRedis();
  if (redis) {
    await redis.set(VIDEO_WAREHOUSE_SNAPSHOT_KEY, snapshot);
    return;
  }
  fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(snapshot, null, 2));
}

export async function clearVideoWarehouseSnapshot() {
  const next = emptySnapshot();
  await saveVideoWarehouseSnapshot(next);
  return next;
}

export async function deleteWarehouseItem(rawName) {
  const name = normalizeWarehouseName(rawName);
  if (!name) {
    return { ok: false, status: 400, error: 'Thiếu tên kho video cần xóa.' };
  }
  const snapshot = await loadVideoWarehouseSnapshot();
  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  const next = items.filter((row) => normalizeWarehouseName(row.name) !== name);
  if (next.length === items.length) {
    return { ok: false, status: 404, error: `Không tìm thấy kho "${name}".` };
  }
  const saved = { updatedAt: new Date().toISOString(), items: sortItems(next) };
  await saveVideoWarehouseSnapshot(saved);
  return { ok: true, snapshot: saved };
}

export async function upsertWarehouseItem(patch) {
  const name = normalizeWarehouseName(patch?.name);
  if (!name) {
    return { ok: false, status: 400, error: 'Thiếu hoặc rỗng trường name (tên kho video).' };
  }

  const edited = parseNonNegInt(patch.editedCount, 'editedCount');
  if (!edited.ok) return { ok: false, status: 400, error: edited.error };

  const unedited = parseNonNegInt(patch.uneditedCount, 'uneditedCount');
  if (!unedited.ok) return { ok: false, status: 400, error: unedited.error };

  let channel;
  if (patch.channel !== undefined && patch.channel !== null) {
    channel = String(patch.channel);
  }

  let originChannel;
  if (patch.originChannel !== undefined && patch.originChannel !== null) {
    originChannel = String(patch.originChannel);
  }

  let muse;
  if (patch.muse !== undefined && patch.muse !== null) {
    muse = String(patch.muse);
  }

  const snapshot = await loadVideoWarehouseSnapshot();
  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  const now = new Date().toISOString();

  const idx = items.findIndex((row) => normalizeWarehouseName(row.name) === name);
  let item;
  if (idx >= 0) {
    const prev = items[idx];
    item = normalizeWarehouseItem({
      name,
      editedCount: edited.value !== undefined ? edited.value : Number(prev.editedCount) || 0,
      uneditedCount: unedited.value !== undefined ? unedited.value : Number(prev.uneditedCount) || 0,
      originChannel:
        originChannel !== undefined ? originChannel : String(prev.originChannel ?? ''),
      channel: channel !== undefined ? channel : String(prev.channel ?? ''),
      muse: muse !== undefined ? muse : String(prev.muse ?? ''),
      updatedAt: now,
    });
    items[idx] = item;
  } else {
    item = normalizeWarehouseItem({
      name,
      editedCount: edited.value !== undefined ? edited.value : 0,
      uneditedCount: unedited.value !== undefined ? unedited.value : 0,
      originChannel: originChannel !== undefined ? originChannel : '',
      channel: channel !== undefined ? channel : '',
      muse: muse !== undefined ? muse : '',
      updatedAt: now,
    });
    items.push(item);
  }

  const next = {
    updatedAt: now,
    items: sortItems(items),
  };
  await saveVideoWarehouseSnapshot(next);
  return { ok: true, item, snapshot: next };
}