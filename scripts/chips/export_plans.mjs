// Solve a chosen set of chip plans for a manager and write them for the
// site's Across weeks list to show (static/plans/<manager>.json, opened with
// /my-team?id=<manager>&plans=<manager>).
//
//   node scripts/chips/export_plans.mjs <spec.json> [concurrency=2]
// spec: { manager, keep?: [names], groups: [{ title, limits?: [{weeks,max}],
//         plans?: ["BB15 WC18", ...], fromSearch?: n }] }
//   plans:      chip labels (WC/FH/BB/TC + GW); weeks are fixed as given.
//   fromSearch: the top n from fpl_project/bench/chip_plans/<manager>_GW<u>.json
//   enumerate:  ["WC","FH","TC"] with weeks: [16,17,18,19] solves every order
//               of those chips over those weeks; contains: "TC16" keeps only
//               labels containing that; top: n shows the best n.
// spec.name: output file name (default: the manager id)
// Scoring matches plan_chips.mjs: decay 1, the Wildcard's gain over the same
// plan without it divided by the wildcard timing factor.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { loadShared, realState, inputsAt, makePool, H } from '../backtest/common.mjs';
import { bestXiPoints } from '../../src/lib/solver/fpl-solver.ts';
import { delayFreeMoves } from '../../src/lib/solver/multi-week.ts';
import { wildcardFactor } from '../../src/lib/solver/wildcard-timing.ts';

const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const run = makePool(Number(process.argv[3] ?? 2), 1500);
const S = await loadShared();
const u = S.bs.events.find((e) => e.is_next).id;
const st = await realState(S, spec.manager, u);
const { req: plain, gws } = await inputsAt(S, u, st, 1);
const allWeeks = Array.from({ length: H }, (_, t) => t);
const keepIds = (spec.keep ?? []).map((n) => {
	const id = st.squadIds.find((i) => S.elements.get(i).web_name === n);
	if (!id) throw new Error(`"${n}" isn't in this squad, so can't be kept`);
	return id;
});
const req = { ...plain, playerRules: keepIds.map((id) => ({ id, verb: 'keep', weeks: allWeeks, freeHit: false })) };
const byId = new Map(req.players.map((p) => [p.id, p]));
const base = req.weights.reduce((s, w, t) => s + w * bestXiPoints(req.squadIds.map((id) => byId.get(id)), t), 0);
const code = { WC: 'wildcard', FH: 'freehit', BB: 'bboost', TC: '3xc' };
const parse = (label) => Object.fromEntries(label.split(' ').map((x) => [gws.indexOf(+x.slice(2)), code[x.slice(0, 2)]]));
const tag = { wildcard: 'WC', freehit: 'FH', bboost: 'BB', '3xc': 'TC' };
const label = (s) => Object.entries(s).sort((a, b) => a[0] - b[0]).map(([t, c]) => `${tag[c]}${gws[t]}`).join(' ') || 'No chips';
const cache = new Map();
const solve = (schedule, limits) => {
	const key = JSON.stringify([label(schedule), limits ?? null]);
	if (!cache.has(key)) cache.set(key, run({ ...req, schedule, ...(limits ? { transferLimits: limits } : {}) }));
	return cache.get(key);
};
let searchTop = [];
try { searchTop = JSON.parse(readFileSync(new URL(`../../../fpl_project/bench/chip_plans/${spec.manager}_GW${u}.json`, import.meta.url), 'utf8')).final.map((x) => x.chips); } catch {}
const orders = (chips, weeks) => chips.length ? weeks.flatMap((w) => orders(chips.slice(1), weeks.filter((x) => x !== w)).map((rest) => [`${chips[0]}${w}`, ...rest])) : [[]];
const groups = await Promise.all(spec.groups.map(async (g) => {
	let labels = g.plans ?? searchTop.slice(0, g.fromSearch ?? 5);
	if (g.enumerate) labels = orders(g.enumerate, g.weeks).map((o) => o.join(' ')).filter((l) => !g.contains || l.includes(g.contains));
	const plans = await Promise.all(labels.map(async (l) => {
		const schedule = parse(l);
		const r = await solve(schedule, g.limits);
		let score = r.objective;
		const wcT = Object.entries(schedule).find(([, c]) => c === 'wildcard')?.[0];
		if (wcT !== undefined && +wcT > 0) {
			const without = Object.fromEntries(Object.entries(schedule).filter(([, c]) => c !== 'wildcard'));
			const gain = r.objective - (await solve(without, g.limits)).objective;
			score += gain / wildcardFactor(+wcT, 1) - gain;
		}
		const sreq = { ...req, schedule, ...(g.limits ? { transferLimits: g.limits } : {}) };
		const res = delayFreeMoves(sreq, {
			status: r.status, objective: r.objective, gap: r.gap, buys: [], timings: { buildMs: 0, solveMs: r.seconds * 1000 }, modelSize: { variables: 0, constraints: 0 },
			weeks: r.weeks.map((w) => ({ t: w.t, transfers: w.transfers, chip: w.chip, squad: w.squad, starters: w.starters, captain: w.captain, bank: w.bank, freeTransfers: w.ft, hits: w.hits }))
		});
		console.log(`${g.title} | ${label(schedule).padEnd(22)} ${r.status} net ${(score - base).toFixed(2)}`);
		return { label: label(schedule), schedule, net: score - base, raw: r.objective - base, result: res };
	}));
	plans.sort((a, b) => b.net - a.net);
	return { title: g.title, plans: g.top ? plans.slice(0, g.top) : plans };
}));
const dir = new URL('../../static/plans/', import.meta.url).pathname;
mkdirSync(dir, { recursive: true });
writeFileSync(`${dir}${spec.name ?? spec.manager}.json`, JSON.stringify({ manager: spec.manager, gws, decay: 1, keep: spec.keep ?? [], made: new Date().toISOString(), groups }));
console.log(`wrote ${dir}${spec.name ?? spec.manager}.json`);
