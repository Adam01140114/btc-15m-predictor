// Phase 2 of NEXT_STEPS.md: does deciding early beat the asks actually on the book, and does any timing clear the
// decision gate? Answers questions 1-5 from the recorded data, then checks the gate and says plainly whether it
// passes. Built on live_replay_core.mjs, the same machinery replay_live.mjs uses.
//
//   node src/phase2.mjs                 the whole thing
//   node src/phase2.mjs --shares 10     shares per bet (default 10)
//   node src/phase2.mjs --boot 2000     bootstrap resamples (default 2000)
//   node src/phase2.mjs --land 0.8      seconds for an order to land (default 0.5; see question 3)
//
// What it cannot answer, and why: the US book was never recorded live (NEXT_STEPS step 1b - the public gateway
// serves it from a 30-second cache), so every price here is the GLOBAL Polymarket book. Question 2's global-vs-US
// comparison and the US halves of questions 3-5 stay open. US fees are still reported, as a what-if that assumes
// US prices resemble global ones; that assumption is untested, and it is the main reason a pass here would not be
// enough on its own.
import { takerFee } from '../web/core.js';
import { PRE_OPEN, ORDER_DELAY, LATENCIES, loadModel, loadRecording, loadBars, atOpenProbability, preOpenProbability, bookAt } from './live_replay_core.mjs';

const arg = (name, dflt) => { const i = process.argv.indexOf('--' + name); return i > 0 ? Number(process.argv[i + 1]) : dflt; };
const SHARES = arg('shares', 10), BOOT = arg('boot', 2000), LAND = arg('land', ORDER_DELAY);

// Fee schedules worth testing. rate is the Theta in fee = Theta * p * (1 - p).
const FEES = [
  { tag: 'global 0.05', note: 'what these prices actually cost', rate: 0.05 },
  { tag: 'US API 0.021', note: 'with the 70% rebate, which ends Dec 31 2026', rate: 0.021 },
  { tag: 'US API 0.0695', note: 'full, from Jan 1 2027', rate: 0.0695 },
];
const MARGINS = [0, 0.01, 0.02, 0.03];
const TIMINGS = [...PRE_OPEN, ...LATENCIES];

const log = (...a) => console.log(...a);
const day = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const f4 = (x) => (x === null || Number.isNaN(x) ? '    --  ' : (x >= 0 ? '+' : '') + x.toFixed(4));

const model = loadModel();
log('Reading the recording (known-bad stretches in excluded-periods.json are already left out)...');
const { secs, settled, usRt } = await loadRecording({ onProgress: (m) => log('  ' + m) });
if (!settled.length) { log('No settled windows recorded yet.'); process.exit(0); }
log(`  ${settled.length} settled windows with a global book`);
const bars = await loadBars(settled);
log(`  ${bars.close.length} one-minute Binance candles, contiguous`);

// ----------------------------------------------------------------------------------------------------------
// One "quote" per (window, timing): what the model thought and what the book showed, before any strategy choice.
// Gathered once, so every fee / margin / slippage combination below is scored over exactly the same moments.
// ----------------------------------------------------------------------------------------------------------
const quotes = new Map(TIMINGS.map((t) => [t, []]));
const midAtOpen = new Map(); // w -> { mid, p } for question 2
const splitAt = settled[Math.floor(settled.length / 2)][0];
let noProbability = 0;
for (const [w, rec] of settled) {
  const pOpen = atOpenProbability(bars, model, w);
  if (pOpen === null) { noProbability++; continue; }
  for (const lat of TIMINGS) {
    const p = lat < 0 ? preOpenProbability(bars, secs, model, w, lat) : pOpen;
    if (p === null) continue;
    // A decision at `lat` reaches the book LAND seconds later; at or after the open the decision is the open one.
    const at = (w + lat + (lat < 0 ? LAND : 0)) * 1000;
    const b = bookAt(rec, at);
    if (!b.U || !b.D) continue;
    quotes.get(lat).push({ w, day: day(w), half: w < splitAt ? 0 : 1, p, up: rec.up,
      askUp: b.U[3], askDown: b.D[3], sizeUp: b.U[5], sizeDown: b.D[5] });
  }
  const o = bookAt(rec, w * 1000);
  if (o.U && o.U[2] > 0 && o.U[3] < 1) midAtOpen.set(w, { mid: (o.U[2] + o.U[3]) / 2, p: pOpen, rec });
}

