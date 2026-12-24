/**
 * Multi-week transfer solver: plans transfers week by week across the
 * horizon, with free transfers rolling over, and chips.
 *
 * Same scoring as everything else: each week's best legal XI (or the Free
 * Hit squad's), captain doubled (tripled with Triple Captain), bench added
 * with Bench Boost, weighted by the per-week decay; minus hits.
 *
 * Rules modelled (FPL 2026/27; free-transfer rules checked against FPL's own
 * hit charges, see $lib/free-transfers):
 *  - unused free transfers roll over (+1 a week) to the cap;
 *  - Wildcard week: transfers free, banked free transfers kept, none added;
 *  - Free Hit week: any squad within the squad's selling value plus bank,
 *    for that week only; the real squad can't change that week; banked
 *    free transfers kept, none added;
 *  - one chip a week; each chip at most once in the horizon;
 *  - players you own sell at their selling price; anyone bought during the
 *    plan sells at what was paid (price changes aren't forecast).
 */
import { bestXiDetail, type FplRules, type SolverPlayer } from './fpl-solver.ts';

type HighsLike = { solve(problem: string, options?: Record<string, unknown>): any };

export type ChipName = 'wildcard' | 'freehit' | 'bboost' | '3xc';
/** Which weeks (indices into the horizon) a chip may be played, and whether it must be. */
export interface ChipSpec { weeks: number[]; mustUse: boolean }

/**
 * A rule about one player in some weeks:
 *   keep  he's never sold (an owned player stays; a player the plan buys stays bought);
 *   sell  he's out of the squad;
 *   buy   he's in the squad;
 *   avoid he's never bought (an owned player can still be held, but not bought back).
 * freeHit: the rule also applies to a Free Hit squad played in those weeks.
 * (Keep: a Free Hit squad must hold him while he's owned. Buy: it must hold him.
 *  Sell and avoid: it must leave him out.)
 */
export type RuleVerb = 'keep' | 'sell' | 'buy' | 'avoid';
export interface ModelRule { id: number; verb: RuleVerb; weeks: number[]; freeHit: boolean }

export interface MultiRequest {
	players: SolverPlayer[];            // proj[t] for t in the horizon
	squadIds: number[];
	bank: number;
	freeTransfers: number;              // going into week 0
	weights: number[];
	rules: FplRules;
	chips?: Partial<Record<ChipName, ChipSpec>>;
	/**
	 * A fixed chip schedule (week index -> chip) instead of `chips`. Solving
	 * one fixed schedule per option, in parallel, is far faster than letting
	 * one model choose, and gives a like-for-like comparison of the options.
	 */
	schedule?: Record<number, ChipName>;
	/**
	 * Chips the solver places itself, alongside any fixed `schedule`: one
	 * entry per chip window (a chip can have two windows in the horizon, e.g.
	 * either side of GW19/20), each used at most once, or exactly once if it
	 * must be (it expires inside the horizon).
	 */
	chipWindows?: { name: ChipName; weeks: number[]; mustUse: boolean }[];
	maxTransfersPerWeek?: number;       // optional cap to keep plans sensible
	/** At most `max` transfers across these weeks (indices); Wildcard weeks don't count. */
	transferLimits?: { weeks: number[]; max: number }[];
	/** Player rules, in the weeks given (indices into the horizon). See ModelRule. */
	playerRules?: ModelRule[];
	/**
	 * Weight for the chips' own extra points (Bench Boost bench, Triple
	 * Captain's third share), per week. Default: the same as `weights`. Set
	 * to 1s to compare chip weeks without the decay pushing chips early.
	 */
	chipWeights?: number[];
	timeLimitSeconds?: number;
	/** Squad-week sets to rule out (for next-best alternatives): each entry is the full plan's buys. */
	excludePlans?: { t: number; id: number }[][];
}

export interface MultiWeek {
	t: number;
	transfers: { out: number; in: number }[];
	chip: ChipName | null;
	squad: number[];          // the squad that plays (Free Hit squad in a FH week)
	starters: number[];
	captain: number;
	bank: number;
	freeTransfers: number;    // going into the week
	hits: number;
}

