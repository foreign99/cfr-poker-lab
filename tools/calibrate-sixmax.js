'use strict';
// Calibrates equity realization per hand for the 6-max preflop engine (batch run).
//
// Loop:
//   1. Solve preflop with engines/sixmax-preflop (round 1: flat R, see --start; later rounds: the calibrated table).
//   2. Group the heads-up flop terminals into realization groups ('SRP BTN vs BB', pot type x IP x OOP) and pick
//      the groups with the most reach (or the ones given with --group). In each group, take its terminals with the
//      most reach (--terms).
//   3. Solve each picked terminal on the flop subset (lib/flops.js) with the postflop engine (lib/postflop.js:
//      the native Rust engine if it exists). Each solve is saved as a sample (lib/realization.js), in the same files
//      that "Solve flop" in the UI writes. A sample with the current ranges is not solved again, so a stopped run
//      resumes where it was. Jobs run board by board over all groups (boards in round robin over suit textures), so a run stopped by --budgetMin leaves every
//      group with about the same number of flops.
//   4. lib/realization.js builds the group table from all samples; the next preflop solve uses it.
//
// Usage: node tools/calibrate-sixmax.js [--dir <samples dir>] [spot: --stack 100 --ante 0 --open 0 ...]
//        [--groups 8 | --group "3BP CO vs BB,4BP CO vs BB"] [--terms 1] [--flops 20] [--rounds 1]
//        [--parallel 1] [--threads 4] [--target 1] [--maxSeconds 300] [--maxExpl 3] [--budgetMin 0] [--iterations 1000] [--start flat] [--dry] [--damp [alpha]]
//        [--estimator balanced]
// --maxExpl: a solve that ends above this exploitability (% pot) is not saved, and such an old sample is solved again.
// --start: preflop solve that gives the terminals and ranges of round 1: flat (default; stays the same while samples
//          are added, so chunked runs resume) or calibrated (uses the samples that exist).
// --damp [alpha]: after each complete round (not stopped by --budgetMin) blend that round's samples into the damped table
//          (tools/damp-table.js runDamp, alpha default 0.5) so the next preflop solve and the final solve use it. Needs --start calibrated
//          for rounds that continue a loop. Not with --plan or --jobs (the workflow runs tools/damp-table.js after the merge).
// Rake: --rakePct 5 --rakeCapBb 3 (part of the spot, so a raked spot has its own samples). Preflop and postflop solves both use it.
// --calSet <name> (or spot.calSet in a preset): a separate data set of the same game, with its own spot key, samples and damped tables.
// --estimator balanced: build the group tables from the samples with the balanced estimator (lib/realization-balanced.js: hit and miss
//          flops reweighted per hand, then smoothed across neighbouring hands). Also a preset field. The plan records it and
//          tools/damp-table.js uses it (and refuses to blend with a damped table made by another estimator). Default: the plain estimator.
// --pinTerms <file> (also a preset field, path relative to tools/): solve each group's pinned terminal (lib/term-pins.js) instead
//          of its most reached one; a picked group without a pin, or whose pin is not in the solve, stops the run.
// --floor <w> (also a preset field): the flop solves give every hand class outside a player's range the weight w (below 0.05),
//          so each class is measured every round, also after it left the range (lib/realization.js floorRanges). The sample
//          keeps the terminal's own ranges and records the floor. The plan records it and the shards use the plan's value.
//          Default 0: no floor, the solves and samples are as before.
// --flopSet <name> (also a preset field): solve the boards of a named flop set (lib/flopsets/<name>.json) instead of
//          flopSubset(--flops). --flops must then equal the set's size (the workflow always passes it). The plan records the
//          set, its weights, its mixK and its shrink (when the set names one); each sample records its board's weight (flopWeight), and lib/realization.js poolR
//          uses those weights in place of the texture-group weights. Default: no set, the flops and samples are as before.
// --payoff linear (or spot.payoff in a preset): the preflop solves pay calibrated groups potNet * E * R (engines/sixmax-preflop core.js),
//          not the share. Not part of the spot key: samples measure the same R either way. Each sample records payoff 'linear', the
//          plan and the damped table record it, the table build counts only samples of the round's payoff, and the damp step refuses
//          a payoff switch unless alpha is 1. Default share: samples, plans and tables as before.
// --floorGuard discount (or { "name": "discount", "k": 0.87 } in a preset): lib/realization-guard.js. The plan records it and the damp
//          step uses it (a switch needs alpha 1). Default: none.
// --roundAverage own-weight (or a preset field): lib/round-average.js. With --plan only: the flops are solved on the running average
//          of the rounds' ranges, which the newest damped table holds, and the damp step averages the values by own weight. Default: none.
// --fixedRanges <file> (or a preset field, path relative to tools/): lib/fixed-ranges.js. With --plan only: the flops are solved on the
//          ranges of the file, for a check of a finished chart. Not with --roundAverage. Default: none.
// --dir (or --samples-dir): sample folder (default cache/realization-samples, the folder the server reads).
// --preset <name>: spot and options from tools/presets.json ("sixmax-calibration"); flags given on the command line win.
//
// Batch runs on many machines (.github/workflows/precompute.yml):
//   --plan plan.json [--force]   round 1 without solves: pick the terminals and write the missing jobs (board x
//                                terminal, sorted by group) with their spots to plan.json, plus the RFI of its preflop
//                                solve (rfi), the table that solve used (table: { version, round }; round 0 = no damped
//                                table) and its iterations. --force: also jobs whose sample exists. No final preflop solve.
//   --jobs plan.json --shard i/n solve shard i of n of the plan's jobs (round robin, lib/shard.js), save the samples,
//                                no preflop solve. --budgetMin works the same.
// With env GITHUB_STEP_SUMMARY, the time per flop goes into the job summary.
const fs = require('fs');
const path = require('path');

