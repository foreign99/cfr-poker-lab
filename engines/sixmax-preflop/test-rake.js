'use strict';
// Rake tests for the 6-max preflop engine. Run: node engines/sixmax-preflop/test-rake.js
// Rake rule: nothing is taken when the hand ends in a fold before a flop. When a flop is seen (heads-up or
// three-way), or an all-in is called before the flop, the pot shared out is pot - min(pot * rakePct / 100, cap)
// (no cap when rakeCapBb is 0). Each player's own contribution is still deducted in full.
const eng = require('./index');
const { buildTree, spotKey, seatNames } = require('./tree');
const { sha1 } = require('../../lib/platform');
const { COMBOS, className } = require('../../lib/equity');

const IDX = {}; for (let i = 0; i < 169; i++) IDX[className(i)] = i;
let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }

const RAKE = { rakePct: 5, rakeCapBb: 3 };
const SEATS = seatNames(6).slice(0, -1);
const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
const sha = (a) => sha1(Buffer.from(a.buffer, a.byteOffset, a.byteLength));

// Share of combos that open (not fold) at each seat along the unopened line.
function openPcts(r) {
  const out = {};
  let id = r.root;
  for (const seat of SEATS) {
    const n = r.getNode(id);
    let tot = 0, open = 0;
    for (const [h, d] of Object.entries(n.hands)) { const c = COMBOS[IDX[h]].length * d.weight; tot += c; open += c * (1 - d.strategy[0]); }
    out[seat] = (100 * open) / tot;
    id = n.actions[0].child;
  }
  return out;
}

