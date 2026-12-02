// Test cục bộ (file store, không đụng Redis/Facebook): node scripts/test-manual-schedule.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

for (const k of ['KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']) {
  delete process.env[k];
}

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = ['manual-schedule.json', 'schedule-snapshot.json', 'video-warehouses.json'].map((f) =>
  path.join(root, f)
);
const backups = new Map();
for (const f of files) {
  if (fs.existsSync(f)) {
    backups.set(f, fs.readFileSync(f));
    fs.rmSync(f);
  }
}

const { default: manualHandler } = await import('../api/schedule/manual/index.js');
const { default: removeHandler } = await import('../api/schedule/manual/remove.js');
const { default: scheduleHandler } = await import('../api/schedule.js');
const { default: sourceHandler } = await import('../api/source.js');
const { saveScheduleSnapshot } = await import('../lib/scheduleStore.js');

function call(handler, method, body) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) {
        this.headers[k] = v;
      },
      status(c) {
        this.statusCode = c;
        return this;
      },
      json(b) {
        resolve({ status: this.statusCode, body: b });
      },
    };
    Promise.resolve(handler({ method, body }, res)).catch(reject);
  });
}

const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const fbTime = now + 2 * DAY;
const farFuture = now + 45 * DAY; // ngoài cửa sổ 30 ngày
const past = now - 3 * DAY;

