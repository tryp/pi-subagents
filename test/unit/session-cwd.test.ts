import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	bindForkedSessionToAssignedWorktree,
	readSessionHeader,
	setForkedSessionCwd,
} from "../../src/shared/session-cwd.ts";
import { forkLaunchCwdReason } from "../../src/runs/shared/fork-launch.ts";

function header(cwd: string, parentSession?: string): string {
	return JSON.stringify({
		type: "session",
		version: 3,
		id: "child",
		timestamp: "2026-12-06T00:00:00.000Z",
		cwd,
		...(parentSession ? { parentSession } : {}),
	});
}

function writeSession(file: string, cwd: string, body: string[] = [], parentSession?: string): void {
	fs.writeFileSync(file, `${[header(cwd, parentSession), ...body].join("\n")}\n`, "utf-8");
}

function tempSessionDir(): { dir: string; file: string } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-cwd-"));
	return { dir, file: path.join(dir, "child.jsonl") };
}

describe("session header cwd", () => {
	it("reads the header cwd and fork flag, and reports a missing or non-session file as unknown", () => {
		const { dir, file } = tempSessionDir();
		try {
			writeSession(file, "/parent");
			assert.deepEqual(readSessionHeader(file), { forked: false, cwd: "/parent" });
			writeSession(file, "/parent", [], "/parent-parent.jsonl");
			assert.deepEqual(readSessionHeader(file), { forked: true, cwd: "/parent" });
			assert.equal(readSessionHeader(path.join(dir, "absent.jsonl")), undefined);
			assert.equal(readSessionHeader(undefined), undefined);
			fs.writeFileSync(path.join(dir, "not-a-session.jsonl"), `${JSON.stringify({ type: "message" })}\n`);
			assert.equal(readSessionHeader(path.join(dir, "not-a-session.jsonl")), undefined);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not mistake a fresh child's own-cwd header for a fork", () => {
		// Every async child has a session file; only a branched one carries a
		// parent. A fresh child launched in a per-step worktree has a header cwd
		// that differs from the run's, which is exactly the shape a revived child
		// presents -- so this is the discriminator that keeps revive working.
		const { dir, file } = tempSessionDir();
		try {
			writeSession(file, "/repo/wt");
			const header = readSessionHeader(file);
			assert.ok(header);
			assert.equal(header.forked, false);
			assert.equal(header.cwd, "/repo/wt");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads a header longer than one 64 KiB page", () => {
		const { dir, file } = tempSessionDir();
		try {
			const longCwd = `/parent/${"d".repeat(80 * 1024)}`;
			writeSession(file, longCwd);
			assert.equal(readSessionHeader(file)?.cwd, longCwd);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves a multi-byte character that straddles the read chunk boundary", () => {
		// The header is written back verbatim, so a decoder that splits a
		// character at the 64 KiB boundary would persist U+FFFD into the child's
		// session. Place a 4-byte emoji so the boundary falls inside it.
		const { dir, file } = tempSessionDir();
		try {
			const prefix = '{"type":"session","cwd":"/parent","pad":"';
			const pad = "x".repeat(65_533 - prefix.length);
			const headerLine = `${prefix}${pad}😀"}`;
			const bytes = Buffer.byteLength(headerLine);
			const emojiStart = Buffer.byteLength(prefix + pad);
			assert.ok(emojiStart < 65_536 && 65_536 < emojiStart + 4, "the emoji must straddle the chunk boundary");
			fs.writeFileSync(file, `${headerLine}\n${JSON.stringify({ type: "custom", customType: "x" })}\n`, "utf-8");

			setForkedSessionCwd(file, "/worktrees/lane-a");

			const parsed = JSON.parse(fs.readFileSync(file, "utf-8").split("\n")[0]!);
			assert.equal(parsed.cwd, "/worktrees/lane-a");
			assert.ok(parsed.pad.endsWith("😀"), "the straddling character must survive the rewrite");
			assert.equal(Buffer.byteLength(JSON.stringify(parsed)), bytes + Buffer.byteLength('"/worktrees/lane-a"') - Buffer.byteLength('"/parent"'));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rewrites only the header and leaves every other line byte-identical", () => {
		const { dir, file } = tempSessionDir();
		try {
			const body = [
				JSON.stringify({ type: "custom", customType: "x", data: { n: 1 } }),
				JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "hello" } }),
			];
			writeSession(file, "/parent", body);
			const before = fs.readFileSync(file, "utf-8").split("\n");

			setForkedSessionCwd(file, "/worktrees/lane-a");

			const after = fs.readFileSync(file, "utf-8").split("\n");
			assert.equal(JSON.parse(after[0]!).cwd, "/worktrees/lane-a");
			assert.deepEqual(after.slice(1), before.slice(1), "transcript lines must be untouched");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rewrites a header-only session without inventing a trailing newline", () => {
		// A session file can hold only its header. Refusing that shape would make
		// a legitimate fork unbindable; the rewrite must preserve the exact shape.
		const { dir, file } = tempSessionDir();
		try {
			fs.writeFileSync(file, header("/parent"), "utf-8");
			setForkedSessionCwd(file, "/worktrees/lane-a");
			const written = fs.readFileSync(file, "utf-8");
			assert.equal(written.endsWith("\n"), false, "no newline may be added to a header-only file");
			assert.equal(JSON.parse(written).cwd, "/worktrees/lane-a");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("is a no-op when the header already names the target", () => {
		const { dir, file } = tempSessionDir();
		try {
			writeSession(file, "/worktrees/lane-a");
			const statBefore = fs.statSync(file);
			setForkedSessionCwd(file, "/worktrees/lane-a");
			const statAfter = fs.statSync(file);
			assert.equal(statAfter.ino, statBefore.ino, "an already-bound session must not be rewritten");
			assert.equal(statAfter.mtimeMs, statBefore.mtimeMs);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("leaves no temp file behind and keeps the original on a write failure", () => {
		const { dir, file } = tempSessionDir();
		const originalMode = fs.statSync(dir).mode;
		try {
			writeSession(file, "/parent");
			const original = fs.readFileSync(file, "utf-8");
			// A real failure path: the rewrite writes its temp file beside the
			// session, so a read-only directory makes it fail the way a full disk
			// would, without touching fs itself.
			fs.chmodSync(dir, 0o500);
			assert.throws(() => setForkedSessionCwd(file, "/worktrees/lane-a"), /EACCES|EPERM|EROFS/);
			fs.chmodSync(dir, originalMode);
			assert.equal(fs.readFileSync(file, "utf-8"), original, "the session must survive a failed rewrite");
			assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), [], "no temp file may remain");
		} finally {
			try {
				fs.chmodSync(dir, originalMode);
			} catch {
				// Already restored.
			}
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("binds root over cwd, and does nothing without either", () => {
		const { dir, file } = tempSessionDir();
		try {
			writeSession(file, "/parent");
			assert.equal(bindForkedSessionToAssignedWorktree({ sessionFile: file }), undefined);
			assert.equal(readSessionHeader(file)?.cwd, "/parent");

			const root = path.join(dir, "worktrees", "lane-a");
			const nested = path.join(root, "pkg");
			assert.equal(
				bindForkedSessionToAssignedWorktree({ sessionFile: file, expectedWorktreeRoot: root, expectedWorktreeCwd: nested }),
				root,
			);
			assert.equal(readSessionHeader(file)?.cwd, root);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("forkLaunchCwdReason", () => {
	it("allows a fork whose cwd is the parent cwd", () => {
		assert.equal(forkLaunchCwdReason({ forked: true, childCwd: "/repo", parentCwd: "/repo" }), undefined);
	});

	it("allows a fork deliberately bound to its assigned root", () => {
		assert.equal(
			forkLaunchCwdReason({ forked: true, childCwd: "/repo/wt", parentCwd: "/repo", expectedWorktreeRoot: "/repo/wt" }),
			undefined,
		);
	});

	it("allows a nested subdirectory whose assigned root is the enclosing worktree", () => {
		assert.equal(
			forkLaunchCwdReason({ forked: true, childCwd: "/repo/wt/pkg", parentCwd: "/repo", expectedWorktreeRoot: "/repo/wt" }),
			undefined,
		);
	});

	it("refuses a fork in another directory with no binding, naming both remedies", () => {
		const reason = forkLaunchCwdReason({ forked: true, childCwd: "/repo/wt", parentCwd: "/repo" });
		assert.ok(reason);
		assert.match(reason, /Fork context cannot launch with cwd '\/repo\/wt' because the parent session cwd is '\/repo'/);
		assert.match(reason, /context: "fresh"/);
		assert.match(reason, /set expectedWorktreeRoot to this cwd/);
	});

	it("refuses a binding that names a different directory than the launch", () => {
		const reason = forkLaunchCwdReason({ forked: true, childCwd: "/repo/wt", parentCwd: "/repo", expectedWorktreeRoot: "/repo/other" });
		assert.ok(reason, "a binding for a different tree must not license this launch");
	});

	it("says nothing about a fresh launch", () => {
		assert.equal(forkLaunchCwdReason({ forked: false, childCwd: "/repo/wt", parentCwd: "/repo" }), undefined);
	});
});
