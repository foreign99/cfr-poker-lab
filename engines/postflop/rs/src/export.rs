// Library export: writes a solved flop as OGTO chunks, the binary format the GTO Libre app reads
// (app schema/postflop-chunk.ts). One flop chunk with every flop decision, and one turn chunk per flop line that
// reaches the turn (reach >= turnLineMinReach) and per turn card up to suit isomorphism. Ported from the app's
// batch/src/encoder.rs (same layout, same pruning and rounding rules) with two changes:
//   - strategy steps are a parameter: 20 (5% steps, OGTO version 1) or 100 (1% steps, OGTO version 2);
//   - amounts are in the engine's chips (`scale` chips per bb, 100 here; the app's v1 files use 10).
// The chunks are returned as base64 in a JSON answer, so the native and the WebAssembly front ends answer alike.

use postflop_solver::*;
use serde_json::{json, Value};
use std::collections::HashMap;

const MAGIC: &[u8; 4] = b"OGTO";

pub struct ExportOptions {
    pub steps: u32,
    pub prune_below: f64,
    /// Keep fold, check and call at any frequency, so every decision offers its passive choices and their lines.
    pub keep_passive: bool,
    pub turn_line_min_reach: f64,
    pub drift_reach: f64,
}

impl ExportOptions {
    pub fn from_json(v: &Value) -> Result<ExportOptions, String> {
        let steps = v["steps"].as_u64().unwrap_or(100) as u32;
        if steps != 20 && steps != 100 {
            return Err("export steps must be 20 or 100".into());
        }
        Ok(ExportOptions {
            steps,
            prune_below: v["pruneBelow"].as_f64().unwrap_or(0.03),
            keep_passive: v["keepPassive"].as_bool().unwrap_or(false),
            turn_line_min_reach: v["turnLineMinReach"].as_f64().unwrap_or(0.01),
            drift_reach: v["driftReach"].as_f64().unwrap_or(0.10),
        })
    }
}

struct Act {
    kind: u8,
    amount: u16,
    pot_pct: u16,
    agg_bps: u16,
    child: u16,
}

enum Node {
    Decision { player: u8, pot: u16, stack: u16, reach: u16, actions: Vec<Act>, strategies: Vec<u8>, weights: Vec<u8> },
    Chance { pot: u16, stack: u16, reach: u16, line_id: String, has_turns: bool, w0: Vec<u8>, w1: Vec<u8> },
    TurnLeaf { pot: u16, stack: u16, reach: u16, w0: Vec<u8>, w1: Vec<u8> },
    Terminal { pot: u16, stack: u16, reach: u16 },
}

fn kind_amount(a: Action) -> (u8, i32) {
    match a {
        Action::Fold => (0, 0),
        Action::Check => (1, 0),
        Action::Call => (2, 0),
        Action::Bet(x) => (3, x),
        Action::Raise(x) => (4, x),
        Action::AllIn(x) => (5, x),
        _ => (1, 0),
    }
}

// Line ids as the app's batch writes them: x, c, f, b<pct of pot>, r<pct of pot>, ai; joined with "-".
fn slug(a: Action, pot: i32) -> String {
    let pct = |x: i32| ((x as f64 / pot.max(1) as f64) * 100.0).round() as i32;
    match a {
        Action::Fold => "f".into(),
        Action::Check => "x".into(),
        Action::Call => "c".into(),
        Action::Bet(x) => format!("b{}", pct(x)),
        Action::Raise(x) => format!("r{}", pct(x)),
        Action::AllIn(_) => "ai".into(),
        _ => "u".into(),
    }
}

fn u16_checked(x: i64, what: &str) -> Result<u16, String> {
    if (0..=65535).contains(&x) {
        Ok(x as u16)
    } else {
        Err(format!("{what} {x} does not fit in 16 bits"))
    }
}

fn quantize_weights(w: &[f32]) -> Vec<u8> {
    w.iter().map(|&x| (x.clamp(0.0, 1.0) * 255.0).round() as u8).collect()
}

/// Largest-remainder rounding of probabilities (sum 1) into integers that sum to `steps`.
pub fn quantize_row(probs: &[f64], steps: u32) -> Vec<u8> {
    let n = probs.len();
    if n == 0 {
        return Vec::new();
    }
    let s = steps as f64;
    let scaled: Vec<f64> = probs.iter().map(|&p| p.clamp(0.0, 1.0) * s).collect();
    let mut q: Vec<u32> = scaled.iter().map(|&v| v.floor() as u32).collect();
    let sum: u32 = q.iter().sum();
    if sum < steps {
        let mut rem: Vec<(usize, f64)> = scaled.iter().enumerate().map(|(i, &v)| (i, v - v.floor())).collect();
        rem.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
        for &(i, _) in rem.iter().take((steps - sum) as usize) {
            q[i] += 1;
        }
    } else if sum > steps {
        let mut excess = sum - steps;
        while excess > 0 {
            let i = (0..n).max_by_key(|&i| q[i]).unwrap();
            q[i] -= 1;
            excess -= 1;
        }
    }
    q.into_iter().map(|v| v as u8).collect()
}

