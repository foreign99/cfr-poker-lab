'use strict';
// Learn-as-you-browse realization calibration for the heads-up preflop engine.
//
// Samples: one file per (spot, flop terminal, board), written after each postflop solve that started from a
// hu-preflop flop terminal (UI "Solve flop", idle filler, tools/calibrate-hu.js):
//   cache/realization-samples/<spotKey>/<sha1(terminalKey)[0..12]>/<board>.json
//   { terminalKey, board, pot, rangesHash, ranges, createdAt, ev: { SB: {combo: ev}, BB: {...} }, eq: { SB, BB } }
// ev = combo's EV at the flop root (bb won from this point, = its share of the pot), eq = its equity on that
// board vs the opponent's range.
//
// buildTable() turns the samples of a spot into the rTable that engines/hu-preflop reads:
//   R(class) = sum(w * EV) / sum(w * pot * eq), w = texture-group weight x recency weight,
//   then R = m * Rmeasured + (1 - m) * Rflat, m = n / (n + 5), clamped to [0.2, 3].
//
// 6-max (engines/sixmax-preflop): samples also carry group ('SRP BTN vs BB', IP first), oop and ip. buildGroupTable()
// pools the samples of all terminals of a group (one per terminal and board) into one R per class for IP and OOP.
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { N, COMBOS, classOf, className, parseCard, comboName, eval7 } = require('./equity');
const { sha1, files } = require('./platform');
const B = require('./realization-balanced');
const S = require('./realization-shrink');
const G = require('./realization-guard');
const A = require('./round-average');

const SAMPLES_DIR = process.env.REALIZATION_SAMPLES_DIR || path.join(__dirname, '..', 'cache', 'realization-samples');
const DAMPED_GROUP = 'damped table'; // value of the "group" field in damped files: the sample readers skip such files
const DAMPED_DIR = 'damped'; // <spotDir>/damped/rNN.json, never read as samples
const DAMP_ALPHA = 0.5;
const FULL = 20; // flops per terminal that count as "full" in the UI
const MIX_K = 5; // m = n / (n + MIX_K)
const R_MIN = 0.2, R_MAX = 3;

const sha = (x, n = 12) => sha1(typeof x === 'string' ? x : JSON.stringify(x)).slice(0, n);
const classIdx = {};
for (let i = 0; i < N; i++) classIdx[className(i)] = i;
const comboClass = (combo) => classOf(parseCard(combo.slice(0, 2)), parseCard(combo.slice(2, 4)));
const clamp = (x) => Math.min(R_MAX, Math.max(R_MIN, x));

// ---- paths ----
const termHash = (terminalKey) => sha(String(terminalKey));
const spotDir = (spotKey, o = {}) => path.join(o.dir || SAMPLES_DIR, String(spotKey));
const termDir = (spotKey, terminalKey, o = {}) => path.join(spotDir(spotKey, o), termHash(terminalKey));
const boardName = (b) => (Array.isArray(b) ? b.join('') : String(b)).replace(/\s+/g, '');

// Ranges hash: rounded to 2 decimals so tiny solver noise does not count as a new range.
function rangesHash(ranges) {
  const out = {};
  for (const pos of Object.keys(ranges || {}).sort()) {
    const r = ranges[pos] || {};
    out[pos] = Object.keys(r).sort().filter((k) => r[k] >= 0.005).map((k) => k + ':' + Math.round(r[k] * 100));
  }
  return sha(out);
}

// ---- texture groups: suit pattern x pairing x high-card bucket ----
function texGroup(board) {
  const s = boardName(board);
  const c = [0, 2, 4].map((i) => parseCard(s.slice(i, i + 2)));
  const r = c.map((x) => x >> 2).sort((a, b) => b - a);
  const ns = new Set(c.map((x) => x & 3)).size;
  const suit = ns === 1 ? 0 : ns === 2 ? 1 : 2; // monotone, two-tone, rainbow
  const pair = r[0] === r[2] ? 0 : r[0] === r[1] || r[1] === r[2] ? 1 : 2; // trips, paired, unpaired
  const hi = r[0] === 12 ? 0 : r[0] >= 10 ? 1 : r[0] >= 8 ? 2 : 3; // A, K-Q, J-T, 9 or lower
  return `${['mono', 'two', 'rain'][suit]}-${['trips', 'paired', 'unpaired'][pair]}-${['A', 'KQ', 'JT', 'low'][hi]}`;
}
let shares = null;
// Share of all 22,100 flops in each texture group.
function groupShares() {
  if (shares) return shares;
  const RK = '23456789TJQKA', SU = 'cdhs', nm = (x) => RK[x >> 2] + SU[x & 3];
  const cnt = {};
  let tot = 0;
  for (let a = 0; a < 52; a++) for (let b = a + 1; b < 52; b++) for (let c = b + 1; c < 52; c++) {
    const g = texGroup(nm(a) + nm(b) + nm(c));
    cnt[g] = (cnt[g] || 0) + 1; tot++;
  }
  shares = {};
  for (const [g, n] of Object.entries(cnt)) shares[g] = n / tot;
  return shares;
}

