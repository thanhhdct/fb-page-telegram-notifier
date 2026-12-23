# FB Page → Telegram Notifier

Gửi Telegram khi **có tin nhắn mới** trên Page hoặc khi bài viết chạm mốc **100 / 200 / 500 / 1K / 5K / 10K, rồi 20K–200K (bước 10K)** (`post_media_view`).

Hỗ trợ **deploy Vercel** (serverless + Cron) hoặc chạy local bằng Express.

## Yêu cầu

- Node.js 18+
- [Meta App](https://developers.facebook.com/) (Page / Messenger)
- Bot Telegram ([@BotFather](https://t.me/BotFather))
- **Vercel:** [Upstash Redis](https://vercel.com/marketplace?category=storage&search=redis) (lưu `state` + lock quét view)

## Biến môi trường

| Biến | Mô tả |
|------|--------|
| `FB_LONG_USER_TOKEN` | User access token dài hạn — cần `pages_show_list` và **`business_management`** (page gắn MBS) |
| `FB_BUSINESS_IDS` | (Tuỳ chọn) ID Business Manager, phân cách `,` — khi `/me/businesses` không đủ |
| `FB_APP_ID` | App ID (Meta → Settings → Basic) |
| `FB_APP_SECRET` | App Secret — bắt buộc để tự đăng ký webhook qua `/api/setup-webhooks` |
| `FB_VERIFY_TOKEN` | Token verify webhook Meta |
| `TG_BOT_TOKEN` | Token bot Telegram |
| `TG_CHAT_ID` | Chat nhận thông báo |
| `PUBLIC_BASE_URL` | `https://<app>.vercel.app` — dùng set webhook Telegram |
| `CRON_SECRET` | Bảo vệ route cron (Vercel tự gửi `Bearer` khi chạy cron) |

Redis: Vercel **Marketplace → Upstash Redis** → Connect project → `UPSTASH_REDIS_REST_*` tự gán.

## Deploy Vercel (khuyến nghị)

1. Import repo [thanhhdct/fb-page-telegram-notifier](https://github.com/thanhhdct/fb-page-telegram-notifier) trên [vercel.com](https://vercel.com).
2. **Storage → Create Database → KV** → Connect vào project.
3. **Settings → Environment Variables:** các biến ở trên + `CRON_SECRET` (chuỗi ngẫu nhiên).
4. Deploy.
5. Facebook webhook: `https://<app>.vercel.app/webhook`
6. Telegram:

```bash
# .env: PUBLIC_BASE_URL + TG_BOT_TOKEN
npm run telegram:set-webhook
```

### Endpoint

| Path | Việc |
|------|------|
| `GET/POST /webhook` | Verify + tin nhắn Page (Meta) |
| `POST /telegram` | Lệnh bot (`/check`, `/start`) |
| `GET /health` | Kiểm tra nhanh |
| `/api/cron/check-views` | Quét mốc view (Cron) |

**View không có webhook Facebook** — chỉ tin nhắn Page dùng `/webhook`. Mốc view cần **gọi định kỳ** API quét:

`GET https://<app>.vercel.app/api/cron/check-views`  
Header: `Authorization: Bearer <CRON_SECRET>`

**Khuyến nghị (Vercel Hobby):** GitHub Actions trong repo (`.github/workflows/check-views.yml`), 7h–23h giờ VN, mỗi 30 phút. Thêm **Repository variable** PUBLIC_BASE_URL và **secret** CRON_SECRET:

- `PUBLIC_BASE_URL` = `https://<app>.vercel.app`
- `CRON_SECRET` = giống biến trên Vercel

Sau khi push workflow lên GitHub, vào **Actions → Scan view milestones → Run workflow** để thử.

Hoặc [cron-job.org](https://cron-job.org) với URL + header trên. Gói **Vercel Pro** có thể thêm `crons` trong `vercel.json` (đã bỏ trên Hobby).

## Chạy local

```bash
cp .env.example .env
npm install
npm start          # Express + interval (không cần KV, dùng state.json)
npm run vercel:dev # Giống production serverless
```

## Facebook Webhook (tin nhắn Messenger tới Page)

**Lưu ý:** Chỉ bắt **tin nhắn inbox Messenger** của Page, không phải comment bài viết.

1. Vercel: thêm `FB_APP_ID`, `FB_APP_SECRET`, redeploy.
2. Gọi một lần (dùng `WEBHOOK_SETUP_KEY` hoặc `CRON_SECRET` trên Vercel):

   `POST https://<app>.vercel.app/api/setup-webhooks?key=<WEBHOOK_SETUP_KEY>`

3. Kiểm tra JSON trả về: `facebook.verifyEndpoint.ok === true`, `facebook.appSubscription.ok === true`, `facebook.pages` phần lớn `ok: true`.

Hoặc thủ công trên Meta: App → **Webhooks** → **Page** → Callback `https://<host>/webhook`, verify token = `FB_VERIFY_TOKEN`, subscribe **messages**, rồi subscribe app cho từng Page.

## Lệnh Telegram

- `/check` — quét mốc view ngay (theo VIEW_MILESTONES)n Telegram  
- `/start` — hướng dẫn

## License

MIT
