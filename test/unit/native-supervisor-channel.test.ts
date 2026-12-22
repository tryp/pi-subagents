import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import {
	NATIVE_SUPERVISOR_TOOL_NAME,
	createNativeSupervisorChannel as createNativeSupervisorChannelImpl,
	ensureSupervisorChannelDir,
	registerNativeSupervisorClient,
} from "../../src/intercom/native-supervisor-channel.ts";
import {
	SUBAGENT_CHILD_AGENT_ENV,
	SUBAGENT_CHILD_INDEX_ENV,
	SUBAGENT_CHILD_LABEL_ENV,
	SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV,
	SUBAGENT_ORCHESTRATOR_TARGET_ENV,
	SUBAGENT_RUN_ID_ENV,
	SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV,
} from "../../src/runs/shared/pi-args.ts";
import { INTERCOM_DETACH_REQUEST_EVENT, type SubagentState } from "../../src/shared/types.ts";

const createdChannels: string[] = [];
const TEST_CHANNEL_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-native-supervisor-test-"));
const savedEnv = {
	[SUBAGENT_CHILD_AGENT_ENV]: process.env[SUBAGENT_CHILD_AGENT_ENV],
	[SUBAGENT_CHILD_INDEX_ENV]: process.env[SUBAGENT_CHILD_INDEX_ENV],
	[SUBAGENT_CHILD_LABEL_ENV]: process.env[SUBAGENT_CHILD_LABEL_ENV],
	[SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV]: process.env[SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV],
	[SUBAGENT_ORCHESTRATOR_TARGET_ENV]: process.env[SUBAGENT_ORCHESTRATOR_TARGET_ENV],
	[SUBAGENT_RUN_ID_ENV]: process.env[SUBAGENT_RUN_ID_ENV],
	[SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV]: process.env[SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV],
	PI_INTERCOM_ASK_TIMEOUT_MS: process.env.PI_INTERCOM_ASK_TIMEOUT_MS,
};

