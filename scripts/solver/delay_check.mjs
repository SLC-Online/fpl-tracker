// delayFreeMoves: re-score must equal the solver's objective; delays keep the score.
import { readFileSync } from 'node:fs';
import loadHighs from 'highs';
import { solveMultiWeek, delayFreeMoves, rescorePlan } from '../../src/lib/solver/multi-week.ts';
const T = Number(process.argv[2] ?? 4);
const sq = JSON.parse(readFileSync('/tmp/sq.json', 'utf8')), all = JSON.parse(readFileSync('/tmp/players.json', 'utf8'));
const gws = [...new Set(all.flatMap((p) => p.projections.map((x) => x.gw)))].sort((a, b) => a - b).slice(0, T);
const sell = new Map(sq.squad.map((p) => [p.element_id, p.selling_price]));
const players = all.map((p) => { const m = new Map(p.projections.map((x) => [x.gw, x.pts])); return { id: p.element_id, pos: p.element_type, team: p.team_id, cost: p.now_cost, sell: sell.get(p.element_id), proj: Float64Array.from(gws.map((g) => m.get(g) ?? 0)), hasProj: p.projections.length > 0 }; });
const nm = new Map(all.map((p) => [p.element_id, p.web_name]));
const rules = { squadSize: 15, startingXi: 11, clubLimit: 3, maxBankedFreeTransfers: 5, positions: { 1: { squad: 2, minPlay: 1, maxPlay: 1 }, 2: { squad: 5, minPlay: 3, maxPlay: 5 }, 3: { squad: 5, minPlay: 2, maxPlay: 5 }, 4: { squad: 3, minPlay: 1, maxPlay: 3 } }, hitCost: 4, captainMultiplier: 2 };
const highs = await loadHighs();
let fails = 0;
for (const sched of [{}, { 2: 'wildcard' }, { 1: 'freehit' }, { 0: 'bboost' }, { 1: '3xc' }, { 3: 'wildcard' }]) {
	const req = { players, squadIds: sq.squad.map((p) => p.element_id), bank: sq.bank, freeTransfers: Number(process.env.FT ?? sq.free_transfers), weights: gws.map((_, i) => 0.85 ** i), rules, schedule: sched };
	const r = solveMultiWeek(highs, req);
	const s = rescorePlan(req, r.weeks);
	const d = delayFreeMoves(req, r);
	const ok = s && Math.abs(s.total - r.objective) < 1e-6 && Math.abs(d.objective - r.objective) < 1e-6;
	if (!ok) fails++;
	console.log(`${JSON.stringify(sched)}: solver ${r.objective.toFixed(4)} ${r.status}, re-score ${s ? s.total.toFixed(4) : 'ILLEGAL'}, after delays ${d.objective.toFixed(4)} ${ok ? 'OK' : 'FAIL'}; delayed: ${(d.delayed ?? []).map((m) => `${nm.get(m.out)}→${nm.get(m.in)} GW${gws[m.from]}→GW${gws[m.to]}`).join(', ') || 'none'}`);
}
console.log(fails ? `${fails} FAILED` : 'all OK');

// Synthetic: pull a later move one week earlier; if that scores the same, delayFreeMoves must put it back.
{
	const req = { players, squadIds: sq.squad.map((p) => p.element_id), bank: sq.bank, freeTransfers: 5, weights: gws.map((_, i) => 0.85 ** i), rules, schedule: {} };
	const r = solveMultiWeek(highs, req);
	let tested = 0;
	for (let t = 1; t < r.weeks.length; t++) for (const mv of r.weeks[t].transfers) {
		const weeks = r.weeks.map((w) => ({ ...w, transfers: [...w.transfers] }));
		weeks[t].transfers = weeks[t].transfers.filter((x) => x !== mv);
		weeks[t - 1].transfers.push(mv);
		const s = rescorePlan(req, weeks);
		if (!s) continue;
		tested++;
		const d = delayFreeMoves(req, { ...r, weeks, objective: s.total });
		const back = d.weeks[t].transfers.some((x) => x.out === mv.out && x.in === mv.in);
		const same = Math.abs(s.total - r.objective) < 1e-9;
		console.log(`moved ${nm.get(mv.out)}→${nm.get(mv.in)} GW${gws[t]}→GW${gws[t - 1]}: score ${same ? 'unchanged' : (s.total - r.objective).toFixed(3)}; after delayFreeMoves it's back in GW${gws[t]}: ${back}; score never drops: ${d.objective >= s.total - 1e-9}`);
	}
	if (!tested) console.log('no legal earlier version to test');
}
