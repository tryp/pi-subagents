import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerPendingResultsSweep, sweepPendingResults } from "../../src/runs/background/pending-results-sweep.ts";

function fixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pending-results-sweep-test-"));
	const asyncDir = path.join(root, "run-a");
	fs.mkdirSync(asyncDir);
	fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
		runId: "run-a", sessionId: "session-a", mode: "single", state: "complete",
		startedAt: 1, endedAt: 2, lastUpdate: 2,
	}));
	fs.writeFileSync(path.join(asyncDir, "output.log"), "result");
	const entries: unknown[] = [];
	const messages: unknown[] = [];
	const ctx = {
		sessionManager: {
			getSessionId: () => "session-a",
			getEntries: () => entries,
		},
	} as unknown as ExtensionContext;
	const pi = {
		appendEntry: (name: string, data: unknown) => { entries.push({ name, data }); },
		sendMessage: (message: unknown) => { messages.push(message); },
	};
	return { root, asyncDir, entries, messages, ctx, pi };
}

function telemetryEntries(entries: unknown[]): Array<{ outcomes: Record<string, string>; [key: string]: unknown }> {
	return entries
		.filter((entry): entry is { name: string; data: { outcomes: Record<string, string> } } =>
			typeof entry === "object" && entry !== null && "name" in entry && entry.name === "subagent_pending_results_sweep")
		.map((entry) => entry.data as { outcomes: Record<string, string>; [key: string]: unknown });
}

describe("pending result sweep telemetry", () => {
	it("records a surfaced run, its resurfacing, and its acknowledgement", () => {
		const f = fixture();
		try {
			sweepPendingResults(f.pi, { asyncJobs: new Map() } as never, f.root, f.ctx);
			const pendingMessage = f.messages[0] as { customType: string; details: { runIds: string[] } };
			f.entries.push({ message: { customType: "subagent-notify", details: { completions: pendingMessage.details.runIds.map((runId) => ({ runId })) } } });
			sweepPendingResults(f.pi, { asyncJobs: new Map() } as never, f.root, f.ctx);

			const handlers = new Map<string, (event: unknown) => void>();
			const extension = {
				appendEntry: (name: string, data: unknown) => { f.entries.push({ name, data }); },
				on: (name: string, handler: (event: unknown) => void) => { handlers.set(name, handler); },
				events: { on: () => () => {} },
			};
			registerPendingResultsSweep(extension as unknown as ExtensionAPI, { asyncJobs: new Map() } as never, f.root);
			handlers.get("message_start")?.({ message: pendingMessage });

			const outcomes = telemetryEntries(f.entries).map(({ outcomes }) => outcomes["run-a"]).filter(Boolean).sort();
			assert.deepEqual(outcomes, ["acknowledged", "resurfaced", "surfaced"].sort());
			assert.ok(telemetryEntries(f.entries).every((entry) => entry.version === 2));
		} finally {
			fs.rmSync(f.root, { recursive: true, force: true });
		}
	});

	it("identifies the run whose acknowledgement record is unreadable", () => {
		const f = fixture();
		try {
			fs.writeFileSync(path.join(f.asyncDir, "completion-ack.json"), "not-json");
			sweepPendingResults(f.pi, { asyncJobs: new Map() } as never, f.root, f.ctx);
			const outcomes = telemetryEntries(f.entries).flatMap(({ outcomes }) => Object.entries(outcomes)).sort(([a], [b]) => a.localeCompare(b));
			assert.deepEqual(outcomes, [["run-a", "unreadable"]]);
		} finally {
			fs.rmSync(f.root, { recursive: true, force: true });
		}
	});
});
