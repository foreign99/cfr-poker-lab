# Solver contract (shared by all engines and the UI)

## Overall goal

Build a local poker study tool in the style of commercial solver browsers, running on one Mac.
The user browses a solved hand from the first preflop action to the river, and at every node
sees what each hand does, how often, and with what EV.

The finished tool has:
- **Spot setup**: game (MTT/cash), players (HU, 6-max), stacks, antes, bet sizes, ChipEV.
- **Top action bar**: one column per decision (position, stack, actions, chosen action),
  board cards with colored suits, click any column to go back. Preflop flows into flop, turn, river.
- **Strategy + EV grid**: 13x13 cells split by action frequency, EV per hand.
- **Other views of the same node**: Ranges (both players' ranges), Breakdown (frequency by hand
  category: sets, two pair, draws), Equity chart, Table of all hands.
- **Right panel**: action summary (% and combos), pot and pot odds, per-combo Hands panel with EV
  per action, Summary, Filters, Blockers.
- **Reports**: aggregate flop reports (strategy over many flops).
- **Solve on demand**: any node that ends preflop can be solved postflop.

Current build (phase 1): the three engines below + the UI with action bar, grid, action summary,
Hands panel and solve-on-demand. Everything else in the list above is the backlog: do not build
it now, but do not design anything that blocks it (keep the node format and UI generic).

Three engines solve different games. One UI browses all of them through the same node format.

Runtime: Node 26, CommonJS, **no npm packages**. Run with `node server.js`, port 8787.

## Folder ownership (do not edit folders you do not own)

| Path | Owner |
|---|---|
| `lib/equity.js`, `lib/equity.json` | shared, read-only. Hand classes, combos, `eval7`, card helpers, 169x169 equity table `E` and combo weights `W`. |
| `server.js`, `CONTRACT.md` | integrator (main session). Read-only for engine agents. |
| `engines/hu-preflop/`, `public/` | agent A (heads-up preflop + the whole UI) |
| `engines/postflop/` | Rust-backed postflop engine (kind 'postflop'), wraps b-inary/postflop-solver (AGPL-3.0) |
| `engines/postflop-js/` | old JS postflop engine (kind 'postflop-js'), kept as fallback and reference |
| `lib/postflop.js` | resolver for tools: Rust engine if present, else JS |
| `engines/sixmax-preflop/` | agent C |
| `engines/pushfold/` | old push/fold solver, leave as is |
| `cache/` | any engine may write `cache/<kind>-<hash>.json` |

## Card and hand notation (from `lib/equity.js`)

- Card id `0..51` = `rank * 4 + suit`. rank 0 = `2` ... 12 = `A`. suits `c d h s`. Names like `Jd`.
- Hand class: 169 ids, `id = row * 13 + col`, row/col 0 = Ace. Names `AA`, `AKs`, `AKo`. `className(id)`, `classOf(a, b)`.
- Combo name: high card first, e.g. `KsKh`, `As2s` (`comboName(a, b)`).
- `loadEquity()` → `{ E, W }`: `E[i*169+j]` = all-in equity of class i vs class j (card removal included), `W[i*169+j]` = number of non-conflicting combo pairs.

## Engine module interface

Each engine folder has `index.js` that exports:

```js
module.exports = {
  kind: 'hu-preflop',                 // 'hu-preflop' | 'postflop' | 'sixmax-preflop'
  title: 'Heads-up preflop',
  params: [ { name: 'stack', type: 'number', default: 100, min: 5, max: 300, label: 'Stack (bb)' }, ... ],
  // Must not block the event loop for more than ~200 ms at a time: run long work in worker_threads.
  async solve(params, onProgress /* (fraction 0..1, message) */) {
    return {
      root: '<nodeId>',
      getNode(id) { return Node },     // fast; may return the Node or a Promise of it
      dispose() {},                    // optional: free memory/processes when the server drops this solve
      stats: { iterations, exploitabilityPctPot /* or null */, ms },
    };
  },
};
```

