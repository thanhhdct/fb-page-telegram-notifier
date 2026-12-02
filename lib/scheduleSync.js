import { sendTelegram } from './telegram.js';
import { buildScheduleSnapshot } from './facebookSchedule.js';
import {
  saveScheduleSnapshot,
  tryAcquireScheduleSyncLock,
  releaseScheduleSyncLock,
} from './scheduleStore.js';

function publicBaseUrl() {
  const base = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/$/, '');
  return base || null;
}

export function isScheduleSyncTrigger(text) {
  if (!text || typeof text !== 'string') return false;
  const t = text.trim();
  if (/^\/dongbo_lich(@\w+)?$/i.test(t)) return true;
  const norm = t
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return norm === 'dong bo lich';
}

export async function syncScheduleSnapshot() {
  if (!(await tryAcquireScheduleSyncLock())) {
    return { skipped: true, reason: 'lock' };
  }

  try {
    const snapshot = await buildScheduleSnapshot();
    await saveScheduleSnapshot(snapshot);
    return { skipped: false, snapshot };
  } finally {
    await releaseScheduleSyncLock();
  }
}

export async function syncScheduleAndNotify(chatId) {
  const base = publicBaseUrl();
  const scheduleUrl = base ? `${base}/schedule` : null;

  if (!(await tryAcquireScheduleSyncLock())) {
    await sendTelegram('⚠️ Đang đồng bộ lịch trước đó, thử lại sau vài giây.', chatId);
    return { skipped: true };
  }

  try {
    const snapshot = await buildScheduleSnapshot();
    await saveScheduleSnapshot(snapshot);

    const total = snapshot.pages.reduce((n, p) => n + (p.scheduledCount || 0), 0);
    const totalPending = snapshot.pages.reduce((n, p) => n + (p.pendingVideoCount || 0), 0);
    const errCount = snapshot.pages.filter((p) => p.error).length;

    const pendingNote = totalPending ? ` (+${totalPending} video MBS chưa rõ giờ)` : '';
    let text =
      `✅ Đã đồng bộ xong lịch đăng bài.\n` +
      `• ${snapshot.pageCount} page · ${total} bài${pendingNote} trong cửa sổ ${snapshot.windowStart} → ${snapshot.windowEnd}`;
    if (errCount) {
      text += `\n• ${errCount} page lỗi (xem trên bảng lịch).`;
    }
    if (scheduleUrl) {
      text += `\n\n<a href="${scheduleUrl}">Mở bảng lịch</a>`;
    } else {
      text += `\n\n(Set PUBLIC_BASE_URL trên Vercel để có link bảng lịch.)`;
    }

    await sendTelegram(text, chatId);
    return { skipped: false, snapshot };
  } catch (err) {
    console.error('[Schedule sync]', err);
    await sendTelegram(
      `❌ Đồng bộ lịch thất bại: ${err.message || 'unknown error'}`,
      chatId
    );
    return { skipped: false, error: err.message };
  } finally {
    await releaseScheduleSyncLock();
  }
}