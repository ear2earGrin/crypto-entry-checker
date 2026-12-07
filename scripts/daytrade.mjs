#!/usr/bin/env node
/**
 * Day-trading lab runner. launchd runs it hourly on the Mac mini
 * (scripts/daytrade-install.mjs). Each run:
 *
 *   1. Backtest (once per rules version): the same untouched rules on the
 *      BACKTEST_DAYS before the live record starts, so there's an immediate
 *      answer to "how would this have done?".
 *   2. Live record: every finished UTC day from EPOCH on that isn't recorded
 *      yet is replayed from 5-minute candles and written to the record ONCE.
 *      Finished days are never recalculated, so a missed run (Mac asleep)
 *      just means the day is filled in later, identically.
 *   3. Today so far: the same robots on today's candles up to the last
 *      closed 5-minute candle, open positions marked to market.
 *   4. Writes latest.json (the DAY TRADE tab), status.md, journal.md, a
 *      morning phone summary of finished days, and publishes the snapshot to
 *      the daytrade-data branch for pm-brief.com.
 *
 * Usage:
 *   node scripts/daytrade.mjs                 # normal run
 *   node scripts/daytrade.mjs --rebacktest    # recompute the pre-launch backtest
 *   node scripts/daytrade.mjs --publish-now   # publish the current snapshot and report
 *   node scripts/daytrade.mjs --selftest      # synthetic candles, no network
 */

