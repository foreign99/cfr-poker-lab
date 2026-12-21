'use strict';
// After-round checks of a 6-max calibration round, run inside .github/workflows/precompute.yml (job "Round checks") on the data the
// run itself produced, not on a download of the release. They replace the PC script results/flopset2/scripts/after-round.ps1 for
// runs started by the queue (QUEUE-PLAN.md).
//
//   node tools/queue/round-checks.js hash <data dir> <out file>
//       sha1 of every file under <data dir> (reports/, realization-samples/), one "sha1  relative/path" line each, sorted.
//   node tools/queue/round-checks.js check --data <dir> --plan <plan.json> --base-hashes <file> --preset <name> --floor <w>
//       --since <ISO time> --stages <json> --publish true|false --history <dir> --out <dir> [--threads 4]
//       1. stages: plan, build, shard, merge succeeded; publish succeeded (publish true) or was skipped (publish false).
//       2. bookkeeping: the newest damped round of the preset's spot in the data is the plan's table round + 1, its parent the plan's table.
//           The new table holds no seeded start values (lib/start-seed.js).
//       2b. pins: with a preset pinTerms file (lib/term-pins.js), every planned group uses its pinned terminal.
//       2c. reach of the planned four-bet pot terminals, report only (never a failure).
//       3. floor check, "since dispatch" form (results/flopset2/scripts/check-floor-since.js): samples created from --since on.
//          Every table group must have samples since dispatch; groups that also hold older samples of another terminal are noted.
//       4. stop rule of record and v2 (tools/flopset2/stop-rule.js) with the stop files of the two rounds before from --history.
//          A first damped round (no parent) has nothing to compare: the stop rule is not applicable there.
//       5. hash comparison: every file outside realization-samples/<spotKey>/ must be equal to the base (same paths, same sha1).
//       Writes <out>/checks.json, <out>/summary.md and the stop rule's files under <out>/stop/; appends the summary to
//       GITHUB_STEP_SUMMARY. Exit 0 when it ran (the verdict is in checks.json), 1 only when it could not run at all.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const two = (n) => String(n).padStart(2, '0');

function listFiles(dir) {
  const out = [];
  const walk = (rel) => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      const r = rel ? `${rel}/${name}` : name, st = fs.lstatSync(path.join(dir, r));
      if (st.isDirectory()) walk(r); else if (st.isFile()) out.push(r);
    }
  };
  for (const top of ['reports', 'realization-samples']) if (fs.existsSync(path.join(dir, top))) walk(top);
  return out;
}
function hashTree(dir) {
  return listFiles(dir).map((r) => `${crypto.createHash('sha1').update(fs.readFileSync(path.join(dir, r))).digest('hex')}  ${r}`);
}
const parseHashes = (lines) => new Map(lines.filter(Boolean).map((l) => { const i = l.indexOf('  '); return [l.slice(i + 2), l.slice(0, i)]; }));

// 5. Files outside the spot key that differ from the base: added, removed or changed. Pure.
function compareOutside(baseLines, newLines, key) {
  const inKey = (p) => p.startsWith(`realization-samples/${key}/`);
  const a = parseHashes(baseLines), b = parseHashes(newLines);
  const diffs = [];
  for (const [p, h] of a) if (!inKey(p) && b.get(p) !== h) diffs.push({ path: p, change: b.has(p) ? 'changed' : 'removed' });
  for (const p of b.keys()) if (!inKey(p) && !a.has(p)) diffs.push({ path: p, change: 'added' });
  const insideChanged = [...b].filter(([p, h]) => inKey(p) && a.get(p) !== h).map(([p]) => p);
  return { outside: diffs, insideChangedFiles: insideChanged.length, insideNewDamped: insideChanged.filter((p) => /\/damped\/r\d+\.json$/.test(p)) };
}

