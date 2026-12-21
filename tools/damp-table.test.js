'use strict';
// Tests for tools/damp-table.js (runDamp, refusals, seed, CLI). Run: node tools/damp-table.test.js
// Synthetic samples in a temp dir; the preflop solves are tiny (20 iterations). The groups are in the six-player tree
// ('SRP BTN vs BB', 'SRP CO vs BB'), so the RFI rows of the solves differ and can be asserted on.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'damp-tool-'));
const RZ = require('../lib/realization');
const six = require('../engines/sixmax-preflop');
const { className } = require('../lib/equity');
const { runDamp, runSeed, runReseed, runSeedTable, convergenceLine } = require('./damp-table');

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const rejects = async (f, re) => { try { await f(); return false; } catch (e) { return !!e.refusal && re.test(e.message); } };
const close = (a, b) => Math.abs(a - b) < 1e-3;
const SEATS = ['UTG', 'HJ', 'CO', 'BTN', 'SB'];
const row2 = (v) => Object.fromEntries(SEATS.map((x) => [x, v]));
const sameRfi = (a, b) => SEATS.every((s) => a[s] === b[s]);
const RZ_IDX_AA = (() => { for (let i = 0; i < 169; i++) if (className(i) === 'AA') return i; return -1; })();

const SPOT = { stack: 100 }, ITER = 20;
const KEY = six.spotKey(six.normalizeParams(SPOT));
const CACHE = path.join(__dirname, '..', 'cache');
const cacheList = () => { try { return fs.readdirSync(CACHE).sort(); } catch (e) { return []; } };
// Other jobs may write to the same cache folder while this runs: a new file counts only if it holds a solve of this test (20 iterations).
const newTestFiles = (before) => cacheList().filter((f) => !before.includes(f)).filter((f) => { try { return JSON.parse(fs.readFileSync(path.join(CACHE, f), 'utf8')).params.iterations === ITER; } catch (e) { return false; } });
const solveCalls = [];
const realSolve = six.solve;
six.solve = (raw, onProgress, opts) => { solveCalls.push({ opts: opts || {}, mine: !!(opts && opts.fromTest) }); return realSolve(raw, onProgress, opts); };
const BOARDS = ['2c7d9h', '3c8dTh', '4d9cJs', '5h6s2d', 'Kc3d8h', 'QdTs4c'];
// t1: group 'SRP BTN vs BB' (IP BTN); t2: group 'SRP CO vs BB' (IP CO).
const TERM = { t1: { group: 'SRP BTN vs BB', ip: 'BTN' }, t2: { group: 'SRP CO vs BB', ip: 'CO' } };
const rangesOf = (t, aa = 1) => ({ [TERM[t].ip]: { AA: aa, KK: 1 }, BB: { AA: aa, KK: 1 } });
const termsOf = (names, aa = 1) => Object.fromEntries(names.map((t) => [t, { flop: { ranges: rangesOf(t, aa) } }]));
// R(AA) = ev / (pot x eq) = ev / 8 for the IP seat.
function put(dir, t, board, evAA, aa = 1, createdAt = '2026-12-01T00:00:00Z') {
  const { group, ip } = TERM[t], ranges = rangesOf(t, aa);
  RZ.saveSample(KEY, { terminalKey: t, board, pot: 10, rangesHash: RZ.rangesHash(ranges), ranges, createdAt,
    solver: { iterations: 100, exploitabilityPctPot: 0.5 }, ev: { [ip]: { AhAd: evAA }, BB: {} }, eq: { [ip]: { AhAd: 0.8 }, BB: {} }, group, oop: 'BB', ip }, { dir });
}
const fill = (dir, names, evAA, aa, createdAt) => { for (const t of names) for (const b of BOARDS) put(dir, t, b, evAA, aa, createdAt); };
const load = (d) => RZ.loadDampedTable(KEY, { dir: d });
const dirOf = (n) => path.join(TMP, n);
const run = (dir, parent, extra = {}) => runDamp({ spot: SPOT, spotKey: KEY, terminals: termsOf(['t1', 't2']), flops: BOARDS, parent, dir, iterations: ITER, ...extra });
const damped = (d) => path.join(RZ.spotDir(KEY, { dir: d }), 'damped');
const dampedFiles = (d) => { try { return fs.readdirSync(damped(d)).sort(); } catch (e) { return []; } };
// The same solve the tool does, made here: explicit table, no cache.
async function solveRfi(table) {
  const counts = Object.fromEntries(Object.entries(table.groups).map(([g, x]) => [g, x.n]));
  return six.rfi(await six.solve({ ...SPOT, iterations: ITER, realization: 'calibrated' }, () => {}, { table: { ...table, counts, version: 'test-' + RZ.rangesHash(table.groups), info: 'test' }, noCache: true, fromTest: true }));
}
const cli = (args, cwd) => spawnSync(process.execPath, [path.join(__dirname, 'damp-table.js'), ...args], { encoding: 'utf8', cwd });