import { readFileSync, writeFileSync, mkdirSync, appendFileSync, existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { ACCOUNT, STRATEGIES, SYMBOLS, EPOCH, BACKTEST_DAYS, RULES_VERSION, RULES_FROZEN, BENCHMARK } from "../src/daytrade/config.js";
import { DAY_SEC, dayStartSec, dayKeyOf, addDays, dayRange, weekdayOf } from "../src/daytrade/time.js";
import { simulateDay, accountStats, holdCurve } from "../src/daytrade/ledger.js";
import { mulberry32, hashString } from "../src/daytrade/engine.js";
import { fetchKlinesRange, dropUnclosed } from "./lib/data.mjs";
import { publishSnapshot, DAYTRADE_BRANCH, PUBLIC_DAYTRADE_URL } from "./lib/publish.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const DIR = join(ROOT, "data", "daytrade");
const SELFTEST = process.argv.includes("--selftest");
const REBACKTEST = process.argv.includes("--rebacktest");
const PUBLISH_NOW = process.argv.includes("--publish-now");
const P = (name) => join(DIR, SELFTEST ? `selftest-${name}` : name);
const JOURNAL_DAYS = 30;
const WARMUP_DAYS = 7; // daily history before the first simulated day (5-day average + previous day)
const NOTIFY_FROM_UTC_HOUR = 6; // hold morning summaries until 06:00 UTC (08:00 in Bulgaria)

const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const readText = (p) => { try { return readFileSync(p, "utf8").trim() || null; } catch { return null; } };
const writeJson = (p, o) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(o)); };
const money = (x) => `${x >= 0 ? "+" : "−"}$${Math.abs(x).toFixed(2)}`;
const pctStr = (x) => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(2)}%`;
const round = (x, d = 2) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : x);
const sig = (x) => (Number.isFinite(x) ? Number(x.toPrecision(7)) : x);

function log(line) {
  mkdirSync(DIR, { recursive: true });
  appendFileSync(P("log.md"), `${line}\n`);
  console.log(line);
}

// ---------- market data ----------

const toBar = (a) => ({ time: a[0], open: a[1], high: a[2], low: a[3], close: a[4], volume: a[5] });
const fromBar = (b) => [b.time, b.open, b.high, b.low, b.close, round(b.volume, 3)];

function dailyFromBars(bars) {
  if (!bars?.length) return null;
  return {
    time: bars[0].time,
    open: bars[0].open,
    high: Math.max(...bars.map((b) => b.high)),
    low: Math.min(...bars.map((b) => b.low)),
    close: bars[bars.length - 1].close,
  };
}

/** Binance 5-minute candles with an on-disk cache of complete UTC days. */
function binanceSource() {
  const caches = {};
  const file = (sym) => join(DIR, "cache", `${sym}USDT-5m.json`);
  const load = (sym) => (caches[sym] ||= readJson(file(sym)) || { days: {} });
  return {
    async prepare(fromDay, toDay) {
      if (toDay < fromDay) return;
      for (const sym of SYMBOLS) {
        const cache = load(sym);
        const missing = dayRange(fromDay, toDay).filter((d) => !(d in cache.days));
        if (!missing.length) continue;
        const bars = await fetchKlinesRange(`${sym}USDT`, "5m", dayStartSec(missing[0]) * 1000, (dayStartSec(toDay) + DAY_SEC) * 1000 - 1);
        const byDay = {};
        for (const b of bars) (byDay[dayKeyOf(b.time)] ||= []).push(fromBar(b));
        // Only days that returned candles are cached; an empty day is fetched again next run.
        for (const d of dayRange(missing[0], toDay)) if (!(d in cache.days) && byDay[d]?.length) cache.days[d] = byDay[d];
        const keep = addDays(EPOCH, -(BACKTEST_DAYS + WARMUP_DAYS + 3));
        for (const d of Object.keys(cache.days)) if (d < keep) delete cache.days[d];
        writeJson(file(sym), cache);
      }
    },
    day(sym, dayKey) {
      return (load(sym).days[dayKey] || []).map(toBar);
    },
    async today(sym, todayKey) {
      const bars = await fetchKlinesRange(`${sym}USDT`, "5m", dayStartSec(todayKey) * 1000);
      return dropUnclosed(bars).filter((b) => dayKeyOf(b.time) === todayKey).map((b) => toBar(fromBar(b)));
    },
  };
}

/** Deterministic synthetic candles for --selftest: random walks with trend days. */
function syntheticSource(nowSec) {
  const series = {};
  const base = { BTC: 90000, ETH: 3000, SOL: 140 };
  const vol = { BTC: 0.0016, ETH: 0.002, SOL: 0.0026 };
  function build(sym) {
    if (series[sym]) return series[sym];
    const out = {};
    let px = base[sym] || 100;
    const start = addDays(EPOCH, -(BACKTEST_DAYS + WARMUP_DAYS + 2));
    for (const d of dayRange(start, dayKeyOf(nowSec))) {
      const rng = mulberry32(hashString(`${sym}|${d}|synth`));
      const drift = (rng() - 0.5) * 0.00012; // some days drift (±1.7%/day at most), most are noise
      const bars = [];
      for (let i = 0; i < 288; i++) {
        const t = dayStartSec(d) + i * 300;
        if (t + 300 > nowSec) break;
        const open = px;
        px = Math.max(1, px * (1 + drift + (rng() - 0.5) * 2 * vol[sym]));
        const hi = Math.max(open, px) * (1 + rng() * vol[sym] * 0.6);
        const lo = Math.min(open, px) * (1 - rng() * vol[sym] * 0.6);
        bars.push({ time: t, open, high: hi, low: lo, close: px, volume: 10 });
      }
      out[d] = bars;
    }
    return (series[sym] = out);
  }
  return {
    async prepare() {},
    day: (sym, dayKey) => build(sym)[dayKey] || [],
    async today(sym, todayKey) { return build(sym)[todayKey] || []; },
  };
}

/** Everything the robots need for one day and coin. */
function dayData(source, dayKey, todayBars = null) {
  const data = {};
  for (const sym of SYMBOLS) {
    const bars = todayBars ? todayBars[sym] : source.day(sym, dayKey);
    const daily = [];
    for (let k = WARMUP_DAYS; k >= 1; k--) {
      const c = dailyFromBars(source.day(sym, addDays(dayKey, -k)));
      if (c) daily.push(c);
    }
    data[sym] = { bars, prevBars: source.day(sym, addDays(dayKey, -1)), daily };
  }
  return data;
}

const btcCloseOn = (source, dayKey) => dailyFromBars(source.day("BTC", dayKey))?.close ?? null;

// ---------- compact storage ----------

function slimTrade(t) {
  const o = {
    strategy: t.strategy, symbol: t.symbol, side: t.side, open: !!t.open, kind: t.kind || "single",
    entryTime: t.entryTime, entry: sig(t.entry), rawEntry: sig(t.rawEntry), stop: sig(t.stop), target: t.target === null || t.target === undefined ? null : sig(t.target),
    qty: sig(t.qty), notional: round(t.notional), riskUsd: round(t.riskUsd), capped: !!t.capped,
    exitTime: t.exitTime, exit: sig(t.exit), reason: t.reason,
    pnl: round(t.pnl), r: round(t.r, 3), fees: round(t.fees), slippage: round(t.slippage), funding: round(t.funding),
    why: t.why,
  };
  if (t.fills) {
    Object.assign(o, {
      qty0: sig(t.qty0), initialStop: sig(t.initialStop), riskDist: sig(t.riskDist), openedDay: t.openedDay, days: t.days,
      fills: t.fills.map((f) => ({ time: f.time, qty: sig(f.qty), price: sig(f.price), reason: f.reason, pnl: round(f.pnl) })),
    });
  }
  return o;
}

// Open positions are stored whole (not rounded): tomorrow's run resumes them from exactly this state.
const fullCopy = (x) => JSON.parse(JSON.stringify(x));

function slimResults(results) {
  const out = {};
  for (const s of STRATEGIES) {
    const r = results[s.id];
    out[s.id] = {
      startEquity: round(r.startEquity), endEquity: round(r.endEquity), pnl: round(r.pnl), unrealized: round(r.unrealized),
      trades: r.trades.map(slimTrade), open: r.open.map(fullCopy), notes: r.notes,
    };
  }
  return out;
}

// ---------- accounts ----------

function summarize(days, startEquity, holdBase, source) {
  const accounts = {};
  for (const s of STRATEGIES) {
    const mine = days.filter((d) => d.results[s.id]); // a robot added later starts its record on the day it joined
    const curve = mine.map((d) => ({ day: d.dayKey, equity: d.results[s.id].endEquity }));
    const trades = mine.flatMap((d) => d.results[s.id].trades);
    const stats = accountStats({ trades, curve, startEquity });
    accounts[s.id] = { stats: roundStats(stats), curve: curve.map((p) => ({ day: p.day, equity: round(p.equity) })) };
  }
  const hold = holdCurve({ dayKeys: days.map((d) => d.dayKey), closeOn: (k) => btcCloseOn(source, k), startEquity, baseClose: holdBase });
  const holdStats = accountStats({ trades: [], curve: hold, startEquity });
  return {
    accounts,
    hold: { curve: hold.map((p) => ({ day: p.day, equity: round(p.equity) })), returnPct: round(holdStats.returnPct), maxDDPct: round(holdStats.maxDDPct) },
  };
}

function roundStats(s) {
  const o = {};
  for (const [k, v] of Object.entries(s)) {
    o[k] = typeof v === "number" ? round(v, k === "avgR" || k === "profitFactor" ? 3 : 2) : v && typeof v === "object" ? { ...v, pnl: round(v.pnl) } : v;
  }
  return o;
}

// ---------- notifications ----------

function notifyMac(title, body) {
  if (SELFTEST) return;
  const esc = (x) => String(x).replace(/"/g, "'");
  try { execFile("osascript", ["-e", `display notification "${esc(body)}" with title "${esc(title)}"`], () => {}); } catch { /* not macOS */ }
}
async function notifyPhone(title, body) {
  if (SELFTEST) return;
  const topic = readText(join(ROOT, "data", "paper", "ntfy.txt"));
  if (!topic) return;
  try {
    await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: "POST", headers: { Title: title.replace(/[^\x20-\x7E]/g, ""), Priority: "default" }, body,
    });
  } catch { /* best-effort */ }
}

function daySummary(dayKey, results, equityAfter) {
  const here = STRATEGIES.filter((s) => results[s.id]);
  const dayPnl = (r) => r.endEquity - r.startEquity; // cash plus the change in open positions
  const total = here.reduce((s, x) => s + dayPnl(results[x.id]), 0);
  const lines = here.map((s) => {
    const r = results[s.id];
    const ret = ((equityAfter[s.id] - ACCOUNT.startEquity) / ACCOUNT.startEquity) * 100;
    const runners = r.open?.length ? `, ${r.open.length} held overnight` : "";
    return `${s.name}: ${money(dayPnl(r))} (${r.trades.length} closed${runners}) · since start ${pctStr(ret)}`;
  });
  return { title: `Day lab ${dayKey}: ${money(total)} across all robots`, body: lines.join("\n") };
}

// ---------- journal ----------

const WEEKDAY = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const hhmm = (sec) => new Date(sec * 1000).toISOString().slice(11, 16);

const when = (sec, dayKey) => (dayKeyOf(sec) === dayKey ? hhmm(sec) : `${dayKeyOf(sec).slice(5)} ${hhmm(sec)}`);
const fillsLine = (t) => t.fills.map((f) => `${f.reason} @ ${sig(f.price)} (${money(f.pnl)})`).join(" · ");

function journalEntry(dayKey, results) {
  const here = STRATEGIES.filter((s) => results[s.id]);
  const lines = [`\n## ${dayKey} · ${WEEKDAY[weekdayOf(dayKey)]}`, "", "| Robot | Day P&L | Closed | Held overnight | Account |", "|---|---|---|---|---|"];
  for (const s of here) {
    const r = results[s.id];
    lines.push(`| ${s.name} | ${money(r.endEquity - r.startEquity)} | ${r.trades.length} | ${r.open?.length || 0} | $${r.endEquity.toFixed(2)} |`);
  }
  const all = here.flatMap((s) => results[s.id].trades.map((t) => ({ ...t, robot: s.name }))).sort((a, b) => a.entryTime - b.entryTime);
  if (all.length) {
    lines.push("", "Closed trades (UTC):");
    for (const t of all) {
      const tag = t.kind === "counter" ? " (counter-trade)" : t.kind === "main" ? " (scaled)" : "";
      lines.push(`- ${when(t.entryTime, dayKey)}→${when(t.exitTime, dayKey)} · ${t.robot}${tag} · ${t.symbol} ${t.side} ${sig(t.entry)} → ${sig(t.exit)} · ${t.reason} · ${money(t.pnl)} (${t.r >= 0 ? "+" : ""}${t.r.toFixed(2)}R)`);
      if (t.fills?.length > 1) lines.push(`  Exits: ${fillsLine(t)}`);
      lines.push(`  Why: ${t.why}`);
    }
  }
  const held = here.flatMap((s) => (results[s.id].open || []).map((t) => ({ ...t, robot: s.name })));
  if (held.length) {
    lines.push("", "Held overnight:");
    for (const t of held) {
      lines.push(`- ${t.robot} · ${t.symbol} ${t.side} since ${t.openedDay} ${hhmm(t.entryTime)} · entry ${sig(t.entry)} · stop now ${sig(t.stop)} · ` +
        `banked ${money(t.realized)} · open ${money(t.markPnl)} at ${sig(t.lastPrice)}`);
    }
  }
  const notes = here.flatMap((s) => Object.entries(results[s.id].notes || {}).map(([sym, n]) => `${s.name} ${sym}: ${n}`));
  if (notes.length) lines.push("", `No trade: ${notes.join("; ")}.`);
  return lines.join("\n") + "\n";
}

