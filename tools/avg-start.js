'use strict';
// Averaged start table for a 6-max calibration round: the count-weighted average of the measured tables T_k of rounds N..M,
// saved as the next damped round of the spot so the next plan's preflop solve starts from it (results/flopset2/QUEUE-PLAN.md).
//
// T_k is rebuilt from round k's own samples as tools/flopset2/stop-rule.js builds it: the samples of the spot newer than D_{k-1},
// of D_k's payoff, in D_k's groups; D_k's estimator and shrink, the preset's flop set mixK, and the floor guard of D_k (--guard
// rounds, the default) or of the preset (--guard preset). Weights per group: the round's sample count in that group. Every round
// must have every group of the last round and the same boards.
// The file: the last round's damped file with each group's two R arrays replaced by the average (4 decimals) and <pos>avg by the
// average weighted by the last round's sample ranges (combo-weighted, normalized), as results/flopset2/scripts/avg-table.js
// does. It records { average: { rounds, weights, guard, tables, sampleCounts } } and the guard it was built with; its version
// (lib/realization.js dampedVersion) ends in -avgNNtoMM. A preset with startSeed adds its groups that the rounds did not measure,
// seeded by that rule (lib/start-seed.js), and the file records { seed: { rule, groups } }. Its parent is the newest damped table in --into, its rfi a preflop solve
// of the averaged table at the preset's iterations (--no-solve: rfi null).
//
// usage: node tools/avg-start.js --preset <name> --round-dir 6=<samples dir> --round-dir 7=<dir> ... --into <samples dir>
//        [--guard rounds|preset] [--threads 4] [--no-solve] [--out <file>]
//   Each --round-dir is a realization-samples folder holding round k's samples and damped tables r(k-1) and rk (a release copy
//   cfr-data-run<N>.tar.gz of that round). --into: the samples folder of the data the round starts from; the file is written there
//   as <spotKey>/damped/r<newest+1>.json (never overwrites). --out: write the file there instead (no --into needed then).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i < 0 ? d : (argv[i + 1] === undefined || argv[i + 1].startsWith('--') ? true : argv[i + 1]); };
const all = (n) => argv.reduce((a, x, i) => (x === '--' + n && argv[i + 1] ? [...a, argv[i + 1]] : a), []);

const RZ = require('../lib/realization');
const six = require('../engines/sixmax-preflop');
const G = require('../lib/realization-guard');
const { flopSet } = require('../lib/flops');
const { className } = require('../lib/equity');
const { assertFullSolve } = require('./full-solve');
const SEED = require('../lib/start-seed');

const two = (n) => String(n).padStart(2, '0');
const H = Array.from({ length: 169 }, (_, i) => className(i));
const combos = (h) => (h.length === 2 ? 6 : h.endsWith('s') ? 4 : 12);
const bname = (s) => (s.board.join ? s.board.join('') : String(s.board));
const sha12 = (t) => crypto.createHash('sha1').update(t).digest('hex').slice(0, 12);

function readDamped(dir, key, k) {
  const f = path.join(dir, key, 'damped', `r${two(k)}.json`);
  if (!fs.existsSync(f)) throw new Error(`${f} is missing: round ${k} needs its damped tables r${two(k - 1)} and r${two(k)} in its folder`);
  const text = fs.readFileSync(f, 'utf8');
  return { text, d: JSON.parse(text) };
}

