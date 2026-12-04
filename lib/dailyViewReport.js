import { PAGE_SCAN_CONCURRENCY, TG_CHAT_ID } from './config.js';
import { getPages, fetchPostsPublishedInUnixWindow, getPostViewsMap } from './facebook.js';
import { sendTelegram } from './telegram.js';
import { tryAcquireReportLock, releaseReportLock } from './state.js';
import { vnYmd, ymdStartUnix, ymdEndUnix, formatTimeVN } from './scheduleTime.js';
import { escapeTelegramHtml, formatInt } from './format.js';

async function pmap(items, concurrency, fn) {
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
  }
  return out;
}

function formatReportDate(ymd) {
  const [y, m, d] = ymd.split('-');
  return `${d}/${m}/${y}`;
}

export async function buildDailyViewReport(ymd = vnYmd()) {
  const startUnix = ymdStartUnix(ymd);
  const endUnix = ymdEndUnix(ymd);
  const pages = await getPages();

  const pageResults = await pmap(pages, PAGE_SCAN_CONCURRENCY, async (page) => {
    try {
      const posts = await fetchPostsPublishedInUnixWindow(page, startUnix, endUnix);
      if (!posts.length) {
        return { pageId: page.id, pageName: page.name, posts: [], totalViews: 0, error: null };
      }

      const ids = posts.map((p) => p.id);
      const { views, viewErrors } = await getPostViewsMap(ids, page.access_token);
      const rows = posts.map((p) => ({
        ...p,
        views: views[p.id] ?? 0,
        viewError: viewErrors[p.id],
      }));
      const totalViews = rows.reduce((sum, r) => sum + r.views, 0);
      return { pageId: page.id, pageName: page.name, posts: rows, totalViews, error: null };
    } catch (err) {
      const msg = err.response?.data?.error?.message || err.message;
      return {
        pageId: page.id,
        pageName: page.name,
        posts: [],
        totalViews: 0,
        error: msg,
      };
    }
  });

  pageResults.sort((a, b) => b.totalViews - a.totalViews);

  return {
    ymd,
    pageCount: pages.length,
    pageResults,
  };
}

function formatPageBlock(page) {
  const sorted = [...page.posts].sort((a, b) => a.publishedUnix - b.publishedUnix);
  let block =
    `\n<b>${escapeTelegramHtml(page.pageName)}</b> — ${page.posts.length} bài · ${formatInt(page.totalViews)} view\n`;
  for (const post of sorted) {
    const time = formatTimeVN(post.publishedUnix);
    const title = escapeTelegramHtml((post.title || '(Không tiêu đề)').slice(0, 70));
    const viewStr = post.viewError ? '—' : formatInt(post.views);
    block += `  • ${time} · <b>${viewStr}</b> — ${title}\n`;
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

  const header =
    `📊 <b>Báo cáo view — ${formatReportDate(report.ymd)}</b>\n` +
    `Tổng: <b>${grandPosts}</b> bài · <b>${formatInt(grandViews)}</b> view · ${report.pageCount} kênh`;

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
      await sendTelegram('⚠️ Đang lập báo cáo trước đó, thử lại sau vài giây.', notifyChatId);
    }
    return { skipped: true };
  }

  const day = ymd || vnYmd();
  try {
    if (manual) {
      await sendTelegram(`🔍 Đang lập báo cáo view ngày ${formatReportDate(day)}…`, notifyChatId);
    }

    const report = await buildDailyViewReport(day);
    const messages = formatDailyViewReportMessages(report);
    for (const text of messages) {
      await sendTelegram(text, notifyChatId);
    }

    const active = report.pageResults.filter((p) => p.posts.length > 0);
    return {
      ok: true,
      ymd: day,
      postCount: active.reduce((s, p) => s + p.posts.length, 0),
      totalViews: active.reduce((s, p) => s + p.totalViews, 0),
      pagesWithPosts: active.length,
    };
  } catch (err) {
    console.error('[Daily report]', err.response?.data?.error?.message || err.message);
    if (manual) {
      await sendTelegram(
        `❌ Báo cáo thất bại: ${escapeTelegramHtml(err.message || String(err))}`,
        notifyChatId
      );
    }
    throw err;
  } finally {
    await releaseReportLock();
  }
}