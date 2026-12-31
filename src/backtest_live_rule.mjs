// Backtests the rule live_signal.mjs actually applies, rather than a fixed instant.
//
// Every other sweep in this project scores chosen seconds (w+180s, w+240s, ...) independently, so one window can
// appear four times and a "bet" is really a window-second. The tool does something different: it watches the zone
// second by second and takes the FIRST moment that qualifies, once per window. That rule had never been measured
// as such, and it is the only number worth quoting to somebody deciding whether to click.
//
//   node src/backtest_live_rule.mjs
//   node src/backtest_live_rule.mjs --margin 0.04 --maxask 0.85 --from 180 --to 360
import { loadRecording } from './live_replay_core.mjs';
import { span, priorVol, probUp } from './settlement_core.mjs';
import { takerFee } from '../web/core.js';

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? Number(process.argv[i + 1]) : d; };
const FROM = arg('from', 180), TO = arg('to', 360), MARGIN = arg('margin', 0.04);
const MAX_ASK = arg('maxask', 0.85), SHARES = arg('shares', 10), RATE = arg('rate', 0.05), BOOT = arg('boot', 3000);

const { secs, settled } = await loadRecording();
const px = new Map();
for (const [s, b] of secs) { const p = b.c ?? b.bid ?? null; if (p) px.set(s, p); }

const windows = [];
for (const [w, rec] of settled) {
  const o = span(px, w - 60, w); if (o.n < 45) continue;
  const v = priorVol(px, w); if (!v) continue;
  const c = span(px, w + 840, w + 900); if (c.n < 45) continue;
  windows.push({ w, rec, up: rec.up, openRef: o.mean, sig: v.sig, day: new Date(w * 1000).toISOString().slice(0, 10) });
}
windows.sort((a, b) => a.w - b.w);
const splitAt = windows[Math.floor(windows.length / 2)].w;

const bets = [];
let fired = 0;
for (const win of windows) {
  // Walk the zone a second at a time, exactly as the live tool does, and stop at the first qualifying second.
  for (let x = FROM; x <= TO; x++) {
    const p = probUp(px, win, x);
    if (p === null) continue;
    const at = (win.w + x) * 1000;
    const st = { U: null, D: null };
    for (const row of win.rec.book) { if (row[0] > at) break; st[row[1]] = row; }
    if (!st.U || !st.D) continue;
    const up = p >= 0.5, side = up ? st.U : st.D, ask = side[3], size = side[5];
    if (!(ask > 0 && ask < 1) || size <= 0) continue;
    const pWin = up ? p : 1 - p, cost = ask + takerFee(ask, RATE);
    if (pWin - cost < MARGIN) continue;
    if (ask >= MAX_ASK) continue;
    if (size < SHARES) continue;
    fired++;
    bets.push({ day: win.day, x, ask, cost, won: up === win.up, pnl: (up === win.up ? 1 : 0) - cost,
      half: win.w < splitAt ? 0 : 1 });
    break;
  }
}
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
function boot(a, n = BOOT) {
  const byDay = new Map();
  for (const b of a) { if (!byDay.has(b.day)) byDay.set(b.day, []); byDay.get(b.day).push(b.pnl); }
  const days = [...byDay.values()];
  if (days.length < 2) return [null, null];
  const m = [];
  for (let i = 0; i < n; i++) { let s = 0, k = 0;
    for (let d = 0; d < days.length; d++) { const pick = days[(Math.random() * days.length) | 0]; for (const v of pick) { s += v; k++; } }
    if (k) m.push(s / k); }
  m.sort((x, y) => x - y);
  return [m[Math.floor(0.025 * m.length)], m[Math.floor(0.975 * m.length)]];
}
const pn = bets.map((b) => b.pnl);
const gw = pn.filter((v) => v > 0).reduce((a, b) => a + b, 0), gl = -pn.filter((v) => v <= 0).reduce((a, b) => a + b, 0);
const [lo, hi] = boot(bets);
const days = new Set(bets.map((b) => b.day)).size;
console.log(`\nThe rule live_signal.mjs applies: first qualifying second in w+${FROM}s..w+${TO}s, margin ${MARGIN}, ask under ${MAX_ASK}, ${SHARES}+ shares\n`);
console.log(`  windows available      ${windows.length}`);
console.log(`  windows it would buy   ${bets.length}  (${(100 * bets.length / windows.length).toFixed(1)}% - about ${(bets.length / days).toFixed(1)} a day over ${days} days)`);
console.log(`  win rate               ${(100 * bets.filter((b) => b.won).length / bets.length).toFixed(1)}%`);
console.log(`  average price paid     ${mean(bets.map((b) => b.ask)).toFixed(3)}  (with fee ${mean(bets.map((b) => b.cost)).toFixed(3)})`);
console.log(`  entered at             w+${Math.round(mean(bets.map((b) => b.x)))}s on average`);
console.log(`  profit a share         ${(mean(pn) >= 0 ? '+' : '') + mean(pn).toFixed(4)}   95% day-block ${(lo >= 0 ? '+' : '') + lo.toFixed(4)} to ${(hi >= 0 ? '+' : '') + hi.toFixed(4)}`);
console.log(`  profit factor          ${gl > 0 ? (gw / gl).toFixed(2) : 'inf'}`);
console.log(`  first half / second    ${mean(bets.filter((b) => b.half === 0).map((b) => b.pnl)).toFixed(4)} / ${mean(bets.filter((b) => b.half === 1).map((b) => b.pnl)).toFixed(4)}`);
console.log(`\n  At 100 shares a bet that is $${(100 * mean(pn)).toFixed(2)} a call, $${(100 * mean(pn) * bets.length / days).toFixed(2)} a day on average - before any slippage,`);
console.log(`  and on ${days} days of data. The 95% range above is the honest spread on that figure.`);
