'use strict';
// Tests for the floor guard (lib/realization-guard.js, poolR and ebShrink option floorGuard) and the payoff field of samples, tables
// and damped files (lib/realization.js), with the damp step's refusals (tools/damp-table.js). Run: node lib/realization-guard.test.js
// Synthetic samples; no solve.
const fs = require('fs');
const os = require('os');
const path = require('path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-test-'));
process.env.REALIZATION_SAMPLES_DIR = path.join(TMP, 'samples');
const RZ = require('./realization');
const G = require('./realization-guard');
const { N, className } = require('./equity');

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const close = (a, b, e = 1e-4) => Math.abs(a - b) < e;
const throws = (f, re) => { try { f(); return false; } catch (e) { return re ? re.test(e.message) : true; } };
const cls = (n) => { for (let i = 0; i < N; i++) if (className(i) === n) return i; };

// ---- spec ----
check('guardSpec: absent, null, false and none mean no guard', [undefined, null, false, 'none'].every((x) => G.guardSpec(x) === null));
check('guardSpec: discount full spec, k 0.87 by default', JSON.stringify(G.guardSpec('discount')) === JSON.stringify({ name: 'discount', version: 1, k: 0.87 }));
check('guardSpec: k given', G.guardSpec({ name: 'discount', k: 0.9 }).k === 0.9);
check('guardSpec: unknown name, k 0 and k above 1 throw', throws(() => G.guardSpec('hysteresis'), /unknown floor guard/) && throws(() => G.guardSpec({ name: 'discount', k: 0 }), /k must/) && throws(() => G.guardSpec({ name: 'discount', k: 1.2 }), /k must/));
check('factor: k only for a class outside the range', G.factor(G.guardSpec('discount'), 0) === 0.87 && G.factor(G.guardSpec('discount'), 0.3) === 1 && G.factor(null, 0) === 1);

