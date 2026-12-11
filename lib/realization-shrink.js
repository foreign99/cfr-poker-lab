'use strict';
// Data-driven shrink for lib/realization.js poolR (option o.shrink; the default flat shrink is unchanged).
//
// Default: R = m * Rmeasured + (1 - m) * Rflat, m = n / (n + mixK), Rflat 1.0 in position and 0.88 out of position.
// Both the target and the strength are fixed numbers. This module replaces them with values taken from the samples:
//   se_c    leave-one-flop-out jackknife SE of class c's measured R (all samples of a board left out together; the flop
//           weights are recomputed for each left-out board exactly as poolR computes them).
//   target  'eb-group': the group average R of the seat (poolR's <pos>avg).
//           'eb-fit': a weighted least-squares fit of measured R on hand features within the group and seat
//           (pair, suited, offsuit, pair rank, high card, kicker, connector, both cards ten or higher).
//   tau2    between-class variance of R around the target net of noise (method of moments, weights 1 / (se^2 + tau2),
//           iterated; residuals scaled by k / (k - p) for the p fitted parameters).
//   m_c     tau2 / (tau2 + se_c^2). A class measured on fewer than minBoards boards gets m 0 (the target).
//           A class with se 0 (the same value whatever board is left out) gets m 1.
// The result replaces m * meas + (1 - m) * flat; the balanced estimator's smoothing and fill run after it, as before.
const { N, className } = require('./equity');
const B = require('./realization-balanced');
const G = require('./realization-guard');

const NAMES = ['eb-group', 'eb-fit'];
const DEFAULTS = { version: 1, minBoards: 3 };

// null = the default flat shrink. 'eb-group', 'eb-fit' or { name, minBoards } gives the full spec recorded in tables.
function shrinkSpec(o) {
  if (o === undefined || o === null || o === false || o === 'flat' || o === 'default') return null;
  const given = typeof o === 'string' ? { name: o } : o;
  if (!given || !NAMES.includes(given.name)) throw new Error(`unknown shrink ${JSON.stringify(o)}; use ${NAMES.map((x) => `"${x}"`).join(' or ')}, or leave it out for the flat shrink`);
  const spec = { ...DEFAULTS, ...given };
  if (!(Number.isInteger(spec.minBoards) && spec.minBoards >= 2)) throw new Error('shrink minBoards must be a whole number of at least 2');
  return { name: spec.name, version: spec.version, minBoards: spec.minBoards };
}
const describe = (spec) => (spec ? `${spec.name} v${spec.version} (minBoards ${spec.minBoards})` : 'flat');

// ---- hand features for the fit ----
const RANKS = '23456789TJQKA';
function features(c) {
  const h = className(c);
  const hi = RANKS.indexOf(h[0]) / 12, lo = RANKS.indexOf(h[1]) / 12;
  if (h[0] === h[1]) return [1, 0, 0, hi, 0, 0, 0, 0];
  const s = h[2] === 's' ? 1 : 0;
  const conn = RANKS.indexOf(h[0]) - RANKS.indexOf(h[1]) === 1 ? 1 : 0;
  const bw = RANKS.indexOf(h[1]) >= 8 ? 1 : 0;
  return [0, s, 1 - s, 0, hi, lo, conn, bw];
}
const FEAT = Array.from({ length: N }, (_, c) => features(c));
const P = FEAT[0].length;

