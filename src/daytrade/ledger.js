import { ACCOUNT, STRATEGIES } from "./config.js";
import { runStrategyDay } from "./strategies.js";

/**
 * Runs one UTC day for every robot on every coin.
 *   data:        { [symbol]: { bars, prevBars, daily } }
 *   startEquity: { [strategyId]: account value at the start of the day }
 *   carry:       { [strategyId]: positions still open from earlier days } (managed robots)
 * Every coin is sized off the start-of-day account, so the order the coins
 * are processed in can't change the result. Accounts are valued at market:
 *   end = start + cash realized today + open positions at the close − their value carried in.
 * On a final day, `open` holds what carries into the next day.
 */
export function simulateDay({ dayKey, data, startEquity, carry = {}, final, acct = ACCOUNT, strategies = STRATEGIES }) {
  const out = {};
  for (const s of strategies) {
    const equity = startEquity[s.id];
    const trades = [];
    const open = [];
    const notes = {};
    let realized = 0;
    let markStart = 0;
    let markEnd = 0;
    for (const symbol of Object.keys(data)) {
      const d = data[symbol];
      const legs = (carry[s.id] || []).filter((l) => l.symbol === symbol);
      const r = runStrategyDay(s, { symbol, dayKey, bars: d.bars, prevBars: d.prevBars, daily: d.daily, final, equity, acct, carry: legs });
      trades.push(...r.trades);
      open.push(...r.open);
      if (r.note) notes[symbol] = r.note;
      realized += r.realized ?? r.trades.reduce((x, t) => x + t.pnl, 0);
      markStart += r.markStart ?? 0;
      markEnd += r.markEnd ?? r.open.reduce((x, t) => x + t.pnl, 0);
    }
    trades.sort((a, b) => a.entryTime - b.entryTime);
    out[s.id] = {
      startEquity: equity, endEquity: equity + realized + markEnd - markStart,
      pnl: realized, unrealized: markEnd - markStart, trades, open, notes,
    };
  }
  return out;
}

/**
 * Replays a run of days in order, carrying each robot's account and open
 * positions forward. getDayData(dayKey) → { [symbol]: { bars, prevBars, daily } }.
 * Returns { days: [{ dayKey, results }], equity, carry }.
 */
export async function replayDays({ dayKeys, getDayData, startEquity, startCarry = {}, acct = ACCOUNT, strategies = STRATEGIES, onDay }) {
  const equity = { ...startEquity };
  let carry = { ...startCarry };
  const days = [];
  for (const dayKey of dayKeys) {
    const data = await getDayData(dayKey);
    const results = simulateDay({ dayKey, data, startEquity: equity, carry, final: true, acct, strategies });
    carry = {};
    for (const s of strategies) {
      equity[s.id] = results[s.id].endEquity;
      carry[s.id] = results[s.id].open;
    }
    days.push({ dayKey, results });
    if (onDay) await onDay(dayKey, results);
  }
  return { days, equity, carry };
}

/** Scorecard for one robot from its trades and its end-of-day equity curve. */
export function accountStats({ trades, curve, startEquity }) {
  const n = trades.length;
  const wins = trades.filter((t) => t.pnl > 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = -trades.filter((t) => t.pnl < 0).reduce((s, t) => s + t.pnl, 0);
  const rs = trades.map((t) => t.r).filter((r) => Number.isFinite(r));
  const end = curve.length ? curve[curve.length - 1].equity : startEquity;

  let peak = startEquity;
  let maxDD = 0;
  let prev = startEquity;
  let best = null;
  let worst = null;
  let up = 0;
  let down = 0;
  for (const p of curve) {
    peak = Math.max(peak, p.equity);
    maxDD = Math.max(maxDD, (peak - p.equity) / peak);
    const dayPnl = p.equity - prev;
    if (best === null || dayPnl > best.pnl) best = { day: p.day, pnl: dayPnl };
    if (worst === null || dayPnl < worst.pnl) worst = { day: p.day, pnl: dayPnl };
    if (dayPnl > 0) up++;
    else if (dayPnl < 0) down++;
    prev = p.equity;
  }

  const sum = (k) => trades.reduce((s, t) => s + (t[k] || 0), 0);
  return {
    trades: n,
    winRate: n ? (wins.length / n) * 100 : null,
    avgR: rs.length ? rs.reduce((s, r) => s + r, 0) / rs.length : null,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null, // undefined until there's a losing trade
    pnl: end - startEquity,
    equity: end,
    returnPct: ((end - startEquity) / startEquity) * 100,
    maxDDPct: maxDD * 100,
    bestDay: best,
    worstDay: worst,
    upDays: up,
    downDays: down,
    days: curve.length,
    fees: sum("fees"),
    slippage: sum("slippage"),
    funding: sum("funding"),
    longs: trades.filter((t) => t.side === "LONG").length,
    shorts: trades.filter((t) => t.side === "SHORT").length,
  };
}

/** Buy-and-hold benchmark: the same starting money in BTC, valued at each daily close. */
export function holdCurve({ dayKeys, closeOn, startEquity, baseClose }) {
  if (!(baseClose > 0)) return [];
  return dayKeys
    .map((day) => ({ day, close: closeOn(day) }))
    .filter((p) => p.close > 0)
    .map((p) => ({ day: p.day, equity: (startEquity * p.close) / baseClose }));
}