The engine fills in defaults for missing params and clamps values.
Param `type`: `number` | `text` | `boolean` | `select` (with `options: [...]`) | `json`.
Terminal nodes may also carry `ranges: { [pos]: { class: weight } }` (reach of each player still in).

## Node format (what `getNode` returns, what the UI renders)

```js
{
  id: 'string',                       // opaque, unique in this solve
  street: 'preflop' | 'flop' | 'turn' | 'river',
  board: ['Jd','8s','7c'],            // cards so far ([] preflop)
  pot: 6.0,                           // bb in the middle, incl. blinds/antes and bets this street
  players: [                          // one entry per seat, in seat order, for the top action bar
    { pos: 'SB', stack: 97.5, invested: 2.5, folded: false },   // stack = behind, invested = put in this hand
  ],
  history: [                          // actions that lead here, for the top action bar (one column per entry)
    { pos: 'SB', street: 'preflop', label: 'Raise 2.5', nodeId: '<id of node where this action was taken>' },
  ],
  toAct: 'BB' | null,                 // null for terminal and chance nodes
  toCall: 1.5,                        // bb that toAct must add to call (0 if check is possible)
  actions: [                          // empty at terminal nodes
    { label: 'Fold', type: 'fold', amount: 0, child: '<nodeId>' },
    { label: 'Call', type: 'call', amount: 1.5, child: '<nodeId>' },
    { label: 'Raise 8', type: 'raise', amount: 8, child: '<nodeId>' },   // amount = total bet size this street ("raise to")
    { label: 'Allin 100', type: 'allin', amount: 100, child: '<nodeId>' },
    // types: fold | check | call | bet | raise | allin | deal (chance: label = card, e.g. 'Kh')
  ],
  handKind: 'class' | 'combo',        // preflop engines: 'class' (169). postflop: 'combo' (1326 names)
  hands: {                            // only hands with reach weight > 0 for toAct
    'AKs': {
      weight: 0.85,                   // reach probability of this hand for toAct (0..1) at this node
      strategy: [0.0, 0.3, 0.7, 0.0], // one frequency per action, sums to 1
      ev: [0, 1.2, 1.9, -0.4],        // EV in bb per action, relative to folding now (fold = 0), null if unknown
    },
  },
  terminal: null | {
    type: 'fold' | 'showdown' | 'flop',   // 'flop' = preflop engine ends here, postflop can continue
    // For type 'flop' (two players left): everything a postflop solve needs.
    flop: { oop: 'BB', ip: 'SB', pot: 6, stack: 97.5,
            ranges: { BB: { 'AKs': 0.7, ... }, SB: { ... } } },   // class -> reach weight 0..1
  },
  note: 'optional text, e.g. what the engine simplified at this node',
}
```

- Chance nodes (next street card): `toAct: null`, `actions` of type `deal`, one per possible card. `hands` may be empty.
- `hands[...].ev` uses the player to act's view. Fold = 0, the usual convention in solver tools.
- The UI aggregates combos into the 13x13 grid itself (weighted by `weight`).

## HTTP API (server.js, already written)

| Method | Path | Body / query | Answer |
|---|---|---|---|
| GET | `/api/engines` | | `[{ kind, title, params }]` |
| POST | `/api/solve` | `{ kind, params }` | `{ solveId }` (starts the solve in the background) |
| GET | `/api/solve/:solveId` | | `{ kind, params, status: 'running'|'done'|'error', progress, message, stats, root, error }` |
| GET | `/api/solve/:solveId/node?id=<nodeId>` | | Node |
| GET | `/api/pushfold?stack=&ante=&iterations=` | | old push/fold result (for `/pushfold.html`) |

Static files are served from `public/` (`/` → `public/index.html`).

## Postflop terminal in preflop trees (simplification)