/// Canonical turn card per card and the suit swap from a card's suits to the canonical ones (app batch encoder).
pub fn turn_isomorphism(flop: [Card; 3]) -> ([u8; 52], [[u8; 4]; 52], Vec<u8>) {
    let mut suit_ranks: [Vec<u8>; 4] = Default::default();
    for &c in &flop {
        suit_ranks[(c & 3) as usize].push(c >> 2);
    }
    for r in &mut suit_ranks {
        r.sort_unstable();
    }
    let mut groups: HashMap<Vec<u8>, Vec<u8>> = HashMap::new();
    for s in 0..4u8 {
        groups.entry(suit_ranks[s as usize].clone()).or_default().push(s);
    }
    let mut iso = [255u8; 52];
    let mut perm = [[0u8, 1, 2, 3]; 52];
    let mut canonical = Vec::new();
    for card in 0..52u8 {
        if flop.contains(&card) {
            continue;
        }
        let (rank, suit) = (card >> 2, card & 3);
        let canon_suit = groups[&suit_ranks[suit as usize]][0];
        let canon = (rank << 2) | canon_suit;
        iso[card as usize] = canon;
        let mut p = [0u8, 1, 2, 3];
        if suit != canon_suit {
            p[suit as usize] = canon_suit;
            p[canon_suit as usize] = suit;
        }
        perm[card as usize] = p;
        if card == canon {
            canonical.push(card);
        }
    }
    (iso, perm, canonical)
}

struct Walk<'a> {
    opt: &'a ExportOptions,
    nodes: Vec<Node>,
    turn_lines: Vec<(String, Vec<usize>)>,
    root_weight: f64,
    is_flop: bool,
    max_drift: f64,
    max_drift_reached: f64,
    max_prune_shift: f64,
}

fn pot_stack(game: &PostFlopGame) -> (i32, i32) {
    let b = game.total_bet_amount();
    let c = game.tree_config();
    (c.starting_pot + b[0] + b[1], (c.effective_stack - b[0].max(b[1])).max(0))
}

fn nearest_kept(i: usize, actions: &[Action], kept: &[usize]) -> usize {
    let (_, amt) = kind_amount(actions[i]);
    let mut best = (0usize, i32::MAX);
    for (pos, &k) in kept.iter().enumerate() {
        let d = (amt - kind_amount(actions[k]).1).abs();
        if d < best.1 {
            best = (pos, d);
        }
    }
    best.0
}

fn is_passive(a: Action) -> bool {
    matches!(a, Action::Fold | Action::Check | Action::Call)
}

/// Indices of the actions the chunk stores: those played at least `prune_below` of the time, plus fold, check and
/// call when `keep_passive` is set. Never empty: with nothing kept, the most played action stays.
fn kept_actions(agg: &[f64], actions: &[Action], opt: &ExportOptions) -> Vec<usize> {
    let mut kept: Vec<usize> =
        (0..actions.len()).filter(|&a| agg[a] >= opt.prune_below || (opt.keep_passive && is_passive(actions[a]))).collect();
    if kept.is_empty() {
        kept.push((0..actions.len()).max_by(|&a, &b| agg[a].total_cmp(&agg[b])).unwrap_or(0));
    }
    kept
}

