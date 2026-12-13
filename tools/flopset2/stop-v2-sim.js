'use strict';
// False-fail and false-pass rates of stop rule v2 (V1 to V4, and B2 alone) by simulation. Noise model (INFERENCE, from r06 to r09):
// per group-seat a round's T has an independent error of variance s^2 = TAU^2 + (0.8 se)^2 / 2 (between-round term plus the flop part
// that does not cancel between rounds; SE_diff / se median 0.80 at T09 vs T08), the two seats of a group correlated RHO (-0.95,
// measured -0.93 to -0.97); the flop bias shared by all rounds cancels in every quantity v2 uses. D follows the damp step at alpha.
// Alternatives: lag (the target drifts by alpha * LAG s per round, sign fixed per group, so D trails it by about LAG s), swing (T alternates by +/- A s, A 0.68,
// the size that turns -0.5 into -0.74, the r08/r09 average), both with the noise scaled so the total between-round variance is unchanged.
// usage: node stop-v2-sim.js <stop-rNN.json for se> [--reps 4000] [--alpha 0.2]
const V2 = require('./stop-v2.js');
const a = process.argv.slice(2);
const get = (k, d) => { const i = a.indexOf('--' + k); return i < 0 ? d : Number(a[i + 1]); };
const REPS = get('reps', 4000), ALPHA = get('alpha', 0.2), RHO = -0.95, LAG = get('lag', 0.5);
const base = require(require('path').resolve(a[0])).lag.rows;
let seed = 12345; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const gauss = () => { let u = 0; while (u === 0) u = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd()); };
const groups = {}; for (const r of base) (groups[r.group] = groups[r.group] || []).push(r);
function run(kind) {
  const WARM = 30, K = WARM + 4;
  const st = {}; // per group-seat series
  for (const [g, rs] of Object.entries(groups)) {
    const sgn = rnd() < 0.5 ? -1 : 1;
    const e = []; for (let k = 0; k < K; k++) { const x = gauss(), y = RHO * x + Math.sqrt(1 - RHO * RHO) * gauss(); e.push([x, y]); }
    rs.forEach((r, j) => {
      const s = Math.sqrt(V2.TAU ** 2 + (0.8 * r.se) ** 2 / 2);
      const sn = kind === 'swing' ? s / Math.sqrt(1 + 0.68 ** 2) : s;
      const T = [], D = []; let target = 0;
      for (let k = 0; k < K; k++) {
        if (kind === 'lag') target += sgn * (j === 0 ? 1 : -1) * ALPHA * LAG * s; // D trails the drifting target by about LAG s
        let t = target + sn * e[k][j];
        if (kind === 'swing') t += sgn * (j === 0 ? 1 : -1) * 0.68 * sn * (k % 2 ? 1 : -1);
        T.push(t); D.push(k === 0 ? t : D[k - 1] + ALPHA * (t - D[k - 1]));
      }
      st[g + '|' + r.pos] = { r, T, D };
    });
  }
  const rowsAt = (k) => Object.values(st).map(({ r, T, D }) => ({ group: r.group, pos: r.pos, raw: T[k], tablePrev: D[k - 1], d: T[k] - D[k - 1], se: r.se }));
  const K0 = K - 1;
  const ev = (k) => V2.evaluate({ k: rowsAt(k), p1: rowsAt(k - 1), p2: rowsAt(k - 2), look: null, alpha: ALPHA });
  const v = ev(K0); v.prevLagPass = ev(K0 - 1).lagPass; return v;
}
for (const kind of ['noise', 'lag', 'swing']) {
  const c = { V1: 0, V2: 0, V3: 0, V4: 0, lag: 0, two: 0 }, within = [];
  for (let i = 0; i < REPS; i++) { const v = run(kind); for (const x of ['V1', 'V2', 'V3', 'V4']) if (v[x]) c[x]++; if (v.lagPass) c.lag++; if (v.lagPass && v.prevLagPass) c.two++; within.push(v.within); }
  const f = (x) => (100 * x / REPS).toFixed(1);
  within.sort((p, q) => p - q);
  console.log(`${kind}${kind === 'lag' ? ' ' + LAG + ' s' : ''} (alpha ${ALPHA}, ${REPS} reps): pass V1 ${f(c.V1)}% V2 ${f(c.V2)}% V3 ${f(c.V3)}% V4 ${f(c.V4)}% | V1-V4 together ${f(c.lag)}%, two rounds in a row ${f(c.two)}% | within median ${within[REPS >> 1]}`);
}
// B2 alone: one gap per action, N(0, (f sigma)^2) with sigma the model sigma (ideal) or the model sigma times the measured spread of
// own/model ratios (lognormal, sd of log ratio 0.70 from r06 to r09), 120 actions treated as independent (an upper bound on fails).
const look = require(require('path').resolve(a[0])).lookAhead;
for (const spread of [0, 0.7]) {
  let pass = 0;
  for (let i = 0; i < REPS; i++) {
    const f = V2.fAlpha(ALPHA);
    const gaps = look.gaps.map((g) => { const sig = V2.C_TYPE[g.chart.split(':')[0]] * Math.sqrt(Math.max(g.damped, 0) * Math.max(100 - g.damped, 0)) * Math.exp(spread * gauss() - spread * spread / 2);
      return { chart: g.chart, action: g.action, damped: g.damped, gap: f * sig * gauss() }; });
    const rfiGap = Object.fromEntries(Object.entries(V2.SIGMA_RFI).map(([s, sg]) => [s, f * sg * gauss()]));
    const groupsRows = base; // lag part not used here
    const v = V2.evaluate({ k: groupsRows, p1: null, p2: null, look: { gaps, rfiGap }, alpha: ALPHA });
    if (v.B2.pass) pass++;
  }
  console.log(`B2 under noise, sigma spread ${spread}: pass ${(100 * pass / REPS).toFixed(1)}%`);
}