Preflop engines do not solve postflop play. At a terminal where two or more players see a flop,
value each player's hand as `pot * equity * R`, where `R` = equity realization:
`R = 1.0` for the player in position, `R = 0.88` for the player out of position
(make R a param). Heads-up, normalize the two shares so they sum to the pot (zero-sum):
`share_ip = E*R_ip / (E*R_ip + (1-E)*R_oop)` of the pot. For multiway, normalize the same way over all players left. Document any further simplification in the node `note` and in the engine README.

## Each agent must deliver

1. `engines/<kind>/index.js` + its files, matching this contract.
2. `engines/<kind>/test.js`: runnable with `node engines/<kind>/test.js`, prints checks and exits non-zero on failure.
3. `engines/<kind>/README.md`: tree, algorithm, simplifications, solve time, known limits (short).

## Realization samples (hu-preflop and sixmax-preflop calibration)

- A `POST /api/solve` for a postflop engine may carry `params.source = { kind: 'hu-preflop', spotKey, terminalKey }`
  (from `node.terminal.spotKey` / `node.terminal.key` of a hu-preflop flop terminal). The server strips it before the
  engine sees the params. When the solve is done, the server saves a sample (flop boards only):
  `cache/realization-samples/<spotKey>/<sha1(terminalKey)[0..12]>/<board>.json` =
  `{ terminalKey, board, pot, rangesHash, ranges, createdAt, solver, ev: { SB: {combo: ev}, BB }, eq: { SB: {combo: eq}, BB } }`.
  `ev` = `stats.rootEv` (oop/ip mapped to positions), `eq` = `stats.rootEq` if the engine gives it, else Monte Carlo
  in a worker. A file is only replaced by a newer sample. `GET /api/solve/:id` adds `sample: { file, flops } | { error }`.
- Postflop engines used for calibration must give `stats.rootEv = { oop: {combo: ev}, ip: {...} }` (bb won from the
  flop root) and should give `stats.rootEq` (same shape, equity vs the opponent range), plus `solveStats(params)`.
- `lib/realization.js` builds the table; `tools/calibrate-hu.js` writes the same samples (batch fill).
- 6-max: `params.source = { kind: 'sixmax-preflop', spotKey, terminalKey, group }` (from `node.terminal.spotKey`,
  `.key`, `.group` of a heads-up sixmax-preflop flop terminal; `spotKey` = `6max-<hash>`, `key` = node id). The sample is
  the same file, plus `group`, `oop` and `ip` (positions, e.g. `ev: { BTN: {...}, BB: {...} }`). A group is
  `<pot type> <IP pos> vs <OOP pos>`, pot type `LIMP` | `SRP` | `3BP` | `4BP` (e.g. `SRP BTN vs BB`).
  `sample.flops` in the status answer counts the samples of the group, and the answer adds `sample.group`.
  `buildGroupTable()` pools all terminals of a group; `tools/calibrate-sixmax.js` is the batch fill.
  6-max flop terminals also carry `terminal.name`, `terminal.mass` (share of all deals that reach it) and
  `terminal.calibrated`. A `spotKey` must match `[\w-]{1,64}`, else no sample is saved.

| Method | Path | Body | Answer |
|---|---|---|---|
| GET | `/api/idle` | | `{ enabled, idleMs, idleForMs, running, last, hasSpot }` |
| POST | `/api/idle` | `{ enabled }` | same |

Idle filler (`idle.js`, off by default, setting kept in `cache/idle.json`): after `IDLE_MS` (default 5 min) without
API requests (other than `/api/idle`) and with no solve running, it solves one flop for the last used hu-preflop
spot (terminal with the best reach mass / (samples + 1), first `flopSubset(20)` board not sampled) in a child
process, with kind `postflop` if loaded, else `postflop-js`. Any other API request kills it.

## Flop reports

