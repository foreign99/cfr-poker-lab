'use strict';
// Damped realization table of a 6-max calibration spot (convergence of the calibration loop, CONTRACT.md "Precomputed data").
//   D_k = D_{k-1} + alpha * (T_k - D_{k-1}), per group and hand class (lib/realization.js dampGroupTables).
// T_k is the table measured from the samples of round k only (those whose ranges match the ranges the round used).
// The result is saved as <samples>/<spotKey>/damped/rNN.json (never overwrites). The engine and the next plan then use it.
//
// Usage:
//   node tools/damp-table.js --plan plan.json --dir <samples dir> [--alpha 0.5] [--minCoverage 0.9] [--iterations n]
//       after a round: blends the round's samples into the newest damped table, solves preflop twice (from T_k and
//       from D_k, same iterations as the plan) and saves the table. Refuses (exit 1, nothing written) when fewer than
//       minCoverage of the planned terminal x flop samples exist with the round's ranges, or when the newest damped
//       table in --dir is not the table the plan's preflop solve used.
//   node tools/damp-table.js --seed --preset <name> --from <dirA> --from <dirB> ... --round N --dir <target> [--alpha 0.5]
//       first damped table from earlier sample folders (oldest first): D = T_A, then blended with T_B, ...
//       Written under <target>/<spotKey>/damped/rN.json.
//   node tools/damp-table.js --reseed --preset <name> --from <dir> --dir <target> [--round N] [--iterations n] [--dry]
//       new seed for the balanced estimator: the newest damped table in <dir> (made with the default estimator), corrected per
//       class with the balanced estimator from the samples in <dir> (lib/realization.js rebalanceDamped), saved as round N
//       (default: next round) under <target>. Nothing in <dir> changes. --dry: names the file it would write, no solve.
//   ... --reseed ... --frozen-from <six-seat damped file> --frozen-preset <six-seat preset> --rename UTG=LJ
//       nine seats: the groups outside the preset's group list (the late seats) are replaced by the renamed groups of the six-seat
//       table, as they are (same estimator required, no second estimator pass). The file must sit in <dir>/<spotKey>/damped/ of the
//       preset's six-seat spot. The table records parent, estimator, iterations and the frozen source (key, round, version, sha1).
//
// Estimator: --estimator balanced (or "estimator" in the preset, or in the plan: calibrate-sixmax.js writes it there) builds T_k
// with the balanced estimator of lib/realization-balanced.js; the damped file records it ("estimator" field, absent for the default).
// The damped file stores the preflop iterations of its rfi rows; a round planned at another count than its parent's is saved but
// gets no verdict ("not comparable"), because the stop rule compares two solves.
// A table is never blended with a parent built by another estimator: runDamp refuses, and --reseed is the way to switch.
//
//   node tools/damp-table.js --seed-table <damped file> --preset <name> [--rename UTG=LJ] [--copy "SRP UTG vs BB=UTG,UTG+1"] ... --round N --dir <target> [--alpha 0.5]
//       first damped table of a spot from the damped table of another seat layout (six seats to nine): every group of the
//       file is renamed (whole seat tokens), each --copy adds the group SOURCE (a key of the unrenamed file) once per seat
//       listed, with the rename's seat replaced by that seat. Refuses a resulting key that is not a group of the preset's
//       tree, a collision of two keys, a missing source group, and an existing target file. One solve (--iterations or the
//       preset's) gives both RFI rows. Stores `source` { file, sha1, spotKey, round, rename, copies } in the file.
//   ... --seed-table <dir>/<spotKey>/damped/rNN.json --preset <name with a calSet> --round 1 --dir <target> [--threads n]
//       first damped table of a calSet spot: the given damped table of the same spot without calSet, copied group for group
//       (frozen), one preflop solve at the preset's iterations for both rfi rows. Refuses a file of another spot, another
//       estimator or iteration count, preset groups the file already has, --rename and --copy. Stores `source` (file, sha1,
//       spot key, round, version, calSet, frozen and measured groups), the estimator and the iterations.
//
// First damped round of a spot with no earlier damped table (plan mode): there is nothing to blend with, so D_1 = T_1
// (alpha 1 is stored in the file). Seeds are the way to start with a blend of two rounds.
// Prints one convergence line and appends it to the GitHub job summary (GITHUB_STEP_SUMMARY).
// Stopping rule: converged when every seat moved under 1.0 point from the previous damped solve and the measured
// solve is within 2.0 points of it. The measured solve uses T_k laid over the previous damped table (alpha 1), so only
// what this round measured differs; with no previous table (first round, seed) it uses T_k (last folder) alone.
const fs = require('fs');
const path = require('path');
const RZ = require('../lib/realization');
const six = require('../engines/sixmax-preflop');
const treeMod = require('../engines/sixmax-preflop/tree');
const B = require('../lib/realization-balanced');
const { assertFullSolve } = require('./full-solve');

