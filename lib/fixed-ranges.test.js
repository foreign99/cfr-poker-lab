'use strict';
// Tests for fixed flop ranges (lib/fixed-ranges.js) and the committed range files. Run: node lib/fixed-ranges.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadFixedRanges, onFixedRanges } = require('./fixed-ranges');

let fails = 0;
function check(name, ok, info = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; }
const throws = (f, re) => { try { f(); return false; } catch (e) { return re.test(e.message); } };

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fixed-ranges-'));
fs.mkdirSync(path.join(TMP, 'ranges'));
const put = (ranges) => fs.writeFileSync(path.join(TMP, 'ranges', 'x.json'), JSON.stringify({ spotKey: 'k', ranges }));
const good = { t1: { CO: { AA: 1 }, HJ: { KK: 0.5 } } };
put(good);
check('loads a file of the spot', JSON.stringify(loadFixedRanges('ranges/x.json', 'k', TMP)) === JSON.stringify(good));
check('another spot is refused', throws(() => loadFixedRanges('ranges/x.json', 'other', TMP), /is for spot k/));
check('a name outside tools/ranges is refused', throws(() => loadFixedRanges('../x.json', 'k', TMP), /must be ranges/) && throws(() => loadFixedRanges('ranges/../x.json', 'k', TMP), /must be ranges/));
put({ t1: { CO: { AA: 1.2 } } });
check('a weight above 1 is refused', throws(() => loadFixedRanges('ranges/x.json', 'k', TMP), /AA has weight 1.2/));
put({ t1: { CO: { AKx: 1 } } });
check('an unknown hand is refused', throws(() => loadFixedRanges('ranges/x.json', 'k', TMP), /AKx/));

const term = { key: 't1', group: 'G', flop: { ip: 'CO', oop: 'HJ', pot: 16.5, ranges: { CO: {}, HJ: {} } } };
const [t] = onFixedRanges([term], good);
check('the terminal gets the ranges and keeps the rest; the input is unchanged', t.flop.ranges === good.t1 && t.flop.pot === 16.5 && t.group === 'G' && !Object.keys(term.flop.ranges.CO).length);
check('a terminal or seat without ranges is refused', throws(() => onFixedRanges([{ ...term, key: 't2' }], good), /no ranges of CO and HJ for t2/) && throws(() => onFixedRanges([term], { t1: { CO: { AA: 1 } } }), /no ranges/));
fs.rmSync(TMP, { recursive: true, force: true });

// ---- the presets that use a file: the file loads, covers the pinned terminal, and nothing of the round can enter a table ----
const T6 = require('../engines/sixmax-preflop/tree');
const presets = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'tools', 'presets.json'), 'utf8'))['sixmax-calibration'];
const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'precompute.yml'), 'utf8');
const never = (/^ +([\w|-]+)\) echo "preset \$PRESET never publishes"/m.exec(wf) || ['', ''])[1].split('|');
for (const [name, p] of Object.entries(presets).filter(([, x]) => x.fixedRanges)) {
  const ranges = loadFixedRanges(p.fixedRanges, T6.spotKey(T6.normalizeParams(p.spot)));
  const pins = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'tools', p.pinTerms), 'utf8')).groups;
  check(`${name}: ranges for every group's pinned terminal`, p.group.split(',').every((g) => ranges[pins[g.trim()]]));
  check(`${name}: no round average, and the workflow never publishes it`, !p.roundAverage && never.includes(name));
}
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