// ---- flop equity (Monte Carlo, card removal) ----
// Equity of each combo of heroRange (class -> weight) on this board vs oppRange. Board 3 to 5 cards.
function flopEquities(board, heroRange, oppRange, samples = 400) {
  const bs = boardName(board);
  const b = [];
  for (let i = 0; i < bs.length; i += 2) b.push(parseCard(bs.slice(i, i + 2)));
  const nb = b.length, toDeal = 5 - nb;
  const onBoard = (c) => b.includes(c);
  let seed = 0x2545f491;
  const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
  const opp = [];
  let oppW = 0;
  for (const [name, w] of Object.entries(oppRange || {})) {
    const id = classIdx[name]; if (id === undefined || !(w > 0)) continue;
    for (const [x, y] of COMBOS[id]) if (!onBoard(x) && !onBoard(y)) { oppW += w; opp.push([x, y, oppW]); }
  }
  const out = {};
  if (!opp.length) return out;
  const h1 = new Int32Array(7), h2 = new Int32Array(7), deck = new Int32Array(52);
  for (const [name, w] of Object.entries(heroRange || {})) {
    const id = classIdx[name]; if (id === undefined || !(w > 0)) continue;
    for (const [x, y] of COMBOS[id]) {
      if (onBoard(x) || onBoard(y)) continue;
      let score = 0, n = 0, guard = 0;
      while (n < samples && guard++ < samples * 20) {
        const t = (rnd() / 4294967296) * oppW;
        let lo = 0, hi = opp.length - 1;
        while (lo < hi) { const m = (lo + hi) >> 1; if (opp[m][2] < t) lo = m + 1; else hi = m; }
        const [p, q] = opp[lo];
        if (p === x || p === y || q === x || q === y) continue;
        let k = 0;
        for (let c = 0; c < 52; c++) if (c !== x && c !== y && c !== p && c !== q && !onBoard(c)) deck[k++] = c;
        h1[0] = x; h1[1] = y; h2[0] = p; h2[1] = q;
        for (let j = 0; j < nb; j++) { h1[2 + j] = b[j]; h2[2 + j] = b[j]; }
        if (toDeal >= 1) { const i1 = rnd() % k; h1[2 + nb] = h2[2 + nb] = deck[i1]; deck[i1] = deck[k - 1]; }
        if (toDeal >= 2) { const i2 = rnd() % (k - 1); h1[3 + nb] = h2[3 + nb] = deck[i2]; }
        const s1 = eval7(h1), s2 = eval7(h2);
        score += s1 > s2 ? 1 : s1 === s2 ? 0.5 : 0; n++;
      }
      if (n) out[comboName(x, y)] = +(score / n).toFixed(4);
    }
  }
  return out;
}

// Same, both players, in a worker thread (about 1 s of CPU, so it must not run on the server's event loop).
function flopEquitiesAsync(board, ranges, oop = 'BB', ip = 'SB') {
  return new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { realizationEq: true, board, ranges, oop, ip } });
    w.once('message', (m) => { w.terminate(); if (m.error) reject(new Error(m.error)); else resolve(m.eq); });
    w.once('error', reject);
  });
}
if (!isMainThread && workerData && workerData.realizationEq) {
  try {
    const { board, ranges, oop, ip } = workerData;
    parentPort.postMessage({ eq: { [ip]: flopEquities(board, ranges[ip], ranges[oop]), [oop]: flopEquities(board, ranges[oop], ranges[ip]) } });
  } catch (e) { parentPort.postMessage({ error: String((e && e.stack) || e) }); }
}

// ---- samples ----
// Build a sample from postflop solve stats. OOP = BB, IP = SB in heads-up (positions come from the params).
// eq: stats.rootEq (Rust engine) if present, else the given eq, else null (caller computes it).
// group (6-max): the realization group of the terminal; the sample then also records oop and ip.
// rakePct, rakeCapBb: the rake the postflop solve used. The sample then records it, and potNet = the pot minus the rake
// that the preflop engine takes at the flop terminal (min(pot * pct / 100, cap)): R is measured against that pot,
// because the preflop engine shares out potNet. Rake taken later in the hand is left inside R.
// floor: the floor weight the solve gave the classes outside the ranges (floorRanges); recorded as s.floor, absent when 0.
// ranges stay the terminal's own, so the ranges hash and the coverage check do not see the floor.
// flopWeight: the board's weight in a named flop set (lib/flops.js flopSet); recorded as s.flopWeight, absent when not given.
// payoff: the preflop payoff ('share' or 'linear', engines/sixmax-preflop) of the solve whose ranges this sample measured; recorded
// as s.payoff only when 'linear', so a share sample keeps its exact old shape.
function makeSample({ terminalKey, board, pot, ranges, stats, oop = 'BB', ip = 'SB', eq = null, createdAt, group, rakePct = 0, rakeCapBb = 0, floor = 0, flopWeight = 0, payoff = 'share' }) {
  const ev = { [oop]: stats.rootEv.oop, [ip]: stats.rootEv.ip };
  const e = stats.rootEq ? { [oop]: stats.rootEq.oop, [ip]: stats.rootEq.ip } : eq;
  const s = {
    terminalKey, board: boardName(board), pot: Number(pot), rangesHash: rangesHash(ranges), ranges,
    createdAt: createdAt || new Date().toISOString(),
    solver: { iterations: stats.iterations, exploitabilityPctPot: stats.exploitabilityPctPot, eqSource: stats.rootEq ? 'engine' : 'monte-carlo' },
    ev, eq: e,
  };
  if (group) { s.group = String(group); s.oop = oop; s.ip = ip; }
  if (rakePct > 0) {
    const rake = rakeCapBb > 0 ? Math.min((s.pot * rakePct) / 100, rakeCapBb) : (s.pot * rakePct) / 100;
    s.rake = { pct: rakePct, capBb: rakeCapBb };
    s.potNet = +(s.pot - rake).toFixed(4);
  }
  if (floor > 0) s.floor = floor;
  if (flopWeight > 0) s.flopWeight = flopWeight;
  if (payoff === 'linear') s.payoff = 'linear';
  return s;
}