const STEP_LIMIT = 1.0, MEASURED_LIMIT = 2.0, MAX_EXPL = 5; // MAX_EXPL: the library's default for samples that count
const two = (n) => String(n).padStart(2, '0');
// The seats of an RFI row (UTG..SB, six or nine seats) are its keys, in preflop order (see six.rfi).
const fmtRfi = (r) => Object.keys(r).map((s) => `${s} ${(+r[s]).toFixed(1)}`).join(' ');
// Union of the seats of both rows: a seat missing on one side is NaN, so it never counts as converged.
const maxDiff = (a, b) => Math.max(...[...new Set([...Object.keys(a), ...Object.keys(b)])].map((s) => (s in a && s in b ? Math.abs(a[s] - b[s]) : NaN)));
const refuse = (msg) => { const e = new Error(msg); e.refusal = true; return e; };
const estimatorOf = (x) => { try { return B.estimatorSpec(x); } catch (e) { throw refuse(e.message); } };

// Spot, rIp, rOop and iterations that the solves use.
function spotParams(spot, iterations) {
  const P = six.normalizeParams(spot);
  return { P, spot, iterations, rz: { rIp: P.rIp, rOop: P.rOop } };
}

// RFI of a 1000-iteration (or as given) preflop solve that uses the given table. Never reads or writes the engine's
// solve cache: T_k has the same version as the plain folder table built from the same files, so a shared key could
// return the solve of another table.
// threads: solve threads (engine default when not given).
async function rfiFrom(sp, table, tag, threads) {
  const counts = table.counts || Object.fromEntries(Object.entries(table.groups).map(([g, x]) => [g, x.n]));
  const t = { ...table, counts, info: table.info || tag, version: table.version || `${tag}-${require('crypto').createHash('sha1').update(JSON.stringify(table.groups)).digest('hex').slice(0, 12)}` };
  const solveSpot = { ...sp.spot, iterations: sp.iterations, realization: 'calibrated' };
  const sol = assertFullSolve(await six.solve(solveSpot, () => {}, { table: t, noCache: true, ...(threads ? { threads } : {}) }), solveSpot, `damp preflop solve (${tag})`);
  return six.rfi(sol);
}

// Share of the planned terminal x flop samples that exist with the ranges of the round.
function coverageOf(key, terminals, flops, dir) {
  let have = 0;
  for (const [tk, t] of Object.entries(terminals)) {
    const h = RZ.rangesHash(t.flop ? t.flop.ranges : t.ranges);
    for (const b of flops) {
      const s = RZ.readSample(key, tk, b, { dir });
      if (s && s.rangesHash === h && !(s.solver && s.solver.exploitabilityPctPot > MAX_EXPL)) have++;
    }
  }
  const want = Object.keys(terminals).length * flops.length;
  return { have, want, coverage: want ? +(have / want).toFixed(4) : 0 };
}

// notComparable: text (not empty) when the previous damped solve used another iteration count: no verdict then.
function convergenceLine(key, round, alpha, coverage, rfi, prevRfi, note, notComparable) {
  const parts = [`damp ${key} r${two(round)}: alpha ${alpha}`, `coverage ${coverage === null ? 'n/a' : coverage}`,
    `measured ${fmtRfi(rfi.measured)}`, `damped ${fmtRfi(rfi.damped)}`];
  if (prevRfi) {
    const step = maxDiff(rfi.damped, prevRfi), meas = maxDiff(rfi.measured, prevRfi);
    parts.push(`max step ${step.toFixed(2)}`, `max measured gap ${meas.toFixed(2)}`,
      notComparable ? `not comparable (${notComparable})` : step < STEP_LIMIT && meas < MEASURED_LIMIT ? 'converged' : 'continue');
  } else parts.push(note || 'no earlier damped table, no convergence test');
  return parts.join(' | ');
}

// The stop rule compares two solves, so both must use the same preflop iterations. Returns a text when they do not (the parent's
// count is stored in its file; an old file without it counts as unknown), else ''.
function iterationsMismatch(prev, iterations) {
  if (!prev) return '';
  const was = prev.damped.iterations;
  if (was === iterations) return '';
  return was ? `the parent solved ${was} iterations, this round ${iterations}` : `the parent's iteration count is not recorded, this round ${iterations}`;
}

