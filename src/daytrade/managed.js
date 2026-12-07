import { bollinger } from "../indicators/bollinger.js";
import { rsi } from "../indicators/rsi.js";
import { atr } from "../indicators/atr.js";
import { dayStartSec } from "./time.js";
import { slipPx, sizePosition, stopTooClose, aggregateBars, fmtPx } from "./engine.js";

/**
 * Managed positions for the Scale-Out and Two-Way robots: entries identical
 * to the Breakout Bot, but each trade ("leg") is scaled out in thirds, its
 * stop moves into profit, the last third trails and may be held for days,
 * and the Two-Way robot can hold an opposite leg on the same coin.
 *
 * Accounting: every fill pays fee + slippage on its own quantity; funding is
 * charged on the open quantity at each 00/08/16 UTC settlement. A leg's
 * `realized` is the cash it has produced so far (entry fee, partial exits,
 * funding). Open legs are marked to market at the last close (`markPnl`,
 * including the exit costs), so the account curve never hides an open loss:
 *   end-of-day equity = start + realized today + marks at the close − marks carried in
 */

const FUNDING_EVERY = 8 * 3600;
const COSTS = (acct) => 2 * (acct.feePct + acct.slippagePct); // round trip, %

export function openLeg({ kind, strategy, symbol, side, time, rawEntry, stop, target = null, riskFraction = 1, equity, acct, why, dayKey }) {
  const tooClose = stopTooClose({ rawEntry, stop, acct });
  if (tooClose) return { skipped: tooClose };
  const size = sizePosition({ equity, entry: rawEntry, stop, acct: { ...acct, riskPct: acct.riskPct * riskFraction } });
  if (!size) return null;
  const entry = slipPx(rawEntry, side, true, acct.slippagePct);
  const fee = (entry * size.qty * acct.feePct) / 100;
  return {
    kind, strategy, symbol, side, open: true, openedDay: dayKey, days: 1,
    entryTime: time, rawEntry, entry, initialStop: stop, stop, target, riskDist: Math.abs(rawEntry - stop),
    qty0: size.qty, qty: size.qty, riskUsd: size.riskUsd, capped: size.capped, notional: entry * size.qty,
    tp1Done: false, tp2Done: false, best: null, counterUsed: false, expiresAt: null,
    realized: -fee, fees: fee, slippage: Math.abs(entry - rawEntry) * size.qty, funding: 0,
    fills: [], why, markPnl: 0,
  };
}

/**
 * Sells (or buys back) `qty` of a leg at `raw`; returns the cash it produced.
 * `maker`: a resting limit order — fills at exactly its price, pays the maker
 * fee and no slippage. Everything else is a market/stop order (taker + slippage).
 */
export function exitPart(leg, { qty, raw, time, reason, acct, maker = false }) {
  const q = Math.min(qty, leg.qty);
  const px = maker ? raw : slipPx(raw, leg.side, false, acct.slippagePct);
  const dir = leg.side === "LONG" ? 1 : -1;
  const fee = (px * q * (maker ? (acct.makerFeePct ?? acct.feePct) : acct.feePct)) / 100;
  const cash = dir * (px - leg.entry) * q - fee;
  leg.realized += cash;
  leg.fees += fee;
  leg.slippage += Math.abs(raw - px) * q;
  leg.qty -= q;
  leg.fills.push({ time, qty: q, price: px, reason, pnl: cash });
  if (leg.qty <= leg.qty0 * 1e-9) {
    leg.qty = 0;
    leg.open = false;
    leg.exitTime = time;
    leg.exit = px;
    leg.reason = reason;
    leg.markPnl = 0;
    leg.pnl = leg.realized;
    leg.r = leg.riskUsd > 0 ? leg.realized / leg.riskUsd : null;
  }
  return cash;
}

export function chargeFunding(leg, acct) {
  const cost = (leg.qty * leg.entry * acct.fundingPct) / 100;
  leg.realized -= cost;
  leg.funding += cost;
  return -cost;
}

/** What closing the rest of the leg at `price` would add, after exit costs. */
export function markLeg(leg, price, acct) {
  const px = slipPx(price, leg.side, false, acct.slippagePct);
  const dir = leg.side === "LONG" ? 1 : -1;
  leg.markPnl = dir * (px - leg.entry) * leg.qty - (px * leg.qty * acct.feePct) / 100;
  leg.lastPrice = price;
  return leg.markPnl;
}

