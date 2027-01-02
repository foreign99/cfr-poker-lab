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
//       --fresh-out-of-range (plan with a floor only): classes outside this round's ranges take the measured value, no blend.
//   node tools/damp-table.js --seed --preset <name> --from <dirA> --from <dirB> ... --round N --dir <target> [--alpha 0.5]
//       first damped table from earlier sample folders (oldest first): D = T_A, then blended with T_B, ...
//       Written under <target>/<spotKey>/damped/rN.json.
//   node tools/damp-table.js --reseed --preset <name> --from <dir> --dir <target> [--round N] [--iterations n] [--dry]
//       new seed for the balanced estimator: the newest damped table in <dir> (made with the default estimator), corrected per
//       class with the balanced estimator from the samples in <dir> (lib/realization.js rebalanceDamped), saved as round N
//       (default: next round) under <target>. Nothing in <dir> changes. --dry: names the file it would write, no solve.
//   node tools/damp-table.js --seed-table <dir>/<spotKey>/damped/rNN.json --preset <name> --round 1 --dir <target> [--threads n]
//       first damped table of a preset whose spot has a calSet: the given damped table of the same spot without calSet, copied
//       group for group (frozen), with one preflop solve at the preset's iterations for both rfi rows. Refuses a file of another
//       spot, another estimator or iteration count, and preset groups that the file already has. Stores `source`.
//   node tools/damp-table.js --seed-copy <dir>/<key>/damped/rNN.json --from-calset <name> --preset <name> --round 1 --dir <target> [--threads n]
//       first damped table of a preset with a new calSet (for example a new flop set): a table of the same game under the other
//       calSet, copied whole; every preset group must be in it (all are measured again). One preflop solve for the rfi rows.
//
// Estimator: --estimator balanced (or "estimator" in the preset, or in the plan: calibrate-sixmax.js writes it there) builds T_k
// with the balanced estimator of lib/realization-balanced.js; the damped file records it ("estimator" field, absent for the default).
// The damped file stores the preflop iterations of its rfi rows; a round planned at another count than its parent's is saved but
// gets no verdict ("not comparable"), because the stop rule compares two solves.
// A table is never blended with a parent built by another estimator: runDamp refuses, and --reseed is the way to switch.
//
// First damped round of a spot with no earlier damped table (plan mode): there is nothing to blend with, so D_1 = T_1
// (alpha 1 is stored in the file). Seeds are the way to start with a blend of two rounds.
// Round averaging (plan field roundAverage, lib/round-average.js): D_k is the average of the rounds' values weighted by each hand's
// own weight, in place of the alpha blend, and the table keeps the average ranges for the next plan. --alpha is refused then.
//
// Prints one convergence line and appends it to the GitHub job summary (GITHUB_STEP_SUMMARY).
// Stopping rule: converged when every seat moved under 1.0 point from the previous damped solve and the measured
// solve is within 2.0 points of it. The measured solve uses T_k laid over the previous damped table (alpha 1), so only
// what this round measured differs; with no previous table (first round, seed) it uses T_k (last folder) alone.
const fs = require('fs');
const path = require('path');
const RZ = require('../lib/realization');
const six = require('../engines/sixmax-preflop');
const B = require('../lib/realization-balanced');
const S = require('../lib/realization-shrink');
const G = require('../lib/realization-guard');
const SEED = require('../lib/start-seed');
const A = require('../lib/round-average');
const { className } = require('../lib/equity');
const { assertFullSolve } = require('./full-solve');

const SEATS = ['UTG', 'HJ', 'CO', 'BTN', 'SB'];
const STEP_LIMIT = 1.0, MEASURED_LIMIT = 2.0, MAX_EXPL = 5; // MAX_EXPL: the library's default for samples that count
const two = (n) => String(n).padStart(2, '0');
const fmtRfi = (r) => SEATS.map((s) => `${s} ${(+r[s]).toFixed(1)}`).join(' ');
const maxDiff = (a, b) => Math.max(...SEATS.map((s) => Math.abs(a[s] - b[s])));
const refuse = (msg) => { const e = new Error(msg); e.refusal = true; return e; };
const estimatorOf = (x) => { try { return B.estimatorSpec(x); } catch (e) { throw refuse(e.message); } };
const shrinkOf = (x) => { try { return S.shrinkSpec(x); } catch (e) { throw refuse(e.message); } };
const guardOf = (x) => { try { return G.guardSpec(x); } catch (e) { throw refuse(e.message); } };
const averageOf = (x) => { try { return A.averageSpec(x); } catch (e) { throw refuse(e.message); } };

