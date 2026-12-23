import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import { FB_VERIFY_TOKEN } from '../lib/config.js';
import { scanViewMilestones } from '../lib/viewMilestones.js';
import { sendDailyViewReport } from '../lib/dailyViewReport.js';
import { handlePageMessagingWebhook } from '../lib/pageMessages.js';
import { sendTelegram } from '../lib/telegram.js';
import { getPages } from '../lib/facebook.js';
import { VIEW_MILESTONES } from '../lib/config.js';
import { formatMilestoneRanges } from '../lib/format.js';
import { syncScheduleSnapshot } from '../lib/scheduleSync.js';
import { loadScheduleSnapshot } from '../lib/scheduleStore.js';
import { listManualItems } from '../lib/manualScheduleStore.js';
import { mergeManualIntoSnapshot } from '../lib/manualScheduleMerge.js';
import {
  attachMuseToPages,
  clearPageMuseSnapshot,
  loadPageMuseSnapshot,
  upsertPageMuseItem,
  deletePageMuseItem,
} from '../lib/pageMuseStore.js';
import {
  clearVideoWarehouseSnapshot,
  loadVideoWarehouseSnapshot,
  upsertWarehouseItem,
} from '../lib/videoWarehouseStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { PORT = 3000, CHECK_INTERVAL_MINUTES = '5' } = process.env;

const app = express();
app.use(express.json());

app.get('/health', async (_req, res) => {
  const pages = await getPages().catch(() => []);
  res.json({ ok: true, pages: pages.length, runtime: 'local' });
});

app.get('/webhook', (req, res) => {
  if (
    req.query['hub.mode'] === 'subscribe' &&
    req.query['hub.verify_token'] === FB_VERIFY_TOKEN
  ) {
    return res.status(200).send(req.query['hub.challenge']);
  }
  return res.sendStatus(403);
});

app.post('/webhook', async (req, res) => {
  res.sendStatus(200);
  await handlePageMessagingWebhook(req.body).catch(console.error);
});

app.post('/telegram', async (req, res) => {
  res.sendStatus(200);
  const msg = req.body?.message;
  if (!msg?.text) return;

  const cmd = msg.text.trim();
  if (cmd === '/check' || cmd.startsWith('/check@')) {
    await scanViewMilestones(msg.chat.id, true);
  } else if (cmd === '/report' || cmd.startsWith('/report@')) {
    await sendDailyViewReport(msg.chat.id, true);
  } else if (cmd === '/start' || cmd.startsWith('/start@')) {
    await sendTelegram(
      `FB Page Notifier.\nMốc view: ${formatMilestoneRanges(VIEW_MILESTONES)}\n` +
        'Lệnh: /check — quét mốc view.\nLệnh: /report — tổng hợp view hôm nay.',
      msg.chat.id
    );
  }
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

app.get('/schedule', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'schedule.html'));
});

app.get('/source', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'source.html'));
});

app.get('/api/schedule', async (_req, res) => {
  const snapshot = await loadScheduleSnapshot();
  let manualItems = [];
  try {
    manualItems = await listManualItems();
  } catch (err) {
    console.warn('[Schedule] manual_schedule unavailable:', err.message);
  }
  if (!snapshot && !manualItems.length) {
    return res.status(404).json({
      ok: false,
      error: 'Chưa có dữ liệu lịch. Chưa có bài nào được ghi vào lịch.',
    });
  }
  const base = snapshot || {
    syncedAt: null,
    timezone: 'Asia/Ho_Chi_Minh',
    windowStart: null,
    windowEnd: null,
    pageCount: 0,
    pages: [],
  };
  let merged = mergeManualIntoSnapshot(base, manualItems);
  try {
    const museSnapshot = await loadPageMuseSnapshot();
    merged = { ...merged, pages: attachMuseToPages(merged.pages, museSnapshot) };
  } catch (err) {
    console.warn('[Schedule] page_muse unavailable:', err.message);
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, ...merged });
});

app.get('/api/schedule/pages', async (_req, res) => {
  const snap = await loadPageMuseSnapshot();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, ...snap });
});

async function handlePageMuseWrite(req, res) {
  const body = req.body;
  if (!body || typeof body !== 'object') {
    return res.status(400).json({
      ok: false,
      error: 'Body phải là JSON (pageId bắt buộc; tùy chọn muse, source, pageStatus: win|test|warning|fail).',
    });
  }
  const result = await upsertPageMuseItem(body);
  if (!result.ok) {
    return res.status(result.status || 400).json({ ok: false, error: result.error });
  }
  res.json({ ok: true, item: result.item, updatedAt: result.snapshot.updatedAt });
}

app.delete('/api/schedule/pages', async (req, res) => {
  const pageId = req.query?.pageId ?? req.body?.pageId;
  res.setHeader('Cache-Control', 'no-store');
  if (pageId !== undefined && pageId !== null) {
    const result = await deletePageMuseItem(pageId);
    if (!result.ok) {
      return res.status(result.status || 400).json({ ok: false, error: result.error });
    }
    return res.json({ ok: true, deleted: true, ...result.snapshot });
  }
  const snapshot = await clearPageMuseSnapshot();
  res.json({ ok: true, cleared: true, ...snapshot });
});

app.patch('/api/schedule/pages', handlePageMuseWrite);
app.post('/api/schedule/pages', handlePageMuseWrite);

app.get('/api/source', async (_req, res) => {
  const snapshot = await loadVideoWarehouseSnapshot();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, ...snapshot });
});

async function handleSourceWrite(req, res) {
  const body = req.body;
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ ok: false, error: 'Body phải là JSON (name bắt buộc).' });
  }
  const result = await upsertWarehouseItem(body);
  if (!result.ok) {
    return res.status(result.status || 400).json({ ok: false, error: result.error });
  }
  res.json({ ok: true, item: result.item, updatedAt: result.snapshot.updatedAt });
}

app.delete('/api/source', async (_req, res) => {
  const snapshot = await clearVideoWarehouseSnapshot();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, cleared: true, ...snapshot });
});

app.patch('/api/source', handleSourceWrite);
app.post('/api/source', handleSourceWrite);

app.post('/api/schedule/sync', async (req, res) => {
  const secret = (process.env.CRON_SECRET || '').trim();
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!secret || bearer !== secret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const result = await syncScheduleSnapshot();
  if (result.skipped) {
    return res.status(409).json({ ok: false, error: 'Sync already in progress' });
  }
  res.json({ ok: true, syncedAt: result.snapshot?.syncedAt });
});

app.listen(PORT, () => {
  console.log(`http://localhost:${PORT}`);

  const intervalMin = Number(CHECK_INTERVAL_MINUTES);
  if (intervalMin > 0 && process.env.FB_LONG_USER_TOKEN) {
    setTimeout(() => scanViewMilestones().catch(console.error), 10_000);
    setInterval(() => scanViewMilestones().catch(console.error), intervalMin * 60_000);
  }
});