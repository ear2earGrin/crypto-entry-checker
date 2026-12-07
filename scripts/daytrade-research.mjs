#!/usr/bin/env node
/**
 * Day-trading research run: can any variant of the lab's robots make money
 * after costs? Tested the honest way:
 *
 *   - Variants and pass rules are written down here BEFORE any results.
 *     Each variant changes one thing, for a reason that comes from outside
 *     evidence or cost arithmetic, not from looking at our own results.
 *   - Three separate periods, each starting fresh at $10,000:
 *       development  2023-01-01 … 2025-06-30   never looked at
 *       holdout      2025-07-01 … 2026-06-10   never looked at
 *       seen         2026-06-11 … yesterday    the lab's backtest window; reported, never used to decide
 *   - A variant passes only if it makes money in development AND in the
 *     holdout, and beats the Coin Flip in both. Passing both unseen periods is
 *     what separates an edge from luck; with several variants tested, one of
 *     them looking good in a single period proves nothing.
 *
 * Data: ~4 years of Binance 5-minute candles for BTC/ETH/SOL, downloaded once
 * (a few minutes) and cached in data/daytrade/research-cache/.
 *
 * Usage:
 *   node scripts/daytrade-research.mjs              # full run
 *   node scripts/daytrade-research.mjs --selftest   # synthetic candles, short periods, no network
 * Then `node scripts/daytrade.mjs` puts the results on the DAY TRADE tab and publishes them.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { ACCOUNT, STRATEGIES, SYMBOLS } from "../src/daytrade/config.js";
import { DAY_SEC, dayStartSec, dayKeyOf, addDays, dayRange } from "../src/daytrade/time.js";
import { simulateDay, accountStats, holdCurve } from "../src/daytrade/ledger.js";
import { mulberry32, hashString } from "../src/daytrade/engine.js";
import { fetchKlinesRange } from "./lib/data.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const DIR = join(ROOT, "data", "daytrade");
const SELFTEST = process.argv.includes("--selftest");
const P = (name) => join(DIR, SELFTEST ? `selftest-${name}` : name);
const DAILY_DAYS = 25; // daily history handed to the robots (20-day trend + margin)

// ---------- predeclared variants (written 2026-12-07, before any results) ----------

const base = (id) => STRATEGIES.find((s) => s.id === id);
const so = base("so");
const variant = (id, name, change, why) => ({ ...so, id, name, runner: "so", role: "variant", params: { ...so.params, ...change }, change, why });

const VARIANTS = [
  { ...base("vb"), role: "baseline", why: "The original Breakout Bot: all in, all out at the close." },
  { ...so, role: "baseline", why: "Your trade management on the Breakout Bot's entries: thirds at +1R/+2R, breakeven stop, runner." },
  { ...base("rnd"), role: "control", why: "Random entries with the same risk and costs: the bar every variant has to clear." },
  variant("so_trend", "Scale-Out + 20-day trend", { trendDays: 20 },
    "Only trade breakouts in the direction of the 20-day trend. Crypto momentum research finds trends persist over 1–4 weeks; counter-trend breakouts fail more often."),
  variant("so_nr7", "Scale-Out + NR7", { nr7: true },
    "Only trade the day after the quietest day of the last 7 (Toby Crabel's NR7): quiet days tend to be followed by range expansion. Also means far fewer trades, so far less in costs."),
  variant("so_maker", "Scale-Out + limit take-profits", { makerTargets: true },
    "Take the +1R and +2R thirds with resting limit orders: 0.02% fee instead of 0.05% and no slippage. Pure cost arithmetic."),
  variant("so_runner", "Scale-Out + 30-day runner", { runnerTrail: "donchian10d", maxHoldDays: 30 },
    "Let the last third run for weeks, trailing the 10-day low of daily closes (the main swing system's exit). Trend-following has its evidence at multi-week horizons, and costs shrink relative to bigger moves."),
  variant("so_combo", "Trend + limit targets + 30-day runner", { trendDays: 20, makerTargets: true, runnerTrail: "donchian10d", maxHoldDays: 30 },
    "The three ideas above that don't cut the trade count much, together."),
];

const PASS_RULES = {
  devMinTrades: 100,       // enough trades in development to mean something
  devMinReturnPct: 0,      // profitable after all costs in development
  holdMinReturnPct: 0,     // and again in the holdout
  mustBeatCoinFlip: true,  // higher return than the Coin Flip in both periods
  minEdgeVsCoinR: 0.05,    // and at least 0.05R per trade better than the Coin Flip in development
};

function periodsFor(today) {
  const yesterday = addDays(today, -1);
  if (SELFTEST) {
    return [
      { id: "dev", name: "Development (unseen)", from: addDays(today, -150), to: addDays(today, -71) },
      { id: "hold", name: "Holdout (unseen)", from: addDays(today, -70), to: addDays(today, -31) },
      { id: "seen", name: "Already seen", from: addDays(today, -30), to: yesterday },
    ];
  }
  return [
    { id: "dev", name: "Development (unseen)", from: "2023-01-01", to: "2025-06-30" },
    { id: "hold", name: "Holdout (unseen)", from: "2025-07-01", to: "2026-06-10" },
    { id: "seen", name: "Already seen (the lab's backtest window)", from: "2026-06-11", to: yesterday },
  ];
}

// ---------- data ----------

const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const writeJson = (p, o) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(o)); };
const toBar = (a) => ({ time: a[0], open: a[1], high: a[2], low: a[3], close: a[4], volume: a[5] });

function binanceSource() {
  const caches = {};
  const file = (sym) => join(DIR, "research-cache", `${sym}USDT-5m.json`);
  const load = (sym) => (caches[sym] ||= readJson(file(sym)) || { days: {} });
  const memo = {};
  return {
    async prepare(fromDay, toDay) {
      for (const sym of SYMBOLS) {
        const cache = load(sym);
        const missing = dayRange(fromDay, toDay).filter((d) => !(d in cache.days));
        if (!missing.length) continue;
        console.log(`  ${sym}: downloading ${missing.length} days of 5-minute candles…`);
        for (let i = 0; i < missing.length; i += 200) {
          const chunk = missing.slice(i, i + 200);
          const startMs = dayStartSec(chunk[0]) * 1000;
          const endMs = (dayStartSec(chunk[chunk.length - 1]) + DAY_SEC) * 1000 - 1;
          const bars = await fetchKlinesRange(`${sym}USDT`, "5m", startMs, endMs);
          const byDay = {};
          for (const b of bars) (byDay[dayKeyOf(b.time)] ||= []).push([b.time, b.open, b.high, b.low, b.close, Math.round(b.volume * 1000) / 1000]);
          for (const d of chunk) if (byDay[d]?.length) cache.days[d] = byDay[d];
          writeJson(file(sym), cache); // save progress after every chunk
          process.stdout.write(`    ${Math.min(i + 200, missing.length)}/${missing.length}\n`);
        }
      }
    },
    day(sym, k) {
      const key = `${sym}|${k}`;
      if (!(key in memo)) memo[key] = (load(sym).days[k] || []).map(toBar);
      return memo[key];
    },
  };
}

function syntheticSource(nowSec) {
  const series = {};
  const base0 = { BTC: 60000, ETH: 3000, SOL: 140 };
  function build(sym) {
    if (series[sym]) return series[sym];
    const out = {};
    let px = base0[sym] || 100;
    for (const d of dayRange(dayKeyOf(nowSec - 200 * DAY_SEC), dayKeyOf(nowSec - DAY_SEC))) {
      const rng = mulberry32(hashString(`${sym}|${d}|research`));
      const drift = (rng() - 0.5) * 0.00012;
      const bars = [];
      for (let i = 0; i < 288; i++) {
        const o = px;
        px = Math.max(1, px * (1 + drift + (rng() - 0.5) * 0.004));
        bars.push({ time: dayStartSec(d) + i * 300, open: o, high: Math.max(o, px) * (1 + rng() * 0.001), low: Math.min(o, px) * (1 - rng() * 0.001), close: px, volume: 10 });
      }
      out[d] = bars;
    }
    return (series[sym] = out);
  }
  return { async prepare() {}, day: (sym, k) => build(sym)[k] || [] };
}

function makeDayData(source) {
  const dailyMemo = {};
  const dailyOf = (sym, k) => {
    const key = `${sym}|${k}`;
    if (!(key in dailyMemo)) {
      const b = source.day(sym, k);
      dailyMemo[key] = b.length ? {
        time: b[0].time, open: b[0].open, high: Math.max(...b.map((x) => x.high)), low: Math.min(...b.map((x) => x.low)), close: b[b.length - 1].close,
      } : null;
    }
    return dailyMemo[key];
  };
  return {
    dailyOf,
    data(k) {
      const out = {};
      for (const sym of SYMBOLS) {
        const daily = [];
        for (let i = DAILY_DAYS; i >= 1; i--) {
          const c = dailyOf(sym, addDays(k, -i));
          if (c) daily.push(c);
        }
        out[sym] = { bars: source.day(sym, k), prevBars: source.day(sym, addDays(k, -1)), daily };
      }
      return out;
    },
  };
}

// ---------- one period ----------

function runPeriod(period, dd) {
  const equity = Object.fromEntries(VARIANTS.map((v) => [v.id, ACCOUNT.startEquity]));
  let carry = {};
  const curves = Object.fromEntries(VARIANTS.map((v) => [v.id, []]));
  const trades = Object.fromEntries(VARIANTS.map((v) => [v.id, []]));
  const days = dayRange(period.from, period.to);
  for (const k of days) {
    const data = dd.data(k);
    if (SYMBOLS.every((sym) => !data[sym].bars.length)) continue; // no candles at all that day
    const res = simulateDay({ dayKey: k, data, startEquity: equity, carry, final: true, strategies: VARIANTS });
    carry = {};
    for (const v of VARIANTS) {
      equity[v.id] = res[v.id].endEquity;
      carry[v.id] = res[v.id].open;
      curves[v.id].push({ day: k, equity: res[v.id].endEquity });
      trades[v.id].push(...res[v.id].trades);
    }
  }
  const out = {};
  for (const v of VARIANTS) {
    const st = accountStats({ trades: trades[v.id], curve: curves[v.id], startEquity: ACCOUNT.startEquity });
    const costs = st.fees + st.slippage + st.funding;
    const rets = [];
    let prev = ACCOUNT.startEquity;
    for (const p of curves[v.id]) { rets.push(p.equity / prev - 1); prev = p.equity; }
    const mean = rets.reduce((s, r) => s + r, 0) / Math.max(1, rets.length);
    const sd = Math.sqrt(rets.reduce((s, r) => s + (r - mean) ** 2, 0) / Math.max(1, rets.length - 1));
    out[v.id] = {
      returnPct: st.returnPct, pnl: st.pnl, beforeCosts: st.pnl + costs, costs, trades: st.trades, winRate: st.winRate,
      avgR: st.avgR, profitFactor: st.profitFactor, maxDDPct: st.maxDDPct, sharpe: sd > 0 ? (mean / sd) * Math.sqrt(365) : null,
      openAtEnd: carry[v.id]?.length || 0,
    };
  }
  const closes = (k) => dd.dailyOf("BTC", k)?.close ?? null;
  const hold = holdCurve({ dayKeys: days, closeOn: closes, startEquity: ACCOUNT.startEquity, baseClose: closes(addDays(period.from, -1)) });
  const holdSt = accountStats({ trades: [], curve: hold, startEquity: ACCOUNT.startEquity });
  return { results: out, hold: { returnPct: holdSt.returnPct, maxDDPct: holdSt.maxDDPct }, days: days.length };
}

// ---------- verdicts ----------

function verdicts(byPeriod) {
  const out = {};
  const dev = byPeriod.dev.results;
  const hold = byPeriod.hold.results;
  for (const v of VARIANTS) {
    if (v.role === "control") { out[v.id] = { pass: null, reasons: ["control"] }; continue; }
    const d = dev[v.id];
    const h = hold[v.id];
    const reasons = [];
    if (d.trades < PASS_RULES.devMinTrades) reasons.push(`only ${d.trades} trades in development`);
    if (!(d.returnPct > PASS_RULES.devMinReturnPct)) reasons.push(`lost money in development (${d.returnPct.toFixed(1)}%)`);
    if (!(h.returnPct > PASS_RULES.holdMinReturnPct)) reasons.push(`lost money in the holdout (${h.returnPct.toFixed(1)}%)`);
    if (PASS_RULES.mustBeatCoinFlip) {
      if (!(d.returnPct > dev.rnd.returnPct)) reasons.push("didn't beat the Coin Flip in development");
      if (!(h.returnPct > hold.rnd.returnPct)) reasons.push("didn't beat the Coin Flip in the holdout");
    }
    if (!((d.avgR ?? -9) >= (dev.rnd.avgR ?? 0) + PASS_RULES.minEdgeVsCoinR)) reasons.push(`per trade not ${PASS_RULES.minEdgeVsCoinR}R better than the Coin Flip in development`);
    out[v.id] = { pass: reasons.length === 0, reasons };
  }
  return out;
}

// ---------- report ----------

const pct = (x) => (Number.isFinite(x) ? `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(1)}%` : "–");
const num = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "–");

function markdown(report) {
  const lines = [`# Day-trading research — ${report.generatedAt}`, "", "Variants and pass rules were fixed before any results. Each period starts fresh at $10,000.", ""];
  for (const per of report.periods) {
    const r = report.byPeriod[per.id];
    lines.push(`## ${per.name}: ${per.from} → ${per.to} (${r.days} days)`, "",
      "| Robot | Return | Before costs | Costs | Trades | Win | Avg R | PF | Max DD | Sharpe |", "|---|---|---|---|---|---|---|---|---|---|");
    for (const v of VARIANTS) {
      const x = r.results[v.id];
      lines.push(`| ${v.name} | ${pct(x.returnPct)} | ${pct((x.beforeCosts / ACCOUNT.startEquity) * 100)} | $${x.costs.toFixed(0)} | ${x.trades} | ${x.winRate === null ? "–" : `${x.winRate.toFixed(0)}%`} | ${num(x.avgR)} | ${num(x.profitFactor)} | ${x.maxDDPct.toFixed(1)}% | ${num(x.sharpe)} |`);
    }
    lines.push(`| Hold BTC | ${pct(r.hold.returnPct)} | | | | | | | ${r.hold.maxDDPct.toFixed(1)}% | |`, "");
  }
  lines.push("## Verdicts (development and holdout must both pass)", "");
  for (const v of VARIANTS) {
    const vd = report.verdicts[v.id];
    if (vd.pass === null) continue;
    lines.push(`- **${v.name}**: ${vd.pass ? "PASS — candidate for the live lab" : `fail — ${vd.reasons.join("; ")}`}`);
  }
  return lines.join("\n") + "\n";
}

async function main() {
  const nowSec = Math.floor(Date.now() / 1000);
  const today = dayKeyOf(nowSec);
  const periods = periodsFor(today);
  const source = SELFTEST ? syntheticSource(nowSec) : binanceSource();
  console.log(`Day-trading research: ${VARIANTS.length} robots × ${periods.length} periods${SELFTEST ? " (selftest)" : ""}`);
  await source.prepare(addDays(periods[0].from, -(DAILY_DAYS + 2)), periods[periods.length - 1].to);
  const dd = makeDayData(source);
  const byPeriod = {};
  for (const per of periods) {
    const t0 = Date.now();
    byPeriod[per.id] = runPeriod(per, dd);
    console.log(`  ${per.name}: done in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  }
  const report = {
    generatedAt: new Date(nowSec * 1000).toISOString(),
    selftest: SELFTEST,
    rules: PASS_RULES,
    periods,
    variants: VARIANTS.map((v) => ({ id: v.id, name: v.name, role: v.role, why: v.why, color: v.color })),
    byPeriod,
    verdicts: verdicts(byPeriod),
  };
  writeJson(P("research.json"), report);
  const md = markdown(report);
  writeFileSync(P("research.md"), md);
  console.log("\n" + md);
  console.log("Next: node scripts/daytrade.mjs   (puts these results on the DAY TRADE tab and publishes them)");
}

main().catch((e) => {
  console.error(e.stack || e);
  process.exit(1);
});
