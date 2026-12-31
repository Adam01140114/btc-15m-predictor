// The settlement arithmetic, in one place.
//
// A 15-minute window pays Up if its closing reference >= its opening reference, and each reference is the mean of
// the 60 per-second prices in the minute before that boundary. Once the window is open the opening reference is a
// FIXED, KNOWN number, so the only unknown left is where the average of seconds 840-900 lands. That is an ordinary
// probability question about a price path, and it sharpens every second the window runs.
//
// src/settlement_strategy.mjs (the backtest) and src/live_signal.mjs (the live tool) both import this. They have
// to: a tool that scores live windows with different arithmetic from the backtest that justified it is not
// measuring the thing that was measured. Change the maths here and both move together.

// Normal CDF, Abramowitz and Stegun 26.2.17.
export const NORM = (z) => {
  const t = 1 / (1 + 0.2316419 * Math.abs(z)), d = 0.3989423 * Math.exp(-z * z / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
};

/** Mean of the prices in [from, to), and how many seconds of it were actually priced. */
export function span(px, from, to) {
  let n = 0, s = 0;
  for (let t = from; t < to; t++) { const p = px.get(t); if (p) { s += p; n++; } }
  return { sum: s, n, mean: n ? s / n : null };
}

/**
 * Per-second volatility from the hour BEFORE the window opens.
 * Measuring it inside the window would leak the answer: a window that moved a lot is more likely to have moved
 * away from its opening reference, which is the very thing being predicted.
 */
export function priorVol(px, w, { hours = 1, minSeconds = 1500 } = {}) {
  let prev = null, ss = 0, nn = 0;
  for (let t = w - 3600 * hours; t < w; t++) {
    const p = px.get(t);
    if (!p) continue;
    if (prev) { const lr = Math.log(p / prev); ss += lr * lr; nn++; }
    prev = p;
  }
  return nn < minSeconds ? null : { sig: Math.sqrt(ss / nn), seconds: nn };
}

/**
 * Probability that the closing reference lands at or above the opening one, given only what is known at w+x.
 * px: Map of unix second -> price. openRef: the window's fixed opening reference. sig: priorVol's sigma.
 * Returns null when the current second has no price.
 */
export function probUp(px, { w, openRef, sig }, x) {
  const now = px.get(w + x);
  if (!now) return null;
  const seen = x > 840 ? span(px, w + 840, w + x) : { sum: 0, n: 0 };
  const left = 60 - seen.n;                       // closing seconds still unknown
  if (left <= 0) return seen.sum / seen.n >= openRef ? 1 : 0;
  // The rest of the closing minute has to average at least this much for Up to pay.
  const need = (60 * openRef - seen.sum) / left;
  // Spread of that average: the path runs from now to the close, and the mean of a stretch of length T of a
  // driftless path has standard deviation sigma*sqrt(T/3), not sigma*sqrt(T).
  const toClose = Math.max(0, 840 - x);           // seconds until the closing minute starts
  const over = Math.max(1, left);                 // length of the stretch being averaged
  const sd = now * sig * Math.sqrt(toClose + over / 3);
  return 1 - NORM((need - now) / (sd || 1e-9));
}
