'use strict';
// calSet (a separate calibration data set of the same game): spot keys, tree and cache key, six and nine seats. No solve.
// Run: node engines/sixmax-preflop/test-calset.js   (exit code 1 on failure)
const T = require('./tree');
const six = require('./index');

let failed = 0;
function check(name, ok, info = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`);
  if (!ok) failed++;
}
const throws = (f, re) => { try { f(); return false; } catch (e) { return re.test(e.message); } };

// Keys that samples and published tables live under (tools/presets.test.js). The calSet keys of the six-seat spots are the
// ones branch threebet-cal uses (6max-e27f07e6d613 is the published three-bet data set of 2.5bb).
const RAKE = { stack: 100, rakePct: 5, rakeCapBb: 3 };
const PUBLISHED = [
  [{ ...RAKE, open: 2, sbOpen: 2.5 }, '6max-599a8e5128d0', '6max-3d257f66a2cd'],
  [{ ...RAKE, open: 2.5, sbOpen: 3 }, '6max-2aff7447f57e', '6max-e27f07e6d613'],
  [{ ...RAKE, open: 3, sbOpen: 3.5 }, '6max-5e3d3527a840', '6max-40b5972996dc'],
  [{ ...RAKE, open: 2.5, sbOpen: 3, seats: 9 }, '9max-3b2085064396', null],
];
for (const [spot, key, setKey] of PUBLISHED) {
  check(`published key ${key} unchanged`, T.spotKey(spot) === key, T.spotKey(spot));
  check(`published key ${key} unchanged with calSet empty, null or undefined`, ['', null, undefined].every((v) => T.spotKey({ ...spot, calSet: v }) === key));
  const withSet = T.spotKey({ ...spot, calSet: 'threebet-v1' });
  check(`calSet threebet-v1 gives another key than ${key}, same seat prefix`, withSet !== key && withSet.slice(0, 5) === key.slice(0, 5) && /^\dmax-[0-9a-f]{12}$/.test(withSet), withSet);
  if (setKey) check(`calSet threebet-v1 of ${key} is ${setKey}, as on branch threebet-cal`, withSet === setKey, withSet);
}
const NINE = { ...RAKE, open: 2.5, sbOpen: 3, seats: 9 };
check('two calSet names give two keys', T.spotKey({ ...RAKE, calSet: 'a' }) !== T.spotKey({ ...RAKE, calSet: 'b' }) && T.spotKey({ ...NINE, calSet: 'a' }) !== T.spotKey({ ...NINE, calSet: 'b' }));
check('the same calSet at six and nine seats gives two keys', T.spotKey({ ...NINE, calSet: 'threebet-v1' }) !== T.spotKey({ ...NINE, seats: 6, calSet: 'threebet-v1' }));
check('no calSet: normalizeParams has no calSet key (cache key unchanged)', !('calSet' in T.normalizeParams(RAKE)) && !('calSet' in T.normalizeParams({ ...NINE, calSet: '' })));
check('calSet kept by normalizeParams', T.normalizeParams({ ...NINE, calSet: 'threebet-v1' }).calSet === 'threebet-v1');
for (const bad of ['Threebet', 'a b', '-x', 'x'.repeat(33), 7, true, {}]) {
  check(`malformed calSet ${JSON.stringify(bad)} throws`, throws(() => T.normalizeParams({ ...NINE, calSet: bad }), /calSet must be/));
}

// The same game: identical tree (ids, actions, pots, groups, terminal types), six and nine seats.
const shape = (P) => T.buildTree(P).nodes.map((n) => [n.id, n.pot, n.potNet, n.group || '', n.terminal ? n.terminal.type : '', n.actions.map((a) => a.code).join('|')].join(';')).join('\n');
for (const base of [{ ...RAKE, open: 2.5, sbOpen: 3 }, NINE]) {
  const P0 = T.normalizeParams(base), P1 = T.normalizeParams({ ...base, calSet: 'threebet-v1' });
  check(`calSet does not change the tree (${P0.seats} seats)`, shape(P0) === shape(P1), `${T.buildTree(P0).nodes.length} nodes`);
}

// Solve cache file: unchanged without calSet, its own file with one.
check('cache file without calSet equals the one without the field', six.cacheFile({ ...RAKE }) === six.cacheFile({ ...RAKE, calSet: '' }) && six.cacheFile(NINE) === six.cacheFile({ ...NINE, calSet: null }));
check('cache file differs with calSet', six.cacheFile({ ...RAKE }) !== six.cacheFile({ ...RAKE, calSet: 'threebet-v1' }));

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
