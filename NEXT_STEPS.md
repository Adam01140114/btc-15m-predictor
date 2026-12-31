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

**Status (Dec 30, 2026): Phase 1 is done. All four gates are met.** 12.9 days recorded, 1,234 settled global and
1,224 settled US windows, **0.34%** missing seconds against a target of under 1%.

Getting there took one judgement call and one fix:

- **Dec 24-25 is excluded as known-bad recording** (your call, Dec 30), in `excluded-periods.json` with the reason.
  Those two days held 88% of every missing second ever recorded - 18.59% and 6.86% missing, against under 0.7% on
  every other day. Excluded time counts toward nothing: it comes off the recorded total rather than counting as
  missing seconds, and no window inside it reaches any figure. That is what takes 14.7 days to 12.9 and the
  missing-seconds figure from 1.97% to 0.34%, and it is applied in `src/live_files.mjs`, so every reader honours
  it, the replay included.
- **The cause was found and fixed** (step 7). The same fault was still running while this was being decided: 13.6%
  of the 20:00 UTC hour on Dec 30 was missing. It was never Binance and never the network - the recorder was being
  starved of CPU by other work on this Mac. Without that fix the gate would have drifted back over 1% within days,
  and excluding Dec 24-25 would have been papering over a live fault rather than retiring a closed one.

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

7. ✅ **The recorder was quietly losing seconds to a busy Mac (found and fixed Dec 30, 2026).** This is what kept
   the missing-seconds gate from clearing, and it was taken for a flaky upstream feed until a second connection to
   that same feed proved otherwise.

   **What it looked like:** thousands of tiny gaps - 2,969 of them across Dec 24-25, nearly all 1-5 seconds. No gap
   reached ten minutes, so the outage rule never caught any of it and every second counted against the gate. Binance
   reported **0 disconnects**, `status.json` said **no warnings**, the windows all settled normally (96/96, both
   venues), and the recorder log was clean. Every check the project had said the recording was healthy.

   **What it actually was:** this Mac runs other heavy work (Blender, browsers, several node processes). On Dec 30 it
   sat at load 18-21 on 10 cores, and the recorder, at the default scheduling priority, was not being run often
   enough to read its socket. Messages piled up in the kernel buffer; when the recorder finally got the CPU it
   parsed the whole backlog and stamped every message with `Date.now()` - the second it was parsed in, not the
   second it happened in. So a stall collapsed several seconds of data into one, and the seconds it belonged to were
   never written at all. Nothing was lost in transit; it was filed under the wrong second and the rest went missing.

   **How it was pinned down**, because two earlier readings of it were wrong:
   - A second, independent connection to the *same* Binance stream, run alongside the recorder during a bad stretch,
     saw **0 silent seconds in 176 seconds**, median 126 messages/s, event lag p95 79 ms. So the feed was perfect and
     the problem was on this end. Without that comparison the gaps look exactly like a flaky upstream.
   - The backlog shows up as a burst: the second after an N-second gap holds about (N+1)x the usual trades. Measured
     against a *local* baseline (median of the 30 preceding seconds) it is unmistakable - 4.0x, 7.3x, 5.0x after 1,
     2 and 3-second gaps, against 1.00x for seconds with no gap before them. **Measured against the global mean it
     is invisible** (14.5 vs 13.4), because trades per second run median 3 and max 849 and the mean is all tail.
     The first attempt at this test used the mean, found nothing, and wrongly cleared the backlog explanation.

   **The fix:** `ProcessType` `Interactive` in `com.btc15m.recorder.plist`, which puts the recorder in a band macOS
   does not throttle (priority 31 rather than 20; negative `Nice` is not available to a user agent). Verified under
   **equal or heavier load** - Blender at 373% CPU, four node processes at ~80% each, load 15.8-21.2 - where the
   rate went from **13.6% of the 20:00 hour to 0.20%**, holding at 4.6% CPU. The plist now lives in the repo;
   `kickstart` does **not** re-read it, so changing it means `bootout` then `bootstrap`.

   **So it cannot hide again:** the recorder now measures its own missing seconds over the last 15 minutes
   (`recentBinanceMissingPct` in `status.json`) and warns above 1% - the Phase 1 threshold - while it is happening.
   A day's average cannot do this: a day four hours old and 6% short looks the same as a day that is merely young.
   The keepalive (step 6) repeats any such warning to the log and as a notification, since it is the only thing that
   reads that file on a timer. Note for whoever tests this next: the per-second bars are still keyed by local parse
   time, which is fine while the recorder is scheduled promptly and is the thing that breaks when it is not. Keying
   trades by the exchange's own `T` would make the record right even during a stall, but `btcusdt@bookTicker` on
   this endpoint carries **no timestamp at all** (only `u`, `s`, `b`, `B`, `a`, `A`), so only the trade side could
   be fixed that way. It was left alone rather than half-done on a live recorder.

