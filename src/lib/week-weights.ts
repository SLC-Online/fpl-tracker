/**
 * Per-week weights for the solver and the planner.
 *
 * Normally week i counts decay^i. Two separate choices change that, both off by default:
 *  - ignored weeks count 0, so the best move is found without them. Ignoring a week does not
 *    change the decay of the others.
 *  - weeks that hold the decay don't make it step down: such a week is valued the same as the
 *    week before, and the decay carries on after it from the step that week would have had.
 *    (Hold GW22 in a run from GW18: GW21 = d^3, GW22 = d^3, GW23 = d^4.) A held first week
 *    and the week after it both count 1.
 * Ignoring every week is not allowed: the last one stays.
 */
export function effectiveExcluded(gws: number[], excluded: readonly number[]): number[] {
	const out = excluded.filter((g) => gws.includes(g));
	return out.length >= gws.length ? out.slice(0, -1) : out;
}

export function horizonWeights(gws: number[], decay: number, excluded: readonly number[], held: readonly number[] = []): number[] {
	const out = new Set(effectiveExcluded(gws, excluded));
	let skipped = 0;
	return gws.map((g, i) => {
		if (held.includes(g)) skipped++;
		return out.has(g) ? 0 : Math.pow(decay, Math.max(0, i - skipped));
	});
}
