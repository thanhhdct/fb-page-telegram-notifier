import { sendTelegram } from './telegram.js';
import {
  buildScheduleSnapshot,
  buildPageRow,
  comparePagesByScheduleUrgency,
  fetchLastPostDayForPage,
} from './facebookSchedule.js';
import { scheduleWindowBounds } from './scheduleTime.js';
import { PAGE_SCAN_CONCURRENCY } from './config.js';
import { getPages } from './facebook.js';
import { subscribePages } from './setupWebhooks.js';
import { renameManualPages } from './manualScheduleStore.js';
import {
  loadScheduleSnapshot,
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

/**
 * Đồng bộ nhanh danh sách page (không quét lại bài): lấy page từ Facebook (bỏ qua cache),
 * đổi tên page đã đổi tên, bỏ page không còn quản lý. Page mới cần đồng bộ lịch đầy đủ.
 */
export async function refreshSchedulePages() {
  const pages = await getPages({ force: true });
  if (!pages.length) {
    throw new Error('Facebook không trả về page nào — giữ nguyên dữ liệu hiện tại.');
  }
  const nameById = new Map(pages.map((p) => [String(p.id), p.name]));

  let renamed = 0;
  let removed = 0;
  let added = 0;
  let lastPostFixed = 0;

  const snapshot = await loadScheduleSnapshot();
  if (snapshot) {
    const known = new Set((snapshot.pages || []).map((p) => String(p.pageId)));
    const newPages = pages.filter((p) => !known.has(String(p.id)));

    const next = [];
    for (const row of snapshot.pages || []) {
      const name = nameById.get(String(row.pageId));
      if (name === undefined) {
        removed++;
        continue;
      }
      if (row.pageName !== name) renamed++;
      next.push({ ...row, pageName: name });
    }

    // Page đang bị coi là "chưa từng đăng": kiểm tra lại ngày đăng gần nhất (tránh kết quả sai/cũ).
    const pageById = new Map(pages.map((p) => [String(p.id), p]));
    const stale = next.filter((r) => !r.lastPostDay && !(r.scheduledCount > 0));
    for (let i = 0; i < stale.length; i += PAGE_SCAN_CONCURRENCY) {
      await Promise.all(
        stale.slice(i, i + PAGE_SCAN_CONCURRENCY).map(async (row) => {
          const page = pageById.get(String(row.pageId));
          if (!page) return;
          try {
            const day = await fetchLastPostDayForPage(page);
            if (day) {
              row.lastPostDay = day;
              lastPostFixed++;
            }
          } catch {
            /* giữ nguyên trạng thái cũ */
          }
        })
      );
    }

    // Page mới (chưa có trong snapshot): quét riêng từng page để hiện ngay, không cần đồng bộ đầy đủ.
    const window = scheduleWindowBounds();
    for (let i = 0; i < newPages.length; i += PAGE_SCAN_CONCURRENCY) {
      const rows = await Promise.all(
        newPages.slice(i, i + PAGE_SCAN_CONCURRENCY).map((p) => buildPageRow(p, window))
      );
      next.push(...rows);
      added += rows.length;
    }
    if (added) next.sort(comparePagesByScheduleUrgency);

    if (renamed || removed || lastPostFixed || added) {
      await saveScheduleSnapshot({ ...snapshot, pageCount: next.length, pages: next });
    }
  }

  const manualRenamed = await renameManualPages(nameById);

  let webhooksSubscribed = null;
  if (added > 0) {
    const newPageRows = pages.filter((p) => {
      const known =
        snapshot &&
        (snapshot.pages || []).some((row) => String(row.pageId) === String(p.id));
      return !known;
    });
    if (newPageRows.length) {
      const sub = await subscribePages(newPageRows);
      const ok = sub.filter((r) => r.ok).length;
      webhooksSubscribed = { attempted: sub.length, ok, failed: sub.length - ok };
    }
  }

  return {
    pageCount: pages.length,
    renamed,
    removed,
    added,
    manualRenamed,
    lastPostFixed,
    webhooksSubscribed,
  };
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
    const errCount = snapshot.pages.filter((p) => p.error).length;

    let text =
      `✅ Đã đồng bộ xong lịch đăng bài.\n` +
      `• ${snapshot.pageCount} page · ${total} bài trong cửa sổ ${snapshot.windowStart} → ${snapshot.windowEnd}`;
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