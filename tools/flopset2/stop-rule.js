'use strict';
// Stop rule of the flopset2 pass (PLAN.md section 4), for one round k. Reads the fetched samples folder, writes stop-rNN.json and
// totals-rNN.json (the same chart totals as stale-fix/scripts/round-totals.js) under --out, and prints a verdict.
//
//  0. Bookkeeping: D_k's parent is D_{k-1}; the round's samples (created after D_{k-1}) cover every planned group x board, all at the
//     plan's floor, all with a flop weight when the preset names a flop set. T_k is rebuilt from them (balanced estimator, the flop
//     set's mixK) and D_k must equal dampGroupTables(D_{k-1}, T_k, alpha of D_k) byte for byte.
//  A. Lag test, per group-seat g (60): d_k(g) = avg R of T_k minus avg R of D_{k-1} (range-weighted group average, the value the damp
//     step blends), z_k(g) = d_k(g) / SE_k(g), SE = leave-one-flop-out jackknife over the round's flops (flop weights applied).
//     Passes when A1 every |z_k| <= 1, or A2 all of: (i) at most 36 of the 60 keep the sign of d_{k-1} (36 is the largest count with
//     one-sided binomial p > 0.05 against "the gaps keep their sign"), (ii) between 23 and 37 of the d_k are positive (two-sided
//     binomial p > 0.05 against "one-sided"), (iii) no |z_k| above 2.5.
//  B. Look-ahead: 3,000-iteration preflop solves of M_k = T_k laid over D_{k-1} (alpha 1, the raw measured table) and of D_k. Passes
//     when every action share of the 30 walked charts differs by under 2.0 points and every seat's RFI by under 0.5.
//  Round k passes when 0, A and B pass. Converged at the first k >= 4 where rounds k-1 and k both pass (r01 is the seed, r02 the fresh
//  round at alpha 1, whose look-ahead gap is zero by construction, so it never counts).
//  Overshoot flag (lower alpha to 0.35 for the next round): 3 or more chart actions with a look-ahead gap over 1 point in both k-1 and k
//  with opposite signs, or at most 22 of the 60 keeping the sign of d_{k-1} (one-sided binomial p < 0.05 towards alternating).
//  From r06 (70 group-seats): 36, 23-37 and 22 are the normal approximation of those binomial limits at n = 60 (n/2 + 1.645 sd,
//  n/2 -/+ 1.96 sd, n/2 - 1.96 sd, sd = sqrt(n)/2), so the limits are recomputed by the same formula for the round's n. The sign
//  counts use only group-seats with a d_{k-1}. The fixed-60 result is kept in lag.old60.
//
// usage: node stop-rule.js <realization-samples dir> <round> [--preset rake5-open-2.5bb-flopset2] [--engine <worktree>] [--threads 4]
//        [--out <dir>] [--no-solve] [--against-parent]   (--no-solve: steps 0 and A only, for a round whose look-ahead is not needed)
// exit 0 = round passes, 2 = round fails (continue), 1 = alarm (bookkeeping fault; stop the pass and report)
// v2: stop-v2.js is evaluated on the same rows (needs stop-r(k-1) and stop-r(k-2) under --out for V3 and V4) and written as res.v2.
// It is a proposal reported alongside; the verdict, the overshoot flag and the exit code above stay those of this rule.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const a = process.argv.slice(2);
const get = (k, d) => { const i = a.indexOf('--' + k); return i < 0 ? d : a[i + 1]; };
const dir = path.resolve(a[0]), round = Number(a[1]);
const ENG = path.resolve(get('engine', 'C:/Projects/sandbox/preflop-trial/cfr-flopset2'));
const PRESET = get('preset', 'rake5-open-2.5bb-flopset2');
const threads = Number(get('threads', 4));
const out = path.resolve(get('out', path.join(__dirname, '..', 'rounds')));
const noSolve = a.includes('--no-solve');
// --against-parent (held-out check): the look-ahead compares M_k with D_{k-1} (the converged table of the other flop set that the
// held-out round was seeded with) instead of D_k. Steps 0 and A are unchanged; the verdict is then the cross-check of PLAN.md 7.
const againstParent = a.includes('--against-parent');
process.env.REALIZATION_SAMPLES_DIR = dir;
const RZ = require(ENG + '/lib/realization');
const six = require(ENG + '/engines/sixmax-preflop');
const { flopSet } = require(ENG + '/lib/flops');
const { COMBOS, className } = require(ENG + '/lib/equity');
const two = (n) => String(n).padStart(2, '0');
const POS = ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'];
const SHARE_LIMIT = 2.0, RFI_LIMIT = 0.5, Z_ALL = 1.0, Z_MAX = 2.5, SAME_MAX = 36, POS_MIN = 23, POS_MAX = 37, ALT_MAX = 22, FLIP_MIN = 3;
const V2 = require('./stop-v2.js'), V2_FIRST_OUT_OF_SAMPLE = 10; // v2 constants were fixed from r06 to r09, so r10 is its first unseen round

