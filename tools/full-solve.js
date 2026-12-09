'use strict';
// A preflop solve stops when maxSeconds is used up, before the iterations that were asked for. For a calibration
// that is a silent loss of quality, so the tools call this after every preflop solve (also a result from the cache).
const six = require('../engines/sixmax-preflop');
const { MAX_SECONDS } = require('../engines/sixmax-preflop/tree');

function assertFullSolve(sol, params, label = 'preflop solve') {
  const want = six.normalizeParams(params);
  const done = sol.stats.iterations;
  if (done < want.iterations) {
    throw new Error(`${label} stopped early: ${want.iterations} iterations requested, ${done} done`
      + ` (maxSeconds ${want.maxSeconds}${sol.stats.cached ? ', result came from the engine cache' : ''}).`
      + ` Raise maxSeconds in the spot (max ${MAX_SECONDS})` + (sol.stats.cached ? ' and delete the cached solve file' : '') + '.');
  }
  return sol;
}

module.exports = { assertFullSolve };
