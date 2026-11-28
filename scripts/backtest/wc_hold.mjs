// Completes commit-and-follow so both paths cover the same 8 weeks:
//  hold: from each start GW u, play by the book with no wildcard, re-solving each week;
//  ext:  continue each committed chain after its wildcard week, re-solving each week.
// Both stop re-solving at the last TA upload (GW12); weeks after that are scored
// from the last plan solved, the same way for both paths.
//   node scripts/backtest/wc_hold.mjs [managerId] [decay] [workers] [timeLimit]
import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { loadShared, realState, inputsAt, makePool, H } from './common.mjs';
import { sellingPrice } from '../../src/lib/purchase-prices.ts';

const [managerId = 403851, decay = 0.85, workers = 8, timeLimit = 900] = process.argv.slice(2).map(Number);
const LAST = 12;
const OUT_HOLD = `/tmp/wc_hold_${managerId}_d${decay}.jsonl`, OUT_EXT = `/tmp/wc_ext_${managerId}_d${decay}.jsonl`;
const S = await loadShared();
const run = makePool(workers, timeLimit);
const follow = readFileSync(`/tmp/wc_follow_${managerId}_d${decay}.jsonl`, 'utf8').trim().split('\n').map(JSON.parse);
const doneOf = (f, key) => new Set(existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => key(JSON.parse(l))) : []);
const doneHold = doneOf(OUT_HOLD, (r) => `${r.u}`), doneExt = doneOf(OUT_EXT, (r) => `${r.u}:${r.k}`);

// Apply a week's moves at that week's deadline prices; FT rule depends on whether it was a wildcard week.
async function applyMoves(state, w, transfers, wildcard) {
	const market = (await S.pricesFor(w)).prices;
	const squad = new Set(state.squadIds), purchase = new Map(state.purchase);
	let bank = state.bank;
	for (const t of transfers) {
		bank += sellingPrice(purchase.get(t.out), market.get(t.out), S.rules.sellOnFee);
		squad.delete(t.out); purchase.delete(t.out);
		bank -= market.get(t.in); squad.add(t.in); purchase.set(t.in, market.get(t.in));
	}
	const ft = wildcard ? state.ft : Math.min(S.rules.maxBankedFreeTransfers, Math.max(0, state.ft - transfers.length) + 1);
	return { u: w + 1, squadIds: [...squad], bank, ft, purchase };
}

// Play weeks fromW..min(LAST, end) by the book (no chips), from `state`.
async function playOn(state, fromW, end) {
	const steps = [], checks = [];
	for (let w = fromW; w <= Math.min(LAST, end); w++) {
		const inp = await inputsAt(S, w, state, decay);
		const A = await run({ ...inp.req, schedule: {} });
		steps.push({ w, gws: inp.gws, ft: state.ft, bank: state.bank, A: { status: A.status, objective: A.objective, weeks: A.weeks.map(({ t, points, hits, transfers }) => ({ t, points, hits, transfers })) } });
		const next = await applyMoves(state, w, A.weeks[0].transfers, false);
		if (next.bank !== A.weeks[0].bank) checks.push(`GW${w}: bank ${next.bank} vs solver ${A.weeks[0].bank}`);
		if (w < Math.min(LAST, end) && next.ft !== A.weeks[1].ft) checks.push(`GW${w}: FT ${next.ft} vs solver ${A.weeks[1].ft}`);
		state = next;
	}
	return { steps, checks };
}

const t0 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t0) / 60000).toFixed(1)} min] ${s}`);
const tasks = [];
for (let u = 2; u < LAST; u++) if (!doneHold.has(`${u}`)) tasks.push((async () => {
	const { steps, checks } = await playOn(await realState(S, managerId, u), u, u + H - 1);
	appendFileSync(OUT_HOLD, JSON.stringify({ u, decay, steps, checks }) + '\n');
	log(`hold GW${u}: ${steps.length} weeks${checks.length ? ' | CHECKS: ' + checks.join('; ') : ' | checks ok'}`);
})());
for (const c of follow) if (!doneExt.has(`${c.u}:${c.k}`)) tasks.push((async () => {
	// Rebuild the committed squad up to and including the wildcard week from the recorded moves.
	let state = await realState(S, managerId, c.u);
	for (const s of c.steps) state = await applyMoves(state, s.w, s.A.weeks[0].transfers, s.j === c.k);
	const wcStep = c.steps[c.k];
	const checks = [];
	if (state.ft !== wcStep.ft) checks.push(`after wildcard FT ${state.ft} vs ${wcStep.ft} before it`);
	const { steps, checks: ch } = await playOn(state, c.u + c.k + 1, c.u + H - 1);
	appendFileSync(OUT_EXT, JSON.stringify({ u: c.u, k: c.k, decay, steps, checks: [...checks, ...ch] }) + '\n');
	log(`ext GW${c.u} → WC GW${c.u + c.k}: ${steps.length} more weeks${checks.length + ch.length ? ' | CHECKS: ' + [...checks, ...ch].join('; ') : ' | checks ok'}`);
})().catch((e) => log(`ext GW${c.u}+${c.k} failed: ${e.message}`)));
log(`${tasks.length} paths to play`);
await Promise.all(tasks);
log('All done');
