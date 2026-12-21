'use strict';
// Solved flop library for GTO Libre: plan, solve, pack, verify and merge in one tool.
//
//   node tools/library.js ranges --extract <S1 extract.json> --sha256 <hex> --matchups id=terminalKey,... --out <file>
//   node tools/library.js plan   --spec <spec.json> --shards <n> [--have <dir>] [--write <plan.json>]  (shard matrix)
//   node tools/library.js solve  --spec <spec.json> --out <dir> [--jobs <plan.json>] [--shard i/n] [--only id,...] [--threads 4]
//                                [--minFreeGB 12] [--budgetMin 0] [--allowDirty]
//   node tools/library.js verify --dir <dir> [--spec <spec.json>]
//   node tools/library.js merge  --spec <spec.json> --out <dir> [--mode <run>] [--allowFailedPct 0] <shard dir> ...   (exit 2: jobs not attempted yet)
//   node tools/library.js pilot-check --spec <v2 spec> --dir <merged pilot dir> [--report <file>] [--shards 20] [--budgetMin 320]
//   node tools/library.js gate   --spec <v2 spec> --mode <batch-n> --report <pilot report>   (exit 1: batch refused)
//   node tools/library.js summary --dir <dir>                                               (markdown from LEDGER.csv)
// plan, solve and merge take --mode pilot|batch-<n> with a library-spec-v2 spec (one tree per pot type, batches,
// pilot flops); without --mode they cover every job, as for a v1 spec.
//
// A job is one match-up and one flop. `solve` skips a job whose packed files and meta exist for the same inputs
// (resumable), refuses a flop that misses the accuracy target or the rounding limit (nothing is written but
// failed/<job>.json), and checks the packed bytes against the solver before it keeps them: every flop decision node
// and three turn chunks are compared hand by hand with the solver's own strategy, and a sample of those nodes is kept
// in samples/ so `verify` can repeat the check later from the files alone.
//
// Output (under --out): files/<match-up>/<flop>.spot and .turns (the two files the site serves, format in
// tools/ogto.js), meta/<job>.json (provenance and measurements), samples/<job>.json, failed/<job>.json, LEDGER.csv.
// `merge` joins shard outputs, verifies every pack again and writes manifest.json. No absolute paths are written.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const postflop = require('../engines/postflop');
const RZ = require('../lib/realization');
const { parseCard, cardName, comboName } = require('../lib/equity');
const spotSolve = require('./spot-solve');
const OG = require('./ogto');

const ROOT = path.join(__dirname, '..');
const TOOL_SHA256 = OG.sha256(fs.readFileSync(__filename));
const SCALE = 100; // engine chips per bb
const HANDOFF = 'class weight = own reach; under 0.0005 dropped; 4 decimals; same weight for every combo of the class; board combos removed by the solver; not renormalised';
const TREE_KEYS = ['flopBets', 'flopRaises', 'turnBets', 'turnRaises', 'riverBets', 'riverRaises', 'donkBets', 'raiseCap', 'allinSpr', 'forceAllinSpr', 'mergeThreshold'];
const r4 = (x) => Math.round(x * 1e4) / 1e4;

class LibraryError extends Error {}

// ---------------------------------------------------------------- spec, ranges, jobs

const canonicalJson = (v) => (Array.isArray(v) ? `[${v.map(canonicalJson).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',')}}` : JSON.stringify(v));

function flopName(s) {
  const cards = String(s).replace(/\s+/g, '').match(/.{2}/g) || [];
  if (cards.length !== 3) throw new LibraryError(`flop ${s} is not three cards`);
  const ids = cards.map(parseCard);
  if (new Set(ids).size !== 3) throw new LibraryError(`flop ${s} repeats a card`);
  return ids.sort((a, b) => b - a).map(cardName).join('');
}

// library-spec-v1: one tree for every match-up. library-spec-v2: one tree per pot type (trees.SRP, trees['3BP'],
// trees['4BP'], chosen by the ranges file's potType), match-ups split into batches, and a pilot flop list.
const POT_TYPES = ['SRP', '3BP', '4BP'];
function checkTree(tree, where) {
  if (!tree || typeof tree !== 'object') throw new LibraryError(`${where} is missing`);
  for (const k of Object.keys(tree)) if (!TREE_KEYS.includes(k)) throw new LibraryError(`tree key ${k} is not known (${where})`);
}

function checkV2(spec) {
  for (const k of Object.keys(spec.trees || {})) if (!POT_TYPES.includes(k)) throw new LibraryError(`trees.${k}: pot type must be one of ${POT_TYPES.join(', ')}`);
  for (const [k, t] of Object.entries(spec.trees || {})) checkTree(t, `trees.${k}`);
  if (!Array.isArray(spec.batches) || !spec.batches.length) throw new LibraryError('batches missing');
  const seen = new Set();
  for (const b of spec.batches) {
    if (!/^batch-[0-9]+$/.test(b.name)) throw new LibraryError(`batch name ${b.name}: use batch-<n>`);
    for (const m of b.matchups) {
      if (!spec.matchups.includes(m)) throw new LibraryError(`${b.name}: match-up ${m} is not in matchups`);
      if (seen.has(m)) throw new LibraryError(`match-up ${m} is in two batches`);
      seen.add(m);
    }
  }
  if (seen.size !== spec.matchups.length) throw new LibraryError(`match-ups in no batch: ${spec.matchups.filter((m) => !seen.has(m)).join(', ')}`);
  if (!spec.pilot || !Array.isArray(spec.pilot.flops) || !spec.pilot.flops.length) throw new LibraryError('pilot.flops missing');
  spec.pilot.flops = spec.pilot.flops.map(flopName);
  if (spec.pilot.flops.some((f) => !spec.flops.includes(f))) throw new LibraryError('a pilot flop is not a library flop');
}

function readSpec(file) {
  const dir = path.dirname(path.resolve(file));
  const spec = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (spec.schema !== 'library-spec-v1' && spec.schema !== 'library-spec-v2') throw new LibraryError(`${file}: schema ${spec.schema}, expected library-spec-v1 or library-spec-v2`);
  const treeKey = spec.schema === 'library-spec-v1' ? 'tree' : 'trees';
  for (const k of ['version', 'ranges', 'matchups', 'flops', treeKey, 'solve', 'export']) if (spec[k] === undefined) throw new LibraryError(`${file}: missing ${k}`);
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(spec.version)) throw new LibraryError(`version ${spec.version}: use lower case letters, digits, dots and dashes`);
  if (spec.schema === 'library-spec-v1') checkTree(spec.tree, 'tree');
  if (!(spec.solve.targetExploitability > 0)) throw new LibraryError('solve.targetExploitability missing');
  spec.flops = spec.flops.map(flopName);
  spec.holdoutFlops = (spec.holdoutFlops || []).map(flopName);
  if (new Set([...spec.flops, ...spec.holdoutFlops]).size !== spec.flops.length + spec.holdoutFlops.length) throw new LibraryError('a flop is listed twice');
  if (spec.schema === 'library-spec-v2') checkV2(spec);
  spec.rangesPath = path.resolve(dir, spec.ranges.file);
  spec.sha256 = OG.sha256(canonicalJson({ ...spec, rangesPath: undefined }));
  return spec;
}