// ---- args ----
const argv = process.argv.slice(2);
const arg = (name, def) => { const i = argv.indexOf('--' + name); return i < 0 ? def : (argv[i + 1] === undefined || argv[i + 1].startsWith('--') ? true : argv[i + 1]); };
// The sample folder must be set before lib/realization.js loads.
const dirArg = arg('dir') || arg('samples-dir');
if (dirArg) process.env.REALIZATION_SAMPLES_DIR = path.resolve(String(dirArg));

const { flopSubset, flopSet } = require('../lib/flops');
const { className } = require('../lib/equity');
const six = require('../engines/sixmax-preflop');
const postflop = require('../lib/postflop');
const RZ = require('../lib/realization');
const B = require('../lib/realization-balanced');
const G = require('../lib/realization-guard');
const { runDamp } = require('./damp-table');
const { assertFullSolve } = require('./full-solve');
const { parseShard, shardSlice } = require('../lib/shard');
const TP = require('../lib/term-pins');
const A = require('../lib/round-average');
const FR = require('../lib/fixed-ranges');

const PRESET = (() => {
  const name = arg('preset');
  if (!name) return {};
  const all = JSON.parse(fs.readFileSync(path.join(__dirname, 'presets.json'), 'utf8'))['sixmax-calibration'];
  if (!all[name]) { console.error(`unknown preset ${name}; presets: ${Object.keys(all).join(', ')}`); process.exit(1); }
  return all[name];
})();
// Flag value, else preset value, else default.
const opt = (name, def) => arg(name, PRESET[name] !== undefined ? PRESET[name] : def);