function report(line, rows) {
  console.log(line);
  const SEATS = Object.keys(rows[0][1]);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, ['### Damped table', '', '| | ' + SEATS.join(' | ') + ' |', '| --- |' + SEATS.map(() => ' ---: |').join(''),
      ...rows.map(([n, r]) => `| ${n} | ${SEATS.map((s) => (+r[s]).toFixed(1)).join(' | ')} |`), '', line, ''].join('\n'));
  }
}

// After a round. o: { spot, spotKey, terminals: { [terminalKey]: { flop: { ranges } } }, flops, parent: { version, round },
// dir, alpha, minCoverage, iterations }. Returns { round, file, rfi, coverage, converged }.
async function runDamp(o) {
  const alpha = o.alpha === undefined ? RZ.DAMP_ALPHA : Number(o.alpha), minCoverage = o.minCoverage === undefined ? 0.9 : Number(o.minCoverage);
  const sp = spotParams(o.spot, o.iterations || 1000);
  const key = six.spotKey(sp.P);
  if (o.spotKey && o.spotKey !== key) throw refuse(`the plan is for spot ${o.spotKey}, its parameters give ${key}`);
  const dir = o.dir;
  if (!o.parent || o.parent.round === undefined) throw refuse('the plan has no "table" field (made by an older calibrate-sixmax.js): cannot check which table it used');
  const estimator = estimatorOf(o.estimator);
  const prev = RZ.loadDampedTable(key, { dir });
  if (prev && !B.sameEstimator(prev.estimator, estimator)) throw refuse(`the newest damped table in ${dir} uses the ${B.describe(estimatorOf(prev.estimator))} estimator, this round ${B.describe(estimator)}: refusing to blend (use --reseed to start a new seed); nothing written`);
  if (o.parent.round > 0) {
    if (!prev || prev.version !== o.parent.version) throw refuse(`the newest damped table in ${dir} is ${prev ? prev.version : 'missing'}, the plan used ${o.parent.version}: another round was saved in between; nothing written`);
  } else if (prev) throw refuse(`${dir} has damped table r${two(prev.damped.round)} but the plan used none: nothing written`);
  // nine seats never start from flat: r01 is the seed table made with --seed-table and uploaded before round 1
  if (key.startsWith('9max-') && o.parent.round === 0) throw refuse(`${key} is a nine-seat spot and the plan used no damped table: the nine-seat seed r01 must be uploaded first (made with --seed-table); nothing written`);
  const cov = coverageOf(key, o.terminals, o.flops, dir);
  if (cov.coverage < minCoverage) throw refuse(`coverage ${cov.coverage} (${cov.have} of ${cov.want} samples with the round's ranges) is below ${minCoverage}: nothing written`);
  const currentRanges = Object.fromEntries(Object.entries(o.terminals).map(([k, t]) => [k, t.flop ? t.flop.ranges : t.ranges]));
  const T = RZ.buildGroupTable(key, { ...sp.rz, dir, currentRanges, onlyCurrent: true, estimator });
  if (!T || !Object.keys(T.groups).length) throw refuse('no samples with the round\'s ranges: nothing written');
  const round = prev ? prev.damped.round + 1 : 1;
  if (fs.existsSync(path.join(RZ.spotDir(key, { dir }), 'damped', `r${two(round)}.json`))) throw refuse(`damped table r${two(round)} exists`);
  const incomparable = iterationsMismatch(prev, sp.iterations);
  const used = prev ? alpha : 1; // first damped round: nothing to blend with
  const D = prev ? RZ.dampGroupTables(prev, T, alpha) : { key, alpha: 1, groups: JSON.parse(JSON.stringify(T.groups)), ...(estimator ? { estimator } : {}) };
  // Measured = T_k laid over the previous damped table, so groups and classes this round did not solve keep their
  // damped values instead of falling back to flat (that would bias the measured gap). First round: T_k alone.
  const overD = prev ? RZ.dampGroupTables(prev, T, 1) : T;
  const rfi = { measured: await rfiFrom(sp, overD, 'measured'), damped: await rfiFrom(sp, { ...D, info: 'damped (not saved yet)' }, 'damped') };
  const file = RZ.saveDampedTable(key, { round, alpha: used, parent: o.parent.version, coverage: cov.coverage, rfi, groups: D.groups, estimator, iterations: sp.iterations }, { dir });
  const prevRfi = prev && prev.damped.rfi && prev.damped.rfi.damped;
  const line = convergenceLine(key, round, used, cov.coverage, rfi, prevRfi, 'first damped round: D = measured, no convergence test', incomparable);
  report(line, [['measured', rfi.measured], ['damped', rfi.damped], ...(prevRfi ? [['previous damped', prevRfi]] : [])]);
  return { round, file, rfi, coverage: cov.coverage, converged: !incomparable && !!prevRfi && maxDiff(rfi.damped, prevRfi) < STEP_LIMIT && maxDiff(rfi.measured, prevRfi) < MEASURED_LIMIT };
}