const preset = JSON.parse(fs.readFileSync(ENG + '/tools/presets.json', 'utf8'))['sixmax-calibration'][PRESET];
if (!preset) throw new Error(`unknown preset ${PRESET}`);
const P = six.normalizeParams(preset.spot), KEY = six.spotKey(P);
const SET = preset.flopSet ? flopSet(preset.flopSet) : null;
const groupsWanted = preset.group.split(',').map((g) => g.trim());
const alarms = [];
const readD = (n) => { const f = path.join(dir, KEY, 'damped', `r${two(n)}.json`); const t = fs.readFileSync(f, 'utf8'); return { text: t, d: JSON.parse(t) }; };
const Dk = readD(round), Dp = readD(round - 1);
// The engine's version of a damped file (an averaged start table from tools/avg-start.js has the suffix -avgNNtoMM). An engine
// without dampedVersion (before the queue branch) uses the plain form, which is what it wrote.
const verOf = (x, n) => (RZ.dampedVersion ? RZ.dampedVersion(x.text, n, x.d) : `damped-r${two(n)}-${crypto.createHash('sha1').update(x.text).digest('hex').slice(0, 12)}`);
if (Dk.d.parent !== verOf(Dp, round - 1)) alarms.push(`r${two(round)} parent ${Dk.d.parent}, expected ${verOf(Dp, round - 1)}`);