export interface MultiResult {
	status: string;
	objective: number;        // decayed points minus hits
	gap: number | null;       // relative gap if stopped early
	weeks: MultiWeek[];
	buys: { t: number; id: number }[];
	timings: { buildMs: number; solveMs: number };
	modelSize: { variables: number; constraints: number };
	/** Moves pushed a week later at no cost by delayFreeMoves */
	delayed?: { out: number; in: number; from: number; to: number }[];
}

const num = (v: number) => (Object.is(v, -0) ? '0' : String(v));

export function buildMultiModel(req: MultiRequest) {
	// The first version of player rules used keep/avoid fields. They are no longer read, so refuse them rather than ignore a rule.
	if ((req as any).keep || (req as any).avoid) throw new Error('keep/avoid are no longer supported: pass playerRules [{ id, verb, weeks, freeHit }]');
	const { rules, weights } = req;
	const T = weights.length;
	const owned = new Set(req.squadIds);
	const pool = req.players.filter((p) => owned.has(p.id) || p.hasProj);
	const chips = req.chips ?? {};
	const sched = req.schedule;
	const chipWeeks = (c: ChipName) => new Set([
		...(sched ? Object.entries(sched).filter(([, n]) => n === c).map(([t]) => +t) : chips[c]?.weeks ?? []),
		...(req.chipWindows ?? []).filter((w) => w.name === c).flatMap((w) => w.weeks)
	]);
	const WC = chipWeeks('wildcard'), FH = chipWeeks('freehit'), BB = chipWeeks('bboost'), TC = chipWeeks('3xc');
	const maxFt = rules.maxBankedFreeTransfers;
	const squadN = rules.squadSize;

	const rows: string[] = [];
	const binaries: string[] = [];
	const generals: string[] = [];
	const bounds: string[] = [];
	const free: string[] = [];
	const obj: string[] = [];
	let r = 0;
	const row = (expr: string) => rows.push(` r${r++}: ${expr.replace(/\+ -/g, '- ')}`);
	const terms = (xs: string[]) => (xs.length ? xs.join(' + ') : '0 zero');

	const X = (p: SolverPlayer, t: number) => `x${p.id}_${t}`;
	const O = (p: SolverPlayer, t: number) => `o${p.id}_${t}`;     // still holding the original purchase
	const N = (p: SolverPlayer, t: number) => `n${p.id}_${t}`;     // holding a purchase made in the plan
	const B = (p: SolverPlayer, t: number) => `b${p.id}_${t}`;
	const SO = (p: SolverPlayer, t: number) => `so${p.id}_${t}`;
	const SN = (p: SolverPlayer, t: number) => `sn${p.id}_${t}`;
	const Y = (p: SolverPlayer, t: number) => `y${p.id}_${t}`;
	const C = (p: SolverPlayer, t: number) => `c${p.id}_${t}`;
	const K = (p: SolverPlayer, t: number) => `k${p.id}_${t}`;     // triple-captain extra
	const E = (p: SolverPlayer, t: number) => `e${p.id}_${t}`;     // bench player counted (Bench Boost)
	const Z = (p: SolverPlayer, t: number) => `z${p.id}_${t}`;     // in the Free Hit squad

	for (let t = 0; t < T; t++) {
		const w = weights[t];
		for (const p of pool) {
			const isOwned = owned.has(p.id);
			binaries.push(X(p, t), N(p, t), B(p, t), SN(p, t), Y(p, t), C(p, t));
			if (isOwned) binaries.push(O(p, t), SO(p, t));
			// Holdings: x = original + new
			row(isOwned ? `${X(p, t)} - ${O(p, t)} - ${N(p, t)} = 0` : `${X(p, t)} - ${N(p, t)} = 0`);
			if (isOwned) row(t === 0 ? `${O(p, t)} + ${SO(p, t)} = 1` : `${O(p, t)} - ${O(p, t - 1)} + ${SO(p, t)} = 0`);
			// No selling a player and buying him back in the same week: FPL treats that as no
			// move. It costs no points, so the solver would otherwise do it arbitrarily in
			// a Wildcard week, moving money out of the bank.
			if (isOwned) row(`${SO(p, t)} + ${B(p, t)} <= 1`);
			row(t === 0 ? `${N(p, t)} - ${B(p, t)} + ${SN(p, t)} = 0` : `${N(p, t)} - ${N(p, t - 1)} - ${B(p, t)} + ${SN(p, t)} = 0`);
			// Can only sell a plan purchase made in an earlier week.
			row(t === 0 ? `${SN(p, t)} <= 0` : `${SN(p, t)} - ${N(p, t - 1)} <= 0`);
			// Line-up
			row(FH.has(t) ? `${Y(p, t)} - ${X(p, t)} - fh_${t} <= 0` : `${Y(p, t)} - ${X(p, t)} <= 0`);
			if (FH.has(t)) { binaries.push(Z(p, t)); row(`${Y(p, t)} - ${Z(p, t)} + fh_${t} <= 1`); row(`${Z(p, t)} - fh_${t} <= 0`); }
			row(`${C(p, t)} - ${Y(p, t)} <= 0`);
			const v = (p.proj[t] ?? 0) * w;
			if (v !== 0) { obj.push(`${num(v)} ${Y(p, t)}`); obj.push(`${num(v * (rules.captainMultiplier - 1))} ${C(p, t)}`); }
			if (TC.has(t)) {
				binaries.push(K(p, t));
				row(`${K(p, t)} - ${C(p, t)} <= 0`);
				row(`${K(p, t)} - tc_${t} <= 0`);
				const vk = (p.proj[t] ?? 0) * (req.chipWeights?.[t] ?? w);
				if (vk !== 0) obj.push(`${num(vk)} ${K(p, t)}`);
			}
			if (BB.has(t)) {
				binaries.push(E(p, t));
				row(`${E(p, t)} - ${X(p, t)} <= 0`);
				row(`${E(p, t)} + ${Y(p, t)} <= 1`);
				row(`${E(p, t)} - bb_${t} <= 0`);
				const ve = (p.proj[t] ?? 0) * (req.chipWeights?.[t] ?? w);
				if (ve !== 0) obj.push(`${num(ve)} ${E(p, t)}`);
			}
		}

		// Squad shape (the real squad, every week)
		row(`${terms(pool.map((p) => X(p, t)))} = ${squadN}`);
		for (const [pos, pr] of Object.entries(rules.positions)) {
			row(`${terms(pool.filter((p) => p.pos === +pos).map((p) => X(p, t)))} = ${pr.squad}`);
		}
		const clubs = new Map<number, SolverPlayer[]>();
		for (const p of pool) clubs.set(p.team, [...(clubs.get(p.team) ?? []), p]);
		for (const ps of clubs.values()) if (ps.length > rules.clubLimit) row(`${terms(ps.map((p) => X(p, t)))} <= ${rules.clubLimit}`);

		// Free Hit squad
		if (FH.has(t)) {
			row(`${terms(pool.map((p) => Z(p, t)))} - ${squadN} fh_${t} = 0`);
			for (const [pos, pr] of Object.entries(rules.positions)) {
				row(`${terms(pool.filter((p) => p.pos === +pos).map((p) => Z(p, t)))} - ${pr.squad} fh_${t} = 0`);
			}
			for (const ps of clubs.values()) if (ps.length > rules.clubLimit) row(`${terms(ps.map((p) => Z(p, t)))} <= ${rules.clubLimit}`);
			// Budget: the squad's selling value going into the week plus the bank.
			const value: string[] = [];
			let constant = 0;
			for (const p of pool) {
				if (t === 0) { if (owned.has(p.id)) constant += p.sell ?? p.cost; continue; }
				if (owned.has(p.id)) value.push(`${num(p.sell ?? p.cost)} ${O(p, t - 1)}`);
				value.push(`${num(p.cost)} ${N(p, t - 1)}`);
			}
			const bankPrev = t === 0 ? '' : ` - bank_${t - 1}`;
			const valueTerms = value.length ? ' - ' + value.join(' - ') : '';
			row(`${pool.map((p) => `${num(p.cost)} ${Z(p, t)}`).join(' + ')}${valueTerms}${bankPrev} <= ${num((t === 0 ? req.bank : 0) + constant)}`);
			// The real squad doesn't change in a Free Hit week.
			row(`${terms(pool.map((p) => B(p, t)))} + ${squadN} fh_${t} <= ${squadN}`);
		}

		// Starting XI
		row(`${terms(pool.map((p) => Y(p, t)))} = ${rules.startingXi}`);
		for (const [pos, pr] of Object.entries(rules.positions)) {
			const ys = terms(pool.filter((p) => p.pos === +pos).map((p) => Y(p, t)));
			row(`${ys} >= ${pr.minPlay}`);
			row(`${ys} <= ${pr.maxPlay}`);
		}
		row(`${terms(pool.map((p) => C(p, t)))} = 1`);

		// Bank: last week's, plus sales, minus purchases; never negative.
		const flows: string[] = [];
		for (const p of pool) {
			if (owned.has(p.id)) flows.push(`- ${num(p.sell ?? p.cost)} ${SO(p, t)}`);
			flows.push(`- ${num(p.cost)} ${SN(p, t)}`);
			flows.push(`+ ${num(p.cost)} ${B(p, t)}`);
		}
		row(`bank_${t} ${t === 0 ? '' : `- bank_${t - 1} `}${flows.join(' ')} = ${t === 0 ? num(req.bank) : 0}`.replace(/\s+/g, ' '));
		bounds.push(` bank_${t} >= 0`);

		// Transfers, free transfers and hits
		const nt = terms(pool.map((p) => B(p, t)));
		const chipT = [WC.has(t) ? `wc_${t}` : '', FH.has(t) ? `fh_${t}` : ''].filter(Boolean);
		generals.push(`ft_${t}`, `u_${t}`, `h_${t}`);
		bounds.push(` 0 <= ft_${t} <= ${maxFt}`, ` 0 <= u_${t} <= ${maxFt}`, ` 0 <= h_${t} <= ${squadN}`);
		if (t === 0) row(`ft_0 = ${Math.min(req.freeTransfers, maxFt)}`);
		row(`u_${t} - ft_${t} <= 0`);
		row(`u_${t} - ${pool.map((p) => B(p, t)).join(' - ')} <= 0`);
		// hits >= transfers - free ones used (a Wildcard makes them all free)
		row(`${nt} - u_${t} - h_${t}${chipT.map((c) => ` - ${squadN} ${c}`).join('')} <= 0`);
		// chip weeks use no free transfers (they're kept)
		if (chipT.length) row(`u_${t}${chipT.map((c) => ` + ${maxFt} ${c}`).join('')} <= ${maxFt}`);
		if (req.maxTransfersPerWeek !== undefined) {
			row(`${nt}${WC.has(t) ? ` - ${squadN} wc_${t}` : ''} <= ${req.maxTransfersPerWeek}`);
		}
		if (t + 1 < T) row(`ft_${t + 1} - ft_${t} + u_${t}${chipT.map((c) => ` + ${c}`).join('')} <= 1`);
		obj.push(`- ${num(rules.hitCost)} h_${t}`);

		// One chip a week
		const cw = [WC.has(t) && `wc_${t}`, FH.has(t) && `fh_${t}`, BB.has(t) && `bb_${t}`, TC.has(t) && `tc_${t}`].filter(Boolean) as string[];
		for (const c of cw) binaries.push(c);
		if (cw.length > 1) row(`${cw.join(' + ')} <= 1`);
	}
	// A fixed schedule: those chips are played in those weeks.
	if (sched) {
		const tag: Record<ChipName, string> = { wildcard: 'wc', freehit: 'fh', bboost: 'bb', '3xc': 'tc' };
		for (const [t, n] of Object.entries(sched)) row(`${tag[n]}_${t} = 1`);
	}
	// Each chip at most once (exactly once if it must be used)
	for (const [name, tag] of [['wildcard', 'wc'], ['freehit', 'fh'], ['bboost', 'bb'], ['3xc', 'tc']] as const) {
		if (sched) break;
		const spec = chips[name];
		if (!spec || !spec.weeks.length) continue;
		row(`${spec.weeks.map((t) => `${tag}_${t}`).join(' + ')} ${spec.mustUse ? '=' : '<='} 1`);
	}
	// Transfer limits over spans of weeks
	for (const lim of req.transferLimits ?? []) {
		const ws = lim.weeks.filter((t) => t >= 0 && t < T);
		if (!ws.length) continue;
		const lhs = ws.flatMap((t) => pool.map((p) => B(p, t)));
		const wcs = ws.filter((t) => WC.has(t)).map((t) => ` - ${squadN} wc_${t}`).join('');
		row(`${terms(lhs)}${wcs} <= ${lim.max}`);
	}
	// Player rules
	{
		const byId = new Map(pool.map((p) => [p.id, p]));
		for (const r of req.playerRules ?? []) {
			const p = byId.get(r.id);
			if (!p) continue;
			for (const t of r.weeks) {
				if (t < 0 || t >= T) continue;
				const fhSquad = r.freeHit && FH.has(t);
				if (r.verb === 'keep') {
					if (owned.has(p.id)) row(`${SO(p, t)} = 0`);
					row(`${SN(p, t)} = 0`);
					if (fhSquad) row(`${Z(p, t)} - ${X(p, t)} - fh_${t} >= -1`);
				} else if (r.verb === 'avoid') {
					row(`${B(p, t)} = 0`);
					if (fhSquad) row(`${Z(p, t)} = 0`);
				} else if (r.verb === 'sell') {
					row(`${X(p, t)} = 0`);
					if (fhSquad) row(`${Z(p, t)} = 0`);
				} else {
					row(`${X(p, t)} = 1`);
					if (fhSquad) row(`${Z(p, t)} - fh_${t} >= 0`);
				}
			}
		}
	}
	// Solver-placed chip windows
	{
		const tag: Record<ChipName, string> = { wildcard: 'wc', freehit: 'fh', bboost: 'bb', '3xc': 'tc' };
		for (const w of req.chipWindows ?? []) {
			if (!w.weeks.length) continue;
			row(`${w.weeks.map((t) => `${tag[w.name]}_${t}`).join(' + ')} ${w.mustUse ? '=' : '<='} 1`);
		}
		// No Free Hits in back-to-back weeks (only possible across two windows)
		for (let t = 0; t + 1 < T; t++) if (FH.has(t) && FH.has(t + 1)) row(`fh_${t} + fh_${t + 1} <= 1`);
	}
	// Ruled-out plans (for alternatives): not all of the same buys again.
	for (const plan of req.excludePlans ?? []) {
		if (!plan.length) { row(`${terms(pool.flatMap((p) => weights.map((_, t) => B(p, t))))} >= 1`); continue; }
		const byId = new Map(pool.map((p) => [p.id, p]));
		row(`${plan.map(({ t, id }) => B(byId.get(id)!, t)).join(' + ')} <= ${plan.length - 1}`);
	}

	const lp = [
		'Maximize',
		` obj: ${obj.join(' + ').replace(/\+ -/g, '- ')}`,
		'Subject To',
		...rows,
		' fixzero: zero = 0',
		'Bounds',
		...bounds,
		' zero = 0',
		'Generals',
		' ' + generals.join(' '),
		'Binaries',
		' ' + binaries.join(' '),
		'End'
	].join('\n');
	return { lp, variables: binaries.length + generals.length + T + 1, constraints: r, pool };
}