// Seed: o { spot, from: [dir...] (oldest first), round, dir, alpha, iterations }.
async function runSeed(o) {
  const alpha = o.alpha === undefined ? RZ.DAMP_ALPHA : Number(o.alpha);
  if (!o.from || !o.from.length) throw refuse('--seed needs at least one --from folder');
  if (!Number.isInteger(o.round) || o.round < 1) throw refuse('--seed needs --round N');
  const sp = spotParams(o.spot, o.iterations || 1000);
  const key = six.spotKey(sp.P);
  const target = path.join(RZ.spotDir(key, { dir: o.dir }), 'damped', `r${two(o.round)}.json`);
  if (fs.existsSync(target)) throw refuse(`${target} exists: damped tables are never overwritten`);
  const estimator = estimatorOf(o.estimator);
  const tables = o.from.map((d) => {
    const t = RZ.buildGroupTable(key, { ...sp.rz, dir: path.resolve(d), estimator });
    if (!t) throw refuse(`no samples for spot ${key} in ${d}`);
    return t;
  });
  let D = { key, alpha: 1, groups: tables[0].groups, ...(estimator ? { estimator } : {}) };
  for (const t of tables.slice(1)) D = RZ.dampGroupTables(D, t, alpha);
  const last = tables[tables.length - 1];
  const rfi = { measured: await rfiFrom(sp, last, 'measured'), damped: await rfiFrom(sp, { ...D, info: 'damped seed (not saved yet)' }, 'damped') };
  const file = RZ.saveDampedTable(key, { round: o.round, alpha, parent: null, coverage: null, rfi, groups: D.groups, estimator, iterations: sp.iterations }, { dir: o.dir });
  report(convergenceLine(key, o.round, alpha, null, rfi, null, `seed from ${o.from.length} folder(s)`), [['measured (last folder)', rfi.measured], ['damped seed', rfi.damped]]);
  return { round: o.round, file, rfi };
}

// ---- seed from a table of another seat layout ----
const parseRename = (text) => {
  const m = /^([^=\s]+)=([^=\s]+)$/.exec(String(text));
  if (!m) throw refuse(`--rename needs FROM=TO (a seat name each), got "${text}"`);
  return { from: m[1], to: m[2] };
};
const parseCopy = (text) => {
  const i = String(text).lastIndexOf('=');
  const targets = i < 0 ? [] : text.slice(i + 1).split(',').map((x) => x.trim()).filter(Boolean);
  if (i < 1 || !targets.length) throw refuse(`--copy needs "GROUP=SEAT,SEAT", got "${text}"`);
  return { group: text.slice(0, i).trim(), targets };
};

// Groups of the new table: every source group renamed, then the copies (taken from the unrenamed source group).
// Throws a refusal for a missing source group, a copy without --rename, or two groups with one key.
function seedTableGroups(srcGroups, rename, copies) {
  const out = {};
  const put = (key, group, what) => {
    if (key in out) throw refuse(`two groups would be called "${key}" (${what})`);
    out[key] = group;
  };
  for (const [key, g] of Object.entries(srcGroups)) {
    put(rename ? RZ.renameGroupKey(key, rename.from, rename.to) : key, rename ? RZ.renameSeatGroup(g, rename.from, rename.to) : JSON.parse(JSON.stringify(g)), `renamed from "${key}"`);
  }
  if (copies.length && !rename) throw refuse('--copy needs --rename (the seat it replaces is the FROM of the rename)');
  for (const c of copies) {
    if (!srcGroups[c.group]) throw refuse(`--copy source "${c.group}" is not a group of the table`);
    for (const seat of c.targets) put(RZ.renameGroupKey(c.group, rename.from, seat), RZ.renameSeatGroup(srcGroups[c.group], rename.from, seat), `copy of "${c.group}" for ${seat}`);
  }
  return out;
}

