import { describe, it, expect } from "vitest";
import { isUsDst, nySessionUtc, dayStartSec, dayRange, addDays, weekdayOf } from "../time.js";
import {
  slipPx, sizePosition, exitHit, fundingCrossings, openPosition, closePosition, aggregateBars, mulberry32, hashString,
} from "../engine.js";
import { runStrategyDay } from "../strategies.js";
import { simulateDay, replayDays, accountStats, holdCurve } from "../ledger.js";
import { STRATEGIES, ACCOUNT } from "../config.js";

const strat = (id) => STRATEGIES.find((s) => s.id === id);
const NO_COSTS = { ...ACCOUNT, feePct: 0, slippagePct: 0, fundingPct: 0 };

/** 288 five-minute candles for a day; path(i) gives each candle's close. */
function dayBars(dayKey, path, wiggle = 0.05) {
  const t0 = dayStartSec(dayKey);
  const out = [];
  let prev = path(0);
  for (let i = 0; i < 288; i++) {
    const close = path(i);
    const open = prev;
    out.push({ time: t0 + i * 300, open, high: Math.max(open, close) + wiggle, low: Math.min(open, close) - wiggle, close, volume: 1 });
    prev = close;
  }
  return out;
}
const daily = (n, close, high, low) => Array.from({ length: n }, (_, i) => ({ time: i, open: close, high, low, close }));

