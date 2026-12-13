'use strict';
// Stop rule v2 (proposal, results/flopset2/stop-rule-v2-proposal.md). Reported next to the current rule; the current rule stays the
// rule of record until an independent review accepts v2. Every constant below was fixed from r06 to r09 before r10 was measured.
//
// Unit: the group, not the group-seat. The two seats of a group move against each other (corr of z over the 35 groups -0.93 to -0.97
// at r06 to r09), so 70 group-seats carry about 35 independent values. Per group u = (z'_first - z'_second) / 2, first and second
// seat in the order of the group's name, z' = d / sqrt(se^2 + TAU^2), d = avg R of T_k minus avg R of D_{k-1}.
//  V1 at least MIN_WITHIN(n) of the n groups have |u| <= 1 (binomial lower 1% point at p 0.6827).
//  V2 max |u| <= ZMAX(n) (Sidak, 5% familywise, two-sided).
//  V3 lag direction: groups whose u keeps the sign of u_{k-1} <= n/2 + 1.645 sqrt(n)/2; positive u between n/2 -/+ 1.96 sqrt(n)/2.
//  V4 period-2 swing: corr over groups of w_k and w_{k-1} >= R_CRIT(n), w_k = ((T_k - T_{k-1}) / s' first - same second) / 2,
//     s' = sqrt(se^2 + TAU^2) of round k. Independent noise gives -0.5; a swing pushes it lower. R_CRIT: Fisher, lower 2.5%.
//  B2 look-ahead in noise units: |gap| <= max(2.0, Z_B * f(alpha) * sigma) for every chart action, sigma = C_TYPE * sqrt(p (100 - p)),
//     p the damped share; |RFI gap| <= max(0.5, Z_B * f(alpha) * SIGMA_RFI[seat]). f(alpha) = (1 - alpha) sqrt(1 + alpha / (2 - alpha)).
// A round passes v2 when there is no alarm and V1 to V4 pass. B2 is reported but advisory: its noise scale is not measured well enough
// (under noise it passes 86% if the chart-type sigma is exact and 6% if the true sigma spreads as the r06-r09 ratios do; stop-v2-sim.js). Converged under v2: rounds k-1 and k both pass, neither is a
// jump round, same alpha, and the constants were fixed before round k-1 was measured (r10 is the first such round).
const TAU = 0.0255;
const C_TYPE = { 'facing-open': 0.0374, 'facing-3bet': 0.0905 };
const SIGMA_RFI = { UTG: 0.23, HJ: 0.23, CO: 1.42, BTN: 1.09, SB: 1.69 };
const SHARE_FLOOR = 2.0, RFI_FLOOR = 0.5;
const FIXED = { TAU, C_TYPE, SIGMA_RFI, SHARE_FLOOR, RFI_FLOOR, fixedFrom: 'r06 to r09', fixedOn: '2026-12-13' };

