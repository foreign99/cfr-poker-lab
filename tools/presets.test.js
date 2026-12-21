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
  let estimatorOk = true;
  try { require('../lib/realization-balanced').estimatorSpec(p.estimator); } catch (e) { estimatorOk = false; }
  check(`sixmax-calibration ${name}: estimator (optional) is known`, estimatorOk, p.estimator === undefined ? 'default' : String(p.estimator));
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

// ---- the three-bet data set (calSet threebet-v1): same game and settings as the published preset, its own spot key, and only
// groups the published table lacks (those would be blended instead of frozen). The published groups are the ones of the final
// damped tables (2bb r10, 2.5bb r09, 3bb r06; results/final3/manifest.json). ----
{
  const SRP_ALL = ['SRP BTN vs BB', 'SRP CO vs BB', 'SRP HJ vs BB', 'SRP UTG vs BB', 'SRP BB vs SB', 'SRP BTN vs SB', 'SRP CO vs SB', 'SRP UTG vs SB', 'SRP HJ vs SB'];
  const PUBLISHED = {
    'rake5-open-2bb': { key: '6max-599a8e5128d0', newKey: '6max-3d257f66a2cd', groups: [...SRP_ALL, '3BP BB vs SB', '3BP BTN vs BB'] },
    'rake5-open-2.5bb': { key: '6max-2aff7447f57e', newKey: '6max-e27f07e6d613', groups: [...SRP_ALL, 'SRP BTN vs HJ', '3BP BB vs SB', '3BP BTN vs BB'] },
    'rake5-open-3bb': { key: '6max-5e3d3527a840', newKey: '6max-40b5972996dc', groups: [...SRP_ALL, '3BP BTN vs CO', '3BP BTN vs BB', '3BP BB vs SB', '3BP BTN vs SB'] },
  };
  for (const [base, pub] of Object.entries(PUBLISHED)) {
    const name = `${base}-3bet`, p = calPresets[name], b = calPresets[base];
    if (!p) { check(`${name}: exists`, false); continue; }
    const { calSet, ...plain } = p.spot;
    check(`${name}: calSet threebet-v1, spot otherwise equal to ${base}`, calSet === 'threebet-v1' && JSON.stringify(plain) === JSON.stringify(b.spot));
    check(`${name}: spot key ${pub.newKey}, and ${pub.key} without calSet`, T6.spotKey(T6.normalizeParams(p.spot)) === pub.newKey && T6.spotKey(T6.normalizeParams(plain)) === pub.key, T6.spotKey(T6.normalizeParams(p.spot)));
    check(`${name}: estimator and iterations as ${base}`, p.estimator === b.estimator && p.iterations === b.iterations);
    const groups = String(p.group).split(',').map((g) => g.trim());
    const tree = new Set(T6.buildTree(T6.normalizeParams(p.spot)).nodes.filter((n) => n.group).map((n) => n.group));
    check(`${name}: every group is a group of the tree`, groups.every((g) => tree.has(g)), groups.filter((g) => !tree.has(g)).join(', '));
    check(`${name}: no group of the published table (they stay frozen)`, !groups.some((g) => pub.groups.includes(g)), groups.filter((g) => pub.groups.includes(g)).join(', '));
    const all = [...tree].filter((g) => /^(SRP|3BP) /.test(g));
    const covered = new Set([...groups, ...pub.groups]);
    check(`${name}: published plus measured groups cover every heads-up SRP and 3BP group`, all.every((g) => covered.has(g)) && covered.size === groups.length + pub.groups.length, all.filter((g) => !covered.has(g)).join(', '));
  }
}