fn walk(game: &mut PostFlopGame, w: &mut Walk, slugs: &mut Vec<String>) -> Result<u16, String> {
    let (pot, stack) = pot_stack(game);
    let (pot16, stack16) = (u16_checked(pot as i64, "pot")?, u16_checked(stack as i64, "stack")?);
    let ws: f64 = game.weights(0).iter().chain(game.weights(1).iter()).map(|&x| x as f64).sum();
    let reach = if w.root_weight > 0.0 { (ws / w.root_weight).clamp(0.0, 1.0) } else { 0.0 };
    let reach16 = (reach * 10000.0).round() as u16;
    let idx = u16_checked(w.nodes.len() as i64, "node count")?;

    if game.is_terminal_node() {
        w.nodes.push(Node::Terminal { pot: pot16, stack: stack16, reach: reach16 });
        return Ok(idx);
    }
    if game.is_chance_node() {
        let (w0, w1) = (quantize_weights(game.weights(0)), quantize_weights(game.weights(1)));
        if w.is_flop {
            let line_id = if slugs.is_empty() { "root".to_string() } else { slugs.join("-") };
            let has_turns = reach >= w.opt.turn_line_min_reach;
            if has_turns {
                w.turn_lines.push((line_id.clone(), game.history().to_vec()));
            }
            w.nodes.push(Node::Chance { pot: pot16, stack: stack16, reach: reach16, line_id, has_turns, w0, w1 });
        } else {
            w.nodes.push(Node::TurnLeaf { pot: pot16, stack: stack16, reach: reach16, w0, w1 });
        }
        return Ok(idx);
    }

    let player = game.current_player();
    let actions = game.available_actions().to_vec();
    let strategy = game.strategy();
    let n = game.private_cards(player).len();
    let weights = game.weights(player).to_vec();
    let wt: f64 = weights.iter().map(|&x| x as f64).sum();
    let na = actions.len();

    let mut agg = vec![0.0f64; na];
    if wt > 0.0 {
        for (a, g) in agg.iter_mut().enumerate() {
            *g = (0..n).map(|h| strategy[a * n + h] as f64 * weights[h] as f64).sum::<f64>() / wt;
        }
    }
    let kept = kept_actions(&agg, &actions, w.opt);
    let remap: Vec<usize> = (0..na)
        .map(|a| kept.iter().position(|&k| k == a).unwrap_or_else(|| nearest_kept(a, &actions, &kept)))
        .collect();

    let nk = kept.len();
    let steps = w.opt.steps as f64;
    let mut q_all = Vec::with_capacity(n * nk);
    let mut merged_agg = vec![0.0f64; nk];
    let mut quant_agg = vec![0.0f64; nk];
    for h in 0..n {
        let mut m = vec![0.0f64; nk];
        for a in 0..na {
            m[remap[a]] += strategy[a * n + h] as f64;
        }
        let q = quantize_row(&m, w.opt.steps);
        let wh = weights[h] as f64;
        for k in 0..nk {
            merged_agg[k] += m[k] * wh;
            quant_agg[k] += q[k] as f64 / steps * wh;
        }
        q_all.extend_from_slice(&q);
    }
    if wt > 0.0 {
        for k in 0..nk {
            // rounding drift: the kept action's frequency (pruned actions merged in) before and after rounding
            let d = (merged_agg[k] - quant_agg[k]).abs() / wt * 100.0;
            w.max_drift = w.max_drift.max(d);
            if reach >= w.opt.drift_reach {
                w.max_drift_reached = w.max_drift_reached.max(d);
            }
            // pruning shift: what the merge of dropped actions (each under pruneBelow) added to the kept action
            w.max_prune_shift = w.max_prune_shift.max((merged_agg[k] / wt - agg[kept[k]]).abs() * 100.0);
        }
    }

    w.nodes.push(Node::Terminal { pot: 0, stack: 0, reach: 0 }); // slot, so the parent comes before its children
    let history = game.history().to_vec();
    let mut acts = Vec::with_capacity(nk);
    for (kpos, &a) in kept.iter().enumerate() {
        let act = actions[a];
        let (kind, amt) = kind_amount(act);
        let pot_pct = if amt > 0 && pot > 0 { ((amt as f64 / pot as f64) * 100.0).round() as u16 } else { 0 };
        let agg_bps = if wt > 0.0 { ((quant_agg[kpos] / wt) * 10000.0).round() as u16 } else { 0 };
        game.play(a);
        slugs.push(slug(act, pot));
        let child = walk(game, w, slugs)?;
        slugs.pop();
        game.apply_history(&history);
        acts.push(Act { kind, amount: u16_checked(amt.max(0) as i64, "amount")?, pot_pct, agg_bps, child });
    }
    w.nodes[idx as usize] = Node::Decision {
        player: player as u8, pot: pot16, stack: stack16, reach: reach16, actions: acts, strategies: q_all,
        weights: quantize_weights(&weights),
    };
    Ok(idx)
}

