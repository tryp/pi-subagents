import fs from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { formatDuration, formatModelThinking, formatTokens, shortenPath } from "../../shared/formatters.ts";
import { formatActivityLabel, formatParallelOutcome } from "../../shared/status-format.ts";
import { type ActivityState, type AsyncJobStep, type AsyncParallelGroupStatus, type AsyncStatus, type CostSummary, type NestedRunSummary, type SteeringStatus, type SubagentRunMode, type TokenUsage, type TurnBudgetState } from "../../shared/types.ts";
import { readStatus } from "../../shared/utils.ts";
import { attachRootChildrenToSteps, resolveNestedRoutesForRootIds, type NestedRoute, projectNestedEvents } from "../shared/nested-events.ts";
import { formatNestedRunStatusLines } from "../shared/nested-render.ts";
import { flatToLogicalStepIndex, normalizeParallelGroups } from "./parallel-groups.ts";
import { reconcileAsyncRun, reconcileNestedAsyncDescendants } from "./stale-run-reconciler.ts";
import { isSessionRunIndexEntryName, listSessionRunIds } from "./session-run-index.ts";

interface AsyncRunStepSummary {
	index: number;
	agent: string;
	label?: string;
	phase?: string;
	outputName?: string;
	structured?: boolean;
	status: AsyncJobStep["status"];
	activityState?: ActivityState;
	lastActivityAt?: number;
	lastChildEventAt?: number;
	lastChildEventAgeMs?: number;
	heartbeatAt?: number;
	effectiveLimits?: AsyncJobStep["effectiveLimits"];
	acceptanceReason?: string;
	currentTool?: string;
	currentToolArgs?: string;
	currentToolStartedAt?: number;
	currentPath?: string;
	recentTools?: Array<{ tool: string; args: string; endMs: number }>;
	recentOutput?: string[];
	turnCount?: number;
	toolCount?: number;
	steering?: SteeringStatus;
	durationMs?: number;
	tokens?: TokenUsage;
	totalCost?: CostSummary;
	skills?: string[];
	model?: string;
	thinking?: string;
	attemptedModels?: string[];
	error?: string;
	timedOut?: boolean;
	stopped?: boolean;
	turnBudget?: TurnBudgetState;
	turnBudgetExceeded?: boolean;
	wrapUpRequested?: boolean;
	toolBudget?: import("../../shared/types.ts").ToolBudgetState;
	toolBudgetBlocked?: boolean;
	/** Why the child failed when `error` alone does not say it. */
	failureKind?: import("../../shared/types.ts").AsyncStepFailureKind;
	/** Set for failure kinds a parent can safely retry. */
	retryable?: boolean;
	/** Compaction evidence read from the tail of the child transcript. */
	compaction?: import("../../shared/types.ts").StepCompactionDiagnosis;
	children?: NestedRunSummary[];
}

export interface AsyncRunSummary {
	id: string;
	asyncDir: string;
	sessionId?: string;
	state: "queued" | "running" | "complete" | "failed" | "paused" | "stopped";
	error?: string;
	/** Rolled-up step failure kind, so a run's reason is readable at the top level. */
	failureKind?: import("../../shared/types.ts").AsyncStepFailureKind;
	/** True when the run's failure kind is safe to retry. */
	retryable?: boolean;
	activityState?: ActivityState;
	lastActivityAt?: number;
	currentTool?: string;
	currentToolStartedAt?: number;
	currentPath?: string;
	turnCount?: number;
	toolCount?: number;
	steering?: SteeringStatus;
	mode: SubagentRunMode;
	cwd?: string;
	startedAt: number;
	lastUpdate?: number;
	endedAt?: number;
	timeoutMs?: number;
	deadlineAt?: number;
	timedOut?: boolean;
	stopped?: boolean;
	turnBudget?: TurnBudgetState;
	turnBudgetExceeded?: boolean;
	wrapUpRequested?: boolean;
	toolBudget?: import("../../shared/types.ts").ToolBudgetState;
	toolBudgetBlocked?: boolean;
	currentStep?: number;
	chainStepCount?: number;
	pendingAppends?: number;
	salvageRefs?: number;
	parallelGroups?: AsyncParallelGroupStatus[];
	steps: AsyncRunStepSummary[];
	sessionDir?: string;
	outputFile?: string;
	totalTokens?: TokenUsage;
	totalCost?: CostSummary;
	sessionFile?: string;
	nestedChildren?: NestedRunSummary[];
	nestedWarnings?: string[];
}

