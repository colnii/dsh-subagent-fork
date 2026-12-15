/**
* 把一次外部 CLI 运行的 transcript 镜像成一个只读的持久化 DSH 会话。
* 事件形状与持久化流程来自 spike/REPORT.md(issue #6 的实测结果)。
* 全程尽力而为:任何失败都返回 null,绝不影响委派结果。
*/
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createAssistantMessage, createToolResultMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";

/** 读取运行 JSONL(stream-json),忽略坏行与空行。 */
function readRunLog(logPath) {
	if (typeof logPath !== "string" || logPath === "" || !existsSync(logPath)) return [];
	const entries = [];
	for (const line of readFileSync(logPath, "utf8").split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		try {
			entries.push(JSON.parse(trimmed));
		} catch {}
	}
	return entries;
}

/** tool_result 的 content 可能是字符串、块数组或对象;折叠成文本。 */
function toolResultText(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content.map((block) => {
			if (typeof block === "string") return block;
			if (block && typeof block === "object" && typeof block.text === "string") return block.text;
			return "";
		}).join("\n");
	}
	if (content && typeof content === "object" && typeof content.text === "string") return content.text;
	return "";
}

/**
* 把 CLI 的 stream-json 条目映射成 DSH 事件元组数组(一次 turn,多个 step)。
* @param input - provider/model/prompt/logPath/stopReason。
* @returns session.append 可接受的元组数组。
*/
export function buildMirrorEvents(input) {
	const provider = typeof input.provider === "string" && input.provider !== "" ? input.provider : "qoder";
	let model = typeof input.model === "string" && input.model !== "" ? input.model : "qoder-cli";
	const prompt = typeof input.prompt === "string" ? input.prompt : "";
	const entries = readRunLog(input.logPath);
	const steps = [];
	const callStep = new Map();
	let resultText = "";

	for (const event of entries) {
		if (event?.type === "system" && event?.subtype === "init" && typeof event.model === "string" && event.model !== "") {
			model = event.model;
		}
		if (event?.type === "assistant" && event.message && Array.isArray(event.message.content)) {
			const blocks = [];
			const calls = [];
			for (const block of event.message.content) {
				if (block?.type === "text" && typeof block.text === "string" && block.text !== "") {
					blocks.push({ type: "text", text: block.text });
				} else if (block?.type === "tool_use" && typeof block.id === "string") {
					const args = JSON.stringify(block.input ?? {});
					const name = typeof block.name === "string" && block.name !== "" ? block.name : "tool";
					blocks.push({ type: "tool-call", id: block.id, name, arguments: args });
					calls.push({ callId: block.id, name, args });
				}
			}
			if (blocks.length > 0) {
				const step = { blocks, calls, results: [] };
				steps.push(step);
				for (const call of calls) callStep.set(call.callId, step);
			}
		}
		if (event?.type === "user" && event.message && Array.isArray(event.message.content)) {
			for (const block of event.message.content) {
				if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
				const step = callStep.get(block.tool_use_id);
				if (!step) continue;
				step.results.push({
					callId: block.tool_use_id,
					text: toolResultText(block.content),
					isError: block.is_error === true,
				});
			}
		}
		if (event?.type === "result" && typeof event.result === "string" && event.result.trim() !== "") {
			resultText = event.result;
		}
	}

	// 没有 assistant 文本但有最终 result(例如错误诊断)时,补一个收尾 step。
	const hasText = steps.some((step) => step.blocks.some((block) => block.type === "text"));
	if (!hasText) {
		const text = resultText !== "" ? resultText : "(这个运行没有产生可显示的助手输出)";
		steps.push({ blocks: [{ type: "text", text }], calls: [], results: [] });
	}
	// 中断的运行可能留下没有结果的 tool_use:补占位结果保证 tool 配对合法。
	for (const step of steps) {
		for (const call of step.calls) {
			if (!step.results.some((result) => result.callId === call.callId)) {
				step.results.push({ callId: call.callId, text: "(运行在这个工具调用处结束,没有返回结果)", isError: true });
			}
		}
	}

	const events = [["turn/start", { turn: 1 }]];
	steps.forEach((step, index) => {
		const stepNo = index + 1;
		events.push(["step/start", { turn: 1, step: stepNo }]);
		if (index === 0) {
			events.push(["request/header", { header: { config: { provider, model } }, reason: "initial" }]);
			events.push(["user/message", createUserMessage({
				content: [{ type: "text", text: prompt }],
				source: { kind: "user" },
			}), { surfaceOp: "append" }]);
		}
		const stream = [];
		const text = step.blocks.filter((block) => block.type === "text").map((block) => block.text).join("");
		if (text !== "") {
			stream.push({ type: "text-chunks", time0: Date.now(), index: 0, dt: [], texts: [text] });
		}
		for (const call of step.calls) {
			stream.push({ type: "tool-call-chunks", time0: Date.now(), index: 0, dt: [], id: call.callId, name: call.name, args: [call.args] });
		}
		events.push(["assistant/message", {
			turn: 1,
			step: stepNo,
			message: createAssistantMessage({ content: step.blocks, source: { provider, model } }),
			stream,
		}, { surfaceOp: "append" }]);
		for (const call of step.calls) {
			events.push(["tool/call", { turn: 1, step: stepNo, callId: call.callId, name: call.name, arguments: call.args }]);
		}
		for (const result of step.results) {
			events.push(["tool/result", {
				turn: 1,
				step: stepNo,
				message: createToolResultMessage({
					callId: result.callId,
					content: [{ type: "text", text: result.text === "" ? "(empty)" : result.text }],
					isError: result.isError,
				}),
			}, { surfaceOp: "append" }]);
		}
		events.push(["step/end", { turn: 1, step: stepNo }]);
	});
	events.push(["turn/end", {
		turn: 1,
		reason: input.stopReason === "completed" ? { kind: "completed" } : { kind: "interrupted" },
	}]);
	if (typeof input.parentId === "string" && input.parentId !== "") {
		// 子代理身份记录;不写父会话的 subagent/catalog(运行时已为该外部运行记过 external 条目)。
		events.push(["subagent/descriptor", {
			version: 3,
			mode: "one-shot",
			provider,
			label: typeof input.label === "string" && input.label !== "" ? input.label : "qoder run",
		}]);
	}
	return events;
}