// Ranges for a flop solve in which every class outside a range still gets a small weight, so the solve returns its EV and
// it is measured every round. A class that leaves a range would otherwise keep its last measured R in the damped table
// for good (dampGroupTables keeps the old value of a class the round did not measure). floor 0: the ranges as given.
function floorRanges(ranges, floor) {
  if (!(floor > 0)) return ranges;
  if (!(floor < 0.05)) throw new Error('floor must be below 0.05');
  const out = {};
  for (const [pos, r] of Object.entries(ranges || {})) {
    const f = { ...r };
    for (let c = 0; c < N; c++) { const h = className(c); if (!(f[h] > 0)) f[h] = floor; }
    out[pos] = f;
  }
  return out;
}

// Write a sample. Overwrites the same board of the same terminal only with a newer sample.
// Returns the file path, or null if a newer (or same-age) sample is already there.
function saveSample(spotKey, sample, o = {}) {
  if (!sample || !sample.terminalKey || !sample.board || !sample.ev || !sample.eq) throw new Error('incomplete sample');
  const dir = termDir(spotKey, sample.terminalKey, o);
  const file = path.join(dir, `${boardName(sample.board)}.json`);
  try {
    const old = JSON.parse(files.readText(file));
    if (old.createdAt && Date.parse(old.createdAt) >= Date.parse(sample.createdAt)) return null;
  } catch (e) { /* no old sample */ }
  files.writeText(file, JSON.stringify(sample));
  return file;
}

// Boards sampled for one terminal (from the file names, cheap).
function sampledBoards(spotKey, terminalKey, o = {}) {
  try { return files.list(termDir(spotKey, terminalKey, o)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)); } catch (e) { return []; }
}
const sampleCount = (spotKey, terminalKey, o = {}) => sampledBoards(spotKey, terminalKey, o).length;
function readSample(spotKey, terminalKey, board, o = {}) {
  try { return JSON.parse(files.readText(path.join(termDir(spotKey, terminalKey, o), boardName(board) + '.json'))); } catch (e) { return null; }
}

// All sample files of a spot with mtime and size. Version = hash of that list (changes when any sample changes).
function sampleFiles(spotKey, o = {}) {
  const out = [];
  let dirs = [];
  try { dirs = files.list(spotDir(spotKey, o)); } catch (e) { return out; }
  for (const d of dirs.sort()) {
    if (d === DAMPED_DIR) continue; // damped tables are not samples
    const full = path.join(spotDir(spotKey, o), d);
    let names = [];
    try { names = files.list(full); } catch (e) { continue; }
    for (const f of names.sort()) {
      if (!f.endsWith('.json')) continue;
      try { const st = files.stat(path.join(full, f)); out.push({ file: path.join(full, f), rel: d + '/' + f, mtimeMs: st.mtimeMs, size: st.size }); } catch (e) { /* gone */ }
    }
  }
  return out;
}
function samplesVersion(spotKey, o = {}) {
  const list = sampleFiles(spotKey, o);
  return list.length ? sha(list.map((f) => `${f.rel}:${Math.round(f.mtimeMs)}:${f.size}`).join('|'), 16) : null;
}

const parsed = new Map(); // file -> { mtimeMs, size, sample }
function loadSamples(spotKey, o = {}) {
  const out = [];
  for (const f of sampleFiles(spotKey, o)) {
    const c = parsed.get(f.file);
    if (c && c.mtimeMs === f.mtimeMs && c.size === f.size) { out.push(c.sample); continue; }
    try {
      const sample = JSON.parse(files.readText(f.file));
      parsed.set(f.file, { mtimeMs: f.mtimeMs, size: f.size, sample });
      out.push(sample);
    } catch (e) { /* half-written or broken: skip */ }
  }
  return out;
}

