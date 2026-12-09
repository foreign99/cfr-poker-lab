'use strict';
// Tests for the balanced estimator (lib/realization-balanced.js, option o.estimator of lib/realization.js).
// Run: node lib/realization-balanced.test.js
// Synthetic samples in a temp dir. Also a recorded check that the default estimator is byte-identical to before for the
// three final six-player sample sets (runs only when the data folder exists, see FINAL below).
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'balanced-test-'));
process.env.REALIZATION_SAMPLES_DIR = path.join(TMP, 'samples');
const RZ = require('./realization');
const B = require('./realization-balanced');

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const close = (a, b, e = 1e-3) => Math.abs(a - b) < e;
const throws = (f, re) => { try { f(); return false; } catch (e) { return re ? re.test(e.message) : true; } };
const I = B.HAND_INDEX;
const KEY = 'balanced-spot';
const clamp = (x) => Math.min(3, Math.max(0.2, x));
const STRATA_ONLY = { name: 'balanced', smooth: 0, fill: false };
const crypto2 = crypto;

// One sample: one group, IP seat ip, OOP seat 'BB', one combo of one hand class. ev = R x pot x eq, so R is what we set.
function sample({ board, hand, combo, R, ip = 'BTN', group = 'G', ranges = null }) {
  const rg = ranges || { [hand]: 1 };
  return { terminalKey: 't1', board, pot: 10, rangesHash: RZ.rangesHash({ [ip]: rg, BB: rg }), ranges: { [ip]: rg, BB: rg }, createdAt: '2026-12-01T00:00:00Z',
    solver: { iterations: 100, exploitabilityPctPot: 0.5 }, ev: { [ip]: { [combo]: R * 10 * 0.5 }, BB: {} }, eq: { [ip]: { [combo]: 0.5 }, BB: {} }, group, oop: 'BB', ip };
}
const opts = (dir, extra = {}) => ({ dir, rIp: 1, rOop: 0.88, mixK: 0, ...extra }); // mixK 0: m = 1, R = the measured value
const save = (dir, list) => list.forEach((s) => RZ.saveSample(KEY, s, { dir }));

// All boards rainbow, unpaired, high card T or J: one texture group, so texture weights do not matter here.
const HIT_87 = ['Td8c3h', 'Tc7d2h', 'Th8s4c', 'Jd7c5h', 'Ts8d2c', 'Jc8h3d', 'Td7s4c', 'Jh7d6s']; // pair a rank of 87s
const MISS_87 = ['Jd9c4h', 'Th9s5d', 'Jc6d3s', 'Td6c2h']; // do not
check('test boards share one texture group', new Set([...HIT_87, ...MISS_87].map((b) => RZ.texGroup(b))).size === 1, RZ.texGroup(HIT_87[0]));

