'use strict';
// Round queue for the calibration rounds (QUEUE-PLAN.md). The queue file (queue/rounds.json, or a test file) lists rounds in order;
// each entry has an id, the full set of Precompute inputs and a counts flag (a jump round never counts toward convergence). The
// "Queue" job at the end of .github/workflows/precompute.yml runs this tool, commits the updated file and dispatches the next round.
//
//   node tools/queue/queue.js validate <queue file>
//   node tools/queue/queue.js start <queue file> --decision <out.json>
//       first pending entry: action dispatch (or end when none is pending, or stop when an entry is still dispatched).
//   node tools/queue/queue.js after <queue file> --entry <id> --run <run id> --checks <checks.json|missing> --decision <out.json>
//       records the round's result in the entry, then decides: stop (failed stage, floor alarm, check error, stop rule alarm),
//       converged (the queue's stop rule passed on two counting rounds in a row), dispatch (the next pending entry), or end.
//   node tools/queue/queue.js inputs <decision.json>     prints the gh workflow run -f arguments of the decision's entry, one per line
//   node tools/queue/queue.js refuse <queue file> --decision <decision.json> --reason <text>
//       a dispatch the queue job could not carry out: the entry goes back to pending and the decision becomes stop.
// The queue file is rewritten in place (state fields only). Exit 0 when a decision was written, 1 on a bad file or arguments.
//
// Queue settings: dataTag (release tag of every entry; a test queue must not use "data"), stopRule ("record" = the stop rule of
// record, PLAN.md 4.3; "v2" = stop-rule-v2-proposal.md), alphaDefault and alphaOnOvershoot (an entry with alpha "auto" takes
// alphaOnOvershoot when the previous round's stop rule set the overshoot flag, else alphaDefault; stop-rule.js prints "next round
// alpha 0.35" on that flag), history (folder of the stop files the checks need), branch (the ref the rounds run from).
const fs = require('fs');

const INPUTS = ['job', 'preset', 'flops', 'shards', 'threads', 'budget', 'start', 'maxSeconds', 'limit', 'force', 'damp', 'alpha', 'floor', 'fresh', 'publish', 'avgStart', 'tag'];
const REQUIRED = ['job', 'preset', 'flops', 'shards', 'threads', 'budget', 'start', 'maxSeconds', 'limit', 'force', 'damp', 'alpha', 'floor', 'fresh', 'publish', 'tag'];

function validate(q) {
  const errs = [];
  if (!q || !Array.isArray(q.entries) || !q.entries.length) return ['the queue has no entries'];
  if (!['record', 'v2'].includes(q.stopRule)) errs.push('stopRule must be "record" or "v2"');
  if (!q.dataTag || typeof q.dataTag !== 'string') errs.push('dataTag is required');
  if (q.test === true && q.dataTag === 'data') errs.push('a test queue must not use the release tag "data"');
  if (!q.branch) errs.push('branch is required');
  if (!q.history) errs.push('history is required');
  for (const k of ['alphaDefault', 'alphaOnOvershoot']) if (!(Number(q[k]) > 0 && Number(q[k]) <= 1)) errs.push(`${k} must be a number in (0, 1]`);
  const ids = new Set();
  q.entries.forEach((e, i) => {
    const at = `entry ${i + 1} (${e.id})`;
    if (!e.id || !/^[\w.-]+$/.test(e.id)) errs.push(`${at}: id must be letters, digits, dot, dash or underscore`);
    if (ids.has(e.id)) errs.push(`${at}: duplicate id`);
    ids.add(e.id);
    if (typeof e.counts !== 'boolean') errs.push(`${at}: counts must be true or false`);
    if (!e.inputs) { errs.push(`${at}: inputs missing`); return; }
    for (const k of REQUIRED) if (e.inputs[k] === undefined || e.inputs[k] === null) errs.push(`${at}: input ${k} missing`);
    for (const k of Object.keys(e.inputs)) if (!INPUTS.includes(k)) errs.push(`${at}: unknown input ${k}`);
    if (e.inputs.tag !== q.dataTag) errs.push(`${at}: tag ${e.inputs.tag}, the queue's dataTag is ${q.dataTag}`);
    if (e.inputs.job !== 'sixmax-calibration') errs.push(`${at}: job must be sixmax-calibration`);
    const a = String(e.inputs.alpha);
    if (a !== 'auto' && !(Number(a) > 0 && Number(a) <= 1)) errs.push(`${at}: alpha must be auto or a number in (0, 1]`);
    if (e.counts === false && a !== '1') errs.push(`${at}: a jump round (counts false) runs at alpha 1`);
    if (e.inputs.avgStart && !/^\d+-\d+(:preset|:rounds)?$/.test(e.inputs.avgStart)) errs.push(`${at}: avgStart must look like 6-10 or 6-10:preset`);
    if (e.inputs.avgStart && e.counts !== false) errs.push(`${at}: a round from an averaged start table is a jump round (counts false)`);
    if (e.status && !['pending', 'dispatched', 'done', 'failed', 'stopped', 'waived'].includes(e.status)) errs.push(`${at}: unknown status ${e.status}`);
    // waived: a failed round the owner decided to build on. It keeps its result; the reason goes in waiver. It never counts
    // toward convergence (only done entries do) and does not halt start().
    if (e.status === 'waived' && !(typeof e.waiver === 'string' && e.waiver.trim() && e.result)) errs.push(`${at}: a waived entry needs its result and a waiver text`);
  });
  return errs;
}