export function solveMultiWeek(highs: HighsLike, req: MultiRequest, extraOptions: Record<string, unknown> = {}): MultiResult {
	const t0 = performance.now();
	const { lp, variables, constraints, pool } = buildMultiModel(req);
	const t1 = performance.now();
	const res = highs.solve(lp, {
		output_flag: false,
		mip_rel_gap: 0,
		mip_abs_gap: 1e-9,
		...(req.timeLimitSeconds ? { time_limit: req.timeLimitSeconds } : {}),
		...extraOptions
	});
	const t2 = performance.now();
	const T = req.weights.length;
	const col = (n: string) => res.Columns?.[n]?.Primal ?? 0;
	const on = (n: string) => col(n) > 0.5;
	const owned = new Set(req.squadIds);
	const weeks: MultiWeek[] = [];
	const buys: { t: number; id: number }[] = [];
	let prev = new Set(req.squadIds);
	for (let t = 0; t < T; t++) {
		const chip: ChipName | null = on(`wc_${t}`) ? 'wildcard' : on(`fh_${t}`) ? 'freehit' : on(`bb_${t}`) ? 'bboost' : on(`tc_${t}`) ? '3xc' : null;
		const squadNow = new Set(pool.filter((p) => on(`x${p.id}_${t}`)).map((p) => p.id));
		const ins = [...squadNow].filter((id) => !prev.has(id));
		const outs = [...prev].filter((id) => !squadNow.has(id));
		for (const id of ins) buys.push({ t, id });
		const byId = new Map(pool.map((p) => [p.id, p]));
		const left = [...ins];
		const transfers = outs.map((o) => {
			const k = left.findIndex((i) => byId.get(i)!.pos === byId.get(o)!.pos);
			return { out: o, in: k >= 0 ? left.splice(k, 1)[0] : NaN };
		});
		const plays = chip === 'freehit' ? pool.filter((p) => on(`z${p.id}_${t}`)).map((p) => p.id) : [...squadNow];
		weeks.push({
			t, transfers, chip,
			squad: plays,
			starters: pool.filter((p) => on(`y${p.id}_${t}`)).map((p) => p.id),
			captain: pool.find((p) => on(`c${p.id}_${t}`))?.id ?? NaN,
			bank: Math.round(col(`bank_${t}`)),
			freeTransfers: Math.round(col(`ft_${t}`)),
			hits: Math.round(col(`h_${t}`)) * req.rules.hitCost
		});
		prev = squadNow;
	}
	void owned;
	const gap = res.Status === 'Optimal' ? 0 : typeof res.MipGap === 'number' ? res.MipGap : null;
	return {
		status: res.Status,
		objective: res.ObjectiveValue,
		gap,
		weeks,
		buys,
		timings: { buildMs: t1 - t0, solveMs: t2 - t1 },
		modelSize: { variables, constraints }
	};
}