// The tree a match-up is solved with: the spec's one tree (v1), or the tree of its pot type (v2).
function treeOf(spec, potType) {
  if (spec.schema !== 'library-spec-v2') return spec.tree;
  const t = spec.trees[potType];
  if (!t) throw new LibraryError(`no tree for pot type ${potType}`);
  return t;
}

function readRanges(spec) {
  const buf = fs.readFileSync(spec.rangesPath);
  const sha = OG.sha256(buf);
  if (sha !== spec.ranges.sha256) throw new LibraryError(`${path.basename(spec.rangesPath)} has sha256 ${sha}, the spec expects ${spec.ranges.sha256}`);
  const r = JSON.parse(buf.toString('utf8'));
  if (r.schema !== 'library-ranges-v1') throw new LibraryError(`ranges schema ${r.schema}`);
  for (const [id, m] of Object.entries(r.matchups)) {
    const h = RZ.rangesHash(m.ranges);
    if (h !== m.rangesHash) throw new LibraryError(`ranges of ${id} hash to ${h}, the file says ${m.rangesHash}`);
  }
  if (spec.schema === 'library-spec-v2') {
    for (const id of spec.matchups) {
      const m = r.matchups[id];
      if (!m) throw new LibraryError(`match-up ${id} is not in ${path.basename(spec.rangesPath)}`);
      treeOf(spec, m.potType);
    }
  }
  return { ...r, sha256: sha, file: path.basename(spec.rangesPath) };
}

// All jobs of the spec, or of one run mode of a v2 spec: "pilot" (every match-up on the pilot flops) or a batch name.
function jobs(spec, mode) {
  let matchups = spec.matchups, flops = spec.flops, holdout = spec.holdoutFlops;
  if (mode && mode !== 'all') {
    if (spec.schema !== 'library-spec-v2') throw new LibraryError(`mode ${mode} needs a library-spec-v2 spec`);
    if (mode === 'pilot') { flops = spec.pilot.flops; holdout = []; } else {
      const b = spec.batches.find((x) => x.name === mode);
      if (!b) throw new LibraryError(`no batch ${mode} in the spec (${spec.batches.map((x) => x.name).join(', ')})`);
      matchups = b.matchups;
    }
  }
  const out = [];
  for (const m of matchups) {
    for (const f of flops) out.push({ id: `${m}__${f}`, matchup: m, flop: f, role: 'library' });
    for (const f of holdout) out.push({ id: `${m}__${f}`, matchup: m, flop: f, role: 'holdout' });
  }
  return out;
}

function inputsHash(spec, ranges, job) {
  const m = ranges.matchups[job.matchup];
  return OG.sha256(canonicalJson({ flop: job.flop, matchup: job.matchup, rangesSha256: m.rangesSha256, tree: treeOf(spec, m.potType), solve: spec.solve, export: spec.export }));
}

// ---------------------------------------------------------------- provenance

function gitInfo() {
  const git = (...a) => execFileSync('git', ['--no-optional-locks', '-C', ROOT, ...a]).toString().trim();
  const dirty = git('status', '--porcelain', '--untracked-files=no').split('\n').filter(Boolean);
  return { commit: git('rev-parse', 'HEAD'), dirtyTrackedFiles: dirty.length };
}

function engineInfo() {
  const e = spotSolve.engineInfo();
  const bin = process.env.POSTFLOP_BIN || path.join(ROOT, 'engines', 'postflop', 'rs', 'target', 'release', process.platform === 'win32' ? 'postflop-engine.exe' : 'postflop-engine');
  return { postflopSolverRev: e.postflopSolverRev, binary: path.basename(bin), binarySha256: e.binarySha256 };
}

function hostInfo() {
  // no host names or user paths: the runner name on GitHub, otherwise just "local"
  return { runner: process.env.RUNNER_NAME ? 'github:' + process.env.RUNNER_NAME : 'local', platform: process.platform, cpus: os.cpus().length, totalGB: Math.round(os.totalmem() / 2 ** 30 * 10) / 10 };
}

// ---------------------------------------------------------------- comparing a chunk node with the solver

const typeOfKind = { Fold: 'fold', Check: 'check', Call: 'call', Bet: 'bet', Raise: 'raise', AllIn: 'allin' };
const chipsOf = (a) => (a.type === 'bet' || a.type === 'raise' || a.type === 'allin' ? a.chips : 0);

// Which kept (chunk) action each solver action went to: itself when kept, else the kept action nearest in amount
// (the rule of rs/src/export.rs, written again here so the check does not reuse the writer's code).
function keptIndex(solverActions, chunkActions) {
  const same = (s, c) => s.type === typeOfKind[c.kind] && (s.type === 'call' || chipsOf(s) === c.amount);
  return solverActions.map((s) => {
    const k = chunkActions.findIndex((c) => same(s, c));
    if (k >= 0) return { k, kept: true };
    let best = 0, dist = Infinity;
    chunkActions.forEach((c, i) => { const d = Math.abs(chipsOf(s) - (typeOfKind[c.kind] === 'call' ? 0 : c.amount)); if (d < dist) { dist = d; best = i; } });
    return { k: best, kept: false };
  });
}

