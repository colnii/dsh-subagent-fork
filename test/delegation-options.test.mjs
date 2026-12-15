import assert from "node:assert/strict";
import { test } from "node:test";
import { agentOptionsFromArgs, delegationChain, splitModelLines } from "../lib/delegation-options.js";

/** normalizeSpec 之后的 qoder spec。 */
const spec = {
	name: "qoder",
	driver: "qoder-json",
	binary: "/fake/qodercli",
	permissionMode: "bypass_permissions",
	models: ["free-a", "paid-b"],
	allowedWaitSeconds: 300,
	reasoningEffort: "auto",
	contextWindow: undefined,
	timeoutSeconds: undefined,
	stallWarnSeconds: 90,
	extraArgs: [],
	maxConcurrency: 2,
};

test("无 model/reasoning_effort 参数时 agentOptions 为 undefined", () => {
	assert.equal(agentOptionsFromArgs({ description: "x", prompt: "y" }), undefined);
	assert.equal(agentOptionsFromArgs({ model: "", reasoning_effort: "" }), undefined);
});

test("model/reasoning_effort 参数映射为 agentOptions(空字符串视为未指定)", () => {
	assert.deepEqual(agentOptionsFromArgs({ model: "m1", reasoning_effort: "high" }), { model: "m1", reasoningEffort: "high" });
	assert.deepEqual(agentOptionsFromArgs({ model: "m1", reasoning_effort: "" }), { model: "m1" });
	assert.deepEqual(agentOptionsFromArgs({ model: "", reasoning_effort: "low" }), { reasoningEffort: "low" });
});

test("无显式选项时沿用配置模型链且不改动 spec", () => {
	const { spec: effective, chain } = delegationChain(spec, undefined);
	assert.equal(effective, spec);
	assert.deepEqual(chain, ["free-a", "paid-b"]);
});

test("显式 model 单独成链,不回退到配置链;effort 覆盖配置", () => {
	const { spec: effective, chain } = delegationChain(spec, { model: "ultra-x", reasoningEffort: "max" });
	assert.deepEqual(chain, ["ultra-x"]);
	assert.equal(effective.models.length, 0);
	assert.equal(effective.reasoningEffort, "max");
	assert.deepEqual(spec.models, ["free-a", "paid-b"], "原配置链不能被改动");
});

test("只给 effort 时沿用配置链;只给 model 时沿用配置 effort", () => {
	assert.deepEqual(delegationChain(spec, { reasoningEffort: "low" }).chain, ["free-a", "paid-b"]);
	const { spec: effective, chain } = delegationChain(spec, { model: "m1" });
	assert.deepEqual(chain, ["m1"]);
	assert.equal(effective.reasoningEffort, "auto");
});

test("空字符串 model 视为未指定", () => {
	const { chain } = delegationChain(spec, { model: "", reasoningEffort: "high" });
	assert.deepEqual(chain, ["free-a", "paid-b"]);
});

test("qoder --list-models 输出解析跳过表头与空行", () => {
	assert.deepEqual(splitModelLines("MODEL\n\n  deepseek-chat  \n\ndeepseek-reasoner\r\n"), ["deepseek-chat", "deepseek-reasoner"]);
});
