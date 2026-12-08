// Deployment qualification test for one strategy configuration, against real Polymarket windows
// (Sep–Nov 2026, never used for model choices) priced at the first price recorded after the decision.
// Reports trade count, profit, profit factor, drawdown for flat and quarter-Kelly sizing, a day-block
// bootstrap lower bound, and the same results with extra slippage.
// Usage: node --max-old-space-size=12288 src/qualify.mjs [--model lr|gbm|avg] [--extras] [--lag 0] [--fee 0.05] [--margin 0.02]
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadMinutes, ROOT, minuteIso } from './data.mjs';
import { buildDataset, loadExtras } from './features.mjs';
import { fitLogistic, fitGBM } from './models.mjs';

const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const MODEL = arg('model', 'lr'), EXTRAS = process.argv.includes('--extras');
const LAG = Number(arg('lag', 0)), RATE = Number(arg('fee', 0.05)), MARGIN = Number(arg('margin', 0.02));
const SPREAD = 0.005, FRESH_MAX = 30, BANKROLL = 1000, FLAT = 10;

const d = loadMinutes();
if (EXTRAS) d.extras = await loadExtras(d);
const ds = buildDataset(d, { lag: LAG, extras: EXTRAS });
const month = (i) => minuteIso(ds.T[i]).slice(0, 7);
const months = [...new Set(Array.from({ length: ds.rows }, (_, i) => month(i)))];
const byMonth = new Map(months.map((m) => [m, []]));
for (let i = 0; i < ds.rows; i++) byMonth.get(month(i)).push(i);
const pm = readFileSync(join(ROOT, 'data', 'polymarket_15m.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  .filter((w) => w.resolvedUp !== null && w.history?.length).sort((a, b) => a.t - b.t);
const pred = new Map();
for (const em of new Set(pm.map((w) => new Date(w.t * 1000).toISOString().slice(0, 7)))) {
  const mi = months.indexOf(em);
  const train = months.slice(mi - 24, mi).flatMap((m) => byMonth.get(m));
  const lr = MODEL !== 'gbm' ? fitLogistic(ds, train, { lambda: 1e-2 }) : null;
  const gb = MODEL !== 'lr' ? fitGBM(ds, train) : null;
  for (const i of byMonth.get(em) ?? []) {
    const p = MODEL === 'lr' ? lr.predict(i) : MODEL === 'gbm' ? gb.predict(i) : (lr.predict(i) + gb.predict(i)) / 2;
    pred.set(ds.T[i], p);
  }
}
const fee = (p) => RATE * p * (1 - p);

function simulate(extraSlip) {
  const bets = [];
  for (const w of pm) {
    const p = pred.get(w.t / 60);
    if (p === undefined) continue;
    const decide = w.t + LAG * 60;
    const pt = w.history.find(([t]) => t > decide);
    if (!pt || pt[0] - decide > FRESH_MAX) continue;
    const askUp = pt[1] + SPREAD + extraSlip, askDown = 1 - pt[1] + SPREAD + extraSlip;
    const evUp = askUp < 0.99 ? p - askUp - fee(askUp) : -1, evDown = askDown < 0.99 ? 1 - p - askDown - fee(askDown) : -1;
    const up = evUp >= evDown, ev = Math.max(evUp, evDown);
    if (ev < MARGIN) continue;
    const ask = up ? askUp : askDown, cost = ask + fee(ask), prob = up ? p : 1 - p;
    bets.push({ t: w.t, cost, prob, won: up === w.resolvedUp, r: (up === w.resolvedUp ? 1 : 0) - cost });
  }
  return bets;
}
function summarize(bets) {
  const n = bets.length;
  if (!n) return { trades: 0 };
  const gains = bets.filter((b) => b.r > 0).reduce((a, b) => a + b.r, 0), losses = -bets.filter((b) => b.r < 0).reduce((a, b) => a + b.r, 0);
  // Flat $10 per bet and quarter-Kelly (capped at 1% of bankroll) on a $1,000 bankroll.
  const path = (sizer) => {
    let bank = BANKROLL, peak = BANKROLL, maxDD = 0;
    for (const b of bets) {
      const stake = Math.max(0, Math.min(sizer(b, bank), bank));
      bank += (stake / b.cost) * b.r;
      peak = Math.max(peak, bank); maxDD = Math.min(maxDD, bank / peak - 1);
    }
    return { end: bank, maxDD };
  };
  const flat = path(() => FLAT);
  const kelly = path((b, bank) => Math.min(0.01 * bank, 0.25 * Math.max(0, (b.prob - b.cost) / (1 - b.cost)) * bank));
  const days = new Map();
  for (const b of bets) { const k = Math.floor(b.t / 86400); if (!days.has(k)) days.set(k, []); days.get(k).push(b.r); }
  const groups = [...days.values()], means = [];
  for (let i = 0; i < 4000; i++) { let s = 0, c = 0; for (let j = 0; j < groups.length; j++) { const g = groups[Math.floor(Math.random() * groups.length)]; for (const r of g) { s += r; c++; } } means.push(s / c); }
  means.sort((a, b) => a - b);
  return {
    trades: n, winRate: bets.filter((b) => b.won).length / n, avgCost: bets.reduce((a, b) => a + b.cost, 0) / n,
    profitPerShare: bets.reduce((a, b) => a + b.r, 0) / n, profitFactor: losses ? gains / losses : Infinity,
    roi: bets.reduce((a, b) => a + b.r, 0) / bets.reduce((a, b) => a + b.cost, 0),
    flatEnd: flat.end, flatMaxDD: flat.maxDD, kellyEnd: kelly.end, kellyMaxDD: kelly.maxDD,
    bootLow: means[Math.floor(0.025 * means.length)], bootHigh: means[Math.floor(0.975 * means.length)],
  };
}

const base = simulate(0);
const half = pm[Math.floor(pm.length / 2)].t;
const report = {
  config: { model: MODEL, extras: EXTRAS, lag: LAG, feeRate: RATE, margin: MARGIN },
  all: summarize(base),
  firstHalf: summarize(base.filter((b) => b.t < half)),
  secondHalf: summarize(base.filter((b) => b.t >= half)),
  stress: Object.fromEntries([0.005, 0.01, 0.02, 0.03].map((s) => [`+${s * 100}¢`, summarize(simulate(s))])),
};
const a = report.all;
const pass = {
  'at least 1,000 trades': a.trades >= 1000,
  'positive net profit': a.profitPerShare > 0,
  'profit factor above 1.25': a.profitFactor > 1.25,
  'flat-stake drawdown under 10%': a.flatMaxDD > -0.1,
  'bootstrap lower bound above zero': a.bootLow > 0,
  'profitable with +1¢ slippage': report.stress['+1¢'].profitPerShare > 0,
  'profitable in both halves': report.firstHalf.profitPerShare > 0 && report.secondHalf.profitPerShare > 0,
};
report.pass = pass;
writeFileSync(join(ROOT, 'results', `qualify_${MODEL}${EXTRAS ? '_extras' : ''}_lag${LAG}_fee${RATE}.json`), JSON.stringify(report, null, 2));
const pct = (v) => `${(100 * v).toFixed(1)}%`;
console.log(`Config: ${MODEL}${EXTRAS ? ' + extras' : ''}, decide ${LAG} min after open, fee rate ${RATE}, margin ${MARGIN * 100}¢`);
for (const [name, s] of [['All', a], ['First half', report.firstHalf], ['Second half', report.secondHalf], ...Object.entries(report.stress).map(([k, v]) => [`Slippage ${k}`, v])]) {
  if (!s.trades) { console.log(`${name.padEnd(16)} no trades`); continue; }
  console.log(`${name.padEnd(16)} ${String(s.trades).padStart(5)} trades  win ${pct(s.winRate)}  ROI ${pct(s.roi).padStart(6)}  PF ${s.profitFactor.toFixed(2)}  profit/share ${(100 * s.profitPerShare).toFixed(2)}¢ [${(100 * s.bootLow).toFixed(2)}, ${(100 * s.bootHigh).toFixed(2)}]  $1,000 → flat $${s.flatEnd.toFixed(0)} (DD ${pct(s.flatMaxDD)}), ¼-Kelly $${s.kellyEnd.toFixed(0)} (DD ${pct(s.kellyMaxDD)})`);
}
console.log('\nQualification:', Object.entries(pass).map(([k, v]) => `${v ? 'PASS' : 'FAIL'} ${k}`).join(' | '));
