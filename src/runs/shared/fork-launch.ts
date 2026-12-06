import * as path from "node:path";

function isWithin(root: string, target: string): boolean {
	const rel = path.relative(root, target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Why a fork-context child cannot launch in this directory, if it cannot.
 *
 * A forked child resumes a copy of the parent session, and pi resolves every
 * tool call against the session's `cwd`, not the process's. Launching one in a
 * different directory therefore needs an explicit worktree binding (which the
 * runner writes into the fork's header and passes to the child's guard);
 * without it the child either blocks on a root mismatch or, with no guard
 * armed, silently works in the parent checkout.
 *
 * Shared by the foreground and async launch paths so the message and the rule
 * cannot drift apart.
 */
export function forkLaunchCwdReason(input: {
	forked: boolean;
	childCwd: string;
	parentCwd: string;
	expectedWorktreeRoot?: string;
}): string | undefined {
	if (!input.forked) return undefined;
	const childCwd = path.resolve(input.childCwd);
	if (childCwd === path.resolve(input.parentCwd)) return undefined;
	const bound = typeof input.expectedWorktreeRoot === "string"
		&& isWithin(path.resolve(input.expectedWorktreeRoot), childCwd);
	if (bound) return undefined;
	return `Fork context cannot launch with cwd '${input.childCwd}' because the parent session cwd is '${input.parentCwd}'. Pass context: "fresh", or set expectedWorktreeRoot to this cwd to deliberately bind the forked session there.`;
}
