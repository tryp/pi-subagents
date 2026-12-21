/**
 * Per-session run membership index for the async run root.
 *
 * Async run directories are a flat global corpus shared by every session. A
 * session-scoped query must not read every retained status.json to learn which
 * run directories belong to it (the corpus grows with retention and made the
 * TUI event loop scan thousands of files every wait poll). This index keeps
 * that classification incremental:
 *
 *   <asyncDirRoot>/.session-run-index/
 *     known/<encoded-runId>                     run classified once
 *     sessions/<sha256(sessionId)>/<encoded-runId>  run belongs to this session
 *
 * Directory names are cheap to enumerate. A refresh compares the run root's
 * directory entries against `known/` and reads status.json only for new run
 * ids, so routine polls touch O(new runs) status files instead of O(corpus).
 * The root directory's mtimeNs is cached in-process so repeated queries in one
 * poll do not even re-enumerate the corpus; new run directories change the
 * root mtime and invalidate the cache.
 *
 * This is an index, not the source of truth: if a marker write fails or a run
 * predates this module, the next refresh classifies it from status.json.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";

export const SESSION_RUN_INDEX_DIR_NAME = ".session-run-index";
const KNOWN_DIR_NAME = "known";
const SESSIONS_DIR_NAME = "sessions";

export function isSessionRunIndexEntryName(name: string): boolean {
	return name === SESSION_RUN_INDEX_DIR_NAME;
}

function indexRoot(asyncDirRoot: string): string {
	return path.join(path.resolve(asyncDirRoot), SESSION_RUN_INDEX_DIR_NAME);
}

function knownDir(asyncDirRoot: string): string {
	return path.join(indexRoot(asyncDirRoot), KNOWN_DIR_NAME);
}

function sessionKey(sessionId: string): string {
	return createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
}

function sessionDir(asyncDirRoot: string, sessionId: string): string {
	return path.join(indexRoot(asyncDirRoot), SESSIONS_DIR_NAME, sessionKey(sessionId));
}

function encodeRunId(runId: string): string {
	return encodeURIComponent(runId);
}

function decodeRunId(name: string): string | undefined {
	try {
		return decodeURIComponent(name);
	} catch {
		return undefined;
	}
}

function writeMarker(dir: string, runId: string): boolean {
	try {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, encodeRunId(runId)), "");
		return true;
	} catch {
		return false;
	}
}

function removeMarker(dir: string, runId: string): void {
	try {
		fs.rmSync(path.join(dir, encodeRunId(runId)), { force: true });
	} catch {
		// Best-effort cleanup; stale entries are filtered against current run dirs.
	}
}

function readRunSessionId(runDir: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(path.join(runDir, "status.json"), "utf-8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const sessionId = (parsed as { sessionId?: unknown }).sessionId;
		return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : undefined;
	} catch {
		return undefined;
	}
}

interface RootIndexCache {
	mtimeNs: bigint;
	currentRunIds: string[];
	currentSet: Set<string>;
	sessions: Map<string, string[]>;
}

const rootCaches = new Map<string, RootIndexCache>();

function refreshRootIndex(root: string, mtimeNs: bigint): RootIndexCache {
	const entries = fs.readdirSync(root, { withFileTypes: true });
	const currentRunIds = entries
		.filter((entry) => entry.isDirectory() && !isSessionRunIndexEntryName(entry.name))
		.map((entry) => entry.name);
	const currentSet = new Set(currentRunIds);
	const known = knownDir(root);
	let knownNames: Set<string>;
	try {
		knownNames = new Set(fs.readdirSync(known));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		knownNames = new Set();
	}
	for (const runId of currentRunIds) {
		const encoded = encodeRunId(runId);
		if (knownNames.has(encoded)) continue;
		const sessionId = readRunSessionId(path.join(root, runId));
		if (!sessionId) continue;
		// Write the session marker first: `known` is the skip flag for future
		// refreshes, so a crash between writes must leave the run retryable rather
		// than permanently invisible to its session.
		if (!writeMarker(sessionDir(root, sessionId), runId)) continue;
		const wroteKnown = writeMarker(known, runId);
		if (wroteKnown) knownNames.add(encoded);
	}
	return { mtimeNs, currentRunIds, currentSet, sessions: new Map() };
}

/**
 * Return the run ids currently on disk that belong to `sessionId`.
 *
 * Only new run directories (without a known marker) are classified by reading
 * their status.json. Removed run directories are excluded by intersecting the
 * session's markers with the current root directory entries.
 */
