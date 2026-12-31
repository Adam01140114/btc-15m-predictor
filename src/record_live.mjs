// Records the second-by-second data needed to test the strategy with realistic execution:
// - Polymarket (global) order book for each 15-minute BTC window: best bid/ask and sizes for Up and
//   Down from ~3 minutes before the window opens until it closes, plus every trade.
// - Polymarket US order book for the same windows (public gateway, no account or API key): the top 5 levels of the
//   Up book every 10 s, with each snapshot's age, plus official outcomes. The public gateway serves the book through
//   Cloudflare's 30-second cache, so these are snapshots up to 30 s old, NOT a live book: a live US book needs the
//   market-data WebSocket and an API key (see NEXT_STEPS.md). Polymarket US asks not to poll the book.
// - BRTI, the US market's settlement price (already a 60-second average), once per second, with the time it was
//   first seen; gaps are filled from the last hour.
// - Binance BTCUSDT trades and best bid/ask, aggregated per second.
// - The official outcome of each window once it settles, on both venues.
// Writes data/live/YYYY-MM-DD.jsonl (UTC day; LIVE_DIR overrides the folder). Finished days are gzipped to
// .jsonl.gz (checked before the original is removed). data/live/status.json is rewritten every minute, and each
// UTC day ends with a summary line per venue in the log and a {k:'day'} record. Runs until stopped; safe to restart.
// Usage: node src/record_live.mjs        (on the Mac it runs as a launchd service: see README)
//
// Records (one JSON object per line, k = kind):
//   bn   Binance second: s, o h l c, bv/sv (taker buy/sell BTC), n trades, bid/ask, bq/aq
//   win  global window: w (unix start), up/down token ids, fee      pb  global top of book: w, t (ms), o (U/D), b bs a as
//   pt   global trade: w, t, o, p, q, sd                             out global outcome: w, up
//   uwin US window: w, slug, fee (Θ), tick, minQty
//   ub   US book snapshot (written when it changes): w, t (local ms), age (s old, from the cache's Age header), snap
//        (≈ when the snapshot was taken: t − age), rt (request round-trip ms), ts (exchange ms), st (state),
//        b/a = [[price, shares]] top 5 bids/asks of Up (buying Down costs 1 − bid), v (shares traded), lp/lq (last trade)
//   urt  US request latency for one window: w, n, p50, p95, max (ms), gaps (answers more than 2 polls apart)
//   uout US outcome: w, up, open (priceToBeat), close (settlementPrice)
//   bri  BRTI second: s, p, seen (local ms when first seen complete; null = filled in later)
//   day  daily health summary (see summary())
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { gzipSync, gunzipSync } from 'node:zlib';
import { ROOT } from './data.mjs';
import { eventsUrl, bookUrl, settlementUrl, brtiUrl, parseWindows, parseBook, bookKey, parseSettlement, completeBrtiSeconds, latencyStats } from './us_market.mjs';

const DIR = process.env.LIVE_DIR || join(ROOT, 'data', 'live');
mkdirSync(DIR, { recursive: true });
const GAMMA = 'https://gamma-api.polymarket.com/events?slug=btc-updown-15m-';
const PM_WS = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
const BN_WS = 'wss://data-stream.binance.vision/stream?streams=btcusdt@aggTrade/btcusdt@bookTicker';
const PRE_OPEN_SEC = 180, SAMPLE_MS = 250, US_POLL_MS = 10000, BRTI_POLL_MS = 1000;
const STARTED = Date.now();

const today = () => new Date().toISOString().slice(0, 10);
const last = {}; // kind → ms of the last record written (for the status file)
const write = (rec) => { appendFileSync(join(DIR, `${today()}.jsonl`), JSON.stringify(rec) + '\n'); last[rec.k] = Date.now(); };
const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJson(url, tries = 4) {
  for (let i = 1; i <= tries; i++) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(15000) }); if (r.ok) return await r.json(); if (r.status === 404) return null; } catch { /* retry */ }
    if (i < tries) await sleep(1000 * i);
  }
  return null;
}
process.on('unhandledRejection', (e) => log(`unexpected error (recording continues): ${e && e.stack || e}`));