// Weighted least squares with a tiny ridge; returns the coefficients, or null when the system is singular.
function wls(rows, y, w) {
  const p = rows[0].length;
  const A = Array.from({ length: p }, () => new Float64Array(p + 1));
  rows.forEach((x, i) => {
    for (let a = 0; a < p; a++) {
      for (let b = 0; b < p; b++) A[a][b] += w[i] * x[a] * x[b];
      A[a][p] += w[i] * x[a] * y[i];
    }
  });
  const tr = A.reduce((s, r, a) => s + r[a], 0) / p || 1;
  for (let a = 0; a < p; a++) A[a][a] += 1e-9 * tr;
  for (let col = 0; col < p; col++) {
    let piv = col;
    for (let r = col + 1; r < p; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    if (!(Math.abs(A[piv][col]) > 1e-14)) return null;
    [A[col], A[piv]] = [A[piv], A[col]];
    for (let r = 0; r < p; r++) {
      if (r === col) continue;
      const f = A[r][col] / A[col][col];
      for (let k = col; k <= p; k++) A[r][k] -= f * A[col][k];
    }
  }
  return A.map((r, a) => r[p] / r[a]);
}
const predict = (beta, c) => FEAT[c].reduce((s, x, k) => s + x * beta[k], 0);

// ---- per-sample class sums, so any subset of boards can be measured without the per-combo loop ----
// For one seat: per sample, per class: ev and pe weighted by range weight only (the flop weight is applied per subset),
// combo weight w, and whether the class had pe > 0 in that sample.
function sampleSums(list, pos, o) {
  return list.map((s) => {
    const ev = new Float64Array(N), pe = new Float64Array(N), cw = new Float64Array(N);
    if (!s.ev || !s.eq || !s.ev[pos] || !s.eq[pos]) return { ev, pe, cw };
    const rr = s.ranges && s.ranges[pos];
    const pot = s.potNet > 0 ? s.potNet : s.pot;
    for (const [combo, e] of Object.entries(s.ev[pos])) {
      const q = s.eq[pos][combo];
      if (q === undefined || !Number.isFinite(e)) continue;
      const c = o.comboClass(combo);
      const own = rr ? rr[className(c)] || 0 : 1;
      const rw = own > 0 ? own : s.floor > 0 ? s.floor : 0;
      if (!(rw > 0)) continue;
      ev[c] += rw * (o.guard ? e * G.factor(o.guard, own) : e); pe[c] += rw * pot * q; cw[c] += rw;
    }
    return { ev, pe, cw };
  });
}

// Measured R per class from the samples in idx (indices into list), weights w (per sample, for that subset).
// spec: the balanced estimator spec or null. Returns { R: Float64Array (NaN = not measured), pe }.
function measure(sums, boards, idx, w, spec, clamp) {
  const ev = new Float64Array(N), pe = new Float64Array(N);
  const side = () => ({ ev: new Float64Array(N), pe: new Float64Array(N), w: new Float64Array(N), n: new Int32Array(N) });
  const hit = side(), miss = side();
  for (const i of idx) {
    if (!(w[i] > 0)) continue;
    const s = sums[i], ranks = spec ? B.boardRanks(boards[i]) : null;
    for (let c = 0; c < N; c++) {
      if (!(s.cw[c] > 0)) continue;
      ev[c] += w[i] * s.ev[c]; pe[c] += w[i] * s.pe[c];
      if (spec && w[i] * s.pe[c] > 0) {
        const h = className(c);
        const t = ranks.has(h[0]) || ranks.has(h[1]) ? hit : miss;
        t.ev[c] += w[i] * s.ev[c]; t.pe[c] += w[i] * s.pe[c]; t.w[c] += w[i] * s.cw[c]; t.n[c]++;
      }
    }
  }
  const R = new Float64Array(N).fill(NaN);
  for (let c = 0; c < N; c++) {
    if (!(pe[c] > 1e-9)) continue;
    let v = ev[c] / pe[c];
    if (spec && hit.n[c] >= spec.minSide && miss.n[c] >= spec.minSide && hit.w[c] > 0 && miss.w[c] > 0) {
      const h = className(c), p = h[0] === h[1] ? B.HIT_PAIR : B.HIT_OTHER;
      const num = (p * hit.ev[c]) / hit.w[c] + ((1 - p) * miss.ev[c]) / miss.w[c];
      const den = (p * hit.pe[c]) / hit.w[c] + ((1 - p) * miss.pe[c]) / miss.w[c];
      if (den > 0) v = num / den;
    }
    R[c] = clamp(v);
  }
  return { R, pe };
}

// Method-of-moments tau2 around the target t: weights 1 / (se^2 + tau2), iterated. use: class indices, p fitted parameters.
function tau2Of(y, t, se, use, p) {
  const k = use.length;
  if (k <= p) return 0;
  const scale = k / (k - p);
  let tau2 = use.reduce((s, c) => s + se[c] * se[c], 0) / k;
  for (let it = 0; it < 50; it++) {
    let num = 0, den = 0;
    for (const c of use) { const v = 1 / (se[c] * se[c] + tau2 + 1e-12); num += v * ((y[c] - t[c]) ** 2 * scale - se[c] * se[c]); den += v; }
    const next = Math.max(0, num / den);
    if (Math.abs(next - tau2) < 1e-10) { tau2 = next; break; }
    tau2 = next;
  }
  return tau2;
}

// The shrink for one seat of one pool.
// list: poolR's samples; weightsOf(idx) -> per-sample weights for that subset (same rule as poolR); pos; avg: poolR's
// group average for the seat; spec: shrinkSpec; est: balanced estimator spec or null; clamp; comboClass.
// Returns { R: [169] shrunk values before smoothing, info: { name, tau2, k, beta? }, m: [169], se: [169], boards: [169] }.
// guard: lib/realization-guard.js spec or null (floor-only EVs discounted, as in poolR).
function ebShrink({ list, weightsOf, pos, avg, spec, est, clamp, comboClass, guard = null }) {
  const sums = sampleSums(list, pos, { comboClass, guard });
  const boards = list.map((s) => String(s.board));
  const all = list.map((_, i) => i);
  const full = measure(sums, boards, all, weightsOf(all), est, clamp);
  const names = [...new Set(boards)];
  const nb = new Int32Array(N); // boards on which the class was measured
  for (const b of names) {
    const seen = new Uint8Array(N);
    all.forEach((i) => { if (boards[i] === b) for (let c = 0; c < N; c++) if (sums[i].pe[c] > 0) seen[c] = 1; });
    for (let c = 0; c < N; c++) nb[c] += seen[c];
  }
  // Leave-one-flop-out jackknife.
  const loo = names.map((b) => { const idx = all.filter((i) => boards[i] !== b); return measure(sums, boards, idx, weightsOf(idx), est, clamp).R; });
  const se = new Float64Array(N).fill(NaN);
  const nB = names.length;
  for (let c = 0; c < N; c++) {
    if (Number.isNaN(full.R[c]) || nb[c] < spec.minBoards || nB < 2) continue;
    const v = loo.map((r) => (Number.isNaN(r[c]) ? full.R[c] : r[c]));
    const mean = v.reduce((a, x) => a + x, 0) / nB;
    se[c] = Math.sqrt(((nB - 1) / nB) * v.reduce((a, x) => a + (x - mean) ** 2, 0));
  }
  const use = [];
  for (let c = 0; c < N; c++) if (!Number.isNaN(se[c])) use.push(c);
  const y = full.R;
  let t = new Float64Array(N).fill(avg), p = 1, beta = null, tau2 = tau2Of(y, t, se, use, p);
  if (spec.name === 'eb-fit' && use.length > P) {
    p = P;
    for (let it = 0; it < 5; it++) {
      const b = wls(use.map((c) => FEAT[c]), use.map((c) => y[c]), use.map((c) => 1 / (se[c] * se[c] + tau2 + 1e-6)));
      if (!b) { beta = null; t = new Float64Array(N).fill(avg); p = 1; tau2 = tau2Of(y, t, se, use, p); break; }
      beta = b;
      t = Float64Array.from({ length: N }, (_, c) => clamp(predict(b, c)));
      tau2 = tau2Of(y, t, se, use, p);
    }
  }
  const m = new Array(N).fill(0), R = new Array(N);
  for (let c = 0; c < N; c++) {
    if (!Number.isNaN(se[c])) m[c] = se[c] === 0 ? 1 : tau2 / (tau2 + se[c] * se[c]);
    R[c] = Number.isNaN(y[c]) ? clamp(t[c]) : clamp(m[c] * y[c] + (1 - m[c]) * t[c]);
  }
  const info = { name: spec.name, tau2: +tau2.toFixed(6), k: use.length, boards: nB, ...(beta ? { beta: beta.map((x) => +x.toFixed(5)) } : {}) };
  return { R, info, m: m.map((x) => +x.toFixed(4)), se: Array.from(se, (x) => (Number.isNaN(x) ? null : +x.toFixed(4))), boards: Array.from(nb), meas: Array.from(y, (x) => (Number.isNaN(x) ? null : x)), target: Array.from(t) };
}

module.exports = { NAMES, DEFAULTS, shrinkSpec, describe, features, wls, tau2Of, measure, sampleSums, ebShrink };
