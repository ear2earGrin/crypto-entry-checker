import { useEffect, useMemo, useRef, useState } from "react";
import { createChart, LineStyle } from "lightweight-charts";
import { fetchKlinesRange } from "../data/binance.js";
import { Page, PageHeader, Tile } from "../ui/Page.jsx";
import { ui, T, HEX, CHART_FONT, signColor } from "../ui/theme.js";

/**
 * DAY TRADE — the day-trading lab. Robots trade BTC/ETH/SOL intraday
 * with virtual money, one of them a random control. The Mac mini's hourly job
 * (scripts/daytrade.mjs) does the trading and writes the snapshot this page
 * reads; trade charts load their 5-minute candles straight from Binance.
 */

const PUBLIC_URL = "https://raw.githubusercontent.com/ear2earGrin/crypto-entry-checker/daytrade-data/latest.json";
const DATA_URL = import.meta.env.PROD ? PUBLIC_URL : "/daytrade-data/latest.json";
const VIEW_KEY = "daytrade.view.v1";

const money = (x, sign = true) => {
  if (!Number.isFinite(x)) return "–";
  const s = `$${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return sign ? `${x > 0 ? "+" : x < 0 ? "−" : ""}${s}` : (x < 0 ? `−${s}` : s);
};
const pct = (x, d = 2) => (Number.isFinite(x) ? `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(d)}%` : "–");
const px = (x) => {
  if (!Number.isFinite(x)) return "–";
  if (x >= 1000) return x.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (x >= 10) return x.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return x.toLocaleString("en-US", { maximumFractionDigits: 4 });
};
const utc = (sec) => (sec ? `${new Date(sec * 1000).toISOString().slice(11, 16)}` : "–");
const rStr = (r) => (Number.isFinite(r) ? `${r >= 0 ? "+" : "−"}${Math.abs(r).toFixed(2)}R` : "–");
const ago = (iso) => {
  if (!iso) return "–";
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
};
const dayLabel = (key) => new Date(`${key}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const readView = () => { try { return localStorage.getItem(VIEW_KEY); } catch { return null; } };
const saveView = (v) => { try { localStorage.setItem(VIEW_KEY, v); } catch { /* private window */ } };

