// Wildcard-timing backtest, pilot: one manager.
//
// For each past gameweek u with TA projections (uploaded_for_gw = u, GW u..u+7),
// rebuild the manager's position going into GW u exactly as it was (squad,
// bank, free transfers, selling prices, market prices at that deadline), then
// run the across-weeks solver 9 times: no wildcard, and a wildcard 0..7 weeks
// out. Same settings as the site (8 weeks, decay 0.85, no other chips).
//
// Output: one JSON line per solve in the results file, so a stopped run keeps
// what it finished.
//
//   node scripts/backtest/wc_curve.mjs [managerId=403851] [workers=8] [timeLimit=360] [from=2] [to=12]

import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { replayPurchasePrices, makePriceAt, sellingPrice } from '../../src/lib/purchase-prices.ts';
import { freeTransfersAfter } from '../../src/lib/free-transfers.ts';
import { rulesFromBootstrap } from '../../src/lib/solver/fpl-solver.ts';
import { PIN, pinnedProjections } from './common.mjs';

const [managerId = 403851, workers = 8, timeLimit = 360, from = 2, to = 12, DECAY = 0.85] = process.argv.slice(2).map(Number);
const H = 8;
// 0.85 keeps the original file name (the first pilot run).
const OUT = DECAY === 0.85 ? `/tmp/wc_curve_${managerId}.jsonl` : `/tmp/wc_curve_${managerId}_d${DECAY}.jsonl`;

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
const fpl = async (p) => { for (let a = 0; a < 8; a++) { try { const r = await fetch(`https://fantasy.premierleague.com/api/${p}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60000) }); if (r.ok) return r.json(); } catch {} await new Promise((s) => setTimeout(s, 3000 * (a + 1))); } throw new Error(p); };

// ─── Shared data ─────────────────────────────────────────────────────────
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

// Market prices at a deadline: the last snapshot with prices before it.
async function pricesBefore(iso) {
	const s = [...snaps].filter((x) => x.hasPrices && new Date(x.timestamp) < new Date(iso)).pop();
	if (!s) return null;
	const rows = await sbAll(`player_snapshots?select=element_id,now_cost&snapshot_id=eq.${s.snapshot_id}&order=element_id`);
	return { at: s.timestamp, prices: new Map(rows.map((r) => [r.element_id, r.now_cost])) };
}

// ─── The manager ─────────────────────────────────────────────────────────
const entry = await fpl(`entry/${managerId}/`);
const hist = await fpl(`entry/${managerId}/history/`);
const transfers = await fpl(`entry/${managerId}/transfers/`);
const firstPicks = (await fpl(`entry/${managerId}/event/${entry.started_event}/picks/`)).picks.map((p) => p.element);

const jobs = [];
const states = {};
for (let u = from; u <= to; u++) {
	if (u <= entry.started_event) continue;
	const picks = await fpl(`entry/${managerId}/event/${u - 1}/picks/`);
	if (picks.active_chip === 'freehit') { console.log(`GW${u}: previous week was a Free Hit, skipping`); continue; }
	const squadIds = picks.picks.map((p) => p.element);
	const bank = picks.entry_history.bank;
	const ft = freeTransfersAfter(hist.current, hist.chips, u);
	const chipsBefore = hist.chips.filter((c) => c.event < u);
	if (chipsBefore.some((c) => c.name === 'wildcard' && c.event <= 19)) { console.log(`GW${u}: first wildcard already used, skipping`); continue; }

	// Purchase prices as of the end of GW u-1, checked against FPL's figures.
	const rp = replayPurchasePrices({
		startedEvent: entry.started_event, joinedTime: entry.joined_time,
		firstDeadline: deadline.get(1), startedDeadline: deadline.get(entry.started_event),
		firstPicks, currentPicks: squadIds, currentEvent: u - 1,
		transfers: transfers.filter((t) => t.event <= u - 1), chips: chipsBefore,
		bankByEvent: new Map(hist.current.filter((h) => h.event <= u - 1).map((h) => [h.event, h.bank])),
		priceAt, pricesBetween, sellOnFee: rules.sellOnFee
	});
	const market = await pricesBefore(PIN[u]?.pricesBefore ?? deadline.get(u));
	if (!rp.verified || !market) { console.log(`GW${u}: can't rebuild exactly (${rp.problems.slice(0, 2).join('; ') || 'no prices'}), skipping`); continue; }

	// TA projections as uploaded for GW u.
	const gws = Array.from({ length: H }, (_, i) => u + i);
	let byId;
	if (PIN[u]) byId = pinnedProjections(u);
	else {
		const proj = await sbAll(`final_projections?select=element_id,gameweek,expected_points&uploaded_for_gw=eq.${u}&gameweek=gte.${u}&gameweek=lte.${u + H - 1}&order=element_id,gameweek`);
		byId = new Map();
		for (const r of proj) { if (!byId.has(r.element_id)) byId.set(r.element_id, new Array(H).fill(0)); byId.get(r.element_id)[r.gameweek - u] = r.expected_points ?? 0; }
	}
	const owned = new Set(squadIds);
	const players = [];
	for (const [id, e] of elements) {
		const has = byId.has(id);
		if (!has && !owned.has(id)) continue;
		const cost = market.prices.get(id);
		if (cost === undefined) continue;   // not in the game yet at that deadline
		players.push({
			id, pos: e.element_type, team: e.team, cost,
			sell: owned.has(id) ? sellingPrice(rp.purchase.get(id), cost, rules.sellOnFee) : undefined,
			proj: byId.get(id) ?? new Array(H).fill(0), hasProj: has
		});
	}
	if (squadIds.some((id) => !players.find((p) => p.id === id))) { console.log(`GW${u}: squad player missing, skipping`); continue; }
	states[u] = { u, gws, bank, ft, squadIds, pricesAt: market.at, players: players.length };
	const base = { players, squadIds, bank, freeTransfers: ft, weights: gws.map((_, i) => DECAY ** i), rules, timeLimitSeconds: timeLimit };
	jobs.push({ u, wcOffset: null, req: { ...base, schedule: {} } });
	for (let k = 0; k < H; k++) if (u + k <= 19) jobs.push({ u, wcOffset: k, req: { ...base, schedule: { [k]: 'wildcard' } } });
	console.log(`GW${u}: squad rebuilt (bank ${bank}, ${ft} FT, prices at ${market.at.slice(0, 16)}), ${players.length} players`);
}
writeFileSync(OUT.replace('.jsonl', '_states.json'), JSON.stringify(states, null, 1));
console.log(`decay ${DECAY}`);

// Skip solves already in the results file (resume).
// Done = proven optimal (RETRY=1) or any result. Re-runs append; readers take the last line per solve.
const done = new Set(existsSync(OUT) ? readFileSync(OUT, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => !process.env.RETRY || r.status === 'Optimal').map((r) => `${r.u}:${r.wcOffset}`) : []);
// Today's starting week first: it should reproduce the site.
const queue = jobs.filter((j) => !done.has(`${j.u}:${j.wcOffset}`)).sort((a, b) => (b.u === to) - (a.u === to) || a.u - b.u);
console.log(`\n${queue.length} solves to run (${done.size} already done), ${workers} at a time, results -> ${OUT}`);

if (process.env.DUMP) { const j = jobs.find((x) => `${x.u}:${x.wcOffset}` === process.env.DUMP); writeFileSync('/tmp/job.json', JSON.stringify(j)); process.exit(0); }
if (workers === 0) process.exit(0);   // preparation check only
// One process per solve: re-using one HiGHS instance across solves, several
// to a process, slowed solves by 10x or more (measured), so each gets its own.
const t0 = Date.now();
let finished = 0;
mkdirSync('/tmp/wc_jobs', { recursive: true });
await new Promise((resolve) => {
	let live = 0;
	const next = () => {
		const job = queue.shift();
		if (!job) { if (live === 0) resolve(); return; }
		live++;
		const f = `/tmp/wc_jobs/curve_${managerId}_d${DECAY}_${job.u}_${job.wcOffset}_${process.pid}.json`;   // unique per run: concurrent runs must not share job files
		writeFileSync(f, JSON.stringify(job));
		execFile('node', [new URL('./wc_solve.mjs', import.meta.url).pathname, f], { maxBuffer: 64 << 20, timeout: (timeLimit + 120) * 1000, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {   // HiGHS can overrun its own limit
			live--;
			if (err) console.log(`GW${job.u} ${job.wcOffset} failed: ${(stderr || err.message).slice(0, 200)}`);
			else {
				const r = JSON.parse(stdout);
				appendFileSync(OUT, JSON.stringify(r) + '\n');
				finished++;
				console.log(`[${((Date.now() - t0) / 60000).toFixed(1)} min] ${finished} done: GW${r.u} ${r.wcOffset === null ? 'no WC' : `WC +${r.wcOffset}`} ${r.status} ${r.objective.toFixed(3)} in ${r.seconds.toFixed(0)}s`);
			}
			next();
		});
	};
	for (let i = 0; i < workers; i++) next();
});
console.log(`All done in ${((Date.now() - t0) / 60000).toFixed(1)} min`);
