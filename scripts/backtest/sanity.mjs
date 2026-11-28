const U = Number(process.argv[2] ?? 12);
import { readFileSync } from 'node:fs';
import loadHighs from 'highs';
import { solve } from '../../src/lib/solver/fpl-solver.ts';
import { evaluatePlan } from '../../src/lib/plan.ts';
const job = JSON.parse(readFileSync(`/tmp/job_${U}.json`, 'utf8'));
const res = readFileSync('/tmp/wc_curve_403851.jsonl', 'utf8').trim().split('\n').map(JSON.parse).filter((r) => r.u === U);
const players = job.req.players.map((p) => ({ ...p, proj: Float64Array.from(p.proj) }));
const W = job.req.weights, rules = job.req.rules;
const all = JSON.parse(readFileSync('/tmp/players.json', 'utf8')); const nm = new Map(all.map((p) => [p.element_id, p.web_name]));
const highs = await loadHighs();

// 1. Ceiling: best affordable squad for each week alone (a free wildcard every week).
let ceil = 0, ceilRaw = 0; const perWeek = [];
for (let t = 0; t < 8; t++) {
	const w = W.map((_, i) => (i === t ? 1 : 0));
	const r = solve(highs, { players, squadIds: job.req.squadIds, bank: job.req.bank, freeTransfers: 0, weights: w, rules, transfers: 'wildcard' });
	perWeek.push(r.twxp); ceil += r.twxp * W[t]; ceilRaw += r.twxp;
}

// 2. Re-score plans week by week with the site's planner.
const toSq = (p) => ({ element_id: p.id, web_name: nm.get(p.id) ?? String(p.id), element_type: p.pos, team_code: 0, team_short: '', current_price: p.cost, purchase_price: p.cost, selling_price: p.sell ?? p.cost, projections: Array.from(p.proj).map((v, k) => ({ gw: U + k, pts: v })) });
const byId = new Map(players.map((p) => [p.id, p]));
const base = job.req.squadIds.map((id) => toSq(byId.get(id)));
const gws = Array.from({ length: 8 }, (_, k) => U + k);
const ctx = { base, teamOf: (id) => byId.get(id)?.team, bank: job.req.bank, freeTransfers: job.req.freeTransfers, realFreeTransfers: job.req.freeTransfers, gws, decay: 0.85 };
function rescore(r) {
	const held = new Map(base.map((p) => [p.element_id, p])); const transfers = []; const chips = {};
	for (const w of r.weeks) { if (w.chip) chips[gws[w.t]] = w.chip; for (const t of w.transfers) { const o = held.get(t.out), i = toSq(byId.get(t.in)); transfers.push({ gw: gws[w.t], out: o, in: i }); held.delete(t.out); held.set(t.in, i); } }
	return evaluatePlan(ctx, { transfers, lineups: {}, chips });
}
const keep = evaluatePlan(ctx, { transfers: [], lineups: {} });
const noWC = res.find((r) => r.wcOffset === null), wc0 = res.find((r) => r.wcOffset === 0);
const a = rescore(noWC), b = rescore(wc0);
const row = (label, e) => `${label.padEnd(14)} ${e.weeks.map((w) => w.points.toFixed(1).padStart(5)).join(' ')} | decayed ${(e.twxp - e.hits).toFixed(2)} raw ${(e.weeks.reduce((s, w) => s + w.points, 0) - e.hits).toFixed(1)} hits ${e.hits}`;
console.log('points per week   ' + gws.map((g) => ('GW' + g).padStart(6)).join(''));
console.log(row('keep team', keep));
console.log(row('best, no WC', a));
console.log(row(`WC GW${U}`, b));
console.log(`${'ceiling'.padEnd(14)} ${perWeek.map((v) => v.toFixed(1).padStart(5)).join(' ')} | decayed ${ceil.toFixed(2)} raw ${ceilRaw.toFixed(1)}`);
console.log(`\nre-score matches solver: no WC ${Math.abs(a.twxp - a.hits - noWC.objective) < 1e-6}, WC ${Math.abs(b.twxp - b.hits - wc0.objective) < 1e-6}; problems: ${[...a.problems, ...b.problems].join('; ') || 'none'}`);
console.log(`transfers: no-WC plan ${a.weeks.reduce((s, w) => s + w.transfersMade, 0)} over 8 weeks; WC plan ${b.weeks[0].transfersMade} on the wildcard + ${b.weeks.slice(1).reduce((s, w) => s + w.transfersMade, 0)} after`);
console.log(`WC GW${U} squad changes:`, wc0.weeks[0].transfers.map((t) => nm.get(t.out) + '→' + nm.get(t.in)).join(', '));
