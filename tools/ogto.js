'use strict';
// OGTO chunks and library packs, Node side (the GTO Libre app reads the same bytes in schema/postflop-chunk.ts).
//
// OGTO chunk: the app's v1 layout. Version 1 stores strategies in 5% steps (each row sums to 20), version 2 in 1%
// steps (each row sums to 100); nothing else differs. Amounts are chips; the pack header says how many chips make a bb.
//
// Pack: two files per match-up and flop.
//   <flop>.spot   "OGLS", u8 pack version (1), 3 zero bytes, u32 LE header length, the header (UTF-8 JSON), then the
//                 flop chunk compressed with raw deflate at header.flop.offset (from the start of the file).
//   <flop>.turns  every turn chunk compressed on its own with raw deflate, back to back. header.turns lists, per flop
//                 line, [card, offset, length, rawLength] for each canonical turn card; a reader fetches bytes
//                 offset..offset+length-1 (an HTTP Range request) and inflates them (DecompressionStream 'deflate-raw').
const zlib = require('zlib');
const crypto = require('crypto');

const PACK_MAGIC = 'OGLS';
const PACK_VERSION = 1;
const KINDS = ['Fold', 'Check', 'Call', 'Bet', 'Raise', 'AllIn'];
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function decodeChunk(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length < 18) throw new Error('OGTO chunk truncated');
  if (b.toString('latin1', 0, 4) !== 'OGTO') throw new Error('bad OGTO magic');
  const version = b[4];
  if (version !== 1 && version !== 2) throw new Error(`unsupported OGTO version ${version}`);
  const steps = version === 1 ? 20 : 100;
  const street = b[5] === 0 ? 'flop' : 'turn';
  const board = [...b.subarray(7, 7 + b[6])];
  let o = 18;
  const u8 = () => b[o++];
  const u16 = () => { const v = b.readUInt16LE(o); o += 2; return v; };
  const take = (n) => { if (o + n > b.length) throw new Error('OGTO chunk truncated'); const s = b.subarray(o, o + n); o += n; return s; };
  const combos = () => { const n = u16(); return Array.from({ length: n }, () => { const v = u16(); return [v & 0xff, v >> 8]; }); };
  const out = { version, steps, street, board, startingPot: b.readUInt16LE(11), effectiveStack: b.readUInt16LE(13), exploitabilityPct: b.readUInt16LE(15) / 100, is16: (b[17] & 1) === 1 };
  out.oopCombos = combos();
  out.ipCombos = combos();
  if (street === 'flop') { out.turnIsoCard = take(52); out.turnSuitPerm = take(208); }
  const nodes = [];
  for (let i = 0, n = u16(); i < n; i++) {
    const type = u8(), player = u8(), pot = u16(), stack = u16(), reach = u16() / 10000;
    if (type === 0) {
      const hands = player === 0 ? out.oopCombos.length : out.ipCombos.length;
      const actions = [];
      for (let a = 0, na = u8(); a < na; a++) actions.push({ kind: KINDS[u8()], amount: u16(), potPct: u16(), aggFreq: u16() / 10000, child: u16() });
      nodes.push({ type: 'decision', player, pot, stack, reach, actions, strategies: take(hands * actions.length), weights: take(hands) });
    } else if (type === 1) {
      const lineId = take(u8()).toString('utf8');
      const hasTurns = u8() === 1;
      nodes.push({ type: 'chance', pot, stack, reach, lineId, hasTurns, w0: take(out.oopCombos.length), w1: take(out.ipCombos.length) });
    } else if (type === 2) {
      nodes.push({ type: 'turn-leaf', pot, stack, reach, w0: take(out.oopCombos.length), w1: take(out.ipCombos.length) });
    } else if (type === 3) {
      nodes.push({ type: 'terminal', pot, stack, reach });
    } else throw new Error(`unknown node type ${type}`);
  }
  if (o !== b.length) throw new Error(`OGTO chunk has ${b.length - o} bytes after the last node`);
  out.nodes = nodes;
  return out;
}

