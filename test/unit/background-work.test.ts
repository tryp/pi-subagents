import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	BACKGROUND_WORK_PROTOCOL_VERSION,
	BACKGROUND_WORK_REGISTRY_KEY,
	listBackgroundWorkProviders,
	listBackgroundWorkWakeChannels,
	registerBackgroundWorkProvider,
	snapshotBackgroundWork,
	snapshotBackgroundWorkAttention,
	type BackgroundWorkSnapshot,
} from "../../src/api/background-work.ts";
import { waitForSubagents, type SubagentWaitDeps } from "../../src/runs/background/subagent-wait.ts";
import { listAsyncRuns } from "../../src/runs/background/async-status.ts";
import { createSubagentBackgroundWorkProvider } from "../../src/runs/background/background-work-provider.ts";
import type { SubagentState } from "../../src/shared/types.ts";

function clearRegistry(): void {
	delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for(BACKGROUND_WORK_REGISTRY_KEY)];
}

afterEach(clearRegistry);

function makeState(sessionId = "session-a"): SubagentState {
	return {
		baseCwd: "",
		currentSessionId: sessionId,
		asyncJobs: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	} as SubagentState;
}

function writeStatus(root: string, id: string, state: string, sessionId = "session-a"): void {
	const dir = path.join(root, id);
	fs.mkdirSync(dir, { recursive: true });
	const now = Date.now();
	fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({
		runId: id,
		mode: "single",
		state,
		sessionId,
		startedAt: now,
		lastUpdate: now,
		pid: 999999,
		steps: [{ agent: "worker", status: state }],
	}));
}

function waitDeps(root: string, state: SubagentState, backgroundWork: SubagentWaitDeps["backgroundWork"], sleep: () => Promise<void>): SubagentWaitDeps {
	return {
		state,
		backgroundWork,
		sleep,
		pollIntervalMs: 250,
		asyncDirRoot: path.join(root, "runs"),
		resultsDir: path.join(root, "results"),
		kill: () => true,
	};
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((part) => part.text ?? "").join("");
}

function snapshot(providers: string[], items: BackgroundWorkSnapshot["items"]): BackgroundWorkSnapshot {
	return { providers, items };
}