// ---- re-measurement with a floor weight: all groups of the three-bet data set (same spot key, so it continues that chain) ----
{
  const name = 'rake5-open-2.5bb-3bet-all', p = calPresets[name], b = calPresets['rake5-open-2.5bb-3bet'];
  const PUB = ['SRP BTN vs BB', 'SRP CO vs BB', 'SRP HJ vs BB', 'SRP UTG vs BB', 'SRP BB vs SB', 'SRP BTN vs SB', 'SRP CO vs SB', 'SRP UTG vs SB', 'SRP HJ vs SB', 'SRP BTN vs HJ', '3BP BB vs SB', '3BP BTN vs BB'];
  check(`${name}: exists`, !!p);
  if (p) {
    check(`${name}: spot, estimator and iterations as rake5-open-2.5bb-3bet (key 6max-e27f07e6d613)`, JSON.stringify(p.spot) === JSON.stringify(b.spot) && p.estimator === b.estimator && p.iterations === b.iterations
      && T6.spotKey(T6.normalizeParams(p.spot)) === '6max-e27f07e6d613');
    const groups = String(p.group).split(',').map((g) => g.trim());
    const want = new Set([...PUB, ...String(b.group).split(',').map((g) => g.trim())]);
    check(`${name}: the 12 frozen and the 18 measured groups, each once`, groups.length === 30 && new Set(groups).size === 30 && groups.every((g) => want.has(g)) && want.size === 30, `${groups.length} groups`);
    check(`${name}: no floor in the preset (the workflow input sets it)`, p.floor === undefined);
  }
}

// ---- the flopset2 pass: same game and groups as rake5-open-2.5bb-3bet-all, a new calSet per flop set (no old sample is reused) ----
{
  const all = calPresets['rake5-open-2.5bb-3bet-all'];
  const { flopSet } = require('../lib/flops');
  const SETS = { 'rake5-open-2.5bb-flopset2': ['flopset2-a', 'flopset2-a39'], 'rake5-open-2.5bb-flopset2-holdout': ['flopset2-b', 'flopset2-b39'] };
  const keys = new Set(['6max-e27f07e6d613', '6max-2aff7447f57e']);
  for (const [name, [calSet, set]] of Object.entries(SETS)) {
    const p = calPresets[name];
    check(`${name}: exists`, !!p);
    if (!p) continue;
    const { calSet: c, ...plain } = p.spot;
    const { calSet: c0, ...plain0 } = all.spot;
    check(`${name}: calSet ${calSet}, spot otherwise equal to rake5-open-2.5bb-3bet-all`, c === calSet && JSON.stringify(plain) === JSON.stringify(plain0));
    const key = T6.spotKey(T6.normalizeParams(p.spot));
    check(`${name}: its own spot key`, !keys.has(key) && /^6max-[0-9a-f]{12}$/.test(key), key);
    keys.add(key);
    check(`${name}: estimator, iterations and the 30 groups as rake5-open-2.5bb-3bet-all`, p.estimator === all.estimator && p.iterations === all.iterations && p.group === all.group);
    let s = null; try { s = flopSet(p.flopSet); } catch (e) { /* reported below */ }
    check(`${name}: flop set ${set} exists with 39 boards (the workflow's flops choice 39)`, p.flopSet === set && s && s.boards.length === 39 && /"39"/.test(wf));
    check(`${name}: no floor in the preset (the workflow input sets it)`, p.floor === undefined);
  }
}

// ---- excludeGroups: only the flopset2 linear presets use it ----
for (const [name, p] of Object.entries(calPresets)) {
  if (p.excludeGroups === undefined) continue;
  check(`${name}: excludeGroups only on the flopset2 linear presets`, /^rake5-open-2\.5bb-flopset2-lin(-holdout|2|2-k093)?$/.test(name));
}