const SPOT_KEYS = ['stack', 'ante', 'open', 'sbOpen', 'threeBetIP', 'threeBetOOP', 'squeezeAdd', 'fourBet', 'coldCalls', 'sbLimp', 'maxPlayers', 'rIp', 'rOop', 'rakePct', 'rakeCapBb', 'calSet', 'payoff'];
const spot = { ...(PRESET.spot || {}) };
for (const k of SPOT_KEYS) if (arg(k) !== undefined) spot[k] = arg(k);
// --group on the command line replaces the preset's groups (and its --groups count).
const groupArg = arg('group') || (arg('groups') === undefined ? PRESET.group : undefined);
const OPT = {
  groups: Number(opt('groups', 8)), group: groupArg ? String(groupArg).split(',').map((s) => s.trim()).filter(Boolean) : null,
  terms: Number(opt('terms', 1)), flops: Number(opt('flops', 20)), rounds: Number(opt('rounds', 1)),
  parallel: Number(opt('parallel', 1)), threads: Number(opt('threads', 4)), target: Number(opt('target', 1)),
  maxSeconds: Number(opt('maxSeconds', 300)), maxExpl: Number(opt('maxExpl', 3)), budgetMin: Number(opt('budgetMin', 0)), iterations: Number(opt('iterations', 1000)),
  start: String(opt('start', 'flat')), estimator: opt('estimator', null), dry: !!arg('dry', false),
  plan: arg('plan') ? String(arg('plan')) : null, jobs: arg('jobs') ? String(arg('jobs')) : null, force: !!arg('force', false),
  shard: parseShard(arg('shard')),
  damp: arg('damp') ? (arg('damp') === true ? RZ.DAMP_ALPHA : Number(arg('damp'))) : null,
  floor: Number(opt('floor', 0)),
  flopSet: opt('flopSet', null),
  floorGuard: opt('floorGuard', null),
  roundAverage: opt('roundAverage', null),
  fixedRanges: opt('fixedRanges', null),
  // Groups left out of the round: not planned, not solved, not in the table its preflop solves use (flat R there), and dropped from
  // the damped table the round writes (tools/damp-table.js). A preset's list, or --excludeGroups "a,b". Default none.
  excludeGroups: (() => { const x = opt('excludeGroups', []); return (Array.isArray(x) ? x : String(x).split(',')).map((s) => String(s).trim()).filter(Boolean); })(),
  // Pinned terminals (lib/term-pins.js): a preset's pinTerms file, or --pinTerms <file>. Each picked group solves its pinned
  // terminal instead of its most reached one; a group without a pin or whose pin is not in the solve stops the run.
  pinTerms: opt('pinTerms', null),
};
if (OPT.group && OPT.group.some((g) => OPT.excludeGroups.includes(g))) { console.error(`--group names excluded group(s): ${OPT.group.filter((g) => OPT.excludeGroups.includes(g)).join(', ')}`); process.exit(1); }
if (!(OPT.floor >= 0 && OPT.floor < 0.05)) { console.error('--floor must be at least 0 and below 0.05'); process.exit(1); }
if (OPT.plan || OPT.jobs) OPT.rounds = 1;
// Named flop set: its boards and weights. A --flops that does not match the set's size is refused (it would name another set).
const SET = (() => {
  if (OPT.flopSet === null || OPT.flopSet === undefined || OPT.jobs) return null;
  try {
    const s = flopSet(String(OPT.flopSet));
    if (arg('flops') !== undefined && Number(arg('flops')) !== s.boards.length) throw new Error(`flop set ${s.name} has ${s.boards.length} boards, --flops gives ${arg('flops')}`);
    return s;
  } catch (e) { console.error(e.message); process.exit(1); }
})();

try { OPT.estimator = B.estimatorSpec(OPT.estimator === true ? undefined : OPT.estimator); } catch (e) { console.error(e.message); process.exit(1); }
try { OPT.floorGuard = G.guardSpec(OPT.floorGuard === true ? undefined : OPT.floorGuard); } catch (e) { console.error(e.message); process.exit(1); }
try { OPT.roundAverage = A.averageSpec(OPT.roundAverage === true ? undefined : OPT.roundAverage); } catch (e) { console.error(e.message); process.exit(1); }
if (OPT.roundAverage && !OPT.jobs && !(OPT.plan && OPT.start === 'calibrated')) { console.error('--roundAverage needs --plan and --start calibrated'); process.exit(1); }
if (OPT.fixedRanges && !OPT.jobs && (!OPT.plan || OPT.roundAverage)) { console.error('--fixedRanges needs --plan and no --roundAverage'); process.exit(1); }
const P0 = six.normalizeParams(spot);
const KEY = six.spotKey(P0);
const PINS = (() => {
  if (!OPT.pinTerms || OPT.pinTerms === true) return null;
  try {
    const p = TP.loadPins(String(OPT.pinTerms));
    if (p.spotKey !== KEY) throw new Error(`pin file ${p.file} is for spot ${p.spotKey}, this spot is ${KEY}`);
    if (OPT.terms !== 1) throw new Error(`pinned terminals need --terms 1, got ${OPT.terms}`);
    return p;
  } catch (e) { console.error(e.message); process.exit(1); }
})();
const FIXED = (() => {
  if (!OPT.fixedRanges || OPT.jobs) return null;
  try { return FR.loadFixedRanges(OPT.fixedRanges, KEY); } catch (e) { console.error(e.message); process.exit(1); }
})();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const IDX = {}; for (let i = 0; i < 169; i++) IDX[className(i)] = i;