const statusOf = (e) => e.status || 'pending';
const passOf = (q, r) => (q.stopRule === 'v2' ? !!r.v2Pass : !!r.pass);

// Alpha of the entry when it is dispatched. Pure.
function alphaFor(q, entry, prevDone) {
  const a = String(entry.inputs.alpha);
  if (a !== 'auto') return a;
  return prevDone && prevDone.result && prevDone.result.overshoot ? String(q.alphaOnOvershoot) : String(q.alphaDefault);
}

function dispatchDecision(q, why) {
  const idx = q.entries.findIndex((e) => statusOf(e) === 'pending');
  if (idx < 0) return { action: 'end', reason: `${why}; no pending entry left: the queue has ended without convergence` };
  const entry = q.entries[idx];
  const prevDone = q.entries.slice(0, idx).reverse().find((e) => statusOf(e) === 'done');
  const alpha = alphaFor(q, entry, prevDone);
  return { action: 'dispatch', reason: why, entry: entry.id, inputs: { ...entry.inputs, alpha }, alphaWhy: String(entry.inputs.alpha) === 'auto' ? (prevDone && prevDone.result && prevDone.result.overshoot ? `overshoot flag on ${prevDone.id}` : 'no overshoot flag: alphaDefault') : 'entry alpha' };
}

function start(q) {
  const busy = q.entries.find((e) => statusOf(e) === 'dispatched');
  if (busy) return { action: 'stop', reason: `entry ${busy.id} is still marked dispatched (run ${busy.runId || 'unknown'}): a round may be running; refusing to start a second one` };
  const halted = q.entries.find((e) => ['failed', 'stopped'].includes(statusOf(e)));
  if (halted) return { action: 'stop', reason: `entry ${halted.id} is ${statusOf(halted)}: fix the cause and set its status (or the next one's) back to pending before starting again` };
  return dispatchDecision(q, 'queue started');
}

// Records the round of entry id and decides. checks: the parsed checks.json or null (missing: the checks did not run). Pure apart
// from changing q.
function after(q, id, runId, checks, now = new Date().toISOString()) {
  const i = q.entries.findIndex((e) => e.id === id);
  if (i < 0) return { action: 'stop', reason: `entry ${id} is not in the queue file` };
  const e = q.entries[i];
  e.runId = runId; e.finishedAt = now;
  if (!checks) { e.status = 'failed'; e.result = { failures: ['the round checks did not run or wrote no checks.json'] }; return { action: 'stop', reason: `${id}: check error, the round checks wrote no result`, entry: id }; }
  const s = checks.stop || {};
  e.result = { round: checks.round, table: checks.table ? checks.table.version : null, failures: checks.failures, stopApplicable: !!s.applicable, stopExit: s.exit === undefined ? null : s.exit,
    pass: s.pass === undefined ? null : s.pass, v2Pass: s.v2Pass === undefined ? null : s.v2Pass, overshoot: !!s.overshoot, jump: !!s.jump, alpha: checks.table ? checks.table.alpha : null };
  if (!checks.ok) { e.status = 'failed'; return { action: 'stop', reason: `${id}: ${checks.failures.join('; ')}`, entry: id }; }
  e.status = 'done';
  if (!e.counts) return dispatchDecision(q, `${id} done (jump round, does not count)`);
  if (!s.applicable) { e.status = 'failed'; return { action: 'stop', reason: `${id}: a counting round without a stop rule verdict (${s.reason || 'not applicable'})`, entry: id }; }
  const passNow = passOf(q, e.result);
  const prev = q.entries.slice(0, i).reverse().find((x) => statusOf(x) === 'done');
  const sameAlpha = prev && prev.result && String(prev.result.alpha) === String(e.result.alpha);
  if (passNow && prev && prev.counts && prev.result && passOf(q, prev.result) && (q.stopRule !== 'v2' || sameAlpha)) {
    for (const x of q.entries.slice(i + 1)) if (statusOf(x) === 'pending') x.status = 'stopped';
    return { action: 'converged', reason: `the ${q.stopRule === 'v2' ? 'v2 stop rule (proposal)' : 'stop rule of record'} passed on ${prev.id} and ${id}, two counting rounds in a row: the queue stops`, entry: id };
  }
  return dispatchDecision(q, `${id} done, stop rule ${q.stopRule}: ${passNow ? 'pass (first of two)' : 'continue'}`);
}

