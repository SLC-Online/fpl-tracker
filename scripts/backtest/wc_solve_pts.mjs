// One across-weeks solve in its own process (fresh HiGHS each time).
// Reads a job file { req, opts?, delay? }, prints a JSON result with each week's points.
//   opts:  extra HiGHS options, e.g. { mip_rel_gap: 0.001 } to stop within 0.1% of proven best
//   delay: make moves as late as possible at no cost (as the site does)
import { readFileSync } from 'node:fs';
import loadHighs from 'highs';
import { solveMultiWeek, delayFreeMoves } from '../../src/lib/solver/multi-week.ts';
const job = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const req = { ...job.req, players: job.req.players.map((p) => ({ ...p, proj: Float64Array.from(p.proj) })) };
const byId = new Map(req.players.map((p) => [p.id, p]));
let r = solveMultiWeek(await loadHighs(), req, job.opts ?? {});
if (job.delay) r = delayFreeMoves(req, r);
const pts = (id, t) => byId.get(id)?.proj[t] ?? 0;
process.stdout.write(JSON.stringify({
	status: r.status, objective: r.objective, gap: r.gap, seconds: r.timings.solveMs / 1000, delayed: r.delayed ?? [],
	weeks: r.weeks.map((w) => {
		let p = w.starters.reduce((s, id) => s + pts(id, w.t), 0) + pts(w.captain, w.t) * (req.rules.captainMultiplier - 1);
		if (w.chip === '3xc') p += pts(w.captain, w.t);
		if (w.chip === 'bboost') p += w.squad.filter((id) => !w.starters.includes(id)).reduce((s, id) => s + pts(id, w.t), 0);
		return { t: w.t, chip: w.chip, squad: w.squad, starters: w.starters, captain: w.captain, transfers: w.transfers, ft: w.freeTransfers, hits: w.hits, bank: w.bank, points: p };
	})
}));
