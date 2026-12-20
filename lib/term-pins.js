'use strict';
// Pinned flop terminals of a 6-max calibration route. A realization group (pot type x IP x OOP, engines/sixmax-preflop/tree.js)
// holds many terminals, and calibrate-sixmax.js solves the one with the most reach. When the ranges move, another terminal of the
// same group can take the lead: at r24 of 6max-ac48f5b1455a "4BP BB vs SB" switched from SB 3 / BB 9 / SB 22.5 / BB call to the
// cold four-bet BTN 2.5 / SB 10 / BB 25 / SB call, where the seats' roles are reversed, and the damp step blended the two lines.
// A pin file fixes the terminal per group, so every round measures the same line.
//
// File (tools/pins/*.json): { spotKey, source, groups: { [group]: terminalKey } }. A preset names it as pinTerms (path relative
// to tools/).
const fs = require('fs');
const path = require('path');

const TOOLS = path.join(__dirname, '..', 'tools');

// Reads and checks a pin file. Throws on a malformed file.
function loadPins(file, root = TOOLS) {
  const f = path.resolve(root, file);
  const p = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (!p || typeof p.spotKey !== 'string' || !p.spotKey) throw new Error(`${file}: spotKey missing`);
  if (!p.groups || typeof p.groups !== 'object' || !Object.keys(p.groups).length) throw new Error(`${file}: groups missing`);
  for (const [g, k] of Object.entries(p.groups)) if (typeof k !== 'string' || !k) throw new Error(`${file}: group ${g} has no terminal key`);
  return { file, spotKey: p.spotKey, source: p.source || '', groups: p.groups };
}

// The pinned terminal of each picked group. picked: [{ group, terms: [{ key, ... }] }]. Returns { chosen, errors }: a group
// without a pin, or whose pinned terminal is not among its terminals in this solve, is an error (no fallback to another line).
function pickPinned(picked, pins) {
  const chosen = [], errors = [];
  for (const g of picked) {
    const key = pins.groups[g.group];
    if (!key) { errors.push(`${g.group}: no pinned terminal in ${pins.file}`); continue; }
    const t = g.terms.find((x) => x.key === key);
    if (!t) { errors.push(`${g.group}: pinned terminal ${key} is not a terminal of this solve`); continue; }
    chosen.push(t);
  }
  return { chosen, errors };
}

// Compares a plan's terminals ({ [key]: { group } }) with the pins. Returns alarm strings (empty when every planned group uses
// its pinned terminal and every pinned group is planned, apart from the groups the plan excludes). Pure.
function planAgainstPins(planTerminals, pins, excludeGroups = []) {
  const alarms = [], byGroup = new Map();
  for (const [key, t] of Object.entries(planTerminals || {})) {
    if (!byGroup.has(t.group)) byGroup.set(t.group, []);
    byGroup.get(t.group).push(key);
  }
  for (const [g, keys] of byGroup) {
    const pin = pins.groups[g];
    if (!pin) alarms.push(`${g}: planned without a pin`);
    else if (keys.length !== 1 || keys[0] !== pin) alarms.push(`${g}: planned terminal ${keys.join(', ')} differs from the pin ${pin}`);
  }
  for (const g of Object.keys(pins.groups)) if (!byGroup.has(g) && !excludeGroups.includes(g)) alarms.push(`${g}: pinned but not planned`);
  return alarms;
}

module.exports = { loadPins, pickPinned, planAgainstPins };
