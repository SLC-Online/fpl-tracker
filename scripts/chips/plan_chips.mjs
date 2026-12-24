// Best weeks for a manager's remaining first-half chips (all must be played
// by GW19, one a week), from the live squad and the latest TA projections.
// Rerun when TA publishes new numbers: it always plans from the next deadline.
//
//   node scripts/chips/plan_chips.mjs <manager> [decay=1] [concurrency=3] [--keep=Haaland,Saka] [--avoid=Name]
//   --keep:  players in the squad never sold (a Free Hit may leave them out)
//   --avoid: players never bought (Free Hit squads included)
//
// Chip weeks are chosen at decay 1 by default: every week counts the same,
// so neither a chip's points nor the cost of preparing for it (a bench built
// for a Bench Boost, say) is discounted. Counting the chip undecayed but its
// preparation decayed tilts plans towards late chips, so that isn't done.
// The Wildcard's gain over the same plan without it is divided by the
// wildcard timing factor (src/lib/solver/wildcard-timing.ts), so a later
// wildcard isn't penalised for payback that falls outside the window. At a
// decay below 1, the Free Hit's gain is also divided by its week's weight.
//
// Steps:
//  A. Every placement of the Wildcard and Free Hit (fixed weeks, solved
//     exactly), plus the same plans without each, for the adjustments.
//  B. For each, a quick estimate: the best Bench Boost / Triple Captain weeks
//     read off the plan (bench and captain points). Shown for reference only:
//     it undervalues a Bench Boost after a Wildcard, which the solver builds
//     a bench for (403851, GW15: read-off picked BB15; the solver BB19, +4).
//  C. Every placement re-solved with the solver placing Bench Boost and
//     Triple Captain itself. Final ranking.
// Writes fpl_project/bench/chip_plans/<manager>_GW<u>.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadShared, realState, inputsAt, makePool, fpl, H } from '../backtest/common.mjs';
import { bestXiDetail } from '../../src/lib/solver/fpl-solver.ts';
import { wildcardFactor, wildcardTimingApplies } from '../../src/lib/solver/wildcard-timing.ts';

const flags = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => a.slice(2).split('=')));
const [manager, decayArg = '1', concArg = '3'] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const DECAY = Number(decayArg), LAST = 19;
const S = await loadShared();
const u = S.bs.events.find((e) => e.is_next)?.id;
if (!u) throw new Error('No upcoming gameweek');
const state = await realState(S, +manager, u);
const hist = await fpl(`entry/${manager}/history/`);
const used = new Set(hist.chips.filter((c) => c.event <= LAST).map((c) => c.name));
const chips = ['wildcard', 'freehit', 'bboost', '3xc'].filter((c) => !used.has(c));
const weeks = Array.from({ length: Math.max(0, LAST - u + 1) }, (_, t) => t).filter((t) => t < H);
if (chips.length > weeks.length) throw new Error(`${chips.length} chips but only ${weeks.length} weeks left`);
const { req: plain, gws } = await inputsAt(S, u, state, DECAY);
const find = (name, pool) => { const id = pool.find((i) => S.elements.get(i)?.web_name.toLowerCase() === name.toLowerCase()); if (!id) throw new Error(`No player called ${name}`); return id; };
const keepNames = (flags.keep ?? '').split(',').filter(Boolean), avoidNames = (flags.avoid ?? '').split(',').filter(Boolean);
const allWeeks = Array.from({ length: H }, (_, t) => t);
const req = {
	...plain,
	playerRules: [
		...keepNames.map((n) => ({ id: find(n, [...S.elements.keys()]), verb: 'keep', weeks: allWeeks, freeHit: false })),
		...avoidNames.map((n) => ({ id: find(n, [...S.elements.keys()]), verb: 'avoid', weeks: allWeeks, freeHit: true }))
	]
};
const run = makePool(+concArg, 1200);
const tag = { wildcard: 'WC', freehit: 'FH', bboost: 'BB', '3xc': 'TC' };
const label = (s) => Object.entries(s).sort((a, b) => a[0] - b[0]).map(([t, c]) => `${tag[c]}${gws[t]}`).join(' ') || 'no chips';
const w = req.weights;
const byId = new Map(req.players.map((p) => [p.id, p]));
console.log(`Manager ${manager}, planning from GW${u} (projections for GW${u}–${u + H - 1}), decay ${DECAY}. Chips to play by GW${LAST}: ${chips.map((c) => tag[c]).join(', ')}${keepNames.length ? `. Never sold: ${keepNames.join(', ')}` : ''}${avoidNames.length ? `. Never bought: ${avoidNames.join(', ')}` : ''}`);

