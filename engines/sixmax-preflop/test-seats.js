'use strict';
// Seat-count tests for the preflop engine. Run: node engines/sixmax-preflop/test-seats.js
// Six seats stay as they were (tree size, spot keys, cache file names); nine seats build and solve.
// The nine-seat solve is only 20 iterations on 2 threads (needs about 8 GB of memory): it checks the shape, not the values.
const path = require('path');
const os = require('os');
const fs = require('fs');
// A private samples folder (read when lib/realization loads), so the corrupt-table check below never touches real data.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'seats-test-'));
process.env.REALIZATION_SAMPLES_DIR = path.join(TMP, 'realization-samples');
const eng = require('./index');
const { buildTree, spotKey, seatNames, normalizeParams } = require('./tree');
const presets = require('../../tools/presets.json')['sixmax-calibration'];

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const throws = (f) => { try { f(); return null; } catch (e) { return e.message; } };

const SIX = ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'];
const NINE = ['UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'];
const SIX_KEYS = { 'rake5-open-2bb': '6max-599a8e5128d0', 'rake5-open-2.5bb': '6max-2aff7447f57e', 'rake5-open-3bb': '6max-5e3d3527a840' };

(async () => {
  const t0 = Date.now();

  // 1) Parameter and names.
  check('seats defaults to 6', normalizeParams({}).seats === 6 && normalizeParams({ seats: '6' }).seats === 6);
  check('seats 9 is accepted (also as text)', normalizeParams({ seats: 9 }).seats === 9 && normalizeParams({ seats: '9' }).seats === 9);
  const bad = [7, 8, 5, 2, 10, 'x'].map((v) => throws(() => normalizeParams({ seats: v })));
  check('other seat counts are rejected with a clear error', bad.every((m) => m && /seats must be 6 or 9/.test(m)), bad[0] || 'no error');
  check('seat names: six and nine', seatNames(6).join() === SIX.join() && seatNames(9).join() === NINE.join() && seatNames().join() === SIX.join());
  check('seat names are copies', (() => { seatNames(6).pop(); return seatNames(6).length === 6; })());

  check('seats is not a UI param (nine seats would crash a browser tab)', Array.isArray(eng.params) && eng.params.length > 0 && !eng.params.some((p) => p.name === 'seats'));

  // 2) Trees.
  const six = buildTree(normalizeParams({}));
  check('six-seat tree: 18,061 nodes', six.nodes.length === 18061, String(six.nodes.length));
  const nine = buildTree(normalizeParams({ seats: 9 }));
  check('nine-seat tree: 277,759 nodes', nine.nodes.length === 277759, String(nine.nodes.length));
  const root9 = nine.nodes[nine.root];
  check('nine-seat root: SB 0.5 and BB 1 posted, UTG to act, 9 stacks', root9.inv.length === 9 && root9.inv[7] === 0.5 && root9.inv[8] === 1 && root9.toAct === 0, JSON.stringify(root9.inv));
  const hu9 = nine.nodes.find((n) => n.group === 'SRP UTG+1 vs BB');
  check('nine-seat group names use the nine-seat names (IP first)', !!hu9 && /^SRP UTG\+1 vs BB \(UTG\+1 2\.5 \/ BB call\)$/.test(hu9.name), hu9 && hu9.name);

  // 3) Keys. Six-seat keys do not change; nine seats have their own prefix and hash.
  for (const [name, want] of Object.entries(SIX_KEYS)) {
    const got = spotKey(presets[name].spot);
    check(`six-seat spot key unchanged: ${name}`, got === want, `${got} (want ${want})`);
    check(`  ... also with seats 6 given: ${name}`, spotKey({ ...presets[name].spot, seats: 6 }) === want);
  }
  const k9 = spotKey({ ...presets['rake5-open-2.5bb'].spot, seats: 9 });
  check('nine-seat spot key has the 9max- prefix and differs from six', /^9max-[0-9a-f]{12}$/.test(k9) && k9 !== SIX_KEYS['rake5-open-2.5bb'], k9);
  check('nine-seat preset has seats 9 and its own key', presets['rake5-open-2.5bb-9max'].spot.seats === 9 && spotKey(presets['rake5-open-2.5bb-9max'].spot) === k9);
  check('nine-seat key still depends on the other params', spotKey({ seats: 9, open: 2 }) !== spotKey({ seats: 9, open: 3 }));
  const f6 = path.basename(eng.cacheFile({}, null)), f9 = path.basename(eng.cacheFile({ seats: 9 }, null));
  check('cache file: six seats same as without the parameter, nine seats different', f6 === path.basename(eng.cacheFile({ seats: 6 }, null)) && f9 !== f6);

  // 4) A very short nine-seat solve: rfi() lists the eight seats that can open.
  const sol = await eng.solve({ seats: 9, iterations: 20, realization: 'flat', rakePct: 5, rakeCapBb: 3 }, () => {}, { noCache: true, threads: 2 });
  const r = eng.rfi(sol);
  check('nine-seat rfi: eight opening seats with the right names', Object.keys(r).join() === NINE.slice(0, 8).join(), Object.keys(r).join());
  check('nine-seat rfi: values are percentages', Object.values(r).every((x) => x > 0 && x <= 100), JSON.stringify(r));
  const root = sol.getNode('root');
  check('nine-seat solve: nine players, UTG first, spot key and ev per seat', root.players.map((p) => p.pos).join() === NINE.join() && root.toAct === 'UTG'
    && sol.stats.spotKey === k9 && Object.keys(sol.stats.evBb).join() === NINE.join() && Object.keys(sol.stats.brGainBb).join() === NINE.join(), sol.stats.spotKey);
  check('nine-seat solve: 277,759 nodes in the stats', sol.stats.nodes === 277759, String(sol.stats.nodes));
  if (typeof sol.dispose === 'function') sol.dispose();

  // 5) Solve cache: nine seats never read or write it (the result is too large for one JSON string); six seats still do.
  const raw9 = { seats: 9, iterations: 11, realization: 'flat', rakePct: 5, rakeCapBb: 3 }, file9 = eng.cacheFile(raw9, null);
  if (fs.existsSync(file9)) fs.rmSync(file9);
  const sol9 = await eng.solve(raw9, () => {}, { threads: 2 });
  check('nine-seat solve without noCache returns normally and writes no cache file', !fs.existsSync(file9) && !sol9.stats.cached && Object.keys(eng.rfi(sol9)).length === 8, file9);
  if (typeof sol9.dispose === 'function') sol9.dispose();
  const raw6 = { iterations: 11, realization: 'flat' }, file6 = eng.cacheFile(raw6, null);
  if (fs.existsSync(file6)) fs.rmSync(file6);
  const sol6 = await eng.solve(raw6, () => {}, { threads: 2 });
  check('six-seat solve still writes its cache file under the old name', fs.existsSync(file6) && /sixmax-preflop-[0-9a-f]+\.json$/.test(file6) && !file6.includes('seats'), path.basename(file6));
  const again = await eng.solve(raw6, () => {}, { threads: 2 });
  check('six-seat solve reads that cache file the second time', again.stats.cached === true);
  fs.rmSync(file6, { force: true });

  // 6) A corrupt damped table fails a nine-seat calibrated solve too (no silent flat solve), before any solving starts.
  const badDir = path.join(process.env.REALIZATION_SAMPLES_DIR, eng.spotKey({ seats: 9 }), 'damped');
  fs.mkdirSync(badDir, { recursive: true });
  fs.writeFileSync(path.join(badDir, 'r99.json'), '{ not json');
  let badErr = null;
  try { await eng.solve({ seats: 9, iterations: 10 }, () => {}, { noCache: true, threads: 2 }); } catch (e) { badErr = e; }
  check('corrupt newest damped table makes a nine-seat calibrated solve throw', !!badErr && /damped table/.test(badErr.message), badErr && badErr.message.slice(0, 80));
  fs.rmSync(TMP, { recursive: true, force: true });

  console.log(fails ? `\n${fails} FAILED` : `\nOK (0 failures) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
