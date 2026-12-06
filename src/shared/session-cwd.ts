import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";

/**
 * Dependency-free session-header cwd helpers.
 *
 * Why this is its own module: the async runner is a detached `jiti` process
 * whose `node_modules` holds only `jiti` and `yaml` -- no `@earendil-works/*`.
 * Anything reachable from `src/runs/background/subagent-runner.ts` must not
 * value-import the coding-agent SDK, and `src/shared/fork-context.ts` does
 * (for `SessionManager.open`). A forked child's header rewrite therefore lives
 * here, where both the foreground executor and the detached runner can load
 * it. `test/unit/runner-import-graph.test.ts` enforces that property.
 */

export interface SessionHeaderLine {
	type?: string;
	cwd?: string;
	/** Present only on a session branched from another one -- i.e. a fork. */
	parentSession?: string;
}

const HEADER_CHUNK_BYTES = 64 * 1024;

function readFirstLine(sessionFile: string): string {
	const buffer = Buffer.allocUnsafe(HEADER_CHUNK_BYTES);
	// A chunk boundary can land inside a multi-byte character, and this header
	// is written back verbatim: decoding chunk by chunk without a streaming
	// decoder would turn the split character into U+FFFD and persist it.
	const decoder = new StringDecoder("utf8");
	const fd = fs.openSync(sessionFile, "r");
	let text = "";
	try {
		for (; ;) {
			const read = fs.readSync(fd, buffer, 0, buffer.length, null);
			if (read <= 0) break;
			text += decoder.write(buffer.subarray(0, read));
			if (text.includes("\n")) break;
		}
		text += decoder.end();
	} finally {
		fs.closeSync(fd);
	}
	return text.split("\n", 1)[0] ?? "";
}

export function readSessionHeaderLine(sessionFile: string): SessionHeaderLine {
	const line = readFirstLine(sessionFile);
	if (!line.trim()) throw new Error(`Forked session has no session header: ${sessionFile}`);
	try {
		return JSON.parse(line) as SessionHeaderLine;
	} catch (error) {
		throw new Error(`Unable to inspect forked session ${sessionFile}: invalid JSONL header: ${(error as Error).message}`, { cause: error });
	}
}

/**
 * Whether a session file is a fork of another session, and which cwd its tool
 * calls resolve against.
 *
 * `parentSession` is the discriminator, not "the file exists": every async
 * child gets a session file whether or not it forks, and a fresh child's
 * header names its own launch cwd. Treating existence as fork-ness would make
 * a revived fresh child in a per-step cwd look like an unbound fork.
 */
export interface SessionHeaderInfo {
	forked: boolean;
	cwd?: string;
}

export function readSessionHeader(sessionFile: string | undefined): SessionHeaderInfo | undefined {
	if (!sessionFile || !fs.existsSync(sessionFile)) return undefined;
	try {
		const header = readSessionHeaderLine(sessionFile);
		if (header.type !== "session") return undefined;
		return {
			forked: typeof header.parentSession === "string" && header.parentSession.length > 0,
			...(typeof header.cwd === "string" && header.cwd.length > 0 ? { cwd: header.cwd } : {}),
		};
	} catch {
		return undefined;
	}
}

/**
 * Rewrite a forked session's header `cwd` in place, leaving every other line
 * byte-identical. The write is atomic (same-directory temp file + rename):
 * truncating the real file would lose the child's session on a crash or a full
 * disk.
 */
export function setForkedSessionCwd(sessionFile: string, cwd: string): void {
	if (!fs.existsSync(sessionFile)) return;
	const contents = fs.readFileSync(sessionFile, "utf-8");
	const newline = contents.indexOf("\n");
	// A header-only file (no trailing newline) is still a valid session prefix;
	// rewrite the header and leave the file without one, as it was.
	const headerText = newline === -1 ? contents : contents.slice(0, newline);
	const rest = newline === -1 ? undefined : contents.slice(newline + 1);
	let header: SessionHeaderLine;
	if (!headerText.trim()) throw new Error(`Forked session has no session header: ${sessionFile}`);
	try {
		header = JSON.parse(headerText) as SessionHeaderLine;
	} catch (error) {
		throw new Error(`Unable to inspect forked session ${sessionFile}: invalid JSONL header: ${(error as Error).message}`, { cause: error });
	}
	if (header.type !== "session") throw new Error(`Forked session has no session header: ${sessionFile}`);
	const resolved = path.resolve(cwd);
	if (header.cwd !== undefined && path.resolve(header.cwd) === resolved) return; // already bound
	const rewritten = rest === undefined
		? JSON.stringify({ ...header, cwd: resolved })
		: `${JSON.stringify({ ...header, cwd: resolved })}\n${rest}`;
	// Same-directory temp file + rename, so a crash or a full disk cannot leave a
	// truncated session. The rename replaces the inode; nothing holds an append
	// handle to this file at this point (the bind runs before pi opens it), and
	// that ordering is what the caller guarantees.
	const tempPath = path.join(path.dirname(sessionFile), `.${path.basename(sessionFile)}.${process.pid}.${Date.now()}.tmp`);
	try {
		fs.writeFileSync(tempPath, rewritten, { mode: 0o600 });
		fs.renameSync(tempPath, sessionFile);
	} catch (error) {
		try {
			fs.rmSync(tempPath, { force: true });
		} catch {
			// The temp file may not exist yet; the original session is untouched either way.
		}
		throw error;
	}
}

/**
 * Bind a forked child's session header to the worktree the parent allocated
 * for it. A fork copies the parent's header, so without this the child process
 * runs in its worktree while its session context resolves tool calls against
 * the parent checkout -- observed as a root-mismatch guard trip in every child
 * of a fork-context group.
 *
 * This is the single place that decides which allocated path wins (root, else
 * cwd). It is exported so the call site can be tested: the helper is easy to
 * test and easy to stop calling.
 */
export function bindForkedSessionToAssignedWorktree(options: {
	sessionFile?: string;
	expectedWorktreeRoot?: string;
	expectedWorktreeCwd?: string;
}): string | undefined {
	const assigned = options.expectedWorktreeRoot ?? options.expectedWorktreeCwd;
	if (!assigned || !options.sessionFile) return undefined;
	setForkedSessionCwd(options.sessionFile, assigned);
	return assigned;
}
