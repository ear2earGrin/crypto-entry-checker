import { describe, it, expect } from "vitest";
import { dayStartSec } from "../time.js";
import { runStrategyDay } from "../strategies.js";
import { simulateDay } from "../ledger.js";
import { STRATEGIES, ACCOUNT } from "../config.js";

const so = STRATEGIES.find((s) => s.id === "so");
const tw = STRATEGIES.find((s) => s.id === "tw");
const NO_COSTS = { ...ACCOUNT, feePct: 0, slippagePct: 0, fundingPct: 0 };

function dayBars(dayKey, path, wiggle = 0.01) {
  const t0 = dayStartSec(dayKey);
  const out = [];
  let prev = path(0);
  for (let i = 0; i < 288; i++) {
    const close = path(i);
    out.push({ time: t0 + i * 300, open: prev, high: Math.max(prev, close) + wiggle, low: Math.min(prev, close) - wiggle, close, volume: 1 });
    prev = close;
  }
  return out;
}
const daily = (n, close, high, low) => Array.from({ length: n }, (_, i) => ({ time: i, open: close, high, low, close }));
const flatPrev = (dayKey, px) => dayBars(dayKey, () => px);

// Day open 101 above the 5-day average (100), yesterday's range 4 → long trigger 103, stop 101.
// The ramp's first candle to reach 103 opens at 102.88, so the stop order fills at 103 (R = 2): +1R at 105, +2R at 107.
const ramp = (i) => 101.2 + (i - 71) * 0.14;
const winner = (i) => (i === 0 ? 101 : i < 72 ? 101.2 : i < 120 ? ramp(i) : 108);
const base = (robot, dayKey, path, extra = {}) => runStrategyDay(robot, {
  symbol: "BTC", dayKey, bars: dayBars(dayKey, path), prevBars: flatPrev("2026-12-07", 100), daily: daily(5, 100, 102, 98),
  final: true, equity: 10000, acct: NO_COSTS, ...extra,
});

describe("Scale-Out Bot", () => {
  it("takes thirds at +1R and +2R, then carries a trailing runner overnight", () => {
    const r = base(so, "2026-12-08", winner);
    expect(r.trades).toHaveLength(0);
    expect(r.open).toHaveLength(1);
    const leg = r.open[0];
    expect(leg.rawEntry).toBeCloseTo(103, 6);
    expect(leg.fills.map((f) => f.reason)).toEqual(["took 1/3 at +1R", "took 1/3 at +2R"]);
    expect(leg.fills[0].price).toBeCloseTo(105, 6);
    expect(leg.fills[1].price).toBeCloseTo(107, 6);
    expect(leg.qty).toBeCloseTo(leg.qty0 / 3, 9);
    expect(r.realized).toBeCloseTo(50, 6); // a third at 1R + a third at 2R = 1R of the $50 risk
    expect(leg.stop).toBeGreaterThan(105); // at least +1R, raised further by the trail
    expect(r.markEnd).toBeCloseTo((108 - 103) * leg.qty, 6);

    // Next day the market drops: the runner exits on its trailing stop, above +1R.
    const day2 = runStrategyDay(so, {
      symbol: "BTC", dayKey: "2026-12-09", bars: dayBars("2026-12-09", (i) => (i < 60 ? 108 : Math.max(100, 108 - (i - 59) * 0.2))),
      prevBars: dayBars("2026-12-08", winner), daily: daily(5, 100, 102, 98), final: true, equity: 10050, acct: NO_COSTS, carry: r.open,
    });
    expect(day2.open).toHaveLength(0);
    const done = day2.trades[0];
    expect(done.reason).toBe("trailing stop");
    expect(done.pnl).toBeCloseTo(50 + (done.stop - 103) * leg.qty, 6);
    expect(done.r).toBeGreaterThan(1.33);
    expect(day2.markStart).toBeCloseTo(r.markEnd, 9);
  });

  it("exits the rest at breakeven when a trade reverses after +1R", () => {
    const path = (i) => (i === 0 ? 101 : i < 72 ? 101.2 : i < 101 ? ramp(i) : Math.max(101, 105.26 - (i - 100) * 0.2));
    const r = base(so, "2026-12-08", path);
    expect(r.trades).toHaveLength(1);
    const t = r.trades[0];
    expect(t.reason).toBe("breakeven stop");
    expect(t.r).toBeCloseTo(1 / 3, 6); // one third banked at +1R, the rest out at entry
  });

  it("closes a trade that hasn't reached +1R by the end of the day", () => {
    const path = (i) => (i === 0 ? 101 : i < 72 ? 101.2 : i < 90 ? ramp(i) : ramp(89));
    const r = base(so, "2026-12-08", path);
    expect(r.open).toHaveLength(0);
    expect(r.trades[0].reason).toBe("end of day (stop not in profit yet)");
  });

  it("closes a runner after 5 days", () => {
    let carry = base(so, "2026-12-08", winner, { acct: ACCOUNT }).open;
    expect(carry).toHaveLength(1);
    const keys = ["2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12"];
    let prev = dayBars("2026-12-08", winner);
    let last = null;
    for (const k of keys) {
      const bars = dayBars(k, () => 108);
      last = runStrategyDay(so, { symbol: "BTC", dayKey: k, bars, prevBars: prev, daily: daily(5, 100, 102, 98), final: true, equity: 10000, acct: ACCOUNT, carry });
      carry = last.open;
      prev = bars;
      if (k !== "2026-12-12") expect(carry).toHaveLength(1);
    }
    expect(last.trades.map((t) => t.reason)).toEqual(["5-day limit"]);
  });

  it("charges each partial exit its own fee and slippage", () => {
    const r = base(so, "2026-12-08", winner, { acct: ACCOUNT });
    const leg = r.open[0];
    const entryFee = leg.entry * leg.qty0 * 0.0005;
    const exitFees = leg.fills.reduce((s, f) => s + f.price * f.qty * 0.0005, 0);
    expect(leg.fees).toBeCloseTo(entryFee + exitFees, 9);
    expect(leg.realized).toBeCloseTo(leg.fills.reduce((s, f) => s + f.pnl, 0) - entryFee - leg.funding, 9);
  });
});

