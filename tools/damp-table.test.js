'use strict';
// Tests for tools/damp-table.js (runDamp, refusals, seed). Run: node tools/damp-table.test.js
// Synthetic samples in a temp dir; the preflop solves are tiny (20 iterations), the table groups are not in the tree.
const fs = require('fs');
const os = require('os');
const path = require('path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'damp-tool-'));
const RZ = require('../lib/realization');
const six = require('../engines/sixmax-preflop');
const { runDamp, runSeed } = require('./damp-table');

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const rejects = async (f, re) => { try { await f(); return false; } catch (e) { return !!e.refusal && re.test(e.message); } };

const SPOT = { stack: 100 }, ITER = 20;
const KEY = six.spotKey(six.normalizeParams(SPOT));
const RANGES = { BTN: { AA: 1, KK: 1 }, BB: { AA: 1, KK: 1 } };
const BOARDS = ['2c7d9h', '3c8dTh'];
const TERMS = { t1: { flop: { ranges: RANGES } } };
function put(dir, evAA, board, ranges = RANGES, createdAt = '2026-12-01T00:00:00Z') {
  RZ.saveSample(KEY, { terminalKey: 't1', board, pot: 10, rangesHash: RZ.rangesHash(ranges), ranges, createdAt,
    solver: { iterations: 100, exploitabilityPctPot: 0.5 }, ev: { BTN: { AhAd: evAA }, BB: {} }, eq: { BTN: { AhAd: 0.8 }, BB: {} }, group: 'G1', oop: 'BB', ip: 'BTN' }, { dir });
}
const R = (d, round) => RZ.loadDampedTable(KEY, { dir: d });
const dirOf = (n) => path.join(TMP, n);
const run = (dir, parent, extra = {}) => runDamp({ spot: SPOT, spotKey: KEY, terminals: TERMS, flops: BOARDS, parent, dir, iterations: ITER, ...extra });

(async () => {
  console.log = ((l) => (...a) => { if (!/^damp |^###/.test(String(a[0]))) l(...a); })(console.log); // hide the convergence lines
  const d = dirOf('a');
  // coverage: 1 of 2 samples is below 0.9
  put(d, 6, BOARDS[0]);
  check('refuses below the minimum coverage, writes nothing', await rejects(() => run(d, { version: null, round: 0 }), /coverage 0\.5/) && !R(d));
  put(d, 6, BOARDS[1]);
  check('refuses a plan without a table field', await rejects(() => run(d, undefined), /no "table" field/));
  check('refuses a damped table the plan did not use', await (async () => { RZ.saveDampedTable(KEY, { round: 1, groups: {} }, { dir: dirOf('x') }); return rejects(() => run(dirOf('x'), { version: null, round: 0 }), /plan used none/); })());

  // first damped round: D = T
  const samplesBefore = RZ.samplesVersion(KEY, { dir: d });
  const r1 = await run(d, { version: null, round: 0 });
  const t1 = R(d);
  const meas1 = RZ.buildGroupTable(KEY, { dir: d, rIp: 1, rOop: 0.88, currentRanges: { t1: RANGES }, onlyCurrent: true }) || { groups: { G1: { BTN: [NaN] } } };
  check('first damped round saves r01 with alpha 1 and D = measured', r1.round === 1 && t1.damped.round === 1 && t1.damped.alpha === 1 && close(t1.groups.G1.BTN[0], meas1.groups.G1.BTN[0]), `R(AA) ${t1.groups.G1.BTN[0]}`);
  check('stores coverage, parent and both RFI rows', t1.damped.coverage === 1 && t1.damped.parent === null && t1.damped.rfi.measured.UTG >= 0 && t1.damped.rfi.damped.BTN >= 0);
  check('the damped file does not change the samples version', RZ.samplesVersion(KEY, { dir: d }) === samplesBefore);

  // second round: new ranges, new samples, parent = r01
  const R2 = { BTN: { AA: 1 }, BB: { AA: 1 } };
  const terms2 = { t1: { flop: { ranges: R2 } } };
  for (const b of BOARDS) put(d, 8, b, R2, '2026-12-02T00:00:00Z'); // the newer sample replaces the old one
  check('refuses a table of another parent', await rejects(() => run(d, { version: 'damped-r01-other', round: 1 }, { terminals: terms2 }), /plan used damped-r01-other/));
  const meas2 = RZ.buildGroupTable(KEY, { dir: d, rIp: 1, rOop: 0.88, currentRanges: { t1: R2 }, onlyCurrent: true });
  const r2 = await run(d, { version: t1.version, round: 1 }, { terminals: terms2 });
  const t2 = R(d);
  const want2 = t1.groups.G1.BTN[0] + 0.5 * (meas2.groups.G1.BTN[0] - t1.groups.G1.BTN[0]);
  check('second round blends: D1 + 0.5 x (T2 - D1)', r2.round === 2 && close(t2.groups.G1.BTN[0], want2) && !close(want2, meas2.groups.G1.BTN[0]), `R(AA) ${t2.groups.G1.BTN[0]}`);
  check('second round has a parent and convergence flags', t2.damped.parent === t1.version && typeof r2.converged === 'boolean' && t2.damped.alpha === 0.5);
  check('never overwrites an existing round', await rejects(() => run(d, { version: t1.version, round: 1 }, { terminals: terms2 }), /plan used|exists/));

  // seed
  const A = dirOf('sa'), B = dirOf('sb'), T = dirOf('target');
  put(A, 6, BOARDS[0]); put(B, 8, BOARDS[0]);
  const s = await runSeed({ spot: SPOT, from: [A, B], round: 3, dir: T, iterations: ITER });
  const ts = RZ.loadDampedTable(KEY, { dir: T });
  const tA = RZ.buildGroupTable(KEY, { dir: A, rIp: 1, rOop: 0.88 }), tB = RZ.buildGroupTable(KEY, { dir: B, rIp: 1, rOop: 0.88 });
  check('seed is the mean of the two folders', s.round === 3 && ts.damped.round === 3 && close(ts.groups.G1.BTN[0], (tA.groups.G1.BTN[0] + tB.groups.G1.BTN[0]) / 2), `R(AA) ${ts.groups.G1.BTN[0]}`);
  check('seed refuses an existing round', await rejects(() => runSeed({ spot: SPOT, from: [A, B], round: 3, dir: T, iterations: ITER }), /never overwritten/));
  console.log(fails ? `\n${fails} FAILED` : '\nall passed');
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
function close(a, b) { return Math.abs(a - b) < 1e-3; }
