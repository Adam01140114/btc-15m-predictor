// Small, dependency-free models and scoring.

const sigmoid = (z) => 1 / (1 + Math.exp(-z));

// Ridge-penalised logistic regression fitted with Newton's method (IRLS) on standardised features.
export function fitLogistic(ds, idx, { lambda = 1e-3, iters = 8 } = {}) {
  const { X, y, k } = ds;
  const mean = new Float64Array(k), sd = new Float64Array(k);
  for (const r of idx) for (let j = 0; j < k; j++) mean[j] += X[r * k + j];
  for (let j = 0; j < k; j++) mean[j] /= idx.length;
  for (const r of idx) for (let j = 0; j < k; j++) sd[j] += (X[r * k + j] - mean[j]) ** 2;
  for (let j = 0; j < k; j++) sd[j] = Math.sqrt(sd[j] / idx.length) || 1;
  const m = k + 1; // last weight is the intercept
  const w = new Float64Array(m);
  const x = new Float64Array(m);
  x[k] = 1;
  for (let it = 0; it < iters; it++) {
    const H = new Float64Array(m * m), g = new Float64Array(m);
    for (const r of idx) {
      let z = w[k];
      for (let j = 0; j < k; j++) { x[j] = (X[r * k + j] - mean[j]) / sd[j]; z += w[j] * x[j]; }
      const p = sigmoid(z), wt = p * (1 - p), res = y[r] - p;
      for (let a = 0; a < m; a++) {
        g[a] += res * x[a];
        const wa = wt * x[a];
        for (let b = a; b < m; b++) H[a * m + b] += wa * x[b];
      }
    }
    const pen = lambda * idx.length;
    for (let a = 0; a < k; a++) { H[a * m + a] += pen; g[a] -= pen * w[a]; }
    for (let a = 0; a < m; a++) for (let b = 0; b < a; b++) H[a * m + b] = H[b * m + a];
    const step = solveSpd(H, g, m);
    let maxStep = 0;
    for (let a = 0; a < m; a++) { w[a] += step[a]; maxStep = Math.max(maxStep, Math.abs(step[a])); }
    if (maxStep < 1e-7) break;
  }
  return {
    mean, sd, w,
    predict(r) {
      let z = w[k];
      for (let j = 0; j < k; j++) z += (w[j] * (X[r * k + j] - mean[j])) / sd[j];
      return sigmoid(z);
    },
  };
}