const treeGroupNames = (P) => new Set(treeMod.buildTree(P).nodes.filter((n) => n.group).map((n) => n.group));
const sourceSpotKey = (file) => { const k = path.basename(path.dirname(path.dirname(file))); return /^\dmax-[0-9a-f]+$/.test(k) ? k : null; };

function readDampedFile(file) {
  let text, d;
  try { text = fs.readFileSync(file, 'utf8'); d = JSON.parse(text); } catch (e) { throw refuse(`cannot read ${file}: ${e.message}`); }
  if (!d || d.group !== 'damped table' || !d.groups) throw refuse(`${file} is not a damped table file`);
  return { d, sha1: require('crypto').createHash('sha1').update(text).digest('hex') };
}

// Seed from a damped table: o { file, spot, rename: { from, to }, copies: [{ group, targets }], round, dir, alpha, iterations }.
async function runSeedTable(o) {
  const alpha = o.alpha === undefined ? RZ.DAMP_ALPHA : Number(o.alpha);
  if (!Number.isInteger(o.round) || o.round < 1) throw refuse('--seed-table needs --round N');
  const sp = spotParams(o.spot, o.iterations || 1000);
  const key = six.spotKey(sp.P);
  const target = path.join(RZ.spotDir(key, { dir: o.dir }), 'damped', `r${two(o.round)}.json`);
  if (fs.existsSync(target)) throw refuse(`${target} exists: damped tables are never overwritten`);
  const file = path.resolve(o.file);
  const src = readDampedFile(file);
  const groups = seedTableGroups(src.d.groups, o.rename || null, o.copies || []);
  const known = treeGroupNames(sp.P), unknown = Object.keys(groups).filter((g) => !known.has(g));
  if (unknown.length) throw refuse(`not groups of the ${key} tree: ${unknown.join(', ')}`);
  const row = await rfiFrom(sp, { key, alpha, groups }, 'seed');
  const source = { file, sha1: src.sha1, spotKey: sourceSpotKey(file), round: src.d.round === undefined ? null : src.d.round, rename: o.rename || null, copies: o.copies || [] };
  const rfi = { measured: row, damped: row };
  const saved = RZ.saveDampedTable(key, { round: o.round, alpha, parent: null, coverage: null, rfi, source, groups }, { dir: o.dir });
  report(convergenceLine(key, o.round, alpha, null, rfi, null, `seed from table ${path.basename(file)}: ${Object.keys(groups).length} groups`), [['seed (measured = damped)', row]]);
  return { round: o.round, file: saved, rfi, groups: Object.keys(groups) };
}

// ---- seed of a calSet spot from a damped table of the same game ----
// The calSet spot (tree.js normalizeParams) is the same game as the spot without calSet, so its first damped table can be that
// spot's damped table as it is. Groups the preset measures must not be in it: they would be blended, not started fresh, and the
// groups the preset does not list are never planned, so they stay byte-identical in every later round (frozen).
// o { file, spot (with calSet), groups (the preset's measured groups), round, dir, iterations, estimator, threads }.
async function runSeedCalSet(o) {
  if (!Number.isInteger(o.round) || o.round < 1) throw refuse('--seed-table needs --round N');
  if (!o.spot || !o.spot.calSet) throw refuse('this seed is for a preset whose spot has a calSet (a separate data set of the same game)');
  const sp = spotParams(o.spot, o.iterations || 1000);
  const key = six.spotKey(sp.P);
  const { calSet, ...plain } = o.spot;
  const srcKey = six.spotKey(six.normalizeParams(plain));
  const file = path.resolve(String(o.file));
  if (path.basename(path.dirname(file)) !== 'damped' || sourceSpotKey(file) !== srcKey) throw refuse(`the seed file must be <dir>/${srcKey}/damped/rNN.json (the preset's spot without calSet), got ${file}`);
  const { d, sha1 } = readDampedFile(file);
  if (!Object.keys(d.groups).length) throw refuse(`${file} has no groups`);
  const estimator = estimatorOf(o.estimator);
  if (!B.sameEstimator(d.estimator, estimator)) throw refuse(`the seed file uses the ${B.describe(estimatorOf(d.estimator))} estimator, the preset ${B.describe(estimator)}`);
  if (d.iterations !== sp.iterations) throw refuse(`the seed file's rfi rows were solved at ${d.iterations} iterations, the preset uses ${sp.iterations}`);
  const measured = o.groups || [];
  if (!measured.length) throw refuse('the preset lists no groups to measure');
  const overlap = measured.filter((g) => d.groups[g]);
  if (overlap.length) throw refuse(`groups the preset measures are already in the seed (they would be blended, not frozen): ${overlap.join(', ')}`);
  const known = treeGroupNames(sp.P), unknown = [...Object.keys(d.groups), ...measured].filter((g) => !known.has(g));
  if (unknown.length) throw refuse(`not groups of the ${key} tree: ${unknown.join(', ')}`);
  const target = path.join(RZ.spotDir(key, { dir: o.dir }), 'damped', `r${two(o.round)}.json`);
  if (fs.existsSync(target)) throw refuse(`${target} exists: damped tables are never overwritten`);
  const version = `damped-r${two(d.round)}-${sha1.slice(0, 12)}`;
  const row = await rfiFrom(sp, { key, alpha: d.alpha, groups: d.groups, ...(estimator ? { estimator } : {}) }, 'seed', o.threads);
  const rfi = { measured: row, damped: row };
  const source = { file: path.basename(file), sha1, spotKey: srcKey, round: d.round, version, calSet, frozen: Object.keys(d.groups), measured,
    sourceRfiDamped: d.rfi ? d.rfi.damped : null };
  const saved = RZ.saveDampedTable(key, { round: o.round, alpha: d.alpha, parent: version, coverage: null, rfi, groups: d.groups, estimator, iterations: sp.iterations, source }, { dir: o.dir });
  report(convergenceLine(key, o.round, d.alpha, null, rfi, null, `seed from ${version} (${srcKey}): ${Object.keys(d.groups).length} frozen groups, ${measured.length} to measure`),
    [['seed (measured = damped)', row], ...(d.rfi && d.rfi.damped ? [['source damped', d.rfi.damped]] : [])]);
  return { round: o.round, file: saved, rfi, key, srcKey, version };
}

