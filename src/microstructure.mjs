// The market's own plumbing: how wide the spread is, how deep the book is, and how much trades through it.
//
// This is the measurement that explains every negative result in this project, and it is one line long: the
// global book's spread is ONE TICK, at every percentile from p10 to p90. The market is always as tight as the
// rules allow (orderPriceMinTickSize is 0.01), so there is no spread to capture - and the taker fee at mid
// prices is 0.64-1.74 cents, which is WIDER THAN THE WHOLE SPREAD. You pay more to enter than the spread is.
//
// That rules out the last structural play. A maker buying the bid and selling the ask earns at most half a tick
// a side, while competing against the makers whose prices beat every model here on calibration
// (settlement_strategy.mjs, test 1). Being the worst-informed participant in a one-tick market is not a plan.
//
//   node src/microstructure.mjs
import { readLiveRecords } from '/Users/platnm/Documents/btc-15m-predictor/src/live_files.mjs';
import { takerFee } from '/Users/platnm/Documents/btc-15m-predictor/web/core.js';

const spreads = [];           // per top-of-book snapshot on the Up side
const perWindowTrades = new Map();   // w -> {n, shares}
const depth = [];
readLiveRecords((r) => {
  if (r.k === 'pb' && r.o === 'U') {
    const bid = r.b, ask = r.a;
    if (bid > 0 && ask < 1 && ask > bid) { spreads.push({ s: ask - bid, mid: (ask + bid) / 2, bs: r.bs, as: r.as }); depth.push(Math.min(r.bs, r.as)); }
  } else if (r.k === 'pt') {
    if (!perWindowTrades.has(r.w)) perWindowTrades.set(r.w, { n: 0, shares: 0 });
    const t = perWindowTrades.get(r.w); t.n++; t.shares += r.q || 0;
  }
});
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(p * s.length)] : null; };
console.log(`Global book, ${spreads.length} top-of-book snapshots on the Up side\n`);
console.log('Bid-ask spread (cents):');
for (const p of [0.10, 0.25, 0.50, 0.75, 0.90]) console.log(`  p${String(p * 100).padStart(2)}: ${(100 * q(spreads.map(x => x.s), p)).toFixed(2)}c`);
console.log(`\nDepth at the better of the two sides (shares): p25 ${q(depth, 0.25)}  median ${q(depth, 0.5)}  p75 ${q(depth, 0.75)}`);

// A maker posting at the touch earns half the spread per round trip, if filled on both sides.
// Compare that with what a taker pays at the same price.
console.log('\nHalf-spread a maker could earn vs the taker fee at the same price:');
console.log('  mid price   half-spread   taker fee (0.05)   taker fee (0.0695)   maker edge over taker');
for (const [lo, hi] of [[0.2, 0.3], [0.3, 0.4], [0.4, 0.6], [0.6, 0.7], [0.7, 0.8], [0.8, 0.9]]) {
  const band = spreads.filter(x => x.mid >= lo && x.mid < hi);
  if (band.length < 50) continue;
  const hs = q(band.map(x => x.s), 0.5) / 2, m = (lo + hi) / 2;
  console.log(`  ${lo.toFixed(1)}-${hi.toFixed(1)}      ${(100 * hs).toFixed(2)}c        ${(100 * takerFee(m, 0.05)).toFixed(2)}c             ${(100 * takerFee(m, 0.0695)).toFixed(2)}c              ${(100 * (hs - takerFee(m, 0.05))).toFixed(2)}c   (${band.length} snapshots)`);
}
const tn = [...perWindowTrades.values()];
console.log(`\nTrades that actually crossed, per window: median ${q(tn.map(t => t.n), 0.5)} trades, ${q(tn.map(t => t.shares), 0.5)} shares`);
console.log(`  p25 ${q(tn.map(t => t.shares), 0.25)} shares   p75 ${q(tn.map(t => t.shares), 0.75)} shares   (${tn.length} windows)`);
