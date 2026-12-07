/**
 * Day-trading lab configuration. Four robots, each with its own virtual
 * account, trade BTC/ETH/SOL intraday and are flat by the end of every UTC day.
 * One of them is a deliberately random control: a robot only has an edge if it
 * beats the coin flip after the same costs.
 *
 * RULES ARE FROZEN PER VERSION. Every finished day is written to the record
 * once and never recalculated. If a rule changes, bump RULES_VERSION: earlier
 * days keep the results of the rules that actually traded them.
 * Full rationale: docs/DAYTRADE-LAB.md.
 */

export const RULES_VERSION = "1.1"; // 1.1 (2026-12-07): + Scale-Out Bot and Two-Way Bot (owner's trade-management ideas)
export const RULES_FROZEN = "2026-12-07";
// First day of the live record (the first full UTC day after the rules were frozen).
export const EPOCH = "2026-12-08";
// Pre-launch backtest: the same untouched rules on the days before EPOCH.
export const BACKTEST_DAYS = 180;

export const SYMBOLS = ["BTC", "ETH", "SOL"];

export const ACCOUNT = {
  startEquity: 10_000,
  riskPct: 0.5,          // risk per trade, % of the account at the start of the day
  maxNotionalX: 2,       // a single position never exceeds 2× the account
  feePct: 0.05,          // per side: Binance USD-M futures taker fee (market and stop orders)
  makerFeePct: 0.02,     // per side: resting limit orders (only robots that use limit take-profits)
  slippagePct: 0.03,     // per side, on every fill (conservative for BTC/ETH/SOL)
  fundingPct: 0.01,      // per funding time crossed (00/08/16 UTC), charged either way
  // Skip trades whose stop is so close that round-trip costs (2 × (fee + slippage)
  // = 0.16%) would be more than a third of the risk, i.e. stops under 0.48% away.
  minStopCostMultiple: 3,
};

export const STRATEGIES = [
  {
    id: "vb",
    name: "Breakout Bot",
    style: "Volatility breakout",
    color: "#e89a45",
    params: { k: 0.5, smaDays: 5, lastEntryHourUtc: 22 },
    rules: [
      "Each UTC day it computes yesterday's range (high minus low).",
      "Direction: long if today opened above the 5-day average close, short if below.",
      "Entry: a stop order at today's open ± 0.5 × yesterday's range, in the trend direction. It fills the first time price gets there (until 22:00 UTC).",
      "Stop: today's open. If price falls back there, the breakout failed.",
      "Exit: the stop, or the close of the day (00:00 UTC). One trade per coin per day.",
    ],
    origin: "Larry Williams' volatility breakout, widely used on crypto with k = 0.5 and a 5-day trend filter.",
  },
  {
    id: "orb",
    name: "US Open Bot",
    style: "Opening-range breakout",
    color: "#8fc8ff",
    params: { rangeMinutes: 30, targetR: 2, minRangePct: 0.1, maxRangePct: 3 },
    rules: [
      "Weekdays only. It marks the high and low of the first 30 minutes after the New York stock market opens (09:30 New York time).",
      "Entry: the first 5-minute close above that high goes long, below that low goes short, at the next candle's open.",
      "Stop: the other side of the opening range. Target: 2 × the risk (2R).",
      "Exit: stop, target, or the US market close (16:00 New York). One trade per coin per day.",
      "Skips days where the opening range is under 0.1% or over 3% of price.",
    ],
    origin: "Opening-range breakout, a classic day-trading setup; the US open is when crypto volume and volatility jump.",
  },
  {
    id: "mr",
    name: "Snapback Bot",
    style: "Mean reversion",
    color: "#c39bff",
    params: { bbLen: 20, bbMult: 2.5, rsiLen: 14, rsiLow: 25, rsiHigh: 75, atrLen: 14, stopAtr: 2, maxHoldBars: 16, maxTrades: 3, lastEntryHourUtc: 22 },
    rules: [
      "Works on 15-minute candles.",
      "Long when a candle closes below the lower Bollinger band (20, 2.5σ) with RSI(14) under 25; short on the mirror image above the upper band with RSI over 75.",
      "Entry at the next candle's open. Stop: 2 × the 15-minute ATR away.",
      "Exit: when a candle closes back at the 20-candle average, after 4 hours, at the stop, or at the end of the day.",
      "Up to 3 trades per coin per day, one at a time, no new entries after 22:00 UTC.",
    ],
    origin: "Buy-the-flush / sell-the-spike, the opposite bet to the two breakout bots.",
  },
  {
    id: "rnd",
    name: "Coin Flip",
    style: "Random control",
    color: "#93a1ae",
    control: true,
    params: { firstHourUtc: 1, lastHourUtc: 21 },
    rules: [
      "Each day and coin, a seeded random number picks an entry time between 01:00 and 21:00 UTC and a direction (50/50).",
      "Same stop size as the Breakout Bot (0.5 × yesterday's range), same risk, same costs.",
      "Exit: the stop or the end of the day.",
      "It has no edge by design. Any bot that can't beat it over months has no edge either.",
    ],
    origin: "Control group: shows what fees, slippage and luck do on their own.",
  },
];

