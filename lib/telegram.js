import axios from 'axios';
import { TG_BOT_TOKEN, TG_CHAT_ID } from './config.js';
import { sanitizeTelegramText } from './format.js';

function telegramErrorDescription(err) {
  return err.response?.data?.description || err.message || String(err);
}

async function postSendMessage(payload) {
  await axios.post(`https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage`, payload, {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

export async function sendTelegram(text, chatId = TG_CHAT_ID) {
  if (!TG_BOT_TOKEN || !chatId) {
    console.warn('[TG] Missing TG_BOT_TOKEN or chat id, skip send.');
    return;
  }

  const safeText = sanitizeTelegramText(text);
  if (!safeText.trim()) {
    console.warn('[TG] Empty message after sanitize, skip send.');
    return;
  }

  const payload = {
    chat_id: chatId,
    text: safeText,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  };

  try {
    await postSendMessage(payload);
  } catch (err) {
    const desc = telegramErrorDescription(err);
    const retryPlain =
      desc.includes('UTF-8') ||
      desc.includes("can't parse") ||
      desc.includes('parse entities');

    if (!retryPlain) {
      throw err;
    }

    console.warn('[TG] HTML/UTF-8 rejected, retry plain:', desc);
    await postSendMessage({
      chat_id: chatId,
      text: safeText.replace(/<[^>]+>/g, ''),
      disable_web_page_preview: true,
    });
  }
}