function issueText(q, d, file) {
  const title = d.action === 'converged' ? `Queue ${q.name}: converged at ${d.entry}` : d.action === 'end' ? `Queue ${q.name}: ended without convergence` : `Queue ${q.name}: stopped${d.entry ? ` at ${d.entry}` : ''}`;
  const rows = q.entries.map((e) => `| ${e.id} | ${e.counts ? 'yes' : 'no'} | ${statusOf(e)} | ${e.runId || ''} | ${e.result ? `${e.result.round ? 'r' + String(e.result.round).padStart(2, '0') : ''} exit ${e.result.stopExit ?? '-'}, record ${e.result.pass ?? '-'}, v2 ${e.result.v2Pass ?? '-'}${e.result.overshoot ? ', overshoot' : ''}` : ''} |`);
  const body = [`Queue file \`${file}\` on branch \`${q.branch}\`, stop rule setting: ${q.stopRule}.`, '', `Decision: ${d.action}. ${d.reason}`, '',
    '| entry | counts | status | run | result |', '| --- | --- | --- | --- | --- |', ...rows, '',
    'The run summary and the artifact round-checks of the last run hold the details. Nothing more is dispatched until someone edits the queue file and starts it again.'].join('\n');
  return { title, body };
}

function main() {
  const [cmd, file] = process.argv.slice(2);
  const argv = process.argv.slice(2);
  const arg = (n) => { const i = argv.indexOf('--' + n); return i < 0 ? undefined : argv[i + 1]; };
  if (cmd === 'inputs') {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const k of INPUTS) if (d.inputs[k] !== undefined && d.inputs[k] !== '') console.log(`${k}=${d.inputs[k]}`);
    return 0;
  }
  const q = JSON.parse(fs.readFileSync(file, 'utf8'));
  const errs = validate(q);
  if (errs.length) { console.error(`queue file ${file}:\n  ${errs.join('\n  ')}`); return 1; }
  if (cmd === 'validate') { console.log(`${file}: ${q.entries.length} entries, valid`); return 0; }
  if (cmd === 'refuse') {
    // A dispatch decision that the queue job could not carry out (another run active, release backup or served-data check failed):
    // the entry goes back to pending, the decision becomes stop.
    const dfile = arg('decision'), d0 = JSON.parse(fs.readFileSync(dfile, 'utf8'));
    const e = q.entries.find((x) => x.id === d0.entry);
    if (e && statusOf(e) === 'dispatched') { e.status = 'pending'; delete e.dispatchedAt; delete e.alphaUsed; }
    const d = { action: 'stop', reason: `not dispatched ${d0.entry}: ${arg('reason')}`, entry: d0.entry, previous: d0.reason };
    d.issue = issueText(q, d, file);
    fs.writeFileSync(file, JSON.stringify(q, null, 2) + '\n');
    fs.writeFileSync(dfile, JSON.stringify(d, null, 1));
    console.log(`stop: ${d.reason}`);
    return 0;
  }
  let d;
  if (cmd === 'start') d = start(q);
  else if (cmd === 'after') {
    const cf = arg('checks');
    const checks = cf && fs.existsSync(cf) ? JSON.parse(fs.readFileSync(cf, 'utf8')) : null;
    d = after(q, arg('entry'), arg('run'), checks);
  } else { console.error('usage: queue.js validate|start|after|inputs ...'); return 1; }
  if (d.action === 'dispatch') { const e = q.entries.find((x) => x.id === d.entry); e.status = 'dispatched'; e.dispatchedAt = new Date().toISOString(); e.alphaUsed = d.inputs.alpha; }
  d.issue = d.action === 'dispatch' ? null : issueText(q, d, file);
  fs.writeFileSync(file, JSON.stringify(q, null, 2) + '\n');
  fs.writeFileSync(arg('decision'), JSON.stringify(d, null, 1));
  console.log(`${d.action}: ${d.reason}${d.entry ? ` (${d.entry})` : ''}`);
  return 0;
}

module.exports = { validate, start, after, alphaFor, issueText, INPUTS };
if (require.main === module) process.exit(main());
