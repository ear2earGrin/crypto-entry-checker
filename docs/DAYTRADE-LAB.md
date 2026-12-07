# Day-trading lab

Six robots day-trade BTC, ETH and SOL with $10,000 of virtual money each. Four
are flat by the end of every UTC day; two scale out and may hold a protected
runner for up to 5 days. One robot is a random control. The point is to
measure, honestly and in public, whether any simple day-trading rule makes
money after realistic costs.

Built 2026-12-07 at the owner's request: "trade like day trading, virtual
money, you decide the rules, make it observable every day".

## The robots (rules v1.0 + v1.1, frozen 2026-12-07)

| Robot | Idea | Entry | Stop | Exit |
|---|---|---|---|---|
| Breakout Bot | Larry Williams volatility breakout | stop order at today's open ± 0.5 × yesterday's range, in the direction of the 5-day average | today's open | stop or end of day |
| US Open Bot | Opening-range breakout at the New York open | first 5-min close outside the 09:30–10:00 NY range, next candle's open | other side of the range | 2R target, stop, or 16:00 NY |
| Snapback Bot | Mean reversion on 15-min candles | close outside Bollinger (20, 2.5σ) with RSI(14) < 25 / > 75, next open | 2 × 15-min ATR | back at the 20-candle average, 4 h, stop, or end of day; max 3/day |
| Coin Flip (control) | No edge by design | seeded random time 01–21 UTC and direction | 0.5 × yesterday's range | stop or end of day |

Added in rules v1.1 (2026-12-07, before the live record started), from the
owner's trade-management ideas. Each differs from an existing robot in exactly
one respect, so the comparison isolates the idea:

| Robot | Idea | Compare with |
|---|---|---|
| Scale-Out Bot | Breakout Bot entries; a third off at +1R (stop to breakeven, costs included), a third at +2R (stop to +1R), last third trails 3 × 1-hour ATR behind the best 1-hour close and may be held up to 5 days; trades not at +1R by day end are closed; an opposite breakout closes the runner; max 2 open trades per coin | Breakout Bot (same entries, all-in/all-out at the close) |
| Two-Way Bot | Scale-Out Bot plus counter-trades: after +2R, a 15-min close beyond Bollinger (20, 2.5σ) with RSI past 75/25 opens an opposite leg at half risk (stop 2 × 15-min ATR, target the 20-candle mean, 4 h max, day-only) while the runner stays open; opposite breakouts don't close runners, both sides are held | Scale-Out Bot (same main trades) |

**About holding both directions on one coin:** a long and a short on the same
coin net out. 0.3 long + 0.5 short makes and loses exactly what 0.2 short does;
the overlapping 0.3 earns nothing but pays fees on both legs (and, in real
hedge mode, funding on both). What the structure adds is separate stops and
targets per leg, which is equivalent to a net position with conditional orders.
The Two-Way Bot books each leg separately so the record shows whether that
structure pays for its extra costs.

Exact parameters live in `src/daytrade/config.js`; the code in
`src/daytrade/strategies.js` (single-trade robots) and `src/daytrade/managed.js`
(scaled, multi-day and two-way positions) is the rulebook.

**Why a coin flip:** day trading has a large cost hurdle (0.16% round trip
here). Over a few weeks, luck dominates. A robot only shows an edge if, over
months, it beats a robot that trades at random with the same risk and costs.

## Mechanics (`src/daytrade/engine.js`)

- Data: Binance spot 5-minute candles (stand-in for perpetual futures), via
  `binanceGet` with the market-data mirror fallback (works under a US VPN).
- Risk 0.5% of the start-of-day account per trade; a position never exceeds
  2× the account.
- Costs per fill: 0.05% taker fee + 0.03% slippage; 0.01% funding per
  00/08/16 UTC settlement held through (charged long or short).
- Trades whose stop is closer than 3 × the round-trip cost (0.48%) are
  skipped: costs would eat over a third of the risk.
- Signals use finished candles only; market entries fill at the next candle's
  open; breakout stop-entries fill at the trigger (or the open on a gap).
- Stops fill at the stop, or at the open when a candle gaps past it. A candle
  that touches both stop and target counts as the stop. On the candle a
  stop-entry filled in, a stop counts at the stop price.
- Day-end closes are stamped 23:59:59 (no next-day funding).
- Managed robots: every partial exit pays its own fee and slippage; funding is
  charged on the open quantity at each settlement; stop moves take effect from
  the next candle (the order of highs and lows inside one candle is unknown).
- Accounts are valued at market at each day's close: equity = start + cash
  realized that day + open positions at the close − their value carried in.
  Open positions are stored whole in the record and resumed from that exact
  state the next day; a recorded day is never edited.

## The record (`scripts/daytrade.mjs`)

- **Live record** from EPOCH (2026-12-08). Each finished UTC day is replayed
  from its candles and written to `data/daytrade/state.json` once, stamped with
  the rules version. It is never recalculated. A missed run (Mac asleep) only
  delays a day; the replay gives the identical result.
- **Backtest**: the same rules on the 180 days before EPOCH, computed once per
  rules version and labelled as a preview. Rules were written before seeing
  any of this data.
- **Today**: the robots on today's candles so far, open positions marked to
  the latest price. Shown as provisional.
- Outputs: `latest.json` (DAY TRADE tab), `status.md`, `journal.md` (every
  trade with its reason), a morning summary (held until 06:00 UTC) to macOS
  Notification Center and ntfy, and the snapshot published to the
  `daytrade-data` branch for pm-brief.com (same switch as the Scout:
  `data/scout/publish.txt` or `data/daytrade/publish.txt`).
- Runs hourly via `scripts/daytrade-install.mjs` (launchd).

## Changing the rules

Never edit rules in place under the same version. Bump `RULES_VERSION` in
`src/daytrade/config.js`: finished days keep the version that traded them,
new days use the new rules, and the backtest is recomputed for the new
version. Note the change and the reason in this file. Don't tune rules
against the live record — that turns the out-of-sample test into curve
fitting. Judge after at least 3 months.

## Reading results remotely

The Mac publishes `latest.json` to the public `daytrade-data` branch:
`git fetch origin daytrade-data && git show origin/daytrade-data:latest.json`.
