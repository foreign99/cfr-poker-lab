'use strict';
// Tests for the round queue (tools/queue/queue.js) and the pure parts of the round checks (tools/queue/round-checks.js).
// Run: node tools/queue/queue.test.js   (exit 1 on a failure). No solve, no network.
const fs = require('fs');
const path = require('path');
const Q = require('./queue');
const C = require('./round-checks');

let fails = 0;
const check = (name, ok, info = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) fails++; };
const base = { job: 'sixmax-calibration', preset: 'queue-test', flops: '20', shards: '2', threads: '4', budget: '30', start: 'calibrated', maxSeconds: '60', limit: '0', force: 'false', damp: 'true', alpha: '1', floor: '0.002', fresh: 'false', publish: 'true', tag: 'queue-test' };
const mkQ = (entries, o = {}) => ({ name: 't', test: true, dataTag: 'queue-test', branch: 'queue', history: 'queue/history/x', stopRule: 'record', alphaDefault: '0.35', alphaOnOvershoot: '0.35', entries, ...o });
const E = (id, counts, inputs = {}) => ({ id, counts, inputs: { ...base, ...(counts ? { alpha: 'auto' } : {}), ...inputs } });
const okChecks = (stop) => ({ ok: true, failures: [], round: 5, table: { version: 'v', alpha: 0.35 }, stop: { applicable: true, exit: 2, pass: false, v2Pass: false, overshoot: false, ...stop } });