// ---- strata: known hit/miss split ----
const p87 = 1 - (44 * 43 * 42) / (50 * 49 * 48); // true share of flops that pair 87s (card removal)
check('true hit shares: 0.324 unpaired, 0.118 pairs', close(B.HIT_OTHER, 0.3243, 1e-3) && close(B.HIT_PAIR, 0.1176, 1e-3) && close(B.HIT_OTHER, p87, 1e-9));
const dirA = path.join(TMP, 'a');
save(dirA, [...HIT_87.map((b) => sample({ board: b, hand: '87s', combo: '8h7h', R: 1.1 })), ...MISS_87.slice(0, 2).map((b) => sample({ board: b, hand: '87s', combo: '8h7h', R: 1.7 }))]);
{
  const trueR = p87 * 1.1 + (1 - p87) * 1.7;
  const pooled = RZ.buildGroupTable(KEY, opts(dirA)).groups.G.BTN[I['87s']];
  const bal = RZ.buildGroupTable(KEY, opts(dirA, { estimator: STRATA_ONLY })).groups.G.BTN[I['87s']];
  check('strata: default pooled value is the biased sample mean (8 hit, 2 miss flops)', close(pooled, 0.8 * 1.1 + 0.2 * 1.7), String(pooled));
  check('strata: reweighting to the true hit share recovers the true value', close(bal, trueR), `${bal} vs ${trueR.toFixed(4)}`);
}
{
  // a side with fewer than 2 flops is left alone (pooled value)
  const dirB = path.join(TMP, 'b');
  save(dirB, [...HIT_87.map((b) => sample({ board: b, hand: '87s', combo: '8h7h', R: 1.1 })), sample({ board: MISS_87[0], hand: '87s', combo: '8h7h', R: 1.7 })]);
  const pooled = RZ.buildGroupTable(KEY, opts(dirB)).groups.G.BTN[I['87s']];
  const bal = RZ.buildGroupTable(KEY, opts(dirB, { estimator: STRATA_ONLY })).groups.G.BTN[I['87s']];
  check('strata: one miss flop is too few, the pooled value stays', close(bal, pooled) && close(pooled, (8 * 1.1 + 1.7) / 9));
  const lowered = RZ.buildGroupTable(KEY, opts(dirB, { estimator: { ...STRATA_ONLY, minSide: 1 } })).groups.G.BTN[I['87s']];
  check('strata: minSide is a parameter (1 lets the single miss flop count)', close(lowered, p87 * 1.1 + (1 - p87) * 1.7));
}
{
  // pairs use their own share (0.118): KK with sets on 3 of 10 flops
  const dirP = path.join(TMP, 'p');
  const hits = ['Kd8c3h', 'Kc7d2h', 'Kh9s4c'], miss = ['Jd9c4h', 'Th9s5d', 'Jc6d3s', 'Td6c2h', 'Jd8c3h', 'Tc7d2s', 'Th8s4c'];
  save(dirP, [...hits.map((b) => sample({ board: b, hand: 'KK', combo: 'KhKd', R: 1.6 })), ...miss.map((b) => sample({ board: b, hand: 'KK', combo: 'KhKd', R: 1.2 }))]);
  const bal = RZ.buildGroupTable(KEY, opts(dirP, { estimator: STRATA_ONLY })).groups.G.BTN[I.KK];
  check('strata: a pair is reweighted to 0.118', close(bal, B.HIT_PAIR * 1.6 + (1 - B.HIT_PAIR) * 1.2, 2e-3), String(bal));
}

{
  // per-combo weights: a pocket pair has 3 live combos on a set flop and 6 on a miss; known answer p x 1.6 + (1 - p) x 1.2
  const dirC = path.join(TMP, 'pc');
  const KK6 = ['KcKd', 'KcKh', 'KcKs', 'KdKh', 'KdKs', 'KhKs'];
  const pairSample = (board, R) => {
    const live = KK6.filter((cb) => ![cb.slice(0, 2), cb.slice(2)].some((c) => board.includes(c)));
    const x = sample({ board, hand: 'KK', combo: live[0], R });
    for (const cb of live) { x.ev.BTN[cb] = R * 10 * 0.5; x.eq.BTN[cb] = 0.5; }
    return { x, n: live.length };
  };
  const set = ['Ks8c3h', 'Kd7h2c'].map((b) => pairSample(b, 1.6)), miss = ['Jd9c4h', 'Th9s5d'].map((b) => pairSample(b, 1.2));
  save(dirC, [...set, ...miss].map((y) => y.x));
  check('per combo: the synthetic flops have 3 live combos on a set flop and 6 on a miss', set.every((y) => y.n === 3) && miss.every((y) => y.n === 6));
  const got = RZ.buildGroupTable(KEY, opts(dirC, { estimator: STRATA_ONLY })).groups.G.BTN[I.KK];
  const want = B.HIT_PAIR * 1.6 + (1 - B.HIT_PAIR) * 1.2, perFlop = (B.HIT_PAIR * 3 * 1.6 + (1 - B.HIT_PAIR) * 6 * 1.2) / (B.HIT_PAIR * 3 + (1 - B.HIT_PAIR) * 6);
  check('per combo: pair value equals the per-combo formula, not the per-flop one', close(got, want, 2e-4) && !close(got, perFlop, 2e-3), `${got} want ${want.toFixed(4)} per flop would be ${perFlop.toFixed(4)}`);
}

