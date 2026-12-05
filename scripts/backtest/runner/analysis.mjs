// Results so far, across all managers.
//
// Bias curve (plain backtest): for each start, the wildcard's gain over the
// best plan without one, at each distance ahead, as a share of playing it now.
//
// Confidence (paths): predicted benefit of a wildcard committed k weeks ahead
// (the committed plan's first solve minus the by-the-book plan's first solve,
// over 8 weeks, no decay) against how it played out (the committed path's
// week-by-week points minus the by-the-book path's, same weeks).

const H = 8;
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const sd = (a) => { const m = mean(a); return a.length > 1 ? Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length) : null; };

export function analyse(curve, paths, config) {
	// Last result per solve wins (re-runs append).
	const c = new Map();
	for (const r of curve) c.set(`${r.m}:${r.u}:${r.d}:${r.off}`, r);
	const decays = [...new Set([...c.values()].map((r) => r.d))].sort((a, b) => b - a);
	const bias = decays.map((d) => {
		const ratio = Array.from({ length: H }, () => []), gain = Array.from({ length: H }, () => []);
		let starts = 0, nowBest = 0, unproven = 0;
		const groups = new Map();
		for (const r of c.values()) if (r.d === d) { const k = `${r.m}:${r.u}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
		for (const rows of groups.values()) {
			const base = rows.find((r) => r.off === null);
			if (!base) continue;
			const g = [];
			for (const r of rows) if (r.off !== null) g[r.off] = r.objective - base.objective;
			if (g[0] === undefined || g.filter((x) => x !== undefined).length < 2) continue;
			starts++;
			unproven += rows.filter((r) => r.status !== 'Optimal').length;
			const best = g.indexOf(Math.max(...g.filter((x) => x !== undefined)));
			if (best === 0) nowBest++;
			for (let k = 0; k < H; k++) if (g[k] !== undefined) { gain[k].push(g[k]); if (g[0] > 0.01) ratio[k].push(g[k] / g[0]); }
		}
		return { decay: d, starts, nowBest, unproven, meanGain: gain.map(mean), meanRatio: ratio.map(mean), n: ratio.map((a) => a.length) };
	});

	// Confidence.
	const hold = new Map(), commit = [];
	for (const p of paths) { if (p.kind === 'hold') hold.set(`${p.m}:${p.u}`, p); else commit.push(p); }
	const realise = (steps) => {
		const out = steps.map((s) => s.net[0]);
		const last = steps.at(-1);
		for (let t = 1; out.length < H && t < last.net.length; t++) out.push(last.net[t]);
		return out;
	};
	const byK = new Map();
	let checksFailed = 0, inconsistent = 0;
	for (const p of commit) {
		const h = hold.get(`${p.m}:${p.u}`);
		if (!h) continue;
		if (p.checks.length || h.checks.length) checksFailed++;
		const predicted = p.steps[0].net.reduce((s, x, t) => s + x - h.steps[0].net[t], 0);
		const a = realise(p.steps), b = realise(h.steps);
		const n = Math.min(a.length, b.length);
		const played = a.slice(0, n).reduce((s, x) => s + x, 0) - b.slice(0, n).reduce((s, x) => s + x, 0);
		if (!byK.has(p.k)) byK.set(p.k, []);
		byK.get(p.k).push({ m: p.m, u: p.u, predicted, played });
	}
	const confidence = [...byK.entries()].sort((a, b) => a[0] - b[0]).map(([k, rows]) => {
		const err = rows.map((r) => r.played - r.predicted);
		return {
			k, chains: rows.length, managers: new Set(rows.map((r) => r.m)).size,
			predicted: mean(rows.map((r) => r.predicted)), played: mean(rows.map((r) => r.played)),
			meanError: mean(err), sdError: sd(err), meanMiss: mean(err.map(Math.abs)),
			sameSign: rows.filter((r) => r.predicted * r.played > 0).length
		};
	});
	return { bias, confidence, checksFailed, inconsistent, pathsDone: paths.length, curveDone: c.size, config };
}
