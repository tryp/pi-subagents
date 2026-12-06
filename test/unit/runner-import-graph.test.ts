import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

/**
 * The async runner is a detached `jiti` process spawned from the deployed
 * runtime, whose `node_modules` holds only `jiti` and `yaml`; it cannot resolve
 * `@earendil-works/*`. A value import of the SDK anywhere reachable from the
 * runner therefore fails at runner startup with MODULE_NOT_FOUND, before any
 * step runs -- and no other test can see it, because the suites import from the
 * source checkout (which has the SDK) and `make smoke-test` loads the extension,
 * not the runner.
 *
 * This walks the import graph from the runner entry and fails on any reachable
 * value import of an SDK package. `import type` is erased at compile time and is
 * allowed.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "../..");
const RUNNER_ENTRY = path.join(REPO_ROOT, "src/runs/background/subagent-runner.ts");
const SDK_PREFIX = "@earendil-works/";

interface ImportEdge {
	source: string;
	target: string;
	clause: string;
	typeOnly: boolean;
}

function stripComments(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function parseImports(source: string, file: string): ImportEdge[] {
	const cleaned = stripComments(source);
	const edges: ImportEdge[] = [];
	// import <clause> from "<target>"  |  export <clause> from "<target>"
	const staticRe = /(?:^|\n)\s*(import|export)\s+([^;'"`]*?)\s+from\s+["']([^"']+)["']/g;
	for (const match of cleaned.matchAll(staticRe)) {
		const clause = (match[2] ?? "").trim();
		const typeOnly = /^type\s/.test(clause)
			|| /^\{[^}]*\}$/.test(clause) && clause.slice(1, -1).split(",").every((spec) => !spec.trim() || spec.trim().startsWith("type "));
		edges.push({ source: file, target: match[3]!, clause, typeOnly });
	}
	// bare side-effect imports: import "<target>"
	const sideEffectRe = /(?:^|\n)\s*import\s+["']([^"']+)["']/g;
	for (const match of cleaned.matchAll(sideEffectRe)) {
		edges.push({ source: file, target: match[1]!, clause: "", typeOnly: false });
	}
	// A dynamic import is a value import at runtime, but the same syntax inside a
	// type position (`x: import("<target>").T`) is erased. Distinguish them by the
	// text before the keyword: a type annotation is always preceded by one of
	// `: < > | & , ( [ =` or a word that starts an annotation, never by an
	// operator or statement boundary that a runtime call needs.
	const dynamicRe = /([^\n]{0,24}?)\bimport\(\s*["']([^"']+)["']\s*\)/g;
	for (const match of cleaned.matchAll(dynamicRe)) {
		const preceding = match[1] ?? "";
		const typePosition = /(?:[:<|&,([=]|\bas|\bkeyof|\breadonly|\btypeof)\s*$/.test(preceding);
		edges.push({ source: file, target: match[2]!, clause: "import()", typeOnly: typePosition });
	}
	return edges;
}

function resolveRelative(fromFile: string, specifier: string): string | undefined {
	if (!specifier.startsWith(".")) return undefined;
	const base = path.resolve(path.dirname(fromFile), specifier);
	if (fs.existsSync(base) && fs.statSync(base).isFile()) return base;
	if (fs.existsSync(`${base}.ts`)) return `${base}.ts`;
	return undefined;
}

function collectValueSdkImports(entry: string): ImportEdge[] {
	const seen = new Set<string>();
	const stack = [entry];
	const violations: ImportEdge[] = [];
	while (stack.length > 0) {
		const file = stack.pop()!;
		if (seen.has(file)) continue;
		seen.add(file);
		const source = fs.readFileSync(file, "utf-8");
		for (const edge of parseImports(source, file)) {
			if (edge.target.startsWith(SDK_PREFIX)) {
				if (!edge.typeOnly) violations.push(edge);
				continue;
			}
			const resolved = resolveRelative(file, edge.target);
			if (resolved) stack.push(resolved);
		}
	}
	return violations;
}

describe("async runner import graph", () => {
	it("reaches no value import of the coding-agent SDK", () => {
		const violations = collectValueSdkImports(RUNNER_ENTRY).map(
			(edge) => `${path.relative(REPO_ROOT, edge.source)}: import ${edge.clause || "*"} from "${edge.target}"`,
		);
		assert.deepEqual(
			violations,
			[],
			`The detached async runner cannot resolve @earendil-works/* (its node_modules holds only jiti and yaml). ` +
			`Move SDK-free helpers into their own module and import type where only types are needed:\n${violations.join("\n")}`,
		);
	});

	it("keeps the fork header rewrite in the SDK-free module the runner uses", () => {
		// Guards the reason session-cwd.ts exists: if someone moves the rewrite
		// back into fork-context.ts (which value-imports SessionManager), the
		// runner loses it and this fails on the import path rather than in a
		// deployed run.
		const sessionCwd = path.join(REPO_ROOT, "src/shared/session-cwd.ts");
		assert.ok(fs.existsSync(sessionCwd), "src/shared/session-cwd.ts must exist");
		const source = stripComments(fs.readFileSync(sessionCwd, "utf-8"));
		assert.doesNotMatch(source, /@earendil-works\//, "session-cwd.ts must not import the SDK");
		assert.match(source, /export function bindForkedSessionToAssignedWorktree/);
		assert.match(source, /export function readSessionHeaderCwd/);
	});
});