// ---- smoothing ----
const flat = (v) => new Array(169).fill(v);
const all = new Array(169).fill(1);
const SPEC = B.estimatorSpec('balanced');
{
  const out = B.smoothClasses(flat(1.2), all, SPEC, clamp);
  check('smooth: a perfectly smooth (flat) table is unchanged', out.R.every((x) => x === 1.2) && out.fill.every((x) => x === 0));
  const R = flat(1.0); R[I['87s']] = 1.5;
  const sm = B.smoothClasses(R, all, SPEC, clamp);
  const nbs = B.neighbours('87s').map((h) => sm.R[I[h]]);
  check('smooth: a single outlier is pulled halfway to its neighbours', close(sm.R[I['87s']], 1.25) && sm.R[I['87s']] < 1.5 && sm.R[I['87s']] > 1.0, String(sm.R[I['87s']]));
  check('smooth: its neighbours move towards it, the rest stay', nbs.every((x) => x > 1.0 && x < 1.25) && close(sm.R[I['AKo']], 1.0, 1e-9) && close(sm.R[I['22']], 1.0, 1e-9));
  check('smooth: inputs are not changed', R[I['87s']] === 1.5 && all.every((x) => x === 1));
  check('neighbours of 87s: kicker -1 (86s) and high card +1 (97s); the other two would be pairs or reversed hands', B.neighbours('87s').slice().sort().join() === '86s,97s', B.neighbours('87s').join());
  check('neighbours of T9o: T8o and J9o', B.neighbours('T9o').slice().sort().join() === 'J9o,T8o', B.neighbours('T9o').join());
  check('neighbours of J7s: four hands', B.neighbours('J7s').slice().sort().join() === 'J6s,J8s,Q7s,T7s', B.neighbours('J7s').join());
  check('neighbours of a pair and of the edges', B.neighbours('22').join() === '33' && B.neighbours('AA').join() === 'KK' && B.neighbours('TT').slice().sort().join() === '99,JJ' && B.neighbours('32s').join() === '42s' && B.neighbours('AKs').join() === 'AQs');
}

// ---- never-measured classes ----
{
  // 75s and 86s measured at 1.4 and 1.0, 76s never measured; 76s sits between them (neighbours: 75s and 86s)
  const dirU = path.join(TMP, 'u');
  const bs = [...HIT_87, ...MISS_87];
  const both = (b) => { const x = sample({ board: b, hand: '75s', combo: '7c5c', R: 1.4, ranges: { '75s': 1, '86s': 1 } }); x.ev.BTN['8s6s'] = 1.0 * 10 * 0.25; x.eq.BTN['8s6s'] = 0.25; return x; };
  save(dirU, bs.map(both));
  const plain = RZ.buildGroupTable(KEY, opts(dirU)).groups.G, bal = RZ.buildGroupTable(KEY, opts(dirU, { estimator: STRATA_ONLY })).groups.G, full = RZ.buildGroupTable(KEY, opts(dirU, { estimator: 'balanced' })).groups.G;
  const c = I['76s'];
  check('unmeasured: 75s and 86s are measured, 76s is not', plain.BTNmeas[I['75s']] === 1 && plain.BTNmeas[I['86s']] === 1 && plain.BTNmeas[c] === 0);
  check('unmeasured: by default 76s sits at the group average', close(plain.BTN[c], plain.BTNavg, 1e-4), `${plain.BTN[c]} avg ${plain.BTNavg}`);
  check('unmeasured: with the option 76s takes the mean of its measured neighbours', close(full.BTN[c], (full.BTN[I['75s']] + full.BTN[I['86s']]) / 2, 0.15) && !close(full.BTN[c], full.BTNavg, 0.02), `${full.BTN[c]} avg ${full.BTNavg}`);
  check('unmeasured: it is flagged as filled, not as measured; the group average still exists', full.BTNfill[c] === 1 && full.BTNmeas[c] === 0 && close(full.BTNavg, plain.BTNavg, 1e-9));
  check('unmeasured: smoothing is off in the strata-only spec, so no fill there', bal.BTNfill.every((x) => x === 0) && close(bal.BTN[c], bal.BTNavg, 1e-4));
  // an unmeasured class with no measured neighbour keeps the group average
  check('unmeasured: no measured neighbour keeps the group average', close(full.BTN[I['AA']], full.BTNavg, 1e-4) && full.BTNfill[I['AA']] === 0);
  // exact value of the fill: neighbours are 75s (measured 1.4 -> smoothed) and 86s; fill uses their values before smoothing
  const plainMean = (plain.BTN[I['75s']] + plain.BTN[I['86s']]) / 2;
  check('unmeasured: the fill equals the mean of the neighbours\' own (pre-smoothing) values', close(full.BTN[c], +clamp(plainMean).toFixed(4), 2e-3), `${full.BTN[c]} vs ${plainMean}`);
}

