import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { listAsyncRuns } from "../../src/runs/background/async-status.ts";
import {
	clearSessionRunIndexCache,
	hasSessionRunIndexEntry,
	registerSessionRunIndexEntry,
} from "../../src/runs/background/session-run-index.ts";
import { NESTED_EVENTS_DIR, clearNestedRouteResolutionCache, resolveNestedRoutesForRootIds } from "../../src/runs/shared/nested-events.ts";

const roots: string[] = [];

function fixture(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-run-index-"));
	roots.push(root);
	return root;
}

function writeStatus(root: string, id: string, state: string, sessionId: string, extra: object = {}): void {
	const dir = path.join(root, id);
	fs.mkdirSync(dir, { recursive: true });
	const now = Date.now();
	fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({
		runId: id,
		mode: "single",
		state,
		sessionId,
		startedAt: now - 1_000,
		lastUpdate: now,
		steps: [{ agent: "worker", status: state }],
		...extra,
	}));
}

afterEach(() => {
	clearSessionRunIndexCache();
	clearNestedRouteResolutionCache();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("session run index", () => {
	it("serves session queries without reading other sessions' status files after classification", () => {
		const root = fixture();
		writeStatus(root, "a-running", "running", "sess-a");
		writeStatus(root, "a-failed", "failed", "sess-a");
		writeStatus(root, "b-running", "running", "sess-b");
		writeStatus(root, "b-failed", "failed", "sess-b");

		const first = listAsyncRuns(root, { sessionId: "sess-a", kill: () => true });
		assert.deepEqual(first.map((run) => run.id).sort(), ["a-failed", "a-running"]);

		const originalRead = fs.readFileSync;
		const originalReaddir = fs.readdirSync;
		const otherReads: string[] = [];
		fs.readdirSync = ((dir: Parameters<typeof fs.readdirSync>[0], ...rest: unknown[]) => {
			if (path.resolve(String(dir)) === path.resolve(root)) throw new Error("global async root scan");
			return (originalReaddir as (...args: unknown[]) => unknown)(dir, ...rest);
		}) as typeof fs.readdirSync;
		fs.readFileSync = ((file: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) => {
			const value = String(file);
			if (value.includes(`${path.sep}b-`)) otherReads.push(value);
			return (originalRead as (...args: unknown[]) => unknown)(file, ...rest);
		}) as typeof fs.readFileSync;
		try {
			const second = listAsyncRuns(root, { sessionId: "sess-a", kill: () => true });
			assert.deepEqual(second.map((run) => run.id).sort(), ["a-failed", "a-running"]);
		} finally {
			fs.readFileSync = originalRead;
			fs.readdirSync = originalReaddir;
		}
		assert.deepEqual(otherReads, []);
	});

	it("classifies only new run directories when the corpus changes", () => {
		const root = fixture();
		writeStatus(root, "old-a", "running", "sess-a");
		writeStatus(root, "old-b", "running", "sess-b");
		listAsyncRuns(root, { sessionId: "sess-a", kill: () => true });

		const originalRead = fs.readFileSync;
		const originalStat = fs.statSync;
		const otherReads: string[] = [];
		const oldBStatus = path.join(root, "old-b", "status.json");
		fs.readFileSync = ((file: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) => {
			const value = String(file);
			if (value.includes(`${path.sep}old-b${path.sep}`)) otherReads.push(value);
			return (originalRead as (...args: unknown[]) => unknown)(file, ...rest);
		}) as typeof fs.readFileSync;
		fs.statSync = ((target: Parameters<typeof fs.statSync>[0], ...rest: unknown[]) => {
			if (path.resolve(String(target)) === path.resolve(oldBStatus)) throw new Error("old foreign status stat");
			return (originalStat as (...args: unknown[]) => unknown)(target, ...rest);
		}) as typeof fs.statSync;
		try {
			writeStatus(root, "new-a", "running", "sess-a");
			const runs = listAsyncRuns(root, { sessionId: "sess-a", kill: () => true });
			assert.deepEqual(runs.map((run) => run.id).sort(), ["new-a", "old-a"]);
		} finally {
			fs.readFileSync = originalRead;
			fs.statSync = originalStat;
		}
		assert.deepEqual(otherReads, []);
	});

	it("makes a registered run visible without reclassifying existing runs", () => {
		const root = fixture();
		writeStatus(root, "old-b", "running", "sess-b");
		listAsyncRuns(root, { sessionId: "sess-a", kill: () => true });

		writeStatus(root, "new-a", "running", "sess-a");
		assert.equal(registerSessionRunIndexEntry(root, "sess-a", "new-a"), true);
		assert.equal(hasSessionRunIndexEntry(root, "sess-a", "new-a"), true);

		const originalRead = fs.readFileSync;
		const originalStat = fs.statSync;
		const otherReads: string[] = [];
		const oldBStatus = path.join(root, "old-b", "status.json");
		fs.readFileSync = ((file: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) => {
			const value = String(file);
			if (value.includes(`${path.sep}old-b${path.sep}`)) otherReads.push(value);
			return (originalRead as (...args: unknown[]) => unknown)(file, ...rest);
		}) as typeof fs.readFileSync;
		fs.statSync = ((target: Parameters<typeof fs.statSync>[0], ...rest: unknown[]) => {
			if (path.resolve(String(target)) === path.resolve(oldBStatus)) throw new Error("old foreign status stat");
			return (originalStat as (...args: unknown[]) => unknown)(target, ...rest);
		}) as typeof fs.statSync;
		try {
			const runs = listAsyncRuns(root, { sessionId: "sess-a", states: ["running"], kill: () => true });
			assert.deepEqual(runs.map((run) => run.id), ["new-a"]);
		} finally {
			fs.readFileSync = originalRead;
			fs.statSync = originalStat;
		}
		assert.deepEqual(otherReads, []);
	});

	it("does not re-reconcile terminal runs on session queries", () => {
		const root = fixture();
		writeStatus(root, "terminal-old", "failed", "sess-a");
		listAsyncRuns(root, { sessionId: "sess-a", kill: () => true });
		const oldStatus = path.join(root, "terminal-old", "status.json");
		const originalRead = fs.readFileSync;
		fs.readFileSync = ((file: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) => {
			if (path.resolve(String(file)) === path.resolve(oldStatus)) throw new Error("terminal status reconciled again");
			return (originalRead as (...args: unknown[]) => unknown)(file, ...rest);
		}) as typeof fs.readFileSync;
		try {
			const runs = listAsyncRuns(root, { sessionId: "sess-a", kill: () => true });
			assert.deepEqual(runs.map((run) => run.id), ["terminal-old"]);
		} finally {
			fs.readFileSync = originalRead;
		}
	});

	it("skips malformed foreign status files and never lists the index directory as a run", () => {
		const root = fixture();
		writeStatus(root, "a-running", "running", "sess-a");
		fs.mkdirSync(path.join(root, "b-broken"), { recursive: true });
		fs.writeFileSync(path.join(root, "b-broken", "status.json"), "{ not json");

		const runs = listAsyncRuns(root, { sessionId: "sess-a", kill: () => true });
		assert.deepEqual(runs.map((run) => run.id), ["a-running"]);

		fs.rmSync(path.join(root, "b-broken"), { recursive: true, force: true });
		const all = listAsyncRuns(root, { kill: () => true });
		assert.ok(!all.some((run) => run.id === ".session-run-index"));
	});

	it("does not re-enumerate the nested route directory between polls", () => {
		const root = fixture();
		writeStatus(root, "root-cached", "running", "sess-a");
		const originalReaddir = fs.readdirSync;
		let nestedReaddirs = 0;
		fs.readdirSync = ((dir: Parameters<typeof fs.readdirSync>[0], ...rest: unknown[]) => {
			if (String(dir) === NESTED_EVENTS_DIR) {
				nestedReaddirs += 1;
				return [];
			}
			return (originalReaddir as (...args: unknown[]) => unknown)(dir, ...rest);
		}) as typeof fs.readdirSync;
		try {
			listAsyncRuns(root, { sessionId: "sess-a", states: ["running"], kill: () => true });
			listAsyncRuns(root, { sessionId: "sess-a", states: ["running"], kill: () => true });
			assert.equal(nestedReaddirs, 1);
		} finally {
			fs.readdirSync = originalReaddir;
		}
	});

	it("resolves nested routes only for matching root run ids", () => {
		const root = fixture();
		writeStatus(root, "root-1", "running", "sess-a");
		const originalReaddir = fs.readdirSync;
		const originalRead = fs.readFileSync;
		const routeEntries = [
			"root-1-token",
			...Array.from({ length: 400 }, (_, index) => `other-${index}-token`),
		];
		let routeReads = 0;
		fs.readdirSync = ((dir: Parameters<typeof fs.readdirSync>[0], ...rest: unknown[]) => {
			if (String(dir) === NESTED_EVENTS_DIR) return routeEntries;
			return (originalReaddir as (...args: unknown[]) => unknown)(dir, ...rest);
		}) as typeof fs.readdirSync;
		fs.readFileSync = ((file: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) => {
			const value = String(file);
			if (value.startsWith(NESTED_EVENTS_DIR) && value.endsWith(`${path.sep}route.json`)) {
				routeReads += 1;
				const entry = path.basename(path.dirname(value));
				const rootRunId = entry === "root-1-token" ? "root-1" : entry.replace(/-token$/, "");
				return JSON.stringify({ rootRunId, capabilityToken: "token" });
			}
			return (originalRead as (...args: unknown[]) => unknown)(file, ...rest);
		}) as typeof fs.readFileSync;
		try {
			const runs = listAsyncRuns(root, { sessionId: "sess-a", states: ["running"], kill: () => true });
			assert.equal(runs.length, 1);
			assert.equal(routeReads, 1);
		} finally {
			fs.readdirSync = originalReaddir;
			fs.readFileSync = originalRead;
		}
	});

	it("matches the longest requested root id when route ids share a prefix", () => {
		const originalReaddir = fs.readdirSync;
		const originalRead = fs.readFileSync;
		const entries = ["root-token", "root-1-token"];
		fs.readdirSync = ((dir: Parameters<typeof fs.readdirSync>[0], ...rest: unknown[]) => {
			if (String(dir) === NESTED_EVENTS_DIR) return entries;
			return (originalReaddir as (...args: unknown[]) => unknown)(dir, ...rest);
		}) as typeof fs.readdirSync;
		fs.readFileSync = ((file: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) => {
			const value = String(file);
			if (value.startsWith(NESTED_EVENTS_DIR) && value.endsWith(`${path.sep}route.json`)) {
				const entry = path.basename(path.dirname(value));
				const rootRunId = entry.slice(0, -"-token".length);
				return JSON.stringify({ rootRunId, capabilityToken: "token" });
			}
			return (originalRead as (...args: unknown[]) => unknown)(file, ...rest);
		}) as typeof fs.readFileSync;
		try {
			const routes = resolveNestedRoutesForRootIds(["root", "root-1"]);
			assert.equal(routes.get("root")?.eventSink, path.join(NESTED_EVENTS_DIR, "root-token", "events"));
			assert.equal(routes.get("root-1")?.eventSink, path.join(NESTED_EVENTS_DIR, "root-1-token", "events"));
		} finally {
			fs.readdirSync = originalReaddir;
			fs.readFileSync = originalRead;
		}
	});
});
