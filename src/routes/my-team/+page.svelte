<script lang="ts">
	import { onMount } from 'svelte';
	import { teamBadgeUrl, POSITIONS } from '$lib/types';
	import { gwCellColor } from '$lib/gw-colors';
	import { playerVFM, formatVFM } from '$lib/vfm';
	import { formatPts } from '$lib/format';
	import TeamPicker from '$lib/components/TeamPicker.svelte';
	import { isSaved, toggleSaved, pushRecent } from '$lib/saved-teams';
	import {
		calculatePlayerTWxP, applyTransfers,
		DECAY, type SquadPlayer
	} from '$lib/transfer-engine';
	import PitchView from '$lib/components/PitchView.svelte';
	import { evaluatePlan, solverPlayer, CHIP_LABEL, type PlanTransfer, type ChipName } from '$lib/plan';
	import type { MultiPlan } from '$lib/components/MultiSolver.svelte';
	import { bestXiDetail } from '$lib/solver/fpl-solver';
	import { horizonWeights } from '$lib/week-weights';
	import OfflineBar from '$lib/components/OfflineBar.svelte';
	import SolverPanel, { type SolverPreview } from '$lib/components/SolverPanel.svelte';

	// --- View mode ---
	let viewMode: 'pitch' | 'list' = $state('pitch');
	let rightMode: 'data' | 'solver' = $state('data');
	// The solver mounts the first time it's opened and then stays mounted
	// (hidden behind Data), so switching views keeps its results and any
	// solve still running.
	let solverOpened = $state(false);
	// A tapped player's rule opens in the Solver's player rules.
	let solverPanel: { ruleFor: (id: number) => void } | undefined = $state();
	function openRuleFor(id: number) {
		backToSolver = false;
		deselectPlayer();
		rightMode = 'solver';
		pendingRule = id;
	}
	let pendingRule = $state<number | null>(null);
	$effect(() => {
		if (pendingRule === null || !solverPanel) return;
		const id = pendingRule;
		pendingRule = null;
		solverPanel.ruleFor(id);
		requestAnimationFrame(() => document.querySelector('.sp-rules')?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
	});
	// ?id=<manager>&plans=<file>: open that team with saved plans in Across weeks.
	const urlParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
	const preloadPlans = urlParams?.get('plans') ?? '';
	// &asOf=15: the squad, prices and projections as at that gameweek's deadline.
	const asOfQuery = urlParams?.get('asOf') ? `&asOf=${parseInt(urlParams.get('asOf')!)}` : '';
	onMount(() => {
		const id = urlParams?.get('id');
		if (id && !managerId) { if (preloadPlans) { rightMode = 'solver'; decay = 1; } loadSquad(+id); }
	});
	$effect(() => { if (rightMode === 'solver') solverOpened = true; });

	// --- Solver preview on the pitch ---
	let previewKey = $state<string | null>(null);
	let solverPreview = $state<SolverPreview | null>(null);
	function onSolverPreview(key: string | null, p: SolverPreview | null) {
		previewKey = key;
		solverPreview = p;
		if (p) viewMode = 'pitch';
	}
	function clearPreview() {
		previewKey = null;
		solverPreview = null;
	}

	// --- Squad loader state ---
	let managerId = $state('');
	let loading = $state(false);
	let errorMsg = $state('');
	let squadData: any = $state(null);

	// --- Top bar state ---
	let freeTransfers = $state(1);

	// --- Declared actual transfers ---
	let declaredTransfers: { out: SquadPlayer; in: SquadPlayer }[] = $state([]);
	let declareMode = $state(false);
	let declareStep: 'select-out' | 'search-in' | 'confirm-prices' = $state('select-out');
	let declareOutPlayer: SquadPlayer | null = $state(null);
	let declareInPlayer: any = $state(null);
	let declareSellPrice = $state('');
	let declareBuyPrice = $state('');
	let declareSearchQuery = $state('');
	let declareSearching = $state(false);
	let declaredSectionOpen = $state(false);

	// --- Transfer planner state ---
	interface PlanOption {
		id: string;
		name: string;
		transfers: PlanTransfer[];
		lineups: Record<number, number[]>;
		captains: Record<number, number>;
		chips: Record<number, ChipName>;
		freeHitIds: Record<number, number[]>;
	}
	let savedOptions: PlanOption[] = $state([]);
	// Planned transfers, each tied to the gameweek it's made in.
	let currentTransfers: PlanTransfer[] = $state([]);
	// Hand-picked line-ups by gameweek (15 ids, first 11 start); other weeks use the best XI.
	let lineups = $state<Record<number, number[]>>({});
	// Hand-picked captains by gameweek; other weeks captain the top starter.
	let captains = $state<Record<number, number>>({});
	// Chips by gameweek, and the temporary squad (ids) for any Free Hit week.
	let planChips = $state<Record<number, ChipName>>({});
	let freeHitIds = $state<Record<number, number[]>>({});
	// Which gameweek the pitch is showing (index into planGws).
	let viewWeek = $state(0);
	// Weeks ahead and decay: set in the Solver, used everywhere on the page.
	let horizonWeeks = $state(8);
	let decay = $state(DECAY);
	let excludedGws = $state<number[]>([]);   // gameweeks the Solver is told to ignore
	let heldGws = $state<number[]>([]);       // gameweeks where its decay doesn't step down
	let transferMode = $state(false);
	let transferOutPlayer: SquadPlayer | null = $state(null);
	let searchQuery = $state('');
	let filterTeam = $state('');
	let filterPos = $state('');
	let maxPriceFilter = $state('');
	let sortBy: 'twxp8' | 'twxp6' | 'xpts8' | 'xpts6' | 'vfm' | 'price' | 'form' | 'points' | 'ep_next' | 'transfers_in' | 'xg' | 'xa' | 'xgi' | 'clean_sheets' | 'minutes' | 'gw' = $state('twxp8');
	let sortAsc = $state(false);
	let sortGw = $state(0);  // Which specific GW to sort by (when sortBy === 'gw')

	// --- Helpers ---
	function formatPrice(cost: number): string {
		return `£${(cost / 10).toFixed(1)}`;
	}

	function formatRank(rank: number): string {
		if (rank >= 1_000_000) return `${(rank / 1_000_000).toFixed(1)}m`;
		if (rank >= 1_000) return `${(rank / 1_000).toFixed(0)}k`;
		return rank.toLocaleString();
	}

	// --- Squad loading ---
	let teamSaved = $state(false);

	async function loadSquad(id?: number) {
		if (id != null) managerId = String(id);
		if (!managerId.trim()) return;
		loading = true;
		errorMsg = '';
		try {
			const resp = await fetch(`/api/squad?id=${managerId.trim()}${asOfQuery}`);
			if (!resp.ok) {
				errorMsg = await resp.text();
				return;
			}
			squadData = await resp.json();
			declaredTransfers = [];
			savedOptions = [];
			currentTransfers = [];
			lineups = {};
			captains = {};
			planChips = {};
			freeHitIds = {};
			viewWeek = 0;
			freeTransfers = squadData.free_transfers ?? 1;
			const m = squadData.manager;
			pushRecent({ id: m.id, team: m.team_name, manager: m.name });
			teamSaved = isSaved(m.id);
		} catch (e: any) {
			errorMsg = e.message;
		} finally {
			loading = false;
		}
	}

	function toggleTeamSaved() {
		const m = squadData?.manager;
		if (!m) return;
		toggleSaved({ id: m.id, team: m.team_name, manager: m.name });
		teamSaved = isSaved(m.id);
	}

	// --- Base squad from raw API (before declared transfers) ---
	let rawSquad = $derived<SquadPlayer[]>(
		(squadData?.squad || []).map((p: any) => ({
			element_id: p.element_id,
			web_name: p.web_name,
			element_type: p.element_type,
			team_code: p.team_code,
			team_short: p.team_short,
			current_price: p.current_price,
			purchase_price: p.purchase_price,
			selling_price: p.selling_price,
			projections: p.projections || [],
			bcv: p.bcv ?? null,
		}))
	);
	let rawBank = $derived(squadData?.bank || 0);

	// --- Adjusted squad (after declared actual transfers) ---
	let baseSquad = $derived.by(() => {
		if (declaredTransfers.length === 0) return rawSquad;
		const { squad } = applyTransfers(rawSquad, rawBank, declaredTransfers);
		return squad;
	});

	let baseBank = $derived.by(() => {
		if (declaredTransfers.length === 0) return rawBank;
		const { bank } = applyTransfers(rawSquad, rawBank, declaredTransfers);
		return bank;
	});

	let allPlayers: any[] = $state([]);
	let allPlayersLoaded = $state(false);   // true only once data has actually arrived
	let allPlayersFetching = $state(false); // re-entry guard while the fetch is in flight

	// Free transfers remaining after any DECLARED (committed) transfers.
	// Declared transfers use up free transfers first; trial transfers in the
	// planner are then costed against whatever's left.
	let effectiveFreeTransfers = $derived(
		freeTransfers >= 15
			? 15  // Wildcard / Free Hit: unlimited free transfers
			: Math.max(0, freeTransfers - declaredTransfers.length)
	);

	// --- The plan, week by week (see $lib/plan) ---
	let planGws = $derived.by(() => {
		const gws = new Set<number>();
		for (const p of allPlayers) for (const pr of p.projections || []) gws.add(pr.gw);
		for (const p of baseSquad) for (const pr of p.projections || []) gws.add(pr.gw);
		return [...gws].sort((a, b) => a - b).slice(0, horizonWeeks);
	});
	$effect(() => { if (viewWeek > planGws.length - 1) viewWeek = Math.max(0, planGws.length - 1); });
	let teamIdOf = $derived(new Map<number, number>(allPlayers.map((p: any) => [p.element_id, p.team_id])));
	let planCtx = $derived({
		base: baseSquad,
		teamOf: (id: number) => teamIdOf.get(id),
		bank: baseBank,
		freeTransfers: effectiveFreeTransfers,
		realFreeTransfers: Math.max(0, (squadData?.free_transfers ?? 1) - declaredTransfers.length),
		gws: planGws,
		decay,
		weights: horizonWeights(planGws, decay, excludedGws, heldGws),
	});
	let freeHitSquads = $derived(Object.fromEntries(Object.entries(freeHitIds).map(([g, ids]) => [g, ids.map(asSquadPlayer).filter(Boolean) as SquadPlayer[]])));
	let planEval = $derived(evaluatePlan(planCtx, { transfers: currentTransfers, lineups, captains, chips: planChips, freeHitSquads }));
	let baseEval = $derived(evaluatePlan(planCtx, { transfers: [], lineups: {} }));
	let baseTWxP = $derived(baseEval.twxp);
	let week = $derived(planEval.weeks[Math.min(viewWeek, Math.max(0, planEval.weeks.length - 1))]);
	let viewGw = $derived(planGws[viewWeek]);

	// The squad shown: this week's line-up (starters then bench).
	let workingSquadRaw = $derived(week?.squad ?? baseSquad);
	let workingSquad = $derived(workingSquadRaw);
	// Bank after this week's transfers.
	let workingBank = $derived(week?.bank ?? baseBank);
	let workingTWxP = $derived(planEval.twxp);

	let transferCost = $derived(planEval.hits);

	// --- Squad display (starting XI / bench) ---
	let starting11 = $derived(workingSquad.filter((_, i) => i < 11));
	let bench = $derived(workingSquad.filter((_, i) => i >= 11));

	// --- GW columns ---
	let gwColumns = $derived.by(() => {
		const gws = new Set<number>();
		for (const p of workingSquad) {
			for (const proj of (p.projections || [])) {
				gws.add(proj.gw);
			}
		}
		return [...gws].sort((a, b) => a - b).slice(0, 7);
	});

	// Min/max per GW for squad list view colour coding (uses ALL players for consistency)
	let squadGwMinMax = $derived.by(() => {
		const result: Record<number, { min: number; max: number }> = {};
		for (const gw of gwColumns) {
			let min = Infinity, max = -Infinity;
			for (const p of allPlayers) {
				const proj = (p.projections || []).find((pr: any) => pr.gw === gw);
				if (proj) {
					if (proj.pts < min) min = proj.pts;
					if (proj.pts > max) max = proj.pts;
				}
			}
			result[gw] = { min: min === Infinity ? 0 : min, max: max === -Infinity ? 0 : max };
		}
		return result;
	});

	function squadGwCellColor(pts: number, gw: number): string {
		const { min, max } = squadGwMinMax[gw] || { min: 0, max: 1 };
		return gwCellColor(pts, min, max);
	}

	function getPlayerGwPts(player: SquadPlayer, gw: number): string {
		const proj = (player.projections || []).find(p => p.gw === gw);
		return proj ? formatPts(proj.pts) : '--';
	}

	// --- Declare actual transfers ---
	function startDeclareTransfer() {
		declareMode = true;
		declareStep = 'select-out';
		declareOutPlayer = null;
		declareSearchQuery = '';
	}

	function selectDeclareOut(player: SquadPlayer) {
		declareOutPlayer = player;
		declareStep = 'search-in';
		declareSearchQuery = '';
	}

	let declareSearchTimeout: any;
	function onDeclareSearchInput() {
		// No-op: search is reactive
	}

	let declareSearchResults = $derived.by(() => {
		if (!declareOutPlayer || declareSearchQuery.length < 2) return [];
		const q = stripAccents(declareSearchQuery);
		const squadIds = new Set(
			rawSquad
				.filter(p => !declaredTransfers.some(t => t.out.element_id === p.element_id))
				.map(p => p.element_id)
		);
		return allPlayers
			.filter(p => {
				if (squadIds.has(p.element_id)) return false;
				const name = stripAccents((p.web_name || '') + ' ' + (p.first_name || '') + ' ' + (p.second_name || ''));
				return name.includes(q);
			})
			.sort((a, b) => (b.total_points || 0) - (a.total_points || 0))
			.slice(0, 30);
	});

	function completeDeclareTransfer(inPlayer: any) {
		if (!declareOutPlayer) return;
		// Move to price confirmation step
		declareInPlayer = inPlayer;
		declareSellPrice = (declareOutPlayer.selling_price / 10).toFixed(1);
		declareBuyPrice = (inPlayer.now_cost / 10).toFixed(1);
		declareStep = 'confirm-prices';
	}

	function confirmDeclareTransfer() {
		if (!declareOutPlayer || !declareInPlayer) return;
		const sellPrice = Math.round(parseFloat(declareSellPrice) * 10);
		const buyPrice = Math.round(parseFloat(declareBuyPrice) * 10);

		const outPlayer: SquadPlayer = {
			...declareOutPlayer,
			selling_price: sellPrice,
		};
		const inSquadPlayer: SquadPlayer = {
			element_id: declareInPlayer.element_id,
			web_name: declareInPlayer.web_name,
			element_type: declareInPlayer.element_type,
			team_code: declareInPlayer.team_code,
			team_short: declareInPlayer.team_short,
			current_price: buyPrice,
			purchase_price: buyPrice,
			selling_price: buyPrice,
			projections: declareInPlayer.projections || [],
			bcv: declareInPlayer.bcv,
		};
		declaredTransfers = [...declaredTransfers, { out: outPlayer, in: inSquadPlayer }];
		declareMode = false;
		declareOutPlayer = null;
		declareInPlayer = null;
		declareSearchQuery = '';
		currentTransfers = [];
	}

	function removeDeclaredTransfer(idx: number) {
		declaredTransfers = declaredTransfers.filter((_, i) => i !== idx);
		currentTransfers = [];
	}

	function cancelDeclare() {
		declareMode = false;
		declareOutPlayer = null;
	}

	// --- Transfer planner ---
	// Replacements are listed in the Data view. Picking a player while the
	// Solver is showing switches to Data for the pick, then back.
	let backToSolver = false;
	function showReplacements() {
		if (rightMode === 'solver') { backToSolver = true; rightMode = 'data'; }
	}
	function startTransferOut(player: SquadPlayer) {
		if (transferOutPlayer?.element_id === player.element_id) {
			// Clicking same player deselects
			cancelTransfer();
			return;
		}
		transferOutPlayer = player;
		transferMode = true;
		searchQuery = '';
		filterTeam = '';
		filterPos = String(player.element_type);
		budgetFilterOn = true;  // Default to showing affordable players
		showReplacements();
	}

	// --- Player interaction: unified click handler ---
	// Click a player on pitch:
	//   - If no one selected → select them
	//   - If same player → deselect
	//   - If another squad player is already selected → SWAP (substitution)
	let selectedPlayer: SquadPlayer | null = $state(null);

	function onPitchPlayerClick(player: SquadPlayer) {
		if (!selectedPlayer) {
			// Select this player
			selectedPlayer = player;
			transferMode = true;
			transferOutPlayer = player;
			searchQuery = '';
			filterTeam = '';
			filterPos = String(player.element_type);
			budgetFilterOn = true;
			showReplacements();
		} else if (selectedPlayer.element_id === player.element_id) {
			// Deselect
			deselectPlayer();
		} else {
			// Swap the two players (substitution) — validate formation first
			const idx1 = workingSquadRaw.findIndex(p => p.element_id === selectedPlayer!.element_id);
			const idx2 = workingSquadRaw.findIndex(p => p.element_id === player.element_id);
			if (idx1 !== -1 && idx2 !== -1) {
				// Check if swap would create invalid formation
				const newSquad = [...workingSquadRaw];
				[newSquad[idx1], newSquad[idx2]] = [newSquad[idx2], newSquad[idx1]];
				const newStarting = newSquad.slice(0, 11);
				const gkCount = newStarting.filter(p => p.element_type === 1).length;
				const defCount = newStarting.filter(p => p.element_type === 2).length;
				const midCount = newStarting.filter(p => p.element_type === 3).length;
				const fwdCount = newStarting.filter(p => p.element_type === 4).length;

				// FPL constraints: 1 GK, 3-5 DEF, 2-5 MID, 1-3 FWD
				if (gkCount !== 1 || defCount < 3 || defCount > 5 || midCount < 2 || midCount > 5 || fwdCount < 1 || fwdCount > 3) {
					// Invalid formation — don't allow
					deselectPlayer();
					return;
				}

				lineups = { ...lineups, [viewGw]: newSquad.map(p => p.element_id) };
			}
			deselectPlayer();
		}
	}

	function deselectPlayer() {
		selectedPlayer = null;
		transferMode = false;
		transferOutPlayer = null;
		if (backToSolver) { backToSolver = false; rightMode = 'solver'; }
	}


	// --- Transfer search (client-side for instant, accent-insensitive filtering) ---

	async function loadAllPlayers() {
		if (allPlayersFetching || allPlayersLoaded) return;
		allPlayersFetching = true;
		try {
			const resp = await fetch(`/api/players?q=${asOfQuery}`);
			if (resp.ok) {
				allPlayers = await resp.json();
				allPlayersLoaded = true;
			}
		} catch {
			// leave allPlayersLoaded false so the skeleton keeps showing
		} finally {
			allPlayersFetching = false;
		}
	}

	$effect(() => {
		if (squadData && !allPlayersLoaded && !allPlayersFetching) {
			loadAllPlayers();
		}
	});

	function stripAccents(s: string): string {
		return s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
	}

	// Budget filter toggle
	let budgetFilterOn = $state(false);

	// Money available for the transfer being made: bank after the other planned
	// transfers plus this player's selling price.
	let transferBudget = $derived.by(() => (transferOutPlayer ? workingBank + transferOutPlayer.selling_price : null));

	let searchResults = $derived.by(() => {
		if (!allPlayersLoaded) return [];
		const squadIds = new Set(workingSquad.map(p => p.element_id));
		const q = searchQuery ? stripAccents(searchQuery) : '';

		// Budget: use manual max price if set, otherwise use affordability toggle
		const manualMax = maxPriceFilter ? parseFloat(maxPriceFilter) * 10 : 0;  // Convert £M to tenths
		const affordableMax = (budgetFilterOn && transferBudget !== null) ? transferBudget : Infinity;
		const maxBudget = manualMax > 0 ? Math.min(manualMax, affordableMax) : affordableMax;

		return allPlayers
			.filter(p => {
				if (squadIds.has(p.element_id)) return false;
				if (p.now_cost > maxBudget) return false;
				// Position filter
				if (filterPos && p.element_type !== parseInt(filterPos)) return false;
				// Team filter
				if (filterTeam && p.team_short !== filterTeam) return false;
				// Name search
				if (q.length >= 2) {
					const name = stripAccents((p.web_name || '') + ' ' + (p.first_name || '') + ' ' + (p.second_name || ''));
					if (!name.includes(q)) return false;
				}
				return true;
			})
			.sort((a, b) => {
				let diff = 0;
				if (sortBy === 'twxp8') diff = calculatePlayerTWxP(b.projections || []) - calculatePlayerTWxP(a.projections || []);
				else if (sortBy === 'twxp6') {
					diff = calculatePlayerTWxP((b.projections || []).slice(0, 6)) - calculatePlayerTWxP((a.projections || []).slice(0, 6));
				}
				else if (sortBy === 'xpts8') {
					const aSum = (a.projections || []).slice(0, 8).reduce((s: number, p: any) => s + p.pts, 0);
					const bSum = (b.projections || []).slice(0, 8).reduce((s: number, p: any) => s + p.pts, 0);
					diff = bSum - aSum;
				}
				else if (sortBy === 'xpts6') {
					const aSum = (a.projections || []).slice(0, 6).reduce((s: number, p: any) => s + p.pts, 0);
					const bSum = (b.projections || []).slice(0, 6).reduce((s: number, p: any) => s + p.pts, 0);
					diff = bSum - aSum;
				}
				else if (sortBy === 'vfm') {
					diff = (playerVFM(b) ?? -999) - (playerVFM(a) ?? -999);
				}
				else if (sortBy === 'price') diff = b.now_cost - a.now_cost;
				else if (sortBy === 'form') diff = parseFloat(b.form || '0') - parseFloat(a.form || '0');
				else if (sortBy === 'points') diff = (b.total_points || 0) - (a.total_points || 0);
				else if (sortBy === 'ep_next') diff = parseFloat(b.ep_next || '0') - parseFloat(a.ep_next || '0');
				else if (sortBy === 'transfers_in') diff = (b.transfers_in_event || 0) - (a.transfers_in_event || 0);
				else if (sortBy === 'xg') diff = parseFloat(b.expected_goals || '0') - parseFloat(a.expected_goals || '0');
				else if (sortBy === 'xa') diff = parseFloat(b.expected_assists || '0') - parseFloat(a.expected_assists || '0');
				else if (sortBy === 'xgi') diff = parseFloat(b.expected_goal_involvements || '0') - parseFloat(a.expected_goal_involvements || '0');
				else if (sortBy === 'clean_sheets') diff = (b.clean_sheets || 0) - (a.clean_sheets || 0);
				else if (sortBy === 'minutes') diff = (b.minutes || 0) - (a.minutes || 0);
				else if (sortBy === 'gw') {
					const aProj = (a.projections || []).find((p: any) => p.gw === sortGw);
					const bProj = (b.projections || []).find((p: any) => p.gw === sortGw);
					diff = (bProj?.pts || 0) - (aProj?.pts || 0);
				}
				return sortAsc ? -diff : diff;
			})
			.slice(0, 100);
	});

	// Available teams for filter dropdown
	let availableTeams = $derived.by(() => {
		const teams = new Set<string>();
		for (const p of allPlayers) {
			if (p.team_short) teams.add(p.team_short);
		}
		return [...teams].sort();
	});

	// GW columns available in the player data (for the right panel table)
	let panelGwColumns = $derived.by(() => {
		const gws = new Set<number>();
		for (const p of allPlayers) {
			for (const proj of (p.projections || [])) {
				gws.add(proj.gw);
			}
		}
		return [...gws].sort((a, b) => a - b).slice(0, 8);
	});

	// Min/max expected points per GW column (for relative colour coding)
	// Uses ALL players (not just filtered results) so colours are consistent
	let gwMinMax = $derived.by(() => {
		const result: Record<number, { min: number; max: number }> = {};
		for (const gw of panelGwColumns) {
			let min = Infinity, max = -Infinity;
			for (const p of allPlayers) {
				const proj = (p.projections || []).find((pr: any) => pr.gw === gw);
				if (proj) {
					if (proj.pts < min) min = proj.pts;
					if (proj.pts > max) max = proj.pts;
				}
			}
			result[gw] = { min: min === Infinity ? 0 : min, max: max === -Infinity ? 0 : max };
		}
		return result;
	});

	// Colour scale: maps a value within a GW's range to a background colour
	// Smoother gradient: deep green → light green → pale yellow → neutral → pale orange → orange
	function panelGwCellColor(pts: number, gw: number): string {
		const { min, max } = gwMinMax[gw] || { min: 0, max: 1 };
		return gwCellColor(pts, min, max);
	}

	function getPlayerGwPtsPanel(player: any, gw: number): number | null {
		const proj = (player.projections || []).find((p: any) => p.gw === gw);
		return proj ? proj.pts : null;
	}

	function completeTransfer(inPlayer: any) {
		if (!transferOutPlayer) return;
		const inSquadPlayer: SquadPlayer = {
			element_id: inPlayer.element_id,
			web_name: inPlayer.web_name,
			element_type: inPlayer.element_type,
			team_code: inPlayer.team_code,
			team_short: inPlayer.team_short,
			current_price: inPlayer.now_cost,
			purchase_price: inPlayer.now_cost,
			selling_price: inPlayer.now_cost,
			projections: inPlayer.projections || [],
			bcv: inPlayer.bcv,
		};
		const outId = transferOutPlayer.element_id;
		if (planChips[viewGw] === 'freehit') {
			// A Free Hit week changes only this week's temporary squad.
			const ids = freeHitIds[viewGw] ?? week.squad.map((p) => p.element_id);
			freeHitIds = { ...freeHitIds, [viewGw]: ids.map((id) => (id === outId ? inPlayer.element_id : id)) };
			if (lineups[viewGw]) lineups = { ...lineups, [viewGw]: lineups[viewGw].map((id) => (id === outId ? inPlayer.element_id : id)) };
			deselectPlayer();
			return;
		}
		currentTransfers = [...currentTransfers, { gw: viewGw, out: transferOutPlayer, in: inSquadPlayer }];
		// Hand-picked line-ups from this week on: the new player takes the old one's place.
		const next: Record<number, number[]> = {};
		for (const [g, order] of Object.entries(lineups)) {
			next[+g] = +g >= viewGw ? order.map((id) => (id === outId ? inPlayer.element_id : id)) : order;
		}
		lineups = next;
		// A captain sold from this week on goes; those weeks captain the top starter.
		captains = Object.fromEntries(Object.entries(captains).filter(([g, id]) => !(+g >= viewGw && id === outId)));
		deselectPlayer();
	}

	function cancelTransfer() {
		deselectPlayer();
	}

	function removeCurrentTransfer(idx: number) {
		currentTransfers = currentTransfers.filter((_, i) => i !== idx);
		// Line-ups that relied on the removed transfer no longer fit; drop them.
		lineups = Object.fromEntries(Object.entries(lineups).filter(([g, order]) => {
			const w = planEval.weeks.find((x) => x.gw === +g);
			return !w || order.every((id) => w.squad.some((p) => p.element_id === id));
		}));
	}

	function resetTransfers() {
		currentTransfers = [];
		lineups = {};
		captains = {};
		planChips = {};
		freeHitIds = {};
		transferMode = false;
		transferOutPlayer = null;
	}

	function saveAsOption() {
		if (currentTransfers.length === 0 && !Object.keys(lineups).length && !Object.keys(captains).length && !Object.keys(planChips).length) return;
		savedOptions = [...savedOptions, {
			id: crypto.randomUUID(),
			name: `Option ${String.fromCharCode(65 + savedOptions.length)}`,
			transfers: [...currentTransfers],
			lineups: { ...lineups },
			captains: { ...captains },
			chips: { ...planChips },
			freeHitIds: { ...freeHitIds },
		}];
		currentTransfers = [];
		lineups = {};
		captains = {};
		planChips = {};
		freeHitIds = {};
	}

	function deleteOption(idx: number) {
		savedOptions = savedOptions.filter((_, i) => i !== idx);
	}

	// --- Comparison: every option re-scored week by week with the same rules ---
	let comparisonData = $derived.by(() => {
		const all = [
			{ name: 'No transfer', twxp: baseTWxP, cost: 0, netGain: 0, transfers: [] as PlanTransfer[], lineupWeeks: [] as number[], captainWeeks: [] as { gw: number; name: string }[], chipWeeks: [] as { gw: number; chip: string }[], verdict: null as any, overBy: 0 },
			...savedOptions.map((o) => {
				const fhs = Object.fromEntries(Object.entries(o.freeHitIds).map(([g, ids]) => [g, ids.map(asSquadPlayer).filter(Boolean) as SquadPlayer[]]));
				const r = evaluatePlan(planCtx, { transfers: o.transfers, lineups: o.lineups, captains: o.captains, chips: o.chips, freeHitSquads: fhs });
				const net = r.twxp - baseTWxP - r.hits;
				const over = Math.max(0, ...r.weeks.map((w) => -w.bank));
				const illegal = r.problems.find((p) => !p.includes('line-up'));
				return {
					name: o.name,
					twxp: r.twxp,
					cost: r.hits,
					netGain: net,
					transfers: o.transfers,
					lineupWeeks: Object.keys(o.lineups).map(Number).sort((a, b) => a - b),
					chipWeeks: Object.entries(o.chips).map(([g, c]) => ({ gw: +g, chip: CHIP_LABEL[c] })).sort((a, b) => a.gw - b.gw),
					captainWeeks: Object.entries(o.captains).map(([g, id]) => ({ gw: +g, name: asSquadPlayer(id)?.web_name ?? '' })).sort((a, b) => a.gw - b.gw),
					// An option FPL wouldn't accept can't be "worth it", whatever its points.
					verdict: illegal
						? { worth: false, reason: illegal }
						: net > 0
							? { worth: true, reason: `${formatPts(net)} more than keeping your team${r.hits ? `, after −${r.hits} in hits` : ''}` }
							: { worth: false, reason: `${formatPts(-net)} fewer than keeping your team${r.hits ? `, after −${r.hits} in hits` : ''}` },
					overBy: over,
				};
			}),
		];
		const maxTwxp = Math.max(...all.map(a => a.twxp));
		const minTwxp = Math.min(...all.map(a => a.twxp));
		const range = maxTwxp - minTwxp || 1;
		return all.map(a => ({
			...a,
			barWidth: 30 + ((a.twxp - minTwxp) / range) * 70,
		}));
	});

	// Position color helper
	// --- Solver integration ---
	let sellingOptions = $derived(new Map<number, number[]>(
		(squadData?.squad || []).filter((p: any) => p.selling_options).map((p: any) => [p.element_id, p.selling_options])
	));
	function asSquadPlayer(id: number): SquadPlayer | null {
		const own = baseSquad.find((p) => p.element_id === id);
		if (own) return own;
		const p = allPlayers.find((x) => x.element_id === id);
		if (!p) return null;
		return {
			element_id: p.element_id, web_name: p.web_name, element_type: p.element_type,
			team_code: p.team_code, team_short: p.team_short,
			current_price: p.now_cost, purchase_price: p.now_cost, selling_price: p.now_cost,
			projections: p.projections || [], bcv: p.bcv,
		};
	}
	// The previewed plan's line-up for the week the pitch is showing.
	let previewDetail = $derived.by(() => {
		if (!solverPreview) return null;
		const squad = solverPreview.squadIds.map(asSquadPlayer).filter(Boolean) as SquadPlayer[];
		return bestXiDetail(squad.map((p) => solverPlayer(p, planGws)), viewWeek);
	});
	let previewStarting = $derived((previewDetail?.starters ?? []).map(asSquadPlayer).filter(Boolean) as SquadPlayer[]);
	let previewBench = $derived((previewDetail?.bench ?? []).map(asSquadPlayer).filter(Boolean) as SquadPlayer[]);
	let previewGw = $derived(planGws[viewWeek]);

	// --- Fixtures for the pitch ---
	let fixtureData = $state<{ teams: Record<string, string>; fixtures: any[] } | null>(null);
	let fixturesFor = '';
	$effect(() => {
		if (!planGws.length) return;
		const key = `${planGws[0]}-${planGws[planGws.length - 1]}`;
		if (key === fixturesFor) return;
		fixturesFor = key;
		fetch(`/api/fixtures?from=${planGws[0]}&to=${planGws[planGws.length - 1]}`)
			.then((r) => (r.ok ? r.json() : null))
			.then((d) => { if (d && !d.error) fixtureData = d; });
	});
	// "gw:team" -> that week's opponents with FPL difficulty; empty for a blank.
	let fixtureLabels = $derived.by(() => {
		const m = new Map<string, { label: string; fdr: number }[]>();
		for (const f of fixtureData?.fixtures ?? []) {
			const h = `${f.event}:${f.team_h}`, a = `${f.event}:${f.team_a}`;
			m.set(h, [...(m.get(h) ?? []), { label: `${fixtureData!.teams[f.team_a]} (H)`, fdr: f.team_h_difficulty }]);
			m.set(a, [...(m.get(a) ?? []), { label: `${fixtureData!.teams[f.team_h]} (A)`, fdr: f.team_a_difficulty }]);
		}
		return m;
	});
	let gwFirstKickoff = $derived.by(() => {
		const m = new Map<number, string>();
		for (const f of fixtureData?.fixtures ?? []) if (!m.has(f.event) || f.kickoff_time < m.get(f.event)!) m.set(f.event, f.kickoff_time);
		return m;
	});
	function pitchWeekInfo(p: SquadPlayer) {
		const team = teamIdOf.get(p.element_id);
		const pts = (p.projections || []).find((x) => x.gw === viewGw)?.pts;
		return {
			fixtures: (team !== undefined ? fixtureLabels.get(`${viewGw}:${team}`) : undefined) ?? [],
			pts: pts != null ? formatPts(pts) : null,
			known: !!fixtureData && team !== undefined,
		};
	}
	// A transfer's own gain: the incoming player's decayed points minus the
	// outgoing one's, from the week it's made (weights as in the plan).
	let planWeights = $derived(horizonWeights(planGws, decay, excludedGws, heldGws));
	function transferGain(t: PlanTransfer): number {
		let g = 0;
		planGws.forEach((gw, i) => {
			if (gw < t.gw) return;
			const pin = (t.in.projections || []).find((x) => x.gw === gw)?.pts ?? 0;
			const pout = (t.out.projections || []).find((x) => x.gw === gw)?.pts ?? 0;
			g += (pin - pout) * (planWeights[i] ?? Math.pow(decay, i));
		});
		return g;
	}
	function fmtKickoff(iso: string | undefined) {
		if (!iso) return '';
		return new Date(iso).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
	}

	// --- Chips in the planner ---
	let chipWindows = $derived((squadData?.chips_available ?? []) as { name: string; start: number; stop: number }[]);
	// Chips that can go in a week: available in that week's window and not already planned elsewhere in it.
	function chipsForWeek(gw: number): ChipName[] {
		return chipWindows
			.filter((w) => gw >= w.start && gw <= w.stop)
			.filter((w) => !Object.entries(planChips).some(([g, c]) => c === w.name && +g !== gw && +g >= w.start && +g <= w.stop))
			.map((w) => w.name as ChipName);
	}
	function setChip(gw: number, chip: ChipName | '') {
		const next = { ...planChips };
		const fh = { ...freeHitIds };
		if (!chip) delete next[gw]; else next[gw] = chip;
		if (chip === 'freehit') {
			if (currentTransfers.some((t) => t.gw === gw)) currentTransfers = currentTransfers.filter((t) => t.gw !== gw);
			fh[gw] = (planEval.weeks.find((w) => w.gw === gw)?.squad ?? baseSquad).map((p) => p.element_id);
		} else delete fh[gw];
		planChips = next;
		freeHitIds = fh;
	}

	// Load a week-by-week solver plan into the planner.
	function useMultiPlan(plan: MultiPlan) {
		const held = new Map(baseSquad.map((p) => [p.element_id, p]));
		const transfers: PlanTransfer[] = [];
		const chips: Record<number, ChipName> = {};
		const fh: Record<number, number[]> = {};
		for (const w of plan.result.weeks) {
			const gw = plan.gws[w.t];
			if (w.chip) chips[gw] = w.chip;
			if (w.chip === 'freehit') { fh[gw] = [...w.squad]; continue; }
			for (const t of w.transfers) {
				const out = held.get(t.out);
				const inP = asSquadPlayer(t.in);
				if (!out || !inP) continue;
				const bought = { ...inP, purchase_price: inP.current_price, selling_price: inP.current_price };
				transfers.push({ gw, out, in: bought });
				held.delete(t.out);
				held.set(t.in, bought);
			}
		}
		currentTransfers = transfers;
		lineups = {};
		captains = {};
		planChips = chips;
		freeHitIds = fh;
		viewWeek = 0;
		clearPreview();
	}

	function useSolverPlan(transfers: { out: number; in: number }[], chip?: ChipName) {
		const gw = planGws[0];
		// A solver wildcard plays the Wildcard that week (its transfers are then free); any other plan drops one set there.
		const chips = { ...planChips };
		if (chip) chips[gw] = chip; else if (chips[gw] === 'wildcard') delete chips[gw];
		planChips = chips;
		const pairs = transfers.map((t) => ({ gw, out: asSquadPlayer(t.out)!, in: asSquadPlayer(t.in)! })).filter((t) => t.out && t.in);
		currentTransfers = pairs;
		lineups = {};
		clearPreview();
	}

	function positionBg(elementType: number): string {
		const colors: Record<number, string> = {
			1: 'bg-amber-500/15 text-amber-400',
			2: 'bg-emerald-500/15 text-emerald-400',
			3: 'bg-blue-500/15 text-blue-400',
			4: 'bg-red-500/15 text-red-400',
		};
		return colors[elementType] || '';
	}

	// Fixture difficulty color (placeholder)
	function fixtureDifficultyClass(_difficulty: number): string {
		const classes: Record<number, string> = {
			1: 'text-emerald-400 bg-emerald-500/10',
			2: 'text-emerald-300 bg-emerald-500/5',
			3: 'text-[var(--color-text-1)]',
			4: 'text-orange-400 bg-orange-500/10',
			5: 'text-red-400 bg-red-500/10',
		};
		return classes[_difficulty] || 'text-[var(--color-text-2)]';
	}
</script>

<svelte:head>
	<title>My Team — FPL Sorted</title>
</svelte:head>

<OfflineBar firstGw={planGws[0] ?? 1} currentId={squadData?.manager?.id ?? null} />

{#if !squadData}
	<!-- ═══════════════════════════════════════════════════════════════
	     SQUAD LOADER
	     ═══════════════════════════════════════════════════════════════ -->
	<div class="loader-container">
		<section class="loader-card">
			<div class="loader-icon">
				<svg width="48" height="48" viewBox="0 0 48 48" fill="none">
					<circle cx="24" cy="24" r="20" stroke="var(--color-surface-4)" stroke-width="2" />
					<circle cx="24" cy="24" r="8" stroke="var(--color-accent)" stroke-width="1.5" fill="none" />
					<path d="M24 4 L24 8 M24 40 L24 44 M4 24 L8 24 M40 24 L44 24" stroke="var(--color-surface-4)" stroke-width="1.5" stroke-linecap="round" />
				</svg>
			</div>
			<h1 class="font-display font-bold text-3xl mb-1 text-[var(--color-text-0)]">Transfer Planner</h1>
			<p class="text-[var(--color-text-2)] text-sm mb-8 leading-relaxed max-w-sm text-center">
				Search by team or manager name, or enter your ID.<br />
				Your ID is in the URL after <code class="font-mono text-[10px] bg-[var(--color-surface-3)] px-1.5 py-0.5 rounded text-[var(--color-accent-light)]">/entry/</code>
			</p>
			<TeamPicker {loading} onload={(id) => loadSquad(id)} />
			{#if errorMsg}
				<p class="text-[var(--color-fall)] text-sm mt-4 text-center">{errorMsg}</p>
			{/if}
		</section>
	</div>
{:else}
	<div class="page-shell">
		<!-- ═══════════════════════════════════════════════════════════════
		     TOP BAR
		     ═══════════════════════════════════════════════════════════════ -->
		<header class="top-bar">
			<div class="top-bar-inner">
				<!-- Left: Team info -->
				<div class="top-bar-team">
					<div class="flex items-center gap-1.5 min-w-0">
						<h1 class="font-display font-bold text-xl truncate">{squadData.manager.team_name}</h1>
						<button class="save-star" class:on={teamSaved} onclick={toggleTeamSaved}
							title={teamSaved ? 'Saved — click to remove' : 'Save this team'}
							aria-label={teamSaved ? 'Remove from saved teams' : 'Save this team'}>
							<svg width="17" height="17" viewBox="0 0 24 24" fill={teamSaved ? 'currentColor' : 'none'} stroke="currentColor"
								stroke-width="1.8" stroke-linejoin="round" aria-hidden="true">
								<path d="M12 3.5l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.8l-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z" />
							</svg>
						</button>
					</div>
					<p class="top-bar-meta">
						{squadData.manager.name} · GW{squadData.gameweek} · Rank {formatRank(squadData.manager.overall_rank)}
					</p>
				</div>
				<!-- Right: Stats strip -->
				<div class="top-bar-stats">
					<div class="stat-cell">
						<select
							bind:value={freeTransfers}
							class="stat-select"
						>
							<option value={0}>0 FT</option>
							<option value={1}>1 FT</option>
							<option value={2}>2 FT</option>
							<option value={3}>3 FT</option>
							<option value={4}>4 FT</option>
							<option value={5}>5 FT</option>
							<option value={15}>WC/FH</option>
						</select>
						<span class="stat-label">{declaredTransfers.length > 0 ? `${effectiveFreeTransfers} left` : 'Transfers'}</span>
					</div>
					<div class="stat-cell" title={workingBank < 0 ? 'These transfers cost more than you have' : ''}>
						<span class="stat-value font-mono" class:is-bad={workingBank < 0}>{workingBank < 0 ? `−${formatPrice(-workingBank)}` : formatPrice(workingBank)}</span>
						<span class="stat-label" class:is-bad={workingBank < 0}>{workingBank < 0 ? `Over budget GW${viewGw}` : viewWeek > 0 ? `Bank GW${viewGw}` : 'Bank'}</span>
					</div>
					<div class="stat-cell">
						<span class="stat-value font-mono">{formatPrice(squadData.squad_value)}</span>
						<span class="stat-label">Value</span>
					</div>
					<div class="stat-cell">
						<span class="stat-value font-mono" class:is-bad={transferCost > 0} class:is-good={transferCost === 0}>
							{transferCost > 0 ? `-${transferCost}` : '0'}
						</span>
						<span class="stat-label">Cost</span>
					</div>
					<div class="stat-cell">
						<span class="stat-value font-mono text-[var(--color-accent-light)]">{formatPts(workingTWxP)}</span>
						<span class="stat-label">TWxP</span>
					</div>
				</div>
			</div>
		</header>

		<!-- ═══════════════════════════════════════════════════════════════
		     DECLARE ACTUAL TRANSFERS (Collapsible)
		     ═══════════════════════════════════════════════════════════════ -->
		<section class="declare-section">
			<button
				onclick={() => declaredSectionOpen = !declaredSectionOpen}
				class="declare-toggle"
			>
				<div class="flex items-center gap-3">
					<span class="declare-icon">⚠</span>
					<div>
						<span class="declare-title">Declare Actual Transfers</span>
						{#if declaredTransfers.length > 0}
							<span class="declare-count">{declaredTransfers.length}</span>
						{/if}
					</div>
				</div>
				<svg class="declare-chevron {declaredSectionOpen ? 'rotate-180' : ''}" width="16" height="16" viewBox="0 0 16 16" fill="none">
					<path d="M4 6L8 10L12 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
				</svg>
			</button>

			{#if declaredSectionOpen}
				<div class="declare-body">
					{#if declaredTransfers.length > 0}
						<div class="space-y-2 mb-3">
							{#each declaredTransfers as t, i}
								<div class="transfer-pill">
									<img src={teamBadgeUrl(t.out.team_code)} alt="" class="w-4 h-4" />
									<span class="text-[var(--color-fall)] text-xs font-medium">{t.out.web_name}</span>
									<svg class="w-3 h-3 text-[var(--color-text-3)]" viewBox="0 0 16 16" fill="none"><path d="M3 8h10M10 5l3 3-3 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
									<img src={teamBadgeUrl(t.in.team_code)} alt="" class="w-4 h-4" />
									<span class="text-[var(--color-rise)] text-xs font-medium">{t.in.web_name}</span>
									<span class="font-mono text-[10px] text-[var(--color-text-2)] ml-auto">{formatPrice(t.in.current_price)}</span>
									<button onclick={() => removeDeclaredTransfer(i)} class="ml-2 text-[var(--color-text-3)] hover:text-[var(--color-fall)] text-xs leading-none">✕</button>
								</div>
							{/each}
						</div>
					{/if}

					{#if declareMode}
						{#if declareStep === 'select-out'}
							<div class="space-y-2">
								<p class="text-[var(--color-text-1)] text-xs font-medium">Who did you sell?</p>
								<div class="declare-player-list">
									{#each rawSquad.filter(p => !declaredTransfers.some(t => t.out.element_id === p.element_id)) as player}
										<button onclick={() => selectDeclareOut(player)} class="declare-player-row">
											<img src={teamBadgeUrl(player.team_code)} alt="" class="w-4 h-4" />
											<span class="flex-1 text-xs">{player.web_name}</span>
											<span class="text-[var(--color-text-3)] text-[10px]">{POSITIONS[player.element_type]}</span>
											<span class="font-mono text-[10px] text-[var(--color-text-2)]">{formatPrice(player.selling_price)}</span>
										</button>
									{/each}
								</div>
								<button onclick={cancelDeclare} class="text-[var(--color-text-3)] text-[10px] hover:text-[var(--color-text-1)]">Cancel</button>
							</div>
						{:else if declareStep === 'search-in' && declareOutPlayer}
							<div class="space-y-2">
								<p class="text-[var(--color-text-1)] text-xs font-medium">
									Sold <span class="text-[var(--color-fall)]">{declareOutPlayer.web_name}</span> — who came in?
								</p>
								<input
									type="text"
									placeholder="Search replacement..."
									bind:value={declareSearchQuery}
									oninput={onDeclareSearchInput}
									class="panel-search-input"
								/>
								{#if declareSearchResults.length > 0}
									<div class="declare-player-list">
										{#each declareSearchResults as player}
											<button onclick={() => completeDeclareTransfer(player)} class="declare-player-row">
												<img src={teamBadgeUrl(player.team_code)} alt="" class="w-4 h-4" />
												<span class="flex-1 text-xs">{player.web_name}</span>
												<span class="text-[var(--color-text-3)] text-[10px]">{player.team_short}</span>
												<span class="font-mono text-[10px]">{formatPrice(player.now_cost)}</span>
											</button>
										{/each}
									</div>
								{:else if declareSearchQuery.length >= 2 && !declareSearching}
									<p class="text-[var(--color-text-3)] text-[10px]">No players found.</p>
								{/if}
								<button onclick={cancelDeclare} class="text-[var(--color-text-3)] text-[10px] hover:text-[var(--color-text-1)]">Cancel</button>
							</div>
						{:else if declareStep === 'confirm-prices' && declareOutPlayer && declareInPlayer}
							<div class="space-y-3">
								<p class="text-[var(--color-text-1)] text-xs font-medium">Confirm transfer prices</p>
								<div class="flex items-center gap-2 text-xs">
									<span class="text-[var(--color-fall)]">{declareOutPlayer.web_name}</span>
									<span class="text-[var(--color-text-3)]">→</span>
									<span class="text-[var(--color-rise)]">{declareInPlayer.web_name}</span>
								</div>
								<div class="flex gap-3">
									<div class="flex-1">
										<label class="text-[9px] text-[var(--color-text-3)] uppercase tracking-wider block mb-1">Sold for (£m)</label>
										<input type="number" step="0.1" bind:value={declareSellPrice}
											class="w-full px-2 py-1.5 rounded bg-[var(--color-surface-0)] border border-[var(--color-surface-4)] text-[var(--color-text-0)] font-mono text-xs focus:outline-none focus:border-[var(--color-accent)]" />
									</div>
									<div class="flex-1">
										<label class="text-[9px] text-[var(--color-text-3)] uppercase tracking-wider block mb-1">Bought for (£m)</label>
										<input type="number" step="0.1" bind:value={declareBuyPrice}
											class="w-full px-2 py-1.5 rounded bg-[var(--color-surface-0)] border border-[var(--color-surface-4)] text-[var(--color-text-0)] font-mono text-xs focus:outline-none focus:border-[var(--color-accent)]" />
									</div>
								</div>
								<div class="flex gap-2">
									<button onclick={confirmDeclareTransfer}
										class="px-3 py-1.5 rounded bg-[var(--color-accent)] text-white text-xs font-medium hover:bg-[var(--color-accent-light)]">
										Confirm
									</button>
									<button onclick={cancelDeclare} class="text-[var(--color-text-3)] text-xs hover:text-[var(--color-text-1)]">Cancel</button>
								</div>
							</div>
						{/if}
					{:else}
						<button onclick={startDeclareTransfer} class="declare-add-btn">
							+ Declare a transfer
						</button>
					{/if}
				</div>
			{/if}
		</section>

		<!-- ═══════════════════════════════════════════════════════════════
		     PLANNED TRANSFERS STRIP
		     ═══════════════════════════════════════════════════════════════ -->
		{#if currentTransfers.length > 0 || Object.keys(lineups).length > 0 || Object.keys(captains).length > 0 || Object.keys(planChips).length > 0}
			<section class="transfers-strip">
				<div class="transfers-strip-header">
					<div class="flex items-center gap-3 min-w-0">
						<h2 class="font-display font-semibold text-sm">Planned Transfers</h2>
						{#each planEval.weeks.filter((w) => w.bank < 0) as w}
							<span class="over-budget-badge" role="status">
								<svg class="w-3.5 h-3.5" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 5.5v3.5M8 11.2v.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M7.13 2.5a1 1 0 0 1 1.74 0l5.4 9.5a1 1 0 0 1-.87 1.5H2.6a1 1 0 0 1-.87-1.5z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>
								GW{w.gw}: over budget by {formatPrice(-w.bank)}m — FPL won't allow this
							</span>
						{/each}
					</div>
					<div class="flex gap-2">
						<button onclick={saveAsOption} class="strip-btn strip-btn--accent">
							Save as Option {String.fromCharCode(65 + savedOptions.length)}
						</button>
						<button onclick={resetTransfers} class="strip-btn strip-btn--ghost">
							Reset
						</button>
					</div>
				</div>
				<div class="plan-weeks">
					{#each planEval.weeks.filter((w) => w.transfersMade || w.manualLineup || w.manualCaptain || w.chip) as w}
						<div class="plan-week">
							<button class="plan-week-head" onclick={() => (viewWeek = planGws.indexOf(w.gw))} title="Show this week on the pitch">
								<span class="gw-tag">GW{w.gw}</span>
								{#if w.chip}<span class="chip-tag">{CHIP_LABEL[w.chip]}</span>{/if}
								<span class="plan-week-meta">
									{#if w.chip === 'freehit'}
										{@const real = new Set((planEval.weeks[planGws.indexOf(w.gw) - 1]?.squad ?? baseSquad).map((p) => p.element_id))}
										In for the week: {w.squad.filter((p) => !real.has(p.element_id)).map((p) => p.web_name).join(', ') || 'no changes yet'}
									{/if}
									{#if w.transfersMade}
										{w.transfersMade} transfer{w.transfersMade > 1 ? 's' : ''} ·
										{w.freeTransfers === Infinity ? 'unlimited' : `${w.freeTransfers} free`}{w.hits ? ` · −${w.hits} hit` : ' · no hit'}
									{/if}
									{#if w.manualLineup}{w.transfersMade ? ' · ' : ''}line-up picked by hand{/if}
									{#if w.manualCaptain}{w.transfersMade || w.manualLineup ? ' · ' : ''}{w.squad.find((p) => p.element_id === w.captain)?.web_name} captain{/if}
								</span>
							</button>
							<div class="transfers-strip-list">
								{#each currentTransfers.map((t, i) => ({ t, i })).filter((x) => x.t.gw === w.gw) as { t, i }}
									{@const gain = transferGain(t)}
									<div class="transfer-pill transfer-pill--lg">
										<img src={teamBadgeUrl(t.out.team_code)} alt="" class="w-5 h-5" />
										<span class="text-[var(--color-fall)] text-xs font-semibold">{t.out.web_name}</span>
										<span class="font-mono text-[10px] text-[var(--color-text-3)]">{formatPrice(t.out.selling_price)}</span>
										<svg class="w-3.5 h-3.5 text-[var(--color-text-3)]" viewBox="0 0 16 16" fill="none"><path d="M3 8h10M10 5l3 3-3 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
										<img src={teamBadgeUrl(t.in.team_code)} alt="" class="w-5 h-5" />
										<span class="text-[var(--color-rise)] text-xs font-semibold">{t.in.web_name}</span>
										<span class="font-mono text-[10px] text-[var(--color-text-3)]">{formatPrice(t.in.current_price)}</span>
										<span class="font-mono text-[10px] ml-auto {gain > 0 ? 'text-[var(--color-rise)]' : 'text-[var(--color-fall)]'}" title="Their own time-weighted points from GW{t.gw} on, before line-ups">
											{gain > 0 ? '+' : ''}{formatPts(gain)}
										</span>
										<button onclick={() => removeCurrentTransfer(i)} class="ml-2 text-[var(--color-text-3)] hover:text-[var(--color-fall)]" aria-label="Remove transfer">
											<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>
										</button>
									</div>
								{/each}
							</div>
						</div>
					{/each}
				</div>
			</section>
		{/if}

		<!-- ═══════════════════════════════════════════════════════════════
		     MAIN SPLIT LAYOUT: Pitch (left) + Panel (right)
		     ═══════════════════════════════════════════════════════════════ -->
		<div class="main-split">
			<div class="main-left">
				<div class="view-toggle-bar">
					<div class="view-toggle-pills">
						<button
							onclick={() => viewMode = 'pitch'}
							class="view-pill {viewMode === 'pitch' ? 'view-pill--active' : ''}"
						>Pitch</button>
						<button
							onclick={() => viewMode = 'list'}
							class="view-pill {viewMode === 'list' ? 'view-pill--active' : ''}"
						>List</button>
					</div>
					{#if selectedPlayer}
						{@const sel = selectedPlayer}
						{@const starts = !!week && week.squad.slice(0, 11).some((p) => p.element_id === sel.element_id)}
						<span class="flex items-center gap-2 text-[10px] text-[var(--color-accent-light)]">
							<span><strong class="font-semibold">{sel.web_name}</strong> selected · click another player to swap, or pick a replacement on the right</span>
							{#if starts && week?.captain !== sel.element_id}
								<button class="make-cap" onclick={() => { captains = { ...captains, [viewGw]: sel.element_id }; deselectPlayer(); }}>Make captain GW{viewGw}</button>
							{/if}
							<button onclick={deselectPlayer} class="text-[var(--color-text-3)] hover:text-[var(--color-fall)]" aria-label="Clear selection">✕</button>
						</span>
					{/if}
				</div>

				{#if planGws.length}
					{@const wk = week}
					<div class="gw-nav">
						<div class="gw-nav-row">
							<button class="gw-nav-btn" disabled={viewWeek === 0} onclick={() => (viewWeek = viewWeek - 1)} aria-label="Previous gameweek">
								<svg viewBox="0 0 16 16" width="15" height="15" fill="none"><path d="M10 4L6 8l4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" /></svg>
							</button>
							<div class="gw-nav-mid">
								<div class="gw-nav-title">Gameweek {viewGw}<span class="gw-nav-date">{fmtKickoff(gwFirstKickoff.get(viewGw))}</span></div>
								{#if solverPreview && previewDetail}
									<div class="gw-nav-meta">Solver preview · {formatPts(previewDetail.points)} pts</div>
								{:else if wk}
									<div class="gw-nav-meta">
										{wk.freeTransfers === Infinity ? 'Unlimited transfers' : `${wk.freeTransfers} free transfer${wk.freeTransfers === 1 ? '' : 's'}`}
										· {wk.transfersMade} made{wk.hits ? ` (−${wk.hits})` : ''}
										· {formatPts(wk.points)} pts
									</div>
								{/if}
							</div>
							<button class="gw-nav-btn" disabled={viewWeek >= planGws.length - 1} onclick={() => (viewWeek = viewWeek + 1)} aria-label="Next gameweek">
								<svg viewBox="0 0 16 16" width="15" height="15" fill="none"><path d="M6 4l4 4-4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" /></svg>
							</button>
						</div>
						<div class="gw-chips">
							{#each planGws as g, i}
								{@const w = planEval.weeks[i]}
								<button class="gw-chip" class:on={i === viewWeek} onclick={() => (viewWeek = i)} title={w?.transfersMade ? `${w.transfersMade} transfer${w.transfersMade > 1 ? 's' : ''}` : ''}>
									{g}
									{#if w && (w.transfersMade || w.manualLineup || w.manualCaptain || w.chip)}<span class="gw-chip-dot" class:lineup={!w.transfersMade && !w.chip} class:chip={!!w.chip}></span>{/if}
								</button>
							{/each}
						</div>
						{#if !solverPreview && (chipsForWeek(viewGw).length || planChips[viewGw])}
							<div class="gw-chip-pick">
								<span>Chip</span>
								<select value={planChips[viewGw] ?? ''} onchange={(e) => setChip(viewGw, (e.currentTarget as HTMLSelectElement).value as ChipName | '')}>
									<option value="">None</option>
									{#each [...new Set([...chipsForWeek(viewGw), ...(planChips[viewGw] ? [planChips[viewGw]] : [])])] as c}
										<option value={c}>{CHIP_LABEL[c]}</option>
									{/each}
								</select>
								{#if planChips[viewGw] === 'freehit'}<span class="gw-chip-hint">Transfers this week change only the Free Hit squad.</span>{/if}
							</div>
						{/if}
						{#if !solverPreview && wk?.manualLineup}
							<div class="gw-nav-note">
								You've picked this week's line-up by hand.
								<button onclick={() => { const n = { ...lineups }; delete n[viewGw]; lineups = n; }}>Use the best XI</button>
							</div>
						{/if}
						{#if !solverPreview && wk?.manualCaptain}
							<div class="gw-nav-note">
								You've picked this week's captain.
								<button onclick={() => { const n = { ...captains }; delete n[viewGw]; captains = n; }}>Captain the top starter</button>
							</div>
						{/if}
						{#if !solverPreview && wk?.problems.length}
							<div class="gw-nav-warn">{wk.problems.join(' · ')}</div>
						{/if}
					</div>
				{/if}

				{#if solverPreview}
					<div class="preview-banner" role="status">
						<div class="min-w-0">
							<span class="preview-kicker">Solver preview · GW{previewGw}</span>
							<span class="preview-title">{solverPreview.label}</span>
						</div>
						<div class="preview-actions">
							<button class="preview-plans" onclick={() => document.querySelector('.sp-row.is-previewed')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}>Back to plans</button>
							<button class="preview-back" onclick={clearPreview}>Back to my team</button>
						</div>
					</div>
				{/if}
				{#if viewMode === 'pitch'}
					<PitchView
						starting={solverPreview ? previewStarting : starting11}
						bench={solverPreview ? previewBench : bench}
						onPlayerClick={solverPreview ? undefined : onPitchPlayerClick}
						selectedId={solverPreview ? null : selectedPlayer?.element_id}
						captainId={solverPreview ? (previewDetail?.captain ?? null) : (week?.captain ?? null)}
						weekInfo={pitchWeekInfo}
						newIds={solverPreview ? solverPreview.transfers.map((t) => t.in) : []}
					/>
				{:else}
					<!-- LIST VIEW -->
					<section class="list-view">
						<div class="list-inner">
						<div class="list-header" style="grid-template-columns: 2.5fr 48px 56px repeat({gwColumns.length}, minmax(36px,1fr)) 52px 48px 32px;">
							<span>Player</span>
							<span class="text-center">Pos</span>
							<span class="text-right">Price</span>
							{#each gwColumns as gw}
								<span class="text-center">GW{gw}</span>
							{/each}
							<span class="text-right">TWxP</span>
							<span class="text-right">VFM</span>
							<span></span>
						</div>

						<!-- Starting XI -->
						<div class="list-body">
							{#each starting11 as player}
								<div class="list-row" style="grid-template-columns: 2.5fr 48px 56px repeat({gwColumns.length}, minmax(36px,1fr)) 52px 48px 32px;">
									<div class="flex items-center gap-2 min-w-0">
										<img src={teamBadgeUrl(player.team_code)} alt="" class="w-4 h-4 flex-shrink-0" />
										<a href="/player/{player.element_id}" class="text-xs font-medium truncate hover:text-[var(--color-accent-light)]">
											{player.web_name}
										</a>
									</div>
									<div class="flex justify-center">
										<span class="pos-badge {positionBg(player.element_type)}">{POSITIONS[player.element_type]}</span>
									</div>
									<div class="text-right font-mono text-[10px]">{formatPrice(player.current_price)}</div>
									{#each gwColumns as gw}
										<div class="text-center font-mono text-[10px] rounded px-0.5 py-0.5"
											style="background: {(player.projections || []).find(p => p.gw === gw)?.pts != null ? squadGwCellColor((player.projections || []).find(p => p.gw === gw)?.pts ?? 0, gw) : 'transparent'}">
											{getPlayerGwPts(player, gw)}
										</div>
									{/each}
									<div class="text-right font-mono text-[11px] font-semibold text-[var(--color-accent-light)]">
										{formatPts(calculatePlayerTWxP(player.projections))}
									</div>
									<div class="text-right font-mono text-[10px] text-[var(--color-text-2)]">{formatVFM(playerVFM(player))}</div>
									<div class="flex justify-center">
										<button
											onclick={() => startTransferOut(player)}
											disabled={transferMode}
											class="list-transfer-btn"
											title="Transfer out"
										>
											<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20 12H4m0 0l6-6m-6 6l6 6"/></svg>
										</button>
									</div>
								</div>
							{/each}
						</div>

						<!-- Bench separator -->
						<div class="list-bench-sep">
							<span>Bench</span>
						</div>

						<div class="list-body list-body--bench">
							{#each bench as player}
								<div class="list-row" style="grid-template-columns: 2.5fr 48px 56px repeat({gwColumns.length}, minmax(36px,1fr)) 52px 48px 32px;">
									<div class="flex items-center gap-2 min-w-0">
										<img src={teamBadgeUrl(player.team_code)} alt="" class="w-4 h-4 flex-shrink-0" />
										<a href="/player/{player.element_id}" class="text-xs truncate hover:text-[var(--color-accent-light)]">
											{player.web_name}
										</a>
									</div>
									<div class="flex justify-center">
										<span class="pos-badge {positionBg(player.element_type)}">{POSITIONS[player.element_type]}</span>
									</div>
									<div class="text-right font-mono text-[10px]">{formatPrice(player.current_price)}</div>
									{#each gwColumns as gw}
										<div class="text-center font-mono text-[10px] rounded px-0.5 py-0.5"
											style="background: {(player.projections || []).find(p => p.gw === gw)?.pts != null ? squadGwCellColor((player.projections || []).find(p => p.gw === gw)?.pts ?? 0, gw) : 'transparent'}">
											{getPlayerGwPts(player, gw)}
										</div>
									{/each}
									<div class="text-right font-mono text-[11px] text-[var(--color-text-2)]">
										{formatPts(calculatePlayerTWxP(player.projections))}
									</div>
									<div class="text-right font-mono text-[10px] text-[var(--color-text-2)]">{formatVFM(playerVFM(player))}</div>
									<div class="flex justify-center">
										<button
											onclick={() => startTransferOut(player)}
											disabled={transferMode}
											class="list-transfer-btn"
											title="Transfer out"
										>
											<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20 12H4m0 0l6-6m-6 6l6 6"/></svg>
										</button>
									</div>
								</div>
							{/each}
						</div>
						</div>
					</section>
				{/if}
			</div>

			<!-- RIGHT: Player Browser (always visible) -->
			<aside class="main-right">
				<div class="view-toggle-bar">
					<div class="view-toggle-pills">
						<button onclick={() => { backToSolver = false; rightMode = 'data'; }} class="view-pill {rightMode === 'data' ? 'view-pill--active' : ''}">Data</button>
						<button onclick={() => { backToSolver = false; rightMode = 'solver'; }} class="view-pill {rightMode === 'solver' ? 'view-pill--active' : ''}">Solver</button>
					</div>
				</div>
				<div class="panel-sticky" class:hidden={rightMode !== 'data'}>
					<!-- Selected player banner (compact, only when player clicked) -->
					{#if transferOutPlayer}
						<div class="panel-card" style="padding: 8px 12px;">
							<div class="flex items-center gap-2">
								<img src="https://fantasy.premierleague.com/dist/img/shirts/standard/shirt_{transferOutPlayer.team_code}{transferOutPlayer.element_type === 1 ? '_1' : ''}-66.webp" alt="" class="w-6 h-8 flex-shrink-0" />
								<div class="flex-1 min-w-0">
									<div class="text-[11px] font-semibold truncate">{transferOutPlayer.web_name}</div>
									<div class="text-[9px] text-[var(--color-text-3)]">Sell {formatPrice(transferOutPlayer.selling_price)} · Budget {formatPrice(workingBank + transferOutPlayer.selling_price)}</div>
								</div>
								<button class="text-[10px] font-semibold text-[var(--color-accent-light)] hover:text-[var(--color-text-0)] flex-shrink-0" onclick={() => openRuleFor(transferOutPlayer!.element_id)}>Player rule</button>
								<label class="flex items-center gap-1 cursor-pointer flex-shrink-0">
									<input type="checkbox" bind:checked={budgetFilterOn} class="w-3 h-3 rounded accent-[var(--color-accent)]" />
									<span class="text-[8px] text-[var(--color-text-2)]">Affordable</span>
								</label>
								<button onclick={cancelTransfer} class="text-[var(--color-text-3)] hover:text-[var(--color-fall)] p-0.5 flex-shrink-0">
									<svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>
								</button>
							</div>
						</div>
					{/if}

					<!-- Filters -->
					<div class="panel-card" style="padding: 6px 8px;">
						<input
							type="text"
							placeholder="Search players..."
							bind:value={searchQuery}
							class="panel-search-input w-full mb-1.5"
						/>
						<div class="flex gap-1 items-center">
							<select bind:value={filterPos}
								class="px-1 py-1 rounded bg-[var(--color-surface-0)] border border-[var(--color-surface-4)] text-[var(--color-text-1)] text-[9px] focus:outline-none focus:border-[var(--color-accent)]">
								<option value="">Pos</option>
								<option value="1">GKP</option>
								<option value="2">DEF</option>
								<option value="3">MID</option>
								<option value="4">FWD</option>
							</select>
							<select bind:value={filterTeam}
								class="px-1 py-1 rounded bg-[var(--color-surface-0)] border border-[var(--color-surface-4)] text-[var(--color-text-1)] text-[9px] focus:outline-none focus:border-[var(--color-accent)]">
								<option value="">Team</option>
								{#each availableTeams as team}
									<option value={team}>{team}</option>
								{/each}
							</select>
							<select bind:value={maxPriceFilter}
								class="px-1 py-1 rounded bg-[var(--color-surface-0)] border border-[var(--color-surface-4)] text-[var(--color-text-1)] text-[9px] focus:outline-none focus:border-[var(--color-accent)]">
								<option value="">Max £</option>
								<option value="4.5">4.5</option>
								<option value="5.0">5.0</option>
								<option value="5.5">5.5</option>
								<option value="6.0">6.0</option>
								<option value="6.5">6.5</option>
								<option value="7.0">7.0</option>
								<option value="7.5">7.5</option>
								<option value="8.0">8.0</option>
								<option value="9.0">9.0</option>
								<option value="10.0">10.0</option>
								<option value="12.0">12.0</option>
								<option value="15.0">15.0</option>
							</select>
							<select bind:value={sortBy} onchange={() => sortAsc = false}
								class="flex-1 px-1 py-1 rounded bg-[var(--color-surface-0)] border border-[var(--color-surface-4)] text-[var(--color-text-1)] text-[9px] focus:outline-none focus:border-[var(--color-accent)]">
								<optgroup label="Expected Points">
									<option value="twxp8">TWxP 8wk</option>
									<option value="twxp6">TWxP 6wk</option>
									<option value="xpts8">xPts 8wk</option>
									<option value="xpts6">xPts 6wk</option>
									<option value="ep_next">Next GW</option>
								</optgroup>
								<optgroup label="Value">
									<option value="vfm">VFM</option>
								</optgroup>
								<optgroup label="Underlying">
									<option value="xg">xG</option>
									<option value="xa">xA</option>
									<option value="xgi">xGI</option>
								</optgroup>
								<optgroup label="FPL">
									<option value="form">Form</option>
									<option value="points">Total Pts</option>
									<option value="transfers_in">Transfers In</option>
									<option value="minutes">Minutes</option>
									<option value="clean_sheets">CS</option>
									<option value="price">Price</option>
								</optgroup>
							</select>
						</div>
					</div>

					<!-- Column headers + player list -->
					<div class="panel-results">
						<table class="w-full text-[9px] border-collapse">
							<thead class="sticky top-0 bg-[var(--color-surface-2)] z-10">
								<tr class="text-[7px] text-[var(--color-text-3)] uppercase tracking-wider border-b border-[var(--color-surface-4)]">
									<th class="sticky left-0 bg-[var(--color-surface-2)] z-20 text-left py-1.5 pl-2 pr-1" style="min-width:96px;">Player</th>
									<th class="text-center py-1.5 cursor-pointer hover:text-[var(--color-text-0)] {sortBy === 'price' ? 'text-[var(--color-accent-light)]' : ''}"
										onclick={() => { if (sortBy === 'price') { sortAsc = !sortAsc; } else { sortBy = 'price'; sortAsc = false; }}}>£{sortBy === 'price' ? (sortAsc ? '↑' : '↓') : ''}</th>
									{#each panelGwColumns as gw}
										<th class="text-center py-1.5 cursor-pointer hover:text-[var(--color-text-0)] {sortBy === 'gw' && sortGw === gw ? 'text-[var(--color-accent-light)]' : ''}"
											onclick={() => { sortBy = 'gw'; sortGw = gw; sortAsc = false; }}>GW{gw}</th>
									{/each}
									<th class="text-center py-1.5 cursor-pointer hover:text-[var(--color-text-0)] {sortBy === 'vfm' ? 'text-[var(--color-accent-light)]' : ''}"
										onclick={() => { if (sortBy === 'vfm') { sortAsc = !sortAsc; } else { sortBy = 'vfm'; sortAsc = false; }}}
										title="Value For Money">VFM{sortBy === 'vfm' ? (sortAsc ? '↑' : '↓') : ''}</th>
									<th class="sticky right-0 bg-[var(--color-surface-2)] z-20 text-center py-1.5 pr-2 cursor-pointer hover:text-[var(--color-text-0)] text-[var(--color-accent-light)]"
										onclick={() => sortAsc = !sortAsc}>
										{#if sortBy === 'twxp8'}TWxP{:else if sortBy === 'twxp6'}TW6{:else if sortBy === 'xpts8'}Σ8{:else if sortBy === 'xpts6'}Σ6{:else if sortBy === 'ep_next'}Nxt{:else if sortBy === 'form'}Frm{:else if sortBy === 'points'}Pts{:else if sortBy === 'transfers_in'}TrI{:else if sortBy === 'xg'}xG{:else if sortBy === 'xa'}xA{:else if sortBy === 'xgi'}xGI{:else if sortBy === 'clean_sheets'}CS{:else if sortBy === 'minutes'}Min{:else if sortBy === 'price'}£{:else if sortBy === 'vfm'}VFM{:else}Val{/if}
										{sortAsc ? '↑' : '↓'}
									</th>
								</tr>
							</thead>
							<tbody>
							{#if !allPlayersLoaded}
								<!-- Skeleton rows to reserve space and avoid a blank floating table -->
								{#each Array(12) as _}
									<tr class="border-b border-[var(--color-surface-4)]/20">
										<td class="sticky left-0 bg-[var(--color-surface-2)] py-1.5 pl-2 pr-1">
											<div class="flex items-center gap-1.5">
												<div class="w-5 h-7 rounded bg-[var(--color-surface-4)]/40 flex-shrink-0"></div>
												<div class="flex-1 space-y-1">
													<div class="h-2 w-14 rounded bg-[var(--color-surface-4)]/40"></div>
													<div class="h-1.5 w-8 rounded bg-[var(--color-surface-4)]/25"></div>
												</div>
											</div>
										</td>
										<td colspan="99"></td>
									</tr>
								{/each}
							{:else if searchResults.length > 0}
								{#each searchResults as player}
									{@const vfm = playerVFM(player)}
									{@const short = transferBudget !== null ? player.now_cost - transferBudget : 0}
									<tr
										onclick={() => transferOutPlayer ? completeTransfer(player) : null}
										class="border-b border-[var(--color-surface-4)]/30 hover:bg-white/[0.03] transition-colors {transferOutPlayer ? 'cursor-pointer' : 'opacity-70'}"
									>
										<td class="sticky left-0 bg-[var(--color-surface-2)] z-10 py-1 pl-2 pr-1">
											<div class="flex items-center gap-1.5">
												<img src="https://fantasy.premierleague.com/dist/img/shirts/standard/shirt_{player.team_code}-66.webp" alt="" class="w-5 h-7 flex-shrink-0" />
												<div class="min-w-0">
													<div class="text-[10px] font-medium truncate text-[var(--color-text-0)] max-w-[68px]">{player.web_name}</div>
													<div class="text-[8px] text-[var(--color-text-3)]">{player.team_short}</div>
												</div>
											</div>
										</td>
										<td class="text-center font-mono {short > 0 ? 'text-[var(--color-fall)]' : 'text-[var(--color-text-1)]'}"
											title={short > 0 ? `${formatPrice(short)}m more than you have for this transfer` : ''}>
											{formatPrice(player.now_cost)}
											{#if short > 0}<div class="text-[8px] leading-none">{formatPrice(short)} short</div>{/if}
										</td>
										{#each panelGwColumns as gw}
											{@const pts = getPlayerGwPtsPanel(player, gw)}
											<td class="text-center font-mono rounded"
												style="background: {pts !== null ? panelGwCellColor(pts, gw) : 'transparent'}">
												{pts !== null ? formatPts(pts) : '-'}
											</td>
										{/each}
										<td class="text-center font-mono {vfm != null ? 'text-[var(--color-text-1)]' : 'text-[var(--color-text-3)]'}">{formatVFM(vfm)}</td>
										<td class="sticky right-0 bg-[var(--color-surface-2)] z-10 text-center font-mono font-semibold text-[var(--color-accent-light)] pr-2">
											{#if sortBy === 'twxp8'}{formatPts(calculatePlayerTWxP(player.projections || []))}
											{:else if sortBy === 'twxp6'}{formatPts(calculatePlayerTWxP((player.projections || []).slice(0, 6)))}
											{:else if sortBy === 'xpts8'}{formatPts((player.projections || []).slice(0, 8).reduce((s, p) => s + p.pts, 0))}
											{:else if sortBy === 'xpts6'}{formatPts((player.projections || []).slice(0, 6).reduce((s, p) => s + p.pts, 0))}
											{:else if sortBy === 'vfm'}{formatVFM(vfm)}
											{:else if sortBy === 'price'}{formatPrice(player.now_cost)}
											{:else if sortBy === 'ep_next'}{player.ep_next || '-'}
											{:else if sortBy === 'form'}{player.form || '-'}
											{:else if sortBy === 'points'}{player.total_points || 0}
											{:else if sortBy === 'transfers_in'}{(player.transfers_in_event || 0).toLocaleString()}
											{:else if sortBy === 'xg'}{player.expected_goals || '-'}
											{:else if sortBy === 'xa'}{player.expected_assists || '-'}
											{:else if sortBy === 'xgi'}{player.expected_goal_involvements || '-'}
											{:else if sortBy === 'clean_sheets'}{player.clean_sheets || 0}
											{:else if sortBy === 'minutes'}{player.minutes || 0}
											{:else if sortBy === 'gw'}{(() => { const v = getPlayerGwPtsPanel(player, sortGw); return v != null ? formatPts(v) : '-'; })()}
											{:else}{formatPts(calculatePlayerTWxP(player.projections || []))}
											{/if}
										</td>
									</tr>
								{/each}
							{:else}
								<tr><td colspan="99" class="p-4 text-center text-[var(--color-text-2)] text-[10px]">No players match</td></tr>
							{/if}
							</tbody>
						</table>
					</div>
				</div>
				{#if solverOpened}
					<div class="solver-pane" class:hidden={rightMode !== 'solver'}>
						<SolverPanel
							bind:this={solverPanel}
							squad={baseSquad}
							{sellingOptions}
							bank={baseBank}
							freeTransfers={effectiveFreeTransfers}
							{allPlayers}
							{allPlayersLoaded}
							{previewKey}
							bind:week={viewWeek}
							bind:weeks={horizonWeeks}
							bind:decay
							bind:excluded={excludedGws}
							bind:decayHeld={heldGws}
							rulesKey={managerId}
							preloadPlans={preloadPlans}
							chipsAvailable={chipWindows}
							onUseMultiPlan={useMultiPlan}
							onPreview={onSolverPreview}
							onUsePlan={useSolverPlan}
							onShowPitch={() => document.querySelector('.main-left')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
						/>
					</div>
				{/if}
			</aside>
		</div>

		<!-- ═══════════════════════════════════════════════════════════════
		     COMPARISON VIEW
		     ═══════════════════════════════════════════════════════════════ -->
		{#if savedOptions.length > 0}
			<section class="comparison-section">
				<div class="comparison-header">
					<h2 class="font-display font-semibold text-lg">Compare Options</h2>
					<span class="text-[var(--color-text-3)] text-[10px]">{savedOptions.length} option{savedOptions.length > 1 ? 's' : ''} saved</span>
				</div>

				<div class="comparison-grid">
					{#each comparisonData as item, i}
						<div class="comparison-card {item.verdict?.worth ? 'comparison-card--worth' : ''} {item.overBy > 0 ? 'comparison-card--over' : ''}">
							<div class="comparison-card-header">
								<h3 class="font-semibold text-sm">{item.name}</h3>
								{#if i > 0}
									<button onclick={() => deleteOption(i - 1)} class="text-[var(--color-text-3)] hover:text-[var(--color-fall)] text-xs p-1 leading-none">✕</button>
								{/if}
							</div>

							{#if item.transfers.length > 0 || item.lineupWeeks.length > 0 || item.captainWeeks.length > 0 || item.chipWeeks.length > 0}
								<div class="space-y-1 mb-3">
									{#each item.transfers as t}
										<div class="flex items-center gap-1.5 text-[10px]">
											<span class="gw-tag">GW{t.gw}</span>
											<span class="text-[var(--color-fall)]">{t.out.web_name}</span>
											<span class="text-[var(--color-text-3)]">→</span>
											<span class="text-[var(--color-rise)]">{t.in.web_name}</span>
										</div>
									{/each}
									{#each item.lineupWeeks as g}
										<div class="flex items-center gap-1.5 text-[10px] text-[var(--color-text-2)]">
											<span class="gw-tag">GW{g}</span> line-up picked by hand
										</div>
									{/each}
									{#each item.chipWeeks as c}
										<div class="flex items-center gap-1.5 text-[10px] text-[var(--color-accent-light)]">
											<span class="gw-tag">GW{c.gw}</span> {c.chip}
										</div>
									{/each}
									{#each item.captainWeeks as c}
										<div class="flex items-center gap-1.5 text-[10px] text-[var(--color-text-2)]">
											<span class="gw-tag">GW{c.gw}</span> {c.name} captain
										</div>
									{/each}
								</div>
							{:else}
								<p class="text-[var(--color-text-3)] text-[10px] italic mb-3">No changes (baseline)</p>
							{/if}

							<div class="comparison-stats">
								<div>
									<div class="font-mono text-sm font-semibold">{formatPts(item.twxp)}</div>
									<div class="text-[8px] text-[var(--color-text-3)] uppercase">TWxP</div>
								</div>
								<div>
									<div class="font-mono text-sm font-semibold {item.cost > 0 ? 'text-[var(--color-fall)]' : ''}">{item.cost > 0 ? `-${item.cost}` : '0'}</div>
									<div class="text-[8px] text-[var(--color-text-3)] uppercase">Cost</div>
								</div>
								<div>
									<div class="font-mono text-sm font-semibold {item.netGain > 0 ? 'text-[var(--color-rise)]' : item.netGain < 0 ? 'text-[var(--color-fall)]' : ''}">
										{item.netGain > 0 ? '+' : ''}{formatPts(item.netGain)}
									</div>
									<div class="text-[8px] text-[var(--color-text-3)] uppercase">Net</div>
								</div>
							</div>

							<div class="comparison-bar">
								<div
									class="comparison-bar-fill {i === 0 ? 'comparison-bar-fill--base' : item.verdict?.worth ? 'comparison-bar-fill--worth' : 'comparison-bar-fill--hold'}"
									style="width: {item.barWidth}%"
								></div>
							</div>

							{#if item.verdict}
								<div class="comparison-verdict">
									<span class="comparison-verdict-badge {item.overBy > 0 ? 'comparison-verdict-badge--over' : item.verdict.worth ? 'comparison-verdict-badge--worth' : 'comparison-verdict-badge--hold'}">
										{item.overBy > 0 ? '✗ Over budget' : item.verdict.worth ? '✓ Worth it' : '✗ Hold'}
									</span>
									<span class="text-[var(--color-text-2)] text-[9px] leading-tight">{item.verdict.reason}</span>
								</div>
							{/if}
						</div>
					{/each}
				</div>
			</section>
		{/if}

		<!-- ═══════════════════════════════════════════════════════════════
		     FOOTER
		     ═══════════════════════════════════════════════════════════════ -->
		<footer class="page-footer">
			<button
				onclick={() => { squadData = null; managerId = ''; savedOptions = []; currentTransfers = []; declaredTransfers = []; }}
				class="footer-back"
			>
				← Load different team
			</button>
			<span class="text-[var(--color-text-3)] text-[10px] font-mono">
			</span>
		</footer>
	</div>
{/if}

<style>
	/* ═══════════════════════════════════════════════════════════
	   PAGE SHELL
	   ═══════════════════════════════════════════════════════════ */
	.page-shell {
		display: flex;
		flex-direction: column;
		gap: 16px;
		max-width: 1440px;
		margin: 0 auto;
		padding: 0 0 2rem;
	}

	/* ═══════════════════════════════════════════════════════════
	   LOADER
	   ═══════════════════════════════════════════════════════════ */
	.loader-container {
		display: flex;
		align-items: center;
		justify-content: center;
		min-height: 70vh;
	}

	.loader-card {
		display: flex;
		flex-direction: column;
		align-items: center;
		padding: 3rem 2.5rem;
		border-radius: 20px;
		background: var(--color-surface-2);
		border: 1px solid var(--color-surface-4);
		box-shadow:
			0 0 0 1px var(--color-surface-4),
			0 20px 60px -12px rgba(0, 0, 0, 0.5),
			0 0 80px -20px rgba(99, 102, 241, 0.08);
		max-width: 420px;
		width: 100%;
	}

	.loader-icon {
		margin-bottom: 1.5rem;
		opacity: 0.6;
	}


	/* ═══════════════════════════════════════════════════════════
	   TOP BAR
	   ═══════════════════════════════════════════════════════════ */
	.top-bar {
		border-radius: 10px;
		background: var(--color-surface-2);
		border: 1px solid rgba(255,255,255,0.04);
		padding: 12px 18px;
	}

	.top-bar-inner {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}

	@media (min-width: 1024px) {
		.top-bar-inner {
			flex-direction: row;
			align-items: center;
			justify-content: space-between;
		}
	}

	.top-bar-team {
		min-width: 0;
	}

	.save-star {
		flex: none;
		display: flex;
		padding: 4px;
		border-radius: 8px;
		background: none;
		border: none;
		cursor: pointer;
		color: var(--color-text-3);
	}
	.save-star:hover {
		color: var(--color-text-1);
		background: var(--color-surface-3);
	}
	.save-star.on {
		color: var(--color-warning);
	}

	.top-bar-meta {
		font-size: 12px;
		color: var(--color-text-2);
		margin-top: 2px;
	}

	.top-bar-stats {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 16px;
	}

	@media (min-width: 1024px) {
		.top-bar-stats {
			gap: 24px;
		}
	}

	.stat-cell {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 2px;
	}

	.stat-value {
		font-size: 16px;
		font-weight: 600;
		color: var(--color-text-0);
	}

	.stat-label {
		font-size: 9px;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--color-text-3);
	}

	/* These override the colours above (utility colour classes lose to this
	   component's own styles, so they never took effect). */
	.stat-value.is-bad,
	.stat-label.is-bad {
		color: var(--color-fall);
	}
	.stat-value.is-good {
		color: var(--color-rise);
	}

	.stat-select {
		background: var(--color-surface-3);
		border: 1px solid var(--color-surface-4);
		border-radius: 8px;
		padding: 4px 10px;
		font-family: var(--font-mono);
		font-size: 13px;
		color: var(--color-text-0);
	}

	.stat-select:focus {
		outline: none;
		border-color: var(--color-accent);
	}

	/* ═══════════════════════════════════════════════════════════
	   DECLARE SECTION
	   ═══════════════════════════════════════════════════════════ */
	.declare-section {
		border-radius: 8px;
		background: var(--color-surface-2);
		border: 1px solid rgba(255,255,255,0.04);
		overflow: hidden;
	}

	.declare-toggle {
		width: 100%;
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 12px 16px;
		background: none;
		border: none;
		cursor: pointer;
		color: var(--color-text-1);
	}

	.declare-toggle:hover {
		background: rgba(255, 255, 255, 0.02);
	}

	.declare-icon {
		color: var(--color-warning);
		font-size: 14px;
	}

	.declare-title {
		font-family: var(--font-display);
		font-weight: 600;
		font-size: 12px;
	}

	.declare-count {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 16px;
		height: 16px;
		border-radius: 50%;
		background: var(--color-accent);
		color: white;
		font-size: 9px;
		font-weight: 700;
		margin-left: 6px;
	}

	.declare-chevron {
		color: var(--color-text-3);
		transition: transform 0.2s ease;
	}

	.declare-body {
		padding: 0 16px 14px;
		border-top: 1px solid var(--color-surface-4);
		padding-top: 12px;
	}

	.declare-player-list {
		max-height: 180px;
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 2px;
	}

	.declare-player-row {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 6px 8px;
		border-radius: 8px;
		background: none;
		border: none;
		cursor: pointer;
		width: 100%;
		text-align: left;
		color: var(--color-text-1);
	}

	.declare-player-row:hover {
		background: var(--color-surface-3);
	}

	.declare-add-btn {
		padding: 8px 14px;
		border-radius: 8px;
		background: var(--color-surface-3);
		border: 1px solid var(--color-surface-4);
		color: var(--color-text-2);
		font-size: 11px;
		cursor: pointer;
	}

	.declare-add-btn:hover {
		background: var(--color-surface-4);
		color: var(--color-text-0);
	}

	/* ═══════════════════════════════════════════════════════════
	   TRANSFER STRIP
	   ═══════════════════════════════════════════════════════════ */
	.transfers-strip {
		border-radius: 12px;
		background: var(--color-surface-2);
		border: 1px solid var(--color-surface-4);
		padding: 14px 16px;
	}

	.transfers-strip-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		margin-bottom: 10px;
	}

	.transfers-strip-list {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.transfer-pill {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 6px 10px;
		border-radius: 8px;
		background: var(--color-surface-3);
		border: 1px solid rgba(255, 255, 255, 0.03);
	}

	.transfer-pill--lg {
		padding: 8px 12px;
	}

	.strip-btn {
		padding: 5px 12px;
		border-radius: 6px;
		font-size: 11px;
		font-weight: 600;
		border: none;
		cursor: pointer;
	}

	.strip-btn--accent {
		background: var(--color-accent);
		color: white;
	}

	.strip-btn--accent:hover {
		background: var(--color-accent-light);
	}

	.strip-btn--ghost {
		background: var(--color-surface-3);
		color: var(--color-text-2);
	}

	.strip-btn--ghost:hover {
		color: var(--color-fall);
	}

	/* ═══════════════════════════════════════════════════════════
	   MAIN SPLIT LAYOUT
	   ═══════════════════════════════════════════════════════════ */
	.main-split {
		display: flex;
		flex-direction: column;
		gap: 16px;
	}

	@media (min-width: 1024px) {
		.main-split {
			flex-direction: row;
			gap: 20px;
			align-items: flex-start;
		}
	}

	.main-left {
		flex: 1;
		min-width: 0;
		scroll-margin-top: 76px; /* clear the sticky site header when jumped to */
	}

	@media (min-width: 1024px) {
		.main-left {
			flex: 0 0 48%;
		}
	}

	.main-right {
		width: 100%;
	}

	@media (min-width: 1024px) {
		.main-right {
			flex: 0 0 50%;
			max-width: 560px;
		}
	}

	.panel-sticky {
		position: sticky;
		top: 76px;
		display: flex;
		flex-direction: column;
		gap: 10px;
		max-height: calc(100vh - 92px);
		overflow-y: auto;
	}

	/* ═══════════════════════════════════════════════════════════
	   VIEW TOGGLE
	   ═══════════════════════════════════════════════════════════ */
	.hidden { display: none !important; }
	.gw-nav {
		max-width: 520px;
		margin: 0 auto 10px;
		padding: 8px 10px 10px;
		border-radius: 10px;
		background: var(--color-surface-2);
		border: 1px solid var(--color-surface-4);
	}
	.gw-nav-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
	.gw-nav-btn {
		width: 32px; height: 32px; flex-shrink: 0;
		display: grid; place-items: center;
		border-radius: 8px;
		border: 1px solid var(--color-surface-4);
		color: var(--color-text-1);
	}
	.gw-nav-btn:hover:not(:disabled) { background: var(--color-surface-3); color: var(--color-text-0); }
	.gw-nav-btn:disabled { opacity: 0.3; }
	.gw-nav-mid { text-align: center; min-width: 0; }
	.gw-nav-title { font-family: var(--font-display); font-weight: 700; font-size: 16px; color: var(--color-text-0); }
	.gw-nav-date { font-family: var(--font-sans); font-weight: 400; font-size: 11px; color: var(--color-text-2); margin-left: 8px; }
	.gw-nav-meta { font-size: 11px; color: var(--color-text-2); margin-top: 1px; }
	.gw-chips { display: flex; justify-content: center; gap: 4px; margin-top: 8px; flex-wrap: wrap; }
	.gw-chip {
		position: relative;
		min-width: 30px;
		padding: 3px 6px;
		border-radius: 6px;
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--color-text-2);
		background: var(--color-surface-0);
		border: 1px solid var(--color-surface-4);
	}
	.gw-chip:hover { color: var(--color-text-0); }
	.gw-chip.on { background: var(--color-accent); border-color: var(--color-accent); color: #fff; }
	.gw-chip-dot {
		position: absolute; top: -3px; right: -3px;
		width: 7px; height: 7px; border-radius: 50%;
		background: var(--color-rise);
		border: 1.5px solid var(--color-surface-2);
	}
	.gw-chip-dot.lineup { background: var(--color-accent-light); }
	.gw-chip-dot.chip { background: var(--color-warning); }
	.gw-chip-pick { display: flex; align-items: center; justify-content: center; gap: 8px; margin-top: 8px; font-size: 11px; color: var(--color-text-2); flex-wrap: wrap; }
	.gw-chip-pick select { padding: 4px 8px; border-radius: 6px; background: var(--color-surface-0); border: 1px solid var(--color-surface-4); color: var(--color-text-0); font-size: 12px; }
	.gw-chip-hint { color: var(--color-text-3); }
	.chip-tag { font-size: 10px; font-weight: 600; padding: 1px 6px; border-radius: 5px; background: rgba(245, 158, 11, 0.15); color: var(--color-warning); }
	.gw-nav-note { margin-top: 8px; font-size: 11px; color: var(--color-text-2); text-align: center; }
	.gw-nav-note button { color: var(--color-accent-light); font-weight: 600; margin-left: 4px; }
	.gw-nav-warn { margin-top: 8px; font-size: 11px; color: var(--color-warning); text-align: center; }
	.gw-tag {
		display: inline-block;
		font-family: var(--font-mono);
		font-size: 10px;
		font-weight: 600;
		padding: 1px 6px;
		border-radius: 5px;
		background: var(--color-surface-3);
		color: var(--color-accent-light);
	}
	.plan-weeks { display: flex; flex-direction: column; gap: 10px; }
	.make-cap {
		flex-shrink: 0;
		padding: 3px 8px;
		border-radius: 6px;
		background: var(--color-accent);
		color: #fff;
		font-size: 10px;
		font-weight: 600;
	}
	.make-cap:hover { background: var(--color-accent-light); }
	.plan-week-head { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
	.plan-week-meta { font-size: 11px; color: var(--color-text-2); }
	.solver-pane { display: flex; flex-direction: column; }
	.preview-banner {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		max-width: 520px;
		margin: 0 auto 10px;
		padding: 9px 12px;
		border-radius: 10px;
		background: var(--color-accent-glow);
		border: 1px solid rgba(129, 140, 248, 0.45);
	}
	.preview-kicker { display: block; font-size: 10px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--color-accent-light); }
	.preview-title { display: block; font-size: 13px; font-weight: 600; color: var(--color-text-0); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
	.preview-back {
		flex-shrink: 0;
		padding: 6px 12px;
		border-radius: 7px;
		background: var(--color-accent);
		color: #fff;
		font-size: 12px;
		font-weight: 600;
	}
	.preview-back:hover { background: var(--color-accent-light); }
	.preview-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
	.preview-plans { display: none; font-size: 12px; font-weight: 600; color: var(--color-accent-light); padding: 6px 4px; }
	@media (max-width: 1023px) { .preview-plans { display: inline-block; } }
	.view-toggle-bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		margin-bottom: 10px;
	}

	.view-toggle-pills {
		display: flex;
		gap: 2px;
		background: var(--color-surface-3);
		border-radius: 8px;
		padding: 2px;
	}

	.view-pill {
		padding: 5px 14px;
		border-radius: 6px;
		font-size: 11px;
		font-weight: 600;
		color: var(--color-text-2);
		background: none;
		border: none;
		cursor: pointer;
	}

	.view-pill:hover {
		color: var(--color-text-0);
	}

	.view-pill--active {
		background: var(--color-accent);
		color: white;
	}

	/* ═══════════════════════════════════════════════════════════
	   LIST VIEW
	   ═══════════════════════════════════════════════════════════ */
	.list-view {
		border-radius: 14px;
		background: var(--color-surface-2);
		border: 1px solid var(--color-surface-4);
		overflow-x: auto;
		overflow-y: hidden;
	}

	.list-inner {
		min-width: 628px;
	}

	.list-header {
		display: grid;
		gap: 6px;
		padding: 10px 14px;
		font-size: 9px;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--color-text-3);
		border-bottom: 1px solid var(--color-surface-4);
		align-items: center;
	}

	.list-body {
		padding: 4px 6px;
	}

	.list-body--bench {
		opacity: 0.6;
	}

	.list-row {
		display: grid;
		gap: 6px;
		padding: 7px 8px;
		border-radius: 8px;
		align-items: center;
	}

	.list-row:hover {
		background: rgba(255, 255, 255, 0.02);
	}

	.list-bench-sep {
		margin: 4px 14px;
		padding: 4px 0;
		border-top: 1px dashed var(--color-surface-4);
		font-size: 9px;
		text-transform: uppercase;
		letter-spacing: 0.12em;
		color: var(--color-text-3);
		font-weight: 600;
	}

	.list-transfer-btn {
		opacity: 0;
		padding: 4px;
		border-radius: 6px;
		border: none;
		background: none;
		color: var(--color-text-3);
		cursor: pointer;
	}

	.list-row:hover .list-transfer-btn {
		opacity: 1;
	}

	.list-transfer-btn:hover {
		background: var(--color-fall-bg);
		color: var(--color-fall);
	}

	.pos-badge {
		font-size: 9px;
		font-weight: 700;
		padding: 1px 5px;
		border-radius: 4px;
	}

	.pos-badge--sm {
		font-size: 8px;
		padding: 1px 4px;
	}

	/* ═══════════════════════════════════════════════════════════
	   RIGHT PANEL
	   ═══════════════════════════════════════════════════════════ */
	.panel-card {
		padding: 10px 12px;
		border-radius: 8px;
		background: var(--color-surface-2);
		border: 1px solid rgba(255,255,255,0.04);
	}

	.panel-selected-player {
		display: flex;
		align-items: center;
		gap: 10px;
	}

	.panel-player-shirt {
		width: 36px;
		height: 44px;
		object-fit: contain;
		filter: drop-shadow(0 2px 4px rgba(0, 0, 0, 0.3));
	}

	.panel-player-info {
		flex: 1;
		min-width: 0;
	}

	.panel-player-meta {
		display: flex;
		align-items: center;
		gap: 6px;
		font-size: 10px;
		color: var(--color-text-2);
		margin-top: 2px;
	}

	.panel-close-btn {
		padding: 4px;
		border-radius: 6px;
		border: none;
		background: none;
		color: var(--color-text-3);
		cursor: pointer;
	}

	.panel-close-btn:hover {
		color: var(--color-fall);
		background: var(--color-fall-bg);
	}

	.panel-player-stats {
		display: grid;
		grid-template-columns: repeat(3, 1fr);
		gap: 8px;
		margin-top: 12px;
		padding-top: 10px;
		border-top: 1px solid var(--color-surface-4);
	}

	.panel-stat {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 1px;
	}

	.panel-stat-value {
		font-size: 13px;
		font-weight: 600;
		color: var(--color-text-0);
	}

	.panel-stat-label {
		font-size: 8px;
		text-transform: uppercase;
		letter-spacing: 0.1em;
		color: var(--color-text-3);
	}

	.panel-search-input {
		width: 100%;
		padding: 10px 14px;
		border-radius: 10px;
		background: var(--color-surface-0);
		border: 1px solid var(--color-surface-4);
		color: var(--color-text-0);
		font-size: 13px;
	}

	.panel-search-input::placeholder {
		color: var(--color-text-3);
	}

	.panel-search-input:focus {
		outline: none;
		border-color: var(--color-accent);
		box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.1);
	}

	.panel-results {
		border-radius: 8px;
		background: var(--color-surface-2);
		border: 1px solid rgba(255,255,255,0.04);
		max-height: calc(100vh - 380px);
		overflow-x: auto;
		overflow-y: auto;
	}

	.panel-result-row {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 12px;
		width: 100%;
		text-align: left;
		background: none;
		border: none;
		border-bottom: 1px solid rgba(255, 255, 255, 0.03);
		cursor: pointer;
		color: inherit;
	}

	.panel-result-row:last-child {
		border-bottom: none;
	}

	.panel-result-row:hover {
		background: var(--color-surface-3);
	}

	.panel-result-shirt {
		width: 24px;
		height: 30px;
		object-fit: contain;
		flex-shrink: 0;
	}

	.panel-empty {
		padding: 24px 16px;
		text-align: center;
		font-size: 11px;
		color: var(--color-text-3);
	}

	/* ─── Panel Summary (idle mode) ─── */
	.panel-summary-grid {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 12px;
	}

	.panel-summary-item {
		display: flex;
		flex-direction: column;
		gap: 1px;
	}

	.panel-summary-value {
		font-size: 15px;
		font-weight: 600;
		color: var(--color-text-0);
	}

	.panel-summary-label {
		font-size: 9px;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--color-text-3);
	}

	.panel-pos-row {
		display: flex;
		align-items: center;
		gap: 8px;
		margin-bottom: 6px;
	}

	.panel-pos-row:last-child {
		margin-bottom: 0;
	}

	.panel-pos-label {
		font-size: 10px;
		font-weight: 700;
		width: 28px;
	}

	.panel-pos-bar {
		flex: 1;
		height: 4px;
		border-radius: 2px;
		background: var(--color-surface-4);
		overflow: hidden;
	}

	.panel-pos-bar-fill {
		height: 100%;
		border-radius: 2px;
		transition: width 0.5s ease;
		opacity: 0.7;
	}

	.panel-pos-value {
		font-size: 10px;
		color: var(--color-text-2);
		width: 32px;
		text-align: right;
	}

	.panel-hint {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 12px 14px;
		border-radius: 10px;
		background: var(--color-surface-3);
		border: 1px solid var(--color-surface-4);
		font-size: 11px;
		color: var(--color-text-2);
	}

	/* ═══════════════════════════════════════════════════════════
	   COMPARISON
	   ═══════════════════════════════════════════════════════════ */
	.comparison-section {
		border-radius: 14px;
		background: var(--color-surface-2);
		border: 1px solid var(--color-surface-4);
		padding: 20px;
	}

	.comparison-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		margin-bottom: 16px;
	}

	.comparison-grid {
		display: grid;
		gap: 14px;
		grid-template-columns: 1fr;
	}

	@media (min-width: 768px) {
		.comparison-grid {
			grid-template-columns: repeat(2, 1fr);
		}
	}

	@media (min-width: 1280px) {
		.comparison-grid {
			grid-template-columns: repeat(3, 1fr);
		}
	}

	.comparison-card {
		padding: 16px;
		border-radius: 12px;
		background: var(--color-surface-3);
		border: 1px solid rgba(255, 255, 255, 0.03);
	}

	.comparison-card--worth {
		border-color: rgba(16, 185, 129, 0.2);
		box-shadow: 0 0 20px -8px rgba(16, 185, 129, 0.1);
	}

	.comparison-card--over {
		border-color: rgba(239, 68, 68, 0.35);
		box-shadow: 0 0 20px -8px rgba(239, 68, 68, 0.15);
	}

	.comparison-card-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		margin-bottom: 8px;
	}

	.comparison-stats {
		display: grid;
		grid-template-columns: repeat(3, 1fr);
		gap: 8px;
		text-align: center;
		padding: 10px 0;
		border-top: 1px solid var(--color-surface-4);
		border-bottom: 1px solid var(--color-surface-4);
		margin-bottom: 10px;
	}

	.comparison-bar {
		height: 5px;
		border-radius: 3px;
		background: var(--color-surface-4);
		overflow: hidden;
		margin-bottom: 10px;
	}

	.comparison-bar-fill {
		height: 100%;
		border-radius: 3px;
		transition: width 0.6s ease;
	}

	.comparison-bar-fill--base {
		background: var(--color-surface-4);
	}

	.comparison-bar-fill--worth {
		background: var(--color-rise);
	}

	.comparison-bar-fill--hold {
		background: var(--color-fall);
		opacity: 0.6;
	}

	.comparison-verdict {
		display: flex;
		align-items: center;
		gap: 8px;
	}

	.comparison-verdict-badge {
		font-size: 10px;
		font-weight: 600;
		padding: 3px 8px;
		border-radius: 20px;
		white-space: nowrap;
	}

	.comparison-verdict-badge--worth {
		background: var(--color-rise-bg);
		color: var(--color-rise);
	}

	.comparison-verdict-badge--hold {
		background: var(--color-fall-bg);
		color: var(--color-fall);
	}

	.comparison-verdict-badge--over {
		background: var(--color-fall);
		color: #fff;
		font-weight: 600;
	}

	/* Planned-transfers warning when the plan costs more than the bank */
	.over-budget-badge {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		padding: 3px 10px;
		border-radius: 999px;
		background: var(--color-fall-bg);
		color: var(--color-fall);
		font-size: 11px;
		font-weight: 600;
		white-space: nowrap;
	}

	/* ═══════════════════════════════════════════════════════════
	   FOOTER
	   ═══════════════════════════════════════════════════════════ */
	.page-footer {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding-top: 8px;
	}

	.footer-back {
		background: none;
		border: none;
		color: var(--color-text-2);
		font-size: 12px;
		cursor: pointer;
	}

	.footer-back:hover {
		color: var(--color-text-0);
	}
</style>
