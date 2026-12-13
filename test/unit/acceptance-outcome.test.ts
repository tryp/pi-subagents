import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { acceptanceFailureMessage, acceptanceFailsRun, aggregateAcceptanceReport, evaluateAcceptance, isAcceptanceAccepted, isAcceptanceFailureStatus } from "../../src/runs/shared/acceptance.ts";
import type { AcceptanceLedgerStatus, ResolvedAcceptanceConfig } from "../../src/shared/types.ts";

const acceptance: ResolvedAcceptanceConfig = { level: "checked", explicit: true, inferredReason: [], criteria: [], evidence: [], verify: [], stopRules: [] };

describe("acceptance stop outcomes", () => {
	for (const outcome of ["blocked", "premise-false", "needs-decision", "environment-block"] as const) {
		it(`${outcome} stops without failed criteria`, async () => {
			const ledger = await evaluateAcceptance({ acceptance, output: "", cwd: process.cwd(), report: { outcome, notes: "The task cannot be completed under the stated premise." } });
			assert.equal(ledger.status, "stopped-outcome");
			assert.deepEqual(ledger.runtimeChecks.map((check) => [check.id, check.status]), [[`stop:${outcome}`, "info"]]);
			assert.equal(acceptanceFailureMessage(ledger), `Child reported stop outcome '${outcome}'; a parent decision is required.`);
			assert.equal(isAcceptanceFailureStatus(ledger.status), false);
			assert.equal(acceptanceFailsRun(ledger), false);
			assert.equal(isAcceptanceAccepted(ledger.status), false);
			const aggregate = aggregateAcceptanceReport({ results: [{ agent: "child", exitCode: 0, acceptance: ledger }] });
			assert.equal(aggregate.criteriaSatisfied?.[0]?.status, "not-satisfied");
			assert.equal(aggregate.outcome, outcome);
			const aggregateLedger = await evaluateAcceptance({ acceptance, output: "", cwd: process.cwd(), report: aggregate });
			assert.equal(aggregateLedger.status, "stopped-outcome");
		});
	}
	it("uses the tool-supplied report instead of final-output text", async () => {
		const report = { outcome: "blocked" as const, notes: "Blocked by an unavailable prerequisite." };
		const ledger = await evaluateAcceptance({ acceptance, output: "not a report", cwd: process.cwd(), report });
		assert.equal(ledger.childReport?.outcome, "blocked");
		assert.equal(ledger.status, "stopped-outcome");
		assert.equal(isAcceptanceAccepted(ledger.status), false);
		assert.equal(isAcceptanceFailureStatus(ledger.status), false);
	});
	it("complete preserves normal checked behavior", async () => {
		const ledger = await evaluateAcceptance({ acceptance, output: "", cwd: process.cwd(), report: { outcome: "complete", criteriaSatisfied: [{ id: "criterion-1", status: "satisfied", evidence: "validated" }] } });
		assert.equal(ledger.status, "checked");
		assert.deepEqual(ledger.runtimeChecks, []);
		assert.equal(isAcceptanceFailureStatus(ledger.status), false);
		assert.equal(isAcceptanceAccepted(ledger.status), true);
	});
	it("classifies every acceptance status", () => {
		const expected: Record<AcceptanceLedgerStatus, { accepted: boolean; failed: boolean }> = {
			"not-required": { accepted: true, failed: false },
			accepted: { accepted: true, failed: false },
			attested: { accepted: true, failed: false },
			checked: { accepted: true, failed: false },
			verified: { accepted: true, failed: false },
			reviewed: { accepted: true, failed: false },
			"stopped-outcome": { accepted: false, failed: false },
			pending: { accepted: false, failed: false },
			claimed: { accepted: false, failed: false },
			rejected: { accepted: false, failed: true },
			"needs-review": { accepted: false, failed: true },
		};
		for (const [status, classification] of Object.entries(expected) as Array<[AcceptanceLedgerStatus, { accepted: boolean; failed: boolean }]>) {
			assert.equal(isAcceptanceAccepted(status), classification.accepted, status);
			assert.equal(isAcceptanceFailureStatus(status), classification.failed, status);
		}
	});
	it("rejects a bare stop outcome with no explanation", async () => {
		const ledger = await evaluateAcceptance({ acceptance, output: "", cwd: process.cwd(), report: { outcome: "blocked" } });
		assert.equal(ledger.status, "rejected");
		assert.match(acceptanceFailureMessage(ledger) ?? "", /stop outcome 'blocked' carried no evidence/i);
	});
});
