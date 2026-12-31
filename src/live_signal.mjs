// The live signal tool: what the current 15-minute window is most likely to settle at, and whether to buy in.
//
// This is the thing the project is for. It does not trade. It watches the window the market is running right now,
// works out the probability that it settles Up, compares that with what the book is charging, and says BUY or
// says nothing - and it is built to say nothing most of the time.
//
//   node src/live_signal.mjs                 serve on http://127.0.0.1:8137
//   node src/live_signal.mjs --port 9000     somewhere else
//   node src/live_signal.mjs --once          print the current state and exit (no server)
//
// Where the numbers come from, and what they are worth:
//   - It opens NO market connections. It reads the day files src/record_live.mjs is already writing, so it costs
//     the recorder nothing and can never compete with it for the socket. Its view is therefore exactly the
//     recorder's view, about a second behind the exchange.
//   - The probability is src/settlement_core.mjs - the same arithmetic the backtest in settlement_strategy.mjs
//     was measured with. Not a copy of it; the same module.
//   - BUY is only offered inside w+180s..w+360s. That is not a guess. Over 1,236 recorded windows the measured
//     per-share profit is positive with a 95% day-block bootstrap entirely above zero at w+240s and w+300s, in a
//     smooth hump either side, while w+480s..w+720s is flat to negative and w+720s is clearly negative. The
//     reason is in the book, not the maths: matched on ask level, the side this probability favours rises 1.99c
//     more over the next 15 seconds than equally cheap sides it does not favour (z=3.93). The book is not worse
//     at the arithmetic, it is about 15-30 seconds late, and 2c of drift is wider than the ~1.1c taker fee.
//     Late in the window that reverses - the book has caught up and the only offers left are the ones that are
//     still there because they are wrong.
//
// What it cannot tell you: the sample is 16 days. The gate in NEXT_STEPS.md asks for 1,000 bets before any of
// this is tradeable and the best cell has 357, so every figure here carries that caveat and the page says so.
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync, openSync, readSync, closeSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { takerFee } from '../web/core.js';
import { span, priorVol, probUp } from './settlement_core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const LIVE_DIR = process.env.LIVE_DIR || join(ROOT, 'data', 'live');
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('port', 8137));
const ONCE = process.argv.includes('--once');

// The measured entry zone and threshold. Defaults are the backtest's, not taste.
const ZONE_FROM = Number(arg('from', 180));
const ZONE_TO = Number(arg('to', 360));
// 10c, not the 4c the fixed-instant sweeps use, and the difference is structural rather than taste. Those sweeps
// score one chosen second per window; this tool watches 180 of them and takes the first that crosses, which is
// 180 chances to cross on noise. Backtested as the tool actually behaves (src/backtest_live_rule.mjs), 4c gives
// 864 calls at +0.0426 a share and a profit factor of 1.21; raising the threshold improves every figure
// monotonically to a peak at 12c and then turns over at 15c, which is what a real optimum looks like rather than
// a sample shrinking away. 10c is deliberately one step below that peak - the maximum of a sweep is the value
// most likely to be overfitted - and it has the steadiest halves in the table (+0.1463 / +0.1520).
const MARGIN = Number(arg('margin', 0.10));
const RATE = Number(arg('rate', 0.05));          // global taker fee coefficient
const SHARES = Number(arg('shares', 10));
// Never pay 0.85 or more. In the entry zone at this margin, asks of 0.85-1.00 are 227 of 809 signals and return
// +0.0001 a share, a profit factor of 1.00, with a bootstrap range of -0.058 to +0.049 - a quarter of all the
// work for nothing. The mechanism is plain: at a 0.90 ask you stake 90c to make 10c, so you need better than 90%
// to break even and the measured rate is 89.9%. Dropping the band takes the other 582 signals from +0.0507 to
// +0.0704 a share and lifts the bootstrap floor from +0.0148 to +0.0252.
const MAX_ASK = Number(arg('maxask', 0.85));
const WINDOW = 900;

