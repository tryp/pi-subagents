import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recommendStrongWatchdogModel, resolveWatchdogModelInput } from "../../src/watchdog/model-selection.ts";

function createCtx(
	current: { provider: string; id: string },
	authenticated: string[] = ["openai-codex/gpt-5.5", "anthropic/claude-opus-4-8"],
	models: Array<{ provider: string; id: string; reasoning: boolean; thinkingLevelMap?: Record<string, string | null> }> = [
		{ provider: "openai-codex", id: "gpt-5.5", reasoning: true },
		{ provider: "anthropic", id: "claude-opus-4-8", reasoning: true },
	],
) {
	return {
		cwd: "/tmp/watchdog-model-selection",
		model: current,
		modelRegistry: {
			getAvailable: () => models,
			find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
			hasConfiguredAuth: (model: { provider: string; id: string }) => authenticated.includes(`${model.provider}/${model.id}`),
		},
	} as never;
}

describe("watchdog model selection", () => {
	it("consumes replaced registry snapshots while preserving scope and auth precedence", () => {
		const previous = { provider: "test", id: "previous-model", reasoning: true };
		let models = [previous];
		const authenticated = new Set(["test", "enabled"]);
		const ctx = {
			cwd: "/tmp/watchdog-model-selection",
			model: { provider: "unauthenticated", id: "discovered-model" },
			modelRegistry: {
				getAvailable: () => [...models],
				find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
				hasConfiguredAuth: (model: { provider: string }) => authenticated.has(model.provider),
			},
			scopedModels: [] as Array<{ model: typeof previous }>,
		};
		assert.equal(resolveWatchdogModelInput(ctx as never, "test/previous-model").model, "test/previous-model");
		assert.throws(() => resolveWatchdogModelInput(ctx as never, "test/discovered-model"), /was not found/);

		const discovered = { provider: "test", id: "discovered-model", reasoning: true };
		const enabled = { ...discovered, provider: "enabled" };
		models = [previous, discovered, enabled, { ...discovered, provider: "unauthenticated" }];
		const qualified = resolveWatchdogModelInput(ctx as never, "test/discovered-model:high");
		assert.equal(qualified.model, "test/discovered-model");
		assert.equal(qualified.thinking, "high");
		assert.equal(qualified.registryModel, discovered);
		assert.equal(ctx.scopedModels.length, 0);

		// Ignore the unauthenticated current provider, then honor an explicit enabled match.
		authenticated.delete("enabled");
		assert.equal(resolveWatchdogModelInput(ctx as never, "discovered-model").model, "test/discovered-model");
		authenticated.add("enabled");
		ctx.model = { provider: "test", id: "previous-model" };
		ctx.scopedModels = [{ model: enabled }];
		assert.equal(resolveWatchdogModelInput(ctx as never, "discovered-model").model, "enabled/discovered-model");
		assert.equal(resolveWatchdogModelInput(ctx as never, "test/discovered-model").model, "test/discovered-model");

		authenticated.delete("test");
		assert.throws(() => resolveWatchdogModelInput(ctx as never, "test/discovered-model"), /not authenticated/);
	});

	it("recommends Opus 4.8 high when the main session is GPT 5.5", () => {
		const recommendation = recommendStrongWatchdogModel(createCtx({ provider: "openai-codex", id: "gpt-5.5" }));

		assert.equal(recommendation.model, "anthropic/claude-opus-4-8");
		assert.equal(recommendation.thinking, "high");
	});

	it("recommends GPT 5.5 high when the main session is Opus 4.8", () => {
		const recommendation = recommendStrongWatchdogModel(createCtx({ provider: "anthropic", id: "claude-opus-4-8" }));

		assert.equal(recommendation.model, "openai-codex/gpt-5.5");
		assert.equal(recommendation.thinking, "high");
	});

	it("requires the complementary strong model to be authenticated", () => {
		assert.throws(
			() => recommendStrongWatchdogModel(createCtx({ provider: "openai-codex", id: "gpt-5.5" }, ["openai-codex/gpt-5.5"])),
			/No authenticated strong complementary watchdog model/,
		);
	});

	it("does not treat GPT 5.5 mini variants as the strong GPT 5.5 watchdog", () => {
		const models = [
			{ provider: "openai-codex", id: "gpt-5.5-mini", reasoning: true },
			{ provider: "openai-codex", id: "gpt-5.5-20250101-mini", reasoning: true },
		];
		const ctx = {
			cwd: "/tmp/watchdog-model-selection",
			model: { provider: "anthropic", id: "claude-opus-4-8" },
			modelRegistry: {
				getAvailable: () => models,
				find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
				hasConfiguredAuth: (model: { provider: string; id: string }) => `${model.provider}/${model.id}` === "openai-codex/gpt-5.5-mini" || `${model.provider}/${model.id}` === "openai-codex/gpt-5.5-20250101-mini",
			},
		} as never;

		assert.throws(
			() => recommendStrongWatchdogModel(ctx),
			/No authenticated strong complementary watchdog model/,
		);
	});

	it("does not treat dated Opus mini variants as the strong Opus 4.8 watchdog", () => {
		const models = [{ provider: "anthropic", id: "claude-opus-4-8-20250101-mini", reasoning: true }];
		const ctx = {
			cwd: "/tmp/watchdog-model-selection",
			model: { provider: "openai-codex", id: "gpt-5.5" },
			modelRegistry: {
				getAvailable: () => models,
				find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
				hasConfiguredAuth: (model: { provider: string; id: string }) => `${model.provider}/${model.id}` === "anthropic/claude-opus-4-8-20250101-mini",
			},
		} as never;

		assert.throws(
			() => recommendStrongWatchdogModel(ctx),
			/No authenticated strong complementary watchdog model/,
		);
	});

	it("does not treat cheap-prefixed variants as strong watchdog families", () => {
		const models = [
			{ provider: "openai-codex", id: "cheap-gpt-5.5", reasoning: true },
			{ provider: "anthropic", id: "cheap-claude-opus-4-8", reasoning: true },
		];
		const ctx = {
			cwd: "/tmp/watchdog-model-selection",
			model: { provider: "anthropic", id: "claude-opus-4-8" },
			modelRegistry: {
				getAvailable: () => models,
				find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
				hasConfiguredAuth: (model: { provider: string; id: string }) => `${model.provider}/${model.id}` === "openai-codex/cheap-gpt-5.5" || `${model.provider}/${model.id}` === "anthropic/cheap-claude-opus-4-8",
			},
		} as never;

		assert.throws(
			() => recommendStrongWatchdogModel(ctx),
			/No authenticated strong complementary watchdog model/,
		);
	});

	it("uses a caller-supplied label for model validation errors", () => {
		const ctx = createCtx({ provider: "anthropic", id: "claude-opus-4-8" }, []);
		assert.throws(
			() => resolveWatchdogModelInput(ctx, "openai-codex/gpt-5.5", "Session default model"),
			/Session default model 'openai-codex\/gpt-5.5' is not authenticated/,
		);
		assert.throws(
			() => resolveWatchdogModelInput(ctx, "openai-codex/gpt-5.5"),
			/Watchdog model 'openai-codex\/gpt-5.5' is not authenticated/,
		);
	});

	it("canonicalizes explicit models and preserves thinking suffixes", () => {
		const resolved = resolveWatchdogModelInput(createCtx({ provider: "anthropic", id: "claude-opus-4-8" }), "openai-codex/gpt-5-5:high");

		assert.equal(resolved.model, "openai-codex/gpt-5.5");
		assert.equal(resolved.thinking, "high");
	});

	it("accepts a max suffix for an authenticated watchdog model", () => {
		const ctx = createCtx(
			{ provider: "openai", id: "gpt-5" },
			["openai/gpt-5"],
			[{ provider: "openai", id: "gpt-5", reasoning: true, thinkingLevelMap: { max: "max" } }],
		);
		assert.equal(resolveWatchdogModelInput(ctx, "openai/gpt-5:max").thinking, "max");
	});
});