// ---- synthetic group: BTN (IP) and BB (OOP), pot 10, equity 0.5, so R = ev / 5. BB range: AKo, KQo; 72o, T2o only at floor 0.01 ----
const BOARDS = ['2c7d9h', '3c8d4h', 'Kc5d2h', 'Qs9h4c', 'Jc6d3s'];
const BB_EV = { AsKd: [6, 5, 7, 6, 6], KsQd: [4, 5, 3, 4, 4], '7h2s': [3, 2, 4, 3, 3], Th2d: [2, 2, 3, 2, 1] };
function sample(b, i, extra = {}) {
  const ev = {}, eq = {};
  for (const [c, v] of Object.entries(BB_EV)) { ev[c] = v[i]; eq[c] = 0.5; }
  const s = { terminalKey: 't1', board: b, pot: 10, ranges: { BTN: { AA: 1 }, BB: { AKo: 1, KQo: 0.5 } }, createdAt: '2026-12-01T00:00:00Z', solver: { iterations: 50, exploitabilityPctPot: 0.5 },
    group: 'SRP BTN vs BB', oop: 'BB', ip: 'BTN', flopWeight: 1, floor: 0.01, ev: { BTN: { AhAd: 8 }, BB: ev }, eq: { BTN: { AhAd: 0.8 }, BB: eq }, ...extra };
  s.rangesHash = RZ.rangesHash(s.ranges);
  return s;
}
const dir = path.join(TMP, 'g');
BOARDS.forEach((b, i) => RZ.saveSample('k', sample(b, i), { dir }));
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const base = { dir, rIp: 1, rOop: 0.88, mixK: 0 };
const plainT = RZ.buildGroupTable('k', base), guardT = RZ.buildGroupTable('k', { ...base, floorGuard: 'discount' });
const plain = plainT.groups['SRP BTN vs BB'], guard = guardT.groups['SRP BTN vs BB'];
check('no guard: floor class 72o measured at its raw R', close(plain.BB[cls('72o')], mean(BB_EV['7h2s']) / 5), String(plain.BB[cls('72o')]));
check('guard: floor classes 72o and T2o get k x their raw R', close(guard.BB[cls('72o')], 0.87 * mean(BB_EV['7h2s']) / 5) && close(guard.BB[cls('T2o')], 0.87 * mean(BB_EV.Th2d) / 5), `${guard.BB[cls('72o')]} ${guard.BB[cls('T2o')]}`);
check('guard: classes in range unchanged (AKo, KQo, the BTN seat)', guard.BB[cls('AKo')] === plain.BB[cls('AKo')] && guard.BB[cls('KQo')] === plain.BB[cls('KQo')] && guard.BTN[cls('AA')] === plain.BTN[cls('AA')]);
check('guard: the group average is over the range only, unchanged', guard.BBavg === plain.BBavg);
check('guard: <pos>floor flags mark the floor-only classes', guard.BBfloor[cls('72o')] === 1 && guard.BBfloor[cls('T2o')] === 1 && guard.BBfloor[cls('AKo')] === 0 && guard.BBfloor.reduce((a, x) => a + x, 0) === 2);
check('no guard: table without floorGuard field, floor flags or version suffix', !('floorGuard' in plainT) && !('BBfloor' in plain) && guardT.version.startsWith(plainT.version + '-') && guardT.floorGuard.k === 0.87);
// eb-group: the discount goes in before the shrink, so the floor class's measured value is k x raw.
const ebP = RZ.buildGroupTable('k', { ...base, shrink: 'eb-group' }).groups['SRP BTN vs BB'], ebG = RZ.buildGroupTable('k', { ...base, shrink: 'eb-group', floorGuard: 'discount' }).groups['SRP BTN vs BB'];
check('eb-group with guard: floor class below its value without guard', ebG.BB[cls('72o')] < ebP.BB[cls('72o')] - 0.05, `${ebG.BB[cls('72o')]} vs ${ebP.BB[cls('72o')]}`);
// A class in range in one sample and at floor in another: only the floor part is discounted.
const dirM = path.join(TMP, 'mixed');
BOARDS.forEach((b, i) => { const s = sample(b, i, i < 2 ? {} : { terminalKey: 't2' }); if (i >= 2) { s.ranges.BB['72o'] = 1; s.rangesHash = RZ.rangesHash(s.ranges); } RZ.saveSample('k', s, { dir: dirM }); });
const mixed = RZ.buildGroupTable('k', { ...base, dir: dirM, floorGuard: 'discount' }).groups['SRP BTN vs BB'];
const want = (0.01 * 0.87 * (3 + 2) + 1 * (4 + 3 + 3)) / ((0.01 * 2 + 3) * 5);
check('mixed class: floor contributions discounted, in-range ones not; not flagged as floor-only', close(mixed.BB[cls('72o')], want) && mixed.BBfloor[cls('72o')] === 0, `${mixed.BB[cls('72o')]} want ${want.toFixed(4)}`);

// ---- payoff ----
const mk = (payoff) => RZ.makeSample({ terminalKey: 't', board: 'Kd7s2c', pot: 10, ranges: { BB: { AA: 1 }, BTN: { KK: 1 } }, stats: { rootEv: { oop: { AhAd: 8 }, ip: { KhKd: 2 } }, rootEq: { oop: { AhAd: 0.8 }, ip: { KhKd: 0.2 } } }, oop: 'BB', ip: 'BTN', group: 'G', ...(payoff ? { payoff } : {}) });
check('makeSample: share (default or given) has no payoff field, linear records it', !('payoff' in mk()) && !('payoff' in mk('share')) && mk('linear').payoff === 'linear');
const dirP = path.join(TMP, 'pay');
BOARDS.slice(0, 3).forEach((b, i) => RZ.saveSample('k', sample(b, i), { dir: dirP }));
BOARDS.slice(3).forEach((b, i) => RZ.saveSample('k', sample(b, i + 3, { payoff: 'linear' }), { dir: dirP }));
const tS = RZ.buildGroupTable('k', { ...base, dir: dirP }), tL = RZ.buildGroupTable('k', { ...base, dir: dirP, payoff: 'linear' });
check('payoff: the default table counts only share samples (3), the linear one only linear samples (2)', tS.groups['SRP BTN vs BB'].n === 3 && tL.groups['SRP BTN vs BB'].n === 2);
check('payoff: linear table records payoff and has the -lin suffix; the default has neither', tL.payoff === 'linear' && tL.version === tS.version + '-lin' && !('payoff' in tS));
check('payoff: unknown value throws', throws(() => RZ.buildGroupTable('k', { ...base, dir: dirP, payoff: 'scaled' }), /payoff must be/));