// ─── A. Wildcard / Free Hit placements and their references ────────────────
const structural = chips.filter((c) => c === 'wildcard' || c === 'freehit');
const oneWeek = chips.filter((c) => c === 'bboost' || c === '3xc');
const placements = (list, free) => {
	if (!list.length) return [{}];
	const [c, ...rest] = list;
	return free.flatMap((t) => placements(rest, free.filter((x) => x !== t)).map((p) => ({ [t]: c, ...p })));
};
const subsets = (list) => list.reduce((acc, c) => acc.concat(acc.map((s) => [...s, c])), [[]]);
const schedA = new Map();
for (const sub of subsets(structural)) for (const p of placements(sub, weeks)) {
	// No back-to-back Free Hits can't arise (one Free Hit); one chip a week holds by construction.
	schedA.set(label(p), p);
}
const t0 = Date.now();
const solved = new Map();
await Promise.all([...schedA].map(async ([k, s]) => {
	const r = await run({ ...req, schedule: s });
	solved.set(k, { schedule: s, r });
	console.log(`  A ${k.padEnd(14)} ${r.status.padEnd(18)} ${r.objective.toFixed(2)}  (${((Date.now() - t0) / 60000).toFixed(1)} min)`);
}));

// ─── B. Bench Boost / Triple Captain read off each full placement ──────────
const full = [...solved.values()].filter(({ schedule }) => Object.keys(schedule).length === structural.length);
const noChips = solved.get('no chips').r.objective;
const without = (s, chip) => solved.get(label(Object.fromEntries(Object.entries(s).filter(([, c]) => c !== chip))))?.r.objective;
function adjustments(s, obj) {
	let extra = 0;
	const parts = {};
	for (const [tS, c] of Object.entries(s)) {
		const t = +tS;
		if (c !== 'wildcard' && c !== 'freehit') continue;
		const gain = obj - without(s, c);
		const f = c === 'wildcard' ? (wildcardTimingApplies(H, DECAY) ? wildcardFactor(t, DECAY) : 1) : w[t];
		parts[c] = { week: gws[t], raw: gain, adjusted: gain / f };
		extra += gain / f - gain;
	}
	return { extra, parts };
}
const chipValue = (r, t, c) => {
	const sq = r.weeks[t].squad.map((id) => byId.get(id));
	const d = bestXiDetail(sq, t, req.rules.captainMultiplier);
	return c === 'bboost' ? d.bench.reduce((a, id) => a + (byId.get(id).proj[t] ?? 0), 0) : byId.get(d.captain).proj[t] ?? 0;
};
const candidates = full.map(({ schedule, r }) => {
	const free = weeks.filter((t) => !(t in schedule));
	const opts = placements(oneWeek, free).map((p) => ({ p, v: Object.entries(p).reduce((a, [t, c]) => a + chipValue(r, +t, c), 0) }));
	opts.sort((a, b) => b.v - a.v);
	const best = opts[0] ?? { p: {}, v: 0 };
	const adj = adjustments(schedule, r.objective);
	return { schedule, structuralObj: r.objective, oneWeek: best.p, estimate: r.objective + adj.extra + best.v, adj };
}).sort((a, b) => b.estimate - a.estimate);
console.log('\n  B quick estimates (Bench Boost / Triple Captain read off each plan; reference only):');
for (const c of candidates) console.log(`    ${label({ ...c.schedule, ...c.oneWeek }).padEnd(22)} ${c.estimate.toFixed(2)}`);

