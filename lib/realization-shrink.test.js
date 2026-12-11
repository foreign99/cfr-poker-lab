'use strict';
// Tests for the data-driven shrink (lib/realization-shrink.js, poolR option shrink, table and damped-file fields, flop set field,
// damp-table refusal on a switch with alpha below 1). Run: node lib/realization-shrink.test.js   Synthetic samples; no solve.
const fs = require('fs');
const os = require('os');
const path = require('path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'shrink-test-'));
process.env.REALIZATION_SAMPLES_DIR = path.join(TMP, 'samples');
const RZ = require('./realization');
const S = require('./realization-shrink');
const { N, className } = require('./equity');

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const close = (a, b, e = 1e-4) => Math.abs(a - b) < e;
const throws = (f, re) => { try { f(); return false; } catch (e) { return re ? re.test(e.message) : true; } };
const cls = (n) => { for (let i = 0; i < N; i++) if (className(i) === n) return i; };

// ---- spec ----
check('shrinkSpec: absent, null, flat and default mean the flat shrink', [undefined, null, false, 'flat', 'default'].every((x) => S.shrinkSpec(x) === null));
check('shrinkSpec: eb-group full spec', JSON.stringify(S.shrinkSpec('eb-group')) === JSON.stringify({ name: 'eb-group', version: 1, minBoards: 3 }));
check('shrinkSpec: eb-fit with minBoards 4', S.shrinkSpec({ name: 'eb-fit', minBoards: 4 }).minBoards === 4);
check('shrinkSpec: unknown name throws', throws(() => S.shrinkSpec('eb'), /unknown shrink/));
check('shrinkSpec: minBoards below 2 throws', throws(() => S.shrinkSpec({ name: 'eb-group', minBoards: 1 }), /minBoards/));

// ---- synthetic group: BTN (IP) and BB (OOP), one combo per class, pot 10, equity 0.5, so a board's R = ev / 5 ----
// Equal flop weights (flopWeight 1) so the pooled R of a class is the mean of its boards' R.
const BOARDS = ['2c7d9h', '3c8d4h', 'Kc5d2h', 'Qs9h4c', 'Jc6d3s'];
const COMBO = { AA: 'AhAd', KK: 'KhKd', QQ: 'QhQd', JJ: 'JhJd', TT: 'ThTd', 99: '9h9s', 88: '8h8s', AKo: 'AsKd', AQo: 'AsQd', AJo: 'AsJd', ATo: 'AsTd', KQo: 'KsQd' };
// R per board for BTN. KK: the same on every board (constant column). QQ: on one board only. JJ: in the range, never sampled.
const RB = {
  AA: [1.6, 1.9, 1.4, 1.8, 1.5], KK: [1.2, 1.2, 1.2, 1.2, 1.2], TT: [1.1, 0.7, 1.3, 0.9, 1.0], 99: [0.9, 1.3, 0.6, 1.0, 1.2], 88: [0.8, 1.0, 1.2, 0.5, 0.9],
  AKo: [0.7, 0.9, 0.5, 0.8, 0.6], AQo: [0.6, 0.4, 0.8, 0.5, 0.7], AJo: [0.5, 0.7, 0.3, 0.6, 0.4], ATo: [0.4, 0.6, 0.2, 0.5, 0.5], KQo: [0.5, 0.3, 0.6, 0.4, 0.7],
};
const BTN_RANGE = { ...Object.fromEntries(Object.keys(RB).map((h) => [h, 1])), QQ: 1, JJ: 1 };
function sample(b, i) {
  const ev = {}, eq = {};
  for (const [h, v] of Object.entries(RB)) { ev[COMBO[h]] = v[i] * 5; eq[COMBO[h]] = 0.5; }
  if (i === 0) { ev[COMBO.QQ] = 1.5 * 5; eq[COMBO.QQ] = 0.5; }
  const s = { terminalKey: 't1', board: b, pot: 10, ranges: { BTN: BTN_RANGE, BB: { KQo: 1 } }, createdAt: '2026-12-01T00:00:00Z', solver: { iterations: 50, exploitabilityPctPot: 0.5 },
    group: 'G1', oop: 'BB', ip: 'BTN', flopWeight: 1, ev: { BTN: ev, BB: { KsQh: 2.5 } }, eq: { BTN: eq, BB: { KsQh: 0.5 } } };
  s.rangesHash = RZ.rangesHash(s.ranges);
  return s;
}
const dir = path.join(TMP, 'g');
BOARDS.forEach((b, i) => RZ.saveSample('k', sample(b, i), { dir }));
const base = { dir, rIp: 1, rOop: 0.88 };
const flat = RZ.buildGroupTable('k', { ...base, mixK: 0 }).groups.G1;
const grpT = RZ.buildGroupTable('k', { ...base, shrink: 'eb-group' });
const grp = grpT.groups.G1, info = grp.BTNshrink;
const avg = flat.BTNavg;
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
check('plain table (mixK 0): R(AA) is the mean of its boards', close(flat.BTN[cls('AA')], mean(RB.AA)), String(flat.BTN[cls('AA')]));
check('eb-group: tau2 above 0 and classes with at least 3 boards used (10)', info.tau2 > 0 && info.k === 10 && info.boards === 5, JSON.stringify(info));
check('zero samples: JJ (in the range, never sampled) takes the target, the group average', close(grp.BTN[cls('JJ')], avg), `${grp.BTN[cls('JJ')]} avg ${avg}`);
check('one sample: QQ (one board) takes the target, the group average', close(grp.BTN[cls('QQ')], avg), `${grp.BTN[cls('QQ')]} avg ${avg}`);
check('constant column: KK (same R on every board, se 0) keeps its measured value', close(grp.BTN[cls('KK')], 1.2), String(grp.BTN[cls('KK')]));
// Jackknife by hand for AA: leave-one-board-out means; se = sqrt((n - 1) / n * sum (theta_i - mean)^2). m = tau2 / (tau2 + se^2).
const jk = (v) => { const n = v.length, th = v.map((_, i) => mean(v.filter((_, j) => j !== i))), m = mean(th); return Math.sqrt(((n - 1) / n) * th.reduce((s, x) => s + (x - m) ** 2, 0)); };
const seAA = jk(RB.AA), mAA = info.tau2 / (info.tau2 + seAA * seAA);
check('noisy class: R(AA) = m x measured + (1 - m) x group average, m from the jackknife SE', close(grp.BTN[cls('AA')], mAA * mean(RB.AA) + (1 - mAA) * avg, 2e-4), `${grp.BTN[cls('AA')]} m ${mAA.toFixed(3)}`);
check('noisy class: shrunk value lies between the measured value and the target', grp.BTN[cls('AA')] < mean(RB.AA) && grp.BTN[cls('AA')] > avg);
// tau2 by method of moments: with these values the spread between classes is far above the noise, so tau2 is near the plain variance.
const used = Object.keys(RB).map((h) => mean(RB[h]));
check('tau2 is below the raw variance around the average (noise removed) and above half of it', info.tau2 < mean(used.map((x) => (x - avg) ** 2)) * 10 / 9 && info.tau2 > 0.5 * mean(used.map((x) => (x - avg) ** 2)), `${info.tau2}`);
check('seat with one class (BB KQo, constant R 0.5): value kept', close(grp.BB[cls('KQo')], 0.5) && grp.BBshrink.k === 1, `${grp.BB[cls('KQo')]}`);
// eb-fit with fewer classes than fit parameters falls back to the group target.
const fit = RZ.buildGroupTable('k', { ...base, shrink: 'eb-fit' }).groups.G1;
check('eb-fit: 10 classes (more than 8 parameters) gives a fit', Array.isArray(fit.BTNshrink.beta) && fit.BTNshrink.beta.length === 8);
check('eb-fit: an unsampled pair (JJ) gets a pair-like value from the fit, above the group average', fit.BTN[cls('JJ')] > avg + 0.1, `${fit.BTN[cls('JJ')]} avg ${avg}`);
check('eb-fit: an unsampled offsuit broadway (KJo) is not in the range: target from the fit too', fit.BTN[cls('KJo')] < fit.BTN[cls('JJ')]);
check('eb-fit, one-class seat: falls back to the group target (no fit)', !fit.BBshrink.beta);

// ---- jackknife with texture weights: the left-out board's texture group is renormalized ----
// Same samples without flopWeight: texture weights. Compare the poolR value of a 4-board pool with the same leave-one-out by hand
// through buildGroupTable on 4 boards (mixK 0).
const dirT = path.join(TMP, 'tex');
BOARDS.forEach((b, i) => { const s = sample(b, i); delete s.flopWeight; RZ.saveSample('k', s, { dir: dirT }); });
const loo = BOARDS.map((b) => { const d = path.join(TMP, 'loo-' + b); BOARDS.forEach((x, i) => { if (x !== b) { const s = sample(x, i); delete s.flopWeight; RZ.saveSample('k', s, { dir: d }); } }); return RZ.buildGroupTable('k', { ...base, dir: d, mixK: 0 }).groups.G1.BTN[cls('AA')]; });
const fullT = RZ.buildGroupTable('k', { ...base, dir: dirT, mixK: 0 }).groups.G1;
const ebT = RZ.buildGroupTable('k', { ...base, dir: dirT, shrink: 'eb-group' }).groups.G1;
const seT = Math.sqrt((4 / 5) * loo.reduce((s, x) => s + (x - mean(loo)) ** 2, 0));
const mT = ebT.BTNshrink.tau2 / (ebT.BTNshrink.tau2 + seT * seT);
check('texture weights: jackknife matches leave-one-board-out tables built from scratch', close(ebT.BTN[cls('AA')], mT * fullT.BTN[cls('AA')] + (1 - mT) * fullT.BTNavg, 3e-4), `${ebT.BTN[cls('AA')]} vs ${(mT * fullT.BTN[cls('AA')] + (1 - mT) * fullT.BTNavg).toFixed(4)}`);

// ---- balanced estimator: shrink runs before the smoothing ----
const bal = RZ.buildGroupTable('k', { ...base, estimator: 'balanced', shrink: 'eb-group' });
check('balanced estimator with eb-group: table has both specs and fill flags', bal.estimator && bal.shrink && Array.isArray(bal.groups.G1.BTNfill));

// ---- table fields and versions ----
const def = RZ.buildGroupTable('k', base);
check('default table: no shrink field anywhere', !('shrink' in def) && !('shrink' in def.groups.G1) && !('BTNshrink' in def.groups.G1));
check('eb table: shrink spec recorded, version differs from the default', grpT.shrink.name === 'eb-group' && grpT.version !== def.version && grpT.version.startsWith(def.version + '-'));
check('eb-group and eb-fit tables have different versions', grpT.version !== RZ.buildGroupTable('k', { ...base, shrink: 'eb-fit' }).version);
check('flat shrink spelled out gives the default table', RZ.buildGroupTable('k', { ...base, shrink: 'flat' }).version === def.version);
const damped = RZ.dampGroupTables(def, grpT, 1);
check('dampGroupTables carries the new table\'s shrink', damped.shrink && damped.shrink.name === 'eb-group');
check('dampGroupTables of two default tables: no shrink field', !('shrink' in RZ.dampGroupTables(def, def, 0.5)));
const dd = path.join(TMP, 'damped');
RZ.saveDampedTable('k', { round: 1, alpha: 1, groups: def.groups }, { dir: dd });
RZ.saveDampedTable('k', { round: 2, alpha: 1, groups: grpT.groups, shrink: grpT.shrink }, { dir: dd });
const f1 = JSON.parse(fs.readFileSync(path.join(dd, 'k', 'damped', 'r01.json'), 'utf8'));
check('saveDampedTable without shrink: no shrink field in the file', !('shrink' in f1));
const l2 = RZ.loadDampedTable('k', { dir: dd });
check('loadDampedTable returns the shrink spec of the file', l2.shrink && l2.shrink.name === 'eb-group' && l2.damped.round === 2);

// ---- flop set field ----
const { flopSet } = require('./flops');
const setDir = path.join(__dirname, 'flopsets');
const tmpSet = (name, extra) => { fs.writeFileSync(path.join(setDir, name + '.json'), JSON.stringify({ name, boards: [{ board: 'Ah7d2c', w: 1 }], ...extra })); };
try {
  tmpSet('zz-shrink-test-a', { shrink: 'eb-fit' });
  tmpSet('zz-shrink-test-b', { shrink: 'eb' });
  check('flopSet: shrink field read and expanded', flopSet('zz-shrink-test-a').shrink.name === 'eb-fit' && flopSet('zz-shrink-test-a').shrink.minBoards === 3);
  check('flopSet: unknown shrink refused', throws(() => flopSet('zz-shrink-test-b'), /unknown shrink/));
  check('flopSet: committed sets carry no shrink unless set', flopSet('flopset2-a39').shrink === undefined || flopSet('flopset2-a39').shrink.name);
} finally { for (const n of ['zz-shrink-test-a', 'zz-shrink-test-b']) fs.rmSync(path.join(setDir, n + '.json'), { force: true }); }

// ---- damp-table.js: a shrink switch needs alpha 1 ----
const { runDamp } = require('../tools/damp-table');
const pr = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'tools', 'presets.json'), 'utf8'))['sixmax-calibration']['rake5-open-2.5bb-flopset2'];
const six = require('../engines/sixmax-preflop');
const key = six.spotKey(six.normalizeParams(pr.spot));
const ddir = path.join(TMP, 'runner');
RZ.saveDampedTable(key, { round: 2, alpha: 1, groups: def.groups, estimator: 'balanced' }, { dir: ddir });
const tryDamp = async (o) => { try { await runDamp({ spot: pr.spot, spotKey: key, terminals: {}, flops: [], parent: { round: 2, version: 'not-this' }, dir: ddir, iterations: 3000, estimator: 'balanced', ...o }); return 'no refusal'; } catch (e) { return e.refusal ? e.message : 'error: ' + e.message; } };
(async () => {
  const a = await tryDamp({ alpha: 0.5, shrink: 'eb-group' });
  check('damp: switch from the flat shrink to eb-group at alpha 0.5 is refused', /shrink, this round eb-group.*needs alpha 1/.test(a), a);
  const b = await tryDamp({ alpha: 1, shrink: 'eb-group' });
  check('damp: the same switch at alpha 1 passes the shrink check (stops later at the parent check)', !/shrink, this round/.test(b) && /plan used not-this/.test(b), b);
  const c = await tryDamp({ alpha: 0.5 });
  check('damp: no switch (flat both) at alpha 0.5 passes the shrink check', !/shrink, this round/.test(c) && /plan used not-this/.test(c), c);
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} FAILED` : '\nall passed');
  process.exit(fails ? 1 : 0);
})();
