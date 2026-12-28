/// <reference types="@sveltejs/kit" />
/// <reference lib="webworker" />
/**
 * Offline support for My Team and the solver (installable on Android from Chrome).
 *
 *  - The app itself (pages' scripts, styles, the solver and its WebAssembly) is stored when the
 *    service worker installs, so it opens with no connection.
 *  - The data My Team reads (/api/players, squad, fixtures, FPL rules) is network-first: when
 *    online it is fetched fresh and kept; when offline, or too slow, the last copy is used.
 *    Each stored copy is stamped with the time it was saved (x-cached-at), which the page shows.
 *  - Club badges, shirts and fonts are kept as they are first seen.
 *  - Everything else (admin, imports, other API routes, other pages) goes straight to the network.
 *    Offline, a visit to any other page lands on My Team.
 */
import { build, files, version } from '$service-worker';

const sw = self as unknown as ServiceWorkerGlobalScope;
const APP = `app-${version}`;     // this build's files and its copy of the My Team page
const DATA = 'data-v1';           // API answers (kept across builds)
const MEDIA = 'media-v1';         // badges, shirts, fonts

const PRECACHE = [...build, ...files.filter((f) => !f.startsWith('/plans/') && !f.endsWith('.map'))];
const PRECACHED = new Set(PRECACHE);
const DATA_API = /^\/api\/(squad|players|fixtures|fpl-rules)$/;
const SHELL = '/my-team';
const SLOW_MS = 8000;

sw.addEventListener('install', (event) => {
	event.waitUntil(
		(async () => {
			const cache = await caches.open(APP);
			await cache.addAll(PRECACHE);
			// The solver's WebAssembly is named inside the worker script and isn't in SvelteKit's list.
			for (const path of PRECACHE.filter((f) => f.includes('/workers/') && f.endsWith('.js'))) {
				const text = await (await cache.match(path))?.text();
				for (const m of text?.match(/assets\/[\w.-]+\.wasm/g) ?? []) await cache.add(new URL(m, sw.location.origin + path).pathname);
			}
			try {
				const page = await fetch(SHELL, { cache: 'reload' });
				if (page.ok) await cache.put(SHELL, page);
			} catch { /* the page is stored again on the next online visit */ }
			await sw.skipWaiting();
		})()
	);
});

sw.addEventListener('activate', (event) => {
	event.waitUntil(
		(async () => {
			for (const key of await caches.keys()) if (key.startsWith('app-') && key !== APP) await caches.delete(key);
			await sw.clients.claim();
		})()
	);
});

/** Same body, with the time it was stored. */
async function stamped(res: Response): Promise<Response> {
	const headers = new Headers(res.headers);
	headers.set('x-cached-at', new Date().toISOString());
	return new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers });
}

async function fetchWithin(req: Request, ms: number): Promise<Response> {
	const ctl = new AbortController();
	const timer = setTimeout(() => ctl.abort(), ms);
	try { return await fetch(req, { signal: ctl.signal }); } finally { clearTimeout(timer); }
}

async function data(req: Request, url: URL): Promise<Response> {
	const cache = await caches.open(DATA);
	try {
		const res = await fetchWithin(req, SLOW_MS);
		if (res.ok) await cache.put(req.url, await stamped(res.clone()));
		return res;
	} catch {
		let hit = await cache.match(req.url);
		// Fixtures for a different span of weeks: any stored span covers it (the page picks what it needs).
		if (!hit && url.pathname === '/api/fixtures') {
			for (const k of await cache.keys()) if (new URL(k.url).pathname === '/api/fixtures') { hit = await cache.match(k); break; }
		}
		return hit ?? Response.json({ error: 'You are offline and this has not been saved on this device yet.' }, { status: 503 });
	}
}

async function page(req: Request, url: URL): Promise<Response> {
	const cache = await caches.open(APP);
	try {
		const res = await fetchWithin(req, SLOW_MS);
		if (res.ok && url.pathname === SHELL) await cache.put(SHELL, res.clone());
		return res;
	} catch {
		const shell = await cache.match(SHELL);
		if (!shell) return new Response('Offline, and My Team has not been saved on this device yet. Open it once while online.', { status: 503 });
		return url.pathname === SHELL ? shell : Response.redirect(SHELL, 302);
	}
}

async function media(req: Request): Promise<Response> {
	const cache = await caches.open(MEDIA);
	const hit = await cache.match(req);
	const fresh = fetch(req).then((res) => { if (res.ok || res.type === 'opaque') cache.put(req, res.clone()); return res; });
	if (hit) { fresh.catch(() => {}); return hit; }
	return fresh;
}

sw.addEventListener('fetch', (event) => {
	const req = event.request;
	if (req.method !== 'GET') return;
	const url = new URL(req.url);
	if (url.origin === sw.location.origin) {
		if (PRECACHED.has(url.pathname) || url.pathname.startsWith('/_app/immutable/')) {
			// (hashed files never change, so a stored copy is always right; anything new is stored as it is used)
			event.respondWith(caches.open(APP).then(async (c) => {
				const hit = await c.match(url.pathname);
				if (hit) return hit;
				const res = await fetch(req);
				if (res.ok) c.put(url.pathname, res.clone());
				return res;
			}));
		} else if (DATA_API.test(url.pathname)) {
			event.respondWith(data(req, url));
		} else if (req.mode === 'navigate' && !url.pathname.startsWith('/admin') && !url.pathname.startsWith('/api/')) {
			event.respondWith(page(req, url));
		}
		return;
	}
	if (req.destination === 'image' || req.destination === 'font' || /(^|\.)fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) {
		event.respondWith(media(req));
	}
});
