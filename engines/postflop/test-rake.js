'use strict';
// Rake tests for the postflop engine. Run: node engines/postflop/test-rake.js
// postflop-solver takes min(pot * rate, cap) from the final pot at a showdown or a fold (a cap of 0 means no rake in
// the library; this engine turns "no cap" into a cap that is never reached). rootEv is each hand's share of the pot, so the
// average values of the two players add up to the pot minus the rake.
const E = require('./index');

let failed = 0;
function check(name, ok, info = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`);
  if (!ok) failed++;
}
const near = (a, b, tol = 0.01) => Math.abs(a - b) <= tol;

// River, nobody can bet (bets and raises none): the hand always ends at a showdown with the starting pot.
const river = (pot, rake) => E.solveStats({
  board: 'KsTh7d4c2s', pot, stack: 50, oop: 'BB', ip: 'SB', ranges: { BB: { JJ: 1, QQ: 1 }, SB: { KK: 1, '98': 0.5 } },
  riverBets: 'none', riverRaises: 'none', allinSpr: 0, iterations: 50, targetExploitability: 0.01, threads: 2, ...rake,
});

(async () => {
  const n = E.normalizeParams({});
  check('defaults: no rake', n.rakePct === 0 && n.rakeCapBb === 0 && E.solverConfig(n, 'stats').rakeRate === 0 && E.solverConfig(n, 'stats').rakeCap === 0);
  const c = E.solverConfig(E.normalizeParams({ rakePct: 5, rakeCapBb: 3 }), 'stats');
  check('config: rate 0.05, cap 300 chips', near(c.rakeRate, 0.05, 1e-12) && c.rakeCap === 300);
  check('params list has the rake settings', ['rakePct', 'rakeCapBb'].every((k) => E.params.some((p) => p.name === k)));

  const sum = (st) => st.evOop + st.evIp;
  const s0 = await river(10, {});
  check('no rake: the two averages add up to the pot', near(sum(s0), 10), `${sum(s0)}`);
  const s0b = await river(10, { rakePct: 0, rakeCapBb: 3 });
  check('rake 0 = no rake (rootEv identical)', JSON.stringify(s0b.rootEv) === JSON.stringify(s0.rootEv));
  const s1 = await river(10, { rakePct: 5, rakeCapBb: 3 });
  check('5% of a 10bb pot = 0.5bb taken', near(sum(s1), 9.5), `${sum(s1)}`);
  const s2 = await river(100, { rakePct: 5, rakeCapBb: 3 });
  check('5% of a 100bb pot is capped at 3bb', near(sum(s2), 97), `${sum(s2)}`);
  const s3 = await river(100, { rakePct: 5 });
  check('cap 0 = no cap: 5% of 100bb = 5bb', near(sum(s3), 95), `${sum(s3)}`);
  const s4 = await river(10, { rakePct: 5, rakeCapBb: 0.25 });
  check('cap below the percentage: 0.25bb', near(sum(s4), 9.75), `${sum(s4)}`);
  const eq = Object.entries(s1.rootEv.ip).filter(([h]) => s1.rootEq.ip[h] > 0.05).map(([h, v]) => v / (10 * s1.rootEq.ip[h]));
  check('a hand wins its equity share of the pot minus rake (never above 0.95 of pot * equity)', eq.every((x) => x <= 0.951 + 1e-6), `max ${Math.max(...eq).toFixed(4)}`);
  console.log(failed ? 'FAILED' : 'OK');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
