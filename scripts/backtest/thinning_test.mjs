// Does thinning player_snapshots change any price result? Compares makePriceAt (which sets every
// price-change window and every purchase price) on the full snapshot set against the thinned set.
// Input /tmp/thin.json is written by a retention run (see fpl_project/retention.py).
// Usage: node --experimental-strip-types scripts/backtest/thinning_test.mjs
import { readFileSync } from 'node:fs';
import { makePriceAt } from '../../src/lib/purchase-prices.ts';
import { fpl } from './common.mjs';
const d = JSON.parse(readFileSync('/tmp/thin.json', 'utf8'));
const bs = await fpl('bootstrap-static/');
const startPrice = new Map(bs.elements.map((e) => [e.id, e.now_cost - e.cost_change_start]));
const rows = new Set(d.rows), keep = new Set(d.keep);
const mk = (has) => d.snaps.map((s) => ({ ...s, hasPrices: has.has(s.snapshot_id) }));
const full = makePriceAt(startPrice, d.changes, mk(rows)), thin = makePriceAt(startPrice, d.changes, mk(keep));
const t0 = new Date(d.snaps[0].timestamp).getTime(), t1 = new Date(d.snaps.at(-1).timestamp).getTime();
let n = 0, bad = 0;
const ids = [...startPrice.keys()];
// priceAt on a 10-minute grid, and pricesBetween over every hour, for every player
for (let t = t0 - 3600e3; t <= t1 + 3600e3; t += 600e3) {
	const T = new Date(t).toISOString();
	for (const id of ids) {
		n++; if (full.priceAt(id, T) !== thin.priceAt(id, T)) { if (bad++ < 5) console.log('priceAt differs', id, T, full.priceAt(id, T), thin.priceAt(id, T)); }
	}
}
for (let t = t0; t <= t1; t += 3600e3) {
	const a = new Date(t).toISOString(), b = new Date(t + 6 * 3600e3).toISOString();
	for (const id of ids) {
		n++; if (JSON.stringify(full.pricesBetween(id, a, b)) !== JSON.stringify(thin.pricesBetween(id, a, b))) { if (bad++ < 5) console.log('pricesBetween differs', id, a); }
	}
}
// the snapshot pricesFor() would read for each deadline (last one with rows before it)
const lastBefore = (has, cut) => d.snaps.filter((s) => has.has(s.snapshot_id) && new Date(s.timestamp) < new Date(cut)).pop()?.snapshot_id;
let dl = 0;
for (const c of d.deadlines) { dl++; if (lastBefore(rows, c) !== lastBefore(keep, c)) { bad++; console.log('deadline snapshot differs', c); } }
console.log(`${n.toLocaleString()} price lookups and ${dl} deadline snapshots compared: ${bad} differences`);
process.exit(bad ? 1 : 0);