export function listSessionRunIds(asyncDirRoot: string, sessionId: string): string[] {
	if (!sessionId) return [];
	const root = path.resolve(asyncDirRoot);
	let mtimeNs: bigint;
	try {
		mtimeNs = fs.statSync(root, { bigint: true }).mtimeNs;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw new Error(`Failed to inspect async run root '${root}': ${error instanceof Error ? error.message : String(error)}`, {
			cause: error instanceof Error ? error : undefined,
		});
	}
	let cache = rootCaches.get(root);
	if (!cache || cache.mtimeNs !== mtimeNs) {
		cache = refreshRootIndex(root, mtimeNs);
		// Creating the index directory/files during this refresh may change the
		// root's mtime. Re-check once so the cached mtime matches the post-index
		// root and the next query does not re-enumerate the corpus.
		let postMtimeNs: bigint;
		try {
			postMtimeNs = fs.statSync(root, { bigint: true }).mtimeNs;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		if (postMtimeNs !== mtimeNs) cache = refreshRootIndex(root, postMtimeNs);
		rootCaches.set(root, cache);
	}
	const cached = cache.sessions.get(sessionId);
	if (cached) return cached;
	const dir = sessionDir(root, sessionId);
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		names = [];
	}
	const runIds: string[] = [];
	for (const name of names) {
		const runId = decodeRunId(name);
		if (runId && cache.currentSet.has(runId)) runIds.push(runId);
	}
	runIds.sort();
	cache.sessions.set(sessionId, runIds);
	return runIds;
}

/**
 * Record a newly created run for a session. New run directories are also
 * discovered lazily by listSessionRunIds; registering at creation saves the
 * one-time status.json classification read and keeps the membership visible
 * immediately.
 */
export function registerSessionRunIndexEntry(asyncDirRoot: string, sessionId: string, runId: string): boolean {
	if (!sessionId || !runId || isSessionRunIndexEntryName(runId)) return false;
	const root = path.resolve(asyncDirRoot);
	// Session marker first; see refreshRootIndex for the crash-ordering reason.
	const wroteSession = writeMarker(sessionDir(root, sessionId), runId);
	const wroteKnown = wroteSession ? writeMarker(knownDir(root), runId) : false;
	rootCaches.delete(root);
	return wroteKnown;
}

/** Remove markers when a run directory is deleted; stale markers are also tolerated by queries. */
export function unregisterSessionRunIndexEntry(asyncDirRoot: string, sessionId: string | undefined, runId: string): void {
	const root = path.resolve(asyncDirRoot);
	removeMarker(knownDir(root), runId);
	if (sessionId) removeMarker(sessionDir(root, sessionId), runId);
	rootCaches.delete(root);
}

/** Whether an index directory has been populated for this async root. */
export function hasSessionRunIndex(asyncDirRoot: string): boolean {
	try {
		return fs.existsSync(knownDir(asyncDirRoot));
	} catch {
		return false;
	}
}

/** Test-only visibility into whether an index marker exists without refreshing the root. */
export function hasSessionRunIndexEntry(asyncDirRoot: string, sessionId: string, runId: string): boolean {
	const root = path.resolve(asyncDirRoot);
	try {
		return fs.existsSync(path.join(knownDir(root), encodeRunId(runId)))
			&& fs.existsSync(path.join(sessionDir(root, sessionId), encodeRunId(runId)));
	} catch {
		return false;
	}
}

/** Clear process-local membership caches (tests that replace corpus contents in place). */
export function clearSessionRunIndexCache(asyncDirRoot?: string): void {
	if (asyncDirRoot === undefined) {
		rootCaches.clear();
		return;
	}
	rootCaches.delete(path.resolve(asyncDirRoot));
}
