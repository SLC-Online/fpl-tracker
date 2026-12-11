// FPL Backtest runner: runs the wildcard backtests across many managers in the
// background, with a control page at http://127.0.0.1:18766.
//
// Everything is saved as it goes (after every solve), so it can be paused,
// quit or interrupted at any point and carries on where it left off.
//
//   BACKTEST_NO_PIN=1 node scripts/backtest/runner/server.mjs [runDir]
//
// Files in the run folder:
//   config.json     settings, fixed when the run starts
//   managers.json   the managers chosen and which starting weeks are usable
//   curve.jsonl     plain backtest: one line per solve
//   paths.jsonl     commit-and-follow and by-the-book paths: one line per finished path
//   checkpoints/    paths in progress (resumed from the last finished week)
//   status.json     progress snapshot, rewritten every few seconds
//   runner.log      log

import http from 'node:http';
import os from 'node:os';
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, unlinkSync, readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadShared, realState, inputsAt, fpl, H } from '../common.mjs';
import { sellingPrice } from '../../../src/lib/purchase-prices.ts';
import { analyse } from './analysis.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 18766;
const RUN = process.argv[2] ?? path.resolve(here, '../../../../fpl_project/bench/backtest_runs/main');
mkdirSync(path.join(RUN, 'checkpoints'), { recursive: true });
mkdirSync(path.join(RUN, 'jobs'), { recursive: true });
const F = (n) => path.join(RUN, n);
const SOLVER = path.resolve(here, '../wc_solve_pts.mjs');

const DEFAULTS = { managers: 30, curveDecays: [0.85, 1, 0.7], pathDecay: 0.85, gap: 0, timeLimit: 900, concurrency: Math.max(1, Math.min(8, os.cpus().length - 2)), keepAwake: false, seed: 2027, limitManagers: null };

