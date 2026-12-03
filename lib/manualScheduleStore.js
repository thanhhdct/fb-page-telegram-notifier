import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getRedis } from './redis.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STORE_FILE = path.join(__dirname, '..', 'manual-schedule.json');

/** Collection "manual_schedule": Redis hash, field = key bài, value = JSON record. */
export const MANUAL_SCHEDULE_KEY = 'notifier:manual_schedule';

export const MANUAL_MAX_POSTS_PER_REQUEST = 500;
export const MANUAL_MAX_KEY_LENGTH = 200;

/** Epoch giây hợp lệ (chặn nhầm milli-giây). */
const MAX_EPOCH_SEC = 100_000_000_000;

export function readJsonBody(req) {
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

/** Epoch giây → ISO có offset +07:00 (chỉ để hiển thị). */
export function toLocalIso(epochSec) {
  const shifted = new Date((epochSec + 7 * 3600) * 1000);
  return `${shifted.toISOString().slice(0, 19)}+07:00`;
}

function parseRecord(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' ? raw : null;
}

function sortItems(items) {
  return [...items].sort(
    (a, b) => a.scheduledAt - b.scheduledAt || String(a.key).localeCompare(String(b.key))
  );
}

function readFileStore() {
  if (!fs.existsSync(STORE_FILE)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    return data && typeof data.items === 'object' && !Array.isArray(data.items) ? data.items : {};
  } catch {
    return {};
  }
}

function writeFileStore(items) {
  fs.writeFileSync(
    STORE_FILE,
    JSON.stringify({ updatedAt: new Date().toISOString(), items }, null, 2)
  );
}

export async function listManualItems() {
  const redis = await getRedis();
  let records;
  if (redis) {
    const hash = (await redis.hgetall(MANUAL_SCHEDULE_KEY)) || {};
    records = Object.values(hash).map(parseRecord);
  } else {
    records = Object.values(readFileStore());
  }
  return sortItems(
    records.filter((r) => r && r.key && Number.isInteger(r.scheduledAt) && r.scheduledAt > 0)
  );
}

/** Validate toàn bộ request trước khi ghi (all-or-nothing). */
export function validateUpsertBody(body) {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'Body phải là JSON.' };
  }
  const pageId = typeof body.pageId === 'string' || typeof body.pageId === 'number'
    ? String(body.pageId).trim()
    : '';
  if (!pageId) return { ok: false, error: 'Thiếu pageId.' };
  if (!Array.isArray(body.posts) || body.posts.length === 0) {
    return { ok: false, error: 'posts phải là mảng không rỗng.' };
  }
  if (body.posts.length > MANUAL_MAX_POSTS_PER_REQUEST) {
    return { ok: false, error: `posts tối đa ${MANUAL_MAX_POSTS_PER_REQUEST} bài mỗi request.` };
  }

  const pageName = body.pageName == null ? '' : String(body.pageName).trim();
  const posts = [];
  for (let i = 0; i < body.posts.length; i++) {
    const p = body.posts[i];
    if (!p || typeof p !== 'object') {
      return { ok: false, error: `posts[${i}] phải là object.` };
    }
    const key = p.key == null ? '' : String(p.key).trim();
    if (!key) return { ok: false, error: `posts[${i}].key bắt buộc.` };
    if (key.length > MANUAL_MAX_KEY_LENGTH) {
      return { ok: false, error: `posts[${i}].key quá dài (tối đa ${MANUAL_MAX_KEY_LENGTH} ký tự).` };
    }
    if (typeof p.scheduledAt !== 'number' || !Number.isInteger(p.scheduledAt) || p.scheduledAt <= 0) {
      return { ok: false, error: `posts[${i}].scheduledAt phải là số nguyên > 0 (epoch giây).` };
    }
    if (p.scheduledAt >= MAX_EPOCH_SEC) {
      return {
        ok: false,
        error: `posts[${i}].scheduledAt quá lớn — cần epoch GIÂY, không phải mili-giây.`,
      };
    }
    const scheduledLocal =
      typeof p.scheduledLocal === 'string' && p.scheduledLocal.trim()
        ? p.scheduledLocal.trim()
        : toLocalIso(p.scheduledAt);
    posts.push({
      key,
      scheduledAt: p.scheduledAt,
      scheduledLocal,
      caption: p.caption == null ? '' : String(p.caption),
      sourceId: p.sourceId == null ? '' : String(p.sourceId),
    });
  }

  // Cùng key lặp trong 1 request: bản cuối thắng.
  const byKey = new Map();
  for (const p of posts) byKey.set(p.key, p);
  return { ok: true, pageId, pageName, posts: [...byKey.values()] };
}

/** UPSERT theo key. Trả về số record đã ghi. */
export async function upsertManualItems({ pageId, pageName, posts }) {
  const createdAt = Math.floor(Date.now() / 1000);
  const records = posts.map((p) => ({
    key: p.key,
    pageId,
    pageName,
    scheduledAt: p.scheduledAt,
    scheduledLocal: p.scheduledLocal,
    caption: p.caption,
    sourceId: p.sourceId,
    createdAt,
  }));

  const redis = await getRedis();
  if (redis) {
    const entries = {};
    for (const r of records) entries[r.key] = JSON.stringify(r);
    await redis.hset(MANUAL_SCHEDULE_KEY, entries);
  } else {
    const items = readFileStore();
    for (const r of records) items[r.key] = r;
    writeFileStore(items);
  }
  return records.length;
}

/** Cập nhật pageName của các bài manual theo tên mới (Map pageId → name). Trả về số record đổi. */
export async function renameManualPages(nameById) {
  const redis = await getRedis();
  let changed = 0;
  if (redis) {
    const hash = (await redis.hgetall(MANUAL_SCHEDULE_KEY)) || {};
    const entries = {};
    for (const [field, raw] of Object.entries(hash)) {
      const r = parseRecord(raw);
      const next = r && nameById.get(String(r.pageId));
      if (next && r.pageName !== next) {
        entries[field] = JSON.stringify({ ...r, pageName: next });
        changed++;
      }
    }
    if (changed) await redis.hset(MANUAL_SCHEDULE_KEY, entries);
    return changed;
  }
  const items = readFileStore();
  for (const r of Object.values(items)) {
    const next = r && nameById.get(String(r.pageId));
    if (next && r.pageName !== next) {
      r.pageName = next;
      changed++;
    }
  }
  if (changed) writeFileStore(items);
  return changed;
}

export function normalizeRemoveKeys(body) {
  if (!body || typeof body !== 'object') return null;
  const raw = [];
  if (body.key != null) raw.push(body.key);
  if (Array.isArray(body.keys)) raw.push(...body.keys);
  const keys = [...new Set(raw.map((k) => String(k ?? '').trim()).filter(Boolean))];
  return keys.length ? keys : null;
}

/** Xóa theo key (key không tồn tại → bỏ qua). Trả về số record thực sự bị xóa. */
export async function removeManualItems(keys) {
  const redis = await getRedis();
  if (redis) {
    const removed = await redis.hdel(MANUAL_SCHEDULE_KEY, ...keys);
    return Number(removed) || 0;
  }
  const items = readFileStore();
  let removed = 0;
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(items, k)) {
      delete items[k];
      removed++;
    }
  }
  if (removed) writeFileStore(items);
  return removed;
}
