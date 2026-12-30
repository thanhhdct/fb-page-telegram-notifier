import {
  VIEW_MILESTONES,
  TG_CHAT_ID,
  RECENT_POSTS_PER_PAGE,
  PAGE_SCAN_CONCURRENCY,
  FB_PAGE_DELAY_MS,
} from './config.js';
import { getPages, getRecentReels, getPostReportMetricsMap, isAppRateLimit } from './facebook.js';
import { sendTelegram } from './telegram.js';
import {
  loadState,
  saveState,
  tryAcquireCheckLock,
  releaseCheckLock,
  newMilestonesForPost,
  recordMilestones,
} from './state.js';
import { escapeTelegramHtml, formatMilestoneRanges, formatMilestoneAlert } from './format.js';

async function pmapWithDelay(items, concurrency, delayMs, fn) {
  for (let i = 0; i < items.length; i += concurrency) {
    const chunk = items.slice(i, i + concurrency);
    const settled = await Promise.allSettled(chunk.map(fn));
    for (const s of settled) {
      if (s.status === 'rejected') {
        console.warn('[View scan] page:', s.reason?.message || s.reason);
      }
    }
    if (i + concurrency < items.length && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export async function scanViewMilestones(notifyChatId = TG_CHAT_ID, manual = false) {
  if (!(await tryAcquireCheckLock())) {
    if (manual) {
      await sendTelegram(
        '⚠️ Đang quét FB (mốc view hoặc báo cáo), thử lại sau vài giây.',
        notifyChatId
      );
    }
    return { skipped: true };
  }

  let hitCount = 0;
  let rateLimited = false;
  try {
    const pages = await getPages({ force: manual });
    if (manual) {
      await sendTelegram(
        `🔍 Quét mốc view ${formatMilestoneRanges(VIEW_MILESTONES)} — ${pages.length} page.`,
        notifyChatId
      );
    }

    const state = await loadState();

    await pmapWithDelay(pages, PAGE_SCAN_CONCURRENCY, FB_PAGE_DELAY_MS, async (page) => {
      if (rateLimited) return;

      try {
        const reels = await getRecentReels(page, RECENT_POSTS_PER_PAGE);
        if (!reels.length) return;

        const ids = reels.map((r) => r.id);
        const { views: viewsMap, engagement: engagementMap, rateLimited: pageRateLimited } =
          await getPostReportMetricsMap(ids, page.access_token);
        if (pageRateLimited) {
          rateLimited = true;
          return;
        }

        for (const reel of reels) {
          const views = viewsMap[reel.id] ?? 0;
          const newHits = newMilestonesForPost(state, reel.id, views, VIEW_MILESTONES);

          if (!newHits.length) continue;

          const engagement = engagementMap[reel.id] || { likes: 0, comments: 0, shares: 0 };

          hitCount += newHits.length;
          recordMilestones(state, reel.id, newHits);
          await saveState(state);

          await sendTelegram(
            formatMilestoneAlert({
              pageName: page.name,
              title: reel.title,
              newHits,
              views,
              likes: engagement.likes,
              comments: engagement.comments,
              clicks: engagement.clicks ?? 0,
              shares: engagement.shares,
              url: reel.permalink_url,
              postedAt: reel.created_time,
            }),
            notifyChatId
          );
        }
      } catch (err) {
        if (isAppRateLimit(err)) {
          rateLimited = true;
          throw err;
        }
        console.warn(
          `[View scan] ${page.name}:`,
          err.response?.data?.error?.message || err.message
        );
      }
    });

    if (manual) {
      if (rateLimited) {
        await sendTelegram(
          '⚠️ Facebook đang giới hạn request — quét dừng sớm. Thử lại sau 5–10 phút.',
          notifyChatId
        );
      } else if (hitCount === 0) {
        await sendTelegram('✅ Quét xong — không có mốc view mới.', notifyChatId);
      }
    }

    return { hitCount, rateLimited };
  } catch (err) {
    const detail =
      err.response?.data?.error?.message ||
      err.response?.data?.description ||
      err.message;
    console.error('[View scan]', detail);
    if (manual) {
      const hint = isAppRateLimit(err)
        ? ' Facebook đang giới hạn request — thử lại sau 5–10 phút (tránh chạy /report và /check cùng lúc).'
        : '';
      await sendTelegram(
        `❌ Quét mốc view thất bại: ${escapeTelegramHtml(detail || String(err))}${hint}`,
        notifyChatId
      );
    }
    throw err;
  } finally {
    await releaseCheckLock();
  }
}

/** Giữ tên cũ cho import hiện có */
export const check500And1kViews = scanViewMilestones;