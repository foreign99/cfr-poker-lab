'use strict';
// "balanced" estimator for lib/realization.js poolR (option o.estimator = 'balanced'; the default estimator is unchanged).
//
// Why: the calibration measures R on a fixed set of flops (lib/flops.js) whose rank mix is skewed. A hand that pairs the
// flop realizes about 1.1, one that misses about 1.7, so a hand whose ranks are over-represented on the sampled flops gets
// an R that is too low. Two steps fix that:
//   1. strata: per class, the samples whose flop pairs a rank of the hand ("hit") and those that do not ("miss") are
//      reweighted to their true probabilities (0.324 unpaired hands, 0.118 pairs, card removal included). Applied only
//      when each side has at least minSide samples, else the pooled value stays.
//   2. smooth: R' = (1 - smooth) * own + smooth * mean of the measured neighbours of the same type (suited or offsuit:
//      kicker +-1 and high card +-1; pairs: pair +-1). A class that was never measured takes the neighbour mean when
//      it has a measured or already filled neighbour (flag <pos>fill): up to fillPasses passes, neighbours include the
//      connector diagonal, all classes of a pass use the values from before that pass. The rest keep the group average.
//   Weights in the strata are per combo (every live combo of every flop counts once), the unit of the true shares.
// Works for any seat names (6 or 9 seats): it only sees hand classes and boards.
const { N, className } = require('./equity');

const RANKS = '23456789TJQKA';
const NAME = 'balanced';
const DEFAULTS = { name: NAME, version: 2, minSide: 2, smooth: 0.5, fill: true, fillPasses: 3 };

const C3 = (n) => (n * (n - 1) * (n - 2)) / 6;
const HIT_PAIR = 1 - C3(48) / C3(50); // flop holds one of the two other cards of a pocket pair's rank
const HIT_OTHER = 1 - C3(44) / C3(50); // flop holds a card of either rank of an unpaired hand

const HANDS = Array.from({ length: N }, (_, c) => className(c));
const HAND_INDEX = Object.fromEntries(HANDS.map((h, c) => [h, c]));
const isPair = (hand) => hand[0] === hand[1];
const trueHitShare = (hand) => (isPair(hand) ? HIT_PAIR : HIT_OTHER);

// null = the default estimator. 'balanced' or { name: 'balanced', minSide, smooth, fill } gives the full spec that is
// recorded in tables and damped files. Anything else throws.
function estimatorSpec(o) {
  if (o === undefined || o === null || o === false || o === 'plain' || o === 'default') return null;
  const given = typeof o === 'string' ? { name: o } : o;
  if (!given || given.name !== NAME) throw new Error(`unknown estimator ${JSON.stringify(o)}; use "${NAME}" or leave it out`);
  const spec = { ...DEFAULTS, ...given };
  if (!(Number.isInteger(spec.minSide) && spec.minSide >= 1)) throw new Error('estimator minSide must be an integer of at least 1');
  if (!(spec.smooth >= 0 && spec.smooth <= 1)) throw new Error('estimator smooth must be between 0 and 1');
  if (!(Number.isInteger(spec.fillPasses) && spec.fillPasses >= 0)) throw new Error('estimator fillPasses must be a whole number of at least 0');
  return { name: spec.name, version: spec.version, minSide: spec.minSide, smooth: spec.smooth, fill: !!spec.fill, fillPasses: spec.fillPasses };
}
const sameEstimator = (a, b) => JSON.stringify(estimatorSpec(a)) === JSON.stringify(estimatorSpec(b));
const describe = (spec) => (spec ? `${spec.name} v${spec.version} (minSide ${spec.minSide}, smooth ${spec.smooth}, fill ${spec.fill}, passes ${spec.fillPasses})` : 'default');

// Rank characters of a flop string such as 'Ah7d2c'.
const boardRanks = (board) => new Set([board[0], board[2], board[4]]);
const pairsFlop = (hand, ranks) => ranks.has(hand[0]) || ranks.has(hand[1]);

// ---- step 1: strata ----
// Collects, per class, the hit and miss sides of one position. Samples are fed one at a time:
// begin(ranks), add(class, weight, ev, pe) for each combo, end().
function createStrata(spec) {
  const side = () => ({ ev: new Float64Array(N), pe: new Float64Array(N), w: new Float64Array(N), n: new Int32Array(N) });
  const hit = side(), miss = side();
  let ranks = null, cur = null;
  const begin = (r) => { ranks = r; cur = new Map(); };
  const add = (c, w, ev, pe) => {
    const x = cur.get(c) || { w: 0, ev: 0, pe: 0 };
    x.w += w; x.ev += ev; x.pe += pe; cur.set(c, x);
  };
  const end = () => {
    for (const [c, x] of cur) {
      if (!(x.pe > 0)) continue;
      const s = pairsFlop(HANDS[c], ranks) ? hit : miss;
      s.ev[c] += x.ev; s.pe[c] += x.pe; s.w[c] += x.w; s.n[c]++;
    }
  };
  // R of a class with each side weighted to its true share; the pooled value when a side has too few samples.
  const value = (c, pooled) => {
    if (hit.n[c] < spec.minSide || miss.n[c] < spec.minSide || !(hit.w[c] > 0 && miss.w[c] > 0)) return pooled;
    const p = trueHitShare(HANDS[c]);
    const num = (p * hit.ev[c]) / hit.w[c] + ((1 - p) * miss.ev[c]) / miss.w[c];
    const den = (p * hit.pe[c]) / hit.w[c] + ((1 - p) * miss.pe[c]) / miss.w[c];
    return den > 0 ? num / den : pooled;
  };
  return { begin, add, end, value };
}

