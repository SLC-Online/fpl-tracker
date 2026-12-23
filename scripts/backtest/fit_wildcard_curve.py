"""
Fits the wildcard timing curve used by Across weeks (src/lib/solver/wildcard-timing.ts).

Background, method, results and caveats: scripts/backtest/WILDCARD_TIMING.md.

Input: the near-optimal backtest results, one file per decay,
    near_optimal_weekly_d{decay}.jsonl   (written by near_optimal.mjs)
each line one start week: {"u": start GW, "gains": {"0": .., .., "7": ..}, ...},
gains[k] = time-weighted gain over no chips of a wildcard k weeks from the start.

Run (needs numpy, scipy; matplotlib for the chart):
    /usr/bin/python3 scripts/backtest/fit_wildcard_curve.py \
        ~/Projects/fpl-sorted/code/fpl_project/bench/backtest_runs [chart.png]

Prints the four parameters to copy into wildcard-timing.ts, the fit quality,
the leave-one-decay-out check and the factor table.
"""
import json, sys, os
import numpy as np
from scipy.optimize import least_squares

DIR = os.path.expanduser(sys.argv[1] if len(sys.argv) > 1 else "~/Projects/fpl-sorted/code/fpl_project/bench/backtest_runs")
CHART = sys.argv[2] if len(sys.argv) > 2 else None
DECAYS = [1, 0.95, 0.9, 0.85, 0.8, 0.75, 0.7]
K = np.arange(1, 8)

# Backtest curve per decay: mean gain at delay k / mean gain now, for k = 1..7,
# and its noise (1 s.e.) by bootstrapping the start weeks.
Y, SE = [], []
rng = np.random.default_rng(1)
for d in DECAYS:
    rows = [json.loads(l) for l in open(os.path.join(DIR, f"near_optimal_weekly_d{d}.jsonl"))]
    g = np.array([[r["gains"][str(k)] for k in range(8)] for r in rows])
    m = g.mean(0)
    Y.append(m[1:] / m[0])
    boot = [(lambda s: s[1:] / s[0])(g[rng.integers(0, len(g), len(g))].mean(0)) for _ in range(2000)]
    SE.append(np.maximum(np.std(boot, 0), 0.02))  # floor the weights so no point dominates
Y, SE = np.array(Y), np.array(SE)

sig = lambda z: 1 / (1 + np.exp(-z))

def curve(p, d, k=K):
    """factor = F + (1 - F)(1 - tanh(k / W)); F = sigmoid(a + b(1 - d)); W = exp(c + e(1 - d))"""
    x = 1 - d
    F = sig(p[0] + p[1] * x)
    W = np.exp(p[2] + p[3] * x)
    return F + (1 - F) * (1 - np.tanh(k / W))

def fit(idx):
    res = lambda p: np.concatenate([(curve(p, DECAYS[i]) - Y[i]) / SE[i] for i in idx])
    best = None
    r0 = np.random.default_rng(3)
    for _ in range(60):
        p0 = [0.5, -10] + list(r0.normal(0, 1.2, 2))
        try:
            r = least_squares(res, p0)
        except Exception:
            continue
        if best is None or r.cost < best.cost:
            best = r
    return best.x

p = fit(range(len(DECAYS)))
C = np.array([curve(p, d) for d in DECAYS])
loo = np.mean([np.abs(curve(fit([i for i in range(len(DECAYS)) if i != j]), DECAYS[j]) - Y[j]).mean() * 100 for j in range(len(DECAYS))])
print("params a, b, c, e =", ", ".join(f"{v:.4f}" for v in p))
print(f"average miss {np.abs(C - Y).mean() * 100:.2f} pp; left-out decay miss {loo:.2f} pp; "
      f"miss +4..+7 {np.abs(C - Y)[:, 3:].mean() * 100:.2f} pp")
print("bias by week (formula - backtest, pp):", " ".join(f"{b:+.1f}" for b in ((C - Y) * 100).mean(0)))
print("\ndecay  floor  W     backtest/formula (% of now), +1..+7")
for i, d in enumerate(DECAYS):
    x = 1 - d
    print(f"{d:<5} {100 * sig(p[0] + p[1] * x):5.1f}  {np.exp(p[2] + p[3] * x):.2f}  "
          + " ".join(f"{100 * Y[i, j]:3.0f}/{100 * C[i, j]:3.0f}" for j in range(7)))

if CHART:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    fig, axs = plt.subplots(2, 4, figsize=(16, 8), sharex=True, sharey=True)
    kk = np.linspace(0, 9, 181)
    for i, d in enumerate(DECAYS):
        ax = axs.flat[i]
        x = 1 - d
        F = sig(p[0] + p[1] * x)
        ax.plot(kk, 100 * curve(p, d, kk), color="tab:orange", lw=2, label="formula")
        ax.errorbar(range(8), [100] + list(Y[i] * 100), yerr=[0] + list(SE[i] * 100), fmt="o", color="tab:blue", capsize=3, label="backtest (±1 s.e.)")
        ax.axhline(100 * F, ls=":", color="grey")
        ax.set_title(f"decay {d}   floor {100 * F:.0f}%")
        ax.grid(alpha=0.3)
    axs.flat[7].axis("off")
    axs.flat[0].legend(fontsize=8)
    for ax in axs[1]:
        ax.set_xlabel("weeks of delay")
    for ax in axs[:, 0]:
        ax.set_ylabel("% of the gain from a wildcard now")
    plt.tight_layout()
    plt.savefig(CHART, dpi=110)
    print("chart:", CHART)