function normInvUpper(p) { // z with P(Z > z) = p, Acklam's rational approximation (relative error under 1.2e-9)
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const q0 = 1 - p, pl = 0.02425;
  let x;
  if (q0 < pl) { const q = Math.sqrt(-2 * Math.log(q0)); x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  else if (q0 <= 1 - pl) { const q = q0 - 0.5, r = q * q; x = (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1); }
  else { const q = Math.sqrt(-2 * Math.log(1 - q0)); x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  return x;
}
const sidakZ = (n, fw = 0.05) => normInvUpper((1 - Math.pow(1 - fw, 1 / n)) / 2);
function binomLowerQuantile(n, p, alpha) { // largest m with P(X < m) <= alpha
  let cdf = 0, coef = 1, m = 0;
  for (let k = 0; k <= n; k++) {
    if (k > 0) coef = coef * (n - k + 1) / k;
    const pk = coef * Math.pow(p, k) * Math.pow(1 - p, n - k);
    if (cdf + pk > alpha) { m = k; break; }
    cdf += pk;
  }
  return m;
}
const limits = (n) => ({ n, MIN_WITHIN: binomLowerQuantile(n, 0.6827, 0.01), ZMAX: +sidakZ(n).toFixed(3),
  SAME_MAX: Math.floor(n / 2 + 1.645 * Math.sqrt(n) / 2), POS_MIN: Math.ceil(n / 2 - 1.96 * Math.sqrt(n) / 2), POS_MAX: Math.floor(n / 2 + 1.96 * Math.sqrt(n) / 2),
  R_CRIT: +Math.tanh(Math.atanh(-0.5) - 1.96 / Math.sqrt(n - 3)).toFixed(3) });
const Z_B = +sidakZ(30).toFixed(3); // 30 walked charts
const fAlpha = (alpha) => (1 - alpha) * Math.sqrt(1 + alpha / (2 - alpha));

const seatsOf = (g) => { const m = /^\w+ (\w+) vs (\w+)$/.exec(g); return m ? [m[1], m[2]] : null; };
function groupUnits(rows) { // rows: stop-rNN lag rows {group,pos,raw,tablePrev,d,se}
  const by = {};
  for (const r of rows) (by[r.group] = by[r.group] || {})[r.pos] = r;
  const out = {};
  for (const [g, x] of Object.entries(by)) {
    const s = seatsOf(g); if (!s || !x[s[0]] || !x[s[1]]) continue;
    const zp = (r) => r.d / Math.sqrt(r.se ** 2 + TAU ** 2);
    out[g] = { u: (zp(x[s[0]]) - zp(x[s[1]])) / 2, zFirst: zp(x[s[0]]), zSecond: zp(x[s[1]]), rows: x, seats: s };
  }
  return out;
}
const corr = (a, b) => { const n = a.length, ma = a.reduce((s, x) => s + x, 0) / n, mb = b.reduce((s, x) => s + x, 0) / n; let c = 0, va = 0, vb = 0; for (let i = 0; i < n; i++) { c += (a[i] - ma) * (b[i] - mb); va += (a[i] - ma) ** 2; vb += (b[i] - mb) ** 2; } return c / Math.sqrt(va * vb); };

// k: rows of round k; p1, p2: rows of k-1 and k-2 (or null); look: stop-rNN lookAhead of round k (or null); alpha of D_k.
function evaluate({ k, p1, p2, look, alpha, alarms = [] }) {
  const U = groupUnits(k), names = Object.keys(U).sort(), n = names.length, L = limits(n);
  const us = names.map((g) => U[g].u);
  const within = us.filter((u) => Math.abs(u) <= 1).length, maxU = Math.max(...us.map(Math.abs));
  const worst = names.map((g) => ({ group: g, u: +U[g].u.toFixed(2) })).sort((a, b) => Math.abs(b.u) - Math.abs(a.u)).slice(0, 5);
  const V1 = within >= L.MIN_WITHIN, V2 = maxU <= L.ZMAX;
  let same = null, V3 = null;
  const positive = us.filter((u) => u > 0).length;
  if (p1) { const U1 = groupUnits(p1); const both = names.filter((g) => U1[g]); same = both.filter((g) => Math.sign(U[g].u) === Math.sign(U1[g].u)).length; }
  V3 = (same === null || same <= L.SAME_MAX) && positive >= L.POS_MIN && positive <= L.POS_MAX;
  let swing = null, V4 = null;
  if (p1 && p2) {
    const raw = (rows) => Object.fromEntries(rows.map((r) => [r.group + '|' + r.pos, r.raw]));
    const R0 = raw(k), R1 = raw(p1), R2 = raw(p2), seK = Object.fromEntries(k.map((r) => [r.group + '|' + r.pos, Math.sqrt(r.se ** 2 + TAU ** 2)]));
    const w = (A, B, g) => { const [a, b] = U[g].seats, ka = g + '|' + a, kb = g + '|' + b; return ((A[ka] - B[ka]) / seK[ka] - (A[kb] - B[kb]) / seK[kb]) / 2; };
    const gs = names.filter((g) => U[g].seats.every((s) => R1[g + '|' + s] !== undefined && R2[g + '|' + s] !== undefined));
    const wk = gs.map((g) => w(R0, R1, g)), wk1 = gs.map((g) => w(R1, R2, g));
    const r = corr(wk, wk1), rc = limits(gs.length).R_CRIT;
    swing = { n: gs.length, r: +r.toFixed(3), rCrit: rc, sameSign: gs.filter((_, i) => Math.sign(wk[i]) === Math.sign(wk1[i])).length };
    V4 = r >= rc;
  }
  let B2 = null;
  if (look) {
    const f = fAlpha(alpha);
    const acts = look.gaps.map((g) => { const type = g.chart.split(':')[0], p = g.damped; const sigma = C_TYPE[type] * Math.sqrt(Math.max(p, 0) * Math.max(100 - p, 0));
      const lim = Math.max(SHARE_FLOOR, Z_B * f * sigma); return { chart: g.chart, action: g.action, gap: g.gap, limit: +lim.toFixed(2), ratio: +(Math.abs(g.gap) / lim).toFixed(2) }; });
    acts.sort((a, b) => b.ratio - a.ratio);
    const rfi = Object.entries(look.rfiGap).map(([s, gap]) => { const lim = Math.max(RFI_FLOOR, Z_B * f * SIGMA_RFI[s]); return { seat: s, gap, limit: +lim.toFixed(2), ratio: +(Math.abs(gap) / lim).toFixed(2) }; });
    B2 = { zB: Z_B, f: +f.toFixed(3), over: acts.filter((a) => a.ratio > 1), rfiOver: rfi.filter((r) => r.ratio > 1), worst: acts.slice(0, 5), rfi, pass: acts.every((a) => a.ratio <= 1) && rfi.every((r) => r.ratio <= 1) };
  }
  const lagPass = V1 && V2 && V3 && (V4 === null ? false : V4);
  const pass = !alarms.length && lagPass;
  const passWithB2 = pass && !!B2 && B2.pass;
  return { version: 'v2-proposal', fixed: FIXED, limits: { ...L, Z_B }, groups: n, within, maxAbsU: +maxU.toFixed(2), worst, positive, sameSignAsPrev: same,
    V1, V2, V3, V4, swing, B2, lagPass, pass, passWithB2, seatCorr: +corr(names.map((g) => U[g].zFirst), names.map((g) => U[g].zSecond)).toFixed(3) };
}
function line(v) {
  return `v2 (proposal, not of record): ${v.within} of ${v.groups} groups within 1 (min ${v.limits.MIN_WITHIN}) ${v.V1 ? 'ok' : 'FAIL'}; max |u| ${v.maxAbsU} (limit ${v.limits.ZMAX}) ${v.V2 ? 'ok' : 'FAIL'}; ` +
    `same sign ${v.sameSignAsPrev ?? 'n/a'} (<= ${v.limits.SAME_MAX}), positive ${v.positive} (${v.limits.POS_MIN}-${v.limits.POS_MAX}) ${v.V3 ? 'ok' : 'FAIL'}; ` +
    `swing r ${v.swing ? v.swing.r : 'n/a'} (>= ${v.swing ? v.swing.rCrit : v.limits.R_CRIT}) ${v.V4 === null ? 'n/a' : v.V4 ? 'ok' : 'FAIL'}; ` +
    `-> ${v.pass ? 'pass' : 'fail'}; B2 (advisory) ${v.B2 ? (v.B2.pass ? 'ok' : `over on ${v.B2.over.length} actions, ${v.B2.rfiOver.length} RFI`) : 'n/a'}`;
}
module.exports = { evaluate, line, limits, sidakZ, fAlpha, binomLowerQuantile, FIXED, Z_B, TAU, C_TYPE, SIGMA_RFI };

if (require.main === module) { // retro: node stop-v2.js <rounds dir> 7,8,9
  const path = require('path');
  const dir = path.resolve(process.argv[2]);
  const two = (x) => String(x).padStart(2, '0');
  const rd = (x) => { try { return require(path.join(dir, `stop-r${two(x)}.json`)); } catch { return null; } };
  for (const kk of process.argv[3].split(',').map(Number)) {
    const s = rd(kk), s1 = rd(kk - 1), s2 = rd(kk - 2);
    const v = evaluate({ k: s.lag.rows, p1: s1 && s1.lag.rows, p2: s2 && s2.lag.rows, look: s.lookAhead, alpha: s.alpha, alarms: s.alarms });
    console.log(`r${two(kk)} ` + line(v));
    if (v.B2) console.log(`   B2 worst: ${v.B2.worst.slice(0, 3).map((a) => `${a.chart} ${a.action} ${a.gap}/${a.limit}`).join('; ')}; RFI ${v.B2.rfi.map((r) => `${r.seat} ${r.gap}/${r.limit}`).join(' ')}`);
  }
}
