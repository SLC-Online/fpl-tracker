// How much of each chip's gain can be read straight off a solved plan?
// Solves WC15, WC15+FH16, WC15+FH16+BB17+TC18 (fixed) for a real GW15 squad,
// then compares each chip's true gain (difference between solves) with its
// direct points in the plan: Bench Boost = bench points that week, Triple
// Captain = captain's points, Free Hit = Free Hit XI minus the best XI of the
// squad it replaced that week.
//   node scripts/backtest/chip_parts.mjs <manager>
import { loadShared, realState, inputsAt, makePool } from './common.mjs';
import { bestXiPoints } from '../../src/lib/solver/fpl-solver.ts';

const [manager] = process.argv.slice(2);
const U = 15, DECAY = 0.85;
const S = await loadShared();
const state = await realState(S, +manager, U);
const { req } = await inputsAt(S, U, state, DECAY);
const run = makePool(3, 900);
const [wc, wcfh, full] = await Promise.all([
	run({ ...req, schedule: { 0: 'wildcard' } }),
	run({ ...req, schedule: { 0: 'wildcard', 1: 'freehit' } }),
	run({ ...req, schedule: { 0: 'wildcard', 1: 'freehit', 2: 'bboost', 3: '3xc' } })
]);
const byId = new Map(req.players.map((p) => [p.id, p]));
const pts = (id, t) => byId.get(id)?.proj[t] ?? 0;
const w = req.weights;
// Free Hit: the squad it replaced is the real squad that week (carried from week 0).
const fhWeek = wcfh.weeks[1];
const regular = wcfh.weeks[0].squad;   // the real squad can't change in a Free Hit week: it's the Wildcard squad
const movesIntoWeek2 = 0;
const regularXi = bestXiPoints(regular.map((id) => byId.get(id)), 1);
const fhXi = fhWeek.points;
console.log(`manager ${manager} (statuses ${wc.status}, ${wcfh.status}, ${full.status})`);
console.log(`Free Hit GW16: true gain ${(wcfh.objective - wc.objective).toFixed(2)} | read off the plan ${(w[1] * (fhXi - regularXi)).toFixed(2)} (FH XI ${fhXi.toFixed(2)} - regular XI ${regularXi.toFixed(2)}, x${w[1].toFixed(3)})${movesIntoWeek2 ? ` [${movesIntoWeek2} moves into GW17, regular squad approximate]` : ''}`);
console.log(`BB17 + TC18: true gain ${(full.objective - wcfh.objective).toFixed(2)} | in the plan: BB17 bench ${(w[2] * (full.weeks[2].points - (wcfh.weeks[2].points))).toFixed(2)} vs same week without, TC18 ${(w[3] * (full.weeks[3].points - wcfh.weeks[3].points)).toFixed(2)} vs same week without`);
console.log(`hits: WC15 ${wc.weeks.reduce((s, x) => s + x.hits, 0)}, +FH ${wcfh.weeks.reduce((s, x) => s + x.hits, 0)}, +BB+TC ${full.weeks.reduce((s, x) => s + x.hits, 0)}`);
console.log('weekly points WC15+FH16      ', wcfh.weeks.map((x) => x.points.toFixed(1)).join(' '));
console.log('weekly points +BB17+TC18     ', full.weeks.map((x) => x.points.toFixed(1)).join(' '));
console.log('transfers by week WC15+FH16  ', wcfh.weeks.map((x) => x.transfers.length).join(' '));
console.log('transfers by week +BB17+TC18 ', full.weeks.map((x) => x.transfers.length).join(' '));
