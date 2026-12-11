/**
 * Player rules for the solvers: players you won't sell, players you won't buy.
 *
 *   keep  "Don't sell": he can't be sold in the weeks the rule covers. By
 *         default a Free Hit squad may still leave him out (it's one week and
 *         he's back after); untick that and he must be in it too.
 *   avoid "Don't buy": he can't be bought in the weeks the rule covers, and
 *         by default not picked for a Free Hit squad either.
 *
 * when: 'always' (every week), 'before' (weeks before GW gw), 'after' (weeks
 * after GW gw). Saved in the browser per manager.
 */
export type RuleKind = 'keep' | 'avoid';
export type RuleWhen = 'always' | 'before' | 'after';
export interface PlayerRule {
	id: number;
	kind: RuleKind;
	when: RuleWhen;
	gw: number;
	/** keep: a Free Hit may leave him out. avoid: a Free Hit may still pick him. */
	freeHitExempt: boolean;
}

export const defaultFreeHitExempt = (kind: RuleKind) => kind === 'keep';

/** Does the rule apply in gameweek g? */
export function ruleCovers(r: PlayerRule, g: number): boolean {
	return r.when === 'always' || (r.when === 'before' ? g < r.gw : g > r.gw);
}

/** Week indices (into gws) the rule covers. */
export const ruleWeeks = (r: PlayerRule, gws: number[]) => gws.map((g, t) => (ruleCovers(r, g) ? t : -1)).filter((t) => t >= 0);

/** The rules in the form the across-weeks model takes. */
export function multiRules(rules: PlayerRule[], gws: number[]) {
	const keep = rules.filter((r) => r.kind === 'keep').map((r) => ({ id: r.id, weeks: ruleWeeks(r, gws), inFreeHit: !r.freeHitExempt }));
	const avoid = rules.filter((r) => r.kind === 'avoid').map((r) => ({ id: r.id, weeks: ruleWeeks(r, gws), inFreeHit: !r.freeHitExempt }));
	return { keep: keep.filter((k) => k.weeks.length), avoid: avoid.filter((a) => a.weeks.length) };
}

/** Players the This week solver can't sell / buy (rules covering gameweek g). */
export function weekRules(rules: PlayerRule[], g: number) {
	return {
		keepIds: rules.filter((r) => r.kind === 'keep' && ruleCovers(r, g)).map((r) => r.id),
		avoidIds: rules.filter((r) => r.kind === 'avoid' && ruleCovers(r, g)).map((r) => r.id)
	};
}

export function describeRule(r: PlayerRule): string {
	const when = r.when === 'always' ? '' : r.when === 'before' ? ` before GW${r.gw}` : ` after GW${r.gw}`;
	const fh = r.kind === 'keep' ? (r.freeHitExempt ? '' : ', even in a Free Hit') : (r.freeHitExempt ? ', Free Hit allowed' : '');
	return `${r.kind === 'keep' ? 'Don’t sell' : 'Don’t buy'}${when}${fh}`;
}

const storageKey = (manager: string) => `fpl-player-rules:${manager}`;
export function loadRules(manager: string): PlayerRule[] {
	if (!manager || typeof localStorage === 'undefined') return [];
	try { return JSON.parse(localStorage.getItem(storageKey(manager)) ?? '[]'); } catch { return []; }
}
export function saveRules(manager: string, rules: PlayerRule[]) {
	if (!manager || typeof localStorage === 'undefined') return;
	localStorage.setItem(storageKey(manager), JSON.stringify(rules));
}
