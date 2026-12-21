'use strict';
// Tests for the library v2 additions: v2 specs (a tree per pot type, batches, pilot), run modes, the memory refusal,
// the pilot report and batch gate, the run summary, and the range hand-off (tools/library-handoff.js).
// Run: node tools/library-v2.test.js (small flop solves, under a minute)
const fs = require('fs');
const os = require('os');
const path = require('path');
const RZ = require('../lib/realization');
const { className } = require('../lib/equity');
const L = require('./library');
const OG = require('./ogto');
const HO = require('./library-handoff');

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const throws = (f, re) => { try { f(); return false; } catch (e) { return re ? re.test(e.message) : true; } };
const quiet = async (f) => { const log = console.log, err = console.error; console.log = () => {}; console.error = () => {}; try { return await f(); } finally { console.log = log; console.error = err; } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'library-v2-test-'));
const srpR = { BB: { '87s': 1, KTo: 0.4, '33': 1, A5s: 0.6 }, BTN: { AKs: 1, QQ: 1, T9s: 1, AJo: 0.5 } };
const tbpR = { BB: { AKs: 1, QQ: 1, A5s: 0.5 }, BTN: { JJ: 1, AQs: 1, KQs: 0.7 } };
const rangesFile = path.join(tmp, 'ranges.json');
fs.writeFileSync(rangesFile, JSON.stringify({ schema: 'library-ranges-v1', inReview: true, source: { file: 'inline', sha256: null, table: { id: 'damped-r99-test' } }, matchups: {
  s: { terminalKey: 'S', potType: 'SRP', opener: 'BTN', oop: 'BB', ip: 'BTN', pot: 5.5, stack: 97.5, rangesHash: RZ.rangesHash(srpR), rangesSha256: 'test-s', ranges: srpR },
  t: { terminalKey: 'T', potType: '3BP', opener: 'BTN', oop: 'BB', ip: 'BTN', pot: 20.5, stack: 90, rangesHash: RZ.rangesHash(tbpR), rangesSha256: 'test-t', ranges: tbpR } } }));
const SRP_TREE = { flopBets: '33,75', flopRaises: '2.5x', turnBets: '66', turnRaises: 'allin', riverBets: '75', riverRaises: '2.5x', raiseCap: 2 };
const TBP_TREE = { flopBets: '25', flopRaises: 'allin', turnBets: '66', turnRaises: 'allin', riverBets: 'allin', riverRaises: 'allin', raiseCap: 1, allinSpr: 1.5 };
function writeSpec(name, over = {}) {
  const spec = {
    schema: 'library-spec-v2', version: 'test-v2', ranges: { file: 'ranges.json', sha256: OG.sha256(fs.readFileSync(rangesFile)) },
    matchups: ['s', 't'], flops: ['Ks8d3c', '7c6d2h'], trees: { SRP: SRP_TREE, '3BP': TBP_TREE },
    batches: [{ name: 'batch-1', matchups: ['t'] }, { name: 'batch-2', matchups: ['s'] }], pilot: { flops: ['Ks8d3c'] },
    solve: { targetExploitability: 3, iterations: 300, maxSeconds: 120, threads: 2, rakePct: 5, rakeCapBb: 3, maxMemoryMB: 4000, maxPeakRssMB: 4000 },
    export: { steps: 100, pruneBelow: 0, turnLineMinReach: 0.01, driftReach: 0.1, maxDriftReachedPct: 2 }, ...over,
  };
  const f = path.join(tmp, name + '.json');
  fs.writeFileSync(f, JSON.stringify(spec));
  return f;
}

function fakeExport() {
  // two seats open (UTG raises AA always, KK half), BB calls 3/4 of 76s vs UTG; UTG vs BB three-bet terminal from rows
  const row = (m) => Array.from({ length: 169 }, (_, h) => m[className(h)] || 0);
  const opening = { UTG: { actions: [{ type: 'fold' }, { type: 'raise' }], hands: { AA: [1, 0, 1], KK: [1, 0.5, 0.5], '72o': [1, 1, 0] } } };
  const charts = {
    'facing-open:BB-vs-UTG': { id: 'R2.5-F-F-F-F', pot: 4, toCall: 1.5, inv: [2.5, 0, 0, 0, 0.5, 1], actions: [{ type: 'fold' }, { type: 'call' }, { type: 'raise' }], hands: { '76s': [1, 0.25, 0.75, 0], AA: [1, 0, 0, 1] } },
    'facing-3bet:UTG-vs-BB': { callTerminal: { id: 'R2.5-F-F-F-F-R10-C', group: '3BP UTG vs BB', measuredGroup: true, ip: 'UTG', pot: 20.5, inv: [10, 0, 0, 0, 0.5, 10], mass: 0.002, ranges: { UTG: row({ KK: 0.25 }), BB: row({ AA: 1 }) } } },
  };
  return { meta: { schema: 'export-4bet-extract-1', dampedTable: { version: 'damped-r99-abc', fileSha256: 'f', round: 99 }, solve: { strategyHashSha256: 'h', iterationsDone: 3000 } }, opening, charts };
}

