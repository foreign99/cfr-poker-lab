'use strict';
// Seeded start values for six-player four-bet pot groups that no earlier round measured (results/flopset2/4bp15/PLAN.md).
// tools/avg-start.js adds them to an averaged start table when the preset names a startSeed rule, so the jump round's preflop
// solve gives those pots reach. They are start values only: tools/damp-table.js drops every seeded group from D_{k-1} before the
// blend and refuses a round that did not measure one, so the next table holds only measured values for them.
//
// Rule '4bp-role-v1', per class, by the role of the seat on the group's main line (X opens, Y three-bets, X four-bets, Y calls;
// the opener X is the earlier of the two seats preflop):
//   four-bettor in position ("4BP X vs SB"): X's row is the mean of the four-bettor rows of 4BP UTG, HJ, CO and BTN vs BB, and the
//     SB row is the mean of their BB rows;
//   four-bettor out of position ("4BP BTN vs CO" and the like): the caller in position gets the BB row of 4BP BB vs SB and the
//     four-bettor its SB row.
const H = 169;
const PREFLOP = ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'];
const VS_BB = ['UTG', 'HJ', 'CO', 'BTN'].map((x) => `4BP ${x} vs BB`);
const BB_VS_SB = '4BP BB vs SB';
const RULES = ['4bp-role-v1'];

const r4 = (x) => +x.toFixed(4);
const mean = (rows) => Array.from({ length: H }, (_, i) => r4(rows.reduce((s, r) => s + r[i], 0) / rows.length));
const avgOf = (row) => r4(row.reduce((a, b) => a + b, 0) / H);

// "4BP <ip> vs <oop>" -> { ip, oop, fourBettor: 'ip' | 'oop' }. Throws for any other name.
function roles(name) {
  const m = /^4BP (\w+) vs (\w+)$/.exec(name);
  if (!m || !PREFLOP.includes(m[1]) || !PREFLOP.includes(m[2])) throw new Error(`start seed: ${name} is not a four-bet pot group`);
  const [, ip, oop] = m;
  return { ip, oop, fourBettor: PREFLOP.indexOf(ip) < PREFLOP.indexOf(oop) ? 'ip' : 'oop' };
}

// groups: the table's groups ({ [name]: { ip, oop, [seat]: [169] } }); names: the groups to seed (none may be in groups).
// Returns { groups: a copy with the seeded groups added, seed: { rule, groups: { [name]: { fourBettor, from } } } }. Pure.
function seedGroups(groups, rule, names) {
  if (!RULES.includes(rule)) throw new Error(`unknown start seed rule ${rule}; rules: ${RULES.join(', ')}`);
  for (const g of [...VS_BB, BB_VS_SB]) if (!groups[g]) throw new Error(`start seed ${rule}: source group ${g} is not in the table`);
  for (const g of VS_BB) if (groups[g].oop !== 'BB') throw new Error(`start seed ${rule}: ${g} does not have BB out of position`);
  if (groups[BB_VS_SB].ip !== 'BB' || groups[BB_VS_SB].oop !== 'SB') throw new Error(`start seed ${rule}: ${BB_VS_SB} roles differ`);
  const src = {
    ip: { fourBettor: mean(VS_BB.map((g) => groups[g][groups[g].ip])), caller: mean(VS_BB.map((g) => groups[g].BB)), from: VS_BB },
    oop: { fourBettor: groups[BB_VS_SB].SB.slice(), caller: groups[BB_VS_SB].BB.slice(), from: [BB_VS_SB] },
  };
  const out = { ...groups }, seed = { rule, groups: {} };
  for (const name of names) {
    if (groups[name]) throw new Error(`start seed ${rule}: ${name} is already in the table`);
    const { ip, oop, fourBettor } = roles(name);
    const s = src[fourBettor];
    const ipRow = fourBettor === 'ip' ? s.fourBettor : s.caller, oopRow = fourBettor === 'ip' ? s.caller : s.fourBettor;
    out[name] = { n: 0, ip, oop, [ip]: ipRow.slice(), [ip + 'avg']: avgOf(ipRow), [oop]: oopRow.slice(), [oop + 'avg']: avgOf(oopRow), seed: { rule, fourBettor, from: s.from } };
    seed.groups[name] = { fourBettor, from: s.from };
  }
  return { groups: out, seed };
}

// Names of the seeded groups of a table (raw damped file or loaded table), sorted.
const seededGroups = (table) => (table && table.groups ? Object.keys(table.groups).filter((g) => table.groups[g] && table.groups[g].seed).sort() : []);

module.exports = { seedGroups, seededGroups, roles, RULES };