function summary(sol, label) {
  const r = six.rfi(sol);
  const rfi = Object.keys(r).map((pos) => `${pos} ${r[pos].toFixed(1)}%`);
  log(`${label}: RFI ${rfi.join(', ')} | exploitability ${sol.stats.exploitabilityPctPot.toFixed(3)}% pot | ${sol.stats.realization}`);
}

// Options for a preflop solve: with excluded groups in the calibrated table, that table without them (lib/realization.js
// withoutGroups). Otherwise none, so the engine loads its table as before.
function solveOpts(base) {
  if (base !== 'calibrated' || !OPT.excludeGroups.length) return {};
  const t = six.loadTable({ ...P0, realization: 'calibrated' });
  const r = RZ.withoutGroups(t, OPT.excludeGroups);
  return r === t ? {} : { table: r };
}

// The table a calibrated preflop solve of this spot uses: { version, round } (round 0: no damped table), or null (flat).
function tableRef(base) {
  if (base === 'flat') return { version: null, round: 0 };
  const t = six.loadTable({ ...P0, realization: 'calibrated' });
  return t ? { version: t.version, round: t.damped ? t.damped.round : 0 } : { version: null, round: 0 };
}

// With --roundAverage: the chosen terminals with the running average of the rounds' ranges (lib/round-average.js) in place of this
// solve's ranges.
function onAverageRanges(chosen) {
  const table = six.loadTable({ ...P0, realization: 'calibrated' });
  return chosen.map((t) => ({ ...t, flop: { ...t.flop, ranges: A.nextRanges(table, { group: t.group, key: t.key, ranges: t.flop.ranges }) } }));
}

// All heads-up flop terminals of a solve: [{ key, group, name, flop, mass }].
function flopTerminals(sol) {
  const out = [], seen = new Set(), stack = [sol.root];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const n = sol.getNode(id);
    if (n.terminal) { if (n.terminal.group && n.terminal.flop) out.push({ key: n.terminal.key, group: n.terminal.group, name: n.terminal.name, flop: n.terminal.flop, mass: n.terminal.mass || 0 }); continue; }
    for (const a of n.actions) stack.push(a.child);
  }
  return out;
}

// Board order for the jobs: round robin over suit textures (mono, two-tone, rainbow), each in subset order. A run
// stopped early then has every suit texture, not only the first boards of the subset.
function spread(boards) {
  const by = new Map();
  for (const b of boards) { const k = RZ.texGroup(b).split('-')[0]; if (!by.has(k)) by.set(k, []); by.get(k).push(b); }
  const lists = [...by.values()], out = [];
  for (let i = 0; out.length < boards.length; i++) for (const l of lists) if (i < l.length) out.push(l[i]);
  return out;
}

async function pool(items, n, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, n) }, async () => { while (next < items.length) { const i = next++; await fn(items[i], i); } }));
}

// Appends markdown to the GitHub job summary (if the env names one).
function summaryOut(md) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
}

