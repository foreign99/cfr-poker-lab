'use strict';
// Spot solves for the "Common spots" feature: solves each flop named in a spot list with the postflop engine on ranges
// exported from the preflop solve, then writes, for every spot, the decision node it names: the hero hand's frequency
// and value per action, the whole range's frequency per action, pot, bets, accuracy reached and provenance.
//
//   node tools/spot-solve.js --spots <spot list.json> --out <dir> [--only <solve id,...>] [--runs main,sens-a,sens-b]
//        [--threads 8] [--minFreeGB 12] [--force] [--dry] [--allowDirty]
//
// --dry checks the list, builds every solve's ranges and asks the engine for the tree's memory, without solving.
// Results: <out>/<solve id>.json per solve and one row per solve in <out>/LEDGER.csv. A solve whose result file exists is
// skipped unless --force. Exit code 1 when any solve stops short of its accuracy target, any hero hand is refused, or
// any solve fails.
//
// How preflop weights become combo weights (S2 review A3, the calibration convention of tools/calibrate-sixmax.js):
// a class weight is the player's own reach on the preflop line. Weights under 0.0005 are dropped and the rest rounded to
// 4 decimals (the getNode hand-off); every combo of the class gets that weight (engines/postflop-js/game.js parseRange);
// the solver removes combos that touch the board; nothing is renormalised.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const postflop = require('../engines/postflop');
const RZ = require('../lib/realization');
const { parseCard, comboName, cardName } = require('../lib/equity');

const ROOT = path.join(__dirname, '..');
const TOOL_FILE = __filename;
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const TOOL_SHA256_AT_START = sha256(fs.readFileSync(TOOL_FILE));
const MIN_HERO_WEIGHT = 0.5; // plan 4.5: a hand the solver would not have at the node is not a common spot
const STREETS = { 3: 'flop', 4: 'turn', 5: 'river' };
const r4 = (x) => Math.round(x * 10000) / 10000;
const r2 = (x) => Math.round(x * 100) / 100;

class SpotError extends Error {}

// ---------------------------------------------------------------- ranges

// The engine hand-off (sixmax-preflop getNode): drop weights under 0.0005, round to 4 decimals. Class weights stay
// class weights: the postflop engine gives each combo of a class the class weight.
function handoffRange(classWeights) {
  const out = {};
  for (const [cls, w] of Object.entries(classWeights)) {
    if (typeof w !== 'number' || !Number.isFinite(w) || w < 0 || w > 1 + 1e-9) throw new SpotError(`weight of ${cls} is ${w}, not in 0..1`);
    if (w >= 5e-4) out[cls] = r4(w);
  }
  return out;
}

const canonicalJson = (ranges) => JSON.stringify(Object.keys(ranges).sort().map((pos) => [pos, Object.keys(ranges[pos]).sort().map((k) => [k, ranges[pos][k]])]));

const extractCache = new Map();
function readExtract(file, expectSha) {
  if (!extractCache.has(file)) {
    const buf = fs.readFileSync(file);
    extractCache.set(file, { sha: sha256(buf), ex: JSON.parse(buf.toString('utf8')) });
  }
  const c = extractCache.get(file);
  if (expectSha && c.sha !== expectSha) throw new SpotError(`${file} has sha256 ${c.sha}, the spot list expects ${expectSha}`);
  return c;
}