// ----------------------------------------------------------------------------------------------------------
// Scoring one configuration over a set of quotes.
// ----------------------------------------------------------------------------------------------------------
function evaluate(qs, { rate, margin, shares = SHARES, slip = 0 }) {
  const bets = [];
  let noLiquidity = 0;
  for (const q of qs) {
    const askUp = q.askUp + slip, askDown = q.askDown + slip;
    const evUp = askUp < 1 ? q.p - askUp - takerFee(askUp, rate) : -1;
    const evDown = askDown < 1 ? 1 - q.p - askDown - takerFee(askDown, rate) : -1;
    const up = evUp >= evDown, ev = Math.max(evUp, evDown);
    if (ev < margin) continue;
    if ((up ? q.sizeUp : q.sizeDown) < shares) { noLiquidity++; continue; }
    const ask = up ? askUp : askDown;
    const cost = ask + takerFee(ask, rate);
    bets.push({ day: q.day, half: q.half, pnl: (up === q.up ? 1 : 0) - cost, cost });
  }
  return { priced: qs.length, noLiquidity, bets };
}

// Day-block bootstrap: whole UTC days are resampled with replacement, because bets inside one day share the
// day's market conditions and are nothing like independent draws. Resampling single bets would give a range
// several times too narrow and make noise look like an edge.
function bootstrapCI(bets, resamples = BOOT) {
  if (bets.length < 2) return [null, null];
  const byDay = new Map();
  for (const b of bets) { if (!byDay.has(b.day)) byDay.set(b.day, []); byDay.get(b.day).push(b.pnl); }
  const days = [...byDay.values()];
  if (days.length < 2) return [null, null];
  const means = [];
  for (let i = 0; i < resamples; i++) {
    let sum = 0, n = 0;
    for (let d = 0; d < days.length; d++) { const pick = days[(Math.random() * days.length) | 0]; for (const x of pick) { sum += x; n++; } }
    if (n) means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  return [means[Math.floor(0.025 * means.length)], means[Math.floor(0.975 * means.length)]];
}

function summarize(res) {
  const { bets } = res;
  const pnls = bets.map((b) => b.pnl);
  const wins = pnls.filter((x) => x > 0), losses = pnls.filter((x) => x <= 0);
  const grossWin = wins.reduce((a, b) => a + b, 0), grossLoss = -losses.reduce((a, b) => a + b, 0);
  const [lo, hi] = bootstrapCI(bets);
  const h0 = bets.filter((b) => b.half === 0).map((b) => b.pnl), h1 = bets.filter((b) => b.half === 1).map((b) => b.pnl);
  return {
    n: bets.length,
    winRate: bets.length ? wins.length / bets.length : null,
    avgCost: bets.length ? mean(bets.map((b) => b.cost)) : null,
    perShare: mean(pnls),
    roi: bets.length ? pnls.reduce((a, b) => a + b, 0) / bets.reduce((a, b) => a + b.cost, 0) : null,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? Infinity : null),
    lo, hi,
    firstHalf: mean(h0), secondHalf: mean(h1), nFirst: h0.length, nSecond: h1.length,
    noLiquidity: res.noLiquidity, priced: res.priced,
    days: new Set(bets.map((b) => b.day)).size,
  };
}

// ----------------------------------------------------------------------------------------------------------
// Question 1: does a pre-open decision beat the asks actually on the book?
// ----------------------------------------------------------------------------------------------------------
log(`\n${'='.repeat(108)}\nQUESTION 1  Does deciding early beat the asks actually on the book?`);
log(`${'='.repeat(108)}`);
log(`Global Polymarket book, ${SHARES} shares a bet, order lands ${LAND} s after the decision.`);
log('Negative timings decide before the open from the seconds seen so far; 0.25 s and up decide at the open.');
log('The range is a 95% day-block bootstrap on profit per share: if it spans 0, the edge is not distinguishable');
log('from noise. "skipped" is quotes dropped because fewer than ' + SHARES + ' shares were on offer.\n');

const q1 = [];
for (const fee of FEES) {
  log(`-- fee ${fee.tag} (${fee.note}) --`);
  log('timing  margin  priced  bets  days  win%   avgCost  profit/share   95% range          PF    1st half  2nd half  skipped');
  for (const lat of TIMINGS) {
    for (const margin of MARGINS) {
      const s = summarize(evaluate(quotes.get(lat), { rate: fee.rate, margin }));
      if (!s.n) continue;
      q1.push({ lat, margin, rate: fee.rate, feeTag: fee.tag, ...s });
      const range = s.lo === null ? '      --        ' : `${f4(s.lo)} to ${f4(s.hi)}`;
      const pf = s.profitFactor === null ? ' -- ' : (s.profitFactor === Infinity ? ' inf' : s.profitFactor.toFixed(2));
      log(`${String(lat).padStart(5)}s  ${margin.toFixed(2)}   ${String(s.priced).padStart(5)}  ${String(s.n).padStart(4)}  ${String(s.days).padStart(4)}  ${(100 * s.winRate).toFixed(1).padStart(5)}  ${s.avgCost.toFixed(3)}    ${f4(s.perShare)}   ${range}  ${pf}   ${f4(s.firstHalf)}  ${f4(s.secondHalf)}  ${String(s.noLiquidity).padStart(5)}`);
    }
  }
  log('');
}

