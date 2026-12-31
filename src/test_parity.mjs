// Checks that live code matches the code it was measured against, on real historical windows.
//   1. web/core.js features vs the training features in src/features.mjs.
//   2. The live signal tool's reading of the recorder's day files vs the backtest's, scored through the shared
//      src/settlement_core.mjs. They import the same arithmetic, but they load the prices by different paths,
//      and a tool quoting a backtest it does not actually agree with is worse than no tool.
// Usage: node src/test_parity.mjs
import assert from 'node:assert/strict';
import { loadMinutes } from './data.mjs';
import { buildDataset } from './features.mjs';
import { windowFeatures, windowUp } from '../web/core.js';

// Part 1 needs the downloaded minute history, which not every machine has. Its absence must not stop part 2:
// they check different things, and a skipped optional dataset is not a failure.
const { existsSync: have } = await import('node:fs');
const { join: j, dirname: dn } = await import('node:path');
const { fileURLToPath: fu } = await import('node:url');
const MINUTES = j(dn(fu(import.meta.url)), '..', 'data', 'btcusdt_1m');
if (!have(MINUTES)) {
  console.log('skip  no minute history (data/btcusdt_1m); run node src/download_binance.mjs for part 1');
} else {
const d = loadMinutes();
const ds = buildDataset(d, { lag: 0 });
let worst = 0, checked = 0;
for (let s = 0; s < 3000; s++) {
  const r = Math.floor(Math.random() * ds.rows);
  const t = ds.T[r] - d.first;
  const f = windowFeatures(d, t, ds.T[r]);
  for (let j = 0; j < ds.k; j++) {
    const a = ds.X[r * ds.k + j], b = f[j];
    worst = Math.max(worst, Math.abs(a - b) / Math.max(1, Math.abs(b)));
  }
  assert.equal(windowUp(d, t) ? 1 : 0, ds.y[r]);
  checked++;
}
assert.ok(checked > 0, 'no windows were compared; this check proves nothing');
assert.ok(worst < 1e-4, `largest feature difference ${worst}`);
console.log(`ok  live features match training features on ${checked} random windows (largest difference ${worst.toExponential(1)})`);
}

// ---------- 2. the live signal tool vs the backtest ----------
{
  const { readFileSync, existsSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { gunzipSync } = await import('node:zlib');
  const { span, priorVol, probUp } = await import('./settlement_core.mjs');
  const HERE = dirname(fileURLToPath(import.meta.url));
  const DIR = process.env.LIVE_DIR || join(HERE, '..', 'data', 'live');

  if (!existsSync(DIR)) {
    console.log('skip  no live recording to check the signal tool against');
  } else {
    // Path A: the live tool's loader - raw day files, bn records, c falling back to the resting bid.
    const { readdirSync } = await import('node:fs');
    const days = readdirSync(DIR).filter((f) => /^\d{4}-\d\d-\d\d\.jsonl(\.gz)?$/.test(f)).sort().slice(-2);
    const live = new Map();
    for (const f of days) {
      const full = join(DIR, f);
      const raw = f.endsWith('.gz') ? gunzipSync(readFileSync(full)).toString('utf8') : readFileSync(full, 'utf8');
      for (const l of raw.split('\n')) {
        if (!l) continue;
        let r; try { r = JSON.parse(l); } catch { continue; }
        if (r.k === 'bn') { const p = r.c ?? r.bid ?? null; if (p && typeof r.s === 'number') live.set(r.s, p); }
      }
    }
    // Path B: the backtest's loader.
    const { loadRecording } = await import('./live_replay_core.mjs');
    const { secs, settled } = await loadRecording();
    const back = new Map();
    for (const [sec, b] of secs) { const p = b.c ?? b.bid ?? null; if (p) back.set(sec, p); }

    let worstP = 0, n = 0;
    for (const w of settled.map(([x]) => x).filter((x) => live.has(x - 1)).sort((a, b) => b - a).slice(0, 8)) {
      const oL = span(live, w - 60, w), vL = priorVol(live, w);
      const oB = span(back, w - 60, w), vB = priorVol(back, w);
      if (!vL || !vB || oL.n < 45 || oB.n < 45) continue;
      for (const x of [180, 240, 300, 360]) {
        const pL = probUp(live, { w, openRef: oL.mean, sig: vL.sig }, x);
        const pB = probUp(back, { w, openRef: oB.mean, sig: vB.sig }, x);
        if (pL === null || pB === null) continue;
        worstP = Math.max(worstP, Math.abs(pL - pB)); n++;
      }
    }
    // Never let this pass on an empty comparison. The first version of this check filtered on the wrong key,
    // compared nothing at all, and reported that the two agreed exactly.
    assert.ok(n >= 8, `only ${n} windows could be compared; this check proves nothing below 8`);
    assert.ok(worstP < 1e-12, `the live tool and the backtest differ by ${worstP} on the same window`);
    console.log(`ok  the live signal tool scores ${n} recorded windows identically to the backtest`);
  }
}