/**
 * Re-score a plan exactly as the model does: each week's real squad from the
 * moves, bank, free transfers and hits by FPL's rules, best XI (or the Free Hit
 * squad's), captain doubled or tripled, bench added with Bench Boost, decayed.
 * Returns null if the plan breaks a rule.
 */
export function rescorePlan(req: MultiRequest, weeks: MultiWeek[]) {
	const byId = new Map(req.players.map((p) => [p.id, p]));
	const owned = new Set(req.squadIds);
	const maxFt = req.rules.maxBankedFreeTransfers;
	let squad = new Set(req.squadIds);
	let bank = req.bank;
	let ft = Math.min(req.freeTransfers, maxFt);
	let total = 0;
	const states: { squad: number[]; bank: number; ft: number; hits: number; starters: number[]; captain: number }[] = [];
	for (const w of weeks) {
		const chip = w.chip;
		const n = w.transfers.length;
		if (chip === 'freehit' && n) return null;
		for (const t of w.transfers) {
			if (!squad.has(t.out) || squad.has(t.in)) return null;
			const o = byId.get(t.out)!, i = byId.get(t.in)!;
			if (!o || !i || o.pos !== i.pos) return null;
			bank += owned.has(t.out) && !weeks.some((x) => x.t < w.t && x.transfers.some((y) => y.in === t.out)) ? (o.sell ?? o.cost) : o.cost;
			bank -= i.cost;
			squad.delete(t.out); squad.add(t.in);
		}
		if (bank < 0) return null;
		const clubs = new Map<number, number>();
		for (const id of squad) { const c = byId.get(id)!.team; clubs.set(c, (clubs.get(c) ?? 0) + 1); }
		if ([...clubs.values()].some((c) => c > req.rules.clubLimit)) return null;
		const free = chip === 'wildcard' || chip === 'freehit';
		if (!free && req.maxTransfersPerWeek !== undefined && n > req.maxTransfersPerWeek) return null;
		const hits = free ? 0 : Math.max(0, n - ft) * req.rules.hitCost;
		const plays = (chip === 'freehit' ? w.squad : [...squad]).map((id) => byId.get(id)!);
		const mult = chip === '3xc' ? req.rules.captainMultiplier + 1 : req.rules.captainMultiplier;
		const d = bestXiDetail(plays, w.t, mult);
		if (!d) return null;
		// The chip's own extra points carry the chip weight (default: the decay).
		let extra = 0;
		if (chip === 'bboost') extra = d.bench.reduce((s, id) => s + (byId.get(id)!.proj[w.t] ?? 0), 0);
		if (chip === '3xc') extra = byId.get(d.captain)!.proj[w.t] ?? 0;
		const cw = req.chipWeights?.[w.t] ?? req.weights[w.t];
		total += (d.points - (chip === '3xc' ? extra : 0)) * req.weights[w.t] + extra * cw - hits;
		states.push({ squad: [...squad], bank, ft, hits, starters: d.starters, captain: d.captain });
		ft = free ? ft : Math.min(maxFt, Math.max(0, ft - n) + 1);
	}
	return { total, states };
}