// ----------------------------------------------------------------------------------------------------------
// Question 2: how fast does the book reprice after the open?
// ----------------------------------------------------------------------------------------------------------
log(`${'='.repeat(108)}\nQUESTION 2  How fast does the book reprice after the open?\n${'='.repeat(108)}`);
log('For each window: the model has a probability at the open, and the Up mid-price starts somewhere else.');
log('This is the time until the mid has closed half that distance. Only windows where the two differed by more');
log('than 2 cents at the open are counted - below that there is nothing to close.\n');
const repriceTimes = [];
let neverRepriced = 0;
for (const [w, { mid, p, rec }] of midAtOpen) {
  const dist = p - mid;
  if (Math.abs(dist) <= 0.02) continue;
  const target = mid + dist / 2;
  let found = null;
  for (const row of rec.book) {
    if (row[1] !== 'U') continue;
    const t = (row[0] - w * 1000) / 1000;
    if (t < 0) continue;
    if (t > 900) break;
    if (row[2] <= 0 || row[3] >= 1) continue;
    const m = (row[2] + row[3]) / 2;
    if (dist > 0 ? m >= target : m <= target) { found = t; break; }
  }
  if (found === null) neverRepriced++; else repriceTimes.push(found);
}
repriceTimes.sort((a, b) => a - b);
const q = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(p * arr.length))] : null);
if (repriceTimes.length) {
  log(`${repriceTimes.length} windows moved halfway; ${neverRepriced} never did within the window.`);
  log(`Seconds to halfway:  p10 ${q(repriceTimes, 0.10).toFixed(1)}   p25 ${q(repriceTimes, 0.25).toFixed(1)}   median ${q(repriceTimes, 0.50).toFixed(1)}   p75 ${q(repriceTimes, 0.75).toFixed(1)}   p90 ${q(repriceTimes, 0.90).toFixed(1)}`);
  log(`Share repriced within 1 s: ${(100 * repriceTimes.filter((t) => t <= 1).length / repriceTimes.length).toFixed(1)}%   within 5 s: ${(100 * repriceTimes.filter((t) => t <= 5).length / repriceTimes.length).toFixed(1)}%   within 20 s: ${(100 * repriceTimes.filter((t) => t <= 20).length / repriceTimes.length).toFixed(1)}%`);
} else {
  log('No window had the model and the mid more than 2 cents apart at the open.');
}
log('\nGlobal book only. The US book was never recorded live (step 1b), so global-vs-US is still open - and it is');
log('the comparison that would say whether the US venue is the slower one worth targeting.');

// ----------------------------------------------------------------------------------------------------------
// Question 3: what latency can this Mac actually achieve?
// ----------------------------------------------------------------------------------------------------------
log(`\n${'='.repeat(108)}\nQUESTION 3  What latency can this Mac actually achieve?\n${'='.repeat(108)}`);
if (usRt.length) {
  const p50s = usRt.map((r) => r.p50).filter((x) => x != null).sort((a, b) => a - b);
  const p95s = usRt.map((r) => r.p95).filter((x) => x != null).sort((a, b) => a - b);
  const maxs = usRt.map((r) => r.max).filter((x) => x != null).sort((a, b) => a - b);
  log(`US gateway book request, over ${usRt.length} recorded windows (each window reports its own percentiles):`);
  log(`  per-window p50:  median ${q(p50s, 0.5)} ms,  p90 across windows ${q(p50s, 0.9)} ms`);
  log(`  per-window p95:  median ${q(p95s, 0.5)} ms,  p90 across windows ${q(p95s, 0.9)} ms`);
  log(`  per-window max:  median ${q(maxs, 0.5)} ms,  worst ${maxs.at(-1)} ms`);
  log(`  A round trip of ${q(p95s, 0.5)} ms is the p95 to plan on, so --land ${(q(p95s, 0.5) / 1000).toFixed(2)} is the honest setting for a market order.`);
} else {
  log('No urt records in the recording.');
}
log('\nBinance WebSocket delay is a live measurement, not a recorded one: run `node src/measure_latency.mjs`.');
log('Order placement latency needs a Polymarket US API key, which was never set up (step 1b), so it is untested.');