// ---------- main ----------

async function main() {
  const nowSec = SELFTEST ? dayStartSec(addDays(EPOCH, 5)) + 15 * 3600 + 7 * 60 : Math.floor(Date.now() / 1000);
  const today = dayKeyOf(nowSec);
  const yesterday = addDays(today, -1);
  const source = SELFTEST ? syntheticSource(nowSec) : binanceSource();
  const health = { errors: [] };

  let state = readJson(P("state.json"));
  if (!state) {
    state = { createdAt: new Date(nowSec * 1000).toISOString(), record: {}, notified: {}, pending: [], publish: null };
    log(`\n## Day-trading lab initialized ${new Date(nowSec * 1000).toISOString()} — rules v${RULES_VERSION}, live record from ${EPOCH}\n`);
  }

  if (PUBLISH_NOW) {
    if (!existsSync(P("latest.json"))) return console.log("No snapshot yet — run node scripts/daytrade.mjs first.");
    const r = runPublish(nowSec);
    state.publish = r;
    writeJson(P("state.json"), state);
    return console.log(r.ok ? `Published. pm-brief.com reads it from:\n  ${PUBLIC_DAYTRADE_URL}` : `Publish FAILED: ${r.error}`);
  }

  const start = Object.fromEntries(STRATEGIES.map((s) => [s.id, ACCOUNT.startEquity]));

  // 1) Pre-launch backtest.
  let backtest = readJson(P("backtest.json"));
  const btFrom = addDays(EPOCH, -BACKTEST_DAYS);
  const btTo = addDays(EPOCH, -1) < yesterday ? addDays(EPOCH, -1) : yesterday;
  const btNeeded = REBACKTEST || !backtest || backtest.rulesVersion !== RULES_VERSION || backtest.to !== btTo;
  if (btNeeded && btTo >= btFrom) {
    try {
      await source.prepare(addDays(btFrom, -WARMUP_DAYS), btTo);
      const equity = { ...start };
      let carry = {};
      const days = [];
      for (const dayKey of dayRange(btFrom, btTo)) {
        const results = simulateDay({ dayKey, data: dayData(source, dayKey), startEquity: equity, carry, final: true });
        carry = {};
        for (const s of STRATEGIES) {
          equity[s.id] = results[s.id].endEquity;
          carry[s.id] = results[s.id].open;
        }
        days.push({ dayKey, results });
      }
      const sum = summarize(days, ACCOUNT.startEquity, btcCloseOn(source, addDays(btFrom, -1)), source);
      backtest = { rulesVersion: RULES_VERSION, from: btFrom, to: btTo, days: days.length, computedAt: new Date(nowSec * 1000).toISOString(), ...sum };
      writeJson(P("backtest.json"), backtest);
      log(`- ${new Date(nowSec * 1000).toISOString()} backtest ${btFrom}…${btTo}: ` +
        STRATEGIES.map((s) => `${s.name} ${pctStr(sum.accounts[s.id].stats.returnPct)}`).join(", ") + `, Hold BTC ${pctStr(sum.hold.returnPct)}`);
      const key = `BT|${RULES_VERSION}`;
      if (!state.notified[key]) {
        state.notified[key] = true;
        state.pending.push({
          title: `Day lab ready: ${BACKTEST_DAYS}-day backtest`,
          body: STRATEGIES.map((s) => `${s.name}: ${pctStr(sum.accounts[s.id].stats.returnPct)} (${sum.accounts[s.id].stats.trades} trades)`).join("\n") +
            `\nHold BTC: ${pctStr(sum.hold.returnPct)}\nLive paper record starts ${EPOCH}.`,
        });
      }
    } catch (e) {
      health.errors.push(`backtest: ${String(e.message || e).slice(0, 160)}`);
      log(`- ${new Date(nowSec * 1000).toISOString()} backtest failed: ${e.message || e}`);
    }
  }

  // 2) Live record: finished days not yet written, in order, never recalculated.
  const recorded = () => Object.keys(state.record).sort();
  // Each robot's latest recorded day (robots added later haven't got the earliest days).
  const lastFor = (id) => {
    const days = recorded();
    for (let i = days.length - 1; i >= 0; i--) if (state.record[days[i]].results[id]) return state.record[days[i]].results[id];
    return null;
  };
  const equityNow = () => Object.fromEntries(STRATEGIES.map((s) => [s.id, lastFor(s.id)?.endEquity ?? ACCOUNT.startEquity]));
  const carryNow = () => Object.fromEntries(STRATEGIES.map((s) => [s.id, lastFor(s.id)?.open ?? []]));
  const todo = yesterday >= EPOCH ? dayRange(EPOCH, yesterday).filter((d) => !state.record[d]) : [];
  if (todo.length) {
    try {
      await source.prepare(addDays(todo[0], -WARMUP_DAYS), yesterday);
      for (const dayKey of todo) {
        const data = dayData(source, dayKey);
        const empty = SYMBOLS.filter((sym) => !data[sym].bars.length);
        if (empty.length) throw new Error(`no candles yet for ${empty.join(", ")} on ${dayKey}; will retry next run`);
        const results = simulateDay({ dayKey, data, startEquity: equityNow(), carry: carryNow(), final: true });
        state.record[dayKey] = { rulesVersion: RULES_VERSION, finalizedAt: new Date(nowSec * 1000).toISOString(), results: slimResults(results) };
        appendFileSync(P("journal.md"), journalEntry(dayKey, state.record[dayKey].results));
        const eq = equityNow();
        state.pending.push({ day: dayKey, ...daySummary(dayKey, state.record[dayKey].results, eq) });
        log(`- ${new Date(nowSec * 1000).toISOString()} recorded ${dayKey}: ` + STRATEGIES.map((s) => `${s.name} ${money(results[s.id].endEquity - results[s.id].startEquity)}`).join(", "));
      }
    } catch (e) {
      health.errors.push(`record: ${String(e.message || e).slice(0, 160)}`);
      log(`- ${new Date(nowSec * 1000).toISOString()} record stopped: ${e.message || e}`);
    }
  }

  // 3) Today so far.
  let todayBlock = null;
  try {
    await source.prepare(addDays(today, -WARMUP_DAYS), yesterday);
    const todayBars = {};
    for (const sym of SYMBOLS) todayBars[sym] = await source.today(sym, today);
    const results = simulateDay({ dayKey: today, data: dayData(source, today, todayBars), startEquity: equityNow(), carry: today < EPOCH ? {} : carryNow(), final: false });
    const lastBar = Math.max(0, ...SYMBOLS.map((s) => todayBars[s].at(-1)?.time ?? 0));
    todayBlock = { day: today, preview: today < EPOCH, updatedTo: lastBar ? lastBar + 300 : null, results: slimResults(results) };
  } catch (e) {
    health.errors.push(`today: ${String(e.message || e).slice(0, 160)}`);
  }

  // 4) Snapshot.
  const liveDays = recorded().map((d) => ({ dayKey: d, results: state.record[d].results }));
  const live = liveDays.length
    ? { days: liveDays.length, from: liveDays[0].dayKey, to: liveDays[liveDays.length - 1].dayKey, ...summarize(liveDays, ACCOUNT.startEquity, btcCloseOn(source, addDays(EPOCH, -1)), source) }
    : { days: 0, from: EPOCH, to: null, accounts: null, hold: null };
  const snapshot = {
    generatedAt: new Date(nowSec * 1000).toISOString(),
    selftest: SELFTEST,
    rulesVersion: RULES_VERSION,
    rulesFrozen: RULES_FROZEN,
    epoch: EPOCH,
    symbols: SYMBOLS,
    account: ACCOUNT,
    strategies: STRATEGIES.map(({ id, name, style, color, control, rules, origin, params }) => ({ id, name, style, color, control: !!control, rules, origin, params })),
    benchmark: BENCHMARK,
    live,
    today: todayBlock,
    journal: liveDays.slice(-JOURNAL_DAYS).reverse().map((d) => ({ day: d.dayKey, results: d.results })),
    backtest: backtest ? { from: backtest.from, to: backtest.to, days: backtest.days, computedAt: backtest.computedAt, accounts: backtest.accounts, hold: backtest.hold } : null,
    research: readJson(P("research.json")), // written by scripts/daytrade-research.mjs, if it has been run
    health: { ok: health.errors.length === 0, errors: health.errors },
    publish: state.publish || null,
  };
  writeJson(P("latest.json"), snapshot);
  writeFileSync(P("status.md"), statusMarkdown(snapshot));

  // 5) Morning summaries (finished days are only known after 00:00 UTC; hold them until 06:00 UTC).
  const hour = Math.floor((nowSec % DAY_SEC) / 3600);
  if (state.pending.length && (hour >= NOTIFY_FROM_UTC_HOUR || SELFTEST)) {
    const items = state.pending;
    state.pending = [];
    const msg = items.length <= 2 ? items : [{
      title: `Day lab: caught up ${items.filter((i) => i.day).length} days`,
      body: items[items.length - 1].body,
    }];
    for (const m of msg) {
      log(`- ${new Date(nowSec * 1000).toISOString()} NOTIFY ${m.title}`);
      notifyMac(m.title, m.body);
      await notifyPhone(m.title, m.body);
    }
  }

  // 6) Publish for pm-brief.com (same switch as the Scout: data/scout/publish.txt, or data/daytrade/publish.txt).
  if (!SELFTEST && (existsSync(join(DIR, "publish.txt")) || existsSync(join(ROOT, "data", "scout", "publish.txt")))) {
    state.publish = runPublish(nowSec);
  }
  writeJson(P("state.json"), state);
}