// ---- table ----
// R per class for one pool of samples (all with the same IP and OOP positions).
// list: one sample per board (heads-up) or per (terminal, board) (6-max groups). ref(s): ranges hash that counts
// as current for sample s (others get mismatchWeight). Returns { n, m, groups, [ip]: [169 R], [oop]: ..., <pos>avg }.
function poolR(list, ref, o) {
  const ip = o.ip || 'SB', oop = o.oop || 'BB';
  const rFlat = { [ip]: o.rIp !== undefined ? o.rIp : 1.0, [oop]: o.rOop !== undefined ? o.rOop : 0.88 };
  const halfLife = (o.halfLifeDays !== undefined ? o.halfLifeDays : 7) * 864e5;
  const mismatch = o.mismatchWeight !== undefined ? o.mismatchWeight : 0.5;
  const K = o.mixK !== undefined ? o.mixK : MIX_K;
  const n = list.length, m = n / (n + K);
  const spec = B.estimatorSpec(o.estimator);
  const out = { n, m: +m.toFixed(4) };
  if (!n) { for (const pos of [ip, oop]) { out[pos] = new Array(N).fill(rFlat[pos]); out[pos + 'avg'] = null; out[pos + 'meas'] = new Array(N).fill(0); } return out; }
  const newest = Math.max(...list.map((s) => Date.parse(s.createdAt) || 0));
  const sh = groupShares();
  const rec = list.map((s) => Math.pow(0.5, (newest - (Date.parse(s.createdAt) || 0)) / halfLife) * (s.rangesHash === ref(s) ? 1 : mismatch));
  const grp = list.map((s) => texGroup(s.board));
  const gRec = {};
  grp.forEach((g, i) => (gRec[g] = (gRec[g] || 0) + rec[i]));
  // Each sampled group counts by its share of all flops; inside a group, newer samples count more.
  // Samples from a weighted flop set (s.flopWeight) count by that weight instead: the set's weights already match all flops.
  // When only some samples carry one, the others are left out, so two weighting schemes are never mixed.
  const weighted = list.some((s) => s.flopWeight > 0);
  const w = weighted
    ? list.map((s, i) => (s.flopWeight > 0 ? s.flopWeight * rec[i] : 0))
    : list.map((s, i) => (gRec[grp[i]] > 0 ? ((sh[grp[i]] || 0) * rec[i]) / gRec[grp[i]] : 0));
  out.groups = Object.keys(gRec).length;
  const shrink = S.shrinkSpec(o.shrink);
  if (shrink) out.shrink = shrink.name;
  const guard = G.guardSpec(o.floorGuard); // lib/realization-guard.js: EVs measured only at the floor weight are discounted
  // Weights of a subset of the samples (indices), by the same rule as w: texture groups renormalized over the subset.
  const weightsOf = (idx) => {
    const sub = new Array(n).fill(0);
    if (weighted) { for (const i of idx) sub[i] = w[i]; return sub; }
    const g = {};
    for (const i of idx) g[grp[i]] = (g[grp[i]] || 0) + rec[i];
    for (const i of idx) sub[i] = g[grp[i]] > 0 ? ((sh[grp[i]] || 0) * rec[i]) / g[grp[i]] : 0;
    return sub;
  };
  for (const pos of [ip, oop]) {
    const ev = new Float64Array(N), pe = new Float64Array(N);
    const inRange = new Uint8Array(N); // measured with range weight in some sample (not only through a floor)
    const strata = spec ? B.createStrata(spec) : null;
    list.forEach((s, i) => {
      if (!(w[i] > 0) || !s.ev || !s.eq || !s.ev[pos] || !s.eq[pos]) return;
      const rr = s.ranges && s.ranges[pos];
      if (strata) strata.begin(B.boardRanks(boardName(s.board)));
      for (const [combo, e] of Object.entries(s.ev[pos])) {
        const q = s.eq[pos][combo];
        if (q === undefined || !Number.isFinite(e)) continue;
        const c = comboClass(combo);
        // A class outside the range that the solve carried at the sample's floor weight counts with that weight.
        const own = rr ? rr[className(c)] || 0 : 1;
        const rw = own > 0 ? own : s.floor > 0 ? s.floor : 0;
        if (!(rw > 0)) continue;
        if (own > 0) inRange[c] = 1;
        const pot = s.potNet > 0 ? s.potNet : s.pot;
        const ge = guard ? e * G.factor(guard, own) : e;
        ev[c] += w[i] * rw * ge; pe[c] += w[i] * rw * pot * q;
        if (strata) strata.add(c, w[i] * rw, w[i] * rw * ge, w[i] * rw * pot * q);
      }
      if (strata) strata.end();
    });
    // The group average stays an average over the ranges: classes seen only through a floor do not count in it.
    let sEv = 0, sPe = 0;
    for (let c = 0; c < N; c++) if (inRange[c]) { sEv += ev[c]; sPe += pe[c]; }
    const avg = sPe > 1e-12 ? clamp(sEv / sPe) : rFlat[pos];
    let R = new Array(N);
    if (shrink) {
      const eb = S.ebShrink({ list, weightsOf, pos, avg, spec: shrink, est: spec, clamp, comboClass, guard });
      for (let c = 0; c < N; c++) R[c] = +eb.R[c].toFixed(4);
      out[pos + 'shrink'] = eb.info;
    } else for (let c = 0; c < N; c++) {
      const meas = pe[c] > 1e-9 ? clamp(strata ? strata.value(c, ev[c] / pe[c]) : ev[c] / pe[c]) : avg;
      R[c] = +clamp(m * meas + (1 - m) * rFlat[pos]).toFixed(4);
    }
    const measured = Array.from(pe, (v) => (v > 1e-9 ? 1 : 0)); // 1 where the class was measured (not the group average)
    if (spec) { const sm = B.smoothClasses(R, measured, spec, clamp); R = sm.R; out[pos + 'fill'] = sm.fill; }
    out[pos] = R;
    out[pos + 'avg'] = +avg.toFixed(4);
    out[pos + 'meas'] = measured;
    if (guard) out[pos + 'floor'] = Array.from(pe, (v, c) => (v > 1e-9 && !inRange[c] ? 1 : 0)); // measured only at the floor weight: discounted
  }
  return out;
}

const newer = (a, b) => (!b || Date.parse(a.createdAt) > Date.parse(b.createdAt));

// One heads-up terminal's samples -> { SB: [169 R], BB: [169 R], SBavg, BBavg, n, m, groups }.
// o: rIp, rOop (flat R), refHash (ranges hash of the current terminal; default: the newest sample's),
//    halfLifeDays (recency, relative to the newest sample), mismatchWeight (sample from other ranges), mixK,
//    ip, oop (position names, default SB and BB).
function terminalR(samples, o = {}) {
  const boards = new Map(); // one sample per board: the newest
  for (const s of samples) { const b = boardName(s.board); if (newer(s, boards.get(b))) boards.set(b, s); }
  const list = [...boards.values()];
  const ref = list.length ? o.refHash || list.reduce((a, s) => (Date.parse(s.createdAt) >= Date.parse(a.createdAt) ? s : a)).rangesHash : null;
  return poolR(list, () => ref, o);
}

