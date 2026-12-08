// Scans every entry minute of the 15-minute window (0 = at the open … 14 = one minute before the end),
// betting whichever side has the better expected value after fees (including underdogs), priced at
// the first Polymarket price recorded after the decision. The Polymarket period is split in two:
// the first half is where a configuration would be picked, the second half confirms it.
// Usage: node --max-old-space-size=8192 src/scan_entries.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadMinutes, ROOT, minuteIso } from './data.mjs';
import { buildDataset } from './features.mjs';
import { fitLogistic } from './models.mjs';

const LAGS = [0, 1, 2, 3, 5, 7, 10, 12, 13, 14];
const FEES = { 'global 0.05': 0.05, 'US app 0.11': 0.11, 'US API 0.021': 0.0695 * 0.3 };
const MARGINS = [0, 0.02, 0.04];
const SPREAD = 0.005, FRESH_MAX = 30;

const d = loadMinutes();
const pm = readFileSync(join(ROOT, 'data', 'polymarket_15m.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  .filter((w) => w.resolvedUp !== null && w.history?.length).sort((a, b) => a.t - b.t);
const split = pm[Math.floor(pm.length / 2)].t;
const evalMonths = [...new Set(pm.map((w) => new Date(w.t * 1000).toISOString().slice(0, 7)))];
const fee = (p, rate) => rate * p * (1 - p);

function predictionsFor(lag) {
  const ds = buildDataset(d, { lag });
  const month = (i) => minuteIso(ds.T[i]).slice(0, 7);
  const months = [...new Set(Array.from({ length: ds.rows }, (_, i) => month(i)))];
  const byMonth = new Map(months.map((m) => [m, []]));
  for (let i = 0; i < ds.rows; i++) byMonth.get(month(i)).push(i);
  const pred = new Map();
  for (const em of evalMonths) {
    const mi = months.indexOf(em);
    const model = fitLogistic(ds, months.slice(mi - 24, mi).flatMap((m) => byMonth.get(m)), { lambda: 1e-2 });
    for (const i of byMonth.get(em) ?? []) pred.set(ds.T[i], model.predict(i));
  }
  return pred;
}

// Day-block bootstrap of mean profit per bet: resample whole days to keep same-day correlation.
function bootstrap(bets, reps = 2000) {
  const days = new Map();
  for (const b of bets) { const k = Math.floor(b.t / 86400); if (!days.has(k)) days.set(k, []); days.get(k).push(b.r); }
  const groups = [...days.values()];
  const means = [];
  for (let i = 0; i < reps; i++) {
    let s = 0, n = 0;
    for (let j = 0; j < groups.length; j++) { const g = groups[Math.floor(Math.random() * groups.length)]; for (const r of g) { s += r; n++; } }
    means.push(n ? s / n : 0);
  }
  means.sort((a, b) => a - b);
  return [means[Math.floor(reps * 0.025)], means[Math.floor(reps * 0.975)]];
}

const rows = [];
for (const lag of LAGS) {
  const pred = predictionsFor(lag);
  for (const [feeName, rate] of Object.entries(FEES)) {
    for (const margin of MARGINS) {
      const halves = { select: [], confirm: [] };
      for (const w of pm) {
        const p = pred.get(w.t / 60);
        if (p === undefined) continue;
        const decide = w.t + lag * 60;
        const pt = w.history.find(([t]) => t > decide);
        if (!pt || pt[0] - decide > FRESH_MAX) continue;
        const askUp = pt[1] + SPREAD, askDown = 1 - pt[1] + SPREAD;
        const evUp = askUp < 0.99 ? p - askUp - fee(askUp, rate) : -1;
        const evDown = askDown < 0.99 ? 1 - p - askDown - fee(askDown, rate) : -1;
        const up = evUp >= evDown, ev = Math.max(evUp, evDown);
        if (ev < margin || ev === -1) continue;
        const ask = up ? askUp : askDown;
        const cost = ask + fee(ask, rate);
        const r = (up === w.resolvedUp ? 1 : 0) - cost;
        halves[w.t < split ? 'select' : 'confirm'].push({ t: w.t, r, cost, underdog: ask < 0.5 });
      }
      const stat = (bets) => {
        if (!bets.length) return { bets: 0 };
        const pnl = bets.reduce((a, b) => a + b.r, 0), cost = bets.reduce((a, b) => a + b.cost, 0);
        const [lo, hi] = bootstrap(bets, 1000);
        return { bets: bets.length, win: bets.filter((b) => b.r > 0).length / bets.length, avgCost: cost / bets.length, perShare: pnl / bets.length, roi: pnl / cost, lo, hi, underdogShare: bets.filter((b) => b.underdog).length / bets.length };
      };
      rows.push({ lag, fee: feeName, margin, select: stat(halves.select), confirm: stat(halves.confirm) });
    }
  }
  process.stdout.write(`lag ${lag} done\n`);
}

writeFileSync(join(ROOT, 'results', 'scan_entries.json'), JSON.stringify({ split: new Date(split * 1000).toISOString(), rows }, null, 2));
const f = (s) => (s.bets ? `${String(s.bets).padStart(4)} ${(100 * s.win).toFixed(1).padStart(5)}% ${(100 * s.roi).toFixed(1).padStart(6)}%  [${(100 * s.lo).toFixed(1)}, ${(100 * s.hi).toFixed(1)}]¢` : '   0');
console.log(`\nSelect half: before ${new Date(split * 1000).toISOString().slice(0, 10)}, confirm half: after. Columns: bets, win%, ROI per bet, 95% CI of profit per share (¢)`);
console.log('min  fee            margin | SELECT                                 | CONFIRM');
for (const r of rows) console.log(`${String(r.lag).padStart(3)}  ${r.fee.padEnd(13)} ${r.margin.toFixed(2)}   | ${f(r.select).padEnd(38)} | ${f(r.confirm)}`);
const best = rows.filter((r) => r.select.bets >= 100).sort((a, b) => b.select.roi - a.select.roi)[0];
console.log(`\nBest on the select half: minute ${best.lag}, ${best.fee}, margin ${best.margin}: select ROI ${(100 * best.select.roi).toFixed(1)}% → confirm ROI ${(100 * best.confirm.roi).toFixed(1)}% (${best.confirm.bets} bets, CI ${(100 * best.confirm.lo).toFixed(1)} to ${(100 * best.confirm.hi).toFixed(1)}¢/share)`);
