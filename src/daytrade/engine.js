import { DAY_SEC } from "./time.js";

/**
 * Fill, sizing and cost mechanics shared by every day-trading robot.
 *
 * Conventions:
 *   - Prices are Binance spot 5-minute candles, standing in for the perpetual
 *     futures a day trader would actually use.
 *   - Every fill pays slippage; every side pays the taker fee.
 *   - A stop or target inside a candle fills at that price, unless the candle
 *     opened beyond it (a gap), in which case it fills at the open — worse for
 *     stops, sometimes better for targets.
 *   - If a candle touches both the stop and the target, the stop wins.
 */

const FUNDING_HOURS = [0, 8, 16];

/** Buying pays up, selling gets less. */
export function slipPx(price, side, isEntry, pct) {
  const buying = (side === "LONG") === isEntry;
  return price * (1 + ((buying ? 1 : -1) * pct) / 100);
}

/** Quantity that risks `riskPct` of equity between entry and stop, capped by notional. */
export function sizePosition({ equity, entry, stop, acct }) {
  const dist = Math.abs(entry - stop);
  if (!(dist > 0) || !(equity > 0) || !(entry > 0)) return null;
  const budget = (equity * acct.riskPct) / 100;
  const maxQty = (acct.maxNotionalX * equity) / entry;
  const qty = Math.min(budget / dist, maxQty);
  return { qty, riskUsd: qty * dist, capped: budget / dist > maxQty };
}

export const roundTripCostPct = (acct) => 2 * (acct.feePct + acct.slippagePct);

/** Why a stop is too close to be worth the costs, or null if it's fine. */
export function stopTooClose({ rawEntry, stop, acct }) {
  if (!acct.minStopCostMultiple) return null;
  const distPct = (Math.abs(rawEntry - stop) / rawEntry) * 100;
  const cost = roundTripCostPct(acct);
  return distPct < acct.minStopCostMultiple * cost
    ? `stop only ${distPct.toFixed(2)}% away: the ${cost.toFixed(2)}% round-trip costs would eat over a third of the risk, so it skipped`
    : null;
}

/** Returns the open position, { skipped: reason } when the stop is too close, or null if it can't be sized. */
export function openPosition({ strategy, symbol, side, time, rawEntry, stop, target = null, equity, acct, why }) {
  const tooClose = stopTooClose({ rawEntry, stop, acct });
  if (tooClose) return { skipped: tooClose };
  const size = sizePosition({ equity, entry: rawEntry, stop, acct });
  if (!size) return null;
  const entry = slipPx(rawEntry, side, true, acct.slippagePct);
  return {
    strategy, symbol, side, entryTime: time, rawEntry, entry, stop, target,
    qty: size.qty, riskUsd: size.riskUsd, capped: size.capped, notional: entry * size.qty, why,
  };
}

/**
 * Did this candle hit the stop or the target? `entryCandle` marks the candle a
 * stop-entry order filled inside: we can't know where its open was relative to
 * the fill, so a stop there fills at the stop price, never at the open.
 */
export function exitHit(pos, bar, entryCandle = false) {
  const long = pos.side === "LONG";
  if (long ? bar.low <= pos.stop : bar.high >= pos.stop) {
    const gapped = !entryCandle && (long ? bar.open < pos.stop : bar.open > pos.stop);
    return { raw: gapped ? bar.open : pos.stop, reason: gapped ? "gapped through stop" : "stop" };
  }
  if (pos.target !== null && pos.target !== undefined && (long ? bar.high >= pos.target : bar.low <= pos.target)) {
    const gapped = !entryCandle && (long ? bar.open > pos.target : bar.open < pos.target);
    return { raw: gapped ? bar.open : pos.target, reason: "target" };
  }
  return null;
}

/** Funding settlements (00/08/16 UTC) after the entry and up to the exit. */
export function fundingCrossings(fromSec, toSec) {
  let n = 0;
  for (let d = Math.floor(fromSec / DAY_SEC) * DAY_SEC; d <= toSec; d += DAY_SEC) {
    for (const h of FUNDING_HOURS) {
      const t = d + h * 3600;
      if (t > fromSec && t <= toSec) n++;
    }
  }
  return n;
}

export function closePosition(pos, { time, raw, reason, acct, open = false }) {
  const exit = slipPx(raw, pos.side, false, acct.slippagePct);
  const dir = pos.side === "LONG" ? 1 : -1;
  const gross = dir * (exit - pos.entry) * pos.qty;
  const fees = ((pos.entry + exit) * pos.qty * acct.feePct) / 100;
  const funding = (fundingCrossings(pos.entryTime, time) * pos.notional * acct.fundingPct) / 100;
  const slippage = (Math.abs(pos.entry - pos.rawEntry) + Math.abs(exit - raw)) * pos.qty;
  const pnl = gross - fees - funding;
  return {
    ...pos, exitTime: time, rawExit: raw, exit, reason, open,
    gross, fees, funding, slippage, pnl, r: pos.riskUsd > 0 ? pnl / pos.riskUsd : null,
  };
}

/**
 * End of the candles we have: close at the last close if the day (or session)
 * is over, otherwise report the position as still open, marked to market.
 * The time is the end of that candle (23:59:59 for a day-end close), so a
 * midnight close never pays the next day's 00:00 funding.
 */
export function finishPosition(pos, lastBar, over, reason, acct, barSec = 300) {
  return closePosition(pos, { time: lastBar.time + barSec - 1, raw: lastBar.close, reason: over ? reason : "still open", acct, open: !over });
}

/** Groups 5-minute candles into `sizeSec` candles; incomplete groups are dropped. */
export function aggregateBars(bars, sizeSec) {
  const per = sizeSec / 300;
  const out = [];
  let cur = null;
  let count = 0;
  for (const b of bars) {
    const t = Math.floor(b.time / sizeSec) * sizeSec;
    if (!cur || cur.time !== t) {
      if (cur && count === per) out.push(cur);
      cur = { time: t, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume || 0 };
      count = 1;
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume || 0;
      count++;
    }
  }
  if (cur && count === per) out.push(cur);
  return out;
}

/** Small deterministic RNG, so the coin flip replays identically. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a 32-bit hash. */
export function hashString(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function fmtPx(x) {
  if (!Number.isFinite(x)) return "–";
  if (x >= 1000) return x.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (x >= 10) return x.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return x.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

export const hhmm = (sec) => new Date(sec * 1000).toISOString().slice(11, 16);
