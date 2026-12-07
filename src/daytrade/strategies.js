import { bollinger } from "../indicators/bollinger.js";
import { rsi } from "../indicators/rsi.js";
import { atr } from "../indicators/atr.js";
import { dayStartSec, weekdayOf, nySessionUtc } from "./time.js";
import {
  openPosition, exitHit, closePosition, finishPosition, aggregateBars, mulberry32, hashString, fmtPx, hhmm,
} from "./engine.js";
import { runManagedDay } from "./managed.js";

/**
 * The four day-trading robots. Each runner handles one coin for one UTC day:
 *
 *   ctx = { strategy, symbol, dayKey, bars, prevBars, daily, final, equity, acct, params }
 *     bars      5-minute candles of the day so far (all 288 when final)
 *     prevBars  5-minute candles of the previous day (indicator warm-up)
 *     daily     closed daily candles BEFORE this day (last one = yesterday)
 *     final     the day is over: anything still open closes at the last close
 *     equity    the robot's account at the start of the day (for sizing)
 *
 * and returns { trades, open, note }: closed trades, positions still open
 * (only when the day isn't final), and a plain-English note when it didn't
 * trade. Decisions use only candles that have already closed.
 */

const empty = (note) => ({ trades: [], open: [], note });

function runBreakout(ctx) {
  const { strategy, symbol, dayKey, bars, daily, final, equity, acct, params: p } = ctx;
  if (!bars.length) return empty("no data yet");
  if (daily.length < p.smaDays) return empty("not enough daily history");
  const prev = daily[daily.length - 1];
  const range = prev.high - prev.low;
  const dayOpen = bars[0].open;
  const avg = daily.slice(-p.smaDays).reduce((s, c) => s + c.close, 0) / p.smaDays;
  const side = dayOpen > avg ? "LONG" : dayOpen < avg ? "SHORT" : null;
  if (!side || !(range > 0)) return empty("no direction today");

  const long = side === "LONG";
  const trigger = long ? dayOpen + p.k * range : dayOpen - p.k * range;
  const stop = dayOpen;
  const cutoff = dayStartSec(dayKey) + p.lastEntryHourUtc * 3600;
  const why = `${long ? "Rose above" : "Fell below"} today's open ${fmtPx(dayOpen)} ${long ? "+" : "−"} 0.5 × yesterday's range ${fmtPx(range)} = ${fmtPx(trigger)}. ` +
    `Trend ${long ? "up" : "down"}: opened ${long ? "above" : "below"} the 5-day average ${fmtPx(avg)}.`;

  let pos = null;
  for (const bar of bars) {
    if (!pos) {
      if (bar.time >= cutoff) break;
      if (!(long ? bar.high >= trigger : bar.low <= trigger)) continue;
      const raw = long ? Math.max(bar.open, trigger) : Math.min(bar.open, trigger);
      pos = openPosition({ strategy, symbol, side, time: bar.time, rawEntry: raw, stop, equity, acct, why });
      if (!pos || pos.skipped) return empty(pos?.skipped || "could not size the trade");
      const ex = exitHit(pos, bar, true);
      if (ex) return { trades: [closePosition(pos, { time: bar.time, ...ex, acct })], open: [], note: null };
      continue;
    }
    const ex = exitHit(pos, bar);
    if (ex) return { trades: [closePosition(pos, { time: bar.time, ...ex, acct })], open: [], note: null };
  }
  if (pos) {
    const t = finishPosition(pos, bars[bars.length - 1], final, "end of day", acct);
    return t.open ? { trades: [], open: [t], note: null } : { trades: [t], open: [], note: null };
  }
  const passed = bars[bars.length - 1].time >= cutoff - 300;
  return empty(`${long ? "Long" : "Short"} trigger ${fmtPx(trigger)} ${final || passed ? "never reached" : "not reached yet"}`);
}