export interface AsyncRunListOptions {
	states?: Array<AsyncRunSummary["state"]>;
	sessionId?: string;
	limit?: number;
	resultsDir?: string;
	kill?: (pid: number, signal?: NodeJS.Signals | 0) => boolean;
	now?: () => number;
	reconcile?: boolean | "yielding";
	/** Internal bounded scan input; callers normally let listAsyncRuns enumerate the directory. */
	entryNames?: string[];
	nestedRouteIndex?: Map<string, NestedRoute>;
	/** Internal cancellation and scheduling controls used by the yielding reconciliation mode. */
	shouldContinue?: () => boolean;
	yielding?: YieldingAsyncRunListOptions;
}

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isNotFoundError(error: unknown): boolean {
	return typeof error === "object"
		&& error !== null
		&& "code" in error
		&& (error as NodeJS.ErrnoException).code === "ENOENT";
}

function isAsyncRunDir(root: string, entry: string): boolean {
	const entryPath = path.join(root, entry);
	try {
		return fs.statSync(entryPath).isDirectory();
	} catch (error) {
		if (isNotFoundError(error)) return false;
		throw new Error(`Failed to inspect async run path '${entryPath}': ${getErrorMessage(error)}`, {
			cause: error instanceof Error ? error : undefined,
		});
	}
}

function outputFileMtime(outputFile: string | undefined): number | undefined {
	if (!outputFile) return undefined;
	try {
		return fs.statSync(outputFile).mtimeMs;
	} catch (error) {
		if (isNotFoundError(error)) return undefined;
		throw new Error(`Failed to inspect async output file '${outputFile}': ${getErrorMessage(error)}`, {
			cause: error instanceof Error ? error : undefined,
		});
	}
}

function deriveAsyncActivityState(asyncDir: string, status: AsyncStatus): { activityState?: ActivityState; lastActivityAt?: number } {
	if (status.state !== "running") return { activityState: status.activityState, lastActivityAt: status.lastActivityAt };
	const outputPath = status.outputFile ? (path.isAbsolute(status.outputFile) ? status.outputFile : path.join(asyncDir, status.outputFile)) : undefined;
	const currentStep = typeof status.currentStep === "number" ? status.steps?.[status.currentStep] : undefined;
	return {
		activityState: status.activityState,
		lastActivityAt: status.lastActivityAt ?? outputFileMtime(outputPath) ?? currentStep?.lastActivityAt ?? currentStep?.startedAt ?? status.startedAt,
	};
}