// Checks one decision node of a decoded chunk against solver data { player, actions: [{type, chips}],
// hands: { combo: [weight, ...strategy] } }. Returns the largest per-hand and aggregate differences; throws on a breach.
function compareNode(chunk, idx, sol, opt) {
  const n = chunk.nodes[idx];
  const where = `node ${idx}`;
  if (!n || n.type !== 'decision') throw new LibraryError(`${where} is not a decision node`);
  if (n.player !== sol.player) throw new LibraryError(`${where}: player ${n.player}, solver ${sol.player}`);
  const map = keptIndex(sol.actions, n.actions);
  for (let k = 0; k < n.actions.length; k++) if (!map.some((m) => m.kept && m.k === k)) throw new LibraryError(`${where}: action ${n.actions[k].kind} ${n.actions[k].amount} is not a solver action`);
  const combos = n.player === 0 ? chunk.oopCombos : chunk.ipCombos;
  const na = n.actions.length, steps = chunk.steps;
  const tol = 1 / steps + 0.001; // largest-remainder rounding moves a value by under one step; solver JSON has 4 decimals
  let maxHand = 0, wsum = 0;
  const agg = new Array(sol.actions.length).fill(0), kagg = new Array(na).fill(0);
  combos.forEach(([a, b], h) => {
    const rec = sol.hands[comboName(a, b)];
    const w = rec ? rec[0] : 0;
    if (Math.abs(n.weights[h] - Math.round(Math.min(1, w) * 255)) > 1) throw new LibraryError(`${where} ${comboName(a, b)}: weight ${n.weights[h]}/255, solver ${w}`);
    if (!rec || !(w > 0)) return;
    const merged = new Array(na).fill(0);
    rec.slice(1).forEach((p, j) => { merged[map[j].k] += p; agg[j] += w * p; });
    for (let k = 0; k < na; k++) {
      const d = Math.abs(merged[k] - n.strategies[h * na + k] / steps);
      if (d > tol) throw new LibraryError(`${where} ${comboName(a, b)}: ${n.actions[k].kind} stored ${n.strategies[h * na + k]}/${steps}, solver ${r4(merged[k])}`);
      maxHand = Math.max(maxHand, d);
      kagg[k] += w * n.strategies[h * na + k] / steps;
    }
    wsum += w;
  });
  let maxAgg = 0;
  if (wsum > 0) {
    map.forEach((m, j) => {
      const f = agg[j] / wsum;
      if (!m.kept && f >= opt.pruneBelow + 0.001) throw new LibraryError(`${where}: dropped action ${sol.actions[j].type} has frequency ${r4(f)}`);
    });
    for (let k = 0; k < na; k++) {
      const j = map.findIndex((m) => m.kept && m.k === k);
      maxAgg = Math.max(maxAgg, Math.abs(agg[j] / wsum - kagg[k] / wsum) * 100);
    }
  }
  return { maxHand, maxAggPct: maxAgg };
}

// Solver node (engines/postflop getNode format) as compact sample data.
function sampleOf(node, player) {
  const hands = {};
  for (const [c, h] of Object.entries(node.hands)) if (h.weight > 0) hands[c] = [h.weight, ...h.strategy];
  return { player, actions: node.actions.map((a) => ({ type: a.type, chips: Math.round(a.amount * SCALE) })), hands };
}

// Walks a decoded chunk from node `idx` alongside the solver from node id `sid`; calls visit(idx, solverNode, depth)
// at decision nodes and chance(idx, sid) at the flop's chance nodes. Follows every action.
async function walkAligned(sol, chunk, idx, sid, depth, visit, chance) {
  const n = chunk.nodes[idx];
  if (n.type === 'chance') { if (chance) await chance(idx, sid, n); return; }
  if (n.type !== 'decision') return;
  const node = await sol.getNode(sid);
  if (!node || !node.toAct) throw new LibraryError(`solver node ${sid} is not a decision for chunk node ${idx}`);
  await visit(idx, node, depth);
  for (const a of n.actions) {
    const j = node.actions.findIndex((s) => s.type === typeOfKind[a.kind] && (s.type === 'call' || Math.round(s.amount * SCALE) === a.amount));
    if (j < 0) throw new LibraryError(`chunk node ${idx}: no solver action for ${a.kind} ${a.amount} at ${sid}`);
    await walkAligned(sol, chunk, a.child, node.actions[j].child, depth + 1, visit, chance);
  }
}

// Live check right after the export: every flop decision node, and every decision node of three turn chunks (the
// two most reached lines, the first, middle and last canonical card), against the solver. Returns the sample to keep.
async function liveCheck(sol, chunks, opt, playerOf) {
  const flop = OG.decodeChunk(chunks.flop);
  OG.checkChunk(flop);
  const sample = [];
  let nodes = 0, maxHand = 0, maxAgg = 0;
  const lineSid = new Map();
  const note = (r) => { nodes++; maxHand = Math.max(maxHand, r.maxHand); maxAgg = Math.max(maxAgg, r.maxAggPct); };
  await walkAligned(sol, flop, 0, sol.root, 0, async (idx, node, depth) => {
    const s = sampleOf(node, playerOf(node.toAct));
    note(compareNode(flop, idx, s, opt));
    if (depth <= 2) sample.push({ chunk: { kind: 'flop' }, index: idx, ...s });
  }, async (idx, sid, n) => { if (n.hasTurns) lineSid.set(n.lineId, { sid, reach: n.reach }); });
  const lines = [...lineSid].sort((a, b) => b[1].reach - a[1].reach).slice(0, 2);
  const picks = [];
  lines.forEach(([line], li) => {
    const cards = chunks.turns.filter((t) => t.line === line);
    const which = li === 0 ? [0, Math.floor(cards.length / 2)] : [cards.length - 1];
    for (const i of which) if (cards[i]) picks.push(cards[i]);
  });
  for (const t of picks) {
    const tc = OG.decodeChunk(t.data);
    OG.checkChunk(tc);
    const deal = await sol.getNode(lineSid.get(t.line).sid);
    const a = deal.actions.find((x) => x.label === cardName(t.card));
    if (!a) throw new LibraryError(`turn card ${cardName(t.card)} is not dealt after line ${t.line}`);
    await walkAligned(sol, tc, 0, a.child, 0, async (idx, node, depth) => {
      const s = sampleOf(node, playerOf(node.toAct));
      note(compareNode(tc, idx, s, opt));
      if (depth <= 1) sample.push({ chunk: { kind: 'turn', line: t.line, card: t.card }, index: idx, ...s });
    });
  }
  return { sample, checked: { nodes, turnChunks: picks.length, maxHandDiff: r4(maxHand), maxAggDiffPct: r4(maxAgg) } };
}

// ---------------------------------------------------------------- verify (files only)