**What this means for Phase 2:** 10 seconds before a window opens, the BRTI series already holds 50 of the 60 seconds
that fix the price to beat, and the recorder keeps when each second was first visible. So the replay can test
"decide at −10/−5/−2 s" against the US book with what a bot really could have known.

**Done when:** at least 10 days recorded in total (outages excluded), at least 1,000 settled windows on each venue, and under 1% missing seconds. **Met on Dec 30, 2026** - 12.9 days, 1,234 and 1,224 windows, 0.34% missing. Re-check any time with `node src/check_recording.mjs`, which prints the four gates and lists outages and exclusions separately. Recording continues through Phase 2: more windows only sharpen the answer.

## Phase 2: Analyze speed and venue differences (1–2 days of work)

**Status (Dec 30, 2026): run, and the decision gate FAILS.** `node src/phase2.mjs` answers all five questions
from the recording and checks the gate. No timing meets more than 4 of the 6 requirements, at any of three latency
assumptions. Full output and reasoning below; the short version is that the mechanism Phase 2 was looking for is
real, and an edge after fees is not.

| Question | Answer |
|---|---|
| 1. Does deciding early beat the asks on the book? | Point estimates are positive before the open (+0.02 to +0.05 per share at -10/-5/-2 s) and roughly zero or negative from 1 s after it. **But every one of the 48 timing x margin cells has a 95% day-block bootstrap range that spans 0.** Best case is about 1.9 standard errors. |
| 2. How fast does the book reprice? | **Not instantly - this part is encouraging.** Median 5.9 s for the Up mid to close half the gap to the model's probability; only 23% within 1 s, 47% within 5 s, 72% within 20 s (576 windows where the two started more than 2c apart). There is a real window to act in. |
| 3. What latency can this Mac achieve? | **Comfortably enough.** Binance feed delay p95 112 ms (`src/measure_latency.mjs`, 4,029 samples); US gateway book request p95 105 ms median across 1,230 windows. About 217 ms to see and act, against the 500 ms the replay had assumed. Order *placement* latency is still untested - it needs an API key (step 1b) - and will be worse than a GET. |
| 4. Is there enough size? | **Yes, never the binding constraint.** Median 91-743 shares at the best ask depending on timing; 94-96% of quotes could fill a $10 bet and 74-88% a $25 bet. |
| 5. Fee sensitivity | Not the binding constraint either. The positive cells stay positive at the full API fee (Theta = 0.0695) and with +1c slippage. What kills them is that they are not distinguishable from zero in the first place. |

**Why this is a fail and not a near miss.** Three things, and the third is the one that settles it:

1. **Not enough bets to evaluate the gate at all.** The gate wants 1,000 bets at one timing; the most any cell
   produces is 796, and that is at margin 0, where every non-negative-EV quote is taken. Reaching 1,000 bets needs
   roughly 1,750-2,250 priced windows depending on timing - about 18-23 days of clean recording against the 12.9
   recorded. **Phase 1's finish line was set at about half what Phase 2's gate needs**: 1,000 settled *windows*
   yields only ~500-800 *bets*. That is a flaw in this plan, not a finding about the market.