function statusToSummary(asyncDir: string, status: AsyncStatus & { cwd?: string }, nestedWarnings: string[] = [], nestedRoute?: NestedRoute, now = Date.now()): AsyncRunSummary {
	if (status.sessionId !== undefined && typeof status.sessionId !== "string") {
		throw new Error(`Invalid async status '${path.join(asyncDir, "status.json")}': sessionId must be a string.`);
	}
	const { activityState, lastActivityAt } = deriveAsyncActivityState(asyncDir, status);
	const steps = status.steps ?? [];
	const chainStepCount = status.chainStepCount ?? steps.length;
	const parallelGroups = normalizeParallelGroups(status.parallelGroups, steps.length, chainStepCount);
	let nestedChildren: NestedRunSummary[] = [];
	if (nestedWarnings.length === 0 && nestedRoute) {
		try {
			// The route is resolved by the caller via buildNestedRouteIndex, so this
			// avoids a fresh scan of the nested-events directory per run.
			nestedChildren = projectNestedEvents(nestedRoute)?.children ?? [];
		} catch (error) {
			nestedWarnings.push(`Nested status unavailable: ${getErrorMessage(error)}`);
		}
	}
	const summarizedSteps = steps.map((step, index) => {
		const stepActivityState = step.activityState;
		const stepLastActivityAt = step.lastActivityAt;
		return {
			index,
			agent: step.agent,
			...(step.label ? { label: step.label } : {}),
			...(step.phase ? { phase: step.phase } : {}),
			...(step.outputName ? { outputName: step.outputName } : {}),
			...(step.structured ? { structured: step.structured } : {}),
			status: step.status,
			...(stepActivityState ? { activityState: stepActivityState } : {}),
			...(stepLastActivityAt ? { lastActivityAt: stepLastActivityAt } : {}),
			...(step.status === "running" && step.lastChildEventAt !== undefined ? {
				lastChildEventAt: step.lastChildEventAt,
				lastChildEventAgeMs: Math.max(0, now - step.lastChildEventAt),
			} : {}),
			...(step.heartbeatAt !== undefined ? { heartbeatAt: step.heartbeatAt } : {}),
			...(step.effectiveLimits ? { effectiveLimits: step.effectiveLimits } : {}),
			...(step.acceptanceReason ? { acceptanceReason: step.acceptanceReason } : {}),
			...(step.currentTool ? { currentTool: step.currentTool } : {}),
			...(step.currentToolArgs ? { currentToolArgs: step.currentToolArgs } : {}),
			...(step.currentToolStartedAt ? { currentToolStartedAt: step.currentToolStartedAt } : {}),
			...(step.currentPath ? { currentPath: step.currentPath } : {}),
			...(step.recentTools ? { recentTools: step.recentTools.map((tool) => ({ ...tool })) } : {}),
			...(step.recentOutput ? { recentOutput: [...step.recentOutput] } : {}),
			...(step.turnCount !== undefined ? { turnCount: step.turnCount } : {}),
			...(step.toolCount !== undefined ? { toolCount: step.toolCount } : {}),
			...(step.steering ? { steering: step.steering } : {}),
			...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
			...(step.tokens ? { tokens: step.tokens } : {}),
			...(step.totalCost ? { totalCost: step.totalCost } : {}),
			...(step.skills ? { skills: step.skills } : {}),
			...(step.model ? { model: step.model } : {}),
			...(step.thinking ? { thinking: step.thinking } : {}),
			...(step.attemptedModels ? { attemptedModels: step.attemptedModels } : {}),
			...(step.error ? { error: step.error } : {}),
			...(step.timedOut !== undefined ? { timedOut: step.timedOut } : {}),
			...(step.stopped !== undefined ? { stopped: step.stopped } : {}),
			...(step.turnBudget ? { turnBudget: step.turnBudget } : {}),
			...(step.turnBudgetExceeded !== undefined ? { turnBudgetExceeded: step.turnBudgetExceeded } : {}),
			...(step.wrapUpRequested !== undefined ? { wrapUpRequested: step.wrapUpRequested } : {}),
			...(step.toolBudget ? { toolBudget: step.toolBudget } : {}),
			...(step.toolBudgetBlocked !== undefined ? { toolBudgetBlocked: step.toolBudgetBlocked } : {}),
			...(step.failureKind ? { failureKind: step.failureKind } : {}),
			...(step.retryable ? { retryable: step.retryable } : {}),
			...(step.compaction ? { compaction: { ...step.compaction } } : {}),
			...(step.children?.length ? { children: step.children } : {}),
		};
	});
	attachRootChildrenToSteps(status.runId || path.basename(asyncDir), summarizedSteps, nestedChildren);
	return {
		id: status.runId || path.basename(asyncDir),
		asyncDir,
		...(status.sessionId ? { sessionId: status.sessionId } : {}),
		state: status.state,
		...(status.error ? { error: status.error } : {}),
		...(status.failureKind ? { failureKind: status.failureKind } : {}),
		...(status.retryable ? { retryable: status.retryable } : {}),
		activityState,
		lastActivityAt,
		currentTool: status.currentTool,
		currentToolStartedAt: status.currentToolStartedAt,
		currentPath: status.currentPath,
		turnCount: status.turnCount,
		toolCount: status.toolCount,
		steering: status.steering,
		mode: status.mode,
		cwd: status.cwd,
		startedAt: status.startedAt,
		lastUpdate: status.lastUpdate,
		endedAt: status.endedAt,
		...(status.timeoutMs !== undefined ? { timeoutMs: status.timeoutMs } : {}),
		...(status.deadlineAt !== undefined ? { deadlineAt: status.deadlineAt } : {}),
		...(status.timedOut !== undefined ? { timedOut: status.timedOut } : {}),
		...(status.stopped !== undefined ? { stopped: status.stopped } : {}),
		...(status.turnBudget ? { turnBudget: status.turnBudget } : {}),
		...(status.turnBudgetExceeded !== undefined ? { turnBudgetExceeded: status.turnBudgetExceeded } : {}),
		...(status.wrapUpRequested !== undefined ? { wrapUpRequested: status.wrapUpRequested } : {}),
		...(status.toolBudget ? { toolBudget: status.toolBudget } : {}),
		...(status.toolBudgetBlocked !== undefined ? { toolBudgetBlocked: status.toolBudgetBlocked } : {}),
		currentStep: status.currentStep,
		...(status.chainStepCount !== undefined ? { chainStepCount: status.chainStepCount } : {}),
		...(status.pendingAppends !== undefined ? { pendingAppends: status.pendingAppends } : {}),
		...(status.salvageRefs !== undefined ? { salvageRefs: status.salvageRefs } : {}),
		...(parallelGroups.length ? { parallelGroups } : {}),
		steps: summarizedSteps,
		...(nestedChildren.length ? { nestedChildren } : {}),
		...(nestedWarnings.length ? { nestedWarnings } : {}),
		...(status.sessionDir ? { sessionDir: status.sessionDir } : {}),
		...(status.outputFile ? { outputFile: status.outputFile } : {}),
		...(status.totalTokens ? { totalTokens: status.totalTokens } : {}),
		...(status.totalCost ? { totalCost: status.totalCost } : {}),
		...(status.sessionFile ? { sessionFile: status.sessionFile } : {}),
	};
}