describe("time helpers", () => {
  it("knows US daylight saving dates", () => {
    expect(isUsDst("2026-03-07")).toBe(false);
    expect(isUsDst("2026-03-08")).toBe(true); // second Sunday of March 2026
    expect(isUsDst("2026-10-31")).toBe(true);
    expect(isUsDst("2026-11-01")).toBe(false); // first Sunday of November 2026
    expect(isUsDst("2026-12-08")).toBe(false);
  });

  it("puts the New York open at 14:30 UTC in winter and 13:30 UTC in summer", () => {
    expect(nySessionUtc("2026-12-08").open - dayStartSec("2026-12-08")).toBe(14.5 * 3600);
    expect(nySessionUtc("2026-07-15").open - dayStartSec("2026-07-15")).toBe(13.5 * 3600);
    expect(nySessionUtc("2026-12-08").close - nySessionUtc("2026-12-08").open).toBe(6.5 * 3600);
  });

  it("walks day ranges", () => {
    expect(dayRange("2026-12-30", "2027-01-02")).toEqual(["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(weekdayOf("2026-12-08")).toBe(2); // Tuesday
  });
});

describe("engine", () => {
  it("slips every fill against the trader", () => {
    expect(slipPx(100, "LONG", true, 0.1)).toBeCloseTo(100.1);
    expect(slipPx(100, "LONG", false, 0.1)).toBeCloseTo(99.9);
    expect(slipPx(100, "SHORT", true, 0.1)).toBeCloseTo(99.9);
    expect(slipPx(100, "SHORT", false, 0.1)).toBeCloseTo(100.1);
  });

  it("risks 0.5% of the account and caps the position at 2× the account", () => {
    const s = sizePosition({ equity: 10000, entry: 100, stop: 98, acct: ACCOUNT });
    expect(s.qty).toBeCloseTo(25);
    expect(s.riskUsd).toBeCloseTo(50);
    const tight = sizePosition({ equity: 10000, entry: 100, stop: 99.9, acct: ACCOUNT });
    expect(tight.capped).toBe(true);
    expect(tight.qty * 100).toBeCloseTo(20000);
    expect(tight.riskUsd).toBeCloseTo(20);
  });

  it("skips trades whose stop is too close for the costs", () => {
    const tight = openPosition({ strategy: "x", symbol: "BTC", side: "LONG", time: 0, rawEntry: 100, stop: 99.6, equity: 10000, acct: ACCOUNT, why: "" });
    expect(tight.skipped).toMatch(/0\.40% away/);
    const ok = openPosition({ strategy: "x", symbol: "BTC", side: "LONG", time: 0, rawEntry: 100, stop: 99.5, equity: 10000, acct: ACCOUNT, why: "" });
    expect(ok.skipped).toBeUndefined();
    expect(ok.qty).toBeCloseTo(100);
  });

  it("fills stops at the stop, at the open after a gap, and before targets", () => {
    const pos = { side: "LONG", stop: 98, target: 104 };
    expect(exitHit(pos, { open: 100, high: 101, low: 97.5 })).toEqual({ raw: 98, reason: "stop" });
    expect(exitHit(pos, { open: 97, high: 97.5, low: 96 })).toEqual({ raw: 97, reason: "gapped through stop" });
    expect(exitHit(pos, { open: 100, high: 105, low: 97 }).reason).toBe("stop");
    expect(exitHit(pos, { open: 100, high: 105, low: 99 })).toEqual({ raw: 104, reason: "target" });
    expect(exitHit(pos, { open: 97, high: 98, low: 96 }, true)).toEqual({ raw: 98, reason: "stop" });
    const short = { side: "SHORT", stop: 102, target: 96 };
    expect(exitHit(short, { open: 103, high: 104, low: 102.5 })).toEqual({ raw: 103, reason: "gapped through stop" });
    expect(exitHit(short, { open: 99, high: 99.5, low: 95 })).toEqual({ raw: 96, reason: "target" });
  });

  it("counts funding settlements a position was held through", () => {
    const d = dayStartSec("2026-12-08");
    expect(fundingCrossings(d + 3600, d + 7 * 3600)).toBe(0);
    expect(fundingCrossings(d + 3600, d + 9 * 3600)).toBe(1);
    expect(fundingCrossings(d + 3600, d + 23 * 3600)).toBe(2);
    expect(fundingCrossings(d + 8 * 3600, d + 9 * 3600)).toBe(0);
  });

  it("books fees, slippage and funding in the result", () => {
    const d = dayStartSec("2026-12-08");
    const pos = openPosition({ strategy: "x", symbol: "BTC", side: "LONG", time: d + 3600, rawEntry: 100, stop: 98, equity: 10000, acct: ACCOUNT, why: "" });
    const t = closePosition(pos, { time: d + 10 * 3600, raw: 104, reason: "target", acct: ACCOUNT });
    expect(t.gross).toBeCloseTo((104 * 0.9997 - 100 * 1.0003) * 25, 6);
    expect(t.fees).toBeCloseTo((100 * 1.0003 + 104 * 0.9997) * 25 * 0.0005, 6);
    expect(t.funding).toBeCloseTo(100 * 1.0003 * 25 * 0.0001, 6); // one settlement (08:00)
    expect(t.pnl).toBeCloseTo(t.gross - t.fees - t.funding, 9);
    expect(t.r).toBeCloseTo(t.pnl / 50, 9);
  });

  it("builds complete 15-minute candles and drops incomplete ones", () => {
    const bars = dayBars("2026-12-08", (i) => 100 + i).slice(0, 7);
    const agg = aggregateBars(bars, 900);
    expect(agg).toHaveLength(2);
    expect(agg[0].open).toBe(bars[0].open);
    expect(agg[0].close).toBe(bars[2].close);
    expect(agg[1].high).toBe(Math.max(...bars.slice(3, 6).map((b) => b.high)));
  });

  it("has a deterministic random generator", () => {
    const a = mulberry32(hashString("2026-12-08|BTC"));
    const b = mulberry32(hashString("2026-12-08|BTC"));
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    expect(hashString("a")).not.toBe(hashString("b"));
  });
});

describe("Breakout Bot", () => {
  // Five days closing at 100; yesterday's range 98–102 (4). Today opens at 101 > 100 → long,
  // trigger 101 + 0.5 × 4 = 103, stop 101.
  const ctx = (path) => ({ symbol: "BTC", dayKey: "2026-12-08", bars: dayBars("2026-12-08", path, 0.01), prevBars: [], daily: daily(5, 100, 102, 98), final: true, equity: 10000, acct: NO_COSTS });

  it("buys the breakout and holds to the close", () => {
    const r = runStrategyDay(strat("vb"), ctx((i) => (i < 72 ? 101 : i < 84 ? 101 + ((i - 72) / 12) * 3 : 104)));
    expect(r.trades).toHaveLength(1);
    const t = r.trades[0];
    expect(t.side).toBe("LONG");
    expect(t.rawEntry).toBeCloseTo(103, 6);
    expect(t.stop).toBe(101);
    expect(t.reason).toBe("end of day");
    expect(t.rawExit).toBeCloseTo(104, 6);
    expect(t.r).toBeCloseTo(0.5, 6); // (104 − 103) / (103 − 101)
    expect(t.exitTime).toBe(dayStartSec("2026-12-08") + 86400 - 1); // 23:59:59, before the next day's funding
  });

  it("takes the stop when the breakout fails", () => {
    const r = runStrategyDay(strat("vb"), ctx((i) => (i === 0 ? 101 : i < 72 ? 101.2 : i < 80 ? 103.5 : 100.5)));
    expect(r.trades[0].exitTime).toBeGreaterThan(r.trades[0].entryTime);
    expect(r.trades[0].reason).toBe("stop");
    expect(r.trades[0].r).toBeCloseTo(-1, 6);
  });

  it("doesn't trade when the trigger is never reached, and says so", () => {
    const r = runStrategyDay(strat("vb"), ctx(() => 101.5));
    expect(r.trades).toHaveLength(0);
    expect(r.note).toMatch(/never reached/);
  });

  it("goes short when the day opens below the 5-day average", () => {
    const r = runStrategyDay(strat("vb"), ctx((i) => (i === 0 ? 99 : i < 30 ? 98.8 : 96)));
    expect(r.trades[0].side).toBe("SHORT");
    expect(r.trades[0].rawEntry).toBeCloseTo(97, 6); // 99 − 2
  });

  it("reports an open position before the day is over", () => {
    const bars = dayBars("2026-12-08", (i) => (i === 0 ? 101 : i < 72 ? 101.2 : 104), 0.01).slice(0, 100);
    const r = runStrategyDay(strat("vb"), { ...ctx(() => 0), bars, final: false });
    expect(r.trades).toHaveLength(0);
    expect(r.open).toHaveLength(1);
    expect(r.open[0].open).toBe(true);
  });
});

describe("US Open Bot", () => {
  // 2026-12-08 is a Tuesday in winter: range 14:30–15:00 UTC = candles 174–179.
  const path = (i) => {
    if (i < 174) return 100.5;
    if (i < 180) return i % 2 ? 101 : 100;     // opening range 100–101
    if (i === 181) return 101.5;               // first close above the range (15:05)
    if (i < 181) return 100.6;
    return i < 186 ? 101.5 : 105;              // runs to 105 → target 2R
  };
  const ctx = (dayKey = "2026-12-08") => ({ symbol: "BTC", dayKey, bars: dayBars(dayKey, path, 0), prevBars: [], daily: daily(5, 100, 102, 98), final: true, equity: 10000, acct: NO_COSTS });

  it("trades the first close outside the opening range, stop at the other side, 2R target", () => {
    const r = runStrategyDay(strat("orb"), ctx());
    expect(r.trades).toHaveLength(1);
    const t = r.trades[0];
    expect(t.side).toBe("LONG");
    expect(t.stop).toBe(100);
    expect(t.rawEntry).toBeCloseTo(101.5, 6);   // next candle's open
    expect(t.target).toBeCloseTo(104.5, 6);     // 101.5 + 2 × 1.5
    expect(t.reason).toBe("target");
    expect(t.r).toBeCloseTo(2, 6);
  });

  it("stays out on weekends", () => {
    const r = runStrategyDay(strat("orb"), ctx("2026-12-12")); // Saturday
    expect(r.trades).toHaveLength(0);
    expect(r.note).toMatch(/weekend/);
  });
});

describe("Snapback Bot", () => {
  it("buys a flush below the band and exits back at the average", () => {
    const wobble = (i) => 100 + (i % 2 ? 0.15 : -0.15);
    const prevBars = dayBars("2026-12-07", wobble, 0.02);
    // Today: calm until 10:00, a hard flush to 95 in one 15-min candle, then back to 100.
    const bars = dayBars("2026-12-08", (i) => (i < 120 ? wobble(i) : i < 123 ? 99 - 2 * (i - 120) : i < 126 ? 95.2 : 100), 0.02);
    const r = runStrategyDay(strat("mr"), { symbol: "BTC", dayKey: "2026-12-08", bars, prevBars, daily: [], final: true, equity: 10000, acct: NO_COSTS });
    expect(r.trades.length).toBeGreaterThanOrEqual(1);
    const t = r.trades[0];
    expect(t.side).toBe("LONG");
    expect(t.reason).toBe("back to the average");
    expect(t.pnl).toBeGreaterThan(0);
  });
});

describe("Coin Flip", () => {
  const ctx = (dayKey) => ({ symbol: "BTC", dayKey, bars: dayBars(dayKey, (i) => 100 + Math.sin(i / 10)), prevBars: [], daily: daily(5, 100, 102, 98), final: true, equity: 10000, acct: ACCOUNT });

  it("replays the exact same trade for the same day and coin", () => {
    const a = runStrategyDay(strat("rnd"), ctx("2026-12-08"));
    const b = runStrategyDay(strat("rnd"), ctx("2026-12-08"));
    expect(a.trades).toEqual(b.trades);
    expect(a.trades).toHaveLength(1);
  });

  it("flips differently on different days", () => {
    const keys = dayRange("2026-12-01", "2026-12-20").map((k) => runStrategyDay(strat("rnd"), ctx(k)).trades[0]);
    const sides = new Set(keys.map((t) => t.side));
    const times = new Set(keys.map((t) => t.entryTime % 86400));
    expect(sides.size).toBe(2);
    expect(times.size).toBeGreaterThan(10);
  });
});

describe("ledger", () => {
  const dataFor = (dayKey) => ({
    BTC: { bars: dayBars(dayKey, (i) => (i < 72 ? 101 : 104), 0.01), prevBars: [], daily: daily(5, 100, 102, 98) },
  });

  it("runs every robot and books the day's P&L to each account", () => {
    const start = Object.fromEntries(STRATEGIES.map((s) => [s.id, 10000]));
    const res = simulateDay({ dayKey: "2026-12-08", data: dataFor("2026-12-08"), startEquity: start, final: true });
    for (const s of STRATEGIES) {
      expect(res[s.id].startEquity).toBe(10000);
      expect(res[s.id].endEquity).toBeCloseTo(10000 + res[s.id].pnl + res[s.id].unrealized, 9);
      if (!s.managed) expect(res[s.id].pnl).toBeCloseTo(res[s.id].trades.reduce((x, t) => x + t.pnl, 0), 9);
    }
    expect(res.vb.trades).toHaveLength(1);
  });

  it("carries each account forward day by day", async () => {
    const start = Object.fromEntries(STRATEGIES.map((s) => [s.id, 10000]));
    const { days, equity } = await replayDays({ dayKeys: ["2026-12-08", "2026-12-09"], getDayData: async (k) => dataFor(k), startEquity: start });
    expect(days).toHaveLength(2);
    expect(days[1].results.vb.startEquity).toBeCloseTo(days[0].results.vb.endEquity, 9);
    expect(equity.vb).toBeCloseTo(days[1].results.vb.endEquity, 9);
  });

  it("scores win rate, average R, profit factor and drawdown", () => {
    const trades = [{ pnl: 100, r: 2, side: "LONG" }, { pnl: -50, r: -1, side: "SHORT" }, { pnl: -50, r: -1, side: "LONG" }];
    const curve = [{ day: "a", equity: 10100 }, { day: "b", equity: 10000 }, { day: "c", equity: 9900 }];
    const s = accountStats({ trades, curve, startEquity: 10000 });
    expect(s.winRate).toBeCloseTo(33.33, 1);
    expect(s.avgR).toBe(0);
    expect(s.profitFactor).toBe(1);
    expect(s.maxDDPct).toBeCloseTo((200 / 10100) * 100, 6);
    expect(s.bestDay).toEqual({ day: "a", pnl: 100 });
    expect(s.worstDay.pnl).toBe(-100);
    expect(s.returnPct).toBeCloseTo(-1, 9);
  });

  it("values buy-and-hold BTC at each close", () => {
    const closes = { a: 100, b: 110, c: 90 };
    const c = holdCurve({ dayKeys: ["a", "b", "c"], closeOn: (k) => closes[k], startEquity: 10000, baseClose: 100 });
    expect(c.map((p) => p.equity)).toEqual([10000, 11000, 9000]);
  });
});