// Spot, rIp, rOop and iterations that the solves use.
function spotParams(spot, iterations) {
  const P = six.normalizeParams(spot);
  return { P, spot, iterations, rz: { rIp: P.rIp, rOop: P.rOop } };
}

// RFI of a 1000-iteration (or as given) preflop solve that uses the given table. Never reads or writes the engine's
// solve cache: T_k has the same version as the plain folder table built from the same files, so a shared key could
// return the solve of another table.
// threads: solve threads (engine default 4 when not given).
async function rfiFrom(sp, table, tag, threads) {
  const counts = table.counts || Object.fromEntries(Object.entries(table.groups).map(([g, x]) => [g, x.n]));
  const t = { ...table, counts, info: table.info || tag, version: table.version || `${tag}-${require('crypto').createHash('sha1').update(JSON.stringify(table.groups)).digest('hex').slice(0, 12)}` };
  const solveSpot = { ...sp.spot, iterations: sp.iterations, realization: 'calibrated' };
  const sol = assertFullSolve(await six.solve(solveSpot, () => {}, { table: t, noCache: true, ...(threads ? { threads } : {}) }), solveSpot, `damp preflop solve (${tag})`);
  return six.rfi(sol);
}

// Share of the planned terminal x flop samples that exist with the ranges (and the payoff, absent = share) of the round.
function coverageOf(key, terminals, flops, dir, payoff = 'share') {
  let have = 0;
  for (const [tk, t] of Object.entries(terminals)) {
    const h = RZ.rangesHash(t.flop ? t.flop.ranges : t.ranges);
    for (const b of flops) {
      const s = RZ.readSample(key, tk, b, { dir });
      if (s && s.rangesHash === h && (s.payoff || 'share') === payoff && !(s.solver && s.solver.exploitabilityPctPot > MAX_EXPL)) have++;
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
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, ['### Damped table', '', '| | ' + SEATS.join(' | ') + ' |', '| --- |' + SEATS.map(() => ' ---: |').join(''),
      ...rows.map(([n, r]) => `| ${n} | ${SEATS.map((s) => (+r[s]).toFixed(1)).join(' | ')} |`), '', line, ''].join('\n'));
  }
}

// --fresh-out-of-range (only with a plan that has a floor): the classes outside this round's range of each measured group and seat
// take the round's measured value without a blend (lib/realization.js dampGroupTables o.fresh). For the first round with a floor:
// such a class still holds the value of the last round it was in range. Returns { fresh: { [group]: { [pos]: [classes] } }, count }.
function freshOutOfRange(terminals, floor) {
  if (!(floor > 0)) throw refuse('--fresh-out-of-range needs a plan with a floor (calibrate-sixmax.js --floor): without it those classes are not measured');
  const fresh = {};
  let count = 0;
  for (const t of Object.values(terminals)) {
    if (!t.group || !t.flop) continue;
    for (const pos of [t.flop.oop, t.flop.ip]) {
      const r = t.flop.ranges[pos] || {};
      const out = [];
      for (let c = 0; c < 169; c++) if (!(r[className(c)] > 0)) out.push(c);
      (fresh[t.group] = fresh[t.group] || {})[pos] = out;
      count += out.length;
    }
  }
  return { fresh, count };
}

