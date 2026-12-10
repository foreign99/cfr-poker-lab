'use strict';
// Tests for tools/library.js and tools/ogto.js. Run: node tools/library.test.js
// Small flop solves with tiny ranges (seconds): pack, verify, resume, refusals, tampering, merge.
const fs = require('fs');
const os = require('os');
const path = require('path');
const RZ = require('../lib/realization');
const L = require('./library');
const OG = require('./ogto');

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const quiet = async (f) => { const log = console.log, err = console.error; console.log = () => {}; console.error = () => {}; try { return await f(); } finally { console.log = log; console.error = err; } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'library-test-'));
const ranges = { BB: { '87s': 1, KTo: 0.4, '33': 1, A5s: 0.6 }, BTN: { AKs: 1, QQ: 1, T9s: 1, AJo: 0.5 } };
const rangesFile = path.join(tmp, 'ranges.json');
fs.writeFileSync(rangesFile, JSON.stringify({ schema: 'library-ranges-v1', source: { file: 'inline', sha256: null }, matchups: {
  t: { terminalKey: 'T', oop: 'BB', ip: 'BTN', pot: 5.5, stack: 97.5, rangesHash: RZ.rangesHash(ranges), rangesSha256: 'test', ranges } } }));
function writeSpec(name, over = {}) {
  const spec = {
    schema: 'library-spec-v1', version: 'test-1', ranges: { file: 'ranges.json', sha256: OG.sha256(fs.readFileSync(rangesFile)) },
    matchups: ['t'], flops: ['Ks8d3c'], tree: { flopBets: '33,75', flopRaises: '2.5x', turnBets: '66', turnRaises: 'allin', riverBets: '75', riverRaises: '2.5x', raiseCap: 2 },
    solve: { targetExploitability: 3, iterations: 300, maxSeconds: 120, threads: 2, rakePct: 5, rakeCapBb: 3, maxMemoryMB: 4000 },
    export: { steps: 100, pruneBelow: 0, turnLineMinReach: 0.01, driftReach: 0.1, maxDriftReachedPct: 2 }, ...over,
  };
  const f = path.join(tmp, name + '.json');
  fs.writeFileSync(f, JSON.stringify(spec));
  return f;
}

