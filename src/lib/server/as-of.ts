/**
 * "As at gameweek N" for the saved-plan windows: the market as it stood at
 * that gameweek's deadline, so a plan solved before the deadline can still
 * be looked at, with its own squad, prices and projections, afterwards.
 * Used only when a request carries ?asOf=N; live requests don't touch this.
 */
import { supabaseAdmin } from '$lib/supabase-server';

/** The last snapshot with player prices taken before gameweek N's deadline. */
export async function snapshotBeforeDeadline(gw: number): Promise<{ id: number; at: string } | null> {
	const { data: ev } = await supabaseAdmin.from('events').select('deadline_time').eq('event_id', gw).single();
	if (!ev) return null;
	const { data: snaps } = await supabaseAdmin
		.from('snapshots').select('snapshot_id, timestamp')
		.lt('timestamp', ev.deadline_time).order('snapshot_id', { ascending: false }).limit(12);
	for (const s of snaps ?? []) {
		const { data: row } = await supabaseAdmin.from('player_snapshots').select('element_id').eq('snapshot_id', s.snapshot_id).limit(1);
		if (row?.length) return { id: s.snapshot_id, at: s.timestamp };
	}
	return null;
}

/** Every player's price (tenths) in a snapshot. */
export async function pricesInSnapshot(snapshotId: number): Promise<Map<number, number>> {
	const out = new Map<number, number>();
	for (let off = 0; ; off += 1000) {
		const { data } = await supabaseAdmin.from('player_snapshots').select('element_id, now_cost')
			.eq('snapshot_id', snapshotId).order('element_id').range(off, off + 999);
		for (const r of data ?? []) out.set(r.element_id, r.now_cost);
		if ((data?.length ?? 0) < 1000) return out;
	}
}
