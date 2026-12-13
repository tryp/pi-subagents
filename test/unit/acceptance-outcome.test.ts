import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { acceptanceFailureMessage, evaluateAcceptance } from "../../src/runs/shared/acceptance.ts";
import type { ResolvedAcceptanceConfig } from "../../src/shared/types.ts";

const acceptance: ResolvedAcceptanceConfig = { level: "checked", explicit: true, inferredReason: [], criteria: [], evidence: [], verify: [], stopRules: [] };

describe("acceptance stop outcomes", () => {
	for (const outcome of ["blocked", "premise-false", "needs-decision", "environment-block"] as const) {
		it(`${outcome} stops without failed criteria`, async () => {
			const ledger = await evaluateAcceptance({ acceptance, output: "", cwd: process.cwd(), report: { outcome, criteriaSatisfied: [] } });
			assert.equal(ledger.status, "stopped-outcome");
			assert.deepEqual(ledger.runtimeChecks.map((check) => [check.id, check.status]), [[`stop:${outcome}`, "info"]]);
			assert.equal(acceptanceFailureMessage(ledger), undefined);
		});
	}
	it("uses the tool-supplied report instead of final-output text", async () => {
		const report = { outcome: "blocked" as const };
		const ledger = await evaluateAcceptance({ acceptance, output: "not a report", cwd: process.cwd(), report });
		assert.equal(ledger.childReport?.outcome, "blocked");
		assert.equal(ledger.status, "stopped-outcome");
	});
	it("complete preserves normal checked behavior", async () => {
		const ledger = await evaluateAcceptance({ acceptance, output: "", cwd: process.cwd(), report: { outcome: "complete", criteriaSatisfied: [] } });
		assert.equal(ledger.status, "checked");
		assert.deepEqual(ledger.runtimeChecks, []);
	});
});
