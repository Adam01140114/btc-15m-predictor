// Records the second-by-second data needed to test the strategy with realistic execution:
// - Polymarket (global) order book for each 15-minute BTC window: best bid/ask and sizes for Up and
//   Down from ~3 minutes before the window opens until it closes, plus every trade.
// - Binance BTCUSDT trades and best bid/ask, aggregated per second.
// - The official outcome of each window once it settles.
// Writes data/live/YYYY-MM-DD.jsonl (UTC day). Runs until stopped; safe to restart.
// Usage: node src/record_live.mjs
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './data.mjs';

const DIR = join(ROOT, 'data', 'live');
mkdirSync(DIR, { recursive: true });
const GAMMA = 'https://gamma-api.polymarket.com/events?slug=btc-updown-15m-';
const PM_WS = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
const BN_WS = 'wss://data-stream.binance.vision/stream?streams=btcusdt@aggTrade/btcusdt@bookTicker';
const PRE_OPEN_SEC = 180, SAMPLE_MS = 250;

const write = (rec) => appendFileSync(join(DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`), JSON.stringify(rec) + '\n');
const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJson(url) {
  for (let i = 1; i <= 4; i++) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(15000) }); if (r.ok) return await r.json(); } catch { /* retry */ }
    await sleep(1000 * i);
  }
  return null;
}

// ---------- Binance: per-second bars of trades + last best bid/ask ----------
let sec = null;
// Writes the current second once it is over (called on the first message of the next second, and
// by a timer so quiet seconds still get written).
function flushSecond() {
  if (!sec || sec.done || sec.s >= Math.floor(Date.now() / 1000)) return;
  sec.done = true;
  if (sec.n || sec.bid) write({ k: 'bn', s: sec.s, o: sec.o, h: sec.n ? sec.h : null, l: sec.n ? sec.l : null, c: sec.c, bv: +sec.bv.toFixed(5), sv: +sec.sv.toFixed(5), n: sec.n, bid: sec.bid, ask: sec.ask, bq: sec.bq, aq: sec.aq });
}
function binance() {
  const ws = new WebSocket(BN_WS);
  ws.onopen = () => log('binance connected');
  ws.onmessage = (m) => {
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
  ws.onclose = () => { log('binance disconnected; reconnecting'); setTimeout(binance, 2000); };
  ws.onerror = () => {};
}

// ---------- Polymarket: one connection per window ----------
function watchWindow(w, tokens) {
  const books = { [tokens.up]: { bids: new Map(), asks: new Map() }, [tokens.down]: { bids: new Map(), asks: new Map() } };
  const side = { [tokens.up]: 'U', [tokens.down]: 'D' };
  const last = {};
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
      if (last[asset] !== key) { last[asset] = key; write({ k: 'pb', w, t: Date.now(), o: side[asset], b: tb[0], bs: tb[1], a: tb[2], as: tb[3] }); }
    }
  }, SAMPLE_MS);
  const endAt = (w + 900 + 30) * 1000;
  setTimeout(() => { clearInterval(timer); ws.close(); settle(w); }, endAt - Date.now());
  ws.onclose = () => { if (Date.now() < endAt - 1000) { log(`polymarket ${w} dropped; reconnecting`); clearInterval(timer); watchWindow(w, tokens); } };
  ws.onerror = () => {};
}

async function settle(w) {
  for (let i = 0; i < 60; i++) { // up to an hour: Polymarket can take a while to mark a window settled
    await sleep(60000);
    const m = (await getJson(GAMMA + w))?.[0]?.markets?.[0];
    if (m?.closed) {
      const outcomes = JSON.parse(m.outcomes), prices = JSON.parse(m.outcomePrices).map(Number);
      write({ k: 'out', w, up: outcomes[prices.indexOf(1)] === 'Up' });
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
    write({ k: 'win', w, up: tok[outcomes.indexOf('Up')], down: tok[outcomes.indexOf('Down')], fee: m.feeSchedule?.rate ?? null });
    watchWindow(w, { up: tok[outcomes.indexOf('Up')], down: tok[outcomes.indexOf('Down')] });
  }
}

binance();
setInterval(flushSecond, 200);
await scheduler();
setInterval(scheduler, 10000);
log(`recording to ${DIR}`);