// ---- 0. the round's samples ----
const bname = (s) => (s.board.join ? s.board.join('') : String(s.board));
// payoff and floor guard come from D_k (absent = share, no guard). Only samples of D_k's payoff count; the solves use that payoff.
const PAYOFF = Dk.d.payoff === 'linear' ? 'linear' : 'share', GUARD = Dk.d.floorGuard || null;
if ((P.payoff === 'linear' ? 'linear' : 'share') !== PAYOFF) alarms.push(`preset ${PRESET} payoff ${P.payoff || 'share'}, D_k payoff ${PAYOFF}`);
const sig = (d) => JSON.stringify([d.payoff === 'linear' ? 'linear' : 'share', d.floorGuard || null, d.shrink || null, Object.keys(d.groups).sort()]);
// jump round: payoff, guard, shrink or group set differs from D_{k-1}, or D_{k-1} is an averaged start table (tools/avg-start.js,
// with or without seeded groups). A round after a jump compares two measured tables of the same groups, so it counts as usual.
// It can pass, but never counts toward convergence.
const jump = sig(Dk.d) !== sig(Dp.d) || !!Dp.d.average;
const sam = RZ.loadSamples(KEY, { dir }).filter((s) => s.group && Date.parse(s.createdAt) > Date.parse(Dp.d.createdAt) && (s.payoff || 'share') === PAYOFF);
const byGroup = new Map();
for (const s of sam) { if (!byGroup.has(s.group)) byGroup.set(s.group, []); byGroup.get(s.group).push(s); }
const boardsWanted = SET ? SET.boards : null;
for (const g of groupsWanted) {
  const list = byGroup.get(g) || [];
  const n = boardsWanted ? boardsWanted.length : list.length;
  if (list.length !== n || (boardsWanted && !boardsWanted.every((b) => list.some((s) => bname(s) === b)))) alarms.push(`${g}: ${list.length} samples of ${n} boards`);
}
const noFloor = sam.filter((s) => !(s.floor > 0)).length;
if (noFloor) alarms.push(`${noFloor} samples without a floor`);
if (SET) {
  const bad = sam.filter((s) => s.flopWeight !== SET.weights[bname(s)]).length;
  if (bad) alarms.push(`${bad} samples whose flopWeight is not the set's weight for their board`);
}
// shrink: rebuild T_k with the shrink D_k records (a round before the switch has none and rebuilds with the flat shrink).
if (SET && SET.shrink && round > 2 && JSON.stringify(Dk.d.shrink || null) !== JSON.stringify(SET.shrink)) alarms.push(`D_k shrink ${JSON.stringify(Dk.d.shrink || null)}, flop set shrink ${JSON.stringify(SET.shrink)}`);
const rz = { rIp: P.rIp, rOop: P.rOop, estimator: Dk.d.estimator, ...(SET && SET.mixK !== undefined ? { mixK: SET.mixK } : {}), ...(Dk.d.shrink ? { shrink: Dk.d.shrink } : {}), ...(GUARD ? { floorGuard: GUARD } : {}) };
function tableOf(drop) {
  const groups = {};
  for (const [g, list0] of byGroup) {
    const list = drop ? list0.filter((s) => bname(s) !== drop) : list0;
    const cur = Object.fromEntries(list.map((s) => [s.terminalKey, s.ranges]));
    const t = RZ.groupR(list, { ...rz, ip: list[0].ip, oop: list[0].oop, currentRanges: cur });
    t.ip = list[0].ip; t.oop = list[0].oop; t.terminals = new Set(list.map((s) => s.terminalKey)).size;
    groups[g] = t;
  }
  return { key: KEY, groups, ...(Dk.d.estimator ? { estimator: Dk.d.estimator } : {}), ...(PAYOFF === 'linear' ? { payoff: 'linear' } : {}), ...(GUARD ? { floorGuard: GUARD } : {}) };
}
const T = tableOf(null);
// excludeGroups (preset, from r05): the damp step drops them from D_{k-1} before the blend, so the rebuild does too; D_k must not hold them.
// The flopset2 -lin presets got the list at r05; r04 was planned, solved and damped with those groups.
const EXCLUDE_FROM_ROUND = 5;
const EXCL = round >= EXCLUDE_FROM_ROUND ? preset.excludeGroups || [] : [];
const leaked = EXCL.filter((g) => Dk.d.groups[g] || T.groups[g]);
if (leaked.length) alarms.push(`excluded group(s) in D_k or T_k: ${leaked.join(', ')}`);
// Seeded groups of D_{k-1} (lib/start-seed.js, an averaged start table): tools/damp-table.js drops them before the blend, so the
// rebuild does too; they count as new groups this round (no lag row: a seed is not a measured value to lag against).
const SEEDED = Object.keys(Dp.d.groups).filter((g) => Dp.d.groups[g] && Dp.d.groups[g].seed);
const prevT = { groups: Object.fromEntries(Object.entries(Dp.d.groups).filter(([g]) => !EXCL.includes(g) && !SEEDED.includes(g))), ...(Dp.d.estimator ? { estimator: Dp.d.estimator } : {}) };
const rebuilt = RZ.dampGroupTables(prevT, T, Dk.d.alpha);
const same = JSON.stringify(rebuilt.groups) === JSON.stringify(Dk.d.groups);
if (!same && round > 1) alarms.push(`D_k is not dampGroupTables(D_{k-1}, T_k, ${Dk.d.alpha}) of the round's samples`);

