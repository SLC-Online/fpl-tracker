// Commit-and-follow backtest: start at GW u with the real squad, commit to a
// wildcard in GW u+k, and play the weeks in between as you would: each week
// re-solve from the squad you'd have by then, with that week's TA projections
// and the wildcard still fixed at GW u+k, and make only that week's moves.
// Each week also solve the no-wildcard plan, so the committed wildcard's
// estimated worth is tracked week by week until it's played.
//
//   node scripts/backtest/wc_follow.mjs [managerId] [decay] [workers] [timeLimit] [onlyChain e.g. 10:2]
import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { loadShared, realState, inputsAt, makePool } from './common.mjs';
import { sellingPrice } from '../../src/lib/purchase-prices.ts';

const [managerId = 403851, decay = 0.85, workers = 8, timeLimit = 600] = process.argv.slice(2, 6).map(Number);
const only = process.argv[6];
const LAST_UPLOAD = 12;
const OUT = `/tmp/wc_follow_${managerId}_d${decay}${only ? '_test' : ''}.jsonl`;
const S = await loadShared();
const run = makePool(workers, timeLimit);

const chains = [];
for (let u = 2; u < LAST_UPLOAD; u++) for (let k = 1; k <= 7 && u + k <= LAST_UPLOAD; k++) chains.push({ u, k });
const done = new Set(existsSync(OUT) ? readFileSync(OUT, 'utf8').trim().split('\n').filter(Boolean).map((l) => { const r = JSON.parse(l); return `${r.u}:${r.k}`; }) : []);
const todo = chains.filter((c) => (only ? `${c.u}:${c.k}` === only : !done.has(`${c.u}:${c.k}`)))
	.sort((a, b) => b.k - a.k);   // longest chains first
console.log(`${todo.length} chains (${done.size} done), ${todo.reduce((s, c) => s + 2 * (c.k + 1), 0)} solves, decay ${decay}, ${workers} at a time -> ${OUT}`);

const t0 = Date.now();
async function chain({ u, k }) {
	let state = await realState(S, managerId, u);
	const steps = [], checks = [];
	for (let j = 0; j <= k; j++) {
		const w = u + j;
		const inp = await inputsAt(S, w, state, decay);
		const [A, B] = await Promise.all([run({ ...inp.req, schedule: { [k - j]: 'wildcard' } }), run({ ...inp.req, schedule: {} })]);
		steps.push({ j, w, gws: inp.gws, pricesAt: inp.pricesAt, ft: state.ft, bank: state.bank, squad: [...state.squadIds],
			A: { status: A.status, objective: A.objective, weeks: A.weeks.map(({ t, chip, points, hits, transfers }) => ({ t, chip, points, hits, transfers })) },
			B: { status: B.status, objective: B.objective, weeks: B.weeks.map(({ t, chip, points, hits }) => ({ t, chip, points, hits })) } });
		if (A.weeks[k - j].chip !== 'wildcard') checks.push(`GW${w}: wildcard not in GW${u + k}`);
		if (j === k) break;
		// Make this week's moves (the committed plan's week-0 transfers).
		const market = (await S.pricesFor(w)).prices;
		const wk = A.weeks[0];
		const squad = new Set(state.squadIds), purchase = new Map(state.purchase);
		let bank = state.bank;
		for (const t of wk.transfers) {
			bank += sellingPrice(purchase.get(t.out), market.get(t.out), S.rules.sellOnFee);
			squad.delete(t.out); purchase.delete(t.out);
			bank -= market.get(t.in); squad.add(t.in); purchase.set(t.in, market.get(t.in));
		}
		// Must agree with the solver's own bookkeeping for that week.
		if (bank !== wk.bank) checks.push(`GW${w}: bank ${bank} vs solver ${wk.bank}`);
		if ([...squad].sort().join() !== [...wk.squad].sort().join()) checks.push(`GW${w}: squad differs from solver's`);
		const ft = Math.min(S.rules.maxBankedFreeTransfers, Math.max(0, state.ft - wk.transfers.length) + 1);
		if (ft !== A.weeks[1].ft) checks.push(`GW${w}: next FT ${ft} vs solver ${A.weeks[1].ft}`);
		state = { u: w + 1, squadIds: [...squad], bank, ft, purchase };
	}
	const r = { u, k, decay, steps, checks };
	appendFileSync(OUT, JSON.stringify(r) + '\n');
	const est = steps.map((s) => (s.A.objective - s.B.objective).toFixed(2)).join(' → ');
	console.log(`[${((Date.now() - t0) / 60000).toFixed(1)} min] GW${u} → wildcard GW${u + k}: worth ${est}${checks.length ? ' | CHECKS: ' + checks.join('; ') : ' | checks ok'}`);
}
await Promise.all(todo.map((c) => chain(c).catch((e) => console.log(`GW${c.u}+${c.k} failed: ${e.message}`))));
console.log(`All done in ${((Date.now() - t0) / 60000).toFixed(1)} min`);
