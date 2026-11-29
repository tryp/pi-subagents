import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { after, test } from "node:test";
import {
	getJobCgroupFailureCount,
	joinJobCgroup,
	setJobCgroupEntry,
} from "../../src/job-cgroup.ts";

const original = process.env.PI_JOB_CGROUP;
const dirs: string[] = [];
after(() => {
	if (original === undefined) delete process.env.PI_JOB_CGROUP;
	else process.env.PI_JOB_CGROUP = original;
	setJobCgroupEntry(undefined);
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
	const d = mkdtempSync(join(tmpdir(), "job-cgroup-"));
	dirs.push(d);
	return d;
}
function cgroupDir(initial = ""): string {
	const dir = temp();
	writeFileSync(join(dir, "cgroup.procs"), initial);
	return dir;
}
type Entry = { type: string; data: unknown };
function recorder(): { entries: Entry[]; record: (type: string, data: unknown) => void } {
	const entries: Entry[] = [];
	return { entries, record: (type, data) => entries.push({ type, data }) };
}

test("joins a spawned child pid to the configured cgroup", () => {
	const dir = cgroupDir();
	process.env.PI_JOB_CGROUP = dir;
	setJobCgroupEntry(undefined);
	const child = spawn("sleep", ["2"]);
	assert.equal(joinJobCgroup(child.pid), true);
	assert.ok(readFileSync(join(dir, "cgroup.procs"), "utf8").includes(`${child.pid}\n`));
	child.kill();
});

test("undefined pid causes no write and no failure", () => {
	const dir = cgroupDir("before");
	process.env.PI_JOB_CGROUP = dir;
	const { entries, record } = recorder();
	setJobCgroupEntry(record);
	assert.equal(joinJobCgroup(undefined), false);
	assert.equal(readFileSync(join(dir, "cgroup.procs"), "utf8"), "before");
	assert.equal(getJobCgroupFailureCount(), 0);
	assert.equal(entries.length, 0);
});

test("repeated identical failures converge to the real count", () => {
	process.env.PI_JOB_CGROUP = join(temp(), "missing");
	const { entries, record } = recorder();
	setJobCgroupEntry(record);
	joinJobCgroup(12);
	joinJobCgroup(13);
	joinJobCgroup(14);
	// Every failure is counted; rows are emitted at occurrences 1 and 2, so a
	// missing tier costs O(log n) rows instead of one per failure or one stale row.
	assert.equal(getJobCgroupFailureCount(), 3);
	assert.equal(entries.length, 2);
	assert.equal(entries[0].type, "pi-tier-join");
	assert.deepEqual(entries[0].data, {
		pid: 12,
		ok: false,
		reason: "PI_JOB_CGROUP is not an existing directory",
		occurrences: 1,
		failures: 1,
	});
	assert.deepEqual(entries[1].data, {
		pid: 13,
		ok: false,
		reason: "PI_JOB_CGROUP is not an existing directory",
		occurrences: 2,
		failures: 2,
	});
});

test("a long run of identical failures stays logarithmic and lands the total", () => {
	process.env.PI_JOB_CGROUP = join(temp(), "missing");
	const { entries, record } = recorder();
	setJobCgroupEntry(record);
	for (let i = 0; i < 8; i++) joinJobCgroup(100 + i);
	assert.equal(getJobCgroupFailureCount(), 8);
	assert.deepEqual(
		entries.map((entry) => (entry.data as { occurrences: number }).occurrences),
		[1, 2, 4, 8],
	);
	assert.equal((entries.at(-1)!.data as { failures: number }).failures, 8);
});

test("distinct failure reasons each announce themselves", () => {
	process.env.PI_JOB_CGROUP = "relative/path";
	const { entries, record } = recorder();
	setJobCgroupEntry(record);
	joinJobCgroup(21);
	process.env.PI_JOB_CGROUP = join(temp(), "missing");
	joinJobCgroup(22);
	joinJobCgroup(23);
	assert.equal(getJobCgroupFailureCount(), 3);
	assert.deepEqual(
		entries.map((entry) => {
			const data = entry.data as { reason: string; occurrences: number };
			return [data.reason, data.occurrences];
		}),
		[
			["PI_JOB_CGROUP must be an absolute path", 1],
			["PI_JOB_CGROUP is not an existing directory", 1],
			["PI_JOB_CGROUP is not an existing directory", 2],
		],
	);
});

test("unset configuration does not write or record an entry", () => {
	const dir = cgroupDir("before");
	delete process.env.PI_JOB_CGROUP;
	const { entries, record } = recorder();
	setJobCgroupEntry(record);
	assert.equal(joinJobCgroup(123), false);
	assert.equal(readFileSync(join(dir, "cgroup.procs"), "utf8"), "before");
	assert.equal(entries.length, 0);
});

test("a new session records the same reason again", () => {
	process.env.PI_JOB_CGROUP = join(temp(), "missing");
	const first = recorder();
	setJobCgroupEntry(first.record);
	joinJobCgroup(31);
	assert.equal(first.entries.length, 1);
	const second = recorder();
	setJobCgroupEntry(second.record);
	joinJobCgroup(32);
	assert.equal(second.entries.length, 1);
	assert.equal(getJobCgroupFailureCount(), 1);
});
