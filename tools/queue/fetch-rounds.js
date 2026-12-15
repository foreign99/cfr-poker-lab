'use strict';
// Finds the release copies of calibration rounds N..M and unpacks each into <dest>/rNN/ (for tools/avg-start.js --round-dir).
// Every publish keeps its data as cfr-data-run<run number>.tar.gz; round k's copy is the one whose newest damped table of the
// preset's spot is rk (each round's samples replace the round before at the same paths, so round k's samples are only in it).
// Copies are tried newest run number first and downloaded with gh (by asset id through the API, so a replaced asset is never
// served from a cache); it stops when every round is found and refuses when one is missing.
// usage: node tools/queue/fetch-rounds.js --preset <name> --rounds N-M --dest <dir> [--repo owner/name] [--tag data]
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i < 0 ? d : argv[i + 1]; };
const two = (n) => String(n).padStart(2, '0');

function main() {
  const preset = arg('preset'), dest = path.resolve(arg('dest')), tag = arg('tag', 'data');
  const repo = arg('repo', process.env.GITHUB_REPOSITORY);
  const m = /^(\d+)-(\d+)$/.exec(String(arg('rounds')));
  if (!m || +m[1] >= +m[2]) throw new Error('--rounds must be N-M with N < M');
  const want = new Set(); for (let k = +m[1]; k <= +m[2]; k++) want.add(k);
  const six = require('../../engines/sixmax-preflop');
  const presets = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'presets.json'), 'utf8'))['sixmax-calibration'];
  if (!presets[preset]) throw new Error(`unknown preset ${preset}`);
  const key = six.spotKey(six.normalizeParams(presets[preset].spot));
  const assets = JSON.parse(execFileSync('gh', ['release', 'view', tag, '-R', repo, '--json', 'assets'], { encoding: 'utf8' })).assets
    .map((a) => ({ name: a.name, run: (/^cfr-data-run(\d+)\.tar\.gz$/.exec(a.name) || [])[1] })).filter((a) => a.run).sort((a, b) => b.run - a.run);
  fs.mkdirSync(dest, { recursive: true });
  const tmp = path.join(dest, '_dl');
  const found = {};
  for (const a of assets) {
    if (!want.size) break;
    fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true });
    execFileSync('gh', ['release', 'download', tag, '-R', repo, '-p', a.name, '-D', tmp], { stdio: 'inherit' });
    // Only the damped folder first, to see which round this copy is.
    const x = path.join(tmp, 'x'); fs.mkdirSync(x);
    try { execFileSync('tar', ['-xzf', path.join(tmp, a.name), '-C', x, `realization-samples/${key}/damped`], { stdio: ['ignore', 'ignore', 'ignore'] }); } catch (e) { /* no damped table of the key in this copy */ }
    const dd = path.join(x, 'realization-samples', key, 'damped');
    const rounds = fs.existsSync(dd) ? fs.readdirSync(dd).map((f) => /^r(\d+)\.json$/.exec(f)).filter(Boolean).map((q) => +q[1]) : [];
    const newest = rounds.length ? Math.max(...rounds) : 0;
    console.log(`${a.name}: newest damped round of ${key} is r${two(newest)}`);
    // Copies are in publish order: one older than every round still wanted, or one without the key, ends the search.
    if (newest < Math.min(...want)) break;
    if (!want.has(newest)) continue;
    const out = path.join(dest, `r${two(newest)}`);
    fs.mkdirSync(out, { recursive: true });
    execFileSync('tar', ['-xzf', path.join(tmp, a.name), '-C', out, `realization-samples/${key}`], { stdio: 'inherit' });
    found[newest] = a.name; want.delete(newest);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  if (want.size) throw new Error(`no release copy found for round(s) ${[...want].join(', ')} of ${key}`);
  console.log(`rounds found: ${Object.entries(found).map(([k, n]) => `r${two(k)} in ${n}`).join(', ')}`);
}

try { main(); } catch (e) { console.error(`fetch-rounds: ${e.message || e}`); process.exit(1); }
