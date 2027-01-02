'use strict';
// Round averaging for the calibration loop (preset field roundAverage: 'own-weight'; default: none, rounds blend by alpha).
//
// A solve near indifference moves hands fully in and out of a range from round to round. A hand measured while it is almost out
// of the range gets a value that is too high, and a blend with a fixed share keeps that value in the table. Two averages fix it:
//   1. ranges: the flops are solved on the running average of the rounds' ranges, so a hand keeps a steady weight. Weights are
//      reach (the hand's share of all deals that come to the pot), so the plain average is the average strategy.
//   2. values: per hand class, each round counts by the class's own weight in the ranges it was measured with.
// The start table gives the first ranges and values. Its values carry no weight (no <pos>own row), so the first round replaces them.
//
// The damped file then has roundAverage (the spec), averageRanges { [group]: { key, rounds, ranges } } and <pos>own rows
// (sum of the own weights behind each value) in every measured group.
const { N, className } = require('./equity');

const NAME = 'own-weight';
const MIN_WEIGHT = 5e-4; // range weights below this are left out, as in a preflop solve's ranges
const r4 = (x) => Math.round(x * 1e4) / 1e4;

// null = no round averaging. 'own-weight' or { name: 'own-weight' } gives the spec that plans and damped files record.
function averageSpec(o) {
  if (o === undefined || o === null || o === false || o === 'none') return null;
  const name = typeof o === 'string' ? o : o.name;
  if (name !== NAME) throw new Error(`unknown round average ${JSON.stringify(o)}; use "${NAME}" or leave it out`);
  return { name: NAME, version: 1 };
}

// Share of a new round in the average. rounds: rounds already in it (0 = only the start ranges). Later rounds count more:
// 2/3, 1/2, 2/5, 1/3 and so on.
const shareOf = (rounds) => 2 / (rounds + 3);

// { [seat]: { [hand]: weight } } moved from a to b by the given share.
function mixRanges(a, b, share) {
  const out = {};
  for (const seat of Object.keys(b)) {
    const from = a[seat] || {}, to = b[seat], row = {};
    for (let c = 0; c < N; c++) {
      const h = className(c), w = r4((from[h] || 0) * (1 - share) + (to[h] || 0) * share);
      if (w >= MIN_WEIGHT) row[h] = w;
    }
    out[seat] = row;
  }
  return out;
}

// The round's flop ranges: the table's average of the group moved toward this solve's ranges. Throws when the table has no
// average for the group, or one of another terminal (the two lines must not be mixed).
function nextRanges(table, { group, key, ranges }) {
  const e = table && table.averageRanges && table.averageRanges[group];
  if (!e) throw new Error(`round average: the damped table has no average ranges for ${group}`);
  if (e.key !== key) throw new Error(`round average: ${group} was averaged on terminal ${e.key}, this round solves ${key}`);
  return mixRanges(e.ranges, ranges, shareOf(e.rounds));
}

// The table's average ranges after a round. terminals: the plan's ({ [key]: { group, flop: { ranges } } }).
function rangesAfter(prev, terminals) {
  const out = { ...prev.averageRanges };
  for (const [key, t] of Object.entries(terminals)) out[t.group] = { key, rounds: prev.averageRanges[t.group].rounds + 1, ranges: t.flop.ranges };
  return out;
}

// One seat's values after a round: old and new weighted by own weight. old: { R, own } (own: 169 sums, or none for a start table).
function averageSeat(old, fresh, weights) {
  const own = weights.map((w, c) => (old.own ? old.own[c] : 0) + w);
  const R = fresh.map((v, c) => (old.own && old.own[c] > 0 ? r4((old.own[c] * old.R[c] + weights[c] * v) / own[c]) : v));
  return { R, own: own.map((x) => +x.toFixed(6)) };
}

// Averages a round into the table. fresh: the round's own table. laid: that table laid over the previous one (lib/realization.js
// dampGroupTables with alpha 1), which already holds the right flags and the groups this round did not measure. floor: the weight
// that classes outside the range were solved with; they count with it. Pure.
function averageGroups(prev, fresh, laid, terminals, floor) {
  const groups = { ...laid.groups };
  for (const t of Object.values(terminals)) {
    const g = { ...groups[t.group] }, p = prev.groups[t.group], f = fresh.groups[t.group];
    for (const pos of [g.ip, g.oop]) {
      const row = t.flop.ranges[pos] || {};
      const weights = Array.from({ length: N }, (_, c) => (f[pos + 'meas'][c] ? Math.max(row[className(c)] || 0, floor) : 0));
      const a = averageSeat({ R: p[pos], own: p[pos + 'own'] }, g[pos], weights);
      g[pos] = a.R; g[pos + 'own'] = a.own;
    }
    groups[t.group] = g;
  }
  return { ...laid, groups };
}

module.exports = { NAME, averageSpec, shareOf, mixRanges, nextRanges, rangesAfter, averageSeat, averageGroups };