// ---------- the recorder's day files, read forward only ----------
const px = new Map();                              // unix second -> price
const books = new Map();                           // window -> { U: row, D: row }
const wins = new Map();                            // window -> { fee }
const outs = new Map();                            // window -> settled up?
const cursors = new Map();                         // file -> bytes already consumed
let lastRecordAt = 0;

// Every BUY this tool calls, written down the moment it is called and scored when the window settles. A signal
// tool nobody can check is worth nothing: this is the record that says whether it was right, kept by the thing
// making the calls rather than by memory.
const CALLS = process.env.SIGNALS_FILE || join(ROOT, 'data', 'signals.jsonl');
const calls = new Map();                           // window -> the first BUY of that window
function loadCalls() {
  if (!existsSync(CALLS)) return;
  for (const line of readFileSync(CALLS, 'utf8').split('\n')) {
    if (!line) continue;
    try { const c = JSON.parse(line); calls.set(c.w, c); } catch { /* skip */ }
  }
}
function recordCall(c) {
  calls.set(c.w, c);
  try { appendFileSync(CALLS, JSON.stringify(c) + '\n'); } catch { /* best effort */ }
}

const dayFile = (d) => join(LIVE_DIR, `${d}.jsonl`);
const dayName = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);

function apply(r) {
  if (r.k === 'bn') {
    const p = r.c ?? r.bid ?? null;                // a fifth of seconds hold no trade; the resting bid stands in
    if (p && typeof r.s === 'number') px.set(r.s, p);
    if (r.s) lastRecordAt = Math.max(lastRecordAt, r.s);
  } else if (r.k === 'pb' && typeof r.w === 'number' && (r.o === 'U' || r.o === 'D')) {
    if (!books.has(r.w)) books.set(r.w, { U: null, D: null });
    books.get(r.w)[r.o] = r;
  } else if (r.k === 'win' && typeof r.w === 'number') {
    wins.set(r.w, { fee: typeof r.fee === 'number' ? r.fee : null });
  } else if (r.k === 'out' && typeof r.w === 'number') {
    outs.set(r.w, !!r.up);
  }
}

/** Read whatever has been appended to a day file since last time. Plain files only; a .gz day is finished. */
function readNew(file) {
  if (!existsSync(file)) return;
  const size = statSync(file).size;
  const from = cursors.get(file) || 0;
  if (size <= from) { if (size < from) cursors.set(file, 0); return; }
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - from);
    readSync(fd, buf, 0, buf.length, from);
    const text = buf.toString('utf8');
    const cut = text.lastIndexOf('\n');            // never parse a half-written final line
    if (cut < 0) return;
    cursors.set(file, from + Buffer.byteLength(text.slice(0, cut + 1), 'utf8'));
    for (const line of text.slice(0, cut).split('\n')) {
      if (!line) continue;
      try { apply(JSON.parse(line)); } catch { /* a torn line; the next pass sees it whole */ }
    }
  } finally { closeSync(fd); }
}

/** Yesterday's finished day, needed only for the hour of volatility before a window near midnight. */
function loadFinishedDay(d) {
  for (const f of [dayFile(d), dayFile(d) + '.gz']) {
    if (!existsSync(f)) continue;
    const raw = f.endsWith('.gz') ? gunzipSync(readFileSync(f)).toString('utf8') : readFileSync(f, 'utf8');
    for (const line of raw.split('\n')) { if (line) { try { apply(JSON.parse(line)); } catch { /* skip */ } } }
    return true;
  }
  return false;
}

let loadedYesterday = null;
function refresh() {
  const now = Math.floor(Date.now() / 1000);
  const today = dayName(now);
  // Within the first two hours of a UTC day the prior hour sits in yesterday's file.
  const needYesterday = (now % 86400) < 7200 ? dayName(now - 86400) : null;
  if (needYesterday && loadedYesterday !== needYesterday) { loadFinishedDay(needYesterday); loadedYesterday = needYesterday; }
  readNew(dayFile(today));
  readNew(dayFile(dayName(now - 86400)));          // cheap, and covers the minutes either side of midnight
  // Forget anything older than two hours; only the prior hour and the live window are ever read.
  const keep = now - 7800;
  for (const s of px.keys()) if (s < keep) px.delete(s);
  for (const w of books.keys()) if (w < keep) books.delete(w);
  const keepDay = now - 86400;
  for (const w of wins.keys()) if (w < keepDay) wins.delete(w);
  for (const w of outs.keys()) if (w < keepDay) outs.delete(w);
}