// Gradient-boosted decision trees for log loss (a small LightGBM-style learner): features are cut
// into quantile bins, each tree is grown level by level from gradient/hessian histograms.
export function fitGBM(ds, idx, { rounds = 200, depth = 3, lr = 0.05, lambda = 10, minHess = 40, bins = 32, subsample = 0.7, seed = 7 } = {}) {
  const { X, y, k } = ds;
  let rnd = seed;
  const rand = () => ((rnd = (rnd * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  // Quantile bin edges from a sample of training rows.
  const edges = [];
  for (let j = 0; j < k; j++) {
    const sample = [];
    for (let s = 0; s < Math.min(20000, idx.length); s++) sample.push(X[idx[Math.floor(rand() * idx.length)] * k + j]);
    sample.sort((a, b) => a - b);
    const e = [];
    for (let b = 1; b < bins; b++) { const v = sample[Math.floor((b / bins) * sample.length)]; if (!e.length || v > e.at(-1)) e.push(v); }
    edges.push(Float64Array.from(e));
  }
  const binOf = (j, v) => { const e = edges[j]; let lo = 0, hi = e.length; while (lo < hi) { const m = (lo + hi) >> 1; if (v <= e[m]) hi = m; else lo = m + 1; } return lo; };
  const n = idx.length;
  const B = new Uint8Array(n * k);
  for (let r = 0; r < n; r++) for (let j = 0; j < k; j++) B[r * k + j] = binOf(j, X[idx[r] * k + j]);
  const yy = Float64Array.from(idx, (i) => y[i]);
  const mean = yy.reduce((a, b) => a + b, 0) / n;
  const base = Math.log(mean / (1 - mean));
  const F = new Float64Array(n).fill(base), g = new Float64Array(n), h = new Float64Array(n);
  const trees = [];
  for (let t = 0; t < rounds; t++) {
    for (let r = 0; r < n; r++) { const p = sigmoid(F[r]); g[r] = p - yy[r]; h[r] = p * (1 - p); }
    let rows = [];
    for (let r = 0; r < n; r++) if (rand() < subsample) rows.push(r);
    const nodes = [];
    const grow = (rowsIn, level) => {
      let G = 0, H = 0;
      for (const r of rowsIn) { G += g[r]; H += h[r]; }
      const id = nodes.length;
      nodes.push({ leaf: true, value: (-G / (H + lambda)) * lr });
      if (level >= depth || H < 2 * minHess) return id;
      let best = null;
      const nb = bins + 1;
      const hg = new Float64Array(k * nb), hh = new Float64Array(k * nb);
      for (const r of rowsIn) { const o = r * k; for (let j = 0; j < k; j++) { hg[j * nb + B[o + j]] += g[r]; hh[j * nb + B[o + j]] += h[r]; } }
      const parent = (G * G) / (H + lambda);
      for (let j = 0; j < k; j++) {
        let gl = 0, hl = 0;
        for (let b = 0; b < edges[j].length; b++) {
          gl += hg[j * nb + b]; hl += hh[j * nb + b];
          const gr = G - gl, hr = H - hl;
          if (hl < minHess || hr < minHess) continue;
          const gain = (gl * gl) / (hl + lambda) + (gr * gr) / (hr + lambda) - parent;
          if (!best || gain > best.gain) best = { gain, j, b };
        }
      }
      if (!best || best.gain <= 0) return id;
      const L = [], R = [];
      for (const r of rowsIn) (B[r * k + best.j] <= best.b ? L : R).push(r);
      Object.assign(nodes[id], { leaf: false, feat: best.j, thr: edges[best.j][best.b], left: grow(L, level + 1), right: grow(R, level + 1) });
      return id;
    };
    grow(rows, 0);
    rows = null;
    const tree = nodes;
    trees.push(tree);
    for (let r = 0; r < n; r++) F[r] += evalTree(tree, (j) => X[idx[r] * k + j]);
  }
  return {
    trees,
    predict(r) {
      let z = base;
      for (const tr of trees) z += evalTree(tr, (j) => X[r * k + j]);
      return sigmoid(z);
    },
  };
}
function evalTree(nodes, x) {
  let n = nodes[0];
  while (!n.leaf) n = nodes[x(n.feat) <= n.thr ? n.left : n.right];
  return n.value;
}

// Isotonic regression (pool adjacent violators): maps raw probabilities to calibrated ones.
export function fitIsotonic(p, y) {
  const order = [...p.keys()].sort((a, b) => p[a] - p[b]);
  const blocks = [];
  for (const i of order) {
    blocks.push({ x: p[i], sum: y[i], n: 1 });
    while (blocks.length > 1 && blocks.at(-2).sum / blocks.at(-2).n >= blocks.at(-1).sum / blocks.at(-1).n) {
      const b = blocks.pop(), a = blocks.at(-1);
      a.sum += b.sum; a.n += b.n; a.x = b.x;
    }
  }
  const xs = blocks.map((b) => b.x), vs = blocks.map((b) => b.sum / b.n);
  return (q) => { let lo = 0, hi = xs.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (q <= xs[m]) hi = m; else lo = m + 1; } return vs[lo]; };
}

// Solve A x = b for symmetric positive-definite A (Cholesky).
function solveSpd(A, b, m) {
  const L = new Float64Array(m * m);
  for (let i = 0; i < m; i++) {
    for (let j = 0; j <= i; j++) {
      let s = A[i * m + j];
      for (let q = 0; q < j; q++) s -= L[i * m + q] * L[j * m + q];
      L[i * m + j] = i === j ? Math.sqrt(Math.max(s, 1e-12)) : s / L[j * m + j];
    }
  }
  const z = new Float64Array(m), x = new Float64Array(m);
  for (let i = 0; i < m; i++) { let s = b[i]; for (let q = 0; q < i; q++) s -= L[i * m + q] * z[q]; z[i] = s / L[i * m + i]; }
  for (let i = m - 1; i >= 0; i--) { let s = z[i]; for (let q = i + 1; q < m; q++) s -= L[q * m + i] * x[q]; x[i] = s / L[i * m + i]; }
  return x;
}

// Accuracy, log loss, AUC, and accuracy when only acting on confident predictions.
export function score(p, y, thresholds = [0, 0.01, 0.02, 0.03, 0.05, 0.08]) {
  const n = p.length;
  let hit = 0, ll = 0, brier = 0;
  for (let i = 0; i < n; i++) {
    if ((p[i] >= 0.5 ? 1 : 0) === y[i]) hit++;
    const q = Math.min(Math.max(p[i], 1e-6), 1 - 1e-6);
    ll -= y[i] ? Math.log(q) : Math.log(1 - q);
    brier += (p[i] - y[i]) ** 2;
  }
  const order = [...Array(n).keys()].sort((a, b) => p[a] - p[b]);
  let rankSum = 0, pos = 0;
  order.forEach((i, rank) => { if (y[i]) { rankSum += rank + 1; pos++; } });
  const auc = pos && pos < n ? (rankSum - (pos * (pos + 1)) / 2) / (pos * (n - pos)) : NaN;
  const buckets = thresholds.map((th) => {
    let m = 0, h = 0;
    for (let i = 0; i < n; i++) if (Math.abs(p[i] - 0.5) >= th) { m++; if ((p[i] >= 0.5 ? 1 : 0) === y[i]) h++; }
    return { minEdge: th, n: m, share: m / n, acc: m ? h / m : NaN, z: m ? (h / m - 0.5) / Math.sqrt(0.25 / m) : NaN };
  });
  return { n, acc: hit / n, z: (hit / n - 0.5) / Math.sqrt(0.25 / n), logloss: ll / n, brier: brier / n, auc, buckets };
}