describe("Two-Way Bot", () => {
  // Winner to +2R, flat at 107.5, then one 15-minute spike to 110.5 that snaps back to 107.6.
  const spike = (i) => (i === 0 ? 101 : i < 72 ? 101.2 : i < 117 ? ramp(i) : i < 171 ? 107.5 : i < 174 ? 107.5 + (i - 170) : 107.6);

  it("opens a half-size counter-trade on a stretched spike while the runner stays open", () => {
    const r = base(tw, "2026-12-08", spike);
    const counter = r.trades.find((t) => t.kind === "counter");
    expect(counter).toBeDefined();
    expect(counter.side).toBe("SHORT");
    expect(counter.rawEntry).toBeCloseTo(110.5, 6);
    expect(counter.reason).toBe("target: back to the average");
    expect(counter.pnl).toBeGreaterThan(0);
    expect(counter.riskUsd).toBeCloseTo(25, 6); // half the normal $50 risk
    expect(r.open).toHaveLength(1);
    expect(r.open[0].side).toBe("LONG");
    expect(r.open[0].counterUsed).toBe(true);
  });

  it("the Scale-Out Bot takes the same main trade but never counter-trades", () => {
    const r = base(so, "2026-12-08", spike);
    expect(r.trades.filter((t) => t.kind === "counter")).toHaveLength(0);
    expect(r.open).toHaveLength(1);
  });
});

describe("opposite breakout with a runner open", () => {
  // Day 1: long reaches +1R only (stop at breakeven 103), closes at 106.1 and carries.
  const day1 = (i) => (i === 0 ? 101 : i < 72 ? 101.2 : i < 107 ? ramp(i) : ramp(106));
  // Day 2: opens 106.1 below a (contrived) 5-day average of 120 → short trigger 104.1; price sinks to 103.5.
  const day2 = (i) => (i < 60 ? 106.1 : i < 80 ? 106.1 - (i - 59) * 0.13 : 103.5);
  const run = (robot) => {
    const first = base(robot, "2026-12-08", day1);
    expect(first.open).toHaveLength(1);
    return runStrategyDay(robot, {
      symbol: "BTC", dayKey: "2026-12-09", bars: dayBars("2026-12-09", day2), prevBars: dayBars("2026-12-08", day1),
      daily: daily(5, 120, 108, 104), final: true, equity: 10000, acct: NO_COSTS, carry: first.open,
    });
  };

  it("Scale-Out closes the long runner and takes the short", () => {
    const r = run(so);
    expect(r.trades.find((t) => t.side === "LONG").reason).toBe("closed by an opposite breakout");
    expect(r.trades.find((t) => t.side === "SHORT").rawEntry).toBeCloseTo(104.1, 6);
    expect(r.open).toHaveLength(0);
  });

  it("Two-Way keeps the long runner and holds the short at the same time", () => {
    const r = run(tw);
    expect(r.open.map((l) => l.side)).toEqual(["LONG"]);
    expect(r.trades.map((t) => t.side)).toEqual(["SHORT"]);
    expect(r.trades[0].reason).toBe("end of day (stop not in profit yet)");
  });
});