A flop report solves one heads-up flop spot on many flops and aggregates the root results (`lib/reports.js`, CLI
`tools/flop-report.js`). Runs in local mode only. The static site answers `GET /api/reports` and `GET /api/report/:id`
read-only from the precomputed data (see "Precomputed data"); `POST /api/report` answers 404 there.

Input (`POST /api/report` body):

```js
{ kind: 'hu-preflop' | 'sixmax-preflop', params: { ...preflop params }, terminalKey: 'SB:Raise 2.5/BB:Call' }
// terminalKey = node.terminal.key, or the node id of a heads-up flop terminal
// or a postflop spot:
{ spot: { ranges: { BB: {...} | 'range text', SB: ... }, pot: 5, stack: 97.5, oop: 'BB', ip: 'SB' } }
// plus, for both:
  flops: 25 | 49 | 95,                         // lib/flops.js flopSubset(n); default 25
  tree: { flopBets, flopRaises, turnBets, turnRaises, riverBets, riverRaises, donkBets, raiseCap, allinSpr,
          iterations, targetExploitability /* default 1 */, maxSeconds /* default 300 */, threads /* default 4 */ }
```

- One postflop solve at a time (engine `postflop`, else `postflop-js`), 4 threads by default. Reports queue behind each other.
- A flop from a `hu-preflop` terminal also saves a realization sample (same files as "Solve flop").
- Storage: `cache/reports/<id>.json` (`REPORTS_DIR`), written after each flop. `id` = hash of the input without
  `threads`. The same input gives the same id: a stopped report continues, a finished one is returned as it is.
  The spot (ranges, pot, stack) is fixed when the report starts, so new calibration samples do not change it.

| Method | Path | Body | Answer |
|---|---|---|---|
| POST | `/api/report` | input above | `{ reportId, status: 'queued' \| 'running' \| 'done' }`, 400 `{ error }` on bad input |
| GET | `/api/report/:id` | | report (below), 404 if unknown |
| GET | `/api/reports` | | `[{ id, status, name, done, total, progress, createdAt, updatedAt, runMs, input }]`, newest first |

Report:

```js
{
  id, status: 'queued' | 'running' | 'done' | 'error' | 'stopped',  // stopped: not running, not done (POST again)
  message, error, progress /* 0..1 */, done, total, current /* board being solved */, etaMs,
  name /* 'Raised pot (SB 2.5 / BB call)' */, createdAt, updatedAt, runMs /* solve time of all runs */, engine,
  input, tree, flops: ['Kh7h2h', ...],
  spot: { oop, ip, pot, stack, ranges, source: { kind, spotKey, terminalKey, name, mass } | null },
  results: [{                                    // one per finished flop, in the order of flops
    board: 'Kh7h2h',
    texture: { suits: 'monotone' | 'two-tone' | 'rainbow', pairing: 'unpaired' | 'paired' | 'trips',
               high: 'K', highRank: 11, ranks: [11, 5, 0], group: 'mono-unpaired-KQ' },
    oop: { player: 'BB', actions: [{ label: 'Check', type: 'check', amount: 0, freq: 0.62 }, ...], bet: 0.38 },
    ip: { player: 'SB', actions: [...], bet } | null,   // IP at the node after OOP checks
    ev: { oop, ip },                                     // bb won from the flop root (shares of the pot)
    eq: { oop, ip },                                     // range equity
    exploitabilityPctPot, iterations, ms, sample: 'saved' | ... (hu-preflop source only),
  }],
  summary: [{                                    // mean over the flops of each group (each flop = equal share)
    key: 'all' | 'monotone' | 'two-tone' | 'rainbow' | 'unpaired' | 'paired' | 'trips' | 'high-A' ... 'high-9',
    label, by: null | 'suits' | 'pairing' | 'high', n,
    oop: { n, actions: [{ label, type, amount, freq }], bet }, ip: same | null,
    ev: { oop, ip }, eq: { oop, ip }, exploitabilityPctPot,
  }],
}
```

