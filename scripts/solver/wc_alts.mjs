// Top wildcard squads on live data: how each differs from the best, and whether
// the difference ever reaches the starting XI.
import { readFileSync } from 'node:fs';
import loadHighs from 'highs';
import { solve, bestXiDetail } from '../../src/lib/solver/fpl-solver.ts';
const sq = JSON.parse(readFileSync('/tmp/sq.json', 'utf8')), all = JSON.parse(readFileSync('/tmp/players.json', 'utf8'));
const gws = [...new Set(all.flatMap((p) => p.projections.map((x) => x.gw)))].sort((a, b) => a - b).slice(0, 8);
const sell = new Map(sq.squad.map((p) => [p.element_id, p.selling_price]));
const players = all.map((p) => { const m = new Map(p.projections.map((x) => [x.gw, x.pts])); return { id: p.element_id, pos: p.element_type, team: p.team_id, cost: p.now_cost, sell: sell.get(p.element_id), proj: Float64Array.from(gws.map((g) => m.get(g) ?? 0)), hasProj: p.projections.length > 0 }; });
const by = new Map(players.map((p) => [p.id, p])), nm = new Map(all.map((p) => [p.element_id, p.web_name]));
const rules = { squadSize: 15, startingXi: 11, clubLimit: 3, positions: { 1: { squad: 2, minPlay: 1, maxPlay: 1 }, 2: { squad: 5, minPlay: 3, maxPlay: 5 }, 3: { squad: 5, minPlay: 2, maxPlay: 5 }, 4: { squad: 3, minPlay: 1, maxPlay: 3 } }, hitCost: 4, captainMultiplier: 2 };
const highs = await loadHighs(); const exclude = []; const res = [];
for (let k = 0; k < 5; k++) { const r = solve(highs, { players, squadIds: sq.squad.map((p) => p.element_id), bank: sq.bank, freeTransfers: 1, weights: gws.map((_, i) => 0.85 ** i), rules, transfers: 'wildcard', exclude }); exclude.push(r.squadIds); res.push(r); }
const starts = (ids) => { const s = new Set(); gws.forEach((_, t) => bestXiDetail(ids.map((i) => by.get(i)), t).starters.forEach((x) => s.add(x))); return s; };
const best = res[0]; const bestStart = starts(best.squadIds);
console.log(`GW${gws[0]}–${gws.at(-1)}: best wildcard ${best.net.toFixed(2)}`);
for (const [i, r] of res.entries()) {
	if (!i) continue;
	const out = best.squadIds.filter((x) => !r.squadIds.includes(x)), inn = r.squadIds.filter((x) => !best.squadIds.includes(x));
	const st = starts(r.squadIds); const benchOnly = out.every((x) => !bestStart.has(x)) && inn.every((x) => !st.has(x));
	console.log(`#${i + 1} ${r.net.toFixed(2)}: ${out.map((x) => nm.get(x)).join(', ')} → ${inn.map((x) => nm.get(x)).join(', ')} ${benchOnly ? '(bench only: never starts)' : '(changes who starts)'}`);
}