{
  // iterated fill: AKs measured; AQs, AJs, ATs are a chain of never-measured classes next to it
  const measured = flat(0); measured[I.AKs] = 1;
  const R = flat(1.0); R[I.AKs] = 1.6;
  const one = B.smoothClasses(R, measured, { ...SPEC, fillPasses: 0 }, clamp), three = B.smoothClasses(R, measured, SPEC, clamp);
  const chain = ['AQs', 'AJs', 'ATs', 'A9s', 'A8s'].map((h) => [one.fill[I[h]], three.fill[I[h]], three.R[I[h]]]);
  check('fill: the class next to a measured one is filled at once, with no passes', one.fill[I.AQs] === 1 && one.fill[I.AJs] === 0 && one.R[I.AQs] === 1.6);
  check('fill: after the first step, three passes fill a chain of three more classes; the next keeps the group average', chain.slice(0, 4).every((c) => c[1] === 1) && chain[4][1] === 0, JSON.stringify(chain));
  check('fill: filled classes take the mean of measured or already filled neighbours', chain.slice(0, 4).every((c) => close(c[2], 1.6)));
  const two = B.smoothClasses(R, measured, { ...SPEC, fillPasses: 1 }, clamp);
  check('fill: fillPasses limits the passes', two.fill[I.AJs] === 1 && two.fill[I.ATs] === 0);
  const diag = flat(0); diag[I['76s']] = 1;
  check('fill: the connector diagonal counts as a neighbour', B.smoothClasses(flat(1), diag, SPEC, clamp).fill[I['87s']] === 1 && B.smoothClasses(flat(1), diag, SPEC, clamp).fill[I['65s']] === 1);
  check('fill: pairs and edges: wideNeighbours of 87s', B.wideNeighbours('87s').slice().sort().join() === '76s,86s,97s,98s');
}

// ---- estimator recorded; default unchanged; nine seat names ----
{
  const dirS = path.join(TMP, 's');
  save(dirS, [...HIT_87.map((b) => sample({ board: b, hand: '87s', combo: '8h7h', R: 1.1 }))]);
  const t0 = RZ.buildGroupTable(KEY, opts(dirS)), t1 = RZ.buildGroupTable(KEY, opts(dirS, { estimator: 'balanced' }));
  check('recorded: the table names the estimator and its parameters', t1.estimator && t1.estimator.name === 'balanced' && t1.estimator.minSide === 2 && t1.estimator.smooth === 0.5 && t1.estimator.fill === true && t1.estimator.version === 2 && t1.estimator.fillPasses === 3);
  check('default: no estimator field, no fill flags, plain version', t0.estimator === undefined && t0.groups.G.BTNfill === undefined && t0.version === RZ.samplesVersion(KEY, { dir: dirS }));
  check('recorded: another version string, so caches never mix the two tables', t1.version !== t0.version && t1.version.startsWith(t0.version));
  check('default: explicit "plain" or null is the default', JSON.stringify(RZ.buildGroupTable(KEY, opts(dirS, { estimator: 'plain' })).groups) === JSON.stringify(t0.groups) && JSON.stringify(RZ.buildGroupTable(KEY, opts(dirS, { estimator: null })).groups) === JSON.stringify(t0.groups));
  check('estimator spec: unknown names and bad parameters throw', throws(() => B.estimatorSpec('fancy'), /unknown estimator/) && throws(() => B.estimatorSpec({ name: 'balanced', smooth: 2 }), /smooth/) && throws(() => B.estimatorSpec({ name: 'balanced', minSide: 0 }), /minSide/));
  // nine seats: names with a plus sign work like any other
  const dir9 = path.join(TMP, 'nine');
  const nine = (b, R) => sample({ board: b, hand: '87s', combo: '8h7h', R, ip: 'UTG+1', group: 'SRP UTG+1 vs BB' });
  save(dir9, [...HIT_87.map((b) => nine(b, 1.1)), ...MISS_87.slice(0, 2).map((b) => nine(b, 1.7))]);
  const g9 = RZ.buildGroupTable(KEY, opts(dir9, { estimator: STRATA_ONLY })).groups['SRP UTG+1 vs BB'];
  check('nine seats: seat "UTG+1" as IP: the strata value is the true value', g9.ip === 'UTG+1' && close(g9['UTG+1'][I['87s']], p87 * 1.1 + (1 - p87) * 1.7));
  const f9 = RZ.buildGroupTable(KEY, opts(dir9, { estimator: 'balanced' })).groups['SRP UTG+1 vs BB'];
  check('nine seats: smoothing and fill flags exist under the seat name', f9['UTG+1fill'].length === 169 && f9['UTG+1meas'][I['87s']] === 1);
}

