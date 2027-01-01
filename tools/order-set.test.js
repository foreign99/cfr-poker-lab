'use strict';
// Run: node tools/order-set.test.js   (exit code 1 on failure). Fast: a fake engine, no real solves.
const fs = require('fs');
const os = require('os');
const path = require('path');
const O = require('./order-set');

let failed = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) failed++; }
const key = (j) => `${j.pot}:${j.board}`;
const quiet = () => {};

async function main() {
  const read = (name) => O.readSpec(path.join(__dirname, '..', 'order-sets', `${name}.json`));
  const s = read('facing-3bet-v1'), jobs = O.jobsOf(s), four = read('facing-4bet-v1');
  check('spec: 117 flops, 8 pots, 936 solves', s.flops.length === 117 && Object.keys(s.pots).length === 8 && jobs.length === 936);
  check('four-bet spec: 9 pots, 1,053 solves, all four-bet pots', O.jobsOf(four).length === 1053 && Object.values(four.pots).every((p) => p.type === '4BP'));
  check('four-bet spec: same flops, target, rake, floor and weight', ['flops', 'target', 'rakePct', 'rakeCapBb', 'floor', 'handWeight', 'maxSeconds'].every((k) => JSON.stringify(four[k]) === JSON.stringify(s[k])));
  check('specs: every check solve is in the set', [s, four].every((x) => { const all = O.jobsOf(x).map(key); return x.check.length > 0 && x.check.every((k) => all.includes(k)); }));
  check('spec: three sets of 39 flops, each with mean weight 1', ['a', 'b', 'c'].every((x) => { const f = s.flops.filter((y) => y.set === x); return f.length === 39 && Math.abs(f.reduce((t, y) => t + y.w, 0) / 39 - 1) < 0.01; }));
  check('spec: pot and stack add up to 100 bb each', Object.values(s.pots).concat(Object.values(four.pots)).every((p) => p.stack > 0 && p.pot / 2 + p.stack >= 100 && p.pot / 2 + p.stack < 101));
  const sh = O.shardsOf(s, 20), all = sh.flatMap((x) => x.jobs.map(key));
  check('shards: every solve once', all.length === 936 && new Set(all).size === 936);
  check('shards: balanced within 5 minutes', Math.max(...sh.map((x) => x.sec)) - Math.min(...sh.map((x) => x.sec)) < 300);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'order-set-')), calls = [];
  const engine = (expl) => ({ solveStats: async (p) => {
    calls.push(p); const r = (o) => Object.fromEntries(Object.entries(o).slice(0, 2).map(([h]) => [`${h[0]}s${h[1]}h`, 1]));
    return { exploitabilityPctPot: expl, iterations: 10, rootEv: { oop: r(p.ranges[p.oop]), ip: r(p.ranges[p.ip]) }, rootEq: { oop: r(p.ranges[p.oop]), ip: r(p.ranges[p.ip]) } };
  } });
  const two = jobs.slice(0, 2), a = path.join(dir, 'a'), b = path.join(dir, 'b');
  const r = await O.solve(s, two, { out: a, threads: 3 }, engine(0.9), quiet);
  const c = calls[0], p = s.pots[two[0].pot];
  check('solve: saves each solve', r.done === 2 && two.every((j) => fs.existsSync(path.join(a, O.fileOf(j)))));
  check('solve: target, rake, threads and no tree sizes of its own', c.targetExploitability === 1 && c.rakePct === 5 && c.rakeCapBb === 3 && c.threads === 3 && !('flopBets' in c));
  check('solve: hands outside the range get the floor, disputed hands their weight', Object.keys(c.ranges[p.oop]).length === 169 && c.ranges[p.seat][p.hands[0]] === s.handWeight && Object.values(c.ranges[p.oop]).includes(s.floor));
  const n = calls.length; await O.solve(s, two, { out: a, threads: 3 }, engine(0.9), quiet);
  check('solve: resumes, solves nothing twice', calls.length === n);
  const bad = await O.solve(s, two, { out: b, threads: 3 }, engine(1.4), quiet);
  check('solve: a solve over the target is not saved', bad.failed === 2 && !fs.existsSync(path.join(b, O.fileOf(two[0]))));
  const m = O.merge(s, path.join(dir, 'm'), [a, b]);
  check('merge: counts what is missing', m.solves === 2 && m.missing.length === 934);
  check('compare: equal folders agree', O.compare(s, a, path.join(dir, 'm')).every((x) => x.same && x.max === 0));
  const f = path.join(dir, 'm', O.fileOf(two[0])), q = JSON.parse(fs.readFileSync(f)); const pos = Object.keys(q.ev)[0], hand = Object.keys(q.ev[pos])[0]; q.ev[pos][hand] += 0.5; fs.writeFileSync(f, JSON.stringify(q));
  check('compare: a changed value shows', Math.abs(Math.max(...O.compare(s, a, path.join(dir, 'm')).map((x) => x.max)) - 0.5) < 1e-9);
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
