import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getRedis } from './redis.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_FILE = path.join(__dirname, '..', 'schedule-snapshot.json');

export const SCHEDULE_SNAPSHOT_KEY = 'notifier:schedule-snapshot';
export const SCHEDULE_SYNC_LOCK_KEY = 'notifier:schedule-sync-lock';
export const SCHEDULE_SYNC_LOCK_TTL_SEC = 600;

export async function loadScheduleSnapshot() {
  const redis = await getRedis();
  if (redis) {
    const data = await redis.get(SCHEDULE_SNAPSHOT_KEY);
    return data || null;
  }
  if (!fs.existsSync(SNAPSHOT_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
  } catch {
    return null;
  }
}

export async function saveScheduleSnapshot(snapshot) {
  const redis = await getRedis();
  if (redis) {
    await redis.set(SCHEDULE_SNAPSHOT_KEY, snapshot);
    return;
  }
  fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(snapshot, null, 2));
}

export async function tryAcquireScheduleSyncLock() {
  const redis = await getRedis();
  if (!redis) return true;
  const acquired = await redis.set(SCHEDULE_SYNC_LOCK_KEY, '1', {
    nx: true,
    ex: SCHEDULE_SYNC_LOCK_TTL_SEC,
  });
  return acquired === 'OK';
}

export async function releaseScheduleSyncLock() {
  const redis = await getRedis();
  if (!redis) return;
  await redis.del(SCHEDULE_SYNC_LOCK_KEY);
}