export function summarizeAsyncStatus(asyncDir: string, status: AsyncStatus & { cwd?: string }, now = Date.now()): AsyncRunSummary {
	return statusToSummary(asyncDir, status, [], undefined, now);
}

function runStateRank(state: AsyncRunSummary["state"]): number {
	switch (state) {
		case "running": return 0;
		case "queued": return 1;
		case "failed": return 2;
		case "stopped": return 2;
		case "paused": return 2;
		case "complete": return 3;
	}
}

/**
 * Total order for run listings: state rank, then newest first, then id.
 *
 * The id tie-break is load-bearing rather than cosmetic. A batch spawns its
 * runs inside one millisecond, so `lastUpdate` is frequently equal, and a
 * comparator that returns 0 for two distinct runs leaves their order to
 * `readdirSync`. That made the rendered "Still active: ..." list differ between
 * two reads of the same state, which flaked any assertion on that order under
 * load and handed the model a list whose order changed for no reason.
 */
export function compareAsyncRuns(a: AsyncRunSummary, b: AsyncRunSummary): number {
	const byState = runStateRank(a.state) - runStateRank(b.state);
	if (byState !== 0) return byState;
	const aTime = a.lastUpdate ?? a.endedAt ?? a.startedAt;
	const bTime = b.lastUpdate ?? b.endedAt ?? b.startedAt;
	if (bTime !== aTime) return bTime - aTime;
	return a.id.localeCompare(b.id);
}