const nm = (id) => S.elements.get(id)?.web_name ?? `#${id}`;
const POS = { 1: 'GK', 2: 'DEF', 3: 'MID', 4: 'FWD' };
// One week of a plan, in full: moves, the XI, captain, bench (and a Free Hit's whole squad).
const describeWeek = (x) => {
	const bench = x.squad.filter((id) => !x.starters.includes(id));
	const byPos = (ids) => [...ids].sort((a, b) => S.elements.get(a).element_type - S.elements.get(b).element_type);
	return {
		gw: gws[x.t], chip: x.chip, hits: x.hits, points: x.points,
		transfers: x.transfers.map((m) => ({ out: nm(m.out), in: nm(m.in) })),
		captain: nm(x.captain), xi: byPos(x.starters).map((id) => `${nm(id)} (${POS[S.elements.get(id).element_type]})`), bench: bench.map(nm)
	};
};
const printPlan = (x) => {
	console.log(`\n${x.chips}, score ${x.score.toFixed(2)}`);
	for (const w of x.weeks) {
		const chip = { wildcard: 'Wildcard', freehit: 'Free Hit', bboost: 'Bench Boost', '3xc': 'Triple Captain' }[w.chip] ?? '';
		const moves = w.chip === 'freehit' ? 'one-week squad below' : w.transfers.map((m) => `${m.out} → ${m.in}`).join(', ') || 'no transfers';
		console.log(`  GW${w.gw}${chip ? ` ${chip}` : ''}: ${moves}${w.hits ? ` (−${w.hits})` : ''} | captain ${w.captain}${w.chip === '3xc' ? ' (triple)' : ''} | ${w.points.toFixed(1)} pts`);
		console.log(`     XI: ${w.xi.join(', ')} | bench: ${w.bench.join(', ')}`);
	}
};
// ─── C. Re-solve the best few with BB/TC placed by the solver ──────────────
const top = candidates;
const final = await Promise.all(top.map(async (c) => {
	const free = weeks.filter((t) => !(t in c.schedule));
	const r = await run({ ...req, schedule: c.schedule, chipWindows: oneWeek.map((name) => ({ name, weeks: free, mustUse: true })) });
	const sched = Object.fromEntries(r.weeks.filter((x) => x.chip).map((x) => [x.t, x.chip]));
	const adj = adjustments(c.schedule, c.structuralObj);
	const score = r.objective + adj.extra;
	console.log(`  C ${label(sched).padEnd(22)} ${r.status.padEnd(18)} score ${score.toFixed(2)}  (${((Date.now() - t0) / 60000).toFixed(1)} min)`);
	return { chips: label(sched), schedule: sched, status: r.status, objective: r.objective, score, adjustments: adj.parts, weeks: r.weeks.map((x) => describeWeek(x)) };
}));
final.sort((a, b) => b.score - a.score);
console.log(`\nBest plan: ${final[0].chips} (score ${final[0].score.toFixed(2)}; no chips ${noChips.toFixed(2)})`);
for (const x of final) console.log(`  ${x.chips.padEnd(22)} ${x.score.toFixed(2)}  ${x.status === 'Optimal' ? 'proven' : x.status}`);
printPlan(final[0]);
const dir = new URL('../../../fpl_project/bench/chip_plans/', import.meta.url).pathname;
mkdirSync(dir, { recursive: true });
writeFileSync(`${dir}${manager}_GW${u}.json`, JSON.stringify({ manager: +manager, gw: u, decay: DECAY, keep: keepNames, avoid: avoidNames, ranAt: new Date().toISOString(), noChips, estimates: candidates.map((c) => ({ chips: label({ ...c.schedule, ...c.oneWeek }), estimate: c.estimate })), final }, null, 1));
console.log(`saved ${dir}${manager}_GW${u}.json`);