describe("background-work provider protocol", () => {
	it("declares protocol v2 and preserves an item summary in the active snapshot", () => {
		assert.equal(BACKGROUND_WORK_PROTOCOL_VERSION, 2);
		registerBackgroundWorkProvider({
			name: "patty",
			listActiveWork: () => [{ id: "job", sessionId: "session-a", summary: "running | step 1/2" }],
		});
		assert.deepEqual(snapshotBackgroundWork("session-a").items, [
			{ provider: "patty", id: "job", sessionId: "session-a", summary: "running | step 1/2" },
		]);
	});

	it("validates summary lines and retains the strict item-field allowlist", () => {
		registerBackgroundWorkProvider({
			name: "patty",
			listActiveWork: () => [{ id: "job", sessionId: "session-a", summary: "line one\nline two" }],
		});
		assert.throws(() => snapshotBackgroundWork("session-a"), /single line/);
		clearRegistry();

		registerBackgroundWorkProvider({
			name: "patty",
			listActiveWork: () => [{ id: "job", sessionId: "session-a", summary: "line one\rline two" }],
		});
		assert.throws(() => snapshotBackgroundWork("session-a"), /single line/);
		clearRegistry();

		registerBackgroundWorkProvider({
			name: "patty",
			listActiveWork: () => [{ id: "job", sessionId: "session-a", summary: "x".repeat(401) }],
		});
		assert.throws(() => snapshotBackgroundWork("session-a"), /at most 400 characters/);
		clearRegistry();

		registerBackgroundWorkProvider({
			name: "patty",
			listActiveWork: () => [{ id: "job", sessionId: "session-a", summary: "valid", extra: true } as never],
		});
		assert.throws(() => snapshotBackgroundWork("session-a"), /unknown fields: extra/);
	});

	it("replaces registrations safely across reloads and scopes snapshots to one session", () => {
		let context: { sessionId: string; nowMs: number } | undefined;
		const disposeOld = registerBackgroundWorkProvider({
			name: "patty",
			listActiveWork: () => [{ id: "old", sessionId: "session-a" }],
		});
		const replacement = {
			name: "patty",
			wakeChannels: ["patty:finished"],
			reconcile: (value: { sessionId: string; nowMs: number }) => { context = value; },
			listActiveWork: () => [
				{ id: "mine", sessionId: "session-a" },
				{ id: "theirs", sessionId: "session-b" },
			],
		};
		const disposeReplacement = registerBackgroundWorkProvider(replacement);
		disposeOld();

		assert.deepEqual(listBackgroundWorkProviders(), [replacement]);
		assert.deepEqual(listBackgroundWorkWakeChannels(), ["patty:finished"]);
		assert.deepEqual(snapshotBackgroundWork("session-a", 42), {
			providers: ["patty"],
			items: [{ provider: "patty", id: "mine", sessionId: "session-a" }],
		});
		assert.deepEqual(context, { sessionId: "session-a", nowMs: 42 });

		disposeReplacement();
		assert.deepEqual(listBackgroundWorkProviders(), []);
	});

	it("validates provider metadata and work items strictly", () => {
		assert.throws(() => registerBackgroundWorkProvider({ name: "patty", listActiveWork: () => [], listAttentionWork: "invalid" as never }), /listAttentionWork must be a function/);
		assert.throws(() => registerBackgroundWorkProvider({ name: " patty", listActiveWork: () => [] }), /leading or trailing/);
		assert.throws(() => registerBackgroundWorkProvider({ name: "patty", listActiveWork: () => [], wakeChannels: ["done", "done"] }), /duplicates/);

		registerBackgroundWorkProvider({
			name: "patty",
			listActiveWork: () => [{ id: "job", sessionId: "session-a", extra: true } as never],
		});
		assert.throws(() => snapshotBackgroundWork("session-a"), /unknown fields: extra/);
		clearRegistry();

		registerBackgroundWorkProvider({
			name: "patty",
			listActiveWork: () => [
				{ id: "job", sessionId: "session-a" },
				{ id: "job", sessionId: "session-a" },
			],
		});
		assert.throws(() => snapshotBackgroundWork("session-a"), /duplicate item 'job'/);
	});

	it("filters optional attention work by exact session without affecting active snapshots", () => {
		let attentionCalls = 0;
		registerBackgroundWorkProvider({
			name: "patty",
			listActiveWork: () => [{ id: "running", sessionId: "session-a" }],
			listAttentionWork: () => {
				attentionCalls += 1;
				return [
					{ id: "failed", sessionId: "session-a" },
					{ id: "other", sessionId: "session-b" },
				];
			},
		});
		assert.deepEqual(snapshotBackgroundWork("session-a").items, [{ provider: "patty", id: "running", sessionId: "session-a" }]);
		assert.equal(attentionCalls, 0);
		assert.deepEqual(snapshotBackgroundWorkAttention("session-a").items, [{ provider: "patty", id: "failed", sessionId: "session-a" }]);
		assert.equal(attentionCalls, 1);
	});

	it("preserves list and reconcile errors with provider context", () => {
		registerBackgroundWorkProvider({
			name: "broken-reconcile",
			reconcile: () => { throw new Error("pid probe failed"); },
			listActiveWork: () => [],
		});
		assert.throws(() => snapshotBackgroundWork("session-a"), /broken-reconcile.*pid probe failed/);
		clearRegistry();

		registerBackgroundWorkProvider({
			name: "broken-list",
			listActiveWork: () => { throw new Error("registry unavailable"); },
		});
		assert.throws(() => snapshotBackgroundWork("session-a"), /broken-list.*registry unavailable/);
	});

	it("discovers wake channels without reconciling or listing work", () => {
		let called = false;
		registerBackgroundWorkProvider({
			name: "patty",
			wakeChannels: ["patty:finished"],
			reconcile: () => { called = true; },
			listActiveWork: () => { called = true; return []; },
		});
		assert.deepEqual(listBackgroundWorkWakeChannels(), ["patty:finished"]);
		assert.equal(called, false);
	});
});

