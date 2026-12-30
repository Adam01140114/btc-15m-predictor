# Next steps

The plan for taking the BTC 15-minute Polymarket strategy from research to a go/no-go decision, and, only if the data supports it, to a small automated bot.

Last updated: Dec 30, 2026.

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

**Status (Dec 30, 2026): three of the four gates are met; the last one is data quality.** 14.7 days recorded,
1,409 settled global and 1,400 settled US windows - all past target. Missing seconds are **1.97%** against a target
of under 1%, and **88% of that is Dec 24-25 alone** (18.59% and 6.86% missing on those two days; every other day is
under 0.7%, and the whole record without those two days is 0.27%). So this is a bookkeeping decision, not a data
problem: exclude that two-day patch as a known outage and Phase 1 is done now, or let it dilute - about 14 more
clean days, around **Jan 13**. A second outage cost 32.1 hours on Dec 29-30 (step 6), which is why the gate has not
already cleared on its own.

Binance reproduces the official result 99.3% of the time (global) and 99.2% (US), and the recorded BRTI seconds
reproduce the US open and close exactly in 1,399 of 1,400 windows, and the direction in 1,400 of 1,400 - the
measurement Phase 2's speed question rests on.

**The 70% API fee rebate ends Dec 31, 2026.** Phase 2 question 5 already requires the result to hold at full fees
(Theta = 0.0695), so no plan changes, but from Jan 1 the live fee is the full one unless it is extended.

**Earlier status (Dec 16, 2026): an outage set Phase 1 back about a week.** From Dec 9 16:16 UTC to Dec 16 02:02 UTC
(154 hours) every feed went silent without closing. The recorder kept running, logged an error every 30 s, and
recorded nothing until the Mac restarted. Step 5 (a watchdog) now restarts it when its feeds go quiet, and
`check_recording.mjs` counts recorded time only, listing outages separately. Recorded so far: 1.4 days, 134 global
and 133 US settled windows, 0.39% missing seconds. At 96 windows a day, Phase 1 finishes around **Dec 25** if nothing
else breaks.

**Earlier status (Dec 8, 2026): the recorder is running on the Mac** (launchd service `com.btc15m.recorder`, since Dec 8
07:32 UTC) and records the global book live, BRTI per second (live), Binance per second, and both venues' outcomes.
**No live US book, by decision (Dec 8, 2026, step 1b):** the public gateway serves it from a 30-second cache, and
the live feed would need a Polymarket US API key, which you chose not to set up. Check the recording
daily with `node src/check_recording.mjs`. Details are in the README ("Record second-by-second data").

