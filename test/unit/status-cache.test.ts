import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { readStatus } from "../../src/shared/utils.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("readStatus cache", () => {
	it("keeps a session with more than 50 runs cached in scan order", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-status-cache-"));
		roots.push(root);
		const dirs: string[] = [];
		for (let index = 0; index < 60; index++) {
			const dir = path.join(root, `run-${index}`);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(
				path.join(dir, "status.json"),
				JSON.stringify({ runId: `run-${index}`, mode: "single", state: "complete" }),
			);
			dirs.push(dir);
		}
		const first = readStatus(dirs[0]!);
		assert.ok(first);
		for (let index = 1; index < dirs.length; index++) readStatus(dirs[index]!);
		// A cache miss reparses JSON and returns a new object; identity proves the first
		// entry survived the 60-run scan instead of being evicted at the old 50-entry cap.
		assert.strictEqual(readStatus(dirs[0]!), first);
	});
});
