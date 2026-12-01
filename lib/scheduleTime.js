const TZ = 'Asia/Ho_Chi_Minh';

/** YYYY-MM-DD theo giờ Việt Nam. */
export function vnYmd(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(date);
}

export function addDaysYmd(ymd, days) {
  const dt = new Date(`${ymd}T12:00:00+07:00`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return vnYmd(dt);
}

/** Unix giây: 00:00:00 ngày ymd (VN, UTC+7). */
export function ymdStartUnix(ymd) {
  return Math.floor(new Date(`${ymd}T00:00:00+07:00`).getTime() / 1000);
}

/** Unix giây: 23:59:59 ngày ymd (VN). */
export function ymdEndUnix(ymd) {
  return Math.floor(new Date(`${ymd}T23:59:59+07:00`).getTime() / 1000);
}

export function formatTimeVN(unixSec) {
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: TZ,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(unixSec * 1000));
}

export function formatDateVN(unixSec) {
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: TZ,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(new Date(unixSec * 1000));
}

/** Cửa sổ đồng bộ: từ 00:00 hôm nay đến hết ngày +30 (VN). */
export function scheduleWindowBounds() {
  const startYmd = vnYmd();
  const endYmd = addDaysYmd(startYmd, 30);
  return {
    startYmd,
    endYmd,
    startUnix: ymdStartUnix(startYmd),
    endUnix: ymdEndUnix(endYmd),
  };
}