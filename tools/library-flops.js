'use strict';
// Flop list of the solved library (plan section 2): the 22,100 flops fall into 1,755 classes under suit swaps; the
// library takes N classes by weighted greedy medoids (one middle member per suit-pattern and pairing group first, then
// the class that cuts the total distance most, each class counted by how many real flops it stands for), and every
// other flop is shown as its nearest library flop under the neighbour rule:
//   same suit pattern and pairing, else never a neighbour; distance 3|dh| + 2|dm| + |dl| + 2|dw| in rank steps, where
//   w counts the five-rank windows (ace high and low) holding at least two of the flop's ranks; ties go to the
//   higher-ranked flop.
// Port of the plan's scripts/flop-classes.mjs (greedy mode), same rule and tie breaks.
//
//   node tools/library-flops.js --n 100 --out library/flops/greedy-100.json
//   node tools/library-flops.js --nearest Kh8c4d --list library/flops/greedy-100.json
const fs = require('fs');
const crypto = require('crypto');

const RANKS = '23456789TJQKA';
const PERMS = [];
(function perms(a, rest) { if (!rest.length) { PERMS.push(a); return; } rest.forEach((x, i) => perms([...a, x], rest.filter((_, j) => j !== i))); })([], [0, 1, 2, 3]);

function canonical(cards) {
  let best = null;
  for (const p of PERMS) {
    const k = cards.map(([r, s]) => [r, p[s]]).sort((a, b) => b[0] - a[0] || a[1] - b[1]).map(([r, s]) => RANKS[r] + 'cdhs'[s]).join('');
    if (best === null || k < best) best = k;
  }
  return best;
}
const parse = (s) => String(s).replace(/\s+/g, '').match(/.{2}/g).map((c) => [RANKS.indexOf(c[0].toUpperCase()), 'cdhs'.indexOf(c[1].toLowerCase())]);
const canonicalOf = (s) => canonical(parse(s));

function features(key) {
  const r = [0, 2, 4].map((i) => RANKS.indexOf(key[i]));
  const s = [1, 3, 5].map((i) => key[i]);
  const suits = new Set(s).size;
  const pattern = suits === 1 ? 'mono' : suits === 3 ? 'rainbow' : s[0] === s[1] ? 'tt-hm' : s[0] === s[2] ? 'tt-hl' : 'tt-ml';
  const pair = r[0] === r[2] ? 'trips' : r[0] === r[1] ? 'pair-top' : r[1] === r[2] ? 'pair-low' : 'none';
  const set = new Set(r.flatMap((x) => (x === 12 ? [12, -1] : [x])));
  let windows = 0;
  for (let lo = -1; lo <= 8; lo++) { let n = 0; for (let k = lo; k < lo + 5; k++) if (set.has(k)) n++; if (n >= 2) windows++; }
  return { r, pattern, pair, windows };
}

function distance(a, b) {
  if (a.pattern !== b.pattern || a.pair !== b.pair) return Infinity;
  return 3 * Math.abs(a.r[0] - b.r[0]) + 2 * Math.abs(a.r[1] - b.r[1]) + Math.abs(a.r[2] - b.r[2]) + 2 * Math.abs(a.windows - b.windows);
}

function allClasses() {
  const m = new Map();
  for (let a = 0; a < 52; a++) for (let b = a + 1; b < 52; b++) for (let c = b + 1; c < 52; c++) {
    const k = canonical([[a >> 2, a & 3], [b >> 2, b & 3], [c >> 2, c & 3]]);
    m.set(k, (m.get(k) || 0) + 1);
  }
  const list = [...m].map(([key, count]) => ({ key, count, f: features(key) }));
  const P = { mono: 0, 'tt-hm': 1, 'tt-hl': 2, 'tt-ml': 3, rainbow: 4 }, Q = { trips: 0, 'pair-top': 1, 'pair-low': 2, none: 3 };
  list.sort((x, y) => P[x.f.pattern] - P[y.f.pattern] || Q[x.f.pair] - Q[y.f.pair] || y.f.r[0] - x.f.r[0] || y.f.r[1] - x.f.r[1] || y.f.r[2] - x.f.r[2]);
  return list;
}

function greedy(list, n) {
  const group = (x) => `${x.f.pattern}/${x.f.pair}`;
  const groups = [...new Set(list.map(group))].sort();
  const picked = groups.map((g) => { const m = list.map((x, i) => ({ x, i })).filter(({ x }) => group(x) === g); return m[Math.floor(m.length / 2)].i; });
  const N = list.length;
  const D = new Float64Array(N * N);
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) D[i * N + j] = distance(list[i].f, list[j].f);
  const near = list.map((_, j) => Math.min(...picked.map((i) => D[j * N + i])));
  const inSet = new Set(picked);
  while (picked.length < n) {
    let best = -1, gain = -1;
    for (let c = 0; c < N; c++) {
      if (inSet.has(c)) continue;
      let g = 0;
      for (let j = 0; j < N; j++) { const d = D[j * N + c]; if (d < near[j]) g += (near[j] - d) * list[j].count; }
      if (g > gain) { gain = g; best = c; }
    }
    picked.push(best); inSet.add(best);
    for (let j = 0; j < N; j++) near[j] = Math.min(near[j], D[j * N + best]);
  }
  return picked.map((i) => list[i]);
}

// Nearest library flop: smallest distance, ties to the higher-ranked flop (higher h, then m, then l).
function nearest(key, libraryKeys) {
  const f = features(key);
  let best = null;
  for (const k of libraryKeys) {
    const g = features(k), d = distance(f, g);
    if (d === Infinity) continue;
    if (!best || d < best.d || (d === best.d && (g.r[0] - best.g.r[0] || g.r[1] - best.g.r[1] || g.r[2] - best.g.r[2]) > 0)) best = { key: k, d, g };
  }
  return best ? { key: best.key, distance: best.d } : null;
}

function main(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i += 2) a[argv[i].replace(/^--/, '')] = argv[i + 1];
  if (a.nearest) {
    const lib = JSON.parse(fs.readFileSync(a.list, 'utf8')).flops;
    console.log(JSON.stringify({ flop: canonicalOf(a.nearest), ...nearest(canonicalOf(a.nearest), lib) }));
    return 0;
  }
  const n = Number(a.n || 100);
  const list = allClasses();
  const sub = greedy(list, n);
  const keys = sub.map((x) => x.key);
  let wsum = 0;
  const hist = { 0: 0, '1-3': 0, '4-6': 0, '7-10': 0, '11+': 0 };
  for (const x of list) {
    const d = nearest(x.key, keys).distance;
    wsum += d * x.count;
    hist[d === 0 ? 0 : d <= 3 ? '1-3' : d <= 6 ? '4-6' : d <= 10 ? '7-10' : '11+'] += x.count;
  }
  const out = {
    schema: 'library-flops-v1', method: 'weighted greedy medoids, plan 2.2; neighbour rule plan 2.3', n, classes: list.length,
    toolSha256: crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),
    meanDistance: Math.round((wsum / 22100) * 100) / 100,
    shareOfRealFlopsByDistance: Object.fromEntries(Object.entries(hist).map(([k, v]) => [k, Math.round((v / 22100) * 1000) / 10])),
    flops: keys,
  };
  if (a.out) fs.writeFileSync(a.out, JSON.stringify(out, null, 1) + '\n');
  console.log(JSON.stringify({ ...out, flops: undefined, first: keys.slice(0, 12) }));
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { canonical, canonicalOf, features, distance, nearest, allClasses, greedy };
