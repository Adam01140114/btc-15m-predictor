// A strategy built on how the market actually settles, rather than on a trained direction model.
//
// Each 15-minute window pays Up if its closing reference >= its opening reference, and each reference is the
// average of the 60 per-second prices in the minute before that boundary. So once a window is open its opening
// reference is a FIXED, KNOWN number, and the only unknown left is where the average of seconds 840-900 lands.
// That is an ordinary probability question about a price path, not something a classifier has to learn, and it
// gets sharper every second the window runs. Phase 2 never asked it: replay_live.mjs only ever decided in a
// 40-second band around the open, which is the one moment when nothing of the window is known yet.
//
//   node src/settlement_strategy.mjs                  the sweep and the gate
//   node src/settlement_strategy.mjs --shares 10      shares per bet
//   node src/settlement_strategy.mjs --boot 2000      bootstrap resamples
//
// Honesty notes, because this strategy is easy to fool yourself with:
//   - Volatility comes from the hour BEFORE the window opens. Using volatility measured inside the window would
//     leak the answer: a window that moved a lot is more likely to have moved away from its opening reference.
//   - The opening reference uses only seconds before the window, the closing one only seconds inside it.
//   - Binance per-second prices stand in for the settlement index; they reproduce the official outcome 99.2% of
//     the time, so roughly 1 window in 125 is mislabelled here however good the arithmetic is.
//   - Prices are the GLOBAL book. The US book was never recorded live (NEXT_STEPS step 1b).
import { takerFee } from '../web/core.js';
import { loadRecording } from './live_replay_core.mjs';

const arg = (name, dflt) => { const i = process.argv.indexOf('--' + name); return i > 0 ? Number(process.argv[i + 1]) : dflt; };
const SHARES = arg('shares', 10), BOOT = arg('boot', 2000);
const TIMES = [60, 120, 180, 240, 300, 360, 480, 600, 720, 810, 870];
const MARGINS = [0.02, 0.04, 0.06];
const FEES = [{ tag: 'global 0.05', rate: 0.05 }, { tag: 'US full 0.0695', rate: 0.0695 }];