function sortRuns(runs: AsyncRunSummary[]): AsyncRunSummary[] {
	return [...runs].sort(compareAsyncRuns);
}

export function listAsyncRuns(asyncDirRoot: string, options: AsyncRunListOptions & { reconcile: "yielding" }): Promise<AsyncRunSummary[]>;
export function listAsyncRuns(asyncDirRoot: string, options?: AsyncRunListOptions): AsyncRunSummary[];
export function listAsyncRuns(asyncDirRoot: string, options: AsyncRunListOptions = {}): AsyncRunSummary[] | Promise<AsyncRunSummary[]> {
	if (options.reconcile === "yielding") {
		return listAsyncRunsYielding(asyncDirRoot, { ...options, reconcile: true }, options.shouldContinue, options.yielding);
	}
	let entries: string[];
	try {
		if (options.entryNames) {
			entries = options.entryNames.filter((entry) => isAsyncRunDir(asyncDirRoot, entry));
		} else if (options.sessionId) {
			entries = listSessionRunIds(asyncDirRoot, options.sessionId);
		} else {
			entries = fs.readdirSync(asyncDirRoot)
				.filter((entry) => !isSessionRunIndexEntryName(entry) && isAsyncRunDir(asyncDirRoot, entry));
		}
	} catch (error) {
		if (isNotFoundError(error)) return [];
		throw new Error(`Failed to list async runs in '${asyncDirRoot}': ${getErrorMessage(error)}`, {
			cause: error instanceof Error ? error : undefined,
		});
	}

	const allowedStates = options.states ? new Set(options.states) : undefined;
	type Candidate = { asyncDir: string; status: AsyncStatus & { cwd?: string }; rootRunId: string };
	const candidates: Candidate[] = [];
	for (const entry of entries) {
		const asyncDir = path.join(asyncDirRoot, entry);
		const preStatus = readStatus(asyncDir) as (AsyncStatus & { cwd?: string }) | null;
		if (!preStatus) continue;
		if (allowedStates && !allowedStates.has(preStatus.state)) continue;
		if (options.sessionId && preStatus.sessionId !== options.sessionId) continue;
		let status = preStatus;
		// Reconciliation only repairs running/queued runs. Skipping it for
		// terminal states avoids a second uncached status read and result-file
		// probe per retained run on every list query.
		if (options.reconcile !== false && (status.state === "running" || status.state === "queued")) {
			const reconciliation = reconcileAsyncRun(asyncDir, { resultsDir: options.resultsDir, kill: options.kill, now: options.now });
			const next = reconciliation.status;
			if (!next) continue;
			status = next as AsyncStatus & { cwd?: string };
			// A stale repair can change state (e.g. running -> failed); re-apply
			// filters against the reconciled status, as the previous flow did.
			if (allowedStates && !allowedStates.has(status.state)) continue;
			if (options.sessionId && status.sessionId !== options.sessionId) continue;
		}
		candidates.push({ asyncDir, status, rootRunId: status.runId || path.basename(asyncDir) });
	}

	let routeByRoot = new Map<string, NestedRoute>();
	let routeError: string | undefined;
	if (options.reconcile !== false && candidates.length > 0) {
		const rootIds = new Set(candidates.map((candidate) => candidate.rootRunId));
		if (options.nestedRouteIndex) {
			for (const rootId of rootIds) {
				const route = options.nestedRouteIndex.get(rootId);
				if (route) routeByRoot.set(rootId, route);
			}
		}
		const missing = [...rootIds].filter((rootId) => !routeByRoot.has(rootId));
		if (missing.length > 0) {
			try {
				for (const [rootId, route] of resolveNestedRoutesForRootIds(missing)) routeByRoot.set(rootId, route);
			} catch (error) {
				routeError = getErrorMessage(error);
			}
		}
	}
	const runs: AsyncRunSummary[] = [];
	for (const candidate of candidates) {
		const nestedWarnings: string[] = [];
		if (routeError) nestedWarnings.push(`Nested status unavailable: ${routeError}`);
		const nestedRoute = options.reconcile !== false ? routeByRoot.get(candidate.rootRunId) : undefined;
		if (options.reconcile !== false && nestedRoute) {
			try {
				reconcileNestedAsyncDescendants(nestedRoute, { resultsDir: options.resultsDir, kill: options.kill, now: options.now });
			} catch (error) {
				nestedWarnings.push(`Nested status unavailable: ${getErrorMessage(error)}`);
			}
		}
		runs.push(statusToSummary(candidate.asyncDir, candidate.status, nestedWarnings, nestedRoute, options.now?.() ?? Date.now()));
	}

	const sorted = sortRuns(runs);
	return options.limit !== undefined ? sorted.slice(0, options.limit) : sorted;
}