function makeState(sessionId: string | null, ctx: unknown): SubagentState {
	return {
		userInputEpoch: 0,
		baseCwd: process.cwd(),
		currentSessionId: sessionId,
		asyncJobs: new Map([["test-live", { asyncId: "test-live", asyncDir: "", status: "running" }]]),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		cleanupTimers: new Map(),
		lastUiContext: ctx as SubagentState["lastUiContext"],
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
}

function testChannelDir(runId: string, agent = "worker", index = 0): string {
	return path.join(TEST_CHANNEL_ROOT, `${runId}-${agent}-${index}`);
}

function createNativeSupervisorChannel(pi: unknown, state: SubagentState) {
	return createNativeSupervisorChannelImpl(pi as never, state, { channelRoot: TEST_CHANNEL_ROOT });
}

function writeRequest(input: { sessionId: string; runId: string; agent?: string; index?: number; message?: string; createdAt?: number; expiresAt?: number; legacyIdOnly?: boolean; reason?: "need_decision" | "interview_request" | "progress_update"; expectsReply?: boolean }): string {
	const agent = input.agent ?? "worker";
	const index = input.index ?? 0;
	const channelDir = testChannelDir(input.runId, agent, index);
	createdChannels.push(channelDir);
	ensureSupervisorChannelDir(channelDir);
	const requestId = randomUUID();
	fs.writeFileSync(path.join(channelDir, "requests", `${requestId}.json`), JSON.stringify({
		type: "subagent.supervisor.request",
		...(input.legacyIdOnly ? {} : { requestId }),
		id: requestId,
		createdAt: input.createdAt ?? Date.now(),
		...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
		reason: input.reason ?? "need_decision",
		message: input.message ?? "Need a decision",
		expectsReply: input.expectsReply ?? true,
		orchestratorSessionId: input.sessionId,
		orchestratorTarget: "shared-name",
		runId: input.runId,
		agent,
		childIndex: index,
	}, null, "\t"));
	return requestId;
}

function requestFile(runId: string, requestId: string, agent = "worker", index = 0): string {
	return path.join(testChannelDir(runId, agent, index), "requests", `${requestId}.json`);
}

function replyFile(runId: string, requestId: string, agent = "worker", index = 0): string {
	return path.join(testChannelDir(runId, agent, index), "replies", `${requestId}.json`);
}

function makeEmptyChannel(runId: string): string {
	const channelDir = testChannelDir(runId, "worker", 0);
	createdChannels.push(channelDir);
	ensureSupervisorChannelDir(channelDir);
	return channelDir;
}

function agePath(file: string, ageMs: number): void {
	const timestamp = new Date(Date.now() - ageMs);
	fs.utimesSync(file, timestamp, timestamp);
}

function ageChannel(channelDir: string, ageMs: number): void {
	for (const dir of [path.join(channelDir, "requests"), path.join(channelDir, "replies"), channelDir]) {
		agePath(dir, ageMs);
	}
}

function restoreEnv(): void {
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

beforeEach(() => {
	delete process.env.PI_INTERCOM_ASK_TIMEOUT_MS;
	delete process.env[SUBAGENT_CHILD_LABEL_ENV];
});

afterEach(() => {
	restoreEnv();
	for (const channel of createdChannels.splice(0)) fs.rmSync(channel, { recursive: true, force: true });
});

after(() => {
	fs.rmSync(TEST_CHANNEL_ROOT, { recursive: true, force: true });
});

describe("native supervisor channel", () => {
	it("delivers requests only to the exact current session id", () => {
		const currentSessionId = `session-${randomUUID()}`;
		const otherSessionId = `session-${randomUUID()}`;
		const matchingId = writeRequest({ sessionId: currentSessionId, runId: `run-${randomUUID()}` });
		const otherId = writeRequest({ sessionId: otherSessionId, runId: `run-${randomUUID()}` });
		const sent: Array<{ content?: string; details?: { id?: string; requestId?: string } }> = [];
		const registeredTools: string[] = [];
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: {
				getSessionId: () => currentSessionId,
				getSessionFile: () => null,
				getEntries: () => [],
			},
		};
		const pi = {
			getAllTools: () => [],
			registerTool: (tool: { name: string }) => { registeredTools.push(tool.name); },
			sendMessage: (message: { content?: string; details?: { id?: string } }) => { sent.push(message); },
			getSessionName: () => "shared-name",
		};
		const channel = createNativeSupervisorChannel(pi as never, makeState(currentSessionId, ctx));

		assert.deepEqual(registeredTools, []);
		channel.start();
		channel.dispose();

		assert.deepEqual(registeredTools, [NATIVE_SUPERVISOR_TOOL_NAME, "intercom"]);
		assert.deepEqual(sent.map((message) => message.details?.requestId), [matchingId]);
		assert.deepEqual(sent.map((message) => message.details?.id), [matchingId]);
		assert.equal(channel.pending.has(matchingId), false, "disposed channel clears pending requests");
		assert.equal(sent.some((message) => message.details?.id === otherId), false);
	});

	it("caches parsed request files so unrelated sessions are not reread on every poll", async () => {
		const currentSessionId = `session-${randomUUID()}`;
		const otherSessionId = `session-${randomUUID()}`;
		const otherRunId = `run-${randomUUID()}`;
		const otherRequestId = writeRequest({ sessionId: otherSessionId, runId: otherRunId });
		const otherFile = requestFile(otherRunId, otherRequestId);
		let otherReads = 0;
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: { getSessionId: () => currentSessionId, getSessionFile: () => null, getEntries: () => [] },
		};
		const pi = {
			getAllTools: () => [],
			registerTool: () => {},
			sendMessage: () => {},
			getSessionName: () => "shared-name",
		};
		const channel = createNativeSupervisorChannelImpl(pi as never, makeState(currentSessionId, ctx), {
			channelRoot: TEST_CHANNEL_ROOT,
			readFileSync: (file, encoding) => {
				if (file === otherFile) otherReads++;
				return fs.readFileSync(file, encoding);
			},
		});
		channel.start();
		await new Promise((resolve) => setTimeout(resolve, 600));
		channel.dispose();
		assert.equal(otherReads, 1, "unchanged other-session request must not be reread on later polls");
	});

	it("skips request scanning with only terminal child runs and resumes when one is live", () => {
		const currentSessionId = `session-${randomUUID()}`;
		const runId = `run-${randomUUID()}`;
		const requestId = writeRequest({ sessionId: currentSessionId, runId });
		const sent: Array<{ details?: { requestId?: string } }> = [];
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: { getSessionId: () => currentSessionId, getSessionFile: () => null, getEntries: () => [] },
		};
		const pi = {
			getAllTools: () => [],
			registerTool: () => {},
			sendMessage: (message: { details?: { requestId?: string } }) => { sent.push(message); },
			getSessionName: () => "shared-name",
		};
		const state = makeState(currentSessionId, ctx);
		state.asyncJobs.set("test-live", { asyncId: "test-live", asyncDir: "", status: "complete" });

		const idleChannel = createNativeSupervisorChannel(pi as never, state);
		idleChannel.start();
		idleChannel.dispose();

		assert.deepEqual(sent, []);
		assert.equal(fs.existsSync(requestFile(runId, requestId)), true, "idle polling must leave the request untouched");

		state.asyncJobs.set("test-live", { asyncId: "test-live", asyncDir: "", status: "running" });
		const liveChannel = createNativeSupervisorChannel(pi as never, state);
		liveChannel.start();

		assert.deepEqual(sent.map((message) => message.details?.requestId), [requestId]);
		assert.equal(liveChannel.pending.has(requestId), true);
		liveChannel.dispose();
	});

	it("records one dropped diagnostic when the UI context is unavailable", async () => {
		const currentSessionId = `session-${randomUUID()}`;
		const runId = `run-${randomUUID()}`;
		writeRequest({ sessionId: currentSessionId, runId });
		const entries: Array<{ type: string; data?: { reason?: string } }> = [];
		const pi = {
			getAllTools: () => [],
			registerTool: () => {},
			sendMessage: () => assert.fail("must not send without UI context"),
			appendEntry: (type: string, data?: { reason?: string }) => { entries.push({ type, data }); },
			getSessionName: () => "shared-name",
		};
		const channel = createNativeSupervisorChannel(pi as never, makeState(currentSessionId, null));

		channel.start();
		await new Promise((resolve) => setTimeout(resolve, 550));
		channel.dispose();

		assert.deepEqual(entries.map((entry) => [entry.type, entry.data?.reason]), [["subagent_supervisor_dropped", "no_ui_context"]]);
	});

	it("records one dropped diagnostic when no child runs are live", async () => {
		const currentSessionId = `session-${randomUUID()}`;
		const runId = `run-${randomUUID()}`;
		writeRequest({ sessionId: currentSessionId, runId });
		const entries: Array<{ type: string; data?: { reason?: string } }> = [];
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: { getSessionId: () => currentSessionId, getSessionFile: () => null, getEntries: () => [] },
		};
		const pi = {
			getAllTools: () => [],
			registerTool: () => {},
			sendMessage: () => assert.fail("must not send without live children"),
			appendEntry: (type: string, data?: { reason?: string }) => { entries.push({ type, data }); },
			getSessionName: () => "shared-name",
		};
		const state = makeState(currentSessionId, ctx);
		state.asyncJobs.set("test-live", { asyncId: "test-live", asyncDir: "", status: "complete" });
		const channel = createNativeSupervisorChannel(pi as never, state);

		channel.start();
		await new Promise((resolve) => setTimeout(resolve, 550));
		channel.dispose();

		assert.deepEqual(entries.map((entry) => [entry.type, entry.data?.reason]), [["subagent_supervisor_dropped", "no_live_children"]]);
	});

	it("retries a request after sendMessage throws", async () => {
		const currentSessionId = `session-${randomUUID()}`;
		const runId = `run-${randomUUID()}`;
		const requestId = writeRequest({ sessionId: currentSessionId, runId });
		const entries: Array<{ type: string }> = [];
		let sends = 0;
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: { getSessionId: () => currentSessionId, getSessionFile: () => null, getEntries: () => [] },
		};
		const pi = {
			getAllTools: () => [],
			registerTool: () => {},
			sendMessage: () => { sends++; if (sends === 1) throw new Error("send failed"); },
			appendEntry: (type: string) => { entries.push({ type }); },
			getSessionName: () => "shared-name",
		};
		const channel = createNativeSupervisorChannel(pi as never, makeState(currentSessionId, ctx));

		channel.start();
		await new Promise((resolve) => setTimeout(resolve, 550));
		assert.equal(channel.pending.has(requestId), true);
		channel.dispose();

		assert.equal(sends, 2);
		assert.equal(channel.pending.has(requestId), false, "dispose clears the successfully delivered pending request");
		assert.deepEqual(entries, []);
	});

	it("triggers a turn when delivering supervisor requests that expect a reply", () => {
		const currentSessionId = `session-${randomUUID()}`;
		const runId = `run-${randomUUID()}`;
		const requestId = writeRequest({ sessionId: currentSessionId, runId, message: "Choose an option" });
		const sent: Array<{ message: { customType?: string; content?: unknown; details?: { requestId?: string; expectsReply?: boolean } }; options?: { triggerTurn?: boolean } }> = [];
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: { getSessionId: () => currentSessionId, getSessionFile: () => null, getEntries: () => [] },
		};
		const pi = {
			getAllTools: () => [],
			registerTool: () => {},
			sendMessage: (message: typeof sent[number]["message"], options?: typeof sent[number]["options"]) => { sent.push({ message, options }); },
			getSessionName: () => "shared-name",
		};
		const channel = createNativeSupervisorChannel(pi as never, makeState(currentSessionId, ctx));

		channel.start();
		channel.dispose();

		assert.equal(sent.length, 1);
		assert.equal(sent[0]?.message.customType, "subagent_supervisor_request");
		assert.match(String(sent[0]?.message.content), /Choose an option/);
		assert.equal(sent[0]?.message.details?.requestId, requestId);
		assert.equal(sent[0]?.message.details?.expectsReply, true);
		assert.deepEqual(sent[0]?.options, { triggerTurn: true });
	});

	it("does not trigger a turn for progress updates that do not expect a reply", () => {
		const currentSessionId = `session-${randomUUID()}`;
		const runId = `run-${randomUUID()}`;
		const requestId = writeRequest({
			sessionId: currentSessionId,
			runId,
			reason: "progress_update",
			message: "Stage B2 is complete",
			expectsReply: false,
		});
		const sent: Array<{ message: { customType?: string; content?: unknown; details?: { requestId?: string; expectsReply?: boolean } }; options?: { triggerTurn?: boolean } }> = [];
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: { getSessionId: () => currentSessionId, getSessionFile: () => null, getEntries: () => [] },
		};
		const pi = {
			getAllTools: () => [],
			registerTool: () => {},
			sendMessage: (message: typeof sent[number]["message"], options?: typeof sent[number]["options"]) => { sent.push({ message, options }); },
			getSessionName: () => "shared-name",
		};
		const channel = createNativeSupervisorChannel(pi as never, makeState(currentSessionId, ctx));

		channel.start();
		channel.dispose();

		assert.equal(sent.length, 1);
		assert.equal(sent[0]?.message.customType, "subagent_supervisor_request");
		assert.match(String(sent[0]?.message.content), /Stage B2 is complete/);
		assert.equal(sent[0]?.message.details?.requestId, requestId);
		assert.equal(sent[0]?.message.details?.expectsReply, false);
		assert.equal(sent[0]?.options, undefined);
	});

	it("normalizes legacy id-only requests while exposing canonical requestId details", () => {
		const currentSessionId = `session-${randomUUID()}`;
		const runId = `run-${randomUUID()}`;
		const requestId = writeRequest({ sessionId: currentSessionId, runId, legacyIdOnly: true });
		const sent: Array<{ details?: { id?: string; requestId?: string } }> = [];
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: { getSessionId: () => currentSessionId, getSessionFile: () => null, getEntries: () => [] },
		};
		const pi = {
			getAllTools: () => [],
			registerTool: () => {},
			sendMessage: (message: { details?: { id?: string; requestId?: string } }) => { sent.push(message); },
			getSessionName: () => "shared-name",
		};
		const channel = createNativeSupervisorChannel(pi as never, makeState(currentSessionId, ctx));
		channel.start();
		channel.dispose();
		assert.equal(sent.length, 1);
		assert.deepEqual(sent[0]?.details, { requestId, id: requestId, reason: "need_decision", expectsReply: true, runId, agent: "worker", childIndex: 0 });
	});

	it("prunes stale empty supervisor channel directories before polling", () => {
		const currentSessionId = `session-${randomUUID()}`;
		const staleEmptyChannel = makeEmptyChannel(`run-${randomUUID()}`);
		ageChannel(staleEmptyChannel, 2 * 60 * 1000);
		const sent: Array<{ details?: { id?: string } }> = [];
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: {
				getSessionId: () => currentSessionId,
				getSessionFile: () => null,
				getEntries: () => [],
			},
		};
		const pi = {
			getAllTools: () => [],
			registerTool: () => {},
			sendMessage: (message: { details?: { id?: string } }) => { sent.push(message); },
			getSessionName: () => "shared-name",
		};
		const channel = createNativeSupervisorChannel(pi as never, makeState(currentSessionId, ctx));

		channel.start();
		channel.dispose();

		assert.equal(fs.existsSync(staleEmptyChannel), false);
		assert.deepEqual(sent, []);
	});

	it("preserves fresh empty and reply-bearing channels within the ask timeout bound", () => {
		const currentSessionId = `session-${randomUUID()}`;
		const freshEmptyChannel = makeEmptyChannel(`run-${randomUUID()}`);
		const staleWithReply = makeEmptyChannel(`run-${randomUUID()}`);
		const reply = path.join(staleWithReply, "replies", "reply.json");
		fs.writeFileSync(reply, "{}");
		agePath(reply, 11 * 60 * 1000 - 1000);
		ageChannel(staleWithReply, 11 * 60 * 1000 - 1000);
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: {
				getSessionId: () => currentSessionId,
				getSessionFile: () => null,
				getEntries: () => [],
			},
		};
		const pi = {
			getAllTools: () => [],
			registerTool: () => {},
			sendMessage: () => {},
			getSessionName: () => "shared-name",
		};
		const channel = createNativeSupervisorChannel(pi as never, makeState(currentSessionId, ctx));

		channel.start();
		channel.dispose();

		assert.equal(fs.existsSync(freshEmptyChannel), true);
		assert.equal(fs.existsSync(staleWithReply), true);
	});

	it("uses the configured ask timeout when deciding whether a reply is stale", () => {
		process.env.PI_INTERCOM_ASK_TIMEOUT_MS = String(30 * 60 * 1000);
		const currentSessionId = `session-${randomUUID()}`;
		const channelDir = makeEmptyChannel(`run-${randomUUID()}`);
		const reply = path.join(channelDir, "replies", "reply.json");
		fs.writeFileSync(reply, "{}");
		agePath(reply, 15 * 60 * 1000);
		ageChannel(channelDir, 15 * 60 * 1000);
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: { getSessionId: () => currentSessionId, getSessionFile: () => null, getEntries: () => [] },
		};
		const pi = { getAllTools: () => [], registerTool: () => {}, sendMessage: () => {}, getSessionName: () => "shared-name" };
		const channel = createNativeSupervisorChannel(pi as never, makeState(currentSessionId, ctx));

		channel.start();
		channel.dispose();

		assert.equal(fs.existsSync(channelDir), true);
		assert.equal(fs.existsSync(reply), true);
	});

	it("prunes reply files older than the full ask timeout bound", () => {
		const currentSessionId = `session-${randomUUID()}`;
		const staleChannel = makeEmptyChannel(`run-${randomUUID()}`);
		const staleReply = path.join(staleChannel, "replies", "reply.json");
		fs.writeFileSync(staleReply, "{}");
		agePath(staleReply, 15 * 60 * 1000);
		ageChannel(staleChannel, 15 * 60 * 1000);
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: { getSessionId: () => currentSessionId, getSessionFile: () => null, getEntries: () => [] },
		};
		const pi = { getAllTools: () => [], registerTool: () => {}, sendMessage: () => {}, getSessionName: () => "shared-name" };
		const channel = createNativeSupervisorChannel(pi as never, makeState(currentSessionId, ctx));

		channel.start();
		channel.dispose();

		assert.equal(fs.existsSync(staleChannel), false);
	});

	it("keeps a channel while it still has a request file", () => {
		const currentSessionId = `session-${randomUUID()}`;
		const runId = `run-${randomUUID()}`;
		const requestId = writeRequest({ sessionId: currentSessionId, runId });
		const channelDir = testChannelDir(runId);
		agePath(requestFile(runId, requestId), 15 * 60 * 1000);
		ageChannel(channelDir, 15 * 60 * 1000);
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: { getSessionId: () => currentSessionId, getSessionFile: () => null, getEntries: () => [] },
		};
		const state = makeState(currentSessionId, ctx);
		state.asyncJobs.set("test-live", { asyncId: "test-live", asyncDir: "", status: "failed" });
		const pi = { getAllTools: () => [], registerTool: () => {}, sendMessage: () => {}, getSessionName: () => "shared-name" };
		const channel = createNativeSupervisorChannel(pi as never, state);

		channel.start();
		channel.dispose();

		assert.equal(fs.existsSync(channelDir), true);
		assert.equal(fs.existsSync(requestFile(runId, requestId)), true);
	});

	it("emits foreground detach only after displaying a pending supervisor request", () => {
		const currentSessionId = `session-${randomUUID()}`;
		const runId = `run-${randomUUID()}`;
		const requestId = writeRequest({ sessionId: currentSessionId, runId, agent: "worker", index: 2 });
		const log: string[] = [];
		const emitted: Array<{ channel: string; payload: { requestId?: string; runId?: string; agent?: string; childIndex?: number } }> = [];
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: {
				getSessionId: () => currentSessionId,
				getSessionFile: () => null,
				getEntries: () => [],
			},
		};
		const pi = {
			getAllTools: () => [],
			registerTool: () => {},
			sendMessage: () => { log.push("send"); },
			events: {
				emit: (channel: string, payload: { requestId?: string; runId?: string; agent?: string; childIndex?: number }) => {
					log.push("emit");
					emitted.push({ channel, payload });
				},
			},
			getSessionName: () => "shared-name",
		};
		const channel = createNativeSupervisorChannel(pi as never, makeState(currentSessionId, ctx));

		channel.start();
		try {
			assert.deepEqual(log, ["send", "emit"]);
			assert.deepEqual(emitted, [{
				channel: INTERCOM_DETACH_REQUEST_EVENT,
				payload: { requestId, runId, agent: "worker", childIndex: 2 },
			}]);
			assert.equal(channel.pending.has(requestId), true);
		} finally {
			channel.dispose();
		}
	});

	it("matches supervisor requests against the runtime session id instead of persisted session file path", () => {
		const currentSessionId = `session-${randomUUID()}`;
		const persistedSessionFile = path.join(os.tmpdir(), `${currentSessionId}.jsonl`);
		const matchingId = writeRequest({ sessionId: currentSessionId, runId: `run-${randomUUID()}` });
		const sent: Array<{ details?: { id?: string } }> = [];
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: {
				getSessionId: () => currentSessionId,
				getSessionFile: () => persistedSessionFile,
				getEntries: () => [],
			},
		};
		const pi = {
			getAllTools: () => [],
			registerTool: () => {},
			sendMessage: (message: { details?: { id?: string } }) => { sent.push(message); },
			getSessionName: () => "shared-name",
		};
		const channel = createNativeSupervisorChannel(pi as never, makeState(persistedSessionFile, ctx));

		channel.start();
		channel.dispose();

		assert.deepEqual(sent.map((message) => message.details?.id), [matchingId]);
	});

	it("keeps an installed intercom tool and still exposes a native supervisor reply path", async () => {
		const currentSessionId = `session-${randomUUID()}`;
		const runId = `run-${randomUUID()}`;
		const requestId = writeRequest({ sessionId: currentSessionId, runId });
		const registeredTools = new Map<string, { execute: (_id: string, params: { action: string; replyTo?: string; message?: string }) => Promise<unknown> }>();
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: {
				getSessionId: () => currentSessionId,
				getSessionFile: () => null,
				getEntries: () => [],
			},
		};
		const pi = {
			getAllTools: () => [{ name: "intercom" }, ...[...registeredTools.keys()].map((name) => ({ name }))],
			registerTool: (tool: { name: string; execute: (_id: string, params: { action: string; replyTo?: string; message?: string }) => Promise<unknown> }) => {
				registeredTools.set(tool.name, tool);
			},
			sendMessage: () => {},
			getSessionName: () => "shared-name",
		};
		const channel = createNativeSupervisorChannel(pi as never, makeState(currentSessionId, ctx));

		try {
			assert.deepEqual([...registeredTools.keys()], []);
			channel.start();

			assert.deepEqual([...registeredTools.keys()], [NATIVE_SUPERVISOR_TOOL_NAME]);
			await registeredTools.get(NATIVE_SUPERVISOR_TOOL_NAME)?.execute("reply", { action: "reply", replyTo: requestId, message: "Approved" });
			const reply = JSON.parse(fs.readFileSync(replyFile(runId, requestId), "utf-8")) as { message?: string; requestId?: string };
			assert.equal(reply.requestId, requestId);
			assert.equal(reply.message, "Approved");
			assert.equal(fs.existsSync(requestFile(runId, requestId)), false);
		} finally {
			channel.dispose();
		}
	});

	it("suppresses resolved, expired, and inactive requests before displaying them", () => {
		const currentSessionId = `session-${randomUUID()}`;
		const resolvedRunId = `run-${randomUUID()}`;
		const expiredRunId = `run-${randomUUID()}`;
		const inactiveRunId = `run-${randomUUID()}`;
		const resolvedId = writeRequest({ sessionId: currentSessionId, runId: resolvedRunId });
		const expiredId = writeRequest({ sessionId: currentSessionId, runId: expiredRunId, expiresAt: Date.now() - 1 });
		const inactiveId = writeRequest({ sessionId: currentSessionId, runId: inactiveRunId });
		fs.writeFileSync(replyFile(resolvedRunId, resolvedId), JSON.stringify({
			type: "subagent.supervisor.reply",
			requestId: resolvedId,
			createdAt: Date.now(),
			message: "Already handled",
		}), "utf-8");
		const sent: Array<{ details?: { id?: string } }> = [];
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: {
				getSessionId: () => currentSessionId,
				getSessionFile: () => null,
				getEntries: () => [],
			},
		};
		const state = makeState(currentSessionId, ctx);
		state.foregroundRuns = new Map([[inactiveRunId, {
			runId: inactiveRunId,
			mode: "single",
			cwd: process.cwd(),
			updatedAt: Date.now(),
			children: [{ agent: "worker", index: 0, status: "completed", updatedAt: Date.now() }],
		}]]);
		const pi = {
			getAllTools: () => [],
			registerTool: () => {},
			sendMessage: (message: { details?: { id?: string } }) => { sent.push(message); },
			getSessionName: () => "shared-name",
		};
		const channel = createNativeSupervisorChannel(pi as never, state);

		channel.start();
		channel.dispose();

		assert.deepEqual(sent, []);
		assert.equal(fs.existsSync(requestFile(resolvedRunId, resolvedId)), false);
		assert.equal(fs.existsSync(requestFile(expiredRunId, expiredId)), false);
		assert.equal(fs.existsSync(requestFile(inactiveRunId, inactiveId)), false);
	});

	it("refreshes pending requests before listing or replying", async () => {
		const currentSessionId = `session-${randomUUID()}`;
		const runId = `run-${randomUUID()}`;
		const requestId = writeRequest({ sessionId: currentSessionId, runId });
		const registeredTools = new Map<string, { execute: (_id: string, params: { action: string; replyTo?: string; message?: string }) => Promise<{ content: Array<{ text: string }>; details?: { pending?: unknown[] } }> }>();
		const sent: Array<{ details?: { id?: string } }> = [];
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: {
				getSessionId: () => currentSessionId,
				getSessionFile: () => null,
				getEntries: () => [],
			},
		};
		const pi = {
			getAllTools: () => [...registeredTools.keys()].map((name) => ({ name })),
			registerTool: (tool: { name: string; execute: (_id: string, params: { action: string; replyTo?: string; message?: string }) => Promise<{ content: Array<{ text: string }>; details?: { pending?: unknown[] } }> }) => {
				registeredTools.set(tool.name, tool);
			},
			sendMessage: (message: { details?: { id?: string } }) => { sent.push(message); },
			getSessionName: () => "shared-name",
		};
		const channel = createNativeSupervisorChannel(pi as never, makeState(currentSessionId, ctx));

		try {
			channel.start();
			assert.deepEqual(sent.map((message) => message.details?.id), [requestId]);
			assert.equal(channel.pending.has(requestId), true);

			fs.rmSync(requestFile(runId, requestId), { force: true });
			const pendingResult = await registeredTools.get(NATIVE_SUPERVISOR_TOOL_NAME)!.execute("pending", { action: "pending" });

			assert.match(pendingResult.content[0]!.text, /No pending supervisor requests/);
			assert.deepEqual(pendingResult.details?.pending, []);
			assert.equal(channel.pending.has(requestId), false);
			const replyResult = await registeredTools.get(NATIVE_SUPERVISOR_TOOL_NAME)!.execute("reply", { action: "reply", replyTo: requestId, message: "Too late" });
			assert.match(replyResult.content[0]!.text, /No pending supervisor requests need a reply/);
			assert.deepEqual(replyResult.details, { status: "no_pending", pending: [], nextAction: "pending" });

			const sendResult = await registeredTools.get(NATIVE_SUPERVISOR_TOOL_NAME)!.execute("send", { action: "send", message: "Status update" });
			assert.match(sendResult.content[0]!.text, /child agents initiate asks with contact_supervisor/);
			assert.deepEqual(sendResult.details, { status: "child_initiated_only", pending: [], nextAction: "pending" });
		} finally {
			channel.dispose();
		}
	});

	it("returns pending candidates instead of throwing when a reply is ambiguous", async () => {
		const currentSessionId = `session-${randomUUID()}`;
		const firstId = writeRequest({ sessionId: currentSessionId, runId: `run-${randomUUID()}`, agent: "alpha" });
		const secondId = writeRequest({ sessionId: currentSessionId, runId: `run-${randomUUID()}`, agent: "beta" });
		const registeredTools = new Map<string, { execute: (_id: string, params: { action: string; message?: string }) => Promise<{ content: Array<{ text: string }>; details?: Record<string, unknown> }> }>();
		const ctx = {
			cwd: process.cwd(), hasUI: false,
			sessionManager: { getSessionId: () => currentSessionId, getSessionFile: () => null, getEntries: () => [] },
		};
		const pi = {
			getAllTools: () => [...registeredTools.keys()].map((name) => ({ name })),
			registerTool: (tool: { name: string; execute: (_id: string, params: { action: string; message?: string }) => Promise<{ content: Array<{ text: string }>; details?: Record<string, unknown> }> }) => registeredTools.set(tool.name, tool),
			sendMessage: () => {}, getSessionName: () => "shared-name",
		};
		const channel = createNativeSupervisorChannel(pi as never, makeState(currentSessionId, ctx));
		try {
			channel.start();
			const result = await registeredTools.get(NATIVE_SUPERVISOR_TOOL_NAME)!.execute("reply", { action: "reply", message: "Choose A" });
			assert.match(result.content[0]!.text, /Multiple pending supervisor requests need replies/);
			assert.equal(result.details?.status, "ambiguous");
			assert.deepEqual((result.details?.pending as Array<{ id: string }>).map((request) => request.id).sort(), [firstId, secondId].sort());
		} finally {
			channel.dispose();
		}
	});

	it("includes optional child labels in notices and preserves the unlabeled fallback", async () => {
		const runId = `run-${randomUUID()}`;
		const channelDir = testChannelDir(runId, "worker", 0);
		createdChannels.push(channelDir);
		process.env[SUBAGENT_ORCHESTRATOR_TARGET_ENV] = "shared-name";
		process.env[SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV] = "session-parent";
		process.env[SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV] = channelDir;
		process.env[SUBAGENT_RUN_ID_ENV] = runId;
		process.env[SUBAGENT_CHILD_AGENT_ENV] = "worker";
		process.env[SUBAGENT_CHILD_INDEX_ENV] = "0";
		process.env[SUBAGENT_CHILD_LABEL_ENV] = "pi-mono-wake-cache";
		const registeredTools = new Map<string, { execute: (_id: string, params: { reason: string; message?: string }) => Promise<unknown> | unknown }>();
		const pi = {
			getAllTools: () => [...registeredTools.keys()].map((name) => ({ name })),
			registerTool: (tool: { name: string; execute: (_id: string, params: { reason: string; message?: string }) => Promise<unknown> | unknown }) => { registeredTools.set(tool.name, tool); },
		};
		registerNativeSupervisorClient(pi as never, { includeIntercomFallback: false });
		const result = await registeredTools.get("contact_supervisor")!.execute("contact", { reason: "progress_update", message: "Progress" }) as { details?: { requestId?: string } };
		const requestId = result.details?.requestId;
		assert.equal(typeof requestId, "string");
		const persisted = JSON.parse(fs.readFileSync(requestFile(runId, requestId!), "utf-8")) as { requestId?: string; id?: string; message?: string };
		assert.equal(persisted.requestId, requestId);
		assert.equal(persisted.id, requestId);
		assert.match(persisted.message ?? "", /Child index: 0 \(pi-mono-wake-cache\)/);

		delete process.env[SUBAGENT_CHILD_LABEL_ENV];
		const fallbackResult = await registeredTools.get("contact_supervisor")!.execute("contact", { reason: "progress_update", message: "Still working" }) as { details?: { requestId?: string } };
		const fallbackId = fallbackResult.details?.requestId;
		assert.equal(typeof fallbackId, "string");
		const fallback = JSON.parse(fs.readFileSync(requestFile(runId, fallbackId!), "utf-8")) as { message?: string };
		assert.match(fallback.message ?? "", /^Child index: 0$/m);
		assert.doesNotMatch(fallback.message ?? "", /Child index: 0 \(/);
	});

	it("removes the request file when a child supervisor ask is cancelled", async () => {
		const runId = `run-${randomUUID()}`;
		const channelDir = testChannelDir(runId, "worker", 0);
		createdChannels.push(channelDir);
		process.env[SUBAGENT_ORCHESTRATOR_TARGET_ENV] = "shared-name";
		process.env[SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV] = "session-parent";
		process.env[SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV] = channelDir;
		process.env[SUBAGENT_RUN_ID_ENV] = runId;
		process.env[SUBAGENT_CHILD_AGENT_ENV] = "worker";
		process.env[SUBAGENT_CHILD_INDEX_ENV] = "0";
		const registeredTools = new Map<string, { execute: (_id: string, params: { reason: string; message?: string }, signal?: AbortSignal) => Promise<unknown> | unknown }>();
		const pi = {
			getAllTools: () => [...registeredTools.keys()].map((name) => ({ name })),
			registerTool: (tool: { name: string; execute: (_id: string, params: { reason: string; message?: string }, signal?: AbortSignal) => Promise<unknown> | unknown }) => {
				registeredTools.set(tool.name, tool);
			},
		};
		registerNativeSupervisorClient(pi as never, { includeIntercomFallback: false });
		const controller = new AbortController();
		controller.abort();

		await assert.rejects(
			() => registeredTools.get("contact_supervisor")!.execute("contact", { reason: "need_decision", message: "Need a decision" }, controller.signal),
			/Supervisor request cancelled/,
		);

		assert.deepEqual(fs.readdirSync(path.join(channelDir, "requests")), []);
	});
});