// Solves one job (terminal t on board) and saves the sample. Returns { saved, expl, ms, iterations }.
// floor: weight of the classes outside the ranges in the solve (0: none); the sample keeps the terminal's ranges.
// flopWeight: the board's weight in the plan's flop set (0: no set); recorded in the sample.
async function solveJob(t, board, label, floor = 0, flopWeight = 0) {
  const { pot, stack, ranges, oop, ip } = t.flop;
  const t0 = Date.now();
  // The spot's rake goes to the postflop solve too (--rakePct, --rakeCapBb), so the samples of a raked spot are raked.
  const rake = { rakePct: P0.rakePct, rakeCapBb: P0.rakeCapBb };
  const solveRanges = RZ.floorRanges(ranges, floor);
  const st = await postflop.solveStats({ board, pot, stack, oop, ip, ranges: solveRanges, targetExploitability: OPT.target, maxSeconds: OPT.maxSeconds, threads: OPT.threads, ...rake });
  const ms = Date.now() - t0;
  if (!(st.exploitabilityPctPot <= OPT.maxExpl)) { // not converged (time limit, busy machine): no sample
    log(`${label}: ${t.group} ${board} expl ${(+st.exploitabilityPctPot).toFixed(2)}% > ${OPT.maxExpl}%: not saved`);
    return { saved: false, expl: st.exploitabilityPctPot, ms, iterations: st.iterations, peakMB: st.peakRssMB };
  }
  const eq = st.rootEq ? null : { [oop]: RZ.flopEquities(board, solveRanges[oop], solveRanges[ip]), [ip]: RZ.flopEquities(board, solveRanges[ip], solveRanges[oop]) };
  RZ.saveSample(KEY, RZ.makeSample({ terminalKey: t.key, board, pot, ranges, stats: st, oop, ip, eq, group: t.group, ...rake, floor, flopWeight, payoff: P0.payoff || 'share' }));
  return { saved: true, expl: st.exploitabilityPctPot, ms, iterations: st.iterations, peakMB: st.peakRssMB };
}

// --jobs plan.json --shard i/n: solve this shard's jobs of the plan. No preflop solve.
async function runShard() {
  const plan = JSON.parse(fs.readFileSync(OPT.jobs, 'utf8'));
  if (plan.spotKey !== KEY) throw new Error(`plan is for spot ${plan.spotKey}, the flags give ${KEY}`);
  const floor = plan.floor || 0;
  if (arg('floor') !== undefined && Number(arg('floor')) !== floor) throw new Error(`plan has floor ${floor}, --floor gives ${arg('floor')}`);
  if (arg('flopSet') !== undefined && String(arg('flopSet')) !== String(plan.flopSet)) throw new Error(`plan has flop set ${plan.flopSet}, --flopSet gives ${arg('flopSet')}`);
  const weightOf = (board) => {
    if (!plan.flopWeights) return 0;
    if (!(plan.flopWeights[board] > 0)) throw new Error(`plan has flop set ${plan.flopSet} but no weight for board ${board}`);
    return plan.flopWeights[board];
  };
  const jobs = shardSlice(plan.jobs, OPT.shard);
  const tStart = Date.now(), rows = [];
  const label = OPT.shard ? `shard ${OPT.shard.index}/${OPT.shard.count}` : 'jobs';
  log(`${label}: ${jobs.length} of ${plan.jobs.length} jobs, samples in ${RZ.spotDir(KEY)}, ${OPT.threads} threads`);
  let left = 0;
  for (const [k, j] of jobs.entries()) {
    if (OPT.budgetMin && Date.now() - tStart > OPT.budgetMin * 60e3) { left = jobs.length - k; break; }
    const t = { key: j.key, ...plan.terminals[j.key] };
    const r = await solveJob(t, j.board, label, floor, weightOf(j.board));
    rows.push({ group: t.group, board: j.board, ...r });
    log(`${label}: ${k + 1}/${jobs.length} ${t.group} ${j.board} expl ${(+r.expl).toFixed(2)}% (${(r.ms / 1000).toFixed(0)} s, ${r.iterations} it, peak ${r.peakMB} MB)${r.saved ? '' : ' not saved'}`);
  }
  const wallS = (Date.now() - tStart) / 1000;
  if (left) log(`${label}: budget reached, ${left} jobs left for a later run`);
  log(`${label}: ${rows.filter((r) => r.saved).length} samples saved in ${wallS.toFixed(0)} s`);
  summaryOut([
    `### 6-max calibration ${plan.spotKey} ${label}`,
    '', `${rows.length} flops solved (${rows.filter((r) => r.saved).length} saved${left ? `, ${left} left by the time budget` : ''}) in ${wallS.toFixed(0)} s wall time (${(wallS / 60).toFixed(1)} min).`,
    '', '| group | board | solve s | iterations | exploitability % pot | saved |', '| --- | --- | ---: | ---: | ---: | --- |',
    ...rows.map((r) => `| ${r.group} | ${r.board} | ${(r.ms / 1000).toFixed(1)} | ${r.iterations} | ${(+r.expl).toFixed(3)} | ${r.saved ? 'yes' : 'no'} |`),
    rows.length ? `| mean | | ${(rows.reduce((a, r) => a + r.ms, 0) / rows.length / 1000).toFixed(1)} | | | |` : '', '',
  ].join('\n'));
}