/**
 * Restore runs off-thread. A time slice around the directory loop cannot bound a single
 * status.json read/parse, which can itself take hundreds of milliseconds on retained data.
 */
export async function listAsyncRunsOnWorker(
	asyncDirRoot: string,
	options: Pick<AsyncRunListOptions, "states" | "sessionId" | "resultsDir"> = {},
	shouldContinue: () => boolean = () => true,
): Promise<AsyncRunSummary[]> {
	if (!shouldContinue()) return [];
	const worker = new Worker(new URL("./async-status-worker.ts", import.meta.url), {
		workerData: { asyncDirRoot, options },
	});
	worker.unref();

	return await new Promise<AsyncRunSummary[]>((resolve, reject) => {
		let settled = false;
		const finish = (error?: Error, runs: AsyncRunSummary[] = []): void => {
			if (settled) return;
			settled = true;
			clearInterval(cancellationPoll);
			worker.removeAllListeners();
			if (error) reject(error);
			else resolve(runs);
		};
		const cancellationPoll = setInterval(() => {
			if (!shouldContinue()) {
				void worker.terminate();
				finish();
			}
		}, 25);
		worker.on("message", (message: { type?: string; runs?: AsyncRunSummary[]; error?: string }) => {
			if (message?.type === "result" && Array.isArray(message.runs)) finish(undefined, message.runs);
			else finish(new Error(message?.error ?? "Async run listing worker returned an invalid response"));
		});
		worker.on("error", (error: Error) => finish(error));
		worker.on("exit", (code: number) => {
			if (!settled) finish(new Error(`Async run listing worker exited before reporting (code ${code})`));
		});
	});
}

/** Enumerate active runs asynchronously, yielding after each run so restoration cannot monopolize input. */
export interface YieldingAsyncRunListOptions {
	sliceBudgetMs?: number;
	now?: () => number;
	yieldToEventLoop?: () => Promise<void>;
	onSlice?: (entryName: string, elapsedMs: number, budgetMs: number) => void;
}

export async function listAsyncRunsYielding(
	asyncDirRoot: string,
	options: AsyncRunListOptions = {},
	shouldContinue: () => boolean = () => true,
	yielding: YieldingAsyncRunListOptions = {},
): Promise<AsyncRunSummary[]> {
	const budgetMs = yielding.sliceBudgetMs ?? 10;
	if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw new Error("sliceBudgetMs must be a positive finite number");
	const now = yielding.now ?? (() => performance.now());
	const yieldToEventLoop = yielding.yieldToEventLoop ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
	const runs: AsyncRunSummary[] = [];
	let directory: fs.Dir;
	try {
		directory = await fs.promises.opendir(asyncDirRoot);
	} catch (error) {
		if (isNotFoundError(error)) return [];
		throw new Error(`Failed to list async runs in '${asyncDirRoot}': ${getErrorMessage(error)}`, {
			cause: error instanceof Error ? error : undefined,
		});
	}

	let sliceStartedAt = now();
	for await (const entry of directory) {
		if (!shouldContinue()) break;
		if (!entry.isDirectory() || isSessionRunIndexEntryName(entry.name)) continue;
		runs.push(...listAsyncRuns(asyncDirRoot, { ...options, entryNames: [entry.name] }));
		const sliceElapsedMs = Math.max(0, now() - sliceStartedAt);
		yielding.onSlice?.(entry.name, sliceElapsedMs, budgetMs);
		if (sliceElapsedMs > budgetMs) {
			await yieldToEventLoop();
			sliceStartedAt = now();
		}
	}
	const sorted = sortRuns(runs);
	return options.limit !== undefined ? sorted.slice(0, options.limit) : sorted;
}