#[allow(clippy::too_many_arguments)]
fn serialize(version: u8, street: u8, board: &[Card], pot: u16, stack: u16, expl_bps: u16, is16: bool,
    oop: &[(Card, Card)], ip: &[(Card, Card)], iso: Option<(&[u8; 52], &[[u8; 4]; 52])>, nodes: &[Node]) -> Vec<u8> {
    let mut o = Vec::with_capacity(16_384);
    o.extend_from_slice(MAGIC);
    o.push(version);
    o.push(street);
    o.push(board.len() as u8);
    for i in 0..4 {
        o.push(*board.get(i).unwrap_or(&255));
    }
    o.extend_from_slice(&pot.to_le_bytes());
    o.extend_from_slice(&stack.to_le_bytes());
    o.extend_from_slice(&expl_bps.to_le_bytes());
    o.push(is16 as u8);
    for combos in [oop, ip] {
        o.extend_from_slice(&(combos.len() as u16).to_le_bytes());
        for &(a, b) in combos {
            o.extend_from_slice(&((a as u16) | ((b as u16) << 8)).to_le_bytes());
        }
    }
    if let Some((iso, perm)) = iso {
        o.extend_from_slice(iso);
        for p in perm {
            o.extend_from_slice(p);
        }
    }
    o.extend_from_slice(&(nodes.len() as u16).to_le_bytes());
    let head = |o: &mut Vec<u8>, t: u8, p: u8, pot: u16, stack: u16, reach: u16| {
        o.push(t);
        o.push(p);
        o.extend_from_slice(&pot.to_le_bytes());
        o.extend_from_slice(&stack.to_le_bytes());
        o.extend_from_slice(&reach.to_le_bytes());
    };
    for n in nodes {
        match n {
            Node::Decision { player, pot, stack, reach, actions, strategies, weights } => {
                head(&mut o, 0, *player, *pot, *stack, *reach);
                o.push(actions.len() as u8);
                for a in actions {
                    o.push(a.kind);
                    o.extend_from_slice(&a.amount.to_le_bytes());
                    o.extend_from_slice(&a.pot_pct.to_le_bytes());
                    o.extend_from_slice(&a.agg_bps.to_le_bytes());
                    o.extend_from_slice(&a.child.to_le_bytes());
                }
                o.extend_from_slice(strategies);
                o.extend_from_slice(weights);
            }
            Node::Chance { pot, stack, reach, line_id, has_turns, w0, w1 } => {
                head(&mut o, 1, 255, *pot, *stack, *reach);
                o.push(line_id.len() as u8);
                o.extend_from_slice(line_id.as_bytes());
                o.push(*has_turns as u8);
                o.extend_from_slice(w0);
                o.extend_from_slice(w1);
            }
            Node::TurnLeaf { pot, stack, reach, w0, w1 } => {
                head(&mut o, 2, 255, *pot, *stack, *reach);
                o.extend_from_slice(w0);
                o.extend_from_slice(w1);
            }
            Node::Terminal { pot, stack, reach } => head(&mut o, 3, 255, *pot, *stack, *reach),
        }
    }
    o
}

pub fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let b = [c[0], *c.get(1).unwrap_or(&0), *c.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        for (i, sh) in [18, 12, 6, 0].iter().enumerate() {
            s.push(if i <= c.len() { T[((n >> sh) & 63) as usize] as char } else { '=' });
        }
    }
    s
}