function verifyJob(dir, metaFile, spec) {
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  const spotFile = path.join(dir, meta.files.spot), turnsFile = path.join(dir, meta.files.turns);
  const spot = fs.readFileSync(spotFile), turns = fs.readFileSync(turnsFile);
  if (OG.sha256(spot) !== meta.sha256.spot || OG.sha256(turns) !== meta.sha256.turns) throw new LibraryError(`${meta.id}: file sha256 does not match the meta`);
  const header = OG.readSpotHeader(spot);
  if (header.turnsSha256 !== meta.sha256.turns || header.turnsBytes !== turns.length) throw new LibraryError(`${meta.id}: .turns does not match the .spot header`);
  for (const k of ['library', 'flop', 'ranges', 'tree', 'rake', 'solve', 'engine', 'tool', 'solvedAt']) if (header[k] === undefined) throw new LibraryError(`${meta.id}: header has no ${k}`);
  if (spec && (header.library !== spec.version || canonicalJson(header.tree) !== canonicalJson(treeOf(spec, header.matchup.potType)))) throw new LibraryError(`${meta.id}: header library or tree differs from the spec`);
  if (!(header.solve.reachedPctPot <= header.solve.targetPctPot)) throw new LibraryError(`${meta.id}: accuracy ${header.solve.reachedPctPot} above target`);
  const flop = OG.decodeChunk(OG.readFlopChunk(spot, header));
  OG.checkChunk(flop);
  // every turn chunk inflates, decodes and passes the structural checks; table entries tile the file exactly
  let next = 0, count = 0;
  const entries = header.turns.flatMap((l) => l.cards.map((c) => ({ line: l.line, c }))).sort((a, b) => a.c[1] - b.c[1]);
  for (const { line, c } of entries) {
    if (c[1] !== next) throw new LibraryError(`${meta.id}: gap or overlap in .turns at ${c[1]}`);
    next = c[1] + c[2];
    const tc = OG.decodeChunk(OG.readTurnChunk(header, turns.subarray(c[1], c[1] + c[2]), line, c[0], true));
    OG.checkChunk(tc);
    count++;
  }
  if (next !== turns.length) throw new LibraryError(`${meta.id}: .turns has ${turns.length - next} bytes past the table`);
  const chanceLines = flop.nodes.filter((n) => n.type === 'chance' && n.hasTurns).map((n) => n.lineId).sort();
  if (canonicalJson(chanceLines) !== canonicalJson(header.turns.map((l) => l.line).sort())) throw new LibraryError(`${meta.id}: turn lines in the table differ from the flop chunk`);
  // the sample, hand by hand
  const sample = JSON.parse(fs.readFileSync(path.join(dir, 'samples', meta.id + '.json'), 'utf8'));
  let nodes = 0;
  for (const s of sample.nodes) {
    const chunk = s.chunk.kind === 'flop' ? flop : OG.decodeChunk(OG.readTurnChunk(header, turns, s.chunk.line, s.chunk.card, false));
    compareNode(chunk, s.index, s, header.export);
    nodes++;
  }
  if (nodes === 0) throw new LibraryError(`${meta.id}: empty sample`);
  return { id: meta.id, turnChunks: count, sampleNodes: nodes };
}

function verifyDir(dir, spec) {
  const metaDir = path.join(dir, 'meta');
  const files = fs.existsSync(metaDir) ? fs.readdirSync(metaDir).filter((f) => f.endsWith('.json')).sort() : [];
  const ok = [], bad = [];
  for (const f of files) {
    try { ok.push(verifyJob(dir, path.join(metaDir, f), spec)); } catch (e) { bad.push({ id: f.replace(/\.json$/, ''), error: e.message }); }
  }
  return { ok, bad };
}

// ---------------------------------------------------------------- solve one job

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.part', data);
  fs.renameSync(file + '.part', file);
}

function isDone(out, job, hash) {
  const mf = path.join(out, 'meta', job.id + '.json');
  if (!fs.existsSync(mf)) return false;
  try {
    const meta = JSON.parse(fs.readFileSync(mf, 'utf8'));
    if (meta.inputsHash !== hash) return false;
    return OG.sha256(fs.readFileSync(path.join(out, meta.files.spot))) === meta.sha256.spot
      && OG.sha256(fs.readFileSync(path.join(out, meta.files.turns))) === meta.sha256.turns
      && fs.existsSync(path.join(out, 'samples', job.id + '.json'));
  } catch { return false; }
}

async function solveJob(spec, ranges, job, opt) {
  const m = ranges.matchups[job.matchup];
  if (!m) throw new LibraryError(`match-up ${job.matchup} is not in ${ranges.file}`);
  const tree = treeOf(spec, m.potType);
  const params = { board: job.flop, pot: m.pot, stack: m.stack, oop: m.oop, ip: m.ip, ranges: m.ranges, ...tree,
    targetExploitability: spec.solve.targetExploitability, iterations: spec.solve.iterations, maxSeconds: spec.solve.maxSeconds,
    threads: opt.threads || spec.solve.threads || 4, rakePct: spec.solve.rakePct, rakeCapBb: spec.solve.rakeCapBb,
    maxMemoryMB: spec.solve.maxMemoryMB || 12000, equity: false };
  const freeGB = os.freemem() / 2 ** 30;
  if (opt.minFreeGB && freeGB < opt.minFreeGB) throw new LibraryError(`only ${freeGB.toFixed(1)} GB free, under the ${opt.minFreeGB} GB floor: not starting ${job.id}`);
  const t0 = Date.now();
  const sol = await postflop.solve(params, () => {});
  try {
    const st = sol.stats;
    const solveSeconds = Math.round((Date.now() - t0) / 100) / 10;
    if (!(st.exploitabilityPctPot <= spec.solve.targetExploitability)) {
      throw new LibraryError(`accuracy: stopped at ${st.exploitabilityPctPot}% of the pot after ${st.iterations} iterations (${solveSeconds} s); the target is ${spec.solve.targetExploitability}%. Not published.`);
    }
    const peakLimit = spec.solve.maxPeakRssMB;
    if (peakLimit && !(st.peakRssMB <= peakLimit)) throw new LibraryError(`memory: peak ${st.peakRssMB} MB, limit ${peakLimit} MB. Not published.`);
    const t1 = Date.now();
    const ex = await sol.exportChunks(spec.export);
    const chunks = { flop: Buffer.from(ex.flop, 'base64'), turns: ex.turns.map((t) => ({ line: t.line, card: t.card, data: Buffer.from(t.data, 'base64') })) };
    const exportSeconds = Math.round((Date.now() - t1) / 100) / 10;
    if (ex.scale !== SCALE) throw new LibraryError(`engine scale ${ex.scale}, expected ${SCALE}`);
    const maxDrift = spec.export.maxDriftReachedPct;
    if (maxDrift !== undefined && ex.maxDriftReachedPct > maxDrift) throw new LibraryError(`rounding: drift ${ex.maxDriftReachedPct} points at a node with reach ${ex.driftReach * 100}% or more, limit ${maxDrift}. Not published.`);
    const t2 = Date.now();
    const playerOf = (pos) => (pos === m.oop ? 0 : 1);
    const live = await liveCheck(sol, chunks, spec.export, playerOf);
    const checkSeconds = Math.round((Date.now() - t2) / 100) / 10;
    const header = {
      schema: 'ogto-pack-v1', library: spec.version, role: job.role, flop: job.flop,
      matchup: { id: job.matchup, terminalKey: m.terminalKey, oop: m.oop, ip: m.ip, potBb: m.pot, stackBb: m.stack,
        ...(m.potType ? { potType: m.potType, opener: m.opener } : {}) },
      chipsPerBb: SCALE, ogtoVersion: ex.version, strategySteps: ex.steps, export: spec.export,
      ranges: { file: ranges.file, sha256: ranges.sha256, source: ranges.source, rangesHash: m.rangesHash, rangesSha256: m.rangesSha256, handoff: HANDOFF,
        ...(ranges.inReview ? { inReview: true } : {}) },
      tree,
      rake: { pct: spec.solve.rakePct, capBb: spec.solve.rakeCapBb, rule: 'min(final pot x pct, cap), at showdown and at a fold (postflop-solver)' },
      solve: { targetPctPot: spec.solve.targetExploitability, reachedPctPot: st.exploitabilityPctPot, iterations: st.iterations, threads: st.threads,
        solveSeconds, exportSeconds, checkSeconds, peakRssMB: st.peakRssMB, memoryMB: st.memoryMB, memoryRawMB: st.memoryRawMB, compressed: st.compressed, combos: st.combos },
      drift: { maxPct: ex.maxDriftPct, maxReachedPct: ex.maxDriftReachedPct, reach: ex.driftReach, maxPruneShiftPct: ex.maxPruneShiftPct, rule: 'rounding drift: largest change of an action frequency (dropped actions merged in) from rounding to steps; maxReachedPct over nodes reached at least reach of the time (turn chunks: from the turn card)' },
      engine: { ...opt.engine, forkCommit: opt.git.commit }, tool: { file: 'tools/library.js', sha256: TOOL_SHA256 },
      solvedAt: new Date().toISOString(), host: hostInfo(),
    };
    const pack = OG.writePack(header, chunks);
    return { header: OG.readSpotHeader(pack.spot), pack, sample: live.sample, checked: live.checked, flopNodes: ex.flopNodes, turnChunks: chunks.turns.length,
      rawBytes: chunks.flop.length + chunks.turns.reduce((s, t) => s + t.data.length, 0) };
  } finally {
    sol.dispose();
  }
}

