import axios from 'axios';
import {
  GRAPH_VERSION,
  FB_LONG_USER_TOKEN,
  FB_APP_ID,
  FB_APP_SECRET,
  FB_VERIFY_TOKEN,
  TG_BOT_TOKEN,
} from './config.js';
import { getPages } from './facebook.js';
import { setTelegramBotCommands } from './telegramCommands.js';

const WEBHOOK_BASE = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
const PAGE_SUBSCRIBED_FIELDS =
  'messages,messaging_postbacks,message_deliveries,message_reads,standby,messaging_handovers';

function botToken() {
  return (process.env.TG_BOT_TOKEN || TG_BOT_TOKEN || '').trim();
}

function appAccessToken(appId) {
  const id = (FB_APP_ID || appId || '').trim();
  const secret = FB_APP_SECRET;
  if (id && secret) return `${id}|${secret}`;
  return FB_LONG_USER_TOKEN || null;
}

async function resolveAppId() {
  if (FB_APP_ID) return FB_APP_ID;
  const token = FB_LONG_USER_TOKEN;
  if (!token) return null;

  try {
    const dbg = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/debug_token`, {
      params: {
        input_token: token,
        access_token: appAccessToken() || token,
      },
    });
    return dbg.data?.data?.app_id || null;
  } catch {
    return null;
  }
}

export async function getFacebookTokenScopes() {
  const token = FB_LONG_USER_TOKEN;
  if (!token) return { ok: false, reason: 'Missing FB_LONG_USER_TOKEN' };

  try {
    const dbg = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/debug_token`, {
      params: {
        input_token: token,
        access_token: appAccessToken() || token,
      },
    });
    const data = dbg.data?.data || {};
    const scopes = data.scopes || [];
    const hasBusinessManagement = scopes.includes('business_management');
    return {
      ok: true,
      appId: data.app_id,
      isValid: data.is_valid,
      scopes,
      hasBusinessManagement,
      expiresAt: data.expires_at,
      hint: hasBusinessManagement
        ? undefined
        : 'Thêm quyền business_management khi tạo token — /me/accounts không trả page gắn Meta Business Suite.',
    };
  } catch (e) {
    const err = e.response?.data?.error || { message: e.message };
    return { ok: false, error: err, hint: 'Set FB_APP_ID + FB_APP_SECRET on Vercel for reliable webhook setup' };
  }
}

export async function getFacebookAppSubscriptions(appId) {
  const id = appId || (await resolveAppId());
  if (!id) return { ok: false, reason: 'Could not resolve app id' };
  const accessToken = appAccessToken(id);
  if (!accessToken) return { ok: false, reason: 'No access token for subscriptions API' };

  try {
    const res = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/${id}/subscriptions`, {
      params: { access_token: accessToken },
    });
    return { ok: true, appId: id, data: res.data?.data || [] };
  } catch (e) {
    const err = e.response?.data?.error || { message: e.message };
    return { ok: false, appId: id, error: err };
  }
}

export async function diagnoseTelegramToken() {
  const token = botToken();
  if (!token) return { present: false, shapeOk: false };
  const shapeOk = /^\d+:[A-Za-z0-9_-]+$/.test(token);
  try {
    const res = await axios.get(`https://api.telegram.org/bot${token}/getMe`);
    return { present: true, shapeOk, ok: res.data?.ok, username: res.data?.result?.username };
  } catch (e) {
    const d = e.response?.data;
    return {
      present: true,
      shapeOk,
      ok: false,
      httpStatus: e.response?.status,
      description: d?.description,
      errorCode: d?.error_code,
    };
  }
}

export async function setTelegramWebhook() {
  const token = botToken();
  if (!token || !WEBHOOK_BASE) {
    throw new Error('Missing TG_BOT_TOKEN or PUBLIC_BASE_URL');
  }
  const url = `${WEBHOOK_BASE}/telegram`;
  const res = await axios.post(`https://api.telegram.org/bot${token}/setWebhook`, {
    url,
    allowed_updates: ['message'],
  });
  return { url, ...res.data };
}

export async function registerTelegramBotCommands() {
  return setTelegramBotCommands();
}

export async function verifyFacebookCallbackReachable() {
  if (!FB_VERIFY_TOKEN || !WEBHOOK_BASE) {
    throw new Error('Missing FB_VERIFY_TOKEN or PUBLIC_BASE_URL');
  }
  const challenge = 'webhook-setup-ping';
  const res = await axios.get(`${WEBHOOK_BASE}/webhook`, {
    params: {
      'hub.mode': 'subscribe',
      'hub.verify_token': FB_VERIFY_TOKEN,
      'hub.challenge': challenge,
    },
    validateStatus: () => true,
  });
  return {
    ok: res.status === 200 && String(res.data) === challenge,
    status: res.status,
    body: String(res.data).slice(0, 80),
  };
}

