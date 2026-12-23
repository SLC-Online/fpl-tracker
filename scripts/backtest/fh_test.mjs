// Is a Free Hit straight after a Wildcard worth less than one later?
// Real GW15 squad, 8 weeks, decay 0.85. Solves, each proven optimal:
//   no chips; WC15; FH in GW16..19 alone; WC15 + FH in GW16..19.
// The Free Hit's gain in each case is the difference between the plans with
// and without it, so the Wildcard squad in "WC15 + FH f" is already free to
// ignore week f. Gains are shown undecayed (divided by week f's weight).
//   node scripts/backtest/fh_test.mjs <manager> [concurrency]
import { loadShared, realState, inputsAt, makePool } from './common.mjs';

const [manager, conc = '3'] = process.argv.slice(2);
const U = 15, DECAY = 0.85, FHS = [1, 2, 3, 4];
const S = await loadShared();
const state = await realState(S, +manager, U);
const { req, gws } = await inputsAt(S, U, state, DECAY);
const run = makePool(+conc, 1500);
const solve = (schedule) => run({ ...req, schedule });
const [none, wc, ...rest] = await Promise.all([
	solve({}), solve({ 0: 'wildcard' }),
	...FHS.map((f) => solve({ [f]: 'freehit' })),
	...FHS.map((f) => solve({ 0: 'wildcard', [f]: 'freehit' }))
]);
const fhAlone = rest.slice(0, FHS.length), fhAfterWc = rest.slice(FHS.length);
const all = [none, wc, ...rest];
console.log(`manager ${manager}: ${all.filter((r) => r.status === 'Optimal').length} of ${all.length} proven optimal`);
console.log(`no chips ${none.objective.toFixed(2)} | WC15 ${wc.objective.toFixed(2)}`);
console.log('weekly points, no chips:', none.weeks.map((w) => w.points.toFixed(1)).join(' '));
console.log('weekly points, WC15:    ', wc.weeks.map((w) => w.points.toFixed(1)).join(' '));
console.log('\nFree Hit week | gain alone | gain with WC15 | FH XI | squad it replaces: alone, with WC15 (that week, points)');
FHS.forEach((f, i) => {
	const w = req.weights[f];
	const a = (fhAlone[i].objective - none.objective) / w;
	const b = (fhAfterWc[i].objective - wc.objective) / w;
	console.log(`GW${gws[f]}          | ${a.toFixed(2).padStart(10)} | ${b.toFixed(2).padStart(14)} | ${fhAfterWc[i].weeks[f].points.toFixed(1)} | ${none.weeks[f].points.toFixed(1)}, ${wc.weeks[f].points.toFixed(1)}`);
});
