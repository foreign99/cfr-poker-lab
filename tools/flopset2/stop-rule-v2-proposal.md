# Stop rule v2: proposal

Written 13 Dec 2026, before r10 was dispatched. Every constant below comes from r06 to r09, and none will be re-estimated on the round being judged. The current rule (PLAN.md section 4, `scripts/stop-rule.js`) stays the rule of record until an independent review accepts v2. Until then v2 is computed on the same rows and printed next to the current verdict; it never changes the exit code, the overshoot flag or the alpha. Code: `scripts/stop-v2.js` (rule), `scripts/stop-v2-sim.js` (rates), `scripts/stop-rule.js` (reports both). Each number is marked MEASURED or INFERENCE.

## Why the current rule cannot pass

- A1 asks for all 70 group-seats within 1 SE. Even if the jackknife SE were the whole noise, pure noise passes that with probability 0.68^70, about 2e-12 (arithmetic).
- The SE leaves out the between-round spread. The paired-flop jackknife puts that spread at a group-seat tau of 0.0197, 0.0293 and 0.0266 for T07-T06, T08-T07 and T09-T08 (MEASURED, rms 0.0255). That is the same size as the flop SE it is added to (median 0.020 to 0.022, MEASURED).
- The 70 group-seats are not 70 independent values. Within each group the two seats' z values move against each other: the correlation over the 35 groups is −0.96, −0.97, −0.93 and −0.96 at r06 to r09 (MEASURED). INFERENCE: the cause is the payoff. The two seats split one pot, so a higher R for one seat means a lower R for the other. The positive-count test (27 to 43) is therefore close to automatic: observed 34 to 38. The max |z| and count limits also assume twice as many independent tests as there are.
- B, the look-ahead, allows a 2-point gap. Across r06 to r09 the measured share itself moves far more than that from round to round (MEASURED, between-round SD of M_k): 11.4 points at UTG vs BB facing a three-bet call, 9.0 at UTG vs CO, against 1.9 and 1.9 for the damped share. Under noise, a gap is about 0.84 times that SD at alpha 0.2 (INFERENCE, from the damp formula).

## v2 definition

Unit: the group (n = 35). For each group, u = (z'_first − z'_second) / 2. The first and second seats follow the group's name. z' = d / sqrt(se² + tau²), d = avg R of T_k minus avg R of D_{k-1} (as now), se = the round's flop jackknife (as now), and tau = 0.0255 is fixed.

| Check | Passes when | Limit at n = 35 | Basis |
| --- | --- | --- | --- |
| V1 share within 1 | at least MIN groups have \|u\| ≤ 1 | 17 | binomial(35, 0.6827), lower 1% point |
| V2 max | max \|u\| ≤ ZMAX | 3.182 | Sidak, 5% familywise over 35, two-sided |
| V3 lag direction | groups whose u keeps the sign of u_{k-1} ≤ SAME_MAX, and positive u in POS range | 22; 12 to 23 | same formulas as the current A2, at n = 35 |
| V4 period-2 swing | corr over groups of w_k and w_{k-1} ≥ R_CRIT | −0.714 | Fisher, lower 2.5% from −0.5 |