async function subscribeOnePage(page) {
  const res = await axios.post(
    `https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/subscribed_apps`,
    null,
    {
      params: {
        subscribed_fields: PAGE_SUBSCRIBED_FIELDS,
        access_token: page.access_token,
      },
      timeout: 20_000,
    }
  );
  return { pageId: page.id, name: page.name, ok: true, data: res.data };
}

/** Đăng ký webhook tin nhắn Meta cho danh sách page (page mới bắt buộc phải subscribe). */
export async function subscribePages(pages, { concurrency = 8 } = {}) {
  const list = pages || [];
  const results = [];
  for (let i = 0; i < list.length; i += concurrency) {
    const chunk = list.slice(i, i + concurrency);
    const settled = await Promise.all(
      chunk.map(async (page) => {
        try {
          return await subscribeOnePage(page);
        } catch (e) {
          const err = e.response?.data?.error || { message: e.message };
          return { pageId: page.id, name: page.name, ok: false, error: err };
        }
      })
    );
    results.push(...settled);
  }
  return results;
}

export async function subscribeAllPages() {
  if (!FB_LONG_USER_TOKEN) throw new Error('Missing FB_LONG_USER_TOKEN');
  const pages = await getPages({ force: true });
  const results = await subscribePages(pages);
  const okCount = results.filter((r) => r.ok).length;
  return { pageCount: pages.length, subscribedOk: okCount, results };
}

export async function registerAppPageWebhook() {
  if (!FB_LONG_USER_TOKEN || !FB_VERIFY_TOKEN || !WEBHOOK_BASE) {
    throw new Error('Missing FB credentials or PUBLIC_BASE_URL');
  }

  const appId = await resolveAppId();
  if (!appId) {
    return {
      attempted: false,
      reason: 'Could not resolve app id — set FB_APP_ID on Vercel',
    };
  }

  const accessToken = appAccessToken(appId);
  if (!accessToken) {
    return { attempted: false, reason: 'No app/user token for subscriptions API' };
  }

  if (!FB_APP_SECRET) {
    console.warn('[setup] FB_APP_SECRET missing — app webhook subscription may fail; add App Secret from Meta → Settings → Basic');
  }

  try {
    const res = await axios.post(
      `https://graph.facebook.com/${GRAPH_VERSION}/${appId}/subscriptions`,
      null,
      {
        params: {
          object: 'page',
          callback_url: `${WEBHOOK_BASE}/webhook`,
          verify_token: FB_VERIFY_TOKEN,
          fields: PAGE_SUBSCRIBED_FIELDS,
          access_token: accessToken,
        },
      }
    );
    return { attempted: true, ok: true, appId, usedAppSecret: Boolean(FB_APP_SECRET), data: res.data };
  } catch (e) {
    const err = e.response?.data?.error || { message: e.message };
    return {
      attempted: true,
      ok: false,
      appId,
      usedAppSecret: Boolean(FB_APP_SECRET),
      error: err,
      hint: 'Add FB_APP_ID + FB_APP_SECRET on Vercel, redeploy, then call /api/setup-webhooks again',
    };
  }
}

export async function getTelegramWebhookInfo() {
  const token = botToken();
  if (!token) throw new Error('Missing TG_BOT_TOKEN');
  const res = await axios.get(`https://api.telegram.org/bot${token}/getWebhookInfo`);
  return res.data;
}

/** View milestones: không có webhook Meta — chỉ qua cron gọi GET/POST /api/cron/check-views */
export async function probeViewCronEndpoint() {
  if (!WEBHOOK_BASE) {
    return { ok: false, reason: 'Missing PUBLIC_BASE_URL' };
  }

  const cronSecret = (process.env.CRON_SECRET || '').trim();
  const url = `${WEBHOOK_BASE}/api/cron/check-views`;
  const headers = cronSecret ? { Authorization: `Bearer ${cronSecret}` } : {};

  try {
    const res = await axios.get(url, {
      headers,
      validateStatus: () => true,
      timeout: 55_000,
    });
    const body = res.data;
    return {
      ok: res.status === 200 && body?.ok === true,
      url,
      httpStatus: res.status,
      cronSecretConfigured: Boolean(cronSecret),
      skipped: body?.skipped,
      hitCount: body?.hitCount,
      hint:
        'Facebook không webhook view. Cron: config/viewScanCron.json (7h–23h Asia/Ho_Chi_Minh). GitHub Actions hoặc cron-job.org + Bearer CRON_SECRET.',
      error: res.status !== 200 ? body?.error || body : undefined,
    };
  } catch (e) {
    return {
      ok: false,
      url,
      cronSecretConfigured: Boolean(cronSecret),
      error: e.response?.data?.error?.message || e.message,
    };
  }
}