function runUsOpen(ctx) {
  const { strategy, symbol, dayKey, bars, final, equity, acct, params: p } = ctx;
  const wd = weekdayOf(dayKey);
  if (wd === 0 || wd === 6) return empty("weekend: no US session");
  const { open: sOpen, close: sClose } = nySessionUtc(dayKey);
  const rEnd = sOpen + p.rangeMinutes * 60;
  const rangeBars = bars.filter((b) => b.time >= sOpen && b.time < rEnd);
  if (rangeBars.length < p.rangeMinutes / 5) {
    return empty(final ? "opening range incomplete (missing data)" : `waiting for the US open (${hhmm(sOpen)} UTC)`);
  }
  const hi = Math.max(...rangeBars.map((b) => b.high));
  const lo = Math.min(...rangeBars.map((b) => b.low));
  const widthPct = ((hi - lo) / lo) * 100;
  if (widthPct < p.minRangePct || widthPct > p.maxRangePct) {
    return empty(`opening range ${widthPct.toFixed(2)}% wide, outside ${p.minRangePct}–${p.maxRangePct}%: skipped`);
  }

  const sess = bars.filter((b) => b.time >= rEnd && b.time < sClose);
  const sessionOver = sess.length > 0 && sess[sess.length - 1].time >= sClose - 300;
  let pos = null;
  let pending = null;
  for (const bar of sess) {
    if (pending) {
      const side = pending;
      pending = null;
      const raw = bar.open;
      const stop = side === "LONG" ? lo : hi;
      if (side === "LONG" ? raw <= stop : raw >= stop) return empty("opened back through the range after the signal: skipped");
      const target = side === "LONG" ? raw + p.targetR * (raw - stop) : raw - p.targetR * (stop - raw);
      const why = `First 5-minute close ${side === "LONG" ? "above" : "below"} the US opening range ${fmtPx(lo)}–${fmtPx(hi)} ` +
        `(first 30 min after 09:30 New York). Target ${p.targetR}R.`;
      pos = openPosition({ strategy, symbol, side, time: bar.time, rawEntry: raw, stop, target, equity, acct, why });
      if (!pos || pos.skipped) return empty(pos?.skipped || "could not size the trade");
    }
    if (pos) {
      const ex = exitHit(pos, bar);
      if (ex) return { trades: [closePosition(pos, { time: bar.time, ...ex, acct })], open: [], note: null };
      continue;
    }
    if (bar.close > hi) pending = "LONG";
    else if (bar.close < lo) pending = "SHORT";
  }
  if (pos) {
    const t = finishPosition(pos, sess[sess.length - 1], sessionOver || final, "US close", acct);
    return t.open ? { trades: [], open: [t], note: null } : { trades: [t], open: [], note: null };
  }
  if (pending) return empty("breakout on the session's last candle: no time left");
  return empty(sessionOver || final ? `no breakout of ${fmtPx(lo)}–${fmtPx(hi)}` : `watching the range ${fmtPx(lo)}–${fmtPx(hi)}`);
}