// ---- A. lag test ----
const boards = [...new Set(sam.map(bname))];
const jk = boards.map((b) => tableOf(b));
const lag = [];
const newGroups = Object.keys(T.groups).filter((g) => !Dp.d.groups[g] || SEEDED.includes(g)); // added this round: no measured D_{k-1} value to lag against
for (const [g, t] of Object.entries(T.groups)) for (const pos of [t.ip, t.oop]) {
  if (newGroups.includes(g)) continue;
  const v = jk.map((x) => x.groups[g][pos + 'avg']), m = v.reduce((s, y) => s + y, 0) / v.length, n = v.length;
  const se = Math.sqrt(((n - 1) / n) * v.reduce((s, y) => s + (y - m) ** 2, 0));
  const d = t[pos + 'avg'] - Dp.d.groups[g][pos + 'avg'];
  lag.push({ group: g, pos, raw: t[pos + 'avg'], tablePrev: Dp.d.groups[g][pos + 'avg'], d: +d.toFixed(4), se: +se.toFixed(4), z: +(d / se).toFixed(2) });
}
const prevFile = path.join(out, `stop-r${two(round - 1)}.json`);
const prev = fs.existsSync(prevFile) ? JSON.parse(fs.readFileSync(prevFile, 'utf8')) : null;
const prevD = prev ? Object.fromEntries(prev.lag.rows.map((r) => [r.group + '|' + r.pos, r.d])) : null;
// Sign counts use only the group-seats that have a d_{k-1}; a group new in k-1 has none (before r06 those rows counted as "not same").
const withPrev = prevD ? lag.filter((r) => prevD[r.group + '|' + r.pos] !== undefined) : [];
const sameSign = prevD ? withPrev.filter((r) => Math.sign(r.d) === Math.sign(prevD[r.group + '|' + r.pos])).length : null;
const sameSignOld = prevD ? lag.filter((r) => Math.sign(r.d) === Math.sign(prevD[r.group + '|' + r.pos])).length : null;
const positive = lag.filter((r) => r.d > 0).length;
const maxZ = Math.max(...lag.map((r) => Math.abs(r.z)));
const A1 = lag.every((r) => Math.abs(r.z) <= Z_ALL);
// The fixed limits were set for 60 group-seats. They equal the normal approximation of the binomial (p 0.5) at n = 60, so the same
// formula gives the limits at any n: SAME_MAX and ALT_MAX at n = group-seats with a d_{k-1}, POS_MIN and POS_MAX at n = all group-seats.
const limitsAt = (nSame, nPos) => {
  const sd = (n) => Math.sqrt(n) / 2;
  return { nSame, nPos, SAME_MAX: Math.floor(nSame / 2 + 1.645 * sd(nSame)), ALT_MAX: Math.floor(nSame / 2 - 1.96 * sd(nSame)),
    POS_MIN: Math.ceil(nPos / 2 - 1.96 * sd(nPos)), POS_MAX: Math.floor(nPos / 2 + 1.96 * sd(nPos)) };
};
const L = limitsAt(prevD ? withPrev.length : lag.length, lag.length);
const A2 = sameSign !== null && sameSign <= L.SAME_MAX && positive >= L.POS_MIN && positive <= L.POS_MAX && maxZ <= Z_MAX;
const A2old60 = sameSignOld !== null && sameSignOld <= SAME_MAX && positive >= POS_MIN && positive <= POS_MAX && maxZ <= Z_MAX;
const lagRes = { groupSeats: lag.length, withinOneSe: lag.filter((r) => Math.abs(r.z) <= Z_ALL).length, maxAbsZ: maxZ, positive, sameSignAsPrev: sameSign,
  groupSeatsWithPrev: prevD ? withPrev.length : null, limits: L, A1, A2, pass: A1 || A2,
  old60: { sameSignAsPrev: sameSignOld, A2: A2old60, pass: A1 || A2old60, limits: { SAME_MAX, POS_MIN, POS_MAX, ALT_MAX } }, rows: lag };

// ---- B. look-ahead ----
function chartNodes(sol) {
  const res = [];
  const walk = (id, want) => { let n = sol.getNode(id); for (const w of want) { const x = n.actions.find(w); if (!x) return null; n = sol.getNode(x.child); } return n; };
  for (let o = 0; o < 5; o++) for (let h = o + 1; h < 6; h++) {
    const fold = (x) => x.type === 'fold', raise = (x) => x.type === 'raise';
    const facingOpen = walk('root', [...Array(o).fill(fold), raise, ...Array(h - o - 1).fill(fold)]);
    if (facingOpen && facingOpen.toAct === POS[h]) res.push({ key: `facing-open:${POS[h]}-vs-${POS[o]}`, node: facingOpen });
    if (!facingOpen) continue;
    const facing3 = walk(facingOpen.id, [raise, ...Array(5 - h).fill(fold)]);
    if (facing3 && facing3.toAct === POS[o]) res.push({ key: `facing-3bet:${POS[o]}-vs-${POS[h]}`, node: facing3 });
  }
  return res;
}
const idx = {}; for (let i = 0; i < 169; i++) idx[className(i)] = i;
function totals(node) {
  const t = {}; let w = 0;
  for (const x of node.actions) t[x.type] = 0;
  for (const [h, d] of Object.entries(node.hands)) { const c = COMBOS[idx[h]].length * d.weight; w += c; node.actions.forEach((x, k) => { t[x.type] += c * d.strategy[k]; }); }
  for (const k of Object.keys(t)) t[k] = +(100 * t[k] / w).toFixed(2);
  return t;
}
async function solveTable(table, tag) {
  const spot = { ...preset.spot, payoff: PAYOFF, iterations: preset.iterations || 3000, realization: 'calibrated' };
  const counts = Object.fromEntries(Object.entries(table.groups).map(([g, x]) => [g, x.n]));
  const t = { ...table, counts, info: tag, version: `${tag}-${crypto.createHash('sha1').update(JSON.stringify(table.groups)).digest('hex').slice(0, 12)}` };
  const t0 = Date.now();
  const sol = await six.solve(spot, () => {}, { table: t, noCache: true, threads });
  const charts = {}; for (const c of chartNodes(sol)) charts[c.key] = totals(c.node);
  return { version: t.version, seconds: +((Date.now() - t0) / 1000).toFixed(1), rfi: six.rfi(sol), charts };
}

