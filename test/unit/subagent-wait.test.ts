import assert from "node:assert/strict";
import * as fs from "node:fs";
import nodeFs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { listAsyncRuns } from "../../src/runs/background/async-status.ts";
import { hasSessionRunIndex } from "../../src/runs/background/session-run-index.ts";
import { WAIT_TOOL_ENABLED_ENV, describeWaitSubmitSource, resolveWaitToolConfig, waitForSubagents, type SubagentWaitDeps } from "../../src/runs/background/subagent-wait.ts";
import { SUBAGENT_STEP_RESULT_EVENT, type SubagentState } from "../../src/shared/types.ts";
import { interactiveCheckpointMs, registerWaitTool } from "../../src/runs/background/wait-tool.ts";

function writeStatus(asyncRoot: string, runId: string, state: string, extra: object = {}): void {
	const dir = path.join(asyncRoot, runId);
	fs.mkdirSync(dir, { recursive: true });
	// Use a recent timestamp so the stale-run reconciler doesn't mark a live
	// "running" fixture as failed for having a stale heartbeat.
	const nowMs = Date.now();
	fs.writeFileSync(
		path.join(dir, "status.json"),
		JSON.stringify({
			runId,
			mode: "single",
			state,
			startedAt: nowMs,
			lastUpdate: nowMs,
			steps: [{ agent: "worker", status: state }],
			...extra,
		}),
		"utf-8",
	);
}