/// Exports the solved game. `expl_pct`: accuracy reached (% of the pot); `is16`: the game was stored compressed.
pub fn export(game: &mut PostFlopGame, expl_pct: f64, is16: bool, opt: &ExportOptions) -> Result<Value, String> {
    let version: u8 = if opt.steps == 20 { 1 } else { 2 };
    game.back_to_root();
    game.cache_normalized_weights();
    let cfg = game.tree_config().clone();
    let flop = game.card_config().flop;
    let oop = game.private_cards(0).to_vec();
    let ip = game.private_cards(1).to_vec();
    let root_weight: f64 = game.weights(0).iter().chain(game.weights(1).iter()).map(|&x| x as f64).sum();
    let (iso, perm, canonical) = turn_isomorphism(flop);
    let pot = u16_checked(cfg.starting_pot as i64, "starting pot")?;
    let stack = u16_checked(cfg.effective_stack as i64, "stack")?;
    let expl_bps = (expl_pct * 100.0).round().clamp(0.0, 65535.0) as u16;

    let mut fw = Walk { opt, nodes: Vec::new(), turn_lines: Vec::new(), root_weight, is_flop: true, max_drift: 0.0, max_drift_reached: 0.0, max_prune_shift: 0.0 };
    walk(game, &mut fw, &mut Vec::new())?;
    let flop_bytes = serialize(version, 0, &flop, pot, stack, expl_bps, is16, &oop, &ip, Some((&iso, &perm)), &fw.nodes);
    let (mut max_drift, mut max_drift_reached, mut max_prune) = (fw.max_drift, fw.max_drift_reached, fw.max_prune_shift);
    let flop_nodes = fw.nodes.len();

    let mut turns = Vec::new();
    for (line_id, hist) in &fw.turn_lines {
        game.apply_history(hist);
        let possible = game.possible_cards();
        for &card in &canonical {
            if possible & (1u64 << card) == 0 {
                continue;
            }
            game.apply_history(hist);
            game.play(card as usize);
            let tw: f64 = game.weights(0).iter().chain(game.weights(1).iter()).map(|&x| x as f64).sum();
            let mut w = Walk { opt, nodes: Vec::new(), turn_lines: Vec::new(), root_weight: tw, is_flop: false, max_drift: 0.0, max_drift_reached: 0.0, max_prune_shift: 0.0 };
            walk(game, &mut w, &mut Vec::new())?;
            max_drift = max_drift.max(w.max_drift);
            max_prune = max_prune.max(w.max_prune_shift);
            // turn chunks: reach is measured from the turn card, as the player sees the chunk after picking the card
            max_drift_reached = max_drift_reached.max(w.max_drift_reached);
            let board4 = [flop[0], flop[1], flop[2], card];
            let bytes = serialize(version, 1, &board4, pot, stack, expl_bps, is16, &oop, &ip, None, &w.nodes);
            turns.push(json!({ "line": line_id, "card": card, "nodes": w.nodes.len(), "data": base64(&bytes) }));
        }
    }
    game.back_to_root();
    Ok(json!({
        "version": version, "steps": opt.steps,
        "flop": base64(&flop_bytes), "flopNodes": flop_nodes,
        "turnLines": fw.turn_lines.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>(),
        "turns": turns,
        "maxDriftPct": (max_drift * 1000.0).round() / 1000.0,
        "maxDriftReachedPct": (max_drift_reached * 1000.0).round() / 1000.0,
        "maxPruneShiftPct": (max_prune * 1000.0).round() / 1000.0,
        "pruneBelow": opt.prune_below, "keepPassive": opt.keep_passive, "turnLineMinReach": opt.turn_line_min_reach, "driftReach": opt.drift_reach,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rows_sum_to_steps() {
        for steps in [20u32, 100] {
            for probs in [vec![0.333, 0.333, 0.334], vec![1.0], vec![0.005, 0.995], vec![0.25; 4], vec![0.0, 0.0, 1.0]] {
                let q = quantize_row(&probs, steps);
                assert_eq!(q.iter().map(|&x| x as u32).sum::<u32>(), steps);
                for (p, v) in probs.iter().zip(&q) {
                    assert!((p * steps as f64 - *v as f64).abs() < 1.0 + 1e-9);
                }
            }
        }
    }

    fn opts(keep_passive: bool) -> ExportOptions {
        ExportOptions { steps: 100, prune_below: 0.03, keep_passive, turn_line_min_reach: 0.01, drift_reach: 0.1 }
    }

    #[test]
    fn rare_call_is_dropped_unless_passive_actions_are_kept() {
        let actions = [Action::Fold, Action::Call, Action::Raise(600)];
        let agg = [0.40, 0.01, 0.59];
        assert_eq!(kept_actions(&agg, &actions, &opts(false)), vec![0, 2]);
        assert_eq!(kept_actions(&agg, &actions, &opts(true)), vec![0, 1, 2]);
    }

    #[test]
    fn rare_check_is_kept_and_rare_bets_still_drop() {
        let actions = [Action::Check, Action::Bet(200), Action::Bet(450), Action::AllIn(9000)];
        let agg = [0.0, 0.02, 0.97, 0.01];
        assert_eq!(kept_actions(&agg, &actions, &opts(true)), vec![0, 2]);
        assert_eq!(kept_actions(&agg, &actions, &opts(false)), vec![2]);
    }

    #[test]
    fn nothing_over_the_floor_keeps_the_most_played_action() {
        let actions = [Action::Bet(200), Action::AllIn(9000)];
        assert_eq!(kept_actions(&[0.02, 0.01], &actions, &opts(true)), vec![0]);
    }

    #[test]
    fn keep_passive_defaults_off_so_old_specs_export_the_same() {
        let o = ExportOptions::from_json(&json!({ "steps": 100 })).unwrap();
        assert!(!o.keep_passive);
        assert!(ExportOptions::from_json(&json!({ "keepPassive": true })).unwrap().keep_passive);
    }

    #[test]
    fn base64_matches_known_values() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn isomorphism_on_rainbow_flop_keeps_every_card() {
        // Ks 8d 3c: suits c, d, s each hold one card, h holds none: every card is its own class
        let flop = [11 * 4 + 3, 6 * 4 + 1, 4];
        let (iso, _, canon) = turn_isomorphism(flop);
        assert_eq!(canon.len(), 49);
        assert_eq!(iso[flop[0] as usize], 255);
    }
}
