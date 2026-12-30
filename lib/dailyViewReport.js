import { REPORT_PAGE_CONCURRENCY, FB_PAGE_DELAY_MS, TG_CHAT_ID } from './config.js';
import {
  getPages,
  fetchPostsPublishedInUnixWindow,
  getPostReportMetricsMap,
  isAppRateLimit,
} from './facebook.js';
import { sendTelegram } from './telegram.js';
import { tryAcquireReportLock, releaseReportLock } from './state.js';
import { vnYmd, ymdStartUnix, ymdEndUnix, formatTimeVN } from './scheduleTime.js';
import { escapeTelegramHtml, formatInt, sanitizeTelegramText, truncateText } from './format.js';

async function pmapWithDelay(items, concurrency, delayMs, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const chunk = items.slice(i, i + concurrency);
    const settled = await Promise.allSettled(chunk.map(fn));
    for (const s of settled) {
      if (s.status === 'fulfilled' && s.value !== undefined) out.push(s.value);
      if (s.status === 'rejected') {
        console.warn('[Daily report] page:', s.reason?.message || s.reason);
      }
    }
    if (i + concurrency < items.length && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return out;
}

function formatReportDate(ymd) {
  const [y, m, d] = ymd.split('-');
  return `${d}/${m}/${y}`;
}

export async function buildDailyViewReport(ymd = vnYmd(), { refreshPages = false } = {}) {
  const startUnix = ymdStartUnix(ymd);
  const endUnix = ymdEndUnix(ymd);
  const pages = await getPages({ force: refreshPages });

  const pageResults = await pmapWithDelay(
    pages,
    REPORT_PAGE_CONCURRENCY,
    FB_PAGE_DELAY_MS,
    async (page) => {
    try {
      const posts = await fetchPostsPublishedInUnixWindow(page, startUnix, endUnix);
      if (!posts.length) {
        return {
          pageId: page.id,
          pageName: page.name,
          posts: [],
          totalViews: 0,
          totalLikes: 0,
          totalComments: 0,
          totalClicks: 0,
          error: null,
        };
      }

      const ids = posts.map((p) => p.id);
      const { views, viewErrors, engagement } = await getPostReportMetricsMap(
        ids,
        page.access_token
      );
      const rows = posts.map((p) => {
        const eng = engagement[p.id] || { likes: 0, comments: 0, clicks: 0 };
        return {
          ...p,
          views: views[p.id] ?? 0,
          viewError: viewErrors[p.id],
          likes: eng.likes,
          comments: eng.comments,
          clicks: eng.clicks ?? 0,
        };
      });
      const totalViews = rows.reduce((sum, r) => sum + r.views, 0);
      const totalLikes = rows.reduce((sum, r) => sum + r.likes, 0);
      const totalComments = rows.reduce((sum, r) => sum + r.comments, 0);
      const totalClicks = rows.reduce((sum, r) => sum + r.clicks, 0);
      return {
        pageId: page.id,
        pageName: page.name,
        posts: rows,
        totalViews,
        totalLikes,
        totalComments,
        totalClicks,
        error: null,
      };
    } catch (err) {
      const msg = err.response?.data?.error?.message || err.message;
      return {
        pageId: page.id,
        pageName: page.name,
        posts: [],
        totalViews: 0,
        totalLikes: 0,
        totalComments: 0,
        totalClicks: 0,
        error: msg,
      };
    }
  }
  );

  pageResults.sort(
    (a, b) => b.totalViews - a.totalViews || b.totalLikes - a.totalLikes
  );

  return {
    ymd,
    pageCount: pages.length,
    pageResults,
  };
}

function formatPageBlock(page) {
  const sorted = [...page.posts].sort((a, b) => a.publishedUnix - b.publishedUnix);
  let block =
    `\n<b>${escapeTelegramHtml(page.pageName)}</b> — ${page.posts.length} bài · ${formatInt(page.totalViews)} view · ${formatInt(page.totalLikes)} like · ${formatInt(page.totalComments)} cmt · ${formatInt(page.totalClicks)} click\n`;
  for (const post of sorted) {
    const time = formatTimeVN(post.publishedUnix);
    const title = escapeTelegramHtml(truncateText(post.title || '(Không tiêu đề)', 60));
    const viewStr = post.viewError ? '—' : formatInt(post.views);
    block += `  • ${time} · <b>${viewStr}</b> view · ${formatInt(post.likes)} like · ${formatInt(post.comments)} cmt · ${formatInt(post.clicks)} click — ${title}\n`;
  }
  return block;
}

/** Chia tin Telegram (HTML) — tối đa ~3800 ký tự / tin. */
export function formatDailyViewReportMessages(report) {
  const active = report.pageResults.filter((p) => p.posts.length > 0);
  const failed = report.pageResults.filter((p) => p.error);
  const silent = report.pageResults.filter((p) => !p.posts.length && !p.error).length;

  const grandPosts = active.reduce((s, p) => s + p.posts.length, 0);
  const grandViews = active.reduce((s, p) => s + p.totalViews, 0);
  const grandLikes = active.reduce((s, p) => s + p.totalLikes, 0);
  const grandComments = active.reduce((s, p) => s + p.totalComments, 0);
  const grandClicks = active.reduce((s, p) => s + p.totalClicks, 0);

  const header =
    `📊 <b>Báo cáo — ${formatReportDate(report.ymd)}</b>\n` +
    `Tổng: <b>${grandPosts}</b> bài · <b>${formatInt(grandViews)}</b> view · <b>${formatInt(grandLikes)}</b> like · <b>${formatInt(grandComments)}</b> cmt · <b>${formatInt(grandClicks)}</b> click · ${report.pageCount} kênh`;

  if (!grandPosts) {
    let empty = `${header}\n\nHôm nay chưa có bài đăng trên các kênh.`;
    if (failed.length) {
      empty += `\n\n⚠️ <b>Lỗi quét (${failed.length} kênh):</b>\n`;
      for (const p of failed) {
        empty += `• ${escapeTelegramHtml(p.pageName)}: ${escapeTelegramHtml(p.error)}\n`;
      }
    }
    return [empty.trim()];
  }

  const messages = [];
  const maxLen = 3800;
  let body = `${header}\n`;

  for (const page of active) {
    const block = formatPageBlock(page);
    if (body.length + block.length > maxLen && body.length > header.length + 2) {
      messages.push(body.trim());
      body = '';
    }
    body += block;
  }

  if (silent) {
    body += `\n<i>${silent} kênh không đăng bài hôm nay.</i>`;
  }
  if (failed.length) {
    body += `\n\n⚠️ <b>Lỗi quét (${failed.length} kênh):</b>\n`;
    for (const p of failed) {
      body += `• ${escapeTelegramHtml(p.pageName)}: ${escapeTelegramHtml(p.error)}\n`;
    }
  }

  if (body.trim()) messages.push(body.trim());
  return messages.length ? messages : [header];
}

export async function sendDailyViewReport(notifyChatId = TG_CHAT_ID, manual = false, ymd) {
  if (!(await tryAcquireReportLock())) {
    if (manual) {
      await sendTelegram(
        '⚠️ Đang quét FB (mốc view hoặc báo cáo), thử lại sau vài giây.',
        notifyChatId
      );
    }
    return { skipped: true };
  }

  const day = ymd || vnYmd();
  try {
    if (manual) {
      await sendTelegram(
        `🔍 Đang lập báo cáo view/like/comment/click ngày ${formatReportDate(day)}…`,
        notifyChatId
      );
    }

    const report = await buildDailyViewReport(day, { refreshPages: manual });
    const messages = formatDailyViewReportMessages(report);
    for (const text of messages) {
      await sendTelegram(sanitizeTelegramText(text), notifyChatId);
    }

    const active = report.pageResults.filter((p) => p.posts.length > 0);
    return {
      ok: true,
      ymd: day,
      postCount: active.reduce((s, p) => s + p.posts.length, 0),
      totalViews: active.reduce((s, p) => s + p.totalViews, 0),
      totalLikes: active.reduce((s, p) => s + p.totalLikes, 0),
      totalComments: active.reduce((s, p) => s + p.totalComments, 0),
      totalClicks: active.reduce((s, p) => s + p.totalClicks, 0),
      pagesWithPosts: active.length,
    };
  } catch (err) {
    const detail =
      err.response?.data?.error?.message ||
      err.response?.data?.description ||
      err.message;
    console.error('[Daily report]', detail);
    if (manual) {
      const hint = isAppRateLimit(err)
        ? ' Facebook đang giới hạn request — thử lại sau 5–10 phút.'
        : '';
      await sendTelegram(
        `❌ Báo cáo thất bại: ${escapeTelegramHtml(detail || String(err))}${hint}`,
        notifyChatId
      );
    }
    throw err;
  } finally {
    await releaseReportLock();
  }
}