// ---------- health: counts per UTC day, a summary per venue at the end of each day ----------
let H;
function resetHealth() {
  H = { day: today(), since: Math.max(Date.parse(today() + 'T00:00:00Z'), STARTED), bn: 0, bnDrops: 0, bri: 0, briLate: 0,
    pmWins: 0, pmOut: 0, pmDrops: 0, usWins: 0, usOut: 0, usPolls: 0, usErrors: 0, usRateLimited: 0, usGaps: 0, rts: [] };
}
resetHealth();
function summary(h, until) {
  const secs = Math.max(1, Math.round((until - h.since) / 1000)), pct = (n) => +(100 * Math.max(0, 1 - n / secs)).toFixed(2);
  const rt = latencyStats(h.rts);
  return {
    k: 'day', d: h.day, hours: +(secs / 3600).toFixed(2),
    binance: { seconds: h.bn, missingPct: pct(h.bn), disconnects: h.bnDrops },
    brti: { seconds: h.bri, missingPct: pct(h.bri), filledLater: h.briLate },
    global: { windows: h.pmWins, outcomes: h.pmOut, disconnects: h.pmDrops },
    us: { windows: h.usWins, outcomes: h.usOut, bookPolls: h.usPolls, errors: h.usErrors, rateLimited: h.usRateLimited, gaps: h.usGaps, rtP50: rt.p50, rtP95: rt.p95 },
  };
}
const sayDay = (s) => `day ${s.d} (${s.hours} h): binance ${s.binance.seconds} s (${s.binance.missingPct}% missing, ${s.binance.disconnects} disconnects) | ` +
  `BRTI ${s.brti.seconds} s (${s.brti.missingPct}% missing) | global ${s.global.windows} windows, ${s.global.outcomes} outcomes | ` +
  `US ${s.us.windows} windows, ${s.us.outcomes} outcomes, ${s.us.gaps} book gaps, ${s.us.errors} errors, round-trip p50 ${s.us.rtP50} ms p95 ${s.us.rtP95} ms`;

// Finished days → .jsonl.gz, only after checking the compressed copy reads back identical.
function gzipFinishedDays() {
  for (const f of readdirSync(DIR)) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) || f.startsWith(today())) continue;
    const src = join(DIR, f), raw = readFileSync(src), gz = gzipSync(raw, { level: 9 });
    if (!gunzipSync(gz).equals(raw)) { log(`gzip check failed for ${f}; left uncompressed`); continue; }
    writeFileSync(src + '.gz.tmp', gz); renameSync(src + '.gz.tmp', src + '.gz'); unlinkSync(src);
    log(`compressed ${f}: ${(raw.length / 1e6).toFixed(1)} MB → ${(gz.length / 1e6).toFixed(1)} MB`);
  }
}
function rollover() {
  if (today() === H.day) return;
  const s = summary(H, Date.parse(today() + 'T00:00:00Z'));
  write(s); log(sayDay(s));
  resetHealth();
  try { gzipFinishedDays(); } catch (e) { log(`gzip failed: ${e.message}`); }
}
// data/live/status.json: what was recorded today and when each source last wrote, with plain warnings.
const watching = new Set(); // US windows being polled now
function status() {
  const now = Date.now(), ago = (k) => (last[k] ? Math.round((now - last[k]) / 1000) : null), warnings = [];
  const recentMiss = recentMissingPct();
  if (now - STARTED > 120000) {
    if (!(ago('bn') <= 120)) warnings.push('no Binance data for over 2 minutes');
    if (!(ago('bri') <= 120)) warnings.push('no BRTI prices for over 2 minutes');
    if (watching.size && !(ago('ub') <= 120)) warnings.push('a US window is open but no US book for over 2 minutes');
    // Phase 1 wants under 1% missing seconds. Over that for a quarter of an hour is worth saying out loud while
    // it is happening: the usual cause is this Mac being too busy to let the recorder read its socket, which
    // shows up as whole seconds filed under the second the backlog arrived, and never as a disconnect.
    if (recentMiss !== null && recentMiss >= 1) warnings.push(`${recentMiss}% of the last ${RECENT_SEC / 60} minutes of Binance seconds are missing (machine too busy?)`);
  }
  // This Mac's disk filled up once (Nov 2026): say so well before the recording could add to that.
  try { const fs = statfsSync(DIR), free = fs.bavail * fs.bsize; if (free < 2e9) { warnings.push(`only ${(free / 1e9).toFixed(1)} GB free on the disk`); log(`low disk space: ${(free / 1e9).toFixed(1)} GB free`); } } catch { /* no statfs */ }
  const st = { updated: new Date(now).toISOString(), runningSince: new Date(STARTED).toISOString(), secondsSinceLast: Object.fromEntries(Object.keys(last).sort().map((k) => [k, ago(k)])),
    recentBinanceMissingPct: recentMiss, today: summary(H, now), warnings };
  writeFileSync(join(DIR, 'status.json.tmp'), JSON.stringify(st, null, 2)); renameSync(join(DIR, 'status.json.tmp'), join(DIR, 'status.json'));
}

