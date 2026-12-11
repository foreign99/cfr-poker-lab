'use strict';
// payoff option (tree.js normalizeParams, core.js buildMatrices): the default share is unchanged, and the linear payoff pays exactly
// the flop EV a sample measured when the sample's flop equity equals the engine's preflop equity against the same range.
// Run: node engines/sixmax-preflop/test-payoff.js   (exit code 1 on failure). No full solve.
const fs = require('fs');
const os = require('os');
const path = require('path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'payoff-test-'));
process.env.REALIZATION_SAMPLES_DIR = path.join(TMP, 'samples');
const T = require('./tree');
const six = require('./index');
const { Core, Ref, buildMatrices, H } = require('./core');
const RZ = require('../../lib/realization');
const { COMBOS, className, comboName, loadEquity } = require('../../lib/equity');

let failed = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) failed++; }
const throws = (f, re) => { try { f(); return false; } catch (e) { return re.test(e.message); } };
const sameBytes = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.byteLength), Buffer.from(b.buffer, b.byteOffset, b.byteLength)) === 0;

// ---- params ----
const SPOT = { stack: 100, open: 2.5, sbOpen: 3, rakePct: 5, rakeCapBb: 3, calSet: 'flopset2-a' };
check('default payoff: normalizeParams has no payoff key', !('payoff' in T.normalizeParams(SPOT)));
check('payoff share, empty or null: no payoff key either', ['share', '', null, undefined].every((v) => !('payoff' in T.normalizeParams({ ...SPOT, payoff: v }))));
check('payoff linear kept', T.normalizeParams({ ...SPOT, payoff: 'linear' }).payoff === 'linear');
check('unknown payoff throws', throws(() => T.normalizeParams({ ...SPOT, payoff: 'scaled' }), /payoff must be/));
check('spot key the same with payoff linear (samples measure the same R)', T.spotKey({ ...SPOT, payoff: 'linear' }) === T.spotKey(SPOT) && T.spotKey(SPOT) === '6max-ac48f5b1455a', T.spotKey(SPOT));
check('solve cache file: unchanged for share, its own for linear', six.cacheFile(SPOT) === six.cacheFile({ ...SPOT, payoff: 'share' }) && six.cacheFile(SPOT) !== six.cacheFile({ ...SPOT, payoff: 'linear' }));
const PS = T.normalizeParams(SPOT), PL = T.normalizeParams({ ...SPOT, payoff: 'linear' });
check('stats payoff: nothing added for a share solve on a share table', JSON.stringify(six.payoffInfo(PS, {})) === '{}' && JSON.stringify(six.payoffInfo(PS, null)) === '{}');
check('stats payoff: a linear solve on a share table is flagged', JSON.stringify(six.payoffInfo(PL, {})) === '{"payoff":"linear","tablePayoff":"share","payoffMismatch":true}');
check('stats payoff: a share solve on a linear table is flagged', six.payoffInfo(PS, { payoff: 'linear' }).payoffMismatch === true);
check('stats payoff: linear on linear is not', six.payoffInfo(PL, { payoff: 'linear' }).payoffMismatch === false);