// ─── Log and state ───────────────────────────────────────────────────────
const logLines = [];
function log(msg) {
	const line = `${new Date().toISOString().slice(0, 19).replace('T', ' ')}  ${msg}`;
	logLines.push(line); if (logLines.length > 300) logLines.shift();
	appendFileSync(F('runner.log'), line + '\n');
	console.log(line);
}
const readJsonl = (f) => (existsSync(F(f)) ? readFileSync(F(f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

let config = existsSync(F('config.json')) ? JSON.parse(readFileSync(F('config.json'), 'utf8')) : null;
let settings = { ...DEFAULTS, ...(config ?? {}), ...(existsSync(F('settings.json')) ? JSON.parse(readFileSync(F('settings.json'), 'utf8')) : {}) };
let managers = existsSync(F('managers.json')) ? JSON.parse(readFileSync(F('managers.json'), 'utf8')) : null;
let phase = managers ? 'ready' : 'new';   // new | selecting | ready
let running = false;
let selecting = null;                      // progress while choosing managers
const failures = readJsonl('failures.jsonl');
let S = null;
const solveTimes = [];                     // recent solve durations (s), for the time estimate
let solvesDone = 0;
const live = new Map();                    // unit key -> { label, started, child }
let awake = null;

// ─── Units of work ───────────────────────────────────────────────────────
// curve:  one solve: manager m, start u, decay d, wildcard offset off (null = none)
// hold:   by-the-book path from start u, no wildcard, one solve per week
// commit: path from start u committed to a wildcard in GW u+k, then by the book
const keyOf = (x) => (x.kind === 'curve' ? `curve:${x.m}:${x.u}:${x.d}:${x.off}` : x.kind === 'hold' ? `hold:${x.m}:${x.u}` : `commit:${x.m}:${x.u}:${x.k}`);
function allUnits() {
	if (!managers || !config) return [];
	const L = config.lastGw, out = [];
	// 0.85 plain backtest first, then the paths, then the other decays.
	const decays = [...config.curveDecays].sort((a, b) => (b === config.pathDecay) - (a === config.pathDecay));
	const curve = (d, list = managers) => { for (const mg of list) for (const u of mg.starts) { out.push({ kind: 'curve', m: mg.id, u, d, off: null }); for (let off = 0; off < Math.min(H, (config.maxK ?? 7) + 1); off++) if (u + off <= 19) out.push({ kind: 'curve', m: mg.id, u, d, off }); } };
	curve(decays[0]);
	// Paths and the other decays only for the first N managers, if a limit is set.
	const few = settings.limitManagers ? managers.slice(0, settings.limitManagers) : managers;
	for (const mg of few) for (const u of mg.starts) {
		if (u >= L) continue;
		out.push({ kind: 'hold', m: mg.id, u });
		// k = 0: wildcard played straight away, then by the book (the 'now' option).
		for (let k = 0; k <= (config.maxK ?? 7) && u + k <= L; k++) out.push({ kind: 'commit', m: mg.id, u, k });
	}
	for (const d of decays.slice(1)) curve(d, few);
	// Testing only: paths first.
	if (process.env.BACKTEST_PATHS_FIRST) out.sort((a, b) => (a.kind === 'curve') - (b.kind === 'curve'));
	return out;
}
const pathWeeks = (x) => Math.min(config.lastGw, x.u + H - 1) - x.u + 1;
function doneKeys() {
	const s = new Set(readJsonl('curve.jsonl').map((r) => keyOf({ kind: 'curve', ...r })));
	for (const r of readJsonl('paths.jsonl')) s.add(keyOf(r));
	return s;
}

// ─── Solving ─────────────────────────────────────────────────────────────
let jobSeq = 0;
function solve(unitKey, req, { delay = false } = {}) {
	return new Promise((resolve, reject) => {
		const f = F(`jobs/${process.pid}_${jobSeq++}.json`);
		writeFileSync(f, JSON.stringify({ req: { ...req, timeLimitSeconds: config.timeLimit }, opts: { mip_rel_gap: config.gap }, delay }));
		const child = spawn(process.execPath, [SOLVER, f], { stdio: ['ignore', 'pipe', 'pipe'] });
		const entry = live.get(unitKey); if (entry) { entry.child = child; entry.solveStarted = Date.now(); }
		let out = '', err = '';
		child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (err += d));
		// HiGHS can overrun its own time limit; stop it 2 minutes after.
		const timer = setTimeout(() => child.kill('SIGKILL'), (config.timeLimit + 120) * 1000);
		child.on('close', (code, signal) => {
			clearTimeout(timer); try { unlinkSync(f); } catch {}
			if (entry) entry.child = null;
			if (code === 0) { const r = JSON.parse(out); solveTimes.push(r.seconds); if (solveTimes.length > 200) solveTimes.shift(); solvesDone++; resolve(r); }
			else reject(Object.assign(new Error(signal === 'SIGKILL' && !running ? 'paused' : (err.split('\n').find((l) => /Error/.test(l)) || `exit ${code ?? signal}`).slice(0, 200)), { paused: !running }));
		});
	});
}

const stateCache = new Map();
async function startState(m, u) {
	const k = `${m}:${u}`;
	if (!stateCache.has(k)) stateCache.set(k, realState(S, m, u).catch((e) => { stateCache.delete(k); throw e; }));
	const s = await stateCache.get(k);
	return { ...s, squadIds: [...s.squadIds], purchase: new Map(s.purchase) };
}

async function applyMoves(state, w, transfers, wildcard) {
	const market = (await S.pricesFor(w)).prices;
	const squad = new Set(state.squadIds), purchase = new Map(state.purchase);
	let bank = state.bank;
	for (const t of transfers) {
		bank += sellingPrice(purchase.get(t.out), market.get(t.out), S.rules.sellOnFee);
		squad.delete(t.out); purchase.delete(t.out);
		bank -= market.get(t.in); squad.add(t.in); purchase.set(t.in, market.get(t.in));
	}
	const ft = wildcard ? state.ft : Math.min(S.rules.maxBankedFreeTransfers, Math.max(0, state.ft - transfers.length) + 1);
	return { u: w + 1, squadIds: [...squad], bank, ft, purchase };
}

const compact = (r) => ({ status: r.status, objective: r.objective, gap: r.gap, net: r.weeks.map((w) => w.points - w.hits), chips: r.weeks.map((w) => w.chip) });

async function runUnit(x) {
	const key = keyOf(x);
	if (x.kind === 'curve') {
		const st = await startState(x.m, x.u);
		const inp = await inputsAt(S, x.u, st, x.d);
		const r = await solve(key, { ...inp.req, schedule: x.off === null ? {} : { [x.off]: 'wildcard' } });
		appendFileSync(F('curve.jsonl'), JSON.stringify({ m: x.m, u: x.u, d: x.d, off: x.off, status: r.status, objective: r.objective, gap: r.gap, seconds: r.seconds }) + '\n');
		return;
	}
	// Paths, resumed from a checkpoint if one exists.
	const cpf = F(`checkpoints/${key.replace(/:/g, '_')}.json`);
	let cp = existsSync(cpf) ? JSON.parse(readFileSync(cpf, 'utf8')) : null;
	let state, steps, checks;
	if (cp) { state = { ...cp.state, purchase: new Map(cp.state.purchase) }; steps = cp.steps; checks = cp.checks; }
	else { state = await startState(x.m, x.u); steps = []; checks = []; }
	const end = Math.min(config.lastGw, x.u + H - 1);
	for (let w = x.u + steps.length; w <= end; w++) {
		const wcAt = x.kind === 'commit' && w <= x.u + x.k ? x.u + x.k - w : null;
		const inp = await inputsAt(S, w, state, config.pathDecay);
		const r = await solve(key, { ...inp.req, schedule: wcAt === null ? {} : { [wcAt]: 'wildcard' } }, { delay: true });
		if (wcAt !== null && r.weeks[wcAt].chip !== 'wildcard') checks.push(`GW${w}: wildcard not in GW${x.u + x.k}`);
		steps.push({ w, ft: state.ft, bank: state.bank, ...compact(r) });
		const isWc = wcAt === 0;
		const next = await applyMoves(state, w, r.weeks[0].transfers, isWc);
		if (next.bank !== r.weeks[0].bank) checks.push(`GW${w}: bank ${next.bank} vs solver ${r.weeks[0].bank}`);
		if (w < end && r.weeks[1] && next.ft !== r.weeks[1].ft) checks.push(`GW${w}: FT ${next.ft} vs solver ${r.weeks[1].ft}`);
		state = next;
		writeFileSync(cpf, JSON.stringify({ state: { ...state, purchase: [...state.purchase] }, steps, checks }));
	}
	appendFileSync(F('paths.jsonl'), JSON.stringify({ kind: x.kind, m: x.m, u: x.u, k: x.k, d: config.pathDecay, steps, checks }) + '\n');
	try { unlinkSync(cpf); } catch {}
	if (checks.length) log(`${key}: CHECKS ${checks.join('; ')}`);
}

// ─── Scheduler ───────────────────────────────────────────────────────────
let queue = [];
const aborts = [], retries = new Map();
function refillQueue() {
	const done = doneKeys(), failed = new Set(failures.map((f) => f.key));
	queue = allUnits().filter((x) => !done.has(keyOf(x)) && !failed.has(keyOf(x)) && !live.has(keyOf(x)));
}
function pump() {
	while (running && live.size < settings.concurrency && queue.length) {
		const x = queue.shift(); const key = keyOf(x);
		const label = x.kind === 'curve' ? `${x.m} · from GW${x.u} · decay ${x.d} · ${x.off === null ? 'no wildcard' : `wildcard GW${x.u + x.off}`}` : x.kind === 'hold' ? `${x.m} · from GW${x.u} · by the book` : x.k === 0 ? `${x.m} · from GW${x.u} · wildcard now, then by the book` : `${x.m} · from GW${x.u} · committed to wildcard GW${x.u + x.k}`;
		live.set(key, { label, started: Date.now(), child: null, unit: x });
		runUnit(x).then(() => { live.delete(key); pump(); }).catch((e) => {
			live.delete(key);
			if (e.paused) return;
			// A solver that aborts on start-up (SIGABRT) is the Mac running out of
			// memory, not a bad job: put it back and wait. If aborts pile up, pause
			// the whole run rather than burn through the queue.
			if (/SIGABRT/.test(e.message)) {
				const now = Date.now();
				aborts.push(now); while (aborts.length && now - aborts[0] > 120000) aborts.shift();
				const n = (retries.get(key) ?? 0) + 1; retries.set(key, n);
				if (aborts.length >= 6) {
					log(`${aborts.length} solver aborts in 2 minutes: the Mac looks short of memory. Pausing; press Resume when it's freer.`);
					queue.unshift(x); pause(); return;
				}
				if (n <= 5) { log(`${key}: solver aborted (try ${n}), retrying in 2 minutes`); setTimeout(() => { if (running) { queue.unshift(x); pump(); } }, 120000); return; }
			}
			failures.push({ key, error: e.message, at: new Date().toISOString() });
			appendFileSync(F('failures.jsonl'), JSON.stringify(failures.at(-1)) + '\n');
			log(`FAILED ${key}: ${e.message}`);
			pump();
		});
	}
	if (running && !live.size && !queue.length) { running = false; setAwake(false); log('All done.'); }
}
function setAwake(on) {
	if (on && !awake) awake = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
	if (!on && awake) { awake.kill(); awake = null; }
}
function pause() {
	if (!running) return;
	running = false; setAwake(false);
	for (const v of live.values()) v.child?.kill('SIGKILL');
	live.clear();
	log('Paused. Finished work is saved; paths resume from their last finished week.');
}
async function start() {
	if (running || !managers) return;
	if (!S) { log('Loading prices and projections…'); S = await loadShared(); }
	running = true; setAwake(settings.keepAwake);
	refillQueue();
	log(`Running: ${queue.length} units left, ${settings.concurrency} at a time.`);
	pump();
}

// ─── Choosing managers ───────────────────────────────────────────────────
// Random entrants who joined before GW1 (purchase prices are then exact).
// A starting week is usable if the first wildcard was still unused, the week
// before wasn't a Free Hit, and the squad rebuilds exactly (checked against
// FPL's sale prices and banks). Needs at least 4 usable starts.
async function chooseManagers(cfg) {
	phase = 'selecting';
	selecting = { checked: 0, chosen: 0, target: cfg.managers };
	if (!S) { log('Loading prices and projections…'); S = await loadShared(); }
	const now = Date.now();
	const lastGw = Math.max(...S.bs.events.filter((e) => new Date(e.deadline_time).getTime() < now).map((e) => e.id));
	const firstStart = 2;
	let seed = cfg.seed >>> 0;
	const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
	const chosen = [];
	const seen = new Set();
	while (chosen.length < cfg.managers && selecting) {
		const id = 1 + Math.floor(rand() * S.bs.total_players);
		if (seen.has(id)) continue; seen.add(id);
		selecting.checked++;
		try {
			const entry = await fpl(`entry/${id}/`);
			if (!entry || entry.started_event !== 1) continue;
			const hist = await fpl(`entry/${id}/history/`);
			const wc = hist.chips.find((c) => c.name === 'wildcard' && c.event <= 19)?.event ?? Infinity;
			const starts = [];
			for (let u = firstStart; u <= lastGw; u++) {
				if (u > wc) break;
				const prev = await fpl(`entry/${id}/event/${u - 1}/picks/`).catch(() => null);
				if (!prev || prev.active_chip === 'freehit') continue;
				try { await realState(S, id, u); starts.push(u); } catch { /* squad can't be rebuilt exactly */ }
			}
			if (starts.length >= 4) { chosen.push({ id, name: entry.name, starts }); selecting.chosen = chosen.length; log(`Chose ${id} (${entry.name}): ${starts.length} usable starts`); }
		} catch (e) { log(`skipped ${id}: ${e.message}`); }
	}
	if (!selecting) { phase = 'new'; return; }
	config = { ...cfg, lastGw, createdAt: new Date().toISOString() };
	managers = chosen;
	writeFileSync(F('config.json'), JSON.stringify(config, null, 1));
	writeFileSync(F('managers.json'), JSON.stringify(managers, null, 1));
	selecting = null; phase = 'ready';
	log(`Chose ${managers.length} managers, data up to GW${lastGw}. Ready to run.`);
}

// ─── Status ──────────────────────────────────────────────────────────────
function status() {
	const units = allUnits(), done = doneKeys();
	const failed = new Set(failures.map((f) => f.key));
	const count = (pred) => { const all = units.filter(pred); return { done: all.filter((x) => done.has(keyOf(x))).length, failed: all.filter((x) => failed.has(keyOf(x))).length, total: all.length }; };
	const groups = config ? [
		...config.curveDecays.map((d) => ({ label: `Plain backtest, decay ${d}`, ...count((x) => x.kind === 'curve' && x.d === d) })),
		{ label: `Paths (commit and by the book), decay ${config.pathDecay}`, ...count((x) => x.kind !== 'curve') }
	] : [];
	// Solves still to do: curve units are one each; paths, their remaining weeks.
	let remaining = 0;
	for (const x of units) {
		if (done.has(keyOf(x)) || failed.has(keyOf(x))) continue;
		if (x.kind === 'curve') { remaining++; continue; }
		const cpf = F(`checkpoints/${keyOf(x).replace(/:/g, '_')}.json`);
		const doneSteps = existsSync(cpf) ? JSON.parse(readFileSync(cpf, 'utf8')).steps.length : 0;
		remaining += pathWeeks(x) - doneSteps;
	}
	const avg = solveTimes.length ? solveTimes.reduce((a, b) => a + b, 0) / solveTimes.length : null;
	return {
		phase, running, settings, config, managers: managers?.map((m) => ({ id: m.id, name: m.name, starts: m.starts.length })) ?? null,
		selecting, groups, remainingSolves: remaining, avgSolveSeconds: avg, solvesThisSession: solvesDone,
		etaHours: avg && remaining ? (remaining * avg) / settings.concurrency / 3600 : null,
		live: [...live.values()].map((v) => ({ label: v.label, seconds: Math.round((Date.now() - v.started) / 1000) })),
		failures: failures.slice(-20), log: logLines.slice(-40), runDir: RUN, updated: new Date().toISOString()
	};
}
setInterval(() => { try { writeFileSync(F('status.json'), JSON.stringify(status(), null, 1)); } catch {} }, 5000);

// ─── HTTP ────────────────────────────────────────────────────────────────
const page = readFileSync(path.join(here, 'index.html'), 'utf8');
const body = (req) => new Promise((r) => { let s = ''; req.on('data', (d) => (s += d)); req.on('end', () => { try { r(JSON.parse(s || '{}')); } catch { r({}); } }); });
const json = (res, v, code = 200) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(v)); };
http.createServer(async (req, res) => {
	try {
		if (req.method === 'GET' && req.url === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page); }
		if (req.method === 'GET' && req.url === '/status') return json(res, status());
		if (req.method === 'GET' && req.url === '/results') return json(res, analyse(readJsonl('curve.jsonl'), readJsonl('paths.jsonl'), config));
		if (req.method === 'GET' && req.url === '/health') return json(res, { app: 'fpl-backtest' });
		if (req.method === 'POST') {
			const b = await body(req);
			if (req.url === '/settings') {
				// Concurrency and keep-awake can change at any time; the rest only before a run is set up.
				for (const k of ['concurrency', 'keepAwake', 'limitManagers']) if (k in b) settings[k] = b[k] || null;
				if ('limitManagers' in b && running) { refillQueue(); }
				if (!config) for (const k of ['managers', 'curveDecays', 'pathDecay', 'gap', 'timeLimit', 'seed']) if (k in b) settings[k] = b[k];
				settings.concurrency = Math.max(1, Math.min(os.cpus().length, Number(settings.concurrency) || 1));
				writeFileSync(F('settings.json'), JSON.stringify(settings, null, 1));
				if (running) { setAwake(settings.keepAwake); if (!settings.keepAwake && awake) setAwake(false); pump(); }
				return json(res, status());
			}
			if (req.url === '/choose' && phase === 'new') { chooseManagers({ ...settings }).catch((e) => { log(`choosing failed: ${e.message}`); phase = 'new'; selecting = null; }); return json(res, status()); }
			if (req.url === '/cancel-choose') { selecting = null; return json(res, status()); }
			if (req.url === '/start') { await start(); return json(res, status()); }
			if (req.url === '/pause') { pause(); return json(res, status()); }
			if (req.url === '/retry-failed') { failures.length = 0; writeFileSync(F('failures.jsonl'), ''); if (running) { refillQueue(); pump(); } return json(res, status()); }
			if (req.url === '/quit') { pause(); json(res, { ok: true }); setTimeout(() => process.exit(0), 300); return; }
		}
		json(res, { error: 'not found' }, 404);
	} catch (e) { json(res, { error: e.message }, 500); }
}).listen(PORT, '127.0.0.1', () => log(`Backtest runner on http://127.0.0.1:${PORT} · run folder ${RUN}`));
process.on('SIGTERM', () => { pause(); process.exit(0); });
