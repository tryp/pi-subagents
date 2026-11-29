import { appendFileSync, existsSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/**
 * Batch children of this extension belong in the session's jobs cgroup, not in
 * the cgroup the interactive UI runs in. With the load inside the UI's cgroup it
 * is one runnable task among N at equal weight; in a sibling cgroup the UI keeps
 * its share. Measured on this host: p99 27.8-58.2 ms flat versus 2.2-2.6 ms in a
 * sibling tier (pi-session-analysis doc/ui-latency-under-load.md, section 4).
 *
 * Contract: PI_JOB_CGROUP is an absolute FILESYSTEM path such as
 * /sys/fs/cgroup/user.slice/user-1001.slice/user@1001.service/pi-tier-<token>-jobs.
 * The launcher exports that form on purpose: this module opens `<dir>/cgroup.procs`
 * directly, so the cgroupfs-relative form (/user.slice/...) fails every join while
 * looking correct in status. Unset means the session is flat and nothing is written.
 */

export type JobCgroupEntry = (customType: string, data: unknown) => void;

let failures = 0;
let reporter: JobCgroupEntry | undefined;
/** Per-reason occurrence counts, so a deduplicated reason still converges to the
 * real number: one entry at occurrence 1, then 2, 4, 8 ... (O(log n) rows). */
let occurrences = new Map<string, number>();
let nextReport = new Map<string, number>();

/**
 * Install the session-entry recorder. Called from the extension's session_start
 * handler with the bound `pi.appendEntry`, so the failure path below is visible to
 * session analysis instead of being a silent fallback.
 */
export function setJobCgroupEntry(entry: JobCgroupEntry | undefined): void {
	reporter = entry;
	occurrences = new Map<string, number>();
	nextReport = new Map<string, number>();
	failures = 0;
}

export function getJobCgroupFailureCount(): number {
	return failures;
}

export function tierStatus(value = process.env.PI_JOB_CGROUP): { ok: boolean; reason: string } {
	if (!value) return { ok: false, reason: "PI_JOB_CGROUP is unset" };
	if (!isAbsolute(value)) return { ok: false, reason: "PI_JOB_CGROUP must be an absolute path" };
	try {
		if (!existsSync(value) || !statSync(value).isDirectory()) {
			return { ok: false, reason: "PI_JOB_CGROUP is not an existing directory" };
		}
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
	return { ok: true, reason: "available" };
}

/**
 * Join a just-spawned child to the jobs cgroup. Never throws and never fails the
 * spawn; a failed join is counted and reported once per distinct reason.
 */
export function joinJobCgroup(pid: number | undefined): boolean {
	// spawn may return before assigning a pid; skip rather than recording a bogus -1 join.
	if (pid === undefined) return false;
	const value = process.env.PI_JOB_CGROUP;
	if (!value) return false;

	let reason: string;
	try {
		if (!isAbsolute(value)) throw new Error("PI_JOB_CGROUP must be an absolute path");
		if (!existsSync(value) || !statSync(value).isDirectory()) {
			throw new Error("PI_JOB_CGROUP is not an existing directory");
		}
		appendFileSync(join(value, "cgroup.procs"), `${pid}\n`);
		return true;
	} catch (error) {
		reason = error instanceof Error ? error.message : String(error);
	}

	failures++;
	const seen = (occurrences.get(reason) ?? 0) + 1;
	occurrences.set(reason, seen);
	const due = nextReport.get(reason) ?? 1;
	if (seen >= due) {
		// A missing tier breaks every spawn, so the first occurrence announces the
		// reason and later powers of two carry the growing total instead of a row
		// per failure or a single stale row that reports failures: 1 forever.
		nextReport.set(reason, seen === 1 ? 2 : seen * 2);
		try {
			reporter?.("pi-tier-join", { pid, ok: false, reason, occurrences: seen, failures });
		} catch {
			// Diagnostics must not affect spawning.
		}
	}
	return false;
}