// 1. Stage results. stages: { plan, build, shard, merge, publish } as GitHub reports them (success, failure, cancelled, skipped). Pure.
function stageCheck(stages, publish) {
  const fails = [];
  for (const s of ['plan', 'build', 'shard', 'merge']) if (stages[s] !== 'success') fails.push(`${s}: ${stages[s] || 'unknown'}`);
  if (publish && stages.publish !== 'success') fails.push(`publish: ${stages.publish || 'unknown'} (publish was requested)`);
  if (!publish && stages.publish !== 'skipped') fails.push(`publish: ${stages.publish || 'unknown'} (publish was off, expected skipped)`);
  return fails;
}

// 3a. Table groups and older samples. round, older: samples ({ group, terminalKey }) created since dispatch and before it.
// Alarm: a table group with no sample since dispatch (the round did not measure it; it only holds older samples, or none).
// Note, not an alarm: a group measured this round that also holds older samples of another terminal (a line it measured
// before, kept on disk; the damp step reads only the plan's terminals). Pure.
function olderGroups({ round, older, tableGroups }) {
  const now = new Map();
  for (const s of round) { if (!now.has(s.group)) now.set(s.group, new Set()); now.get(s.group).add(s.terminalKey); }
  const unmeasured = tableGroups.filter((g) => !now.has(g)).sort();
  const alarms = unmeasured.length ? [`table groups with no sample since dispatch: ${unmeasured.join(', ')}`] : [];
  const other = new Map();
  for (const s of older) if (now.has(s.group) && !now.get(s.group).has(s.terminalKey)) { if (!other.has(s.group)) other.set(s.group, new Set()); other.get(s.group).add(s.terminalKey); }
  const notes = [...other.keys()].sort().map((g) => `note: ${g} also holds older samples of another terminal (${[...other.get(g)].join(', ')})`);
  return { alarms, notes };
}

// 3. Floor check since the run started (port of results/flopset2/scripts/check-floor-since.js). Returns { alarms, lines }.
function floorCheck({ dir, key, since, floor }) {
  const RZ = require(path.join(ROOT, 'lib', 'realization'));
  const { N, className, classOf, parseCard } = require(path.join(ROOT, 'lib', 'equity'));
  const t0 = Date.parse(since);
  if (!Number.isFinite(t0)) throw new Error(`--since ${since} is not a time`);
  const samples = RZ.loadSamples(key, { dir });
  const round = samples.filter((s) => s.group && Date.parse(s.createdAt) >= t0);
  const older = samples.filter((s) => s.group && !(Date.parse(s.createdAt) >= t0));
  const D = RZ.loadDampedTable(key, { dir });
  const alarms = [], lines = [];
  if (!D) return { alarms: ['no damped table in the data'], lines };
  const wrongFloor = round.filter((s) => s.floor !== floor).length;
  lines.push(`${round.length} samples since ${since}, ${wrongFloor} without floor ${floor}; ${older.length} older samples; table ${D.version}`);
  if (!round.length) alarms.push('no samples of this round');
  if (wrongFloor) alarms.push(`${wrongFloor} samples without floor ${floor}`);
  const og = olderGroups({ round, older, tableGroups: Object.keys(D.groups) });
  alarms.push(...og.alarms);
  lines.push(...og.notes);
  const byGroup = new Map();
  for (const s of round) { if (!byGroup.has(s.group)) byGroup.set(s.group, []); byGroup.get(s.group).push(s); }
  const notInD = [...byGroup.keys()].filter((g) => !D.groups[g]);
  if (notInD.length) alarms.push(`round groups missing from the table: ${notInD.join(', ')}`);
  let total = 0;
  for (const [g, list] of byGroup) {
    const t = D.groups[g];
    if (!t) continue;
    for (const pos of [t.ip, t.oop]) {
      const seen = new Uint8Array(N);
      for (const s of list) for (const combo of Object.keys(s.ev[pos] || {})) seen[classOf(parseCard(combo.slice(0, 2)), parseCard(combo.slice(2, 4)))] = 1;
      const stale = [];
      for (let c = 0; c < N; c++) if (t[pos + 'meas'] && t[pos + 'meas'][c] && !seen[c]) stale.push(className(c));
      total += stale.length;
      if (stale.length) lines.push(`${g} ${pos}: ${stale.length} stale (${stale.slice(0, 8).join(' ')})`);
    }
  }
  lines.push(`round groups ${byGroup.size}, table groups ${Object.keys(D.groups).length}, stale classes ${total}`);
  if (total) alarms.push(`${total} stale classes left`);
  return { alarms, lines };
}

