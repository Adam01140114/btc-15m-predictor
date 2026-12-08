// Compares the logistic model with gradient-boosted trees and their average, walk-forward:
// every quarter, train on the previous 24 months and predict the next 3 (development period only,
// Jan 2021 – Aug 2026). Optional extra data (ETH, futures, open interest) is used when present.
// Usage: node --max-old-space-size=12288 src/compare_models.mjs [--extras]
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadMinutes, ROOT, minuteIso } from './data.mjs';
import { buildDataset, loadExtras } from './features.mjs';
import { fitLogistic, fitGBM, score } from './models.mjs';

const EXTRAS = process.argv.includes('--extras');
const d = loadMinutes();
if (EXTRAS) d.extras = await loadExtras(d);
const ds = buildDataset(d, { lag: 0, extras: EXTRAS });
console.log(`${ds.rows} windows, ${ds.k} features${EXTRAS ? ' (with extras)' : ''}`);
const month = (i) => minuteIso(ds.T[i]).slice(0, 7);
const months = [...new Set(Array.from({ length: ds.rows }, (_, i) => month(i)))];
const byMonth = new Map(months.map((m) => [m, []]));
for (let i = 0; i < ds.rows; i++) byMonth.get(month(i)).push(i);
const firstTest = months.indexOf(EXTRAS ? '2023-01' : '2021-01');
const lastDev = months.indexOf('2026-08');

const preds = { logistic: new Map(), gbm: new Map() };
for (let mi = firstTest; mi <= lastDev; mi += 3) {
  const train = months.slice(mi - 24, mi).flatMap((m) => byMonth.get(m));
  const test = months.slice(mi, Math.min(mi + 3, lastDev + 1)).flatMap((m) => byMonth.get(m));
  const lr = fitLogistic(ds, train, { lambda: 1e-2 });
  const gb = fitGBM(ds, train);
  for (const i of test) { preds.logistic.set(i, lr.predict(i)); preds.gbm.set(i, gb.predict(i)); }
  process.stdout.write(`${months[mi]} `);
}
console.log();
const idx = [...preds.logistic.keys()];
const ys = idx.map((i) => ds.y[i]);
const results = {};
for (const [name, get] of [['logistic', (i) => preds.logistic.get(i)], ['gbm', (i) => preds.gbm.get(i)], ['average', (i) => (preds.logistic.get(i) + preds.gbm.get(i)) / 2]]) {
  const s = score(idx.map(get), ys);
  results[name] = s;
  const years = [...new Set(idx.map((i) => month(i).slice(0, 4)))];
  const perYear = years.map((yr) => { const sub = idx.filter((i) => month(i).startsWith(yr)); return `${yr} ${(100 * score(sub.map(get), sub.map((i) => ds.y[i])).acc).toFixed(2)}%`; });
  console.log(`${name.padEnd(9)} acc ${(100 * s.acc).toFixed(2)}%  logloss ${s.logloss.toFixed(5)}  AUC ${s.auc.toFixed(4)}  edge≥5%: ${s.buckets[4].n} at ${(100 * s.buckets[4].acc).toFixed(2)}%  | ${perYear.join('  ')}`);
}
writeFileSync(join(ROOT, 'results', `compare_models${EXTRAS ? '_extras' : ''}.json`), JSON.stringify({ features: ds.names, results }, null, 2));