// ---------- Binance: per-second bars of trades + last best bid/ask ----------
let sec = null;
// The seconds written in the last RECENT_SEC, so status() can say how the recording is going *now*. The daily
// average hides a stall: on Dec 30, 2026 the recorder lost 13% of one hour while status.json said "no warnings",
// because a day that is 4 hours old and 6% short still looks like a day that is merely young.
const RECENT_SEC = 900;
let recent = [];
// Writes the current second once it is over (called on the first message of the next second, and
// by a timer so quiet seconds still get written).
function flushSecond() {
  if (!sec || sec.done || sec.s >= Math.floor(Date.now() / 1000)) return;
  sec.done = true;
  if (sec.n || sec.bid) { write({ k: 'bn', s: sec.s, o: sec.o, h: sec.n ? sec.h : null, l: sec.n ? sec.l : null, c: sec.c, bv: +sec.bv.toFixed(5), sv: +sec.sv.toFixed(5), n: sec.n, bid: sec.bid, ask: sec.ask, bq: sec.bq, aq: sec.aq }); H.bn++; recent.push(sec.s); }
}
// Missing seconds over the last RECENT_SEC, or null before there is enough history to judge. Counted against the
// clock, so seconds the recorder never filed - the failure mode here - count as missing.
function recentMissingPct() {
  const nowSec = Math.floor(Date.now() / 1000);
  const from = Math.max(nowSec - RECENT_SEC, Math.ceil(STARTED / 1000) + 30); // skip the first 30 s of a fresh start
  recent = recent.filter((s) => s > nowSec - RECENT_SEC - 60);
  const span = nowSec - from;
  if (span < 300) return null;
  const got = recent.filter((s) => s > from && s <= nowSec).length;
  return +(100 * Math.max(0, 1 - got / span)).toFixed(2);
}
let bnWs = null; // the current Binance connection; a replaced one is ignored if it ever wakes up
function binance() {
  const ws = new WebSocket(BN_WS);
  bnWs = ws;
  ws.onopen = () => log('binance connected');
  ws.onmessage = (m) => {
    if (ws !== bnWs) { try { ws.close(); } catch { /* replaced socket */ } return; }
    const { stream, data } = JSON.parse(m.data);
    const s = Math.floor(Date.now() / 1000);
    if (!sec || sec.s !== s) { flushSecond(); sec = { s, o: null, h: -Infinity, l: Infinity, c: null, bv: 0, sv: 0, n: 0, bid: sec?.bid, ask: sec?.ask, bq: sec?.bq, aq: sec?.aq }; }
    if (stream.endsWith('aggTrade')) {
      const p = +data.p, q = +data.q;
      if (sec.o === null) sec.o = p;
      sec.h = Math.max(sec.h, p); sec.l = Math.min(sec.l, p); sec.c = p; sec.n++;
      if (data.m) sec.sv += q; else sec.bv += q; // m = buyer is maker → aggressive seller
    } else {
      sec.bid = +data.b; sec.ask = +data.a; sec.bq = +data.B; sec.aq = +data.A;
    }
  };
  ws.onclose = () => { if (ws !== bnWs) return; H.bnDrops++; log('binance disconnected; reconnecting'); setTimeout(() => { if (bnWs === ws) binance(); }, 2000); };
  ws.onerror = () => {};
}