// A round that averages by own weight needs a table that does too: one holds sums of weights, the other a blend.
function checkRoundAverage(average, prev, o) {
  const was = averageOf(prev && prev.roundAverage);
  if (!average && !was) return;
  if (!average || !was) throw refuse(`the newest damped table ${was ? 'averages' : 'does not average'} rounds by own weight, this round ${average ? 'does' : 'does not'}: nothing written`);
  if (o.alpha !== undefined) throw refuse('a round averaged by own weight takes no --alpha');
  if (!(o.floor > 0)) throw refuse('a round averaged by own weight needs a plan with a floor: a class outside the range has no weight without it');
  const missing = Object.entries(o.terminals).filter(([key, t]) => !prev.groups[t.group] || !prev.averageRanges[t.group] || prev.averageRanges[t.group].key !== key).map(([, t]) => t.group);
  if (missing.length) throw refuse(`no average on the planned terminal for ${missing.join(', ')}: nothing written`);
}

// After a round. o: { spot, spotKey, terminals: { [terminalKey]: { flop: { ranges } } }, flops, parent: { version, round },
// dir, alpha, minCoverage, iterations, mixK, shrink }. Returns { round, file, rfi, coverage, converged }.
// shrink: the plan's (from its flop set; lib/realization-shrink.js). A round whose shrink differs from the newest damped table's
// is refused unless alpha is 1: a blend would mix values shrunk two ways. With alpha 1 the new table replaces every measured class.
// minCoverage: default 0.9; main() makes it 1 for a plan with a weighted flop set (its balance needs every board). mixK: the plan's.
// payoff: spot.payoff (engines/sixmax-preflop; absent = share). floorGuard: the plan's (lib/realization-guard.js). A change of either
// against the newest damped table is refused unless alpha is 1, as for the shrink: the old values were measured at ranges of the other
// preflop model, or without the discount, and a blend would mix them in.
async function runDamp(o) {
  const alpha = o.alpha === undefined ? RZ.DAMP_ALPHA : Number(o.alpha), minCoverage = o.minCoverage === undefined ? 0.9 : Number(o.minCoverage);
  const sp = spotParams(o.spot, o.iterations || 1000);
  const key = six.spotKey(sp.P);
  if (o.spotKey && o.spotKey !== key) throw refuse(`the plan is for spot ${o.spotKey}, its parameters give ${key}`);
  const dir = o.dir;
  if (!o.parent || o.parent.round === undefined) throw refuse('the plan has no "table" field (made by an older calibrate-sixmax.js): cannot check which table it used');
  const estimator = estimatorOf(o.estimator);
  const shrink = shrinkOf(o.shrink);
  const payoff = sp.P.payoff === 'linear' ? 'linear' : 'share', guard = guardOf(o.floorGuard);
  // excludeGroups (the plan's): left out of the round. They are dropped from the previous table before the blend, so the new damped
  // table does not carry them on (a group only in D_{k-1} is otherwise kept), and from T_k in case old samples of theirs match.
  const exclude = o.excludeGroups || [];
  const prevFile = RZ.loadDampedTable(key, { dir });
  // Seeded groups (lib/start-seed.js, an averaged start table) hold start values, never blended. They are dropped from D_{k-1} like
  // an excluded group, so D_k takes T_k's values for them whatever alpha is; a round that did not measure one is refused below.
  const seeded = SEED.seededGroups(prevFile);
  const prev = RZ.withoutGroups(prevFile, [...exclude, ...seeded]);
  if (prev && JSON.stringify(shrinkOf(prev.shrink)) !== JSON.stringify(shrink) && alpha !== 1) throw refuse(`the newest damped table in ${dir} uses the ${S.describe(shrinkOf(prev.shrink))} shrink, this round ${S.describe(shrink)}: a switch needs alpha 1 (--alpha 1), got ${alpha}; nothing written`);
  if (prev && (prev.payoff || 'share') !== payoff && alpha !== 1) throw refuse(`the newest damped table in ${dir} comes from ${prev.payoff || 'share'} payoff rounds, this round uses ${payoff}: a switch needs alpha 1 (--alpha 1), got ${alpha}; nothing written`);
  if (prev && JSON.stringify(guardOf(prev.floorGuard)) !== JSON.stringify(guard) && alpha !== 1) throw refuse(`the newest damped table in ${dir} uses floor guard ${G.describe(guardOf(prev.floorGuard))}, this round ${G.describe(guard)}: a switch needs alpha 1 (--alpha 1), got ${alpha}; nothing written`);
  if (prev && !B.sameEstimator(prev.estimator, estimator)) throw refuse(`the newest damped table in ${dir} uses the ${B.describe(estimatorOf(prev.estimator))} estimator, this round ${B.describe(estimator)}: refusing to blend (use --reseed to start a new seed); nothing written`);
  const average = averageOf(o.roundAverage);
  checkRoundAverage(average, prev, o);
  if (o.parent.round > 0) {
    if (!prevFile || prevFile.version !== o.parent.version) throw refuse(`the newest damped table in ${dir} is ${prevFile ? prevFile.version : 'missing'}, the plan used ${o.parent.version}: another round was saved in between; nothing written`);
  } else if (prev) throw refuse(`${dir} has damped table r${two(prev.damped.round)} but the plan used none: nothing written`);
  const cov = coverageOf(key, o.terminals, o.flops, dir, payoff);
  if (cov.coverage < minCoverage) throw refuse(`coverage ${cov.coverage} (${cov.have} of ${cov.want} samples with the round's ranges) is below ${minCoverage}: nothing written`);
  const currentRanges = Object.fromEntries(Object.entries(o.terminals).map(([k, t]) => [k, t.flop ? t.flop.ranges : t.ranges]));
  // mixK: the plan's (from its flop set), so m = n / (n + mixK) can stay at its 20-flop value with a larger set. Absent: the default.
  const T = RZ.withoutGroups(RZ.buildGroupTable(key, { ...sp.rz, dir, currentRanges, onlyCurrent: true, estimator, ...(o.mixK !== undefined ? { mixK: Number(o.mixK) } : {}), ...(shrink ? { shrink } : {}), ...(payoff === 'linear' ? { payoff } : {}), ...(guard ? { floorGuard: guard } : {}) }), exclude);
  if (!T || !Object.keys(T.groups).length) throw refuse('no samples with the round\'s ranges: nothing written');
  const unmeasuredSeed = seeded.filter((g) => !T.groups[g] && !exclude.includes(g));
  if (unmeasuredSeed.length) throw refuse(`seeded group(s) without samples this round: ${unmeasuredSeed.join(', ')}; their start values would go unmeasured: nothing written`);
  const round = prev ? prev.damped.round + 1 : 1;
  if (fs.existsSync(path.join(RZ.spotDir(key, { dir }), 'damped', `r${two(round)}.json`))) throw refuse(`damped table r${two(round)} exists`);
  const incomparable = iterationsMismatch(prev, sp.iterations);
  const used = prev ? alpha : 1; // first damped round: nothing to blend with
  const fresh = o.freshOutOfRange ? freshOutOfRange(o.terminals, o.floor) : null;
  // Measured = T_k laid over the previous damped table, so groups and classes this round did not solve keep their
  // damped values instead of falling back to flat (that would bias the measured gap). First round: T_k alone.
  const overD = prev ? RZ.dampGroupTables(prev, T, 1) : T;
  const D = average ? A.averageGroups(prev, T, overD, o.terminals, o.floor) : prev ? RZ.dampGroupTables(prev, T, alpha, fresh ? { fresh: fresh.fresh } : {}) : { key, alpha: 1, groups: JSON.parse(JSON.stringify(T.groups)), ...(estimator ? { estimator } : {}) };
  const rfi = { measured: await rfiFrom(sp, overD, 'measured'), damped: await rfiFrom(sp, { ...D, info: 'damped (not saved yet)' }, 'damped') };
  const file = RZ.saveDampedTable(key, { round, alpha: average ? null : used, parent: o.parent.version, coverage: cov.coverage, rfi, groups: D.groups, estimator, iterations: sp.iterations, ...(shrink ? { shrink } : {}), ...(payoff === 'linear' ? { payoff } : {}), ...(guard ? { floorGuard: guard } : {}),
    ...(average ? { roundAverage: average, averageRanges: A.rangesAfter(prev, o.terminals) } : {}) }, { dir });
  const prevRfi = prev && prev.damped.rfi && prev.damped.rfi.damped;
  let line = convergenceLine(key, round, average ? 'none (own-weight average)' : used, cov.coverage, rfi, prevRfi, 'first damped round: D = measured, no convergence test', incomparable);
  if (fresh) line += ` | fresh out of range: ${fresh.count} classes in ${Object.keys(fresh.fresh).length} groups`;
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

// Reseed: o { spot, from (dir with the damped table and its samples), dir (target), round, iterations, estimator, dry }.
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
  if (o.dry) { console.log(`reseed ${key}: would write ${target} (from ${prev.version}, ${B.describe(estimator)}); nothing solved or written`); return { round, file: target, dry: true }; }
  const D = RZ.rebalanceDamped(key, prev, { ...sp.rz, dir: from, estimator });
  const T = RZ.buildGroupTable(key, { ...sp.rz, dir: from, estimator });
  if (!T) throw refuse(`no samples for spot ${key} in ${from}`);
  const rfi = { measured: await rfiFrom(sp, RZ.dampGroupTables(D, T, 1), 'measured'), damped: await rfiFrom(sp, { ...D, info: 'reseeded (not saved yet)' }, 'damped') };
  const file = RZ.saveDampedTable(key, { round, alpha: D.alpha, parent: prev.version, coverage: null, rfi, groups: D.groups, estimator, iterations: sp.iterations }, { dir: o.dir });
  report(convergenceLine(key, round, D.alpha, null, rfi, null, `reseed of ${prev.version}, ${B.describe(estimator)}`), [['measured (samples laid over the seed)', rfi.measured], ['reseeded', rfi.damped]]);
  return { round, file, rfi };
}

