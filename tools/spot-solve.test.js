'use strict';
// Tests for tools/spot-solve.js. Run: node tools/spot-solve.test.js
// Small flop solves with tiny ranges (seconds). The tests that read the S1 extract and the calibration samples run only
// when ../results exists next to this worktree (C:\Projects\sandbox\preflop-trial); they say SKIP otherwise.
const fs = require('fs');
const os = require('os');
const path = require('path');
const postflop = require('../engines/postflop');
const RZ = require('../lib/realization');
const S = require('./spot-solve');

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const message = (f) => { try { f(); return null; } catch (e) { return e.message; } };
const amessage = async (f) => { try { await f(); return null; } catch (e) { return e.message; } };

const RESULTS = path.join(__dirname, '..', '..', 'results');
const EXTRACT = path.join(RESULTS, 'spot-ranges', 'raw', 'extract-10000it.json');
const SAMPLES = path.join(RESULTS, 'final2', 'data', 'realization-samples', '6max-2aff7447f57e');

function inlineList(settings = {}) {
  return {
    schema: 'spot-list-v1',
    matchupNames: { T: 'btn-vs-bb' },
    rangeSets: { tiny: { kind: 'inline', matchups: { T: { oop: 'BB', ip: 'BTN', pot: 5.5, stack: 97.5, ranges: { BB: { '87s': 1, KTo: 0.4, '33': 1, A5s: 0.6 }, BTN: { AKs: 1, QQ: 1, T9s: 1, AJo: 0.5 } } } } } },
    solveSettings: { targetExploitability: 3, iterations: 400, maxSeconds: 120, threads: 2, rakePct: 5, rakeCapBb: 3, ...settings },
    trees: { default: { oopFlopBets: 'none' }, 'rich-flop': { oopFlopBets: 'none', flopBets: '25,33,50,75' }, 'rich-river': { riverBets: '33,75,125' } },
    runs: { main: { rangeSet: 'tiny', tree: 'default' }, 'sens-b': { rangeSet: 'tiny', tree: 'rich-<street>' } },
    spots: [
      { id: 'mid-pair', variation: 'base', matchup: 'T', hero: 'BB', hand: '8h7h', board: 'Ks8d3c', line: ['x', 'b33'], node: 't/Ks8d3c/x-b33' },
      { id: 'mid-pair', variation: 'king', matchup: 'T', hero: 'BB', hand: 'KhTd', board: 'Ks8d3c', line: ['x', 'b33'], node: 't/Ks8d3c/x-b33' },
      { id: 'raiser', variation: 'base', matchup: 'T', hero: 'BTN', hand: 'AhKh', board: 'Ks8d3c', line: ['x'], node: 't/Ks8d3c/x', runs: ['main'] },
      { id: 'river', variation: 'base', matchup: 'T', hero: 'BB', hand: '8h7h', board: 'Ks8d3c', line: ['x', 'b33', 'c', '5h', 'x', 'x', '2c', 'x', 'b75'], node: 't/Ks8d3c5h2c/x', runs: ['main'] },
    ],
  };
}

