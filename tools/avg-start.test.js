'use strict';
// Tests for tools/avg-start.js (the averaging) and the averaged start table's version (lib/realization.js dampedVersion).
// Run: node tools/avg-start.test.js   Synthetic tables; no solve. The full check against results/flopset2 data is in QUEUE-PLAN.md.
const fs = require('fs');
const os = require('os');
const path = require('path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'avg-start-test-'));
process.env.REALIZATION_SAMPLES_DIR = path.join(TMP, 'samples');
const RZ = require('../lib/realization');
const { averageTables } = require('./avg-start');

let fails = 0;
const check = (name, ok, info = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; };
const arr = (v) => Array.from({ length: 169 }, (_, i) => v + i / 10000);
const rng = Array.from({ length: 169 }, (_, i) => (i === 0 ? 0.5 : i === 1 ? 0.5 : 0));
const skeleton = { group: 'damped table', round: 9, alpha: 0.2, groups: { G: { ip: 'BTN', oop: 'BB', BTN: arr(1), BB: arr(0.8), BTNavg: 1, BBavg: 0.8, BTNmeas: Array(169).fill(1), n: 39 } } };
const round = (v, n) => ({ groups: { G: { BTN: arr(v), BB: arr(v - 0.2) } }, counts: { G: n }, boards: ['a', 'b'], ranges: { 'G|BTN': rng, 'G|BB': rng }, Dk: { text: JSON.stringify(skeleton) } });

const eq = averageTables([round(1.0, 39), round(1.2, 39)]);
check('equal counts: the plain mean per class, 4 decimals', eq.groups.G.BTN[0] === 1.1 && eq.groups.G.BTN[5] === 1.1005 && eq.groups.G.BB[0] === 0.9);
check('<pos>avg is the mean weighted by the last round\'s ranges', eq.groups.G.BTNavg === +((1.1 + 1.1001) / 2).toFixed(4), String(eq.groups.G.BTNavg));
check('other group fields come from the last round\'s damped table', eq.groups.G.n === 39 && eq.groups.G.BTNmeas.length === 169 && eq.skeleton.round === 9);
const uw = averageTables([round(1.0, 10), round(1.3, 30)]);
check('unequal counts: weighted by the sample count (10 and 30)', uw.groups.G.BTN[0] === +((10 * 1.0 + 30 * 1.3) / 40).toFixed(4), String(uw.groups.G.BTN[0]));
let threw = null; try { averageTables([{ ...round(1, 39), groups: {} }, round(1.2, 39)]); } catch (e) { threw = e.message; }
check('a round without one of the groups is refused', /no samples in group/.test(threw || ''), threw);
threw = null; try { averageTables([{ ...round(1, 39), boards: ['a'] }, round(1.2, 39)]); } catch (e) { threw = e.message; }
check('rounds on different boards are refused', /different boards/.test(threw || ''), threw);

// version of an averaged start table, and loadDampedTable on it
const dir = path.join(TMP, 'd');
RZ.saveDampedTable('k', { round: 10, alpha: 0.2, groups: skeleton.groups }, { dir });
RZ.saveDampedTable('k', { round: 11, alpha: null, groups: eq.groups, average: { rounds: [6, 7, 8, 9, 10], weights: 'count', guard: 'preset' } }, { dir });
const t = RZ.loadDampedTable('k', { dir });
check('averaged start: version damped-r11-<sha>-avg06to10, the average is in damped.average', /^damped-r11-[0-9a-f]{12}-avg06to10$/.test(t.version) && t.damped.average.rounds.length === 5, t.version);
const text = fs.readFileSync(path.join(dir, 'k', 'damped', 'r10.json'), 'utf8');
check('a file without average keeps the old version form', RZ.dampedVersion(text, 10, JSON.parse(text)) === `damped-r10-${require('crypto').createHash('sha1').update(text).digest('hex').slice(0, 12)}`);
fs.rmSync(TMP, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