// ---------- Polymarket (global): one connection per window ----------
function watchWindow(w, tokens) {
  const books = { [tokens.up]: { bids: new Map(), asks: new Map() }, [tokens.down]: { bids: new Map(), asks: new Map() } };
  const side = { [tokens.up]: 'U', [tokens.down]: 'D' };
  const lastTop = {};
  const top = (b) => {
    let bb = 0, bs = 0, ba = 1, as = 0;
    for (const [p, s] of b.bids) if (s > 0 && p > bb) { bb = p; bs = s; }
    for (const [p, s] of b.asks) if (s > 0 && p < ba) { ba = p; as = s; }
    return [bb, bs, ba, as];
  };
  const apply = (asset, list, sideKey) => { const b = books[asset]; if (!b) return; for (const x of list) b[sideKey].set(+x.price, +x.size); };
  const ws = new WebSocket(PM_WS);
  ws.onopen = () => { ws.send(JSON.stringify({ assets_ids: [tokens.up, tokens.down], type: 'market' })); log(`polymarket ${w} subscribed`); };
  ws.onmessage = (m) => {
    let msgs = JSON.parse(m.data);
    if (!Array.isArray(msgs)) msgs = [msgs];
    for (const e of msgs) {
      if (e.event_type === 'book') {
        const b = books[e.asset_id]; if (!b) continue;
        b.bids.clear(); b.asks.clear();
        apply(e.asset_id, e.bids || [], 'bids'); apply(e.asset_id, e.asks || [], 'asks');
      } else if (e.event_type === 'price_change') {
        for (const c of e.price_changes || e.changes || []) {
          const asset = c.asset_id || e.asset_id;
          if (books[asset]) books[asset][c.side === 'BUY' ? 'bids' : 'asks'].set(+c.price, +c.size);
        }
      } else if (e.event_type === 'last_trade_price') {
        write({ k: 'pt', w, t: Date.now(), o: side[e.asset_id], p: +e.price, q: +e.size, sd: e.side });
      }
    }
  };
  // Sample top of book every 250 ms; write only when it changed.
  const timer = setInterval(() => {
    for (const asset of [tokens.up, tokens.down]) {
      const tb = top(books[asset]);
      const key = tb.join(',');
      if (lastTop[asset] !== key) { lastTop[asset] = key; write({ k: 'pb', w, t: Date.now(), o: side[asset], b: tb[0], bs: tb[1], a: tb[2], as: tb[3] }); }
    }
  }, SAMPLE_MS);
  const endAt = (w + 900 + 30) * 1000;
  setTimeout(() => { clearInterval(timer); ws.close(); settleOnce(w); }, endAt - Date.now());
  ws.onclose = () => { if (Date.now() < endAt - 1000) { H.pmDrops++; log(`polymarket ${w} dropped; reconnecting`); clearInterval(timer); watchWindow(w, tokens); } };
  ws.onerror = () => {};
}

// One settlement check per window: a connection that drops near the end reconnects (a new watchWindow), and until
// Dec 8, 2026 that scheduled a second check, so the outcome was written twice.
const settling = new Set();
function settleOnce(w) { if (settling.has(w)) return; settling.add(w); settle(w); }
async function settle(w) {
  for (let i = 0; i < 60; i++) { // up to an hour: Polymarket can take a while to mark a window settled
    await sleep(60000);
    const m = (await getJson(GAMMA + w))?.[0]?.markets?.[0];
    if (m?.closed) {
      const outcomes = JSON.parse(m.outcomes), prices = JSON.parse(m.outcomePrices).map(Number);
      write({ k: 'out', w, up: outcomes[prices.indexOf(1)] === 'Up' });
      H.pmOut++;
      return;
    }
  }
}

const started = new Set();
async function scheduler() {
  const now = Date.now() / 1000;
  const next = Math.ceil(now / 900) * 900;
  for (const w of [next - 900, next]) {
    if (started.has(w) || w - now > PRE_OPEN_SEC || now > w + 900) continue;
    const m = (await getJson(GAMMA + w))?.[0]?.markets?.[0];
    if (!m) continue;
    const outcomes = JSON.parse(m.outcomes), tok = JSON.parse(m.clobTokenIds);
    started.add(w);
    H.pmWins++;
    write({ k: 'win', w, up: tok[outcomes.indexOf('Up')], down: tok[outcomes.indexOf('Down')], fee: m.feeSchedule?.rate ?? null });
    watchWindow(w, { up: tok[outcomes.indexOf('Up')], down: tok[outcomes.indexOf('Down')] });
  }
}

