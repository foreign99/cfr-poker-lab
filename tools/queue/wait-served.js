'use strict';
// Waits until the release data served at the name URL (https://github.com/<repo>/releases/download/<tag>/<name>, what
// tools/fetch-data.js and so the next round's Plan job download) is byte for byte the data the API serves (gh release download,
// by asset id), for manifest.json and cfr-data.tar.gz.
// Why: after a publish replaces the assets (--clobber), the name URL can keep returning the old asset for a few minutes. The PC
// flow waited 5 minutes before fetching for this reason (PLAN.md section 6). A round dispatched straight after a publish would
// otherwise plan from the previous table, and its damp step would refuse hours later.
// usage: node tools/queue/wait-served.js --dir <folder with the API copies> [--repo owner/name] [--tag data] [--timeout 1800] [--every 30]
// exit 0 when both match, 1 on timeout or error (the log says which).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i < 0 ? d : argv[i + 1]; };
const sha = (b) => crypto.createHash('sha1').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function served(url) {
  const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'cfr-poker-lab-queue' } });
  if (!res.ok) return { status: res.status, sha: null };
  return { status: res.status, sha: sha(Buffer.from(await res.arrayBuffer())) };
}

async function main() {
  const dir = path.resolve(arg('dir')), tag = arg('tag', 'data'), repo = arg('repo', process.env.GITHUB_REPOSITORY);
  const timeout = Number(arg('timeout', 1800)) * 1000, every = Number(arg('every', 30)) * 1000;
  const want = Object.fromEntries(['manifest.json', 'cfr-data.tar.gz'].map((n) => [n, sha(fs.readFileSync(path.join(dir, n)))]));
  const t0 = Date.now();
  for (let attempt = 1; ; attempt++) {
    const got = {};
    for (const n of Object.keys(want)) got[n] = await served(`https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${n}`);
    const ok = Object.keys(want).every((n) => got[n].sha === want[n]);
    const secs = ((Date.now() - t0) / 1000).toFixed(0);
    console.log(`attempt ${attempt} after ${secs} s: ${Object.keys(want).map((n) => `${n} ${got[n].sha === want[n] ? 'current' : `old or missing (HTTP ${got[n].status})`}`).join(', ')}`);
    if (ok) { console.log(`the name URL serves the current release data after ${secs} s`); return 0; }
    if (Date.now() - t0 + every > timeout) { console.log(`timeout: the name URL still serves other data after ${secs} s`); return 1; }
    await sleep(every);
  }
}

main().then((c) => process.exit(c)).catch((e) => { console.error(`wait-served: ${e.message || e}`); process.exit(1); });