2. **Profit factor never reaches 1.25** except in one cell of one latency scenario (1.25 exactly, on 202 bets).
3. **The best cell is not stable, and it moves the wrong way.** Change only the assumed order-landing delay and the
   winner changes identity and grows:

   | Assumed landing delay | Best cell | Bets | Per share | Profit factor | Checks |
   |---|---|---|---|---|---|
   | 0.105 s (measured p95) | -10 s, margin 0.01 | 241 | +0.0480 | 1.22 | 3/6 |
   | 0.5 s (the old assumption) | -2 s, margin 0.03 | 153 | +0.0376 | 1.17 | 3/6 |
   | 1.0 s (pessimistic) | -5 s, margin 0.02 | 202 | +0.0552 | 1.25 | 4/6 |

   A genuine speed edge has to **shrink** as execution gets slower. This one grows: the apparent edge is largest
   when the order is assumed to land *latest*. Together with a winner that jumps between -10 s, -5 s and -2 s on a
   change of assumption, that is the signature of picking the luckiest of 48 cells, not of an edge. Choosing the
   best cell and then asking whether it is significant is exactly how noise gets promoted, and it is why the gate
   says "one fixed timing chosen in advance" - which this analysis, testing all 48, did not honour.

**So, per this plan's own rule, the conclusion is "stop here":** for a retail participant this market is efficient,
and the web tool stays an informational predictor. The one honest alternative is to treat today as the
hypothesis-generating run it actually was, **fix a timing in advance now** and test it only on windows recorded
from here - roughly 13 more days to reach 1,000 bets at -2 s, or about 26 days to halve the bootstrap range, which
is what it would take for +0.034 per share to clear zero if it is real. That is a decision to make deliberately,
not by drifting into it: re-running the same grid on more data and keeping the best cell would repeat the mistake.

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

## Phase 2b: The settlement-aware strategy, and why it also fails (Dec 30, 2026)

Phase 2 only ever decided in a 40-second band around the **open** - the one moment when nothing about a window is
known yet. But these markets settle on arithmetic we record in full: a window pays Up if the average of its last
60 seconds is at least the average of the 60 seconds before it started. Once a window opens, its opening reference
is a fixed known number, and the only unknown left is where one 60-second average lands. That is a probability
question about a price path, not something a classifier has to learn, and it sharpens every second the window
runs. `src/settlement_strategy.mjs` asks it.

**As a predictor it is a large improvement.** Direction accuracy, using only what is known at that second:

| Decision point | w+60s | w+240s | w+360s | w+600s | w+810s | w+870s |
|---|---|---|---|---|---|---|
| Settlement probability | 60.7% | 68.8% | 74.1% | 82.4% | 91.5% | 98.4% |

against the trained model's 54.2%. The error floor is 0.7%: Binance per-second prices disagree with the official
outcome in 9 of 1,226 windows however good the arithmetic is.

**And it appeared to clear almost the whole gate.** Eight of 33 timing x margin cells passed **5 of 6** -
bootstrap lower bound above zero, profit factor above 1.25, both halves profitable, still profitable at the full
US fee *and* with a cent of slippage - failing only the 1,000-bet count. The best, w+300s at margin 0.06, showed
+0.1063 per share with a 95% range of +0.0310 to +0.1734. Unlike Phase 2's wandering best cell, these were
coherent: w+180s to w+300s was good across every margin, and the edge grew with the margin.

**Two tests say it is not real anyway, and both are in the script.**

1. **The book is better calibrated than the model.** Mean absolute error against realised frequency, by band:

   | Decision point | Model | Book's own mid |
   |---|---|---|
   | w+120s | 0.0388 | **0.0335** |
   | w+240s | 0.0396 | **0.0355** |
   | w+360s | 0.0350 | **0.0289** |
   | w+600s | 0.0179 | **0.0176** |

   The price is closer to the truth than the model at every point. A strategy cannot beat a number that knows
   more than it does, so an edge that shows up in a backtest anyway has to be selection. The model is
   specifically overconfident on favourites - at w+240s it says 0.840 for a band that comes in at 0.791 - and the
   margin filter buys exactly where the model most exceeds the price, which is exactly where it is most wrong.

2. **There is no favourite-longshot bias to harvest.** Buying by the book's price alone, with no model, win rates
   track the implied percentages within a point or two across every band and every decision time (54.5% at an
   implied 54.9%; 79.1% at 74.1%; 96.5% at 96.1%), and most bands lose by roughly the fee. The scattered positive
   bands do not repeat across times - the 0.7-0.8 band is -0.0184 at w+120s, +0.0411 at w+240s, +0.0082 at w+360s.

So the 5-of-6 cells were the luckiest few of 33 heavily overlapping tests. **Two unrelated strategies - a trained
model at the open and settlement arithmetic mid-window - now fail against the same book, and the calibration test
says why: this book is simply better informed than either.** A third variation would be looking for the same noise.