// Measured table of round k from its own samples. Returns { groups, ranges, boards, counts, version }.
function measuredRound({ dir, k, key, P, SET, guardMode, presetGuard }) {
  const Dk = readDamped(dir, key, k), Dp = readDamped(dir, key, k - 1);
  const payoff = Dk.d.payoff === 'linear' ? 'linear' : 'share';
  const guard = guardMode === 'preset' ? presetGuard : (Dk.d.floorGuard ? G.guardSpec(Dk.d.floorGuard) : null);
  const sam = RZ.loadSamples(key, { dir }).filter((s) => s.group && Dk.d.groups[s.group] && Date.parse(s.createdAt) > Date.parse(Dp.d.createdAt) && (s.payoff || 'share') === payoff);
  if (!sam.length) throw new Error(`round ${k}: no samples of ${key} newer than r${two(k - 1)} in ${dir}`);
  const byGroup = new Map();
  for (const s of sam) { if (!byGroup.has(s.group)) byGroup.set(s.group, []); byGroup.get(s.group).push(s); }
  const rz = { rIp: P.rIp, rOop: P.rOop, estimator: Dk.d.estimator, ...(SET && SET.mixK !== undefined ? { mixK: SET.mixK } : {}), ...(Dk.d.shrink ? { shrink: Dk.d.shrink } : {}), ...(guard ? { floorGuard: guard } : {}) };
  const groups = {}, ranges = {}, counts = {};
  for (const [g, list] of byGroup) {
    const cur = Object.fromEntries(list.map((s) => [s.terminalKey, s.ranges]));
    groups[g] = RZ.groupR(list, { ...rz, ip: list[0].ip, oop: list[0].oop, currentRanges: cur });
    counts[g] = list.length;
    for (const pos of [list[0].ip, list[0].oop]) {
      const v = new Float64Array(169);
      for (const s of list) { const r = s.ranges && s.ranges[pos]; if (!r) continue; for (let i = 0; i < 169; i++) v[i] += (r[H[i]] || 0) * combos(H[i]); }
      const t = v.reduce((x, y) => x + y, 0);
      ranges[`${g}|${pos}`] = Array.from(v, (x) => x / t);
    }
  }
  return { groups, ranges, counts, boards: [...new Set(sam.map(bname))].sort(), Dk, version: RZ.dampedVersion(Dk.text, k, Dk.d), guard, samples: sam.length };
}

// Pure part: average of the rounds' tables (array of measuredRound results, oldest first) over the last round's skeleton.
function averageTables(rounds) {
  const last = rounds[rounds.length - 1];
  const skeleton = JSON.parse(last.Dk.text);
  const groups = Object.keys(last.groups);
  for (const r of rounds) {
    const missing = groups.filter((g) => !r.groups[g]);
    if (missing.length) throw new Error(`round has no samples in group(s) ${missing.join(', ')}: cannot average`);
    if (r.boards.join() !== last.boards.join()) throw new Error('the rounds were solved on different boards: cannot average');
  }
  const out = JSON.parse(JSON.stringify(skeleton.groups));
  for (const g of groups) {
    if (!out[g]) throw new Error(`group ${g} is in the last round's samples but not in its damped table`);
    const { ip, oop } = out[g];
    for (const pos of [ip, oop]) {
      // Count weights relative to the first round's count, so equal counts give weight 1 each and the same floating-point sums as
      // scripts/avg-table.js (an exact tie at the 4th decimal then rounds the same way).
      const avg = H.map((_, i) => { let s = 0, w = 0; for (const r of rounds) { const x = r.counts[g] / rounds[0].counts[g]; s += x * r.groups[g][pos][i]; w += x; } return s / w; });
      out[g][pos] = avg.map((x) => +x.toFixed(4));
      const rng = last.ranges[`${g}|${pos}`];
      out[g][pos + 'avg'] = +avg.reduce((s, x, i) => s + x * rng[i], 0).toFixed(4);
    }
  }
  return { skeleton, groups: out };
}

// Preset field startSeed (lib/start-seed.js): the preset's groups that the averaged rounds did not measure get seeded start
// values, and the table records the rule and the source groups. Without startSeed nothing is added, as before. Pure.
function seedStart(groups, preset) {
  if (!preset.startSeed) return { groups, seed: null };
  const missing = String(preset.group || '').split(',').map((g) => g.trim()).filter((g) => g && !groups[g]);
  if (!missing.length) throw new Error(`preset startSeed ${preset.startSeed}: every group of the preset is already measured, nothing to seed`);
  const s = SEED.seedGroups(groups, preset.startSeed, missing);
  return { groups: s.groups, seed: { ...s.seed, note: 'seeded start values, not measured: tools/damp-table.js drops them before the next blend' } };
}