// ---------- Polymarket US: the public gateway's book for each window, every 10 s ----------
// The gateway answers the book (and the window list) from Cloudflare's cache, up to 30 s old (Cache-Control:
// max-age=30): polling faster only repeats the same copy and runs into 429s (Dec 8, 2026: 2,015 of ~2,400 polls at
// 2/s). Each snapshot keeps its age. After a 429 the poll waits 2, 4, … up to 60 s, as Polymarket US asks.
const usStarted = new Set();
async function usScheduler() {
  const now = Date.now() / 1000;
  const list = await getJson(eventsUrl(now - 960, now + PRE_OPEN_SEC), 2);
  if (!list) { H.usErrors++; return; }
  for (const m of parseWindows(list)) {
    if (usStarted.has(m.w) || m.w - now > PRE_OPEN_SEC || now > m.end) continue;
    usStarted.add(m.w);
    H.usWins++;
    write({ k: 'uwin', w: m.w, slug: m.slug, fee: m.fee, tick: m.tick, minQty: m.minQty });
    watchUsWindow(m.w, m.end, m.slug);
  }
}
function watchUsWindow(w, end, slug) {
  let lastKey = '', busy = false, lastAnswer = 0, gaps = 0, pauseUntil = 0, backoff = 1000;
  const rts = [];
  watching.add(w);
  log(`polymarket US ${w} watching ${slug}`);
  const timer = setInterval(async () => {
    if (busy || Date.now() < pauseUntil) return; // one request at a time per window; none while backing off
    busy = true;
    const t0 = Date.now();
    try {
      const r = await fetch(bookUrl(slug), { signal: AbortSignal.timeout(5000) });
      const t = Date.now();
      if (r.status === 429) { H.usRateLimited++; backoff = Math.min(60000, backoff * 2); pauseUntil = t + backoff; return; }
      backoff = 1000;
      if (!r.ok) { H.usErrors++; return; }
      const bk = parseBook(await r.json());
      const age = Math.max(0, +(r.headers.get('age') || 0)); // seconds the cached copy had already been kept
      H.usPolls++; rts.push(t - t0); H.rts.push(t - t0);
      if (lastAnswer && t - lastAnswer > 2 * US_POLL_MS) { gaps++; H.usGaps++; }
      lastAnswer = t;
      if (!bk) return; // trading hasn't opened yet (about 90 s before the start)
      const key = bookKey(bk);
      if (key !== lastKey) { lastKey = key; write({ k: 'ub', w, t, age, snap: t - age * 1000, rt: t - t0, ...bk }); }
    } catch { H.usErrors++; } finally { busy = false; }
  }, US_POLL_MS);
  setTimeout(() => {
    clearInterval(timer);
    watching.delete(w);
    write({ k: 'urt', w, ...latencyStats(rts), gaps });
    usSettle(w, slug);
  }, (end + 5) * 1000 - Date.now());
}
async function usSettle(w, slug) {
  for (let i = 0; i < 60; i++) { // up to an hour
    await sleep(60000);
    const up = parseSettlement(await getJson(settlementUrl(slug), 1));
    if (up === null) continue;
    const m = parseWindows(await getJson(eventsUrl(w, w), 2)).find((x) => x.slug === slug);
    write({ k: 'uout', w, up, open: m?.open ?? null, close: m?.close ?? null });
    H.usOut++;
    return;
  }
  log(`polymarket US ${w}: no settlement after an hour`);
}

