import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("joins spawned child pid to configured cgroup", async () => {
	const dir = temp(); writeFileSync(join(dir, "cgroup.procs"), ""); process.env.PI_JOB_CGROUP = dir;
	const child = spawn("sleep", ["2"]);
	joinJobCgroup(child.pid!);
	assert.ok(readFileSync(join(dir, "cgroup.procs"), "utf8").includes(`${child.pid}\n`));
	child.kill();
});

test("unset configuration does not write", () => {
	const dir = temp(); const file = join(dir, "cgroup.procs"); writeFileSync(file, "before");
	delete process.env.PI_JOB_CGROUP; joinJobCgroup(123); assert.equal(readFileSync(file, "utf8"), "before");
});

test("relative and missing paths are rejected without throwing", () => {
	const before = getJobCgroupFailureCount(); process.env.PI_JOB_CGROUP = "relative/path"; assert.doesNotThrow(() => joinJobCgroup(1));
	process.env.PI_JOB_CGROUP = join(temp(), "missing"); assert.doesNotThrow(() => joinJobCgroup(1));
	assert.equal(getJobCgroupFailureCount(), before + 2);
});
