import { existsSync, statSync, appendFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export type JobCgroupEntry = (type: string, data: unknown) => void;
let failures = 0;
let failureRecorded = false;

export function tierStatus(value = process.env.PI_JOB_CGROUP): { ok: boolean; reason: string } {
	if (!value) return { ok: false, reason: "PI_JOB_CGROUP is unset" };
	if (!isAbsolute(value)) return { ok: false, reason: "PI_JOB_CGROUP must be an absolute path" };
	try {
		return existsSync(value) && statSync(value).isDirectory()
			? { ok: true, reason: "available" }
			: { ok: false, reason: "PI_JOB_CGROUP is not an existing directory" };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

export function getJobCgroupFailureCount(): number { return failures; }

export function joinJobCgroup(pid: number | undefined, appendEntry?: JobCgroupEntry): void {
	// spawn may return before assigning a pid; skip rather than recording a bogus -1 join.
	if (pid === undefined) return;
	const value = process.env.PI_JOB_CGROUP;
	if (!value) return;
	let reason = "joined";
	try {
		if (!isAbsolute(value)) throw new Error("PI_JOB_CGROUP must be an absolute path");
		if (!existsSync(value) || !statSync(value).isDirectory()) throw new Error("PI_JOB_CGROUP is not an existing directory");
		appendFileSync(join(value, "cgroup.procs"), `${pid}\n`);
		return;
	} catch (error) {
		reason = error instanceof Error ? error.message : String(error);
	}
	failures++;
	if (!failureRecorded) {
		failureRecorded = true;
		try { appendEntry?.("pi-tier-join", { pid, ok: false, reason, failures }); } catch { /* Diagnostics must not affect spawning. */ }
	}
}