// One 6-max realization group (e.g. 'SRP BTN vs BB'): the samples of all its terminals pooled, one per
// (terminal, board). Each terminal's current ranges are o.currentRanges[terminalKey] if given, else its newest
// sample's. Every sample counts the same (inside its texture group). o: as terminalR, ip and oop required.
function groupR(samples, o = {}) {
  const byKey = new Map(), newestHash = new Map();
  for (const s of samples) {
    const k = s.terminalKey + '|' + boardName(s.board);
    if (newer(s, byKey.get(k))) byKey.set(k, s);
  }
  const list = [...byKey.values()];
  for (const s of list) { const old = newestHash.get(s.terminalKey); if (!old || Date.parse(s.createdAt) >= Date.parse(old.createdAt)) newestHash.set(s.terminalKey, s); }
  const cur = o.currentRanges || {};
  const refs = new Map([...newestHash].map(([k, s]) => [k, cur[k] ? rangesHash(cur[k]) : s.rangesHash]));
  return poolR(list, (s) => refs.get(s.terminalKey), o);
}

// rTable for a spot from its samples, in the format engines/hu-preflop reads:
// { key, version, builtAt, info, terminals: { [terminalKey]: { SB, BB, SBavg, BBavg, n, m, pot } }, counts }
// null when the spot has no samples. o: rIp, rOop, currentRanges { [terminalKey]: ranges }, dir, ...
const tableMemo = new Map();
function buildTable(spotKey, o = {}) {
  const version = samplesVersion(spotKey, o);
  if (!version) return null;
  const mk = JSON.stringify([spotKey, version, o.rIp, o.rOop, o.dir, o.halfLifeDays, o.mismatchWeight, o.mixK, o.currentRanges ? sha(o.currentRanges) : null, B.estimatorSpec(o.estimator), ...(S.shrinkSpec(o.shrink) ? [S.shrinkSpec(o.shrink)] : [])]);
  if (tableMemo.has(mk)) return tableMemo.get(mk);
  const byTerm = new Map();
  for (const s of loadSamples(spotKey, o)) {
    if (!s || !s.terminalKey) continue;
    if (!byTerm.has(s.terminalKey)) byTerm.set(s.terminalKey, []);
    byTerm.get(s.terminalKey).push(s);
  }
  const terminals = {}, counts = {};
  let flops = 0;
  for (const [key, list] of byTerm) {
    const cur = o.currentRanges && o.currentRanges[key];
    const t = terminalR(list, { ...o, refHash: cur ? rangesHash(cur) : undefined });
    t.pot = list[0].pot;
    terminals[key] = t; counts[key] = t.n; flops += t.n;
  }
  const table = {
    key: spotKey, version, builtAt: new Date().toISOString(),
    info: `${flops} flop sample${flops === 1 ? '' : 's'} on ${byTerm.size} spot${byTerm.size === 1 ? '' : 's'}`,
    terminals, counts,
  };
  tableMemo.set(mk, table);
  while (tableMemo.size > 20) tableMemo.delete(tableMemo.keys().next().value);
  return table;
}