(async () => {
  const cacheBefore = cacheList();
  const logs = [];
  console.log = ((l) => (...a) => { if (/^damp |^###/.test(String(a[0]))) logs.push(String(a[0])); else l(...a); })(console.log); // hide the convergence lines, keep them for the verdict checks

  // ---- refusals ----
  const d = dirOf('a');
  for (const b of BOARDS.slice(0, 3)) put(d, 't1', b, 20);
  check('refuses below the minimum coverage, writes nothing', await rejects(() => run(d, { version: null, round: 0 }), /coverage 0\.25/) && !load(d) && !dampedFiles(d).length);
  fill(d, ['t1', 't2'], 20);
  check('refuses a plan without a table field', await rejects(() => run(d, undefined), /no "table" field/));
  check('refuses a damped table the plan did not use', await (async () => { RZ.saveDampedTable(KEY, { round: 1, groups: {} }, { dir: dirOf('x') }); return rejects(() => run(dirOf('x'), { version: null, round: 0 }), /plan used none/); })());
  check('refuses a plan of another spot', await rejects(() => run(d, { version: null, round: 0 }, { spotKey: '6max-000000000000' }), /plan is for spot/));

  // ---- round 1: D = T, flat-free RFI rows ----
  const samplesBefore = RZ.samplesVersion(KEY, { dir: d });
  const r1 = await run(d, { version: null, round: 0 });
  const t1 = load(d);
  const T1 = RZ.buildGroupTable(KEY, { dir: d, rIp: 1, rOop: 0.88, currentRanges: termsOf(['t1', 't2']) && { t1: rangesOf('t1'), t2: rangesOf('t2') }, onlyCurrent: true });
  check('first damped round saves r01 with alpha 1 and D = measured', r1.round === 1 && t1.damped.round === 1 && t1.damped.alpha === 1 && close(t1.groups['SRP BTN vs BB'].BTN[0], T1.groups['SRP BTN vs BB'].BTN[0]), `R(AA) ${t1.groups['SRP BTN vs BB'].BTN[0]}`);
  check('stores coverage, parent and both RFI rows', t1.damped.coverage === 1 && t1.damped.parent === null && SEATS.every((s) => t1.damped.rfi.measured[s] > 0 && t1.damped.rfi.damped[s] > 0));
  const flatRfi = six.rfi(await six.solve({ ...SPOT, iterations: ITER, realization: 'flat' }, () => {}, { noCache: true, fromTest: true }));
  check('round 1 RFI rows are not the flat solve (the groups are in the tree)', !sameRfi(r1.rfi.measured, flatRfi) && !sameRfi(r1.rfi.damped, flatRfi), `measured ${JSON.stringify(r1.rfi.measured)} flat ${JSON.stringify(flatRfi)}`);
  check('round 1: measured = damped (D = T, no previous table)', sameRfi(r1.rfi.measured, r1.rfi.damped));
  check('round 1 verdict: no convergence test', /first damped round: D = measured, no convergence test/.test(logs[logs.length - 1] || '') && r1.converged === false, logs[logs.length - 1]);
  check('the damped file does not change the samples version', RZ.samplesVersion(KEY, { dir: d }) === samplesBefore);

  // ---- round 2: only t1 re-solved, with new ranges and other values; parent = r01 ----
  const R2 = termsOf(['t1'], 0.5); // AA at 0.5 in t1: another ranges hash
  fill(d, ['t1'], 4, 0.5, '2026-12-02T00:00:00Z');
  check('refuses a table of another parent', await rejects(() => run(d, { version: 'damped-r01-other', round: 1 }, { terminals: R2 }), /plan used damped-r01-other/));
  const T2 = RZ.buildGroupTable(KEY, { dir: d, rIp: 1, rOop: 0.88, currentRanges: { t1: R2.t1.flop.ranges }, onlyCurrent: true });
  const prev = load(d);
  const r2 = await run(d, { version: prev.version, round: 1 }, { terminals: R2 });
  const t2 = load(d);
  const gB = 'SRP BTN vs BB', gC = 'SRP CO vs BB';
  const want2 = t1.groups[gB].BTN[0] + 0.5 * (T2.groups[gB].BTN[0] - t1.groups[gB].BTN[0]);
  check('second round blends: D1 + 0.5 x (T2 - D1)', r2.round === 2 && close(t2.groups[gB].BTN[0], want2) && !close(want2, T2.groups[gB].BTN[0]), `R(AA) ${t2.groups[gB].BTN[0]}`);
  check('second round keeps the group it did not solve', JSON.stringify(t2.groups[gC]) === JSON.stringify(t1.groups[gC]) && !T2.groups[gC]);
  check('second round has a parent and convergence flags', t2.damped.parent === prev.version && typeof r2.converged === 'boolean' && t2.damped.alpha === 0.5);
  check('round 2: measured and damped RFI rows differ', !sameRfi(r2.rfi.measured, r2.rfi.damped), `measured ${JSON.stringify(r2.rfi.measured)} damped ${JSON.stringify(r2.rfi.damped)}`);
  const verdict = logs[logs.length - 1] || '';
  const step = Math.max(...SEATS.map((s) => Math.abs(r2.rfi.damped[s] - prev.damped.rfi.damped[s]))), gap = Math.max(...SEATS.map((s) => Math.abs(r2.rfi.measured[s] - prev.damped.rfi.damped[s])));
  const expectVerdict = step < 1 && gap < 2 ? 'converged' : 'continue';
  check('verdict line carries both RFI rows, step, gap and the verdict', verdict.includes(`max step ${step.toFixed(2)}`) && verdict.includes(`max measured gap ${gap.toFixed(2)}`) && verdict.endsWith(expectVerdict)
    && verdict.includes('BTN ' + r2.rfi.measured.BTN.toFixed(1)) && r2.converged === (expectVerdict === 'converged'), verdict);
  const synthetic = (m, dm, pv) => convergenceLine(KEY, 2, 0.5, 1, { measured: m, damped: dm }, pv);
  const row = (v) => Object.fromEntries(SEATS.map((s) => [s, v]));
  check('verdict text: converged under 1.0 / 2.0, otherwise continue', synthetic(row(21.5), row(20.5), row(20)).endsWith('converged') && synthetic(row(21.5), row(20.5), row(20)).includes('max measured gap 1.50')
    && synthetic(row(23), row(20.5), row(20)).endsWith('continue') && synthetic(row(21), row(21.5), row(20)).endsWith('continue'));

  // S3: measured is solved from T_k over the previous damped table, not from T_k alone
  const over = RZ.dampGroupTables(prev, T2, 1);
  const wantMeasured = await solveRfi(over), tAlone = await solveRfi(T2);
  check('S3: rfi.measured = solve of T_k laid over the previous damped table', sameRfi(r2.rfi.measured, wantMeasured), `${JSON.stringify(r2.rfi.measured)} vs ${JSON.stringify(wantMeasured)}`);
  check('S3: and it is not the solve of T_k alone (the group t2 did not solve keeps its damped values)', !sameRfi(r2.rfi.measured, tAlone), JSON.stringify(tAlone));
  check('S3: round 1 still solves T_k alone', sameRfi(r1.rfi.measured, await solveRfi(T1)));

  // ---- excludeGroups: a group left out of the round is dropped from the new damped table, not carried on ----
  {
    const e = dirOf('ex');
    fill(e, ['t1', 't2'], 20);
    await run(e, { version: null, round: 0 });
    const E1 = load(e);
    fill(e, ['t1'], 4, 0.5, '2026-12-02T00:00:00Z');
    const re = await run(e, { version: E1.version, round: 1 }, { terminals: R2, excludeGroups: [gC], alpha: 0.5 });
    const E2 = load(e);
    check('excludeGroups: the excluded group is not in the new damped table (otherwise kept from D_{k-1})', re.round === 2 && !E2.groups[gC] && !!E2.groups[gB] && Object.keys(E2.groups).length === 1, Object.keys(E2.groups).join(', '));
    const T2e = RZ.buildGroupTable(KEY, { dir: e, rIp: 1, rOop: 0.88, currentRanges: { t1: R2.t1.flop.ranges }, onlyCurrent: true });
    check('excludeGroups: the kept group blends as before, alpha 0.5 accepted', close(E2.groups[gB].BTN[0], E1.groups[gB].BTN[0] + 0.5 * (T2e.groups[gB].BTN[0] - E1.groups[gB].BTN[0])) && E2.damped.alpha === 0.5 && E2.damped.parent === E1.version);
    check('excludeGroups: measured RFI = solve of T_k over D_{k-1} without the group', sameRfi(re.rfi.measured, await solveRfi(RZ.dampGroupTables(RZ.withoutGroups(E1, [gC]), T2e, 1))));
    check('withoutGroups: same object when nothing to drop, new version and no group otherwise', RZ.withoutGroups(E1, ['4BP CO vs HJ']) === E1 && RZ.withoutGroups(E1, []) === E1 && RZ.withoutGroups(null, [gC]) === null
      && RZ.withoutGroups(E1, [gC]).version !== E1.version && !RZ.withoutGroups(E1, [gC]).groups[gC] && !!E1.groups[gC]);
  }

  // ---- seeded groups (lib/start-seed.js): dropped from D_{k-1}, so D_k holds T_k for them at any alpha; unmeasured is refused ----
  {
    const e = dirOf('seed');
    fill(e, ['t1', 't2'], 20);
    await run(e, { version: null, round: 0 });
    const S1 = load(e);
    const raw = JSON.parse(fs.readFileSync(path.join(damped(e), 'r01.json'), 'utf8'));
    raw.round = 2; raw.parent = S1.version; raw.createdAt = '2026-12-01T12:00:00Z';
    raw.groups[gC] = { ...raw.groups[gC], CO: raw.groups[gC].CO.map(() => 9), seed: { rule: '4bp-role-v1', fourBettor: 'ip', from: ['test'] } };
    fs.writeFileSync(path.join(damped(e), 'r02.json'), JSON.stringify(raw));
    const S2 = load(e);
    fill(e, ['t1', 't2'], 4, 0.5, '2026-12-02T00:00:00Z');
    const both = termsOf(['t1', 't2'], 0.5);
    check('seed: a round that does not measure a seeded group is refused, nothing written', await rejects(() => run(e, { version: S2.version, round: 2 }, { terminals: R2, alpha: 0.5 }), /seeded group\(s\) without samples this round: SRP CO vs BB/) && dampedFiles(e).length === 2);
    await run(e, { version: S2.version, round: 2 }, { terminals: both, alpha: 0.5 });
    const S3 = load(e);
    const T3 = RZ.buildGroupTable(KEY, { dir: e, rIp: 1, rOop: 0.88, currentRanges: { t1: both.t1.flop.ranges, t2: both.t2.flop.ranges }, onlyCurrent: true });
    check('seed: the seeded group takes T_k whole at alpha 0.5 (the seed value 9 does not survive)', JSON.stringify(S3.groups[gC].CO) === JSON.stringify(T3.groups[gC].CO) && !S3.groups[gC].CO.includes(9) && !S3.groups[gC].seed, `${S3.groups[gC].CO[RZ_IDX_AA]} vs T ${T3.groups[gC].CO[RZ_IDX_AA]}`);
    check('seed: the other group blends at 0.5 as before', close(S3.groups[gB].BTN[0], S2.groups[gB].BTN[0] + 0.5 * (T3.groups[gB].BTN[0] - S2.groups[gB].BTN[0])) && S3.damped.parent === S2.version);
  }

  // ---- never overwrites ----
  check('never overwrites: a stale plan is refused by the parent check', await rejects(() => run(d, { version: prev.version, round: 1 }, { terminals: R2 }), /plan used/));
  {
    // The exists check is only reachable when the loader misses a file that is there: stub it.
    const real = RZ.loadDampedTable, before = dampedFiles(d);
    RZ.loadDampedTable = () => null;
    const ok = await rejects(() => run(d, { version: null, round: 0 }, { terminals: R2 }), /damped table r01 exists/);
    RZ.loadDampedTable = real;
    check('never overwrites: the already-exists check refuses and leaves r01 and r02 as they were', ok && JSON.stringify(dampedFiles(d)) === JSON.stringify(before) && JSON.stringify(load(d).groups) === JSON.stringify(t2.groups));
  }
  check('saveDampedTable itself refuses an existing round', (() => { try { RZ.saveDampedTable(KEY, { round: 1, groups: {} }, { dir: d }); return false; } catch (e) { return /already exists/.test(e.message); } })());

  // ---- N1: a broken newest damped file is an error, not a silent fallback ----
  {
    const dn = dirOf('n1'); fill(dn, ['t1', 't2'], 20);
    const f = path.join(damped(dn), 'r01.json'); fs.mkdirSync(damped(dn), { recursive: true }); fs.writeFileSync(f, '{broken');
    let err = null; try { await run(dn, { version: null, round: 0 }); } catch (e) { err = e; }
    check('corrupt newest damped file: runDamp fails naming the file, writes nothing', !!err && err.message.includes(f) && JSON.stringify(dampedFiles(dn)) === JSON.stringify(['r01.json']) && fs.readFileSync(f, 'utf8') === '{broken');
  }

  // ---- only samples of the round's ranges build T ----
  {
    const dj = dirOf('old2'); fill(dj, ['t1', 't2'], 20, 1, '2026-12-01T00:00:00Z');
    for (const b of BOARDS.slice(0, 5)) put(dj, 't1', b, 4, 0.5, '2026-12-02T00:00:00Z');   // t1: 5 of 6 flops re-solved with the new ranges, 1 flop left at the old ranges
    const cur = termsOf(['t1', 't2'], 0.5);
    for (const b of BOARDS) put(dj, 't2', b, 4, 0.5, '2026-12-02T00:00:00Z');
    const rj = await run(dj, { version: null, round: 0 }, { terminals: cur, minCoverage: 0.9 });
    const tj = load(dj);
    const only = RZ.buildGroupTable(KEY, { dir: dj, rIp: 1, rOop: 0.88, currentRanges: Object.fromEntries(Object.entries(cur).map(([k, v]) => [k, v.flop.ranges])), onlyCurrent: true });
    const all = RZ.buildGroupTable(KEY, { dir: dj, rIp: 1, rOop: 0.88, currentRanges: Object.fromEntries(Object.entries(cur).map(([k, v]) => [k, v.flop.ranges])) });
    check('runDamp builds T from the samples of the current ranges only', tj.groups[gB].n === 5 && tj.groups[gB].n === only.groups[gB].n && all.groups[gB].n === 6 && close(tj.groups[gB].BTN[0], only.groups[gB].BTN[0]) && rj.coverage === +(11 / 12).toFixed(4), `n ${tj.groups[gB].n}, coverage ${rj.coverage}`);
    check('older-round samples do not count towards coverage', rj.coverage < 1);
    // a folder with only old-ranges samples has no T at all
    const dk = dirOf('old3'); fill(dk, ['t1', 't2'], 20, 1);
    check('only samples of an older round: refused, nothing written', await rejects(() => run(dk, { version: null, round: 0 }, { terminals: termsOf(['t1', 't2'], 0.5), minCoverage: 0 }), /no samples with the round/) && !dampedFiles(dk).length);
  }

  // ---- S2: the tool's solves never touch the engine's solve cache ----
  const toolCalls = solveCalls.filter((c) => !c.mine);
  check('S2: every solve of the tool passes noCache', toolCalls.length >= 6 && toolCalls.every((c) => c.opts.noCache === true), `${toolCalls.length} solves`);
  check('S2: the solves of the tool leave no new file in the engine cache folder', newTestFiles(cacheBefore).length === 0, newTestFiles(cacheBefore).join());

  // ---- seed ----
  const A = dirOf('sa'), B = dirOf('sb'), T = dirOf('target');
  put(A, 't1', BOARDS[0], 12); put(B, 't1', BOARDS[0], 16);
  const s = await runSeed({ spot: SPOT, from: [A, B], round: 3, dir: T, iterations: ITER });
  const ts = load(T);
  const tA = RZ.buildGroupTable(KEY, { dir: A, rIp: 1, rOop: 0.88 }), tB = RZ.buildGroupTable(KEY, { dir: B, rIp: 1, rOop: 0.88 });
  check('seed is the mean of the two folders', s.round === 3 && ts.damped.round === 3 && close(ts.groups[gB].BTN[0], (tA.groups[gB].BTN[0] + tB.groups[gB].BTN[0]) / 2), `R(AA) ${ts.groups[gB].BTN[0]}`);
  check('seed: measured = last folder alone, damped differs', sameRfi(s.rfi.measured, await solveRfi(tB)) && !sameRfi(s.rfi.measured, s.rfi.damped));
  check('seed refuses an existing round', await rejects(() => runSeed({ spot: SPOT, from: [A, B], round: 3, dir: T, iterations: ITER }), /never overwritten/));
  {
    // S4 in a seed: AA measured only in the newer folder takes its value (no blend with a fallback); KK only in the older folder stays
    const A2 = dirOf('sa2'), B2 = dirOf('sb2'), T2d = dirOf('target2');
    const kkSample = (board) => { const ranges = rangesOf('t1'); return { terminalKey: 't1', board, pot: 10, rangesHash: RZ.rangesHash(ranges), ranges, createdAt: '2026-12-01T00:00:00Z', solver: { iterations: 100, exploitabilityPctPot: 0.5 },
      ev: { BTN: { KhKd: 10 }, BB: {} }, eq: { BTN: { KhKd: 0.8 }, BB: {} }, group: gB, oop: 'BB', ip: 'BTN' }; };
    RZ.saveSample(KEY, kkSample(BOARDS[0]), { dir: A2 });
    put(B2, 't1', BOARDS[1], 16);
    await runSeed({ spot: SPOT, from: [A2, B2], round: 1, dir: T2d, iterations: ITER });
    const tt = load(T2d).groups[gB];
    const a2 = RZ.buildGroupTable(KEY, { dir: A2, rIp: 1, rOop: 0.88 }).groups[gB], b2 = RZ.buildGroupTable(KEY, { dir: B2, rIp: 1, rOop: 0.88 }).groups[gB];
    const cl = (n) => { for (let i = 0; i < 169; i++) if (className(i) === n) return i; };
    const iAA = cl('AA'), iKK = cl('KK');
    check('seed: a class only the newer folder measured takes its value, no blend', a2.BTNmeas[iAA] === 0 && b2.BTNmeas[iAA] === 1 && tt.BTN[iAA] === b2.BTN[iAA] && tt.BTN[iAA] !== +((a2.BTN[iAA] + b2.BTN[iAA]) / 2).toFixed(4));
    check('seed: a class only the older folder measured keeps its value; flags are the union', tt.BTN[iKK] === a2.BTN[iKK] && tt.BTNmeas[iAA] === 1 && tt.BTNmeas[iKK] === 1);
  }

  // ---- estimator: recorded in the file, never blended across estimators ----
  {
    const BAL = 'balanced';
    const de = dirOf('est'); fill(de, ['t1', 't2'], 20);
    const re1 = await run(de, { version: null, round: 0 }, { estimator: BAL });
    const te1 = load(de), raw1 = JSON.parse(fs.readFileSync(path.join(damped(de), 'r01.json'), 'utf8'));
    check('estimator: round 1 file records the estimator and its parameters', re1.round === 1 && raw1.estimator && raw1.estimator.name === 'balanced' && raw1.estimator.minSide === 2 && raw1.estimator.smooth === 0.5 && te1.estimator.name === 'balanced');
    check('estimator: the default estimator leaves no estimator field in its file', JSON.parse(fs.readFileSync(path.join(damped(d), 'r02.json'), 'utf8')).estimator === undefined && load(d).estimator === undefined);
    check('estimator: group tables of the round carry the fill flags', te1.groups[gB].BTNfill && te1.groups[gB].BTNfill.length === 169);
    fill(de, ['t1'], 4, 0.5, '2026-12-02T00:00:00Z');
    const R2e = termsOf(['t1'], 0.5);
    check('estimator: a default round on a balanced parent is refused, nothing written', await rejects(() => run(de, { version: te1.version, round: 1 }, { terminals: R2e }), /refusing to blend/) && dampedFiles(de).join() === 'r01.json');
    check('estimator: a balanced round on a default parent is refused', await rejects(() => run(d, { version: load(d).version, round: 2 }, { terminals: R2e, estimator: BAL }), /refusing to blend/) && dampedFiles(d).join() === 'r01.json,r02.json');
    check('estimator: an unknown estimator is refused', await rejects(() => run(de, { version: te1.version, round: 1 }, { terminals: R2e, estimator: 'fancy' }), /unknown estimator/));
    const re2 = await run(de, { version: te1.version, round: 1 }, { terminals: R2e, estimator: BAL });
    const te2 = load(de);
    check('estimator: the same estimator blends and keeps the record', re2.round === 2 && te2.estimator.name === 'balanced' && te2.damped.parent === te1.version);
    // seed
    const Ts = dirOf('seedest');
    await runSeed({ spot: SPOT, from: [de], round: 1, dir: Ts, iterations: ITER, estimator: BAL });
    check('estimator: a seed records it too', load(Ts).estimator.name === 'balanced');
    // reseed from the default-estimator table in d
    const before = dampedFiles(d).join();
    const dry = await runReseed({ spot: SPOT, from: d, dir: dirOf('reseed'), iterations: ITER, dry: true });
    check('reseed --dry names the next round file and writes nothing', dry.dry && /r03\.json$/.test(dry.file) && !fs.existsSync(dirOf('reseed')));
    const rs = await runReseed({ spot: SPOT, from: d, dir: dirOf('reseed'), iterations: ITER });
    const tr = load(dirOf('reseed')), old = load(d);
    check('reseed: saved as the next round with the estimator, the parent and both RFI rows', rs.round === 3 && tr.damped.round === 3 && tr.estimator.name === 'balanced' && tr.damped.parent === old.version && SEATS.every((x) => tr.damped.rfi.damped[x] > 0 && tr.damped.rfi.measured[x] > 0));
    check('reseed: the source folder is unchanged', dampedFiles(d).join() === before && load(d).version === old.version);
    check('reseed: refuses a table that already uses the estimator', await rejects(() => runReseed({ spot: SPOT, from: dirOf('reseed'), dir: dirOf('reseed2'), iterations: ITER }), /already uses/));
    check('reseed: refuses an existing target', await rejects(() => runReseed({ spot: SPOT, from: d, dir: dirOf('reseed'), iterations: ITER }), /never overwritten/));
    // iterations: stored, and a round at another count than its parent's gets no verdict
    check('iterations: stored in the damped file and read back', JSON.parse(fs.readFileSync(path.join(damped(de), 'r02.json'), 'utf8')).iterations === ITER && te2.damped.iterations === ITER);
    const re3 = await run(de, { version: te2.version, round: 2 }, { terminals: R2e, estimator: BAL, iterations: ITER + 10 });
    const line3 = logs[logs.length - 1] || '';
    check('iterations: a round at another iteration count than its parent is saved but "not comparable", never converged', re3.round === 3 && re3.converged === false && /not comparable \(the parent solved 20 iterations, this round 30\)/.test(line3) && !/converged$|continue$/.test(line3), line3.slice(-80));
    const same = await run(de, { version: load(de).version, round: 3 }, { terminals: R2e, estimator: BAL, iterations: ITER + 10 });
    check('iterations: the same count again gives a verdict', same.round === 4 && !/not comparable/.test(logs[logs.length - 1] || ''));
    check('iterations: a parent file without the count is not comparable either', (() => { const l = convergenceLine(KEY, 2, 0.5, 1, { measured: row2(21), damped: row2(21) }, row2(21), '', "the parent's iteration count is not recorded, this round 3000"); return /not comparable/.test(l) && !/converged$/.test(l); })());
    // reseed: one round's folder only
    const dx = dirOf('mixed'); fill(dx, ['t1', 't2'], 20);
    await run(dx, { version: null, round: 0 });
    put(dx, 't1', BOARDS[0], 4, 0.5, '2026-12-02T00:00:00Z');
    check('reseed: a folder with samples of two rounds is refused with a clear message', await rejects(() => runReseed({ spot: SPOT, from: dx, dir: dirOf('reseedx'), iterations: ITER }), /more than one round/) && !fs.existsSync(dirOf('reseedx')));
    const rd = cli(['--reseed', '--preset', 'rake5-open-2.5bb', '--from', d, '--from', dx, '--dir', dirOf('reseedy')]);
    check('CLI: --reseed with two --from folders is refused with exit 1', rd.status === 1 && /one --from folder/.test(rd.stderr));
    const rc = cli(['--reseed', '--preset', 'rake5-open-2.5bb', '--dir', dirOf('reseed3')]);
    check('CLI: --reseed without --from is refused with exit 1', rc.status === 1 && /refused/.test(rc.stderr));
  }

  // ---- CLI: exit code 1 on each refusal, nothing written ----
  {
    const dc = dirOf('cli'); fill(dc, ['t1', 't2'], 20);
    const planOk = { spot: SPOT, spotKey: KEY, terminals: termsOf(['t1', 't2']), flops: BOARDS, iterations: ITER, table: { version: null, round: 0 } };
    const writePlan = (n, p) => { const f = path.join(TMP, n + '.json'); fs.writeFileSync(f, JSON.stringify(p)); return f; };
    const snapshot = () => JSON.stringify([dampedFiles(dc), RZ.samplesVersion(KEY, { dir: dc })]);
    const before = snapshot();
    const cases = {
      'no --dir': ['--plan', writePlan('p0', planOk)],
      'no plan and no --seed': ['--dir', dc],
      'plan without a table field': ['--plan', writePlan('p1', { ...planOk, table: undefined }), '--dir', dc],
      'plan of another spot': ['--plan', writePlan('p2', { ...planOk, spotKey: '6max-000000000000' }), '--dir', dc],
      'parent that is not in the data': ['--plan', writePlan('p3', { ...planOk, table: { version: 'damped-r01-x', round: 1 } }), '--dir', dc],
      'coverage below the minimum': ['--plan', writePlan('p4', { ...planOk, flops: [...BOARDS, '6c7c8c', '9d9h2s'] }), '--dir', dc, '--minCoverage', '0.99'],
      'no samples of the round': ['--plan', writePlan('p5', { ...planOk, terminals: termsOf(['t1', 't2'], 0.5) }), '--dir', dc, '--minCoverage', '0'],
      'seed without --from': ['--seed', '--preset', 'rake5-open-2.5bb', '--round', '1', '--dir', dc],
      'seed with an unknown preset': ['--seed', '--preset', 'nope', '--from', dc, '--round', '1', '--dir', dc],
    };
    for (const [name, args] of Object.entries(cases)) {
      const r = cli(args);
      check(`CLI refusal (${name}): exit 1, "refused", nothing written`, r.status === 1 && /damp-table: refused:/.test(r.stderr) && snapshot() === before, `exit ${r.status} ${(r.stderr || '').split('\n')[0].slice(0, 90)}`);
    }
    const dd = dirOf('cli2'); fill(dd, ['t1', 't2'], 20);
    const seedExisting = ['--seed', '--preset', 'rake5-open-2.5bb', '--from', dd, '--round', '1', '--dir', dd];
    const ex = path.join(RZ.spotDir(six.spotKey(six.normalizeParams(JSON.parse(fs.readFileSync(path.join(__dirname, 'presets.json'), 'utf8'))['sixmax-calibration']['rake5-open-2.5bb'].spot || {})), { dir: dd }), 'damped', 'r01.json');
    fs.mkdirSync(path.dirname(ex), { recursive: true }); fs.writeFileSync(ex, 'keep');
    const r = cli(seedExisting);
    check('CLI refusal (seed target exists): exit 1 and the file is untouched', r.status === 1 && /refused/.test(r.stderr) && fs.readFileSync(ex, 'utf8') === 'keep', `exit ${r.status}`);
  }
  // ---- seed of a calSet spot from a table of the same game (--seed-table), and frozen groups through later rounds ----
  {
    const SPOT3 = { stack: 100, calSet: 'test-set' };
    const KEY3 = six.spotKey(six.normalizeParams(SPOT3));
    check('seed-table: the calSet spot has its own key', KEY3 !== KEY && /^6max-[0-9a-f]{12}$/.test(KEY3), KEY3);
    const src = dirOf('seed-src');
    const base = load(dirOf('a'));
    const srcFile = RZ.saveDampedTable(KEY, { round: 2, alpha: 0.5, parent: 'damped-r01-x', coverage: 1, rfi: { measured: row2(20), damped: row2(21) }, groups: base.groups, iterations: ITER }, { dir: src });
    const srcText = fs.readFileSync(srcFile, 'utf8');
    const seedT = dirOf('seed-t');
    const seed = (extra = {}) => runSeedTable({ file: srcFile, spot: SPOT3, groups: ['SRP HJ vs BB'], round: 1, dir: seedT, iterations: ITER, ...extra });
    check('seed-table: refuses a spot without calSet', await rejects(() => seed({ spot: SPOT }), /calSet/));
    check('seed-table: refuses measured groups that the file has', await rejects(() => seed({ groups: ['SRP CO vs BB', 'SRP HJ vs BB'] }), /already in the seed.*SRP CO vs BB/));
    check('seed-table: refuses another iteration count', await rejects(() => seed({ iterations: ITER + 10 }), /solved at 20 iterations/));
    check('seed-table: refuses another estimator', await rejects(() => seed({ estimator: 'balanced' }), /estimator/));
    check('seed-table: refuses a group that is not in the tree', await rejects(() => seed({ groups: ['SRP XX vs BB'] }), /not groups of/));
    const wrong = RZ.saveDampedTable(six.spotKey(six.normalizeParams({ stack: 90 })), { round: 1, groups: base.groups, iterations: ITER }, { dir: dirOf('seed-wrong') });
    check('seed-table: refuses a file of another spot', await rejects(() => seed({ file: wrong }), /must be <dir>\/6max-/));
    check('seed-table: refusals wrote nothing', !fs.existsSync(seedT));
    const s = await seed();
    const t3 = RZ.loadDampedTable(KEY3, { dir: seedT });
    const raw3 = JSON.parse(fs.readFileSync(s.file, 'utf8'));
    check('seed-table: saved as r01 of the calSet spot with every group byte-identical', s.round === 1 && t3.damped.round === 1 && JSON.stringify(raw3.groups) === JSON.stringify(base.groups));
    check('seed-table: source records file sha1, spot, round, version, frozen and measured groups', raw3.source && raw3.source.spotKey === KEY && raw3.source.round === 2
      && raw3.source.sha1 === require('crypto').createHash('sha1').update(srcText).digest('hex') && raw3.source.version === `damped-r02-${raw3.source.sha1.slice(0, 12)}`
      && raw3.source.frozen.join() === Object.keys(base.groups).join() && raw3.source.measured.join() === 'SRP HJ vs BB' && raw3.parent === raw3.source.version && raw3.iterations === ITER);
    check('seed-table: one solve for both rows, equal to a solve with the source table (same game)', sameRfi(raw3.rfi.measured, raw3.rfi.damped) && sameRfi(raw3.rfi.damped, await solveRfi(base)));
    check('seed-table: the source file is unchanged', fs.readFileSync(srcFile, 'utf8') === srcText);
    check('seed-table: refuses an existing target', await rejects(() => seed(), /never overwritten/));
    // Rounds 2 and 3 measure only 'SRP HJ vs BB' (terminal tH, IP HJ): the seed's groups stay byte-identical.
    const rangesH = (aa = 1) => ({ HJ: { AA: aa, KK: 1 }, BB: { AA: aa, KK: 1 } });
    const putH = (evAA, aa = 1, createdAt = '2026-12-03T00:00:00Z') => { for (const b of BOARDS) RZ.saveSample(KEY3, { terminalKey: 'tH', board: b, pot: 10, rangesHash: RZ.rangesHash(rangesH(aa)), ranges: rangesH(aa), createdAt,
      solver: { iterations: 100, exploitabilityPctPot: 0.5 }, ev: { HJ: { AhAd: evAA }, BB: {} }, eq: { HJ: { AhAd: 0.8 }, BB: {} }, group: 'SRP HJ vs BB', oop: 'BB', ip: 'HJ' }, { dir: seedT }); };
    const runH = (parent, aa = 1) => runDamp({ spot: SPOT3, spotKey: KEY3, terminals: { tH: { flop: { ranges: rangesH(aa) } } }, flops: BOARDS, parent, dir: seedT, iterations: ITER });
    putH(4);
    const h2 = await runH({ version: t3.version, round: 1 });
    const t32 = RZ.loadDampedTable(KEY3, { dir: seedT });
    const frozenSame = (t) => Object.keys(base.groups).every((g) => JSON.stringify(t.groups[g]) === JSON.stringify(raw3.groups[g]));
    check('round 2 after the seed: the new group is taken as measured, the seed groups are byte-identical', h2.round === 2 && !!t32.groups['SRP HJ vs BB'] && frozenSame(t32));
    putH(12, 0.5, '2026-12-04T00:00:00Z'); // newer: the sample store keeps the newer of two samples of a board
    const h3 = await runH({ version: t32.version, round: 2 }, 0.5);
    const t33 = RZ.loadDampedTable(KEY3, { dir: seedT });
    const a2 = t32.groups['SRP HJ vs BB'].HJ[RZ_IDX_AA], a3 = t33.groups['SRP HJ vs BB'].HJ[RZ_IDX_AA];
    check('round 3: the new group is blended (it moved), the seed groups are still byte-identical', h3.round === 3 && a3 !== a2 && frozenSame(t33), `R(AA) ${a2} -> ${a3}`);
    check('the plain spot folder holds no table of the calSet spot', !fs.existsSync(RZ.spotDir(KEY3, { dir: src })) && !fs.existsSync(RZ.spotDir(KEY, { dir: seedT })));
  }

  check('S2: still no new file in the engine cache folder after everything', newTestFiles(cacheBefore).length === 0);
  console.log(fails ? `\n${fails} FAILED` : '\nall passed');
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
