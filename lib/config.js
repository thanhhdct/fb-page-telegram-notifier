export const GRAPH_VERSION = process.env.GRAPH_VERSION || 'v26.0';
export const FB_LONG_USER_TOKEN = process.env.FB_LONG_USER_TOKEN?.trim();

/** Optional Business Manager IDs when /me/businesses is incomplete (comma-separated). */
export const FB_BUSINESS_IDS = (process.env.FB_BUSINESS_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
export const FB_APP_ID = process.env.FB_APP_ID?.trim();
export const FB_APP_SECRET = process.env.FB_APP_SECRET?.trim();
export const FB_VERIFY_TOKEN = process.env.FB_VERIFY_TOKEN?.trim();
export const TG_BOT_TOKEN = process.env.TG_BOT_TOKEN?.trim();
export const TG_CHAT_ID = process.env.TG_CHAT_ID?.trim();

/** Mốc view cao nhất (20K, 30K, … bước 10K). Override: VIEW_MILESTONE_MAX. */
const VIEW_MILESTONE_MAX = Number(process.env.VIEW_MILESTONE_MAX || 200_000);

function buildViewMilestones() {
  const leading = [100, 200, 500, 1_000, 5_000, 10_000];
  const high = [];
  for (let m = 20_000; m <= VIEW_MILESTONE_MAX; m += 10_000) {
    high.push(m);
  }
  return [...leading, ...high];
}

/** Các mốc view cần báo (mỗi mốc chỉ báo một lần / bài) */
export const VIEW_MILESTONES = buildViewMilestones();

export const RECENT_POSTS_PER_PAGE = Number(process.env.RECENT_POSTS_PER_PAGE || 10);

/** /check + cron: giữ thấp để tránh FB (#4) application rate limit. */
export const PAGE_SCAN_CONCURRENCY = Number(
  process.env.PAGE_SCAN_CONCURRENCY || process.env.REPORT_PAGE_CONCURRENCY || 2
);

/** /report: song song tối đa khi quét page (mặc định = PAGE_SCAN_CONCURRENCY). */
export const REPORT_PAGE_CONCURRENCY = Number(
  process.env.REPORT_PAGE_CONCURRENCY || PAGE_SCAN_CONCURRENCY
);
export const FB_PAGE_DELAY_MS = Number(process.env.FB_PAGE_DELAY_MS || 400);
export const FB_BATCH_CHUNK_DELAY_MS = Number(process.env.FB_BATCH_CHUNK_DELAY_MS || 350);