// ---- floor guard v2 (tiny threshold): lin2 is lin with only the guard changed; queue-test is a separate data set ----
{
  const G = require('../lib/realization-guard');
  const p = calPresets['rake5-open-2.5bb-flopset2-lin2'], b = calPresets['rake5-open-2.5bb-flopset2-lin'];
  check('rake5-open-2.5bb-flopset2-lin2: exists', !!p && !!b);
  if (p && b) {
    const { floorGuard, title, ...rest } = p, { floorGuard: fb, title: tb, ...restB } = b;
    check('rake5-open-2.5bb-flopset2-lin2: every field but the title and the guard equal to rake5-open-2.5bb-flopset2-lin (same spot key, groups, excludes)', JSON.stringify(rest) === JSON.stringify(restB));
    let spec = null; try { spec = G.guardSpec(floorGuard); } catch (e) { /* reported below */ }
    check('rake5-open-2.5bb-flopset2-lin2: floor guard v2, k 0.87, tiny 0.05 given in the preset', !!spec && spec.version === 2 && spec.k === 0.87 && spec.tiny === 0.05 && floorGuard.tiny === 0.05, JSON.stringify(spec));
  }
  // lin2-k093: lin2 with guard k 0.93 only (results/flopset2/guard-strata), same spot key so the stored samples are reused
  const k = calPresets['rake5-open-2.5bb-flopset2-lin2-k093'];
  check('rake5-open-2.5bb-flopset2-lin2-k093: exists', !!k && !!p);
  if (k && p) {
    const { floorGuard, title, ...rest } = k, { floorGuard: fp, title: tp, ...restP } = p;
    check('rake5-open-2.5bb-flopset2-lin2-k093: every field but the title and the guard equal to rake5-open-2.5bb-flopset2-lin2', JSON.stringify(rest) === JSON.stringify(restP));
    let spec = null; try { spec = G.guardSpec(floorGuard); } catch (e) { /* reported below */ }
    check('rake5-open-2.5bb-flopset2-lin2-k093: floor guard v2, k 0.93, tiny 0.05', !!spec && spec.version === 2 && spec.k === 0.93 && spec.tiny === 0.05, JSON.stringify(spec));
    check('rake5-open-2.5bb-flopset2-lin2-k093: the same spot key as rake5-open-2.5bb-flopset2-lin2', T6.spotKey(T6.normalizeParams(k.spot)) === T6.spotKey(T6.normalizeParams(p.spot)));
  }
  const q = calPresets['queue-test'];
  check('queue-test: exists, its own calSet queue-test, a key used by no other preset', !!q && q.spot.calSet === 'queue-test'
    && Object.entries(calPresets).every(([n, x]) => n === 'queue-test' || T6.spotKey(T6.normalizeParams(x.spot)) !== T6.spotKey(T6.normalizeParams(q.spot))), q ? T6.spotKey(T6.normalizeParams(q.spot)) : '');
}

// ---- the flopset2 pass from r04: linear payoff, floor guard and the four-bet pot groups, on the same spot keys ----
{
  const G = require('../lib/realization-guard');
  const PAIRS = { 'rake5-open-2.5bb-flopset2-lin': 'rake5-open-2.5bb-flopset2', 'rake5-open-2.5bb-flopset2-lin-holdout': 'rake5-open-2.5bb-flopset2-holdout' };
  for (const [name, baseName] of Object.entries(PAIRS)) {
    const p = calPresets[name], b = calPresets[baseName];
    check(`${name}: exists`, !!p && !!b);
    if (!p || !b) continue;
    const { payoff, ...plain } = p.spot;
    check(`${name}: payoff linear, spot otherwise equal to ${baseName}`, payoff === 'linear' && JSON.stringify(plain) === JSON.stringify(b.spot));
    const key = T6.spotKey(T6.normalizeParams(p.spot));
    check(`${name}: the same spot key as ${baseName} (samples measure the same R under either payoff)`, key === T6.spotKey(T6.normalizeParams(b.spot)), key);
    check(`${name}: normalizeParams keeps payoff linear`, T6.normalizeParams(p.spot).payoff === 'linear');
    check(`${name}: estimator, iterations and flop set as ${baseName}`, p.estimator === b.estimator && p.iterations === b.iterations && p.flopSet === b.flopSet);
    let spec = null; try { spec = G.guardSpec(p.floorGuard); } catch (e) { /* reported below */ }
    check(`${name}: floor guard discount k 0.87`, !!spec && spec.name === 'discount' && spec.k === 0.87);
    // From r05: the 10 four-bet groups with zero reach (cold four-bets and squeezes) are excluded, the 5 with reach stay.
    const groups = String(p.group).split(',');
    const four = [...new Set(T6.buildTree(T6.normalizeParams(p.spot)).nodes.filter((n) => n.group && n.group.startsWith('4BP')).map((n) => n.group))];
    const REACHED = ['4BP BB vs SB', '4BP BTN vs BB', '4BP CO vs BB', '4BP HJ vs BB', '4BP UTG vs BB'];
    const ZERO = ['4BP BTN vs CO', '4BP BTN vs HJ', '4BP BTN vs SB', '4BP BTN vs UTG', '4BP CO vs HJ', '4BP CO vs SB', '4BP CO vs UTG', '4BP HJ vs SB', '4BP HJ vs UTG', '4BP UTG vs SB'];
    const want = new Set([...String(b.group).split(','), ...REACHED]);
    check(`${name}: the tree has 15 four-bet groups, the 5 reached plus the 10 zero-reach ones`, four.length === 15 && [...REACHED, ...ZERO].every((g) => four.includes(g)));
    check(`${name}: the 30 groups of ${baseName} plus the 5 reached four-bet groups, each once (35)`, groups.length === 35 && new Set(groups).size === 35 && groups.every((g) => want.has(g)) && want.size === 35, `${groups.length} groups`);
    const ex = p.excludeGroups || [];
    check(`${name}: excludeGroups is exactly the 10 zero-reach four-bet groups`, Array.isArray(ex) && ex.length === 10 && new Set(ex).size === 10 && ZERO.every((g) => ex.includes(g)), JSON.stringify(ex));
    check(`${name}: no excluded group is planned`, !groups.some((g) => ex.includes(g)));
    check(`${name}: 35 groups x 39 flops = 1,365 jobs, 1,755 minus 10 x 39`, groups.length * 39 === 1365 && 1755 - 10 * 39 === 1365);
    check(`${name}: no floor in the preset (the workflow input sets it)`, p.floor === undefined);
  }
}