(async () => {
  // ---- chunk codec
  const rows = OG.decodeChunk; // existence
  check('decodeChunk exported', typeof rows === 'function');
  check('flopName sorts high to low', L.flopName('3cKs8d') === 'Ks8d3c');
  check('flopName refuses a repeated card', (() => { try { L.flopName('KsKs3c'); return false; } catch { return true; } })());
  check('keptIndex maps a dropped bet to the nearest kept amount (check at 0 is nearer than 413)',
    JSON.stringify(L.keptIndex([{ type: 'check', chips: 0 }, { type: 'bet', chips: 182 }, { type: 'bet', chips: 413 }], [{ kind: 'Check', amount: 0 }, { kind: 'Bet', amount: 413 }]))
    === JSON.stringify([{ k: 0, kept: true }, { k: 0, kept: false }, { k: 1, kept: true }]));

  // ---- solve, pack, verify
  const spec = writeSpec('spec');
  const out = path.join(tmp, 'out');
  const code = await quiet(() => L.main(['solve', '--spec', spec, '--out', out, '--allowDirty']));
  check('solve exits 0', code === 0, `code ${code}`);
  const meta = JSON.parse(fs.readFileSync(path.join(out, 'meta', 't__Ks8d3c.json'), 'utf8'));
  const spot = fs.readFileSync(path.join(out, meta.files.spot)), turns = fs.readFileSync(path.join(out, meta.files.turns));
  const header = OG.readSpotHeader(spot);
  const flop = OG.decodeChunk(OG.readFlopChunk(spot, header));
  check('flop chunk is OGTO version 2 in 1% steps', flop.version === 2 && flop.steps === 100 && OG.checkChunk(flop));
  check('pot and stack are in hundredths of a bb', flop.startingPot === 550 && flop.effectiveStack === 9750, `${flop.startingPot} ${flop.effectiveStack}`);
  check('header carries provenance', header.engine.forkCommit && header.engine.binarySha256 && header.ranges.rangesHash && header.tree.raiseCap === 2 && header.solve.reachedPctPot <= 3);
  check('no absolute path in the header or meta', !/[A-Za-z]:\\|\/home\/|\/Users\//.test(JSON.stringify(header) + fs.readFileSync(path.join(out, 'meta', 't__Ks8d3c.json'), 'utf8')));
  const root = flop.nodes[0];
  check('root: BB acts with check and bets (no pruning in this spec)', root.player === 0 && root.actions.some((a) => a.kind === 'Check') && root.actions.some((a) => a.kind === 'Bet'));
  // raise cap 2 on the flop: bet, raise, re-raise exists somewhere; no third raise
  const depth = (c, i, n) => { const x = c.nodes[i]; if (x.type !== 'decision') return n; return Math.max(n, ...x.actions.map((a) => depth(c, a.child, n + (a.kind === 'Raise' || a.kind === 'AllIn' ? 1 : 0)))); };
  check('flop raises stop at two (raiseCap 2)', depth(flop, 0, 0) === 2, `max raises ${depth(flop, 0, 0)}`);
  const line = header.turns[0];
  const e = line.cards[0];
  const viaRange = OG.decodeChunk(OG.readTurnChunk(header, turns.subarray(e[1], e[1] + e[2]), line.line, e[0], true));
  check('a turn chunk read from its byte range decodes', viaRange.street === 'turn' && viaRange.board.length === 4 && OG.checkChunk(viaRange));
  const v = L.verifyDir(out, L.readSpec(spec));
  check('verify passes', v.ok.length === 1 && v.bad.length === 0, JSON.stringify(v.bad));
  check('live check covered turn chunks', meta.checked.turnChunks >= 1 && meta.checked.nodes > 5, JSON.stringify(meta.checked));

  // ---- resume: a second run skips the finished flop
  const before = fs.statSync(path.join(out, meta.files.spot)).mtimeMs;
  await quiet(() => L.main(['solve', '--spec', spec, '--out', out, '--allowDirty']));
  check('a finished flop is skipped', fs.statSync(path.join(out, meta.files.spot)).mtimeMs === before);

  // ---- tampering is found
  const bad = path.join(tmp, 'bad');
  fs.cpSync(out, bad, { recursive: true });
  const tb = fs.readFileSync(path.join(bad, meta.files.turns));
  tb[Math.floor(tb.length / 2)] ^= 0xff;
  fs.writeFileSync(path.join(bad, meta.files.turns), tb);
  check('verify finds a changed byte', L.verifyDir(bad, null).bad.length === 1);
  // a changed stored strategy with matching hashes: rebuild the pack with one strategy value moved
  const bad2 = path.join(tmp, 'bad2');
  fs.cpSync(out, bad2, { recursive: true });
  const raw = OG.readFlopChunk(spot, header);
  const dec = OG.decodeChunk(raw);
  const n0 = dec.nodes[0], h = n0.weights.findIndex((w) => w > 100);
  const off = 18 + 2 + 2 * dec.oopCombos.length + 2 + 2 * dec.ipCombos.length + 52 + 208 + 2 + 8 + 1 + 9 * n0.actions.length;
  const raw2 = Buffer.from(raw);
  const i = off + h * n0.actions.length;
  const j = raw2[i] >= 10 ? i : i + 1;
  raw2[j] -= 10; raw2[j === i ? i + 1 : i] += 10; // row still sums to 100, so only the sample check sees it
  const turnList = header.turns.flatMap((l) => l.cards.map((c) => ({ line: l.line, card: c[0], data: OG.readTurnChunk(header, turns, l.line, c[0], false) })));
  const { turns: _t, packVersion: _p, turnsBytes: _b, turnsSha256: _s, flop: _f, ...rest } = header;
  const pk = OG.writePack(rest, { flop: raw2, turns: turnList });
  fs.writeFileSync(path.join(bad2, meta.files.spot), pk.spot);
  const m2 = { ...meta, sha256: { spot: OG.sha256(pk.spot), turns: OG.sha256(pk.turns) } };
  fs.writeFileSync(path.join(bad2, 'meta', 't__Ks8d3c.json'), JSON.stringify(m2));
  const v2 = L.verifyDir(bad2, null);
  check('verify finds a moved strategy value against the sample', v2.bad.length === 1 && /stored|weight/.test(v2.bad[0].error), JSON.stringify(v2.bad));

  // ---- accuracy refusal: nothing is published
  const hard = writeSpec('hard', { version: 'test-2', solve: { targetExploitability: 0.001, iterations: 3, maxSeconds: 60, threads: 2, rakePct: 5, rakeCapBb: 3, maxMemoryMB: 4000 } });
  const out2 = path.join(tmp, 'out2');
  const c2 = await quiet(() => L.main(['solve', '--spec', hard, '--out', out2, '--allowDirty']));
  check('a flop that misses the target is refused', c2 === 1 && !fs.existsSync(path.join(out2, 'files')) && /accuracy/.test(fs.readFileSync(path.join(out2, 'failed', 't__Ks8d3c.json'), 'utf8')));

  // ---- merge: joins shards, writes the manifest, reports the failed job
  const merged = path.join(tmp, 'merged');
  const spec3 = writeSpec('spec3', { holdoutFlops: [] });
  const c3 = await quiet(() => L.main(['merge', '--spec', spec3, '--out', merged, out]));
  const man = JSON.parse(fs.readFileSync(path.join(merged, 'manifest.json'), 'utf8'));
  check('merge writes a manifest with sizes and provenance', c3 === 0 && man.totals.done === 1 && man.totals.files === 2 && man.entries[0].forkCommit && man.entries[0].reachedPctPot <= 3, JSON.stringify(man.totals));
  const c4 = await quiet(() => L.main(['merge', '--spec', hard, '--out', path.join(tmp, 'merged2'), out2]));
  check('merge fails when a job failed', c4 === 1);

  // ---- plan
  const lines = [];
  const log = console.log; console.log = (s) => lines.push(s);
  try { L.main(['plan', '--spec', spec, '--shards', '20', '--have', out]); } finally { console.log = log; }
  const plan = JSON.parse(lines[0]);
  check('plan finds nothing missing after the solve', plan.count === 0 && plan.missing === 0);
  const pf = path.join(tmp, 'plan.json');
  await quiet(() => L.main(['plan', '--spec', spec, '--shards', '20', '--write', pf]));
  check('plan file lists the missing job ids', JSON.stringify(JSON.parse(fs.readFileSync(pf, 'utf8')).missingIds) === '["t__Ks8d3c"]');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(fails ? `${fails} FAILED` : 'all passed');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
