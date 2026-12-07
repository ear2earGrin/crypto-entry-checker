# Day-trading lab

Four robots day-trade BTC, ETH and SOL with $10,000 of virtual money each, flat
by the end of every UTC day. One robot is a random control. The point is to
measure, honestly and in public, whether any simple day-trading rule makes
money after realistic costs.

Built 2026-12-07 at the owner's request: "trade like day trading, virtual
money, you decide the rules, make it observable every day".

## The robots (rules v1.0, frozen 2026-12-07)

| Robot | Idea | Entry | Stop | Exit |
|---|---|---|---|---|
| Breakout Bot | Larry Williams volatility breakout | stop order at today's open ± 0.5 × yesterday's range, in the direction of the 5-day average | today's open | stop or end of day |
| US Open Bot | Opening-range breakout at the New York open | first 5-min close outside the 09:30–10:00 NY range, next candle's open | other side of the range | 2R target, stop, or 16:00 NY |
| Snapback Bot | Mean reversion on 15-min candles | close outside Bollinger (20, 2.5σ) with RSI(14) < 25 / > 75, next open | 2 × 15-min ATR | back at the 20-candle average, 4 h, stop, or end of day; max 3/day |
| Coin Flip (control) | No edge by design | seeded random time 01–21 UTC and direction | 0.5 × yesterday's range | stop or end of day |

Exact parameters live in `src/daytrade/config.js`; the code in
`src/daytrade/strategies.js` is the rulebook.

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
