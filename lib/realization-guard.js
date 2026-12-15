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
//
// Version 1 (no tiny field): only own weight exactly 0 counts as floor. Version 2 (the spec has tiny): an EV whose own range
// weight is under tiny is discounted too. The flopset2 guard test (results/flopset2/guard-test/RESULTS.md) found classes at
// 0 < own < 0.05 as inflated as floor-only classes (direct re-solves 0.868 over 5 classes, crossings 0.836). tiny has no default:
// it must be given (preset field floorGuard.tiny or calibrate-sixmax.js --guardTiny), so a v1 spec and every table built with
// it stay exactly as before.
const NAMES = ['discount'];
const DEFAULTS = { version: 1, k: 0.87 };

// null = no guard. 'discount' or { name: 'discount', k, tiny? } gives the full spec that tables and damped files record.
function guardSpec(o) {
  if (o === undefined || o === null || o === false || o === 'none') return null;
  const given = typeof o === 'string' ? { name: o } : o;
  if (!given || !NAMES.includes(given.name)) throw new Error(`unknown floor guard ${JSON.stringify(o)}; use "discount" or leave it out`);
  const spec = { ...DEFAULTS, ...given };
  if (!(spec.k > 0 && spec.k <= 1)) throw new Error('floor guard k must be above 0 and at most 1');
  if (spec.tiny === undefined || spec.tiny === null) {
    if (spec.version !== 1) throw new Error(`floor guard version ${spec.version} needs a tiny threshold`);
    return { name: spec.name, version: 1, k: spec.k };
  }
  if (!(typeof spec.tiny === 'number' && spec.tiny > 0 && spec.tiny < 1)) throw new Error('floor guard tiny must be a number above 0 and below 1');
  if (given.version !== undefined && given.version !== 2) throw new Error(`floor guard with tiny is version 2, got version ${given.version}`);
  return { name: spec.name, version: 2, k: spec.k, tiny: spec.tiny };
}
const describe = (spec) => (spec ? `${spec.name} v${spec.version} (k ${spec.k}${spec.tiny !== undefined ? `, own weight under ${spec.tiny} counts as floor` : ''})` : 'none');
// Factor for one EV of a sample: k when the class was carried only at the sample's floor weight (v1), or at an own weight under
// tiny (v2), else 1.
const factor = (spec, own) => {
  if (!spec) return 1;
  if (spec.tiny !== undefined) return own < spec.tiny ? spec.k : 1;
  return !(own > 0) ? spec.k : 1;
};

module.exports = { NAMES, DEFAULTS, guardSpec, describe, factor };