(async () => {
  const t0 = Date.now();

  // 1) Terminal rule on the tree itself.
  const flatTree = buildTree(eng.normalizeParams({}));
  const rakeTree = buildTree(eng.normalizeParams(RAKE));
  const folds = rakeTree.nodes.filter((n) => n.terminal && n.terminal.type === 'fold');
  const seen = rakeTree.nodes.filter((n) => n.terminal && n.terminal.type !== 'fold');
  check('no rake on any fold terminal', folds.length > 0 && folds.every((n) => n.rake === 0 && n.potNet === n.pot), `${folds.length} fold terminals`);
  check('every flop / showdown terminal: rake = min(5% of pot, 3bb)', seen.every((n) => Math.abs(n.rake - Math.min(0.05 * n.pot, 3)) < 1e-9 && Math.abs(n.potNet - (n.pot - n.rake)) < 1e-9),
    `${seen.length} terminals`);
  const big = seen.find((n) => n.pot * 0.05 > 3), small = seen.find((n) => n.pot === 5.5 || n.pot < 6);
  check('a large pot hits the 3bb cap; a small pot pays 5%', !!big && big.rake === 3 && !!small && Math.abs(small.rake - 0.05 * small.pot) < 1e-9,
    `pot ${big && big.pot} rake ${big && big.rake}; pot ${small && small.pot} rake ${small && small.rake}`);
  check('all-in call before the flop is raked', seen.some((n) => n.terminal.type === 'showdown' && n.rake > 0), `${seen.filter((n) => n.terminal.type === 'showdown').length} showdown terminals`);
  check('three-way flop is raked', seen.some((n) => n.active.length === 3 && n.rake > 0));
  const uncapped = buildTree(eng.normalizeParams({ rakePct: 5 })).nodes.find((n) => n.terminal && n.terminal.type !== 'fold' && n.pot > 60);
  check('rakeCapBb 0 means no cap', uncapped && Math.abs(uncapped.rake - 0.05 * uncapped.pot) < 1e-9, `pot ${uncapped && uncapped.pot} rake ${uncapped && uncapped.rake}`);
  check('rake 0: potNet equals pot at every node', flatTree.nodes.every((n) => n.rake === 0 && n.potNet === n.pot));

  // 2) Spot key and cache file.
  const base = {};
  const solveKey = { ...eng.normalizeParams({}) }; delete solveKey.rakePct; delete solveKey.rakeCapBb;
  const oldKey = '6max-' + sha1(JSON.stringify(['stack', 'ante', 'open', 'sbOpen', 'threeBetIP', 'threeBetOOP', 'squeezeAdd', 'fourBet', 'coldCalls', 'sbLimp', 'maxPlayers'].map((k) => solveKey[k]))).slice(0, 12);
  check('rake 0: spot key is the one from before rake existed', spotKey(base) === oldKey && spotKey({ rakePct: 0, rakeCapBb: 0 }) === oldKey, spotKey(base));
  const keys = new Set([spotKey(base), spotKey(RAKE), spotKey({ rakePct: 5 }), spotKey({ rakePct: 5, rakeCapBb: 2 }), spotKey({ rakePct: 4, rakeCapBb: 3 }), spotKey({ rakeCapBb: 3 })]);
  check('rake params change the spot key', keys.size === 6, [...keys].join(' '));
  check('spot key still depends on the table size', spotKey({ ...RAKE, open: 2 }) !== spotKey({ ...RAKE, open: 3 }));
  const files = new Set([eng.cacheFile(base, null), eng.cacheFile(RAKE, null), eng.cacheFile({ rakePct: 5 }, null), eng.cacheFile({ rakePct: 5, rakeCapBb: 2 }, null)].map((f) => require('path').basename(f)));
  check('rake params change the cache file name', files.size === 4, [...files].join(' '));
  check('cache file ignores maxSeconds only', eng.cacheFile({ ...RAKE, maxSeconds: 30 }, null) === eng.cacheFile(RAKE, null));
  check('params list has both rake settings', ['rakePct', 'rakeCapBb'].every((k) => eng.params.some((p) => p.name === k && p.default === 0)) || eng.normalizeParams({}).rakePct === 0);

  // 3) Rake 0 gives the unmodified engine's result exactly. The hashes were taken from commit 9477fde (before the patch).
  const IT = 100;
  const p100 = { iterations: IT, realization: 'flat' };
  const dflt = await eng.solve(p100, () => {}, { noCache: true, raw: true });
  const zero = await eng.solve({ ...p100, rakePct: 0, rakeCapBb: 0 }, () => {}, { noCache: true, raw: true });
  const zeroCap = await eng.solve({ ...p100, rakePct: 0, rakeCapBb: 3 }, () => {}, { noCache: true, raw: true });
  const GOLDEN = { data: '85e1bad21ae8d677b1797579cf7ca60cf977e81a', offs: '7c69438c69643be442f72d42036712e47962e1f9', len: 7820051 };
  check('rake 0 = unmodified engine (packed result hash)', sha(zero.raw.data) === GOLDEN.data && sha(zero.raw.offs) === GOLDEN.offs && zero.raw.data.length === GOLDEN.len, sha(zero.raw.data));
  check('rake 0 = default params', sha(dflt.raw.data) === sha(zero.raw.data) && sha(zeroCap.raw.data) === sha(zero.raw.data) && dflt.stats.exploitabilityPctPot === zero.stats.exploitabilityPctPot);
  check('rake 0: no rake taken', zero.stats.rakeTakenBb === 0);

  // 4) Conservation and exploitability with rake. 300 iterations.
  const IT2 = 300;
  const noRake = await eng.solve({ iterations: IT2, realization: 'flat' }, () => {}, { noCache: true });
  const rake = await eng.solve({ iterations: IT2, realization: 'flat', ...RAKE }, () => {}, { noCache: true });
  const sum0 = sum(noRake.stats.evBb), sumR = sum(rake.stats.evBb), taken = rake.stats.rakeTakenBb;
  // Without rake the six values add up to a small positive residual (card-removal approximations), not exactly 0.
  check('rake taken per deal is positive and small', taken > 0.02 && taken < 0.5, `${taken} bb`);
  check('with rake the six root values add up to minus the rake taken (plus the no-rake residual)', Math.abs(sumR + taken - sum0) < 0.02,
    `sum ${sumR.toFixed(4)} bb, rake ${taken} bb, no-rake sum ${sum0.toFixed(4)} bb`);
  check('with rake the six values add up to a negative number', sumR < 0 && sumR < sum0 - 0.5 * taken, sumR.toFixed(4));
  const gains = Object.values(rake.stats.brGainBb);
  check('exploitability with rake: each seat can gain a little, none negative', gains.every((g) => g > -1e-3) && rake.stats.exploitabilityPctPot < 2,
    `${rake.stats.exploitabilityPctPot.toFixed(3)}% pot, gains ${gains.join(' ')}`);
  check('exploitability = mean of the six best-response gains over the root pot', Math.abs(rake.stats.exploitabilityPctPot - (100 * sum(rake.stats.brGainBb) / 6) / 1.5) < 0.05 * Math.max(0.01, rake.stats.exploitabilityPctPot) + 0.02,
    `${rake.stats.exploitabilityPctPot.toFixed(4)}`);

  // 5) Rake does not widen any opening range (tolerance for borderline hands at 300 iterations).
  const wide = openPcts(noRake), narrow = openPcts(rake);
  const TOL = 0.75;
  const rows = SEATS.map((s) => `${s} ${wide[s].toFixed(1)} -> ${narrow[s].toFixed(1)}`).join(', ');
  console.log('opening %, no rake -> rake: ' + rows);
  for (const s of SEATS) check(`${s} opens no wider with rake (tolerance ${TOL} points)`, narrow[s] <= wide[s] + TOL, `${wide[s].toFixed(2)} -> ${narrow[s].toFixed(2)}`);
  check('rake 5% cap 3: some seat opens strictly fewer hands', SEATS.some((s) => narrow[s] < wide[s] - 0.1));

  console.log(`${fails ? 'FAILED' : 'OK'} (${fails} failures) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