// ---------- the current window ----------
function state() {
  refresh();
  const now = Math.floor(Date.now() / 1000);
  const w = Math.floor(now / WINDOW) * WINDOW;
  const x = now - w;
  // The window's own fee coefficient when the recorder caught it; Polymarket has changed this twice in 2026,
  // so a constant in this file would quietly go wrong.
  const rate = wins.get(w)?.fee ?? RATE;
  const out = { now, w, x, zone: [ZONE_FROM, ZONE_TO], margin: MARGIN, rate, rateDefaulted: !(wins.get(w)?.fee >= 0),
    market: `https://polymarket.com/event/btc-updown-15m-${w}`, shares: SHARES, maxAsk: MAX_ASK,
    feedAge: lastRecordAt ? now - lastRecordAt : null, verdict: null, why: null, sides: null };

  if (out.feedAge === null || out.feedAge > 90) {
    out.verdict = 'NO DATA';
    out.why = out.feedAge === null ? 'no prices have been read yet' : `the recording is ${out.feedAge}s behind - check the recorder`;
    return out;
  }

  const open = span(px, w - 60, w);
  const vol = priorVol(px, w);
  out.openRef = open.mean; out.openSeconds = open.n;
  out.price = px.get(now) ?? px.get(now - 1) ?? px.get(now - 2) ?? null;
  out.sig = vol ? vol.sig : null;

  if (open.n < 45) { out.verdict = 'NO BET'; out.why = `the opening minute only has ${open.n} priced seconds of 60, so the reference it settles against is not known`; return out; }
  if (!vol) { out.verdict = 'NO BET'; out.why = 'not enough of the hour before this window was recorded to measure how fast it is moving'; return out; }
  if (out.price === null) { out.verdict = 'NO BET'; out.why = 'no price in the last three seconds'; return out; }

  // Score at the latest second that actually has a price, not at the wall clock. The recorder is always about a
  // second behind the exchange, and a second with no trade in it carries no price at all, so asking for "now"
  // exactly would come up empty most of the time.
  let at = null;
  for (let t = now; t >= now - 10 && t > w; t--) { if (px.get(t)) { at = t; break; } }
  if (at === null) { out.verdict = 'NO BET'; out.why = 'no priced second in the last ten'; return out; }
  out.scoredAt = at - w;

  const p = probUp(px, { w, openRef: open.mean, sig: vol.sig }, at - w);
  if (p === null) { out.verdict = 'NO BET'; out.why = 'no price for the second being scored'; return out; }
  out.pUp = p;
  out.drift = out.price !== null && open.mean ? (out.price / open.mean - 1) * 100 : null;

  // Both sides, priced against the live book.
  const bk = books.get(w) || { U: null, D: null };
  const sides = {};
  for (const key of ['U', 'D']) {
    const row = bk[key];
    const pWin = key === 'U' ? p : 1 - p;
    const s = { side: key === 'U' ? 'UP' : 'DOWN', prob: pWin, ask: null, size: null, fee: null, cost: null, edge: null, quoteAge: null };
    if (row && row.a > 0 && row.a < 1) {
      s.ask = row.a; s.size = row.as ?? 0;
      s.fee = takerFee(row.a, rate);
      s.cost = row.a + s.fee;
      s.edge = pWin - s.cost;
      s.quoteAge = +((Date.now() - row.t) / 1000).toFixed(1);
    }
    sides[key] = s;
  }
  out.sides = sides;

  // ---------- the verdict ----------
  const best = [sides.U, sides.D].filter((s) => s.edge !== null).sort((a, b) => b.edge - a.edge)[0] || null;
  out.best = best ? best.side : null;

  if (x < ZONE_FROM) {
    out.verdict = 'WAIT';
    out.why = `${ZONE_FROM - x}s until the entry window opens. Before w+${ZONE_FROM}s too little of the window has run for the settlement maths to know more than the book does.`;
    return out;
  }
  if (x > ZONE_TO) {
    out.verdict = 'TOO LATE';
    out.why = `past w+${ZONE_TO}s. The book has caught up by now, and from w+480s on the measured profit is flat to negative - an offer still resting late in a window is usually resting because it is wrong.`;
    return out;
  }
  if (!best) { out.verdict = 'NO BET'; out.why = 'neither side has an offer resting on the book'; return out; }
  if (best.edge < MARGIN) {
    out.verdict = 'NO BET';
    out.why = `the best side (${best.side}) is ${(100 * best.edge).toFixed(1)}c of edge after the fee, under the ${(100 * MARGIN).toFixed(0)}c the backtest required. The book is charging about what this is worth.`;
    return out;
  }
  if (best.ask >= MAX_ASK) {
    out.verdict = 'NO BET';
    out.why = `${best.side} shows ${(100 * best.edge).toFixed(1)}c of edge, but at ${best.ask.toFixed(2)} you would stake ${(100 * best.ask).toFixed(0)}c to make ${(100 * (1 - best.ask)).toFixed(0)}c. Asks at ${MAX_ASK.toFixed(2)} and above made nothing at all across 227 recorded signals.`;
    return out;
  }
  if (best.size < SHARES) {
    out.verdict = 'NO BET';
    out.why = `${best.side} has ${(100 * best.edge).toFixed(1)}c of edge but only ${best.size} shares resting, under the ${SHARES} the backtest assumed.`;
    return out;
  }
  out.verdict = `BUY ${best.side}`;
  out.why = `${best.side} at ${best.ask.toFixed(2)} costs ${(100 * best.cost).toFixed(1)}c with the fee, against a ${(100 * best.prob).toFixed(1)}% chance of paying out: ${(100 * best.edge).toFixed(1)}c of edge, with ${best.size} shares resting.`;
  // One call per window, written the moment it is made, so what it said cannot be revised afterwards.
  if (!calls.has(w)) {
    // The rule is written down with the call. The thresholds have changed once already (4c to 10c on Dec 31,
    // 2026) and a log that does not say which rule made each call cannot be read later.
    recordCall({ w, at: out.scoredAt, called: new Date().toISOString(), side: best.side, ask: best.ask,
      cost: best.cost, prob: best.prob, edge: best.edge, size: best.size, rate,
      rule: { from: ZONE_FROM, to: ZONE_TO, margin: MARGIN, maxAsk: MAX_ASK, shares: SHARES } });
  }
  out.called = calls.get(w) || null;
  return out;
}

