// Every Wildcard x Free Hit week pair in GW15-19 (both must be used by
// GW19), with the solver placing Bench Boost and Triple Captain in the
// remaining weeks. Plus, for the wildcard timing adjustment, the same plans
// without the Wildcard (Free Hit in each week, BB and TC placed).
//   node scripts/backtest/chip_search.mjs <manager> [gap] [concurrency]
// gap: stop within this fraction of the proven best (0.001 = 0.1%).
import { appendFileSync, writeFileSync } from 'node:fs';
import { loadShared, realState, inputsAt, makePool } from './common.mjs';

const [manager, gap = '0.001', conc = '2'] = process.argv.slice(2);
const U = 15, DECAY = 0.85, FIRST = [0, 1, 2, 3, 4];
const OUT = new URL(`../../../fpl_project/bench/chip_search_${manager}.jsonl`, import.meta.url).pathname;
writeFileSync(OUT, '');
const S = await loadShared();
const state = await realState(S, +manager, U);
const { req, gws } = await inputsAt(S, U, state, DECAY);
const run = makePool(+conc, 900);
const jobs = [];
for (const wc of [null, ...FIRST]) for (const fh of FIRST) {
	if (wc === fh) continue;
	const schedule = { [fh]: 'freehit', ...(wc === null ? {} : { [wc]: 'wildcard' }) };
	const rest = FIRST.filter((t) => t !== wc && t !== fh);
	jobs.push({ wc, fh, schedule, chipWindows: ['bboost', '3xc'].map((name) => ({ name, weeks: rest, mustUse: true })) });
}
const tag = { wildcard: 'WC', freehit: 'FH', bboost: 'BB', '3xc': 'TC' };
const t0 = Date.now();
await Promise.all(jobs.map(async (j) => {
	const r = await run({ ...req, schedule: j.schedule, chipWindows: j.chipWindows }, +gap > 0 ? { mip_rel_gap: +gap } : undefined).catch((e) => ({ status: 'failed: ' + e.message.slice(0, 80), objective: NaN, weeks: [], seconds: 0 }));
	const chips = r.weeks.filter((w) => w.chip).map((w) => `${tag[w.chip]}${gws[w.t]}`).join(' ');
	appendFileSync(OUT, JSON.stringify({ wc: j.wc, fh: j.fh, status: r.status, objective: r.objective, seconds: r.seconds, chips, weeks: r.weeks.map((w) => ({ t: w.t, chip: w.chip, points: w.points, hits: w.hits })) }) + '\n');
	console.log(`${chips.padEnd(22)} ${r.status.padEnd(18)} ${r.objective?.toFixed(2)} ${r.seconds?.toFixed(0)} s  (${((Date.now() - t0) / 60000).toFixed(1)} min elapsed)`);
}));
console.log(`all done in ${((Date.now() - t0) / 60000).toFixed(1)} min`);
