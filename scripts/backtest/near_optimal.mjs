// Near-optimal squad chain: GW1 best squad from scratch; then for each GW u,
// start from the squad that was optimal for GW u-1, solve no chips and a
// wildcard 0..7 weeks ahead, record (wildcard - no chips), then play the
// wildcard now and carry that squad into GW u+1.
import { appendFileSync, writeFileSync } from 'node:fs';
import { loadShared, inputsAt, makePool, H } from './common.mjs';
const DECAY = Number(process.argv[2] ?? 0.85), MAXU = Number(process.argv[3] ?? 99), CONC = Number(process.argv[4] ?? 8);
const OUT = new URL(`../../../fpl_project/bench/backtest_runs/near_optimal_weekly_d${DECAY}.jsonl`, import.meta.url).pathname;
writeFileSync(OUT, '');
const S = await loadShared();
const run = makePool(CONC, 1800);
const now = Date.now();
const lastGw = Math.max(...S.bs.events.filter((e) => new Date(e.deadline_time).getTime() < now).map((e) => e.id));
const own = async (u, squad, bank, ft) => {
	const m = (await S.pricesFor(u)).prices;
	return { squadIds: squad, bank, ft, purchase: new Map(squad.map((id) => [id, m.get(id)])) };
};
// GW1: best squad from scratch.
let inp = await inputsAt(S, 1, { squadIds: [], bank: 1000, ft: 0, purchase: new Map() }, DECAY);
let r = await run({ ...inp.req, schedule: { 0: 'wildcard' } });
let state = await own(1, r.weeks[0].squad, r.weeks[0].bank, 1);
console.log(`GW1 squad picked (${r.status}), bank ${state.bank}`);
for (let u = 2; u <= Math.min(lastGw, MAXU); u++) {
	inp = await inputsAt(S, u, state, DECAY);
	const offs = [...Array(H).keys()].filter((k) => u + k <= 19);
	const [base, ...wc] = await Promise.all([run({ ...inp.req, schedule: {} }), ...offs.map((k) => run({ ...inp.req, schedule: { [k]: 'wildcard' } }))]);
	const gains = Object.fromEntries(offs.map((k, i) => [k, wc[i].objective - base.objective]));
	const proven = [base, ...wc].every((x) => x.status === 'Optimal');
	// Week-by-week points (after hits) of the no-chip plan and of each wildcard option, for building the curve from its parts.
	const wk = (x) => x.weeks.map((w) => w.points - w.hits);
	appendFileSync(OUT, JSON.stringify({ u, gains, proven, base: wk(base), wc: Object.fromEntries(offs.map((k, i) => [k, wk(wc[i])])) }) + '\n');
	console.log(`GW${u}: now gain ${gains[0].toFixed(2)} | ratios ` + offs.map((k) => (gains[k] / gains[0]).toFixed(2)).join(' ') + (proven ? '' : ' (not all proven)'));
	// Play the wildcard now: its squad, optimal for GW u, starts GW u+1. Free transfers kept (1).
	const w0 = wc[0].weeks[0];
	state = await own(u, w0.squad, w0.bank, state.ft);
}
console.log('done');