(async () => {
  if (OPT.jobs) { await runShard(); process.exit(0); }
  const flops = spread(SET ? SET.boards : flopSubset(OPT.flops));
  const flopWeight = (board) => (SET ? SET.weights[board] : 0);
  const tStart = Date.now();
  log(`spot ${JSON.stringify(spot)} key ${KEY}; samples in ${RZ.spotDir(KEY)}; ${flops.length} flops, ${OPT.rounds} round(s), ` +
    `${OPT.parallel} parallel solves x ${OPT.threads} threads, target ${OPT.target}% pot${OPT.budgetMin ? `, budget ${OPT.budgetMin} min` : ''}`);
  let stopped = false; // budget reached: no final solve, the next run goes on
  for (let round = 1; round <= OPT.rounds; round++) {
    // Round 1 takes its terminals and ranges from the flat preflop solve (unless --start calibrated). That solve does
    // not change when samples are added, so the ranges hash of each terminal stays the same and a run stopped by
    // --budgetMin resumes with the samples it saved. Later rounds use the calibrated solve (new ranges, new samples).
    const base = round === 1 && OPT.start !== 'calibrated' ? 'flat' : 'calibrated';
    const solveSpot = { ...spot, iterations: OPT.iterations, realization: base };
    const sol = assertFullSolve(await six.solve(solveSpot, () => {}, solveOpts(base)), solveSpot, `round ${round} preflop (${base})`);
    summary(sol, `round ${round} preflop (${base})`);
    const parent = tableRef(base);
    const terms = flopTerminals(sol);
    const gm = new Map();
    for (const t of terms) { const g = gm.get(t.group) || { group: t.group, mass: 0, terms: [] }; g.mass += t.mass; g.terms.push(t); gm.set(t.group, g); }
    const all = [...gm.values()].sort((a, b) => b.mass - a.mass);
    const picked = OPT.group ? OPT.group.map((g) => gm.get(g)).filter(Boolean) : all.filter((g) => !OPT.excludeGroups.includes(g.group)).slice(0, OPT.groups);
    if (OPT.excludeGroups.length) log(`excluded group(s), flat R: ${OPT.excludeGroups.join(', ')}`);
    if (OPT.group && picked.length !== OPT.group.length) log(`unknown group(s): ${OPT.group.filter((g) => !gm.has(g)).join(', ')}`);
    const total = all.reduce((s, g) => s + g.mass, 0);
    log(`round ${round}: ${all.length} groups, heads-up flop reach ${(100 * total).toFixed(1)}% of deals; picked ${picked.length} (${(100 * picked.reduce((s, g) => s + g.mass, 0)).toFixed(1)}%):`);
    let chosen = [];
    const pinned = PINS ? TP.pickPinned(picked, PINS) : null;
    if (pinned && pinned.errors.length) { console.error(`pinned terminals (${PINS.file}):\n  ${pinned.errors.join('\n  ')}`); process.exit(1); }
    if (PINS) log(`terminals pinned by ${PINS.file}`);
    for (const g of picked) {
      g.terms.sort((a, b) => b.mass - a.mass);
      const ts = pinned ? pinned.chosen.filter((t) => t.group === g.group) : g.terms.slice(0, OPT.terms);
      chosen.push(...ts);
      const top = pinned && g.terms[0].key !== ts[0].key ? `; most reached ${g.terms[0].name} (${(100 * g.terms[0].mass).toFixed(2)}%)` : '';
      log(`   ${g.group}: ${(100 * g.mass).toFixed(2)}% in ${g.terms.length} terminal(s); solving ${ts.map((t) => `${t.name} pot ${t.flop.pot} stack ${t.flop.stack} (${(100 * t.mass).toFixed(2)}%)`).join('; ')}${top}`);
    }
    if (OPT.roundAverage) { chosen = onAverageRanges(chosen); log('flop ranges: running average of the rounds'); }
    if (FIXED) { chosen = FR.onFixedRanges(chosen, FIXED); log(`flop ranges: ${OPT.fixedRanges}`); }
    if (OPT.dry) break;

    let jobs = [];
    for (const board of flops) for (const t of chosen) {
      const old = OPT.force ? null : RZ.readSample(KEY, t.key, board);
      const good = old && !(old.solver && old.solver.exploitabilityPctPot > OPT.maxExpl);
      if (good && old.rangesHash === RZ.rangesHash(t.flop.ranges) && (old.floor || 0) === OPT.floor && (old.flopWeight || 0) === flopWeight(board) && (old.payoff || 'share') === (P0.payoff || 'share')) continue; // already sampled with these ranges, floor, weight and payoff
      jobs.push({ t, board });
    }
    if (OPT.plan || OPT.shard) {
      // Group-major order (terminal by terminal, boards in spread order): round robin over shards then gives each
      // shard about the same mix of groups (SRP solves take much longer than 3-bet and 4-bet pots).
      const order = new Map(chosen.map((t, i) => [t.key, i]));
      jobs.sort((a, b) => order.get(a.t.key) - order.get(b.t.key) || flops.indexOf(a.board) - flops.indexOf(b.board));
    }
    if (OPT.shard && !OPT.plan) {
      // A shard without a plan file: this machine's part of the missing jobs. Each shard sees the same samples
      // folder state at the start, else the lists differ; the plan file (--plan, then --jobs) avoids that.
      jobs = shardSlice(jobs, OPT.shard);
      log(`shard ${OPT.shard.index}/${OPT.shard.count}: ${jobs.length} jobs`);
    }
    if (OPT.plan) {
      const terminals = Object.fromEntries(chosen.map((t) => [t.key, { group: t.group, name: t.name, mass: t.mass, flop: t.flop }]));
      const plan = { job: 'sixmax-calibration', spot, spotKey: KEY, flops, groups: picked.map((g) => g.group), count: jobs.length,
        done: chosen.length * flops.length - jobs.length, rfi: six.rfi(sol), table: parent, iterations: OPT.iterations, ...(OPT.estimator ? { estimator: OPT.estimator } : {}), ...(OPT.floor > 0 ? { floor: OPT.floor } : {}),
        ...(OPT.excludeGroups.length ? { excludeGroups: OPT.excludeGroups } : {}), ...(PINS ? { pinTerms: PINS.file } : {}),
        ...(P0.payoff ? { payoff: P0.payoff } : {}), ...(OPT.floorGuard ? { floorGuard: OPT.floorGuard } : {}), ...(OPT.roundAverage ? { roundAverage: OPT.roundAverage } : {}), ...(FIXED ? { fixedRanges: OPT.fixedRanges } : {}),
        ...(SET ? { flopSet: SET.name, flopWeights: SET.weights, ...(SET.mixK !== undefined ? { mixK: SET.mixK } : {}), ...(SET.shrink ? { shrink: SET.shrink } : {}) } : {}), terminals, jobs: jobs.map(({ t, board }) => ({ key: t.key, board })) };
      fs.writeFileSync(OPT.plan, JSON.stringify(plan));
      log(`plan: ${jobs.length} jobs to solve, ${plan.done} samples already current; written to ${OPT.plan}`);
      process.exit(0);
    }
    log(`round ${round}: ${jobs.length} solves to run (${chosen.length * flops.length - jobs.length} samples already current)`);
    let done = 0, skipped = 0, failed = 0;
    const t0 = Date.now();
    await pool(jobs, OPT.parallel, async ({ t, board }) => {
      if (OPT.budgetMin && Date.now() - tStart > OPT.budgetMin * 60e3) { skipped++; return; }
      const r = await solveJob(t, board, `round ${round}`, OPT.floor, flopWeight(board));
      if (!r.saved) { failed++; return; }
      done++;
      const el = (Date.now() - t0) / 1000;
      log(`round ${round}: ${done}/${jobs.length} ${t.group} ${board} expl ${(+r.expl).toFixed(2)}% ` +
        `(${(r.ms / 1000).toFixed(0)} s, ${r.iterations} it, peak ${r.peakMB} MB) | elapsed ${(el / 60).toFixed(1)} min, left ~${((el / done) * (jobs.length - done) / 60).toFixed(0)} min`);
    });
    if (skipped) log(`round ${round}: budget reached, ${skipped} solves left for a later run`);
    if (failed) log(`round ${round}: ${failed} solves above ${OPT.maxExpl}% pot, not saved`);

    const currentRanges = Object.fromEntries(chosen.map((t) => [t.key, t.flop.ranges]));
    const table = RZ.buildGroupTable(KEY, { rIp: P0.rIp, rOop: P0.rOop, currentRanges, estimator: OPT.estimator, ...(SET && SET.mixK !== undefined ? { mixK: SET.mixK } : {}), ...(SET && SET.shrink ? { shrink: SET.shrink } : {}), ...(P0.payoff ? { payoff: P0.payoff } : {}), ...(OPT.floorGuard ? { floorGuard: OPT.floorGuard } : {}) });
    for (const g of picked) {
      const e = table && table.groups[g.group];
      if (!e) continue;
      const show = (pos) => ['AA', 'KK', 'AKo', 'T9s', '76s', 'K9o', '72o'].map((h) => `${h} ${e[pos][IDX[h]].toFixed(2)}`).join(' ');
      log(`R ${g.group}: ${e.n} flops, m ${e.m} | ${e.ip} (IP) avg ${e[e.ip + 'avg']} [${show(e.ip)}] | ${e.oop} (OOP) avg ${e[e.oop + 'avg']} [${show(e.oop)}]`);
    }
    log(`round ${round}: table ${table ? table.version + ' (' + table.info + ')' : 'none'}`);
    if (skipped) { stopped = true; break; }
    if (OPT.damp !== null) {
      const terminals = Object.fromEntries(chosen.map((t) => [t.key, { flop: t.flop }]));
      const r = await runDamp({ spot, spotKey: KEY, terminals, flops, parent, dir: RZ.SAMPLES_DIR, alpha: OPT.damp, ...(OPT.excludeGroups.length ? { excludeGroups: OPT.excludeGroups } : {}), iterations: OPT.iterations, estimator: OPT.estimator, ...(SET && SET.mixK !== undefined ? { mixK: SET.mixK } : {}), ...(SET && SET.shrink ? { shrink: SET.shrink } : {}), ...(SET ? { minCoverage: 1 } : {}), ...(OPT.floorGuard ? { floorGuard: OPT.floorGuard } : {}) });
      log(`round ${round}: damped table r${String(r.round).padStart(2, '0')} saved, ${r.file}`);
    }
  }
  if (!OPT.dry && !stopped && !OPT.shard) {
    const finalSpot = { ...spot, iterations: OPT.iterations };
    summary(assertFullSolve(await six.solve(finalSpot, () => {}, solveOpts('calibrated')), finalSpot, 'final preflop (calibrated)'), 'final preflop (calibrated)');
  }
  log(`done in ${((Date.now() - tStart) / 60e3).toFixed(1)} min`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
