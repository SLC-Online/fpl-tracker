// Player rules: each verb on a real squad (9919536, next gameweek, 3 weeks, no chips).
import { loadShared, realState, inputsAt, makePool } from './common.mjs';
import { rulesHold } from '../../src/lib/solver/multi-week.ts';
const S = await loadShared();
const u = S.bs.events.find((e) => e.is_next).id;
const st = await realState(S, 9919536, u);
const { req: full, gws } = await inputsAt(S, u, st, 1);
const req = { ...full, weights: full.weights.slice(0, 3), players: full.players.map((p) => ({ ...p, proj: p.proj.slice(0, 3) })) };
const nm = (id) => S.elements.get(id).web_name;
const byName = (n) => [...S.elements.keys()].find((id) => nm(id) === n);
const run = makePool(3, 600);
const hz = byName('Haaland'), saka = byName('Saka');
const held = (r, id) => r.weeks.map((w) => (w.squad.includes(id) ? 'in' : '–')).join(' ');
const base = await run(req);
const bought = base.weeks.flatMap((w) => w.transfers.map((t) => t.in)).find((id) => !st.squadIds.includes(id));
const cases = [
	['Sell Haaland, from GW' + gws[1], { verb: 'sell', id: hz, weeks: [1, 2] }],
	['Buy Saka, from now', { verb: 'buy', id: saka, weeks: [0, 1, 2] }],
	[`Avoid ${nm(bought)} (the plan buys him)`, { verb: 'avoid', id: bought, weeks: [0, 1, 2] }],
	['Keep Saka (not owned: only binds if bought) + Buy Saka GW' + gws[1], [{ verb: 'keep', id: saka, weeks: [0, 1, 2] }, { verb: 'buy', id: saka, weeks: [1] }]]
];
console.log(`no rules: ${base.objective.toFixed(2)} | Haaland ${held(base, hz)} | Saka ${held(base, saka)} | ${nm(bought)} ${held(base, bought)}`);
for (const [label, rule] of cases) {
	const rules = [rule].flat().map((r) => ({ freeHit: false, ...r }));
	const r = await run({ ...req, playerRules: rules });
	const ok = rulesHold({ ...req, playerRules: rules }, r.weeks);
	console.log(`${label}: ${r.status} ${r.objective.toFixed(2)} (cost ${(base.objective - r.objective).toFixed(2)}) | Haaland ${held(r, hz)} | Saka ${held(r, saka)} | ${nm(bought)} ${held(r, bought)} | rules hold: ${ok}`);
}
