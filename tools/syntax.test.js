'use strict';
// Run: node tools/syntax.test.js   (exit code 1 on failure).
// `node --check` on every .js file under tools/ and lib/, the engine folders (index.js, worker.js and the rest) and the
// root entry files. A merge leftover such as a declaration kept twice is a SyntaxError that no unit test sees when the
// file is only spawned by a workflow step (tools/calibrate-sixmax.js).
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', 'target', 'dist', 'cache', '.git']);

function listJs(dir, deep) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (deep) out.push(...listJs(p, deep)); } else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

const files = [
  ...listJs(path.join(ROOT, 'tools'), true),
  ...listJs(path.join(ROOT, 'lib'), true),
  ...listJs(path.join(ROOT, 'engines'), true),
  ...listJs(ROOT, false),
];

let failed = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
  const rel = path.relative(ROOT, f);
  if (r.status === 0) console.log(`PASS  syntax ${rel}`);
  else { failed++; console.log(`FAIL  syntax ${rel}\n${r.stderr}`); }
}
const required = ['tools/calibrate-sixmax.js', 'tools/damp-table.js', 'lib/realization.js', 'engines/sixmax-preflop/index.js', 'server.js'];
for (const r of required) {
  const ok = files.includes(path.join(ROOT, r));
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  checked ${r}`);
}
console.log(failed ? `${failed} FAILED` : `all passed (${files.length} files)`);
process.exit(failed ? 1 : 0);