// ---- damping ----
{
  const mkT = (R, meas, fillArr, estimator) => ({ key: KEY, ...(estimator ? { estimator } : {}), groups: { G: { ip: 'BTN', oop: 'BB', n: 20, m: 0.8, terminals: 1, BTN: R, BTNavg: 1, BTNmeas: meas, ...(fillArr ? { BTNfill: fillArr } : {}), BB: flat(0.9), BBavg: 0.9, BBmeas: flat(0) } }, counts: {} });
  const meas1 = flat(0); meas1[I.AA] = 1;
  const fill1 = flat(0); fill1[I['76s']] = 1;
  const Rn = flat(1.0), Rt = flat(0.5); Rt[I['76s']] = 0.9;
  const prev = mkT(Rn, meas1, flat(0), SPEC), now = mkT(Rt, meas1, fill1, SPEC);
  const D = RZ.dampGroupTables(prev, now, 0.5);
  check('damp: estimator is kept in the result', D.estimator && D.estimator.name === 'balanced');
  check('damp: a class filled from neighbours now (never measured before) takes the filled value, not the old average', D.groups.G.BTN[I['76s']] === 0.9 && D.groups.G.BTNfill[I['76s']] === 1 && D.groups.G.BTNmeas[I['76s']] === 0);
  const D2 = RZ.dampGroupTables(D, mkT(flat(0.7), meas1, fill1, SPEC), 0.5);
  check('damp: filled in both rounds: blends', close(D2.groups.G.BTN[I['76s']], 0.8, 1e-4));
  check('damp: a class neither measured nor filled keeps the old value', D.groups.G.BTN[I['AKo']] === 1.0);
  check('damp: balanced and default tables never blend', throws(() => RZ.dampGroupTables(mkT(Rn, meas1, null, null), now, 0.5), /estimator mismatch/) && throws(() => RZ.dampGroupTables(prev, mkT(Rt, meas1, null, null), 0.5), /estimator mismatch/));
  check('damp: the default path has no estimator or fill fields', (() => { const x = RZ.dampGroupTables(mkT(Rn, meas1), mkT(Rt, meas1), 0.5); return x.estimator === undefined && x.groups.G.BTNfill === undefined; })());
  // save and load keep the estimator; default files keep their old shape
  const dir = path.join(TMP, 'damped');
  RZ.saveDampedTable(KEY, { round: 1, groups: D.groups, estimator: SPEC }, { dir });
  RZ.saveDampedTable(KEY, { round: 2, groups: D.groups }, { dir });
  const f1 = JSON.parse(fs.readFileSync(path.join(dir, KEY, 'damped', 'r01.json'), 'utf8')), f2 = JSON.parse(fs.readFileSync(path.join(dir, KEY, 'damped', 'r02.json'), 'utf8'));
  check('save: the estimator is written only when set', f1.estimator && f1.estimator.name === 'balanced' && !('estimator' in f2));
  fs.rmSync(path.join(dir, KEY, 'damped', 'r02.json'));
  check('load: the estimator comes back', RZ.loadDampedTable(KEY, { dir }).estimator.minSide === 2);
}

// ---- rebalanceDamped on synthetic data: strata step moves a class by m x (R_reweighted - R_pooled), then smoothing ----
{
  const dirR = path.join(TMP, 'rb');
  save(dirR, [...HIT_87.map((b) => sample({ board: b, hand: '87s', combo: '8h7h', R: 1.1 })), ...MISS_87.slice(0, 2).map((b) => sample({ board: b, hand: '87s', combo: '8h7h', R: 1.7 }))]);
  const meas = flat(0); meas[I['87s']] = 1;
  const D0 = { key: KEY, alpha: 0.5, damped: { round: 3, alpha: 0.5 }, groups: { G: { ip: 'BTN', oop: 'BB', n: 10, m: 0.8, terminals: 1, BTN: flat(1.0), BTNavg: 1, BTNmeas: meas, BB: flat(0.9), BBavg: 0.9, BBmeas: flat(0) } }, counts: {} };
  D0.groups.G.BTN[I['87s']] = 1.2;
  const out = RZ.rebalanceDamped(KEY, D0, opts(dirR, { mixK: undefined }));
  const m = 10 / 15, trueR = p87 * 1.1 + (1 - p87) * 1.7, pooled = 0.8 * 1.1 + 0.2 * 1.7;
  check('rebalance: a measured class moves by m x (reweighted - pooled)', close(out.groups.G.BTN[I['87s']], 1.2 + m * (trueR - pooled), 2e-3), `${out.groups.G.BTN[I['87s']]} vs ${(1.2 + m * (trueR - pooled)).toFixed(4)}`);
  check('rebalance: input untouched, estimator set, unmeasured classes without neighbours unchanged', D0.groups.G.BTN[I['87s']] === 1.2 && out.estimator.name === 'balanced' && out.groups.G.BTN[I.AA] === 1.0);
  check('rebalance: refuses a table that has an estimator already', throws(() => RZ.rebalanceDamped(KEY, { ...D0, estimator: SPEC }, opts(dirR)), /already uses/));
}