(async () => {
  const { E, W } = await loadEquity();
  // A group with arbitrary R in [0.3, 1.6], the same for both seats' tables.
  const rIp = Array.from({ length: H }, (_, c) => 0.3 + ((c * 37) % 130) / 100), rOop = Array.from({ length: H }, (_, c) => 0.3 + ((c * 53) % 120) / 100);
  const groups = [{ group: 'SRP UTG vs BB', ip: rIp, oop: rOop }];

  // ---- matrices ----
  const d = buildMatrices(E, W, 1, 0.88, groups), s = buildMatrices(E, W, 1, 0.88, groups, 'share'), l = buildMatrices(E, W, 1, 0.88, groups, 'linear');
  check('share matrices: default and explicit share byte-identical', sameBytes(d.WnT, s.WnT) && d.WS.every((m, k) => sameBytes(m, s.WS[k])));
  check('linear: showdown and flat-R matrices (WS 0 to 2) equal the share ones', [0, 1, 2].every((k) => sameBytes(l.WS[k], d.WS[k])));
  let worst = 0;
  for (let h = 0; h < H; h++) for (let j = 0; j < H; j++) {
    const wn = l.WnT[j * H + h], e = E[h * H + j];
    worst = Math.max(worst, Math.abs(l.WS[3][j * H + h] - wn * e * rIp[h]), Math.abs(l.WS[4][j * H + h] - wn * e * rOop[h]));
  }
  check('linear: group matrices hold wn x E x R of the hero class', worst < 1e-15, `max diff ${worst}`);
  check('buildMatrices: unknown payoff throws', throws(() => buildMatrices(E, W, 1, 0.88, groups, 'remoop'), /payoff must be/));

  // ---- linear pays the measured EV ----
  // Terminal SRP UTG vs BB (UTG opens 2.5, BB calls), rake 5% capped at 3bb. Samples made the way calibrate-sixmax.js makes them, with
  // every combo's flop equity set to the engine's preflop equity of its class against UTG's range: then R = EV / (potNet x eq) and the
  // linear terminal pays potNet x R x E - invested = EV - invested exactly, for every class of the BB.
  const P = T.normalizeParams({ ...SPOT, payoff: 'linear' });
  const tree = T.buildTree(P);
  const node = tree.nodes.find((n) => n.id === 'R2.5-F-F-F-F-C');
  check('terminal R2.5-F-F-F-F-C is SRP UTG vs BB', node && node.group === 'SRP UTG vs BB' && node.terminal.type === 'flop');
  const UTG = 0, BB = 5;
  const utgRange = new Float64Array(H), bbRange = {};
  for (let c = 0; c < H; c++) { utgRange[c] = c % 3 === 0 ? 1 : c % 3 === 1 ? 0.4 : 0; bbRange[className(c)] = 1; }
  const eBar = new Float64Array(H); // the engine's preflop equity of BB class h against the UTG range (card removal by W)
  for (let h = 0; h < H; h++) { let a = 0, b = 0; for (let j = 0; j < H; j++) { const x = W[h * H + j] * utgRange[j]; a += x * E[h * H + j]; b += x; } eBar[h] = a / b; }
  const BOARDS = ['Kd7s2c', '9h8h3d', 'AsQs4s'];
  const evOf = (c, i) => 0.4 + 6 * eBar[c] * (0.7 + 0.1 * i + 0.002 * (c % 50)); // some EV per class and board, R in range [0.2, 3]
  const utgR = Object.fromEntries(Array.from({ length: H }, (_, c) => [className(c), utgRange[c]]).filter(([, w]) => w > 0));
  const dir = path.join(TMP, 'lin');
  BOARDS.forEach((board, i) => {
    const ev = { BB: {}, UTG: {} }, eq = { BB: {}, UTG: {} };
    for (let c = 0; c < H; c++) {
      const [x, y] = COMBOS[c][0], name = comboName(x, y);
      ev.BB[name] = evOf(c, i); eq.BB[name] = eBar[c];
      if (utgRange[c] > 0) { ev.UTG[name] = 2; eq.UTG[name] = 0.5; }
    }
    const smp = RZ.makeSample({ terminalKey: node.id, board, pot: node.pot, ranges: { BB: bbRange, UTG: utgR }, stats: { rootEv: { oop: ev.BB, ip: ev.UTG }, rootEq: { oop: eq.BB, ip: eq.UTG }, iterations: 10, exploitabilityPctPot: 0.5 },
      oop: 'BB', ip: 'UTG', group: node.group, rakePct: 5, rakeCapBb: 3, flopWeight: 1, payoff: 'linear', createdAt: '2026-12-11T00:00:00Z' });
    RZ.saveSample('k', smp, { dir });
  });
  const smp0 = RZ.readSample('k', node.id, BOARDS[0], { dir });
  check('sample potNet equals the engine terminal potNet (pot minus the same rake)', Math.abs(smp0.potNet - node.potNet) < 1e-9 && smp0.payoff === 'linear', `${smp0.potNet} vs ${node.potNet}`);
  const tab = RZ.buildGroupTable('k', { dir, mixK: 0, payoff: 'linear' }).groups[node.group];
  const calib = [{ group: node.group, ip: tab[tab.ip], oop: tab[tab.oop] }];
  let maxErr = 0, maxShare = 0;
  for (const payoff of ['linear', 'share']) {
    const mats = buildMatrices(E, W, P.rIp, P.rOop, calib, payoff);
    const core = new Core(tree, P, mats);
    node.kIp = 3; node.kOop = 4;
    const reach = Array.from({ length: 6 }, () => new Ref(new Float64Array(H).fill(1)));
    reach[UTG] = new Ref(Float64Array.from(utgRange));
    const out = core.level(0);
    core.terminal(node, reach, new Float64Array(H).fill(1), out);
    for (let c = 0; c < H; c++) {
      const measured = BOARDS.reduce((t, _, i) => t + evOf(c, i), 0) / BOARDS.length;
      const paid = out.V[BB][c] / out.M[BB][c] + node.inv[BB];
      if (payoff === 'linear') maxErr = Math.max(maxErr, Math.abs(paid - measured)); else maxShare = Math.max(maxShare, Math.abs(paid - measured));
    }
  }
  // R is stored to 4 decimals, so the payment can differ from the EV by potNet x E x 0.00005 (under 0.0003 bb here).
  check('linear: the BB terminal pays the measured flop EV of every class (R stored to 4 decimals)', maxErr < 3e-4, `max |paid - measured| ${maxErr.toFixed(6)} bb`);
  check('share: the same table does not (control)', maxShare > 0.1, `max |paid - measured| ${maxShare.toFixed(3)} bb`);

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? `\n${failed} FAILED` : '\nall passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