// Structural checks of a decoded chunk: rows sum to the step count, children in range, parents before children.
function checkChunk(c) {
  c.nodes.forEach((n, i) => {
    if (n.type !== 'decision') return;
    const na = n.actions.length, hands = n.weights.length;
    for (let h = 0; h < hands; h++) {
      let s = 0;
      for (let a = 0; a < na; a++) s += n.strategies[h * na + a];
      if (s !== c.steps) throw new Error(`node ${i} hand ${h}: strategy sums to ${s}, not ${c.steps}`);
    }
    for (const a of n.actions) if (!(a.child > i && a.child < c.nodes.length)) throw new Error(`node ${i}: child ${a.child} out of order`);
    const agg = n.actions.reduce((s, a) => s + a.aggFreq, 0);
    if (n.weights.some((w) => w > 0) && Math.abs(agg - 1) > 0.001 * na) throw new Error(`node ${i}: action frequencies sum to ${agg}`);
  });
  return true;
}

// Builds the two pack files. chunks: { flop: Buffer, turns: [{ line, card, data: Buffer }] }. header: provenance etc.
function writePack(header, chunks) {
  const flopZ = zlib.deflateRawSync(chunks.flop, { level: 9 });
  const turnParts = [];
  const table = new Map();
  let off = 0;
  for (const t of chunks.turns) {
    const z = zlib.deflateRawSync(t.data, { level: 9 });
    if (!table.has(t.line)) table.set(t.line, []);
    table.get(t.line).push([t.card, off, z.length, t.data.length]);
    turnParts.push(z);
    off += z.length;
  }
  const turns = Buffer.concat(turnParts);
  const head = { ...header, packVersion: PACK_VERSION, turnsBytes: turns.length, turnsSha256: sha256(turns),
    turns: [...table].map(([line, cards]) => ({ line, cards })) };
  // the flop chunk's offset depends on the header length: settle it with a fixed-width placeholder
  head.flop = { offset: 0, length: flopZ.length, rawLength: chunks.flop.length, sha256Raw: sha256(chunks.flop) };
  let json = Buffer.from(JSON.stringify(head));
  head.flop.offset = 12 + json.length;
  for (let k = 0; k < 3; k++) { // offset digits can change the length once or twice
    json = Buffer.from(JSON.stringify(head));
    if (head.flop.offset === 12 + json.length) break;
    head.flop.offset = 12 + json.length;
  }
  if (head.flop.offset !== 12 + json.length) throw new Error('pack header length did not settle');
  const pre = Buffer.alloc(12);
  pre.write(PACK_MAGIC, 0, 'latin1');
  pre[4] = PACK_VERSION;
  pre.writeUInt32LE(json.length, 8);
  return { spot: Buffer.concat([pre, json, flopZ]), turns };
}

function readSpotHeader(spot) {
  if (spot.length < 12 || spot.toString('latin1', 0, 4) !== PACK_MAGIC) throw new Error('not an OGLS pack');
  if (spot[4] !== PACK_VERSION) throw new Error(`pack version ${spot[4]}`);
  const n = spot.readUInt32LE(8);
  const header = JSON.parse(spot.toString('utf8', 12, 12 + n));
  if (header.flop.offset !== 12 + n) throw new Error('flop offset does not follow the header');
  return header;
}

function readFlopChunk(spot, header) {
  const h = header || readSpotHeader(spot);
  const z = spot.subarray(h.flop.offset, h.flop.offset + h.flop.length);
  if (z.length !== h.flop.length || h.flop.offset + h.flop.length !== spot.length) throw new Error('flop chunk length does not match the header');
  const raw = zlib.inflateRawSync(z);
  if (raw.length !== h.flop.rawLength || sha256(raw) !== h.flop.sha256Raw) throw new Error('flop chunk does not match its sha256');
  return raw;
}

// Reads one turn chunk out of the .turns bytes (the whole file, or exactly the range bytes when `isRange`).
function readTurnChunk(header, turnsBytes, line, card, isRange) {
  const l = header.turns.find((x) => x.line === line);
  const e = l && l.cards.find((x) => x[0] === card);
  if (!e) throw new Error(`no turn chunk for line ${line}, card ${card}`);
  const z = isRange ? turnsBytes : turnsBytes.subarray(e[1], e[1] + e[2]);
  if (z.length !== e[2]) throw new Error('turn chunk length does not match the table');
  const raw = zlib.inflateRawSync(z);
  if (raw.length !== e[3]) throw new Error('turn chunk raw length does not match the table');
  return raw;
}

module.exports = { decodeChunk, checkChunk, writePack, readSpotHeader, readFlopChunk, readTurnChunk, sha256, KINDS, PACK_MAGIC };