/**
 * Make each move as late as possible when waiting costs nothing: a move is
 * pushed to the next week if the plan stays legal and scores at least as
 * much. Moves are never taken out of a Wildcard week (making them there is
 * the point) or put into a Free Hit week. No figure changes; only timing.
 */
/** Does a plan's sequence of squads obey every player rule? */
export function rulesHold(req: MultiRequest, states: { squad: number[] }[]): boolean {
	const rules = req.playerRules ?? [];
	if (!rules.length) return true;
	let prev = new Set(req.squadIds);
	for (let t = 0; t < states.length; t++) {
		const cur = new Set(states[t].squad);
		for (const r of rules) {
			if (!r.weeks.includes(t)) continue;
			const had = prev.has(r.id), has = cur.has(r.id);
			if ((r.verb === 'keep' && had && !has) || (r.verb === 'avoid' && !had && has) || (r.verb === 'sell' && has) || (r.verb === 'buy' && !has)) return false;
		}
		prev = cur;
	}
	return true;
}

export function delayFreeMoves(req: MultiRequest, res: MultiResult): MultiResult {
	let weeks = res.weeks.map((w) => ({ ...w, transfers: [...w.transfers] }));
	const base = rescorePlan(req, weeks);
	// Only when our re-score reproduces the solver's own figure exactly.
	if (!base || Math.abs(base.total - res.objective) > 1e-6) return res;
	let best = base.total;
	const delayed: { out: number; in: number; from: number; to: number }[] = [];
	for (let changed = true; changed; ) {
		changed = false;
		for (let t = weeks.length - 2; t >= 0; t--) {
			if (weeks[t].chip === 'wildcard' || weeks[t].chip === 'freehit' || weeks[t + 1].chip === 'freehit') continue;
			const trialCount = (u: number) => (weeks[u].chip === 'wildcard' ? 0 : weeks[u].transfers.length);
			for (const mv of [...weeks[t].transfers]) {
				if (!Number.isFinite(mv.in)) continue;
				// The incoming player mustn't be sold again next week.
				if (weeks[t + 1].transfers.some((x) => x.out === mv.in)) continue;
				// Nor a transfer limit.
				if ((req.transferLimits ?? []).some((lim) => lim.weeks.includes(t + 1) && !lim.weeks.includes(t)
					&& lim.weeks.reduce((n, u) => n + trialCount(u), 0) + 1 > lim.max)) continue;
				const trial = weeks.map((w) => ({ ...w, transfers: [...w.transfers] }));
				trial[t].transfers = trial[t].transfers.filter((x) => x !== mv);
				trial[t + 1].transfers = [...trial[t + 1].transfers, mv];
				const r = rescorePlan(req, trial);
				if (r && r.total >= best - 1e-9 && rulesHold(req, r.states)) {
					weeks = trial;
					best = r.total;
					const prev = delayed.find((d) => d.out === mv.out && d.in === mv.in);
					if (prev) prev.to = t + 1; else delayed.push({ ...mv, from: t, to: t + 1 });
					changed = true;
				}
			}
		}
	}
	if (!delayed.length) return res;
	const final = rescorePlan(req, weeks)!;
	return {
		...res,
		objective: final.total,
		weeks: weeks.map((w, i) => ({
			...w,
			squad: w.chip === 'freehit' ? w.squad : final.states[i].squad,
			starters: final.states[i].starters,
			captain: final.states[i].captain,
			bank: final.states[i].bank,
			freeTransfers: final.states[i].ft,
			hits: final.states[i].hits
		})),
		buys: weeks.flatMap((w) => w.transfers.map((x) => ({ t: w.t, id: x.in }))),
		delayed
	};
}