// The owner's trade-management ideas (2026-12-07), each isolated against a robot
// that differs in exactly one respect:
//   Scale-Out Bot vs Breakout Bot → same entries; does scaling out, a breakeven
//     stop and multi-day runners beat all-in/all-out at the day's close?
//   Two-Way Bot vs Scale-Out Bot → same trades; do opposite counter-trades held
//     alongside a protected runner pay for their extra fees?
const MANAGED = {
  k: 0.5, smaDays: 5, lastEntryHourUtc: 22,             // entries: exactly the Breakout Bot's
  tp1R: 1, tp2R: 2, partial: 1 / 3,                     // thirds at +1R and +2R
  trailAtrMult: 3, trailAtrLen: 14,                     // runner: 3 × 1-hour ATR behind the best 1-hour close
  maxHoldDays: 5, maxLegsPerCoin: 2,
  bbLen: 20, bbMult: 2.5, rsiLen: 14, rsiLow: 25, rsiHigh: 75, atrLen: 14, // "stretched" test (15-min)
  counterRiskFraction: 0.5, counterStopAtr: 2, counterMaxHoldMin: 240,
};

STRATEGIES.push(
  {
    id: "so",
    name: "Scale-Out Bot",
    style: "Breakout + scaling out",
    color: "#ffd166",
    managed: true,
    params: { ...MANAGED, hedge: false },
    rules: [
      "Same entries as the Breakout Bot: same trigger, same trend filter, same starting stop at today's open.",
      "At +1R it takes a third off and moves the stop to breakeven (costs included), so the rest can't turn into a loss.",
      "At +2R it takes another third and moves the stop to +1R.",
      "The last third trails 3 × the 1-hour ATR behind the best 1-hour close, and may be held overnight for up to 5 days.",
      "A trade that hasn't reached +1R by the end of the day is closed: nothing unprotected is held overnight.",
      "An opposite breakout closes any runner on that coin first. At most 2 open trades per coin.",
    ],
    origin: "Your idea: stop into profit, take profits along the way, let a winner run. Compare it with the Breakout Bot, which has the same entries.",
  },
  {
    id: "tw",
    name: "Two-Way Bot",
    style: "Scale-out + counter-trades",
    color: "#ff8fab",
    managed: true,
    params: { ...MANAGED, hedge: true },
    rules: [
      "Everything the Scale-Out Bot does, with one difference: it can hold both directions on the same coin.",
      "Once a trade has banked its +2R profit and price looks stretched (a 15-minute close beyond the Bollinger band, 20 / 2.5σ, with RSI past 75 or 25), it opens a smaller opposite trade (half the risk) while the runner stays open with its stop in profit.",
      "Counter-trade: stop 2 × the 15-minute ATR, target back at the 20-candle average, closed after 4 hours or at the end of the day.",
      "An opposite breakout doesn't close the runner either: both sides stay open, each with its own stop.",
      "Each side pays its own fees. The overlapping part makes or loses nothing, so this bot measures whether the extra stops and targets pay for that.",
    ],
    origin: "Your idea: never fully in or out, with opposite trades open at the same time. Compare it with the Scale-Out Bot, which takes the same main trades.",
  },
);

export const BENCHMARK = { id: "hold", name: "Hold BTC", color: "#e3e9ee" };