const stopReason = (leg) => (leg.kind === "counter" ? "stop" : leg.tp2Done ? "trailing stop" : leg.tp1Done ? "breakeven stop" : "stop");

/**
 * One coin, one UTC day, for a managed robot. ctx as in strategies.js plus
 * `carry`: this robot's legs on this coin still open from earlier days.
 * Returns { trades (legs that finished today), open (legs still open),
 * realized, markStart, markEnd, note }.
 */
export function runManagedDay(ctx) {
  const { strategy, symbol, dayKey, bars, prevBars = [], daily, final, equity, acct, params: p, carry = [] } = ctx;
  const hedge = !!p.hedge;
  const legs = carry.map((l) => ({ ...JSON.parse(JSON.stringify(l)), days: (l.days || 1) + 1 }));
  const markStart = legs.reduce((s, l) => s + (l.markPnl || 0), 0);
  let realized = 0;
  const closed = new Set();
  const notes = [];

  // Today's breakout plan, identical to the Breakout Bot, with the research
  // variants' optional filters: the 20-day trend must agree (trendDays) and/or
  // yesterday must be the quietest of the last 7 days (nr7, Crabel's NR7).
  let plan = null;
  const needDays = Math.max(p.smaDays, p.trendDays || 0, p.nr7 ? 7 : 0, p.runnerTrail === "donchian10d" ? 10 : 0);
  const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
  if (!bars.length) notes.push("no data yet");
  else if (daily.length < needDays) notes.push("not enough daily history");
  else {
    const prev = daily[daily.length - 1];
    const range = prev.high - prev.low;
    const dayOpen = bars[0].open;
    const avg = mean(daily.slice(-p.smaDays).map((c) => c.close));
    let side = dayOpen > avg ? "LONG" : dayOpen < avg ? "SHORT" : null;
    if (side && p.trendDays) {
      const tAvg = mean(daily.slice(-p.trendDays).map((c) => c.close));
      if (side === "LONG" ? !(prev.close > tAvg) : !(prev.close < tAvg)) {
        notes.push(`against the ${p.trendDays}-day trend (average ${fmtPx(tAvg)}): no trade`);
        side = null;
      }
    }
    if (side && p.nr7) {
      const ranges = daily.slice(-7).map((c) => c.high - c.low);
      if (!(ranges[6] <= Math.min(...ranges.slice(0, 6)))) {
        notes.push("yesterday wasn't the quietest of the last 7 days (no NR7): no trade");
        side = null;
      }
    }
    if (!side || !(range > 0)) {
      if (!notes.length) notes.push("no direction today");
    } else {
      const long = side === "LONG";
      const trigger = long ? dayOpen + p.k * range : dayOpen - p.k * range;
      plan = {
        side, trigger, stop: dayOpen,
        why: `${long ? "Rose above" : "Fell below"} today's open ${fmtPx(dayOpen)} ${long ? "+" : "−"} 0.5 × yesterday's range ${fmtPx(range)} = ${fmtPx(trigger)}. ` +
          `Trend ${long ? "up" : "down"}: opened ${long ? "above" : "below"} the 5-day average ${fmtPx(avg)}. Managed: thirds at +1R and +2R, stop to breakeven, runner trails.`,
      };
    }
  }
  const cutoff = dayStartSec(dayKey) + p.lastEntryHourUtc * 3600;
  let entryDone = false;

  // Indicator series over yesterday + today (finished candles only).
  const all = [...prevBars, ...bars];
  const b15 = aggregateBars(all, 900);
  const c15 = b15.map((b) => b.close);
  const bb = bollinger(c15, p.bbLen, p.bbMult);
  const r15 = rsi(c15, p.rsiLen);
  const a15 = atr(b15, p.atrLen);
  const i15 = new Map(b15.map((b, i) => [b.time, i]));
  const b60 = aggregateBars(all, 3600);
  const a60 = atr(b60, p.trailAtrLen);
  const i60 = new Map(b60.map((b, i) => [b.time, i]));

  // Long-runner variant: runners that already banked +2R trail the 10-day low
  // of daily closes (the main swing system's exit), updated once a day.
  if (p.runnerTrail === "donchian10d" && daily.length >= 10) {
    const closes = daily.slice(-10).map((c) => c.close);
    const lo = Math.min(...closes);
    const hi = Math.max(...closes);
    for (const l of legs) {
      if (!l.open || l.kind !== "main" || !l.tp2Done) continue;
      if (l.side === "LONG" && lo > l.stop) l.stop = lo;
      if (l.side === "SHORT" && hi < l.stop) l.stop = hi;
    }
  }

  const pendingCounters = [];
  const pendingExits = [];

  for (const bar of bars) {
    const t = bar.time;

    if (t % FUNDING_EVERY === 0) for (const l of legs) if (l.open && l.entryTime < t) realized += chargeFunding(l, acct);

    while (pendingExits.length) {
      const l = pendingExits.shift();
      if (!l.open) continue;
      realized += exitPart(l, { qty: l.qty, raw: bar.open, time: t, reason: l.pendingReason, acct });
      closed.add(l);
    }
    while (pendingCounters.length) {
      const c = pendingCounters.shift();
      const stop = c.side === "LONG" ? bar.open - p.counterStopAtr * c.atr : bar.open + p.counterStopAtr * c.atr;
      const leg = openLeg({ kind: "counter", strategy, symbol, side: c.side, time: t, rawEntry: bar.open, stop, target: c.target, riskFraction: p.counterRiskFraction, equity, acct, why: c.why, dayKey });
      if (leg?.skipped) notes.push(`counter-trade skipped: ${leg.skipped}`);
      else if (leg) {
        leg.expiresAt = t + p.counterMaxHoldMin * 60;
        legs.push(leg);
        realized += leg.realized;
      }
    }

    let fresh = null;
    if (plan && !entryDone && t < cutoff) {
      const long = plan.side === "LONG";
      if (long ? bar.high >= plan.trigger : bar.low <= plan.trigger) {
        entryDone = true;
        const raw = long ? Math.max(bar.open, plan.trigger) : Math.min(bar.open, plan.trigger);
        const same = legs.filter((l) => l.open && l.kind === "main" && l.side === plan.side);
        if (same.length >= p.maxLegsPerCoin) {
          notes.push(`breakout skipped: already ${same.length} open ${plan.side.toLowerCase()} trades on ${symbol}`);
        } else {
          if (!hedge) {
            for (const l of legs.filter((x) => x.open && x.kind === "main" && x.side !== plan.side)) {
              realized += exitPart(l, { qty: l.qty, raw, time: t, reason: "closed by an opposite breakout", acct });
              closed.add(l);
            }
          }
          const leg = openLeg({ kind: "main", strategy, symbol, side: plan.side, time: t, rawEntry: raw, stop: plan.stop, equity, acct, why: plan.why, dayKey });
          if (leg?.skipped) notes.push(leg.skipped);
          else if (leg) {
            legs.push(leg);
            realized += leg.realized;
            fresh = leg;
          }
        }
      }
    }

    for (const l of legs) {
      if (!l.open) continue;
      const long = l.side === "LONG";
      const entryCandle = l === fresh;
      if (long ? bar.low <= l.stop : bar.high >= l.stop) {
        const gapped = !entryCandle && (long ? bar.open < l.stop : bar.open > l.stop);
        realized += exitPart(l, { qty: l.qty, raw: gapped ? bar.open : l.stop, time: t, reason: gapped ? `${stopReason(l)} (gap)` : stopReason(l), acct });
        closed.add(l);
        continue;
      }
      if (entryCandle) continue; // no targets inside the candle a stop-entry filled in
      // Market targets fill when touched (gap → at the open). Resting limit
      // targets (makerTargets) need price to trade 1bp through them, to allow
      // for queue position, and fill at exactly the limit price.
      const maker = !!p.makerTargets;
      const reached = (px) => (maker ? (long ? bar.high > px * 1.0001 : bar.low < px * 0.9999) : long ? bar.high >= px : bar.low <= px);
      const fillAt = (px) => (maker ? px : long ? Math.max(bar.open, px) : Math.min(bar.open, px));
      if (l.kind === "counter") {
        if (l.target !== null && reached(l.target)) {
          realized += exitPart(l, { qty: l.qty, raw: fillAt(l.target), time: t, reason: "target: back to the average", acct, maker });
          closed.add(l);
        }
        continue;
      }
      const dir = long ? 1 : -1;
      const tp = (m) => l.rawEntry + dir * m * l.riskDist;
      let newStop = null;
      if (!l.tp1Done && reached(tp(p.tp1R))) {
        realized += exitPart(l, { qty: l.qty0 * p.partial, raw: fillAt(tp(p.tp1R)), time: t, reason: `took 1/3 at +${p.tp1R}R`, acct, maker });
        l.tp1Done = true;
        newStop = l.entry * (1 + (dir * COSTS(acct)) / 100); // breakeven, costs included
      }
      if (l.tp1Done && !l.tp2Done && reached(tp(p.tp2R))) {
        realized += exitPart(l, { qty: l.qty0 * p.partial, raw: fillAt(tp(p.tp2R)), time: t, reason: `took 1/3 at +${p.tp2R}R`, acct, maker });
        l.tp2Done = true;
        l.best = tp(p.tp2R);
        newStop = tp(p.tp1R);
      }
      // Stop moves take effect from the next candle: inside one candle the order of highs and lows is unknown.
      if (newStop !== null) l.pendingStop = long ? Math.max(l.stop, newStop) : Math.min(l.stop, newStop);
    }
    for (const l of legs) {
      if (l.open && l.pendingStop !== undefined && l.pendingStop !== null) l.stop = l.pendingStop;
      l.pendingStop = null;
    }

    const end = t + 300;
    if (p.runnerTrail !== "donchian10d" && end % 3600 === 0) {
      const j = i60.get(end - 3600);
      if (j !== undefined && a60[j] !== null) {
        for (const l of legs) {
          if (!l.open || l.kind !== "main" || !l.tp2Done) continue;
          const long = l.side === "LONG";
          const c = b60[j].close;
          l.best = long ? Math.max(l.best ?? c, c) : Math.min(l.best ?? c, c);
          const trail = long ? l.best - p.trailAtrMult * a60[j] : l.best + p.trailAtrMult * a60[j];
          if (long ? trail > l.stop : trail < l.stop) l.stop = trail;
        }
      }
    }
    if (end % 900 === 0) {
      const k = i15.get(end - 900);
      if (hedge && k !== undefined && bb.upper[k] !== null && r15[k] !== null && a15[k] !== null && end < cutoff
          && !legs.some((x) => x.open && x.kind === "counter")) {
        const close15 = b15[k].close;
        for (const l of legs) {
          if (!l.open || l.kind !== "main" || !l.tp2Done || l.counterUsed) continue;
          const up = close15 > bb.upper[k] && r15[k] > p.rsiHigh;
          const down = close15 < bb.lower[k] && r15[k] < p.rsiLow;
          if (l.side === "LONG" ? up : down) {
            l.counterUsed = true;
            const side = l.side === "LONG" ? "SHORT" : "LONG";
            pendingCounters.push({
              side, atr: a15[k], target: bb.basis[k],
              why: `Counter-trade: the ${l.side.toLowerCase()} trade had banked two profits and price got stretched ` +
                `(15-min close ${fmtPx(close15)} ${up ? "above" : "below"} the Bollinger band ${fmtPx(up ? bb.upper[k] : bb.lower[k])}, RSI ${r15[k].toFixed(0)}). ` +
                `Opens a ${side.toLowerCase()} with half the risk, aiming back at the average ${fmtPx(bb.basis[k])}, while the runner stays open.`,
            });
            break;
          }
        }
      }
      for (const l of legs) {
        if (l.open && l.kind === "counter" && l.expiresAt !== null && end >= l.expiresAt && !pendingExits.includes(l)) {
          l.pendingReason = "4-hour time limit";
          pendingExits.push(l);
        }
      }
    }
  }

  const last = bars[bars.length - 1];
  const open = [];
  for (const l of legs) {
    if (!l.open) continue;
    if (final && last) {
      const keep = l.kind === "main" && l.tp1Done && l.days < p.maxHoldDays;
      if (!keep) {
        const reason = l.kind === "counter" ? "end of day" : !l.tp1Done ? "end of day (stop not in profit yet)" : `${p.maxHoldDays}-day limit`;
        realized += exitPart(l, { qty: l.qty, raw: last.close, time: last.time + 299, reason, acct });
        closed.add(l);
        continue;
      }
    }
    if (last) markLeg(l, last.close, acct);
    l.pnl = l.realized + l.markPnl;
    l.r = l.riskUsd > 0 ? l.pnl / l.riskUsd : null;
    l.exit = l.lastPrice ?? l.entry;
    l.exitTime = last ? last.time + 299 : l.entryTime;
    open.push(l);
  }
  const markEnd = open.reduce((s, l) => s + l.markPnl, 0);
  const trades = [...closed].sort((a, b) => a.entryTime - b.entryTime);
  const note = trades.length || open.length ? null : notes.join("; ") || (plan ? `${plan.side === "LONG" ? "Long" : "Short"} trigger ${fmtPx(plan.trigger)} ${final ? "never reached" : "not reached yet"}` : null);
  return { trades, open, realized, markStart, markEnd, note };
}