// ---- seed of a calSet spot from the published table of the same game ----
// The calSet spot (tree.js normalizeParams) is the same game as the spot without calSet, so its first damped table can be that
// spot's damped table as it is. Groups the preset measures must not be in it: they would be blended, not started fresh, and the
// groups the preset does not list are never planned, so they stay byte-identical in every later round (frozen).
// o { file, spot (with calSet), groups (the preset's measured groups), round, dir, iterations, estimator, threads }.
const sha1Of = (text) => require('crypto').createHash('sha1').update(text).digest('hex');
async function runSeedTable(o) {
  if (!Number.isInteger(o.round) || o.round < 1) throw refuse('--seed-table needs --round N');
  if (!o.spot || !o.spot.calSet) throw refuse('--seed-table is for a preset whose spot has a calSet (a separate data set of the same game)');
  const sp = spotParams(o.spot, o.iterations || 1000);
  const key = six.spotKey(sp.P);
  const { calSet, ...plain } = o.spot;
  const srcKey = six.spotKey(six.normalizeParams(plain));
  const file = path.resolve(String(o.file));
  const folder = path.basename(path.dirname(path.dirname(file)));
  if (path.basename(path.dirname(file)) !== 'damped' || folder !== srcKey) throw refuse(`the seed file must be <dir>/${srcKey}/damped/rNN.json (the preset's spot without calSet), got ${file}`);
  let text, d;
  try { text = fs.readFileSync(file, 'utf8'); d = JSON.parse(text); } catch (e) { throw refuse(`cannot read ${file}: ${e.message}`); }
  if (!d || d.group !== 'damped table' || !d.groups || !Object.keys(d.groups).length) throw refuse(`${file} is not a damped table file with groups`);
  const estimator = estimatorOf(o.estimator);
  if (!B.sameEstimator(d.estimator, estimator)) throw refuse(`the seed file uses the ${B.describe(estimatorOf(d.estimator))} estimator, the preset ${B.describe(estimator)}`);
  if (d.iterations !== sp.iterations) throw refuse(`the seed file's rfi rows were solved at ${d.iterations} iterations, the preset uses ${sp.iterations}`);
  const measured = o.groups || [];
  if (!measured.length) throw refuse('the preset lists no groups to measure');
  const overlap = measured.filter((g) => d.groups[g]);
  if (overlap.length) throw refuse(`groups the preset measures are already in the seed (they would be blended, not frozen): ${overlap.join(', ')}`);
  const known = new Set(require('../engines/sixmax-preflop/tree').buildTree(sp.P).nodes.filter((n) => n.group).map((n) => n.group));
  const unknown = [...Object.keys(d.groups), ...measured].filter((g) => !known.has(g));
  if (unknown.length) throw refuse(`not groups of the ${key} tree: ${unknown.join(', ')}`);
  const target = path.join(RZ.spotDir(key, { dir: o.dir }), 'damped', `r${two(o.round)}.json`);
  if (fs.existsSync(target)) throw refuse(`${target} exists: damped tables are never overwritten`);
  const sha1 = sha1Of(text);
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

// ---- seed of a calSet spot from a damped table of the same game under another calSet ----
// For a new flop set (its own calSet, so no old sample is reused): the first damped table is a table of the old data set, copied
// whole. Every group is measured again in the next round (no frozen groups), so the preset's groups must all be in the file.
// o { file, fromCalSet, spot (with calSet), groups, round, dir, iterations, estimator, threads }.
async function runSeedCopy(o) {
  if (!Number.isInteger(o.round) || o.round < 1) throw refuse('--seed-copy needs --round N');
  if (!o.spot || !o.spot.calSet) throw refuse('--seed-copy is for a preset whose spot has a calSet');
  if (!o.fromCalSet || o.fromCalSet === true) throw refuse('--seed-copy needs --from-calset <name> (the calSet of the file\'s spot)');
  if (o.fromCalSet === o.spot.calSet) throw refuse(`--from-calset ${o.fromCalSet} is the preset's own calSet: nothing to copy`);
  const sp = spotParams(o.spot, o.iterations || 1000);
  const key = six.spotKey(sp.P);
  const srcKey = six.spotKey(six.normalizeParams({ ...o.spot, calSet: o.fromCalSet }));
  const file = path.resolve(String(o.file));
  if (path.basename(path.dirname(file)) !== 'damped' || path.basename(path.dirname(path.dirname(file))) !== srcKey) throw refuse(`the seed file must be <dir>/${srcKey}/damped/rNN.json (the preset's spot with calSet ${o.fromCalSet}), got ${file}`);
  let text, d;
  try { text = fs.readFileSync(file, 'utf8'); d = JSON.parse(text); } catch (e) { throw refuse(`cannot read ${file}: ${e.message}`); }
  if (!d || d.group !== 'damped table' || !d.groups || !Object.keys(d.groups).length) throw refuse(`${file} is not a damped table file with groups`);
  const estimator = estimatorOf(o.estimator);
  if (!B.sameEstimator(d.estimator, estimator)) throw refuse(`the seed file uses the ${B.describe(estimatorOf(d.estimator))} estimator, the preset ${B.describe(estimator)}`);
  if (d.iterations !== sp.iterations) throw refuse(`the seed file's rfi rows were solved at ${d.iterations} iterations, the preset uses ${sp.iterations}`);
  const measured = o.groups || [];
  if (!measured.length) throw refuse('the preset lists no groups to measure');
  const missing = measured.filter((g) => !d.groups[g]);
  if (missing.length) throw refuse(`groups the preset measures are not in the seed file: ${missing.join(', ')}`);
  const target = path.join(RZ.spotDir(key, { dir: o.dir }), 'damped', `r${two(o.round)}.json`);
  if (fs.existsSync(target)) throw refuse(`${target} exists: damped tables are never overwritten`);
  const sha1 = sha1Of(text);
  const version = `damped-r${two(d.round)}-${sha1.slice(0, 12)}`;
  const row = await rfiFrom(sp, { key, alpha: d.alpha, groups: d.groups, ...(estimator ? { estimator } : {}) }, 'seed', o.threads);
  const rfi = { measured: row, damped: row };
  const source = { file: path.basename(file), sha1, spotKey: srcKey, round: d.round, version, calSet: o.spot.calSet, fromCalSet: o.fromCalSet, frozen: [], measured,
    sourceRfiDamped: d.rfi ? d.rfi.damped : null };
  const saved = RZ.saveDampedTable(key, { round: o.round, alpha: d.alpha, parent: version, coverage: null, rfi, groups: d.groups, estimator, iterations: sp.iterations, source }, { dir: o.dir });
  report(convergenceLine(key, o.round, d.alpha, null, rfi, null, `seed copy of ${version} (${srcKey}): ${Object.keys(d.groups).length} groups, all measured from the next round`),
    [['seed (measured = damped)', row], ...(d.rfi && d.rfi.damped ? [['source damped', d.rfi.damped]] : [])]);
  return { round: o.round, file: saved, rfi, key, srcKey, version };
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
  const estimatorArg = arg('estimator') === true ? undefined : arg('estimator');
  if (arg('seed-copy')) {
    const name = arg('preset');
    const presets = JSON.parse(fs.readFileSync(path.join(__dirname, 'presets.json'), 'utf8'))['sixmax-calibration'];
    if (!presets[name]) throw refuse(`unknown preset ${name}`);
    const pr = presets[name];
    return runSeedCopy({ ...common, file: arg('seed-copy'), fromCalSet: arg('from-calset'), spot: pr.spot || {}, groups: String(pr.group || '').split(',').map((g) => g.trim()).filter(Boolean),
      round: Number(arg('round')), iterations: common.iterations || pr.iterations, estimator: estimatorArg || pr.estimator, threads: arg('threads') ? Number(arg('threads')) : undefined });
  }
  if (arg('seed-table')) {
    const name = arg('preset');
    const presets = JSON.parse(fs.readFileSync(path.join(__dirname, 'presets.json'), 'utf8'))['sixmax-calibration'];
    if (!presets[name]) throw refuse(`unknown preset ${name}`);
    const pr = presets[name];
    return runSeedTable({ ...common, file: arg('seed-table'), spot: pr.spot || {}, groups: String(pr.group || '').split(',').map((g) => g.trim()).filter(Boolean),
      round: Number(arg('round')), iterations: common.iterations || pr.iterations, estimator: estimatorArg || pr.estimator, threads: arg('threads') ? Number(arg('threads')) : undefined });
  }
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
    return runReseed({ ...common, spot: pr.spot || {}, from: arg('from'), round: arg('round') ? Number(arg('round')) : undefined, iterations: common.iterations || pr.iterations,
      estimator: estimatorArg || pr.estimator, dry: !!arg('dry', false) });
  }
  const planFile = arg('plan');
  if (!planFile || planFile === true) throw refuse('give --plan plan.json or --seed');
  const plan = JSON.parse(fs.readFileSync(String(planFile), 'utf8'));
  return runDamp({ ...common, spot: plan.spot, spotKey: plan.spotKey, terminals: plan.terminals, flops: plan.flops, parent: plan.table,
    // A weighted flop set is balanced only when every board is there: its rounds need full coverage unless --minCoverage says otherwise.
    minCoverage: arg('minCoverage') !== undefined ? arg('minCoverage') : plan.flopWeights ? 1 : undefined, iterations: common.iterations || plan.iterations, estimator: planEstimator(plan, estimatorArg),
    ...(plan.mixK !== undefined ? { mixK: plan.mixK } : {}), ...(plan.shrink ? { shrink: plan.shrink } : {}), ...(plan.floorGuard ? { floorGuard: plan.floorGuard } : {}),
    ...(plan.excludeGroups && plan.excludeGroups.length ? { excludeGroups: plan.excludeGroups } : {}),
    ...(plan.roundAverage ? { roundAverage: plan.roundAverage, floor: plan.floor || 0 } : {}),
    ...(arg('fresh-out-of-range') ? { freshOutOfRange: true, floor: plan.floor || 0 } : {}) });
}

if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error(e.refusal ? `damp-table: refused: ${e.message}` : e); process.exit(1); });

module.exports = { runDamp, runSeed, runReseed, runSeedTable, runSeedCopy, coverageOf, convergenceLine, freshOutOfRange, STEP_LIMIT, MEASURED_LIMIT };
