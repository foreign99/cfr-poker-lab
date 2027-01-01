'use strict';
// Flop solves that settle the order of hands in a preflop chart: the disputed hands of one seat get the same weight in
// the pot's range, so that no hand is measured at the token weight and discounted (lib/realization-guard.js).
// Spec: order-sets/*.json (pots with ranges, hands and flop set). Workflow: .github/workflows/order-solves.yml.
//   node tools/order-set.js plan  --spec f.json [--shards 20]                       matrix for the workflow, minutes per shard
//   node tools/order-set.js solve --spec f.json --out dir --shard i/n [--only pot:board,..|check] [--threads 4] [--budgetMin 320]
//   node tools/order-set.js merge --spec f.json --out dir <shard dirs>              exit code 2 when solves are missing
//   node tools/order-set.js compare --spec f.json --tolerance 0.02 <dir> <dir>      the same solves in two folders
const fs = require('fs');
const path = require('path');
const RZ = require('../lib/realization');
const { parseShard } = require('../lib/shard');

// Mean seconds per solve on ubuntu-latest in the 4bp15 rounds, by pot type and number of suits. Used only to balance shards.
const SECONDS = { '3BP': [0, 88, 145, 235], '4BP': [0, 17, 44, 65] };
const suits = (board) => new Set([board[1], board[3], board[5]]).size;
const fileOf = (j) => `${j.pot}-${j.board}.json`;

function readSpec(file) {
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (s.schema !== 'order-set/1') throw new Error(`${file}: schema ${s.schema}, expected order-set/1`);
  if (new Set(s.flops.map((f) => f.board)).size !== s.flops.length) throw new Error(`${file}: a flop is listed twice`);
  for (const [name, p] of Object.entries(s.pots)) {
    if (!/^[A-Za-z0-9-]+$/.test(name)) throw new Error(`bad pot name ${name}`);
    for (const pos of [p.oop, p.ip]) if (!p.ranges[pos]) throw new Error(`${name}: no range for ${pos}`);
    for (const h of p.hands) if (p.ranges[p.seat][h] !== s.handWeight) throw new Error(`${name}: ${h} is not at weight ${s.handWeight}`);
  }
  return s;
}

const jobsOf = (s) => s.flops.flatMap((f) => Object.keys(s.pots).map((pot) => ({ pot, board: f.board, weight: f.w, set: f.set })));
const cost = (s, j) => SECONDS[s.pots[j.pot].type][suits(j.board)];

// Longest jobs first, each to the shard with the least work so far. Same spec and count, same shards.
function shardsOf(s, count) {
  const shards = Array.from({ length: count }, () => ({ jobs: [], sec: 0 }));
  const order = jobsOf(s).map((j, i) => ({ j, i, c: cost(s, j) })).sort((a, b) => b.c - a.c || a.i - b.i);
  for (const { j, c } of order) { const t = shards.reduce((a, b) => (b.sec < a.sec ? b : a)); t.jobs.push(j); t.sec += c; }
  return shards;
}

async function solveOne(s, j, opt, engine) {
  const p = s.pots[j.pot], t0 = Date.now(), rake = { rakePct: s.rakePct, rakeCapBb: s.rakeCapBb };
  const ranges = RZ.floorRanges(p.ranges, s.floor);
  const st = await engine.solveStats({ board: j.board, pot: p.pot, stack: p.stack, oop: p.oop, ip: p.ip, ranges, targetExploitability: s.target, maxSeconds: s.maxSeconds, threads: opt.threads, ...rake });
  const expl = st.exploitabilityPctPot, sec = Math.round((Date.now() - t0) / 1000);
  if (!(expl <= s.target)) return { ok: false, expl, sec };
  const eq = st.rootEq ? null : { [p.oop]: RZ.flopEquities(j.board, ranges[p.oop], ranges[p.ip]), [p.ip]: RZ.flopEquities(j.board, ranges[p.ip], ranges[p.oop]) };
  const sample = RZ.makeSample({ terminalKey: p.terminal, board: j.board, pot: p.pot, ranges: p.ranges, stats: st, oop: p.oop, ip: p.ip, eq, group: p.group, ...rake, floor: s.floor, flopWeight: j.weight, payoff: 'linear' });
  sample.set = j.set;
  return { ok: true, sample, expl, sec, iterations: st.iterations };
}

