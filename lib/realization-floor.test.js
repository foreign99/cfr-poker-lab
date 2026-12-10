'use strict';
// Tests for the floor weight (lib/realization.js floorRanges, makeSample floor, poolR). Run: node lib/realization-floor.test.js
// A class outside a range is solved at a small floor weight so it is measured every round; without a floor the damped
// table keeps the value it had when the class left the range. Synthetic samples in a temp dir.
const fs = require('fs');
const os = require('os');
const path = require('path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'floor-test-'));
process.env.REALIZATION_SAMPLES_DIR = path.join(TMP, 'samples');
const RZ = require('./realization');
const { N, className } = require('./equity');

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const close = (a, b, e = 1e-4) => Math.abs(a - b) < e;
const throws = (f) => { try { f(); return false; } catch (e) { return true; } };
const cls = (n) => { for (let i = 0; i < N; i++) if (className(i) === n) return i; };
const iAA = cls('AA'), i72 = cls('72o'), i73 = cls('73o');

// ---- floorRanges ----
const R = { BTN: { AA: 1, KK: 0.5 }, BB: { QQ: 0.2 } };
check('floorRanges: floor 0 or missing returns the same object', RZ.floorRanges(R, 0) === R && RZ.floorRanges(R) === R && RZ.floorRanges(R, -1) === R);
const F = RZ.floorRanges(R, 0.01);
check('floorRanges: every class outside a range gets the floor, range weights stay',
  Object.keys(F.BTN).length === N && Object.keys(F.BB).length === N && F.BTN.AA === 1 && F.BTN.KK === 0.5 && F.BB.QQ === 0.2 && F.BTN['72o'] === 0.01 && F.BB.AA === 0.01);
check('floorRanges: input not changed', Object.keys(R.BTN).length === 2 && Object.keys(R.BB).length === 1);
check('floorRanges: refuses a floor of 0.05 or more', throws(() => RZ.floorRanges(R, 0.05)));

// ---- makeSample ----
const stats = { iterations: 50, exploitabilityPctPot: 0.5, rootEv: { oop: { KhKd: 3 }, ip: { AhAd: 6 } }, rootEq: { oop: { KhKd: 0.4 }, ip: { AhAd: 0.8 } } };
const base = { terminalKey: 't1', board: '2c7d9h', pot: 10, ranges: { BTN: { AA: 1 }, BB: { KK: 1 } }, stats, oop: 'BB', ip: 'BTN', group: 'G1', createdAt: '2026-12-01T00:00:00Z' };
const s0 = RZ.makeSample(base), s00 = RZ.makeSample({ ...base, floor: 0 }), s1 = RZ.makeSample({ ...base, floor: 0.01 });
check('makeSample: no floor field without a floor (same bytes as before)', !('floor' in s0) && JSON.stringify(s0) === JSON.stringify(s00));
check('makeSample: floor recorded, ranges and ranges hash are the terminal\'s own', s1.floor === 0.01 && s1.rangesHash === s0.rangesHash && JSON.stringify(s1.ranges) === JSON.stringify(s0.ranges));

// ---- poolR with floor samples ----
// BTN range {AA: 1}. The solve also returned 72o (floored). R(AA) = 6 / (10 x 0.8) = 0.75, R(72o) = 2 / (10 x 0.4) = 0.5.
function sample({ term = 't1', board = '2c7d9h', floor, ev72 = 2, evAA = 6 }) {
  const s = { terminalKey: term, board, pot: 10, ranges: { BTN: { AA: 1 }, BB: { KK: 1 } }, createdAt: '2026-12-01T00:00:00Z',
    solver: { iterations: 50, exploitabilityPctPot: 0.5 }, group: 'G1', oop: 'BB', ip: 'BTN',
    ev: { BTN: { AhAd: evAA, '7h2c': ev72 }, BB: { KhKd: 3 } }, eq: { BTN: { AhAd: 0.8, '7h2c': 0.4 }, BB: { KhKd: 0.4 } } };
  s.rangesHash = RZ.rangesHash(s.ranges);
  if (floor) s.floor = floor;
  return s;
}
const opts = (dir) => ({ dir, rIp: 1, rOop: 0.88, mixK: 0 });
const dirN = path.join(TMP, 'nofloor'), dirF = path.join(TMP, 'floor');
RZ.saveSample('k', sample({}), { dir: dirN });
RZ.saveSample('k', sample({ floor: 0.01 }), { dir: dirF });
const gN = RZ.buildGroupTable('k', opts(dirN)).groups.G1, gF = RZ.buildGroupTable('k', opts(dirF)).groups.G1;
check('no floor field: a class outside the range is ignored even if the solve returned it (old behaviour)', gN.BTNmeas[i72] === 0 && gN.BTN[i72] === gN.BTNavg);
check('floor field: the class outside the range is measured with its own value', gF.BTNmeas[i72] === 1 && close(gF.BTN[i72], 0.5), String(gF.BTN[i72]));
check('floor field: in-range class and group average are those of the range alone', close(gF.BTN[iAA], 0.75) && gF.BTNavg === gN.BTNavg && gF.BTNavg === 0.75);
check('floor field: a class the solve did not return stays unmeasured', gF.BTNmeas[i73] === 0);
// Value of the floor class does not depend on the floor weight (per-class ratio).
const dirF2 = path.join(TMP, 'floor2');
RZ.saveSample('k', sample({ floor: 0.001 }), { dir: dirF2 });
check('floor weight size does not change the floor class value', close(RZ.buildGroupTable('k', opts(dirF2)).groups.G1.BTN[i72], 0.5));
// Balanced estimator: floor classes count as measured, so they are not filled from neighbours.
const gB = RZ.buildGroupTable('k', { ...opts(dirF), estimator: 'balanced' }).groups.G1;
check('balanced: floor class measured, not a fill', gB.BTNmeas[i72] === 1 && gB.BTNfill[i72] === 0);

// ---- the stale case end to end: dampGroupTables ----
// Previous damped table measured 72o long ago at 0.3; the class has left the range since.
const T = (g) => ({ key: 'k', groups: { G1: g }, counts: {} });
const prevG = JSON.parse(JSON.stringify(gN)); prevG.BTN[i72] = 0.3; prevG.BTNmeas[i72] = 1;
const Dno = RZ.dampGroupTables(T(prevG), T(gN), 0.25).groups.G1;
const Dfl = RZ.dampGroupTables(T(prevG), T(gF), 0.25).groups.G1;
check('without a floor the stale class keeps its old value', Dno.BTN[i72] === 0.3);
check('with a floor the stale class moves alpha of the way to its new measurement', close(Dfl.BTN[i72], 0.3 + 0.25 * (0.5 - 0.3)), String(Dfl.BTN[i72]));
check('with a floor the in-range class blends as before', Dfl.BTN[iAA] === Dno.BTN[iAA]);

// ---- fresh: first floored round, out-of-range classes take the measured value without a blend ----
const Dfr = RZ.dampGroupTables(T(prevG), T(gF), 0.25, { fresh: { G1: { BTN: [i72, i73] } } }).groups.G1;
check('fresh: the out-of-range class takes its new measurement', Dfr.BTN[i72] === gF.BTN[i72] && close(Dfr.BTN[i72], 0.5));
check('fresh: a fresh class the round did not measure keeps the old value', Dfr.BTN[i73] === Dfl.BTN[i73]);
check('fresh: every other class as without it', Dfr.BTN.every((v, c) => c === i72 || v === Dfl.BTN[c]) && JSON.stringify(Dfr.BB) === JSON.stringify(Dfl.BB));
check('fresh: none given = same bytes as the three-argument call',
  JSON.stringify(RZ.dampGroupTables(T(prevG), T(gF), 0.25, {})) === JSON.stringify(RZ.dampGroupTables(T(prevG), T(gF), 0.25))
  && JSON.stringify(RZ.dampGroupTables(T(prevG), T(gF), 0.25, { fresh: { OTHER: { BTN: [i72] } } })) === JSON.stringify(RZ.dampGroupTables(T(prevG), T(gF), 0.25)));

// ---- damp-table: the fresh sets come from the plan's ranges, and need a floor ----
const { freshOutOfRange } = require('../tools/damp-table');
const terms = { k1: { group: 'G1', flop: { oop: 'BB', ip: 'BTN', ranges: { BTN: { AA: 1, '72o': 0 }, BB: { KK: 1 } } } } };
const fr = freshOutOfRange(terms, 0.005);
check('freshOutOfRange: every class without weight in the round\'s range, per group and seat', fr.fresh.G1.BTN.length === N - 1 && fr.fresh.G1.BTN.includes(i72) && !fr.fresh.G1.BTN.includes(iAA)
  && fr.fresh.G1.BB.length === N - 1 && fr.count === 2 * (N - 1));
check('freshOutOfRange: refused without a floor', throws(() => freshOutOfRange(terms, 0)) && throws(() => freshOutOfRange(terms, undefined)));

fs.rmSync(TMP, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
