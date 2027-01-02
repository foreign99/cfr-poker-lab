'use strict';
// Representative flop subset. All 22,100 flops are sorted by texture (suit pattern, pairing, high,
// middle and low rank), then picked with systematic sampling, so each texture group gets its share.
const { cardName } = require('./equity');

function texture(a, b, c) {
  const cards = [a, b, c].sort((x, y) => y - x);
  const r = cards.map((x) => x >> 2), s = new Set(cards.map((x) => x & 3)).size;
  const suit = s === 1 ? 0 : s === 2 ? 1 : 2;                    // monotone, two-tone, rainbow
  const pair = r[0] === r[2] ? 0 : r[0] === r[1] || r[1] === r[2] ? 1 : 2; // trips, paired, unpaired
  return { cards, key: [suit, pair, 12 - r[0], 12 - r[1], 12 - r[2]] };
}

function allFlops() {
  const out = [];
  for (let a = 0; a < 52; a++) for (let b = a + 1; b < 52; b++) for (let c = b + 1; c < 52; c++) out.push(texture(a, b, c));
  out.sort((x, y) => { for (let k = 0; k < 5; k++) if (x.key[k] !== y.key[k]) return x.key[k] - y.key[k]; return 0; });
  return out;
}

// n flops as strings like 'Jd8s7c', each standing for an equal share of all flops.
function flopSubset(n = 20) {
  const all = allFlops();
  const out = [];
  for (let k = 0; k < n; k++) out.push(all[Math.floor(((k + 0.5) * all.length) / n)].cards.map(cardName).join(''));
  return out;
}

// Named flop set (lib/flopsets/<name>.json): { name, boards: [{ board, w }] } with a weight per board (mean 1). The weights
// make the set match all 22,100 flops on rank frequency, pairing, suits, connectedness and high card; lib/realization.js
// poolR uses them in place of the texture-group weights when the samples carry them. Optional mixK: the m = n / (n + mixK)
// constant the damp step uses for this set (keeps m at its 20-flop value of 0.8 when the set has more boards). Optional shrink:
// 'eb-group' or 'eb-fit' (lib/realization-shrink.js) replaces the flat shrink in the damp step; mixK is then not used.
// Returns { name, boards, weights, mixK?, shrink? }.
const SET_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const BOARD = /^([2-9TJQKA][cdhs]){3}$/;
function flopSet(name) {
  if (typeof name !== 'string' || !SET_NAME.test(name)) throw new Error(`flop set name must be 1 to 32 characters a-z, 0-9 and -, got ${JSON.stringify(name)}`);
  const file = require('path').join(__dirname, 'flopsets', name + '.json');
  let d;
  try { d = JSON.parse(require('fs').readFileSync(file, 'utf8')); } catch (e) { throw new Error(`unknown flop set ${name} (${file}: ${e.message})`); }
  if (d.name !== name || !Array.isArray(d.boards) || !d.boards.length) throw new Error(`flop set file ${file} must have name ${name} and boards`);
  const weights = {};
  for (const x of d.boards) {
    if (!x || !BOARD.test(x.board) || new Set(x.board.match(/../g)).size !== 3) throw new Error(`flop set ${name}: bad board ${JSON.stringify(x && x.board)}`);
    if (!(x.w > 0) || !Number.isFinite(x.w)) throw new Error(`flop set ${name}: board ${x.board} needs a weight above 0`);
    if (weights[x.board] !== undefined) throw new Error(`flop set ${name}: board ${x.board} twice`);
    weights[x.board] = x.w;
  }
  if (d.mixK !== undefined && !(d.mixK >= 0 && Number.isFinite(d.mixK))) throw new Error(`flop set ${name}: mixK must be a number of at least 0`);
  let shrink = null;
  try { shrink = require('./realization-shrink').shrinkSpec(d.shrink); } catch (e) { throw new Error(`flop set ${name}: ${e.message}`); }
  return { name, boards: d.boards.map((x) => x.board), weights, ...(d.mixK !== undefined ? { mixK: d.mixK } : {}), ...(shrink ? { shrink } : {}) };
}

module.exports = { flopSubset, allFlops, flopSet };