// ---- damped files and the blend ----
const dd = path.join(TMP, 'damped');
RZ.saveDampedTable('k', { round: 1, alpha: 1, groups: plainT.groups }, { dir: dd });
RZ.saveDampedTable('k', { round: 2, alpha: 1, groups: guardT.groups, payoff: 'linear', floorGuard: 'discount' }, { dir: dd });
const f1 = JSON.parse(fs.readFileSync(path.join(dd, 'k', 'damped', 'r01.json'), 'utf8')), f2 = JSON.parse(fs.readFileSync(path.join(dd, 'k', 'damped', 'r02.json'), 'utf8'));
check('damped file: default has no payoff or floorGuard field', !('payoff' in f1) && !('floorGuard' in f1));
check('damped file: records payoff linear and the full guard spec', f2.payoff === 'linear' && JSON.stringify(f2.floorGuard) === JSON.stringify(G.guardSpec('discount')));
const ld = RZ.loadDampedTable('k', { dir: dd });
check('loadDampedTable returns payoff and floorGuard', ld.payoff === 'linear' && ld.floorGuard.k === 0.87);
const bl = RZ.dampGroupTables(plainT, { ...guardT, payoff: 'linear' }, 1);
check('dampGroupTables: carries the new table\'s payoff and guard; none from a default pair', bl.payoff === 'linear' && bl.floorGuard.k === 0.87 && !('payoff' in RZ.dampGroupTables(plainT, plainT, 0.5)) && !('floorGuard' in RZ.dampGroupTables(plainT, plainT, 0.5)));

// ---- damp step: a switch of payoff or guard needs alpha 1 ----
const { runDamp } = require('../tools/damp-table');
const pr = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'tools', 'presets.json'), 'utf8'))['sixmax-calibration'];
const six = require('../engines/sixmax-preflop');
const share = pr['rake5-open-2.5bb-flopset2'], lin = pr['rake5-open-2.5bb-flopset2-lin'];
const key = six.spotKey(six.normalizeParams(share.spot));
const ddir = path.join(TMP, 'runner');
RZ.saveDampedTable(key, { round: 3, alpha: 1, groups: plainT.groups, estimator: 'balanced', shrink: 'eb-group' }, { dir: ddir });
const tryDamp = async (spot, o) => { try { await runDamp({ spot, spotKey: key, terminals: {}, flops: [], parent: { round: 3, version: 'not-this' }, dir: ddir, iterations: 3000, estimator: 'balanced', shrink: 'eb-group', ...o }); return 'no refusal'; } catch (e) { return e.refusal ? e.message : 'error: ' + e.message; } };
(async () => {
  const a = await tryDamp(lin.spot, { alpha: 0.5 });
  check('damp: share table, linear round at alpha 0.5 refused', /share payoff rounds, this round uses linear: a switch needs alpha 1/.test(a), a);
  const b = await tryDamp(lin.spot, { alpha: 1, floorGuard: lin.floorGuard });
  check('damp: linear round with the guard at alpha 1 passes both checks (stops later at the parent check)', !/payoff|floor guard/.test(b) && /plan used not-this/.test(b), b);
  const c = await tryDamp(share.spot, { alpha: 0.5, floorGuard: lin.floorGuard });
  check('damp: guard switch at alpha 0.5 refused', /floor guard none, this round discount v1 \(k 0.87\): a switch needs alpha 1/.test(c), c);
  const d = await tryDamp(share.spot, { alpha: 0.5 });
  check('damp: no switch at alpha 0.5 passes both checks', !/payoff|floor guard/.test(d) && /plan used not-this/.test(d), d);
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} FAILED` : '\nall passed');
  process.exit(fails ? 1 : 0);
})();
