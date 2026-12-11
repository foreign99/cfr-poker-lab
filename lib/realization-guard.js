'use strict';
// Floor guard for lib/realization.js poolR (option o.floorGuard; default: none, tables as before).
//
// A class outside a seat's range is still measured in each flop solve at the floor weight (floorRanges), so it never keeps a
// stale value. At that weight the opponent's strategy does not react to it, and its EV comes out higher than when it is played
// at full weight. Measured (results/r04-prep/guard-eval.json): in-range R / floor R = 0.87 by least squares in bb, on 79 classes
// that changed sides between flopset2 r02 and r03 (39 boards) and 41 classes added in the payoff-response widen solves
// (4 boards); SRP 0.870 and 3BP 0.870 separately.
// 'discount' multiplies every EV a sample contributes at the floor weight (a class outside that sample's range) by k, before the
// shrink and the smoothing. Classes in range are not touched. Four-bet pots get the same k (not measured there).
const NAMES = ['discount'];
const DEFAULTS = { version: 1, k: 0.87 };

// null = no guard. 'discount' or { name: 'discount', k } gives the full spec that tables and damped files record.
function guardSpec(o) {
  if (o === undefined || o === null || o === false || o === 'none') return null;
  const given = typeof o === 'string' ? { name: o } : o;
  if (!given || !NAMES.includes(given.name)) throw new Error(`unknown floor guard ${JSON.stringify(o)}; use "discount" or leave it out`);
  const spec = { ...DEFAULTS, ...given };
  if (!(spec.k > 0 && spec.k <= 1)) throw new Error('floor guard k must be above 0 and at most 1');
  return { name: spec.name, version: spec.version, k: spec.k };
}
const describe = (spec) => (spec ? `${spec.name} v${spec.version} (k ${spec.k})` : 'none');
// Factor for one EV of a sample: k when the class was carried only at the sample's floor weight, else 1.
const factor = (spec, own) => (spec && !(own > 0) ? spec.k : 1);

module.exports = { NAMES, DEFAULTS, guardSpec, describe, factor };
