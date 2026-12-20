'use strict';
// Run: node lib/term-pins.test.js   (exit code 1 on failure). Pinned terminals (lib/term-pins.js) and the checked-in pin file.
const fs = require('fs');
const os = require('os');
const path = require('path');
const TP = require('./term-pins');

let fails = 0;
function check(name, ok, info = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`);
  if (!ok) fails++;
}

const pins = { file: 'x.json', spotKey: 'k', groups: { 'A vs B': 't1', 'C vs D': 't3' } };
const picked = [
  { group: 'A vs B', terms: [{ key: 't2', group: 'A vs B', mass: 0.5 }, { key: 't1', group: 'A vs B', mass: 0.1 }] },
  { group: 'C vs D', terms: [{ key: 't3', group: 'C vs D', mass: 0.2 }] },
];
{
  const r = TP.pickPinned(picked, pins);
  check('pickPinned: takes the pinned terminal even when another one has more reach', r.errors.length === 0 && r.chosen.map((t) => t.key).join() === 't1,t3');
  const r2 = TP.pickPinned([{ group: 'A vs B', terms: [{ key: 't2', group: 'A vs B', mass: 1 }] }], pins);
  check('pickPinned: a pinned terminal missing from the solve is an error, no fallback', r2.chosen.length === 0 && /t1 is not a terminal/.test(r2.errors[0]));
  const r3 = TP.pickPinned([{ group: 'E vs F', terms: [{ key: 't9', group: 'E vs F', mass: 1 }] }], pins);
  check('pickPinned: a group without a pin is an error', r3.chosen.length === 0 && /no pinned terminal/.test(r3.errors[0]));
}
{
  const ok = { t1: { group: 'A vs B' }, t3: { group: 'C vs D' } };
  check('planAgainstPins: a plan with the pinned terminals passes', TP.planAgainstPins(ok, pins).length === 0);
  const swapped = { t2: { group: 'A vs B' }, t3: { group: 'C vs D' } };
  const a = TP.planAgainstPins(swapped, pins);
  check('planAgainstPins: a switched terminal raises an alarm naming both keys', a.length === 1 && /t2 differs from the pin t1/.test(a[0]), a.join('; '));
  check('planAgainstPins: a pinned group missing from the plan raises an alarm unless excluded',
    TP.planAgainstPins({ t1: { group: 'A vs B' } }, pins).length === 1 && TP.planAgainstPins({ t1: { group: 'A vs B' } }, pins, ['C vs D']).length === 0);
  check('planAgainstPins: an unpinned planned group and two terminals in one group are alarms',
    TP.planAgainstPins({ ...ok, t9: { group: 'E vs F' } }, pins).length === 1 && TP.planAgainstPins({ ...ok, t2: { group: 'A vs B' } }, pins).length === 1);
}
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pins-'));
  fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({ spotKey: 'k', groups: { g: '' } }));
  let threw = false; try { TP.loadPins('bad.json', dir); } catch (e) { threw = /no terminal key/.test(e.message); }
  check('loadPins: an empty terminal key is refused', threw);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---- the checked-in pin file of the flopset2 route ----
{
  const presets = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'tools', 'presets.json'), 'utf8'))['sixmax-calibration'];
  const six = require('../engines/sixmax-preflop');
  const T6 = require('../engines/sixmax-preflop/tree');
  const FAMILY = ['rake5-open-2.5bb-flopset2-lin', 'rake5-open-2.5bb-flopset2-lin2', 'rake5-open-2.5bb-flopset2-lin2-k093'];
  const file = 'pins/6max-ac48f5b1455a-flopset2.json';
  check('flopset2 linear presets name the pin file', FAMILY.every((n) => presets[n] && presets[n].pinTerms === file));
  const p = TP.loadPins(file);
  const preset = presets['rake5-open-2.5bb-flopset2-lin2-k093'];
  const P = six.normalizeParams(preset.spot);
  check('pin file: spot key of the presets', p.spotKey === six.spotKey(P), p.spotKey);
  const groups = preset.group.split(',').map((s) => s.trim());
  check('pin file: exactly the 35 planned groups', Object.keys(p.groups).length === 35 && groups.every((g) => p.groups[g]) && Object.keys(p.groups).every((g) => groups.includes(g)));
  const tree = T6.buildTree(P);
  const bad = Object.entries(p.groups).filter(([g, k]) => !tree.nodes.some((n) => n.id === k && n.group === g));
  check('pin file: every pinned key is a terminal of its group in the game tree', bad.length === 0, bad.map(([g, k]) => `${g}: ${k}`).join('; '));
  check('pin file: 4BP BB vs SB is the line r12 to r23 measured (SB 3 / BB 9 / SB 22.5 / BB call)', p.groups['4BP BB vs SB'] === 'F-F-F-F-R3-R9-R22.5-C');
}

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
