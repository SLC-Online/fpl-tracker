// As wc_solve.mjs, plus each week's points and hits (for like-for-like comparisons).
import { readFileSync } from 'node:fs';
import loadHighs from 'highs';
import { solveMultiWeek } from '../../src/lib/solver/multi-week.ts';
const job = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const req = { ...job.req, players: job.req.players.map((p) => ({ ...p, proj: Float64Array.from(p.proj) })) };
const byId = new Map(req.players.map((p) => [p.id, p]));
const r = solveMultiWeek(await loadHighs(), req);
const pts = (id, t) => byId.get(id)?.proj[t] ?? 0;
process.stdout.write(JSON.stringify({
	status: r.status, objective: r.objective, gap: r.gap, seconds: r.timings.solveMs / 1000,
	weeks: r.weeks.map((w) => {
		let p = w.starters.reduce((s, id) => s + pts(id, w.t), 0) + pts(w.captain, w.t) * (req.rules.captainMultiplier - 1);
		if (w.chip === '3xc') p += pts(w.captain, w.t);
		if (w.chip === 'bboost') p += w.squad.filter((id) => !w.starters.includes(id)).reduce((s, id) => s + pts(id, w.t), 0);
		return { t: w.t, chip: w.chip, squad: w.squad, transfers: w.transfers, ft: w.freeTransfers, hits: w.hits, bank: w.bank, points: p };
	})
}));
