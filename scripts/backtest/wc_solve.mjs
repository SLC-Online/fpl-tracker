// One solve in its own process (fresh HiGHS each time): reads a job file, prints a JSON result.
import { readFileSync } from 'node:fs';
import loadHighs from 'highs';
import { solveMultiWeek } from '../../src/lib/solver/multi-week.ts';
const job = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const req = { ...job.req, players: job.req.players.map((p) => ({ ...p, proj: Float64Array.from(p.proj) })) };
const r = solveMultiWeek(await loadHighs(), req);
process.stdout.write(JSON.stringify({
	u: job.u, wcOffset: job.wcOffset, status: r.status, objective: r.objective, gap: r.gap,
	seconds: r.timings.solveMs / 1000,
	weeks: r.weeks.map((w) => ({ t: w.t, chip: w.chip, transfers: w.transfers, ft: w.freeTransfers, hits: w.hits }))
}));
