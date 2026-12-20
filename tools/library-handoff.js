'use strict';
// Range hand-off for the solved flop library v2: every heads-up pot of the six-player tree that library v2 covers, from
// one preflop table extract, as a library-ranges-v1 file that tools/library.js reads.
//
//   node tools/library-handoff.js --extract <extract.json> --out <ranges.json> [--only id,id,...] [--spec <spec.json>]
// --spec also points that spec at the new ranges file (path and sha256).
//
// The extract can be either
//   export-4bet-extract-1    results/flopset2/export-4bet/scripts/solve-extract.mjs (opening, facing-open, facing-3bet and
//                            facing-4bet nodes; three-bet and four-bet pots from the call terminals, single-raised pots
//                            from the opener's raise share and the caller's call share: one decision each, so that is
//                            each player's own reach)
//   library-v2-terminals-1   results/library-v2/scripts/solve-terminals.mjs (every two-player flop terminal, with reach)
// Both give the same class weights. Weights go through the v1 hand-off (tools/spot-solve.js loadMatchup: under 0.0005
// dropped, 4 decimals). The output records the table id, the extract's sha256 and the preflop strategy hash, and the
// tool prints the sha256 of the file it wrote.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const spotSolve = require('./spot-solve');

const POSN = ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'];
const POSTFLOP_ORDER = ['SB', 'BB', 'UTG', 'HJ', 'CO', 'BTN']; // first to act after the flop first
const HANDOFF = 'class weight = own reach; under 0.0005 dropped; 4 decimals; same weight for every combo of the class; board combos removed by the solver; not renormalised';
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

class HandoffError extends Error {}

// The pots of library v2. Single-raised and three-bet pots: every opener and later seat (15 each). Four-bet pots: only
// the five whose flop group is measured in the table; the other ten still use a flat estimate and are left out.
function catalogue() {
  const list = [];
  for (let i = 0; i < 5; i++) for (let j = i + 1; j < 6; j++) {
    const opener = POSN[i], other = POSN[j];
    list.push({ id: `${opener}-vs-${other}`.toLowerCase(), type: 'SRP', opener, other });
    list.push({ id: `${opener}-vs-${other}-3bet`.toLowerCase(), type: '3BP', opener, other });
  }
  for (const opener of ['UTG', 'HJ', 'CO', 'BTN']) list.push({ id: `${opener}-vs-bb-4bet`.toLowerCase(), type: '4BP', opener, other: 'BB' });
  list.push({ id: 'sb-vs-bb-4bet', type: '4BP', opener: 'SB', other: 'BB' });
  return list;
}

const oopOf = (a, b) => (POSTFLOP_ORDER.indexOf(a) < POSTFLOP_ORDER.indexOf(b) ? a : b);
const groupName = (type, a, b) => { const oop = oopOf(a, b); return `${type} ${oop === a ? b : a} vs ${oop}`; };

// line of non-fold actions as "R:UTG C:BB" etc.
const lineOf = (history) => history.filter((h) => h.label !== 'Fold').map((h) => (/^Raise/.test(h.label) ? 'R' : /^Call/.test(h.label) ? 'C' : h.label[0]) + ':' + h.pos).join(' ');
function expectedLine(m) {
  const o = m.opener, x = m.other;
  if (m.type === 'SRP') return `R:${o} C:${x}`;
  if (m.type === '3BP') return `R:${o} R:${x} C:${o}`;
  return `R:${o} R:${x} R:${o} C:${x}`;
}

function fromTerminals(ex, m) {
  const want = expectedLine(m);
  const hits = ex.terminals.filter((t) => lineOf(t.history) === want && [t.oop, t.ip].sort().join() === [m.opener, m.other].sort().join());
  if (hits.length !== 1) throw new HandoffError(`${m.id}: ${hits.length} terminals with line ${want}`);
  const t = hits[0];
  return { terminalKey: t.key, group: t.group, measuredGroup: t.measuredGroup, oop: t.oop, ip: t.ip, pot: t.pot, stack: Math.min(t.stackBehind[t.oop], t.stackBehind[t.ip]), reach: t.mass, ranges: t.ranges };
}

function share(rec, k) { return rec[0] * rec[1 + k]; }

function fromCharts(ex, m) {
  const seatIdx = (p) => POSN.indexOf(p);
  if (m.type === 'SRP') {
    const open = ex.opening[m.opener], face = ex.charts[`facing-open:${m.other}-vs-${m.opener}`];
    if (!open || !face) throw new HandoffError(`${m.id}: no opening or facing-open node in the extract`);
    const ri = open.actions.findIndex((a) => a.type === 'raise'), ci = face.actions.findIndex((a) => a.type === 'call');
    if (ri < 0 || ci < 0) throw new HandoffError(`${m.id}: no raise or call action`);
    const opener = {}, caller = {};
    for (const [h, r] of Object.entries(open.hands)) { const w = share(r, ri); if (w > 0) opener[h] = w; }
    for (const [h, r] of Object.entries(face.hands)) { const w = share(r, ci); if (w > 0) caller[h] = w; }
    const callerInv = face.inv[seatIdx(m.other)] + face.toCall;
    const key = face.id + '-C' + '-F'.repeat(5 - seatIdx(m.other));
    const oop = oopOf(m.opener, m.other);
    const group = groupName('SRP', m.opener, m.other), measured = ex.meta.dampedTable.calibratedGroups;
    return { terminalKey: key, group, measuredGroup: Array.isArray(measured) ? measured.includes(group) : null, oop, ip: oop === m.opener ? m.other : m.opener,
      pot: face.pot + face.toCall, stack: 100 - Math.max(callerInv, face.inv[seatIdx(m.opener)]), reach: null, ranges: { [m.opener]: opener, [m.other]: caller } };
  }
  const chart = m.type === '3BP' ? ex.charts[`facing-3bet:${m.opener}-vs-${m.other}`] : ex.charts[`facing-4bet:${m.other}-vs-${m.opener}`];
  if (!chart || !chart.callTerminal) throw new HandoffError(`${m.id}: no ${m.type === '3BP' ? 'facing-3bet' : 'facing-4bet'} call terminal in the extract`);
  const t = chart.callTerminal;
  const ranges = {};
  for (const p of [m.opener, m.other]) {
    const row = t.ranges[p];
    if (!row || row.length !== 169) throw new HandoffError(`${m.id}: terminal has no 169-class row for ${p}`);
    ranges[p] = {};
    row.forEach((w, h) => { if (w > 0) ranges[p][ex.classNames[h]] = w; });
  }
  const ip = t.ip, oop = ip === m.opener ? m.other : m.opener;
  if (oop !== oopOf(m.opener, m.other)) throw new HandoffError(`${m.id}: terminal says ${ip} is in position`);
  return { terminalKey: t.id, group: t.group, measuredGroup: t.measuredGroup, oop, ip, pot: t.pot, stack: 100 - Math.max(t.inv[seatIdx(m.opener)], t.inv[seatIdx(m.other)]), reach: t.mass, ranges };
}