// --from must hold one round's samples: samples with different ranges hashes per terminal (older and newer rounds mixed) would be
// pooled by the correction. Refuses when a terminal has samples with more than one ranges hash.
function singleRound(key, dir) {
  const hashes = new Map();
  for (const s of RZ.loadSamples(key, { dir })) {
    if (!s || !s.terminalKey || !s.group) continue;
    if (!hashes.has(s.terminalKey)) hashes.set(s.terminalKey, new Set());
    hashes.get(s.terminalKey).add(s.rangesHash);
  }
  const mixed = [...hashes].filter(([, h]) => h.size > 1).map(([t]) => t);
  if (mixed.length) throw refuse(`--from ${dir} holds samples of more than one round (terminal ${mixed[0]} has ${hashes.get(mixed[0]).size} different ranges): give the folder of a single round`);
  if (!hashes.size) throw refuse(`--from ${dir} has no samples of spot ${key}`);
}

// Frozen late-seat groups for a nine-seat reseed: the renamed groups of a damped table of the six-seat spot, taken as they are.
// frozen { file, expectKey (spot key of the six-seat table), rename: { from, to } }. Refuses a missing file, a file that is not
// a damped table of expectKey (the key is the folder name <dir>/<key>/damped/rNN.json), another estimator, or no groups.
function readFrozen(frozen, estimator) {
  if (!frozen.file || !frozen.expectKey || !frozen.rename) throw refuse('--frozen-from needs --frozen-preset (the six-seat spot) and --rename FROM=TO');
  const file = path.resolve(frozen.file);
  const src = readDampedFile(file);
  const spotKey = sourceSpotKey(file);
  if (spotKey !== frozen.expectKey) throw refuse(`the frozen source ${file} is for spot ${spotKey || '(unknown: its folder is not <dir>/<spotKey>/damped)'}, expected ${frozen.expectKey}`);
  if (!B.sameEstimator(src.d.estimator, estimator)) throw refuse(`the frozen source uses ${B.describe(estimatorOf(src.d.estimator))}, the reseed ${B.describe(estimator)}: groups of two estimators cannot be mixed`);
  const groups = seedTableGroups(src.d.groups, frozen.rename, []);
  if (!Object.keys(groups).length) throw refuse(`the frozen source ${file} has no groups`);
  const version = `damped-r${two(src.d.round)}-${src.sha1.slice(0, 12)}`;
  const source = { file, sha1: src.sha1, spotKey, round: src.d.round === undefined ? null : src.d.round, version, rename: frozen.rename, groups: Object.keys(groups) };
  return { groups, source };
}