export default function DayTrade() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState(readView);
  const [openDay, setOpenDay] = useState(null);
  const [chartTrade, setChartTrade] = useState(null);

  async function load() {
    setLoading(true);
    try {
      const res = await fetch(`${DATA_URL}?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(res.status === 404 ? "no-data" : `HTTP ${res.status}`);
      setData(await res.json());
      setError(null);
    } catch (e) {
      setError(String(e.message || e));
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { load(); }, []);

  const strategies = useMemo(() => data?.strategies || [], [data]);
  const byId = useMemo(() => Object.fromEntries(strategies.map((s) => [s.id, s])), [strategies]);
  const hasLive = (data?.live?.days || 0) > 0;
  const activeView = view === "backtest" || (!hasLive && view !== "live") ? (data?.backtest ? "backtest" : "live") : "live";
  const block = activeView === "backtest" ? data?.backtest : data?.live;

  if (!data) {
    return (
      <Page>
        <Header loading={loading} onReload={load} />
        <div style={{ ...ui.empty, textAlign: "left", lineHeight: 1.7 }}>
          {loading ? "Loading the lab…" : (
            <>
              <b style={{ color: T.ink }}>No day-trading data yet{error && error !== "no-data" ? ` (${error})` : ""}.</b><br />
              The robots run on the Mac mini. In Terminal, in the project folder:
              <pre style={{ ...ui.inset, fontFamily: T.mono, fontSize: 12, whiteSpace: "pre-wrap", margin: "10px 0" }}>{"git pull\nnode scripts/daytrade.mjs          # first run: downloads 6 months of candles for the backtest\nnode scripts/daytrade-install.mjs  # then run it every hour automatically"}</pre>
            </>
          )}
        </div>
      </Page>
    );
  }

  const ranked = [...strategies].sort((a, b) => (block?.accounts?.[b.id]?.stats?.equity ?? 0) - (block?.accounts?.[a.id]?.stats?.equity ?? 0));
  const coin = strategies.find((s) => s.control);
  const coinEq = block?.accounts?.[coin?.id]?.stats?.equity;

  return (
    <Page>
      <Header loading={loading} onReload={load} data={data} />

      {data.selftest && <div style={ui.bannerWarn}><b>Selftest data:</b> synthetic candles, not real prices. Run node scripts/daytrade.mjs on the Mac for the real lab.</div>}
      {data.health && !data.health.ok && <div style={ui.bannerBad}><b>Data problem on the last run:</b> {data.health.errors.join(" · ")}. It retries every hour; finished days are filled in once data is back.</div>}

      <section style={ui.panel}>
        <p style={{ margin: 0, lineHeight: 1.6 }}>
          {strategies.length} robots day-trade <b>{data.symbols.join(", ")}</b> with <b>{money(data.account.startEquity, false)} of virtual money each</b>.
          They risk {data.account.riskPct}% per trade and pay realistic futures fees and slippage. Most close everything by the end of the day;
          {strategies.some((s) => s.managed) ? ` the ${strategies.filter((s) => s.managed).map((s) => s.name).join(" and ")} take profits in thirds and may hold a protected runner for a few days.` : " none hold anything overnight."}
          {" "}Every finished day is written to the record once, using rules frozen on {data.rulesFrozen}.
        </p>
        <p style={{ ...ui.small, margin: 0 }}>
          <b style={{ color: T.ink }}>How to judge it:</b> most day-trading strategies lose after costs. The <b style={{ color: T.ink }}>Coin Flip</b> robot trades at random with the
          same risk and costs, so it shows what fees and luck do on their own. A robot only has an edge if it beats the coin flip, and that takes months of trades to tell, not days.
        </p>
      </section>

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <button style={activeView === "live" ? ui.btnPrimary : ui.btn} onClick={() => { setView("live"); saveView("live"); }}>
          Live record {hasLive ? `· ${data.live.days} day${data.live.days === 1 ? "" : "s"}` : `· starts ${data.epoch}`}
        </button>
        {data.backtest && (
          <button style={activeView === "backtest" ? ui.btnPrimary : ui.btn} onClick={() => { setView("backtest"); saveView("backtest"); }}>
            Backtest · {data.backtest.days} days before launch
          </button>
        )}
        <span style={ui.small}>
          {activeView === "backtest"
            ? `${data.backtest.from} → ${data.backtest.to}. The same rules, not tuned to this period. A preview, not proof.`
            : hasLive ? `${data.live.from} → ${data.live.to}. The real out-of-sample test.` : `The live record starts ${data.epoch}. Until then, see the backtest and today's preview.`}
        </span>
      </div>

      {block?.accounts ? (
        <>
          <div style={ui.tableWrap}>
            <table style={ui.table}>
              <thead>
                <tr>{["Robot", "Account", "Return", "Trades", "Win rate", "Avg R", "Profit factor", "Max drawdown", "Costs paid", "vs coin flip"].map((h) => <th key={h} style={ui.th}>{h}</th>)}</tr>
              </thead>
              <tbody>
                {ranked.map((s) => {
                  const st = block.accounts[s.id].stats;
                  const costs = (st.fees || 0) + (st.slippage || 0) + (st.funding || 0);
                  return (
                    <tr key={s.id}>
                      <td style={{ ...ui.td, fontFamily: T.body }}>
                        <span style={{ display: "inline-block", width: 10, height: 10, borderRadius: 2, background: s.color, marginRight: 8 }} />
                        <b>{s.name}</b> <span style={{ color: T.muted }}>{s.style}</span>
                      </td>
                      <td style={ui.td}>{money(st.equity, false)}</td>
                      <td style={{ ...ui.td, color: signColor(st.returnPct) }}>{pct(st.returnPct)}</td>
                      <td style={ui.td}>{st.trades} <span style={{ color: T.muted }}>({st.longs}L/{st.shorts}S)</span></td>
                      <td style={ui.td}>{st.winRate === null ? "–" : `${st.winRate.toFixed(0)}%`}</td>
                      <td style={{ ...ui.td, color: signColor(st.avgR) }}>{st.avgR === null ? "–" : st.avgR.toFixed(2)}</td>
                      <td style={ui.td}>{st.profitFactor === null ? "–" : st.profitFactor.toFixed(2)}</td>
                      <td style={ui.td}>{st.maxDDPct.toFixed(1)}%</td>
                      <td style={{ ...ui.td, color: T.muted }}>{money(costs, false)}</td>
                      <td style={ui.td}>
                        {s.control ? <span style={{ color: T.muted }}>the baseline</span>
                          : Number.isFinite(coinEq) ? <span style={{ color: st.equity > coinEq ? T.up : T.down }}>{st.equity > coinEq ? "beating it" : "behind it"} ({money(st.equity - coinEq)})</span> : "–"}
                      </td>
                    </tr>
                  );
                })}
                {block.hold && (
                  <tr>
                    <td style={{ ...ui.td, fontFamily: T.body }}>
                      <span style={{ display: "inline-block", width: 10, height: 2, background: data.benchmark.color, marginRight: 8, verticalAlign: "middle" }} />
                      <b>{data.benchmark.name}</b> <span style={{ color: T.muted }}>benchmark</span>
                    </td>
                    <td style={ui.td}>{money(block.hold.curve.at(-1)?.equity, false)}</td>
                    <td style={{ ...ui.td, color: signColor(block.hold.returnPct) }}>{pct(block.hold.returnPct)}</td>
                    <td style={ui.td} colSpan={4}><span style={{ color: T.muted }}>bought at the start, never sold</span></td>
                    <td style={ui.td}>{block.hold.maxDDPct.toFixed(1)}%</td>
                    <td style={ui.td} colSpan={2} />
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <EquityChart block={block} strategies={strategies} benchmark={data.benchmark} start={data.account.startEquity} />
        </>
      ) : (
        <div style={ui.empty}>Nothing recorded yet. The live record starts {data.epoch}; the first finished day appears after 00:00 UTC that night.</div>
      )}

      {data.today && <TodayPanel today={data.today} strategies={strategies} onPick={setChartTrade} picked={chartTrade} />}
      {chartTrade && <TradeChart trade={chartTrade} color={byId[chartTrade.strategy]?.color} onClose={() => setChartTrade(null)} robot={byId[chartTrade.strategy]?.name} />}

      <section style={ui.panel}>
        <h2 style={ui.h2}>Trade journal</h2>
        <p style={ui.small}>Every finished UTC day, newest first. Click a day to see each trade and why it was taken; click a trade to see it on the chart.</p>
        {data.journal?.length ? data.journal.map((d) => {
          const isOpen = openDay === d.day || (openDay === null && d === data.journal[0]);
          const here = strategies.filter((s) => d.results[s.id]);
          const dayPnl = (s) => d.results[s.id].endEquity - d.results[s.id].startEquity; // includes open runners' change
          const trades = here.flatMap((s) => d.results[s.id].trades).sort((a, b) => a.entryTime - b.entryTime);
          const held = here.flatMap((s) => d.results[s.id].open || []);
          return (
            <div key={d.day} style={{ ...ui.inset, display: "grid", gap: 10 }}>
              <button onClick={() => setOpenDay(isOpen ? "" : d.day)} style={{ all: "unset", cursor: "pointer", display: "flex", flexWrap: "wrap", gap: "6px 16px", alignItems: "baseline" }}>
                <b style={{ fontFamily: T.display, fontSize: 16 }}>{dayLabel(d.day)}</b>
                {here.map((s) => (
                  <span key={s.id} style={{ fontFamily: T.mono, fontSize: 12 }}>
                    <span style={{ color: s.color }}>■</span> {s.name.replace(" Bot", "")} <span style={{ color: signColor(dayPnl(s)) }}>{money(dayPnl(s))}</span>
                  </span>
                ))}
                <span style={{ ...ui.small, marginLeft: "auto" }}>{trades.length} closed{held.length ? ` · ${held.length} held overnight` : ""} {isOpen ? "▲" : "▼"}</span>
              </button>
              {isOpen && <TradeList trades={[...trades, ...held]} byId={byId} notes={d.results} strategies={here} onPick={setChartTrade} picked={chartTrade} heldLabel="held overnight" dayKey={d.day} />}
            </div>
          );
        }) : <p style={ui.small}>No finished days in the live record yet.</p>}
      </section>

      {data.research && <ResearchPanel research={data.research} />}

      <section style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 14 }}>
        {strategies.map((s) => (
          <div key={s.id} style={{ ...ui.panel, borderTop: `3px solid ${s.color}` }}>
            <div>
              <span style={ui.eyebrow}>{s.style}{s.control ? " · control" : ""}</span>
              <h2 style={ui.h2}>{s.name}</h2>
            </div>
            <ul style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 6, fontSize: 13.5, lineHeight: 1.5 }}>
              {s.rules.map((r) => <li key={r}>{r}</li>)}
            </ul>
            <p style={ui.small}>{s.origin}</p>
          </div>
        ))}
      </section>

      <p style={ui.foot}>
        Assumptions: Binance spot 5-minute candles stand in for perpetual futures. Every fill pays {data.account.feePct}% fee and {data.account.slippagePct}% slippage
        ({(2 * (data.account.feePct + data.account.slippagePct)).toFixed(2)}% round trip), plus {data.account.fundingPct}% funding for each 00/08/16 UTC settlement held through.
        Stops fill at the stop, or at the open when a candle gaps past it; if a candle touches both stop and target, the stop counts. Signals use only finished candles;
        market entries fill at the next candle's open. Trades with a stop closer than {(data.account.minStopCostMultiple * 2 * (data.account.feePct + data.account.slippagePct)).toFixed(2)}%
        are skipped (costs would eat over a third of the risk). Each position is capped at {data.account.maxNotionalX}× the account. Days are UTC days; times are UTC.
        Rules v{data.rulesVersion}: a finished day is never recalculated, and any rule change applies only from the day it's made.
      </p>
    </Page>
  );
}