async function main() {
  const presetName = arg('preset');
  const presets = JSON.parse(fs.readFileSync(path.join(__dirname, 'presets.json'), 'utf8'))['sixmax-calibration'];
  const preset = presets[presetName];
  if (!preset) throw new Error(`unknown preset ${presetName}`);
  const guardMode = String(arg('guard', 'rounds'));
  if (!['rounds', 'preset'].includes(guardMode)) throw new Error('--guard must be rounds or preset');
  const P = six.normalizeParams(preset.spot), key = six.spotKey(P);
  const SET = preset.flopSet ? flopSet(preset.flopSet) : null;
  const presetGuard = G.guardSpec(preset.floorGuard);
  if (guardMode === 'preset' && !presetGuard) throw new Error(`--guard preset: preset ${presetName} has no floor guard`);
  const dirs = all('round-dir').map((x) => { const m = /^(\d+)=(.+)$/.exec(x); if (!m) throw new Error(`--round-dir ${x}: use k=<dir>`); return { k: Number(m[1]), dir: path.resolve(m[2]) }; }).sort((a, b) => a.k - b.k);
  if (dirs.length < 2) throw new Error('give at least two --round-dir k=<dir>');
  for (let i = 1; i < dirs.length; i++) if (dirs[i].k !== dirs[i - 1].k + 1) throw new Error(`rounds must be consecutive, got ${dirs.map((d) => d.k).join(', ')}`);
  const t0 = Date.now();
  const rounds = dirs.map(({ k, dir }) => ({ k, ...measuredRound({ dir, k, key, P, SET, guardMode, presetGuard }) }));
  const { skeleton, groups: averaged } = averageTables(rounds);
  const { groups, seed } = seedStart(averaged, preset);
  const into = arg('into') && arg('into') !== true ? path.resolve(String(arg('into'))) : null;
  const outFile = arg('out') && arg('out') !== true ? path.resolve(String(arg('out'))) : null;
  if (!into && !outFile) throw new Error('give --into <samples dir> or --out <file>');
  const parent = into ? RZ.loadDampedTable(key, { dir: into }) : null;
  const round = parent ? parent.damped.round + 1 : rounds[rounds.length - 1].k + 1;
  const guard = guardMode === 'preset' ? presetGuard : rounds[rounds.length - 1].guard;
  const average = { rounds: rounds.map((r) => r.k), weights: 'count', guard: guardMode, tables: rounds.map((r) => r.version), sampleCounts: rounds.map((r) => r.samples),
    builtFrom: 'tools/avg-start.js', note: 'averaged start table, not a damped round: the next round blends into it (alpha 1 for a jump round)' };
  const table = { ...skeleton, round, alpha: null, parent: parent ? parent.version : null, coverage: null, createdAt: new Date().toISOString(), groups, average };
  delete table.source;
  if (seed) table.seed = seed; else delete table.seed;
  if (guard) table.floorGuard = guard; else delete table.floorGuard;
  let rfi = null;
  if (!arg('no-solve')) {
    const counts = Object.fromEntries(Object.entries(groups).map(([g, x]) => [g, x.n]));
    const spot = { ...preset.spot, iterations: preset.iterations || 1000, realization: 'calibrated' };
    const t = { key, groups, counts, ...(skeleton.estimator ? { estimator: skeleton.estimator } : {}), info: 'averaged start', version: `avg-start-${sha12(JSON.stringify(groups))}` };
    const threads = arg('threads') ? Number(arg('threads')) : undefined;
    const sol = assertFullSolve(await six.solve(spot, () => {}, { table: t, noCache: true, ...(threads ? { threads } : {}) }), spot, 'averaged start preflop solve');
    const row = six.rfi(sol);
    rfi = { measured: row, damped: row };
  }
  table.rfi = rfi;
  const text = JSON.stringify(table);
  const file = outFile || path.join(into, key, 'damped', `r${two(round)}.json`);
  if (fs.existsSync(file)) throw new Error(`${file} exists: damped tables are never overwritten`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const version = RZ.dampedVersion(text, round, table);
  const line = `averaged start ${key} r${two(round)}: rounds ${average.rounds.join(', ')} (count weights, guard ${guardMode === 'preset' ? G.describe(presetGuard) + ' from the preset' : 'of each round'}), `
    + `parent ${table.parent || 'none'}, version ${version}${rfi ? `, RFI ${Object.entries(rfi.damped).map(([s, v]) => `${s} ${(+v).toFixed(1)}`).join(' ')}` : ''}; ${((Date.now() - t0) / 1000).toFixed(0)} s`;
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, ['### Averaged start table', '', line, '', `Tables averaged: ${average.tables.join(', ')}`, ''].join('\n'));
  return { file, version, round };
}

module.exports = { averageTables, measuredRound, seedStart };
if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error(`avg-start: ${e.message || e}`); process.exit(1); });