const LEDGER_HEAD = 'job,status,role,matchup,flop,target_pct,reached_pct,iterations,threads,solve_s,export_s,check_s,peak_rss_mb,memory_mb,spot_bytes,turns_bytes,turn_chunks,raw_bytes,max_drift_reached_pct,checked_nodes,runner,solved_at,error';
function ledgerRow(job, meta, error) {
  const q = (s) => `"${String(s === undefined || s === null ? '' : s).replace(/"/g, '""')}"`;
  if (!meta) return [job.id, 'failed', job.role, job.matchup, job.flop, '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', q(hostInfo().runner), new Date().toISOString(), q(error)].join(',');
  const s = meta.header.solve;
  return [job.id, 'ok', job.role, job.matchup, job.flop, s.targetPctPot, s.reachedPctPot, s.iterations, s.threads, s.solveSeconds, s.exportSeconds, s.checkSeconds, s.peakRssMB, s.memoryMB,
    meta.bytes.spot, meta.bytes.turns, meta.turnChunks, meta.rawBytes, meta.header.drift.maxReachedPct, meta.checked.nodes, q(meta.header.host.runner), meta.header.solvedAt, ''].join(',');
}

async function runSolve(args) {
  const spec = readSpec(args.spec);
  const ranges = readRanges(spec);
  let list = jobs(spec, args.mode);
  if (args.jobs) {
    // the plan's list of missing jobs: shards split that list, not the whole spec
    const want = new Set(JSON.parse(fs.readFileSync(args.jobs, 'utf8')).missingIds);
    list = list.filter((j) => want.has(j.id));
  }
  if (args.shard) {
    const [i, n] = args.shard.split('/').map(Number);
    if (!(n >= 1 && i >= 0 && i < n)) throw new LibraryError(`bad shard ${args.shard}`);
    list = list.filter((_, k) => k % n === i);
  }
  if (args.only) list = list.filter((j) => args.only.includes(j.id));
  const git = gitInfo();
  if (git.dirtyTrackedFiles && !args.allowDirty) throw new LibraryError('the worktree has changed tracked files: commit first, or pass --allowDirty for a test run');
  const engine = engineInfo();
  await postflop.ensureBinary();
  if (!engine.binarySha256) Object.assign(engine, engineInfo());
  const out = args.out;
  fs.mkdirSync(out, { recursive: true });
  const ledger = path.join(out, 'LEDGER.csv');
  if (!fs.existsSync(ledger)) fs.writeFileSync(ledger, LEDGER_HEAD + '\n');
  const t0 = Date.now();
  let bad = 0;
  console.log(`[library] ${spec.version}: ${list.length} job(s)${args.shard ? ` in shard ${args.shard}` : ''}; fork ${git.commit.slice(0, 7)}; tool ${TOOL_SHA256.slice(0, 12)}`);
  for (const job of list) {
    const hash = inputsHash(spec, ranges, job);
    if (isDone(out, job, hash)) { console.log(`${job.id}: done already, skipped`); continue; }
    if (args.budgetMin && (Date.now() - t0) / 60000 > args.budgetMin) { console.log(`${job.id}: budget of ${args.budgetMin} min used, not started`); continue; }
    try {
      const r = await solveJob(spec, ranges, job, { git, engine, threads: args.threads, minFreeGB: args.minFreeGB });
      const files = { spot: `files/${job.matchup}/${job.flop}.spot`, turns: `files/${job.matchup}/${job.flop}.turns` };
      writeAtomic(path.join(out, files.turns), r.pack.turns);
      writeAtomic(path.join(out, files.spot), r.pack.spot);
      writeAtomic(path.join(out, 'samples', job.id + '.json'), JSON.stringify({ schema: 'library-sample-v1', id: job.id, nodes: r.sample }));
      const meta = { schema: 'library-meta-v1', id: job.id, role: job.role, matchup: job.matchup, flop: job.flop, inputsHash: hash, specSha256: spec.sha256,
        files, bytes: { spot: r.pack.spot.length, turns: r.pack.turns.length }, sha256: { spot: OG.sha256(r.pack.spot), turns: OG.sha256(r.pack.turns) },
        rawBytes: r.rawBytes, flopNodes: r.flopNodes, turnChunks: r.turnChunks, checked: r.checked, header: { ...r.header, turns: undefined } };
      writeAtomic(path.join(out, 'meta', job.id + '.json'), JSON.stringify(meta, null, 1));
      const failed = path.join(out, 'failed', job.id + '.json');
      if (fs.existsSync(failed)) fs.unlinkSync(failed);
      verifyJob(out, path.join(out, 'meta', job.id + '.json'), spec);
      fs.appendFileSync(ledger, ledgerRow(job, meta) + '\n');
      const s = r.header.solve;
      console.log(`${job.id}: ${s.reachedPctPot}% pot after ${s.iterations} it, solve ${s.solveSeconds} s, export ${s.exportSeconds} s, check ${s.checkSeconds} s, peak ${s.peakRssMB} MB; .spot ${meta.bytes.spot} B, .turns ${meta.bytes.turns} B, ${r.turnChunks} turn chunks; drift ${r.header.drift.maxReachedPct}; checked ${r.checked.nodes} nodes`);
    } catch (e) {
      bad++;
      writeAtomic(path.join(out, 'failed', job.id + '.json'), JSON.stringify({ id: job.id, matchup: job.matchup, flop: job.flop, error: e.message, at: new Date().toISOString(), host: hostInfo() }, null, 1));
      fs.appendFileSync(ledger, ledgerRow(job, null, e.message) + '\n');
      console.error(`*** FAILED ${job.id}: ${e.message}`);
      if (/GB free/.test(e.message)) break;
    }
  }
  return bad ? 1 : 0;
}

