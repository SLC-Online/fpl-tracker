/**
 * Wildcard timing adjustment for Across weeks.
 *
 * The problem: Across weeks scores every plan over the same 8-week window. A
 * wildcard played now has 8 weeks inside the window to pay back; one played
 * 4 weeks later has 4. So the raw scores favour the earliest wildcard week
 * whether or not it is actually the best week to play it.
 *
 * The fix: divide a wildcard's gain over the same plan without it by how much
 * of its gain an equally good wildcard at that delay would show in the window:
 *
 *     adjusted gain = raw gain / factor(k, decay)
 *
 * k is the number of weeks after the window's first week (0 = now). factor(0)
 * is exactly 1, so a wildcard now is never adjusted.
 *
 * The curve (fitted, see below):
 *
 *     factor(k) = F + (1 − F) · (1 − tanh(k / W))
 *     F = 1 / (1 + e^−(a + b(1 − decay)))      the floor it levels off to
 *     W = e^(c + e·(1 − decay))                 how many weeks the drop takes
 *
 * It falls in a straight line at first, then bends smoothly onto the floor.
 * The floor exists because a wildcard's biggest effect is in the week it's
 * played, which is inside the window however late it is.
 *
 * Where the numbers come from: a backtest on this season (2025/26). Start
 * with the optimal GW1 squad and carry it forward; at each start week GW2–10,
 * solve the 8-week plan with no chips and with a wildcard at each delay k,
 * all proven optimal, at each decay. factor(k) is the mean gain at delay k
 * over the mean gain now. Fitted by noise-weighted least squares to all seven
 * decays at once.
 *
 * Fit: average miss 3.1 percentage points; 3.2 predicting a decay left out
 * of the fit. Known weak spots, both within the backtest's noise: +1 runs
 * about 5 points high and +2 about 6 low; at decays 0.9–1, +4 and +5 run
 * about 5 points high.
 *
 * Limits: fitted for 8-week windows and decays 0.7–1 only, so it is applied
 * only to those (other windows show raw figures). One season, 9 start weeks:
 * refit when another season's projections are available.
 *
 * To refit or change: scripts/backtest/WILDCARD_TIMING.md (method, results,
 * rejected models) and scripts/backtest/fit_wildcard_curve.py (prints new
 * values for PARAMS).
 */

/** a, b, c, e from scripts/backtest/fit_wildcard_curve.py (11 Dec 2025) */
const PARAMS = { a: 0.468, b: -12.4811, c: 1.2466, e: -0.492 } as const;

/** The window length the curve was fitted for */
export const WILDCARD_TIMING_WEEKS = 8;

/** True when the adjustment applies: an 8-week window and a decay of 0.7 to 1 */
export function wildcardTimingApplies(weeks: number, decay: number): boolean {
	return weeks === WILDCARD_TIMING_WEEKS && decay >= 0.7 - 1e-9 && decay <= 1 + 1e-9;
}

/** Share of a wildcard's gain that shows in the window when it's played k weeks in */
export function wildcardFactor(k: number, decay: number): number {
	if (k <= 0) return 1;
	const x = 1 - decay;
	const floor = 1 / (1 + Math.exp(-(PARAMS.a + PARAMS.b * x)));
	const width = Math.exp(PARAMS.c + PARAMS.e * x);
	return floor + (1 - floor) * (1 - Math.tanh(k / width));
}
