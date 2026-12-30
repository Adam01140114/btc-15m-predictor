// What the model saw at each recorded window, shared by replay_live.mjs and phase2.mjs so the two cannot drift
// apart. Everything here is read-only over the day files plus Binance 1-minute candles; no strategy decisions.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './data.mjs';
import { readLiveRecords } from './live_files.mjs';
import { windowFeatures, predictUp } from '../web/core.js';

export const PRE_OPEN = [-10, -5, -2], ORDER_DELAY = 0.5;
export const LATENCIES = [0.25, 0.5, 1, 2, 3, 5, 10, 20, 30];

export const loadModel = () => JSON.parse(readFileSync(join(ROOT, 'web', 'model.json'), 'utf8'));

// Every recorded window with its global book and Binance seconds. Known-bad stretches are already gone:
// readLiveRecords drops them (excluded-periods.json), so nothing here can be built from them.
export async function loadRecording({ onProgress = () => {} } = {}) {
  const wins = new Map(); // w → { book: [[t, side, bid, ask, bidSize, askSize]], up }
  const secs = new Map(); // unix second → Binance per-second bar
  const usRt = [];        // per-window US gateway round-trip stats (urt)
  // Day files, plain or gzipped (the recorder compresses finished days).
  readLiveRecords((r) => {
    if (r.k === 'bn') { secs.set(r.s, r); return; }
    if (r.k === 'urt') { if (r.p50 != null) usRt.push(r); return; }
    if (r.k !== 'pb' && r.k !== 'out' && r.k !== 'win') return;
    if (!wins.has(r.w)) wins.set(r.w, { book: [], up: null });
    const w = wins.get(r.w);
    if (r.k === 'pb') w.book.push([r.t, r.o, r.b, r.a, r.bs, r.as]);
    if (r.k === 'out') w.up = r.up;
  });
  onProgress(`read ${wins.size} windows and ${secs.size} Binance seconds`);
  // Fill in outcomes the recorder didn't catch (it gives up after an hour, or was stopped).
  for (const [w, rec] of wins) {
    if (rec.up !== null || w + 900 > Date.now() / 1000 - 120) continue;
    const m = (await (await fetch(`https://gamma-api.polymarket.com/events?slug=btc-updown-15m-${w}`)).json())?.[0]?.markets?.[0];
    if (m?.closed) { const o = JSON.parse(m.outcomes), p = JSON.parse(m.outcomePrices).map(Number); rec.up = o[p.indexOf(1)] === 'Up'; }
  }
  const settled = [...wins.entries()].filter(([, w]) => w.up !== null && w.book.length).sort((a, b) => a[0] - b[0]);
  return { wins, secs, settled, usRt };
}

// One block of 1-minute candles covering every recorded window plus a day of history.
//
// The features index this array as (minute - bars.first), so a single missing candle would silently shift every
// later window onto the wrong minute and quietly invalidate the whole analysis. Binance is asked for contiguous
// 1000-minute blocks; this checks that is what came back rather than assuming it.
export async function loadBars(settled) {
  const firstMin = settled[0][0] / 60 - 1500, lastMin = settled.at(-1)[0] / 60;
  const rows = [];
  for (let start = firstMin; start <= lastMin; start += 1000) {
    const res = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=1000&startTime=${start * 60000}`);
    const block = await res.json();
    if (!Array.isArray(block)) throw new Error(`Binance klines did not return a list: ${JSON.stringify(block).slice(0, 200)}`);
    rows.push(...block);
  }
  const first = Math.floor(rows[0][0] / 60000);
  for (let i = 0; i < rows.length; i++) {
    const minute = Math.floor(rows[i][0] / 60000);
    if (minute !== first + i) throw new Error(`Binance 1-minute candles are not contiguous at index ${i}: expected minute ${first + i} (${new Date((first + i) * 60000).toISOString()}), got ${minute} (${new Date(minute * 60000).toISOString()}). Every window after this point would be read off the wrong minute, so the replay is refusing to run.`);
  }
  const bars = { first, open: [], high: [], low: [], close: [], volume: [], takerBuy: [], trades: [] };
  for (const r of rows) { bars.open.push(+r[1]); bars.high.push(+r[2]); bars.low.push(+r[3]); bars.close.push(+r[4]); bars.volume.push(+r[5]); bars.trades.push(+r[8]); bars.takerBuy.push(+r[9]); }
  return bars;
}

// The model's probability at the open, from the finished candles.
export function atOpenProbability(bars, model, w) {
  const W = w / 60, f = windowFeatures(bars, W - bars.first, W);
  return f ? predictUp(model, f) : null;
}

// Before the open, the last minute's candle is still forming: rebuild it from the recorded seconds
// [T-60, T+offset) so the model sees exactly what a bot would see at that moment.
export function preOpenProbability(bars, secs, model, w, offset) {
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

// The top of book for Up and Down as it stood at `atMs`, or nulls if either side had not been seen yet.
export function bookAt(rec, atMs) {
  const state = { U: null, D: null };
  for (const row of rec.book) { if (row[0] > atMs) break; state[row[1]] = row; }
  return state;
}