// ---------------------------------------------------------------- plan, merge, ranges

function runPlan(args) {
  const spec = readSpec(args.spec);
  const ranges = readRanges(spec);
  const all = jobs(spec, args.mode);
  const missing = all.filter((j) => !(args.have && isDone(args.have, j, inputsHash(spec, ranges, j))));
  const n = Math.max(1, Math.min(args.shards || 20, 20, missing.length));
  // shards split the missing jobs round robin (solve --jobs <plan file> --shard i/n)
  const include = missing.length ? Array.from({ length: n }, (_, i) => ({ shard: `${i}/${n}`, name: String(i + 1) })) : [];
  const plan = { version: spec.version, specSha256: spec.sha256, jobs: all.length, missing: missing.length, count: include.length, matrix: { include } };
  console.log(JSON.stringify(plan));
  if (args.write) {
    fs.mkdirSync(path.dirname(path.resolve(args.write)), { recursive: true });
    fs.writeFileSync(args.write, JSON.stringify({ ...plan, missingIds: missing.map((j) => j.id) }, null, 1));
  }
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `count=${include.length}\nmatrix=${JSON.stringify(plan.matrix)}\n`);
  return 0;
}

function copyTree(src, dst) {
  if (!fs.existsSync(src)) return;
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d);
    else if (!e.name.endsWith('.part')) { fs.mkdirSync(dst, { recursive: true }); fs.copyFileSync(s, d); }
  }
}

function runMerge(args) {
  const spec = readSpec(args.spec);
  const out = args.out;
  for (const d of args.rest) for (const sub of ['files', 'meta', 'samples', 'failed']) copyTree(path.join(d, sub), path.join(out, sub));
  // a job that succeeded somewhere is not failed
  for (const f of fs.existsSync(path.join(out, 'failed')) ? fs.readdirSync(path.join(out, 'failed')) : []) if (fs.existsSync(path.join(out, 'meta', f))) fs.unlinkSync(path.join(out, 'failed', f));
  const ledgers = args.rest.map((d) => path.join(d, 'LEDGER.csv')).filter((f) => fs.existsSync(f));
  fs.writeFileSync(path.join(out, 'LEDGER.csv'), LEDGER_HEAD + '\n' + ledgers.flatMap((f) => fs.readFileSync(f, 'utf8').split('\n').slice(1).filter(Boolean)).join('\n') + '\n');
  const v = verifyDir(out, spec);
  for (const b of v.bad) {
    // not merged: move its files out of the published tree
    const meta = path.join(out, 'meta', b.id + '.json');
    try { const m = JSON.parse(fs.readFileSync(meta, 'utf8')); for (const f of Object.values(m.files)) fs.rmSync(path.join(out, f), { force: true }); } catch { /* unreadable meta */ }
    fs.rmSync(meta, { force: true });
    writeAtomic(path.join(out, 'failed', b.id + '.json'), JSON.stringify({ id: b.id, error: 'verify: ' + b.error }, null, 1));
  }
  const metas = v.ok.map((o) => JSON.parse(fs.readFileSync(path.join(out, 'meta', o.id + '.json'), 'utf8')));
  const all = jobs(spec, args.mode);
  const have = new Set(metas.map((m) => m.id));
  const sizes = metas.flatMap((m) => [m.bytes.spot, m.bytes.turns]);
  const failed = fs.existsSync(path.join(out, 'failed')) ? fs.readdirSync(path.join(out, 'failed')).map((f) => JSON.parse(fs.readFileSync(path.join(out, 'failed', f), 'utf8'))) : [];
  const manifest = {
    schema: 'library-manifest-v1', version: spec.version, specSha256: spec.sha256, generatedAt: new Date().toISOString(),
    tree: spec.schema === 'library-spec-v2' ? spec.trees.SRP : spec.tree, ...(spec.trees ? { trees: spec.trees, mode: args.mode || 'all' } : {}), solve: spec.solve, export: spec.export, ranges: metas[0] ? metas[0].header.ranges : { file: path.basename(spec.rangesPath), sha256: spec.ranges.sha256 },
    matchups: spec.matchups, flops: spec.flops, holdoutFlops: spec.holdoutFlops,
    totals: { jobs: all.length, done: metas.length, missing: all.filter((j) => !have.has(j.id)).map((j) => j.id), failed: failed.map((f) => ({ id: f.id, error: f.error })),
      files: sizes.length, bytes: sizes.reduce((s, x) => s + x, 0), largestFileBytes: sizes.length ? Math.max(...sizes) : 0 },
    entries: metas.map((m) => ({ id: m.id, role: m.role, matchup: m.matchup, ...(m.header.matchup.potType ? { potType: m.header.matchup.potType } : {}), flop: m.flop, files: m.files, bytes: m.bytes, sha256: m.sha256, turnChunks: m.turnChunks,
      reachedPctPot: m.header.solve.reachedPctPot, iterations: m.header.solve.iterations, solveSeconds: m.header.solve.solveSeconds, exportSeconds: m.header.solve.exportSeconds,
      peakRssMB: m.header.solve.peakRssMB, memoryMB: m.header.solve.memoryMB, threads: m.header.solve.threads, maxDriftReachedPct: m.header.drift.maxReachedPct,
      rangesHash: m.header.ranges.rangesHash, forkCommit: m.header.engine.forkCommit, binarySha256: m.header.engine.binarySha256, runner: m.header.host.runner, solvedAt: m.header.solvedAt })),
  };
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 1));
  console.log(`[library] merged ${metas.length}/${all.length} job(s); ${v.bad.length} failed verify; ${failed.length} failed in all; ${manifest.totals.files} files, ${manifest.totals.bytes} bytes, largest ${manifest.totals.largestFileBytes}`);
  for (const b of v.bad) console.error(`*** VERIFY FAILED ${b.id}: ${b.error}`);
  // 0: complete, or no more refused solves than --allowFailedPct of the jobs. 2: jobs not attempted yet, run again to
  // resume. 1: more refused solves than allowed. A refused solve is never packed, so the manifest lists it under failed.
  const failedIds = new Set(failed.map((f) => f.id));
  const notTried = manifest.totals.missing.filter((id) => !failedIds.has(id));
  const allowed = Math.floor(((args.allowFailedPct || 0) / 100) * all.length);
  if (notTried.length) { console.log(`[library] ${notTried.length} job(s) not attempted yet: run again to resume`); return 2; }
  if (failed.length > allowed) { console.error(`*** ${failed.length} refused solve(s), ${allowed} allowed`); return 1; }
  return 0;
}

