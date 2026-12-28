/**
 * Start a solver worker.
 *
 * On the website the worker loads normally. In the Android app (window.FplNative) requests made by a
 * worker don't pass through the app's offline store, so the page fetches the worker's script and the
 * HiGHS WebAssembly itself (those fetches are stored, and served offline), starts the worker from that
 * copy, and hands it the WebAssembly in each request.
 */
export type Started = { worker: Worker; wasm?: ArrayBuffer };

export async function startWorker(kind: 'solver' | 'multi'): Promise<Started> {
	const app = typeof window !== 'undefined' && (window as any).FplNative;
	if (!app) {
		const mod = kind === 'solver' ? await import('./solver.worker?worker') : await import('./multi.worker?worker');
		return { worker: new mod.default() };
	}
	const [{ default: scriptUrl }, { default: wasmUrl }] = await Promise.all([
		kind === 'solver' ? import('./solver.worker?worker&url') : import('./multi.worker?worker&url'),
		import('highs/runtime?url')
	]);
	const [script, wasm] = await Promise.all([
		fetch(scriptUrl).then((r) => { if (!r.ok) throw new Error(`solver script ${r.status}`); return r.text(); }),
		wasmBytes(wasmUrl)
	]);
	const worker = new Worker(URL.createObjectURL(new Blob([script], { type: 'text/javascript' })));
	return { worker, wasm };
}

let wasmCache: Promise<ArrayBuffer> | null = null;
function wasmBytes(url: string): Promise<ArrayBuffer> {
	wasmCache ??= fetch(url).then((r) => { if (!r.ok) throw new Error(`solver engine ${r.status}`); return r.arrayBuffer(); }).catch((e) => { wasmCache = null; throw e; });
	return wasmCache;
}