A batch run can stop with flops left (`--shard`, `--limit`, `--budgetMin` of `tools/flop-report.js`): the file then
has `status: 'partial'`, which the API shows as `stopped`. `POST /api/report` with the same input continues it.

## Precomputed data

Batch solves run on GitHub runners (`.github/workflows/precompute.yml`, manual start; a pull request that changes the
pipeline runs a smoke test without publishing). The results are in the release with tag `data`, which each run
replaces:

- `cfr-data.tar.gz`: the layout of `cache/`: `reports/<id>.json` (same format and id as a local run of the same
  input) and `realization-samples/<spotKey>/<terminal hash>/<board>.json` (same files as a local solve writes).
- `manifest.json`:

```js
{
  version: 1, createdAt, gitSha,
  reports: [{ id, name, status: 'done' | 'partial', done, total, flops /* = total */, progress, createdAt, updatedAt,
              runMs /* sum of the flop solve times */, input }],
  samples: [{ spotKey, group /* 6-max group, or the heads-up terminal key */, kind: 'sixmax-preflop' | 'hu-preflop', count }],
  totals: { reports, reportsDone, samples },
}
```

Pipeline: **plan** (`tools/precompute-plan.js`: downloads the data, runs the tool's `--plan` mode, which solves no
flop, and gives each task min(missing work, shards) shards; nothing missing = no shards) → **build** (native Rust
engine, once) → **shard** (one runner each, `--shard i/n` = items i-1, i-1+n, ... of the missing flops or jobs,
`lib/shard.js`; each flop is saved when done, `--budgetMin` stops before the 350-minute job limit) → **merge**
(`tools/merge-data.js`: old data + shard outputs) → **publish** (merges once more with the newest data, then replaces
the release assets and starts the Pages build).

- Spots come from `tools/presets.json` (`--preset`). The spot of a report is solved without samples (flat
  realization), so each run of the same input gets the same spot. A flop-report preset is
  `{ title, kind, params, terminal, tree? }`; `terminal` is a `terminalKey` (6-max: the node id). The library
  presets: `cash100-btn-vs-bb-srp`, `cash100-co-vs-bb-srp`, `cash100-sb-vs-bb-srp`, `cash100-utg-vs-bb-srp`,
  `cash100-bb-3bet-vs-btn`, `cash100-btn-3bet-vs-co`, `cash100-sb-3bet-vs-btn` (6-max, `{ stack: 100 }`),
  `mtt40-btn-vs-bb-srp`, `mtt25-btn-vs-bb-srp` (6-max, `{ stack: 40 | 25, ante: 1 }`) and `hu-100bb-srp`. The
  workflow's `preset` choice list must name every preset (`tools/presets.test.js` checks it). 6-max jobs take their terminals and ranges from
  the flat preflop solve (`tools/calibrate-sixmax.js` round 1). With the input `start: calibrated` they come from
  the preflop solve with the samples in the data instead, so each run is one more calibration round: the ranges are
  new and every flop is solved again (not with `force`, which starts without the data). The raked cash presets are
  `rake5-open-2bb`, `rake5-open-2.5bb` and `rake5-open-3bb` (`{ stack: 100, rakePct: 5, rakeCapBb: 3 }`, the small
  blind opens 0.5bb larger). The input `maxSeconds` is the time limit of one calibration flop solve.