function makeState(sessionId: string | null): SubagentState {
	return {
		baseCwd: "",
		userInputEpoch: 0,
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

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((c) => c.text ?? "").join("");
}

function writeStepResult(
	asyncRoot: string,
	runId: string,
	stepIndex: number,
	output: string,
	options: { state?: "complete" | "failed" | "paused" | "stopped"; agent?: string } = {},
): void {
	const dir = path.join(asyncRoot, runId, "step-results");
	fs.mkdirSync(dir, { recursive: true });
	const state = options.state ?? "complete";
	fs.writeFileSync(
		path.join(dir, `step-${stepIndex}.json`),
		JSON.stringify({
			stepResultArtifactVersion: 1,
			runId,
			stepIndex,
			agent: options.agent ?? "scout",
			state,
			startedAt: Date.now() - 1000,
			endedAt: Date.now(),
			durationMs: 1000,
			result: { agent: options.agent ?? "scout", output, success: state === "complete" },
		}),
		"utf-8",
	);
}

function stepResultsOf(result: { details?: { stepResults?: Array<{ stepIndex: number; output: string }> } }): Array<{ stepIndex: number; output: string }> {
	return result.details?.stepResults ?? [];
}

function baseDeps(root: string, state: SubagentState, overrides: Partial<SubagentWaitDeps> = {}): SubagentWaitDeps {
	return {
		state,
		asyncDirRoot: path.join(root, "runs"),
		resultsDir: path.join(root, "results"),
		// Never probe real PIDs in tests — treat every recorded pid as alive so
		// reconciliation doesn't flip a "running" fixture to failed.
		kill: () => true,
		pollIntervalMs: 250,
		...overrides,
	};
}

describe("subagent_wait tool", () => {
	it("resolves waitTool config and environment overrides strictly", () => {
		assert.deepEqual(resolveWaitToolConfig(undefined, {}), { enabled: true, yieldOnUserInput: true });
		assert.deepEqual(resolveWaitToolConfig(false, {}), { enabled: false, yieldOnUserInput: true });
		assert.deepEqual(resolveWaitToolConfig({ enabled: false }, {}), { enabled: false, yieldOnUserInput: true });
		assert.deepEqual(resolveWaitToolConfig({ yieldOnUserInput: false }, {}), { enabled: true, yieldOnUserInput: false });
		assert.throws(() => resolveWaitToolConfig({ yieldOnUserInput: "false" } as never, {}), /yieldOnUserInput/);
		assert.deepEqual(resolveWaitToolConfig({ enabled: false }, { [WAIT_TOOL_ENABLED_ENV]: "true" }), { enabled: true, yieldOnUserInput: true });
		assert.deepEqual(resolveWaitToolConfig(true, { [WAIT_TOOL_ENABLED_ENV]: "off" }), { enabled: false, yieldOnUserInput: true });
		assert.throws(() => resolveWaitToolConfig("false" as never, {}), /config\.waitTool/);
		assert.throws(() => resolveWaitToolConfig({ enabled: "false" } as never, {}), /config\.waitTool\.enabled/);
		assert.throws(() => resolveWaitToolConfig(undefined, { [WAIT_TOOL_ENABLED_ENV]: "maybe" }), /PI_SUBAGENT_WAIT_TOOL_ENABLED/);
	});

	it("names what ended the wait, and an injected input still ends it", () => {
		// Queued work is queued work: an extension-injected message must not be
		// left sitting until the checkpoint expires. Only the wording differs.
		assert.equal(describeWaitSubmitSource("interactive"), "the user submitted input");
		assert.equal(describeWaitSubmitSource("rpc"), "the user submitted input");
		assert.equal(describeWaitSubmitSource(undefined), "the user submitted input");
		assert.equal(describeWaitSubmitSource("extension"), "an extension injected input");
	});

	it("keeps the supervisor checkpoint only where a later turn can receive it", () => {
		// ExtensionContext.hasUI is true for tui and rpc, false for the single-shot
		// json/print modes that have no later turn to land in.
		assert.equal(interactiveCheckpointMs(240_000, { hasUI: true }), 240_000);
		assert.equal(interactiveCheckpointMs(0, { hasUI: true }), 0);
		assert.equal(interactiveCheckpointMs(240_000, { hasUI: false }), undefined);
		assert.equal(interactiveCheckpointMs(240_000, undefined), undefined);
		assert.equal(interactiveCheckpointMs(undefined, { hasUI: true }), undefined);
	});

	it("yields within one poll after user submission without cancelling active children", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-user-input-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			let sleeps = 0;
			const result = await waitForSubagents({}, undefined, baseDeps(root, state, {
				yieldOnUserInput: true,
				sleep: async () => { sleeps++; state.userInputEpoch++; },
			}));
			assert.equal(result.details?.supervisorCheckpoint?.reason, "user_submitted");
			assert.equal(sleeps, 1, "the wait should return on the first poll after submission");
			assert.match(textOf(result), /ended because the user submitted input/i);
			assert.match(textOf(result), /work continues in the background/i);
			assert.match(textOf(result), /1 run\(s\) are still active/i);
			assert.match(textOf(result), /subagent_wait.*run-a/);
			assert.match(textOf(result), /subagent.*status.*run-a/);
			assert.equal(JSON.parse(fs.readFileSync(path.join(asyncRoot, "run-a", "status.json"), "utf8")).state, "running");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not yield on user input in headless mode and waits for terminal state", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-headless-input-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			let sleeps = 0;
			const result = await waitForSubagents({}, undefined, baseDeps(root, state, {
				yieldOnUserInput: false,
				sleep: async () => {
					sleeps++;
					state.userInputEpoch++;
					if (sleeps === 2) writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
				},
			}));
			assert.ok(sleeps >= 2);
			assert.equal(result.details?.supervisorCheckpoint, undefined);
			assert.match(textOf(result), /done|complete/i);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns immediately without polling when waitTool is disabled", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-disabled-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			let slept = false;
			const result = await waitForSubagents({}, undefined, baseDeps(root, state, {
				enabled: false,
				sleep: async () => {
					slept = true;
					throw new Error("disabled subagent_wait should not sleep");
				},
			}));

			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /disabled/i);
			assert.match(textOf(result), /without blocking/i);
			assert.equal(slept, false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns immediately when there is nothing to wait for", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-empty-"));
		try {
			const state = makeState("sess-1");
			const result = await waitForSubagents({}, undefined, baseDeps(root, state));
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /nothing to wait for/i);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("with all:true, resolves once every active run reaches a terminal state", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-resolve-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			writeStatus(asyncRoot, "run-b", "queued", { sessionId: "sess-1", pid: 999998 });

			// Flip one run terminal on the first poll, the other on the second — so
			// all:true must keep waiting past the first completion.
			let polls = 0;
			const sleep = async () => {
				polls += 1;
				if (polls === 1) writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
				if (polls === 2) writeStatus(asyncRoot, "run-b", "failed", { sessionId: "sess-1" });
			};

			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.match(text, /done/i);
			assert.match(text, /1 complete/);
			assert.match(text, /1 failed/);
			assert.ok(polls >= 2, "all:true should wait for both completions");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("surfaces failed terminal runs as errors only for internal auto-drain", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-drain-failure-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-failed", "running", { sessionId: "sess-1", pid: 999999 });
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				failOnFailedRuns: true,
				sleep: async () => writeStatus(asyncRoot, "run-failed", "failed", { sessionId: "sess-1" }),
			}));
			assert.equal(result.isError, true);
			assert.match(textOf(result), /1 failed/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("wakes when a run needs attention, not only on completion", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-attn-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			// Two runs, all:true so it would normally block until both finish.
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			writeStatus(asyncRoot, "run-b", "running", { sessionId: "sess-1", pid: 999998 });

			// Neither completes; run-a flags needs_attention (blocked for a decision).
			let polls = 0;
			const sleep = async () => {
				polls += 1;
				if (polls === 1) {
					writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999, activityState: "needs_attention" });
				}
			};

			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.match(text, /need attention/i, "should report the attention run");
			assert.match(text, /steer a top-level live async child, resume a paused\/completed\/failed child, or interrupt explicitly/);
			assert.match(text, /run-a/, "should name the attention run");
			assert.ok(polls <= 2, `should break on attention promptly, polled ${polls}`);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports runs that already need attention before waiting starts", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-initial-attn-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-blocked", "running", { sessionId: "sess-1", pid: 999999, activityState: "needs_attention" });

			let polls = 0;
			const result = await waitForSubagents({}, undefined, baseDeps(root, state, {
				sleep: async () => { polls += 1; },
			}));

			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.doesNotMatch(text, /nothing to wait for/i);
			assert.match(text, /need attention/i);
			assert.match(text, /run-blocked/);
			assert.equal(polls, 0, "initial attention should return without polling");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("by default returns as soon as the FIRST run finishes, leaving the rest in flight", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-first-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			writeStatus(asyncRoot, "run-b", "running", { sessionId: "sess-1", pid: 999998 });
			writeStatus(asyncRoot, "run-c", "running", { sessionId: "sess-1", pid: 999997 });

			// Only run-a finishes; b and c stay running forever.
			let polls = 0;
			const sleep = async () => {
				polls += 1;
				if (polls === 1) writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
			};

			const result = await waitForSubagents({}, undefined, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.match(text, /1 of 3 run\(s\) finished/);
			assert.match(text, /1 complete/);
			assert.match(text, /2 run\(s\) still in flight/);
			// Must not have blocked on b and c: a bounded number of polls.
			assert.ok(polls <= 2, `first-completion should return promptly, polled ${polls}`);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("only waits for runs belonging to the current session", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-session-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			// A run from another session must be ignored.
			writeStatus(asyncRoot, "run-other", "running", { sessionId: "sess-2", pid: 999999 });
			const result = await waitForSubagents({}, undefined, baseDeps(root, state));
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /nothing to wait for/i);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("summarizes only runs that were active when waiting began", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-summary-scope-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "old-complete", "complete", { sessionId: "sess-1" });
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });

			const sleep = async () => {
				writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
			};

			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.match(text, /1 complete/);
			assert.doesNotMatch(text, /2 complete/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("waits for a remembered detached foreground run by id and ignores other sessions", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-foreground-"));
		try {
			const state = makeState("sess-1");
			state.foregroundRuns = new Map([
				["foreground-alpha", {
					runId: "foreground-alpha",
					mode: "single",
					cwd: root,
					sessionId: "sess-1",
					updatedAt: 1,
					children: [{ agent: "reviewer", index: 0, status: "detached", updatedAt: 1 }],
				}],
				["foreground-other", {
					runId: "foreground-other",
					mode: "single",
					cwd: root,
					sessionId: "sess-2",
					updatedAt: 1,
					children: [{ agent: "worker", index: 0, status: "detached", updatedAt: 1 }],
				}],
			]);
			let polls = 0;
			const result = await waitForSubagents({ id: "foreground-al" }, undefined, baseDeps(root, state, {
				sleep: async () => {
					polls += 1;
					state.foregroundRuns!.get("foreground-alpha")!.children[0] = {
						agent: "reviewer",
						index: 0,
						status: "completed",
						finalOutput: "Recovered review",
						updatedAt: 2,
					};
				},
			}));

			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /remembered detached foreground run "foreground-alpha"/i);
			assert.match(textOf(result), /1 completed/);
			assert.equal(polls, 1);

			const otherSession = await waitForSubagents({ id: "foreground-other" }, undefined, baseDeps(root, state));
			assert.match(textOf(otherSession), /No active run matched/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("uses sync-wake guidance when a detached foreground run times out", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-sync-wake-"));
		try {
			const state = makeState("sess-1");
			state.foregroundRuns = new Map([["foreground-sync-wake", {
				runId: "foreground-sync-wake",
				mode: "single",
				cwd: root,
				sessionId: "sess-1",
				updatedAt: 1,
				children: [{ agent: "reviewer", index: 0, status: "detached", detachedReason: "sync runtime wake", updatedAt: 1 }],
			}]]);
			let clock = 0;
			const result = await waitForSubagents({ id: "foreground-sync-wake", timeoutMs: 1 }, undefined, baseDeps(root, state, {
				now: () => clock,
				sleep: async (ms) => {
					clock += ms;
				},
			}));

			assert.equal(result.isError, true);
			const text = textOf(result);
			assert.match(text, /sync wake/);
			assert.doesNotMatch(text, /Reply to any pending supervisor request/);
			assert.match(text, /Do not resume or launch a replacement/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("checkpoints while waiting for a remembered detached foreground run", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-foreground-checkpoint-"));
		try {
			const state = makeState("sess-1");
			state.foregroundRuns = new Map([["foreground-stuck", {
				runId: "foreground-stuck",
				mode: "single",
				cwd: root,
				sessionId: "sess-1",
				updatedAt: 1,
				children: [{ agent: "reviewer", index: 0, status: "detached", updatedAt: 1 }],
			}]]);
			let clock = 0;
			const result = await waitForSubagents({ id: "foreground-stuck", timeoutMs: 5_000 }, undefined, baseDeps(root, state, {
				now: () => clock,
				checkpointMs: 500,
				sleep: async (ms) => { clock += ms; },
			}));
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /supervisor checkpoint/i);
			assert.match(textOf(result), /foreground-stuck.*NOT complete/i);
			assert.match(textOf(result), /Active children:\s+reviewer #1 \(detached/);
			assert.equal(result.details?.supervisorCheckpoint?.reason, "supervisor_checkpoint");
			assert.deepEqual(result.details?.supervisorCheckpoint?.activeChildSummary.children, [
				{ agent: "reviewer", index: 0, status: "detached" },
			]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not claim completion when a detached foreground run disappears or the active session changes", async () => {
		for (const scenario of ["missing", "session-change"] as const) {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-wait-foreground-${scenario}-`));
			try {
				const state = makeState("sess-1");
				state.foregroundRuns = new Map([["foreground-still-live", {
					runId: "foreground-still-live",
					mode: "single",
					cwd: root,
					sessionId: "sess-1",
					updatedAt: 1,
					children: [{ agent: "reviewer", index: 0, status: "detached", updatedAt: 1 }],
				}]]);
				const result = await waitForSubagents({ id: "foreground-still", timeoutMs: 5000 }, undefined, baseDeps(root, state, {
					sleep: async () => {
						if (scenario === "missing") state.foregroundRuns!.delete("foreground-still-live");
						else state.currentSessionId = "sess-2";
					},
				}));

				assert.equal(result.isError, true);
				assert.doesNotMatch(textOf(result), /; done\./);
				assert.match(textOf(result), scenario === "missing" ? /disappeared before a terminal child result/ : /active session changed/);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		}
	});

	it("rejects ambiguous prefixes across async and remembered foreground runs", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-cross-kind-"));
		try {
			const state = makeState("sess-1");
			writeStatus(path.join(root, "runs"), "shared-async", "running", { sessionId: "sess-1", pid: 999999 });
			state.foregroundRuns = new Map([["shared-foreground", {
				runId: "shared-foreground",
				mode: "single",
				cwd: root,
				sessionId: "sess-1",
				updatedAt: 1,
				children: [{ agent: "reviewer", index: 0, status: "detached", updatedAt: 1 }],
			}]]);

			const result = await waitForSubagents({ id: "shared" }, undefined, baseDeps(root, state));
			assert.equal(result.isError, true);
			assert.match(textOf(result), /Ambiguous subagent run id prefix "shared"/);
			assert.match(textOf(result), /shared-async/);
			assert.match(textOf(result), /shared-foreground/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("can target a single run by id prefix", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-id-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-alpha", "running", { sessionId: "sess-1", pid: 999999 });
			writeStatus(asyncRoot, "run-beta", "running", { sessionId: "sess-1", pid: 999998 });

			let polls = 0;
			const sleep = async () => {
				polls += 1;
				// Only alpha finishes; beta stays running but we're not waiting on it.
				if (polls === 1) writeStatus(asyncRoot, "run-alpha", "complete", { sessionId: "sess-1" });
			};

			const result = await waitForSubagents(
				// all-terminal keeps the run-level summary this test asserts on; the
				// default (first-result) reports child results instead of naming the run.
				{ id: "run-al", until: "all-terminal" },
				undefined,
				baseDeps(root, state, { sleep }),
			);
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /run "run-al".*done/is);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects ambiguous id prefixes but lets exact ids win", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-ambiguous-id-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run", "running", { sessionId: "sess-1", pid: 999999 });
			writeStatus(asyncRoot, "run-alpha", "running", { sessionId: "sess-1", pid: 999998 });

			const ambiguous = await waitForSubagents({ id: "ru" }, undefined, baseDeps(root, state));
			assert.equal(ambiguous.isError, true);
			assert.match(textOf(ambiguous), /Ambiguous subagent run id prefix "ru"/);
			assert.match(textOf(ambiguous), /run-alpha/);

			let polls = 0;
			const exact = await waitForSubagents({ id: "run", until: "all-terminal" }, undefined, baseDeps(root, state, {
				sleep: async () => {
					polls += 1;
					writeStatus(asyncRoot, "run", "complete", { sessionId: "sess-1" });
				},
			}));

			assert.equal(exact.isError, undefined);
			assert.match(textOf(exact), /run "run".*done/is);
			assert.equal(polls, 1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("times out while runs are still active and reports them", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-timeout-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-stuck", "running", { sessionId: "sess-1", pid: 999999 });

			// Virtual clock that jumps past the timeout on the first sleep.
			let clock = 0;
			const now = () => clock;
			const sleep = async (ms: number) => {
				clock += ms + 10_000;
			};

			const result = await waitForSubagents({ timeoutMs: 5_000 }, undefined, baseDeps(root, state, { now, sleep }));
			assert.equal(result.isError, true);
			const text = textOf(result);
			assert.match(text, /timed out/i);
			assert.match(text, /run-stuck \(running\)/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns a non-error supervisor checkpoint with and consumes published results", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-checkpoint-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			const outputFile = path.join(asyncRoot, "run-stuck", "output.log");
			writeStatus(asyncRoot, "run-stuck", "running", {
				sessionId: "sess-1", pid: 999999, outputFile: "output.log", turnCount: 2, toolCount: 3,
				totalTokens: { input: 10, output: 5, total: 15 },
			});
			fs.writeFileSync(outputFile, "", "utf-8");
			writeStepResult(asyncRoot, "run-stuck", 0, "finished child output");
			let clock = 0;
			let sleepCalls = 0;
			const deps = baseDeps(root, state, {
				now: () => clock,
				checkpointMs: 500,
				sleep: async (ms) => {
					clock += ms;
					sleepCalls += 1;
					fs.appendFileSync(outputFile, "ERROR: child tool failed\nINFO: retrying\n", "utf-8");
				},
			});

			const result = await waitForSubagents({ runId: "run-stuck", until: "all-terminal", timeoutMs: 5_000 }, undefined, deps);
			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.match(text, /supervisor checkpoint/i);
			assert.match(text, /NOT a completion/i);
			assert.match(text, /run-stuck \(running\)/);
			assert.match(text, /subagent\(\{ action: "status"/);
			assert.match(text, /barrier: "consume-result"/);
			assert.match(text, /Progress:/);
			// Each sleep appends one error line and one unclassified info line; the 500ms checkpoint
			// follows however many 250ms poll intervals elapsed.
			assert.match(text, new RegExp(`D 500ms: \\+0 turns, \\+0 tok, \\+${sleepCalls * 2} log \\(${sleepCalls} err, 0 warn\\)`));
			assert.match(text, /! err: ERROR: child tool failed/);
			assert.equal(result.details?.supervisorCheckpoint?.reason, "supervisor_checkpoint");
			assert.equal(result.details?.supervisorCheckpoint?.elapsedMs, 500);
			assert.deepEqual(result.details?.supervisorCheckpoint?.activeChildSummary.children, [
				{ agent: "worker", index: 0, status: "running" },
			]);
			assert.deepEqual(stepResultsOf(result).map((view) => view.output), ["finished child output"]);

			clock = 0;
			const second = await waitForSubagents({ runId: "run-stuck", until: "all-terminal", timeoutMs: 5_000 }, undefined, deps);
			assert.match(textOf(second), /supervisor checkpoint/i);
			assert.deepEqual(stepResultsOf(second), [], "a consumed result must not be reported again");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("defers over-budget run deltas and reports them on the next wait invocation", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-deferred-deltas-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			const outputFiles: string[] = [];
			for (let index = 1; index <= 24; index += 1) {
				const runId = `run-${String(index).padStart(2, "0")}`;
				writeStatus(asyncRoot, runId, "running", {
					sessionId: "sess-1", pid: 999_999 - index, outputFile: "output.log", turnCount: 1, toolCount: 1,
				});
				const outputFile = path.join(asyncRoot, runId, "output.log");
				fs.writeFileSync(outputFile, "", "utf-8");
				outputFiles.push(outputFile);
			}
			let clock = 0;
			let appendOutput = true;
			const deps = baseDeps(root, state, {
				now: () => clock,
				checkpointMs: 500,
				sleep: async (ms) => {
					clock += ms;
					if (appendOutput) for (const outputFile of outputFiles) fs.appendFileSync(outputFile, "INFO: tick\n", "utf-8");
				},
			});

			const allRunIds = outputFiles.map((_, index) => `run-${String(index + 1).padStart(2, "0")}`);
			const first = textOf(await waitForSubagents({ until: "all-terminal", timeoutMs: 5_000 }, undefined, deps));
			assert.match(first, /more active run\(s\) not summarized this checkpoint/);
			const firstProgress = first.split("Progress:\n")[1]?.split(" Continue waiting")[0] ?? "";
			const firstSummarized = new Set([...firstProgress.matchAll(/(run-\d{2}) \(/g)].map((match) => match[1]));
			const deferredRunId = allRunIds.find((id) => !firstSummarized.has(id));
			assert.ok(deferredRunId, "at least one run should be deferred by the progress-block cap");

			const second = textOf(await waitForSubagents({ until: "all-terminal", timeoutMs: 5_000 }, undefined, deps));
			assert.match(second, new RegExp(`${deferredRunId} \\([^\\n]*\\+4 log`));

			appendOutput = false;
			const third = textOf(await waitForSubagents({ until: "all-terminal", timeoutMs: 5_000 }, undefined, deps));
			const thirdRun = third.match(/Progress:\n(run-\d{2}) \(/)?.[1];
			assert.ok(thirdRun, "third invocation should summarize a run");
			assert.match(third, new RegExp(`${thirdRun} \\([^\\n]*\\+2 log`));

			const fourth = textOf(await waitForSubagents({ until: "all-terminal", timeoutMs: 5_000 }, undefined, deps));
			const fourthRun = fourth.match(/Progress:\n(run-\d{2}) \(/)?.[1];
			assert.ok(fourthRun, "fourth invocation should summarize a run");
			assert.match(fourth, new RegExp(`${fourthRun} \\([^\\n]*\\+0 log`));
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps the deferred-run trailer within the message cap for high fanout", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-high-fanout-deltas-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			const runCount = 32;
			for (let index = 1; index <= runCount; index += 1) {
				const runId = `run-${String(index).padStart(2, "0")}`;
				writeStatus(asyncRoot, runId, "running", {
					sessionId: "sess-1", pid: 999_999 - index, outputFile: "output.log", turnCount: 1, toolCount: 1,
				});
				fs.writeFileSync(path.join(asyncRoot, runId, "output.log"), "", "utf-8");
			}
			let clock = 0;
			const deps = baseDeps(root, state, {
				now: () => clock,
				checkpointMs: 500,
				sleep: async (ms) => { clock += ms; },
			});

			const message = textOf(await waitForSubagents({ until: "all-terminal", timeoutMs: 5_000 }, undefined, deps));
			assert.ok(message.length <= 2000, `wait message must fit the 2000-character cap; got ${message.length}`);
			const progress = message.split("Progress:\n")[1]?.split(/ Check with subagent| Continue waiting/)[0] ?? "";
			const trailer = progress.match(/… (\d+) more active run\(s\) not summarized this checkpoint/);
			assert.ok(trailer, "deferral trailer must survive the overall wait-message cap");
			const summarized = new Set([...progress.matchAll(/(run-\d{2}) \(/g)].map((match) => match[1]));
			assert.equal(summarized.size + Number(trailer[1]), runCount, "summarized and deferred runs must account for the full active set");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("names a run for the follow-up actions only when the wait can target one", async () => {
		const scenarios = [
			{ name: "one active run", runs: ["run-a"], expectedRunId: "run-a" },
			{ name: "two active runs", runs: ["run-a", "run-b"], expectedRunId: undefined },
		] as const;
		for (const scenario of scenarios) {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-checkpoint-target-"));
			try {
				const asyncRoot = path.join(root, "runs");
				const state = makeState("sess-1");
				for (const [index, runId] of scenario.runs.entries()) {
					writeStatus(asyncRoot, runId, "running", {
						sessionId: "sess-1",
						pid: 999_999 - index,
						steps: [{ agent: "worker", index: 0, status: "running" }],
					});
				}
				let clock = 0;
				const result = await waitForSubagents({ until: "all-terminal", timeoutMs: 5_000 }, undefined, baseDeps(root, state, {
					now: () => clock,
					checkpointMs: 500,
					sleep: async (ms) => { clock += ms; },
				}));

				const checkpoint = result.details?.supervisorCheckpoint;
				assert.equal(checkpoint?.reason, "supervisor_checkpoint", scenario.name);
				assert.equal(checkpoint?.runId, scenario.expectedRunId, scenario.name);
				const text = textOf(result);
				assert.match(text, /NOT a completion/, scenario.name);
				assert.match(text, /barrier: "consume-result"/, scenario.name);
				// An untargeted wait must not point status/steer at one of several runs.
				assert.deepEqual(checkpoint?.suggestedActions.status, scenario.expectedRunId === undefined ? undefined : { tool: "subagent", action: "status", runId: scenario.expectedRunId });
				assert.equal(checkpoint?.suggestedActions.steer?.runId, scenario.expectedRunId);
				assert.equal(checkpoint?.suggestedActions.wait.runId, scenario.expectedRunId);
				if (scenario.expectedRunId === undefined) {
					assert.doesNotMatch(text, /action: "status", runId/, scenario.name);
					// Run names in the checkpoint text are not ordered; match either order.
				assert.match(text, /Still active: run-a \(running\), run-b \(running\)|Still active: run-b \(running\), run-a \(running\)/, scenario.name);
				} else {
					assert.match(text, /action: "status", runId: "run-a"/, scenario.name);
				}
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		}
	});

	it("checkpoints provider-only work without inventing a run id", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-checkpoint-provider-"));
		try {
			const state = makeState("sess-1");
			let clock = 0;
			const result = await waitForSubagents({ until: "all-terminal", timeoutMs: 5_000 }, undefined, baseDeps(root, state, {
				now: () => clock,
				checkpointMs: 500,
				sleep: async (ms) => { clock += ms; },
				backgroundWork: {
					snapshot: () => ({ providers: ["jobs"], items: [{ id: "job-7", sessionId: "sess-1", provider: "jobs" }] }),
					wakeChannels: () => ["jobs"],
				},
			}));

			const checkpoint = result.details?.supervisorCheckpoint;
			assert.equal(checkpoint?.reason, "supervisor_checkpoint");
			assert.equal(checkpoint?.runId, undefined, "provider work has no async run id to name");
			assert.equal(checkpoint?.suggestedActions.status, undefined);
			assert.equal(checkpoint?.suggestedActions.steer, undefined);
			assert.deepEqual(checkpoint?.suggestedActions.wait, { tool: "subagent_wait", barrier: "consume-result" });
			assert.deepEqual(checkpoint?.activeChildSummary.children, [{ agent: "jobs", index: 0, status: "running" }]);
			const text = textOf(result);
			assert.match(text, /Still active: jobs\/job-7/);
			assert.doesNotMatch(text, /action: "status"/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not report a launch mode as a child agent when a run has no working step", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-checkpoint-nostep-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			// A parallel run that is still active but has not reported a running step yet.
			writeStatus(asyncRoot, "run-between-steps", "running", { sessionId: "sess-1", pid: 999_999, mode: "parallel", steps: [] });
			let clock = 0;
			const result = await waitForSubagents({ runId: "run-between-steps", until: "all-terminal", timeoutMs: 5_000 }, undefined, baseDeps(root, state, {
				now: () => clock,
				checkpointMs: 500,
				sleep: async (ms) => { clock += ms; },
			}));

			assert.deepEqual(result.details?.supervisorCheckpoint?.activeChildSummary.children, [{ index: 0, status: "running" }]);
			assert.doesNotMatch(textOf(result), /parallel/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns a run that needs attention instead of a checkpoint", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-checkpoint-attention-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-blocked", "running", { sessionId: "sess-1", pid: 999_999, activityState: "needs_attention" });
			let clock = 0;
			const result = await waitForSubagents({ runId: "run-blocked", until: "all-terminal", timeoutMs: 5_000 }, undefined, baseDeps(root, state, {
				now: () => clock,
				checkpointMs: 100,
				sleep: async (ms) => { clock += ms; },
			}));

			assert.match(textOf(result), /need attention/i);
			assert.equal(result.details?.supervisorCheckpoint, undefined);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns an abort instead of a checkpoint", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-checkpoint-abort-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-abort", "running", { sessionId: "sess-1", pid: 999_999 });
			const controller = new AbortController();
			let clock = 0;
			const result = await waitForSubagents({ runId: "run-abort", until: "all-terminal", timeoutMs: 5_000 }, controller.signal, baseDeps(root, state, {
				now: () => clock,
				checkpointMs: 100,
				sleep: async (ms) => { clock += ms; controller.abort(); },
			}));

			assert.equal(result.isError, true);
			assert.match(textOf(result), /aborted/i);
			assert.equal(result.details?.supervisorCheckpoint, undefined);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("advertises the checkpoint budget in the tool description only when one is configured", () => {
		const tools: Array<{ description: string; execute: (...args: unknown[]) => unknown }> = [];
		const pi = {
			registerTool: (tool: unknown) => { tools.push(tool as typeof tools[number]); },
			events: {},
		} as unknown as Parameters<typeof registerWaitTool>[0];

		registerWaitTool(pi, makeState("sess-1"), true, 240_000);
		assert.match(tools[0]!.description, /In an interactive session a blocking wait returns a non-error supervisor checkpoint/);
		assert.match(tools[0]!.description, /single-shot runs have no later turn to land in/);
		assert.match(tools[0]!.description, /same budget and the same 0-means-off switch/);

		registerWaitTool(pi, makeState("sess-1"), true);
		assert.doesNotMatch(tools[1]!.description, /supervisor checkpoint/);
	});

	it("does not checkpoint when the caller omitted the interactive checkpoint budget", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-no-checkpoint-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-stuck", "running", { sessionId: "sess-1", pid: 999999 });
			let clock = 0;
			const result = await waitForSubagents({ runId: "run-stuck", until: "all-terminal", timeoutMs: 500 }, undefined, baseDeps(root, state, {
				now: () => clock,
				sleep: async (ms) => { clock += ms; },
			}));
			assert.equal(result.isError, true);
			assert.match(textOf(result), /timed out/i);
			assert.doesNotMatch(textOf(result), /supervisor checkpoint/i);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("lets a shorter explicit timeout win over the supervisor checkpoint", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-short-timeout-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-stuck", "running", { sessionId: "sess-1", pid: 999999 });
			let clock = 0;
			const result = await waitForSubagents({ runId: "run-stuck", until: "all-terminal", timeoutMs: 500 }, undefined, baseDeps(root, state, {
				now: () => clock,
				checkpointMs: 1_000,
				sleep: async (ms) => { clock += ms; },
			}));
			assert.equal(result.isError, true);
			assert.match(textOf(result), /timed out/i);
			assert.doesNotMatch(textOf(result), /supervisor checkpoint/i);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns a completed batch normally when it finishes before the checkpoint", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-before-checkpoint-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-finished", "running", { sessionId: "sess-1", pid: 999999 });
			let clock = 0;
			const result = await waitForSubagents({ runId: "run-finished", until: "all-terminal", timeoutMs: 5_000 }, undefined, baseDeps(root, state, {
				now: () => clock,
				checkpointMs: 1_000,
				sleep: async (ms) => {
					clock += ms;
					writeStatus(asyncRoot, "run-finished", "complete", { sessionId: "sess-1" });
				},
			}));
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /; done\./i);
			assert.doesNotMatch(textOf(result), /supervisor checkpoint/i);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("resolves early when the turn is aborted", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-abort-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-x", "running", { sessionId: "sess-1", pid: 999999 });

			const controller = new AbortController();
			const sleep = async () => {
				controller.abort();
			};

			const result = await waitForSubagents({}, controller.signal, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, true);
			assert.match(textOf(result), /aborted/i);
			assert.match(textOf(result), /run-x \(running\)/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("wakes immediately on an event bus emission instead of waiting the poll interval", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-event-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });

			// Fake bus. Emitting on a wake channel should end wait's sleep early.
			const handlers = new Map<string, Array<(d: unknown) => void>>();
			const events = {
				on(channel: string, handler: (d: unknown) => void) {
					const list = handlers.get(channel) ?? [];
					list.push(handler);
					handlers.set(channel, list);
					return () => {
						const l = handlers.get(channel) ?? [];
						handlers.set(channel, l.filter((h) => h !== handler));
					};
				},
				emit(channel: string, data: unknown) {
					for (const h of handlers.get(channel) ?? []) h(data);
				},
			};

			// A real timer-based sleep with a LONG poll interval; if wait waited for
			// the poll it would take ~10s. The event should wake it in ~10ms.
			let sleepCalls = 0;
			const realSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
				sleepCalls += 1;
				const t = setTimeout(resolve, ms);
				signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
			});

			const startedAt = Date.now();
			const p = waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				events,
				pollIntervalMs: 10_000,
				sleep: realSleep,
			}));

			// After a short delay, flip the run terminal and emit a completion event.
			setTimeout(() => {
				writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
				events.emit("subagent:async-complete", { id: "run-a" });
			}, 15);

			const result = await p;
			const elapsed = Date.now() - startedAt;
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /done/i);
			assert.ok(elapsed < 5_000, `should wake via event, not the 10s poll; took ${elapsed}ms`);
			assert.ok(sleepCalls >= 1, "poll-interval sleep still armed as fallback");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("still resolves via poll when no event bus is provided (fallback)", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-nobus-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			let polls = 0;
			const sleep = async () => {
				polls += 1;
				if (polls === 1) writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
			};
			// No `events` in deps → pure poll path.
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /done/i);
			assert.ok(polls >= 1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	it("returns finished children's output instead of only a status line", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-results-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			writeStepResult(asyncRoot, "run-a", 0, "ALPHA");

			// The child result is already on disk; the run only finishes on the poll.
			const sleep = async () => writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
			const result = await waitForSubagents({ runId: "run-a" }, undefined, baseDeps(root, state, { sleep }));

			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.match(text, /step 0 \(scout\) \[complete\]/);
			assert.match(text, /ALPHA/);
			assert.deepEqual(stepResultsOf(result).map((view) => view.output), ["ALPHA"]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("defaults to first-result on a targeted multi-child run", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-default-first-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			// Only child 0 is done; child 1 never finishes during the call.
			writeStepResult(asyncRoot, "run-a", 0, "ALPHA");

			let polls = 0;
			const sleep = async () => {
				polls += 1;
			};
			const result = await waitForSubagents({ runId: "run-a" }, undefined, baseDeps(root, state, { sleep }));

			assert.equal(result.isError, undefined);
			assert.deepEqual(stepResultsOf(result).map((view) => view.output), ["ALPHA"]);
			// Returning at the first child means no blocking for the straggler: the
			// default must not behave like all-terminal.
			assert.ok(polls <= 1, `default wait should return at the first child, polled ${polls}`);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("all: true still waits for every child, which is what headless auto-drain relies on", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-all-invariant-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			// Both children are done but the run has not reached a terminal state yet.
			writeStepResult(asyncRoot, "run-a", 0, "ALPHA");
			writeStepResult(asyncRoot, "run-a", 1, "BETA");

			let polls = 0;
			const sleep = async () => {
				polls += 1;
				if (polls === 2) writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
			};
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, { sleep }));

			assert.equal(result.isError, undefined);
			assert.deepEqual(stepResultsOf(result).map((view) => view.output), ["ALPHA", "BETA"]);
			assert.ok(polls >= 2, `all:true must keep waiting for the run to finish, polled ${polls}`);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("barrier integration implies waiting for the whole batch", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-integration-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			writeStepResult(asyncRoot, "run-a", 0, "ALPHA");
			writeStepResult(asyncRoot, "run-a", 1, "BETA");

			let polls = 0;
			const sleep = async () => {
				polls += 1;
				if (polls === 2) writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
			};
			const result = await waitForSubagents(
				{ runId: "run-a", barrier: "integration" },
				undefined,
				baseDeps(root, state, { sleep }),
			);

			assert.equal(result.isError, undefined);
			assert.deepEqual(stepResultsOf(result).map((view) => view.output), ["ALPHA", "BETA"]);
			assert.ok(polls >= 2, `an integration barrier must wait for the batch, polled ${polls}`);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("ends the sleep when a child publication event fires", async () => {
		// The wake guarantee: a sleeping wait must be woken by the event, not by its
		// poll interval. One poll is allowed here (the event fires inside it) - what
		// must not happen is the loop spinning until the interval or the timeout.
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-event-wake-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });

			const handlers = new Map<string, Array<(payload: unknown) => void>>();
			const events = {
				on: (channel: string, handler: (payload: unknown) => void) => {
					const list = handlers.get(channel) ?? [];
					list.push(handler);
					handlers.set(channel, list);
					return () => {};
				},
			};
			const fire = (channel: string) => {
				for (const handler of handlers.get(channel) ?? []) handler({ runId: "run-a", stepIndex: 0 });
			};

			let sleeps = 0;
			const sleep = async () => {
				sleeps += 1;
				// The child publishes while the agent is asleep. Only the event can make
				// this iteration productive; a poll-only implementation would sleep again.
				writeStepResult(asyncRoot, "run-a", 0, "ALPHA");
				fire(SUBAGENT_STEP_RESULT_EVENT);
			};

			const result = await waitForSubagents(
				{ runId: "run-a", until: "next-event" },
				undefined,
				baseDeps(root, state, { sleep, events }),
			);

			assert.equal(result.isError, undefined);
			assert.deepEqual(stepResultsOf(result).map((view) => view.output), ["ALPHA"]);
			assert.equal(sleeps, 1, `the event must end the first sleep, slept ${sleeps}`);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("still reports a result when no event arrives, because the poll reconciles", async () => {
		// A missed event must not become a lost result: the interval remains the
		// reconciliation path for anything the bus did not deliver.
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-event-missed-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			const events = { on: () => () => {} };

			let sleeps = 0;
			const sleep = async () => {
				sleeps += 1;
				if (sleeps === 2) writeStepResult(asyncRoot, "run-a", 0, "ALPHA");
			};

			const result = await waitForSubagents(
				{ runId: "run-a", until: "next-event" },
				undefined,
				baseDeps(root, state, { sleep, events }),
			);

			assert.deepEqual(stepResultsOf(result).map((view) => view.output), ["ALPHA"]);
			assert.equal(sleeps, 2, `the poll must notice the publication, slept ${sleeps}`);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("sleeps until the next event and returns at the first child publication", async () => {
		// `until: "next-event"` is the explicit sleep: it must return the moment any
		// child publishes, without blocking for the straggler and without waiting out
		// the poll interval.
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-next-event-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			writeStepResult(asyncRoot, "run-a", 0, "ALPHA");

			let polls = 0;
			const sleep = async () => {
				polls += 1;
			};
			const result = await waitForSubagents(
				{ runId: "run-a", until: "next-event" },
				undefined,
				baseDeps(root, state, { sleep }),
			);

			assert.equal(result.isError, undefined);
			assert.deepEqual(stepResultsOf(result).map((view) => view.output), ["ALPHA"]);
			assert.ok(polls <= 1, `next-event must return at the first event, polled ${polls}`);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("consumes like first-result so a second sleep reports the next child", async () => {
		// Without consumption a sleeper would return immediately on the same result
		// forever. The second call must report the sibling instead of repeating ALPHA.
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-next-event-drain-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			// Only the first child has published when the sleep returns, so the caller
			// gets exactly that child and nothing of the straggler.
			writeStepResult(asyncRoot, "run-a", 0, "ALPHA");

			const first = await waitForSubagents({ runId: "run-a", until: "next-event" }, undefined, baseDeps(root, state));
			assert.deepEqual(stepResultsOf(first).map((view) => view.output), ["ALPHA"]);

			// The consumed child is not re-reported; the next sleep notices the sibling
			// that published in the meantime.
			writeStepResult(asyncRoot, "run-a", 1, "BETA");
			const second = await waitForSubagents({ runId: "run-a", until: "next-event" }, undefined, baseDeps(root, state));
			assert.deepEqual(stepResultsOf(second).map((view) => view.output), ["BETA"]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects next-event combined with all-terminal intent", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-next-event-contradiction-"));
		try {
			const state = makeState("sess-1");
			const result = await waitForSubagents(
				{ runId: "run-a", until: "next-event", all: true },
				undefined,
				baseDeps(root, state),
			);
			assert.equal(result.isError, true);
			assert.match(textOf(result), /contradicts until|specify different completion conditions/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects first-result combined with an integration barrier", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-contradiction-"));
		try {
			const state = makeState("sess-1");
			const result = await waitForSubagents(
				{ runId: "run-a", until: "first-result", barrier: "integration" },
				undefined,
				baseDeps(root, state),
			);
			assert.equal(result.isError, true);
			assert.match(textOf(result), /contradicts until|specify different completion conditions/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects any-change combined with an integration barrier instead of silently using any-change", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-integration-any-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			// Two active runs, so overriding the barrier really would return early.
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			writeStatus(asyncRoot, "run-b", "running", { sessionId: "sess-1", pid: 999998 });

			const result = await waitForSubagents(
				{ barrier: "integration", until: "any-change" },
				undefined,
				baseDeps(root, state),
			);
			assert.equal(result.isError, true, "an integration barrier must not be silently weakened");
			assert.match(textOf(result), /contradicts until|specify different completion conditions/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("mentions a sibling that needs attention even when an early result returns", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-early-attention-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-done", "running", { sessionId: "sess-1", pid: 999999 });
			// needsAttention() reads activityState, not state.
			writeStatus(asyncRoot, "run-blocked", "running", {
				sessionId: "sess-1",
				pid: 999998,
				activityState: "needs_attention",
			});
			writeStepResult(asyncRoot, "run-done", 0, "DONE");

			let polls = 0;
			const result = await waitForSubagents({}, undefined, baseDeps(root, state, {
				sleep: async () => {
					polls += 1;
				},
			}));

			const text = textOf(result);
			assert.deepEqual(stepResultsOf(result).map((view) => view.output), ["DONE"]);
			// The early path returns before the isDone() attention check, so it has to
			// carry the attention state itself or a blocked sibling goes unmentioned.
			assert.match(text, /need attention/);
			assert.match(text, /run-blocked/);
			assert.ok(polls <= 1, `the early result should return promptly, polled ${polls}`);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("defaults to first-result for an id prefix too", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-prefix-default-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-alpha", "running", { sessionId: "sess-1", pid: 999999 });
			writeStepResult(asyncRoot, "run-alpha", 0, "ALPHA");

			// No runId: a prefix must still resolve and take the first-result default,
			// which is the regression the retargeted prefix tests no longer cover.
			const resolved = await waitForSubagents({ id: "run-al" }, undefined, baseDeps(root, state, {
				sleep: async () => {},
			}));
			assert.equal(resolved.isError, undefined);
			assert.match(textOf(resolved), /child result\(s\) finished before the rest of the batch/);
			assert.deepEqual(stepResultsOf(resolved).map((view) => view.output), ["ALPHA"]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("explicit any-change still returns at the first tracked run, not the first child", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-any-change-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			// A finished child is available immediately, so this fixture can tell the
			// two modes apart: first-result has something to report, any-change does not.
			writeStepResult(asyncRoot, "run-a", 0, "ALPHA");

			let polls = 0;
			const sleep = async () => {
				polls += 1;
				if (polls === 1) writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
			};
			const result = await waitForSubagents({ until: "any-change" }, undefined, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, undefined);
			const text = textOf(result);
			// any-change returns at the run level: it must not use the first-result
			// header, and it must actually wait for the run to finish.
			assert.doesNotMatch(text, /child result\(s\) finished before the rest of the batch/);
			assert.match(text, /1 of 1 run\(s\) finished/);
			assert.ok(polls >= 1, `any-change must wait for the run, polled ${polls}`);
			// The terminal path still reports the child's output in either mode.
			assert.deepEqual(stepResultsOf(result).map((view) => view.output), ["ALPHA"]);

			// Same fixture shape on a second run: the first wait consumed run-a's child,
			// so first-result needs its own unconsumed artifact to fire on.
			writeStatus(asyncRoot, "run-b", "running", { sessionId: "sess-1", pid: 999998 });
			writeStepResult(asyncRoot, "run-b", 0, "GAMMA");
			let earlyPolls = 0;
			const early = await waitForSubagents({ runId: "run-b" }, undefined, baseDeps(root, state, {
				sleep: async () => {
					earlyPolls += 1;
				},
			}));
			assert.match(textOf(early), /child result\(s\) finished before the rest of the batch/);
			assert.deepEqual(stepResultsOf(early).map((view) => view.output), ["GAMMA"]);
			assert.ok(earlyPolls <= 1, `first-result should not block on the straggler, polled ${earlyPolls}`);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("a first-result wait on a run that never publishes artifacts still returns", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-no-artifacts-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
			// No step-results directory at all. A short timeout keeps a regression
			// failing fast instead of hanging the suite for 30 minutes.
			const result = await waitForSubagents({ runId: "run-a", timeoutMs: 1_000 }, undefined, baseDeps(root, state));
			assert.equal(result.isError, undefined);
			assert.deepEqual(stepResultsOf(result), []);
			assert.match(textOf(result), /complete/i);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("bounds the total output of a many-child batch and points at the omitted artifacts", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-budget-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			// 40 children x 64 KiB each: without a batch budget this inlines 2.5 MB.
			const children = 40;
			for (let index = 0; index < children; index++) {
				writeStepResult(asyncRoot, "run-a", index, `CHILD-${index}\n${"x".repeat(64 * 1024)}`);
			}

			const sleep = async () => writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
			// Explicitly all-terminal: the default (first-result) would report only the
			// first child, which is a different test.
			const result = await waitForSubagents({ runId: "run-a", until: "all-terminal" }, undefined, baseDeps(root, state, { sleep }));

			const text = textOf(result);
			const views = stepResultsOf(result);
			assert.equal(views.length, children, "every child is still reported");
			// Per-child truncation (8 KiB) plus block headers, under a 32 KiB shared budget.
			assert.ok(
				Buffer.byteLength(text, "utf-8") < 48 * 1024,
				`content should stay near the shared budget, got ${Buffer.byteLength(text, "utf-8")} bytes`,
			);
			// Later children are named with a path instead of inlined.
			assert.match(text, /output omitted: wait result budget reached; read .*step-\d+\.json/);
			// The early children keep their output, so the budget spent where it was useful.
			assert.match(text, /CHILD-0/);
			const omitted = text.match(/output omitted/g) ?? [];
			assert.ok(omitted.length > 0, "expected some children to be referenced by path only");
			assert.ok(omitted.length < children, "expected some children to still have output");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps the consumed-result set bounded across many waits", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-consumed-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			// 520 distinct runs, each a single finished child, so each wait consumes one key
			// (just past the 512-key cap).
			for (let index = 0; index < 520; index++) {
				const runId = `run-${index}`;
				writeStatus(asyncRoot, runId, "complete", { sessionId: "sess-1" });
				writeStepResult(asyncRoot, runId, 0, `OUT-${index}`);
			}

			// A 1 ms poll keeps the 600-call loop fast; these runs are terminal.
			const deps = () => baseDeps(root, state, { pollIntervalMs: 1 });
			const first = await waitForSubagents({ runId: "run-0", until: "first-result" }, undefined, deps());
			assert.deepEqual(stepResultsOf(first).map((view) => view.output), ["OUT-0"]);

			for (let index = 1; index < 520; index++) {
				await waitForSubagents({ runId: `run-${index}`, until: "first-result" }, undefined, deps());
			}

			const consumed = (state as SubagentState & { consumedStepResults?: Set<string> }).consumedStepResults;
			assert.ok(consumed, "expected the consumption set to exist");
			assert.ok(
				consumed.size <= 512,
				`consumption state should stay bounded, got ${consumed.size} keys`,
			);
			// The most recent child is still remembered, so no immediate duplicate.
			assert.ok(consumed.has("run-519:0"));
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("until:first-result returns before the rest of the batch finishes", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-first-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			// The batch stays running for the whole call: only child 0 is done.
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			writeStepResult(asyncRoot, "run-a", 0, "ALPHA");

			let slept = false;
			const result = await waitForSubagents({ runId: "run-a", until: "first-result" }, undefined, baseDeps(root, state, {
				sleep: async () => {
					slept = true;
					throw new Error("first-result should return without polling while a child result exists");
				},
			}));

			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /ALPHA/);
			assert.match(textOf(result), /before the rest of the batch/);
			assert.equal(slept, false, "must not wait for the straggler once a child result exists");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("until:first-result consumes each child once so repeated calls drain the batch", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-drain-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999, mode: "parallel", steps: [
				{ agent: "alpha", status: "running" }, { agent: "beta", status: "pending" },
			] });
			writeStepResult(asyncRoot, "run-a", 0, "ALPHA");
			const deps = baseDeps(root, state, { sleep: async () => {} });

			const first = await waitForSubagents({ runId: "run-a", until: "first-result" }, undefined, deps);
			assert.match(textOf(first), /ALPHA/);
			assert.deepEqual(stepResultsOf(first).map((view) => view.stepIndex), [0]);

			// Child 1 finishes later; the second call must report it, not replay ALPHA.
			writeStepResult(asyncRoot, "run-a", 1, "BETA");
			const second = await waitForSubagents({ runId: "run-a", until: "first-result" }, undefined, deps);
			assert.doesNotMatch(textOf(second), /ALPHA/);
			assert.match(textOf(second), /BETA/);
			assert.deepEqual(stepResultsOf(second).map((view) => view.stepIndex), [1]);

			// Both children have been reported; a third call reports nothing and says so.
			writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1", mode: "parallel", steps: [
				{ agent: "alpha", status: "complete" }, { agent: "beta", status: "complete" },
			] });
			const third = await waitForSubagents({ runId: "run-a", until: "first-result" }, undefined, deps);
			assert.equal(third.isError, undefined);
			assert.equal(state.consumedCompletionRuns?.has("run-a"), true);
			assert.match(textOf(third), /no unconsumed per-child results/i);
			assert.deepEqual(stepResultsOf(third), []);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("marks a complete run consumed only when every terminal result was returned inline", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-consumed-completion-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1", mode: "parallel", steps: [
				{ agent: "alpha", status: "complete" }, { agent: "beta", status: "complete" },
			] });
			writeStepResult(asyncRoot, "run-a", 0, "ALPHA");
			writeStepResult(asyncRoot, "run-a", 1, "BETA");

			const result = await waitForSubagents({ runId: "run-a", barrier: "consume-result" }, undefined, baseDeps(root, state));

			assert.match(textOf(result), /ALPHA/);
			assert.match(textOf(result), /BETA/);
			assert.equal(state.consumedCompletionRuns?.has("run-a"), true);
			assert.equal(state.fullyDeliveredStepResults?.size, 2);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not consume completion when terminal results are incomplete, failed, or too large to inline", async () => {
		for (const scenario of ["missing", "failed", "truncated"] as const) {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-wait-incomplete-${scenario}-`));
			try {
				const asyncRoot = path.join(root, "runs");
				const state = makeState("sess-1");
				writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1", mode: "parallel", steps: [
					{ agent: "alpha", status: "complete" }, { agent: "beta", status: scenario === "failed" ? "failed" : "complete" },
				] });
				writeStepResult(asyncRoot, "run-a", 0, scenario === "truncated" ? "x".repeat(9000) : "ALPHA");
				if (scenario !== "missing") writeStepResult(asyncRoot, "run-a", 1, "BETA", scenario === "failed" ? { state: "failed" } : {});

				await waitForSubagents({ runId: "run-a", barrier: "consume-result" }, undefined, baseDeps(root, state));

				assert.notEqual(state.consumedCompletionRuns?.has("run-a"), true, scenario);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		}
	});

	it("until:first-result still delivers results when the batch already finished", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-done-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			// Terminal, so it is not an "active" run and the old code answered
			// "No active run matched" while the child's output sat on disk.
			writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
			writeStepResult(asyncRoot, "run-a", 0, "ALPHA");
			writeStepResult(asyncRoot, "run-a", 1, "BETA");

			const result = await waitForSubagents({ runId: "run-a", until: "first-result" }, undefined, baseDeps(root, state));

			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.match(text, /no longer active/);
			assert.match(text, /ALPHA/);
			assert.match(text, /BETA/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	for (const until of ["all-terminal", "first-result"] as const) {
		it(`until:${until} returns unconsumed results from a run already terminal`, async () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-terminal-results-"));
			try {
				const asyncRoot = path.join(root, "runs");
				const state = makeState("sess-1");
				writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
				writeStepResult(asyncRoot, "run-a", 0, "ALPHA");
				writeStepResult(asyncRoot, "run-a", 1, "BETA");

				const result = await waitForSubagents({ runId: "run-a", until }, undefined, baseDeps(root, state));

				assert.equal(result.isError, undefined);
				assert.doesNotMatch(textOf(result), /No active run matched/);
				assert.match(textOf(result), /ALPHA/);
				assert.match(textOf(result), /BETA/);
				assert.deepEqual(stepResultsOf(result).map((view) => view.stepIndex), [0, 1]);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		});

		it(`until:${until} explains when a terminal run has no unconsumed results`, async () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-terminal-consumed-"));
			try {
				const asyncRoot = path.join(root, "runs");
				const state = makeState("sess-1");
				writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
				writeStepResult(asyncRoot, "run-a", 0, "ALPHA");
				const deps = baseDeps(root, state);
				const first = await waitForSubagents({ runId: "run-a", until: "first-result" }, undefined, deps);
				assert.match(textOf(first), /ALPHA/);

				const result = await waitForSubagents({ runId: "run-a", until }, undefined, deps);

				assert.equal(result.isError, undefined);
				assert.match(textOf(result), /Run "run-a" is complete and has no unconsumed per-child results/);
				assert.doesNotMatch(textOf(result), /No active run matched/);
				assert.deepEqual(stepResultsOf(result), []);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		});

		it(`until:${until} keeps the no-match response for an unknown run`, async () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-unknown-"));
			try {
				const state = makeState("sess-1");
				const result = await waitForSubagents({ runId: "missing", until }, undefined, baseDeps(root, state));

				assert.equal(result.isError, undefined);
				assert.match(textOf(result), /No active run matched "missing"\. Nothing to wait for\./);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		});

		it(`until:${until} recovers a terminal run addressed by id prefix`, async () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-terminal-prefix-"));
			try {
				const asyncRoot = path.join(root, "runs");
				const state = makeState("sess-1");
				writeStatus(asyncRoot, "run-abcdef", "complete", { sessionId: "sess-1" });
				writeStepResult(asyncRoot, "run-abcdef", 0, "ALPHA");

				const result = await waitForSubagents({ runId: "run-abc", until }, undefined, baseDeps(root, state));

				assert.equal(result.isError, undefined);
				assert.doesNotMatch(textOf(result), /No active run matched/);
				assert.match(textOf(result), /ALPHA/);
				assert.deepEqual(stepResultsOf(result).map((view) => view.stepIndex), [0]);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		});
	}

	it("reports an ambiguous terminal id prefix instead of picking one", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-terminal-ambiguous-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			for (const runId of ["run-aaa", "run-aab"]) {
				writeStatus(asyncRoot, runId, "complete", { sessionId: "sess-1" });
				writeStepResult(asyncRoot, runId, 0, "ALPHA");
			}

			const result = await waitForSubagents({ runId: "run-aa", until: "all-terminal" }, undefined, baseDeps(root, state));

			assert.equal(result.isError, true);
			assert.match(textOf(result), /Ambiguous subagent run id prefix "run-aa" matched 2 terminal runs/);
			assert.deepEqual(stepResultsOf(result), []);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports failed children as failures rather than successes", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-failed-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			writeStepResult(asyncRoot, "run-a", 0, "boom", { state: "failed" });
			const sleep = async () => writeStatus(asyncRoot, "run-a", "failed", { sessionId: "sess-1" });

			const result = await waitForSubagents({ runId: "run-a" }, undefined, baseDeps(root, state, { sleep }));

			assert.match(textOf(result), /step 0 \(scout\) \[failed\]/);
			const [view] = stepResultsOf(result) as Array<{ success: boolean; state: string }>;
			assert.equal(view?.success, false);
			assert.equal(view?.state, "failed");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("subagent_wait corpus isolation", () => {
	it("builds a cold session index on the worker thread instead of the event loop", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-cold-index-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-queued", "queued", { sessionId: "sess-1" });
			const originalReaddir = nodeFs.readdirSync;
			nodeFs.readdirSync = ((dir: Parameters<typeof nodeFs.readdirSync>[0], ...rest: unknown[]) => {
				if (path.resolve(String(dir)) === path.resolve(asyncRoot)) throw new Error("main-thread cold root scan");
				return (originalReaddir as (...args: unknown[]) => unknown)(dir, ...rest);
			}) as typeof nodeFs.readdirSync;
			try {
				const result = await waitForSubagents({ all: true, timeoutMs: 5_000 }, undefined, {
					state,
					asyncDirRoot: asyncRoot,
					resultsDir: path.join(root, "results"),
					pollIntervalMs: 250,
					sleep: async () => {
						writeStatus(asyncRoot, "run-queued", "complete", { sessionId: "sess-1" });
					},
				});
				assert.equal(result.isError, undefined);
				assert.match(textOf(result), /done\. Outcome: 1 complete\./);
				assert.equal(hasSessionRunIndex(asyncRoot), true);
			} finally {
				nodeFs.readdirSync = originalReaddir;
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("polls only tracked runs without rescanning the global async root", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-isolation-root-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			for (let index = 0; index < 25; index += 1) {
				writeStatus(asyncRoot, `other-${index}`, "complete", { sessionId: "sess-2" });
			}
			writeStatus(asyncRoot, "run-live", "running", { sessionId: "sess-1", pid: 999999 });
			// Warm the session index once, as startup restoration does off the TUI thread.
			listAsyncRuns(asyncRoot, { sessionId: "sess-1", states: ["queued", "running"], kill: () => true });

			const originalReaddir = nodeFs.readdirSync;
			const originalRead = nodeFs.readFileSync;
			nodeFs.readdirSync = ((dir: Parameters<typeof nodeFs.readdirSync>[0], ...rest: unknown[]) => {
				if (path.resolve(String(dir)) === path.resolve(asyncRoot)) throw new Error("global async root scan");
				return (originalReaddir as (...args: unknown[]) => unknown)(dir, ...rest);
			}) as typeof nodeFs.readdirSync;
			nodeFs.readFileSync = ((file: Parameters<typeof nodeFs.readFileSync>[0], ...rest: unknown[]) => {
				if (String(file).includes(`${path.sep}other-`)) throw new Error("other-session status read");
				return (originalRead as (...args: unknown[]) => unknown)(file, ...rest);
			}) as typeof nodeFs.readFileSync;
			let polls = 0;
			try {
				const result = await waitForSubagents({ all: true, timeoutMs: 2_000 }, undefined, baseDeps(root, state, {
					sleep: async () => {
						polls += 1;
						writeStatus(asyncRoot, "run-live", "complete", { sessionId: "sess-1" });
					},
				}));
				assert.equal(result.isError, undefined);
				assert.equal(polls, 1);
				assert.match(textOf(result), /done\. Outcome: 1 complete\./);
			} finally {
				nodeFs.readdirSync = originalReaddir;
				nodeFs.readFileSync = originalRead;
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not re-read unrelated terminal run statuses during a poll", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-isolation-status-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-old", "complete", { sessionId: "sess-1" });
			writeStatus(asyncRoot, "run-live", "running", { sessionId: "sess-1", pid: 999999 });
			listAsyncRuns(asyncRoot, { sessionId: "sess-1", kill: () => true });

			const oldStatusPath = path.join(asyncRoot, "run-old", "status.json");
			const originalRead = nodeFs.readFileSync;
			const originalStat = nodeFs.statSync;
			let patched = false;
			const installPollGuard = (): void => {
				if (patched) return;
				patched = true;
				nodeFs.readFileSync = ((file: Parameters<typeof nodeFs.readFileSync>[0], ...rest: unknown[]) => {
					if (path.resolve(String(file)) === path.resolve(oldStatusPath)) throw new Error("unrelated terminal status read");
					return (originalRead as (...args: unknown[]) => unknown)(file, ...rest);
				}) as typeof nodeFs.readFileSync;
				nodeFs.statSync = ((target: Parameters<typeof nodeFs.statSync>[0], ...rest: unknown[]) => {
					if (path.resolve(String(target)) === path.resolve(oldStatusPath)) throw new Error("unrelated terminal status stat");
					return (originalStat as (...args: unknown[]) => unknown)(target, ...rest);
				}) as typeof nodeFs.statSync;
			};
			let polls = 0;
			try {
				const result = await waitForSubagents({ all: true, timeoutMs: 2_000 }, undefined, baseDeps(root, state, {
					sleep: async () => {
						polls += 1;
						installPollGuard();
						writeStatus(asyncRoot, "run-live", "complete", { sessionId: "sess-1" });
					},
				}));
				assert.equal(result.isError, undefined);
				assert.equal(polls, 1);
				assert.match(textOf(result), /done\. Outcome: 1 complete\./);
			} finally {
				nodeFs.readFileSync = originalRead;
				nodeFs.statSync = originalStat;
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