// Group table for a 6-max spot (engines/sixmax-preflop reads it):
// { key, version, builtAt, info, groups: { [group]: { ip, oop, [ip]: [169 R], [oop]: [169 R], <pos>avg, n, m, terminals } },
//   counts: { [group]: n } }. Only samples with a group count. null when the spot has none.
// o: rIp, rOop, currentRanges { [terminalKey]: ranges }, dir, halfLifeDays, mismatchWeight, mixK,
//    maxExpl (samples whose solve ended above this exploitability, % pot, are left out; default 5),
//    onlyCurrent (needs currentRanges: only samples of a terminal in currentRanges whose ranges hash matches those ranges count),
//    estimator ('balanced': lib/realization-balanced.js; default: the plain pooled estimator). With the option the table has an
//    estimator field (the full spec) and <pos>fill flags; without it neither exists and the output is as before.
//    shrink ('eb-group' or 'eb-fit': lib/realization-shrink.js; default: the flat shrink m = n / (n + mixK) toward rIp, rOop). With the
//    option the table has a shrink field and each group <pos>shrink (tau2, classes used, fit); the version gets a suffix.
//    payoff ('share' default, or 'linear'): only samples made with that preflop payoff count (a sample without the field is share).
//    The table then has payoff 'linear' and its version the suffix -lin. floorGuard (lib/realization-guard.js): discount for EVs
//    measured only at the floor weight; the table records it, the version gets a suffix and each group <pos>floor flags.
const MAX_EXPL = 5;
const groupMemo = new Map();
function payoffOf(x) {
  if (x === undefined || x === null || x === '' || x === 'share') return 'share';
  if (x === 'linear') return 'linear';
  throw new Error(`payoff must be "share" or "linear", got ${JSON.stringify(x)}`);
}
function buildGroupTable(spotKey, o = {}) {
  const version = samplesVersion(spotKey, o);
  if (!version) return null;
  const maxExpl = o.maxExpl !== undefined ? o.maxExpl : MAX_EXPL;
  const payoff = payoffOf(o.payoff), guard = G.guardSpec(o.floorGuard);
  const mk = JSON.stringify([spotKey, version, o.rIp, o.rOop, o.dir, o.halfLifeDays, o.mismatchWeight, o.mixK, maxExpl, o.currentRanges ? sha(o.currentRanges) : null, o.onlyCurrent ? 1 : 0, B.estimatorSpec(o.estimator), ...(S.shrinkSpec(o.shrink) ? [S.shrinkSpec(o.shrink)] : []), ...(payoff === 'linear' ? ['linear'] : []), ...(guard ? [guard] : [])]);
  if (groupMemo.has(mk)) return groupMemo.get(mk);
  const byGroup = new Map();
  for (const s of loadSamples(spotKey, o)) {
    if (!s || !s.terminalKey || !s.group || !s.ip || !s.oop) continue;
    if ((s.payoff || 'share') !== payoff) continue; // ranges from a preflop solve with the other payoff: never mixed in
    if (s.solver && s.solver.exploitabilityPctPot > maxExpl) continue; // not converged
    if (o.onlyCurrent) {
      const cur = o.currentRanges && o.currentRanges[s.terminalKey];
      if (!cur || s.rangesHash !== rangesHash(cur)) continue; // measured at other ranges than this round's
    }
    if (!byGroup.has(s.group)) byGroup.set(s.group, []);
    byGroup.get(s.group).push(s);
  }
  if (!byGroup.size) return null;
  const groups = {}, counts = {};
  let flops = 0;
  for (const [g, list] of byGroup) {
    const { ip, oop } = list[0];
    const same = list.filter((s) => s.ip === ip && s.oop === oop);
    const t = groupR(same, { ...o, ip, oop });
    t.ip = ip; t.oop = oop;
    t.terminals = new Set(same.map((s) => s.terminalKey)).size;
    groups[g] = t; counts[g] = t.n; flops += t.n;
  }
  const spec = B.estimatorSpec(o.estimator), shrink = S.shrinkSpec(o.shrink);
  const table = {
    key: spotKey, version: (spec ? `${version}-${sha(spec, 6)}` : version) + (shrink ? `-${sha(shrink, 6)}` : '') + (payoff === 'linear' ? '-lin' : '') + (guard ? `-${sha(guard, 6)}` : ''), builtAt: new Date().toISOString(),
    info: `${flops} flop sample${flops === 1 ? '' : 's'} in ${byGroup.size} group${byGroup.size === 1 ? '' : 's'}`,
    groups, counts,
  };
  if (spec) table.estimator = spec;
  if (shrink) table.shrink = shrink; // only with the option: default tables keep their exact old shape
  if (payoff === 'linear') table.payoff = 'linear'; // same
  if (guard) table.floorGuard = guard; // same
  groupMemo.set(mk, table);
  while (groupMemo.size > 20) groupMemo.delete(groupMemo.keys().next().value);
  return table;
}

// ---- damped tables (convergence of the calibration loop) ----
// D_k = D_{k-1} + alpha * (T_k - D_{k-1}), per group and class. T_k = group table measured from round k's samples only.
// Per class: measured in both = blend; measured only in T_k = T_k's value (D_{k-1} held just a fallback there, no blend);
// measured only in D_{k-1}, or in neither = D_{k-1} stays. A table without <pos>meas flags counts as measured.
// A group only in T_k is copied; a group only in D_{k-1} is kept. The result's flags are the union.
// Tables built with the balanced estimator also carry <pos>fill flags (class never measured, filled from its neighbours): such a
// class takes the new table's filled value instead of keeping the old group average forever (blended when the old one was filled too).
// prev and meas must use the same estimator (table.estimator, none = default): else this throws, the values are not comparable.
// prev, meas: tables as buildGroupTable returns (meas needs the <pos>meas flags). Pure: neither input is changed.
// o.fresh { [group]: { [pos]: [class indices] } }: those classes take the new table's value when it measured them, without a blend,
// as if the previous table had never measured them. For the first round with a floor (calibrate-sixmax.js --floor): a class outside
// the range kept a value from the last round it was in range, possibly many rounds ago, so blending would drag that value along.
// Without o.fresh the result is as before.
const copyGroup = (g) => JSON.parse(JSON.stringify(g));
function dampGroupTables(prev, meas, alpha = DAMP_ALPHA, o = {}) {
  if (!(alpha >= 0 && alpha <= 1)) throw new Error('alpha must be between 0 and 1');
  const freshOf = (name, pos) => new Set((o.fresh && o.fresh[name] && o.fresh[name][pos]) || []);
  const spec = sameEstimatorOrThrow(prev, meas);
  const groups = {};
  for (const [name, g] of Object.entries((prev && prev.groups) || {})) groups[name] = copyGroup(g);
  for (const [name, t] of Object.entries((meas && meas.groups) || {})) {
    const p = groups[name];
    if (!p || p.ip !== t.ip || p.oop !== t.oop) { groups[name] = copyGroup(t); continue; }
    const d = { ...copyGroup(t) };
    for (const pos of [t.ip, t.oop]) {
      const flags = t[pos + 'meas'] || [];
      const pFlags = p[pos + 'meas'];
      const fresh = freshOf(name, pos);
      const wasMeasured = (c) => (pFlags ? !!pFlags[c] : true);
      const tFill = t[pos + 'fill'], pFill = p[pos + 'fill'];
      const blend = (old, c) => +clamp(old + alpha * (t[pos][c] - old)).toFixed(4);
      d[pos] = p[pos].map((old, c) => {
        if (flags[c]) return wasMeasured(c) && !fresh.has(c) ? blend(old, c) : t[pos][c];
        if (tFill && tFill[c] && !wasMeasured(c)) return pFill && pFill[c] ? blend(old, c) : t[pos][c];
        return old;
      });
      if (tFill || pFill) d[pos + 'fill'] = d[pos].map((_, c) => (((tFill && tFill[c]) || (pFill && pFill[c])) && !flags[c] && !wasMeasured(c) ? 1 : 0));
      d[pos + 'avg'] = p[pos + 'avg'] !== null && p[pos + 'avg'] !== undefined && t[pos + 'avg'] !== null && t[pos + 'avg'] !== undefined
        ? +(p[pos + 'avg'] + alpha * (t[pos + 'avg'] - p[pos + 'avg'])).toFixed(4) : (t[pos + 'avg'] !== null && t[pos + 'avg'] !== undefined ? t[pos + 'avg'] : p[pos + 'avg']);
      d[pos + 'meas'] = d[pos].map((_, c) => (flags[c] || (pFlags && pFlags[c]) ? 1 : 0));
    }
    groups[name] = d;
  }
  const counts = {};
  for (const [name, g] of Object.entries(groups)) counts[name] = g.n;
  const shrink = S.shrinkSpec(meas && meas.shrink); // the new table's shrink (a blend across shrinks is refused in tools/damp-table.js, not here)
  const guard = G.guardSpec(meas && meas.floorGuard), linear = meas && meas.payoff === 'linear'; // the same for these two
  return { key: (meas && meas.key) || (prev && prev.key), alpha, groups, counts, ...(spec ? { estimator: spec } : {}), ...(shrink ? { shrink } : {}), ...(linear ? { payoff: 'linear' } : {}), ...(guard ? { floorGuard: guard } : {}) };
}
function sameEstimatorOrThrow(prev, meas) {
  const a = B.estimatorSpec(prev && prev.estimator), b = B.estimatorSpec(meas && meas.estimator);
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`estimator mismatch: the previous table uses ${B.describe(a)}, the new one ${B.describe(b)}; refusing to blend`);
  return b;
}

