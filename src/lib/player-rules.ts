/**
 * Player rules for the solvers. Each rule is a verb, a player and the
 * gameweeks it covers:
 *
 *   (shown as Include / Leave out / Don't sell / Don't buy)
 *   Keep   he's never sold. If you own him he stays; if the plan buys him,
 *          he stays bought. (It doesn't make the plan buy him.)
 *   Sell   he's out of the squad: an owned player goes, and he can't come in.
 *   Buy    he's in the squad: bought if you don't own him, held if you do.
 *   Avoid  he's never bought. If you own him the plan may keep or sell him,
 *          but can't buy him back.
 *
 * All four apply to any player; the sentence each one reads back says what
 * it does for that player. A Free Hit squad follows the rule only when
 * freeHit is set (default: on for Sell and Avoid, off for Keep and Buy).
 * Rules are saved in the browser per manager.
 */
import type { ModelRule, RuleVerb } from '$lib/solver/multi-week';

export type { RuleVerb };
export interface PlayerRule {
	id: number;
	verb: RuleVerb;
	/** First and last gameweek covered; null = open-ended. */
	from: number | null;
	to: number | null;
	freeHit: boolean;
}

export const VERBS: { verb: RuleVerb; label: string }[] = [
	{ verb: 'buy', label: 'Include' },
	{ verb: 'sell', label: 'Leave out' },
	{ verb: 'keep', label: "Don't sell" },
	{ verb: 'avoid', label: "Don't buy" }
];

export const defaultFreeHit = (verb: RuleVerb) => verb === 'sell' || verb === 'avoid';

export const ruleCovers = (r: PlayerRule, g: number) => (r.from === null || g >= r.from) && (r.to === null || g <= r.to);
export const ruleWeeks = (r: PlayerRule, gws: number[]) => gws.map((g, t) => (ruleCovers(r, g) ? t : -1)).filter((t) => t >= 0);

/** "in GW17", "in GW17–19", "from GW17 on"; "" if it covers every week. */
export function spanText(r: Pick<PlayerRule, 'from' | 'to'>): string {
	if (r.from === null && r.to === null) return '';
	const from = r.from === null ? null : `GW${r.from}`;
	if (r.to === null) return from ? `from ${from} on` : '';
	if (r.from === null) return `until GW${r.to}`;
	return r.from === r.to ? `in GW${r.from}` : `in GW${r.from}–${r.to}`;
}

/** What the rule does, in a sentence, for this player. */
export function explain(r: Pick<PlayerRule, 'verb' | 'from' | 'to' | 'freeHit'>, name: string, owned: boolean): string {
	const span = spanText(r) || 'in every week';
	const after = r.to === null ? '' : ' After that the solver is free to choose.';
	const sentence = {
		buy: `${name} is in the squad ${span}${owned ? '' : ', bought if needed'}.${after}`,
		sell: `${name} is out of the squad ${span}${owned ? ', sold if needed' : ''}.${after}`,
		keep: owned ? `${name} isn't sold ${span}.` : `If ${name} is bought, he isn't sold ${span}.`,
		avoid: owned ? `${name} isn't bought ${span}, so if he's sold he can't come back in that time.` : `${name} isn't bought ${span}.`
	}[r.verb];
	const fh = r.verb === 'keep' || r.verb === 'buy'
		? (r.freeHit ? ' A Free Hit squad includes him too.' : '')
		: (r.freeHit ? '' : ' A Free Hit squad can still pick him.');
	return sentence + fh;
}

/** Short form for the rules list: "Keep · from GW17". */
export const shortText = (r: PlayerRule) => [VERBS.find((v) => v.verb === r.verb)!.label, spanText(r)].filter(Boolean).join(' · ');

/** The rules in the form the across-weeks model takes. */
export function modelRules(rules: PlayerRule[], gws: number[]): ModelRule[] {
	return rules.map((r) => ({ id: r.id, verb: r.verb, weeks: ruleWeeks(r, gws), freeHit: r.freeHit })).filter((r) => r.weeks.length);
}

/** The rules covering gameweek g, for the This week solver. */
export function weekRules(rules: PlayerRule[], g: number) {
	const ids = (v: RuleVerb) => rules.filter((r) => r.verb === v && ruleCovers(r, g)).map((r) => r.id);
	return { keepIds: ids('keep'), avoidIds: ids('avoid'), sellIds: ids('sell'), buyIds: ids('buy') };
}

// Saved rules. The first version stored { kind: 'keep'|'avoid', when, gw, freeHitExempt }.
const storageKey = (manager: string) => `fpl-player-rules:${manager}`;
function upgrade(x: any): PlayerRule | null {
	if (x && typeof x.verb === 'string') return x as PlayerRule;
	if (!x || (x.kind !== 'keep' && x.kind !== 'avoid')) return null;
	const from = x.when === 'after' ? x.gw + 1 : null, to = x.when === 'before' ? x.gw - 1 : null;
	return { id: x.id, verb: x.kind, from, to, freeHit: !x.freeHitExempt };
}
export function loadRules(manager: string): PlayerRule[] {
	if (!manager || typeof localStorage === 'undefined') return [];
	try { return (JSON.parse(localStorage.getItem(storageKey(manager)) ?? '[]') as any[]).map(upgrade).filter(Boolean) as PlayerRule[]; } catch { return []; }
}
export function saveRules(manager: string, rules: PlayerRule[]) {
	if (!manager || typeof localStorage === 'undefined') return;
	localStorage.setItem(storageKey(manager), JSON.stringify(rules));
}
