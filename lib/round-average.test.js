'use strict';
// Tests for round averaging (lib/round-average.js) and its use in tools/damp-table.js. Run: node lib/round-average.test.js
// Synthetic samples in a temp dir; the preflop solves are tiny (20 iterations).
const fs = require('fs');
const os = require('os');
const path = require('path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'round-average-'));
process.env.REALIZATION_SAMPLES_DIR = path.join(TMP, 'samples');
const RZ = require('./realization');
const A = require('./round-average');
const T6 = require('../engines/sixmax-preflop/tree');
const { runDamp } = require('../tools/damp-table');
const { N, className } = require('./equity');

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const close = (a, b, e = 1e-4) => Math.abs(a - b) < e;
const throws = (f, re) => { try { f(); return false; } catch (e) { return re.test(e.message); } };
const rejects = async (f, re) => { try { await f(); return false; } catch (e) { return !!e.refusal && re.test(e.message); } };
const cls = (n) => { for (let i = 0; i < N; i++) if (className(i) === n) return i; };
const iAA = cls('AA'), iKK = cls('KK'), iQQ = cls('QQ');

// ---- spec and ranges ----
check('spec: none by default, own-weight by name or object, anything else throws', A.averageSpec(undefined) === null && A.averageSpec('own-weight').name === 'own-weight'
  && A.averageSpec({ name: 'own-weight', version: 1 }).version === 1 && throws(() => A.averageSpec('equal'), /unknown round average/));
{
  const m = A.mixRanges({ BTN: { AA: 1, KK: 0.4, QQ: 0.0008 }, BB: {} }, { BTN: { AA: 0.5, JJ: 0.3 }, BB: { AA: 1 } }, 0.5);
  check('mixRanges: each hand moves by the share, hands missing on one side count as 0', close(m.BTN.AA, 0.75) && close(m.BTN.KK, 0.2) && close(m.BTN.JJ, 0.15) && close(m.BB.AA, 0.5));
  check('mixRanges: a weight below 0.0005 leaves the range', m.BTN.QQ === undefined);
}
{
  // The average of x1, x2, x3 by shareOf equals their weighted mean, and a constant range stays as it is.
  let r = { BTN: { AA: 1 }, BB: {} };
  for (let k = 0; k < 5; k++) r = A.mixRanges(r, { BTN: { AA: 1 }, BB: {} }, A.shareOf(k));
  check('nextRanges: equal ranges give the same average', r.BTN.AA === 1);
  const table = { averageRanges: { G: { key: 't', rounds: 1, ranges: { BTN: { AA: 1 }, BB: {} } } } };
  const next = A.nextRanges(table, { group: 'G', key: 't', ranges: { BTN: { AA: 0 }, BB: {} } });
  check('nextRanges: moves the stored average by the share of its round count', close(next.BTN.AA, 1 - A.shareOf(1)));
  check('nextRanges: refuses another terminal and a group without an average', throws(() => A.nextRanges(table, { group: 'G', key: 'u', ranges: {} }), /averaged on terminal t/)
    && throws(() => A.nextRanges(table, { group: 'H', key: 't', ranges: {} }), /no average ranges for H/));
}

// ---- values ----
{
  const first = A.averageSeat({ R: [0.9, 0.9], own: undefined }, [0.5, 0.7], [1, 0.0002]);
  check('averageSeat: a start value without weight is replaced', first.R[0] === 0.5 && first.R[1] === 0.7 && first.own[0] === 1);
  const second = A.averageSeat(first, [0.8, 0.5], [0.5, 1]);
  check('averageSeat: rounds count by own weight', close(second.R[0], (0.5 + 0.5 * 0.8) / 1.5) && close(second.own[0], 1.5));
  check('averageSeat: a reading at the floor weight hardly counts once the hand is in the range', close(second.R[1], 0.5, 1e-3));
  const third = A.averageSeat(second, [0.1, 0.1], [0, 0]);
  check('averageSeat: a class not measured keeps its value', third.R[0] === second.R[0] && third.own[0] === second.own[0]);
}

// ---- the damp step ----
const SPOT = { stack: 100, calSet: 'round-average' }, ITER = 20, KEY = T6.spotKey(T6.normalizeParams(SPOT)), FLOOR = 0.001;
const BOARDS = ['2c7d9h', '3c8dTh', '4d9cJs', '5h6s2d'], GROUP = 'SRP BTN vs BB', OTHER = 'SRP CO vs BB';
const rangesOf = (kk) => ({ BTN: { AA: 1, ...(kk > 0 ? { KK: kk } : {}) }, BB: { AA: 1 } });
const terms = (kk) => ({ t1: { group: GROUP, flop: { ranges: rangesOf(kk) } } });
// R of a class = ev / (pot x eq); KK is measured at the floor weight when it is not in the range.
function round(dir, kk, rAA, rKK, createdAt) {
  const ranges = rangesOf(kk);
  for (const board of BOARDS) {
    RZ.saveSample(KEY, { terminalKey: 't1', board, pot: 10, rangesHash: RZ.rangesHash(ranges), ranges, createdAt, floor: FLOOR, solver: { iterations: 9, exploitabilityPctPot: 0.5 },
      ev: { BTN: { AhAd: 8 * rAA, KhKd: 5 * rKK }, BB: {} }, eq: { BTN: { AhAd: 0.8, KhKd: 0.5 }, BB: {} }, group: GROUP, oop: 'BB', ip: 'BTN' }, { dir });
  }
}
const row = (v) => new Array(N).fill(v);
const startGroup = (ip) => ({ ip, oop: 'BB', n: 4, m: 1, terminals: 1, [ip]: row(0.9), BB: row(0.9), [ip + 'avg']: 0.9, BBavg: 0.9, [ip + 'meas']: row(1), BBmeas: row(1) });
function start(dir, extra = { roundAverage: 'own-weight', averageRanges: { [GROUP]: { key: 't1', rounds: 0, ranges: rangesOf(0.5) } } }) {
  RZ.saveDampedTable(KEY, { round: 1, alpha: null, groups: { [GROUP]: startGroup('BTN'), [OTHER]: startGroup('CO') }, iterations: ITER, ...extra }, { dir });
}
const load = (dir) => RZ.loadDampedTable(KEY, { dir });
const damp = (dir, kk, extra = {}) => { const p = load(dir); return runDamp({ spot: SPOT, spotKey: KEY, terminals: terms(kk), flops: BOARDS, parent: { version: p.version, round: p.damped.round }, dir, iterations: ITER, mixK: 0, floor: FLOOR, roundAverage: 'own-weight', ...extra }); };

(async () => {
  const dir = path.join(TMP, 'a');
  start(dir);
  round(dir, 0, 0.6, 1.2, '2026-12-01T00:00:00Z'); // KK outside the range: measured at the floor weight, far too high
  await damp(dir, 0);
  const one = load(dir), g1 = one.groups[GROUP];
  check('damp: the first round replaces the start values', close(g1.BTN[iAA], 0.6) && close(g1.BTN[iKK], 1.2) && close(g1.BTNown[iKK], FLOOR));
  check('damp: a class the round did not measure keeps the start value without weight', g1.BTN[iQQ] === 0.9 && g1.BTNown[iQQ] === 0);
  check('damp: a group the round did not measure is unchanged', JSON.stringify(one.groups[OTHER]) === JSON.stringify(startGroup('CO')));
  check('damp: the table keeps the spec, the round\'s ranges and one more round', one.roundAverage.name === 'own-weight' && one.averageRanges[GROUP].rounds === 1 && JSON.stringify(one.averageRanges[GROUP].ranges) === JSON.stringify(rangesOf(0)));
  round(dir, 0.5, 0.8, 0.7, '2026-12-02T00:00:00Z');
  await damp(dir, 0.5);
  const two = load(dir).groups[GROUP];
  check('damp: the second round averages by own weight', close(two.BTN[iAA], 0.7) && close(two.BTN[iKK], (FLOOR * 1.2 + 0.5 * 0.7) / (FLOOR + 0.5)) && close(two.BTNown[iAA], 2));

  const before = fs.readdirSync(path.join(RZ.spotDir(KEY, { dir }), 'damped')).length;
  check('refused: --alpha with round averaging', await rejects(() => damp(dir, 0.5, { alpha: 0.35 }), /takes no --alpha/));
  check('refused: no floor', await rejects(() => damp(dir, 0.5, { floor: 0 }), /needs a plan with a floor/));
  check('refused: a blend round on an averaging table', await rejects(() => damp(dir, 0.5, { roundAverage: undefined }), /averages rounds by own weight, this round does not/));
  check('refused: another terminal than the average\'s', await rejects(() => damp(dir, 0.5, { terminals: { t2: { group: GROUP, flop: { ranges: rangesOf(0.5) } } } }), /no average on the planned terminal/));
  const plain = path.join(TMP, 'b');
  start(plain, { alpha: 0.5 });
  check('refused: an averaging round on a blend table', await rejects(() => damp(plain, 0.5), /does not average rounds by own weight, this round does/));
  check('a refused round writes nothing', fs.readdirSync(path.join(RZ.spotDir(KEY, { dir }), 'damped')).length === before);
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} FAILED` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