describe("pi-subagents background-work provider", () => {
	it("stays scoped to the indexed session instead of reading unrelated runs", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-provider-indexed-"));
		try {
			const prefix = path.basename(root);
			const runningId = `${prefix}-running-a`;
			const failedId = `${prefix}-failed-a`;
			const otherId = `${prefix}-other-b`;
			const newId = `${prefix}-new-a`;
			writeStatus(root, runningId, "running", "session-a");
			writeStatus(root, failedId, "failed", "session-a");
			writeStatus(root, otherId, "failed", "session-b");
			for (const id of [runningId, failedId, otherId]) {
				const statusPath = path.join(root, id, "status.json");
				const status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
				delete status.pid;
				fs.writeFileSync(statusPath, JSON.stringify(status));
			}
			listAsyncRuns(root, { sessionId: "session-a", kill: () => true });
			// Corrupt a foreign run after the session was indexed: a global rescan
			// would parse it and fail, while a session-scoped query skips it.
			fs.writeFileSync(path.join(root, otherId, "status.json"), "{ broken");
			const provider = createSubagentBackgroundWorkProvider({ asyncDir: root, getSessionId: () => "session-a" });
			assert.deepEqual((provider.listActiveWork?.() ?? []).map((item) => item.id), [runningId]);
			assert.ok((provider.listAttentionWork?.() ?? []).some((item) => item.id === failedId));

			// A new session run is still discovered from the directory change.
			writeStatus(root, newId, "running", "session-a");
			const newStatusPath = path.join(root, newId, "status.json");
			const newStatus = JSON.parse(fs.readFileSync(newStatusPath, "utf8"));
			delete newStatus.pid;
			fs.writeFileSync(newStatusPath, JSON.stringify(newStatus));
			assert.ok((provider.listActiveWork?.() ?? []).some((item) => item.id === newId));
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("exposes actionable async states but not healthy running work", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-provider-own-"));
		try {
			const id = (suffix: string) => `${path.basename(root)}-${suffix}`;
			for (const [suffix, state] of [["failed", "failed"], ["paused", "paused"], ["stopped", "stopped"], ["timed-out", "running"], ["tool-blocked", "running"], ["turn-blocked", "running"], ["step-attention", "running"], ["healthy", "running"]] as const) {
				writeStatus(root, id(suffix), state);
			}
			const stepAttentionStatusPath = path.join(root, id("step-attention"), "status.json");
			const stepAttentionStatus = JSON.parse(fs.readFileSync(stepAttentionStatusPath, "utf8"));
			stepAttentionStatus.steps[0].activityState = "needs_attention";
			fs.writeFileSync(stepAttentionStatusPath, JSON.stringify(stepAttentionStatus));
			writeStatus(root, id("other-session"), "failed", "session-b");
			for (const [suffix, fields] of [
				["timed-out", { timedOut: true }],
				["tool-blocked", { toolBudgetBlocked: true }],
				["turn-blocked", { turnBudgetExceeded: true }],
			] as const) {
				const statusPath = path.join(root, id(suffix), "status.json");
				const status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
				delete status.pid;
				fs.writeFileSync(statusPath, JSON.stringify({ ...status, ...fields }));
			}
			for (const suffix of ["healthy", "step-attention", "failed", "paused", "stopped", "other-session"]) {
				const statusPath = path.join(root, id(suffix), "status.json");
				const status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
				delete status.pid;
				fs.writeFileSync(statusPath, JSON.stringify(status));
			}
			const fixedNow = Date.now() + 60_000;
			const healthyStatusPath = path.join(root, id("healthy"), "status.json");
			const healthyStatus = JSON.parse(fs.readFileSync(healthyStatusPath, "utf8"));
			healthyStatus.startedAt = fixedNow - 12_000;
			healthyStatus.currentStep = 0;
			healthyStatus.steps[0].status = "running";
			healthyStatus.steps[0].lastActivityAt = fixedNow - 4_000;
			fs.writeFileSync(healthyStatusPath, JSON.stringify(healthyStatus));
			const provider = createSubagentBackgroundWorkProvider({ asyncDir: root, getSessionId: () => "session-a", now: () => fixedNow });
			const activeItems = provider.listActiveWork?.() ?? [];
			assert.deepEqual(activeItems.map((item) => item.id).sort(), [id("healthy"), id("step-attention"), id("timed-out"), id("tool-blocked"), id("turn-blocked")].sort());
			const healthyItem = activeItems.find((item) => item.id === id("healthy"));
			assert.ok(healthyItem?.summary);
			assert.match(healthyItem.summary, /running/);
			assert.match(healthyItem.summary, /single/);
			assert.match(healthyItem.summary, /step 1\/1/);
			assert.match(healthyItem.summary, /elapsed/);
			assert.doesNotMatch(healthyItem.summary, new RegExp(id("healthy")));
			assert.deepEqual(provider.listAttentionWork?.().map((item) => item.id).sort(), [id("failed"), id("paused"), id("stopped"), id("step-attention"), id("timed-out"), id("tool-blocked"), id("turn-blocked")].sort());
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("subagent_wait with background-work providers", () => {
	it("detects completion when another item replaces it at the same count", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-provider-replace-"));
		try {
			let stage = 0;
			const backgroundWork = {
				wakeChannels: () => [],
				snapshot: () => stage === 0
					? snapshot(["patty"], [{ provider: "patty", id: "job-a", sessionId: "session-a" }])
					: snapshot(["patty"], [{ provider: "patty", id: "job-b", sessionId: "session-a" }]),
			};
			const result = await waitForSubagents({}, undefined, waitDeps(root, makeState(), backgroundWork, async () => { stage = 1; }));
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /1 of 1 item\(s\) finished/);
			assert.match(textOf(result), /provider item\(s\) finished/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("waits for both initial async and provider identities in all mode", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-provider-mixed-"));
		try {
			const asyncRoot = path.join(root, "runs");
			writeStatus(asyncRoot, "run-a", "running");
			let stage = 0;
			const backgroundWork = {
				wakeChannels: () => [],
				snapshot: () => snapshot(["patty"], stage < 2 ? [{ provider: "patty", id: "job-a", sessionId: "session-a" }] : []),
			};
			const result = await waitForSubagents({ all: true }, undefined, waitDeps(root, makeState(), backgroundWork, async () => {
				stage += 1;
				if (stage === 1) writeStatus(asyncRoot, "run-a", "complete");
			}));
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /1 async run\(s\) and 1 provider item\(s\).*done/s);
			assert.equal(stage, 2);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("fails closed when a provider disappears or its snapshot throws", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-provider-missing-"));
		try {
			let calls = 0;
			const disappeared = await waitForSubagents({}, undefined, waitDeps(root, makeState(), {
				wakeChannels: () => [],
				snapshot: () => calls++ === 0
					? snapshot(["patty"], [{ provider: "patty", id: "job-a", sessionId: "session-a" }])
					: snapshot([], []),
			}, async () => {}));
			assert.equal(disappeared.isError, true);
			assert.match(textOf(disappeared), /provider 'patty' disappeared/);

			const failed = await waitForSubagents({}, undefined, waitDeps(root, makeState(), {
				wakeChannels: () => [],
				snapshot: () => { throw new Error("provider registry failed"); },
			}, async () => {}));
			assert.equal(failed.isError, true);
			assert.match(textOf(failed), /provider registry failed/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("can continue through needs-attention while draining", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-provider-attention-"));
		try {
			const asyncRoot = path.join(root, "runs");
			writeStatus(asyncRoot, "run-a", "running");
			const statusPath = path.join(asyncRoot, "run-a", "status.json");
			const status = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
			fs.writeFileSync(statusPath, JSON.stringify({ ...status, activityState: "needs_attention" }));
			let polls = 0;
			const result = await waitForSubagents({ all: true }, undefined, {
				...waitDeps(root, makeState(), { wakeChannels: () => [], snapshot: () => snapshot([], []) }, async () => {
					polls += 1;
					writeStatus(asyncRoot, "run-a", "complete");
				}),
				stopOnAttention: false,
			});
			assert.equal(result.isError, undefined);
			assert.equal(polls, 1);
			assert.match(textOf(result), /done/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("wakes on a provider channel instead of the poll interval", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-provider-event-"));
		try {
			let active = true;
			const handlers = new Map<string, Array<(data: unknown) => void>>();
			const events = {
				on(channel: string, handler: (data: unknown) => void) {
					const channelHandlers = handlers.get(channel) ?? [];
					channelHandlers.push(handler);
					handlers.set(channel, channelHandlers);
					return () => handlers.set(channel, (handlers.get(channel) ?? []).filter((candidate) => candidate !== handler));
				},
				emit(channel: string) {
					for (const handler of handlers.get(channel) ?? []) handler(undefined);
				},
			};
			const backgroundWork = {
				wakeChannels: () => ["patty:finished"],
				snapshot: () => snapshot(["patty"], active ? [{ provider: "patty", id: "job-a", sessionId: "session-a" }] : []),
			};
			const promise = waitForSubagents({}, undefined, {
				...waitDeps(root, makeState(), backgroundWork, async (ms?: number, signal?: AbortSignal) => {
					await new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, ms ?? 10_000);
						signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
					});
				}),
				events,
				pollIntervalMs: 10_000,
			});
			setTimeout(() => { active = false; events.emit("patty:finished"); }, 15);
			const result = await promise;
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /provider item\(s\) finished/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("pi-subagents background-work attention after delivery", () => {
	it("reports a terminal run only until its completion has been acknowledged", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-provider-ack-"));
		try {
			const id = (suffix: string) => `${path.basename(root)}-${suffix}`;
			writeStatus(root, id("failed-acked"), "failed");
			writeStatus(root, id("failed-unacked"), "failed");
			writeStatus(root, id("stopped-acked"), "stopped");
			writeStatus(root, id("paused-acked"), "paused");
			writeStatus(root, id("paused-ended-acked"), "paused");
			writeStatus(root, id("paused-ended-unacked"), "paused");
			writeStatus(root, id("running-attention-acked"), "running");
			for (const suffix of ["failed-acked", "failed-unacked", "stopped-acked", "paused-acked", "paused-ended-acked", "paused-ended-unacked", "running-attention-acked"]) {
				const statusPath = path.join(root, id(suffix), "status.json");
				const status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
				delete status.pid;
				if (suffix === "running-attention-acked") status.steps[0].activityState = "needs_attention";
				// A pause that arrives after the run's work ended leaves no child to resume.
				if (suffix.startsWith("paused-ended-")) status.endedAt = Date.now();
				fs.writeFileSync(statusPath, JSON.stringify(status));
			}
			// Acknowledged = the parent session already received this run's result.
			for (const suffix of ["failed-acked", "stopped-acked", "paused-acked", "paused-ended-acked", "running-attention-acked"]) {
				fs.writeFileSync(
					path.join(root, id(suffix), "completion-ack.json"),
					JSON.stringify({ version: 1, runId: id(suffix), acknowledgedAt: Date.now() }),
				);
			}

			const provider = createSubagentBackgroundWorkProvider({ asyncDir: root, getSessionId: () => "session-a" });
			const attention = (provider.listAttentionWork?.() ?? []).map((item) => item.id).sort();

			// Delivered terminal work is finished, not awaiting attention.
			assert.ok(!attention.includes(id("failed-acked")), "an acknowledged failure must not keep waking the parent");
			assert.ok(!attention.includes(id("stopped-acked")), "an acknowledged stop must not keep waking the parent");
			// Undelivered terminal work still needs the parent to look at it.
			assert.ok(attention.includes(id("failed-unacked")), "an undelivered failure must still be reported");
			// A paused run is resumable, so an ack does not make it finished.
			assert.ok(attention.includes(id("paused-acked")), "paused work stays actionable after delivery");
			// ...unless nothing is left to resume: an ended pause has no verb that clears it,
			// so a delivered one must stop waking the parent.
			assert.ok(!attention.includes(id("paused-ended-acked")), "an acknowledged pause with no work left must not keep waking the parent");
			assert.ok(attention.includes(id("paused-ended-unacked")), "an undelivered ended pause is still reported once");
			// Ack suppresses terminal states only; live attention is still live.
			assert.ok(attention.includes(id("running-attention-acked")), "a running run needing attention is unaffected by an ack");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