(async () => {
  // ---- the weight hand-off (S2 review A3)
  const h = S.handoffRange({ AKs: 0.99996, '72o': 0.0004999, '87s': 0.0005, QJs: 0.123449, KK: 0.25 });
  check('hand-off drops weights under 0.0005 and keeps 0.0005', !('72o' in h) && h['87s'] === 0.0005, JSON.stringify(h));
  check('hand-off rounds to 4 decimals', h.AKs === 1 && h.QJs === 0.1234);
  check('hand-off keeps class weights (no x4, x6 or x12)', h.KK === 0.25);
  check('a weight above 1 is refused', /not in 0\.\.1/.test(message(() => S.handoffRange({ AA: 1.5 })) || ''));
  const cfg = postflop.solverConfig(postflop.normalizeParams({ board: 'Ks8d3c', ranges: { BB: { '87s': 0.25 }, BTN: { KK: 1 } }, oop: 'BB', ip: 'BTN' }), 'full');
  check('every combo of a class gets the class weight', cfg.ranges[0].length === 4 && cfg.ranges[0].every((x) => x[2] === 0.25), JSON.stringify(cfg.ranges[0]));

  // ---- ranges from the S1 extract and from the round-9 samples
  if (fs.existsSync(EXTRACT)) {
    const ex = JSON.parse(fs.readFileSync(EXTRACT, 'utf8'));
    const t = ex.terminals.find((x) => x.key === 'F-F-F-R2.5-F-C');
    const m = S.loadMatchup({ kind: 's1-extract', file: EXTRACT }, 'F-F-F-R2.5-F-C');
    const expect = Object.fromEntries(Object.entries(t.ranges.BB).filter(([, w]) => w >= 5e-4).map(([k, w]) => [k, Math.round(w * 10000) / 10000]));
    check('extract ranges equal the getNode hand-off of the full weights', JSON.stringify(m.ranges.BB) === JSON.stringify(expect) && m.pot === 5.5 && m.stack === 97.5 && m.oop === 'BB' && m.ip === 'BTN', `${Object.keys(expect).length} BB classes`);
    check('a wrong extract hash is refused', /sha256/.test((await amessage(async () => S.loadMatchup({ kind: 's1-extract', file: EXTRACT, sha256: 'x' }, 'F-F-F-R2.5-F-C'))) || ''));
  } else console.log('SKIP  extract tests: ' + EXTRACT + ' not found');
  if (fs.existsSync(SAMPLES)) {
    const m = S.loadMatchup({ kind: 'samples', dir: SAMPLES, stack: 97.5, rangesHash: { 'F-F-F-R2.5-F-C': 'afbe5b792fbb' } }, 'F-F-F-R2.5-F-C');
    check('round-9 sample ranges pass the hand-off unchanged (same rangesHash)', m.rangesHash === 'afbe5b792fbb' && RZ.rangesHash(m.ranges) === 'afbe5b792fbb', m.rangesHash);
    check('an unknown sample hash is refused', /no sample/.test(message(() => S.loadMatchup({ kind: 'samples', dir: SAMPLES, stack: 97.5, rangesHash: { 'F-F-F-R2.5-F-C': 'nope' } }, 'F-F-F-R2.5-F-C')) || ''));
  } else console.log('SKIP  sample tests: ' + SAMPLES + ' not found');

  // ---- spot list checks and grouping
  const list = inlineList();
  const solves = S.planSolves(list);
  check('spots on one flop share a solve per run, rich-<street> picks the decision street',
    solves.length === 2 && solves.some((s) => s.tree === 'rich-flop' && s.spots.length === 2) && solves.find((s) => s.tree === 'default').spots.length === 4, solves.map((s) => `${s.id}:${s.spots.length}`).join(' '));
  const dup = inlineList(); dup.spots[0].hand = 'Ks7h';
  check('a card shared by hand and board is refused', /repeats/.test(message(() => S.planSolves(dup)) || ''));
  const four = inlineList(); four.spots[0].board = 'Ks8d3c5h';
  check('a board of more than three cards is refused', /must be the flop/.test(message(() => S.planSolves(four)) || ''));

  // ---- one small solve end to end (the BB has no flop bet in this tree, so it reaches the facing-bet node with its full weight)
  const git = S.gitInfo(), engine = S.engineInfo();
  const main = solves.find((s) => s.tree === 'default');
  const r = await S.runSolve(list, main, { git, engine, minFreeGB: 0 });
  const byVar = (id, v) => r.spots.find((s) => s.id === id && s.variation === v);
  const mp = byVar('mid-pair', 'base');
  check('solve reaches its target and says so', r.accuracy.reachedPctPot <= r.accuracy.targetPctPot, `${r.accuracy.reachedPctPot}% in ${r.accuracy.iterations} it`);
  check('facing-bet node: BB to act with fold, call and raise', mp.status === 'ok' && mp.toAct === 'BB' && mp.actions.map((a) => a.type).join(',').startsWith('fold,call,raise'), mp.actions.map((a) => a.label).join(', '));
  check('hero frequencies sum to 1 and have one value per action', Math.abs(mp.hero.freqSum - 1) < 1e-3 && mp.hero.evBb.length === mp.actions.length && mp.hero.combo === '8h7h');
  check('whole-range frequencies sum to 1', Math.abs(mp.range.freq.reduce((a, b) => a + b, 0) - 1) < 2e-3, mp.range.freq.join(' '));
  check('the bet faced is a third of the pot', mp.steps[1].label === 'Bet 1.82' && mp.potBb === 7.32, `${mp.steps[1].label}, pot ${mp.potBb}`);
  const king = byVar('mid-pair', 'king');
  check('a hero hand under weight 0.5 at the node is refused', king.status === 'refused' && /under 0.5/.test(king.reason) && !king.hero, king.reason);
  const rv = byVar('river', 'base');
  check('a river node is reached through two deals', rv.toAct === 'BB' && rv.street === 'river' && rv.board.join('') === 'Ks8d3c5h2c', `${rv.engineNodeId} ${rv.status} ${rv.reason || ''}`);
  const pv = r.provenance;
  check('provenance: fork commit, tool hash, engine rev, ranges hash, tree, rake', /^[0-9a-f]{40}$/.test(pv.fork.commit) && /^[0-9a-f]{64}$/.test(pv.tool.sha256AtStart) && pv.engine.postflopSolverRev === '9d1509fe5077d019825f833eed04b16d342dfda1'
    && pv.ranges.rangesHash && /^[0-9a-f]{64}$/.test(pv.ranges.rangesSha256) && pv.tree.flopBets === '33,75' && pv.rake.pct === 5 && pv.rake.capBb === 3);
  check('time and memory recorded', r.run.wallMs > 0 && Number.isFinite(r.run.peakRssMB), `${r.run.wallMs} ms, peak ${r.run.peakRssMB} MB`);

  // ---- failures that must be loud
  const short = inlineList({ targetExploitability: 0.0001, iterations: 3 });
  const msg = await amessage(() => S.runSolve(short, S.planSolves(short).find((s) => s.tree === 'default'), { git, engine, minFreeGB: 0 }));
  check('a solve that stops short of its target throws, with what it reached', !!msg && /the target is 0.0001%/.test(msg) && /after 3 iterations/.test(msg), msg || 'no error');
  const mem = await amessage(() => S.runSolve(list, main, { git, engine, minFreeGB: os.totalmem() / 2 ** 30 + 1 }));
  check('a solve does not start under the free memory floor', !!mem && /GB free/.test(mem), mem || 'no error');
  const fake = { toAct: 'BTN', id: 'r.0', pot: 5.5, actions: [{ label: 'Check', type: 'check', amount: 0 }, { label: 'Bet 1.82', type: 'bet', amount: 1.82 }, { label: 'Bet 4.12', type: 'bet', amount: 4.12 }] };
  check('bet tokens pick the nearest size and refuse a size not in the tree', S.pickAction(fake, 'b75').label === 'Bet 4.12' && /no bet near 50/.test(message(() => S.pickAction(fake, 'b50')) || ''));
  check('a failed solve is a ledger row marked failed', /,failed,/.test(S.ledgerRow({ solveId: 'x', status: 'failed', error: 'stopped "short"' })));

  console.log(fails ? `\n${fails} FAILED` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