function runPublish(nowSec) {
  try {
    publishSnapshot({
      root: ROOT, file: P("latest.json"), workDir: join(DIR, "publish-repo"), branch: DAYTRADE_BRANCH,
      author: "Day Trading Lab", label: "Day lab",
      readme: "# daytrade-data\n\nAuto-published by `scripts/daytrade.mjs` on the owner's Mac mini and force-replaced every hour.\n" +
        "Read by the DAY TRADE tab on pm-brief.com. Don't edit or branch from it.\n",
    });
    return { ok: true, at: new Date(nowSec * 1000).toISOString() };
  } catch (e) {
    const msg = String(e.stderr || e.message || e).trim().split("\n").slice(-2).join(" ").slice(0, 200);
    log(`- ${new Date(nowSec * 1000).toISOString()} publish failed: ${msg}`);
    return { ok: false, at: new Date(nowSec * 1000).toISOString(), error: msg };
  }
}

function statusMarkdown(s) {
  const lines = [`# Day-trading lab — updated ${s.generatedAt}`, "", `Rules v${s.rulesVersion} (frozen ${s.rulesFrozen}) · live record from ${s.epoch} · coins ${s.symbols.join(", ")}`, ""];
  const table = (title, block) => {
    if (!block?.accounts) return;
    lines.push(`## ${title}`, "", "| Robot | Account | Return | Trades | Win rate | Avg R | Max drawdown |", "|---|---|---|---|---|---|---|");
    for (const st of s.strategies) {
      const a = block.accounts[st.id].stats;
      lines.push(`| ${st.name} | $${a.equity.toFixed(2)} | ${pctStr(a.returnPct)} | ${a.trades} | ${a.winRate === null ? "–" : `${a.winRate.toFixed(0)}%`} | ${a.avgR === null ? "–" : a.avgR.toFixed(2)} | ${a.maxDDPct.toFixed(1)}% |`);
    }
    if (block.hold) lines.push(`| Hold BTC | | ${pctStr(block.hold.returnPct)} | | | | ${block.hold.maxDDPct.toFixed(1)}% |`);
    lines.push("");
  };
  table(`Live record (${s.live.days} days)`, s.live);
  if (!s.live.days) lines.push(`Live record starts ${s.epoch}.`, "");
  if (s.today) {
    lines.push(`## Today ${s.today.day}${s.today.preview ? " (preview, before the live record starts)" : ""} — up to ${s.today.updatedTo ? hhmm(s.today.updatedTo) : "–"} UTC`, "");
    for (const st of s.strategies) {
      const r = s.today.results[st.id];
      const n = r.trades.length + r.open.length;
      lines.push(`- ${st.name}: ${money(r.pnl + r.unrealized)} (${r.trades.length} closed, ${r.open.length} open)${n ? "" : ` · ${Object.entries(r.notes).map(([k, v]) => `${k}: ${v}`).join("; ")}`}`);
    }
    lines.push("");
  }
  table(`Backtest ${s.backtest?.from ?? ""} → ${s.backtest?.to ?? ""} (rules not tuned)`, s.backtest);
  lines.push(s.health.ok ? "Data: ok" : `Data problems: ${s.health.errors.join(" | ")}`);
  return lines.join("\n") + "\n";
}

main().catch((e) => {
  log(`- ${new Date().toISOString()} ERROR ${e.stack || e}`);
  process.exit(1);
});