// 2b. Pinned terminals (lib/term-pins.js): with a preset pinTerms file, every planned group must use its pinned terminal and the
// plan must record that file. Returns alarm strings; none when the preset pins nothing. pins: loaded pin file or null.
function pinCheck(plan, presetPinTerms, pins) {
  if (!presetPinTerms) return [];
  const TP = require(path.join(ROOT, 'lib', 'term-pins'));
  const out = [];
  if (plan.pinTerms !== presetPinTerms) out.push(`the plan records pin file ${plan.pinTerms || 'none'}, the preset names ${presetPinTerms}`);
  if (plan.spotKey && pins.spotKey !== plan.spotKey) out.push(`pin file ${presetPinTerms} is for spot ${pins.spotKey}, the plan for ${plan.spotKey}`);
  for (const a of TP.planAgainstPins(plan.terminals, pins, plan.excludeGroups || [])) out.push(a);
  return out;
}

// 2c. Reach (percent of deals) of each planned four-bet pot terminal and the ones under REACH_LOW_PCT. Report only. Pure.
const REACH_LOW_PCT = 0.0033;
function fourBetReach(plan) {
  const rows = Object.entries(plan.terminals || {}).filter(([, t]) => /^4BP /.test(t.group || '')).map(([key, t]) => ({ group: t.group, key, reachPct: +(100 * (t.mass || 0)).toFixed(5) }))
    .sort((a, b) => a.reachPct - b.reachPct);
  return { limitPct: REACH_LOW_PCT, rows, low: rows.filter((r) => r.reachPct < REACH_LOW_PCT).map((r) => r.group) };
}

// 4. Stop rule of record and v2 for round k. Returns { applicable, exit, pass, v2Pass, overshoot, jump, converged, v2Converged, alarms, line, file }.
function stopRule({ dataDir, k, preset, history, out, threads }) {
  if (k <= 1) return { applicable: false, reason: 'first damped round of the spot: no earlier table to compare with' };
  const dir = path.join(out, 'stop');
  fs.mkdirSync(dir, { recursive: true });
  for (const j of [k - 1, k - 2]) { const f = path.join(history, `stop-r${two(j)}.json`); if (fs.existsSync(f)) fs.copyFileSync(f, path.join(dir, `stop-r${two(j)}.json`)); }
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'flopset2', 'stop-rule.js'), path.join(dataDir, 'realization-samples'), String(k), '--preset', preset, '--engine', ROOT, '--threads', String(threads), '--out', dir],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const log = `${r.stdout || ''}${r.stderr || ''}`;
  fs.writeFileSync(path.join(out, 'stop-rule.log'), log);
  const file = path.join(dir, `stop-r${two(k)}.json`);
  if (!fs.existsSync(file)) return { applicable: true, exit: r.status, error: `stop rule wrote no result (exit ${r.status}): ${log.trim().split('\n').slice(-3).join(' | ')}` };
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { applicable: true, exit: r.status, pass: s.pass, v2Pass: !!(s.v2 && s.v2.pass), overshoot: s.overshoot, jump: s.jump, converged: s.converged, v2Converged: !!(s.v2 && s.v2.converged),
    alarms: s.alarms, alpha: s.alpha, line: log.trim().split('\n').filter((l) => /^(A lag|B look-ahead|v2 |round )/.test(l)).join('\n'), file: path.relative(out, file).replace(/\\/g, '/') };
}

function newestRound(dir, key) {
  const d = path.join(dir, 'realization-samples', key, 'damped');
  if (!fs.existsSync(d)) return 0;
  return Math.max(0, ...fs.readdirSync(d).map((f) => /^r(\d+)\.json$/.exec(f)).filter(Boolean).map((m) => +m[1]));
}