if (ONCE) {
  const s = state();
  console.log(JSON.stringify(s, null, 2));
  process.exit(0);
}

loadCalls();
const PAGE = readFileSync(join(HERE, 'live_signal.html'), 'utf8');
createServer((req, res) => {
  if (req.url === '/state.json') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(state()));
    return;
  }
  if (req.url === '/log.json') {
    refresh();
    const rows = [...calls.values()].sort((a, b) => b.w - a.w).slice(0, 60).map((c) => {
      const up = outs.has(c.w) ? outs.get(c.w) : null;
      const won = up === null ? null : (c.side === 'UP') === up;
      return { ...c, settled: up, won, pnl: won === null ? null : (won ? 1 : 0) - c.cost };
    });
    const done = rows.filter((r) => r.won !== null);
    const summary = { calls: rows.length, settled: done.length,
      won: done.filter((r) => r.won).length,
      perShare: done.length ? done.reduce((a, r) => a + r.pnl, 0) / done.length : null };
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ summary, rows }));
    return;
  }
  if (req.url === '/' || req.url.startsWith('/?')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(PAGE);
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
}).listen(PORT, '127.0.0.1', () => {
  console.log(`live signal on http://127.0.0.1:${PORT}`);
  console.log(`  entry zone w+${ZONE_FROM}s..w+${ZONE_TO}s, margin ${MARGIN}, ask under ${MAX_ASK}, fee rate ${RATE}, ${SHARES} shares`);
  console.log(`  reading ${LIVE_DIR} (no market connections of its own)`);
});
