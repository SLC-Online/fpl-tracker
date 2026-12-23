# Wildcard timing adjustment

Used by Across weeks (`src/lib/components/MultiSolver.svelte`), defined in
`src/lib/solver/wildcard-timing.ts`, fitted by `fit_wildcard_curve.py`.
Last fitted 11 Dec 2025.

## The problem

Across weeks scores every plan over the same window (normally 8 weeks). A
wildcard played now has all 8 weeks in the window to pay back. One played in
week 5 of the window has 4. So the raw scores always lean towards the earliest
wildcard week, whatever the fixtures and the squad say. This is a property of
scoring inside a fixed window. It is not about surprises, hindsight, or how
strong the squad is.

## What the adjustment does

For a plan with a wildcard k weeks into the window (k = 0 is now):

    adjusted net = net of the same plan without the wildcard
                 + (raw net − net of the same plan without the wildcard) / factor(k, decay)

factor(k) is the share of a wildcard's gain that an equally good wildcard
shows inside the window when played k weeks in. factor(0) = 1, so a
wildcard now is never adjusted. Plans are ranked on the adjusted figure; the
solver's raw figure is still shown, small, underneath.

It needs the same plan without the wildcard in the same run (true when the
Wildcard is set to "Solver picks the week"), an 8-week window, a decay of 0.7
to 1, and exactly one wildcard in the plan. Otherwise the raw figure stands
and a note says so.

## How the curve was measured

`near_optimal.mjs`, run at each decay (1, 0.95, 0.9, 0.85, 0.8, 0.75, 0.7):

1. Start from the optimal GW1 squad for 2025/26 (TA projections as published
   before each deadline).
2. For each start week u = GW2..GW10: carry the squad forward (it has
   wildcarded into the best squad the week before, so it is near-optimal),
   then solve the 8-week plan from u with no chips, and with a wildcard at each
   delay k = 0..7. All 9 × 9 solves proven optimal.
3. gain(k) = wildcard-at-k plan minus no-chip plan, time-weighted.
4. Curve at delay k = mean over starts of gain(k) / mean of gain(0).
5. Noise: bootstrap over the 9 start weeks (2000 resamples), 1 s.e.

Results: `fpl_project/bench/backtest_runs/near_optimal_weekly_d{decay}.jsonl`
(fields: `u` start GW, `gains{k}`, `proven`, `base[8]` weekly no-chip points,
`wc{k: [8]}` weekly wildcard points).

Measured curve (% of the gain from a wildcard now), ± 1 s.e.:

| decay | +1 | +2 | +3 | +4 | +5 | +6 | +7 |
|---|---|---|---|---|---|---|---|
| 1.0  | 89 ±12 | 86 ±12 | 71 ±10 | 59 ±11 | 62 ±13 | 56 ±13 | 67 ±9 |
| 0.95 | 84 ±13 | 81 ±11 | 67 ±9 | 53 ±9 | 54 ±11 | 47 ±10 | 54 ±7 |
| 0.9  | 78 ±13 | 68 ±13 | 51 ±9 | 37 ±9 | 33 ±8 | 32 ±8 | 33 ±5 |
| 0.85 | 73 ±12 | 61 ±10 | 44 ±8 | 29 ±6 | 25 ±5 | 23 ±5 | 23 ±3 |
| 0.8  | 68 ±12 | 56 ±8 | 37 ±5 | 24 ±4 | 19 ±4 | 14 ±3 | 14 ±2 |
| 0.75 | 57 ±11 | 51 ±10 | 30 ±7 | 18 ±4 | 13 ±3 | 10 ±2 | 9 ±2 |
| 0.7  | 61 ±11 | 49 ±9 | 26 ±5 | 16 ±3 | 11 ±3 | 7 ±1 | 6 ±1 |

Why it levels off instead of falling to zero: the lead a wildcard squad has
over the no-chip plan is mostly a spike in the wildcard week itself, with a
small lead in the weeks before (the plan stops spending on the old squad) and
a small tail after (the no-chip plan catches up). The spike is inside the
window however late the wildcard is, so a floor remains. The simple formula
(dᵏ − d⁸)/(1 − d⁸), which assumes an even lead every remaining week, is right
up to about +4 and wrong beyond.