// ---------- BRTI (the US settlement price, already a 60 s average), once per second ----------
// Each second is written once complete (a later second exists), with the local time it was first seen; seconds
// caught up after a gap (or on start, up to an hour back) get seen: null.
// This endpoint isn't cached (each second shows up ~1.6 s after it ends). After a failed answer (a 429, say) the
// next try waits 2, 4, … up to 30 s; the seconds missed meanwhile are filled in by the next answer.
let briLast = 0, briPauseUntil = 0, briBackoff = 1000; // last second written; backing off after failures
async function brti() {
  if (Date.now() < briPauseUntil) return;
  const nowSec = Math.floor(Date.now() / 1000);
  const from = briLast ? Math.max(briLast + 1, nowSec - 3600) : nowSec - 3600;
  const json = await getJson(brtiUrl(Math.min(from, nowSec - 20)), 1);
  if (!json) { briBackoff = Math.min(30000, briBackoff * 2); briPauseUntil = Date.now() + briBackoff; return; }
  briBackoff = 1000;
  const seen = Date.now();
  for (const [s, p] of completeBrtiSeconds(json, briLast)) {
    const fresh = seen - (s + 1) * 1000 < 10000;
    write({ k: 'bri', s, p, seen: fresh ? seen : null });
    H.bri++; if (!fresh) H.briLate++;
    briLast = s;
  }
}
// ---------- watchdog ----------
// Dec 9–16, 2026: after a network hiccup every feed went silent without closing, and the recorder kept running
// with no data for six days (only a restart fixed it). Now, with silence measured against WATCHDOG_MS:
//   - Binance and BRTI both silent: exit at once; launchd (KeepAlive) starts a fresh process ~30 s later.
//   - only Binance silent: reconnect Binance in place first; exit if it is still silent a WATCHDOG_MS later.
//   - only BRTI silent: its requests retry on their own, so exit only after 3 × WATCHDOG_MS (stuck requests),
//     since every restart also costs ~30 s of Binance data.
// If the silence lasts over an hour (the internet itself is down), a macOS notification says so, at most every 6 h.
const WATCHDOG_MS = (() => {
  const raw = process.env.WATCHDOG_MS, v = Number(raw);
  if (raw == null || raw === '') return 5 * 60e3;
  if (!Number.isFinite(v) || v <= 0) { console.log(`WATCHDOG_MS=${raw} is not a positive number of ms; using 5 minutes`); return 5 * 60e3; }
  return Math.max(v, 3000); // shorter would kill a healthy recorder (Binance writes once a second, BRTI lags ~2 s)
})();
const WATCHDOG_FILE = join(DIR, 'watchdog.json');
function readWatchdog() { try { return JSON.parse(readFileSync(WATCHDOG_FILE, 'utf8')) || {}; } catch { return {}; } }
function writeWatchdog(wd) { try { writeFileSync(WATCHDOG_FILE, JSON.stringify(wd)); } catch { /* best effort */ } }
function notify(msg) {
  if (process.platform !== 'darwin') return;
  execFile('osascript', ['-e', `display notification "${msg.replace(/["\\]/g, '')}" with title "BTC 15-min recorder"`], () => {});
}
let bnReconnectedAt = 0;
function watchdog() {
  const now = Date.now();
  if (now - STARTED < WATCHDOG_MS) return; // give a fresh process time to connect
  const silentFor = (k) => now - (last[k] || STARTED);
  const bnQuiet = silentFor('bn') >= WATCHDOG_MS, briQuiet = silentFor('bri') >= WATCHDOG_MS;
  if (!bnQuiet) bnReconnectedAt = 0;
  if (bnQuiet && !briQuiet && !bnReconnectedAt) {
    log('watchdog: no Binance data; reconnecting Binance');
    bnReconnectedAt = now;
    try { bnWs?.close(); } catch { /* replaced below either way */ }
    binance();
    return;
  }
  const both = bnQuiet && briQuiet;
  const exit = both || (bnQuiet && now - bnReconnectedAt >= WATCHDOG_MS) || (briQuiet && silentFor('bri') >= 3 * WATCHDOG_MS);
  const quiet = [['bn', 'Binance', bnQuiet], ['bri', 'BRTI', briQuiet]].filter(([, , q]) => q);
  const wd = readWatchdog();
  if (!quiet.length) {
    if (wd.silentSince) log(`watchdog: data flowing again after ${((now - wd.silentSince) / 60e3).toFixed(0)} min (${wd.restarts || 0} restarts)`);
    if (wd.silentSince || wd.restarts) writeWatchdog({});
    return;
  }
  if (!exit) return;
  const silentSince = wd.silentSince || Math.min(...quiet.map(([k]) => last[k] || STARTED));
  // With one source down and the other recording, two restarts are enough to rule out stuck connections; after
  // that the source itself is down, and more restarts would only cost data. Keep recording and keep retrying.
  const capped = !both && (wd.restarts || 0) >= 2;
  const next = { silentSince, restarts: (wd.restarts || 0) + (capped ? 0 : 1), notifiedAt: wd.notifiedAt || 0, loggedAt: wd.loggedAt || 0 };
  const hours = (now - silentSince) / 3600e3;
  const names = quiet.map(([, n]) => n).join(' and ');
  if (hours >= 1 && now - next.notifiedAt > 6 * 3600e3) {
    notify(both ? `No market data (Binance and BRTI) for ${hours.toFixed(1)} h; still retrying. Is the internet down?`
      : `No ${names} data for ${hours.toFixed(1)} h; ${bnQuiet ? 'BRTI' : 'Binance'} is recording. Still retrying.`);
    next.notifiedAt = now;
  }
  if (capped) {
    if (now - next.loggedAt > 3600e3) { log(`watchdog: still no ${names} data after ${next.restarts} restarts; not restarting again for this outage (the other feed is recording)`); next.loggedAt = now; }
    if (bnQuiet && now - bnReconnectedAt >= 2 * WATCHDOG_MS) { log('watchdog: retrying Binance in place'); bnReconnectedAt = now; try { bnWs?.close(); } catch { /* replaced */ } binance(); }
    writeWatchdog(next);
    return;
  }
  writeWatchdog(next);
  log(`watchdog: no ${quiet.map(([, n]) => n).join(' or ')} data for ${Math.round(Math.max(...quiet.map(([k]) => silentFor(k))) / 6e3) / 10} min; exiting so launchd restarts with fresh connections (restart ${next.restarts})`);
  try { flushSecond(); status(); } catch { /* exiting anyway */ }
  // SIGKILL, not process.exit. Dec 31, 2026: this line logged "exiting so launchd restarts", and then the
  // process stayed alive for as long as it took a person to look - state S, 0% CPU, every timer stopped,
  // recording nothing, with launchd and the keepalive both still seeing a live pid. Node's exit sequence can
  // block on flushing its streams, and once it does, no later timer fires either, so a setTimeout backstop
  // would hang with it. SIGKILL is a synchronous syscall that nothing can block, and the two synchronous
  // writeFileSync calls above have already put the second and the status file on disk.
  process.kill(process.pid, 'SIGKILL');
}