// Table groups of a reseed with frozen late seats: the early groups (from the reseed) and the frozen groups, nothing else.
// Refuses when an early group is missing from the reseed, a frozen group is also early, or a reseed group is neither.
function withFrozenGroups(reseeded, early, frozen) {
  const missing = early.filter((g) => !reseeded[g]);
  if (missing.length) throw refuse(`early groups missing from the reseeded table: ${missing.join(', ')}`);
  const both = Object.keys(frozen).filter((g) => early.includes(g));
  if (both.length) throw refuse(`groups both early (measured) and frozen: ${both.join(', ')}`);
  const stray = Object.keys(reseeded).filter((g) => !early.includes(g) && !frozen[g]);
  if (stray.length) throw refuse(`groups of the parent table that are neither early nor in the frozen source: ${stray.join(', ')}`);
  const out = {};
  for (const g of early) out[g] = reseeded[g];
  for (const [g, v] of Object.entries(frozen)) out[g] = JSON.parse(JSON.stringify(v));
  return out;
}

// Reseed: o { spot, from (dir with the damped table and its samples), dir (target), round, iterations, estimator, dry,
// early (group names, with frozen), frozen { file, expectKey, rename } }. With frozen, the groups outside o.early are
// replaced by the renamed groups of the frozen table (see readFrozen) and the table records where they came from.
async function runReseed(o) {
  const estimator = estimatorOf(o.estimator || B.NAME);
  if (!o.from) throw refuse('--reseed needs --from <dir>');
  const sp = spotParams(o.spot, o.iterations || 1000);
  const key = six.spotKey(sp.P);
  const from = path.resolve(o.from);
  const prev = RZ.loadDampedTable(key, { dir: from });
  if (!prev) throw refuse(`no damped table for spot ${key} in ${from}`);
  if (prev.estimator) throw refuse(`the damped table in ${from} already uses the ${prev.estimator.name} estimator`);
  const round = o.round === undefined ? prev.damped.round + 1 : o.round;
  if (!Number.isInteger(round) || round < 1) throw refuse('--round must be a whole number of at least 1');
  const target = path.join(RZ.spotDir(key, { dir: o.dir }), 'damped', `r${two(round)}.json`);
  if (fs.existsSync(target)) throw refuse(`${target} exists: damped tables are never overwritten`);
  singleRound(key, from);
  if (o.frozen && !(o.early && o.early.length)) throw refuse("--frozen-from needs the early groups (the preset's group list)");
  const frozen = o.frozen ? readFrozen(o.frozen, estimator) : null;
  if (o.dry) { console.log(`reseed ${key}: would write ${target} (from ${prev.version}, ${B.describe(estimator)}); nothing solved or written`); return { round, file: target, dry: true }; }
  let D = RZ.rebalanceDamped(key, prev, { ...sp.rz, dir: from, estimator });
  if (frozen) {
    const groups = withFrozenGroups(D.groups, o.early, frozen.groups);
    const known = treeGroupNames(sp.P), unknown = Object.keys(groups).filter((g) => !known.has(g));
    if (unknown.length) throw refuse(`not groups of the ${key} tree: ${unknown.join(', ')}`);
    D = { ...D, groups, counts: Object.fromEntries(Object.entries(groups).map(([n, g]) => [n, g.n])) };
  }
  const T = RZ.buildGroupTable(key, { ...sp.rz, dir: from, estimator });
  if (!T) throw refuse(`no samples for spot ${key} in ${from}`);
  const rfi = { measured: await rfiFrom(sp, RZ.dampGroupTables(D, T, 1), 'measured'), damped: await rfiFrom(sp, { ...D, info: 'reseeded (not saved yet)' }, 'damped') };
  const file = RZ.saveDampedTable(key, { round, alpha: D.alpha, parent: prev.version, coverage: null, rfi, groups: D.groups, estimator, iterations: sp.iterations, ...(frozen ? { source: { frozen: frozen.source, early: o.early } } : {}) }, { dir: o.dir });
  report(convergenceLine(key, round, D.alpha, null, rfi, null, `reseed of ${prev.version}, ${B.describe(estimator)}`), [['measured (samples laid over the seed)', rfi.measured], ['reseeded', rfi.damped]]);
  return { round, file, rfi };
}

// The estimator of a plan round: the flag if given, else the plan's (calibrate-sixmax.js records it). A mismatch with the
// newest damped table is refused by runDamp.
const planEstimator = (plan, flag) => (flag !== undefined ? flag : plan.estimator);

