'use strict';
// Tests for damped group tables (lib/realization.js, engines/sixmax-preflop). Run: node lib/realization-damp.test.js
// Synthetic samples in a temp dir (set before lib/realization.js loads), so the real cache is not touched.
const fs = require('fs');
const os = require('os');
const path = require('path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'damp-test-'));
process.env.REALIZATION_SAMPLES_DIR = path.join(TMP, 'samples');
const RZ = require('./realization');
const eng = require('../engines/sixmax-preflop');
const { N, className } = require('./equity');

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const close = (a, b, e = 1e-4) => Math.abs(a - b) < e;
const throws = (f) => { try { f(); return false; } catch (e) { return true; } };

const KEY = 'test-spot';
const AA = 'AhAd', KK = 'KhKd';
const R_AA = { AA: 1, KK: 1 };
// One sample: IP BTN, OOP BB, ev/eq for AA and KK only. evAA = R x pot x eq, so R(AA) = evAA / (pot x eq).
function sample({ term = 't1', board = '2c7d9h', ranges = R_AA, group = 'G1', evAA, evKK = null, createdAt = '2026-12-01T00:00:00Z', expl = 0.5 }) {
  const ev = { BTN: { [AA]: evAA }, BB: {} }, eq = { BTN: { [AA]: 0.8 }, BB: {} };
  if (evKK !== null) { ev.BTN[KK] = evKK; eq.BTN[KK] = 0.5; }
  return { terminalKey: term, board, pot: 10, rangesHash: RZ.rangesHash({ BTN: ranges, BB: ranges }), ranges: { BTN: ranges, BB: ranges },
    createdAt, solver: { iterations: 100, exploitabilityPctPot: expl }, ev, eq, group, oop: 'BB', ip: 'BTN' };
}
const opts = (dir) => ({ dir, rIp: 1, rOop: 0.88, mixK: 0 }); // mixK 0: m = 1, so R = the measured value
const cls = (n) => { for (let i = 0; i < N; i++) if (className(i) === n) return i; };
const iAA = cls('AA'), iKK = cls('KK'), i72 = cls('72o');

// ---- measured flags and onlyCurrent ----
const dirA = path.join(TMP, 'a');
RZ.saveSample(KEY, sample({ evAA: 6 }), { dir: dirA });                                       // R(AA) = 6 / 8 = 0.75
RZ.saveSample(KEY, sample({ term: 't2', evAA: 8, ranges: { AA: 1 } }), { dir: dirA });        // other ranges hash
const tAll = RZ.buildGroupTable(KEY, opts(dirA));
const g = tAll.groups.G1;
check('poolR flags measured classes per position', g.BTNmeas[iAA] === 1 && g.BTNmeas[i72] === 0 && g.BTNmeas.length === N && g.BBmeas.every((x) => x === 0));
const cur = { t1: { BTN: R_AA, BB: R_AA }, t2: { BTN: { AA: 1 }, BB: { AA: 1 } } };
const tCur = RZ.buildGroupTable(KEY, { ...opts(dirA), currentRanges: cur, onlyCurrent: true });
check('onlyCurrent keeps samples whose ranges hash matches', tCur.groups.G1.n === 2, 'n ' + tCur.groups.G1.n);
const stale = { t1: { BTN: R_AA, BB: R_AA }, t2: { BTN: { AA: 1, KK: 0.5 }, BB: { AA: 1 } } };
const tStale = RZ.buildGroupTable(KEY, { ...opts(dirA), currentRanges: stale, onlyCurrent: true });
check('onlyCurrent drops samples of another ranges hash', tStale.groups.G1.n === 1);
const tNone = RZ.buildGroupTable(KEY, { ...opts(dirA), currentRanges: { zzz: {} }, onlyCurrent: true });
check('onlyCurrent drops terminals missing from currentRanges (no group left = null)', tNone === null);
const tWithout = RZ.buildGroupTable(KEY, { ...opts(dirA), currentRanges: stale });
check('without onlyCurrent the memo and counts are unchanged', tWithout.groups.G1.n === 2);

// ---- blend math ----
const T = (R, meas, extra = {}) => ({ key: KEY, groups: { G1: { ip: 'BTN', oop: 'BB', n: 20, m: 0.8, terminals: 1, BTN: R, BTNavg: 0.7, BTNmeas: meas, BB: new Array(N).fill(0.9), BBavg: 0.9, BBmeas: new Array(N).fill(0), ...extra } }, counts: {} });
const flat = (v) => new Array(N).fill(v);
const meas1 = new Array(N).fill(0); meas1[iAA] = 1;
const prevR = flat(1.0), measR = flat(0.5); measR[iAA] = 0.6;
const prevMeasAA = new Array(N).fill(0); prevMeasAA[iAA] = 1; // the previous table measured AA only
const prev = T(prevR, prevMeasAA);
const D = RZ.dampGroupTables(prev, T(measR, meas1), 0.5);
check('blend: measured class moves alpha of the way', close(D.groups.G1.BTN[iAA], 0.8), String(D.groups.G1.BTN[iAA]));
check('blend: unmeasured class keeps the previous value', D.groups.G1.BTN[iKK] === 1.0 && D.groups.G1.BTN[i72] === 1.0);
check('blend: alpha 1 takes the measured value, alpha 0 keeps the previous', close(RZ.dampGroupTables(prev, T(measR, meas1), 1).groups.G1.BTN[iAA], 0.6) && close(RZ.dampGroupTables(prev, T(measR, meas1), 0).groups.G1.BTN[iAA], 1.0));
check('blend: average blends too, n and m come from the new table', close(D.groups.G1.BTNavg, 0.7) && D.groups.G1.n === 20);
check('blend: meas flags are the union', D.groups.G1.BTNmeas[iAA] === 1 && D.groups.G1.BTNmeas[iKK] === 0);

// ---- S4: only classes measured in both tables blend ----
{
  const pf = new Array(N).fill(0), nf = new Array(N).fill(0);
  const cases = { both: [iAA, 1, 1], onlyNew: [iKK, 0, 1], onlyPrev: [cls('QQ'), 1, 0], neither: [i72, 0, 0] };
  for (const [, [c, p, n]] of Object.entries(cases)) { pf[c] = p; nf[c] = n; }
  const pR = flat(1.0), nR = flat(0.5);
  const D4 = RZ.dampGroupTables(T(pR, pf), T(nR, nf), 0.5).groups.G1;
  check('S4 both measured: blend', close(D4.BTN[cases.both[0]], 0.75) && D4.BTNmeas[cases.both[0]] === 1);
  check('S4 only the new table measured: its value, no blend', D4.BTN[cases.onlyNew[0]] === 0.5 && D4.BTNmeas[cases.onlyNew[0]] === 1);
  check('S4 only the previous table measured: previous kept', D4.BTN[cases.onlyPrev[0]] === 1.0 && D4.BTNmeas[cases.onlyPrev[0]] === 1);
  check('S4 neither measured: previous kept, flag 0', D4.BTN[cases.neither[0]] === 1.0 && D4.BTNmeas[cases.neither[0]] === 0);
  const D4a = RZ.dampGroupTables(T(pR, pf), T(nR, nf), 0).groups.G1;
  check('S4 with alpha 0 a first measurement still lands (previous was only a fallback)', D4a.BTN[cases.onlyNew[0]] === 0.5 && D4a.BTN[cases.both[0]] === 1.0);
  const tabs = [T(flat(0.9), new Array(N).fill(0))]; // seed-like chain: D = the older folder, then blended with the newer
  const seedStep = RZ.dampGroupTables(tabs[0], T(flat(0.5), (() => { const f = new Array(N).fill(0); f[iAA] = 1; return f; })()), 0.5).groups.G1;
  check('S4 seed chain (same function): a class the older folder never measured takes the newer value', seedStep.BTN[iAA] === 0.5 && seedStep.BTN[iKK] === 0.9);
}
check('blend: per position, the other side uses its own flags', D.groups.G1.BB.every((x) => x === 0.9));
check('blend does not change its inputs', prev.groups.G1.BTN[iAA] === 1.0 && measR[iAA] === 0.6);
check('blend refuses alpha outside 0..1', throws(() => RZ.dampGroupTables(prev, T(measR, meas1), 1.5)));

// ---- group copy rules ----
const prev2 = { key: KEY, groups: { ...prev.groups, OLD: { ...prev.groups.G1, n: 3 } }, counts: {} };
const meas2 = { key: KEY, groups: { ...T(measR, meas1).groups, NEW: { ...T(measR, meas1).groups.G1, n: 7 } }, counts: {} };
const D2 = RZ.dampGroupTables(prev2, meas2, 0.5);
check('group only in the new table is copied', D2.groups.NEW && D2.groups.NEW.BTN[iAA] === 0.6 && D2.counts.NEW === 7);
check('group only in the previous table is kept', D2.groups.OLD && D2.groups.OLD.BTN[iAA] === 1.0 && D2.counts.OLD === 3);
check('copies are deep (no shared arrays)', D2.groups.NEW.BTN !== meas2.groups.NEW.BTN && D2.groups.OLD.BTN !== prev2.groups.OLD.BTN);

// ---- save and load ----
const dirD = path.join(TMP, 'd');
const dtab = (round, v) => ({ round, alpha: 0.5, parent: 'p', coverage: 0.95, rfi: { measured: { UTG: 1 }, damped: { UTG: 2 } }, groups: { G1: { ip: 'BTN', oop: 'BB', n: 5, m: 0.5, terminals: 1, BTN: flat(v), BTNavg: v, BTNmeas: flat(1), BB: flat(v), BBavg: v, BBmeas: flat(0) } } });
check('loadDampedTable is null without a damped folder', RZ.loadDampedTable(KEY, { dir: dirD }) === null);
const f2 = RZ.saveDampedTable(KEY, dtab(2, 0.9), { dir: dirD });
RZ.saveDampedTable(KEY, dtab(10, 0.7), { dir: dirD });
RZ.saveDampedTable(KEY, dtab(3, 0.8), { dir: dirD });
check('saveDampedTable writes rNN.json under damped/', path.basename(f2) === 'r02.json' && path.basename(path.dirname(f2)) === 'damped');
check('saveDampedTable refuses to overwrite', throws(() => RZ.saveDampedTable(KEY, dtab(2, 0.1), { dir: dirD })) && JSON.parse(fs.readFileSync(f2, 'utf8')).groups.G1.BTN[0] === 0.9);
check('saveDampedTable needs a round and groups', throws(() => RZ.saveDampedTable(KEY, { groups: {} }, { dir: dirD })) && throws(() => RZ.saveDampedTable(KEY, { round: 1 }, { dir: dirD })));
const L = RZ.loadDampedTable(KEY, { dir: dirD });
check('loadDampedTable picks the highest round (10, not 3)', L && L.damped.round === 10 && L.groups.G1.BTN[0] === 0.7 && /^damped-r10-[0-9a-f]{12}$/.test(L.version), L && L.version);
check('loaded table has the buildGroupTable shape and the stored fields', L.counts.G1 === 5 && L.key === KEY && L.damped.alpha === 0.5 && L.damped.coverage === 0.95 && L.damped.rfi.damped.UTG === 2 && /damped table r10/.test(L.info));
const raw = JSON.parse(fs.readFileSync(path.join(dirD, KEY, 'damped', 'r10.json'), 'utf8'));
check('file is marked "damped table" and has no terminalKey', raw.group === 'damped table' && raw.terminalKey === undefined && !!raw.createdAt);
RZ.saveDampedTable(KEY, dtab(11, 0.6), { dir: dirD });
check('version changes with the file', RZ.loadDampedTable(KEY, { dir: dirD }).version !== L.version);

// ---- damped file is ignored by the sample readers ----
const dirM = path.join(TMP, 'm');
RZ.saveSample(KEY, sample({ evAA: 6 }), { dir: dirM });
const vBefore = RZ.samplesVersion(KEY, { dir: dirM }), tBefore = JSON.stringify(RZ.buildGroupTable(KEY, opts(dirM)).groups);
RZ.saveDampedTable(KEY, dtab(1, 0.5), { dir: dirM });
check('loadSamples ignores the damped file', RZ.loadSamples(KEY, { dir: dirM }).length === 1 && RZ.sampleFiles(KEY, { dir: dirM }).length === 1);
check('samplesVersion and buildGroupTable are unchanged by a damped file', RZ.samplesVersion(KEY, { dir: dirM }) === vBefore && JSON.stringify(RZ.buildGroupTable(KEY, opts(dirM)).groups) === tBefore);
check('buildTable (heads-up) ignores the damped file', RZ.buildTable(KEY, { dir: dirM }).counts.t1 === 1 && Object.keys(RZ.buildTable(KEY, { dir: dirM }).terminals).length === 1);
// buildGroupTable of a folder without damped files: apart from the meas arrays, as before the damped-table work.
{
  const K = RZ.MIX_K, m = 1 / (1 + K), avg = 0.75; // one sample, R(AA) = 6 / (10 x 0.8) = 0.75, every other class gets the average
  const mix = (meas) => +(m * meas + (1 - m) * 1.0).toFixed(4); // rIp 1.0
  const mixB = +(m * 0.88 + (1 - m) * 0.88).toFixed(4);
  const dirU = path.join(TMP, 'unchanged');
  RZ.saveSample(KEY, sample({ evAA: 6 }), { dir: dirU });
  const strip = (t) => { const c = JSON.parse(JSON.stringify(t)); for (const g of Object.values(c.groups)) for (const k of Object.keys(g)) if (/meas$/.test(k)) delete g[k]; return c; };
  const base = { dir: dirU, rIp: 1, rOop: 0.88 };
  const t0 = strip(RZ.buildGroupTable(KEY, base));
  const g0 = t0.groups.G1;
  const wantBTN = new Array(N).fill(mix(avg));
  check('unchanged: R arrays equal the values computed from the formula', JSON.stringify(g0.BTN) === JSON.stringify(wantBTN) && g0.BB.every((x) => x === mixB), `R ${g0.BTN[0]}`);
  check('unchanged: version, info, counts, n, m, groups, averages', t0.version === RZ.samplesVersion(KEY, { dir: dirU }) && t0.info === '1 flop sample in 1 group'
    && t0.counts.G1 === 1 && g0.n === 1 && g0.m === +m.toFixed(4) && g0.groups === 1 && g0.BTNavg === avg && g0.BBavg === 0.88 && g0.terminals === 1);
  const same = (o) => { const t = strip(RZ.buildGroupTable(KEY, { ...base, ...o })); return t.version === t0.version && t.info === t0.info && JSON.stringify(t.groups) === JSON.stringify(t0.groups); };
  check('unchanged: the new options left off or switched off give the same table', same({ onlyCurrent: false }) && same({ onlyCurrent: undefined }) && same({ currentRanges: { t1: { BTN: R_AA, BB: R_AA } } }));
}

// ---- N1: a damped file that exists but is broken must not fall back silently ----
const dirBad = path.join(TMP, 'bad');
RZ.saveDampedTable(KEY, dtab(1, 0.5), { dir: dirBad });
const bad2 = path.join(dirBad, KEY, 'damped', 'r02.json');
fs.writeFileSync(bad2, '{"group": "damped table", "groups": {');
let n1 = null; try { RZ.loadDampedTable(KEY, { dir: dirBad }); } catch (e) { n1 = e; }
check('N1: a corrupt newest damped file throws and names the file', !!n1 && n1.message.includes(bad2), n1 && n1.message.slice(0, 80));
fs.writeFileSync(bad2, JSON.stringify({ group: 'something else', groups: {} }));
check('N1: a newest file that is not a damped table throws too', throws(() => RZ.loadDampedTable(KEY, { dir: dirBad })));
fs.rmSync(bad2);
check('N1: with the broken file gone the older round loads again; a folder with no damped file is still null', RZ.loadDampedTable(KEY, { dir: dirBad }).damped.round === 1 && RZ.loadDampedTable(KEY, { dir: path.join(TMP, 'nothing') }) === null);

const dirOnly = path.join(TMP, 'only');
RZ.saveDampedTable(KEY, dtab(1, 0.5), { dir: dirOnly });
check('a folder with only a damped file has no samples', RZ.buildGroupTable(KEY, { dir: dirOnly }) === null && RZ.samplesVersion(KEY, { dir: dirOnly }) === null);

// ---- engine ----
(async () => {
  const P = { iterations: 10 };
  const key = eng.spotKey(eng.normalizeParams(P));
  const base = process.env.REALIZATION_SAMPLES_DIR;
  check('engine: no damped file, no samples = flat (null table)', eng.loadTable(eng.normalizeParams(P)) === null);
  const grp = (v) => ({ ip: 'BTN', oop: 'BB', n: 9, m: 0.6, terminals: 1, BTN: flat(v), BTNavg: v, BTNmeas: flat(1), BB: flat(v), BBavg: v, BBmeas: flat(1) });
  const mk = (v) => ({ round: 4, alpha: 0.5, groups: { 'SRP BTN vs BB': grp(v) } });
  RZ.saveDampedTable(key, mk(0.95), { dir: base });
  const P1 = eng.normalizeParams(P);
  const t1 = eng.loadTable(P1);
  check('engine: loadTable returns the damped table', t1 && t1.damped && t1.damped.round === 4 && /^damped-r04-/.test(t1.version), t1 && t1.version);
  const r1 = await eng.solve(P, () => {}, { noCache: true });
  check('engine: solve uses it and names the round', /damped table r04/.test(r1.stats.realization) && r1.stats.calibration.source === 'damped', r1.stats.realization);
  check('engine: loadTable of flat realization stays null', eng.loadTable(eng.normalizeParams({ ...P, realization: 'flat' })) === null);
  const f1 = eng.cacheFile(P1, t1);
  RZ.saveDampedTable(key, { ...mk(0.9), round: 5 }, { dir: base });
  const t2 = eng.loadTable(P1);
  check('engine: cache key changes with the damped version', t2.damped.round === 5 && eng.cacheFile(P1, t2) !== f1 && eng.cacheFile(P1, t1) === f1);
  const flatFile = eng.cacheFile(P1, null);
  check('engine: cache key of a flat solve is not the damped one', flatFile !== f1);
  const explicit = { key, version: 'explicit-1', info: 'explicit table', groups: { 'SRP BTN vs BB': { ...grp(1.0) } }, counts: { 'SRP BTN vs BB': 9 } };
  const r3 = await eng.solve(P, () => {}, { noCache: true, table: explicit });
  check('engine: opts.table overrides the damped table', /explicit table/.test(r3.stats.realization), r3.stats.realization);
  const r4 = await eng.solve(P, () => {}, { noCache: true, table: null });
  check('engine: opts.table null = flat', /^flat/.test(r4.stats.realization), r4.stats.realization);
  const rf = eng.rfi(r1);
  check('engine: rfi(sol) gives five seats in percent', Object.keys(rf).join() === 'UTG,HJ,CO,BTN,SB' && Object.values(rf).every((x) => x > 0 && x <= 100), JSON.stringify(rf));
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} FAILED` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
