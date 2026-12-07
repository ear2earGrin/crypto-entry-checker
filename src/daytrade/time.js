// UTC-day and New York session helpers. Pure and deterministic: US daylight
// saving is computed from the calendar rule rather than the host's timezone
// database, so the Mac, CI and the browser all agree.

export const DAY_SEC = 86400;

export function dayStartSec(key) {
  const [y, m, d] = key.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 1000;
}

export const dayKeyOf = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);
export const addDays = (key, n) => dayKeyOf(dayStartSec(key) + n * DAY_SEC);
export const weekdayOf = (key) => new Date(dayStartSec(key) * 1000).getUTCDay(); // 0 = Sunday
export const hourUtc = (sec) => Math.floor((((sec % DAY_SEC) + DAY_SEC) % DAY_SEC) / 3600);

/** Days from `from` to `to` inclusive, as YYYY-MM-DD keys. */
export function dayRange(from, to) {
  const out = [];
  for (let k = from; k <= to; k = addDays(k, 1)) out.push(k);
  return out;
}

/**
 * US daylight saving time: from the second Sunday of March to the first
 * Sunday of November (the 02:00 switch never matters for a 09:30 open).
 */
export function isUsDst(key) {
  const [y, m, d] = key.split("-").map(Number);
  if (m < 3 || m > 11) return false;
  if (m > 3 && m < 11) return true;
  const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const firstSunday = 1 + ((7 - firstDow) % 7);
  if (m === 3) return d >= firstSunday + 7;
  return d < firstSunday;
}

/** The New York stock-market session (09:30–16:00 local) for a date, in UTC seconds. */
export function nySessionUtc(key) {
  const offset = (isUsDst(key) ? 4 : 5) * 3600; // New York is UTC−4 in summer, UTC−5 in winter
  const start = dayStartSec(key);
  return { open: start + 9.5 * 3600 + offset, close: start + 16 * 3600 + offset };
}