// ---- real data (runs only when the final data folder exists) ----
// Hashes of the R arrays ([ip, oop] per group) of the reviewer's corrected variant (scripts	9\est-variants.js with perCombo and
// fillRule 'iter', built with the library of commit dcc7433), for the damped tables r06 (2bb), r07 (2.5bb), r04 (3bb).
const REVIEW_REF = { '6max-599a8e5128d0': '9577972cc5fb72746b1450829c30957e58440098', '6max-2aff7447f57e': '231fa5b3f80f32644126dfb5f790933a7601f09a', '6max-5e3d3527a840': 'b3c65152eb1f9aa9385e72ded7ea412b3ea5453f' };
const FINAL_DIR = 'C:/Projects/sandbox/preflop-trial/results/final/data/realization-samples';
if (fs.existsSync(FINAL_DIR)) {
  const seeds = {};
  for (const [key, hash] of Object.entries(REVIEW_REF)) {
    const seed = RZ.rebalanceDamped(key, RZ.loadDampedTable(key, { dir: FINAL_DIR }), { dir: FINAL_DIR, rIp: 1, rOop: 0.88 });
    seeds[key] = seed;
    const r = {};
    for (const [n, x] of Object.entries(seed.groups)) r[n] = [x[x.ip], x[x.oop]];
    check(`reviewer's corrected variant: ${key} reseed equals it exactly (per-combo weights, iterated fill)`, crypto.createHash('sha1').update(JSON.stringify(r)).digest('hex') === hash);
  }
  const g2 = seeds['6max-599a8e5128d0'].groups['SRP BTN vs BB'], g3 = seeds['6max-5e3d3527a840'].groups['SRP BB vs SB'];
  check('real data: 2bb BTN 54s in "SRP BTN vs BB" is filled (was the group average 1.074)', g2.BTNfill[I['54s']] === 1 && g2.BTN[I['54s']] > 1.2, String(g2.BTN[I['54s']]));
  check('real data: 3bb SB 76s in "SRP BB vs SB" is filled (was 0.892)', g3.SBfill[I['76s']] === 1 && g3.SB[I['76s']] > 0.95, String(g3.SB[I['76s']]));
} else console.log(`SKIP  real data checks: ${FINAL_DIR} not found`);

// ---- default path byte-identical (recorded) ----
// Hashes of JSON.stringify(buildGroupTable(key, { dir, rIp: 1, rOop: 0.88 })) without builtAt, from the code before the estimator option
// (commit 41ff314), for the final six-player sample sets of 2bb, 2.5bb and 3bb.
const FINAL = 'C:/Projects/sandbox/preflop-trial/results/final/data/realization-samples';
const RECORDED = { '6max-2aff7447f57e': '439ab8fc71d07c3ca5cbe51a72a94267d4ff925f', '6max-599a8e5128d0': '82c58f32904319052165e3b0e8fed2eeb730ba12', '6max-5e3d3527a840': '7bddd6f3e4fdca91a6a2c00d0579e90e57021c9b' };
if (fs.existsSync(FINAL)) {
  for (const [key, hash] of Object.entries(RECORDED)) {
    const t = RZ.buildGroupTable(key, { dir: FINAL, rIp: 1, rOop: 0.88 });
    delete t.builtAt;
    check(`default off: buildGroupTable of ${key} is byte-identical to the recorded output`, crypto.createHash('sha1').update(JSON.stringify(t)).digest('hex') === hash);
  }
  // a preset that sets the estimator does not change what an explicit default asks for
  for (const [key, hash] of Object.entries(RECORDED)) for (const est of [null, 'plain', undefined]) {
    const t = RZ.buildGroupTable(key, { dir: FINAL, rIp: 1, rOop: 0.88, estimator: est });
    delete t.builtAt;
    check(`default asked for explicitly (${est}): ${key} still byte-identical`, crypto.createHash('sha1').update(JSON.stringify(t)).digest('hex') === hash);
  }
} else console.log(`SKIP  default-off byte identity: ${FINAL} not found`);

fs.rmSync(TMP, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