function Header({ loading, onReload, data }) {
  return (
    <PageHeader
      eyebrow="Day trading lab · virtual money"
      title="Day Trading Lab"
      actions={<button style={ui.btn} onClick={onReload} disabled={loading}>{loading ? "Loading…" : "Reload"}</button>}
    >
      <p style={ui.small}>
        Robots that trade intraday with virtual money, a random coin flip to measure them against, and two that test scaling out and two-way trading.
        The Mac mini updates this every hour; each day is finalized after 00:00 UTC.
        {data ? ` Last update ${ago(data.generatedAt)}.` : ""}
      </p>
    </PageHeader>
  );
}

function TodayPanel({ today, strategies, onPick, picked }) {
  const total = strategies.reduce((s, x) => s + today.results[x.id].pnl + today.results[x.id].unrealized, 0);
  return (
    <section style={ui.panel}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "baseline", justifyContent: "space-between" }}>
        <h2 style={ui.h2}>Today so far <span style={{ color: T.muted, fontSize: 15 }}>{dayLabel(today.day)}{today.preview ? " · preview, before the live record starts" : ""}</span></h2>
        <span style={ui.small}>up to {utc(today.updatedTo)} UTC · all robots {money(total)} (open trades at the latest price)</span>
      </div>
      <div style={ui.tiles}>
        {strategies.map((s) => {
          const r = today.results[s.id];
          const v = r.pnl + r.unrealized;
          return <Tile key={s.id} label={s.name} value={money(v)} sub={`${r.trades.length} closed · ${r.open.length} open`} good={v > 0} bad={v < 0} />;
        })}
      </div>
      <TradeList
        trades={strategies.flatMap((s) => [...today.results[s.id].trades, ...today.results[s.id].open]).sort((a, b) => a.entryTime - b.entryTime)}
        byId={Object.fromEntries(strategies.map((s) => [s.id, s]))}
        notes={today.results}
        strategies={strategies}
        onPick={onPick}
        picked={picked}
        dayKey={today.day}
      />
    </section>
  );
}