async function solve(s, jobs, opt, engine = require('../lib/postflop'), log = console.log) {
  fs.mkdirSync(opt.out, { recursive: true });
  const start = Date.now(); let done = 0, failed = 0;
  for (const j of jobs) {
    const file = path.join(opt.out, fileOf(j));
    if (fs.existsSync(file)) { done++; continue; }
    if (opt.budgetMin && Date.now() - start > opt.budgetMin * 60000) { log(`budget of ${opt.budgetMin} min used: ${jobs.length - done - failed} solves left`); break; }
    const r = await solveOne(s, j, opt, engine);
    if (r.ok) { fs.writeFileSync(`${file}.tmp`, JSON.stringify(r.sample)); fs.renameSync(`${file}.tmp`, file); done++; } else failed++;
    log(`${done + failed}/${jobs.length} ${j.pot} ${j.board} expl ${r.expl.toFixed(3)}% (${r.sec} s)${r.ok ? '' : ': over the target, not saved'}`);
  }
  return { done, failed };
}

function merge(s, out, dirs) {
  fs.mkdirSync(out, { recursive: true });
  const missing = [];
  for (const j of jobsOf(s)) {
    const from = dirs.map((d) => path.join(d, fileOf(j))).filter((f) => fs.existsSync(f));
    if (from.length) fs.copyFileSync(from[0], path.join(out, fileOf(j))); else missing.push(`${j.pot}:${j.board}`);
  }
  return { solves: jobsOf(s).length - missing.length, missing };
}

// Largest difference in a root value of the seat's disputed hands and of all hands, over the solves both folders hold.
function compare(s, a, b) {
  const rows = [];
  for (const j of jobsOf(s)) {
    const [x, y] = [a, b].map((d) => path.join(d, fileOf(j)));
    if (!fs.existsSync(x) || !fs.existsSync(y)) continue;
    const [p, q] = [x, y].map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
    const same = JSON.stringify(p.ranges) === JSON.stringify(q.ranges) && p.pot === q.pot;
    let max = 0, n = 0;
    for (const pos of Object.keys(p.ev)) for (const [c, e] of Object.entries(p.ev[pos])) { max = Math.max(max, Math.abs(e - (q.ev[pos][c] ?? Infinity))); n++; }
    rows.push({ job: `${j.pot}:${j.board}`, same, max, n });
  }
  return rows;
}

module.exports = { readSpec, jobsOf, shardsOf, solve, merge, compare, fileOf };

async function main() {
  const [cmd, ...rest] = process.argv.slice(2), opt = {}, dirs = [];
  for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) opt[rest[i].slice(2)] = rest[++i]; else dirs.push(rest[i]);
  const s = readSpec(opt.spec);
  if (cmd === 'plan') {
    const n = Number(opt.shards || 20), sh = shardsOf(s, n);
    const matrix = { include: sh.map((_, i) => ({ shard: `${i + 1}/${n}`, name: `${i + 1}-of-${n}` })) };
    console.log(`${jobsOf(s).length} solves, ${n} shards, about ${Math.round(Math.max(...sh.map((x) => x.sec)) / 60)} min for the longest`);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify(matrix)}\n`);
  } else if (cmd === 'solve') {
    let jobs;
    if (opt.only) {
      const want = opt.only === 'check' ? s.check : opt.only.split(','); jobs = jobsOf(s).filter((j) => want.includes(`${j.pot}:${j.board}`));
      if (jobs.length !== want.length) throw new Error(`--only names a solve that is not in the spec: ${opt.only}`);
    } else { const { index, count } = parseShard(opt.shard) || { index: 1, count: 1 }; jobs = shardsOf(s, count)[index - 1].jobs; }
    const r = await solve(s, jobs, { out: opt.out, threads: Number(opt.threads || 4), budgetMin: Number(opt.budgetMin || 0) });
    if (r.failed) process.exitCode = 1;
  } else if (cmd === 'merge') {
    const r = merge(s, opt.out, dirs);
    console.log(`${r.solves} solves merged, ${r.missing.length} missing${r.missing.length ? `: ${r.missing.join(' ')}` : ''}`);
    if (r.missing.length) process.exitCode = 2;
  } else if (cmd === 'compare') {
    const rows = compare(s, dirs[0], dirs[1]), tol = Number(opt.tolerance);
    for (const r of rows) console.log(`${r.job}: ranges ${r.same ? 'equal' : 'DIFFERENT'}, largest difference ${r.max.toFixed(4)} bb over ${r.n} combos`);
    const ok = rows.length > 0 && rows.every((r) => r.same && r.max <= tol);
    console.log(ok ? `AGREE within ${tol} bb on ${rows.length} solves` : 'DO NOT AGREE');
    if (!ok) process.exitCode = 1;
  } else throw new Error(`unknown command ${cmd}`);
}
if (require.main === module) main().catch((e) => { console.error(e.stack || String(e)); process.exit(1); });