async function main() {
  const argv = process.argv.slice(2);
  const arg = (n, d) => { const i = argv.indexOf('--' + n); return i < 0 ? d : (argv[i + 1] === undefined || argv[i + 1].startsWith('--') ? true : argv[i + 1]); };
  const all = (n) => argv.reduce((a, x, i) => (x === '--' + n && argv[i + 1] ? [...a, argv[i + 1]] : a), []);
  const dir = arg('dir');
  if (!dir || dir === true) throw refuse('--dir <samples dir> is required');
  const common = { dir: path.resolve(String(dir)), alpha: arg('alpha'), iterations: arg('iterations') ? Number(arg('iterations')) : undefined };
  if (arg('seed-table')) {
    const name = arg('preset');
    const presets = JSON.parse(fs.readFileSync(path.join(__dirname, 'presets.json'), 'utf8'))['sixmax-calibration'];
    if (!presets[name]) throw refuse(`unknown preset ${name}`);
    const rn = arg('rename');
    const pr = presets[name];
    if (pr.spot && pr.spot.calSet) {
      if (rn || all('copy').length) throw refuse('a calSet seed copies the table as it is: --rename and --copy are not allowed');
      const est = arg('estimator') === true ? undefined : arg('estimator');
      return runSeedCalSet({ ...common, file: String(arg('seed-table')), spot: pr.spot, groups: String(pr.group || '').split(',').map((g) => g.trim()).filter(Boolean),
        round: Number(arg('round')), iterations: common.iterations || pr.iterations, estimator: est || pr.estimator, threads: arg('threads') ? Number(arg('threads')) : undefined });
    }
    return runSeedTable({ ...common, file: String(arg('seed-table')), spot: presets[name].spot || {}, rename: rn && rn !== true ? parseRename(rn) : null,
      copies: all('copy').map(parseCopy), round: Number(arg('round')), iterations: common.iterations || presets[name].iterations });
  }
  const estimatorArg = arg('estimator') === true ? undefined : arg('estimator');
  if (arg('seed')) {
    const name = arg('preset');
    const presets = JSON.parse(fs.readFileSync(path.join(__dirname, 'presets.json'), 'utf8'))['sixmax-calibration'];
    if (!presets[name]) throw refuse(`unknown preset ${name}`);
    const pr = presets[name];
    return runSeed({ ...common, spot: pr.spot || {}, from: all('from'), round: Number(arg('round')), iterations: common.iterations || pr.iterations, estimator: estimatorArg || pr.estimator });
  }
  if (arg('reseed')) {
    const name = arg('preset');
    const presets = JSON.parse(fs.readFileSync(path.join(__dirname, 'presets.json'), 'utf8'))['sixmax-calibration'];
    if (!presets[name]) throw refuse(`unknown preset ${name}`);
    const pr = presets[name];
    if (all('from').length > 1) throw refuse(`--reseed takes one --from folder (a single round), got ${all('from').length}`);
    const frozenFile = arg('frozen-from');
    let frozen;
    if (frozenFile) {
      const fp = arg('frozen-preset'), fpr = presets[fp];
      if (!fpr) throw refuse(`--frozen-from needs --frozen-preset <six-seat preset>, got ${fp}`);
      const rn = arg('rename');
      frozen = { file: String(frozenFile), expectKey: six.spotKey(six.normalizeParams(fpr.spot || {})), rename: rn && rn !== true ? parseRename(rn) : null };
    }
    return runReseed({ ...common, spot: pr.spot || {}, from: arg('from'), round: arg('round') ? Number(arg('round')) : undefined, iterations: common.iterations || pr.iterations,
      estimator: estimatorArg || pr.estimator, dry: !!arg('dry', false),
      ...(frozen ? { frozen, early: String(pr.group || '').split(',').map((g) => g.trim()).filter(Boolean) } : {}) });
  }
  const planFile = arg('plan');
  if (!planFile || planFile === true) throw refuse('give --plan plan.json or --seed');
  const plan = JSON.parse(fs.readFileSync(String(planFile), 'utf8'));
  return runDamp({ ...common, spot: plan.spot, spotKey: plan.spotKey, terminals: plan.terminals, flops: plan.flops, parent: plan.table,
    minCoverage: arg('minCoverage'), iterations: common.iterations || plan.iterations, estimator: planEstimator(plan, estimatorArg) });
}

if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error(e.refusal ? `damp-table: refused: ${e.message}` : e); process.exit(1); });

module.exports = { runDamp, runSeed, runSeedTable, runSeedCalSet, runReseed, rfiFrom, seedTableGroups, coverageOf, convergenceLine, maxDiff, STEP_LIMIT, MEASURED_LIMIT };
