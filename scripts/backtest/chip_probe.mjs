// How long does an 8-week plan take to solve with several chips, fixed or
// placed by the solver? Real squads at GW15.
//   node scripts/backtest/chip_probe.mjs <manager> [timeLimitSeconds] [concurrency]
import { loadShared, realState, inputsAt, makePool } from './common.mjs';

const [manager, limit = '600', conc = '2'] = process.argv.slice(2);
const U = 15, DECAY = 0.85;
const S = await loadShared();
const state = await realState(S, +manager, U);
const { req, gws } = await inputsAt(S, U, state, DECAY);
const first = [0, 1, 2, 3, 4];      // GW15-19: first-half chips expire after GW19
const second = [5, 6, 7];           // GW20-22
const all = ['wildcard', 'freehit', 'bboost', '3xc'];
const configs = [
	['no chips', {}],
	['fixed WC15 FH16 BB17 TC18', { schedule: { 0: 'wildcard', 1: 'freehit', 2: 'bboost', 3: '3xc' } }],
	['fixed WC15 FH16, solver places BB TC', { schedule: { 0: 'wildcard', 1: 'freehit' }, chipWindows: ['bboost', '3xc'].map((name) => ({ name, weeks: first.filter((t) => t > 1), mustUse: true })) }],
	['solver places all 4 (by GW19)', { chipWindows: all.map((name) => ({ name, weeks: first, mustUse: true })) }],
	['solver places all 4 + second-half 4', { chipWindows: [...all.map((name) => ({ name, weeks: first, mustUse: true })), ...all.map((name) => ({ name, weeks: second, mustUse: false }))] }]
];
const run = makePool(+conc, +limit);
const label = (w) => w.chip ? `${{ wildcard: 'WC', freehit: 'FH', bboost: 'BB', '3xc': 'TC' }[w.chip]}${gws[w.t]}` : '';
await Promise.all(configs.map(async ([name, extra]) => {
	const t0 = Date.now();
	try {
		const r = await run({ ...req, ...extra });
		console.log(`${manager} | ${name.padEnd(38)} | ${r.status.padEnd(14)} | ${r.objective.toFixed(2)} | gap ${r.gap === null ? '-' : (100 * r.gap).toFixed(2) + '%'} | ${r.seconds.toFixed(0)} s | ${r.weeks.map(label).filter(Boolean).join(' ')}`);
	} catch (e) {
		console.log(`${manager} | ${name.padEnd(38)} | failed after ${((Date.now() - t0) / 1000).toFixed(0)} s: ${e.message.slice(0, 120)}`);
	}
}));
