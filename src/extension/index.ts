import { toolError } from "../agents/agent-management.ts";
import { setJobCgroupEntry } from "../job-cgroup.ts";
/**
 * Subagent Tool
 *
 * Full-featured subagent with sync and async modes.
 * - Sync (default): Streams output, renders markdown, tracks usage
 * - Async: Background execution, emits events when done
 *
 * Modes: single (agent + task), parallel (tasks[]), chain (chain[] with {previous})
 * Toggle: async parameter (default: false, configurable via config.json)
 *
 * Config file: ~/.pi/agent/extensions/subagent/config.json
 *   { "asyncByDefault": true, "forceTopLevelAsync": true, "maxSubagentDepth": 1, "intercomBridge": { "mode": "always", "instructionFile": "./intercom-bridge.md" }, "worktreeSetupHook": "./scripts/setup-worktree.mjs" }
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { keyText, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Box, Container, Spacer, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { discoverAgents } from "../agents/agents.ts";
import { toolResultErrorHook } from "../agents/agent-management.ts";
import { cleanupAllArtifactDirs, cleanupOldArtifacts, getArtifactsDir } from "../shared/artifacts.ts";
import { resolveCurrentSessionId } from "../shared/session-identity.ts";
import { cleanupOldChainDirs } from "../shared/settings.ts";
import { ASYNC_RUN_GC_STARTUP_DELAY_MS, runAsyncRunGc } from "../runs/background/async-run-retention.ts";
import { clearLegacyResultAnimationTimer, renderSubagentResult } from "../tui/render.ts";
import { SubagentParams } from "./schemas.ts";
import { validateChainInput } from "./chain-validation.ts";
import { createSubagentExecutor, type SubagentParamsLike } from "../runs/foreground/subagent-executor.ts";
import { createAsyncJobTracker } from "../runs/background/async-job-tracker.ts";
import { createStartupReconciliationController, STARTUP_RECONCILIATION_DISABLE_ENV } from "./startup-maintenance.ts";
import { createResultWatcher } from "../runs/background/result-watcher.ts";
import { createScheduledRunManager } from "../runs/background/scheduled-runs.ts";
import { registerSlashCommands } from "../slash/slash-commands.ts";
import { registerPromptTemplateDelegationBridge } from "../slash/prompt-template-bridge.ts";
import { registerMainWatchdog } from "../watchdog/register-main.ts";
import { registerSlashSubagentBridge } from "../slash/slash-bridge.ts";
import { createNativeSupervisorChannel } from "../intercom/native-supervisor-channel.ts";
import { registerSubagentRpcBridge } from "./rpc.ts";
import { clearSlashSnapshots, getSlashRenderableSnapshot, resolveSlashMessageDetails, restoreSlashFinalSnapshots, type SlashMessageDetails } from "../slash/slash-live-state.ts";
import { inspectSubagentStatus } from "../runs/background/run-status.ts";
import { resolveWaitToolConfig } from "../runs/background/subagent-wait.ts";
import { resolveStepNotifyConfig } from "../runs/background/step-notify-config.ts";
import { registerStepNotifications } from "../runs/background/step-notify.ts";
import { registerStepResultEvents } from "../runs/background/step-result-events.ts";
import { resolveAsyncByDefault } from "../runs/background/async-default-config.ts";
import { registerWaitTool } from "../runs/background/wait-tool.ts";
import { resolveSupervisorCheckpointMs } from "../runs/shared/sync-wake.ts";
import { SessionModelDefaultStore } from "../runs/shared/session-model-default.ts";
import { recordToolStallTelemetry } from "../runs/shared/subagent-control.ts";
import { drainOutstandingWork } from "../runs/background/auto-drain.ts";
import { registerBackgroundWorkProvider } from "../api/background-work.ts";
import { createSubagentBackgroundWorkProvider } from "../runs/background/background-work-provider.ts";
import registerSubagentNotify, { resolveSubagentNotifyDetails, type SubagentNotifyDetails, type SubagentNotifyEnvelope } from "../runs/background/notify.ts";
import { registerPendingResultsSweep } from "../runs/background/pending-results-sweep.ts";
import { formatSteeringNotice, handleSubagentSteeringNotice, SUBAGENT_STEERING_MESSAGE_TYPE, type SubagentSteeringMessageDetails } from "./steering-notices.ts";
import { SUBAGENT_CHILD_ENV, SUBAGENT_PARENT_SESSION_ENV } from "../runs/shared/pi-args.ts";
import { formatDuration, shortenPath } from "../shared/formatters.ts";
import { loadConfig } from "./config.ts";
import { buildSubagentToolDescription } from "./tool-description.ts";
import {
	type Details,
	type SubagentState,
	ASYNC_DIR,
	DEFAULT_ARTIFACT_CONFIG,
	RESULTS_DIR,
	SLASH_RESULT_TYPE,
	SLASH_TEXT_RESULT_TYPE,
	SUBAGENT_ASYNC_COMPLETE_EVENT,
	SUBAGENT_ASYNC_STARTED_EVENT,
	SUBAGENT_CONTROL_EVENT,
	SUBAGENT_STEERING_NOTICE_EVENT,
	WIDGET_KEY,
	resolveMaxSubagentSpawnsPerSession,
} from "../shared/types.ts";
import {
	clearPendingForegroundControlNotices,
	formatSubagentControlNotice,
	handleSubagentControlNotice,
	SUBAGENT_CONTROL_MESSAGE_TYPE,
	type SubagentControlMessageDetails,
} from "./control-notices.ts";

export { loadConfig } from "./config.ts";

/**
 * Derive subagent session base directory from parent session file.
 * If parent session is ~/.pi/agent/sessions/abc123.jsonl,
 * returns ~/.pi/agent/sessions/abc123/ as the base.
 * Callers add runId to create the actual session root: abc123/{runId}/
 * Falls back to a unique temp directory if no parent session.
 */