const every = (ms, fn) => { let busy = false; setInterval(async () => { if (busy) return; busy = true; try { await fn(); } catch (e) { log(`${fn.name} failed: ${e.message}`); } finally { busy = false; } }, ms); };

try { gzipFinishedDays(); } catch (e) { log(`gzip failed: ${e.message}`); }
// ---------- resume after a restart ----------
// Windows already being watched when the recorder stopped (a watchdog restart, a reboot) would otherwise lose their
// outcome checks and the rest of their books. From the last 2 hours of day files: windows still open are watched
// again (without writing a second win/uwin record) and ended windows with no outcome yet get their checks again.
function resumePending() {
  const now = Date.now() / 1000, since = now - 2 * 3600;
  const wins = new Map(), uwins = new Map(), outs = new Set(), uouts = new Set();
  for (const d of [new Date((now - 86400) * 1000).toISOString().slice(0, 10), today()]) {
    for (const f of [`${d}.jsonl`, `${d}.jsonl.gz`]) {
      let text;
      try { const buf = readFileSync(join(DIR, f)); text = f.endsWith('.gz') ? gunzipSync(buf).toString('utf8') : buf.toString('utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line || !/"k":"u?(win|out)"/.test(line)) continue;
        let r; try { r = JSON.parse(line); } catch { continue; }
        if (!(r.w >= since)) continue;
        if (r.k === 'win') wins.set(r.w, r); else if (r.k === 'uwin') uwins.set(r.w, r);
        else if (r.k === 'out') outs.add(r.w); else if (r.k === 'uout') uouts.add(r.w);
      }
    }
  }
  let watched = 0, checks = 0;
  for (const [w, r] of wins) {
    if (now < w + 900) { started.add(w); watchWindow(w, { up: r.up, down: r.down }); watched++; }
    else if (!outs.has(w)) { settleOnce(w); checks++; }
  }
  for (const [w, r] of uwins) {
    if (now < w + 900) { usStarted.add(w); watchUsWindow(w, w + 900, r.slug); watched++; }
    else if (!uouts.has(w)) { usSettle(w, r.slug); checks++; }
  }
  if (watched || checks) log(`resumed after restart: ${watched} open window(s) watched again, ${checks} outcome check(s) restarted`);
}

try { resumePending(); } catch (e) { log(`resume failed (recording continues): ${e.message}`); }
// Started before the first (possibly hanging) requests below, so an outage at startup is caught too.
setInterval(watchdog, Math.min(60000, Math.max(1000, Math.round(WATCHDOG_MS / 5))));
binance();
setInterval(flushSecond, 200);
await scheduler();
setInterval(scheduler, 10000);
await usScheduler();
every(10000, usScheduler);
every(BRTI_POLL_MS, brti);
setInterval(() => { rollover(); status(); }, 60000);
setTimeout(status, 15000);
log(`recording to ${DIR}`);
