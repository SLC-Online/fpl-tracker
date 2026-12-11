// Eligible managers from a classic league: joined before GW1, first wildcard unused
// up to the last start tested, no Free Hit the week before a start, squad rebuilds exactly.
import { loadShared, realState, fpl } from './common.mjs';
const [league, want = 6, ...force] = process.argv.slice(2).map(Number);
const STARTS = [8, 10], LASTWC = 13;   // wildcard must be unused before GW13 (latest wildcard week tested)
const S = await loadShared();
const page = await fpl(`leagues-classic/${league}/standings/?page_standings=1`);
console.log(`League: ${page.league.name}, ${page.standings.results.length} on page 1`);
const ids = [...force, ...page.standings.results.map((r) => r.entry).filter((id) => !force.includes(id))];
const out = [];
for (const id of ids) {
	if (out.length >= want) break;
	const e = await fpl(`entry/${id}/`), h = await fpl(`entry/${id}/history/`);
	const wc = h.chips.find((c) => c.name === 'wildcard' && c.event <= 19)?.event ?? 99;
	const why = e.started_event !== 1 ? 'joined late' : wc < LASTWC ? `wildcarded GW${wc}` : null;
	if (why) { console.log(`  skip ${id} ${e.name}: ${why}`); continue; }
	const ok = [];
	for (const u of STARTS) {
		const prev = await fpl(`entry/${id}/event/${u - 1}/picks/`).catch(() => null);
		if (!prev || prev.active_chip === 'freehit') continue;
		try { await realState(S, id, u); ok.push(u); } catch (err) { console.log(`  ${id} GW${u}: ${err.message.slice(0, 80)}`); }
	}
	if (ok.length === STARTS.length) { out.push({ id, name: e.name, starts: ok, rank: page.standings.results.find((r) => r.entry === id)?.rank ?? null }); console.log(`  chose ${id} ${e.name} (league rank ${out.at(-1).rank ?? '-'})`); }
	else console.log(`  skip ${id} ${e.name}: starts usable ${ok.join(',') || 'none'}`);
}
process.stdout.write('\nJSON ' + JSON.stringify(out) + '\n');