// ---- validate ----
check('validate: a good queue has no errors', Q.validate(mkQ([E('a', false), E('b', true)])).length === 0, Q.validate(mkQ([E('a', false), E('b', true)])).join('; '));
check('validate: a test queue on tag data is refused', Q.validate(mkQ([E('a', false, { tag: 'data' })], { dataTag: 'data' })).some((x) => /must not use the release tag "data"/.test(x)));
check('validate: entry tag must equal dataTag', Q.validate(mkQ([E('a', false, { tag: 'data' })])).some((x) => /tag data, the queue's dataTag/.test(x)));
check('validate: a jump round must run at alpha 1', Q.validate(mkQ([E('a', false, { alpha: '0.5' })])).some((x) => /jump round/.test(x)));
check('validate: an averaged start must be a jump round', Q.validate(mkQ([E('a', true, { avgStart: '6-10' })])).some((x) => /averaged start table is a jump round/.test(x)));
check('validate: unknown input, missing input, duplicate id and bad stopRule are refused', (() => {
  const q = mkQ([E('a', false, { bogus: 1 }), { id: 'a', counts: true, inputs: { ...base, alpha: 'auto', floor: undefined } }], { stopRule: 'maybe' });
  const errs = Q.validate(q);
  return errs.some((x) => /unknown input bogus/.test(x)) && errs.some((x) => /input floor missing/.test(x)) && errs.some((x) => /duplicate id/.test(x)) && errs.some((x) => /stopRule/.test(x));
})());

// ---- start ----
{
  const q = mkQ([E('a', false), E('b', true)]);
  const d = Q.start(q);
  check('start: dispatches the first pending entry with its inputs', d.action === 'dispatch' && d.entry === 'a' && d.inputs.alpha === '1');
  q.entries[0].status = 'dispatched';
  check('start: refuses while an entry is still dispatched', Q.start(q).action === 'stop');
  q.entries[0].status = 'failed';
  check('start: refuses after a failed entry', Q.start(q).action === 'stop');
}

// ---- after: the decision rules ----
{
  const q = mkQ([E('a', false), E('b', true), E('c', true), E('d', true)]);
  q.entries[0].status = 'dispatched';
  const d1 = Q.after(q, 'a', '1', okChecks({ exit: 0, pass: true, overshoot: true }));
  check('after: a jump round that passes still does not count; the next entry is dispatched', d1.action === 'dispatch' && d1.entry === 'b' && q.entries[0].status === 'done');
  check('after: alpha auto after an overshoot flag takes alphaOnOvershoot', d1.inputs.alpha === '0.35' && /overshoot/.test(d1.alphaWhy));
  q.entries[1].status = 'dispatched';
  const d2 = Q.after(q, 'b', '2', okChecks({ exit: 0, pass: true }));
  check('after: first counting pass advances (one of two)', d2.action === 'dispatch' && d2.entry === 'c' && /first of two/.test(d2.reason));
  q.entries[2].status = 'dispatched';
  const d3 = Q.after(q, 'c', '3', okChecks({ exit: 0, pass: true }));
  check('after: two counting passes in a row converge and stop the queue; later entries are marked stopped', d3.action === 'converged' && q.entries[3].status === 'stopped');
}
{
  const q = mkQ([E('a', true), E('b', true)]);
  q.entries[0].status = 'dispatched';
  const d = Q.after(q, 'a', '1', okChecks({ exit: 2 }));
  check('after: stop rule exit 2 (continue) advances', d.action === 'dispatch' && d.entry === 'b');
  q.entries[1].status = 'dispatched';
  const d2 = Q.after(q, 'b', '2', okChecks({ exit: 2 }));
  check('after: no pending entry left ends the queue', d2.action === 'end');
}
{
  const q = mkQ([E('a', true), E('b', true)]);
  const d = Q.after(q, 'a', '1', { ok: false, failures: ['stage merge: failure'], stop: {} });
  check('after: a failed check stops the queue and marks the entry failed', d.action === 'stop' && q.entries[0].status === 'failed' && /merge/.test(d.reason) && q.entries[1].status === undefined);
  const q2 = mkQ([E('a', true)]);
  check('after: missing checks.json stops (check error)', Q.after(q2, 'a', '1', null).action === 'stop' && q2.entries[0].status === 'failed');
  const q3 = mkQ([E('a', true), E('b', true)]);
  check('after: a counting round with no stop rule verdict stops', Q.after(q3, 'a', '1', { ok: true, failures: [], stop: { applicable: false, reason: 'first damped round' } }).action === 'stop');
}
{
  // v2 setting: decides on v2Pass, and the two passing rounds must share an alpha.
  const q = mkQ([E('a', true), E('b', true), E('c', true)], { stopRule: 'v2' });
  q.entries[0].status = 'dispatched';
  Q.after(q, 'a', '1', { ...okChecks({ exit: 2, pass: false, v2Pass: true }), table: { version: 'v', alpha: 0.2 } });
  q.entries[1].status = 'dispatched';
  const d = Q.after(q, 'b', '2', { ...okChecks({ exit: 2, pass: false, v2Pass: true }), table: { version: 'v', alpha: 0.35 } });
  check('after (v2): two v2 passes at different alphas do not converge', d.action === 'dispatch');
  q.entries[2].status = 'dispatched';
  const d2 = Q.after(q, 'c', '3', { ...okChecks({ exit: 2, pass: false, v2Pass: true }), table: { version: 'v', alpha: 0.35 } });
  check('after (v2): two v2 passes at the same alpha converge even when the rule of record fails', d2.action === 'converged');
}
check('alphaFor: a number stays as given; auto without overshoot takes alphaDefault', Q.alphaFor(mkQ([]), E('x', true, { alpha: '0.2' }), null) === '0.2' && Q.alphaFor(mkQ([], { alphaDefault: '0.2' }), E('x', true), { result: { overshoot: false } }) === '0.2');
check('issueText: names the decision and every entry', (() => { const q = mkQ([E('a', true)]); const t = Q.issueText(q, { action: 'stop', reason: 'x', entry: 'a' }, 'f'); return /stopped at a/.test(t.title) && /\| a \| yes \|/.test(t.body); })());

// ---- round checks, pure parts ----
check('stageCheck: all success with publish passes', C.stageCheck({ plan: 'success', build: 'success', shard: 'success', merge: 'success', publish: 'success' }, true).length === 0);
check('stageCheck: publish off expects publish skipped', C.stageCheck({ plan: 'success', build: 'success', shard: 'success', merge: 'success', publish: 'skipped' }, false).length === 0
  && C.stageCheck({ plan: 'success', build: 'success', shard: 'success', merge: 'success', publish: 'success' }, false).length === 1);
check('stageCheck: a failed shard or merge is reported', C.stageCheck({ plan: 'success', build: 'success', shard: 'failure', merge: 'skipped', publish: 'skipped' }, true).length === 3);
{
  const b = ['a1  reports/x.json', 'b1  realization-samples/k1/t/b.json', 'c1  realization-samples/other/t/b.json', 'd1  realization-samples/other/t/c.json'];
  const n = ['a1  reports/x.json', 'b2  realization-samples/k1/t/b.json', 'e1  realization-samples/k1/damped/r05.json', 'c2  realization-samples/other/t/b.json', 'f1  realization-samples/new/t/b.json'];
  const r = C.compareOutside(b, n, 'k1');
  check('compareOutside: changed, removed and added files outside the key are listed; inside the key only counted', r.outside.length === 3 && r.outside.some((x) => x.change === 'changed') && r.outside.some((x) => x.change === 'removed') && r.outside.some((x) => x.change === 'added')
    && r.insideChangedFiles === 2 && r.insideNewDamped.length === 1, JSON.stringify(r));
  check('compareOutside: equal data outside the key gives no difference', C.compareOutside(b, b, 'k1').outside.length === 0);
}
// ---- waived entries: a failed round the owner decided to build on ----
{
  const q = mkQ([E('a', false), E('b', true), E('c', true)]);
  q.entries[0].status = 'done';
  q.entries[1].status = 'failed'; q.entries[1].result = { failures: ['floor: x'] };
  check('start: a failed entry halts the queue', Q.start(q).action === 'stop');
  q.entries[1].status = 'waived';
  check('validate: a waived entry without a waiver text is refused', Q.validate(q).some((x) => /waiver/.test(x)));
  q.entries[1].waiver = 'kept by decision';
  check('validate: a waived entry with its result and a waiver text is valid', Q.validate(q).length === 0, Q.validate(q).join('; '));
  const d = Q.start(q);
  check('start: a waived entry does not halt; the next pending entry is dispatched', d.action === 'dispatch' && d.entry === 'c');
  q.entries[2].status = 'dispatched';
  const d2 = Q.after(q, 'c', '3', okChecks({ exit: 0, pass: true }));
  check('after: a waived entry never counts as the first of two passes', d2.action !== 'converged');
}

// ---- round checks: older samples and pinned terminals ----
{
  const s = (group, terminalKey) => ({ group, terminalKey });
  const r = C.olderGroups({ round: [s('A', 't1'), s('B', 't3')], older: [s('A', 't2'), s('A', 't1'), s('X', 't9')], tableGroups: ['A', 'B'] });
  check('olderGroups: groups measured since dispatch raise no alarm; older samples of another terminal are a note', r.alarms.length === 0 && r.notes.length === 1 && /A also holds older samples of another terminal \(t2\)/.test(r.notes[0]), JSON.stringify(r));
  const r2 = C.olderGroups({ round: [s('A', 't1')], older: [s('B', 't3')], tableGroups: ['A', 'B'] });
  check('olderGroups: a table group with no sample since dispatch is an alarm that says so', r2.alarms.length === 1 && /no sample since dispatch: B$/.test(r2.alarms[0]), JSON.stringify(r2));
  const pins = { file: 'p.json', spotKey: 'k', groups: { A: 't1', B: 't3' } };
  const plan = { spotKey: 'k', pinTerms: 'p.json', terminals: { t1: { group: 'A' }, t3: { group: 'B' } } };
  check('pinCheck: no pin file in the preset checks nothing', C.pinCheck(plan, null, null).length === 0);
  check('pinCheck: a plan on the pins passes', C.pinCheck(plan, 'p.json', pins).length === 0);
  check('pinCheck: a switched terminal is an alarm', C.pinCheck({ ...plan, terminals: { t2: { group: 'A' }, t3: { group: 'B' } } }, 'p.json', pins).length === 1);
  check('pinCheck: a plan that did not record the pin file is an alarm', C.pinCheck({ ...plan, pinTerms: undefined }, 'p.json', pins).length === 1);
}

// ---- the queue files in the repository are valid ----
for (const f of fs.readdirSync(path.join(__dirname, '..', '..', 'queue')).filter((x) => x.endsWith('.json'))) {
  const q = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'queue', f), 'utf8'));
  const errs = Q.validate(q);
  check(`queue/${f}: valid`, errs.length === 0, errs.join('; '));
  if (q.test) check(`queue/${f}: a test queue uses only the queue-test preset and never the tag data`, q.dataTag !== 'data' && q.entries.every((e) => e.inputs.preset === 'queue-test' && e.inputs.tag !== 'data'));
  else check(`queue/${f}: the real queue starts with a jump round at alpha 1`, q.entries[0].counts === false && String(q.entries[0].inputs.alpha) === '1');
}
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
