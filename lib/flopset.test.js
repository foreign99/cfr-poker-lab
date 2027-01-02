'use strict';
// Tests for named, weighted flop sets (lib/flops.js flopSet, lib/flopsets/*.json, makeSample flopWeight, poolR weights, mixK).
// Run: node lib/flopset.test.js   Synthetic samples in a temp dir; no flop solve.
const fs = require('fs');
const os = require('os');
const path = require('path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'flopset-test-'));
process.env.REALIZATION_SAMPLES_DIR = path.join(TMP, 'samples');
const RZ = require('./realization');
const { flopSet, flopSubset } = require('./flops');
const { N, className } = require('./equity');

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const close = (a, b, e = 1e-4) => Math.abs(a - b) < e;
const throws = (f, re) => { try { f(); return false; } catch (e) { return re ? re.test(e.message) : true; } };
const cls = (n) => { for (let i = 0; i < N; i++) if (className(i) === n) return i; };

// ---- the committed sets ----
const SETS = { 'flopset2-a39': 39, 'flopset2-b39': 39, 'flopset2-bc78': 78, 'flopset2-d39': 39, 'flopset2-e39': 39, 'flopset2-f39': 39, 'flopset2-g39': 39 };
const MIX_K = { 'flopset2-d39': 0, 'flopset2-e39': 0, 'flopset2-f39': 0, 'flopset2-g39': 0 }; // no pull; the others keep m at 0.8
const RANKS = '23456789TJQKA';
// Shares over all 22,100 flops: each rank, each pair rank (two or three cards of it), each pair of ranks (both on the flop),
// paired, two-tone and monotone. Same shares, weighted, for a set.
function shares(list) { // list: [[board, weight]]
  const rank = new Array(13).fill(0), pairRank = new Array(13).fill(0), both = new Array(169).fill(0);
  let paired = 0, mono = 0, two = 0, tot = 0;
  for (const [b, w] of list) {
    const rs = [0, 2, 4].map((i) => RANKS.indexOf(b[i])), ss = new Set([1, 3, 5].map((i) => b[i])).size;
    for (let r = 0; r < 13; r++) { if (rs.includes(r)) rank[r] += w; if (rs.filter((x) => x === r).length >= 2) pairRank[r] += w; }
    for (let a = 0; a < 13; a++) for (let c = a + 1; c < 13; c++) if (rs.includes(a) && rs.includes(c)) both[a * 13 + c] += w;
    if (new Set(rs).size < 3) paired += w;
    if (ss === 1) mono += w; if (ss === 2) two += w;
    tot += w;
  }
  const d = (x) => x / tot;
  return { rank: rank.map(d), pairRank: pairRank.map(d), both: both.map(d), paired: d(paired), mono: d(mono), two: d(two) };
}
const pop = (() => {
  const SU = 'cdhs', n = (x) => RANKS[x >> 2] + SU[x & 3], all = [];
  for (let a = 0; a < 52; a++) for (let b = a + 1; b < 52; b++) for (let c = b + 1; c < 52; c++) all.push([n(a) + n(b) + n(c), 1]);
  return shares(all);
})();
const maxDev = (x, y, idx) => Math.max(...idx.map((i) => Math.abs(x[i] - y[i])));
const ALL13 = [...Array(13).keys()], PAIRS = []; for (let a = 0; a < 13; a++) for (let c = a + 1; c < 13; c++) PAIRS.push(a * 13 + c);
const loaded = {};
// f39 and g39 were built last and had fewer unused rank patterns to choose from: a little outside two limits alone, inside them together.
const LIMITS = { 'flopset2-f39': { shape: 0.021 }, 'flopset2-g39': { both: 0.012 } };
for (const [name, n] of Object.entries(SETS)) {
  let s = null, err = '';
  try { s = flopSet(name); } catch (e) { err = e.message; }
  check(`${name}: loads`, !!s, err);
  if (!s) continue;
  loaded[name] = s;
  check(`${name}: ${n} distinct boards, weights above 0 with mean 1`, s.boards.length === n && new Set(s.boards).size === n
    && close(s.boards.reduce((a, b) => a + s.weights[b], 0) / n, 1, 1e-3), `${s.boards.length} boards`);
  check(`${name}: weights between 0.3 and 2`, s.boards.every((b) => s.weights[b] >= 0.3 && s.weights[b] <= 2));
  check(`${name}: mixK is 0 or keeps m = n / (n + mixK) at 0.8, the 20-flop value`, name in MIX_K ? s.mixK === MIX_K[name] : close(n / (n + s.mixK), 0.8, 1e-9), `mixK ${s.mixK}`);
  const w = shares(s.boards.map((b) => [b, s.weights[b]])), lim = { both: 0.01, shape: 0.02, ...LIMITS[name] };
  const dr = maxDev(w.rank, pop.rank, ALL13), dp = maxDev(w.pairRank, pop.pairRank, ALL13), db = maxDev(w.both, pop.both, PAIRS);
  check(`${name}: every rank's weighted share within 0.6 point of all flops`, dr < 0.006, `largest ${(100 * dr).toFixed(2)} points`);
  check(`${name}: every pair rank's share within 0.4 point (trips for the hands holding that rank)`, dp < 0.004, `largest ${(100 * dp).toFixed(2)} points`);
  check(`${name}: every pair of ranks within ${100 * lim.both} points of its 3.40% (two pair for the hand of those ranks)`, db < lim.both, `largest ${(100 * db).toFixed(2)} points`);
  check(`${name}: paired, two-tone and monotone shares within ${100 * lim.shape} points of all flops`, ['paired', 'two', 'mono'].every((k) => Math.abs(w[k] - pop[k]) < lim.shape));
}
if (loaded['flopset2-a39'] && loaded['flopset2-b39']) {
  const a = new Set(loaded['flopset2-a39'].boards);
  check('flopset2-a39 and flopset2-b39 share no board', !loaded['flopset2-b39'].boards.some((b) => a.has(b)));
}
if (loaded['flopset2-a39'] && loaded['flopset2-bc78']) {
  const a = new Set(loaded['flopset2-a39'].boards), bc = new Set(loaded['flopset2-bc78'].boards);
  check('flopset2-bc78 holds all of flopset2-b39 and no board of flopset2-a39', loaded['flopset2-b39'].boards.every((b) => bc.has(b)) && ![...bc].some((b) => a.has(b)));
}
{
  const a = loaded['flopset2-a39'], raw = flopSet('flopset2-a39-raw');
  check('flopset2-a39-raw: the boards and weights of flopset2-a39, mixK 0 and no shrink', JSON.stringify([raw.boards, raw.weights]) === JSON.stringify([a.boards, a.weights]) && raw.mixK === 0 && !raw.shrink);
}
{
  const pattern = (b) => [0, 2, 4].map((i) => RANKS.indexOf(b[i])).sort((x, y) => y - x).join('-');
  const old = new Set([...loaded['flopset2-a39'].boards, ...loaded['flopset2-bc78'].boards].map(pattern));
  const d = loaded['flopset2-d39'], e = loaded['flopset2-e39'], all = [...d.boards, ...e.boards];
  check('flopset2-d39 and -e39: no rank pattern of the older sets or of each other', !all.some((b) => old.has(pattern(b))) && !e.boards.some((b) => d.boards.map(pattern).includes(pattern(b))));
  const f = loaded['flopset2-f39'], g = loaded['flopset2-g39'], used = new Set([...old, ...all.map(pattern)]);
  check('flopset2-f39: no rank pattern of the older sets; flopset2-g39: one, and none of f39', !f.boards.some((b) => used.has(pattern(b))) && g.boards.filter((b) => used.has(pattern(b))).length === 1 && !g.boards.some((b) => f.boards.map(pattern).includes(pattern(b))));
  const fg = shares([f, g].flatMap((s) => s.boards.map((b) => [b, s.weights[b]])));
  check('flopset2-f39 and -g39 together: inside the usual limits', maxDev(fg.both, pop.both, PAIRS) < 0.01 && ['paired', 'two', 'mono'].every((k) => Math.abs(fg[k] - pop[k]) < 0.02));
  for (const [x, y, pair] of [[d, e, 'de'], [f, g, 'fg']]) {
    const w = { ...x.weights, ...y.weights }, parts = [`flopset2-${pair}4`, `flopset2-${pair}74`].map(flopSet), got = parts.flatMap((s) => s.boards);
    check(`flopset2-${pair}4 and -${pair}74 split the 78 boards and keep their weights`, got.length === 78 && new Set(got).size === 78 && parts.every((s) => s.mixK === 0 && s.boards.every((b) => s.weights[b] === w[b])));
  }
}
check('flopSet: unknown name throws', throws(() => flopSet('no-such-set'), /unknown flop set/));
check('flopSet: malformed name throws', throws(() => flopSet('../x'), /flop set name/) && throws(() => flopSet(''), /flop set name/));
check('flopSubset(20) unchanged (the stale-fix set)', flopSubset(20).join(' ') === 'Qc9c8c Ks5s5d 7h3s3h AdJh8h Ah7d3d KhTc9c Ks5s4h Qh8h6d Jd9d5c Td9d3s 9c7c4h 7c6s2c KdTsTc 7s7h3d AdTc7s KhJc8s QcJd7s JhTd5s Tc7h5s 8d5h2s');

// ---- makeSample ----
const stats = { iterations: 50, exploitabilityPctPot: 0.5, rootEv: { oop: { KhKd: 3 }, ip: { AhAd: 6 } }, rootEq: { oop: { KhKd: 0.4 }, ip: { AhAd: 0.8 } } };
const base = { terminalKey: 't1', board: '2c7d9h', pot: 10, ranges: { BTN: { AA: 1 }, BB: { KK: 1 } }, stats, oop: 'BB', ip: 'BTN', group: 'G1', createdAt: '2026-12-01T00:00:00Z' };
const s0 = RZ.makeSample(base), s00 = RZ.makeSample({ ...base, flopWeight: 0 }), s1 = RZ.makeSample({ ...base, flopWeight: 1.25 });
check('makeSample: no flopWeight field without a weight (same bytes as before)', !('flopWeight' in s0) && JSON.stringify(s0) === JSON.stringify(s00));
check('makeSample: flopWeight recorded, everything else as without it', s1.flopWeight === 1.25 && JSON.stringify({ ...s1, flopWeight: undefined }) === JSON.stringify({ ...s0, flopWeight: undefined }));

// ---- poolR ----
// Two boards in the same texture group (rainbow, unpaired, low): the texture weights count them equally; flop weights 3 and 1 count
// the first three times. BTN AA: board 1 R = 6 / (10 x 0.8) = 0.75, board 2 R = 2 / (10 x 0.8) = 0.25.
function sample({ board, evAA, fw, term = 't1' }) {
  const s = { terminalKey: term, board, pot: 10, ranges: { BTN: { AA: 1 }, BB: { KK: 1 } }, createdAt: '2026-12-01T00:00:00Z',
    solver: { iterations: 50, exploitabilityPctPot: 0.5 }, group: 'G1', oop: 'BB', ip: 'BTN',
    ev: { BTN: { AhAd: evAA }, BB: { KhKd: 3 } }, eq: { BTN: { AhAd: 0.8 }, BB: { KhKd: 0.4 } } };
  s.rangesHash = RZ.rangesHash(s.ranges);
  if (fw) s.flopWeight = fw;
  return s;
}
check('test boards share a texture group', RZ.texGroup('2c7d9h') === RZ.texGroup('3c8d4h'));
const opts = (dir, x = {}) => ({ dir, rIp: 1, rOop: 0.88, mixK: 0, ...x });
const put = (dir, list) => list.forEach((s) => RZ.saveSample('k', s, { dir }));
const dPlain = path.join(TMP, 'plain'), dW = path.join(TMP, 'weighted'), dMix = path.join(TMP, 'mixed'), dK = path.join(TMP, 'mixk');
put(dPlain, [sample({ board: '2c7d9h', evAA: 6 }), sample({ board: '3c8d4h', evAA: 2 })]);
put(dW, [sample({ board: '2c7d9h', evAA: 6, fw: 3 }), sample({ board: '3c8d4h', evAA: 2, fw: 1 })]);
put(dMix, [sample({ board: '2c7d9h', evAA: 6, fw: 3 }), sample({ board: '3c8d4h', evAA: 2 })]);
const iAA = cls('AA');
const gP = RZ.buildGroupTable('k', opts(dPlain)).groups.G1, gW = RZ.buildGroupTable('k', opts(dW)).groups.G1, gM = RZ.buildGroupTable('k', opts(dMix)).groups.G1;
check('poolR without flop weights: texture weights, both boards equal, R(AA) = 8 / 16 = 0.5', close(gP.BTN[iAA], 0.5), String(gP.BTN[iAA]));
check('poolR with flop weights: R(AA) = (3 x 6 + 2) / (3 x 8 + 8) = 0.625', close(gW.BTN[iAA], 0.625), String(gW.BTN[iAA]));
check('poolR, some samples without a weight: those are left out, R(AA) = 0.75', close(gM.BTN[iAA], 0.75), String(gM.BTN[iAA]));
// mixK: m = n / (n + mixK) with n = 2 and mixK 0.5 gives m 0.8: R = 0.8 x 0.625 + 0.2 x 1.0 (flat in position) = 0.7.
put(dK, [sample({ board: '2c7d9h', evAA: 6, fw: 3 }), sample({ board: '3c8d4h', evAA: 2, fw: 1 })]);
const gK = RZ.buildGroupTable('k', opts(dK, { mixK: 0.5 })).groups.G1;
check('buildGroupTable mixK: m 0.8, R(AA) = 0.7', close(gK.BTN[iAA], 0.7) && gK.m === 0.8, `${gK.BTN[iAA]} m ${gK.m}`);

// ---- calibrate-sixmax.js refuses a --flops that does not match the set (before any solve) ----
const { spawnSync } = require('child_process');
const tool = path.join(__dirname, '..', 'tools', 'calibrate-sixmax.js');
const run = (args) => spawnSync(process.execPath, [tool, ...args, '--samples-dir', path.join(TMP, 'cal')], { encoding: 'utf8' });
const bad = run(['--preset', 'rake5-open-2.5bb-flopset2', '--flops', '20', '--dry']);
check('calibrate-sixmax: --flops 20 with a 39-board set is refused', bad.status === 1 && /has 39 boards, --flops gives 20/.test(bad.stderr), bad.stderr.trim());
const unk = run(['--flopSet', 'no-such-set', '--dry']);
check('calibrate-sixmax: unknown flop set is refused', unk.status === 1 && /unknown flop set/.test(unk.stderr), unk.stderr.trim().split('\n')[0]);

// ---- damp-table.js --seed-copy refusals (no solve) ----
const { runSeedCopy } = require('../tools/damp-table');
const presets = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'tools', 'presets.json'), 'utf8'))['sixmax-calibration'];
const pr = presets['rake5-open-2.5bb-flopset2'];
const six = require('../engines/sixmax-preflop');
const srcKey = six.spotKey(six.normalizeParams({ ...pr.spot, calSet: 'threebet-v1' }));
const groups = String(pr.group).split(',').map((g) => g.trim());
const srcDir = path.join(TMP, 'seed', srcKey, 'damped');
fs.mkdirSync(srcDir, { recursive: true });
const fake = { group: 'damped table', round: 13, alpha: 0.25, iterations: 3000, estimator: require('./realization-balanced').estimatorSpec('balanced'), groups: { [groups[0]]: { ip: 'BTN', oop: 'BB', n: 1 } } };
fs.writeFileSync(path.join(srcDir, 'r13.json'), JSON.stringify(fake));
const refusal = async (o, re, name) => {
  try { await runSeedCopy({ file: path.join(srcDir, 'r13.json'), fromCalSet: 'threebet-v1', spot: pr.spot, groups, round: 1, dir: path.join(TMP, 'target'), iterations: 3000, estimator: 'balanced', ...o }); check(name, false, 'no refusal'); }
  catch (e) { check(name, !!e.refusal && re.test(e.message), e.message); }
};
(async () => {
  check('source key of the seed copy is the stale-fix key 6max-e27f07e6d613', srcKey === '6max-e27f07e6d613', srcKey);
  await refusal({ fromCalSet: pr.spot.calSet }, /nothing to copy/, 'seed-copy: same calSet refused');
  await refusal({ fromCalSet: 'other-set' }, /seed file must be/, 'seed-copy: file of another spot refused');
  await refusal({}, /not in the seed file/, 'seed-copy: preset groups missing from the file refused');
  await refusal({ iterations: 1000 }, /iterations/, 'seed-copy: other iteration count refused');
  await refusal({ estimator: undefined }, /estimator/, 'seed-copy: other estimator refused');
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(fails ? `\n${fails} FAILED` : '\nall passed');
  process.exit(fails ? 1 : 0);
})();