const dampedDir = (spotKey, o = {}) => path.join(spotDir(spotKey, o), DAMPED_DIR);
const dampedFile = (spotKey, round, o = {}) => path.join(dampedDir(spotKey, o), `r${String(round).padStart(2, '0')}.json`);
const dampedRounds = (spotKey, o = {}) => {
  try {
    return files.list(dampedDir(spotKey, o)).map((f) => /^r(\d+)\.json$/.exec(f)).filter(Boolean).map((m) => +m[1]).sort((a, b) => a - b);
  } catch (e) { return []; }
};

// Version of a damped file from its text: 'damped-rNN-<sha of the file>', plus '-avgAAtoBB' for an averaged start table
// (tools/avg-start.js: the file has an "average" field with the averaged rounds). Files without that field keep the old form.
function dampedVersion(text, round, d) {
  const two = (n) => String(n).padStart(2, '0');
  const a = d && d.average && Array.isArray(d.average.rounds) && d.average.rounds.length ? d.average.rounds : null;
  return `damped-r${two(round)}-${sha(text, 12)}` + (a ? `-avg${two(a[0])}to${two(a[a.length - 1])}` : '');
}

// Newest damped table of a spot (highest rNN), or null. Same shape as buildGroupTable's output, plus
// damped: { round, alpha, createdAt, parent, coverage, rfi, average }. version = dampedVersion (cache key).
function loadDampedTable(spotKey, o = {}) {
  const rounds = dampedRounds(spotKey, o);
  if (!rounds.length) return null;
  const round = rounds[rounds.length - 1];
  const file = dampedFile(spotKey, round, o);
  let text, d;
  try { text = files.readText(file); d = JSON.parse(text); } catch (e) { throw new Error(`damped table ${file} cannot be read or parsed (${e.message}): fix or remove it, the engine will not fall back to the samples table silently`); }
  if (!d || d.group !== DAMPED_GROUP || !d.groups) throw new Error(`damped table ${file} is not a damped table file (group "damped table" and groups missing): fix or remove it`);
  const tag = 'r' + String(round).padStart(2, '0');
  const counts = {};
  for (const [g, t] of Object.entries(d.groups)) counts[g] = t.n;
  return {
    key: spotKey, version: dampedVersion(text, round, d), builtAt: d.createdAt || '',
    info: d.average ? `averaged start table ${tag} (rounds ${d.average.rounds.join(', ')})` : d.roundAverage ? `table ${tag}, rounds averaged by own weight` : `damped table ${tag}, alpha ${d.alpha}`,
    groups: d.groups, counts, ...(d.estimator ? { estimator: B.estimatorSpec(d.estimator) } : {}), ...(d.shrink ? { shrink: S.shrinkSpec(d.shrink) } : {}),
    ...(d.payoff === 'linear' ? { payoff: 'linear' } : {}), ...(d.floorGuard ? { floorGuard: G.guardSpec(d.floorGuard) } : {}),
    ...(d.roundAverage ? { roundAverage: A.averageSpec(d.roundAverage), averageRanges: d.averageRanges } : {}),
    damped: { round, alpha: d.alpha, iterations: d.iterations === undefined ? null : d.iterations, createdAt: d.createdAt, parent: d.parent === undefined ? null : d.parent, coverage: d.coverage === undefined ? null : d.coverage, rfi: d.rfi || null, ...(d.average ? { average: d.average } : {}) },
  };
}