const log = (...a) => console.log(...a);
const f4 = (x) => (x === null || x === undefined || Number.isNaN(x) ? '   --   ' : (x >= 0 ? '+' : '') + x.toFixed(4));
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const quant = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
// Normal CDF, Abramowitz and Stegun 26.2.17.
const NORM = (z) => { const t = 1 / (1 + 0.2316419 * Math.abs(z)), d = 0.3989423 * Math.exp(-z * z / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; };

log('Reading the recording...');
const { secs, settled } = await loadRecording();
// One price per second: the last trade, or the resting bid when the second held no trade (about a fifth do not).
const px = new Map();
for (const [s, b] of secs) { const p = b.c ?? b.bid ?? null; if (p) px.set(s, p); }
log(`  ${settled.length} settled windows, ${px.size} priced seconds`);

const span = (from, to) => { let n = 0, s = 0; for (let t = from; t < to; t++) { const p = px.get(t); if (p) { s += p; n++; } } return { sum: s, n, mean: n ? s / n : null }; };

// ------------------------------------------------------------------------------------------------------
// Per window: the fixed opening reference, the pre-window volatility, and the true closing reference.
// ------------------------------------------------------------------------------------------------------
const windows = [];
let skippedOpen = 0, skippedVol = 0, skippedClose = 0, mislabelled = 0;
for (const [w, rec] of settled) {
  const open = span(w - 60, w);
  if (open.n < 45) { skippedOpen++; continue; }
  let prev = null, ss = 0, nn = 0;
  for (let t = w - 3600; t < w; t++) { const p = px.get(t); if (!p) continue; if (prev) { const lr = Math.log(p / prev); ss += lr * lr; nn++; } prev = p; }
  if (nn < 1500) { skippedVol++; continue; }
  const close = span(w + 840, w + 900);
  if (close.n < 45) { skippedClose++; continue; }
  if ((close.mean >= open.mean) !== rec.up) mislabelled++;
  windows.push({ w, rec, up: rec.up, openRef: open.mean, sig: Math.sqrt(ss / nn), day: new Date(w * 1000).toISOString().slice(0, 10) });
}
windows.sort((a, b) => a.w - b.w);
log(`  ${windows.length} usable (skipped: ${skippedOpen} no opening minute, ${skippedVol} too few prior seconds, ${skippedClose} no closing minute)`);
log(`  Binance references disagree with the official outcome in ${mislabelled} of them (${(100 * mislabelled / windows.length).toFixed(1)}%) - an error floor nothing here can beat\n`);
const splitAt = windows[Math.floor(windows.length / 2)].w;

// Probability the closing reference lands at or above the opening one, given only what is known at w+x.
function probUp(win, x) {
  const now = px.get(win.w + x);
  if (!now) return null;
  const seen = x > 840 ? span(win.w + 840, win.w + x) : { sum: 0, n: 0 };
  const left = 60 - seen.n;            // closing seconds still unknown
  if (left <= 0) return seen.sum / seen.n >= win.openRef ? 1 : 0;
  // The rest of the closing minute has to average at least this much for Up to pay.
  const need = (60 * win.openRef - seen.sum) / left;
  // Spread of that average: the path runs from now until the close, and an average over a stretch of length T
  // of a driftless path has standard deviation sigma*sqrt(T/3), not sigma*sqrt(T).
  const toClose = Math.max(0, 840 - x);           // seconds until the closing minute starts
  const over = Math.max(1, left);                 // length of the stretch being averaged
  const sd = now * win.sig * Math.sqrt(toClose + over / 3);
  return 1 - NORM((need - now) / (sd || 1e-9));
}

// ------------------------------------------------------------------------------------------------------
// Scoring.
// ------------------------------------------------------------------------------------------------------
function bootstrapCI(bets, resamples = BOOT) {
  if (bets.length < 2) return [null, null];
  const byDay = new Map();
  for (const b of bets) { if (!byDay.has(b.day)) byDay.set(b.day, []); byDay.get(b.day).push(b.pnl); }
  const days = [...byDay.values()];
  if (days.length < 2) return [null, null];
  const means = [];
  for (let i = 0; i < resamples; i++) {
    let sum = 0, n = 0;
    for (let d = 0; d < days.length; d++) { const pick = days[(Math.random() * days.length) | 0]; for (const v of pick) { sum += v; n++; } }
    if (n) means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  return [means[Math.floor(0.025 * means.length)], means[Math.floor(0.975 * means.length)]];
}

function run(x, { rate, margin, slip = 0, shares = SHARES }) {
  const bets = []; let quoted = 0, noOffer = 0, dirOk = 0, seen = 0;
  for (const win of windows) {
    const p = probUp(win, x);
    if (p === null) continue;
    seen++;
    if ((p >= 0.5) === win.up) dirOk++;
    const at = (win.w + x) * 1000;
    const st = { U: null, D: null };
    for (const row of win.rec.book) { if (row[0] > at) break; st[row[1]] = row; }
    if (!st.U || !st.D) continue;
    quoted++;
    const up = p >= 0.5, side = up ? st.U : st.D;
    const ask = side[3] + slip, size = side[5];
    if (!(ask > 0 && ask < 1) || size <= 0) { noOffer++; continue; }
    const pWin = up ? p : 1 - p;
    const cost = ask + takerFee(ask, rate);
    if (pWin - cost < margin) continue;
    if (size < shares) continue;
    const won = up === win.up;
    bets.push({ day: win.day, half: win.w < splitAt ? 0 : 1, pnl: (won ? 1 : 0) - cost, cost, won });
  }
  const pnls = bets.map((b) => b.pnl);
  const gw = pnls.filter((v) => v > 0).reduce((a, b) => a + b, 0), gl = -pnls.filter((v) => v <= 0).reduce((a, b) => a + b, 0);
  const [lo, hi] = bootstrapCI(bets);
  return { x, seen, quoted, noOffer, dirOk: seen ? dirOk / seen : null, n: bets.length,
    winRate: bets.length ? bets.filter((b) => b.won).length / bets.length : null,
    perShare: mean(pnls), avgCost: mean(bets.map((b) => b.cost)),
    profitFactor: gl > 0 ? gw / gl : (gw > 0 ? Infinity : null), lo, hi,
    firstHalf: mean(bets.filter((b) => b.half === 0).map((b) => b.pnl)),
    secondHalf: mean(bets.filter((b) => b.half === 1).map((b) => b.pnl)),
    days: new Set(bets.map((b) => b.day)).size };
}

// ------------------------------------------------------------------------------------------------------
log('='.repeat(116));
log('HOW GOOD IS THE PROBABILITY ITSELF, before any trading');
log('='.repeat(116));
log('Direction accuracy uses only what is known at that second. "no offer" counts windows where the side the');
log('probability favoured had nothing resting on the book - you cannot buy what nobody is selling.\n');
log('   t   windows  direction right  quoted  no offer  share with no offer');
for (const x of TIMES) {
  const r = run(x, { rate: 0.05, margin: 99 }); // margin 99 places no bets: this row is about accuracy only
  log(`${String(x).padStart(4)}  ${String(r.seen).padStart(7)}  ${(100 * r.dirOk).toFixed(1).padStart(14)}%  ${String(r.quoted).padStart(6)}  ${String(r.noOffer).padStart(8)}  ${(100 * r.noOffer / (r.quoted || 1)).toFixed(1).padStart(18)}%`);
}

log(`\n${'='.repeat(116)}`);
log('TRADING IT, against the Phase 2 decision gate');
log('='.repeat(116));
log(`${SHARES} shares a bet. The range is a 95% day-block bootstrap on profit per share.\n`);
const all = [];
for (const fee of FEES) {
  log(`-- fee ${fee.tag} --`);
  log('   t  margin  bets  days  win%   avgCost  profit/share   95% range           PF     1st half  2nd half');
  for (const x of TIMES) {
    for (const margin of MARGINS) {
      const r = run(x, { rate: fee.rate, margin });
      if (!r.n) continue;
      if (fee.rate === 0.05) all.push({ ...r, margin });
      const pf = r.profitFactor === null ? ' --' : (r.profitFactor === Infinity ? 'inf' : r.profitFactor.toFixed(2));
      log(`${String(x).padStart(4)}  ${margin.toFixed(2)}  ${String(r.n).padStart(5)}  ${String(r.days).padStart(4)}  ${(100 * r.winRate).toFixed(1).padStart(5)}  ${r.avgCost.toFixed(3)}    ${f4(r.perShare)}   ${f4(r.lo)} to ${f4(r.hi)}  ${pf.padStart(4)}   ${f4(r.firstHalf)}  ${f4(r.secondHalf)}`);
    }
  }
  log('');
}

log('='.repeat(116));
log('THE GATE');
log('='.repeat(116));
const graded = [];
for (const c of all) {
  const full = run(c.x, { rate: 0.0695, margin: c.margin });
  const slipped = run(c.x, { rate: 0.0695, margin: c.margin, slip: 0.01 });
  const checks = {
    'bets >= 1000': c.n >= 1000,
    'bootstrap low > 0': c.lo !== null && c.lo > 0,
    'full fees profitable': full.perShare > 0,
    'full fees + 1c slippage': slipped.perShare > 0,
    'both halves profitable': c.firstHalf > 0 && c.secondHalf > 0,
    'profit factor > 1.25': c.profitFactor !== null && c.profitFactor > 1.25,
  };
  graded.push({ c, full, slipped, checks, passed: Object.values(checks).filter(Boolean).length });
}
graded.sort((a, b) => b.passed - a.passed || (b.c.perShare ?? -9) - (a.c.perShare ?? -9));
log('Best cells of ' + graded.length + ' tested:');
log('   t  margin  bets  per-share  boot-low   PF    halves            full fees  +1c slip  passed');
for (const g of graded.slice(0, 8)) {
  const pf = g.c.profitFactor === Infinity ? 'inf' : (g.c.profitFactor ?? 0).toFixed(2);
  log(`${String(g.c.x).padStart(4)}  ${g.c.margin.toFixed(2)}  ${String(g.c.n).padStart(5)}  ${f4(g.c.perShare)}  ${f4(g.c.lo)}  ${pf.padStart(4)}  ${f4(g.c.firstHalf)}/${f4(g.c.secondHalf)}  ${f4(g.full.perShare)}  ${f4(g.slipped.perShare)}  ${g.passed}/6`);
}
const win = graded.find((g) => g.passed === 6);
log('');
if (win) {
  log(`PASSES: decide at w+${win.c.x}s, margin ${win.c.margin}. ${win.c.n} bets, ${f4(win.c.perShare)} per share, bootstrap ${f4(win.c.lo)} to ${f4(win.c.hi)}.`);
  for (const [k, v] of Object.entries(win.checks)) log(`  ${v ? 'pass' : 'FAIL'}  ${k}`);
} else {
  const b = graded[0];
  log(`FAILS: no cell meets all six. Closest is w+${b.c.x}s margin ${b.c.margin}, ${b.passed} of 6:`);
  for (const [k, v] of Object.entries(b.checks)) log(`  ${v ? 'pass' : 'FAIL'}  ${k}`);
}

// ------------------------------------------------------------------------------------------------------
// The two tests that decide whether any of the above is real. Run them before believing a single row.
// ------------------------------------------------------------------------------------------------------
log(`\n${'='.repeat(116)}`);
log('TEST 1  Is the probability better than the price it is betting against?');
log('='.repeat(116));
log('A strategy can only beat a price if it knows better than that price. This buckets both the model and the');
log("book's own mid into bands and compares each with what actually happened. If the book's number is closer to");
log('reality, no amount of backtesting can be believed: the apparent edge has to be selection.\n');
for (const x of [120, 240, 360, 600]) {
  const bands = new Map();
  for (const win of windows) {
    const p = probUp(win, x); if (p === null) continue;
    const bin = Math.min(9, Math.floor(p * 10));
    if (!bands.has(bin)) bands.set(bin, { n: 0, sumP: 0, ups: 0, sumMid: 0, nMid: 0 });
    const b = bands.get(bin);
    b.n++; b.sumP += p; b.ups += win.up ? 1 : 0;
    const at = (win.w + x) * 1000; let U = null;
    for (const row of win.rec.book) { if (row[0] > at) break; if (row[1] === 'U') U = row; }
    if (U && U[2] > 0 && U[3] < 1) { b.sumMid += (U[2] + U[3]) / 2; b.nMid++; }
  }
  let mAbs = 0, bAbs = 0, tot = 0;
  for (const [, b] of bands) {
    if (b.n < 15 || !b.nMid) continue;
    const pred = b.sumP / b.n, real = b.ups / b.n, mid = b.sumMid / b.nMid;
    mAbs += Math.abs(pred - real) * b.n; bAbs += Math.abs(mid - real) * b.n; tot += b.n;
  }
  if (tot) {
    const m = mAbs / tot, bk = bAbs / tot;
    log(`  w+${String(x).padStart(3)}s  mean |error| over ${tot} windows:  model ${m.toFixed(4)}   book ${bk.toFixed(4)}   ` +
        `-> ${m <= bk ? 'the model is at least as good' : 'THE BOOK IS BETTER CALIBRATED'}`);
  }
}

log(`\n${'='.repeat(116)}`);
log('TEST 2  Does the book show a favourite-longshot bias to harvest, with no model at all?');
log('='.repeat(116));
log('The strategy above buys favourites (average cost around 0.73, winning about 78% of the time), so if the book');
log('simply underprices favourites, the model is beside the point and buying by price alone would work too.\n');
log('   t  ask band   bets   win%   implied by price   profit/share buying it outright');
for (const x of [120, 240, 360, 600]) {
  const bands = new Map();
  for (const win of windows) {
    const at = (win.w + x) * 1000; const st = { U: null, D: null };
    for (const row of win.rec.book) { if (row[0] > at) break; st[row[1]] = row; }
    if (!st.U || !st.D) continue;
    for (const [side, row] of [['U', st.U], ['D', st.D]]) {
      const ask = row[3];
      if (!(ask > 0.5 && ask < 1) || row[5] < SHARES) continue;
      const bin = Math.min(9, Math.floor(ask * 10));
      if (!bands.has(bin)) bands.set(bin, { n: 0, won: 0, cost: 0, pnl: 0, sumAsk: 0 });
      const b = bands.get(bin);
      const won = (side === 'U') === win.up, cost = ask + takerFee(ask, 0.05);
      b.n++; b.won += won ? 1 : 0; b.cost += cost; b.pnl += (won ? 1 : 0) - cost; b.sumAsk += ask;
    }
  }
  for (const bin of [...bands.keys()].sort()) {
    const b = bands.get(bin); if (b.n < 20) continue;
    log(`${String(x).padStart(4)}  ${(bin / 10).toFixed(1)}-${((bin + 1) / 10).toFixed(1)}   ${String(b.n).padStart(5)}  ${(100 * b.won / b.n).toFixed(1).padStart(5)}  ${(100 * b.sumAsk / b.n).toFixed(1).padStart(16)}%   ${f4(b.pnl / b.n)}`);
  }
}
log('\nIf those win rates track the implied percentages, the book is fair and there is nothing to harvest.');
