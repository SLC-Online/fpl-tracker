// How much of a later wildcard's value does an 8-week across-weeks solve miss,
// and does that depend on squad quality? (Method: WILDCARD_TIMING.md, "Window
// artefact by squad quality".)
//
// For each starting squad at GW u, and each delay k (wildcard in GW u+k):
//   raw:  solve 8 weeks from u with no chips, and with the wildcard at k.
//         raw gain = what the site shows.
//   fair: take the squad the no-chip plan has going into GW u+k (bank, free
//         transfers), and solve 8 weeks from u+k with no chips and with a
//         wildcard now. Every week uses the earliest projections that cover it
//         (published for max(u, week - 7)), so the wildcard gets no newer
//         information than necessary.
//         true value = run-in (weeks u..u+k-1 of the raw wildcard plan minus
//         the raw no-chip plan) + fair gain.
//   artefact factor(k) = raw gain / true value.
// Quality = squad's no-transfer points / points of the wildcard-now plan.
//
//   node scripts/backtest/wc_artefact.mjs [decay=1] [concurrency=2]
// Resumable: finished tasks are kept in the output file and skipped.
import { readFileSync, existsSync, appendFileSync } from 'node:fs';
import { loadShared, realState, makePool, H } from './common.mjs';
import { sellingPrice } from '../../src/lib/purchase-prices.ts';
import { bestXiPoints } from '../../src/lib/solver/fpl-solver.ts';

const DECAY = Number(process.argv[2] ?? 1), CONC = Number(process.argv[3] ?? 2);
const LAST_UPLOAD = 15;                       // latest projections available
const DELAYS = [0, 1, 2, 3, 5, 7];
const RUNS = new URL('../../../fpl_project/bench/backtest_runs/', import.meta.url).pathname;
const OUT = `${RUNS}wc_artefact_d${DECAY}.jsonl`;
const done = new Map(existsSync(OUT) ? readFileSync(OUT, 'utf8').trim().split('\n').filter(Boolean).map((l) => { const r = JSON.parse(l); return [r.key, r]; }) : []);
const S = await loadShared();
const run = makePool(CONC, 1800);
const weights = Array.from({ length: H }, (_, k) => DECAY ** k);

// Solver inputs at GW w where week g's projections come from the upload for max(from, g - 7).
async function inputsMixed(w, state, from) {
	const market = await S.pricesFor(w);
	const ups = Array.from({ length: H }, (_, t) => Math.max(from, w + t - (H - 1)));
	const maps = await Promise.all([...new Set(ups)].map(async (u) => [u, await S.projectionsFor(u)]));
	const byUp = new Map(maps);
	const owned = new Set(state.squadIds);
	const players = [];
	for (const [id, e] of S.elements) {
		const proj = ups.map((u, t) => byUp.get(u).get(id)?.[w + t - u] ?? 0);
		const has = ups.some((u) => byUp.get(u).has(id));
		if (!has && !owned.has(id)) continue;
		const cost = market.prices.get(id);
		if (cost === undefined) { if (owned.has(id)) throw new Error(`GW${w}: no price for owned ${id}`); continue; }
		players.push({ id, pos: e.element_type, team: e.team, cost, sell: owned.has(id) ? sellingPrice(state.purchase.get(id), cost, S.rules.sellOnFee) : undefined, proj, hasProj: has });
	}
	return { players, squadIds: state.squadIds, bank: state.bank, freeTransfers: state.ft, weights, rules: S.rules };
}
const noTransfer = (req) => {
	const by = new Map(req.players.map((p) => [p.id, p]));
	const sq = req.squadIds.map((id) => by.get(id));
	return weights.reduce((s, w, t) => s + w * bestXiPoints(sq, t), 0);
};
const net = (r) => r.weeks.map((w) => w.points - w.hits);