function runChecks(o) {
  const res = { createdAt: new Date().toISOString(), preset: o.preset, failures: [] };
  const fail = (what) => res.failures.push(what);
  res.stages = o.stages;
  for (const f of stageCheck(o.stages, o.publish)) fail(`stage ${f}`);
  if (!o.dataOk) { fail('no data from the run (merge or publish artifact missing)'); return res; }
  const six = require(path.join(ROOT, 'engines', 'sixmax-preflop'));
  const RZ = require(path.join(ROOT, 'lib', 'realization'));
  const presets = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools', 'presets.json'), 'utf8'))['sixmax-calibration'];
  const P = six.normalizeParams(presets[o.preset].spot), key = six.spotKey(P);
  res.spotKey = key;
  const plan = JSON.parse(fs.readFileSync(o.plan, 'utf8'));
  const k = newestRound(o.data, key);
  res.round = k;
  const samplesDir = path.join(o.data, 'realization-samples');
  // 2. bookkeeping
  const D = RZ.loadDampedTable(key, { dir: samplesDir });
  res.table = D ? { version: D.version, round: D.damped.round, alpha: D.damped.alpha, parent: D.damped.parent } : null;
  res.planTable = plan.table;
  if (!D) fail('no damped table in the run\'s data');
  else {
    if (plan.table.round + 1 !== k) fail(`bookkeeping: newest damped round r${two(k)}, the plan used round ${plan.table.round}`);
    if ((D.damped.parent || null) !== (plan.table.version || null)) fail(`bookkeeping: r${two(k)} parent ${D.damped.parent}, the plan used ${plan.table.version}`);
    const seedLeft = require(path.join(ROOT, 'lib', 'start-seed')).seededGroups(D);
    if (seedLeft.length) fail(`bookkeeping: r${two(k)} still holds seeded start values in ${seedLeft.join(', ')}`);
  }
  // 2c. reach of the planned four-bet pot terminals (report only, never a failure): a group whose pinned line has almost no reach is
  // measured on floor weights only, which gave noise at r04 (results/flopset2/4bp15/PLAN.md).
  res.reach = fourBetReach(plan);
  // 2b. pinned terminals
  try {
    const pinFile = presets[o.preset].pinTerms || null;
    const pins = pinFile ? require(path.join(ROOT, 'lib', 'term-pins')).loadPins(pinFile) : null;
    res.pins = { file: pinFile, alarms: pinCheck(plan, pinFile, pins) };
    for (const a of res.pins.alarms) fail(`pin: ${a}`);
  } catch (e) { fail(`pin check error: ${e.message}`); }
  // 3. floor
  try { res.floor = floorCheck({ dir: samplesDir, key, since: o.since, floor: o.floor }); for (const a of res.floor.alarms) fail(`floor: ${a}`); } catch (e) { fail(`floor check error: ${e.message}`); }
  // 4. stop rule
  try {
    res.stop = stopRule({ dataDir: o.data, k, preset: o.preset, history: o.history, out: o.out, threads: o.threads });
    if (res.stop.error) fail(`stop rule error: ${res.stop.error}`);
    else if (res.stop.applicable && res.stop.exit === 1) fail(`stop rule alarm: ${(res.stop.alarms || []).join('; ') || 'exit 1'}`);
    else if (res.stop.applicable && ![0, 2].includes(res.stop.exit)) fail(`stop rule exit ${res.stop.exit}`);
  } catch (e) { fail(`stop rule error: ${e.message}`); }
  // 5. hashes outside the key
  try {
    const base = fs.readFileSync(o.baseHashes, 'utf8').split('\n');
    res.hashes = compareOutside(base, hashTree(o.data), key);
    if (res.hashes.outside.length) fail(`${res.hashes.outside.length} file(s) outside ${key} differ from the data the run started from`);
  } catch (e) { fail(`hash comparison error: ${e.message}`); }
  return res;
}