- Damped tables (convergence of the calibration loop): an undamped round swings, because a wide defending range
  realizes worse, so the next solve defends narrower, and the reverse. The input `damp` (sixmax-calibration with
  `start: calibrated`; the plan step fails otherwise) blends each round into one stored table per spot:
  `D_k = D_{k-1} + alpha x (T_k - D_{k-1})`, alpha 0.5, per group and hand class, where `T_k` is built only from this
  round's samples (same terminal and ranges hash as the plan). A class `T_k` did not measure keeps its old value.
  The merge job runs `node tools/damp-table.js --plan work/t1/plan.json --dir data/realization-samples` after the merge;
  it exits non-zero (the run publishes nothing) when fewer than 90% of the planned flops exist with the round's ranges,
  or when the newest damped table in the data is not the one the plan's preflop solve used. The first damped round of a
  spot with no earlier damped table has nothing to blend with and stores `D_1 = T_1` (alpha 1 in the file); a seed
  (`damp-table.js --seed --preset <p> --from <dirA> --from <dirB> --round N --dir <target>`, oldest folder first)
  starts a spot from the blend of earlier rounds instead. Locally: `calibrate-sixmax.js --damp [alpha]` after each
  complete round. A plan file also holds `rfi` (UTG, HJ, CO, BTN, SB in %), `table: { version, round }` (round 0: no
  damped table) and `iterations` of its preflop solve.
  File: `realization-samples/<spotKey>/damped/rNN.json` (NN = round, two digits; never overwritten):
  `{ group: 'damped table', createdAt, round, alpha, parent /* table version the round's plan used */, coverage /* matching
  samples / planned terminals x flops */, rfi: { measured /* solve from T_k laid over the previous damped table (alpha 1); T_k alone when there is none (first round, seed: the last folder) */, damped /* solve from D_k */ }, groups }`,
  `groups` as the group tables of `lib/realization.js` plus `<seat>meas` flags. It has no `terminalKey`, so sample
  readers skip it (`merge-data` lists it as group "damped table"), and the engine uses the newest one in place of the table
  built from samples (`stats.realization` names it). A round is converged when every seat's `rfi.damped` moved under 1.0
  point from the previous damped table and `rfi.measured` is within 2.0 points of it; `damp-table.js` prints that verdict. The damp tool's preflop solves never use the engine's solve cache. A class measured for the first time in a round (flag 0 in the previous table) takes the round's value without blending.
- Estimator option (`lib/realization-balanced.js`): the table built from samples can use the `balanced` estimator instead of the
  plain pooled one (`o.estimator` of `buildGroupTable`, `--estimator balanced` of `calibrate-sixmax.js` and `damp-table.js`, or an
  `estimator` field of a calibration preset). The fixed flop set has an uneven rank mix, and a hand that pairs the flop realizes
  much less than one that misses, so per hand the flops that pair a rank of the hand and those that do not are reweighted to
  their true shares (0.324 unpaired hands, 0.118 pairs; only when each side has at least `minSide` = 2 flops), then R is
  smoothed: `(1 - smooth) * own + smooth * mean of the measured same-type neighbours`, `smooth` = 0.5. A class never measured
  takes the neighbour mean when it has a measured neighbour (flag `<seat>fill`), else the group average. The default stays the
  plain estimator and its tables and damped files are unchanged. A table built with the option has `estimator: { name, version,
  minSide, smooth, fill }`, and so does its damped file; a damped table is never blended with a parent built by another
  estimator (`damp-table.js` refuses, `dampGroupTables` throws). `damp-table.js --reseed --preset <p> --from <dir> --dir <target>
  [--round N] [--dry]` starts the balanced estimator from the newest default-estimator damped table of `<dir>`, corrected from the
  samples in `<dir>` (the plan file records the estimator for later rounds).
  `--from` must be the folder of a single round (a terminal with samples of two ranges hashes is refused) and `--from` is given once.
  The three six-player `rake5-open-*` presets set `estimator: balanced`, `iterations: 3000` and a preflop `maxSeconds` of 900 in `spot`
  (not part of the spot key), so the plan, the shards and the damp step agree. Damped files store `iterations`; a round whose
  iterations differ from its parent's is saved but prints "not comparable" instead of a verdict and is never "converged".