**Liquidity closes the last door.** The further into a window, the more the outcome is known and the less there is
to buy: the side the probability favours has nothing resting on it in 0.1% of windows at w+240s, 5.3% at w+720s,
32.9% at w+810s and **86.9% at w+870s**. By the time it is nearly certain, nobody is selling it. The one place the
information is decisive is the one place the market is gone.

**The plumbing explains all of it, in one number** (`node src/microstructure.mjs`, over 3,617,682 top-of-book
snapshots). The global book's spread is **one tick at every percentile from p10 to p90** - always 1.00c, the
minimum the rules allow. Set that beside the fee:

| Mid price | Half-spread a maker could earn | Taker fee at 0.05 | At 0.0695 |
|---|---|---|---|
| 0.20-0.30 | 0.50c | 0.94c | 1.30c |
| 0.40-0.60 | 0.50c | 1.25c | 1.74c |
| 0.70-0.80 | 0.50c | 0.94c | 1.30c |
| 0.80-0.90 | 0.50c | 0.64c | 0.89c |

**The taker fee is wider than the entire spread.** You pay more to enter than the spread is worth, at every price.
That is the structural reason a retail taker loses here, and no model changes it. It also closes the last
non-predictive play: a maker buying the bid and selling the ask earns at most half a tick a side, against makers
whose prices beat every model here on calibration. There is flow to work with - median 1,097 trades and about
26,000 shares a window, so roughly $260 of spread per window shared among every maker - but being the
worst-informed participant in a one-tick market is not a plan.

**Verdict: stop trading this.** Nothing in the recording supports a bot, and the honest estimate for one built on
the cells above is a loss of roughly the fee, 1-3% per bet. What would change the answer is not more analysis of
the same data: it is the **US venue**, the one hypothesis this project never got to test, because its book was
never recorded live (step 1b). Everything above is the global book. Testing it needs the US book recorded live,
which needs a Polymarket US API key; with that, `settlement_strategy.mjs` and `phase2.mjs` both run against it
unchanged. That is the only experiment left that could overturn this, and it is a real one - question 2's
global-vs-US comparison was always where the edge was supposed to be.

**Worth keeping regardless:** the settlement probability is a genuinely better live number than the trained model
and costs nothing to compute. Putting it in the web tool would make the predictor materially more useful as an
informational tool, which is what this project now is.

## The lead-lag finding, and the live tool (Dec 31, 2026)

Phase 2b's gate still fails on bet count, and the honest reading of Test 1 - the book is better calibrated than
the model on average at w+120s, w+240s and w+360s - looked like it sank the whole thing. It does not, and the
reason matters.

Two measurements settled it, neither of which had been run:

1. **The fills are real.** The book row the backtest buys against is 0.12 s old at the median (p90 0.29 s, worst
   4.24 s), with 848 shares resting at the median and 77 at the 10th percentile. In 215 qualifying signals at
   w+240s the offer was never gone a second later. The apparent edge is not a stale-snapshot artifact.
2. **The model leads the book.** At w+240s, the side the probability favours rises **+1.59c** over the next 15
   seconds, while sides at the *same ask level* that it does not favour **fall 0.40c**. Difference **1.99c**,
   95% CI 1.00 to 2.98, **z = 3.93**. The ask-band matching is what makes this mean something: picking cheap
   asks alone would show drift through ordinary mean reversion, and the control says it does not.

So the book is not worse at the settlement arithmetic - it is **15 to 30 seconds late** incorporating it. Average
calibration is the wrong statistic for a timing edge: it is dominated by the many windows where both are nearly
right, while the margin filter fires on the ~17% where they disagree. And 2c of drift is wider than the ~1.1c
taker fee, which is the first mechanism in this project with the right magnitude to pay for the fee - the
microstructure finding (fee wider than the whole 1c spread) kills a strategy that pays the spread for its edge,
not one whose edge is 2c of lead.

That is also why this is a **tool for a person, not a bot**. The edge lives in ~17% of windows inside a
three-minute band; a bot trading every window drowns it in fees, and the gate that governs an unattended bot
(1,000 bets) is not the standard for a human choosing when to click.

`src/live_signal.mjs` is that tool - see the README. It shares `src/settlement_core.mjs` with the backtest so the
two can never drift apart, it reads the recorder's day files rather than opening its own connections, and it
writes every call it makes to `data/signals.jsonl` and scores it when the window settles.

