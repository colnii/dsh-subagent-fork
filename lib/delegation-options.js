/**
* 委派工具参数 → 子代理 agentOptions / 运行模型链的映射。
* 纯函数、零依赖:lib/index.js 的 QoderJsonProvider 与工具定义共用,
* 单测可直接导入(仓库无 node_modules,不能 import lib/index.js)。
*/

/** 可选字符串参数是否携带值(部分模型会为空字段补 "" )。 */
export function hasText(value) {
	return value !== void 0 && value !== "";
}

/**
* 把委派工具的 model / reasoning_effort 参数映射为子代理的
* agentOptions(字段名与官方 dsh-tool-subagent 对齐)。
* @param args - 模型传来的工具参数。
* @returns 至少一个字段非空时的 agentOptions,否则 undefined。
*/
export function agentOptionsFromArgs(args) {
	const model = hasText(args?.model) ? args.model : undefined;
	const reasoningEffort = hasText(args?.reasoning_effort) ? args.reasoning_effort : undefined;
	if (model === undefined && reasoningEffort === undefined) return undefined;
	return {
		...(model === undefined ? {} : { model }),
		...(reasoningEffort === undefined ? {} : { reasoningEffort }),
	};
}

/**
* 把委派请求的 agentOptions 合并进目标 spec,并给出实际运行的模型链:
* 显式 model 单独成链(不回退到配置的 models 链),显式 effort 覆盖
* 配置值,未指定的字段沿用配置。
* @param spec - normalizeSpec 之后的 provider 配置。
* @param agentOptions - startActivation 传入的 child agentOptions。
* @returns 生效 spec 与模型链;无显式选项时返回原 spec 引用。
*/
export function delegationChain(spec, agentOptions) {
	const model = typeof agentOptions?.model === "string" && agentOptions.model !== "" ? agentOptions.model : undefined;
	const reasoningEffort = typeof agentOptions?.reasoningEffort === "string" && agentOptions.reasoningEffort !== "" ? agentOptions.reasoningEffort : undefined;
	if (model === undefined && reasoningEffort === undefined) {
		return { spec, chain: spec.models.length > 0 ? spec.models : [undefined] };
	}
	const effective = {
		...spec,
		models: [],
		...(reasoningEffort === undefined ? {} : { reasoningEffort }),
	};
	const chain = model !== undefined ? [model] : spec.models.length > 0 ? spec.models : [undefined];
	return { spec: effective, chain };
}

/** qoder-json 的 `--list-models` 输出解析:每行一个模型 id,跳过表头与空行。 */
export function splitModelLines(out) {
	return out.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && line !== "MODEL");
}