function runSnapback(ctx) {
  const { strategy, symbol, dayKey, bars, prevBars = [], final, equity, acct, params: p } = ctx;
  const all = aggregateBars([...prevBars, ...bars], 900);
  const dStart = dayStartSec(dayKey);
  const first = all.findIndex((b) => b.time >= dStart);
  if (first < 0) return empty("no 15-minute candles yet");
  const closes = all.map((b) => b.close);
  const bb = bollinger(closes, p.bbLen, p.bbMult);
  const r = rsi(closes, p.rsiLen);
  const a = atr(all, p.atrLen);
  const cutoff = dStart + p.lastEntryHourUtc * 3600;

  const trades = [];
  let pos = null;
  let pending = null;
  let pendingExit = null;
  let held = 0;
  let count = 0;
  let skipped = null;
  for (let i = first; i < all.length; i++) {
    const bar = all[i];
    if (pos && pendingExit) {
      trades.push(closePosition(pos, { time: bar.time, raw: bar.open, reason: pendingExit, acct }));
      pos = null;
      pendingExit = null;
    }
    if (pending && !pos) {
      const { side, atrAt, why } = pending;
      pending = null;
      const stop = side === "LONG" ? bar.open - p.stopAtr * atrAt : bar.open + p.stopAtr * atrAt;
      pos = openPosition({ strategy, symbol, side, time: bar.time, rawEntry: bar.open, stop, equity, acct, why });
      held = 0;
      if (pos?.skipped) {
        skipped = pos.skipped;
        pos = null;
      } else if (pos) count++;
    }
    if (pos) {
      held++;
      const ex = exitHit(pos, bar);
      if (ex) {
        trades.push(closePosition(pos, { time: bar.time, ...ex, acct }));
        pos = null;
      } else if (pos.side === "LONG" ? bar.close >= bb.basis[i] : bar.close <= bb.basis[i]) {
        pendingExit = "back to the average";
      } else if (held >= p.maxHoldBars) {
        pendingExit = "4-hour time limit";
      }
    }
    if (!pos && !pending && count < p.maxTrades && bar.time < cutoff && bb.lower[i] !== null && r[i] !== null && a[i] !== null) {
      if (bar.close < bb.lower[i] && r[i] < p.rsiLow) {
        pending = { side: "LONG", atrAt: a[i], why: `15-min candle closed at ${fmtPx(bar.close)}, below the lower Bollinger band ${fmtPx(bb.lower[i])}, RSI ${r[i].toFixed(0)}: oversold flush.` };
      } else if (bar.close > bb.upper[i] && r[i] > p.rsiHigh) {
        pending = { side: "SHORT", atrAt: a[i], why: `15-min candle closed at ${fmtPx(bar.close)}, above the upper Bollinger band ${fmtPx(bb.upper[i])}, RSI ${r[i].toFixed(0)}: overbought spike.` };
      }
    }
  }
  const open = [];
  if (pos) {
    const t = finishPosition(pos, all[all.length - 1], final, pendingExit || "end of day", acct, 900);
    (t.open ? open : trades).push(t);
  }
  return { trades, open, note: trades.length || open.length ? null : skipped || (final ? "no flush or spike today" : "no setup yet") };
}

function runCoinFlip(ctx) {
  const { strategy, symbol, dayKey, bars, daily, final, equity, acct, params: p } = ctx;
  if (!daily.length) return empty("not enough daily history");
  const rng = mulberry32(hashString(`${dayKey}|${symbol}|coinflip`));
  const slots = (p.lastHourUtc - p.firstHourUtc) * 12;
  const entryTime = dayStartSec(dayKey) + p.firstHourUtc * 3600 + Math.floor(rng() * slots) * 300;
  const side = rng() < 0.5 ? "LONG" : "SHORT";
  const prev = daily[daily.length - 1];
  const dist = 0.5 * (prev.high - prev.low);
  const idx = bars.findIndex((b) => b.time >= entryTime);
  if (idx < 0) return empty(final ? "entry candle missing" : `flips ${side.toLowerCase()} at ${hhmm(entryTime)} UTC`);
  if (!(dist > 0)) return empty("no range yesterday");

  const raw = bars[idx].open;
  const stop = side === "LONG" ? raw - dist : raw + dist;
  const why = `Random ${side.toLowerCase()} at ${hhmm(bars[idx].time)} UTC (seeded coin flip), stop 0.5 × yesterday's range away.`;
  const pos = openPosition({ strategy, symbol, side, time: bars[idx].time, rawEntry: raw, stop, equity, acct, why });
  if (!pos || pos.skipped) return empty(pos?.skipped || "could not size the trade");
  for (let i = idx; i < bars.length; i++) {
    const ex = exitHit(pos, bars[i]);
    if (ex) return { trades: [closePosition(pos, { time: bars[i].time, ...ex, acct })], open: [], note: null };
  }
  const t = finishPosition(pos, bars[bars.length - 1], final, "end of day", acct);
  return t.open ? { trades: [], open: [t], note: null } : { trades: [t], open: [], note: null };
}

export const RUNNERS = { vb: runBreakout, orb: runUsOpen, mr: runSnapback, rnd: runCoinFlip, so: runManagedDay, tw: runManagedDay };

export function runStrategyDay(strategy, ctx) {
  // Research variants reuse a robot's runner with different parameters (strategy.runner).
  const run = RUNNERS[strategy.runner || strategy.id];
  if (!run) throw new Error(`No runner for strategy ${strategy.id}`);
  return run({ ...ctx, strategy: strategy.id, params: strategy.params });
}