function formatActivityFacts(input: { activityState?: ActivityState; lastActivityAt?: number; currentTool?: string; currentToolStartedAt?: number; currentPath?: string; turnCount?: number; toolCount?: number; steering?: SteeringStatus; turnBudget?: TurnBudgetState; turnBudgetExceeded?: boolean; wrapUpRequested?: boolean }): string | undefined {
	const facts: string[] = [];
	if (input.currentTool && input.currentToolStartedAt !== undefined) facts.push(`tool ${input.currentTool} ${formatDuration(Math.max(0, Date.now() - input.currentToolStartedAt))}`);
	else if (input.currentTool) facts.push(`tool ${input.currentTool}`);
	if (input.currentPath) facts.push(shortenPath(input.currentPath));
	if (input.turnCount !== undefined) facts.push(`${input.turnCount} turns`);
	if (input.turnBudgetExceeded && input.turnBudget) facts.push(`turn budget exceeded ${input.turnBudget.turnCount}/${input.turnBudget.maxTurns}+${input.turnBudget.graceTurns}`);
	else if (input.turnBudget?.outcome === "termination-deferred") facts.push(`turn-budget termination deferred ${input.turnBudget.turnCount}/${input.turnBudget.maxTurns}+${input.turnBudget.graceTurns}`);
	else if (input.wrapUpRequested && input.turnBudget) facts.push(`wrap-up requested ${input.turnBudget.turnCount}/${input.turnBudget.maxTurns}`);
	else if (input.turnBudget) facts.push(`turn budget ${input.turnBudget.turnCount}/${input.turnBudget.maxTurns}+${input.turnBudget.graceTurns}`);
	if (input.toolCount !== undefined) facts.push(`${input.toolCount} tools`);
	if (input.steering) facts.push(`steering ${input.steering.scheduled} scheduled, ${input.steering.pending} pending, ${input.steering.delivered} delivered, ${input.steering.failed} failed, ${input.steering.recovered} recovered`);
	const activity = formatActivityLabel(input.lastActivityAt, input.activityState, Date.now(), input.currentTool, input.currentToolStartedAt);
	return activity || facts.length ? [activity, ...facts].filter(Boolean).join(" | ") : undefined;
}

function formatStepLine(step: AsyncRunStepSummary): string {
	const display = step.label ? `${step.label} (${step.agent})` : step.agent;
	const phase = step.phase ? `[${step.phase}] ` : "";
	const parts = [`${step.index + 1}. ${phase}${display}`, step.status];
	// A child that compacted and then died on the compaction's own abort is a
	// different event from a crash, so the reason is visible without the JSON.
	if (step.failureKind) parts.push(`${step.failureKind}${step.retryable ? " (retryable)" : ""}`);
	const activity = formatActivityFacts(step);
	if (activity) parts.push(activity);
	const modelThinking = formatModelThinking(step.model, step.thinking);
	if (modelThinking) parts.push(modelThinking);
	if (step.durationMs !== undefined) parts.push(formatDuration(step.durationMs));
	if (step.tokens) parts.push(`${formatTokens(step.tokens.total)} tok`);
	return parts.join(" | ");
}

