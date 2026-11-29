import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { after, test } from "node:test";
import { getJobCgroupFailureCount, joinJobCgroup } from "../../src/job-cgroup.ts";

const original = process.env.PI_JOB_CGROUP;
const dirs: string[] = [];
after(() => {
	if (original === undefined) delete process.env.PI_JOB_CGROUP;
	else process.env.PI_JOB_CGROUP = original;
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function temp(): string { const d = mkdtempSync(join(tmpdir(), "job-cgroup-")); dirs.push(d); return d; }

test("joins spawned child pid to configured cgroup", () => {
	const dir = temp(); writeFileSync(join(dir, "cgroup.procs"), ""); process.env.PI_JOB_CGROUP = dir;
	const child = spawn("sleep", ["2"]);
	joinJobCgroup(child.pid);
	assert.ok(readFileSync(join(dir, "cgroup.procs"), "utf8").includes(`${child.pid}\n`));
	child.kill();
});

test("undefined pid causes no write and no failure", () => {
	const dir = temp(); const file = join(dir, "cgroup.procs"); writeFileSync(file, "before");
	process.env.PI_JOB_CGROUP = dir; const before = getJobCgroupFailureCount();
	joinJobCgroup(undefined, () => assert.fail("unexpected entry"));
	assert.equal(readFileSync(file, "utf8"), "before"); assert.equal(getJobCgroupFailureCount(), before);
});

test("failure records one pi-tier-join entry with failure count", () => {
	process.env.PI_JOB_CGROUP = join(temp(), "missing");
	const entries: Array<{ type: string; data: unknown }> = [];
	const before = getJobCgroupFailureCount();
	const record = (type: string, data: unknown) => entries.push({ type, data });
	joinJobCgroup(12, record); joinJobCgroup(13, record);
	assert.equal(getJobCgroupFailureCount(), before + 2);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].type, "pi-tier-join");
	assert.deepEqual(entries[0].data, { pid: 12, ok: false, reason: "PI_JOB_CGROUP is not an existing directory", failures: before + 1 });
});

test("unset configuration does not write or record an entry", () => {
	const dir = temp(); const file = join(dir, "cgroup.procs"); writeFileSync(file, "before");
	delete process.env.PI_JOB_CGROUP; let entries = 0;
	joinJobCgroup(123, () => entries++);
	assert.equal(readFileSync(file, "utf8"), "before"); assert.equal(entries, 0);
});