describe("ledger with carried positions", () => {
  it("values the account at market and stays consistent across days", () => {
    const d1 = { BTC: { bars: dayBars("2026-12-08", winner), prevBars: flatPrev("2026-12-07", 100), daily: daily(5, 100, 102, 98) } };
    const r1 = simulateDay({ dayKey: "2026-12-08", data: d1, startEquity: { so: 10000 }, final: true, acct: NO_COSTS, strategies: [so] }).so;
    expect(r1.endEquity).toBeCloseTo(10000 + r1.pnl + r1.unrealized, 9);
    expect(r1.open).toHaveLength(1);

    const d2 = { BTC: { bars: dayBars("2026-12-09", (i) => (i < 60 ? 108 : Math.max(100, 108 - (i - 59) * 0.2))), prevBars: d1.BTC.bars, daily: daily(5, 100, 102, 98) } };
    const r2 = simulateDay({ dayKey: "2026-12-09", data: d2, startEquity: { so: r1.endEquity }, carry: { so: r1.open }, final: true, acct: NO_COSTS, strategies: [so] }).so;
    expect(r2.open).toHaveLength(0);
    // Two days of marked-to-market accounting add up to exactly the closed trade's result.
    expect(r2.endEquity).toBeCloseTo(10000 + r2.trades[0].pnl, 9);
  });

  it("never edits the carried-in positions (finished days stay as recorded)", () => {
    const r = base(so, "2026-12-08", winner);
    const snapshot = JSON.stringify(r.open);
    runStrategyDay(so, {
      symbol: "BTC", dayKey: "2026-12-09", bars: dayBars("2026-12-09", () => 100), prevBars: dayBars("2026-12-08", winner),
      daily: daily(5, 100, 102, 98), final: true, equity: 10000, acct: NO_COSTS, carry: r.open,
    });
    expect(JSON.stringify(r.open)).toBe(snapshot);
  });
});

describe("research variants", () => {
  const variant = (params) => ({ ...so, id: "so", params: { ...so.params, ...params } });

  it("limit take-profits fill at exactly the target, pay the maker fee and no slippage", () => {
    const r = base(variant({ makerTargets: true }), "2026-12-08", winner, { acct: ACCOUNT });
    const leg = r.open[0];
    expect(leg.fills[0].price).toBeCloseTo(leg.rawEntry + leg.riskDist, 9); // no slippage
    const takerLeg = base(so, "2026-12-08", winner, { acct: ACCOUNT }).open[0];
    expect(leg.fees).toBeLessThan(takerLeg.fees);
    const makerFee = leg.fills[0].price * leg.fills[0].qty * 0.0002;
    expect(leg.fees).toBeCloseTo(leg.entry * leg.qty0 * 0.0005 + makerFee + leg.fills[1].price * leg.fills[1].qty * 0.0002, 9);
  });

  it("a limit target only counts once price trades through it", () => {
    // Reaches +1R (105) to the cent and stops there: a market target fills, a resting limit doesn't.
    const touch = (i) => (i === 0 ? 101 : i < 72 ? 101.2 : i < 99 ? ramp(i) : 104.99);
    const limit = base(variant({ makerTargets: true }), "2026-12-08", touch);
    const market = base(so, "2026-12-08", touch);
    expect(market.trades[0]?.fills?.length ?? market.open[0].fills.length).toBeGreaterThan(0);
    const leg = limit.trades[0] || limit.open[0];
    expect(leg.fills.filter((f) => f.reason.startsWith("took"))).toHaveLength(0);
  });

  it("the 20-day trend filter skips breakouts against the trend", () => {
    // 5-day filter says long (open 101 > 100), but yesterday's close sits below a 20-day average of ~110.
    const hist = [...daily(15, 120, 122, 118), ...daily(5, 100, 102, 98)];
    const r = base(variant({ trendDays: 20 }), "2026-12-08", winner, { daily: hist });
    expect(r.trades).toHaveLength(0);
    expect(r.open).toHaveLength(0);
    expect(r.note).toMatch(/against the 20-day trend/);
    expect(base(so, "2026-12-08", winner, { daily: hist }).open).toHaveLength(1);
  });

  it("the NR7 filter trades only after the quietest day of the last 7", () => {
    const wide = [...daily(6, 100, 103, 97), ...daily(1, 100, 104, 96)]; // yesterday's range 8 is the widest
    const quiet = [...daily(6, 100, 103, 97), ...daily(1, 100, 102, 98)]; // yesterday range 4 = narrowest
    expect(base(variant({ nr7: true }), "2026-12-08", winner, { daily: wide }).note).toMatch(/NR7/);
    expect(base(variant({ nr7: true }), "2026-12-08", winner, { daily: quiet }).open).toHaveLength(1);
  });

  it("the long runner trails the 10-day low of daily closes instead of the hourly ATR", () => {
    const v = variant({ runnerTrail: "donchian10d", maxHoldDays: 30 });
    const hist = [...daily(5, 95, 97, 93), ...daily(5, 100, 102, 98)]; // 10 days; the 5-day filter still says long
    const r1 = base(v, "2026-12-08", winner, { daily: hist });
    const leg = r1.open[0];
    expect(leg.stop).toBeCloseTo(105, 9); // +1R; no hourly trailing on day 1
    // Day 2: the last 10 daily closes are all ≥ 106, so the stop rises to 106 at the open.
    const day2 = runStrategyDay(v, {
      symbol: "BTC", dayKey: "2026-12-09", bars: dayBars("2026-12-09", () => 108), prevBars: dayBars("2026-12-08", winner),
      daily: daily(10, 106, 109, 105), final: true, equity: 10000, acct: NO_COSTS, carry: r1.open,
    });
    expect(day2.open[0].stop).toBeCloseTo(106, 9);
  });
});