function runRanges(args) {
  const out = { schema: 'library-ranges-v1', handoff: HANDOFF, matchups: {} };
  for (const pair of args.matchups.split(',')) {
    const [id, key] = pair.split('=');
    const m = spotSolve.loadMatchup({ kind: 's1-extract', file: path.resolve(args.extract), sha256: args.sha256 }, key);
    out.source = { file: path.basename(args.extract), sha256: m.source.sha256, preflopStrategySha256: m.source.preflopStrategySha256, preflopIterations: m.source.preflopIterations };
    out.matchups[id] = { terminalKey: key, oop: m.oop, ip: m.ip, pot: m.pot, stack: m.stack, group: m.group || null, rangesHash: m.rangesHash, rangesSha256: m.rangesSha256, ranges: m.ranges };
  }
  fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
  fs.writeFileSync(args.out, JSON.stringify(out, null, 1) + '\n');
  console.log(`${args.out}: ${Object.keys(out.matchups).join(', ')}; sha256 ${OG.sha256(fs.readFileSync(args.out))}`);
  return 0;
}

// ---------------------------------------------------------------- pilot report, batch gate, run summary

const PAGES_MAX_FILES = 20000, PAGES_MAX_FILE_BYTES = 25 * 1024 * 1024;

// Checks a merged pilot (mode "pilot" of a v2 spec) and projects every batch from it. A batch may start only when the
// report passes for the same spec (gate). Projection: per match-up mean seconds per job (solve, export, check) and
// mean bytes, times the batch's jobs, spread over `shards` runners that each have `budgetMin` minutes.
function pilotReport(spec, dir, opt) {
  const shards = opt.shards || 20, budgetMin = opt.budgetMin || 320, use = 0.8;
  const want = jobs(spec, 'pilot');
  const v = verifyDir(dir, spec);
  const metas = new Map(v.ok.map((o) => [o.id, JSON.parse(fs.readFileSync(path.join(dir, 'meta', o.id + '.json'), 'utf8'))]));
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass, detail });
  const missing = want.filter((j) => !metas.has(j.id)).map((j) => j.id);
  add('every pilot job solved, packed and verified', missing.length === 0 && v.bad.length === 0, missing.length || v.bad.length ? `missing ${missing.join(', ') || 'none'}; verify failed ${v.bad.map((b) => b.id).join(', ') || 'none'}` : `${want.length} jobs`);
  const per = {};
  for (const j of want) {
    const m = metas.get(j.id);
    if (!m) continue;
    const s = m.header.solve, p = per[j.matchup] || (per[j.matchup] = { potType: m.header.matchup.potType || null, n: 0, seconds: 0, maxSeconds: 0, bytes: 0, maxPeakRssMB: 0, maxFileBytes: 0, maxDrift: 0, maxReached: 0 });
    const sec = s.solveSeconds + s.exportSeconds + s.checkSeconds;
    p.n++; p.seconds += sec; p.maxSeconds = Math.max(p.maxSeconds, sec); p.bytes += m.bytes.spot + m.bytes.turns;
    p.maxPeakRssMB = Math.max(p.maxPeakRssMB, s.peakRssMB); p.maxFileBytes = Math.max(p.maxFileBytes, m.bytes.spot, m.bytes.turns);
    p.maxDrift = Math.max(p.maxDrift, m.header.drift.maxReachedPct); p.maxReached = Math.max(p.maxReached, s.reachedPctPot);
  }
  const vals = Object.values(per);
  const worst = (k) => (vals.length ? Math.max(...vals.map((p) => p[k])) : 0);
  add('accuracy target reached on every pilot job', worst('maxReached') <= spec.solve.targetExploitability, `worst ${worst('maxReached')}% of the pot, target ${spec.solve.targetExploitability}%`);
  add('rounding drift within the export limit', worst('maxDrift') <= spec.export.maxDriftReachedPct, `worst ${worst('maxDrift')}, limit ${spec.export.maxDriftReachedPct}`);
  if (spec.solve.maxPeakRssMB) add('peak memory within the limit', worst('maxPeakRssMB') <= spec.solve.maxPeakRssMB, `worst ${worst('maxPeakRssMB')} MB, limit ${spec.solve.maxPeakRssMB} MB`);
  add('every file under 25 MiB', worst('maxFileBytes') <= PAGES_MAX_FILE_BYTES, `largest ${worst('maxFileBytes')} bytes`);
  add('no single job longer than the job budget', worst('maxSeconds') / 60 <= budgetMin * use, `longest ${Math.round(worst('maxSeconds'))} s`);
  const batches = spec.batches.map((b) => {
    const bj = jobs(spec, b.name);
    let sec = 0, bytes = 0, known = true;
    for (const j of bj) {
      const p = per[j.matchup];
      if (!p || !p.n) { known = false; continue; }
      sec += p.seconds / p.n; bytes += p.bytes / p.n;
    }
    const perShardMin = sec / 60 / Math.min(shards, bj.length);
    return { name: b.name, matchups: b.matchups.length, jobs: bj.length, files: 2 * bj.length, runnerHours: +(sec / 3600).toFixed(1), perShardMin: +perShardMin.toFixed(1),
      wallHours: +(perShardMin / 60).toFixed(1), bytes: Math.round(bytes), known, fits: known && perShardMin <= budgetMin * use };
  });
  // A batch may start when its own match-ups passed every per-job check and its projection fits, whatever the others did.
  for (const b of batches) {
    const names = spec.batches.find((x) => x.name === b.name).matchups;
    const why = [];
    const gone = missing.filter((id) => names.includes(id.split('__')[0]));
    const bad = v.bad.filter((x) => names.includes(String(x.id).split('__')[0]));
    if (gone.length || bad.length) why.push(`pilot jobs missing or not verified: ${[...gone, ...bad.map((x) => x.id)].join(', ')}`);
    const top = (k) => Math.max(0, ...names.map((m) => (per[m] ? per[m][k] : 0)));
    if (top('maxReached') > spec.solve.targetExploitability) why.push(`accuracy ${top('maxReached')}% of the pot`);
    if (top('maxDrift') > spec.export.maxDriftReachedPct) why.push(`rounding drift ${top('maxDrift')}`);
    if (spec.solve.maxPeakRssMB && top('maxPeakRssMB') > spec.solve.maxPeakRssMB) why.push(`peak memory ${top('maxPeakRssMB')} MB`);
    if (top('maxFileBytes') > PAGES_MAX_FILE_BYTES) why.push(`a file of ${top('maxFileBytes')} bytes`);
    if (top('maxSeconds') / 60 > budgetMin * use) why.push(`a job of ${Math.round(top('maxSeconds'))} s`);
    if (!b.fits) why.push(`does not fit: ${b.perShardMin} min per runner`);
    b.why = why;
    b.pass = why.length === 0;
  }
  for (const b of batches) add(`${b.name} fits ${shards} runners at ${Math.round(use * 100)}% of ${budgetMin} min`, b.fits, `${b.perShardMin} min per runner, ${b.runnerHours} runner-hours`);
  const files = batches.reduce((s, b) => s + b.files, 0);
  const filesFit = files <= PAGES_MAX_FILES - 100;
  add('whole library under the Pages file limit', filesFit, `${files} files`);
  if (!filesFit) for (const b of batches) { b.pass = false; b.why.push(`the library would have ${files} files`); }
  const r4m = (x) => Math.round(x * 10) / 10;
  return { schema: 'library-pilot-report-v1', version: spec.version, specSha256: spec.sha256, pass: checks.every((c) => c.pass), shards, budgetMin, checks,
    perMatchup: Object.fromEntries(Object.entries(per).map(([k, p]) => [k, { potType: p.potType, jobs: p.n, meanSeconds: r4m(p.seconds / p.n), maxSeconds: r4m(p.maxSeconds), meanBytes: Math.round(p.bytes / p.n), maxPeakRssMB: p.maxPeakRssMB, maxDrift: p.maxDrift, maxReached: p.maxReached }])),
    batches, generatedAt: new Date().toISOString() };
}

