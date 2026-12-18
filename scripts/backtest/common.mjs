// Shared set-up for the wildcard backtests: price history, a manager's real
// position going into a gameweek, solver inputs for any (possibly
// hypothetical) squad, and a pool that runs each solve in its own process.
// Position-rebuilding code is the same as in wc_curve.mjs (checked against
// FPL's banks, free transfers, sale prices and deadlines).

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { replayPurchasePrices, makePriceAt, sellingPrice } from '../../src/lib/purchase-prices.ts';
import { freeTransfersAfter } from '../../src/lib/free-transfers.ts';
import { rulesFromBootstrap } from '../../src/lib/solver/fpl-solver.ts';

export const H = 8;

// Weeks whose deadline hadn't passed when the backtest ran: TA kept updating
// their projections and prices kept moving, so they're frozen to one version
// for every run. GW12: TA's projections from before the 27 Nov update, prices
// from the 26 Nov 15:07 snapshot (what commit-and-follow used).
export const PIN = process.env.BACKTEST_NO_PIN ? {} : { 12: { pricesBefore: '2026-11-26T15:10:00Z', projections: new URL('./pin_gw12_projections.json', import.meta.url) } };
export function pinnedProjections(u) {
	const j = JSON.parse(readFileSync(PIN[u].projections, 'utf8'));
	return new Map(j.req.players.filter((p) => p.hasProj).map((p) => [p.id, p.proj]));
}
const env = Object.fromEntries(readFileSync(new URL('../../../fpl_project/.env', import.meta.url), 'utf8').split('\n').filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')]; }));
// Retries: a dropped connection (e.g. the laptop sleeping) used to crash a whole run.
const sb = async (q) => {
	for (let a = 0; ; a++) {
		try {
			const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${q}`, { headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` }, signal: AbortSignal.timeout(60000) });
			if (!r.ok) throw new Error(`${q}: ${r.status}`);
			return await r.json();
		} catch (e) { if (a >= 8) throw e; await new Promise((s) => setTimeout(s, 5000 * (a + 1))); }
	}
};
const sbAll = async (q) => { const out = []; for (let off = 0; ; off += 1000) { const rows = await sb(`${q}&offset=${off}&limit=1000`); out.push(...rows); if (rows.length < 1000) return out; } };
const UA = 'Mozilla/5.0 (Macintosh) Chrome/126';
// Past-gameweek FPL data never changes, so each GET is fetched once per process.
const fplCache = new Map();
export const fpl = (p) => { if (!fplCache.has(p)) fplCache.set(p, fplRaw(p).catch((e) => { fplCache.delete(p); throw e; })); return fplCache.get(p); };
const fplRaw = async (p) => { for (let a = 0; a < 8; a++) { try { const r = await fetch(`https://fantasy.premierleague.com/api/${p}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60000) }); if (r.ok) return r.json(); } catch {} await new Promise((s) => setTimeout(s, 3000 * (a + 1))); } throw new Error(p); };

export async function loadShared() {
	const bs = await fpl('bootstrap-static/');
	const rules = rulesFromBootstrap(bs);
	const elements = new Map(bs.elements.map((e) => [e.id, e]));
	const deadline = new Map(bs.events.map((e) => [e.id, e.deadline_time]));
	const startPrice = new Map(bs.elements.map((e) => [e.id, e.now_cost - e.cost_change_start]));
	const changes = await sbAll('price_changes?select=element_id,change,snapshot_id&order=id');
	const snaps = await sbAll('snapshots?select=snapshot_id,timestamp&order=snapshot_id');
	const withRows = new Set((await sbAll('player_snapshots?select=snapshot_id&element_id=eq.1&order=snapshot_id')).map((r) => r.snapshot_id));
	for (const s of snaps) s.hasPrices = withRows.has(s.snapshot_id);
	const { priceAt, pricesBetween } = makePriceAt(startPrice, changes, snaps);
	const S0 = 'season start';
	const priceCache = new Map(), projCache = new Map();
	// Market prices at GW u's deadline: the last snapshot with prices before it.
	function pricesFor(u) {
		if (!priceCache.has(u)) priceCache.set(u, (async () => {
			const cut = PIN[u]?.pricesBefore ?? deadline.get(u);
			const s = snaps.filter((x) => x.hasPrices && new Date(x.timestamp) < new Date(cut)).pop();
			// Before our first snapshot (GW1): season-start prices, which can't change before the GW1 deadline.
			if (!s) return { at: S0, prices: new Map(startPrice) };
			const rows = await sbAll(`player_snapshots?select=element_id,now_cost&snapshot_id=eq.${s.snapshot_id}&order=element_id`);
			return { at: s.timestamp, prices: new Map(rows.map((r) => [r.element_id, r.now_cost])) };
		})());
		return priceCache.get(u);
	}
	// TA projections uploaded for GW u: proj[k] = GW u+k.
	// Sorted by player AND gameweek: sorting by player alone let page
	// boundaries skip or repeat rows at random (measured: up to 2 of ~3,400
	// lost per fetch). The promise is cached so concurrent callers share one fetch.
	function projectionsFor(u) {
		if (!projCache.has(u) && PIN[u]) projCache.set(u, Promise.resolve(pinnedProjections(u)));
		if (!projCache.has(u)) projCache.set(u, (async () => {
			const rows = await sbAll(`final_projections?select=element_id,gameweek,expected_points&uploaded_for_gw=eq.${u}&gameweek=gte.${u}&gameweek=lte.${u + H - 1}&order=element_id,gameweek`);
			const m = new Map();
			for (const r of rows) { if (!m.has(r.element_id)) m.set(r.element_id, new Array(H).fill(0)); m.get(r.element_id)[r.gameweek - u] = r.expected_points ?? 0; }
			return m;
		})());
		return projCache.get(u);
	}
	return { bs, rules, elements, deadline, priceAt, pricesBetween, pricesFor, projectionsFor };
}

/** The manager's real position going into GW u (squad, bank, FTs, purchase prices). */
export async function realState(S, managerId, u) {
	const entry = await fpl(`entry/${managerId}/`);
	const hist = await fpl(`entry/${managerId}/history/`);
	const transfers = await fpl(`entry/${managerId}/transfers/`);
	const firstPicks = (await fpl(`entry/${managerId}/event/${entry.started_event}/picks/`)).picks.map((p) => p.element);
	let picks = await fpl(`entry/${managerId}/event/${u - 1}/picks/`);
	// After a Free Hit the real squad comes back: plan from the week before it
	// (as the site's /api/squad does). Using the Free Hit squad was a bug.
	if (picks.active_chip === 'freehit' && u - 2 >= entry.started_event) picks = await fpl(`entry/${managerId}/event/${u - 2}/picks/`);
	const squadIds = picks.picks.map((p) => p.element);
	const chipsBefore = hist.chips.filter((c) => c.event < u);
	const rp = replayPurchasePrices({
		startedEvent: entry.started_event, joinedTime: entry.joined_time,
		firstDeadline: S.deadline.get(1), startedDeadline: S.deadline.get(entry.started_event),
		firstPicks, currentPicks: squadIds, currentEvent: picks.entry_history.event,
		transfers: transfers.filter((t) => t.event <= u - 1), chips: chipsBefore,
		bankByEvent: new Map(hist.current.filter((h) => h.event <= u - 1).map((h) => [h.event, h.bank])),
		priceAt: S.priceAt, pricesBetween: S.pricesBetween, sellOnFee: S.rules.sellOnFee
	});
	if (!rp.verified) throw new Error(`GW${u}: purchase prices not verified: ${rp.problems.join('; ')}`);
	return { u, squadIds, bank: picks.entry_history.bank, ft: freeTransfersAfter(hist.current, hist.chips, u), purchase: new Map(squadIds.map((id) => [id, rp.purchase.get(id)])) };
}

/** Solver inputs at GW w for a squad (real or hypothetical) with known purchase prices. */
export async function inputsAt(S, w, state, decay) {
	const market = await S.pricesFor(w);
	const proj = await S.projectionsFor(w);
	const owned = new Set(state.squadIds);
	const players = [];
	for (const [id, e] of S.elements) {
		const has = proj.has(id);
		if (!has && !owned.has(id)) continue;
		const cost = market.prices.get(id);
		if (cost === undefined) { if (owned.has(id)) throw new Error(`GW${w}: no price for owned ${id}`); continue; }
		players.push({
			id, pos: e.element_type, team: e.team, cost,
			sell: owned.has(id) ? sellingPrice(state.purchase.get(id), cost, S.rules.sellOnFee) : undefined,
			proj: proj.get(id) ?? new Array(H).fill(0), hasProj: has
		});
	}
	return {
		gws: Array.from({ length: H }, (_, k) => w + k), pricesAt: market.at,
		req: { players, squadIds: state.squadIds, bank: state.bank, freeTransfers: state.ft, weights: Array.from({ length: H }, (_, k) => decay ** k), rules: S.rules }
	};
}

/** Run solves in separate processes, at most n at once. */
export function makePool(n, timeLimit) {
	let live = 0; const waiting = [];
	mkdirSync('/tmp/wc_jobs', { recursive: true });
	let seq = 0;
	// HiGHS (wasm) occasionally aborts on a solve; it succeeds on a retry.
	const run = (req, opts, tries = 3) => once(req, opts).catch((e) => (tries > 1 && !/timed out|SIGKILL/.test(e.message) ? run(req, opts, tries - 1) : Promise.reject(e)));
	const once = (req, opts) => new Promise((resolve, reject) => {
		const go = () => {
			live++;
			const f = `/tmp/wc_jobs/follow_${process.pid}_${seq++}.json`;
			writeFileSync(f, JSON.stringify({ u: 0, wcOffset: 0, opts, req: { ...req, timeLimitSeconds: timeLimit } }));
			// HiGHS doesn't always stop at its time limit (one solve ran 2.5 h on a 20-min limit), so enforce it here too.
			execFile('node', [new URL('./wc_solve_pts.mjs', import.meta.url).pathname, f], { maxBuffer: 64 << 20, timeout: (timeLimit + 120) * 1000, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
				live--;
				if (waiting.length) waiting.shift()();
				if (err) reject(new Error((stderr || err.message).slice(0, 300)));
				else resolve(JSON.parse(stdout));
			});
		};
		if (live < n) go(); else waiting.push(go);
	});
	return run;
}
