// Replays the second-by-second recordings from record_live.mjs: for every recorded window, the live
// model (web/model.json) makes its call at the open, and an order is assumed to reach Polymarket
// LATENCY seconds later, buying whichever side has the better expected value at the ask actually on
// the book at that moment (only if enough shares were offered). Reports profit by latency.
//
// For the full Phase 2 picture - bootstrap ranges, profit factor, both halves, fee sensitivity and the
// decision gate - use phase2.mjs, which answers the same question with the same machinery.
// Usage: node src/replay_live.mjs [feeRate=0.05] [margin=0.02] [shares=10]
import { takerFee } from '../web/core.js';
import { PRE_OPEN, ORDER_DELAY, LATENCIES, loadModel, loadRecording, loadBars, atOpenProbability, preOpenProbability, bookAt } from './live_replay_core.mjs';

const RATE = Number(process.argv[2] ?? 0.05), MARGIN = Number(process.argv[3] ?? 0.02), SHARES = Number(process.argv[4] ?? 10);
const model = loadModel();

const { secs, settled } = await loadRecording();
if (!settled.length) { console.log('No settled windows recorded yet. Leave record_live.mjs running.'); process.exit(0); }
const bars = await loadBars(settled);

const stats = new Map([...PRE_OPEN, ...LATENCIES].map((l) => [l, { bets: 0, wins: 0, cost: 0, pnl: 0, noLiquidity: 0, priced: 0 }]));
for (const [w, rec] of settled) {
  const pOpen = atOpenProbability(bars, model, w);
  if (pOpen === null) continue;
  for (const lat of [...PRE_OPEN, ...LATENCIES]) {
    const p = lat < 0 ? preOpenProbability(bars, secs, model, w, lat) : pOpen;
    if (p === null) continue;
    const at = (w + lat + (lat < 0 ? ORDER_DELAY : 0)) * 1000;
    const state = bookAt(rec, at);
    if (!state.U || !state.D) continue;
    const s = stats.get(lat);
    s.priced++;
    const askUp = state.U[3], askDown = state.D[3];
    const evUp = askUp < 1 ? p - askUp - takerFee(askUp, RATE) : -1;
    const evDown = askDown < 1 ? 1 - p - askDown - takerFee(askDown, RATE) : -1;
    const up = evUp >= evDown, ev = Math.max(evUp, evDown);
    if (ev < MARGIN) continue;
    const row = up ? state.U : state.D;
    if (row[5] < SHARES) { s.noLiquidity++; continue; }
    const cost = row[3] + takerFee(row[3], RATE);
    const r = (up === rec.up ? 1 : 0) - cost;
    s.bets++; s.wins += r > 0; s.cost += cost; s.pnl += r;
  }
}
console.log(`${settled.length} recorded windows (${new Date(settled[0][0] * 1000).toISOString()} → ${new Date(settled.at(-1)[0] * 1000).toISOString()}), fee ${RATE}, margin ${MARGIN}, ${SHARES} shares`);
console.log(`Negative rows decide before the open from the seconds seen so far (order lands ${ORDER_DELAY} s later); positive rows decide at the open and land after that delay.`);
console.log('timing   priced  bets  win%   avgCost  profit/share  ROI   (skipped: too few shares on offer)');
for (const [lat, s] of stats) {
  console.log(`${String(lat).padStart(5)} s  ${String(s.priced).padStart(5)}  ${String(s.bets).padStart(4)}  ${s.bets ? (100 * s.wins / s.bets).toFixed(1).padStart(5) : '   --'}  ${s.bets ? (s.cost / s.bets).toFixed(3) : '  -- '}   ${s.bets ? (s.pnl / s.bets).toFixed(4).padStart(8) : '      --'}   ${s.cost ? (100 * s.pnl / s.cost).toFixed(1).padStart(5) + '%' : '   --'}   (${s.noLiquidity})`);
}