function runPilotCheck(args) {
  const spec = readSpec(args.spec);
  const rep = pilotReport(spec, args.dir, { shards: args.shards, budgetMin: args.budgetMin });
  if (args.report) fs.writeFileSync(args.report, JSON.stringify(rep, null, 1) + '\n');
  for (const c of rep.checks) console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}: ${c.detail}`);
  for (const b of rep.batches) console.log(`${b.pass ? 'ALLOWED' : 'REFUSED'}  ${b.name}${b.pass ? '' : ': ' + b.why.join('; ')}`);
  console.log(`pilot ${rep.pass ? 'passed' : 'FAILED'} for spec ${spec.sha256.slice(0, 12)}`);
  // The report is kept when at least one batch may start; the gate then decides batch by batch.
  return rep.batches.some((b) => b.pass) ? 0 : 1;
}

// A batch starts only after a pilot report of the same spec in which that batch's own match-ups passed.
function gate(spec, mode, report) {
  if (mode === 'pilot') return null;
  if (!report) return `no pilot report: run the pilot first`;
  if (report.schema !== 'library-pilot-report-v1') return `pilot report schema ${report.schema}`;
  if (report.specSha256 !== spec.sha256) return `the pilot ran on spec ${String(report.specSha256).slice(0, 12)}, this spec is ${spec.sha256.slice(0, 12)}: run the pilot again`;
  const batch = (report.batches || []).find((b) => b.name === mode);
  if (!batch) return `the pilot report has no batch ${mode}`;
  if (!batch.pass) return `the pilot failed for ${mode}: ${(batch.why || []).join('; ') || 'no reason recorded'}`;
  return null;
}

function runGate(args) {
  const spec = readSpec(args.spec);
  const report = args.report && fs.existsSync(args.report) ? JSON.parse(fs.readFileSync(args.report, 'utf8')) : null;
  const why = gate(spec, args.mode, report);
  console.log(why ? `refused: ${why}` : `${args.mode}: allowed`);
  return why ? 1 : 0;
}

// Markdown summary of a solve output's LEDGER.csv (for the job summary on GitHub).
function summary(dir) {
  const file = path.join(dir, 'LEDGER.csv');
  if (!fs.existsSync(file)) return '_No LEDGER.csv: no job ran._\n';
  const [head, ...rows] = fs.readFileSync(file, 'utf8').trim().split('\n');
  const keys = head.split(',');
  const parse = (line) => { const out = [], re = /("([^"]|"")*"|[^,]*)(,|$)/g; let m; while ((m = re.exec(line)) && out.length < keys.length) { out.push(m[1].replace(/^"|"$/g, '').replace(/""/g, '"')); if (!m[3]) break; } return Object.fromEntries(keys.map((k, i) => [k, out[i]])); };
  const rs = rows.filter(Boolean).map(parse);
  const ok = rs.filter((r) => r.status === 'ok'), bad = rs.filter((r) => r.status !== 'ok');
  const max = (k) => (ok.length ? Math.max(...ok.map((r) => Number(r[k]))) : 0);
  const mean = (k) => (ok.length ? ok.reduce((s, r) => s + Number(r[k]), 0) / ok.length : 0);
  let md = `| Jobs ok | Failed | Mean solve s | Max solve s | Max peak MB | Max drift | Worst accuracy % pot |\n| --- | --- | --- | --- | --- | --- | --- |\n`;
  md += `| ${ok.length} | ${bad.length} | ${Math.round(mean('solve_s'))} | ${Math.round(max('solve_s'))} | ${max('peak_rss_mb')} | ${max('max_drift_reached_pct')} | ${max('reached_pct')} |\n`;
  if (bad.length) md += '\nFailed:\n\n' + bad.map((r) => `- ${r.job}: ${r.error}`).join('\n') + '\n';
  return md;
}

// ---------------------------------------------------------------- main

function parseArgs(argv) {
  const a = { cmd: argv[0], rest: [], minFreeGB: 0, budgetMin: 0 };
  for (let i = 1; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--allowDirty') { a.allowDirty = true; continue; }
    if (!k.startsWith('--')) { a.rest.push(k); continue; }
    const name = k.slice(2);
    if (['threads', 'minFreeGB', 'budgetMin', 'shards', 'allowFailedPct'].includes(name)) a[name] = Number(v);
    else if (name === 'only') a.only = v.split(',');
    else if (['spec', 'out', 'dir', 'have', 'shard', 'extract', 'sha256', 'matchups', 'jobs', 'write', 'mode', 'report'].includes(name)) a[name] = v;
    else throw new Error('unknown argument ' + k);
    i++;
  }
  return a;
}

async function main(argv) {
  const a = parseArgs(argv);
  if (a.cmd === 'ranges') return runRanges(a);
  if (a.cmd === 'plan') return runPlan(a);
  if (a.cmd === 'solve') { if (!a.spec || !a.out) throw new Error('solve needs --spec and --out'); return runSolve(a); }
  if (a.cmd === 'merge') return runMerge(a);
  if (a.cmd === 'pilot-check') return runPilotCheck(a);
  if (a.cmd === 'gate') return runGate(a);
  if (a.cmd === 'summary') { process.stdout.write(summary(a.dir)); return 0; }
  if (a.cmd === 'verify') {
    const v = verifyDir(a.dir, a.spec ? readSpec(a.spec) : null);
    for (const o of v.ok) console.log(`${o.id}: ok (${o.turnChunks} turn chunks, ${o.sampleNodes} sample nodes)`);
    for (const b of v.bad) console.error(`*** ${b.id}: ${b.error}`);
    if (!v.ok.length && !v.bad.length) { console.error('nothing to verify'); return 1; }
    return v.bad.length ? 1 : 0;
  }
  throw new Error('usage: node tools/library.js ranges|plan|solve|verify|merge|pilot-check|gate|summary ... (see the top of tools/library.js)');
}

if (require.main === module) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e.message || e); process.exit(1); });

module.exports = { main, readSpec, readRanges, jobs, treeOf, inputsHash, keptIndex, compareNode, verifyJob, verifyDir, flopName, canonicalJson, pilotReport, gate, summary, LibraryError };
