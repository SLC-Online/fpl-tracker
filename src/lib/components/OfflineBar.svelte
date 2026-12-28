<script lang="ts">
	import { onMount } from 'svelte';
	import { getSaved, getRecent } from '$lib/saved-teams';

	/** First gameweek of the plan, so the stored fixtures cover the whole 8-week window. */
	let { firstGw = 1, currentId = null }: { firstGw?: number; currentId?: number | null } = $props();

	const KEY = 'fpl.offline.v1';
	const REFRESH_AFTER_MS = 6 * 60 * 60 * 1000;

	let online = $state(true);
	let ready = $state(false);          // the service worker is running this page
	let busy = $state(false);
	let progress = $state('');
	let error = $state('');
	let copy = $state<{ at: string; teams: number } | null>(null);
	let protectedStorage = $state<boolean | null>(null);   // true: the browser won't clear it when space is short
	let usedMb = $state<number | null>(null);
	let cachedAt = $state<string | null>(null);
	let inApp = $state(false);   // the Android app (it stores everything in its own files)   // set when a screen is showing stored data

	const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

	function teamIds(): number[] {
		return [...new Set([...getSaved().map((t) => t.id), ...(currentId ? [currentId] : []), ...getRecent().map((t) => t.id)])];
	}

	async function download() {
		if (busy || !navigator.onLine) return;
		busy = true; error = ''; progress = '';
		try {
			// In the Android app, store every file the site is made of, not only the ones used so far
			// (the solver, for one, is only fetched when it first runs).
			const native = (window as any).FplNative;
			let appFailed = 0;
			if (native) {
				progress = 'Saving the app…';
				const list = await (await fetch('/app-files.json', { cache: 'no-store' })).json();
				const paths: string[] = [...list.files, ...list.other];
				for (let i = 0; i < paths.length; i += 6) {
					progress = `Saving the app (${Math.min(i + 6, paths.length)} of ${paths.length})…`;
					await Promise.all(paths.slice(i, i + 6).map((p) => fetch(p).then((r) => r.arrayBuffer()).catch(() => {})));
				}
				appFailed = typeof native.missing === 'function' ? native.missing(JSON.stringify(paths)) : 0;   // (older app builds lack this check)
			}
			const ids = teamIds();
			const jobs: [string, string][] = [
				['projections and prices', '/api/players?q='],
				['fixtures', `/api/fixtures?from=${firstGw}&to=${firstGw + 7}`],
				['FPL rules', '/api/fpl-rules'],
				...ids.map((id): [string, string] => [`team ${id}`, `/api/squad?id=${id}`])
			];
			let failed = 0;
			for (const [i, [label, url]] of jobs.entries()) {
				progress = `Saving ${label} (${i + 1} of ${jobs.length})…`;
				try { const r = await fetch(url, { cache: 'no-store' }); if (!r.ok) failed++; } catch { failed++; }
			}
			failed += appFailed;
			if (failed) error = `${failed} item${failed === 1 ? '' : 's'} could not be saved. Try again when the connection is better.`;
			else { copy = { at: new Date().toISOString(), teams: ids.length }; localStorage.setItem(KEY, JSON.stringify(copy)); }
		} finally { busy = false; progress = ''; }
	}

	onMount(() => {
		online = navigator.onLine;
		const on = () => (online = true), off = () => (online = false);
		window.addEventListener('online', on); window.addEventListener('offline', off);
		try { copy = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { copy = null; }
		(async () => {
			const native = (window as any).FplNative;
			if (native) {
				inApp = true; ready = true; protectedStorage = true;
				try { usedMb = native.storedMb(); } catch { /* ignore */ }
				try { const r = await fetch('/api/players?q='); cachedAt = r.headers.get('x-cached-at'); } catch { /* ignore */ }
				// A new version of the site means new files: save them now, or a screen not opened yet
				// (the solver) would fail offline.
				let siteChanged = false;
				if (navigator.onLine) {
					try {
						const v = (await (await fetch('/app-files.json', { cache: 'no-store' })).json()).version;
						siteChanged = !!v && v !== localStorage.getItem('fpl.offline.siteVersion');
						if (siteChanged) localStorage.setItem('fpl.offline.siteVersion', v);
					} catch { /* offline after all */ }
				}
				if (navigator.onLine && (siteChanged || !copy || Date.now() - new Date(copy.at).getTime() > REFRESH_AFTER_MS)) await download();
				try { usedMb = native.storedMb(); } catch { /* ignore */ }
				return;
			}
			if (!('serviceWorker' in navigator)) return;
			await navigator.serviceWorker.ready;
			// On the very first visit the worker takes over this page a moment after it installs.
			if (!navigator.serviceWorker.controller) {
				await new Promise<void>((resolve) => {
					navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), { once: true });
					setTimeout(resolve, 4000);
				});
			}
			ready = !!navigator.serviceWorker.controller;
			if (!ready) return;
			// Ask the browser not to clear this copy when the phone runs low on space.
			try {
				protectedStorage = (await navigator.storage.persisted()) || (await navigator.storage.persist());
				usedMb = Math.round(((await navigator.storage.estimate()).usage ?? 0) / 1048576);
			} catch { protectedStorage = null; }
			// Is this screen showing stored data? (the players list is always asked for first)
			try { const r = await fetch('/api/players?q='); cachedAt = r.headers.get('x-cached-at'); } catch { /* ignore */ }
			if (navigator.onLine && (!copy || Date.now() - new Date(copy.at).getTime() > REFRESH_AFTER_MS)) download();
		})();
		return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
	});
</script>

{#if ready || !online}
	<div class="ob" class:ob--off={!online}>
		<span class="ob-dot" class:on={online}></span>
		<span class="ob-text">
			{#if busy}{progress || 'Saving…'}
			{:else if !online}Offline{cachedAt ? `: using data saved ${when(cachedAt)}` : copy ? `: using data saved ${when(copy.at)}` : ''}
			{:else if copy}{inApp ? 'Saved on this phone' : 'Saved for offline use'}: {copy.teams} team{copy.teams === 1 ? '' : 's'}, {when(copy.at)}
			{:else}Not saved for offline use yet{/if}
			{#if usedMb !== null} · {usedMb} MB{/if}
			{#if protectedStorage === false}<span class="ob-err"> · not protected: Android may clear it if the phone runs low on space. Installing the app usually fixes this.</span>{/if}
			{#if error}<span class="ob-err"> · {error}</span>{/if}
		</span>
		{#if online && !busy}<button class="ob-btn" onclick={download}>Update offline copy</button>{/if}
	</div>
{/if}

<style>
	.ob { display: flex; align-items: center; gap: 8px; padding: 6px 12px; font-size: 11px; color: var(--color-text-3); background: var(--color-surface-2); border-bottom: 1px solid var(--color-surface-4); }
	.ob--off { background: #3b2a12; color: #fcd9a0; }
	.ob-dot { width: 7px; height: 7px; border-radius: 50%; background: #f59e0b; flex-shrink: 0; }
	.ob-dot.on { background: var(--color-rise, #10b981); }
	.ob-text { flex: 1; min-width: 0; }
	.ob-err { color: var(--color-fall, #ef4444); }
	.ob-btn { background: none; border: 1px solid var(--color-surface-4); color: var(--color-accent-light, #a5b4fc); border-radius: 4px; padding: 3px 8px; font-size: 11px; cursor: pointer; white-space: nowrap; }
</style>
