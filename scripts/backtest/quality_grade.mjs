// Grade each real-manager squad-week from the 30-manager backtest (decay 0.85):
// quality = time-weighted points with no transfers (substitutions only) /
// time-weighted points of the plan with a wildcard now.
// Writes quality_085.jsonl next to the backtest results: { m, u, noTransfer, objectives{off} }.
import { readFileSync, writeFileSync } from 'node:fs';
import { loadShared, realState, H } from './common.mjs';
import { bestXiPoints } from '../../src/lib/solver/fpl-solver.ts';

const DIR = new URL('../../../fpl_project/bench/backtest_runs/main/', import.meta.url).pathname;
const D = Number(process.argv[2] ?? 0.85);
const rows = readFileSync(DIR + 'curve.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.d === D);
const by = new Map();
for (const r of rows) {
	const key = `${r.m}:${r.u}`;
	if (!by.has(key)) by.set(key, { m: r.m, u: r.u, obj: {} });
	by.get(key).obj[r.off === null ? 'none' : r.off] = { v: r.objective, ok: r.status === 'Optimal' };
}
const S = await loadShared();
const w = Array.from({ length: H }, (_, k) => D ** k);
const out = [];
let n = 0;
for (const e of by.values()) {
	n++;
	if (!e.obj[0] || !e.obj.none) continue;
	try {
		const st = await realState(S, e.m, e.u);
		const proj = await S.projectionsFor(e.u);
		const squad = st.squadIds.map((id) => ({ id, pos: S.elements.get(id).element_type, proj: proj.get(id) ?? new Array(H).fill(0) }));
		const noTransfer = w.reduce((s, wk, t) => s + wk * bestXiPoints(squad, t), 0);
		out.push({ m: e.m, u: e.u, noTransfer, obj: e.obj });
	} catch (err) {
		console.error(`skip ${e.m} GW${e.u}: ${err.message.slice(0, 80)}`);
	}
	if (n % 25 === 0) console.error(`${n} of ${by.size}`);
}
writeFileSync(DIR + `quality_d${D}.jsonl`, out.map((o) => JSON.stringify(o)).join('\n') + '\n');
console.log(`graded ${out.length} squad-weeks`);
