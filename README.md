# BTC 15-Minute Predictor

Predicts whether Bitcoin will be up or down at the end of each 15-minute Polymarket "Bitcoin Up or Down" window, and checks whether betting on that prediction beats the price Polymarket charges.

**Live app:** https://adam01140114.github.io/btc-15m-predictor/ · **Plan:** [NEXT_STEPS.md](NEXT_STEPS.md)

## Bottom line

| Question | Answer |
|---|---|
| Can it predict the 15-minute direction better than 50%? | **Yes: 54.2%.** Tested on 7,124 real Polymarket windows (Sep 11 – Nov 24, 2026) never used to build it. On its confident calls (≥5% edge), it's right 57%. |
| Does that make money on Polymarket? | **Not at the prices you can actually get.** Market makers price the same information in within ~10–20 seconds of each window opening. Betting at the first price recorded after the open lost 0.4% per bet (11–20 s) and 7.3% (21–30 s) after the 2.5% taker fee. |
| What would have to be true to profit? | Your venue's price must lag the model, mostly in the first seconds after the open. That wasn't true on the global Polymarket book. **Polymarket US has its own order book and might differ.** The trade log in the app is built to measure exactly that. |
| Did round 2 (better models, more data, smarter bet selection) fix it? | **No.** See [Round 2](#round-2-dec-2026-trying-to-perfect-it). The remaining question, sub-second timing around the open, needs the live recorder's data. |

This is research on past data, not financial advice. Expect to lose the fee on most bets unless your own logged trades show otherwise.

## How it predicts

A logistic regression on 30 features of the last day of 1-minute Binance candles, retrained monthly on the previous 24 months. Two effects do most of the work, and both held in every year from 2019 to 2026:

- **Mean reversion.** When BTC has risen over the last 10 minutes to 4 hours (relative to its recent average and range), the next 15 minutes lean slightly down, and vice versa.
- **The "head start".** Polymarket settles on Chainlink's 60-second average price, comparing the window's end against its start. If the price rose during the minute before the window opened, the current price is already above the "price to beat", so Up starts slightly ahead.

## Results

Walk-forward means each month was predicted by a model trained only on earlier data.

| Test | Windows | Accuracy |
|---|---|---|
| Development, Jan 2021 – Aug 2026 (walk-forward) | 198,565 | 54.1% (every year 53.7–54.7%) |
| Confident calls only (≥5% edge), development | 75,257 | 57.1% |
| **Held-out Polymarket windows vs official results** | 7,124 | **54.2%** |
| Binance-based result vs Polymarket's official result | 7,124 | 97.0% agree |

Against Polymarket prices (taker fee 0.05 × p × (1−p), plus a 0.5¢ spread, betting only when the model beats the cost by ≥ 2¢):

| When you buy | Bets | Win rate | Avg cost | Return per bet |
|---|---|---|---|---|
| Price recorded 11–20 s after the open | 915 | 49.8% | 50.0¢ | −0.4% |
| Price recorded 21–30 s after the open | 632 | 45.3% | 48.8¢ | −7.3% |
| 5 min into the window | 1,136 | 64.8% | 66.8¢ | −3.0% |
| 10 min into the window | 1,050 | 69.1% | 70.9¢ | −2.5% |
| 1 min *before* the open (separate pre-open model) | 1,421 | 53.6% | 52.0¢ | +3.2% (not statistically reliable) |

The tempting "+9% per bet at the open" seen when using the last price recorded before the open is an artifact. Those prices are up to a minute old, and you couldn't actually have traded at them with the information the model uses.

## Round 2 (Dec 2026): trying to perfect it

Ideas tested from a full quant-system plan, all against real Polymarket prices recorded after each decision:

| Idea | Result |
|---|---|
| **Bet whichever side has the better expected value** (including underdogs), at **every minute** of the window (0–14), at three fee levels: global 0.05, US app 0.11, US API ≈0.021 | **No setting made money.** All 90 combinations lost on the first half of the period, where a setting would be chosen. The best one (minute 7, US-API fee) also lost on the second half: −0.7% per bet, 95% range −1.6¢ to +1.0¢ per share. Buying underdogs made results worse. |
| **Gradient-boosted trees** (built from scratch) and an **average of boosted trees and logistic** | Accuracy 54.03% → 54.17% (2021–Aug 2026). A sliver. |
| **New data:** ETH moves and ETH-vs-BTC lead, futures premium and its change, futures taker flow, open interest 1 h / 4 h, taker and account long/short ratios | No gain: 54.13% vs 54.13% (logistic) and 54.21% vs 54.23% (average), 2023–Aug 2026. |
| **Qualification test:** ≥1,000 trades, profit factor > 1.25, drawdown < 10%, bootstrap lower bound > 0, profitable with +1¢ slippage and in both halves | **Fails every test except trade count.** Averaged model, at the open, global fee: 2,614 trades, 43.6% wins, −6.0% per bet, profit −2.8¢ per share (95% range −4.8¢ to −0.9¢). $1,000 at $10 a bet goes to $0; ¼-Kelly capped at 1% ends at $149. |

**Conclusion:** better predictions don't help, because Polymarket's price already contains them within seconds. The one untested lever is **speed**. In the last seconds before the open, live Binance trades already show most of the "head start" before market makers reprice. Testing that needs second-by-second order-book history, which doesn't exist publicly, so the recorder below collects it.

### Record second-by-second data (run it for 2–4 weeks)

```bash
node src/record_live.mjs        # both Polymarket books + BRTI + Binance (per second) + outcomes → data/live/
node src/check_recording.mjs    # how the recording is going, against Phase 1's "done when"
node src/replay_live.mjs 0.05 0.02 10   # fee rate, required edge, shares: profit if you decide 10/5/2 s before the open or 0.25–30 s after
node src/phase2.mjs             # Phase 2: all five questions and the decision gate, with bootstrap ranges
node src/settlement_strategy.mjs # Phase 2b: the settlement-aware strategy, its calibration and the no-model control
node src/microstructure.mjs     # spread, depth and flow: why the taker fee is wider than the whole spread
node src/measure_latency.mjs    # Binance feed delay, and whether a silent second is the feed or this Mac
node src/test_recorder.mjs      # tests (live, read-only; add --offline to skip the network parts)
```

What the recorder writes, one JSON line per record, into `data/live/YYYY-MM-DD.jsonl` (UTC day):

| Source | Records |
|---|---|
| **Polymarket global** (WebSocket) | `win` window and token ids; `pb` top of book for Up and Down (sampled 4×/s, written when it changes); `pt` each trade; `out` official outcome |
| **Polymarket US** (public gateway `gateway.polymarket.us`, no account or API key) | `uwin` window (slug from the series list, fee Θ, tick); `ub` top 5 levels of the Up book every 10 s from 3 min before the open to the close, written when it changes, with its `age` (**the gateway serves the book from a 30-second cache, so these are snapshots up to 30 s old, not a live book**; see below), the exchange's clock (`ts`), shares traded and the last trade; `urt` request times per window; `uout` official outcome with the published open and close |
| **BRTI** (the US settlement price, gateway `asset-prices`) | `bri` one value per second with the time it was first seen; seconds missed while the recorder was down are filled in from the last hour (`seen: null`) |
| **Binance** (WebSocket) | `bn` per-second bar: trades, taker buy/sell volume, best bid/ask |
| **Health** | `day` summary per venue at the end of each UTC day (also in the log); `data/live/status.json`, rewritten every minute with counts, `recentBinanceMissingPct` (the last 15 minutes) and warnings (no data for 2 min, over 1% of the last 15 minutes of seconds missing, low disk) |

Finished days are gzipped to `.jsonl.gz` (the copy is checked before the original is removed); the replay and the check read both. The recorder is safe to stop and restart.

**On the Mac it runs all the time** as a launchd service, `com.btc15m.recorder` (starts at login, restarts if it stops). Log: `~/Library/Logs/btc-15m/recorder.log`. The plist is kept in the repo as `com.btc15m.recorder.plist`; copy it to `~/Library/LaunchAgents/` to install. It sets `ProcessType` to `Interactive`, which matters: at the default priority this Mac's other work starves the recorder of CPU and it silently loses whole seconds (see NEXT_STEPS.md, step 7). **`kickstart` does not re-read the plist** - after changing it, `bootout` then `bootstrap`.

A second job, `com.btc15m.keepalive` (`com.btc15m.keepalive.plist`, every 5 minutes), watches the recorder from outside and restarts it if it stops writing; it also repeats any warning the recorder raises about itself. Log: `~/Library/Logs/btc-15m/keepalive.log`, silent when all is well.

Known-bad stretches of recording are listed in `excluded-periods.json`, with the reason. `src/live_files.mjs` applies it for every reader, so excluded time counts toward nothing: it comes off the recorded total rather than counting as missing seconds, and no window inside it reaches any figure.

```bash
node src/check_recording.mjs                                     # daily check
tail -20 ~/Library/Logs/btc-15m/recorder.log                     # recent log
launchctl kickstart -k gui/$(id -u)/com.btc15m.recorder          # restart (after changing record_live.mjs; NOT enough after changing the plist)
launchctl bootout gui/$(id -u)/com.btc15m.recorder               # stop it
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.btc15m.recorder.plist   # start it again
```

The replay rebuilds the forming minute from the recorded seconds, so pre-open decisions see exactly what a bot would have seen. It buys only if enough shares were offered at that moment. Expect about 96 windows a day; you need roughly 1,000+ windows (10+ days) before results mean anything. The replay uses the global book, which is the live one (the US book is only 30-second snapshots; see [NEXT_STEPS.md](NEXT_STEPS.md), step 1b).

If an edge shows up at sub-second speed, it could only be captured by an automated bot using the Polymarket US API, not by hand. App taker fees are 4–5× higher than API fees after the current rebate.

## The live signal tool (`src/live_signal.mjs`)

The thing the project is for. It watches the 15-minute window the market is running right now, works out the
chance it settles Up, compares that with what the book is charging, and either says BUY or says nothing. It does
not trade and it never will - a person reads it and decides.

```
node src/live_signal.mjs            serve on http://127.0.0.1:8137
node src/live_signal.mjs --once     print the current state as JSON and exit
```

- **It opens no market connections.** It reads the day files `record_live.mjs` is already writing, so it cannot
  compete with the recorder for a socket, and its view is the recorder's view - about a second behind the
  exchange. If the recording stalls, the page says so instead of showing stale confidence.
- **The arithmetic is `src/settlement_core.mjs`** - the same module the backtest in `settlement_strategy.mjs`
  uses, not a copy of it. A tool that scored live windows with different maths from the backtest that justified
  it would not be measuring the thing that was measured.
- **It only offers BUY between w+180s and w+360s**, taking the first second that shows **10c** of edge after the
  window's own fee, with at least 10 shares resting and an ask **under 0.85**. Those numbers are the backtest's,
  not taste: see "the entry zone", "why 10c and not 4c" and "why it will not pay 0.85" below.
- **Every call is written to `data/signals.jsonl` the moment it is made** and scored against the outcome once the
  window settles, so the page can show what it called and whether it was right. A signal tool nobody can check
  is worth nothing.
- `--port`, `--from`, `--to`, `--margin`, `--shares` override the defaults; `SIGNALS_FILE` redirects the log
  (used by the tests so they never touch the real one).

### Why that entry zone

Over 1,236 recorded windows the measured per-share profit is positive with a 95% day-block bootstrap entirely
above zero at w+240s and w+300s, in a smooth hump either side; w+480s to w+600s is flat and w+720s is clearly
negative. The reason is in the book, not the maths. Matched on ask level, the side this probability favours rises
**1.99c more over the next 15 seconds** than equally cheap sides it does not favour (z=3.93, 95% CI 1.00 to
2.98c). The book is not worse at the arithmetic - it is about 15-30 seconds late, and 2c of drift is wider than
the ~1.1c taker fee. Late in the window that reverses: the book has caught up, and an offer still resting is
usually resting because it is wrong.

The quote it fills against is 0.12 s old at the median (p90 0.29 s, worst 4.2 s) with 848 shares behind it at the
median, and in 215 qualifying signals the offer was never gone a second later - so the backtest is filling at
prices that were really there, conservatively.

### Why 10c and not 4c

`node src/backtest_live_rule.mjs`. Every sweep in this project scores chosen seconds - w+180s, w+240s, w+300s,
w+360s - independently, so one window can appear four times and a "bet" is really a window-second. The tool does
something different: it watches the zone second by second and takes the **first** moment that qualifies, once per
window. Backtesting that rule as it actually behaves gives a different answer, because scanning 180 seconds for a
crossing is 180 chances to cross on noise, and the threshold has to be higher to pay for them:

| margin | windows bought | win rate | profit/share | 95% day-block | PF | halves |
|---|---|---|---|---|---|---|
| 0.04 | 864 (69.8%) | 65.9% | +0.0426 | +0.019 to +0.066 | 1.21 | 0.050 / 0.034 |
| 0.06 | 647 (52.3%) | 70.3% | +0.0847 | +0.044 to +0.118 | 1.49 | 0.087 / 0.083 |
| 0.08 | 448 (36.2%) | 72.5% | +0.1104 | +0.080 to +0.137 | 1.70 | 0.110 / 0.111 |
| **0.10** | **300 (24.3%)** | **74.7%** | **+0.1484** | **+0.088 to +0.201** | **2.07** | **0.146 / 0.152** |
| 0.12 | 206 (16.7%) | 75.7% | +0.1656 | +0.122 to +0.209 | 2.27 | 0.138 / 0.215 |
| 0.15 | 118 (9.5%) | - | +0.1355 | +0.053 to +0.217 | 1.91 | 0.078 / 0.232 |

It improves monotonically to a peak at 0.12 and then **turns over** at 0.15, which is what a real optimum looks
like rather than a sample quietly shrinking away. The default is **0.10, one step below the peak**, on purpose:
the maximum of a sweep is the value most likely to be overfitted, and 0.10 has the steadiest two halves in the
table (+0.1463 and +0.1520) with half again as many bets as 0.12.

Be clear about what this is: a threshold chosen on the same 16 days it is measured on. **Expect less than the
table, not more.**

### Why it will not pay 0.85 or more

`node src/ask_bands.mjs`. In the entry zone at this margin, asks of 0.85-1.00 are 227 of 809 signals and return
**+0.0001 a share** - a profit factor of 1.00, bootstrap -0.058 to +0.049. A quarter of all the work for nothing.
The mechanism is plain: at a 0.90 ask you stake 90c to make 10c, so you need better than 90% just to break even,
and the measured rate is 89.9%. Dropping that band takes the other 582 signals from +0.0507 to **+0.0704** a
share and lifts the bootstrap floor from +0.0148 to **+0.0252**.

The opposite guess - that the edge belongs to favourites and cheap signals are a leak - is wrong, and worth
saying because the tool's first live call was a 0.44 near-coinflip that lost. The 0.30-0.55 band is the *best* of
the five (+0.1616 a share, profit factor 1.96, bootstrap +0.0787 to +0.2725). Cheap signals stay.

**What it cannot tell you:** the sample is 16 days. The gate in `NEXT_STEPS.md` asks for 1,000 bets before any of
this counts as proven and the best cell has 357. The page says so, in those words.

## The web app (`web/`)

A single page that works on a phone. It pulls live 1-minute candles from Binance's public data mirror and Polymarket's global order book.

- **Current window:** the call (Up/Down and probability) for the window that just opened, and a countdown.
- **Polymarket check:** live price of each side, the most a share is worth after the fee, and a Buy/Pass verdict. This only shows during the first 20 seconds of a window, because after that the market has caught up.
- **Track record:** the model's accuracy over the last 24 hours, recomputed from live data.
- **My trades:** log each real bet (side, price, shares). It fills in Polymarket's official result once the window settles and totals your profit or loss. Export to CSV. Trades are stored only in that browser.

Run it locally by serving the `web/` folder with any static server, then open `index.html`. For example: `npx serve web`.

The live site is served from the `gh-pages` branch, which holds just the `web/` folder. After changing anything in `web/` (including a retrained `model.json`), commit to `main` and then publish:

```bash
git subtree push --prefix web origin gh-pages
```

## Reproduce the research

```bash
node src/download_binance.mjs 2019-01     # 1-minute BTCUSDT candles (~4.2M) from data.binance.vision
node src/collect_polymarket.mjs 75        # past Polymarket 15-min markets: outcomes, fees, price history
node --max-old-space-size=8192 src/research.mjs 0              # base rates, single features, walk-forward model
node --max-old-space-size=8192 src/evaluate_polymarket.mjs 0   # model vs official outcomes and market prices
node --max-old-space-size=8192 src/fresh_prices.mjs 0          # same, using only prices recorded after the decision
node --max-old-space-size=8192 src/test_parity.mjs             # live app features == training features
node --max-old-space-size=8192 src/export_model.mjs            # retrain on the last 24 months → web/model.json
```

Pass `-1` (one minute before the open) or `5` / `10` (minutes into the window) to `research`, `evaluate_polymarket` and `fresh_prices` to test other entry times. Plain Node.js 18+, no packages.

Round 2 scripts:

```bash
SYMBOL=ETHUSDT node src/download_binance.mjs 2019-01      # ETH 1-minute candles
MARKET=um node src/download_binance.mjs 2019-01           # BTC perpetual-futures 1-minute candles
node src/download_metrics.mjs                             # 5-minute open interest and long/short ratios (since Dec 2021)
node --max-old-space-size=12288 src/scan_entries.mjs      # every entry minute × both sides × three fee levels, split-half
node --max-old-space-size=12288 src/compare_models.mjs [--extras]   # logistic vs boosted trees vs average, walk-forward
node --max-old-space-size=12288 src/qualify.mjs --model avg --lag 0 --fee 0.05 --margin 0.02   # deployment qualification
```

## Polymarket facts used

Global Polymarket (checked Nov 25, 2026):
- **Settlement:** Chainlink BTC/USD 60-second TWAP stream. Up wins if the final price is ≥ the price at the window start (ties go to Up).
- **Fees:** taker-only, fee per share = 0.05 × p × (1 − p), so 1.25¢ at a 50¢ price. It was 0.01 until about late October 2026. Limit (maker) orders pay no fee.
- **Windows:** every :00/:15/:30/:45. Minimum order is 5 shares; tick size 0.1¢.

Polymarket US (from docs.polymarket.us, checked Dec 7, 2026):
- **Settlement:** CF Benchmarks BRTI. The open and close are each the average of 60 per-second prices in the minute before the boundary; Up pays if close ≥ open. Trading opens about 90 s before each window.
- **Taker fee:** Θ × shares × p × (1 − p). For app/web trades, Θ = 0.11 below $10K 30-day volume (2.75¢ per share at 50¢), falling to 0.0695 at $250K+. For API trades, Θ = 0.0695 with a 70% rebate through Dec 31, 2026 (≈0.5¢ per share at 50¢). Fees round to the nearest cent per trade.
- **Market data:** the REST and WebSocket endpoints at api.polymarket.us need API-key signing, but the public gateway (`https://gateway.polymarket.us/v1`) needs none: `events?seriesId=375` (the BTC 15-minute windows; identify one by `assetPriceTerms.windowStart`, the slug is `cpc-btc-updown-15m-YYYY-MM-DD-HHMMz`), `markets/{slug}/book` (the Up book: buying Up pays the offer, buying Down costs 1 − bid; empty until trading opens ~90 s before the start), `markets/{slug}/settlement` (1 = Up, 0 = Down) and `asset-prices/history?assets=crypto:btc` (BRTI). Rate limit 25 requests a second.
- **The gateway's book, BBO and window list are cached by Cloudflare for up to 30 s** (`Cache-Control: public, max-age=30`, `cf-cache-status: HIT`; checked Dec 8, 2026). Polling them faster only repeats the same copy, and at 2/s most requests got `429 Too Many Requests`. Polymarket US's docs ask not to poll `/book` or `/bbo` and to use the market-data WebSocket (`/v1/ws/markets`, `SUBSCRIPTION_TYPE_MARKET_DATA`), which needs an API key. So **a live US book needs an API key**; on Dec 8, 2026 the owner chose not to set one up, so the recorder keeps 10-second snapshots with their age, and the speed analysis runs on the global book. The BRTI endpoint is not cached: each second is visible about 1.6 s after it ends (median; 90% within 2.3 s).
- **The gateway's BTC price is already the 60-second average** (each 1-second candle has `tickCount: 60`): its value at second T−1 is exactly the published price to beat of the window starting at T, and at T+899 its settlement price (34 of 34 checked on Dec 8, 2026, and re-checked by `test_recorder.mjs`). Each window's close is the next window's open. History goes back at least a week at 1-second resolution, up to 3,600 seconds per request.