function samplesRanges(set, key) {
  const want = set.rangesHash && set.rangesHash[key];
  if (!want) throw new SpotError(`range set has no rangesHash for terminal ${key}`);
  for (const d of fs.readdirSync(set.dir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    for (const f of fs.readdirSync(path.join(set.dir, d.name)).filter((x) => x.endsWith('.json')).sort()) {
      const file = path.join(set.dir, d.name, f);
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (s.terminalKey !== key) break; // one folder per terminal
      if (s.rangesHash === want) return { ranges: s.ranges, oop: s.oop, ip: s.ip, pot: s.pot, source: { kind: 'samples', file: rel(file), sha256: sha256(fs.readFileSync(file)), rangesHash: want, createdAt: s.createdAt } };
    }
  }
  throw new SpotError(`no sample for terminal ${key} with rangesHash ${want} in ${set.dir}`);
}

// Ranges, positions, pot and stack of one match-up from a range set. Kinds: s1-extract (full precision, preferred),
// samples (calibration sample files, already handed off), inline (tests).
function loadMatchup(set, key) {
  let m;
  if (set.kind === 's1-extract') {
    const { sha, ex } = readExtract(set.file, set.sha256);
    const t = ex.terminals.find((x) => x.key === key);
    if (!t) throw new SpotError(`terminal ${key} is not in ${set.file}`);
    m = { ranges: t.ranges, oop: t.oop, ip: t.ip, pot: t.pot, stack: Math.min(t.stackBehind[t.oop], t.stackBehind[t.ip]), group: t.group,
      source: { kind: 's1-extract', file: rel(set.file), sha256: sha, preflopStrategySha256: ex.meta.solve.strategyHashSha256, preflopIterations: ex.meta.solve.iterationsDone, terminalKey: key } };
  } else if (set.kind === 'samples') {
    m = samplesRanges(set, key);
    m.stack = set.stack;
    m.source.terminalKey = key;
  } else if (set.kind === 'inline') {
    m = { ...set.matchups[key], source: { kind: 'inline', terminalKey: key } };
  } else throw new SpotError(`unknown range set kind ${set.kind}`);
  if (!(m.pot > 0) || !(m.stack > 0)) throw new SpotError(`match-up ${key}: pot ${m.pot}, stack ${m.stack}`);
  const ranges = { [m.oop]: handoffRange(m.ranges[m.oop] || {}), [m.ip]: handoffRange(m.ranges[m.ip] || {}) };
  return { ...m, ranges, rangesHash: RZ.rangesHash(ranges), rangesSha256: sha256(canonicalJson(ranges)) };
}

// ---------------------------------------------------------------- spot list

const rel = (p) => path.relative(process.cwd(), p).split(path.sep).join('/');

function readSpotList(file) {
  const dir = path.dirname(path.resolve(file));
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (list.schema !== 'spot-list-v1') throw new SpotError(`${file}: schema ${list.schema}, expected spot-list-v1`);
  for (const set of Object.values(list.rangeSets)) {
    if (set.file) set.file = path.resolve(dir, set.file);
    if (set.dir) set.dir = path.resolve(dir, set.dir);
  }
  return list;
}

function cards(s) {
  const str = String(s).replace(/[\s,]+/g, '');
  const out = [];
  for (let i = 0; i < str.length; i += 2) out.push(parseCard(str.slice(i, i + 2)));
  return out;
}

const decisionStreet = (spot) => STREETS[3 + spot.line.filter((t) => /^[2-9TJQKA][cdhs]$/i.test(t)).length];

function checkSpot(spot, list) {
  const where = `spot ${spot.id}/${spot.variation}`;
  for (const k of ['id', 'variation', 'matchup', 'hero', 'hand', 'board', 'line', 'node']) if (spot[k] === undefined) throw new SpotError(`${where}: missing ${k}`);
  const all = [...cards(spot.board), ...cards(spot.hand), ...spot.line.filter((t) => /^[2-9TJQKA][cdhs]$/i.test(t)).map(parseCard)];
  if (cards(spot.hand).length !== 2) throw new SpotError(`${where}: hand ${spot.hand} is not two cards`);
  if (cards(spot.board).length !== 3) throw new SpotError(`${where}: board ${spot.board} must be the flop; turn and river cards go in the line`);
  if (new Set(all).size !== all.length) throw new SpotError(`${where}: a card repeats between hand, board and line`);
  for (const run of spot.runs || Object.keys(list.runs)) if (!list.runs[run]) throw new SpotError(`${where}: unknown run ${run}`);
}

// The tree of a run for a spot: 'rich-<street>' picks the rich tree for the street of the spot's decision.
function treeName(run, spot) { return run.tree === 'rich-<street>' ? `rich-${decisionStreet(spot)}` : run.tree; }

function slug(s) { return String(s).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase(); }

// Groups the spots into solves: one solve per match-up, flop, range set and tree.
function planSolves(list, onlyRuns) {
  const solves = new Map();
  for (const spot of list.spots) {
    checkSpot(spot, list);
    for (const runName of spot.runs || Object.keys(list.runs)) {
      if (onlyRuns && !onlyRuns.includes(runName)) continue;
      const run = list.runs[runName], tree = treeName(run, spot);
      if (!list.trees[tree]) throw new SpotError(`spot ${spot.id}: unknown tree ${tree}`);
      const board = cards(spot.board).map(cardName).join('');
      const id = `${slug((list.matchupNames || {})[spot.matchup] || spot.matchup)}__${board}__${run.rangeSet}__${tree}`;
      if (!solves.has(id)) solves.set(id, { id, matchup: spot.matchup, board, rangeSet: run.rangeSet, tree, spots: [] });
      solves.get(id).spots.push({ ...spot, run: runName });
    }
  }
  return [...solves.values()];
}

// ---------------------------------------------------------------- nodes

// Finds the child of an action node for one line token: x check, c call, f fold, a all-in, b<pct> bet of about pct % of
// the pot, r<amount> raise to about that many bb; a card (4s) at a deal node.
function pickAction(node, token) {
  const acts = node.actions;
  const say = () => acts.map((a) => a.label).join(', ');
  if (/^[2-9TJQKA][cdhs]$/i.test(token)) {
    const name = token[0].toUpperCase() + token[1].toLowerCase();
    const a = acts.find((x) => x.type === 'deal' && x.label === name);
    if (!a) throw new SpotError(`card ${token} cannot be dealt at ${node.id} (${acts.length} cards possible)`);
    return a;
  }
  if (node.toAct === null) throw new SpotError(`token ${token} at ${node.id}, which is a deal or terminal node`);
  const byType = { x: 'check', c: 'call', f: 'fold', a: 'allin' };
  if (byType[token]) {
    const a = acts.find((x) => x.type === byType[token]);
    if (!a) throw new SpotError(`no ${byType[token]} at ${node.id}: ${say()}`);
    return a;
  }
  const m = /^([br])(\d+(?:\.\d+)?)$/.exec(token);
  if (!m) throw new SpotError(`unknown line token ${token}`);
  const type = m[1] === 'b' ? 'bet' : 'raise', want = Number(m[2]);
  const pot = node.pot; // pot before this action, bets of the street included
  const size = (a) => (type === 'bet' ? (100 * a.amount) / pot : a.amount);
  const cands = acts.filter((x) => x.type === type);
  if (!cands.length) throw new SpotError(`no ${type} at ${node.id}: ${say()}`);
  const best = cands.reduce((p, q) => (Math.abs(size(q) - want) < Math.abs(size(p) - want) ? q : p));
  const tol = type === 'bet' ? 5 : 0.05 * want;
  if (Math.abs(size(best) - want) > tol) throw new SpotError(`no ${type} near ${want}${type === 'bet' ? '% of the pot' : 'bb'} at ${node.id}: ${say()}`);
  return best;
}

async function walkLine(sol, line) {
  let node = await sol.getNode(sol.root);
  const path_ = [];
  for (const token of line) {
    const a = pickAction(node, token);
    path_.push({ token, label: a.label, nodeId: node.id });
    node = await sol.getNode(a.child);
    if (!node) throw new SpotError(`line ${line.join(' ')} leaves the tree at ${token}`);
  }
  if (!node.toAct) throw new SpotError(`line ${line.join(' ')} ends at ${node.id}, where nobody acts`);
  return { node, path: path_ };
}

function heroCombo(node, hand) {
  const [a, b] = cards(hand);
  const name = comboName(a, b);
  return { name, rec: node.hands[name] || null };
}

// The named node: hero hand and whole range, or a refusal when the hero hand's weight there is under 0.5.
function summarizeNode(node, spot) {
  const hero = heroCombo(node, spot.hand);
  const weight = hero.rec ? hero.rec.weight : 0;
  const actions = node.actions.map((a) => ({ label: a.label, type: a.type, amountBb: a.amount, pctPot: a.type === 'bet' || a.type === 'raise' || a.type === 'allin' ? r2((100 * a.amount) / node.pot) : null }));
  const base = { toAct: node.toAct, street: node.street, board: node.board, potBb: node.pot, toCallBb: node.toCall, stacksBb: Object.fromEntries(node.players.map((p) => [p.pos, p.stack])), actions };
  if (node.toAct !== spot.hero) throw new SpotError(`spot ${spot.id}/${spot.variation}: ${node.toAct} acts at the node, the hero is ${spot.hero}`);
  if (!(weight >= MIN_HERO_WEIGHT)) return { status: 'refused', reason: `hero hand ${hero.name} has weight ${r4(weight)} at the node, under ${MIN_HERO_WEIGHT}`, heroCombo: hero.name, heroWeight: r4(weight), ...base };
  let tot = 0, combos = 0;
  const freq = actions.map(() => 0);
  for (const h of Object.values(node.hands)) { tot += h.weight; combos += 1; h.strategy.forEach((s, i) => { freq[i] += h.weight * s; }); }
  return {
    status: 'ok', ...base,
    hero: { combo: hero.name, weight: r4(weight), freq: hero.rec.strategy.map(r4), evBb: hero.rec.ev.map((x) => (x === null ? null : r4(x))), equity: hero.rec.equity === undefined ? null : r4(hero.rec.equity),
      freqSum: r4(hero.rec.strategy.reduce((s, x) => s + x, 0)) },
    range: { freq: freq.map((x) => r4(x / tot)), weightedCombos: r2(tot), combosWithWeight: combos },
    evMeaning: 'bb won from this node on by taking the action: chips back minus chips still to put in; fold = 0',
  };
}

// ---------------------------------------------------------------- accuracy and provenance

function assertAccuracy(stats, target, label) {
  if (!(stats.exploitabilityPctPot <= target)) {
    throw new SpotError(`${label}: stopped at ${stats.exploitabilityPctPot}% of the pot after ${stats.iterations} iterations and ${Math.round((stats.ms || 0) / 1000)} s; the target is ${target}%. Raise iterations or maxSeconds; no result is written.`);
  }
  return stats;
}

function gitInfo() {
  const git = (...a) => execFileSync('git', ['--no-optional-locks', '-C', ROOT, ...a]).toString().trim();
  const dirty = git('status', '--porcelain', '--untracked-files=no').split('\n').filter(Boolean);
  return { commit: git('rev-parse', 'HEAD'), branch: git('rev-parse', '--abbrev-ref', 'HEAD'), dirtyTrackedFiles: dirty };
}

function engineInfo() {
  const toml = fs.readFileSync(path.join(ROOT, 'engines', 'postflop', 'rs', 'Cargo.toml'), 'utf8');
  const rev = (/postflop-solver\s*=\s*\{[^}]*rev\s*=\s*"([0-9a-f]+)"/.exec(toml) || [])[1] || null;
  const bin = process.env.POSTFLOP_BIN || path.join(ROOT, 'engines', 'postflop', 'rs', 'target', 'release', process.platform === 'win32' ? 'postflop-engine.exe' : 'postflop-engine');
  return { kind: 'postflop', postflopSolverRev: rev, binary: rel(bin), binarySha256: fs.existsSync(bin) ? sha256(fs.readFileSync(bin)) : null };
}

const TREE_KEYS = ['flopBets', 'flopRaises', 'turnBets', 'turnRaises', 'riverBets', 'riverRaises', 'donkBets', 'raiseCap', 'allinSpr', 'forceAllinSpr', 'mergeThreshold'];

function solveParams(list, solve, m, threads) {
  const s = list.solveSettings;
  return { board: solve.board, pot: m.pot, stack: m.stack, oop: m.oop, ip: m.ip, ranges: m.ranges, ...list.trees[solve.tree],
    targetExploitability: s.targetExploitability, iterations: s.iterations, maxSeconds: s.maxSeconds, threads: threads || s.threads,
    rakePct: s.rakePct, rakeCapBb: s.rakeCapBb, maxMemoryMB: s.maxMemoryMB || 16000 };
}

// ---------------------------------------------------------------- one solve

async function runSolve(list, solve, opt) {
  const set = list.rangeSets[solve.rangeSet];
  if (!set) throw new SpotError(`unknown range set ${solve.rangeSet}`);
  const m = loadMatchup(set, solve.matchup);
  for (const sp of solve.spots) if (![m.oop, m.ip].includes(sp.hero)) throw new SpotError(`spot ${sp.id}: hero ${sp.hero} is not in match-up ${solve.matchup} (${m.oop}, ${m.ip})`);
  const params = solveParams(list, solve, m, opt.threads);
  const freeGB = os.freemem() / 2 ** 30;
  if (opt.minFreeGB && freeGB < opt.minFreeGB) throw new SpotError(`only ${freeGB.toFixed(1)} GB free, under the ${opt.minFreeGB} GB floor: not starting ${solve.id}`);
  const t0 = Date.now(), startedAt = new Date().toISOString();
  const sol = await postflop.solve(params, opt.onProgress || (() => {}));
  try {
    const stats = { ...sol.stats, wallMs: Date.now() - t0 };
    const P = sol.params;
    const result = {
      schema: 'spot-solve-v1', solveId: solve.id, status: 'solved',
      matchup: { terminalKey: solve.matchup, oop: m.oop, ip: m.ip, potBb: m.pot, stackBb: m.stack, group: m.group || null },
      board: P.board, rangeSet: solve.rangeSet, tree: solve.tree,
      accuracy: { targetPctPot: params.targetExploitability, reachedPctPot: stats.exploitabilityPctPot, iterations: stats.iterations, iterationLimit: P.iterations, maxSeconds: P.maxSeconds },
      run: { startedAt, wallMs: stats.wallMs, engineMs: stats.ms, solveMs: stats.solveMs, peakRssMB: stats.peakRssMB, memoryMB: stats.memoryMB, memoryRawMB: stats.memoryRawMB, compressed: stats.compressed, threads: stats.threads, freeGBAtStart: r2(freeGB), combos: stats.combos },
      provenance: {
        fork: opt.git, engine: opt.engine, tool: { file: 'tools/spot-solve.js', sha256AtStart: TOOL_SHA256_AT_START }, node: process.version, host: { cpus: os.cpus().length, totalGB: r2(os.totalmem() / 2 ** 30) },
        ranges: { ...m.source, rangesHash: m.rangesHash, rangesSha256: m.rangesSha256, handoff: 'class weight = own reach; under 0.0005 dropped; 4 decimals; same weight for every combo of the class; board combos removed by the solver; not renormalised' },
        tree: Object.fromEntries(TREE_KEYS.filter((k) => P[k] !== undefined).map((k) => [k, P[k]])),
        rake: { pct: P.rakePct, capBb: P.rakeCapBb, rule: 'min(final pot x pct, cap), at showdown and at a fold (postflop-solver)' },
        solvedAt: new Date().toISOString(),
      },
      spots: [],
    };
    assertAccuracy(stats, params.targetExploitability, solve.id);
    for (const sp of solve.spots) {
      const { node, path: steps } = await walkLine(sol, sp.line);
      result.spots.push({ id: sp.id, variation: sp.variation, run: sp.run, node: sp.node, heroSeat: sp.hero, hand: sp.hand, line: sp.line, engineNodeId: node.id, steps, ...summarizeNode(node, sp) });
    }
    return result;
  } finally {
    sol.dispose();
  }
}

// ---------------------------------------------------------------- ledger and main

const LEDGER_HEAD = 'solve_id,status,board,matchup,range_set,tree,target_pct,reached_pct,iterations,wall_s,peak_rss_mb,memory_mb,threads,free_gb_at_start,spots_ok,spots_refused,fork_commit,solved_at,error';
function ledgerRow(r) {
  const q = (s) => `"${String(s === undefined || s === null ? '' : s).replace(/"/g, '""')}"`;
  const ok = (r.spots || []).filter((s) => s.status === 'ok').length, refused = (r.spots || []).filter((s) => s.status === 'refused').length;
  const a = r.accuracy || {}, run = r.run || {};
  return [r.solveId, r.status, r.board, r.matchup && r.matchup.terminalKey, r.rangeSet, r.tree, a.targetPctPot, a.reachedPctPot, a.iterations, run.wallMs && (run.wallMs / 1000).toFixed(1),
    run.peakRssMB, run.memoryMB, run.threads, run.freeGBAtStart, ok, refused, r.provenance && r.provenance.fork.commit, r.provenance && r.provenance.solvedAt, q(r.error)].join(',');
}

function parseArgs(argv) {
  const a = { spots: null, out: null, only: null, runs: null, threads: null, minFreeGB: 12, force: false, dry: false, allowDirty: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--force' || k === '--dry' || k === '--allowDirty') { a[k.slice(2)] = true; continue; }
    if (k === '--spots') a.spots = v; else if (k === '--out') a.out = v; else if (k === '--only') a.only = v.split(',');
    else if (k === '--runs') a.runs = v.split(','); else if (k === '--threads') a.threads = Number(v); else if (k === '--minFreeGB') a.minFreeGB = Number(v);
    else throw new Error('unknown argument ' + k);
    i++;
  }
  if (!a.spots || !a.out) throw new Error('usage: node tools/spot-solve.js --spots <list.json> --out <dir> [--only ids] [--runs names] [--threads n] [--minFreeGB 12] [--force] [--dry] [--allowDirty]');
  return a;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const list = readSpotList(args.spots);
  let solves = planSolves(list, args.runs);
  if (args.only) solves = solves.filter((s) => args.only.includes(s.id));
  const git = gitInfo(), engine = engineInfo();
  if (git.dirtyTrackedFiles.length && !args.allowDirty) throw new SpotError(`the fork worktree has changed tracked files (${git.dirtyTrackedFiles.join('; ')}): commit first, or pass --allowDirty for a test run`);
  console.log(`[spot-solve] ${solves.length} solve(s), ${solves.reduce((s, x) => s + x.spots.length, 0)} spot node(s); fork ${git.commit.slice(0, 7)} (${git.branch}); tool ${TOOL_SHA256_AT_START.slice(0, 12)}`);
  if (args.dry) {
    for (const s of solves) {
      const m = loadMatchup(list.rangeSets[s.rangeSet], s.matchup);
      const est = await postflop.estimate(solveParams(list, s, m, args.threads));
      console.log(`${s.id}: ${s.spots.length} spot(s), ranges ${m.rangesHash}, ${est.combos ? est.combos.join(' vs ') + ' combos, ' : ''}memory ${est.memoryMB} MB${est.compressed ? ' compressed' : ''} (raw ${est.memoryRawMB} MB)`);
    }
    return 0;
  }
  fs.mkdirSync(args.out, { recursive: true });
  const ledger = path.join(args.out, 'LEDGER.csv');
  if (!fs.existsSync(ledger)) fs.writeFileSync(ledger, LEDGER_HEAD + '\n');
  let bad = 0;
  for (const s of solves) {
    const file = path.join(args.out, s.id + '.json');
    if (fs.existsSync(file) && !args.force) { console.log(`${s.id}: result exists, skipped`); continue; }
    let r;
    try {
      r = await runSolve(list, s, { git, engine, threads: args.threads, minFreeGB: args.minFreeGB });
      fs.writeFileSync(file, JSON.stringify(r, null, 1));
      const refused = r.spots.filter((x) => x.status === 'refused');
      if (refused.length) { bad++; console.error(`REFUSED in ${s.id}: ${refused.map((x) => `${x.id}/${x.variation}: ${x.reason}`).join('; ')}`); }
      console.log(`${s.id}: ${r.accuracy.reachedPctPot}% pot after ${r.accuracy.iterations} it, ${(r.run.wallMs / 1000).toFixed(0)} s, peak ${r.run.peakRssMB} MB`);
    } catch (e) {
      bad++;
      r = { solveId: s.id, status: 'failed', board: s.board, matchup: { terminalKey: s.matchup }, rangeSet: s.rangeSet, tree: s.tree, error: e.message };
      fs.writeFileSync(path.join(args.out, s.id + '.FAILED.json'), JSON.stringify(r, null, 1));
      console.error(`\n*** FAILED ${s.id}: ${e.message}\n`);
      if (/GB free/.test(e.message)) { fs.appendFileSync(ledger, ledgerRow(r) + '\n'); break; }
    }
    fs.appendFileSync(ledger, ledgerRow(r) + '\n');
  }
  return bad ? 1 : 0;
}

if (require.main === module) main().then((code) => process.exit(code), (e) => { console.error(e.message || e); process.exit(1); });

module.exports = { gitInfo, engineInfo, handoffRange, loadMatchup, readSpotList, planSolves, checkSpot, pickAction, walkLine, summarizeNode, assertAccuracy, runSolve, solveParams, ledgerRow, SpotError, MIN_HERO_WEIGHT };