## The formula

    factor(k) = F + (1 − F) · (1 − tanh(k / W))
              = F + 2(1 − F) / (1 + e^(2k/W))
    F = 1 / (1 + e^−(a + b(1 − d)))     floor
    W = e^(c + e(1 − d))                width of the drop, in weeks

    a = 0.468, b = −12.4811, c = 1.2466, e = −0.492

Shape: falls in a straight line at first (no flat start: the first week of
delay costs at least as much as later ones), bends smoothly onto the floor;
the gap to the floor shrinks by e² every W weeks. F runs from 62% (d = 1) to
4% (d = 0.7); W from 3.5 to 3.0 weeks.

Fitted: noise-weighted least squares (each point weighted by 1/s.e., s.e.
floored at 2 points) to all seven decays at once.

| decay | +1 | +2 | +3 | +4 | +5 | +6 | +7 |
|---|---|---|---|---|---|---|---|
| 1.0  | 89 | 80 | 73 | 69 | 66 | 64 | 63 |
| 0.95 | 85 | 71 | 62 | 55 | 51 | 49 | 48 |
| 0.9  | 80 | 63 | 51 | 43 | 38 | 35 | 33 |
| 0.85 | 76 | 56 | 41 | 32 | 27 | 24 | 22 |
| 0.8  | 73 | 50 | 35 | 25 | 19 | 15 | 14 |
| 0.75 | 71 | 47 | 30 | 19 | 14 | 10 | 9 |
| 0.7  | 69 | 44 | 27 | 16 | 10 | 7 | 5 |

Fit: average miss 3.05 points; 3.23 predicting a decay left out of the fit;
2.27 at +4..+7. Bias by week (formula − backtest, averaged over decays):
+4.6, −5.8, −1.0, +3.1, +0.8, +2.1, −1.8. All misses are well inside the
backtest's own noise.

## Models tried and rejected

| model | params | avg miss | left-out decay | why rejected |
|---|---|---|---|---|
| (dᵏ − d⁸)/(1 − d⁸) | 0 | – | – | falls to zero; wrong beyond +4 |
| lead structure (run-in, spike, tail, catch-up 0.86ᵏ) | 8 | 3.3 | 4.1 (7.7 with noise weights) | not flat enough at +5..+7, esp. 0.9 |
| same + floor / decay-dependent catch-up / late bump | 9–11 | 3.1–3.3 | 7.5–8.2 | no better on left-out decays |
| exponential to a floor, F + (1−F)e^(−k/τ) | 4 | 3.30 | 3.55 | still sloping at +5..+7 |
| Weibull, F + (1−F)e^(−(k/τ)^s) | 6 | 3.22 | 3.43 | flat start (s > 1), which isn't physical |
| log-logistic | 6 | 3.94 | 4.44 | worse |
| power curve clipped to the floor at week K | 6 | 2.74 | 3.22 | forced stop: a corner where it hits the floor |
| e^(−ak − bk²) to a floor | 6 | 2.95 | 3.33 | flat start at high decays |
| same, with no flat start | 6 | 3.03 | 3.27 | no better than tanh, more parameters |
| tanh with a power | 6 | 2.95 | 3.39 | sudden drop at decay 1 |
| two exponentials | 6 | 3.30 | 3.67 | collapses to one exponential |
| **tanh to a floor** | **4** | **3.05** | **3.23** | **chosen** |

Also rejected earlier, on principle: curves from random managers' squads,
corrections that depend on squad strength or on the size of the gain now. A
weak squad wants a wildcard sooner for real reasons; the adjustment should
only remove the window effect, measured from near-optimal squads.

## Known limits

- One season (2025/26), 9 start weeks. The seven decays reuse the same
  starts, so a pattern repeated across decays (+1 low, +2 high) is not seven
  independent confirmations. Refit when another season's projections exist.
- Fitted for 8-week windows only. Other windows are not adjusted.
- Only the wildcard. Free Hit, Bench Boost and Triple Captain last one week,
  so they have no payback outside the window to make up for.
- Plans with two wildcards (a window across GW19/20) are not adjusted.

## Refitting

    /usr/bin/python3 scripts/backtest/fit_wildcard_curve.py \
        ~/Projects/fpl-sorted/code/fpl_project/bench/backtest_runs ~/Desktop/wildcard_curve.png

Copy the printed a, b, c, e into `PARAMS` in `wildcard-timing.ts`, update the
tables here, and check the chart. To change the curve's shape, change
`curve()` in the script and `wildcardFactor()` in the module together.
