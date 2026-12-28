/**
 * Per-week weights for the solver and the planner.
 *
 * Week i normally counts decay^i. A gameweek the user has excluded counts 0, so the
 * best move is found without it. If the weeks at the start are excluded, the first
 * week that is left counts 1 and the decay runs from there (an excluded week at
 * the start isn't "used up"). An excluded week in the middle doesn't move the decay.
 * Excluding every week is not allowed: the last unexcluded week is kept.
 */
export function horizonWeights(gws: number[], decay: number, excluded: readonly number[]): number[] {
	const out = new Set(excluded.filter((g) => gws.includes(g)));
	if (out.size >= gws.length) out.delete(gws[gws.length - 1]);
	const first = gws.findIndex((g) => !out.has(g));
	return gws.map((g, i) => (out.has(g) ? 0 : Math.pow(decay, i - first)));
}

/** The excluded gameweeks that fall inside this horizon (what the weights actually use). */
export function effectiveExcluded(gws: number[], excluded: readonly number[]): number[] {
	const out = excluded.filter((g) => gws.includes(g));
	return out.length >= gws.length ? out.slice(0, -1) : out;
}
