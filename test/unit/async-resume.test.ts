import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { buildRevivedAsyncTask, readAsyncRecoveryDescriptor, resolveAsyncResumeTarget } from "../../src/runs/background/async-resume.ts";
import { acceptanceInputFromResolved, resolveEffectiveAcceptance, validateAcceptanceInput, validateResolvedAcceptanceConfig } from "../../src/runs/shared/acceptance.ts";
import type { AcceptanceInput, SteeringRecoveryDescriptor } from "../../src/shared/types.ts";

function writeJson(filePath: string, value: object): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf-8");
}

function writeRecoveryDescriptor(root: string, acceptance: SteeringRecoveryDescriptor["acceptance"]): string {
	const asyncDir = path.join(root, "run");
	const descriptorPath = path.join(asyncDir, "recovery-descriptor.json");
	const descriptor: SteeringRecoveryDescriptor = {
		version: 1,
		sourceRunId: "run",
		agent: "worker",
		cwd: root,
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritSkills: false,
		outputMode: "inline",
		maxSubagentDepth: 2,
		share: false,
		...(acceptance ? { acceptance } : {}),
	};
	writeJson(descriptorPath, descriptor);
	return asyncDir;
}

describe("async recovery descriptor acceptance", () => {
	it("round-trips a persisted resolved acceptance (regression for explicit/inferredReason rejection)", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-acceptance-"));
		try {
			const resolved = resolveEffectiveAcceptance({
				explicit: "checked",
				agentName: "worker",
				task: "Implement the migration",
				mode: "single",
				async: true,
			});
			const asyncDir = writeRecoveryDescriptor(root, resolved);

			assert.deepEqual(readAsyncRecoveryDescriptor(asyncDir)?.acceptance, JSON.parse(JSON.stringify(resolved)));
			assert.equal(resolved.level, "reviewed", "explicit checked under a risk-inferred reviewed level must stay the resolved-only reviewed level");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("round-trips the writer's resolved acceptance shape across input and inference cases", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-acceptance-matrix-"));
		const inputs: Array<{ label: string; input: AcceptanceInput | undefined; task?: string; async?: boolean }> = [
			{ label: "undefined", input: undefined },
			{ label: "auto", input: "auto" },
			{ label: "checked", input: "checked" },
			{ label: "verified", input: "verified" },
			{ label: "none with reason", input: { level: "none", reason: "disabled by parent" } },
			{ label: "false", input: false },
			{ label: "bare none shorthand", input: "none" },
			{
				label: "full config",
				input: {
					level: "checked",
					criteria: [{ id: "tests", must: "Tests pass", evidence: ["validation-output"], severity: "required" }],
					evidence: ["tests-added", "validation-output"],
					review: { agent: "reviewer", required: true },
					verify: [{ id: "unit", command: "npm test", timeoutMs: 1000 }],
					stopRules: ["Do not widen scope"],
				},
			},
			{ label: "inferred keyword review", input: undefined, task: "Implement the migration", async: true },
		];
		try {
			for (const { label, input, task, async } of inputs) {
				const resolved = resolveEffectiveAcceptance({
					explicit: input,
					agentName: "worker",
					task: task ?? "Explore the repository",
					mode: "single",
					async,
				});
				const caseRoot = path.join(root, label.replaceAll(" ", "-"));
				const asyncDir = writeRecoveryDescriptor(caseRoot, resolved);
				const recovered = readAsyncRecoveryDescriptor(asyncDir)?.acceptance;
				assert.deepEqual(recovered, JSON.parse(JSON.stringify(resolved)), label);
				assert.equal(recovered?.level, resolved.level, `${label} effective level`);
				if (label === "inferred keyword review") assert.equal(recovered?.level, "reviewed");
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("enforces that a resolved reason came from explicit acceptance input", () => {
		const cases: Array<{ label: string; input: AcceptanceInput | undefined }> = [
			{ label: "deprecated false shorthand", input: false },
			{ label: "none with reason", input: { level: "none", reason: "disabled by caller" } },
		];
		for (const { label, input } of cases) {
			const resolved = resolveEffectiveAcceptance({ explicit: input, agentName: "worker", task: "Explore", mode: "single" });
			assert.equal(resolved.explicit, true, `${label} must retain explicit provenance`);
			assert.ok(resolved.reason, `${label} must carry its caller-provided reason`);
			assert.deepEqual(validateResolvedAcceptanceConfig(resolved), [], `${label} resolver output is valid`);
		}

		const resolved = resolveEffectiveAcceptance({ explicit: { level: "none", reason: "disabled by caller" }, agentName: "worker", task: "Explore", mode: "single" });
		assert.match(
			validateResolvedAcceptanceConfig({ ...resolved, explicit: false }).join(" "),
			/reason is only valid on an explicitly requested acceptance config/,
		);
	});

	it("accepts normalized criteria emitted by the real resolver", () => {
		const resolved = resolveEffectiveAcceptance({
			explicit: { level: "checked", criteria: ["Tests pass"] },
			agentName: "worker",
			task: "Explore",
			mode: "single",
		});
		assert.deepEqual(resolved.criteria, [{
			id: "criterion-1",
			must: "Tests pass",
			evidence: resolved.evidence,
			severity: "required",
		}]);
		assert.deepEqual(validateResolvedAcceptanceConfig(resolved), []);
	});

	it("rejects string criteria in a resolved acceptance config", () => {
		const resolved = resolveEffectiveAcceptance({ agentName: "worker", task: "Explore", mode: "single" });
		assert.match(
			validateResolvedAcceptanceConfig({ ...resolved, criteria: ["criterion"] }).join(" "),
			/criteria\[0\] must be a resolved acceptance criterion object/,
		);
	});

	it("rejects resolved criterion objects without severity", () => {
		const resolved = resolveEffectiveAcceptance({
			explicit: { level: "checked", criteria: ["Tests pass"] },
			agentName: "worker",
			task: "Explore",
			mode: "single",
		});
		const criterion = resolved.criteria[0];
		assert.ok(criterion);
		const withoutSeverity: Record<string, unknown> = { ...criterion };
		delete withoutSeverity.severity;
		assert.match(
			validateResolvedAcceptanceConfig({ ...resolved, criteria: [withoutSeverity] }).join(" "),
			/criteria\[0\]\.severity must be required or recommended/,
		);
	});

	it("rejects resolved criterion objects without evidence", () => {
		const resolved = resolveEffectiveAcceptance({
			explicit: { level: "checked", criteria: ["Tests pass"] },
			agentName: "worker",
			task: "Explore",
			mode: "single",
		});
		const criterion = resolved.criteria[0];
		assert.ok(criterion);
		const withoutEvidence: Record<string, unknown> = { ...criterion };
		delete withoutEvidence.evidence;
		assert.match(
			validateResolvedAcceptanceConfig({ ...resolved, criteria: [withoutEvidence] }).join(" "),
			/criteria\[0\]\.evidence must be an array of supported evidence kinds/,
		);
	});

	it("rejects malformed resolved acceptance in recovery descriptors", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-acceptance-invalid-"));
		try {
			const valid = resolveEffectiveAcceptance({ agentName: "worker", task: "Explore", mode: "single" });
			const corruptions: Array<{ label: string; mutate: (acceptance: Record<string, unknown>) => void; message: RegExp }> = [
				{ label: "unknown key", mutate: (acceptance) => { acceptance.surprise = true; }, message: /surprise is not supported/ },
				{ label: "bad level", mutate: (acceptance) => { acceptance.level = "unexpected"; }, message: /level must be one of/ },
				{ label: "non-boolean explicit", mutate: (acceptance) => { acceptance.explicit = "yes"; }, message: /explicit must be a boolean/ },
				{ label: "non-array inferredReason", mutate: (acceptance) => { acceptance.inferredReason = "worker"; }, message: /inferredReason must be an array/ },
			];
			for (const { label, mutate, message } of corruptions) {
				const caseRoot = path.join(root, label.replaceAll(" ", "-"));
				const asyncDir = writeRecoveryDescriptor(caseRoot, valid);
				const descriptorPath = path.join(asyncDir, "recovery-descriptor.json");
				const descriptor = JSON.parse(fs.readFileSync(descriptorPath, "utf-8")) as Record<string, unknown>;
				const acceptance = descriptor.acceptance as Record<string, unknown>;
				mutate(acceptance);
				writeJson(descriptorPath, descriptor);
				assert.throws(() => readAsyncRecoveryDescriptor(asyncDir), message, label);
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("validates persisted resolved rlimits instead of only allowlisting the field", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-rlimits-"));
		try {
			const asyncDir = writeRecoveryDescriptor(root, resolveEffectiveAcceptance({ agentName: "worker", task: "Explore", mode: "single" }));
			const descriptorPath = path.join(asyncDir, "recovery-descriptor.json");
			const descriptor = JSON.parse(fs.readFileSync(descriptorPath, "utf-8")) as Record<string, unknown>;
			descriptor.rlimits = { openFiles: 64, coreSizeMb: 0 };
			writeJson(descriptorPath, descriptor);
			assert.deepEqual(readAsyncRecoveryDescriptor(asyncDir)?.rlimits, { openFiles: 64, coreSizeMb: 0 });

			descriptor.rlimits = { openFiles: 63 };
			writeJson(descriptorPath, descriptor);
			assert.throws(() => readAsyncRecoveryDescriptor(asyncDir), /rlimits.openFiles must be >= 64/);

			descriptor.rlimits = { openFiles: 64, mystery: true };
			writeJson(descriptorPath, descriptor);
			assert.throws(() => readAsyncRecoveryDescriptor(asyncDir), /rlimits.mystery is not supported/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("converts resolved acceptance back to its input-compatible execution form", () => {
		// A keyword-risky task, so the inference lands at `reviewed` and the
		// round-trip covers the level an input cannot name directly.
		const resolved = resolveEffectiveAcceptance({ agentName: "worker", task: "Implement the migration", mode: "single", async: true });
		assert.equal(resolved.level, "reviewed");
		const input = acceptanceInputFromResolved(resolved);
		assert.equal(input.level, resolved.level);
		assert.deepEqual(input.criteria, resolved.criteria);
		assert.deepEqual(input.evidence, resolved.evidence);
		assert.equal(Object.hasOwn(input, "explicit"), false);
		assert.equal(Object.hasOwn(input, "inferredReason"), false);
		assert.equal(resolveEffectiveAcceptance({ explicit: input, agentName: "worker", task: "Implement the migration", mode: "single", async: true }).level, resolved.level);
	});

	it("keeps resolved-only fields and reviewed level invalid for genuine input", () => {
		assert.match(validateAcceptanceInput({ level: "checked", explicit: true }).join(" "), /explicit is not supported/);
		assert.match(validateAcceptanceInput({ level: "checked", inferredReason: ["writer"] }).join(" "), /inferredReason is not supported/);
		assert.match(validateAcceptanceInput({ level: "reviewed" }).join(" "), /cannot be requested explicitly/);
	});
});

describe("async resume lookup", () => {
	it("resolves a completed single-child run from persisted status", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const sessionFile = path.join(root, "session.jsonl");
			fs.writeFileSync(sessionFile, "", "utf-8");
			writeJson(path.join(asyncRoot, "run-abc", "status.json"), {
				runId: "run-abc",
				mode: "single",
				state: "complete",
				startedAt: 100,
				endedAt: 200,
				lastUpdate: 200,
				cwd: root,
				sessionFile,
				steps: [{ agent: "worker", status: "complete" }],
			});

			const target = resolveAsyncResumeTarget({ id: "run-a" }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") });

			assert.equal(target.kind, "revive");
			assert.equal(target.runId, "run-abc");
			assert.equal(target.agent, "worker");
			assert.equal(target.sessionFile, sessionFile);
			assert.equal(target.cwd, root);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("carries the persisted worktree binding into a revived forked child's target", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-binding-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const asyncDir = path.join(asyncRoot, "run-bound");
			const resultsDir = path.join(root, "results");
			const worktree = path.join(root, "repo", "tmp", "agent-worktrees", "lane-a");
			fs.mkdirSync(worktree, { recursive: true });
			const sessionFile = path.join(root, "fork-child.jsonl");
			fs.writeFileSync(sessionFile, `${JSON.stringify({
				type: "session", version: 3, id: "fork-child", timestamp: "2026-12-06T00:00:00.000Z",
				cwd: worktree, parentSession: path.join(root, "parent.jsonl"),
			})}\n`, "utf-8");
			writeJson(path.join(asyncDir, "status.json"), {
				runId: "run-bound", mode: "single", state: "paused", startedAt: 100, lastUpdate: 200, cwd: worktree,
				steps: [{ agent: "worker", status: "paused", sessionFile }],
			});
			writeJson(path.join(asyncDir, "recovery-descriptor.json"), {
				version: 1, sourceRunId: "run-bound", agent: "worker", cwd: worktree, systemPromptMode: "replace",
				inheritProjectContext: false, inheritSkills: false, outputMode: "inline", maxSubagentDepth: 2, share: false,
				sessionFile, worktreeRoot: worktree, allowCrossProjectWrites: true,
			});

			const target = resolveAsyncResumeTarget({ id: "run-bound" }, { asyncDirRoot: asyncRoot, resultsDir });

			assert.equal(target.kind, "revive");
			// Without these a resume of a bound fork is refused by the runner: the
			// descriptor is the only place revive can learn the binding.
			assert.equal(target.recoveryDescriptor?.worktreeRoot, worktree);
			assert.equal(target.recoveryDescriptor?.allowCrossProjectWrites, true);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects a descriptor whose worktree binding is not a usable path", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-binding-bad-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const asyncDir = path.join(asyncRoot, "run-bad-binding");
			const resultsDir = path.join(root, "results");
			const sessionFile = path.join(root, "session.jsonl");
			fs.writeFileSync(sessionFile, "", "utf-8");
			writeJson(path.join(asyncDir, "status.json"), {
				runId: "run-bad-binding", mode: "single", state: "paused", startedAt: 100, lastUpdate: 200, cwd: root,
				steps: [{ agent: "worker", status: "paused", sessionFile }],
			});
			const descriptor = {
				version: 1, sourceRunId: "run-bad-binding", agent: "worker", cwd: root, systemPromptMode: "replace",
				inheritProjectContext: false, inheritSkills: false, outputMode: "inline", maxSubagentDepth: 2, share: false,
			};
			writeJson(path.join(asyncDir, "recovery-descriptor.json"), { ...descriptor, worktreeRoot: "   " });
			assert.throws(() => resolveAsyncResumeTarget({ id: "run-bad-binding" }, { asyncDirRoot: asyncRoot, resultsDir }), /worktreeRoot must be a non-empty string/);

			writeJson(path.join(asyncDir, "recovery-descriptor.json"), { ...descriptor, allowCrossProjectWrites: "yes" });
			assert.throws(() => resolveAsyncResumeTarget({ id: "run-bad-binding" }, { asyncDirRoot: asyncRoot, resultsDir }), /allowCrossProjectWrites must be a boolean/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects unknown, cross-run, and wrong-agent recovery descriptors", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-descriptor-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const asyncDir = path.join(asyncRoot, "run-descriptor");
			const resultsDir = path.join(root, "results");
			const sessionFile = path.join(root, "session.jsonl");
			fs.writeFileSync(sessionFile, "", "utf-8");
			writeJson(path.join(asyncDir, "status.json"), {
				runId: "run-descriptor", mode: "single", state: "paused", startedAt: 100, lastUpdate: 200, cwd: root,
				steps: [{ agent: "worker", status: "paused", sessionFile }],
			});
			const descriptor = {
				version: 1, sourceRunId: "run-descriptor", agent: "worker", cwd: root, systemPromptMode: "replace",
				inheritProjectContext: false, inheritSkills: false, outputMode: "inline", maxSubagentDepth: 2, share: false,
			};
			writeJson(path.join(asyncDir, "recovery-descriptor.json"), { ...descriptor, token: "must-not-be-accepted" });
			assert.throws(() => resolveAsyncResumeTarget({ id: "run-descriptor" }, { asyncDirRoot: asyncRoot, resultsDir }), /unknown field 'token'/);

			writeJson(path.join(asyncDir, "recovery-descriptor.json"), { ...descriptor, sourceRunId: "another-run" });
			assert.throws(() => resolveAsyncResumeTarget({ id: "run-descriptor" }, { asyncDirRoot: asyncRoot, resultsDir }), /different source run/);

			writeJson(path.join(asyncDir, "recovery-descriptor.json"), { ...descriptor, agent: "another-agent" });
			assert.throws(() => resolveAsyncResumeTarget({ id: "run-descriptor" }, { asyncDirRoot: asyncRoot, resultsDir }), /not 'worker'/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects stopped runs instead of reviving them", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-stopped-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const sessionFile = path.join(root, "session.jsonl");
			fs.writeFileSync(sessionFile, "", "utf-8");
			writeJson(path.join(asyncRoot, "run-stopped", "status.json"), {
				runId: "run-stopped",
				mode: "single",
				state: "stopped",
				stopped: true,
				startedAt: 100,
				endedAt: 200,
				lastUpdate: 200,
				cwd: root,
				sessionFile,
				steps: [{ agent: "worker", status: "stopped", stopped: true, sessionFile }],
			});

			assert.throws(
				() => resolveAsyncResumeTarget({ id: "run-stopped" }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") }),
				/stopped and cannot be resumed/,
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects ambiguous run id prefixes", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-ambiguous-"));
		try {
			const asyncRoot = path.join(root, "runs");
			writeJson(path.join(asyncRoot, "run-aa", "status.json"), {
				runId: "run-aa",
				mode: "single",
				state: "running",
				startedAt: 100,
				steps: [{ agent: "scout", status: "running" }],
			});
			writeJson(path.join(asyncRoot, "run-ab", "status.json"), {
				runId: "run-ab",
				mode: "single",
				state: "running",
				startedAt: 100,
				steps: [{ agent: "worker", status: "running" }],
			});

			assert.throws(
				() => resolveAsyncResumeTarget({ id: "run-a" }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") }),
				/Ambiguous async run id prefix 'run-a' matched: run-aa, run-ab/,
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects path-like ids and directories outside the async root", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-paths-"));
		try {
			const asyncRoot = path.join(root, "runs");
			assert.throws(
				() => resolveAsyncResumeTarget({ id: "../run" }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") }),
				/id must be an async run id or prefix, not a path/,
			);
			assert.throws(
				() => resolveAsyncResumeTarget({ dir: path.join(root, "outside") }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") }),
				/Async run directory must be inside/,
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects non-jsonl session files before reviving", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-session-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const sessionFile = path.join(root, "session.txt");
			fs.writeFileSync(sessionFile, "", "utf-8");
			writeJson(path.join(asyncRoot, "run-session", "status.json"), {
				runId: "run-session",
				mode: "single",
				state: "complete",
				startedAt: 100,
				lastUpdate: 200,
				sessionFile,
				steps: [{ agent: "worker", status: "complete" }],
			});

			assert.throws(
				() => resolveAsyncResumeTarget({ id: "run-session" }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") }),
				/session file must be a \.jsonl file/,
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects malformed result metadata before using session fields", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-malformed-result-"));
		try {
			const resultsDir = path.join(root, "results");
			writeJson(path.join(resultsDir, "run-result.json"), {
				id: "run-result",
				agent: "worker",
				success: true,
				state: "complete",
				results: [{ agent: "worker", sessionFile: { path: "session.jsonl" } }],
			});

			assert.throws(
				() => resolveAsyncResumeTarget({ id: "run-result" }, { asyncDirRoot: path.join(root, "runs"), resultsDir }),
				/results\[0\].sessionFile must be a string/,
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects malformed result model metadata", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-malformed-result-model-"));
		try {
			const resultsDir = path.join(root, "results");
			writeJson(path.join(resultsDir, "run-result-model.json"), {
				id: "run-result-model",
				agent: "worker",
				success: true,
				state: "complete",
				results: [{ agent: "worker", model: { id: "bad" } }],
			});

			assert.throws(
				() => resolveAsyncResumeTarget({ id: "run-result-model" }, { asyncDirRoot: path.join(root, "runs"), resultsDir }, { requireSessionFile: false }),
				/results\[0\].model must be a string/,
			);

			writeJson(path.join(resultsDir, "run-result-model.json"), {
				id: "run-result-model",
				agent: "worker",
				success: true,
				state: "complete",
				results: [{ agent: "worker", thinking: { level: "high" } }],
			});

			assert.throws(
				() => resolveAsyncResumeTarget({ id: "run-result-model" }, { asyncDirRoot: path.join(root, "runs"), resultsDir }, { requireSessionFile: false }),
				/results\[0\].thinking must be a string/,
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects malformed status session ids", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-malformed-session-id-"));
		try {
			const asyncRoot = path.join(root, "runs");
			writeJson(path.join(asyncRoot, "run-session-id", "status.json"), {
				runId: "run-session-id",
				sessionId: { value: "session" },
				mode: "single",
				state: "running",
				startedAt: 100,
				steps: [{ agent: "worker", status: "running" }],
			});

			assert.throws(
				() => resolveAsyncResumeTarget({ id: "run-session-id" }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") }),
				/sessionId must be a string/,
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects malformed status model metadata", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-malformed-status-model-"));
		try {
			const asyncRoot = path.join(root, "runs");
			writeJson(path.join(asyncRoot, "run-status-model", "status.json"), {
				runId: "run-status-model",
				mode: "single",
				state: "running",
				startedAt: 100,
				steps: [{ agent: "worker", status: "running", model: { id: "bad" } }],
			});

			assert.throws(
				() => resolveAsyncResumeTarget({ id: "run-status-model" }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") }),
				/steps\[0\].model must be a string/,
			);

			writeJson(path.join(asyncRoot, "run-status-model", "status.json"), {
				runId: "run-status-model",
				mode: "single",
				state: "running",
				startedAt: 100,
				steps: [{ agent: "worker", status: "running", thinking: { level: "high" } }],
			});

			assert.throws(
				() => resolveAsyncResumeTarget({ id: "run-status-model" }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") }),
				/steps\[0\].thinking must be a string/,
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns live child metadata for a running child", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-live-"));
		try {
			const asyncRoot = path.join(root, "runs");
			writeJson(path.join(asyncRoot, "run-live", "status.json"), {
				runId: "run-live",
				mode: "single",
				state: "running",
				startedAt: 100,
				lastUpdate: 100,
				steps: [{ agent: "scout", status: "running", model: "openai/gpt-4.1", thinking: "off" }],
			});

			const target = resolveAsyncResumeTarget({ id: "run-live" }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") });

			assert.equal(target.kind, "live");
			assert.equal(target.model, "openai/gpt-4.1");
			assert.equal(target.thinking, "off");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("enforces current-session ownership for status and result-only runs", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-ownership-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const resultsDir = path.join(root, "results");
			writeJson(path.join(asyncRoot, "owned", "status.json"), {
				runId: "owned",
				sessionId: "session-a",
				mode: "single",
				state: "running",
				startedAt: 100,
				steps: [{ agent: "worker", status: "running" }],
			});
			writeJson(path.join(asyncRoot, "sessionless", "status.json"), {
				runId: "sessionless",
				mode: "single",
				state: "running",
				startedAt: 100,
				steps: [{ agent: "worker", status: "running" }],
			});
			writeJson(path.join(resultsDir, "result-only.json"), {
				id: "result-only",
				sessionId: "session-a",
				agent: "worker",
				state: "complete",
				success: true,
			});
			writeJson(path.join(asyncRoot, "mixed", "status.json"), {
				runId: "mixed",
				sessionId: "session-a",
				mode: "single",
				state: "complete",
				startedAt: 100,
				steps: [{ agent: "worker", status: "complete" }],
			});
			writeJson(path.join(resultsDir, "mixed.json"), {
				id: "mixed",
				agent: "worker",
				state: "complete",
				success: true,
			});
			writeJson(path.join(asyncRoot, "mixed-reverse", "status.json"), {
				runId: "mixed-reverse",
				mode: "single",
				state: "complete",
				startedAt: 100,
				steps: [{ agent: "worker", status: "complete" }],
			});
			writeJson(path.join(resultsDir, "mixed-reverse.json"), {
				id: "mixed-reverse",
				sessionId: "session-a",
				agent: "worker",
				state: "complete",
				success: true,
			});

			assert.equal(resolveAsyncResumeTarget({ id: "owned" }, { asyncDirRoot: asyncRoot, resultsDir }, { sessionId: "session-a" }).kind, "live");
			assert.throws(
				() => resolveAsyncResumeTarget({ id: "owned" }, { asyncDirRoot: asyncRoot, resultsDir }, { sessionId: "session-b" }),
				/not found in the active session/,
			);
			assert.throws(
				() => resolveAsyncResumeTarget({ id: "sessionless" }, { asyncDirRoot: asyncRoot, resultsDir }, { sessionId: "session-a" }),
				/not found in the active session/,
			);
			assert.equal(resolveAsyncResumeTarget({ id: "result-only" }, { asyncDirRoot: asyncRoot, resultsDir }, { requireSessionFile: false, sessionId: "session-a" }).kind, "revive");
			assert.throws(
				() => resolveAsyncResumeTarget({ id: "result-only" }, { asyncDirRoot: asyncRoot, resultsDir }, { requireSessionFile: false, sessionId: "session-b" }),
				/not found in the active session/,
			);
			assert.throws(
				() => resolveAsyncResumeTarget({ id: "mixed" }, { asyncDirRoot: asyncRoot, resultsDir }, { requireSessionFile: false, sessionId: "session-a" }),
				/not found in the active session/,
			);
			assert.throws(
				() => resolveAsyncResumeTarget({ id: "mixed-reverse" }, { asyncDirRoot: asyncRoot, resultsDir }, { requireSessionFile: false, sessionId: "session-a" }),
				/not found in the active session/,
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("revives a completed child by index while a sibling async child is still running", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-partial-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const sessionFile = path.join(root, "done.jsonl");
			fs.writeFileSync(sessionFile, "", "utf-8");
			writeJson(path.join(asyncRoot, "run-partial", "status.json"), {
				runId: "run-partial",
				mode: "parallel",
				state: "running",
				startedAt: 100,
				lastUpdate: 200,
				steps: [
					{ agent: "done", status: "complete", sessionFile },
					{ agent: "active", status: "running" },
				],
			});

			const target = resolveAsyncResumeTarget({ id: "run-partial", index: 0 }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") });
			assert.equal(target.kind, "revive");
			assert.equal(target.agent, "done");
			assert.equal(target.sessionFile, sessionFile);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects pending indexed children in still-running async runs", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-pending-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const sessionFile = path.join(root, "pending.jsonl");
			fs.writeFileSync(sessionFile, "", "utf-8");
			writeJson(path.join(asyncRoot, "run-pending", "status.json"), {
				runId: "run-pending",
				mode: "chain",
				state: "running",
				startedAt: 100,
				lastUpdate: 200,
				steps: [
					{ agent: "active", status: "running" },
					{ agent: "later", status: "pending", sessionFile },
				],
			});

			assert.throws(
				() => resolveAsyncResumeTarget({ id: "run-pending", index: 1 }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") }),
				/pending and has not started yet/,
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("resolves a completed multi-child run when an index and per-child session file are available", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-multi-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const firstSession = path.join(root, "a.jsonl");
			const secondSession = path.join(root, "b.jsonl");
			fs.writeFileSync(firstSession, "", "utf-8");
			fs.writeFileSync(secondSession, "", "utf-8");
			writeJson(path.join(asyncRoot, "run-multi", "status.json"), {
				runId: "run-multi",
				mode: "chain",
				state: "complete",
				startedAt: 100,
				lastUpdate: 200,
				steps: [
					{ agent: "a", status: "complete", sessionFile: firstSession },
					{ agent: "b", status: "complete", sessionFile: secondSession, model: "anthropic/claude-sonnet-4", thinking: "high" },
				],
			});

			assert.throws(
				() => resolveAsyncResumeTarget({ id: "run-multi" }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") }),
				/Provide index to choose one/,
			);
			const target = resolveAsyncResumeTarget({ id: "run-multi", index: 1 }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") });
			assert.equal(target.kind, "revive");
			assert.equal(target.agent, "b");
			assert.equal(target.index, 1);
			assert.equal(target.sessionFile, secondSession);
			assert.equal(target.model, "anthropic/claude-sonnet-4");
			assert.equal(target.thinking, "high");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("resolves a completed result-only child with per-child model metadata", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-result-only-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const resultsDir = path.join(root, "results");
			const firstSession = path.join(root, "a.jsonl");
			const secondSession = path.join(root, "b.jsonl");
			fs.writeFileSync(firstSession, "", "utf-8");
			fs.writeFileSync(secondSession, "", "utf-8");
			writeJson(path.join(resultsDir, "run-result-only.json"), {
				id: "run-result-only",
				mode: "parallel",
				success: true,
				state: "complete",
				cwd: root,
				results: [
					{ agent: "a", success: true, sessionFile: firstSession, model: "openai/gpt-4.1" },
					{ agent: "b", success: true, sessionFile: secondSession, model: "anthropic/claude-sonnet-4", thinking: "high" },
				],
			});

			assert.throws(
				() => resolveAsyncResumeTarget({ id: "run-result-only" }, { asyncDirRoot: asyncRoot, resultsDir }),
				/Provide index to choose one/,
			);
			const target = resolveAsyncResumeTarget({ id: "run-result-only", index: 1 }, { asyncDirRoot: asyncRoot, resultsDir });
			assert.equal(target.kind, "revive");
			assert.equal(target.agent, "b");
			assert.equal(target.index, 1);
			assert.equal(target.cwd, root);
			assert.equal(target.sessionFile, secondSession);
			assert.equal(target.model, "anthropic/claude-sonnet-4");
			assert.equal(target.thinking, "high");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("frames the revived follow-up with original run context", () => {
		const task = buildRevivedAsyncTask({
			kind: "revive",
			runId: "run-old",
			state: "complete",
			agent: "worker",
			index: 0,
			sessionFile: "/tmp/session.jsonl",
		}, "What changed?");

		assert.match(task, /Original run: run-old/);
		assert.doesNotMatch(task, /async subagent conversation/);
		assert.match(task, /Original agent: worker/);
		assert.match(task, /Original session file: \/tmp\/session\.jsonl/);
		assert.match(task, /Follow-up:\nWhat changed\?/);
	});
});

describe("async resume restores the spawned model fallback chain", () => {
	const rootSetup = () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-resume-candidates-"));
		const asyncRoot = path.join(root, "runs");
		const sessionFile = path.join(root, "child.jsonl");
		fs.writeFileSync(sessionFile, "", "utf-8");
		return { root, asyncRoot, sessionFile };
	};

	it("restores attemptedModels with the used model first, original order after", () => {
		const { root, asyncRoot, sessionFile } = rootSetup();
		try {
			writeJson(path.join(asyncRoot, "run-candidates", "status.json"), {
				runId: "run-candidates",
				mode: "single",
				state: "failed",
				startedAt: 100,
				lastUpdate: 200,
				steps: [{
					agent: "worker",
					status: "failed",
					sessionFile,
					// The primary failed; the child ran (and failed) on the first fallback.
					model: "zai/glm-5.3-flash",
					attemptedModels: ["openai-codex/gpt-6-luna", "zai/glm-5.3-flash", "openai-codex/gpt-6.1-terra"],
				}],
			});

			const target = resolveAsyncResumeTarget({ id: "run-candidates" }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") });
			assert.equal(target.kind, "revive");
			assert.equal(target.model, "zai/glm-5.3-flash");
			// The revived child must not re-try a primary that already failed: the
			// used model leads, and the rest of the spawned chain follows in order.
			assert.deepEqual(target.modelCandidates, ["zai/glm-5.3-flash", "openai-codex/gpt-6-luna", "openai-codex/gpt-6.1-terra"]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("falls back to the result file's attemptedModels when the status has none", () => {
		const { root, asyncRoot, sessionFile } = rootSetup();
		try {
			writeJson(path.join(asyncRoot, "run-result-candidates", "status.json"), {
				runId: "run-result-candidates",
				mode: "parallel",
				state: "complete",
				startedAt: 100,
				lastUpdate: 200,
				steps: [{ agent: "worker", status: "complete", sessionFile }],
			});
			writeJson(path.join(root, "results", "run-result-candidates.json"), {
				id: "run-result-candidates",
				runId: "run-result-candidates",
				mode: "parallel",
				state: "complete",
				success: true,
				startedAt: 100,
				lastUpdate: 200,
				cwd: root,
				results: [{
					agent: "worker",
					success: true,
					sessionFile,
					model: "zai/glm-5.3-flash",
					attemptedModels: ["openai-codex/gpt-6-luna", "zai/glm-5.3-flash"],
				}],
			});

			const target = resolveAsyncResumeTarget({ id: "run-result-candidates" }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") });
			assert.equal(target.kind, "revive");
			assert.deepEqual(target.modelCandidates, ["zai/glm-5.3-flash", "openai-codex/gpt-6-luna"]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("omits modelCandidates when the run never recorded attempted models", () => {
		const { root, asyncRoot, sessionFile } = rootSetup();
		try {
			writeJson(path.join(asyncRoot, "run-no-candidates", "status.json"), {
				runId: "run-no-candidates",
				mode: "single",
				state: "complete",
				startedAt: 100,
				lastUpdate: 200,
				steps: [{ agent: "worker", status: "complete", sessionFile, model: "zai/glm-5.3-flash" }],
			});

			const target = resolveAsyncResumeTarget({ id: "run-no-candidates" }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") });
			assert.equal(target.kind, "revive");
			assert.equal(target.model, "zai/glm-5.3-flash");
			assert.equal(target.modelCandidates, undefined);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects malformed attemptedModels loudly instead of resuming with a broken chain", () => {
		const { root, asyncRoot, sessionFile } = rootSetup();
		try {
			writeJson(path.join(asyncRoot, "run-bad-candidates", "status.json"), {
				runId: "run-bad-candidates",
				mode: "single",
				state: "failed",
				startedAt: 100,
				lastUpdate: 200,
				steps: [{ agent: "worker", status: "failed", sessionFile, attemptedModels: ["openai-codex/gpt-6-luna", ""] }],
			});

			assert.throws(
				() => resolveAsyncResumeTarget({ id: "run-bad-candidates" }, { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results") }),
				/steps\[0\]\.attemptedModels must contain non-empty strings/,
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
