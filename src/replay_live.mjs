// Replays the second-by-second recordings from record_live.mjs: for every recorded window, the live
// model (web/model.json) makes its call at the open, and an order is assumed to reach Polymarket
// LATENCY seconds later, buying whichever side has the better expected value at the ask actually on
// the book at that moment (only if enough shares were offered). Reports profit by latency.
// Usage: node src/replay_live.mjs [feeRate=0.05] [margin=0.02] [shares=10]
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './data.mjs';
import { windowFeatures, predictUp, takerFee } from '../web/core.js';

const RATE = Number(process.argv[2] ?? 0.05), MARGIN = Number(process.argv[3] ?? 0.02), SHARES = Number(process.argv[4] ?? 10);
const LATENCIES = [0.25, 0.5, 1, 2, 3, 5, 10, 20, 30];
const model = JSON.parse(readFileSync(join(ROOT, 'web', 'model.json'), 'utf8'));
const dir = join(ROOT, 'data', 'live');

const wins = new Map(); // w → { book: [[t, side, bid, ask, bidSize, askSize]], up }
const secs = new Map(); // unix second → Binance per-second bar
for (const f of readdirSync(dir).filter((x) => x.endsWith('.jsonl')).sort()) {
  for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
    if (!line) continue;
    const r = JSON.parse(line);
    if (r.k === 'bn') { secs.set(r.s, r); continue; }
    if (r.k !== 'pb' && r.k !== 'out' && r.k !== 'win') continue;
    if (!wins.has(r.w)) wins.set(r.w, { book: [], up: null });
    const w = wins.get(r.w);
    if (r.k === 'pb') w.book.push([r.t, r.o, r.b, r.a, r.bs, r.as]);
    if (r.k === 'out') w.up = r.up;
  }
}
// Fill in outcomes the recorder didn't catch (it gives up after an hour, or was stopped).
for (const [w, rec] of wins) {
  if (rec.up !== null || w + 900 > Date.now() / 1000 - 120) continue;
  const m = (await (await fetch(`https://gamma-api.polymarket.com/events?slug=btc-updown-15m-${w}`)).json())?.[0]?.markets?.[0];
  if (m?.closed) { const o = JSON.parse(m.outcomes), p = JSON.parse(m.outcomePrices).map(Number); rec.up = o[p.indexOf(1)] === 'Up'; }
}
const settled = [...wins.entries()].filter(([, w]) => w.up !== null && w.book.length).sort((a, b) => a[0] - b[0]);
if (!settled.length) { console.log('No settled windows recorded yet. Leave record_live.mjs running.'); process.exit(0); }

// One block of 1-minute candles covering every recorded window plus a day of history.
const firstMin = settled[0][0] / 60 - 1500, lastMin = settled.at(-1)[0] / 60;
const rows = [];
for (let start = firstMin; start <= lastMin; start += 1000) {
  const res = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=1000&startTime=${start * 60000}`);
  rows.push(...(await res.json()));
}
const bars = { first: Math.floor(rows[0][0] / 60000), open: [], high: [], low: [], close: [], volume: [], takerBuy: [], trades: [] };
for (const r of rows) { bars.open.push(+r[1]); bars.high.push(+r[2]); bars.low.push(+r[3]); bars.close.push(+r[4]); bars.volume.push(+r[5]); bars.trades.push(+r[8]); bars.takerBuy.push(+r[9]); }

// Before the open, the last minute's candle is still forming: rebuild it from the recorded seconds
// [T-60, T+offset) so the model sees exactly what a bot would see at that moment.
const PRE_OPEN = [-10, -5, -2], ORDER_DELAY = 0.5;
function preOpenProbability(w, offset) {
  const t = w / 60 - bars.first, i = t - 1;
  const part = [];
  for (let s = w - 60; s < w + offset; s++) if (secs.get(s)?.c) part.push(secs.get(s));
  if (part.length < 40) return null; // too many missing seconds
  const saved = ['open', 'high', 'low', 'close', 'volume', 'takerBuy', 'trades'].map((k) => bars[k][i]);
  const trades = part.filter((s) => s.n);
  bars.open[i] = (trades[0] ?? part[0]).o ?? part[0].c;
  bars.high[i] = Math.max(...trades.map((s) => s.h));
  bars.low[i] = Math.min(...trades.map((s) => s.l));
  bars.close[i] = part.at(-1).c;
  bars.volume[i] = part.reduce((a, s) => a + s.bv + s.sv, 0);
  bars.takerBuy[i] = part.reduce((a, s) => a + s.bv, 0);
  bars.trades[i] = part.reduce((a, s) => a + s.n, 0);
  const f = windowFeatures(bars, t, w / 60);
  ['open', 'high', 'low', 'close', 'volume', 'takerBuy', 'trades'].forEach((k, j) => { bars[k][i] = saved[j]; });
  return f ? predictUp(model, f) : null;
}

const stats = new Map([...PRE_OPEN, ...LATENCIES].map((l) => [l, { bets: 0, wins: 0, cost: 0, pnl: 0, noLiquidity: 0, priced: 0 }]));
for (const [w, rec] of settled) {
  const W = w / 60, t = W - bars.first;
  const f = windowFeatures(bars, t, W);
  if (!f) continue;
  const pOpen = predictUp(model, f);
  for (const lat of [...PRE_OPEN, ...LATENCIES]) {
    const p = lat < 0 ? preOpenProbability(w, lat) : pOpen;
    if (p === null) continue;
    const at = (w + lat + (lat < 0 ? ORDER_DELAY : 0)) * 1000;
    const state = { U: null, D: null };
    for (const row of rec.book) { if (row[0] > at) break; state[row[1]] = row; }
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