1. ✅ **Add the Polymarket US order book to the recorder** (`src/us_market.mjs`, used by `src/record_live.mjs`).
   What was found and built:
   - Windows come from `GET /v1/events?seriesId=375&startTimeMin=…&startTimeMax=…`, identified by
     `assetPriceTerms.windowStart` (slugs are `cpc-btc-updown-15m-YYYY-MM-DD-HHMMz`, never guessed). A window's
     market is `CLOSED` until trading opens about 90 s before the start, then `OPEN`, then `RESOLVED`.
   - The recorder reads `GET /v1/markets/{slug}/book` (not `/bbo`: its `bidShares`/`askShares` don't match the share
     counts on the book) from 3 min before the open to the close, and writes the top 5 levels each side whenever they
     change (`ub`), with the exchange's `transactTime`, shares traded and the last trade.
   - **But the public gateway caches the book (and `/bbo` and `/events`) for 30 s at Cloudflare.** Polled 2× per
     second it returned the same copy for 30–40 s at a time and answered `429 Too Many Requests` to 2,015 of ~2,400
     requests. Polymarket US's docs say not to poll `/book`/`/bbo` and to use the market-data WebSocket instead. The
     recorder now reads the book every 10 s and stores each snapshot's `age` (from the cache's `Age` header), backing
     off after a 429. These snapshots are fine for coarse checks (spread, depth, where the price sat) but **not** for
     the seconds-around-the-open question.
   - Mapping confirmed: the book is the Up ("Yes", `long: true`) side. Buying Up pays the best offer; buying Down
     costs 1 − best bid (the BBO's `shortQuote`).
   - Outcomes: `GET /v1/markets/{slug}/settlement` gives `1` (Up) or `0` (Down), "not found" until resolved; the
     recorder also stores the published open (`priceToBeat`) and close (`settlementPrice`) (`uout`).
1b. ⛔ **A live US book: skipped (your decision, Dec 8, 2026).** The only real-time source is the market-data
   WebSocket `wss://api.polymarket.us/v1/ws/markets` (`SUBSCRIPTION_TYPE_MARKET_DATA`), which needs a Polymarket US
   API key, and you chose not to set one up. So Phase 2 answers its questions on the **global** book (live), with BRTI
   timing; the US side has outcomes, BRTI and 10-second snapshots only. To revisit later: create a key with
   market-data access only (no trading, no withdrawals), put it in a git-ignored `.env` on the Mac yourself (never in
   chat), and add a WebSocket feed next to the global one.
2. ✅ **The recorder runs on the always-on Mac** as a launchd service (starts at login, restarts if it stops), instead
   of `nohup`. Log: `~/Library/Logs/btc-15m/recorder.log`.
3. ✅ **Health checks:** a `day` summary per venue at the end of each UTC day (windows, outcomes, missing seconds, US
   book gaps and errors, request round-trip p50/p95), one log line per disconnect, finished days gzipped (checked
   before the original is removed), and `data/live/status.json` every minute with warnings (a source silent for
   2 minutes, under 2 GB free on the disk). `src/check_recording.mjs` reads it all.
4. ✅ **BRTI itself is recorded, not approximated.** The public gateway's `GET /v1/asset-prices/history?assets=crypto:btc`
   at 1-second buckets is the US settlement price, already averaged over 60 s: its value at second T−1 equals the
   published price to beat of the window starting at T, and at T+899 the settlement price (34 of 34 checked). It's
   recorded once per second with the time each second was first seen (`bri`), and gaps are filled from the last hour.
   `check_recording.mjs` measures how often a Binance-based result matches each venue's official result.

5. ✅ **Watchdog (added Dec 16, 2026, after the outage above).** Binance and BRTI both silent for 5 minutes: the
   recorder exits and launchd restarts it with fresh connections ~30 s later. Only Binance silent: it reconnects
   Binance in place first, and exits if that doesn't help within 5 minutes. Only BRTI silent: it exits after 15
   minutes (BRTI requests retry by themselves; each restart costs ~30 s of Binance data). If no data comes back for
   an hour, a macOS notification says so, at most every 6 hours. State: `data/live/watchdog.json`; restarts are in
   the recorder log. Test with a short `WATCHDOG_MS`.

6. ✅ **Outside keepalive (added Dec 30, 2026, after the second outage).** Step 5 can only act while the recorder is
   running, and on Dec 29-30 that was the part that failed. The watchdog did its job - it saw the silence and exited
   so launchd would start a fresh process - and **nothing started one**. The recorder stayed dead for 32.1 hours,
   from 08:38 UTC on the 29th until the Mac was rebooted at 07:57 local on the 30th. Nobody noticed, because the only
   thing watching the recorder was the recorder. (That launchd session died with the reboot, so why it never
   restarted the job is not recoverable.)
   `src/keepalive.mjs` now runs as its own launchd job (`com.btc15m.keepalive`, every 5 minutes) and watches from
   outside. The recorder rewrites `data/live/status.json` every minute; if that file goes more than 12 minutes stale
   the recorder is not writing - dead, wedged, or never restarted - and this `launchctl kickstart -k`s it, logs to
   `~/Library/Logs/btc-15m/keepalive.log` and sends a macOS notification (at most every 6 h). 12 minutes sits well
   clear of step 5, which acts at 5 minutes and is back in ~30 s, so the two never fight. A job that is not loaded at
   all cannot be kickstarted, so that case is logged and notified as needing a person. It stays silent while the
   recorder is healthy. State: `data/live/keepalive.json`.
   Verified Dec 30: launchd fires it on schedule (runs 2 to 4 over ten minutes, each exit 0, with `HOME`, `USER` and
   homebrew `node` on `PATH`); it ignores a healthy recorder; it detects a stale status file and the
   running-but-not-writing case; it restarted the live recorder (pid 992 to 23001, both open windows resumed); it
   reports the recovery on the next run and then goes quiet; and an unloaded job is reported as needing a person.
   Note when testing by hand: back-dating `status.json` while the recorder is alive proves nothing, because the
   recorder rewrites it within the minute. Test with `node src/keepalive.mjs --dry-run`.

**What this means for Phase 2:** 10 seconds before a window opens, the BRTI series already holds 50 of the 60 seconds
that fix the price to beat, and the recorder keeps when each second was first visible. So the replay can test
"decide at −10/−5/−2 s" against the US book with what a bot really could have known.

**Done when:** at least 10 days recorded in total (outages excluded), at least 1,000 settled windows on each venue, and under 1% missing seconds.

## Phase 2: Analyze speed and venue differences (1–2 days of work)

Run `node src/replay_live.mjs` on the **global** book (live). With no live US book (step 1b), the US side can't be tested for speed; question 2's global-vs-US comparison and the US parts of questions 3–5 are out unless step 1b is revisited. Answer these questions in order:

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
- **Check the recording is still running:** `node src/check_recording.mjs` lists outages separately from recorded
  time. Both silence-catchers should be loaded - `launchctl list | grep btc15m` should show
  `com.btc15m.recorder` and `com.btc15m.keepalive`. The keepalive log is silent while things are healthy, so a
  quiet `~/Library/Logs/btc-15m/keepalive.log` is the good outcome, not a sign it is not working.

## Not worth more time (already tested, no edge)

- More model complexity (boosted trees, averaging), and ETH, futures-premium, open-interest and long/short inputs: accuracy within ±0.1 percentage point.
- Betting whichever side has better EV at any minute 0–14: all 90 settings lost on the selection half.
- Mid-window "distance from the price to beat" entries: −2.5% to −3% per bet.
- Betting a minute before the open on minute-level data: +3% per bet, not statistically reliable.
- Manual betting in the US app: the fee (2.75¢ at 50¢) is larger than any edge seen so far.

## Rough timeline

| Week | Work |
|---|---|
| 0 | ✅ Done Dec 8, 2026: recorder with BRTI, US outcomes, health checks; running on the Mac. A live US book waits on an API key (step 1b) |
| 1 | ⚠️ Dec 9–16: 154-hour outage, nothing recorded; watchdog added Dec 16 |
| 1–3 | Recording runs (Phase 1 now expected around Dec 25); check with `node src/check_recording.mjs` |
| 3–4 | Phase 2 analysis and the go/no-go decision |
| 4–9 | Phase 3 paper bot (only if Phase 2 passes) |
| 9+ | Phase 4 small live deployment (only if paper passes, and only once you enable it) |