- Calibration data sets (`calSet`): a 6-max spot may carry `calSet` (1 to 32 characters `a-z`, `0-9`, `-`; a malformed name
  throws). It changes only the spot key, never the tree, the payoffs or the solve; without it (absent or empty) the key and
  the solve cache key are exactly as before, so published tables keep their folders. A data set is a second calibration of a
  published spot that must not touch that spot's damped tables: the presets `rake5-open-2bb-3bet`, `rake5-open-2.5bb-3bet` and
  `rake5-open-3bb-3bet` (`calSet: 'threebet-v1'`) measure the three-bet pot and cold-call groups the published tables lack.
  Their first table is `damp-table.js --seed-table <dir>/<spotKey>/damped/rNN.json --preset <p> --round 1 --dir <target>
  [--threads n]`: the published table of the same spot without `calSet`, every group copied as it is, one preflop solve at
  the preset's iterations for both `rfi` rows, and `source` (file, sha1, spot key, round, version, frozen and measured groups)
  in the file. It refuses a file of another spot, another estimator or iteration count, and preset groups the file already
  has. Groups the preset does not list are never planned, so `dampGroupTables` keeps them byte-identical in every round.
- Floor weight (`calibrate-sixmax.js --floor <w>`, workflow input `floor`, w below 0.05): the flop solves give every hand class
  outside a player's range the weight w, so the solve returns its EV and the class is measured every round. Without it a
  class that leaves a range is never measured again and `dampGroupTables` keeps its last value for good. The sample keeps
  the terminal's own `ranges` (so the ranges hash and the coverage check are unchanged) and records `floor: w`; `poolR` counts
  a floored class with weight w (its R is a per-class ratio, so w does not change it) and leaves it out of the group average.
  The plan file records the floor and the shards use the plan's value. Without the option (the default) no sample has the
  field and every table, plan and workflow command is byte-identical to before. `rake5-open-2.5bb-3bet-all` lists all 30
  groups of data set `threebet-v1` for rounds with a floor. `damp-table.js --fresh-out-of-range` (workflow input `fresh`,
  plan with a floor only) is for the first floored round: classes outside that round's ranges take the measured value
  instead of a blend with the old value they kept since they left the range.
- Named flop sets (`lib/flopsets/<name>.json`: `name`, `boards` [{ `board`, `w` }], optional `mixK`; `calibrate-sixmax.js
  --flopSet <name>` or the preset field `flopSet`): the round solves the set's boards instead of `flopSubset(--flops)`, and
  `--flops` must equal the set's size. The plan records `flopSet`, `flopWeights` and `mixK`; each sample records its board's
  weight as `flopWeight`, and `poolR` then weights each sample by it instead of by its texture group (a sample without one is
  left out when others have one). `damp-table.js` builds T_k with the plan's `mixK` and, for a plan with weights, needs full
  coverage unless `--minCoverage` is given. `damp-table.js --seed-copy <dir>/<key>/damped/rNN.json --from-calset <name>
  --preset <p> --round 1 --dir <target>` starts the data set of a new flop set (its own `calSet`) from a table of another
  `calSet` of the same game, all groups copied and all measured again. Presets `rake5-open-2.5bb-flopset2` (`flopset2-a39`,
  `calSet: 'flopset2-a'`) and `rake5-open-2.5bb-flopset2-holdout` (`flopset2-b39`, `calSet: 'flopset2-b'`). Without a flop
  set no sample, plan or table changes.
- Shrink (`lib/realization-shrink.js`; `buildGroupTable` / `poolR` option `shrink`, flop set field `shrink`): `eb-group` or
  `eb-fit` replaces the flat shrink `m = n / (n + mixK)` toward `rIp`, `rOop`. Per class, m = tau2 / (tau2 + se^2) with se the
  leave-one-flop-out jackknife SE of its measured R and tau2 the between-class variance around the target net of noise
  (method of moments); the target is the seat's group average (`eb-group`) or a weighted least-squares fit on hand features
  (`eb-fit`). A class measured on fewer than `minBoards` (3) boards takes the target. It runs before the balanced
  estimator's smoothing. With the option the table has `shrink` (full spec), each group `<pos>shrink` (tau2, classes used, fit),
  and its version a suffix; damped files record `shrink`. The plan records the flop set's `shrink` and `damp-table.js` uses it;
  a round whose shrink differs from the newest damped table's is refused unless alpha is 1. Samples do not change, so samples
  of earlier rounds can be rebuilt with either shrink. Without the option every sample, plan, table and damped file is
  byte-identical to before.