// ─── Starting squads ────────────────────────────────────────────────────────
// Real managers' squads with quality >= 85% (graded at 0.85 by quality_grade.mjs),
// spread across quality, at most 3 per manager; plus best-from-scratch squads
// picked j weeks earlier and held, to reach 90-100%.
const graded = readFileSync(`${RUNS}main/quality_085.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
	.map((r) => ({ m: r.m, u: r.u, q: r.noTransfer / r.obj['0'].v })).filter((r) => r.q >= 0.85 && r.u <= 14).sort((a, b) => a.q - b.q);
const real = [];
const perManager = new Map();
for (let i = 0; i < graded.length && real.length < 24; i += Math.max(1, Math.floor(graded.length / 30))) {
	const r = graded[i];
	if ((perManager.get(r.m) ?? 0) >= 3) continue;
	perManager.set(r.m, (perManager.get(r.m) ?? 0) + 1);
	real.push({ kind: 'real', m: r.m, u: r.u });
}
const built = [];
for (const u of [3, 5, 7, 9, 11, 13]) for (const j of [1, 3]) built.push({ kind: 'held', u, j });
const squads = [...real, ...built];
console.log(`${squads.length} starting squads (${real.length} real, ${built.length} held best-from-scratch)`);

async function startState(sq) {
	if (sq.kind === 'real') return realState(S, sq.m, sq.u);
	const key = `pick:${sq.u - sq.j}`;
	let r = done.get(key)?.r;
	if (!r) {
		const req = await inputsMixed(sq.u - sq.j, { squadIds: [], bank: 1000, ft: 0, purchase: new Map() }, sq.u - sq.j);
		r = await run({ ...req, schedule: { 0: 'wildcard' } });
		const rec = { key, r: { squad: r.weeks[0].squad, bank: r.weeks[0].bank } };
		appendFileSync(OUT, JSON.stringify(rec) + '\n'); done.set(key, rec); r = rec.r;
	}
	const m = (await S.pricesFor(sq.u - sq.j)).prices;
	return { squadIds: r.squad, bank: r.bank, ft: 1, purchase: new Map(r.squad.map((id) => [id, m.get(id)])) };
}
async function task(key, fn) {
	if (done.has(key)) return done.get(key).r;
	const r = await fn();
	const rec = { key, r };
	appendFileSync(OUT, JSON.stringify(rec) + '\n'); done.set(key, rec);
	return r;
}
const slim = (r) => ({ status: r.status, objective: r.objective, net: net(r), weeks: r.weeks.map((w) => ({ squad: w.squad, bank: w.bank, ft: w.ft })) });

// Two squads at a time, so results (and any problem) show up early rather than all at the end.
let nextSquad = 0;
const doSquad = async (sq) => {
	const id = sq.kind === 'real' ? `real:${sq.m}:${sq.u}` : `held:${sq.u}:${sq.j}`;
	try {
		const state = await startState(sq);
		const req = await inputsMixed(sq.u, state, sq.u);
		const ks = DELAYS.filter((k) => sq.u + k <= LAST_UPLOAD);
		const base = await task(`${id}:base`, async () => slim(await run({ ...req, schedule: {} })));
		const raw = Object.fromEntries(await Promise.all(ks.map(async (k) => [k, await task(`${id}:wc${k}`, async () => slim(await run({ ...req, schedule: { [k]: 'wildcard' } })))])));
		const fair = Object.fromEntries(await Promise.all(ks.filter((k) => k > 0).map(async (k) => {
			// The no-chip plan's position going into week k.
			const prev = base.weeks[k - 1];
			const bought = new Set(prev.squad.filter((p) => !state.squadIds.includes(p)));
			const m0 = (await S.pricesFor(sq.u)).prices;
			const st = { squadIds: prev.squad, bank: prev.bank, ft: base.weeks[k].ft, purchase: new Map(prev.squad.map((p) => [p, bought.has(p) ? m0.get(p) : state.purchase.get(p)])) };
			const reqK = await inputsMixed(sq.u + k, st, sq.u);
			const b = await task(`${id}:fair${k}:base`, async () => slim(await run({ ...reqK, schedule: {} })));
			const w = await task(`${id}:fair${k}:wc`, async () => slim(await run({ ...reqK, schedule: { 0: 'wildcard' } })));
			return [k, { base: b.objective, wc: w.objective, proven: b.status === 'Optimal' && w.status === 'Optimal' }];
		})));
		const summary = {
			id, kind: sq.kind, u: sq.u, quality: noTransfer(req) / raw[0].objective,
			proven: [base, ...Object.values(raw)].every((x) => x.status === 'Optimal') && Object.values(fair).every((f) => f.proven),
			raw: Object.fromEntries(ks.map((k) => [k, raw[k].objective - base.objective])),
			runIn: Object.fromEntries(ks.map((k) => [k, raw[k].net.slice(0, k).reduce((s, v, t) => s + weights[t] * (v - base.net[t]), 0)])),
			fair: Object.fromEntries(ks.filter((k) => k > 0).map((k) => [k, DECAY ** k * (fair[k].wc - fair[k].base)]))
		};
		appendFileSync(OUT, JSON.stringify({ key: `${id}:summary`, r: summary }) + '\n');
		const f = ks.filter((k) => k > 0).map((k) => `+${k} ${(summary.raw[k] / (summary.runIn[k] + summary.fair[k])).toFixed(2)}`).join(' ');
		console.log(`${id} quality ${(100 * summary.quality).toFixed(1)}% | now ${summary.raw[0].toFixed(2)} | factor ${f}`);
	} catch (e) {
		console.log(`${id} failed: ${e.message.slice(0, 120)}`);
	}
};
await Promise.all(Array.from({ length: 2 }, async () => { while (nextSquad < squads.length) await doSquad(squads[nextSquad++]); }));
console.log('done');
