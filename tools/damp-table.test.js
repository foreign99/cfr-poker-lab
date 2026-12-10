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
const { runDamp, runSeed, runSeedTable, runSeedCalSet, runReseed, seedTableGroups, convergenceLine, maxDiff, STEP_LIMIT } = require('./damp-table');

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const rejects = async (f, re) => { try { await f(); return false; } catch (e) { return !!e.refusal && re.test(e.message); } };
const close = (a, b) => Math.abs(a - b) < 1e-3;
const SEATS = ['UTG', 'HJ', 'CO', 'BTN', 'SB'];
const row2 = (v) => Object.fromEntries(SEATS.map((x) => [x, v]));
const sameRfi = (a, b) => SEATS.every((s) => a[s] === b[s]);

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

  // ---- maxDiff: seats are the union of both rows (no solve) ----
  const NINE = ['UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO', 'BTN', 'SB'];
  const row9 = (f) => Object.fromEntries(NINE.map((s, i) => [s, f(i)]));
  check('maxDiff: nine-seat rows compare every seat', Math.abs(maxDiff(row9((i) => 10 + i), row9((i) => 10 + i + (i === 7 ? 0.8 : 0.1))) - 0.8) < 1e-9);
  const short = row9((i) => 10 + i); delete short['UTG+2'];
  check('maxDiff: a seat missing on either side is NaN, never under the limit', [maxDiff(row9(() => 10), short), maxDiff(short, row9(() => 10))].every((d) => Number.isNaN(d) && !(d < STEP_LIMIT)));
  check('maxDiff: six-seat rows still work', maxDiff({ UTG: 10, HJ: 12 }, { UTG: 10.5, HJ: 11 }) === 1);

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
  // ---- seed from a table of another seat layout (N2) ----
  {
    const PRESETS = JSON.parse(fs.readFileSync(path.join(__dirname, 'presets.json'), 'utf8'))['sixmax-calibration'];
    const NINE_SPOT = PRESETS['rake5-open-2.5bb-9max'].spot, SIX_SPOT = PRESETS['rake5-open-2.5bb'].spot || {};
    const IT = 10;
    const vec = (base) => Array.from({ length: 169 }, (_, c) => +(base + c / 1000).toFixed(4));
    const mkGroup = (ip, oop, base) => ({ n: 20, m: 0.8, groups: 3, terminals: 1, ip, oop,
      [ip]: vec(base), [ip + 'avg']: base, [ip + 'meas']: vec(0).map((_, c) => (c % 2 ? 1 : 0)),
      [oop]: vec(base + 0.5), [oop + 'avg']: base + 0.5, [oop + 'meas']: vec(0).map(() => 1) });
    const writeDamped = (name, groups, round = 7) => {
      const f = path.join(TMP, name, '6max-aaaaaaaaaaaa', 'damped', `r${String(round).padStart(2, '0')}.json`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify({ group: 'damped table', createdAt: '2026-12-01T00:00:00Z', round, alpha: 0.5, parent: null, coverage: 1, rfi: null, groups }));
      return f;
    };
    const sha = (f) => require('crypto').createHash('sha1').update(fs.readFileSync(f)).digest('hex');
    const sixSrc = { 'SRP UTG vs BB': mkGroup('UTG', 'BB', 1.0), 'SRP BTN vs BB': mkGroup('BTN', 'BB', 0.9) };
    const withDir = (name) => ({ dir: dirOf(name), round: 1, iterations: IT });

    // renaming: whole tokens only, and every per-seat field
    const RZR = RZ.renameGroupKey;
    check('renameGroupKey: whole tokens ("UTG" never hits "UTG+1")', RZR('SRP UTG vs BB', 'UTG', 'LJ') === 'SRP LJ vs BB' && RZR('SRP UTG+1 vs UTG', 'UTG', 'LJ') === 'SRP UTG+1 vs LJ' && RZR('3BP BTN vs BB', 'UTG', 'LJ') === '3BP BTN vs BB');
    const g1 = mkGroup('UTG+1', 'UTG', 1.2), r1g = RZ.renameSeatGroup(g1, 'UTG', 'LJ');
    check('renameSeatGroup: UTG+1 and its fields stay, the UTG fields and oop move to LJ', r1g.ip === 'UTG+1' && r1g.oop === 'LJ' && r1g['UTG+1'] && !r1g['UTG'] && r1g.LJ && r1g.LJavg === g1.UTGavg && JSON.stringify(r1g.LJmeas) === JSON.stringify(g1.UTGmeas) && JSON.stringify(r1g['UTG+1meas']) === JSON.stringify(g1['UTG+1meas']));
    const g2 = mkGroup('UTG', 'BB', 1.0), r2g = RZ.renameSeatGroup(g2, 'UTG', 'LJ');
    check('renameSeatGroup: ip, <pos>, <pos>avg, <pos>meas renamed, other fields kept, input unchanged', r2g.ip === 'LJ' && r2g.oop === 'BB' && JSON.stringify(r2g.LJ) === JSON.stringify(g2.UTG) && r2g.LJavg === g2.UTGavg && JSON.stringify(r2g.LJmeas) === JSON.stringify(g2.UTGmeas) && r2g.BB && r2g.n === 20 && r2g.m === 0.8 && !('UTG' in r2g) && g2.ip === 'UTG' && 'UTG' in g2 && r2g.LJ !== g2.UTG);
    // fill flags: expected key sets and values written out by hand (not computed with renameSeatGroup)
    const fa = { n: 7, m: 0.5, groups: 2, terminals: 1, ip: 'UTG', oop: 'BB', UTG: [1, 2], UTGavg: 1.5, UTGmeas: [1, 0], UTGfill: [0, 1], BB: [3, 4], BBavg: 3.5, BBmeas: [1, 1], BBfill: [0, 0] };
    const fb = { n: 7, m: 0.5, groups: 2, terminals: 1, ip: 'UTG+1', oop: 'UTG', 'UTG+1': [5, 6], 'UTG+1avg': 5.5, 'UTG+1meas': [1, 1], 'UTG+1fill': [1, 0], UTG: [7, 8], UTGavg: 7.5, UTGmeas: [0, 1], UTGfill: [1, 1] };
    const wantA = { n: 7, m: 0.5, groups: 2, terminals: 1, ip: 'LJ', oop: 'BB', LJ: [1, 2], LJavg: 1.5, LJmeas: [1, 0], LJfill: [0, 1], BB: [3, 4], BBavg: 3.5, BBmeas: [1, 1], BBfill: [0, 0] };
    const wantB = { n: 7, m: 0.5, groups: 2, terminals: 1, ip: 'UTG+1', oop: 'LJ', 'UTG+1': [5, 6], 'UTG+1avg': 5.5, 'UTG+1meas': [1, 1], 'UTG+1fill': [1, 0], LJ: [7, 8], LJavg: 7.5, LJmeas: [0, 1], LJfill: [1, 1] };
    const ra = RZ.renameSeatGroup(fa, 'UTG', 'LJ'), rb = RZ.renameSeatGroup(fb, 'UTG', 'LJ');
    check('renameSeatGroup with fill flags: LJfill exists with the UTG values, no key starts with UTG', JSON.stringify(ra) === JSON.stringify(wantA) && JSON.stringify(rb) === JSON.stringify(wantB) && !Object.keys(ra).some((k) => k.startsWith('UTG')) && Object.keys(rb).filter((k) => k.startsWith('UTG')).every((k) => k.startsWith('UTG+1')) && Array.isArray(ra.LJfill) && ra.LJfill !== fa.UTGfill && fa.UTGfill.length === 2 && 'UTGfill' in fa);

    // pure builder: copies come from the unrenamed source group
    const built = seedTableGroups(sixSrc, { from: 'UTG', to: 'HJ' }, [{ group: 'SRP UTG vs BB', targets: ['CO', 'UTG'] }]);
    check('seedTableGroups: renamed groups plus one copy per target seat', JSON.stringify(Object.keys(built).sort()) === JSON.stringify(['SRP BTN vs BB', 'SRP CO vs BB', 'SRP HJ vs BB', 'SRP UTG vs BB']));
    check('seedTableGroups: a copy is the unrenamed source with the seat replaced (copy to UTG keeps UTG)', built['SRP CO vs BB'].ip === 'CO' && JSON.stringify(built['SRP CO vs BB'].CO) === JSON.stringify(sixSrc['SRP UTG vs BB'].UTG) && built['SRP UTG vs BB'].ip === 'UTG' && JSON.stringify(built['SRP UTG vs BB'].UTGmeas) === JSON.stringify(sixSrc['SRP UTG vs BB'].UTGmeas) && built['SRP HJ vs BB'].ip === 'HJ');
    check('seedTableGroups: does not change its input', sixSrc['SRP UTG vs BB'].ip === 'UTG' && 'UTG' in sixSrc['SRP UTG vs BB']);

    // six-seat run through the function: groups, source, loadDampedTable
    const f6 = writeDamped('src6', sixSrc);
    const o6 = { file: f6, spot: SIX_SPOT, rename: { from: 'UTG', to: 'HJ' }, copies: [{ group: 'SRP UTG vs BB', targets: ['CO'] }], ...withDir('seed6') };
    const k6 = six.spotKey(six.normalizeParams(SIX_SPOT));
    const res6 = await runSeedTable(o6);
    const l6 = RZ.loadDampedTable(k6, { dir: dirOf('seed6') }), raw6 = JSON.parse(fs.readFileSync(res6.file, 'utf8'));
    check('seed table: loadDampedTable reads it (round 1, alpha 0.5, no parent, no coverage)', !!l6 && l6.damped.round === 1 && l6.damped.alpha === 0.5 && l6.damped.parent === null && l6.damped.coverage === null && JSON.stringify(Object.keys(l6.groups).sort()) === JSON.stringify(['SRP BTN vs BB', 'SRP CO vs BB', 'SRP HJ vs BB']));
    check('seed table: source stored (file, sha1, spotKey, round, rename, copies)', raw6.source && raw6.source.file === path.resolve(f6) && raw6.source.sha1 === sha(f6) && raw6.source.spotKey === '6max-aaaaaaaaaaaa' && raw6.source.round === 7
      && JSON.stringify(raw6.source.rename) === '{"from":"UTG","to":"HJ"}' && JSON.stringify(raw6.source.copies) === '[{"group":"SRP UTG vs BB","targets":["CO"]}]');
    check('seed table: one solve gives both RFI rows, equal, and the seed is not the flat solve', SEATS.every((x) => raw6.rfi.measured[x] > 0) && sameRfi(raw6.rfi.measured, raw6.rfi.damped) && l6.damped.rfi.damped.UTG === raw6.rfi.damped.UTG);
    check('seed table: values are the source values (renamed, copied), flags kept', JSON.stringify(l6.groups['SRP HJ vs BB'].HJ) === JSON.stringify(sixSrc['SRP UTG vs BB'].UTG) && JSON.stringify(l6.groups['SRP CO vs BB'].COmeas) === JSON.stringify(sixSrc['SRP UTG vs BB'].UTGmeas) && JSON.stringify(l6.groups['SRP BTN vs BB']) === JSON.stringify(sixSrc['SRP BTN vs BB']));
    check('seed table: refuses an existing target file, leaves it as it was', await rejects(() => runSeedTable(o6), /never overwritten/) && fs.readFileSync(res6.file, 'utf8') === JSON.stringify(raw6));

    // refusals: nothing written
    const refuse1 = async (name, over, re) => { const o = { ...o6, ...withDir(name), ...over }; const ok = await rejects(() => runSeedTable(o), re); return ok && !fs.existsSync(dirOf(name)); };
    check('seed table: refuses a renamed key that is not a group of the tree', await refuse1('r-unk', { rename: { from: 'UTG', to: 'XX' }, copies: [] }, /not groups of the 6max-.* tree: SRP XX vs BB/));
    check('seed table: refuses a copy target that is not a group of the tree', await refuse1('r-unk2', { copies: [{ group: 'SRP UTG vs BB', targets: ['LJ'] }] }, /not groups of the .* tree: SRP LJ vs BB/));
    check('seed table: refuses two renamed groups with one key (collision)', await refuse1('r-col', { file: writeDamped('src-col', { ...sixSrc, 'SRP HJ vs BB': mkGroup('HJ', 'BB', 0.8) }), copies: [] }, /two groups would be called "SRP HJ vs BB"/));
    check('seed table: refuses a copy whose key is already taken (collision)', await refuse1('r-col2', { copies: [{ group: 'SRP UTG vs BB', targets: ['HJ'] }] }, /two groups would be called "SRP HJ vs BB"/));
    check('seed table: refuses two copies with one key', await refuse1('r-col3', { copies: [{ group: 'SRP UTG vs BB', targets: ['CO'] }, { group: 'SRP UTG vs BB', targets: ['CO'] }] }, /two groups would be called "SRP CO vs BB"/));
    check('seed table: refuses a copy source that is not in the table', await refuse1('r-src', { copies: [{ group: 'SRP CO vs BB', targets: ['CO'] }] }, /"SRP CO vs BB" is not a group of the table/));
    check('seed table: refuses a copy without a rename', await refuse1('r-nor', { rename: null }, /--copy needs --rename/));
    check('seed table: refuses a file that is not a damped table', await refuse1('r-bad', { file: f6.replace('r07', 'r99') }, /cannot read/) && await (async () => { const f = path.join(TMP, 'notdamped.json'); fs.writeFileSync(f, '{"groups":{}}'); return refuse1('r-bad2', { file: f }, /not a damped table file/); })());
    check('seed table: refuses a round that is not a positive integer', await refuse1('r-rnd', { round: 0 }, /needs --round/));

    // CLI (six-seat preset, 10 iterations)
    const dcl = dirOf('cli-seed');
    const rc = cli(['--seed-table', f6, '--preset', 'rake5-open-2.5bb', '--rename', 'UTG=HJ', '--copy', 'SRP UTG vs BB=CO', '--round', '1', '--dir', dcl, '--iterations', String(IT)]);
    const lc = RZ.loadDampedTable(k6, { dir: dcl });
    check('CLI --seed-table: exit 0, table written with the same groups and RFI as the function', rc.status === 0 && !!lc && JSON.stringify(Object.keys(lc.groups).sort()) === JSON.stringify(Object.keys(l6.groups).sort()) && sameRfi(lc.damped.rfi.damped, l6.damped.rfi.damped), `exit ${rc.status} ${(rc.stderr || '').slice(0, 120)}`);
    const rc2 = cli(['--seed-table', f6, '--preset', 'rake5-open-2.5bb', '--rename', 'UTG=HJ', '--copy', 'SRP UTG vs BB=CO', '--round', '1', '--dir', dcl, '--iterations', String(IT)]);
    check('CLI --seed-table: second run refused with exit 1', rc2.status === 1 && /damp-table: refused:/.test(rc2.stderr));
    const rc3 = cli(['--seed-table', f6, '--preset', 'rake5-open-2.5bb', '--rename', 'UTG', '--round', '1', '--dir', dirOf('cli-seed2')]);
    check('CLI --seed-table: a bad --rename is refused with exit 1', rc3.status === 1 && /needs FROM=TO/.test(rc3.stderr) && !fs.existsSync(dirOf('cli-seed2')));
    const rc4 = cli(['--seed-table', f6, '--preset', 'rake5-open-2.5bb', '--copy', 'SRP UTG vs BB', '--rename', 'UTG=HJ', '--round', '1', '--dir', dirOf('cli-seed3')]);
    check('CLI --seed-table: a bad --copy is refused with exit 1', rc4.status === 1 && /needs "GROUP=SEAT,SEAT"/.test(rc4.stderr));

    // nine seats: the plan's rename and copies on a synthetic six-seat table, 10 iterations
    const nineSrc = { 'SRP UTG vs BB': mkGroup('UTG', 'BB', 1.0), 'SRP BB vs SB': mkGroup('BB', 'SB', 0.95), 'SRP UTG vs SB': mkGroup('UTG', 'SB', 1.1) };
    const f9 = writeDamped('src9', nineSrc);
    const k9 = six.spotKey(six.normalizeParams(NINE_SPOT));
    const res9 = await runSeedTable({ file: f9, spot: NINE_SPOT, rename: { from: 'UTG', to: 'LJ' }, copies: [{ group: 'SRP UTG vs BB', targets: ['UTG', 'UTG+1', 'UTG+2'] }, { group: 'SRP UTG vs SB', targets: ['UTG', 'UTG+1', 'UTG+2'] }], ...withDir('seed9') });
    const l9 = RZ.loadDampedTable(k9, { dir: dirOf('seed9') });
    const NINE9 = ['UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO', 'BTN', 'SB'];
    check('seed table, nine seats: key 9max-3b2085064396, 9 groups, loadDampedTable reads them', k9 === '9max-3b2085064396' && res9.file.includes(k9) && !!l9 && Object.keys(l9.groups).length === 9 && ['SRP LJ vs BB', 'SRP LJ vs SB', 'SRP UTG vs BB', 'SRP UTG+1 vs BB', 'SRP UTG+2 vs BB', 'SRP UTG vs SB', 'SRP UTG+1 vs SB', 'SRP UTG+2 vs SB', 'SRP BB vs SB'].every((g) => l9.groups[g]));
    check('seed table, nine seats: UTG+1 copy has ip UTG+1 and the source UTG values; LJ group has LJ fields', l9.groups['SRP UTG+1 vs BB'].ip === 'UTG+1' && JSON.stringify(l9.groups['SRP UTG+1 vs BB']['UTG+1']) === JSON.stringify(nineSrc['SRP UTG vs BB'].UTG) && !('UTG' in l9.groups['SRP UTG+1 vs BB']) && l9.groups['SRP LJ vs SB'].ip === 'LJ' && 'LJmeas' in l9.groups['SRP LJ vs SB']);
    check('seed table, nine seats: RFI rows have the eight nine-seat seats', NINE9.every((x) => l9.damped.rfi.damped[x] > 0 && l9.damped.rfi.measured[x] === l9.damped.rfi.damped[x]));

    // a nine-seat plan made without a seed (parent round 0) is refused before any solve; six seats are unaffected
    const dNo = dirOf('nine-noseed'), nineRun = (parent, dir) => runDamp({ spot: NINE_SPOT, spotKey: k9, terminals: {}, flops: BOARDS, parent, dir, iterations: 10 });
    check('nine seats, plan parent round 0: refused, says the seed r01 must be uploaded first, nothing written', await rejects(() => nineRun({ version: null, round: 0 }, dNo), /nine-seat seed r01 must be uploaded first/) && !fs.existsSync(dNo));
    check('nine seats, plan parent round 1 with no table in the data: still the old parent refusal', await rejects(() => nineRun({ version: 'damped-r01-x', round: 1 }, dNo), /plan used damped-r01-x/));
    check('six seats, plan parent round 0: not refused for a seed (same coverage refusal as before)', await rejects(() => run(dirOf('six-noseed'), { version: null, round: 0 }, { terminals: {} }), /no samples|coverage/));
  }

  // ---- nine seats: reseed of the newest table plus frozen late-seat groups from the renamed six-seat table (E: r04 seed) ----
  {
    const PRESETS = JSON.parse(fs.readFileSync(path.join(__dirname, 'presets.json'), 'utf8'))['sixmax-calibration'];
    const NINE_P = PRESETS['rake5-open-2.5bb-9max'], SIX_P = PRESETS['rake5-open-2.5bb'];
    const K9 = six.spotKey(six.normalizeParams(NINE_P.spot)), K6 = six.spotKey(six.normalizeParams(SIX_P.spot));
    const EARLY = NINE_P.group.split(',');
    const SIX_NAMES = ['SRP UTG vs BB', 'SRP BTN vs HJ', 'SRP BTN vs SB', 'SRP CO vs BB', 'SRP BTN vs BB', 'SRP UTG vs SB', 'SRP HJ vs SB', 'SRP HJ vs BB', 'SRP CO vs SB', '3BP BB vs SB', 'SRP BB vs SB', '3BP BTN vs BB'];
    const FROZEN9 = ['SRP LJ vs BB', 'SRP BTN vs HJ', 'SRP BTN vs SB', 'SRP CO vs BB', 'SRP BTN vs BB', 'SRP LJ vs SB', 'SRP HJ vs SB', 'SRP HJ vs BB', 'SRP CO vs SB', '3BP BB vs SB', 'SRP BB vs SB', '3BP BTN vs BB'];
    const ipOop = (name) => { const t = name.split(' '); return [t[1], t[3]]; };
    const vec = (base) => Array.from({ length: 169 }, (_, c) => +(base + c / 1000).toFixed(4));
    const mk = (name, base, meas = (c) => (c % 2 ? 1 : 0)) => {
      const [ip, oop] = ipOop(name);
      return { n: 20, m: 0.8, groups: 3, terminals: 1, ip, oop, [ip]: vec(base), [ip + 'avg']: base, [ip + 'meas']: vec(0).map((_, c) => meas(c)),
        [oop]: vec(base + 0.5), [oop + 'avg']: base + 0.5, [oop + 'meas']: vec(0).map(() => 1) };
    };
    const BALSPEC = { name: 'balanced', version: 2, minSide: 2, smooth: 0.5, fill: true, fillPasses: 3 };
    const writeTable = (dir, key, round, groups, extra = {}) => {
      const f = path.join(dir, key, 'damped', `r${String(round).padStart(2, '0')}.json`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify({ group: 'damped table', createdAt: '2026-12-01T00:00:00Z', round, alpha: 0.5, parent: null, coverage: 1, rfi: null, ...extra, groups }));
      return f;
    };
    const IT9 = 10;
    const sha = (f) => require('crypto').createHash('sha1').update(fs.readFileSync(f)).digest('hex');
    // parent: nine-seat damped r03 (default estimator): 27 early groups and the 12 old frozen ones, plus one sample set for 'SRP UTG vs BB'
    const D3 = dirOf('fz-r03');
    writeTable(D3, K9, 3, Object.fromEntries([...EARLY, ...FROZEN9].map((g, i) => [g, mk(g, 0.9 + i / 100)])));
    const rg = { UTG: { AA: 1, KK: 1 }, BB: { AA: 1, KK: 1 } };
    RZ.saveSample(K9, { terminalKey: 'tz', board: BOARDS[0], pot: 10, rangesHash: RZ.rangesHash(rg), ranges: rg, createdAt: '2026-12-01T00:00:00Z',
      solver: { iterations: 100, exploitabilityPctPot: 0.5 }, ev: { UTG: { AhAd: 5 }, BB: {} }, eq: { UTG: { AhAd: 0.8 }, BB: {} }, group: 'SRP UTG vs BB', oop: 'BB', ip: 'UTG' }, { dir: D3 });
    // six-seat source (balanced, round 9) in a folder named by the six-seat spot key
    const sixGroups = Object.fromEntries(SIX_NAMES.map((g, i) => [g, mk(g, 1.0 + i / 50)]));
    const F6 = writeTable(dirOf('fz-six'), K6, 9, sixGroups, { estimator: BALSPEC, iterations: 3000 });
    const frozenOpts = { file: F6, expectKey: K6, rename: { from: 'UTG', to: 'LJ' } };
    const base = { spot: NINE_P.spot, from: D3, iterations: IT9, early: EARLY };

    // plain reseed (no frozen groups) and reseed with frozen groups, same input
    const plain = await runReseed({ spot: NINE_P.spot, from: D3, iterations: IT9, dir: dirOf('fz-plain') });
    const fr = await runReseed({ ...base, frozen: frozenOpts, dir: dirOf('fz-out') });
    const out = JSON.parse(fs.readFileSync(fr.file, 'utf8')), pl = JSON.parse(fs.readFileSync(plain.file, 'utf8'));
    const names = Object.keys(out.groups);
    check('frozen reseed, nine seats: key 9max-3b2085064396, exactly 39 groups (27 early + 12 frozen) with the expected names',
      K9 === '9max-3b2085064396' && fr.file.includes(K9) && names.length === 39 && EARLY.length === 27 && FROZEN9.length === 12 && JSON.stringify([...names].sort()) === JSON.stringify([...EARLY, ...FROZEN9].sort()));
    check('frozen reseed: the 12 frozen groups are byte-equal to the renamed six-seat groups (no second estimator pass)',
      FROZEN9.every((g) => { const six6 = SIX_NAMES.find((s) => RZ.renameGroupKey(s, 'UTG', 'LJ') === g); return JSON.stringify(out.groups[g]) === JSON.stringify(RZ.renameSeatGroup(sixGroups[six6], 'UTG', 'LJ')); }));
    check('frozen reseed: the 27 early groups equal a plain --reseed of the same table', EARLY.every((g) => JSON.stringify(out.groups[g]) === JSON.stringify(pl.groups[g])) && JSON.stringify(out.groups['SRP UTG vs BB']) !== JSON.stringify(JSON.parse(fs.readFileSync(path.join(D3, K9, 'damped', 'r03.json'), 'utf8')).groups['SRP UTG vs BB']));
    check('frozen reseed: the frozen groups differ from the old r03 ones (they were replaced)', JSON.stringify(out.groups['SRP BTN vs BB']) !== JSON.stringify(pl.groups['SRP BTN vs BB']));
    const p3 = RZ.loadDampedTable(K9, { dir: D3 }), l4 = RZ.loadDampedTable(K9, { dir: dirOf('fz-out') });
    check('frozen reseed: round 4, parent r03, estimator balanced v2, iterations stored, newest table of the key', fr.round === 4 && out.round === 4 && out.parent === p3.version && out.estimator.name === 'balanced' && out.estimator.version === 2 && out.iterations === IT9 && !!l4 && l4.damped.round === 4);
    const sf = out.source && out.source.frozen;
    check('frozen reseed: source records the six-seat key, round, version, hash, rename and the 12 groups', !!sf && sf.spotKey === K6 && sf.round === 9 && sf.sha1 === sha(F6) && /^damped-r09-[0-9a-f]{12}$/.test(sf.version) && sf.rename.from === 'UTG' && sf.rename.to === 'LJ' && JSON.stringify([...sf.groups].sort()) === JSON.stringify([...FROZEN9].sort()) && out.source.early.length === 27);
    check('frozen reseed: both RFI rows have the eight nine-seat seats', ['UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO', 'BTN', 'SB'].every((x) => out.rfi.damped[x] > 0 && out.rfi.measured[x] > 0));
    check('frozen reseed: the parent folder and the six-seat source are unchanged', RZ.loadDampedTable(K9, { dir: D3 }).version === p3.version && sha(F6) === sf.sha1);

    // refusals: nothing written
    const refuseF = async (name, over, re) => { const dd = dirOf('fz-' + name); let msg = 'no refusal'; const ok = await rejects(async () => { try { return await runReseed({ ...base, dir: dd, frozen: frozenOpts, ...over }); } catch (e) { msg = e.message; throw e; } }, re); if (!ok) console.log('   refuseF ' + name + ': ' + msg.slice(0, 200)); return ok && !fs.existsSync(dd); };
    check('frozen reseed: refuses a missing six-seat source', await refuseF('miss', { frozen: { ...frozenOpts, file: path.join(dirOf('fz-six'), K6, 'damped', 'r10.json') } }, /cannot read/));
    const FW = writeTable(dirOf('src-wrong'), '6max-599a8e5128d0', 9, sixGroups, { estimator: BALSPEC });
    check('frozen reseed: refuses a source with the wrong spot key (another size)', await refuseF('wrong', { frozen: { ...frozenOpts, file: FW } }, /is for spot 6max-599a8e5128d0, expected 6max-2aff7447f57e/));
    const FU = writeTable(path.join(TMP, 'src-nokey'), 'sixseat', 9, sixGroups, { estimator: BALSPEC });
    check('frozen reseed: refuses a source whose folder is not a spot key', await refuseF('nokey', { frozen: { ...frozenOpts, file: FU } }, /is for spot \(unknown/));
    const FD = writeTable(dirOf('src-dflt'), K6, 9, sixGroups);
    check('frozen reseed: refuses a source of the default estimator (no mixing of estimators)', await refuseF('dflt', { frozen: { ...frozenOpts, file: FD } }, /groups of two estimators cannot be mixed/));
    check('frozen reseed: refuses a source without the rename', await refuseF('norn', { frozen: { ...frozenOpts, rename: null } }, /needs --frozen-preset/));
    check('frozen reseed: refuses frozen groups with no early list', await refuseF('noearly', { early: [] }, /needs the early groups/));
    check('frozen reseed: a rename that leaves a parent group without a frozen partner is refused (stray group)', await refuseF('tree', { frozen: { ...frozenOpts, rename: { from: 'UTG', to: 'XX' } } }, /neither early nor in the frozen source/));
    check('frozen reseed: refuses an early group that is also frozen', await refuseF('both', { early: [...EARLY, 'SRP CO vs BB'] }, /both early \(measured\) and frozen: SRP CO vs BB/));
    check('frozen reseed: refuses a parent group that is neither early nor frozen', await refuseF('stray', { frozen: { ...frozenOpts, file: writeTable(dirOf('fz-six2'), K6, 9, Object.fromEntries(SIX_NAMES.slice(1).map((g) => [g, sixGroups[g]])), { estimator: BALSPEC }) } }, /neither early nor in the frozen source: SRP LJ vs BB/));
    check('frozen reseed: refuses an early group missing from the parent', await refuseF('miss2', { early: [...EARLY, 'SRP LJ vs UTG+9'] }, /early groups missing from the reseeded table: SRP LJ vs UTG\+9/));
    check('frozen reseed: refuses an existing round 4', await rejects(() => runReseed({ ...base, dir: dirOf('fz-out'), frozen: frozenOpts }), /never overwritten/));

    // CLI
    const dry = cli(['--reseed', '--preset', 'rake5-open-2.5bb-9max', '--from', D3, '--frozen-from', F6, '--frozen-preset', 'rake5-open-2.5bb', '--rename', 'UTG=LJ', '--dir', dirOf('fz-cli'), '--dry']);
    check('CLI --reseed --frozen-from --dry: exit 0, nothing written', dry.status === 0 && /would write .*r04\.json/.test(dry.stdout) && !fs.existsSync(dirOf('fz-cli')), `exit ${dry.status} ${(dry.stderr || '').slice(0, 150)}`);
    const nop = cli(['--reseed', '--preset', 'rake5-open-2.5bb-9max', '--from', D3, '--frozen-from', F6, '--rename', 'UTG=LJ', '--dir', dirOf('fz-cli2'), '--dry']);
    check('CLI: --frozen-from without --frozen-preset is refused with exit 1', nop.status === 1 && /needs --frozen-preset/.test(nop.stderr));
    const wk = cli(['--reseed', '--preset', 'rake5-open-2.5bb-9max', '--from', D3, '--frozen-from', FW, '--frozen-preset', 'rake5-open-2.5bb', '--rename', 'UTG=LJ', '--dir', dirOf('fz-cli3'), '--dry']);
    check('CLI: a source of the wrong key is refused with exit 1', wk.status === 1 && /expected 6max-2aff7447f57e/.test(wk.stderr));

    // later rounds keep the frozen groups frozen with the balanced estimator (six-seat tree, one group measured, one frozen)
    {
      const ZP = SPOT, ZK = KEY;
      const dz = dirOf('fz-six-damp'); fill(dz, ['t1'], 20);
      await run(dz, { version: null, round: 0 }, { terminals: termsOf(['t1']) });
      const srcZ = { 'SRP UTG vs BB': { ...mk('SRP UTG vs BB', 1.0) } };
      const FZ = writeTable(dirOf('fz-src-z'), K6, 9, srcZ, { estimator: BALSPEC });
      const ro = await runReseed({ spot: ZP, from: dz, dir: dirOf('fz-z'), iterations: ITER, early: [gB], frozen: { file: FZ, expectKey: K6, rename: { from: 'UTG', to: 'CO' } } });
      const z1 = RZ.loadDampedTable(ZK, { dir: dirOf('fz-z') }), frozenBefore = JSON.stringify(z1.groups['SRP CO vs BB']), earlyBefore = JSON.stringify(z1.groups[gB]);
      fill(dirOf('fz-z'), ['t1'], 4, 0.5, '2026-12-03T00:00:00Z');
      const rd = await runDamp({ spot: ZP, spotKey: ZK, terminals: termsOf(['t1'], 0.5), flops: BOARDS, parent: { version: z1.version, round: z1.damped.round }, dir: dirOf('fz-z'), iterations: ITER, estimator: 'balanced' });
      const z2 = RZ.loadDampedTable(ZK, { dir: dirOf('fz-z') });
      check('damped round with the balanced estimator after a frozen reseed: saved as the next round, the frozen group is byte-identical', rd.round === ro.round + 1 && z2.damped.round === rd.round && JSON.stringify(z2.groups['SRP CO vs BB']) === frozenBefore);
      check('damped round: the measured group does move (the round was not a no-op)', JSON.stringify(z2.groups[gB]) !== earlyBefore);
    }
  }

  // ---- seed of a calSet spot from a table of the same game (--seed-table on a calSet preset), and frozen groups through later rounds ----
  {
    const SPOT3 = { stack: 100, calSet: 'test-set' };
    const KEY3 = six.spotKey(six.normalizeParams(SPOT3));
    const IDX_AA = (() => { for (let i = 0; i < 169; i++) if (className(i) === 'AA') return i; return -1; })();
    check('calSet seed: the calSet spot has its own key', KEY3 !== KEY && /^6max-[0-9a-f]{12}$/.test(KEY3), KEY3);
    const src = dirOf('cs-src');
    const base = load(dirOf('a'));
    const srcFile = RZ.saveDampedTable(KEY, { round: 2, alpha: 0.5, parent: 'damped-r01-x', coverage: 1, rfi: { measured: row2(20), damped: row2(21) }, groups: base.groups, iterations: ITER }, { dir: src });
    const srcText = fs.readFileSync(srcFile, 'utf8');
    const seedT = dirOf('cs-t');
    const seed = (extra = {}) => runSeedCalSet({ file: srcFile, spot: SPOT3, groups: ['SRP HJ vs BB'], round: 1, dir: seedT, iterations: ITER, ...extra });
    check('calSet seed: refuses a spot without calSet', await rejects(() => seed({ spot: SPOT }), /calSet/));
    check('calSet seed: refuses measured groups that the file has', await rejects(() => seed({ groups: ['SRP CO vs BB', 'SRP HJ vs BB'] }), /already in the seed.*SRP CO vs BB/));
    check('calSet seed: refuses another iteration count', await rejects(() => seed({ iterations: ITER + 10 }), /solved at 20 iterations/));
    check('calSet seed: refuses another estimator', await rejects(() => seed({ estimator: 'balanced' }), /estimator/));
    check('calSet seed: refuses a group that is not in the tree', await rejects(() => seed({ groups: ['SRP XX vs BB'] }), /not groups of/));
    const wrong = RZ.saveDampedTable(six.spotKey(six.normalizeParams({ stack: 90 })), { round: 1, groups: base.groups, iterations: ITER }, { dir: dirOf('cs-wrong') });
    check('calSet seed: refuses a file of another spot', await rejects(() => seed({ file: wrong }), /must be <dir>\/6max-/));
    check('calSet seed: refusals wrote nothing', !fs.existsSync(seedT));
    const s = await seed();
    const t3 = RZ.loadDampedTable(KEY3, { dir: seedT });
    const raw3 = JSON.parse(fs.readFileSync(s.file, 'utf8'));
    check('calSet seed: saved as r01 of the calSet spot with every group byte-identical', s.round === 1 && t3.damped.round === 1 && JSON.stringify(raw3.groups) === JSON.stringify(base.groups));
    check('calSet seed: source records file sha1, spot, round, version, frozen and measured groups', raw3.source && raw3.source.spotKey === KEY && raw3.source.round === 2
      && raw3.source.sha1 === require('crypto').createHash('sha1').update(srcText).digest('hex') && raw3.source.version === `damped-r02-${raw3.source.sha1.slice(0, 12)}`
      && raw3.source.frozen.join() === Object.keys(base.groups).join() && raw3.source.measured.join() === 'SRP HJ vs BB' && raw3.parent === raw3.source.version && raw3.iterations === ITER);
    check('calSet seed: one solve for both rows, equal to a solve with the source table (same game)', sameRfi(raw3.rfi.measured, raw3.rfi.damped) && sameRfi(raw3.rfi.damped, await solveRfi(base)));
    check('calSet seed: the source file is unchanged', fs.readFileSync(srcFile, 'utf8') === srcText);
    check('calSet seed: refuses an existing target', await rejects(() => seed(), /never overwritten/));
    // Rounds 2 and 3 measure only 'SRP HJ vs BB' (terminal tH, IP HJ): the seed's groups stay byte-identical.
    const rangesH = (aa = 1) => ({ HJ: { AA: aa, KK: 1 }, BB: { AA: aa, KK: 1 } });
    const putH = (evAA, aa = 1, createdAt = '2026-12-03T00:00:00Z') => { for (const b of BOARDS) RZ.saveSample(KEY3, { terminalKey: 'tH', board: b, pot: 10, rangesHash: RZ.rangesHash(rangesH(aa)), ranges: rangesH(aa), createdAt,
      solver: { iterations: 100, exploitabilityPctPot: 0.5 }, ev: { HJ: { AhAd: evAA }, BB: {} }, eq: { HJ: { AhAd: 0.8 }, BB: {} }, group: 'SRP HJ vs BB', oop: 'BB', ip: 'HJ' }, { dir: seedT }); };
    const runH = (parent, aa = 1, alpha) => runDamp({ spot: SPOT3, spotKey: KEY3, terminals: { tH: { flop: { ranges: rangesH(aa) } } }, flops: BOARDS, parent, dir: seedT, iterations: ITER, alpha });
    putH(4);
    const h2 = await runH({ version: t3.version, round: 1 }, 1, 0.25);
    const t32 = RZ.loadDampedTable(KEY3, { dir: seedT });
    const frozenSame = (t) => Object.keys(base.groups).every((g) => JSON.stringify(t.groups[g]) === JSON.stringify(raw3.groups[g]));
    check('round 2 after the seed (alpha 0.25): the new group is taken as measured, the seed groups are byte-identical', h2.round === 2 && !!t32.groups['SRP HJ vs BB'] && frozenSame(t32));
    putH(12, 0.5, '2026-12-04T00:00:00Z'); // newer: the sample store keeps the newer of two samples of a board
    const h3 = await runH({ version: t32.version, round: 2 }, 0.5, 0.25);
    const t33 = RZ.loadDampedTable(KEY3, { dir: seedT });
    const a2 = t32.groups['SRP HJ vs BB'].HJ[IDX_AA], a3 = t33.groups['SRP HJ vs BB'].HJ[IDX_AA];
    check('round 3: the new group is blended (it moved), the seed groups are still byte-identical, alpha 0.25 stored', h3.round === 3 && a3 !== a2 && frozenSame(t33) && t33.damped.alpha === 0.25, `R(AA) ${a2} -> ${a3}`);
    check('the plain spot folder holds no table of the calSet spot', !fs.existsSync(RZ.spotDir(KEY3, { dir: src })) && !fs.existsSync(RZ.spotDir(KEY, { dir: seedT })));
    // CLI: the calSet path refuses --rename (a copy as it is); the plain path is the one tested above
    const rr = cli(['--seed-table', srcFile, '--preset', 'rake5-open-2.5bb-9max-3bet', '--rename', 'UTG=LJ', '--round', '1', '--dir', dirOf('cs-cli')]);
    check('CLI --seed-table on a calSet preset: --rename refused with exit 1, nothing written', rr.status === 1 && /--rename and --copy are not allowed/.test(rr.stderr) && !fs.existsSync(dirOf('cs-cli')), `exit ${rr.status}`);
    const rw = cli(['--seed-table', srcFile, '--preset', 'rake5-open-2.5bb-9max-3bet', '--round', '1', '--dir', dirOf('cs-cli2')]);
    check('CLI --seed-table on the nine-seat calSet preset: a six-seat file is refused before any solve', rw.status === 1 && /must be <dir>\/9max-3b2085064396\/damped/.test(rw.stderr) && !fs.existsSync(dirOf('cs-cli2')), `exit ${rw.status}`);
  }

  check('S2: still no new file in the engine cache folder after everything', newTestFiles(cacheBefore).length === 0);
  console.log(fails ? `\n${fails} FAILED` : '\nall passed');
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