function getSubagentSessionRoot(parentSessionFile: string | null): string {
	if (parentSessionFile) {
		const baseName = path.basename(parentSessionFile, ".jsonl");
		const sessionsDir = path.dirname(parentSessionFile);
		return path.join(sessionsDir, baseName);
	}
	return fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-session-"));
}

function expandTilde(p: string): string {
	return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

/**
 * Create a directory and verify it is actually accessible.
 * On Windows with Azure AD/Entra ID, directories created shortly after
 * wake-from-sleep can end up with broken NTFS ACLs (null DACL) when the
 * cloud SID cannot be resolved without network connectivity. This leaves
 * the directory completely inaccessible to the creating user.
 */
function ensureAccessibleDir(dirPath: string): void {
	fs.mkdirSync(dirPath, { recursive: true });
	try {
		fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
	} catch {
		try {
			fs.rmSync(dirPath, { recursive: true, force: true });
		} catch {
			// Best effort: retry mkdir/access even if cleanup fails.
		}
		fs.mkdirSync(dirPath, { recursive: true });
		fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
	}
}

function isSlashResultRunning(result: { details?: Details }): boolean {
	return result.details?.progress?.some((entry) => entry.status === "running")
		|| result.details?.results.some((entry) => entry.progress?.status === "running")
		|| false;
}

function isSlashResultError(result: { details?: Details }): boolean {
	return result.details?.results.some((entry) => entry.exitCode !== 0 && entry.progress?.status !== "running") || false;
}

function isStaleExtensionContextError(error: unknown): boolean {
	return error instanceof Error && error.message.includes("Extension context no longer active");
}

function rebuildSlashResultContainer(
	container: Container,
	result: AgentToolResult<Details>,
	options: { expanded: boolean },
	theme: ExtensionContext["ui"]["theme"],
): void {
	container.clear();
	container.addChild(new Spacer(1));
	const boxTheme = isSlashResultRunning(result) ? "toolPendingBg" : isSlashResultError(result) ? "toolErrorBg" : "toolSuccessBg";
	const box = new Box(1, 1, (text: string) => theme.bg(boxTheme, text));
	box.addChild(renderSubagentResult(result, options, theme));
	container.addChild(box);
}

function createSlashResultComponent(
	details: SlashMessageDetails,
	options: { expanded: boolean },
	theme: ExtensionContext["ui"]["theme"],
): Container {
	const container = new Container();
	let lastVersion = -1;
	container.render = (width: number): string[] => {
		const snapshot = getSlashRenderableSnapshot(details);
		if (snapshot.version !== lastVersion || isSlashResultRunning(snapshot.result)) {
			lastVersion = snapshot.version;
			rebuildSlashResultContainer(container, snapshot.result, options, theme);
		}
		return Container.prototype.render.call(container, width);
	};
	return container;
}

class SubagentControlNoticeComponent implements Component {
	// Explicit fields rather than constructor parameter properties: node runs
	// TypeScript in strip-only mode (no --experimental-transform-types, which
	// node 26 rejects), and strip-only mode cannot emit parameter properties.
	private readonly details: SubagentControlMessageDetails;
	private readonly theme: ExtensionContext["ui"]["theme"];

	constructor(details: SubagentControlMessageDetails, theme: ExtensionContext["ui"]["theme"]) {
		this.details = details;
		this.theme = theme;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const eventLabel = this.details.event.type.replaceAll("_", " ");
		if (width < 3) return [truncateToWidth(`Subagent ${eventLabel}`, width)];
		const bodyWidth = Math.max(1, width - 2);
		const borderChar = "─";
		const header = ` ⚠ Subagent ${eventLabel}: ${this.details.event.agent} `;
		const headerText = truncateToWidth(header, bodyWidth, "");
		const headerPadding = Math.max(0, bodyWidth - visibleWidth(headerText));
		const lines = [this.theme.fg("accent", `╭${headerText}${borderChar.repeat(headerPadding)}╮`)];

		for (const line of wrapTextWithAnsi(formatSubagentControlNotice(this.details), bodyWidth)) {
			const text = truncateToWidth(line, bodyWidth, "");
			const padding = Math.max(0, bodyWidth - visibleWidth(text));
			lines.push(this.theme.fg("accent", `│${text}${" ".repeat(padding)}│`));
		}
		lines.push(this.theme.fg("accent", `╰${borderChar.repeat(bodyWidth)}╯`));
		return lines;
	}
}

export default function registerSubagentExtension(pi: ExtensionAPI): void {
	// The join-failure recorder is installed before the child-process early return
	// below, because a subagent child is itself a pi process that spawns bash and
	// pi grandchildren and its failed joins used to have no reporter at all. It is
	// installed with a direct call rather than a session_start handler: child mode
	// must register NOTHING (test/unit/subagent-extension-child-mode.test.ts), and
	// pi.appendEntry needs no handler to work.
	setJobCgroupEntry((customType, data) => pi.appendEntry(customType, data));
	if (process.env[SUBAGENT_CHILD_ENV] === "1") {
		return;
	}
	const globalStore = globalThis as Record<string, unknown>;
	const runtimeCleanupStoreKey = "__piSubagentRuntimeCleanup";
	const previousRuntimeCleanup = globalStore[runtimeCleanupStoreKey];
	if (typeof previousRuntimeCleanup === "function") {
		try {
			previousRuntimeCleanup();
		} catch {
			// Best effort cleanup for stale timers from an older reload.
		}
	}

	ensureAccessibleDir(RESULTS_DIR);
	ensureAccessibleDir(ASYNC_DIR);
	cleanupOldChainDirs();
	const startupReconciliation = createStartupReconciliationController();
	const asyncRunGcTimer = process.env.NODE_TEST_CONTEXT
		? null
		: setTimeout(() => {
			void runAsyncRunGc({
				log: (line) => {
					try {
						pi.appendEntry("subagent_async_run_gc", { line });
					} catch {
						// GC telemetry is best-effort; startup must stay available.
					}
				},
			}).catch((error: unknown) => {
				try {
					pi.appendEntry("subagent_async_run_gc", {
						line: `[subagent async-run GC] failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				} catch {
					// GC telemetry is best-effort; startup must stay available.
				}
			});
		}, ASYNC_RUN_GC_STARTUP_DELAY_MS);
	asyncRunGcTimer?.unref?.();

	const config = loadConfig();
	const waitToolConfig = resolveWaitToolConfig(config.waitTool);
	const stepNotifyConfig = resolveStepNotifyConfig(config.stepNotify);
	const resolvedAsyncDefault = resolveAsyncByDefault(config);
	const asyncByDefault = resolvedAsyncDefault.asyncByDefault;
	const tempArtifactsDir = getArtifactsDir(null);
	cleanupAllArtifactDirs(DEFAULT_ARTIFACT_CONFIG.cleanupDays);

	const state: SubagentState = {
		userInputEpoch: 0,
		baseCwd: "",
		currentSessionId: null,
		subagentInProgress: false,
		subagentSpawns: {
			sessionId: null,
			count: 0,
			configuredLimit: resolveMaxSubagentSpawnsPerSession(config.maxSubagentSpawnsPerSession) ?? null,
			granted: 0,
			grantHistory: [],
		},
		asyncJobs: new Map(),
		fleetJobs: new Map(),
		foregroundRuns: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		pendingForegroundControlNotices: new Map(),
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: {
			schedule: () => false,
			clear: () => {},
		},
	};

	const supervisorChannel = createNativeSupervisorChannel(pi, state);
	const sessionModelDefaults = new SessionModelDefaultStore();
	const mainWatchdog = registerMainWatchdog(pi);
	const backgroundWorkProvider = createSubagentBackgroundWorkProvider({
		asyncDir: ASYNC_DIR,
		getSessionId: () => state.currentSessionId,
	});
	let disposeBackgroundWorkProvider = registerBackgroundWorkProvider(backgroundWorkProvider);
	let disposeSubagentNotify = () => {};
	let disposePendingResultsSweep = () => {};
	let disposeStepNotifications = () => {};
	let disposeStepResultEvents = () => {};
	const { startResultWatcher, primeExistingResults, stopResultWatcher } = createResultWatcher(
		pi,
		state,
		RESULTS_DIR,
		10 * 60 * 1000,
	);
	startResultWatcher();
	primeExistingResults();

	const runtimeCleanup = () => {
		startupReconciliation.dispose();
		if (asyncRunGcTimer) clearTimeout(asyncRunGcTimer);
		disposeBackgroundWorkProvider();
		disposeBackgroundWorkProvider = () => {};
		disposeSubagentNotify();
		disposePendingResultsSweep();
		disposeStepNotifications();
		disposeStepResultEvents();
		mainWatchdog.dispose();
		stopResultWatcher();
		scheduledRunManager.stop();
		supervisorChannel.dispose();
		clearPendingForegroundControlNotices(state);
		if (state.poller) {
			clearInterval(state.poller);
			state.poller = null;
		}
	};
	globalStore[runtimeCleanupStoreKey] = runtimeCleanup;

	const { ensurePoller, refreshWidget, handleStarted, handleComplete, resetJobs, restoreActiveJobsYielding } = createAsyncJobTracker(pi, state, ASYNC_DIR, {
		widgetEnabled: config.asyncWidget !== false,
	});
	let executorExecute: ((id: string, params: SubagentParamsLike, signal: AbortSignal, onUpdate: ((r: AgentToolResult<Details>) => void) | undefined, ctx: ExtensionContext) => Promise<AgentToolResult<Details>>) | undefined;
	const scheduledRunManager = createScheduledRunManager({
		config,
		launch: (params, ctx, signal) => {
			if (!executorExecute) {
				return Promise.resolve(toolError({
					content: [{ type: "text", text: "Scheduled subagent launch is unavailable (executor not ready)." }],

					details: { mode: "management" as const, results: [] },
				}));
			}
			return executorExecute(randomUUID(), params, signal, undefined, ctx);
		},
	});
	const executor = createSubagentExecutor({
		pi,
		state,
		config,
		asyncByDefault,
		asyncByDefaultExplicit: resolvedAsyncDefault.asyncByDefaultExplicit,
		waitToolEnabled: waitToolConfig.enabled,
		handleScheduledRunAction: (params, ctx) => scheduledRunManager.handleToolCall(params, ctx),
		watchdog: mainWatchdog,
		sessionModelDefaults,
		tempArtifactsDir,
		getSubagentSessionRoot,
		expandTilde,
		discoverAgents,
	});
	executorExecute = executor.execute;

	pi.registerMessageRenderer<SlashMessageDetails>(SLASH_RESULT_TYPE, (message, options, theme) => {
		const details = resolveSlashMessageDetails(message.details);
		if (!details) return undefined;
		return createSlashResultComponent(details, options, theme);
	});

	pi.registerMessageRenderer<undefined>(SLASH_TEXT_RESULT_TYPE, (message, _options, _theme) => {
		const content = typeof message.content === "string"
			? message.content
			: message.content
				.filter((entry) => entry.type === "text")
				.map((entry) => entry.text)
				.join("\n");
		return new Text(content, 0, 0);
	});

	pi.registerMessageRenderer<SubagentNotifyDetails | SubagentNotifyEnvelope>("subagent-notify", (message, options, theme) => {
		const content = typeof message.content === "string" ? message.content : "";
		const completions = resolveSubagentNotifyDetails(message.details, content);
		if (completions.length === 0) return new Text(content, 0, 0);
		const text = completions.map((details) => {
			const icon = details.status === "completed"
				? theme.fg("success", "✓")
				: details.status === "paused"
					? theme.fg("warning", "■")
					: theme.fg("error", "✗");
			const parts: string[] = [];
			if (details.taskInfo) parts.push(details.taskInfo);
			if (details.durationMs !== undefined) parts.push(formatDuration(details.durationMs));
			let rendered = `${icon} ${theme.bold(details.agent)} ${theme.fg("dim", details.status)}`;
			if (parts.length > 0) rendered += ` ${theme.fg("dim", "·")} ${parts.map((part) => theme.fg("dim", part)).join(` ${theme.fg("dim", "·")} `)}`;
			const trimmedPreview = details.resultPreview.trim();
			const previewLines = options.expanded
				? trimmedPreview.split("\n").filter((line) => line.trim())
				: [trimmedPreview.split("\n", 1)[0] ?? ""].filter((line) => line.trim());
			for (const line of previewLines.length > 0 ? previewLines : ["(no output)"]) {
				rendered += `\n  ${theme.fg("dim", `⎿  ${line}`)}`;
			}
			if (!options.expanded && trimmedPreview.includes("\n")) {
				const expandKey = keyText("app.tools.expand");
				rendered += `\n  ${theme.fg("dim", `${expandKey} full notification`)}`;
			}
			if (details.sessionLabel && details.sessionValue) {
				rendered += `\n  ${theme.fg("muted", `${details.sessionLabel}: ${shortenPath(details.sessionValue)}`)}`;
			}
			return rendered;
		}).join("\n\n");
		return new Text(text, 0, 0);
	});

	pi.registerMessageRenderer<SubagentSteeringMessageDetails>(SUBAGENT_STEERING_MESSAGE_TYPE, (message, _options, theme) => {
		const details = message.details as SubagentSteeringMessageDetails | undefined;
		if (!details) return undefined;
		return new Text(theme.fg(details.state === "recovered" ? "warning" : "error", formatSteeringNotice(details)), 0, 0);
	});

	pi.registerMessageRenderer<SubagentControlMessageDetails>(SUBAGENT_CONTROL_MESSAGE_TYPE, (message, _options, theme) => {
		const details = message.details as SubagentControlMessageDetails | undefined;
		if (!details?.event) return undefined;
		const content = typeof message.content === "string" ? message.content : undefined;
		return new SubagentControlNoticeComponent({ ...details, noticeText: formatSubagentControlNotice(details, content) }, theme);
	});

	const executeSubagentCollapsed = (id: string, params: SubagentParamsLike, signal: AbortSignal, onUpdate: ((result: AgentToolResult<Details>) => void) | undefined, ctx: ExtensionContext) => {
		if (ctx.hasUI) ctx.ui.setToolsExpanded(false);
		return executor.execute(id, params, signal, onUpdate, ctx);
	};

	const slashBridge = registerSlashSubagentBridge({
		events: pi.events,
		getContext: () => state.lastUiContext,
		execute: (id, params, signal, onUpdate, ctx) =>
			executeSubagentCollapsed(id, params, signal, onUpdate, ctx),
	});

	const promptTemplateBridge = registerPromptTemplateDelegationBridge({
		events: pi.events,
		getContext: () => state.lastUiContext,
		execute: (requestId, params, signal, ctx, onUpdate) =>
			executeSubagentCollapsed(requestId, params, signal, onUpdate, ctx),
	});

	const rpcBridge = registerSubagentRpcBridge({
		events: pi.events,
		getContext: () => state.lastUiContext,
		execute: (id, params, signal, onUpdate, ctx) => executor.execute(id, params, signal, onUpdate, ctx),
	});

	function effectiveParallelTaskCount(tasks: Array<{ count?: unknown }> | undefined): number {
		if (!tasks || tasks.length === 0) return 0;
		return tasks.reduce((total, task) => {
			const count = typeof task.count === "number" && Number.isInteger(task.count) && task.count >= 1 ? task.count : 1;
			return total + count;
		}, 0);
	}

	const tool: ToolDefinition<typeof SubagentParams, Details> = {
		name: "subagent",
		label: "Subagent",
		description: buildSubagentToolDescription(config),
		parameters: SubagentParams,

		prepareArguments(args) {
			// Run friendly chain validation before pi-ai's raw TypeBox schema check
			// so the model sees which property is disallowed, what is allowed, and a
			// valid example instead of `chain.N: must not have additional properties`.
			validateChainInput(args);
			return args as never;
		},

		execute(id, params, signal, onUpdate, ctx) {
			return executeSubagentCollapsed(id, params, signal, onUpdate, ctx);
		},

		renderCall(args, theme) {
			if (args.action) {
				const target = args.agent || args.chainName || "";
				return new Text(
					`${theme.fg("toolTitle", theme.bold("subagent "))}${args.action}${target ? ` ${theme.fg("accent", target)}` : ""}`,
					0, 0,
				);
			}
			const isParallel = (args.tasks?.length ?? 0) > 0;
			const parallelCount = effectiveParallelTaskCount(args.tasks as Array<{ count?: unknown }> | undefined);
			const asyncLabel = args.async === true && args.clarify !== true ? theme.fg("warning", " [async]") : "";
			if (args.chain?.length)
				return new Text(
					`${theme.fg("toolTitle", theme.bold("subagent "))}chain (${args.chain.length})${asyncLabel}`,
					0,
					0,
				);
			if (isParallel)
				return new Text(
					`${theme.fg("toolTitle", theme.bold("subagent "))}parallel (${parallelCount})${asyncLabel}`,
					0,
					0,
				);
			return new Text(
				`${theme.fg("toolTitle", theme.bold("subagent "))}${theme.fg("accent", args.agent || "?")}${asyncLabel}`,
				0,
				0,
			);
		},

		renderResult(result, options, theme, context) {
			clearLegacyResultAnimationTimer(context);
			return renderSubagentResult(result, options, theme);
		},

	};

	pi.registerTool(tool);

	// Minimal model guidance — list/models actions do the heavy lifting.
	const registerToolPromptGuidelines = (
		pi as typeof pi & {
			registerToolPromptGuidelines?: (toolName: string, guidelines: string[]) => void;
		}
	).registerToolPromptGuidelines;
	registerToolPromptGuidelines?.call(pi, "subagent", [
		"Model routing: add model: \"provider/id\" to override (e.g. model: \"openai-codex/gpt-5.6-luna\").",
		"Bare names auto-resolve (\"gpt-5.6-luna\" → openai-codex). Omit model to inherit parent session.",
		"Discover models via subagent({action: \"list\"}) or subagent({action: \"models\"}).",
	]);

	registerWaitTool(pi, state, waitToolConfig.enabled, resolveSupervisorCheckpointMs(config), waitToolConfig.yieldOnUserInput);

	pi.on("input", (event) => {
		// Any input that will be delivered to the agent ends an interactive wait.
		// An extension-injected message is queued work too: blocking through the
		// checkpoint while it sits undelivered is idle time. Record the source so
		// the returned checkpoint can name what ended the wait.
		state.userInputEpoch++;
		state.lastInputSource = event.source;
		return { action: "continue" };
	});

	pi.on("agent_end", async (_event, ctx) => {
		if (ctx.hasUI) return;
		await drainOutstandingWork({ state, events: pi.events });
	});

	registerSlashCommands(pi, state);

	const eventUnsubscribeStoreKey = "__piSubagentEventUnsubscribes";
	const controlNoticeSeenStoreKey = "__piSubagentVisibleControlNotices";
	const previousEventUnsubscribes = globalStore[eventUnsubscribeStoreKey];
	if (Array.isArray(previousEventUnsubscribes)) {
		for (const unsubscribe of previousEventUnsubscribes) {
			if (typeof unsubscribe !== "function") continue;
			try {
				unsubscribe();
			} catch {
				// Best effort cleanup for stale handlers from an older reload.
			}
		}
	}
	disposeSubagentNotify = registerSubagentNotify(pi, state, { batchConfig: config.completionBatch });
	disposePendingResultsSweep = registerPendingResultsSweep(pi, state, ASYNC_DIR);
	// Always on: this is what wakes a sleeping wait, independent of whether the
	// progressive notification feature is enabled.
	disposeStepResultEvents = registerStepResultEvents(pi, state);
	disposeStepNotifications = registerStepNotifications(pi, state, stepNotifyConfig.enabled);

	const existingVisibleControlNotices = globalStore[controlNoticeSeenStoreKey];
	const visibleControlNotices = existingVisibleControlNotices instanceof Set ? existingVisibleControlNotices as Set<string> : new Set<string>();
	globalStore[controlNoticeSeenStoreKey] = visibleControlNotices;
	const controlEventHandler = (payload: unknown) => {
		const details = payload as SubagentControlMessageDetails;
		if (details.source !== "async") recordToolStallTelemetry(pi.appendEntry.bind(pi), details.event);
		handleSubagentControlNotice({
			pi,
			state,
			visibleControlNotices,
			details: payload as SubagentControlMessageDetails,
		});
	};
	const steeringNoticeHandler = (payload: unknown) => {
		handleSubagentSteeringNotice({ pi, state, details: payload as SubagentSteeringMessageDetails });
	};
	const eventUnsubscribes = [
		pi.events.on(SUBAGENT_ASYNC_STARTED_EVENT, handleStarted),
		pi.events.on(SUBAGENT_ASYNC_COMPLETE_EVENT, handleComplete),
		pi.events.on(SUBAGENT_CONTROL_EVENT, controlEventHandler),
		pi.events.on(SUBAGENT_STEERING_NOTICE_EVENT, steeringNoticeHandler),
		rpcBridge.dispose,
	];
	globalStore[eventUnsubscribeStoreKey] = eventUnsubscribes;

	pi.on("tool_result", (event, ctx) => {
		const errorResult = toolResultErrorHook(event);
		if (event.toolName === "subagent" && ctx.hasUI) {
			state.lastUiContext = ctx;
			if (state.asyncJobs.size > 0) {
				refreshWidget(ctx);
				ensurePoller();
			}
		}
		return errorResult;
	});

	const cleanupSessionArtifacts = (ctx: ExtensionContext) => {
		try {
			const sessionFile = ctx.sessionManager.getSessionFile();
			if (sessionFile) {
				cleanupOldArtifacts(getArtifactsDir(sessionFile), DEFAULT_ARTIFACT_CONFIG.cleanupDays);
			}
		} catch {
			// Cleanup failures should not block session lifecycle events.
		}
	};

	const resetSessionState = (ctx: ExtensionContext) => {
		state.baseCwd = ctx.cwd;
		state.currentSessionId = resolveCurrentSessionId(ctx.sessionManager);
		state.subagentSpawns = {
			sessionId: state.currentSessionId,
			count: 0,
			configuredLimit: resolveMaxSubagentSpawnsPerSession(config.maxSubagentSpawnsPerSession) ?? null,
			granted: 0,
			grantHistory: [],
		};
		// Set PI_SUBAGENT_PARENT_SESSION for permission-system forwarding.
		// Only set in the root session (the interactive UI session), not in
		// child subagent processes — children inherit the parent's value
		// through the process environment at spawn time and must not overwrite
		// it with their own session identity.
		if (!process.env[SUBAGENT_CHILD_ENV]) {
			const sessionId = ctx.sessionManager.getSessionId();
			if (sessionId) {
				process.env[SUBAGENT_PARENT_SESSION_ENV] = sessionId;
			}
		}
		state.lastUiContext = ctx;
		cleanupSessionArtifacts(ctx);
		clearPendingForegroundControlNotices(state);
		resetJobs(ctx);
		startupReconciliation.invalidate();
		if (process.env[STARTUP_RECONCILIATION_DISABLE_ENV] !== "1") {
			startupReconciliation.schedule(async (isCurrent) => {
				try {
					await restoreActiveJobsYielding(ctx, isCurrent);
				} catch (error) {
					if (!isCurrent()) return;
					try {
						pi.appendEntry("subagent_startup_maintenance", {
							line: `stale-run restoration failed: ${error instanceof Error ? error.message : String(error)}`,
						});
					} catch {
						// Maintenance diagnostics are silent if the session log is unavailable.
					}
				}
			});
		}
		scheduledRunManager.bindSession(ctx);
		restoreSlashFinalSnapshots(ctx.sessionManager.getEntries());
		primeExistingResults();
	};

	pi.on("session_start", (_event, ctx) => {
		sessionModelDefaults.clear();
		resetSessionState(ctx);
		// Fresh per-session failure counters; the recorder itself is installed above.
		setJobCgroupEntry((customType, data) => pi.appendEntry(customType, data));
		rpcBridge.emitReady(ctx);
		supervisorChannel.start();
	});

	pi.on("session_shutdown", () => {
		startupReconciliation.dispose();
		if (asyncRunGcTimer) clearTimeout(asyncRunGcTimer);
		disposeBackgroundWorkProvider();
		disposeBackgroundWorkProvider = () => {};
		disposeSubagentNotify();
		delete process.env[SUBAGENT_PARENT_SESSION_ENV];
		for (const unsubscribe of eventUnsubscribes) {
			try {
				unsubscribe();
			} catch {
				// Best effort cleanup during shutdown.
			}
		}
		if (globalStore[eventUnsubscribeStoreKey] === eventUnsubscribes) {
			delete globalStore[eventUnsubscribeStoreKey];
		}
		stopResultWatcher();
		scheduledRunManager.stop();
		if (state.poller) clearInterval(state.poller);
		state.poller = null;
		clearPendingForegroundControlNotices(state);
		for (const timer of state.cleanupTimers.values()) {
			clearTimeout(timer);
		}
		state.cleanupTimers.clear();
		state.asyncJobs.clear();
		clearSlashSnapshots();
		slashBridge.cancelAll();
		slashBridge.dispose();
		promptTemplateBridge.cancelAll();
		promptTemplateBridge.dispose();
		supervisorChannel.dispose();
		if (globalStore[runtimeCleanupStoreKey] === runtimeCleanup) {
			delete globalStore[runtimeCleanupStoreKey];
		}
		try {
			if (state.lastUiContext?.hasUI) {
				state.lastUiContext.ui.setWidget(WIDGET_KEY, undefined);
			}
		} catch (error) {
			if (!isStaleExtensionContextError(error)) throw error;
		}
	});
}