// class index -> name, as the engine numbers them (lib/equity className)
function classNames() {
  const { className } = require('../lib/equity');
  return Array.from({ length: 169 }, (_, h) => className(h));
}

function readExtract(file) {
  const buf = fs.readFileSync(file);
  const ex = JSON.parse(buf.toString('utf8'));
  const schema = ex.meta && ex.meta.schema;
  if (schema !== 'export-4bet-extract-1' && schema !== 'library-v2-terminals-1') throw new HandoffError(`${path.basename(file)}: schema ${schema}, expected export-4bet-extract-1 or library-v2-terminals-1`);
  const dt = ex.meta.dampedTable || {};
  if (!dt.version) throw new HandoffError(`${path.basename(file)}: no table id in meta.dampedTable.version`);
  return { ex, schema, sha256: sha256(buf), table: { id: dt.version, fileSha256: dt.fileSha256 || null, round: dt.round ?? null, createdAt: dt.createdAt || null } };
}

function handoff(file, only) {
  const { ex, schema, sha256: exSha, table } = readExtract(file);
  if (schema === 'export-4bet-extract-1') ex.classNames = classNames();
  const pick = only ? catalogue().filter((m) => only.includes(m.id)) : catalogue();
  if (only && pick.length !== only.length) throw new HandoffError(`unknown match-up in --only: ${only.filter((x) => !pick.some((m) => m.id === x)).join(', ')}`);
  const out = { schema: 'library-ranges-v1', handoff: HANDOFF, inReview: true,
    source: { file: path.basename(file), sha256: exSha, schema, table, preflopStrategySha256: ex.meta.solve.strategyHashSha256, preflopIterations: ex.meta.solve.iterationsDone ?? ex.meta.solve.iterations ?? null },
    matchups: {} };
  for (const m of pick) {
    const raw = schema === 'library-v2-terminals-1' ? fromTerminals(ex, m) : fromCharts(ex, m);
    const h = spotSolve.loadMatchup({ kind: 'inline', matchups: { [m.id]: raw } }, m.id);
    out.matchups[m.id] = { terminalKey: raw.terminalKey, potType: m.type, opener: m.opener, oop: h.oop, ip: h.ip, pot: raw.pot, stack: raw.stack,
      group: raw.group, measuredGroup: raw.measuredGroup, reach: raw.reach, rangesHash: h.rangesHash, rangesSha256: h.rangesSha256, ranges: h.ranges };
  }
  return out;
}

// --spec: point that spec's ranges at the new file (relative path and sha256), so the spec and the ranges move together.
function pointSpec(specFile, rangesFile) {
  const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
  spec.ranges = { file: path.relative(path.dirname(path.resolve(specFile)), path.resolve(rangesFile)).split(path.sep).join('/'), sha256: sha256(fs.readFileSync(rangesFile)) };
  fs.writeFileSync(specFile, JSON.stringify(spec, null, 1) + '\n');
  return spec.ranges;
}

function main(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--extract', '--out', '--only', '--spec'].includes(argv[i])) throw new HandoffError(`unknown argument ${argv[i]}`);
    a[argv[i].slice(2)] = argv[i + 1];
  }
  if (!a.extract || !a.out) throw new HandoffError('usage: node tools/library-handoff.js --extract <file> --out <ranges.json> [--only id,...] [--spec <spec.json>]');
  const out = handoff(a.extract, a.only ? a.only.split(',') : null);
  fs.mkdirSync(path.dirname(path.resolve(a.out)), { recursive: true });
  fs.writeFileSync(a.out, JSON.stringify(out, null, 1) + '\n');
  const ids = Object.keys(out.matchups);
  console.log(`${a.out}: ${ids.length} match-ups from table ${out.source.table.id} (extract sha256 ${out.source.sha256.slice(0, 12)}); sha256 ${sha256(fs.readFileSync(a.out))}`);
  if (a.spec) { const r = pointSpec(a.spec, a.out); console.log(`${a.spec}: ranges ${r.file}, sha256 ${r.sha256}`); }
  return 0;
}

if (require.main === module) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { console.error(e.message || e); process.exit(1); }
}
module.exports = { catalogue, handoff, pointSpec, groupName, oopOf, expectedLine, lineOf, HandoffError };
