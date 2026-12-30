import { getPages, pageMap, getMessengerUserDisplayName } from './facebook.js';
import { sendTelegram } from './telegram.js';
import { loadState, saveState, isMessageSeen, markMessageSeen } from './state.js';
import { formatNotifyDateTime, escapeTelegramHtml } from './format.js';

function messageLabel(msg) {
  if (msg.text) return msg.text;
  if (msg.attachments?.length) {
    const types = [...new Set(msg.attachments.map((a) => a.type).filter(Boolean))];
    if (types.length) return `[${types.join(', ')}]`;
  }
  return '[Hình ảnh / File / Sticker]';
}

export async function handlePageMessagingWebhook(body) {
  if (body.object !== 'page') {
    console.log('[Webhook] ignored object', body?.object);
    return;
  }

  const entryCount = body.entry?.length ?? 0;
  let messagingCount = 0;
  let standbyCount = 0;
  for (const e of body.entry || []) {
    messagingCount += e.messaging?.length || 0;
    standbyCount += e.standby?.length || 0;
  }
  console.log(
    '[Webhook] page entries',
    entryCount,
    'messaging',
    messagingCount,
    'standby',
    standbyCount
  );

  // Ưu tiên cache Redis; nếu hết TTL thì refresh một lần (cần page token / tên page).
  let pages = await getPages({ cacheOnly: true });
  if (!pages.length) {
    console.warn('[Webhook] pages cache empty — refreshing from Graph');
    pages = await getPages();
  }
  const pagesById = pageMap(pages);

  const state = await loadState();
  let dirty = false;

  for (const entry of body.entry || []) {
    const pageName = pagesById.get(String(entry.id))?.name || `Page ${entry.id}`;

    const page = pagesById.get(String(entry.id));

    const events = [
      ...(entry.messaging || []).map((event) => ({ event, channel: 'messaging' })),
      ...(entry.standby || []).map((event) => ({ event, channel: 'standby' })),
    ];

    for (const { event, channel } of events) {
      const msg = event.message;
      if (!msg) continue;
      if (msg.is_echo) {
        console.log('[Webhook] skip echo mid', msg.mid, 'channel', channel);
        continue;
      }
      if (!msg.mid) {
        console.log('[Webhook] skip no mid channel', channel, 'sender', event.sender?.id);
        continue;
      }
      if (isMessageSeen(state, msg.mid)) {
        console.log('[Webhook] skip seen mid', msg.mid);
        continue;
      }

      const text = messageLabel(msg);
      const senderId = event.sender?.id || 'unknown';
      if (channel === 'standby') {
        console.log('[Webhook] standby inbound mid', msg.mid, 'sender', senderId, 'page', entry.id);
      }

      let senderLabel = senderId;
      if (senderId !== 'unknown') {
        if (!page?.access_token) {
          console.warn('[Webhook] no page access_token — cannot resolve sender name for page', entry.id);
        } else {
          const displayName = await Promise.race([
            getMessengerUserDisplayName(senderId, page.access_token, page.id),
            new Promise((resolve) => setTimeout(() => resolve(null), 6000)),
          ]);
          if (displayName) senderLabel = displayName;
          else if (senderLabel === senderId) {
            console.warn('[Webhook] sender name unresolved for PSID', senderId, 'page', entry.id);
          }
        }
      }

      const senderLine =
        senderLabel === senderId
          ? `Từ <code>${escapeTelegramHtml(senderId)}</code>:`
          : `Từ <b>${escapeTelegramHtml(senderLabel)}</b>:`;

      try {
        await sendTelegram(
          `💬 <b>[${escapeTelegramHtml(pageName)}]</b> Tin nhắn mới\n` +
            `🕐 ${formatNotifyDateTime()}\n` +
            `${senderLine}\n"${escapeTelegramHtml(text)}"`
        );
        markMessageSeen(state, msg.mid);
        dirty = true;
      } catch (err) {
        console.error('[Webhook] Telegram notify failed for mid', msg.mid, err);
      }
    }
  }

  if (dirty) await saveState(state);
}