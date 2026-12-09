'use strict';
// Tests for tools/full-solve.js. Run: node tools/full-solve.test.js
// A six-seat solve (2 threads, no cache) that gets 5 s for 20000 iterations cannot finish: the helper must throw.
const six = require('../engines/sixmax-preflop');
const { assertFullSolve } = require('./full-solve');

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const message = (f) => { try { f(); return null; } catch (e) { return e.message; } };

(async () => {
  const cut = { iterations: 20000, maxSeconds: 5, realization: 'flat' };
  const sol = await six.solve(cut, () => {}, { noCache: true, threads: 2 });
  check('the tiny maxSeconds really cut the solve short', sol.stats.iterations < 20000, `${sol.stats.iterations} iterations`);
  const msg = message(() => assertFullSolve(sol, cut));
  check('a truncated solve makes the helper throw', !!msg && /20000 iterations requested/.test(msg) && msg.includes(`${sol.stats.iterations} done`) && /Raise maxSeconds/.test(msg), msg || 'no error');

  const cached = { stats: { iterations: 200, cached: true } };
  const cmsg = message(() => assertFullSolve(cached, { seats: 9, iterations: 1000, maxSeconds: 1800 }));
  check('a truncated result from the cache is caught and says so', !!cmsg && /1000 iterations requested, 200 done/.test(cmsg) && /engine cache/.test(cmsg), cmsg || 'no error');

  const full = { stats: { iterations: 1000 } };
  check('a complete solve passes and is returned', message(() => assertFullSolve(full, { iterations: 1000 })) === null && assertFullSolve(full, { iterations: 1000 }) === full);

  console.log(fails ? `\n${fails} FAILED` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