export function formatAsyncRunOutputPath(run: Pick<AsyncRunSummary, "asyncDir" | "outputFile">): string | undefined {
	if (!run.outputFile) return undefined;
	return path.isAbsolute(run.outputFile) ? run.outputFile : path.join(run.asyncDir, run.outputFile);
}

export function formatAsyncRunProgressLabel(run: Pick<AsyncRunSummary, "mode" | "state" | "currentStep" | "chainStepCount" | "parallelGroups" | "steps">): string {
	const stepCount = run.steps.length || 1;
	const chainStepCount = run.chainStepCount ?? stepCount;
	const groups = normalizeParallelGroups(run.parallelGroups, run.steps.length, chainStepCount);
	const activeGroup = run.currentStep !== undefined
		? groups.find((group) => run.currentStep! >= group.start && run.currentStep! < group.start + group.count)
		: undefined;
	if (activeGroup) {
		const groupSteps = run.steps.slice(activeGroup.start, activeGroup.start + activeGroup.count);
		const groupLabel = formatParallelOutcome(groupSteps, activeGroup.count, { showRunning: run.state === "running" });
		if (run.mode === "parallel") return groupLabel;
		return `step ${activeGroup.stepIndex + 1}/${chainStepCount} · parallel group: ${groupLabel}`;
	}
	if (run.mode === "parallel") return formatParallelOutcome(run.steps, stepCount, { showRunning: run.state === "running" });
	if (run.mode === "chain" && run.currentStep !== undefined && groups.length > 0) {
		const logicalStep = flatToLogicalStepIndex(run.currentStep, chainStepCount, groups);
		return `step ${logicalStep + 1}/${chainStepCount}`;
	}
	return run.currentStep !== undefined ? `step ${run.currentStep + 1}/${stepCount}` : `steps ${stepCount}`;
}

function formatRunHeader(run: AsyncRunSummary): string {
	const stepLabel = formatAsyncRunProgressLabel(run);
	const cwd = run.cwd ? shortenPath(run.cwd) : shortenPath(run.asyncDir);
	const activity = formatActivityFacts(run);
	const pending = run.pendingAppends ? ` | ${run.pendingAppends} pending append${run.pendingAppends === 1 ? "" : "s"}` : "";
	const salvage = run.salvageRefs && run.salvageRefs > 0 ? ` | salvage: ${run.salvageRefs} ref(s)` : "";
	return `${run.id} | ${run.state}${activity ? ` | ${activity}` : ""} | ${run.mode} | ${stepLabel}${pending}${salvage} | ${cwd}`;
}

export function formatAsyncRunList(runs: AsyncRunSummary[], heading = "Active async runs"): string {
	if (runs.length === 0) return `No ${heading.toLowerCase()}.`;

	const lines = [`${heading}: ${runs.length}`, ""];
	for (const run of runs) {
		lines.push(`- ${formatRunHeader(run)}`);
		for (const step of run.steps) {
			lines.push(`  ${formatStepLine(step)}`);
			lines.push(...formatNestedRunStatusLines(step.children, { indent: "    ", maxLines: 12 }));
		}
		const attached = new Set(run.steps.flatMap((step) => step.children?.map((child) => child.id) ?? []));
		const unattached = run.nestedChildren?.filter((child) => !attached.has(child.id)) ?? [];
		lines.push(...formatNestedRunStatusLines(unattached, { indent: "  ", maxLines: 12 }));
		if (run.error) lines.push(`  Error: ${run.error}`);
		for (const warning of run.nestedWarnings ?? []) lines.push(`  Warning: ${warning}`);
		const outputPath = formatAsyncRunOutputPath(run);
		if (outputPath) lines.push(`  output: ${shortenPath(outputPath)}`);
		if (run.sessionFile) lines.push(`  session: ${shortenPath(run.sessionFile)}`);
		lines.push("");
	}
	return lines.join("\n").trimEnd();
}