// ----------------------------------------------------------------------------------------------------------
// Question 4: is there enough size on offer?
// ----------------------------------------------------------------------------------------------------------
log(`\n${'='.repeat(108)}\nQUESTION 4  Is there enough size on offer?\n${'='.repeat(108)}`);
log('Shares resting at the best ask on the side the model would buy, at each timing. A $25 bet at 48 cents is');
log('about 52 shares, a $10 bet about 21, a $5 bet about 10.\n');
log('timing  quotes  median shares  p25   p10    enough for $5   $10    $25');
for (const lat of TIMINGS) {
  const sizes = [];
  for (const qq of quotes.get(lat)) {
    const evUp = qq.askUp < 1 ? qq.p - qq.askUp - takerFee(qq.askUp, 0.05) : -1;
    const evDown = qq.askDown < 1 ? 1 - qq.p - qq.askDown - takerFee(qq.askDown, 0.05) : -1;
    const up = evUp >= evDown;
    const ask = up ? qq.askUp : qq.askDown, size = up ? qq.sizeUp : qq.sizeDown;
    if (ask > 0 && ask < 1) sizes.push({ size, ask });
  }
  if (!sizes.length) continue;
  const sorted = sizes.map((x) => x.size).sort((a, b) => a - b);
  const enough = (dollars) => (100 * sizes.filter((x) => x.size >= dollars / x.ask).length / sizes.length).toFixed(0) + '%';
  log(`${String(lat).padStart(5)}s  ${String(sizes.length).padStart(6)}  ${String(q(sorted, 0.5)).padStart(13)}  ${String(q(sorted, 0.25)).padStart(5)} ${String(q(sorted, 0.10)).padStart(5)}    ${enough(5).padStart(11)}  ${enough(10).padStart(5)}  ${enough(25).padStart(5)}`);
}

// ----------------------------------------------------------------------------------------------------------
// Question 5 + the decision gate.
// ----------------------------------------------------------------------------------------------------------
log(`\n${'='.repeat(108)}\nTHE DECISION GATE\n${'='.repeat(108)}`);
log('Every requirement has to hold, for ONE timing fixed in advance:');
log('  at least 1,000 bets | bootstrap lower bound above 0 | still profitable at full API fees (0.0695) and with');
log('  +1 cent slippage | profitable in both halves | profit factor above 1.25\n');

const candidates = [];
for (const lat of TIMINGS) {
  for (const margin of MARGINS) {
    const base = summarize(evaluate(quotes.get(lat), { rate: 0.05, margin }));
    if (!base.n) continue;
    const full = summarize(evaluate(quotes.get(lat), { rate: 0.0695, margin }));
    const slipped = summarize(evaluate(quotes.get(lat), { rate: 0.0695, margin, slip: 0.01 }));
    const checks = {
      'bets >= 1000': base.n >= 1000,
      'bootstrap low > 0': base.lo !== null && base.lo > 0,
      'full fees profitable': full.perShare !== null && full.perShare > 0,
      'full fees + 1c slippage': slipped.perShare !== null && slipped.perShare > 0,
      'both halves profitable': base.firstHalf > 0 && base.secondHalf > 0,
      'profit factor > 1.25': base.profitFactor !== null && base.profitFactor > 1.25,
    };
    candidates.push({ lat, margin, base, full, slipped, checks, passed: Object.values(checks).filter(Boolean).length });
  }
}
candidates.sort((a, b) => b.passed - a.passed || (b.base.perShare ?? -9) - (a.base.perShare ?? -9));
log('The six best-performing timings against the gate (of ' + candidates.length + ' timing x margin combinations):');
log('timing  margin  bets   per-share  boot-low   PF     halves          full fees  +1c slip   checks passed');
for (const c of candidates.slice(0, 6)) {
  const pf = c.base.profitFactor === null ? ' -- ' : (c.base.profitFactor === Infinity ? ' inf' : c.base.profitFactor.toFixed(2));
  log(`${String(c.lat).padStart(5)}s  ${c.margin.toFixed(2)}   ${String(c.base.n).padStart(4)}   ${f4(c.base.perShare)}  ${f4(c.base.lo)}  ${pf}   ${f4(c.base.firstHalf)}/${f4(c.base.secondHalf)}  ${f4(c.full.perShare)}  ${f4(c.slipped.perShare)}   ${c.passed}/6`);
}
const winner = candidates.find((c) => c.passed === 6);
log('');
if (winner) {
  log(`PASSES: ${winner.lat}s at margin ${winner.margin}. Every requirement holds. Phase 3 (paper trading) is open.`);
  for (const [k, v] of Object.entries(winner.checks)) log(`  ${v ? 'pass' : 'FAIL'}  ${k}`);
} else {
  const best = candidates[0];
  log(`FAILS: no timing meets all six. The closest is ${best.lat}s at margin ${best.margin}, meeting ${best.passed} of 6:`);
  for (const [k, v] of Object.entries(best.checks)) log(`  ${v ? 'pass' : 'FAIL'}  ${k}`);
  log('');
  log('Per NEXT_STEPS, that verdict is "stop here": this market is efficient for a retail participant, and the');
  log('web tool stays an informational predictor. Phase 3 is not opened on a near miss.');
}
log(`\n(${noProbability} settled windows had no model probability at the open and were skipped.)`);