const shortDay = (sec) => new Date(sec * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const KIND = { main: "scaled", counter: "counter-trade" };

function TradeList({ trades, byId, notes, strategies, onPick, picked, heldLabel = "open", dayKey }) {
  const sameDay = (sec) => !dayKey || new Date(sec * 1000).toISOString().slice(0, 10) === dayKey;
  const stamp = (sec) => (sameDay(sec) ? utc(sec) : `${shortDay(sec)} ${utc(sec)}`);
  const quiet = strategies.flatMap((s) => Object.entries(notes[s.id]?.notes || {}).map(([sym, n]) => ({ robot: s.name, color: s.color, sym, n })));
  return (
    <>
      {trades.length > 0 ? (
        <div style={ui.tableWrap}>
          <table style={ui.table}>
            <thead><tr>{["Time (UTC)", "Robot", "Coin", "Side", "Entry → exit", "Exit", "Result", "R", "Why it traded"].map((h) => <th key={h} style={ui.th}>{h}</th>)}</tr></thead>
            <tbody>
              {trades.map((t) => {
                const s = byId[t.strategy];
                const sel = picked && picked.strategy === t.strategy && picked.symbol === t.symbol && picked.entryTime === t.entryTime;
                return (
                  <tr key={`${t.strategy}|${t.symbol}|${t.entryTime}`} onClick={() => onPick(t)} style={{ cursor: "pointer", background: sel ? T.flatBg : undefined }} title="Show this trade on the chart">
                    <td style={ui.td}>{stamp(t.entryTime)}–{t.open ? (heldLabel === "open" ? "now" : "") : stamp(t.exitTime)}</td>
                    <td style={{ ...ui.td, fontFamily: T.body }}>
                      <span style={{ color: s?.color }}>■</span> {s?.name}
                      {KIND[t.kind] && <span style={{ ...ui.badge, marginLeft: 6, background: T.flatBg, color: T.muted }}>{KIND[t.kind]}</span>}
                    </td>
                    <td style={ui.td}>{t.symbol}</td>
                    <td style={{ ...ui.td, color: t.side === "LONG" ? T.up : T.down }}>{t.side === "LONG" ? "Long" : "Short"}</td>
                    <td style={ui.td}>{px(t.entry)} → {px(t.exit)}</td>
                    <td style={{ ...ui.td, whiteSpace: "normal", minWidth: 150 }}>
                      {t.open ? <span style={{ color: T.warn }}>{heldLabel}{t.stop ? ` · stop ${px(t.stop)}` : ""}</span> : t.reason}
                      {t.fills?.length > (t.open ? 0 : 1) && (
                        <div style={{ fontSize: 11, color: T.muted, marginTop: 2 }}>
                          {t.fills.filter((f, i) => t.open || i < t.fills.length - 1).map((f) => `${f.reason.replace("took ", "")} ${money(f.pnl)}`).join(" · ")}
                        </div>
                      )}
                    </td>
                    <td style={{ ...ui.td, color: signColor(t.pnl) }}>{money(t.pnl)}</td>
                    <td style={{ ...ui.td, color: signColor(t.r) }}>{rStr(t.r)}</td>
                    <td style={{ ...ui.td, whiteSpace: "normal", fontFamily: T.body, color: T.muted, minWidth: 280, maxWidth: 520 }}>{t.why}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : <p style={ui.small}>No trades.</p>}
      {quiet.length > 0 && (
        <details>
          <summary style={{ ...ui.small, cursor: "pointer" }}>Why some robots didn't trade ({quiet.length})</summary>
          <ul style={{ margin: "8px 0 0", paddingLeft: 18, display: "grid", gap: 4, fontSize: 13 }}>
            {quiet.map((q) => <li key={`${q.robot}|${q.sym}`}><span style={{ color: q.color }}>■</span> {q.robot} · {q.sym}: <span style={{ color: T.muted }}>{q.n}</span></li>)}
          </ul>
        </details>
      )}
    </>
  );
}

function EquityChart({ block, strategies, benchmark, start }) {
  const el = useRef(null);
  useEffect(() => {
    const node = el.current;
    if (!node || !block?.accounts) return undefined;
    const chart = createChart(node, {
      width: node.clientWidth || 800,
      height: 300,
      layout: { background: { color: HEX.panel }, textColor: HEX.muted, fontFamily: CHART_FONT },
      grid: { vertLines: { visible: false }, horzLines: { color: HEX.line } },
      rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false },
    });
    const toPoints = (curve) => {
      if (!curve.length) return [];
      const first = Date.parse(`${curve[0].day}T00:00:00Z`) / 1000;
      return [{ time: first - 86400, value: start }, ...curve.map((p) => ({ time: Date.parse(`${p.day}T00:00:00Z`) / 1000, value: p.equity }))];
    };
    for (const s of strategies) {
      const line = chart.addLineSeries({ color: s.color, lineWidth: s.control ? 1 : 2, lineStyle: s.control ? LineStyle.Dashed : LineStyle.Solid, priceLineVisible: false, lastValueVisible: true, title: s.name.replace(" Bot", "") });
      line.setData(toPoints(block.accounts[s.id].curve));
    }
    if (block.hold?.curve?.length) {
      const hold = chart.addLineSeries({ color: benchmark.color, lineWidth: 1, lineStyle: LineStyle.Dotted, priceLineVisible: false, lastValueVisible: true, title: "Hold BTC" });
      hold.setData(toPoints(block.hold.curve));
    }
    chart.timeScale().fitContent();
    const onResize = () => chart.applyOptions({ width: node.clientWidth || 800 });
    window.addEventListener("resize", onResize);
    return () => { window.removeEventListener("resize", onResize); chart.remove(); };
  }, [block, strategies, benchmark, start]);
  return (
    <section style={ui.panel}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "space-between", alignItems: "baseline" }}>
        <h2 style={ui.h2}>Account value</h2>
        <span style={ui.small}>end of each UTC day · dashed = coin flip · dotted = holding BTC</span>
      </div>
      <div ref={el} style={{ width: "100%", minWidth: 0 }} />
    </section>
  );
}

function TradeChart({ trade, color, onClose, robot }) {
  const el = useRef(null);
  const [status, setStatus] = useState("loading");
  useEffect(() => {
    const node = el.current;
    if (!node) return undefined;
    let chart = null;
    let cancelled = false;
    const dayStart = Math.floor(trade.entryTime / 86400) * 86400;
    const lastSec = trade.open ? Math.floor(Date.now() / 1000) : trade.exitTime;
    const dayEnd = Math.max(dayStart + 86400, (Math.floor(lastSec / 86400) + 1) * 86400);
    (async () => {
      try {
        const bars = await fetchKlinesRange({ asset: trade.symbol, timeframe: "5m", startTime: dayStart * 1000, endTime: dayEnd * 1000 - 1 });
        if (cancelled) return;
        const day = bars.filter((b) => b.time >= dayStart && b.time < dayEnd);
        chart = createChart(node, {
          width: node.clientWidth || 800,
          height: 360,
          layout: { background: { color: HEX.panel }, textColor: HEX.muted, fontFamily: CHART_FONT },
          grid: { vertLines: { visible: false }, horzLines: { color: HEX.line } },
          rightPriceScale: { borderVisible: false },
          timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false },
        });
        const precision = trade.entry >= 1000 ? 0 : trade.entry >= 10 ? 2 : 4;
        const series = chart.addCandlestickSeries({
          upColor: HEX.up, downColor: HEX.down, borderVisible: false, wickUpColor: HEX.up, wickDownColor: HEX.down,
          priceFormat: { type: "price", precision, minMove: 1 / 10 ** precision },
        });
        series.setData(day.map((b) => ({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close })));
        const snap = (t) => Math.floor(t / 300) * 300;
        const long = trade.side === "LONG";
        const markers = [
          { time: snap(trade.entryTime), position: long ? "belowBar" : "aboveBar", color: color || HEX.accent, shape: long ? "arrowUp" : "arrowDown", text: `${long ? "Buy" : "Short"} ${px(trade.entry)}` },
        ];
        if (trade.fills?.length) {
          for (const f of trade.fills) {
            markers.push({ time: snap(f.time), position: long ? "aboveBar" : "belowBar", color: f.pnl >= 0 ? HEX.up : HEX.down, shape: "circle", text: `${f.reason.replace("took ", "")} ${money(f.pnl)}` });
          }
        } else if (!trade.open) {
          markers.push({ time: snap(trade.exitTime), position: long ? "aboveBar" : "belowBar", color: trade.pnl >= 0 ? HEX.up : HEX.down, shape: "circle", text: `${trade.reason} ${money(trade.pnl)}` });
        }
        series.setMarkers(markers.sort((a, b) => a.time - b.time));
        const startStop = trade.initialStop ?? trade.stop;
        series.createPriceLine({ price: startStop, color: HEX.down, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: "Stop" });
        if (trade.initialStop !== undefined && Math.abs(trade.stop - trade.initialStop) > 1e-9) {
          series.createPriceLine({ price: trade.stop, color: HEX.accent, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: trade.open ? "Stop now" : "Last stop" });
        }
        if (trade.kind === "main" && trade.riskDist) {
          for (const m of [1, 2]) series.createPriceLine({ price: trade.rawEntry + (long ? 1 : -1) * m * trade.riskDist, color: HEX.info, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: `+${m}R` });
        }
        if (trade.target) series.createPriceLine({ price: trade.target, color: HEX.info, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: "Target" });
        chart.timeScale().fitContent();
        setStatus("ok");
      } catch (e) {
        if (!cancelled) setStatus(`Couldn't load candles: ${String(e.message || e).slice(0, 120)}`);
      }
    })();
    const onResize = () => chart?.applyOptions({ width: node.clientWidth || 800 });
    window.addEventListener("resize", onResize);
    return () => { cancelled = true; window.removeEventListener("resize", onResize); chart?.remove(); };
  }, [trade, color]);

  return (
    <section style={{ ...ui.panel, borderTop: `3px solid ${color || HEX.accent}` }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "space-between", alignItems: "baseline" }}>
        <h2 style={ui.h2}>
          {robot} · {trade.symbol} {trade.side === "LONG" ? "long" : "short"} · <span style={{ color: signColor(trade.pnl) }}>{money(trade.pnl)} ({rStr(trade.r)})</span>
        </h2>
        <button style={ui.btnSmall} onClick={onClose}>Close chart</button>
      </div>
      <p style={ui.small}>
        {new Date(trade.entryTime * 1000).toISOString().slice(0, 10)} · in {utc(trade.entryTime)} at {px(trade.entry)} · {trade.open ? "still open" : `out ${utc(trade.exitTime)} at ${px(trade.exit)} (${trade.reason})`} ·
        stop {px(trade.stop)}{trade.target ? ` · target ${px(trade.target)}` : ""} · size {px(trade.qty0 ?? trade.qty)} {trade.symbol} ({money(trade.notional, false)}) · risked {money(trade.riskUsd, false)} ·
        costs {money((trade.fees || 0) + (trade.slippage || 0) + (trade.funding || 0), false)}
      </p>
      <p style={{ margin: 0, fontSize: 13.5 }}>{trade.why}</p>
      {status !== "ok" && <p style={ui.small}>{status === "loading" ? "Loading 5-minute candles…" : status}</p>}
      <div ref={el} style={{ width: "100%", minWidth: 0 }} />
    </section>
  );
}

function ResearchPanel({ research }) {
  const periods = research.periods.filter((p) => p.id !== "seen");
  const seen = research.periods.find((p) => p.id === "seen");
  const cell = (x) => (
    <>
      <span style={{ color: signColor(x.returnPct) }}>{pct(x.returnPct, 1)}</span>
      <span style={{ color: T.muted }}> · {x.trades} tr · {Number.isFinite(x.avgR) ? `${x.avgR >= 0 ? "+" : "−"}${Math.abs(x.avgR).toFixed(2)}R` : "–"}</span>
    </>
  );
  return (
    <section style={ui.panel}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "space-between", alignItems: "baseline" }}>
        <h2 style={ui.h2}>Research: can any variant beat costs?</h2>
        <span style={ui.small}>run {ago(research.generatedAt)}{research.selftest ? " · selftest data" : ""}</span>
      </div>
      <p style={ui.small}>
        Each variant changes one thing, chosen before any results. A variant passes only if it makes money after costs and beats the Coin Flip
        in <b style={{ color: T.ink }}>two periods neither of us had looked at</b>. Each period starts fresh at $10,000.
      </p>
      <div style={ui.tableWrap}>
        <table style={ui.table}>
          <thead>
            <tr>
              <th style={ui.th}>Robot</th>
              {periods.map((p) => <th key={p.id} style={ui.th}>{p.name.replace(" (unseen)", "")}<br /><span style={{ textTransform: "none", letterSpacing: 0 }}>{p.from} → {p.to}</span></th>)}
              {seen && <th style={ui.th}>Already seen<br /><span style={{ textTransform: "none", letterSpacing: 0 }}>{seen.from} → {seen.to}</span></th>}
              <th style={ui.th}>Verdict</th>
            </tr>
          </thead>
          <tbody>
            {research.variants.map((v) => {
              const vd = research.verdicts[v.id];
              return (
                <tr key={v.id}>
                  <td style={{ ...ui.td, fontFamily: T.body, whiteSpace: "normal", minWidth: 200 }} title={v.why}>
                    <b>{v.name}</b> <span style={{ color: T.muted }}>{v.role === "variant" ? "" : v.role}</span>
                  </td>
                  {periods.map((p) => <td key={p.id} style={ui.td}>{cell(research.byPeriod[p.id].results[v.id])}</td>)}
                  {seen && <td style={ui.td}>{cell(research.byPeriod.seen.results[v.id])}</td>}
                  <td style={{ ...ui.td, whiteSpace: "normal", minWidth: 220, fontFamily: T.body }}>
                    {vd.pass === null ? <span style={{ color: T.muted }}>the bar to clear</span>
                      : vd.pass ? <b style={{ color: T.up }}>Pass: candidate for the live lab</b>
                      : <span style={{ color: T.muted }}><b style={{ color: T.down }}>Fail</b>: {vd.reasons[0]}{vd.reasons.length > 1 ? ` (+${vd.reasons.length - 1} more)` : ""}</span>}
                  </td>
                </tr>
              );
            })}
            <tr>
              <td style={{ ...ui.td, fontFamily: T.body }}><b>Hold BTC</b> <span style={{ color: T.muted }}>benchmark</span></td>
              {periods.map((p) => <td key={p.id} style={{ ...ui.td, color: signColor(research.byPeriod[p.id].hold.returnPct) }}>{pct(research.byPeriod[p.id].hold.returnPct, 1)}</td>)}
              {seen && <td style={{ ...ui.td, color: signColor(research.byPeriod.seen.hold.returnPct) }}>{pct(research.byPeriod.seen.hold.returnPct, 1)}</td>}
              <td style={ui.td} />
            </tr>
          </tbody>
        </table>
      </div>
      <details>
        <summary style={{ ...ui.small, cursor: "pointer" }}>Why each variant exists</summary>
        <ul style={{ margin: "8px 0 0", paddingLeft: 18, display: "grid", gap: 6, fontSize: 13, lineHeight: 1.5 }}>
          {research.variants.map((v) => <li key={v.id}><b>{v.name}:</b> <span style={{ color: T.muted }}>{v.why}</span></li>)}
        </ul>
      </details>
    </section>
  );
}
