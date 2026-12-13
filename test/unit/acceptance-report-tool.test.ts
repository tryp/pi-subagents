import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { registerAcceptanceReportTool } from "../../src/runs/shared/subagent-prompt-runtime.ts";

function toolAt(reportPath: string) {
	let tool: { execute: (_id: string, params: unknown) => Promise<unknown> } | undefined;
	registerAcceptanceReportTool({ registerTool(value: unknown) { tool = value as typeof tool; } } as never, reportPath);
	assert.ok(tool);
	return tool;
}

describe("acceptance_report tool", () => {
	it("writes valid reports for runner-equivalent reads and replaces with the last valid report", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acceptance-report-"));
		try {
			const reportPath = path.join(dir, "report.json");
			const tool = toolAt(reportPath);
			const first = { changedFiles: ["a.ts"] };
			await tool.execute("1", first);
			assert.deepEqual(JSON.parse(fs.readFileSync(reportPath, "utf8")), first);
			const mode = fs.statSync(reportPath).mode & 0o777;
			assert.equal(mode, 0o600);
			const second = { changedFiles: ["b.ts"] };
			const result = await tool.execute("2", second) as { content: Array<{ text: string }> };
			assert.match(result.content[0].text, /replaced/);
			assert.deepEqual(JSON.parse(fs.readFileSync(reportPath, "utf8")), second);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("returns validation errors and writes nothing for an invalid report", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acceptance-report-"));
		try {
			const reportPath = path.join(dir, "report.json");
			const tool = toolAt(reportPath);
			await assert.rejects(tool.execute("1", { criteriaSatisfied: "bad" }), /criteriaSatisfied: expected array/);
			assert.equal(fs.existsSync(reportPath), false);
			assert.deepEqual(fs.readdirSync(dir), []);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});
});