// ---- 4bp15: the k 0.93 preset with all fifteen four-bet pot groups measured (results/flopset2/4bp15/PLAN.md) ----
{
  const TP = require('../lib/term-pins');
  const SEED = require('../lib/start-seed');
  const name = 'rake5-open-2.5bb-flopset2-lin2-k093-4bp15', p = calPresets[name], k = calPresets['rake5-open-2.5bb-flopset2-lin2-k093'];
  check(`${name}: exists`, !!p && !!k);
  if (p && k) {
    const { title, excludeGroups, group, pinTerms, startSeed, ...rest } = p;
    const { title: tk, excludeGroups: ek, group: gk, pinTerms: pk, ...restK } = k;
    check(`${name}: estimator, iterations, flop set, guard and spot equal to the k093 preset`, JSON.stringify(rest) === JSON.stringify(restK));
    const key = T6.spotKey(T6.normalizeParams(p.spot));
    check(`${name}: the same spot key as the k093 preset (6max-ac48f5b1455a), so its rounds go on from r29`, key === T6.spotKey(T6.normalizeParams(k.spot)) && key === '6max-ac48f5b1455a', key);
    check(`${name}: no excludeGroups`, excludeGroups === undefined);
    const groups = String(group).split(','), four = [...new Set(T6.buildTree(T6.normalizeParams(p.spot)).nodes.filter((n) => n.group && n.group.startsWith('4BP')).map((n) => n.group))];
    const want = new Set([...String(gk).split(','), ...ek]);
    check(`${name}: the 35 groups of the k093 preset plus its 10 excluded ones, each once (45); every tree four-bet group is in`, groups.length === 45 && new Set(groups).size === 45 && groups.every((g) => want.has(g)) && four.every((g) => groups.includes(g)), `${groups.length} groups`);
    check(`${name}: 45 groups x 39 flops = 1,755 jobs`, groups.length * 39 === 1755);
    check(`${name}: start seed 4bp-role-v1 (lib/start-seed.js) for the ten groups the k093 rounds did not measure`, startSeed === '4bp-role-v1' && SEED.RULES.includes(startSeed));
    let pins = null; try { pins = TP.loadPins(pinTerms); } catch (e) { /* reported below */ }
    check(`${name}: pin file ${pinTerms} covers exactly the 45 groups, for this spot`, !!pins && pins.spotKey === key && Object.keys(pins.groups).length === 45 && groups.every((g) => pins.groups[g]));
    if (pins) {
      const old = TP.loadPins(pk);
      check(`${name}: the 35 old pins are unchanged`, Object.entries(old.groups).every(([g, t]) => pins.groups[g] === t));
      const nodes = T6.buildTree(T6.normalizeParams(p.spot)).nodes;
      const bad = ek.filter((g) => {
        const n = nodes.find((x) => x.terminal && x.id === pins.groups[g]);
        if (!n || n.group !== g) return true;
        const raises = n.history.filter((h) => /^(Raise|Allin)/.test(h.label));
        return raises.length !== 3 || raises[0].pos !== raises[2].pos; // main line: the opener makes the four-bet
      });
      check(`${name}: each of the ten new pins is a terminal of its group on the main line (opener four-bets, three-bettor calls)`, !bad.length, bad.join(', '));
    }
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