**The price ceiling (`src/ask_bands.mjs`).** The tool's first live call was a 0.44 near-coinflip that lost, which
raised the fair question of whether the edge belongs to favourites. It does not - the 0.30-0.55 band is the best
of the five (+0.1616 a share, bootstrap +0.0787 to +0.2725). The band that earns nothing is 0.85-1.00: 227 of 809
signals at +0.0001 a share, profit factor 1.00, bootstrap -0.058 to +0.049, because at a 0.90 ask you stake 90c
to make 10c and need better than 90% to break even against a measured 89.9%. `live_signal.mjs` will not pay 0.85
or more; that takes the remaining 582 signals from +0.0507 to +0.0704 a share and the bootstrap floor from
+0.0148 to +0.0252, for 28% fewer calls to act on.

**The rule the tool applies had never been backtested (`src/backtest_live_rule.mjs`).** Every sweep here scores
chosen seconds independently, so a window can count four times and a "bet" is a window-second. The tool scans the
zone and takes the FIRST second that crosses, once per window - 180 chances to cross instead of one. At the 4c
threshold inherited from the fixed-instant sweeps that rule buys 69.8% of all windows and earns +0.0426 a share
at a profit factor of 1.21, far worse than the cells that justified it. Raising the threshold improves every
figure monotonically to a peak at 0.12 and turns over at 0.15. The tool now uses **0.10** - deliberately one step
below the peak, since the maximum of a sweep is the most overfitted point on it - for 300 bets (24.3% of windows,
~19 a day), a 74.7% win rate, +0.1484 a share, bootstrap +0.088 to +0.201, profit factor 2.07, and the steadiest
halves in the sweep (+0.1463 / +0.1520). This threshold was chosen on the same 16 days it is measured on, so the
honest expectation is below the backtest.

**Still open, and it should stay open:** 16 days, 357 bets in the widest cell, 7 of 33 cells with a bootstrap
range above zero where ~3 would clear by chance - the contiguity of the hump and the independent z=3.93 are what
carry this, not the cell count. Keep recording; the sample is the binding constraint, and it is the one thing
that fixes itself by waiting.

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
- **Check the recording is still running:** `node src/check_recording.mjs` lists outages and exclusions separately
  from recorded time. Both silence-catchers should be loaded - `launchctl list | grep btc15m` should show
  `com.btc15m.recorder` and `com.btc15m.keepalive`. The keepalive log is silent while things are healthy, so a
  quiet `~/Library/Logs/btc-15m/keepalive.log` is the good outcome, not a sign it is not working.
- **Check it is recording *well*, not just running:** `recentBinanceMissingPct` in `data/live/status.json` is the
  last 15 minutes, and anything at or above 1% raises a warning (step 7). A recorder can keep its status file
  perfectly up to date while losing a tenth of its seconds; that is exactly what happened on Dec 30, 2026, and the
  only outward sign was that one figure. If it starts climbing, look at what else is running on this Mac before
  suspecting the feed.

- **A live pid is not a running recorder** (Dec 31, 2026, ~12 min lost). The in-process watchdog saw both feeds
  go silent, logged `exiting so launchd restarts with fresh connections`, and then `process.exit(1)` hung. The
  process stayed alive in state `S` at 0% CPU with every timer stopped: no feeds, no status writes, nothing
  recorded, and from the outside a perfectly healthy launchd job with a live pid. Node's exit sequence can block
  on flushing its streams, and once it does no later timer fires either, so the `setTimeout` guard that was meant
  to force the exit hung with it. Two fixes, both general:
  `record_live.mjs` now ends itself with `process.kill(process.pid, 'SIGKILL')` - a synchronous syscall nothing
  can block - after its two `writeFileSync` calls have put the second and the status file on disk; and
  `keepalive.mjs` no longer judges the recorder only by how old its status file is. If both price feeds have been
  silent for `DEAD_MIN` (15) minutes while that file stays punctual, the recorder is writing but recording
  nothing, and the job is restarted. One dead feed while the other still records is deliberately *not* a restart,
  because the recorder caps those itself. `src/test_recorder.mjs` drives the real keepalive over all five states;
  the "writing but both feeds silent" case produces no output at all on the old build.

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