// ---- step 2: smooth ----
// Same-type grid neighbours of a hand name ('87s' -> 97s, 76s, 86s...; 'TT' -> 99, JJ).
function neighbours(hand) {
  if (isPair(hand)) return [-1, 1].map((d) => RANKS.indexOf(hand[0]) + d).filter((r) => r >= 0 && r < 13).map((r) => RANKS[r] + RANKS[r]);
  const hi = RANKS.indexOf(hand[0]), lo = RANKS.indexOf(hand[1]);
  return [[hi, lo - 1], [hi, lo + 1], [hi - 1, lo], [hi + 1, lo]]
    .filter(([a, b]) => a < 13 && b >= 0 && a > b)
    .map(([a, b]) => RANKS[a] + RANKS[b] + hand[2]);
}
const NEIGHBOURS = HANDS.map((h) => neighbours(h).map((x) => HAND_INDEX[x]));
// Fill neighbours: the four above plus the connector diagonal (high card and kicker both +-1) for unpaired hands.
function wideNeighbours(hand) {
  const base = neighbours(hand);
  if (isPair(hand)) return base;
  const hi = RANKS.indexOf(hand[0]), lo = RANKS.indexOf(hand[1]);
  const diag = [[hi - 1, lo - 1], [hi + 1, lo + 1]].filter(([a, b]) => a < 13 && b >= 0 && a > b).map(([a, b]) => RANKS[a] + RANKS[b] + hand[2]);
  return [...base, ...diag];
}
const WIDE = HANDS.map((h) => wideNeighbours(h).map((x) => HAND_INDEX[x]));

const mean = (R, idx) => idx.reduce((s, x) => s + R[x], 0) / idx.length;

// Smooths measured classes: (1 - smooth) * own + smooth * mean of measured same-type neighbours.
function smoothMeasured(R, measured, spec, round) {
  const out = R.slice();
  if (!(spec.smooth > 0)) return out;
  for (let c = 0; c < N; c++) {
    const nb = NEIGHBOURS[c].filter((x) => measured[x]);
    if (measured[c] && nb.length) out[c] = round((1 - spec.smooth) * R[c] + spec.smooth * mean(R, nb));
  }
  return out;
}

// First fill step: a never-measured class with a measured same-type neighbour (kicker and high card +-1) takes their mean,
// taken from the values before smoothing.
function fillFromMeasured(R, measured, round) {
  const out = [];
  for (let c = 0; c < N; c++) {
    const nb = measured[c] ? [] : NEIGHBOURS[c].filter((x) => measured[x]);
    if (nb.length) out.push([c, round(mean(R, nb))]);
  }
  return out;
}

// Then up to spec.fillPasses passes (the diagonal neighbours count too) over measured or already filled classes; a pass uses
// the values from before that pass.
function fillPasses(R, known, fill, spec, round) {
  for (let pass = 0; pass < spec.fillPasses; pass++) {
    const add = [];
    for (let c = 0; c < N; c++) {
      const nb = known[c] ? [] : WIDE[c].filter((x) => known[x]);
      if (nb.length) add.push([c, round(mean(R, nb))]);
    }
    if (!add.length) break;
    for (const [c, v] of add) { R[c] = v; known[c] = true; fill[c] = 1; }
  }
}

// R: 169 values, measured: 169 flags (truthy = measured), clampFn as the caller clamps. Returns
// { R: new array, fill: 169 flags of classes that took their neighbours' mean }. Inputs are not changed.
// Order (as in the T9 reviewer's reference variant): measured classes smoothed; never-measured classes next to a measured
// one take the mean of those (pre-smoothing values); then the passes above fill the rest.
function smoothClasses(R, measured, spec, clampFn) {
  const round = (x) => +clampFn(x).toFixed(4);
  const out = smoothMeasured(R, measured, spec, round), fill = new Array(N).fill(0);
  if (!spec.fill) return { R: out, fill };
  const first = fillFromMeasured(R, measured, round);
  const known = measured.map((m) => !!m);
  for (const [c, v] of first) { out[c] = v; known[c] = true; fill[c] = 1; }
  fillPasses(out, known, fill, spec, round);
  return { R: out, fill };
}

module.exports = { NAME, DEFAULTS, HIT_PAIR, HIT_OTHER, estimatorSpec, sameEstimator, describe, boardRanks, createStrata, neighbours, wideNeighbours, smoothClasses, HAND_INDEX };