/**
* 创建并持久化镜像会话。返回新会话 id;服务缺失、日志缺失或任何失败时返回 null。
* @param ctx - 宿主插件上下文(需要 sessions / sessionData 服务)。
* @param input - provider/model/prompt/logPath/cwd/parentId/stopReason。
* @returns 会话 id 或 null。
*/
export async function mirrorRunSession(ctx, input) {
	try {
		if (!existsSync(input.logPath ?? "")) return null;
		const sessions = ctx.get?.("sessions");
		const sessionData = ctx.get?.("sessionData");
		if (!sessions || !sessionData || typeof sessionData.create !== "function") return null;
		let cwd = typeof input.cwd === "string" && input.cwd !== "" ? input.cwd : "";
		const parent = input.parentId ? sessions.get?.(input.parentId) : undefined;
		if (typeof parent?.header?.cwd === "string" && parent.header.cwd !== "") cwd = parent.header.cwd;
		if (cwd === "") return null;
		// DSH 会话 id 约定是 session-<uuid>(工作区 sessionIds、resume 地址都依赖它)。
		const id = SessionId(`session-${randomUUID()}`);
		const meta = { cwd };
		if (typeof input.parentId === "string" && input.parentId !== "") {
			// 子代理形态:普通侧栏不列出 origin=subagent 的会话,只在会话面板/看板入口可见。
			meta.origin = "subagent";
			meta.parentSession = input.parentId;
			meta.delegationDepth = 1;
		}
		const data = await sessionData.create(id, meta);
		const session = sessions.prepare(data, { mode: "create" });
		const detach = sessions.enter(session);
		try {
			sessions.announce(session);
			session.append(buildMirrorEvents(input));
			await sessions.flush(session);
		} finally {
			try {
				detach?.();
			} catch {}
		}
		return String(id);
	} catch {
		return null;
	}
}