(async () => {
  let look = null;
  if (!noSolve) {
    const M = RZ.dampGroupTables(prevT, T, 1);
    const sM = await solveTable({ ...M }, 'measured'), sD = await solveTable({ groups: (againstParent ? Dp : Dk).d.groups, ...(Dk.d.estimator ? { estimator: Dk.d.estimator } : {}) }, againstParent ? 'parent' : 'damped');
    const gaps = [];
    for (const [k, t] of Object.entries(sD.charts)) for (const x of Object.keys(t)) gaps.push({ chart: k, action: x, damped: t[x], measured: sM.charts[k][x], gap: +(sM.charts[k][x] - t[x]).toFixed(2) });
    gaps.sort((p, q) => Math.abs(q.gap) - Math.abs(p.gap));
    const rfiGap = Object.fromEntries(Object.keys(sD.rfi).map((s) => [s, +(sM.rfi[s] - sD.rfi[s]).toFixed(2)]));
    const maxShare = Math.abs(gaps[0].gap), maxRfi = Math.max(...Object.values(rfiGap).map(Math.abs));
    const prevGap = prev && prev.lookAhead ? Object.fromEntries(prev.lookAhead.gaps.map((g) => [g.chart + '|' + g.action, g.gap])) : null;
    const flips = prevGap ? gaps.filter((g) => Math.abs(g.gap) > 1 && Math.abs(prevGap[g.chart + '|' + g.action] || 0) > 1 && Math.sign(g.gap) !== Math.sign(prevGap[g.chart + '|' + g.action])).length : null;
    look = { measured: { version: sM.version, seconds: sM.seconds, rfi: sM.rfi }, damped: { version: sD.version, seconds: sD.seconds, rfi: sD.rfi }, rfiGap, maxShareGap: maxShare, maxRfiGap: maxRfi,
      overGap1: gaps.filter((g) => Math.abs(g.gap) > 1).length, flipsAgainstPrev: flips, pass: maxShare < SHARE_LIMIT && maxRfi < RFI_LIMIT, gaps };
    fs.mkdirSync(out, { recursive: true });
    if (!againstParent) fs.writeFileSync(path.join(out, `totals-r${two(round)}.json`), JSON.stringify({ spotKey: KEY, round, table: verOf(Dk, round), iterations: preset.iterations || 3000, rfi: sD.rfi, charts: sD.charts }, null, 1));
  }
  const pass = !alarms.length && lagRes.pass && !!look && look.pass;
  const flipOver = !!(look && look.flipsAgainstPrev !== null && look.flipsAgainstPrev >= FLIP_MIN);
  const overshoot = flipOver || (sameSign !== null && sameSign <= L.ALT_MAX);
  const overshootOld60 = flipOver || (sameSignOld !== null && sameSignOld <= ALT_MAX);
  lagRes.old60.roundPass = !alarms.length && lagRes.old60.pass && !!look && look.pass;
  lagRes.old60.overshoot = overshootOld60;
  // r02 (fresh) and r03 (shrink switch) are jump rounds; their files predate the field.
  const prevJump = !prev || (prev.jump !== undefined ? prev.jump : prev.round <= 3);
  const converged = round >= 4 && pass && !jump && !!prev && prev.pass === true && !prevJump;
  // v2 (proposal, stop-rule-v2-proposal.md): reported next to this rule, never changes the verdict or the exit code.
  const prev2File = path.join(out, `stop-r${two(round - 2)}.json`);
  const prev2 = fs.existsSync(prev2File) ? JSON.parse(fs.readFileSync(prev2File, 'utf8')) : null;
  const v2 = V2.evaluate({ k: lag, p1: prev ? prev.lag.rows : null, p2: prev2 ? prev2.lag.rows : null, look, alpha: Dk.d.alpha, alarms });
  const v2PrevPass = !!(prev && prev.v2 && prev.v2.pass);
  v2.converged = round >= 4 && v2.pass && !jump && v2PrevPass && !prevJump && prev.alpha === Dk.d.alpha && round - 1 >= V2_FIRST_OUT_OF_SAMPLE;
  const res = { spotKey: KEY, preset: PRESET, round, againstParent, alpha: Dk.d.alpha, payoff: PAYOFF, floorGuard: GUARD, jump, newGroups, seededInParent: SEEDED, excludedGroups: EXCL, flopSet: SET ? SET.name : null, samples: sam.length, dkRebuiltIdentical: same, alarms,
    lag: lagRes, lookAhead: look, pass, overshoot, converged, v2, limits: { SHARE_LIMIT, RFI_LIMIT, Z_ALL, Z_MAX, ...L, FLIP_MIN, old60: { SAME_MAX, POS_MIN, POS_MAX, ALT_MAX } } };
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, `stop-r${two(round)}.json`), JSON.stringify(res, null, 1));
  console.log(`r${two(round)} ${KEY} alpha ${Dk.d.alpha} payoff ${PAYOFF}${GUARD ? ' guard ' + JSON.stringify(GUARD) : ''}${jump ? ' (jump round)' : ''}: ${sam.length} samples; D_k rebuilt from T_k: ${same ? 'identical' : 'DIFFERS'}${newGroups.length ? `; ${newGroups.length} new groups` : ''}`);
  console.log(`A lag: ${lagRes.withinOneSe} of ${lag.length} within 1 SE, max |z| ${maxZ.toFixed(2)}, positive ${positive}, same sign as r${two(round - 1)} ${sameSign === null ? 'n/a' : `${sameSign} of ${withPrev.length}`} -> ${lagRes.pass ? 'pass' : 'fail'} (A1 ${A1}, A2 ${A2}; limits same <= ${L.SAME_MAX}, positive ${L.POS_MIN}-${L.POS_MAX}, alternating <= ${L.ALT_MAX})`);
  console.log(`  old fixed limits for 60 (same <= ${SAME_MAX}, positive ${POS_MIN}-${POS_MAX}, alternating <= ${ALT_MAX}, same counted over all ${lag.length}: ${sameSignOld}): A2 ${A2old60}, overshoot ${overshootOld60}`);
  for (const r of lag.slice().sort((p, q) => Math.abs(q.z) - Math.abs(p.z)).slice(0, 5)) console.log(`   ${r.group} ${r.pos}: d ${r.d} se ${r.se} z ${r.z}`);
  if (look) {
    console.log(`B look-ahead: largest share gap ${look.maxShareGap.toFixed(2)} (${look.gaps[0].chart} ${look.gaps[0].action} ${look.gaps[0].damped} -> ${look.gaps[0].measured}), RFI gap ${JSON.stringify(look.rfiGap)}, ${look.overGap1} actions over 1 point -> ${look.pass ? 'pass' : 'fail'}`);
    for (const g of look.gaps.slice(1, 6)) console.log(`   ${g.chart} ${g.action}: ${g.damped} -> ${g.measured} (${g.gap})`);
  } else console.log('B look-ahead: not solved (--no-solve)');
  console.log(V2.line(v2) + (v2.converged ? '; v2 CONVERGED' : ''));
  if (v2.B2) console.log(`   B2 largest: ${v2.B2.worst.slice(0, 3).map((x) => `${x.chart} ${x.action} ${x.gap} (limit ${x.limit})`).join('; ')}; RFI ${v2.B2.rfi.map((x) => `${x.seat} ${x.gap}/${x.limit}`).join(' ')}`);
  if (alarms.length) console.log('ALARM: ' + alarms.join('; '));
  console.log(`round ${pass ? 'passes' : 'does not pass'}${overshoot ? '; OVERSHOOT: next round alpha 0.35' : ''}${converged ? '; CONVERGED (two passing rounds in a row)' : ''}`);
  process.exit(alarms.length ? 1 : pass ? 0 : 2);
})().catch((e) => { console.error(e); process.exit(1); });
