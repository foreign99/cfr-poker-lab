'use strict';
// Run: node tools/presets.test.js [--solve]   (exit code 1 on failure).
// Checks tools/presets.json against the engines and .github/workflows/precompute.yml:
// - every preset has the fields its tool reads, and the workflow's preset choice list has every preset;
// - every flop-report preset names a heads-up flop terminal of its preflop tree. 6-max: the node id in the game tree
//   (no solve; node ids are the action path, the same ids a solve result has). Heads-up: a preflop solve (about 2 s).
// --solve: also solves each distinct 6-max preflop spot once (cached in cache/, minutes when not cached) and resolves
// every terminal through lib/reports.js like a flop report does; prints the reach of each terminal.
const fs = require('fs');
const path = require('path');
const R = require('../lib/reports');
const T6 = require('../engines/sixmax-preflop/tree');

const solveAll = process.argv.includes('--solve');
let failed = 0;
function check(name, ok, info = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`);
  if (!ok) failed++;
}

const presets = JSON.parse(fs.readFileSync(path.join(__dirname, 'presets.json'), 'utf8'));
const reportPresets = presets['flop-report'];
const calPresets = presets['sixmax-calibration'];

// ---- workflow choice list ----
const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'precompute.yml'), 'utf8');
// The input "preset" of workflow_dispatch: its lines up to the next input; options as a list or as [a, b].
const m = wf.match(/\n {6}preset:\n((?: {8,}.*\n)+)/);
const block = m ? m[1] : '';
const inline = block.match(/^ {8}options: \[([^\]]*)\]/m);
const options = (inline ? inline[1].split(',') : [...block.matchAll(/^ {10}- (.+)$/gm)].map((x) => x[1]))
  .map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
const names = [...new Set([...Object.keys(reportPresets), ...Object.keys(calPresets)])];
const missing = names.filter((n) => !options.includes(n));
check('workflow preset choices list every preset', m && missing.length === 0, missing.length ? `missing: ${missing.join(', ')}` : `${options.length} choices`);
const unknown = options.filter((n) => !names.includes(n));
check('workflow preset choices are all presets', unknown.length === 0, unknown.join(', '));

// ---- fields ----
for (const [name, p] of Object.entries(reportPresets)) {
  const ok = typeof p.title === 'string' && p.title && ['hu-preflop', 'sixmax-preflop'].includes(p.kind)
    && p.params && typeof p.params === 'object' && typeof p.terminal === 'string' && p.terminal
    && (p.tree === undefined || typeof p.tree === 'object');
  check(`flop-report ${name}: fields`, ok);
  // The input the report tool builds from the preset must pass the report's input check.
  let err = null;
  try { R.normalizeInput({ kind: p.kind, params: p.params, terminalKey: p.terminal, flops: 95, tree: p.tree || {} }); } catch (e) { err = e.message; }
  check(`flop-report ${name}: valid report input`, !err, err || '');
}
for (const [name, p] of Object.entries(calPresets)) {
  check(`sixmax-calibration ${name}: fields`, typeof p.title === 'string' && p.spot && typeof p.spot === 'object' && (p.group || p.groups));
  // The spot must pass the engine's own check (a bad seats value or an out-of-range number would throw or be clamped).
  let spotErr = null;
  try { T6.normalizeParams(p.spot); } catch (e) { spotErr = e.message; }
  check(`sixmax-calibration ${name}: spot passes normalizeParams`, !spotErr, spotErr || `seats ${T6.normalizeParams(p.spot).seats}`);
  let estimatorOk = true;
  try { require('../lib/realization-balanced').estimatorSpec(p.estimator); } catch (e) { estimatorOk = false; }
  check(`sixmax-calibration ${name}: estimator (optional) is known`, estimatorOk, p.estimator === undefined ? 'default' : String(p.estimator));
}

// ---- nine-seat calibration groups: early seats only, each one a group of the tree (no solve) ----
const EARLY_9 = ['UTG', 'UTG+1', 'UTG+2'];
for (const [name, p] of Object.entries(calPresets)) {
  const P = T6.normalizeParams(p.spot);
  if (P.seats !== 9 || !p.group || p.spot.calSet) continue; // a calSet preset measures the other groups (block below)
  const listed = p.group.split(',').map((g) => g.trim());
  const treeGroups = new Set(T6.buildTree(P).nodes.filter((n) => n.group).map((n) => n.group));
  const notEarly = listed.filter((g) => !g.split(' ').some((t) => EARLY_9.includes(t)));
  const unknownGroups = listed.filter((g) => !treeGroups.has(g));
  check(`sixmax-calibration ${name}: every group names UTG, UTG+1 or UTG+2`, notEarly.length === 0, notEarly.join(', '));
  check(`sixmax-calibration ${name}: every group is a group of the tree`, unknownGroups.length === 0, unknownGroups.join(', ') || `${listed.length} groups of ${treeGroups.size}`);
  check(`sixmax-calibration ${name}: no duplicate group`, new Set(listed).size === listed.length);
}

// ---- the three six-player calibration presets: estimator, iterations, time limit; spot keys must never change ----
// The samples of the final tables live under these keys; a preset field that changed one would orphan them.
{
  const KEYS = { 'rake5-open-2bb': '6max-599a8e5128d0', 'rake5-open-2.5bb': '6max-2aff7447f57e', 'rake5-open-3bb': '6max-5e3d3527a840' };
  for (const [name, key] of Object.entries(KEYS)) {
    const p = calPresets[name];
    check(`${name}: spot key is still ${key}`, T6.spotKey(T6.normalizeParams(p.spot)) === key, T6.spotKey(T6.normalizeParams(p.spot)));
    check(`${name}: estimator balanced, 3000 iterations, preflop time limit of at least 600 s (3,000 iterations need about 170 s on the PC, runners are slower)`, p.estimator === 'balanced' && p.iterations === 3000 && p.spot.maxSeconds >= 600 && p.spot.maxSeconds <= 1800);
  }
}

// ---- nine-seat preset: key frozen, balanced estimator, 3000 iterations, time limit for a 3000 iteration solve on a runner ----
{
  const p = calPresets['rake5-open-2.5bb-9max'];
  const key = T6.spotKey(T6.normalizeParams(p.spot));
  check('rake5-open-2.5bb-9max: spot key is still 9max-3b2085064396', key === '9max-3b2085064396', key);
  check('rake5-open-2.5bb-9max: estimator balanced, 3000 iterations', p.estimator === 'balanced' && p.iterations === 3000);
  check('rake5-open-2.5bb-9max: maxSeconds 5400 survives the engine clamp (about 63 min per 3000 iterations on a runner)', p.spot.maxSeconds === 5400 && T6.normalizeParams(p.spot).maxSeconds === 5400);
  check('maxSeconds is not part of the spot key', T6.spotKey(T6.normalizeParams({ ...p.spot, maxSeconds: 1800 })) === key);
}

// ---- nine-seat three-bet data set (calSet threebet-v1): same game and settings as rake5-open-2.5bb-9max, its own spot key, and
// only groups the converged nine-seat table (r06: the 27 early groups of the preset plus 12 frozen six-seat groups) lacks. ----
{
  const p = calPresets['rake5-open-2.5bb-9max-3bet'], b = calPresets['rake5-open-2.5bb-9max'];
  const FROZEN_12 = ['SRP LJ vs BB', 'SRP LJ vs SB', 'SRP HJ vs BB', 'SRP HJ vs SB', 'SRP CO vs BB', 'SRP CO vs SB', 'SRP BTN vs BB', 'SRP BTN vs SB', 'SRP BTN vs HJ', 'SRP BB vs SB', '3BP BB vs SB', '3BP BTN vs BB'];
  if (!p) check('rake5-open-2.5bb-9max-3bet: exists', false);
  else {
    const { calSet, ...plain } = p.spot;
    check('rake5-open-2.5bb-9max-3bet: calSet threebet-v1, spot otherwise equal to rake5-open-2.5bb-9max', calSet === 'threebet-v1' && JSON.stringify(plain) === JSON.stringify(b.spot));
    const key = T6.spotKey(T6.normalizeParams(p.spot));
    check('rake5-open-2.5bb-9max-3bet: spot key 9max-d51d2c9d2ee8, and 9max-3b2085064396 without calSet', key === '9max-d51d2c9d2ee8' && T6.spotKey(T6.normalizeParams(plain)) === '9max-3b2085064396', key);
    check('rake5-open-2.5bb-9max-3bet: estimator and iterations as rake5-open-2.5bb-9max', p.estimator === b.estimator && p.iterations === b.iterations);
    const groups = String(p.group).split(',').map((g) => g.trim());
    const pub = [...b.group.split(','), ...FROZEN_12];
    const tree = new Set(T6.buildTree(T6.normalizeParams(p.spot)).nodes.filter((n) => n.group).map((n) => n.group));
    check('rake5-open-2.5bb-9max-3bet: 33 groups, no duplicate, every one a group of the tree', groups.length === 33 && new Set(groups).size === 33 && groups.every((g) => tree.has(g)), groups.filter((g) => !tree.has(g)).join(', '));
    check('rake5-open-2.5bb-9max-3bet: no group of the r06 table (they stay frozen)', !groups.some((g) => pub.includes(g)), groups.filter((g) => pub.includes(g)).join(', '));
    const all = [...tree].filter((g) => /^(SRP|3BP) /.test(g));
    const covered = new Set([...groups, ...pub]);
    check('rake5-open-2.5bb-9max-3bet: r06 plus measured groups cover every heads-up SRP and 3BP group', all.every((g) => covered.has(g)) && covered.size === groups.length + pub.length, all.filter((g) => !covered.has(g)).join(', '));
  }
}

// ---- 6-max terminals in the game tree (no solve) ----
const trees = new Map();
for (const [name, p] of Object.entries(reportPresets)) {
  if (p.kind !== 'sixmax-preflop') continue;
  const P = T6.normalizeParams(p.params);
  const k = JSON.stringify(P);
  if (!trees.has(k)) trees.set(k, T6.buildTree(P));
  const n = trees.get(k).nodes.find((x) => x.id === p.terminal);
  const ok = n && n.terminal && n.terminal.type === 'flop' && n.active.length === 2;
  check(`flop-report ${name}: ${p.terminal} is a heads-up flop terminal`, !!ok, ok ? `${n.name}, pot ${n.pot}` : '');
}

// ---- terminals of solved preflop spots (heads-up always, 6-max with --solve) ----
(async () => {
  const engines = {};
  for (const dir of ['hu-preflop', 'sixmax-preflop']) { const e = require(`../engines/${dir}/index.js`); engines[e.kind] = e; }
  const groups = new Map(); // one solve per distinct (kind, params)
  for (const [name, p] of Object.entries(reportPresets)) {
    if (p.kind === 'sixmax-preflop' && !solveAll) continue;
    const k = JSON.stringify([p.kind, engines[p.kind].normalizeParams ? engines[p.kind].normalizeParams(p.params) : p.params]);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push([name, p]);
  }
  for (const list of groups.values()) {
    const [, first] = list[0];
    const t0 = Date.now();
    const res = await engines[first.kind].solve(first.params, () => {});
    console.log(`      solved ${first.kind} ${JSON.stringify(first.params)} in ${((Date.now() - t0) / 1000).toFixed(1)} s${res.stats && res.stats.cached ? ' (cache)' : ''}`);
    for (const [name, p] of list) {
      let n = null, err = null;
      try { n = await R.findTerminal(res, p.terminal); } catch (e) { err = e.message; }
      const f = n && n.terminal && n.terminal.flop;
      const ok = !!(f && f.ranges && f.oop && f.ip && f.pot > 0);
      const mass = n && n.terminal.mass;
      check(`flop-report ${name}: resolves in the solve`, ok, err || (ok ? `${f.oop} vs ${f.ip}, pot ${f.pot}, stack ${f.stack}, reach ${mass === undefined ? '-' : (100 * mass).toFixed(2) + '%'}` : ''));
    }
    if (typeof res.dispose === 'function') res.dispose();
  }
  console.log(failed ? `\n${failed} FAILED` : '\nall passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