- Payoff (`engines/sixmax-preflop` param `payoff`, preset `spot.payoff`): `share` (default) pays a calibrated group's flop
  terminal the zero-sum share E*R_h / (E*R_h + (1-E)*R_opp) of potNet; `linear` pays potNet * E * R_h, the quantity a sample
  measures R by, so at the measurement ranges it pays the measured flop EV up to the gap between the flop-weighted flop equity
  and the engine's preflop equity. Flat terminals use the share either way. Not part of the spot key (samples measure the same
  R either way). A linear round's samples record `payoff: 'linear'`, `buildGroupTable` counts only samples of the round's payoff,
  plans and damped files record it, and a payoff switch against the newest damped table is refused unless alpha is 1.
- Floor guard (`lib/realization-guard.js`; `poolR` option `floorGuard`, preset field `floorGuard`): `discount` multiplies every EV
  a sample contributes at the floor weight (a class outside that sample's range) by k (0.87), before the shrink and smoothing.
  Tables record `floorGuard`, their version gets a suffix and each group `<pos>floor` flags; plans and damped files record it;
  a switch is refused unless alpha is 1. Presets `rake5-open-2.5bb-flopset2-lin` and `-lin-holdout` carry linear payoff, the guard
  and the 15 four-bet pot groups on the flopset2 keys. Without either option every sample, plan, table and damped file is
  byte-identical to before.
- Round averaging (`lib/round-average.js`; preset field `roundAverage`): with `own-weight` the flops of a round are solved on the
  running average of the rounds' ranges, and the damp step averages the rounds' values per class by the class's own weight in place
  of the alpha blend (`--alpha` is refused). The damped file then has `roundAverage`, `averageRanges` `{ [group]: { key, rounds,
  ranges } }` and `<pos>own` rows, the sums of the weights. Needs a start table with `averageRanges`, a floor and
  `--start calibrated`. The presets `level-fix-4bp` and `level-fix-3bp4bp` use it and publish only to the release `level-fix`;
  `level-fix-check` and `level-fix-proof` solve 78 other flops and never publish. Without the option plans, tables and damped
  files are as before.
- Fixed ranges (`lib/fixed-ranges.js`; preset field `fixedRanges`, a file `tools/ranges/<name>.json`): a plan solves its pinned
  terminals on the ranges of the file in place of its preflop solve's, to check a finished chart on other flops. Each terminal
  needs both seats in the file. Not with `roundAverage`. The `level-fix-pilot-*` and `pick-once-*`
  presets use it and never publish.
- Every publish also uploads `cfr-data-run<run number>.tar.gz` (a copy of that run's `cfr-data.tar.gz`) to the release,
  so the samples of each round stay recoverable; `fetch-data.js` reads only `cfr-data.tar.gz` and `manifest.json`.
- The step that starts the Pages build runs only in `mortennordbye/cfr-poker-lab`; a fork publishes its data release
  and stops there.
- Merge rules: the files of a report id with the newest `createdAt` are joined (a `force` run makes a new one,
  which replaces the old results); a sample path that two inputs have keeps the newer sample (`createdAt`).
- `tools/fetch-data.js` (`just data`, `just data-docker`) unpacks the data into `cache/` and never overwrites a file
  that exists. The Pages build puts `reports/` and `manifest.json` in `dist/data/`; the static site reads them
  (`public/browser/local-api.js`).