// Writes <spotDir>/damped/rNN.json from table (groups, round, alpha and optional parent, coverage, rfi, createdAt, source).
// Never overwrites: throws if that round exists. Returns the file path.
function saveDampedTable(spotKey, table, o = {}) {
  if (!table || !table.groups || !Number.isInteger(table.round) || table.round < 1) throw new Error('damped table needs groups and a round number');
  const file = dampedFile(spotKey, table.round, o);
  if (files.exists(file)) throw new Error(`damped table already exists: ${file}`);
  const out = {
    group: DAMPED_GROUP, createdAt: table.createdAt || new Date().toISOString(), round: table.round,
    alpha: table.alpha === undefined ? DAMP_ALPHA : table.alpha, parent: table.parent === undefined ? null : table.parent,
    coverage: table.coverage === undefined ? null : table.coverage, rfi: table.rfi || null, groups: table.groups,
  };
  const spec = B.estimatorSpec(table.estimator);
  if (Number.isInteger(table.iterations) && table.iterations > 0) out.iterations = table.iterations; // preflop iterations of the rfi rows
  if (spec) out.estimator = spec; // only with the option: files of the default estimator keep their exact old shape
  const shrink = S.shrinkSpec(table.shrink);
  if (shrink) out.shrink = shrink; // same for the flat shrink
  if (payoffOf(table.payoff) === 'linear') out.payoff = 'linear'; // the preflop payoff of the rounds behind it; absent = share
  const guard = G.guardSpec(table.floorGuard);
  if (guard) out.floorGuard = guard; // absent = no floor guard
  const average = A.averageSpec(table.roundAverage);
  if (average) { out.roundAverage = average; out.averageRanges = table.averageRanges; } // lib/round-average.js; absent = rounds blend by alpha
  if (table.source) out.source = table.source; // provenance of a seeded table (damp-table.js --seed-table); absent otherwise
  if (table.average) out.average = table.average; // an averaged start table (tools/avg-start.js); absent otherwise
  files.writeText(file, JSON.stringify(out));
  return file;
}

// Re-estimates a damped table (default estimator) with the balanced estimator from the samples of its spot (the last round's):
// D' = smooth(D + (T_strata - T_plain)) per measured class, where T_plain and T_strata are group tables of those samples
// without and with the strata step only (smoothing off). So each measured class moves by m * (R_reweighted - R_pooled), as in
// the T9 review's tables.js variants. Then smoothing and neighbour fill use D's own measured flags (union over rounds).
// Groups without samples are smoothed only. Returns a table with estimator set and fill flags; prev is not changed.
function rebalanceDamped(spotKey, prev, o = {}) {
  if (!prev || !prev.groups) throw new Error('rebalanceDamped needs a damped table');
  if (prev.estimator) throw new Error(`the table already uses the ${prev.estimator.name} estimator`);
  const spec = B.estimatorSpec(o.estimator || B.NAME);
  const base = { ...o, estimator: undefined };
  const plain = buildGroupTable(spotKey, base);
  const strata = buildGroupTable(spotKey, { ...base, estimator: { ...spec, smooth: 0, fill: false } });
  const groups = {};
  for (const [name, g] of Object.entries(prev.groups)) {
    const out = copyGroup(g);
    for (const pos of [g.ip, g.oop]) {
      const tp = plain && plain.groups[name], ts = strata && strata.groups[name];
      const measured = g[pos + 'meas'] || g[pos].map(() => 1);
      if (tp && ts && tp.ip === g.ip) {
        out[pos] = out[pos].map((v, c) => (tp[pos + 'meas'][c] ? +clamp(v + ts[pos][c] - tp[pos][c]).toFixed(4) : v));
      }
      const sm = B.smoothClasses(out[pos], measured, spec, clamp);
      out[pos] = sm.R; out[pos + 'fill'] = sm.fill;
    }
    groups[name] = out;
  }
  const counts = Object.fromEntries(Object.entries(groups).map(([n, g]) => [n, g.n]));
  return { key: spotKey, alpha: prev.damped ? prev.damped.alpha : DAMP_ALPHA, groups, counts, estimator: spec };
}

// Samples of one 6-max group (one per terminal and board).
function groupSampleCount(spotKey, group, o = {}) {
  const seen = new Set();
  for (const s of loadSamples(spotKey, o)) if (s && s.group === group) seen.add(s.terminalKey + '|' + boardName(s.board));
  return seen.size;
}

// The table without the named groups (a preset's excludeGroups): those groups fall back to the spot's flat R in a solve, and a
// damped table built from it never carries them on. The version gets a suffix, so the solve cache keeps the two apart.
// Returns the table itself when none of the names is in it, so a preset without exclusions solves exactly as before.
function withoutGroups(table, names) {
  if (!table || !table.groups || !names || !names.length || !names.some((g) => table.groups[g])) return table;
  const drop = new Set(names);
  const keep = (o) => Object.fromEntries(Object.entries(o).filter(([g]) => !drop.has(g)));
  return {
    ...table, groups: keep(table.groups), ...(table.counts ? { counts: keep(table.counts) } : {}),
    ...(table.version ? { version: `${table.version}-x${sha([...drop].sort(), 6)}` } : {}),
    info: `${table.info || 'table'}, ${drop.size} group(s) excluded`,
  };
}

module.exports = {
  withoutGroups,
  SAMPLES_DIR, FULL, MIX_K, DAMP_ALPHA, rangesHash, termHash, termDir, spotDir, texGroup, groupShares,
  flopEquities, flopEquitiesAsync, makeSample, floorRanges, saveSample, readSample, sampledBoards, sampleCount,
  sampleFiles, samplesVersion, loadSamples, terminalR, groupR, buildTable, buildGroupTable, groupSampleCount,
  dampGroupTables, loadDampedTable, saveDampedTable, rebalanceDamped, dampedVersion,
};
