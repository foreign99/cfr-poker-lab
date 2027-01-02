'use strict';
// Fixed flop ranges for a check round (preset field fixedRanges: a file below tools/). The plan solves its terminals with the
// ranges of the file, the ones a finished chart uses, and not with those of its own preflop solve. Samples of such a round belong
// to no calibration round: the plan records the file, and presets with this field never publish (precompute.yml) or damp.
// File: { spotKey, source, ranges: { [terminal key]: { [seat]: { [hand]: weight } } } }.
const fs = require('fs');
const path = require('path');
const { N, className } = require('./equity');

const HANDS = new Set(Array.from({ length: N }, (_, c) => className(c)));
const FILE = /^ranges\/[a-z0-9][a-z0-9.-]*\.json$/;

// The ranges by terminal key. Throws on a bad name, another spot or a bad weight.
function loadFixedRanges(name, spotKey, dir = path.join(__dirname, '..', 'tools')) {
  if (!FILE.test(String(name))) throw new Error(`fixed ranges: the file must be ranges/<name>.json below tools/, got ${JSON.stringify(name)}`);
  const d = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  if (d.spotKey !== spotKey) throw new Error(`fixed ranges: ${name} is for spot ${d.spotKey}, this spot is ${spotKey}`);
  for (const [key, seats] of Object.entries(d.ranges)) for (const [seat, row] of Object.entries(seats)) {
    const bad = Object.entries(row).find(([h, w]) => !HANDS.has(h) || !(w > 0 && w <= 1));
    if (bad) throw new Error(`fixed ranges: ${key} ${seat} ${bad[0]} has weight ${bad[1]}`);
  }
  return d.ranges;
}

// The terminals with the file's ranges. Every terminal needs its two seats in the file. Pure.
function onFixedRanges(chosen, ranges) {
  return chosen.map((t) => {
    const r = ranges[t.key], { ip, oop } = t.flop;
    if (!r || !r[ip] || !r[oop] || Object.keys(r).length !== 2) throw new Error(`fixed ranges: no ranges of ${ip} and ${oop} for ${t.key}`);
    return { ...t, flop: { ...t.flop, ranges: r } };
  });
}

module.exports = { loadFixedRanges, onFixedRanges };