(async () => {
  // ---- spec v2
  const spec = writeSpec('spec');
  const S = L.readSpec(spec);
  check('v2 spec reads; tree by pot type', L.treeOf(S, '3BP').flopBets === '25' && L.treeOf(S, 'SRP').flopBets === '33,75');
  check('v2 spec refuses a pot type with no tree', throws(() => L.treeOf(S, '4BP'), /no tree/));
  check('v2 spec refuses a match-up in two batches', throws(() => L.readSpec(writeSpec('b2', { batches: [{ name: 'batch-1', matchups: ['s', 't'] }, { name: 'batch-2', matchups: ['s'] }] })), /two batches/));
  check('v2 spec refuses a match-up in no batch', throws(() => L.readSpec(writeSpec('b3', { batches: [{ name: 'batch-1', matchups: ['s'] }] })), /in no batch/));
  check('v2 spec refuses a pilot flop outside the library', throws(() => L.readSpec(writeSpec('b4', { pilot: { flops: ['AsKsQs'] } })), /pilot flop/));
  check('v2 spec refuses an unknown pot type', throws(() => L.readSpec(writeSpec('b5', { trees: { SRP: SRP_TREE, '5BP': TBP_TREE } })), /pot type/));
  check('modes: all, pilot, batch', L.jobs(S).length === 4 && L.jobs(S, 'pilot').map((j) => j.id).join() === 's__Ks8d3c,t__Ks8d3c' && L.jobs(S, 'batch-1').map((j) => j.id).join() === 't__Ks8d3c,t__7c6d2h');
  check('unknown batch is refused', throws(() => L.jobs(S, 'batch-9'), /no batch/));
  const v1 = { schema: 'library-spec-v1', tree: SRP_TREE, solve: { a: 1 }, export: { b: 2 } };
  const rr = { matchups: { s: { rangesSha256: 'x' } } };
  check('v1 inputs hash unchanged (tree of the spec)', L.inputsHash(v1, rr, { flop: 'Ks8d3c', matchup: 's' }) === OG.sha256(L.canonicalJson({ flop: 'Ks8d3c', matchup: 's', rangesSha256: 'x', tree: SRP_TREE, solve: { a: 1 }, export: { b: 2 } })));

  // ---- pilot solve with two trees, verify, merge, pilot report, gate
  const out = path.join(tmp, 'pilot');
  const code = await quiet(() => L.main(['solve', '--spec', spec, '--out', out, '--mode', 'pilot', '--allowDirty']));
  check('pilot solve exits 0', code === 0, `code ${code}`);
  const hs = OG.readSpotHeader(fs.readFileSync(path.join(out, 'files', 's', 'Ks8d3c.spot')));
  const ht = OG.readSpotHeader(fs.readFileSync(path.join(out, 'files', 't', 'Ks8d3c.spot')));
  check('each pot type is solved with its own tree', hs.tree.flopBets === '33,75' && ht.tree.flopBets === '25' && ht.matchup.potType === '3BP' && ht.matchup.opener === 'BTN');
  check('header carries the In review mark and the table id', ht.ranges.inReview === true && ht.ranges.source.table.id === 'damped-r99-test');
  const tflop = OG.decodeChunk(OG.readFlopChunk(fs.readFileSync(path.join(out, 'files', 't', 'Ks8d3c.spot'))));
  check('three-bet pot root has the 25% bet only (plus check)', tflop.nodes[0].actions.filter((a) => a.kind === 'Bet').length === 1, JSON.stringify(tflop.nodes[0].actions.map((a) => a.kind + a.amount)));
  check('verify passes against the v2 spec', L.verifyDir(out, S).bad.length === 0);
  const merged = path.join(tmp, 'merged');
  const cm = await quiet(() => L.main(['merge', '--spec', spec, '--mode', 'pilot', '--out', merged, out]));
  const man = JSON.parse(fs.readFileSync(path.join(merged, 'manifest.json'), 'utf8'));
  check('pilot merge is complete and the manifest names trees and pot types', cm === 0 && man.trees['3BP'].flopBets === '25' && man.tree.flopBets === '33,75' && man.entries.every((e) => e.potType), JSON.stringify(man.totals.missing));
  const rep = L.pilotReport(S, merged, { shards: 20, budgetMin: 320 });
  check('pilot report passes and projects both batches', rep.pass && rep.batches.length === 2 && rep.batches[0].jobs === 2 && rep.batches[0].known, JSON.stringify(rep.checks.filter((c) => !c.pass)));
  check('gate: no report refuses a batch', /pilot first/.test(L.gate(S, 'batch-1', null)));
  check('gate: a passing report of this spec allows a batch', L.gate(S, 'batch-1', rep) === null);
  check('gate: a report of another spec refuses', /run the pilot again/.test(L.gate(S, 'batch-1', { ...rep, specSha256: 'x'.repeat(64) })));
  const refused = { ...rep, pass: false, batches: rep.batches.map((b) => (b.name === 'batch-1' ? { ...b, pass: false, why: ['peak memory 15000 MB'] } : b)) };
  check('gate: a batch whose own pilot jobs failed is refused', /pilot failed for batch-1: peak memory/.test(L.gate(S, 'batch-1', refused)));
  check('gate: another batch of the same report may still start', L.gate(S, 'batch-2', refused) === null);
  check('gate: a report without the batch refuses', /no batch/.test(L.gate(S, 'batch-1', { ...rep, batches: [] })));
  check('gate: the pilot itself is never refused', L.gate(S, 'pilot', null) === null);
  const tight = L.pilotReport(S, merged, { shards: 20, budgetMin: 0.001 });
  check('pilot report fails when a batch cannot fit the budget', !tight.pass && tight.checks.some((c) => /fits 20 runners/.test(c.name) && !c.pass));
  const partial = path.join(tmp, 'partial');
  fs.cpSync(merged, partial, { recursive: true });
  fs.rmSync(path.join(partial, 'meta', 't__Ks8d3c.json'));
  const part = L.pilotReport(S, partial, {});
  check('pilot report fails when a pilot job is missing', !part.pass);
  check('a missing pilot job refuses its own batch only', /missing/.test(L.gate(S, 'batch-1', part)) && L.gate(S, 'batch-2', part) === null, JSON.stringify(part.batches.map((b) => [b.name, b.pass, b.why])));
  const cPart = await quiet(() => L.main(['merge', '--spec', spec, '--mode', 'pilot', '--out', path.join(tmp, 'm2'), partial]));
  check('merge exits 2 when a job was not attempted', cPart === 2, `code ${cPart}`);
  fs.mkdirSync(path.join(partial, 'failed'), { recursive: true });
  fs.writeFileSync(path.join(partial, 'failed', 't__Ks8d3c.json'), JSON.stringify({ id: 't__Ks8d3c', error: 'accuracy: test' }));
  const cFail = await quiet(() => L.main(['merge', '--spec', spec, '--mode', 'pilot', '--out', path.join(tmp, 'm3'), partial]));
  const cAllow = await quiet(() => L.main(['merge', '--spec', spec, '--mode', 'pilot', '--out', path.join(tmp, 'm4'), '--allowFailedPct', '50', partial]));
  const m4 = JSON.parse(fs.readFileSync(path.join(tmp, 'm4', 'manifest.json'), 'utf8'));
  check('merge exits 1 on a refused solve, 0 when the share is allowed, and the manifest lists it', cFail === 1 && cAllow === 0 && m4.totals.failed.length === 1 && m4.entries.length === 1, `codes ${cFail} ${cAllow}`);
  const md = L.summary(out);
  check('summary counts the jobs', /\| 2 \| 0 \|/.test(md), md.split('\n')[2]);

  // ---- memory refusal
  const memSpec = writeSpec('mem', { version: 'test-v2-mem', solve: { targetExploitability: 3, iterations: 300, maxSeconds: 120, threads: 2, rakePct: 5, rakeCapBb: 3, maxMemoryMB: 4000, maxPeakRssMB: 1 } });
  const out3 = path.join(tmp, 'mem');
  const c3 = await quiet(() => L.main(['solve', '--spec', memSpec, '--out', out3, '--only', 't__Ks8d3c', '--allowDirty']));
  check('a solve over the peak memory limit is refused', c3 === 1 && !fs.existsSync(path.join(out3, 'files')) && /memory/.test(fs.readFileSync(path.join(out3, 'failed', 't__Ks8d3c.json'), 'utf8')));

  // ---- range hand-off
  check('catalogue: 15 single-raised, 15 three-bet, 5 four-bet pots', (() => { const c = HO.catalogue(); return c.length === 35 && c.filter((m) => m.type === 'SRP').length === 15 && c.filter((m) => m.type === '3BP').length === 15 && c.filter((m) => m.type === '4BP').length === 5; })());
  check('in position: big blind against the small blind, button against everyone', HO.oopOf('SB', 'BB') === 'SB' && HO.oopOf('BTN', 'BB') === 'BB' && HO.groupName('SRP', 'HJ', 'BTN') === 'SRP BTN vs HJ');
  const exFile = path.join(tmp, 'extract.json');
  fs.writeFileSync(exFile, JSON.stringify(fakeExport()));
  const h = HO.handoff(exFile, ['utg-vs-bb', 'utg-vs-bb-3bet']);
  const srp = h.matchups['utg-vs-bb'], tb = h.matchups['utg-vs-bb-3bet'];
  check('single-raised pot: opener raise share and caller call share', srp.ranges.UTG.AA === 1 && srp.ranges.UTG.KK === 0.5 && !srp.ranges.UTG['72o'] && srp.ranges.BB['76s'] === 0.75 && !srp.ranges.BB.AA, JSON.stringify(srp.ranges));
  check('single-raised pot: pot, stack, key, positions', srp.pot === 5.5 && srp.stack === 97.5 && srp.terminalKey === 'R2.5-F-F-F-F-C' && srp.oop === 'BB' && srp.ip === 'UTG' && srp.potType === 'SRP');
  check('three-bet pot from the call terminal', tb.ranges.UTG.KK === 0.25 && tb.ranges.BB.AA === 1 && tb.pot === 20.5 && tb.stack === 90 && tb.reach === 0.002);
  check('hand-off records the table id and the extract hash', h.source.table.id === 'damped-r99-abc' && h.source.sha256 === OG.sha256(fs.readFileSync(exFile)) && h.inReview === true);
  check('hand-off hash is the library tool\'s hash', srp.rangesHash === RZ.rangesHash(srp.ranges));
  const termFile = path.join(tmp, 'terminals.json');
  fs.writeFileSync(termFile, JSON.stringify({ meta: { schema: 'library-v2-terminals-1', dampedTable: { version: 'damped-r99-abc' }, solve: { strategyHashSha256: 'h', iterationsDone: 3000 } },
    terminals: [{ key: 'R2.5-F-F-F-F-C', group: 'SRP UTG vs BB', measuredGroup: true, history: [{ pos: 'UTG', label: 'Raise 2.5' }, { pos: 'HJ', label: 'Fold' }, { pos: 'BB', label: 'Call' }], oop: 'BB', ip: 'UTG', pot: 5.5, stackBehind: { BB: 97.5, UTG: 97.5 }, mass: 0.03, ranges: srp.ranges }] }));
  const h2 = HO.handoff(termFile, ['utg-vs-bb']);
  check('terminals extract gives the same weights and its reach', h2.matchups['utg-vs-bb'].rangesHash === srp.rangesHash && h2.matchups['utg-vs-bb'].reach === 0.03);
  check('a missing pot in the extract is an error', throws(() => HO.handoff(termFile, ['utg-vs-hj']), /0 terminals/));
  check('an unknown match-up id is an error', throws(() => HO.handoff(exFile, ['utg-vs-zz']), /unknown match-up/));
  const rf = path.join(tmp, 'ho-ranges.json');
  fs.writeFileSync(rf, JSON.stringify(h));
  const hs2 = writeSpec('hospec', { ranges: { file: 'ho-ranges.json', sha256: OG.sha256(fs.readFileSync(rf)) }, matchups: ['utg-vs-bb', 'utg-vs-bb-3bet'], batches: [{ name: 'batch-1', matchups: ['utg-vs-bb', 'utg-vs-bb-3bet'] }] });
  check('a hand-off file is a valid library ranges file', Object.keys(L.readRanges(L.readSpec(hs2)).matchups).length === 2);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(fails ? `${fails} FAILED` : 'all passed');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