let failed = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n      ${e.message}`);
  }
}

try {
  // Snapshot FB giả: page P1 có 1 bài FB lúc fbTime, page P3 có 1 bài đã đăng gần đây.
  const { vnYmd, formatTimeVN } = await import('../lib/scheduleTime.js');
  await saveScheduleSnapshot({
    syncedAt: new Date().toISOString(),
    timezone: 'Asia/Ho_Chi_Minh',
    windowStart: '2026-01-01',
    windowEnd: '2026-01-31',
    pageCount: 2,
    pages: [
      {
        pageId: 'P1',
        pageName: 'Page Mẫu',
        error: null,
        scheduledCount: 1,
        pendingVideoCount: 0,
        pendingVideos: [],
        lastScheduledDay: vnYmd(new Date(fbTime * 1000)),
        lastScheduledDayLabel: 'x',
        slots: [formatTimeVN(fbTime)],
        postsByDay: {
          [vnYmd(new Date(fbTime * 1000))]: [
            {
              id: 'P1_fb1',
              time: formatTimeVN(fbTime),
              scheduledPublishTime: fbTime,
              messagePreview: 'Bài từ Facebook',
              permalink: null,
            },
          ],
        },
        recentPublishedUnix: [past],
      },
    ],
  });

  const body = {
    pageId: 'P2',
    pageName: 'Page MBS',
    posts: [
      { key: 'p2-a', scheduledAt: now + DAY, scheduledLocal: '2026-01-02T10:00:00+07:00', caption: 'Bài A\ndòng 2', sourceId: 'vid1' },
      { key: 'p2-b', scheduledAt: farFuture, scheduledLocal: '2026-02-20T21:00:00+07:00', caption: 'Bài B (tháng sau)', sourceId: '' },
    ],
  };

  await t('POST manual (2 posts) -> saved 2', async () => {
    const r = await call(manualHandler, 'POST', body);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true, saved: 2 });
  });

  await t('GET schedule: page mới có scheduledCount +2, source mbs, kể cả ngoài cửa sổ', async () => {
    const r = await call(scheduleHandler, 'GET');
    assert.equal(r.status, 200);
    const page = r.body.pages.find((p) => p.pageId === 'P2');
    assert.ok(page, 'thiếu page P2');
    assert.equal(page.scheduledCount, 2);
    const posts = Object.values(page.postsByDay).flat();
    assert.equal(posts.length, 2);
    assert.ok(posts.every((p) => p.source === 'mbs'));
    assert.equal(page.lastScheduledDay, vnYmd(new Date(farFuture * 1000)));
    assert.equal(posts.find((p) => p.id === 'p2-a').messagePreview, 'Bài A');
    assert.ok(!('recentPublishedUnix' in page));
  });

  await t('POST lại cùng body -> không trùng', async () => {
    const r = await call(manualHandler, 'POST', body);
    assert.deepEqual(r.body, { ok: true, saved: 2 });
    const g = await call(manualHandler, 'GET');
    assert.equal(g.body.items.length, 2);
    assert.equal(g.body.items[0].pageId, 'P2');
    assert.ok(Number.isInteger(g.body.items[0].createdAt));
  });

  await t('Khử trùng ±10 phút với bài FB (scheduled) trên cùng page', async () => {
    await call(manualHandler, 'POST', {
      pageId: 'P1',
      pageName: 'Page Mẫu',
      posts: [
        { key: 'p1-dup', scheduledAt: fbTime + 9 * 60, scheduledLocal: '', caption: 'trùng', sourceId: '' },
        { key: 'p1-keep', scheduledAt: fbTime + 11 * 60, scheduledLocal: '', caption: 'khác giờ', sourceId: '' },
      ],
    });
    const r = await call(scheduleHandler, 'GET');
    const page = r.body.pages.find((p) => p.pageId === 'P1');
    const ids = Object.values(page.postsByDay).flat().map((p) => p.id);
    assert.ok(!ids.includes('p1-dup'));
    assert.ok(ids.includes('p1-keep'));
    assert.equal(page.scheduledCount, 2);
  });

  await t('Khử trùng với bài FB đã đăng (published time); bài quá khứ không khớp được giữ', async () => {
    await call(manualHandler, 'POST', {
      pageId: 'P1',
      pageName: 'Page Mẫu',
      posts: [
        { key: 'p1-pub-dup', scheduledAt: past + 5 * 60, scheduledLocal: '', caption: '', sourceId: '' },
        { key: 'p1-past', scheduledAt: past - 3 * 3600, scheduledLocal: '', caption: 'quá khứ', sourceId: '' },
      ],
    });
    const r = await call(scheduleHandler, 'GET');
    const ids = Object.values(r.body.pages.find((p) => p.pageId === 'P1').postsByDay)
      .flat()
      .map((p) => p.id);
    assert.ok(!ids.includes('p1-pub-dup'));
    assert.ok(ids.includes('p1-past'));
  });

  await t('Validate: thiếu pageId / posts rỗng / scheduledAt sai -> 400', async () => {
    assert.equal((await call(manualHandler, 'POST', { posts: [{ key: 'x', scheduledAt: 1 }] })).status, 400);
    assert.equal((await call(manualHandler, 'POST', { pageId: 'P', posts: [] })).status, 400);
    for (const bad of [0, -5, 1.5, '1700000000', 1700000000000]) {
      const r = await call(manualHandler, 'POST', { pageId: 'P', posts: [{ key: 'x', scheduledAt: bad }] });
      assert.equal(r.status, 400, `scheduledAt=${bad}`);
    }
    const g = await call(manualHandler, 'GET');
    assert.ok(!g.body.items.some((i) => i.pageId === 'P'));
  });

  await t('remove 1 key -> biến mất khỏi schedule + manual; key lạ vẫn ok', async () => {
    const r = await call(removeHandler, 'POST', { key: 'p2-a' });
    assert.deepEqual(r.body, { ok: true, removed: 1 });
    const again = await call(removeHandler, 'POST', { keys: ['p2-a', 'nope'] });
    assert.deepEqual(again.body, { ok: true, removed: 0 });
    const g = await call(manualHandler, 'GET');
    assert.ok(!g.body.items.some((i) => i.key === 'p2-a'));
    const s = await call(scheduleHandler, 'GET');
    const page = s.body.pages.find((p) => p.pageId === 'P2');
    assert.equal(page.scheduledCount, 1);
    assert.ok(!Object.values(page.postsByDay).flat().some((p) => p.id === 'p2-a'));
  });

  await t('remove không có key -> 400 (không có xóa-toàn-bộ); DELETE không hỗ trợ', async () => {
    assert.equal((await call(removeHandler, 'POST', {})).status, 400);
    assert.equal((await call(removeHandler, 'POST', { keys: [] })).status, 400);
    assert.equal((await call(removeHandler, 'DELETE', {})).status, 405);
    const g = await call(manualHandler, 'GET');
    assert.ok(g.body.items.length > 0);
  });

  await t('GET /api/source vẫn hoạt động', async () => {
    const r = await call(sourceHandler, 'GET');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.ok(Array.isArray(r.body.items));
  });
} finally {
  for (const f of files) if (fs.existsSync(f)) fs.rmSync(f);
  for (const [f, buf] of backups) fs.writeFileSync(f, buf);
}

console.log(failed ? `\n${failed} test FAILED` : '\nAll tests passed');
process.exit(failed ? 1 : 0);