w_k = ((T_k − T_{k-1}) / s' for the first seat − the same for the second seat) / 2, with s' = sqrt(se² + tau²) for round k. The flop bias that every round shares cancels in w. Independent noise around a fixed point gives a correlation of −0.5; a period-2 swing pushes it lower, and a drift pushes it higher. V3 already catches drift, so V4 is one-sided.

A round passes v2 when there is no alarm (bookkeeping as now) and V1 to V4 all pass.

B2, advisory and not part of the verdict: the look-ahead gap in noise units. For every action, |gap| ≤ max(2.0, Z_B · f(alpha) · sigma), with sigma = C · sqrt(p(100 − p)), p the damped share, C = 0.0374 for facing-open and 0.0905 for facing-3bet (pooled between-round SD of M_k over r06 to r09, MEASURED), Z_B = 3.137 (Sidak over 30 charts) and f(alpha) = (1 − alpha) · sqrt(1 + alpha / (2 − alpha)) (0.843 at alpha 0.2). RFI: |gap| ≤ max(0.5, Z_B · f · sigma_seat), with sigma_seat = 0.23 / 0.23 / 1.42 / 1.09 / 1.69 for UTG / HJ / CO / BTN / SB (MEASURED SD over r06 to r09, 3 degrees of freedom each). B2 is left out of the verdict because its own noise scale is not measured well enough: simulated under noise it passes 86% of rounds if the chart-type sigma is exact, but 6% if the true sigma varies across actions as much as the r06 to r09 own-to-model ratios do (sd of the log ratio 0.70, part of which is estimation noise). Measuring a per-action sigma directly (repeat rounds or a second flop set) is the open item for B.

Across rounds: v2 has converged at round k when rounds k−1 and k both pass v2, neither is a jump round, both use the same alpha, and the constants were fixed before round k−1 was measured. r10 is the first round v2 has not seen, so the earliest v2 convergence is r11.

## Rates (simulation, `avg-test/stop-v2-sim.txt`, 3,000 reps each)

Noise model (INFERENCE): each round's T has an independent error per group-seat with variance tau² + (0.8 se)² / 2. That is the between-round term plus the part of the flop error that does not cancel between rounds (SE_diff / se, median 0.80 at T09 vs T08, MEASURED). The two seats of a group are correlated −0.95, and D follows the damp step. se per group-seat is taken from r09.

| Case | One round passes | Two rounds in a row pass |
| --- | --- | --- |
| Pure noise, alpha 0.2 (false-fail = 1 minus this) | 88.0% | 77.8% |
| Pure noise, alpha 0.35 | 87.8% | 77.2% |
| D trails a drifting target by 1 noise SD, alpha 0.2 (false pass) | 15.7% | 3.3% |
| Same at alpha 0.35 | 20.0% | 5.2% |
| Period-2 swing of 0.68 noise SD (the size that gives −0.74, the r08 and r09 average), alpha 0.2 (false pass) | 32.3% | 11.3% |

So under pure noise v2 fails one round in eight (12%) and needs a third round about one time in five (22%); the current rule fails every time. A lag of half a noise SD passes two rounds in a row 63.9% of the time (separate run), so v2 cannot see a lag that small. V1 never failed under this noise model because the noise there has a z' SD under 1. As a test of convergence it adds almost nothing; it mainly guards against an SE that is badly too small.

## What v2 says about r06 to r09 (in sample: tau and C came from these rounds, so this is not a test)

| Round | within 1 (≥ 17) | max \|u\| (≤ 3.18) | same sign (≤ 22) | positive (12-23) | swing r | v2 | B2 (advisory) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| r06 | 23 | 3.21 fail | 23 fail | 16 | −0.375 | fail | 8 actions, 3 RFI over |
| r07 | 23 | 2.71 | 25 fail | 16 | −0.504 | fail | 3 actions, 2 RFI |
| r08 | 25 | 3.26 fail | 22 | 17 | −0.752 fail | fail | 4 actions, 1 RFI |
| r09 | 27 | 2.75 | 23 fail | 17 | −0.668 | fail | 3 actions, 1 RFI |

(MEASURED from `rounds/stop-r06.json` to `stop-r09.json`, `avg-test/stop-v2-retro.txt`.) The failures are no longer about scale. They come from direction: in 3 of 4 rounds more groups kept their sign than noise allows (expected about 16 of 35 under noise), so the tables trail the measurement in a consistent direction. The B2 overs repeat the same signal: SB vs CO facing-open call gap +3.23, +4.26, +4.48 at r07 to r09, and UTG RFI gap −1.64, −1.23, −0.62, −0.89 at r06 to r09, the same sign every round. INFERENCE: at alpha 0.2 to 0.35 the table is still moving towards a fixed point in some groups, and that is a real reason to continue, not noise.

## Limits of this proposal

- tau, C and sigma_seat were estimated from rounds that include real movement as well as noise, so they are upper bounds on noise. That makes v2 more lenient (more likely to pass) than an exact noise scale would.
- The noise model (independent rounds, normal errors, one seat correlation) is an INFERENCE. The rates above hold only under it.
- v2 judges the R table. It does not judge chart totals directly; with B2 advisory, the chart-level check is the edge check, the reference check and the owner look.
