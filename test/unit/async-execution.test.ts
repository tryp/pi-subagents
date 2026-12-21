import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { buildAsyncRunnerSteps, formatAsyncStartedMessage, initializeAsyncRunWorkspace, resolveAsyncRunnerLogPaths } from "../../src/runs/background/async-execution.ts";
import { listAsyncRuns } from "../../src/runs/background/async-status.ts";
import { clearSessionRunIndexCache, hasSessionRunIndexEntry } from "../../src/runs/background/session-run-index.ts";
import { resolveChildDeadline, resolveTimeout } from "../../src/runs/shared/timeout.ts";
import type { AgentConfig } from "../../src/agents/agents.ts";

const agent = (name: string, toolBudget?: AgentConfig["toolBudget"]): AgentConfig => ({
	name,
	description: `${name} agent`,
	systemPromptMode: "replace",
	inheritProjectContext: false,
	inheritSkills: false,
	systemPrompt: "You are a test agent.",
	source: "project",
	filePath: `${name}.md`,
	...(toolBudget ? { toolBudget } : {}),
});

const ctx = {
	pi: {} as never,
	cwd: process.cwd(),
	currentSessionId: "session-1",
	currentModel: undefined,
	currentModelProvider: undefined,
	modelScope: undefined,
};

describe("async runner execution", () => {
	it("stamps the session id and indexes a new async run workspace", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-workspace-"));
		try {
			const asyncDir = path.join(root, "run-new");
			initializeAsyncRunWorkspace(root, asyncDir, "run-new", "single", "session-1");
			const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")) as { sessionId?: string; state?: string; startupPhase?: string };
			assert.equal(status.sessionId, "session-1");
			assert.equal(status.state, "queued");
			assert.equal(status.startupPhase, "starting");
			assert.equal(hasSessionRunIndexEntry(root, "session-1", "run-new"), true);
			const runs = listAsyncRuns(root, { sessionId: "session-1", states: ["queued", "running"] });
			assert.deepEqual(runs.map((run) => run.id), ["run-new"]);
		} finally {
			clearSessionRunIndexCache(root);
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("preserves each chain child's independent expected worktree binding and explicit exception", () => {
		const result = buildAsyncRunnerSteps("run-worktree-bindings", {
			chain: [
				{ agent: "worker", task: "lane one", expectedWorktreeRoot: "/work/lane-one" },
				{ agent: "worker", task: "lane two", expectedWorktreeRoot: "/work/lane-two", allowCrossProjectWrites: true },
			],
			agents: [agent("worker")],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-async-test"),
			maxSubagentDepth: 2,
		});
		assert.ok("steps" in result, "expected successful step build");
		const first = result.steps[0];
		const second = result.steps[1];
		assert.ok(first && "agent" in first);
		assert.ok(second && "agent" in second);
		assert.equal(first.expectedWorktreeRoot, "/work/lane-one");
		assert.equal(first.allowCrossProjectWrites, undefined);
		assert.equal(second.expectedWorktreeRoot, "/work/lane-two");
		assert.equal(second.allowCrossProjectWrites, true);
	});

	it("refuses a fork step whose cwd is not its assigned worktree", () => {
		const result = buildAsyncRunnerSteps("run-fork-gate", {
			chain: [{ agent: "worker", task: "lane", cwd: "/work/lane-a" }],
			agents: [agent("worker")],
			ctx: { ...ctx, cwd: "/repo" },
			forked: true,
			asyncDir: path.join(process.cwd(), ".tmp-async-test"),
			maxSubagentDepth: 2,
		});
		assert.ok("error" in result, "expected the launch to be refused");
		assert.match(result.error, /Fork context cannot launch with cwd '\/work\/lane-a'/);
		assert.match(result.error, /context: "fresh"/);
	});

	it("refuses a fork step that binds a different tree than it launches in", () => {
		const result = buildAsyncRunnerSteps("run-fork-gate-mismatch", {
			chain: [{ agent: "worker", task: "lane", cwd: "/work/lane-a", expectedWorktreeRoot: "/work/lane-b" }],
			agents: [agent("worker")],
			ctx: { ...ctx, cwd: "/repo" },
			forked: true,
			asyncDir: path.join(process.cwd(), ".tmp-async-test"),
			maxSubagentDepth: 2,
		});
		assert.ok("error" in result, "expected the launch to be refused");
		assert.match(result.error, /Fork context cannot launch with cwd '\/work\/lane-a'/);
	});

	it("accepts a fork step bound to its assigned worktree and a fresh step anywhere", () => {
		const forked = buildAsyncRunnerSteps("run-fork-bound", {
			chain: [{ agent: "worker", task: "lane", cwd: "/work/lane-a", expectedWorktreeRoot: "/work/lane-a" }],
			agents: [agent("worker")],
			ctx: { ...ctx, cwd: "/repo" },
			forked: true,
			asyncDir: path.join(process.cwd(), ".tmp-async-test"),
			maxSubagentDepth: 2,
		});
		assert.ok("steps" in forked, `expected a successful build: ${"error" in forked ? forked.error : ""}`);

		const fresh = buildAsyncRunnerSteps("run-fresh-anywhere", {
			chain: [{ agent: "worker", task: "lane", cwd: "/work/lane-a" }],
			agents: [agent("worker")],
			ctx: { ...ctx, cwd: "/repo" },
			asyncDir: path.join(process.cwd(), ".tmp-async-test"),
			maxSubagentDepth: 2,
		});
		assert.ok("steps" in fresh, `a fresh launch may use any cwd: ${"error" in fresh ? fresh.error : ""}`);
	});

	it("scopes the refusal to the agents that fork", () => {
		const result = buildAsyncRunnerSteps("run-mixed-fork", {
			chain: [{ agent: "scout", task: "read", cwd: "/work/lane-a" }],
			agents: [agent("worker"), agent("scout")],
			ctx: { ...ctx, cwd: "/repo" },
			forked: true,
			forkedAgents: ["worker"],
			asyncDir: path.join(process.cwd(), ".tmp-async-test"),
			maxSubagentDepth: 2,
		});
		assert.ok("steps" in result, `a non-forking agent may run anywhere: ${"error" in result ? result.error : ""}`);
	});

	it("formats interactive yield and headless auto-drain guidance separately", () => {
		const interactive = formatAsyncStartedMessage("Async: worker [interactive]", true);
		assert.match(interactive, /interactive session[\s\S]*return control/i);
		// The guidance must still discourage waiting-when-not-needed, and must now say
		// that a wait returns early by default, which is what makes acting on a
		// partial batch the recommended move.
		assert.match(interactive, /do NOT run sleep\/polling loops while you wait/i);
		assert.match(interactive, /returns the first finished child by default/i);
		assert.match(interactive, /all-terminal/i);
		assert.doesNotMatch(interactive, /auto-drains current-session background work/i);

		const headless = formatAsyncStartedMessage("Async: worker [headless]", false);
		assert.match(headless, /non-interactive run.*auto-drains current-session background work at agent_end/i);
		assert.match(headless, /call subagent_wait\(\).*results before it ends/i);
		assert.match(headless, /first finished child by default/i);
		assert.doesNotMatch(headless, /By default, return control to the user/i);
	});

	it("warns that detached results cannot reach a single-shot print session", () => {
		const originalArgv = process.argv;
		process.argv = [...originalArgv, "-p"];
		try {
			const message = formatAsyncStartedMessage("Async: worker [print]", true);
			assert.match(message, /result cannot be delivered to this single-shot print session before it exits/i);
			assert.match(message, /run artifacts and status remain on disk/i);
			assert.doesNotMatch(message, /auto-drains current-session background work/i);
		} finally {
			process.argv = originalArgv;
		}
	});

	it("places detached runner stdio logs in the async run directory", () => {
		const asyncDir = path.join("tmp", "async-run");
		assert.deepEqual(resolveAsyncRunnerLogPaths({ asyncDir }), {
			stdoutPath: path.join(asyncDir, "runner.stdout.log"),
			stderrPath: path.join(asyncDir, "runner.stderr.log"),
		});
	});

	it("omits runner log paths when asyncDir is unavailable", () => {
		assert.equal(resolveAsyncRunnerLogPaths({}), undefined);
	});

	it("resolves async step tool budgets with step over run over agent over config precedence", () => {
		const result = buildAsyncRunnerSteps("run-1", {
			chain: [
				{ agent: "worker", task: "agent beats config" },
				{ agent: "worker", task: "step beats run", toolBudget: { hard: 2, block: ["grep"] } },
			],
			agents: [agent("worker", { hard: 4, block: ["read"] })],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-async-test"),
			maxSubagentDepth: 2,
			waitToolEnabled: false,
			toolBudget: { hard: 3, block: ["find"] },
			configToolBudget: { hard: 5, block: ["ls"] },
		});

		assert.ok("steps" in result, "expected successful step build");
		const first = result.steps[0];
		const second = result.steps[1];
		assert.ok(first && "agent" in first);
		assert.ok(second && "agent" in second);
		assert.deepEqual(first.toolBudget, { hard: 3, block: ["find"] });
		assert.equal(first.waitToolEnabled, false);
		assert.deepEqual(second.toolBudget, { hard: 2, block: ["grep"] });
	});

	it("uses agent tool budget before config default when no run override exists", () => {
		const result = buildAsyncRunnerSteps("run-2", {
			chain: [{ agent: "worker", task: "agent beats config" }],
			agents: [agent("worker", { hard: 4, block: ["read"] })],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-async-test"),
			maxSubagentDepth: 2,
			configToolBudget: { hard: 5, block: ["ls"] },
		});

		assert.ok("steps" in result, "expected successful step build");
		const step = result.steps[0];
		assert.ok(step && "agent" in step);
		assert.deepEqual(step.toolBudget, { hard: 4, block: ["read"] });
	});

	it("validates timeout consistently", () => {
		assert.deepEqual(resolveTimeout({ timeoutMs: 25 }), { timeoutMs: 25 });
		assert.match(resolveTimeout({ timeoutMs: 0 }, "tasks[0]").error ?? "", /positive integer/);
	});

	it("preserves distinct per-task deadlines in one parallel runner", () => {
		const first = resolveChildDeadline(undefined, undefined, 25);
		const second = resolveChildDeadline(undefined, undefined, 75);
		assert.ok(first.deadlineAt !== undefined && second.deadlineAt !== undefined);
		assert.ok(first.deadlineAt < second.deadlineAt, "each parallel child gets its own deadline");

		const result = buildAsyncRunnerSteps("run-timeouts", {
			chain: [{
				parallel: [
					{ agent: "worker", task: "short", timeoutMs: 25 },
					{ agent: "worker", task: "long", timeoutMs: 75 },
				],
			}],
			agents: [agent("worker")],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-async-test"),
			maxSubagentDepth: 2,
			waitToolEnabled: false,
		});
		assert.ok("steps" in result, "expected successful step build");
		const firstStep = result.steps[0];
		assert.ok(firstStep && "parallel" in firstStep && Array.isArray(firstStep.parallel));
		assert.deepEqual(firstStep.parallel.map((step) => step.timeoutMs), [25, 75]);
	});

	it("uses config default when no step, run, or agent budget exists", () => {
		const result = buildAsyncRunnerSteps("run-3", {
			chain: [{ agent: "worker", task: "config default" }],
			agents: [agent("worker")],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-async-test"),
			maxSubagentDepth: 2,
			configToolBudget: { hard: 5, block: ["ls"] },
		});

		assert.ok("steps" in result, "expected successful step build");
		const step = result.steps[0];
		assert.ok(step && "agent" in step);
		assert.deepEqual(step.toolBudget, { hard: 5, block: ["ls"] });
	});
});
