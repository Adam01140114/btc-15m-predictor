# Next steps

The plan for taking the BTC 15-minute Polymarket strategy from research to a go/no-go decision, and, only if the data supports it, to a small automated bot.

Last updated: Dec 8, 2026.

## Where things stand

**Established (see README for the numbers):**

- **The model predicts the direction.** It's right 54.2% of the time on 7,124 held-out official Polymarket outcomes, and about 57% on its confident calls. The signal is mean reversion over 10 minutes to 4 hours, plus the "head start": the price to beat is a 60-second average, so the last minute's move gives one side a small lead.
- **It doesn't beat Polymarket's prices.** Market makers price the same information in within about 10–20 seconds of each window opening. At any price recorded after a decision, every configuration tested lost money after fees. That covers 90 entry-minute × bet-side × fee combinations, boosted trees, an average of the two models, and ETH, futures and open-interest data.
- **The qualification test fails.** The averaged model, deciding at the open: −6% per bet, with a 95% range of −4.8¢ to −0.9¢ per share.

**Not yet tested (the only open lever): speed.** About 5 seconds before a window opens, live Binance trades already show most of the head start, before the book reprices. No public second-by-second Polymarket history exists, so it has to be recorded:

- `src/record_live.mjs` records the global Polymarket order book, Binance per-second trades and official outcomes.
- `src/replay_live.mjs` replays them. It tests decisions 10, 5 and 2 seconds before the open and orders landing 0.25–30 seconds after, with liquidity checks. It has been verified end to end on one fully recorded window.

**Polymarket US facts** (from docs.polymarket.us and the official `polymarket-us` SDK):

| | |
|---|---|
| Settlement | CF Benchmarks BRTI. The open and close are each the average of 60 per-second prices in the minute before the boundary. Up pays if close ≥ open. The global market uses Chainlink's 60-second TWAP instead. |
| Trading window | Opens about 90 s before each window starts; the last trade is at the window end. |
| Taker fee | Θ × shares × p × (1 − p). App: Θ = 0.11 below $10K 30-day volume, which is 2.75¢ per share at 50¢. API: Θ = 0.0695 with a **70% rebate through Dec 31, 2026**, about 0.5¢ per share. |
| Market data | `gateway.polymarket.us` is **public**. The SDK's `markets.book()` and `markets.bbo()` call it without auth. `api.polymarket.us` needs Ed25519-signed headers. |
| BTC 15-min series | `GET https://gateway.polymarket.us/v1/series?slug=btc-updown-15m` returns series **id 375**. |

## Phase 1: Collect second-by-second data (2–4 weeks)

**Goal:** about 1,000–2,500 fully recorded windows (96 per day) of both order books plus Binance seconds.

1. **Add the Polymarket US order book to the recorder.** This was started and then paused. What's known:
   - List the series' upcoming events: `GET /v1/events?seriesId=375&active=true&startTimeMin=<ISO>&startTimeMax=<ISO>` (params per the SDK's `EventsListParams`). Each event's `markets[]` has a `slug`. **Don't parse or guess slugs.** A guessed `btc-updown-15m-YYYY-MM-DD-HHMMz` returned 404; the docs' example symbol is `cpc-btc-updown-15m-…`. Identify the window by `assetPriceTerms.windowStart` / `windowEnd`.
   - Poll `GET https://gateway.polymarket.us/v1/markets/{slug}/bbo` about 2× per second for the current and next window. The rate limit is 25 requests per second, shared. Record `bestBid`, `bestAsk`, `bidShares`, `askShares`, `currentPx`, `state` and the local receive time. Use `/book` instead if depth beyond the top level matters.
   - The US market is one long/short book. Buying **Up** pays the ask; buying **Down** sells the long side, so its cost is about 1 − best bid. Confirm the exact mapping against `marketSides` before relying on it.
   - Record `priceToBeat` (published a few seconds after the open) and the settlement from `GET /v1/markets/{slug}/settlement` or `assetPriceTerms.settlementPrice`.
   - The US WebSocket (`wss://api.polymarket.us/v1/ws/markets`) needs API-key signing. Polling the public gateway avoids handling keys at all.
2. **Move the recorder to the always-on Mac:** `nohup node src/record_live.mjs > recorder.log 2>&1 &` inside the repo. Check it daily: the log, file growth, and `out` records appearing.
3. **Add health checks to the recorder:**
   - a daily summary line per venue (windows recorded, seconds missing, book gaps)
   - one reconnect log line per disconnect
   - gzip of finished days

   A week of uncompressed data is about 50–100 MB.
4. **Also record the BRTI-relevant reference,** if a free source exists. Otherwise record Coinbase/Kraken per-second prices to approximate BRTI, since US settlement isn't Binance-based. Binance matched the global market's official result 97% of the time; measure the same agreement for US outcomes.

**Done when:** at least 10 days of continuous recording, at least 1,000 settled windows on each venue, and under 1% missing seconds.

## Phase 2: Analyze speed and venue differences (1–2 days of work)

Run `node src/replay_live.mjs`, extended to take a `--venue global|us` flag, and answer these questions in order:

1. **Does a pre-open decision (−10 s, −5 s, −2 s) beat the asks actually on the book?** Report win rate, profit per share, a day-block bootstrap 95% range, and the share of bets skipped for thin liquidity.
2. **How fast does each book reprice after the open?** For each window, record the seconds until the Up price moves halfway toward the model's at-open probability. Compare global vs US. If the US book is consistently slower, that is the edge to target.
3. **What latency can we actually achieve from the Mac?** Measure Binance WebSocket delay (exchange event time vs receipt) and US API round-trip time (BBO request, and order placement in validate/preview mode). Use the measured p95 latency, not the best case, in the replay.
4. **Is there enough size?** Shares offered at the ask during the first seconds, compared with intended bet sizes ($5–$25).
5. **Fee sensitivity:** API fee with and without the 70% rebate (Θ_eff = 0.021 vs 0.0695). **The rebate ends Dec 31, 2026** unless extended, so the result must hold at full fees too.

**Decision gate.** Proceed to Phase 3 only if **all** of these hold for one fixed timing chosen in advance:

- at least 1,000 bets
- bootstrap lower bound of profit per share above 0 at the measured p95 latency
- still profitable at full API fees (Θ = 0.0695) and with +1¢ slippage
- profitable in both halves of the recording period
- profit factor above 1.25

If it fails, **stop here.** The conclusion is then that this market is efficient for a retail participant. Keep the web tool only as an informational predictor.

## Phase 3: Paper-trading bot (at least 30 days, only if Phase 2 passes)

An automated bot is the only way to act within seconds. A person in the app is too slow, and pays about 5× the fee.

1. **Architecture** (Node, no extra packages, reusing `web/core.js` for features):
   - *Feeds:* Binance WebSocket (per-second bars plus the forming minute) and the US book via the public gateway.
   - *Decision engine:* at the timing chosen in Phase 2, compute the probability, find the executable ask for each side, and calculate EV = p − ask − fee. Bet only if EV ≥ the margin chosen in Phase 2.
   - *Paper execution:* log the order the bot *would* place, then read the book at the expected arrival time to decide fill or no-fill, including partial fills. Record actual vs simulated fills.
   - *Ledger:* every decision, including skipped ones with the reason, plus the outcome and P&L, in an append-only JSONL file with a daily summary.
2. **Risk rules** (enforced in code, even in paper mode):
   - 1% of bankroll per bet at most, starting at 0.25%; ¼-Kelly capped by that
   - 3% daily and 5% weekly loss limits, after which trading stops for the day or week
   - automatic shutdown at a 10% drawdown
   - no martingale, no borrowed money
   - a `STOP` file kills it immediately
3. **Monitoring:**
   - a status page (extend the web app or a local dashboard) with live P&L, calibration (predicted vs actual win rate by probability bucket), fill rate, latency percentiles, and expected vs actual profit
   - a macOS notification on errors and daily summaries
4. **Champion/challenger:** a retrained model runs alongside in shadow mode. It replaces the live model only after beating it over at least 1,000 shadow windows.

**Done when:** at least 30 days and 1,000 paper bets, with paper profit within the Phase 2 confidence range and fill rate and latency matching the replay's assumptions.

## Phase 4: Small live deployment (you enable it; never automatic)

1. **Your API key** goes in a local `.env` on the Mac (git-ignored), with only market-data and order permissions and no withdrawals. Never paste it into chat. Claude doesn't place or enable live trades. The bot runs in paper mode until you switch it to live yourself.
2. **Start tiny:** a dedicated bankroll ($200–$500) at 0.25% per bet. Raise to 1% only after 500+ live bets track the paper results.
3. **Weekly review:** live vs paper vs replay. Stop if live profit per share falls below the Phase 2 lower bound for two weeks in a row, or if fees or settlement rules change.
4. **Taxes:** every settled position is a taxable event. Export the ledger monthly.

## Maintenance (any phase)

- **Monthly:** `node src/download_binance.mjs`, then `node src/export_model.mjs`, then `git subtree push --prefix web origin gh-pages`. This keeps the web tool's model current.
- **Watch for rule changes:** Polymarket fee schedules have changed twice in 2026 (global 0.01 → 0.05; the US API rebate is temporary). Re-run `src/qualify.mjs` and the replay whenever fees change.
- **Re-check settlement sources yearly:** the global market uses Chainlink, the US market uses BRTI.

## Not worth more time (already tested, no edge)

- More model complexity (boosted trees, averaging), and ETH, futures-premium, open-interest and long/short inputs: accuracy within ±0.1 percentage point.
- Betting whichever side has better EV at any minute 0–14: all 90 settings lost on the selection half.
- Mid-window "distance from the price to beat" entries: −2.5% to −3% per bet.
- Betting a minute before the open on minute-level data: +3% per bet, not statistically reliable.
- Manual betting in the US app: the fee (2.75¢ at 50¢) is larger than any edge seen so far.

## Rough timeline

| Week | Work |
|---|---|
| 0 | Finish the US recorder (about half a day), move it to the Mac, add health checks |
| 1–3 | Recording runs; weekly sanity checks |
| 3–4 | Phase 2 analysis and the go/no-go decision |
| 4–9 | Phase 3 paper bot (only if Phase 2 passes) |
| 9+ | Phase 4 small live deployment (only if paper passes, and only once you enable it) |
