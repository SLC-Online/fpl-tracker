// Packs saved chip plans into ONE self-contained HTML file (no internet needed)
// that opens on a tablet or phone: pick a team, view any plan gameweek by
// gameweek on a pitch, and compare two plans side by side.
//
//   node scripts/chips/export_viewer.mjs [gw=17]
//
// Reads static/plans/<manager>_gw<gw>*.json (written by export_plans.mjs),
// adds names, prices, fixtures and TA's projections for the same gameweek,
// checks that the projections match the ones the plans were solved on, and
// writes ~/Projects/fpl-sorted/exports/fpl-plans-gw<gw>.html.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { loadShared, realState, fpl } from '../backtest/common.mjs';

const GW = Number(process.argv[2] ?? 17);
const PLANS = new URL('../../static/plans/', import.meta.url).pathname;
const OUT_DIR = `${homedir()}/Projects/fpl-sorted/exports/`;
// Which saved files make up each team, and how their groups are titled.
const TEAMS = [
	{ id: 403851, parts: [{ file: `403851_gw${GW}`, title: (t) => t }] },
	{ id: 8886030, parts: [{ file: `8886030_gw${GW}`, title: (t) => t }] },
	{ id: 9919536, parts: [
		{ file: `9919536_gw${GW}_keep`, title: () => 'Every order, Haaland kept' },
		{ file: `9919536_gw${GW}`, title: () => 'Every order, Haaland free to go' }
	] }
];

const S = await loadShared();
const next = S.bs.events.find((e) => e.is_next)?.id;
if (next !== GW) console.warn(`Note: the next gameweek is GW${next}, but these plans are for GW${GW}.`);
const proj = await S.projectionsFor(GW);
const fixtures = await fpl('fixtures/');
const short = new Map(S.bs.teams.map((t) => [t.id, t.short_name]));

const teams = [];
const need = new Set();
let made = '', checked = 0, mismatched = 0;
for (const cfg of TEAMS) {
	const entry = await fpl(`entry/${cfg.id}/`), hist = await fpl(`entry/${cfg.id}/history/`);
	const state = await realState(S, cfg.id, GW);
	const first = new Set(['wildcard', 'freehit', 'bboost', '3xc']);
	const usedFirstHalf = hist.chips.filter((c) => c.event <= 19).map((c) => c.name);
	const groups = [];
	const rules = [];
	let gws = null;
	for (const part of cfg.parts) {
		const path = `${PLANS}${part.file}.json`;
		if (!existsSync(path)) { console.warn(`Missing ${part.file}.json: skipped`); continue; }
		const d = JSON.parse(readFileSync(path, 'utf8'));
		gws ??= d.gws;
		if (d.gws[0] !== GW) throw new Error(`${part.file}: plans start at GW${d.gws[0]}, not GW${GW}`);
		if (d.made > made) made = d.made;
		rules.push(d.keep?.length ? `${d.keep.join(', ')} never sold` : null);
		for (const g of d.groups) {
			const plans = g.plans.map((p) => {
				const weeks = p.result.weeks.map((w) => {
					const squad = w.squad, bench = squad.filter((id) => !w.starters.includes(id));
					[...squad, w.captain, ...w.transfers.flatMap((t) => [t.out, t.in])].forEach((id) => need.add(id));
					return { chip: w.chip, moves: w.transfers.map((t) => [t.out, t.in]), cap: w.captain, xi: w.starters, bench, squad, hits: w.hits, freeTransfers: w.freeTransfers };
				});
				// The plans were solved on a particular TA upload. If the numbers have moved since, the totals won't match.
				const pts = weeks.reduce((s, w, i) => s + w.xi.reduce((a, id) => a + (proj.get(id)?.[i] ?? 0), 0) + (proj.get(w.cap)?.[i] ?? 0) * (w.chip === '3xc' ? 2 : 1) + (w.chip === 'bboost' ? w.bench.reduce((a, id) => a + (proj.get(id)?.[i] ?? 0), 0) : 0) - (w.hits || 0), 0);
				checked++;
				if (Math.abs(pts - p.result.objective) > 0.06) mismatched++;
				return { label: p.label, schedule: p.schedule, net: p.net, raw: p.raw, weeks };
			}).sort((a, b) => b.net - a.net);
			groups.push({ title: part.title(g.title), plans });
		}
	}
	state.squadIds.forEach((id) => need.add(id));
	teams.push({
		id: cfg.id, name: entry.name,
		// Shown in the team box only if every plan for the team follows the same rule (otherwise the group titles say which).
		rule: rules.length && rules.every((r) => r && r === rules[0]) ? rules[0] : null,
		chipsUsed: hist.chips.map((c) => ({ name: c.name, event: c.event })),
		chipsLeft: [...first].filter((c) => !usedFirstHalf.includes(c)),
		bank: state.bank, ft: state.ft, now: state.squadIds, groups
	});
}

const players = {}, fx = {};
for (const id of need) {
	const e = S.elements.get(id);
	if (!e) continue;
	players[id] = { n: e.web_name, p: e.element_type, t: e.team, c: (await S.pricesFor(GW)).prices.get(id) ?? e.now_cost, x: (proj.get(id) ?? new Array(8).fill(0)).map((v) => Math.round(v * 100) / 100) };
	if (!fx[e.team]) fx[e.team] = Array.from({ length: 8 }, (_, i) => {
		const g = GW + i;
		const m = fixtures.filter((f) => f.event === g && (f.team_h === e.team || f.team_a === e.team));
		return m.length ? m.map((f) => (f.team_h === e.team ? `${short.get(f.team_a)} (H)` : `${short.get(f.team_h)} (A)`)).join(' + ') : 'blank';
	});
}
const when = new Date(made).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
const data = {
	gws: Array.from({ length: 8 }, (_, i) => GW + i), made: when, players, fx, teams,
	note: `Figures are expected points (TA's projections for GW${GW} onwards) with every week counted equally. The big number on each plan is points gained over leaving the team unchanged, with Wildcard timing corrected so a later wildcard isn't marked down; the small one is the solver's own. Plans cover chips that must be used by GW19; the second-half chips (from GW20) aren't planned.`
};
const template = readFileSync(new URL('./viewer_template.html', import.meta.url), 'utf8');
const json = JSON.stringify(data).replace(/</g, '\\u003c');
mkdirSync(OUT_DIR, { recursive: true });
const out = `${OUT_DIR}fpl-plans-gw${GW}.html`;
writeFileSync(out, template.replace('/*DATA*/null', () => json));
console.log(`${out}  (${(Buffer.byteLength(json) / 1024).toFixed(0)} KB of data; ${teams.reduce((n, t) => n + t.groups.reduce((m, g) => m + g.plans.length, 0), 0)} plans)`);
console.log(mismatched ? `WARNING: ${mismatched} of ${checked} plans don't match today's projections (TA has probably uploaded since they were solved). Re-solve them first.` : `Checked: all ${checked} plans add up to the projections they were solved on.`);