function summaryMd(res) {
  const s = res.stop || {};
  const rows = [
    '### Round checks', '',
    `Round r${two(res.round || 0)} of ${res.spotKey || '?'} (preset ${res.preset}), table ${res.table ? res.table.version : 'none'}, parent ${res.table ? res.table.parent : '-'}.`, '',
    `| check | result |`, `| --- | --- |`,
    `| stages | ${Object.entries(res.stages || {}).map(([k, v]) => `${k} ${v}`).join(', ')} |`,
    `| pinned terminals | ${!res.pins ? 'not run' : !res.pins.file ? 'none in the preset' : res.pins.alarms.length ? 'ALARM: ' + res.pins.alarms.join('; ') : `all as ${res.pins.file}`} |`,
    `| four-bet reach (report only) | ${!res.reach ? 'not run' : !res.reach.rows.length ? 'no four-bet group planned' : res.reach.low.length ? `under ${res.reach.limitPct}% of deals: ${res.reach.low.join(', ')}` : `all ${res.reach.rows.length} at or over ${res.reach.limitPct}% of deals (lowest ${res.reach.rows[0].group} ${res.reach.rows[0].reachPct}%)`} |`,
    `| floor (since dispatch) | ${res.floor ? (res.floor.alarms.length ? 'ALARM: ' + res.floor.alarms.join('; ') : 'no alarm') : 'not run'} |`,
    `| stop rule of record | ${!s.applicable ? (s.reason || 'not run') : s.error ? 'ERROR' : `exit ${s.exit} (${s.pass ? 'pass' : 'fail'})${s.overshoot ? ', overshoot' : ''}${s.jump ? ', jump round' : ''}`} |`,
    `| stop rule v2 (proposal) | ${s.applicable && !s.error ? (s.v2Pass ? 'pass' : 'fail') : '-'} |`,
    `| files outside the key | ${res.hashes ? `${res.hashes.outside.length} differ` : 'not run'} |`, '',
    res.failures.length ? `Failures: ${res.failures.join('; ')}` : 'No failures.', '',
  ];
  if (res.floor) rows.push('Floor check:', '', '```', ...res.floor.lines, '```', '');
  if (s.line) rows.push('Stop rule:', '', '```', s.line, '```', '');
  if (res.hashes && res.hashes.outside.length) rows.push('Outside the key:', '', ...res.hashes.outside.slice(0, 30).map((d) => `- ${d.change} ${d.path}`), '');
  return rows.join('\n');
}

function main() {
  const argv = process.argv.slice(2);
  const arg = (n, d) => { const i = argv.indexOf('--' + n); return i < 0 ? d : argv[i + 1]; };
  if (argv[0] === 'hash') { fs.writeFileSync(argv[2], hashTree(path.resolve(argv[1])).join('\n') + '\n'); return 0; }
  if (argv[0] !== 'check') throw new Error('usage: round-checks.js hash <dir> <out> | check --data ...');
  const out = path.resolve(arg('out', 'checks'));
  fs.mkdirSync(out, { recursive: true });
  const data = path.resolve(arg('data'));
  let res;
  try {
    res = runChecks({ data, dataOk: fs.existsSync(path.join(data, 'realization-samples')), plan: arg('plan'), baseHashes: arg('base-hashes'), preset: arg('preset'), floor: Number(arg('floor')),
      since: arg('since'), stages: JSON.parse(arg('stages')), publish: arg('publish') === 'true', history: path.resolve(arg('history', 'queue/history')), out, threads: Number(arg('threads', 4)) });
  } catch (e) {
    res = { createdAt: new Date().toISOString(), preset: arg('preset'), failures: [`check error: ${e.message}`], error: String(e.stack || e) };
  }
  res.ok = res.failures.length === 0;
  fs.writeFileSync(path.join(out, 'checks.json'), JSON.stringify(res, null, 1));
  const md = summaryMd(res);
  fs.writeFileSync(path.join(out, 'summary.md'), md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  console.log(md);
  return 0;
}

module.exports = { compareOutside, stageCheck, floorCheck, olderGroups, pinCheck, fourBetReach, hashTree, summaryMd };
if (require.main === module) { try { process.exit(main()); } catch (e) { console.error(`round-checks: ${e.message || e}`); process.exit(1); } }
